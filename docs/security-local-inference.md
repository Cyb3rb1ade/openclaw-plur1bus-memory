# Sicherheit der Inferenz-Instanz (7.27.0)

Diese Seite nennt offen, was die Instanz herunterlädt, wohin sie Daten schickt und was sie nie tut. Hintergrund: ClawHub hatte das Plugin einmal als "suspicious" eingestuft; deshalb stehen Hosts und Hashes hier im Klartext.

## Rechte

- Nur `operator.admin` ändert Endpunkte, Profile, Schalter, Installation, Start und Stopp; auch `probe` (es sendet Anfragen an konfigurierte Hosts). `operator.write` bekommt für alle Instanz-Aktionen `denied_action`.
- `operator.read` darf nur den Status lesen.
- Chat-Befehle und Agenten-Werkzeuge ändern nichts. `/plur1bus state` zeigt höchstens eine Zeile, und nur mit Config.
- Schreibende Dashboard-Aktionen stehen ausschließlich in der Admin-Liste, nur mit `controlUi.writeActions: "all"`. Der Audit-Eintrag enthält nur `host`, `id`, `use`, `mode`, nie einen Schlüssel oder Schlüsselnamen.

## Schlüssel

Schlüssel stehen nie in Config, Log, Status oder Audit, nur als Name einer Umgebungsvariable oder als Verweis auf ein Host-Geheimnis. Schlüsselnamen anderer Dienste (`TYPESAFE_API_KEY`, `OPENAI_API_KEY`, `COHERE_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`) sind als `apiKeyEnv` verboten, damit ein Schlüssel nie an eine fremde Adresse geht.

## Datenweitergabe

Über die Instanz laufen Erinnerungstexte. Jeder Endpunkt außer dem verwalteten `127.0.0.1`-Server braucht eine Bestätigung, gebunden an den Host-Hash, auch im Tailnet und in privaten Netzen. Ohne sie wird er nie gewählt. Proben senden nur feste Konstanten. Antworten gelten als nicht vertrauenswürdig: Größen- und Zeitgrenzen, Schema- und Vektorprüfung (Länge, Endlichkeit, Norm), nie als Anweisung gewertet. Ein anderes Embedding-Modell mit gleicher Dimension fällt über die Hash-Angabe und die Referenzprüfung auf. Protokolle enthalten Endpunkt-Id, Codes und Dauer, nie Hosts mit Schlüsseln, Prompts oder Antworten.

Dieselbe Regel gilt für Re-Embedding-Ziele mit eigener Adresse (`openai-compatible` mit `--base-url`), auch wenn sie nicht über die Instanz laufen: Planung, Kopie, Validierungs- und Umschalt-Probe und `estimate --probe` sind ohne Bestätigung dieses Hosts gesperrt. Die Bestätigung setzt und widerruft nur ein Admin (`openclaw plur1bus-reembedding acknowledge-egress|revoke-egress --base-url <url>` oder die Embedding-Karte), ist an denselben Host-Hash gebunden wie die Endpunkte der Instanz, gilt nur für genau diesen Host (mit Port) und steht im Audit. Der OpenAI-Standardweg, lokale Modelle und Instanz-Ziele sind davon nicht betroffen. Einzelheiten in `docs/reembedding.md`.

## Downloads

Heruntergeladen wird nur auf eine ausdrückliche Admin-Aktion, nur eine feste Version, nur über https, Weiterleitungen nur über https, Größe und SHA-256 werden vor dem Umbenennen geprüft. Es gibt zwei Hosts, dazu für den Platz `media` als eigene bestätigte Aktion die Paketquelle (siehe "Medienraum"):

- Laufzeit `llama.cpp` b12971 von `github.com/ggml-org/llama.cpp/releases/download/b12971/` (Weiterleitung auf GitHubs Release-Speicher).
- Chat-Modelle von `huggingface.co` (Weiterleitung auf dessen Speicher), je mit festem Commit.

