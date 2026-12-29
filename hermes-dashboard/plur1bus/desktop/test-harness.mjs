import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const state = { profile: 'alpha', connection: 'local' };
const values = {
  host: { state: { profile: { get: () => state.profile, subscribe: fn => { fn(); return () => {}; } },
    connectionId: { get: () => state.connection, subscribe: fn => { fn(); return () => {}; } } }, navigate() {} },
  useValue: atom => atom.get(),
  STATUSBAR_AREAS: { left: 'statusBar.left' }, PALETTE_AREA: 'palette', ROUTES_AREA: 'routes', SIDEBAR_NAV_AREA: 'sidebar.nav',
};
const sdk = new vm.SyntheticModule(Object.keys(values), function () {
  for (const [key, value] of Object.entries(values)) this.setExport(key, value);
});
let hookValues = [], hookCursor = 0;
const react = new vm.SyntheticModule(['default'], function () {
  this.setExport('default', { createElement: (...args) => args,
    useState: initial => [hookCursor < hookValues.length ? hookValues[hookCursor++] : initial, () => {}],
    useRef: value => ({ current: value }), useMemo: fn => fn(), useEffect() {} });
});
// Execute the actual distributed ESM, with only its documented host imports injected.
const source = await readFile(new URL('./plugin.js', import.meta.url), 'utf8');
const plugin = new vm.SourceTextModule(source + '\nexport { ValueEditor, MediaPanel, FeatureSettings, FeatureStatus, Overview, Partition, HealthWatch, RetrievalSettings, writeFeatureSetting };');
await plugin.link(name => {
  if (name === 'react') return react;
  if (name === '@hermes/plugin-sdk') return sdk;
  throw new Error(`Unexpected external import: ${name}`);
});
await plugin.evaluate();
const plainText = tree => Array.isArray(tree) ? tree.slice(2).map(plainText).join(' ') : typeof tree === 'string' ? tree : '';
hookValues = [{ settings: [{ id: 'autoCapture', value: true, choices: [true, false],
  label: 'Automatisch speichern', description: 'Neue Gesprächsinhalte automatisch verarbeiten.', group: 'Speicherung' }] }];
hookCursor = 0;
const featureTree = plugin.namespace.FeatureSettings({ rest: async () => ({}) });
assert.match(plainText(featureTree), /Neue Gesprächsinhalte automatisch verarbeiten/);
function elements(tree, type) {
  if (!Array.isArray(tree)) return [];
  return [...(tree[0] === type ? [tree] : []), ...tree.slice(2).flatMap(child => elements(child, type))];
}
const toggle = elements(featureTree, 'input').find(input => input[1].role === 'switch');
assert.equal(toggle[1].role, 'switch');
assert.equal(toggle[1]['aria-describedby'], 'pb-help-autoCapture');
assert.equal(elements(featureTree, 'input')[0][1].type, 'search', 'settings can be searched by label, description, or identifier');
const reviewSwitches = { groupHelp: { 'Private approvals': 'Requires Telegram. Proposals expire after 24 hours.' },
  settings: ['mergePush', 'modelButtons'].map((key, i) => ({ id: 'review.' + key, label: key, editor: 'switch',
    description: 'Proposal delivery', group: 'Private approvals', choices: [true, false], value: i === 0 })) };
for (const readOnly of [true, false]) {
  hookCursor = 0;
  hookValues = [{ ...reviewSwitches, readOnly }];
  const approvals = plugin.namespace.FeatureSettings({ rest: async () => ({}), initialSearch: '24 hours' });
  const controls = elements(approvals, 'input').map(entry => entry[1]).filter(input => input.role === 'switch');
  assert.deepEqual(controls.map(input => input.id), ['pb-review.mergePush', 'pb-review.modelButtons']);
  assert.deepEqual(controls.map(input => input.checked), [true, false]);
  assert.equal(plainText(approvals).split('Requires Telegram.').length, 2);
  assert.equal(elements(approvals, 'details')[0][1].open, true);
  for (const input of controls) {
    assert.equal(input.disabled, readOnly);
    assert.ok(input['aria-describedby'].includes(input.id.replace('pb-', 'pb-help-')));
    assert.ok(elements(approvals, 'p').some(p => p[1]?.id && input['aria-describedby'].includes(p[1].id)
        && plainText(p).includes('24 hours')));
  }
}
hookValues = [{ settings: [{ id: 'recall.candidateTopK', value: 40, minimum: 5, maximum: 100,
  label: 'Suchkandidaten', description: 'Kandidaten vor dem Ranking', group: 'Gedächtnisfunktionen' }] }];
