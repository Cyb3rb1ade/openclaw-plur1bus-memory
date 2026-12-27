/**
 * Regressionstest für den Stale-Lock-Takeover in lib/neo-arch.js.
 *
 * Hintergrund: `.neo-write.lock` ist ein Verzeichnis-Mutex. Stirbt der Halter
 * im kritischen Abschnitt (Gateway-Crash), blieb das Verzeichnis früher für
 * immer liegen und JEDER weitere Write lief in NEO_WRITE_BACKPRESSURE — im
 * Feld waren dadurch die Episoden zweier Agenten tagelang tot.
 *
 * Die zwei Richtungen müssen beide halten:
 *   - toter Halter    → Lock wird übernommen
 *   - lebender Halter → Lock wird NICHT gestohlen
 */
import { describe, it } from "node:test";
import assert from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNeoStore } from "../lib/neo-arch.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function freshStore() {
  const root = makeTempDir("neo-lock-takeover-");
  const store = createNeoStore(root, "workspace");
  mkdirSync(store.paths.workspaceDir, { recursive: true });
  return { root, store, lockPath: join(store.paths.workspaceDir, ".neo-write.lock") };
}

/** PID, die garantiert nicht existiert. */
function deadPid() {
  for (let pid = 4_000_000; pid > 100_000; pid -= 7919) {
    try { process.kill(pid, 0); } catch (error) {
      if (error?.code === "ESRCH") return pid;
    }
  }
  throw new Error("keine tote PID gefunden");
}

function ageLock(lockPath, ms) {
  const when = new Date(Date.now() - ms);
  utimesSync(lockPath, when, when);
}

