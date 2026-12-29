import React from 'react';
import * as sdk from '@hermes/plugin-sdk';
// Optional newer exports must not prevent the diagnostic/fallback from loading.
const { host, useValue, STATUSBAR_AREAS, PALETTE_AREA, ROUTES_AREA, SIDEBAR_NAV_AREA } = sdk;

let translateLocale;
const locale = () => translateLocale?.('language') === 'de' ? 'de' : 'en';
const useLocale = sdk.usePluginI18n || (() => undefined);
const tr = (english, german, ...values) => (locale() === 'de' ? german : english)
  .replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)]));

/** Project only the active private agent; unknown counts remain unknown.
 * @param {object} status Profile-bound backend status.
 * @returns {object[]} Safe rows for the active-profile card.
 */
export function primaryAgentRows(status) {
  if (status?.scopeType !== 'agent-private') return [];
  const rows = status.cards?.byPrimaryAgent;
  if (!Array.isArray(rows)) return [];
  return rows.filter(row => row && row.id === status.agentId).map(row => ({
    id: row.id, profile: typeof row.profile === 'string' ? row.profile : '',
    cards: Number.isSafeInteger(row.cards) && row.cards >= 0 ? row.cards : null,
  }));
}

/** Read-only startup check; source patch presence is never inferred from an API name.
 * @param {object} runtime Hermes SDK host.
 * @param {Function} rest Plugin-scoped SDK REST.
 * @param {Function} current Current profile/connection identity.
 * @returns {Promise<object>} Safe capability report, without memory reads or writes.
 */
export async function checkDesktopCompatibility(runtime, rest, current) {
  const identity = current();
  const [connection, profile] = JSON.parse(identity);
  const missing = [];
  if (typeof runtime.profileRoutes !== 'function') missing.push(tr('profile routing API', 'Profilrouting-API'));
  if (typeof rest !== 'function' && typeof runtime.requestProfile !== 'function') missing.push('Plugin REST API');
  const base = { identity, sidebar: 'unknown', profileBinding: false, enabled: null };
  if (missing.length) return { ...base, status: 'unsupported',
    message: tr("Hermes Desktop needs an update: {0} is missing.", "Hermes Desktop benötigt ein Update: {0} fehlt. Es wurde nichts verändert.", missing.join(', ')) };
  try {
    const request = createProfileTransport(rest, runtime, { connection, profile }, current, identity);
    const caps = await request('/desktop/capabilities');
    if (current() !== identity) return { ...base, status: 'stale' };
    return { ...base, profileBinding: true, enabled: typeof caps.memoryProviderEnabled === 'boolean' ? caps.memoryProviderEnabled : null,
      status: 'verified', message: tr("Profile connection verified. Requests are scoped to the selected profile.", "Profilverbindung geprüft. Datenzugriff bleibt an das aktuell ausgewählte Profil gebunden.") };
  } catch (error) {
    return { ...base, status: current() !== identity ? 'stale' : 'blocked',
      enabled: null,
      message: error?.plur1busReason || tr("The profile connection could not be verified. Data access is blocked.", "Profilverbindung nicht bestätigt. Datenzugriff bleibt gesperrt.") };
  }
}

/** Explain whether activation makes profile navigation visible.
 * @param {object|null} report Read-only compatibility result.
 * @returns {string} Actionable message for the selected profile.
 */
export function compatibilityActivationMessage(report) {
  if (!report || report.status !== 'verified') return tr("Activation status is unknown. Verify the profile connection first.", "Aktivierungsstatus unbekannt. Profilverbindung zuerst prüfen.");
  if (report.enabled === false) return tr("Set PLUR1BUS as the active memory provider in this Hermes profile, then restart its backend to show the sidebar and status bar entries.", "PLUR1BUS ist für dieses Profil nicht als aktiver Memory-Provider eingerichtet. Deshalb sind Sidebar- und Statusleisten-Eintrag ausgeblendet. Im Hermes-Profil memory.provider=plur1bus und memory.memory_enabled=true setzen, das Backend neu starten und erneut prüfen.");
  if (report.enabled === true) return tr("PLUR1BUS is active in this profile. Its navigation entry should be visible.", "PLUR1BUS ist in diesem Profil aktiv. Der Navigationseintrag sollte sichtbar sein.");
  return tr("The profile connection is verified. The backend has not confirmed PLUR1BUS activation.", "Profilverbindung ist geprüft, der PLUR1BUS-Aktivierungsstatus ist vom Backend aber nicht bestätigt.");
}

function HostCompatibility({ rest }) {
  useLocale('plur1bus');
  const [report, setReport] = React.useState(null);
  const profile = useValue(host.state.profile), connection = useValue(host.state.connectionId);
  React.useEffect(() => {
    let disposed = false;
    setReport(null);
    const identity = scopeKey();
    async function check() {
      const result = await checkDesktopCompatibility(host, rest, scopeKey);
      if (!disposed && scopeKey() === identity && result.status !== 'stale') setReport(result);
    }
    void check();
    return () => { disposed = true; };
  }, [profile, connection]);
  return h('section', null, h('h2', null, tr("Hermes compatibility", "Hermes-Kompatibilität")),
    h('p', { role: 'status' }, report?.message || tr("Checking Hermes capabilities and profile routing…", "Host-Funktionen und Profilzuordnung werden schreibgeschützt geprüft…")),
    h('p', { role: 'status', className: report?.enabled === false ? 'pb-error' : undefined }, compatibilityActivationMessage(report)),
    h('p', null, tr("You can also open PLUR1BUS from the status bar or command palette. Data and actions require a verified profile connection.", "Fehlt der linke Knopf: PLUR1BUS über die untere Statusleiste oder Befehlspalette öffnen. Bei nicht bestätigter Profilverbindung bleiben Daten und Aktionen gesperrt.")));
}

/** Explain scoped native LLM failure counters without implying missing data is healthy.
 * @param {object} status Profile-bound status response.
 * @returns {React.ReactNode} A readable health summary for the selected profile.
 */
function HealthWatch({ status }) {
  const health = status?.health;
  const llm = health?.llm;
  const rows = llm?.failures;
  const hintLabels = {
    'authority-expired': tr("The profile authorization expired during the request", "Profilberechtigung war während des Aufrufs nicht mehr aktiv"),
    timeout: tr("Request timed out", "Zeitüberschreitung"), unavailable: tr("Model or provider unavailable", "Modell oder Anbieter nicht erreichbar"),
    rate_limited: tr("Provider rate limited the request", "Anbieter hat die Anfrage begrenzt"), unknown: tr("Unknown cause", "Ursache nicht klassifiziert"),
  };
  const stateLabel = { ready: tr("Individual failures recorded", "Einzelne Fehler erfasst"), degraded: tr("Repeated failures detected", "Wiederholte Fehler erkannt"), unavailable: tr("Status unavailable", "Status nicht verfügbar") };
  return h('section', { className: 'pb-health-watch' }, h('h2', null, tr('Model requests', 'LLM-Aufrufe')),
    rows == null ? h('p', { role: 'status' }, tr("Status unknown. This backend has not reported health data.", "Status unbekannt. Dieses Backend liefert noch keine Health-Watch-Daten.")) :
      !Array.isArray(rows) ? h('p', { role: 'status' }, tr("Status unknown. Failure data is invalid.", "Status unbekannt. Fehlerdaten sind ungültig.")) : rows.length === 0
        ? h('p', { role: 'status' }, tr("{0} · no failures in the last {1} hours.", "{0} · keine Fehler in den letzten {1} Stunden.", stateLabel[llm.state] || stateLabel.unavailable, health?.windowHours || 24))
        : h(React.Fragment, null,
          h('p', { role: 'status', className: llm.state === 'degraded' ? 'pb-error' : undefined },
            tr("{0} · internal model requests for this profile over the last {1} hours.", "{0} · interne Modellaufrufe dieses Profils in den letzten {1} Stunden.", stateLabel[llm.state] || stateLabel.ready, health?.windowHours || 24)),
          h('ul', { className: 'pb-health-list' }, ...rows.map((row, index) => {
            const when = Number.isFinite(row?.lastAt) && row.lastAt > 0
              ? new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(row.lastAt * 1000))
              : tr("Time unavailable", "Zeitpunkt nicht verfügbar");
            return h('li', { key: `${row?.feature || 'llm'}-${row?.hint || 'unknown'}-${index}` },
              h('strong', null, tr('{0} failed requests', '{0} fehlgeschlagene Aufrufe',
                Number.isSafeInteger(row?.count) && row.count >= 0 ? row.count : '–')),
              h('p', null, hintLabels[row?.hint] || tr("Model request failed", "Modellaufruf fehlgeschlagen")),
              h('small', null, tr('{0} · {1} · last seen {2}', '{0} · {1} · zuletzt {2}', row?.feature || tr('Model task', 'LLM-Funktion'),
                row?.errorClass || tr('Unknown error type', 'Fehlerklasse unbekannt'), when)));
          }))));
}

/** Read only the active backend; discard late responses.
 * @param {Function} rest Host REST transport.
 * @param {Function} scope Current connection/profile identity.
 * @param {Function} publish State publisher for the mounted view.
 * @returns {object} Disposable status reader.
 */
export function createScopedReader(rest, scope, publish) {
  let previous = null, previousOwner;
  let sequence = 0;
  let disposed = false;
  return {
    async load() {
      if (disposed) return;
      const current = ++sequence, owner = scope();
      if (owner !== previousOwner) { previous = null; previousOwner = owner; }
      publish({ loading: true, status: previous, proposals: [], error: '', workshopError: '' });
      const results = await Promise.allSettled([
        Promise.resolve().then(() => rest('/status', { timeoutMs: 10000 })),
        Promise.resolve().then(() => rest('/workshop/proposals', { timeoutMs: 10000 })),
      ]);
      if (disposed || current !== sequence || owner !== scope()) return;
      const [status, workshop] = results;
      previous = status.status === 'fulfilled' ? status.value : null;
      const sameOwner = workshop.status === 'fulfilled' && matchingWorkshop(previous, workshop.value);
      publish({
        loading: false,
        status: previous,
        proposals: sameOwner
          ? workshop.value.proposals : [],
        error: status.status === 'rejected' ? (status.reason?.plur1busReason
          || tr("Status unavailable. Check that PLUR1BUS is enabled for the active Hermes profile.", "Status nicht erreichbar. Prüfe, ob PLUR1BUS im aktiven Hermes-Profil aktiviert ist.")) : '',
        workshopError: !sameOwner ? tr("Workshop overview unavailable.", "Workshop-Übersicht derzeit nicht verfügbar.") : '',
      });
    },
    dispose() { disposed = true; sequence++; },
  };
}

const h = React.createElement;
const scopeKey = () => JSON.stringify([host.state.connectionId.get(), host.state.profile.get()]);
const retrievalClients = new Map();

function localRetrievalClient(identity) {
  if (!retrievalClients.has(identity)) {
    if (retrievalClients.size >= 32) retrievalClients.delete(retrievalClients.keys().next().value);
    retrievalClients.set(identity, globalThis.crypto.randomUUID().replace(/-/g, ''));
  }
  return retrievalClients.get(identity);
}
/**
 * Check the mounted route on each operation and use only plugin-owned SDK endpoints.
 * @param {Function} rest Plugin-scoped Hermes SDK REST.
 * @param {object} runtime Hermes SDK profile router.
 * @param {object} owner Mounted connection and profile.
 * @param {Function} current Current UI identity.
 * @param {string} identity Mounted UI identity.
 * @returns {Function} Profile-bound plugin transport.
 */
