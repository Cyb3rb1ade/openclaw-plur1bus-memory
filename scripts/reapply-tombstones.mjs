#!/usr/bin/env node
/**
 * scripts/reapply-tombstones.mjs — wendet committed Tombstones erneut auf die
 * (ggf. per Snapshot-Restore wiederhergestellte) LanceDB an.
 *
 * Liest die append-only Tombstone-Registry und soft-deleted jede noch aktive
 * Zeile (status="deleted", epistemicStatus="invalidated"). Dadurch kann ein
 * Snapshot-Restore keine nach dem Snapshot gelöschte Erinnerung reaktivieren.
 * Gelöschte Medien entfernt es ganz, samt Datei und abgeleitetem Text. Der
 * Gateway muss dabei stehen, weil die Medientabelle neu geschrieben wird.
 *
 * Standard ist Dry-Run; `--apply` muss ausdrücklich gesetzt werden.
 * `--paths` gibt nur State-Verzeichnis, Store und Registry aus, je eine Zeile.
 * `--live` und `--check-snapshot <Ordner>` sind für die beiden Snapshot-Skripte
 * und schreiben nichts: das erste nennt alles, was die Konfiguration als
 * lebenden Bestand führt, das zweite prüft, ob ein Snapshot dazu passt, und
 * nennt die Ziele. Je Zeile eine Art und ihre Werte, mit Tabulator getrennt.
 * `--previous <Sicherheitskopie>` nennt nach einem Restore die Kopie, in der
 * restore-snapshot.sh den ersetzten Bestand abgelegt hat. Nur dort steht, ob ein
 * abgebrochenes `/forget` seine Karte gelöscht hat. Mehrfach angegeben gilt die
 * erste, deren Lauf den Ordner ersetzt hat. Ohne Angabe zählt der Store selbst.
 * `--add-archive <von> <nach>` legt dort fehlende Archivdateien dazu.
 * `--add-records <von> <nach>` ergänzt im Löschregister fehlende Einträge.
 * `--keep-receipts <alter Store> <Store> [<Vault> <alter Vault>]` behält die
 * aktuellen Belege der erzeugten Vault-Dateien.
 */

import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { copyLocator, describeUnverified, reapplyTombstones, savedLocations, snapshotMismatch, unnamedPlace } from "../lib/snapshot/reapply-tombstones.js";
import { MEDIA_SNAPSHOT_NAMES, addMissingFiles, addMissingRecords, describeSkippedRecords, isDeletionRecord, keepGeneratedReceipts, mediaSnapshotExclusions } from "../lib/snapshot/store-snapshot.js";
import { configuredLiveData, configuredStoreRoot, hostConfigPath, isWithin, openclawStateDir, readPluginConfigFile, realPath } from "../lib/store-location.js";
import { isRegistryRecord, tombstoneRegistryDir } from "../lib/tombstone.js";

const STATE_DIR = openclawStateDir();

function parseArgs(argv) {
  const args = { apply: false, baseDbPath: null, paths: false, live: false, snapshot: null, archive: null, records: null, receipts: null, previous: [] };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--apply") args.apply = true;
    else if (argv[i] === "--paths") args.paths = true;
    else if (argv[i] === "--live") args.live = true;
    else if (argv[i] === "--check-snapshot" && argv[i + 1]) args.snapshot = argv[++i];
    else if (argv[i] === "--add-archive" && argv[i + 2]) args.archive = { from: argv[++i], to: argv[++i] };
    else if (argv[i] === "--add-records" && argv[i + 2]) args.records = { from: argv[++i], to: argv[++i] };
    else if (argv[i] === "--previous" && argv[i + 1]) args.previous.push(argv[++i]);
    else if (argv[i] === "--keep-receipts" && argv[i + 2]) {
      const [from, to, vault, previous] = argv.slice(i + 1);
      args.receipts = { from, to, vault: vault ? { path: vault, previous } : null };
      break;
    } else if (argv[i] === "--base-db-path" && argv[i + 1] && !argv[i + 1].startsWith("-")) args.baseDbPath = argv[++i];
    else throw new Error(`unknown or incomplete argument: ${argv[i]}`);
  }
  return args;
}

