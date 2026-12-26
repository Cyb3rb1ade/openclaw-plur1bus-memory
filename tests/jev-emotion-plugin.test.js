import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from './helpers/temp-dir.js';
import { createRequire } from 'node:module';
import plugin from '../index.js';
import { EMOTION_DIMENSIONS } from '../lib/jevEmotion.js';

async function fixture(t, overrides = {}, routing = {}) {
  const root = makeTempDir('jev-plugin-');
  const hooks = new Map();
  const fetchOriginal = globalThis.fetch;
  const requests = [];
  const logs = [];
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body); requests.push(request);
    const answers = Object.fromEntries(Object.keys(request.questions).map(key => [key, key.endsWith('_source') ? { choice: 'own', confidence: 0.9 } : { score: 2, confidence: 0.9 }]));
    return { ok: true, json: async () => ({ answers }) };
  };
  const api = {
    pluginConfig: { baseDbPath: root, embedding: { provider: 'local-transformers', local: { dimensions: 384 } }, autoCapture: false, autoRecall: false, neo: { enabled: false }, obsidianBridge: { enabled: false }, gc: { enabled: false }, captureChunkingJev: { apiKey: 'offline-test-only' }, emotion: { jev: { enabled: true, agents: { main: true }, mode: 'active' } }, ...overrides },
    logger: Object.fromEntries(['info', 'warn', 'debug', 'error'].map(level => [level, (...args) => logs.push([level, ...args])])),
    resolvePath: value => value, registerTool() {}, registerCommand() {}, registerService() {},
    on(name, handler, options) { if (!hooks.has(name)) hooks.set(name, []); hooks.get(name).push({ handler, priority: options?.priority || 0 }); },
  };
  plugin.register(api, { importRouting: async () => ({ isIncognitoSessionKey: () => false, parseAgentSessionKey: value => { const m = /^agent:([^:]+):(.+)$/.exec(value); return m ? { agentId: m[1], rest: m[2] } : null; }, parseThreadSessionSuffix: value => ({ baseSessionKey: value, threadId: '' }), normalizeOptionalAccountId: value => value, normalizeMessageChannel: value => value, ...routing }) });
  const ctx = { agentId: 'main', sessionKey: 'agent:main:telegram:fixture', sessionId: 'session-fixture', runId: 'run-fixture', workspaceDir: root };
  const event = { currentUserMessage: 'Ja', currentUserMessageId: 'fixture-input', prompt: 'Ja' };
  async function prompt() {
    const results = [];
    for (const { handler } of [...(hooks.get('before_prompt_build') || [])].sort((a, b) => b.priority - a.priority)) results.push(await handler(event, ctx));
    return results;
  }
  t.after(async () => {
    for (const { handler } of hooks.get('gateway_stop') || []) await handler({}, {});
    globalThis.fetch = fetchOriginal;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, api, hooks, ctx, event, requests, prompt, logs };
}

test('real plugin registers independent owner with recall disabled and accepts short input', async t => {
  const f = await fixture(t);
  const results = await f.prompt();
  assert.equal(f.requests.length, 1);
  assert.ok(results.some(result => result?.prependContext?.includes('<jev-emotion>')));
  assert.ok(existsSync(join(f.root, '.emotional-state.json')));
  assert.ok(f.hooks.has('resolve_exec_env'));
});

test('real policy denies incognito/classifier failure/background internal memory command before Jev', async t => {
  for (const routing of [{ isIncognitoSessionKey: () => true }, { isIncognitoSessionKey: () => { throw new Error('unavailable'); } }]) {
    const f = await fixture(t, {}, routing);
    await f.prompt();
    assert.equal(f.requests.length, 0);
    assert.equal(existsSync(join(f.root, '.emotional-state.json')), false);
  }
  const f = await fixture(t);
  f.event.prompt = '/recall'; f.ctx.source = 'background';
  await f.prompt();
  assert.equal(f.requests.length, 0);
});

test('real recall path cannot prevent independent state when DB open fails', async t => {
  const f = await fixture(t, { autoRecall: true });
  writeFileSync(join(f.root, 'main'), 'blocks database directory');
  f.event.prompt = 'A real authored short request';
  f.event.currentUserMessage = f.event.prompt;
  const results = await f.prompt();
  assert.equal(f.requests.length, 1);
  assert.ok(results.some(result => result?.prependContext?.includes('<jev-emotion>')));
  assert.ok(existsSync(join(f.root, '.emotional-state.json')));
  // main logs the error class/code only (describeError); the store error differs per platform
  // (ENOTDIR on Linux, LanceDB GenericFailure on macOS/Windows).
  assert.match(JSON.stringify(f.logs), /recall (?:scheduler )?failed for agent=main/i);
});

