# Verkettung von Erinnerungen

`supersession-scan` läuft stündlich als interner Wartungsjob je gebundenem Agenten, auch bei gemeinsamem Workspace. Der erste Lauf setzt die Wassermarke auf den Startzeitpunkt. Erinnerungen aus dem Bestand kommen als Vorgänger infrage. Neue Zeilen werden in Erfassungsreihenfolge mit fünf Minuten Abstand zum Scan verarbeitet, damit der Capture seine Zeilen fertig schreiben kann. Bei einem Rückstand setzt der Job am zuletzt abgeschlossenen Datensatz fort. Nachträglich mit einem Zeitstempel vor der Wassermarke importierte Erinnerungen werden übersprungen.

Der Job nimmt aktive, unbefristete oder noch nicht abgelaufene DM- und Gruppen-Erinnerungen mit `sourceMessageRole` `user` oder `assistant`. Er verlangt einen passenden Agenten, einen erkennbaren Chat im gespeicherten `sessionKey` und auf beiden Seiten dieselbe kanonische ACL-Bindung. Themen und Threads zählen zum selben Gruppenchat. Von derselben `chunkGroupId` zählt für B das erste geeignete Teilstück, für A das jeweils ähnlichste in der Vorauswahl. `standard`, `core` und `working` stehen für normale oder durch Gedächtnisdynamik umgestufte Erinnerungen. Träume, Sondertypen, Cron-/interne Herkunft und Zeilen ohne Chatrolle bleiben außen vor.

Je Lauf liefert LanceDB bis zu 100 neue Zeilen (B). Für jede geeignete Zeile sucht LanceDB mit Bs Vektor und der üblichen L2-Metrik bis zu 20 ältere Kandidaten vor. Die Abfrage filtert nach Aktivstatus, Erfassungszeit, Herkunft, Chatrolle und Sitzungsschlüssel einschließlich Thread- und Themenvarianten. Erst dann prüft JavaScript den genauen Chat, Lebenszyklus und die ACL. Bis zu fünf passende Kandidaten mit Kosinus-Ähnlichkeit im Intervall [0,60; 0,97) kommen zur Paarprüfung. Damit gelangen höchstens 2.100 Zeilen in den Haupt-Thread und es fallen höchstens 2.000 Kosinusvergleiche in JavaScript an. Bei fehlender oder fehlschlagender Vektorsuche wird die Tabelle für diesen Lauf übersprungen und gezählt.

Die Modellwahl folgt der Hintergrund-Konfliktauflösung und verwendet den Zweck `supersession-judgment`. Pro Paar gehen höchstens 2.400 Zeichen je Text an die bestehende interne LLM-Route. Der Job speichert ausschließlich Klasse, Sicherheit, Modell, Urteilszeit, IDs und Texthashes. Die Modellbegründung wird verworfen. Ein globaler Zähler je Speicherwurzel und UTC-Tag reserviert jeden Aufruf vor dem Versand. Ab dem dritten Versuch bricht der Lauf bei Überschreiten der Fehlerquote ab. Eine SQLite-Datei je Agent unter `_supersession/agent-<id>.sqlite` (0600) hält die append-only Urteile und die Wassermarke. Die Agententabelle wird schreibgeschützt geöffnet.

Für das Urteil stehen 320 Ausgabetokens zur Verfügung. Der Prompt verlangt JSON mit `relation`, `confidence` und `reason` in dieser Reihenfolge und höchstens 15 Wörter für die Begründung. Die Prüfung begrenzt die gesamte Antwort auf 2.000 Zeichen. Ein gültiges Urteil enthält `relation` und `confidence` je einmal und darf zusätzlich einmal `reason` enthalten. Die Begründung darf darin auch lang oder mehrzeilig sein.

