# LOCOMO-Fehleranalyse, 23.11.2026

## Datenbasis

- **Antworten:** 16 Ergebnisdateien von heute, insgesamt 431 Fragen der Kat. 1–4.
  - `locomo-a2-k12` und `locomo-a2b-k12` mit prod/prod2, je 3 Wiederholungen (Kat. 1+2)
  - `locomo-a2-k34` mit prod/prod2, je 2 Wiederholungen (Kat. 3+4)
  - Antwortmodell deepseek-flash, Jury deepseek-v4-pro
- **Recall:** einmal nachgefahren mit `fa-recall.mjs`, Bench-Schlüssel, Pipeline wie `run.mjs`.
  - Ergebnis in `results/fa-recall.json`.
  - Bei 427 von 431 Fragen ist die Menge der Top 15 gleich `recalledIds` der Messläufe; die übrigen 4 sind Cohere-Rauschen.
- **Fehlertabelle:** `analyze-failures.mjs` erzeugt `results/fa-table.json`.
- **Einordnung:** 4 Sonnet-Subagents haben je Frage einen Fehlertyp vergeben, Ergebnis in `results/fa-classified.json`. Eine Stichprobe von 20 habe ich selbst geprüft. Bei 18 stimme ich zu; die 2 Abweichungen gehen auf den Zeitfilter zurück, den das Schema nicht kannte.

Als **schwer** gilt eine Frage, die in weniger als der Hälfte der Läufe richtig ist. Das sind 111 Fragen. 20 davon stehen in `excluded.json` (Gold-Fehler, Jahresverschiebung). Es bleiben 91. Sie kosten zusammen **20,0 pp**; alle Fehler zusammen kosten 27,8 pp.

## Wo die Belege verloren gehen (91 schwere Fragen)

| Stufe | Fragen |
|---|---:|
| alle Belege im Prompt, Antwort trotzdem falsch | 44 |
| mindestens ein Beleg nicht unter den 40 Vektor-Kandidaten | 37 |
| Beleg im Pool, vom Reranker hinter Platz 15 geschoben (Rang 16–35) | 10 |
| Beleg fehlt im Speicher | 0 |

Speicher und Capture verlieren nichts. Die Verluste verteilen sich etwa zur Hälfte auf die Suche und zur Hälfte auf die Antwort.

## Fehlermuster, nach verlorenen Punkten

| Muster | Fragen | pp | davon Suchverlust |
|---|---:|---:|---|
| Sammelfrage, Liste unvollständig | 23 | 5,0 | 14 Vektor, 3 Reranker |
| Zeit: Datum oder Dauer muss gerechnet werden | 17 | 3,8 | 5 Vektor, 2 Reranker |
| Schlussfolgerung (meist Kat. 3) | 11 | 2,6 | 4 Vektor |
| Jury zu streng oder Gold fragwürdig | 11 | 2,3 | – |
| Verwechslung (Person oder Ereignis) | 7 | 1,6 | 3 Vektor, 2 Reranker |
| Zählen („How many“) | 5 | 1,0 | 1+1 |
| Info nur in der Bildbeschreibung | 4 | 0,9 | 2 Vektor |
| Beleg im Prompt ignoriert | 4 | 0,8 | – |
| Zeitfilter-Fehler im Recall | 3 | 0,7 | 3 (Filter) |
| Koreferenz („you“, anderer Sprecher) | 2 | 0,5 | – |
| sonstiges | 4 | 0,9 | |

### 1. Sammelfragen: je mehr Belege, desto mehr Verlust

Das stärkste Muster in den Daten. Gezählt ist über alle 431 Fragen:

| Belege je Frage | Fragen | Beleg verloren (Vektor) | alle Belege im Prompt | Trefferquote |
|---|---:|---:|---:|---:|
| 1 | 313 | 5 % | 93 % | 79 % |
| 2 | 65 | 15 % | 62 % | 60 % |
| 3 | 29 | 22 % | 31 % | 50 % |
| 4+ | 22 | 35 % | 18 % | 42 % |

**Technische Ursache:** Die Frage ist ein einziger Vektor. Bei „What kind of indoor activities has Andrew pursued with his girlfriend?“ müsste dieser Vektor vier verschiedene Turns treffen: Brettspiele, Tierheim, Weinprobe und Blumen. Jeder dieser Turns passt nur zu einem Teil der Frage und handelt meist überwiegend von etwas anderem. Ein Beispiel ist „That hummingbird was awesome! … I found a new open space to hike“. Ihre Kosinus-Ähnlichkeit liegt im Median nur 0,046 unter Platz 40, der Rang im Median bei 91. Die 40 Plätze füllen sich mit Turns, die Person und Thema teilen („Andrew“, „girlfriend“, „dogs“), aber nicht die gesuchte Einzelheit.

