# Gemeinsame Inferenz-Instanz (7.27.0)

Die Instanz bündelt, wohin PLUR1BUS Anfragen an Sprachmodelle und Embedding-Modelle schickt: externe GPU-Hosts (zum Beispiel im Tailnet) nach Priorität, dazu ein optionaler lokaler Rückfall auf demselben Rechner. Sie bedient vier Zwecke: die Entscheidungen des Decision-Clients (Route `local`), das Embedding-Ziel des Re-Embeddings, das Medien-Embedding (Bild und Audio) und die Bildbeschreibung des Medienraums (`docs/media-space.md`). Medien und Bildbeschreibung laufen nie auf dem Text- oder Chat-Platz.

**Alles ist Option.** Ohne den Block `localInference` in der Config startet kein Prozess, geht keine Anfrage hinaus, läuft kein Timer, und es gibt weder eine neue Zeile in `/plur1bus state` noch eine neue Dashboard-Karte noch einen neuen Schlüssel in bestehenden Statusdaten. Installation, Download, Start und jede Änderung gibt es nur durch eine ausdrückliche Admin-Aktion (CLI oder Dashboard mit `operator.admin`), nie per Chat.

## Zwecke und Modi

| Zweck | Werte | Standard |
|---|---|---|
| `uses.decision` | `off`, `auto`, `gpu`, `local` | `off` |
| `uses.embeddingTarget` | `off`, `auto`, `gpu`, `local` | `off` |
| `uses.mediaEmbedding` | `off`, `auto`, `gpu`, `local` | `off` |
| `uses.imageDescription` | `off`, `auto`, `gpu`, `local` | `off` |

`gpu` nutzt nur externe Endpunkte nach `priority` (kleinere Zahl zuerst), `local` nur die laufenden lokalen Plätze, `auto` erst die externen, dann die lokalen. Die Wahl ist klebrig: Solange der gewählte Endpunkt gesund ist, bleibt er. Fällt er aus, kommt der nächste; läuft ein Zweck auf dem lokalen Rückfall, wird ein höher priorisierter Endpunkt nach `probe.returnAfter` Erfolgen in Folge wieder genommen. Für Embeddings gibt es nie einen Kandidaten mit anderer Identität: Passt keiner, ist das Ergebnis `no-candidate`, nie ein anderer Vektorraum.

## Endpunkte

Jeder Endpunkt hat `id`, `baseUrl`, `backend` (`llama-server`, `litert-lm`, `other`), `priority`, optional `model`, einen Schlüssel nur als Name (`apiKeyEnv` oder `apiKeyRef`) und Grenzen für Zeit und Parallelität. Die Adresse folgt derselben Richtlinie wie `decisionModel.custom`: https, http nur für Loopback, private Netze, Tailnet und `*.local`, keine Zugangsdaten in der Adresse, keine Weiterleitungen, Link-Local- und Metadaten-Adressen nie, das DNS-Ergebnis wird mitgeprüft.

**Datenweitergabe:** Jeder externe Endpunkt braucht eine Bestätigung, gebunden an den Host-Hash, auch im Tailnet. Ohne sie ist er `blocked: egress-blocked` und wird für keinen Zweck gewählt. Wechselt die Adresse, verfällt die Bestätigung.

**Fähigkeiten** erkennt eine Probe: Chat, System One, Embeddings (Dimension, Prüfstatus `canary`, `declared+probed` oder `unverified`), Bild und Audio. Bild und Audio werden erkannt. Medien-Embedding und Bildbeschreibung nutzt nur der Medienraum. Proben senden nur feste Konstanten, nie Erinnerungstexte. Die periodische Probe läuft nur, wenn mindestens ein Zweck nicht `off` ist; `probe` auf Befehl geht immer.

LiteRT-LM gibt es als externen Endpunkt (`backend: "litert-lm"`) und als verwalteten Platz `media` (siehe unten). `litert-lm serve` bindet in Version 0.20.1 standardmäßig an `127.0.0.1` (der verwaltete Platz setzt `--host 127.0.0.1` ausdrücklich) und hat **keine Authentifizierung**: Es gibt keinen Bearer und keine Schlüsseldatei. Ein externer Host braucht Tailnet-ACL oder einen Proxy, der nur `POST /v1/embeddings` mit Data-URIs durchlässt. Außerdem löst der Server `image_url`-Werte selbst auf (URLs per HTTP, jeden anderen Wert als lokalen Dateipfad); das Plugin sendet nur Data-URIs, aber jeder Prozess mit Zugang zum Port könnte mehr verlangen. Die Verantwortung dafür trägst du.