describe("neo workspace write lock", () => {
  it("übernimmt ein Lock, dessen Halter-PID nicht mehr existiert", () => {
    const { root, store, lockPath } = freshStore();
    try {
      mkdirSync(lockPath, { recursive: false });
      writeFileSync(join(lockPath, "owner.json"), JSON.stringify({
        pid: deadPid(),
        acquiredAt: new Date().toISOString(),
      }), "utf8");

      // Darf NICHT mit NEO_WRITE_BACKPRESSURE scheitern.
      store.appendEpisodes([{ id: "ep_takeover", agentId: "main", title: "nach Takeover" }]);

      assert.match(readFileSync(store.paths.episodes, "utf8"), /ep_takeover/);
      assert.equal(existsSync(lockPath), false, "Lock muss nach dem Write wieder freigegeben sein");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("übernimmt ein altes Lock ohne owner.json (Alt-Format früherer Versionen)", () => {
    const { root, store, lockPath } = freshStore();
    try {
      mkdirSync(lockPath, { recursive: false });
      ageLock(lockPath, 10 * 60_000); // deutlich über der Orphan-Grace von 15s
      store.appendEpisodes([{ id: "ep_orphan", agentId: "main", title: "nach Orphan-Takeover" }]);
      assert.match(readFileSync(store.paths.episodes, "utf8"), /ep_orphan/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("übernimmt ein Lock jenseits des Hard-Ceilings auch bei lebender PID (deckt PID-Wiederverwendung ab)", () => {
    const { root, store, lockPath } = freshStore();
    try {
      mkdirSync(lockPath, { recursive: false });
      writeFileSync(join(lockPath, "owner.json"), JSON.stringify({
        pid: process.pid, // lebt, aber das Lock ist uralt
        acquiredAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      }), "utf8");
      ageLock(lockPath, 60 * 60_000); // 1h > Hard-Ceiling (10 × NEO_LOCK_STALE_MS = 50 min)

      store.appendEpisodes([{ id: "ep_aged", agentId: "main" }]);
      assert.match(readFileSync(store.paths.episodes, "utf8"), /ep_aged/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stiehlt einem lebenden Halter das frische Lock NICHT und meldet Backpressure", () => {
    const { root, store, lockPath } = freshStore();
    try {
      mkdirSync(lockPath, { recursive: false });
      // Eigene, garantiert lebende PID mit frischem Zeitstempel.
      writeFileSync(join(lockPath, "owner.json"), JSON.stringify({
        pid: process.pid,
        acquiredAt: new Date().toISOString(),
      }), "utf8");

      assert.throws(
        () => store.appendEpisodes([{ id: "ep_nosteal", agentId: "main" }]),
        (error) => error?.code === "NEO_WRITE_BACKPRESSURE",
        "lebender Halter darf nicht übernommen werden",
      );
      assert.equal(existsSync(lockPath), true, "fremdes Lock muss unangetastet bleiben");
      assert.equal(existsSync(store.paths.episodes), false, "es darf nichts geschrieben worden sein");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("gibt das Lock auch frei, wenn die Aktion im kritischen Abschnitt wirft", () => {
    const { root, store, lockPath } = freshStore();
    try {
      // BigInt ist nicht JSON-serialisierbar — wirft innerhalb des Locks.
      assert.throws(() => store.appendEpisodes([{ id: "ep_boom", bad: 1n }]), TypeError);
      assert.equal(existsSync(lockPath), false, "Lock darf nach einem Fehler nicht liegenbleiben");

      // Und der nächste, gesunde Write muss wieder durchgehen.
      store.appendEpisodes([{ id: "ep_after_boom", agentId: "main" }]);
      assert.match(readFileSync(store.paths.episodes, "utf8"), /ep_after_boom/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("7.12.40: appendEpisodesAsync wartet ein fremdes, lebendes Lock ab statt sofort in Backpressure zu laufen", async () => {
    const { root, store, lockPath } = freshStore();
    try {
      mkdirSync(lockPath, { recursive: true });
      writeFileSync(join(lockPath, "owner.json"), JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }), "utf8");
      // Halter gibt nach 150 ms frei; die Sync-Variante mit kurzer Frist wuerde scheitern.
      setTimeout(() => rmSync(lockPath, { recursive: true, force: true }), 150);
      await store.appendEpisodesAsync([{ id: "ep_async", agentId: "main", title: "wartet" }], undefined, { timeoutMs: 2000 });
      assert.equal(existsSync(store.paths.episodes), true, "Episode muss nach Freigabe geschrieben sein");
      assert.match(readFileSync(store.paths.episodes, "utf8"), /ep_async/);
      // Mit abgelaufener Frist bleibt der Fehler derselbe wie bisher.
      mkdirSync(lockPath, { recursive: true });
      writeFileSync(join(lockPath, "owner.json"), JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }), "utf8");
      await assert.rejects(
        () => store.appendEpisodesAsync([{ id: "ep_async2", agentId: "main" }], undefined, { timeoutMs: 100 }),
        (error) => error?.code === "NEO_WRITE_BACKPRESSURE",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("O-22 refuses to overwrite a corrupt Neo run-state.json on markRunCompleted or writeRunState", () => {
    const { root, store } = freshStore();
    try {
      const corrupt = '{"completed":{"old":true';
      writeFileSync(store.paths.runs, corrupt, "utf8");
      assert.throws(() => store.markRunCompleted("daily-1", { ok: true }), /Invalid JSON state/);
      assert.equal(readFileSync(store.paths.runs, "utf8"), corrupt);
      assert.throws(() => store.writeRunState({ completed: {} }), /Invalid JSON state/);
      assert.equal(readFileSync(store.paths.runs, "utf8"), corrupt);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("N15-2-8 updateRunState preserves concurrent completions during ledger and migration updates", async () => {
    const { processRetrievalLedger } = await import("../lib/jobs/memory-dynamics-maintenance.js");
    const { migrateRunStateCompletions, MIGRATION_MARKER_KEY } = await import("../engine/jobs/run-state-migration.js");
    const { root, store } = freshStore();
    try {
      store.markRunCompleted("rem:main:2026-12-01", { patternsFound: 1, memoriesProcessed: 2 });
      store.appendRetrievalLedger([{
        timestamp: 1_700_000_000_000,
        agentId: "main",
        workspaceKey: "ws",
        selectedIds: ["11111111-1111-4111-8111-111111111111"],
      }]);
      const fakeDb = {
        async getById() {
          return null;
        },
        async getByIds() {
          // Concurrent job records a completion while retrieval ledger processing is in flight.
          store.markRunCompleted("reflection:main:2026-12-19", { ok: true });
          return new Map([["11111111-1111-4111-8111-111111111111", {
            id: "11111111-1111-4111-8111-111111111111",
            status: "active",
            memoryStrength: 0.5,
            retrievalCount: 1,
            halfLifeDays: 14,
            importance: 0.5,
            createdAt: 1_699_000_000_000,
          }]]);
        },
        async update() {},
      };
      await processRetrievalLedger(fakeDb, store, { agentId: "main", workspaceKey: "ws" });
      const afterLedger = store.readRunState();
      assert.ok(afterLedger.completed["reflection:main:2026-12-19"], "concurrent markRunCompleted must not be overwritten");
      assert.ok(afterLedger.memoryDynamics?.["main:ws"]?.lastRetrievalLedgerProcessedAt >= 1_700_000_000_000);

      // Concurrent completion during migrateRunStateCompletions must also survive.
      migrateRunStateCompletions({
        store,
        agentId: "main",
        clock: () => 1_700_000_001_000,
        logger: { warn() {} },
        appendRow() {
          store.markRunCompleted("dream:main:2026-12-19", { ok: true });
        },
      });
      const afterMigrate = store.readRunState();
      assert.ok(afterMigrate.completed["dream:main:2026-12-19"], "concurrent markRunCompleted during migration must survive");
      assert.ok(afterMigrate[MIGRATION_MARKER_KEY]?.main);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
