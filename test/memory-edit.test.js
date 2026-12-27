/**
 * Tests für /vergiss + /korrigier (Direkteingriff).
 *
 * Pure Funktionen + DB-Methoden mit Fake-Adapter. NIEMALS echte Daten
 * verändern. Archive-First-Garantie wird hier verifiziert.
 */

import { test } from 'node:test';
import assert from 'node:assert';
import { existsSync, readFileSync, mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseCorrection,
  resolveCandidates,
  forgetCard,
  correctCard,
  renderCandidateChoice,
} from '../lib/telegram-commands/memory-edit.js';
import { createDbAdapter } from '../lib/db-adapter.js';

// ─── parseCorrection ────────────────────────────────────────────────────

test('parseCorrection erkennt "alt zu neu" Syntax', () => {
  assert.deepStrictEqual(parseCorrection('Evas Geburtstag ist 3. Juni zu 3. Juli'), {
    old: 'Evas Geburtstag ist 3. Juni',
    new: '3. Juli',
  });
});

test('parseCorrection erkennt "alt → neu" Syntax', () => {
  const r = parseCorrection('PinchTab 0.8 → 0.11');
  assert.strictEqual(r.old, 'PinchTab 0.8');
  assert.strictEqual(r.new, '0.11');
});

test('parseCorrection gibt null bei fehlendem Separator', () => {
  assert.strictEqual(parseCorrection('nur ein Text'), null);
});

test('parseCorrection ignoriert "zu" innerhalb von Wörtern', () => {
  // "zubereitet" enthält "zu", darf aber nicht splitten — wir splitten nur am
  // letzten freistehenden " zu " oder " → " als Separator.
  const r = parseCorrection('Essen wurde zubereitet zu Kaffee');
  assert.strictEqual(r.old, 'Essen wurde zubereitet');
  assert.strictEqual(r.new, 'Kaffee');
});

// ─── resolveCandidates ──────────────────────────────────────────────────

test('resolveCandidates gibt eindeutigen Treffer bei 1 Match', async () => {
  const fakeDb = {
    searchByTopic: async () => [{ id: 'card-1', title: 'Eva Geburtstag 3. Juni', score: 0.95 }],
  };
  const result = await resolveCandidates(fakeDb, 'agent', 'Eva Geburtstag');
  assert.strictEqual(result.unique, true);
  assert.strictEqual(result.card.id, 'card-1');
});

test('resolveCandidates gibt Auswahl bei ≥2 Matches', async () => {
  const fakeDb = {
    searchByTopic: async () => [
      { id: 'a', title: 'Eva 3. Juni', score: 0.8 },
      { id: 'b', title: 'Eva geht 3. Juli weg', score: 0.78 },
    ],
  };
  const result = await resolveCandidates(fakeDb, 'agent', 'Eva');
  assert.strictEqual(result.unique, false);
  assert.strictEqual(result.candidates.length, 2);
});

test('resolveCandidates gibt none bei leerer Ergebnisliste', async () => {
  const fakeDb = { searchByTopic: async () => [] };
  const result = await resolveCandidates(fakeDb, 'agent', 'nichts');
  assert.strictEqual(result.unique, false);
  assert.strictEqual(result.candidates.length, 0);
  assert.strictEqual(result.none, true);
});

test('resolveCandidates reicht ACL-Kontext an searchByTopic weiter', async () => {
  const calls = [];
  const fakeDb = {
    searchByTopic: async (_agent, _query, opts) => {
      calls.push(opts);
      return [{ id: 'card-1', title: 'Eva Geburtstag 3. Juni', score: 0.95 }];
    },
  };
  const ctx = { agentId: 'agent', workspaceId: 'ws-1', userId: 'u1' };
  const result = await resolveCandidates(fakeDb, 'agent', 'Eva Geburtstag', { ctx });
  assert.strictEqual(result.unique, true);
  assert.deepStrictEqual(calls, [{ limit: 5, ctx, forHumanEdit: true }]);
});

// ─── forgetCard — Archive-First-Garantie ─────────────────────────────────

