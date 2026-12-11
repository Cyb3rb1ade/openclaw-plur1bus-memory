# Medienraum (7.27.0)

Der Medienraum legt Bilder und Sprachnachrichten aus Chats als Vektoren in einem eigenen Store ab, getrennt vom Textraum. Der Textraum bleibt unverändert (OpenAI `text-embedding-3-large`, 3072 Dimensionen); der Medienraum nutzt EmbeddingGemma 2 mit 768 Dimensionen und eine eigene Einbettungs-Identität.

**Stand dieses Pakets:** Aufnahme, Speicher, Worker, Bildbeschreibung, Löschen, Aufbewahrung, Re-Embedding (mit Umschalten, Rückweg und Verwerfen), CLI und Messwerkzeug sind gebaut. Die Suche nach Medien im Recall (eigener Arm, Aufnahme ins Rerank-Fenster, Block `<memory-media>`) ist **nicht** Teil dieses Stands. Die Schlüssel unter `mediaSpace.recall` werden geprüft und gespeichert, aber nichts liest sie: Medien werden aufgenommen und eingebettet, aber noch nicht in Antworten gefunden.

**Alles ist Option, Standard aus.** Ohne den Block `mediaSpace` und ohne die neuen `localInference`-Schlüssel (`uses.mediaEmbedding`, `uses.imageDescription`, `local.slots.media`, `local.slots.vision`, `local.litert`) verhält sich PLUR1BUS wie ohne dieses Paket: kein Modul des Medienraums wird geladen, kein Timer, kein Netzaufruf, kein Kindprozess, keine Datei, keine neue Zeile in `/plur1bus state`. Installation, Download, Start, Egress-Bestätigungen und jede Änderung gibt es nur durch eine ausdrückliche Admin-Aktion (CLI oder Dashboard mit `operator.admin`), nie per Chat.

## Was aufgenommen wird

- **Quelle:** `agent_end` liest die Anhänge `__openclaw.media[]` der Nutzernachrichten. Der Host wird nicht verändert.
- **Typ:** Er wird aus den Magic-Bytes bestimmt, nicht aus `kind` oder `contentType`. Bild (JPEG, PNG, mit ffmpeg auch WebP) und Audio (OGG/Opus, MP3, WAV; FLAC nur, wenn die Tiefenprobe es bestätigt). Video, Dokumente, Sticker und animierte Formate werden nicht erfasst.
- **Chat-Arten:** Mit `enabled` sind Direktchats an, Gruppen nur über den eigenen Admin-Schalter `capture.chatKinds.group`. Kanäle und nicht bestimmbare Chats werden nie aufgenommen. Die Art kommt aus dem Session-Key.
- **Nutzerbeweis:** Ohne bewiesenen Nutzer des Zuges entfällt die Aufnahme dieses Mediums still. Sie wird nicht nachgeholt; nur der Abgleichlauf (unten) holt sie später nach.
- **Pfade:** Nur unter den Medienverzeichnissen des eigenen Agenten (`resolveInside`, `realpath`, keine Symlinks). Die Datei wird im Hook nur per `stat` geprüft; Hashen, Dekodieren und Einbetten laufen im Worker.
- **Zeitgrenze:** `capture.sinceMs` (bei `mode: on` der Zeitpunkt der Aktivierung) schneidet ältere Medien des vollen Sitzungsverlaufs ab.

## Speicher

| Was | Ort |
|---|---|
| Medienzeilen und Vektoren | `{baseDbPath}/_media/<agentId>/` (eigene Tabelle, eigene Identität) |
| Kopie der Datei | `{baseDbPath}/_media/<agentId>/blobs/<sha256[0:2]>/<sha256>.<ext>` (Verzeichnisse `0700`, Dateien `0600`) |
| Aufträge | `{baseDbPath}/.media-queue/<agentId>/` |

Der Store wird erst beim ersten Schreiben nach der Admin-Aktivierung angelegt, nie beim Start und nie lesend. Namen mit `_` oder `.` am Anfang überspringen das Text-Inventar; ein 768-d-Store neben den Textstores bricht dort nichts.

Die Kopie ist die Quelle für das Re-Embedding. Bilder werden mit ffmpeg-Schalter auf `blob.imageMaxEdgePx` (1024) verkleinert und als JPEG abgelegt; ohne ffmpeg bleibt das Original (JPEG oder PNG), wenn es unter `maxBlobBytes` liegt, sonst bleibt nur ein Verweis (`blobState: too_large`). Audio wird als Original abgelegt, die WAV für das Einbetten ist ein Wegwerfpuffer. Der Agent liest die Originaldatei nie; sie liegt nicht im Prompt.

Zeilen tragen immer `sessionKey` und `origin`, `scope` ist `agent-private`. Text, der aus dem Medium abgeleitet wurde (Host-Transkript, Bildbeschreibung), steht roh in der Zeile und ist als maschinell markiert (`derivedTextMachine`).

## Inbetriebnahme, Schritt für Schritt

Der Block `mediaSpace` gilt für alle Agenten; die Stores sind je Agent getrennt. `media enable` und `media disable` kennen kein `--agent`. Jede Schreibaktion meldet `restartRequired: true`: der Block wird beim Start der Engine gelesen.