Bei einem JSON-Syntaxfehler entfernt der Scan gegebenenfalls einen umschließenden Markdown-Codezaun und prüft den Ausschnitt zwischen der ersten öffnenden und der letzten schließenden geschweiften Klammer als strenges JSON. So kann er ein einzelnes vollständiges Urteil aus einem Codeblock oder aus Begleittext übernehmen.

Bleibt der Ausschnitt syntaktisch ungültig, kann der Scan die beiden Urteilsfelder übernehmen. Der Text muss nach dem Entfernen des Codezauns und von Leerraum mit `{` beginnen. `relation` und `confidence` müssen als vollständige JSON-Felder am Anfang stehen, jeweils genau einmal und vor `reason`, falls dieses Feld vorkommt. Die Klasse muss exakt einer der fünf vorgegebenen Schreibweisen entsprechen. Die Sicherheit muss eine JSON-Zahl zwischen 0 und 1 einschließlich sein. Ein Abbruch nach der vollständigen Zahl ist zulässig. Hinweise auf weitere Objekte oder Urteilsfelder machen die Antwort mehrdeutig. Der Scan verwirft in diesem Fall das Urteil.

## Konfiguration

| `recall.supersession` | Standard | Wirkung |
| --- | --- | --- |
| `mode` | `off` | `off` überspringt Scan und Recall-Zusatz. `shadow` aktiviert Modellurteile und zählt mögliche Änderungen im Recall. `on` gibt die Änderungen im Recall aus. |
| `minConfidence` | 0,9 | Untergrenze für sichtbare ERSETZT-Kanten. |
| `includeExplicitStores` | `false` | Bezieht im Direktchat mit `memory_store` gespeicherte Einträge ein. Ein abgeschlossener Bestandsnachtrag wird dadurch nicht erneut geöffnet. |
| `maxInserted` | 2 | Höchstens so viele zusätzliche Zeilen je Abruf. |
| `timeoutMs` | 150 | Frist des Nachschlags in Millisekunden, höchstens das verbleibende Recall-Budget. |
| `maxCallsPerRun` | 20 | Harte Aufrufgrenze je Lauf. |
| `maxCallsPerDay` | 100 | Harte Aufrufgrenze je UTC-Tag über alle Agenten derselben Speicherwurzel. |
| `maxErrorRate` | 0,5 | Fehlerquote, oberhalb derer der Lauf nach mindestens drei Versuchen abbricht. |
| `callTimeoutMs` | 20.000 | Frist pro Modellaufruf in Millisekunden. |
| `jobTimeoutMs` | 240.000 | Gemeinsames Zeitbudget für laufenden Scan und Nachtrag in Millisekunden. |

Im Prompt steht am älteren Datensatz `supersession="überholt durch Stand vom TT.MM.JJJJ"`, sofern der neuere Stand im selben Block erscheint. Fasst ein Datensatz mehrere Teile einer Nachricht zusammen und ist nur ein Teil ersetzt, steht dort `teilweise überholt: „…“ durch Stand vom TT.MM.JJJJ` mit dem Anfang dieses Teils. Haben alle Teile verschiedene neuere Stände, steht `überholt: „…“ durch Stand vom …; „…“ durch Stand vom …`. Bei Widersprüchen heißt es entsprechend `teilweise im Widerspruch: „…“ zu Stand vom TT.MM.JJJJ`. Reicht der Platz nicht, kürzt PLUR1BUS nur Datensätze, die ganz ersetzt sind. Ein bereits gerenderter Treffer, etwa aus Semantic Lens oder der Wiederaufnahme eines Gesprächs, zählt mit. `memory_recall`, `memory_search` und `memory_expand` zeigen den Hinweis, sofern der neuere Stand im Ergebnis steht. `memory_expand` prüft dafür die Zeilen seiner Ausgabe und führt keine weiteren LanceDB-Nachschläge aus. Das Datum entspricht der Erfassung in UTC. Recall folgt gültigen ERSETZT-Verknüpfungen bis zum neuesten erreichbaren Stand. Jeder Schritt braucht aktuelle Texthashes, die Request-ACL sowie die Lebenszyklus- und Herkunftsprüfung. Ohne Herkunftsgewichtung gilt nur der nachgewiesene gleiche Chat. Das normale Recall-Ergebnis dient als Fallback bei Fristüberschreitung und wenn der Zusatz bestehende Prompt-Einträge aus dem Block drängen würde.

