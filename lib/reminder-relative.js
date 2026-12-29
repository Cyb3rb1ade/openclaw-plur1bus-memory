const ONES = ["ein eine einer einem einen a an one", "zwei two", "drei three", "vier four", "fünf five", "sechs six", "sieben seven", "acht eight",
  "neun nine", "zehn ten", "elf eleven", "zwölf twelve", "dreizehn thirteen", "vierzehn fourteen", "fünfzehn fifteen", "sechzehn sixteen",
  "siebzehn seventeen", "achtzehn eighteen", "neunzehn nineteen"].map(words => words.split(" "));
const AMOUNTS = new Map(ONES.flatMap((words, index) => words.map(word => [word, index + 1])));
["zwanzig twenty", "dreißig thirty", "vierzig forty", "fünfzig fifty", "sechzig sixty"].map(words => words.split(" ")).forEach(([german, english], index) => {
  AMOUNTS.set(german, 20 + 10 * index).set(english, 20 + 10 * index);
  ONES.slice(0, 9).forEach((words, one) => [`${words[0]}und${german}`, `${english}-${words.at(-1)}`, `${english} ${words.at(-1)}`]
    .forEach(word => AMOUNTS.set(word, 21 + 10 * index + one)));
});
const SEVERAL = [...AMOUNTS].flatMap(([word, count]) => count > 1 ? word : []).join("|");
AMOUNTS.set("anderthalb", 1.5).set("eineinhalb", 1.5).set("zweieinhalb", 2.5);
const DAY = 1440;
const DAY_MS = 86_400_000;
const MINUTES = {
  minuten: 1, minute: 1, minutes: 1, mins: 1, min: 1, viertelstunde: 15, dreiviertelstunde: 45,
  stunden: 60, stunde: 60, hours: 60, hour: 60, hrs: 60, hr: 60, std: 60, h: 60,
  tagen: DAY, tage: DAY, tag: DAY, days: DAY, day: DAY, d: DAY, wochen: 7 * DAY, woche: 7 * DAY, weeks: 7 * DAY, week: 7 * DAY,
};
const UNITS = Object.keys(MINUTES).join("|");
const WORD = String.raw`(?<![\p{L}\p{N}])`;
const NOT_WORD = String.raw`(?![\p{L}\p{N}])`;
const amount = units => String.raw`(?:(\d+(?:[.,]\d+)?)\s*|(${[...AMOUNTS.keys()].join("|")})\s+)(${units})${NOT_WORD}`;
// "in 1 Stunde und 30 Minuten", "in 1h 30m", but not "in 2 Stunden 30 Minuten Yoga": the topic or the end must follow.
const FURTHER_ENDS = String.raw`(?=\.?\s*(?:$|[.,;!?]|(?:an|ans|daran|to|about|bitte|please|erinner\p{L}*|weck\p{L}*)${NOT_WORD}))`;
const DURATION = new RegExp(String.raw`${WORD}in\s+(?:(?:ca\.?|etwa|ungefähr|genau|about|around|exactly)\s+)?(?:(?:einer\s+)?halben\s+stunde${NOT_WORD}|half\s+an\s+hour${NOT_WORD}|${amount(UNITS)}`
  + String.raw`(?:\.?\s*(?:(?:und|and)\s+)?${amount(UNITS + "|m")}${FURTHER_ENDS}|\s+(um|at)\s+(\d{1,2})(?::([0-5]\d))?(?:\s*(uhr)|\s*([ap])\.?m)?${NOT_WORD})?)`, "giu");

