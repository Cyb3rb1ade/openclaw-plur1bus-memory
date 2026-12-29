import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const asset = file => readFileSync(new URL('../hermes-dashboard/plur1bus/' + file, import.meta.url), 'utf8');
const desktop = asset('desktop/plugin.js'), web = asset('dashboard/dist/index.js');
const visit = (node, type) => (!node || typeof node !== 'object' ? [] :
  [...(node.type === type || node.type?.name === type ? [node] : []),
    ...(Array.isArray(node) ? node : node.children || []).flatMap(child => visit(child, type))]);
const text = node => node == null ? '' : typeof node !== 'object' ? String(node)
  : (Array.isArray(node) ? node : node.children || []).map(text).join(' ');
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup(host, request = async () => ({}), lang = 'en') {
  let slots = [], cursor, effects = [], initial;
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(value) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = value;
      return [slots[i], next => { slots[i] = typeof next === 'function' ? next(slots[i]) : next; }];
    },
    useRef(value) { return this.useState({ current: value })[0]; },
    useEffect(fn) { if (initial) effects.push(fn); },
    useCallback: fn => fn,
  };
  const context = { React: react, sdk: { host: { state: { profile: { get: () => 'a' }, connectionId: { get: () => 'local' } } } },
    window: { document: { documentElement: { lang } }, __HERMES_PLUGIN_SDK__: { React: react, fetchJSON: request },
      __HERMES_PLUGINS__: { register() {} } } };
  const api = vm.runInNewContext(host === 'desktop'
    ? desktop.split('export default')[0].replace(/^import .*$/gm, '').replace(/^export /gm, '') +
      '\ntranslateLocale = () => "en"; ({ ValueEditor, FeatureStatus, MediaPanel, panel: FeatureSettings })'
    : web.replace('registry.register("plur1bus", StatusPage);', 'return { ValueEditor, StatusPage, MediaPanel, HealthPanel, ObsidianPanel, panel: SettingsPanel };'), context);
  function mount(component, props = {}) {
    slots = []; initial = true;
    return () => {
      cursor = 0;
      const tree = component({ rest: request, ...props });
      initial = false;
      for (const f of effects.splice(0)) f();
      return tree;
    };
  }
  return { ...api, mount };
}

const lines = { id: 'obsidianBridge.noteImportExclude', group: 'Obsidian', label: 'Exclude notes',
  value: 'Drafts/**', editor: 'lines', choices: [], maxLength: 25700 };
for (const host of ['desktop', 'dashboard']) {
  test(host + ' edits vault patterns by line, rejects malformed drafts and keeps unsaved input separate', () => {
    const app = setup(host), payloads = [];
    const params = { setting: lines, busy: false, drafts: new Map(), preview: (...args) => payloads.push(args) };
    let render = app.mount(app.ValueEditor, params);
    const area = () => visit(render(), 'textarea')[0].props;
    const review = () => visit(render(), 'button').find(btn => /Review/.test(text(btn))).props;
    assert.equal(area().value, 'Drafts/**');
    assert.equal(area().maxLength, 25700);
    assert.equal(review().disabled, true);
    area().onChange({ target: { value: 'abc\n\nPrivate/**' } });
    assert.equal(review().disabled, true);
    area().onChange({ target: { value: 'Docs/**\nPrivate/**\n' } });
    render = app.mount(app.ValueEditor, params); // returning from a search filter
    assert.equal(area().value, 'Docs/**\nPrivate/**\n');
    assert.equal(review().disabled, false);
    review().onClick();
    assert.deepEqual(payloads, [[lines.id, 'Docs/**\nPrivate/**']]);
    assert.equal(visit(app.mount(app.ValueEditor, { ...params, busy: true, drafts: new Map() })(), 'textarea')[0].props.value, lines.value);
    assert.equal(area().disabled, false);
  });
  test(host + ' does not use the entire profile revision as an editor remount key', async () => {
    const data = { profile: 'a', agentId: 'writer', revision: 'unrelated', settings: [lines,
      { id: 'schicht15.knowledgeMaxTokens', value: 12345, minimum: 4000, maximum: 128000, choices: [] }] };
    const app = setup(host, async () => structuredClone(data));
    const render = app.mount(app.panel);
    render(); await tick();
    const editors = visit(render(), 'ValueEditor');
    assert.equal(editors.length, 2);
    assert.notEqual(editors[1].props.key, data.revision);
    assert.ok(editors[0].props.drafts);
    assert.equal(editors[0].props.drafts, editors[1].props.drafts);
  });
  test(host + ' leaves unchanged text and out-of-range numbers uncommittable', () => {
    const app = setup(host);
    const render = app.mount(app.ValueEditor, { setting: { id: 'time', editor: 'text', value: 'Europe/Berlin' }, busy: false });
    assert.equal(visit(render(), 'button')[0].props.disabled, true);
    const number = app.mount(app.ValueEditor, { setting: { id: 'size', value: 88, minimum: 20, maximum: 99 } });
    visit(number(), 'input')[0].props.onChange({ target: { value: '100' } });
    assert.ok(visit(number(), 'button')[0].props.disabled);
  });
}

