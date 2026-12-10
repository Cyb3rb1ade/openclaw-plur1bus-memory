# Re-Embedding: Embedding-Modell wechseln (7.27.0)

Mit Re-Embedding wechselst Du das Embedding-Modell (Anbieter, Modell oder
Dimension), ohne Erinnerungen zu verlieren. Alles ist eine Option: ohne eine
der unten genannten Aktionen verhält sich PLUR1BUS wie 7.26.1. Nichts wird
automatisch migriert, heruntergeladen oder umgestellt.

## Ablauf

1. **Schätzen** (`estimate`): Zeilenzahl, Textmenge, Plattenbedarf und
   Tokenkosten des Ziels. Schreibt nichts. `--probe` bettet 16 Zeilen mit dem
   Ziel ein, um die Geschwindigkeit zu messen (bei bezahlten Anbietern kostet
   das einige Token).
2. **Planen** (`plan`, mit `--dry-run` ohne Speichern): legt eine Migration an
   und gibt einmalig ein Bestätigungs-Token aus. Auf Platte liegt nur sein
   Hash.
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
   Generation wieder ein. Was seit dem Umschalten geschrieben wurde, liegt nur
   in der neuen Generation und geht dabei verloren; deshalb die Bestätigung.

Weitere Aktionen: `list` (Ziele und Migrationen), `status`, `validate
[--catch-up]`, `cancel`, `discard` (entfernt die Zielgeneration einer
abgebrochenen, fehlgeschlagenen oder zurückgerollten Migration; mit Eintrag im
Löschprotokoll), `cleanup [--grace-days N] [--apply]` (Trockenlauf, solange
`--apply` fehlt; Schonfrist 14 Tage), `token` (neues Token nach einem Neustart,
das Token liegt nur im Speicher des Gateways bzw. als Hash).

Ein Ziel wird per Profil (`--profile`) oder per `--provider --model
--dimensions` benannt, mit eigenem Endpunkt über `--base-url` und
`--api-key-env`. Einen Fingerprint von Hand brauchst Du nicht.

```bash
openclaw plur1bus-reembedding list
openclaw plur1bus-reembedding estimate --profile embeddinggemma-2-768
openclaw plur1bus-reembedding plan --id pilot-1 --profile embeddinggemma-2-768 --dry-run
openclaw plur1bus-reembedding plan --id pilot-1 --profile embeddinggemma-2-768
openclaw plur1bus-reembedding run --id pilot-1 --wait      # Token wird abgefragt
openclaw plur1bus-reembedding neo --id pilot-1 --neo run   # oder --neo skip
openclaw plur1bus-reembedding switch --id pilot-1
```

Im Dashboard gibt es die Karte "Embedding" (Zielwahl, Schätzung, Fortschritt,
Pause, Abbruch, Verwerfen, Rückweg). Sie erscheint mit schreibenden Aktionen
(`controlUi.writeActions: "all"`) und braucht `operator.admin`.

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
- Vektoren von Verhaltenskarten und Turn-Journal gehören nicht dazu; sie
  fallen nach dem Umschalten auf lexikalische Suche zurück.
- Die vorherigen Vektordateien bleiben in `generations/<id>/neo-backup/`
  (Hardlink). Schlägt das Umschalten fehl oder wird zurückgerollt, werden sie
  zurückgespielt. Eine Migration vor 7.27 (ohne Kopier-Job) braucht den Schritt
  nicht.

## Link-Index und Semantic Lens

`.plur1bus/link-index.json`, `.plur1bus/semantic-lens-index.json` und das
Checkpoint des Link-Index tragen die Raummarke `embeddingSpace` (Fingerprint-Id).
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
4. Erst danach den großen Agenten migrieren, mit Chat-Ruhe und Sicherung.

## Grenzen

- Nur der Textraum ist aktiv; ein Medienraum folgt in einem anderen Paket.
- Der Embedding-Drain des Gateways wird beim Umschalten vom Wartungs-Gate
  nicht angehalten. Ein Absturz mitten im Umschalten lässt die Raummarke
  stehen; der Sidecar liest sich dann als leer, bis `revertSwitch` bzw. der
  Rückweg ihn zurückspielt.
- Ein Prozess-Register (je Neo-Root) hält den aktiven Raum. Ein Worker-Thread
  ohne Registrierung prüft die Marke nicht.