hookCursor = 0;
const numericTree = plugin.namespace.FeatureSettings({ rest: async () => ({}) });
const slider = elements(numericTree, 'input').find(input => input[1].type === 'range');
assert.equal(slider[1].type, 'range');
assert.equal(slider[1].min, 5);
hookValues = [];
hookCursor = 0;
const budget = plugin.namespace.ValueEditor({ setting: { id: 'schicht15.knowledgeMaxTokens', minimum: 4000, maximum: 128000, value: 32000 } });
const budgetField = elements(budget, 'input')[0][1];
assert.equal(budgetField.type, 'number');
assert.equal(budgetField.max, 128000);
assert.equal(budgetField.value, '32000');
hookValues = [{ enabled: true, images: 1, audio: 0, rows: 1, mode: 'shadow', bytes: 50 }, [{ id: 'test', modality: 'image', label: 'Example', bytes: 50 }]];
hookCursor = 0;
const library = plugin.namespace.MediaPanel({});
assert.match(plainText(library), /Check without saving/);
assert.match(plainText(library), /Example/);
assert.equal(elements(library, 'input')[0][1].accept, '.jpg,.jpeg,.png,.wav');
hookValues = [];
assert.equal(slider[1].max, 100);
assert.equal(slider[1]['aria-describedby'], 'pb-help-recall.candidateTopK');
assert.equal(plainText(elements(numericTree, 'output')[0]), '40');
hookValues = [{ readOnly: true, settings: [{ id: 'autoCapture', value: true, choices: [true, false] }] }];
hookCursor = 0;
const hostedSettings = plugin.namespace.FeatureSettings({ rest: async () => ({}) });
assert.equal(elements(hostedSettings, 'input').find(input => input[1].role === 'switch')[1].disabled, true);
assert.match(plainText(hostedSettings), /allows read access/);
hookValues = [{ settingsRpcWrite: true, readOnly: false, settings: [
  { id: 'capture.mode', label: 'Speicherweise', value: 'beides', choices: ['beides', 'geteilt'],
    choiceLabels: { geteilt: 'Segmente' }, group: 'Speicherung' },
] }, { identifier: 'capture.mode', value: 'geteilt' }];
hookCursor = 0;
const editable = plugin.namespace.FeatureSettings({ rest: async () => ({}) });
const settingRow = elements(editable, 'div').find(row => row[1]?.className === 'pb-setting-row');
assert.equal(elements(settingRow, 'select')[0][1].disabled, false);
assert.match(plainText(settingRow), /Speicherweise: Segmente.*Confirm/);
hookValues = ['settings', { loading: false, status: { version: '7.15.4' }, proposals: [] }];
hookCursor = 0;
const pageTree = plugin.namespace.Partition({ rest: async () => ({}), profile: 'alpha' });
assert.match(plainText(pageTree), /Settings.*Models & Storage.*Memories.*Diagnostics/);
assert.equal(pageTree.at(-1)[0], 'footer');
assert.match(plainText(pageTree.at(-1)), /PLUR1BUS 7.15.4/);
const { primaryAgentRows } = plugin.namespace;
const counts = { scopeType: 'agent-private', agentId: 'alpha', cards: { byPrimaryAgent: [
  { id: 'alpha', profile: 'alpha', cards: 0 }, { id: 'beta', profile: 'beta', cards: 88 },
] } };
assert.equal(primaryAgentRows(counts).length, 1);
assert.equal(primaryAgentRows(counts)[0].cards, 0, 'a measured zero is preserved');
assert.equal(primaryAgentRows({ ...counts, cards: { byPrimaryAgent: [{ id: 'alpha', cards: null }] } })[0].cards, null);
assert.equal(primaryAgentRows({ ...counts, scopeType: 'chat' }).length, 0, 'shared rows are not private agent cards');
assert.equal(primaryAgentRows({ ...counts, cards: undefined }).length, 0, 'legacy status does not invent counts');
const visited = [];
const overview = plugin.namespace.Overview({ status: counts, openPanel: panel => visited.push(panel) });
assert.match(plainText(overview), /Private memories\s+0\s+Embedding model\s+Unavailable/);
assert.doesNotMatch(plainText(overview), /88|beta/);
for (const button of elements(overview, 'button')) button[1].onClick();
assert.deepEqual(visited, ['settings', 'models', 'memories', 'workshop']);
const switchStatus = plugin.namespace.FeatureStatus({ settings: [{ value: true }, { value: false }, { value: 'on' }] });
assert.match(plainText(switchStatus), /1 of 2 switches on in this profile/);
const healthUnknown = plugin.namespace.HealthWatch({ status: {} });
assert.match(plainText(healthUnknown), /Status unknown/);
const healthFailure = plugin.namespace.HealthWatch({ status: { health: { status: 'degraded', windowHours: 24,
  llm: { state: 'degraded', failures: [
    { feature: 'capture', hint: 'authority-expired', errorClass: 'PermissionError', count: 3, lastAt: 1791030000 },
  ] } } } });
assert.match(plainText(healthFailure), /3 failed requests/);
assert.match(plainText(healthFailure), /The profile authorization expired during the request/);
const { createScopedReader } = plugin.namespace;
const { createScopedRequest } = plugin.namespace;
const { createProfileTransport } = plugin.namespace;
const { retrievalDefaults } = plugin.namespace;
const { checkDesktopCompatibility } = plugin.namespace;
const settingsCalls = [], profileCalls = [];
const profileRoute = { connectionId: 'local', profile: 'alpha', targetProfile: 'alpha', mode: 'local' };
const compatibleHost = { openWorkspace() {}, profileRoutes: async () => [profileRoute],
  async requestProfile(route, method, body) {
    profileCalls.push({ route, method, body });
    return body.identifier ? { ok: true } : { profile: 'alpha', writable: true };
  } };
