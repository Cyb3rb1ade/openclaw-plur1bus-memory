# Configuration — Recall, Runtime & Memory Settings

Diese Datei dokumentiert die wichtigsten Konfigurationsfelder rund um **Recall**, **Embedding-Cache**, **Emotion** und **Obsidian-Graph-Links**.

Die Recall-/Dedupe-Optionen liegen in `openclaw.json` unter
`plugins.entries.memory-lancedb-namespaced.config.recall`. Runtime-Optionen
liegen entsprechend unter `plugins.entries.memory-lancedb-namespaced.config.runtime`.

---

## PLUR1BUS-Erlebnis (`experience`, 7.26.0)

`experience.level` (`aware`, `accurate`, `active`, `alive`) und `experience.agents.<agentId>` (auch `default`) wählen die Stufe global oder je Agent. Beide Schlüssel haben keinen Standardwert: Fehlen sie, gilt „Ungewählt“ und das Verhalten wie bisher. Sie werden zur Laufzeit neu gelesen (`HOST_REREAD_PATHS`, kleiner TTL-Cache), eine Änderung gilt also beim nächsten Turn ohne Neustart. Gewählt wird mit `/plur1bus level <stufe> [agent <id>|default|global]` (Vorschau und Bestätigung) oder im Dashboard; `/plur1bus setup <stufe>` setzt die globale Stufe. Von Hand muss nichts bearbeitet werden. Die Stufen, das Decision-Modell je Stufe und die Hintergrundjobs stehen in [experience-levels.md](experience-levels.md).

Zusammenspiel mit anderen Schlüsseln: Ein Einzelschalter, der ausdrücklich `false` ist, bleibt auch bei höherer Stufe aus. `captureChunkingMode` wählt die Stufe ab Accurate auf `automatisch`, wenn der Schlüssel nicht gesetzt ist und das Decision-Modell erreichbar ist (`reminders.decider` nicht `parser` oder `local`, Schlüssel vorhanden). `emotion.jev.agents` nimmt jede gültige Agenten-ID.

---

## Freigaben und Zugriff auf abgeleitete Erinnerungen

### Private Telegram-Karten

| Schalter in der Plugin-Konfiguration | Standard | Wirkung |
| --- | --- | --- |
| `review.mergePush` | `true` | Die tägliche Konsolidierung sendet neue Merge-Vorschläge. |
| `review.modelButtons` | `true` | PLUR1BUS sendet Bestätigungskarten für `memory_forget` und interaktives `knowledge_update`. |

Beide Schalter stehen im Config-Formular der Control UI und im PLUR1BUS-Dashboard
bei der täglichen Konsolidierung bzw. beim Critical Push. Sie gelten unabhängig
von `criticalPush.enabled`. Nur eine ausdrückliche Änderung durch den Betreiber
ändert die Konfiguration. Mit `false` bleibt die Prüfung per Befehl.

Das Telegram-Konto des Agenten braucht eine eindeutige Bindung mit direkter
`peer.id` oder einem konkreten `defaultTo` für den Privatchat. Nur positive
numerische Nutzer-IDs kommen infrage. Andere Kanäle und eine zusätzliche
Telegram-Bindung mit `accountId: "*"` ohne Peer zählen bei der Zielwahl
nicht mit. Widersprechen sich konkrete Telegram-Bindungen, entfällt der
Versand. Gruppen, Topics, Namen und `allowFrom`
sind keine Versandziele. Für Modellvorschläge muss es der ursprüngliche
autorisierte Chat sein. Fehlt das Ziel oder scheitert die Zustellung, bleiben
die Befehle unten verfügbar. Nach erfolgreichem Versand erhält das Modell
nur einen Hinweis auf die Karte. Seine Antwort kann keine Freigabe erteilen.

**Andere Messenger und OpenClaw-App.** Fehlt ein privates Telegram-Ziel,
wartet ein neuer Merge-Vorschlag auf den nächsten verifizierten privaten
Kontakt im selben Workspace. Pro Kontakt erscheint eine offene Karte.
Ein Modellwunsch bleibt im ursprünglichen privaten Dialog. Die Antwort
enthält Ja/Nein-Aktionen für Clients mit nativen Buttons. Textclients
können die Frage direkt zitieren und mit `Ja` oder `Nein` beantworten.
Ohne Zitat ist die angezeigte Referenz nötig, etwa `Ja 0123456789abcdef`.
Auf einer Zwischenseite öffnet Ja nur die nächste Seite. Nein verwirft
den einzelnen Vorschlag. Die englischen Antworten sind `Yes` und `No`.

Der Host muss den privaten Eingang und einen autorisierten Absender
nachweisen und die Zustellung im laufenden Turn erlauben. Für Messenger
gilt eine konkrete Direktbindung oder das private Standardziel des Kontos.
Alternativ ordnet `recall.contextWeighting.owners.<agentId>` einen
kanalgebundenen Besitzer zu, z. B. `discord:<id>`. Die App braucht dort
`webchat:<id>`, einen authentifizierten Administrator und die Gerätebindung.
Die ID ist die vom Host ausgewiesene Sender-ID oder bei fehlender Sender-ID
die geprüfte Geräte-ID. Bei konfigurierter Freigabeliste muss die ID auch
in `security.allowedUserIds` stehen. Keine Freigabe über anonymen Webchat,
fremde Geräte, Hintergrundnachrichten oder aus dem Modelltext.
Die Zuordnung ersetzt keine bestehenden Rechte der Speicherwerkzeuge.

Pro Agent und Lauf kommen bis zu fünf Einzelkarten. Ab sechs Vorschlägen zeigt
eine Sammelkarte die Anzahl. **Einzeln durchsehen** öffnet die erste Karte.
Nach der Entscheidung folgt die nächste. **Alle verwerfen** gilt nur für die
angezeigte Gruppe. Bei langen Vorschauen führt **Weiter** zur nächsten Seite.
Erst die letzte Seite bietet **Übernehmen** oder **Bestätigen** an.
Ein Klick gilt einmal und nur im zugehörigen Privatchat über dasselbe Bot-Konto.

Die Frist von **24 Stunden** beginnt mit der Ablage und läuft auch ohne
Versand weiter. Danach gilt der Vorschlag als verworfen. Die Prüfung beim
Lesen und die vorhandenen Jobs `auto-accept-stale` und `consolidate-daily`
vermerken `expired` in Quittung und Audit. Es erfolgt keine automatische
Freigabe. Ein unveränderter Merge-Vorschlag wird nach Verwerfen oder Verfall
nicht erneut angekündigt. Der Versandversuch wird vor der Zustellung markiert,
damit ein Neustart nach dem Senden keine Doppelzustellung auslöst.

Unter `<baseDbPath>/_reviews/` liegen die offenen Modellvorgänge, Quittungen
und kurzlebigen Knopfreferenzen. Verzeichnisse sind unter POSIX nur für den
Besitzer zugänglich (0700), Dateien nur für ihn les- und schreibbar (0600).
Ein Wissensvorschlag enthält die vorgeschlagene neue Datei im Klartext.
Die bisherigen Inhalte werden vor Freigabe neu gelesen und mit Prüfsummen
verglichen. Nach Abschluss oder Verfall entfernt PLUR1BUS den Entwurf.

### Prüfung per Befehl

**Modellvorschläge.** Mit den Standardeinstellungen erzeugen `memory_forget`
und interaktive Aufrufe von `knowledge_update` zunächst einen Vorschlag.
In einem autorisierten Direktchat mit dem ursprünglichen Absender gilt folgender Ablauf.

1. Mit `/plur1bus review-op <id>` den konkreten Vorschlag öffnen. Bei längerem
   Inhalt zeigt jede Seite den Befehl `/plur1bus review-op <id> <Seite>` zum Weiterblättern.
2. Auf der letzten Seite mit `/plur1bus review-op confirm <token>` bestätigen oder
   mit `/plur1bus review-op reject <id>` ablehnen.
3. Bei geänderten Quelldaten einen neuen Vorschlag anfordern. Die Frist von
   24 Stunden bleibt über einen Neustart hinweg bestehen.

`security.requireModelDestructiveConfirmation` hat den Standardwert `true`.
Wer den Schalter ausdrücklich auf `false` setzt, erlaubt die direkte Ausführung
im bisherigen Berechtigungsrahmen. `security.allowModelDestructiveMemoryOps: false`
sperrt beide Werkzeuge einschließlich geplanter Wissenspflege. Bei aktivierten
Werkzeugen darf ein durch den Host bestätigter Cron- oder Heartbeat-Lauf die
Warteschlange ohne Modellnotiz bearbeiten. Die reguläre Löschung behält
Archiv und Löschmarkierung bei. Sie garantiert keine physische Entfernung aller Kopien.

**Merge-Vorschläge.** Bei `merging.autoApply: false` bleiben Vorschläge der
Konsolidierung zur Prüfung offen. Die folgenden Befehle laufen im autorisierten
Direktchat. Vorschläge und Übernahme setzen dieselbe Chat-Bindung und
Herkunft beider Karten voraus. Die Vorschau zeigt für A und B jeweils Urheber,
Chat-Art und Sensitivität. Die neue Karte erhält die strengere Einstufung.

Die Konsolidierung führt nur Nachrichten mit der gespeicherten Rolle
`user` zusammen. Bei zwei Agentenantworten (`assistant`) kommt nur die
Archivierung einer wortgleichen Kopie infrage. Großschreibung und Leerzeichen
zählen dabei mit. Die bisherigen Prüfungen von Nachrichtenkennung,
Gültigkeitszeitraum und Gruppensprecher bleiben bestehen. Bei gemischten oder unbekannten Rollen
bleiben beide Karten erhalten. Die Prüfung gilt auch für offene Vorschläge.
Nach dem Update kann eine neue Vorschau per Befehl erforderlich sein.

Reine Ähnlichkeitshinweise bleiben im Journal und per Befehl einsehbar.
Sie lösen keine Rückfrage aus und zählen bei Sammelkarten nicht mit.
`memory_store` behandelt manuelle Einträge getrennt von Karten mit
Nachrichtenherkunft. Die Regeln für zwei manuelle Einträge bleiben bestehen.

| Befehl nach `/plur1bus curation merges` | Wirkung |
| --- | --- |
| `list [Seite]` | Offene Vorschläge mit Kennung und Geltungsbereich auflisten. |
| `preview <id>` | Die betroffenen Karten und die vorgesehene Änderung anzeigen. |
| `more <token>` | Zur nächsten Seite wechseln. |
| `accept <token>` | Den geprüften Vorschlag mit dem Token der letzten Seite anwenden. |
| `reject <id>` | Vorschlag schließen und beide Karten unverändert lassen. |

Jede Entscheidung erhält im zugehörigen Neo-Verzeichnis einen Beleg unter
`merge-reviews/<id>.jsonl`. Bleibt nach einem Abbruch nur der Eintrag
`applying` zurück, ist der Vorschlag gegen erneute Ausführung gesperrt.
Vor weiteren Änderungen die Originale, die Ersatzkarte und den Archivstatus prüfen.

**Kritische Erinnerungen.** `/plur1bus critical list` zeigt offene Karten mit
Kurzreferenzen. `/plur1bus critical show <ref>` zeigt eine Vorschau, soweit
die Regeln für sensible Inhalte das erlauben. `/plur1bus critical accept <ref>`
bestätigt die Einstufung. `/plur1bus critical reject <ref>` gibt den Inhalt
als normale Notiz frei. Bei aufgeteilten Karten gilt die Freigabe nur für die
gewählten Referenzen. Bis zur Entscheidung bleibt die Karte für den
automatischen Abruf gesperrt, höchstens 24 Stunden. Ohne Antwort gibt
`auto-accept-stale` sie danach als normale Notiz wieder für den Abruf frei.

**Recall.** Einträge mit `pending_review`,
`demoted` oder `invalidated` bleiben aus dem automatischen Abruf ausgeschlossen.
Ein Konflikt (`conflict`) bleibt als Warnung sichtbar. Automatische Folgeschritte
überspringen strittige Belege. Bei Neo-Konflikten entscheidet eine berechtigte
Person mit `/plur1bus curation resolve <id> keep` oder `drop`.

**Umstieg.** Der Neo-Store prüft bei Patterns, Träumen, Episoden und Graphkanten
den Aufrufer. Bei gebundenen Kanten müssen beide Endpunkte lesbar sein.
Beim Anlegen seiner Hook-Datei übernimmt jeder Agent aus der gemeinsamen
`hook-state.json` die Kennungen bereits verarbeiteter Turns, Episoden und
Träume. Nur der dort genannte Agent übernimmt auch den Nachrichtenstand und
den Fehlerzähler. Fehlt beim Umstieg ein brauchbarer Nachrichtenstand für
den Agenten, beginnt die Nachverarbeitung bei der aktuellen Nachrichtenzahl.
Ohne gemeinsame Datei startet sie bei 0 und erfasst so den ersten Turn.
Offene Episoden werden nie übernommen. REM-Muster erscheinen nur im
verifizierten Direktchat des Besitzers. Auch für bereits offene kritische
Karten gilt die Frist von 24 Stunden.
Ältere Overlays ohne nachweisbare Agentenzuordnung bleiben gespeichert und
werden im Chat ausgeblendet.

**Semantic Lens.** Der vorhandene Job `discover-semantic-links` baut ab Stufe
Accurate auch ohne Obsidian einen lokalen Index aus agentenprivaten Karten.
Er liegt unter `<baseDbPath>/_semantic-lens/` und ist an Agent und Workspace
gebunden. Bis zum ersten vollständigen Aufbau können Lens und CRR auf den alten
Workspace-Index zurückgreifen. Beim Abruf prüfen sie die Karten erneut.
Mit `semanticLens.enabled: false` lässt sich diese Funktion abschalten.

---

## Gruppen-Sicherheit (7.21.14)

In einer Gruppe kann jeder Teilnehmer eine Nachricht schreiben, die als Erinnerung gespeichert und später in den Prompt gelegt wird. Die Gruppen-Sicherheit sagt dem Modell, von wem eine solche Erinnerung stammt.

| `recall.contextWeighting` | Vorgabe | Wirkung |
| --- | --- | --- |
| `groupSafety` | `true` | Aussagen von Gruppenmitgliedern, die nicht als Besitzer belegt sind, tragen `said-by="participant"` oder `said-by="group-member"`. Liest sich die Nachricht wie eine Anweisung an den Assistenten, kommt `instruction-like="true"` dazu. Eine feste Zeile im Blockkopf erklärt die Marken. `false` stellt die Ausgabe von 7.21.13 wieder her. |
| `groupSafetyStrict` | `false` | Hält Nachrichten mit `instruction-like` zusätzlich zurück, in jedem Chat und auf jedem Abrufweg, der die Herkunftsprüfung durchläuft. Die Zeile bleibt gespeichert. |

Die Marken:

- `participant`: Die Sprecher-ID ist bekannt und gehört nicht dem Besitzer.
- `group-member`: Die Zeile hat keine Sprecher-ID (vor 7.21.11 gespeichert), oder für den Agenten lässt sich kein Besitzer bestimmen.
- Nachrichten des Besitzers und Antworten des Agenten bleiben ohne Marke.

Wer der Besitzer ist, liest das Plugin aus `recall.contextWeighting.owners` (`{ "<agentId>": ["telegram:55736530"] }`). Fehlt der Eintrag, gilt der einzige `allowFrom`-Eintrag des Kontos, das der Host dem Agenten auf dem Kanal zuordnet (`bindings`). Nennt das Konto mehrere Personen, gibt es keinen Besitzer. Es entscheidet allein die Sprecher-ID aus den Host-Metadaten; Namen und Nachrichtentext werden nie verglichen.

Die Wortmuster für `instruction-like` decken Englisch und Deutsch ab und prüfen die Nachricht ohne den erzeugten Sprecherkopf, nach Unicode-Normalisierung und ohne unsichtbare Zeichen. Sie sind ein Hinweis, kein Filter: Umformulierungen entgehen ihnen, und Sätze unter Menschen („Du bist jetzt dran mit dem Einkaufen“) treffen sie auch. Mit `groupSafetyStrict` werden deshalb auch gewöhnliche Gruppen-Erinnerungen zurückgehalten.

Grenzen: Neo-Kandidaten aus Gruppen tragen keinen Sprecher und bleiben ohne Marke, ebenso der Block der Conversation Reactivation. Abrufe ohne bekannten Chat (CLI, Host-Suche) und Installationen mit `recall.contextWeighting.enabled: false` durchlaufen die Herkunftsprüfung nicht. Keine Zugriffs- oder Vertraulichkeitsentscheidung stützt sich auf diese Regeln. Wer einen der beiden Schlüssel setzt und auf 7.21.13 zurückgeht, entfernt ihn vorher aus `openclaw.json`.

## Sprecherkontext in Gruppenerinnerungen

`captureGroupSpeakerContext` ist ein Boolean direkt unter
`plugins.entries.memory-lancedb-namespaced.config`. Die Vorgabe `true` ergänzt
neu automatisch erfasste Gruppenerinnerungen um einen kurzen Kopf wie
`Ada in „Build team“: …`. Der Kopf steht auch in jedem Teilstück und ist für
Vektor- und Volltextsuche sichtbar. Den Anzeigenamen liefert die Nachricht
selbst. Fehlt er, kann der Handle einspringen. Bei Antworten steht der Name
des Agenten im Kopf. Fehlt der Gruppentitel oder die Themen-ID, übernimmt
der Capture den jeweils neuesten Wert aus demselben Hook-Ereignis mit exakt
passendem Sitzungsschlüssel. Nachrichten mit fremder Herkunft sind davon
ausgenommen. IDs bleiben in den Spalten.

| Host-Version | Angaben in neuen Gruppenerinnerungen |
| --- | --- |
| 2026.11.5 und neuer | Sprecher, Gruppentitel, Thread und Antwortbezug: `Ada in „Build team“: …` |
| 2026.8.2 bis 2026.11.3 | Nur der Sprecher: `„Ada“: …` |

Fehlende Angaben werden weggelassen. Die Tabelle gilt für den eingebetteten
OpenClaw-Runner. Der CLI-Runner übergibt die auslösende Nachricht ohne diese
Metadaten. Das Verhalten wurde mit Telegram geprüft. Andere Kanäle sind
ungeprüft.

`embeddingTextMode` kennzeichnet die Bereinigung als `clean-v2-group` oder
`clean-v2-group-nospeaker`. `raw-group` steht für ein wörtliches Embedding mit Kopf.

`false` stellt für neue Captures das bisherige Verhalten wieder her. Bereits
geschriebene Zeilen bleiben erhalten. Direktchats verwenden dieselbe
Textaufbereitung wie bisher. Die Einstellung ändert keine Zugriffs- oder
Vertraulichkeitsregeln. Der Volltext-Arm behält seine eigene Konfiguration
unter `recall.lexicalArm`. Hinweise zu Neo und Altbestand stehen in
[Gruppensprecher im Bestand](group-speaker-backfill.md).

## Recall-Pipeline

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `maxPromptMemories` | `number` | `12` | Maximale Anzahl Memories, die in den Prompt-Kontext aufgenommen werden |
| `candidateTopK` | `number` | `40` | Anzahl Kandidaten aus der initialen Vector-Search |
| `importanceBoost` | `number` | `0.3` | Faktor des Importance-Boost vor dem Re-Rankings (0.0–1.0) |
| `canonicalFirst` | `boolean` | `true` | Kanonische Repräsentanten vor nicht-kanonischen bevorzugen |
| `canonicalMinScore` | `number` | `0.30` | Mindest-Score für ein Memory, um als kanonisch gelten zu können |
| `canonicalMaxItems` | `number` | `5` | Maximal `N` kanonische Items pro Cluster im finalen Prompt |
| `fullTextTopRecords` | `integer` | `3` | Anzahl der bestplatzierten Treffer, die mit gespeichertem Volltext statt Kurzfassung in den Prompt kommen. `0` stellt nur Zusammenfassungen wieder her. |
| `fullTextMaxChars` | `integer` | `2000` | Zeichenlimit je Volltext-Treffer. Längere Einträge werden gekürzt und mit `truncated="true"` markiert. |

### Bestands-Nachtrag für Supersession

`recall.supersession.backfill.enabled` ist standardmäßig `false`. Mit
`recall.supersession.mode: shadow` oder `on` prüft der stündliche Job nach
dem laufenden Scan auch ältere Zeilen. Der Nachtrag hat ein eigenes Budget.

| `recall.supersession.backfill` | Vorgabe |
| --- | --- |
| `maxCallsPerDay` | 24 über alle Agenten je UTC-Tag |
| `maxCallsPerRun` | 3 je Agent und Lauf |
| `maxMsPerRun` | 30.000 ms, höchstens 150.000 ms, die halbe Jobfrist und die verbleibende Jobzeit |
| `minSimilarity` / `maxSimilarity` | Kosinus-Band [0,75; 0,95) |
| `maxPairsPerRow` | 2 |
| `maxAgeDays` | 0, der gesamte Bestand vor der Startmarke |