1. **Instanz einrichten** (siehe `docs/local-inference.md`): ein Endpunkt oder der lokale Slot `media`, dazu `uses.mediaEmbedding` auf `auto`, `gpu` oder `local`. Ein externer Endpunkt braucht `media endpoint` und `media ack --kind embedding`.
2. **Beobachten:** `openclaw plur1bus media enable --mode shadow` setzt `enabled` und `capture.mode: shadow`. Der Aufnahmeschritt zählt nur (Medium vorhanden, Pfad vorhanden, `stat` ok, Zeitstempel lesbar) und legt nichts an. `media status` zeigt die Zähler.
3. **Zähler auswerten.** Das ist ein Betriebstor, kein Bauteil: `capture.mode: on` lässt sich nur setzen, wenn die Zähler ausgewertet sind (`--shadow-evaluated`) und die Betriebsgrenzen stehen. Passen die Zähler nicht zum erwarteten Ereignisformat, bleibt `on` aus.
4. **Betriebsgrenzen setzen:** `maxFileBytes`, `maxBlobBytes`, `maxStoreBytes`, je erlaubter Modalität `maxAudioSeconds` bzw. `maxImagePixels`. Die Spezifikation nennt keine Zahlen; der Admin setzt vorläufige Obergrenzen zum Schutz von Platte und CPU.
5. **Einschalten:** `openclaw plur1bus media enable --mode on --shadow-evaluated --max-file-bytes … --max-blob-bytes … --max-store-bytes … [--max-audio-seconds … --max-image-pixels …]`, danach Gateway-Neustart. `capture.sinceMs` wird dabei auf den Zeitpunkt der Aktivierung gesetzt.
6. **Optional:** ffmpeg (`media ffmpeg detect|on|off`), Bildbeschreibung (`media describe on --max-per-hour N`), Abgleichlauf (`mediaSpace.reconcile.enabled`), Gruppen (`media enable --chat-kind group`).

Messschwellen (relatives Tor, `minScore`, `maxSlots`, Frist des Arms) bleiben `null`, bis der erste Messlauf vorliegt. Sie sind keine Betriebsgrenzen.

## Config `mediaSpace`

Alle Schlüssel sind optional; unbekannte Schlüssel lehnt der Normalisierer ab. Mit `enabled: false` sind alle Modi, Chat-Arten und Schalter unwirksam.

| Schlüssel | Standard | Bedeutung |
|---|---|---|
| `enabled` | `false` | Hauptschalter |
| `modalities.image`, `modalities.audio` | `false` | erlaubte Modalitäten |
| `capture.mode` | `off` | `off`, `shadow`, `on` |
| `capture.sinceMs` | `null` | nur Medien ab diesem Zeitpunkt; bei `on` Pflicht |
| `capture.chatKinds.direct` / `.group` | `true` / `false` | wirksam erst mit `enabled` |
| `capture.maxFileBytes`, `maxAudioSeconds`, `maxImagePixels` | `null` | Betriebsgrenzen, Pflicht für `on` |
| `capture.queueCap`, `capture.maxAttempts` | `200`, `null` | Warteschlange, Wiederholungen |
| `blob.imageMaxEdgePx` | `1024` | Ziel der Verkleinerung (nur mit ffmpeg) |
| `blob.maxBlobBytes`, `blob.maxStoreBytes` | `null` | Betriebsgrenzen, Pflicht für `on` |
| `transcode.ffmpeg`, `transcode.ffmpegPath` | `false`, leer | Admin-Schalter, nur Erkennung |
| `describe.enabled`, `describe.maxPerHour` | `false`, `null` | Bildbeschreibung; mit `enabled` ist `maxPerHour` Pflicht |
| `recall.*` | `off` / `null` | in diesem Stand ohne Wirkung (Recall folgt) |
| `storage.retentionDays` | `null` | unbegrenzt; mit Frist läuft `expiresAt` ab |
| `storage.archiveRetentionDays` | `30` | Ablauf des Medien-Archivs |
| `storage.snapshot` | `true` | `false` schließt `_media` und `.media-queue` aus Snapshots aus |
| `reconcile.enabled` | `false` | Abgleichlauf |

## Worker und Bildbeschreibung

Ein Worker im Plugin (ein `unref()`-Timer, gestartet am `gateway_start`, gestoppt am `gateway_stop`) arbeitet die Aufträge ab. Er läuft nur, wenn `mediaSpace.enabled` gesetzt ist. Er ist kein Cron und kein Eintrag in der Job-Tabelle. Er prüft das Wartungs-Gate, liest die Datei, bestimmt den Typ, bildet sha256, wandelt bei Bedarf, legt die Kopie atomar ab, bettet in der Hintergrundklasse der Instanz ein und schreibt die Zeile. Er läuft nie parallel zu einem Re-Embedding des Medienraums.

Zustände: `blob_missing`, `rejected` (zu groß, zu lang, defekt, falsches Format; `no_decoder` bei WebP oder OGG/Opus ohne ffmpeg) und `instance_unavailable` (zurückgestellt, begrenzt wiederholt). Ein Absturz zwischen Auftrag und Zeile erzeugt keine Dopplung: die Zeilen-Id ergibt sich aus Quell-Nachricht, Index und Hash.

Chat-Befehle (nur Admin, nur in einem Zug eines Menschen; bei jedem Aufruf wird die Berechtigung für zerstörende Befehle geprüft): `/plur1bus media status`, `/plur1bus media run` (ein Durchlauf), `/plur1bus media reconcile <seit-ms> [bis-ms]`.

**Bildbeschreibung** ist eine eigene Option. Ein Hintergrund-Job beschreibt Bilder auf Deutsch über einen Endpunkt mit `description` (GPU-Host zuerst) oder den lokalen Slot `vision`. Der Text ist maschinell und unsicher: Messungen haben gezeigt, dass Wahrzeichen und Eigennamen erfunden werden (das Brandenburger Tor wurde als "Pantheon in Rom" beschrieben). Lokal belegt eine Beschreibung rund 40 Sekunden vier Threads, darum ist `describe.maxPerHour` Pflicht. Die Beschreibung wird nie als Textzeile in den Textraum geschrieben.

## LiteRT-LM: Backend im Modellnamen

LiteRT-LM erwartet `<id>[,<backend>[,<max-tokens>]]`. Für Profile und `mediaEmbedding.model` eines `litert-lm`-Endpunkts sind nur `,cpu`, `,gpu`, `,npu` und optional `,<Ganzzahl>` erlaubt. Das Backend ändert die Zahlen leicht und gehört deshalb zur Identität des Medienraums (Fingerprint): Profil und Endpunkt tragen dasselbe Suffix, ein anderes Backend braucht ein eigenes Profil und ein Re-Embedding. Der verwaltete Platz sendet `<id>,cpu`. Einzelheiten stehen in `docs/local-inference.md`.