/** Pattern source: words that may state or repeat a time. */
export const TIMES = [
  SEVERAL, String.raw`eins|one|\p{L}*(?:sekunden?|minuten?|stunden?|wochen?|wochenenden?|monat(?:e[ns]?|s)?|jahr(?:e[ns]?|s)?)|(?:vor)?tag(?:e[ns]?|s)?|(?:second|minute|hour|day|week|weekend|month|year)s?`,
  String.raw`(?:mon|diens|donners|frei|sams|sonn)tag\p{L}*|mittwoch\p{L}*|(?:mon|tues|wednes|thurs|fri|satur|sun)days?`,
  "januar|februar|märz|april|mai|juni|juli|august|september|oktober|november|dezember|january|february|march|may|june|july|october|december",
  String.raw`\p{L}*(?:morgen|mittag|abend|nacht)s?|(?:mittag|abend|früh)\p{L}*|(?:recht)?zeitig|pünktlich|heute|today|tonight|tomorrow|morning|noon|afternoon|evening|night|midnight|early|breakfast|lunch\p{L}*|dinner|weihnachten|ostern|silvester|neujahr|christmas|easter`,
  String.raw`uhr|\p{L}*(?:halb|viertel)\p{L}*|half|quarters?|spät\p{L}*|bald|later|soon`,
  String.raw`nächst\p{L}*|kommend\p{L}*|jede\p{L}*|stündlich|täglich|wöchentlich|monatlich|regelmäßig|next|every|each|hourly|daily|weekly`,
].join("|");
// Whatever may state, shift, repeat, deny or take back a time.
const SUSPICIOUS = new RegExp(String.raw`${WORD}(?:\d|(?:${TIMES}|vor|vorm|vorher|vorab|zuvor|davor|bevor|ehe|nach|nachher|danach|nachdem|sobald|before|after|afterwards|earlier|until|till|hinterher|anschließend`
  + String.raw`|nicht|nie|niemals|kein\p{L}*|sondern|statt\p{L}*|not|never|no|instead|\p{L}+n['’]t|(?:do|wo|ca)nt|vergiss|erledigt|nee)${NOT_WORD})`, "iu");
// Behind days and weeks every such word may set the time of day, and a zone would move the clock.
const TIMING = new RegExp(String.raw`${WORD}(?:in|im|am|bei|beim|um|gegen|ab|bis|während|wenn|falls|als|seit|zum|zur|zu(?!\s+\p{L}+n${NOT_WORD})|at|by|on|during|when|while|once|as|first|(?:orts)?zeit|time|utc|gmt|[cemp][des]?t)${NOT_WORD}`, "iu");
// "danke für die Hilfe", "danke für die schnelle Hilfe", "thanks for calling him", but not "danke für die Info passt": what is thanked for is
// a single word, or two where the second is a German noun. A name directly behind it looks the same and does no harm.
const THANKED_FOR = String.raw`(?:fürs?|for)\s+(?:(?:all\s+)?(?:d\p{L}{2}|[dms]?eine?n?|eure?|your|the|all)\s+)?(?:\p{L}+ing\s+(?:me|us|him|her)|(?:(?-i:\p{Ll}+\s+(?=\p{Lu}))|(?:quick|great|kind)\s+)?\p{L}+)`;
// Behind thanks only these and a name: "danke dir", "thanks a lot, Tom", but not "danke passt schon". The count is limited because some words fit twice.
const THANKED = String.raw`(?:\s+(?:dir|euch|ihnen|dich|you|it|dafür|schon\s*mal|(?:noch|viel)mals?|vielmals|sehr|schön|much|(?:so|very)\s+much|a\s+(?:lot|million|bunch)|again|im\s+voraus|in\s+advance|herr|frau|(?:mein\p{L}?\s+)?(?:lieb\p{L}*|schatz)|mein\p{L}?\s+(?:beste|gute|freund)\p{L}*|mate|man|buddy|bro|guys`
  + String.raw`|an\s+(?:alle|dich|euch)|(?:aus|von|from)\s+(?-i:\p{Lu})\p{L}+|${THANKED_FOR})${NOT_WORD}){0,6}(?:\s+(?-i:\p{Lu})\p{L}*(?=\s*(?:$|[^\p{L}\s]|\n)))?`;
const THANKS = String.raw`${WORD}(?:(?:vielen|lieben|besten|tausend|herzlichen)\s+){0,2}(?:dank|danke|merci|thx|thanks|thank\s+you|cheers|appreciate|(?:(?:viele|liebe|beste|schöne)[nr]?\s+)?(?:gruß|grüße|küsse?)(?:,(?=\s+\p{L}+\s*$))?|[lv]g|mfg|ciao|tschüss|tschau|bye)${NOT_WORD}${THANKED}`;
// Only a capital letter makes the word behind a greeting a name: "lg Eva", but "lg passt" and "Cheers. Sorted" take something back.
const SIGNER = String.raw`(?-i:\p{Lu})\p{L}*${NOT_WORD}`;
// Words that change nothing about a request beside them.
const POLITENESS = new RegExp(String.raw`${THANKS}(?:\n\s*(?-i:\p{Lu})\p{L}*\s*$)?`
  + String.raw`|${WORD}(?:sei\s+(?:bitte\s+)?so\s+(?:lieb|nett|gut)|ach|oh|ups|oops|sorry|ok|okay|ja|yes|bitte|please|doch|und|and|dann|then|also|actually|hey|hallo|hi|moin|liebe[rs]?|dear|super|toll|klasse|prima|perfekt|cool|great|nice|perfect|awesome|das\s+war['’]?s|that['’]?s\s+(?:it|all)|(?:(?:das|es|that|it)\s+)?(?:wäre?|would\s+be)\s+(?:(?:echt|sehr|ganz|really|very)\s+)?\p{L}+)${NOT_WORD}`, "giu");