const compatibilityRest = async (path, options) => {
  settingsCalls.push({ path, options });
  return path === '/desktop/capabilities'
    ? { profile: 'alpha', profileBinding: 1, memoryProviderEnabled: true, hostedReadOnly: true }
    : { readOnly: true, profile: 'alpha' };
};
const owner = { connection: 'local', profile: 'alpha' };
const identityAlpha = () => '["local","alpha"]';
const hostedSettingsTransport = createProfileTransport(compatibilityRest, compatibleHost, owner, identityAlpha, identityAlpha());
assert.equal((await hostedSettingsTransport('/desktop/settings?language=en')).settingsRpcWrite, true);
await hostedSettingsTransport('/desktop/settings', {
  method: 'PUT', body: { identifier: 'capture.mode', value: 'geteilt', revision: 'r', key: 'not-a-field' },
});
assert.deepEqual(JSON.parse(JSON.stringify(profileCalls.at(-1))), {
  route: profileRoute, method: 'plugin.plur1bus.settings',
  body: { identifier: 'capture.mode', value: 'geteilt', revision: 'r', expectedProfile: 'alpha' },
});
assert.ok(settingsCalls.some(({ path }) => path === '/desktop/settings?language=en&expectedProfile=alpha'));
await hostedSettingsTransport('/desktop/media', {
  method: 'POST', body: { expectedProfile: 'beta', verb: 'status', payload: {}, directory: '/other' },
});
assert.deepEqual(JSON.parse(JSON.stringify(profileCalls.at(-1))), {
  route: profileRoute, method: 'plugin.plur1bus.media.local',
  body: { verb: 'status', payload: {}, expectedProfile: 'alpha' },
});
assert.ok(settingsCalls.every(({ path }) => path.startsWith('/desktop/')), 'SDK calls stay in plugin namespace');
const remote = { ...compatibleHost, profileRoutes: async () => [{ ...profileRoute, mode: 'remote' }] };
const remoteTransport = createProfileTransport(compatibilityRest, remote, owner, identityAlpha, identityAlpha());
assert.equal((await remoteTransport('/desktop/settings')).readOnly, true);
const localModelCalls = [];
const localModelHost = {
  ...compatibleHost,
  async requestProfile(route, method, params) {
    assert.equal(method, 'plugin.plur1bus.retrieval.local');
    assert.equal(params.expectedProfile, route.targetProfile);
    assert.match(params.client, /^[a-f0-9]{32}$/);
    localModelCalls.push(params);
    if (params.action === 'options') return {
      profile: route.targetProfile, profileBinding: 1, localModelOnly: true,
      embeddingGemma2: { q8: { model: 'google/embeddinggemma-2' } }, readOnly: false,
    };
    return { job: 'reviewed' };
  },
};
const localModel = createProfileTransport(compatibilityRest, localModelHost, owner, identityAlpha, identityAlpha());
assert.equal((await localModel('/desktop/retrieval')).localModelOnly, true);
await localModel('/desktop/retrieval/preview', { method: 'POST', body: {
  kind: 'embedding-prepare', target: { dtype: 'q4', dimensions: 256, baseUrl: 'ignored' },
} });
await localModel('/desktop/retrieval/commit', { method: 'POST', body: {
  nonce: 'one-use', confirmation: 'embedding-prepare',
} });
assert.deepEqual(localModelCalls.map(result => result.action), ['options', 'preview', 'commit']);
assert.equal(localModelCalls[1].dimensions, 256);
assert.equal(localModelCalls[1].baseUrl, undefined);
assert.equal(localModelCalls[2].client, localModelCalls[0].client);

assert.deepEqual(profileCalls.map(({ body }) => body.language || body.identifier || body.verb || 'capability'),
  ['en', 'capability', 'capture.mode', 'status'], 'older local backends can use REST reads and the narrower RPC write');
const folders = {
  alpha: [{ id: 'autoCapture', value: true }],
  beta: [{ id: 'autoCapture', value: false }],
};
const useSharedGateway = {
  profileRoutes: async () => ['alpha', 'beta'].map(profile => ({ ...profileRoute, profile, targetProfile: profile })),
  async requestProfile(route, method, body) {
    assert.equal(method, 'plugin.plur1bus.settings');
    assert.equal(route.targetProfile, body.expectedProfile);
    const activation = { profileBinding: 1, profile: body.expectedProfile, memoryProviderEnabled: true, writable: true };
    if (body.language) return { ...activation, settings: folders[body.expectedProfile], revision: 'b'.repeat(64) };
    if (body.identifier) {
      assert.deepEqual(JSON.parse(JSON.stringify(body)), {
        identifier: 'autoCapture', value: true, expectedProfile: 'beta', revision: 'b'.repeat(64),
      });
      return { saved: true, restartRequired: true };
    }
    return activation;
  },
};
const missingSharedRest = async () => { throw Object.assign(new Error('not found'), { status: 404 }); };
const identityBeta = () => '["local","beta"]';
const sharedSettings = createProfileTransport(missingSharedRest, useSharedGateway,
  { connection: 'local', profile: 'beta' }, identityBeta, identityBeta());