export function createProfileTransport(rest, runtime, owner, current, identity) {
  const unavailable = message => Object.assign(new Error(message), { plur1busReason: message });
  const check = () => {
    if (current() !== identity) throw new Error('PLUR1BUS profile changed');
  };
  let localModelRoute = false;
  return async (path, options = {}) => {
    check();
    const inventory = await runtime.profileRoutes();
    check();
    const matches = inventory.filter(route => route.profile === owner.profile
      && (!owner.connection || route.connectionId === owner.connection));
    if (matches.length !== 1 || !matches[0].connectionId || !matches[0].targetProfile) {
      throw unavailable(tr('No unambiguous Hermes connection is available for this profile.', 'Für dieses Profil ist keine eindeutige Hermes-Verbindung verfügbar.'));
    }
    const route = matches[0];
    const localSettingsRpc = route.mode === 'local' && typeof runtime.requestProfile === 'function';
    const settingsRpc = async change => {
      check();
      const result = await runtime.requestProfile(route, 'plugin.plur1bus.settings',
        { ...change, expectedProfile: route.targetProfile }, 10000);
      check();
      return result;
    };
    const verified = result => result?.profileBinding === 1 && result.profile === route.targetProfile;
    if (path === '/desktop/media' && options.method === 'POST' && localSettingsRpc) {
      const { verb, payload } = options.body;
      check();
      const result = await runtime.requestProfile(route, 'plugin.plur1bus.media.local',
        { expectedProfile: route.targetProfile, verb, payload }, 30000);
      check();
      return result;
    }
    const settingsEndpoint = path.split('?')[0] === '/desktop/settings';
    const retrievalPath = path.split('?')[0];
    const retrievalEndpoint = retrievalPath === '/desktop/retrieval' || retrievalPath.startsWith('/desktop/retrieval/');
    const retrievalRpc = async (action, params = {}) => {
      check();
      const result = await runtime.requestProfile(route, 'plugin.plur1bus.retrieval.local', {
        ...params, action, client: localRetrievalClient(identity), expectedProfile: route.targetProfile,
      }, 10000);
      check();
      return result;
    };
    if (localSettingsRpc && localModelRoute && retrievalEndpoint && retrievalPath !== '/desktop/retrieval') {
      const body = options.body || {};
      if (retrievalPath === '/desktop/retrieval/preview' && options.method === 'POST') {
        return body.kind === 'activate' ? retrievalRpc('activate', { job: body.job })
          : retrievalRpc('preview', { kind: body.kind, modelVariant: body.target?.provider === 'litert-lm' ? 'litert-lm' : body.target?.dtype, dimensions: body.target?.dimensions });
      }
      if (retrievalPath === '/desktop/retrieval/commit' && options.method === 'POST') {
        return retrievalRpc('commit', { nonce: body.nonce, confirmation: body.confirmation });
      }
      if (!options.method && retrievalPath === '/desktop/retrieval/jobs') return retrievalRpc('jobs');
      const job = retrievalPath.match(/^\/desktop\/retrieval\/jobs\/([A-Za-z0-9_-]+)$/);
      if (!options.method && job) return retrievalRpc('job', { job: job[1] });
      throw new Error('Unsupported PLUR1BUS local retrieval path');
    }
    if (localSettingsRpc && settingsEndpoint && options.method === 'PUT') {
      const { identifier, value, revision } = options.body || {};
      return settingsRpc({ identifier, value, revision });
    }
    if (localSettingsRpc && settingsEndpoint && !options.method) {
      const language = new URLSearchParams(path.split('?')[1]).get('language') === 'de' ? 'de' : 'en';
      try {
        const result = await settingsRpc({ language });
        if (verified(result) && result.writable === true && result.memoryProviderEnabled === true
            && Array.isArray(result.settings) && /^[a-f0-9]{64}$/.test(result.revision)) {
          return { ...result, readOnly: false, settingsRpcWrite: true };
        }
      } catch {
        check();
      }
    }
    const send = async (suffix, opts = {}, assertProfile = true) => {
      check();
      if (!suffix.startsWith('/') || suffix.startsWith('//') || suffix.includes('#')
          || suffix.split('?')[0].split('/').some(part => ['.', '..'].includes(decodeURIComponent(part)))) {
        throw new Error('Invalid PLUR1BUS API path');
      }
      const url = new URL(suffix, 'http://plur1bus.invalid');
      if (assertProfile) url.searchParams.set('expectedProfile', route.targetProfile);
      let result;
      try {
        result = await rest(url.pathname + url.search, { ...opts, timeoutMs: 10000 });
      } catch (error) {
        // Host errors can contain sensitive endpoint details.
        const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status);
        if (status === 404 || /404|not found/i.test(String(error?.message || ''))) {
          throw unavailable(tr('PLUR1BUS is unavailable on this profile connection.', 'Die PLUR1BUS-API ist auf dieser Backend-Route nicht verfügbar.'));
        }
        throw unavailable(tr('The profile request failed. Check the Hermes connection and backend.', 'Die Profilanfrage ist fehlgeschlagen. Prüfe die Hermes-Verbindung und das Backend.'));
      }
      check();
      return result;
    };
    let capabilities;
    try {
      capabilities = await send('/desktop/capabilities', {}, false);
    } catch (error) {
      if (!localSettingsRpc || path !== '/desktop/capabilities') throw error;
      try {
        capabilities = await settingsRpc({});
        if (!verified(capabilities)) throw error;
      } catch {
        check();
        throw error;
      }
    }
    if (!verified(capabilities)) {
      throw unavailable(tr('The backend did not confirm the selected profile. Update PLUR1BUS and restart that backend.', 'Das Backend hat das gewählte Profil nicht bestätigt. Aktualisiere PLUR1BUS und starte das Backend neu.'));
    }
    if (path === '/desktop/capabilities') return capabilities;
    if (capabilities.memoryProviderEnabled !== true) {
      throw unavailable(tr('PLUR1BUS is not the active memory provider in this profile.', 'PLUR1BUS ist in diesem Profil nicht der aktive Memory-Provider.'));
    }
    if (localSettingsRpc && retrievalPath === '/desktop/retrieval' && capabilities.hostedReadOnly && !options.method) {
      try {
        const result = await retrievalRpc('options');
        if (verified(result) && result.localModelOnly === true && result.embeddingGemma2?.q8) {
          localModelRoute = true;
          return result;
        }
      } catch {
        check();
      }
      localModelRoute = false;
    }
    if (localSettingsRpc && settingsEndpoint && capabilities.hostedReadOnly === true && !options.method) {
      const settings = await send(path);
      try {
        const access = await settingsRpc({});
        if (access?.writable === true && access.profile === route.targetProfile) {
          return { ...settings, readOnly: false, settingsRpcWrite: true };
        }
      } catch {
        check();
      }
      return settings;
    }
    return send(path, options);
  };
}
const field = (label, value) => h('div', { key: label }, h('dt', null, label),
  h('dd', null, value == null || value === '' ? tr("Unavailable", "Nicht verfügbar") : String(value)));

/** Bind each operation to the mounted connection/profile; never deliver late results.
 * @param {Function} rest Host-authenticated, profile-aware REST transport.
 * @param {Function} scope Returns the current connection/profile identity.
 * @returns {object} Disposable request gate.
 */
export function createScopedRequest(rest, scope) {
  const owner = scope();
  let disposed = false;
  return {
    async run(path, options = {}) {
      if (disposed || scope() !== owner) return { stale: true };
      try {
        const value = await rest(path, { ...options, timeoutMs: 10000 });
        return disposed || scope() !== owner ? { stale: true } : { value };
      } catch {
        return disposed || scope() !== owner ? { stale: true } : { error: true };
      }
    },
    dispose() { disposed = true; },
  };
}

function useRequests(rest) {
  const request = React.useRef(null);
  React.useEffect(() => {
    const gate = createScopedRequest(rest, scopeKey);
    request.current = gate;
    return () => { gate.dispose(); request.current = null; };
  }, [rest]);
  return request;
}

function MemoryBrowser({ rest }) {
  const stateNames = { active: tr('Active', 'Aktiv'), archived: tr('Archived', 'Archiviert'),
    superseded: tr('Superseded', 'Ersetzt'), deleted: tr('Deleted', 'Gelöscht') };
  const request = useRequests(rest);
  const [query, setQuery] = React.useState('');
  const [status, setStatus] = React.useState('active');
  const [page, setPage] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const sequence = React.useRef(0);
  async function load(offset = 0) {
    const current = ++sequence.current;
    setBusy(true); setError(''); setPage(null);
    const params = new URLSearchParams({ query, status, offset: String(offset), limit: '20' });
    const result = await request.current?.run(`/memories?${params}`);
    if (!result || result.stale || current !== sequence.current) return;
    setBusy(false);
    if (result.error) setError(tr("Memory browser unavailable. Update the backend or try again.", "Memory-Browser nicht erreichbar. Backend aktualisieren oder erneut versuchen."));
    else setPage({ ...result.value, query, status });
  }
  return h('section', null, h('h2', null, 'Memory-Browser'),
    h('p', null, tr("Search the selected partition by literal text. This view is read-only.", "Liest nur die ausgewählte Partition. Wörtliche Textsuche, keine semantische Recall-Abfrage und keine Änderungen an Erinnerungen.")),
    h('form', { className: 'pb-actions', onSubmit: event => { event.preventDefault(); void load(); } },
      h('label', null, tr("Search text", "Text suchen"), h('input', { value: query, maxLength: 200, disabled: busy,
        onChange: event => setQuery(event.target.value), placeholder: tr("Leave blank to show all memories", "Leer lassen für alle Erinnerungen") })),
      h('label', null, 'Status', h('select', { value: status, disabled: busy, onChange: event => setStatus(event.target.value) },
        Object.entries(stateNames).map(([value, name]) => h('option', { key: value, value }, name)))),
      h('button', { disabled: busy, type: 'submit' }, busy ? tr("Reading…", "Wird gelesen…") : tr("Load memories", "Erinnerungen laden"))),
    error ? h('p', { role: 'alert' }, error) : null,
    page ? h(React.Fragment, null,
      h('p', { role: 'status' }, `${page.items?.length || 0} ${tr('results · starting at', 'Ergebnisse · ab')} ${page.offset + 1} · ${stateNames[page.status] || page.status}`),
      h('ul', null, (page.items || []).map((item, index) => h('li', { key: `${item.id}-${index}` },
        h('details', null, h('summary', null, String(item.content || tr('(no text)', '(ohne Text)')).slice(0, 140)),
          h('pre', null, String(item.content || '')),
          item.contentTruncated ? h('p', null, tr("Preview limited to 32,768 characters.", "Vorschau auf 32.768 Zeichen gekürzt; gespeicherter Text unverändert.")) : null,
          h('dl', { className: 'pb-grid' },
            ...['id', 'type', 'status', 'epistemicStatus', 'sourceRole', 'importance', 'createdAt', 'validFrom', 'validUntil', 'expiresAt']
              .filter(key => item[key] != null).map(key => field(key, item[key]))))))),
      h('div', { className: 'pb-actions' },
        h('button', { disabled: busy || !page.offset || query !== page.query || status !== page.status,
          onClick: () => { void load(Math.max(0, page.offset - 20)); } }, tr("Back", "Zurück")),
        h('button', { disabled: busy || !page.hasMore || page.offset >= 100000 || query !== page.query || status !== page.status,
          onClick: () => { void load(page.offset + 20); } }, tr("Next", "Weiter")))) : null);
}

function Obsidian({ rest, refresh, counts }) {
  const request = useRequests(rest);
  const [review, setReview] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState('');
  const [capable, setCapable] = React.useState(false);
  React.useEffect(() => {
    async function check() {
      const result = await request.current?.run('/desktop/capabilities');
      if (result && !result.stale) setCapable(result.value?.obsidianActions === true);
    }
    void check();
  }, [rest]);
  async function preview() {
    setBusy(true); setReview(null); setNotice('');
    const result = await request.current?.run('/obsidian/preview');
    if (!result || result.stale) return;
    setBusy(false);
    if (result.error) setNotice(tr("Could not review notes. Check the source, size limit and backend version.", "Notizen nicht prüfbar. Quelle, Größenlimit und Backend-Version prüfen."));
    else setReview({ ...result.value, expiresAt: Date.now() + result.value.expiresInSeconds * 1000 });
  }
  async function confirm() {
    if (!review || busy || !capable) return;
    if (Date.now() >= review.expiresAt) { setReview(null); setNotice(tr("The review expired. Review the change again.", "Prüfung abgelaufen. Bitte erneut prüfen.")); return; }
    setBusy(true);
    const result = await request.current?.run('/desktop/obsidian/sync', { method: 'POST', body: {
      revision: review.revision, nonce: review.nonce, confirmation: 'obsidian-sync',
    } });
    if (!result || result.stale) return;
    setBusy(false); setReview(null);
    setNotice(result.error ? tr("The import was not fully confirmed. Review it again. Previously imported notes will not be duplicated.", "Import nicht vollständig bestätigt. Erneut prüfen; erfolgreiche Teile werden nicht doppelt angelegt.")
      : tr("Reviewed and imported {0} notes.", "{0} Notizen geprüft und importiert. Originaldateien unverändert.", result.value.files));
    refresh();
  }
  return h('section', null, h('h2', null, tr('Obsidian & Workspace', 'Obsidian und Arbeitsbereich')),
    h(VaultHealth, { counts }),
    h('p', null, tr("Review changed Markdown notes in this agent's configured workspace. The import adds observations.", "Geänderte Markdown-Notizen im konfigurierten Workspace dieses Agenten prüfen. Import fügt Beobachtungen hinzu; er überschreibt weder Notizen noch Erinnerungen.")),
    h('button', { disabled: busy || !capable, onClick: () => { void preview(); } }, busy ? tr("Reviewing…", "Wird geprüft…") : tr("Review changed notes", "Geänderte Notizen prüfen")),
    !capable ? h('p', null, tr("This action needs an updated, authenticated backend.", "Für diese Aktion wird das aktualisierte, authentifizierte Backend benötigt.")) : null,
    notice ? h('p', { role: 'status' }, notice) : null,
    review ? h('div', { className: 'pb-review' }, h('p', null, tr("Agent {0} · {1} changed notes", "Agent {0} · {1} geänderte Notizen", review.agentId, review.files.length)),
      unreadableHint(review),
      h('ul', null, review.files.map(file => h('li', { key: file.path }, file.path, h('small', null, ` · SHA-256 ${file.sha256.slice(0, 12)}`)))),
      h('p', null, tr("Review the listed source files before approval. New file revisions create new observations.", "Bitte die aufgeführten Quelldateien vor der Freigabe prüfen. Neue Dateiversionen erzeugen neue Beobachtungen.")),
      h('button', { disabled: busy, onClick: () => setReview(null) }, tr("Cancel", "Abbrechen")),
      h('button', { disabled: busy || !review.files.length, onClick: () => { void confirm(); } }, tr("Import reviewed notes", "Geprüfte Notizen importieren"))) : null);
}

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

