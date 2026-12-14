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

function MediaPanel({ call, openSettings }) {
  const [report, setReport] = React.useState(null);
  const [rows, setRows] = React.useState([]);
  const [query, setQuery] = React.useState('');
  const [file, setFile] = React.useState(null);
  const [pending, setPending] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [message, setMessage] = React.useState('');
  const mounted = React.useRef(false);
  const names = { delete: tr('Archive file', 'Datei archivieren'), purge: tr('Clean up expired items', 'Abgelaufene Einträge bereinigen'),
    reembed: tr('Rebuild vectors', 'Vektoren neu berechnen'), rollback: tr('Restore previous vectors', 'Vorige Vektoren wiederherstellen'),
    discard: tr('Delete previous vectors permanently', 'Vorige Vektoren endgültig löschen') };
  async function run(verb, payload = {}) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    setPending(null);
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
      if (verb === 'search' || verb === 'list') {
        setRows(result.rows);
        return;
      }
      const status = verb === 'status' ? result : await call('status', {});
      if (!mounted.current) return;
      setReport(status);
      setRows([]);
      if (status.enabled && status.rows) {
        const recent = await call('list', { limit: 10 });
        if (mounted.current) setRows(recent.rows);
      }
      if (verb !== 'status') setMessage(result.shadow ? tr('File checked. Nothing stored.', 'Datei geprüft. Nichts gespeichert.')
        : result.duplicate ? tr('Already in this library.', 'Bereits in diesem Medienraum.') : tr('Done.', 'Erledigt.'));
    } catch {
      if (mounted.current) setMessage(tr('Could not complete the action. Check profile permissions, limits and the local LiteRT-LM service.',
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
  const action = (verb, row) => h('button', { type: 'button', disabled: busy, key: verb,
    onClick: () => setPending({ verb, row }) }, names[verb]);
  return h('section', { className: 'pb-media', id: 'pb-media', tabIndex: -1, 'aria-busy': busy },
    h('h2', null, tr('Media library', 'Medienraum')),
    h('p', { className: 'pb-setting-help' }, tr('Search local images and audio with text. EmbeddingGemma 2 runs on the shared LiteRT-LM service. Files stay in this profile.',
      'Lokale Bilder und Audio per Text finden. EmbeddingGemma 2 läuft im gemeinsamen LiteRT-LM-Dienst. Dateien bleiben in diesem Profil.')),
    h('div', { className: 'pb-actions' },
      h('button', { type: 'button', onClick: openSettings }, tr('Media settings', 'Medieneinstellungen')),
      h('button', { type: 'button', disabled: busy, onClick: () => run('status') }, tr('Refresh', 'Aktualisieren'))),
    h('p', { role: 'status' }, busy ? tr('Working…', 'Wird verarbeitet…') : message),
    report && !report.enabled ? h('p', null, tr('Off for this profile. Choose formats and save limits in Settings.', 'Für dieses Profil aus. Formate und Grenzen in den Einstellungen festlegen.')) : null,
    report?.enabled ? h('div', null,
      h('dl', { className: 'pb-media-grid' }, field(tr('Images', 'Bilder'), report.images), field('Audio', report.audio),
        field(tr('Storage', 'Speicher'), (report.bytes / 1048576).toFixed(2) + ' MiB'),
        field(tr('Archived', 'Archiviert'), report.archived), field(tr('Expired', 'Abgelaufen'), report.expired)),
      report.needsReembed ? h('p', { role: 'alert' }, tr('The model changed. Rebuild vectors before searching.', 'Modell geändert. Vor der Suche Vektoren neu berechnen.')) : null,
      report.mode !== 'off' ? h('div', { className: 'pb-actions' },
        h('input', { type: 'file', disabled: busy, accept: '.jpg,.jpeg,.png,.wav', 'aria-label': tr('Select JPEG, PNG or WAV', 'JPEG, PNG oder WAV wählen'),
          onChange: e => setFile(e.target.files?.[0] || null) }),
        h('button', { type: 'button', disabled: !file || busy, onClick: () => run('upload') },
          report.mode === 'shadow' ? tr('Check without saving', 'Ohne Speichern prüfen') : tr('Import into this profile', 'In dieses Profil importieren'))) : null,
      h('form', { className: 'pb-actions', onSubmit: e => { e.preventDefault(); void run(query.trim() ? 'search' : 'list', query.trim() ? { query: query.trim() } : {}); } },
        h('input', { type: 'search', value: query, maxLength: 500, 'aria-label': tr('Find media', 'Medien suchen'),
          placeholder: tr('Describe an image or sound', 'Bild oder Ton beschreiben'), onChange: e => setQuery(e.target.value) }),
        h('button', { type: 'submit', disabled: busy }, query.trim() ? tr('Search', 'Suchen') : tr('Recent items', 'Letzte Einträge'))),
      h('ul', null, ...rows.map(row => h('li', { key: row.id },
        h('strong', null, row.label || row.modality), h('small', null, (row.modality === 'image' ? tr('Image', 'Bild') : 'Audio') + ' · ' + Math.ceil(row.bytes / 1024) + ' KiB' +
          (Number.isFinite(row.score) ? ' · ' + row.score.toFixed(3) : '')), action('delete', row)))),
      !rows.length && !busy ? h('p', null, tr('No results.', 'Keine Treffer.')) : null,
      h('details', null, h('summary', null, tr('Storage and recovery', 'Speicher und Wiederherstellung')),
        h('div', { className: 'pb-actions' }, action('purge'), action('reembed'), report.canRollback ? action('rollback') : null, report.hasPrevious ? action('discard') : null)),
      pending ? h('div', { className: 'pb-review', role: 'alert' },
        h('p', null, names[pending.verb] + ' · ' + (pending.row?.label || pending.row?.id || tr('Current profile', 'Aktuelles Profil'))),
        h('button', { type: 'button', onClick: () => setPending(null) }, tr('Cancel', 'Abbrechen')),
        h('button', { type: 'button', onClick: () => run(pending.verb, { confirm: true, ...(pending.row ? { id: pending.row.id } : {}) }) },
          tr('Confirm', 'Bestätigen'))) : null) : null);
}

  function SettingsPanel() {
    const [data, setData] = React.useState(null), [review, setReview] = React.useState(null), [search, setSearch] = React.useState("");
    const [notice, setNotice] = React.useState(""), [busy, setBusy] = React.useState(false);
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
    async function preview(identifier, value) {
      if (!data || data.readOnly || busy) return;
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
        const field = latest.settings?.find(item => item.id === review.identifier);
        if (!result?.saved || (typeof review.value === "boolean" && field?.value !== review.value)) {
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
      return h("select", { ...attributes, value: String(setting.choices.indexOf(setting.value)),
        onChange: event => preview(setting.id, setting.choices[Number(event.target.value)]) },
      setting.choices.map((value, index) => h("option", { key: index, value: String(index) },
        value === "" ? tr("Inherit default", "Standard übernehmen") : value === true ? tr("Enabled", "An") : value === false ? tr("Disabled", "Aus") : setting.choiceLabels?.[value] || String(value))));
    }
    function confirmChange(setting) {
      if (review?.identifier !== setting.id || data.readOnly) return null;
      const choice = review.value === true ? tr("Enable", "Aktivieren") : review.value === false ? tr("Disable", "Deaktivieren")
        : setting.choiceLabels?.[review.value] || (review.value === "" ? tr("Inherit default", "Standard übernehmen") : String(review.value));
      return h("div", { className: "pb-review", role: "region", "aria-label": tr("Review change", "Änderung prüfen") },
        h("strong", null, setting.label || setting.id, " · ", choice),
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
      notice ? h("p", { role: "status" }, notice) : null,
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
                  setting.description || tr("Setting for the active profile.", "Einstellung für das aktive Profil."))),
              control(setting, hintId), confirmChange(setting))));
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
        React.createElement(MediaPanel, { key: data.agentId,
          openSettings: event => jumpTo(event, "pb-features"),
          call: (verb, payload) => json("/media", { method: "POST", headers: {
            "Content-Type": "application/json", "X-Plur1bus-Confirm": "media-" + verb }, body: JSON.stringify({ verb, payload }) }) }))) : null,
      data ? React.createElement(SettingsPanel) : null,
      loading ? React.createElement("p", { className: "pb-loading" }, "Reading active memory status…") : null,
      React.createElement("footer", { "aria-label": "PLUR1BUS version" }, data?.version ? "PLUR1BUS " + data.version + " · Hermes" : "PLUR1BUS · Version unavailable"));
  }
  registry.register("plur1bus", StatusPage);
})();