test('forgetCard archiviert ZUERST, dann tombstoned', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'plur1bus-forget-'));
  try {
    const order = [];
    const id = '11111111-1111-4111-8111-111111111111';
    const fakeDb = {
      getCard: async (agent, id) => {
        order.push('getCard');
        return { id, title: 'Test', text: 'Test-Inhalt', source: 'notiz', date: '2026-05-28', scope: 'agent-private' };
      },
      tombstoneCard: async (agent, id) => {
        order.push('tombstoneCard');
        return { ok: true, id };
      },
    };
    const result = await forgetCard(fakeDb, 'agent-x', id, { archiveDir: tmpRoot, workspaceDir: tmpRoot });
    assert.strictEqual(result.ok, true);
    // Reihenfolge: getCard → archive-write → tombstoneCard (kein physischer Delete)
    assert.deepStrictEqual(order, ['getCard', 'tombstoneCard']);
    // Archive existiert
    const agentDir = join(tmpRoot, 'agent-x');
    assert.ok(existsSync(agentDir), 'agent-dir existiert');
    const files = readdirSync(agentDir);
    assert.strictEqual(files.length, 1);
    assert.match(files[0], /11111111-1111-4111-8111-111111111111\.json$/);
    const archived = JSON.parse(readFileSync(join(agentDir, files[0]), 'utf8'));
    assert.strictEqual(archived.id, id);
    assert.strictEqual(archived.title, 'Test');
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('forgetCard scheitert wenn Card nicht existiert', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'plur1bus-forget-'));
  try {
    const fakeDb = {
      getCard: async () => null,
      tombstoneCard: async () => { throw new Error('should not tombstone'); },
    };
    const result = await forgetCard(fakeDb, 'agent', '11111111-1111-4111-8111-111111111111', { archiveDir: tmpRoot, lang: 'de' });
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /nicht gefunden/i);
    assert.strictEqual(result.code, 'not-found');
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('forgetCard tombstoned NICHT wenn Archive-Schreiben fehlschlägt', async () => {
  // archiveDir zeigt auf eine EXISTIERENDE Datei (nicht Verzeichnis) → mkdir scheitert
  const tmpRoot = mkdtempSync(join(tmpdir(), 'plur1bus-fail-'));
  const fakeFile = join(tmpRoot, 'a-file-not-a-dir');
  writeFileSync(fakeFile, 'not a dir');
  let tombstoned = false;
  const fakeDb = {
    getCard: async (a, id) => ({ id, title: 'T', text: 'x', scope: 'agent-private' }),
    tombstoneCard: async () => { tombstoned = true; return { ok: true }; },
  };
  try {
    const result = await forgetCard(fakeDb, 'agent', '11111111-1111-4111-8111-111111111111', { archiveDir: fakeFile });
    assert.strictEqual(result.ok, false, 'sollte fehlschlagen');
    assert.strictEqual(tombstoned, false, 'tombstoneCard wurde NICHT aufgerufen');
    assert.strictEqual(result.code, 'storage');
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ─── correctCard ────────────────────────────────────────────────────────

test('correctCard archiviert + ruft updateCard', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'plur1bus-correct-'));
  try {
    const calls = [];
    const fakeDb = {
      getCard: async (a, id) => ({ id, title: 'T', text: 'alt-Inhalt' }),
      updateCard: async (a, id, content) => {
        calls.push({ id, content });
        return { ok: true };
      },
    };
    const result = await correctCard(fakeDb, 'agent', 'card-1', 'neu-Inhalt', { archiveDir: tmpRoot, workspaceDir: tmpRoot });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].content, 'neu-Inhalt');
    const agentDir = join(tmpRoot, 'agent');
    assert.ok(existsSync(agentDir));
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('correctCard fängt updateCard-Error ab und gibt generische Nachricht', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'plur1bus-correct-'));
  try {
    const fakeDb = {
      getCard: async (a, id) => ({ id, title: 'T', text: 'x' }),
      updateCard: async () => { throw new Error('updateCard gesperrt in Phase 4b'); },
    };
    const result = await correctCard(fakeDb, 'agent', 'card-1', 'neu', { archiveDir: tmpRoot });
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /internal error/i);
    assert.doesNotMatch(result.error, /Phase 4b|gesperrt/i);
    assert.strictEqual(result.code, 'storage');
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// fix round 1, E1-R10: a non-throwing updateCard refusal must never be
// reported as success, must map to the right code, and must not write a
// `memory.updated` audit line (the mutation never happened).
test('correctCard meldet tombstone_blocked von updateCard als code "conflict", nicht ok:true', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'plur1bus-correct-conflict-'));
  const workspaceDir = mkdtempSync(join(tmpdir(), 'plur1bus-correct-ws-'));
  try {
    const fakeDb = {
      getCard: async (a, id) => ({ id, title: 'T', text: 'alt', status: 'active' }),
      updateCard: async () => ({ ok: false, action: 'tombstone_blocked', reason: 'tombstone_blocked', id: 'card-1' }),
    };
    const result = await correctCard(fakeDb, 'agent', 'card-1', 'neu', { archiveDir: tmpRoot, workspaceDir });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'conflict');
    assert.ok(!existsSync(join(workspaceDir, '.adaptive-learning', 'destructive-ops.jsonl')), 'kein Audit-Eintrag bei ok:false');
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test('correctCard meldet eine andere nicht-werfende updateCard-Ablehnung als code "storage"', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'plur1bus-correct-other-'));
  const workspaceDir = mkdtempSync(join(tmpdir(), 'plur1bus-correct-ws2-'));
  try {
    const fakeDb = {
      getCard: async (a, id) => ({ id, title: 'T', text: 'alt', status: 'active' }),
      updateCard: async () => ({ ok: false, reason: 'no-table' }),
    };
    const result = await correctCard(fakeDb, 'agent', 'card-1', 'neu', { archiveDir: tmpRoot, workspaceDir });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.code, 'storage');
    assert.ok(!existsSync(join(workspaceDir, '.adaptive-learning', 'destructive-ops.jsonl')), 'kein Audit-Eintrag bei ok:false');
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test('correctCard gibt bei Erfolg additiv newId aus updateCard zurück', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'plur1bus-correct-newid-'));
  try {
    const fakeDb = {
      getCard: async (a, id) => ({ id, title: 'T', text: 'alt', status: 'active' }),
      updateCard: async () => ({ ok: true, id: 'new-card-id', previousId: 'card-1' }),
    };
    const result = await correctCard(fakeDb, 'agent', 'card-1', 'neu', { archiveDir: tmpRoot, workspaceDir: tmpRoot });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.newId, 'new-card-id');
    assert.strictEqual(result.id, 'card-1');
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// ─── renderCandidateChoice ──────────────────────────────────────────────