test('desktop counts enabled switches separately from paused settings', () => {
  const app = setup('desktop');
  const summary = app.FeatureStatus({ settings: [{ value: true }, { value: true, effectiveValue: false }, { value: false }] });
  assert.match(text(summary), /1 of 3 switches on/);
  assert.match(text(summary), /1 paused/);
});

test('web ignores stale status and keeps the active profile available if only Workshop fails', async () => {
  let first, n = 0;
  const app = setup('dashboard', async url => {
    if (url.endsWith('/status')) {
      if (!n++) return new Promise(resolve => { first = resolve; });
      return { agentId: 'Second', configured: true, storage: { cards: 0 } };
    }
    if (n > 1) throw new Error('unsupported Workshop');
    return { proposals: [] };
  });
  const render = app.mount(app.StatusPage);
  const tree = render();
  assert.doesNotMatch(text(tree), /partition needs attention/i);
  const refresh = visit(tree, 'button')[0];
  await refresh.props.onClick(); await tick();
  assert.match(text(render()), /Second/);
  first({ agentId: 'First' }); await tick();
  assert.doesNotMatch(text(render()), /First/);
  assert.match(text(render()), /Second/);
});

test('desktop defaults isolate reranker credentials by service and restore only matching saved profiles', () => {
  const api = vm.runInNewContext(desktop.split('export default')[0].replace(/^import .*$/gm, '').replace(/^export /gm, '') +
    '\n({ retrievalDefaults, selectedTarget })', { React: {}, sdk: {} });
  const old = { provider: 'openai-compatible', baseUrl: 'https://rank.example.org/v1', model: 'b', apiKeyEnv: 'PREVIOUS' };
  const settings = { reranker: { provider: 'disabled' }, rerankerPresets: { 'openai-compatible': old } };
  assert.equal(api.selectedTarget(settings, 'reranker', old.provider).apiKeyEnv, 'PREVIOUS');
  assert.equal(api.selectedTarget(settings, 'reranker', 'cohere').apiKeyEnv, 'PLUR1BUS_RERANKER_API_KEY');
  assert.equal(api.selectedTarget(settings, 'reranker', 'omlx').apiKeyEnv, 'OMLX_API_KEY');
  assert.equal(api.selectedTarget(settings, 'reranker', 'local-onnx').apiKeyEnv, undefined);
  assert.equal(api.retrievalDefaults('openai-compatible', 'reranker').apiKeyEnv, '');
});

for (const host of ['desktop', 'dashboard']) {
  test(host + ' presents vault health as counts and never displays private diagnostics', () => {
    const context = { React: { createElement: (type, props, ...children) => ({ type, props, children }) }, sdk: {} };
    context.window = { document: { documentElement: { lang: 'en' } }, __HERMES_PLUGIN_SDK__: { React: context.React },
      __HERMES_PLUGINS__: { register() {} } };
    const api = vm.runInNewContext(host === 'desktop'
      ? desktop.split('export default')[0].replace(/^import .*$/gm, '').replace(/^export /gm, '') +
        '\ntranslateLocale = () => "en"; ({ VaultHealth, credentialLabel })'
      : web.replace('registry.register("plur1bus", StatusPage);', 'return { VaultHealth, credentialLabel };'), context);
    const summary = text(api.VaultHealth({ counts: { ready: 0, missing: 1, legacyReady: 1, conflicts: 2,
      unreadable: 1, conflictFiles: ['private-path'] } }));
    assert.match(summary, /Managed 0/);
    assert.match(summary, /Ready to upgrade 1/);
    assert.match(summary, /untouched/);
    assert.doesNotMatch(summary, /private-path/);
    assert.equal(api.credentialLabel('nonpublic'), 'Unavailable');
    assert.equal(api.credentialLabel('default_environment_configured'), 'Default variable set');
  });
}

