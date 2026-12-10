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

Heruntergeladen wird nur auf eine ausdrückliche Admin-Aktion, nur eine feste Version, nur über https, Weiterleitungen nur über https, Größe und SHA-256 werden vor dem Umbenennen geprüft. Es gibt zwei Hosts:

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

**Für Embedding-Modelle ist nichts festgelegt.** Es gibt keinen Download-Eintrag und keinen Hash im Repo. Das GGUF-Modell besorgst du selbst; der Hash steht in deinem Profil, und `install --file` kopiert nur eine reguläre Datei (kein Symlink) mit passendem Hash ins Zustandsverzeichnis.

## Prozesse und Dateien

Verwaltete Server binden nur an `127.0.0.1` mit freiem Port, je Start mit einem zufälligen Bearer-Schlüssel in einer Datei (`0600`), die beim Ende gelöscht wird. Die Prozessumgebung ist eine feste Liste, `stdio` ist verworfen, es gibt keine Shell. Zustandsverzeichnisse haben `0700`, Dateien `0600`, Symlinks werden nie verfolgt. `remove`, `uninstall` und das Entfernen eines Endpunkts schreiben einen Eintrag ins Löschprotokoll.

## Was nicht passiert

Kein automatischer Download, kein automatischer Start, keine Umstellung bestehender Einstellungen, kein Medienpfad (Bilder und Audio werden nur erkannt), kein Failover in einen anderen Vektorraum.