const betaSettings = await sharedSettings('/desktop/settings?language=de');
assert.equal(betaSettings.profile, 'beta');
assert.equal(betaSettings.settings[0].value, false);
assert.equal(betaSettings.readOnly, false);
assert.equal(betaSettings.settingsRpcWrite, true);
assert.equal((await sharedSettings('/desktop/settings', {
  method: 'PUT', body: { identifier: 'autoCapture', value: true, revision: betaSettings.revision },
})).saved, true);
const reviewedChanges = [];
await plugin.namespace.writeFeatureSetting({
  run(path, options) {
    reviewedChanges.push({ path, method: options.method, revision: options.body.revision });
    return { value: { saved: true } };
  },
}, { settingsRpcWrite: true, revision: 'newer-view' }, {
  identifier: 'autoCapture', value: true, revision: 'reviewed-view',
});
assert.deepEqual(reviewedChanges, [{ path: '/desktop/settings', method: 'PUT', revision: 'reviewed-view' }]);
assert.equal((await checkDesktopCompatibility(useSharedGateway, missingSharedRest, identityBeta)).enabled, true);
const wrongRpcProfile = { ...useSharedGateway, requestProfile: async () => ({
  profileBinding: 1, profile: 'alpha', memoryProviderEnabled: true, writable: true,
  settings: folders.alpha, revision: 'a'.repeat(64),
}) };
const wrongSettings = createProfileTransport(missingSharedRest, wrongRpcProfile,
  { connection: 'local', profile: 'beta' }, identityBeta, identityBeta());
await assert.rejects(wrongSettings('/desktop/settings?language=en'), /unavailable/i);
hookValues = ['settings', { status: null, error: 'Not found' }];
hookCursor = 0;
const partition = plugin.namespace.Partition({ rest: sharedSettings, profile: 'beta', sdkRest: missingSharedRest });
assert.equal(elements(partition, plugin.namespace.FeatureSettings).length, 1,
  'settings are available independently of dashboard status');
const compatibility = await checkDesktopCompatibility(compatibleHost, compatibilityRest, identityAlpha);
assert.equal(compatibility.status, 'verified');
assert.equal((await checkDesktopCompatibility({ profileRoutes: compatibleHost.profileRoutes }, compatibilityRest,
  identityAlpha)).status, 'verified', 'route binding does not require openWorkspace');
assert.equal(compatibility.sidebar, 'unknown', 'profile handshake does not prove host sidebar support');
assert.equal(settingsCalls.at(-1).path, '/desktop/capabilities');
assert.equal(settingsCalls.at(-1).options.method, undefined, 'startup check is read-only');
const previousCount = settingsCalls.length;
assert.equal((await checkDesktopCompatibility({}, compatibilityRest, identityAlpha)).status, 'unsupported');
assert.equal(settingsCalls.length, previousCount, 'missing host API must not dispatch');
const mismatch = await checkDesktopCompatibility(compatibleHost, async () => ({ profile: 'beta', profileBinding: 1 }), identityAlpha);
assert.equal(mismatch.status, 'blocked');
assert.equal(mismatch.enabled, null);
const inactive = await checkDesktopCompatibility(compatibleHost,
  async () => ({ profile: 'alpha', profileBinding: 1, memoryProviderEnabled: false }), identityAlpha);
assert.equal(inactive.enabled, false);
assert.match(plugin.namespace.compatibilityActivationMessage(inactive), /sidebar and status bar entries/);
assert.match(plugin.namespace.compatibilityActivationMessage({ status: 'verified', enabled: null }), /has not confirmed/);

// Exercise the actual registration and route render with only the scoped SDK context.
values.host.profileRoutes = compatibleHost.profileRoutes;
let uiLocale = 'en', bundles, registered = [], routeDisposers = [];
plugin.namespace.default.register({
  rest: compatibilityRest,
  registerMany: records => { registered.push(...records); return () => {}; },
  onDispose: cleanup => { routeDisposers.push(cleanup); },
  i18n: { register: copy => { bundles = copy; }, t: key => bundles[uiLocale][key] },
});
try {
  const route = registered.find(entry => entry.id === 'page');
  const [Page] = route.render();
  const [, props] = Page();
  assert.equal((await props.rest('/desktop/capabilities')).profile, 'alpha');
  uiLocale = 'de';
  assert.match(plugin.namespace.compatibilityActivationMessage(inactive), /Sidebar- und Statusleisten-Eintrag ausgeblendet/);
} finally {
  routeDisposers.reverse().forEach(dispose => dispose());
}

// A shared backend may not have mounted the PLUR1BUS router at startup. Its
// 404 is not proof that this selected profile disabled the provider, but an
// unknown profile must not receive memory navigation. A prior verified true
// may be retained only for the same identity during this transient failure.
let missingApiCalls = [];
const missingBackendApi = async path => {
  missingApiCalls.push(path);
  throw Object.assign(new Error('HTTP 404 Not Found'), { status: 404 });
};
const missingApiTransport = createProfileTransport(missingBackendApi, compatibleHost,
  { connection: 'local', profile: 'alpha' }, () => '["local","alpha"]', '["local","alpha"]');
