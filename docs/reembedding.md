# Re-Embedding: Embedding-Modell wechseln (7.27.0)

Mit Re-Embedding wechselst Du das Embedding-Modell (Anbieter, Modell oder
Dimension), ohne Erinnerungen zu verlieren. Alles ist eine Option: ohne eine
der unten genannten Aktionen verhält sich PLUR1BUS wie 7.26.1. Nichts wird
automatisch migriert, heruntergeladen oder umgestellt.

## Voraussetzungen und Wiederholungen

Eine Textmigration unterstützt einen lesbaren Namespace und die gemeinsam
genutzten Tabellen. Bei mehreren lesbaren Namespaces endet die Planung mit
`reembedding_multiple_namespaces`. Die Bestandsdaten bleiben unverändert.
Ein lokales Modell lässt sich trotzdem vorbereiten: Es wird `ready` und nennt
diesen Code statt eines Migrationsvorschlags.
Generationsnamen dürfen inklusive des automatisch vergebenen Präfixes
`generation-` höchstens 64 Zeichen lang sein.

Vor dem Freeze und vor dem Wechsel wartet die Schreibsperre bis zu 30 Sekunden
auf laufende Schreibvorgänge. Bei `reembedding_writes_pending` kannst du den Wechsel
wiederholen, sobald diese beendet sind. Hat sich die Quelle seit einer
älteren Migration ohne Kopierbeleg geändert, plane die Migration neu.

Änderungen an der Workspace-Richtlinie unterbrechen eine Migration nicht.

Die Grenze von 200 nachzuholenden Neo-Einträgen gilt für alle Workspaces
zusammen. Ältere vorbereitete Vektoren ohne Textprüfsumme kannst du mit einem
erneuten Neo-Lauf aktualisieren. Bei unvollständiger Wiederherstellung bleibt
die Sicherung geschützt.

## Ablauf

1. **Schätzen** (`estimate`): Zeilenzahl, Textmenge, Plattenbedarf und
   Tokenkosten des Ziels. Schreibt nichts. `--probe` bettet 16 Zeilen mit dem
   Ziel ein, um die Geschwindigkeit zu messen (bei bezahlten Anbietern kostet
   das einige Token).
2. **Planen** (`plan`, mit `--dry-run` ohne Speichern): legt eine Migration an
   und gibt einmalig ein Bestätigungs-Token aus. Auf Platte liegt nur sein
   Hash. Haben mehrere Zeilen einer Tabelle dieselbe ID, lehnt der Plan mit
   `reembedding_duplicate_ids` ab, bevor etwas eingebettet wird. Agenten-Tabellen
   bereinigt `scripts/dedupe-memory-ids.mjs`; Gruppen, die kein Paar aus zwei
   aktiven Zeilen sind, müssen von Hand entschieden werden. Ordner mit einer
   Tabelle, deren Name keine gültige Agent-ID ist (Sicherungen), werden nicht
   kopiert und stehen unter `source.skippedPartitions`.
3. **Kopieren** (`run`, `--wait` zeigt Fortschritt und Restzeit): ein
   Hintergrundjob bettet alle Zeilen in eine isolierte Generation
   (`generations/<id>/`) ein. Schreibzugriffe während der Kopie werden per Delta
   nachgezogen. Ist das Rest-Delta klein, hält das Wartungs-Gate die Schreiber
   kurz an, das letzte Delta wird kopiert, danach laufen Validierung und
   Recall-Probe. Die Migration steht dann auf `ready_to_switch`.
   `pause` hält an der nächsten Batch-Grenze an, `run` setzt fort.
4. **Neo-Vektoren** (`neo`, siehe unten): einbetten oder ausdrücklich
   überspringen. Ohne eines von beiden verweigert das Umschalten.
5. **Umschalten** (`switch`, Token nötig): schreibt die Vektorraum-Schlüssel in
   den `embedding`-Block, alle anderen Optionen bleiben. Der neue Runtime prüft
   Bereitschaft, Speichern und Recall und schließt erst dann ab.
