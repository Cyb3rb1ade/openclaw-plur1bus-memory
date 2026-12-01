# Verkettung von Erinnerungen

`supersession-scan` läuft stündlich als interner Wartungsjob je Agent. Der erste Lauf setzt die Wassermarke auf den Startzeitpunkt. Erinnerungen aus dem Bestand kommen als Vorgänger infrage. Neue Zeilen werden in Erfassungsreihenfolge mit fünf Minuten Abstand zum Scan verarbeitet, damit der Capture seine Zeilen fertig schreiben kann. Bei einem Rückstand setzt der Job am zuletzt abgeschlossenen Datensatz fort. Nachträglich mit einem Zeitstempel vor der Wassermarke importierte Erinnerungen werden übersprungen.

Der Job nimmt aktive, unbefristete oder noch nicht abgelaufene DM- und Gruppen-Erinnerungen mit `sourceMessageRole` `user` oder `assistant`. Er verlangt einen passenden Agenten, einen erkennbaren Chat im gespeicherten `sessionKey` und auf beiden Seiten dieselbe kanonische ACL-Bindung. Themen und Threads zählen zum selben Gruppenchat. Von derselben `chunkGroupId` zählt für B das erste geeignete Teilstück, für A das jeweils ähnlichste in der Vorauswahl. `standard`, `core` und `working` stehen für normale oder durch Gedächtnisdynamik umgestufte Erinnerungen. Träume, Sondertypen, Cron-/interne Herkunft und Zeilen ohne Chatrolle bleiben außen vor.

Je Lauf liefert LanceDB bis zu 100 neue Zeilen (B). Für jede geeignete Zeile sucht LanceDB mit Bs Vektor und der üblichen L2-Metrik bis zu 20 ältere Kandidaten vor. Die Abfrage filtert nach Aktivstatus, Erfassungszeit, Herkunft, Chatrolle und Sitzungsschlüssel einschließlich Thread- und Themenvarianten. Erst dann prüft JavaScript den genauen Chat, Lebenszyklus und die ACL. Bis zu fünf passende Kandidaten mit Kosinus-Ähnlichkeit im Intervall [0,60; 0,97) kommen zur Paarprüfung. Damit gelangen höchstens 2.100 Zeilen in den Haupt-Thread und es fallen höchstens 2.000 Kosinusvergleiche in JavaScript an. Bei fehlender oder fehlschlagender Vektorsuche wird die Tabelle für diesen Lauf übersprungen und gezählt.

Die Modellwahl folgt der Hintergrund-Konfliktauflösung und verwendet den Zweck `supersession-judgment`. Pro Paar gehen höchstens 2.400 Zeichen je Text an die bestehende interne LLM-Route. Der Job speichert ausschließlich Klasse, Sicherheit, Modell, Urteilszeit, IDs und Texthashes. Die Modellbegründung wird verworfen. Ein globaler Zähler je Speicherwurzel und UTC-Tag reserviert jeden Aufruf vor dem Versand. Ab dem dritten Versuch bricht der Lauf bei Überschreiten der Fehlerquote ab. Eine SQLite-Datei je Agent unter `_supersession/agent-<id>.sqlite` (0600) hält die append-only Urteile und die Wassermarke. Die Agententabelle wird schreibgeschützt geöffnet.

## Konfiguration

| `recall.supersession` | Standard | Wirkung |
| --- | --- | --- |
| `mode` | `off` | `off` überspringt Scan und Recall-Zusatz. `shadow` aktiviert Modellurteile und zählt mögliche Änderungen im Recall. `on` gibt die Änderungen im Recall aus. |
| `minConfidence` | 0,9 | Untergrenze für sichtbare ERSETZT-Kanten. |
| `maxInserted` | 2 | Höchstens so viele zusätzliche Zeilen je Abruf. |
| `timeoutMs` | 150 | Frist des Nachschlags in Millisekunden, höchstens das verbleibende Recall-Budget. |
| `maxCallsPerRun` | 20 | Harte Aufrufgrenze je Lauf. |
| `maxCallsPerDay` | 100 | Harte Aufrufgrenze je UTC-Tag über alle Agenten derselben Speicherwurzel. |
| `maxErrorRate` | 0,5 | Fehlerquote, oberhalb derer der Lauf nach mindestens drei Versuchen abbricht. |
| `callTimeoutMs` | 20.000 | Frist pro Modellaufruf in Millisekunden. |
| `jobTimeoutMs` | 240.000 | Zeitbudget je Scan in Millisekunden. |