// ─── db-adapter updateCard mit Embedder ─────────────────────────────────

/**
 * Baut einen In-Memory-Stub für eine LanceDB-Tabelle, der die in db-adapter
 * benutzten Methoden simuliert (query/where/limit/toArray, delete, add, update,
 * schema, addColumns).
 */
function makeFakeTable(initialRows = [], schemaFields = []) {
  let rows = [...initialRows];
  let fields = schemaFields.length > 0 ? [...schemaFields] : [
    { name: 'id' }, { name: 'text' }, { name: 'summary' }, { name: 'vector' },
    { name: 'createdAt' }, { name: 'origin' }, { name: 'category' },
  ];
  const table = {
    _rows: () => rows,
    query() {
      let _where = null;
      let _limit = Infinity;
      let _select = null;
      const builder = {
        where(expr) { _where = expr; return builder; },
        limit(n) { _limit = n; return builder; },
        // Spalten-Projektion wie der echte LanceDB-Query-Builder. Ohne diese
        // Methode wirft jeder select()-Aufruf einen TypeError, den der
        // catch-Block in db-adapter zu einem leeren Ergebnis verschluckt —
        // der Test sähe dann "nichts gefunden" statt des echten Fehlers.
        select(cols) {
          _select = Array.isArray(cols) ? [...cols] : null;
          return builder;
        },
        async toArray() {
          let out = rows;
          if (_where) {
            // Sehr einfacher Parser: handhabt `id = "X"`, `id = 'X'`,
            // `createdAt >= NUM`, `createdAt <= NUM`, AND-Kombinationen.
            out = rows.filter(r => evalWhere(r, _where));
          }
          out = out.slice(0, _limit);
          if (_select) {
            out = out.map(r => Object.fromEntries(
              Object.entries(r).filter(([k]) => _select.includes(k)),
            ));
          }
          return out;
        },
      };
      return builder;
    },
    async delete(expr) {
      rows = rows.filter(r => !evalWhere(r, expr));
    },
    async add(newRows) {
      for (const r of newRows) rows.push({ ...r });
    },
    async update(opts) {
      const where = opts.where;
      const values = opts.values || {};
      let count = 0;
      for (const r of rows) {
        if (evalWhere(r, where)) {
          for (const k of Object.keys(values)) r[k] = values[k];
          count += 1;
        }
      }
      return { rowsUpdated: count };
    },
    async schema() { return { fields }; },
    async addColumns(cols) {
      for (const c of cols) {
        if (!fields.some(f => f.name === c.name)) {
          fields.push({ name: c.name });
          // Default-Wert aus valueSql interpretieren (sehr lax)
          let def = null;
          if (c.valueSql === "''") def = '';
          else if (c.valueSql === '0') def = 0;
          for (const r of rows) if (!(c.name in r)) r[c.name] = def;
        }
      }
    },
  };
  return table;
}

