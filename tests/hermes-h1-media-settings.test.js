import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const asset = name => readFileSync(new URL('../hermes-dashboard/plur1bus/' + name, import.meta.url), 'utf8');
const desktop = asset('desktop/plugin.js'), dashboard = asset('dashboard/dist/index.js');
const children = node => Array.isArray(node) ? node : node?.children || [];
const text = node => typeof node === 'string' || typeof node === 'number' ? String(node)
  : children(node).map(text).join(' ');
const find = (node, type) => [...(node?.type === type ? [node] : []), ...children(node).flatMap(child => find(child, type))];
const tick = () => new Promise(resolve => setImmediate(resolve));

// Exercise each packaged component and its actual request/response handling using isolated hooks.
async function mount(host, { mode = 'capture', blocked = [], saved = false, readOnly = false, readback = 'ok', german = false, active = false, service = 'missing_model' } = {}) {
  const rpc = host === 'desktop', lang = german ? 'de' : 'en';
  const image = mode === 'capture' ? 'maxImagePixels' : 'imageMinScorePercent';
  const id = 'mediaSpace.' + mode + '.mode', numberId = 'mediaSpace.' + mode + '.' + image;
  const choices = mode === 'capture' ? ['off', 'shadow', 'on'] : ['off', 'on'];
  const options = {
    agentId: 'writer', profile: 'alpha', revision: 'first', readOnly, settingsRpcWrite: rpc,
    settings: [
      { id, value: active ? 'on' : 'off', choices, choiceLabels: { on: german ? 'An' : 'On', off: 'Off', shadow: 'Test' },
        group: 'Media', label: mode, setup: { blocked, missing: saved ? [] : [numberId], service } },
      { id: 'mediaSpace.modalities.image', editor: 'switch', label: 'Allow images', value: false, choices: [true, false] },
      { id: numberId, label: 'Image limit', value: 57, choices: [], minimum: 1, maximum: 100, suggestion: !saved },
      { id: 'mediaSpace.blob.maxStoreBytes', label: 'Unrelated limit', value: 715, choices: [], minimum: 1, maximum: 999, suggestion: true },
    ],
  };
  const writes = [], previews = [];
  async function request(path, opts = {}) {
    if (!opts.method) return structuredClone(options);
    const body = rpc ? structuredClone(opts.body) : JSON.parse(opts.body);
    if (path.endsWith('/preview')) {
      previews.push(body);
      return { ...body, nonce: 'ticket', agentId: 'writer' };
    }
    writes.push(body);
    options.revision = 'next';
    if (readback === 'foreign') options.profile = 'beta';
    options.settings[0].value = body.value === 'on-with-defaults' ? 'on' : body.value;
    if (readback !== 'suggested') {
      options.settings[0].setup.missing = [];
      options.settings[2].suggestion = false;
    }
    if (readback === 'different') options.settings[2].value = 58;
    return { saved: true };
  }
  const state = [];
  let cursor, initial = true;
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState(value) {
      const slot = cursor++;
      if (initial) state[slot] = value;
      return [state[slot], next => { state[slot] = next; }];
    },
    useEffect(fn) { if (initial) fn(); },
    useRef(value) { return this.useState({ current: value })[0]; },
  };
  const context = { React, sdk: { host: { state: { profile: { get: () => 'alpha' }, connectionId: { get: () => 'local' } } } },
    window: { document: { documentElement: { lang } }, __HERMES_PLUGIN_SDK__: { React, fetchJSON: request },
      __HERMES_PLUGINS__: { register() {} } } };
  const panel = vm.runInNewContext(rpc
    ? desktop.split('export default')[0].replace(/^import .*$/gm, '').replace(/^export /gm, '') +
      '\ntranslateLocale = () => "' + lang + '"; FeatureSettings'
    : dashboard.replace('registry.register("plur1bus", StatusPage);', 'return SettingsPanel;'), context);
  function render() {
    cursor = 0;
    const tree = panel({ rest: request });
    initial = false;
    return tree;
  }
  render();
  await tick();
  const select = () => find(render(), 'select').find(entry => entry.props.id === 'pb-' + id);
  return {
    id, writes, previews, render, select,
    async choose(value) {
      await select().props.onChange({ target: { value: String(choices.indexOf(value)) } });
      await tick();
    },
    async click(pattern) {
      const button = find(render(), 'button').find(button => pattern.test(text(button)));
      assert.ok(button, 'Expected action ' + pattern);
      await button.props.onClick();
      await tick();
    },
  };
}