Im Prompt steht am älteren Datensatz `supersession="überholt durch Stand vom TT.MM.JJJJ"`, sofern der neuere Stand im selben Block erscheint. Ein bereits gerenderter Treffer, etwa aus Semantic Lens oder der Wiederaufnahme eines Gesprächs, zählt mit. `memory_recall` und `memory_search` zeigen den Hinweis, sofern der neuere Stand im Ergebnis steht. Das Datum entspricht der Erfassung in UTC. Recall folgt gültigen ERSETZT-Verknüpfungen bis zum neuesten erreichbaren Stand. Jeder Schritt braucht aktuelle Texthashes, die Request-ACL sowie die Lebenszyklus- und Herkunftsprüfung. Ohne Herkunftsgewichtung gilt nur der nachgewiesene gleiche Chat. Das normale Recall-Ergebnis dient als Fallback bei Fristüberschreitung und wenn der Zusatz bestehende Prompt-Einträge aus dem Block drängen würde.

Ein eingefügter Stand übernimmt die Darstellungsform des älteren Treffers. Steht dort Volltext, gilt auch für die Einfügung `recall.fullTextMaxChars`. Andernfalls verwendet die Einfügung die normale Kurzfassung. Die semantische Kompression der Basistreffer wird für den Zusatz nicht neu berechnet.

## Operator-Dashboard und `/state`

Unter **Feature Controls → Recall** stehen der Regler **Supersession timeout (ms)** und die Auswahl **Supersession mode**. Der Regler reicht von 10 bis 2.000 ms in Schritten von 1 ms. Bereits konfigurierte Fristen von 1 bis 9 ms gelten bis zu einer Änderung weiter. Beim Speichern gelten dieselben Rechte und dieselbe `pending`-Anzeige wie bei den übrigen Recall-Reglern. Das Plugin liest die Werte beim Laden. OpenClaws regulärer Plugin-Reload übernimmt sie, sobald er abgeschlossen ist. Bleibt die Änderung ausstehend, greift sie beim nächsten Gateway-Neustart.

Unter den Feature-Karten zeigt **Supersession since gateway start** je Agent und insgesamt die Zahl der Nachschläge, die mittlere und längste Dauer, Timeouts mit Anteil sowie die Zahl der ausgegebenen und geplanten Kennzeichnungen und Einfügungen. Der Gesamtdurchschnitt und der Timeout-Anteil beziehen sich auf alle Nachschläge. `shadow` zählt geplante Änderungen, `on` auch die ausgegebenen. Bei `off` steht ein Hinweis auf der Recall-Karte. Ein Neustart des Gateway-Prozesses setzt alle Recall-Zähler zurück.

`/state` zeigt dieselben Recall-Kennzahlen für den aufrufenden Agenten. Dazu kommen geprüfte und fehlerhafte Paarversuche, wegen fehlender Vektorsuche übersprungene Tabellenläufe, Klassenverteilung und Scan-Zeit.

## Stichprobe im Shadow-Betrieb

Setze zuerst `recall.supersession.mode` auf `shadow`. Ab dann nutzt der Scan die konfigurierte LLM-Route für Paarurteile. Sobald Urteile vorliegen, prüfe eine Stichprobe mit dem Bericht. Schalte erst nach der Prüfung auf `on`.

```bash
node scripts/supersession-report.mjs --base <baseDbPath> --agent <id> --count 20
```

Für einen benannten aktiven Speicher kommt `--namespace <name>` hinzu. `countsByDay` zählt alle Urteile je Klasse und UTC-Tag. `staleLinks` zählt unter den jeweils jüngsten ERSETZT-Urteilen pro Paar alle Verknüpfungen mit abweichenden Texthashes oder fehlenden Erinnerungen. `sample` enthält eine Zufallsstichprobe aus diesen jüngsten ERSETZT-Urteilen. Bei übereinstimmenden Texthashes erscheinen je Seite bis zu 160 Zeichen auf stdout. Der Bericht ist für Betreiber mit direktem Lesezugriff auf den Speicher gedacht. Prüfe vor `on` besonders Statusmeldungen, ausdrückliche Korrekturen und ähnliche Aussagen über verschiedene Vorgänge. Vergleiche Trefferzahlen, Fehlerquote und Recall-Zeit in `/state` und prüfe Direktchats und Gruppen mit unterschiedlicher Sichtbarkeit.

## Nächste Stufe

Aus belastbaren ERSETZT-Urteilen kann später ein Vorschlag für die Morgen-Review entstehen. Ein Vorschlag zum Schließen von `validUntil` braucht einen belegten fachlichen Zeitpunkt und die Bestätigung durch den Betreiber. `status` und `supersededBy` gehören zur Versionierung von Textänderungen. `createdAt` erfasst den Speicherzeitpunkt. Ein Gespräch kann einen Wechsel rückblickend oder im Voraus erwähnen. Aus `createdAt` lässt sich deshalb kein Ende der realen Gültigkeit ableiten.