/** Trennt `expr` am Operator, aber nur auf Klammer-Ebene 0. */
function splitTopLevel(expr, op) {
  const parts = [];
  const re = new RegExp(`\\s${op}\\s`, 'ig');
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    if (depth !== 0) continue;
    re.lastIndex = i;
    const m = re.exec(expr);
    if (m && m.index === i) {
      parts.push(expr.slice(start, i));
      i = re.lastIndex - 1;
      start = re.lastIndex;
    }
  }
  parts.push(expr.slice(start));
  return parts.length > 1 ? parts : null;
}

function evalWhere(row, expr) {
  if (!expr) return true;
  let e = String(expr).trim();

  // Aeussere Klammern abstreifen, solange sie den ganzen Ausdruck umschliessen.
  for (;;) {
    if (!(e.startsWith('(') && e.endsWith(')'))) break;
    const inner = e.slice(1, -1);
    let depth = 0;
    let wraps = true;
    for (const ch of inner) {
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      if (depth < 0) { wraps = false; break; }
    }
    if (!wraps || depth !== 0) break;
    e = inner.trim();
  }

  // OR bindet schwaecher als AND, deshalb zuerst darauf trennen — beides
  // klammer-sensitiv, sonst zerlegt `a AND (b OR c)` falsch.
  const orParts = splitTopLevel(e, 'OR');
  if (orParts) return orParts.some(p => evalWhere(row, p.trim()));
  const andParts = splitTopLevel(e, 'AND');
  if (andParts) return andParts.every(p => evalWhere(row, p.trim()));

  // id = "X" or id = 'X'
  let m = e.match(/^id\s*=\s*['"]([^'"]+)['"]$/);
  if (m) return String(row.id) === m[1];
  // createdAt >= N
  m = e.match(/^createdAt\s*>=\s*([0-9.]+)$/);
  if (m) return Number(row.createdAt) >= Number(m[1]);
  m = e.match(/^createdAt\s*<=\s*([0-9.]+)$/);
  if (m) return Number(row.createdAt) <= Number(m[1]);
  // `spalte IS NULL` — Wert fehlt oder ist null
  m = e.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+IS\s+NULL$/i);
  if (m) return row[m[1]] === undefined || row[m[1]] === null;
  // SQL inequality excludes NULL; the caller's explicit IS NULL branch admits it.
  m = e.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*!=\s*'([^']*)'$/);
  if (m) return row[m[1]] != null && String(row[m[1]]) !== m[2];
  // `spalte = 'wert'`, inklusive leerem String
  m = e.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*'([^']*)'$/);
  if (m) return String(row[m[1]] ?? '') === m[2];
  // Boolean-/Integer-Literale wie die gepushte confirmed-Klausel
  m = e.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(true|false|[0-9]+)$/i);
  if (m) {
    const value = m[2].toLowerCase();
    if (value === 'true') return row[m[1]] === true || row[m[1]] === 1 || row[m[1]] === 'true' || row[m[1]] === '1';
    if (value === 'false') return row[m[1]] === false || row[m[1]] === 0 || row[m[1]] === 'false' || row[m[1]] === '0';
    return Number(row[m[1]]) === Number(value);
  }
  return false;
}

