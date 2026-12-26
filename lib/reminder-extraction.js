/**
 * lib/reminder-extraction.js
 * Wann aus einer erfassten Nachricht ein Reminder oder eine Rückfrage entsteht. Nur Nachrichten des Nutzers zählen: Aus „ich melde
 * mich in einer halben Stunde“ in einer Antwort des Agenten würde sonst ein Reminder ohne Thema, auf den er wieder antwortet.
 */

import { cleanTextForEmbedding } from "./embedding-text.js";
import { parseReminderIntent } from "./reminder-parser.js";
import { addsWords, durationsIn, hasContent, requestsIn, sentencesOf, TIMES } from "./reminder-relative.js";

/** Obergrenze fuer den gespeicherten Reminder-Text. */
const MAX_REMINDER_TEXT = 200;
/** Laengere Saetze sind eingefuegter Text, keine Bitte. */
const MAX_REQUEST_SENTENCE = 1000;
const REMINDER_NUDGE_RE = /<reminder-nudge>[\s\S]*?<\/reminder-nudge>/gi;

export function stripReminderNudge(text) {
  // Nur bis zum letzten Ende: Jeder Anfang dahinter würde den Rest der Nachricht vergeblich absuchen.
  return String(text ?? "").replace(/^[\s\S]*<\/reminder-nudge>/i, head => head.replace(REMINDER_NUDGE_RE, " "));
}

/** Ohne lange Leerräume: Vor jedem von ihnen setzen die Muster mit „\s*“ neu an. */
const squeeze = text => text.replace(/\s{2,}/g, run => run.includes("\n") ? "\n" : " ");

/**
 * Die Worte des Nutzers ohne Reminder-Nudge und Host-Hülle. Zeitstempel und IDs im Umschlag sind keine Zeitangaben.
 * @param {string} text
 * @returns {string}
 */
export const reminderMessage = text => squeeze(cleanTextForEmbedding(stripReminderNudge(text), { envelopesOnly: true, stripSpeaker: true }).trim());

function shorten(text) {
  return text.length > MAX_REMINDER_TEXT ? text.slice(0, MAX_REMINDER_TEXT - 1).replace(/\s+\S*$/, "") + "…" : text;
}

/**
 * Text eines Reminders: die ganze Nachricht, denn oft steht das Thema in einem anderen Satz als die Bitte („Der Kuchen
 * ist im Ofen. Erinnere mich in 10 Minuten an ihn."). Bei langen Nachrichten bleiben der Satz mit der Bitte und
 * der mit der Zeitangabe oder, wenn beides zusammen steht, der davor.
 * @param {string} fullText — Nachricht des Nutzers oder angenommenes Angebot
 * @param {string} evidence — erkannte Zeitfloskel, leer ohne eine
 * @returns {{text: string, topic: boolean}} `topic` ist false, wenn weder ein Inhalt noch eine Bitte da ist.
 */
export function reminderTextWithTopic(fullText, evidence) {
  const text = String(fullText ?? "").replace(/\s+/g, " ").trim();
  const requests = requestsIn(text);
  const topic = requests.length > 0 || hasContent(String(fullText ?? ""));
  if (text.length <= MAX_REMINDER_TEXT) return { text, topic };
  const sentences = sentencesOf(text);
  const sentenceAt = position => sentences.findLastIndex(({ from }) => from <= position);
  const time = evidence ? sentenceAt(text.toLowerCase().indexOf(evidence.toLowerCase())) : -1;
  const asking = requests.map(({ from }) => sentenceAt(from));
  const main = asking.includes(time) ? time : asking.at(-1) ?? time;
  // Weder Bitte noch Zeitfloskel, etwa ein vom Modell erkannter Plan: der Anfang der Nachricht.
  if (main === -1) return { text: text.slice(0, sentences.findLast(({ to }) => to <= MAX_REMINDER_TEXT)?.to ?? MAX_REMINDER_TEXT).trim(), topic };
  const join = kept => sentences.filter((_, index) => kept.includes(index)).map(({ from, to }) => text.slice(from, to)).join("").trim();
  const both = join([main, time === -1 || time === main ? main - 1 : time]);
  return { text: both.length <= MAX_REMINDER_TEXT ? both : shorten(join([main])), topic };
}