Ein eingefügter Stand übernimmt die Darstellungsform des älteren Treffers. Steht dort Volltext, gilt auch für die Einfügung `recall.fullTextMaxChars`. Andernfalls verwendet die Einfügung die normale Kurzfassung. Die semantische Kompression der Basistreffer wird für den Zusatz nicht neu berechnet.

Ein Recall liest je Speicher höchstens 40 verknüpfte Erinnerungen, Ersetzungen zuerst. Für `memory_expand` gilt diese Grenze nicht, es liest nichts nach. Eine Erinnerung mit mehr als 16 Ersetzungen, Widersprüchen oder Ergänzungen bleibt ohne diesen Hinweis. Bei früheren Ständen werden die 16 zuletzt beurteilten gelesen. Die übrigen Hinweise bleiben erhalten.

## Operator-Dashboard und `/state`

Unter **Feature Controls → Recall** stehen der Regler **Supersession timeout (ms)** und die Auswahl **Supersession mode**. Der Regler reicht von 10 bis 2.000 ms in Schritten von 1 ms. Bereits konfigurierte Fristen von 1 bis 9 ms gelten bis zu einer Änderung weiter. Beim Speichern gelten dieselben Rechte und dieselbe `pending`-Anzeige wie bei den übrigen Recall-Reglern. Das Plugin liest die Werte beim Laden. OpenClaws regulärer Plugin-Reload übernimmt sie, sobald er abgeschlossen ist. Bleibt die Änderung ausstehend, greift sie beim nächsten Gateway-Neustart.

Unter den Feature-Karten zeigt **Supersession since gateway start** je Agent und insgesamt die Zahl der Nachschläge, die mittlere und längste Dauer, Timeouts mit Anteil sowie die Zahl der ausgegebenen und geplanten Kennzeichnungen und Einfügungen. Der Gesamtdurchschnitt und der Timeout-Anteil beziehen sich auf alle Nachschläge. `shadow` zählt geplante Änderungen, `on` auch die ausgegebenen. Bei `off` steht ein Hinweis auf der Recall-Karte. Ein Neustart des Gateway-Prozesses setzt alle Recall-Zähler zurück.

`/state` zeigt dieselben Recall-Kennzahlen für den aufrufenden Agenten. Dazu kommen geprüfte und fehlerhafte Paarversuche, wegen fehlender Vektorsuche übersprungene Tabellenläufe, Klassenverteilung und Scan-Zeit. Scan-Log, `/state` und Dashboard zählen Fehlversuche je Ursache und getrennt für laufenden Scan und Nachtrag. `timeout` steht für die Einzelfrist des Modellaufrufs, `provider` für einen Anbieterfehler und `invalid` für ein ungültiges Urteil. `/state` und Dashboard lesen diese Zähler aus dem Sidecar.

Im Log des einzelnen Laufs zählt `salvaged.extracted` die aus einem Codeblock oder Begleittext übernommenen Objekte mit Begründung. `salvaged.reason` zählt Urteile, bei denen nur die beiden Felder vor der Begründung übernommen wurden oder die Begründung in einem gültigen JSON-Objekt fehlt. Beide zählen als Erfolg, auch im Nachtrag. `invalidReasons` zählt ungültige Antworten je Fehlercode.

