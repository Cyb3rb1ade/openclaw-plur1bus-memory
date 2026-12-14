(function () {
  "use strict";
  const SDK = window.__HERMES_PLUGIN_SDK__, registry = window.__HERMES_PLUGINS__;
  if (!SDK || !registry || typeof registry.register !== "function") return;
  const React = SDK.React, C = SDK.components || {}, base = "/api/plugins/plur1bus";
  const json = function (path, options) { return SDK.fetchJSON(base + path, options || {}); };
  const german = window.document?.documentElement?.lang?.toLowerCase().startsWith("de");
  const label = (english, deutsch) => german ? deutsch : english;
  const field = function (label, value) { return React.createElement("div", { className: "pb-field", key: label }, React.createElement("dt", null, label), React.createElement("dd", null, value == null || value === "" ? "Not available" : String(value))); };
  function jumpTo(event, id) {
    const section = event.currentTarget.closest(".pb-page")?.querySelector("#" + id);
    if (!section) return;
    section.focus({ preventScroll: true });
    section.scrollIntoView({ block: "start" });
  }

  function HealthPanel({ health }) {
    const llm = health?.llm, failures = llm?.failures;
    const title = { ready: "No repeated failures detected", degraded: "Repeated failures detected", unavailable: "Status unavailable" };
    if (!Array.isArray(failures)) return React.createElement("section", { className: "pb-health" },
      React.createElement("h2", null, "LLM calls"), React.createElement("p", { role: "status" },
        "Status unknown. This backend does not provide health watch data."));
    return React.createElement("section", { className: "pb-health" },
      React.createElement("h2", null, "LLM calls"),
      failures.length ? React.createElement(React.Fragment, null,
        React.createElement("p", { role: "status", className: llm.state === "degraded" ? "pb-warning" : "" },
          (title[llm.state] || "Failures recorded") + " · internal model calls in the last " + (health?.windowHours || 24) + " hours."),
        React.createElement("ul", null, failures.map((row, index) => React.createElement("li", { key: row.feature + row.hint + index },
          React.createElement("strong", null, (Number.isSafeInteger(row.count) ? row.count : "—") + " failed calls"),
          React.createElement("p", null, row.hint === "authority-expired" ? "Profile authority ended during the request." : "The model call failed."),
          React.createElement("small", null, row.feature + " · " + (row.errorClass || "Error class unknown")))))) :
        React.createElement("p", { role: "status" }, (title[llm.state] || "No failures reported") + " · no failures in the last " + (health?.windowHours || 24) + " hours."));
  }

  function ObsidianPanel() {
    const r = React.useState(null), review = r[0], setReview = r[1];
    const b = React.useState(false), busy = b[0], setBusy = b[1];
    const n = React.useState(""), notice = n[0], setNotice = n[1];
    async function preview() {
      setBusy(true); setReview(null); setNotice("");
      try { setReview(await json("/obsidian/preview")); }
      catch (_error) { setNotice("Workspace cannot be reviewed. Check source size and backend version."); }
      finally { setBusy(false); }
    }
    async function confirm() {
      if (!review || busy) return;
      setBusy(true);
      try {
        const result = await json("/obsidian/sync", { method: "POST", headers: { "Content-Type": "application/json", "X-Plur1bus-Confirm": "obsidian-sync" },
          body: JSON.stringify({ revision: review.revision, nonce: review.nonce, confirmation: "obsidian-sync" }) });
        setNotice(result.files + " notes imported. Original files unchanged.");
      } catch (_error) { setNotice("Import not fully confirmed. Review again; stored chunks are not duplicated."); }
      finally { setBusy(false); setReview(null); }
    }
    return React.createElement("section", { className: "pb-workshop", id: "pb-vault", tabIndex: -1 }, React.createElement("h2", null, "Obsidian & Workspace"),
      React.createElement("p", null, "Review changed Markdown in this agent's configured workspace. Import appends observations; it never overwrites source files or existing memories."),
      React.createElement("button", { disabled: busy, onClick: preview }, "Review changed notes"),
      notice ? React.createElement("p", { role: "status" }, notice) : null,
      review ? React.createElement("div", { className: "pb-review" }, React.createElement("p", null, "Agent: " + review.agentId),
        React.createElement("ul", null, review.files.map(file => React.createElement("li", { key: file.path }, file.path + " · " + file.sha256.slice(0, 12)))),
        React.createElement("p", null, "Read the listed source notes before confirming. Changed revisions require a new review."),
        React.createElement("button", { disabled: busy, onClick: () => setReview(null) }, "Cancel"),
        React.createElement("button", { disabled: busy || !review.files.length, onClick: confirm }, "Import reviewed notes")) : null);
  }

  const h = React.createElement, tr = label;

function ValueEditor({ setting, busy, preview }) {
  const [draft, setDraft] = React.useState(String(setting.value));
  const value = Number(draft);
  const valid = setting.editor === "text" ? draft.length <= 128 : /^\d+$/.test(draft) && Number.isSafeInteger(value) && value >= setting.minimum && value <= setting.maximum;
  return h('div', { className: 'pb-number' },
    setting.editor === 'text' ? h('input', { type: 'text', id: 'pb-' + setting.id, maxLength: 128,
      autoComplete: 'off', value: draft, placeholder: setting.placeholder, disabled: busy,
      'aria-describedby': 'pb-help-' + setting.id, onChange: event => setDraft(event.target.value) }) :
    h('input', { type: 'number', min: setting.minimum, max: setting.maximum, step: 1, value: draft,
      id: 'pb-' + setting.id, 'aria-describedby': 'pb-help-' + setting.id, 'aria-invalid': !valid, disabled: busy,
      onChange: event => setDraft(event.target.value) }),
    setting.editor === 'text' ? null : h('small', null, (setting.suggestion ? tr('Suggested · ', 'Vorschlag · ') : '') +
      setting.minimum.toLocaleString() + ' – ' + setting.maximum.toLocaleString()),
    h('button', { type: 'button', disabled: busy || !valid || (!setting.suggestion && value === setting.value),
      onClick: () => preview(setting.id, setting.editor === 'text' ? draft : value) }, tr('Review', 'Prüfen')));
}

function mediaServiceHint(state) {
  switch (state) {
    case 'ready': return tr('LiteRT-LM is ready.', 'LiteRT-LM ist bereit.');
    case 'available': return tr('LiteRT-LM starts locally when needed. You can also start it now.',
      'LiteRT-LM startet bei Bedarf lokal. Du kannst den Dienst auch jetzt starten.');
    case 'start_failed': return tr('LiteRT-LM failed to start. Check the model checksum and SDK, then start it again.',
      'LiteRT-LM konnte nicht starten. Prüfe Modellprüfsumme und SDK und starte den Dienst erneut.');
    case 'starting': return tr('LiteRT-LM is starting. Refresh in a moment.',
      'LiteRT-LM startet. Bitte gleich noch einmal aktualisieren.');
    case 'preparing': return tr('Preparing LiteRT-LM. Refresh in a few minutes to check the download.',
      'LiteRT-LM wird eingerichtet. Aktualisiere in ein paar Minuten, um den Download zu prüfen.');
    case 'prepare_failed': return tr('Setup failed. Check disk space and network access, then retry.',
      'Einrichtung fehlgeschlagen. Prüfe Speicherplatz und Internetverbindung und versuche es erneut.');
    case 'missing_model': return tr('Model missing in the main Hermes folder', 'Modell fehlt im Hermes-Hauptordner') +
      ' · plur1bus/litert/embeddinggemma-2-740m.litertlm';
    case 'missing_sdk': return tr('Missing local dependency', 'Lokale Abhängigkeit fehlt') + ' · litert-lm-api==0.20.1';
    case 'unsupported': return tr('Local media search requires Apple Silicon or Linux.',
      'Die lokale Mediensuche benötigt Apple Silicon oder Linux.');
    case 'unavailable': return tr('LiteRT-LM is unavailable. Check the local service and its socket permissions.',
      'LiteRT-LM ist nicht erreichbar. Prüfe den lokalen Dienst und die Zugriffsrechte auf den Socket.');
    default: return '';
  }
}

function MediaPanel({ call, openSettings, onCalibrated }) {
  const [report, setReport] = React.useState(null);
  const [rows, setRows] = React.useState([]);
  const [query, setQuery] = React.useState('');
  const [searched, setSearched] = React.useState('');
  const [file, setFile] = React.useState(null);
  const [pending, setPending] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState('');
  const mounted = React.useRef(false);
  const names = { delete: tr('Archive file', 'Datei archivieren'), purge: tr('Clean up expired items', 'Abgelaufene Einträge bereinigen'),
    reembed: tr('Rebuild vectors', 'Vektoren neu berechnen'), rollback: tr('Restore previous vectors', 'Vorige Vektoren wiederherstellen'),
    discard: tr('Delete previous vectors permanently', 'Vorige Vektoren endgültig löschen') };
  function resetSelection() {
    setPending(null);
    setMessage('');
  }
  async function run(verb, payload = {}) {
    if (!mounted.current || busy) return;
    setBusy(true);
    resetSelection();
    try {
      if (verb === 'upload') {
        if (!file || file.size < 1 || file.size > 12582912) throw new Error('invalid size');
        const buffer = new Uint8Array(await file.arrayBuffer());
        if (!mounted.current) return;
        let raw = '';
        for (let i = 0; i < buffer.length; i += 8192) raw += String.fromCharCode(...buffer.subarray(i, i + 8192));
        payload = { data: btoa(raw), label: file.name.slice(0, 200) };
      }
      const result = await call(verb, payload);
      if (!mounted.current) return;
      if (verb !== 'status' && result?.service && Object.keys(result).length === 1) {
        setReport({ ...report, service: result.service });
        if (verb !== 'start' && verb !== 'prepare') setMessage(tr(
          'Action incomplete. Refresh when the service is ready and try again.',
          'Aktion noch offen. Aktualisiere, sobald der Dienst bereit ist, und versuche es erneut.'));
        return;
      }
      if (verb === 'start' || verb === 'prepare') throw new Error('Missing service status');
      if (verb === 'calibrate') {
        if (payload.confirm) {
          if (result?.saved !== true) throw new Error('Missing save receipt');
          onCalibrated?.();
          setMessage(tr('Thresholds saved. Restart the gateway to apply them.',
            'Schwellen gespeichert. Starte das Gateway neu, damit sie wirksam werden.'));
          return;
        }
        const row = rows.find(item => item.id === payload.id);
        const percent = n => Number.isInteger(n) && n >= 1 && n <= 100;
        if (!row || row.modality !== result?.modality || !['image', 'audio'].includes(row.modality) ||
            !percent(result.minimum) || !percent(result.relative) || !result.revision || typeof result.revision !== 'string') {
          setMessage(tr('No usable measurement. Search again and choose a relevant match.',
            'Keine brauchbare Messung. Suche erneut und wähle einen passenden Treffer.'));
          return;
        }
        setPending({ verb, row, query: payload.query, estimate: result });
        return;
      }
      if (verb === 'search' || verb === 'list') {
        if (!Array.isArray(result?.rows)) throw new Error('Missing search results');
        setSearched(verb === 'search' ? payload.query : '');
        setRows(result.rows);
        return;
      }
      const status = verb === 'status' ? result : await call('status', {});
      if (!mounted.current) return;
      setReport(status);
      setSearched('');
      setRows([]);
      if (status.enabled && status.rows) {
        const recent = await call('list', { limit: 10 });
        if (!mounted.current) return;
        setRows(recent.rows);
      }
      if (verb !== 'status') setMessage(result.shadow ? tr('File checked. Nothing stored.', 'Datei geprüft. Nichts gespeichert.')
        : result.duplicate ? tr('Already in this library.', 'Bereits in diesem Medienraum.') : tr('Done.', 'Erledigt.'));
    } catch {
      if (mounted.current) setMessage(verb === 'calibrate'
        ? tr('Could not confirm the thresholds. Refresh, search and review the match again.',
          'Die Schwellen konnten nicht bestätigt werden. Aktualisiere, suche und prüfe den Treffer erneut.')
        : tr('Could not complete the action. Check profile permissions, limits and the local LiteRT-LM service.',
        'Aktion fehlgeschlagen. Profilrechte, Grenzwerte und lokalen LiteRT-LM-Dienst prüfen.'));
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  React.useEffect(() => {
    mounted.current = true;
    void run('status');
    return () => { mounted.current = false; };
  }, []);
  const cancel = h('button', { type: 'button', onClick: resetSelection }, tr('Cancel', 'Abbrechen'));
  function calibrationReview({ row, query, estimate }) {
    const label = row.modality === 'image' ? tr('Image threshold', 'Bildschwelle') : tr('Audio threshold', 'Audioschwelle');
    return h('div', { className: 'pb-review', role: 'region', 'aria-label': tr('Review thresholds', 'Schwellen prüfen') },
      h('strong', null, label + ' ' + estimate.minimum + '% · ' +
        tr('Relative threshold across formats', 'Relative Schwelle für alle Formate') + ' ' + estimate.relative + '%'),
      h('p', null, tr('Measured from one example', 'Gemessen an einem Beispiel') + ' · “' + query + '” → ' + (row.label || row.id)),
      h('p', null, tr('These percentages use this match’s score and its ratio to the best score, rounded down. Saving only sets these two thresholds. It leaves automatic recall unchanged. Restart the gateway to apply them.',
        'Grundlage sind der Trefferwert und sein Verhältnis zum besten Treffer, jeweils abgerundet. Du speicherst nur diese beiden Schwellen. Der automatische Abruf bleibt wie eingestellt. Starte danach das Gateway neu.')),
      onCalibrated ? h('p', null, tr('Settings will reload. Review pending edits again.',
        'Die Einstellungen werden neu geladen. Prüfe offene Änderungen danach erneut.')) : null,
      h('div', { className: 'pb-actions' }, cancel, h('button', { type: 'button', disabled: busy,
        onClick: () => run('calibrate', { query, id: row.id, revision: estimate.revision, confirm: true }) },
      tr('Save thresholds', 'Schwellen speichern'))));
  }
  const action = (verb, row) => h('button', { type: 'button', disabled: busy, key: verb,
    onClick: () => { setMessage(''); setPending({ verb, row }); } }, names[verb]);
  return h('section', { className: 'pb-media', id: 'pb-media', tabIndex: -1, 'aria-busy': busy },
    h('h2', null, tr('Media library', 'Medienraum')),
    h('p', { className: 'pb-setting-help' }, tr('Search local images and audio with text. EmbeddingGemma 2 runs on the shared LiteRT-LM service. Files stay in this profile.',
      'Lokale Bilder und Audio per Text finden. EmbeddingGemma 2 läuft im gemeinsamen LiteRT-LM-Dienst. Dateien bleiben in diesem Profil.')),
    h('div', { className: 'pb-actions' },
      h('button', { type: 'button', disabled: busy, onClick: event => { resetSelection(); openSettings(event); } }, tr('Media settings', 'Medieneinstellungen')),
      h('button', { type: 'button', disabled: busy, onClick: () => run('status') }, tr('Refresh', 'Aktualisieren'))),
    h('p', { role: 'status' }, busy ? tr('Working…', 'Wird verarbeitet…') : message),
    report && !report.enabled ? h('p', null, tr('Enable the media library and choose formats in Media settings, then refresh here.', 'Aktiviere den Medienraum und wähle die Formate in den Medieneinstellungen. Aktualisiere danach diese Ansicht.')) : null,
    report?.enabled ? h('div', null,
      report.service ? h('p', { role: 'status', className: 'pb-setting-help' }, mediaServiceHint(report.service)) : null,
      ['available', 'start_failed'].includes(report.service) ? h('button', { type: 'button', disabled: busy,
        onClick: () => run('start', { confirm: true }) }, tr('Start LiteRT-LM', 'LiteRT-LM starten')) : null,
      ['missing_model', 'missing_sdk', 'prepare_failed'].includes(report.service) && pending?.verb !== 'prepare'
        ? h('button', { type: 'button', disabled: busy, onClick: () => { setMessage(''); setPending({ verb: 'prepare' }); } },
          tr('Set up LiteRT-LM', 'LiteRT-LM einrichten')) : null,
      pending?.verb === 'prepare' ? h('div', { className: 'pb-review', role: 'region',
        'aria-label': tr('Review download', 'Download prüfen') },
        h('p', null, tr('Download the missing model and SDK from huggingface.co and files.pythonhosted.org (up to about 514 MB). All profiles share the local service. No profile data is sent. Your text model stays unchanged.',
          'Fehlendes Modell und SDK von huggingface.co und files.pythonhosted.org herunterladen (bis zu ca. 514 MB). Alle Profile teilen sich den lokalen Dienst. Es werden keine Profildaten gesendet. Dein Textmodell bleibt unverändert.')),
        h('a', { href: 'https://huggingface.co/litert-community/embeddinggemma-2-740m-litert-lm',
          target: '_blank', rel: 'noopener noreferrer' }, tr('Model information and terms', 'Modellinformationen und Bedingungen')),
        h('div', { className: 'pb-actions' }, cancel, h('button', { type: 'button', disabled: busy,
          onClick: () => run('prepare', { confirm: true }) }, tr('Download and set up', 'Herunterladen und einrichten')))) : null,
      h('dl', { className: 'pb-media-grid' }, field(tr('Images', 'Bilder'), report.images), field('Audio', report.audio),
        field(tr('Storage', 'Speicher'), (report.bytes / 1048576).toFixed(2) + ' MiB'),
        field(tr('Archived', 'Archiviert'), report.archived), field(tr('Expired', 'Abgelaufen'), report.expired)),
      report.needsReembed ? h('p', { role: 'alert' }, tr('The model changed. Rebuild vectors before searching.', 'Modell geändert. Vor der Suche Vektoren neu berechnen.')) : null,
      report.mode !== 'off' ? h('div', { className: 'pb-actions' },
        h('input', { type: 'file', disabled: busy, accept: '.jpg,.jpeg,.png,.wav', 'aria-label': tr('Select JPEG, PNG or WAV', 'JPEG, PNG oder WAV wählen'),
          onChange: e => { resetSelection(); setFile(e.target.files?.[0] || null); } }),
        h('button', { type: 'button', disabled: !file || busy, onClick: () => run('upload') },
          report.mode === 'shadow' ? tr('Check without saving', 'Ohne Speichern prüfen') : tr('Import into this profile', 'In dieses Profil importieren'))) : null,
      h('form', { className: 'pb-actions', onSubmit: e => { e.preventDefault(); void run(query.trim() ? 'search' : 'list', query.trim() ? { query: query.trim() } : {}); } },
        h('input', { type: 'search', disabled: busy, value: query, maxLength: 500, 'aria-label': tr('Find media', 'Medien suchen'),
          placeholder: tr('Describe an image or sound', 'Bild oder Ton beschreiben'), onChange: e => {
            resetSelection();
            setSearched('');
            setQuery(e.target.value);
          } }),
        h('button', { type: 'submit', disabled: busy }, query.trim() ? tr('Search', 'Suchen') : tr('Recent items', 'Letzte Einträge'))),
      h('ul', null, ...rows.map(row => h('li', { key: row.id },
        h('strong', null, row.label || row.modality), h('small', null, (row.modality === 'image' ? tr('Image', 'Bild') : 'Audio') + ' · ' + Math.ceil(row.bytes / 1024) + ' KiB' +
          (Number.isFinite(row.score) ? ' · ' + row.score.toFixed(3) : '')),
        searched && Number.isFinite(row.score) ? h('button', { type: 'button', disabled: busy,
          onClick: () => run('calibrate', { query: searched, id: row.id }) },
        tr('Calibrate from this match', 'Mit diesem Treffer kalibrieren')) : null,
        action('delete', row),
        pending?.verb === 'calibrate' && pending.row.id === row.id ? calibrationReview(pending) : null))),
      !rows.length && !busy ? h('p', null, tr('No results.', 'Keine Treffer.')) : null,
      h('details', null, h('summary', null, tr('Storage and recovery', 'Speicher und Wiederherstellung')),
        h('div', { className: 'pb-actions' }, action('purge'), action('reembed'), report.canRollback ? action('rollback') : null, report.hasPrevious ? action('discard') : null)),
      pending && names[pending.verb] ? h('div', { className: 'pb-review', role: 'alert' },
        h('p', null, names[pending.verb] + ' · ' + (pending.row?.label || pending.row?.id || tr('Current profile', 'Aktuelles Profil'))),
        cancel,
        h('button', { type: 'button', onClick: () => run(pending.verb, { confirm: true, ...(pending.row ? { id: pending.row.id } : {}) }) },
          tr('Confirm', 'Bestätigen'))) : null) : null);
}

// The two standalone clients receive the same profile-scoped plan with their settings.
function mediaPlan(setting, fields) {
  if (!setting?.setup) return null;
  const { blocked, missing, service } = setting.setup;
  const proposed = missing.map(id => fields.find(field => field.id === id));
  const incomplete = proposed.some(field => !field?.suggestion || !Number.isSafeInteger(field.value));
  const notes = [];
  if (blocked.includes('library')) notes.push(tr('Enable the media library first.', 'Aktiviere zuerst den Medienraum.'));
  if (blocked.includes('format')) notes.push(tr('Choose Images or Audio.', 'Wähle Bilder oder Audio.'));
  if (incomplete) notes.push(tr('Reload settings to see all limits.', 'Lade die Einstellungen neu, um alle Grenzwerte zu sehen.'));
  else if (!blocked.length && service !== 'unsupported' && proposed.length) {
    notes.push(tr('Choose On to review these suggested values together', 'Wähle An, um diese Vorschläge gemeinsam zu prüfen') +
      ' · ' + proposed.map(field => field.label || field.id).join(', '));
  }
  if (service === 'available') {
    notes.push(tr('LiteRT-LM starts locally on demand.', 'LiteRT-LM startet bei Bedarf lokal.'));
  } else if (service === 'missing_model' || service === 'missing_sdk') {
    notes.push(tr('Set up LiteRT-LM in Media to use search and import.', 'Richte LiteRT-LM für Suche und Import unter Medien ein.'));
  } else if (service !== 'disabled' && service !== 'ready') notes.push(mediaServiceHint(service));
  return { blocked: Boolean(blocked.length || incomplete || service === 'unsupported'), proposed, hint: notes.filter(Boolean).join('\n') };
}

function mediaHint(setting, fields) {
  const hint = mediaPlan(setting, fields)?.hint;
  return hint ? h('span', { className: 'pb-setup-hint' }, hint) : null;
}

function settingSelect(setting, fields, review, preview, attributes) {
  const plan = mediaPlan(setting, fields);
  const pending = plan && review?.identifier === setting.id;
  const selected = pending ? (review.value === 'on-with-defaults' ? 'on' : review.value) : setting.value;
  return h('select', { ...attributes, value: String(setting.choices.indexOf(selected)),
    onChange: event => {
      const value = setting.choices[Number(event.target.value)];
      if (value === 'on' && plan?.blocked) return;
      return preview(setting.id, value === 'on' && plan?.proposed.length ? 'on-with-defaults' : value);
    } },
  ...setting.choices.map((value, index) => h('option', { key: index, value: String(index), disabled: value === 'on' && Boolean(plan?.blocked) },
    value === '' ? tr('Inherit default', 'Standard übernehmen') : value === true ? tr('Enabled', 'An')
      : value === false ? tr('Disabled', 'Aus') : setting.choiceLabels?.[value] || String(value))));
}

function mediaReview(setting, fields, review) {
  if (!setting.setup || review.value !== 'on-with-defaults') return null;
  const plan = mediaPlan(setting, fields);
  if (plan.blocked) return null;
  const formatter = new Intl.NumberFormat(tr('en', 'de'));
  return h('div', null,
    h('p', null, tr('The following suggestions will be saved together. Your existing values stay unchanged.',
      'Diese Vorschläge werden gemeinsam gespeichert. Deine bisherigen Werte bleiben erhalten.')),
    h('dl', { className: 'pb-media-limits' }, ...plan.proposed.map(field => h('div', { key: field.id },
      h('dt', null, field.label || field.id), h('dd', null, formatter.format(field.value))))),
    setting.id === 'mediaSpace.recall.mode' ? h('p', null, tr(
      'These are starting values. Calibrate thresholds with your own searches in Media.',
      'Das sind Startwerte. Kalibriere die Schwellen mit eigenen Suchanfragen unter Medien.')) : null);
}

function settingConfirmed(before, latest, change) {
  if (latest.profile !== before.profile || latest.agentId !== before.agentId) return false;
  const mode = latest.settings?.find(field => field.id === change.identifier);
  if (change.value !== 'on-with-defaults' || !change.identifier.startsWith('mediaSpace.')) return mode?.value === change.value;
  const plan = mediaPlan(before.settings.find(field => field.id === change.identifier), before.settings);
  return mode?.value === 'on' && mode.setup?.missing?.length === 0 && plan?.proposed.length > 0 &&
    plan.proposed.every(field => {
      const saved = latest.settings.find(item => item.id === field.id);
      return saved?.value === field.value && saved.suggestion === false;
    });
}

function mediaFormatHint(identifier, value, fields) {
  if (!identifier.startsWith('mediaSpace.modalities.')) return '';
  const field = id => fields.find(item => item.id === 'mediaSpace.' + id);
  const capture = field('capture.mode')?.value === 'on', recall = field('recall.mode')?.value === 'on';
  const image = identifier.endsWith('.image');
  if (!value && (capture || recall) && !field(image ? 'modalities.audio' : 'modalities.image')?.value) {
    return tr('Turn off media import and recall before disabling the last format.',
      'Schalte Medienimport und Medien beim Erinnern aus, bevor du das letzte Format deaktivierst.');
  }
  if (!value) return '';
  const missing = [capture && field(image ? 'capture.maxImagePixels' : 'capture.maxAudioSeconds'),
    recall && field(image ? 'recall.imageMinScorePercent' : 'recall.audioMinScorePercent')].filter(item => item?.suggestion);
  return missing.length ? tr('Save these settings first', 'Speichere zuerst diese Werte') +
    ' · ' + missing.map(item => item.label || item.id).join(', ') : '';
}

  function SettingsPanel({ mediaRequest = 0 } = {}) {
    const [data, setData] = React.useState(null), [review, setReview] = React.useState(null), [search, setSearch] = React.useState("");
    const [notice, setNotice] = React.useState(""), [busy, setBusy] = React.useState(false);
    const [noticeField, setNoticeField] = React.useState(null);
    async function load() {
      try {
        const latest = await json(german ? "/settings?language=de" : "/settings");
        if (data && (latest.profile !== data.profile || latest.agentId !== data.agentId)) {
          setData(null);
          setNotice(tr("The profile changed. The new value could not be confirmed. Reload the page.",
            "Das Profil hat gewechselt. Der neue Wert konnte nicht bestätigt werden. Lade die Seite erneut."));
          return;
        }
        setData(latest);
        return latest;
      }
      catch (_error) { setNotice(tr("Settings unavailable for this authenticated profile.", "Die Einstellungen für dieses Profil konnten nicht geladen werden.")); }
    }
    React.useEffect(function () { load(); }, []);
    React.useEffect(() => { if (mediaRequest) setSearch('mediaSpace.'); }, [mediaRequest]);
    async function preview(identifier, value) {
      if (!data || data.readOnly || busy) return;
      setNoticeField(identifier.startsWith('mediaSpace.') ? identifier : null);
      const hint = mediaFormatHint(identifier, value, data.settings);
      if (hint) { setReview(null); setNotice(hint); return; }
      setBusy(true); setReview(null); setNotice("");
      try {
        setReview(await json("/settings/preview", { method: "POST",
          headers: { "Content-Type": "application/json", "X-Plur1bus-Confirm": "settings-preview" },
          body: JSON.stringify({ identifier, value, revision: data.revision }) }));
      } catch (_error) { setNotice(tr("Setting changed or unavailable. Refresh before reviewing again.", "Die Einstellung hat sich geändert oder ist nicht verfügbar. Lade die Seite vor der Prüfung neu.")); }
      finally { setBusy(false); }
    }
    async function save() {
      if (!review || data?.readOnly || busy) return;
      setBusy(true);
      try {
        const result = await json("/settings", { method: "POST",
          headers: { "Content-Type": "application/json", "X-Plur1bus-Confirm": "settings" },
          body: JSON.stringify({ identifier: review.identifier, value: review.value,
            revision: review.revision, nonce: review.nonce }) });
        const latest = await load();
        if (!latest) return;
        if (!result?.saved || !settingConfirmed(data, latest, review)) {
          setNotice(tr("The new value could not be confirmed after reloading.", "Der neue Wert konnte beim Neuladen nicht bestätigt werden."));
        } else if (result.restartRequired === false) {
          setNotice(tr("Saved. Applies on the next recall or capture.", "Gespeichert. Gilt beim nächsten Abruf oder Speichern."));
        } else {
          setNotice(tr("Saved. Restart the Hermes gateway to activate these changes.", "Gespeichert. Starte das Hermes-Gateway neu, damit die Änderungen wirksam werden."));
        }
      } catch (_error) { setNotice(tr("Save rejected. Review the setting again.", "Speichern abgelehnt. Prüfe die Einstellung erneut.")); }
      finally { setReview(null); setBusy(false); }
    }
    const matchesSetting = setting => {
      const query = search.trim().toLocaleLowerCase();
      return !query || [setting.label, setting.id, setting.description, setting.group, data.groupHelp?.[setting.group]]
        .some(value => String(value || "").toLocaleLowerCase().includes(query));
    };
    const disabled = busy || Boolean(data?.readOnly);
    const visible = (data?.settings || []).filter(matchesSetting);
    const groups = [...new Set(visible.map(setting => setting.group || "Features"))];
    function control(setting, groupHint) {
      const attributes = { id: "pb-" + setting.id, disabled,
        "aria-describedby": "pb-help-" + setting.id + (groupHint ? " " + groupHint : "") };
      if (setting.editor === "switch" && typeof setting.value === "boolean") {
        return h("div", { className: "pb-toggle" },
          setting.value ? tr("On", "An") : tr("Off", "Aus"),
          h("input", { ...attributes, type: "checkbox", role: "switch", checked: setting.value,
            onChange: event => preview(setting.id, event.target.checked) }));
      }
      if (setting.editor === "text" || (Number.isInteger(setting.minimum) && (setting.suggestion || setting.choices?.length === 0))) {
        return h(ValueEditor, { key: data.revision, setting, busy: disabled, preview });
      }
      if (Number.isInteger(setting.minimum)) return h("div", null,
        h("output", { htmlFor: attributes.id }, new Intl.NumberFormat().format(setting.value) + (setting.unit ? " " + setting.unit : "")),
        h("input", { ...attributes, type: "range", min: setting.minimum, max: setting.maximum,
          step: 1, value: setting.value, onChange: event => preview(setting.id, Number(event.target.value)) }));
      return settingSelect(setting, data.settings, review, preview, attributes);
    }
    function confirmChange(setting) {
      if (review?.identifier !== setting.id || data.readOnly) return null;
      const choice = review.value === true ? tr("Enable", "Aktivieren") : review.value === false ? tr("Disable", "Deaktivieren")
        : review.value === 'on-with-defaults' ? tr('On', 'An') : setting.choiceLabels?.[review.value] || (review.value === "" ? tr("Inherit default", "Standard übernehmen") : String(review.value));
      return h("div", { className: "pb-review", role: "region", "aria-label": tr("Review change", "Änderung prüfen") },
        h("strong", null, setting.label || setting.id, " · ", choice),
        mediaReview(setting, data.settings, review),
        h("p", null, "Agent ", review.agentId, " · ", review.restartRequired === false
          ? tr("Applies on the next recall or capture.", "Gilt beim nächsten Abruf oder Speichern.")
          : tr("Restart this profile’s gateway after saving.", "Nach dem Speichern das Gateway dieses Profils neu starten.")),
        h("button", { type: "button", autoFocus: true, disabled: busy, onClick: () => setReview(null) }, tr("Cancel", "Abbrechen")),
        h("button", { type: "button", disabled: busy, onClick: save }, tr("Confirm save", "Speichern bestätigen")));
    }
    return h("section", { className: "pb-workshop", id: "pb-features", tabIndex: -1 },
      h("h2", null, tr("Features, storage mode & task models", "Funktionen, Speicherweise und Aufgabenmodelle")),
      h("p", null, data?.readOnly
        ? tr("You have read-only access to this profile.", "Diese Verbindung erlaubt nur Lesezugriff auf das Profil.")
        : tr("Saved settings for the active profile. An empty model selection uses the default.", "Hier siehst du die gespeicherten Einstellungen des aktiven Profils. Ohne eigene Modellauswahl gilt der Standard.")),
      h("label", { className: "pb-search" }, tr("Search settings", "Einstellungen suchen"),
        h("input", { type: "search", value: search, placeholder: tr("Name, description, or setting ID", "Name, Beschreibung oder Einstellungs-ID"),
          onChange: event => setSearch(event.target.value), "aria-label": tr("Search settings", "Einstellungen suchen") })),
      notice && !visible.some(item => item.id === noticeField) ? h("p", { role: "status" }, notice) : null,
      groups.map((group, index) => {
        const hint = data.groupHelp?.[group], hintId = hint ? "pb-group-" + index : "";
        return h("details", { key: group, className: "pb-setting-group",
            open: Boolean(search.trim()) || group === "Speicherung" || group === "Storage" },
          h("summary", null, group),
          hint ? h("p", { id: hintId, className: "pb-group-help" }, hint) : null,
          visible.filter(setting => (setting.group || "Features") === group).map(setting =>
            h("div", { key: setting.id, className: "pb-setting-row" },
              h("div", null,
                h("label", { htmlFor: "pb-" + setting.id }, setting.label || setting.id),
                h("p", { id: "pb-help-" + setting.id, className: "pb-setting-help" },
                  setting.description || tr("Setting for the active profile.", "Einstellung für das aktive Profil."),
                  mediaHint(setting, data.settings))),
              control(setting, hintId),
              notice && noticeField === setting.id ? h("p", { className: "pb-notice", role: "status" }, notice) : null,
              confirmChange(setting))));
      }),
      data && !visible.length ? h("p", { role: "status" }, tr("No matching settings.", "Keine passenden Einstellungen.")) : null);
  }

  function StatusPage() {
    const d = React.useState(null), data = d[0], setData = d[1];
    const p = React.useState([]), proposals = p[0], setProposals = p[1];
    const r = React.useState(null), review = r[0], setReview = r[1];
    const l = React.useState(true), loading = l[0], setLoading = l[1];
    const n = React.useState(""), notice = n[0], setNotice = n[1];
    const b = React.useState(false), busy = b[0], setBusy = b[1];
    const [settingsEpoch, setSettingsEpoch] = React.useState(0);
    const [mediaRequest, requestMediaSettings] = React.useState(0);
    const Panel = C.Card || "section", Content = C.CardContent || "div", Button = C.Button || "button";
    const load = React.useCallback(function (completedNotice) {
      const message = typeof completedNotice === "string" ? completedNotice : "";
      setLoading(true); setNotice(message);
      return Promise.all([json("/status"), json("/workshop/proposals")])
        .then(function (values) { setData(values[0]); setProposals(values[1].proposals || []); })
        .catch(function () { setData(null); setProposals([]); setNotice((message ? message + " " : "") + "Dashboard data is unavailable."); })
        .finally(function () { setLoading(false); });
    }, []);
    React.useEffect(function () { load(); }, [load]);
    const preview = React.useCallback(function (verb, proposal) {
      setBusy(true); setNotice("");
      json(verb === "inspect" ? "/workshop/proposals/" + encodeURIComponent(proposal.id) : "/workshop/" + verb + "/preview/" + encodeURIComponent(proposal.id) + "?revision=" + encodeURIComponent(proposal.revision))
        .then(function (value) { setReview({ verb: verb, proposal: verb === "inspect" ? value : value.review, nonce: value.nonce, warning: value.warning || "" }); })
        .catch(function () { setNotice("That proposal can no longer be reviewed. Refresh the list."); setReview(null); })
        .finally(function () { setBusy(false); });
    }, []);
    const confirm = React.useCallback(function () {
      if (!review || review.verb === "inspect") return;
      setBusy(true); setNotice("");
      json("/workshop/" + review.verb, { method: "POST", headers: { "Content-Type": "application/json", "X-Plur1bus-Confirm": review.verb, "X-Plur1bus-Action-Nonce": review.nonce }, body: JSON.stringify({ proposal_id: review.proposal.id, revision: review.proposal.revision }) })
        .then(function (result) { setReview(null); return load(result && result.activationPartial ? "Skill published; evidence confirmation is still incomplete. Review Finish evidence confirmation to retry." : "Workshop action completed."); })
        .catch(function () { setNotice("Action was rejected. Review again before retrying."); setReview(null); })
        .finally(function () { setBusy(false); });
    }, [review, load]);
    const storage = data && data.storage ? data.storage : {}, embedding = data && data.embedding ? data.embedding : {}, configured = Boolean(data && data.configured), reviewed = review && review.proposal;
    const primaryRows = data && data.scopeType === "agent-private" && Array.isArray(data.cards?.byPrimaryAgent)
      ? data.cards.byPrimaryAgent.filter(row => row && row.id === data.agentId) : [];
    return React.createElement("main", { className: "pb-page" },
      React.createElement("header", { className: "pb-header" }, React.createElement("div", null, React.createElement("h1", null, "Memory status"), React.createElement("p", null, "This view reports the memory partition selected by the dashboard server.")), React.createElement(Button, { onClick: load, disabled: loading || busy }, loading ? "Checking…" : "Refresh")),
      data ? React.createElement("nav", { className: "pb-jump", "aria-label": label("Memory pipeline", "Gedächtnis-Pipeline") },
        ...[["pb-features", label("Capture and recall", "Erfassen und erinnern")],
          ["pb-retrieval", label("Embedding and storage", "Embedding und Speicher")],
          ["pb-media", label("Media", "Medien")], ["pb-vault", "Obsidian"], ["pb-workshop", "Skill Workshop"]].map(([id, title]) =>
          React.createElement(Button, { key: id, onClick: event => jumpTo(event, id), type: "button" }, title))) : null,
      React.createElement("div", { className: "pb-signal " + (configured ? "is-ready" : "is-degraded") }, React.createElement("span", { "aria-hidden": "true" }), configured ? "Memory partition configured" : "Memory partition needs attention"),
      notice ? React.createElement(Panel, { className: "pb-error" }, React.createElement(Content, null, notice)) : null,
      !loading && data ? React.createElement("div", { className: "pb-grid", id: "pb-retrieval", tabIndex: -1 }, React.createElement(Panel, null, React.createElement(Content, null, React.createElement("h2", null, "Active partition"), React.createElement("dl", null, field("Agent", data.agentId), field("Scope", data.scopeType), field("Cards", storage.cards)))), React.createElement(Panel, null, React.createElement(Content, null, React.createElement("h2", null, "Retrieval"), React.createElement("dl", null, field("Embedding provider", embedding.provider), field("Model", embedding.model), field("Dimensions", embedding.dimensions), field("Credentials", embedding.credentials))))) : null,
      data ? React.createElement(HealthPanel, { health: data.health }) : null,
      data ? React.createElement(Panel, null, React.createElement(Content, null,
        React.createElement("h2", null, "Cards by primary agent · active profile"),
        React.createElement("p", null, "Private cards in this profile. Other profiles and subagents are not scanned."),
        ...primaryRows.map(row => React.createElement("dl", { key: row.id }, field("Profile", row.profile),
          field("Agent", row.id), field("Cards", Number.isSafeInteger(row.cards) && row.cards >= 0 ? row.cards : null))),
        !primaryRows.length ? React.createElement("p", null, "No private primary-agent count available.") : null)) : null,
      React.createElement(Panel, { className: "pb-workshop", id: "pb-workshop", tabIndex: -1 }, React.createElement(Content, null,
        React.createElement("h2", null, "Skill Workshop · Mined Skills"),
        React.createElement("p", null, "Review scoped proposals and applied skills. Withdrawal archives unchanged generated content and preserves manual edits."),
        proposals.length ? React.createElement("ul", { className: "pb-proposals" }, proposals.map(function (proposal) {
          const actions = [["inspect", "View skill"]];
          if (proposal.status === "pending_review") actions.push(["approve", "Review approval"]);
          if (proposal.status === "approved" || proposal.activationPartial) actions.push(["publish", proposal.activationPartial ? "Finish evidence confirmation" : "Review publish"]);
          if (["pending_review", "approved"].includes(proposal.status)) actions.push(["reject", "Decline"]);
          if (proposal.status === "published") actions.push(["withdraw", "Withdraw"]);
          return React.createElement("li", { key: proposal.id },
            React.createElement("div", null, React.createElement("strong", null, proposal.title || proposal.skillName || "Untitled proposal"),
              React.createElement("small", null, String(proposal.status || "") + " · " + String(proposal.category || "workflow") + " · confidence " + String(proposal.confidence ?? "—") + " · evidence " + String(proposal.evidenceCount || 0)),
              proposal.hostState && proposal.hostState !== "unknown" ? React.createElement("small", null,
                label("Local skill", "Lokaler Skill") + " · " + proposal.hostState) : null,
              proposal.autoApplyHold ? React.createElement("small", null, label("Manual review required", "Manuelle Prüfung erforderlich")) : null,
              React.createElement("small", null, String(proposal.createdAt || "").slice(0, 10)),
              React.createElement("p", null, String(proposal.benefit || "").slice(0, 500))),
            ...actions.map(function (action) { return React.createElement(Button, { key: action[0], onClick: function () { preview(action[0], proposal); }, disabled: busy }, action[1]); }));
        })) : React.createElement("p", { className: "pb-empty" }, "No proposals in this active scope."))),

      reviewed ? React.createElement(Panel, { className: "pb-review" }, React.createElement(Content, null, React.createElement("h2", null, ({ publish: "Review profile-wide publication", approve: "Review approval", reject: "Reject proposal", withdraw: "Withdraw generated skill", inspect: "Mined skill" })[review.verb]), review.warning ? React.createElement("p", { className: "pb-warning" }, review.warning) : null, React.createElement("dl", null, field("Skill", reviewed.skillName), field("Status", reviewed.status), field("Evidence records", Array.isArray(reviewed.evidence) ? reviewed.evidence.length : 0)), React.createElement("h3", null, reviewed.title || "Untitled proposal"), React.createElement("p", null, reviewed.description || "No description"), React.createElement("p", null, reviewed.benefit || ""), React.createElement("pre", { className: "pb-instructions" }, reviewed.instructions || "No instructions"), React.createElement("div", { className: "pb-actions" }, React.createElement(Button, { onClick: function () { setReview(null); }, disabled: busy }, "Cancel"), review.verb !== "inspect" ? React.createElement(Button, { onClick: confirm, disabled: busy }, busy ? "Submitting…" : ({ publish: "Confirm publish", approve: "Confirm approval", reject: "Confirm rejection", withdraw: "Confirm withdrawal" })[review.verb]) : null))) : null,
      data ? React.createElement(ObsidianPanel) : null,
      data ? React.createElement(Panel, null, React.createElement(Content, null,
        React.createElement("h2", null, label("Decision model", "Entscheidungsmodell")),
        React.createElement("p", null, [data.decision?.route || data.decision?.provider, data.decision?.host, data.decision?.reason].filter(Boolean).join(" · ")),
        React.createElement(MediaPanel, { key: data.agentId, onCalibrated: () => setSettingsEpoch(n => n + 1),
          openSettings: event => { requestMediaSettings(n => n + 1); jumpTo(event, "pb-features"); },
          call: (verb, payload) => json("/media", { method: "POST", headers: {
            "Content-Type": "application/json", "X-Plur1bus-Confirm": "media-" + verb }, body: JSON.stringify({ verb, payload }) }) }))) : null,
      data ? React.createElement(SettingsPanel, { key: settingsEpoch, mediaRequest }) : null,
      loading ? React.createElement("p", { className: "pb-loading" }, "Reading active memory status…") : null,
      React.createElement("footer", { "aria-label": "PLUR1BUS version" }, data?.version ? "PLUR1BUS " + data.version + " · Hermes" : "PLUR1BUS · Version unavailable"));
  }
  registry.register("plur1bus", StatusPage);
})();