// Valide UUIDs für Fixtures — db-adapter validiert IDs inzwischen strikt (sql-safety safeUuid)
const UUID_1 = '00000000-0000-4000-8000-000000000001';
const UUID_2 = '00000000-0000-4000-8000-000000000002';

test('db-adapter updateCard mit Embedder: ruft embed() + persistiert neuen Text/Vektor', async () => {
  const fakeTable = makeFakeTable([
    { id: UUID_1, text: 'alt-Inhalt', summary: 'alt', sourceMessageId: 'msg-' + 'a'.repeat(64), vector: [0.1, 0.2], createdAt: Date.now(), origin: 'dm', category: 'fakt' },
  ]);
  let embedCalls = 0;
  const fakeEmbedder = {
    embed: async (text) => {
      embedCalls += 1;
      // Neuer Vektor: hash-artig deterministisch aus length
      return [text.length / 100, 0.5];
    },
  };
  const adapter = createDbAdapter({
    getTable: async () => fakeTable,
    embedder: fakeEmbedder,
  });
  const res = await adapter.updateCard('agent', UUID_1, 'neuer-Inhalt');
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.previousId, UUID_1, 'previousId zeigt auf alte Card');
  assert.strictEqual(embedCalls, 1, 'embed wurde genau 1x aufgerufen');
  // Safe-Update-Semantik: neue Version wird angelegt, alte als superseded markiert
  const rows = fakeTable._rows();
  assert.strictEqual(rows.length, 2, 'Row-Count ist 2 (alte + neue Version)');
  const oldRow = rows.find((r) => r.id === UUID_1);
  const newRow = rows.find((r) => r.id === res.id);
  assert.ok(oldRow, 'alte Row existiert noch');
  assert.strictEqual(oldRow.status, 'superseded', 'alte Row ist superseded');
  assert.strictEqual(oldRow.supersededBy, res.id, 'alte Row verweist auf neue Version');
  assert.ok(newRow, 'neue Row existiert');
  assert.strictEqual(oldRow.sourceMessageId, 'msg-' + 'a'.repeat(64));
  assert.strictEqual(newRow.sourceMessageId, '');
  assert.strictEqual(newRow.text, 'neuer-Inhalt', 'Text aktualisiert');
  assert.deepStrictEqual(newRow.vector, ['neuer-Inhalt'.length / 100, 0.5], 'Vektor aktualisiert');
  assert.strictEqual(newRow.previousVersion, UUID_1, 'neue Row verweist auf Vorgänger');
  assert.strictEqual(newRow.status, 'active', 'neue Row ist active');
});

test('db-adapter updateCard ohne Embedder: hard-fail (rückwärts-kompatibel)', async () => {
  const fakeTable = makeFakeTable([
    { id: 'card-1', text: 'alt', vector: [0.1], createdAt: 0, origin: 'dm' },
  ]);
  const adapter = createDbAdapter({ getTable: async () => fakeTable });
  await assert.rejects(
    () => adapter.updateCard('agent', 'card-1', 'neu'),
    /Embedder-Injection|gesperrt|nicht möglich/i,
  );
});

