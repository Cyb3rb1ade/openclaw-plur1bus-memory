/**
 * tests/neo-cap-rewrite-thrash.test.js
 *
 * Regression 2026-08-26: Der Cap in appendJsonl() ist record-basiert
 * (NEO_MAX_RECORDS), die Pruefschwelle byte-basiert (NEO_CAP_CHECK_BYTES).
 * Sobald eine Datei die Byte-Schwelle dauerhaft ueberschreitet UND auf genau
 * NEO_MAX_RECORDS steht, gilt bei JEDEM weiteren Append:
 *
 *   size > NEO_CAP_CHECK_BYTES        -> true  (dauerhaft)
 *   recent.length > NEO_MAX_RECORDS   -> true  (5000 + 1 neuer)
 *   => capJsonl() liest und schreibt die GANZE Datei, synchron.
 *
 * Produktiv gemessen (bernhardine): turn-journal.jsonl 5000 Zeilen / 161 MB,
 * memory-candidates.jsonl 5000 / 141 MB, behavior-cards.jsonl 5000 / 78 MB.
 * Jeder Append hat damit ~161 MB synchron umgeschrieben und den Event-Loop
 * blockiert (eventLoopDelayP99 bis 571 s im naechtlichen Dreaming-Fenster).
 *
 * Erwartung: Ein Append auf eine Datei, die bereits auf dem Cap steht, darf
 * NICHT jedes Mal einen Vollrewrite ausloesen. Beobachtbar an der Inode:
 * capJsonl schreibt .tmp und renamed darueber, die Inode wechselt dabei.
 */

import { describe, it, before } from "node:test";
import assert from "node:assert";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";

const MAX_RECORDS = 500; // Untergrenze der Konstante (Math.max(500, ...))

process.env.PLUR1BUS_NEO_MAX_RECORDS = String(MAX_RECORDS);
process.env.PLUR1BUS_NEO_CAP_CHECK_BYTES = String(256 * 1024);

let createNeoStore;
before(async () => {
  ({ createNeoStore } = await import("../lib/neo-arch.js"));
});

function makeTurn(i) {
  return {
    id: `turn-${i}`,
    role: "user",
    // ~800 Bytes pro Record: 500 Records liegen damit sicher ueber der
    // 256-KB-Pruefschwelle, so wie die echten 15-33-KB-Records auch.
    text: `turn ${i} `.padEnd(800, "x"),
    createdAt: new Date(1_700_000_000_000 + i).toISOString(),
  };
}