const missingBackend = await checkDesktopCompatibility(compatibleHost, missingBackendApi,
  () => '["local","alpha"]');
assert.equal(missingBackend.status, 'blocked');
assert.equal(missingBackend.enabled, null, '404 means activation is unknown, not disabled');
assert.match(missingBackend.message, /unavailable on this profile connection/);
assert.doesNotMatch(missingBackend.message, /404|Not Found/);
assert.deepEqual(missingApiCalls, ['/desktop/capabilities'],
  'failed capability handshake never requests profile data');
await assert.rejects(missingApiTransport('/status'), /unavailable on this profile connection/);
assert.deepEqual(missingApiCalls, [
  '/desktop/capabilities',
  '/desktop/capabilities',
], 'a missing backend route prevents the subsequent status request');

let currentNavProbe = true, missingNavStates = [];
const missingNavVisibility = plugin.namespace.createNavigationVisibility(
  async () => currentNavProbe, () => 'local:alpha', value => missingNavStates.push(value));
await missingNavVisibility.refresh();
assert.equal(missingNavStates.at(-1), true, 'verified active profile exposes memory navigation');
currentNavProbe = missingBackend.enabled;
await missingNavVisibility.refresh();
assert.equal(missingNavStates.at(-1), true, '404 preserves only this identity\'s previously verified active navigation');
missingNavVisibility.dispose();

let unknownNavStates = [];
const unknownNavVisibility = plugin.namespace.createNavigationVisibility(
  async () => null, () => 'local:new-profile', value => unknownNavStates.push(value));
await unknownNavVisibility.refresh();
assert.equal(unknownNavStates.at(-1), false, 'brand-new unknown profile hides memory navigation');
unknownNavVisibility.dispose();

// Even a direct/stale page mount cannot read data once the selected profile's
// authenticated capability response explicitly says its provider is off.
let disabledCalls = [];
const disabledTransport = createProfileTransport(async path => {
  disabledCalls.push(path);
  return { profileBinding: 1, profile: 'alpha', memoryProviderEnabled: false };
}, compatibleHost, { connection: 'local', profile: 'alpha' },
() => '["local","alpha"]', '["local","alpha"]');
await assert.rejects(disabledTransport('/status'), /not the active memory provider/);
assert.deepEqual(disabledCalls, ['/desktop/capabilities'],
  'explicitly disabled profile cannot dispatch data requests');
assert.equal(retrievalDefaults('local-onnx', 'embedding').licenseAccepted, false);
assert.equal(retrievalDefaults('local-onnx', 'embedding').dimensions, 768);
assert.deepEqual(retrievalDefaults('disabled', 'reranker'), { provider: 'disabled' });
assert.equal(retrievalDefaults('local-transformers', 'embedding').localFilesOnly, true);
assert.equal(retrievalDefaults('openai-compatible', 'embedding').model, '');
assert.equal(retrievalDefaults('openai-compatible', 'embedding').apiKey, undefined);
const gemmaTarget = { provider: 'local-onnx', model: 'google/embeddinggemma-2', dtype: 'q4',
  dimensions: 256, modelDir: '/models/gemma/q4' };
const gemmaPresets = { q8: { ...gemmaTarget, dtype: 'q8' }, q4: gemmaTarget, fp32: { ...gemmaTarget, dtype: 'fp32' } };
hookValues = [{ embedding: gemmaTarget, embeddingProviders: ['local-onnx'],
  embeddingGemma2: gemmaPresets }, 'embedding', gemmaTarget];
hookCursor = 0;
const gemmaSettings = plugin.namespace.RetrievalSettings({ rest: async () => ({}) });
assert.match(plainText(gemmaSettings), /EmbeddingGemma 2/);
assert.match(plainText(gemmaSettings), /Prepare embedding model/);
assert.doesNotMatch(plainText(gemmaSettings), /Accept CC-BY-NC-4.0/);
assert.ok(elements(gemmaSettings, 'select').some(select => select[1].value === 'q4'));
assert.ok(elements(gemmaSettings, 'select').some(select => select[1].value === 256));


// The ambient SDK transport can lag the visible profile. Require the
// backend's profile-binding protocol before any data request.
let selected = 'local:bernhardine', wire = [], resolveWire;
const bernhardineRoute = { connectionId: 'local', profile: 'bernhardine', targetProfile: 'bernhardine' };
const bernhardineHost = { profileRoutes: async () => [bernhardineRoute] };
const pinned = createProfileTransport(async (path, options) => {
  wire.push({ path, options });
  assert.equal(new URL(path, 'http://test').searchParams.get('expectedProfile'),
    path.includes('/desktop/capabilities') ? null : 'bernhardine');
  return path.includes('/desktop/capabilities')
    ? { profileBinding: 1, profile: 'bernhardine', memoryProviderEnabled: true } : { agentId: 'bernhardine' };
}, bernhardineHost, { connection: 'local', profile: 'bernhardine' }, () => selected, selected);
assert.equal((await pinned('/status')).agentId, 'bernhardine');
assert.equal(wire.length, 2);
assert.match(wire[0].path, /desktop\/capabilities/);
selected = 'local:bernd';
await assert.rejects(pinned('/desktop/workshop/approve', { method: 'POST' }));
assert.equal(wire.length, 2, 'changed profile must not dispatch a stale write');
selected = 'local:bernhardine';
for (const response of [{}, { profileBinding: 1, profile: 'default' }]) {
  let calls = 0;
  const wrong = createProfileTransport(async () => { calls++; return response; }, bernhardineHost,
    { connection: 'local', profile: 'bernhardine' }, () => selected, selected);
  await assert.rejects(wrong('/memories'));
  assert.equal(calls, 1, 'unverified backend must never receive memory/action requests');
}
const racing = createProfileTransport(async () => { throw Error('must not dispatch'); },
  { profileRoutes: () => new Promise(resolve => { resolveWire = resolve; }) },
  { connection: 'local', profile: 'bernhardine' }, () => selected, selected);