6. **Rückweg** (`rollback --acknowledge-lost-writes`): stellt die vorherige
   Generation wieder ein. Was seit dem Umschalten geschrieben oder geändert
   wurde (auch mit `/correct`), liegt nur in der neuen Generation und geht dabei
   verloren; deshalb die Bestätigung. Löschungen bleiben erhalten: Sie werden
   vor dem Zurückschalten in der vorherigen Generation wiederholt. Gelingt das
   nicht, meldet der Rückweg `rollback_deletions_failed`, und die neue Generation
   bleibt aktiv. Agent und Grund stehen im Gateway-Log. Danach den Rückweg
   wiederholen.
   Meldet der Rückweg einen Schreibfehler und steht der Vorgang danach auf
   `rolling_back`, ist offen, ob die Konfiguration geschrieben wurde. Starte
   den Gateway neu. Beim Start wird der Vorgang abgeschlossen oder
   zurückgenommen.

Weitere Aktionen: `list` (Ziele und Migrationen), `status`, `validate
[--catch-up]`, `cancel`, `discard` (entfernt die Zielgeneration einer
abgebrochenen, fehlgeschlagenen oder zurückgerollten Migration; mit Eintrag im
Löschprotokoll), `cleanup [--grace-days N] [--apply]` (Trockenlauf, solange
`--apply` fehlt; Schonfrist 14 Tage), `token` (neues Token nach einem Neustart,
das Token liegt nur im Speicher des Gateways bzw. als Hash).

Ein Ziel wird per Profil (`--target-profile`) oder per `--provider --model
--dimensions` benannt, mit eigenem Endpunkt über `--base-url` und
`--api-key-env`. Einen Fingerprint von Hand brauchst Du nicht.

```bash
openclaw plur1bus-reembedding list
openclaw plur1bus-reembedding estimate --target-profile embeddinggemma-2-768
openclaw plur1bus-reembedding plan --id pilot-1 --target-profile embeddinggemma-2-768 --dry-run
openclaw plur1bus-reembedding plan --id pilot-1 --target-profile embeddinggemma-2-768
openclaw plur1bus-reembedding run --id pilot-1 --wait      # Token wird abgefragt
openclaw plur1bus-reembedding neo --id pilot-1 --neo run   # oder --neo skip
openclaw plur1bus-reembedding switch --id pilot-1
```

Im Dashboard gibt es die Karte "Embedding" (Zielwahl, Schätzung, Fortschritt,
Pause, Abbruch, Verwerfen, Rückweg, Neo-Schritt, Nachziehen, Bereinigung).
Der Neo-Schritt zeigt Zustand und Fortschritt je Workspace und bietet
Einbetten, Pausieren und Überspringen (mit Bestätigung). `Nachziehen` entspricht
`validate --catch-up` (Token wird bei Bedarf neu ausgestellt). Die Bereinigung
läuft erst als Trockenlauf; Löschen ist erst danach und nur nach einer Bestätigung
möglich (Schonfrist einstellbar, Standard 14 Tage). Alle diese Knöpfe brauchen
`operator.admin`; die serverseitig gerenderte Seite zeigt den Stand nur lesend. Sie erscheint mit schreibenden Aktionen
(`controlUi.writeActions: "all"`) und braucht `operator.admin`.

### Neustart während der Validierung

Stirbt der Prozess, nachdem die Kopie den Schreibstopp gesetzt hat und der
Zustand auf `validating` steht, ist die Sperre weg (sie liegt nur im Speicher)
und der Betrieb schreibt weiter. Bei Migrationen der Kopie (mit
Kopiefortschritt im Zustand) setzt `run` oder `validate --catch-up` (Token
nötig; im Dashboard "Fortsetzen" bzw. "Nachziehen") die Migration von
`validating` auf `running` zurück. Der Kopierfortschritt bleibt erhalten:
es folgen ein Delta-Durchgang für die inzwischen geschriebenen Zeilen, dann
Schreibstopp und Validierung wie im Normalablauf. Migrationen ohne
Kopiefortschritt (alter Weg) bleiben unverändert und werden weiter mit
`validate` geprüft; für die Kopie lehnt `validate` ohne Token ab, weil ein
fester Versionsvergleich nach Schreibzugriffen immer "source version drift"
meldete.

## Neo-Kandidatenvektoren

