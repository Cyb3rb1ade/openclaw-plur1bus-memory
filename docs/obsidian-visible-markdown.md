# Sichtbares Markdown im Obsidian-Scanner (`visibleSourceLines`)

Diese Spezifikation ist der verbindliche Maßstab für `lib/obsidian/visible-markdown.js` (re-exportiert über `lib/obsidian/frontmatter.js`) und seine Aufrufer. Sie legt fest, welche Teile einer Markdown-Notiz als sichtbar gelten.

## Maßstab

Sichtbar ist, was Obsidians Lesemodus als Text oder Checkbox rendert. Technisch gilt:

- CommonMark 0.31.2 (`spec.commonmark.org`): erst die Blockstruktur, dann die Inline-Analyse je Leaf-Block.
- GFM-Aufgabenlisten für Checkboxen am Beginn eines Listenpunkts.
- Obsidian-Kommentare `%%` als einzige weitere Erweiterung.

Zeilenenden werden vorab mit `normalizedMarkdown()` normalisiert (führendes UTF-8-BOM entfernt, CRLF und CR auf LF umgestellt). Tabulatoren werden bei Einrückungen und Container-Präfixen nach CommonMark §2.2 auf 4er-Tabstops expandiert.

## Projektregeln (P1 bis P9)

Wo CommonMark nichts festlegt oder Obsidian abweicht, gelten diese Regeln:

- **P1, Vorrang:** Der am weitesten links stehende Öffner gewinnt. Öffner sind:
  - Backtick-Lauf
  - `<!--`
  - `%%`
  - Inline-`<code>`/`<pre>`

  Innerhalb eines Code-Spans ist alles literal, auch `%%`, `<!--` und HTML. Innerhalb eines Kommentars sind Backticks literal.
- **P2, Code-Spans:**
  - Es gilt CommonMark: Der Schließer ist ein Backtick-Lauf exakt gleicher Länge **innerhalb desselben Leaf-Blocks**.
  - Ein Code-Span kann Zeilen überspannen, aber nie eine Blockgrenze.
  - Ein Lauf ohne Schließer ist literaler Text.
  - Backslash-Escapes vor dem Öffner gelten nach CommonMark.
- **P3, Inline-`<!--`:**
  - Ein `<!--` mitten im Absatz ist nur dann ein Kommentar, wenn `-->` im selben Leaf-Block folgt.
  - Ohne Schließer ist es literaler, sichtbarer Text (CommonMark).
  - `<!--` am Zeilenanfang ist ein HTML-Block vom Typ 2. Er läuft bis zur Zeile mit `-->`, ungeschlossen bis zum Ende des umgebenden Containers bzw. Dokuments (CommonMark).