const race = racing('/status');
selected = 'elsewhere:bernhardine';
resolveWire([bernhardineRoute]);
await assert.rejects(race);

let dispatches = 0, finish;
let identity = 'local:alpha';
const requests = createScopedRequest((path, options) => {
  dispatches++;
  assert.equal(path, '/desktop/workshop/approve');
  assert.equal(options.method, 'POST');
  assert.equal(options.body.nonce, 'reviewed-once');
  assert.equal(options.timeoutMs, 10000);
  return new Promise(resolve => { finish = resolve; });
}, () => identity);
const action = requests.run('/desktop/workshop/approve', { method: 'POST', body: { nonce: 'reviewed-once' } });
identity = 'remote:alpha';
finish({ ok: true });
assert.deepEqual(await action, { stale: true }, 'connection switch must discard action result');
assert.deepEqual(await requests.run('/desktop/workshop/approve'), { stale: true });
assert.equal(dispatches, 1, 'stale action must not dispatch to another connection');
requests.dispose();
identity = 'local:alpha';
await requests.run('/desktop/workshop/approve');
assert.equal(dispatches, 1, 'disposed action must not dispatch');
const failed = createScopedRequest(() => { throw Error('secret'); }, () => 'owner');
assert.deepEqual(await failed.run('/memories'), { error: true });

// RetrievalSettings deliberately installs its profile-bound request gate in a
// passive effect. A click between first paint and that effect must be visibly
// retryable, and a profile switch must not leave an old view busy either.
async function retrievalHarness() {
  let hooks = [], cursor = 0, effects = [];
  const componentState = { profile: 'alpha', connection: 'local' };
  const componentReact = new vm.SyntheticModule(['default'], function () {
    this.setExport('default', {
      Fragment: Symbol('fragment'),
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useState(initial) {
        const slot = cursor++;
        if (!(slot in hooks)) hooks[slot] = initial;
        return [hooks[slot], value => { hooks[slot] = typeof value === 'function' ? value(hooks[slot]) : value; }];
      },
      useRef(initial) {
        const slot = cursor++;
        if (!(slot in hooks)) hooks[slot] = { current: initial };
        return hooks[slot];
      },
      useEffect(effect) { cursor++; effects.push(effect); },
    });
  });
  const componentValues = { ...values, host: { state: {
    profile: { get: () => componentState.profile }, connectionId: { get: () => componentState.connection },
  } } };
  const componentSdk = new vm.SyntheticModule(Object.keys(componentValues), function () {
    for (const [key, value] of Object.entries(componentValues)) this.setExport(key, value);
  });
  const component = new vm.SourceTextModule(source.replace('function RetrievalSettings({ rest })', 'export function RetrievalSettings({ rest })'));
  await component.link(name => name === 'react' ? componentReact : componentSdk);
  await component.evaluate();
  return {
    state: componentState,
    render(rest) { cursor = 0; return component.namespace.RetrievalSettings({ rest }); },
    runRequestEffect() { return effects.shift()(); },
  };
}
const beforeEffect = await retrievalHarness();
let retrievalCalls = 0;
const beforeButton = beforeEffect.render(async () => { retrievalCalls++; throw Error('must not dispatch before request gate'); }).children[2];
beforeButton.props.onClick();
await Promise.resolve(); await Promise.resolve();
const retryButton = beforeEffect.render(async () => {}).children[2];
assert.equal(retrievalCalls, 0, 'click before passive request-gate effect must not dispatch');
assert.equal(retryButton.props.disabled, false, 'click before request gate remains retryable');
assert.match(beforeEffect.render(async () => {}).children[4].children[0], /still loading/, 'missing gate is explained');
beforeEffect.runRequestEffect();
beforeEffect.render(async () => {}).children[2].props.onClick();
await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
const retriedView = beforeEffect.render(async () => {});
assert.equal(retrievalCalls, 1, 'explicit retry on the same mounted view dispatches once after initialization');
assert.equal(retriedView.children[2].props.disabled, false, 'failed transport after retry still clears busy');
assert.match(retriedView.children[4].children[0], /unavailable/, 'transport failure remains visible without automatic retries');