function configuredBase() {
  const config = readPluginConfigFile(STATE_DIR);
  // A named layout keeps its registry here. Without its configuration the
  // default store would be checked against the wrong registry.
  const named = join(STATE_DIR, "_tombstones");
  if (!config && existsSync(named) && readdirSync(named).some(isDeletionRecord)) {
    throw new Error(`${named} has recorded deletions, but ${hostConfigPath()} has no configuration of this plugin. Pass --base-db-path`);
  }
  return configuredStoreRoot(config, STATE_DIR);
}

const lines = (rows) => process.stdout.write(`${rows.map((row) => row.join("\t")).join("\n")}\n`);

/** Whether a configured folder is there. One that cannot be read is an error. */
function isPresent({ key, path }) {
  if (!statSync(dirname(path), { throwIfNoEntry: false }) || !readdirSync(dirname(path)).includes(basename(path))) return false;
  if (!statSync(path).isDirectory()) throw new Error(`the configured folder ${path} (${key}) is no directory`);
  return true;
}

function printLive(baseDbPath) {
  const config = readPluginConfigFile(STATE_DIR);
  const live = configuredLiveData(config, STATE_DIR);
  const excluded = mediaSnapshotExclusions(config);
  lines([
    ["state", STATE_DIR], ["store", resolve(baseDbPath)], ["registry", tombstoneRegistryDir(baseDbPath)],
    ["generation", live.activeGeneration ?? "-"],
    ...live.places.map((place) => [isPresent(place) ? "place" : "missing", place.key, place.path]),
    ["places", JSON.stringify(live.places.filter(isPresent))],
    ["excluded", JSON.stringify(excluded)], ...excluded.map((name) => ["exclude", name]),
  ]);
}

const STORE_REL = join("memory", "lancedb-namespaced");
const readManifest = (dir) => JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));

/** Where the store of a snapshot belongs. Up to 7.29.3 `backup-snapshot.sh` always saved this folder of the state directory. */
const storeTarget = (manifest, live) => (typeof manifest.storeRoot === "string" ? live.storeRoot : join(STATE_DIR, STORE_REL));

/** `createdAt` of `backup-snapshot.sh` in milliseconds, NaN when it is none. It is local time. */
function takenAt({ createdAt }) {
  const [, year, month, ...rest] = (/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/.exec(createdAt) ?? []).map(Number);
  return new Date(year, month - 1, ...rest).getTime();
}

/**
 * What the restore replaced, in the safety copies of `restore-snapshot.sh`. An
 * interrupted restore comes first: the later one saved what that had put there.
 * A folder that no run replaced is still in its place.
 */
function replacedStore(dirs) {
  const live = configuredLiveData(readPluginConfigFile(STATE_DIR), STATE_DIR);
  const runs = dirs.map((dir) => {
    const own = readManifest(dir);
    // The snapshot of an interrupted run may be gone by now. Its safety copy names the store as well.
    return existsSync(own.restoredFrom) ? { dir, from: own.restoredFrom, manifest: readManifest(own.restoredFrom) } : { dir, from: dir, manifest: own };
  });
  const copies = runs.flatMap(({ dir, from, manifest }) => [[STORE_REL, storeTarget(manifest, live)], ...live.places.map(({ key, path }) => [join("places", key), path])]
    .filter(([name]) => existsSync(join(from, name))).map(([name, path]) => ({ real: realPath(path), path: join(dir, name) })));
  const locate = copyLocator(copies);
  // The store holds the snapshot of the last run. Without that snapshot nobody knows its age.
  const last = runs.at(-1);
  return { previous: (path) => locate(path) ?? path, takenAt: last.from === last.dir ? NaN : takenAt(last.manifest) };
}