## Audio und Bilder: Wandlung mit ffmpeg

LiteRT-LM 0.20.1 lehnt OGG/Opus ab (Telegram-Sprachnachrichten) und ebenso WebP. MP3, WAV und JPEG gehen. Darum gilt:

- Ohne ffmpeg-Schalter werden nur MP3, WAV (FLAC nach Tiefenprobe), JPEG und PNG eingebettet. Sprachnachrichten und WebP werden mit `rejected: no_decoder` abgewiesen; das Host-Transkript liegt trotzdem als Textzeile vor.
- Mit `transcode.ffmpeg: true`: OGG/Opus nach WAV (16 kHz, mono), WebP nach JPEG, Verkleinerung auf `imageMaxEdgePx`.
- ffmpeg wird nur erkannt (`ffmpegPath` oder `PATH`), nie heruntergeladen. Aufruf mit fester Argumentliste ohne Shell, `-nostdin`, erzwungenem Eingangsformat aus der Magic-Byte-Bestimmung, `-threads 1`, Zeit-, Größen- und Dauergrenze, niedriger Priorität, eigenem `0700`-Temp-Verzeichnis. stderr wird nie gespeichert oder geloggt.
- Das ffmpeg-Kind bekommt eine Minimal-Umgebung (`PATH=/usr/bin:/bin`, `TMPDIR`, `HOME` und `LANG` zeigen auf den Temp-Ordner, der zugleich das Arbeitsverzeichnis ist): kein Gateway-Schlüssel, kein Token, nichts vom Eltern-Prozess. Die Eingabe ist eine fremde Datei, ein Fehler im Decoder findet so nichts zu lesen.
- Die Tiefenprobe (`media detect`) prüft mit einer festen, eingebauten OGG/Opus-Probe, ob die Wandlung funktioniert.
- Kein JS- oder WASM-Decoder.

## Abgleichlauf

`mediaSpace.reconcile.enabled` (Standard aus) trägt Medien aus dem Host-Transcript nach, die keine Zeile haben. Er liest nur und nur den eigenen Agenten, mit ausdrücklichem Zeitfenster (`/plur1bus media reconcile <seit-ms> [bis-ms]`). Er füllt auch die Lücken, die entstehen, wenn der Nutzerbeweis eines Zuges fehlte.

## CLI

`openclaw plur1bus media <verb>`. Lesen (`status`, `queue`) braucht `operator.read` und zeigt nur Zähler, nie Inhalte, Pfade oder Texte. Alles andere braucht `operator.admin`.

| Verb | Wirkung |
|---|---|
| `status [--json]` | Zähler, Warteschlange, Zustände, Instanz, ffmpeg, Shadow-Zähler |
| `queue [--agent] [--json]`, `queue clear`, `retry` | Aufträge ansehen, leeren, Zähler zurücksetzen |
| `enable [--mode shadow\|on] [--modality] [--chat-kind] [--shadow-evaluated] [Grenzen]`, `disable [--modality] [--chat-kind]` | Block schreiben |
| `describe on\|off [--max-per-hour]` | Bildbeschreibung |
| `ffmpeg detect\|on\|off [--path]` | Schalter, Erkennung |
| `detect`, `canary [--store --modality]` | Probe der Endpunkte, Referenzvektor je Modalität |
| `endpoint <id> --kind embedding\|description [--embedding-profile] [--model] [--modalities] [--remove]`, `ack`, `revoke` | Medienfelder eines Endpunkts, Egress-Bestätigung |
| `purge [--agent] [--older-than]` | abgelaufene Zeilen hart löschen |
| `delete <id> --agent <id> [--with-text] [--list-snapshots]` | eine Zeile hart löschen |
| `reembed [report\|plan\|token\|run\|pause\|catchup\|cancel\|status\|switch\|switchback\|rollback\|discard\|cleanup] [--target-profile] [--id] [--for] [--scope] [--acknowledge-lost-writes] [--preview] [--delete-stranded] [--confirm-unique-rows] [--list-snapshots] [--grace-days] [--apply]` | Re-Embedding des Medienraums (nur Admin, siehe unten); ohne Aktion der lesende Bericht; Tokens liest der Befehl verdeckt von stdin |
| `bench` | Verweis auf das Messwerkzeug |

Dazu `openclaw plur1bus instance install --slot media|vision` (mit `--wheel-dir`, `--accept-download`, `--mmproj`). Gateway-Methoden: `plur1bus.media.status` (`operator.read`), `plur1bus.media.admin` (`operator.admin`). `media status` und `media enable` laufen über Gateway-Methoden (`plur1bus.media.status`, `plur1bus.media.admin`) und den CLI-Zweig `openclaw plur1bus media`, die bewusst auch ohne `mediaSpace`-Block registriert sind (das erste Einschalten läuft über sie); ohne Block antwortet `plur1bus.media.status` sofort mit `configured: false` und importiert nichts, startet nichts und legt nichts an (Import-Spion in `tests/media-register-default.test.js`). `plur1bus.media.admin` (und damit `media enable` und die anderen Verben) lädt dagegen beim ersten Aufruf `lib/media/admin.js` mit seinen Modulen (`config.js`, `queue.js`, `sniff.js`, `transcode.js`); das ist gewollt, weil das erste Einschalten darüber läuft. Auch dabei startet kein Prozess und entsteht keine Datei, bevor ein Verb etwas schreibt; `media status` mit vorhandenem Block lädt dieselben Module, weil es den Block meldet. Das ist die einzige Ausnahme von der Aus-Parität bei den Gateway-Methoden. Das Dashboard hat eine Karte "Medienraum" in der Control-UI (nur mit Admin und `controlUi.writeActions: "all"`); die serverseitig gerenderte Seite zeigt keine Medien-Karte. `media reembed` ist an die Re-Embedding-Maschine angeschlossen (`lib/media/reembed-runtime.js`, nur mit `mediaSpace.enabled`, erst beim ersten Aufruf geladen; ohne Block oder bei `enabled: false` antwortet es `runtime_unavailable`). Es ist immer eine ausdrückliche Admin-Aktion, nie automatisch: `report` liest nur (Zahlen je Zustand, Schätzung, kein Anbieteraufruf, nichts wird geschrieben); `plan --target-profile <id>` legt einen geplanten Lauf für das Zielprofil an (die Quelle ist das Profil des laufenden Medienraums), prüft den Anbieter und gibt Id und Token zurück; `run --id <id> --token <token>` startet die Kopie im Hintergrund und kehrt sofort zurück, `status [--id]` zeigt den Stand, `pause --id` hält am nächsten Stapel an (`run` setzt fort). Der Worker der betroffenen Agenten ist während des ganzen Laufs pausiert, das Wartungs-Gate wird nur für das kurze Einfrieren am Ende gehalten. Die Medien gehen im Klartext an den Endpunkt des Zielprofils; dort gilt die Medien-Bestätigung (`ack`).

