# Gemeinsame Inferenz-Instanz (7.27.0)

Die Instanz bündelt, wohin PLUR1BUS Anfragen an Sprachmodelle und Embedding-Modelle schickt: externe GPU-Hosts (zum Beispiel im Tailnet) nach Priorität, dazu ein optionaler lokaler Rückfall auf demselben Rechner. Sie bedient zwei Zwecke: die Entscheidungen des Decision-Clients (Route `local`) und das Embedding-Ziel des Re-Embeddings. Medien-Embedding ist in dieser Version gesperrt (`uses.mediaEmbedding` nimmt nur `off`).

**Alles ist Option.** Ohne den Block `localInference` in der Config startet kein Prozess, geht keine Anfrage hinaus, läuft kein Timer, und es gibt weder eine neue Zeile in `/plur1bus state` noch eine neue Dashboard-Karte noch einen neuen Schlüssel in bestehenden Statusdaten. Installation, Download, Start und jede Änderung gibt es nur durch eine ausdrückliche Admin-Aktion (CLI oder Dashboard mit `operator.admin`), nie per Chat.

## Zwecke und Modi

| Zweck | Werte | Standard |
|---|---|---|
| `uses.decision` | `off`, `auto`, `gpu`, `local` | `off` |
| `uses.embeddingTarget` | `off`, `auto`, `gpu`, `local` | `off` |
| `uses.mediaEmbedding` | nur `off` | `off` |

`gpu` nutzt nur externe Endpunkte nach `priority` (kleinere Zahl zuerst), `local` nur die laufenden lokalen Plätze, `auto` erst die externen, dann die lokalen. Die Wahl ist klebrig: Solange der gewählte Endpunkt gesund ist, bleibt er. Fällt er aus, kommt der nächste; läuft ein Zweck auf dem lokalen Rückfall, wird ein höher priorisierter Endpunkt nach `probe.returnAfter` Erfolgen in Folge wieder genommen. Für Embeddings gibt es nie einen Kandidaten mit anderer Identität: Passt keiner, ist das Ergebnis `no-candidate`, nie ein anderer Vektorraum.

## Endpunkte

Jeder Endpunkt hat `id`, `baseUrl`, `backend` (`llama-server`, `litert-lm`, `other`), `priority`, optional `model`, einen Schlüssel nur als Name (`apiKeyEnv` oder `apiKeyRef`) und Grenzen für Zeit und Parallelität. Die Adresse folgt derselben Richtlinie wie `decisionModel.custom`: https, http nur für Loopback, private Netze, Tailnet und `*.local`, keine Zugangsdaten in der Adresse, keine Weiterleitungen, Link-Local- und Metadaten-Adressen nie, das DNS-Ergebnis wird mitgeprüft.

**Datenweitergabe:** Jeder externe Endpunkt braucht eine Bestätigung, gebunden an den Host-Hash, auch im Tailnet. Ohne sie ist er `blocked: egress-blocked` und wird für keinen Zweck gewählt. Wechselt die Adresse, verfällt die Bestätigung.

**Fähigkeiten** erkennt eine Probe: Chat, System One, Embeddings (Dimension, Prüfstatus `canary`, `declared+probed` oder `unverified`), Bild und Audio. Bild und Audio werden nur angezeigt ("erkannt, noch nicht genutzt"). Proben senden nur feste Konstanten, nie Erinnerungstexte. Die periodische Probe läuft nur, wenn mindestens ein Zweck nicht `off` ist; `probe` auf Befehl geht immer.

LiteRT-LM gibt es nur als externen Endpunkt (`backend: "litert-lm"`). Es bindet standardmäßig an `0.0.0.0` und hat keine dokumentierte Authentifizierung: Binde es ans Tailnet oder stelle einen Proxy davor. Die Verantwortung dafür trägst du.

## Lokaler Rückfall

