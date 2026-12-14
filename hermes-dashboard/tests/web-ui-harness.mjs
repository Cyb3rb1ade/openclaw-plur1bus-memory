/** Render the distributed web component with injected host hooks, without production state. */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

let component, cursor, data;
const React = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState(initial) {
    const slot = cursor++;
    return [slot === 0 ? data : slot === 3 ? false : initial, () => {}];
  },
  useEffect() {}, useCallback: fn => fn, useRef: initial => ({ current: initial }),
};
const context = vm.createContext({ window: {
  __HERMES_PLUGIN_SDK__: { React, fetchJSON: () => { throw Error('render must not dispatch'); } },
  __HERMES_PLUGINS__: { register(name, page) { assert.equal(name, 'plur1bus'); component = page; } },
} });
vm.runInContext(await readFile(new URL('../plur1bus/dashboard/dist/index.js', import.meta.url), 'utf8'), context);
function render(count, scopeType = 'agent-private', version) {
  cursor = 0;
  data = { agentId: 'Coder', scopeType, version, storage: {}, cards: { byPrimaryAgent: [
    { id: 'Coder', profile: 'Coder', cards: count }, { id: 'foreign', profile: 'secret-profile', cards: 999 },
  ] } };
  return component();
}
function text(tree) {
  if (tree == null || tree === false) return '';
  if (typeof tree !== 'object') return String(tree);
  return (Array.isArray(tree) ? tree : tree.children || []).map(text).join(' | ');
}
for (const count of [0, 4, null, -1, '99']) {
  const tree = render(count);
  const panel = tree.children.find(node => text(node).includes('Cards by primary agent'));
  const rendered = text(panel);
  assert.match(rendered, /active profile/);
  assert.match(rendered, /Coder/);
  assert.doesNotMatch(rendered, /secret-profile|999|foreign/);
  assert.ok(rendered.includes(`Cards | ${Number.isSafeInteger(count) && count >= 0 ? count : 'Not available'}`));
  assert.match(text(tree), /Skill Workshop/, 'existing Workshop remains rendered');
}
assert.match(text(render(4, 'chat')), /No private primary-agent count available/);
assert.match(text(render(4)), /Version unavailable/);
assert.match(text(render(4, 'agent-private', '7.15.4')), /PLUR1BUS 7.15.4/);
assert.equal(render(4, 'agent-private', '7.15.4').children.at(-1).type, 'footer');
const settingsNode = render(4).children.find(node => typeof node?.type === 'function' && node.type.name === 'SettingsPanel');
cursor = 0;
data = { settings: [{ id: 'autoCapture', label: 'Automatisch speichern', group: 'Speicherung', value: true, choices: [true, false] }] };
const settingsTree = settingsNode.type();
assert.match(text(settingsTree), /Speicherung.*Automatisch speichern.*Enabled.*Disabled/);
cursor = 0;
data = { settings: [{ id: 'recall.maxPromptMemories', label: 'Erinnerungen im Prompt', group: 'Recall',
  value: 12, minimum: 5, maximum: 100, choices: Array.from({ length: 96 }, (_, i) => i + 5),
  description: 'Begrenzt den Prompt.' }, {
  id: 'schicht15.knowledgeMaxTokens', label: 'Wissensbudget', group: 'Knowledge',
  value: 32000, minimum: 4000, maximum: 128000, choices: [], description: 'Budget je Agent.' }] };
const numericTree = settingsNode.type();
function elements(tree, type) {
  if (!tree || typeof tree !== 'object') return [];
  const name = typeof tree.type === 'function' ? tree.type.name : tree.type;
  return [...(name === type ? [tree] : []), ...(Array.isArray(tree) ? tree : tree.children || []).flatMap(child => elements(child, type))];
}
const reviewSwitches = { groupHelp: { 'Private approvals': 'Requires Telegram. Proposals expire after 24 hours.' },
  settings: ['mergePush', 'modelButtons'].map((key, i) => ({ id: 'review.' + key, label: key, editor: 'switch',
    description: 'Proposal delivery', group: 'Private approvals', choices: [true, false], value: i === 0 })) };