for (const host of ['desktop', 'dashboard']) {
  test(host + ' resumes media rebuild only with confirmation and pauses after the active file', async () => {
    const app = setup(host), calls = [], token = 'a'.repeat(32);
    let resolveFile;
    const call = async (verb, payload) => {
      if (verb === 'status') return { enabled: true, service: 'ready', rows: 4, images: 3, audio: 1, archived: 0, bytes: 14,
        rebuild: { resume: token, progress: { done: 1, total: 4 } } };
      if (verb === 'list') return { rows: [] };
      calls.push({ verb, payload: structuredClone(payload) });
      return new Promise(resolve => { resolveFile = resolve; });
    };
    const render = app.mount(app.MediaPanel, { call });
    render(); await tick();
    const findButton = label => visit(render(), 'button').find(node => label.test(text(node)));
    assert.match(text(render()), /1\s*\/\s*4/);
    findButton(/Resume rebuild/).props.onClick();
    assert.equal(calls.length, 0);
    const pending = findButton(/^Confirm$/).props.onClick();
    await tick();
    assert.deepEqual(calls, [{ verb: 'reembed', payload: { confirm: true, step: true, resume: token } }]);
    const pause = findButton(/Pause/);
    assert.ok(pause && !pause.props.disabled);
    pause.props.onClick();
    resolveFile({ progress: { done: 2, total: 4 }, resume: token });
    await pending; await tick();
    assert.equal(calls.length, 1);
    assert.match(text(render()), /2\s*\/\s*4/);
    assert.ok(findButton(/Resume rebuild/));
  });
}

test('fresh status does not unmount active edits, changing the owner clears the previous status', async () => {
  const api = vm.runInNewContext(desktop.split('export default')[0].replace(/^import .*$/gm, '').replace(/^export /gm, '') +
    '\n({ createScopedReader })', { React: {}, sdk: {} });
  let profile = 'a', state;
  const reader = api.createScopedReader(async path => path === '/status' ? { agentId: profile } : { proposals: [] },
    () => profile, next => { state = next; });
  await reader.load();
  const refresh = reader.load();
  assert.equal(state.loading, true);
  assert.equal(state.status?.agentId, 'a');
  await refresh;
  profile = 'b';
  const change = reader.load();
  assert.equal(state.status, null);
  await change;
  assert.equal(state.status?.agentId, 'b');
});

test('verified staged amounts and provider pauses have localized and private explanations', () => {
  for (const lang of ['en', 'de']) {
    const api = vm.runInNewContext(desktop.split('export default')[0].replace(/^import .*$/gm, '').replace(/^export /gm, '') +
      '\ntranslateLocale = () => "' + lang + '"; ({ MigrationProgress })',
      { React: { createElement: (type, props, ...children) => ({ type, props, children }) }, sdk: {} });
    const summary = (pauseKind, cursor = 2) => api.MigrationProgress({ progress: { cursor, cards: 4, pauseKind,
      retryAfterMs: 17001, completion: 'in_progress', debug: 'private-provider-data' } });
    const tree = summary('rate_limit');
    const progress = visit(tree, 'progress')[0];
    assert.equal(progress.props.value, 2);
    assert.equal(progress.props.max, 4);
    assert.match(text(tree), lang === 'de' ? /18 Sek/ : /18 sec/);
    assert.match(text(summary('quota')), lang === 'de' ? /Guthaben/ : /quota/);
    assert.match(text(summary('outage')), lang === 'de' ? /erreichbar/ : /unavailable/);
    assert.doesNotMatch(text(tree), /private-provider-data/);
    assert.equal(summary('quota', 5), null);
  }
});

