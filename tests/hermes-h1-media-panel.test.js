import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const settle = () => new Promise(resolve => setImmediate(resolve));
const text = node => node?.children ? node.children.map(text).join(' ') : String(node ?? '');
const elements = node => node?.children ? [node, ...node.children.flatMap(elements)] : [];
const resultRow = { id: '60048020-cd70-4620-9863-19041e17b22e', label: 'Sample', modality: 'image', bytes: 21, score: .567 };
const estimate = { modality: 'image', minimum: 56, relative: 81, revision: 'a'.repeat(64) };

async function mount(asset, { service = 'ready', german = false, enabled = true, mode = 'on', respond } = {}) {
  const code = readFileSync(new URL('../hermes-dashboard/plur1bus/' + asset, import.meta.url), 'utf8');
  const section = code.match(/(?:function mediaServiceHint\([\s\S]*?\n\}\n\s*)?function MediaPanel\([\s\S]*?\n\}/);
  assert.ok(section);
  let cursor, effect, cleanup, mounted = false, updates = 0;
  const hooks = [], requests = [];
  const React = {
    useState(initial) {
      const idx = cursor++;
      if (!(idx in hooks)) hooks[idx] = initial;
      return [hooks[idx], value => { hooks[idx] = typeof value === 'function' ? value(hooks[idx]) : value; }];
    },
    useRef(initial) { return this.useState({ current: initial })[0]; },
    useEffect(fn) { if (!mounted) effect = fn; },
  };
  const panel = vm.runInNewContext(section[0] + '\nMediaPanel', {
    React, btoa, tr: (en, de) => german ? de : en,
    field: (label, value) => [label, value].join(' '),
    h: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
  });
  async function call(verb, payload) {
    requests.push({ verb, ...JSON.parse(JSON.stringify(payload)) });
    const custom = respond?.(verb, payload);
    if (custom !== undefined) return custom;
    if (verb === 'status') return { enabled, service, mode, images: 0, audio: 0, rows: 0, bytes: 0 };
    if (verb === 'search') return { rows: [resultRow] };
    if (verb === 'calibrate') return payload.confirm ? { saved: true } : estimate;
    throw Error('Unexpected ' + verb);
  }
  function render() {
    cursor = 0;
    const tree = panel({ call, openSettings() {}, onCalibrated() { updates++; } });
    if (!mounted) {
      mounted = true;
      cleanup = effect();
    }
    return tree;
  }
  const find = (type, predicate) => elements(render()).find(node => node.type === type && predicate(node));
  const button = label => find('button', node => text(node) === label);
  const change = value => find('input', node => node.props.type === 'search').props.onChange({ target: { value } });
  render();
  await settle();
  return {
    requests, button, change, unmount: () => cleanup(), updates: () => updates, text: () => text(render()),
    async click(label) {
      const control = button(label);
      assert.ok(control && !control.props.disabled, 'Expected active button ' + label);
      control.props.onClick();
      await settle();
    },
    async search() {
      change('  wooden bridge  ');
      find('form', () => true).props.onSubmit({ preventDefault() {} });
      await settle();
    },
    async upload() {
      find('input', node => node.props.type === 'file').props.onChange({
        target: { files: [{ name: 'test.png', size: 2, arrayBuffer: async () => new Uint8Array([1, 2]).buffer }] },
      });
      await this.click('Check without saving');
    },
  };
}