const HARMLESS = new RegExp(String.raw`https?:\/\/\S+|${WORD}(?:(?:gruß|grüße|lg),?\s+${SIGNER}|(?:gute[nr]?|good)\s+(?:morgen|tag|abend|nacht|morning|afternoon|evening|night)|(?:bis|see\s+you)\s+(?:später|bald|morgen|later|soon|tomorrow))${NOT_WORD}`, "giu");

// Requests with the verb in front ("erinnere mich ...") and with the verb at the end ("... erinnern"); not "ich erinnere mich".
const REQUEST = String.raw`(?:(?<!(?<!\p{L})ich\s)(?:${WORD}(?:erinner(?:e|n|st)?|weck\p{L}*)\s+(?:(?:du|ihr|sie)\s+)?(?:mich|uns)|${WORD}(?:sag|gib|schreib)\p{L}*\s+(?:mir|uns|bitte|bescheid)|${WORD}meld\p{L}*\s+dich)${NOT_WORD}|${WORD}(?:(?:erinnere|wecke)\s+dich|(?:remind|wake)\s+(?:me|us|you)|(?:tell|ping)\s+me|let\s+me\s+know`
  + String.raw`|erinnern|wecken|(?:erinnerst|weckst)(?!\s+(?:du|dich|mich|uns))|(?:erinnert|geweckt)\s+werd\p{L}*|be\s+(?:reminded|woken)|bescheid\s+(?:sagen|geben)|(?:eine[nr]?|an?)\s+(?:erinnerung|reminder|wecker|alarm|timer))${NOT_WORD})`;
const REQUESTS = new RegExp(REQUEST, "giu");
// Mere politeness, although it looks like a condition.
const IF_YOU_LIKE = new RegExp(String.raw`${WORD}(?:wenn|falls|sofern|if)(?:\s+(?:du|ihr|es|das|you|it|that)|['’]s)?(?:['’]?s|\s+(?:ist|is))?\s+(?:(?:mal|gerade|grad|kurz)\s+)?(?:(?:magst|kannst|willst|möchtest|könnt|geht|passt|möglich|machbar|ok|okay|possible|can|could|like|want|alright)(?:\s+(?:ist|wäre))?|(?:zeit|lust)\s+hast|dir\s+nichts\s+ausmacht|so\s+(?:lieb|nett|gut)\s+(?:bist|wärst|wärest))`
  + String.raw`(?=\s*(?:$|[,.;:!?)–—-]|(?:bitte|dann|please|erinner\p{L}*|weck\p{L}*|remind|wake|sag|in)${NOT_WORD}))|${WORD}(?:wenn|dass|if)\s+(?:du|you)(?:\s+(?:mich|mir|uns|bitte|could|would|please)${NOT_WORD})*\s*$`, "giu");
// Conjunctions that limit or branch, and what repeats a request. A topic with one of them is for the model or the user to settle.
const LIMITS = new RegExp(String.raw`${WORD}(?:oder|aber|nur|bis|außer|wenn|\p{L}*falls|sofern|solange|während|sowie|sollten?\s+\p{L}+|es\s+sei\s+denn|vorausgesetzt|angenommen|ausgenommen|(?:im|den)\s+falle?|unter\s+(?:der|einer)\s+(?:bedingung|voraussetzung)|bloß|lediglich|ggf|insofern|insoweit|so\s*(?:lange|weit)(?!\s*(?:$|[.,;:!?]))|ab(?!\s+(?:und|zu)${NOT_WORD})\s+\p{L}+`
  + String.raw`|or|but|only|except|unless|if|when|whenever|while|once|in\s+case|in\s+the\s+event|(?:as|so)\s+long\s+as|provided|assuming|given\s+that|on\s+(?:the\s+)?condition|depending\s+on|suppos(?:e|ing)|in\s+dem\s+(?:moment|augenblick)`
  // "at the (same) moment it rains" and "im Moment wo es regnet" limit, "at the moment", "im Moment unterwegs" and "I saw that a moment ago" do not.
  + String.raw`|(?:(?:the|that|this)\s+(?:very\s+)?(?:(?!an?\s)\p{L}+\s+)?(?:moment|instant)|(?:(?:at|by)\s+the(?:\s+(?!an?\s)\p{L}+)?|any)\s*time)(?=\s+(?!(?:please|ago)${NOT_WORD})[\p{L}\p{N}])|(?:moment|augenblick|zeitpunkt),?\s+(?:(?:wo|als|da)(?=\s)|(?:in|an|zu)\s+dem|de[rs])`
  // "what he should do" and "Tom should be back" limit nothing, "should the bus be late" does.
  + String.raw`|should\s+(?:it|he|she|they|we|you|i|(?-i:\p{Lu})\p{L}+)|(?<!${WORD}(?:i|we|you|he|she|it|they|who|what|that)\s+)should(?!\s+(?:be|have)${NOT_WORD})|(?:gerechnet|gezählt|counting|starting)\s+(?:ab|von|vom|from)`
  + String.raw`|immer|ständig|(?:an)?dauernd|laufend|constantly|wiederhol\p{L}*|\p{L}{3,}mals|(?:${SEVERAL}|hundert|tausend|paar|mehr)\s*mal|mehrfach|(?:several|multiple|many|few)\s+times|twice|repeatedly|(?:again|over)\s+and\s+(?:again|over)|keep)${NOT_WORD}`, "iu");