for (const readOnly of [true, false]) {
  cursor = 0;
  data = { ...reviewSwitches, readOnly };
  const approvals = settingsNode.type();
  const controls = elements(approvals, 'input').map(node => node.props).filter(input => input.role === 'switch');
  assert.deepEqual(controls.map(input => input.id), ['pb-review.mergePush', 'pb-review.modelButtons']);
  assert.deepEqual(controls.map(input => input.checked), [true, false]);
  assert.equal(text(approvals).split('Requires Telegram.').length, 2);
  for (const input of controls) {
    assert.equal(input.disabled, readOnly);
    assert.ok(input['aria-describedby'].includes(input.id.replace('pb-', 'pb-help-')));
    assert.ok(elements(approvals, 'p').some(p => p.props?.id && input['aria-describedby'].includes(p.props.id)
        && text(p).includes('24 hours')));
  }
}
// Do not claim delivery preferences were saved when reloading returns a different value or profile.
const originalHooks = React.useState, sdk = context.window.__HERMES_PLUGIN_SDK__, originalJSON = sdk.fetchJSON;
for (const readback of ['ok', 'stale', 'foreign']) {
  cursor = 0;
  const before = { ...reviewSwitches, agentId: 'A', profile: 'alpha', revision: 'first' };
  const state = [before, null, '', '', false];
  React.useState = () => {
    const slot = cursor++;
    return [state[slot], value => { state[slot] = value; }];
  };
  const expected = { identifier: 'review.mergePush', value: false, revision: 'first' };
  sdk.fetchJSON = async (path, opts) => {
    if (path.endsWith('/preview')) {
      assert.deepEqual(JSON.parse(opts.body), expected);
      return { ...expected, agentId: 'A', nonce: 'nonce1', restartRequired: true };
    }
    if (opts.method === 'POST') {
      assert.deepEqual(JSON.parse(opts.body), { ...expected, nonce: 'nonce1' });
      return { saved: true, restartRequired: true };
    }
    return { ...before, profile: readback === 'foreign' ? 'beta' : 'alpha', revision: 'next',
      settings: [{ ...before.settings[0], value: readback === 'stale' }, before.settings[1]] };
  };
  const toggle = elements(settingsNode.type(), 'input').find(node => node.props.role === 'switch');
  await toggle.props.onChange({ target: { checked: false } });
  cursor = 0;
  const save = elements(settingsNode.type(), 'button').find(node => text(node) === 'Confirm save');
  assert.ok(save);
  await save.props.onClick();
  assert.equal(state[1], null);
  assert.match(state[3], readback === 'ok' ? /Saved/ : /could not be confirmed/);
}
React.useState = originalHooks;
sdk.fetchJSON = originalJSON;
const inputs = elements(numericTree, 'input');
assert.ok(inputs.some(input => input.props.type === 'search' && input.props['aria-label'] === 'Search settings'));
const slider = inputs.find(input => input.props.id === 'pb-recall.maxPromptMemories');
assert.equal(slider.props.type, 'range');
assert.equal(slider.props.value, 12);
assert.equal(slider.props['aria-describedby'], 'pb-help-recall.maxPromptMemories');
assert.equal(text(elements(numericTree, 'output')[0]), '12');
const editor = elements(numericTree, 'ValueEditor')
  .find(node => node?.props?.setting?.id === 'schicht15.knowledgeMaxTokens');
assert.ok(editor, 'the active agent can edit its knowledge budget');
cursor = 0;
data = String(editor.props.setting.value);
const budget = elements(editor.type(editor.props), 'input').find(input => input.props.id === 'pb-schicht15.knowledgeMaxTokens');
assert.equal(budget.props.type, 'number');
assert.equal(budget.props.min, 4000);
assert.equal(budget.props.max, 128000);
assert.equal(budget.props.value, '32000');
assert.equal(budget.props['aria-invalid'], false);
assert.equal(budget.props['aria-describedby'], 'pb-help-schicht15.knowledgeMaxTokens');
const [media] = elements(render(4), 'MediaPanel');
assert.equal(media.props.key, 'Coder');
cursor = 0;
data = { enabled: true, images: 1, audio: 1, bytes: 512 };
const library = media.type(media.props);
assert.match(text(library), /EmbeddingGemma 2/);
assert.ok(elements(library, 'input').some(input => input.props.type === 'file'));
assert.ok(elements(library, 'input').some(input => input.props.type === 'search'));
context.window.document = { documentElement: { lang: 'de' } };
vm.runInContext(await readFile(new URL('../plur1bus/dashboard/dist/index.js', import.meta.url), 'utf8'), context);
const [germanSettings] = elements(render(4), 'SettingsPanel');
cursor = 0;
data = { settings: [] };
const deTree = germanSettings.type();
assert.ok(elements(deTree, 'input').some(input => input.props['aria-label'] === 'Einstellungen suchen'));
assert.match(text(deTree), /Keine passenden Einstellungen/);
console.log('Distributed web UI renders scoped counts, Workshop, search, recall slider, agent budget and media panel.');