// Bitten an den Assistenten, gleich wo sie im Satz stehen: Ein Treffer führt nur zu einer Rückfrage. Aussagen mit denselben
// Wörtern bleiben draußen: „ich erinnere mich“, „ich muss Anna erinnern“, „der Timer im Backofen ist kaputt“.
const word = (...source) => String.raw`(?<!\p{L})(?:${String.raw(...source)})(?!\p{L})`;
const DUE = String.raw`(?:${word`um|at|gegen|in`}\s+(?:\d|${word`${TIMES}`})|(?:${word`am|on|bis|heute`}\s+)?(?!${word`heute|today|one|eins`})${word`${TIMES}`}(?!['’]))`;
const ASKS = new RegExp([
  String.raw`(?<!${word`ich`}\s)${word`erinner(?:e|st\s+du|n\s+sie)?|weck(?:e|st\s+du|en\s+sie)?`}\s+${word`mich|uns`}(?!\s+(?:noch\s+)?${word`gut|genau|kaum`})`,
  String.raw`(?<!${word`he|she|they|\p{L}+s`}\s+)${word`(?:want|like|need|have)\s+to\s+be\s+(?:reminded|woken)`}`,
  String.raw`(?<!${word`they|used\s+to|(?:he|she|it|they)\s+will|\p{L}+s|(?<!\p{L}\s+)you`}\s+)${word`remind|wake|(?<=mind\s+)(?:reminding|waking)`}\s+${word`me|us`}`,
  String.raw`${word`(?:sag|schreib|meld)e?|tell|ping|let`}\s+${word`mir|uns|dich|me|us`}(?:\s+${word`know|bitte|please`})?\s+${DUE}`,
].join("|"), "iu");
// Dasselbe mit beliebigem Text dazwischen. Die Teile werden der Reihe nach gesucht: Ein Muster mit mehreren „.*“ braucht auf dem
// Hauptthread für einen einzigen Satz über eine Sekunde.
const [YOU, ME] = [word`du|(?:können|könnten|würden)\s+sie|bitte`, word`mich|uns`];
const ASKS_IN_ORDER = [
  [YOU, ME, word`erinnern|wecken`],
  [YOU, ME, word`${TIMES}`, word`erinnerst|weckst`],
  [word`(?:möchte|will|würde|muss|müsste)\s+ich|ich\s+(?:möchte|will|würde|muss|müsste)`, word`(?:erinnert|geweckt)\s+werden`],
  [String.raw`${word`mir|uns`}\s+${DUE}`, word`bescheid`],
].map(parts => parts.map(part => new RegExp(part, "giu")));
// „Morgen an den Arzt erinnern“, aber nur ohne handelnde Person.
const PERSON = new RegExp(word`ich|wir|du|er|sie|es|dich|sich|ihn|ihm|kann|muss|soll|will|wird|(?:für|bei|zu|vo|da)[ms]\s+erinnern`, "iu");
const TASK = [String.raw`\d|${word`bitte|${TIMES}`}`, String.raw`${word`erinnern|wecken`}\s*(?:$|[.!:?…]|${word`bitte`})`].map(part => new RegExp(part, "giu"));

/** @returns {{index: number, end: number}|null} Wo die Muster nacheinander vorkommen. */
function inOrder(text, patterns) {
  let index = -1;
  let end = 0;
  for (const pattern of patterns) {
    pattern.lastIndex = end;
    const found = pattern.exec(text);
    if (!found) return null;
    if (index < 0) index = found.index;
    end = pattern.lastIndex;
  }
  return { index, end };
}

