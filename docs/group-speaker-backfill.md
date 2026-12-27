# Gruppensprecher im Bestand nachtragen

Mit 7.21.12 kann `scripts/group-speaker-backfill.mjs` alte LanceDB-Zeilen mit
`origin=group` nachtragen. Es liest das SQLite-Transkript des jeweiligen Agenten
und verwendet dieselben Funktionen wie der Capture für Nachrichteninhalt,
Sprecherspalten, Kopf und Embedding-Text. Neo-Journale und gemeinsame Pools
gehören nicht zu diesem Lauf.

## Trockenlauf

Auf dem Host aus dem installierten Plugin-Verzeichnis aufrufen. Node 24 oder
neuer muss SQLite und zstd unterstützen.

```bash
PLUR1BUS_STATE_DIR="${OPENCLAW_HOME:-$HOME/.openclaw}"
PLUR1BUS_AGENTS_DIR="$PLUR1BUS_STATE_DIR/agents"
PLUR1BUS_STORE_DIR="$PLUR1BUS_STATE_DIR/memory/lancedb-namespaced"

node scripts/group-speaker-backfill.mjs --agent main --json \
  --openclaw-home "$PLUR1BUS_STATE_DIR" --agents-dir "$PLUR1BUS_AGENTS_DIR" \
  --base "$PLUR1BUS_STORE_DIR"
```

Diese Pfade sind die Standardwerte. Bei gesetztem `baseDbPath` oder benannten
Namespaces den aktiven Schreibpfad verwenden. Ohne `--base` löst das Skript
ihn wie die anderen Wartungsskripte aus `openclaw.json` auf. Die Quelle pro
Agent ist `<agents-dir>/<id>/agent/openclaw-agent.sqlite`. `--all` wählt
ausdrücklich alle Agententabellen unter dem Schreibpfad.

Der Trockenlauf ändert den Speicherbestand nicht und ruft keinen
Embedding-Dienst auf. Bei WAL-Daten liest das Skript eine mit
`node:sqlite.backup` erstellte Momentaufnahme bestätigter Transaktionen.
Unter Linux und macOS öffnet SQLite dazu Kopien von Transkript-DB und WAL.
So bleiben DB, WAL und SHM der Quelle unverändert. Unter Windows öffnet
SQLite die Quelle schreibgeschützt und verwendet seine eigenen Dateisperren.
Dabei kann SQLite Lesemarken in der SHM-Datei ändern. Die temporären
Dateien haben unter Unix Modus `0600`, ihr Verzeichnis `0700`. Sie werden
auch bei einem Fehler entfernt. Das gilt auch beim Anwenden.

Fehlt `node:sqlite.backup`, eine Node-Version mit dieser Schnittstelle
verwenden oder den Gateway stoppen und ein checkpointetes Transkript
bereitstellen. Das Skript versucht es höchstens dreimal. Unter Linux und
macOS prüft es die Dateimetadaten. Unter Windows prüft es, ob eine andere
SQLite-Verbindung während des Backups Änderungen bestätigt hat. Bleibt das
Transkript gesperrt oder ändert es sich weiterhin, den Gateway stoppen oder
das Transkript checkpointen.

`--json` meldet je Agent und Rolle `eligible.byEvent` für Gruppenbelege aus
dem Ereignis und `eligible.bySession` für Belege aus der Sitzungszuordnung.
`noSender` zählt passende Ereignisse ohne nutzbare Absender-ID.
`noGroupEvidence` zählt Treffer mit Absender-ID, bei denen die Gruppe der
Erinnerungszeile unbelegt bleibt. `noSenderName` erfasst belegte Nutzer ohne
darstellbaren Namen oder Handle. `counts.assistant.noTurnPartner` zählt
noch zu prüfende Assistant-Zeilen ohne belegte Nutzerzeile zur selben
`sourceTurnId`.
`tooShort` zählt kurze Texte, für die das Zuordnungsfenster nur
Teiltreffer liefert. `ambiguousUnresolved` zählt durch weitere Treffer
im erweiterten Fenster verworfene Zuordnungen. `inactive` zählt abgelaufene
Zeilen und Zeilen mit einem anderen Status als `active`. Ein leeres
Statusfeld gilt als `active`.

Im Feld `transcript` zählen `group` und `withSender` die expliziten
Gruppenereignisse bzw. die darunter mit Absender-ID. `sessionConversations`
meldet `available` oder `unavailable`. `readMode` zeigt `immutable`,
`wal-backup` oder bei fehlender Quelle `missing`. Je Klasse erscheinen bis
zu fünf Beispiele mit Zeilen-ID, SQLite-Sitzungs-ID und Sequenznummer sowie
Kopf, soweit belegt. Ungültige Zeilen-IDs erscheinen als Hash. `selected`
berücksichtigt `--limit`, die Zuordnungsklassen zählen den gesamten
gescannten Bestand.

### Wann eine Zuordnung zählt