| Datei | Größe (Byte) | SHA-256 |
|---|---|---|
| `llama-b12971-bin-ubuntu-x64.tar.gz` | 23770820 | `2a0c28bcf11fcd21335c6eac7d079e9072e40ca47e05bd67d7908cec28bdc1ab` |
| `llama-b12971-bin-ubuntu-arm64.tar.gz` | 19311465 | `143c6b6a6522af430474cd10cb3cf3cdf173f7c3fd1cc052190e187cfed6feaf` |
| `llama-b12971-bin-macos-arm64.tar.gz` | 17065965 | `e9d5007b262ca8d363d7832d4e821a5be2bca89e28a675f4c5f02b55c6e7e3f2` |
| `llama-b12971-bin-macos-x64.tar.gz` | 12778074 | `5c168cf6cbdfa6f313794d63116f5d3d983da3ed5d43855a6cef3c3e9370c232` |
| `llama-b12971-bin-win-cpu-x64.zip` | 25598807 | `d9daaf3bbfdcc69f6dfe10ec47f7eb25b5f525d72e12e365f0dcc82dd71ec832` |
| `llama-b12971-bin-win-cpu-arm64.zip` | 13532909 | `2ae3a92c78889a82ca6fa5bfbb5c636b11d6df56efd54fd78c5ac3ebe9e5335c` |
| `d1-2B-Q4_K_M.gguf` (LiquidAI/d1-2B-GGUF, Commit `4a181094d1b6addfaa3a0956f78e7ab2aa406a0c`, LFM Open License v1.0) | 1099629888 | `adca5789ad30ae6027e8e936749bb9f19673097492ab26fa1c5b69643ca50b4b` |
| `Kev-4B-Q4_K_M.gguf` (ggml-org/Kev-4B-GGUF, Commit `f4624b6bb7072f1bab726a622c1cad3f96030b9e`, Apache-2.0) | 3033489824 | `33ae6b18926502b2209a1bf7d3b61a350d65938441515c686bb87d226a19eff9` |

**Für Embedding-Modelle ist nichts festgelegt**, außer den unten genannten Medien- und 300M-Einträgen. Andere GGUF-Modelle besorgst du selbst; der Hash steht in deinem Profil, und `install --file` kopiert nur eine reguläre Datei (kein Symlink) mit passendem Hash ins Zustandsverzeichnis.

## Prozesse und Dateien

Verwaltete Server binden nur an `127.0.0.1` mit freiem Port, je Start mit einem zufälligen Bearer-Schlüssel in einer Datei (`0600`), die beim Ende gelöscht wird. Die Prozessumgebung ist eine feste Liste, `stdio` ist verworfen, es gibt keine Shell. Zustandsverzeichnisse haben `0700`, Dateien `0600`, Symlinks werden nie verfolgt. `remove`, `uninstall` und das Entfernen eines Endpunkts schreiben einen Eintrag ins Löschprotokoll.

## Was nicht passiert

Kein automatischer Download, kein automatischer Start, keine Umstellung bestehender Einstellungen, kein Failover in einen anderen Vektorraum. Medien (Bilder, Audio) laufen nur mit aktivem Medienraum (`docs/media-space.md`) und nur zu Endpunkten mit eigener Medien-Bestätigung.

## Medienraum

Alle Einträge gelten nur nach einer Admin-Aktion. Downloads gehen immer an `huggingface.co` mit `resolve/<commit>/<datei>`, nie über `main`; Größe und SHA-256 werden vor dem Umbenennen geprüft.

| Katalog-Id | Repo und Datei | Commit | Größe (Byte) | SHA-256 | Lizenz |
|---|---|---|---|---|---|
| `embeddinggemma2-litertlm` | `litert-community/embeddinggemma-2-740m-litert-lm` / `embeddinggemma-2-740m.litertlm` | `8e39b14c46793eb93dbcda2aa21c6c7bf9779689` | 484622336 | `e7a8a2204b91e0f96e92960e84a09a89212e1633dcb7575a9bf3378b4df77f4c` | Apache-2.0 |
| `embeddinggemma-300m-q4_0` | `ggml-org/embeddinggemma-300M-qat-q4_0-GGUF` / `embeddinggemma-300M-qat-Q4_0.gguf` | `8dd0ca2a66a8f14470acb0e2a71f801afbc5fb73` | 277852192 | `50d28e22432a148f6f8a86eab3700f92add5d1f54baf7790675a2a4dadbccf26` | Gemma (Bestätigung Pflicht) |
| `gemma4-e2b-q4_0` | `ggml-org/gemma-4-E2B-it-GGUF` / `gemma-4-E2B-it-Q4_0.gguf` | `2a8538c2e2d4687953a86c422c7c623cfd022880` | 2841481184 | `8e30dff3ac4c8434c49a7036fa15564bdbb6044e42bf04550bf1a096ad7e6a52` | Apache-2.0 |
| `gemma4-e2b-mmproj-q8_0` | `ggml-org/gemma-4-E2B-it-GGUF` / `mmproj-gemma-4-E2B-it-Q8_0.gguf` | `2a8538c2e2d4687953a86c422c7c623cfd022880` | 557368096 | `042cc2561806cd3b5cb5efb25cab76911e3100c43cc09d854904f921924b1429` | Apache-2.0 |
| `gemma4-e2b-litertlm` | `litert-community/gemma-4-E2B-it-litert-lm` / `gemma-4-E2B-it.litertlm` | `b195f9cce7ee203dba06292ca739576276371861` | 2588147712 | `181938105e0eefd105961417e8da75903eacda102c4fce9ce90f50b97139a63c` | Apache-2.0 |