test('web distinguishes keyed sibling panels and keeps their identity on same-profile refresh', async () => {
  const app = setup('dashboard', async url => url.endsWith('/status')
    ? { agentId: 'Coder', profile: 'alpha', configured: true }
    : { proposals: [] });
  const render = app.mount(app.StatusPage);
  render(); await tick();
  const page = render();
  const keys = tree => tree.children.map(child => child?.props?.key).filter(key => key != null).map(String);
  const first = keys(page);
  assert.ok(first.length >= 2, 'the vault and settings editors must be bound to their owner');
  assert.equal(new Set(first).size, first.length, 'React must distinguish every keyed sibling');
  await visit(page, 'button').find(button => text(button) === 'Refresh').props.onClick();
  await tick();
  assert.deepEqual(keys(render()), first, 'refresh must preserve open editors for the current owner');
});

test('web ties media, vault and skill previews to the active profile even with an identical agent alias', async () => {
  let profile = 'alpha', finish;
  const app = setup('dashboard', async url => {
    if (url.endsWith('/status')) return { agentId: 'Alias', profile, configured: true };
    if (url.endsWith('/proposals')) return { proposals: profile === 'alpha'
      ? [{ id: 'p', revision: '1', title: 'First profile' }] : [] };
    return new Promise(resolve => { finish = resolve; });
  });
  const render = app.mount(app.StatusPage);
  render(); await tick();
  const first = render(), button = (tree, title) => visit(tree, 'button').find(b => text(b) === title);
  button(first, 'View skill').props.onClick();
  await tick(); profile = 'beta';
  await button(first, 'Refresh').props.onClick(); await tick();
  finish({ id: 'p', title: 'Late private review', instructions: 'Private instructions' }); await tick();
  const next = render();
  assert.doesNotMatch(text(next), /Late private review|Private instructions|First profile/);
  for (const name of ['MediaPanel', 'ObsidianPanel', 'SettingsPanel']) {
    assert.notEqual(visit(next, name)[0].props.key, visit(first, name)[0].props.key, name);
  }
  assert.equal(button(next, 'Refresh').props.disabled, false);
});

test('web uses the requested language outside the settings editor too', async () => {
  const app = setup('dashboard', async url => url.endsWith('/status')
    ? { agentId: 'Agent', profile: 'test', configured: true }
    : { proposals: [{ id: 'id', status: 'pending_review' }] }, 'de-AT');
  const render = app.mount(app.StatusPage);
  render(); await tick();
  const copy = text(render());
  assert.match(copy, /Speicherstatus/);
  assert.match(copy, /Freigabe prüfen/);
  assert.doesNotMatch(copy, /Review approval|Memory status|Private cards|View skill/);
  assert.match(text(app.HealthPanel({ health: { llm: { failures: [] } } })), /Modellaufrufe/);
  assert.match(text(app.mount(app.ObsidianPanel)()), /Geänderte Notizen prüfen/);
});

for (const host of ['desktop', 'dashboard']) {
  test(host + ' refuses Workshop rows returned for another profile with the same alias', async () => {
    const call = async path => path.endsWith('/status')
      ? { profile: 'new', agentId: 'Main', configured: true }
      : { profile: 'previous', agentId: 'Main', proposals: [{ id: 'wrong', title: 'Foreign proposal' }] };
    if (host === 'desktop') {
      const code = desktop.split('export default')[0].replace(/^import .*$/gm, '').replace(/^export /gm, '');
      const api = vm.runInNewContext(code + '\ntranslateLocale=()=>"en"; ({createScopedReader})', { React: {}, sdk: {} });
      let state;
      await api.createScopedReader(call, () => 'test', next => { state = next; }).load();
      assert.equal(state.proposals.length, 0);
      assert.ok(state.workshopError);
    } else {
      const app = setup(host, call);
      const render = app.mount(app.StatusPage);
      render(); await tick();
      assert.doesNotMatch(text(render()), /Foreign proposal/);
      assert.match(text(render()), /Workshop overview unavailable/i);
    }
  });
}

test('shared proposals cannot offer publication and incomplete evidence cannot offer rejection', async () => {
  const proposals = [
    { title: 'Team', id: 'shared', scopeType: 'workspace', status: 'approved' },
    { title: 'My idea', id: 'private', scopeType: 'agent-private', status: 'approved', activationPartial: true },
  ];
  const app = setup('dashboard', async path => path.endsWith('/status')
    ? { profile: 'test', agentId: 'main', configured: true } : { proposals });
  const render = app.mount(app.StatusPage);
  render(); await tick();
  const page = render();
  const rows = visit(page, 'li');
  const shared = text(rows.find(n => text(n).includes('Team')));
  assert.match(shared, /Workspace/);
  assert.doesNotMatch(shared, /Review publish/);
  const mine = text(rows.find(n => text(n).includes('My idea')));
  assert.match(mine, /Finish evidence confirmation/);
  assert.doesNotMatch(mine, /Decline/);
});