Der Lauf bettet jedes Medium aus seiner Blob-Kopie in eine neue Generation ein, prüft sie und **endet bei `ready_to_switch`**. Bis dahin bleibt der alte Raum aktiv und unverändert (Zeilen, Vektoren und Kopien), und nichts schreibt die Konfiguration. Das Umschalten, der Rückweg und das Verwerfen stehen im Abschnitt „Umschalten, Rückweg und Verwerfen“ unten. Zeilen, die nicht wandern, bleiben im alten Raum und stehen im Bericht mit Zahl und Ids: ohne Kopie (`blob_missing`, `too_large`), ohne Decoder (`no_decoder`), Kopie verändert (`blob_changed`), nicht lesbar oder falscher Typ (`rejected`, `modality_unsupported`) und Zeilen, die erst beim Einbetten dauerhaft scheitern (`embed_failed`, mit Grund). Dauerhaft heißt nach den Regeln des Workers: abgelehntes Format oder Größe, HTTP 4xx und andere gezählte Fehler sowie ein HTTP 5xx außer 502/503/504 nach drei Versuchen. Ein Ausfall des Endpunkts (nicht erreichbar, belegt, 502/503/504, abgelaufene Bestätigung) ist nie ein Fehler der Zeile: der Lauf wartet ihn aus oder bricht sauber mit `failed` ab, ohne eine Zeile auszuschließen. Die Liste der zurückgebliebenen Zeilen liegt je Lauf in `_media-reembedding/media-space/exclusions/<id>.json` und übersteht einen Neustart.

### Umschalten, Rückweg und Verwerfen (Option, nur Admin)

- **Raumregister:** Die aktive Generation steht in `_media-reembedding/media-space/control/active-generation.json` (global, atomar, mit Zähler `epoch`). Fehlt die Datei, gilt der alte Raum `_media/<agent>`. Blob-Kopien bleiben immer in `_media/<agent>/blobs`; eine Generation enthält nur Tabellen. Das Register bestimmt das Profil und die Identität des Stores; die Konfiguration bleibt unberührt, der Status zeigt eine Abweichung als `mismatch`.
- **`reembed switch --id <id>`** (Token des Plans, verdeckt von stdin; vorher `reembed token --id <id> --for run`): Worker pausiert, dann ohne Sperre die Vorprüfung (Tabellenmenge, Zielanbieter, Canary des Zielprofils, falls gespeichert (`media canary --store`; ohne gespeicherten Referenzvektor entfällt die Prüfung, `canary_failed` kommt nur bei einem gespeicherten und verfehlten), Bereinigung von Zeilen, die seit dem Plan hart gelöscht wurden), unter der Wartungssperre (höchstens 120 s und 8 Delta-Zeilen; mehr zieht `reembed catchup` vorher nach) das Nachziehen, die Bereinigung, die Prüfung (Zeilenzahl, Manifest, Identität, Selbstsuche) und die vollständige Liste der zurückgebliebenen Zeilen, dann der Register-Commit. Danach ist der Store versiegelt: Worker und Re-Embedding schreiben nicht mehr, **Löschen und Prüfen laufen weiter**. Die neue Generation wirkt mit dem **nächsten Gateway-Neustart** (Antwort `restartRequired`); die Warteschlange (200 je Agent) hält die Aufträge bis dahin, danach werden neue nicht aufgenommen. Ein Absturz zwischen Commit und Prüfung entscheidet der Start des Gateways. ffmpeg muss vor dem Plan eingeschaltet sein, sonst bleiben Audio- und WebP-Zeilen als `no_decoder` zurück.
- **Rückweg:** `reembed switchback --id <id> --preview` zählt die Zeilen, die nur die neue Generation hat (`lostRows`, `changedRows`); `--acknowledge-lost-writes` ist Pflicht. Diese Zeilen bleiben in der abgelösten Generation (Sicht `rolledBack`), bis sie verworfen wird; ihre Blobs bleiben. Verlustfrei geht nur `reembed rollback --id <id>`: eine Gegen-Migration auf das frühere Profil. Der Rückweg gilt, bis die vorherige Generation verworfen oder eine spätere Migration geplant ist.
- **Löschen über alle Generationen:** Ein hartes Löschen erreicht die aktive, die behaltenen, die zurückgerollte und jede offene Zielgeneration. Die Frist (`retentionDays`) wirkt nur auf die aktive; zurückgebliebene Zeilen löscht nur der Admin.
- **Verwerfen:** `reembed discard --id <id>` entfernt ein abgebrochenes oder gescheitertes Ziel (nach `reembed cancel`). `--scope previous` entfernt die alte Generation: bleiben darin Zeilen zurück (B-11), lehnt der Befehl mit Zahlen ab (`discard_blocked_stranded`); nur mit `--delete-stranded` geht jede Zeile einzeln durch den harten Pfad (Archiv, Blob-Kopie im Archiv, Grabstein, Audit). Beim alten Raum entfernt das nur `memories.lance` und `_embedding_identity.lance`, nie die Blobs. Der harte Pfad erreicht jede Generation außer der aktiven, die die Zeile hält (auch einen `holder`). `--scope holder` verwirft die älteren Generationen, die nach einer Gegen-Migration im Register bleiben, mit denselben Regeln (`--delete-stranded`, Token, alle Halter in einem Aufruf). `--scope rolledBack` verlangt bei einzigartigen Zeilen die Bestätigung `--confirm-unique-rows` (ein Schalter ohne Wert; die Ablehnung `discard_blocked_unique_rows` nennt die Zahl), archiviert sie vorher, löscht dann die Generation und die Blob-Dateien, die keine verbleibende Sicht mehr braucht. `previous`, `holder` und `rolledBack` brauchen das einmalige Token (`reembed token --id <id> --for discard-previous --scope <Umfang>`, 15 Minuten; es gilt nur für diesen Umfang und dessen Generationen, ohne `--scope` für den Standard von `discard`); Archiv und Blob-Kopie gelöschter Zeilen laufen nach 30 Tagen ab; diese Frist gilt nicht für eine Generation, die Du behältst (alt, abgelöst oder aktiv). Ein Snapshot vorher wird nur empfohlen (`--list-snapshots` nennt Anzahl und Alter); Snapshots ändert nichts. `reembed cleanup [--grace-days] [--apply]` räumt nur alte abgebrochene oder gescheiterte Ziele ab (Trockenlauf als Standard).