// Inside a topic without a comma these take the request back. In front ("Egal, erinnere mich ...") they do not.
const TAKEN_BACK = new RegExp(String.raw`${WORD}(?:egal|quatsch|scratch\s+that|forget\s+(?:it|that)|lass\s+(?:mal|es|gut|stecken)|${THANKS}(?:\s+\p{L}+)?\s+(?:passt|geht|klappt|reicht|hat|hab\p{L}*|ist|war|fertig|got|sorted|done|all\s+good|mein\s+fehler|my\s+(?:bad|mistake)))${NOT_WORD}`, "iu");
const POLITE = String.raw`(?:\s+(?:bitte|doch|mal|auch|unbedingt|gerne?|dann|noch\s*(?:ein)?mal|wieder|kurz|danke|please|then|again|up|thanks)${NOT_WORD})*`;
// The only shapes of a request PLUR1BUS sets a time for by itself: "<fillers> erinnere mich [DUE] <topic>", "erinnere mich [DUE]: <topic>" or "<fillers> [DUE] <topic> erinnern <topic>".
const DUE = "\u0000";
const WORDS = String.raw`[^,;:()–—…\u0000]+`;
const ITEM = String.raw`(?:(?:d(?:er|ie|as|en)|(?:m|k|s)?eine?n?|the|an?|my|some)\s+)?[^\s,;:()–—…]+`;
// "an der Haltestelle" is a place, not a topic.
const ABOUT = String.raw`(?:ans?(?!\s+(?:der|dem|(?:[mdsk]|unser)?eine[rm])${NOT_WORD})|wegen|für|to|about|that|for)${NOT_WORD}`;
const THINGS = String.raw`\s+${WORDS}(?:(?:,\s+${ITEM})+,?\s+(?:und|and)\s+${ITEM})?`;
const NAMED = String.raw`\s+(?:daran|dran|${ABOUT}(?:${THINGS})?)`;
const CLAUSE = String.raw`(?:\s+(?:daran|dran))?(?:,?\s+(?:dass|daß)\s+${WORDS}|,\s+(?:${WORDS}\s)?(?:zu\s+\p{L}+|\p{L}+zu\p{L}+)n)`;
const ASKS = [`${REQUEST}${POLITE}\\s+${DUE}${POLITE}(?:\\s+bescheid)?(${CLAUSE}|${NAMED}|:${THINGS})?`,
  `${DUE}${POLITE},?(${NAMED})?${POLITE}(?<!${WORD}(?:und|and|oder|or|zu))\\s+${REQUEST}${POLITE}(${CLAUSE}|${NAMED})?`,
].map(shape => new RegExp(`^([^,;:()–—…${DUE}]*?)${shape}${POLITE}\\s*$`, "iu"));
// "an den Müll und bleib dran", "an Gate B sein und wecken": only things belong to the topic, no second order.
const ANOTHER_ORDER = new RegExp(String.raw`^(?::|\s*ans?\s)[^]*\sund\s+(?!(?:ans?|d(?:er|ie|as|en)|\p{Ll}*eine?n?)\s|\p{Ll}+\s*$)\p{Ll}|^\s*ans?\s[^]*\s(?:tun|\p{Ll}+(?:en|ein))\s+und\s|\sbitte\s+ans?\s`, "u");
const GREETING = String.raw`^\s*(?:hallo|hey|hi|hello|moin|liebe[rs]?|dear|gute[nr]?\s+\p{L}+|good\s+\p{L}+|ok|okay|ja|yes|danke|thanks|please|bitte)\s+`;
// "Bernd, ...", "Hallo Bernd!" and "Hey Bernd erinnere mich ...": a single word is a name, or changes nothing.
const ADDRESS = new RegExp(String.raw`^\s*\p{L}+\s*$|${GREETING}\p{L}+\s*$`, "iu");
const GREETED = new RegExp(String.raw`${GREETING}\p{L}+\s*$`, "iu");
const SIGNATURE = new RegExp(String.raw`(?:${WORD}(?:viele|liebe|beste|schöne|best|kind)[nr]?\s+)?${WORD}(?:gruß|grüße|regards|cheers|[lv]g|mfg)(?:(?:\s*,?\s*|[.!]?\s*\n\s*)${SIGNER})?\s*$`, "iu");
const REASON = new RegExp(String.raw`^\s*(?:weil|denn|sonst|because|otherwise|or\s+else)${NOT_WORD}`, "iu");
/** Whoever names a reminder without asking for a new one may mean one that exists. */
const MENTIONS = new RegExp(String.raw`(?:erinnerung(?:en)?|benachrichtigung(?:en)?|weckrufe?s?|(?:reminder|timer|wecker|alarm|notification|countdown|wake-?\s?up\s+call)s?|${WORD}werden?\s[^.!?\n]{1,200}\s(?:erinnert|geweckt))${NOT_WORD}`, "iu");
/** An order to call something off, with its time in front of the verb or behind it: that time is when it would have been. "stop" and "drop" may be nouns. */
const CANCEL = String.raw`(?:cancel\p{L}*|delet\p{L}*|remov\p{L}*|skip|forget|ignor\p{L}*|(?:stop|drop)(?=\s+(?:the|my|our|this|that|all|every|any)\s)|(?:lösch|gelöscht|streich|stornier|stopp|gestoppt)\p{L}*|entfern(?:e|en|st)?|absag\p{L}*|abgesagt|abbestell\p{L}*)${NOT_WORD}`;
const CANCELS = new RegExp(`${WORD}${CANCEL}`, "iu");
const FILLERS = new RegExp(String.raw`${WORD}(?:i['’]d|daran|dran|das|es|dies|hier|mal|auch|unbedingt|kurz|gerne?|du|ich|mich|mir|uns|will|möchte|werden?|bescheid|kannst|könntest|würdest|magst|machen|tun|it|this|that|again|nochmal|you|me|us|i|want|be|can|could|would|do|up|to|about|of|an|(?:make|be)\s+sure|need|like|have|should|shall|will|just|for|so|aber|but|nur|einfach|sollst|musst|soll|darf|dich|euch|(?:können|könnten|würden)\s+sie|hätte|brauch\p{L}*|bräuchte|(?:stell|setz|mach)e?|gib|set|give)${NOT_WORD}`, "giu");