for (const host of ['desktop', 'dashboard']) {
  test(host + ' confirms discarding only the unfinished media plan', async () => {
    const app = setup(host), calls = [], token = 'b'.repeat(32);
    const call = async (verb, payload) => {
      if (verb === 'status') return { enabled: true, service: 'ready', rows: 4, images: 3, audio: 1, bytes: 28,
        ...(!calls.length && { rebuild: { resume: token, progress: { done: 1, total: 4 } } }) };
      if (verb === 'list') return { rows: [] };
      calls.push({ verb, payload: structuredClone(payload) });
      return { cancelled: 1 };
    };
    const render = app.mount(app.MediaPanel, { call });
    render(); await tick();
    const button = re => visit(render(), 'button').find(node => re.test(text(node)));
    button(/Discard unfinished rebuild/).props.onClick();
    assert.match(text(render()), /Current files and vectors/);
    assert.equal(calls.length, 0);
    await button(/^Confirm$/).props.onClick(); await tick();
    assert.deepEqual(calls, [{ verb: 'cancel-rebuild', payload: { confirm: true, resume: token } }]);
    assert.ok(button(/Rebuild vectors/));
    assert.ok(!button(/Resume rebuild/));
  });
}

for (const host of ['desktop', 'dashboard']) {
  test(host + ' shows one localized decision state and no internal error detail', () => {
    const context = { React: {}, sdk: {}, window: { __HERMES_PLUGIN_SDK__: { React: {} },
      __HERMES_PLUGINS__: { register() {} }, document: { documentElement: { lang: 'en' } } } };
    const label = vm.runInNewContext(host === 'desktop'
      ? desktop.split('export default')[0].replace(/^import .*$/gm, '').replace(/^export /gm, '') +
        '\ntranslateLocale = () => "en"; decisionLabel'
      : web.replace('registry.register("plur1bus", StatusPage);', 'return decisionLabel;'), context);
    assert.equal(label({ route: 'off', reason: 'off' }), 'Off');
    assert.equal(label({ route: 'local', reason: 'local-not-ready' }), 'local · Local service not ready');
    assert.equal(label({ route: 'off', reason: 'busy' }), 'Busy');
    assert.equal(label({ route: 'custom', reason: '/private/path' }), 'custom · Unavailable');
  });
}

test('migration preview focuses its confirmation, without approving the change', () => {
  const focus = vm.runInNewContext(desktop.split('export default')[0].replace(/^import .*$/gm, '').replace(/^export /gm, '') +
    '\nfocusReview', { React: {}, sdk: {} });
  const seen = [];
  focus(null);
  focus({ focus() { seen.push('focused'); }, scrollIntoView(options) { seen.push(options.block); } });
  assert.deepEqual(seen, ['focused', 'nearest']);
  assert.match(desktop, /ref: focusReview, tabIndex: -1, role: 'region'/);
});

for (const host of ['desktop', 'dashboard']) {
  test(host + ' small files and preview sizes are never displayed as zero MiB', () => {
    const context = { React: {}, sdk: {}, window: { __HERMES_PLUGIN_SDK__: { React: {} },
      __HERMES_PLUGINS__: { register() {} }, document: { documentElement: { lang: 'en' } } } };
    const size = vm.runInNewContext(host === 'desktop'
      ? desktop.split('export default')[0].replace(/^import .*$/gm, '').replace(/^export /gm, '') +
        '\ntranslateLocale = () => "en"; storageSize'
      : web.replace('registry.register("plur1bus", StatusPage);', 'return storageSize;'), context);
    assert.equal(size(0), '0 B');
    assert.equal(size(314), '314 B');
    assert.equal(size(1024), '1 KiB');
    assert.equal(size(1024 * 1024 * 1.5), '1.5 MiB');
    assert.equal(size(1024 ** 3), '1 GiB');
    assert.equal(size(null), 'Unavailable');
  });
}