function Workshop({ rest, proposals, error, loading, refresh }) {
  const request = useRequests(rest);
  const [capable, setCapable] = React.useState(false);
  const [review, setReview] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState('');
  React.useEffect(() => {
    async function capabilities() {
      const result = await request.current?.run('/desktop/capabilities');
      if (result && !result.stale) setCapable(result.value?.workshopActions === true);
    }
    void capabilities();
  }, [rest]);
  async function inspect(proposal, verb) {
    setBusy(true); setNotice(''); setReview(null);
    const path = verb ? `/workshop/${verb}/preview/${encodeURIComponent(proposal.id)}?revision=${encodeURIComponent(proposal.revision)}`
      : `/workshop/proposals/${encodeURIComponent(proposal.id)}`;
    const result = await request.current?.run(path);
    if (!result || result.stale) return;
    setBusy(false);
    if (result.error) setNotice(tr("The proposal is unavailable or its revision has changed. Refresh the list.", "Vorschlag nicht mehr verfügbar oder Revision geändert. Bitte Liste aktualisieren."));
    else setReview({ verb, proposal: verb ? result.value.review : result.value, nonce: result.value.nonce,
      warning: result.value.warning, expiresAt: Date.now() + (result.value.expiresInSeconds || 0) * 1000 });
  }
  async function confirm() {
    if (!review?.verb || busy || !capable) return;
    if (Date.now() >= review.expiresAt) { setReview(null); setNotice(tr("The confirmation expired. Review the action again.", "Bestätigung abgelaufen. Bitte erneut prüfen.")); return; }
    setBusy(true); setNotice('');
    const result = await request.current?.run(`/desktop/workshop/${review.verb}`, { method: 'POST', body: {
      proposal_id: review.proposal.id, revision: review.proposal.revision, confirmation: review.verb, nonce: review.nonce,
    } });
    if (!result || result.stale) return;
    setBusy(false); setReview(null);
    setNotice(result.error ? tr("The action was not confirmed. Refresh the status before trying again.", "Aktion nicht bestätigt. Nicht automatisch wiederholt; Zustand aktualisieren und erneut prüfen.")
      : result.value?.activationPartial ? tr("The skill was published, but evidence confirmation is incomplete. Review Finish approval again.", "Skill veröffentlicht; Belegbestätigung noch unvollständig. „Freigabe abschließen“ erneut prüfen.") : tr("The workshop action completed.", "Workshop-Aktion erfolgreich."));
    refresh();
  }
  return h('section', null, h('h2', null, 'Skill Workshop · Mined Skills'),
    h('p', null, capable ? tr("Review proposals before approving them or publishing them as Hermes skills.", "Vorschläge prüfen und anschließend ausdrücklich freigeben oder als Hermes-Skill veröffentlichen.")
      : tr("Read-only view. Actions require an updated backend and native Hermes authentication.", "Lesende Ansicht. Für Aktionen wird der aktualisierte Backendteil und die native Hermes-Authentifizierung benötigt.")),
    error ? h('p', { role: 'alert' }, error) : null,
    notice ? h('p', { role: 'status' }, notice) : null,
    !loading && !error && !proposals.length ? h('p', null, tr("No proposals in the active scope.", "Keine Vorschläge im aktiven Scope.")) : null,
    h('ul', null, proposals.map((p, index) => h('li', { key: `${p.id}-${index}` },
      h('strong', null, String(p.title || p.skillName || tr("Untitled proposal", "Unbenannter Vorschlag"))),
      h('small', null, workshopScope(p) + ' · ' + (p.status || '—') + ' · Revision ' + String(p.revision || '').slice(0, 12)),
      h('small', null, tr('Category {0} · confidence {1} · evidence {2}', 'Kategorie {0} · Konfidenz {1} · Belege {2}',
        p.category || '—', p.confidence ?? '—', p.evidenceCount || 0)),
      p.status === 'published' && p.hostState && p.hostState !== 'unknown' ? h('small', null, tr('Local skill', 'Lokaler Skill') + ' · ' +
        ({ current: tr('Current', 'Aktuell'), missing: tr('Missing', 'Fehlt'), modified: tr('Edited', 'Geändert') })[p.hostState]) : null,
      p.autoApplyHold ? h('small', null, tr('Manual review required', 'Manuelle Prüfung erforderlich')) : null,
      p.benefit ? h('p', null, String(p.benefit).slice(0, 500)) : null,
      p.createdAt ? h('small', null, tr('Found {0}', 'Gefunden am {0}', String(p.createdAt).slice(0, 10))) : null,
      h('div', { className: 'pb-actions' },
        h('button', { disabled: busy, onClick: () => { void inspect(p, null); } }, tr("View", "Ansehen")),
        p.status === 'pending_review' ? h('button', { disabled: busy || !capable, onClick: () => { void inspect(p, 'approve'); } }, tr("Review approval", "Freigabe prüfen")) : null,
        canPublishSkill(p) && (p.status === 'approved' || p.activationPartial) ? h('button', { disabled: busy || !capable, onClick: () => { void inspect(p, 'publish'); } }, p.activationPartial ? tr("Finish approval", "Freigabe abschließen") : tr("Review publication", "Veröffentlichung prüfen")) : null,
        !p.activationPartial && ['pending_review', 'approved'].includes(p.status) ? h('button', { disabled: busy || !capable, onClick: () => { void inspect(p, 'reject'); } }, tr("Reject", "Ablehnen")) : null,
        p.status === 'published' ? h('button', { disabled: busy || !capable, onClick: () => { void inspect(p, 'withdraw'); } }, tr("Withdraw", "Zurückziehen")) : null)))),
    review ? h('div', { className: 'pb-review' }, h('h3', null, review.proposal.title),
      review.verb === 'publish' ? h('p', { role: 'alert' }, tr("This skill will be visible to all agents in this Hermes profile. PLUR1BUS access controls do not apply to the published skill.", "Achtung: Dieser Skill wird profilweit sichtbar, auch für andere Agenten dieses Hermes-Profils. PLUR1BUS-ACLs schützen den veröffentlichten Skill nicht.")) : null,
      h('p', null, review.proposal.description), h('pre', null, review.proposal.instructions),
      review.proposal.benefit ? h('p', null, review.proposal.benefit) : null,
      review.warning ? h('p', { role: 'alert' }, review.warning) : null,
      h('p', null, tr("Evidence: {0} records · Revision: {1}", "Evidenz: {0} Datensätze · Revision: {1}", review.proposal.evidence?.length || 0, review.proposal.revision)),
      h('div', { className: 'pb-actions' }, h('button', { disabled: busy, onClick: () => setReview(null) }, tr("Close", "Schließen")),
        review.verb ? h('button', { disabled: busy, onClick: () => { void confirm(); } }, busy ? tr("Submitting…", "Wird übermittelt…")
          : ({ publish: tr("Confirm publication to this profile", "Profilweite Veröffentlichung bestätigen"), approve: tr("Confirm approval", "Freigabe bestätigen"),
            reject: tr("Confirm rejection", "Ablehnung bestätigen"), withdraw: tr("Confirm withdrawal", "Rücknahme bestätigen") })[review.verb]) : null)) : null);
}
const css = `
.plur1bus-desktop .pb-number { min-width:0 }
.plur1bus-desktop .pb-number input, .plur1bus-desktop .pb-patterns textarea { box-sizing:border-box; width:100%; }
.plur1bus-desktop .pb-patterns textarea { resize:vertical; min-height:6em; font:inherit; line-height:1.45; color:inherit; background:transparent; border:1px solid var(--border,#626674); padding:10px; border-radius:7px; }
.plur1bus-desktop .pb-patterns textarea:focus-visible { outline:2px solid currentColor; outline-offset:2px; }
.plur1bus-desktop .pb-setting-row .pb-review { white-space:pre-line; overflow-wrap:anywhere; }
.plur1bus-desktop .pb-number [role=alert] { flex-basis:100%; opacity:1; }
.plur1bus-desktop .pb-clear { font:inherit; cursor:pointer; }
.plur1bus-desktop .pb-vault-health dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:12px;margin:12px 0;}
.plur1bus-desktop .pb-vault-health dl>div{padding:8px 0;border-top:1px solid var(--pb-line,var(--border,#555))}
.plur1bus-desktop .pb-vault-health dt{font-size:13px;opacity:.82;}
.plur1bus-desktop .pb-vault-health dd{font-size:20px;margin:4px 0 0;font-variant-numeric:tabular-nums;}
.plur1bus-desktop .pb-rebuild{padding:16px;border:1px solid var(--border,#555);border-radius:8px;margin-block:14px;overflow-wrap:anywhere}
.plur1bus-desktop .pb-rebuild progress{display:block;width:100%;margin-block:8px}
.pb-media .pb-actions,.pb-number{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:.75rem 0}
.pb-media input,.pb-number input{border:1px solid var(--border,#555);color:inherit;background:transparent;border-radius:6px;padding:8px;min-width:0;max-width:100%;font:inherit}
.pb-number input{width:100%}.pb-number small,.pb-media small{opacity:.78}
.pb-media input[type=search]{flex:1 1 15rem}.pb-media ul{list-style:none;padding:0}
.pb-media li{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 0;border-bottom:1px solid var(--border,#555)}
.pb-media li strong{flex:1 1 12rem;overflow-wrap:anywhere}.pb-media summary{cursor:pointer}
.pb-media .pb-media-grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(115px,1fr));margin:20px 0}
.pb-media .pb-media-grid>div{border:1px solid var(--border,#555);border-radius:9px;padding:12px}
.pb-media .pb-media-grid dt{margin:0;font-size:12px;opacity:.8}
.pb-media .pb-media-grid dd{font-size:18px;font-weight:550;margin:6px 0 0}
.pb-media input::file-selector-button{border:1px solid var(--border,#555);background:var(--muted,transparent);border-radius:5px;color:inherit;padding:4px 8px;cursor:pointer}
.plur1bus-desktop .pb-media .pb-review[role="region"]{position:static}
.pb-media .pb-review{overflow-wrap:anywhere;max-width:100%;box-sizing:border-box;padding:14px;border:1px solid var(--border,#555);border-radius:8px}

.plur1bus-desktop{padding:24px;max-width:1200px;width:100%;height:100%;overflow:auto;margin:0 auto;color:var(--foreground);font:inherit}
.plur1bus-desktop header{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:20px}
.plur1bus-desktop h1{font-size:24px;font-weight:650}.plur1bus-desktop h2{font-size:16px;font-weight:600;margin-bottom:12px}
.plur1bus-desktop p{margin:8px 0;line-height:1.5}.plur1bus-desktop .pb-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:28px}
.plur1bus-desktop section{padding:0;margin:28px 0}
.plur1bus-desktop dt{font-size:12px;opacity:.65;margin-top:12px}.plur1bus-desktop dd{overflow-wrap:anywhere;margin:3px 0 0}
.plur1bus-desktop button{border:1px solid var(--border,#777);border-radius:6px;padding:7px 12px;background:var(--muted,transparent);cursor:pointer}
.plur1bus-desktop button:disabled{opacity:.5;cursor:wait}.plur1bus-desktop li{padding:10px 0;border-top:1px solid var(--border,#555)}
.plur1bus-desktop small{display:block;opacity:.7}.plur1bus-desktop .pb-error{color:var(--destructive,#f88)}
.plur1bus-desktop .pb-actions{display:flex;gap:12px;align-items:end;flex-wrap:wrap;margin:12px 0}
.plur1bus-desktop input,.plur1bus-desktop select{display:block;border:1px solid var(--border,#555);padding:8px;background:var(--background,#222);color:inherit;border-radius:6px}
.plur1bus-desktop pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:320px;overflow:auto;padding:12px;background:var(--muted,#222)}
.plur1bus-desktop summary{cursor:pointer;padding:8px 0}.plur1bus-desktop .pb-review{padding:18px;border:1px solid var(--border,#555)}
.plur1bus-desktop .pb-check{display:flex;gap:10px;align-items:center;margin:12px 0}.plur1bus-desktop .pb-check input{display:inline-block}
.plur1bus-desktop{max-width:1080px;padding:28px 32px;--pb-line:var(--border,#3f4148);--pb-soft:var(--muted-foreground,#a9adb8);--pb-accent:var(--primary,#9692f5)}
.plur1bus-desktop h1{font-size:26px;letter-spacing:-.6px;margin:0}.plur1bus-desktop header p{color:var(--pb-soft);font-size:13px}
.plur1bus-desktop .pb-nav{display:flex;gap:6px;border-bottom:1px solid var(--pb-line);margin-bottom:24px;padding-bottom:10px;flex-wrap:wrap}
.plur1bus-desktop .pb-nav button{border:0;background:transparent;color:var(--pb-soft);padding:10px 14px}
.plur1bus-desktop .pb-nav button[aria-pressed=true]{color:var(--foreground);background:var(--muted,#26262e);box-shadow:inset 0 -2px var(--pb-accent)}
.plur1bus-desktop .pb-overview{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,225px),1fr));gap:16px;margin:18px 0}
.plur1bus-desktop .pb-overview article,.plur1bus-desktop .pb-flow{border:1px solid var(--pb-line);border-radius:12px;padding:18px}
.plur1bus-desktop .pb-overview h3{margin:0;color:var(--pb-soft);font-size:13px;font-weight:600}
.plur1bus-desktop .pb-overview article p{overflow-wrap:anywhere;font-size:17px;font-weight:600}
.plur1bus-desktop .pb-flow ol{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,145px),1fr));gap:10px;list-style:none;padding:0;margin:0}
.plur1bus-desktop .pb-flow li{border:0;padding:0}.plur1bus-desktop .pb-flow button{width:100%;height:100%;text-align:left}
.plur1bus-desktop .pb-feature-status{display:flex;align-items:center;gap:12px;margin:16px 0;color:var(--pb-soft)}
.plur1bus-desktop .pb-feature-status svg{flex-shrink:0}.plur1bus-desktop .pb-feature-status circle:first-child{stroke:var(--pb-line)}
.plur1bus-desktop .pb-feature-status circle:last-child{stroke:var(--pb-accent)}
.plur1bus-desktop .pb-settings{border:0;padding:0}.plur1bus-desktop .pb-settings h2{font-size:20px;margin:0 0 6px}
.plur1bus-desktop .pb-intro{color:var(--pb-soft);max-width:70ch;font-size:13px;line-height:1.6}
.plur1bus-desktop .pb-setting-group{border-top:1px solid var(--pb-line);margin-top:24px}
.plur1bus-desktop .pb-setting-group summary{font-size:15px;font-weight:600;padding:18px 0}
.plur1bus-desktop .pb-setting-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(140px,210px);gap:24px;align-items:center;padding:16px 0;border-top:1px solid var(--pb-line)}
.plur1bus-desktop .pb-setting-row:first-of-type{border-top:0}.plur1bus-desktop .pb-setting-row label{font-weight:550;font-size:14px}
.plur1bus-desktop .pb-setting-help{color:var(--pb-soft);white-space:pre-line;overflow-wrap:anywhere;font-size:12px;line-height:1.6;max-width:64ch;margin:5px 0 0}
.plur1bus-desktop .pb-group-help{max-width:72ch;margin:0 0 8px;padding:0 0 0 12px;border-inline-start:3px solid var(--pb-accent);color:var(--pb-soft);line-height:1.55;font-size:13px}
.plur1bus-desktop .pb-setting-control{justify-self:end;width:100%;font-size:13px}
.plur1bus-desktop .pb-settings-search{display:block;max-width:420px;margin:20px 0 8px;font-size:13px;font-weight:550}
.plur1bus-desktop .pb-settings-search input{width:100%;margin-top:7px;font-weight:400}
.plur1bus-desktop .pb-health-watch{border-top:1px solid var(--pb-line);padding-top:18px}
.plur1bus-desktop .pb-health-list{list-style:none;padding:0;margin:12px 0}
.plur1bus-desktop .pb-health-list li{border-top:1px solid var(--pb-line);padding:12px 0}
.plur1bus-desktop .pb-health-list small{margin-top:4px}
.plur1bus-desktop .pb-toggle{display:flex;justify-content:flex-end;align-items:center;gap:10px;font-size:12px;color:var(--pb-soft)}
.plur1bus-desktop .pb-toggle input{appearance:none;width:36px;height:21px;padding:2px;border-radius:20px;background:var(--muted,#34343d);cursor:pointer;flex-shrink:0}
.plur1bus-desktop .pb-toggle input:before{content:'';display:block;width:15px;height:15px;border-radius:50%;background:var(--pb-soft)}
.plur1bus-desktop .pb-toggle input:checked{background:var(--pb-accent)}.plur1bus-desktop .pb-toggle input:checked:before{transform:translateX(14px);background:var(--background,#fff)}
.plur1bus-desktop .pb-setting-row :disabled{opacity:.48;cursor:not-allowed}
.plur1bus-desktop :is(button,input,select,summary):focus-visible{outline:2px solid var(--pb-accent);outline-offset:3px}
.plur1bus-desktop .pb-review{position:sticky;bottom:0;background:var(--background,#18181c);border-radius:8px;box-shadow:0 -4px 18px #0002;z-index:2}

.plur1bus-desktop .pb-media-limits{display:grid;gap:.4rem;max-width:38rem;margin:.75rem 0;font-size:.9em}
.plur1bus-desktop .pb-setting-row input[type=range]{display:block;width:100%;margin-inline:0}
.plur1bus-desktop .pb-media-limits>div{display:flex;align-items:baseline;flex-wrap:wrap;gap:.4rem 1rem;justify-content:space-between}
.plur1bus-desktop .pb-media-limits dd{margin:0;font-variant-numeric:tabular-nums;font-weight:600}
.plur1bus-desktop .pb-setting-help .pb-setup-hint{display:block;margin-top:.6rem;border-inline-start:2px solid var(--primary,#9692f5);padding-inline-start:.65rem}
.plur1bus-desktop .pb-setting-row>.pb-notice{grid-column:1/-1;margin:0;overflow-wrap:anywhere}
.plur1bus-desktop .pb-setting-row .pb-review{position:static;grid-column:1/-1}
.plur1bus-desktop .pb-setting-row .pb-review button+button{margin-inline-start:.5rem}
.plur1bus-desktop .pb-jev-key{grid-column:1/-1}
.plur1bus-desktop .pb-migration{margin:15px 0;padding:16px;border:1px solid var(--pb-line);border-radius:12px}
.plur1bus-desktop .pb-migration>div{display:flex;align-items:baseline;flex-wrap:wrap;justify-content:space-between;gap:8px}
.plur1bus-desktop .pb-migration progress{display:block;width:100%;height:9px;margin:12px 0 0;accent-color:var(--pb-accent)}
.plur1bus-desktop .pb-migration p:last-child{margin-bottom:0}
.plur1bus-desktop .pb-providers form{margin:18px 0}
.plur1bus-desktop .pb-providers .pb-actions{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:14px 20px;align-items:end;justify-content:stretch}
.plur1bus-desktop .pb-providers form label:not(.pb-check){display:block;font-size:13px;color:var(--pb-soft);min-width:0}
.plur1bus-desktop .pb-providers form :is(select,input:not([type=checkbox])){margin-top:5px;width:100%;min-height:38px;font-size:14px;color:var(--foreground,#eee);box-sizing:border-box}
.plur1bus-desktop .pb-providers form p{color:var(--pb-soft);font-size:14px}
.plur1bus-desktop .pb-providers .pb-review{border-radius:12px;margin:18px 0;scroll-margin:24px;overflow-wrap:anywhere}
.plur1bus-desktop .pb-providers .pb-review:focus{outline:2px solid var(--pb-accent);outline-offset:3px}
.plur1bus-desktop .pb-providers .pb-review h3{margin-top:0}
.plur1bus-desktop .pb-providers button+button{margin:8px 0 0 8px}
.plur1bus-desktop footer{margin-top:32px;padding:18px 0;border-top:1px solid var(--pb-line);font-size:12px;color:var(--pb-soft)}
@media(max-width:680px){.plur1bus-desktop{padding:20px 16px}.plur1bus-desktop .pb-setting-row{grid-template-columns:1fr;gap:10px}.plur1bus-desktop .pb-toggle{justify-content:flex-start}.plur1bus-desktop .pb-setting-control{justify-self:start}}
`;