**Beispiele:**
- conv-44#2: 2 von 4 Belegen im Prompt, Antwort „board games“, 0/12 richtig
- conv-50#29 „Dave's hobbies other than fixing cars“: alle 4 Belege auf Rang 91–284
- conv-47#51 „Which new games did John start“: 4 Belege, Rang 43–162

Der Effekt ist kein reiner Kategorieeffekt. Innerhalb von Kat. 1 steigt der Verlust je Beleg ebenso: 15 % bei 2 Belegen, 22 % bei 3, 34 % bei 4 und mehr. Alle Belege im Prompt haben dann 62 %, 35 % und 20 % der Fragen.

**Schon gemessen und ohne Wirkung bei Sammelfragen:** Hybridsuche, zweiter Suchschritt und Graph. Auch die Faktenschicht vom Nachmittag gehört dazu (`lv-facts-summary.json`, ein LLM zerlegt jeden Turn in Einzelfakten). Bei gleicher Breite (15) haben mit ihr weiterhin 35 von 82 Fragen alle Belege. Im Antwortlauf lag sie bei Kat. 1 mit 23 gegen 25 von 41 sogar knapp darunter.

**Hebel:** Mehr Breite nur für Sammelfragen. Laut `lv-hybrid-summary.json` bringt reiner Vektor mit 100/45 bei Kat. 1 alle Belege für 58 statt 35 von 82 Fragen. Ob das Antwortmodell 45 Records verwertet, ist offen. Das zeigt die Sonnet-Messung, die als Nächstes ansteht. 

### 2. Zeitfragen: das Modell rechnet nicht, sondern sagt „I don't know“