const TIME = new RegExp(String.raw`\d|${word`${TIMES}`}`, "iu");

// Erinnerung, Reminder, Wecker, Timer und Alarm sind eine Bitte, wenn der Satz einen bestellt: mit einem Auftrag („Stell mir einen
// Wecker“), einem Wunsch („Ich hätte gern einen Reminder“) oder nur mit einer Zeit („Freitag 9 Uhr Wecker“). Nicht gemeint sind
// Zusammensetzungen wie „Timer-Bug“.
const ALARM = new RegExp(String.raw`(?<!\p{L})(?:erinnerung|reminder|wecker|timer|alarm)(?!\p{L}|-\p{L})`, "giu");
// Was hinter dem Alarmwort stehen darf. Ein Infinitiv am Ende zählt über seine Endung: „… eine Erinnerung eintragen“.
const BEHIND_ALARM = new RegExp(String.raw`^\s*(?:$|[^\p{L}\s]|\d|${word`${TIMES}|am|um|auf|für|wegen|ans?|dass|rein|ein|bitte|on|at|for|in\s+(?:\d+|for)|about|that|to(?!\s+(?:the|my|our|this)\s)|please|\p{L}+en(?=\s*(?:$|[^\p{L}\s]))`})`, "iu");
const ORDER_ALARM = new RegExp([
  String.raw`(?<!${word`ich`}\s)${word`(?:stell|setz|mach|erstell|leg(?=e?\s+(?:mir|bitte|eine))|start|schick|gib|trag|richt)e?|sende|(?:kannst|könntest|würdest)\s+du`}`,
  // „set“ und „put“ sind auch Vergangenheit: „She set an alarm“.
  String.raw`(?<=(?:^|[^\p{L}\s]|${word`(?:can|could|would|will)\s+you|bitte|please|pls|and|then`})\s*)${word`set|create|make|add|schedule|send|give|put`}`,
].join("|"), "iu");
const WISH = new RegExp(word`brauch(?:en?)?|bräuchten?|möchten?|hätten?|könnten?|kann|können|will|wollen|nehme|kriege?|bekomme|need|want|like|love|appreciate|can|could|may`, "iu");
// Hier ist von einem Alarm die Rede, statt dass einer bestellt wird. SAYS sind Verben einer Aussage, auch hinter Alarm und Zeit:
// „Reminder um 9 kam doppelt“.
const SAYS = word`ist|sind|war|waren|wurden?|wird|werden|habe?|hast|hat|hatten?|haben|gab|gibt|kam|kamen|kommt|ging|lief|läuft|steht|(?:schick|stell|setz|mach|brauch|klingel|zeig|lös|leg|hör)te?|bekommt|is|are|was|were|has|had|did|does|went|came|got|sends?|sent|sets|fires|rings|makes|gets`;
const ABOUT_ALARM = new RegExp([
  SAYS,
  // ein anderer handelt
  word`er|es|man|jemand|he|she|it|they|someone`,
  // ein vorhandener: „mein Wecker“, „der letzte Timer“, „Danke für die Erinnerung“
  String.raw`${word`(?:mein|dein|sein|ihr|unser|dies|jed|kein|welch)(?:e[nmrs]?)?|de[nrm]|die|the|my|your|his|her|our|this|that|no|which|danke|thanks`}(?:\s+\S+)?\s*$`,
  // ein gekaufter: „Ich brauche einen neuen Wecker“
  String.raw`${word`neuen`}\s*$`,
  // ein Alarm als Satzgegenstand: „Nachts schrillte ein Alarm“; bestellt wird „einen“
  String.raw`(?<!^|${word`und|noch|bitte|du|mir`})\s+${word`ein`}\s+$`,
].join("|"), "iu");
const ABOUT_ALARM_BEHIND = new RegExp(String.raw`^(?:\s+[^\s,:]+){1,2}\s+${SAYS}`, "iu");
// Auch ein Auftrag bestellt keinen, wenn es um Software geht oder um einen gestellten: „Kannst du die Erinnerung an Anna löschen?“
const SOFTWARE = new RegExp(word`apps?|bugs?|code|cron\p{L}*|features?|funktion|ordner|parser|plugin|s[ck]ripte?|tests?`, "iu");
const CHANGE_ALARM = new RegExp(String.raw`(?<!${word`zu`}\s+)${word`löschen|ändern|verschieben|abbrechen|abstellen|ausmachen|ausschalten`}\P{L}*$`, "iu");
const SPEAKER = new RegExp(word`ich|wir|i|we`, "iu");