- **P4, `%%`:**
  - Ein `%%` außerhalb von Code (Fenced, Indented, HTML-Block, Code-Span nach P1) öffnet einen Obsidian-Kommentar. Er endet am nächsten `%%`, auch über Zeilen- und Blockgrenzen hinweg.
  - Der Kommentar gilt als aus dem Text herausgeschnitten. Darin wird keine Blockstruktur erkannt, also auch kein Fence und kein Listenpunkt.
  - Nach dem schließenden `%%` läuft der Container- und Leaf-Kontext weiter, in dem der Kommentar begann.
  - **Trenngrenze (Entscheidung SF-7):** Ein herausgeschnittener Kommentar trennt.
    - Zeichen vor dem öffnenden und nach dem schließenden `%%` bilden nie gemeinsam ein Token. Ausgeschlossen sind Backtick-Lauf, `<!--`, `-->`, `%%` und die Tags `<code…>`, `</code>`, `<pre…>`, `</pre>`. Ein Tag mit `%%` in seinem Text (etwa `<code %% c %%>` oder `<code a="x %% c %%">`) wird so beurteilt, wie er im Rohtext steht.
    - Die Inlinephase entscheidet in einem Durchgang von links nach rechts am Rohtext des Leaf-Blocks. Was links von einem ungedeckten `%%` steht, wird ohne Blick hinter den Kommentar entschieden und ist endgültig.
      - Ein Öffner links davon hat seinen Schließer im Rohtext vor dem Kommentar, oder er ist literal.
      - Ein Öffner, dessen Schließer im Rohtext des Leaf-Blocks hinter dem `%%` und vor der nächsten Trenngrenze nach SF-8 liegt, deckt das `%%` nach P1 (Entscheidung SF-3). Dann gibt es keinen Kommentar. Ein `%%` am Zeilenanfang deckt er nie (Entscheidung SF-8).
      - Ein Öffner links eines Kommentars wird nie mit einem Schließer nach dem Kommentar gepaart. Das gilt auch, wenn dieser Text nach einem blockübergreifenden Kommentar an den Leaf-Block angehängt wird.
    - Link-Referenzdefinitionen (P9) werden am Rohtext erkannt. Ein `%%` in Ziel oder Titel gehört zur unsichtbaren Definition. Ein Kommentar macht ungültigen Text nicht gültig.
    - **`%%` am Zeilenanfang (Entscheidung SF-8):** Beginnt eine Zeile eines offenen Absatzes nach Container-Präfixen und Einrückung mit einem unescaped `%%`, ist diese Zeile eine Trenngrenze.
      - Ein Backtick-Lauf, `<!--`, Inline-`<code>` oder `<pre>` aus einer früheren Zeile wird nie mit einem Schließer ab dieser Zeile gepaart und deckt dieses `%%` nicht. Ein solcher Öffner hat seinen Schließer im Rohtext vor dieser Zeile, oder er ist literal.
      - Das `%%` ist damit immer ein Kommentarzeichen. Es schließt einen offenen Kommentar oder öffnet einen neuen.
      - Für eine Link-Referenzdefinition (P9) endet der Rohtext vor dieser Zeile. Ist die Definition bis dahin nicht vollständig, ist sie ungültig und bleibt Absatztext.
      - Die Entscheidung fällt allein an dieser Zeile, ohne Blick auf spätere Zeilen. Fenced Code, Indented Code und HTML-Blöcke (P6, P7) sind keine offenen Absätze; dort bleibt `%%` literal.
      - Der Neubeginn der Blockphase nach einem zeileninitialen `%% … %%` bleibt wie bisher, zum Beispiel `%% c %% - [ ] Aufgabe`. Links Entschiedenes ist endgültig.
      - Bewusste Projektfestlegung wie bei SF-7: Mehrzeiliger Inline-Code, Inline-`<code>`/`<pre>` oder Inline-`<!--`, dessen Folgezeile mit `%%` beginnt, wird an dieser Zeile getrennt. Text darin kann sichtbar werden (``Beispiel: `Anfang\n%% c %% TODO: x\nEnde` ``), und ein dort ungeschlossenes `%%` verbirgt den Rest des Dokuments.
    - Bewusste Projektfestlegung: Ob Obsidian an diesen Stellen genauso rendert, ist nicht geprüft. Die Regel kann Text sichtbar machen, der im Lesemodus verborgen wäre, etwa `<co%% x %%de>TODO: y</code>` oder eine Zeile nach einem Backtick, dessen Partner erst hinter einem blockübergreifenden Kommentar steht. Das wird für einen Scanner in linearer Zeit ohne Sonderfälle in Kauf genommen.
  - Ein ungeschlossenes `%%` macht den Rest des Dokuments unsichtbar.
  - Beispiel (Entscheidung SF-3): Beginnt in einem offenen Absatz vor einem `%%`, das nicht am Zeilenanfang steht, ein Backtick-Lauf, dessen Schließer im Rohtext dahinter liegt (etwa ``Text `a\nb %% c` Ende``), gewinnt nach P1 der weiter links stehende Backtick-Öffner; das `%%` innerhalb dieses Code-Spans bleibt literal. Steht das `%%` am Zeilenanfang (etwa ``Hinweis zum Zeichen `:\n%%\n`a`\nTODO: Beispiel im Obsidian-Kommentar\n%%``), gilt SF-8: Der Backtick ist literal, und die Zeilen bis zum nächsten `%%` sind Kommentar.
- **P5, Inline-`<code>…</code>` und `<pre>…</pre>` im Absatz:** Sie werden wie ein Code-Span behandelt (Inhalt literal), aber nur, wenn der passende Schließer im selben Leaf-Block steht. Sonst ist der Tag literaler Text.
- **P6, HTML-Blöcke:** HTML-Blöcke aller Typen 1–7 sind unsichtbar, mit Start- und Endbedingungen nach CommonMark. Typ 7 kann keinen Absatz unterbrechen. Bewusste Abweichung vom Lesemodus (Entscheidung SF-2): Text nach `-->` auf der Schlusszeile eines HTML-Blocks Typ 2 gilt als unsichtbar. Das erzeugt nie eine falsche Aufgabe und kann höchstens einen TODO-Vorschlag auslassen.
- **P7, Code-Blöcke:**
  - Fenced Code nach CommonMark: Einrückung bis 3, Info-String eines Backtick-Fence ohne Backtick, Schließer mindestens so lang wie der Öffner, im selben Container. Ein ungeschlossener Fence endet am Ende des Containers bzw. Dokuments.
  - Indented Code: Er kann keinen Absatz unterbrechen. Seine Einrückung zählt relativ zum Inhalt des umgebenden Listenpunkts.
  - Beide Code-Blöcke sind unsichtbar.
- **P8, Blockgrenzen:** Es gilt CommonMark, darunter:
  - Lazy-Continuation-Zeilen
  - Ein Aufzählungspunkt kann einen Absatz unterbrechen, ein geordneter nur mit Startzahl 1, ein leerer Listenpunkt gar nicht.
  - Setext-Unterstreichungen
  - Thematische Umbrüche
  - Blockquote-Tiefe
- **P9, Link-Referenzdefinitionen (Entscheidung SF-5):**
  - Link-Referenzdefinitionen nach CommonMark §4.7 (`[ref]: url "Titel"`, auch mit mehrzeiligem Titel) sind unsichtbare Leaf-Blöcke.
  - Eine Link-Referenzdefinition kann keinen Absatz unterbrechen. Sie steht am Anfang eines Absatzes; mehrere Definitionen können direkt aufeinander folgen.
  - Eine ungültige Definition bleibt sichtbarer Absatztext.

## Zweiphasige Verarbeitung und `%%`-Kopplung

Der Scanner arbeitet in linearer Zeit zur Eingabelänge und trennt die Analyse in zwei Phasen:

1. **Blockphase:** Bestimmt offene Container (`document`, `blockquote`, `list`, `list_item`) und Leaf-Blöcke (`paragraph`, `atx_heading`, `setext_heading`, `fenced_code`, `indented_code`, `html_block` Typ 1–7, `link_reference_definition`, `thematic_break`). Blockgrenzen werden ausschließlich in dieser Phase entschieden. Opake bzw. unsichtbare Blöcke (`fenced_code`, `indented_code`, `html_block` Typ 1–7, `link_reference_definition`) und reine Strukturelemente ohne Text (`thematic_break`, Setext-Unterstreichungszeile) erzeugen keine sichtbare Ausgabe.
2. **Inlinephase:** Läuft je abgeschlossenem sichtbarem Leaf-Block (`paragraph`, `atx_heading`, `setext_heading`) von links nach rechts über den Blocktext nach P1 bis P5.
   - Backslash-Escapes nach CommonMark §2.4 maskieren außerhalb von Code-Spans und Kommentaren genau ein nachfolgendes ASCII-Satzzeichen (etwa `` \` ``, `\<!--`, `\%%`, `\<code>`, `\<pre>`). Bei `` \``code` `` maskiert der Backslash nur das erste Backtick; das zweite eröffnet einen 1-Backtick-Code-Span. Innerhalb von Code-Spans wirken Backslashes nicht als Escape.
   - Backtick-Code-Spans (P2) sowie geschlossene Inline-`<code>…</code>`- und `<pre>…</pre>`-Bereiche (P5) behandeln ihren Inhalt literal; Zeilenumbrüche darin werden mit einem einzelnen Leerzeichen zusammengefügt.
   - Geschlossene Inline-`<!-- … -->`-Kommentare (P3) und innerhalb desselben Leaf-Blocks geschlossene `%% … %%`-Kommentare (P4) werden aus dem Text entfernt.

### Kopplungsmechanismus `exciseObsidianComment` (P4)

Blockphase und Inlinephase sind ausschließlich über `exciseObsidianComment` gekoppelt:

- Trifft die Blockphase außerhalb eines opaken Blocks und außerhalb eines offenen Absatzes (Einrückung 0–3 relativ zum Container) auf unescaped `%%`, schneidet `exciseObsidianComment` den Text bis zum nächsten `%%` (oder bis zum Dokumentende) ohne Block-Erkennung heraus und setzt die Blockphase mit dem Rest nach dem schließenden `%%` im unveränderten Container-Kontext fort.
- Trifft die Inlinephase eines sichtbaren Leaf-Blocks auf ein unescaped `%%`, das nicht von einem weiter links beginnenden geschlossenen Code-Span, Inline-`<code>`/`<pre>` oder Inline-`<!-- … -->` gedeckt ist und bis zum Blockende nicht schließt, schneidet `exciseObsidianComment` vom öffnenden `%%` über beliebige Zeilen und Blockgrenzen hinweg bis zum nächsten `%%` (oder bis zum Dokumentende) heraus. Der Text links davon ist zu diesem Zeitpunkt endgültig entschieden (P4, Entscheidung SF-7). Der Rest nach dem schließenden `%%` setzt den Leaf-Block fort und wird wie der Anfang eines Leaf-Blocks gescannt: Kein Öffner von links ist offen, und Zeichen beiderseits des Schnitts bilden kein Token. Danach läuft die Blockphase im Kontext dieses Leaf-Blocks weiter.
  Ein `%%` am Anfang einer Zeile eines offenen Absatzes ist nie gedeckt (P4, Entscheidung SF-8).
- Eine Zeile innerhalb eines offenen Absatzes, die ausschließlich `%% … %%` enthält (etwa `Absatz\n%% Kommentar %%\n2. [ ] Punkt`), gilt als herausgeschnitten und setzt den Absatz fort; sie wirkt nicht wie eine Leerzeile (Entscheidung SF-4).
- In opaken Blöcken (`fenced_code`, `indented_code`, `html_block` Typ 1–7) wird `exciseObsidianComment` nie aufgerufen.

## Schnittstelle und Ausgabeformat

`visibleSourceLines(markdown, { omitInlineCode = false } = {})` ist ein Generator und liefert für jede sichtbare Quellzeile einen String:

- Die Ausgabe enthält nur Zeichen aus der Quelle; es werden keine Marker oder Präfixe ergänzt (Entscheidung SF-6).
- An einem Kommentarschnitt stehen die Quellzeichen links und rechts unmittelbar aneinander, ohne eingefügtes Zeichen (Entscheidungen SF-6 und SF-7). Bei einem zeilen- oder blockübergreifenden Kommentar steht der Rest in der Ausgabezeile, in der der Kommentar begann (`a %%\nx\n%% b` ergibt `a  b`). Die Ausgabe wird nicht erneut nach Öffnern durchsucht. Entstehen dabei Zeichenfolgen wie `<code>` oder `TODO`, ist das gewollt.

- beginnend am ersten Nicht-Leerzeichen und ohne abschließenden Leerraum,
- mit entfernten unsichtbaren Kommentaren und ohne unsichtbare Blöcke,
- mit erhaltenen Blockquote-Markern (`>`) und Listenmarkern am Zeilenanfang,
- mehrzeilige Code-Spans und mehrzeilige Inline-`<code>…</code>`/`<pre>…</pre>`-Bereiche mit einem einzelnen Leerzeichen zusammengefügt in der Zeile ihres Beginns; die von dem Span überdeckten Folgezeilen entfallen,
- mit `omitInlineCode: true` statt jedes geschlossenen Code-Spans und jedes geschlossenen Inline-`<code>…</code>`/`<pre>…</pre>`-Bereichs ein einzelnes Leerzeichen,
- Zeilen, die nach dem Entfernen unsichtbarer Teile leer sind oder nur aus Leerraum bzw. Blockquote-Markern bestehen, entfallen.

`visibleSourceEntries(markdown, { omitInlineCode = false } = {})` liefert dieselben sichtbaren Zeilen als Objekte `{ text, blockType, listItemStart, quoteDepth, listMarkerCount }`. `listMarkerCount` zählt die echten in der Blockphase erkannten Listenmarker am Zeilenanfang, damit Aufrufer sie ohne Änderung von `entry.text` von literalen Zeileninhalten (etwa `2. [ ]` nach einer entfernten Link-Referenzdefinition) unterscheiden können. `visibleSourceLines()` gibt ausschließlich `entry.text` zurück.

## Aufrufer

Die vier Aufrufer im Code sind:

- `lib/obsidian-control-room.js` (`sourcePassage`): liest `visibleSourceEntries(body, { withPassageText: true })` für Überschrift und Zitat. Für das Zitat zählt die erste sichtbare Zeile mit `blockType === "paragraph"`, in der `hasPassageText` außerhalb von HTML-Tags mindestens einen Buchstaben oder eine Ziffer findet. Automatische URI- und E-Mail-Links sowie Tags in Backticks oder mit maskierter öffnender Winkelklammer zählen als sichtbarer Text.
- `lib/obsidian-control-room.js` (`sourceTasks`): liest `visibleSourceEntries(markdown, { withContinuation: true })`. Steht das offene Kästchen allein, liefert nur die nächste sichtbare Zeile desselben Absatzes (`continuesParagraph === true`) den Aufgabentext. GFM-Checkboxen (`[ ]`) werden nur auf Zeilen mit `listItemStart === true` erkannt, also auf dem ersten Absatz eines echten Listenpunkts. Das wird durch P7, P8 und GFM-Aufgabenlisten erzwungen: Eine eingerückte Absatz-Fortsetzungszeile wie `End\n    - [ ] code` (P7) oder ein nicht unterbrechender geordneter Marker wie `Text\n2. [ ] Punkt` (P8) oder eine Setext-Überschrift `- [ ] Titel\n  ===` (korrigiert nach Entscheidung SF-1; ohne Einrückung ist `===` unter einem Listenpunkt eine Lazy-Continuation-Zeile) rendern im Lesemodus nicht als Checkbox, obwohl die Zeile sichtbarer Text ist. `TODO`-Zeilen bleiben als Konvention auf allen sichtbaren Zeilen erkennbar.
- `lib/obsidian-control-room.js` (`validatePayloadApproval`): prüft `evidenceQuote` gegen `visibleSourceLines(body)`.
- `lib/obsidian/link-hygiene.js` (`findUnresolvedGeneratedLinks`): liest `visibleSourceLines(record.body, { omitInlineCode: true })`.