for (const host of ['desktop', 'dashboard']) {
  for (const mode of ['capture', 'recall']) {
    test(host + ' previews and confirms only required ' + mode + ' limits with one write', async () => {
      const ui = await mount(host, { mode });
      const row = find(ui.render(), 'div').find(node => node.props?.className === 'pb-setting-row');
      assert.match(text(row), /Image limit/);
      assert.match(text(row), /LiteRT-LM.*Media/s);
      await ui.choose('on');
      assert.equal(ui.writes.length, 0);
      assert.equal(ui.select().props.value, mode === 'capture' ? '2' : '1');
      const review = find(ui.render(), 'div').find(node => node.props?.role === 'region');
      assert.match(text(review), /Image limit.*57/);
      assert.doesNotMatch(text(review), /Unrelated limit|on-with-defaults/);
      if (mode === 'recall') assert.match(text(review), /calibrat/i);
      await ui.click(/Cancel/);
      assert.equal(ui.select().props.value, '0');
      assert.equal(ui.writes.length, 0);
      await ui.choose('on');
      await ui.click(/Confirm save/);
      const expected = { identifier: ui.id, revision: 'first', value: 'on-with-defaults' };
      assert.deepEqual(ui.writes, [host === 'desktop' ? expected : { ...expected, nonce: 'ticket' }]);
      if (host === 'dashboard') assert.deepEqual(ui.previews, [expected, expected]);
      assert.match(text(ui.render()), /Saved/);
    });
  }
  test(host + ' blocks unavailable native media while keeping Test mode available', async () => {
    const ui = await mount(host, { service: 'unsupported' });
    assert.equal(find(ui.select(), 'option')[2].props.disabled, true);
    await ui.choose('on');
    assert.equal(ui.previews.length + ui.writes.length, 0);
    assert.equal(Boolean(find(ui.select(), 'option')[1].props.disabled), false);
  });
  test(host + ' gives local German instructions and blocks On while keeping test mode accessible', async () => {
    const ui = await mount(host, { german: true, blocked: ['library', 'format'] });
    assert.match(text(ui.render()), /Medienraum.*Bilder.*Audio/s);
    assert.equal(find(ui.select(), 'option')[2].props.disabled, true);
    await ui.choose('on');
    assert.equal(ui.previews.length, 0);
    assert.equal(find(ui.render(), 'div').some(node => node.props?.role === 'region'), false);
    await ui.choose('shadow');
    await ui.click(/Speichern bestätigen/);
    assert.equal(ui.writes[0].value, 'shadow');
  });
  test(host + ' explains missing limits inline when opting into another format during capture', async () => {
    const ui = await mount(host, { active: true });
    const input = find(ui.render(), 'input').find(node => node.props?.id === 'pb-mediaSpace.modalities.image');
    await input.props.onChange({ target: { checked: true } });
    await tick();
    const row = find(ui.render(), 'div').find(node => node.props?.className === 'pb-setting-row' && text(node).includes('Allow images'));
    assert.match(text(row), /Save these settings first.*Image limit/);
    assert.equal(ui.previews.length + ui.writes.length, 0);
  });
  test(host + ' keeps prior individual values and respects read-only profiles', async () => {
    const ui = await mount(host, { saved: true });
    await ui.choose('on');
    await ui.click(/Confirm save/);
    assert.equal(ui.writes[0].value, 'on');
    const restricted = await mount(host, { readOnly: true });
    assert.equal(restricted.select().props.disabled, true);
    await restricted.choose('on');
    assert.equal(restricted.previews.length + restricted.writes.length, 0);
    assert.equal(find(restricted.render(), 'div').some(node => node.props?.role === 'region'), false);
  });
  for (const readback of ['suggested', 'different', 'foreign']) {
    test(host + ' rejects unconfirmed media readback (' + readback + ')', async () => {
      const ui = await mount(host, { readback });
      await ui.choose('on');
      await ui.click(/Confirm save/);
      assert.match(text(ui.render()), /could not be confirmed/);
    });
  }
}
