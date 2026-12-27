/**
 * lib/lancedb-optimize.js (7.12.31)
 *
 * Plan und Zusammenfassung fuer die naechtliche LanceDB-Kompaktierung in
 * consolidate-daily. Jede Zeilenaenderung (Dynamik, Abrufzaehler, Emotion)
 * legt in LanceDB ein neues Fragment und eine neue Version an; ohne
 * `optimize()` wuchsen die Tabellen auf 352 (main) bzw. 845 (Bernhardine)
 * Fragmente mit Median 1 Zeile und ueber 1000 Versionen. Gemessen auf einer
 * Kopie von main: Vektorsuche 191 → 23 ms, Update 734 → 74 ms nach einem
 * `optimize()` (352 → 12 Fragmente, 8 s).
 */

const DEFAULT_KEEP_VERSIONS_HOURS = 24;
const MIN_KEEP_VERSIONS_HOURS = 1;
// 240 s: der Feature-Cron-RPC bricht nach 540 s ab; consolidate-daily traegt
// davor noch Kompaktierung, Decay und Graph-Prune.
const DEFAULT_TIMEOUT_MS = 240_000;

/**
 * @param {object} [cfg]  `dailyConsolidation.lancedbOptimize`
 * @param {number} [now]
 * @returns {{enabled: boolean, keepVersionsHours: number, cleanupOlderThan: Date, timeoutMs: number}}
 */
export function resolveLancedbOptimizePlan(cfg = {}, now = Date.now()) {
  const source = cfg && typeof cfg === "object" ? cfg : {};
  const enabled = source.enabled !== false;
  const rawHours = Number(source.keepVersionsHours);
  const keepVersionsHours = Number.isFinite(rawHours) && rawHours >= MIN_KEEP_VERSIONS_HOURS ? rawHours : DEFAULT_KEEP_VERSIONS_HOURS;
  const rawTimeout = Number(source.timeoutMs);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 10_000 ? Math.floor(rawTimeout) : DEFAULT_TIMEOUT_MS;
  return {
    enabled,
    keepVersionsHours,
    cleanupOlderThan: new Date(now - keepVersionsHours * 3_600_000),
    timeoutMs,
  };
}

/**
 * Report every committed add() and update() of a table handle, whoever calls it: each one writes a fragment. A delete, an
 * index build and optimize() write none and are not reported, so a compaction never counts itself.
 * @param {object} table Open LanceDB table; its two methods are replaced on this handle.
 * @param {() => void} onWrite Called after each commit that wrote rows; must not throw.
 */
export function reportTableWrites(table, onWrite) {
  for (const method of ["add", "update"]) {
    const write = table[method];
    if (typeof write !== "function") continue;
    table[method] = async (...args) => {
      const result = await write.apply(table, args);
      if (Number(result?.rowsUpdated ?? 1) > 0) onWrite();
      return result;
    };
  }
}

const toNumber = (value) => (typeof value === "bigint" ? Number(value) : Number.isFinite(Number(value)) ? Number(value) : 0);

/**
 * Flache, JSON-taugliche Zusammenfassung (BigInt → Number).
 * @param {object} [stats]  Ergebnis von table.optimize()
 * @param {object} [before] table.stats() vor dem Lauf
 * @param {object} [after]  table.stats() danach
 */
export function summarizeLancedbOptimize(stats = {}, before = null, after = null, extra = {}) {
  const fragments = (snapshot) => (snapshot?.fragmentStats ? {
    fragments: toNumber(snapshot.fragmentStats.numFragments),
    smallFragments: toNumber(snapshot.fragmentStats.numSmallFragments),
    medianRows: toNumber(snapshot.fragmentStats.lengths?.p50),
    bytes: toNumber(snapshot.totalBytes),
  } : null);
  return {
    fragmentsRemoved: toNumber(stats?.compaction?.fragmentsRemoved),
    fragmentsAdded: toNumber(stats?.compaction?.fragmentsAdded),
    filesRemoved: toNumber(stats?.compaction?.filesRemoved),
    oldVersionsRemoved: toNumber(stats?.prune?.oldVersionsRemoved),
    bytesRemoved: toNumber(stats?.prune?.bytesRemoved),
    before: fragments(before),
    after: fragments(after),
    // 7.12.45/46: Anzahl der Optimize-Anlaeufe (Retry bei Commit-Konflikt).
    attempts: Number.isFinite(Number(extra?.attempts)) ? Number(extra.attempts) : 1,
  };
}