**Medien-Egress:** Ein Endpunkt mit `mediaEmbedding` oder `description` braucht eine eigene Bestätigung je Zweck, gebunden an den Host-Hash. Die Text-Bestätigung (`acknowledgeDataEgress`) gilt nie für Medien, die Medien-Bestätigung nie für Bildbeschreibungen. Ohne die passende Bestätigung ist der Endpunkt für diesen Zweck `blocked`. Die Medien-Bestätigung deckt auch die Anfragetexte ab, die ein Medien-Arm an den Host schickt; der Dialog nennt beides. Loopback-Plätze brauchen keine. Mit `endpoints[].mediaEmbedding` (`enabled`, `profile`, `model`, `modalities`) und `endpoints[].description` (`enabled`, `model`) wird ein Endpunkt für Medien freigegeben; das Profil braucht dazu einen `media`-Block (`modalities`, `preprocessing`). Die Probe sendet dort feste Konstanten (kleines JPEG, kleine WAV, nie OGG/Opus oder WebP) und prüft Vektorlänge 768, Norm und Modalität; ein `llama-server` wird als Medien-Embedding-Endpunkt abgelehnt. Ein Referenzvektor je Modalität (`media canary --store`) sperrt einen Endpunkt mit anderem Raum für das Schreiben.

## Lokaler Rückfall

Vier Plätze auf `127.0.0.1` mit freiem Port. Drei sind `llama-server` mit einem Bearer-Schlüssel je Start: `chat` (Katalogmodell `d1-2b` oder `kev-4b`), `embedding` (Profil mit lokaler GGUF-Datei) und `vision` (Bildbeschreibung, siehe unten). Der vierte, `media`, ist `litert-lm serve` ohne Schlüssel. `start` und `stop` speichern einen Soll-Zustand (`local.slots.<platz>.run`); nur Plätze mit `run: true` starten mit dem Gateway. Kein Turn, kein Recall, keine Probe startet je einen Server. Ein Prozess bekommt `os.setPriority(pid, 10)`; beide zusammen belegen höchstens Kerne minus 2 Threads. Nach dreimal Absturz in zehn Minuten bleibt der Platz `failed`, bis du `restart` ausführst. `media` und `vision` starten nur mit ausdrücklich gesetzten Threads (`local.threads` oder je Platz); `vision` nur, wenn `mediaSpace.describe.enabled` an ist. Bei vier Plätzen kürzt das Budget (Kerne minus 2) jeweils den breitesten Platz.

Ist `uses.decision` nicht `off`, startet der Decision-Controller seinen eigenen Server nicht noch einmal. Ein schon unter `_local-decision/<id>/` geladenes Modell übernimmt der Chat-Platz nach Hash-Prüfung ohne zweiten Download.

**Embedding-Modelle:** Im Katalog steht EmbeddingGemma 300M (`embeddinggemma-300m-q4_0`, 768 Dimensionen, Gemma-Lizenz: die Lizenzbestätigung `--accept-license` ist Pflicht). Weitere Modelle gibt es nicht per Name (`artifact_not_pinned`); lege dafür ein Profil mit eigenem Hash an und installiere eine eigene Datei mit `install --file … --sha256 … --embedding-profile …`.

### Platz `media` (LiteRT-LM)

**Modellname und Backend:** LiteRT-LM liest den Parameter `model` als `<id>[,<backend>[,<max-tokens>]]`, `/v1/models` listet nur die Id. Ohne Backend gilt das Default der Modell-Metadaten, auf einem Server ohne GPU also ein Fehlerfall. Erlaubt ist darum für `litert-lm` genau `,cpu`, `,gpu` oder `,npu` und danach optional `,<positive Ganzzahl>` (etwa `embeddinggemma2,cpu`), im Profilfeld `model` und in `endpoints[].mediaEmbedding.model` eines `litert-lm`-Endpunkts. Für alle anderen Zwecke und Backends bleibt das Komma verboten. Der verwaltete Platz sendet `<id>,cpu` (Probe, Canary, Worker gleich). Das Suffix ist Teil der Identität: Es steht im Profil-`model`, ein Endpunkt muss dasselbe Suffix tragen, ein anderes Backend ist ein anderes Profil. Wer die Identität auch für den verwalteten Platz an die CPU binden will, schreibt `,cpu` ins Profil. Die Bereitschaft vergleicht die Id ohne Suffix mit `/v1/models`.