const CANCELS_BEHIND = new RegExp(String.raw`^\s*(?:(?:bitte|please|wieder|auch|gerne?|doch|mal|nun|jetzt|kann|kannst|ist|sind|wird|wurde|hat|can|could|should|is|was|has|been|be|du|man|ich|you|i)\s+)*${CANCEL}`, "iu");
const CALLS_OFF = new RegExp(String.raw`${WORD}sag(?:e|st)?\s[^\u0000]{1,100}\u0000\s*(?:(?:bitte|doch|mal|wieder)\s+)*ab${NOT_WORD}`, "iu");
const ADVERBS = String.raw`(?:\s+(?:just|also|then|actually|again|do))*`;
const I_WILL = String.raw`(?:i|we)(?:['’]d|${ADVERBS}\s+(?:will|would|shall|should|can|could))${ADVERBS}`;
/** In front of the reminder itself: a question whether to set one, or a statement or question about one that exists. "Can I have a reminder ..." asks for one. */
const ASKS_BACK = new RegExp(String.raw`${WORD}(?:(?:do|did|should|shall|will|would)\s+(?:i|we)|do\s+you|(?:soll(?:en|ten?)?|werden?|brauch(?:en?)?)\s+(?:ich|wir)|(?:ich|wir)\s+werden?|ich\s+(?:stell|setz|mach)e?|(?:stell|setz|mach)e?\s+ich|have\s+(?:i|you|we)|(?<!${WORD}(?:can|could|may|might)\s+)(?:i|you|we)${ADVERBS}\s+have(?!\s+to${NOT_WORD})|(?<!${WORD}(?:can|could|will|would|sure)\s+)(?:i|you|we)${ADVERBS}\s+set|${I_WILL}(?:\s+(?:have(?!\s+to${NOT_WORD})|set)|(?=\s*$)))${NOT_WORD}`, "iu");