`plur1bus-reembedding` reicht den Medienraum weiter nicht ein (`space_not_supported`).

## Die Karte in der App und auf der SSR-Seite

Die Karte „Medienraum“ in der PLUR1BUS-App (Embedding-Ansicht) ist die Bedienfläche, nur mit `operator.admin`. Lesende Zugriffe sehen Zustände und Zähler eines eingerichteten Raums, keine Schaltflächen. Die Übersicht nennt Aufnahme (aus, Shadow, an), Modalitäten, Chat-Arten, Recall, Shadow-Zähler, Betriebsgrenzen mit Einheiten, Instanz-Zwecke und Plätze in Klartext; Pfade, Texte und Schlüssel erscheinen nie.

Was in der App geht: Hauptschalter, Modalitäten und Chat-Arten ein- und ausschalten (Gruppenchats und Aufnahmemodus on über einen Dialog), Betriebsgrenzen speichern, Aufnahmemodus on setzen (der Dialog zeigt die wirksamen Grenzen und die Shadow-Zähler), Bildbeschreibung mit Rate, ffmpeg erkennen/an/aus, Egress je Endpunkt und Zweck bestätigen oder widerrufen (eine Bestätigung deckt Bild-/Audiobytes und Anfragetexte), Canary speichern, Modell je Endpunkt setzen, Medien-Block entfernen, tiefe Prüfung, Warteschlange wiederholen oder leeren, Abgelaufenes bereinigen und der Re-Embedding-Bericht (nur lesend). Dazu kommt die Gruppe „Medien-Re-Embedding“ (nächster Absatz).

**Re-Embedding in der App (nur Admin, nur mit `mediaSpace.enabled`):** Die Gruppe zeigt Zustand, Fortschritt, Zeilen je Zustand, Prüfung, Warteschlange, die behaltenen Generationen und den Stand des Raumregisters, nur als Zahlen und Codes, nie Lauf-Ids, Pfade oder Zeilen-Ids. Die Knöpfe richten sich nach den Fähigkeitsfeldern des Status (`reembed.latest.can`): Bericht, Status und Aufräumen immer; Planen (Zielprofil aus der Liste des Status, nur Profil-Ids im Format `^[a-z][a-z0-9._-]{0,47}$`, also auch mit Punkt), Starten oder Fortsetzen, Pause, Nachziehen, Abbrechen und Umschalten je nach Zustand. Nach dem Umschalten bietet die Karte den Rückweg (Vorschau mit den Zahlen, Pflicht-Haken, Dialog), die Gegen-Migration, das Verwerfen der alten Generation (mit dem Haken „zurückgebliebene Zeilen löschen“ und der Zahl dieser Zeilen im Dialog), das Verwerfen einer abgelösten Generation (Haken für die einzigartigen Zeilen) und das Verwerfen eines abgebrochenen oder gescheiterten Ziels. Gefährliche Schritte laufen über einen Dialog; ein Feld wie `deleteStranded` geht nur mit gesetztem Haken in die Anfrage. Bestätigungstoken holt die App selbst und schickt sie genau einmal mit der Anfrage mit; sie stehen weder auf der Seite noch im Zustand. Das Banner „Neustart nötig“ nennt nach dem Umschalten den Neustart bei Chat-Ruhe. Während ein Kopierlauf, ein Umschalten oder ein Rückweg läuft, aktualisiert sich die Karte im 3-Sekunden-Takt. ffmpeg gehört vor den Plan (`no_decoder`, siehe oben).

Nur per CLI: einzelne Medien löschen (`media delete`), Plätze installieren (`instance install --slot media|vision`), Recall-Modus.

Die lesende Karte auf der SSR-Seite zeigt dieselben Zustände und Zähler ohne Schaltflächen, dazu eine Zeile „Re-Embedding“ (Zustand, Neustart nötig, Zeilen, zurückgeblieben, Stand); geändert wird in der App oder mit `openclaw plur1bus media …`. Auf schmalen Bildschirmen brechen die Tabellen Text um und scrollen innerhalb ihres Rahmens.

## Datenschutz

- **Gruppen:** Medien Dritter enthalten Gesichter und Stimmen. Gruppen sind standardmäßig aus und nur per Admin-Schalter an. Das Plugin ändert `groups.<id>.ingest` des Hosts nie.
- **Egress:** Bild- und Audiobytes verlassen den Rechner nur zu einem Endpunkt mit gesonderter Medien-Bestätigung (an den Host-Hash gebunden). Eine Text-Bestätigung gilt nie für Medien, eine Medien-Bestätigung nie für Bildbeschreibungen. Die Medien-Bestätigung deckt auch die Anfragetexte ab, die ein späterer Medien-Arm schickt. An Endpunkte gehen nur Bytes oder Data-URIs, nie Pfade.
- **Maschinentext:** Transkripte und Beschreibungen sind als maschinell gekennzeichnet und gelten als unsicher.
- **Snapshots:** `_media` und `.media-queue` sind standardmäßig in Snapshots enthalten. Bis zu fünf Snapshots plus das Original ergeben bis zu sechsfachen Platzbedarf für Blobs und Tabelle; `maxStoreBytes` und die Platzanzeige rechnen damit.