/** Compare a snapshot of `backup-snapshot.sh` with the configuration. */
function checkSnapshot(dir) {
  const manifest = readManifest(dir);
  const config = readPluginConfigFile(STATE_DIR);
  const live = configuredLiveData(config, STATE_DIR);
  const copy = join(dir, STORE_REL);
  const whole = typeof manifest.storeRoot === "string";
  const saved = savedLocations(manifest, STATE_DIR);
  const target = storeTarget(manifest, live);
  if (whole && !existsSync(copy)) throw new Error("The snapshot holds no store");
  if (existsSync(copy)) {
    if (!whole && !isWithin(realPath(target), realPath(live.storeRoot))) {
      throw new Error(`The snapshot holds the store ${target}, the configured store is ${live.storeRoot}. `
        + "Put the matching openclaw.json back first, or copy the folder by hand");
    }
    const reason = snapshotMismatch({ saved, copy, target, live, selection: config?.reembedding });
    if (reason) throw new Error(reason);
  }
  const places = saved.places.map(({ key, path, link }) => {
    const place = live.places.find((configured) => configured.key === key);
    if (!place) throw new Error(unnamedPlace({ key, path, link }));
    if (!existsSync(join(dir, "places", key))) throw new Error(`The snapshot is damaged, places/${key} is missing`);
    return place;
  });
  const entries = (folder) => (existsSync(folder) ? readdirSync(folder) : []);
  const excluded = Array.isArray(manifest.excluded) ? manifest.excluded : null;
  if (excluded?.some((name) => !MEDIA_SNAPSHOT_NAMES.includes(name))) throw new Error("The snapshot is damaged, its manifest leaves out unknown entries");
  // A media space the snapshot neither holds nor names is replaced with the store. Only a link comes back.
  const removed = existsSync(copy)
    ? MEDIA_SNAPSHOT_NAMES.filter((name) => !excluded?.includes(name) && entries(target).includes(name) && !entries(copy).includes(name)
      && !lstatSync(join(target, name)).isSymbolicLink()) : [];
  lines([
    ["store", target], ["whole", String(whole)], ["generation", live.activeGeneration ?? "-"],
    ["places", JSON.stringify(places.filter(isPresent))],
    ["excluded", JSON.stringify(excluded ?? [])],
    ...(excluded ?? []).map((name) => ["exclude", name]), ...removed.map((name) => ["media", name]),
    ...places.map(({ key, path }) => ["place", key, path]),
    ...live.places.filter((place) => !places.includes(place) && isPresent(place)).map(({ key, path }) => ["kept", key, path]),
  ]);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.archive) {
    const { added, present } = await addMissingFiles(args.archive);
    process.stdout.write(`${added} archived files added, ${present} were there and stay\n`);
    return 0;
  }
  if (args.records) {
    const { restored, skipped } = await addMissingRecords({ ...args.records, isRecord: isRegistryRecord });
    if (restored.length > 0) process.stdout.write(`${restored.join("\n")}\n`);
    for (const entry of skipped) process.stderr.write(`warning: ${describeSkippedRecords(entry)}\n`);
    return 0;
  }
  if (args.receipts) {
    await keepGeneratedReceipts(args.receipts);
    return 0;
  }
  const baseDbPath = args.baseDbPath || configuredBase();
  if (args.live) {
    printLive(baseDbPath);
    return 0;
  }
  if (args.snapshot) {
    checkSnapshot(args.snapshot);
    return 0;
  }
  if (args.paths) {
    process.stdout.write(`${[STATE_DIR, resolve(baseDbPath), tombstoneRegistryDir(baseDbPath)].join("\n")}\n`);
    return 0;
  }
  const { ok, report } = await reapplyTombstones({
    baseDbPath, stateDir: STATE_DIR, apply: args.apply, repairTornTail: true,
    ...(args.previous.length > 0 ? replacedStore(args.previous) : {}),
  });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if (args.apply) for (const entry of report.unverified) process.stderr.write(`warning: ${describeUnverified(entry)}\n`);
  return ok ? 0 : 1;
}

main().then((code) => {
  process.exitCode = code;
}).catch((err) => {
  process.stderr.write(`reapply-tombstones failed: ${err?.message || err}\n`);
  process.exitCode = 1;
});