// Without a topic up to two words behind thanks are none either: "In 10 Minuten, danke passt", "..., thanks tom". They are one right before the
// duration, where no punctuation parts the thanks from the plan ("In 2 Stunden Grüße ausrichten", "In 2 days: thank you notes"), and where they name a task.
const PARTED = String.raw`(?<=(?:^|\n|[^\p{L}\p{N}\s:"„“”»«${DUE}])\s*(?:(?:ja|yes|ok|okay|oh|super|toll|prima|perfekt|cool|great|perfect|und|and|danke|thanks)\s+){0,3})`;
const NO_TASK = String.raw`(?![^\S\n]+(?:an|(?:\p{L}+\s+)?(?:sag|\p{L}*(?:schreib|schick|send|richt|stell|bring))en|(?-i:\p{Lu}\p{L}*\s+\p{Ll}+en))${NOT_WORD})`;
const LOOSE_THANKS = new RegExp(String.raw`${PARTED}${THANKS}${NO_TASK}(?:[^\S\n]+\p{L}+){0,2}(?:\n\s*\p{L}+\s*$|(?=[^\S\n]*(?:$|\n|[^\p{L}\s${DUE}])))|${THANKS}\n\s*\p{L}+\s*$`, "giu");

/** @returns {boolean} Whether a text says anything beside durations, requests, politeness and words that only point elsewhere. */
export const addsWords = text => /\p{L}{2,}/u.test(text.replace(DURATION, " ").replace(REQUESTS, " ").replace(POLITENESS, " ").replace(FILLERS, " "));

/** @returns {boolean} The same, but a few words behind thanks are no topic either. */
export const hasContent = text => addsWords(text.replace(DURATION, DUE).replace(LOOSE_THANKS, " ").replaceAll(DUE, " "));

/** @returns {{from: number, to: number}[]} Where a text asks for a reminder or offers one. */
export const requestsIn = text => [...text.matchAll(REQUESTS)].map(({ 0: found, index }) => ({ from: index, to: index + found.length }));

// A full stop behind these ends no sentence, except behind a unit of time when a capital letter follows ("in 10 Min. Danach ...").
const ABBREVIATION = /(?<![\p{L}\p{N}])(?:(min|std|sek|hr|hrs|sec)|stk|dr|prof|mr|mrs|ms|nr|str|tel|ca|bzw|usw|etc|evtl|ggf|inkl|zzgl|vgl|bspw|max|mind|e\.g|i\.e|[ap]\.m|\p{L}|\d{1,2})$/iu;

/** @returns {{from: number, to: number}[]} The sentences of a text, in order and without gaps. */
export function sentencesOf(text) {
  const sentences = [];
  let from = 0;
  for (const { 0: mark, index } of text.matchAll(/[.!?]+(?:\s+|$)|\n+|$/gu)) {
    const to = index + mark.length;
    const abbreviation = to < text.length && /^\.\s/.test(mark) && ABBREVIATION.exec(text.slice(Math.max(from, index - 12), index));
    if (to === from || (abbreviation && !(abbreviation[1] && /^\p{Lu}/u.test(text.slice(to, to + 2))))) continue;
    sentences.push({ from, to });
    from = to;
  }
  return sentences;
}

const bare = text => text.replace(POLITENESS, " ").replace(/[^\p{L}\p{N}\u0000]+/gu, " ").trim();
const isFiller = text => !bare(text.replace(/(?<!\p{L})(?:wenn|if)(?=\s+(?:du|you)(?!\p{L}))/iu, " ").replace(POLITENESS, " ").replace(FILLERS, " "));