for (const asset of ['desktop/plugin.js', 'dashboard/dist/index.js']) {
  test(asset + ' shows failed startup and offers an explicit retry', async () => {
    const ui = await mount(asset, { service: 'start_failed', respond: verb => verb === 'start' ? { service: 'starting' } : undefined });
    assert.match(ui.text(), /failed to start/i);
    await ui.click('Start LiteRT-LM');
    assert.deepEqual(ui.requests.at(-1), { verb: 'start', confirm: true });
  });
  test(asset + ' starts the shared service only on request, reports unfinished operations', async () => {
    const ui = await mount(asset, { service: 'available', respond: verb => {
      if (verb === 'start' || verb === 'search') return { service: 'starting' };
    } });
    assert.deepEqual(ui.requests, [{ verb: 'status' }]);
    await ui.click('Start LiteRT-LM');
    assert.deepEqual(ui.requests.at(-1), { verb: 'start', confirm: true });
    assert.match(ui.text(), /starting/i);
    assert.doesNotMatch(ui.text(), /Done\./);
    await ui.search();
    assert.match(ui.text(), /try again/i);
    assert.doesNotMatch(ui.text(), /Done\./);
  });

  test(asset + ' gives actionable localized hints without starting or disabling file checks', async () => {
    const off = await mount(asset, { enabled: false, service: 'disabled' });
    assert.equal(off.button('Start LiteRT-LM'), undefined);
    const missing = await mount(asset, { service: 'missing_model', german: true });
    assert.match(missing.text(), /plur1bus\/litert\/embeddinggemma-2-740m\.litertlm/);
    assert.match(missing.text(), /Modell/);
    const shadow = await mount(asset, { service: 'missing_sdk', mode: 'shadow', respond: verb =>
      verb === 'upload' ? { shadow: true } : undefined });
    assert.match(shadow.text(), /litert-lm-api==0\.20\.1/);
    await shadow.upload();
    assert.match(shadow.text(), /Nothing stored/);
    assert.ok(!shadow.requests.some(request => request.verb === 'start'));
  });

  test(asset + ' asks before downloading shared dependencies and discloses scope', async () => {
    const ui = await mount(asset, { service: 'missing_model', respond: verb => verb === 'prepare' ? { service: 'preparing' } : undefined });
    await ui.click('Set up LiteRT-LM');
    assert.match(ui.text(), /huggingface\.co/);
    assert.match(ui.text(), /files\.pythonhosted\.org/);
    assert.match(ui.text(), /514 MB/);
    await ui.click('Cancel');
    await ui.click('Set up LiteRT-LM');
    assert.deepEqual(ui.requests, [{ verb: 'status' }]);
    await ui.click('Download and set up');
    assert.deepEqual(ui.requests.at(-1), { verb: 'prepare', confirm: true });
    assert.match(ui.text(), /[Pp]reparing/);
    assert.equal(ui.button('Set up LiteRT-LM'), undefined);
  });

  test(asset + ' binds local calibration to the selected search hit, with cancel and explicit confirmation', async () => {
    const ui = await mount(asset);
    await ui.search();
    await ui.click('Calibrate from this match');
    const preview = { verb: 'calibrate', query: 'wooden bridge', id: resultRow.id };
    assert.deepEqual(ui.requests.at(-1), preview);
    assert.match(ui.text(), /56%.*81%/);
    assert.match(ui.text(), /wooden bridge/);
    assert.match(ui.text(), /restart/i);
    assert.match(ui.text(), /one example/i);
    await ui.click('Cancel');
    assert.equal(ui.updates(), 0);
    assert.equal(ui.button('Save thresholds'), undefined);
    await ui.click('Calibrate from this match');
    await ui.click('Save thresholds');
    assert.deepEqual(ui.requests.at(-1), { ...preview, confirm: true, revision: estimate.revision });
    assert.equal(ui.updates(), 1);
    assert.match(ui.text(), /saved/i);
  });

  test(asset + ' releases an open audio review when the profile unmounts', async () => {
    const ui = await mount(asset, { german: true, respond: verb => {
      if (verb === 'search') return { rows: [{ ...resultRow, modality: 'audio' }] };
      if (verb === 'calibrate') return { ...estimate, modality: 'audio' };
    } });
    await ui.search();
    await ui.click('Mit diesem Treffer kalibrieren');
    assert.match(ui.text(), /Audioschwelle 56%.*81%/);
    const confirm = ui.button('Schwellen speichern');
    ui.unmount();
    await confirm.props.onClick();
    assert.equal(ui.requests.length, 3);
    assert.equal(ui.updates(), 0);
  });

  test(asset + ' rejects stale or unusable measurements and missing save receipts', async () => {
    for (const reply of [{ unavailable: true }, { ...estimate, modality: 'audio' }, { ...estimate, minimum: -1 }]) {
      const ui = await mount(asset, { respond: verb => verb === 'calibrate' ? reply : undefined });
      await ui.search();
      await ui.click('Calibrate from this match');
      assert.equal(ui.button('Save thresholds'), undefined);
    }
    const ui = await mount(asset, { respond: (verb, payload) => verb === 'calibrate' && payload.confirm ? { saved: false } : undefined });
    await ui.search();
    await ui.click('Calibrate from this match');
    ui.change('another search');
    assert.equal(ui.button('Save thresholds'), undefined);
    assert.equal(ui.button('Calibrate from this match'), undefined);
    await ui.search();
    await ui.click('Calibrate from this match');
    await ui.click('Save thresholds');
    assert.equal(ui.updates(), 0);
    assert.doesNotMatch(ui.text(), /Thresholds saved/);
  });
}