const normal = await retrievalHarness();
let normalCalls = [], finishJobs;
const normalRest = async path => {
  normalCalls.push(path);
  return path === '/desktop/retrieval'
    ? { embedding: { provider: 'default', model: 'm', dimensions: 768 }, reranker: { provider: 'disabled' }, embeddingProviders: ['default'], rerankerProviders: ['disabled'] }
    : new Promise(resolve => { finishJobs = resolve; });
};
normal.render(normalRest); normal.runRequestEffect();
normal.render(normalRest).children[2].props.onClick();
await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
assert.equal(normal.render(normalRest).children[2].props.disabled, true,
  'the provider form must wait for pending jobs before offering an edit');
finishJobs({ jobs: [] });
await new Promise(resolve => setImmediate(resolve));
const normalView = normal.render(normalRest);
assert.deepEqual(normalCalls, ['/desktop/retrieval', '/desktop/retrieval/jobs']);
assert.equal(normalView.children[2].props.disabled, false, 'successful load clears busy state');
assert.equal(normalView.children[2].children[0], 'Reload settings');

const switching = await retrievalHarness();
let complete;
const switchingRest = () => new Promise(resolve => { complete = resolve; });
switching.render(switchingRest); switching.runRequestEffect();
switching.render(switchingRest).children[2].props.onClick();
switching.state.connection = 'remote';
complete({});
await Promise.resolve(); await Promise.resolve();
assert.equal(switching.render(switchingRest).children[2].props.disabled, false,
  'stale profile result cannot leave the old action busy');

let scope = 'alpha', pending = [], published = [];
const reader = createScopedReader((path, options) => {
  assert.equal(options.timeoutMs, 10000);
  assert.ok(['/status', '/workshop/proposals'].includes(path));
  assert.equal(options.method, undefined); // read-only; no mutation door
  return new Promise(resolve => pending.push(resolve));
}, () => scope, value => published.push(value));
const old = reader.load();
await Promise.resolve();
scope = 'beta';
pending.splice(0).forEach(resolve => resolve({ agentId: 'alpha' }));
await old;
assert.equal(published.length, 1, 'foreign profile result must not publish');

const earlier = reader.load(); await Promise.resolve();
const previous = pending.splice(0);
const latest = reader.load(); await Promise.resolve();
pending.splice(0).forEach(resolve => resolve({ agentId: 'beta', proposals: [] }));
await latest;
previous.forEach(resolve => resolve({ agentId: 'stale' })); await earlier;
assert.equal(published.at(-1).status.agentId, 'beta', 'stale refresh must not replace fresh data');
const last = reader.load(); await Promise.resolve(); reader.dispose();
const before = published.length;
pending.splice(0).forEach(resolve => resolve({})); await last;
assert.equal(published.length, before, 'disposed view must not publish');

let result;
const degraded = createScopedReader(path => path === '/status'
  ? Promise.resolve({ agentId: 'healthy' }) : Promise.reject(new Error('private endpoint path')),
() => 'alpha', value => { result = value; });
await degraded.load();
assert.equal(result.status.agentId, 'healthy');
assert.ok(result.workshopError);
assert.ok(!JSON.stringify(result).includes('private endpoint path'));

let navOwner = 'local:enabled', navPending = [], visibilityStates = [];
const visibility = plugin.namespace.createNavigationVisibility(
  () => new Promise(resolve => navPending.push(resolve)), () => navOwner, value => visibilityStates.push(value));
const enabledProbe = visibility.refresh(); navPending.shift()(true); await enabledProbe;
assert.equal(visibilityStates.at(-1), true);
const staleProbe = visibility.refresh(); const staleReply = navPending.shift();
navOwner = 'local:disabled';
const disabledProbe = visibility.refresh();
assert.equal(visibilityStates.at(-1), false, 'profile switch cannot borrow another profile\'s verified navigation');
navPending.shift()(false); await disabledProbe;
staleReply(true); await staleProbe;
assert.equal(visibilityStates.at(-1), false, 'late enabled result cannot resurrect a disabled profile menu');
navOwner = 'local:enabled';
const transient = visibility.refresh(); navPending.shift()(null); await transient;
assert.equal(visibilityStates.at(-1), true, 'transient failure keeps this profile last verified entry');
const deactivated = visibility.refresh(); navPending.shift()(false); await deactivated;
assert.equal(visibilityStates.at(-1), false, 'authoritative disable removes navigation');
visibility.dispose();