/** Build a provider form target without carrying stale credentials/model options across providers.
 * @param {string} provider Selected supported backend.
 * @param {string} kind Embedding or reranker.
 * @returns {object} Explicit editable defaults, never an automatic model download.
 */
export function retrievalDefaults(provider, kind) {
  if (kind === 'reranker' && provider === 'cohere') {
    return { provider, model: 'rerank-v5.0-fast', apiKeyEnv: 'PLUR1BUS_RERANKER_API_KEY' };
  }
  if (kind === 'reranker' && provider === 'omlx') {
    return { provider, model: '', baseUrl: 'http://127.0.0.1:8000/v1', apiKeyEnv: 'OMLX_API_KEY' };
  }
  if (provider === 'disabled') return { provider };
  if (provider === 'engine-ipc') return { provider, model: '', dimensions: 768, stateRoot: '', fingerprintId: '' };
  if (provider === 'local-onnx' && kind === 'reranker') return { provider, model: 'BAAI/bge-reranker-v2-m3',
    revision: '6f5ff65298512715a1e669753bc754d2bc8f367b', modelDir: '', localFilesOnly: true,
    maxTokens: 512, batchSize: 8 };
  if (provider === 'local-onnx') return { provider, model: 'jinaai/jina-embeddings-v5-text-nano-retrieval',
    revision: 'ac5d898c8d382b17167c33e5c8af644a3519b47d', dimensions: 768, modelDir: '',
    license: 'CC-BY-NC-4.0', licenseAccepted: false, queryPrefix: 'Query: ', passagePrefix: 'Document: ' };
  return { provider, model: '', ...(kind === 'embedding' ? { dimensions: 768 } : {}),
    ...(provider === 'local-transformers' ? { localFilesOnly: true } : { baseUrl: '', apiKeyEnv: '' }) };
}

async function writeFeatureSetting(request, settings, change) {
  const body = { identifier: change.identifier, value: change.value, revision: change.revision };
  if (settings.settingsRpcWrite) return request.run('/desktop/settings', { method: 'PUT', body });
  let nonce = change.nonce;
  if (!nonce) {
    const preview = await request.run('/desktop/settings/preview', { method: 'POST', body });
    if (preview.stale || preview.error) return preview;
    nonce = preview.value.nonce;
  }
  return request.run('/desktop/settings', { method: 'POST', body: { ...body, nonce } });
}

function JevKeySettings({ settings }) {
  const credentials = settings.jevCredentials;
  return h('div', { className: 'pb-jev-key' },
    h('h3', null, tr('Jev API key', 'Jev-API-Schlüssel')),
    h('p', null, credentials.configured ? tr('A key is configured.', 'Ein Schlüssel ist hinterlegt.') : tr('No key is configured.', 'Kein Schlüssel hinterlegt.')),
    h('p', null, credentials.editable
      ? tr('Save the key in Hermes Settings → Memory → PLUR1BUS. Then select Automatic (Jev) here to send eligible captures to api.typesafe.ai.',
           'Hinterlege den Schlüssel unter Hermes-Einstellungen → Gedächtnis → PLUR1BUS. Wähle dann hier Automatisch (Jev), um geeignete Texte an api.typesafe.ai zu senden.')
      : tr('This profile uses a separately configured credential source.', 'Dieses Profil verwendet eine separat konfigurierte Schlüsselquelle.')));
}