## Löschen und Aufbewahrung

`/forget` auf eine Medien-Id und `media delete` löschen hart, in dieser Reihenfolge, unter Wartungs-Gate, Optimizer-Sperre und pausiertem Worker:

1. Zugriffsprüfung vor jeder Erfolgsmeldung; ein verweigerter Zugriff antwortet wie "nicht gefunden".
2. Archiv unter `<Archiv>/<Agent>/media/`: Zeilenmetadaten ohne Vektor, abgeleiteter Text, Hashes und eine Kopie der Blob-Datei.
3. Sicherung der verbleibenden Zeilen als JSONL, dann **Neuschreiben der Medientabelle** ohne die Zeile. Ein reines `delete` mit `optimize` genügt nicht: LanceDB lässt Text und Vektor in der Datendatei stehen, die Löschung steht nur als Löschvektor.
4. Blob-Datei löschen, leere Verzeichnisse aufräumen.
5. Versionsbereinigung (`optimize` mit `cleanupOlderThan`) und anschließende **Prüfung** der Datendateien auf Zeilen-Id, abgeleiteten Text und die 3.072 Vektor-Bytes. Ein Fund, eine belegte Sperre oder ein Fehler ergibt `delete_incomplete` ("nicht vollständig gelöscht"), nie Erfolg.
6. Audit-Eintrag je Zeile im Löschprotokoll.
7. Grabstein: Die Zeilen-Id wird unter `.media-queue/<Agent>/deleted/` vermerkt. Das Aufräumen der Seen-Marken (nach 30 Tagen) fasst ihn nie an; der Worker nimmt ein Medium mit Grabstein nicht wieder auf, auch wenn der Host die Datei und die Nachricht noch hat. Der Grabstein enthält nur die abgeleitete Zeilen-Id, keinen Inhalt.

Die Textzeile derselben Quell-Nachricht (Host-Transkript) bleibt stehen. `media delete` zeigt sie an; `--with-text` vergisst sie zusätzlich. Wird umgekehrt die Textzeile vergessen, geht die Medienzeile mit.

**Nicht verifizierte Löschungen:** Bei `delete_incomplete` ist die Zeile schon aus der Tabelle entfernt; ihr Klartext liegt bis zur Prüfung in `pending-verify-*` und die Sicherung der übrigen Zeilen in `rewrite-backup-*` im Medien-Archiv. Das Aufräumen (alle 6 Stunden je Agent) und `media purge` prüfen solche Fälle erneut und räumen beide Dateien bei Erfolg ab. Was nicht zu vollenden ist, läuft mit dem Archiv nach `archiveRetentionDays` ab (mit Audit), ebenso Blob-Kopien im Archiv ohne lesbaren Eintrag.

**Snapshots werden nie verändert.** `--list-snapshots` nennt die Snapshots, die das Medium noch halten. Wer es dort ebenfalls loswerden will, muss die Snapshots selbst entfernen.

**Archiv:** Es läuft nach `storage.archiveRetentionDays` (Standard 30 Tage) ab und wird dann mit Audit-Eintrag gelöscht. Das gilt nur bei aktivem Medienraum. **Aufbewahrung:** `storage.retentionDays` (Standard `null`, unbegrenzt) setzt `expiresAt` bei der Aufnahme; abgelaufene Zeilen gehen durch denselben harten Pfad. `media purge` stößt das von Hand an. Das Plugin löscht oder verschiebt nie Host-Dateien.

## Messwerkzeug

`bench/media-bench.mjs` (Verben `validate`, `fetch`, `run`, `report`) misst Recall@k und MRR (Text zu Bild und Audio und zurück), Kosinus-Verteilungen für das relative Tor, Latenz, den Anteil rechtzeitiger Arm-Antworten, den Einfluss auf den Text-Recall samt Zusatztokens, WER und die Qualität der Bildbeschreibung. Es baut Anfragevektor, Suche und Fusion selbst nach und lädt keinen Plugin-Code. Regeln:

- Nur `BENCH_*`-Schlüssel aus `.env.bench`, nie Gateway-Schlüssel, nie `openclaw infer model run --agent <produktiver Agent>`.
- Wegwerf-Store unter `db-media/`; Medien gehen nur an `--media-endpoint`. Das Rerank-Modell wird mit `--rerank-model` ausdrücklich benannt.
- Der deutsche Korpus liegt nicht im Git, nur sein Manifest (`bench/data/media/manifest.json`: URL, Lizenz, sha256, Gold). Der Download ist eine einmalige Admin-Aktion (`fetch --yes-download`).
- **Download-Verhalten.** Die Dateien kommen nacheinander mit 1,5 s Pause. Commons-Bilder werden als 960-px-Vorschau geladen (`iiurlwidth=960`; Wikimedia drosselt Originale und nicht gelistete Breiten mit HTTP 429). Bei 429/503 wartet das Werkzeug (höchstens 5 min je Versuch); meldet Wikimedia ein längeres `Retry-After`, oder drosseln zwei Dateien hintereinander, bricht `fetch` ab, ohne etwas zu verlieren: die Sperrdatei wird nach jeder Datei geschrieben, vorhandene Dateien werden beim nächsten Start übernommen. Dann später erneut `fetch --yes-download` starten.
- Der Messlauf braucht keine Aktivierung im Plugin.

Schalter und Verhalten des Messwerkzeugs (alles Neue ist Option, Vorgaben bleiben):