test('standalone injector suppresses active enabled agent but retains shadow/other agents', async t => {
  const root = makeTempDir('jev-injector-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, '.emotional-state.json'), JSON.stringify({ label: 'ruhig', details: Object.fromEntries(EMOTION_DIMENSIONS.map(key => [key, 0.1])) }));
  const register = createRequire(import.meta.url)('../.openclaw/extensions/emotional-state-injector/index.js');
  let handler;
  const config = { plugins: { entries: { 'memory-lancedb-namespaced': { config: { emotion: { jev: { enabled: true, mode: 'active', agents: { main: true } } } } } } } };
  register({ config, on(_name, fn) { handler = fn; } });
  assert.equal(await handler({}, { agentId: 'main', workspaceDir: root }), undefined);
  assert.ok((await handler({}, { agentId: 'bernhardine', workspaceDir: root }))?.prependContext);
  config.plugins.entries['memory-lancedb-namespaced'].config.emotion.jev.mode = 'shadow';
  assert.ok((await handler({}, { agentId: 'main', workspaceDir: root }))?.prependContext);
});

test('N56-A-20 standalone injector follows the runtime for an agent the config spells differently', async t => {
  const { createJevEmotionRuntime, createSharedJevEmotionalPool } = await import('../lib/jevEmotionRuntime.js');
  const root = makeTempDir('jev-injector-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, '.emotional-state.json'), JSON.stringify({ label: 'ruhig', details: Object.fromEntries(EMOTION_DIMENSIONS.map(key => [key, 0.1])) }));
  const plugin = { baseDbPath: root, emotion: { jev: { enabled: true, mode: 'active', agents: { Coder: true } } } };
  assert.equal(createJevEmotionRuntime({ config: plugin, emotionalPool: createSharedJevEmotionalPool(plugin) }).isEnabled('coder'), true);
  const register = createRequire(import.meta.url)('../.openclaw/extensions/emotional-state-injector/index.js');
  let handler;
  register({ config: { plugins: { entries: { 'memory-lancedb-namespaced': { config: plugin } } } }, on(_name, fn) { handler = fn; } });
  assert.equal(await handler({}, { agentId: 'coder', workspaceDir: root }), undefined, 'the runtime already speaks for this agent');
  assert.ok((await handler({}, { agentId: 'bernhardine', workspaceDir: root }))?.prependContext);
});

test('N56-A-20 the prompt uses the temperament of an agent the config spells differently', async t => {
  const f = await fixture(t, { autoRecall: true, emotion: { temperaments: { Main: { preset: 'warm' } } } });
  f.event.prompt = 'A real authored short request';
  assert.match(JSON.stringify(await f.prompt()), /sanft widersprechen/);
});

test('actual legacy block skips inference, fallback and file writer in active mode', async t => {
  const { compileFunction } = await import('node:vm');
  const { formatMoodFile, extractMessageText } = await import('../lib/emotional-state.js');
  const { createSharedJevEmotionalPool, createJevEmotionRuntime } = await import('../lib/jevEmotionRuntime.js');
  const { resolveInside } = await import('../lib/sql-safety.js');
  const { throwIfAborted } = await import('../lib/abort.js');
  // main: the block lives in the engine's prompt assembler, with `hookCtx`.
  const source = readFileSync(new URL('../engine/recall/assemble-prompt-context.js', import.meta.url), 'utf8');
  const begin = source.indexOf('      const emoState = emotionalPool.get(agentId);');
  const end = source.indexOf('      // v5.4.0 — Graph-Edges', begin);
  assert.ok(begin > 0 && end > begin, 'legacy mood block found');
  const block = compileFunction(`return (async () => { ${source.slice(begin, end)} })();`, ['emotionalPool', 'agentId', 'jevEmotionRuntime', 'hookCtx', 'event', 'voiceMessages', 'signal', 'inferEmotionalValenceAsync', 'throwIfAborted', 'dbg', 'writeFileSync', 'join', 'formatMoodFile', 'extractMessageText', 'resolveInside', 'timer']);
  const root = makeTempDir('jev-legacy-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { baseDbPath: root, emotion: { jev: { enabled: true, mode: 'active', agents: { main: true } } } };
  const pool = createSharedJevEmotionalPool(config);
  const active = createJevEmotionRuntime({ config, emotionalPool: pool });
  // snapshot() always stamps a fresh `timestamp` (now), so two calls never
  // deep-equal on that field alone even with no state change — compare
  // everything else.
  const { timestamp: _beforeTimestamp, ...before } = pool.snapshot('main');
  const offlineInference = async () => { throw new Error('offline external model failure'); };
  const args = [pool, 'main', active, { workspaceDir: root }, { prompt: 'Ich bin traurig und einsam.' }, [{ role: 'user', content: 'Ich bin traurig und einsam.' }], undefined, offlineInference, throwIfAborted, () => {}, writeFileSync, join, formatMoodFile, extractMessageText, resolveInside, { start() {} }];
  await block(...args);
  const { timestamp: _afterTimestamp, ...after } = pool.snapshot('main');
  assert.deepEqual(after, before);
  assert.equal(existsSync(join(root, '.emotional-state.json')), false);
  args[2] = createJevEmotionRuntime({ config: { ...config, emotion: { jev: { ...config.emotion.jev, mode: 'shadow' } } }, emotionalPool: pool });
  await block(...args);
  assert.ok(existsSync(join(root, '.emotional-state.json')));
  assert.ok(existsSync(join(root, '.current-mood.txt')));
  assert.notDeepEqual(pool.snapshot('main'), before);
});