/** @returns {boolean} Whether text beside a request may stand there whatever it says: no question, heading, quote, limit or second request. */
const isAside = text => !/[?:()"„“”»«…–—\n\u0000]|\.{2}/u.test(text) && !LIMITS.test(text) && !requestsIn(text).length;

/** Whether a message is a request with its duration and topic, beside greetings, politeness and thanks. In front any words may stand that are
 * parted from it, behind it only one reason: free text cannot be judged by a list of phrases. Words joined by a comma may still be a condition
 * ("Kommt Tom heim, erinnere mich ..."), which a model can tell from a statement ("Der Kuchen ist im Ofen, erinnere mich ...").
 * @returns {"sure"|"assumed"|"open"} */
function requestCertainty(text, { index, end }, offered) {
  if (text.length > 1000) return "open";
  const message = `${text.slice(0, index)}${DUE}${text.slice(end).replace(/^\.(?=\s+\p{Ll})/u, "")}`.replace(/[:;]-?[()DP]+(?=\s|$)/gu, " ").replace(SIGNATURE, " ").replace(HARMLESS, " ")
    .replace(IF_YOU_LIKE, " ").replace(/(?<=\s(?:möchte|will)),?\s+dass(?=\s+du\s)/iu, " ").replace(/\s[-–—]+\s/gu, " –, ");
  const sentences = sentencesOf(message).map(({ from, to }) => message.slice(from, to)).filter(sentence => bare(sentence));
  const trimmed = part => part.replace(/[^\p{L}\p{N}\u0000]+$/u, "");
  if (sentences.length > 1 && /!\s*$/.test(sentences[0]) && ADDRESS.test(trimmed(sentences[0]))) sentences.shift();
  const asking = sentences.findIndex(sentence => sentence.includes(DUE));
  const clauses = trimmed(sentences[asking]).split(",");
  while (!bare(clauses.at(-1))) clauses.pop();
  const behind = sentences.slice(asking + 1);
  if (!behind.length && clauses.length > 1 && REASON.test(clauses.at(-1))) behind.push(clauses.pop());
  if (behind.length > 1 || behind.some(reason => !REASON.test(reason) || reason.includes(",") || !isAside(trimmed(reason).replace(REASON, "")))) return "open";
  if (!asking && ADDRESS.test(trimmed(clauses[0])) && !LIMITS.test(clauses[0])) clauses.shift();
  const first = clauses.findIndex(clause => clause.includes(DUE) || requestsIn(clause).length);
  const joined = clauses.slice(0, first).join(",");
  const front = [...sentences.slice(0, asking), joined].join(" ");
  const request = trimmed(clauses.slice(first).join(","));
  // "Meeting. In 2 hours, remind me ...": the time may be that of the meeting.
  if (!isFiller(front) && /^[^\u0000]*\u0000\s*,/u.test(request) && !requestsIn(request.split(DUE, 1)[0]).length) return "open";
  const plain = ASKS.some(shape => {
    const [found, lead, ...topics] = shape.exec(request) ?? [];
    return found !== undefined && (isFiller(lead) || GREETED.test(lead)) && (offered || !ASKS_BACK.test(lead))
      // Politeness between request and topic may hold the thanks: "... erinnern danke für die Info passt".
      && !TAKEN_BACK.test(request) && !topics.some(topic => topic && [LIMITS, ANOTHER_ORDER].some(pattern => pattern.test(topic)))
      // "Ich koche, dann erinnere mich in ...": the time may count from there.
      && (isFiller(front) || (isAside(front) && !/(?<!\p{L})(?:dann|then)(?!\p{L})/iu.test(lead)));
  });
  return !plain ? "open" : isFiller(joined) ? "sure" : "assumed";
}

/** Whether the sentence with a duration names a reminder or calls something off at that time. */
function mayExist(text, { index, end }) {
  const sentence = sentencesOf(text).findLast(({ from }) => from <= index);
  const [before, after] = [text.slice(sentence.from, index), text.slice(end, sentence.to)];
  return MENTIONS.test(text) || CANCELS.test(before) || (!isFiller(before) && CANCELS_BEHIND.test(after)) || CALLS_OFF.test(`${before}${DUE}${after}`);
}

/** All relative durations of a text. `minutes` come on top of `days`, `clock` counts from midnight, `readable` means understood to its end.
 * @returns {{days: number, minutes: number, clock: number|null, literal: string, index: number, end: number, readable: boolean}[]} */
export function durationsIn(text) {
  return [...text.matchAll(DURATION)].flatMap(match => {
    const [literal, digits, word, unitName, moreDigits, moreWord, moreUnit, preposition, hourText, minuteText, uhr, meridiem] = match;
    const amountOf = (number, name) => number === undefined ? AMOUNTS.get(name.toLowerCase()) : Number(number.replace(",", "."));
    const unit = MINUTES[unitName?.toLowerCase()] ?? 30;
    const total = (unitName ? amountOf(digits, word) : 1) * unit;
    const smaller = moreUnit ? MINUTES[moreUnit.toLowerCase()] ?? 1 : 0;
    const more = moreUnit ? smaller * amountOf(moreDigits, moreWord) : 0;
    if (total + more > 5e9) return []; // Farther ahead is no date any more.
    const days = unit >= DAY && Number.isInteger(total / DAY) ? total / DAY : 0;
    let clock = null;
    // "1.000" is a thousand for some and one for others.
    let readable = smaller < unit && ![digits, moreDigits].some(number => /[.,]\d{3}$/.test(number));
    if (preposition) {
      const hour = Number(hourText);
      clock = (meridiem ? hour % 12 + (meridiem.toLowerCase() === "p" ? 12 : 0) : hour) * 60 + Number(minuteText ?? 0);
      readable = days > 0 && (meridiem ? /^at$/i.test(preposition) && hour >= 1 && hour <= 12 : hour < 24 && Boolean(uhr || minuteText));
    }
    return [{ days, minutes: more + (days ? 0 : total), clock, literal, index: match.index, end: match.index + literal.length, readable }];
  });
}

/** The first relative duration of a message. Its time is `open` unless it explains every trace of time in the message, and the message is a
 * plain request or a plan that names no reminder and calls nothing off; then the model or the user has to settle it. An `assumed` time holds
 * where no model answers.
 * @param {string} text
 * @param {{offered?: boolean}} [opts] Whether the assistant wrote the text: its "Should I remind you ...?" is an offer, that of the user a question.
 * @returns {(ReturnType<typeof durationsIn>[number] & {certainty: "sure"|"assumed"|"open"})|null} */
export function findRelativeReminder(text, { offered = false } = {}) {
  const [span, another] = durationsIn(text);
  if (!span) return null;
  const rest = `${text.slice(0, span.index)} ${text.slice(span.end)}`.replace(HARMLESS, " ");
  const explained = span.readable && !another && !SUSPICIOUS.test(rest) && !(span.days && TIMING.test(rest));
  return { ...span, certainty: !explained ? "open" : requestsIn(text).length ? requestCertainty(text, span, offered) : mayExist(text, span) ? "open" : "sure" };
}

/** @returns {(ms: number, withWeekday?: boolean) => string} Formats timestamps as ISO wall time of a zone, by default that of the process. */
export function timeFormatter(timeZone) {
  const calendar = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "longOffset",
  });
  const weekday = new Intl.DateTimeFormat("de-DE", { timeZone, weekday: "long" });
  return (ms, withWeekday = false) => {
    const parts = Object.fromEntries(calendar.formatToParts(ms).map(({ type, value }) => [type, value]));
    const offset = parts.timeZoneName.slice(3) || "+00:00";
    const iso = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
    return withWeekday ? `${weekday.format(ms)} ${iso}` : iso;
  };
}