| Code | Bedeutung |
| --- | --- |
| `empty`, `too_long` | Leere Antwort oder mehr als 2.000 Zeichen. |
| `shape` | Falsche Objektform oder Schlüsselmenge. |
| `relation`, `confidence`, `reason` | Ungültiger Feldwert. |
| `duplicate_key` | Mehrfach vorkommender Urteilsschlüssel. |
| `not_json_no_object` | Kein Objektanfang. |
| `not_json_incomplete_fields` | Mindestens eines der beiden Urteilsfelder fehlt vor der Begründung, etwa nach einem Abbruch vor dem Schlüssel `confidence`. |
| `not_json_malformed_fields` | Kein lesbares Urteil im Ausschnitt und kein gültiger Anfang für die Rettung. Dazu zählt eine unvollständige Zahl. |
| `not_json_multiple_objects` | Weitere geschweifte Klammern lassen bei kaputtem JSON kein einzelnes Objekt erkennen. |

Die Detailzähler enthalten keine Antworttexte und stehen nur im Laufergebnis und im Scan-Log. Sidecar und Urteilsbericht verwenden ihr bisheriges Format. 7.21.17 kann die unter 7.21.18 geschriebenen Sidecars lesen.

## Stichprobe im Shadow-Betrieb

Setze zuerst `recall.supersession.mode` auf `shadow`. Ab dann nutzt der Scan die konfigurierte LLM-Route für Paarurteile. Sobald Urteile vorliegen, prüfe eine Stichprobe mit dem Bericht. Schalte erst nach der Prüfung auf `on`.

```bash
node scripts/supersession-report.mjs --base <baseDbPath> --agent <id> --count 20
```

Für einen benannten aktiven Speicher kommt `--namespace <name>` hinzu. `countsByDay` zählt alle Urteile je Klasse und UTC-Tag. `staleLinks` zählt unter den jeweils jüngsten ERSETZT-Urteilen pro Paar alle Verknüpfungen mit abweichenden Texthashes oder fehlenden Erinnerungen. `sample` enthält eine Zufallsstichprobe aus diesen jüngsten ERSETZT-Urteilen. Bei übereinstimmenden Texthashes erscheinen je Seite bis zu 160 Zeichen auf stdout. Der Bericht ist für Betreiber mit direktem Lesezugriff auf den Speicher gedacht. Prüfe vor `on` besonders Statusmeldungen, ausdrückliche Korrekturen und ähnliche Aussagen über verschiedene Vorgänge. Vergleiche Trefferzahlen, Fehlerquote und Recall-Zeit in `/state` und prüfe Direktchats und Gruppen mit unterschiedlicher Sichtbarkeit.

Der Bericht und die Trockenläufe für Bestandsverkettung und Sitzungsschlüssel warten beim Lesen des Sidecars bis zu fünf Sekunden auf eine SQLite-Sperre.

## Bestands-Nachtrag

Der Scan braucht auf beiden Seiten einen belegten Sitzungsschlüssel. Alte Chat-Erinnerungen ohne `sessionKey` werden erst nach dem [Sitzungsschlüssel-Nachtrag](session-key-backfill.md) erreichbar.

Der stündliche Job prüft nach dem laufenden Scan auf Wunsch auch den Bestand. `recall.supersession.backfill.enabled` ist ab Werk aus. Der laufende Scan bekommt zuerst seine bisherigen 20 Aufrufe je Lauf, 100 je UTC-Tag und die volle Jobfrist. Der Nachtrag nutzt mit der Voreinstellung höchstens 30 Sekunden der danach verbleibenden Jobzeit. Er hat einen eigenen Tageszähler und höchstens drei Aufrufe je Lauf. `maxMsPerRun` begrenzt das Fenster auf höchstens die halbe Jobfrist und in jedem Lauf auf die tatsächlich verbleibende Zeit. Die Schemaobergrenze von 150.000 ms entspricht der Hälfte der maximalen Jobfrist von 300.000 ms. So bleibt der Nachtrag ein begrenzter Teil des gemeinsamen Budgets. Bei ausgelastetem Job kann der Nachtrag stehen bleiben. Ein einmaliger Betreiber-Lauf mit Modell müsste ebenfalls durch die interne Gateway-Route gehen und dieselben Grenzen einhalten. Er hätte einen zweiten Einstieg für dieselbe Arbeit. Das Betreiber-Skript bleibt deshalb beim lesenden Trockenlauf.