Bei 10 der 17 Fragen ist der Beleg im Prompt. Die Antwort steht dort aber nicht direkt, sie muss ausgerechnet werden:
- „Been playing it for a month now“, gesagt im April → „March 2026“ (conv-47#15)
- „left my IT job after 3 years“ → „2023“ (conv-47#39)
- Dauer zwischen zwei Erinnerungen: Schach angefangen am 22.07., Turnier gewonnen am 05.11. → „nearly four months“ (conv-47#64); ebenso Mustang und Samantha
- „the weekend before March 26“ (conv-50#2)

63 % der falschen Antworten in dieser Gruppe sind „I don't know“. Die Zeitregel aus 7.20.7 verankert relative Wörter am Datum der Erinnerung. Für Dauern und abgeleitete Daten hilft sie nicht. Die Fragen „Which city was Calvin at on October 3?“ (Beleg: „Yesterday I met … in Boston“, gesagt am 04.10.) und „When did James meet Samantha?“ scheitern schon in der Suche, weil das Datum im Belegtext nicht vorkommt.

**Hier hat die Faktenschicht geholfen** (`lv-facts-summary.json`, gemessen auf `db-capture-jev` vor 7.20.7). Sie schreibt relative Zeitangaben als Datum in die Fakten. Bei Kat. 2 stieg dadurch der Anteil „alle Belege im Prompt“ von 69 auf 78 von 90. Im Antwortlauf gewann sie +5/−2 (n = 35, mit Rerank) und +9/−0 (n = 55, ohne Rerank). Ein Teil der Läufe war vom Cohere-Ausfall (402) betroffen. Einen Teil des Effekts holt seit 7.20.7 schon die Zeitregel. Ob die Faktenschicht darüber hinaus noch etwas bringt, ist nicht gemessen.

### 3. Schlussfolgerung: Abbruch statt Folgerung

Bei 97 % der falschen Antworten in dieser Gruppe steht „I don't know“, wenn alle Belege da sind. Beispiele: „Did John and James study together?“ (Foto „from elementary school“), „the game with different colored cards“ → UNO.

Wahrscheinlich trägt der Antwortprompt des Messstands dazu bei. Er sagt „If the memories do not contain the information needed, reply exactly: I don't know.“ (`run.mjs:435`). Das ist für Kat. 5 gewollt und bremst hier. In Produktion antwortet der Agent mit seinem eigenen Prompt. Der Erinnerungsblock selbst (`mode="historical-evidence-only"`, „verify before acting“) kann aber ebenfalls zur Zurückhaltung drängen. Wie viel davon in Produktion übrig bleibt, ist **nicht gegengeprüft**.

### 4. Jury und Gold: nicht mit PLUR1BUS zu beheben

11 Fragen (2,3 pp) kommen zu den 10 schon ausgeschlossenen hinzu. Die Einordnung markiert weitere 16 Fragen als Gold-verdächtig:

conv-44#23, #24, #33, #104; conv-47#0, #11, #92, #93; conv-50#1, #7, #13, #59, #80, #110, #124, #136

Diese Fragen sind Kandidaten für `excluded.json`, müssen aber erst von Hand geprüft werden.

### 5. Belege vom anderen Sprecher

Stammt ein Beleg nicht von der gefragten Person, sondern vom Gesprächspartner, geht er in 10 von 19 Fällen (53 %) in der Vektorsuche verloren. Bei Belegen der gefragten Person sind es 63 von 544 (12 %). Auf Fragenebene, damit mehrere Belege einer Frage nicht mehrfach zählen: 8 von 17 Fragen gegen 43 von 374 (p ≈ 5·10⁻⁴). Ein Beispiel ist conv-50#80 „How does Calvin plan to jumpstart his inspiration?“. Der Beleg ist Daves Ratschlag „Maybe try … explore other things“. Gespeichert ist er als „Dave: …“ und dreht sich im Vektor um Dave. Die Fallzahl ist klein, das Muster aber deutlich.

### 6. Zeitfilter im Recall: ein echter Fehler

`parseTemporal` (`lib/temporal-parser.js`) erkennt Zeitangaben in der Frage. `lib/recall-pipeline.js:1885` filtert die Kandidaten dann hart nach `createdAt`, also danach, wann etwas gesagt wurde. Gemeint ist aber, wann es passiert ist. Bei 69 der 431 Fragen springt der Filter an. Dabei zeigen sich Parser-Fehler:
- „last week of October 2026“ ergibt den 11.–18. November, nämlich die letzte Woche vor dem Abfragezeitpunkt (conv-50#67).
- „after the tour with Frank Ocean“ ergibt ein 48-Stunden-Fenster um eine einzige Anker-Erinnerung (`temporalRangeFromAnchor`). Der Beleg auf Vektor-Rang 2 fliegt raus (conv-50#86).
- „in April 2026“ filtert auf Erinnerungen, die im April gespeichert wurden. Das Festival wird aber erst später erwähnt; der Beleg auf Vektor-Rang 1 fliegt raus (conv-50#72).
- „Cyberpunk 2077“ ergibt das Jahr 2077, „Sunday“ den heutigen Tag. Beides geht nur gut, weil der Filter alles behält, wenn er sonst alles entfernen würde.

**Gemessen** an den 69 Fragen: Ohne den Filter (`validAt` gesetzt, `fa-recall.mjs --no-temporal`) liegen 71 statt 68 von 82 Belegen im Prompt. Kein Beleg geht verloren, 3 Fragen gewinnen. Für LOCOMO sind das höchstens 0,7 pp. In Produktion trifft es Anfragen mit einer ausdrücklichen Zeitangabe (Monat, Jahr, „last week“) oder einer Ankerformel wie „nach X“, wenn das Ereignis zu einem anderen Zeitpunkt erzählt wurde, als es stattfand. Einfache „Wann war …“-Fragen lösen den Filter nicht aus.

**Fix:** Den Filter nicht mehr hart anwenden, sondern als Boost für passende `createdAt`. Den Parser für „last week of <Monat>“ korrigieren. Die Anker-Variante nur noch als Boost nutzen.

### Nicht bestätigt

Diese Merkmale sind bei schweren und leichten Fragen gleich häufig:
- **Kurze Antwort-Turns ohne Kontext** („Not at all, all you need is a gamepad …“): 14 % gegen 15 % Vektor-Verlust, kurze Antwort-Turns 10 %. Die Beispiele sind Einzelfälle, kein Muster.
- **Bildbeschreibungen:** 13 % gegen 15 %.
- **Turnlänge:** 12–22 %, ohne klaren Trend.
- **Fragemuster per Regex** („What kind of“, „How many“, „When“): kein Unterschied innerhalb einer Kategorie, alle p > 0,06.

## Vorbehalte

- Die Antworten stammen von deepseek-flash. Die Muster 2 und 3 können mit Opus oder Sonnet deutlich kleiner sein.
- Die Daten umfassen nur 3 LOCOMO-Gespräche. Die Einordnung wurde von Subagents gemacht und per Stichprobe geprüft (18/20).
- Die pp-Werte gelten je Muster für die Hauptursache und lassen sich nicht einfach addieren, wenn mehrere Fixes zusammenkommen.

## Dateien

Result files stay in the local bench workspace (not published).