test('db-adapter findRecentUnclassified: filtert leeres type + sinceMinutes', async () => {
  const now = Date.now();
  // Schema mit type-Spalte, wie es nach ensureClassificationColumns aussieht.
  // Ohne sie waere die Fixture unrealistisch: LanceDB kann keinen Wert in einer
  // Spalte fuehren, die das Schema nicht kennt — und findRecentUnclassified
  // leitet seine Projektion aus genau diesem Schema ab.
  const fakeTable = makeFakeTable([
    { id: '00000000-0000-4000-8000-000000000011', text: 'frisch ohne type', vector: [0], createdAt: now - 5 * 60_000, origin: 'dm' },
    { id: '00000000-0000-4000-8000-000000000012', text: 'frisch mit type', vector: [0], createdAt: now - 5 * 60_000, origin: 'dm', type: 'person' },
    { id: '00000000-0000-4000-8000-000000000013', text: 'alt ohne type', vector: [0], createdAt: now - 60 * 60_000, origin: 'dm' },
  ], [
    { name: 'id' }, { name: 'text' }, { name: 'summary' }, { name: 'vector' },
    { name: 'createdAt' }, { name: 'origin' }, { name: 'category' }, { name: 'type' }, { name: 'confirmed' },
  ]);
  const adapter = createDbAdapter({ getTable: async () => fakeTable });
  const out = await adapter.findRecentUnclassified('agent', { sinceMinutes: 30 });
  // r1 ist drin (frisch + ohne type), r2 nicht (hat type), r3 nicht (zu alt)
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].id, '00000000-0000-4000-8000-000000000011');
  assert.ok('content' in out[0], 'content-Feld für Classifier vorhanden');
});

test('fake SQL dream guard preserves ordinary and null provenance', () => {
  const guard = "(origin IS NULL OR origin != 'dream') AND (memoryClass IS NULL OR memoryClass != 'dream')";
  for (const row of [{}, { origin: null }, { origin: 'dm', memoryClass: 'standard' }]) {
    assert.strictEqual(evalWhere(row, guard), true);
  }
  for (const row of [{ origin: 'dream' }, { memoryClass: 'dream' }]) {
    assert.strictEqual(evalWhere(row, guard), false);
  }
  assert.strictEqual(evalWhere({ origin: null }, "origin != 'dream'"), false);
});

test('db-adapter updateCardType: setzt type-Spalte', async () => {
  const fakeTable = makeFakeTable([
    { id: UUID_2, text: 'foo', vector: [0], createdAt: 0, origin: 'dm' },
  ]);
  const adapter = createDbAdapter({ getTable: async () => fakeTable });
  const res = await adapter.updateCardType('agent', UUID_2, 'person');
  assert.strictEqual(res.ok, true);
  assert.strictEqual(fakeTable._rows()[0].type, 'person');
});

test('db-adapter findUnconfirmedCritical: filtert CRITICAL + unconfirmed + älter als olderThan', async () => {
  const now = Date.now();
  const old = now - 25 * 3600_000;
  const fresh = now - 1 * 3600_000;
  const fakeTable = makeFakeTable([
    { id: '00000000-0000-4000-8000-000000000014', text: 'old critical unconfirmed', vector: [0], createdAt: old, origin: 'dm', type: 'person', confirmed: 0 },
    { id: '00000000-0000-4000-8000-000000000015', text: 'old critical confirmed', vector: [0], createdAt: old, origin: 'dm', type: 'person', confirmed: 1 },
    { id: '00000000-0000-4000-8000-000000000016', text: 'old non-critical', vector: [0], createdAt: old, origin: 'dm', type: 'fakt', confirmed: 0 },
    { id: '00000000-0000-4000-8000-000000000017', text: 'fresh critical unconfirmed', vector: [0], createdAt: fresh, origin: 'dm', type: 'person', confirmed: 0 },
  ], ['id', 'text', 'vector', 'createdAt', 'origin', 'type', 'confirmed'].map(name => ({ name })));
  const adapter = createDbAdapter({ getTable: async () => fakeTable });
  const cutoff = now - 24 * 3600_000;
  const out = await adapter.findUnconfirmedCritical('agent', { olderThan: cutoff });
  assert.strictEqual(out.length, 1);
  assert.strictEqual(out[0].id, '00000000-0000-4000-8000-000000000014');
});

test('db-adapter markConfirmed: setzt confirmed=1', async () => {
  const fakeTable = makeFakeTable([
    { id: UUID_2, text: 'foo', vector: [0], createdAt: 0, origin: 'dm', confirmed: 0 },
  ]);
  const adapter = createDbAdapter({ getTable: async () => fakeTable });
  const res = await adapter.markConfirmed('agent', UUID_2);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(fakeTable._rows()[0].confirmed, 1);
});