Die Startmarke je Agent und aktivem Namespace ist nach der ersten Initialisierung fest. Für bestehende Sidecars aus 7.21.15 gilt die beim ersten 7.21.16-Scan gespeicherte Vorwärtsmarke, weil der ursprüngliche Startzeitpunkt dort fehlt. Damit kann ein Teil der bereits vorwärts gescannten Zeilen in den Nachtrag fallen. Der Nachtrag prüft den Bestand ab dem ersten Lauf rückwärts nach `(createdAt, id)`. Die Altersgrenze, falls gesetzt, wird beim Start des Nachtrags fixiert und bleibt auch beim Zurücksetzen der Marke erhalten. Der Job zählt beim Vorrücken der Marke, wie viele Zeilen er bisher geprüft und davon als geeignet eingestuft hat. Vor der Paarprüfung gelten der aktuelle Lebenszyklus, der nachgewiesene Chat und die kanonischen ACL-Bindungen. Der [Sitzungsschlüssel-Nachtrag](session-key-backfill.md) setzt nach einem Schreibvorgang die Rückwärtsmarken und den Abschlussstatus des Agenten in allen Namespaces zurück. Dadurch gelangen zuvor übersprungene Zeilen erneut in die Prüfung. Gespeicherte Urteile werden anhand von IDs und Texthashes wiederverwendet.

Die vorhandene L2-Suche liefert höchstens 20 ältere Kandidaten aus demselben Chat. Bei Einheitsvektoren ist der Kosinus `1 − d²/2`, wobei LanceDB bei L2 bereits `d²` liefert. Der lokale Transformers-Embedder fordert Normalisierung an. Der OpenAI-kompatible Embedder prüft die Dimension der gelieferten Vektoren und normiert sie im Plugin nicht. Deshalb berechnet die Paarprüfung den Kosinus direkt aus beiden Vektoren samt ihren Normen. Das Band `[0,75; 0,95)` schließt den gemessenen Median von 0,83 ein. Die Untergrenze spart Aufrufe für schwächere Treffer, die Obergrenze für Beinahe-Duplikate. Die Messung belegt den Median, die beiden Grenzen sind Startwerte für den Trockenlauf. Je Zeile kommen höchstens zwei Paare in die Prüfung. Die L2-Vorauswahl bleibt begrenzt und kann bei verschiedenen Vektornormen oder vielen Beinahe-Duplikaten passende Paare außerhalb der Vorauswahl lassen.

Pro Lauf bearbeitet der Nachtrag bis zu 40 Bestandszeilen. Die Auswertung einer bereits gestarteten nativen LanceDB-Abfrage kann erst bei ihrer Rückkehr fortfahren. Modellaufrufe laufen nacheinander unter derselben Einzelfrist und Fehlerquote wie im laufenden Scan. Beide Scans starten einen Aufruf nur, wenn mindestens fünf Sekunden und mindestens das gleitende Mittel der bisherigen Aufrufdauern dieses Laufs in ihre verbleibende Frist passen. Reicht die Zeit nicht, endet der Lauf mit `time_budget`. Bei einem Abbruch durch die Job- oder Fensterfrist bleibt das Paar offen. Die Wiederholung bleibt verfügbar. Der Job gibt die Aufrufreservierung für den ursprünglichen UTC-Tag atomar zurück. Wenn SQLite die Rückgabe verweigert, etwa bei einer konkurrierenden Schreibsperre, bleibt die Reservierung gezählt und es erscheint eine Warnung. Der Nachtrag merkt fehlgeschlagene Paare im Sidecar vor und versucht sie in einem späteren Lauf einmal erneut, sofern beide Zeilen noch zum Paar passen. Erstversuch und Wiederholung zählen zum selben Nachtragsbudget. Scheitert auch die Wiederholung, zählt das Paar als endgültig gescheitert. Urteile landen sofort im Sidecar. Die rückwärts laufende Marke rückt nach der Bearbeitung jeder Zeile vor. Der Nachtrag ist fertig, sobald die Marke den Bestand durchlaufen hat und keine Wiederholungen offen sind.