Zwei Plätze, je ein `llama-server` auf `127.0.0.1` mit freiem Port und einem Bearer-Schlüssel je Start: `chat` (Katalogmodell `d1-2b` oder `kev-4b`) und `embedding` (Profil mit lokaler GGUF-Datei). `start` und `stop` speichern einen Soll-Zustand (`local.slots.<platz>.run`); nur Plätze mit `run: true` starten mit dem Gateway. Kein Turn, kein Recall, keine Probe startet je einen Server. Ein Prozess bekommt `os.setPriority(pid, 10)`; beide zusammen belegen höchstens Kerne minus 2 Threads. Nach dreimal Absturz in zehn Minuten bleibt der Platz `failed`, bis du `restart` ausführst.

Ist `uses.decision` nicht `off`, startet der Decision-Controller seinen eigenen Server nicht noch einmal. Ein schon unter `_local-decision/<id>/` geladenes Modell übernimmt der Chat-Platz nach Hash-Prüfung ohne zweiten Download.

**Embedding-Modelle:** Im Repo ist kein GGUF-Embedding-Modell mit Hash festgelegt. Ein Download per Name gibt es deshalb nicht (`artifact_not_pinned`). Lege ein Profil mit eigenem Hash an und installiere eine eigene Datei mit `install --file … --sha256 … --profile …`; der Hash muss dem `artifactSha256` des Profils entsprechen.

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
| `install --slot chat\|embedding (--model <id> \| --file <pfad> --sha256 <hex> --profile <id>) [--accept-license] [--wait]` | Download, Import oder Übernahme |
| `start`, `stop`, `restart [--slot s]` | Soll-Zustand setzen bzw. neu starten; ohne `--slot` alle Plätze, auf die es passt |
| `uninstall --slot s` | Modell entfernen (Löschprotokoll) |
| `acknowledge-egress <id>`, `revoke-egress <id>` | Bestätigung binden oder widerrufen |
| `profile add <id> --model --dimensions --artifact-sha256 […]`, `profile remove <id>`, `profile list` | Embedding-Profile |

Das Dashboard kennt dieselben Aktionen bis auf Profile und `install --file`; Referenzvektoren (`canary.vector`) und `decision.wire` stehen nur in der Config. `update`, `cancel-install` und `set-local` (Threads) sind nur als Gateway-Methode erreichbar; Priorität, Bezeichnung und Zeitgrenzen eines bestehenden Endpunkts ändert man dort oder in der Config.

## Dashboard

Die Karte "Lokale Instanz" (Reiter Embedding) erscheint nur, wenn `localInference` konfiguriert ist. Sie holt ihre Daten über die Gateway-Methode `plur1bus.instance.status` und zeigt Zweck-Schalter, die Endpunkttabelle mit Fähigkeits-Chips, ein Formular mit Bestätigung der Datenweitergabe und den lokalen Rückfall. Ändern geht nur mit `operator.admin` und `controlUi.writeActions: "all"`; die Aktionen `instance.*` laufen über `plur1bus.control.adminAction`, nie über die Schreib-Liste. Die serverseitig gerenderte Seite zeigt den Stand nur lesend. Der erste Endpunkt wird mit der CLI angelegt, danach erscheint die Karte.

## Gateway-Methoden

- `plur1bus.instance.status` (`operator.read`): Status ohne Schlüssel, ohne Parameter.
- `plur1bus.instance.admin` (`operator.admin`): geschlossene Operationen `add`, `remove`, `update`, `acknowledge-egress`, `revoke-egress`, `profile-add`, `profile-remove`, `set-use`, `probe`, `install`, `cancel-install`, `uninstall`, `start`, `stop`, `restart`, `set-local`. Unbekannte Felder, falsche Typen und Werte außerhalb der Mengen ergeben `denied_value`.

Sicherheit und Download-Hosts: `docs/security-local-inference.md`. Einstellungen: `docs/configuration.md`. Embedding-Ziel: `docs/reembedding.md`.