Die Lance-Kopie berührt die Neo-Stores nicht. Deren Kandidatenvektoren liegen
je Workspace in `vectors.<n>.f32` und `vector-index.json`, im alten Raum.

- `neo --neo run` bettet die Statements aus dem Kandidatenindex neu ein (nie
  aus dem Journal, nie `rebuildCandidateIndex`) und legt sie in
  `generations/<id>/neo/<workspace>/` ab. Es werden nur Kandidaten
  eingebettet, die heute einen Vektor haben, bis zu 20.000 je Workspace.
  Der Job ist fortsetzbar (Abgleich nach Id) und nutzt dieselben Provider-
  Grenzen wie die Kopie.
- Beim Umschalten (im Wartungs-Gate) werden wenige nachgekommene Kandidaten
  (höchstens 200) noch eingebettet, dann übernimmt jeder Workspace den neuen
  Sidecar und bekommt eine Raummarke (`vector-space.json`). Mehr als 200 offene
  Ids lassen das Umschalten mit `neo_sidecar_incomplete` scheitern: `neo --neo run`
  nochmal laufen lassen.
- `neo --neo skip` verzichtet ausdrücklich auf die Neo-Vektoren. Die alten
  Vektoren bekommen die Raummarke des Quellraums und werden im neuen Raum nicht
  mehr gelesen (lexikalische Suche). Nach einem Rückweg gelten sie wieder.
- Bis zum Abschluss gilt für Neo der bisherige Raum. Ein Sidecar eines anderen
  Raums liest sich als leer und wird nicht beschrieben, auch bei gleicher
  Dimension. Ohne Marke (jede Installation vor einem Umschalten) ändert sich
  nichts.
- Vektoren von Verhaltenskarten und Turn-Journal werden je Generation im
  Neo-Sidecar ebenfalls neu eingebettet, aus demselben Text wie beim
  ursprünglichen Schreiben (`statement`, sonst `content`; jüngste Revision der
  Journale, nie `rebuildCandidateIndex`). Fortsetzbar wie die Kandidaten. Ohne
  Text (leerer Eintrag, Datensatz nicht mehr in den Journalen) wird nichts
  erfunden: Status und Umschalt-Ergebnis nennen je Workspace `behavior`, `turn`,
  `stale` und `missing` samt `missingIds` (bis 20). Diese Vektoren und
  veraltete Kandidaten verlassen den Live-Index; ihre Zahl steht je Workspace
  in `unmigratedVectors`. Sie bleiben in
  `neo-backup/`. Solange eine Generation den Sidecar übernommen hat
  (`adopted`), verweigern `discard` und `cleanup` ihr Löschen; `cancel` und
  `discard` spielen den alten Sidecar vorher zurück. Gelingt das für einen
  Workspace nicht, meldet `revertSwitch` ihn (`failed`) und gibt die Sicherung
  nicht frei; ein erneuter Aufruf versucht es wieder.
- Die vorherigen Vektordateien bleiben in `generations/<id>/neo-backup/`
  (Hardlink). Schlägt das Umschalten fehl oder wird zurückgerollt, werden sie
  zurückgespielt. Eine Migration vor 7.27 (ohne Kopier-Job) braucht den Schritt
  nicht.

## Link-Index und Semantic Lens

Der private Index und sein Checkpoint unter `<baseDbPath>/_semantic-lens/`,
die älteren Dateien `.plur1bus/link-index.json` und
`.plur1bus/semantic-lens-index.json` sowie der Checkpoint des Link-Index
tragen die Raummarke `embeddingSpace` (Fingerprint-Id).
Eine Datei ohne Marke (von vor 7.27) bleibt gültig, bis eine Generation
umgeschaltet wurde. Danach, und nach einem Rückweg für Dateien der anderen
Seite, gilt der Index als veraltet:

- Semantic Lens und Conversation Reactivation Recall liefern den Basis-Recall
  (Grund `stale_index`), auch über den Rohdatei-Pfad.
- Die Link-Erkennung startet mit leeren Einträgen und baut neu auf (vorhandene
  Jobs, kein Sonderlauf). Unveränderte Hashes überspringen dadurch keine
  Einträge im alten Raum.

## Kosten