- Eine Nutzerzeile mit `origin=group` braucht ein passendes `user`-Ereignis
  mit Absender-ID und einem darstellbaren Namen oder Handle. Die Gruppe ist
  durch `chatType=group` und den Chatbezug im Ereignis belegt. Fehlt die
  Chatart, kann die SQLite-Sitzung den Beleg liefern. Sie muss über
  `session_conversations` genau eine Gruppe als `primary` haben. Eine
  zweite Gruppenunterhaltung oder ein Direktchat schließt den
  Sitzungsnachweis aus, auch bei `related`- oder
  `participant`-Verknüpfungen.
- Beim Sitzungsnachweis kommt der Thread aus `conversations.thread_id`
  oder dem Thema in `peer_id`. Ein gesetzter Zeilen-`sessionKey` muss
  exakt zum Ereignis passen. Bei der Sitzungszuordnung kann der
  Schlüssel auch aus `session_windows` stammen.
- Mit den Konversationstabellen stammt der Titel aus dem jüngsten
  `requesterOrigin.groupChannel` zur selben Chat-ID
  (`requesterOrigin.conversationId`, bei `peer_id` ohne Themensuffix).
  Die Titelsuche vergleicht Chat-IDs ohne Beachtung der Großschreibung.
  Fehlt ein solcher Titel, steht im Kopf nur der Name oder Handle.
  `conversations.label` wird dafür nie gelesen. Fehlen die Tabellen
  oder die benötigten Spalten, gilt die bisherige Regel mit
  Gruppenbeleg und darstellbarem Kopf direkt aus dem Ereignis.
- Unter 40 Zeichen muss der Text nach der Leerraum-Normalisierung
  der ganzen Nachricht entsprechen, einschließlich aller Textblöcke.
  Ab 40 Zeichen genügt ein wörtlicher Treffer in einem Nachrichtenblock. Bei
  Originalen über dem konfigurierten `captureMaxChars` (Standard 15.000)
  muss ein gemeinsamer wörtlicher Anker von mindestens 40 Zeichen genau
  ein passendes Ereignis belegen. Die aktuelle Längengrenze zählt.
- `createdAt` der Zeile, ersatzweise `sourceTimestamp`, muss 0 bis 20
  Minuten nach `transcript_events.created_at` liegen, einschließlich
  der Grenzen. `--window-minutes <n>` ändert die Obergrenze.
- Mehrere Volltreffer sind zulässig, wenn Sprecher-ID, Gruppe und Thema
  übereinstimmen. Das jüngste passende Ereignis liefert den Kopf.
  Widersprechen sich die Antwortbezüge, bleibt `replyToId` leer.
  Texttreffer 24 Stunden vor bis 20 Minuten nach dem Zeilenzeitpunkt
  können die Zuordnung ausschließen. Das gilt bei abweichendem Sprecher
  oder Ort sowie bei fehlender Absender-ID, fehlendem Namen oder fehlendem
  Gruppenbeleg. `--ambiguity-before-minutes <n>` und
  `--ambiguity-after-minutes <n>` ändern die beiden Grenzen.
  Innerhalb des Zuordnungsfensters gilt die Prüfung immer.
- Eine Assistant-Zeile übernimmt ausschließlich Gruppentitel und Thread
  aus einer belegten Nutzerzeile mit demselben `sourceTurnId`. Der
  Sprecher ist der Agent mit der ID und dem Namen aus seiner
  Konfiguration. Widersprüchliche Orte verhindern die Zuordnung.
- Alle Teile einer `chunkGroupId` müssen gemeinsam zuordenbar sein und
  ein Ereignis teilen. Bereits zugeordnete Zeilen und Zeilen ohne
  unterstützte Rolle bleiben stehen.

## Anwenden

Während `--apply` gilt die exklusive Sperre
`<openclaw-home>/.locks/plur1bus-deploy.lock`. Ohne Vorbelegung wartet
das Skript bis zu 30 Sekunden auf `flock`. Bei belegter Sperre oder
fehlendem `flock` bricht es vor dem Schreibvorgang mit der jeweiligen
Fehlermeldung ab. Wer dieselbe Sperre schon exklusiv hält, etwa mit
`flock -x <Datei> <Kommando>` oder über einen offenen Deskriptor,
übergibt dem Skript `PLUR1BUS_DEPLOY_LOCK_HELD=1` und hält die Sperre
bis zu dessen Ende. Der Bericht meldet dann `deployLock: "held-by-caller"`.
Wartende Läufe des Schutz-Crons können sich bei einem langen Nachtrag
aufstauen und laufen nach der Freigabe nacheinander ab.

Gateway und andere Wartungsschreiber stoppen. Der Backfill verlangt
unter Linux `inactive` oder `failed` für die systemd-User-Unit
`openclaw-gateway` und auf allen Systemen eine lesbare Prozessliste ohne
OpenClaw-Gateway oder eingebetteten Agentenlauf. Die Agententabellen müssen die 7.21.11-Spalten bereits
enthalten. Nach dem Stoppen einen neuen Snapshot erstellen und den im
Feld `dir` gemeldeten Pfad verwenden.

```bash
node scripts/snapshot-store.mjs create --json \
  --state-dir "$PLUR1BUS_STATE_DIR" --base-db-path "$PLUR1BUS_STORE_DIR"
```

