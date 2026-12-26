/**
 * Tests für /memory (Inspektions-Command).
 *
 * Nur reine Funktionen (parseQuery, formatResults, parseMemoryFeedback).
 */

import { test } from 'node:test';
import assert from 'node:assert';
import {
  parseQuery,
  formatResults,
  parseMemoryFeedback,
} from '../lib/telegram-commands/memory-query.js';

// ─── parseQuery: Zeit-Modus ──────────────────────────────────────────────

test('parseQuery erkennt "diese Woche"', () => {
  assert.deepStrictEqual(parseQuery('diese Woche'), { mode: 'time', range: 'this_week', explain: false });
});

test('parseQuery erkennt "heute"', () => {
  assert.deepStrictEqual(parseQuery('heute'), { mode: 'time', range: 'today', explain: false });
});

test('parseQuery erkennt "gestern"', () => {
  assert.deepStrictEqual(parseQuery('gestern'), { mode: 'time', range: 'yesterday', explain: false });
});

test('parseQuery erkennt Monatsnamen', () => {
  assert.deepStrictEqual(parseQuery('Mai'), { mode: 'time', range: 'month:Mai', explain: false });
  assert.deepStrictEqual(parseQuery('Januar'), { mode: 'time', range: 'month:Januar', explain: false });
});

// ─── parseQuery: Topic-Modus ─────────────────────────────────────────────

test('parseQuery erkennt "über X" Syntax', () => {
  assert.deepStrictEqual(parseQuery('über Eva'), { mode: 'topic', topic: 'Eva', filters: {}, explain: false });
});

test('parseQuery erkennt "was weißt du über X"', () => {
  assert.deepStrictEqual(parseQuery('was weißt du über Riva'), { mode: 'topic', topic: 'Riva', filters: {}, explain: false });
});

test('parseQuery default = topic mit ganzem Text wenn kein Schlüsselwort', () => {
  const result = parseQuery('PinchTab Bug');
  assert.strictEqual(result.mode, 'topic');
  assert.strictEqual(result.topic, 'PinchTab Bug');
});

test('parseQuery mit leerem Input → mode=help', () => {
  assert.deepStrictEqual(parseQuery(''), { mode: 'help' });
  assert.deepStrictEqual(parseQuery('   '), { mode: 'help' });
});

// ─── formatResults ──────────────────────────────────────────────────────

test('formatResults zeigt Titel + Quelle + Datum', () => {
  const items = [
    { title: 'PinchTab 0.11 läuft stabil', source: 'notiz', date: '2026-05-27' },
    { title: 'Wochenend-Trip mit Eva geplant', source: 'konversation', date: '2026-05-26' },
  ];
  const out = formatResults(items, { mode: 'time', range: 'this_week' }, { lang: 'de' });
  assert.ok(out.includes('🧠'), 'enthält Memory-Emoji');
  assert.ok(out.includes('PinchTab 0.11'), 'enthält ersten Titel');
  assert.ok(out.includes('Wochenend-Trip'), 'enthält zweiten Titel');
  assert.ok(out.includes('notiz') || out.includes('Notiz'), 'enthält Quelle');
});

test('formatResults zeigt "Mehr"-Hinweis bei >5 Treffern', () => {
  const items = Array.from({ length: 8 }, (_, i) => ({
    title: `Item ${i}`,
    source: 'notiz',
    date: '2026-05-27',
  }));
  const out = formatResults(items, { mode: 'time', range: 'this_week' }, { lang: 'de' });
  assert.ok(out.includes('Mehr'), 'enthält Mehr-Hinweis');
});

test('formatResults bei leerer Liste → freundliche Nachricht', () => {
  const out = formatResults([], { mode: 'time', range: 'this_week' }, { lang: 'de' });
  assert.ok(/keine|nichts|leer/i.test(out), 'enthält leere-Liste-Nachricht');
});

test('formatResults bei mode=help → Hilfe-Text', () => {
  const out = formatResults([], { mode: 'help' }, { lang: 'de' });
  assert.ok(/memory/i.test(out), 'enthält Hilfe');
  assert.ok(/über/i.test(out) || /Woche/i.test(out), 'enthält Beispiel');
});

test('parseMemoryFeedback akzeptiert nur UUIDs', () => {
  assert.strictEqual(parseMemoryFeedback('not-a-uuid +'), null);
  assert.deepStrictEqual(
    parseMemoryFeedback('11111111-1111-1111-1111-111111111111 +'),
    { memoryId: '11111111-1111-1111-1111-111111111111', feedback: 'positive' },
  );
});
