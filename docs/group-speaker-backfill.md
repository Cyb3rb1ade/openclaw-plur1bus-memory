# Gruppensprecher im Bestand

7.21.11 übernimmt Sprecher und Ort bei neuen Gruppennachrichten im LanceDB-Capture.
Vorhandene Zeilen erhalten beim ersten Öffnen leere Spalten.

Der Neo-Worker übernimmt in `snapshotNeoMessages` Rolle, Inhalt und Provenance.
Sein Turn-Journal und die daraus abgeleiteten Kandidaten haben weiterhin keinen
Sprecherkopf. Eine Neo-Erweiterung muss Turn-IDs stabil halten und Journal,
Kandidatenindex, Vektoren und bestehende ACL-Projektionen gemeinsam behandeln.

Ein späterer Backfill kann `sourceTurnId` als Einstieg in das Host-Transkript
verwenden. Im LanceDB-Capture ist das die Turn- oder Lauf-ID des erfassenden
Hooks. Mehrere Nachrichten und Teile können diese ID teilen, auch wenn sie aus
älteren Läufen stammen. Sitzung, Rolle und Originalinhalt oder ein belegtes
Teilstück müssen gemeinsam genau ein Transkript-Ereignis mit `__openclaw`
identifizieren. Fehlende, mehrdeutige oder widersprüchliche Treffer auslassen.

Zuerst einen Trockenlauf mit Audit je Zeile ausführen. Er erfasst Memory-ID,
Transkript-Eintrags-ID, Zuordnungsmethode und Ergebnis. Ein späterer Schreiblauf
braucht einen Snapshot, denselben geprüften Eingabestand und ein Audit der
angewendeten Änderungen. Text, Zusammenfassung, Spalten und Embedding müssen
zusammen aktualisiert werden. Anschließend Vektor- und Volltextindex prüfen.

## Rollback

7.21.11 ergänzt die sechs Spalten beim Öffnen, auch bei deaktiviertem Sprecherkontext.
Im Offline-Test mit LanceDB 0.26.2 konnte `MemoryDB.store()` aus 7.21.10
(`origin/main` bei `7720995f`) vor der Migration schreiben. Danach blieb
der Bestand lesbar und der Append scheiterte mit `Append with different schema`.
`sensitivity` und `sensitivitySource` ergaben denselben Fehler mit 7.21.1.
Wie bei `chunkGroupId` lieferten erst die neuen Schreiber Standardwerte.
Eine Migration beim ersten Gruppen-Capture würde das Problem nur aufschieben.
Für den Rückweg den Gateway stoppen, den LanceDB-Snapshot von vor dem Upgrade
wiederherstellen und 7.21.10 starten. Die wiederhergestellte Testkopie war beschreibbar.
`captureGroupSpeakerContext` vor dem Neustart aus der Konfiguration entfernen, falls gesetzt.

Ohne Datenverlust geht der Rückweg auch über das Entfernen der sechs Spalten
(`table.dropColumns(["speakerName", "speakerId", "speakerKind", "groupTitle",
"threadId", "replyToId"])` je Tabelle, Gateway gestoppt, Snapshot vorher).
Im Test mit LanceDB 0.26.2 schrieb ein Schreiber ohne die Spalten danach wieder;
alle Zeilen blieben erhalten. Der Urheber-Kopf in `text` und `summary` neuer
Gruppen-Erinnerungen bleibt dabei stehen.