Der Platz bettet Bilder und Audio mit EmbeddingGemma 2 (`embeddinggemma2-litertlm`, 768 Dimensionen) ein. Er liegt unter `<Zustand>/_local-inference/_litert/` (`venv/`, `home/`, `dl/`, `tmp/`, `pip-cache/`, `state.json`; Verzeichnisse `0700`, Dateien `0600`).

Installation nur per Admin: `openclaw plur1bus instance install --slot media --model embeddinggemma2-litertlm [--wheel-dir <pfad>] [--accept-download] [--wait]`.

1. **Python:** gesucht wird CPython 3.12 (`local.litert.python` oder `python3.12`), nur Linux x86_64 mit glibc ab 2.28. Alles andere ist `unsupported`. Auf einem Rechner mit System-Python 3.14 muss 3.12 daneben liegen.
2. **Lock:** `lib/local-inference/litert/litert-lm-0.20.1-cp312-linux-x86_64.requirements.txt` (13 Pakete, alle mit sha256). Der sha256 der Lock-Datei selbst ist im Code festgelegt und wird vor jeder Installation neu geprüft; eine andere Datei verweigert die Installation.
3. **Räder:** bevorzugt aus `--wheel-dir` (kein Netz). Ohne Verzeichnis holt `--accept-download` sie als eigene bestätigte Aktion mit `pip download --require-hashes --only-binary :all:` von den PyPI-Hosts. Ohne beides bricht die Installation mit `wheels_missing` ab. Installiert wird mit `pip install --require-hashes --only-binary :all: --no-deps --no-index`, danach `pip check`.
4. **Modell:** Download von `huggingface.co` mit festem Commit (`resolve/<commit>/<datei>`, nie `main`), sha256 geprüft, dann `litert-lm import` aus der Datei; die Download-Wege von `litert-lm` selbst werden nie benutzt. Das Modell ist 484.622.336 Byte groß; beim ersten Lauf legt LiteRT rund 380 MB Cache an.
5. **Start:** nur mit `run: true` und nur mit dem Gateway, nie durch einen Turn oder eine Probe. `OMP_NUM_THREADS` begrenzt die Rechenlast auf die Thread-Zahl des Platzes; `local.litert.cpuList` (`taskset`) ist optional und nur für mehr Tempo. Dazu `os.setPriority`, `ionice` und `nice`, wo vorhanden. Die Umgebung des Kindes ist eine feste Liste ohne Schlüssel. Bereit ist der Platz, wenn `GET /v1/models` ohne Bearer 200 liefert (LiteRT hat kein `/health`).

LiteRT schreibt bei einem Inferenzfehler die komplette Anfrage samt Base64-Mediendaten (und bei Textanfragen den Anfragetext) nach stdout und in die 500-Antwort. Der Supervisor speichert und loggt deshalb nie die Rohausgabe: Zeilen mit `Error during inference` oder `with prompt` werden verworfen, Base64-Folgen geschwärzt, der Rest gekürzt, der Ringpuffer ist auf 64 KB begrenzt. Der Status zeigt nur Fehlerklassen und Zeilenzahlen. Fehlertexte vom Endpunkt gehen nur geschwärzt weiter.

### Platz `vision` (Bildbeschreibung)

Ein eigener `llama-server` (Laufzeit b12971) mit `--mmproj`, `--jinja` und `--reasoning-budget 0`, Katalog `gemma4-e2b-q4_0` (2.841.481.184 Byte) und `gemma4-e2b-mmproj-q8_0` (557.368.096 Byte), Apache-2.0. Installation: `install --slot vision --model gemma4-e2b-q4_0 --mmproj gemma4-e2b-mmproj-q8_0`. Auf der CPU dauert eine Beschreibung 34 bis 43 Sekunden mit vier Threads; der Platz ist deshalb nachrangig hinter einem GPU-Host.

Der Katalog nennt außerdem `gemma4-e2b-litertlm` (nicht von `media` genutzt). Alle Download-URLs und Hashes: `docs/security-local-inference.md`.

## CLI

`openclaw plur1bus instance <verb>`. Lesen (`status`, `list`, `profile list`) braucht `operator.read`, alles andere `operator.admin` (auch `probe`, weil es Anfragen an konfigurierte Hosts schickt). Fehler und `ok: false` ergeben Exit-Code 1; Optionen anderer Verben werden abgelehnt.