Das UTC-Tagesbudget wird auf die Agenten mit offenem Nachtrag verteilt. Bei ungerader Teilung gehen die Restaufrufe nach Agenten-ID reihum, mit täglich versetztem Start. Hat ein Agent den Nachtrag abgeschlossen oder fehlt ihm ein geeigneter Bestand, stehen seine ungenutzten Aufrufe den übrigen Agenten zur Verfügung. Für jeden anderen offenen Agenten bleiben höchstens so viele Aufrufe reserviert, wie er an den noch folgenden UTC-Stundengrenzen mit `maxCallsPerRun` nutzen kann. Im letzten Stundenfenster kann der laufende Agent die Restaufrufe bis zu seiner Laufgrenze nutzen. Bereits verbrauchte Aufrufe zählen bis zum Tageswechsel.

| `recall.supersession.backfill` | Standard | Wirkung |
| --- | --- | --- |
| `enabled` | `false` | Nachtrag mit `mode: shadow` oder `mode: on` aktivieren. Ausschalten pausiert den Fortschritt. |
| `maxCallsPerDay` | 24 | Versuche je UTC-Tag über alle Agenten derselben Speicherwurzel, Bereich 1–1.000. |
| `maxCallsPerRun` | 3 | Versuche je Agent und Lauf, Bereich 1–100. Die Zeitgrenze gilt zusätzlich. |
| `maxMsPerRun` | 30.000 | Millisekunden für den Nachtrag, Bereich 1–150.000. Es gelten zusätzlich die halbe Jobfrist und die tatsächlich verbleibende Jobzeit als Grenzen. |
| `minSimilarity` | 0,75 | Inklusive Kosinus-Untergrenze. |
| `maxSimilarity` | 0,95 | Exklusive Kosinus-Obergrenze. Beide Werte liegen zwischen 0,01 und 1. Bei verkehrter Reihenfolge gelten die Vorgaben. |
| `maxPairsPerRow` | 2 | Höchstens so viele der ähnlichsten Paare je Zeile, Bereich 1–20. |
| `maxAgeDays` | 0 | Höchstalter von B ab Beginn des Nachtrags, Bereich 0–36.500 Tage. 0 umfasst den gesamten Bestand. Die Untergrenze bleibt nach Beginn für diesen Nachtrag fest. |

### Trockenlauf und Stichprobe

```bash
node scripts/supersession-backfill.mjs --dry-run --all \
  --base "$PLUR1BUS_STORE_DIR" --config "$PLUR1BUS_CONFIG_JSON"
```

`--agent main` beschränkt den Lauf auf diesen Agenten. `--base` ist der effektive Plugin-Pfad `baseDbPath`. Die Konfigurationsdatei enthält den Plugin-Block oder eine vollständige OpenClaw-Konfiguration als JSON. Daraus kommen der aktive Namespace, Workspace-Aliasse und die Grenzen des Nachtrags. Ein flacher Store mit Vorgabewerten kommt ohne `--config` aus. Hat der Store Embedding-Generationen, lesen beide Skripte die aktive. `supersession-report` nimmt sie aus der `openclaw.json` dieser Umgebung, `supersession-backfill` aus `--config`, sonst ebenso. Fehlt die Wassermarke, nimmt der Trockenlauf seine Startzeit an und weist das mit `assumedAnchor` aus.