/** @returns {{index: number, end: number}|null} Die Bestellung eines Alarms in einem Teilsatz. */
function alarmIn(clause) {
  for (const { 0: name, index } of clause.matchAll(ALARM)) {
    const end = index + name.length;
    const before = clause.slice(0, index);
    if (!BEHIND_ALARM.test(clause.slice(end))) continue;
    if (CHANGE_ALARM.test(clause.slice(end))) continue;
    const order = before.search(ORDER_ALARM);
    if (SOFTWARE.test(before.slice(Math.max(order, 0)))) continue;
    if (order >= 0) return { index: order, end };
    if (ABOUT_ALARM.test(before) || ABOUT_ALARM_BEHIND.test(clause.slice(end))) continue;
    // Eine Zeit weit weg vom Alarmwort gehört nicht zu ihm.
    const near = clause.slice(Math.max(0, index - 100), end + 100);
    if (WISH.test(before) || (TIME.test(near) && !SPEAKER.test(before))) return { index, end };
  }
  return null;
}

/** @returns {{index: number, end: number}|null} Die Bitte in einem Teilsatz. */
function requestOf(clause) {
  const found = ASKS.exec(clause);
  if (found) return { index: found.index, end: found.index + found[0].length };
  const alarm = alarmIn(clause);
  if (alarm) return alarm;
  for (const patterns of ASKS_IN_ORDER) {
    const request = inOrder(clause, patterns);
    if (request) return request;
  }
  return PERSON.test(clause) ? null : inOrder(clause, TASK);
}
const DENIED = new RegExp(word`nicht|nie|kein\p{L}*|not|never|\p{L}+n['’]t|hast|hättest|lösch\p{L}*|cancel|delete|stop\p{L}*`, "iu");
// Ab hier steht das Thema: „Remind me tomorrow to cancel Netflix“ nimmt nichts zurück.
const TOPIC = new RegExp(String.raw`${word`an|daran|dran|das|den|die|to|about|that|dass|daß|zu|not\s+to`}|:`, "iu");
const REPORTED = new RegExp(word`sag(?:e|t|te|ten)|schr(?:ieb|eibt|ieben)|mein(?:t|te)|frag(?:t|te)|bat|gesagt|geschrieben|said|says|wrote|asked|told`, "iu");
// „Erinnere mich, wie das ging“ fragt nach Wissen, „Erinnere mich morgen, wie versprochen“ nicht.
const KNOWLEDGE = new RegExp(String.raw`^\P{L}*(?:${word`an|daran|dran|bitte|doch|mal|kurz|nochmal|again|please|of`}\P{L}*)*${word`was|wie|wer|wo(?:ran|mit)?|wann|warum|ob|welche\p{L}*|what|how|who|why|where|which`}`, "iu");

