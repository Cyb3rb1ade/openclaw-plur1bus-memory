(function () {
  "use strict";
  const SDK = window.__HERMES_PLUGIN_SDK__, registry = window.__HERMES_PLUGINS__;
  if (!SDK || !registry || typeof registry.register !== "function") return;
  const React = SDK.React, C = SDK.components || {}, base = "/api/plugins/plur1bus";
  const json = function (path, options) { return SDK.fetchJSON(base + path, options || {}); };
  const german = window.document?.documentElement?.lang?.toLowerCase().startsWith("de");
  const label = (english, deutsch) => german ? deutsch : english;
  const field = function (title, value) { return React.createElement("div", { className: "pb-field", key: title }, React.createElement("dt", null, title), React.createElement("dd", null, value == null || value === "" ? label("Not available", "Nicht verfügbar") : String(value))); };
  function jumpTo(event, id) {
    const section = event.currentTarget.closest(".pb-page")?.querySelector("#" + id);
    if (!section) return;
    section.focus({ preventScroll: true });
    section.scrollIntoView({ block: "start" });
  }

  function HealthPanel({ health }) {
    const llm = health?.llm, failures = llm?.failures;
    const title = { ready: label("No repeated failures detected", "Keine wiederholten Fehler erkannt"), degraded: label("Repeated failures detected", "Mehrere Aufrufe sind fehlgeschlagen"), unavailable: label("Status unavailable", "Status nicht verfügbar") };
    if (!Array.isArray(failures)) return React.createElement("section", { className: "pb-health" },
      React.createElement("h2", null, label("LLM calls", "Modellaufrufe")), React.createElement("p", { role: "status" },
        label("Status unknown. This backend does not provide health watch data.", "Status unbekannt. Dieses Backend liefert keine Daten zur Modellüberwachung.")));
    return React.createElement("section", { className: "pb-health" },
      React.createElement("h2", null, label("LLM calls", "Modellaufrufe")),
      failures.length ? React.createElement(React.Fragment, null,
        React.createElement("p", { role: "status", className: llm.state === "degraded" ? "pb-warning" : "" },
          (title[llm.state] || label("Failures recorded", "Fehler gemeldet")) + label(" · internal model calls in the last ", " · interne Modellaufrufe in den letzten ") + (health?.windowHours || 24) + label(" hours.", " Stunden.")),
        React.createElement("ul", null, failures.map((row, index) => React.createElement("li", { key: row.feature + row.hint + index },
          React.createElement("strong", null, (Number.isSafeInteger(row.count) ? row.count : "—") + label(" failed calls", " fehlgeschlagene Aufrufe")),
          React.createElement("p", null, row.hint === "authority-expired" ? label("Profile authority ended during the request.", "Die Profilfreigabe ist während der Anfrage abgelaufen.") : label("The model call failed.", "Der Modellaufruf ist fehlgeschlagen.")),
          React.createElement("small", null, row.feature + " · " + (row.errorClass || label("Error class unknown", "Unbekannte Fehlerklasse"))))))) :
        React.createElement("p", { role: "status" }, (title[llm.state] || label("No failures reported", "Keine Fehler gemeldet")) + label(" · no failures in the last ", " · keine Fehler in den letzten ") + (health?.windowHours || 24) + label(" hours.", " Stunden.")));
  }

  function ObsidianPanel({ counts } = {}) {
    const r = React.useState(null), review = r[0], setReview = r[1];
    const b = React.useState(false), busy = b[0], setBusy = b[1];
    const n = React.useState(""), notice = n[0], setNotice = n[1];
    async function preview() {
      setBusy(true); setReview(null); setNotice("");
      try { setReview(await json("/obsidian/preview")); }
      catch (_error) { setNotice(label("Workspace cannot be reviewed. Check source size and backend version.", "Prüfung nicht möglich. Prüfe die Dateigröße und die Version des Backends.")); }
      finally { setBusy(false); }
    }
    async function confirm() {
      if (!review || busy) return;
      setBusy(true);
      try {
        const result = await json("/obsidian/sync", { method: "POST", headers: { "Content-Type": "application/json", "X-Plur1bus-Confirm": "obsidian-sync" },
          body: JSON.stringify({ revision: review.revision, nonce: review.nonce, confirmation: "obsidian-sync" }) });
        setNotice(result.files + label(" notes imported. Original files unchanged.", " Notizen importiert. Die Originaldateien bleiben unverändert."));
      } catch (_error) { setNotice(label("Import not fully confirmed. Review again; stored chunks are not duplicated.", "Der Import wurde nicht vollständig bestätigt. Prüfe erneut. Bereits gespeicherte Abschnitte bleiben erhalten.")); }
      finally { setBusy(false); setReview(null); }
    }
    return React.createElement("section", { className: "pb-workshop", id: "pb-vault", tabIndex: -1 }, React.createElement("h2", null, tr("Obsidian & Workspace", "Obsidian und Arbeitsbereich")),
      h(VaultHealth, { counts }),
      React.createElement("p", null, label("Review changed Markdown in this agent's configured workspace. Import appends observations; it never overwrites source files or existing memories.", "Prüfe geänderte Markdown-Notizen im Arbeitsbereich dieses Agenten. Beim Import kommen Beobachtungen hinzu. Quelldateien und bisherige Erinnerungen bleiben unverändert.")),
      React.createElement("button", { disabled: busy, onClick: preview }, label("Review changed notes", "Geänderte Notizen prüfen")),
      notice ? React.createElement("p", { role: "status" }, notice) : null,
      review ? React.createElement("div", { className: "pb-review" }, React.createElement("p", null, "Agent: " + review.agentId),
        unreadableHint(review),
        React.createElement("ul", null, review.files.map(file => React.createElement("li", { key: file.path }, file.path + " · " + file.sha256.slice(0, 12)))),
        React.createElement("p", null, label("Read the listed source notes before confirming. Changed revisions require a new review.", "Lies die aufgeführten Notizen vor dem Bestätigen. Änderungen erfordern eine neue Prüfung.")),
        React.createElement("button", { disabled: busy, onClick: () => setReview(null) }, label("Cancel", "Abbrechen")),
        React.createElement("button", { disabled: busy || !review.files.length, onClick: confirm }, label("Import reviewed notes", "Geprüfte Notizen importieren"))) : null);
  }

  const h = React.createElement, tr = label;

function matchingWorkshop(status, result) {
  if (!status || !Array.isArray(result?.proposals)) return false;
  // Legacy versions return proposals only. New responses carry both identities.
  return ['profile', 'agentId'].every(field => !Object.hasOwn(result, field)
    || (typeof result[field] === 'string' && result[field] === status[field]));
}

function canPublishSkill(proposal) {
  return proposal.publishable !== false && (!Object.hasOwn(proposal, 'scopeType') || proposal.scopeType === 'agent-private');
}

function workshopScope(proposal) {
  return proposal.scopeType === 'workspace' ? tr('Workspace', 'Arbeitsbereich')
    : proposal.scopeType === 'agent-private' ? tr('Private', 'Privat') : tr('Active scope', 'Aktiver Bereich');
}

function credentialLabel(value) {
  const labels = {
    disabled: tr('Off', 'Aus'), not_required: tr('Not required', 'Nicht erforderlich'),
    local_control_token: tr('Local service token', 'Lokaler Dienstschlüssel'),
    inline_configured: tr('Configured in this profile', 'Im Profil gespeichert'),
    environment_configured: tr('Profile variable set', 'Profilvariable gesetzt'),
    default_environment_configured: tr('Default variable set', 'Standardvariable gesetzt'),
    environment_missing: tr('Key missing', 'Schlüssel fehlt'),
    local_default: tr('Local default', 'Lokaler Standard'),
  };
  return labels[value] || tr('Unavailable', 'Nicht verfügbar');
}

function VaultHealth({ counts }) {
  if (!counts) return null;
  const items = [['ready', tr('Managed', 'Verwaltet')], ['missing', tr('Not created yet', 'Noch nicht erstellt')],
    ['legacyReady', tr('Ready to upgrade', 'Übernahme möglich')], ['conflicts', tr('Local edits', 'Eigene Änderungen')],
    ['unreadable', tr('Unreadable', 'Nicht lesbar')]];
  return h('div', { className: 'pb-vault-health' },
    h('h3', null, tr('Obsidian views', 'Obsidian-Ansichten')),
    h('dl', null, ...items.map(([id, title]) => h('div', { key: id },
      h('dt', null, title), h('dd', null, Number.isSafeInteger(counts[id]) && counts[id] >= 0 ? counts[id] : '—')))),
    counts.legacyReady > 0 ? h('p', null, tr('Verified earlier views are backed up before the next update.',
      'Erkannte Altversionen werden vor der nächsten Aktualisierung gesichert.')) : null,
    counts.conflicts > 0 || counts.unreadable > 0 ? h('p', { role: 'status' },
      tr('Edited or unreadable views are left untouched. Check the vault before retrying.',
         'Geänderte oder nicht lesbare Ansichten bleiben erhalten. Prüfe den Ordner vor dem nächsten Versuch.')) : null);
}

function unreadableHint(review) {
  return review?.unreadable > 0 ? h('p', { role: 'status' },
    tr('Unreadable notes excluded from this preview', 'Nicht lesbare Notizen in dieser Vorschau ausgelassen') + ' · ' + review.unreadable) : null;
}

function ValueEditor({ setting, busy, preview, drafts, invalidate }) {
  const saved = String(setting.value);
  const pending = drafts?.get(setting.id);
  const [draft, setDraft] = React.useState(pending?.value ?? saved);
  const lines = setting.editor === 'lines', text = lines || setting.editor === 'text';
  const maxLength = lines ? Math.min(setting.maxLength || 25700, 25700) : Math.min(setting.maxLength || 128, 128);
  const value = lines ? draft.replace(/\n$/, '') : text ? draft : Number(draft);
  const conflict = Boolean(pending && pending.original !== saved && value !== setting.value);
  const valid = text ? draft.length <= maxLength && (!lines || draft === '' ||
      (value && value.split('\n').length <= 100 && value.split('\n').every(pattern => pattern && pattern.trim() === pattern))) :
    /^\d+$/.test(draft) && Number.isSafeInteger(value) && value >= setting.minimum && value <= setting.maximum;
  function change(next) {
    invalidate?.(setting.id);
    if (next === saved) drafts?.delete(setting.id);
    else drafts?.set(setting.id, { original: pending?.original ?? saved, value: next });
    setDraft(next);
  }
  const props = { id: 'pb-' + setting.id, disabled: busy, value: draft,
    'aria-describedby': 'pb-help-' + setting.id, 'aria-invalid': !valid || conflict,
    onChange: event => change(event.target.value) };
  return h('div', { className: 'pb-number' + (lines ? ' pb-patterns' : '') },
    lines ? h('textarea', { ...props, rows: 4, maxLength, autoComplete: 'off', spellCheck: false, placeholder: setting.placeholder }) :
    text ? h('input', { ...props, type: 'text', maxLength, autoComplete: 'off', placeholder: setting.placeholder }) :
    h('input', { ...props, type: 'number', min: setting.minimum, max: setting.maximum, step: 1 }),
    text ? null : h('small', null, (setting.suggestion ? tr('Suggested · ', 'Vorschlag · ') : '') +
      setting.minimum.toLocaleString() + ' – ' + setting.maximum.toLocaleString()),
    lines && !valid ? h('small', { role: 'alert' }, tr('Use up to 100 lines without blank lines or surrounding spaces.',
      'Bis zu 100 Zeilen ohne Leerzeilen oder Leerzeichen am Rand.')) : null,
    conflict ? h('small', { role: 'alert' }, tr('Changed elsewhere. Reset this field before editing again.',
      'Der gespeicherte Wert hat sich geändert. Setze dieses Feld vor der nächsten Änderung zurück.')) : null,
    h('button', { type: 'button', disabled: busy || conflict || !valid || (!setting.suggestion && value === setting.value),
      onClick: () => preview(setting.id, value) }, tr('Review', 'Prüfen')),
    draft !== saved ? h('button', { type: 'button', disabled: busy, onClick: () => change(saved) },
      tr('Reset', 'Zurücksetzen')) : null);
}

// Revisions cover the whole document. A save in another row must not replace the focused input.
function editProps(context, setting, drafts, review, setReview) {
  return { key: JSON.stringify([context.profile, context.agentId, setting.id, setting.value]),
    drafts: drafts.current, invalidate: id => { if (review?.identifier === id) setReview(null); } };
}

function matchesSettingQuery(field, groupHelp, query) {
  return !query || [field.label, field.id, field.description, field.group, groupHelp?.[field.group],
    ...Object.values(field.choiceLabels || {})].some(value => String(value || '').toLocaleLowerCase().includes(query));
}

function decisionLabel(decision) {
  const route = decision?.route || decision?.provider;
  const unavailable = tr('Unavailable', 'Nicht verfügbar');
  if (decision?.reason === 'off') return tr('Off', 'Aus');
  const reasons = new Map([
    ['busy', tr('Busy', 'Ausgelastet')], ['no-credential', tr('Key missing', 'Schlüssel fehlt')],
    ['timeout', tr('Timed out', 'Zeitlimit erreicht')], ['budget', tr('Budget reached', 'Budget erreicht')],
    ['invalid-config', tr('Check configuration', 'Konfiguration prüfen')],
    ['invalid-model', tr('Check model', 'Modell prüfen')],
    ['local-not-ready', tr('Local service not ready', 'Lokaler Dienst noch nicht bereit')],
    ['egress-blocked', tr('External requests blocked', 'Externe Anfragen gesperrt')],
    ['breaker-open', tr('Temporarily paused', 'Vorübergehend pausiert')],
    ['route-too-slow', tr('Too slow for this task', 'Für diese Aufgabe zu langsam')],
    ['unsupported-use', tr('Not supported for this task', 'Für diese Aufgabe nicht verfügbar')],
  ]);
  const state = decision?.available ? tr('Configured', 'Eingerichtet') : reasons.get(decision?.reason) || unavailable;
  return [...new Set([route === 'off' ? '' : route, decision?.host, state].filter(Boolean))].join(' · ');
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

function storageSize(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return tr('Unavailable', 'Nicht verfügbar');
  let unit = 0;
  while (bytes >= 1024 && unit < 4) { bytes /= 1024; unit++; }
  return new Intl.NumberFormat(tr('en', 'de'), { maximumFractionDigits: 2 }).format(bytes)
    + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit];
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
  const epoch = React.useRef(0), stopAfterFile = React.useRef(false);
  const [rebuilding, setRebuilding] = React.useState(false);
  const [pausing, setPausing] = React.useState(false);
  const names = { delete: tr('Archive file', 'Datei archivieren'), purge: tr('Clean up expired items', 'Abgelaufene Einträge bereinigen'),
    reembed: report?.rebuild ? tr('Resume rebuild', 'Umrechnung fortsetzen') : tr('Rebuild vectors', 'Vektoren neu berechnen'), rollback: tr('Restore previous vectors', 'Vorige Vektoren wiederherstellen'),
    'cancel-rebuild': tr('Discard unfinished rebuild', 'Unfertige Umrechnung verwerfen'),
    discard: tr('Delete previous vectors permanently', 'Vorige Vektoren endgültig löschen') };
  function resetSelection() {
    setPending(null);
    setMessage('');
  }
  async function run(verb, payload = {}) {
    if (!mounted.current || busy) return;
    const runId = ++epoch.current;
    const current = () => mounted.current && epoch.current === runId;
    setBusy(true);
    resetSelection();
    try {
      if (verb === 'upload') {
        if (!file || file.size < 1 || file.size > 12582912) throw new Error('invalid size');
        const buffer = new Uint8Array(await file.arrayBuffer());
        if (!current()) return;
        let raw = '';
        for (let i = 0; i < buffer.length; i += 8192) raw += String.fromCharCode(...buffer.subarray(i, i + 8192));
        payload = { data: btoa(raw), label: file.name.slice(0, 200) };
      }
      let result;
      if (verb === 'reembed') {
        stopAfterFile.current = false;
        setRebuilding(true); setPausing(false);
        let resume = report.rebuild?.resume, previous = Infinity;
        while (current()) {
          result = await call(verb, { confirm: true, step: true, ...(resume ? { resume } : {}) });
          if (!current()) return;
          if (!result?.progress) {
            if (!result?.service && !Number.isSafeInteger(result?.reembedded)) throw new Error('No media rebuild receipt');
            break;
          }
          const { done, total } = result.progress;
          if (!/^[0-9a-f]{32}$/.test(result.resume) || (resume && resume !== result.resume)
              || !Number.isSafeInteger(done) || !Number.isSafeInteger(total)
              || done < 0 || total <= done || total - done >= previous) throw new Error('Invalid media rebuild progress');
          resume = result.resume;
          previous = total - done;
          setReport({ ...report, rebuild: result });
          if (stopAfterFile.current) {
            setMessage(tr('Paused. Finished files will be reused.', 'Pausiert. Fertige Dateien bleiben erhalten.'));
            return;
          }
        }
      } else {
        result = await call(verb, payload);
      }
      if (!current()) return;
      if (verb !== 'status' && result?.service && Object.keys(result).length === 1) {
        setReport({ ...report, service: result.service });
        if (verb !== 'start' && verb !== 'prepare') setMessage(tr(
          'Action incomplete. Refresh when the service is ready and try again.',
          'Aktion noch offen. Aktualisiere, sobald der Dienst bereit ist, und versuche es erneut.'));
        return;
      }
      if (verb === 'cancel-rebuild' && !Number.isSafeInteger(result?.cancelled)) throw new Error('Missing discard receipt');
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
      if (!current()) return;
      setReport(status);
      setSearched('');
      setRows([]);
      if (status.enabled && status.rows) {
        const recent = await call('list', { limit: 10 });
        if (!current()) return;
        setRows(recent.rows);
      }
      if (verb !== 'status') setMessage(result.shadow ? tr('File checked. Nothing stored.', 'Datei geprüft. Nichts gespeichert.')
        : result.duplicate ? tr('Already in this library.', 'Bereits in diesem Medienraum.') : tr('Done.', 'Erledigt.'));
    } catch {
      if (current()) setMessage(verb === 'reembed'
        ? tr('Rebuild could not be confirmed. Refresh to see saved progress before resuming.',
             'Umrechnung nicht bestätigt. Aktualisiere vor dem Fortsetzen, um den gespeicherten Stand zu sehen.')
        : verb === 'calibrate'
        ? tr('Could not confirm the thresholds. Refresh, search and review the match again.',
          'Die Schwellen konnten nicht bestätigt werden. Aktualisiere, suche und prüfe den Treffer erneut.')
        : tr('Could not complete the action. Check profile permissions, limits and the local LiteRT-LM service.',
        'Aktion fehlgeschlagen. Profilrechte, Grenzwerte und lokalen LiteRT-LM-Dienst prüfen.'));
    } finally {
      if (current()) { setBusy(false); setRebuilding(false); setPausing(false); }
    }
  }
  React.useEffect(() => {
    mounted.current = true;
    void run('status');
    return () => { mounted.current = false; epoch.current++; };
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
        field(tr('Storage', 'Speicher'), storageSize(report.bytes)),
        field(tr('Archived', 'Archiviert'), report.archived), field(tr('Expired', 'Abgelaufen'), report.expired)),
      report.needsReembed ? h('p', { role: 'alert' }, tr('The model changed. Rebuild vectors before searching.', 'Modell geändert. Vor der Suche Vektoren neu berechnen.')) : null,
      report.rebuild || rebuilding ? h('div', { className: 'pb-rebuild' },
        h('strong', null, rebuilding ? tr('Rebuilding media vectors', 'Medienvektoren werden berechnet') :
          tr('Unfinished rebuild', 'Unterbrochene Umrechnung')),
        report.rebuild ? h('p', { role: 'status' },
          report.rebuild.progress.done + ' / ' + report.rebuild.progress.total + ' · ' +
          tr('Files processed', 'Dateien bearbeitet'),
          h('progress', { value: report.rebuild.progress.done, max: report.rebuild.progress.total,
            'aria-label': tr('Files processed', 'Dateien bearbeitet') })) : null,
        rebuilding ? h('button', { type: 'button', disabled: pausing, onClick: () => {
          stopAfterFile.current = true; setPausing(true);
        } }, pausing ? tr('Pausing after this file…', 'Pausiert nach dieser Datei…') : tr('Pause after this file', 'Nach dieser Datei pausieren'))
          : h('div', { className: 'pb-actions' }, action('reembed'), action('cancel-rebuild'))) : null,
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
        h('div', { className: 'pb-actions' }, action('purge'), report.rebuild || report.hasPrevious || rebuilding ? null : action('reembed'), report.canRollback ? action('rollback') : null, report.hasPrevious ? action('discard') : null)),
      pending && names[pending.verb] ? h('div', { className: 'pb-review', role: 'alert' },
        h('p', null, names[pending.verb] + ' · ' + (pending.row?.label || pending.row?.id || tr('Current profile', 'Aktuelles Profil'))),
        pending.verb === 'cancel-rebuild' ? h('p', null, tr(
          'Removes progress for this unfinished rebuild. Current files and vectors stay available.',
          'Entfernt die Zwischenergebnisse dieses Laufs. Die aktuellen Dateien und Vektoren bleiben erhalten.')) : null,
        pending.verb === 'reembed' ? h('p', null, tr('Current vectors stay in use until all remaining files are verified. You can pause after each file.',
          'Die aktuellen Vektoren bleiben bis zur Prüfung aller übrigen Dateien erhalten. Du kannst nach jeder Datei pausieren.')) : null,
        cancel,
        h('button', { type: 'button', onClick: () => run(pending.verb, { confirm: true,
          ...(pending.verb === 'cancel-rebuild' ? { resume: report.rebuild.resume } : {}), ...(pending.row ? { id: pending.row.id } : {}) }) },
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

  function SettingsPanel({ mediaRequest = 0, settingsEpoch = 0 } = {}) {
    const [data, setData] = React.useState(null), [review, setReview] = React.useState(null), [search, setSearch] = React.useState("");
    const [notice, setNotice] = React.useState(""), [busy, setBusy] = React.useState(false);
    const [noticeField, setNoticeField] = React.useState(null);
    const drafts = React.useRef(new Map());
    const reads = React.useRef(0);
    async function load() {
      const seq = ++reads.current;
      setReview(null); setBusy(true);
      try {
        const latest = await json(german ? "/settings?language=de" : "/settings");
        if (seq !== reads.current) return;
        if (data && (latest.profile !== data.profile || latest.agentId !== data.agentId)) {
          drafts.current.clear(); setData(null);
          setNotice(tr("The profile changed. The new value could not be confirmed. Reload the page.",
            "Das Profil hat gewechselt. Der neue Wert konnte nicht bestätigt werden. Lade die Seite erneut."));
          return;
        }
        setData(latest);
        return latest;
      }
      catch (_error) { if (seq === reads.current) setNotice(tr("Settings unavailable for this authenticated profile.", "Die Einstellungen für dieses Profil konnten nicht geladen werden.")); }
      finally { if (seq === reads.current) setBusy(false); }
    }
    React.useEffect(function () { void load(); return () => { reads.current++; }; }, [settingsEpoch]);
    React.useEffect(() => { if (mediaRequest) setSearch('mediaSpace.'); }, [mediaRequest]);
    async function preview(identifier, value) {
      if (!data || data.readOnly || busy) return;
      setNoticeField(identifier);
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
          drafts.current.delete(review.identifier);
          setNotice(tr("Saved. Applies on the next recall or capture.", "Gespeichert. Gilt beim nächsten Abruf oder Speichern."));
        } else {
          drafts.current.delete(review.identifier);
          setNotice(tr("Saved. Restart the Hermes gateway to activate these changes.", "Gespeichert. Starte das Hermes-Gateway neu, damit die Änderungen wirksam werden."));
        }
      } catch (_error) { setNotice(tr("Save rejected. Review the setting again.", "Speichern abgelehnt. Prüfe die Einstellung erneut.")); }
      finally { setReview(null); setBusy(false); }
    }
    const query = search.trim().toLocaleLowerCase();
    const matchesSetting = setting => matchesSettingQuery(setting, data.groupHelp, query);
    const disabled = busy || Boolean(data?.readOnly);
    const visible = (data?.settings || []).filter(matchesSetting);
    const groups = [...new Set(visible.map(setting => setting.group || "Features"))];
    function control(setting, groupHint) {
      const attributes = { id: "pb-" + setting.id, disabled,
        "aria-describedby": "pb-help-" + setting.id + (groupHint ? " " + groupHint : "") };
      if (setting.editor === "switch" && typeof setting.value === "boolean") {
        return h("div", { className: "pb-toggle" },
          setting.effectiveValue === false && setting.value ? (setting.pausedReason === "vault" ? tr("Check vault", "Vault prüfen")
            : tr("Paused by level", "Durch Stufe pausiert")) : setting.value ? tr("On", "An") : tr("Off", "Aus"),
          h("input", { ...attributes, type: "checkbox", role: "switch", checked: setting.value,
            onChange: event => preview(setting.id, event.target.checked) }));
      }
      if (['text', 'lines'].includes(setting.editor) || (Number.isInteger(setting.minimum) && (setting.suggestion || setting.choices?.length === 0))) {
        return h(ValueEditor, { ...editProps(data, setting, drafts, review, setReview), setting, busy: disabled, preview });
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
      h("div", { className: "pb-number" },
        h("button", { type: "button", disabled: busy, onClick: () => { setNotice(''); setNoticeField(null); void load(); } },
          busy ? tr("Loading…", "Lädt…") : tr("Reload settings", "Werte neu laden")),
        search ? h("button", { type: "button", onClick: () => setSearch("") }, tr("Clear search", "Suche löschen")) : null),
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
    const [reads] = React.useState({ current: 0 });
    const load = React.useCallback(async function (completedNotice) {
      const seq = ++reads.current;
      const message = typeof completedNotice === "string" ? completedNotice : "";
      setLoading(true); setBusy(false); setNotice(message); setReview(null);
      const [status, workshop] = await Promise.allSettled([
        Promise.resolve().then(() => json("/status")),
        Promise.resolve().then(() => json("/workshop/proposals")),
      ]);
      if (seq !== reads.current) return;
      const valid = status.status === 'fulfilled' && status.value?.agentId;
      const list = valid && workshop.status === 'fulfilled' && matchingWorkshop(status.value, workshop.value);
      setData(valid ? status.value : null);
      setProposals(list ? workshop.value.proposals : []);
      if (!list) setNotice([message, valid
        ? tr('Workshop overview unavailable.', 'Workshop-Übersicht derzeit nicht verfügbar.')
        : tr('Dashboard data is unavailable.', 'Dashboard-Daten sind nicht verfügbar.')].filter(Boolean).join(' '));
      setLoading(false);
    }, [reads]);
    React.useEffect(function () { void load(); return () => { reads.current++; }; }, [load, reads]);
    const preview = React.useCallback(async function (verb, proposal) {
      if (busy || loading) return;
      const seq = ++reads.current;
      setBusy(true); setNotice(""); setReview(null);
      try {
        const id = encodeURIComponent(proposal.id);
        const value = await json(verb === "inspect" ? "/workshop/proposals/" + id
          : "/workshop/" + verb + "/preview/" + id + "?revision=" + encodeURIComponent(proposal.revision));
        if (reads.current === seq) setReview({ verb, proposal: verb === "inspect" ? value : value.review,
          nonce: value.nonce, warning: value.warning || "", seq });
      } catch (_error) {
        if (reads.current === seq) setNotice(tr("That proposal can no longer be reviewed. Refresh the list.",
          "Der Vorschlag ist nicht mehr verfügbar. Aktualisiere die Liste."));
      } finally {
        if (reads.current === seq) setBusy(false);
      }
    }, [busy, loading, reads]);
    const confirm = React.useCallback(async function () {
      if (!review || review.verb === "inspect" || busy || loading || review.seq !== reads.current) return;
      const seq = ++reads.current;
      setBusy(true); setNotice("");
      try {
        const result = await json("/workshop/" + review.verb, { method: "POST", headers: {
          "Content-Type": "application/json", "X-Plur1bus-Confirm": review.verb, "X-Plur1bus-Action-Nonce": review.nonce },
          body: JSON.stringify({ proposal_id: review.proposal.id, revision: review.proposal.revision }) });
        if (reads.current === seq) await load(result?.activationPartial
          ? tr("Skill published. Evidence confirmation is still incomplete. Choose Finish evidence confirmation to retry.",
            "Skill veröffentlicht. Die Bestätigung der Belege steht noch aus. Wähle „Belege bestätigen“, um es erneut zu versuchen.")
          : tr("Workshop action completed.", "Aktion im Workshop abgeschlossen."));
      } catch (_error) {
        if (reads.current === seq) {
          setNotice(tr("Action was rejected. Review again before retrying.", "Aktion abgelehnt. Prüfe den Vorschlag erneut."));
          setReview(null);
        }
      } finally {
        if (reads.current === seq) setBusy(false);
      }
    }, [review, load, busy, loading, reads]);
    const owner = data?.profile ? JSON.stringify([data.profile, data.agentId]) : data?.agentId;
    const storage = data && data.storage ? data.storage : {}, embedding = data && data.embedding ? data.embedding : {}, configured = Boolean(data && data.configured), reviewed = review && review.proposal;
    const primaryRows = data && data.scopeType === "agent-private" && Array.isArray(data.cards?.byPrimaryAgent)
      ? data.cards.byPrimaryAgent.filter(row => row && row.id === data.agentId) : [];
    return React.createElement("main", { className: "pb-page" },
      React.createElement("header", { className: "pb-header" }, React.createElement("div", null, React.createElement("h1", null, label("Memory status", "Speicherstatus")), React.createElement("p", null, label("This view reports the memory partition selected by the dashboard server.", "Diese Ansicht zeigt den vom Dashboard ausgewählten Speicherbereich."))), React.createElement(Button, { onClick: load, disabled: loading || busy }, loading ? label("Checking…", "Prüfung läuft…") : label("Refresh", "Aktualisieren"))),
      data ? React.createElement("nav", { className: "pb-jump", "aria-label": label("Memory pipeline", "Gedächtnis-Pipeline") },
        ...[["pb-features", label("Capture and recall", "Erfassen und erinnern")],
          ["pb-retrieval", label("Embedding and storage", "Embedding und Speicher")],
          ["pb-media", label("Media", "Medien")], ["pb-vault", "Obsidian"], ["pb-workshop", "Skill Workshop"]].map(([id, title]) =>
          React.createElement(Button, { key: id, onClick: event => jumpTo(event, id), type: "button" }, title))) : null,
      data ? React.createElement("div", { className: "pb-signal " + (configured ? "is-ready" : "is-degraded") },
        React.createElement("span", { "aria-hidden": "true" }), configured
          ? tr("Memory partition configured", "Speicherbereich eingerichtet")
          : tr("Memory partition needs attention", "Speicherbereich bitte prüfen")) : null,
      notice ? React.createElement(Panel, { className: "pb-error" }, React.createElement(Content, null, notice)) : null,
      !loading && data ? h("div", { className: "pb-grid", id: "pb-retrieval", tabIndex: -1 },
        h(Panel, null, h(Content, null, h("h2", null, tr("Active partition", "Aktiver Speicherbereich")),
          h("dl", null, field("Agent", data.agentId), field(tr("Scope", "Bereich"), data.scopeType),
            field(tr("Cards", "Karten"), Number.isSafeInteger(storage.cards) && storage.cards >= 0 ? storage.cards : null)))),
        h(Panel, null, h(Content, null, h("h2", null, "Embeddings"),
          h("dl", null, field(tr("Provider", "Anbieter"), embedding.provider), field(tr("Model", "Modell"), embedding.model),
            field(tr("Dimensions", "Dimensionen"), embedding.dimensions), field(tr("Access", "Zugang"), credentialLabel(embedding.credentials))))),
        h(Panel, null, h(Content, null, h("h2", null, "Reranking"),
          h("dl", null, field(tr("Provider", "Anbieter"), data.reranker?.provider === 'disabled' ? tr('Off', 'Aus') : data.reranker?.provider),
            field(tr("Model", "Modell"), data.reranker?.model), field(tr("Access", "Zugang"), credentialLabel(data.reranker?.credentials))),
          h("p", null, tr("Change providers and dimensions in Hermes Desktop under Models & Storage.",
            "Anbieter und Dimensionen kannst du in Hermes Desktop unter Modelle & Speicher ändern."))))) : null,
      data ? React.createElement(HealthPanel, { health: data.health }) : null,
      data ? React.createElement(Panel, null, React.createElement(Content, null,
        React.createElement("h2", null, label("Cards by primary agent · active profile", "Karten pro Hauptagent · aktives Profil")),
        React.createElement("p", null, label("Private cards in this profile. Other profiles and subagents are not scanned.", "Private Karten im aktiven Profil. Andere Profile und Unteragenten bleiben außen vor.")),
        ...primaryRows.map(row => React.createElement("dl", { key: row.id }, field(label("Profile", "Profil"), row.profile),
          field("Agent", row.id), field(tr("Cards", "Karten"), Number.isSafeInteger(row.cards) && row.cards >= 0 ? row.cards : null))),
        !primaryRows.length ? React.createElement("p", null, label("No private primary-agent count available.", "Die Kartenanzahl des Hauptagenten ist nicht verfügbar.")) : null)) : null,
      React.createElement(Panel, { className: "pb-workshop", id: "pb-workshop", tabIndex: -1 }, React.createElement(Content, null,
        React.createElement("h2", null, label("Skill Workshop · Mined Skills", "Skill Workshop · Erkannte Skills")),
        React.createElement("p", null, label("Review scoped proposals and applied skills. Withdrawal archives unchanged generated content and preserves manual edits.", "Prüfe vorgeschlagene und angewendete Skills in diesem Bereich. Beim Zurückziehen werden unveränderte Inhalte archiviert. Eigene Änderungen bleiben erhalten.")),
        proposals.length ? React.createElement("ul", { className: "pb-proposals" }, proposals.map(function (proposal) {
          const actions = [["inspect", label("View skill", "Skill ansehen")]];
          if (proposal.status === "pending_review") actions.push(["approve", label("Review approval", "Freigabe prüfen")]);
          if (canPublishSkill(proposal) && (proposal.status === "approved" || proposal.activationPartial)) actions.push(["publish", proposal.activationPartial ? label("Finish evidence confirmation", "Belege bestätigen") : label("Review publish", "Veröffentlichung prüfen")]);
          if (!proposal.activationPartial && ["pending_review", "approved"].includes(proposal.status)) actions.push(["reject", label("Decline", "Ablehnen")]);
          if (proposal.status === "published") actions.push(["withdraw", label("Withdraw", "Zurückziehen")]);
          return React.createElement("li", { key: proposal.id },
            React.createElement("div", null, React.createElement("strong", null, proposal.title || proposal.skillName || label("Untitled proposal", "Vorschlag ohne Titel")),
              React.createElement("small", null, workshopScope(proposal) + " · " + String(proposal.status || "") + " · " + String(proposal.category || "workflow") + label(" · confidence ", " · Konfidenz ") + String(proposal.confidence ?? "—") + label(" · evidence ", " · Belege ") + String(proposal.evidenceCount || 0)),
              proposal.hostState && proposal.hostState !== "unknown" ? React.createElement("small", null,
                label("Local skill", "Lokaler Skill") + " · " + proposal.hostState) : null,
              proposal.autoApplyHold ? React.createElement("small", null, label("Manual review required", "Manuelle Prüfung erforderlich")) : null,
              React.createElement("small", null, String(proposal.createdAt || "").slice(0, 10)),
              React.createElement("p", null, String(proposal.benefit || "").slice(0, 500))),
            ...actions.map(function (action) { return React.createElement(Button, { key: action[0], onClick: () => preview(action[0], proposal), disabled: busy || loading }, action[1]); }));
        })) : React.createElement("p", { className: "pb-empty" }, label("No proposals in this active scope.", "Keine Vorschläge im aktiven Bereich.")))),

      reviewed ? React.createElement(Panel, { className: "pb-review" }, React.createElement(Content, null, React.createElement("h2", null, ({ publish: label("Review profile-wide publication", "Veröffentlichung für das gesamte Profil prüfen"), approve: label("Review approval", "Freigabe prüfen"), reject: label("Reject proposal", "Vorschlag ablehnen"), withdraw: label("Withdraw generated skill", "Erstellten Skill zurückziehen"), inspect: label("Mined skill", "Erkannter Skill") })[review.verb]), review.warning ? React.createElement("p", { className: "pb-warning" }, review.warning) : null, React.createElement("dl", null, field("Skill", reviewed.skillName), field("Status", reviewed.status), field(label("Evidence records", "Belege"), Array.isArray(reviewed.evidence) ? reviewed.evidence.length : 0)), React.createElement("h3", null, reviewed.title || label("Untitled proposal", "Vorschlag ohne Titel")), React.createElement("p", null, reviewed.description || label("No description", "Keine Beschreibung")), React.createElement("p", null, reviewed.benefit || ""), React.createElement("pre", { className: "pb-instructions" }, reviewed.instructions || label("No instructions", "Keine Anleitung")), React.createElement("div", { className: "pb-actions" }, React.createElement(Button, { onClick: function () { setReview(null); }, disabled: busy }, label("Cancel", "Abbrechen")), review.verb !== "inspect" ? React.createElement(Button, { onClick: confirm, disabled: busy }, busy ? label("Submitting…", "Wird übermittelt…") : ({ publish: label("Confirm publish", "Veröffentlichung bestätigen"), approve: label("Confirm approval", "Freigabe bestätigen"), reject: label("Confirm rejection", "Ablehnung bestätigen"), withdraw: label("Confirm withdrawal", "Rücknahme bestätigen") })[review.verb]) : null))) : null,
      data ? React.createElement(ObsidianPanel, { counts: data.obsidian, key: "vault:" + owner }) : null,
      data ? React.createElement(Panel, null, React.createElement(Content, null,
        React.createElement("h2", null, label("Decision model", "Entscheidungsmodell")),
        React.createElement("p", null, decisionLabel(data.decision)),
        React.createElement(MediaPanel, { key: owner, onCalibrated: () => setSettingsEpoch(n => n + 1),
          openSettings: event => { requestMediaSettings(n => n + 1); jumpTo(event, "pb-features"); },
          call: (verb, payload) => json("/media", { method: "POST", headers: {
            "Content-Type": "application/json", "X-Plur1bus-Confirm": "media-" + verb }, body: JSON.stringify({ verb, payload }) }) }))) : null,
      data ? React.createElement(SettingsPanel, { key: "settings:" + owner, mediaRequest, settingsEpoch }) : null,
      loading ? React.createElement("p", { className: "pb-loading" }, label("Reading active memory status…", "Speicherstatus wird abgerufen…")) : null,
      React.createElement("footer", { "aria-label": label("PLUR1BUS version", "PLUR1BUS-Version") }, data?.version ? "PLUR1BUS " + data.version + " · Hermes" : label("PLUR1BUS · Version unavailable", "PLUR1BUS · Version nicht verfügbar")));
  }
  registry.register("plur1bus", StatusPage);
})();
