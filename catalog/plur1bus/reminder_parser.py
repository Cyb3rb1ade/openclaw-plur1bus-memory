"""Bounded, local reading of explicit German and English reminder requests."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import re
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


@dataclass(frozen=True)
class ReminderRequest:
    """One literal user request. A bare request has no locally authorized time."""

    text: str
    due_at: int | None = None
    instant: str | None = None


HORIZON_MS = 5 * 366 * 86_400_000
_INSTANT = re.compile(r"\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:\.\d{1,6})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)\b")
_ENVELOPE = re.compile(r"^\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) \d{4}-\d\d-\d\d \d\d:\d\d [^]\n]{1,20}\]\s*")
_NUDGE = re.compile(r"<reminder-nudge\b[^>]*>.*?</reminder-nudge>", re.I | re.S)
_DAY = 1440
_UNITS = {
    1: "minute minuten minutes min mins",
    15: "viertelstunde",
    45: "dreiviertelstunde",
    60: "stunde stunden std h hr hrs hour hours",
    _DAY: "tag tage tagen day days d",
    7 * _DAY: "woche wochen week weeks",
}
_MINUTES = {unit: value for value, names in _UNITS.items() for unit in names.split()}


def _numbers() -> dict[str, Decimal]:
    german = "ein zwei drei vier fünf sechs sieben acht neun zehn elf zwölf dreizehn vierzehn fünfzehn sechzehn siebzehn achtzehn neunzehn".split()
    english = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split()
    values = {word: Decimal(i) for words in (german, english) for i, word in enumerate(words, 1)}
    values.update(dict.fromkeys("eine einer einem einen a an".split(), Decimal(1)))
    tens = zip("zwanzig dreißig vierzig fünfzig sechzig".split(), "twenty thirty forty fifty sixty".split())
    for index, (de, en) in enumerate(tens, 2):
        base = index * 10
        values[de] = values[en] = Decimal(base)
        for i, (de_one, en_one) in enumerate(zip(german[:9], english[:9]), 1):
            for word in (de_one + "und" + de, en + " " + en_one, en + "-" + en_one):
                values[word] = Decimal(base + i)
    values.update(anderthalb=Decimal("1.5"), eineinhalb=Decimal("1.5"), zweieinhalb=Decimal("2.5"))
    return values


_NUMBERS = _numbers()
_QUANTITY = r"(?:(\d{1,7}(?:[.,]\d{1,2})?)\s*|(" + "|".join(_NUMBERS) + r")\s+)"
_UNIT = "|".join(_MINUTES)
_DURATION = re.compile(r"\bin\s+(?:(?:ca\.?|etwa|ungefähr|genau|about|around|exactly)\s+)?"
                       r"(?:(?:einer\s+)?halben?\s+stunde|half\s+an\s+hour|" + _QUANTITY +
                       r"(" + _UNIT + r"))\b", re.I)
_MORE = re.compile(r"\s+(?:(?:und|and)\s+)?" + _QUANTITY + r"(" + _UNIT + r"|m)\b", re.I)
_CLOCK = re.compile(r"\s+(at|um)\s+(\d{1,2})(?::([0-5]\d))?(?:\s*(uhr)|\s*([ap])\.?m\.?)?(?![\w:])", re.I)


def _amount(match: re.Match) -> tuple[int, Decimal]:
    digits, word, unit = match.groups()
    if not unit:
        return 30, Decimal(30)
    if (unit.lower() not in _MINUTES and unit.lower() != "m") or (word and word.lower() not in _NUMBERS):
        raise ValueError("unrecognized duration")
    size = _MINUTES.get(unit.lower(), 1)
    quantity = Decimal(digits.replace(",", ".")) if digits else _NUMBERS[word.lower()]
    return size, quantity * size


def _end(match: re.Match) -> int:
    """The period after 'Min.' or 'Std.' belongs to the duration."""
    end = match.end()
    if (match.group(3) or "").lower() in {"min", "mins", "std", "hr", "hrs"} and match.string[end:end+1] == ".":
        return end + 1
    return end


def _relative(text: str, match: re.Match, now_ms: int, zone: str) -> tuple[int, int] | None:
    size, minutes = _amount(match)
    end = _end(match)
    if minutes <= 0 or minutes * 60_000 > HORIZON_MS:
        return None
    days = int(minutes / _DAY) if size >= _DAY and not minutes % _DAY else 0
    extra = _MORE.match(text, end)
    clock = _CLOCK.match(text, end)
    if extra:
        next_size, more = _amount(extra)
        if next_size >= size or more <= 0:
            return None
        minutes += more
        end = _end(extra)
    if clock and not days:
        return None
    if not days:
        return now_ms + int(minutes * 60_000), end

    # Whole days/weeks keep local wall time. Smaller units are elapsed minutes.
    local = datetime.fromtimestamp(now_ms / 1000, ZoneInfo(zone))
    target = (local + timedelta(days=days)).replace(fold=0)
    if clock:
        preposition, hour, minute, uhr, suffix = clock.groups()
        h = int(hour)
        if suffix:
            if not 1 <= h <= 12 or preposition.lower() != "at":
                return None
            h = h % 12 + (12 if suffix.lower() == "p" else 0)
        elif h > 23 or not (uhr or minute):
            return None
        target = target.replace(hour=h, minute=int(minute or 0), second=0, microsecond=0)
        end = clock.end()
    # fold=0 chooses the first occurrence in autumn. A missing explicit spring
    # time has no solution. An implicit one falls back to 24 elapsed hours/day.
    if target.astimezone(timezone.utc).astimezone(local.tzinfo) != target:
        if clock:
            return None
        return now_ms + int(minutes * 60_000), end
    return round(target.timestamp() * 1000) + int((minutes - days * _DAY) * 60_000), end


# Reject a second time, shift, condition, recurrence, refusal or retraction.
# Restrict the order itself independently so that advice and quoted examples
# cannot become commands by just containing an imperative.
_LIMIT = re.compile(
    r"\d|\b(?:wenn|falls|sofern|sobald|solange|während|ausser|außer|vorausgesetzt|es sei denn|es sei den|"
    r"im moment wo|in dem moment|unter der bedingung|gegebenenfalls|ggf|nicht|nee|nie|nein|kein\w*|"
    r"bis|nur|ab|oder|aber|sondern|statt\w*|davor|danach|vorher|nachher|bevor|ehe|nachdem|früher|später|"
    r"if|when|unless|once|while|before|after|except|until|till|only|or|but|not|no|never|instead|\w+n['’]t|"
    r"provided|in case|depending on|assuming|should|as long as|from now|starting|"
    r"jeden?|jede\w+|täglich|wöchentlich|stündlich|wiederhol\w*|mehrfach|\w{3,}mals?|immer|"
    r"every|each|weekly|daily|hourly|repeatedly|twice|multiple times|"
    r"heute|morgen|übermorgen|heuteabend|nachmittag\w*|abend\w*|nächste\w*|bald|heut\w*|"
    r"tonight|tomorrow|today|morning|noon|afternoon|night|next|soon|later|"
    r"(?:mon|diens|donners|frei|sams|sonn)tag\w*|mittwoch\w*|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|"
    r"uhr|utc|gmt|[ecmp][ds]?t|mes?z|(?:second|minute|hour|day|week|month|year)s?|"
    r"sekunde[n]?|minuten?|stunden?|tage?n?|wochen?|monate?|jahre?|"
    r"erledigt|abbrechen|vergiss|quatsch|egal|lass (?:mal|es|gut|stecken)|schon gemacht|"
    r"passt(?: schon)?|geht schon|hat sich|fertig|scratch that|forget (?:it|that)|never mind|nevermind|"
    r"undo that|abort|disregard|rückgängig|zurücknehmen|streich(?:e)? das|stornier(?:e)? das|"
    r"cancel (?:that|it|the reminder)|done|sorted|all good|my mistake|leave it)\b", re.I,
)
_POLITE = r"(?:(?:bitte|please|doch|mal|kurz|gerne|noch einmal|nochmal|danke|thanks)\s+){0,3}"
_ORDER = (r"(?:erinnere? mich|erinnern sie mich|wecke? mich|sag(?:e)? mir|gib mir|remind me|notify me|"
          r"wake me(?: up)?|tell me|ping me|let me know|set (?:a reminder|an alarm))")
_PREFIX = r"(?:(?:can|could|will|would) you |(?:kannst|könntest|würdest) du (?:mich|mir) )?"
_FRONT = re.compile(_POLITE + _PREFIX + _POLITE + _ORDER + " " + _POLITE + r"\x00(?: bescheid)?", re.I)
_BACK = re.compile(_POLITE + _PREFIX + _POLITE + r"\x00,? " + _POLITE +
                   r"(?:(?:an(?:s)? [^.!?;]*?|daran|dran) )?"
                   r"(?:erinnern|wecken|bescheid (?:sagen|geben)|" + _ORDER + r")\b", re.I)
_NOUN = re.compile(_POLITE + r"(?:ich (?:brauche|möchte|will) \x00 (?:eine erinnerung|geweckt werden|erinnert werden)"
                   r"|i (?:need|want) a reminder \x00)\b", re.I)
_TOPIC = re.compile(r"(?:(?: (?:bitte|please|danke|thanks|noch einmal|nochmal|again)){0,2})"
                    r"(?: (?:an|ans|daran|dran|wegen|für|to|about|that|for)\b.*|: .+|, (?:dass |daß |danke\b|thanks\b|.*zu\w*n\b).*)?", re.I)
_BARE = re.compile(_POLITE + r"(?:remind me|erinnere? mich)[.!?]?", re.I)
_OTHER_REQUEST = re.compile(_ORDER + r"|\b(?:erinnerung|reminder|wecker|alarm|erinnern|wecken)\b", re.I)
_CLOSING = re.compile(r"(?:(?:vielen |lieben |besten )?dank(?:e)?|thank you(?: so much)?|thanks|bye|bis später|tschüss)"
                      r"(?: (?-i:[A-ZÄÖÜ]\w*))?[.!?]*$", re.I)


def _explicit_request(masked: str, *, iso: bool) -> bool:
    masked = re.sub(r"^(?:hallo|hey|hi|hello|moin|guten morgen|good morning)(?: \w+)?,\s*", "", masked, flags=re.I)
    masked = re.sub(r"^(?:guten morgen|good morning|hallo|hi|hello)[!.]\s*", "", masked, flags=re.I)
    masked = re.sub(r"\b(?:Dr|Prof|Mr|Mrs|Ms)\.", "title", masked)
    masked = re.sub(r"(?:[.!?]+ |, )" + _CLOSING.pattern, "", masked, flags=re.I)
    if _LIMIT.search(re.sub(r"\bnoch einmal\b", "", masked, flags=re.I)) or ";" in masked:
        return False
    if re.search(r"[,–—-]\s*(?:actually |please |bitte |doch )?(?:cancel|abort|abbruch|stornier\w*)\b", masked, re.I):
        return False
    if re.search(r"\b(?:an (?:der|dem)|und (?:mich )?(?:ans?|wecken|erinnern)|und \w+ wecken|sein bitte an)\b",
                 masked, re.I):
        return False
    sentences = re.split(r"[.!?]+\s+", masked.rstrip(" .!?"))
    if len(sentences) > 2 or "\x00" not in sentences[-1]:
        return False
    if len(sentences) == 2 and (" " not in sentences[0] or _OTHER_REQUEST.search(sentences[0]) or re.search(
        r"\b(?:example|suppose|imagine|translate|beispiel|übersetz\w*|angenommen|zitat|quoted?)\b", sentences[0], re.I
    )):
        return False
    request = sentences[-1]
    if iso and request.endswith(" \x00"):
        # An absolute timestamp can also follow the named topic.
        leading = re.match(_POLITE + _PREFIX + _POLITE + _ORDER + r"(?= (?:to|an|about|for)\b)", request, re.I)
        if leading:
            request = request[:leading.end()] + " \x00" + request[leading.end():-2]
    for pattern in (_FRONT, _BACK, _NOUN):
        match = pattern.match(request)
        if match:
            topic = request[match.end():]
            return bool(_TOPIC.fullmatch(topic)) and not _OTHER_REQUEST.search(topic)
    return False


def parse_reminder_request(user: str, *, now_ms: int, zone: str = "Europe/Berlin") -> ReminderRequest | None:
    """Read one explicit order and time, never a time supplied by another role."""
    if not isinstance(user, str) or len(user) > 4000 or "\x00" in user:
        return None
    text = _ENVELOPE.sub("", _NUDGE.sub("", user).strip()).strip()
    if not text or len(text) > 1000 or "\n" in text or "<reminder-nudge" in text.lower():
        return None
    if _BARE.fullmatch(text):
        return ReminderRequest(text)
    literal = _INSTANT.search(text)
    relative = _DURATION.search(text)
    if bool(literal) == bool(relative):
        return None
    try:
        if literal:
            start, end = literal.span()
            prefix = re.sub(r"\b(?:at|on|am|um|für|for)\s+$", "", text[:start], flags=re.I)
            due = int(datetime.fromisoformat(literal.group()).timestamp() * 1000)
        else:
            parsed = _relative(text, relative, now_ms, zone)
            if not parsed:
                return None
            due, end = parsed
            prefix = text[:relative.start()]
    except (ValueError, ZoneInfoNotFoundError, OverflowError, TypeError):
        return None
    masked = " ".join((prefix + "\x00" + text[end:]).split())
    if not now_ms < due <= now_ms + HORIZON_MS or not _explicit_request(masked, iso=bool(literal)):
        return None
    return ReminderRequest(text, due, literal.group() if literal else None)