/** Null for a time that has passed or lies more than 400 days ahead. */
export function asFuture(utc, now) {
  return utc > now && utc - now <= 400 * DAY_MS ? utc : null;
}

/** All instants at which the zone shows a wall time. Around a clock change these can be none, one or two. */
function instantsAt(wall, localTime) {
  const wallMs = Date.parse(wall + "Z");
  const offsets = new Set([-DAY_MS, 0, DAY_MS].map(delta => localTime(wallMs + delta).slice(-6)));
  return [...offsets].map(offset => Date.parse(wall + offset)).filter(utc => localTime(utc).startsWith(wall)).sort((a, b) => a - b);
}

/** The next instant at which the zone shows a date (UTC midnight) and a clock (HH:MM), or null. */
export function wallTime(date, clock, now, localTime) {
  return asFuture(instantsAt(`${date.toISOString().slice(0, 10)}T${clock}:00`, localTime).find(utc => utc > now), now);
}

/** When a duration is due. Days and weeks count on the calendar of the zone, hours and minutes on the clock.
 * @returns {number|null} Null when the clock time does not exist on that day. */
export function relativeReminderAt({ days, minutes, clock }, now, localTime) {
  if (!days) return now + minutes * 60_000;
  const local = localTime(now);
  const date = new Date(Date.parse(local.slice(0, 10) + "T00:00:00Z") + days * DAY_MS);
  if (clock !== null) {
    const two = value => String(value).padStart(2, "0");
    return wallTime(date, `${two(Math.floor(clock / 60))}:${two(clock % 60)}`, now, localTime);
  }
  // The same time of day, unless that day skips it; then 24 hours a day come closest.
  const [day] = date.toISOString().split("T");
  const same = instantsAt(day + local.slice(10, 19), localTime)[0];
  return (same === undefined ? now + days * DAY_MS : same + now % 1000) + minutes * 60_000;
}
