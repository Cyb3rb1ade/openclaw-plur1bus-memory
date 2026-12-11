/**
 * Kostenbuch und Deckel fuer die bezahlten Cohere-Aufrufe des Medien-Messwerkzeugs (wie `run.mjs --cohere-cap` im Messstand).
 *
 * Das Buch ist eine JSON-Datei im Ergebnisverzeichnis und zaehlt ueber Laeufe hinweg. Vor jedem Aufruf wird die Schaetzung
 * reserviert: wuerde bestaetigter plus unbestaetigter Verbrauch plus Reservierung die Grenze ueberschreiten, wirft `reserve`
 * einen Fehler mit `code === "COHERE_CAP"` und der Aufruf geht nicht hinaus. Bestaetigt heisst `meta.billed_units.input_tokens`
 * der Antwort; ohne diese Zahl zaehlt die Schaetzung als unbestaetigt. Eine Sperrdatei verhindert zwei gleichzeitige Laeufe.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";

/** Tokens je Zeichen als Schaetzung vor dem Aufruf (Kalibrierung des Messstands, Cohere rerank-v5.0-fast). */
export const TOKENS_PER_CHAR = 0.2885;
export const LEDGER_FILE = "media-cohere-ledger.json";
export const EXIT_COHERE_CAP = 3;

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === "EPERM"; }
}

export class CohereCapError extends Error {
  constructor(message, detail) { super(message); this.name = "CohereCapError"; this.code = "COHERE_CAP"; this.detail = detail; }
}

/**
 * Schaetzung der Eingabetokens eines Rerank-Aufrufs.
 * @param {string} query
 * @param {string[]} documents
 * @returns {number}
 */
export function estimateRerankTokens(query, documents) {
  const chars = String(query).length + documents.reduce((s, d) => s + String(d).length, 0);
  return Math.ceil(chars * TOKENS_PER_CHAR);
}

export class MediaCohereLedger {
  /**
   * @param {{path: string, cap: number, tag: string}} opts
   */
  constructor({ path, cap, tag }) {
    if (!Number.isFinite(cap) || cap <= 0) throw new Error("--cohere-cap N: positive Zahl (Eingabe-Tokens) noetig");
    this.path = path;
    this.lockPath = `${path}.lock`;
    this.requestedCap = Math.floor(cap);
    this.tag = tag;
    this.reserved = 0;
    this.locked = false;
    this.data = null;
  }

  /** Sperre holen, Buch laden oder anlegen. Das Buch kann den Deckel nur senken, nie anheben. */
  open() {
    mkdirSync(dirname(this.path), { recursive: true });
    this.#lock();
    try {
      this.data = existsSync(this.path) ? JSON.parse(readFileSync(this.path, "utf8")) : {
        version: 1, created: new Date().toISOString(), cap: this.requestedCap,
        confirmedTokens: 0, unconfirmedTokens: 0, calls: 0, failedCalls: 0, refusals: [], runs: {},
      };
    } catch (error) {
      this.close();
      throw new Error(`Kostenbuch ${this.path} nicht lesbar: ${error.message}`);
    }
    this.cap = Math.min(Number(this.data.cap) || this.requestedCap, this.requestedCap);
    this.data.runs[this.tag] ??= { calls: 0, confirmedTokens: 0, unconfirmedTokens: 0, failedCalls: 0, starts: [] };
    this.data.runs[this.tag].starts.push(new Date().toISOString());
    this.#persist();
    return this;
  }

  #lock() {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(this.lockPath, "wx");
        writeSync(fd, `${process.pid}\n`);
        closeSync(fd);
        this.locked = true;
        return;
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
        const pid = Number(readFileSync(this.lockPath, "utf8").trim());
        if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) throw new Error(`Kostenbuch gesperrt durch PID ${pid} (${this.lockPath}): Laeufe nacheinander starten.`);
        unlinkSync(this.lockPath);
      }
    }
    throw new Error(`Sperre ${this.lockPath} nicht zu bekommen`);
  }

  /** Sperre freigeben (idempotent). */
  close() {
    if (!this.locked) return;
    this.locked = false;
    try { unlinkSync(this.lockPath); } catch { /* schon weg */ }
  }

  /** @returns {number} bestaetigt plus unbestaetigt */
  used() { return this.data.confirmedTokens + this.data.unconfirmedTokens; }

  /**
   * Schaetzung reservieren; bei Ueberschreitung Fehler vor dem Aufruf.
   * @param {number} est
   */
  reserve(est) {
    if (this.used() + this.reserved + est > this.cap) {
      this.data.refusals.push({ at: new Date().toISOString(), tag: this.tag, est, used: this.used(), cap: this.cap });
      this.#persist();
      throw new CohereCapError(`Cohere-Deckel erreicht: verbraucht ${this.used()}, Aufruf ~${est}, Deckel ${this.cap}. Kein weiterer bezahlter Aufruf.`, { used: this.used(), est, cap: this.cap });
    }
    this.reserved += est;
  }

  /**
   * Aufruf abrechnen.
   * @param {number} est reservierte Schaetzung
   * @param {number|null|undefined} billed gemessene Tokens der Antwort, sonst Schaetzung als unbestaetigt
   * @param {boolean} [answered] false bei Netzfehler (Schaetzung zaehlt unbestaetigt)
   */
  settle(est, billed, answered = true) {
    this.reserved -= est;
    const run = this.data.runs[this.tag];
    if (answered && Number.isFinite(billed)) {
      this.data.confirmedTokens += billed; run.confirmedTokens += billed; this.data.calls++; run.calls++;
    } else {
      this.data.unconfirmedTokens += est; run.unconfirmedTokens += est; this.data.failedCalls++; run.failedCalls++;
    }
    this.#persist();
  }

  #persist() {
    this.data.updated = new Date().toISOString();
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`);
    renameSync(tmp, this.path);
  }

  /** @returns {object} Kurzfassung fuer das Ergebnis (ohne Pfade der Gegenstelle) */
  summary() {
    const d = this.data;
    return { path: this.path, cap: this.cap, confirmedTokens: d.confirmedTokens, unconfirmedTokens: d.unconfirmedTokens, used: this.used(), calls: d.calls, failedCalls: d.failedCalls, refusals: d.refusals.length, run: { tag: this.tag, ...d.runs[this.tag] } };
  }
}

/**
 * Rerank-Funktion mit Deckel und Buchung umhuellen. Die Huelle ist die einzige Stelle, die bezahlt.
 * @param {(q: string, docs: string[], topN: number) => Promise<{ok: boolean, inputTokens?: number|null}>} rerank
 * @param {MediaCohereLedger} ledger
 * @returns {(q: string, docs: string[], topN: number) => Promise<object>}
 */
export function withCohereLedger(rerank, ledger) {
  return async (query, documents, topN) => {
    const est = estimateRerankTokens(query, documents);
    ledger.reserve(est);
    let res;
    try { res = await rerank(query, documents, topN); } catch (error) { ledger.settle(est, null, false); throw error; }
    ledger.settle(est, res?.ok ? res.inputTokens : null, Boolean(res?.ok));
    return res;
  };
}