let contributions, opened = [], navigated = [], closed = 0;
const registeredBatches = [];
const disposers = [];
globalThis.window = { location: { hash: '#/' }, addEventListener() {}, removeEventListener() {} };
const navigationRest = enabled => async () => ({ profileBinding: 1, profile: state.profile, memoryProviderEnabled: enabled });
values.host.profileRoutes = async () => [{ connectionId: state.connection, profile: state.profile, targetProfile: state.profile }];
values.host.navigate = path => navigated.push(path);
values.host.openWorkspace = (id, options) => { opened.push({ id, options }); return () => { closed++; }; };
plugin.namespace.default.register({ rest: navigationRest(true), onDispose(fn) { disposers.push(fn); }, registerMany(value) { registeredBatches.push(value); contributions = value; return () => {}; } });
await new Promise(resolve => setTimeout(resolve, 0));
assert.equal(plugin.namespace.default.id, 'plur1bus');
assert.ok(registeredBatches.flat().some(c => c.area === 'routes' && c.data.path === '/plur1bus'), 'modern sidebar path resolves to a registered page');
const button = contributions.find(c => c.area === 'statusBar.left').data;
assert.equal(button.label, 'PLUR1BUS');
button.onSelect();
assert.deepEqual(navigated, ['/plur1bus'], 'current SDK navigation opens the registered page');
const sidebar = contributions.find(c => c.area === 'sidebar.nav').data;
assert.equal(sidebar.label, 'PLUR1BUS');
assert.equal(sidebar.path, '/plur1bus', 'modern sidebar uses its registered route');
assert.equal(contributions.find(c => c.area === 'palette').data.id, 'plur1bus.open');
contributions.find(c => c.area === 'palette').data.run();
assert.deepEqual(navigated, ['/plur1bus', '/plur1bus'], 'status and palette navigate to the same registered page');
assert.deepEqual(opened, [], 'current SDK page does not need legacy workspace support');
disposers.forEach(dispose => dispose());
const inactiveDisposers = [], inactiveBatches = [];
plugin.namespace.default.register({ rest: navigationRest(false), onDispose: fn => inactiveDisposers.push(fn),
  registerMany: batch => { inactiveBatches.push(batch); return () => { inactiveBatches.splice(inactiveBatches.indexOf(batch), 1); }; } });
await new Promise(resolve => setTimeout(resolve, 0));
assert.ok(inactiveBatches.flat().some(c => c.data.id === 'plur1bus.host-check'));
assert.ok(!inactiveBatches.flat().some(c => c.area === 'sidebar.nav' || c.area === 'statusBar.left'), 'disabled profile removes its memory navigation');
inactiveDisposers.forEach(dispose => dispose());

// Unknown activation (including an unmounted shared-backend route) fails
// closed for memory navigation but keeps the compatibility command available.
const unknownDisposers = [], unknownBatches = [];
plugin.namespace.default.register({ rest: missingBackendApi, onDispose: fn => unknownDisposers.push(fn),
  registerMany: batch => { unknownBatches.push(batch); return () => {}; } });
await new Promise(resolve => setTimeout(resolve, 0));
const unknownContributions = unknownBatches.flat();
assert.ok(unknownContributions.some(c => c.data.id === 'plur1bus.host-check'),
  'diagnostic palette command remains discoverable when activation is unknown');
assert.ok(!unknownContributions.some(c => c.area === 'sidebar.nav' || c.area === 'statusBar.left'),
  'unknown activation does not expose memory navigation');
unknownDisposers.forEach(dispose => dispose());

// Older hosts can omit the sidebar area entirely; status/palette still load.
const legacyNames = Object.keys(values).filter(name => !['SIDEBAR_NAV_AREA', 'ROUTES_AREA'].includes(name));
const legacySdk = new vm.SyntheticModule(legacyNames, function () {
  for (const name of legacyNames) this.setExport(name, values[name]);
});
const legacy = new vm.SourceTextModule(source);
await legacy.link(name => name === 'react' ? react : legacySdk);
await legacy.evaluate();
const legacyBatches = [], legacyDisposers = [];
legacy.namespace.default.register({ rest: navigationRest(true), onDispose: fn => legacyDisposers.push(fn),
  registerMany: batch => { legacyBatches.push(batch); return () => {}; } });
await new Promise(resolve => setTimeout(resolve, 0));
assert.ok(legacyBatches.flat().some(c => c.area === 'statusBar.left'));
assert.ok(legacyBatches.flat().some(c => c.data.id === 'plur1bus.open'));
assert.ok(!legacyBatches.flat().some(c => c.area === 'sidebar.nav' || !c.area));
legacyBatches.flat().find(c => c.area === 'statusBar.left').data.onSelect();
assert.equal(opened.at(-1).id, 'plur1bus', 'legacy host falls back to openWorkspace');
legacyDisposers.forEach(dispose => dispose());
delete globalThis.window;
assert.equal(closed, 1, 'hot unload closes the owned workspace');
console.log('Native desktop routing, lifecycle, read and scoped action contracts passed.');

const ipcTarget = { provider: 'engine-ipc', model: 'google/embeddinggemma-2', dimensions: 256,
  stateRoot: '/owner/engine', fingerprintId: 'embedding:v1:sha256:' + 'a'.repeat(64) };
hookValues = [{ embedding: ipcTarget, embeddingProviders: ['engine-ipc'], engineIpcWindows: false }, 'embedding', ipcTarget];
hookCursor = 0;
const ipcSettings = plugin.namespace.RetrievalSettings({ rest: async () => ({}) });
assert.match(plainText(ipcSettings), /Engine embedding fingerprint/);
assert.match(plainText(ipcSettings), /Engine state directory/);
assert.doesNotMatch(plainText(ipcSettings), /API key environment variable|Prepare embedding model|Windows pipe mode/);
hookValues = [{ embedding: ipcTarget, embeddingProviders: ['engine-ipc'], engineIpcWindows: true }, 'embedding', ipcTarget];
hookCursor = 0;
assert.match(plainText(plugin.namespace.RetrievalSettings({ rest: async () => ({}) })), /Windows pipe mode/);