function FeatureStatus({ settings }) {
  const switches = settings.filter(setting => typeof setting.value === 'boolean');
  if (!switches.length) return null;
  const paused = switches.filter(setting => setting.value && setting.effectiveValue === false).length;
  const enabled = switches.filter(setting => setting.value).length - paused;
  const label = tr("{0} of {1} switches on in this profile", "{0} von {1} Schaltern in diesem Profil aktiv", enabled, switches.length);
  return h('div', { className: 'pb-feature-status' },
    h('svg', { width: 40, height: 40, viewBox: '0 0 40 40', 'aria-hidden': true },
      h('circle', { cx: 20, cy: 20, r: 16, strokeWidth: 4, fill: 'none' }),
      enabled ? h('circle', { cx: 20, cy: 20, r: 16, pathLength: 100, strokeWidth: 4, fill: 'none',
        strokeDasharray: `${100 * enabled / switches.length} 100`, transform: 'rotate(-90 20 20)' }) : null),
    h('span', null, label, paused ? tr(" · {0} paused", " · {0} pausiert", paused) : null));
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

function FeatureSettings({ rest, initialSearch = "" }) {
  const language = locale();
  const request = useRequests(rest);
  const [settings, setSettings] = React.useState(null), [review, setReview] = React.useState(null);
  const [busy, setBusy] = React.useState(false), [notice, setNotice] = React.useState('');
  const [search, setSearch] = React.useState(initialSearch);
  const [noticeField, setNoticeField] = React.useState(null);
  const drafts = React.useRef(new Map()), reads = React.useRef(0);
  React.useEffect(() => {
    drafts.current.clear();
    return () => { reads.current++; };
  }, [rest]);
  React.useEffect(() => { setSettings(null); setReview(null); setNotice(''); void load(); }, [rest, language]);
  async function load() {
    const seq = ++reads.current;
    setBusy(true); setReview(null);
    const result = await request.current?.run('/desktop/settings?language=' + language);
    if (seq !== reads.current || !result || result.stale) return;
    setBusy(false);
    if (result.error) { setNoticeField(null); setNotice(tr("Settings are unavailable.", "Einstellungen sind nicht verfügbar.")); }
    else {
      if (settings && (result.value.profile !== settings.profile || result.value.agentId !== settings.agentId)) {
        drafts.current.clear();
        setSettings(null); setNoticeField(null);
        setNotice(tr('Profile changed. The new value could not be confirmed. Reload before continuing.',
          'Das Profil hat gewechselt. Der neue Wert konnte nicht bestätigt werden. Bitte neu laden.'));
        return;
      }
      setSettings(result.value);
      return result.value;
    }
  }
  async function preview(identifier, value) {
    if (!settings || settings.readOnly || busy) return;
    setNoticeField(identifier);
    const hint = mediaFormatHint(identifier, value, settings.settings);
    if (hint) { setReview(null); setNotice(hint); return; }
    setNotice('');
    if (settings.settingsRpcWrite) {
      setReview({ identifier, value, revision: settings.revision });
      return;
    }
    setBusy(true); setReview(null);
    const result = await request.current?.run('/desktop/settings/preview', { method: 'POST',
      body: { identifier, value, revision: settings.revision } });
    setBusy(false);
    if (!result || result.stale) return;
    if (result.error) setNotice(tr("Reload settings and review the change again.", "Bitte Einstellungen neu laden und erneut prüfen."));
    else setReview(result.value);
  }
  async function save() {
    if (!review || busy || settings?.readOnly) return;
    setBusy(true);
    const result = request.current && await writeFeatureSetting(request.current, settings, review);
    setBusy(false); setReview(null);
    if (!result || result.stale) return;
    if (result.error) {
      setNotice(tr("Could not save. Reload settings and review the change again.", "Speichern abgelehnt. Bitte die Werte neu laden und die Änderung erneut prüfen."));
      return;
    }
    const latest = await load();
    const confirmed = latest && result.value?.saved && settingConfirmed(settings, latest, review);
    if (confirmed) drafts.current.delete(review.identifier);
    if (confirmed && review.identifier === 'experience.level') {
      setNotice(tr("Experience saved. It applies to the next recall or capture.", "Erlebnisstufe gespeichert. Sie gilt für den nächsten Recall oder Capture."));
    } else if (latest) setNotice(confirmed
      ? tr("Saved. Restart the Hermes gateway to apply.", "Gespeichert. Hermes-Gateway zum Aktivieren neu starten.")
      : tr("The new value could not be confirmed after reloading.", "Der neue Wert konnte beim Neuladen nicht bestätigt werden."));
  }
  const normalizedSearch = search.trim().toLocaleLowerCase(locale());
  const visibleSettings = (settings?.settings || []).filter(item => matchesSettingQuery(item, settings.groupHelp, normalizedSearch));
  const visibleGroups = [...new Set(visibleSettings.map(setting => setting.group || 'Features'))];
  return h('section', { className: 'pb-settings' }, h('h2', null, tr("How your memory works", "So arbeitet dein Gedächtnis")),
    h('p', { className: 'pb-intro' }, settings?.readOnly
      ? tr("This connection allows read access. To edit settings, open this profile as the backend's launch profile.", "Lesend geöffnet. Hermes bestätigt den Zugriff auf dieses Profil, übermittelt aber keine Identität für Schreibfreigaben. Für Änderungen das Profil als Backend-Startprofil öffnen.")
      : tr("These settings apply to the active profile. Review and confirm changes, then restart the gateway to apply them.", "Diese Einstellungen gelten nur für das aktive Profil. Änderungen werden zuerst zur Prüfung angezeigt und erst nach deiner Bestätigung gespeichert. Zum Aktivieren ist ein Gateway-Neustart nötig.")),
    h(FeatureStatus, { settings: settings?.settings || [] }),
    h('button', { disabled: busy, onClick: () => { setNotice(''); setNoticeField(null); void load(); } }, busy ? tr("Loading…", "Lädt…") : tr("Reload settings", "Werte neu laden")),
    h('label', { className: 'pb-settings-search' }, tr("Search settings", "Einstellungen suchen"),
      h('input', { type: 'search', value: search, placeholder: tr("Name, description or setting ID", "Name, Beschreibung oder Einstellungs-ID"),
        onChange: event => setSearch(event.target.value), 'aria-label': tr("Search settings", "Einstellungen suchen") })),
    search ? h('button', { type: 'button', className: 'pb-clear', onClick: () => setSearch('') }, tr('Clear search', 'Suche löschen')) : null,
    notice && !visibleSettings.some(item => item.id === noticeField) ? h('p', { role: 'status' }, notice) : null,
    ...visibleGroups.map((group, groupIndex) =>
      h('details', { key: group, className: 'pb-setting-group', open: Boolean(normalizedSearch)
        || [tr("Storage", "Speicherung"), tr("Experience level", "Erlebnisstufe")].includes(group) }, h('summary', null, group),
      settings.groupHelp?.[group] ? h('p', { id: `pb-group-${groupIndex}`, className: 'pb-group-help' }, settings.groupHelp[group]) : null,
      ...visibleSettings.filter(setting => (setting.group || 'Features') === group).map(setting => h('div', { key: setting.id, className: 'pb-setting-row' },
      h('div', null, h('label', { htmlFor: `pb-${setting.id}` }, setting.label || setting.id),
        h('p', { id: `pb-help-${setting.id}`, className: 'pb-setting-help' }, setting.description || tr("Setting for the active profile.", "Einstellung des aktiven Profils."),
          mediaHint(setting, settings.settings))),
      typeof setting.value === 'boolean' ? h('div', { className: 'pb-toggle' },
        setting.effectiveValue === false && setting.value
          ? (setting.pausedReason === "vault" ? tr("Check vault", "Vault prüfen")
            : tr("Paused by level", "Durch Stufe pausiert")) : setting.value ? tr("On", "An") : tr("Off", "Aus"),
        h('input', { id: `pb-${setting.id}`, type: 'checkbox', role: 'switch', checked: setting.value, disabled: busy || settings.readOnly,
          'aria-describedby': `pb-help-${setting.id}` + (settings.groupHelp?.[group] ? ` pb-group-${groupIndex}` : ''),
          onChange: event => { void preview(setting.id, event.target.checked); } })) :
      ['text', 'lines'].includes(setting.editor) || (Number.isInteger(setting.minimum) && (setting.suggestion || setting.choices?.length === 0))
        ? h(ValueEditor, { ...editProps(settings, setting, drafts, review, setReview), setting, busy: busy || settings.readOnly, preview }) :
      Number.isInteger(setting.minimum) ? h('div', null, h('output', { htmlFor: `pb-${setting.id}` },
        `${new Intl.NumberFormat(locale()).format(setting.value)}${setting.unit ? ` ${setting.unit}` : ''}`), h('input', { id: `pb-${setting.id}`, className: 'pb-setting-control', type: 'range',
        min: setting.minimum, max: setting.maximum, step: 1, value: setting.value, disabled: busy || settings.readOnly,
        'aria-valuetext': String(setting.value), 'aria-describedby': `pb-help-${setting.id}`,
        onChange: event => { void preview(setting.id, Number(event.target.value)); } })) :
      settingSelect(setting, settings.settings, review, preview, { id: `pb-${setting.id}`, className: 'pb-setting-control',
        'aria-describedby': `pb-help-${setting.id}`, disabled: busy || settings.readOnly }),
      setting.id === 'capture.mode' && settings.jevCredentials
        ? h(JevKeySettings, { settings })
        : null,
      notice && noticeField === setting.id ? h('p', { className: 'pb-notice', role: 'status' }, notice) : null,
      !settings.readOnly && review?.identifier === setting.id ? h('div', { className: 'pb-review', role: 'region', 'aria-label': tr("Review change", "Änderung prüfen") },
        h('h3', null, tr("Review change", "Änderung prüfen")), h('p', null, `${setting.label || setting.id}: ${review.value === true ? tr("Enable", "Aktivieren") : review.value === false ? tr("Disable", "Deaktivieren") : review.value === 'on-with-defaults' ? tr('On', 'An') : setting.choiceLabels?.[review.value] || (review.value === '' ? tr("Inherit default", "Standard erben") : String(review.value))}`),
        mediaReview(setting, settings.settings, review),
        h('p', { className: 'pb-intro' }, review.identifier === 'experience.level'
          ? tr("Applies to this profile on the next recall or capture.", "Gilt beim nächsten Recall oder Capture für dieses Profil.")
          : tr("Applies to this profile. Restart its gateway after saving.", "Gilt für dieses Profil. Nach dem Speichern ist ein Gateway-Neustart erforderlich.")),
        h('button', { disabled: busy, onClick: () => setReview(null) }, tr("Cancel", "Abbrechen")),
        h('button', { disabled: busy, onClick: () => { void save(); } }, tr("Confirm save", "Speichern bestätigen"))) : null)))),
    settings && visibleSettings.length === 0 ? h('p', { role: 'status' }, normalizedSearch ? tr("No matching settings.", "Keine passenden Einstellungen gefunden.") : tr("No settings available.", "Keine Einstellungen verfügbar.")) : null);
}

function selectedTarget(settings, kind, provider) {
  if (provider === settings[kind]?.provider) return { ...settings[kind] };
  if (kind === 'reranker' && settings.rerankerPresets?.[provider]?.provider === provider) {
    return { ...settings.rerankerPresets[provider] };
  }
  if (provider === 'local-onnx' && kind === 'embedding' && settings.embeddingGemma2?.q8) {
    return { ...settings.embeddingGemma2.q8 };
  }
  if (provider === 'litert-lm') return { ...settings.sharedLitert };
  return retrievalDefaults(provider, kind);
}

function jobLabel(status) {
  return ({ queued: tr('Queued', 'Wartet'), running: tr('Running', 'Läuft'),
    done: tr('Complete', 'Abgeschlossen'), failed: tr('Failed', 'Fehlgeschlagen') })[status] ||
    tr('Status unknown', 'Status unbekannt');
}

function MigrationProgress({ progress }) {
  if (!progress) return null;
  const { cursor, cards, pauseKind, retryAfterMs, completion } = progress;
  if (!Number.isSafeInteger(cursor) || !Number.isSafeInteger(cards) || cards < 1 || cursor < 0 || cursor > cards) return null;
  const label = tr('{0} of {1} memories verified', '{0} von {1} Erinnerungen geprüft', cursor, cards);
  const wait = Number.isSafeInteger(retryAfterMs) && retryAfterMs > 0 ? Math.ceil(retryAfterMs / 1000) : 0;
  const hint = pauseKind === 'quota'
    ? tr('The provider quota is exhausted. Check your account before continuing.',
         'Das Guthaben des Anbieters ist erschöpft. Prüfe dein Konto, bevor du fortfährst.')
    : pauseKind === 'rate_limit'
      ? tr('The provider is limiting requests.', 'Der Anbieter begrenzt die Anfragen.')
      : pauseKind === 'outage' ? tr('The provider is temporarily unavailable.', 'Der Anbieter ist vorübergehend nicht erreichbar.') : '';
  return h('div', { className: 'pb-migration' },
    h('div', null, h('strong', null, label), h('span', null, Math.floor(cursor / cards * 100) + '%')),
    h('progress', { value: cursor, max: cards, 'aria-label': label }),
    hint ? h('p', { role: 'alert' }, hint, wait && pauseKind !== 'quota' ? ' ' +
      tr('Suggested wait after the interruption: {0} seconds.', 'Empfohlene Wartezeit ab der Unterbrechung: {0} Sekunden.', wait) : '') : null,
    completion === 'staged' ? h('p', null, tr('The staged store is complete. Verify the backup before activation.',
      'Die Umrechnung ist abgeschlossen. Vor der Aktivierung wird die Sicherung geprüft.'))
      : hint || completion === 'in_progress' ? h('p', null, tr(
        'Review the same target to continue. Verified memories will not be sent again. Your current store stays active.',
        'Prüfe dasselbe Ziel erneut, um fortzufahren. Bereits geprüfte Erinnerungen werden nicht erneut gesendet. Dein bisheriger Speicher bleibt aktiv.')) : null);
}

// Stable ref runs once per new preview. Editing a checkbox must not move focus.
function focusReview(node) {
  node?.focus({ preventScroll: true });
  node?.scrollIntoView({ block: 'nearest' });
}

function RetrievalSettings({ rest }) {
  const request = useRequests(rest);
  const [settings, setSettings] = React.useState(null);
  const [kind, setKind] = React.useState('embedding');
  const [target, setTarget] = React.useState({});
  const [review, setReview] = React.useState(null);
  const [approved, setApproved] = React.useState(false);
  const [job, setJob] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const jobRef = React.useRef(null);
  const sequence = React.useRef(0);
  React.useEffect(() => {
    let disposed = false;
    let polling = false;
    async function poll() {
      if (!jobRef.current || disposed || polling) return;
      polling = true;
      const id = jobRef.current;
      const result = await request.current?.run(`/desktop/retrieval/jobs/${encodeURIComponent(id)}`);
      polling = false;
      if (disposed || !result || result.stale) return;
      if (result.error) { setError(tr("Job status unavailable. Check its status again before starting another job.", "Auftragsstatus nicht erreichbar. Nicht erneut starten; Status erneut abfragen.")); return; }
      setError(''); setJob({ id, ...result.value });
      if (['done', 'failed'].includes(result.value.status)) { jobRef.current = null; setBusy(false); }
    }
    const timer = setInterval(() => { void poll(); }, 1500);
    return () => { disposed = true; clearInterval(timer); };
  }, [rest]);
  function edit(next) { sequence.current++; setTarget(next); setReview(null); setApproved(false); setError(''); }
  async function load() {
    const attempt = ++sequence.current;
    setBusy(true); setError(''); setApproved(false); setReview(null);
    // useRequests installs its gate after the initial commit.  A click in that
    // small window must remain retryable rather than leaving this button busy.
    const gate = request.current;
    if (!gate) {
      setBusy(false);
      setError(tr("Provider settings are still loading. Try again shortly.", "Provider-Einstellungen werden noch initialisiert. Bitte erneut versuchen."));
      return;
    }
    const result = await gate.run('/desktop/retrieval');
    if (attempt !== sequence.current) return;
    if (!result || result.stale) { setBusy(false); return; }
    if (result.error) { setBusy(false); setError(tr("Provider settings unavailable. Update the backend or check the connection.", "Provider-Einstellungen nicht erreichbar. Backend aktualisieren oder Verbindung prüfen.")); }
    else {
      setSettings(result.value); setKind('embedding');
      const initial = result.value.localModelOnly && result.value.embedding.provider !== 'litert-lm'
        ? result.value.embeddingGemma2.q8 : result.value.embedding;
      setTarget(initial); setJob(null);
      if (result.value.readOnly) { setBusy(false); return; }
      const recent = await gate.run('/desktop/retrieval/jobs');
      if (attempt !== sequence.current) return;
      if (!recent || recent.stale) { setBusy(false); return; }
      if (recent.error) {
        setBusy(false); setSettings(null);
        setError(tr("Job status unavailable. Reload it before making changes.",
          "Auftragsstatus nicht erreichbar. Vor neuen Änderungen bitte neu laden."));
        return;
      }
      const latest = recent.value.jobs?.[0];
      if (latest) setJob(latest);
      if (latest && ['queued', 'running'].includes(latest.status)) jobRef.current = latest.id;
      else setBusy(false);
    }
  }
  async function preview(action = kind) {
    if (settings?.readOnly || busy || !settings) return;
    const current = ++sequence.current;
    setBusy(true); setError(''); setReview(null); setApproved(false);
    const result = await request.current?.run('/desktop/retrieval/preview', { method: 'POST',
      body: { kind: action, ...(action === 'activate' ? { job: job.id } : { target }) } });
    if (!result || result.stale || current !== sequence.current) return;
    setBusy(false);
    if (result.error) setError(tr("Check the model, dimensions, license and source partition. A new address requires a separate credential.", "Prüfe Modell, Dimensionen, Lizenz und Quellpartition. Eine neue Adresse braucht eigene Zugangsdaten."));
    else setReview(result.value);
  }
  async function commit() {
    if (settings?.readOnly || !review || !approved || busy) return;
    setBusy(true); setError('');
    const result = await request.current?.run('/desktop/retrieval/commit', { method: 'POST',
      body: { nonce: review.nonce, confirmation: review.kind } });
    if (!result || result.stale) return;
    setReview(null); setApproved(false);
    if (result.error) { setBusy(false); setError(tr("The confirmation failed or its response was lost. Check the job status before trying again.", "Bestätigung nicht übernommen oder Antwort verloren. Keine automatische Wiederholung. Vor neuem Versuch den Auftragsstatus prüfen.")); }
    else { jobRef.current = result.value.job; setJob({ id: result.value.job, status: 'queued' }); }
  }
  const textField = (key, label, required = false) => h('label', { key }, label,
    h('input', { value: target[key] || '', maxLength: 2048, required, disabled: busy,
      onChange: event => {
        const next = { ...target };
        if (key === 'baseUrl' && event.target.value !== (target.baseUrl || '')) delete next.apiKeyEnv;
        if (event.target.value) next[key] = event.target.value; else delete next[key];
        edit(next);
      } }));
  const providers = settings?.localModelOnly ? ['local-onnx', ...(settings.sharedLitert ? ['litert-lm'] : [])]
    : settings?.[kind === 'embedding' ? 'embeddingProviders' : 'rerankerProviders'] || [];
  const gemmaPresets = settings?.embeddingGemma2;
  const nativeEmbedding = kind === 'embedding' && target.provider === 'local-onnx';
  const gemma = nativeEmbedding && target.model === 'google/embeddinggemma-2';
  const modelOptions = nativeEmbedding && gemmaPresets?.q8;
  const sharedLitert = kind === 'embedding' && target.provider === 'litert-lm';
  const dimensionsControl = gemma || sharedLitert
    ? h('select', { value: target.dimensions, disabled: busy,
      onChange: event => edit({ ...target, dimensions: Number(event.target.value) }) },
      ...[128, 256, 512, 768].map(value => h('option', { key: value, value }, value)))
    : h('input', { type: 'number', min: 1, max: 8192, required: true, value: target.dimensions || '', disabled: busy,
      onChange: event => edit({ ...target, dimensions: Number(event.target.value) }) });
  return h('section', { className: 'pb-providers' }, h('h2', null, tr('Providers & Dimensions', 'Provider & Dimensionen')),
    h('p', null, settings?.readOnly
      ? tr("This connection is read-only. Open the profile as the backend's launch profile to change providers or migrate dimensions.", "Diese Backend-Route erlaubt nur lesenden Zugriff. Für Provider-Wechsel und Dimensionsmigration das Profil als Backend-Startprofil öffnen.")
      : settings?.localModelOnly
        ? tr("Prepare EmbeddingGemma 2 or convert this profile's memories to a new vector size. The model runs locally.", "EmbeddingGemma 2 vorbereiten oder die Erinnerungen dieses Profils auf eine neue Vektorgröße umrechnen. Das Modell läuft lokal.")
        : tr("Change the embedding provider, configure reranking, or re-embed memories with a different dimension for this profile.", "Embedding-Provider wechseln, Reranking konfigurieren oder Erinnerungen in neue Dimensionen umbetten. Gilt ausschließlich für dieses Profil.")),
    h('button', { disabled: busy, onClick: () => { void load(); } }, busy && !settings ? tr("Loading…", "Lädt…")
      : settings ? tr("Reload settings", "Einstellungen neu laden") : tr("Open provider settings", "Provider-Einstellungen öffnen")),
    settings && !settings.readOnly ? h('form', { onSubmit: event => { event.preventDefault(); void preview(); } },
      h('div', { className: 'pb-actions' },
        !settings.localModelOnly ? h('label', null, tr("Area", "Bereich"), h('select', { value: kind, disabled: busy, onChange: event => {
          setKind(event.target.value); edit(settings[event.target.value]);
        } }, h('option', { value: 'embedding' }, tr('Embeddings / Dimensions', 'Embeddings / Dimensionen')), h('option', { value: 'reranker' }, 'Reranking'))) : null,
        (!settings.localModelOnly || providers.length > 1) ? h('label', null, tr('Target provider', 'Ziel-Provider'), h('select', { value: target.provider || '', disabled: busy,
          onChange: event => {
            const provider = event.target.value;
            edit(selectedTarget(settings, kind, provider));
          } }, providers.map(value => h('option', { key: value, value },
            value === 'litert-lm' ? 'LiteRT-LM · EmbeddingGemma 2' : value === 'disabled' ? tr('Off', 'Aus') : value)))) : null,
        sharedLitert && providers.length > 1 ? null : settings.localModelOnly || sharedLitert ? h('strong', null, 'EmbeddingGemma 2') : modelOptions ? h('label', null, tr("Local model", "Lokales Modell"), h('select', {
          value: target.model, disabled: busy, onChange: event => {
            const selected = event.target.value;
            if (selected === settings.embedding.model && settings.embedding.provider === 'local-onnx') {
              edit({ ...settings.embedding });
            } else {
              edit(selected === gemmaPresets.q8.model ? { ...gemmaPresets.q8 } : retrievalDefaults('local-onnx', kind));
            }
          } },
          h('option', { value: 'jinaai/jina-embeddings-v5-text-nano-retrieval' }, 'Jina v5 Nano'),
          h('option', { value: gemmaPresets.q8.model }, 'EmbeddingGemma 2')))
          : target.provider !== 'disabled' ? textField('model', tr("Target model", "Ziel-Modell"), true) : null,
        kind === 'embedding' ? h('label', null, tr("Target dimensions", "Ziel-Dimensionen"), dimensionsControl) : null),
      kind === 'reranker' && target.provider === 'disabled' && settings.lastReranker && settings.rerankerPresets?.[settings.lastReranker]
        ? h('button', { type: 'button', disabled: busy, onClick: () => edit(selectedTarget(settings, kind, settings.lastReranker)) },
            tr('Use previous reranker', 'Letzten Reranker übernehmen') + ' · ' + settings.lastReranker) : null,
      target.provider === 'local-onnx' ? h(React.Fragment, null,
        h('div', { className: 'pb-actions' }, !settings.localModelOnly ? textField('modelDir', tr("Model folder", "Modellordner"), true) : null,
          gemma && gemmaPresets ? h('label', null, tr("Quantization", "Quantisierung"), h('select', {
            value: target.dtype || 'q8', disabled: busy, onChange: event => {
              const preset = gemmaPresets[event.target.value];
              if (preset) edit({ ...preset, dimensions: target.dimensions });
            } },
            ...Object.keys(gemmaPresets).map(value => h('option', { key: value, value }, value)))) : null),
        gemma ? h('p', null, tr("EmbeddingGemma 2 supports 128, 256, 512 and 768 dimensions and uses Apache-2.0. Prepare the verified model before changing the memory store.",
          "EmbeddingGemma 2 unterstützt 128, 256, 512 und 768 Dimensionen und steht unter Apache-2.0. Bereite das geprüfte Modell vor, bevor du den Speicher umstellst."))
          : nativeEmbedding ? h(React.Fragment, null,
            h('p', null, tr("Jina v5 Nano supports 32, 64, 128, 256, 512 and 768 dimensions. Vectors are recomputed from the original text.", "Jina v5 Nano unterstützt 32, 64, 128, 256, 512 und 768 Dimensionen. Vektoren werden aus den Originaltexten neu berechnet.")),
            h('label', { className: 'pb-check' }, h('input', { type: 'checkbox', checked: target.licenseAccepted === true, disabled: busy,
              onChange: event => edit({ ...target, licenseAccepted: event.target.checked }) }), tr("Accept CC-BY-NC-4.0 for this model (non-commercial use).", "CC-BY-NC-4.0 für dieses Modell akzeptieren (keine kommerzielle Nutzung).")))
          : h('p', null, tr("Prepare the checksum-verified, quantized BGE v2-m3 CPU ONNX model. Recall uses the installed model.", "BGE v2-m3 wird als byte-geprüftes, quantisiertes CPU-ONNX-Modell vorbereitet. Es gibt keinen Download während eines Recall-Aufrufs."))) : null,
      ['openai-compatible', 'omlx', 'cohere'].includes(target.provider) ? h('div', { className: 'pb-actions' },
        target.provider !== 'cohere' ? textField('baseUrl', tr('API base URL', 'API-Basis-URL'), target.provider === 'openai-compatible') : null,
        textField('apiKeyEnv', tr("API key environment variable", "API-Key: Name der Umgebungsvariable"))) : null,
      target.provider === 'local-transformers' ? h('div', { className: 'pb-actions' }, textField('revision', tr('Model revision (optional)', 'Modell-Revision (optional)')),
        textField('cacheDir', tr('Model cache (optional)', 'Modell-Cache (optional)'))) : null,
      sharedLitert ? h(React.Fragment, null,
        h('p', null, tr("Start the shared LiteRT-LM service at the socket below before switching this profile.",
          "Starte vor der Umstellung dieses Profils den gemeinsamen LiteRT-LM-Dienst am unten angegebenen Socket.")),
        settings.localModelOnly ? h('code', null, settings.sharedLitert?.socketPath)
          : textField('socketPath', tr("Local socket", "Lokaler Socket"), true)) : null,
      target.provider === 'engine-ipc' ? h(React.Fragment, null,
        h('p', null, tr("Start the local Engine embedding service. Copy its model, dimensions and fingerprint. The fingerprint binds the vector space.",
          "Starte den lokalen Engine-Embedding-Dienst. Übernimm das Modell, die Dimensionen und den Fingerabdruck aus seiner Ausgabe. Der Fingerabdruck bindet den Vektorraum.")),
        h('div', { className: 'pb-actions' },
          textField('stateRoot', tr("Engine state directory", "Engine-Zustandsordner"), true),
          textField('fingerprintId', tr("Engine embedding fingerprint", "Engine-Embedding-Fingerabdruck"), true),
          settings.engineIpcWindows ? h('label', null, tr("Windows pipe mode", "Windows-Pipe-Modus"), h('select', {
            value: target.pipeMode || 'engine', disabled: busy, onChange: event => {
              const next = { ...target };
              if (event.target.value === 'legacy') next.pipeMode = 'legacy'; else delete next.pipeMode;
              edit(next);
            } }, h('option', { value: 'engine' }, tr("Engine", "Engine")),
            h('option', { value: 'legacy' }, tr("Legacy owner", "Älterer Dienst")))) : null)) : null,
      h('p', null, tr("Before applying a change or migrating vectors, stop the gateway and other processes using the memory store. Hermes Desktop can stay open.", "Zum Übernehmen einer Änderung oder zur Vektormigration müssen Gateway und andere Speicher-Laufzeiten gestoppt sein. Hermes Desktop kann offen bleiben.")),
      h('p', null, kind === 'embedding' ? tr("The existing store is preserved. Preview, back up and convert, verify, then activate separately.", "Der bestehende Speicher bleibt erhalten. Ablauf: Vorschau, Backup & Umrechnung, Prüfung, separate Aktivierung.")
        : tr("Reranking changes preserve the current vectors. The profile configuration is backed up. Restart the memory runtime to apply.", "Reranking benötigt keine Vektormigration. Die Profilkonfiguration wird gesichert; die Änderung gilt nach Neustart der Memory-Laufzeit.")),
      h('button', { type: 'submit', disabled: busy }, tr("Review change", "Änderung prüfen")),
      nativeEmbedding && modelOptions
        ? h('button', { type: 'button', disabled: busy, onClick: () => { void preview('embedding-prepare'); } },
          tr("Prepare embedding model", "Embedding-Modell vorbereiten")) : null,
      kind === 'reranker' && target.provider === 'local-onnx'
        ? h('button', { type: 'button', disabled: busy, onClick: () => { void preview('reranker-prepare'); } }, tr("Prepare BGE model", "BGE-Modell vorbereiten")) : null) : null,
    error ? h('p', { role: 'alert' }, error) : null,
    review ? h('div', { className: 'pb-review', key: review.nonce, ref: focusReview, tabIndex: -1, role: 'region',
      'aria-label': tr('Confirm change', 'Änderung bestätigen') }, h('h3', null, tr("Confirm change", "Änderung bestätigen")),
      h('p', null, [tr('Profile', 'Profil') + ' ' + review.profile, 'Agent ' + review.agentId, review.target.provider,
        review.target.model || tr('Off', 'Aus'), review.target.dtype].filter(Boolean).join(' · ')),
      review.target.baseUrl ? h('p', { className: 'pb-setting-help' }, review.target.baseUrl) : null,
      review.credentialEffect === 'replace-target' ? h('p', { role: 'alert' },
        tr('Confirm replacing the saved service and key reference for this provider. The previous configuration is backed up.',
           'Du ersetzt den gespeicherten Dienst und die Schlüsselzuordnung dieses Anbieters. Die bisherige Konfiguration wird gesichert.')) : null,
      review.credentialEffect === 'retained' ? h('p', null, tr('Saved provider settings stay available for later use.',
        'Die bisherigen Anbietereinstellungen bleiben für den nächsten Wechsel erhalten.')) : null,
      review.credentialEffect === 'same-target' ? h('p', null, tr('The saved access settings apply to this service only.',
        'Die hinterlegten Zugangsdaten gelten ausschließlich für diesen Dienst.')) : null,
      review.progress && review.progress.completion !== 'planned' ? h(MigrationProgress, { progress: review.progress }) : null,
      review.vectorBytes > 0 ? h('p', { className: 'pb-setting-help' },
        tr('Target vectors alone need {0}. Allow additional space for a full backup, metadata and the new table.',
           'Die Zielvektoren allein benötigen {0}. Zusätzlichen Platz für Sicherung, Metadaten und neue Tabelle einplanen.',
           storageSize(review.vectorBytes))) : null,
      review.cards != null ? h('p', null, review.cards === 1
        ? tr('1 memory → {0} dimensions', '1 Erinnerung → {0} Dimensionen', review.target.dimensions)
        : tr('{0} memories → {1} dimensions', '{0} Erinnerungen → {1} Dimensionen', review.cards, review.target.dimensions)) : null,
      review.externalData ? h('p', { role: 'alert' }, tr("This provider receives memory text over its API. Check the endpoint and potential costs before confirming.", "Achtung: Dieser Provider erhält Erinnerungstexte über seine API. Prüfe den Endpoint und mögliche Kosten vor der Bestätigung.")) : null,
      review.target.provider === 'engine-ipc' ? h('p', null, tr("The selected Engine service receives the text to embed. Verify the service that owns this directory before confirming.",
        "Der ausgewählte Engine-Dienst erhält den einzubettenden Text. Prüfe vor der Bestätigung, welcher Dienst diesen Ordner verwendet.")) : null,
      h('label', { className: 'pb-check' }, h('input', { type: 'checkbox', checked: approved, disabled: busy,
        onChange: event => setApproved(event.target.checked) }), tr("I have reviewed the target and profile and confirm the change.", "Ich habe Ziel und Profil geprüft und bestätige diese Änderung.")),
      h('button', { disabled: busy || !approved, onClick: () => { void commit(); } },
        review.kind === 'embedding' && review.progress?.completion === 'in_progress'
          ? tr('Continue conversion', 'Umrechnung fortsetzen')
          : review.kind === 'embedding' && review.progress?.completion === 'staged'
            ? tr('Verify staged store', 'Umrechnung überprüfen')
            : review.kind === 'activate' ? tr("Activate verified store", "Geprüften Speicher aktivieren") : review.kind === 'embedding' ? (review.planId ? tr("Start backup and conversion", "Backup & Umrechnung starten")
          : tr("Apply model settings", "Modelleinstellung übernehmen"))
          : review.kind === 'embedding-prepare' ? tr("Prepare embedding model", "Embedding-Modell vorbereiten")
          : review.kind === 'reranker-prepare' ? tr("Prepare BGE model", "BGE-Modell vorbereiten") : tr("Save reranking", "Reranking speichern"))) : null,
    job ? h('div', { role: 'status' },
      h('p', null, job.error === 'provider_paused' ? tr('Conversion paused', 'Umrechnung pausiert') : jobLabel(job.status)),
      job.progress && !review ? h(MigrationProgress, { progress: job.progress }) : null,
      job.status === 'failed' && job.error !== 'provider_paused' ? h('p', { role: 'alert' }, job.error === 'runtime_active'
        ? tr("A memory process is still running. Stop the gateway, then review and confirm again.", "Eine Memory-Laufzeit ist noch aktiv. Gateway beenden, anschließend neu prüfen und bestätigen.")
        : tr("The job failed and the source was preserved. Check model availability and source changes before retrying.", "Auftrag fehlgeschlagen. Quelle bleibt erhalten; Modellverfügbarkeit und Quelländerungen prüfen. Keine automatische Wiederholung.")) : null,
      job.result?.validated ? h(React.Fragment, null, h('p', null, tr("Backup created. The new vectors and metadata were verified and await activation.", "Backup vorhanden. Neue Vektoren und unveränderte Metadaten geprüft; noch nicht aktiv.")),
        h('button', { disabled: busy, onClick: () => { void preview('activate'); } }, tr("Review activation", "Aktivierung prüfen"))) : null,
      job.result?.modelProbePassed ? h('p', null, job.kind === 'embedding-prepare'
        ? tr("The embedding model passed verification and a test. Review the model change when ready.", "Embedding-Modell geprüft und getestet. Du kannst den Modellwechsel jetzt prüfen.")
        : tr("The BGE model passed verification and a test. You can now select it in the reranker configuration.", "BGE-Modell geprüft und getestet. Du kannst es jetzt als Reranker auswählen.")) : null,
      job.result?.restartRequired ? h('p', null, tr("Saved. Restart the memory runtime and refresh status.", "Gespeichert. Memory-Laufzeit jetzt neu starten und anschließend den Status aktualisieren.")) : null) : null);
}

function Overview({ status, openPanel }) {
  const privateRows = primaryAgentRows(status);
  const count = privateRows.length === 1 ? privateRows[0].cards : null;
  const unknown = tr("Unavailable", "Nicht verfügbar");
  const metrics = [
    [tr('Private memories', 'Private Erinnerungen'), count === null ? unknown : new Intl.NumberFormat(locale()).format(count)],
    [tr('Embedding model', 'Embedding-Modell'), status?.embedding?.model || unknown],
    [tr('Decision model', 'Entscheidungsmodell'), decisionLabel(status.decision)],
    [tr('Reranking model', 'Reranking-Modell'), status?.reranker?.provider === 'disabled' ? tr('Off', 'Aus') : status?.reranker?.model || unknown],
  ];
  const steps = [
    ['settings', tr('Capture', 'Erfassen'), tr('Configure automatic storage', 'Automatische Speicherung einstellen')],
    ['models', tr('Embed & rank', 'Einbetten und gewichten'), tr('Manage models and storage', 'Modelle und Speicher verwalten')],
    ['memories', tr('Recall', 'Erinnern'), tr('Browse stored memories', 'Gespeicherte Erinnerungen ansehen')],
    ['workshop', tr('Skill Workshop', 'Skill Workshop'), tr('Review skill proposals', 'Skill-Vorschläge prüfen')],
  ];
  return h('section', { 'aria-label': tr('Profile overview', 'Profilübersicht') },
    h('div', { className: 'pb-overview' }, ...metrics.map(([label, value]) =>
      h('article', { key: label }, h('h3', null, label), h('p', null, value)))),
    h('div', { className: 'pb-flow' }, h('h2', null, tr('Memory pipeline', 'Gedächtnis-Pipeline')),
      h('ol', null, ...steps.map(([panel, label, description]) =>
        h('li', { key: panel }, h('button', { type: 'button', onClick: () => openPanel(panel) },
          h('strong', null, label), h('small', null, description)))))));
}

function Partition({ rest, profile, sdkRest }) {
  useLocale('plur1bus');
  const [panel, setPanel] = React.useState('overview');
  const [view, setView] = React.useState({ loading: true, status: null, proposals: [], error: '', workshopError: '' });
  const [autoRefresh, setAutoRefresh] = React.useState(false);
  const reader = React.useRef(null);
  React.useEffect(() => {
    const current = createScopedReader(rest, scopeKey, setView);
    reader.current = current;
    void current.load();
    return () => { current.dispose(); reader.current = null; };
  }, [rest]);
  React.useEffect(() => {
    if (!autoRefresh || panel !== 'overview' || view.loading) return undefined;
    const timer = setTimeout(() => { void reader.current?.load(); }, 30_000);
    return () => clearTimeout(timer);
  }, [autoRefresh, panel, rest, view.loading]);
  const s = view.status, embedding = s?.embedding || {}, reranker = s?.reranker || {};
  return h('main', { className: 'plur1bus-desktop' },
    h('style', null, css),
    h('header', null, h('div', null, h('h1', null, 'PLUR1BUS'),
      h('p', null, tr("Active Hermes profile: {0}", "Aktives Hermes-Profil: {0}", profile || 'default'))),
    h('div', { className: 'pb-actions' },
      panel === 'overview' ? h('label', { className: 'pb-check' },
        h('input', { type: 'checkbox', checked: autoRefresh, onChange: event => setAutoRefresh(event.target.checked) }),
        tr('Auto-refresh (30 s)', 'Automatisch aktualisieren (30 s)')) : null,
      h('button', { type: 'button', disabled: view.loading, onClick: () => { void reader.current?.load(); } },
        view.loading ? tr("Loading…", "Wird geladen…") : tr("Refresh", "Aktualisieren")))),
    view.error ? h('p', { role: 'alert', className: 'pb-error' }, view.error) : null,
    h('nav', { className: 'pb-nav', 'aria-label': tr('PLUR1BUS sections', 'PLUR1BUS-Bereiche') },
      ...[['overview', tr('Overview', 'Übersicht')], ['settings', tr("Settings", "Einstellungen")], ['models', tr("Models & Storage", "Modelle & Speicher")], ['memories', tr("Memories", "Erinnerungen")], ['media', tr('Media', 'Medien')], ['workshop', 'Skill Workshop'], ['diagnostics', tr("Diagnostics", "Diagnose")]].map(([id, label]) =>
        h('button', { key: id, type: 'button', 'aria-pressed': (panel === 'media-settings' ? 'settings' : panel) === id, onClick: () => setPanel(id) }, label))),
    s && panel === 'overview' ? h(Overview, { status: s, openPanel: setPanel }) : null,
    panel === 'diagnostics' ? h(HostCompatibility, { key: scopeKey(), rest: sdkRest }) : null,
    view.loading ? h('p', { role: 'status' }, tr("Reading the active memory partition…", "Aktive Memory-Partition wird gelesen…")) : null,
    s && panel === 'diagnostics' ? h(React.Fragment, null,
      s.decision ? h('section', null, h('h2', null, tr('Decision routes', 'Entscheidungswege')),
        h('dl', { className: 'pb-grid' }, field('Recall', s.decision.route),
          field(tr('Storage', 'Speicherung'), s.decision.uses?.chunking),
          field(tr('Reminders', 'Erinnerungsaufgaben'), s.decision.uses?.reminder),
          field('Emotion', s.decision.uses?.emotion))) : null,
      h('p', { role: 'status' }, s.configured && s.storage?.status === 'ready'
        ? tr("Memory partition is configured and reachable.", "Memory-Partition konfiguriert und erreichbar.") : tr("The memory partition needs attention.", "Memory-Partition benötigt Aufmerksamkeit.")),
      h('div', { className: 'pb-grid' },
        h('section', null, h('h2', null, 'Memory-Partition'), h('dl', null,
          field('Agent', s.agentId), field('Scope', s.scopeType), field(tr("Records", "Datensätze"), s.storage?.cards))),
        h('section', null, h('h2', null, tr("Main agent cards · active profile", "Karten des Hauptagenten · aktives Profil")),
          h('p', null, tr("Private cards in the selected profile.", "Private Karten dieses Profils. Andere Profile und Subagenten werden nicht ausgelesen.")),
          ...primaryAgentRows(s).map(row => h('dl', { key: row.id },
            field(tr("Profile", "Profil"), row.profile), field('Agent', row.id), field(tr("Cards", "Karten"), row.cards))),
          !primaryAgentRows(s).length ? h('p', null, tr("The private card count is unavailable.", "Keine private Hauptagenten-Zählung verfügbar.")) : null),
        h('section', null, h('h2', null, 'Embeddings'), h('dl', null,
          field('Provider', embedding.provider), field(tr("Model", "Modell"), embedding.model), field(tr("Dimensions", "Dimensionen"), embedding.dimensions))),
        h('section', null, h('h2', null, 'Reranking'), h('dl', null,
          field('Provider', reranker.provider), field(tr("Model", "Modell"), reranker.model))),
        s.jevCredentials ? h('section', null, h('h2', null, tr('Jev · Storage mode', 'Jev · Speicherweise')),
          h('p', null, tr("Used only for automatic storage mode. Only the key status is displayed.", "Nur relevant für die automatische Speicherweise. Schlüsselwerte werden nicht angezeigt.")),
          h('dl', null, field(tr("Key", "Schlüssel"), s.jevCredentials.configured === true ? tr("Configured", "Vorhanden") : tr("Missing", "Fehlt")),
            field(tr("Source", "Quelle"), s.jevCredentials.source === 'configured_environment' ? tr("Configured environment variable", "Konfigurierte Umgebungsvariable") : tr("Default environment variable", "Standard-Umgebungsvariable")))) : null),
      h(HealthWatch, { status: s })) : null,
    panel === 'models' ? h(React.Fragment, null,
      h('div', { className: 'pb-grid' },
        h('section', null, h('h2', null, 'Embeddings'), h('dl', null,
          field(tr('Provider', 'Anbieter'), embedding.provider), field(tr('Model', 'Modell'), embedding.model),
          field(tr('Dimensions', 'Dimensionen'), embedding.dimensions), field(tr('Access', 'Zugang'), credentialLabel(embedding.credentials)))),
        h('section', null, h('h2', null, 'Reranking'), h('dl', null,
          field(tr('Provider', 'Anbieter'), reranker.provider === 'disabled' ? tr('Off', 'Aus') : reranker.provider),
          field(tr('Model', 'Modell'), reranker.model), field(tr('Access', 'Zugang'), credentialLabel(reranker.credentials))))),
      h(RetrievalSettings, { rest, key: scopeKey() })) : null,
    panel === 'settings' || panel === 'media-settings' ? h(FeatureSettings, { rest, key: scopeKey() + ':' + panel,
      initialSearch: panel === 'media-settings' ? 'mediaSpace.' : '' }) : null,
    panel === 'media' ? h(MediaPanel, { key: scopeKey(), openSettings: () => setPanel('media-settings'),
      call: (verb, payload) => rest('/desktop/media', { method: 'POST', body: { verb, payload } }) }) : null,
    s && panel === 'memories' ? h(MemoryBrowser, { rest }) : null,
    s && panel === 'memories' ? h(Obsidian, { rest, counts: s.obsidian, refresh: () => { void reader.current?.load(); } }) : null,
    s && panel === 'workshop' ? h(Workshop, { rest, proposals: view.proposals, error: view.workshopError, loading: view.loading,
      refresh: () => { void reader.current?.load(); } }) : null,
    h('footer', { 'aria-label': tr('PLUR1BUS version', 'PLUR1BUS-Version') }, s?.version ? `PLUR1BUS ${s.version} · Hermes` : tr("PLUR1BUS · Version unavailable", "PLUR1BUS · Version nicht verfügbar")));
}

/** Keep navigation scoped to authoritative activation; stale probes cannot change another profile.
 * @param {Function} probe Read current profile's activation, or null on transient failure.
 * @param {Function} current Connection/profile identity.
 * @param {Function} show Set navigation visibility.
 * @returns {object} Refreshable, disposable visibility controller.
 */
export function createNavigationVisibility(probe, current, show) {
  const known = new Map();
  let sequence = 0, disposed = false, owner;
  return {
    async refresh() {
      if (disposed) return;
      const identity = current(), turn = ++sequence;
      // Unknown is not an activation grant: never surface memory navigation
      // until this exact connection/profile has verified `enabled: true`.
      // A cached true is retained only for that same identity during a
      // transient probe failure; profile changes immediately fail closed.
      if (owner !== identity) { owner = identity; show(known.get(identity) === true); }
      let enabled;
      try { enabled = await probe(); } catch { enabled = null; }
      if (disposed || turn !== sequence || current() !== identity) return;
      if (typeof enabled === 'boolean') known.set(identity, enabled);
      // A temporary connection failure must not erase a verified menu entry.
      show(known.get(identity) === true);
    },
    dispose() { disposed = true; sequence++; show(false); },
  };
}

/** Register native navigation without changing backend configuration or memory data. */
export default {
  id: 'plur1bus',
  name: 'PLUR1BUS',
  description: tr("Memory browser, embedding and reranker status, and reviewed Skill Workshop actions for the active Hermes profile.", "Memory-Browser, Embedding-/Reranker-Status und geprüfte Skill-Workshop-Aktionen im aktiven Hermes-Profil."),
  defaultEnabled: true,
  register(ctx) {
    ctx.i18n?.register({ en: { language: 'en' }, de: { language: 'de' } });
    translateLocale = ctx.i18n?.t;
    ctx.onDispose(() => { translateLocale = undefined; });
    function Page() {
      const profile = useValue(host.state.profile);
      const connection = useValue(host.state.connectionId);
      const identity = JSON.stringify([connection, profile]);
      const rest = React.useMemo(() => createProfileTransport(
        ctx.rest, host, { connection, profile }, scopeKey, identity), [connection, profile]);
      return h(Partition, { key: identity, rest, profile, sdkRest: ctx.rest });
    }
    let closeWorkspace = null;
    const routeNavigation = Boolean(ROUTES_AREA && typeof host.navigate === 'function');
    const workspaceNavigation = typeof host.openWorkspace === 'function';
    const supported = routeNavigation || workspaceNavigation;
    const open = () => {
      if (routeNavigation) { host.navigate('/plur1bus'); return; }
      if (!workspaceNavigation) return;
      closeWorkspace = host.openWorkspace('plur1bus', { title: 'PLUR1BUS', render: () => h(Page),
        onClose: () => { closeWorkspace = null; } });
    };
    ctx.onDispose(() => { closeWorkspace?.(); closeWorkspace = null; });
    // Always discoverable even when a broken bridge prevents activation probes.
    // This is a diagnostic command, not an enabled-profile memory entry.
    let closeHelp = null;
    const removeHelp = ctx.registerMany([{ id: 'host-check', area: PALETTE_AREA,
      data: { id: 'plur1bus.host-check', label: tr("PLUR1BUS: Check Desktop compatibility", "PLUR1BUS: Desktop-Kompatibilität prüfen"), run: () => {
        if (workspaceNavigation) closeHelp = host.openWorkspace('plur1bus-host-check', {
          title: tr("PLUR1BUS compatibility", "PLUR1BUS-Kompatibilität"), render: () => h(HostCompatibility, { key: scopeKey(), rest: ctx.rest }) });
        else if (routeNavigation) {
          host.navigate('/plur1bus');
          host.notify?.({ kind: 'info', message: tr("Open Diagnostics to check compatibility.", "Die Kompatibilitätsprüfung findest du im Bereich Diagnose.") });
        } else host.notify?.({ kind: 'error', message: tr("Hermes navigation is unavailable. PLUR1BUS will appear in the status bar and command palette when navigation is ready.", "Hermes-Navigation ist nicht verfügbar. PLUR1BUS lässt sich über den Status- oder Befehlspaletten-Eintrag öffnen, sobald die Host-Navigation verfügbar ist.") });
      } } }]);
    ctx.onDispose(() => { removeHelp(); closeHelp?.(); });
    // Current Hermes sidebar navigation requires an actual route and path.
    // Older hosts retain the workspace callback when route contributions are absent.
    if (ROUTES_AREA) {
      const removeRoute = ctx.registerMany([{ id: 'page', area: ROUTES_AREA,
        data: { path: '/plur1bus' }, render: () => h(Page) }]);
      ctx.onDispose(() => { removeRoute(); });
    }
    let removeNavigation = null;
    const notified = new Set();
    const visibility = createNavigationVisibility(async () => {
      const report = await checkDesktopCompatibility(host, ctx.rest, scopeKey);
      if (report.status === 'stale') return null;
      if (report.status === 'unsupported' && !notified.has(report.identity)) {
        notified.add(report.identity);
        host.notify?.({ kind: 'error', message: report.message });
      }
      return report.enabled;
    }, scopeKey, enabled => {
      if (!enabled) { removeNavigation?.(); removeNavigation = null; return; }
      if (removeNavigation) return;
      removeNavigation = ctx.registerMany([
      ...(SIDEBAR_NAV_AREA ? [{ id: 'sidebar-open', area: SIDEBAR_NAV_AREA, order: 55,
        data: { codicon: 'database', label: 'PLUR1BUS',
          ...(ROUTES_AREA ? { path: '/plur1bus' } : { onSelect: open }) } }] : []),
      { id: 'open-button', area: STATUSBAR_AREAS.left, order: 55,
        data: { id: 'plur1bus-open', variant: 'action', label: 'PLUR1BUS', disabled: !supported, onSelect: open,
          title: supported ? tr("Open PLUR1BUS", "PLUR1BUS öffnen") : tr("Hermes Desktop navigation or workspace support is required", "Hermes Desktop mit Navigation oder Workspace-Unterstützung erforderlich") } },
      { id: 'open', area: PALETTE_AREA, data: { id: 'plur1bus.open', label: tr("Open PLUR1BUS", "PLUR1BUS öffnen"),
        keywords: ['memory', 'embeddings', 'reranker', 'plur1bus'], run: open } },
      ]);
    });
    const refresh = () => { void visibility.refresh(); };
    const unsubscribers = [host.state.profile, host.state.connectionId].map(state => state.subscribe(refresh));
    const timer = setInterval(refresh, 15000);
    if (typeof window !== 'undefined') window.addEventListener('focus', refresh);
    ctx.onDispose(() => {
      unsubscribers.forEach(unsubscribe => unsubscribe()); clearInterval(timer);
      if (typeof window !== 'undefined') window.removeEventListener('focus', refresh);
      visibility.dispose();
    });
  },
};