Das Skript öffnet vorhandene Tabellen und Sidecars zum Lesen. Es ruft kein Modell auf. `historicalRows` zählt alle Zeilen im Zeitfenster. `remainingBackfillRows` zählt die noch zu durchlaufenden aktiven Chat-Zeilen mit gültiger ID und Chat-Nachrichtenrolle, auch wenn der Sitzungsschlüssel fehlt. Maßgeblich ist die gespeicherte Marke. Bei abgeschlossener Zeilenprüfung steht hier 0. Die Ausgabe enthält außerdem die nach Lebenszyklus und Herkunft geeigneten Zeilen sowie die Paare im Band. Die Histogrammschlüssel geben die inklusive Untergrenze der 0,05 breiten Intervalle an.

`estimatedCalls` zählt die noch ausstehenden Paare nach Chunk-Gruppierung, Paargrenze und Abzug gespeicherter Urteile. Offene Wiederholungen gehen in die Schätzung ein. `estimatedDaysByCalls` teilt die Aufrufe durch den kleineren Wert aus Tagesbudget und 24 Laufbudgets. `estimatedDaysByRows` teilt die verbleibenden Zeilen durch 960 (40 Zeilen pro Lauf bei 24 Läufen am Tag). Beide Werte werden auf ganze Tage aufgerundet. `estimatedDays` ist der größere der beiden Werte. Geteiltes Tagesbudget, Fehler und belegte Jobzeit können die Laufzeit verlängern.

Wenn SQLite den Lesezugriff wegen einer Sperre verweigert, meldet der Trockenlauf `sidecar_busy`. Andere Lesefehler ergeben `read_failed`. Bei einem SQLite-Fehler enthält `cause` den Fehlercode, etwa `sqlite_errcode=5`.

Der Job schreibt Urteile, Fortschritt und Aufrufzähler ausschließlich ins Sidecar. Vor dem Upgrade mit bestehendem Sidecar im Wartungsfenster einen Snapshot anlegen. Der erste schreibende Lauf ergänzt dort die Herkunft der Urteile und die Fortschrittstabellen. `/state` und das Dashboard zeigen bisher geprüfte und darunter geeignete Zeilen, die Marke, den Abschlussstatus, die heutigen Aufrufe sowie offene und endgültig gescheiterte Paare. Bei `mode: on` kann ein ausreichend sicheres Urteil sofort im Recall erscheinen. Mit `mode: shadow` lässt sich dieselbe Stichprobe vor der Ausgabe im Recall prüfen. Ausschalten hält weitere Prüfungen an. Gespeicherte Urteile bleiben für Recall und Bericht erhalten.

```bash
node scripts/supersession-report.mjs --base "$PLUR1BUS_STORE_DIR" \
  --agent main --source backfill --count 20
```

`--source scan` wählt den laufenden Scan und schließt die bisherigen Urteile ein. Mit `--counts-source` und `--sample-source` lassen sich beide Filter einzeln setzen. Die Stichprobe bezieht sich jeweils auf die aktuellsten Urteile pro Paar.

Für einen Rückweg auf 7.21.15 den Schlüssel `recall.supersession.backfill` aus der Konfiguration entfernen. Auch diese Version kann gespeicherte Nachtragsurteile im Recall verwenden. Mit `recall.supersession.mode: shadow` lässt sich ihre Ausgabe stoppen.

## Nächste Stufe

Aus belastbaren ERSETZT-Urteilen kann später ein Vorschlag für die Morgen-Review entstehen. Ein Vorschlag zum Schließen von `validUntil` braucht einen belegten fachlichen Zeitpunkt und die Bestätigung durch den Betreiber. `status` und `supersededBy` gehören zur Versionierung von Textänderungen. `createdAt` erfasst den Speicherzeitpunkt. Ein Gespräch kann einen Wechsel rückblickend oder im Voraus erwähnen. Aus `createdAt` lässt sich deshalb kein Ende der realen Gültigkeit ableiten.