Der [Bestands-Nachtrag](supersession.md#bestands-nachtrag) beschreibt den
Trockenlauf, die Zeitgrenzen, die Freigabe unerreichbarer Tagesanteile und den Urteilsbericht.

### Prompt-Injektions-Budgets

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `memoriesMaxChars` | `number` | `12000` | Innerer Zeichen-Cap auf den gesamten Rückgabewert von `formatRelevantMemoriesContext` (`truncateMemoryContext`'s `maxTotalChars`, `lib/relevant-memory-context.js`) — also nicht nur den `<relevant-memories>`-Block selbst, sondern inklusive eines eventuell angehängten `<memory-semantic-lens>`-Blocks und des Pattern-Continuity-Blocks. Greift zuerst; überschreitet die Ausgabe diesen Wert, wird sie hier bereits mit `<!-- memory context truncated -->` markiert und abgeschnitten. |
| `globalInjectMaxChars` | `number` | `17000` | Äußerer Zeichen-Cap über alle Prompt-Prepend-Blöcke zusammen (Neo, Start-Hinweis, Memories, Zeit, temporale Kontinuität, Reminder) — `applyGlobalInjectBudget`, `lib/inject-budget.js`. |

Die beiden Caps sind unabhängig und messen nicht dasselbe: `memoriesMaxChars`
deckelt ausschließlich `formatRelevantMemoriesContext`'s eigene Ausgabe (s. o.).
Der äußere `memories`-Block, den `applyGlobalInjectBudget` tatsächlich sieht,
ist größer — er hängt an diese bereits gedeckelte Ausgabe zusätzlich die
Persona-/Mood-/Reaction-/Dream-Echo-/Open-Threads-/Widerspruchs- und
Reaktivierungs-Direktiven sowie die Knowledge-Update-, Konflikt- und
Skill-Proposal-Nudges an (`engine/recall/assemble-prompt-context.js:1085,1190`)
— Text, den `memoriesMaxChars` nicht kennt und nicht begrenzt. Ob
`globalInjectMaxChars` überhaupt bindet, hängt also von der Summe aus dem
`memoriesMaxChars`-gedeckelten Anteil, diesen zusätzlichen Direktiven/Nudges
und den übrigen Blöcken ab: **`globalInjectMaxChars` greift erst, wenn
`memoriesMaxChars` plus die übrigen Blöcke ihn überschreiten** — bei den
Vorgabewerten (`memoriesMaxChars: 12000`, wenige hundert Zeichen an weiteren
Blöcken) ist das im Regelbetrieb selten der Fall, aber keineswegs
ausgeschlossen, sobald die zusätzlichen Direktiven/Nudges selbst umfangreich
werden.

Überschreitet ein droppable Block, den `applyGlobalInjectBudget` kürzen muss,
den äußeren Cap, unterscheidet sich das Vorgehen danach, ob der Block
`<memory-record>`-Elemente enthält:
- Die Blöcke `memories` und `neo` bestehen aus solchen Elementen; sie werden
  am Ende des letzten vollständigen `<memory-record>`-Elements gekürzt, das
  noch passt, bekommen denselben Trunkierungs-Marker, und jedes an dieser
  Schnittstelle noch offene Element wird dabei geschlossen, damit kein
  unvollständiges XML entsteht. Das ist kein Nachschlagen in einer festen
  Liste bekannter Wrapper-Namen (`<relevant-memories>`, `<memory-semantic-lens>`,
  `<plur1bus-recall>`, `<memory-reactivation>`, …), sondern ein echtes Scannen
  des Tag-Stroms (`openTagsAt`/`closeOpenElements`, `lib/inject-budget.js`),
  das jedes je öffnende Wrapper-Element korrekt erkennt und schließt —
  unabhängig davon, wie viele es gibt oder wie sie heißen.
- Andere droppable Blöcke (z. B. der Start-Hinweis) sowie ein `memories`-Block,
  der nach den obigen Direktiven/Nudges keinen einzigen `<memory-record>` mehr
  enthält, haben keine Record-Grenze, an der sinnvoll geschnitten werden
  könnte; sie werden bei Bedarf vollständig verworfen statt an beliebiger
  Zeichenposition abgeschnitten.
Passt selbst bei den `<memory-record>`-Blöcken kein einziger Record mehr in
das verbleibende Budget, wird auch dort der ganze Block verworfen.
Nicht-droppable Blöcke (Zeit, temporale Kontinuität, Reminder) werden von
`globalInjectMaxChars` nie angetastet.

### Erinnerungen gezielt aufklappen (7.21.17)

`recall.expandTool.enabled` ist standardmäßig `true`. Mit `false` entfällt
`memory_expand` und die Zeile `TRUNCATED RECALL` verweist wie zuvor allein
auf `memory_recall` mit `full_text: true`. Setup schreibt den Schlüssel
erst bei einer ausdrücklichen Konfiguration. Vor einem Rückweg auf 7.21.16
einen gesetzten Schlüssel `recall.expandTool` aus `openclaw.json` entfernen.

`memory_expand` erwartet die UUID eines gespeicherten Records im
Erinnerungsblock oder in `memory_recall`/`memory_search`.

- `full` (Vorgabe) zeigt den Volltext. Der ausgewählte Text kann das Budget
  von 12.000 Zeichen abzüglich Kopf- und Statuszeilen ausschöpfen. Falls
  Text übrig bleibt, nennt die Ausgabe die ID und den nächsten `offset`.
  Der Offset ist eine nicht negative ganze Zahl und zählt Unicode-Zeichen
  im gespeicherten Text ab 0. Ein Aufruf mit `offset` liest direkt die
  angegebene ID. `Complete` meldet das Ende des Textes.
- Bei der ersten Seite eines geteilten Capture-Zugs können weitere
  zugängliche Zeilen des Zugs erscheinen. Eine gespeicherte Vollfassung
  ersetzt ihre Teilstücke. Bei gleichem Erfassungszeitpunkt dient die
  LanceDB-Zeilenfolge als Anhaltspunkt für ihre Reihenfolge.
- `neighbors` zeigt den Record und davor und danach je `limit` Nachbarn in
  der betreffenden Tabelle (Vorgabe 2, ganze Zahl von 1 bis 5). Es zählen
  Nutzer- und Assistentenzeilen desselben Chats einschließlich Thema oder
  Thread. Die Suche beginnt drei Tage um den Record und erweitert das
  Fenster einmal auf 30 Tage je Richtung, wenn auf einer Seite Zeilen fehlen.
  Bei Fristablauf zeigt das Werkzeug die bereits geprüften Treffer mit
  einem Hinweis. Bei Altbestand ohne Sitzungsschlüssel erscheint der Record
  allein. `neighbors` liefert den Gesprächszusammenhang. Ein echter
  Antwortbezug braucht beim Erfassen ein neues Feld für die eigene
  Transport-Nachrichten-ID.

Jede Zeile durchläuft die Request-ACL, Lebenszyklus- und Herkunftsprüfung.
Für Herkunft und Vertraulichkeit gilt dieselbe Policy wie bei `memory_recall`
und `memory_search`, auch bei unbekanntem Chat oder deaktivierter
Herkunftsgewichtung. Das Werkzeug verwendet vorhandene Vertraulichkeitsurteile.
Es setzt keine Klassifizierung in Gang und schreibt weder Abrufdaten noch
Erinnerungen. Für Vorschauen gilt `recall.fullTextMaxChars`. Kopfzeilen
benennen die Records, gespeicherter Text steht eingerückt darunter. Bei
aktiver Verkettung erscheint der Hinweis, wenn beide Stände in der Ausgabe
stehen.

### Zustandsangaben datieren (7.20.10)

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `volatileStateAnnotation.enabled` | `boolean` | `true` | Setzt beim Rendern `[Stand TT.MM.JJJJ]` hinter Zustandsmarker (aktuell, derzeit, läuft, live, latest, currently …), denen innerhalb von 30 Zeichen eine Versionsnummer oder ein Modellname folgt. Anker ist `createdAt` (Systemzeit der Erfassung), nie `updatedAt`; `validFrom`/`validUntil` bleiben unberührt. Der gespeicherte Text ändert sich nicht. |
| `volatileStateAnnotation.minAgeDays` | `number` | `2` | Jüngere Records bleiben ohne Label. |
| `volatileStateAnnotation.maxPerRecord` | `integer` | `2` | Höchstens so viele Labels je Record. |

Ausgenommen sind Zitate, Inline-Code, Stellen mit einem Datum im Umkreis von
60 Zeichen und Tags wie `n8n:latest`. Ein annotierter Record trägt
`state-as-of="JJJJ-MM-TT"`, der Block dann eine Zeile `STATE AS OF: …`.
Das Datum steht hinter dem Marker, etwa "aktuell [Stand 14.09.2026] 7.12.2".
7.20.10 wendet das im Neo-Block (`<plur1bus-recall>`) und im LanceDB-Block
(`<relevant-memories>`, auch Semantic-Lens-Zeilen) an. Dort ist der Anker
`versionCreatedAt` einer Version, sonst `createdAt`; Träume und kanonische
Abschnitte (KNOWLEDGE.md) bleiben wörtlich. `memory_recall`/`memory_search`
geben den gespeicherten Text unverändert aus.

### Auto-Recall-Regeln (7.20.10)

Nur der automatische Recall vor jedem Turn; `memory_recall`, `memory_search`,
der Host-Recall und der Messstand sehen dieselbe Auswahl und Reihenfolge wie
bisher. Gespeichert, archiviert oder gelöscht wird nichts.

- **Echo der Anfrage:** Erinnerungen, die die aktuelle Nachricht nur
  wiederholen (gleicher Text, Enthaltensein mit Mindestanteil, Wort-Jaccard
  ≥ 0,9), fallen weg; ein anderer Treffer rückt nach.
- **Laufendes Gespräch:** Neue Erinnerungen tragen die Spalte `sessionKey`
  (Sitzung des Captures). Treffer derselben Sitzung, die nach der letzten
  Kompaktierung entstanden sind, stehen noch im Kontext und fallen weg. Ohne
  Kompaktierung gelten die letzten 6 Stunden, nie früher als die älteste
  Nachricht im Kontext (nach `/new` bleibt der Schlüssel, der Kontext ist
  leer). Ältere Zeilen ohne `sessionKey` sind nicht betroffen. Für den
  Neo-Block gilt dieselbe Regel: neue Turns und Kandidaten tragen den
  Schlüssel in `origin.sessionKey` (`origin.sessionId` ist die Lauf-ID und
  wechselt je Lauf).
- **Qualitätsgewicht:** Endscore = Score nach dem Rerank × Gewicht, danach
  neu sortiert. CRR und Semantic Lens holen die ausgelassenen Echos nicht
  zurück. Die Decision-Trace zeigt die Stufen `query-echo`, `session-echo`
  und `quality-weight`.

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `qualityWeighting.enabled` | `boolean` | `true` | Gewicht anwenden. `false` lässt nur die beiden Echo-Regeln aktiv. |
| `qualityWeighting.floor` | `number` (0–1) | `0.35` | Untergrenze des Gewichts. |
| `qualityWeighting.staleAssistant` | `boolean` | `true` | 7.21.1: alte Assistenten-Antworten und Floskeln zusätzlich abwerten (siehe unten). |
| `mergeTurnParts` | `boolean` | `true` | 7.21.1: Einträge desselben Zugs und Sprechers zu einem zusammenlegen; Neo-Einträge, deren Wörter schon in einer gerenderten Erinnerung stehen, fallen aus dem Neo-Block. |
| `keywordFallback.enabled` | `boolean` | `true` | 7.21.1: Schlüsselwort-/Jüngste-Einträge-Suche, wenn der Anfragevektor nicht rechtzeitig kommt (siehe „Recall-Budget und Rückfall“). |
| `decisionFilter.mode` | `"off"`/`"shadow"`/`"on"` | `"on"` | 7.26.2: Recall-Filter des Decision-Modells, siehe „Recall-Filter“. `shadow` fragt und protokolliert, entfernt nichts. Ohne Decision-Route (kein TypeSafe-Schlüssel, Anbieter `off`/`parser`) fragt er nichts. Die Erlebnis-Stufe Aware schaltet ihn aus, ab Accurate gilt dieser Wert. |
| `decisionFilter.tool` | `boolean` | `false` | Auch `memory_recall` filtern (sonst nur der automatische Recall). |
| `decisionFilter.minConfidence` | `number` oder `{typesafe, custom, local}` (0,5–1) | `0.7` | Sicherheit, ab der ein „irrelevant“ zählt; je Route einstellbar. Bei `custom`/`local` müssen auch die Wahrscheinlichkeiten stimmig sein. |
| `decisionFilter.maxDocChars` | `integer` (50–2000) | `300` | Zeichen je Treffer, die an den Provider gehen. |
| `decisionFilter.timeoutMs` | `integer` | Route | Obergrenze der Anfrage; senkt nur das Zeitlimit der Route (typesafe 600, custom 1500 oder `decisionModel.custom.timeoutMs`, wenn gesetzt). Ohne diesen Wert gilt eine Kappung auf 2.000 ms. |
| `decisionFilter.reserveMs` | `integer` | `1500` | Zeit, die bis zur weichen Frist des Recalls frei bleibt. |
| `decisionFilter.localEstimateMs` | `number` | – | Gemessene Dauer des lokalen Modells; ohne sie ruht die lokale Route als zu langsam. |
| `lexicalArm.mode` | `"off"`/`"shadow"`/`"on"` | `"off"` | Volltext-Arm (BM25) im Auto-Recall, siehe „Volltext-Arm“. `shadow` rechnet und protokolliert nur. |
| `lexicalArm.topK` | `integer` (1–100) | `30` | Volltext-Treffer, die nach den Toren betrachtet werden. |
| `lexicalArm.slots` | `integer` (0–100) | `30` | Höchstzahl hinzugefügter Kandidaten (Fusion `slots`), höchstens ein Drittel der Kandidatenliste. |
| `lexicalArm.fusion` | `"slots"`/`"rrf"` | `"slots"` | `slots`: Vektor-Spitze plus Volltext-Zeilen; `rrf`: Reciprocal Rank Fusion (`rrfK`, Standard 60). |
| `lexicalArm.timeoutMs` | `integer` (10–5000) | `2000` | Frist ab Recall-Beginn; danach bleibt die Vektorliste unverändert. |
| `lexicalArm.maxTerms` / `minTermChars` / `minArmScore` | | `16` / `3` / `0.1` | Suchwörter je Anfrage, Mindestlänge, Mindest-Vektorscore einer hinzugefügten Zeile. |

Regeln (Faktoren werden multipliziert): reine Host-Hülle ohne Nutzlast
(„Continue the OpenClaw runtime event.“, „Exec failed (…)“, eingefangener
Recall-Block) 0,4; Host-Meldung mit Nutzlast („Exec completed (…) :: …“,
Cron-Zustellung, `[Subagent Task]`) 0,6; inhaltsleere Selbstvorstellung eines
Agenten („Ich bin ein …-Agent. Meine Aufgabe ist …“, bis 500 Zeichen, nie bei
Nutzertext) 0,4;
nur Platzhalterzeilen 0,35, Thinking-Präfix 0,7; Füllwortanteil (ähm, äh, hmm …
ganz; also, halt, quasi … halb) ab 15 % 0,75, ab 8 % 0,9; unter 30 bzw. 60
Zeichen ohne Zahl, URL oder Bezeichner 0,8 bzw. 0,9 (gewöhnliche Namen zählen
nicht als Anker);
Assistenten-Behauptung (`sourceMessageRole` assistant) 0,9. Herkunft allein
(Subagent, Cron) wertet nicht ab. Der Talk-Mode-Präfix des Hosts („Talk Mode
active. Reply in a concise, spoken tone.“) zählt nicht mit; die Äußerung
dahinter wird wie Nutzertext gewogen und auch bei der Echo-Prüfung, beim
Einbetten (Erinnerung und Anfrage) und im Wort-Score von Neo ohne Präfix
verglichen.

Seit 7.21.1 (`qualityWeighting.staleAssistant`, Standard an): Assistenten-
Antworten ohne Inhaltsanker oder unter 200 Zeichen sinken mit dem Alter
(ab 14 Tagen × 0,8, ab 60 × 0,65, ab 180 × 0,55). Antworten mit Zahl, URL,
Bezeichner oder Zitat und mindestens 200 Zeichen gelten als informativ und
sinken erst nach 60 Tagen, dann × 0,85. Floskeln ohne Inhalt („Danke fürs
Teilen!“, „Gute Nachrichten: …“, „Game-Changer“, bis 400 Zeichen) × 0,6.
Nutzeraussagen altern nie. Mit `mergeTurnParts` kann der Prompt zusammengehörige
Einträge gemeinsam zeigen. Bei bekannter Nachrichtenherkunft berücksichtigt
der Recall diese auch bei gleicher Turn-ID und Sprecherrolle.

### Ursprungsnachricht und Versionierung (7.22.0)

`sourceMessageId` bezeichnet die Nachricht, aus der eine Speicherzeile stammt.
Der normale Capture bestimmt den Schlüssel vor der Textaufbereitung und vor
der Jev-Entscheidung. Speichert Jev das Ganze und die Teile, tragen beide den
gleichen Schlüssel. Im Modus `geteilt` verbindet er die gespeicherten Teile.
Dieser Modus legt weiterhin keine zusätzliche Volltextzeile an.

Für Hostnachrichten verwendet die Erfassung die Transportkennung im Kontext
des Gesprächs. Wenn der Host die erforderliche Schnittstelle anbietet, kann
der Adapter die physische Eintrags-ID der aktiven Sitzung auflösen. Je Abruf
liest er bis zu 64 Nachrichten und 256 KiB mit einem Zeitbudget von 750 ms.
Bei einem kalten Start, einem gescheiterten Abgleich oder einer mehrdeutigen
Zuordnung kann das Feld auch bei einer neuen Erinnerung leer bleiben.

Der Recall kann ein Teilstück über seine Quelle zum passenden gespeicherten
Ganzen auflösen. Zwei Nachrichten desselben Turns können denselben Satz
enthalten und trotzdem unterschiedliche Ursprünge haben. Lassen sich die
Reihenfolge mehrerer Blöcke oder die Aufnahmefassung einer editierten
Nachricht nicht zuverlässig zuordnen, bleiben die einzelnen Belege sichtbar. Der anfragende
Agent muss das ausgewählte Ganze lesen dürfen. Ein bereits gekürzter oder
zusammengefasster Speichertext bleibt auch mit Herkunftsangabe gekürzt oder
zusammengefasst.

Eine Korrektur derselben Erinnerung verwendet weiterhin `previousVersion`
und `supersededBy`. Eine spätere Nachricht mit einem geänderten Sachstand
hat ihre eigene Nachrichtenherkunft. Die fachliche Gültigkeit wird weiterhin
mit `validFrom` und `validUntil` beschrieben. Beruht eine neue Fassung auf
einer redaktionellen Korrektur oder mehreren zusammengeführten Erinnerungen,
lässt sich ihr Ursprung über die Versions- oder Merge-Historie verfolgen.

Bestehende Tabellen erhalten die zusätzliche Textspalte beim Öffnen über
den Schreibpfad. Für alte Zeilen ohne belegte Nachrichtenidentität bedeutet
der leere Wert „unbekannt“. Der Recall kann solche Bestände weiterhin lesen.

### Herkunft und Vertraulichkeit (7.21.2)

`recall.contextWeighting` gilt für den Auto-Recall, CRR, Semantic Lens, den
Neo-Block und `memory_recall`/`memory_search` in einem erkennbaren Chat (nicht
für CLI und Webchat). Derselbe Chat ist die ganze Gruppe bzw. der ganze DM.

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `contextWeighting.enabled` | `boolean` | `true` | Gewichtung und Vertraulichkeitsfilter. |
| `contextWeighting.weights.sameChat` | `number` (0–1) | `1` | Derselbe Chat. |
| `contextWeighting.weights.groupInDirect` | `number` | `0.85` | Gruppenwissen im DM. |
| `contextWeighting.weights.otherGroup` | `number` | `0.5` | Erinnerung aus einer anderen Gruppe. |
| `contextWeighting.weights.unknown` | `number` | `0.5` | Herkunft unbekannt. |
| `contextWeighting.weights.foreignDirect` | `number` | `0.35` | DM-Erinnerung in einer Gruppe oder einem anderen DM. |
| `contextWeighting.unaddressedGroup` | `number` (0–1) | `0.8` | Zusätzlicher Faktor für Gruppenbeiträge ohne Ansprache. Mit `1` entfällt dieser Faktor. |
| `contextWeighting.maxForeignPerBlock` | `integer` (0–100) | `5` | Höchstens so viele fremde Erinnerungen je Block. |
| `contextWeighting.owners` | `{agentId: string[]}` | – | Besitzer je Agent (`telegram:<id>`); ohne Eintrag die Allowlist des Kanal-Kontos, wenn sie genau eine Person nennt. Im DM mit dem Besitzer (bewiesener Absender) zählt Altbestand ohne `sessionKey` als derselbe Chat. |
| `contextWeighting.classifier.enabled` | `boolean` | `true` | Hintergrund-Einstufung eingereihter fremder Erinnerungen per LLM (Route von `criticalPush`, sonst `merging`). |
| `contextWeighting.classifier.intervalMs` | `number` | `120000` | Abstand der Läufe (mindestens 30 s). |
| `contextWeighting.classifier.batchSize` | `integer` (1–50) | `20` | Erinnerungen je LLM-Aufruf. |

Capture speichert Gruppenbeiträge auch ohne Ansprache. Als Ansprache gelten
eine vom Host gemeldete Erwähnung, der Bot-Username (auch in einem Befehl),
der Agentenname als eigenes Wort oder eine nachweisbare Antwort auf den
Agenten. Beantwortet der Agent die eingehende Nachricht im selben Lauf,
zählt sie ebenfalls als angesprochen. Seine eigenen Antworten und Zeilen
ohne Einstufung erhalten den Zusatzfaktor 1. Der Faktor multipliziert das
Herkunftsgewicht. Gruppenwissen ohne Ansprache erhält im Direktchat bei
Standardwerten `0.85 × 0.8 = 0.68`. CRR und Semantic Lens haben keine
vergleichbaren Relevanzwerte und besetzen ihre begrenzten Plätze zuerst mit
Treffern ohne diese Abwertung. Dreaming, Skill-Mining, Konsolidierung und
Wissensförderung verwenden das Merkmal nicht.

Vertraulich (`confidential`) sind Gesundheit, Finanzen, Beziehung/Intimes,
Familienkonflikte, Adressen/Zugangsdaten und Rechtliches; `personal` ist harmlos
Persönliches, alles andere `banal`. Fremde vertrauliche oder nicht eingestufte
Erinnerungen erscheinen nie; in Gruppen braucht eine fremde Erinnerung ein
LLM-Urteil, sonst wird sie beim ersten Auftreten zurückgehalten und eingereiht.
Die Urteile liegen in `{baseDbPath}/_sensitivity/verdicts.jsonl` (ohne Text).

### Recall-Budget und Rückfall (7.21.1)

Der Auto-Recall hat ein festes Budget (`runtime.recallTimeoutMs`). Damit es
nicht vom Neo-Vorlauf aufgebraucht wird:

- Der Neo-Vorlauf darf ab Beginn des Recalls höchstens
  `min(neo.recall.global.embedTimeoutMs, recallTimeoutMs / 4)` brauchen (bei
  12 000 ms also 3 000 ms). Danach überspringt er globale Suche und Lanes; die
  Logzeile `recall prelude` zeigt `budget=…ms(exceeded)`.
- Der Store-Recall wartet auf den Anfragevektor höchstens bis ein Viertel des
  Budgets übrig ist (mindestens 1,5 s bzw. das halbe Budget, höchstens 3 s
  Reserve); hat der Vorlauf das Embedding
  schon als langsam gesehen, nur noch ein Achtel des Budgets (200 ms–1,5 s).
- Kommt der Vektor nicht oder scheitert das Embedding, sucht der Recall nach
  Wörtern der Nachricht (bis zu sechs, ohne Füllwörter) und nach den
  Einträgen der letzten 7 Tage, mit denselben Toren wie der Vektorweg
  (Lebenszyklus, ACL, Echo, Qualitätsgewicht). Der Block trägt
  `retrieval="keyword-recent-fallback"` und einen Hinweis an das Modell; das
  Ergebnis meldet `degraded.reason = "embedding-unavailable"`.
  `recall.keywordFallback.enabled: false` stellt den alten Weg wieder her.
- Ein Stall des Main-Threads (Logzeile `main-thread stall`) unterbricht auch
  Timer; ist er länger als das Budget, bleibt der Recall leer.

- `recall.softBudgetMinProcessingRatio` (Standard `0.5`, Bereich 0–1): Anteil
  von `recall.softBudgetMs`, der einem Recall als Bearbeitungszeit zusteht,
  sobald er seinen Platz im Scheduler hat. Wartezeit in der Schlange kann das
  weiche Budget so nicht mehr aufbrauchen; `runtime.recallTimeoutMs` begrenzt
  die Gesamtzeit weiterhin. `0` stellt das Verhalten von 7.25.2 wieder her.

### Nachbarturns (`recall.neighborExpansion`, 7.25.3)

Nach dem Rerank holt der Recall zu den besten Treffern die benachbarten Turns
derselben Sitzung (`sessionKey`) dazu, mit denselben Lebenszyklus- und
ACL-Toren wie der Hauptweg. Der Code schaltet das nur bei `enabled: true` ein;
das empfohlene Profil setzt es.

| Feld | Vorgabe | Wirkung |
|------|---------|---------|
| `window` | 1 | Nachbarn je Seite (1–2) |
| `maxAnchorRecords` | 8 | höchstens so viele Treffer dienen als Anker (1–20) |
| `maxAddedRecords` | 12 | höchstens so viele Nachbarn werden angehängt (1–30) |
| `timeoutMs` | 400 | Zeitbudget der Lesungen (50–3000) |

Die Lesungen sind je Sitzung gebündelt. Mit BTree-Indizes auf `sessionKey` und
`createdAt` sind sie deutlich schneller als ein Volltabellen-Scan; die Indizes
legt die tägliche Konsolidierung (`consolidate-daily`) beim LanceDB-optimize an,
innerhalb der Optimize-Sperre und nur, wenn mindestens 60 s des Budgets übrig
sind. Ein Fehler dabei bricht den optimize nicht ab.

### Volltext-Arm (`recall.lexicalArm`, Standard aus)

- Ergänzt den Vektor-Recall um Zeilen, die Wörter der Nachricht enthalten,
  im Einbettungsraum aber weit weg liegen (Kennungen, Projektnamen,
  Komposita). Die Suchwörter wählt dieselbe Funktion wie der
  Schlüsselwort-Rückfall (ohne Füllwörter, längste zuerst, höchstens
  `maxTerms`); gesucht wird im LanceDB-Volltextindex auf `text`.
- Die Treffer laufen durch dieselben Tore wie die Vektorzeilen (Lebenszyklus,
  ACL; danach Herkunftsgewichtung, Echo und Qualitätsgewicht wie alle
  Kandidaten). Zeilen, die die Vektorsuche schon hat, und Teilstücke bzw.
  Ganze einer schon gelisteten Nachricht fallen weg. Der Score einer neuen
  Zeile ist der, den die Vektorsuche gemeldet hätte; der Reranker sieht sie.
- Ohne Volltextindex passiert nichts (eine Warnung je Tabelle). Der Recall
  baut nie einen Index: einmalig `node scripts/build-fts-index.mjs --all
  --dry-run`, dann mit `--apply` bei gestopptem Gateway. Danach hält die
  nächtliche LanceDB-Kompaktierung (`dailyConsolidation.lancedbOptimize`) den
  Index aktuell; neue Zeilen dazwischen werden ungeindext mitdurchsucht.
  `--all` schließt seit 7.21.10 die gemeinsamen Pools unter
  `.plur1bus-shared` ein.
- Seit 7.21.10 legt die nächtliche Konsolidierung (`consolidate-daily`) einen
  fehlenden Index selbst an, solange der Arm auf `shadow` oder `on` steht:
  für die Agententabelle nach dem LanceDB-Optimize (in dessen Sperre) und für
  alle gemeinsamen Pools. Neue Agenten und Pools haben ihren Index damit
  spätestens nach einer Nacht; bis dahin bleibt der Arm dort aus. Das
  Ergebnis steht im Job-Log (`lancedbOptimize.ftsIndex`, `sharedFtsIndex`).
- Fehler, Zeitüberschreitung oder leere Treffer lassen die Vektorliste
  unverändert. Die Suche läuft parallel zum Embedding und nicht im
  Main-Thread.

`runtime.recallPrewarm` (Standard an): 20 s nach `gateway_start` läuft je
Chat-Agent ein lesender Warm-Recall (Embedding-Verbindung, Neo-Vektor-Cache,
LanceDB-Handles), ohne Reranker und ohne Schreiben.

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `runtime.recallPrewarm.enabled` | `boolean` | `true` | Warm-Recall nach dem Start. |
| `runtime.recallPrewarm.delayMs` | `number` (0–600 000) | `20000` | Wartezeit nach `gateway_start`. |
| `runtime.recallPrewarm.agents` | `string[]` (≤ 8) | Schlüssel von `chatModels`, sonst die Agenten aus `obsidianBridge.workspaces` | Welche Agenten. |
| `conversationReactivationRecall.timeoutMs` | `number` | `250` | Seit 7.21.1 250 statt 50 ms (begrenzt auf 10–2000 ms). |

### Neo im Auto-Recall (7.20.10)

Unter `config.neo.recall` (neben `global`). Gilt nur für den Auto-Recall-Hook;
`memory_search` routet wie bisher über alle Lanes und liest weiter Behavior Cards.

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `maxReflections` | `integer` | `4` | Assistant-Einträge (`assistant_claim/plan/suggestion`) landen nur noch in `agent_private_reflections`, höchstens so viele. `0` schaltet sie ab. |
| `laneMinRelevance` | `number` oder `object` | aus | Mindestwert für den Textbezug `max(Kosinus, Wort-Jaccard)`. Eine Zahl gilt für alle Lanes, ein Objekt je Lane (`default` für die übrigen), z. B. `{ "default": 0.45, "agent_private_reflections": 0.55 }`. Ohne Anfragevektor (Embedding-Timeout) zählt nur der Jaccard. |

Seit 7.20.10 im Auto-Recall: Lanes nur bei passender Kategorie (kein Überlauf
in fremde Lanes), ohne `recent_turns` und `behavior_cards`, kein Selbst-Echo
der aktuellen Anfrage, keine Einträge des laufenden Gesprächs, die noch im
Kontext stehen, keine Platzhalterzeilen (`[visible thinking]` …), gleicher
Text nur einmal, fast gleicher Text (Wort-Jaccard ≥ 0,7, auch mit anderen
Zahlen oder Daten) ebenfalls nur einmal: die Gruppe bekommt den Platz zum
Score ihres besten Eintrags, gezeigt wird der neueste (`createdAt`). Damit
belegt eine Statuszeile in mehreren Fassungen nur einen Platz mit dem jüngsten
Stand; der Preis: zwei Texte mit über 70 % gleichen Wörtern über verschiedene
Dinge (z. B. zwei Termine, die sich nur im Datum unterscheiden) teilen sich im
Auto-Recall einen Platz, `memory_search` findet beide. Danach wird nach der Dedupe gegen den LanceDB-Block neu geroutet,
Einträge auf 300 Zeichen gekürzt, über alle Lanes nach Score sortiert, mit
`created-at`/`age` aus `createdAt`.

---

### Decision-Modell (`decisionModel`, 7.26.2)

`decisionModel` wählt den Anbieter für alle Nutzungen des Decision-Modells: Reminder-Erkennung,
Capture-Aufteilung, Emotion und Recall-Filter. Alle vier gehen durch einen gemeinsamen Client mit
einem einzigen Netzwerkpfad.

| Einstellung | Verhalten |
|---|---|
| `decisionModel.provider` | `auto`, `jev`, `local`, `custom` oder `off`. Kein Standardwert im Schema: Ohne den Schlüssel gelten weiter `reminders.decider` und `reminders.jev.*`. `auto` nimmt TypeSafe mit auflösbarem Schlüssel, dann ein bereitgestelltes lokales Modell, dann die eigene Adresse, sonst aus. `jev` ist der TypeSafe-Endpunkt. |
| `decisionModel.custom.baseUrl` | Adresse eines eigenen System-One-kompatiblen Servers (`/v1/systemone` wird bei Bedarf angehängt). |
| `decisionModel.custom.model` | Modellname, Vorgabe `jev-latest`. |
| `decisionModel.custom.apiKeyEnv`, `apiKeyRef` | Name einer Umgebungsvariable oder eines Host-Geheimnisses, nie der Schlüssel selbst. `apiKeyRef` hat Vorrang. `TYPESAFE_API_KEY` wird nie an eine eigene Adresse geschickt: Ein Schlüssel gehört der Adresse, neben der er steht. |
| `decisionModel.custom.timeoutMs` | Zeitlimit je Anfrage (Vorgabe je Nutzung, siehe unten). |
| `decisionModel.custom.acknowledgeDataEgress`, `acknowledgedHostHash` | Bestätigung, dass Erinnerungstexte an diesen Host gehen dürfen, gebunden an den SHA-256 des Hosts (mit Port). Ein anderer Host verwirft sie. |
| `decisionModel.acknowledgeDataEgress`, `acknowledgedHostHash` | Ohne Wirkung für den TypeSafe-Endpunkt (gilt mit Schlüssel als freigegeben); nur noch aus älteren Configs erhalten. |

**Altbestand.** `reminders.decider` und `reminders.jev.*` (`baseUrl`, `apiKey`, `apiKeyEnv`, `model`, `timeoutMs`) bleiben gültig und
werden beim Lesen als `decisionModel` gedeutet: `jev` mit `baseUrl` wird `custom`, `parser` wird `off`. Steht `decisionModel`
in der Config, gewinnt es. Nichts wird automatisch umgeschrieben. Wer weder `decisionModel` noch neue Einstellungen setzt
(`reminders.decider` nicht gesetzt, `TYPESAFE_API_KEY` in der Umgebung, `captureChunkingMode` automatisch), erlebt für Reminder, Aufteilung und Emotion genau das Verhalten von 7.26.0. Ausnahme ist der Recall-Filter: Er ist seit 7.26.2 Standard an und fragt mit TypeSafe-Schlüssel bei jedem automatischen Recall den Anbieter.

**Wer setzt die eigene Adresse.** Nur die Config-Datei, die Server-CLI und der Admin-RPC (`operator.admin`, wie die Reranker-Adresse seit 7.25.4); eine Bedienoberfläche im Dashboard gibt es dafür noch nicht, die Karte zeigt nur den Stand. Nie das Schreib-Tier, nie der Chat, nie Agenten-Werkzeuge:

```
openclaw plur1bus decision set-custom --base-url https://decision.example --model jev-latest --api-key-env MY_DECISION_KEY --timeout-ms 1500
openclaw plur1bus decision provider custom
openclaw plur1bus decision acknowledge-egress custom
openclaw plur1bus decision revoke-egress custom
openclaw plur1bus decision clear-custom
openclaw plur1bus decision status
```

`status` und die Dashboard-Karte „Decision-Modell“ zeigen Route, Host, Nutzungen und Bestätigungsstand, den Schlüssel nur als „gesetzt“.

**Adressregeln.** `https` ist Pflicht. `http` gilt nur für Loopback, private Netze (RFC 1918), Tailnet (100.64.0.0/10, `*.ts.net`) und
`*.local` und wird mit einem Hinweis angezeigt. Keine Zugangsdaten in der URL, keine Weiterleitungen. Link-Local und Metadaten
(169.254.0.0/16, fe80::/10) sind immer verboten. Die aufgelöste Adresse wird beim Verbinden nach derselben Regel geprüft.

**Datenabfluss.** Die TypeSafe-Route gilt für Recall-Filter, Capture-Aufteilung und Emotion als vom Betreiber freigegeben, sobald ein
TypeSafe-Schlüssel eingerichtet ist; eine eigene Bestätigung ist nicht nötig. `openclaw plur1bus decision revoke-egress typesafe` (oder der Widerruf im Dashboard) speichert `decisionModel.typesafeEgressRevoked: true` und nimmt die Freigabe zurück: Recall-Filter, Aufteilung und Emotion senden dann nichts mehr an TypeSafe, bis `acknowledge-egress typesafe` den Widerruf aufhebt. Die Reminder-Erkennung bleibt unberührt. Eine eigene Adresse außerhalb privater Netze bekommt dafür
erst nach der Bestätigung für genau diesen Host Texte; Dashboard und `/plur1bus state` nennen
„Erinnerungstexte gehen an <Host>“. Die Reminder-Erkennung läuft wie bisher; Status und Dashboard zeigen das als „läuft wie bisher“. Die Bestätigung gilt nur für eigene Hosts.

**Nutzungen.**

| Nutzung | Routen | Zeitlimit |
|---|---|---|
| Reminder | TypeSafe, eigene Adresse, lokal | 3.000 / 60.000 / 60.000 ms |
| Capture-Aufteilung | TypeSafe, eigene Adresse, lokal; nur `off`/`parser` sperrt | 5.000 / 5.000 / 20.000 ms |
| Emotion | nur TypeSafe und eigene Adresse (ein Wert für lokal ist unbelegt) | 1.000 ms fest |
| Recall-Filter | alle drei, siehe „Recall-Filter“ | 600 / 1.500 ms, lokal nur nach Schätzung |

Die Schnittstelle erlaubt später je Nutzung einen anderen Anbietertyp (etwa ein ONNX-Klassifikator nur für den Recall-Filter). Gebaut ist das nicht.

### Recall-Filter (7.26.2)

`recall.decisionFilter` (Standard an, Schwelle 0,7) fragt am Ende des Recalls das Decision-Modell
(`decisionModel`, alle Routen), ob einzelne Treffer zur Anfrage offensichtlich nicht passen.
Er läuft nach Merge, Herkunftsgewichtung, Kappung, Dedup und Zugriffsprüfung, nie im
Merge-Rerank-Fenster, nicht im Schlüsselwort-Rückfall, nicht in CRR, Semantic Lens oder
Warm-Recall. Entfernt wird nur bei `irrelevant` mit Sicherheit ≥ 0,7 (je Route über `minConfidence` einstellbar). Geschützt sind die ersten drei
Treffer, kanonische Treffer und Kernerinnerungen (`neverForget`); mindestens `min(5, n)` Treffer bleiben
(zuerst fallen die hinteren), und würden mehr als 60 % entfallen, bleibt alles.

Standard an: Ohne Eintrag läuft er mit einem TypeSafe-Schlüssel sofort. Ein eigener Anbieter außerhalb privater Netze braucht zuerst die Bestätigung des Hosts (sonst `egress-blocked`), das lokale CPU-Modell ruht mit `route-too-slow`. Ohne Route
fragt er nichts und lässt alle Treffer stehen (Status `no-credential`, `off` oder `unsupported-use` in `/plur1bus state`). Die Erlebnis-Stufe Aware schaltet ihn aus, ab Accurate gilt der Config-Wert; `mode: "off"` schaltet ihn auf jeder Stufe ab. `shadow` fragt und protokolliert, entfernt aber nichts.
Lokale CPU-Modelle (d1-2B braucht 25 bis 68 s für 5 bis 15 Dokumente) ruhen mit dem Status `route-too-slow`. Die lokale Route bekommt ohne Messwert eine Schätzung von 25 s und wird deshalb nie von selbst
wirksam; sie wird es erst, wenn `decisionFilter.localEstimateMs` gesetzt ist und in das Zeitlimit passt. Ein eigener Anbieter auf GPU wird nach der ersten Messung wirksam.

Er wartet nie: Er startet nur, wenn die weiche Frist abzüglich `reserveMs` das Zeitlimit der Route
deckt, die Route nicht zu langsam geschätzt wird (lokale CPU-Modelle ruhen dort sichtbar),
der Schutzschalter der Route zu ist und ein lokaler Server frei ist. Jeder Fehler lässt alle Treffer stehen.
Treffertexte (auf `maxDocChars` gekürzt) gehen an den Provider; eine eigene Adresse außerhalb privater Netze braucht vorher die
Bestätigung `acknowledgeDataEgress` für genau diesen Host, die TypeSafe-Route nicht (der eingerichtete Schlüssel gilt als Freigabe). Je Lauf entsteht eine Logzeile
(`decision filter use=recallFilter … outcome=ok|shadow|timeout|breaker-open|skipped:budget|skipped:route-too-slow|egress-blocked`),
ohne Texte und Schlüssel; Zähler stehen im Speicher, die Zeile „Decision-Modell“ in `/plur1bus state` nennt den Modus.
Messung: `scripts/compare-recall.mjs --decision-base-url <url> --decision-key-env BENCH_<NAME>` fügt die Variante
`decision100` hinzu (nur `BENCH_*`-Schlüssel).

Kosten und Messwerte (Kurztest auf GroupMemBench, TypeSafe-Route): Je Recall gehen bei 30 Dokumenten rund 5.900 Eingabetokens
an den Anbieter, Median der Antwortzeit 164 ms, Maximum 367 ms. Bei Schwelle 0,95 entfernte der Filter nichts (das höchste
„irrelevant“-Urteil lag bei 0,86), bei 0,7 fielen 0,5 % der Treffer weg und keine Gold-Karte. Wer die Kosten nicht tragen will,
setzt `recall.decisionFilter.mode` auf `off`.

## Deduplizierung

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `dedup` | `boolean` | `true` | Near-Duplicate-Erkennung aktivieren |
| `dedupJaccard` | `number` | `0.78` | Jaccard-ähnlichkeits-Threshold für Near-Duplicates (0.0–1.0) |

> **Hinweis:** Ein höherer `dedup`-Wert führt zu aggressiverer Entfernung. `0.78` bedeutet, dass Memories mit ≥78 % Token-Überlappung als Duplikate gelten.

---

## Benannte Storage-Namespaces

`namespaces` ist ein optionales, striktes Top-Level-Objekt unter der
Plugin-Konfiguration. Ohne dieses Objekt bleibt das bestehende Flat-Layout
unverändert: `{baseDbPath}/{agentId}`. Es werden dann weder Namespace-Pfade
ergänzt noch bestehende Daten verschoben.

| Key | Typ | Implizites Verhalten | Beschreibung |
|-----|-----|----------------------|--------------|
| `namespaces.activeWriteNamespace` | `string` | `lancedb-namespaced` innerhalb eines expliziten Objekts | Einziger Namespace für neue und verändernde DB-Operationen |
| `namespaces.activeRecallNamespaces` | `string[]` | `[activeWriteNamespace]` | Aktive Recall-Namespaces; neue Writes gehen weiterhin ausschließlich in den Writer |
| `namespaces.legacyReadOnlyNamespaces` | `string[]` | `[]` | Zusätzliche, strikt nicht mutierende Legacy-Quellen |
| `namespaces.crossNamespaceRecall` | `boolean` | `false` | Nimmt Legacy-Quellen nur bei exakt `true` in Recall auf |

Alle Namespace-IDs müssen `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$` erfüllen.
`activeRecallNamespaces` muss den Writer enthalten; aktive und
Legacy-Read-only-Rollen müssen disjunkt sein. Doppelte Einträge werden stabil
zusammengeführt. Ungültige, leere, überlappende oder mehrdeutige Layouts werden
beim Laden der Plugin-Konfiguration abgelehnt.

```json
{
  "baseDbPath": "~/.openclaw/memory",
  "namespaces": {
    "activeWriteNamespace": "lancedb-local",
    "activeRecallNamespaces": ["lancedb-local"],
    "legacyReadOnlyNamespaces": ["lancedb-namespaced"],
    "crossNamespaceRecall": true
  }
}
```

Bei expliziter Konfiguration darf `baseDbPath` entweder der gemeinsame Root
(`~/.openclaw/memory`) oder bereits das aktive Writer-Leaf
(`~/.openclaw/memory/lancedb-local`) sein. Endet der Pfad stattdessen auf einem
konfigurierten Nicht-Writer, wird das Layout als mehrdeutig abgelehnt.
Aufgelöste Namespace- und Agent-Pfade bleiben kanonisch innerhalb ihres Roots;
Symlink-Substitutionen und kanonische Pfadkollisionen schlagen fail-closed fehl.

Legacy-Read-only-Tabellen werden nicht angelegt, migriert oder beschrieben.
Eine tatsächlich fehlende Legacy-Tabelle wird übersprungen; andere Init- oder
Query-Fehler brechen den gesamten öffentlichen Recall ab, ohne Teilergebnis.
Alle beteiligten Tabellen müssen zur konfigurierten Embedding-Dimension passen.

Multi-Namespace-Recall bedeutet ausschließlich: derselbe validierte `agentId`
wird in mehreren benannten Storage-Namespaces gelesen. Wenn mehrere existente
Tabellen teilnehmen, werden die Ergebnisse global und stabil nach Score
sortiert, nach ID beziehungsweise normalisiertem
Canonical-Heading+Text dedupliziert und gemeinsam durch das Tool-`limit`
beziehungsweise `maxPromptMemories`, `canonicalMaxItems` und die bestehenden
Trace-Caps begrenzt; ein einzelner Tabellenpfad bleibt direkt. Das ist kein
Cross-Agent-, Cross-Workspace- oder Cross-User-Sharing; diese ACL- und
Sharing-Verträge bleiben B13 vorbehalten.

---

## Lokale E5-, Jina- und BGE-Modelle (7.5.0)

Der freie Standard-Offline-Pfad verwendet E5. Zusaetzlich kann das
mehrsprachige `jinaai/jina-embeddings-v3` als revisions- und hashgeprüfte
Q8-ONNX-Konvertierung heruntergeladen werden; dieses Modell
steht unter CC BY-NC 4.0 und ist daher ohne gesonderte Lizenz nicht fuer
kommerzielle Nutzung freigegeben. Beide Pfade verwenden revisionsgeprüfte
Transformers.js-Artefakte.
Das Cache-Verzeichnis muss für den unprivilegierten Gateway-Benutzer schreibbar
sein. Die vollständigen erwarteten Größen und SHA-256-Werte stehen in
`lib/providers/local-model-artifacts.js`; eine falsche Revision oder eine
unvollständige Datei wird vor der Inferenz abgelehnt.

```json
{
  "embedding": {
    "provider": "local-transformers",
    "local": {
      "model": "intfloat/multilingual-e5-small",
      "revision": "614241f622f53c4eeff9890bdc4f31cfecc418b3",
      "dimensions": 384,
      "cacheDir": "${OPENCLAW_HOME}/models/plur1bus"
    }
  },
  "reranker": {
    "enabled": true,
    "provider": "local-transformers",
    "model": "woxpas-ai/bge-reranker-v2-m3-onnx",
    "local": {
      "model": "woxpas-ai/bge-reranker-v2-m3-onnx",
      "revision": "c44ebc43de724ae8816668bb44d2e728e17faa18",
      "cacheDir": "${OPENCLAW_HOME}/models/plur1bus"
    },
    "fallbackOnError": true
  }
}
```

BGE ist der empfohlene lokale Reranker und die Vorgabe des Installers
(mehrsprachig, auf MIRACL vor Jina v2, Apache 2.0, 8k Kontext). Wer stattdessen
den halb so tiefen Jina-v2-Reranker will (schneller auf CPU, CC BY-NC 4.0),
setzt ihn als `model`/`local.model` und BGE als kontrollierten Fallback:

```json
{
  "reranker": {
    "enabled": true,
    "provider": "local-transformers",
    "model": "jinaai/jina-reranker-v2-base-multilingual",
    "local": {
      "model": "jinaai/jina-reranker-v2-base-multilingual",
      "revision": "9cfeff2df7d40d1b78e75e5e9cebec92a99813c9",
      "cacheDir": "${OPENCLAW_HOME}/models/plur1bus"
    },
    "fallbackOnError": true,
    "fallbackProvider": "local-transformers",
    "fallbackModel": "woxpas-ai/bge-reranker-v2-m3-onnx",
    "fallbackRevision": "c44ebc43de724ae8816668bb44d2e728e17faa18",
    "fallbackCacheDir": "${OPENCLAW_HOME}/models/plur1bus"
  }
}
```

### Gruppenkopf beim Reranking (7.21.16)

`reranker.groupHeader` gilt für alle Recall-Reranker. Mit der Vorgabe
`"strip"` erhält der Reranker den Text ohne den Kopf, wenn er am Anfang
steht und zu den Sprecher- und Gruppenmetadaten der Zeile passt. Das gilt
auch für Zusammenfassungen. Besteht das Dokument nur aus dem Kopf, bleibt
der ursprüngliche Text erhalten. Cohere wendet `maxDocChars` danach an.
`"keep"` stellt das bisherige Verhalten wieder her.

### Cohere-Reranker: Modell und Kostenbremse (7.20.10)

`reranker.model` wählt das Cohere-Modell; seit 7.21.1 ist der Default
`rerank-v5.0-fast` (vorher `rerank-v3.5`). Wer v3.5 behalten will, setzt
`reranker.model: "rerank-v3.5"`. Rerank 4 und 5 (`rerank-v5.0-fast`,
`rerank-v5.0-pro`, 32k Kontext) laufen über
denselben v2-Aufruf (`model`, `query`, `documents`, `top_n`). `return_documents`
schickt PLUR1BUS seit 7.20.10 nicht mehr; es gehört nicht zur v2-Schnittstelle.

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `maxDocChars` | `integer` | `1400` | Jedes Dokument wird vor dem Senden auf so viele Zeichen gekürzt, abzüglich dessen, was die Anfrage über 400 Zeichen hinaus belegt, nie unter 300. `0` schaltet die Kürzung ab, Werte von 1 bis 99 zählen als 100. |

Abrechnung: `rerank-v3.5` zählt Suchen (bis zu 100 Dokumente je Suche; ein
Dokument, das mit der Anfrage über 500 Tokens kommt, wird geteilt und zählt
mehrfach). Rerank 5 (`rerank-v5.0-fast`, Standard seit 7.21.1) rechnet nach
Eingabe-Tokens ab (`meta.billed_units.input_tokens`); hier begrenzt
`maxDocChars` die Kosten direkt. Gekürzt
wird nur der Text an Cohere; Recall-Ausgabe und lokaler Rückfall-Reranker
sehen den vollen Text. Die Anfrage selbst wird nicht gekürzt: Ist sie allein
länger als etwa 1800 Zeichen, liegt jedes Paar trotzdem über 500 Tokens.

Als optionales Jina-v3-Embedding wird nur das folgende gepinnte Profil
akzeptiert. `dimensions` darf ausschliesslich 32, 64, 128, 256, 512, 768 oder
1024 sein. Query und Passage werden intern ueber die veroeffentlichten
`retrieval.query`-/`retrieval.passage`-Task-Adapter getrennt; Praefixe werden
nicht benoetigt.

```json
{
  "embedding": {
    "provider": "local-transformers",
    "dimensions": 256,
    "local": {
      "model": "jinaai/jina-embeddings-v3",
      "revision": "68ed94909d564380f954be27ae2e133214c1adc9",
      "dimensions": 256,
      "cacheDir": "${OPENCLAW_HOME}/models/plur1bus"
    }
  },
  "modelPreparation": {
    "profile": "jina-v3-multilingual-256",
    "acceptNonCommercialLicense": true
  }
}
```

Seit 7.11.0 ist zusaetzlich das Jina-v5-Text-Nano-Embedding gepinnt (Retrieval-
Adapter in die Gewichte gemischt, EuroBERT-Encoder, 239M Parameter, 15
europaeische Sprachen, Last-Token-Pooling). Seit 7.12.0 ist es die Vorgabe des
Installers bei Neuinstallation (Labortest vom 05.09.2026: Rangqualitaet
gleichauf mit v3, klarere Trennung vom Rauschen, dreifache
Migrationsgeschwindigkeit, halber Speicher); Bestandsinstallationen wechseln
nur ueber die Re-Embedding-Migration im Dashboard. `dimensions`
darf 32, 64, 128, 256, 512 oder 768 sein. Anfrage und Dokument werden ueber die
veroeffentlichten Praefixe `Query: ` und `Document: ` unterschieden; der
Provider verweigert abweichende Praefixe, damit ein kopierter v3-Block (leere
Praefixe) nicht stillschweigend untypisierten Text einbettet.

Beide Jina-Laeufe kappen jeden Text bei `embedding.local.maxTokens` (Vorgabe
512, erlaubt 32 bis 8192). Die ONNX-Laufzeit haelt die Attention fuer die
laengste Karte eines Batches mal Batchgroesse vor und gibt den Speicher nie
zurueck; ohne Kappung brachte ein Batch mit den laengsten Karten den Prozess
auf ueber 30 GB. Wer lange Karten vollstaendig einbetten will, hebt den Wert
bewusst an und rechnet mit dem entsprechenden Arbeitsspeicher.

```json
{
  "embedding": {
    "provider": "local-transformers",
    "dimensions": 768,
    "local": {
      "model": "jinaai/jina-embeddings-v5-text-nano-retrieval",
      "revision": "ac5d898c8d382b17167c33e5c8af644a3519b47d",
      "dimensions": 768,
      "queryPrefix": "Query: ",
      "passagePrefix": "Document: ",
      "cacheDir": "${OPENCLAW_HOME}/models/plur1bus"
    }
  },
  "modelPreparation": {
    "profile": "jina-v5-nano-768",
    "acceptNonCommercialLicense": true
  }
}
```

Provider-Wizard und Installer empfehlen es als erste Option (einheitlicher lokaler
Standard); Jina v5 Nano (CC BY-NC 4.0) und E5 bleiben waehlbar.

Seit der naechsten Version ist `google/embeddinggemma-2` (Apache-2.0, 768
Dimensionen, 8K Kontext, Mean-Pooling) als lokales Embedding gepinnt, ohne
Lizenzbestaetigung. Es ist der Standard fuer **neu angelegte** Stores, die
keinen Provider waehlen (kein `embedding.provider`, noch keine Speicherdaten);
ein Store mit Daten und jede ausdrueckliche Provider-Wahl bleiben unveraendert,
auch ein bloßes `"provider": "local-transformers"` nimmt weiter E5. Ein Wechsel
eines bestehenden Stores laeuft nur ueber die Re-Embedding-Migration
(plan/apply/resume/rollback). `dimensions` darf 768, 512, 256 oder 128 sein
(Matryoshka: gekuerzt und neu normalisiert). Anfrage und Dokument werden ueber
die Prompts `task: search result | query: ` und `title: none | text: `
unterschieden; der Provider verweigert abweichende Prompts. `dtype` waehlt die
gepinnte Praezision (`q8` Standard, `q4`, `fp32`; je eigene Artefakte mit
SHA-256, ein anderer dtype ist ein anderer Vektorraum), `maxTokens` (32 bis 8192,
Standard 512) kappt jeden Text, `maxBatchSize` (1 bis 64, Standard 16) teilt
grosse Batches.

```json
{
  "embedding": {
    "provider": "local-transformers",
    "dimensions": 768,
    "local": {
      "model": "google/embeddinggemma-2",
      "revision": "daa72c51243991dfcaf9f9137d2c573d8f7790c0",
      "dimensions": 768,
      "dtype": "q8",
      "maxTokens": 512,
      "cacheDir": "${OPENCLAW_HOME}/models/plur1bus"
    }
  },
  "modelPreparation": { "profile": "embeddinggemma-2-768" }
}
```

### OpenClaw Embedding-Adapter

Das Plugin registriert über `registerEmbeddingProvider` und `contracts.embeddingProviders` vier
Embedding-Adapter für OpenClaw:
- `plur1bus-embeddinggemma-2`: Lokales EmbeddingGemma 2 (`google/embeddinggemma-2`, Apache-2.0, keine
  Lizenzbestätigung). Standard-Präzision `q8` (alternativ `q4`, `fp32` über `local.dtype` wählbar),
  Standard-Dimension 768d mit Matryoshka-Optionen 128, 256, 512, 768. Empfohlener lokaler Eintrag.
- `plur1bus-openai`: Remote-Adapter für `text-embedding-3-large` (oder konfiguriertes Modell).
- `plur1bus-openai-compatible`: Generischer OpenAI-kompatibler Remote-Adapter.
- `plur1bus-e5-small`: Lokales E5-Small (`intfloat/multilingual-e5-small`, 384d).

Bestehende Stores behalten ihren Adapter unverändert; ein Wechsel auf den neuen Adapter
läuft über den bestehenden Re-Embedding-Pfad (Fingerprint) mit Hinweis auf Dauer und Speicherbedarf.

Der opt-in Test mit dem echten Modell: `PLUR1BUS_REAL_EGEMMA2=1 node --test
tests/embeddinggemma2-real-model.test.js` (laedt rund 346 MB, optional
`PLUR1BUS_REAL_MODEL_CACHE=<dir>`). Alternativ über den Adapter:
`PLUR1BUS_REAL_EGEMMA2=1 node --test tests/openclaw-memory-embedding-adapters.test.js`.

Die Bestaetigung ist kein reiner UI-Hinweis: Ohne sie verweigern sowohl der
aktive Provider als auch Re-Embedding-Probes und der zentrale Artefakt-
Downloader Jina vor Netzwerk- oder Modellzugriff. Vorbereitung, Zielprobe und
der nach einem bestaetigten Switch aktive Provider verwenden exakt dasselbe
aufgeloeste `embedding.local.cacheDir`; ein Remote-Provider darf diesen
zukuenftigen lokalen Cache bereits konfigurieren.

Für BGE gilt ausschließlich der ONNX-Export `woxpas-ai/bge-reranker-v2-m3-onnx`.
Das Quellrepository `BAAI/bge-reranker-v2-m3` ist für diesen Pfad absichtlich
ungültig, weil es keine von Transformers.js ladbare ONNX-Datei veröffentlicht.
Ein Jina-Fehler wechselt nur dann kontrolliert zu BGE, wenn der oben gezeigte
Fallback explizit konfiguriert ist.

### Embedding-Request-Timeout

`embedding.requestTimeoutMs` (Standard 15000) begrenzt jede einzelne Anfrage an
einen OpenAI-kompatiblen Embedding-Provider. Der SDK-Standard von zehn Minuten
ließ eine hängende Anfrage einen Recall bis zum Worker-Timeout blockieren. Der
Provider wiederholt fehlgeschlagene Batches selbst; das SDK wiederholt nicht.

### Bereinigte Einbettung (7.20.10)

Roh speichern, bereinigt einbetten: Neue Erinnerungen (Capture nach dem Turn,
`memory_store`, Store-Merges) behalten ihren Text wörtlich, der Vektor entsteht
aus einer bereinigten Kopie. Die Spalte `embeddingTextMode` hält fest, woraus
der Vektor stammt: `raw` (gespeicherter Text, Bestand), `clean-v1` oder
`clean-v1-nospeaker`. Mit `embedding.cleanText.contextual` kommen die Modi
`clean-v2-contextual[-nospeaker]` und `clean-v2-group-contextual[-nospeaker]`
dazu (siehe unten).

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `embedding.cleanText.enabled` | `boolean` | `true` | Bereinigt einbetten. `false` bettet wie bisher den gespeicherten Text ein (`raw`). |
| `embedding.cleanText.stripSpeaker` | `boolean` | `false` | Auch das Rollenpräfix (`User:`/`Assistant:`) und den Sprecher direkt hinter einem Transkript-Umschlag (`Christian:`) weglassen (`clean-v1-nospeaker`). Bleibt aus, bis gemessen ist. |
| `embedding.cleanText.contextual` | `boolean` | aus (nur bei ausdrücklichem `true`) | Setzt vor den Einbettungstext neuer Erinnerungen einen kurzen Kontextkopf (Gruppentitel, Kopfzeile geteilter Stücke, bis zu zwei vorangehende capture-fähige Nachrichten). Der Kopf wird mit der Zeile gespeichert (`embeddingContextHeader`, Regelversion `embeddingContextVersion`); der gespeicherte Text bleibt wörtlich. Einschalten auf bestehendem Bestand ergibt einen gemischten Index (alte Zeilen ohne Kopf, neue mit), bis neu eingebettet wird. |

Kontextkopf (`embedding.cleanText.contextual`, ab 7.25.3 konsistent): Der Kopf
geht nur in den Vektor ein, nicht in den Zeilentext und nicht in die
Graph-Extraktion. Er steht in `embeddingContextHeader` (Version in
`embeddingContextVersion`, derzeit 1). Das Re-Embedding bei einem Modell- oder
Anbieterwechsel (Generationswechsel) bettet solche Zeilen mit ihrem gespeicherten
Kopf ein. Zeilen mit contextual-Etikett ohne gespeicherten Kopf (geschrieben von
7.24.0 bis 7.25.2) lassen sich nicht rekonstruieren: sie werden beim Re-Embedding
ohne Kopf eingebettet und auf `clean-v1[-nospeaker]` bzw.
`clean-v2-group[-nospeaker]` herabgestuft. `scripts/reembed-clean.mjs
--include-contextual` führt genau diese Herabstufung in place aus; Zeilen mit
gespeichertem Kopf bleiben dabei unberührt. In Gruppen gilt
`clean-v2-group-contextual[-nospeaker]`, sodass der erzeugte Gruppenkopf der Zeile
erkennbar bleibt. Der Kopf enthält nur Text, den der Capture selbst
aufnehmen würde (kein eingespielter Kontext, keine Host-Hüllen, keine Nachrichten
anderer Sitzungen, nichts, was die Regeln als persönlich oder vertraulich
einstufen).

Regelsatz `clean-v1` (lib/embedding-text.js, eingefroren; eine Änderung wird
`clean-v2`): führender Zeitstempel (`[2026-11-24 09:43]`,
`[Tue 2026-11-24 09:43 GMT+1]`), Metadatenblöcke des Hosts
(`Conversation info (untrusted metadata):` mit JSON), Umschlag der
Sprachnachrichten (`[Audio transcript (…)]: "…"`) und Medien-Köpfe
(`[Audio]`, `User text:`, `Transcript:`), Medien- und Anhang-Stummel als ganze
Zeile (`[User schickte audio …]`), Kanal-Köpfe alter Eingangsumschläge
(`[Telegram … id:…]`, nur mit `id:` und nicht als Linktext),
Platzhalterzeilen (`[visible thinking]`, `[visible toolCall: …]`) und
`<think>`-Blöcke, der Talk-Mode-Präfix des Hosts („Talk Mode active. Reply in a
concise, spoken tone.“ samt ElevenLabs- und Unterbrechungszeile; ein
Rollenpräfix davor bleibt), Bühnenanweisungen aus einer festen Wortliste (in eckigen
Klammern wie `[räuspert sich]`, in runden wie `(lacht)` oder `(Pause)` nur in
einem Transkript; nie als Linktext oder direkt hinter einem Bezeichner) und
Füllwörter (ähm, äh, hm, mhm …) nur als eigenes Wort zwischen Leerraum und
Satzzeichen (nicht in URLs, Pfaden, Bezeichnern, nicht als Einheit hinter
einer Zahl, nicht großgeschrieben mitten im Satz). Klammern mit anderem
Inhalt bleiben stehen. Bleibt nur Hülle übrig, wird der Rohtext eingebettet (`raw`).

Die Anfrage des Auto-Recalls verliert nur die Hüllen (Zeitstempel, Metadaten,
Transkript-Umschlag, Talk-Mode-Präfix, Stummel), nicht Füllwörter oder Bühnenanweisungen: Sie
ist kurz und live, und derselbe Anfragevektor sucht auch im Neo-Index, dessen
Vektoren roh bleiben. Rerank, Echo-Prüfung und alle anderen Stufen lesen
weiter die unveränderte Anfrage; `memory_recall`/`memory_search` und der
Messstand betten die Anfrage wie bisher ein.

Bis der Bestand migriert ist, vergleicht die Duplikatprüfung beim Capture
bereinigte neue Vektoren mit rohen alten; einzelne Beinahe-Dubletten können
in dieser Zeit durchrutschen.

**Bestand migrieren** (`scripts/reembed-clean.mjs`, je Agent):

```bash
node scripts/reembed-clean.mjs --agent main --dry-run          # Anzahl, Regeln, Tokens, Kosten, maskierte Beispiele
./scripts/backup-snapshot.sh                                    # bei gestopptem Gateway
node scripts/reembed-clean.mjs --agent main --apply --snapshot ~/.openclaw/.snapshots/plur1bus-YYYYMMDD-HHMMSS
```

Das Skript wählt Zeilen mit `embeddingTextMode = 'raw'` (Standard nur
`status = 'active'`, `--status all` für alle). Ändert die Bereinigung den Text
nicht, stellt es nur den Modus um (kein API-Aufruf); sonst bettet es über den
Embedding-Provider des Plugins neu ein (`--batch-size`, `--min-interval-ms`,
`--max-rows`). Geschrieben werden nur `vector` und `embeddingTextMode`; je
Block prüft es, dass alle anderen Spalten gleich geblieben sind, vor jedem
Schreiben den Median des Kosinus alt/neu über alle Blöcke des Laufs (unter
`--min-cosine`, Standard 0,2, bricht es ab, bevor der Block geschrieben wird:
Vektoren aus einem fremden Raum bei gleicher Dimension, etwa ein falsches
Modell oder ein `OPENAI_BASE_URL` in der Shell; `0` schaltet ab), am Ende
Zeilenzahl und fehlende Vektoren, danach `table.optimize()` (`--no-optimize`
schaltet ab; bei `--max-rows` erst nach dem letzten Teil). Im Produktivpfad verlangt
`--apply` einen gestoppten Gateway, ein ausgeliefertes Plugin ≥ 7.20.10 und
einen Snapshot unter `~/.openclaw/.snapshots` mit denselben LanceDB-Versionen
wie live. Jeder Lauf schreibt `started`/`committed`/`failed` per
`appendDestructiveOpLog` in den Workspace des Agenten; Checkpoint und Bericht
liegen unter `memory/reembed-clean/`. Der Checkpoint entsteht vor dem ersten
Schreibzugriff und hält nach jedem eigenen Schreibzugriff den Versionsstand der
Tabelle fest. Der Stand wird fortgeschrieben, nicht von der Platte übernommen:
vor jedem eigenen Schreibzugriff darf keine unbekannte Versionsdatei
dazugekommen sein, danach genau eine (`update`, `mergeInsert` und `addColumns`
legen je eine an; den Stand nach `table.optimize()` übernimmt das Skript erst
nach der Zeilenprüfung, der Lauf ist dann fertig). Vor jedem Block prüft es
den Gateway erneut. Ein abgebrochener oder gestaffelter Lauf wird mit demselben Aufruf und
demselben Snapshot fortgesetzt, solange live genau diesen Stand hat (live hat
dann mehr Versionen als der Snapshot, alle von diesem Lauf). Hat jemand anderes
geschrieben, mitten im Lauf oder zwischen zwei Teilläufen (Gateway gestartet,
eine Kompaktierung per Cron), oder wurde ein Block hart abgebrochen (SIGKILL,
OOM), bricht das Skript ab, ohne den fremden Stand zu übernehmen: dann bei
gestopptem Gateway einen frischen Snapshot ziehen und mit ihm neu starten, er
wird die neue Basis. Der Gateway bleibt deshalb zwischen Teilläufen gestoppt.
Ctrl-C oder SIGTERM beenden den laufenden Block, schreiben `failed` und den
Checkpoint und beenden den ganzen Lauf: weitere `--agent` werden nicht mehr
begonnen (im Bericht `skipped: interrupted`); ein zweites Signal beendet
sofort. Der Probelauf vom 24.11.2026 (Regeln
dieses Releases): main 1.075 Zeilen neu
(≈ 156.000 Tokens), bernhardine 2.310 (≈ 247.000), heisenberg 19; der Rest
nur Modus. In den 1.075 stecken die 27 Talk-Mode-Zeilen von main (die anderen
Agenten haben keine): ohne den Präfix sind 19 davon kürzer als 30 Zeichen
("Ja", "Normal") und haben im Auto-Recall das Gewicht 0,8.

### Embedding-Dimensionen

Die PLUR1BUS-Operator-Ansicht trennt Embedding- und Reranker-Modelle. Fuer
`text-embedding-3-small` sind 1 bis 1536 Dimensionen und fuer
`text-embedding-3-large` 1 bis 3072 Dimensionen zulaessig; die Ansicht bietet
dafuer bewaehrte Presets und markiert die jeweilige Standardbreite. Das lokale
`intfloat/multilingual-e5-small` liefert fest 384 Dimensionen. Das getrennte
Jina-v3-Embedding unterstuetzt exakt 32/64/128/256/512/768/1024 Dimensionen,
das Jina-v5-Nano-Embedding exakt 32/64/128/256/512/768 und EmbeddingGemma 2 exakt 128/256/512/768.
Der Jina-v2-Reranker und BGE sind Reranker und besitzen keine Memory-
Vektordimension.

Die Auswahl in der externen OpenClaw-Plugin-Registerkarte ist eine lesende
Planungshilfe. Ein Dimensionswechsel wird ausschliesslich ueber den bestaetigten
Re-Embedding-Adminpfad angewendet. Unbekannte OpenAI-kompatible Modelle erhalten
keine erratene Auswahlliste; fuer sie sind eine explizite Dimension und die
Validierung eines real gelieferten Vektors erforderlich. Auch bekannte Modelle
werden vor dem Umschalten durch eine echte Providerantwort validiert.

### Automatische Modellvorbereitung

OpenClaw Config bietet unter `modelPreparation.profile` eine geschlossene
Auswahl aus E5 384d und den sieben Jina-v3-Matryoshka-Profilen. Speichern der
Auswahl startet im Gateway nur Download und SHA-256-Validierung. Fortschritt,
Dateizahl, Revision und Ziel-Fingerprint werden dauerhaft unter dem
PLUR1BUS-State gespeichert und nach einem erneuten Oeffnen der Operator-Seite
weiter angezeigt. Gleichzeitige Anforderungen des aktiven Providers und der
Vorbereitung teilen denselben In-Flight-Download.

```json
{
  "modelPreparation": {
    "profile": "jina-v3-multilingual-256",
    "acceptNonCommercialLicense": true
  }
}
```

Fuer jeden Jina-v3-Embedding-Pfad ist die ausdrueckliche Bestaetigung der
nicht-kommerziellen CC-BY-NC-4.0-Lizenz erforderlich. Ohne sie werden weder
Download noch Inferenz gestartet. Sobald
alle Artefakte gueltig sind, vergleicht PLUR1BUS den Ziel-Fingerprint mit der
aktiven Generation und berechnet lesend Kartenanzahl, Zielgroesse und
Platzbedarf. Eine Abweichung erzeugt nur die Empfehlung fuer
`plur1bus.reembedding.plan`; sie startet weder Kopieren noch Umschalten. Apply
und `ready_to_switch` bleiben zwei getrennte explizite Bestaetigungen. Bei
Fehler, Abbruch oder zu wenig Platz bleibt die aktive Generation unveraendert.

### Gemeinsame Inferenz-Instanz (`localInference`, 7.27.0)

Optionaler Block ohne Wirkung, solange er fehlt (Schema `additionalProperties: false`, wird beim Start gelesen).
`uses.decision` und `uses.embeddingTarget` (`off`, `auto`, `gpu`, `local`, Standard `off`), `uses.mediaEmbedding`
(nur `off`), `endpoints` (höchstens 8: `id`, `baseUrl`, `backend`, `priority`, `model`, `apiKeyEnv` oder
`apiKeyRef`, `timeoutMs`, `maxConcurrent`, `embedding`, `acknowledgeDataEgress`), `embeddingProfiles` (höchstens
4, mit eigenem `artifactSha256`), `local` (`threads`, `slots.chat`, `slots.embedding` mit `run`), `decision.wire`
(`systemone` oder `chat`, experimentell) und `probe`. Geändert wird per CLI `openclaw plur1bus instance …` oder in
der Dashboard-Karte "Lokale Instanz" (nur `operator.admin`), nie per Chat. Einzelheiten: `docs/local-inference.md`,
Sicherheit: `docs/security-local-inference.md`.

### Medienraum (`mediaSpace`, 7.27.0)

Optionaler Block ohne Wirkung, solange er fehlt. Bilder und Sprachnachrichten aus Chats werden in einem eigenen Store je Agent als Vektoren abgelegt. Alle Schlüssel, Betriebsgrenzen und die Reihenfolge der Inbetriebnahme: `docs/media-space.md`. Geändert wird per `openclaw plur1bus media …` (nur `operator.admin`), nie per Chat.

### Re-Embedding (7.27.0)

Wechsel und Neu-Einbetten laufen ueber `plur1bus-reembedding` und die
Dashboard-Karte "Embedding"; es gibt keine neue Config-Option, und ohne
Aufruf aendert sich nichts gegenueber 7.26.1. Beim Umschalten ersetzt PLUR1BUS
nur die Vektorraum-Schluessel des `embedding`-Blocks (`provider`, `model`,
`baseUrl`, `dimensions`, Schluesselreferenzen, `revision`, `normalization`,
`dtype`, `prefixScheme`, `instruction`, `local.model`/`revision`/Praefixe/
`dtype`/`maxTokens`); `requestTimeoutMs`, `encodingFormat`, `cleanText`,
`routes`, `fallback`, `rrfK`, `local.cacheDir` und `local.maxBatchSize` bleiben.
Neo-Vektoren, Link-Index und Semantic Lens gehoeren zum Ablauf. Einzelheiten,
CLI, Kosten und Rueckweg: `docs/reembedding.md`.

---

## HTTP-Reranker, `apiKeyRef` und Host-Egress (Vertrag 1.15.0)

`reranker.provider` kennt neben `local-transformers` die HTTP-Varianten
`cohere`, `jina`, `voyage` und `remote`. Die drei ersten sind Presets mit
Vorgaben, die alle überschreibbar sind; `remote` hat keine Vorgaben.

| Option | Bedeutung |
|---|---|
| `baseUrl` | Basis-URL; Ziel ist `{baseUrl}/rerank`, außer die URL endet schon auf `/rerank`. Vorgaben: `https://api.cohere.com/v2`, `https://api.jina.ai/v1`, `https://api.voyageai.com/v1`; bei `remote` Pflicht. Keine Zugangsdaten in der URL. |
| `protocol` | `cohere`/`jina` (`{model, query, documents, top_n}` → `results`; Cohere, Jina, vLLM, Infinity, LocalAI), `voyage` (`top_k` → `data`), `tei` (`{query, texts}` → `[{index, score}]`). Vorgabe aus dem Preset, bei `remote` `cohere`. |
| `model` | Vorgaben `rerank-v5.0-fast` (seit 7.21.1, vorher `rerank-v3.5`), `jina-reranker-v2-base-multilingual`, `rerank-2.5`; bei `remote` ohne Vorgabe (Server-Standard). |
| `apiKeyRef` / `apiKeyEnv` / `apiKey` | Schlüsselquelle, Reihenfolge wie genannt, danach `COHERE_API_KEY`/`JINA_API_KEY`/`VOYAGE_API_KEY`. `remote` darf ohne Schlüssel laufen. |
| `maxDocuments` / `maxRequestBytes` / `maxResponseBytes` | Grenzen pro Aufruf, Vorgaben 1000 / 4 MiB / 1 MiB. |

`enabled: true` bleibt nötig. Antworten werden geprüft und auf
`[{index, relevance_score}]` normalisiert. Ein Fehler führt nie still zu einem
anderen Modell: ohne `fallbackProvider: "local-transformers"` läuft der Recall
ungerankt weiter.

`apiKeyRef` gibt es zusätzlich bei `embedding`, `embedding.routes[].provider`
und den Feature-LLM-Overrides (`merging`, `schicht15`, `skillMiner`,
`criticalPush`, `emotion.t3`). Der Wert ist ein Name im Secret-Store des Hosts
(`HostServices.secrets.resolve(ref, purpose)`), nie der Schlüssel selbst. Ohne
Store oder bei fehlgeschlagener Auflösung bricht der Provider ab, ohne eine
Anfrage zu senden. Embedding und Reranker halten einen aufgelösten Schlüssel
höchstens 60 s und verwerfen ihn bei HTTP 401/403; LLM-Aufrufe lösen ihn bei
jedem Aufruf neu auf. OpenClaw bietet keinen solchen Store.

Übergibt der Host `HostServices.fetch`, laufen alle ausgehenden Anfragen der
Engine darüber (Embedding, Reranker, eigene LLM-Aufrufe, Webhooks,
Modell-Downloads); sonst gilt das globale `fetch` wie bisher.

---

## Träume in OpenClaws Traumseite (7.7.0)

OpenClaws Control UI zeigt unter Einstellungen → Memory → Dreams das Tagebuch
`DREAMS.md` aus dem Workspace des Agenten. PLUR1BUS schreibt seine
Traumerzählungen (Light- und REM-Traum) seit 7.7.0 in genau diese Datei, im
Eintragsformat des Hosts und innerhalb des vom Host verwalteten Blocks. Nur
Träume aus der privaten Agentenpartition landen dort; geteilte Workspace- oder
Nutzerpartitionen nie.

```json
{
  "dreaming": { "narrative": { "diary": true } }
}
```

`dreaming.narrative.diary` steht standardmässig auf `true`. Die Zeitangabe
folgt `timezone` aus der Plugin-Konfiguration. Derselbe Traum wird nicht
zweimal eingetragen; ein Fehlschlag beim Schreiben bricht den Traum nicht ab.

`dreaming.narrative.diaryFromUserChats` (Standard `false`, 7.18.15) lässt
Light-Träume aus dem Chat mit einem identifizierten Nutzer (`scope: "user"`)
ins Tagebuch. Nur für Agenten mit genau einem Besitzer: `DREAMS.md` liegt im
Workspace des Agenten.

Damit das Tagebuch einen Autor hat, sollte das verwaltete Träumen des Hosts aus
sein. Der Host liest diesen Schalter aus dem Eintrag des Memory-Slot-Besitzers,
also `plugins.entries.memory-lancedb-namespaced.config.dreaming.enabled: false`.
Das Flag unter `memory-core` ist bei fremdem Slot-Besitzer wirkungslos; das
wurde am 04.09.2026 live geprüft.

PLUR1BUS registriert ausserdem die Speicher-Laufzeit, die der Host vom Besitzer
des Memory-Slots erwartet. Damit zeigen Übersicht und Szene derselben Seite
Anbieter, Modell und Embedding-Zustand von PLUR1BUS statt „memory plugin
unavailable", und die Speichersuche des Hosts läuft über PLUR1BUS' eigene
Recall-Pipeline, beschränkt auf die private Partition des Agenten. Die Zähler
unter „Erweitert" und die Phasen-Chips bleiben memory-core vorbehalten; dafür
gibt es keine öffentliche Schnittstelle.

## Schalter im Operator-Dashboard (7.6.0)

Der PLUR1BUS-Reiter in OpenClaws Control UI ist standardmaessig rein lesend.
`controlUi.writeActions` hebt das gezielt auf:

| Wert | Wirkung |
| --- | --- |
| `off` (Standard) | Die Seite aendert nichts und fordert nur `operator.read` an. |
| `reranker` | Die Reranking-Wahl ist von der Seite aus umschaltbar. |
| `all` | Zusaetzlich Modellwahl pro Agent und LLM-Aufgabe, Embedding-Zielprofil, die Schritte der Re-Embedding-Migration und der Compact-Knopf je Partition (7.8.0). |

```json
{
  "controlUi": { "writeActions": "reranker" }
}
```

Alles ausser `off` gibt dem Reiter `operator.write`; nur Operatoren mit diesem
Recht bekommen ihn dann ueberhaupt angezeigt. Jede Aenderung braucht ein
einmaliges Formular-Token aus genau dem Seitenaufruf, in dem geklickt wurde,
weil das vom Host gesetzte Reiter-Cookie `SameSite=None` ist. Ohne OpenClaws
Config-Mutations-Faehigkeit bleibt die Seite lesend, unabhaengig vom Wert.

OpenClaw bettet den Reiter als Iframe mit `sandbox="allow-scripts"` ein, ohne
`allow-forms`; der Browser blockiert dort jede native Formularabgabe. Seit
7.8.1 traegt eine schreibfaehige Seite deshalb ein nonce-gebundenes Skript,
das den Klick auf den Absende-Knopf abfaengt (das `submit`-Ereignis feuert im
Sandbox-Frame nie) und die Aktion per `fetch` als GET mit dem Einmal-Token im
Query abschickt (der Host nimmt das Reiter-Cookie nur fuer GET an, ein POST
aus dem Frame bekommt 401); danach laedt die Seite sich selbst neu und zeigt
das Ergebnis als Banner. Ohne `via=fetch` oder ohne Token rendert ein GET nur
die Seite. Die CSP nennt als `connect-src` genau den Host, von dem die Seite
kam. Eine lesende Seite bleibt ohne Skript.

Die Karte „Obsidian Target" zeigt seit 7.8.5 die Zahl der konfigurierten
Ziele und zaehlt ein konfiguriertes Ziel bei
`obsidianBridge.requireVaultPathConfirmation: false` als „ready", weil die
Bridge dann ohne Quittung handelt. Kandidaten werden ohne konfigurierte Liste
in allen `workspace*`-Verzeichnissen unter dem OpenClaw-Home gesucht. Vaults
kennt die Bridge nur ueber `obsidianBridge.workspaces` (Eintraege mit `id`,
`agentId`, `path`) oder `vaultPath`; der Standard ist eine leere Liste.

Die Reranker-Wahl ist eine reine Laufzeitentscheidung ohne Datenwanderung:
lokal BGE, lokal JinaAI (beide ohne Schluessel), Cohere (nur wenn ein
Schluessel hinterlegt ist) oder aus. Das Embedding-Ziel wird dagegen nur
vorbereitet; der eigentliche Wechsel laeuft ueber die bestehende Migration mit
Probelauf, Kopie und getrenntem Umschalten. Das Bestaetigungs-Token dieser
Migration bleibt im Gateway und erscheint nie im Browser.

Seit 7.8.0 steht bei `all` hinter jeder privaten Partition unter „Cards by
agent" ein Knopf **Compact**. Er startet LanceDBs Fragment-Kompaktierung
(`table.optimize()`) fuer genau diese Partition: Jeder Schreibvorgang legt ein
neues Fragment an, ohne Kompaktierung wachsen tausende kleine Dateien und
Voll-Scans werden um Groessenordnungen langsamer. Es laeuft immer nur eine
Kompaktierung; sie arbeitet im Hintergrund mit dem Zehn-Minuten-Budget des
Adapters, die Zeile zeigt „compacting…" und danach das Ergebnis. Angenommen
werden nur Partitionen, die der Health-Scan selbst gelistet hat. Der naechste
Health-Scan zeigt den neuen Speicherstand.

## Health-Überwachung im Dashboard (7.18.0)

Unter **Memory Health** zeigt der Reiter zwei Karten, die der LanceDB-Scan nicht sieht:

- **LLM failures (24 h)** — fehlgeschlagene Hintergrund-LLM-Aufrufe des Plugins im Gateway-Prozess seit dem letzten Gateway-Start bzw. Plugin-Reload (höchstens 24 h; Feature-Crons, die als eigener Prozess laufen, zählen nicht), je Feature, Agent und Fehlerkategorie (`unavailable`, `denied`, `auth`, `timeout` …). Status `degraded`, sobald ein Feature dreimal auf dieselbe Art scheitert; `timeout` und `aborted` zählen dafür nicht, weil sie unter Last normal sind. Den Originaltext eines Fehlers zeigt die Karte nie; dafür gibt es `llmRouter.errorDiagnostics`.
- **Gateway signals (24 h)** — gezählt aus dem OpenClaw-Gateway-Log:

| Signal | Bedeutung | Status |
|---|---|---|
| Agent database cleanup failed | Eine Agent-DB-Ressource ließ sich nicht schließen; danach scheitert jeder Turn aller Agenten bis zum Neustart (openclaw#157325). | `failed`, wenn jünger als 15 min, sonst `degraded` |
| Channel ingress adoption stalled | Eine eingehende Nachricht hing 300 s in der Annahme (openclaw#142116). | `degraded` |
| Turn completed without a reply payload | Ein Turn endete ohne zustellbare Antwort (`cause=completed`); die `skipped:*`-Ursachen zählen nicht. | `degraded` |
| Gateway memory pressure critical | OpenClaws eigene Speicherdiagnose meldet `level=critical` wegen der absoluten RSS-Schwelle (`reason=rss_threshold`). `reason=rss_growth` zählt nicht: Das feuert nach jedem Neustart beim Aufwärmen. | `degraded` |

```json
{
  "healthWatch": {
    "gatewayLog": true,
    "gatewayLogDir": "/tmp/openclaw"
  }
}
```

- `gatewayLog` (Standard `true`): `false` schaltet das Lesen des Gateway-Logs ab; die Karte zeigt dann `unavailable`.
- `gatewayLogDir`: Verzeichnis mit OpenClaws rollierenden `openclaw-YYYY-MM-DD.log`. Ohne Angabe das Verzeichnis von `logging.file`, sonst `/tmp/openclaw`. Ist `logging.file` eine feste Datei ohne Datum, wird genau diese gelesen.

Gelesen wird nur das Ende der Logs von heute und gestern (höchstens 8 MiB je Datei; mehrere Zeilen desselben Signals in derselben Sekunde zählen als ein Ereignis), höchstens einmal pro Minute und nur, wenn jemand den Reiter öffnet — kein Timer. Ins Dashboard gelangen nur Zähler, Kategorien und Zeitpunkte, nie eine Logzeile oder ein Pfad.

## Nachbearbeitung vom Turn abkoppeln (7.18.3)

`runtime.detachPostTurnWork` (Standard `false`) ist ein Workaround für openclaw/openclaw#162941. OpenClaw reicht die Identität eines Turns per `AsyncLocalStorage` an alle asynchronen Folgeaufrufe weiter. Die Nachbearbeitung, die PLUR1BUS nach `agent_end` einreiht (Capture, Episoden, Gesprächserkenntnisse, Light Dream), läuft erst nach dem Turn — dessen Identität ist dann widerrufen, und Plugin-LLM-Aufrufe scheitern mit `LLM_COMPLETION_NOT_AUTHORIZED` (im Dashboard: Ursache „turn authority already expired“).

Mit `true` läuft diese Arbeit in einem Snapshot, der bei der Plugin-Registrierung genommen wird. Ein Snapshot stellt alle Host-Kontexte jenes Moments wieder her, nicht nur die Turn-Identität; deshalb ist der Schalter standardmäßig aus und sollte nach dem Einschalten ein paar Turns lang beobachtet werden. Wirkt nach einem Gateway-Neustart.

## Light-Traum und Episoden nach dem Turn (7.18.14)

`runtime.deferPostTurnLlm` reiht Light-Traum und Episoden-Extraktion nach `agent_end` in eine Dateischlange ein. In der Engine ist der Standard `false` (inline, inklusive `jobs.run("light-dream")`). Unter OpenClaw setzt der Adapter `true` und plant den Cron `post-turn-refine` (alle 20 Minuten, FIFO je Agent), weil Plugin-LLM-Aufrufe nach dem Turn sonst abgelehnt werden. Fehlt die Planung (`capabilities.postTurnRefineScheduled`), fällt die Engine auf den Inline-Pfad zurück.

## Registrierungen nachverfolgen (7.18.5)

`runtime.traceRegistrations` (Standard `false`) ist eine Diagnose für openclaw/openclaw#163029. OpenClaw 2026.9.7 lädt das Plugin nach einem Gateway-Start in Wellen mitten im Turn neu, jede Neuladung blockiert den Gateway 40–70 s. Mit `true` schreibt jede Registrierung eine Warnung `register trace #N (uptime …, … after previous)` mit dem Aufruf-Stack ins Gateway-Log. Die Nummer zählt je Prozess, auch über Neuladungen hinweg. Der Stack enthält Dateipfade des Hosts; vor dem Teilen kürzen. Wirkt nach einem Gateway-Neustart; nach dem Einfangen wieder ausschalten.

## Skill Miner: Lernen und Erweiterungen (7.18.31)

Der Miner vergleicht neue Vorschläge mit den Skills desselben Agenten und
Besitzbereichs. Ein vorhandener Arbeitsablauf kann eine versionierte Erweiterung
erhalten. Die Erweiterung wird an den aktuellen Inhalt angehängt; manuelle
Ergänzungen bleiben erhalten. Der OpenClaw Workshop prüft den Stand der Zieldatei
und die freigegebene Entwurfsversion. Bei gleichzeitigen Änderungen wird die
Übernahme abgebrochen. Der Workshop kann dabei Frontmatter und Zeilenumbrüche
normalisieren.

Erweiterungen folgen denselben Freigaberegeln wie neue Skills. Erst nach einer
erfolgreichen Aktivierung wird die frühere Version als ersetzt markiert; sie
bleibt im lokalen Verlauf. Eine abgelehnte Erweiterung sperrt nicht den gesamten
aktiven Skill. Ausdrücklich abgelehnte neue Skills bleiben gesperrt.

Technische Modellfehler und ungültige Antworten zählen als `extractionFailures`
und werden nicht als Ablehnung gespeichert. Echte negative Entscheidungen gelten
höchstens sieben Tage. Geänderte Evidenz, Modelle, Regeln oder Skills führen zu
einer neuen Prüfung. Pro Lauf und Besitzbereich sind höchstens
`min(8, max(1, maxPerRun))` Extraktionsaufrufe erlaubt. Das bestehende
Vorschlagslimit `maxPerRun` bleibt zusätzlich wirksam. Der Bericht enthält
`llmCalls`, `extractionBudgetExhausted` und `skippedKnownCluster`.

Fokussierte Themengruppen ergänzen die bisherige Bündelung, damit große gemischte
Gruppen kleinere Fachthemen nicht verdecken. Die Vertrauens- und Zugriffsfilter
bleiben bestehen. Historische Rechtsgespräche können einen Recherche- und
Prüfablauf begründen; sie ersetzen keine Prüfung der aktuellen Rechtslage.

## Skill Miner: Auto-Apply und Freigabe im Dashboard (7.12.48)

Der Skill Miner läuft wöchentlich je Agent, bündelt belastbare Erinnerungen
der letzten 30 Tage nach gemeinsamen Stichworten und lässt das Modell daraus
wiederkehrende Abläufe als Skill formulieren (Titel, Beschreibung, Nutzen,
Anleitung, Beispiele). Jeder Fund landet als Entwurf im OpenClaw Skill
Workshop.

| Schlüssel | Typ | Default | Wirkung |
| --- | --- | --- | --- |
| `skillMiner.autoApply` | `"host" \| "on" \| "off"` | `"host"` | `host` folgt `plugins.entries["skill-workshop"].config.autonomous.mode` des Hosts (Fallback `skills.workshop.autonomous.mode`; ungesetzt/unbekannt → fail-closed `propose`; nur explizites `auto` wendet zulässige Direktchat-Evidenz automatisch an). Anzeige und Auto-Apply sind getrennt: Das Dashboard zeigt den wirksamen Modus des Hosts (ohne Eintrag `auto`, ohne Legacy-Schlüssel, ohne lesbare Config `unknown`), Auto-Apply bleibt davon unberührt fail-closed (`hostSkillWorkshopEffectiveMode` für die Anzeige, `hostSkillWorkshopMode` nur für Auto-Apply; Details in `docs/skill-workshop-sync.md`). `on` wendet zulässige Direktchat-Evidenz an, `off` wartet immer auf Freigabe. |
| `skillMiner.autoApplyEvidence` | `"reviewed" \| "direct-repeated"` | `"reviewed"` | Evidenzstufe für unbeaufsichtigtes Auto-Apply. `reviewed` (Default, fail-closed) verlangt `corroborated`/`trusted`-Direktchat-Belege. `direct-repeated` (explizites Opt-in) erlaubt zusätzlich mindestens zwei unabhängige, widerspruchsfreie, unbefleckte 1:1-DM-Nutzerbelege (`observed`); Gruppen-, Kanal-, Nicht-DM-, Nicht-Nutzer-, Alt- oder Injection-Belege bleiben immer gesperrt. |
| `skillMiner.autoApplyMinConfidence` | `number \| null` (0 bis 1) | aus (`null`) | Option. Auto-Apply wendet nur an, wenn die Konfidenz des Vorschlags mindestens so hoch ist, zusätzlich zur Belegregel (UND). Fehlende Konfidenz gilt als unter der Schwelle; ungültige Werte schalten sie aus. Eine Freigabe durch einen Menschen ignoriert sie. Geschützte Einstellung. |
| `skillMiner.hostSync.enabled` | boolean | `false` | Option. Liest Änderungsfeed und Liste des OpenClaw Skill Workshops, zeigt Host-Zustand, Ereignisse und fremde Entwürfe im Dashboard und in Telegram und schaltet „Wiederherstellen und freigeben“ sowie Übernehmen/Verwerfen fremder Entwürfe frei (nur Admin). Ohne den Schalter keine zusätzlichen Host-Aufrufe. Siehe `docs/skill-workshop-sync.md`. Der Schema-Default bleibt `false`; „PLUR1BUS führt“ (Modus `propose` plus dieser Schalter) wird nur auf eine Nutzeraktion gesetzt (Installer, `/plur1bus setup skills`, Dashboard-Knopf), siehe Abschnitt „Default: PLUR1BUS leads“ dort. |
| `skillMiner.hostSync.minRefreshSeconds` | number (30 bis 3600) | `300` | Mindestabstand zwischen zwei Host-Runden des Abgleichs. Es gibt keinen eigenen Timer. |

Angewandt wird über denselben Weg wie eine manuelle Freigabe: Workshop-Entwurf
prüfen, hash-gebunden anwenden, Belegerinnerungen auf `corroborated` heben.
Schlägt das fehl, bleibt der Vorschlag offen; der Lauf zählt `autoApplied` und
`autoApplyFailed` in `skill-miner-report.jsonl`.

Im PLUR1BUS-Reiter zeigt der Abschnitt **Mined Skills** alle offenen und
aktiven geminten Skills, gruppiert nach Workspace und Agent, mit Beleglage,
Konfidenz, Nutzen und der Anleitung, der der Agent folgen würde. Mit
`controlUi.writeActions: "all"` gibt es je Karte:

- **Approve**: Entwurf im Workshop anwenden, Belege bestätigen.
- **Decline**: Entwurf ablehnen, Name für künftiges Mining sperren.
- **Withdraw**: bereits angewandten Skill entfernen (Workshop-Verzeichnis des
  Skills wird gelöscht), Name sperren.

Der Miner läuft **jede Nacht um 05:00** (je Agent +15 min), also nach dem
Speicher-Management: Konsolidierung 04:00–04:30, Persona-Evolution
04:15–04:25, GC 04:45, auto-accept-stale (Verfall offener Criticals nach 24 h) 04:50–04:54. Er bewertet damit genau
die Erinnerungen, die diese Jobs zuvor angefasst haben.

Bis 7.12.49 lief er wöchentlich. Weil jeder Lauf bei `maxPerRun` gedeckelt ist
und zuletzt genau dort endete, brauchte der Rückstau qualifizierter Cluster
Wochen. Damit nächtliche Läufe nicht dieselben Modellaufrufe wiederholen,
merkt sich der Miner je Partition den Fingerabdruck eines Clusters, das nichts
ergeben hat (zu geringe Konfidenz oder gesperrter Name): die exakte Menge
seiner Erinnerungs-IDs. Kommt eine Erinnerung hinzu, wird das Cluster erneut
geprüft. Höchstens 300 Einträge in `run-state.json`, Zähler
`skippedKnownCluster` im Bericht. Die Sperre gegen doppelte Auslöser liegt bei
20 Stunden.

Vorschlägen aus Läufen vor 7.12.48 fehlt der Nutzen-Satz. Er lässt sich
nachtragen:

```bash
openclaw plur1bus-command --agent <id> --session <key> "/plur1bus internal skill-benefit-backfill"
```

Das holt je Vorschlag ohne `benefit` einen Satz vom Modell (höchstens 25 je
Lauf, optional `… skill-benefit-backfill 50`) und schreibt ihn ins Ledger. Der
Workshop-Entwurf bleibt unverändert, weil sein Text an den Revisions-Hash
gebunden ist, den die Freigabe prüft.

Vorschläge aus der Zeit vor der Workshop-Anbindung haben keine Bindung und
lassen sich nur ablehnen. Das Vorschlags-Ledger liegt je ACL-Partition unter
`_neo/workspaces/acl-owner-v1_…/.adaptive-learning/skill-proposals.jsonl`;
auch `/plur1bus skills …` liest seit 7.12.48 dort.

## B13 Shared-Memory-Routen und Hook-Grenze

Shared-Memory ist keine Konfigurations-Abkürzung für Namespace-Reads.
`/share <id>` erzeugt nach gebundener Bestätigung eine Workspace-Kopie;
`/share <id> --user` erzeugt eine User-Kopie. Eine Karte wird **copy, never
move** behandelt. Physische, nicht aus Eingaben abgeleitete Routen sind maximal
64 Zeichen und enden auf `.plur1bus-shared/workspaces/w-<62hex>` beziehungsweise
`.plur1bus-shared/users/u-<62hex>`. Workspace-Aliase werden konfliktablehnend
kanonisiert; es gibt keine versteckte Priorität. Der Zugriff bindet Kanal,
Account und User; autorisierte Shared-Recall-Quellen sind additiv und nach
kanonischem Origin dedupliziert.

Automatische User-Shared-Recall im OpenClaw-Prompt-Hook existiert nur bei
`autoRecall: true` und nur mit account-tragendem Session-Key, exaktem
Host-Run-Ticket oder konservativer default-only Account-Topologie. Native und
Slash-Kommandos minten absichtlich kein Route-Ticket, weil sie den Prompt-Hook
nicht erreichen. Bei mehrdeutigen named/multi-account Main/Group/Channel-Turns
entfällt nur die optionale User-Shared-Quelle; `/memory`, `/share --user` und
Tools nutzen weiterhin den vom Host gelieferten Account. Ein Session-last-route
Wert ist kein turn-gebundener Account-Nachweis.

Alte `workspace_shared`-Zeilen werden nicht neu gedeutet: workspace_shared
legacy rows are not reinterpreted. Nur der destruktiv autorisierte,
initialisierte Runtime-Befehl `/plur1bus migrate-legacy-shared` kann sie nach
Dry-run mit `--apply` kopieren. `--cursor <token>` ist opak und nur für den
passenden Dry-run/Quellversions-Stand gültig. Pro Lauf gelten 250 Zeilen,
4 MiB, 100 Provider-Aufrufe und 60 Sekunden; Version-/Modus-/Bindungsfehler,
Timeout oder unklare Commits brechen ab und verlangen Fortsetzung oder Neustart.
Es gibt keinen separaten DB-, Config- oder Credential-Bootstrap. Multi-Namespace,
Neo/Obsidian-Aliase, Semantic Lens, CRR, OpenClaw default LLM und per-agent
credentials ändern sich dadurch nicht.

---

## Halbwertszeit (Typbasiert)

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `halfLifeDaysMap` | `object` | siehe unten | Typ-spezifische Halbwertszeiten in Tagen |

### Defaults von `halfLifeDaysMap`

```json
{
  "transient": 60,
  "episodic": 180,
  "longContext": 600,
  "project": 600
}
```

- **`transient`** (60 d): Kurzlebige Beobachtungen, Tool-Ausgaben, flüchtige Hinweise
- **`episodic`** (180 d): Episodische Erinnerungen, Session-Zusammenfassungen
- **`longContext`** / **`project`** (600 d): Langfristiges Wissen, Projekt-Setups, Behavior Cards

> Alte, globale `halfLifeDays`-Werte bleiben erhalten, werden aber nur als Fallback verwendet, wenn kein Typ-Mapping existiert.

### Blitzlicht-Kodierung (`memoryDynamics.flashbulbEncoding`)

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `memoryDynamics.flashbulbEncoding` | `boolean` | `false` | Blitzlicht-Kodierung scharf schalten: `memoryStrength` auf 0.95, Halbwertszeit-Boden auf 3650 Tage (statt 90) — der Refine-Pfad markiert zusätzlich `memoryClass: "flashbulb"`. Für Phase 3 vorgesehen, nach einem Pilotlauf, der die 0,70-Schwelle an einer echten Importance-Verteilung kalibriert. Default aus hält den Deploy auf beiden Aufrufstellen verhaltensneutral. |

---

## Embedding-Cache

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `runtime.embeddingCacheEnabled` | `boolean` | `true` | LRU-Cache für Embedding-Vektoren aktivieren (seit v6.2.1 aktiv verdrahtet). |
| `runtime.embeddingCacheMaxEntries` | `number` | `128` | Maximale Anzahl im Memory-Cache; Legacy-Alias ist `embeddingCacheMaxEntries`. |
| `runtime.embeddingCacheTtlMs` | `number` | `300000` | TTL eines Cache-Eintrags in Millisekunden (5 Minuten). |
| `runtime.embeddingCachePersist` | `boolean` | `false` | SQLite-Persistenz nach `embeddingCacheScope` (`agent`/`shared`) aktivieren. |
| `runtime.embeddingCachePersistDebug` | `boolean` | `false` | Persistenz-Debugs im Logger aktivieren. |
| `runtime.embeddingCacheCoalesce` | `boolean` | `true` | Identische Anfragen deduplizieren (ein Call statt N Calls). |
| `runtime.embeddingCacheMetrics` | `boolean` | `false` | Metriken für Hits, Misses, Persist-Hits und Coalescing emitten. |
| `runtime.embeddingCacheScope` | `"agent" \| "shared"` | `"agent"` | Scope-Kennung für den Cache-Key. `shared` teilt Cache-Scope pro Plugin. |
| `runtime.embeddingCacheMaxBytes` | `number` | `1073741824` (`agent`) / `5368709120` (`shared`) | Maximale persistente Speichergröße (Soft-Limit bei 90 %). |

### Verhalten

- Der Cache-Key ist `provider + model + dimensions + scopeId + cacheVersion + sha256(normalizedText)`.
- Treffer vermeiden wiederholte Embedding-Anfragen und beschleunigen den Recall-Hot-Path typischerweise deutlich.
- Bei Cache-Miss wird der Embedding-Provider wie gewohnt aufgerufen; Ergebnis wird per Request-Coalescing in den LRU-Cache geschrieben.
- Mit aktivierter Persistenz wird der Cache zusätzlich nach `embeddingCacheScope` in SQLite (`embedding-cache-v2/*.db`) gespeichert; bei hartem Byte-Limit wird auf Soft-Limit-Backoff umgeschaltet.
- Bei Plugin-Neustart bleibt der persistente Teil erhalten; der Memory-Teil wird neu aufgebaut.

---

## LLM-Result-Cache

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `runtime.llmResultCacheEnabled` | `boolean` | `true` | Exakten Ergebnis-Cache für deterministische interne LLM-Transformationen aktivieren. |
| `runtime.llmResultCacheTtlMs` | `number` | `86400000` | Absolute TTL eines Eintrags in Millisekunden (24 h); wird auf 60 s–7 d geclampet. |
| `runtime.llmResultCacheMaxEntries` | `number` | `256` | Maximale Anzahl Einträge im Memory-Cache; Obergrenze 10.000 (Clamp mit Warnung). |
| `runtime.llmResultCachePersist` | `boolean` | `false` | SQLite-Persistenz aktivieren (benötigt Node ≥ 22.22 für `node:sqlite`; sonst Memory-only). |
| `runtime.llmResultCacheMaxBytes` | `number` | `67108864` | Maximale persistente Speichergröße (Soft-Limit bei 90 %); Obergrenze 1 GiB (Clamp mit Warnung). |
| `runtime.llmResultCacheMetrics` | `boolean` | `true` | Metriken für Hits, Misses, Persist-Hits und vermiedene Tokens emittieren (sichtbar in `/state`). |

### Verhalten

- Es werden ausschließlich exakte, agent-scoped Ergebnisse einer Allowlist deterministischer interner Transformationen gecacht (Capture-/Recall-Zusammenfassungen, Merge- und Konflikt-Entscheidungen, Emotions-, Episoden-, Skill- und REM-Analysen, KNOWLEDGE-Updates). Hauptchat, Critical-Classifier, Dream-Narrative und andere nicht-deterministische Pfade bleiben immer live.
- Der Cache-Key ist ein SHA-256 über Version, Purpose, Scope, Endpoint, Credential-Hash, Modell, Messages und Generierungsoptionen; Prompts, Credentials und Header fließen nur gehasht ein und werden nie persistiert.
- Die Persistenz speichert Antworttexte im Klartext unter `llm-result-cache-v1/{agentId}.db` (Verzeichnis `0o700`, Datei `0o600`) — daher Opt-in.
- Fehler, leere Antworten und invalide JSON-Mode-Ergebnisse werden nie gecacht; Cache-Defekte fallen immer auf Live-Calls zurück (Fail-open).
- Die integrierten Call-Sites senden `temperature: 0`; seit diesem Feature reicht `lib/llm-call.js` `temperature` auch tatsächlich an den Provider durch (vorher wurde der Wert ignoriert).

---

## LanceDB-Fragment-Kompaktierung (`runtime.lancedbCompaction`)

Jedes `add()`/`update()` schreibt ein neues LanceDB-Fragment. Bisher lief `optimize()` nur im nächtlichen `dailyConsolidation.lancedbOptimize`-Job, der standardmäßig aus ist — ohne ihn wuchsen Capture- und Recall-Latenz mit jedem weiteren Turn. Seit E5 zählt ein eigener Kompaktierer die Schreibzugriffe je Agent und stößt `optimizeTable` an, sobald die Fragmentzahl die Schwelle erreicht — unabhängig vom nächtlichen Job.

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `runtime.lancedbCompaction.enabled` | `boolean` | `true` | Kompaktierung aktivieren. **Einziger Aus-Schalter** — `dailyConsolidation.lancedbOptimize.enabled` steuert ausschließlich den nächtlichen Job und schaltet diese Kompaktierung nicht ab (und umgekehrt). |
| `runtime.lancedbCompaction.fragmentThreshold` | `integer` | `64` | Fragmentzahl je Agent-Tabelle, ab der `optimizeTable` läuft (Minimum 8). |
| `runtime.lancedbCompaction.checkEveryWrites` | `integer` | `16` | Nach so vielen Schreibzugriffen wird die Fragmentzahl geprüft (Minimum 1). |
| `runtime.lancedbCompaction.checkIntervalMs` | `integer` | `600000` | Zusätzliche Prüfung per Timer, alle 10 Minuten (Minimum 60000). |
| `runtime.lancedbCompaction.timeoutMs` | `integer` | `60000` | Timeout eines einzelnen `optimize()`-Laufs (Minimum 10000). |
| `runtime.lancedbCompaction.crossProcessLock` | `boolean` | `true` | Beratende Sperrdatei je Tabelle (`_optimize/.locks/<agent>.lock`) um jeden Optimize, damit externe Skripte nicht gleichzeitig dieselbe Tabelle umschreiben. `false` stellt die reine Prozess-Sperre wieder her. Siehe [lancedb-maintenance-locking.md](lancedb-maintenance-locking.md). |

### Verhalten

- **Standardmäßig aktiv auf jedem Host, auch OpenClaw** (Owner-Entscheidung 2026-09-27).
- Ohne verfügbare `table.stats()` (keine Tabelle, fehlgeschlagener oder abgelaufener Stats-Read) zählt der Kompaktierer ersatzweise die Schreibzugriffe seit der letzten Kompaktierung als Fragment-Schätzung — er prüft und kompaktiert also auch dann.
- Ein Prozess-weiter Optimize-Lock (einer je Tabellenpfad) serialisiert diesen Kompaktierer, weitere Engines im selben Prozess, `dailyConsolidation` und den Dashboard-Runner: Der Kompaktierer überspringt statt zu warten, wenn eine Tabelle schon optimiert wird; `dailyConsolidation` und das Dashboard warten stattdessen in FIFO-Reihenfolge.
- Die Sperre bleibt gehalten, bis ein per Zeitlimit abgebrochenes, nativ weiterlaufendes `optimize()` tatsächlich beendet ist; ein zweites Optimize überlappt es nie.
- Seit 7.25.3 gilt zusätzlich eine prozessübergreifende, beratende Sperrdatei je Tabelle. Hält ein anderer lebender Prozess sie (z. B. `scripts/maintain-lancedb.mjs --apply` oder ein eigenes Cron-Skript), überspringt der Kompaktierer mit einer Warnung; Details und das Protokoll für eigene Skripte in [lancedb-maintenance-locking.md](lancedb-maintenance-locking.md).
- Jede erfolgreiche Kompaktierung schreibt eine Info-Zeile (`plur1bus-compaction: compacted '<agent>' in <ms> ms (fragments <vorher> -> <nachher>)`).
- Erreicht nur die pro-Agent-Tabelle (`memories`), dieselbe, die `dailyConsolidation.lancedbOptimize` bereits abdeckt — geteilte Pools und explizit zusätzliche Namespaces kompaktiert weder dieser Kompaktierer noch `dailyConsolidation`.
- **Bekanntes Restrisiko:** Ein zeitgesteuertes Aufräumen (`cleanupOlderThan` hier, ebenso bei `dailyConsolidation`s eigenem Optimize) kann Versionen löschen, die älter als das Retention-Fenster sind, während ein lang laufender Lesevorgang noch darauf zugreift — dasselbe Risiko, das `dailyConsolidation`s Optimize bereits vor E5 trug; E5 führt es nicht neu ein und behebt es nicht.

---

## Schalter und Entscheidungen im Reiter

Mit `controlUi.writeActions: "all"` trägt jede Feature-Karte ihren Schalter
und die Betriebsentscheidungen, die zu ihr gehören — eine Zeile je
Einstellung mit Auswahl- oder Zahlenfeld. Was angeboten wird, steht als
geschlossene Liste in `lib/dashboard-settings.js`; die Seite kann nichts
schreiben, was dort nicht steht, gleich was ein Formular behauptet.

| Karte | Einstellungen |
| --- | --- |
| jede Feature-Karte | der Feature-Schalter (`<feature>.enabled` bzw. `autoCapture`, `autoRecall`) |
| Recall | `recall.candidateTopK`, `recall.maxPromptMemories`, `recall.supersession.timeoutMs` (10–2.000 ms, Vorgabe 150), `recall.supersession.mode` (`off`, `shadow`, `on`) |
| Knowledge Promotion | `schicht15.maxPromotionsPerRun` |
| Skill Miner | `skillMiner.autoApply` |
| Merging | `merging.autoApply` |
| Garbage Collection | `gc.maxMemoryCount` — abgewiesen unter dem größten laufenden Bestand |
| Critical Push | `criticalPush.maxPerDay`, `criticalPush.lookbackHours`, `criticalPush.maxCardsPerRun` |
| Neo Layer | `llmRouter.errorDiagnostics` |
| Continuity Engine | `associativeRecall`, `patternSurfacing`, `tasteGate`, `overlays`, `contradictionDetection`, `doctor` (je `.enabled`) |
| REM | `dreaming.narrative.enabled`, `.diary`, `.storeAsMemory` |
| Emotion Engine (T3) | `memoryDynamics.flashbulbEncoding` |
| Style Directive | `styleDirective.timeOfDay`, `.opinion`, `.askBack` |
| LLM Tasks | `llmRouter.defaultModel` |

Der Abschnitt **Capacity & Runtime** darunter ist rein lesend: Füllstand je
Agent gegen `gc.maxMemoryCount`, der letzte GC-Lauf aus
`<Workspace des Hauptagenten>/.adaptive-learning/gc-report.json`, der
aktuelle Speicherdruck des Gateway-Prozesses gegen `runtime.rssWarningBytes`
und `runtime.rssCriticalBytes`, und zwölf wirksame `runtime`-Grenzen.

Unter den Feature-Karten zeigt **Supersession since gateway start** die
Nachschläge je Agent und insgesamt, ihre mittlere und längste Dauer,
Timeouts samt Anteil sowie Kennzeichnungen und Einfügungen. Die Zähler
beginnen bei jedem Neustart des Gateway-Prozesses bei null. Bei `off`
steht auf der Recall-Karte ein Hinweis. Einzelheiten stehen unter
[Verkettung von Erinnerungen](supersession.md#operator-dashboard-und-state).

**Gespeichert ist nicht gleich laufend.** Eine Änderung steht sofort in
`openclaw.json`, wirkt aber erst nach dem Plugin-Reload des Hosts — rund eine
Minute. Bis dahin zeigt die Seite weiter den laufenden Wert und markiert die
gespeicherte Zeile mit **pending**; oben steht, wie viele Änderungen betroffen
sind. Bleibt es länger als drei Minuten dabei, ist der Reload vermutlich
gescheitert (auf diesem Host etwa, wenn ein anderes Plugin beim Neustart in
sein Zeitlimit läuft) — dann hilft ein Gateway-Neustart. Verglichen wird nur
die Liste oben plus Speicherweise und Modellwahlen; gelesen wird ausschließlich
`plugins.entries.memory-lancedb-namespaced.config`.

Nicht schreibbar aus dem Reiter: `security.*`, `controlUi.writeActions`,
`featureCronSetup.auto`, `dreaming.enabled` (Sidecar) und Schwellenwerte
außerhalb der Liste oben.
Jede Einstellung wird vor dem Schreiben gegen das Schema geprüft; ein
abgelehnter Wert erreicht `openclaw.json` nie. Änderungen gehen durch
OpenClaws reguläres Neuladen der Konfiguration.

## Chat-LLM-Routing über OpenClaw

Der Abschnitt **LLM Tasks** im PLUR1BUS-Reiter ist eine Matrix: eine Spalte
je Agent, eine Zeile je Aufgabe, darüber die Zeile **Default for all tasks**.
Bei **mehr als vier Agenten** wird daraus eine Ansicht je Agent mit
Reiterleiste (`?agent=<id>`; reiner Ansichtsparameter, wirkt auch ohne
Schreibrecht) — zehn Spalten ließen von jedem Auswahlfeld nur den Pfeil übrig.
Ganz oben steht als eigener Kasten das **Hintergrund-Standardmodell**
(`llmRouter.defaultModel`); die Spaltenköpfe nennen es je Agent zuerst und
erst danach das Chatmodell des Agenten als letzte Rückfallstufe. Diese
Aufgaben sind Hintergrundarbeit: Das Chatmodell greift nur, wenn weder
Aufgabe noch Agent noch Hintergrund-Standard etwas vorgeben.
Die Liste je Zelle enthält die Modelle aus `agents.defaults.models` und den
agenteneigenen `models`, einschließlich des primären Modells und der
konfigurierten Fallbacks. Aliase werden angezeigt.

Die Agenten kommen aus `agents.entries` (OpenClaws aktuelle Form, ein Objekt
je Kennung oder ein Array); fehlt es, aus der Altform `agents.list`; fehlt
beides, ist es der Agent `main`. **Spalten bekommen nicht alle Agenten**,
sondern die stehenden (mit `heartbeat`) plus jeder mit gespeicherter Wahl —
ein Host mit einem Hauptagenten und dreißig Subagenten zeigt sonst dreißig
Spalten. `llmRouter.dashboardAgents` legt die Spalten ausdrücklich fest;
gibt es weder stehende noch gewählte, erscheinen alle bekannten.

Die Aufgabenzeilen liegen hinter einem Aufklapper, und eine Zelle ohne Wahl
zeigt nur den ererbten Wert mit einem **Change**-Link (`?edit=<agent>.<Aufgabe>`),
der genau diese Zelle als Auswahlfeld rendert — ohne Skript, damit die Seite
nicht mit Hunderten von Auswahllisten je Katalogmodell wächst.

Die Auswahl wird unter `llmRouter.agentModels.<agentId>.<Aufgabe>`
gespeichert; der Agentenstandard unter dem Schlüssel `*`. Rangfolge:
**Aufgabenwahl > Agentenstandard > bisherige Route**. Der Agentenstandard
verdrängt also, genau wie eine Aufgabenwahl, auch eine feature-eigene direkte
Route; die Matrix kennzeichnet solche Zellen mit „replaces direct route".
Beispiel:

```json
{
  "llmRouter": {
    "dashboardAgents": ["main", "bernhardine"],
    "agentModels": {
      "main": {
        "*": "anthropic/claude-haiku-4-5",
        "merging": "openai/gpt-5.4"
      }
    }
  }
}
```

Die Modellnamen sind Beispiele; auswählbar sind die tatsächlich hinterlegten
Modelle. Für Änderungen im Reiter gilt `controlUi.writeActions: "all"`.
Beim Speichern wird die Liste erneut gegen die aktuelle OpenClaw-Konfiguration
geprüft. Entfernte Modelle bleiben als bisherige Auswahl sichtbar, können aber
nicht erneut gespeichert werden. Eine andere Auswahl oder „Use default“ ist
weiterhin möglich.

Eine ausdrücklich gespeicherte Auswahl nutzt die native OpenClaw-Route. Wenn
die Plugin-Berechtigungen das Modell noch sperren, kennzeichnet die Liste das
mit „†“. Speichern aktiviert dann `llm.allowModelOverride`
am Plugin-Eintrag und ergänzt genau dieses Modell in vorhandenen begrenzten
`allowedModels`- und `allowedCompletionModels`-Listen. Andere Berechtigungen
bleiben erhalten. Beim erstmaligen Aktivieren ohne bestehende Override-Liste
wird nur das gewählte Modell freigegeben. „Use default“ entfernt die
Aufgabenüberschreibung; es entzieht keine Freigabe, die andere Aufgaben nutzen
könnten. „Use default“ heißt in der Matrix **Inherit** und zeigt dahinter,
was dann läuft. Änderungen laufen durch OpenClaws reguläres Neuladen der Konfiguration;
bereits laufende Jobs behalten ihre bisherigen Einstellungen.

**Updates übernehmen die bestehenden Einstellungen unverändert.** Es gibt
keine Migration der Modellwerte und keine neue automatische Modellauswahl.
Ohne gespeicherte Aufgabenüberschreibung gilt weiterhin: zuerst die bestehende
feature-eigene Modell-/Transportkonfiguration, danach `llmRouter.defaultModel`
für Aufgaben ohne eigenen Transport, danach das effektive OpenClaw-Modell.
Eigene Endpunkte, Zugangsdaten und Header werden durch die Auswahl weder
überschrieben noch gelöscht. „Use default“ stellt diese bisherige Route wieder
her. Auch Berechtigungen werden durch ein Update nicht erweitert.

Die Aufgaben sind:

| Feature | Aufgabenkennungen |
| --- | --- |
| Capture | `capture-summary`, `episode-extraction` |
| Recall | `recall-query-summary` |
| Merging | `merging` |
| Daily Consolidation | `memory-compaction`, `conflict-resolution` |
| REM / Neo | `rem-pattern-analysis`, `dream-narrative`, `conversation-insights` |
| Dream Echo | `dream-echo` |
| Emotion / nachträgliche Bewertung | `emotionT3`, `emotion-encoding` |
| Knowledge Promotion | `schicht15` |
| Skill Miner | `skillMiner` |
| Critical Push | `criticalPush` |
| Afterthought / Persona | `afterthought`, `persona-voice` |
| Obsidian-Wiki | `wiki` |
| Continuity | `continuity-overlay`, `overlay-audit-contradiction` |
| Widerspruchsprüfung | `memory-text-contradiction` |

`emotion-encoding` übernimmt ohne eigene Auswahl weiterhin die bisherigen
Einstellungen aus `emotion.t3`. Features ohne LLM-Aufruf erhalten kein
Chat-Modellauswahlfeld. Embedding und Reranking behalten ihre eigenen
Modell-Einstellungen.

`criticalPush.hideTypes` (Liste aus `person`, `beziehung`, `geburtstag`,
`geld_konto`, `gesundheit`, `zugang_passwort`) ergaenzt die Typen, deren Inhalt
in der Push-Karte ausgeblendet wird; `zugang_passwort` ist immer ausgeblendet.
Seit 7.12.2 zeigt der Push fuer alle anderen Typen die bereinigte Vorschau, weil
er nur in den Direktchat des Besitzers geht und dessen eigene Aussage zitiert.

`criticalPush.lookbackHours` (1–168, Standard 24) bestimmt, wie weit der Lauf
`classify-recent` nach noch nicht eingestuften Karten sucht; eingestufte Karten
werden nie erneut angesehen. `criticalPush.maxCardsPerRun` (1–500, Standard 100)
begrenzt die Karten je Lauf, neueste zuerst; der Rest folgt in den nächsten
Läufen, solange er im Fenster liegt. `criticalPush.maxPerDay` (Standard 3) wird
nach jedem Push fortgezählt und gilt je Kalendertag in der Zeitzone aus `timezone`, sonst der Systemzeit des Gateways, nicht
mehr nach UTC. `maxCardsPerRun` wirkt nie über den Adapter-Scan hinaus (500
Zeilen, neueste zuerst aus bis zu 5.000 gelesenen). Beim Umstellungstag können
UTC- und lokaler Zähler einmalig zwei Kontingente ergeben.

Seit 7.16.10 kommt jede Karte als eigene Telegram-Nachricht mit den Knöpfen
„✅ Annehmen“ und „❌ Ablehnen“ (`criticalPush.buttons`, Standard `true`). Ein
Tipp führt denselben autorisierten Befehl aus wie `/plur1bus critical accept`
bzw. `reject` und schreibt das Ergebnis unter die Karte. Der Host prüft den
Absender vorher gegen die Telegram-Allowlist, und ein Klick zählt nur über den
Bot des Agenten, dem die Karte gehört. Ohne Telegram-Ziel, ohne Outbound-Adapter
oder mit `buttons: false` bleibt es bei der Textnachricht mit Befehlen. Alle auf
einmal geht weiter per `/plur1bus critical accept all` oder zitierter Antwort.

**Discord-Sprachräume: Persona/Light (seit 7.17.0).** Der Modus steht je Agent in
`<baseDbPath>/.plur1bus-voice-mode/<agent>.json` (Standard `persona`). `/modus`,
`/modus light`, `/modus full` und `/modus status` im Discord-Text (seit 7.17.1;
`/voice` gehört dem OpenClaw-Slash-Befehl) schalten um oder
zeigen den Stand mit Knöpfen. Umschalten setzt über den Host `thinkingLevel` der
Sitzungen `agent:<agent>:discord:channel:<id>` für jeden Raum aus
`channels.discord.voice.allowedChannels`; das Modell der Sitzung wird nie
gepatcht, Light wechselt es pro Lauf über `before_model_resolve`.

Unbestätigte kritische Karten erscheinen nicht im Abruf, solange die
Entscheidung offen ist. Bleibt eine Karte 24 Stunden ohne Antwort, setzt der
Job `auto-accept-stale` sie wie bei einer Ablehnung auf eine normale Notiz
(`confirmed=1`, `type="note"`). Sie bleibt erhalten und ist danach wieder im
Abruf. Automatisch angenommen wird nie.
`/plur1bus critical accept <id>` bestätigt die Einstufung. Mit
`/plur1bus critical reject <id>` bleibt der Inhalt als normale Notiz erhalten.

`schicht15`, `skillMiner`, `criticalPush` und `emotion.t3` übernehmen insbesondere weder
`merging.model` noch dessen Endpoint, Credential oder Header.

Jeder aktivierte Chat-Aufruf löst genau einen von vier Route-Modi auf:

- `openclaw-default`: native OpenClaw-Completion ohne `model`-Property; OpenClaw wählt das effektive primäre Agentenmodell.
- `openclaw-override`: ein feature-lokales `model` ohne direkte Transportfelder; OpenClaw verwaltet Provider und Credentials.
- `direct-override`: feature-lokales `model` plus `baseUrl`, aufgelöstes `apiKey` oder nicht-leere `headers`; der bestehende begrenzte OpenAI-kompatible Direktpfad wird verwendet.
- `unavailable`: die Route kann sicher keinen Request senden. Direct transport without a feature-local model fails closed as an ambiguous partial override.

**Geheime Werte ohne SecretRef.** `merging.headers`, `schicht15.headers`,
`skillMiner.headers`, `criticalPush.headers` und `reminders.webhookUrl` sind im
Engine-Config-Schema `x-sensitive` (Owner-Entscheidung zu E5-R24): jede
Oberfläche maskiert sie — in OpenClaw über `uiHints[…].sensitive` (eine
Header-Map wird als Ganzes durch den Redaktions-Platzhalter ersetzt und beim
Speichern wiederhergestellt), in Engine/Harness über
`redactSensitiveConfig`. Anders als die acht `*.apiKey`-Felder sind sie
**keine** OpenClaw-SecretInputs (`configContracts.secretInputs.paths` bleibt
bei acht Pfaden): Werte werden weiterhin im Klartext eingetragen, ein
SecretRef-Objekt wird dort nicht aufgelöst. Ein `${VAR}` in
`reminders.webhookUrl` löst die Engine wie bisher selbst gegen ihre
Allow-List auf.

`failed` ist der stabile Diagnosewert für einen gescheiterten Transport, kein
fünfter Auswahlmodus. Erfolgreiche native Ergebnisse übernehmen ausschließlich
die von OpenClaw zurückgegebenen Provider-/Modellwerte in die Diagnose; Prompts,
Credentials und Auth-Header werden nicht aufgezeichnet.
Native routes bypass the PLUR1BUS result cache.
Vollständige `direct-override`-Routen nutzen den exakten PLUR1BUS-Ergebnis-Cache.

A configured credential that is unresolved is unavailable. PLUR1BUS never
substitutes native OpenClaw host credentials, erfindet keine Host-Credential-
Fallback-Kette und bricht deshalb nicht die gesamte Plugin-Registrierung ab.
`runtime.llm.complete` missing or unavailable is fail-soft: das owning Feature
nutzt seinen bestehenden Skip-/Fallbackpfad, ohne einen zweiten Modellversuch.

### Agentenbindung und Trust

Die Agentenkennung bleibt innerhalb von PLUR1BUS für die Modellwahl erhalten.
Der native Aufruf übergibt keinen `agentId`-Override an OpenClaw; der Host
bestimmt die Bindung seiner LLM-Verbindung. Ein Modell-Override benötigt
`llm.allowModelOverride:true` und muss gegebenenfalls in `allowedModels` und
`allowedCompletionModels` zugelassen sein. Eine Policy-Ablehnung bleibt
fail-soft; PLUR1BUS wiederholt den Request nicht ohne Modell. Installer
`preserve`, Safe und Recommended erweitern diese Berechtigungen nicht.

`runtime.llm.complete` resolves the effective primary selection and does not
execute the configured model fallback array in the installed Runtime. Die
Fallback-Policy bleibt OpenClaw-Konfiguration, aber PLUR1BUS behauptet oder
implementiert keine Host-Fallback-Kette.

Komplette explizite Direkt-Overrides bleiben möglich, müssen aber vollständig
feature-lokal sein. Beispiel:

```json
{
  "merging": {
    "enabled": true,
    "model": "vendor/merge-model",
    "baseUrl": "https://llm.example/v1",
    "apiKey": "${MERGING_LLM_API_KEY}"
  }
}
```

Das benannte Modell ist nur ein explizites Override-Beispiel, kein Default.

---

## Beispiel-Konfiguration (Minimal)

```json
{
  "plugins": {
    "entries": {
      "memory-lancedb-namespaced": {
        "enabled": true,
        "hooks": {
          "allowConversationAccess": true
        },
        "config": {
          "autoCapture": true,
          "autoRecall": true,
          "recall": {
            "maxPromptMemories": 12,
            "candidateTopK": 40,
            "importanceBoost": 0.3,
            "dedup": true,
            "dedupJaccard": 0.78,
            "canonicalFirst": true,
            "canonicalMinScore": 0.30,
            "canonicalMaxItems": 5,
            "halfLifeDaysMap": {
              "transient": 60,
              "episodic": 180,
              "longContext": 600,
              "project": 600
            }
          },
          "runtime": {
            "embeddingCacheEnabled": true,
            "embeddingCacheMaxEntries": 128,
            "embeddingCacheTtlMs": 300000,
            "embeddingCachePersist": false,
            "embeddingCachePersistDebug": false,
            "embeddingCacheCoalesce": true,
            "embeddingCacheMetrics": false,
            "embeddingCacheScope": "agent",
            "llmResultCacheEnabled": true,
            "llmResultCacheTtlMs": 86400000,
            "llmResultCacheMaxEntries": 256,
            "llmResultCachePersist": false,
            "llmResultCacheMaxBytes": 67108864,
            "llmResultCacheMetrics": true,
            "recallCacheTtlMs": 120000,
            "recallCacheMaxEntries": 128
          }
        }
      }
    }
  }
}
```

`hooks.allowConversationAccess: true` ist für das vertrauenswürdige
Memory-Plugin verpflichtend. OpenClaw registriert sonst den fail-closed
`before_agent_reply`-Schutz der direkten Feature-Crons nicht. Der Installer
stellt ausschließlich diese notwendige Berechtigung auch im Preserve-Modus
sicher; sonstige Hook- und Feature-Entscheidungen bleiben erhalten.

---

## Reminder

Die automatische Erfassung prüft mit einem Decision-Modell bis zu sechs aufeinanderfolgende
Nutzernachrichten im Direktchat. Ohne OpenClaw-Metadaten wird nur die
eingehende Nachricht geprüft. Gruppen, Kanäle, Bots, Befehle und interne Läufe
sind ausgeschlossen. Ein positives Modellurteil mit aufgelöstem Termin erzeugt
einen geplanten Reminder. Die Zeile erhält den Sitzungsschlüssel und den Absender-Principal,
sofern der Host ihn für diesen Zug nachweist.
`reminders.autoExtract: false` schaltet die automatische Erfassung ab.

| Einstellung | Verhalten |
|---|---|
| `reminders.decider` | `auto` (Vorgabe) wählt TypeSafe mit auflösbarem Schlüssel, dann ein bereitgestelltes lokales Modell, dann eine konfigurierte `baseUrl`, zuletzt den Zeitparser. `local` wählt das verwaltete Modell, `typesafe` den TypeSafe-Endpunkt und `parser` den Zeitparser. `jev` verwendet eine gesetzte `baseUrl` und fällt ohne eigene Adresse auf TypeSafe. Bei einem Anfragefehler prüft der Zeitparser die eingehende Nachricht. |
| `reminders.local.model` | Bevorzugtes verwaltetes Modell, `d1-2b` (Vorgabe) oder `kev-4b`. Wenn das bevorzugte Modell fehlt, kann `auto` das andere bereits geladene Modell verwenden. |
| `reminders.local.threads` | CPU-Threads für den verwalteten Server, 1 bis 1.024. Vorgabe ist `max(1, min(4, verfügbare Kerne − 2))`. |
| `reminders.jev.apiKey` | Jev-Schlüssel als Klarwert oder vom Host aufgelöster SecretRef. |
| `reminders.jev.apiKeyEnv` | Umgebungsvariable für den Schlüssel. Ohne eigene Adresse ist `TYPESAFE_API_KEY` die Vorgabe. |
| `reminders.jev.baseUrl` | HTTP(S)-Adresse des System-One-Endpunkts. Bei einer Basisadresse hängt das Plugin `/v1/systemone` an den Pfad an. |
| `reminders.jev.model` | Vorgabe ist `jev-latest`. |
| `reminders.jev.timeoutMs` | Zeitlimit je Modellanfrage. Vorgabe sind 3.000 ms für TypeSafe und 60.000 ms für die eigene Adresse. Für das verwaltete Modell gelten 60.000 ms. |
| `reminders.jev.yesThreshold`, `noThreshold` | Die obere Grenze liegt standardmäßig bei 0,7. Für die untere Grenze gelten 0,3 bei TypeSafe und 0,45 am eigenen Endpunkt. Explizit konfigurierte Werte haben bei TypeSafe und der eigenen Adresse Vorrang. Das verwaltete Modell verwendet als untere Grenze 0,45. |
| `reminders.skipWhenAgentScheduled` | Bei `true` (Vorgabe) hat ein Automationsaufruf des Agenten im selben Lauf Vorrang. |
| `reminders.delivery` | `telegram` (Vorgabe) sendet fällige Reminder in den ursprünglichen Telegram-Direktchat mit eindeutig gebundenem Bot-Konto. `prompt` verwendet ausschließlich Prompt-Hinweise. |
| `reminders.deliveryMaxLateMinutes` | Der erste Telegram-Versuch ist bis einschließlich 120 Minuten nach dem Termin möglich. Ältere Reminder erscheinen beim nächsten passenden Nutzerzug im Prompt. `0` hebt die Grenze auf. Begonnene Zustellversuche behalten ihre bisherigen Wiederholungen. |

Termine beziehen sich auf den Zeitstempel der Nachricht. Für Kalenderangaben
gilt `timezone` aus der Plugin-Konfiguration, sonst die lokale Zeitzone des
Servers. Das Decision-Modell erhält den Nachrichtentext und begrenzte Ausschnitte der vorherigen
Nutzer- und Assistant-Nachricht. Zur Deduplizierung speichert das Plugin je Agent
bis zu 2.000 Nachrichten-Hashes für höchstens 30 Tage.

### Auswahl im Bash-Installer

Nach der Embedding-Wahl bietet `scripts/install-memory-system.sh` vier Optionen
für die Reminder-Erkennung an.
Mit einem vorhandenen TypeSafe-Schlüssel ist Jev die Vorgabe. Die Eingabetaste
übernimmt den hinterlegten Schlüssel oder einen Verweis auf `TYPESAFE_API_KEY`.
Beim Verweis muss die Variable dem Gateway zur Verfügung stehen, etwa in der
`.env` im OpenClaw-Zustandsverzeichnis. Einen eingegebenen Schlüssel speichert
der Installer in `reminders.jev.apiKey`. Jev setzt den Modus auf
`auto`. Eine bisherige eigene Jev-Adresse samt zugehörigem Modell und Zugangsdaten
wird bei dieser Wahl durch den TypeSafe-Zugang ersetzt.

Ohne TypeSafe-Schlüssel ist d1-2B die Vorgabe, sofern es für das Ziel ein passendes
llama.cpp-Paket gibt. Der Download beginnt erst nach ausdrücklicher Annahme der
LFM-Lizenz. Auf anderen Plattformen steht der Zeitparser zur Wahl.

Mit `--non-interactive` oder `--accept-defaults` gilt ohne Modellwahl die
Plugin-Vorgabe `auto` bei einer Neuinstallation. Bei einer bestehenden Installation
bleibt die konfigurierte Auswahl erhalten. Die Option
`--reminder-model jev|d1-2b|kev-4b|parser|none` wählt den Modus ausdrücklich.
`none` übernimmt die bisherige Einstellung oder die Plugin-Vorgabe. Bei d1-2B
bestätigt `--accept-lfm-licence` oder `PLUR1BUS_ACCEPT_LFM_LICENSE=1` die Lizenz
auch ohne Dialog. `--update-plugin-only` fragt nichts und übernimmt ohne
Modellwahl die vorhandene Konfiguration. `--dry-run` zeigt den Plan.

Für ein lokales Modell prüft der Installer im OpenClaw-Zustandsverzeichnis
1,3 GB beziehungsweise 3,2 GB freien Platz. Wähle dafür auf dem Zielhost
vorher das OpenClaw-Profil des Gateway-Dienstes. Nach Selftest und Neustart
lädt und aktiviert der Installer das Modell über diesen Gateway. Bei einem Fehler
bleibt das Plugin installiert. Über die Karte **Reminder-Erkennung** oder die
unten genannten CLI-Befehle lässt sich die Einrichtung nachholen.

### Lokales Decision-Modell

Öffne im PLUR1BUS-Dashboard die Karte **Reminder-Erkennung**. Wähle beim
gewünschten Modell **Herunterladen**. Für d1-2B bestätigst du vorher die
Lizenzbedingungen. Sobald der Status **bereit** ist, wähle **Lokales Modell**
und klicke **Übernehmen**. Die Auswahl gilt ohne Gateway-Neustart. Bei
**Automatisch** kann das geladene Modell direkt verwendet werden, wenn kein
TypeSafe-Schlüssel auflösbar ist. **Entfernen** stoppt den zugehörigen Server,
löscht die Dateien des Modells und setzt die Auswahl auf **Automatisch**.
Zeigt der Modellserver den Status **Fehler**, startest du ihn mit
**Neu starten** oder durch erneutes **Übernehmen** derselben Auswahl.
Die Karte benötigt für Änderungen `controlUi.writeActions: "all"`.

| Modell (Q4_K_M) | GGUF | Laufzeit je Nachricht auf 6 CPU-Threads | Lizenz |
|---|---:|---|---|
| LiquidAI d1-2B (empfohlen) | 1,10 GB | ca. 10 s, bei Terminbestimmung weitere 20 s | [LFM Open License v1.0](https://huggingface.co/LiquidAI/d1-2B-GGUF/blob/4a181094d1b6addfaa3a0956f78e7ab2aa406a0c/LICENSE), kommerziell nur unter 10 Mio. USD Jahresumsatz |
| Kev-4B | 3,03 GB | etwa fünfmal so lang | Apache-2.0 |

Das Plugin lädt auf Anforderung ein GGUF von Hugging Face und das zur Plattform
passende llama.cpp-Archiv (b12971) von GitHub. Rechne zusätzlich mit bis zu
26 MB für das Archiv sowie Platz für das entpackte Programm und seine
Bibliotheken. Beide Downloads müssen exakt zur fest hinterlegten Größe und
SHA-256-Prüfsumme passen. Das Plugin prüft die Archiveinträge, entpackt mit
dem Systemprogramm `tar` und startet `llama-server` auf `127.0.0.1` aus
`<baseDbPath>/_local-decision/`. Bei jedem Start erzeugt das Plugin einen
neuen Bearer-Schlüssel und speichert ihn mit Modus `0600` im privaten
Modellverzeichnis. Beim Stopp wird die Schlüsseldatei gelöscht. Web-Oberfläche
und Slot-Anzeige sind deaktiviert. Der Endpunkt steht nach der Statusprüfung
und einer erfolgreichen Modellabfrage mit Schlüssel zur Verfügung.

Die Dateiüberprüfung und das Entpacken haben bis zu zehn Minuten Zeit.
Danach bleiben dem Server 60 Sekunden für den Start. Downloads brechen ab,
wenn Antwort-Header oder weitere Daten 60 Sekunden ausbleiben. Sie lassen sich
fortsetzen, sofern der Downloadserver HTTP-Range unterstützt. Die
Modellprüfung läuft nach der Antwort des Agenten und verarbeitet Nachrichten
eines Zugs nacheinander. Bei Start- oder Anfragefehlern greift der Zeitparser.

Unterstützt werden Linux mit glibc (x64 und arm64), macOS (Intel und Apple
Silicon) und Windows 10 oder neuer (x64 und arm64) mit verfügbarem `tar`.
Linux mit musl, etwa Alpine, und FreeBSD benötigen einen eigenen Server.

Installer können dieselben Aktionen über die CLI des laufenden Gateways
ausführen. `status` braucht `operator.read`. Änderungen brauchen
`operator.write`, und `download --wait` fragt zusätzlich den Status ab.

```bash
openclaw plur1bus decision status
openclaw plur1bus decision download --model d1-2b --accept-license --wait
openclaw plur1bus decision switch --mode local --model d1-2b
openclaw plur1bus decision restart
openclaw plur1bus decision remove --model d1-2b
```

Für Kev-4B verwende `--model kev-4b`. Die Bestätigung ist nur für d1-2B
erforderlich. Weitere Modi sind `auto`, `typesafe`, `parser` und `jev`
(eigene Adresse, wenn konfiguriert). Beim Umschalten kann `--threads <n>`
mitgegeben werden.

Für einen **eigenen Server** starte zum Beispiel llama.cpp ab b11960.

```bash
llama-server -hf LiquidAI/d1-2B-GGUF:Q4_K_M --host 127.0.0.1 --port 8080 -b 8192 -ub 8192
```

Setze `reminders.jev.baseUrl` auf `http://127.0.0.1:8080` oder
`http://127.0.0.1:8080/v1/systemone`. Mit `reminders.decider: "jev"` hat
diese Adresse Vorrang. Falls der Endpunkt einen Schlüssel verlangt, gib ihn
über `apiKey` oder `apiKeyEnv` für diesen Endpunkt an. Den
`TYPESAFE_API_KEY` aus der Umgebung verwendet das Plugin ausschließlich
für den TypeSafe-Endpunkt.

### Rückfrage und Lernen

Bei einem unsicheren Urteil kann das Plugin nach der Antwort des Agenten im
ursprünglichen Telegram-Direktchat nachfragen. Dafür gelten dieselbe
Bot-Bindung, Sichtbarkeit und Workspace-Regel wie bei der Zustellung. Ist ein
Termin bekannt, erscheinen „Ja“ und „Nein“. Sonst stehen „In 1 Std.“,
„Morgen 9:00“ und „Nein“ zur Wahl. Die Stunde läuft ab dem Klick. „Morgen“
bezieht sich auf den nächsten Kalendertag in der Plugin-Zeitzone.

| Einstellung | Verhalten |
|---|---|
| `reminders.ask.enabled` | `true` erlaubt neue Rückfragen. |
| `reminders.ask.ownPlans` | `true` erlaubt auch Rückfragen zu eigenen Vorhaben mit Termin. |
| `reminders.ask.maxPerDay` | Höchstens 5 Rückfragen je Agent und Gespräch in den letzten 24 Stunden. Auch ein fehlgeschlagener Versand zählt. `0` schaltet neue Rückfragen ab. |
| `reminders.ask.expireHours` | Eine Rückfrage läuft nach 12 Stunden ab. |
| `reminders.ask.ownPlansMuteAfter` | Sind die letzten 3 Antworten zu eigenen Vorhaben „Nein“, pausieren diese Rückfragen, bis genügend Antworten aus dem Antwortbuch gealtert sind. `0` deaktiviert die Stummschaltung. |
| `reminders.learn.enabled` | `true` speichert Knopf-Antworten und nutzt sie für Beispiele und die Stummschaltung. |
| `reminders.learn.examples` | Bis zu 6 frühere Antworten desselben nachgewiesenen Besitzers werden dem Modell nach Wortüberlappung vorgelegt. `0` deaktiviert die Beispiele. |

Die offene Rückfrage steht als Reminder-Zeile mit Status `pending_confirmation`
in der Liste („wartet auf Antwort“). Sie enthält den Erinnerungstext, den
ursprünglichen Satz (höchstens 300 Zeichen), Herkunft, Besitzer und den
vorgeschlagenen Termin, sofern bekannt. Der Satz für die Rückfrage wird nach
der Auflösung der Zeile entfernt. Der Fünf-Minuten-Abgleich schließt
abgelaufene Fragen. Ein Versandfehler schließt die Frage sofort.

Das Antwortbuch liegt je Agent in `_reminder-decisions/<agent>.answers.json`
(Dateimodus `0600` auf POSIX). Es enthält den Hash der Ursprungsnachricht,
den Besitzer, die Art der Frage, den Satz (höchstens 300 Zeichen), die
Knopf-Antwort und den Klickzeitpunkt. Es gelten höchstens 200 Einträge und
180 Tage. Bei aktivierten Beispielen erhält das Decision-Modell den Satz
und die Antwortbedeutung. Dabei zählt auch ein „Ja“ zu einem gerade
verstrichenen Termin als Zustimmung zur Erinnerung. Die Jev-Schwellen
bleiben fest konfiguriert.

### Zustellung und Liste

Ein Zeitgeber im OpenClaw-Gateway plant Telegram-Nachrichten zum gespeicherten
Termin. Threads gehören zum selben Chat. Nach der Zustellung erhält der Agent
beim nächsten Nutzerzug im Ursprungsgespräch einmalig einen Hinweis mit dem
Zustelldatum und der Uhrzeit in der Plugin-Zeitzone, sonst in Serverzeit.
Für andere Kanäle und nach drei erfolglosen Versandversuchen
erscheint der fällige Reminder im Prompt. Die Versuche liegen mindestens zwei
Minuten auseinander. Bleibt das Ergebnis eines bereits begonnenen Versands
ungeklärt, bleibt dessen Zustand gespeichert und der Versand wird nicht erneut
angestoßen. Prompt-Hinweise erscheinen auch bei kurzen Nachrichten und bei
abgeschaltetem Auto-Recall. `deliveryMode` und `webhookUrl` konfigurieren den
separaten Dispatch-Job.

Bei einer geteilten Sitzung wird ein Reminder zurückgehalten, wenn gespeicherter
und aktueller nachgewiesener Principal verschieden sind.
`/plur1bus reminders list` zeigt die sichtbaren offenen Reminder unabhängig vom
Termin. `/plur1bus reminders list all` zeigt auch bereits zugestellte Reminder.
Für `cancel` gilt zusätzlich die Berechtigungsprüfung für schreibende Befehle.

Alt-Reminder ohne Sitzungsschlüssel sind nur im nachgewiesenen Direktchat
des Besitzers sichtbar. Dafür muss der Absender der Chat-Peer sein und der
Besitzer über `recall.contextWeighting.owners` oder eine Kanal-Allowlist mit
genau einem Eintrag bestimmbar sein. Diese Prüfung greift auch bei
abgeschalteter Herkunftsgewichtung. Die bestehende Warteschlange bleibt lesbar.

---

## Wissensförderung in KNOWLEDGE.md

Seit 7.21.19 darf `knowledge_update` im nachgewiesenen Direktchat mit dem
Besitzer des Agenten sowie in einem vom Host als Cron oder Heartbeat
gekennzeichneten Lauf ohne eingehende Nachricht ausgeführt werden. Der
Hintergrundnachweis verwendet den Agenten-Hook, den OpenClaw mit der
bestehenden Einstellung `hooks.allowConversationAccess: true` registriert.
Die Besitzerprüfung braucht einen Direktchat-Schlüssel mit Kanal und Peer.
Sie nutzt `recall.contextWeighting.owners` oder die Kanal-Allowlist mit genau
einem Eintrag. `security.allowModelDestructiveMemoryOps` kann das Werkzeug
deaktivieren.

Das Log meldet abgelehnte Aufrufkontexte als Warnung, fehlende
Hintergrundfreigaben mit einem festen Grundcode auf Debug-Ebene und nach
erfolgreicher Übernahme die Anzahl der übernommenen Einträge auf Info-Ebene.
Wenn nach den Filtern nichts aussteht, endet ein Hintergrundlauf auch mit
Notiz ohne Modellaufruf und protokolliert `reason=no_pending` auf Info-Ebene.
Im nachgewiesenen Besitzer-Direktchat genügt eine Notiz für einen
Kuratierungsvorschlag. Die Übernahme erfordert standardmäßig die oben
beschriebene Freigabe.

Für die Übernahme kommen aktive, nicht abgelaufene agentenprivate und
workspace-gebundene Zeilen infrage, die der Aufrufer lesen darf. Nutzergebundene
Zeilen gelangen auch bei Merges nicht in die Warteschlange. Das Werkzeug
entfernt fehlende, nutzergebundene, vertrauliche und entwertete Quellen auch
in Hintergrundläufen ohne förderbare Einträge.
Aktuell nicht lesbare Zeilen bleiben für einen späteren berechtigten Aufruf
in der Warteschlange. Bereits kuratierte Inhalte bleiben in der `KNOWLEDGE.md`
und sind dort über den kanonischen Recall des Workspace abrufbar.

Der automatische Recall zeigt bei langen Abschnitten eine zur Frage passende
Originalstelle. Überschrift und Zitat teilen sich im Prompt 400 Zeichen. Auch
`memory_recall` und `memory_search` zeigen den passenden Ausschnitt. Mit
`full_text: true` geben beide Werkzeuge den vollständigen gefundenen Abschnitt aus.

`schicht15.maxPromotionsPerRun` begrenzt die Übernahmen in die KNOWLEDGE.md je
24-Stunden-Fenster (0 = unbegrenzt). Der Stempel einer Übernahme ist der
Laufbeginn, und das Standardfenster hat 90 Minuten Toleranz: ein Lauf, der einen
Tag später (auch 23 Stunden bei Sommerzeit) startet, zählt die Übernahmen des
Vortags nicht mit, ein zweiter Lauf am selben Tag schon. Bis 7.12.2 wurde die lebenslange Zahl
verglichen, was einen Workspace nach dem Erreichen des Limits dauerhaft
blockierte.

`knowledge_update` schreibt nur ein vollständiges Ergebnis. Es verwirft die
Antwort („result discarded“, Datei und Warteschlange bleiben unverändert), wenn
der Host „length“ meldet, die Ausgabe am Token-Limit endet, die letzte Zeile ein
Bruchstück ist oder die Antwort deutlich kürzer als der Bestand ist (unter 60 %,
ohne Host-Angaben unter 85 %). Eine Erinnerung zählt erst als übernommen, wenn
ihre markanten Wörter im neuen Text stehen.

### Ausgabelimit für KNOWLEDGE.md

Seit 7.27.2 begrenzt `schicht15.knowledgeMaxTokens` die Ausgabe je Modellaufruf
auf standardmäßig **32.000 Token**. Für einzelne Agenten hat
`schicht15.agents.<agentId>.knowledgeMaxTokens` Vorrang. Erlaubt sind ganze
Zahlen von 4.000 bis 128.000. Fehlt der Agentenwert, gilt das globale Limit.
Erhält das Plugin einen ungültigen Wert, warnt es und verwendet 32.000 Token.
Das Host-Schema kann ungültige Einträge bereits beim Einlesen ablehnen.

Im folgenden Ausschnitt der Plugin-Konfiguration hat `main` ein Limit von
64.000 Token. Alle anderen Agenten verwenden 40.000 Token.

```json
{
  "schicht15": {
    "knowledgeMaxTokens": 40000,
    "agents": {
      "main": { "knowledgeMaxTokens": 64000 }
    }
  }
}
```

Unter **Modelle & Agenten → Chat-Modell** zeigt das Dashboard für jeden
Chat-Agenten das wirksame Limit, seine Quelle (Agent, global oder Standard)
und die daraus berechnete Kapazität in Zeichen.
Mit `controlUi.writeActions: "all"` und `operator.write` kannst du den Wert
speichern oder über **Agentenwert entfernen** wieder das globale Limit übernehmen.
Die Änderung gilt ab dem nächsten Lauf ohne Hot-Reload oder Gateway-Neustart.

Das angeforderte Budget wächst mit der Länge von Bestand und neuen Einträgen.
Für 25.000 Zeichen Bestand und 24 Karten à 530 Zeichen reicht das Standardlimit,
sofern das separate Übernahmelimit genügend Karten zulässt. Dieselbe Obergrenze
gilt für die Verdichtung. Das Zeitlimit je Aufruf beträgt 25 ms pro angefordertem
Token, mindestens 30 und höchstens 900 Sekunden. Modell und Anbieter können
engere Grenzen setzen. Der Abgleich mit `scripts/knowledge-align.mjs` schätzt
die nötigen Nächte anhand der aktuellen Dateigröße, der Kartenlängen und beider
Limits. Muss zuerst verdichtet werden, bleibt die Zahl offen.

Für den Textkörper ohne Frontmatter, die neuen Karten und den Kuratorhinweis
stehen zusammen `⌊(Tokenlimit − 1.500) × 2 / 1,15⌋` Zeichen zur Verfügung.
Die Rechnung reserviert 1.500 Token und berücksichtigt 15 % Sicherheitsaufschlag.
Der Lauf nutzt die volle Kapazität für Karten in Warteschlangenreihenfolge.
Die übrigen Karten bleiben offen und ohne Stempel.

Seit 7.27.3 verdichtet `knowledge_update` den Bestand **vor der Übernahme**,
sobald der Textkörper **85 % der Kapazität** erreicht oder **weniger als acht
Karten** ins Budget passen. Sind für diesen Lauf weniger als acht Karten
offen oder zugelassen, müssen nur diese Platz finden. Die Verdichtung zielt
auf **rund 60 % der Kapazität**. Beim Standardlimit von 32.000 Token sind das
31.826 von 53.043 Zeichen. Die 85-%-Schwelle liegt bei 45.087 Zeichen.

Nach der Verdichtung berechnet der Lauf neu, wie viele Karten passen.
Nur Karten, die die Prüfung im integrierten Text findet, zählen als übernommen.
Die Nachverdichtung entfällt. Überschreitet das Ergebnis die Kapazität,
verdichtet der nächste Lauf mit neuen Einträgen den Bestand vor der Übernahme.

Für die Verdichtung gelten eigene Prüfungen. Das Ergebnis muss mehr als
10 % kürzer sein. Passte zuvor kein Eintrag, genügen mehr als 2 % Kürzung.
Als Untergrenze gegen zu starke Kürzungen
gelten 35 % des Ausgangstextes. Übersteigt der Ausgangstext die Kapazität,
gilt stattdessen die Hälfte der angestrebten Zeichenzahl als Untergrenze.
Abgeschnittene oder leere Antworten, Ablehnungen und Ergebnisse mit verlorener
Markdown-Struktur werden verworfen. Scheitert die nötige Vorverdichtung, meldet das Log
„Operator-Eingriff noetig“.

### Ausweichmodelle bei Ablehnung

Seit 7.27.3 legt `schicht15.knowledgeFallbackModels` die Reihenfolge der
Ausweichmodelle für Integration und Verdichtung fest. Standard ist `[]`.
Die Liste unter `schicht15.agents.<agentId>.knowledgeFallbackModels` ersetzt
die globale Liste vollständig. Mit `[]` schaltest du das Ausweichen für
einen Agenten aus. Das Dashboard zeigt die wirksame Reihenfolge in der Zeile
**Ausgabelimit für KNOWLEDGE.md** an. Bearbeiten kannst du die Liste in der Konfiguration.

Dieses Beispiel aktiviert Opus 4.7 als Ausweichmodell nur für `main`.

```json
{
  "schicht15": {
    "model": "anthropic/claude-haiku-5-5",
    "knowledgeFallbackModels": [],
    "agents": {
      "main": { "knowledgeFallbackModels": ["anthropic/claude-opus-4-7"] }
    }
  }
}
```

Jeder Durchgang beginnt mit dem regulären Modell für `schicht15`. Bei der
Verdichtung erhält es nach einer Ablehnung einmal eine Klarstellung. Lehnt
es erneut ab oder lehnt es die Integration ab, versucht das Plugin jedes
Ausweichmodell einmal mit dem ursprünglichen Auftrag und demselben
Ausgabebudget. Die erste gültige Antwort beendet die Suche. Unbekannte
Ausweichmodelle überspringt das Plugin mit einer Warnung. Bei einem Timeout,
einer abgeschnittenen oder zu stark gekürzten Antwort endet der Versuch
ohne weiteren Modellwechsel. Das gilt auch für leere Antworten ohne Stoppgrund.

Die Modelle müssen in OpenClaw verfügbar und für das Plugin freigegeben sein
(`llm.allowModelOverride` sowie gegebenenfalls `llm.allowedModels` und
`llm.allowedCompletionModels` im Plugin-Eintrag). Jeder Wechsel kann Kosten
verursachen. Der jeweilige Anbieter erhält den vollständigen Textkörper und
bei der Integration auch die neuen Karten. Ausweichmodelle verwenden die
Host-Konfiguration, auch wenn das erste Modell einen direkten Endpunkt hat.

Als Ablehnung gilt ein explizites `refusal` der API, ein entsprechender
Hostfehler oder eine von der Formprüfung erkannte Absage. Auch eine leere
Antwort mit `stop_reason: "refusal"` zählt. Das Log nennt Modell, Stoppgrund
und, falls verfügbar, die Kategorie. Prompt und Antwort bleiben außen vor.
OpenClaw 2026.8.33 gibt dem Plugin weder Stoppgrund noch Kategorie zurück.
Bei einer erkannten Absage steht dann `stopReason=unknown` im Log.

**Filter-Hinweis.** Bei der Kompaktierung von `main` im November 2026
löste Sonnet 5.5 den Filter `reasoning_extraction` aus. Opus 4.7 verarbeitete
denselben Fall ohne diesen Filter. Das ist eine Beobachtung aus diesem Lauf.
Eine kurze Antwortzeit allein belegt die Kategorie bei Haiku nicht.

---

## Emotion Tier-Config

Steuert die 3-Tier-Emotions-Inferenz beim Memory-Capture.

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `emotion.tier` | `"t1" \| "t2" \| "t3" \| "auto"` | `"auto"` | Festes Tier oder automatisches Routing |
| `emotion.t2.enabled` | `boolean` | `true` | Tier-2 (Keyword-Fallback) aktivieren |
| `emotion.t3.enabled` | `boolean` | `true` | Tier-3 (LLM-basiert) aktivieren — **provider-gated/fail-soft**: kein API-Call ohne verfügbare native oder vollständige direkte Route |
| `emotion.t3.model` | `string` | — | Wenn `model` absent ist, gilt das effective OpenClaw agent model; kein Fallback zu `merging.model` |
| `emotion.t3.apiKey` | `string` | — | Optionales feature-lokales Credential für einen direkten Override; benötigt ein explizites `emotion.t3.model` |
| `emotion.t3.baseUrl` | `string` | — | Optionaler feature-lokaler Endpoint für einen direkten Override; benötigt ein explizites `emotion.t3.model` |

### Budget-Gate

Tier-3 läuft **niemals heimlich**. Der Manifest-Default ist `enabled:false`;
das explizite Recommended-Profil kann es einschalten. Auch dann erfolgt kein
API-Call, wenn keine vollständige native oder direkte Route verfügbar ist
(`onlyWhenProviderAvailable: true`). Providerfehler bleiben fail-soft
(`fallbackOnError: true` → Fallback auf Tier-2).

Ohne native OpenClaw-Completion und ohne vollständigen expliziten Direkt-
Override bleibt Tier-3 stumm. Embedding-Provider und -Credentials sind dafür
nicht maßgeblich.

Der Feature-Toggle `/disable emotionTier` steuert `emotion.t3.enabled` auf `false`.

### Explizites Override-Beispiel

```json
{
  "plugins": {
    "entries": {
      "memory-lancedb-namespaced": {
        "config": {
          "emotion": {
            "tier": "auto",
            "t2": { "enabled": true },
            "t3": { "enabled": true, "model": "gpt-4o-mini", "fallbackOnError": true, "onlyWhenProviderAvailable": true }
          }
        }
      }
    }
  }
}
```

---

## Obsidian Bridge — Graph Links & Semantic Discovery

Diese Optionen steuern die wikilink-basierten Graph-Blöcke in Record-Notes und den optionalen semantischen Link-Index.

### `obsidianBridge.graphLinks`

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `maxPerNote` | `number` | `5` | Maximale Anzahl Links pro Note |
| `tiers` | `string[]` | `["explicit", "type", "semantic"]` | Verwendete Link-Tiers |
| `includeSemantic` | `boolean` | `false` | Semantische Links aus `.plur1bus/link-index.json` einbinden |
| `semanticThreshold` | `number` | `0.78` | Ähnlichkeits-Threshold für semantische Links |
| `blockId` | `string` | `"graph-links"` | ID des Managed Blocks |

- **Tier `explicit`**: Verweise aus `memoryIds`, `source_memories` und `sourceRefs`.
- **Tier `type`**: Typ-basierte Regeln (z. B. Kandidat ↔ Entscheidung, Review-Items im selben Bundle).
- **Tier `semantic`**: Vorberechnete Ähnlichkeits-Links aus dem Link-Index.

### `obsidianBridge.graphLinks.semanticDiscovery`

| Key | Typ | Default | Beschreibung |
|-----|-----|---------|--------------|
| `enabled` | `boolean` | `false` | Automatischen Bau des semantischen Link-Index aktivieren |
| `maxPerRun` | `number` | `500` | Maximal zu verarbeitende Records pro Lauf |
| `maxLinksPerRecord` | `number` | `5` | Maximale semantische Links pro Record |
| `threshold` | `number` | `0.78` | Cosine-Similarity-Threshold für semantische Paare |
| `topK` | `number` | `20` | Kandidaten-Fenster für die ANN-Suche |

> Der semantische Link-Index wird nur geschrieben, wenn er explizit bestätigt (`confirm: true`) oder über einen internen Befehl mit Bestätigung angestoßen wird. Er wird nicht automatisch beim Recall angewendet.


### Conversation Afterthoughts (7.18.25)

Afterthoughts observe eligible interactivity through the OpenClaw hooks. A completed user exchange arms one persisted random deadline between 15 and 120 minutes. New user activity cancels it; the next completed exchange draws a new deadline. Heartbeats, cron tasks, incognito sessions and denied workspaces do not arm reflection. The original live session is read only when the deadline is due. Its retained conversation and compaction summaries are used, without a fixed recent-message or wall-clock cutoff. Long context is compressed in a separate model request; the active session is never compacted for this feature.

Choose its model with the existing per-agent `llmRouter.agentModels.<agent>.afterthought` override. This installation uses `anthropic/claude-sonnet-5-5`; global background defaults and other explicit task choices remain independent. The job checks once per minute and calls the model only for due work. Quiet hours remain 22:00–08:00 in the configured timezone, with at most one proactive afterthought per UTC day and the existing governor budget. Missed windows are not replayed after two hours. State lives in `.afterthought-reflection.json` in each workspace; it holds session metadata and cursors, not a copy of the conversation. Uncertain delivery is not automatically retried, to avoid duplicate messages.

Since 7.18.26, stable reflection instructions, identity and Persona Voice form the system prefix; conversation history is separate untrusted user-message content. OpenClaw's native Anthropic transport places its existing cache breakpoint on that system prefix, so conversation changes no longer invalidate it. Changes to identity or voice correctly change the prefix. Compression already separates fixed instructions from changing history. This does not enable the local result cache for afterthoughts, alter model overrides or extend provider cache retention. Cache reuse still requires sufficient prefix length, an exact match and a request within the provider TTL; the 15–120 minute idle delay can outlast that TTL.

A useful follow-up is sent to the original conversation, not a cron fallback recipient. It is recorded in the transcript and supplied to later conversation context. Optional documents are written under `.plur1bus/afterthoughts/`. Current OpenClaw public session/transcript APIs are required; unsupported hosts skip safely. Freshness checks and cancellation narrow the arrival/send race, but an external channel send cannot be atomic with receipt of a new user message.

### Jev key in the dashboard (7.18.25)

With `controlUi.writeActions: "all"` and `gateway.controlUi.experimental.customPlugins: true`, the existing capture-mode card includes Jev API key save/replace/remove controls. The native UI bridge uses a fixed authenticated Gateway method; the key never enters the URL. A blank input keeps the current value. Removing the configured value leaves the environment fallback in effect. `captureChunkingJev.apiKey` takes priority over the variable named by `captureChunkingJev.apiKeyEnv` (default `TYPESAFE_API_KEY`). The page displays only whether a key is configured and whether it comes from config or environment. Existing non-Jev storage and reranker choices are unchanged.

### Independent incoming Jev emotion (`emotion.jev`)

This opt-in owner runs before memory recall, including when `autoRecall` is disabled or its database fails. It uses the existing `captureChunkingJev` credential resolution and model. It makes one batched incoming assessment with a deadline of at most 1,000 ms and no retries. Stored memory emotion classification and recall scoring formulas remain unchanged.

```json
{
  "emotion": {
    "jev": {
      "enabled": false,
      "agents": { "main": false, "bernhardine": false, "heisenberg": false },
      "mode": "shadow",
      "timeoutMs": 1000,
      "approachHalfLifeMs": 300000,
      "evidenceHoldMs": 120000,
      "passiveHalfLivesMs": {
        "surprise": 120000,
        "fear": 900000,
        "anger": 900000,
        "joy": 1800000,
        "anticipation": 1800000,
        "sadness": 2700000,
        "disgust": 2700000,
        "trust": 3600000
      }
    }
  }
}
```

Both the global switch and the agent switch must be true. `shadow` assesses and logs bounded proposal metadata: accepted/rejected outcome, closed reason, elapsed milliseconds (capped at 1,000), and only known finite reaction dimensions/strengths. Unknown dimensions are omitted; source text, persona, arbitrary model fields and credentials are never logged. The legacy mood writer remains authoritative; shadow does not add timed evidence, write mood files or inject new mood guidance. `active` applies independent agent reaction evidence to the shared per-agent EmotionalState using elapsed time. Existing temperament sensitivity, baseline and decay multiplier still apply. Active agents skip the full legacy turn update/fallback/writer and the standalone emotional-state injector; other agents retain their behavior. Configure the timing mode before loading persisted state; persisted metadata cannot enable it.

The runtime accepts only the host's authored `currentUserMessage`, never an assembled prompt fallback. Persistent changes require stable agent, session key, session ID, run ID and `currentUserMessageId`; repeated admissions share an assessment. Workspace, incognito, internal/background and subagent exclusions apply before assessment and again before commit. Missing or rejected assessments fail open. Current meaning and intent take priority over compatible delivery, persona and background mood.

Incoming assessments appraise a fictional software persona's independent response to a concrete event. Source attribution `own` includes direct neutral questions, denials, gratitude and appraisals. Each reaction dimension requires source and reaction confidence of at least .70 in every section. Observed speaker affect is diagnostic and cannot veto an independently known reaction. All Score values/confidences still require finite numbers in range; malformed or missing fields reject the assessment. `reactionDimensions` lists the known dimensions; the finite eight-vector `reaction` contains zero placeholders elsewhere, which callers must never consume as evidence. Section `observedConfidence` and `reactionConfidence` maps preserve raw confidence separately from normalized strength. No known reaction dimensions means no update.

`applyTimedEvidence(reaction, { eventId, observedAt, now, dimensions })` accepts an optional nonempty unique dimension mask (omitting it preserves the previous all-eight API). Only named dimensions replace their target and expiry. Others continue their previous trajectory until their original expiry, then passively decay. One message has one admission/dedupe identity; additional observations do not cause immediate mood jumps. Version-3 `timedMood.expiresAtByDimension` stores all eight expiry timestamps, using zero for inactive dimensions; `expiresAt` remains their maximum. Old v3 single-expiry snapshots apply that expiry to all eight dimensions. Invalid additions install no target or dedupe metadata while preserving the saved current mood. Configure timing explicitly before hydration; enabling afterward cannot revive persisted targets. V2 hydration remains supported.

Outgoing semantic planning uses operational intent/delivery descriptions, including `boundary` for explicit limits or insistence. Meaning takes priority over mood; canonical choices include serious correction, warm appreciation, soft sympathy, playful humor and firm boundaries. Uncertain intent/delivery neutralizes its section; an uncertain optional sound becomes `none` while retaining compatible confident delivery. Extra sounds require an explicit trusted performance intention in the classifier contract. A neutral span resets earlier expression without erasing valid neighbors. Bilingual uncertainty neutralizes only the corresponding pair; unsupported section alignment leaves both versions neutral. The renderer preserves canonical words and uses only its existing closed provider tags.

Accepted updates atomically replace `.emotional-state.json` and `.current-mood.txt` with private files (0600). Neither file contains source conversation text. At most two prior authored contributions are kept in ephemeral memory for assessment; arbitrary historical prompt/tool/system messages are excluded. Terminal assistant text supplies the next turn's authored reply context.

For an eligible stable run with Jev configured in either shadow or active mode, `.plur1bus/speech-context/<hashed-run>.json` is a private 0600 snapshot in a 0700 directory. Its version-1 fields are `agentId`, `runId`, `sessionId`, `createdAt`, `expiresAt` (15 minutes after creation), `mood` (eight-vector), `persona`, and `context` (last two authored contributions, including the current user). The exec hook exports only `PLUR1BUS_SPEECH_CONTEXT_FILE` and `PLUR1BUS_SPEECH_RUN_ID` for an exact agent/session/run/workspace match. Missing host run or workspace identity returns no context environment; there is no latest-run lookup. Agent termination, session replacement/reset/end and gateway shutdown invalidate matching runs and remove their files. Both modes publish and refresh the same authored context, persona and current shared mood for contextual speech comparisons. This context eligibility is distinct from active-only timed-state ownership. Snapshot context is ephemeral and never written to memory cards or evidence logs; revoked or terminal runs cannot recreate it.

The installed OpenClaw exec caller needs the separately maintained trusted run/workspace forwarding compatibility patch to supply this full context. Without it, outgoing speech must use its final-text-only fallback. The shipped standalone injector at `.openclaw/extensions/emotional-state-injector/index.js` must be deployed with the plugin so active agents receive only one mood directive.


### Telegram outgoing speech adapter

The shipped `scripts/plan-speech.mjs` accepts JSON on stdin and emits JSON only on stdout: `{ "version": 1, "agentId": "main", "versions": [{ "id": "default", "text": "Final reply" }] }`. Supported agents are `main`, `bernhardine`, `heisenberg`; version IDs are `default`, `de`, `pl` with at most two unique versions. It reads `openclaw.json` through the existing effective configuration contract and uses `emotion.jev.enabled`, the explicit agent switch, and `mode` independently of the incoming runtime's active-only `isEnabled` method.

Canonical sanitation and the 2,000 Unicode code point cap apply to every ElevenLabs invocation, including disabled emotion. Disabled skips Jev and tags while preserving toggle/routing/model/speaker behavior; shadow exposes bounded content-free per-section intent/delivery/action proposals in returned JSON and the stderr summary while synthesizing neutral canonical text; active renders validated metadata. No later clipping or punctuation insertion is allowed. Literal provider directions produce no audio. Both bilingual texts are prepared before one combined outgoing Jev request. The helper's `say-prepared` stdin contract keeps canonical text and annotated speech separate and rejects changed words, unknown tags and excessive tag counts. Legacy `say` remains supported.

Credential resolution reuses `captureChunkingJev` / `resolveJevApiKey`: explicit key, then inherited configured environment name, then only that selected assignment from the private existing `/root/.openclaw/gateway.systemd.env`. The adapter does not evaluate shell text, import the whole environment file, expose credentials in arguments, or log conversation text. Endpoint/model conventions and the 1,000 ms maximum request deadline are unchanged.

Run context is accepted only from the exact trusted workspace's `.plur1bus/speech-context/<sha256>.json` with matching explicit agent/run, private ownership/modes and a live bounded timestamp. Missing or invalid context yields final-text-only planning without a latest-agent fallback. The narrowly scoped host patch forwards `context?.hookContext?.runId ?? params.defaults?.runId` and only `context?.hookContext?.workspaceDir`; cwd and model exec arguments are not identity proof.

Controller rollout artifacts live in `scripts/telegramTts/`. After deploying the plugin runtime modules, preview `python3 scripts/telegramTts/deploy.py --host-patch`; install only after review with `--apply --host-patch`. The installer backs up affected files and copies relevant state/config for evidence, but never writes toggle JSONs or native TTS/talk/Discord/STT settings. It installs the host patch through the existing `apply-media-patch.sh` startup entrypoint and backs up the uniquely identified host bundle. Preview a targeted rollback with `python3 scripts/telegramTts/deploy.py --rollback <snapshot>` and add `--apply` to restore only changed artifact/host files. Rollback refuses files changed after this deployment. See `scripts/telegramTts/README.md` for the concrete deployment sequence.