describe("appendJsonl Cap — kein Vollrewrite bei jedem Append", () => {
  it("meldet Cap-I/O-Fehler redigiert statt sie still zu verschlucken", () => {
    const source = readFileSync(new URL("../lib/neo-arch.js", import.meta.url), "utf8");
    assert.doesNotMatch(source, /catch\s*\(_\)\s*\{\s*\/\* Cap ist best-effort/);
    assert.match(source, /safeWarn\([^;]+neo-arch\.cap/);
  });

  it("laesst die Inode stabil, wenn die Datei schon auf dem Cap steht", () => {
    const root = makeTempDir("neo-cap-thrash-");
    try {
      const store = createNeoStore(root, "testws");
      const path = store.paths.turns;

      // Datei auf den Cap fahren.
      for (let i = 0; i < MAX_RECORDS + 50; i++) store.appendTurns([makeTurn(i)]);

      const size = statSync(path).size;
      assert.ok(
        size > 256 * 1024,
        `Vorbedingung: Datei muss ueber der Byte-Schwelle liegen (ist ${size} B)`,
      );

      const inodeBefore = statSync(path).ino;

      // Ein einziger weiterer Append.
      store.appendTurns([makeTurn(9001)]);

      const inodeAfter = statSync(path).ino;
      assert.strictEqual(
        inodeAfter,
        inodeBefore,
        "Ein Append auf eine Datei am Cap hat einen Vollrewrite (rename) ausgeloest",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 7.12.25: Der Recheck-Stand lebte nur im Prozess; jeder Gateway-Neustart
  // zahlte beim ersten Append den vollen Tail-Read plus Rewrite (10–17 s bei
  // 154 MB). Ein frisch geladenes Modul muss den Stand aus dem Sidecar lesen.
  it("ueberspringt die teure Pruefung nach einem Modul-Neustart dank Sidecar", async () => {
    const root = makeTempDir("neo-cap-sidecar-");
    try {
      const store = createNeoStore(root, "testws");
      const turns = Array.from({ length: MAX_RECORDS + 5 }, (_, i) => makeTurn(i));
      store.appendTurns(turns);
      store.appendTurns([makeTurn(MAX_RECORDS + 5)]);
      const path = store.paths.turns;
      const sidecar = JSON.parse(readFileSync(`${path}.cap.json`, "utf8"));
      assert.ok(Number.isFinite(sidecar.recheckAt) && sidecar.recheckAt > statSync(path).size, "sidecar carries a future recheck size");
      assert.ok(Number.isFinite(sidecar.size), "sidecar records the size at the last check");

      // Frische Modulinstanz = neuer Prozess: In-Memory-Map ist leer.
      const fresh = await import(`../lib/neo-arch.js?cap-sidecar=${Date.now()}`);
      const freshStore = fresh.createNeoStore(root, "testws");
      const inodeBefore = statSync(path).ino;
      freshStore.appendTurns([makeTurn(MAX_RECORDS + 6)]);
      assert.strictEqual(statSync(path).ino, inodeBefore, "no rewrite on the first append after a restart");
      assert.strictEqual(JSON.parse(readFileSync(`${path}.cap.json`, "utf8")).recheckAt, sidecar.recheckAt, "sidecar untouched while below the threshold");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("verwirft den Sidecar-Stand, wenn die Datei geschrumpft ist", async () => {
    const root = makeTempDir("neo-cap-sidecar-shrink-");
    try {
      const store = createNeoStore(root, "testws");
      store.appendTurns(Array.from({ length: MAX_RECORDS + 5 }, (_, i) => makeTurn(i)));
      const path = store.paths.turns;
      const before = JSON.parse(readFileSync(`${path}.cap.json`, "utf8"));
      // Offline-Prune: Datei auf drei Viertel kuerzen (bleibt ueber der
      // 256-KB-Pruefschwelle), Sidecar bleibt alt.
      const lines = readFileSync(path, "utf8").split("\n").filter(Boolean);
      writeFileSync(path, lines.slice(-Math.floor(MAX_RECORDS * 0.75)).join("\n") + "\n", "utf8");
      const fresh = await import(`../lib/neo-arch.js?cap-shrink=${Date.now()}`);
      fresh.createNeoStore(root, "testws").appendTurns([makeTurn(MAX_RECORDS + 99)]);
      const after = JSON.parse(readFileSync(`${path}.cap.json`, "utf8"));
      assert.ok(after.size < before.size, "check ran again and recorded the smaller size");
      assert.ok(after.recheckAt < before.recheckAt, "threshold follows the smaller file");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("cappt weiterhin, wenn der Ueberhang gross genug wird", () => {
    const root = makeTempDir("neo-cap-thrash-");
    try {
      const store = createNeoStore(root, "testws");
      const path = store.paths.turns;

      for (let i = 0; i < MAX_RECORDS * 2; i++) store.appendTurns([makeTurn(i)]);

      assert.ok(statSync(path).size > 0, "Datei darf nicht leer sein");

      // Mit Hysterese pendelt die Datei zwischen NEO_MAX_RECORDS und
      // NEO_MAX_RECORDS + Slack (10 %). Entscheidend ist, dass sie BESCHRÄNKT
      // bleibt — nicht, dass sie exakt auf dem Cap steht.
      const slack = Math.max(25, Math.ceil(MAX_RECORDS * 0.1));
      const count = store.maintenance.readTurns(MAX_RECORDS * 4).length;
      assert.ok(count > 0);
      assert.ok(
        count <= MAX_RECORDS + slack,
        `Der Cap muss weiterhin greifen (sind ${count} Records, erlaubt ${MAX_RECORDS + slack})`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