**Python-Räder (Platz `media`).** Das Repo enthält die Lock-Datei `lib/local-inference/litert/litert-lm-0.20.1-cp312-linux-x86_64.requirements.txt` (13 Pakete, je mit sha256). Ihr eigener sha256 ist im Code festgelegt:

`ab630399833ef78f257b8e3bf42bd309767c42270941393a3086554279d90e54`

Vor jeder Installation wird die Datei neu gehasht; pip liest die geprüften Bytes aus dem Zustandsordner, nie die Repo-Datei. Installiert wird nur mit `--require-hashes --only-binary :all: --no-deps --no-index`. Die Räder kommen aus einem vom Admin genannten Verzeichnis (kein Netz) oder, als eigene bestätigte Aktion (`--accept-download`), mit `pip download` von den PyPI-Hosts. Das Lock gilt nur für CPython 3.12 unter Linux x86_64.

**Rechte und Egress.**
- Medien-Aktionen (`media enable`, `ack`, `endpoint`, `describe`, `ffmpeg`, `purge`, `delete`, Installation von `media` und `vision`) brauchen `operator.admin`; `media status` und `media queue` nur `operator.read` und zeigen keine Inhalte, Pfade oder Texte.
- Bild- und Audiobytes verlassen den Rechner nur zu einem Endpunkt mit Medien-Bestätigung, gebunden an den Host-Hash. Eine Text-Bestätigung deckt keine Medien, die Medien-Bestätigung keine Bildbeschreibungen (eigene Bestätigung). Eine zweite Bestätigung für Anfragetexte gibt es nicht; die Medien-Bestätigung deckt sie ab und der Dialog nennt beides.
- An Endpunkte gehen nur Bytes oder Data-URIs, nie Pfade.

**Restrisiken.**
- **LiteRT ohne Authentifizierung:** `litert-lm serve` prüft keinen Schlüssel. Der verwaltete Platz bindet nur an `127.0.0.1`; jeder lokale Prozess und jeder lokale Nutzer kann den Port nutzen. Ein externer LiteRT-Host braucht Tailnet-ACL oder einen Proxy.
- **Auflösung durch den Server:** `litert-lm serve` holt `image_url`-Werte mit `http(s)://` selbst und liest jeden anderen Wert als lokalen Dateipfad (auch `file://`). Das Plugin sendet nur Data-URIs; der Routenfilter prüft Pfade, nicht den Inhalt des Bodys. Ein Proxy, der nur `POST /v1/embeddings` mit Data-URIs durchlässt, schließt das.
- **Klartext im Fehlerfall:** LiteRT schreibt bei jedem Inferenzfehler die ganze Anfrage nach stdout und in die 500-Antwort. Der Supervisor liest die Pipes immer, setzt Zeilen über Chunk-Grenzen zusammen, verwirft Zeilen mit `Error during inference` oder `with prompt`, schwärzt Base64-Folgen (vor dem Kürzen) und kürzt auf 200 Zeichen; der Puffer ist auf 64 KB begrenzt und nur im Test lesbar. Der Status zeigt nur Fehlerklassen und Zeilenzahlen. Fehlertexte eines Endpunkts gehen nur geschwärzt weiter.
- **Fremde Dateien an ffmpeg:** Eingaben stammen aus Chats. ffmpeg läuft nur hinter dem Admin-Schalter, ohne Shell, mit festen Argumenten, erzwungenem Eingangsformat aus der Magic-Byte-Bestimmung, `-protocol_whitelist file`, Zeit- und Größengrenze und niedriger Priorität; stderr wird nie gespeichert. Es wird nie heruntergeladen.
- **Erfundene Beschreibungen:** Bildbeschreibungen sind maschinell und unsicher (erfundene Wahrzeichen und Eigennamen sind gemessen). Sie sind als maschinell markiert gespeichert und werden nie als Textzeile in den Textraum geschrieben.
- **Gesichter und Stimmen Dritter:** Gruppen sind standardmäßig aus, Kanäle werden nie aufgenommen.
- **Löschen:** Nach einem LanceDB-`delete` liegen Text und Vektor noch in der Datendatei und in alten Tabellenversionen. Der Löschpfad schreibt die Medientabelle ohne die Zeile neu, räumt alte Versionen auf und prüft die Datendateien; ein Fund ergibt `delete_incomplete`. **Snapshots und das Archiv halten das Medium weiter** und werden nie automatisch verändert; `media delete --list-snapshots` listet die betroffenen Snapshots. Das Archiv läuft nach `storage.archiveRetentionDays` ab (Standard 30 Tage).
- **Priorität gilt für den Platz, nicht für ffmpeg:** ffmpeg bekommt `nice`/`ionice` nur als eigenen Aufruf-Präfix, wo vorhanden.