```bash
node scripts/group-speaker-backfill.mjs --agent main --apply --json \
  --snapshot "$PLUR1BUS_SNAPSHOT_DIR" \
  --openclaw-home "$PLUR1BUS_STATE_DIR" --agents-dir "$PLUR1BUS_AGENTS_DIR" \
  --base "$PLUR1BUS_STORE_DIR"
```

`PLUR1BUS_SNAPSHOT_DIR` ist der Pfad aus dem Snapshot-Bericht. Das Skript
prüft dessen Prüfsummen und vergleicht den Snapshot mit dem aktuellen
Store. `--limit <n>` begrenzt die Schreibmenge über alle gewählten Agenten.
Eine Gruppe von Teilstücken, die nicht mehr in das Limit passt, bleibt
für einen weiteren Lauf liegen.

Das Skript schreibt Text, Summary, Modus und Vektor zusammen mit `speakerName`,
`speakerId`, `speakerKind`, `groupTitle`, `threadId` und `replyToId` in einer
LanceDB-Transaktion je Agent. Der Merge verwendet das vollständige Schema
und übernimmt die übrigen Spalten direkt aus den vorhandenen Arrow-Daten.
Der Text der Einbettung folgt
`embedding.cleanText`. Nur der konfigurierte Embedding-Anbieter braucht
gegebenenfalls Netz, etwa bei einer Remote-API oder fehlenden lokalen
Modellartefakten. Bei Bedarf kann `--embedding-api-key-env <NAME>` wie bei
`reembed-clean.mjs` einen Schlüssel aus der Umgebung verwenden. Die
Vektordimension und eine vorhandene Store-Identität müssen passen.
Trockenlauf und Audit nennen das in `embedding.model` eingetragene Modell.
Bei fehlender Store-Identität genügt weiterhin die Prüfung der Dimension.

LanceDB optimiert die Tabelle samt vorhandenen Indizes. Bei Bedarf legt
das Skript den Volltextindex auf `text` an. Ein separater Node-Prozess
prüft pro geänderter Tabelle einen Begriff aus einem neuen Kopf und einen
Begriff aus dem bisherigen Text mit den Volltextlimits 30 und 100. Dazu
kommt eine Vektorabfrage. Scheitert die Prüfung oder stürzt der Kindprozess
ab, endet der Lauf mit „Tabelle vor Gateway-Start aus dem Snapshot
wiederherstellen“.

Das Audit liegt neben dem Speicher unter
`<base>/../.adaptive-learning/group-speaker-backfill.*.jsonl`. Je geänderter
Zeile enthält es die ID, Ereignisreferenz, Belegart, gehashte Sprecher-ID, den Kopf
und die Text-Hashes vor und nach der Änderung. Bis zum Ende der Abfrageprüfung
steht das Audit in einer `*.pending.jsonl`. Nach einer Unterbrechung einen
Snapshot des aktuellen Stands nehmen und erneut starten. Der Lauf prüft
anhand des Audits, ob der Commit erfolgt ist, und holt bei Bedarf die
Indexwartung und Abfrageprüfung nach. Bei einer fehlgeschlagenen
Abfrageprüfung ist der Snapshot von vor dem Backfill der Rückweg.

## Rollback

Den Gateway stoppen und den Snapshot von vor dem Backfill wiederherstellen.
Das setzt den ganzen Store und die mitgesicherten Ordner außerhalb auf den
Snapshot-Stand zurück. Die Wiederherstellung legt den bisherigen Speicher
daneben ab. Auch `run-state.json` und `merge-proposals.jsonl` kommen zurück,
die ersetzten Dateien bleiben daneben liegen. Archivierte Erinnerungen werden
nur ergänzt, vorhandene Archivdateien nie ersetzt.

```bash
node scripts/snapshot-store.mjs restore --json \
  --state-dir "$PLUR1BUS_STATE_DIR" --base-db-path "$PLUR1BUS_STORE_DIR" \
  --id "$(basename "$PLUR1BUS_SNAPSHOT_DIR")"
```

Der Node-Restore gleicht die vorbereitete Kopie mit den später bestätigten Löschungen ab. Bei einer aktiven Generation muss die aktuelle Konfiguration den Schreibpfad eindeutig zuordnen. Schlägt der Abgleich fehl, bleibt der bisherige Speicher aktiv. Meldet die CLI `carry-over-incomplete`, hat der Austausch bereits stattgefunden. Prüfe vor dem Neustart die genannten Ordner im ausgegebenen Vorgängerpfad.

Für einen Rückweg auf 7.21.10 ist der Snapshot von vor der
7.21.11-Tabellenmigration erforderlich. Alternativ lassen sich offline nach
einem Snapshot die sechs Sprecherspalten mit `table.dropColumns` aus jeder
Tabelle entfernen. Dabei bleiben vorhandene Köpfe in Text und Summary.
`captureGroupSpeakerContext` vor dem Neustart mit 7.21.10 aus der
Konfiguration entfernen, falls der Schlüssel gesetzt ist.
