# Sitzungsschlüssel im Bestand nachtragen

Vor 7.21.2 gespeicherte Chat-Erinnerungen haben meist keinen `sessionKey`.
Der Nachtrag in 7.21.16 verbindet ihre `sourceTurnId` mit der Lauf-ID des
Hosts. Er bearbeitet aktive und nicht abgelaufene Nutzer- und Assistant-Zeilen
aus den Tabellen `memories` der einzelnen Agenten. Er kann auch nach der
ersten [Verkettung im Bestand](supersession.md#bestands-nachtrag) laufen.
Sobald das Skript für einen Agenten Schlüssel geschrieben und die Tabelle
geprüft hat, setzt es dessen Nachtragsfortschritt in allen Namespaces zurück.
Die Verkettung prüft die zuvor übersprungenen Zeilen beim nächsten Durchlauf.
Gespeicherte Paarurteile bleiben erhalten.

## Trockenlauf

Auf dem Host aus dem installierten Plugin-Verzeichnis mit Node 24 oder neuer
aufrufen. SQLite und zstd müssen in Node verfügbar sein.

```bash
PLUR1BUS_STATE_DIR="${OPENCLAW_HOME:-$HOME/.openclaw}"
PLUR1BUS_AGENTS_DIR="$PLUR1BUS_STATE_DIR/agents"
PLUR1BUS_STORE_DIR="$PLUR1BUS_STATE_DIR/memory/lancedb-namespaced"
PLUR1BUS_HOST_STATE_DB="$PLUR1BUS_STATE_DIR/state/openclaw.sqlite"

node scripts/session-key-backfill.mjs --dry-run --all --json \
  --openclaw-home "$PLUR1BUS_STATE_DIR" --agents-dir "$PLUR1BUS_AGENTS_DIR" \
  --state-db "$PLUR1BUS_HOST_STATE_DB" --base "$PLUR1BUS_STORE_DIR"
```

`--agent main` wählt einen Agenten. Bei benannten Namespaces den Schreibpfad
über `--base` angeben. Ohne diese Option ermittelt das Skript die Speicherwurzel
aus `openclaw.json`, wie beim Gruppensprecher-Nachtrag.

Das Skript liest pro Agent `<agents-dir>/<id>/agent/openclaw-agent.sqlite`.
Belege kommen aus Sitzungsfenstern und -knoten, Transkript-Ereignissen und
-Archiven (auch zstd), Laufzeit-Trajektorien sowie Eingabe-, Abschluss- und
Tool-Tabellen. In der Host-State-DB kommen `audit_events` und
`session_state_events` hinzu, sofern die Tabellen mit den benötigten Spalten
vorliegen. `--legacy-trajectories` liest auch Trajektoriendateien aus den
Agentenverzeichnissen `sessions` und `session-sqlite-import-archive`.
Für diese Quelle zählen nur die obersten Schlüsselfelder gültiger
OpenClaw-Trajektorieeinträge. Links auf Ziele außerhalb des jeweiligen
Verzeichnisses oder auf fehlende Dateien zählt der Bericht unter `sources.legacy.skipped`.

`--run-map <tsv>` ergänzt eine Quelle mit den Spalten `runId`, `sessionKey` und
optional `method` in dieser Reihenfolge. Die gleichnamige Kopfzeile ist optional.
Ein vorhandener Schlüssel in der Erinnerung hat Vorrang. Zu einer Lauf-ID
müssen alle gefundenen Sitzungsschlüssel nach dem Trimmen exakt übereinstimmen.
Auch ein Schlüssel mit Thema und derselbe Schlüssel ohne Thema gelten hier als
unterschiedlich. Der Schlüssel muss den Agenten der Zeile nennen und einen
Chat bezeichnen. `origin=dm` erlaubt `direct`, `origin=group` erlaubt `group`
oder `channel`. Cron-, Subagent- und andere interne Sitzungen werden übersprungen.

Die JSON-Ausgabe zählt je Agent Kandidaten, Treffer nach Quelle und Chat-Art,
Mehrdeutigkeiten, Herkunftskonflikte, Fremdagenten und Nicht-Chat-Schlüssel.
`counts.duplicateId` zählt alle Zeilen mit einer mehrfach vorkommenden ID,
auch wenn eine der Zeilen bereits einen Schlüssel hat. Diese IDs werden
übersprungen. `backfillProgressNamespaces` meldet, in wie vielen Namespaces
des Agenten bereits ein Fortschritt gespeichert ist.
`noHostHitByCreatedMonth` zählt Kandidaten ohne Treffer in den Host-Daten
nach UTC-Erfassungsmonat, auch wenn eine TSV-Angabe vorliegt.
`noHitByCreatedMonth` zählt die nach allen Quellen offenen Fälle. Die Ausgabe
enthält aggregierte Zahlen ohne Erinnerungstexte oder Chat-Kennungen.

SQLite-Abfragen laufen auf einer temporären Kopie. Unter Linux und macOS
werden DB und gegebenenfalls WAL zuerst in ein privates Verzeichnis kopiert.
Unter Windows öffnet SQLite die Quelle schreibgeschützt für das Backup und
kann dabei Lesemarken in der SHM-Datei ändern. Temporäre Kopien werden beim
regulären Ende und bei abgefangenen Fehlern entfernt. Der Trockenlauf lässt
den Memory-Store und das Audit unverändert. Fehlen alte Host-Belege, bleibt die
jeweilige Zeile ohne Schlüssel.

## Anwenden und wiederaufsetzen

Gateway und andere Schreiber für das Wartungsfenster stoppen. Der Nachtrag
verlangt eine lesbare Prozessliste ohne OpenClaw-Gateway oder eingebetteten
Agentenlauf sowie `inactive` oder `failed` für die systemd-User-Unit
`openclaw-gateway`. Die Tabelle muss bereits die Spalte `sessionKey` haben.
Nach dem Stoppen einen Snapshot anlegen und den im Feld `dir` gemeldeten
Pfad als `PLUR1BUS_SNAPSHOT_DIR` setzen.

```bash
node scripts/snapshot-store.mjs create --json \
  --state-dir "$PLUR1BUS_STATE_DIR" --base-db-path "$PLUR1BUS_STORE_DIR"

node scripts/session-key-backfill.mjs --agent main --apply --json \
  --snapshot "$PLUR1BUS_SNAPSHOT_DIR" \
  --openclaw-home "$PLUR1BUS_STATE_DIR" --agents-dir "$PLUR1BUS_AGENTS_DIR" \
  --state-db "$PLUR1BUS_HOST_STATE_DB" --base "$PLUR1BUS_STORE_DIR"
```

Der Snapshot muss den aktuellen Store abbilden. Bei benannten Namespaces
kann das Sidecar für die Verkettung neben dem Schreib-Namespace liegen. In
diesem Fall umfasst der Tabellen-Snapshot das Sidecar nicht. Zurückgesetzte
Rückwärtsmarken lassen sich durch einen neuen Bestandslauf wieder aufbauen.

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

`--batch-size` steuert die
Zahl der Zeilen je LanceDB-Transaktion (Vorgabe 512). Der Vollschema-Merge
übernimmt alle Spalten außer `sessionKey` aus den vorhandenen Arrow-Daten.
Das gilt auch für Text, Vektor, `createdAt`, `updatedAt`, `validFrom` und
`validUntil`. Der Lauf braucht keinen Embedding-Anbieter. Anschließend
optimiert er die Tabelle, ergänzt bei Bedarf den Volltextindex und prüft
Volltext- und Vektorsuche in einem separaten Prozess.

Das Audit liegt unter `<base>/../.adaptive-learning/session-key-backfill.<agent>.*.jsonl`.
Es enthält die Zeilen-ID, das vorherige Schlüsselfeld, den neuen Klartextschlüssel
und seine Quelle oder TSV-Methode. Damit enthält es Chat-Kennungen und gehört
in den geschützten Speicherbereich. Erinnerungstexte werden dort nicht abgelegt.
Ausgabe und Abschluss-Eintrag in `destructive-ops.jsonl` führen
`supersessionReset` je Agent. `done` nennt die Zahl der zurückgesetzten
Namespaces. `none` bedeutet, dass kein Reset anstand. Bei `failed`
steht dort nur die Fehlerklasse. SQLite-Sperrfehler werden zweimal
mit kurzer Pause wiederholt.

Exit-Code 3 nach `--apply` bedeutet, dass die Daten geschrieben, die
Suchabfragen geprüft und das Audit abgeschlossen sind. Nur den Reset für
die betroffenen Agenten bei weiterhin gestopptem Gateway wiederholen.

```bash
node scripts/session-key-backfill.mjs --reset-supersession-progress \
  --agent main --openclaw-home "$PLUR1BUS_STATE_DIR" --base "$PLUR1BUS_STORE_DIR" --json
```

`--all` wählt alle Agenten mit Sidecar. Der Aufruf braucht keinen Snapshot
und ändert nur den Nachtragsfortschritt im Sidecar. Ein fehlgeschlagener
Reset liefert erneut Exit-Code 3. Exit-Code 1 steht für einen allgemeinen
Laufzeitfehler, Exit-Code 2 für ungültige Argumente.

Bei einer Unterbrechung den ursprünglichen Snapshot für den Rückweg behalten.
Für die Fortsetzung einen neuen Snapshot des aktuellen Stands nehmen und den
Lauf wiederholen. Die Datei `*.pending.jsonl` zeigt, welche Blöcke geplant waren.
Das Skript erkennt den geschriebenen Teil anhand der gespeicherten Schlüssel,
holt dafür Indexpflege, Abfrageprüfung und den Fortschritts-Reset nach und
plant den offenen Teil neu. Doppelte IDs aus einem älteren Audit überspringt
es, wenn der bisherige Schlüssel noch vorhanden ist und keine Kopie den
geplanten neuen Schlüssel hat. Bei mehrdeutigem Stand sind Audit und
Snapshot vor der Fortsetzung zu prüfen.
Bei einer fehlgeschlagenen Abfrageprüfung den Gateway gestoppt lassen und
den Store aus dem ursprünglichen Snapshot wiederherstellen.

## Wirkung auf den Abruf

Bisher galten Legacy-DM-Zeilen im belegten Besitzer-Direktchat als `sameChat`.
Das gilt auch für bestimmte Hintergrundzüge im Besitzer-DM ohne eingehende
Nachricht. Legacy-Gruppenzeilen zählten im Direktchat als `groupInDirect`
und in Gruppen oder Kanälen als `unknown`.

- Mit Schlüssel gilt der belegte Chat als `sameChat`. Damit kann auch im
  tatsächlichen Direktchat eines anderen Nutzers oder in der eigenen Gruppe
  eine vertrauliche oder noch unklassifizierte Erinnerung wieder erscheinen,
  sofern die übrigen Abrufregeln sie zulassen.
- Ein anderer Direktchat zählt als `foreignDirect` (Standardgewicht 0,35).
  Das betrifft im Besitzer-DM auch bisher als gleich behandelte Zeilen aus
  einem anderen DM oder Bot-Konto. In Gruppen und Kanälen waren DM-Zeilen
  bereits fremd.
- Gruppen und Kanäle bleiben im Direktchat `groupInDirect` (0,85).
  In einer anderen Gruppe oder einem anderen Kanal gilt `otherGroup`
  (0,50, wie bisher `unknown` in der Voreinstellung). Eigene Gewichte
  können diesen Abruf strenger machen.

Für fremde Treffer gelten das Fremdlimit sowie der Ausschluss vertraulicher
und unklassifizierter Erinnerungen. In Gruppen und Kanälen brauchen fremde
Treffer außerdem ein LLM-Urteil. Die Verkettung verlangt weiterhin ihre
eigenen Lebenszyklus- und ACL-Prüfungen.

## Rückweg

Bei gestopptem Gateway den Snapshot **vor** dem ersten Backfill
zurückspielen. Das betrifft den ganzen Store und die mitgesicherten Ordner
außerhalb. Der Restore legt den bisherigen
Store daneben ab. Bei einem ausstehenden Audit des zurückgenommenen Laufs
dieses Audit getrennt archivieren, bevor ein neuer Lauf startet.

```bash
node scripts/snapshot-store.mjs restore --json \
  --state-dir "$PLUR1BUS_STATE_DIR" --base-db-path "$PLUR1BUS_STORE_DIR" \
  --id "$(basename "$PLUR1BUS_SNAPSHOT_DIR")"
```