`estimate` nennt Zeilen, Zeichen, geschätzte Token und Dauer. Hinzu kommt
bei Neo bis zu eine Einbettung je Kandidat mit Vektor. Bezahlte Anbieter
rechnen pro Token; lokale Profile laufen mit halber Auslastung (Duty Cycle
0,5), damit der Gateway reagiert.

## Pilot zuerst

Probiere den Wechsel zuerst an einem Snapshot oder an einem kleinen Agenten:

1. `./scripts/backup-snapshot.sh` und ein Test-Datenverzeichnis, nie die
   Produktionsdaten.
2. `estimate`, `plan --dry-run`, `run --wait`, `neo --neo run`, `switch`.
3. Recall-Ergebnisse vergleichen, dann `rollback --acknowledge-lost-writes`
   üben.
4. Erst danach den großen Agenten migrieren, mit Sicherung; Chat-Ruhe ist
   für das Umschalten empfohlen, aber keine Voraussetzung (siehe "Umschalten mit
   Delta-Nachzug").

`backup-snapshot.sh` sichert den in `openclaw.json` eingestellten Store nach
`memory/lancedb-namespaced` im Snapshot. Namespaces und Pools neben dem Store
und ein mit `neo.statePath` ausgelagerter Neo-Ordner liegen unter `places/`.
Wartungsskripte lösen `$include`
nicht auf: Gib den Store-Pfad an oder setze `OPENCLAW_CONFIG_PATH` auf eine
Kopie der Konfiguration ohne `$include`. Restore und `reembed-clean --apply`
brauchen immer die vollständige Datei.

## Umschalten mit Delta-Nachzug

Zwischen `ready_to_switch` und `switch` darf weitergeschrieben werden. Das
Umschalten hält ohnehin das Wartungs-Gate; unter diesem Gate zieht es zuerst
alle Schreibvorgänge seit der Validierung nach (dieselbe Delta-Logik, dieselben
Identitäts- und Dimensionsprüfungen und Rücklesekontrolle wie im Freeze), prüft
danach die Zeilenzahl je Tabelle und schreibt die neuen Quellversionen in den
Zustand (`receipts.switchCatchUp`). Erst dann folgen Neo-Schritt-Abschluss und
Konfigurationsumstellung.

- Die Zeit ist auf `freezeMaxMs` begrenzt (dieselbe Kappe wie beim Freeze). Reicht
  sie nicht, gibt das Umschalten das Gate frei, die Migration bleibt
  `ready_to_switch` und `switch` endet mit `reembedding_catchup_timeout`. Der
  Aufruf ist wiederholbar; bereits nachgezogene Zeilen werden nicht neu eingebettet.
  Die Frist gilt für den gesamten Nachzug unter dem Gate, also auch für die
  Neo-Kandidaten.
- Sind mehr als `freezeMaxDeltaRows` Zeilen zu holen, endet er mit
  `reembedding_catchup_too_large`: erst `validate --catch-up`, dann erneut
  `switch`. Ändert sich die Quelle während des Nachzugs noch einmal, lautet der
  Code `reembedding_source_changed` (ebenfalls wiederholbar).
- Neo: Kandidaten, die nach dem Neo-Schritt entstanden sind, bettet das
  Umschalten unter dem Gate nach (höchstens 200 je Lauf); sind es mehr, endet es
  mit `neo_sidecar_incomplete` und der Neo-Schritt läuft erneut. Der Drain der
  Neo-Embedding-Queue hält zwischen Raummarke und Engine-Wechsel an, seine
  Einträge bleiben offen. Es geht nichts verloren.

## Schreibsperre und Freeze

- Das Wartungs-Gate sperrt nicht nur Hooks und Tools: jede Schreiboperation
  des Live-Speichers (`store`, `storeBatch`, `update`, `delete`, `tombstone`,
  `purgeExpired`, `reindex`) wirft während des Gates `migration_switching`
  (wiederholbar). Das gilt auch für Konsolidierung, Kompaktierung, Träume,
  Importe und Crons. Die Ziel-Generation ist ausgenommen. Das Gate prüft nur
  die Sperre dieses Prozesses; der dauerhafte Zustand `switching` wirkt weiter
  über Hooks und Tools.
- Der Freeze (letzte Delta-Runde) ist auf `freezeMaxMs` begrenzt (5 Minuten).
  Danach wird das Gate freigegeben und die Kopie holt ungesperrt nach. Nach
  `maxFreezeAttempts` Versuchen hält sie an. Die Migration bleibt `running` und
  nennt den Grund: `source_not_quiescent`, `reembedding_writes_pending` oder
  `maintenance_gate_unavailable`. Kommt die Quelle nie zur Ruhe, lautet er
  `delta_not_converging`. `run` setzt die Kopie fort, ohne fertige Zeilen neu
  einzubetten. Ebenso fortsetzbar hält die Kopie nach 24 Stunden Laufzeit an
  (`deadline_exceeded`) und bei doppelten IDs, die erst nach dem Plan entstanden
  sind (`reembedding_duplicate_ids`, zuerst bereinigen).
- Kommen während der Kopie Spalten dazu, etwa nach einem Update, ergänzt der Lauf
  sie im Ziel.
- Fällt der Embedding-Anbieter aus (408, 429, 5xx, Verbindungs- oder Zeitfehler),
  wartet die Kopie bis zu zehn Minuten und beachtet dabei `Retry-After`. Danach
  hält sie mit `provider_unavailable` an, bei aufgebrauchtem Guthaben sofort mit
  `provider_quota_exhausted`. Beides setzt `run` fort. Das gilt auch, wenn der
  Anbieter keine Batches annimmt und die Texte einzeln geschickt werden. Schon
  gelieferte Vektoren werden dann beim nächsten Versuch weiterverwendet, solange
  der Prozess läuft. Fehler wie 400, 401, 403
  oder eine falsche Dimension enden weiter in `failed`.
- Lässt sich die Kopie, die Quelle oder die Zustandsdatei gerade nicht lesen oder
  schreiben, etwa bei voller Platte, hält der Lauf mit `target_access_failed`,
  `source_read_failed` oder `state_access_failed` an. Schaffe Platz und starte
  `run` erneut. Nach einem Neustart des Gateways wird höchstens ein Block erneut
  eingebettet. Eine beschädigte Zieltabelle endet in `failed` (`target_damaged`),
  auch wenn sie erst beim Umschalten auffällt. Dann das Ziel verwerfen und neu
  planen.
- Eine Konversation, die in den Freeze fällt, wird nicht verworfen: der Capture
  wartet im Speicher (höchstens 50, bis 15 Minuten) und läuft nach dem Gate. Ein
  Neustart verwirft die Wartenden.
- Ohne jede Migration (kein Eintrag ab `ready_to_switch`, keine aktive
  Generation) registriert die Engine keinen Embedding-Raum: keine Stempel auf
  Link- und Lens-Index, keine Marker-Abfragen. Das Verhalten ist das von 7.26.1.
- `apiKeyEnv` akzeptiert jeden Namen einer Umgebungsvariable und sendet ihren
  Wert als Bearer an den gewählten Endpunkt. Nur für Admins (`operator.admin`);
  den Namen prüfen.

## Eigene Adresse: Bestätigung je Host

Ein Ziel mit eigener Adresse (`--provider openai-compatible --base-url ...`) schickt Erinnerungstexte an diesen Host: die Probe der Planung, die Kopie, die Validierungsprobe, die Probe vor dem Umschalten und die Geschwindigkeitsmessung der Schätzung (16 Zeilen). Dafür braucht der Host eine Bestätigung des Datenabflusses durch einen Admin (`operator.admin`), nie per Chat.

```bash
openclaw plur1bus-reembedding acknowledge-egress --base-url https://embed.example.com/v1
openclaw plur1bus-reembedding egress                       # bestätigte Hosts
openclaw plur1bus-reembedding revoke-egress --base-url https://embed.example.com/v1
```

Im Dashboard (Karte "Embedding", nur mit Admin-Sitzung) erscheint bei einem eigenen Endpunkt derselbe Schritt mit Bestätigungsdialog und "Bestätigung zurücknehmen".

- **Gesperrt ohne Bestätigung:** `plan` (auch `--dry-run`), Start und Fortsetzen der Kopie (`run`, `validate --catch-up`), Validierungs- und Umschalt-Probe, `estimate --probe`. Die Fehlermeldung nennt den Host und den Befehl zum Bestätigen. `estimate` ohne `--probe` (nur Zählen) bleibt erlaubt.
- **An den Host gebunden:** Gespeichert wird der Host-Hash des Decision-Clients (`decisionHostHash`, Host mit Port), derselbe wie bei den Endpunkten der Instanz und beim Decision-Client. Ändert sich der Host (anderer Name oder Port), gilt die Bestätigung nicht; eine bereits geplante Migration wird dann am Start gestoppt, bis der neue Host bestätigt ist. Ein Eintrag, dessen Hash nicht zu seinem Host passt, wird ignoriert.
- **Speicherort:** `control/reembedding-egress.json` im Zustandsverzeichnis (nur Host, Hash, Zeitpunkt; nie ein Schlüssel). Jedes Bestätigen und Zurücknehmen steht im Audit (`destructive-ops.jsonl`, Ereignis `reembedding.egress.acknowledge` bzw. `.revoke`), das Dashboard schreibt zusätzlich seinen eigenen Audit-Eintrag. Lässt sich der Audit-Eintrag nicht schreiben, wird nicht bestätigt.
- **Unverändert:** der OpenAI-Standardweg (ohne Adresse), `local-transformers` und die Instanz-Ziele `instance-<profil>`. Deren Endpunkte tragen ihre eigene Bestätigung (siehe `docs/security-local-inference.md`); ohne sie sind sie `egress-blocked`.
- Ein Rückweg-Plan (`rollback`) auf eine frühere eigene Adresse braucht dieselbe Bestätigung.

## Ziel auf der Inferenz-Instanz

Mit einem konfigurierten `localInference`-Block (`docs/local-inference.md`) erscheinen in der Zielliste Einträge `instance-<profil-id>` (Art `instance`, Anbieter `local-inference`). Der Fingerprint hängt am Profil (Modell, Dimension, Präfixe, Hash des Modells), nie an einer Adresse oder einem Port; ein Neustart mit neuem Port ändert ihn nicht. Der Vektorraum bleibt nur gültig, wenn der bedienende Endpunkt dasselbe Modell liefert; Hash-Angabe, Dimension und Referenzprüfung werden geprüft, und ein Endpunkt mit anderer Identität wird nie gewählt. Ohne `localInference` (oder bei `uses.embeddingTarget: off`) ist ein solches Ziel `target_unknown`. Die Kopie läuft als Hintergrund-Last; ein Schlüssel gehört nie zum Ziel. Die Dashboard-Karte "Lokale Instanz" zeigt, welche Endpunkte ein Profil bedienen.

## Grenzen

- Der Textraum ist der Standard. Der Medienraum (`space: "media"`) ist nur mit aktivem `mediaSpace` planbar, siehe den Abschnitt "Medienraum".
- Der Embedding-Drain (agent_end, Neo-Embedding-Queue) hält an, solange die
  Raummarke des Sidecars nicht zum Raum der laufenden Engine passt (zwischen
  Raummarke und Engine-Wechsel). Er schreibt dann weder Vektor noch Zielzeile
  noch Queue-Status (`vectorSpaceHold`); die Einträge bleiben offen und laufen
  nach dem Wechsel im neuen Raum. Ohne Migration ändert sich nichts. Ein Absturz mitten im Umschalten lässt die Raummarke
  stehen; der Sidecar liest sich dann als leer, bis `revertSwitch` bzw. der
  Rückweg ihn zurückspielt.
- Ein Prozess-Register (je Neo-Root) hält den aktiven Raum. Ein Worker-Thread
  ohne Registrierung prüft die Marke nicht.

## Medienraum

Die Maschine plant und kopiert auch den Raum `media` (`docs/media-space.md`), aber nur, wenn der Aufrufer die Medienteile einreicht (Abhängigkeit `mediaSpace`, Einbetter für `media`, Quellfilter des Lance-Backends). Ohne diese Teile bleibt `space: "media"` abgelehnt und der Textpfad ist unverändert. Ohne `mediaSpace.enabled` gibt es nichts zu migrieren.

- **Quelle ist die Blob-Kopie, nicht `text`.** Der Einbetter liest die Kopie aus dem Agent-Store, prüft ihren sha256 (`blobSha256`) und wandelt bei Bedarf (OGG/Opus nach WAV, WebP nach JPEG) mit ffmpeg. Weicht der Hash ab, ist die Datei verändert und die Zeile bleibt zurück.
- **Eigene Wurzeln:** Generationen des Medienraums liegen unter einem eigenen Zustandsordner (`media-space/`), nie im `generations/`-Ordner des Textraums. Der Neo-Sidecar-Schritt entfällt.
- **Zeilen, die zurückbleiben:** Sie bleiben im alten Raum, sind danach nicht mehr suchbar und stehen mit Zahl und Ids im Bericht (je Zustand höchstens 200 Ids; die Zahl ist vollständig). Gelöscht werden sie nur per Admin-Befehl (`media delete`).
  - `blob_missing`: keine Kopie vorhanden.
  - `too_large`: nur Verweis, keine Kopie.
  - `no_decoder`: Kopie vorhanden, aber ffmpeg ist aus oder fehlt (Sprachnachricht, WebP). Schaltet der Admin ffmpeg ein, kann ein neuer Plan die Zeile aufnehmen.
  - `blob_changed`, `rejected`, `modality_unsupported`.
- **Auslöser:** Wechsel von Modell, Artefakt-Hash, Vorverarbeitung oder Fingerprint. Ein Hostwechsel mit gleichem Fingerprint und bestandener Referenzprüfung löst nichts aus. Modalität und Vorverarbeitung gehen in das Feld `prefixScheme` des Fingerprints; Textprofile bleiben bytegleich.
- **Wartungs-Gate:** Es gilt auch für den Medien-Pool, der Worker pausiert während der Kopie.
- **Kosten:** Die Schätzung rechnet Dateien mal gemessene Zeit je Modalität (CPU: Bild 6,0 bis 7,9 s, Audio 0,8 bis 3,2 s mit starker Streuung). Ein Bild je Anfrage, der Endpunkt ist seriell. Geht der Inhalt an einen externen Host, braucht der Host die Medien-Bestätigung.
- `openclaw plur1bus media reembed [report|plan|token|run|pause|catchup|cancel|status|switch|switchback|rollback|discard|cleanup]` ist die Oberfläche des Medienraums (Einzelheiten in `docs/media-space.md`). `plur1bus-reembedding` lehnt `space: "media"` weiter ab (`space_not_supported`). Der Lauf endet bei `ready_to_switch`; Umschalten, Rückweg und Verwerfen sind eigene Befehle derselben Oberfläche (Raumregister, Neustart nötig, siehe `docs/media-space.md`); die Karte „Medienraum“ der App bedient alle diese Schritte mit Dialogen und zeigt den Zustand lesend auch auf der SSR-Seite. Zeilen, die beim Einbetten dauerhaft scheitern (`embed_failed`), bleiben wie die ohne Kopie im alten Raum und stehen im Bericht; ein Ausfall des Endpunkts bricht den Lauf nie über eine Zeile ab.

### Wartung bestehender Tabellen

Ohne Pfad wählt `scripts/migrate-missing-columns.mjs` den aktiven Schreibpfad aus der Konfiguration. Die Prüfung verwendet dieselben nachrüstbaren Felder wie das Öffnen einer Texttabelle. Verwaltungsordner werden ausgelassen. Einem Agentenverzeichnis ohne Tabelle folgt eine Fehlermeldung. Bei einem Probelauf für Neo-Arbeitsbereiche bleiben alte temporäre Dateien erhalten. Eine ungültige Vektorkomponente stoppt die Übernahme vor dem Umschreiben des betroffenen Arbeitsbereichs.

Beim Schließen einer Registrierung hält die Engine ihre Hintergrundarbeit an und wartet innerhalb des Zeitbudgets auf laufende Speicheroperationen. Nach dem Abschluss entfällt die Zeitwarnung. Für positive Scheduler-Grenzen unter eins gilt der jeweilige Standard. Die Deploy-Prüfung kennzeichnet erfolgreich reparierte Laufzeitdateien mit `FIXED`.
