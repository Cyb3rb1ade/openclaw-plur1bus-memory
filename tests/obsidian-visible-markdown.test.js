import { test } from "node:test";
import assert from "node:assert/strict";
import { visibleSourceEntries, visibleSourceLines } from "../lib/obsidian/visible-markdown.js";

// Table-driven specification tests for docs/obsidian-visible-markdown.md
// (CommonMark 0.31.2 + GFM task lists + Obsidian `%%` comments, rules P1–P9).
const CASES = [
  {
    id: "N30-4-3",
    rule: "SF-6, keep source whitespace in list markers",
    input: "-\t[ ] Plan\n-   [ ] Sitzung",
    expected: ["-\t[ ] Plan", "-   [ ] Sitzung"],
    expectedOmit: ["-\t[ ] Plan", "-   [ ] Sitzung"],
    listItemStarts: [true, true],
  },
  // ── Verbatim reproductions from review rounds 11 and 14–19 ──────────────────
  {
    id: "R11-W9",
    rule: "P3, P4, P6, P7, P8 (fences, indented code, comments, TODO compounds, numbered boxes)",
    input: [
      "```md", "- [ ] sample", "```",
      "~~~~", "TODO: sample", "~~~~",
      "    - [ ] code",
      "<!--", "TODO: hidden", "-->",
      "%%", "TODO: private", "%%",
      "TODO-Liste",
      "1. [ ] report",
      "2) [ ] reply",
    ].join("\n"),
    expected: ["TODO-Liste", "1. [ ] report", "2) [ ] reply"],
    expectedOmit: ["TODO-Liste", "1. [ ] report", "2) [ ] reply"],
    listItemStarts: [false, true, true],
  },
  {
    id: "V4-4a",
    rule: "P2 (multiline inline code hides example TODO line, review14-t4)",
    input: [
      "Beispiel: `Anfang",
      "TODO: Nur ein Beispiel",
      "Ende`",
      "",
      "- [ ] Pat anrufen",
    ].join("\n"),
    expected: ["Beispiel: `Anfang TODO: Nur ein Beispiel Ende`", "- [ ] Pat anrufen"],
    expectedOmit: ["Beispiel:", "- [ ] Pat anrufen"],
    listItemStarts: [false, true],
  },
  {
    id: "V4-4b",
    rule: "P1, P2 (inline code shields literal `<!--`, review14-t4)",
    input: [
      "Das Zeichen `<!--` eröffnet einen Kommentar.",
      "- [ ] Echte Aufgabe",
    ].join("\n"),
    expected: ["Das Zeichen `<!--` eröffnet einen Kommentar.", "- [ ] Echte Aufgabe"],
    expectedOmit: ["Das Zeichen   eröffnet einen Kommentar.", "- [ ] Echte Aufgabe"],
  },
  {
    id: "N15-4-3a",
    rule: "P2, P7 (unmatched backtick before fenced code block, review15-t4)",
    input: [
      "Hinweis zum Zeichen `:",
      "```sh",
      "echo `ok`",
      "TODO: Beispiel im Codeblock",
      "```",
      "- [ ] Echte Aufgabe",
    ].join("\n"),
    expected: ["Hinweis zum Zeichen `:", "- [ ] Echte Aufgabe"],
    expectedOmit: ["Hinweis zum Zeichen `:", "- [ ] Echte Aufgabe"],
  },
  {
    id: "N15-4-3b",
    rule: "P2, P8 (unmatched backtick directly before list item, review15-t4)",
    input: [
      "Einzelnes Backtick ` vor Liste",
      "- [ ] `config.json` prüfen",
    ].join("\n"),
    expected: ["Einzelnes Backtick ` vor Liste", "- [ ] `config.json` prüfen"],
    expectedOmit: ["Einzelnes Backtick ` vor Liste", "- [ ]   prüfen"],
  },
  {
    id: "N15-4-3c",
    rule: "P2, P7 (triple-backtick inline code with backtick in rest is not a fence, review15-t4)",
    input: [
      "```inline `code` ```",
      "- ```TODO: x```",
      "- [ ] Aufgabe nach Dreifach-Inline",
    ].join("\n"),
    expected: ["```inline `code` ```", "- ```TODO: x```", "- [ ] Aufgabe nach Dreifach-Inline"],
    expectedOmit: ["- [ ] Aufgabe nach Dreifach-Inline"],
  },
  {
    id: "N16-4-1a",
    rule: "P2, P8 (unmatched backtick before multiline list item, review16-t4)",
    input: [
      "Hinweis zum Zeichen `:",
      "- [ ] Echte Aufgabe",
      "  siehe `config.json`",
    ].join("\n"),
    expected: ["Hinweis zum Zeichen `:", "- [ ] Echte Aufgabe", "siehe `config.json`"],
    expectedOmit: ["Hinweis zum Zeichen `:", "- [ ] Echte Aufgabe", "siehe"],
  },
  {
    id: "N16-4-1b",
    rule: "P2, P3, P6, P8 (HTML block Type 2 inside list item interrupts paragraph, review16-t4)",
    input: [
      "Hinweis zum Zeichen `:",
      "- <!--",
      "  `a`",
      "  TODO: Beispiel",
      "  -->",
    ].join("\n"),
    expected: ["Hinweis zum Zeichen `:"],
    expectedOmit: ["Hinweis zum Zeichen `:"],
  },
  {
    id: "N16-4-1c",
    rule: "P2, P3, P6 (HTML block Type 2 interrupts paragraph with unmatched backtick, review16-t4)",
    input: [
      "Hinweis zum Zeichen `:",
      "<!--",
      "`a`",
      "TODO: Beispiel im Kommentar",
      "-->",
    ].join("\n"),
    expected: ["Hinweis zum Zeichen `:"],
    expectedOmit: ["Hinweis zum Zeichen `:"],
  },
  {
    id: "N16-4-1d-obsidian",
    rule: "P1, P2, P4 (leftmost backtick wins over `%%` in same paragraph leaf block, review16-t4)",
    input: [
      "Hinweis zum Zeichen `:",
      "%%",
      "`a`",
      "TODO: Beispiel im Obsidian-Kommentar",
      "%%",
    ].join("\n"),
    expected: ["Hinweis zum Zeichen `:"],
    expectedOmit: ["Hinweis zum Zeichen `:"],
  },
  {
    id: "N16-4-1e-pre-vs-code",
    rule: "P1, P2, P6 (Type 1 `<pre>` interrupts paragraph; Type 7 `<code>` cannot interrupt paragraph)",
    input: [
      "Hinweis zum Zeichen `:",
      "<pre>",
      "`a`",
      "TODO: Beispiel im Pre-Block",
      "</pre>",
      "Noch ein Zeichen `:",
      "<code>",
      "`b`",
      "TODO: Beispiel im Code-Block",
      "</code>",
    ].join("\n"),
    expected: [
      "Hinweis zum Zeichen `:",
      "Noch ein Zeichen `: <code> `b`",
      "TODO: Beispiel im Code-Block",
      "</code>",
    ],
    expectedOmit: [
      "Hinweis zum Zeichen `:",
      "Noch ein Zeichen  b`",
      "TODO: Beispiel im Code-Block",
      "</code>",
    ],
  },
  {
    id: "N17-4-1a-obsidian",
    rule: "P2, P4 (single-line `%%` before multiline inline code, review17-t4)",
    input: [
      "%% Entwurf %% Beispiel: `Anfang",
      "TODO: Nur ein Beispiel",
      "Ende`",
    ].join("\n"),
    expected: ["Beispiel: `Anfang TODO: Nur ein Beispiel Ende`"],
    expectedOmit: ["Beispiel:"],
  },
  {
    id: "N17-4-1a-html-type2",
    rule: "P3, P6 (line-start `<!-- ... -->` is HTML block Type 2 hiding entire line, review17-t4)",
    input: [
      "<!-- Entwurf --> Beispiel: `Anfang",
      "TODO: Nur ein Beispiel",
      "Ende`",
    ].join("\n"),
    expected: ["TODO: Nur ein Beispiel", "Ende`"],
    expectedOmit: ["TODO: Nur ein Beispiel", "Ende`"],
  },
  {
    id: "N17-4-1a-code-tag",
    rule: "P2, P5 (single-line inline `<code>x</code>` before multiline inline code, review17-t4)",
    input: [
      "<code>x</code> Beispiel: `Anfang",
      "TODO: Nur ein Beispiel",
      "Ende`",
    ].join("\n"),
    expected: ["<code>x</code> Beispiel: `Anfang TODO: Nur ein Beispiel Ende`"],
    expectedOmit: ["Beispiel:"],
  },
  {
    id: "N17-4-1b",
    rule: "P1, P2, P4 (single-line `%%` before multiline inline code starting with `<!--`, review17-t4)",
    input: [
      "%% Entwurf %% `<!--",
      "Ende`",
      "- [ ] Echte Aufgabe",
    ].join("\n"),
    expected: ["`<!-- Ende`", "- [ ] Echte Aufgabe"],
    expectedOmit: ["- [ ] Echte Aufgabe"],
  },
  {
    id: "N17-4-1c",
    rule: "P1, P2, P4 (backtick left of mid-line `%%` pairs in same leaf block; trailing `%%` is unclosed, review17-t4)",
    input: [
      "Hinweis zum Zeichen `:",
      "Notiz %%",
      "`a`",
      "TODO: Beispiel im Kommentar",
      "%%",
      "- [ ] Echte Aufgabe",
    ].join("\n"),
    expected: ["Hinweis zum Zeichen `: Notiz %% `a`", "TODO: Beispiel im Kommentar"],
    expectedOmit: ["Hinweis zum Zeichen  a`", "TODO: Beispiel im Kommentar"],
  },
  {
    id: "N17-4-2",
    rule: "P7 (col-0 fence ends list container + its unclosed fence and opens a new top-level fence, review17-t4)",
    input: [
      "- Punkt",
      "  ```sh",
      "  echo hi",
      "```",
      "- [ ] Echte Aufgabe",
      "- Weiter",
      "  ```",
      "  TODO: Beispiel im zweiten Codeblock",
      "  ```",
    ].join("\n"),
    expected: ["- Punkt", "TODO: Beispiel im zweiten Codeblock"],
    expectedOmit: ["- Punkt", "TODO: Beispiel im zweiten Codeblock"],
  },
  {
    id: "N18-4-1a",
    rule: "P2, P4 (multiline inline code immediately after closing `%%`, review18-t4)",
    input: [
      "%%",
      "Entwurf",
      "%% Beispiel: `Anfang",
      "TODO: Nur ein Beispiel",
      "Ende`",
    ].join("\n"),
    expected: ["Beispiel: `Anfang TODO: Nur ein Beispiel Ende`"],
    expectedOmit: ["Beispiel:"],
  },
  {
    id: "N18-4-1b",
    rule: "P1, P2, P4 (inline code `<!--` immediately after closing `%%`, review18-t4)",
    input: [
      "%%",
      "Entwurf",
      "%% Zeichen `<!--` erklärt",
      "- [ ] Echte Aufgabe",
    ].join("\n"),
    expected: ["Zeichen `<!--` erklärt", "- [ ] Echte Aufgabe"],
    expectedOmit: ["Zeichen   erklärt", "- [ ] Echte Aufgabe"],
  },
  {
    id: "N18-4-1c",
    rule: "P2, P5 (multiline inline code closed before literal `</code>`, review18-t4)",
    input: [
      "Beispiel: `Anfang",
      "TODO: Nur ein Beispiel",
      "Ende` und </code>",
    ].join("\n"),
    expected: ["Beispiel: `Anfang TODO: Nur ein Beispiel Ende` und </code>"],
    expectedOmit: ["Beispiel:   und </code>"],
  },
  {
    id: "N18-4-1d",
    rule: "P1, P2, P5 (inline code `<!--` before literal `</pre>`, review18-t4)",
    input: [
      "Hinweis: `<!--` endet nicht mit </pre>",
      "- [ ] Echte Aufgabe",
    ].join("\n"),
    expected: ["Hinweis: `<!--` endet nicht mit </pre>", "- [ ] Echte Aufgabe"],
    expectedOmit: ["Hinweis:   endet nicht mit </pre>", "- [ ] Echte Aufgabe"],
  },
  {
    id: "N18-4-1e",
    rule: "P2, P3 (multiline inline code closed directly before mid-line multiline `<!-- ... -->`, review18-t4)",
    input: [
      "Beispiel: `Anfang",
      "TODO: Nur ein Beispiel",
      "Ende` <!--",
      "Kommentar",
      "-->",
    ].join("\n"),
    expected: ["Beispiel: `Anfang TODO: Nur ein Beispiel Ende`"],
    expectedOmit: ["Beispiel:"],
  },
  {
    id: "N19-4-1a",
    rule: "P2, P8 (sibling list item after unpaired backtick matches its own multiline inline code, review19-t4)",
    input: [
      "- Hinweis zum Zeichen `",
      "- Beispiel: `Anfang",
      "  TODO: Nur ein Beispiel",
      "  Ende`",
    ].join("\n"),
    expected: ["- Hinweis zum Zeichen `", "- Beispiel: `Anfang TODO: Nur ein Beispiel Ende`"],
    expectedOmit: ["- Hinweis zum Zeichen `", "- Beispiel:"],
  },
  {
    id: "N19-4-1b",
    rule: "P1, P2, P8 (sibling list item inline code `<!--` after unpaired backtick, review19-t4)",
    input: [
      "- Hinweis zum Zeichen `",
      "- Beispiel: `<!--",
      "  Ende`",
      "- [ ] Echte Aufgabe",
    ].join("\n"),
    expected: ["- Hinweis zum Zeichen `", "- Beispiel: `<!-- Ende`", "- [ ] Echte Aufgabe"],
    expectedOmit: ["- Hinweis zum Zeichen `", "- Beispiel:", "- [ ] Echte Aufgabe"],
  },
  {
    id: "N19-4-2a",
    rule: "P1, P2 (mid-line unclosed `<!--` before closing backtick is literal inside code span, review19-t4)",
    input: [
      "Beispiel: `Anfang",
      "TODO: Nur ein Beispiel",
      "HTML startet mit <!-- Ende`",
      "- [ ] Echte Aufgabe",
    ].join("\n"),
    expected: ["Beispiel: `Anfang TODO: Nur ein Beispiel HTML startet mit <!-- Ende`", "- [ ] Echte Aufgabe"],
    expectedOmit: ["Beispiel:", "- [ ] Echte Aufgabe"],
  },
  {
    id: "N19-4-2b",
    rule: "P2, P3, P6 (line-start `<!-- Ende` -->` is HTML block Type 2 interrupting paragraph, review19-t4)",
    input: [
      "Beispiel: `Anfang",
      "TODO: Nur ein Beispiel",
      "<!-- Ende` -->",
    ].join("\n"),
    expected: ["Beispiel: `Anfang", "TODO: Nur ein Beispiel"],
    expectedOmit: ["Beispiel: `Anfang", "TODO: Nur ein Beispiel"],
  },

  // ── Project rules P1–P9 positive and negative cases ─────────────────────────
  {
    id: "P1-pos-code-over-delimiters",
    rule: "P1 positive (leftmost code span treats `%%`, `<!--`, `<code>` as literal)",
    input: "Text `%% <!-- <code>` weiter",
    expected: ["Text `%% <!-- <code>` weiter"],
    expectedOmit: ["Text   weiter"],
  },
  {
    id: "P1-neg-comment-over-backticks",
    rule: "P1 negative (leftmost comment treats backticks inside as literal)",
    input: "Text <!-- `a` --> und %% `b` %% Ende",
    expected: ["Text  und  Ende"],
    expectedOmit: ["Text  und  Ende"],
  },
  {
    id: "P2-pos-backslash-escapes",
    rule: "P2 positive (CommonMark backslash escape before opener: `\\`a`, `\\\\`a`, `\\``a`, `a\\``)",
    input: [
      "\\`not code`",
      "",
      "\\\\`is code`",
      "",
      "\\``one tick`",
      "",
      "`backslash inside\\`",
    ].join("\n"),
    expected: ["\\`not code`", "\\\\`is code`", "\\``one tick`", "`backslash inside\\`"],
    expectedOmit: ["\\`not code`", "\\\\", "\\`"],
  },
  {
    id: "P2-neg-unmatched-and-width-mismatch",
    rule: "P2 negative (unmatched run and different backtick lengths stay literal)",
    input: "Alpha ``beta ` gamma\nDelta",
    expected: ["Alpha ``beta ` gamma", "Delta"],
    expectedOmit: ["Alpha ``beta ` gamma", "Delta"],
  },
  {
    id: "P3-pos-inline-html-comment",
    rule: "P3 positive (mid-paragraph `<!-- ... -->` closed in same leaf block is removed)",
    input: "Start <!-- hidden\nstill hidden --> End",
    expected: ["Start  End"],
    expectedOmit: ["Start  End"],
  },
  {
    id: "P3-neg-unclosed-inline-html-comment",
    rule: "P3 negative (unclosed mid-paragraph `<!--` stays literal visible text)",
    input: [
      "Start <!-- no closer here",
      "Still visible",
      "",
      "Next paragraph --> not a closer",
    ].join("\n"),
    expected: ["Start <!-- no closer here", "Still visible", "Next paragraph --> not a closer"],
    expectedOmit: ["Start <!-- no closer here", "Still visible", "Next paragraph --> not a closer"],
  },
  {
    id: "P3-html-block-type2-container-bound",
    rule: "P3, P6 (unclosed line-start `<!--` in blockquote ends with enclosing container)",
    input: [
      "> <!--",
      "> hidden inside quote",
      "Visible outside quote",
    ].join("\n"),
    expected: ["Visible outside quote"],
    expectedOmit: ["Visible outside quote"],
  },
  {
    id: "P4-pos-cross-block-excision",
    rule: "P4 positive (`%%` spans blank lines, fences and lists without recognizing block structure)",
    input: [
      "Vorher %% Anfang",
      "",
      "```sh",
      "- [ ] keine Aufgabe",
      "",
      "%% Nachher",
      "- [ ] Echte Aufgabe",
    ].join("\n"),
    expected: ["Vorher  Nachher", "- [ ] Echte Aufgabe"],
    expectedOmit: ["Vorher  Nachher", "- [ ] Echte Aufgabe"],
    listItemStarts: [false, true],
  },
  {
    id: "P4-pos-unclosed-hides-rest",
    rule: "P4 positive (unclosed `%%` makes rest of document invisible)",
    input: [
      "Sichtbar",
      "%% ungeschlossen",
      "",
      "# Versteckte Überschrift",
      "- [ ] Versteckte Aufgabe",
    ].join("\n"),
    expected: ["Sichtbar"],
    expectedOmit: ["Sichtbar"],
  },
  {
    id: "P4-pos-resumes-list-context",
    rule: "P4 positive (after closing `%%`, surrounding list context resumes)",
    input: [
      "- Oberpunkt",
      "  %%",
      "  versteckt",
      "  %%",
      "  - [ ] Unteraufgabe",
    ].join("\n"),
    expected: ["- Oberpunkt", "- [ ] Unteraufgabe"],
    expectedOmit: ["- Oberpunkt", "- [ ] Unteraufgabe"],
    listItemStarts: [true, true],
  },
  {
    id: "P4-pos-continuation-replay-after-close",
    rule: "P4 positive (line-initial `%%` inside paragraph replays trailing block opener after close)",
    input: [
      "Hinweis `:",
      "%%",
      "versteckt",
      "%% - [ ] Echte Aufgabe",
    ].join("\n"),
    expected: ["Hinweis `:", "- [ ] Echte Aufgabe"],
    expectedOmit: ["Hinweis `:", "- [ ] Echte Aufgabe"],
    listItemStarts: [false, true],
  },
  {
    id: "P4-neg-inside-code-and-escaped",
    rule: "P4 negative (`%%` inside fenced, indented, HTML block, code span or escaped `\\%%` does not open comment)",
    input: [
      "```", "%%", "```",
      "",
      "    %%",
      "",
      "<!--", "%%", "-->",
      "Code `%%` und \\%% literal",
      "- [ ] Bleibt sichtbar",
    ].join("\n"),
    expected: ["Code `%%` und \\%% literal", "- [ ] Bleibt sichtbar"],
    expectedOmit: ["Code   und \\%% literal", "- [ ] Bleibt sichtbar"],
  },
  {
    id: "P5-pos-inline-code-and-pre",
    rule: "P5 positive (closed inline `<code>...</code>` and `<pre>...</pre>` act like code spans)",
    input: [
      "Text <code>[[fake]]\nTODO: hidden\n%%</code> weiter",
      "",
      "Mehr <pre>a <!-- b\nTODO: hidden\n</pre> Ende",
    ].join("\n"),
    expected: ["Text <code>[[fake]]", "TODO: hidden"],
    expectedOmit: ["Text <code>[[fake]]", "TODO: hidden"],
  },
  {
    id: "P5-neg-unclosed-inline-code-and-pre",
    rule: "P5 negative (unclosed inline `<code>` and `<pre>` stay literal text)",
    input: [
      "Start <code>visible [[link]]",
      "Next line",
      "",
      "Later </code>",
    ].join("\n"),
    expected: ["Start <code>visible [[link]]", "Next line", "Later </code>"],
    expectedOmit: ["Start <code>visible [[link]]", "Next line", "Later </code>"],
  },
  {
    id: "P6-pos-html-blocks-1-to-7",
    rule: "P6 positive (HTML blocks Types 1–7 are invisible when standing alone)",
    input: [
      "<script>", "TODO: t1", "</script>",
      "<!-- t2 -->",
      "<?xml version=\"1.0\"?>",
      "<!DOCTYPE html>",
      "<![CDATA[\nTODO: t5\n]]>",
      "<div>", "TODO: t6", "</div>",
      "",
      "<span class=\"x\">", "TODO: t7",
      "",
      "Sichtbar",
    ].join("\n"),
    expected: ["Sichtbar"],
    expectedOmit: ["Sichtbar"],
  },
  {
    id: "P6-neg-type7-cannot-interrupt-paragraph",
    rule: "P6 negative (HTML block Type 7 cannot interrupt a paragraph)",
    input: [
      "Absatz",
      "<span class=\"x\">",
      "TODO: sichtbar",
      "</span>",
    ].join("\n"),
    expected: ["Absatz", "<span class=\"x\">", "TODO: sichtbar", "</span>"],
    expectedOmit: ["Absatz", "<span class=\"x\">", "TODO: sichtbar", "</span>"],
  },
  {
    id: "P7-pos-fence-container-and-indented-in-list",
    rule: "P7 positive (unclosed fence ends at blockquote end; indented code relative to list item)",
    input: [
      "> ```",
      "> versteckt",
      "Außerhalb",
      "",
      "- Punkt",
      "",
      "      indented code in list",
      "  sichtbar in list",
    ].join("\n"),
    expected: ["Außerhalb", "- Punkt", "sichtbar in list"],
    expectedOmit: ["Außerhalb", "- Punkt", "sichtbar in list"],
  },
  {
    id: "P7-neg-indented-cannot-interrupt-paragraph",
    rule: "P7 negative (4-space indented line cannot interrupt a paragraph; not a checkbox either)",
    input: [
      "End",
      "    - [ ] code",
      "    [[link]]",
    ].join("\n"),
    expected: ["End", "- [ ] code", "[[link]]"],
    expectedOmit: ["End", "- [ ] code", "[[link]]"],
    listItemStarts: [false, false, false],
  },
  {
    id: "P8-pos-lazy-setext-hr-blockquote",
    rule: "P8 positive (lazy continuation, Setext heading clears checkbox, thematic break omitted, blockquote depth)",
    input: [
      "> Zitatzeile 1",
      "Lazy-Fortsetzung",
      "",
      "- [ ] Überschrift",
      "  ===",
      "***",
      "> > Tiefes Zitat",
    ].join("\n"),
    expected: ["> Zitatzeile 1", "Lazy-Fortsetzung", "- [ ] Überschrift", "> > Tiefes Zitat"],
    expectedOmit: ["> Zitatzeile 1", "Lazy-Fortsetzung", "- [ ] Überschrift", "> > Tiefes Zitat"],
    listItemStarts: [false, false, false, false],
  },
  {
    id: "P8-neg-ordered-start-not-1-and-empty-item",
    rule: "P8 negative (ordered start != 1 and empty list item cannot interrupt paragraph; start 1 can)",
    input: [
      "Absatz",
      "2. [ ] kein Listenpunkt",
      "* ",
      "1. [ ] echter Listenpunkt",
    ].join("\n"),
    expected: ["Absatz", "2. [ ] kein Listenpunkt", "*", "1. [ ] echter Listenpunkt"],
    expectedOmit: ["Absatz", "2. [ ] kein Listenpunkt", "*", "1. [ ] echter Listenpunkt"],
    listItemStarts: [false, false, false, true],
  },

  // ── CommonMark 0.31.2 specification examples ────────────────────────────────
  {
    id: "CM-6.1-code-spans",
    rule: "CommonMark 0.31.2 §6.1 (code spans with inner backticks and unmatched triple)",
    input: [
      "``foo ` bar``",
      "",
      "```foo``",
    ].join("\n"),
    expected: ["``foo ` bar``", "```foo``"],
    expectedOmit: ["```foo``"],
  },
  {
    id: "CM-4.5-fenced-code",
    rule: "CommonMark 0.31.2 §4.5 (tilde fence allows backticks in info; shorter closer stays inside fence)",
    input: [
      "~~~ aa ``` ~~~",
      "foo",
      "~~~",
      "````",
      "```",
      "still inside",
      "````",
      "After",
    ].join("\n"),
    expected: ["After"],
    expectedOmit: ["After"],
  },
  {
    id: "CM-4.6-type6-needs-blank",
    rule: "CommonMark 0.31.2 §4.6 (HTML block Type 6 continues past closing tag until blank line)",
    input: [
      "<div>",
      "hidden",
      "</div>",
      "- [ ] still inside type 6",
      "",
      "- [ ] visible after blank",
    ].join("\n"),
    expected: ["- [ ] visible after blank"],
    expectedOmit: ["- [ ] visible after blank"],
    listItemStarts: [true],
  },
  {
    id: "CM-5.2-list-5-spaces-indented-code",
    rule: "CommonMark 0.31.2 §5.2 (5 spaces after list marker starts indented code inside item)",
    input: [
      "-     TODO: indented code inside item",
      "- [ ] real item",
    ].join("\n"),
    expected: ["- [ ] real item"],
    expectedOmit: ["- [ ] real item"],
    listItemStarts: [true],
  },
  {
    id: "CM-5.2-ordered-in-paragraph-vs-list",
    rule: "CommonMark 0.31.2 §5.2/§5.3 (Ex 304/305: `14.` stays in paragraph; `1.` interrupts)",
    input: [
      "The number of windows in my house is",
      "14. The number of doors is 6.",
      "",
      "The number of windows in my house is",
      "1. The number of doors is 6.",
    ].join("\n"),
    expected: [
      "The number of windows in my house is",
      "14. The number of doors is 6.",
      "The number of windows in my house is",
      "1. The number of doors is 6.",
    ],
    expectedOmit: [
      "The number of windows in my house is",
      "14. The number of doors is 6.",
      "The number of windows in my house is",
      "1. The number of doors is 6.",
    ],
    listItemStarts: [false, false, false, true],
  },
  {
    id: "N18-4-1-indented-after-para",
    rule: "P2, P7 (4-space line after paragraph with backtick continues paragraph, pairing backticks)",
    input: [
      "Hinweis zum Zeichen `:",
      "    `a` TODO: Beispiel im eingerückten Codeblock",
      "- [ ] Echte Aufgabe 4",
    ].join("\n"),
    expected: [
      "Hinweis zum Zeichen `: `a` TODO: Beispiel im eingerückten Codeblock",
      "- [ ] Echte Aufgabe 4",
    ],
    expectedOmit: [
      "Hinweis zum Zeichen  a` TODO: Beispiel im eingerückten Codeblock",
      "- [ ] Echte Aufgabe 4",
    ],
    listItemStarts: [false, true],
  },
  {
    id: "U4-6-type2-closing-line",
    rule: "P3, P4, P6 (inline comments keep surrounding text; HTML block Type 2 closing line is invisible)",
    input: [
      "- [ ] Pat <!-- later -->",
      "- [ ] Pay %% private %%",
      "<!--",
      "TODO: hidden",
      "--> TODO: visible",
      "- [ ] Pick <!-- hidden -->up %% hidden %%milk",
    ].join("\n"),
    expected: ["- [ ] Pat", "- [ ] Pay", "- [ ] Pick up milk"],
    expectedOmit: ["- [ ] Pat", "- [ ] Pay", "- [ ] Pick up milk"],
    listItemStarts: [true, true, true],
  },
  {
    id: "V4-5-nested-list-tabs-and-para",
    rule: "P7, P8 (nested list relative indentation with tabs; blank+14 spaces is code; 4 spaces after para is para)",
    input: [
      "    - [ ] code",
      "- Project",
      "    - [ ] Ship",
      "\t- [ ] Sign",
      "        - [ ] Call",
      "",
      "              - [ ] deeper code",
      "End",
      "    - [ ] code",
    ].join("\n"),
    expected: ["- Project", "- [ ] Ship", "- [ ] Sign", "- [ ] Call", "End", "- [ ] code"],
    expectedOmit: ["- Project", "- [ ] Ship", "- [ ] Sign", "- [ ] Call", "End", "- [ ] code"],
    listItemStarts: [true, true, true, true, false, false],
  },
  {
    id: "P4-atx-heading-multiline-obsidian",
    rule: "P3, P4 (ATX heading strips inline `<!--` and resumes after multiline `%%`)",
    input: [
      "# Titel <!-- privat --> %% start",
      "- [ ] keine Aufgabe",
      "%% Ende",
      "Absatz",
    ].join("\n"),
    expected: ["# Titel   Ende", "Absatz"],
    expectedOmit: ["# Titel   Ende", "Absatz"],
  },
  {
    id: "P2-code-span-directly-before-list",
    rule: "P2, P8 (closed code span right before bullet list item; unclosed backtick does not cross into list)",
    input: [
      "Siehe `a`",
      "- [ ] Punkt 1",
      "Ungepaart `",
      "- [ ] Punkt `2`",
    ].join("\n"),
    expected: ["Siehe `a`", "- [ ] Punkt 1", "Ungepaart `", "- [ ] Punkt `2`"],
    expectedOmit: ["Siehe", "- [ ] Punkt 1", "Ungepaart `", "- [ ] Punkt"],
    listItemStarts: [false, true, false, true],
  },
  {
    id: "CM-5.2-empty-list-item-blank-line",
    rule: "CommonMark 0.31.2 §5.2 (empty list item ends on following blank line; next 2-space line is paragraph)",
    input: [
      "-",
      "",
      "  Absatz",
    ].join("\n"),
    expected: ["Absatz"],
    expectedOmit: ["Absatz"],
    listItemStarts: [false],
  },
  {
    id: "P6-type1-same-line-and-container-end",
    rule: "P6 (HTML block Type 1 closed on opening line and unclosed Type 1 ending with blockquote)",
    input: [
      "<pre>one line</pre>",
      "Danach",
      "> <pre>",
      "> versteckt",
      "Wieder sichtbar",
    ].join("\n"),
    expected: ["Danach", "Wieder sichtbar"],
    expectedOmit: ["Danach", "Wieder sichtbar"],
  },
  {
    id: "P4-setext-swallowed-by-unclosed-obsidian",
    rule: "P4, P8 (Setext underline inside unclosed `%%` does not convert list item paragraph to heading)",
    input: [
      "- [ ] Aufgabe %%",
      "===",
    ].join("\n"),
    expected: ["- [ ] Aufgabe"],
    expectedOmit: ["- [ ] Aufgabe"],
    listItemStarts: [true],
  },
  {
    id: "N20-4-1a-replay-matched-depth-blockquote-list",
    rule: "P4, P8 (line-initial `%%` replay preserves matchedDepth; exits blockquote for top-level list item)",
    input: [
      "> Absatz",
      "%% Kommentar %% - [ ] Aufgabe draussen",
    ].join("\n"),
    expected: ["> Absatz", "- [ ] Aufgabe draussen"],
    expectedOmit: ["> Absatz", "- [ ] Aufgabe draussen"],
    listItemStarts: [false, true],
    quoteDepths: [1, 0],
  },
  {
    id: "N20-4-1b-replay-matched-depth-no-lazy-setext",
    rule: "P4, P8 (line-initial `%%` replay after lazy blockquote line does not form Setext heading)",
    input: [
      "> Absatz",
      "%% Kommentar %% ===",
    ].join("\n"),
    expected: ["> Absatz", "==="],
    expectedOmit: ["> Absatz", "==="],
    blockTypes: ["paragraph", "paragraph"],
  },
  {
    id: "N20-4-1c-excision-preserves-leading-indent",
    rule: "P4, P7, P8 (leading spaces before `%%` combine with spaces/tabs after `%%`)",
    input: [
      "  %% c %%  TODO: eingerueckter Code",
      "  %% c %%\tTODO: tab-eingerueckter Code",
      "  %% c %% - [ ] Sichtbare Aufgabe mit 3 Leerzeichen",
      "",
      "Absatz",
      "  %% c %%  ===",
    ].join("\n"),
    expected: ["- [ ] Sichtbare Aufgabe mit 3 Leerzeichen", "Absatz", "==="],
    expectedOmit: ["- [ ] Sichtbare Aufgabe mit 3 Leerzeichen", "Absatz", "==="],
    listItemStarts: [true, false, false],
    blockTypes: ["paragraph", "paragraph", "paragraph"],
  },
  {
    id: "N20-4-2-incremental-deferred-scan-keeps-new-unmatched-openers",
    rule: "P1, P3, P4 (line-initial `%%` preserves newly seen unmatched openers in deferredScan)",
    input: [
      "Start ``",
      "%% c1 %%",
      "danach <!-- geheim",
      "%% c2 %%",
      "--> sichtbar",
      "TODO: sichtbar nach Kommentar",
    ].join("\n"),
    expected: ["Start ``", "danach <!-- geheim", "--> sichtbar", "TODO: sichtbar nach Kommentar"],
    expectedOmit: ["Start ``", "danach <!-- geheim", "--> sichtbar", "TODO: sichtbar nach Kommentar"],
  },
  {
    id: "N20-4-3a-seam-split-backtick-closer",
    rule: "P2, P4, SF-7 (cut `%%` separates backticks; opener left of cross-block `%%` stays literal)",
    input: [
      "Beispiel ``Anfang",
      "TODO: versteckt im Code",
      "`%%",
      "",
      "%%` danach",
    ].join("\n"),
    expected: [
      "Beispiel ``Anfang",
      "TODO: versteckt im Code",
      "`` danach",
    ],
    expectedOmit: [
      "Beispiel ``Anfang",
      "TODO: versteckt im Code",
      "`` danach",
    ],
  },
  {
    id: "N20-4-3b-seam-split-html-comment-closer",
    rule: "P3, P4, SF-7 (`-%% c %%->` and `--%% c %%>` do not form `-->` across `%%` cut)",
    input: [
      "Vor <!-- geheim -%% c %%-> Mitte <!-- geheim2 --%% c %%> Danach",
    ].join("\n"),
    expected: ["Vor <!-- geheim --> Mitte <!-- geheim2 --> Danach"],
    expectedOmit: ["Vor <!-- geheim --> Mitte <!-- geheim2 --> Danach"],
  },
  {
    id: "N20-4-3c-seam-split-and-multiline-code-close-tag",
    rule: "P4, P5, SF-7 (`</co%% c %%de>` and `</code\\n%% c %%\\n    >` do not form `</code>` across `%%` cut)",
    input: [
      "A <code>versteckt1</co%% c %%de> B",
      "",
      "C <code>versteckt2</code",
      "%% c %%",
      "    > D",
    ].join("\n"),
    expected: ["A <code>versteckt1</code> B", "C <code>versteckt2</code", "> D"],
    expectedOmit: ["A <code>versteckt1</code> B", "C <code>versteckt2</code", "> D"],
  },
  {
    id: "N20-4-4-unpushed-leaf-marks-list-item-has-children",
    rule: "CommonMark 0.31.2 §5.2, P7 (ATX heading, HTML block, and thematic break keep list_item open across blank line)",
    input: [
      "- # Kopf",
      "",
      "      TODO: eingerueckter Code im Listenpunkt",
      "  Text im Listenpunkt",
      "- ---",
      "",
      "      TODO: eingerueckter Code nach Umbruch",
      "- <div>block</div>",
      "",
      "      TODO: eingerueckter Code nach HTML-Block",
    ].join("\n"),
    expected: ["- # Kopf", "Text im Listenpunkt"],
    expectedOmit: ["- # Kopf", "Text im Listenpunkt"],
  },
  {
    id: "N20-4-6-empty-list-marker-checkbox-next-line",
    rule: "CommonMark 0.31.2 §5.2, GFM (empty list marker followed by checkbox on next line sets listItemStart)",
    input: [
      "-",
      "  [ ] Freigabe senden",
      "",
      "-",
      "  Erster Absatz",
      "",
      "  [ ] Zweiter Absatz ist keine Checkbox",
    ].join("\n"),
    expected: ["[ ] Freigabe senden", "Erster Absatz", "[ ] Zweiter Absatz ist keine Checkbox"],
    expectedOmit: ["[ ] Freigabe senden", "Erster Absatz", "[ ] Zweiter Absatz ist keine Checkbox"],
    listItemStarts: [true, true, false],
  },
  {
    id: "N20-5-5-short-html-comments-cm66",
    rule: "P3, CommonMark 0.31.2 §6.6 (`<!-->` and `<!--->` close immediately inline)",
    input: [
      "Links <!--> Mitte <!---> Rechts <!-- weg --> Ende",
    ].join("\n"),
    expected: ["Links  Mitte  Rechts  Ende"],
    expectedOmit: ["Links  Mitte  Rechts  Ende"],
  },
  {
    id: "SF-1-unindented-setext-under-list-item-is-lazy-continuation",
    rule: "SF-1, CommonMark 0.31.2 §4.3 (unindented === under list item is lazy continuation, not Setext)",
    input: [
      "- [ ] Titel",
      "===",
    ].join("\n"),
    expected: ["- [ ] Titel", "==="],
    expectedOmit: ["- [ ] Titel", "==="],
    blockTypes: ["paragraph", "paragraph"],
    listItemStarts: [true, false],
  },
  {
    id: "SF-1-indented-setext-under-list-item-is-heading",
    rule: "SF-1, CommonMark 0.31.2 §4.3 (indented === under list item is Setext heading, not checkbox)",
    input: [
      "- [ ] Titel",
      "  ===",
    ].join("\n"),
    expected: ["- [ ] Titel"],
    expectedOmit: ["- [ ] Titel"],
    blockTypes: ["setext_heading"],
    listItemStarts: [false],
  },
  {
    id: "SF-4-standalone-obsidian-comment-line-continues-paragraph",
    rule: "SF-4, P4 (standalone %% ... %% line inside open paragraph continues paragraph, no blank-line split)",
    input: [
      "Absatz",
      "%% Kommentar %%",
      "2. [ ] Punkt",
    ].join("\n"),
    expected: ["Absatz", "2. [ ] Punkt"],
    expectedOmit: ["Absatz", "2. [ ] Punkt"],
    blockTypes: ["paragraph", "paragraph"],
    listItemStarts: [false, false],
  },
  {
    id: "SF-5-link-reference-definitions-positive-multiline-and-consecutive",
    rule: "SF-5, P9, CommonMark 0.31.2 §4.7 (consecutive and multiline-title link reference definitions are invisible)",
    input: [
      "[a]: https://example.com",
      "[b]: <https://example.org>",
      "  \"Mehrzeiliger",
      "  Titel\"",
      "Sichtbarer Absatz danach",
      "",
      "[only]: https://example.net",
      "===",
      "",
      "[only2]: https://example.net",
      "---",
      "",
      "[pre-heading]: https://example.net",
      "Titel nach Definition",
      "===",
    ].join("\n"),
    expected: ["Sichtbarer Absatz danach", "===", "Titel nach Definition"],
    expectedOmit: ["Sichtbarer Absatz danach", "===", "Titel nach Definition"],
    blockTypes: ["paragraph", "paragraph", "setext_heading"],
  },
  {
    id: "SF-5-link-reference-definitions-negative-mid-paragraph-and-invalid",
    rule: "SF-5, P9, CommonMark 0.31.2 §4.7 (mid-paragraph and invalid link reference definitions stay visible text)",
    input: [
      "Absatz vorher",
      "[mid]: https://example.com",
      "",
      "[unclosed]: https://example.com \"offener Titel",
      "",
      "[extra]: https://example.com \"Titel\" Nachlauf",
      "",
      "[ ]: https://example.com",
    ].join("\n"),
    expected: [
      "Absatz vorher",
      "[mid]: https://example.com",
      "[unclosed]: https://example.com \"offener Titel",
      "[extra]: https://example.com \"Titel\" Nachlauf",
      "[ ]: https://example.com",
    ],
    expectedOmit: [
      "Absatz vorher",
      "[mid]: https://example.com",
      "[unclosed]: https://example.com \"offener Titel",
      "[extra]: https://example.com \"Titel\" Nachlauf",
      "[ ]: https://example.com",
    ],
  },
  {
    id: "SF-6-empty-list-marker-keeps-raw-source-text-without-synthetic-prefix",
    rule: "SF-6 (visibleSourceLines never synthesizes a '- ' prefix for empty list marker followed by checkbox)",
    input: [
      "-",
      "  [ ] Aufgabe",
    ].join("\n"),
    expected: ["[ ] Aufgabe"],
    expectedOmit: ["[ ] Aufgabe"],
    listItemStarts: [true],
  },
  {
    id: "N21-4-1-block-start-obsidian-empty-after-close-preserves-list-item-and-fenced-code",
    rule: "P4, P6, P7, P8, CommonMark 0.31.2 §5.2 (block-start %% with empty afterClose replays blank line via Step 1)",
    input: [
      "- Punkt",
      "  ```",
      "  versteckt",
      "%% Kommentar %%",
      "  TODO: Beispiel im Codeblock",
      "  ```",
      "- [ ] Echte Aufgabe",
      "",
      "- Punkt HTML",
      "  <!--",
      "  versteckt",
      "%% Kommentar %%",
      "  TODO: Beispiel im HTML-Block",
      "  -->",
      "- [ ] Zweite echte Aufgabe",
      "",
      "- Listenpunkt",
      "",
      "%% Kommentar %%",
      "    - [ ] Echte verschachtelte Aufgabe",
    ].join("\n"),
    expected: [
      "- Punkt",
      "- [ ] Echte Aufgabe",
      "- Punkt HTML",
      "- [ ] Zweite echte Aufgabe",
      "- Listenpunkt",
      "- [ ] Echte verschachtelte Aufgabe",
    ],
    expectedOmit: [
      "- Punkt",
      "- [ ] Echte Aufgabe",
      "- Punkt HTML",
      "- [ ] Zweite echte Aufgabe",
      "- Listenpunkt",
      "- [ ] Echte verschachtelte Aufgabe",
    ],
  },
  {
    id: "N21-4-2-N21-5-1-code-pre-attrs-and-double-obsidian-seams",
    rule: "P1–P5, SF-7 (tokens and tags never form across `%%` cuts; plain inner `` `%%...%%` `` stays literal code span)",
    input: [
      "Text <code %% c %%>[[IN-CODE-1]]</code>",
      "",
      "Text <code class=\"js\" %% c %%>[[IN-CODE-2]]</code>",
      "",
      "Text <code class=\"x\"%% c %%>[[IN-CODE-3]]</code>",
      "",
      "Text <code%% c %%",
      "class=\"js\">[[IN-CODE-4]]</code>",
      "",
      "Text <code %% c",
      "",
      "%%>[[IN-CODE-5]]</code>",
      "",
      "a <%% c1 %%%% c2 %%!-- [[HIDDEN-1]] --> b",
      "",
      "a <%% c1",
      "",
      "%%%% c2 %%!-- [[HIDDEN-2]] --> b",
      "",
      "a <%% c1 %%%% c2 %%code>[[IN-CODE-6]]</code> b",
      "",
      "a ``[[IN-CODE-7]]`%% c1 %%%% c2 %%` b",
      "",
      "<code>[[IN-CODE-8]]</code%% c1 %%%% c2 %%> b",
      "",
      "Start <!--",
      "TODO: Beispiel im Kommentar",
      "-%% c1 %%-%% c2 %%> Ende",
      "",
      "Start <code>",
      "TODO: Beispiel im Code-Tag",
      "</co%% c1 %%d%% c2 %%e> Ende",
      "",
      "Start <code>",
      "TODO: Beispiel mehrzeilig",
      "</code%% c1 %%",
      "%% c2 %%",
      "    > Ende",
      "",
      "Start <code>",
      "TODO: Beispiel zweite Zeile",
      "</code%% c1 %%",
      "%% c2 %%    > Ende",
    ].join("\n"),
    expected: [
      "Text <code >[[IN-CODE-1]]</code>",
      "Text <code class=\"js\" >[[IN-CODE-2]]</code>",
      "Text <code class=\"x\">[[IN-CODE-3]]</code>",
      "Text <code",
      "class=\"js\">[[IN-CODE-4]]</code>",
      "Text <code >[[IN-CODE-5]]</code>",
      "a <!-- [[HIDDEN-1]] --> b",
      "a <!-- [[HIDDEN-2]] --> b",
      "a <code>[[IN-CODE-6]]</code> b",
      "a ``[[IN-CODE-7]]`%% c1 %%%% c2 %%` b",
      "<code>[[IN-CODE-8]]</code> b",
      "Start <!--",
      "TODO: Beispiel im Kommentar",
      "--> Ende",
      "Start <code>",
      "TODO: Beispiel im Code-Tag",
      "</code> Ende",
      "Start <code>",
      "TODO: Beispiel mehrzeilig",
      "</code",
      "> Ende",
      "Start <code>",
      "TODO: Beispiel zweite Zeile",
      "</code",
      "> Ende",
    ],
    expectedOmit: [
      "Text <code >[[IN-CODE-1]]</code>",
      "Text <code class=\"js\" >[[IN-CODE-2]]</code>",
      "Text <code class=\"x\">[[IN-CODE-3]]</code>",
      "Text <code",
      "class=\"js\">[[IN-CODE-4]]</code>",
      "Text <code >[[IN-CODE-5]]</code>",
      "a <!-- [[HIDDEN-1]] --> b",
      "a <!-- [[HIDDEN-2]] --> b",
      "a <code>[[IN-CODE-6]]</code> b",
      "a ``[[IN-CODE-7]]  b",
      "<code>[[IN-CODE-8]]</code> b",
      "Start <!--",
      "TODO: Beispiel im Kommentar",
      "--> Ende",
      "Start <code>",
      "TODO: Beispiel im Code-Tag",
      "</code> Ende",
      "Start <code>",
      "TODO: Beispiel mehrzeilig",
      "</code",
      "> Ende",
      "Start <code>",
      "TODO: Beispiel zweite Zeile",
      "</code",
      "> Ende",
    ],
  },
  {
    id: "N21-5-2-unclosed-multiline-code-pre-preserves-line-boundaries",
    rule: "P5 & Schnittstelle (unclosed multiline <code\\n...> / <pre\\n...> stays literal without embedding \\n in one line)",
    input: [
      "- [ ] Milch kaufen <code",
      "class=\"x\">",
      "",
      "TODO: Server pruefen <pre",
      "data-k=\"1\">",
    ].join("\n"),
    expected: [
      "- [ ] Milch kaufen <code",
      "class=\"x\">",
      "TODO: Server pruefen <pre",
      "data-k=\"1\">",
    ],
    expectedOmit: [
      "- [ ] Milch kaufen <code",
      "class=\"x\">",
      "TODO: Server pruefen <pre",
      "data-k=\"1\">",
    ],
    listItemStarts: [true, false, false, false],
  },
  {
    id: "N22-4-1-N22-5-1-prefix-commit-preserves-openers-after-prior-obsidian",
    rule: "P1–P5, SF-7 (openers left of a cross-block `%%` cut stay literal and never pair with closers after the cut)",
    input: [
      "a %% c0 %% b",
      "x <!--",
      "TODO: Beispiel im HTML-Kommentar",
      "Ende %% c2",
      "",
      "%% -->",
      "",
      "x %% c1 %%",
      "y <!--",
      "TODO: Versteckte Aufgabe im Kommentar",
      "--%%",
      "",
      "%%>",
      "",
      "a %% c0 %% b",
      "x <code>",
      "TODO: Beispiel im Code-Tag",
      "Ende %% c2",
      "",
      "%%</code>",
      "",
      "a %% c0 %% b",
      "x ``code",
      "TODO: Beispiel im Backtick-Span",
      "Ende %% c2",
      "",
      "%%``",
      "",
      "a %% c0 %% b <!-- TODO: Einzeilig %% c2",
      "",
      "%% --> danach",
    ].join("\n"),
    expected: [
      "a  b",
      "x <!--",
      "TODO: Beispiel im HTML-Kommentar",
      "Ende  -->",
      "x",
      "y <!--",
      "TODO: Versteckte Aufgabe im Kommentar",
      "-->",
      "a  b",
      "x <code>",
      "TODO: Beispiel im Code-Tag",
      "Ende </code>",
      "a  b",
      "x ``code",
      "TODO: Beispiel im Backtick-Span",
      "Ende ``",
      "a  b <!-- TODO: Einzeilig  --> danach",
    ],
    expectedOmit: [
      "a  b",
      "x <!--",
      "TODO: Beispiel im HTML-Kommentar",
      "Ende  -->",
      "x",
      "y <!--",
      "TODO: Versteckte Aufgabe im Kommentar",
      "-->",
      "a  b",
      "x <code>",
      "TODO: Beispiel im Code-Tag",
      "Ende </code>",
      "a  b",
      "x ``code",
      "TODO: Beispiel im Backtick-Span",
      "Ende ``",
      "a  b <!-- TODO: Einzeilig  --> danach",
    ],
  },
  {
    id: "N22-4-2-N22-5-4-N22-5-5-link-ref-defs-with-obsidian-and-setext-dash",
    rule: "P4, P7, P8, P9 / SF-5, SF-7 (raw §4.7 link-ref defs, Class-3 replay after valid def, invalid `%%`-tailed defs stay text)",
    input: [
      "[ref]: https://example.com",
      "%% c1 %% ```",
      "TODO: Beispiel im Fenced-Codeblock",
      "```",
      "- [ ] Echte Aufgabe 1",
      "",
      "[ref2]: https://example.com",
      "%% c1",
      "",
      "%% ```",
      "TODO: Beispiel im blockuebergreifenden Codeblock",
      "```",
      "- [ ] Echte Aufgabe 2",
      "",
      "[ref3]: https://example.com",
      "%% c1 %% - [ ] Echte Aufgabe 3",
      "",
      "[a]: https://example.com",
      "-",
      "  [ ] Echte Aufgabe 4",
      "",
      "[ref4]: https://example.com \"Siehe [[unbekannt]]\" %% interne Notiz %%",
      "",
      "[ref5]: https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel\" %% Kommentar %%",
      "",
      "[ref6]: https://example.com \"Titel",
      "TODO: Beispiel blockuebergreifend",
      "%% Kommentar",
      "",
      "%%\"",
      "",
      "[a2]: https://example.com",
      "%% Kommentar %%",
      "[b2]: https://example.org \"Siehe [[unbekannt]]\"",
      "",
      "[ref7]: https://example.com \"Siehe [[unbekannt]] %%",
      "versteckt",
      "%%\"",
      "",
      "[ref8]: https://example.com %% Notiz %%",
      "===",
      "",
      "[ref9]: https://example.com %% Notiz",
      "",
      "%%",
      "===",
      "",
      "- [ref10]: https://example.com",
      "  2. [ ] Keine Checkbox",
      "",
      "- [ref11]: https://example.com",
      "  [ ] Echte Aufgabe 5",
    ].join("\n"),
    expected: [
      "- [ ] Echte Aufgabe 1",
      "- [ ] Echte Aufgabe 2",
      "- [ ] Echte Aufgabe 3",
      "[ ] Echte Aufgabe 4",
      "[ref4]: https://example.com \"Siehe [[unbekannt]]\"",
      "[ref5]: https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel\"",
      "[ref6]: https://example.com \"Titel",
      "TODO: Beispiel blockuebergreifend",
      "\"",
      "[ref7]: https://example.com \"Siehe [[unbekannt]] \"",
      "[ref8]: https://example.com",
      "[ref9]: https://example.com",
      "2. [ ] Keine Checkbox",
      "[ ] Echte Aufgabe 5",
    ],
    expectedOmit: [
      "- [ ] Echte Aufgabe 1",
      "- [ ] Echte Aufgabe 2",
      "- [ ] Echte Aufgabe 3",
      "[ ] Echte Aufgabe 4",
      "[ref4]: https://example.com \"Siehe [[unbekannt]]\"",
      "[ref5]: https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel\"",
      "[ref6]: https://example.com \"Titel",
      "TODO: Beispiel blockuebergreifend",
      "\"",
      "[ref7]: https://example.com \"Siehe [[unbekannt]] \"",
      "[ref8]: https://example.com",
      "[ref9]: https://example.com",
      "2. [ ] Keine Checkbox",
      "[ ] Echte Aufgabe 5",
    ],
    listItemStarts: [true, true, true, true, false, false, false, false, false, false, false, false, false, true, true],
    listMarkerCounts: [1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    blockTypes: ["paragraph", "paragraph", "paragraph", "paragraph", "paragraph", "paragraph", "paragraph", "paragraph", "paragraph", "paragraph", "paragraph", "setext_heading", "setext_heading", "paragraph", "paragraph"],
  },
  {
    id: "N22-4-3-N22-5-3-unclosed-quoted-tag-before-bridged-code-tag",
    rule: "P1–P5, SF-7 (tags containing unquoted `%%` or cut by cross-block `%%` stay literal)",
    input: [
      "Text <code a=\"foo <code b=1 %% c %% data-very-long-attr=1>[[IN-CODE-1]]</code>",
      "",
      "Text <code class=\"unclosed %% c1 %% and <code %% c2 %%>",
      "TODO: Beispiel im Code-Tag",
      "</code>",
      "",
      "Text <code a=\"foo <code b=1 %% c3",
      "",
      "%% data-very-long-attr=1>[[IN-CODE-2]]</code>",
      "",
      "Later %% x %%",
    ].join("\n"),
    expected: [
      "Text <code a=\"foo <code b=1  data-very-long-attr=1>[[IN-CODE-1]]</code>",
      "Text <code class=\"unclosed  and <code >",
      "TODO: Beispiel im Code-Tag",
      "</code>",
      "Text <code a=\"foo <code b=1  data-very-long-attr=1>[[IN-CODE-2]]</code>",
      "Later",
    ],
    expectedOmit: [
      "Text <code a=\"foo <code b=1  data-very-long-attr=1>[[IN-CODE-1]]</code>",
      "Text <code class=\"unclosed  and <code >",
      "TODO: Beispiel im Code-Tag",
      "</code>",
      "Text <code a=\"foo <code b=1  data-very-long-attr=1>[[IN-CODE-2]]</code>",
      "Later",
    ],
  },
  {
    id: "N23-4-1-N23-5-1-plain-backtick-span-containing-obsidian-comment",
    rule: "P1, P2, SF-6 (closed backtick code spans containing `%% ... %%` stay literal and never coalesce into synthetic wider openers)",
    input: [
      "Syntax: `%% Kommentar %%`",
      "",
      "Beispiel: `%%",
      "TODO: Nur ein Beispiel",
      "%%`",
      "",
      "``%% c %%``",
      "",
      "Syntax: `%% Kommentar %%`",
      "Beispiel: ``Anfang",
      "TODO: Beispiel im Code-Span",
      "Ende``",
      "",
      "Hinweis 1: `%% eins %%`",
      "TODO: Echte Aufgabe",
      "Hinweis 2: `%% zwei %%`",
    ].join("\n"),
    expected: [
      "Syntax: `%% Kommentar %%`",
      "Beispiel: ``",
      "``%% c %%``",
      "Syntax: `%% Kommentar %%`",
      "Beispiel: ``Anfang TODO: Beispiel im Code-Span Ende``",
      "Hinweis 1: `%% eins %%`",
      "TODO: Echte Aufgabe",
      "Hinweis 2: `%% zwei %%`",
    ],
    expectedOmit: [
      "Syntax:",
      "Beispiel: ``",
      "Syntax:",
      "Beispiel:",
      "Hinweis 1:",
      "TODO: Echte Aufgabe",
      "Hinweis 2:",
    ],
  },
  {
    id: "N23-4-2-obsidian-opener-closer-parity-in-bridged-closers",
    rule: "P1–P5 (bridged closer index respects `%%` opener/closer parity, backslash escapes, and closed spans)",
    input: [
      "a <!-- x %% -%%",
      "TODO: Echte Aufgabe 1",
      "%%-> %%%%",
      "TODO: Beispiel im HTML-Kommentar-Test",
      "%%",
      "",
      "a ``x %% `%%",
      "TODO: Echte Aufgabe 2",
      "%%` %%%%",
      "TODO: Beispiel im Backtick-Test",
      "%%",
      "",
      "a <code>x %% </co%%",
      "TODO: Echte Aufgabe 3",
      "%%de> %%%%",
      "TODO: Beispiel im Code-Tag-Test",
      "%%",
      "",
      "a <!-- x %% -%%",
      "TODO: Echte Aufgabe 4",
      "%%-> %%",
      "",
      "- [ ] Echte Aufgabe 5",
      "",
      "Code `%%` und \\%%`",
      "",
      "a `%%` %% -%%",
      "TODO: Echte Aufgabe 6",
      "%%-> %%%%",
      "TODO: Beispiel nach Code-Span",
      "%%",
    ].join("\n"),
    expected: [
      "a <!-- x",
      "TODO: Echte Aufgabe 1",
      "a ``x",
      "TODO: Echte Aufgabe 2",
      "a <code>x",
      "TODO: Echte Aufgabe 3",
      "a <!-- x",
      "TODO: Echte Aufgabe 4",
      "- [ ] Echte Aufgabe 5",
      "Code `%%` und \\%%`",
      "a `%%`",
      "TODO: Echte Aufgabe 6",
    ],
    expectedOmit: [
      "a <!-- x",
      "TODO: Echte Aufgabe 1",
      "a ``x",
      "TODO: Echte Aufgabe 2",
      "a <code>x",
      "TODO: Echte Aufgabe 3",
      "a <!-- x",
      "TODO: Echte Aufgabe 4",
      "- [ ] Echte Aufgabe 5",
      "Code   und \\%%`",
      "a",
      "TODO: Echte Aufgabe 6",
    ],
  },
  {
    id: "N23-4-3-literal-obsidian-inside-valid-code-pre-attributes",
    rule: "P1, P4, P5 (plain `<code>`/`<pre>` with literal `%%` in quoted/unquoted attributes closes cleanly without leaking comment excision)",
    input: [
      "Format: <code data-fmt=\"100%%\">",
      "TODO: Beispiel im Code-Tag",
      "</code>",
      "",
      "- [ ] Echte Aufgabe 1",
      "",
      "%% interne Notiz %%",
      "",
      "- [ ] Echte Aufgabe 2",
      "",
      "Ohne spaeteres Kommentarzeichen: <code data-fmt=\"100%%\">x</code>",
      "",
      "Unquotiert: <pre data-fmt=100%%>y</pre> %% Notiz %%",
      "",
      "- [ ] Echte Aufgabe 3",
    ].join("\n"),
    expected: [
      "Format: <code data-fmt=\"100%%\"> TODO: Beispiel im Code-Tag </code>",
      "- [ ] Echte Aufgabe 1",
      "- [ ] Echte Aufgabe 2",
      "Ohne spaeteres Kommentarzeichen: <code data-fmt=\"100%%\">x</code>",
      "Unquotiert: <pre data-fmt=100%%>y</pre>",
      "- [ ] Echte Aufgabe 3",
    ],
    expectedOmit: [
      "Format:",
      "- [ ] Echte Aufgabe 1",
      "- [ ] Echte Aufgabe 2",
      "Ohne spaeteres Kommentarzeichen:",
      "Unquotiert:",
      "- [ ] Echte Aufgabe 3",
    ],
  },
  {
    id: "N23-4-4-N23-5-5-link-ref-defs-with-obsidian-edge-cases",
    rule: "P4, P8, P9 / SF-5, SF-7 (raw §4.7 link-ref defs: valid raw defs with `%%` in label/title strip; `%%`-broken defs stay paragraph text)",
    input: [
      "[r1]: https://example.com \"Titel",
      "%% c %% TODO: Beispiel im Link-Titel 1\"",
      "",
      "[r2]:",
      "%% c %% https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel 2\"",
      "",
      "[r3",
      "%% c %% label]: https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel 3\"",
      "",
      "[r4]:",
      "%% c",
      "",
      "%% https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel 4\"",
      "",
      "[r5",
      "%% c",
      "",
      "%%]: https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel 5\"",
      "",
      "[r6]: https://example.com",
      "%% c",
      "",
      "%% \"Titel",
      "TODO: Beispiel im Link-Titel 6\"",
      "",
      "- [r7]: https://example.com",
      "  %% Kommentar %%",
      "  [ ] Echte Aufgabe 1",
      "",
      "[r8]: https://example.com",
      "%% c %%",
      "-",
      "  [ ] Echte Aufgabe 2",
      "",
      "[r9]: https://example.com",
      "%% c %%",
      "===",
      "",
      "[r10]:",
      "%% c %%",
      "https://example.com \"[[unbekannt-1]]\"",
      "",
      "[r11]: https://example.com",
      "%% c %%",
      "\"Titel [[unbekannt-2]]\"",
      "",
      "[r12]: https://example.com \"Siehe `%%` und [[unbekannt-3]]\"",
      "",
      "- [r13]: https://example.com \"Siehe <!-- %% -->\"",
      "  %% Kommentar %%",
      "  [ ] Echte Aufgabe 3",
      "",
      "- [r14]: https://example.com",
      "  %% c1",
      "",
      "%% 2. [ ] Keine Checkbox",
    ].join("\n"),
    expected: [
      "[r1]: https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel 1\"",
      "[r2]:",
      "https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel 2\"",
      "[r3",
      "label]: https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel 3\"",
      "[r4]:",
      "https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel 4\"",
      "[r5",
      "]: https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel 5\"",
      "\"Titel",
      "TODO: Beispiel im Link-Titel 6\"",
      "[ ] Echte Aufgabe 1",
      "[ ] Echte Aufgabe 2",
      "===",
      "[r10]:",
      "https://example.com \"[[unbekannt-1]]\"",
      "\"Titel [[unbekannt-2]]\"",
      "[ ] Echte Aufgabe 3",
      "2. [ ] Keine Checkbox",
    ],
    expectedOmit: [
      "[r1]: https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel 1\"",
      "[r2]:",
      "https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel 2\"",
      "[r3",
      "label]: https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel 3\"",
      "[r4]:",
      "https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel 4\"",
      "[r5",
      "]: https://example.com \"Titel",
      "TODO: Beispiel im Link-Titel 5\"",
      "\"Titel",
      "TODO: Beispiel im Link-Titel 6\"",
      "[ ] Echte Aufgabe 1",
      "[ ] Echte Aufgabe 2",
      "===",
      "[r10]:",
      "https://example.com \"[[unbekannt-1]]\"",
      "\"Titel [[unbekannt-2]]\"",
      "[ ] Echte Aufgabe 3",
      "2. [ ] Keine Checkbox",
    ],
    listItemStarts: [false, false, false, false, false, false, false, false, false, false, false, false, false, false, false, false, true, true, false, false, false, false, true, true],
    listMarkerCounts: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  {
    id: "N23-5-3-partial-tag-quote-mask-no-double-toggle-and-obsidian-skip",
    rule: "P1–P5, SF-7 (open `<code>` tag cut by cross-block `%%` stays literal)",
    input: [
      "Text <code a=\"open %% 1",
      "",
      "%% \"",
      "    >",
      "TODO: Versteckte Aufgabe im Code-Tag 1",
      "</code>",
      "",
      "Text <code a=\"open %% 2",
      "",
      "%% \"",
      "b=1>",
      "TODO: Versteckte Aufgabe im Code-Tag 2",
      "</code>",
      "",
      "Text <code a=\"open %% 3",
      "",
      "%% line2",
      "%% \" %%",
      "\">",
      "TODO: Versteckte Aufgabe im Code-Tag 3",
      "</code>",
    ].join("\n"),
    expected: [
      "Text <code a=\"open  \"",
      ">",
      "TODO: Versteckte Aufgabe im Code-Tag 1",
      "</code>",
      "Text <code a=\"open  \"",
      "b=1>",
      "TODO: Versteckte Aufgabe im Code-Tag 2",
      "</code>",
      "Text <code a=\"open  line2",
      "\">",
      "TODO: Versteckte Aufgabe im Code-Tag 3",
      "</code>",
    ],
    expectedOmit: [
      "Text <code a=\"open  \"",
      ">",
      "TODO: Versteckte Aufgabe im Code-Tag 1",
      "</code>",
      "Text <code a=\"open  \"",
      "b=1>",
      "TODO: Versteckte Aufgabe im Code-Tag 2",
      "</code>",
      "Text <code a=\"open  line2",
      "\">",
      "TODO: Versteckte Aufgabe im Code-Tag 3",
      "</code>",
    ],
  },
  {
    id: "N23-5-4-seam-split-tag-html-and-backtick-closers",
    rule: "P1–P5, SF-7 (`</%% ... %%code>`, `-%% 1\\n\\n%%-%% c %%>`, and `` `%% 1\\n\\n%%`%% c %%` `` do not close openers across cuts)",
    input: [
      "Text <code>",
      "TODO: Versteckte Aufgabe im Code-Tag",
      "</%% c",
      "",
      "%%code> Ende",
      "",
      "Text <pre>",
      "TODO: Versteckte Aufgabe im Pre-Tag",
      "</p%% c",
      "",
      "%%re> Ende",
      "",
      "x <!--",
      "TODO: Versteckte Aufgabe im HTML-Kommentar",
      "-%% 1",
      "",
      "%%-%% c %%>",
      "",
      "x ```",
      "TODO: Versteckte Aufgabe im Code-Span",
      "`%% 1",
      "",
      "%%`%% c %%`",
    ].join("\n"),
    expected: [
      "Text <code>",
      "TODO: Versteckte Aufgabe im Code-Tag",
      "</code> Ende",
      "Text <pre>",
      "TODO: Versteckte Aufgabe im Pre-Tag",
      "</pre> Ende",
      "x <!--",
      "TODO: Versteckte Aufgabe im HTML-Kommentar",
      "-->",
      "x ```",
      "TODO: Versteckte Aufgabe im Code-Span",
      "``%% c %%`",
    ],
    expectedOmit: [
      "Text <code>",
      "TODO: Versteckte Aufgabe im Code-Tag",
      "</code> Ende",
      "Text <pre>",
      "TODO: Versteckte Aufgabe im Pre-Tag",
      "</pre> Ende",
      "x <!--",
      "TODO: Versteckte Aufgabe im HTML-Kommentar",
      "-->",
      "x ```",
      "TODO: Versteckte Aufgabe im Code-Span",
      "`",
    ],
  },
  {
    id: "N24-5-1-earliest-plain-or-bridged-closer-wins",
    rule: "P1–P5, SF-3, SF-7 (no bridged closers: raw plain closers pair per SF-3; `%%`-split openers stay literal)",
    input: [
      "a ``[[IN-CODE]]`%% c %%`",
      "TODO: Echte Aufgabe nach Code-Span",
      "b ``TODO: Beispiel im zweiten Code``",
      "",
      "a <!-- verborgen -%% c %%->",
      "TODO: Echte Aufgabe nach HTML-Kommentar",
      "b <!-- zweiter Kommentar -->",
      "",
      "a <code>verborgen</co%% c %%de>",
      "TODO: Echte Aufgabe nach Code-Tag",
      "b <code>zweiter Code</code>",
      "",
      "a <!%% o %%-- verborgen -%% c %%->",
      "TODO: Echte Aufgabe nach Bruecken-HTML",
      "b <!-- dritter Kommentar -->",
      "",
      "a <code %% o %%>verborgen</co%% c %%de>",
      "TODO: Echte Aufgabe nach Bruecken-Code",
      "b <code>dritter Code</code>",
    ].join("\n"),
    expected: [
      "a ``[[IN-CODE]]`%% c %%` TODO: Echte Aufgabe nach Code-Span b ``TODO: Beispiel im zweiten Code``",
      "a",
      "a <code>verborgen</co%% c %%de> TODO: Echte Aufgabe nach Code-Tag b <code>zweiter Code</code>",
      "a <!-- verborgen -->",
      "TODO: Echte Aufgabe nach Bruecken-HTML",
      "b",
      "a <code >verborgen</code>",
      "TODO: Echte Aufgabe nach Bruecken-Code",
      "b <code>dritter Code</code>",
    ],
    expectedOmit: [
      "a  TODO: Beispiel im zweiten Code``",
      "a",
      "a",
      "a <!-- verborgen -->",
      "TODO: Echte Aufgabe nach Bruecken-HTML",
      "b",
      "a <code >verborgen</code>",
      "TODO: Echte Aufgabe nach Bruecken-Code",
      "b",
    ],
  },
  {
    id: "N24-4-1-N24-5-2-bridged-openers-and-inner-spans-around-bridged-closers",
    rule: "P1–P5, P9, SF-7 (no bridged openers or bridged closers; inner plain spans stay intact; trailing `%%` invalidates link-ref def)",
    input: [
      "Text <code %% c %%>\n%% literal\n</code>\nBeispiel <code>\nTODO: Beispiel im Code-Tag\n</co%% k %%de>",
      "",
      "a <code %% c1 %%>fmt=\"100%%\"</code>\nStart <!--\nTODO: Beispiel im Kommentar\n-%% c2 %%->",
      "",
      "a <code %% c1 %% data-fmt=\"100%%\">x</code>\nStart <!--\nTODO: Beispiel nach Attribut\n-%% c2 %%->",
      "",
      "a <!%% c1 %%-- 100%% -->\nBeispiel <code>\nTODO: Beispiel nach HTML\n</co%% c2 %%de>",
      "",
      "a ``%% c1 %%` 100%% ```\nStart <!--\nTODO: Beispiel nach Backtick\n-%% c2 %%->",
      "",
      "[ref]: https://example.com \"<code %% c %%>100%%</code>\" %% note %%",
      "",
      "Text <code>\nTODO: Versteckte Aufgabe im Code-Tag\n` </co%% x %%de> `",
      "",
      "Text <!--\nTODO: Versteckte Aufgabe im HTML\n` -%% x %%-> `",
      "",
      "Text ``\nTODO: Versteckte Aufgabe im Code-Span\nx <!-- `%% x %%` -->",
    ].join("\n"),
    expected: [
      "Text <code >",
      "k  c1 \"</code>",
      "Start <!--",
      "TODO: Beispiel im Kommentar",
      "-->",
      "a <code  data-fmt=\"100 c2  c1  -->",
      "Beispiel <code>",
      "TODO: Beispiel nach HTML",
      "</code>",
      "a ``` 100 c2  c </code>\"",
      "Text <code>",
      "TODO: Versteckte Aufgabe im Code-Tag",
      "` </co%% x %%de> `",
      "Text <!--",
      "TODO: Versteckte Aufgabe im HTML",
      "` -%% x %%-> `",
      "Text ``",
      "TODO: Versteckte Aufgabe im Code-Span",
      "x",
    ],
    expectedOmit: [
      "Text <code >",
      "k  c1 \"</code>",
      "Start <!--",
      "TODO: Beispiel im Kommentar",
      "-->",
      "a <code  data-fmt=\"100 c2  c1  -->",
      "Beispiel <code>",
      "TODO: Beispiel nach HTML",
      "</code>",
      "a ``` 100 c2  c </code>\"",
      "Text <code>",
      "TODO: Versteckte Aufgabe im Code-Tag",
      "Text <!--",
      "TODO: Versteckte Aufgabe im HTML",
      "Text ``",
      "TODO: Versteckte Aufgabe im Code-Span",
      "x",
    ],
  },
  {
    id: "N24-4-2-link-ref-defs-with-inline-openers-before-obsidian-comment",
    rule: "P4, P9 / SF-5 (block-phase §4.7 link-ref defs with `<!--`, `` ` ``, `<code>`, `<pre>` are stripped before inline scan so following `%%` never sets premature EOF)",
    input: [
      "[r1]: https://example.com \"HTML startet mit <!--\"",
      "%%",
      "-->",
      "%%",
      "",
      "[r2]: https://example.com/<!--",
      "%%",
      "-->",
      "%%",
      "",
      "[r3]: https://example.com \"Hinweis `\"",
      "%%",
      "`a`",
      "%%",
      "",
      "[r4]: https://example.com \"Tag <code>\"",
      "%%",
      "</code>",
      "%%",
      "",
      "[r5]: https://example.com \"Tag <pre>\"",
      "%%",
      "</pre>",
      "%%",
      "",
      "[r6]: https://example.com \"<!--\"",
      "%% c %%",
      "[r7]: https://example.org \"<code>\"",
      "%%",
      "-->",
      "</code>",
      "%%",
      "",
      "- [r8]: https://example.com \"<!--\"",
      "  %%",
      "  -->",
      "  %%",
      "  [ ] Echte Aufgabe 1",
      "",
      "- [ ] Echte Aufgabe 2",
    ].join("\n"),
    expected: [
      "[ ] Echte Aufgabe 1",
      "- [ ] Echte Aufgabe 2",
    ],
    expectedOmit: [
      "[ ] Echte Aufgabe 1",
      "- [ ] Echte Aufgabe 2",
    ],
    listItemStarts: [true, true],
    listMarkerCounts: [0, 1],
  },
  {
    id: "N24-4-3-N24-5-4-barrier-proof-respects-setext-and-lazy-blockquote-continuations",
    rule: "P1–P5, P8, SF-1 (`===`/`--` under list/blockquote and `qDepth < leafQuoteDepth` are lazy continuations, not paragraph barriers)",
    input: [
      "Start <!--",
      "%% c %% - x <!--",
      "%% c %% - [ ] Beispiel 1 im HTML-Kommentar",
      "===",
      "-->",
      "",
      "Start ``",
      "%% c %% - item <!--",
      "%% d %% - [ ] Beispiel 2 im HTML-Kommentar",
      "===",
      "-->",
      "``",
      "",
      "Start <!--",
      "%% c %% - item <!--",
      "%% c %% - [ ] Beispiel 3 mit Doppelstrich",
      "--",
      "-->",
      "",
      "> Start <!--",
      "> %% c %% - item <!--",
      "> %% c %% - [ ] Beispiel 4 im Zitat",
      "> ===",
      "> -->",
      "",
      "Start <!--",
      "%% c %% > > x <!--",
      "%% c %% - [ ] Beispiel 5 im verschachtelten Zitat",
      "> Weiter -->",
      "",
      "Start <code>",
      "%% c %% - item <code>",
      "%% c %% - [ ] Beispiel 6 im Code-Tag",
      "===",
      "</code>",
    ].join("\n"),
    expected: [
      "Start <!--",
      "- x <!--",
      "- [ ] Beispiel 1 im HTML-Kommentar",
      "===",
      "-->",
      "Start ``",
      "- item <!--",
      "- [ ] Beispiel 2 im HTML-Kommentar",
      "===",
      "-->",
      "``",
      "Start <!--",
      "- item <!--",
      "- [ ] Beispiel 3 mit Doppelstrich",
      "--",
      "-->",
      "> Start <!--",
      ">  - item <!--",
      ">  - [ ] Beispiel 4 im Zitat",
      "> ===",
      "> -->",
      "Start <!--",
      "> > x <!--",
      "- [ ] Beispiel 5 im verschachtelten Zitat",
      "> Weiter -->",
      "Start <code>",
      "- item <code>",
      "- [ ] Beispiel 6 im Code-Tag",
      "===",
      "</code>",
    ],
    expectedOmit: [
      "Start <!--",
      "- x <!--",
      "- [ ] Beispiel 1 im HTML-Kommentar",
      "===",
      "-->",
      "Start ``",
      "- item <!--",
      "- [ ] Beispiel 2 im HTML-Kommentar",
      "===",
      "-->",
      "``",
      "Start <!--",
      "- item <!--",
      "- [ ] Beispiel 3 mit Doppelstrich",
      "--",
      "-->",
      "> Start <!--",
      ">  - item <!--",
      ">  - [ ] Beispiel 4 im Zitat",
      "> ===",
      "> -->",
      "Start <!--",
      "> > x <!--",
      "- [ ] Beispiel 5 im verschachtelten Zitat",
      "> Weiter -->",
      "Start <code>",
      "- item <code>",
      "- [ ] Beispiel 6 im Code-Tag",
      "===",
      "</code>",
    ],
  },
  {
    id: "N24-4-4-double-line-initial-obsidian-chain-replays-and-quoted-attr-stays-intact",
    rule: "P1, P4, P5, P8 (`skipObsidian` evaluates `canSkipObsidianAt` on the full `%%` chain; literal `%%` in quoted attribute keeps tag closed)",
    input: [
      "a <code>x</code",
      "%% c1 %%%% c2 %% > - [ ] Echte Aufgabe",
      "",
      "a <code",
      "%% c1 %%%% c2 %% >",
      "TODO: Echte Aufgabe",
      "</code>",
      "",
      "Text <code a=\"x",
      "%% c %% - y\">",
      "TODO: Beispiel im Code-Tag",
      "</code>",
    ].join("\n"),
    expected: [
      "a <code>x</code",
      "> - [ ] Echte Aufgabe",
      "a <code",
      "TODO: Echte Aufgabe",
      "</code>",
      "Text <code a=\"x",
      "- y\">",
      "TODO: Beispiel im Code-Tag",
      "</code>",
    ],
    expectedOmit: [
      "a <code>x</code",
      "> - [ ] Echte Aufgabe",
      "a <code",
      "TODO: Echte Aufgabe",
      "</code>",
      "Text <code a=\"x",
      "- y\">",
      "TODO: Beispiel im Code-Tag",
      "</code>",
    ],
    listItemStarts: [false, true, false, false, false, false, true, false, false],
    listMarkerCounts: [0, 1, 0, 0, 0, 0, 1, 0, 0],
    quoteDepths: [0, 1, 0, 0, 0, 0, 0, 0, 0],
  },
  {
    id: "N24-5-6-partial-tag-dfa-unions-literal-obsidian-inside-quoted-attributes",
    rule: "P1–P5, SF-7 (open `<code>` tag cut by cross-block `%%` stays literal)",
    input: [
      "Text <code a=\"open %% 1",
      "",
      "%% 100%%\" data-y=%%1>",
      "TODO: Versteckte Aufgabe 1",
      "</code>",
      "",
      "Text <code a='open %% 2",
      "",
      "%% 100%%' data-y=%%1>",
      "TODO: Versteckte Aufgabe 2",
      "</code>",
      "",
      "Text <code a=\"open %% 3",
      "",
      "%% 100%%\">",
      "TODO: Versteckte Aufgabe 3",
      "</code>",
    ].join("\n"),
    expected: [
      "Text <code a=\"open  1001>",
      "TODO: Versteckte Aufgabe 1",
      "</code>",
      "Text <code a='open  1001>",
      "TODO: Versteckte Aufgabe 2",
      "</code>",
      "Text <code a=\"open  100",
    ],
    expectedOmit: [
      "Text <code a=\"open  1001>",
      "TODO: Versteckte Aufgabe 1",
      "</code>",
      "Text <code a='open  1001>",
      "TODO: Versteckte Aufgabe 2",
      "</code>",
      "Text <code a=\"open  100",
    ],
  },
  {
    id: "N24-5-7-link-ref-def-indent-after-obsidian-and-setext-after-stripped-defs",
    rule: "P4, P8, P9 / SF-5, SF-7 (`%%`-prefixed lines never form link-ref defs; `-`/`===` after stripped raw defs re-parse; inline code stays Setext)",
    input: [
      "[a1]: https://example.com",
      "%% c %%    [b1]: https://example.org \"TODO: Echte Aufgabe 1\"",
      "",
      "[a2]: https://example.com",
      "%% c %%\t[b2]: https://example.org \"TODO: Echte Aufgabe 2\"",
      "",
      "[a3]: https://example.com",
      "   %% c %% [b3]: https://example.org \"TODO: Echte Aufgabe 3\"",
      "",
      "[a4]: https://example.com",
      "  %% c %% [b4]: https://example.org \"versteckt\"",
      "",
      "[a5]: https://example.com \"<code %% c %%>100%%</code>\"",
      "-",
      "  [ ] Echte Aufgabe 4",
      "",
      "[a6]: https://example.com \"<code %% c %%>100%%</code>\"",
      "===",
      "",
      "[a7]: https://example.com \"<!--\"",
      "%%",
      "-->",
      "%%",
      "===",
      "",
      "[a8]: https://example.com",
      "`code`",
      "===",
    ].join("\n"),
    expected: [
      "[b1]: https://example.org \"TODO: Echte Aufgabe 1\"",
      "[b2]: https://example.org \"TODO: Echte Aufgabe 2\"",
      "[b3]: https://example.org \"TODO: Echte Aufgabe 3\"",
      "[b4]: https://example.org \"versteckt\"",
      "[ ] Echte Aufgabe 4",
      "===",
      "===",
      "`code`",
    ],
    expectedOmit: [
      "[b1]: https://example.org \"TODO: Echte Aufgabe 1\"",
      "[b2]: https://example.org \"TODO: Echte Aufgabe 2\"",
      "[b3]: https://example.org \"TODO: Echte Aufgabe 3\"",
      "[b4]: https://example.org \"versteckt\"",
      "[ ] Echte Aufgabe 4",
      "===",
      "===",
    ],
    listItemStarts: [false, false, false, false, true, false, false, false],
    blockTypes: ["paragraph", "paragraph", "paragraph", "paragraph", "paragraph", "paragraph", "paragraph", "setext_heading"],
  },
  // ── Decision SF-7 normative table rows & remaining R24 repros ───────────────
  {
    id: "SF-7-class1-split-code-open",
    rule: "SF-7 Class 1 (cut `%%` never forms a `<code>` open tag; output is not re-scanned)",
    input: "<co%% x %%de>TODO: y</code>",
    expected: ["<code>TODO: y</code>"],
    expectedOmit: ["<code>TODO: y</code>"],
  },
  {
    id: "SF-7-class2-inline-cross-block-cut",
    rule: "SF-7 Class 2 (opener left of cross-block `%%` never pairs with closer after the cut)",
    input: "Text `a %%\n\nverborgen\n\n%% b` Ende",
    expected: ["Text `a  b` Ende"],
    expectedOmit: ["Text `a  b` Ende"],
  },
  {
    id: "SF-7-class2-multiline-cross-block-cut",
    rule: "SF-7 Class 2 (unmatched backtick before cross-block `%%` stays literal; following lines stay visible)",
    input: "Text `Anfang\n%%\n\nx\n\n%%\nTODO: Beispiel\nEnde`",
    expected: ["Text `Anfang", "TODO: Beispiel", "Ende`"],
    expectedOmit: ["Text `Anfang", "TODO: Beispiel", "Ende`"],
  },
  {
    id: "SF-7-class3-line-initial-replay",
    rule: "SF-7 Class 3 (line-initial `%% ... %%` still restarts block phase as line start)",
    input: "%% c %% - [ ] Aufgabe",
    expected: ["- [ ] Aufgabe"],
    expectedOmit: ["- [ ] Aufgabe"],
    listItemStarts: [true],
  },
  {
    id: "SF-7-class4-trailing-comment-invalid-link-def",
    rule: "SF-7 Class 4 (trailing `%%` makes §4.7 link-ref def invalid in raw text; comment is removed in Phase 2)",
    input: "[ref4]: https://example.com \"Siehe [[unbekannt]]\" %% interne Notiz %%",
    expected: ["[ref4]: https://example.com \"Siehe [[unbekannt]]\""],
    expectedOmit: ["[ref4]: https://example.com \"Siehe [[unbekannt]]\""],
  },
  {
    id: "SF-7-class4-obsidian-in-destination-valid-link-def",
    rule: "SF-7 Class 4 (`%%` inside raw destination belongs to the invisible §4.7 link-ref def)",
    input: "[ref]: https://example.com/%%x%% \"Titel\"",
    expected: [],
    expectedOmit: [],
  },
  {
    id: "N24-4-1-N24-5-2-standalone-unclosed-bridged-repro",
    rule: "SF-7 Class 1 (literal `%%` before `</co%% k %%de>` pairs with `</co%%`, leaving outer `<code>` literal)",
    input: [
      "Text <code>",
      "%% literal",
      "TODO: Beispiel im Code-Tag",
      "</co%% k %%de>",
      "",
      "- [ ] Echte Aufgabe",
      "",
      "%%",
      "TODO: Beispiel im Kommentar",
      "%%",
    ].join("\n"),
    expected: [
      "Text <code>",
      "k",
      "TODO: Beispiel im Kommentar",
    ],
    expectedOmit: [
      "Text <code>",
      "k",
      "TODO: Beispiel im Kommentar",
    ],
  },
  {
    id: "SF-7-class3-open-backtick-covers-prior-and-line-initial-obsidian",
    rule: "P1, P4, SF-3, SF-7 (in Class-3 lookahead, a closed `%% ... %%` on an earlier line must not erase open plain openers that close later in raw text)",
    input: [
      "Start `",
      "%% c %% plain",
      "%% c %% - [ ] Beispiel im Code-Span",
      "Later `",
    ].join("\n"),
    expected: ["Start `", "plain", "- [ ] Beispiel im Code-Span", "Later `"],
    expectedOmit: ["Start `", "plain", "- [ ] Beispiel im Code-Span", "Later `"],
  },
  {
    id: "N24-5-3-line-initial-obsidian-blockquote-interrupts-partial-tag",
    rule: "P4, P5, P8, SF-7 (line-initial `%% c %% >` replays blockquote and interrupts unclosed `</code` or `<code a=1`)",
    input: [
      "Text <code>",
      "TODO: Beispielaufgabe 1 </code",
      "%% c %% >",
      "",
      "Text <code a=1",
      "%% c %% >",
      "TODO: Beispielaufgabe 2",
      "</code>",
    ].join("\n"),
    expected: [
      "Text <code>",
      "TODO: Beispielaufgabe 1 </code",
      "Text <code a=1",
      "TODO: Beispielaufgabe 2",
      "</code>",
    ],
    expectedOmit: [
      "Text <code>",
      "TODO: Beispielaufgabe 1 </code",
      "Text <code a=1",
      "TODO: Beispielaufgabe 2",
      "</code>",
    ],
  },
  {
    id: "N25-4-1-space-and-tab-separated-line-initial-obsidian-chains",
    rule: "P4, P6, P7, P8, P9 / SF-5, SF-7 (space/tab-separated line-initial `%% ... %%` chains with cumulative indent <= 3 restart Phase 1; indent >= 4 stays paragraph continuation)",
    input: [
      "Absatz 1",
      "%% c1 %% %% c2 %% ```",
      "TODO: Beispiel im Codeblock",
      "```",
      "- [ ] Echte Aufgabe 1",
      "",
      "Absatz 2",
      "%% c1 %% %% c2 %% <div>",
      "TODO: Beispiel im HTML-Block",
      "</div>",
      "",
      "Absatz 3",
      "%% c1 %% %% c2 %% - [ ] Echte Aufgabe 2",
      "",
      "Absatz 4",
      "%% c1 %% %% c2 %% > - [ ] Echte Aufgabe im Blockquote",
      "",
      "[ref]: https://example.com",
      "%% c1 %% %% c2 %%",
      "2. [ ] Echte Aufgabe nach Link-Def",
      "",
      "- Oberpunkt",
      "  %% c1 %%\t%% c2 %% - [ ] Unteraufgabe mit Tab",
      "",
      "Absatz 5",
      "  %% c1 %%  %% c2 %% - [ ] Kein Listenpunkt bei Einrueckung 4",
      "",
      "Absatz 6",
      "%% c1 %% %% mehrzeilig",
      "%% - [ ] Echte Aufgabe nach Mehrzeiler-Kette",
    ].join("\n"),
    expected: [
      "Absatz 1",
      "- [ ] Echte Aufgabe 1",
      "Absatz 2",
      "Absatz 3",
      "- [ ] Echte Aufgabe 2",
      "Absatz 4",
      "> - [ ] Echte Aufgabe im Blockquote",
      "2. [ ] Echte Aufgabe nach Link-Def",
      "- Oberpunkt",
      "- [ ] Unteraufgabe mit Tab",
      "Absatz 5",
      "- [ ] Kein Listenpunkt bei Einrueckung 4",
      "Absatz 6",
      "- [ ] Echte Aufgabe nach Mehrzeiler-Kette",
    ],
    expectedOmit: [
      "Absatz 1",
      "- [ ] Echte Aufgabe 1",
      "Absatz 2",
      "Absatz 3",
      "- [ ] Echte Aufgabe 2",
      "Absatz 4",
      "> - [ ] Echte Aufgabe im Blockquote",
      "2. [ ] Echte Aufgabe nach Link-Def",
      "- Oberpunkt",
      "- [ ] Unteraufgabe mit Tab",
      "Absatz 5",
      "- [ ] Kein Listenpunkt bei Einrueckung 4",
      "Absatz 6",
      "- [ ] Echte Aufgabe nach Mehrzeiler-Kette",
    ],
    listItemStarts: [
      false, true,
      false,
      false, true,
      false, true,
      true,
      true, true,
      false, false,
      false, true,
    ],
    listMarkerCounts: [
      0, 1,
      0,
      0, 1,
      0, 1,
      1,
      1, 1,
      0, 0,
      0, 1,
    ],
    quoteDepths: [
      0, 0,
      0,
      0, 0,
      0, 1,
      0,
      0, 0,
      0, 0,
      0, 0,
    ],
  },
  {
    id: "N25-5-1-incremental-lookahead-preserves-open-plain-openers",
    rule: "P1–P5, SF-3 (closing `la.unclosedObs` merges `openPlain` without dropping earlier plain openers, and `<!-- <code>`/`<pre>` is never skipped by an htmlComment shortcut)",
    input: [
      "Start ` a %% open",
      "%% x %% - [ ] eins",
      "end %%",
      "%% c %% - [ ] Beispiel im Code-Span",
      "`",
      "",
      "Start <code> %% open",
      "%% x %% - [ ] eins",
      "end %%",
      "%% c %% - [ ] Beispiel im Code-Tag 1",
      "</code>",
      "",
      "Start <!-- %% open",
      "%% x %% - [ ] eins",
      "end %%",
      "%% c %% - [ ] Beispiel im HTML-Kommentar",
      "-->",
      "",
      "Start %% open",
      "%% c %% - [ ] %% eins <!--",
      "x <!-- <code>",
      "%% d %% - [ ] Beispiel im Code-Tag 2",
      "</code>",
      "",
      "Start ` a %% open",
      "end %% `",
      "%% c %% - [ ] Echte Aufgabe nach geschlossenem Backtick",
    ].join("\n"),
    expected: [
      "Start ` a  x",
      "- [ ] Beispiel im Code-Span",
      "`",
      "Start <code>  x",
      "- [ ] Beispiel im Code-Tag 1",
      "</code>",
      "Start <!--  x",
      "- [ ] Beispiel im HTML-Kommentar",
      "-->",
      "Start  c  eins <!--",
      "x <!-- <code>",
      "- [ ] Beispiel im Code-Tag 2",
      "</code>",
      "Start ` a %% open end %% `",
      "- [ ] Echte Aufgabe nach geschlossenem Backtick",
    ],
    expectedOmit: [
      "Start ` a  x",
      "- [ ] Beispiel im Code-Span",
      "`",
      "Start <code>  x",
      "- [ ] Beispiel im Code-Tag 1",
      "</code>",
      "Start <!--  x",
      "- [ ] Beispiel im HTML-Kommentar",
      "-->",
      "Start  c  eins <!--",
      "x <!-- <code>",
      "- [ ] Beispiel im Code-Tag 2",
      "</code>",
      "Start",
      "- [ ] Echte Aufgabe nach geschlossenem Backtick",
    ],
    listItemStarts: [false, true, false, false, true, false, false, true, false, false, false, true, false, false, true],
    listMarkerCounts: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1],
  },
  {
    id: "N26-4-1-multiline-raw-link-ref-defs-survive-line-initial-obsidian",
    rule: "P4, P9 / SF-5, SF-7 (eager Class-3 replay and prefix commit never split open raw §4.7 link-ref-def titles or labels; invalid/unclosed defs still replay)",
    input: [
      "[a]: https://example.com \"Anfang",
      "%% c %% - [ ] Beispiel im Link-Titel",
      "Ende\"",
      "",
      "[b]: https://example.com \"Anfang",
      "%% Hinweis",
      "TODO: Beispiel im Link-Titel",
      "%% Ende\"",
      "",
      "[c]: https://example.com",
      "\"Anfang",
      "%% c %% - [ ] Beispiel in Folgetitel",
      "Ende\"",
      "",
      "[d]: https://example.com (Anfang",
      "%% c %% # Ueberschrift im Klammer-Titel",
      "Ende)",
      "",
      "[label",
      "%% c %% # Ueberschrift im Label]: https://example.com",
      "",
      "[label2",
      "%% Hinweis",
      "Fortsetzung",
      "%% Ende]: https://example.com",
      "",
      "[e]: https://example.com \"Anfang",
      "%% c %% - [ ] Echte Aufgabe nach offenem Titel",
      "Kein Schluss",
      "",
      "[f]: https://example.com \"Anfang",
      "%% c %% - [ ] Echte Aufgabe nach ungueltigem Titel",
      "Ende\" rest",
      "",
      "[g]: https://example.com \"Anfang",
      "%% c %% - [ ] Beispiel vor echter Zeile",
      "Ende\"",
      "Echte Zeile nach Link-Def",
    ].join("\n"),
    expected: [
      "[a]: https://example.com \"Anfang",
      "- [ ] Beispiel im Link-Titel",
      "Ende\"",
      "[b]: https://example.com \"Anfang",
      "Ende\"",
      "\"Anfang",
      "- [ ] Beispiel in Folgetitel",
      "Ende\"",
      "[d]: https://example.com (Anfang",
      "# Ueberschrift im Klammer-Titel",
      "Ende)",
      "[label",
      "# Ueberschrift im Label]: https://example.com",
      "[label2",
      "Ende]: https://example.com",
      "[e]: https://example.com \"Anfang",
      "- [ ] Echte Aufgabe nach offenem Titel",
      "Kein Schluss",
      "[f]: https://example.com \"Anfang",
      "- [ ] Echte Aufgabe nach ungueltigem Titel",
      "Ende\" rest",
      "[g]: https://example.com \"Anfang",
      "- [ ] Beispiel vor echter Zeile",
      "Ende\"",
      "Echte Zeile nach Link-Def",
    ],
    expectedOmit: [
      "[a]: https://example.com \"Anfang",
      "- [ ] Beispiel im Link-Titel",
      "Ende\"",
      "[b]: https://example.com \"Anfang",
      "Ende\"",
      "\"Anfang",
      "- [ ] Beispiel in Folgetitel",
      "Ende\"",
      "[d]: https://example.com (Anfang",
      "# Ueberschrift im Klammer-Titel",
      "Ende)",
      "[label",
      "# Ueberschrift im Label]: https://example.com",
      "[label2",
      "Ende]: https://example.com",
      "[e]: https://example.com \"Anfang",
      "- [ ] Echte Aufgabe nach offenem Titel",
      "Kein Schluss",
      "[f]: https://example.com \"Anfang",
      "- [ ] Echte Aufgabe nach ungueltigem Titel",
      "Ende\" rest",
      "[g]: https://example.com \"Anfang",
      "- [ ] Beispiel vor echter Zeile",
      "Ende\"",
      "Echte Zeile nach Link-Def",
    ],
    listItemStarts: [false, true, false, false, false, false, true, false, false, false, false, false, false, false, false, false, true, false, false, true, false, false, true, false, false],
    listMarkerCounts: [0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0],
  },
  {
    id: "N26-5-1-unclosed-obs-checks-plain-closers-before-obsidian",
    rule: "P1–P5, SF-3 (speculative `la.unclosedObs` checks plain opener closers on the full segment before skipping `closeAt === -1` or slicing after `%%`)",
    input: [
      "Start ` a %% open",
      "%% x %% - [ ] eins",
      "` <!--",
      "%%",
      "%% - [ ] Beispiel im HTML-Kommentar %% - [ ] zwei",
      "-->",
      "",
      "Start ` a %% open",
      "%% x %% - [ ] eins",
      "` <!-- %%",
      "%% TODO: Beispiel [[fake]] %% - [ ] versteckt",
      "-->",
    ].join("\n"),
    expected: ["Start ` a  x", "- [ ] zwei", "-->", "Start ` a  x", "- [ ] versteckt", "-->"],
    expectedOmit: ["Start ` a  x", "- [ ] zwei", "-->", "Start ` a  x", "- [ ] versteckt", "-->"],
    listItemStarts: [false, true, false, false, true, false],
    listMarkerCounts: [0, 1, 0, 0, 1, 0],
  },
  {
    id: "N26-5-2-valid-code-pre-close-before-trailing-incomplete-head",
    rule: "P1, P4, P5, SF-3 (`buildSectionClosers` recognizes valid `</code>`/`</pre>` and multiline `</code\\n    >` closers even when an incomplete `</code`/`</pre` trails on the same line, and keeps 4-space `>` inside list-wrapped blockquotes intact)",
    input: [
      "Start <code>",
      "%% c %% - [ ] Beispiel im Code-Tag [[fake]]",
      "</code> </code",
      "",
      "Start <pre>",
      "%% c %% - [ ] Beispiel im Pre-Tag [[fake]]",
      "</pre> </pre x",
      "",
      "<code a=\"x",
      "%% c %% - [ ] Beispiel im Attribut-Code-Tag",
      "\"></code> </code",
      "",
      "Start <code>",
      "%% c %% - [ ] Beispiel vor mehrzeiligem Close",
      "</code",
      "    > danach",
      "",
      "- > Start <!--",
      "  %% c %% - [ ] Beispiel im Listen-Blockquote",
      "    >     weiter im Kommentar",
      "  -->",
    ].join("\n"),
    expected: [
      "Start <code>",
      "- [ ] Beispiel im Code-Tag [[fake]]",
      "</code> </code",
      "Start <pre>",
      "- [ ] Beispiel im Pre-Tag [[fake]]",
      "</pre> </pre x",
      "<code a=\"x",
      "- [ ] Beispiel im Attribut-Code-Tag",
      "\"></code> </code",
      "Start <code>",
      "- [ ] Beispiel vor mehrzeiligem Close",
      "</code",
      "> danach",
      "- > Start <!--",
      "- [ ] Beispiel im Listen-Blockquote",
      "-->",
    ],
    expectedOmit: [
      "Start <code>",
      "- [ ] Beispiel im Code-Tag [[fake]]",
      "</code> </code",
      "Start <pre>",
      "- [ ] Beispiel im Pre-Tag [[fake]]",
      "</pre> </pre x",
      "<code a=\"x",
      "- [ ] Beispiel im Attribut-Code-Tag",
      "\"></code> </code",
      "Start <code>",
      "- [ ] Beispiel vor mehrzeiligem Close",
      "</code",
      "> danach",
      "- > Start <!--",
      "- [ ] Beispiel im Listen-Blockquote",
      "-->",
    ],
    listItemStarts: [false, true, false, false, true, false, false, true, false, false, true, false, false, false, true, false],
    listMarkerCounts: [0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 1, 0],
  },
  {
    id: "N27-4-2-N27-5-1-N27-5-2-multiline-code-attrs-and-indented-quote-barriers",
    rule: "P1, P3, P4, P5, SF-3 (incremental §6.6 attribute DFA preserves multiline quoted/unquoted `<code`/`<pre` tags and falls back to inner `<!--` when boolean attr fails; indented `>` with `#`/` ` breaks while `    >     text` stays continuation)",
    input: [
      "<code a=\"1",
      "%% c %% - [ ] versteckt-1",
      "\" b=\"2\">",
      "</code>",
      "",
      "<code a=",
      "%%x",
      "a=",
      "x>",
      "</code>",
      "",
      "<code a=\"x <!--",
      "\" b",
      "%% c %% - [ ] versteckt-in-comment",
      "-->",
      "",
      "- > Start <!--",
      "  > %% c %% - x <!--",
      "    > # barriere",
      "  > -->",
    ].join("\n"),
    expected: ["<code a=\"1", "- [ ] versteckt-1", "\" b=\"2\">", "</code>", "<code a=", "c  c"],
    expectedOmit: ["<code a=\"1", "- [ ] versteckt-1", "\" b=\"2\">", "</code>", "<code a=", "c  c"],
    listItemStarts: [false, true, false, false, false, false],
    listMarkerCounts: [0, 1, 0, 0, 0, 0],
  },
  {
    id: "SF-8-1",
    rule: "P4, SF-8 (line-initial comment boundary)",
    input: "Beispiel: `Anfang\n%% c %% TODO: x\nEnde`",
    expected: ["Beispiel: `Anfang", "TODO: x", "Ende`"],
    expectedOmit: ["Beispiel: `Anfang", "TODO: x", "Ende`"],
  },
  {
    id: "SF-8-2",
    rule: "P4, SF-8 (line-initial comment boundary)",
    input: "Syntax: `Anfang\n%% hier steht Text\nEnde`\n- [ ] echte Aufgabe",
    expected: ["Syntax: `Anfang"],
    expectedOmit: ["Syntax: `Anfang"],
    listItemStarts: [false],
  },
  {
    id: "SF-8-3",
    rule: "P4, SF-8 (line-initial comment boundary)",
    input: "Text <code>Anfang\n%% c %% TODO: y\n</code>",
    expected: ["Text <code>Anfang", "TODO: y", "</code>"],
    expectedOmit: ["Text <code>Anfang", "TODO: y", "</code>"],
  },
  {
    id: "SF-8-4",
    rule: "P4, SF-8 (line-initial comment boundary)",
    input: "Text <!-- Anfang\n%% c %% TODO: z\n-->",
    expected: ["Text <!-- Anfang", "TODO: z", "-->"],
    expectedOmit: ["Text <!-- Anfang", "TODO: z", "-->"],
  },
  {
    id: "SF-8-5",
    rule: "P4, SF-8 (line-initial comment boundary)",
    input: "[ref]: https://example.com \"Titel\n%% c %%\nEnde\"",
    expected: ["[ref]: https://example.com \"Titel", "Ende\""],
    expectedOmit: ["[ref]: https://example.com \"Titel", "Ende\""],
  },
  {
    id: "SF-8-6",
    rule: "P4, SF-8 (line-initial comment boundary)",
    input: "Text `x %% c\n%% y` Ende",
    expected: ["Text `x  y` Ende"],
    expectedOmit: ["Text `x  y` Ende"],
  },
  {
    id: "SF-8-7",
    rule: "P4, SF-8 (line-initial comment boundary)",
    input: "%% c %% - [ ] Aufgabe",
    expected: ["- [ ] Aufgabe"],
    expectedOmit: ["- [ ] Aufgabe"],
    listItemStarts: [true],
  },
  {
    id: "SF-8-8",
    rule: "P4, SF-8 (line-initial comment boundary)",
    input: "Text `a\nb %% c` Ende",
    expected: ["Text `a b %% c` Ende"],
    expectedOmit: ["Text   Ende"],
  },
  {
    id: "SF-8-9",
    rule: "P4, SF-8 (line-initial comment boundary)",
    input: "Absatz\n%% Kommentar %%\n2. [ ] Punkt",
    expected: ["Absatz", "2. [ ] Punkt"],
    expectedOmit: ["Absatz", "2. [ ] Punkt"],
    listItemStarts: [false, false],
  },
  {
    id: "SF-8-10",
    rule: "P4, SF-8 (line-initial comment boundary)",
    input: "a %% c\n%% b",
    expected: ["a  b"],
    expectedOmit: ["a  b"],
  },
  {
    id: "SF-8-11",
    rule: "P4, SF-8 (line-initial comment boundary)",
    input: "Hinweis zum Zeichen `:\n%%\n`a`\nTODO: Beispiel im Obsidian-Kommentar\n%%",
    expected: ["Hinweis zum Zeichen `:"],
    expectedOmit: ["Hinweis zum Zeichen `:"],
  },
  {
    id: "N28-4-1-close",
    rule: "SF-7, SF-8: a list continuation cannot complete a closing tag",
    input: "- Start <code>\n  TODO: Sichtbare Aufgabe nach SF-7\n  </code\n%% c %%      >",
    expected: ["- Start <code>", "TODO: Sichtbare Aufgabe nach SF-7", "</code", ">"],
    expectedOmit: ["- Start <code>", "TODO: Sichtbare Aufgabe nach SF-7", "</code", ">"],
  },
  ...["%% c %%", "%% a\n%%"].map((comment, index) => ({
    id: "N28-4-1-open-" + index,
    rule: "SF-7, SF-8: a list continuation cannot complete an opening tag",
    input: '- <code a="1"\n' + comment + '   b="2">\n  TODO: Sichtbare Aufgabe nach SF-7\n  </code>',
    expected: ['- <code a="1"', 'b="2">', "TODO: Sichtbare Aufgabe nach SF-7", "</code>"],
    expectedOmit: ['- <code a="1"', 'b="2">', "TODO: Sichtbare Aufgabe nach SF-7", "</code>"],
  })),
  {
    id: "N28-4-1-definition",
    rule: "SF-7, SF-8: a list continuation cannot complete a definition",
    input: '- [ref]:\n%% c %%   https://example.com "TODO: Sichtbar nach SF-7"',
    expected: ["- [ref]:", 'https://example.com "TODO: Sichtbar nach SF-7"'],
    expectedOmit: ["- [ref]:", 'https://example.com "TODO: Sichtbar nach SF-7"'],
  },
];

for (const row of CASES) {
  test(`${row.id}: ${row.rule}`, () => {
    const entries = [...visibleSourceEntries(row.input)];
    assert.deepEqual(
      entries.map(e => e.text),
      row.expected,
      `visibleSourceLines mismatch for ${row.id}`,
    );
    assert.deepEqual(
      [...visibleSourceLines(row.input)],
      row.expected,
      `visibleSourceLines wrapper mismatch for ${row.id}`,
    );
    assert.deepEqual(
      [...visibleSourceLines(row.input, { omitInlineCode: true })],
      row.expectedOmit,
      `omitInlineCode mismatch for ${row.id}`,
    );
    if (row.listItemStarts) {
      assert.deepEqual(
        entries.map(e => e.listItemStart),
        row.listItemStarts,
        `listItemStart mismatch for ${row.id}`,
      );
    }
    if (row.listMarkerCounts) {
      assert.deepEqual(
        entries.map(e => e.listMarkerCount),
        row.listMarkerCounts,
        `listMarkerCount mismatch for ${row.id}`,
      );
    }
    if (row.quoteDepths) {
      assert.deepEqual(
        entries.map(e => e.quoteDepth),
        row.quoteDepths,
        `quoteDepth mismatch for ${row.id}`,
      );
    }
    if (row.blockTypes) {
      assert.deepEqual(
        entries.map(e => e.blockType),
        row.blockTypes,
        `blockType mismatch for ${row.id}`,
      );
    }
  });
}

test("linear-time O(N) guard on adversarial backticks, comments, and unclosed HTML tags", () => {
  for (const prefix of ["Text `a", "<code>a"]) {
    const input = (prefix + "\n%% c %% x\n").repeat(5000);
    assert.deepEqual([...visibleSourceLines(input)], Array(5000).fill([prefix, "x"]).flat());
  }
  // SF-8: prior replay paths with list and quote interruptions.
  const cycle = "a <!--\n"
    + Array.from({ length: 32 }, (_, b) => "\t".repeat(b) + "%% c %%  - a <!--\n").join("")
    + "\t".repeat(32) + "%% c %% >\n";
  const tail = Array.from({ length: 33 }, (_, i) => "\t".repeat(32 - i) + "===\n").join("") + "-->";
  const ruler = ["- Start <!--"];
  for (let i = 1; i < 4095; i++) {
    const m = 31 - Math.clz32((i + 1) & -(i + 1));
    ruler.push("%% c %%- " + "- ".repeat(2 * m) + "x <!--");
  }
  for (let m = 0; m < 12; m++) ruler.push(" ".repeat(4 * m + 2) + "===");
  ruler.push("-->");
  const rows = [
    ["N28-4-2a", "- > Start <!--\n" + "%% c %% - > x <!--\n".repeat(3000) + "> plain\n-->", 3003],
    ["N28-4-2b", "- > Start <!--\n" + "%% c %% - > x <!--\n".repeat(3000) + "> %% c %%\n-->", 3002],
    ["N28-4-2c", "  -   - > Start <!--\n" + "    %% c %%  - > x <!--\n".repeat(4000) + "    > plain\n-->", 4001],
    ["N28-4-2d", "  -   - > Start <!--\n" + "    %% c %%  - > x <!--\n".repeat(4000) + "    > %% c %%\n-->", 4001],
    ["N28-4-3", cycle.repeat(200) + tail, 6634],
    ["N28-5-1a", "1. Start <!--\n" + "   %% c %% 1. x <!--\n".repeat(5000) + "2. barriere\n-->", 5003],
    ["N28-5-1b", "10. 1. Start <!--\n" + "       %% c %% 1. x <!--\n".repeat(5000) + "    2. barriere\n-->", 5003],
    ["N28-5-1c", "> 1. Start <!--\n" + ">    %% c %% 1. x <!--\n".repeat(5000) + "> 2. barriere\n> -->", 5003],
    ["N28-5-1d", "- > Start <!--\n" + "  > %% c %% - x <!--\n".repeat(5000) + "> barriere\n  > -->", 5003],
    ["N28-5-1e", "- 100. > Start <!--\n" + "       > %% c %% - x <!--\n".repeat(5000) + "    > barriere\n       > -->", 5003],
    ["N28-5-2", ruler.join("\n"), 4096],
  ];
  for (const marker of ["-", "*", "+", "1.", "2."]) {
    const prefix = marker.endsWith(".") ? "1." : marker;
    const indent = " ".repeat(prefix.length + 1);
    rows.push(["N28-5-1/" + marker, prefix + " Start <!--\n"
      + (indent + "%% c %% " + prefix + " x <!--\n").repeat(5000) + marker + "\n-->", 5002]);
  }
  for (const [id, input, length] of rows) {
    assert.equal([...visibleSourceLines(input)].length, length, id);
  }
  const repeatedBackticks = "` ".repeat(20000);
  const repeatedMultilineObsidian = "a `\n" + "x %% 1\n\n%% y\n".repeat(2500) + "`";
  const repeatedSameLineObsidian = "a ` " + "%% 1\n\n%% x ".repeat(2500) + "`";
  const repeatedNoOpenerObsidian = "a " + "%% 1\n\n%% x ".repeat(4000);
  const repeatedAtxObsidian = "# a " + "%% 1\n\n%% x ".repeat(4000);
  const repeatedWrongBacktickWidth = "a ``\n" + "`x` %% 1\n\n%% y\n".repeat(4000) + "``";
  const repeatedWrongCloseTag = "a <code>\n" + "</span> %% 1\n\n%% y\n".repeat(4000) + "</code>";
  const repeatedAlternatingBackticks = "a ``\n" + "``x`` %% 1\n\n%% y\n".repeat(3000) + "``";
  const repeatedAttrs = "<code " + "a=\"x\" ".repeat(10000);
  const repeatedUnclosedOpen = "<code a=".repeat(4000);
  const repeatedFakeAngleSeamBlock = "a " + "<%% 1\n\n%%! ".repeat(5000);
  const repeatedFakeAngleSeamInline = "a " + "<%% %%! ".repeat(5000);
  const repeatedEvenBackslashSeam = "a " + "\\\\%% 1\n\n%%! ".repeat(5000);
  const repeatedFakeCodeSeam = "a " + "<c%% 1\n\n%%x ".repeat(5000);
  const repeatedLineInitialObsidian = "Start\n" + "%% c %% x\n".repeat(5000);
  const repeatedInlineBridgedBackticks = "``" + "%% c %%`".repeat(8000);
  const repeatedBlockBridgedBackticks = "`" + "%% c\n\n%%`".repeat(5000);
  const repeatedPartialTagInline = "<code " + "a=1 %% c %% ".repeat(4000) + ">TODO</code>";
  const repeatedPartialTagUnclosedQuote = "<code a=\"unclosed " + "%% c %% > ".repeat(4000);
  // N21-5-3 / N22-4-4 / N22-5-2 linear-time guards:
  const repeatedPairwiseBridgedBackticks = "`%% c %%` ".repeat(5000);
  const repeatedBackslashInline = "a " + "\\%% %%!".repeat(5000);
  const repeatedHtmlOpenInline = "a " + "<%% %%!--".repeat(5000);
  const repeatedHtmlShortInline = "a " + "<%% %%!--> ".repeat(5000);
  const repeatedCodeOpenInline = "a " + "<%% %%code>".repeat(5000);
  const repeatedHtmlCloseInline = "<!-- -%% c %%-> ".repeat(5000);
  const repeatedCodeCloseInline = "<code></co%% c %%de> ".repeat(5000);
  const repeatedCodeAttrGtInline = "<code " + "a=\">\" %% c %% ".repeat(5000) + "></code>";
  const repeatedBackslashBlock = "a " + "\\%% 1\n\n%%! ".repeat(5000);
  const repeatedHtmlOpenBlock = "<%% 1\n\n%%!-- ".repeat(5000) + "-->";
  const repeatedCodeAttrGtBlock = "<code " + "%% 1\n\n%% a=\">\" ".repeat(5000) + "></code>";
  const repeatedCodeBangBlock = "a " + "<%% 1\n\n%%code! ".repeat(5000);
  const repeatedAtxCodeBangBlock = "# a " + "<%% 1\n\n%%code! ".repeat(5000);
  const repeatedCodeSpaceBangBlock = "a " + "<code%% 1\n\n%% ! ".repeat(5000);
  const repeatedLineInitialList = "Start\n" + "%% c %% - x\n".repeat(5000);
  const repeatedLineInitialBtList = "Start `\n" + "%% c %% - `\n".repeat(5000);
  const repeatedLazyBlockquoteObs = "> Start\n" + "%% c %% x\n".repeat(5000);
  const repeatedLinkDefTitleBlock = "[a]: https://example.com \"" + "%% 1\n\n%% x ".repeat(5000) + "\"";
  const repeatedUnclosedQuotedTags = "<code a=\" ".repeat(5000) + "\" ! ></code>";
  // N23-4-5 / N23-5-2 linear-time guards (link-def splices, seam openers with outer opener,
  // and line-initial `%%` with open inline delimiter + late/barrier closer):
  const repeatedLinkDefDestBlock = "[a]: https://example.com/" + "%% 1\n\n%%x".repeat(5000);
  const repeatedLinkDefAngleBlock = "[a]: <https://example.com/" + "%% 1\n\n%%x".repeat(5000) + ">";
  const repeatedLinkDefLabelBlock = "[a" + "%% 1\n\n%%".repeat(5000) + "]: https://example.com";
  const repeatedLinkDefTrailBlock = "[a]: https://example.com" + " %% 1\n\n%%".repeat(5000);
  const repeatedLinkDefTitleEscBlock = "[a]: https://example.com \"" + "%% 1\n\n%% \\\" ".repeat(5000) + "\"";
  const repeatedOuterBtSeamBlock = "``` " + "`%% 1\n\n%%` ".repeat(5000) + "```";
  const repeatedOuterHtmlBtSeamBlock = "x <!-- " + "`%% 1\n\n%%` ".repeat(5000) + "-->";
  const repeatedOuterCodeBtSeamBlock = "x <code> " + "`%% 1\n\n%%` ".repeat(5000) + "</code>";
  const repeatedOuterHtmlTripleBtBlock = "x <!-- " + "`%% 1\n\n%%`%% 1\n\n%%` ".repeat(3000) + "-->";
  const repeatedOuterHtmlOpenBtBlock = "x <!-- ` " + "`%% 1\n\n%%` ".repeat(5000) + "-->";
  const repeatedOuterBtEscSeamBlock = "` " + "\\%% 1\n\n%%! ".repeat(5000) + "`";
  const repeatedLineInitialHtmlLateClose = "Start <!--\n" + "%% c %% - x <!--\n".repeat(5000) + "\nLater -->";
  const repeatedLineInitialCodeLateClose = "Start <code>\n" + "%% c %% - x <code>\n".repeat(5000) + "\n</code>";
  const repeatedLineInitialBqLateClose = "> Start <!--\n" + "%% c %% > <!--\n".repeat(5000) + "\n-->";
  const repeatedLineInitialBq2LateClose = "> Start <!--\n" + "> %% c %% - <!--\n".repeat(5000) + "\n-->";
  const repeatedLineInitialAtxBarrier = "Start <!--\n" + "%% c %% - x <!--\n".repeat(5000) + "# heading -->";
  const repeatedLineInitialListBarrier = "Start <!--\n" + "%% c %% - x <!--\n".repeat(5000) + "- y -->";
  const repeatedLineInitialBqBarrier = "Start <!--\n" + "%% c %% > > <!--\n".repeat(5000) + "> quote -->";
  const repeatedLineInitialMultilineObsBarrier = "Start <!--\n" + "%% c %% - x <!--\n".repeat(5000) + "%% a\n%% b\n\nLater -->";
  const repeatedLineInitialBtSwallow = "Start `\n" + "%% c %% - x\n".repeat(5000) + "Later `";
  const repeatedLineInitialUnclosedObs = "Start\n%% unclosed\n" + "%% c %% - fake\n".repeat(5000);
  // N24-4-5 / N24-5-5 linear-time guards:
  const repeatedPartialTagUnclosedObsGt = "<code %% >\n\n" + "%% a=1 %% >\n\n".repeat(5000) + "%%></code>";
  const repeatedPartialTagQuotedUnclosedObsGt = "<code a=\" %% >\n\n" + "%% x %% >\n\n".repeat(5000) + "%%\"></code>";
  const repeatedPartialTagZeroPosRewind = "<code a=\"" + " <code %% 1\n\n%% > ".repeat(5000) + "\" ></code>";
  const repeatedLinkDefSetextTitle = "[a]: https://example.com \"x %%\n===\n" + "%% x %%\n===\n".repeat(5000) + "%%\"";
  const repeatedLinkDefSetextDest = "[a]: https://example.com/%%\n===\n" + "%%x%%\n===\n".repeat(5000) + "%%";
  const repeatedLineInitialUnclosedObsBarrier = "Start <!--\n" + "%% c %% - x <!--\n".repeat(5000) + "%% open\n\n%%\n-->";
  const repeatedLineInitialTrailingBridgeObs = "Start <!--\n" + "%% c %% - x <!--\n".repeat(5000) + "a %%\n\n%% b\n\n-->";
  const repeatedLineInitialBqObsBarrier = "Start <!--\n" + "%% c %% - x <!--\n".repeat(5000) + "> %% c %%\n-->";
  const repeatedLineInitialPartialCodeStrayClose = "Start <code a=\"\n" + "%% c %% - x <code a=\"\n".repeat(5000) + "%% c %% </code>\n# barrier\n%% z %%";
  const repeatedLineInitialPartialCodeStrayPre = "Start <code a=\"\n" + "%% c %% - x <code a=\"\n".repeat(5000) + "%% c %% </pre>\n# barrier\n%% z %%";
  const repeatedLineInitialPartialUnquotedClose = "Start <code \n" + "%% c %% - x <code \n".repeat(5000) + "%% c %% ></code>\n# barrier\n%% z %%";
  // N25-4-2 / N25-5-2 / N25-5-3 / N25-5-4 linear-time guards:
  const repeatedCodeGtReplay = "Start <code>\n" + "%% c %% > x\n".repeat(5000) + "</code>";
  const repeatedPartialCodeDqGtReplay = "Start <code a=\"\n" + "%% c %% > x\n".repeat(5000) + "\"></code>";
  const repeatedPartialCodeDqSqReplay = "Start <code a=\"\n" + "%% c %% - '\n".repeat(5000) + "\"></code>";
  const repeatedPreSpanCloseReplay = "Start <pre>\n" + "%% c %% - </span>\n".repeat(5000) + "</pre>";
  const repeatedClosedBtOverObs = "`\n%% c %% - x `\n".repeat(3000);
  const repeatedClosedCodeOverObs = "<code>\n%% c %% - x </code>\n".repeat(3000);
  const repeatedClosedHtmlOverObs = "<!--\n%% c %% - x -->\n".repeat(3000);
  const repeatedOuterHtmlInnerBtObs = "Start <!--\n" + "`\n%% c %% - x\n`\n".repeat(2000) + "-->";
  const repeatedDeadBtInnerCodeObs = "Start `\n" + "<code>\n%% c %% - x\n</code>\n".repeat(2000);
  const repeatedAlternatingHtmlOverObs = "x <!--\n" + "%% c %% - [ ] a\n--> <!--\n".repeat(5000) + "-->";
  const repeatedAlternatingBtOverObs = "x `\n" + "%% c %% - [ ] a\n` `\n".repeat(5000) + "`";
  const repeatedBqSetextBarrier = "Start <!--\n" + "%% c %% > x <!--\n".repeat(5000) + "> ===\n-->";
  const repeatedListSetextBarrier3 = "Start <!--\n" + "%% c %% - x <!--\n".repeat(5000) + "   ===\n-->";
  const repeatedListSetextBarrier2 = "Start <!--\n" + "%% c %%- x <!--\n".repeat(5000) + "  ===\n-->";
  const repeatedBqListSetextBarrier = "> Start <!--\n" + "> %% c %% - x <!--\n".repeat(5000) + ">    ===\n> -->";
  const repeatedListSetextDashBarrier = "Start <!--\n" + "%% c %% - x <!--\n".repeat(5000) + "   --\n-->";
  const repeatedMultilineObsReplayList = "Start\n" + "%% a\n%% - [ ] x\n".repeat(5000);
  const repeatedMultilineObsReplayText = "Start\n" + "%% a\n%% plain text\n".repeat(5000);
  const repeatedMultilineObsBqSetextBarrier = "Start <!--\n" + "%% a\n%% > x <!--\n".repeat(3000) + "> ===\n-->";
  const repeatedLinkDefStandaloneObs = "[a]: https://example.com\n%% c %%\n".repeat(5000);
  const repeatedLinkDefSpaceSepObs = "[a]: https://example.com\n%% c1 %% %% c2 %%\n".repeat(5000);
  const repeatedNonLinkDefStandaloneObs = "[not a def\n" + "%% c %%\n".repeat(5000);
  const repeatedLinkDefOpenTitleObs = "[a]: https://example.com\n\"open\n" + "%% c %%\n".repeat(5000);
  // N26-4-2 / N26-5-3 / N26-5-4 / N26-5-5 linear-time guards:
  const repeatedFakeCodeCloseX = "Start <code>\n" + "%% c %% - </code x\n".repeat(5000) + "</code>";
  const repeatedFakePreCloseX = "Start <pre>\n" + "%% c %% - </pre x\n".repeat(5000) + "</pre>";
  const repeatedFakeCodeCloseGt = "Start <code>\n" + "%% c %% - [ ] a\n</code x >\n".repeat(3500);
  const repeatedMultilineCodeHeadGt = "Start <code>\n" + "%% c %% - [ ] a\n</code\n".repeat(4000) + "    >";
  const repeatedMultilineCodeHeadText = "Start <code>\n" + "%% c %% - </code\nx\n".repeat(3000) + "</code>";
  const repeatedUnclosedObsHtmlClose = "- <code>%%</code> <!-- %% a\n%% c %% - x\n-->\n" + "%% d %% - <code>%%</code> <!-- %% a\n%% c %% - x\n-->\n".repeat(2000);
  const repeatedBarrierBlockedOrder0 = "Outer <!--\n%% init %% - [ ] a <!-- `\n" + "%% c %% - [ ] b\n` `\n".repeat(3500) + "  ===\n-->";
  const repeatedBarrierBlockedOrder0Exact = "Outer <!--\n%% init %%- [ ] a <!-- `\n" + "%% c %% - [ ] b\n` `\n".repeat(3500) + "  ===\n-->";
  const repeatedNestedListIndentedHeading = "- - Start <!--\n" + "%% c %% - - x <!--\n".repeat(5000) + "    # heading\n-->";
  const repeatedListIndentedListBarrier = "- Start <!--\n" + "  %% c %% - x <!--\n".repeat(5000) + "    - barriere\n  -->";
  const repeatedBqListIndentedBarrier = "> - Start <!--\n" + ">   %% c %% - x <!--\n".repeat(5000) + ">     - barriere\n>   -->";
  const repeatedListBqIndentedHeading = "- > Start <!--\n" + "  %% c %% - > x <!--\n".repeat(5000) + "    # heading\n  -->";
  const repeatedBqListBqIndentedHeading = "> - > Start <!--\n" + ">   %% c %% > x <!--\n".repeat(5000) + ">     # heading\n>   -->";
  const repeatedLinkDefNoSpaceObs = "[a]: https://example.com\n\"open\n" + "%%c%%\n".repeat(5000);
  const repeatedNonLinkDefNoSpaceObs = "[not a def\n" + "%%c%%\n".repeat(5000);
  const repeatedLinkDefAlternatingPlainObs = "[a]: https://example.com\n\"open\n" + "%% c %%\nplain\n".repeat(3000);
  const repeatedLinkDefBracketObs = "[a]: https://example.com\n\"open\n" + "%% ] %%\n".repeat(5000);
  const repeatedLinkDefParenTitleObs = "[a]: https://example.com (Anfang\n%% c %%\n%% x %%)\n%% d %%\n".repeat(2500);
  const repeatedOrderedList4spObs = "100. Start\n" + "    %% c %% x\n".repeat(5000);
  const repeatedLinkDef4spObs = "[a]: https://example.com\n    %% c %%\n".repeat(5000);
  // N27-4-1: retained barrierProofs across non-paragraph blocks and line-bounded backtick widths
  const repeatedBarrierBlockStartObs = "a <!--\n" + "%% c %% >\n%% x %% a <!--\n".repeat(2500) + "- stop\n-->";
  const repeatedBarrierIndentedCode = "a <!--\n" + "%% c %% >\n    code\na <!--\n".repeat(2000) + "- stop\n-->";
  const repeatedBarrierLinkDefStrip = "a <!--\n" + "%% c %% - [a]: u\n- a <!--\n".repeat(2000) + "- stop\n-->";
  const repeatedBarrierFencedCode = "a <!--\n" + "%% c %% - ```\n- ```\n- a <!--\n".repeat(1500) + "- stop\n-->";
  const repeatedBarrierHtmlBlock = "a <!--\n" + "%% c %% - <div></div>\n- a <!--\n".repeat(2000) + "- stop\n-->";
  const repeatedBarrierAtxHeading = "a <!--\n" + "%% c %% - # h %% x %% y\n- a <!--\n".repeat(2000) + "- stop\n-->";
  const repeatedBacktickWidthPyramid = "a `\n"
    + Array.from({ length: 449 }, (_, i) => "%% c %% - a " + "`".repeat(i + 2) + "\n").join("")
    + "- stop\n"
    + Array.from({ length: 450 }, (_, i) => "`".repeat(i + 1)).join(" ");
  const repeatedNestedBarrierClobber = "a <!--\n" + "%% c %% > a <!--\n> %% c %% b\n> c\nx\na <!--\n".repeat(1500) + "   ===\n-->";
  // N27-4-2 / N27-5-2: incremental §6.6 attribute DFA for multiline incomplete <code/<pre tags
  const repeatedIncompleteCodeDqInline = "<code a=\"\n" + "%% c %% - [ ] \" a=\"\n".repeat(3000) + "\">\n</code>";
  const repeatedIncompletePreSqInline = "<pre a='\n" + "%% c %% - [ ] ' a='\n".repeat(3000) + "'>\n</pre>";
  const repeatedIncompleteCodeUnquoted = "<code a=\n" + "%%x\na=\n".repeat(3000) + "x>\n</code>";
  const repeatedIncompleteCodeDqSplit = "Start <code a=\"\n" + "%% c %% - [ ] x\n\" b=\"\n".repeat(4000) + "\"></code>";
  const repeatedIncompleteCodeDqMultilineObs = "Start <code a=\"\n" + "%%\n%%\" b=\"\n".repeat(4000) + "\"></code>";
  const repeatedIncompleteCodeMidlineObs = "Start <code a=\"\n" + "x %% c %% y\n\" b=\"\n".repeat(3000) + "%% d %% - [ ] z\n\"></code>";
  const repeatedIncompleteCodeUnclosedObs = "Start <code a=\" %%\n" + "%%\" b=\" %%\n".repeat(3000) + "\"></code>";
  // N27-5-1: indented > with inner block barriers inside list-wrapped blockquotes
  const repeatedListBqIndentedQuoteAtx = "- > Start <!--\n" + "  > %% c %% - x <!--\n".repeat(5000) + "    > # barriere\n  > -->";
  const repeatedListBqIndentedQuoteBlank = "- > Start <!--\n" + "  > %% c %% - x <!--\n".repeat(5000) + "    > \n  > -->";
  const repeatedListBqIndentedQuoteSetext = "- > Start <!--\n" + "  > %% c %% - x <!--\n".repeat(5000) + "    >   ===\n  > -->";
  const repeatedNestedBqListBqIndentedQuoteAtx = "> - > Start <!--\n" + ">   > %% c %% - x <!--\n".repeat(5000) + ">     > # barriere\n>   > -->";
  const repeatedListBqListIndentedQuoteInnerBlock = "- > - Start <!--\n" + "  >   %% c %% - x <!--\n".repeat(3000) + "    >     # barriere\n  > -->";

  assert.equal([...visibleSourceLines(repeatedBackticks)].length, 1);
  assert.equal([...visibleSourceLines(repeatedMultilineObsidian)].length, 2502);
  assert.equal([...visibleSourceLines(repeatedSameLineObsidian)].length, 1);
  assert.equal([...visibleSourceLines(repeatedNoOpenerObsidian)].length, 1);
  assert.equal([...visibleSourceLines(repeatedAtxObsidian)].length, 1);
  assert.equal([...visibleSourceLines(repeatedWrongBacktickWidth)].length, 4002);
  assert.equal([...visibleSourceLines(repeatedWrongCloseTag)].length, 4002);
  assert.equal([...visibleSourceLines(repeatedAlternatingBackticks)].length, 3001);
  assert.equal([...visibleSourceLines(repeatedAttrs)].length, 1);
  assert.equal([...visibleSourceLines(repeatedUnclosedOpen)].length, 1);
  assert.equal([...visibleSourceLines(repeatedFakeAngleSeamBlock)].length, 1);
  assert.equal([...visibleSourceLines(repeatedFakeAngleSeamInline)].length, 1);
  assert.equal([...visibleSourceLines(repeatedEvenBackslashSeam)].length, 1);
  assert.equal([...visibleSourceLines(repeatedFakeCodeSeam)].length, 1);
  assert.equal([...visibleSourceLines(repeatedLineInitialObsidian)].length, 5001);
  assert.equal([...visibleSourceLines(repeatedInlineBridgedBackticks)].length, 1);
  assert.equal([...visibleSourceLines(repeatedBlockBridgedBackticks)].length, 1);
  assert.equal([...visibleSourceLines(repeatedPartialTagInline, { omitInlineCode: true })].length, 1);
  assert.equal([...visibleSourceLines(repeatedPartialTagUnclosedQuote)].length, 1);
  assert.deepEqual([...visibleSourceLines(repeatedPairwiseBridgedBackticks, { omitInlineCode: true })], []);
  assert.equal([...visibleSourceLines(repeatedPairwiseBridgedBackticks)][0].startsWith("`%% c %%`"), true);
  assert.equal([...visibleSourceLines(repeatedBackslashInline)].length, 1);
  assert.equal([...visibleSourceLines(repeatedHtmlOpenInline)].length, 1);
  assert.equal([...visibleSourceLines(repeatedHtmlShortInline)].length, 1);
  assert.equal([...visibleSourceLines(repeatedCodeOpenInline)].length, 1);
  assert.equal([...visibleSourceLines(repeatedHtmlCloseInline)].length, 0);
  assert.equal([...visibleSourceLines(repeatedCodeCloseInline, { omitInlineCode: true })].length, 1);
  assert.equal([...visibleSourceLines(repeatedCodeAttrGtInline, { omitInlineCode: true })].length, 1);
  assert.equal([...visibleSourceLines(repeatedBackslashBlock)].length, 5000);
  assert.equal([...visibleSourceLines(repeatedHtmlOpenBlock)].length, 1);
  assert.equal([...visibleSourceLines(repeatedCodeAttrGtBlock, { omitInlineCode: true })].length, 1);
  assert.equal([...visibleSourceLines(repeatedCodeBangBlock)].length, 1);
  assert.equal([...visibleSourceLines(repeatedAtxCodeBangBlock)].length, 1);
  assert.equal([...visibleSourceLines(repeatedCodeSpaceBangBlock)].length, 1);
  assert.equal([...visibleSourceLines(repeatedLineInitialList)].length, 5001);
  assert.equal([...visibleSourceLines(repeatedLineInitialBtList)].length, 5001);
  assert.equal([...visibleSourceLines(repeatedLazyBlockquoteObs)].length, 5001);
  assert.equal([...visibleSourceLines(repeatedLinkDefTitleBlock)].length, 1);
  assert.equal([...visibleSourceLines(repeatedUnclosedQuotedTags)].length, 1);
  assert.equal([...visibleSourceLines(repeatedLinkDefDestBlock)].length, 1);
  assert.equal([...visibleSourceLines(repeatedLinkDefAngleBlock)].length, 1);
  assert.equal([...visibleSourceLines(repeatedLinkDefLabelBlock)].length, 1);
  assert.equal([...visibleSourceLines(repeatedLinkDefTrailBlock)].length, 1);
  assert.equal([...visibleSourceLines(repeatedLinkDefTitleEscBlock)].length, 1);
  assert.equal([...visibleSourceLines(repeatedOuterBtSeamBlock, { omitInlineCode: true })].length, 1);
  assert.equal([...visibleSourceLines(repeatedOuterHtmlBtSeamBlock)].length, 1);
  assert.equal([...visibleSourceLines(repeatedOuterCodeBtSeamBlock, { omitInlineCode: true })].length, 1);
  assert.equal([...visibleSourceLines(repeatedOuterHtmlTripleBtBlock)].length, 1);
  assert.equal([...visibleSourceLines(repeatedOuterHtmlOpenBtBlock)].length, 1);
  assert.equal([...visibleSourceLines(repeatedOuterBtEscSeamBlock, { omitInlineCode: true })].length, 5000);
  assert.equal([...visibleSourceLines(repeatedLineInitialHtmlLateClose)].length, 5002);
  assert.equal([...visibleSourceLines(repeatedLineInitialCodeLateClose)].length, 5001);
  assert.equal([...visibleSourceLines(repeatedLineInitialBqLateClose)].length, 2);
  assert.equal([...visibleSourceLines(repeatedLineInitialBq2LateClose)].length, 2);
  assert.equal([...visibleSourceLines(repeatedLineInitialAtxBarrier)].length, 5002);
  assert.equal([...visibleSourceLines(repeatedLineInitialListBarrier)].length, 5002);
  assert.equal([...visibleSourceLines(repeatedLineInitialBqBarrier)].length, 2);
  assert.equal([...visibleSourceLines(repeatedLineInitialMultilineObsBarrier)].length, 5003);
  assert.deepEqual([...visibleSourceLines(repeatedLineInitialBtSwallow, { omitInlineCode: true })], ["Start `", ...Array(5000).fill("- x"), "Later `"]);
  assert.equal([...visibleSourceLines(repeatedLineInitialUnclosedObs)].length, 2);
  assert.equal([...visibleSourceLines(repeatedPartialTagUnclosedObsGt, { omitInlineCode: true })].length, 1);
  assert.equal([...visibleSourceLines(repeatedPartialTagQuotedUnclosedObsGt, { omitInlineCode: true })].length, 1);
  assert.equal([...visibleSourceLines(repeatedPartialTagZeroPosRewind, { omitInlineCode: true })].length, 1);
  assert.equal([...visibleSourceLines(repeatedLinkDefSetextTitle)].length, 1);
  assert.equal([...visibleSourceLines(repeatedLinkDefSetextDest)].length, 2501);
  assert.equal([...visibleSourceLines(repeatedLineInitialUnclosedObsBarrier)].length, 5002);
  assert.equal([...visibleSourceLines(repeatedLineInitialTrailingBridgeObs)].length, 5003);
  assert.equal([...visibleSourceLines(repeatedLineInitialBqObsBarrier)].length, 5002);
  assert.equal([...visibleSourceLines(repeatedLineInitialPartialCodeStrayClose)].length, 5003);
  assert.equal([...visibleSourceLines(repeatedLineInitialPartialCodeStrayPre)].length, 5003);
  assert.equal([...visibleSourceLines(repeatedLineInitialPartialUnquotedClose)].length, 5002);
  assert.equal([...visibleSourceLines(repeatedCodeGtReplay, { omitInlineCode: true })].length, 5002);
  assert.equal([...visibleSourceLines(repeatedPartialCodeDqGtReplay, { omitInlineCode: true })].length, 5002);
  assert.equal([...visibleSourceLines(repeatedPartialCodeDqSqReplay, { omitInlineCode: true })].length, 5002);
  assert.equal([...visibleSourceLines(repeatedPreSpanCloseReplay, { omitInlineCode: true })].length, 1);
  assert.equal([...visibleSourceLines(repeatedClosedBtOverObs)].length, 3001);
  assert.equal([...visibleSourceLines(repeatedClosedCodeOverObs, { omitInlineCode: true })].length, 0);
  assert.equal([...visibleSourceLines(repeatedClosedHtmlOverObs)].length, 0);
  assert.equal([...visibleSourceLines(repeatedOuterHtmlInnerBtObs)].length, 4003);
  assert.equal([...visibleSourceLines(repeatedDeadBtInnerCodeObs, { omitInlineCode: true })].length, 6001);
  assert.equal([...visibleSourceLines(repeatedAlternatingHtmlOverObs)].length, 10001);
  assert.equal([...visibleSourceLines(repeatedAlternatingBtOverObs, { omitInlineCode: true })].length, 5002);
  assert.equal([...visibleSourceLines(repeatedBqSetextBarrier)].length, 5002);
  assert.equal([...visibleSourceLines(repeatedListSetextBarrier3)].length, 5002);
  assert.equal([...visibleSourceLines(repeatedListSetextBarrier2)].length, 5002);
  assert.equal([...visibleSourceLines(repeatedBqListSetextBarrier)].length, 5002);
  assert.equal([...visibleSourceLines(repeatedListSetextDashBarrier)].length, 5002);
  assert.equal([...visibleSourceLines(repeatedMultilineObsReplayList)].length, 5001);
  assert.equal([...visibleSourceLines(repeatedMultilineObsReplayText)].length, 5001);
  assert.equal([...visibleSourceLines(repeatedMultilineObsBqSetextBarrier)].length, 3002);
  assert.equal([...visibleSourceLines(repeatedLinkDefStandaloneObs)].length, 0);
  assert.equal([...visibleSourceLines(repeatedLinkDefSpaceSepObs)].length, 0);
  assert.equal([...visibleSourceLines(repeatedNonLinkDefStandaloneObs)].length, 1);
  assert.equal([...visibleSourceLines(repeatedLinkDefOpenTitleObs)].length, 1);
  assert.equal([...visibleSourceLines(repeatedFakeCodeCloseX, { omitInlineCode: true })].length, 5002);
  assert.equal([...visibleSourceLines(repeatedFakePreCloseX, { omitInlineCode: true })].length, 5002);
  assert.equal([...visibleSourceLines(repeatedFakeCodeCloseGt)].length, 7001);
  assert.equal([...visibleSourceLines(repeatedMultilineCodeHeadGt, { omitInlineCode: true })].length, 8001);
  assert.equal([...visibleSourceLines(repeatedMultilineCodeHeadText, { omitInlineCode: true })].length, 6002);
  assert.equal([...visibleSourceLines(repeatedUnclosedObsHtmlClose)].length, 1);
  assert.equal([...visibleSourceLines(repeatedBarrierBlockedOrder0)].length, 7004);
  assert.equal([...visibleSourceLines(repeatedBarrierBlockedOrder0Exact)].length, 7004);
  assert.equal([...visibleSourceLines(repeatedNestedListIndentedHeading)].length, 5003);
  assert.equal([...visibleSourceLines(repeatedListIndentedListBarrier)].length, 5003);
  assert.equal([...visibleSourceLines(repeatedBqListIndentedBarrier)].length, 5003);
  assert.equal([...visibleSourceLines(repeatedListBqIndentedHeading)].length, 5003);
  assert.equal([...visibleSourceLines(repeatedBqListBqIndentedHeading)].length, 5003);
  assert.equal([...visibleSourceLines(repeatedLinkDefNoSpaceObs)].length, 1);
  assert.equal([...visibleSourceLines(repeatedNonLinkDefNoSpaceObs)].length, 1);
  assert.equal([...visibleSourceLines(repeatedLinkDefAlternatingPlainObs)].length, 3001);
  assert.equal([...visibleSourceLines(repeatedLinkDefBracketObs)].length, 1);
  assert.equal([...visibleSourceLines(repeatedLinkDefParenTitleObs)].length, 5000);
  assert.equal([...visibleSourceLines(repeatedOrderedList4spObs)].length, 5001);
  assert.equal([...visibleSourceLines(repeatedLinkDef4spObs)].length, 0);
  assert.equal([...visibleSourceLines(repeatedBarrierBlockStartObs)].length, 2503);
  assert.equal([...visibleSourceLines(repeatedBarrierIndentedCode)].length, 2003);
  assert.equal([...visibleSourceLines(repeatedBarrierLinkDefStrip)].length, 2003);
  assert.equal([...visibleSourceLines(repeatedBarrierFencedCode)].length, 1503);
  assert.equal([...visibleSourceLines(repeatedBarrierHtmlBlock)].length, 2003);
  assert.equal([...visibleSourceLines(repeatedBarrierAtxHeading)].length, 4003);
  assert.equal([...visibleSourceLines(repeatedBacktickWidthPyramid)].length, 452);
  assert.equal([...visibleSourceLines(repeatedNestedBarrierClobber)].length, 7501);
  assert.deepEqual([...visibleSourceLines(repeatedIncompleteCodeDqInline, { omitInlineCode: true })], ['<code a="', ...Array(3000).fill('- [ ] " a="'), '">', "</code>"]);
  assert.deepEqual([...visibleSourceLines(repeatedIncompletePreSqInline, { omitInlineCode: true })], []);
  assert.deepEqual([...visibleSourceLines(repeatedIncompleteCodeUnquoted, { omitInlineCode: true })], ["<code a=", ...Array(1500).fill(["x", "a="]).flat(), "x>", "</code>"]);
  assert.deepEqual([...visibleSourceLines(repeatedIncompleteCodeDqSplit, { omitInlineCode: true })], ['Start <code a="', ...Array(4000).fill(["- [ ] x", '" b="']).flat(), '"></code>']);
  assert.deepEqual([...visibleSourceLines(repeatedIncompleteCodeDqMultilineObs, { omitInlineCode: true })], ['Start <code a="', ...Array(4000).fill('" b="'), '"></code>']);
  assert.deepEqual([...visibleSourceLines(repeatedIncompleteCodeMidlineObs, { omitInlineCode: true })], ['Start <code a="', ...Array(3000).fill(["x  y", '" b="']).flat(), "- [ ] z", '"></code>']);
  assert.deepEqual([...visibleSourceLines(repeatedIncompleteCodeUnclosedObs, { omitInlineCode: true })], ['Start <code a="' + ' " b="'.repeat(3000)]);
  assert.equal([...visibleSourceLines(repeatedListBqIndentedQuoteAtx)].length, 5003);
  assert.equal([...visibleSourceLines(repeatedListBqIndentedQuoteBlank)].length, 5002);
  assert.equal([...visibleSourceLines(repeatedListBqIndentedQuoteSetext)].length, 5001);
  assert.equal([...visibleSourceLines(repeatedNestedBqListBqIndentedQuoteAtx)].length, 5003);
  assert.equal([...visibleSourceLines(repeatedListBqListIndentedQuoteInnerBlock)].length, 3003);
});


test("O-26: drain a long paragraph in order before the following heading", () => {
  const lines = Array.from({ length: 30000 }, (_, i) => "Line " + i);
  const input = lines.join("\n") + "\n# Final";
  assert.deepEqual([...visibleSourceLines(input)], [...lines, "# Final"]);
});

test("N29-4-1: hidden inline code holds the paragraph across a comment-only line", () => {
  for (const span of ["`Befehl`", "<code>Befehl</code>"]) {
    for (const tail of ["    [[Fehlende Notiz]]", "<custom-tag>", "2. [ ] Fortsetzung"]) {
      const input = span + "\n%% Kommentar %%\n" + tail;
      for (const omitInlineCode of [true, false]) {
        const entries = [...visibleSourceEntries(input, { omitInlineCode })];
        assert.deepEqual(entries.map(row => row.text), omitInlineCode ? [tail.trim()] : [span, tail.trim()]);
        assert.equal(entries.at(-1).listItemStart, false);
      }
    }
  }
  assert.deepEqual([...visibleSourceLines("[ref]: /url\n%% Kommentar %%\n    code")], []);
});

test("N29-4-2/N29-5-2: nested markers and whitespace runs need bounded character visits", () => {
  const original = String.prototype.charCodeAt;
  for (const n of [128, 512]) {
    for (const input of [
      "- ".repeat(n) + "[ ] Aufgabe",
      "* ".repeat(n) + "x",
      "+ ".repeat(n) + "x\n" + "  ".repeat(n) + "y",
      "1. ".repeat(n) + "Text\n" + " ".repeat(3 * n) + "Fortsetzung",
      "- ".repeat(n) + "x\n" + "\t".repeat(n / 2) + "y",
    ]) {
      let visits = 0;
      let entries;
      try {
        String.prototype.charCodeAt = function (i) { visits++; return original.call(this, i); };
        entries = [...visibleSourceEntries(input)];
      } finally {
        String.prototype.charCodeAt = original;
      }
      assert.equal(entries[0].listMarkerCount, n);
      assert.equal(entries.length, input.includes("\n") ? 2 : 1);
      assert.ok(visits <= 32 * input.length, String(visits));
    }
  }
  assert.deepEqual([...visibleSourceLines("- - * * *")], []);
});

test("N29-4-3/N29-5-3: long paragraphs and quoted attributes use forward lookups", () => {
  const n = 16384;
  assert.equal([...visibleSourceLines("Text\n".repeat(n))].length, n);
  const attrs = "a=\"x\" b='y' ".repeat(n);
  const input = "start <code " + attrs + ">hidden</code> end";
  assert.deepEqual([...visibleSourceLines(input, { omitInlineCode: true })], ["start   end"]);
  assert.deepEqual([...visibleSourceLines("<code " + attrs)], [("<code " + attrs).trim()]);
});

test("N29-5-4: a reference label counts Unicode code points", () => {
  for (const n of [998, 999]) {
    const input = "[" + "a".repeat(n) + "😀]: https://example.com \"Anfang\nTODO: Beispiel [[Muster]]\nEnde\"";
    for (const omitInlineCode of [true, false]) {
      assert.deepEqual([...visibleSourceLines(input, { omitInlineCode })], n === 998 ? [] : input.split("\n"));
    }
  }
});

test("N30-4-1/N30-5-1: runs of blank lines visit open list items a bounded number of times", () => {
  const n = 512;
  const push = Array.prototype.push;
  let visits = 0;
  let entries;
  try {
    Array.prototype.push = function (...values) {
      const item = values[0];
      if (item?.type === "list_item" && Object.hasOwn(item, "hasChildren")) {
        let value = item.hasChildren;
        Object.defineProperty(item, "hasChildren", {
          get() { visits++; return value; },
          set(next) { value = next; },
        });
      }
      return push.apply(this, values);
    };
    for (const opaque of ["~~~", "<pre>", "    code"]) {
      [...visibleSourceEntries("- ".repeat(n) + opaque + "\n".repeat(n))];
    }
    entries = [...visibleSourceEntries("- ".repeat(n) + "Text\n" + "\n \t\n".repeat(n) + "Ende")];
  } finally {
    Array.prototype.push = push;
  }
  assert.equal(entries.length, 2);
  assert.equal(entries[0].listMarkerCount, n);
  assert.equal(entries[1].text, "Ende");
  assert.ok(visits <= n * 18, String(visits));
});

test("N30-4-2: block comments do not repeatedly trim the line ending", () => {
  const n = 512;
  const input = "%%c%%".repeat(n) + "- [ ] Plan" + " ".repeat(n);
  const trim = String.prototype.trim;
  let work = 0;
  let lines;
  try {
    String.prototype.trim = function () {
      const result = trim.call(this);
      work += this.length - result.length;
      return result;
    };
    lines = [...visibleSourceLines(input)];
  } finally {
    String.prototype.trim = trim;
  }
  assert.deepEqual(lines, ["- [ ] Plan"]);
  assert.ok(work < input.length * 4, String(work));
});

test("N30-5-2: a cut before the first label cannot create a raw reference definition", () => {
  const text = '[r]: /ziel "Titel\nTODO: Sitzung vorbereiten [[Raum]]\nEnde"';
  for (const omitInlineCode of [true, false]) {
    for (const prefix of ["", "Start\n\n", "- "]) {
      const input = prefix + "%% Intern %% " + text;
      // O-32: only a visible marker keeps the space after the cut.
      const expected = (prefix === "- " ? "-  " : prefix) + text;
      assert.deepEqual([...visibleSourceLines(input, { omitInlineCode })], expected.split("\n").filter(Boolean));
    }
    assert.deepEqual([...visibleSourceLines("%% Intern %% - [r]: /ziel", { omitInlineCode })], []);
    assert.deepEqual([...visibleSourceLines("%% Intern %%\n" + text, { omitInlineCode })], []);
  }
});

test("N31-4-2: quoted blank lines skip unchanged nested lists", () => {
  const n = 512;
  const push = Array.prototype.push;
  let visits = 0;
  try {
    Array.prototype.push = function (...values) {
      const item = values[0];
      if (item?.type === "list_item" && Object.hasOwn(item, "hasChildren")) {
        let value = item.hasChildren;
        Object.defineProperty(item, "hasChildren", {
          get() { visits++; return value; },
          set(next) { value = next; },
        });
      }
      return push.apply(this, values);
    };
    for (const leaf of ["Text", "~~~", "<pre>"]) {
      const input = "> " + "- ".repeat(n) + leaf + "\n" + ">\n> \n>\t\n".repeat(n) + "Ende";
      const entries = [...visibleSourceEntries(input)];
      assert.equal(entries.length, leaf === "Text" ? 2 : 1);
      assert.equal(entries.at(-1).text, "Ende");
    }
  } finally {
    Array.prototype.push = push;
  }
  assert.ok(visits <= n * 12, String(visits));
});

for (const tag of ["code", "pre"]) test("N31-5-2: nested example inside an unmatched " + tag + " attribute", () => {
  for (const sample of ["%%", "[[Raum]]"]) {
    const example = '<' + tag + '>' + sample + '</' + tag + '>';
    const line = 'Text <' + tag + ' title="' + example + '"> Rest';
    const task = "- [ ] Plan abgeben";
    const text = line + "\n" + task;
    assert.deepEqual([...visibleSourceLines(text)], [line, task]);
    assert.deepEqual([...visibleSourceLines(text, { omitInlineCode: true })], [line.replace(example, " "), task]);
  }
});

test("N34-4-3/N34-5-4/5 keep source spacing after visible markers in both modes", () => {
  for (const omitInlineCode of [true, false]) {
    for (const [input, expected] of [
      ["> Start\n> %% a %% %% b %% TODO: Pat", ["> Start", ">   TODO: Pat"]],
      ["> Start\n> %% a %%\t%% b %% TODO: Pat", ["> Start", "> \t TODO: Pat"]],
      ["- %% c %% [ ] Pat", ["-  [ ] Pat"]],
      ["- - %% c %% [ ] Pat", ["- -  [ ] Pat"]],
    ]) assert.deepEqual([...visibleSourceLines(input, { omitInlineCode })], expected);
  }
});

test("N35-4-3/N35-5-5/6 preserve all marker, comment and code spacing", () => {
  for (const marker of ["> ", "- "]) {
    for (const omitInlineCode of [true, false]) {
      for (const before of ["", marker + "Start\n"]) {
        const input = before + marker + "%% intern %% # Plan";
        const last = [...visibleSourceEntries(input, { omitInlineCode })].at(-1);
        assert.equal(last.text, marker + " # Plan");
        assert.equal(last.blockType, "atx_heading");
      }
      for (const code of ["`x`", "<code>x</code>"]) {
        assert.deepEqual([...visibleSourceLines(marker + code + " Plan", { omitInlineCode })],
          [marker + (omitInlineCode ? " " : code) + " Plan"]);
        assert.deepEqual([...visibleSourceLines(marker + code, { omitInlineCode: true })], []);
      }
    }
  }
});