- **Cohere-Deckel und Kostenbuch.** Die bezahlten Stufen `text-impact` und `fused` verlangen `--cohere-cap <Tokens>` (Eingabetokens) zusätzlich zu `--rerank-model`; ohne Deckel startet der Lauf nicht. Das Kostenbuch `media-cohere-ledger.json` liegt im Ergebnisverzeichnis und zählt über Läufe hinweg (bestätigt aus `meta.billed_units.input_tokens`, ohne diese Zahl gilt die Schätzung als unbestätigt). Vor jedem Aufruf wird die Schätzung reserviert; würde der Verbrauch den Deckel überschreiten, geht der Aufruf nicht hinaus. Der Lauf beendet dann nur die bezahlten Stufen, schreibt Recall, Latenz und Kostenbuch ins Ergebnis und endet mit Exit-Code 3. Ein höherer `--cohere-cap` hebt den Deckel eines bestehenden Buchs nicht an; dafür das Buch von Hand zurücksetzen. Eine Sperrdatei verhindert zwei gleichzeitige Läufe. Die Texteinbettung über OpenAI (`BENCH_OPENAI_API_KEY`) hat keinen Deckel.
- **Wiederholungen.** `--reps N` (Vorgabe 1, höchstens 50) wiederholt den ganzen Lauf mit je eigenem Store (`db-media/<name>/r<k>`). Je Wiederholung entsteht `media-<name>-r<k>.json`; `media-<name>.json` enthält unter `reps` Mittel, Minimum, Maximum und Einzelwerte je Kennzahl (Recall, MRR, Einfluss auf den Text-Recall, Zusatztokens, WER, Latenz), der Bericht die Tabelle. `result` bleibt die erste Wiederholung, `report` liest also weiter. Mit `text-impact` entstehen zusätzlich je Wiederholung zwei Einzelfragen-Dateien `media-<name>-impact-plain-r<k>.jsonl` (ohne Arm) und `media-<name>-impact-arm-r<k>.jsonl` (mit Arm) mit den Feldern `id`, `category` (Gruppe des Eintrags) und `correct` (Gold unter den ersten 5). Damit rechnet `node bench/report-reps.mjs results/media-<name>-impact-plain results/media-<name>-impact-arm --out <Datei>` die gepaarte Auswertung je Frage (Mittel, Spanne, Bootstrap, Vorzeichentest) für den Text-Recall ohne und mit Arm (Spec 13.3 Nr. 2); der Text-Recall im Rauschen braucht dafür ein Rauschkorpus (Manifest, siehe unten).
- **Gold-Sprache.** Beschreibungen aus Commons-Sammlungen mit `goldFrom: "description"` werden per Stoppwort-Zählung grob eingeordnet (deutsch, klar fremd, unklar). Klar fremde Beschreibungen (mindestens zwei Stoppwörter einer anderen Sprache und mehr als deutsche) werden keine Gold-Anfrage; der Eintrag wird Ablenker mit `goldState: "needs-curation"`, `goldStateReason: "language"` und `goldLang`. Geprüft wird der Text, der wirklich Anfrage wird (die ersten 200 Zeichen). Unklare Texte (kurze Eigennamen) bleiben Gold, das ist eine Heuristik und kein Sprachmodell; die Zahl dieser ungeprüften Einträge meldet `fetch`/`validate` mit. `fetch --yes-download` und `validate` melden die Zahl (gesamt, davon nicht deutsch je Sprache, ohne Beschreibung); `validate` liest dafür `resolved.json`.
- **Latenz warm und kalt.** Die Stufe `latency` (`--stages …,latency`) misst die Textanfrage an den Medienendpunkt `--latency-samples` mal (Vorgabe 10) unmittelbar nach einem Medienauftrag (warm) und nach jeder Leerlaufzeit aus `--latency-idle-ms` (Liste in ms, Vorgabe 30000; kalt). Je Zeile stehen p50/p95 der Textanfrage, p50/p95 der Arm-Gesamtzeit (Anfrage plus lokale Suche) und der Anteil innerhalb der Fristen (`armDeadlinesMs`, Kandidaten für `armTimeoutMs`). Mehrere Leerlaufzeiten (z. B. `5000,30000,120000`) zeigen, ab welcher Pause der Endpunkt nicht mehr warm ist, also Kandidaten für `warmWindowMs`. Die kalten Zeilen warten wirklich; fünf Zeiten à 10 Stichproben dauern entsprechend lang.
- **Manifest.** `distractorCollections` (Liste von Sammlungs-Ids; deren aufgelöste Einträge sind Ablenker ohne Gold) und `noiseCorpus` (`path`, relativ unterhalb des Datenverzeichnisses, und `count` 100 bis 20000, Vorgabe 3000) sind optional. Im eingecheckten Manifest nennt `distractorCollections` vier Ablenker-Sammlungen (Tulpen, Löwenzahn, Lingua Libre spa/fra); `noiseCorpus` benennt `noise/corpus.jsonl` mit 3000 Absätzen; solange die Datei fehlt, meldet `validate` das. `validate` meldet Lücken gegen `targets` (Audio, Wörter, Bilder, Anfragen, Ablenker; Sammlungen zählen mit `count`, aufgelöste Einträge ersetzen sie) sowie ein fehlendes Rauschkorpus und leere Ablenker-Sammlungen. Einträge mit `needs-curation` zählen nicht als Ablenker; Anfragen werden wie im Messlauf gezählt (kuratierte, sonst eine Stichwort-Anfrage je Transkript), und solange Sammlungen nicht aufgelöst sind, steht die Anfragenzahl als „erst nach fetch bekannt“, nicht als Lücke. Lücken sind Hinweise, das Manifest bleibt gültig. Commons-Sammlungen kennen `startPrefix` (Sortierschlüssel-Anfang, gegen Wortbausteine am Kategorieanfang), `mimes` (Standard Bild jpeg/png, Audio wav/mp3/flac), `goldLanguage: "de"` (nur sicher deutsche Beschreibungen werden Gold, unklare werden `needs-curation`) und `excludeTitles` und `queryRequires` (die Anfrage muss eines der Themenwörter nennen, sonst `needs-curation`, Grund `unnatural-query`; Beschreibungen werden zudem auf einen kurzen Satz gekürzt oder verworfen). Aufgelöst wird, bis `count` taugliche Dateien da sind; Einzeleinträge des Manifests werden nicht doppelt aufgenommen, eine Anfrage gilt nur für eine Datei (Rest `needs-curation`, Grund `duplicate-query`). FLEURS liefert der Zeilen-Dienst nur im Split `validation`, doppelte Sätze anderer Sprecher fallen weg. Für den Split `test` gibt es die FLEURS-Sammlung mit `source: "archive"` (`split`, `excludeSplits`, `archiveSha256`, `archiveMaxBytes`): `fetch` liest `test.tsv` und `dev.tsv` von huggingface.co, nimmt je Satz eine Aufnahme (ohne die Sätze von `excludeSplits` und früherer FLEURS-Sammlungen desselben Laufs), lädt `audio/test.tar.gz` (569 MB) einmal, prüft sha256 und Größe, entpackt mit `tar` (feste Argumentliste, ohne Shell) nur die benötigten WAV-Dateien nach `files/`, trägt die Hashes im Lock ein (Archiv unter `archive:<Sammlung>`) und löscht das Archiv wieder (`keepArchive` behält es). Weiterleitungen werden einzeln gegen die Host-Liste geprüft; zusätzlich zugelassen ist `us.aws.cdn.hf.co`. Mitgliedsnamen mit `..`, absolute Pfade, Symlinks und Nicht-WAV-Dateien scheitern einzeln. Im eingecheckten Manifest ergeben `fleurs-de` (147) und `fleurs-de-test` (160) zusammen 307 verschiedene Sätze. Zwischen den Netzaufrufen wartet `fetch` 2 s, `maxlag=5`, 429 wird mit Wartezeit wiederholt.
- **Rauschkorpus.** Spec 13.3 Nr. 2 will den Text-Recall mit und ohne Medienarm in einem Store messen, der wie ein echtes Gedächtnis viele fremde deutsche Texte enthält. `fetch --yes-download --only noise` (ohne `--only` am Ende von `fetch`) baut `noise/corpus.jsonl`, falls die Datei fehlt: Absätze von 200 bis 800 Zeichen aus dem Artikeltext der deutschen Wikipedia (Datensatz `wikimedia/wikipedia`, Konfiguration `20231101.de`) über `datasets-server.huggingface.co/rows`, keine Wikimedia-Server, kein Token, generischer User-Agent. Listen, Tabellenreste, Überschriften, zahlenlastige und einzeilige Absätze fallen weg; je Artikel gibt es höchstens zwei Absätze. Die Offsets sind über den Datensatz geschichtet und mit festem Seed (`noiseCorpus.seed`, Vorgabe 727) gemischt; gleiche Antworten ergeben dieselbe Datei. Der Aufbau läuft sequenziell mit 1 s Pause, 429 wird mit Wartezeit (Retry-After) wiederholt, Weiterleitungen werden abgelehnt. Fehlen am Ende Absätze, schreibt das Werkzeug nichts; sonst entsteht die Datei atomar. Jede Zeile ist `{id, text, lang: "de", source: {dataset, config, title, url}, license}`; die Datensatzkarte nennt CC-BY-SA-3.0 und GFDL, die Zeile trägt `CC-BY-SA-3.0 OR GFDL`. `text-impact` (und `fused`, derselbe Store) legt die Absätze vor den Anfragen als Textgedächtnisse in den Text-Store, in jeder Wiederholung dieselben; sie sind nie Gold. Die Zahl steht im Ergebnis (`impact.noiseTexts`, `noiseTexts` in `meta`) und im Bericht; ohne Datei läuft die Stufe wie bisher und der Bericht vermerkt „ohne Rauschkorpus“. Die Texteinbettung hat einen Zwischenspeicher je Lauf, Rauschtexte und Anfragen werden über die Wiederholungen nur einmal eingebettet. Die Rauschtexte gehen ungekürzt in den Cohere-Rerank (es gibt dort kein `docChars` für Text), ein Absatz sind bis zu 800 Zeichen.
- **Kostenschätzung.** `run --estimate` (mit denselben Schaltern für `--stages`, `--reps`, `--variants`, `--limit`, `--rerank-model`, `--cohere-cap`) liest Manifest, Lock, aufgelöste Einträge und das Rauschkorpus, braucht weder Netz noch Schlüssel und schreibt nichts. Ausgegeben werden je Stufe und gesamt die Aufrufe an den Medienendpunkt, die Chat-Aufrufe, die Cohere-Aufrufe mit geschätzten Eingabetokens (`estimateRerankTokens`, `TOKENS_PER_CHAR`; Kandidaten mit der mittleren Textlänge des Stores, Medienzeilen mit `docChars`), die Einbettungsaufrufe für OpenAI-Text sowie der Vergleich mit `--cohere-cap`. Das Kostenbuch `results/media-cohere-ledger.json` zählt über Läufe hinweg und kann den Deckel nur senken, nie anheben; die Schätzung rechnet gegen den wirksamen Deckel abzüglich des bereits Verbrauchten. Die Schätzung zählt nur Einträge im Lock; die Anfragenzahl je Stufe ist durch `--limit` (Vorgabe 100) begrenzt. Gemessen wird im Lauf aus `meta.billed_units.input_tokens`.

Die Messschwellen setzt der Admin erst nach dem ersten Lauf. Ein Recall-Modus `on` wird erst nach bestandener Messung freigegeben.

## Grenzen

- Kein Video, kein Recall-Arm in diesem Stand, kein `/share` für Medienzeilen.
- Kein Medienpfad im `memory_recall`, im Warm-Recall, im Dreaming, im Skill-Mining, in der Konsolidierung oder in der Promotion.
- Reihenfolge der Stufen und weitere Einzelheiten zum Inferenz-Teil: `docs/local-inference.md`, Sicherheit: `docs/security-local-inference.md`, Re-Embedding: `docs/reembedding.md`.