| Verb | Wirkung |
|---|---|
| `status [--json]` | Zustand, Wahl je Zweck, Fähigkeiten, Latenz |
| `list [--json]` | Endpunkte und Profile |
| `add --id --base-url [--label --backend --priority --model --api-key-env \| --api-key-ref --timeout-ms --max-concurrent --embedding-profile --embedding-model --model-sha256 --acknowledge-egress]` | Endpunkt anlegen, Richtlinie prüfen, Tiefenprobe |
| `remove <id>` | Endpunkt entfernen (Löschprotokoll) |
| `probe [id] [--deep]` | Probe auf Befehl |
| `select <zweck> <off\|auto\|gpu\|local>` | Zweck-Schalter |
| `install --slot chat\|embedding\|media\|vision (--model <id> \| --file <pfad> --sha256 <hex> --embedding-profile <id>) [--accept-license] [--wait] [--wheel-dir <pfad>] [--accept-download] [--mmproj <id>]` | Download, Import oder Übernahme; die letzten drei Optionen nur für `media` bzw. `vision` |
| `start`, `stop`, `restart [--slot s]` | Soll-Zustand setzen bzw. neu starten; ohne `--slot` alle Plätze, auf die es passt |
| `uninstall --slot s` | Modell entfernen (Löschprotokoll) |
| `acknowledge-egress <id>`, `revoke-egress <id>` | Bestätigung binden oder widerrufen |
| `profile add <id> --model --dimensions --artifact-sha256 […]`, `profile remove <id>`, `profile list` | Embedding-Profile |

Die Medien-Verben (`media enable`, `ack`, `endpoint`, `canary`, …) stehen unter `openclaw plur1bus media` und sind in `docs/media-space.md` beschrieben.

Das Dashboard kennt dieselben Aktionen bis auf Profile und `install --file`; Referenzvektoren (`canary.vector`) und `decision.wire` stehen nur in der Config. `update`, `cancel-install` und `set-local` (Threads) sind nur als Gateway-Methode erreichbar; Priorität, Bezeichnung und Zeitgrenzen eines bestehenden Endpunkts ändert man dort oder in der Config.

## Dashboard

Die Karte "Lokale Instanz" (Reiter Embedding) erscheint nur, wenn `localInference` konfiguriert ist. Sie holt ihre Daten über die Gateway-Methode `plur1bus.instance.status` und zeigt Zweck-Schalter, die Endpunkttabelle mit Fähigkeits-Chips, ein Formular mit Bestätigung der Datenweitergabe und den lokalen Rückfall. Ändern geht nur mit `operator.admin` und `controlUi.writeActions: "all"`; die Aktionen `instance.*` laufen über `plur1bus.control.adminAction`, nie über die Schreib-Liste. Die serverseitig gerenderte Seite zeigt den Stand nur lesend. Der erste Endpunkt wird mit der CLI angelegt, danach erscheint die Karte.

## Gateway-Methoden

- `plur1bus.instance.status` (`operator.read`): Status ohne Schlüssel, ohne Parameter.
- `plur1bus.instance.admin` (`operator.admin`): geschlossene Operationen `add`, `remove`, `update`, `acknowledge-egress`, `revoke-egress`, `profile-add`, `profile-remove`, `set-use`, `probe`, `install`, `cancel-install`, `uninstall`, `start`, `stop`, `restart`, `set-local`, dazu für den Medienraum `acknowledge-media-egress`, `revoke-media-egress`, `set-endpoint-media`, `set-litert` und `store-media-canary`. Unbekannte Felder, falsche Typen und Werte außerhalb der Mengen ergeben `denied_value`.

Sicherheit und Download-Hosts: `docs/security-local-inference.md`. Einstellungen: `docs/configuration.md`. Embedding-Ziel: `docs/reembedding.md`. Medienraum: `docs/media-space.md`.

### Konfigurationswechsel und belegte Plätze

Ändern sich Modell, Referenz oder Schwellenwert, prüft die Instanz die neue Konfiguration vor der Verwendung erneut. Wartende Aufträge prüfen ihr Ziel nach der Platzvergabe. Wartezeit und Wiederholungsversuch teilen sich dieselbe Frist. Die planmäßige Probe wartet bei einem belegten seriellen Platz bis zum nächsten Durchgang.

Der lokale Vision-Platz benötigt auch nach einer Konfigurationsänderung die aktivierte Bildbeschreibung. Der Medienplatz verwendet nur LiteRT-Modelle für Embeddings. Stoppe den Platz vor dem Entfernen des verwendeten Profils. Meldet die Instanz `removed_audit_failed`, hat sie den Endpunkt entfernt und konnte den Protokolleintrag nicht speichern.