// ─── Schema-Migration Bug-Fixes (v5) ─────────────────────────────────────

test('db-adapter ensureClassificationColumns: einzelner addColumns-Fehler blockiert nicht die restlichen Spalten', async () => {
  const fields = [{ name: 'id' }, { name: 'text' }];
  let addCalls = [];
  const fakeTable = {
    _rows: () => [],
    query() { return { where() { return this; }, limit() { return this; }, async toArray() { return []; } }; },
    async schema() { return { fields }; },
    async addColumns(cols) {
      for (const c of cols) {
        addCalls.push(c.name);
        if (c.name === 'type') throw new Error('simulated type column lock');
        if (!fields.some(f => f.name === c.name)) fields.push({ name: c.name });
      }
    },
  };
  const adapter = createDbAdapter({ getTable: async () => fakeTable });
  await adapter._ensureClassificationColumns('agent', fakeTable);
  // 'type' ist fehlgeschlagen, aber 'confirmed' sollte trotzdem versucht worden sein
  assert.ok(addCalls.includes('confirmed'), 'confirmed-Spalte wurde trotz type-Fehler versucht');
  // Weil type fehlgeschlagen ist, darf schemaExtended NICHT gesetzt sein
  // → nächster Aufruf retryt 'type', aber 'confirmed' ist bereits im Schema
  addCalls = [];
  await adapter._ensureClassificationColumns('agent', fakeTable);
  assert.ok(addCalls.includes('type'), 'type wird bei Retry erneut versucht');
  assert.ok(!addCalls.includes('confirmed'), 'confirmed wird bei Retry NICHT erneut versucht (bereits erfolgreich)');
});

test('db-adapter ensureClassificationColumns: schemaExtended wird bei Fehler NICHT gesetzt', async () => {
  const fields = [{ name: 'id' }];
  const fakeTable = {
    query() { return { where() { return this; }, limit() { return this; }, async toArray() { return []; } }; },
    async schema() { return { fields }; },
    async addColumns() { throw new Error('lock'); },
  };
  const adapter = createDbAdapter({ getTable: async () => fakeTable });
  await adapter._ensureClassificationColumns('agent', fakeTable);
  // Retry sollte erneut addColumns aufrufen, weil schemaExtended nicht gesetzt ist
  let secondCall = false;
  const failingTable2 = {
    query() { return { where() { return this; }, limit() { return this; }, async toArray() { return []; } }; },
    async schema() { return { fields }; },
    async addColumns() { secondCall = true; },
  };
  await adapter._ensureClassificationColumns('agent', failingTable2);
  assert.ok(secondCall, 'Retry fand statt, weil schemaExtended bei Fehler nicht gesetzt wurde');
});

// ─── renderCandidateChoice ──────────────────────────────────────────────

test('renderCandidateChoice gibt numerierte Liste + Buttons', () => {
  const candidates = [
    { id: 'a', title: 'Eva 3. Juni', source: 'notiz', date: '2026-05-27' },
    { id: 'b', title: 'Eva geht 3. Juli weg', source: 'konversation', date: '2026-05-28' },
  ];
  const result = renderCandidateChoice(candidates, 'forget');
  assert.ok(result.text.includes('1.'));
  assert.ok(result.text.includes('2.'));
  assert.ok(result.text.includes('Eva 3. Juni'));
  // Inline-Keyboard mit callback_data forget:<id>
  assert.ok(Array.isArray(result.inline_keyboard));
  assert.strictEqual(result.inline_keyboard.length, 2);
  assert.strictEqual(result.inline_keyboard[0][0].callback_data, 'forget:a');
  assert.strictEqual(result.inline_keyboard[1][0].callback_data, 'forget:b');
});

test("N52-2-13 split a correction at the last arrow", () => {
  for (const sep of ["->", "→"]) {
    assert.equal(parseCorrection("Berlin -> Wien " + sep), null);
    assert.deepEqual(parseCorrection("Berlin -> Wien " + sep + " München"), { old: "Berlin -> Wien", new: "München", ambiguous: true, arrow: true });
  }
});