/** Die Nachricht ohne zitierte Zeilen und Stellen. Ein Anführungszeichen bleibt stehen, damit man sieht, dass zitiert wurde. */
const withoutQuotes = text => squeeze(text.replace(/^>.*$/gmu, " ").replace(/(?<!\p{L})[„“"»«‚‘'][^„“”"»«]{1,300}[“”"»«‘’'](?!\p{L})/gu, ' " '));
const REMINDER = new RegExp(String.raw`erinner|weck|remind|wak|woken|timer|alarm|${word`bescheid`}`, "iu");
/** Ohne eines dieser Wörter ist ein Satz keine Bitte. */
const HINT = new RegExp(String.raw`${REMINDER.source}|${word`mich|mir|uns|dich|me|us`}`, "iu");

/** Ob der Text mit einem Bericht endet, dessen Inhalt erst folgt: „Eva schrieb mir, …“, nicht „Eva schrieb, sie kommt morgen, …“. */
const reports = text => REPORTED.test(text)
  && (text.split(REPORTED).at(-1).match(/(?<!\p{L})(?!(?:mir|uns|to|me|us)(?!\p{L}))\p{L}+/gu) ?? []).length < 3;

/** @returns {boolean} Ob der Nutzer um einen Reminder bittet, auch wenn die Zeit fehlt. */
const asksForReminder = text => sentencesOf(text).some(({ from, to }) => {
  const sentence = text.slice(from, Math.min(to, from + MAX_REQUEST_SENTENCE));
  if (!HINT.test(sentence)) return false;
  const clauses = sentence
    .replace(/(?<!\p{L})(?:vergiss\s+(?:bitte\s+)?nicht|nicht\s+vergessen|don['’]t\s+forget(?:\s+to)?|denk\s+(?:bitte\s+)?(?:dran|daran))(?!\p{L}),?/giu, "bitte")
    .split(/[,;]|\s(?=(?:dass|daß|damit|weil|that|because|aber|but)\s)/iu);
  return clauses.some((clause, index) => {
    const found = !(index === 0 && KNOWLEDGE.test(clause.replace(/^[^:]*:\s/, ""))) && requestOf(clause);
    // Verneint wird vor, in oder gleich hinter der Bitte: „…, damit ich es nicht vergesse“ nimmt nichts zurück.
    if (!found || DENIED.test(clause.slice(0, found.end) + clause.slice(found.end).split(TOPIC)[0])) return false;
    if (reports([...clauses.slice(0, index), clause.slice(0, found.index)].join(" "))) return false;
    return TIME.test(clause.slice(found.index, found.end)) || !KNOWLEDGE.test([clause.slice(found.end), ...clauses.slice(index + 1)].join(" "));
  });
});

// „Erklär das in 5 Minuten“ und „Kommt der Bus in 10 Minuten?“ nennen eine Dauer, aber keinen Plan des Nutzers. Was auch eine Notiz an
// sich selbst sein kann, bleibt einer: „Ofen prüfen in 10 Minuten“, „Schreib Anna in 2 Stunden“, „Meeting mit Tom in 10 Minuten?“.
const POLITE = String.raw`^\P{L}*(?:${word`bitte|please|ok|okay|hey|und|dann|and|then`}\P{L}+)*`;
// "Fass mir in 2 Stunden den Chat zusammen" and "Erklär mir das in 10 Minuten nochmal" are orders for later.
const NOT_LATER = String.raw`(?!(?:\s+(?:to\s+)?${word`mir|uns|me|us`})?\s+in\s|[^:]*${word`noch\s*(?:ein)?mal|again`})`;
const ORDER = new RegExp(String.raw`${POLITE}${word`(?:erklär|übersetz|fass|analysier|implementier|programmier)e?|erzähle?(?=\s+(?:mir|uns)\s)|explain|translate|summari[sz]e|analy[sz]e|implement|refactor|(?:kannst|könntest)\s+du(?=[^?]*\sschaffen)`}${NOT_LATER}`, "iu");
// A duration belongs to a search only where it describes what is searched for: "..., die ich in 10 Minuten erreiche".
const SEARCH = new RegExp(String.raw`${POLITE}${word`(?:such|zeig|nenn)e?|empfiehl|find|show|recommend|suggest`}${NOT_LATER}`, "iu");
const QUESTION = new RegExp(String.raw`${POLITE}(?=${word`kann|kommt|ist|sind|geht|fährt|hat|wird|reicht|wer|was|wie|wo|wann|warum|can|could|is|are|does|did|has|will|who|what|how|where|when|why`}(?!\s+in\s)[^?]*\?\s*$)`, "iu");
const PERSONAL = new RegExp(word`ich|wir|du|sie|mich|mir|uns|dich|mein\p{L}*|unser\p{L}*|i|we|you|me|us|my|our`, "iu");
// "und" parts two clauses, except before a single name: "Erklär mir TCP und UDP in 5 Minuten".
const NEXT_CLAUSE = new RegExp(String.raw`[,;(–—]|:\s|\s-\s|${word`weil|denn|because|since|dann|then`}|${word`und|and`}(?!\s+[\p{Lu}\d]\S*\s*$)`, "u");
// A subject further behind starts a statement without punctuation: "... wie das geht ich muss in 10 Minuten los".
const LINK = String.raw`${word`was|wie|wer|wo(?:r(?:an|auf|in|über|um)|mit|für|zu|hin|her|von)?|wann|warum|ob|dass|daß|welche\p{L}*|what|how|who|where|when|why|whether|which|that(?!\s*$)|(?:der|die|das|den)(?=\s+(?:ich|wir|man)\s)`}(?!(?:\s+\S+){2,}?\s+(?:ich|wir|i|we)\s)`;
const LINKED = new RegExp(LINK, "iu");
const LINKED_CLAUSE = new RegExp(String.raw`^\s*(?:${LINK}|(?:der|die|das)\s*$)`, "iu");
// A condition, purpose or result belongs to the question as well, unless it is about the user: "..., wenn ich in 2 Stunden fliege".
const DEPENDENT_CLAUSE = new RegExp(String.raw`^\s*${word`wenn|falls|sofern|damit|so\s*dass|if|so\s+that|in\s+order\s+to|bis|bevor|until|before`}`, "iu");
const OWN = new RegExp(word`ich|wir|mein\p{L}*|unser\p{L}*|i|we|my|our`, "iu");
// "..., in 10 Minuten einzuschlafen", "..., um das Becken in 2 Stunden zu füllen"
const INFINITIVE = /^[^,.;:!?]*\s(?:zu\s+\p{Ll}+n|\p{Ll}+zu\p{Ll}+n)(?!\p{L})/u;
const SPEAKS = new RegExp(word`ich|wir|i|we`, "iu");

/**
 * Whether the only duration belongs to an order or a question: it stands in the same clause, in a clause depending on it, or in the
 * text behind the colon that the order is about. A request always wins, and in doubt the duration is a plan of the user.
 * @returns {boolean}
 */
function isNoPlan(text) {
  const [span, another] = durationsIn(text);
  if (!span || another || REMINDER.test(text) || requestsIn(text).length) return false;
  const sentences = sentencesOf(text).filter(({ from }) => from <= span.index);
  const { from, to } = sentences.pop();
  if (sentences.some(earlier => /:\s*$/.test(text.slice(earlier.from, earlier.to)) && ORDER.test(text.slice(earlier.from, earlier.to)))) return true;
  const sentence = text.slice(from, to);
  const order = ORDER.exec(sentence);
  const search = SEARCH.exec(sentence);
  const start = order ?? search ?? (PERSONAL.test(sentence) ? null : QUESTION.exec(sentence));
  if (!start) return false;
  const before = sentence.slice(start[0].length, span.index - from);
  if (order && /:\s/.test(before)) return true;
  const clauses = before.split(NEXT_CLAUSE);
  const clause = clauses.at(-1);
  if (clauses.length > 1) {
    if (LINKED_CLAUSE.test(clause) || ORDER.test(clause)) return true;
    // In an order only behind an indirect question: "Erklär mir, was passiert, wenn ..."; "Übersetz das, damit Tom ..." is about a real event.
    if (!LINKED.test(clauses.slice(0, -1).join()) && (order || search)) return false;
    const after = /^[^,.;:!?]*/.exec(sentence.slice(span.end - from))[0];
    return !OWN.test(`${clause} ${after}`) && (DEPENDENT_CLAUSE.test(clause) || INFINITIVE.test(after));
  }
  return LINKED.test(clause) || !(search || SPEAKS.test(clause));
}

/** @returns {string|undefined} The sentence in which a message of the assistant asks if it should remind the user. */
export const offersReminder = text => sentencesOf(text).map(({ from, to }) => text.slice(from, to))
  .findLast(sentence => sentence.includes("?") && requestsIn(sentence).length > 0);

/**
 * Text eines Reminders, den der Nutzer aus einem Angebot des Agenten angenommen hat. Sein "Ja, gern." nennt kein Thema.
 * @param {string} text — Antwort des Nutzers
 * @param {string} offer — vorige Nachricht des Agenten
 * @param {boolean} accepted — die Zeit steht im Angebot
 * @returns {string|null} Null, wenn die Antwort für sich steht.
 */
export function offeredReminderText(text, offer, accepted) {
  if (!offer || !(accepted || (offersReminder(offer) && !(requestsIn(text).length && hasContent(text))))) return null;
  const offered = reminderTextWithTopic(offer, "").text;
  // Hier schadet ein Dankwort oder Name zu viel nicht, ein fehlendes Thema schon: „Ja, danke und Tee“. Kleingeschrieben gilt auch „Ja danke Kaffee“
  // nicht als Dank mit Namen.
  return addsWords(text.toLowerCase()) || !accepted ? shorten(`${offered} ${text.replace(/\s+/g, " ").trim()}`) : offered;
}

/**
 * @param {{role?: string, text?: string}} item — Capture-Item
 * @param {Object} opts
 * @param {boolean} [opts.enabled=true] — Feature-Schalter (reminders.autoExtract)
 * @param {number} [opts.now] — epoch ms
 * @param {string} [opts.timeZone] — IANA-Zone fuer eine Uhrzeit in der Nachricht
 * @returns {{skip: true, reason: "disabled"|"not_user_role"|"no_time"|"no_topic"}
 *          |{skip: false, parsed: ReturnType<typeof parseReminderIntent>, reminderText: string}}
 */
export function planReminderExtraction(item, opts = {}) {
  const { enabled = true, now = Date.now(), timeZone } = opts;

  if (enabled === false) return { skip: true, reason: "disabled" };

  // Nur echte User-Aussagen. Agent-, System- und Tool-Turns nie.
  if (item?.role !== "user") return { skip: true, reason: "not_user_role" };

  // 7.12.24: Eine eingebettete Reminder-Nudge zitiert fremde Zeitfloskeln
  // ("in 1 minute") und erzeugte daraus jede Runde einen neuen Reminder.
  const text = reminderMessage(item?.text);
  const own = withoutQuotes(text);
  const parsed = parseReminderIntent(/\p{L}/u.test(own) ? own : text, { now, timeZone });
  if (parsed.timePrecision === "none") {
    if (!asksForReminder(own)) return { skip: true, reason: "no_time" };
    // Ohne lesbare Zeit fragt der Aufrufer nach, statt die Bitte still zu verlieren.
    parsed.requiresConfirmation = true;
  } else if (isNoPlan(own)) return { skip: true, reason: "no_time" };

  const { text: reminderText, topic } = reminderTextWithTopic(text, parsed.evidence);
  // Ohne Thema ist der Reminder wertlos: der Agent erfindet beim Nudge eines
  // und die Floskel wird beim naechsten Capture erneut geparst. Eine
  // ausdrueckliche Bitte ("Erinnere mich in 10 Minuten") bleibt gueltig.
  if (!topic) {
    return { skip: true, reason: "no_topic" };
  }

  return { skip: false, parsed, reminderText };
}
