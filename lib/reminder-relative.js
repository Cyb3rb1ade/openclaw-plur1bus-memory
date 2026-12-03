const NUMBER_WORDS = [
  "ein eine einer einem einen a an one", "zwei two", "drei three", "vier four",
  "fünf five", "sechs six", "sieben seven", "acht eight", "neun nine", "zehn ten",
  "elf eleven", "zwölf twelve",
];
const AMOUNTS = new Map(NUMBER_WORDS.flatMap((words, index) => words.split(" ").map(word => [word, index + 1])));
const MINUTES = {
  minuten: 1, minute: 1, minutes: 1, min: 1,
  stunden: 60, stunde: 60, hours: 60, hour: 60, std: 60, h: 60,
  tagen: 1440, tage: 1440, tag: 1440, days: 1440, day: 1440, d: 1440,
  wochen: 10080, woche: 10080, weeks: 10080, week: 10080,
};
const HALF_HOUR = /(?<![\p{L}\p{N}])in\s+(?:(?:einer\s+)?halben\s+stunde|half\s+an\s+hour)(?![\p{L}\p{N}])/iu;
const DURATION = new RegExp(
  String.raw`(?<![\p{L}\p{N}])in\s+(?:(\d+)\s*|(${[...AMOUNTS.keys()].join("|")})\s+)(${Object.keys(MINUTES).join("|")})(?![\p{L}\p{N}])`,
  "giu",
);

/** Find an explicit relative duration, retaining the original wording.
 * @param {string} text Message text
 * @returns {{minutes: number, literal: string, evidence: string}|null}
 */
export function findRelativeReminder(text) {
  const half = text.match(HALF_HOUR);
  if (half) {
    const evidence = /stunde/iu.test(half[0]) ? "in einer halben Stunde" : "in half an hour";
    return { minutes: 30, literal: half[0], evidence };
  }
  for (const [literal, digits, word, rawUnit] of text.matchAll(DURATION)) {
    const unit = rawUnit.toLowerCase();
    const amount = digits === undefined ? AMOUNTS.get(word.toLowerCase()) : Number(digits);
    if (Number.isSafeInteger(amount)) {
      return { minutes: amount * MINUTES[unit], literal, evidence: `in ${amount} ${unit}` };
    }
  }
  return null;
}
