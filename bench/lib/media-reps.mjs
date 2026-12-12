/**
 * Wiederholungen des Messlaufs (`--reps N`): Kennzahlen je Wiederholung, Mittel und Spanne.
 *
 * `bench/report-reps.mjs` wertet jsonl-Laeufe von run.mjs je Frage aus und passt nicht auf diese Ergebnisform; die
 * Zusammenfassung hier ist deshalb eigen. Die Einzelergebnisse liegen als `media-<name>-r<k>.json` im Ergebnisverzeichnis,
 * die Zusammenfassung steht in `media-<name>.json` unter `reps`.
 */

/**
 * Skalare Kennzahlen eines Ergebnisses, flach mit Pfadschluessel.
 * @param {object} result Rueckgabe von runMeasurement
 * @returns {Record<string, number>}
 */
export function repMetrics(result) {
  const out = {};
  const put = (key, v) => { if (typeof v === "number" && Number.isFinite(v)) out[key] = v; };
  for (const [prefix, block] of Object.entries(result?.recall ?? {})) {
    for (const [path, r] of Object.entries(block.byPath ?? {})) {
      for (const [k, v] of Object.entries(r.recall ?? {})) put(`recall[${prefix}] ${path} R${k}`, v);
      put(`recall[${prefix}] ${path} MRR`, r.mrr);
    }
    put(`recall[${prefix}] arm p50 ms`, block.armTimeMs?.p50);
    put(`recall[${prefix}] arm p95 ms`, block.armTimeMs?.p95);
  }
  for (const k of ["@1", "@5", "@10"]) {
    put(`impact ohne Arm R${k}`, result?.impact?.withoutArm?.recall?.[k]);
    put(`impact mit Arm R${k}`, result?.impact?.withArm?.recall?.[k]);
    put(`fused R${k}`, result?.fused?.recall?.[k]);
  }
  put("impact geaenderte Rangfolgen", result?.impact?.reorderedQueries);
  put("cohere Zusatztokens je Recall", result?.cohereTokens?.meanExtra);
  put("wer", result?.wer?.wer);
  put("describe falsche Namen", result?.describe?.wrongNameRate);
  for (const [path, v] of Object.entries(result?.latencyMs ?? {})) { put(`latenz ${path} p50`, v?.p50); put(`latenz ${path} p95`, v?.p95); }
  const ls = result?.latencySplit;
  if (ls && !ls.skipped) {
    put("latenz warm text p50", ls.warm?.textMs?.p50); put("latenz warm text p95", ls.warm?.textMs?.p95);
    for (const [gap, b] of Object.entries(ls.cold ?? {})) { put(`latenz kalt ${gap} text p50`, b.textMs?.p50); put(`latenz kalt ${gap} text p95`, b.textMs?.p95); }
  }
  return out;
}

/**
 * Mittel und Spanne je Kennzahl ueber alle Wiederholungen, die sie liefern.
 * @param {object[]} results Ergebnisse je Wiederholung
 * @returns {{reps: number, metrics: Record<string, {n: number, mean: number, min: number, max: number, values: number[]}>}}
 */
export function summarizeReps(results) {
  const per = results.map(repMetrics);
  const keys = [...new Set(per.flatMap((m) => Object.keys(m)))].sort();
  const metrics = {};
  for (const key of keys) {
    const values = per.map((m) => m[key]).filter((v) => v !== undefined);
    metrics[key] = { n: values.length, mean: values.reduce((s, v) => s + v, 0) / values.length, min: Math.min(...values), max: Math.max(...values), values };
  }
  return { reps: results.length, metrics };
}

/**
 * Zusammenfassung als Markdown-Tabelle.
 * @param {{reps: number, metrics: object}} summary
 * @returns {string}
 */
export function renderRepsReport(summary) {
  const f = (x) => (Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(4));
  const lines = [`## Wiederholungen (${summary.reps})`, "", "| Kennzahl | n | Mittel | min | max | Spanne |", "|---|---|---|---|---|---|"];
  for (const [k, v] of Object.entries(summary.metrics)) lines.push(`| ${k} | ${v.n} | ${f(v.mean)} | ${f(v.min)} | ${f(v.max)} | ${f(v.max - v.min)} |`);
  return `${lines.join("\n")}\n`;
}
