# Changelog — PLUR1BUS Memory

Alle wichtigen Änderungen an diesem Projekt werden in dieser Datei dokumentiert.

Das Format basiert auf [Keep a Changelog](https://keepachangelog.com/de/1.1.0/),
und dieses Projekt folgt [Semantic Versioning](https://semver.org/lang/de/).

## [Unreleased]

## [7.29.7-hermes.0]

Der [Funktionsabgleich mit OpenClaw](docs/audits/hermes-7.29.7-coverage.md) umfasst die Änderungen ab 7.29.2 und die Besonderheiten der Hermes-Installation.

### Neu in Hermes Desktop, Dashboard und Controls

- **Obsidian** – Geänderte Notizen im privaten Chat einzeln prüfen oder risikoarme Vorschläge gemeinsam freigeben. Der Abendhinweis erscheint nur bei offenen Punkten aus dem jüngsten Paket der letzten 24 Stunden. Uhrzeiten, Zeitzonen, Zustellung, Ausschlüsse und Prüffrist lassen sich pro Profil einstellen.
- **Speicherung und Abruf** – Automatische Duplikatprüfung nach Autor und exaktem Text. Für eine semantische Zusammenführung sind zusätzliche Freigaben erforderlich. Datumsfilter berücksichtigen die lokale Zeitzone. Treffer, Statistiken und Rückmeldungen verwenden die tatsächlich sichtbaren Erinnerungen.
- **Bedienung** – Eingaben bleiben bei einer Aktualisierung erhalten. Veraltete Antworten und Freigaben anderer Profile werden verworfen. Die Modellvorschau nennt Profil, Zielgröße und Speicherbedarf. Der Medienraum zeigt die fertigen Dateien und erlaubt Pausieren, Fortsetzen und Verwerfen einer unfertigen Umrechnung.
- **Private Befehle** – Erinnerungswünsche auf Deutsch und Englisch mit Bestätigung. Wiki-Einträge, mehrzeilige Korrekturen und Vertrauensänderungen prüfen die aktuelle Quelle und den Besitzer. Die Skill-Werkstatt trennt Prüfung und Veröffentlichung.
- **Wartung** – Sicherungen berücksichtigen spätere Löschungen. Der Wechsel des Embedding-Modells prüft Besitz, Datensätze, Metadaten und den gesicherten Fortschritt. Der Reranker behält seine Einstellungen beim Ausschalten. Ein Schlüssel wechselt nicht unbemerkt zum nächsten Anbieter.
- **Gedächtnis** – Verbesserte Quellennachweise bei Neo und KNOWLEDGE, Sprecherzuordnung in Episoden, neutrale Stimmung, private Träume, Wochenwechsel und Hinweise. Siehe auch die [Grenzen des Ports](docs/audits/hermes-7.29.7-coverage.md#feature-coverage).

### Neu (Hermes)

- **Tabellen zusammenführen (Option, aus)** – Mit `maintenance.compaction.enabled: true` führt der geplante Tageslauf die Tabellen `memories` und `metadata` des Agenten zusammen und entfernt Versionen, die älter als `keepDays` sind (Vorgabe 7, erlaubt 1 bis 3.650 Tage). Er beginnt erst ab `minFragments` (100) oder `minVersions` (500) und wartet je Tabelle mindestens 20 Stunden bis zum nächsten Mal. Eine ungültige Angabe stoppt den Schritt, statt auf die Vorgabe zurückzufallen. Karteninhalte ändern sich nicht. Während des Zusammenführens warten alle Schreibvorgänge desselben Datenverzeichnisses.

### Behoben (Hermes)

- **Stündliche Verfeinerung** – Der geplante private Lauf bearbeitet wieder Erinnerungen, die über das Gateway in Gruppen und Direktchats entstanden sind. Seit 7.29.0 lehnte er jede davon ab. Jede Karte wird jetzt gegen genau den Chat geprüft, in dem sie entstanden ist, und nur, wenn sie dem nachgewiesenen Besitzer des Profils gehört. Nachgewiesen sind der Telegram-Besitzer und am Desktop das Systemkonto, unter dem auch der Job läuft. Teilen sich zwei Profile denselben Speicher, bleiben Desktop-Karten ausgeschlossen. Karten anderer Agenten, Profile, Workspaces und Personen bleiben ausgeschlossen. Recall und interaktive Wege sind unverändert.
- **Warteschlange** – Abgelehnte, dauerhaft fehlschlagende oder gleichzeitig geänderte Karten halten die dahinterliegenden nicht mehr auf. Der Lauf merkt sich seine Position und beginnt nach dem Ende wieder von vorn.
- **Besitznachweis im Zeitplan** – Übergibt ein Job die gemeinsame Hauptkonfiguration, zählt der Home-Kanal des einen Profils, das zu diesem Agenten gehört. Ist die Zuordnung nicht eindeutig, bleibt der Lauf gesperrt.
- **Gleichzeitige Änderungen** – Die Verfeinerung liest den aktuellen Stand der Karte unmittelbar vor dem Modellaufruf und noch einmal vor dem Speichern. Bisher blieb eine Änderung aus einem anderen Prozess unbemerkt.
- **Weitere geplante Jobs** – Verfall, Aufräumen abgelaufener Karten und die Auswertung von Rückmeldungen erreichen wieder die eigenen Karten aus allen eigenen Chats. Sie hatten denselben Fehler. Jobs, die mehrere Karten verbinden (Träume, Wissensvorschläge, Episoden, Anstöße), bleiben auf ihren genauen Bereich beschränkt, damit sich Chats nicht vermischen. Kritische Karten und Zusammenführungen aus dem Direktchat bearbeitet der Zeitplan weiterhin nur, wenn der Job die Konfiguration des Besitzerprofils bekommt.
- **Aufräumen im Zeitplan** – Der geplante Lauf geht die ganze Tabelle durch, sodass andere Karten eine abgelaufene nicht mehr verdecken. Jede Karte wird unter der Schreibsperre erneut geprüft, bevor sie ins Archiv wandert. Sind ihre Schutzangaben unlesbar, doppelt oder widersprüchlich, bleibt sie erhalten.
- **Beschädigte Metadaten** – Eine unlesbare Zeile bricht die Obsidian-Ansicht und damit den Tageslauf nicht mehr ab.
- **Bericht** – `encoding` nennt zusätzlich `scanned`, `notOwned`, `ownerVerified` und `pendingInScope`. Der letzte Wert zählt alle offenen Karten des Agenten, auch die ausgeschlossenen.

## [7.29.7] — 2026-12-28

### Behoben

- **Abendprüfung nach dem Update** – Nach dem Update von 7.29.3 oder älter meldete die Abendprüfung jeden Tag einen Fehlschlag, weil es für die früher erzeugten Dateien im Vault keinen Schreibbeleg gab. PLUR1BUS übernimmt solche Dateien jetzt von selbst, sobald es sie das nächste Mal schreibt: Dashboards, Datensätze, Projekt-Hubs, Berichte in Markdown und `commands.md`. Voraussetzung ist, dass der erzeugte Block noch zu seiner Prüfsumme passt. Eigene Felder und eigener Text bleiben erhalten, nur `commands.md` wird ganz ersetzt. Vorher legt PLUR1BUS eine Kopie des Originals unter `<baseDbPath>/.plur1bus-authority/legacy-exports/` ab; ohne Kopie wird nichts ersetzt. Dateien mit geändertem Block, Kommentaren oder eigenen Zeilen in den verwalteten Feldern bleiben unberührt (eigene Einträge in verwalteten Listen wie `sourceRefs` werden wie Werte ersetzt), `/plur1bus obsidian doctor` nennt sie. Alles andere muss niemand mehr von Hand verschieben. Erinnerungen sind nicht betroffen.

### Geändert

- **Abendnachricht** – Die geplante Abendprüfung schreibt nur noch, wenn im neuesten Paket der letzten 24 Stunden Vorschläge offen sind, und dann einen Satz mit dem passenden Befehl. Schreibkonflikte und Fehler stehen im Log und unter `/plur1bus obsidian doctor`. Dateien, die PLUR1BUS absichtlich nicht anfasst, lassen den Lauf nicht mehr fehlschlagen. Der ausführliche Bericht liegt weiter im Vault. `/plur1bus evening` zeigt die Übersicht wie bisher, aber ohne Schreibbilanz.

## [7.29.6] — 2026-12-27

### Behoben

- **Einrichtung der Cron-Jobs** – Mit OpenClaw ab 2026.12.3 legte `setup-feature-crons` keine Jobs mehr an, auch nicht bei einer Neuinstallation. Das galt ebenso für `/plur1bus setup crons` und die Einrichtung beim Gateway-Start. Bestehende Jobs liefen weiter. OpenClaw gibt Lesezugriffen seitdem nur noch einen gekürzten Auszug der Konfiguration ohne Plugin-Einstellungen, Bindungen und Kanäle, und PLUR1BUS hielt sich deshalb für ausgeschaltet. Das Skript erkennt den Auszug und fragt die Konfiguration mit `--admin` ab (OpenClaw ab 2026.12.9), sonst mit `openclaw config get`. Gelingt beides nicht, meldet es `config-snapshot-restricted`, auch im Gateway-Log, ändert nichts und versucht es beim nächsten Gateway-Start erneut. Schlüssel und Token bleiben in beiden Antworten geschwärzt. Beim ersten Start nach dem Update holt PLUR1BUS die ausgebliebenen Änderungen nach. `/plur1bus setup crons` darf jetzt zehn statt drei Minuten dauern, weil eine Neuinstallation rund 40 Jobs anlegt.

- **Große Konfigurationen** – Die Skripte lesen Antworten der OpenClaw-CLI bis 64 MiB. Bisher brachen sie bei 1 MiB ab.

- **Verfall alter Review-Pakete** – Pakete verfallen nach `obsidianBridge.staleBundleMaxAgeDays` (Standard 7 Tage) jetzt auch mit `obsidianBridge.watch: false`. Das übernimmt der Tageslauf `consolidate-daily` für alle Agenten und meldet die Anzahl als `reviewExpiry`. Bisher prüfte nur der Dashboard-Dienst die Frist, der ohne `watch` nicht läuft. Beim ersten Tageslauf nach dem Update können deshalb viele alte Pakete auf einmal verfallen. Genehmigte, aber nie übernommene Einträge verfallen mit. Wer sie noch speichern will, führt vorher `/plur1bus review apply <Paket-ID>` aus. Der Verfall schreibt keine Erinnerungen und ändert keine Dateien im Vault.

## [7.29.5] — 2026-12-25

7.29.4 wurde nicht veröffentlicht. Die Änderungen gelten gegenüber 7.29.3.

### Neu

- **Morgen-Review** – Besitzer können im privaten Telegram-Chat oder im privaten Discord-Chat ohne Progress-Streaming Vorschläge einzeln prüfen oder offene Vorschläge mit niedrigem Risiko gemeinsam übernehmen. `review.morningButtons` schaltet die Karten ein oder aus. Discord-Karten brauchen ein bestätigtes Direktziel. Die Knöpfe ergänzen keine Zusammenfassung am Cron-Ziel.

### Geändert

- **Automatisches Zusammenführen** – Ohne Rückfrage entfällt nur noch derselbe Text. Unterschiedliche Zeilenenden zählen nicht als Unterschied, alles andere schon. Auch Quelle, Beleg, Gültigkeit, Ablauf und Schutz müssen passen. Ähnliche Erinnerungen bleiben getrennt. Beim Speichern ersetzt kein Modell mehr Originale durch eine Zusammenfassung, auch nicht mit `merging.autoApply`. Das gilt ebenso für Wiki-Einträge und für Ersetzungen, die vor dem Update begonnen haben. Vorschläge der Konsolidierung entscheidest du wie bisher selbst. Es entstehen mehr Karten, vorhandene bleiben unverändert. `merging.policy: "semantic"` stellt das frühere Verhalten für neue Vorgänge wieder her.

- **Rückweg auf 7.29.3** – Diese Version kennt fünf neue Schlüssel, die 7.29.3 ablehnt: `reminders.autoExtract`, `merging.policy`, `obsidianBridge.noteImportExclude`, `obsidianBridge.noteImportExcludeReplaceDefaults` und `review.morningButtons`. Steht einer davon in `openclaw.json`, startet der Gateway mit 7.29.3 nicht. Der Installer mit `--accept-defaults` und `/plur1bus setup safe` oder `recommended` tragen vier davon ein. Entferne sie vor einem Rückweg oder setze die Sicherung von vor dem Update ein. `--rollback` des Installers macht das selbst. Node-Snapshots aus 7.29.5 nicht nach der Anleitung von 7.29.3 zurückspielen: Mit benannten Namespaces oder einer aktiven Embedding-Generation ist der Speicher danach leer, obwohl das Skript Erfolg meldet. Die sicheren Wege stehen in `docs/configuration.md` unter „Rückweg auf 7.29.3“.

### Behoben

- **Wiederherstellung** – Gelöschte Erinnerungen bleiben nach einem Restore gelöscht. Das gilt jetzt auch für `memory_forget`, `/wiki delete`, zurückgezogene geteilte Kopien, zurückgenommene Importe, alle Namespaces und gleichlautende Karten. Auch Medien, die ab dieser Version gelöscht werden, kommen in keiner Generation zurück, weder die Datei noch der abgeleitete Text. Lässt sich das Löschregister nicht zuordnen, bricht der Restore ab, bevor er etwas ändert. Bei benannten Namespaces brachte `restore-snapshot.sh` vergessene Karten bisher zurück und meldete Erfolg.

- **Wartungsskripte** – `maintain-lancedb --apply` konnte nach einem Restore den neuesten Tabellenstand löschen, weil es nach Dateizeit sortierte. Es richtet sich jetzt nach der Version und vergleicht danach Version und Zeilenzahl. `importance-backfill` überschreibt keine inzwischen vergessenen oder korrigierten Karten, `repair-tombstones` sperrt nur noch Inhalte aus `/forget`. Die Skripte verwenden den konfigurierten Speicherort und verstehen `~` und `${VAR}`. Wartungsskripte und Snapshots benutzen jetzt denselben Speicherort wie das laufende Plugin, auch bei `OPENCLAW_HOME`, `OPENCLAW_STATE_DIR`, `OPENCLAW_PROFILE`, `OPENCLAW_CONFIG_PATH`, benannten Namespaces und aktiver Generation. `backup-snapshot.sh` sichert den eingestellten Store und endet ohne Store mit Fehler. Nach einem Restore bleiben gelöschte Karten, geteilte Karten und Medien auch dann gelöscht, wenn der Pfad über einen Link angegeben ist. `auto-capture-lancedb.mjs` schreibt wieder in Tabellen aus älteren Versionen und meldet gescheiterte Zeilen mit Exit 1. Steht die Plugin-Konfiguration über `$include` in einer anderen Datei, brechen die Skripte mit einer Meldung ab, statt den Vorgabepfad zu nehmen. `repair-installed-plugin` folgt `OPENCLAW_HOME`, `OPENCLAW_STATE_DIR` und `OPENCLAW_PROFILE` und läuft bei `$include` weiter. Die LanceDB-Prüfung meldet dann „not checked“, und der Exit-Code ist 3.

- **Geteilte Altbestände** – `/plur1bus migrate-legacy-shared` hält das gemeinsame Lese-Handle nicht mehr auf einer alten Tabellenversion fest, auch nicht im Probelauf. Nach `--apply` konnte der Agent keine Erinnerungen mehr speichern. Das ist behoben, auch für bereits migrierte Tabellen.

- **Deploy-Schutz** – `protect-plur1bus-deploy.sh` vergleicht und kopiert alle Dateien des Release-Manifests, rollt Fehlschläge zurück und meldet einen ausgebliebenen Gateway-Neustart erneut. Bisher prüfte es elf Laufzeitdateien und konnte ein gemischtes, nicht ladbares Plugin hinterlassen. Nach einer gescheiterten Reparatur stellt der gemeinsame Kopierweg nur noch die Dateien zurück, die er selbst geschrieben hat. Der Neustart des Gateways aus dem Cron funktioniert wieder. Das Skript findet den OpenClaw-Ordner nach derselben Regel wie OpenClaw, auch bei `OPENCLAW_STATE_DIR` und `OPENCLAW_PROFILE`, und startet bei einem Profil dessen Gateway neu. Auch die Shell-Skripte unter `scripts/` gleicht es ab. Dafür startet es den Gateway nicht neu, und eine ersetzte Datei sichert es vorher.

- **Installer** – `--rollback` stellt den Speicher wirklich zurück, behält spätere Löschungen und verlangt einen gestoppten Gateway. Der Installer bricht bei einer `openclaw.json` mit Kommentaren ab, liest `agents.entries` und bestimmt Workspaces nach derselben Regel wie OpenClaw, einschließlich `agents.defaults.workspace` und `${VAR}`. Liegen Dateien in einem Ordner, den OpenClaw nicht liest, nennt er beide Pfade und lässt den Ordner unverändert. Pfade mit `~`, Leerzeichen oder Apostroph funktionieren, auch auf entfernten Zielen. Der Cron-Eintrag für das nicht mehr mitgelieferte `maintain-knowledge-md.mjs` entfällt. Eine Neukonfiguration behält Namespaces und aktive Generation. Die Vektordimension prüft er mit dem mitgelieferten LanceDB. Bei entfernten Zielen entsteht ein neuer Obsidian-Vault auf dem Ziel statt auf dem eigenen Rechner. Ist der Speicherort nicht auflösbar, lässt der Installer Speicherordner, GC-Skript und Cron-Eintrag mit einer Warnung aus. Nach einer Neuinstallation lädt OpenClaw PLUR1BUS jetzt. Der Installer trug bisher `memory-core` als Speicher-Plugin ein und sperrte über eine neue `plugins.allow` alle übrigen Plugins. Bestehende Installationen bekommen eine Warnung mit dem passenden Befehl. Der Installer verwendet HOME und Benutzer des Ziels, behält nach einem Re-Embedding das aktive Embedding und bricht bei `$include` in den betroffenen Teilen ab, bevor er etwas ändert. Agentennamen folgen der Regel von OpenClaw. Semantic-Discovery und REM-Dream legt nur noch `setup-feature-crons` an und stellt die alten Installer-Jobs um. Der Rollback erkennt einen laufenden Gateway auch hinter einem Symlink. Der Provider-Wizard gibt auf stdout nur noch JSON aus. Schließt die Config PLUR1BUS aus, endet der Installer mit Exit-Code 3. `setup-feature-crons` stellt unveränderte alte Agent-Turn-Jobs, auch die des Installers, jetzt auch dann auf native Befehle um, wenn ihre Funktion abgeschaltet ist. Sie rufen danach kein Modell mehr auf.

- **Reranker-Schlüssel** – Beim Wechsel des Anbieters im Dashboard geht der gespeicherte Schlüssel nicht mehr an den neuen Anbieter. Stattdessen trägt das Dashboard dessen Umgebungsvariable ein. „Aus“ behält den Anbieter für das nächste Einschalten. Die Schlüsseltabelle zeigt, wenn eine Variable gesetzt, aber nicht in der Konfiguration genannt ist.

- **Dashboard** – Eingaben bleiben beim Aktualisieren stehen, und ältere Statusantworten überschreiben neuere nicht mehr. Schätzen, Planen und Aufräumen verwenden die Werte, die gerade im Formular stehen. Vier fest vorgegebene Einstellungen sind als fest gekennzeichnet. Ein abgelehntes Umschalten nennt den offenen Schritt. Beim Umschalten des Rerankers geht kein gespeicherter Schlüssel mehr still verloren: „Aus“ und lokale Modelle behalten Schlüssel, Modell, Protokoll und Adresse, und ein Wechsel, der einen Schlüssel löschen würde, fragt vorher nach. Ein Schlüssel geht nur an den Anbieter und die Adresse, für die er hinterlegt ist. Das Dashboard findet `openclaw.json` auch bei gesetztem `OPENCLAW_HOME`, liest Dateien mit Kommentaren und sagt, wenn Konfiguration oder Gateway-Log fehlen.

- **Erlebnisstufe „Lebendig“** – Vaults, die nur in `obsidianBridge.workspaces` stehen, werden erkannt. Dort laufen jetzt Morgen- und Abend-Review sowie der Vault-Export der Verknüpfungen, die bisher übersprungen wurden. Wer das nicht möchte, schaltet `morningReview`, `eveningReview` oder `graphLinks.semanticDiscovery` unter `obsidianBridge` ab.

- **Belege der Review** – Entscheidungen über `openclaw plur1bus-command`, einen Cron oder einen Gateway-Client nennen im Freigabebeleg und im Änderungsprotokoll `operator` statt des Chatbesitzers. Dessen Kennung steht getrennt in `sessionPrincipal`.

- **Obsidian** – Die Bridge nimmt Dateien unter einem eigenen `reviewRoot` nicht mehr als neue Quellen auf. `review erklären` und `review aufdröseln` funktionieren auch mit Umlaut. Dataview-Abfragen nennen bei `reviewRoot: "."` den richtigen Ordner. `includeGlobs`, `ignoreGlobs` und `tombstoneOnDelete` wirken jetzt auch je Workspace. Nach einem Wechsel von `reviewRoot` nimmt die Bridge die alten Ausgaben nicht mehr als Quellen auf, ebenso wenig ihre eigenen Sicherungen. Ein unlesbarer Ordner bricht Sync und Review nicht mehr ab: Er wird übersprungen und gezählt, und vorhandene Dateien gelten nicht mehr als gelöscht. Der Vault-Export der Verknüpfungen richtet sich nach der Stufe des Agenten. Die Stufenvorschau kündigt nicht mehr an, dass eine niedrigere Stufe die Bridge ausschaltet. Feature-Crons finden OpenClaw auch, wenn `PATH` eine Datei nennt. Eine unlesbare Datei oder ein unlesbarer Ordner unter `records/` oder `memories/` bricht Abend-Review, Dashboards und Links nicht mehr ab. PLUR1BUS nennt die Anzahl und lässt Spiegel, Links, Aufgaben und Indexeinträge stehen, bis der Inhalt wieder lesbar ist. Ein unlesbarer Spiegel führt auch nicht mehr dazu, dass die automatischen Dashboards nach mehreren Läufen aussetzen.

- **Befehle und Skills** – `/plur1bus memory`, `forget` und `correct` arbeiten wie die Kurzbefehle, einschließlich `confirm` und `trust`. Skill-Vorschläge aus dem Workspace-Ledger erscheinen in `/plur1bus skills list` und `review`, im Dashboard, im Workshop-Sync und beim Nachtragen des Nutzen-Satzes. Befehle über den Operator-Weg stehen in Löschprotokoll, Korrekturbeleg, Vertrauensstatus, Workspace-Regel, Skill-Belegen und Einstellungsprotokoll jetzt als `operator` und nicht mehr als Besitzer des Chats (Engine-Vertrag 1.19.0, `AgentContext.operator`). Ein doppeltes `/wiki delete` hebt den Löschvermerk nicht mehr auf und meldet den Eintrag richtig als gelöscht. Teilen sich Agenten einen Workspace, zeigen `/plur1bus skills` und der Wochenhinweis nur noch die eigenen Vorschläge; der Hinweis berücksichtigt private und Workspace-Vorschläge zusammen. Die Skill-Freigabe im Chat merkt sich den Pfad des Hosts, damit „Zurückziehen“ den Skill wirklich archiviert. Aktionen von `/plur1bus` funktionieren unabhängig von Groß- und Kleinschreibung.

- **Fragmente und Laufzeit** – Die Verdichtung der Speichertabellen zählt jetzt jeden Schreibvorgang, der ein Fragment erzeugt, und prüft auch nach einem Neustart alle Agenten. Bisher zählten nur neu gespeicherte Nachrichten, und Agenten ohne neue Nachricht blieben nach einem Neustart außen vor. Viele kleine Fragmente machen den Recall langsam. Schwelle und Fristen sind gleich geblieben. Die Logzeile `recall phases` nennt am Ende zusätzlich Vorbereitung, Stimmung, Verfeinerung, Volltext, Scope-Arm, Graph, Nachbarn, Small-to-Big und Abschluss. `otherMs` ist der Rest, den kein Feld erklärt.

- **Zeitangaben im Recall** – „Gestern“ oder „am Dienstag“ meinen Kalendertage in der eingestellten `timezone`, sonst in der Systemzeitzone. Bisher galten UTC-Tage.

- **Recall-Auswahl** – Semantic Lens, Reaktivierung und Nachbarn wiederholen keine Teilstücke bereits gezeigter Nachrichten. Eigene Neo-Einträge werden nicht mehr durch ähnliche fremde verdrängt. Direktchat-Schlüssel ohne Anbieter gelten bei abweichender Person als fremd. Nach beschädigten Vertraulichkeitsurteilen werden auch zusammengeführte Erinnerungen neu eingestuft. Sehr viele Verknüpfungen schalten die Ablösungshinweise nicht mehr für den ganzen Recall ab. Die Nachricht neben einem guten Treffer erscheint auch dann, wenn sie selbst nur ein schwacher Kandidat war, und als ganze Nachricht statt als Teilstück. Semantic Lens und Gesprächs-Reaktivierung zeigen lange Nachrichten nicht mehr zusätzlich in Teilen. Fremde Neo-Einträge ohne Urteil werden auch dann zur Einstufung eingereiht, wenn vertrauliche Einträge die Plätze belegen. `memory_expand` zeigt den Hinweis „überholt“ auch bei vielen Verknüpfungen zu nicht gezeigten Einträgen. `/memory`, Datumsfilter und Datumsangaben im Prompt folgen `timezone`. „Im Dezember“ meint im Januar den vergangenen Monat. `memory_forget` findet eine bereits gelöschte Karte auch hinter vielen gelöschten Karten anderer Chats.

- **Medienraum** – Beim Wiedereinschalten oder beim Zuschalten von Gruppen und Modalitäten werden keine Medien aus der abgeschalteten Zeit mehr aufgenommen. `media enable --since-ms` setzt den Beginn ausdrücklich. `media retry` wirkt sofort, und unvollständige Löschungen entfernen auch die Mediendatei nach. Der Abgleichlauf las auf echten Hosts keine Nachrichten, weil er die Sitzung an der falschen Stelle suchte. Er funktioniert jetzt und erreicht auch Zeitfenster hinter mehr als 20.000 Ereignissen. Der Abgleichlauf meldet `incomplete` und nennt die Zahl der Nachrichten, die OpenClaw ins Archiv ausgelagert hat oder die nicht lesbar sind. Bisher stand dort `done`. Eine gescheiterte Medienlöschung blockiert den Wechsel des Medienraums nicht mehr. Eine vollzogene Löschung gilt nicht mehr als unverändert, wenn danach nur das Schließen alter Lesezugriffe scheitert. Leere Auftragsdateien nach einem Absturz werden aufgeräumt. Tempo und Restzeit der Neo-Vektoren stimmen auch nach einer Pause. Scheitert beim Rückwechsel das Schreiben der Konfiguration, prüft PLUR1BUS, was wirklich darin steht. Ist das unklar, entscheidet der nächste Gateway-Start.

- **Medien-Re-Embedding** – Pausierte oder durch einen Neustart unterbrochene Kopien lassen sich auch in der App fortsetzen. `run --wait` endet beim Fortsetzen nicht mehr vorzeitig. Kurzzeitige Lesefehler schließen keine Medien mehr aus, und ein zeitweise fehlendes Medium blockiert das Umschalten nicht mehr. Eine behaltene ältere Generation lässt sich über die Oberfläche verwerfen.

- **Episoden, Träume und Stimmung** – Jede Nachricht zählt genau einmal für Journal, Episode und Leichtschlaf, auch bei CLI-Modellen mit einem Fenster von 100 Nachrichten, nach einer Kompaktierung, nach `/new` und bei wiederholten Antworten wie „Ja, bitte“. Bisher konnten Episoden und Leichtschlaf bei CLI-Modellen nach 100 Nachrichten ausbleiben, wenn der Agent nur eine Sitzung führte. Auch Läufe nur mit kurzen Nachrichten werden nachbearbeitet. In den Vault kommen nur Episoden aus Gruppen und Kanälen, jede in einer eigenen Datei. „Ärger“, „übel“ oder „👍“ zählen auch bei sehr kurzen Nachrichten. Schnell aufeinanderfolgende Beiträge einer Sitzung werden nacheinander nachbearbeitet, und ein wiederholter Lauf erneuert dieselbe Episode. Träume lesen `SOUL.md`, Erkenntnisse des Leichtschlafs dürfen in einem Codeblock stehen. Aware und Accurate bewerten die Stimmung einer Nachricht ohne LLM. Fest gewähltes Tier 3 beachtet die Zeitgrenze und fällt auf das lokale Ergebnis zurück. In einem geteilten Workspace übernimmt kein Agent mehr die gespeicherte Stimmung eines anderen.

- **Reminder und lokale Modelle** – „Erinnere mich in einer Stunde an …“ und „in 10min“ behalten ihr Thema. Bisher wurde nur die Zeitangabe gespeichert oder der Reminder verworfen. Bei `reminders.autoExtract: false` gilt das verwaltete Decision-Modell nicht mehr als bereit, `auto` nutzt dann eine eingerichtete eigene Adresse. `openclaw plur1bus instance add` und `instance probe` warten das Ergebnis der Probe ab. Reminder verstehen „in 10 Min. an den Kuchen“, „in 1 Stunde 30 Minuten“ und „in 2 Tagen um 15 Uhr“.

- **Agentenliste** – Agenten aus `agents.entries` werden jetzt überall erkannt, auch bei abweichender Schreibweise des Namens: beim Verteilen des nächtlichen Supersession-Nachlaufs, in Gruppenköpfen, bei Erinnerungen, Sprachausgabe, Skill-Übersicht und in den Wartungsskripten. `Main` und `main` sind derselbe Agent, bei Bindungen, Besitzerlisten, Modellwahl, Temperament, Erlebnisstufe, Wissensbudget und Obsidian-Workspaces. Das Dashboard schreibt unter den vorhandenen Schlüssel. Stehen in `recall.contextWeighting.owners` zwei Schreibweisen desselben Agenten, gilt niemand als Besitzer.

- **Sprachausgabe** – Die Konfiguration wird auch gelesen, wenn der State-Ordner hinter einem symbolischen Link liegt. Bisher brach die Sprachausgabe dort mit `unsafe_path` ab.

- **Abhängigkeiten** – `semver` 7.8.6 schließt GHSA-rfgr-cjwv-66j6 (sehr langsame Auswertung präparierter Versionsbereiche). Das Paket kommt nur über die optionale lokale Inferenz hinzu. `npm audit --omit=dev` meldet wieder 0.

- **Link-Index** – Scheitert beim Aufbau eine Suche oder das Lesen der Vektoren, bleiben die früheren Links erhalten, und der Fehler wird gezählt.

- **Eingaben wie „constructor“** – Wörter wie „constructor“ gelten in Suche, Filtern, Zeitangaben, Befehlen und Karten jetzt als normaler Text. Bisher konnten sie einen falschen Zeitraum, eine Fehlermeldung oder JavaScript-Text in der Antwort auslösen. Ein Agent mit einem solchen Namen bekommt die Standardwerte. Ein Obsidian-Datensatz mit dem Typ „constructor“ bricht den Aufbau des Datensatzindex nicht mehr ab, und eine solche Memory-ID verdeckt keine semantischen Links mehr.

- **Konsolidierungstest** – Die Prüfung wiederholter Merge-Vorschläge berücksichtigt die Sperrzeit privater Speicher.

- **Betriebstests** – Das Inventar der Konfigurationszugriffe erfasst den Offline-Restore. Die Prüfung der Erfassung nach einer Schreibsperre beobachtet die einmalige Übergabe an den Scheduler.

- **Inferenztests** – Die Prüfung der Such- und Dokumentpräfixe hängt nicht mehr von der Dauer der ersten HTTP-Probe ab.

- **Provider und Cache** – Die lokale Modellwahl bleibt nach dem ersten Speichern erhalten. Recall, IPC und Bereitschaftsprüfung nutzen die passende Vektoridentität. Große IPC-Aufträge werden aufgeteilt. Der Embedding-Ersatz nutzt seinen eigenen Zugang. Striktes Reranking gibt Fehler weiter. Der Cache unterscheidet Schreibweise und Leerzeichen. Abbruch und Fristen gelten auch beim Lesen der Antwort. Fehlt in der Antwort eines Embedding-Dienstes die Positionsangabe, gilt die Reihenfolge. Scheitert auch der Ersatz, nennt die Meldung den Fehler des Hauptdienstes. Eine ausdrücklich eingestellte Vektorbreite wird gesendet. Eine Anbieterwahl vor der ersten Erinnerung ersetzt die gemerkte lokale Vorgabe.

- **Re-Embedding** – Der Wechsel wartet auf laufende Schreibvorgänge, prüft auch ältere Migrationen auf zwischenzeitliche Änderungen und öffnet nach dem Neustart die richtige Generation. Neo übernimmt nur aktuelle Vektoren und schützt die Sicherung bei fehlgeschlagener Wiederherstellung. Ein belegtes Lock beim Neo-Schritt blockiert Wechsel und Abbruch nicht mehr dauerhaft. Schreibvorgänge während des Freeze verwerfen die fertige Kopie nicht mehr, `run` setzt sie fort. Der Neo-Nachzug unterliegt derselben Frist von fünf Minuten. Änderungen an der Workspace-Richtlinie brechen eine Migration nicht ab. Lokale Inferenzprofile, Planung mit `--dry-run` und das Warten auf die Validierung sind korrigiert.

- **Obsidian** – Die Bridge unterscheidet Projektakten mit ähnlichen Namen und setzt unterbrochene Aufgabenexporte auch nach weiteren Schreibfehlern fort. Die Konfliktprüfung erkennt numerische Verweise und Ziele. In Dashboards steht der Verweis auf die Base wieder unter der Tabelle. Konfigurationen mit `maxItems: 0` oder einer Bruchzahl bleiben gültig. Der Graph überspringt mehrdeutige Speicherziele. Beim Ergänzen von Metadaten gelten kurze und vollständige Workspace-Kennungen als gleich.

- **Hintergrundaufgaben** – Sitzungswechsel trennen Beiträge und Episoden. REM berücksichtigt frühere Wochenschlüssel und eigene Versuchsgrenzen je Partition. Bearbeitete Berichte bleiben erhalten. Konsolidierung und Skill-Miner respektieren den Probelauf. Bereits zu Episoden verarbeitete Beiträge werden nach einer Kompaktierung und bei mehr als 32 Sitzungen nicht noch einmal verarbeitet. Statusänderungen und neue Einträge während des Embedding-Laufs bleiben erhalten. Eine beschädigte Zeile in `verdicts.jsonl` sperrt nicht mehr alle Urteile. Belege geteilter Skill-Vorschläge kommen aus dem geteilten Speicher. Der Skill-Miner meldet einen Fehlschlag auch neben übersprungenen Partitionen. Die Reflexion unterscheidet fehlende Daten von einem Ergebnis ohne Lücken.

- **Vertrauen und Audit** – Statusänderungen prüfen die aktuelle Karte unter Sperre. Neo speichert Entscheidungen auch bei unverändertem Text. Ein verspäteter Löschabschluss erhält den richtigen Beleg. Das Löschprotokoll enthält keinen Suchtext mehr.

- **Recall** – Zusatztreffer beachten Herkunftsgrenzen und Zeitbudgets. Bei vollständigem Embedding-Ausfall greift die aktivierte Schlüsselwortsuche auch über mehrere Speicher. Rückmeldungen beziehen sich auf ausgegebene Treffer. Neo-Einträge aus anderen Chats belegen keine Plätze mehr, wenn sie hier nicht gezeigt werden dürfen. `memory_recall` weist auf ausgefallene Embedding-Dienste hin. Bereits zusammengefasste Teile einer Nachricht erscheinen nicht noch einmal als Nachbarn. Unklare Chatkennungen gelten als unbekannte Herkunft. Active Memory und Heartbeats mit eigener Sitzung lesen in Direktchats nach den Regeln für Direktchats. Besitzerrechte bekommen sie ohne belegten Absender nicht. Der Zeitkontext unterscheidet Sitzungen.

- **Speicher und Reminder** – Verspätete Reservierungsbestätigungen und unterbrochene Zählerbuchungen bleiben zugeordnet. Die Dublettenprüfung berücksichtigt Zeilenenden und negierte Bedingungen. Die Themensuche füllt nach dem Entfernen von Kopien freie Plätze auf. Korrekturen und Bestätigungen zählen auch bei Karten, die unter einem älteren Workspace-Namen gespeichert sind.

- **Betrieb** – Die Spaltenprüfung folgt der aktiven Generation und der Feldliste des Speichers. Die Neo-Migration behält ungültige Inline-Vektoren und lässt im Probelauf temporäre Dateien stehen. Beim Neuladen schließt die ganze Engine. Der Scheduler behält ausführbare Plätze und die Deploy-Prüfung meldet reparierte Dateien.

- **Lokale Inferenz** – Modellwechsel lösen eine neue Prüfung aus. Proben halten die Platzgrenze ein. Wiederholungen berücksichtigen die Wartezeit. Das Dashboard zeigt Medien und Bildbeschreibung. Ein Modellwechsel während der Auswahl führt nicht mehr zu einem falschen Ausfall. Beim Entfernen eines Endpunktes oder Modells meldet die Instanz ein unvollständiges Audit.

- **Neo-Erklärung** – Die einfache Erklärung zeigt den Geltungsbereich auch dann, wenn er in der Sichtbarkeit oder in der Herkunft der Karte steht.

- **Review-Pakete und Vault** – Beim Verfall bleiben die Nachweise für unveränderte alte Anzeigen erhalten. Vorschauen ohne Paket legen keine Ordner an. Doctor und Einrichtung melden Konflikte mit vorhandenen Dateien oder Ordnern.

- **Wiederherstellung** – Der Node-Restore prüft spätere Löschungen vor dem Austausch des Speichers. Er findet das Löschregister jetzt über die Konfiguration, auch bei Generationen und Namespaces, und bricht ab, wenn diese nicht lesbar ist. Gelöscht werden dabei auch frühere Fassungen einer korrigierten Erinnerung und Zeilen mit doppelter Kennung. Auch beim Shell-Restore gilt die aktive Generation. Bleibt ein ausgeschlossener Medienordner im Vorgängerverzeichnis, meldet die CLI den Pfad und einen Fehler.

- **Telegram** – Gleiche Themen in Adresse und separatem Feld gelten als ein Ziel. Der Gruppenfilter erkennt Supergruppen am Sitzungsschlüssel.

- **Zeitlimits** – Der Test für verspätete Schreibabschlüsse prüft den Fristablauf mit einer kontrollierten Uhr. Damit hängt das Ergebnis nicht mehr von der Systemlast ab.

- `curation apply-conflict` zeigt im Privatchat vor der Freigabe den bisherigen und den vorgeschlagenen Text. Änderungen an Karte oder Vorschlag erfordern eine neue Vorschau.

- **Abrufzähler** – Nach einem Abbruch erkennt die Pflege eine bereits ausgeführte Buchung an einer Nummer auf der Karte. Das funktioniert auch bei geteilten Karten. Positives Antwortfeedback wird vor der Verarbeitung vorgemerkt und dem Speicher des jeweiligen Treffers zugeordnet. Die neue Textspalte bleibt bei bestehenden Karten zunächst leer. Zähler und alte Journale werden nicht umgerechnet.

- **Gleicher Text aus anderer Quelle** – Eine weitergeleitete Nachricht verdrängt keine gleichlautende Direktnachricht mehr. Wenn Quellenangaben möglicherweise gekürzt wurden oder die vorhandene Karte schwächer geschützt ist, bleiben beide Karten erhalten. Ein Wiki-Eintrag, der bald abläuft oder nur für einen Agenten gilt, verhindert keinen dauerhaften Eintrag im Workspace. Lange Neo-Beobachtungen, die sich erst nach 4.000 Zeichen unterscheiden, bleiben getrennt.

- **Auswahl kritischer Karten** – Klassifizierung, offene Liste, Verfall und Entscheidung nutzen dieselbe Regel. Abgelaufene, gelöschte und ungültige Karten belegen keinen Platz mehr. Karten in einer laufenden Korrektur kosten keinen Modellaufruf mehr. Ein Lesefehler bei der Auswahl wird gemeldet. Die offene Liste wird in einem Zug gelesen, damit eine gleichzeitige Entscheidung keine andere Karte verdeckt. Karten ohne gültige UUID und Tabellen ohne die nötigen Spalten führen zu keinem Modellaufruf. Läuft eine Karte während der Wartezeit ab, behält sie ihren Typ.

- **Beleg für übernommene Einträge** – Speicherbeleg, Gültigkeit der Karte und Freigabe für die Automatik werden getrennt geprüft. Eine unterbrochene Übernahme lässt sich deshalb auch über ein zweites Paket abschließen, wenn die Karte inzwischen als kritisch eingestuft wurde. Ins Wissen gelangt sie weiterhin erst nach deiner Freigabe. Eine später zurückgezogene Karte legt kein zweites Paket neu an. Eine geänderte Ausblendung hält einen bereits ausgeführten Merge nicht mehr offen. Unvollständige Herkunftsangaben gelten nicht als Beleg.

- **Verfall von Review-Paketen** – Der Dienst bestimmt zuerst alle zuständigen Agenten, Workspaces und Vaults. Ob ein eindeutiger Besitzer nachgewiesen sein muss, hängt nur noch vom Zielordner ab. Widersprechen sich Host und Konfiguration, bleibt das Paket offen. Bestätigung und Besitzer werden unmittelbar vor der Änderung erneut gelesen. Entfällt die Bestätigung während einer Belegprüfung oder kommt bei einem alten Paket ein zweiter Vault hinzu, bleibt das Paket offen.

- **Obsidian-Kopfdaten** – Akten, Review-Pakete, Spiegel, Karten und KNOWLEDGE.md nutzen denselben Leser. Kommentare, Kurzlisten, CRLF, BOM und Kennungen wie `007` haben überall dieselbe Bedeutung. Karten behalten beim Speichern fremde Felder und Zeilenenden. Ist die Quellenliste in KNOWLEDGE.md unlesbar, bricht `knowledge_update` ab, statt sie zu ersetzen. Titel und andere Textfelder werden nicht mehr in Zahlen oder Wahrheitswerte umgewandelt. Beim Speichern einer Karte bleiben Reihenfolge, Kommentare und beliebig benannte Eigenschaften stehen. Entscheidungen mit unlesbaren Verweisen erzeugen keine neuen Links. Das Aufräumen behält jede Aufgabe, deren Quelle nicht eindeutig feststeht.

- **Lange Befehlsantworten** – Ergebnisse bleiben gültiges JSON. Zu lange Listen zeigen Fehler zuerst und nennen unter `omitted` die Zahl der ausgelassenen Einträge. Auch sehr viele kleine Einträge lassen die Antwort nicht mehr scheitern. Bei langen Texten bleiben Ergebnis, Fehler und nächste Schritte erhalten. Die Vorbereitung der semantischen Links nennt Bestätigung und Anzahlen statt des vollständigen Plans.

- **Reminder** – Ein abgebrochener Versand mit ungeklärtem Ergebnis löst keine weitere Nachricht aus. Eine verspätete Bestätigung gilt nur für den passenden Termin und Versuch. Bei einer Stornierung bleibt der Hinweis auf eine möglicherweise noch eintreffende Nachricht erhalten.

- **Chatidentität** – Befehle, Abruf, Reminder und Zustellung unterscheiden Kontonamen wie `thread` oder `group` von der Chatart. Leere und widersprüchliche Telegram-Themen belegen keinen Direktchat. Gespeicherte Schlüssel bleiben unverändert. Bei einem gültigen Direktchat ohne Kanal bleiben die Textauszüge im Abruf erhalten.

- **Hintergrundjobs** – Cron und Gateway geben nur die vorgesehenen Statusfelder aus. Nachgedanken aus älteren Journalen gehen direkt an ein geprüftes Privatkonto. Auch bei Versandfehlern bleiben Nachricht und Fehlermeldung des Anbieters aus der Cron-Historie.

- **Cron-Aufträge** – Die Anzeige der Traumphasen berücksichtigt auch Shell- und CLI-Aufrufe und verwendet die Agentenkennung des Aufrufs. Fremde Befehle mit passenden Argumenten liefern kein Zustellziel. Die Einrichtung belässt angepasste Altaufträge bei ihren Werkzeugbeschränkungen und meldet sie zur manuellen Prüfung.

- **Schnellübernahme** – Die Antwort bei aktiven Morgenknöpfen weist auch nach erfolgreichem Speichern auf separat freigegebene Aktionen hin.

- **Aufgaben und Akten** – Unterbrochene Exporte können anhand vorbereiteter Prüfsummen fortgesetzt werden. Graphblöcke ersetzen keine Akten. Semantische Links erkennen gleichwertige Workspaces, Linkvorschläge behalten gleichlautende Projekttitel und die Zahl Null.

- **Workspace und Rückstand** – Die lokale Einstellung gilt auch beim identischen globalen Vault. Gleichwertige Workspace-Kennungen behalten die vorhandene Konfiguration. Der Chat-Doctor meldet belegte Pflichtpfade. Rückstandsseiten akzeptieren große UUID-Buchstaben.

- **Karten und Termine** – Bestand, Anzeige, Teilen und Vergessen lassen Termine aus. Korrekturen prüfen den Ablauf vor dem Schreiben. Verdichtung und Bereinigung stimmen Änderungen ab. Genauere Suche, Filter und Prüfung von Formeln und Passivsätzen.

- **Cron-Ziele und Discord** – Bei widersprüchlichen Bestandszielen bleibt die Neuanlage deaktiviert. Discord erkennt gleichwertige private Empfänger für Text und Dialog.

- **Paketprüfung** – YAML-Kommentare verdecken keine Fristwarnung. Leere Pflichtfelder erscheinen als fehlend.

- **Obsidian** – Importrücknahmen erkennen unveränderte Altspiegel mit Raute im Workspace. Graphlinks unterscheiden gleichnamige Ziele und prüfen gekürzte Aufgabenkennungen. Linkvorschläge behalten Zahlentitel und Projekttitel.

- **Vault und Review** – Initialisierung und Doctor melden belegte Ordnerpfade. Lokale Einstellungen und vorhandene Konfigurationen bleiben beim erneuten Einrichten erhalten. Befehle akzeptieren großgeschriebene Paket-UUIDs.

- **Speicher** – Klassifikation und Bereinigung stimmen die Bestandsprüfung ab. Kartensuche und Graph filtern Termine und abgelaufene Einträge. Präzisere Datumsfilter, Teilungsfristen, Rechenzeichen und Rollen beim Zusammenführen.

- **Telegram** – Der Planer erkennt direkte numerische Ziele und ergänzt eindeutige Konten bei bestehenden Aufträgen mit demselben Ziel.

- **Abend-Review und Befehle** – Der Dublettenvergleich erkennt intakte Graphblöcke nach einem ID-Wechsel. Der Soul-Patch berücksichtigt leere Dateien. Fehlende Paketfelder werden im deutschen Chat auf Deutsch benannt.

- **Aufgaben und Verweise** – Semantische Links bevorzugen den passenden Spiegel. Aufgaben mit verkürzter ID und regulärem Exportbeleg bleiben von der Pflichtfeldwartung getrennt. Leere Listen zählen als fehlende Felder.

- **Review-Pakete** – Der Vergleich mit 7.29.3 erkennt auch die frühere Blockwarnung. Der Verfall erreicht einen bestätigten Vault über das Label seines pfadgleichen Spiegels.

- **Speicher und Termine** – Abgelaufene Karten verdrängen keine gültigen Karten beim Mengenlimit. Die Bereinigung prüft den Bestand vor dem Schreiben erneut. Terminliste und Bestätigung verwenden dieselbe Zeitzone. Eine verspätete Schreibbestätigung erhält den Weckruf.

- **Zustellung** – Eindeutige Telegram-Ziele dürfen dieselbe Kontobindung ausdrücklich oder über den Standard erhalten. Critical erkennt großgeschriebene UUIDs. Nach sicherer Absage wiederholt die Reflexion eine fehlgeschlagene Rückbuchung einmal.

- **Abend-Review und Workspace** – Dubletten und Widersprüche berücksichtigen den eigentlichen Text. Leere Dashboards werden aktualisiert. Der Soul-Patch erkennt die vorhandene Schreibweise und Windows-Zeilenenden.

- **Spiegel und Aufgaben** – Alte Spiegel mit führender Raute bleiben zuordenbar. Der Index trennt Akten und gleichnamige Erinnerungen. Beide Aufgabenexporte verwenden dieselbe Ersatzkennung.

- **Übernahme vieler Aufgaben** – `review quickapply`, die Taste „Niedriges Risiko übernehmen“ und `autoApplyLowRisk` halten den Gateway nicht mehr für die ganze Übernahme an. Nach jedem Eintrag kommen Nachrichten und andere Agenten wieder an die Reihe. Bricht der Prozess mittendrin ab, setzt ein späterer `review apply` dort fort, ohne eine Aufgabe doppelt einzutragen. Nach einem harten Abbruch geht das erst, wenn die liegengebliebene Sperre abgelaufen ist (10 Minuten).

- **Plätze im Review-Paket** – Offene Checkboxen verdrängen die Notizen nicht mehr. Mit dem Standard `maxItems: 200` bekommt jede gelesene Notiz einen Platz, die übrigen verteilt die Review reihum auf die Aufgaben der Dateien. Bei kleinerem `maxItems` bleibt bis zu ein Viertel der Plätze für Aufgaben frei. Passen nicht alle Aufgaben ins Paket, nennt die Zusammenfassung ihre Zahl.

- **Review-Anzeigen** – Unveränderte Dateipaare aus 7.29.3 lassen sich aktualisieren. Das gilt auch für Pakete mit mehreren Vorschlägen oder mit Widersprüchen. Beim Verfall greift der Filter auch auf die tatsächliche Host-ID. Warnungen geben keine Verzeichniskennung als Agent aus.

- **Speicher und Termine** – Alte Tabellenversionen lösen keine wiederholte Archivierung aus. Überholte Fassungen verdrängen keine aktiven Karten. Teilausfälle der Terminerkennung lassen bestätigte Termine bestehen.

- **Zustellung** – Gleichwertige private Discord-Adressen zählen als ein Ziel. Die Einzelplanung wahrt den Zeitversatz. Bei abgebrochener Klassifikation werden ungenutzte Tagesplätze einzeln zurückgegeben.

- **Recall-Test** – Der Test für einen hängenden Embedding-Dienst prüft den Wechsel zur Stichwortsuche unabhängig von der Last beim ersten Datenbankzugriff.

- **Abend-Review** – Konflikte zu ähnlich geschriebenen Zielen bleiben getrennt. Leere Zusammenfassungen verdecken keine Dubletten in manuellen Akten. Nach Ergänzen der ID bleibt die vorhandene Pflichtfeldaufgabe in Gebrauch.

- **Aufgaben und Spiegel** – Graphlinks lassen Pflichtfeldaufgaben unverändert. Alte Spiegel mit Raute lassen sich auch mit langen Zusammenfassungen prüfen. Die Aufgabenübersicht zeigt Ersatzkennungen und zählt Aufgaben ohne ID einmal.

- **Review-Verfall** – Lesefehler beim Auflösen der Aufgabendatei zählen mit. Bei mehreren Vaults zählt eine beschädigte Paketdatei pro Durchlauf einmal.

- **Speicherpflege** – Die Bereinigung prüft die aktive Schreibroute, verschont Termine und prüft Kandidaten unter der Kartensperre erneut. Audit, Teilbilanz und Jobstatus erfassen auch verspätete Ergebnisse. Die Themensuche liest bei verdeckten Treffern weiter.

- **Zustellung** – Eindeutige Discord-Ziele funktionieren auch beim einzigen Standardkonto und mit einer Nutzererwähnung. Nach sicherer Absage wird der Tagesplatz unabhängig von der Wochenbuchung freigegeben.

- **Abend-Review** – Fristwarnungen und Wartungsaufgaben bleiben getrennt. Neue Akten behalten Beleglisten innerhalb einer Zusammenfassung. Quellpfade, Schlagwörter und die Agentenzuordnung stimmen mit der Anzeige überein.

- **Aufgaben und Spiegel** – Index und Schreiber verwenden dieselbe Aktenkennung. Alte Spiegel mit langer Zusammenfassung oder wörtlicher Raute werden anhand der Quelldaten geprüft. Rückverweise erkennen numerische und gleichlautende Text-IDs.

- **Review-Verfall** – Auch ein Spiegel ohne ID braucht bei getrenntem globalem Vault eine eindeutige Zuordnung. Der Dienst zählt fehlgeschlagene Aufgabenprüfungen und gleichzeitige Paketfehler.

- **Speicher und Graph** – Termine bleiben außerhalb der Critical-Prüfung. Listen füllen ihre Seiten mit sichtbaren Karten. Tagesgrenzen, Altstatus, Vorzeichen und Einzelkennungen werden korrekt berücksichtigt. Ungerichtete Kanten zählen pro Erfassung einmal.

- **Zustellung** – „Beide“ gilt nur bei zwei verschiedenen Karten. Die Einrichtung prüft die Review-Pfade auch bei standardmäßig aktiver Bridge und erkennt eindeutige private Discord-Ziele. Fehlt das Ziel eines bestehenden Auftrags, nennt der Startbericht die ID.

- **Vorschau und Abend-Review** – Eine ungespeicherte Morgen-Review kündigt keine Übernahme an. Herkunftsberichte bleiben je Quellkennung getrennt. Die Linkprüfung erreicht auch Dateien ohne ID.

- **Aufgaben und Quellen** – Unterschiedliche Aufgaben behalten getrennte Dateien. Änderungen an alten Übersichten bleiben erhalten. Spiegel erkennen wörtliche Rauten, Quellen erlauben innere @- und &-Zeichen. Mehrdeutige Belege liefern keine Zusammenfassung.

- **Review-Verfall** – Bei getrennten Vaults bleibt die Zuordnung zum Workspace maßgeblich. Fehler beim Lesen eines Schreibbelegs erscheinen im Fehlerzähler.

- **Speicher und Critical Push** – Formeln und Rollen bleiben unterscheidbar. Die Klassifizierung prüft vollständige Quellgruppen und lässt leere Antworten offen. Nur noch offene Karten beanspruchen freie Tagesplätze. Die Antwortfrist beginnt mit der Einstufung.

- **Critical Push** – Zitate lösen nur bei klarer Entscheidung eine Aktion aus. Bestätigungen behalten die vollständige Kurzreferenz. Discord-Aufträge für Nachgedanken und Konten wie `auto` bleiben nutzbar. Bei fehlendem Botkonto nennt der Startbericht die Auftrags-ID.

- **Abend-Review** – Projektübersichten, Einzelerklärungen und Wirkungsberichte trennen ähnlich benannte Ziele. Erledigte Entscheidungen zählen nicht mehr als offene Fragen. Die Dublettensuche meldet abgebrochene Vergleiche.

- **Obsidian** – Workspace-Namen, Pluszeichen in Quellen und Apostrophe bleiben erhalten. Aufgaben führen beide Quellenlisten zusammen. Nur ausgegebene Verweise verdrängen Rückverweise. Belegüberschriften bleiben aus der Zusammenfassung heraus.

- **Morgen-Review** – Auch wenn der globale Vault auf einen Spiegel ohne zugewiesenen Agenten zeigt, bleibt das Paket bei widersprüchlichen Bestätigungen offen.

- **Speicher und Prüfung** – Vertauschte Personen und verschiedene Rechenoperatoren bleiben getrennt. Zusammengehörige Nachrichtenteile werden gemeinsam eingestuft. Nach Ende der Speicherfrist sind keine Critical-Entscheidungen mehr möglich.

- **Critical-Karten** – Knöpfe, Zitate und kopierte Befehle bleiben an die ursprüngliche Karte gebunden. Die Einrichtung prüft die Bot-Zuordnung und erhält Discord-Ziele. Jeder gebundene Agent erhält eigene Zustellläufe. Das Tageslimit berücksichtigt den Tag der Buchung und eindeutig ausgebliebene Zustellungen.

- **Reranker-Test** – Der Test löst den Abbruch kontrolliert aus und prüft den Rückfall bei ausbleibender Antwort unabhängig von der Rechnerlast.

- **Aktenbefehle und Abendprüfung** – Mehrteilige Kennungen bleiben vollständig. Eine Überschrift im Text kürzt die Aussage nicht. Lange Wartungs- und Dublettenantworten behalten die Zahlen zur Bereinigung und zum Prüfumfang.

- **Vorschläge und Graph** – Alte Spiegel mit numerischen oder booleschen Kennungen bleiben vom Import ausgenommen. Vertrauensstufen werden wortgenau geprüft. Die Quellenauflösung berücksichtigt Dateipfade, Klammern und Leerzeichen.

- **Review-Verfall** – Auch beim Wechsel von einem benannten Spiegel in einen Spiegel ohne Agentenfeld muss dessen bestätigter Besitzer eindeutig sein.

- **Klassifikation und Übernahme** – Die Auswahl überspringt abgelaufene Karten. Gleichzeitige Läufe teilen das Tageslimit. Ein vollständiger Schreibausfall lässt den Cron scheitern. Belege bleiben nach einem Generationswechsel prüfbar. Beim Zusammenführen bleiben Rollenfolge und Schreibweise von Codebezeichnern erhalten.

- **Critical Push ohne Kontoangabe** – Critical-Push-Jobs aus 7.29.3, die kein Bot-Konto nennen, kommen weiter an, auch wenn weder die Telegram-Bindung ein `accountId` noch der Kanal ein `defaultTo` enthält. PLUR1BUS nimmt dann den Bot, den OpenClaw selbst wählen würde, aber nur, wenn dort derselbe Agent diesen Chat beantwortet. Ist das nicht eindeutig oder ist ein anderer Empfänger eingetragen, schlägt der Lauf fehl und die Einrichtung meldet `missingAccount`. Für Knöpfe ist weiterhin eine eindeutige Bindung mit `accountId` nötig.

- **Critical Push und Nachgedanken** – Text geht direkt an das Cron-Ziel. Bei Datenbankfehlern bleiben Knöpfe erhalten. Referenzen erreichen auch spätere Karten. Nachgedanken überspringen unlesbare Verläufe und schreiben nur unter Sperre.

- **Abendberichte und Projekte** – Lange Linkvorschläge nennen alle erfolgreichen und fehlgeschlagenen Ziele. Überfällige Entscheidungen und Konflikte behalten ihren Agenten. Die Konfliktprüfung erkennt die Herkunft auch bei unbekannter Vertrauensstufe. Die Projektchronik bevorzugt die Aktualisierung.

- **Notizen und Verweise** – Vollständige HTML-Tags mit Kommentaren im Attribut verdrängen keine Belege mehr. Der Import erkennt kommentierte Typen. Spiegel bleiben nach einer Workspace-Ergänzung aktualisierbar. Der Aktenleser berücksichtigt eingerückte Kurzlisten und Kommentare zu Herkunft und Vertrauen. Linktitel behalten ganze Zeichen.

- **Paketverfall** – Bei einem Spiegel ohne Agentenangabe kann die Host-Suche eine mehrdeutige Bestätigung auch bei gleichrangigen Einträgen nicht mehr umgehen.

- **Kritische Karten und Merge** – Offene Korrekturpaare warten mit Entscheidungen und Ablauf. Späte Klassifikationen respektieren Bestätigungen. Inaktive Karten verdrängen keine fälligen mehr. Lesefehler werden gemeldet. Eine Rollenangabe bleibt von einer Vorliebe getrennt und ein Merge darf keine Zahlen erfinden.

- **Cron und Nachgedanken** – Die Planung erkennt die über Node gestartete Host-CLI und vollständig zitierte Pfade mit Leerzeichen. Bestehende Reviews gebundener Agenten werden auch nach Vertreterwechsel geprüft. Leere Verläufe und belegter Nichtversand blockieren weitere Nachgedanken nicht mehr.

- **Abend-Review und Zurückstellen** – Erklärungen und Auswirkungen zählen nur eindeutige Paketzuordnungen. Abgeleitete Akten und Dashboards berücksichtigen beide Schreibweisen für Agent und Aktualisierung. Die Snooze-Antwort verwendet die Befehlszeit.

- **Notizen und Graph** – Kommentarschnitte erzeugen bei der Zitatwahl keine Tags. Titel trennen keine Emoji-Paare. Mehrzeilige Verweislisten, Pfade mit Leerzeichen und kommentierte Aktenfelder behalten ihre Zuordnung.

- **Paketverfall** – Auch ohne eigene Workspace-Zeile und ohne globalen Vault prüft der Dienst bestätigte Host-Verzeichnisse.

- **Speicher und Storno** – Nach der Klassifikation erkennen weitere Pakete einen belegten Import wieder. Abgeschlossene Merges bleiben nachvollziehbar. Offene Korrekturen warten mit der Klassifikation. Eine Zusammenfassung darf keine Person per Pronomen austauschen. Auch nachgeholte Stornobelege warnen vor laufendem Versand.

- **Cron-Planung** – Einfache Shell-Aufrufe über `nodejs` und relative Aufrufe des installierten Runners zählen bei der Planung. Bei einem Vertreterwechsel bleibt der Persona-Wochentermin belegt.

- **Abend-Review** – Lange Einzelerklärungen nennen alle abgewiesenen Dateien im Schreibbericht. Herkunft und Fristprüfung lesen auch die alternativen Feldnamen bestehender Akten.

- **Spiegel und Aktenverweise** – Unveränderte lange Zusammenfassungen helfen bei der Prüfung alter Spiegel. Graph, Konfliktprüfung und Auswirkungsanalyse lesen YAML-Kurzlisten sowie textuelle IDs wie `true`. Paketkennungen dürfen einen Kommentar tragen.

- **Review-Verfall** – Auch ohne globalen Vault kann der Dienst alte Pakete im bestätigten Host-Verzeichnis eines ausdrücklich benannten Agenten schließen.

- **Review-Belege und Erinnerungen** – Die Wiederaufnahme verträgt nachträgliche Klassifikation. Verwaiste Telegram-Reservierungen vor Versandbeginn lassen sich fortsetzen. Stornierungen berücksichtigen laufende externe Zustellungen. Der Abrufzähler beachtet Abbrüche. Geänderte Hostnamen und Pronomen bleiben unterscheidbar.

- **Cron-Einrichtung** – Bekannte Node-Optionen führen nicht mehr zur doppelten Konsolidierung. Sind die üblichen Termine belegt, sucht die Planung eine freie Minute.

- **Abendberichte** – Konflikte, Herkunft und Auswirkungen berücksichtigen alternative Verweisfelder. Auch bei langen Auswirkungsanalysen bleiben fehlgeschlagene Zielpfade abrufbar.

- **Spiegel und Graph** – Alte Spiegel mit CRLF und Graphblock lassen sich nach erfolgreicher Prüfung aktualisieren. Graphlinks berücksichtigen beide Paketfelder, Verweislisten ohne Einzug und Kommentare nach YAML-Kurzlisten.

- **Review-Rückstand** – Ein offenes Paket mit einer letzten blockierten Altfreigabe bleibt über `review show` erreichbar.

- **Tagespflege, Telegram und Zusammenführung** – Nach Fristablauf löst die Tagespflege ihre Sperre nach dem letzten laufenden Zugriff und startet keine weitere Abschwächung. Stornierungen stoppen noch nicht begonnene Telegram-Sendungen. Zeitform, Vorliebe, Nutzung und Ortsbeziehungen bleiben beim Zusammenführen erhalten.

- **Cron und Nachgedanken** – Die Zustellung erkennt umbenannte Runner-Links, die Planung beachtet Zeitlisten und meldet zusätzliche Argumente. Archivierte Sitzungen verdrängen keine fälligen Nachgedanken mehr.

- **Schreibberichte und Übersichten** – Lange Antworten von `conflicts build` und `records rebuild` behalten alle Fehlerpfade. Projektblätter zeigen auch Quellen aus `source_refs`. Wochenberichte fassen fehlende und leere Agentenkennungen zusammen.

- **Spiegel und Quellen** – Beim Zitieren bleiben mehrzeilige HTML-Tags vor Kommentaren unsichtbar. Ältere Spiegel können fehlende Standardzuordnungen erhalten. Zeilenenden werden vor der Prüfung vereinheitlicht. Graph, Erklärung und Auswirkungsanalyse erkennen kommentierte Verweise.

- **Aufgaben nach Ordnerwechsel** – Ist ein weiterer Zielordner nach einem Indexfehler unsichtbar, bleibt die Aufgabe für eine erneute Übernahme freigegeben.

- **Erinnerungen und Tagespflege** – Ein Stopp beim Laden des Telegram-Adapters gibt die Reservierung frei. Die Tagespflege prüft einen Abbruch nochmals direkt vor der Tabellenänderung. Der Duplikatvergleich trennt vertauschte Zeitformen sowie Nutzung und Vorliebe.

- **Zeitplanung** – Die Terminprüfung erkennt auch umbenannte Dateilinks auf den Runner. Persona-Umstellungen berücksichtigen die bisherige Zeitzone. Der Startbericht nennt Aufträge beim Vertreterwechsel. Fremde Sitzungen blockieren keine fälligen Nachgedanken mehr.

- **Abendberichte** – Die Archivvorschau zeigt alle Dateien seitenweise. Die Projektübersicht wertet Belege aus Paaranalysen aus. Der Wochenindex holt fehlende eigene Berichte nach. Weiterhin nötige Pflichtfeldaufgaben zählen als erhalten.

- **Obsidian** – Unveränderte ältere Spiegel mit Graphlinks und Spiegel mit Windows-Zeilenenden bleiben aktualisierbar. Der Nachtlauf behält die Reihenfolge der Datenbank bei. YAML-Kommentare lösen keine Wissenslinks. Leere mehrzeilige HTML-Tags liefern kein Zitat.

- **Review-Ordner** – Nach einem Ordnerwechsel erkennt die Review bereits geschriebene Aufgaben und kann unterbrochene Übernahmen abschließen. Beim Verfall im globalen Vault greift auch ein passendes Workspace-Label.

- **Speicher und Hinweise** – Feedback und Abrufjournal schreiben in derselben Reihenfolge. Der tägliche Abbau lässt jüngere Zeitwerte stehen. Zeitformen bleiben bei der Duplikatprüfung unterscheidbar. Verspätete Reservierungen und erneute Versandversuche verlieren oder verdoppeln keinen Hinweis.

- **Cron-Planung** – Ein nicht ausführbarer Paketaufruf blockiert die Review nicht mehr. Die Planung berücksichtigt Verzeichnislinks, saisonale Zeitverschiebungen und den bisherigen Persona-Auftrag bei einem Wechsel der Workspace-Vertretung.

- **Archiv und Anzeigen** – Die Rotation erfasst ausschließlich unveränderte eigene Berichte. Bei belegtem Ziel prüft sie den nächsten Bericht. Der Wochenindex entfernt beim Neuaufbau verwaiste Links. Projektfilter, Erklärungen ohne Kennung und Hinweise auf fehlende Bases korrigiert.

- **Erinnerungsspiegel** – Eigene Graphlinks bleiben bei Textänderungen erhalten. Der Nachtlauf filtert Wiki- und Reminder-Zeilen, ergänzt fehlende Zuordnungen und zählt Spiegelkonflikte. YAML-Kurzlisten und Kennungen wie `false` bleiben lesbar.

- **Review-Ordner** – Der Verfall erreicht auch den getrennten Host-Ordner. Die Suche meldet ungültige Agentennamen und beim Ordnerwechsel bleiben die Belege eigener Anzeigen erhalten.

- **Benutzerkarten und Hinweise** – Manuelle und automatische Pflege teilen sich Belege für Abrufe. Die Abschwächung beachtet den Quellagenten. Parallele Abrufe zeigen den lokalen Hinweis für einen offenen externen Versuch nur einmal. Die Duplikatprüfung unterscheidet „and“ und „or“.

- **Cron-Planung** – Ein eindeutig ungültiger Paketaufruf blockiert keine fremde Review mehr. Der aufgerufene Agent bestimmt die Belegung. Ein neuer Tagesplan weicht bestehenden Wochenterminen aus.

- **Abendprüfung** – Die Einzelprüfung liefert vollständige Seiten mit Folgebefehl. Maskierte Wiki-Links erzeugen keine Wartungsaufgaben. Die Konflikt-Base blendet abgeschlossene Fälle wie das Dashboard aus.

- **Obsidian-Spiegel** – Quotierte YAML-Werte, führende Nullen und die ID 0 bleiben erhalten. Kollisionen und manuell geänderte Spiegel werden beim Aktualisieren geschützt. Bestätigte Graphläufe entfernen veraltete Verweise auf mehrdeutige Ziele. Eine eingerückte Absatzfortsetzung liefert keinen Notiztitel mehr.

- **Review-Verfall und Initialisierung** – Der Dienst prüft im gemeinsamen Vault auch die aktive Host-Identität benannter Agenten ohne Spiegelpfad. Gemischte Workspace-Listen verhindern die Initialisierung bestätigter Vaults nicht mehr.

- **Gemeinsame Erinnerungen** – Die tägliche Konsolidierung erhält zwischenzeitliche Verstärkungen und holt unterbrochene Buchungen nach. Der Abgleich unterscheidet vollständige Mailadressen. Ein abgebrochener Abruf gibt den Hinweis wieder frei. Die Warteschlange räumt bereits angezeigte Hinweise nach einem Dateifehler nachträglich auf.

- **Cron-Einrichtung** – Der Versatz erhält das Sekundenfeld und berücksichtigt bereits vergebene Minuten. Ein nicht ausführbarer Paketaufruf verhindert die tägliche Konsolidierung nicht mehr. Die Startdiagnose nennt ausstehende Auftrags-IDs und erkennt Direktchats mit Thread.

- **Review-Befehle** – Die Tiefenprüfung nutzt die offenen Vorschläge der Abendprüfung. Zurückstellungen weisen paketgebundene Entscheidungen getrennt aus. Ersatz-IDs, Pflichtfeldaufgaben und unvollständige Projektdaten werden eindeutig angezeigt.

- **Notizvorschläge** – Ein Dateiname wie Everything.md blockiert keine Einzelaktion. Ein leeres Kästchen kann seinen Text aus der nächsten Absatzzeile beziehen. Abstände bei Überschriften und Inlinecode bleiben erhalten. Die Spiegelpflege erkennt quotierte Typen und der Graph überspringt mehrdeutige Ziele.

- **Review-Verfall** – Der Dienst erreicht bestätigte Host-Workspaces ohne eigene Kennung auch mit Filter. Die Suche reserviert dieselben Ersatzkennungen wie die Spiegelung. Unveränderte Altanzeigen lassen sich nach dem Verfall erneut aktualisieren.

- **Gemeinsame Erinnerungen** – Gleichzeitige Abrufe lassen sich nach einer unterbrochenen Buchung zuordnen. URLs bleiben bei der Dublettenprüfung unterscheidbar. Ungültige Konfliktantworten werden erneut angefragt. Reminder erscheinen in Terminreihenfolge.

- **Cron-Einrichtung** – Einzeln eingerichtete Agenten behalten den Zeitversatz. Eindeutige Shell-Aufträge belegen ihren Platz. Angepasste, vorübergehend abgeschaltete Aufträge erscheinen als manuell wiederherzustellen.

- **Review und Berichte** – Zurückgestellte Pflegehinweise bleiben bei `quickapply` zurückgestellt. Die Auswirkungsanalyse berücksichtigt eindeutige Spiegelpfade. Die Linkprüfung untersucht auch Dateien mit gleicher ID einzeln.

- **Notizbelege** – Codebeispiele und maskierte Tags zählen als sichtbarer Text. Belege bewahren Abstände zwischen Kommentaren und hinter Listenmarkern. Beim Kürzen bleiben Unicode-Zeichen vollständig.

- **Workspace-Auswahl** – Der Paketverfall beachtet kurze Workspace-IDs und bestätigte Zuordnungen ohne eigenen Spiegelpfad. Die Erkennung meldet fehlende Verzeichnisse und Alias-Konflikte schon in der Vorschau.

- **Abrufe und Erinnerungen** – Gleichzeitige Abrufe verstärken gemeinsame Karten zuverlässig. Der Abbruchtest für die tägliche Abschwächung deckt die vollständige Abfrage ohne Zeilenlimit ab. Import und Zusammenführung unterscheiden Dateipfade. Chat und externer Versand behalten getrennte Zustellstände.

- **Cron-Einrichtung** – Der Chat reicht Probeläufe weiter. Unklare Argumente stoppen die Einrichtung. Alte Vorlagennamen werden bei Wiederherstellung und Zeitplanwechsel erkannt. Ein Auftrag über die Plugin-CLI verhindert Doppelanlagen.

- **Abendprüfung** – Projekte wie `impact-report` bleiben im Prüfumfang. Die Erklärung erkennt Konflikte anhand eindeutiger Quellpfade. Archivkopien verdecken keine fehlenden relativen Linkziele.

- **Notizvorschläge** – Ein Leerzeichen an der Beleggrenze erfordert keine zweite Freigabe. Automatische Links und Zitatabstände bleiben sichtbar. Linkvorschläge verwenden den tatsächlichen Spiegelpfad. Die Workspace-Ergänzung erkennt Agenten-IDs in Anführungszeichen.

- **Review-Ordner** – Frühere Ausgaben bleiben bei abweichenden Pfadtrennern ausgeschlossen. Workspace-Filter erkennen kanonische IDs. Die Vorschau meldet bestehende ID-Konflikte und mehrdeutige Agenten.

- **Speicher und Wartung** – Die Abrufpflege trennt Tabellen und Kartenbindungen. Sie überspringt fremde Einträge. Vergleiche behalten `!=`, die Graphpflege liest alle Blöcke und die Reflexion aktualisiert spätes Feedback. Versandvorschau und Wiederaufnahme stimmen überein. Technische Modellfehler zählen separat.

- **Cron-Einrichtung** – Fehlende Optionswerte und Konten ohne Agenten fallen vor der Host-Prüfung auf. Vertauschte Runner-Optionen führen zu keinem zweiten Auftrag.

- **Reflexion** – Ohne Abrufmessung werden die Workspace-Metriken weiterhin aktualisiert. Die Sitzung erhält keine Bewertung.
- **Abendprüfung** – Die Paaranalyse unterscheidet lange IDs mit gleichem Dateinamen. Die Einzelerklärung und die Auswirkungsanalyse prüfen ganze IDs. Graph-Links funktionieren auch direkt im Vault-Stamm.
- **Notizprüfung** – Die Dokumentation unterscheidet die Lesegrenze von 80 Dateien und das Quellenlimit `maxItems`. Text nach drei Bindestrichen und Abstände vor zitierten Aufgaben bleiben im Beleg erhalten.
- **Vaults** – Verfall und Initialisierung berücksichtigen Workspace-Filter und den bestätigten Zielpfad. Die Workspace-Suche meldet ID-Kollisionen vor dem Schreiben.
- **Speicher und Abruf** – Verdichtung und Duplikatprüfung erhalten Fachzeichen und Termine. Ein Abbruch stoppt weitere Vergleiche. Externe Erinnerungen setzen vor dem ersten Versandversuch wieder an. Reflexion und Wartung berücksichtigen die ausgewählten Karten, bestätigte Einzeländerungen und fehlgeschlagene Fortschrittseinträge.
- **Cron-Einrichtung** – Angepasste native Konsolidierungsaufträge verhindern Doppelanlagen. Der Status meldet fehlende Zustellziele auch nach erneuter Einrichtung.
- **Berichte und Befehle** – Morgenpakete und ausführliche Erklärungen übernehmen die Befehlszeit. Analysepaare zeigen beide Quell-IDs. Projektthemen behalten Schreibweise und Umlaute. Die Abendmeldung unterscheidet Berichte von übernommenen Erinnerungen.
- **Notizen und Aufgaben** – Überschriften liefern keinen Beleg für Importe. Aufgaben behalten Abstände in Zitaten und bleiben nach verschachtelten Codebeispielen sichtbar. Leere Zitatzeilen überspringen unveränderte Listen. Einzelaufgaben mit dem Tag `#plur1bus/task` verhindern die erste Übersicht nicht mehr.
- **Review-Fristen** – Der Dienst prüft bestätigte Workspaces auch nach einem Ordnerwechsel und berücksichtigt eindeutige Belege bei fehlender Agentenangabe. Die Suche erkennt aktuelle Host-Einträge und geerbte Standardordner.
- **Speicher und Erinnerungen** – Die Konfliktprüfung berücksichtigt beide vollständigen Texte und einen Abbruch. Geänderte Texte verlieren veraltete Kurzfassungen. Versand und Abrufverstärkung setzen nach einem Schreibfehler ohne doppelte Ausführung fort. Die Auswahl fälliger Erinnerungen beachtet Status und Telegram-Zuständigkeit vor dem Limit. Für den Verfall zählt ein leerer Status wie bei der Einzelprüfung.
- **Cron-Einrichtung** – Auch native Pflichtjobs behalten beim Pfadwechsel ihre Limits. Fehlende Joblisten und fehlgeschlagene Abrufe lassen die Prüfung auch bei reinen Review-Installationen offen.
- **Recall** – Bei mehreren Embedding-Modellen bleibt die Zuordnung der Treffer nach dem Reranking erhalten. Die Protokollierung löst keinen irrtümlichen Wechsel auf die Ersatzsortierung mehr aus.
- **Review und Archiv** – Einzelkarten zeigen frühere Merge-Konflikte. Schreibfehler lassen die Befundzahlen der Abendprüfung unverändert. Die Wartung erkennt gekürzte Aufgabennamen und die Projektübersicht zählt alle zugehörigen Einträge. Berichte und Rotation nutzen die Befehlszeit. Bei eingehaltenem Größenlimit bleiben die Dateien liegen.
- **Markdown** – Belege behalten die Abstände im Listenpräfix. Kommentare vor Linkdefinitionen lassen Aufgaben sichtbar. Folgen von Leerzeilen und Kommentaren werden ohne wiederholtes Prüfen aller Listenebenen oder des Zeilenendes verarbeitet.
- **Workspace-Erkennung** – Vor dem Speichern werden Verzeichnisse, Agentenzuordnungen und Aliasnamen geprüft. Die Initialisierung findet auch den separat bestätigten Vault.
- **Speicher** – Die Verstärkung findet die protokollierten Abrufe und wahrt den Zeitbezug. Konfliktentscheidungen verwenden vollständige Belege. Erinnerungen holen fehlende Warteschlangeneinträge nach.
- **Cron und Critical** – Auch reine Review-Installationen reparieren veraltete Aufrufe und behalten ihre Limits. Critical meldet Fehler beim Öffnen der Tabelle und bei Entscheidungen per Zitatantwort.
- **Review und Berichte** – Auch nach Teilübernahmen bleiben offene Merge-Konflikte sichtbar. Die Archivrotation überspringt belegte Ziele. Paket- und Strukturkonflikte haben getrennte Tagesberichte. Der Wochenbericht kennzeichnet Bestandszahlen und aktualisiert den Index nur bei Erfolg.
- **Markdown** – Ausgeblendeter Inline-Code erhält den Absatz über reine Kommentarzeilen hinweg. Linklabels zählen Unicode-Codepunkte. Verschachtelte Listen, Absatzzeilen und zitierte Attribute werden ohne wiederholte Suche im restlichen Text gelesen.
- **Vault-Auswahl** – Mehrere Workspaces eines Agenten lassen sich wieder gemeinsam laden. Engine und Bridge berücksichtigen Home-Pfade und leere Felder einheitlich. Discovery prüft Aliasnamen und Konfiguration vor dem Schreiben. Das Konfigurationsaudit erfasst weiterhin den Zugriff auf den Plugin-Eintrag.
- **Speicher und Hintergrundjobs** – KNOWLEDGE schützt parallele Änderungen, Verstärkung und Abschwächung vermeiden Doppelzählungen und REM verwendet die abgeschlossene Kalenderwoche. Erinnerungen beachten Probelauf und Zustellbeleg. Kurations- und Konfliktprotokolle enthalten keine neuen Erinnerungstexte.
- **Zustellung und Befehle** – Die Einrichtung repariert veraltete Review-Aufrufe. Discord meldet gescheiterte Zustellungen im Log. `/modus` zeigt dann den gespeicherten Stand als Text. Critical und Stufenwechsel melden Fehler ohne interne Details.
- Die Tests für den Episodenaufbau prüfen beide Fehlermeldungen. Die Archivierungsprüfung zählt nachträglich bestätigte Schreibvorgänge als erfolgreich.
- Die Prüfung der ONNX-Abhängigkeiten findet den Lockfile-Eintrag auch bei verlinktem `node_modules`.
- Der Test für verlinkte Speicherpfade nennt jetzt den Grund für die Ausnahme unter Windows.
- **Speicher und Vault** – Die GC sperrt Karten bis zum Abschluss der Archivierung. Konfliktübernahmen leeren den Recall-Cache und können fehlende Audit-Einträge nachholen. Episoden, Traumeinträge und Wochenberichte schützen Nutzerdaten und melden Schreibfehler. `/plur1bus embeddings` zeigt keinen Hostpfad mehr.
- **Review und Workspaces** – Die Vault-Auswahl beachtet Agent, Pfad und Workspace. Der Verfall respektiert die Auswahlfilter. Die Workspace-Erkennung sperrt die Konfiguration beim Schreiben und schützt Backups. Wartungsblockaden erscheinen auch ohne eigenen Grund.

- **Morgenkarten** – Nach einer Teilübernahme oder einem späten Speicherfehler nennt die Antwort den gespeicherten Fortschritt und den passenden Fortsetzungsbefehl, ohne veraltete Tickets offen zu lassen oder fremde Freigaben mit einzuschließen. Fehler beim Vorbereiten der Folgekarte (einschließlich Quellenprüfung) lassen eine bereits gespeicherte Bestätigung bestehen. Nach einem Vault-Wechsel meldet eine veraltete Karte regulär `stale` statt `REVIEW_BUNDLE_NOT_FOUND` und blockiert die Discord-Abholung nicht mehr. `quickapply` und Einzelkarten nennen offene und neu erkannte Merge-Konflikte samt Ablehnungsbefehl; das Verwerfen auf Einzelkarten benennt die konkrete Auswahl, bestätigt das Verwerfen von Pflegehinweisen (`hygieneItems`) und hängt bei einem Merge-Konflikt kein widersprüchliches „Auswahl verworfen.“ an. Deutsche Karten, `explain`-Ausgaben und kombinierte `adversarialDeep`-Gründe im Abend-Review (einschließlich Einzelgründen mit Semikolon) sind lokalisiert; englische Markdown-Berichte verwenden durchgängig englische Einleitungen und Wartungshinweise.
- **Zustellung** – Ungewisse Discord-Karten behalten ihre Referenz. Eine verspätete Telegram-Bestätigung löst keine zusätzliche Zusammenfassung aus. Telegram-Inline-Knöpfe werden bei deaktivierter Direktnachrichten-Option oder fehlender Kontobindung einheitlich für Review-, Erinnerungs-, Stufenwechsel- und Critical-Push-Karten unterdrückt; Critical-Push-, Erinnerungs-, Sprachmodus- und Afterthought-Zustellungen (`afterthought-host.js`) werten `receipt === false`, `receipt.ok === false` und `outcome === "not_sent"` als Nichtversand statt Erfolg oder unklare Zustellung. `scripts/run-feature-cron.mjs` vergleicht bei der Startprüfung reale Pfade über `realpathSync`, sodass native Feature-Crons auch bei Symlink-Installationen anlaufen. Critical-Push-Knöpfe fallen bei Gruppen-, Themen- und `@username`-Zielen auf Text zurück, und Zitat-Antworten auf Critical-Push-Nachrichten prüfen Gruppen- und Kanal-Kontexte (auch bei Nicht-Telegram-Kanälen unter `groupScope: "main"`) sowie strikte positive Telegram-Chat-IDs fail-closed statt privat vorauszusetzen. `/plur1bus level`-Knöpfe (`ctx.isGroup !== false`, positive Telegram-Chat-IDs und In-Band-`:direct-topic:`/`:topic:` aus `commandCtx.to`), `handleCriticalButton` (strikte positive Telegram-Chat-IDs), `registerReminderQuestions` sowie Befehls-, Dispatch- und Hook-Routen unterstützen Telegram-DM-Themen unter allen `dmScope`-Werten (`main`, `per-peer`, `per-channel-peer`, `per-account-channel-peer`, einschließlich 5- und 6-teiliger `:direct-topic:`/`:topic:`-Session-Keys und -Ziele), vierteilige Telegram-Themenziele (`:topic:`/`:direct-topic:`, auch in `chat-route.js`, `recall-context.js`, `register-commands.js`, `register-reminder-delivery.js` und `feature-cron-plugin-runtime.js`), ein Telegram-Bot-Konto namens `thread`, normalisierte Kontonamen sowie zweiteilige negative Telegram-Gruppen- und Kanalziele (`telegram:-100…`) ohne Gruppen als Direktchat einzustufen; `parseSessionFacts` und `splitTelegramTopicPeer` weisen abgeschnittene leere `:thread:`-Suffixe sowie leere Doppelpunkt-Segmente ab; `normalizeDelivery` bewahrt valide positive Telegram-`threadId`-Werte, `setup-feature-crons` reicht `--thread-id` weiter, und `reviewCronSessionKey` weist Telegram-`@handles` sowie gesetzte `delivery.threadId` als Direktchat ab. Der Gruppen-Reasoning-Filter und `lib/group-speaker-context.js` (`knownGroupMessage`) nutzen `chatContextFromSessionKey()` statt Substring-Suche (Direktchats über Bot-Konten namens `group` oder `channel` gelten nicht als Gruppenchat) und redigieren Fehler über `describeError()`. Beide Review-Runner halten technische Fehler aus der Cron-Ausgabe heraus; Log-Meldungen im Job-, Befehls-, Routing-, Memory-Ops- (einschließlich `proposal-store.js`), Setup- (`control-ui-compaction.js`, `harness-coexistence.js`, `skill-default.js`, `skill-workshop-host-actions.js`, `openclaw-config.js`, `plugin-config.js`, `provider-probe.js`, `setup-feature-crons.js`), Plugin-, Adapter- (`register-local-inference.js`, `register-gateway.js`), `db-adapter`- und Helferpfad enthalten keine rohen Fehlermeldungen oder absoluten Pfade.
- **Berechtigungen und Crons** – Hintergrund-Turns prüfen auch bei mehreren Telegram-Bots das bestätigte Konto. Widersprüchliche oder fremde Geschwister-Jobs (einschließlich laufender deaktivierter Jobs und Shell-Aufrufe) sperren die private Cron-Ausführung fail-closed. Native Cron-Prüfungen und -Migrationen akzeptieren OpenClaws Standardfelder (`outputMaxBytes`, Standard-`toolsAllow`) sowie `undefined`-Schlüssel nach Typwechseln im Speicher und reparieren veraltete Runner-Pfade ohne doppelte Jobs anzulegen. Thread- und Topic-Routen sowie Merge-Chat-Prüfungen arbeiten einheitlich. `/plur1bus skills host` unterliegt `isSensitiveChatRead`, `/plur1bus skills confirm` unterliegt `isDestructiveAction`, und `/plur1bus_critical` sowie `/plur1bus critical` prüfen Unterbefehl und `checkAuth` vor Locale-I/O und LanceDB-Scans. Direkte `openclaw.json`-Schreiber in `/enable`, `/disable`, `/plur1bus temperament` und `/plur1bus setup` schreiben atomar mit Dateirechten `0o600` und redigieren Konfigurationspfade sowie rohe Fehlertexte in Chat-Antworten.
- **Speicherpfad und Konsolidierung** – Duplikat-Löschvorschläge erhalten Sidecar-Vertraulichkeit (auch geerbt über `mergedFrom` und gegenüber unklassifizierten Altbeständen) sowie unterdrückte kritische Typen; Konsolidierungs- und Store-Time-Merges (`memory_store`, `storeMemoryFromToolParams`) bewahren kritische Kartentypen und `confirmed` (auch bei Int64-Spalten), sperren Paare verschiedener kritischer Typen als `mark_redundant` und zeigen Kartentypen in der Vorschau. `shareCard` und `storeSharedMemory` schützen sämtliche `CRITICAL_TYPES` über die Freigabesperre. `MemoryDB`, `safe-update` (einschließlich atomarer `checkAccess`-Prüfung unter Schreibsperre für `/plur1bus curation apply-conflict`/`confirm`), `shareCard`, `garbage-collector` (inklusive projizierter `memoryStrength`, BigInt-sicherer `createdAt`-Sortierung und rekursiver `getDbSize`-Messung über `memories.lance/`), `db-adapter.queryByTimeRange`, `shared-memory` (`detectConflicts`/`resolveConflict`), `memory-graph` (`buildEdgesForSession`/`getRecentForGraph` mit projiziertem `sessionKey` und strenger Zeitstempel-Prüfung ohne Null-/Leerstring-Fehldeutung), `reminder-dispatch` (BigInt-sichere `remindAt`-Serialisierung in `log-redact.js` und `internal-job-bodies.js`), `rem-dream` (BigInt-sichere `createdAt`-Normalisierung) und `memory-dynamics` (`isCoreMemory`) verarbeiten Int64-`BigInt`-Werte (`confirmed`, `expiresAt`, `neverForget`, `createdAt`, `remindAt`) verlustfrei; `shareCard` meldet eine Quellenänderung im zweiten Drift-Check als `conflict` statt `storage`. `KNOWLEDGE`-Promotionen prüfen den Dateistand vor der Vormerkung und schließen unterbrochene Commits auch über andere Agenten desselben Workspaces und bei aktivierter Freigabe ab. Veraltete Merge-Vorbereitungen und alle Pre-Insert-Fehler in `MemoryDB.store` (einschließlich Sidecar-Eskalation, `migration_switching`, `saveReminder` und `executeCompactionMergeAction` samt isolierter Ersatzprüfung und `restrict`-Fehlerbehandlung) werden sauber verworfen; `memory_forget`, `knowledge_update`, Merge-Konfliktprüfungen (`merge-review.js`), der Capture-Pfad (`capture-turn.js` samt per-Op-Lease für `lightDream`, `lib/dreaming/light-dream.js` und `lib/dreaming/dream-narrative.js` mit strenger Write-Label- und `preInsert !== true`-Prüfung, `lib/memory-graph.js`, `MemoryDB.getRecentForGraph`, `findCaptureRowsBySourceMessageId` mit Settlement-Sperre für `createIndex`), `MemoryDB._maybeReindex`/`purgeExpiredThrottled`/`_embedding_identity` (mit `shutdown()`-Drain), `lib/db-adapter.js` (einschließlich `snapshot()`, `withTable`-Cache-Pinning über aktive Methoden, Native-Ops und Timeout-Settlements, `cached.table`-Entpackung samt `acquire`/`release` in `resolveStatsTable`/`fragmentCount`, Freigabe gecachter `db`-Verbindungen, `withMemoryWriteLock`/Write-Label-gebundenem `onReviewChange` in `markConfirmed`/`resolveCriticalReview`/`updateCardType` und vollständigem `shutdown()`-Drain samt `tableCache.awaitPendingEvictions()` ohne `timedWrite`-Rennen), `lib/shared-memory.js`, `lib/telegram-commands/memory-edit.js` (einschließlich `correctCard` bei `getCard`-, `db-adapter.updateCard.update:`- und `MemoryDB.update.*`-Timeouts), `lib/telegram-commands/memory-query.js`, `adapter/openclaw/register-commands.js` (`/mf`), `engine/memory-ops/link.js`, `engine/memory-ops/import-lock.js`, `engine/memory-ops/rebind-ledger.js`, `engine/store/media-db.js` (`putRow`), Review- und Verfallssperren (`create-engine.js`, `obsidian-control-room.js` mit verkettetem Settlement-Drain und synchroner Freigabe von `<bundleId>.lock` vor Promise-Abschluss, `obsidian-review-authority.js`), `wikiAdd`/`wikiDelete`/`wiki_command` (NULL-sichere `epistemicStatus`-Prüfung und `escapeBackslashes: false` in LanceDB-SQL), `reminders list`/`cancel` (mit Schreibsperre, bedingtem Update, Write-Label-Prüfung `MemoryDB.reminder.cancel` und Audit-Prüfung), `disable-overlay`/`supersede-overlay` sowie `/plur1bus memory promote|demote|prune|tombstone`, `/plur1bus behavior`, `/plur1bus curation`, `curation-resolve.js` und `drop-injected-conflicts.js` (Revisionen per `latestById` verdichtet, Verhaltenskarten über `appendBehaviorCards` geschrieben und wiederaufnehmbares `mutationAudit`), `retractSharedRow`, `memory.import`, `unimport`, `rebind` und `unbind` (einschließlich Lesepfaden und ohne Pre-Write-`MemoryDB.update.query:`-Timeouts als Commit zu werten), FTS-Indexbau (`ensureAgentFtsIndex`, `ensureSharedPoolFtsIndexes`), Reminder-Dispatch/-Delivery, tägliche Konsolidierung, Kompaktierung, Garbage-Collection, Dynamics-Wartung, `emotion-refine` (ohne Vertraulichkeitsfelder bei Timeouts oder fremden Fehlern zu streichen), retroaktive Interferenz, `semantic-discovery.js` (`refreshAgentLens`, `runSemanticDiscoveryBatches`) und `semantic-link-discoverer.js` (`discoverSemanticLinks`, `loadLanceDbVectorSidecar`, `buildAnnLinksForRecord`, `runSemanticLinkIndexBatch`), `critical-classifier.js` und `auto-accept-stale-criticals.js` (mit strenger Write-Label-Prüfung ohne `.query`/`.schema`-Fehlzählung) und `applyCorrection` (einschließlich `applyConflictViaSafeUpdate`) warten Timeout-Settlements innerhalb von Pool-Lease und Sperre ab; `applyDailyDecayToAll`, `applyDailyDecayBatch` und `gc-job` brechen bei einem Konsolidierungs-Abbruchsignal ab, und `reminder-dispatch` verbraucht bei `migration_switching` kein Rate-Limit. `fts-index-maintenance.js`, `daily-consolidation.js`, `consolidation-report.js` und `rem-dream.js` (inklusive gepolsterter ISO-Kalenderwochen `YYYY-W01`..`W53` nach ISO-Wochenjahr, geloggter Vault-Schreibfehler in `internal-job-bodies.js`, gehashtem `runKeyHash` in Cron-Antworten, `shortHash(runKey)` in Logs und `escapeBackslashes: false` in SQL-Prädikaten), `dream-diary.js`, `light-dream.js` (`writeLightDreamToVault` prüft Scope-, Diary- und Vertraulichkeitsgrenzen, sperrt Symlinks und schreibt atomar unter eindeutigem `dreamId`-Dateinamen), `critical-classifier.js`, `auto-accept-stale-criticals.js`, `gc-job.js` (fail-closed bei korrupter `gc-report.json` und atomares Schreiben), `memory-dynamics-maintenance.js`, `sensitivity-queue.js`, `capture-turn.js`, `post-turn-work.js`, `skill-miner.js` (samt `describeText(skillName)`, `skillName`/`skillTitle`-Redaktion in `lib/safe-logging.js`, `escapeBackslashes: false` in SQL-Prädikaten sowie Sperre, striktem fail-closed JSONL-Leser und atomarem Schreiben inklusive `recordPresentation` in `proposal-writer.js` und fehlersicherer Erinnerung in `assemble-prompt-context.js`), `proactive-check.js` (fail-closed bei korrupten Cooldown-/Nudge-Zustandsdateien und atomares Schreiben), `benefit-backfill.js` (fester Fehlercode `llm_failed` und Allowlist in Cron-Antworten), `reflection-job.js`, `run-state-migration.js`, `semantic-discovery.js`, `create-engine.js`, `db-adapter.js` und `internal-job-bodies.js` (für alle Cron-Antworten einschließlich `embedding-drain` ohne `queuePath`) redigieren Inhalte, Fehlermeldungen, Identitäten und Dateipfade in Logs und Job-Ergebnissen. `memoryMaintenanceGate` schützt neben `memoryDbAdapter` und `createPartitionScopedDb.table` auch Post-Optimize- und Shared-Pool-FTS-Indizes, `ensureSharedMemoryColumns`, `reminder-store`/`reminder-dispatch` und mutierende `MemoryDB.init`-Schritte. `DbAdapter`-Mutationen prüfen Eindeutigkeit und Vertraulichkeit; Korrektur-Wiederaufnahmen akzeptieren Altzeilen ohne `epistemicStatus`; verspätet abgelehnte Timeout-Settlements vergiften keine parallelen Schreibaufrufe. Neo-Laufzustände aktualisieren atomar unter Sperre; Backslashes in `MemoryDB.findSimilar` suchen wörtlich; nicht ablehnbare Karten wahren ihr Ticket bei „Nein“.
- **Review-Lebenszyklus** – Verwendete `reviewRoot`-Pfade liegen in einem zeigerfreien Index, sodass ein defekter Zeiger oder beschädigte Nachbarpakete explizite Übernahmen nicht mehr blockieren. `plur1bus-command.js` reicht das aufgelöste `workspaceDir` und `userId` aus `memoryCtx` an Vault-Bestätigung, Obsidian-Befehle, Neo-Store sowie den Neo-ACL-Requester (Obsidian- und allgemeine `/plur1bus`-Befehle) weiter; `workspaceMatchesContext` und `contextOwnerTokens` erkennen kanonische `workspace:v1:<id>`-Principals und Symlink-Pfade, `normalizePathForMatch` nutzt `expandPath` im Fehlerfall, und `handleObsidianBridgeCommand` reicht das aufgelöste `workspaceDir` an alle Unterbefehle einschließlich `cron print-workspace-reviews`/`install-workspace-reviews` weiter und redigiert im äußeren `catch` Sperrpfade (`lock held:`/`registry lock busy:`), rohe Speicherfehler (`Memory store failed: …`) und Dateisystemfehler (`syscall`/`path`) ohne Fachfehler zu verdecken; auch `engine/admin/obsidian.js` (`guardVaultFs`) und `lib/obsidian-bridge.js` (`syncWorkspace`, exakter `agentId`-Filter in `discoverObsidianWorkspaces`/`selectSemanticDiscoveryWorkspaces`, Null-Absicherung für leere Pfade in `normalizeAbsPath`-Aufrufern sowie Pfad- und Fehlerredaktion in `assertFreshBackupDir` und `writeDiscoveredObsidianWorkspaces` über `describeError`) loggen und melden Dateisystem- und Metrikfehler ohne rohe Pfade. `resolveCommandVaultPath` und der Verfallsdienst expandieren `~/` in `vaultPath`; ein fehlgeschlagenes `review_expire` blockiert den globalen Verfall nicht vorzeitig. Aufgabenbelege, Review-Anzeigedateien (`displayHash`), `fileHashIfConfigured`, `validatePayloadApproval`, `writeManagedBlockFile`/`withTaskFile`/`generateTaskSuggestions` (samt strukturierter `symlink_blocked`-/`target_not_file`-Konflikte bei Verzeichnissen oder blockierten Aufgaben-Zielen), `collectProposalInputs`/`readMarkdownFiles`/`readMarkdownFilesAsync` (bei regulärer Datei als `vaultPath`), `canonicalVaultTarget` (samt aufgestiegener Elternsegmente), `resolveCanonicalReviewRoot`, `maybeCreateReviewLayout`, Review-Root-Walks und `weekly/index.md` lehnen Symlinks und Nicht-Verzeichnisse fail-closed ohne `EISDIR`/`ENOTDIR` oder Pfadlecks ab; fehlende Legacy-Paket-IDs auf Symlink-Vaults melden regulär `REVIEW_BUNDLE_NOT_FOUND` ohne Pfadlecks. Ein `prepared_merge_stale`-Rückfall nach `receipt === "merge"` holt Sicherheits- und Quellenprüfung nach und zählt den frischen Schreibvorgang nicht als Wiederaufnahme. Automatische Übernahmen und `applySafetyBlock` prüfen `maintenanceReview.status === "block"` sowie `knowledge_write`/`vault_write` vor der Genehmigung, sichern jeden gespeicherten Eintrag und behalten `auto_apply_failed` auch bei anhaltendem Neuladefehler. Globale `vaultPath`-Besitzer verfallen auch neben konfigurierten `workspaces`. Leere Pakete schließen bei `quickapply` ab.
- **Obsidian-Schreiber und Parser** – Symlink-`vaultPath`-Pfade funktionieren durchgängig bei gleichzeitiger Sperre für Symlinks im Vault (inklusive `writeManagedBlockFile`, `writeGraphLinks`, `memory-note-writer.js` samt `backfillMemoryNoteScope`, `applyKnowledgeHubGraphLinks`, `saveSemanticLensIndex`/`saveSemanticLensIndexAsync`, `confirmSemanticDiscovery`, `/plur1bus obsidian rotate` samt `stale/`-Zielordner und redigierter Fehlerrückgabe über `describeError`, Verzeichnislesern `readRecords`/`readMemoryNotes`/`readMemoryMirrorRecords`/`findArchiveCandidates` sowie `.plur1bus/`-Index-, Manifest- und Checkpoint-Schreibern); `rotate` weist nicht-numerische oder negative `--max-age-days`/`--max-size-mb`-Werte ab. `writeGeneratedNote`, `writeVerifiedGeneratedText`, `writeRecordNote`, `replaceManagedBlock` und `taskProof.verifyExisting` fallen bei Verzeichnissen oder Lesefehlern (`EISDIR`/`EACCES`/`ENOTDIR`) sowie bei korrupten Managed-Block-Markern fail-closed auf Konflikte zurück und maskieren eingebettete `<!-- plur1bus:managed:`-Sequenzen auch in gekürzten oder ungeschlossenen Graph-Link-Titeln. `normalizeRecord`, `buildRecordIndex` (ersetzt ältere Live-Revisionen derselben ID vollständig), `plur1bus-command.js` (`loadRecords` verdichtet Neo-Kandidaten und Verhaltenskarten über `latestById`, sodass `/plur1bus obsidian records rebuild` nicht an `duplicate_record_path` scheitert), `collectStructuralConflicts`, `findArchiveCandidates`, `rotateOldArchives`, `buildProjectHub`, `runMaintenanceDeep`, `runMaintenanceLight`, `collectProposalInputs`, `prepareReviewBundle`, `expireStaleBundles`, `generateDashboards`, `generateConflictReport`, `buildWeeklySynthesis`, `defaultLivingDashboardRecords` und `runEveningDeepReview` normalisieren `options.now` einheitlich für `Date`, Millisekunden-Zahlen und ISO-Strings; `runEveningDeepReview` und `generateProjectHub` nutzen externe Herkunftsbelege über `writeGeneratedNote`. Multi-Workspace-Helfer (`memory-note-writer.js`, `semantic-link-discoverer.js`, `knowledge-hub-graph.js`) priorisieren explizite `options`-Scope-Werte konsistent vor Top-Level-`rawConfig`-Vorgaben; Spiegelnotizen und `memory/KNOWLEDGE.md` mit CRLF oder unquotierten führenden Nullen (`agent_id: 007`) werden sauber gelesen und aktualisiert. Managed-Block-Berichte bleiben vom Notizimport ausgeschlossen, und quittierte `evening-deep-review`-Berichte verdrängen bei `reviewRoot: "."` keine älteren Nutzernotizen. Eigenständige Analyse- und Wartungsbefehle (`memory explain --deep`, `impact`, `provenance`, `duplicates`, `semantic-conflicts`, `conflicts build`, `maintenance deep`, `findUnresolvedGeneratedLinks`, `links suggest`) schließen generierte Deep-Analysis- und Befund-Records aus. Der Markdown-Sichtbarkeits-Scanner (`lib/obsidian/visible-markdown.js`) arbeitet zweiphasig nach `docs/obsidian-visible-markdown.md` (CommonMark 0.31.2 samt `<!-->`/`<!--->`-Kurzkommentaren und §4.7-Link-Referenzdefinitionen am Rohtext vor der Inlinephase, GFM-Aufgabenlisten, Obsidian-`%%`-Kommentaren als Trenngrenze nach SF-7 und der Zeilengrenze nach SF-8). Beginnt eine Absatzzeile nach Präfixen und Einrückung mit `%%`, endet dort die Suche nach Schließern für Inline-Code, HTML-Kommentare und Link-Referenzdefinitionen. Dadurch kann Text sichtbar werden. Ein offener Obsidian-Kommentar verbirgt den Rest des Dokuments. Die Ausgabe langer Absätze benötigt keine Einzelverschiebungen mehr. `sourceTasks` nutzt `listMarkerCount` aus `visibleSourceEntries`, erkennt GFM-Checkboxen nach leeren Listenmarkern (`-\n  [ ]`) und entfernten Link-Referenzdefinitionen (`- [ref]: url\n  [ ]`, auch mit anschließender `%%`-Zeile) bei unverändertem Rohtext, in Blockquotes/Callouts (`> - [ ]`, `> TODO:`) und in verschachtelten Einzeiler-Listen (`- - [ ]`) und schließt bloße sowie nicht-unterbrechende Absatz-Checkboxen (`- [ref]: url\n  2. [ ]`) aus. Aufgaben-Marker mit abweichenden Leerzeichen werden blockiert. `.base`-Dateien und `memory explain --deep` schützen manuelle Ergänzungen; `weekly.enabled` und `soulPatch.enabled` greifen; Konfliktberichte lesen geschützte Pakete, strukturierte Konflikte nennen ihren Grund, Dashboard-Base-Links verweisen auf vorhandene `.base`-Dateien, und die Schema-Beschreibungen für `morningReview`/`eveningReview` benennen Obsidian-Notizen und offene Vorschläge.

Die folgenden Fehlerbehebungen gelten auch ohne Morgen-Knöpfe.

- **Review-Befehle** – Blockaden zählen einmal. Die Checkliste zeigt passende Einzelbefehle. Erneuerte Aufgaben und bereits erkannte Duplikate erscheinen in der Bilanz.
- **Abendprüfung** – Offene Entscheidungen bleiben auch bei abgeschalteter Inhaltsprüfung sichtbar. Bei Schreibkonflikten enthält die Fehlermeldung Warnungen und offene Pakete. Eine durch die Tiefenprüfung blockierte Freigabe unterdrückt die Übernahmeempfehlung in Bericht und Chat.
- **Obsidian** – Der Dienst beachtet die Dashboard-Schalter. Aktuelle Neo-Daten haben Vorrang. Analysepaare und Aufgaben für Dateien ohne ID erhalten eigene Dateinamen. Die Linkprüfung überspringt Code und Kommentare. Konfliktberichte, Linkvorschläge und Wochenberichte schützen manuelle Änderungen per Herkunftsbeleg. Logs enthalten weder absolute Workspace-Pfade noch Dateipfade anonymer Datensätze.
- **Vorschläge** – Private Kartenentwürfe und frühere Review-Ausgaben bleiben ausgeschlossen. Persönliche README-Dateien und Unterlisten werden berücksichtigt. Codebeispiele erzeugen keine Aufgaben. Korrigierte Zusammenfassungen brauchen eine neue Freigabe.
- **Aufgaben** – Altvorschläge lassen sich portionsweise und per ID erneut prüfen. Beschädigte Block-IDs führen zum Konflikt. Wartung und Aufgabenlisten behalten die Agenten-ID. Automatische Entscheidungen und Übernahmen erscheinen im Änderungsprotokoll.
- **Duplikate** – KNOWLEDGE berücksichtigt frühere Workspace-Schlüssel. Die Gruppenerfassung bündelt die Suche nach Beiträgen ohne Nachrichten-ID und liest Treffer seitenweise.
- **Review-Verfall** – Der Dienst berücksichtigt getrennte Arbeits- und Spiegelordner, bewahrt ungeklärte Vault- und Merge-Belege und überschreibt keine beschädigten Neo-Laufzustände. Beschädigte Pakete werden übersprungen; Dashboards laufen weiter.
- **Review-Pakete** – Erstellung und automatische Übernahme melden Lesefehler. Die Erstellung verwendet den Agenten der Schreibfreigabe. Ungültige Termine gelten nur im aktuellen Paket. Bereits festgestellte Blockaden bleiben bei einem späteren Abbruch erhalten.
- **Berechtigungen** – Die Besitzerprüfung für Direktchats und Gruppenzitate berücksichtigt das bestätigte Bot-Konto. Vertrauliche oder nicht eingestufte Gruppenquellen bleiben aus privaten Merge-Vorschauen ausgeschlossen. Critical-Push und Reminder erkennen normalisierte Bot-Namen; Versandwarnungen enthalten keinen technischen Fehlertext.
- **Feature-Crons** – Die Einrichtung blockiert den Gateway nicht mehr, erhält angepasste Jobs und gibt keinen unveränderten `stderr`-Text aus. Der Zielabgleich berücksichtigt manuelle Läufe und Shell-Aufrufe. Neu erzeugte stille Review-Jobs folgen einem Wechsel zu `announce`.
- **Speicher und Capture** – Parallele Aufrufe erkennen Duplikate zuverlässiger. Korrekturen, Löschungen und der Rückzug geteilter Kopien prüfen eindeutige IDs und aktuelle Versionen. Änderungen im Vault bleiben beim Rückschreiben erhalten. `curation resolve` und `drop-injected` melden fehlende Audits und holen sie bei Wiederholung nach.
- **Zusammenführungen** – Vertraulichkeit, Kartentyp, Maßeinheiten und Verneinungen bleiben geschützt. Unterbrochene Archivierungen und fehlende Audit-Einträge lassen sich nachholen.
- **KNOWLEDGE** – Gleichzeitige Jobs bewahren Promotionsvermerke. Ein unterbrochener Abschluss prüft den Dateistand vor der Bereinigung der Warteschlange.
- **Nachtlauf und Critical-Push** – `knowledge_update` meldet Lesefehler als `sources_unavailable`. Promotion und Critical-Push überschreiben keine beschädigten Zustandsdateien.
- **Speicher** – Ein verspätet erfolgreiches Einfügen beim Update erzeugt keine zweite Zeile mit dem alten Inhalt.
- **Obsidian** – Projekt-Hubs behalten ihren YAML-Kopf. Unbelegte Hubs und Graph-Blöcke ohne gültige Prüfsumme melden einen Konflikt.
- **Tests** – Abbruch, Freeze-Fristen und das Warten auf die Importsperre nutzen kontrollierte Testuhren. Der Inferenztest prüft Capture und Recall mit Antworten im selben Prozess.
- **Tests** – Die npm-Testläufe verwenden pro Testprozess ein temporäres Home-Verzeichnis für Modellcache und OpenClaw-Zustand. Der REM-Zugriffstest läuft ohne Modellstart und Scheduler-Zeitlimit.
- **Review-Knöpfe** – Bei Lesefehlern und parallelen Klicks bleiben die Telegram-Knöpfe bedienbar. Eine belegte KNOWLEDGE-Sperre verbraucht keine Freigabe. Discord prüft die Zustellung aller Karten und unterdrückt sie bei Progress-Streaming.
- **Modellvorschläge** – Eine beschädigte Warteschlange blockiert keine Vorschläge anderer Agenten mehr.
- **Vault** – `commands.md` und Datensätze werden nur mit Herkunftsbeleg aktualisiert. Eigene Ergänzungen und YAML bleiben erhalten.
- **Abendbericht** – Schalter, geerbte Zustellung und Entscheidungsfrist gelten durchgängig. Der Bericht trennt Änderungen, unveränderte Dateien und Konflikte. Die Analyse berücksichtigt Live-Verhaltenskarten, Windows-Zeilenenden und tatsächliche Linkziele.
- **Review-Auswahl** – Aufgaben sind einzeln lesbar. ID-Listen mit Leerzeichen, Teilübernahmen, wiedergefundene Aufgaben und Merge-Konflikte werden eindeutig zugeordnet. Die Vorschau zeigt frühere Pakete.
- **Abendprüfung** – PLUR1BUS erhält persönliche Dashboard-Notizen und löscht nur nachweislich eigene, unveränderte Wartungsaufgaben. Die Prüfung trennt Live-Daten von Vault-Dateien, berücksichtigt alle Dashboard-Bestände und meldet Schreibkonflikte bis zum Cron.
- **Review-Befehle** – Deutsche Antworten, blätterbare Einzelaktionen und genaue Fehlergründe ergänzen die Paketbilanz. Folgeaktionen behalten die Auswahl bei. Karten zeigen automatische Übernahmen und Konflikte.
- **Vault-Wechsel** – Pakete, Freigaben und Anzeigen bleiben an den ursprünglichen Vault gebunden. Alte Aufgabenvorschläge erfordern eine neue Einzelbestätigung des geprüften Texts.
- **Quellenauswahl** – Importfilter greifen vor dem Dateilimit und bei der Übernahme. Verschobene Gedächtnisspiegel bleiben ausgeschlossen. Die Review prüft die ganze Notiz und verwendet sichtbaren Text für Aufgaben und Zusammenfassungen.
- **Aufgabenliste** – `tasks build` erkennt unveränderte Altübersichten und Windows-Zeilenenden. Parallele Übernahmen erhalten bestehende Aufgaben. Beschädigte IDs, manuelle Änderungen und fremde Agentenzuordnungen führen zum Konflikt.
- **Notizimporte** – Bereits integrierte Erinnerungen belegen keine dauerhaften KNOWLEDGE-Plätze mehr. Die Vektorsuche endet unterhalb der Mindestähnlichkeit.
- **Verfall** – Die Fristprüfung läuft auch bei Dashboard-Konflikten weiter. Audit und KNOWLEDGE bleiben dabei unverändert. Eine erneute Vault-Bestätigung erhält alte Pakete und Zurückstellungen.
- **Aufgaben** – Ein ungeklärter Aufgabenbeleg lässt andere Entscheidungen zu. Mit `review reject <Paket-ID> <Eintrags-ID> --keep-task` endet der Übernahmeversuch ohne Dateiänderung. Wiedererkannte Aufgaben zählen einmal.
- **Review-Pakete** – Karten, Wartezeit und Auswahl folgen dem geschützten Stand je Agent und Workspace. Der Verfall prüft die Workspace-Freigabe, den wirksamen Vault und unterbrochene Aufgabenübernahmen. Große Rückstände sind seitenweise abrufbar. `review refresh` bleibt zwischen Freigabe und Übernahme möglich. Leere Pakete lassen sich auch ohne Knöpfe abschließen.
- **Speichern und Vergessen** – Der Löschschutz gilt auch nach einem Wechsel von Namespace oder Generation. Capture berücksichtigt verspätete Schreibabschlüsse und trennt Aussagen verschiedener Chats. Die Obsidian-Bridge markiert blockierte Importe nicht als synchronisiert.
- **Zusammenführen** – Scope, Lebensdauer, Kernschutz, Vertraulichkeit und Grenzwerte bleiben erhalten. Reviews erkennen dieselbe Übernahme in mehreren Paketen. Unterbrochene Zusammenführungen lassen sich anhand der gesicherten IDs und Löschbelege fortsetzen.
- **Speicherpfad** – Verspätete Schreibabschlüsse holen die Folgearbeiten einmalig nach. Korrekturen erhalten Chat und Vertraulichkeit. `/forget` stoppt bei mehrdeutigen IDs. Medienersetzungen warten den Schreibabschluss ab.
- **Konsolidierung** – Nach der Archivierung lassen sich fehlende Belege und Verweise ergänzen. Fehlgeschlagene Versuche ohne Ersatz lassen sich ablehnen.
- **KNOWLEDGE** – Die Integration sperrt die ausgewählten Quellen bis zum Schreiben. Befristete und bereits übernommene Karten belegen keine dauerhaften Warteschlangenplätze. Bei einer Sperre oder beschädigten Warteschlange bleiben neue Vormerkungen für einen späteren Versuch erhalten.
- **Critical Push** – Die Klassifizierung führt die Tageszähler im Zustandsverzeichnis der jeweiligen Installation.
- **Offene Pakete** – `show`, Morgenkarte und Zusammenfassungen nennen weitere offene Pakete und wartende Freigaben mit ID und Befehl. Die Abend-Review verwendet den geschützten Stand einschließlich genehmigter Aufgaben. Hilfe, Checklisten und Hinweise nennen registrierte Befehle.
- **Parallele Reviews** – Die Veröffentlichung läuft pro Agent und Workspace nacheinander. Karten und Befehle folgen der gleichen zeitlichen Reihenfolge. Zurückgestellte Quellen entfallen vor der Auswahl von 80 Dateien und werden vor dem Speichern erneut geprüft.
- **Ausführung** – Morgen- und Abend-Review beachten ihren jeweiligen `enabled`-Schalter auch in bestehenden Crons. Deaktivierte Reviews und Workspaces, verweigerte Zugriffe und fachliche Fehler führen zu Exit-Code 1. Die Abend-Review akzeptiert bestätigte benutzerdefinierte Agenten.
- **Aufgaben und Quellen** – Die Aufgabenliste übernimmt den geprüften Text samt Quelle. Unveränderte Aufgaben bleiben einmalig, Konflikte blockieren die Übernahme. Neue Quellenadressen verwenden den kanonischen Workspace-Schlüssel.
- **Zählung** – Neue Schreibvorgänge, Duplikate, Wiederaufnahmen und Pflege zählen getrennt. Teilübernahmen melden nur das Ergebnis des jeweiligen Aufrufs.
- **Verfallsfrist** – Ohne explizite Frist verwendet der Verfallshelfer `obsidianBridge.staleBundleMaxAgeDays`.
- **Private Cron-Zustellung** – PLUR1BUS prüft Telegram-Besitzer und Bot-Konto auch bei Threads und Zusammenfassungen. Widersprüchliche Jobs einschließlich CLI-Aufrufen sperren den Versand. Negative Telegram-IDs ergeben keine Direktsitzung. Die Abend-Review erbt `silent` vom Morgen. Eigene Cron-Anweisungen bleiben erhalten. Die Generatoren verlangen eindeutige Discord-Ziele.
- **Morgen-Review** – Fehler bei Wartung und automatischer Übernahme führen zu Exit-Code 1. Die private Zusammenfassung bleibt verfügbar. Auch bei technischen Fehlern gibt der Runner nur `NO_REPLY` aus.
- **Merge- und Modellkarten** – Auch Sammelablehnungen prüfen die Quellen. Alte Direktnachrichten ohne Sitzungsschlüssel bleiben dem bestätigten Besitzerchat vorbehalten. Capture erkennt Privatnachrichten auch bei Bots namens `group` oder `channel`. Webchat und ungeeignete Messenger-Einstellungen erhalten keine Karten. Telegram-Knöpfe funktionieren ab Versandbeginn. Beschädigte Referenzen blockieren keine anderen Karten.
- **Schreibbelege** – Die Paketsperre gilt bis zum endgültigen Schreibergebnis, auch nach einem Timeout. Wiederaufnahme und Verfall prüfen den Beleg vor dem Abschluss. Gelöschte oder invalidierte Treffer sind blockiert. Unvollständige Zusammenführungen erfordern den geprüften Abschluss mit protokollierter Entfernung des Originals.
- **Entscheidungen** – Sammelbefehle lassen frühere Entscheidungen stehen. Neue Freigaben ab mittlerem Risiko erfordern eine Einzel-ID. `apply` und `quickapply` beachten `--items`. Ungeeignete Befehle lehnen die Option ab.
- **Audit und Bestätigung** – Karten und Befehle protokollieren den authentifizierten Entscheider und betroffene IDs ohne Notizinhalt. Entscheidungen und Verfall zählen erst nach erfolgreicher Speicherung.
- **Sammelfreigabe** – `quickapply` verarbeitet offene Pflegehinweise und übernimmt nur zulässige offene Vorschläge mit niedrigem Risiko.
- **Rückmeldung** – `quickapply` zählt Sicherheitsblockaden getrennt. Ohne Knöpfe erscheint „mittleres/hohes Risiko“ nur bei passenden Risikostufen. Gibt es nichts zu übernehmen, nennt die Antwort noch auszuführende Freigaben und verweist auf `/plur1bus review apply`.
- **P0 – Verfall im Dienst** – Der Dashboard-Dienst lässt überfällige Pakete mit `review_expire` verfallen und entfernt die Kartenreferenzen. Bei reinem `vaultPath` braucht er eine eindeutige Bestätigung. Er schreibt keine Erinnerungen. Unausgeführte Freigaben verfallen mit Grund, ihre Quellen können erneut erscheinen. Bis zum Statuswechsel bleiben Befehle möglich. `reviewed` und `expired` sind schreibgeschützt.
- **P1 – Paketauswahl** – Alle Befehle ohne ID wählen das zuletzt erstellte Paket, auch nach Abschluss oder Verfall. Nur bei fehlendem oder ungültigem Erstellungsdatum zählt die Dateizeit.
- **P2 – Abbruch beim Speichern** – Nach einem Abbruch erkennt die Review bereits geschriebene Erinnerungen an der vorab hinterlegten ID und vermeidet einen zweiten Eintrag.
- **P3 – Zurückstellen** – Bis `snoozedUntil` bleibt die Quelle auch in späteren Paketen zurückgestellt.
- **P4 – Löschschutz** – `tombstone_blocked` erscheint als Blockade mit Grund und zählt nicht als Übernahme.
- **P5 – Teilübernahme** – `review show` nennt die schon verarbeiteten Einträge, Gedächtniseinträge und Aufgaben.
- **P6 – Abendzusammenfassung** – Der Hinweis auf `quickapply` nennt die Paket-ID und erscheint nur bei zulässigen offenen Vorschlägen mit niedrigem Risiko im jüngsten Paket.
- **Notizimporte** – Ohne Schreibrecht bleiben Vorschläge offen. Frühere Freigaben ohne erfolgten Import sind wieder sichtbar. `review explain` zählt sie nur einmal. Die automatische Übernahme meldet Aufgaben und tatsächlich geschriebene Gedächtniseinträge getrennt.
- **Kurationsprotokoll** – Beim Speichern per Review-Befehl oder Karte entfällt der gesamte Eintrag samt Metadaten, auch bei Duplikaten und Zusammenführungen.

- **Snapshots und Restore** – Snapshots sichern jetzt alles, was die Konfiguration als lebenden Bestand nennt: den ganzen Speicher mit allen Generationen und Medien, Namespaces und gemeinsame Pools daneben und einen ausgelagerten Neo-Ordner. Der Restore spielt genau diese Orte zurück, dazu `run-state.json` und `merge-proposals.jsonl`. Archivierte Erinnerungen ergänzt er nur; `restore-snapshot.sh` hat bisher Archive entfernt, die nach dem Snapshot entstanden waren. Fehlt die aktive Embedding-Generation oder gehört der Snapshot zu einem anderen Speicher, bricht er vorher ab. Ein fehlendes Löschregister kommt aus dem Snapshot. Ein vorhandenes bleibt erhalten, der Restore ergänzt nur fehlende Einträge und ordnet sie zeitlich ein. Beschädigte Zeilen des Snapshots lässt er aus und nennt sie. Eine Erinnerung, die nach der Löschung bewusst neu gespeichert wurde, bleibt trotz gleichen Textes erhalten. Snapshots bis 7.29.3 bleiben lesbar.

- **Wartungsskripte** – `auto-capture-lancedb` hält gelöschte, archivierte und bearbeitete Erinnerungen für erledigt und nennt übersprungene Nachrichten. `embed-promoted-memories` schickt gelöschte Texte nicht mehr an das Embedding-Modell. `knowledge-align --all` lässt keinen Agenten mehr still aus. Alle Skripte finden den Agenten auch in anderer Schreibweise; `setup-feature-crons --agent Main` legt keine zweiten Jobs neben denen von `main` mehr an. Bei einem unbekannten Agenten entstehen keine leeren Speicherordner mehr.

- **Recall in Gruppen und fremden Chats** – Ein zusammengefügter Beitrag enthält nur noch Teile, die der Chat sehen darf. Vorher konnte ein vertraulicher Teil in einer Gruppe erscheinen. Erinnerungen, die in einem Chat nicht erscheinen dürfen, belegen keinen Platz mehr und verdrängen keine erlaubten. Traum-Echo und Hinweise auf neue Skill-Vorschläge kommen in Telegram- und Discord-Chats nur noch im Direktchat mit dem Besitzer. Nennt die Kanal-Allowlist mehrere Personen, muss er dafür unter `recall.contextWeighting.owners` stehen. Fällt das Embedding aus, findet die Stichwortsuche auch in großen Beständen die neuesten und besten Treffer. Benachbarte Beiträge rücken auch dann auf, wenn sie schon mit ihrem Turn zusammengeführt sind.

- **Vertraulichkeits-Einstufung** – Ein einzelner Text, den das Modell nie beantwortet, hält die Einstufung der übrigen Erinnerungen und der anderen Agenten nicht mehr auf. Er wird eingegrenzt und nach drei Versuchen aufgegeben. Aufgegeben heißt weiter nicht eingestuft, also zurückgehalten. Ein Ausfall des Modells verbraucht keine Einträge.

- **Doppelte Erinnerungs-IDs** – Kommt eine ID mehrfach vor, zählt beim Lesen die neueste aktive Zeile, und veraltete Zwillinge verdrängen keine anderen Erinnerungen mehr. Das gilt für Einzelabruf, Verknüpfen, Graph-Recall, Semantic Lens, Reaktivierung, `memory_expand`, Traumgraph und Supersession-Bericht. Eine doppelte ID hält weder die Verstärkung abgerufener Erinnerungen noch die nächtliche Compaction an; die Compaction lässt solche IDs aus und protokolliert sie. Erinnerungen lassen sich auch neben einem gelöschten Zwilling absagen, und offene Wissensübernahmen und Korrekturen bleiben erhalten. Schreibzugriffe auf mehrdeutige IDs werden weiterhin abgelehnt.

- **Chats mit Doppelpunkt in der Kennung** – Matrix-Räume und -Direktchats (`@name:server`), Teams, Feishu-Gruppen mit Absender oder Thema sowie Chats aus Signal (UUID), Slack Enterprise, ClickClack, A2A, Buzz und Tlon werden als eigener Chat erkannt. Recall und Capture ordnen ihre Erinnerungen damit richtig zu.
- **Textbefehle in Slack und Mattermost** – Befehle wie `/forget` und `/correct`, auch mit Bestätigung, scheiterten an der Zieladresse des Hosts (`user:…`, `channel:…`, in Slack Enterprise `team:…`) und an der Kleinschreibung im Sitzungsschlüssel. Beides wird jetzt richtig aufgelöst. Bestätigungen bleiben an Benutzer, Chat und Einmalcode gebunden; löschende Befehle in Gruppen brauchen weiterhin eine Whitelist.

- **Journal, Episoden und Stimmung** – Antworten aus CLI-Läufen mit Zwischentexten stehen nur noch einmal in Journal, Episoden und Erinnerungen. Spät gemeldete Turns verlängern oder vertauschen keine Episode mehr. Die Stimmungserkennung findet gebeugte Formen wie „freue“, „vertraue“ oder „warnt“, ohne auf „Freund“ anzuspringen. Der Proaktiv-Check zählt jeden Turn einmal. Nach einer vollen Platte geht der nächste Journaleintrag nicht mehr verloren, und das Neo-Archiv bleibt lesbar.

- **Neo-Embedding** – Dauerhaft scheiternde Einträge werden in wachsendem Abstand wiederholt (10 Minuten bis 2 Stunden) statt bei jedem Turn mit neuen Einträgen. Unveränderte Warteschlangen werden auch bei mehr als 200 offenen Einträgen und nach abgebrochenen Läufen nicht neu gelesen.

- **Neo-Migration, Status und Protokolle** – `/plur1bus neo workspaces migrate` behält alle Fassungen, Graph-Kanten und unlesbaren Zeilen, überschreibt keine beschädigte Zieldatei und lehnt vertippte Optionen ab, statt den echten Lauf zu starten. Der Bericht nennt Kandidaten, die der globalen Suche fehlen. Der Neo-Status zählt jeden Eintrag einmal statt je Fassung. `/state` meldet den Vault-Sync nicht mehr als ausgeschaltet, wenn er nur der Vorgabe folgt, nennt den richtigen Befehl und erfindet keinen Zeitpunkt für die Plausibilitätsprüfung. Eine abgeschnittene Zeile im Änderungsprotokoll blockiert weder das Speichern noch das Nachholen eines Eintrags. Eine abgebrochene Identitätszuordnung lässt sich wiederholen, und eine defekte Vorschlagsdatei verdeckt die übrigen nicht mehr. `/mf` meldet Lesefehler als Fehler. Der Skill-Miner zählt Abschnitte einer Nachricht nur noch als einen Beleg.

- **Schreibweise von Agentennamen** – `Main` und `main` meinen jetzt überall denselben Agenten. Damit wirken bisher unwirksame Einträge in `embedding.routes`, `recall.contextWeighting.owners`, `obsidianBridge.workspaces[].agentId`, `experience.agents`, `emotion.jev.agents` und `schicht15.agents.*.knowledgeMaxTokens`. Wird eine Embedding-Route dadurch erst wirksam, warnt der Gateway beim Start. Speicher mit der bisherigen Identität lehnt er ab, bis sie neu eingebettet sind oder die Route entfernt ist.

- **Medienraum und Re-Embedding** – Ein einzelnes Medium, an dem der Endpunkt immer scheitert, hält die übrigen nicht mehr auf und kommt zu einem Ende. Ein Ausfall des Endpunkts verbraucht dagegen kein Medium mehr: Vor jeder Wiederholung prüft PLUR1BUS mit einer festen kleinen Probe, ob der Endpunkt arbeitet, und zählt den Fehlversuch nur dann. Eine gestörte Audio-Einbettung bremst keine Bilder mehr. `apply` und `resume --legacy` brechen bei Tabellen mit nachgerüsteten Spalten nicht mehr mit einem BigInt-Fehler ab. Ein für EmbeddingGemma 2 gesetztes `local.maxBatchSize` verhindert nach einem Modellwechsel nicht mehr den Start des Embeddings.

- **Dashboard-Schalter** – Die ONNX-Genauigkeit ist nicht mehr schaltbar, weil sie das lokale Embedding lahmlegen konnte. Die Stapelgröße lässt sich nur bei aktivem EmbeddingGemma 2 speichern und der Namespace-übergreifende Recall nur mit vorhandenem Block `namespaces`. Fünf Schalter ohne Wirkung sind entfernt, vorhandene Einträge in der Konfiguration bleiben gültig. Vorgabewerte und Hilfetexte stimmen wieder mit dem Verhalten überein. Wer ein ungenutztes lokales Decision-Modell löscht, behält seine Auswahl der Erkennung, und die Modellwahl bei „Automatisch“ wird gespeichert. Vor dem Löschen des Jev-Schlüssels fragt die native Seite nach.

- **Obsidian-Dienst** – Nach fünf echten Fehlern in Folge pausiert nur der betroffene Vault, auch beim Abgleich. Er wird etwa stündlich erneut versucht und läuft ohne Neustart weiter, sobald die Ursache behoben ist. Selbst geänderte, ältere oder unlesbare Dateien zählen nicht als Fehler. `/plur1bus obsidian doctor` listet die erzeugten Dateien, die PLUR1BUS nicht mehr aktualisiert, mit Grund und Abhilfe. Nach dem Update von 7.29.3 sind das mindestens `commands.md` und die 14 Dashboards; verschiebe sie, dann legt der nächste Lauf sie neu an. Ein unveränderter Konflikt steht nur einmal im Log. Fehlende Rechte an einem Spiegel werden nicht mehr als Symlink gemeldet.

- **Zeitangaben in Remindern** – PLUR1BUS setzt einen Reminder nur dann selbst, wenn die Dauer direkt an der Bitte steht, zum Beispiel „Erinnere mich in 10 Minuten an den Kuchen“, „In 2 Stunden bitte an die Wäsche erinnern“ oder „in 2 Tagen um 15 Uhr“. Verstanden werden auch Zahlwörter bis sechzig, „anderthalb“, „1,5 Stunden“ und „ca.“. In allen anderen Fällen wählt das Decision-Modell unter den genannten Dauern. Ohne Modell fragt PLUR1BUS nach, auch bei einer klaren Bitte ohne lesbare Zeit. Ein „Nein“ auf diese Frage zählt nicht als Ablehnung des Reminders. Bis 200 Zeichen wird die ganze Nachricht gespeichert, bei längeren die Bitte statt des Anfangs. Auch kurze Bitten wie „In 10 Min. erinnern“ gehen ohne Modell nicht mehr verloren. „In 1 Tag“ und „in einer Woche“ behalten über die Zeitumstellung die Uhrzeit. `reminders.autoExtract` lässt sich jetzt in der Konfiguration setzen, bisher lehnte das Schema den Schlüssel ab.

- **Installer** – `reconfigure` ändert nur noch die abgefragten Einstellungen und nennt vorab, was sich ändert. Liegt der Speicher am Vorgabeort des Plugins statt im Ziel, fragt er nach oder bricht vor der ersten Änderung ab. Vor einem Update sichert er auch Namespaces und Pools neben dem Speicher und einen ausgelagerten Neo-Ordner, und `--rollback` spielt sie mit zurück. Snapshot und Konfigurationssicherung gehören jetzt zusammen; eine fremde Konfiguration oder ein Snapshot eines anderen Speichers wird abgelehnt. Hat `agents.entries` oder `agents.list` eine Form, die OpenClaw ablehnt, nennt der Installer das Problem, statt nur `main` einzurichten. Abgebrochene Läufe hinterlassen keine halben Dateien: `AGENTS.md` und `openclaw.json` schreibt der Installer bei Installation, Update und `reconfigure` ganz oder gar nicht, auch bei voller Platte oder abgerissener SSH-Verbindung. Dateirechte und symbolische Links bleiben dabei erhalten. Reparatur und Prüfung des Deploys weisen auf den nötigen Neustart hin. `rem-dream` startet keine wirkungslose Linksuche mehr.

- **Snapshots und Wiederherstellung** – Vergessene Erinnerungen bleiben auch dann gelöscht, wenn der Ordner eines Agenten oder Namespaces ein Link im Store ist. Nach einem Restore gelten die von PLUR1BUS geschriebenen Vault-Dateien nicht mehr als von dir geändert. `backup-snapshot.sh` und der Installer beachten `mediaSpace.storage.snapshot: false`, der Restore lässt die Medien dann stehen. Fehlt im Snapshot ein Medienraum, nennt der Restore den Ort der einzigen Kopie. `--list-snapshots` zählt auch Snapshots von `backup-snapshot.sh`. `repair-tombstones` liest die Workspaces außerhalb des OpenClaw-Ordners mit. `supersession-report` und `supersession-backfill` lesen die aktive Embedding-Generation. `auto-capture-lancedb` ordnet Antworten aus Gruppen wieder der Gruppe zu.

- **Vertraulichkeit, Medien und lokale Modelle** – Das Modell beurteilt die Vertraulichkeit einer Erinnerung jetzt am ganzen Text. Bisher las es nur die ersten 600 Zeichen, bei der Gefühlsauswertung 2000, und ein vertraulicher Schluss konnte in fremden Gruppen erscheinen. Ältere mildere Urteile über längere Texte gelten nicht mehr: Diese Erinnerungen fehlen in anderen Chats, bis sie neu eingestuft sind. Das Medien-Re-Embedding scheitert nicht mehr an mehrfach gesendeten Bildern. `media disable` nimmt auch eine Änderung zurück, die noch auf den Neustart wartet. Wartende Sprachnachrichten blockieren keine Bilder mehr und umgekehrt. Die Medienkarte zeigt das eigene Modell eines Endpunkts. Ein im Dashboard geplantes Re-Embedding lässt sich auch nach 15 Minuten starten. Lokale Modelle lassen sich nach einer beschädigten Statusdatei oder einem entfernten Python wieder installieren.

- **Installer und Hintergrundjobs** – Installer und Wartungsskripte arbeiten jetzt auch, wenn sie über einen Symlink oder aus einem Pfad mit Leerzeichen oder Umlauten gestartet werden; bisher konnte der Installer dabei den Plugin-Eintrag durch `null` ersetzen. Liefert sein Helfer kein brauchbares Ergebnis, bricht er vor jeder Änderung ab. Unter Windows werden die Feature-Crons angelegt und ausgeführt, ebenso bei Host-Installationen, deren `openclaw`-Befehl ein Wrapper-Skript ist. Teilen sich mehrere gebundene Agenten einen Workspace, bekommt jeder seine eigenen Aufträge `emotion-refine`, `post-turn-refine`, `supersession-scan` und `discover-semantic-links`. Eine Erinnerung mit doppelter ID hält `emotion-refine` nicht mehr an. Ein Job, der beim Neuladen des Plugins noch läuft, gilt nicht mehr als abgestürzt.

- **Leichtschlaf, Episoden und REM** – Auch einfache Chats mit einer Frage und einer Antwort je Lauf bekommen jetzt einen Leichtschlaf. PLUR1BUS sammelt dafür Nachrichten, bis mindestens drei vom selben Absender, Chat und Konto vorliegen, auch über `/new` und einen Neustart hinweg. Das kostet in solchen Chats im Schnitt etwa 1,5 zusätzliche Modellaufrufe je Wechsel. Episoden aus Gruppen nennen die tatsächlichen Absender statt immer den Besitzer. Der REM-Bericht lässt vertrauliche Inhalte aus, vergleicht Muster ohne Themen und Personen nicht mehr miteinander und versteht Antworten mit Begleittext. Die Emoji-Palette der Persona wird auch in Fettschrift und als „Emoji-Palette und -Frequenz“ erkannt. Nach einem Lauf ohne Antwort bewertet Jev nicht mehr die Antwort davor. Inline-Nachbearbeitung und Cron verarbeiten dieselbe Sitzung nicht mehr gleichzeitig. Führt ein Agent in einem Workspace mehr als 32 Sitzungen, bleiben die acht zuletzt benutzten immer erhalten, danach zuerst die mit offener Arbeit. Geht doch etwas verloren, steht es im Log.

- **Doppelte Fassungen und Deutungen** – Liegt eine Erinnerung nach einem alten oder abgebrochenen Update doppelt vor, zeigen Recall, `/memory`, `memory_expand`, Ersetzungen, `knowledge_update` und die Träume jetzt überall die neuere Fassung, nach derselben Rangfolge wie `scripts/dedupe-memory-ids.mjs`. Ein solches Paar hält den nächtlichen Decay nicht mehr auf. Deutungen (Overlays) folgen den Herkunfts- und Vertraulichkeitsregeln des Recalls. Der Volltext-Arm fragt nach einem fehlgeschlagenen Index-Abruf beim nächsten Recall erneut.

- **Protokolle nach voller Platte** – Bricht ein Schreibvorgang mitten in einer Zeile ab, geht der nächste Eintrag nicht mehr verloren. Das gilt für Alias-, Vorschlags-, Kurations- und Audit-Protokolle, für Overlays, Widersprüche und die Protokolle der Obsidian-Bridge. Eine bestätigte Zusammenführung bleibt dadurch nicht mehr auf „Review incomplete“ stehen. Eine unlesbare Audit-Quittung blockiert den Befehl nicht mehr und wird im Audit-Log vermerkt. `/state` zählt nur noch aktive Erinnerungen, ohne vergessene, ersetzte und abgelaufene. `/mf` nimmt auch geteilte Erinnerungen an, die `/memory` anzeigt. Ein nicht lesbarer geteilter Speicher gilt nicht mehr als „nicht gefunden“ und macht Änderungsvorschläge nicht mehr ungültig.

- **Obsidian-Doctor vollständig und mit passenden Befehlen** – `/plur1bus obsidian doctor` prüft Datensätze, Hubs, Erklärungen, Prüfbündel und Berichte jetzt vollständig. Bisher verdrängten in größeren Vaults neuere Erinnerungsspiegel die übrigen Dateien aus der Prüfung, und die Chat-Antwort ließ ganze Gruppen weg. Jede Gruppe erscheint nun mit Grund, Anzahl und dem Befehl, der genau diese Dateien neu anlegt; nur lange Namenslisten werden gekürzt. Eine nach der Übernahme bearbeitete Entscheidung erzeugt nur noch einen Konfliktbericht je Textstand statt bei jedem Sync. `/plur1bus curation merges list <Seite>` meldet auf einer leer gewordenen Seite nicht mehr, es gebe keine offenen Vorschläge.

- **Recall-Ergänzungen** – Die Gesprächs-Reaktivierung bringt offene Vorhaben und verblasste Erinnerungen zurück. Bisher fand sie sie nicht, weil der Index nur IDs enthält. Beim Ersetzen eines Teilstücks durch die ganze Nachricht gilt die neuere Fassung. Die Neo-Suche über den gesamten Bestand sucht weiter, wenn Einträge aus anderen Chats hier nicht erscheinen dürfen. `recall.supersession.includeExplicitStores` wirkt jetzt und bezieht im Direktchat mit `memory_store` gespeicherte Einträge ein. Der Vektorindex entsteht auch bei 256, 512, 1024 und 2048 Dimensionen. Bisher blieb es dort bei der langsameren Vollsuche.

- **Befehle und Dashboard** – `/plur1bus dreaming` zeigt die abgeschlossenen REM-Läufe der Woche; bisher stand dort immer „pending“. Das Dashboard misst `gc.maxMemoryCount` an den Karten, die auch die Bereinigung zählt, und lehnt zulässige Grenzen nicht mehr ab. Ein Merge-Vorschlag bleibt offen, wenn seine Quittung bei voller Platte leer oder abgeschnitten blieb. Scheitert ein Lesezugriff, nennen `/status`, `/memory`, `/forget`, `/correct`, `/mf` und `/wiki` keinen Serverpfad mehr und schreiben eine Warnung ins Log. `/wiki` meldet einen unlesbaren Speicher nicht mehr als „Kein Eintrag“, und `/speaker clear` sagt, wenn es die Zuordnung nicht gab.

- **Dashboard und Einstellungen** – „Eigener Provider“ für das Decision-Modell behält eine Adresse aus `reminders.jev`. Bisher meldete die Seite Erfolg und nutzte danach nur den Zeitparser. Auch die App bietet den eigenen Server jetzt zur Auswahl an. Sprünge zu einer Feature-Karte setzen alte Filter zurück, ein Schalter springt nach einem gescheiterten Senden zurück, und doppeltes Enter meldet keine Ablehnung mehr. Die GC-Tabelle warnt wie die Anzeige ab 70 %. `runtime.metricsDebounceMs` wirkt jetzt. Der Skill-Miner wird überall als nächtlich beschrieben, und die README nennt die richtigen Vorgaben. Im Engine-Vertrag stehen jetzt die Parameter der Re-Embedding-Aufrufe und von `workspacePolicy.get`.

- **Hintergrundjobs und Deploy** – Die Feature-Crons finden OpenClaw auch hinter Wrappern ohne Anführungszeichen und hinter dem Launcher einer Git-Installation. Gespräche mit Agenten ohne Kanal, etwa im Webchat, bekommen Leichtschlaf und Episoden, dafür entsteht bei Bedarf der Auftrag `post-turn-refine`. Subagent-Läufe solcher Agenten werden nicht mehr eingereiht. Wechselt bei einem gemeinsamen Workspace der zuständige Agent, entstehen keine doppelten Nachtaufträge mehr, die bisherigen bleiben und werden gemeldet. Jeder gebundene Agent baut seinen eigenen Semantic-Lens-Index. Leere Beschreibungsaufträge nach einem Absturz blockieren nichts mehr. Eine gescheiterte Deploy-Reparatur lässt heile Dateien unberührt und nennt Dateien, die sie nicht zurückstellen konnte.

- **Vertraulichkeit** – Hat ein Modell eine Erinnerung als vertraulich eingestuft, hebt ein milderes zweites Urteil das nicht mehr auf. Das gilt auch für neue Fassungen, zusammengeführte Erinnerungen und mit `/share` geteilte Kopien. Im Recall zusammengelegte Teile einer Nachricht behalten ihre einzelnen Urteile. `knowledge_update` lässt Erinnerungen aus, deren Urteil beschädigt ist, bis sie neu eingestuft sind. Beim Warten auf einen ausgefallenen Embedding-Anbieter wächst der Abstand jetzt bis 30 Sekunden, und die Kopie hält nach rund zehn Minuten fortsetzbar an. Medien gehen nicht mehr beim ersten Mal verloren, wenn die Aufbereitung mit ffmpeg an voller Platte, fehlenden Ressourcen oder einer Zeitüberschreitung scheitert. Sie wird begrenzt oft wiederholt. Abgebrochene Recalls zählen nicht mehr als Ausfall des Entscheidungs-Endpunkts.

- **Snapshots und Skripte** – Der Restore über `snapshot-store.mjs` behält Links auch in Ordnern, die sonst leer sind, und übernimmt die Ordnerrechte. Private Ordner sind nur für den Besitzer lesbar; auf macOS war das Teilen nach einem Restore bisher gesperrt. Ist die aktive Embedding-Generation ein Link, bleiben vergessene Erinnerungen auch dort gelöscht. Einen abgebrochenen Restore kannst du mit demselben Werkzeug einfach wiederholen. Bis dahin legen die Skripte keinen neuen Snapshot an, denn er wäre unvollständig. Zwei Läufe von `backup-snapshot.sh` in derselben Sekunde bekommen getrennte Ordner; bisher schrieben beide in denselben. Links im Vault bleiben erhalten. Die Wartungsskripte erkennen einen laufenden Gateway auch unter macOS und Windows und schreiben nicht, wenn sie es nicht feststellen können. `build-fts-index --all` erfasst wieder alle Namespaces und gemeinsamen Pools. `auto-capture-lancedb` lässt neue Nachrichten nicht mehr aus, wenn ältere Links enthalten. Lässt sich nach einem abgebrochenen `/forget` nicht mehr feststellen, ob die Karte gelöscht wurde, bleibt sie beim Restore gelöscht und wird genannt. `restore-snapshot.sh` liest dafür wie `snapshot-store.mjs` den ersetzten Speicher. `repair-tombstones.mjs --apply` bricht wegen eines `/forget` ohne Archivpfad nicht mehr für alle Agenten ab. Es nimmt dann das Archiv einer anderen Löschung derselben Karte. Gibt es kein brauchbares, nennt es die Karte unter `withoutArchive` und endet mit Exit 2. Die Textsperre eines `/forget` stellt es auch dann wieder her, wenn dieselbe Karte vorher mit `memory_forget` gelöscht wurde. Die Backfills für Sitzungsschlüssel und Gruppensprecher brechen nicht mehr ab, wenn die Stichprobe mit einem Wort beginnt, das der Volltextindex nicht enthält.

- **Obsidian und Freigaben** – Karten, Erinnerungen und Vorschauen zeigen den Text zeichengenau. Zeichen wie `*`, `_` oder `|` gehen nicht mehr als Formatierung verloren. Getippte Vorschauen stehen dafür im Codeblock, Titel mit solchen Zeichen in Codeschrift (auch bei `/memory`, `/forget`, `/correct` und `skills review`). Der Dashboard-Aufbau großer Vaults arbeitet in kleinen Schritten und hält den Gateway nicht mehr sekundenlang an. `includeGlobs` findet auch Muster mit einem Stern mitten im Namen, etwa `daily/2026-*.md`. Die semantische Suche per Chat-Befehl beachtet `graphLinks.semanticThreshold`. Eine im Chat bestätigte Vault-Freigabe gilt jetzt auch für den Hintergrunddienst, wenn der Vault nicht im Workspace-Ordner des Agenten liegt. Spiegel, Dashboards und semantische Links wurden dort bisher trotz Freigabe nicht geschrieben; nach dem Update entstehen sie, sofern das Schreiben eingeschaltet ist. Ältere Freigaben gelten weiter.

- **Neo-Speicher und Träume bei Störungen** – Bricht eine Neo-Erfassung wegen Zeitüberschreitung ab, bleibt der Speicher des Agenten nicht mehr bis zu 50 Minuten gesperrt, und die schon geschriebenen Einträge bekommen ihr Embedding. Fällt das Modell aus, bleiben die Nachrichten für den Leichtschlaf offen und werden mit wachsendem Abstand bis zu fünfmal versucht. Bisher galten sie als verarbeitet. REM lässt die Woche offen, wenn das Modell für die Muster nicht erreichbar ist. Ein gescheiterter Traum hält die Episoden anderer Chats nicht mehr auf. Neue Einträge lesen nicht mehr das ganze Kandidatenjournal ein. Bei 20.000 Kandidaten sank die Rechenzeit je Turn auf dem Hauptthread im Test von rund 2 auf 0,4 Sekunden. Liegen gebliebene Zwischendateien werden aufgeräumt.

- **Reminder und Einstellungen** – PLUR1BUS setzt einen Reminder nur noch selbst, wenn die Nachricht aus Bitte, Dauer und Thema besteht. Davor darf ein eigener Satz stehen („Der Kuchen ist im Ofen. Erinnere mich in 10 Minuten daran.“), dahinter nur Dank, Gruß und eine Begründung mit „weil“, „denn“ oder „sonst“. Bei jedem anderen Zusatz dahinter und bei Bedingungen mit „wenn“, „nur“ oder „bis“ entscheidet das Entscheidungsmodell, ohne Modell fragt PLUR1BUS nach. Das gilt auch ohne Komma hinter dem Thema: bei Einschränkungen und Wiederholungen („… an den Müll es sei denn Tom bringt ihn raus“, „… fünfmal“, „… im Moment wo es regnet“) und bei einer Rücknahme hinter Dank oder Gruß („… danke geht schon“, „… vielen Dank passt“). Bedingungen ohne Bindewort vor der Bitte („Kommt Tom heim, …“) erkennt nur das Modell. Ebenso entscheidet das Modell oder fragt PLUR1BUS nach, wenn eine Nachricht einen Reminder oder Wecker nennt, ohne um einen neuen zu bitten („Den Reminder in 10 Minuten löschen“, „Werde ich in 2 Stunden geweckt?“, „I just set an alarm in 30 minutes“), oder etwas absagt („Storniere das Meeting in 2 Stunden“). Ohne Bitte wird eine einzelne Dauer im Zweifel als Plan gespeichert, auch in einem Rückblick („Ich war in 20 Minuten fertig“). „In 10 Minuten, danke passt“ legt keinen Reminder ohne Thema an, „In 2 Stunden Grüße ausrichten“ wird gespeichert. Enthält die Zusage zu einem Angebot des Agenten mehr als Zustimmung und Dank („Ja, danke und Tee“), steht sie mit im Reminder. „1.000 Minuten“ und „in 30 Minuten ab Filmstart“ führen zur Rückfrage. Ohne Modell fragt PLUR1BUS auch bei Bitten wie „Du musst mich morgen an den Arzt erinnern“ nach. `decision provider auto` verwirft eine Adresse aus `reminders.jev` nicht mehr, sondern lehnt ab und nennt den geltenden Weg. `graphLinks.semanticThreshold` wirkt auch bei eingeschalteter Linksuche, und die Abend-Review erbt Zeitzone und Sitzung vom Morgen. Lange oder ungewöhnliche Nachrichten bremsen die Erkennung nicht mehr.

- **Suche und nächtliche Läufe** – Deckte der Vektorindex alle Einträge ab, etwa nach der nächtlichen Konsolidierung, rechnete die Suche mit Näherungswerten: Fast gleiche Einträge wurden beim Speichern nicht als Duplikat erkannt, und die Reihenfolge im Recall war ungenau. Jetzt zählen die echten Abstände. Nächtliche Läufe lassen keine Einträge mehr aus, wenn währenddessen geschrieben wird, und die Verdichtung erreicht auch in sehr großen Tabellen alle Einträge. Mit `recall.supersession` bekommen zusammengelegte Einträge eines Zugs den Hinweis auf einen neueren Stand, und dieser erscheint nicht mehr doppelt.

- **Befehle** – `/wiki delete <Begriff>` löscht nur noch den Eintrag, der genau so heißt; bei ähnlichen oder mehreren gleichnamigen Einträgen zeigt es eine Auswahl mit ID. `/wiki <Frage>` findet auch Erinnerungen, wenn kein Wiki-Eintrag passt. `memory_forget` löscht ohne menschliche Prüfung nur, wenn der Suchtext die Karte eindeutig benennt. Ein fehlender Workspace-Ordner legt nicht mehr alle Agenten lahm: Nur sein Agent wird abgewiesen, bis der Ordner wieder da ist, ohne Neustart. Hat der Eintrag keine `agentId`, pausiert das Gedächtnis aller Agenten, die zu keinem anderen erreichbaren Eintrag gehören; der Chat nennt den Grund, das Log empfiehlt `agentId`. Chat-Antworten zeigen gespeicherten Text unverfälscht, halbieren keine Emojis mehr und sind durchgehend auf Deutsch bzw. Englisch, jetzt auch bei `/plur1bus memory`, `behavior` und den Overlay-Befehlen. Der Filter `since:` funktioniert.

- **Vertraulichkeit bei fehlenden Urteilen** – Eine beschädigte Zeile ohne erkennbare ID in `verdicts.jsonl` blockiert `/correct`, das Speichern, `knowledge_update` und die nächtliche Konsolidierung nicht mehr. Erinnerungen ohne Urteil bleiben in anderen Chats zurückgehalten, bis sie neu eingestuft sind. Korrigierte oder zusammengeführte Erinnerungen, deren Vorlage kein Urteil hatte, werden ebenfalls eingestuft und nicht mehr dauerhaft als vertraulich geführt. Die Konsolidierung berücksichtigt beim Planen das Urteil über das Original einer geteilten Kopie. Kann PLUR1BUS die Snapshots beim Löschen eines Mediums nicht lesen, meldet es `null` statt einer leeren Liste. Der Besitzer wird in jeder Schreibweise erkannt, die OpenClaw in `allowFrom` für eine Person annimmt (`tg:`, `user:`, Erwähnungen, Telefonnummern), auch für private Review-Karten. `*`, Zugriffsgruppen und Gruppen-IDs nennen keinen Besitzer, im Direktchat wird dann nichts zurückgehalten.

- **Träume und Neo-Speicher** – Scheitert ein Leichtschlaf oder REM-Traum beim Schreiben, hinterlässt der nächste Versuch keine zweite Traum-Erinnerung, keinen zweiten Eintrag in DREAMS.md, kein zweites Echo und keine doppelte Verstärkung mehr. Eine wiederholte Reflexion legt ihre Recall-Hinweise nicht noch einmal an. Ist der Neo-Speicher gerade gesperrt, warten Träume, Reflexion, Recall-Protokoll, Zähler und nächtliche Jobs, ohne den Gateway anzuhalten (bisher bis zu 5 s je Schreibvorgang). Stirbt der Gateway mitten im REM-Job, wird die Woche nicht ein zweites Mal geträumt.

- **Fehlgeschlagene Schreibvorgänge** – Scheitert das Schreiben einer Datei, etwa bei voller Platte, entfernt PLUR1BUS jetzt seine temporäre Datei. Bisher blieb an 33 Stellen eine Datei liegen, meist mit jedem Versuch eine weitere, bei Neo-Journalen bis zur Größe des Journals. Neo-Journale archivieren entfernte Zeilen erst, wenn die neue Datei fertig geschrieben ist. Vorher landeten dieselben Zeilen bei jedem gescheiterten Versuch erneut im Archiv. Auch der Neo-Vektorspeicher wächst bei gescheitertem Indexschreiben nicht mehr mit jedem Versuch.

- **Hintergrundjobs** – Der Agent, an den OpenClaw Nachrichten ohne passende Bindung leitet, bekommt jetzt seine Feature-Crons und erscheint im Dashboard, auch wenn andere Agenten eigene Bindungen haben. Wartet ein Gespräch eines Agenten ohne Kanal, richtet der nächste Gateway-Start dessen Nachbearbeitung auch innerhalb von 20 Stunden ein. Wrapper, die den Pfad zu OpenClaw in einer Variablen ablegen, werden wieder erkannt. Der Deploy-Schutz prüft die Quelle vor der Sicherung und sichert denselben Stand nur einmal. Eine beschädigte Medien-Schlange hält andere Agenten nicht mehr auf.

- **Freigabekarten und Skripte** – Review-Antworten zeigen Pfade, Titel und Aufgaben so, wie sie gespeichert sind, auch mit Zeichen wie `*` oder `__`. Auf Freigabekarten bleiben Adressen lesbar. Schrägstriche, aus denen Telegram einen Befehl machen würde, und unsichtbare Zeichen erscheinen als `\u…`, eine Linkvorschau lädt Telegram dafür nicht. `run-semantic-link-index-phase43c.mjs --apply` schreibt wieder, mit derselben Freigabeprüfung wie der Dienst, und erkennt auch die Freigabe aus dem Chat. `run-graph-links-once.mjs` und `run-semantic-discover-once.mjs` nennen den richtigen Weg und enden mit Fehlercode, statt still nichts zu tun.

- **Skripte und Installer** – Auto-Capture wählt die letzten 50 Nachrichten nach Zeit statt nach Dateiname. Die Neo-Migration ordnet alte Episoden, Träume und Graph-Kanten zeitlich ein und übernimmt alle Fassungen, sodass aktuelle Episoden im Recall bleiben. Skripte mit Gateway-Prüfung verweigern `--apply` auch bei einem `openclaw`-Prozess, der seinen Befehl nicht zeigt, und nennen dessen PID; `openclaw gateway stop && node …` funktioniert auf allen Plattformen. Unbekannte, unvollständige und leere Argumente führen zum Abbruch statt zu einem Lauf am Standard-Store oder ohne Grenze. `cleanup-vault-missing-tasks` findet Workspaces über die Host-Config und endet mit 1, wenn ein Vault fehlt. Das Shell-Restore erhält Links im Vault auch mit dem `cp` von macOS. Ein hart beendeter Installer-Rollback meldet den Speicher nicht mehr als unverändert.

- **Reminder und Dashboard** – Ohne Entscheidungsmodell gehen Bitten wie „Remind me tomorrow to cancel Netflix“ nicht mehr verloren. Weitere übliche Formulierungen („Freitag 9 Uhr Wecker“) führen zu einer Rückfrage, ebenso Bitten mit einer Bedingung („Wenn es regnet, erinnere mich in 10 Minuten …“) oder einem weiteren Satz dahinter („Abbrechen“, „Hab ich schon gemacht“). Eindeutige Aufträge oder Fragen mit einer Dauer („Erklär mir das in 5 Minuten“, „Was passiert, wenn der Akku in 10 Minuten leer ist?“) und der Text hinter solchen Aufträgen („Übersetze: Ich komme in 10 Minuten“) werden nicht mehr als Plan gespeichert. Eine eigene Aussage dahinter („…, Meeting in 10 Minuten“) bleibt ein Termin, eine Bitte dahinter („… und schreib mir in 10 Minuten“) führt zur Rückfrage. Im Dashboard erscheinen unbekannte Werte in den Trendlinien nicht mehr als 0, und der Backfill-Balken zeigt keinen erfundenen Fortschritt. Die Knöpfe der Medienkarte werden beim Tippen frei, ein abgebrochener Embedding-Umzug gilt nicht mehr als Fehler, und weitere Bezeichnungen der deutschen App sind übersetzt. Eine Rückfrage zum Reminder bleibt beantwortbar, wenn Telegram den Versand nicht eindeutig bestätigt; bisher wurde sie verworfen. Die Live-Leiste zeigt „pausiert“ dauerhaft an.

- **Stimmung und Text** – Neutrale Nachrichten verändern die Stimmung nicht mehr, wenn Tier 3 aus ist, und werden ohne Gefühlswerte gespeichert. Ältere neutrale Erinnerungen bevorzugt der Recall nicht mehr. Kurze Texte zählen in der einfachen Stimmungserkennung jedes Gefühlswort einmal. Ein beim Kürzen zerschnittenes Emoji führt bei Sprachmodell, Embedding, Reranker und Entscheidungsmodell nicht mehr zu HTTP 400, was unter anderem leichte Träume verhindern konnte. Die Tageskonsolidierung und `episodes-rebuild` überschreiben keinen Stand mehr, den ein anderer Vorgang geschrieben hat, während sie auf die Sperre warteten.

- **Recall-Hinweise** – Bei zusammengelegten Nachrichten nennt die Marke den überholten oder widersprochenen Teil. Als ganz überholt gilt ein Eintrag nur, wenn alle Teile ersetzt sind, und nur dann wird er gekürzt. Semantic Lens liest ihre Kandidaten in einer Abfrage und behält bei Zeitüberschreitung die schon geprüften Treffer. Skill-Vorschläge, Start-Hinweis, offene Fäden, Traum-Echo und Gesprächs-Reaktivierung gelten erst als gezeigt, wenn sie im fertigen Prompt stehen. Im Decision Trace behalten markierte Einträge Quelle und Punktzahl, und Rückfälle der Speichersuche stehen im Debug-Log. Die Zugriffsprüfung löst Workspace-Pfade nicht mehr für jede Erinnerung neu auf. Die Relevanzschwelle für Graph-Treffer (`graphHydrationRelevanceThreshold`) und die Drift-Sperre beim Auflösen von Konflikten waren bei gespeicherten Vektoren wirkungslos und greifen jetzt.

- **Zeitangaben im Prompt** – `<time-context>` nennt die eingestellte `timezone` statt immer Europe/Zurich. Kurze Nachrichten und Turns ohne Auto-Recall bekommen dieselben Zeitangaben und Hinweise wie alle anderen und folgen der Erlebnisstufe. Sind Auto-Recall, `neo`, `schicht15` und `gc` alle aus, entfallen sie weiterhin.

- **Recall mit mehreren Embedding-Modellen** – Das Zeitbudget für die Anfrage-Embeddings (400 ms) und den gemeinsamen Reranker (höchstens 600 ms) zählt ab Beginn des jeweiligen Schritts. Bisher wurden Warteschlange, Vorlauf und Vektorsuche abgezogen, sodass Treffer des zweiten Modells und der Reranker meist ausfielen. Reicht die Zeit bis zur Recall-Frist nicht, bleibt die Reihenfolge der Zusammenführung. Mit nur einem Modell ändert sich nichts. Ein abgebrochener Recall bettet `KNOWLEDGE.md` nicht mehr abschnittsweise weiter ein.

- **Wiki, Suche und Vorschläge** – `/wiki` zeigt bei vielen Treffern zuerst den Eintrag mit dem gesuchten Namen und dann die ähnlichsten, sagt, wenn weitere passen, und hält den Gateway bei großen Wikis kürzer auf. `/memory` versteht englische Monatsnamen und Einleitungen sowie deutsche Gefühlsnamen. Die englische Hilfe zu `/correct` nennt den Pfeil `->`. Die Liste der Skill-Vorschläge zählt unabhängige Belege.

- **Medien und Embedding-Dienst** – Bricht ein anderer Prozess eine Anfrage an den gemeinsamen Embedding-Dienst ab, während die Antwort läuft, beendet das den Gateway nicht mehr (betraf lokale Embeddings). Hartes Löschen von Medien meldet nicht mehr fälschlich „nicht vollständig gelöscht“, wenn ein kurzer Text in einem anderen Eintrag vorkommt oder dasselbe Bild inzwischen erneut gesendet wurde. Temporäre Dateien eines Absturzes laufen mit dem Medien-Archiv ab.

- **Review-Karten und Vault-Abgleich** – Zusammengesetzte Emojis (Berufe, Familien, Flaggen) bleiben auf Review-Karten und in der Vorschau von `/correct` lesbar und werden nicht mehr über zwei Seiten getrennt. Andere unsichtbare Zeichen erscheinen auf Karten weiter als `\u…`. Der Vault-Abgleich schreibt seine Zustandsdatei nur noch bei Änderungen statt alle fünf Sekunden. Ein pausierter Vault ohne Freigabe wird im Log nicht mehr als wieder aufgenommen gemeldet.

- **Feature-Crons und Installer** – Der Standardagent bekommt Critical Push und Afterthought jetzt auch ohne eigene Bindung, wenn das Telegram-Standardkonto ein privates `defaultTo` hat und kein anderer Agent diesen Chat beantwortet. `--legacy-host-cron` trägt den tatsächlichen Node-Pfad ein und schreibt das Log nach `logs/` im OpenClaw-Ordner. Bisher startete der Job nicht, wenn Node woanders lag oder `/tmp/openclaw` fehlte. Einen älteren Eintrag ändert der Installer nicht, er nennt die neue Zeile. Unbekannte Optionen wie `-dry-run` und ein zweites Ziel brechen ihn ab, bevor er etwas ändert. Der Deploy liefert auch die Module von `build-code-index` und des AGENTS.md-Patchers aus. Das Cron-Setup schaltet einen unveränderten alten Installer-Job ab, wenn dieselbe Aufgabe desselben Agenten schon unter dem heutigen Namen läuft. Ein Setup-Lauf bei ausgeschaltetem oder nicht eingerichtetem Plugin gilt nicht mehr als erledigt; nach dem Einschalten legt der nächste Gateway-Start die Crons an. Fehlt ein Zustellziel, nennt das Setup Befehle, die OpenClaw kennt. Findet der Installer mehrere Obsidian-Vaults, gilt die angezeigte Nummer; bisher landete sie als Pfad in der Konfiguration. Einen relativen Pfad fragt er erneut ab. Beim Ändern des Vaults behält der Installer die Regeln eines Agenten auch bei anderer Schreibweise des Namens und lässt weitere Vaults sowie die Einträge anderer Agenten stehen. Mehrere Agenten können denselben Obsidian-Vault nutzen; bisher startete das Plugin mit einer solchen Konfiguration nicht, obwohl der Installer sie selbst schrieb. Er prüft die Konfiguration jetzt vor dem Schreiben. Wählt man für einen Agenten, dessen Workspace-Ordner sein Vault war, einen gemeinsamen oder anderen Vault, trägt der Installer die bisherige Workspace-ID in `neo.workspaces` ein, damit geteilte Karten, Freigaben und Abschaltungen gültig bleiben. Fehlt der Eintrag bei einem gemeinsamen Vault, weist das Plugin beim Start darauf hin.

- **Notizen beendeter Erinnerungen im Vault** – Wird eine Erinnerung gelöscht, korrigiert oder zusammengeführt oder nach ihrem Ablauf von der Bereinigung archiviert, wandert ihre Notiz aus `plur1bus/memories/` ins Archiv außerhalb des Vaults. Voraussetzung ist die bestätigte Schreibfreigabe. Das gilt auch für Notizen aus 7.29.3 und ohne `watch`; dann räumt der Nachtlauf auf. Von dir bearbeitete Notizen bleiben liegen und stehen als Konflikt im Log; auch eine geänderte Kategorie, Wichtigkeit, Sichtbarkeit oder Erstellzeit im Kopf gilt als Bearbeitung. Notizen zu Erinnerungen, die schon vor dem Update weg waren, bleiben ebenfalls; `/plur1bus obsidian doctor` nennt ihre Zahl. Dashboards werden nur noch bei geänderten Inhalten geschrieben, die Zeile „Last updated“ zeigt den Zeitpunkt der letzten Änderung. Die Bridge legt keine Kopien von Notiztexten mehr in `candidates.jsonl` ab und schreibt kein `sync-log.jsonl` mehr. Vorhandene Dateien nennt der Doctor, sie können gelöscht werden. Rückfragen zu Zusammenführungen und Modelländerungen erscheinen jetzt auch in privaten Slack-Chats.

- **Erinnerungen, die nicht in den Vault gehören** – Der nächtliche Link-Lauf schrieb auch offene Critical-Karten, bestrittene Aussagen und Karten einer Person oder eines anderen Workspace in den Vault. Für Dashboard-Lauf, Nachtlauf, Befehl und Skript gilt jetzt dieselbe Regel, auch für Link-Ziele. Schon geschriebene Notizen dieser Art bleiben liegen, `/plur1bus obsidian doctor` zählt sie (`withheld_memory_mirrors`).

- **Nächtliche Verknüpfungen** – Der Aufbau der semantischen Verknüpfungen lief bei großen Agenten in die Frist von 540 s und veröffentlichte deshalb nie einen Semantic-Lens-Index. Er berechnet die Nachbarn jetzt in gemeinsamen Durchläufen statt mit einer Datenbanksuche je Erinnerung, hört rechtzeitig auf und setzt in der nächsten Nacht fort. Ein zweiter gleichzeitiger Lauf für denselben Agenten wird übersprungen. Teilen sich mehrere Agenten einen Vault, behalten `/plur1bus obsidian semantic-discovery confirm` und der Nachtlauf die Verknüpfungen der anderen, und nach dem Befehl berechnet der Nachtlauf unveränderte Erinnerungen nicht mehr neu. Auch der REM-Traum kommt ohne einzelne Suchen aus, und die Erkennung wichtiger Fakten endet so früh, dass ihre Meldungen noch zugestellt werden. `/plur1bus obsidian semantic-discovery` funktioniert auch bei großen Beständen: Die Vorschau blockiert den Gateway nicht mehr sekundenlang und bearbeitet fällige Karten zuerst; was nicht in drei Minuten passt, meldet sie als `deferred`. Die Bestätigung überspringt Karten, die sich seit der Vorschau geändert haben (`changed`). Der Nachtlauf sucht neue Nachbarn, wenn verlinkte Erinnerungen nicht mehr aktiv sind, und entfernt eigene veraltete Einträge aus dem Link-Index. Er schreibt jetzt für jede geprüfte Erinnerung die Obsidian-Notiz. Bisher waren es höchstens 200 je Block von 500, der Rest bekam nie eine. Reicht die Zeit nicht, geht es in der nächsten Nacht weiter.

- **Nachtjobs und gemeinsamer Speicher** – Der gemeinsame Speicher und benannte Namespaces funktionieren auch unter Linux, wenn der Pfad zum Store über einen Link führt, etwa bei `~/.openclaw` auf einer anderen Platte. Links innerhalb des Stores bleiben gesperrt, und der Status nennt den Grund, solange der gemeinsame Speicher verweigert wird. Nach dessen Reparatur klappen Teilen und Annehmen unter Linux ohne Neustart, und ein Vorschlag gilt bei verweigertem Speicher nicht mehr als überholt. Teilen funktioniert auch bei Agenten, deren Speichertabelle aus einer älteren Version stammt; bisher scheiterte es dort immer mit „memory write failed“, und `migrate-legacy-shared` lehnte jede Zeile mit `invalid_expiry` ab. Scheitert bei `consolidate-daily` oder `rem-dream` ein Bereich, laufen die übrigen und die Wartung trotzdem; der Lauf gilt weiter als fehlgeschlagen. Eine volle Nachbearbeitungs-Warteschlange bricht nicht mehr mit ENOENT ab. Der Wochenbericht der Konsolidierung zählt auch Löschungen, Zusammenführungen und Konflikte über die Woche zusammen, und ein ganz gescheiterter Skill-Miner-Lauf nennt seinen Grund. Die Ausgabe der geplanten Jobs nennt den Grund auch, wenn ein Lauf ausfällt, etwa `circuit_open` nach drei Läufen am Tag oder `busy` bei belegter Tabelle.

- **Sprache und Skills im Chat** – Mit gesetztem `language` antworten Chat-Befehle, Wiki, Skill-Karten, Ablehnungen und Längenfehler in dieser Sprache. Ohne Eintrag bleiben Chat-Antworten englisch, die Obsidian- und Review-Befehle, Karten und Jobs deutsch. Auch Critical Push, seine Knöpfe und `/modus` folgen der Einstellung, bereits verschickte Karten bleiben bedienbar. Fehlermeldungen und Ablehnungen der Obsidian-Befehle erscheinen in derselben Sprache wie deren übrige Antworten. `/state`, `/forget`, `/correct`, `/speaker` und `/wiki` mischen nicht mehr Deutsch und Englisch. `/plur1bus persona` funktioniert wieder im Chat. Ein Skill-Vorschlag, dessen Entwurf in OpenClaw schon erledigt ist, lässt sich ablehnen und bleibt nicht mehr offen. Der Skill-Miner verwirft neue Skills mit leerem `targetSkillName` nicht mehr. Zurückgezogene Skills entstehen auch nach einer Erweiterung nicht unter anderem Namen neu. Freigaben nennen den richtigen Speicherort. Mit `skillMiner.hostSync` arbeiten Gleichlauf, Wiederherstellen und fremde Entwürfe im Dashboard wieder. Zu lange Adressen und Modellnamen lehnt das Dashboard ab, statt sie gekürzt zu speichern. Zwei Einträge desselben Agenten sperren andere Agenten nicht mehr.

- **Falsche Eingaben in Befehlen** – `/plur1bus migrate-legacy-shared` erklärt bei einer falschen Option seine Verwendung, statt mit „Command failed“ abzubrechen. Einen schon vergebenen Berichtsnamen lehnt es ab, bevor Erinnerungen geteilt werden; vorher brach es erst danach ab, Zähler und Fortsetzungs-Token waren verloren. Lässt sich der Bericht am Ende nicht schreiben, enthält die Antwort beides trotzdem. `/plur1bus workspace enable|disable` verlangt die Revision; ohne Angabe schaltete `disable` das Gedächtnis eines nie umgeschalteten Workspace sofort ab. Bei einer falschen Revision nennt die Antwort den aktuellen Stand. Leere Werte für `--expected-revision` und `--grace-days` gelten auf der Kommandozeile nicht mehr als 0. `/plur1bus migrate-legacy-shared --apply` bleibt nicht mehr an einer doppelt vorkommenden ID hängen, sondern nennt sie als `ambiguous_memory_id` und teilt die übrigen.

- **Erfassung und ausgeglichene Stimmung** – Übergroße Nachrichten werden nicht mehr ein zweites Mal gespeichert, wenn ihre Kürzung oder Zusammenfassung beim nächsten Turn anders ausfällt; die Capture erkennt sie am Hash des vollständigen Originaltexts, auch wenn zwei lange Nachrichten gleich beginnen. Der Hash steht in der neuen Spalte `sourceTextHash`, die beim Öffnen ergänzt wird; vorhandene Zeilen bleiben unverändert. Eine lange Nachricht, die beim Update noch im Gesprächsverlauf steht, kann deshalb einmal zusätzlich gespeichert werden. Gelöschte, korrigierte oder archivierte Erinnerungen kommen nicht mehr aus dem Verlauf zurück, wenn der Nachricht die ID fehlt. Wer dasselbe später noch einmal sagt, wird wieder gespeichert; eine Sperre durch `/forget` gilt weiter. Nachrichten, deren ID erst nach dem Speichern feststeht, etwa nach einem Gateway-Neustart, entstehen im nächsten Turn nicht mehr doppelt. Eine ausgeglichene Stimmung gilt nicht mehr als Freude: Träume, `/state`, Muster und Overlays bekommen „neutral“, und „einsam“ heißt nicht mehr „einsam und fröhlich“. Der Grundton im Chat bleibt, wie er war. Erinnerungen ohne Gefühlswerte lösen keine Overlays mehr aus. Episoden und `/state` kennen Ekel, und bei Trauer, Angst oder Ekel taucht kein freudiges Muster mehr auf. Der Leichtschlaf behält Zahlen, Datumsangaben und Minuszeichen am Anfang einer Erkenntnis. Träume, Episoden, Overlays und Stimmprofil schneiden kein Emoji mehr durch, und lange Traum-Echos behalten ihr Satzende. REM-Muster ohne Personen werden in der Folgewoche wiedererkannt.

- **Zusammenführung durch ein Modell** – Der neue Text muss Vergangenheit, Nutzung und Vorliebe erhalten, auch wenn nur eine der beiden Erinnerungen sie nennt. Aus „nutzt React“ wird nicht mehr „bevorzugt React“. Sonst bleiben beide Erinnerungen getrennt.

- **Re-Embedding und Medien** – Der Plan prüft alle Tabellen auf doppelte IDs und lehnt vor dem ersten bezahlten Aufruf ab. Die Meldung nennt die erste betroffene Tabelle, bis zu zwei IDs, bei mehr davon die Gesamtzahl, und verweist auf `scripts/dedupe-memory-ids.mjs`. Sicherungsordner wie `main.bak-20260804` im Store verhindern die Planung nicht mehr, der Plan nennt sie unter `skippedPartitions`. Eine Kopie, die ihre Laufzeit von 24 Stunden erreicht, bleibt fortsetzbar. Fällt der Embedding-Anbieter aus (408, 429, 5xx, Verbindungs- oder Zeitfehler), wartet sie und hält danach fortsetzbar an, bei aufgebrauchtem Guthaben sofort; bisher endete sie nach wenigen Sekunden als gescheitert, und alles schon Eingebettete war verloren. Das gilt auch bei Anbietern, die keine Batches annehmen. Der Rückweg auf die vorherige Generation behält alle Löschungen seit dem Umschalten, auch in Workspace- und Nutzer-Erinnerungen. Lassen sie sich nicht nachholen, wird nichts zurückgeschaltet. Auch ein `/forget`, das nach dem Löschen abgebrochen ist, zählt dabei und beim Restore als Löschung. Kann der Restore das nicht mehr prüfen, bleibt die Karte gelöscht, und er nennt ihre ID. Wer mit 7.29.3 oder früher schon zurückgeschaltet hat, holt sie mit `scripts/reapply-tombstones.mjs --apply` nach. `resume` läuft nach einem Absturz mitten im Batch weiter, statt mit „target row conflict“ zu enden. Zwei gleichzeitige Aktionen im Medien-Re-Embedding trennen Status und laufende Kopie nicht mehr. Nach dem Verwerfen eines abgebrochenen Medienlaufs bietet die Karte wieder Rückweg, Gegen-Migration und Verwerfen der alten Generation an, und die Listen zurückgebliebener Medien überstehen einen Stromausfall. Gekürzte Bildbeschreibungen und Transkripte enden nicht mehr mit einem halben Zeichen, und Anfragen über den Host enthalten auch bei Ollama und dem ChatGPT-Backend keine halben Zeichen mehr. Scheitert das Laden eines lokalen Modells während eines Hot-Reloads, bleibt es nicht mehr bis zum Neustart gesperrt, und Teildateien abgebrochener Modell-Downloads werden beim nächsten Download derselben Datei entfernt, sobald sie älter als eine Stunde sind. Eine laufende Kopie übersteht neue Spalten im Speicher, ohne fertige Zeilen erneut zu bezahlen. Nimmt der Anbieter Texte nur einzeln an, bleiben gelieferte Vektoren bei einer Unterbrechung erhalten, auch bei Medien. `/plur1bus media reconcile` erkennt den Besitzer im Direktchat, auch wenn der Kanal nur ein benanntes Konto hat, und nennt, was eingereiht und warum etwas übersprungen wurde. In abgeschalteten Workspaces ruht die Medienverarbeitung. Eine doppelte Bildzeile oder ein kurzer Lese- oder Schreibfehler hält Bildbeschreibungen nicht mehr an und löscht keine Aufträge. Eine fertige Beschreibung, die sich nicht speichern ließ, wird ohne neue Anfrage an das Modell gespeichert, solange der Prozess läuft. `maxAudioSeconds` gilt bei MP3, WAV und FLAC auch ohne ffmpeg. Eine volle Platte oder ein anderer vorübergehender Dateifehler beendet ein Re-Embedding nicht mehr: Der Lauf hält mit `target_access_failed`, `source_read_failed` oder `state_access_failed` an, und `run` setzt ihn fort, ohne fertige Zeilen neu zu bezahlen. Fällt eine beschädigte Kopie erst beim Umschalten auf, endet der Lauf mit `target_damaged`, statt immer wieder zum Wiederholen aufzufordern.

- **Wartungsskripte** – `reembed-clean --apply` beschädigt den Index auf `id` nicht mehr; bisher konnten danach alle Abfragen über die ID scheitern (Abhilfe in `docs/configuration.md`). Skripte für alle Agenten überspringen Sicherungsordner neben den Agenten und nennen sie, statt mitten im Lauf abzubrechen, und eine alte Tabelle ohne Schutzspalten hält `backfill-manual-core-markers` nicht mehr für die übrigen auf. Der Provider-Wizard bietet das lokal nicht ladbare Modell `mxbai-rerank-base-v2` nicht mehr an. Der Installer hält Sicherungsordner wie `main.bak-20260804` nicht mehr für Agenten und warnt ihretwegen nicht mehr vor einer falschen Dimension. Er vergleicht mit der Dimension, die das Plugin wirklich nutzt, auch wenn in der Config noch ein `local`-Block eines früheren Anbieters steht. Edge- und Piper-Stimmen entfernen Denkblöcke nach derselben Regel wie ElevenLabs. Die Antwort hinter einem Block geht nicht mehr verloren, und `<think>`, `<analysis>` und (bei ElevenLabs) `<extended-thinking>` werden nicht mehr vorgelesen. `list-voices` nennt die richtigen Edge-Stimmen. `dedupe-memory-ids` nennt auch mehrfache IDs, die kein Paar aus zwei aktiven Zeilen sind, etwa eine aktive neben einer archivierten Zeile, mit Status, statt „keine Duplikate“ zu melden; `reembed-clean` und `importance-backfill` verweisen entsprechend darauf. `maintain-lancedb --apply` legt je Lauf einen eigenen Sicherungsordner an, vorher überschrieben sich zwei Läufe in derselben Minute, und protokolliert Gelöschtes auch, wenn eine spätere Tabelle scheitert. `group-speaker-backfill` bricht nicht mehr ab, wenn der Text einer schon zugeordneten Zeile nur in Ereignissen ohne Absenderdaten vorkommt. `verify-workspace-writer` liest eine `openclaw.json` mit Kommentaren und beachtet `--openclaw-home` auch bei gesetztem `OPENCLAW_STATE_DIR`.

- **Neo-Index und Wartungsskripte** – `build-neo-candidate-index --rebuild` behält Kandidaten, deren Journalzeile schon archiviert ist, samt Vektor. `reembed-clean --apply` bricht bei doppelten IDs ab, bevor es schreibt oder einen bezahlten Aufruf macht. `knowledge-align --allow-running-gateway --apply` lehnt Workspaces der laufenden Installation ab und schreibt `run-state.json` unter der gemeinsamen Sperre.

- **Chat-Befehle** – In einem ausgeschalteten Workspace lesen und ändern `/memory`, `/wiki`, `/forget`, `/correct`, `/mf`, `/share` und die Critical-Knöpfe keine Erinnerungen mehr; Status, Doctor und State bleiben erreichbar. In Gruppen und in Direktchats fremder Personen gelten für Chat-Befehle dieselben Herkunftsregeln wie für `memory_recall`: Zurückgehaltene Treffer werden gezählt, aber nicht gezeigt. Auch `curation drop-injected`, `obsidian links suggest` und die Overlay-Ansichten zeigen in Gruppen keine Texte aus anderen Chats mehr. `/forget` und `/correct` nehmen die ID einer Erinnerung, `/forget` auch die eines Mediums; konnten Medien gerade nicht geprüft werden, sagt die Antwort das. Steht hinter der ID weiterer Text, nennt die Antwort die erwartete Form. Besteht von einer gelöschten oder geänderten Erinnerung noch eine geteilte Kopie, nennen `/forget`, `/correct` und `memory_forget` sie samt Befehl. Filter wirken auch vor dem Suchwort, `/state` antwortet durchgehend in der eingestellten Sprache, und ein bestätigter Skill hängt nicht mehr an einem gelöschten Beleg. Der Hinweis auf die Feature-Crons verschwindet auch nach einem Setup von Hand, und das Dashboard findet den GC-Bericht bei jedem Agenten, auch ohne eingetragenen Workspace. Abgelehnte Aktionen, etwa weil ein Modell noch nicht geladen ist, tragen dort keine grüne Marke mehr. Der Critical Push erkennt den Typ auch, wenn das Modell Satzzeichen anhängt. Ein nicht lesbarer Speicher erscheint als Fehler statt als „nicht gefunden“. `/correct` übernimmt nach einer ID den ganzen neuen Text und fragt nach, wenn bei mehreren „zu“ oder Pfeilen unklar ist, wo der neue Text beginnt. Während einer Umschaltung melden Obsidian-, Review- und Medien-Befehle den richtigen Grund, und `/state` zeigt einen abgeschalteten Workspace, einen nicht lesbaren Speicher und eine laufende Umschaltung. `/speaker`, `/enable` und `/disable` melden einen Fehler im Chat. `/plur1bus embeddings` nennt die offenen Einträge der Embedding-Warteschlange statt eines festen Textes.

- **Hinweise und Embedding-Cache** – Der Hinweis auf ungeprüfte Entscheidungskonflikte zählt nur noch Konflikte, die noch niemand beurteilt hat. Bisher blieb er nach dem ersten 30 Tage alten Konflikt dauerhaft im Prompt, auch wenn der Konflikt aufgelöst oder das Log gelöscht war. Vorhandene Zähler berichtigt die nächste tägliche Konsolidierung. Ruhezeit und Mindestabstand proaktiver Hinweise wirken im Job jetzt überhaupt; bisher galt jedes Muster bei jedem Lauf als neu. Die Ruhezeit richtet sich nach `timezone`, ohne Eintrag gilt die Systemzeit. Die Dateien des Embedding-Caches sind nur noch für den Besitzer lesbar, auch schon vorhandene. Proaktive Hinweise erkennen ein Thema auch dann wieder, wenn eine neue Nachricht dazukommt.

- **Besitzer in Direktchats** – PLUR1BUS liest den Besitzer jetzt auch bei Matrix (`dm.allowFrom`), Tlon (`ownerShip`, `dmAllowlist`) und Synology Chat (`allowedUserIds`). Hat ein Konto keine eigene Freigabeliste, gilt je Kanal dieselbe Reihenfolge wie in OpenClaw. `SMS_ALLOWED_USERS` und `SYNOLOGY_ALLOWED_USER_IDS` zählen, wenn die Konfiguration keine Liste nennt. Auch ein Konto ohne Eintrag unter `accounts` findet seinen Besitzer, etwa ein Telegram-Konto, das nur in einer Bindung steht. In solchen Direktchats halten `/memory` und `/wiki` anderen zugelassenen Personen Vertrauliches aus fremden Chats jetzt vor. Es zählt die geprüfte ID des Absenders, auch mit `session.identityLinks`, bei Google Chat und IRC. Ein Name oder IRC-Nick ohne Host passt auf niemanden: `/memory`, `/wiki` und die Auswahllisten von `/forget` und `/correct` halten dann jedem vertrauliche und noch nicht eingestufte Erinnerungen aus anderen Chats vor, bis die ID in `recall.contextWeighting.owners` steht.

- **Vergessen mit Medium** – Vorschau und Antwort von `/forget` nennen, was mit dem Medium derselben Nachricht geschieht. Es bleibt, solange es noch eine andere Erinnerung aus dieser Nachricht gibt, auch eine mit `/correct` geänderte oder zusammengeführte, und geht mit der letzten. Bisher löschte schon die erste das Foto, ohne Hinweis. Steht das Medium noch in der Warteschlange, wird es dort entfernt. `memory_forget` nimmt es jetzt ebenso mit. Lässt sich das Medium gerade nicht prüfen oder löschen, holt das Aufräumen es nach. Fehlt nach einem `/forget` nur der Eintrag im Löschprotokoll, trägt ihn ein zweites `/forget` mit derselben ID nach. `media delete --with-text` findet auch den korrigierten Text und nennt unter `forgottenText`, wie viele weitere Medien dabei gelöscht wurden und welche bleiben.

- **Gemeinsamer Obsidian-Vault** – Teilen sich mehrere Agenten einen Vault, lassen Chat-Antworten wie `obsidian links suggest` die Datensätze anderer Agenten weg. `withheld` nennt die Zahl der weggelassenen Einträge, die Notizen im Vault bleiben vollständig. Bis 7.29.3 stand in den Vault-Dateien zu Aussagen eines Nutzers immer `agentId: main`. Hat ein Agent den Vault allein und nennt dort kein Datensatz einen anderen Agenten, zählen diese Dateien jetzt zu ihm. In einem gemeinsamen oder früher gemeinsamen Vault ist ihr Besitzer nicht mehr feststellbar. Chat-Antworten nennen sie einem Agenten dort nur, solange die Aussage zu seinen neuesten 500 gehört. Sonst zählen sie unter `withheld`, auch bei `main`. Hat schon ein anderer Agent eine Aufgabe angelegt, übernimmt die Abendprüfung sie unverändert. Abend- und Paketkonfliktberichte tragen dort den Agenten im Dateinamen. `init workspaces` behält dort die vorhandenen `.obsidian`-Einstellungen.

- **Auswahl des Vaults** – Ein Agent mit genau einem Vault benutzt ihn auch dann, wenn `neo.workspaces` seinem Arbeitsordner eine andere ID gibt. Passt bei mehreren Vaults keiner eindeutig, nennt der Chat die Einträge, statt im Arbeitsordner zu arbeiten. `vault-confirm prepare` zeigt dem Besitzer im Direktchat den Ordner. In einem abgeschalteten Workspace schreibt der Hintergrunddienst nichts mehr in den Vault und gleicht keine Notizen ab. Spiegel gelöschter Erinnerungen räumt er weiter auf.

- **Sprecher, Vorschläge und Logs** – Die Sprecher-Erkennung hält nach einer Anrede nur noch ein großgeschriebenes Wort für einen Namen, das keine Anrede ist. „Danke für den Kuchen“ schlägt nicht mehr „für“ vor, „Guten Tag Frau Meier“ nicht mehr „Frau“. Falsche offene Vorschläge früherer Versionen blockieren den richtigen Namen nicht mehr. Lässt sich ein Ordner mit Änderungsvorschlägen nicht lesen, zählt `proposals.list` ihn in `unreadable`; ist die ganze Ablage nicht lesbar, meldet der Aufruf `storage` statt einer leeren Liste. Dauert der Bau eines Vektor- oder Volltextindex länger als die Frist und gelingt trotzdem, meldet das Log keinen Fehlschlag mehr, außer beim nächtlichen Volltextindex je Agent. Weitere Debug- und Warnmeldungen enthalten keinen freien Fehlertext mehr, nur Fehlerart, Fehlercode, Länge und Prüfwert. Adressen aus dem Fehlertext stehen ohne Pfad und Zugangsdaten dabei.

Für die Morgen-Karten gelten zusätzlich folgende Änderungen.

- **Vorschau** – Nur bei gespeicherten Paketen mit zulässigen offenen Vorschlägen mit niedrigem Risiko erscheint der Übernahmehinweis mit Paket-ID.
- **Discord-Knöpfe** – Die Karte nennt die eigene Frist des Hosts von standardmäßig 30 Minuten und höchstens 24 Stunden. Danach bleibt die Textreferenz für die gültige Karte nutzbar.
- **Cron** – Widersprüchliche Jobs ohne gültiges Ziel oder unter einem anderen Agenten sperren die private Cron-Ausführung fail-closed. Die Karte enthält auch Wartungsfehler und Systemhinweise. Stille Läufe melden verweigerte Schreibfreigaben als Fehler.
- **Discord** – Mit aktiver Progress-Vorschau entfallen Karte und Vormerkung. Bei einem Versandfehler bleibt die Vormerkung erhalten. Auch verspätete Bestätigungen zählen. Die Karte benötigt `per-channel-peer` oder `per-account-channel-peer`. Bei anderen Einstellungen warnt PLUR1BUS einmal.
- **Webchat und App** – Der Morgen-Cron bereitet das Paket still vor. Im Webchat entfällt die Karte, da weitere Sitzungsteilnehmer sie sehen könnten und der Host dort keinen Review-Befehl anbietet.
- **Dispatcher** – Bei ausgeschalteten Morgen-Knöpfen ignoriert der Dispatcher Morgen-Referenzen mit `m`-Präfix auch bei aktiven Merge- und Modellknöpfen.

## [7.29.3] — 2026-12-15

### Behoben

- **Merge-Vorschläge** – PLUR1BUS schlägt nur noch vor, zwei Nutzernachrichten zusammenzuführen. Bei Agentenantworten kommen ausschließlich identische Duplikate für die Archivierung infrage. Gemischte oder unbekannte Rollen bleiben getrennt. Auch offene Vorschläge werden vor der Übernahme geprüft.
- **Review-Karten** – Die Vorschau kennzeichnet beide Quellen als Nutzer, Agent oder unbekannt. Reine Ähnlichkeitshinweise bleiben per Befehl einsehbar und lösen keine Rückfragen mehr aus. Bei älteren Karten kann eine erneute Vorschau erforderlich sein.
- **Speichern** – Die Erfassung unterscheidet Nutzer und Agent auch bei gleichem Wortlaut. `memory_store` führt manuelle Einträge nicht mit erfassten Nachrichten zusammen.

## [7.29.2-hermes.1] — 2026-12-14

- **Medien einrichten** – Desktop und Dashboard zeigen fehlende Voraussetzungen direkt am jeweiligen Schalter. Beim Einschalten können alle noch fehlenden Werte zusammen geprüft und gespeichert werden. Bestehende Einstellungen bleiben erhalten.
- **Lokale Suche** – Nach Bestätigung lädt die Oberfläche das geprüfte EmbeddingGemma-2-Modell und bei Bedarf das passende LiteRT-LM-SDK. Ein vorbereiteter Dienst lässt sich aus der Oberfläche starten und wird bei Bedarf von einer angeforderten Medienoperation gestartet. Der Textanbieter bleibt unverändert.
- **Schwellen kalibrieren** – Ein ausgewählter Suchtreffer liefert einen Vorschlag für die Mindestähnlichkeit des Formats und die relative Schwelle für beide Formate. Erst nach Bestätigung werden diese beiden Werte im aktiven Profil gespeichert.

## [7.29.2-hermes.0] — 2026-12-14

- **Chat-Trennung** – Hermes bestimmt die Sitzung beim Speichern. Duplikate, Widersprüche und Zusammenführungen berücksichtigen die Herkunft der Karten. Fehlermeldungen enthalten keine Kartentexte oder Modellbegründungen.
- **Wiederholungen** – Fehlgeschlagene Speichervorgänge bleiben ihrem Chat zugeordnet. Ältere Einträge mit unklarer Herkunft bleiben zur Prüfung in der Warteschlange.
- **Telegram** – „Übernehmen“ und „Verwerfen“ bleiben nach einem Verbindungswechsel erreichbar. Ein Profilwechsel sperrt veraltete Zuordnungen. Offene Hermes-Karten behalten ihre ursprüngliche Frist.
- [Änderungen seit 7.29.0 und Grenzen der Host-Anbindung](docs/audits/hermes-7.29.2-coverage.md)

## [7.29.2] — 2026-12-14

### Behoben

- **Telegram-Reviews** – Die Knöpfe „Übernehmen“ und „Verwerfen“ erreichen wieder die Review-Prüfung. Das Plugin registriert `plurr` nur einmal. Neue Erinnerungsfragen verwenden `plurq`.
- **Bereits versandte Karten** – Offene Erinnerungsfragen mit dem alten Präfix werden anhand ihres Aktionscodes an die bisherige Berechtigungsprüfung weitergereicht. Die Gültigkeitsfristen bleiben unverändert. Fehlgeschlagene Klicks werden nicht automatisch nachgeholt.

## [7.29.1] — 2026-12-14

### Behoben / Sicherheit

- **`memory_store`** gibt bei Duplikaten und Zusammenführungen keinen vorhandenen Kartentext mehr aus. Die Entscheidungsspur enthält keine Freitextbegründung des Merge-Modells mehr.
- **Chat-Trennung** – Beide Speicherwege übernehmen den Sitzungsschlüssel aus dem Host. Bei Chat-Aufrufen bleiben Karten aus anderen Sitzungen und Altkarten ohne eindeutige Zuordnung von der Duplikat-, Merge- und Konfliktprüfung ausgeschlossen. Gleiche Inhalte können deshalb in mehreren Chats getrennt gespeichert werden.
- **Zusammenführungen** – Vor dem Ersetzen der ursprünglichen Karte wird die Sitzungszuordnung erneut geprüft. Bestehende Karten werden beim Update nicht geändert.

## [7.29.0-hermes.0] — 2026-12-14

- **Gateway** – Eine abgewiesene Nachricht öffnet keinen PLUR1BUS-Speicher. Laufende Schreibvorgänge blockieren beim Öffnen oder Beenden des Hintergrunddienstes die Nachrichtenverarbeitung nicht mehr.
- **Freigaben** – Private Vorschauen für Zusammenführungen, `memory_forget` und `knowledge_update` mit einmaligen Bestätigungen. Desktop und Dashboard bieten zwei getrennte Versandschalter je Profil. Offene Vorschläge verfallen nach 24 Stunden.
- **Gedächtnis** – Ausstehende kritische Karten bleiben bis zur Entscheidung oder Rückstufung zur Notiz ausgeblendet. Umstrittene Aussagen bleiben prüfbar und sind für automatische Verarbeitung gesperrt.
- **Isolation** – Agent, Arbeitsbereich und Herkunft werden auch bei abgeleiteten Daten, Migrationen und beim Profilwechsel geprüft. Semantic Lens funktioniert ohne Obsidian.
- [Funktionsumfang, Host-Voraussetzungen und Tests](docs/audits/hermes-7.29.0-coverage.md)

## [7.29.0] — 2026-12-14

### Hinzugefügt

- **Freigaben in Telegram** – Merge-Vorschläge und Modellwünsche für `memory_forget` und `knowledge_update` kommen als Karten in den Privatchat des Besitzers. Ab sechs Merge-Vorschlägen gibt es eine Sammelkarte. Erst die letzte Vorschauseite erlaubt eine einzelne Übernahme. Beide Schalter sind standardmäßig an, die Tippbefehle bleiben verfügbar.
- **Weitere Messenger und OpenClaw-App** – Im autorisierten Privatchat des Workspaces gibt es Ja/Nein-Knöpfe oder eine Antwort mit Kartenreferenz.
- **Verfall** – Offene Vorschläge überstehen Neustarts und verfallen nach 24 Stunden ohne Ausführung. Das gilt auch bei abgeschaltetem oder fehlgeschlagenem Versand.

## [7.28.0] — 2026-12-13

### Geändert / Sicherheit

- **Modellvorschläge** – `security.requireModelDestructiveConfirmation` ist standardmäßig `true`. `memory_forget` und das interaktive `knowledge_update` erfordern eine Vorschau und eine persönliche Bestätigung im ursprünglichen autorisierten Privatchat. Für `knowledge_update` muss es der Privatchat des Besitzers sein. `/plur1bus review-op <id>` öffnet die Vorschau. Die letzte Seite zeigt den Befehl `/plur1bus review-op confirm <token>`. Der Vorschlag verfällt nach zehn Minuten oder bei einem Prozessneustart. Mit `security.requireModelDestructiveConfirmation: false` lassen sich beide Werkzeuge im bisherigen Berechtigungsrahmen wieder direkt ausführen.
- **Geplante Wissenspflege** – Bei Cron- und Heartbeat-Läufen, für die der Host den einzelnen Werkzeugaufruf verifiziert, verarbeitet `knowledge_update` ohne Rückfrage nur die Warteschlange des Agenten. Notizen des Modells werden ignoriert. Diese Ausnahme gilt nur für `knowledge_update`. `security.allowModelDestructiveMemoryOps: false` sperrt beide Werkzeuge einschließlich der geplanten Wissenspflege.
- **Merge-Vorschläge** – `/plur1bus curation merges list` zeigt im autorisierten Privatchat offene Vorschläge der täglichen Konsolidierung. `preview <id>` zeigt die Ausgangskarten und die geplante Änderung. Für `accept <token>` ist das Token der letzten Vorschauseite nötig. Vor der Übernahme prüft PLUR1BUS die Karten und Zugriffsrechte erneut. Bei `reject <id>` bleiben beide Karten unverändert.
- **Abgeleitete Erinnerungen** – Neo prüft bei Mustern, Träumen und Episoden je nach Freigabe den Agenten, den Workspace oder den Nutzer. Für eine gebundene Graphkante müssen beide Endpunkte lesbar sein. Reflexion und Feedback trennen die Daten verschiedener Agenten auch bei gleicher Sitzungskennung.
- **Kritische Erinnerungen und umstrittene Belege** – Unbestätigte kritische Karten erscheinen nicht im automatischen Abruf, solange die Entscheidung offen ist. Bleibt eine Karte 24 Stunden ohne Antwort, setzt `auto-accept-stale` sie wie bisher (seit 7.16.10) auf eine normale Notiz. Sie bleibt erhalten und ist danach wieder abrufbar. Automatisch angenommen wird nie. Neo kennzeichnet Konflikte im Prompt mit `action="review_required"`. Automatische Zusammenführungen, Ableitungen und die Übernahme in die KNOWLEDGE.md überspringen umstrittene Belege.

### Hinzugefügt

- **Semantic Lens** – Der Job `discover-semantic-links` baut auch ohne Obsidian aus den vorhandenen LanceDB-Vektoren einen privaten Index je Agent und Workspace unter `<baseDbPath>/_semantic-lens/` auf. Bis zum ersten Aufbau nutzen Lens und CRR den bisherigen Workspace-Index als reinen Lese-Fallback. Beim Abruf prüfen sie die Zugriffsrechte erneut.
- **Offline-Messung** – `node bench/memory-integrity.mjs` misst mit synthetischen Daten die Trefferqualität und die Zeit, bis neue Karten beim Abruf sichtbar sind. Das Skript prüft außerdem die Zugriffstrennung und den Umgang mit kritischen und widersprüchlichen Belegen. Es benötigt weder Gateway noch API-Schlüssel.

### Behoben

- **Neo-Hook-Status** – Beim Umstieg übernimmt jeder Agent die gemeinsamen Kennungen bereits verarbeiteter Turns, Episoden und Träume. Nur bei passender Agent-ID übernimmt er auch die Zähler. Fehlt beim Umstieg ein brauchbares Wasserzeichen, beginnt die Nachverarbeitung beim aktuellen Nachrichtenstand. Neue Workspaces starten bei 0.
- **Chat-Bindung bei Merges** – Vorschlag und Übernahme prüfen Chat und Herkunft beider Karten. Die Vorschau zeigt Chat-Art und Sensitivität je Quelle. Für die neue Karte gilt die strengere Einstufung.
- **REM-Muster** – Zusammenfassungen aus den Besitzerpartitionen und dem früheren Workspace erscheinen nur im verifizierten Direktchat des Besitzers.
- **Semantic Lens und CRR** – Teilaufbauten speichern den Fortschritt. Der bisherige Index bleibt bis zum ersten vollständigen, fehlerfreien Durchlauf in Gebrauch.
- **Lens-Diagnose** – Fehlgeschlagene Nachbarsuchen erzeugen eine Warnung ohne Karteninhalt und werden beim nächsten Lauf wiederholt.
- **Prüfprotokoll** – Übernommene Merges und Duplikat-Archivierungen erscheinen mit Akteur, Geltungsbereich, Karten-IDs und Ergebnis in `destructive-ops.jsonl`.
- **Konsolidierung** – Die tägliche Prüfung schreibt identische Vorschläge nur einmal ins Journal. Geänderte Quellen oder ein anderer Ergebnistext erzeugen einen neuen Vorschlag.
- **Modellprüfung** – Pro Agent und Nutzer sind bis zu acht Vorschläge gleichzeitig offen. Wiederholte Anfragen im selben Chat verwenden dieselbe Kennung, ohne die Frist zu verlängern.
- **Ähnliche Karten** – Eine hohe Vektorähnlichkeit allein führt zu einem Ähnlichkeitshinweis. Beide Karten bleiben erhalten.
- **Medien-Re-Embedding (T-D13)** – Größenschätzungen und Inventuren laufen weiter, wenn Lance zwischenzeitlich Dateien entfernt. Nur die verschwundenen Einträge zählen mit 0 Bytes. Quellabfragen und die Bereinigung alter Tabellenversionen beim endgültigen Löschen laufen je Agent nacheinander.
- **Hinweis auf `knowledge_update`** – Bei aktivierter Wissenspflege erscheint der Hinweis ab drei ausstehenden Einträgen wieder mit Auto-Recall. Seit 7.26.0 übergab Auto-Recall den Schalter unter dem falschen Parameternamen `schicht15On` anstelle von `schicht15Enabled`.

**Upgrade-Hinweis** – Betreiber sollten prüfen, welche Automatisierungen auf die direkte Ausführung der beiden Werkzeuge angewiesen sind und ob der Host geplante Wissenspflege als Cron- oder Heartbeat-Lauf bestätigt. `/plur1bus critical list` zeigt ausstehende Entscheidungen; was 24 Stunden offen bleibt, wird zur normalen Notiz. In gemeinsam genutzten Workspaces führt Neo offene Episoden jetzt je Agent getrennt. Episoden aus der bisherigen gemeinsamen Datei werden nicht fortgesetzt. Ältere Overlays ohne eindeutige Agentenzuordnung bleiben gespeichert, sind im Chat aber ausgeblendet.

## [7.27.4] — 2026-12-13

### Geändert

- **LOCOMO** – Der [Gesamtlauf auf 7.27.3](docs/benchmarks.md#locomo-full-run-on-7273-2026-12-13) erreichte bei 1.540 Fragen einen J-Score von 89,35 % nach Mem0-Standard.

### Behoben

- **Medien-Re-Embedding (#324)** – Räumt Lance während des Kopierens eine Transaktionsdatei auf, läuft das Re-Embedding weiter. Die Größenschätzung zählt die verschwundene Datei mit 0 Bytes.
- **Ausweichmodelle und Cache für KNOWLEDGE.md (#326)** – Bei Zugriffsfehlern, Abbruch oder Timeout gibt `knowledge_update` den Inhalt an kein Ausweichmodell weiter. Endgültige Stoppsignale bleiben erhalten. `knowledge_update` prüft Cache-Einträge bei der Aufnahme und vor jeder Wiederverwendung erneut.

## [7.27.3-hermes.0] — 2026-12-13

- Hermes Desktop und Dashboard bieten Medienimport und -suche, das Wissensbudget je Agent, lokale Entscheidungswege und die Kontrolle veröffentlichter Skills.
- Ein optionaler LiteRT-LM-Dienst verarbeitet Text, Bild und Audio für mehrere Profile. Die Medienindizes sind voneinander getrennt. Automatischer Medien-Recall ist auf private lokale Hauptsitzungen beschränkt.
- KNOWLEDGE.md prüft Modellabsagen, Abbrüche und den Erhalt freigegebener Inhalte. Der Offline-Abgleich legt fehlende Karten erneut zur Prüfung vor.
- Die gestufte Embedding-Migration prüft auch die separate Metadatentabelle. Die Profilzuordnung der Zugangsdaten bleibt erhalten. Die HTTP-Pfade für Retrieval folgen keinen Umleitungen.
- Während der Medien-Neuindizierung bleiben Löschungen und Bereinigung möglich. Der Wechsel prüft den Bestand erneut. Die mitgelieferte OpenClaw-Version enthält außerdem den [Fix für parallel bereinigte Lance-Transaktionen](https://github.com/Cyb3rb1ade/openclaw-plur1bus-memory/pull/324).
- Für KNOWLEDGE.md sind optionale Ausweichmodelle je Agent verfügbar. Das Dashboard zeigt die wirksame Reihenfolge neben dem Ausgabelimit. Die Liste ist standardmäßig leer.
- Berechtigungsfehler und Zeitüberschreitungen beenden den Versuch. Abgelehnte, abgeschnittene oder ungeprüfte Antworten werden bei der nächsten Anfrage neu berechnet. Modellfehler werden ohne Wissensinhalt protokolliert.
- [Abdeckung und Unterschiede zu OpenClaw](docs/audits/hermes-7.27.3-coverage.md).

## [7.27.3] — 2026-12-12

### Hinzugefügt

- **Ausweichmodelle für KNOWLEDGE.md** – Lehnt das Modell die Integration oder Verdichtung ab, kann `knowledge_update` weitere Modelle in der Reihenfolge von `schicht15.knowledgeFallbackModels` aufrufen. Die Liste ist standardmäßig leer. Ein Agent kann sie mit `schicht15.agents.<agentId>.knowledgeFallbackModels` ersetzen. Das Dashboard zeigt die wirksame Reihenfolge beim Ausgabelimit an.

### Geändert

- **Messdoku** – Die LOCOMO-Dokumentation enthält jetzt die Datumsprüfung, den Vergleich über 80 Fragen und den Wechsel der Jury von Terra zu Astra.

### Behoben

- **KNOWLEDGE.md vor der Übernahme verdichten** – `knowledge_update` verdichtet den Bestand, sobald er 85 % der Kapazität erreicht oder weniger als acht Einträge ins Budget passen. Sind weniger Einträge für den Lauf vorgesehen, zählt deren Anzahl. Danach berechnet der Lauf den verfügbaren Platz neu. Die Nachverdichtung entfällt, damit frisch übernommene Karten im selben Lauf erhalten bleiben.
- **Ablehnungsgrund im Log** – Bei einer Ablehnung protokolliert `knowledge_update` das Modell, den Stoppgrund und die vom Host gelieferte Kategorie. Prompt und Antwort bleiben vertraulich. Ein explizites `refusal` verhindert auch dann das Schreiben und Zwischenspeichern der Antwort, wenn sie wie eine gültige Datei aussieht.

## [7.27.2] — 2026-12-12

Korrektur zu 7.27.1. Die Verdichtung der KNOWLEDGE.md wurde von Haiku verweigert („I can't produce this consolidation ...“), und die Absage wurde 24 Stunden im Ergebnis-Cache gehalten. Absagen werden jetzt erkannt und nicht mehr gecacht, und die Prüfung gilt auch für die Integration.

### Geändert

- **Verdichtung der KNOWLEDGE.md** – Nach der Integration verdichtet `knowledge_update` den Text, sobald er mehr als 85 % der aus dem Agentenbudget berechneten Zeichenkapazität belegt. Ziel sind rund 60 % der Kapazität, auch bei der Vorverdichtung. Die feste Zeilengrenze entfällt.
- **Ausgabebudget für KNOWLEDGE.md** – `knowledge_update` kann je Modellaufruf standardmäßig 32.000 statt 16.000 Token ausgeben. Das Limit lässt sich global und je Agent zwischen 4.000 und 128.000 Token einstellen. Im Dashboard unter „Modelle & Agenten“ gilt eine Änderung für den jeweiligen Chat-Agenten ab dem nächsten Lauf.

### Behoben

- **Verdichtung von Haiku verweigert:** Der Verdichtungs-Auftrag ist als schlichte Bearbeitungsaufgabe formuliert. Eine Antwort, die wie eine Absage beginnt oder nur aus Fließtext statt aus Überschriften und Aufzählungen besteht, wird als `refusal` verworfen.
- **Absagen wurden gecacht:** Der Ergebnis-Cache übernimmt nur Antworten, die die eigene Prüfung bestehen.
- **Absage in der Integration:** Die Formprüfung gilt auch beim Einarbeiten neuer Karten, auch bei kleinem oder leerem Bestand und bei reinen Notiz-Läufen. Eine Absage kann nicht mehr als KNOWLEDGE.md geschrieben werden.
- **Keine Fehlalarme bei gültigen Antworten:** Der Maßstab für den Anfang der Antwort kommt aus dem Bestand (beginnt er mit Fließtext, gilt keine Pflicht für Überschrift oder Aufzählung), und ein äußerer Codezaun (```markdown) wird vor Prüfung und Schreiben entfernt.

## [7.27.1] — 2026-12-12

Korrektur der nächtlichen KNOWLEDGE.md-Beförderung. Am 12.12. brach der Lauf mit „Operator-Eingriff noetig“ ab, weil Bestand und neue Karten nicht in ein Ausgabebudget passten und die Verdichtung eine zu strenge Prüfung traf. Der Lauf nimmt jetzt so viele Karten, wie passen, und die Verdichtung wird eigens geprüft.

### Behoben

- **KNOWLEDGE.md-Beförderung: Batch nach Budget:** Passen Bestand und alle Karten des Laufs nicht zusammen in ein Ausgabebudget, nimmt der Lauf nur so viele Karten (in Warteschlangenreihenfolge, mindestens eine), wie passen. Die übrigen bleiben offen und ohne Stempel und kommen im nächsten Lauf dran. Verdichtet wird erst, wenn nicht einmal eine Karte neben den Bestand passt.
- **KNOWLEDGE.md-Verdichtung mit eigener Prüfung:** Die Verdichtung wurde bisher an der Regel für die Integration (Ergebnis mindestens 60 % des Bestands) gemessen und deshalb verworfen. Sie hat jetzt eine eigene Prüfung: verworfen wird sie bei abgeschnittener oder leerer Antwort, unvollständiger letzter Zeile, fehlender Verkürzung, Zusammenbruch unter 35 % des Bestands (die Untergrenze von 7.27.0 bleibt) und verlorenen Überschriften. Die Vorverdichtung, die nur Platz für eine Karte schaffen soll, nimmt jede echte Verkürzung an, damit ein schon dichter Bestand nicht jede Nacht an derselben Hürde scheitert. Der Verdichtungs-Auftrag nennt die tatsächliche Zeilenzahl und ein dazu passendes Ziel statt fester „200“ und „150“ Zeilen.
- **Verdichtung nach der Integration verliert keine Karte mehr:** Die gerade übernommenen Karten werden gegen das verdichtete Ergebnis erneut geprüft. Fehlt eine, wird die Verdichtung nicht übernommen (die Datei behält den integrierten Text), statt dass eine Karte als übernommen gestempelt und aus der Warteschlange genommen wird, ohne in der Datei zu stehen.

## [7.27.0] — 2026-12-12

Lokale Inferenz, Re-Embedding und Medienraum. Eine gemeinsame Inferenz-Instanz bedient Decision-Modell und Embedding-Ziel; das Re-Embedding wechselt den Embedding-Raum der Erinnerungen und der Neo-Vektoren mit Delta-Nachzug, Umschalten und Rückweg. Der neue Medienraum bettet Bilder und Audio in einen eigenen Store ein und kennt Umschalten, Rückweg und Verwerfen einer Medien-Generation. Der Skill-Abgleich mit dem OpenClaw Skill Workshop kommt dazu, einschließlich des Standards „PLUR1BUS führt“ (S-5). Behoben ist das Abschneiden der KNOWLEDGE.md durch `knowledge_update`; das Operator-Skript `scripts/knowledge-align.mjs` holt die damals fehlenden Erinnerungen zurück. Alle neuen Funktionen sind Optionen und standardmäßig aus; die Fehlerbehebungen gelten sofort.

### Hinzugefügt

- **Abgleich der KNOWLEDGE.md (Operator-Skript `scripts/knowledge-align.mjs`, Option, Standard Probelauf):** Holt nach dem Abschneiden vom 30.10. bis 11.12. die Erinnerungen zurück, die als befördert gezählt wurden, aber im Körper fehlen. Der Probelauf läuft auch bei laufendem Gateway und nennt nur Zahlen je Agent (`--agent` wiederholbar oder `--all` für jeden Agenten der Config mit Workspace): Beförderungen seit `--since` (Standard 2026-10-30), gefunden, fehlend (Erinnerung nicht mehr aktiv oder weg, noch aktiv), schon in der Warteschlange, würde eingereiht, Nächte beim Limit je Lauf, Größe und Budget des Körpers, abgeschnittenes Ende. Dieselbe Prüfung wie die nächtliche (`verifyIntegratedMemories`). Keine IDs, Texte oder Titel; `--show-ids` gibt nur IDs aus und ist nur mit genau einem `--agent` erlaubt. `--apply` braucht den gestoppten Gateway und `--snapshot`, reiht die fehlenden, noch aktiven Erinnerungen in die Warteschlange ein (Grund `knowledge-align`) und nimmt ihre Beförderungsstempel aus `run-state.json` (sonst überspringt der nächtliche Lauf sie), mit Kopie von `run-state.json` und Warteschlange und Eintrag in `destructive-ops.jsonl`. Die KNOWLEDGE.md schreibt es nie selbst, gelöscht wird nichts, ein zweiter Lauf schreibt nichts; es füllt nur freie Plätze der 200er-Warteschlange.
- **Skill-Standard „PLUR1BUS führt“ (S-5; Ausnahme von „Neues nur als Option“, Schema-Default von `skillMiner.hostSync.enabled` bleibt `false`, PLUR1BUS schreibt nie von selbst):** Der Standardzustand sind zwei Werte, Skill-Workshop-Modus `propose` (`plugins.entries.skill-workshop.config.autonomous.mode`) und der Skill-Gleichlauf an. Neues Modul `lib/setup/skill-default.js` (in `DEPLOY_FILES`) mit einem gemeinsamen Schreiber: ein `mutateConfigFile`-Aufruf, genau diese beiden Schlüssel, vorab gegen das Config-Schema geprüft, kontrollierter Neustart (`afterWrite: restart`, in OpenClaw 2026.12.4 gemessen, auch unter systemd: Antwort vor dem Neustart, Crons bleiben; bis „gateway ready“ rund 2 Minuten in einer kleinen Installation, im Betrieb 5 bis 8 Minuten, ein laufender Agentenlauf wird zuerst abgewartet), ein Aufruf zur selben Zeit (`in-progress`), bei Konfig-Konflikt ein Wiederholen und dann `conflict`, nie überschrieben; Ergebniscodes `applied`, `nothing-to-do`, `conflict`, `in-progress`, `forbidden`, `restart-announced`. Drei Wege: Chat `/plur1bus setup skills` (Vorschau, Bestätigung `/plur1bus skills confirm <nonce>` gebunden an Nutzer und Chat, `status`, `revert` löscht beide Schlüssel; nicht in `setup recommended`/`safe`), Dashboard-Banner mit „PLUR1BUS führen lassen“ (Admin-Aktion `skill.default.apply`, Dialog mit Ist-Werten und Neustartfolge, nur bei `controlUi.writeActions = all`) und der Host-Addons-Installer. „Nicht mehr zeigen“ (`skill.default.dismiss`, eigene Gateway-Methode, unabhängig vom Schreibmodus) speichert in `<baseDbPath>/skill-default-notice.json` statt in der Config.
- **Hinweise zu Kurator und Gleichlauf (ändern nichts):** Läuft der Workshop-Kurator auf `auto` und ist der Miner an, nennen Dashboard (Skills-Reiter und Übersicht, auch ohne Gleichlauf, ersetzt den Hinweis der Gleichlauf-Ansicht), `openclaw plur1bus selftest` (Warnung `skill-curator-auto`) und `/plur1bus setup skills status` die 30-Tage-Archivierung samt Befehl zum Umstellen; bei `propose` ohne Gleichlauf Warnung `skill-sync-off`. Der Installer-Verify wertet `warnings` nicht aus.
- **Wirksamer Skill-Workshop-Modus in der Anzeige:** Dashboard, `/plur1bus skills host`, `/plur1bus status` und `/state` zeigen den Modus, den der Host wirklich fährt (ohne Eintrag `auto`, ohne Legacy-Schlüssel `skills.workshop`, ohne lesbare Config `unknown`), mit der Quelle in Klammern; ein vom Gleichlauf beobachteter Wert gilt vor dem aus der Config abgeleiteten, bei Abweichung stehen beide da. Die Auto-Apply-Entscheidung bleibt unverändert fail-closed (nur ein ausdrückliches `auto`; der Standardzustand schaltet es nie ein).
- **Skill-Workshop-Abgleich (Option, Standard aus; Schalter `skillMiner.hostSync.enabled`):** Liest den Änderungsfeed und die Liste des OpenClaw Skill Workshops (je Runde ein Aufruf `changes` mit `limit: 500`, nie `beforeMs`, und ein Aufruf `list`; Runden vor dem Miner-Lauf, beim Öffnen des Dashboards mit Zeitgrenze 2,5 s, auf Zuruf und nach eigenen Aktionen, gedrosselt über `skillMiner.hostSync.minRefreshSeconds`, Standard 300) und legt den Stand in einer Nebendatei ab (`<Ledger>/.adaptive-learning/skill-workshop-sync.json`, `0600`; das Ledger selbst bleibt unberührt). Neues Modul `lib/setup/skill-workshop-sync.js` (erst beim ersten Gebrauch geladen); legt ein fehlendes Ledger-Verzeichnis an, und ein Fehler beim Merken eigener Change-Ids bricht eine Aktion nach dem Wiederherstellen nicht ab. Der Feed wird als Menge abgeglichen, Lücken werden gemeldet; jedes Ereignis trägt seine Herkunft (Kurator, Review, Agent, Nutzer, PLUR1BUS), „PLUR1BUS“ nur mit Beleg über Change-Id. Ohne den Schalter fragt PLUR1BUS den Host nicht öfter als vorher, schreibt weder das Präfix im Entwurfsgrund noch Change-Ids ins Ledger und lädt das Modul nicht. Siehe `docs/skill-workshop-sync.md`.
- **Skill-Workshop-Abgleich, Dashboard und Telegram (Option, nur Admin für Schreibendes):** Der Tab „Skills & Kuratierung“ der PLUR1BUS-App zeigt den Host-Zustand je Skill („Ziel archiviert“, „Im Workshop archiviert“, „Im Workshop nicht gefunden“), den Abschnitt „Im Workshop passiert“ (Host-Modus, letzter Abgleich, Warnungen bei Lücke, Hostfehler, fast voller Warteschlange und Kurator auf `auto`, die letzten 20 Ereignisse mit Herkunft) und die Entwürfe, die OpenClaw im Modus `propose` angelegt hat, mit Auszug. **Wiederherstellen und freigeben** (neue Aktion `skill.restoreApprove`) holt die neueste Archivversion zurück, prüft sie gegen den Basis-Hash, prüft unmittelbar vor dem Restore erneut, dass der Name nicht inzwischen live ist, und gibt danach den Vorschlag frei; scheitert die Freigabe, bleibt der Skill wiederhergestellt und der Vorschlag offen. **Übernehmen** und **Verwerfen** fremder Entwürfe (`skill.draft.apply`, `skill.draft.discard`) verlangen `operator.admin`, einen Dialog und ein Bestätigungsfeld; ein Entwurf, der älter ist als die letzte Änderung des Skills, wird nur mit ausdrücklicher Überschreib-Bestätigung übernommen. `skill.sync` liest nur und braucht nur Schreibrecht. Telegram: `/plur1bus skills host` (nur lesend), `/plur1bus skills restore <id>` mit Bestätigung über `skills confirm <nonce>` (von Hand getippter Zug und `operator.admin`; alle Prüfungen laufen beim Bestätigen neu), `skills review` markiert archivierte Ziele ohne Hostaufruf. Die SSR-Seite zeigt den Stand nur lesend. Alle neuen Texte auf Deutsch und Englisch.
- **Konfidenz-Schwelle für Auto-Apply (Option, Standard aus; `skillMiner.autoApplyMinConfidence`, 0 bis 1):** Auto-Apply wendet nur an, wenn Belegqualität UND Konfidenz passen; die Belegregel ersetzt die Schwelle nie, fehlende Konfidenz gilt als unter der Schwelle. Gehaltene Vorschläge tragen `evidence.autoApplyHold`, der Lauf zählt `autoApplySkippedConfidence`, und die Karte, die SSR-Seite und `skills review` nennen den Grund. Eine Freigabe durch einen Menschen ignoriert die Schwelle. In den Einstellungen eine geschützte Zeile (Admin).
- **Medienraum, Messwerkzeug gehärtet (nur `bench/`, Optionen, Vorgaben bleiben):** Die bezahlten Stufen `text-impact` und `fused` verlangen `--cohere-cap <Tokens>`; ein Kostenbuch `media-cohere-ledger.json` im Ergebnisverzeichnis zählt über Läufe hinweg und bricht vor dem Überschreiten ab (nur die bezahlten Stufen enden, Exit-Code 3, bis dahin Gemessenes bleibt). `--reps N` wiederholt den Lauf mit je einer Datei `media-<name>-r<k>.json` und Mittel und Spanne je Kennzahl. Commons-Beschreibungen, die klar nicht deutsch sind, werden keine Gold-Anfrage, sondern `needs-curation`; `fetch` und `validate` melden die Zahl. Die Stufe `latency` misst die Textanfrage getrennt warm (direkt nach einem Medienauftrag) und kalt (nach Leerlauf, `--latency-idle-ms`) gegen die Arm-Fristen (Spec 13.3 Nr. 3). Das Manifest hat die optionalen Felder `distractorCollections` und `noiseCorpus.path`; `validate` meldet Lücken gegen `targets`.
- **Medienraum, Karte für das Umschalten (Option, nur Admin, Paket B1-13b Teil 2):** Die Karte „Medienraum“ der App hat die Gruppe „Medien-Re-Embedding“ mit Knöpfen je Zustand (Bericht, Status, Planen mit Zielprofil, Starten oder Fortsetzen, Pause, Nachziehen, Abbrechen, Umschalten, Rückweg mit Vorschau und Pflicht-Haken, Gegen-Migration, Verwerfen von Ziel, alter und abgelöster Generation, Aufräumen), Dialogen für gefährliche Schritte und einem Hinweis „Neustart bei Chat-Ruhe“. Bestätigungstoken holt die App innerhalb von `runMedia` und schickt sie einmal mit; sie stehen nie auf der Seite oder im Zustand, `deleteStranded` und `confirmUniqueRows` gehen nur mit gesetztem Haken mit. Die Karte aktualisiert sich auch während eines Medienlaufs im 3-Sekunden-Takt. Der Bericht zeigt Zeilen „bereit“ mit, damit die Teile die Summe ergeben, und die Schätzungs-Warnungen als Codes (`estimate.warnings` trägt jetzt `times_cpu_measured` und `egress_external_host` statt Freitext). Das Ergebnis erscheint einmal in der Karte, der Hinweis oben rechts ist nur noch ein kurzes „Erledigt“. Kleinigkeiten: Abstand zwischen Wertepaaren und Endpunkten bei schmaler Breite, deutsche Beschriftung des Zustandsschilds der SSR-Karte, Spaltenköpfe der SSR-Tabellen brechen nicht mehr mitten im Wort.
- **Medienraum, Umschalten, Rückweg und Verwerfen einer Medien-Generation (Option, nur Admin, Paket B1-13b):** `openclaw plur1bus media reembed` kennt zusätzlich `token`, `catchup`, `cancel`, `switch`, `switchback` (mit `--preview` und `--acknowledge-lost-writes`), `rollback` (Gegen-Migration), `discard` (`--scope target|previous|rolledBack`, `--delete-stranded`, `--confirm-unique-rows`, `--list-snapshots`) und `cleanup`. Das Umschalten läuft über die Maschine des Text-Raums mit dem Raumregister als Auswahl: Vorprüfung, Nachziehen unter der Sperre (höchstens 120 s, 8 Zeilen), Bereinigung seit dem Plan gelöschter Zeilen, Prüfung, vollständige Liste der zurückgebliebenen Zeilen, danach Register-Commit und Versiegeln des Stores (neue Generation mit dem nächsten Start). Ein Absturz nach dem Commit wird beim Gateway-Start entschieden. Zeilen, die nur die neue Generation hat, bleiben nach dem Rückweg in der Sicht `rolledBack`. Das Verwerfen der alten Generation verlangt bei zurückgebliebenen Zeilen `--delete-stranded` (je Zeile Archiv, Grabstein, Audit) und ein einmaliges Token. `plur1bus.media.status` liefert den Block `reembed` aus einer reinen Leseschicht (nur Zahlen und Codes), die SSR-Seite eine Lesezeile. Ohne `mediaSpace.enabled` wird keines der neuen Module geladen.
- **Medienraum, Politur der App-Karte und der lesenden SSR-Karte (nur Anzeige, keine neue Funktion):** Die Übersichtstabelle der App-Karte zeigt keine Rohwerte mehr: Aufnahme, Modalitäten, Chat-Arten, Recall, Shadow-Zähler (bekannte Namen übersetzt, unbekannte bleiben nach Code-Muster), Betriebsgrenzen mit Einheiten (Bytes, Sekunden, Megapixel), Instanz-Zwecke und Plätze stehen auf Deutsch und Englisch, die SSR-Karte nennt die Zähler mit denselben Wörtern. Schalter für Modalitäten und Chat-Arten sind Aktionen („Bilder ausschalten“, „Audio einschalten“; Ausschalten rot, Einschalten normal). „Aufnahmemodus on setzen“ zeigt die wirksamen Grenzen (eingetippt, sonst gespeichert) mit Einheiten und sendet genau diese fünf Werte; fehlt einer, gibt es einen Hinweis und keine Anfrage. Bildbeschreibung: Hinweis nur ohne gespeicherte Rate, Einheit und Platzhalter sichtbar; Modellfelder haben ein Label und zeigen ein harmloses aktuelles Modell als Platzhalter. Der Re-Embedding-Bericht erscheint als kleine Liste (Zeilen je Zustand, Zurückbleibende, Fehlercodes, Schätzung). Egress-Dialoge nennen Host, Art, Bytes im Klartext, Anfragetexte (eine Bestätigung deckt beides, O-27), LiteRT-Hinweis nur bei `litert-lm` und einen Widerrufstext je Zweck. SSR: Abstand vor Zwischenüberschriften, Tabellen brechen Text um und scrollen schmal im Rahmen. Server unverändert.
- **Medienraum, Bedienung in der PLUR1BUS-App und lesende Karte auf der SSR-Seite (Option, schaltet nichts selbst ein):** Die Karte „Medienraum“ der App ist vollständig bedienbar (Hauptschalter, Modalitäten, Chat-Arten, Grenzen, Aufnahmemodus on mit Shadow-Zählern im Dialog, Bildbeschreibung, ffmpeg, Egress je Endpunkt und Zweck, Canary, Modell, Warteschlange, Bereinigen, Re-Embedding-Bericht), nur für Admins; die SSR-Seite zeigt eine lesende Karte nur mit Zählern und Zuständen. Teile und Grenzen lassen sich bei ausgeschaltetem Hauptschalter nicht einschalten oder speichern (die Server-Operation `enable` würde ihn mitschalten); bei Aufnahmemodus on nennt der Dialog Erfassung und Egress. Der LiteRT-Hinweis im Egress-Dialog erscheint nur für Endpunkte mit Backend `litert-lm` (`backend` im Medienstatus). Bereinigen nennt die Frist `storage.retentionDays`, Knöpfe tragen die Endpunkt-Id im zugänglichen Namen, ein fehlgeschlagener Aufruf lässt kein altes Ergebnis stehen.
- **Medienraum, Dokumentation (B1-12):** Neue Seite `docs/media-space.md` (Zweck, Optionen, Inbetriebnahme in Stufen mit Shadow-Zählern und Betriebsgrenzen, Datenschutz, hartes Löschen mit Snapshots und Archiv, Messwerkzeug); `docs/local-inference.md` (Korrektur: `litert-lm serve` bindet an `127.0.0.1`, hat keine Authentifizierung; Plätze `media` und `vision`, Medien-Egress, Installation des LiteRT-Platzes), `docs/reembedding.md` (Raum `media`), `docs/security-local-inference.md` (Katalog mit Commits und Hashes, Lock-Hash, Restrisiken) und der Abschnitt Medienraum in `AGENTS.md`. Die neue Seite ist in `.gitignore` freigegeben und in `package.json` unter `files` aufgeführt. `tests/media-docs.test.js` prüft Hashes, Lock, Aussagen und dass jede neue Laufzeitdatei in `DEPLOY_FILES` steht.
- **Medienraum, Befehle, Gateway-Methoden und Dashboard-Karte (B1-10):** `openclaw plur1bus media status|queue|retry|enable|disable|describe|ffmpeg|detect|canary|ack|revoke|endpoint|purge|delete|reembed` und `instance install --slot media|vision` (mit `--wheel-dir`, `--accept-download`, `--mmproj`). Lesen läuft über `plur1bus.media.status` (operator.read, nur Zähler, nie Inhalte), alles Schreibende über `plur1bus.media.admin` (operator.admin); die Logik liegt in `lib/media/admin.js` und wird erst beim ersten Aufruf geladen. Ohne `mediaSpace`-Block meldet der Status nur „nicht eingerichtet“. `enable` startet mit `shadow`; `--mode on` verlangt die Betriebsgrenzen (fragt sie am Terminal ab) und die Bestätigung, dass die Shadow-Zähler ausgewertet wurden, und setzt `capture.sinceMs`. Config-Änderungen wirken erst nach einem Gateway-Neustart und melden das. Neue Instanz-Operationen (angehängt): `acknowledge-media-egress`, `revoke-media-egress`, `set-endpoint-media`, `set-litert`, `store-media-canary`. Die Egress-Bestätigung des Medien-Hosts deckt die Anfragetexte mit ab (O-27) und nennt bei LiteRT die fehlende Authentifizierung. Karte „Medienraum“ in der Embedding-Ansicht, Schreibaktionen nur mit operator.admin. `media reembed` wurde danach angeschlossen (siehe den Eintrag „Medienraum, Re-Embedding angeschlossen“).
- **Medienraum, Messwerkzeug (nur `bench/`, kein Laufzeitcode):** `bench/media-bench.mjs` (`validate`, `fetch`, `run`, `report`) misst Recall@k und MRR für Text zu Bild/Audio und zurück, Kosinus-Verteilungen und das relative Tor, Latenz p50/p95, den Anteil rechtzeitiger Arm-Antworten, den Einfluss auf den Text-Recall im gemeinsamen Cohere-Fenster samt gemessenen Zusatztokens, WER und die Eigennamen-Qualität der Bildbeschreibung. Anfragevektor, Suche und Fusion sind im Werkzeug nachgebaut (`bench/lib/media-*.mjs`); der Recall-Pfad des Plugins bleibt unberührt. Das Manifest `bench/data/media/manifest.json` führt nur Metadaten (FLEURS `de_de`, Commons mit geprüfter Lizenz); geladen wird erst mit `fetch --yes-download`. Nur `BENCH_*`-Schlüssel, Wegwerf-Store unter `db-media/`.
- **Medienraum, Aufnahme (Option, Standard aus):** Mit `mediaSpace.enabled` und `capture.mode` liest `agent_end` die Anhänge `__openclaw.media[]` der Nutzernachrichten. `shadow` zählt nur (Medium, Pfad, `stat`, Zeitstempel) und legt nichts an; `on` legt je Bild oder Sprachnachricht einen Auftrag unter `.media-queue/<agent>/` ab (nur Verweis und Metadaten, keine Bytes; bei Sprachnachrichten das Host-Transkript). Es gelten nur Direktchats mit bewiesenem Nutzer, Gruppen nur per Admin-Schalter, Kanäle und unbekannte Chats nie; Pfade nur unterhalb der eigenen `media/inbound`-Wurzeln, ohne Symlinks und ohne fremde Telegram-Konten; `capture.sinceMs` schneidet ältere Nachrichten. Ohne den Block wird nichts geladen.
- **Medienraum, Katalog und lokale Slots (Option, Standard aus):** Der Katalog der Instanz kennt EmbeddingGemma 300M (Gemma-Lizenz, Bestätigung Pflicht), Gemma 4 E2B mit mmproj und zwei LiteRT-LM-Dateien, jeweils mit Commit-Revision und sha256 (Downloads nie über `main`). Neu ist der verwaltete Slot `media` (`litert-lm serve` auf 127.0.0.1 ohne Schlüssel, eigene venv unter `_litert/`, Räder nur aus der im Code per sha256 gepinnten Lock-Datei mit `--require-hashes --only-binary :all: --no-deps --no-index`, `pip check`, Modell-Import mit Hash vor und nach dem Import, `OMP_NUM_THREADS`, optional `taskset`, niedrige Priorität). Die Ausgabe des Servers wird zusammengesetzt, Fehlerzeilen mit der Anfrage verworfen, Base64 geschwärzt und gekürzt; der Status zeigt nur Zählungen. Der Slot `vision` startet llama-server mit `--mmproj --jinja --reasoning-budget 0`. `media` und `vision` starten nur auf ausdrückliche Admin-Aktion und nur mit gesetzter Thread-Zahl (`local.threads`); `pip download` braucht eine eigene Bestätigung (`allowWheelDownload`). Ohne die Slots in der Konfiguration ändert sich nichts und kein neues Modul wird geladen.
- **Medienraum, Löschen und Aufbewahrung (Option, ohne `mediaSpace.enabled` wirkungslos):** Neues Modul `lib/media/delete.js`. `/forget` auf eine Medien-Id löscht hart: erst Archiv (Zeilenmetadaten, abgeleiteter Text, Hashes, Kopie der Datei unter `<Archiv>/<Agent>/media/`), dann wird die Medientabelle ohne die Zeile neu geschrieben (ein reines `delete` plus `optimize` lässt Text und Vektor in der Datendatei), die Blob-Datei entfernt (eine von einer anderen Zeile mitgenutzte bleibt), alte Tabellenversionen bereinigt und die Datendateien auf Id, Text und die 3.072 Vektor-Bytes geprüft. Eine belegte Sperre, ein Fund oder ein Fehler ergibt `delete_incomplete` mit Wiederholung (`retryIncomplete`), nie Erfolg; vor dem Neuschreiben liegt eine Sicherung der verbleibenden Zeilen. Jede Löschung schreibt einen Audit-Eintrag. Das Ergebnis listet die Snapshots, die das Medium noch halten (`findSnapshotsHoldingMedia`); Snapshots werden nie verändert. Wer die Textzeile derselben Nachricht vergisst, vergisst die Medienzeilen mit. `storage.retentionDays` setzt `expiresAt` bei der Aufnahme, `purgeExpired` entfernt abgelaufene Zeilen auf demselben Weg, `pruneArchive` löscht Archiveinträge nach `storage.archiveRetentionDays` (Standard 30) mit Audit, `collectOrphanBlobs` räumt Dateien ohne Zeile ab (Karenz 24 Stunden). Snapshots: `createSnapshot({ excludeStoreNames })` und `snapshot-store.mjs create --exclude-media` lassen `_media` und `.media-queue` weg (für `storage.snapshot: false`); die Namen stehen im Manifest, ein Vergleich übergeht sie, und eine Wiederherstellung übernimmt den lebenden Medien-Store, statt ihn in den `pre-restore`-Ordner zu schieben. Ohne Option bleibt alles wie bisher.
- **Medienraum, Re-Embedding angeschlossen (Option, nur mit `mediaSpace.enabled`):** `openclaw plur1bus media reembed [report|plan|run|pause|status]` und die Gateway-Methode `plur1bus.media.admin` (`operation: "reembed"`, `operator.admin`) laufen jetzt über die Re-Embedding-Maschine (neues Modul `lib/media/reembed-runtime.js`, erst beim ersten Aufruf geladen; ohne Block oder bei `enabled: false` wird nichts geladen und die Antwort ist `runtime_unavailable`). Immer eine ausdrückliche Admin-Aktion: `report` liest nur, `plan --target-profile` legt einen geplanten Lauf an und prüft den Anbieter, `run --id --token` startet die Kopie im Hintergrund. Der Worker der betroffenen Agenten ist während des Laufs pausiert, das Wartungs-Gate wird nur für das Einfrieren am Ende gehalten (die Engine reicht es über das Medien-Handle durch). Der Lauf endet bei `ready_to_switch`; das Umschalten des Medien-Stores auf die Generation ist nicht gebaut, der alte Raum bleibt aktiv und unverändert. Neu im Einbetter: eine Zeile, die erst beim Einbetten dauerhaft scheitert (fehlende oder veränderte Kopie, nicht aufbereitbar, abgelehntes Format, HTTP 4xx, HTTP 5xx außer 502/503/504 nach drei Versuchen, wie der Worker zählt), bricht die Migration nicht mehr ab: sie wird aus der Quellsicht ausgeschlossen, bleibt im alten Raum und steht im Bericht als `embed_failed` mit Grund. Die Liste liegt je Lauf in einer Datei und übersteht einen Neustart; Quellsicht, Zeilenzahl und beide Prüfungen sehen dieselbe Menge. Ein Ausfall des Endpunkts schließt nie eine Zeile aus. Der Copy-Driver und die Maschine sind unverändert.
- **Medienraum, Re-Embedding (Option, ohne Medienraum wirkungslos):** Die vorhandene Re-Embedding-Maschine plant und kopiert jetzt auch den Raum `media`, aber nur, wenn der Aufrufer den Medienraum einreicht (`dependencies.mediaSpace`, `rowEmbedders.media`, `sourceFilter` des Lance-Backends; neues Modul `lib/media/reembed.js`). Ohne diese Einreichung bleibt `space: "media"` abgelehnt und der Textpfad unverändert. Der Einbetter liest die Blob-Kopie (Hash geprüft), wandelt sie bei Bedarf mit ffmpeg hinter dem Admin-Schalter und fragt den Medien-Provider, ein Medium je Anfrage. Zeilen ohne nutzbare Kopie bleiben im alten Raum und sind nicht mehr suchbar (`blob_missing`, `too_large`, `no_decoder`, `blob_changed`, `rejected`, `modality_unsupported`); der Plan weist sie mit Zahl und Ids aus, der Bericht ist Teil des Plan-Digests. Der Quellfilter gilt für Zeilenzahl, Id-Liste, Batches und beide Validierungen. Medienzeilen laufen nur über den Copy-Driver (`apply` und `resume` lehnen ab), die Identität des Plans hat die Form des Medien-Stores, und `fingerprintId` geht bei Medienzeilen nicht in den Metadaten-Hash ein. Die Oberfläche (`media reembed`) kam später (siehe „Medienraum, Re-Embedding angeschlossen“).
- **Medienraum, Worker und Bildbeschreibung (Option, Standard aus; ohne `mediaSpace.enabled` wird nichts geladen, gestartet oder angelegt):** Neu sind `engine/jobs/media-embed.js` (Worker), `engine/jobs/media-describe.js` (Bildbeschreibung), `adapter/openclaw/register-media-worker.js` (Start und Stopp), `engine/commands/media-command.js` und `lib/media/reconcile.js`. Der Worker läuft nur im vollständig registrierten Gateway und nur bei `capture.mode: on`; ein `unref`-Timer, bei Doppelregistrierung oder Reload genau ein Worker (Besitzer wie bei der lokalen Instanz, `gateway_stop` bricht die laufende Anfrage ab und wartet). Pro Auftrag prüft er Pfad und Größe erneut (nur eigener Account, kein Symlink), bestimmt den Typ aus den Magic-Bytes, hasht, überspringt vorhandene Zeilen (die Zeilen-Id enthält den Hash), bereitet auf (ffmpeg nur hinter dem Admin-Schalter), legt die Kopie ab, bettet in der Hintergrundklasse ein und schreibt die Zeile. Drei Ausgänge, die sich nie vermischen: abgelehnt (Typ, `no_decoder`, Grenzen, Speichergrenze; Auftrag weg), zurückgestellt (Instanz nicht erreichbar, belegt, Wartungs-Gate zu, noch keine Medien-Identität; kein Versuch gezählt, der Durchlauf wartet mit Rückstau ab) und gezählter Fehler (`blob_missing`, unbrauchbare Antwort; begrenzte Wiederholungen mit Wartezeit). Die Bildbeschreibung (`describe.enabled`, `maxPerHour` Pflicht) läuft als eigene Liste je Agent über den Zweck `imageDescription` (Slot oder Endpunkt `vision`, Chat-Anfrage ohne Denkmodus, höchstens 600 Zeichen), speichert den Text mit `derivedTextMachine: true` und `derivedTextSource: image-description` und klassifiziert ihn mit den Regeln; die Stundengrenze steht in einer Datei und übersteht Neustart und Reload. Der Befehl `/plur1bus media status|run|reconcile` ist kein Job (`JOB_TABLE` bleibt bei 20 Namen) und nur mit Medienraum vorhanden; `run` und `reconcile` brauchen eine von Hand getippte Runde und die Admin-Berechtigung. Der Abgleichlauf (`reconcile.enabled`, Standard aus) liest die Transkript-Datenbank des Agenten nur lesend und speist dieselbe Aufnahme wie der Hook; er braucht ein ausdrückliches Zeitfenster. Das Löschen pausiert den Worker des Agenten (`withWorkerPaused`), die Aufbewahrung, der Archivablauf und das Einsammeln verwaister Kopien laufen alle sechs Stunden aus dem Worker.
- **LiteRT-LM, Modellname mit Backend-Suffix (Option, nur `backend: "litert-lm"`):** LiteRT-LM liest `model` als `<id>[,<backend>[,<max-tokens>]]` und nimmt ohne Backend das Default aus den Modell-Metadaten (kann `gpu` sein). Erlaubt ist jetzt genau `,cpu`, `,gpu` oder `,npu`, danach optional `,<positive Ganzzahl>`: im Profilfeld `model` (nur Backend `litert-lm`) und in `endpoints[].mediaEmbedding.model` (nur Endpunkt mit `litert-lm`). Neues Modul `lib/local-inference/litert-model-name.js`; Decision, Text-Embedding, llama-server, `endpoints[].model` und Platznamen verbieten das Komma weiter. Der verwaltete Platz `media` sendet `<id>,cpu` (Suffix aus dem Katalog) für Anfragen, Probe und Canary; zuvor ging nur die Id ohne Backend hinaus. Das Suffix gehört zur Identität: es steht im Modellnamen des Profils und damit im Fingerprint; ein Endpunkt muss dasselbe Suffix wie sein Profil tragen. Profile ohne Suffix behalten ihre Identität. Die Bereitschaftsprüfung des Platzes vergleicht die Id ohne Suffix mit `GET /v1/models`.
- **Medienraum, ffmpeg und Aufbereitung (Option, ohne Config wirkungslos):** Neue Module `lib/media/sniff.js` (Typbestimmung per Magic-Bytes: JPEG, PNG, WebP, GIF, OGG/Opus, OGG/Vorbis, MP3, WAV, FLAC, MP4) und `lib/media/transcode.js`. System-ffmpeg läuft nur hinter dem Admin-Schalter `mediaSpace.transcode.ffmpeg`, wird nur erkannt (`ffmpegPath` oder `PATH`) und nie heruntergeladen. Feste Argumentliste ohne Shell, Eingangsformat per `-f` aus dem Sniff erzwungen, Eingabe als Datei in einem 0o700-Temp-Ordner, Zeit-, Eingabe-, Ausgabe- und Dauergrenze, `prlimit`, `nice` und `ionice` wo vorhanden; stderr wird nie gespeichert oder geloggt (nur Exit-Code, Zeilenzahl, Fehlerklasse). Audio wird zu WAV 16 kHz mono, WebP zu JPEG, große Bilder auf `blob.imageMaxEdgePx` verkleinert. Ohne ffmpeg gehen nur MP3, WAV (FLAC erst nach bestätigter Tiefenprobe) und JPEG/PNG unverändert durch, alles andere ergibt `no_decoder`. `probeFfmpegOggOpus` liefert die Tiefenprobe mit einer festen OGG/Opus-Probe.
- **Medienraum, Config und Sperren (Option, ohne Config wirkungslos):** Neuer Block `mediaSpace` (Standard aus; `enabled`, `modalities`, `capture` mit `mode` `off|shadow|on`, `sinceMs` und `chatKinds`, `blob`, `transcode`, `describe`, `recall`, `storage`, `reconcile`) mit eigenem Normalisierer `lib/media/config.js`, der nur bei vorhandenem Block geladen wird. `capture.mode: on` verlangt `capture.sinceMs` und die Betriebsgrenzen (`maxFileBytes`, `maxBlobBytes`, `maxStoreBytes`, `maxAudioSeconds`, `maxImagePixels`, `describe.maxPerHour` bei Beschreibung), die Messschwellen (`maxSlots`, `relativeGate`, `minScore`) für `recall.mode: on`. Das Medien-Archiv läuft nach `storage.archiveRetentionDays` ab (Standard 30 Tage, nur bei aktivem Medienraum). In `localInference` sind `uses.mediaEmbedding` und neu `uses.imageDescription` für Administratoren geöffnet; neu sind `endpoints[].mediaEmbedding` und `endpoints[].description` mit je eigener Egress-Bestätigung an den Host-Hash (die Medien-Bestätigung deckt auch die Anfragetexte, eine Text-Bestätigung gilt nie für Medien), `local.slots.media`, `local.slots.vision`, `local.litert` (`python`, `wheelDir`, optional `cpuList`), `local.backend: litert-lm` und `embeddingProfiles[].media`. Ohne die neuen Schlüssel ist die normalisierte Config bytegleich zu vorher (Test gegen eine Aufnahme von 0ffa0d42), `/plur1bus state` zeigt die Medienzwecke erst, wenn sie nicht `off` sind. Installation, Download, Start und Freigaben bleiben Admin-Aktionen; Verbraucher folgen in späteren Paketen.
- **Medienraum, Speicher (Option, ohne `mediaSpace.enabled` wirkungslos):** Eigener Store je Agent unter `_media/<agentId>` (768 Dimensionen, eigene Einbettungs-Identität, Spalten für Modalität, Hashes, Blob-Verweis und -Zustand, Maße und abgeleiteten Text), geführt über einen zweiten Pool mit Schreibsperre am Wartungs-Gate; ein Lesezugriff legt nie ein Verzeichnis oder eine Tabelle an, ein fehlender Store gilt als leer. `MemoryDB` und `AgentDbPool` nehmen dafür die Option `extraFields` an (Standard keine, das Textschema bleibt unverändert). Die Zeilen-Id ist aus Quellnachricht, Position und Original-Hash abgeleitet, ein erneuter Lauf überschreibt statt zu duplizieren. Die Dateikopie (`blobs/<sha256[0:2]>/<sha256>.<ext>`, Verzeichnisse 0o700, Dateien 0o600) wird über eine temporäre Datei und `rename` abgelegt, lehnt Symlinks ab und hält `maxBlobBytes` und `maxStoreBytes` ein (ohne gesetzte Grenzen wird nichts geschrieben). Das Raumregister gehört der Instanz und berührt den Textraum-Stempel nicht. Die Engine hängt den Medienraum nur bei `mediaSpace.enabled: true` ein und lädt das Modul erst beim ersten Zugriff.
- **Medienraum, Instanz-Erweiterung (Option, ohne Medien-Schlüssel wirkungslos):** Die gemeinsame Inferenz-Instanz kennt die Bedarfe `mediaEmbeddings` (je Modalität Bild und Audio) und `vision` und die Zwecke `mediaEmbedding` und `imageDescription`; ein Medien- oder Vision-Bedarf läuft nur für seinen eigenen Zweck und nie auf dem Text- oder Chat-Slot, umgekehrt bedient der Slot `media` oder `vision` nie einen Textbedarf. Verwaltete Slots `media` (LiteRT-LM, eigener Satz Loopback-Routen `MEDIA_ROUTES` mit Größengrenze für die Anfrage) und `vision` werden Kandidaten. Jeder Zweck hat seine eigene Egress-Bestätigung: ein nur für Medien oder Beschreibung bestätigter Host bekommt keine Text-Probe und keinen Text, ein nur für Text bestätigter Host keine Medien. Die Medienprobe sendet nur feste Konstanten (kleines JPEG, kleine WAV, nie OGG/Opus), prüft Vektorlänge und Normierung und lehnt `llama-server` als Medien-Embedding-Endpunkt ab, ohne etwas zu senden; die Tiefenprobe für Audio meldet `wav-ok` und, nur mit dem ffmpeg-Schalter und der Wandlung aus `lib/media/transcode.js`, `ogg-via-ffmpeg-ok`. Der Medienraum hat einen eigenen Fingerprint (Modalitäten und Vorverarbeitung gehen über `prefixScheme` ein, Textprofile behalten ihre Kennung), je Modalität einen Canary (`media.canary.<modalität>`; ohne gemessene Toleranz besteht er nie) und wechselt den Endpunkt nur zu einem Kandidaten mit bestandenem Canary. Ein Endpunkt mit `litert-lm` und Medienblock bedient eine Anfrage zur Zeit. Neu ist `lib/providers/embedding-media-inference.js` (`embedMedia` mit Batch 1, Byte-Hash-Cache, Zusammenlegen gleicher Anfragen, `embedText` für den Textvektor im Medienraum; OGG/Opus und WebP werden vor dem Senden abgelehnt). Ohne Medien-Schlüssel bleibt der Status der Instanz unverändert und kein Medienmodul wird geladen.
- **Lokale Instanz, erster Endpunkt in der Oberfläche:** Die Karte "Lokale Instanz" erscheint für Admins (`controlUi.writeActions: "all"` und `operator.admin`) jetzt auch ohne `localInference`-Block, leer und mit dem Formular "Endpunkt hinzufügen" (Adresse, Name, Priorität, Schlüssel-Env); die Bestätigung des Datenabflusses ist dort ein eigener Schritt nach dem Hinzufügen. Hat der Katalog Einträge, bietet die Karte "Herunterladen" für den lokalen Chat-Slot. Es gelten die vorhandenen `instance.*`-Admin-Aktionen; ohne Admin bleibt alles unsichtbar, `/plur1bus state` bleibt ohne Config unverändert. Die Karte liest nur den Status der Instanz (kein Netzwerkzugriff, keine Probe, kein Start, kein Download), bis du etwas auslöst.
- **Gemeinsame Inferenz-Instanz, Kern (Option, ohne Config wirkungslos):** Neuer Block `localInference` mit Zweck-Schaltern (`uses.decision`, `uses.embeddingTarget`, je `off`, `auto`, `gpu` oder `local`, Standard `off`; `mediaEmbedding` bleibt gesperrt), bis zu acht externen Endpunkten, Embedding-Profilen, verwaltetem lokalem Rückfall und Probe-Zeiten. Der Kern prüft Endpunkte mit der Adressrichtlinie des Decision-Clients, verlangt für jeden Endpunkt eine an den Host-Hash gebundene Bestätigung des Datenabflusses, probt leicht (`/health`, `/v1/models`) und tief (Chat, System One, Embeddings mit Dimension, Norm und optionalem Canary-Vektor), wählt klebrig nach Priorität mit Breaker, Backoff und Rückkehr-Hysterese und setzt nie einen Embedding-Endpunkt mit anderem Vektorraum ein. Dazu eine Warteschlange (interaktiv vor Capture vor Hintergrund) und `createLoopbackFetch({ routes })`; `hostLoopbackFetch` bleibt unverändert. `embedding.provider` kennt zusätzlich `local-inference` (Profil über `embedding.instance.profile`); der Embedding-Fingerprint bekommt das optionale Feld `backend` (bestehende Kennungen bleiben gleich). Das Skript `scripts/localInferenceCanary.mjs` erzeugt den Referenzvektor eines Profils. Installation, Start, CLI und Dashboard folgen in weiteren Paketen; nichts startet ohne ausdrückliche Admin-Aktion.
- **Gemeinsame Inferenz-Instanz, lokaler Rückfall (Option, ohne Config wirkungslos):** Zwei verwaltete llama-server-Slots, `chat` und `embedding`, nur auf `127.0.0.1` mit freiem Port und einem Bearer-Schlüssel je Start (Schlüsseldatei `0o600`, nach dem Ende gelöscht), niedrigerer Prozessrang, höchstens drei Neustarts in zehn Minuten, danach `failed` bis zur Admin-Aktion `restart`. Die Thread-Summe beider Slots bleibt bei höchstens Kerne minus 2. Gestartet wird nur, was im gespeicherten Soll-Zustand `local.slots.<slot>.run` auf `true` steht (Standard `false`); kein Turn, Recall oder Probe startet je einen Server. Die Installation nutzt nur feste Hashes (llama.cpp b12971 und die Chat-Modelle `d1-2b`, `kev-4b`), übernimmt vorhandene Downloads aus `_local-decision` erst nach Hash-Prüfung (Hardlink, sonst Kopie, kein zweiter Download) und nimmt ein Embedding-Modell nur per `install --file <pfad> --sha256 <hex> --embedding-profile <id>` ohne Download; der Embedding-Katalog bleibt ohne Pin (`artifact_not_pinned`). Der Controller führt alle Admin-Operationen aus (Endpunkte, Profile, Zweck-Schalter, Installation, Start, Stop, Neustart, Entfernen, Probe) und schreibt `localInference` über einen eigenen Config-Writer ohne Neustart-Auslöser aus dem Stand der Datei. Ohne `localInference` bleibt er schlafend: kein Timer, kein Besitzer, kein Prozess. Die RPC-Methoden und die CLI folgen in einem weiteren Paket.
- **Gemeinsame Inferenz-Instanz, Verbraucher (Option, ohne Config wirkungslos):** Mit `localInference.uses.decision` ungleich `off` bedient die Instanz die Route `local` des Decision-Clients: Der Handle nimmt je Anfrage ein Lease (Warteschlange, Failover, Breaker und Rückkehr wie im Kern), setzt die echte Anmeldung und das Modell des Endpunkts erst beim Senden ein und bucht Erfolg, Fehler und Zeitüberschreitung zurück. Die gemessene System-One-Zeit des Endpunkts ersetzt den langsamen CPU-Vorgabewert (`estimateMs`), Host und Bestätigung eines Endpunkts erscheinen im Status (`egress-blocked`, `über Instanz <Name>`). Der Decision-Controller startet seinen eigenen d1/kev-Server dann nicht mehr (nie zwei lokale Server); mit `uses.decision = off` bleibt alles wie in 7.26.2. Der Chat-Wire (`decision.wire = "chat"`, experimentell, Prompt ungemessen, nicht aktivieren) schickt die Fragen an `/v1/chat/completions` und prüft die Antwort wie jede andere. Neuer Embedding-Provider `local-inference` (Profil statt URL, Präfixe je Zweck, höchstens 16 Texte je Anfrage, Dimension und Endlichkeit je Vektor, nie ein anderes Profil, sonst `EMBEDDER_UNAVAILABLE`); der Fingerprint hängt nur am Profil, nie an Adresse oder Port. Re-Embedding kennt Instanz-Ziele `instance-<Profil>` (Zielliste und Auflösung mit optionalem `instance`-Argument; ohne es unverändert) und schreibt beim Umschalten nur `provider`, `dimensions` und `instance.profile`, nie eine Adresse.
- **Gemeinsame Inferenz-Instanz, CLI, Gateway-Methoden und Dashboard (Option, ohne Config wirkungslos):** `openclaw plur1bus instance <verb>` (`status`, `list`, `add`, `remove`, `probe`, `select`, `install`, `start`, `stop`, `restart`, `uninstall`, `acknowledge-egress`, `revoke-egress`, `profile add|remove|list`; Exit-Code 1 bei `ok: false`, fremde Optionen werden abgelehnt) neben `plur1bus decision`. Die Gateway-Methode `plur1bus.instance.status` braucht `operator.read`, `plur1bus.instance.admin` `operator.admin` mit strenger Feldprüfung. Die Dashboard-Karte "Lokale Instanz" (nur mit `localInference`) zeigt Zwecke, Endpunkte mit Fähigkeits-Chips, ein Formular mit Bestätigung der Datenweitergabe und den lokalen Rückfall; die Aktionen `instance.*` sind Admin-Stufe, stehen nur in der Admin-Liste und schreiben nie einen Schlüssel ins Audit. `/plur1bus state` und die Projektion bekommen nur mit Config eine Zeile bzw. den Schlüssel `localInference`. Neu: `docs/local-inference.md`, `docs/security-local-inference.md` (Download-Hosts und Hashes), Abschnitte in `docs/configuration.md` und `docs/reembedding.md`.

### Geändert

- **Dashboard, Embedding-Karte:** Die Karte zeigt jetzt den Neo-Schritt (Zustand, Fortschritt je Workspace) und bietet mit `operator.admin` Neo-Vektoren neu einbetten, pausieren und überspringen (mit Bestätigung), Nachziehen (Catch-up mit Token) sowie die Bereinigung alter Generationen (Trockenlauf, Löschen mit Bestätigung). Alle Aktionen sind Admin-Aktionen und nur mit der jeweiligen Fähigkeit verfügbar; die serverseitige Seite zeigt den Stand nur lesend. Ohne Migration und ohne Admin-Sitzung ändert sich nichts.
- **Re-Embedding, Neo-Vektoren:** Vektoren von Verhaltenskarten und Turn-Journal werden im Neo-Sidecar je Generation ebenfalls neu eingebettet, aus `statement` bzw. `content` der jüngsten Journal-Revision (nie aus `rebuildCandidateIndex`), fortsetzbar wie die Kandidaten. Einträge ohne Text werden je Workspace gemeldet (`missing`, `missingIds`), nicht erfunden.
- **Messergebnisse veröffentlicht (`docs/benchmarks.md`):** Die Stichprobe 7.27.0 auf LOCOMO (180 gepaarte Fragen, 78,9 % gegen 79,4 % bei 7.21.11, Differenz -0,56 pp, Grenze 3 pp vorab festgelegt) bestätigt den Stand 7.21.11; LongMemEval-S und GroupMemBench wurden nicht neu gemessen. Aggregate unter `bench/results/2026-12-12-locomo-check-727/`.

### Behoben

- **App „Skills & Kuratierung“, Feinheiten:** Der Host-Modus erscheint übersetzt („Kurator: nur Entwürfe (propose)“, „Kurator archiviert nach 30 Tagen (auto)“, „Lernen aus (off)“, „unbekannt“) statt roh. Relative Zeiten nennen volle Stunden ohne „0 min“ und ab 24 Stunden Tage („vor 2 Tagen“ statt „vor 55 h 34 min“; gilt für die ganze App und für `/plur1bus skills host`). Der Knopf im Abschnitt „Im Workshop passiert“ heißt „Workshop abgleichen“ (nicht mehr wie der Knopf der Kopfleiste), der Admin-Hinweis dort spricht von Entwürfen statt von Skills. Befehle in den Admin-Hinweisen stehen als Code-Spans ohne rohe Backticks. Zeitangaben in Ereigniszeilen und Kartenköpfen brechen auf schmalen Bildschirmen nicht mehr mitten im Wert um.
- **Skill Workshop, archivierte Ziele und Rückzug:** Ein Update-Vorschlag auf einen Skill, den der Workshop archiviert hat (etwa durch den Kurator nach 30 Tagen ohne Nutzung), scheiterte mit dem Sammeltext „Der Skill Workshop hat die Änderung abgelehnt“. PLUR1BUS erkennt das Archiv jetzt (nur bei `live === false`) und meldet es mit eigenem Code (`workshop_target_archived`) und Skillnamen im Dashboard und in Telegram; ebenso `workshop_base_changed`, `workshop_revision_changed`, `workshop_draft_queue_full` (volle Warteschlange, vorab aus der ohnehin gelesenen Liste erkannt), `workshop_invalid_name`, `workshop_too_large` und `workshop_target_exists`. Ablehnen liest weiter nie live. Der Skill Miner überspringt archivierte Namen (Zähler `skippedArchivedTarget`), merkt sich deterministisch gescheiterte Veröffentlichungen 3 Tage (`archived_target`, `publish_failed`; Transport- und Zeitfehler nie) und ruft bei voller Warteschlange den Host im Rest des Laufs nicht mehr auf (`workshopQueueFull`). „Zurückziehen“ läuft über `skills.workshop.archive` (rückholbar, mit Audit-Eintrag) statt über das Löschen des Verzeichnisses; die Texte sagen „archiviert“. Die zurückgezogene API `skills.proposals.*` wird nicht mehr bei jedem Lauf zuerst probiert (Merker je Host-Objekt, 6 Stunden). Ohne Schalter keine zusätzlichen Host-Aufrufe.
- **Medienraum, Verwerfen-Token an Umfang gebunden und Abschluss nach dem Entfernen (Fehlerbehebung, Befund der Prüfung):** Das Token von `reembed token --for discard-previous` hing nur am Plan des Datensatzes; ein Token für `previous` löschte damit auch alle Halter samt zurückgebliebener Zeilen. Es ist jetzt an Scope und die betroffenen Generationen gebunden (`reembed token --for discard-previous --scope previous|holder|rolledBack`; ohne `--scope` gilt der Standard von `discard`, die Karte der App schickt den Scope mit). Ein Token für einen anderen Umfang gibt `invalid_token` und wird nicht verbraucht. Beim Verwerfen einer zurückgerollten Generation bleibt der Datensatz nicht mehr auf `rolled_back` hängen, wenn nach dem unumkehrbaren Entfernen die Blob-Bereinigung scheitert (zum Beispiel `workspace_unknown`): der Fehler wird protokolliert und als `media.reembed.rolledback_discard_blobs_failed` ins Audit geschrieben, `discarded` wird auf jeden Fall gesetzt. Das Messwerkzeug hat Tests für den Deckel unter der ersten Schätzung und für gleichzeitige Reservierungen.
- **Medienraum, Profil-Ids im Status und Karte ohne Register-Zähler (Fehlerbehebung, Befund aus dem Testgateway):** `reembed.profile.activeId` und `configuredId` waren immer `null`, weil der Worker nur Quelle und Flags lieferte. Er liefert jetzt die Ids (nur code-förmige Profil-Ids, nie Pfade oder Texte); beide Karten zeigen die Zeile "Profil: aktiv X, konfiguriert Y" mit Hinweis bei Abweichung. Der Zähler `epoch` des Registers springt je Verwerfen mehrfach (jede Stufe `discardPending`, `discarding`, Entfernen ist ein eigener Schreibschritt für den Absturzschutz) und wird in den Karten nicht mehr als "Stand" gezeigt. `docs/media-space.md` nennt jetzt genau, dass `plur1bus.media.status` ohne Block nichts lädt, `plur1bus.media.admin` beim ersten Aufruf aber `lib/media/admin.js` mit seinen Modulen.
- **Medienraum, Verwerfen erreicht jede Generation, die die Zeile hält (Fehlerbehebung, Befund aus dem Testgateway):** `reembed discard --scope previous --delete-stranded` löschte eine zurückgebliebene Zeile nur in der verworfenen Generation. Eine Kopie in einer anderen behaltenen Generation (Rolle `holder`, etwa nach einer Gegen-Migration) blieb stehen, obwohl Archiv, Grabstein und Audit sie als gelöscht führten. Der harte Löschpfad läuft jetzt über alle Sichten außer der aktiven (neu: `exceptGenerations`, die aktive Generation wird nie angefasst; eine Zeile, die dort lebt, zählt nicht als zurückgeblieben). Das Audit nennt alle Generationen (`media.deleted.generations`, `media.reembed.previous_discard.deletedFromGenerations`).
- **Medienraum, ältere Generationen verwerfen (Fehlerbehebung):** Nach einer Gegen-Migration blieb die Ursprungsgeneration als `holder` im Register, und es gab keinen Weg, sie zu verwerfen. Neu: `reembed discard --scope holder` (Token `discard-previous`, `--delete-stranded` bei zurückgebliebenen Zeilen, Bestätigungsdialog; alle Halter in einem Aufruf). Status: `can.discardHolder`, `discardPreview.holder`; die Karte der App hat einen eigenen Knopf (de/en). `can.rollback` ist nur noch `true`, wenn eine alte Generation (`previous` oder `holder`) noch gehalten wird; ohne sie bleibt der Weg über `plan --target-profile <altes Profil>`.
- **Medienraum, Blobs nach dem Verwerfen einer abgelösten Generation (Fehlerbehebung):** Die Blob-Datei einer Zeile, die nur diese Generation hielt, blieb in `_media/<Agent>/blobs` liegen. Sie wird jetzt entfernt, sobald keine verbleibende Sicht sie mehr referenziert (dieselbe Referenzprüfung wie beim harten Löschen, mit Audit `media.blobs.removed`); das Archiv hält eine Kopie. Setzt ein zweiter Aufruf einen abgebrochenen fort, übernimmt die Waisen-Sammlung die Dateien.
- **Medienraum, Halter je Raum (Fehlerbehebung, Befund aus dem Testgateway):** Der Auswähler führte den Halter eines Medienraums und die feste Wahl je Zweck und Modalität, aber ohne das Profil. Ein Re-Embedding-Ziel mit anderem Medienprofil war ohne gespeicherten Canary nicht planbar (`target_unavailable`), und während eines Plans oder Laufs verlor der Worker des aktiven Profils seinen Endpunkt (`no_candidate`). Halter und Wahl gelten jetzt je Profil-Fingerprint. Ein Wechsel des Halters innerhalb desselben Raums braucht weiter einen bestandenen Canary; das Planen eines Ziels braucht keinen, der Canary des Zielprofils wird vor dem Umschalten geprüft, sofern er gespeichert ist.
- **CLI-Optionen kollidieren nicht mehr mit globalen Host-Optionen:** Der Host (OpenClaw 2026.12.4) liest `--profile` an jeder Stelle der Kommandozeile als globale Option und wechselt damit das Profilverzeichnis, bevor das Plugin sie sieht. Umbenannt: `plur1bus-reembedding ... --profile` und `plur1bus media reembed plan --profile` heißen jetzt `--target-profile`; `plur1bus media endpoint --profile` und `plur1bus instance install --profile` heißen `--embedding-profile`. Gateway-Felder (`profile`) bleiben. Ein Test prüft alle registrierten Plugin-Optionen gegen die globalen Host-Optionen (`--profile`, `--dev`, `--log-level`, `--container`, `--no-color`, `--help`, `--version`).
- **Re-Embedding, Nachbesserungen aus der Prüfung:** Ein Ziel mit eigener Adresse folgt keinem Redirect mehr (ein 307/308 hätte die Erinnerungstexte an einen nicht bestätigten Host geschickt) und prüft die aufgelösten Adressen wie der Decision-Client; ein Name, der auf Metadaten-Adressen zeigt, wird vor dem Senden abgelehnt. Ein handgeschriebener Plan für eine eigene Adresse braucht ein eigenes `secretRef`; Schlüssel anderer Adressen (`OPENAI_API_KEY`, `COHERE_API_KEY` und weitere) werden nie dorthin gesendet. Die Ablehnung ohne Bestätigung nennt weder Zugangsdaten noch Query einer Adresse. Der Delta-Nachzug beim Umschalten bricht beim Gateway-Stopp ab, zählt die Haltezeit ab Eintritt in die Sperre (auch für Inventar, hängende Provider-Aufrufe und Wiederholungspausen) und markiert nur vorübergehende Fehler als `retryable` (nicht mehr Budget-, Tabellensatz- und Zeilenzahlfehler). `apply`/`resume` rufen für Copy-Driver-Migrationen `validate` des Coordinators nicht mehr auf. Das Inventar überspringt Punkt-Verzeichnisse im Datenordner (`.adaptive-learning` ließ Plan und Schätzung nach einer Bestätigung mit „Invalid agent ID“ scheitern).
- **Re-Embedding, Umschalten mit Delta-Nachzug:** `switch` lehnte ab (`reembedding_source_changed`), sobald seit der Validierung irgendetwas in die Quelltabellen geschrieben worden war; im laufenden Chatbetrieb konvergierte das kaum. Das Umschalten zieht die Schreibvorgänge jetzt unter dem ohnehin gehaltenen Gate nach (Delta-Logik, Identitäts-, Dimensions- und Rücklesekontrolle wie im Freeze, danach Zeilenzahlprüfung), begrenzt durch `freezeMaxMs`. Reicht die Zeit nicht, bleibt die Migration `ready_to_switch` und `switch` endet mit dem wiederholbaren Code `reembedding_catchup_timeout` (bei zu großem Delta `reembedding_catchup_too_large`). Chat-Ruhe ist für das Umschalten nur noch empfohlen. Ohne Re-Embedding ändert sich nichts.
- **Re-Embedding, Wiederanlauf aus `validating`:** Stirbt der Prozess nach dem Schreibstopp, stand die Migration in `validating`, die Sperre war weg und nur noch `cancel` blieb; die Validierung scheiterte nach Schreibzugriffen immer mit "source version drift", der Kopierfortschritt ging verloren. Bei Migrationen der Kopie erlaubt der Zustandsspeicher jetzt `validating` nach `running`; `run`, `validate --catch-up` und die Dashboard-Knöpfe "Fortsetzen" und "Nachziehen" setzen sie zurück, behalten den Fortschritt und lassen Delta-Durchgang, Schreibstopp und Validierung wie im Normalablauf folgen. `validate` ohne Token lehnt solche Migrationen mit einem Hinweis ab. Migrationen ohne Kopiefortschritt bleiben unverändert.
- **Re-Embedding, Bestätigung je Host für eigene Adressen:** Ziele mit eigener Adresse (`openai-compatible` mit `--base-url`) schicken Erinnerungstexte an diesen Host und brauchen jetzt eine Bestätigung des Datenabflusses, gebunden an den Host-Hash des Decision-Clients (kein zweites Verfahren). Ohne sie sind Planung (auch Trockenlauf), Start der Kopie, Validierungs- und Umschalt-Probe und `estimate --probe` gesperrt; die Meldung nennt den Host und den Befehl. Das Zählen ohne Probe, der OpenAI-Standardweg, lokale Modelle und Instanz-Ziele bleiben unverändert. Setzen und Widerrufen nur per Admin: CLI `plur1bus-reembedding acknowledge-egress|revoke-egress|egress` und Aktion in der Embedding-Karte (`operator.admin`, mit Bestätigungsdialog); jede Änderung steht im Audit. Gespeichert in `control/reembedding-egress.json`; ändert sich der Host, gilt die Bestätigung nicht mehr.
- **Re-Embedding und Instanz, Nachbesserungen:** Die Neo-Sidecar-Kopie meldet Fehler vor dem eigentlichen Lauf (zum Beispiel eine noch nicht laufende Instanz) als Zustand `failed` statt als unbehandelte Ablehnung. Wirft ein `body`- oder `validate`-Callback einer Instanz-Anfrage, wird der Platz in der Warteschlange wieder freigegeben. Re-Embedding-Ziele mit eigener Adresse nehmen keinen Schlüsselnamen an, der zu einer anderen Adresse gehört (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY` und weitere). Ein kurzer Ausfall des Embedding-Anbieters (Instanz startet neu, noch kein Kandidat) beendet die Kopie nicht mehr; der Treiber wartet bis zu zehn Minuten je Batch. Eine neue Planung setzt keine Migration mehr auf `failed`, deren Kopie der Treiber schon gestartet hat. Dazu: Dateizustand `unsupported` im Dashboard, ausführlicherer Admin-Hinweis, fehlende Quelle in den Quellen-Guards, Dokumentseiten der Instanz im Paket und in `.gitignore`.
- **`local-inference` klar abgelehnt, wo es nicht geht:** `reindex-provider`, `reembed-clean`, `embed-promoted-memories` und `auto-capture-lancedb` laufen ohne die gemeinsame Inferenz-Instanz des Gateways und brachen mit `embedding.provider: local-inference` mit "uses.embeddingTarget must not be off" ab. Sie lehnen jetzt früh ab und nennen Anbieter, Grund und Alternative (Re-Embedding über `plur1bus-reembedding`, oder das Gateway einbetten lassen). `embedding.routes` mit Anbieter `local-inference` wird bei der Normalisierung mit dem Pfad der Route abgelehnt (`embedding.routes[1].identity.provider`) und im Schema verboten. Die Schätzung des Re-Embeddings weist für Instanz-Ziele "keine API-Kosten (eigene Instanz)" aus statt "Preis unbekannt"; die Dauer kommt weiter aus der bisherigen Schätzung. Ohne `local-inference` ändert sich nichts.
- **Medienraum, Nachbesserungen aus der Prüfung (Worker, Löschen, ffmpeg):** Das Aufräumen des Workers lief innerhalb des eigenen Durchlaufs und wartete über `withPaused` auf diesen Durchlauf: Sobald eine Zeile abgelaufen war, hing `runOnce` für immer, der Timer stand still und `stop()` lief in den Timeout von `gateway_stop`. `withPaused` wartet jetzt nur auf die laufenden Aufträge des Agenten, nicht auf das Aufräumen. Ein hart gelöschtes Medium kommt nach 30 Tagen nicht mehr zurück: Das Löschen legt einen Grabstein (`.media-queue/<Agent>/deleted/<Zeilen-Id>`) an, den das Aufräumen der Seen-Marken nie anfasst, und der Worker lehnt ein Medium mit Grabstein ab. `delete_incomplete` hat einen Wiederholungsweg: Das Aufräumen und `media purge` prüfen offene Fälle erneut; `pending-verify-*` (Klartext der entfernten Zeilen), `rewrite-backup-*` und Blob-Kopien ohne lesbaren Archiv-Eintrag laufen mit `archiveRetentionDays` ab (mit Audit). ffmpeg läuft mit einer Minimal-Umgebung (`PATH`, `TMPDIR`, `HOME`, `LANG`) im Temp-Ordner, ohne Gateway-Schlüssel. Ein Medium, das der Endpunkt nicht decodieren kann (HTTP 500 jedes Mal), blockiert die Warteschlange nicht mehr: Nach drei 5xx-Antworten zählt es als Versuch und fällt nach `maxAttempts`; 502, 503 und 504 gelten weiter als Ausfall ohne Zähler. Die stündliche Grenze der Bildbeschreibung wird zurückgegeben, wenn keine Anfrage einen Endpunkt erreicht hat (`no-candidate`, `busy` und Ähnliches). Eingereihte Gruppen-Aufträge werden nach dem Abschalten des Gruppen-Schalters verworfen (`rejected_chat_kind_off`). Die Jobdatei wird vor der Seen-Marke geschrieben (ein Absturz dazwischen verliert das Medium nicht mehr), verwaiste `*.tmp`-Dateien der Warteschlange werden aufgeräumt.
- **Medienraum, Oberfläche und Berichte aus der Prüfung:** Der Schalter "Bildbeschreibung" der Dashboard-Karte hat ein Feld für die Beschreibungen pro Stunde (ohne gültige Zahl wird nichts gesendet, der Server verlangt sie sonst mit `limits_required`). Die Karte zeigt Zwecke, lokale Plätze und Canary-Zustand je Endpunkt; Modalitäts- und ffmpeg-Schalter gibt es weiterhin nur im CLI (`media enable|disable --modality`, `media ffmpeg`). Der LiteRT-Hinweis im Egress-Dialog erscheint in CLI und Dashboard nur für einen Embedding-Endpunkt mit Backend `litert-lm` (`media status` nennt dafür `backend`). Beim Re-Embedding des Medienraums gelten abgelaufene Bestätigung, abgelehnte Adresse und fehlende Fähigkeit (`credential-rejected`, `url-policy`, `capability-missing`, `no-credential`) als `EMBEDDER_UNAVAILABLE` statt als Fehler der Zeile. `canonicalJson` des Re-Embedding-Hashes behandelt BigInt (int64, auch `validFrom`/`validUntil` von Textzeilen) und wirft nicht mehr; für Textzeilen mit solchen Werten ersetzt das den früheren TypeError. Die Karte "Lokale Instanz" zeigt in der Zeile Medien-Embedding den Zusatz "(gesperrt, kommt später)" nicht mehr, auch ohne die neuen Schlüssel: gewollt, weil die Aussage nicht mehr stimmt. `media reembed` war an dieser Stelle noch nicht angeschlossen; der Anschluss steht im Eintrag „Medienraum, Re-Embedding angeschlossen“. Die Gateway-Methoden `plur1bus.media.status` und `plur1bus.media.admin` und der CLI-Zweig `media` sind bewusst auch ohne `mediaSpace`-Block registriert (das erste Einschalten läuft über sie); das ist die einzige Ausnahme von der Aus-Parität bei den Methoden und jetzt dokumentiert und getestet (`tests/media-register-default.test.js`, Import-Spione über alle Medienmodule).
- **Re-Embedding, Embedding-Drain:** Der Drain der Neo-Embedding-Queue hält beim Umschalten an, solange die Raummarke des Sidecars nicht zum Raum der Engine passt. Vektoren, die er in diesem Fenster nicht schreiben darf, gelten nicht mehr als verarbeitet; die Queue-Einträge bleiben offen und werden nach dem Wechsel nachgezogen. Ohne Migration unverändert.
- **Re-Embedding, Sperrzeit:** Das Zeitlimit für die Sperre der Schreiber (`freezeMaxMs`) gilt jetzt auch für Validierung und Prüfabfragen. Überschreitet eine davon es, wird die Sperre aufgehoben und die Migration endet mit `validation_timeout`.
- **Re-Embedding, Neo-Vektoren:** Die Übernahme der Neo-Vektoren wird vor dem ersten Arbeitsbereich vermerkt. Ein Absturz mittendrin wird beim Start zurückgenommen, und die Sicherung bleibt erhalten. Schlägt dabei die Wiederherstellung fehl, bleibt das als unvollständig vermerkt.
- **Re-Embedding, Umschalten:** Schlägt das Schreiben der Config beim Umschalten fehl und die Config nennt weiter die Quelle, endet die Migration sofort als `failed`, statt die Sperre bis zum nächsten Start zu halten.
- **Capture:** Das Gate wird je Turn nur einmal gelesen; ein zurückgestellter Turn läuft nicht mehr doppelt. Wird ein zurückgestellter Turn nachträglich verworfen, steht das im Log.
- **Re-Embedding, Absturz beim Zurückschalten:** Ein Absturz zwischen `rollback_planned` und `rolling_back` blockiert neue Pläne nicht mehr. Der Start löst den Zustand auf (die Config wurde nie angefasst, die Migration endet wieder als `completed`; nennt die Config schon die Quelle, läuft der Rückweg weiter) und schreibt einen Eintrag ins Löschprotokoll.
- **Re-Embedding, Neo-Raummarke:** Blieb nach einem Absturz oder einem unterbrochenen Zurückspielen die Übernahme der Neo-Vektoren bei einer beendeten Migration (`failed`, `cancelled`, `rolled_back`) stehen, spielt der Start sie zurück, solange die Config nicht deren Ziel nennt und keine spätere Migration umgeschaltet hat.
- Fehlertexte im Aufräumbericht werden geschwärzt; die gedrosselte Bereinigung läuft während der Sperre still durch.
- **Wissensübernahme (`knowledge_update`) schnitt die KNOWLEDGE.md ab.** Das Ausgabebudget rechnete mit drei Zeichen je Token und ohne die neuen Einträge; gemessen sind höchstens 1,9 Zeichen je Token. Die Ausgabe lief nächtlich ins Limit (Bernd am 10. und 11.12.: 3401 und 3402 Token bei Budget 3402), die neuen Einträge am Ende fehlten und die Datei endete mitten in einer Zeile (`- **2026-`). Jetzt rechnet das Budget mit zwei Zeichen je Token plus 15 % und zählt die neuen Einträge mit (Rand 1500 Token, Obergrenze weiter 16 000, Zeitgrenze bis 300 s). Passt der Bestand nicht mehr in ein Budget unter der Obergrenze (rund 25 000 Zeichen), wird zuerst nur verdichtet (nur ein vollständiges, mindestens 10 % kürzeres Ergebnis wird geschrieben) und danach in demselben Lauf eingearbeitet; gelingt die Verdichtung nicht, bleiben Datei und Warteschlange unverändert und das Log meldet den nötigen Eingriff. Bisher wurden solche Bestände abgeschnitten geschrieben.
- **Abgeschnittene Antworten werden nicht mehr geschrieben.** Der Grund des Aufrufs (`stopReason`) läuft jetzt durch Router, Direktweg und Ergebnis-Cache; „length“ verwirft die Antwort, ebenso Ausgabe auf dem Limit ohne Grund (Ausgabe-Token ≥ 98 % des Budgets), eine unvollständige letzte Zeile (Stummel wie `- **2026-` oder eine Aufzählungszeile mit ungeradem `**`) und eine Antwort unter 60 % des Bestands; meldet der Host weder Grund noch Ausgabe-Token (der native Weg liefert derzeit nur die Token), gilt 85 % und das Log vermerkt, dass das Abschneiden nicht prüfbar ist. Aus dem gespeicherten Bestand wird nur ein Stummel entfernt, nie eine Zeile mit ungeradem `**`. Der Ergebnis-Cache speichert Antworten mit „length“ nicht mehr. Dasselbe gilt für die Verdichtung über 200 Zeilen: eine gekappte Antwort mit wenigen Zeilen ersetzte bisher den Bestand. Eine unvollständige letzte Zeile aus einem früheren Lauf wird vor dem Senden entfernt.
- **Eine Erinnerung zählt nur noch als übernommen, wenn sie im neuen Text steht.** Je Karte werden markante Zahlen, Daten und Wörter im Ergebnis gesucht (mindestens die Hälfte, dabei mindestens ein Wort, Zahlen allein genügen nicht). Nach drei Fehlversuchen entfernte Karten stehen mit ihrer Id im Log. Gefundene Karten verlassen die Warteschlange und werden gezählt; nicht gefundene bleiben und werden nach drei Fehlversuchen ohne Zählung entfernt. Findet sich keine Karte, wird nichts geschrieben. Bisher als übernommen gezählte Karten, die nie im Text standen, werden nicht automatisch zurückgesetzt.
- **Tageslimit (`schicht15.maxPromotionsPerRun`) galt faktisch je 48 Stunden.** Die Zählung nutzte einen gleitenden 24-Stunden-Zeitraum, der nächtliche Lauf prüft sofort beim Start, die Stempel entstanden aber erst nach dem LLM-Aufruf (rund 40 s später) und fielen in der Folgenacht noch in den Zeitraum (Bernhardine: „24/24“, Warteschlange 96). Die Stempel tragen jetzt den Laufbeginn, und der Standardzeitraum hat 90 Minuten Toleranz (verspäteter Lauf, Sommerzeitumstellung). Ein zweiter Lauf am selben Tag bleibt begrenzt.

## [7.26.2] — 2026-12-10

### Hinzugefügt

- **Eigenes Decision-Modell für alle Nutzungen** (`decisionModel.provider`: `auto`, `jev`, `local`, `custom`, `off`; `decisionModel.custom` mit Adresse, Modell, Schlüsselname oder Secret-Verweis, Zeitlimit und Bestätigung des Datenabflusses).
  - Gilt für Reminder-Erkennung, Capture-Aufteilung, Emotion und den neuen Recall-Filter. Gesetzt wird es nur in der Config-Datei, per `openclaw plur1bus decision ...` und über den Admin-RPC mit `operator.admin`. Eine Bedienoberfläche im Dashboard gibt es dafür noch nicht.
  - Adressregeln: `https` Pflicht, `http` nur in privaten Netzen, keine Zugangsdaten und keine Query-Angaben in der Adresse, keine Weiterleitungen, Link-Local- und Metadaten-Adressen nie, die aufgelöste Adresse wird mitgeprüft.
  - Die TypeSafe-Route gilt für Recall-Filter, Aufteilung und Emotion als vom Betreiber freigegeben, sobald ein TypeSafe-Schlüssel eingerichtet ist; eine eigene Bestätigung ist dafür nicht mehr nötig. `openclaw plur1bus decision revoke-egress typesafe` (oder der Widerruf im Dashboard) nimmt die Freigabe zurück: Aufteilung, Emotion und Recall-Filter senden dann nichts mehr an TypeSafe, bis `acknowledge-egress typesafe` sie erneuert; die Reminder-Erkennung bleibt unberührt. Eine eigene Adresse außerhalb privater Netze bekommt Texte erst nach der Bestätigung für genau diesen Host. `reminders.decider` und `reminders.jev.*` bleiben gültig; wer nichts setzt, erlebt für Reminder, Aufteilung und Emotion das Verhalten von 7.26.1; der Recall-Filter ist die Ausnahme (Standard an, siehe unten).
- **Recall-Filter** (`recall.decisionFilter.mode`: `off`, `shadow`, `on`; **Standard `on`**, Schwelle `minConfidence` 0,7, je Route einstellbar). Entfernt am Ende des Recalls nur Treffer, die das Decision-Modell mit mindestens dieser Sicherheit als unpassend einstuft. Geschützt bleiben die ersten drei Treffer, kanonische Treffer und Kernerinnerungen; mindestens `min(5, n)` Treffer bleiben, und würden mehr als 60 % entfallen, bleibt alles. Jeder Fehler und jede Zeitgrenze lässt alle Treffer stehen.
  - Ohne Decision-Route (kein TypeSafe-Schlüssel, Anbieter `off` oder `parser`) fragt der Filter nichts; der Status zeigt den Grund, das Log nur auf Debug-Stufe. Das lokale CPU-Modell ruht weiter mit `route-too-slow`.
  - Erlebnis-Stufen: Aware schaltet den Filter aus (Aware verspricht „ohne Zusatzkosten“), ab Accurate gilt der Config-Wert, Ungewählt ebenso. Ein ausdrückliches `mode: "off"` bleibt auf jeder Stufe aus. Tabelle, Vorschau und `docs/experience-levels.md` sind angepasst.
  - Messung (Kurztest auf GroupMemBench, TypeSafe-Route): Bei Schwelle 0,95 entfernte der Filter nichts, das höchste „irrelevant“-Urteil lag bei 0,86. Bei 0,7 fielen 0,5 % der Treffer weg, keine Gold-Karte war betroffen. Antwortzeit Median 164 ms, Maximum 367 ms.
  - Kosten: Je Recall gehen bei 30 Dokumenten rund 5.900 Eingabetokens an den Anbieter. Wer sie nicht tragen will, setzt `recall.decisionFilter.mode` auf `off`.
- **Critical Push: Rückblick und Kartenobergrenze** (`criticalPush.lookbackHours` 1 bis 168, Standard 24; `criticalPush.maxCardsPerRun` 1 bis 500, Standard 100). Je Lauf werden die neuesten unklassifizierten Karten im Rückblickfenster geprüft; der Adapter sortiert vor dem Kappen. `maxPerDay` zählt innerhalb des Laufs mit, der Tag richtet sich nach `cfg.timezone` bzw. der Systemzeit. Beide Werte stehen im Dashboard.
- **Anzeige:** `/plur1bus state` und das Dashboard zeigen eine Zeile „Decision-Modell“ mit Route, Host und Nutzungen. Sie erscheint damit auch ohne neue Config.
- **Logzeile `recall phases`:** Je erfolgreichem Recall steht eine Zeile mit den Phasenzeiten im Log (keine Texte).

### Korrigiert

- **`embedBatch` über die Identitätsweiche** (mehrere Embedding-Identitäten): Der Proxy las die Wiederholungszahl als Optionen, `agentId` und `signal` aus `embedBatch(texte, n, {agentId, signal})` gingen verloren. Capture und Import wählten dadurch die Standard-Identität und ignorierten den Abbruch. Beide Aufrufformen, `(texte, n, optionen)` und `(texte, optionen)`, reichen jetzt `agentId` und `signal` an den Anbieter durch.
- **Emotion folgt Änderungen am Decision-Modell sofort.** Widerruf der Bestätigung, `clear-custom` und ein neuer Provider galten für die Emotion erst nach einem Neustart; sie fragt jetzt denselben Client wie die übrigen Nutzungen.
- **Capture-Aufteilung liest die Live-Einstellung je Turn.** Ein Wechsel von `off` auf einen Provider wirkt ohne Neustart.
- **`reminders.decider: "local"` verschiebt Aufteilung und Emotion nicht mehr** auf das lokale Modell. Beide bleiben bei TypeSafe wie in 7.26.0.
- **Eigene Adresse: Namensauflösung und Secret-Verweis zählen zum Zeitlimit.** Eine hängende DNS-Abfrage hielt den Recall länger auf als sein Budget.
- **`decision set-custom` rechnet auf dem Stand der Datei**, nicht auf der Kopie im Speicher, und macht eine von Hand geänderte Einstellung nicht mehr rückgängig.
- **Anzeige:** Eine TypeSafe-Route zeigt kein „noch nicht bestätigt“ mehr; „läuft wie bisher“ erscheint nur noch, wo eine eigene Adresse nichts Wartendes hat.
- **Abhängigkeiten:** `protobufjs` 7.6.5 → 7.6.6 im Lockfile (über die optionale Local Inference, GHSA-vr58-973w-rrxh und GHSA-85hq-9rm8-3w8q). `npm audit --omit=dev` meldet wieder 0.
- Metadaten-Adressen wie 100.100.100.200 gelten als verboten; die Zahl der gesendeten Fragen im Recall-Filter zählt nur Anfragen, die den Rechner verlassen haben; die Control-UI zeigt die neuen Ergebnistexte auf Deutsch.

## [7.26.1] — 2026-12-10

### Korrigiert

- **Recall bricht nicht mehr ab, wenn ein Arm in sein eigenes Zeitlimit läuft** (Recall-Pfad: Scope-Arm, Nachbar-Expansion, Keyword-Fallback, Einbettung der Anfrage).
  - Symptom: Am 08./09.12. kamen 41 Recalls ohne Erinnerungsblock zurück, davon 29 echte Nutzerturns. Unter 7.25.3 traf es 12 von 19 Recalls, unter 7.25.4 16 von 21.
  - Ursache: Das Zeitlimit eines einzelnen Arms wurde wie ein Abbruch durch den Aufrufer behandelt und riss den ganzen Recall mit.
  - Fix: Läuft ein Arm in sein eigenes Zeitlimit, liefert er ein leeres Ergebnis und der Erinnerungsblock bleibt erhalten. Nur ein echter Abbruch durch den Aufrufer bricht weiter ab.
- **Capture verwirft Erinnerungen nicht mehr, wenn die Duplikatprüfung hängt** (Capture, Duplikatprüfung).
  - Symptom: Am 08./09.12. gab es 272 Zeitüberschreitungen bei der Duplikatprüfung. Die betroffenen Einträge wurden nicht gespeichert.
  - Ursache: Die Prüfung lief unbegrenzt parallel, ein Fehler oder Timeout verwarf den Eintrag, und jede weitere Runde wartete erneut auf ein Timeout, bis das Capture-Budget gesprengt war.
  - Fix: Die Prüfung läuft mit höchstens 4 gleichzeitigen Abfragen. Schlägt sie fehl oder läuft in ein Zeitlimit, wird die Erinnerung trotzdem gespeichert. Hängt die Prüfung, werden die restlichen Einträge des Turns ohne weitere Prüfung gespeichert. Die Zahl der ungeprüften Einträge steht als `dedupUnchecked` in der Abschlusszeile und im Report.

## [7.26.0] — 2026-12-10

### Hinzugefügt

- **Erlebnis-Stufen Aware · Accurate · Active · Alive** (`lib/setup/experience-levels.js`, `lib/setup/experience-overlay.js`, `docs/experience-levels.md`).
  - Vier Stufen legen fest, welche Gedächtnisfunktionen laufen und was sie kosten. Aware erinnert und findet wieder ohne Zusatzkosten, Accurate verbessert die Treffer und kostet nur beim Abrufen, Active lässt LLM-Aufrufe auch im Hintergrund zu (Zusammenführen, tägliches Verdichten, Stimmungen, Kritisches melden), Alive schaltet zusätzlich die übrigen Funktionen frei.
  - Die Stufe gilt je Agent (`experience.agents.<id>`, Zeile `default` für alle ohne eigene Wahl, `experience.level` als Grundwert). Rangfolge: Agent vor `default` vor `experience.level` vor Einzelschalter.
  - Obergrenze: Ein Einzelschalter, der in der Roh-Config ausdrücklich `false` ist, bleibt aus. Geschützte Schalter, Auto-Apply, Obsidian-Schreibrechte, Reranker-Provider und -Schlüssel, `dreaming.enabled`, `gc` und die Vertraulichkeitsprüfung gehören zu keiner Stufe.
  - Bestehende Installationen bleiben „Ungewählt“ und verhalten sich ohne Umstellung wie bisher. Das Decision-Modell (JEV, lokal oder aus) bleibt eine eigene globale Wahl. Die Stufe legt nur fest, wofür ein Agent es nutzt: Reminder-Erkennung ab Aware, Capture-Aufteilung ab Accurate, JEV-Emotion ab Active.
  - Hintergrundjobs folgen der Stufe (`post-turn-refine`, Teile von `consolidate-daily`, Reviews, Afterthought, JEV-Emotion, Persona, Wiki-Antwort). Die Pflege von `consolidate-daily` ohne LLM läuft auf jeder Stufe.
  - Eine Änderung wirkt sofort, ohne Neustart und ohne Reload des Hosts (Prozess-Overlay, Gate liest die Config alle paar Sekunden neu ein).
  - Bedienung: WebUI-Karte „PLUR1BUS-Erlebnis“ (Aktion `experience.set`, Schreibrecht genügt), Chat-Befehl `/plur1bus level` mit Vorschau, Bestätigung und Telegram-Knöpfen, Stufenfrage beim Einrichten neuer Installationen. `start`, `state` und das Log weisen einmal auf einen ungewählten Stand hin. Die Vorschau warnt, wenn die Skill-Workshop-Voraussetzung nicht feststellbar ist.
  - Die Setup-Profile `safe` und `recommended` sind keine Stufen und bleiben getrennt. Ein fehlender Baustein macht eine gewählte Stufe nicht mehr zu einer „eigenen Auswahl“.

### Geändert

- **Dashboard-Standards an die Laufzeit angeglichen** (`lib/dashboard-settings.js`). Zehn Schalter ohne eigene Konfiguration zeigten bisher einen anderen Wert, als die Laufzeit verwendet. Das Dashboard zeigt jetzt den Laufzeitwert, ein Test hält die Übereinstimmung fest.
- **Nachtjobs blockieren die Event-Loop nicht mehr lange** (`lib/neo-arch.js`, `engine/runtime/semantic-discovery.js`, `lib/obsidian/*`, `lib/semantic-lens-writer.js`, `lib/obsidian-control-room.js`). Die Neo-Journale werden in Scheiben gekürzt, die zwischendurch abgeben und außerhalb der Schreibsperre laufen. Die nächtliche Link-Erkennung arbeitet ebenfalls in Scheiben, die Notizen werden asynchron geschrieben, das Vault wird asynchron durchlaufen. Gemessen auf dem Produktivbestand:
  - `consolidate-daily` main: 8 bis 11 s Blockade auf 1,0 s.
  - `consolidate-daily` bernhardine: 11 bis 14 s auf 1,8 bis 2,3 s.
  - `discover-semantic-links`: 33 bis 46 s auf etwa 1 s.
- **CI auf Windows und macOS grün** (`ci.yml`, Tests). Dateipfade gehen über `pathToFileURL`, Handles werden geschlossen, Supersession-Handles des gepoolten Lesezugriffs werden beim Herunterfahren freigegeben, Temp-Verzeichnisse kommen aus einem gemeinsamen Helfer.

### Korrigiert

- **Turn-Route-Eigentum bei doppelter Registrierung** (`lib/memory-request-context.js`, `engine/create-engine.js`).
  - Symptom: Nach dem Abbau einer der zwei Registrierungen, die der Host beim Start anlegt, konnten Turn-Routen der anderen verschwinden.
  - Ursache: `close()` gab die Routen aller Registrierungen frei.
  - Fix: Eine abgebaute Registrierung gibt nur ihre eigenen Tickets frei. Tickets ohne Besitzer überstehen `releaseOwner`.
- **Morning-Review findet wieder Einträge** (`lib/obsidian-control-room.js`). Das Durchsuchen des Vaults nahm den Review-Ordner selbst mit auf, bevor die Treffer gerankt wurden, und verdrängte damit echte Einträge. Der Review-Ordner wird jetzt vor dem Ranking ausgeschlossen.
- **Afterthought-Kostenschutz** (`lib/afterthought-reflection.js`, `adapter/openclaw/afterthought-hooks.js`). Bezahlte Wiederholungen sind begrenzt, JSON in Codeblöcken wird toleriert, der komprimierte Verlauf wird zwischengespeichert, ungenutzte Sitzungen werden verworfen. Der Hook folgt zusätzlich der Erlebnis-Stufe.
- **Neo-Prune-Dateien und Supersession-Handles mit BigInt** (`lib/neo-arch.js`, `lib/supersession-store.js`). `dev`, `ino` und `mtime` werden als BigInt gestempelt und verglichen. Unter Windows können Inode-Nummern größer als 2^53 sein und stimmten als Number verglichen nicht mehr überein.
- **Bench** (`bench/common.mjs`). Release-Module werden über Datei-URLs importiert.

### Sicherheit

- **Herkunftsprüfung für verhaltensändernde Befehle** (`lib/command-origin.js`, `engine/commands/plur1bus-command.js`, `adapter/openclaw/register-commands.js`).
  - Befehle, die ändern, was der Agent tut oder behält (`forget`, `correct`, `enable`/`disable` für Workspaces, schreibende Obsidian-Befehle, Persona-Annahme, Skills freigeben/ablehnen/bestätigen, Stufenwechsel, `setup <Stufe>`), laufen nur noch aus einem Turn, den ein Mensch getippt hat. Subagenten-, Hintergrund- und Systemturns, die über `Engine.runCommand` ankamen, werden abgelehnt.
  - Der Reranker aus `setup <Stufe>` wird nur mit der bestätigten Stufenänderung gesetzt und bekommt einen Audit-Eintrag.
- **Skill Workshop nur mit `operator.admin`** (`lib/command-origin.js`, Control-UI). Freigeben, Ablehnen (`skill.reject`) und Bestätigen führt das Plugin mit seinem eigenen Admin-Client im Skill Workshop aus. Wer weniger als `operator.admin` hat, borgt sich diese Berechtigung nicht mehr. Fehlt das Recht, nennt der Hinweis den Weg: auf dem Gateway-Rechner `openclaw devices list`, dann `openclaw devices approve <Anfrage-ID>` (oder `--latest`) und neu laden. Der HTTP-Formularweg des Dashboards bietet Freigeben, Ablehnen und Zurückziehen nicht mehr an und zeigt nur den Hinweis; in der Oberfläche geht es mit Admin-Recht weiter.

## [7.25.4] — 2026-12-09

### Korrigiert

- **Neo-Capture nach doppelter Registrierung nicht mehr geschlossen** (`lib/neo-worker-runtime.js`, `engine/create-engine.js`).
  - Symptom: Seit 7.25.1 meldete jeder Gateway-Start „plur1bus-neo: worker warm-up skipped“, und jeder Neo-Capture schlug mit „Neo worker runtime is closed“ fehl. Der Neo-Kandidatenindex wurde nicht mehr beschrieben.
  - Ursache: Der Host lädt das Plugin beim Start aus zwei getrennten Modulkopien und baut die erste Registrierung erst ab, nachdem die zweite registriert ist. Die Lease-Zählung des gemeinsamen Neo-Workers war modulweit. Die abgebaute Kopie hielt sich deshalb für die letzte Halterin und schloss die Runtime, die die andere noch nutzte.
  - Fix: Der Lease-Zähler liegt jetzt prozessweit, und `release()` schließt erst bei Zähler 0. Eine Engine, deren Runtime von außen geschlossen wurde, holt sich beim nächsten Neo-Capture oder Warm-up eine neue und warnt einmal. Eine freigegebene Lease heilt nie. Der `gateway_stop`-Hook einer Registrierung gibt nur noch die eigene Lease frei, statt die gemeinsame Runtime für alle zu schließen.
  - Nachholen: Turns, die der Host noch im Sitzungsverlauf hat, holt der erste erfolgreiche Capture nach.

### Sicherheit

- **Control-UI gehärtet** (`lib/setup/control-ui-write.js`, `lib/setup/control-ui-plugin-runtime.js`, `lib/dashboard-settings.js`, `lib/setup/control-ui/client-script.js`, `lib/setup/control-ui/views.js`, `adapter/openclaw/register-commands.js`, `dist/control-ui/jev-key/*`).
  - Reranker-URL: `reranker.set` lehnt eine `baseUrl` bei allen Presets ab. Eine eigene URL gibt es nur mit Provider `remote`, nur über den Admin-RPC (`operator.admin`) und nur per https. Gespeicherte Schlüsselfelder werden bei neuer URL oder neuem Provider nicht mitgenommen. Bisher konnte ein `operator.write`-Client Reranker-Schlüssel und Erinnerungstexte an einen fremden Host leiten.
  - Formularpfad (HTTP): Er führt `reembedding.*`, geschützte Schalter und `remote` nicht mehr aus, das geht nur noch über `plur1bus.control.adminAction`. Ein GET ändert nichts mehr (405). Aktionen laufen per POST mit Origin- bzw. Sec-Fetch-Site-Prüfung, auch hinter einem Proxy mit `X-Forwarded-Host`.
  - Geschützte Schalter: 23 sicherheitsrelevante Schalter verlangen den Admin-RPC, darunter `recall.contextWeighting.*`, `namespaces.crossNamespaceRecall`, Obsidian-Freigaben, `skillMiner.autoApply`, `reminders.deliveryMode`, `runtime.embeddingCacheScope` und die GC-Grenzen.
  - Skill-Freigabe: Skills freigeben oder zurückziehen ändert die aktiven Anweisungen des Agenten und verlangt jetzt `operator.admin`. Bisher genügte im Dashboard `operator.write`, weil das Plugin die Aktivierung mit seinem eigenen Admin-Client im Skill Workshop ausführte. Ablehnen bleibt mit Schreibrecht möglich.
  - Hinweise mit Lösungsweg: Wo Admin-Recht fehlt, zeigt das Dashboard, wie man es vergibt: auf dem Gateway-Rechner `openclaw devices list`, dann `openclaw devices approve <Anfrage-ID>` (oder `--latest`) und neu laden.
  - Audit: Jede erfolgreiche Dashboard-Schreibaktion bekommt einen Eintrag ohne Schlüsselwerte.
  - Weiter mit `operator.write` nutzbar: Feature-Schalter, Modellwahl, Decision-Modell und Reminder-Einstellungen.

## [7.25.3] — 2026-12-09

### Korrigiert

- **Kontextuelle Einbettung konsistent (`embedding.cleanText.contextual`).**
  - Kopf und Regelversion: Der beim Capture verwendete Kontextkopf und seine Regelversion stehen jetzt in den neuen Spalten `embeddingContextHeader` und `embeddingContextVersion` (`engine/store/memory-db.js`, `engine/capture/capture-turn.js`). Bisher wurde nur das Etikett gespeichert.
  - Re-Embedding (`lib/reembedding/coordinator.js`, `lib/reembedding/lance-backend.js`, `scripts/reembed-clean.mjs --include-contextual`): Es nutzt den gespeicherten Kopf. Zeilen mit contextual-Etikett ohne Kopf (geschrieben von 7.24.0 bis 7.25.2) werden auf den passenden Nicht-Kontext-Modus herabgestuft, damit Etikett und Vektor zusammenpassen (`lib/embedding-text.js`).
  - Graph-Extraktion: Sie bekommt nur noch den Zeilentext.
  - Gruppenmodus: Er bleibt über `clean-v2-group-contextual[-nospeaker]` erhalten (`lib/group-speaker-context.js`).
  - Vorgängernachrichten im Kopf: Sie stammen nur noch aus capture-fähigem Text, also kein eingespielter Kontext, keine Host-Hüllen, keine Nachrichten anderer Sitzungen und nichts Persönliches oder Vertrauliches.
  - Kopien ohne Kopf: `/share` (`lib/shared-memory.js`) und `scripts/group-speaker-backfill.mjs` setzen den Kopf zurück, wenn der neue Vektor ohne ihn entsteht. So trägt eine geteilte Karte keine Vorgängernachrichten der privaten Sitzung über die Freigabegrenze.
- **`recall.chronologicalGrouping` schnitt bei knappem Budget die neuesten Einträge ab** (`lib/relevant-memory-context.js`). Der Formatter wählt jetzt zuerst nach Relevanz aus, was ins Budget passt, und stellt die übrigen ganzen Records danach je Scope chronologisch dar. Wie ohne Schalter wird zuerst der Semantic-Lens-Anhang gekürzt, die Primärtreffer behalten Vorrang.
- **`recall.relativeFreshness` markierte in Direktchats jeden älteren Treffer als ersetzt.** Grund war allein der gemeinsame `sessionKey`. `scope-recency` gibt es jetzt nur noch bei einer echten Ersetzungsbeziehung zwischen gerenderten Records: `replacement` (ERSETZT) oder `supersededBy`. Bei `supersededBy` muss das Ziel nachweislich neuer sein, denn ein Widerspruchsgewinner kann der ältere Eintrag sein. `CHRONOLOGICAL_ORDER_INSTRUCTION` beschreibt die Reihenfolge als reine Darstellung. Mit beiden Schaltern aus bleibt der Block byte-identisch.
- **`recall.scopeArm` und `recall.neighborExpansion` lesen gezielt statt aus einem unsortierten `limit()`-Ausschnitt** (`lib/recall-pipeline.js`).
  - `scopeArm`: Eine Vektorsuche mit Scope-Vorfilter liefert die Kandidaten, ohne Vektor sind es die neuesten Zeilen im `createdAt`-Fenster. Bis zu 3 Plätze der Reranker-Eingabe sind für Scope-Kandidaten reserviert; die Dokumentzahl wächst dadurch nicht. Treffer des Volltext-Arms und kanonische Einträge werden dafür nie verdrängt.
  - `neighborExpansion`: Es liest gebündelt, mit einer Abfrage je Session über die Zeitfenster aller Anker und höchstens zwei Erweiterungsrunden. Abgeschnittene Lesungen werden verworfen, nie als Nachbarn verwendet.
  - Zeitbudget: Der Standard für `neighborExpansion.timeoutMs` liegt bei 400 ms. Gemessen auf einer Kopie einer echten Tabelle mit 15.000 Zeilen: Einzelfenster 200–250 ms, gebündelt 140 ms, mit Index 55–120 ms.
  - Indizes: consolidate-daily legt bei aktivem Arm fehlende BTree-Indizes auf `sessionKey` und `createdAt` an (`lib/db-adapter.js` `ensureScalarIndexes`, `lib/fts-index-maintenance.js`, `engine/jobs/internal-job-bodies.js`), nie in `init()` oder im Recall. Der Aufbau hält sich an das Optimize-Budget und gibt die Sperren erst frei, wenn ein abgelaufener nativer Aufbau beendet ist.
  - ACL, Kontextgewichtung und das Verhalten mit ausgeschaltetem Schalter bleiben unverändert.
- **Reranker-Eingabe bei `recall.adaptiveWidth` begrenzt** (`lib/recall-pipeline.js`, `lib/providers/reranker-{cohere,remote,chained}.js`).
  - Erster Aufruf: Mit `mode: "on"` gehen zuerst genau `rerankCap` Dokumente an den Reranker, wie mit ausgeschaltetem Schalter.
  - Schwanz bis `maxExpandedMemories`: Er wird nur in einem zweiten Aufruf gerankt, wenn die Verbreiterungsentscheidung ihn braucht. Der Aufruf entfällt, wenn der erste schon mehr als die Hälfte des Rerank-Timeouts verbraucht hat oder das Soft-Budget überschritten ist. Sein Timeout reicht höchstens bis zur weichen Frist.
  - Auszugslänge: Sie folgt der Dokumentgrenze des Providers. Das gilt unabhängig von den Schaltern: Bei einem Providerlimit unter 1.400 Zeichen (z. B. Cohere mit sehr langer Anfrage) fällt der Auszug kürzer aus als in 7.25.2.
  - Messwerte: Je Recall stehen Dokumentzahl, Zeichen und Aufrufe in der Info-Zeile `recall-pipeline: rerank input …`, im Trace-Guard `rerank-input` und in der Timer-Annotation `rerankInput`.
- **Wartezeit in der Recall-Warteschlange verbraucht das Soft-Budget nicht mehr vollständig** (`lib/recall-phase-timer.js`, `lib/runtime-scheduler.js`, `engine/recall/assemble-prompt-context.js`, `engine/recall/namespace-recall.js`).
  - Weiche Frist: Sie ist jetzt max(Start + `softBudgetMs`, Slot + Mindest-Bearbeitungszeit), höchstens Start + `recallTimeoutMs` − 2 s. `timing.totalMs` und der harte Timeout bleiben unverändert.
  - Neuer Schlüssel `recall.softBudgetMinProcessingRatio`: Standard 0.5; 0 stellt das Verhalten von 7.25.2 her.
  - Rückfälle: Sie werden mit Grund (`queue`/`processing`) gezählt. Sie erscheinen in `status().recall.softBudgetFallback`, in `timing.phases.softBudgetFallback`, im Trace-Guard `soft-budget` und im Log.
- **LanceDB-Kompaktierung prozessübergreifend abgesichert** (`lib/optimize-file-lock.js`, `lib/db-adapter.js`, `engine/store/fragment-compactor.js`, `scripts/maintain-lancedb.mjs`). Zwei Prozesse, die dieselbe Tabelle mit `optimize({cleanupOlderThan})` kompaktieren, lösten im Versuch Commit-Konflikte, Lese- und Schreibfehler und einen Absturz aus.
  - Sperrdatei: Der Adapter hält je Tabelle eine beratende Sperrdatei (`_optimize/.locks/<agent>.lock`, Heartbeat, Stale-Erkennung über `lib/registry-lock.js`), bis das native `optimize` wirklich beendet ist, auch nach einem Zeitlimit.
  - Kompaktierer: Hält ein anderer Prozess die Sperre, überspringt er die Tabelle und warnt einmal je Serie. `scripts/maintain-lancedb.mjs --apply` nimmt dieselbe Sperre.
  - Fail-open: Lässt sich die Sperrdatei nicht anlegen (z. B. dauerhaftes EPERM unter Windows), gilt das nicht als fremder Halter; es geht weiter wie ohne Sperre.
  - Log: Erfolgreiche Kompaktierungen erscheinen als Info-Zeile.
  - Externe Skripte: `docs/lancedb-maintenance-locking.md` beschreibt, wie sie die Sperre respektieren.

### Geändert

- **`embedding.cleanText.contextual` bleibt opt-in.** Die Laufzeit galt schon nur bei ausdrücklichem `true`. Schema, Manifest, Dashboard, Profil-Empfehlung und `docs/configuration.md` behaupten jetzt keinen Default mehr. Wer es auf bestehendem Bestand einschaltet, bekommt bis zum Re-Embedding einen gemischten Index, und beim Start erscheint dazu ein Hinweis.
- **Neue Spalten:** Die memories-Tabelle bekommt beim ersten Start `embeddingContextHeader` und `embeddingContextVersion` (`addColumns`, idempotent). Vor dem Update eine Speicherkopie anlegen.

## [7.25.2] — 2026-12-08

### Sicherheit

- **Re-Embedding-RPCs auf `operator.admin` getrennt.** `lib/setup/control-ui-plugin-runtime.js` entfernt `reembedding.plan`, `reembedding.apply`, `reembedding.resume`, `reembedding.switch` und `reembedding.rollback` aus dem `operator.write`-RPC `plur1bus.control.action` (`denied_action`) und registriert dafür ausschließlich bei `controlUi.writeActions === "all"` den eigenen `operator.admin`-RPC `plur1bus.control.adminAction`, deckungsgleich mit `lib/setup/reembedding-plugin-runtime.js`.

### Geändert

- **Admin-Gating in der nativen OpenClaw-SPA.** `dist/control-ui/jev-key/{app,views,i18n}.js` prüfen `host.connection.canAdmin` (fail-closed), zeigen bei fehlender Admin-Berechtigung einen zweisprachigen Hinweis (`operator.admin`) im Re-Embedding-Bereich und senden Re-Embedding-Aktionen ausschließlich an `plur1bus.control.adminAction`.

## [7.25.1] — 2026-12-08

### Hinzugefügt

- **Vollständige deutsche Übersetzung der nativen OpenClaw-2026.12-SPA (`dist/control-ui/jev-key/catalog-de.js`).** Alle 34 Feature-Cards, alle 205 Schalter-Labels und Hilfetexte, Einheiten, Enum-Optionen, Speichermodi, Reranker- und Embedding-Profile, 21 LLM-Hintergrundaufgaben, Agenten-Temperamente, Zugangsdaten-Status, Gateway-Signale und alle 56 RPC-Toast-Meldungen erscheinen auf Deutsch ohne englische Textreste. Die Desktop-Sidebar ist auf `258px` verbreitert, sodass `Übersicht & Gesundheit` neben Zähler-Badges nicht mehr abgeschnitten wird.

### Geändert

- **Alle 29 regulären PLUR1BUS-Features und 5 `v7.24.0`-Schalter standardmäßig aktiv.** `engine/config/engine-config.schema.json`, `openclaw.plugin.json`, `lib/feature-definitions.js`, `lib/dashboard-settings.js` und `recommendedProfile()` in `lib/setup/feature-profiles.js` setzen `merging.enabled`, `dailyConsolidation.enabled`, `skillMiner.enabled`, `obsidianBridge.enabled`, `reranker.enabled`, `emotion.t3.enabled`, `schicht15.enabled`, `recall.decisionTrace.enabled`, `recall.semanticCompression.enabled`, `conversationReactivationRecall.enabled`, `obsidianBridge.morningReview.enabled`, `obsidianBridge.eveningReview.enabled` sowie `recall.scopeArm.enabled`, `recall.neighborExpansion.enabled`, `recall.chronologicalGrouping`, `recall.relativeFreshness` und `embedding.cleanText.contextual` auf Default `true`. Der Legacy-Sidecar-Schalter `dreaming.enabled` bleibt `false`; sämtliche Sicherheits-Gates (`merging.autoApply: false`, `obsidianBridge.dryRun: true`, `requireVaultPathConfirmation: true`, `morningReview`/`eveningReview` `status: "pending_setup"`, `emotion.t3.onlyWhenProviderAvailable: true`, `fallbackOnError: true`) bleiben unverändert bestehen.

### Korrigiert

- **Boot-Warnungen, Kontext-Einbettung und Selftest-Isolation.** `detectPendingFeatures()` prüft `rawPluginConfig`, damit standardmäßig aktive, aber noch nicht konfigurierte Obsidian- oder Review-Funktionen keine unnötigen Boot-Warnungen auslösen. `resolveEmbeddingCleanTextConfig()` unterdrückt `contextual`, wenn `embedding.cleanText.enabled` explizit `false` ist. `lib/selftest/selftest-host.js` schaltet `dailyConsolidation`, `schicht15` und `emotion.t3` im Selftest explizit ab.

## [7.25.0] — 2026-12-08

### Hinzugefügt

- **Neues Webinterface im Dual-Aufbau.** Die OpenClaw-Control-UI-Erweiterung nutzt auf OpenClaw 2026.12 eine native Single-Page-App (`dist/control-ui/jev-key/`, registriert über `host.ui.registerPage` und `host.ui.registerNavigation` unter der ID `plur1bus`), während die bisherige Route `/plugins/memory-lancedb-namespaced/control` als modularisierter SSR-Fallback (`lib/setup/control-ui/`) bestehen bleibt. Beide Oberflächen teilen sich den schreibenden Gateway-RPC `plur1bus.control.action` (`operator.write`), der nur bei `controlUi.writeActions !== "off"` registriert wird.
- **Interaktive SVG-Visualisierungen und Live-Steuerung ohne externe Abhängigkeiten.** Die Übersicht und Detailansichten enthalten eine klickbare Memory-Pipeline-Architekturgrafik, ein Feature-Status-Donut-Diagramm, ein horizontales Balkendiagramm der größten Agent-Partitionen (`Cards` / `MB`), radiale GC-Headroom-Gauges, Balken für Supersession-Latenz und Backfill-Fortschritt sowie KPI-Sparklines aus den laufenden Polls. Die Kopfzeile bietet ein wählbares Auto-Reload-Intervall (`Auto`, `3s`, `10s`, `30s`, `Pausiert`) sowie zweisprachige `?`-Hilfe-Popovers (DE/EN) mit Wirkungs-Hinweis.
- **205 gegen das Konfigurationsschema geprüfte Dashboard-Schalter über 34 Feature-Cards.** Alle 17 in `7.24.0` eingeführten Recall- und Embedding-Schalter (`embedding.cleanText.contextual`, `embedding.encodingFormat`, `recall.scopeArm.*`, `recall.neighborExpansion.*`, `recall.chronologicalGrouping`, `recall.relativeFreshness`, `recall.temporalSoftBoost`, `recall.lexicalArm.germanVariants`, `recall.adaptiveWidth.minAnchorScore`, `recall.supersession.includeExplicitStores`) sowie `emotion.jev.*`, `recall.lexicalArm.*`, `recall.adaptiveWidth.*`, `runtime.*`, `obsidianBridge.*` und `reminders.*` sind direkt schaltbar. Alle 6 Reranker-Provider und alle 18 gepinnten Embedding-Profile (mit expliziter CC-BY-NC-4.0-Bestätigung) lassen sich über das Dashboard konfigurieren.

### Geändert

- **Modularisierung des Control-UI-Laufzeitcodes.** `lib/setup/control-ui-plugin-runtime.js` lagert Rendering, Styling, Formatierung, Icons, SVG-Diagramme und das Nonce-gebundene Client-Skript in eigene Module unter `lib/setup/control-ui/` aus; sämtliche neuen SPA- und SSR-Module sind in `DEPLOY_FILES` (`scripts/lib/deploy-integrity.mjs`) eingetragen.

### Korrigiert

- **Wiederherstellung ausgeblendeter Modell-Panels.** `lib/chat-model.js`, `lib/conversation-compaction-model.js` und `lib/featureModels.js` erkennen Chat-Agenten neben `heartbeat` nun auch über `hostConfig.bindings` und den Fallback `agents.list`, sodass die Panels für `Chat Model`, `Conversation Compaction Model` und `Subagent Models` auf OpenClaw 2026.12 wieder erscheinen und schreiben können. `releaseSessionPins()` nutzt bevorzugt `listSessionEntriesAsync()`.
- **Feature-Status, Legacy-Review-Aliase und Reranker-Schutz.** `lib/dashboard-settings.js` und `lib/control-plane-projection.js` lesen `decisionTrace`, `semanticCompression`, `morningReview` und `eveningReview` über kanonische Pfade und migrieren ältere Top-Level-Review-Aliase beim Speichern unter `obsidianBridge.*`. Beim Einschalten von `reranker.enabled` mit `provider: "disabled"` wird automatisch auf `local-transformers` umgestellt; die Credential-Prüfung berücksichtigt `reranker.apiKeyRef`, Standard-Umgebungsvariablen und `reminders.jev.apiKey`.
- **Re-Embedding-Ablauf, Lizenzanzeige und Diagnose.** `adapter/openclaw/register-commands.js` und `lib/setup/control-ui-write.js` führen `apply` und `resume` über `applyAndValidate` aus, unterstützen `rollback` und bieten bei abgelaufenen Bestätigungs-Tokens in allen aktiven Zuständen einen neuen Trockenlauf an. `EmbeddingGemma 2` zeigt die `Apache-2.0`-Lizenz an, `pendingChanges()` erfasst auch Reranker-, Chat-Modell-, Embedding-Profil- und Jev-Key-Änderungen, die Projektion reicht `liveHostConfig` durch, und `lib/setup/obsidian-vault-plugin-runtime.js` meldet Fehler strukturiert über `respond()`.

## [7.24.0] — 2026-12-08

### Hinzugefügt

- **Kontextuelle Einbettung und Chunk-Kopplung (opt-in).** `embedding.cleanText.contextual` (`clean-v2-contextual`, `clean-v2-contextual-nospeaker`) und `contextualChunks` ergänzen einen deterministischen Kontextkopf (`Datum`, `Sprecher`, `Gruppe`/`Thread`, `Parent-Lead`) ausschließlich für Embedding- und Graph-Extraktion, ohne `row.text` oder `sourceMessageId` zu verändern.
- **Erweiterte Recall-Schalter (opt-in, Default aus).**
  - `recall.scopeArm`: deterministischer Scope-Zweitarm vor dem Reranker (ACL-gefiltert) zum Nachladen fehlender Updates im selben Scope.
  - `recall.neighborExpansion` (`window: 1|2`): Post-Rerank-Nachladung benachbarter Turns innerhalb derselben `sessionKey` (mit ACL-Prüfung).
  - `recall.adaptiveWidth.minAnchorScore` (Standard `0.50` auf Roh-Rerank-Score): verhindert Verbreiterung bei flachen Niedrig-Score-Abstention-Kurven; `evaluateAdaptiveRecallWidth` läuft jetzt vor `applyScopeDisambiguation`.
  - `chronologicalGrouping` und `relativeFreshness` im `<relevant-memories>`-Renderer (`lib/relevant-memory-context.js`): gruppiert Einträge je Scope chronologisch (älteste bis neueste) und markiert den aktuellen Stand relativ zum Scope statt pauschal als veraltet.
  - `supersession.includeExplicitStores` (Default `false`) und `recall.temporalSoftBoost` (gedeckelt `0..0.08`).
- **Opt-in `embedding.encodingFormat`.** Unterstützt `"base64"` neben dem Default `"float"`, strikt begrenzt auf native OpenAI-Endpunkte (`https://api.openai.com` bzw. Standard-Endpunkt).
- **Benchmark-Harness-Abgleich (`bench/`).** `bench/run.mjs` unterstützt `--lexical-arm`, `--adaptive-width` inkl. `--adaptive-min-anchor-score`, `--scope-arm`, `--neighbor-expansion`, `--scope-disambiguation`, `--chronological-render` und read-only fail-open `--supersession`; `--render prod`/`prod2` nutzt `selectQueryMatchedExcerpt` ab Rang 4 und UTF-16-sicheres Schneiden. `bench/report.mjs` löst den Ausgabepfad über `--out`, `$BENCH_RESULTS_DIR` oder `$BENCH_HOME` auf und liest die Version aus `package.json`; `bench/recall-budget-probe.mjs` verweist für `softBudgetMs` auf `engine/create-engine.js`.

### Geändert

- **Store-, Cache- und Neo-Hot-Path-Effizienz (qualitätsneutral).**
  - `MemoryDB` bietet `storeBatch` (1× `readEpistemicCutoff`, Tombstone-Guard, 1× `table.add`) und gechunktes `getByIds`, legt idempotente Skalarindizes (`id` BTree, `memoryKind` Bitmap) an, projiziert `validFrom`/`validUntil`/`importanceStatus`/`chunkGroupId` in `search()` und cacht `_hasRowsKnownTrue` ausschließlich bei `true` (nie `false`).
  - `engine/capture/capture-turn.js` nutzt `db.storeBatch` mit paralleler Emotionsklassifizierung und automatischem Einzel-Row-Fallback (inkl. Wahrung der E4.3-Crash-Replay-Semantik).
  - `lib/embedding-cache.js` speichert Vektoren im binären `Float64`-BLOB-Format (`F64\0`, bit-identisch zu `number[]`) mit JSON-Lesefallback, gebündelten `IN (...)`-Lookups, gedrosselten `accessed_at`-Updates und Intra-Batch-Deduplizierung.
  - `lib/llm-router.js` bindet `route.resultCache` jetzt auch auf `OPENCLAW_DEFAULT`/`OPENCLAW_OVERRIDE` ein; `lib/llm-call.js` cacht OpenAI-Clients begrenzt pro Credential-Hash; `lib/llm-result-cache.js` behandelt transiente SQLite-Fehler (`SQLITE_BUSY`/`SQLITE_LOCKED`) per exponentiellem Backoff statt dauerhafter Deaktivierung.
  - `lib/neo-arch.js` lädt Sidecar-Vektoren gebündelt mit `Float32Array`/Norm-Cache, berechnet Query-Tokens und Cosine einmal pro Item, schreibt Capture-Batches unter einem Lock und räumt unvollständige Sidecar-Dateien bei Kompaktierungsfehlern auf.
  - `lib/supersession-store.js` poolt Read-Only-Handles mit `dev`/`ino`-Prüfung und bietet `getLatestLinksForIds`; `lib/supersession-recall.js`, `lib/conversation-reactivation-recall.js`, `lib/semantic-lens-index.js` und `engine/tools/memory-tools.js` nutzen Batch-Hydration (`getByIds`) statt N+1-Abfragen.
  - `lib/reminder-store.js` projiziert ohne `vector`-Spalte und spart Scans bei 0 fälligen Erinnerungen; `lib/jobs/memory-dynamics-maintenance.js` bündelt mehrfache Reinforcements je `memoryId`; `lib/epistemic-cutoff.js`, `lib/semantic-lens-index.js`, `lib/recall-pipeline.js` (`knowledge-cache.json`) und `engine/jobs/job-ledger.js` prüfen Dateimetadaten statt wiederholt komplett neu zu parsen; `lib/control-plane-health.js`, `lib/control-plane-storage.js` und `lib/obsidian/semantic-link-discoverer.js` arbeiten mit begrenzter Parallelität bzw. Streaming.
- **Recall-, Graph- und Kompaktionsverbesserungen.**
  - `lib/recall-pipeline.js` nutzt `selectQueryMatchedExcerpt` (bis 1.400 Zeichen) vor dem Reranker, gibt dem `lexicalArm` in `relevanceFallbackOrder` einen begrenzten RRF-Anteil, schützt `expandChunkPartsToWholes` mit `withTimeout`, startet `knowledge-cache` parallel zu `vector_search` und traversiert Graph-Kanten seed-basiert über alle Kanten inkl. Episoden-Anker-Autorisierung.
  - `lib/memory-graph.js` extrahiert Unicode-Entitäten (`\p{Lu}\p{L}+`) mit konfigurierbarem `semanticThreshold`; `lib/recall-lexical-arm.js` behält 2-Zeichen-Akronyme, setzt `minArmScore = 0` bei aktivem Reranker und bietet opt-in `germanVariants`; `lib/query-refiner.js` ergänzt `minTopScore` und Top-Entitäten; `lib/memory-dynamics.js` erlaubt Promotion stabiler Fakten (`importance >= 0.75`, `sessionCount >= 3`, `retrievalCount >= 3`); `lib/jobs/memory-compaction.js` schließt Geschwister-Chunks derselben Nachricht vom Clustering aus.
  - `engine/recall/assemble-prompt-context.js` und `engine/recall/neo-prelude.js` starten `embedQuery` vor synchronen Reads, parallelisieren `readDbs.init()`, nutzen `rerankScore` im Taste-Gate, vermeiden doppeltes `loadAllOverlays`/`session-time`-Lesen, richten `capChars` an `adaptiveWidth.maxExpandedChars` aus und schützen `ERSETZT`-Ergänzungen bei knappem Prompt-Budget.

### Korrigiert

- **Job-Ledger, `afterthought` und `emotion-refine`.** `engine/jobs/job-ledger.js` nutzt `Set`-Indizes und kompaktiert alte Routine-`afterthought`-Zeilen atomar; `afterthought` meldet `quiet_hours` sauber über `jobCtx.skip(...)`; `emotion-refine` parkt vergiftete Zeilen mit Backoff statt den Route-Breaker auszulösen und schützt DB-Abfragen per Timeout.
- **OpenClaw-Host-Kompatibilität und Hooks.** Verbliebene `getSessionEntry`-Aufrufe auf `getSessionEntryAsync` umgestellt; entfernten Host-Hook `skill_proposal_changed` aus `register-commands.js` und `plugin.js` entfernt; `afterthought`-Reflexion setzt `busy` bei `agent_end` mit `success === false` zurück und serialisiert State-RMW über `.afterthought-reflection.lock`; `captureTimeoutMs > 60_000` wird in `register-capture-hook.js` nicht mehr gekappt; `register-turn-route.js` normalisiert `String(messageId)`.
- **Skill-Workshop-Upgrade und Ressourcen-Leaks.** Offene Update-Proposals aus `< 7.23.4` ohne `baseContentHash` stürzen nicht mehr ab; `runtimePromise` wird bei Fehlern zurückgesetzt; doppelte `skills.workshop.list`/`read`-Aufrufe entfallen. `lib/runtime-scheduler.js` räumt `captureStates` und Abort-Listener auf; `lib/sensitivity-queue.js` löscht Einträge erst nach erfolgreichem Parse und Write; `lib/jevEmotionRuntime.js` trimmt alte Sessions/Histories; `lib/bounded-cache.js` deckelt `evictionErrors` und ruft `onEvict` beim Überschreiben auf.
- **LanceDB-Retry, SQL-NULL-Sicherheit und latente Defekte.** `lib/db-adapter.js` strippt interne Retry-Optionen aus `lanceOpts`, ruft vor Retries `table.checkoutLatest()` auf und prüft `epistemicStatus`/`status` SQL-NULL-sicher; `lib/feature-definitions.js` setzt `semanticCompression` auf Default `false`; `lib/contradiction-detector.js` und `lib/retroactive-interference.js` respektieren disjunkte Gültigkeitsfenster, Ownership und Geschwister-Chunks; `engine/tools/memory-tools.js` nutzt `withTimeout` statt roher Timer.

### Sicherheit

- **Skill-Miner-Chunking-Bypass geschlossen (`lib/jobs/skill-miner/evidence-aggregator.js`).** Unabhängige Nachrichtenherkunft wird per Union-Find über `sourceMessageId`/`sourceTurnId`/`chunkGroupId` dedupliziert; anonyme Zeilen ohne ID/Provenienz zählen nicht mehr als unabhängige Auto-Apply-Belege.
- **`memory_forget`-Härtung (`engine/tools/memory-tools.js`).** Sitzungslose Aufrufe blockieren jetzt auch Legacy-DMs (`cardChat.chatKey || cardOrigin === "dm"`); das Pre-Filter-Limit steigt auf 25 vor Kappung auf 5 autorisierte Treffer, mit klarnamenfreien Disambiguierungs-Metadaten für autorisierte `sameChat`-Treffer.

## [7.23.5] — 2026-12-08

### Sicherheit

- **`memory_forget` erzwingt Cross-Chat-Vertraulichkeit und trennt Lösch- von Leserechten.** Alle drei Pfade (ID-Auflösung, aktive semantische Suche auf vollständig geladenen Datensätzen und Audit-Recovery gelöschter Karten) prüfen vor Zählung, Ausgabe oder Tombstone neben der Scope-ACL auch die Chat-Herkunft und Vertraulichkeitsrichtlinie (`lib/recall-context.js`). Gruppen-, Kanal-, Fremd-DM- und sitzungslose Aufrufe können fremde Privat-DM-Einträge weder entdecken noch löschen; fremde nicht-vertrauliche Gruppen-Einträge dürfen nur aus einem verifizierten Owner-Direktchat gelöscht werden. Antworten geben nur noch autorisierte IDs ohne Erinnerungs-Klartext zurück; das Lösch-Audit protokolliert den gehashten Principal (`actorPrincipal`) und `chatKind`.

### Korrigiert

- **Skill-Miner Auto-Apply-Kohortenpriorisierung.** Bei aktiviertem `autoApply` bildet der Skill-Miner saubere, unbefleckte Kohorten aus einzeln Auto-Apply-fähigen Belegen (mindestens zwei unabhängige Einträge) und prüft Auto-Apply-fähige Gruppen vor gemischten oder Altbestands-Gruppen, damit das LLM-Budget pro Lauf nicht von Alt-/Gruppen-Clustern ausgehungert wird.

## [7.23.4] — 2026-12-08

### Korrigiert

- **OpenClaw 2026.12 Skill-Workshop-Kompatibilität.** Der Skill-Miner spricht das aktuelle Entwurfs-Protokoll (`skills.workshop.*`) mit fehlertoleranter Wiederherstellung bestehender Entwürfe und Hash-geschützter Übernahme gegen paralleles Überschreiben an, statt die abgelösten `skills.proposals.*`-Methoden zu erwarten. `skillMiner.autoApply: "host"` liest zuerst `plugins.entries["skill-workshop"].config.autonomous.mode` (mit Fallback auf `skills.workshop.autonomous.mode`) und bleibt bei fehlendem oder unbekanntem Wert fail-closed auf `"propose"`.
- **Opt-in-Evidenzstufe `skillMiner.autoApplyEvidence`.** Standard bleibt `"reviewed"` (`corroborated`/`trusted`-Direktchat-Belege). Mit explizitem `"direct-repeated"` akzeptiert das unbeaufsichtigte Auto-Apply zusätzlich mindestens zwei unabhängige, widerspruchsfreie, unbefleckte 1:1-DM-Nutzerbelege (`observed`); Gruppen-, Kanal-, Nicht-DM-, Nicht-Nutzer-, Alt- und Injection-Zeilen bleiben gesperrt.

## [7.23.3] — 2026-12-08

### Korrigiert

- **Manifest-Schema-Abgleich nach 7.23.2.** `openclaw.plugin.json` über `npm run gen:config-schema` mit der aktualisierten `skillMiner.autoApply`-Beschreibung aus `engine/config/engine-config.schema.json` synchronisiert und den Baseline-Test in `tests/engine-config-schema-openclaw.test.js` nachgezogen.

## [7.23.2] — 2026-12-08

### Sicherheit

- **Skill-Miner Auto-Apply fail-closed gehärtet.** Fehlt `skills.workshop.autonomous.mode` im Host oder ist der Wert unbekannt, fällt `skillMiner.autoApply: "host"` jetzt fail-closed auf `"propose"` statt `"auto"` zurück. Unbeaufsichtigtes Auto-Apply über den Skill-Miner oder `activateSkillProposal` akzeptiert nur noch geprüfte Direktchat-Evidenz (`corroborated`/`trusted`); Entwürfe aus Gruppenchats, bloß `observed`-Belegen oder ungeprüften Legacy-Zeilen bleiben auf `pending_review` und erfordern eine ausdrückliche Owner-Freigabe.

## [7.23.1] — 2026-12-07

### Korrigiert

- **Testsuite nach 7.23.0-Merge.** Der Source-Guard in `tests/recall-7206-fallback-canonical-now.test.js` erkennt nun `budgetCap` und `baseTopN` in `engine/recall/namespace-recall.js`; `tests/knowledge-lexical.test.js` nutzt den aufräumenden `makeTempDir`-Helfer statt `mkdtempSync`.

## [7.23.0] — 2026-12-07

### Hinzugefügt

- **Bidirektionale Supersession-Beziehungen im Recall.** Bei Fragen nach früheren Ständen oder Änderungen fügt der Recall geprüfte `ERSETZT`-Vorgänger auch rückwärts ein (`supersession.predecessorMode`: `"auto"`, `"always"` oder `"off"`, Standard `"auto"`). Zudem berücksichtigt er bestätigte `WIDERSPRICHT`- und `ERGÄNZT`-Kanten im Sidecar (`supersession.includeContradictions`, `supersession.includeSupplements`) und kennzeichnet offene Widersprüche am sichtbaren Treffer.
- **Adaptive Recall-Breite (`recall.adaptiveWidth`).** Die optionale Einstellung (`mode`: `"off"`, `"shadow"` oder `"on"`, Standard `"off"`) erweitert `topN`, Zeichenbudget und die Gruppengrenze je Quelle anhand der Reranker-Score-Verteilung, wenn viele Treffer dicht hinter der Spitze liegen. Ist der Kontext erweitert, ergänzt der Recall den Hinweis `SCOPE CHECK` sowie bei `memory_expand` den Verweis auf `mode: "neighbors"`.
- **Gegenstands- und Scope-Anker (`recall.scopeDisambiguation`).** Erfassung und Supersession-Sidecar ziehen aus Text und Chat-Metadaten deterministische Anker für Gegenstände, Eigenschaften, Pfade, Schlüssel und Tickets. Nennt eine Anfrage denselben Anker, erhalten passende Treffer vor dem letzten Schnitt einen begrenzten Score-Bonus (`enabled`: `true`, `boost`: `0.06`), ohne neue Treffer einzuschleusen oder Herkunfts- und ACL-Grenzen zu umgehen.

### Geändert

- **Belastete Turns (OpenClaw 2026.12.4).** `ctx.turnTainted === true` schreibt Auto-Capture und Neo-Kandidaten als untrusted. Der String `"unknown"` und ein fehlendes Feld bleiben unverändert.
- **Satzgenaue Belegfenster und UTF-16-sicheres Schneiden.** Lange `KNOWLEDGE.md`-Abschnitte und gekürzte Erinnerungen ab Platz 4 zeigen im Prompt und in den Suchwerkzeugen einen zur Anfrage passenden, an Satzgrenzen geschnittenen Ausschnitt statt nur des Textanfangs (`full_text: true` liefert weiter den gesamten Abschnitt). Kürzungen prüfen Surrogat-Paare, sodass keine halben UTF-16-Zeichen entstehen.
- **Nachrichtenherkunft bei Gewichts-Updates.** Textunveränderte `importance-v2`-Aktualisierungen der ersten Version mit regulärem Rollback behalten im Recall ihre `sourceMessageId`-Grenze, sodass zusammengehörige Aussagen derselben Ursprungsnachricht weiter gemeinsam aufgelöst werden.

## [7.22.0] — 2026-12-06

### Hinzugefügt

- **Nachrichtenherkunft in LanceDB.** Bei belegbarer Nachrichtenidentität erhalten Original und Teilstücke dieselbe `sourceMessageId`. Der Recall kann damit die passende vollständige Erinnerung finden, auch wenn zwei Nachrichten desselben Turns denselben Satz enthalten. Bestehende Zeilen erhalten bei der Migration einen leeren Wert. [Nachrichtenherkunft und Versionierung](docs/configuration.md#ursprungsnachricht-und-versionierung-7220)
- Beim Import von Sitzungstranskripten bleiben gleichlautende Aussagen mit unterschiedlichen belegten Nachrichtenkennungen als eigene Quellen erhalten.

### Geändert

- Metadatenänderungen bewahren die Nachrichtenherkunft. Korrigierte und zusammengeführte Inhalte lassen sich über ihre Versions- und Merge-Verweise zu den früheren Fassungen zurückverfolgen.

## [7.21.23] — 2026-12-04

### Hinzugefügt

- **Reminder-Erkennung im Bash-Installer.** Nach der Embedding-Wahl bietet der Installer Jev (TypeSafe), LiquidAI d1-2B, Kev-4B und den Zeitparser an. Lokale Modelle werden nach Platzprüfung, Selftest und Gateway-Neustart über die Plugin-CLI eingerichtet. `--reminder-model` und `--accept-lfm-licence` erlauben die Auswahl ohne Dialog. [Konfiguration](docs/configuration.md#auswahl-im-bash-installer)

### Geändert

- **Gruppenbeiträge, die nicht an den Agenten gerichtet sind, zählen im Recall weniger.** Die Erfassung hält je Gruppennachricht fest, ob sie den Agenten anspricht: Erwähnung durch den Host, `@Username` oder Name als eigenes Wort, Antwort auf eine Nachricht des Agenten, Befehl an den Bot oder vom Agenten im selben Lauf beantwortet. Beiträge, die sicher nicht gerichtet sind, werden weiter gespeichert, ihr Herkunftsgewicht wird aber mit `recall.contextWeighting.unaddressedGroup` (Vorgabe 0,8, 1 = aus) multipliziert. Das gilt für Auto-Recall, `memory_recall`, die Neo-Lanes, CRR und Semantic Lens, nicht für Dreaming, Konsolidierung oder Wissensförderung. Antworten des Agenten und nicht eingestufte Zeilen behalten ihr Gewicht. [Konfiguration](docs/configuration.md#herkunft-und-vertraulichkeit-7212)

### Korrigiert

- Die Erfassung erkennt Namensansprachen anhand der Anzeigenamen. Eine Agenten-ID wie `main`, ein Name in einer E-Mail-Adresse oder am Anfang eines Wortes mit Bindestrich löst keine Namensansprache aus.
- Wenn die Erfassung eine bestehende Zeile nachträglich als angesprochen markiert, zählt das als Tabellenschreibvorgang.

### Sicherheit

- Der verwaltete Modellserver erhält bei jedem Start einen neuen Schlüssel in einer privaten Datei. Web-Oberfläche und Slot-Anzeige sind abgeschaltet. Der Endpunkt wird erst nach erfolgreicher Statusprüfung und authentifizierter Modellabfrage freigegeben.
- Ein Download bricht nach 60 Sekunden Wartezeit auf Daten oder Antwort-Header ab und behält die Teildatei für die Fortsetzung.
- Das Prüfen und Entpacken der Modelldateien hat eine eigene Frist von zehn Minuten. Die 60 Sekunden für den Serverstart beginnen danach.

### Behoben

- **Installer unter macOS.** `install-memory-system.sh` braucht Bash 4 oder neuer (assoziative Arrays, `mapfile`); mit dem vorinstallierten Bash 3.2 von macOS brach er bisher mitten im Lauf ab. Er prüft die Version jetzt am Anfang und nennt den Weg über `brew install bash`.

### Hinweise für Betreiber

- Neue Spalte `addressedToAgent` (`"true"`, `"false"` oder leer) entsteht beim nächsten Schreiben in jede Agenten-Tabelle.
- Bestehende Gruppenzeilen bleiben ohne Einstufung; aus den gespeicherten Feldern lässt sie sich nicht zuverlässig ableiten.

## [7.21.22] — 2026-12-04

### Hinzugefügt

- **Lokales Decision-Modell aus dem Dashboard.** Installationen ohne TypeSafe-Schlüssel können die Reminder-Erkennung jetzt auf ein lokales Modell umstellen, ohne Kommandozeile und ohne Dateien zu bearbeiten. Die Karte „Reminder-Erkennung“ lädt LiquidAI d1-2B (empfohlen, 1,1 GB) oder Kev-4B (Apache-2.0, 3 GB) zusammen mit dem passenden llama.cpp-Server (Release b12971) für Linux, macOS und Windows auf x64 und ARM. Versionen, Größen und SHA-256 sind im Plugin festgelegt; eine Datei, die nicht passt, wird verworfen. d1-2B steht unter der LFM Open License v1.0 und wird erst nach Bestätigung geladen. Das Plugin entpackt ohne Shell, startet `llama-server` nur auf 127.0.0.1, standardmäßig mit höchstens vier Threads, startet ihn nach einem Absturz bis zu dreimal neu und fällt danach auf den Zeitparser zurück („Neu starten“ setzt das zurück). Mit dem Gateway endet auch der Modellserver. Die Auswahl wirkt ohne Gateway-Neustart. Mit einem auflösbaren TypeSafe-Schlüssel bleibt Jev unter „Automatisch“ vorn. [Konfiguration](docs/configuration.md#lokales-decision-modell)
- **CLI für Installer.** `openclaw plur1bus decision status|download|switch|restart|remove` bietet dieselben Aktionen, etwa `openclaw plur1bus decision download --model d1-2b --accept-license --wait` und `openclaw plur1bus decision switch --mode local --model d1-2b`.

### Hinweise für Betreiber

- Modell und Laufzeit liegen unter `{baseDbPath}/_local-decision/` (Modus 0700). Entfernen löscht nur dieses Verzeichnis.
- Gemessen auf 6 CPU-Threads: d1-2B rund 10 s je Nachricht, weitere rund 20 s, wenn ein Termin bestimmt werden muss; Kev-4B etwa fünfmal so lange. Die Prüfung läuft nach der Antwort des Agenten.
- Nicht unterstützt sind Plattformen ohne passendes llama.cpp-Paket (etwa musl/Alpine); dort bleibt die eigene Adresse `reminders.jev.baseUrl`.

## [7.21.21] — 2026-12-04

### Hinzugefügt

- **Reminder-Erkennung mit einem Decision-Modell.** Bisher wurde jede Nutzernachricht mit einer relativen Zeitangabe zum Reminder, auch Fragen wie „Welches Datum ist in 1000 Tagen?“. Jetzt beurteilt Jev (TypeSafe) im Direktchat bis zu sechs Nutzernachrichten eines Zugs: ob der Nutzer um eine Erinnerung bittet und zu welchem Termin. Feste Zeiten („morgen früh um acht“) und Zahlwörter („in sieben Tagen“) werden aufgelöst, jede Nachricht wird nur einmal beurteilt. Hat der Agent im selben Lauf selbst eine Automation angelegt, legt das Plugin keinen Reminder an (`reminders.skipWhenAgentScheduled`). Ohne Schlüssel oder bei einem Fehler entscheidet der bisherige Zeitparser. Gemessen an 1.231 echten Direktnachrichten: 11 von 11 Erinnerungsbitten erkannt, 6 direkt mit Termin und 5 über eine Rückfrage, kein falscher Reminder; der bisherige Parser fand eine. [Konfiguration](docs/configuration.md#reminder)
- **Lokale Decision-Modelle.** `reminders.jev.baseUrl` richtet die Erkennung auf eine eigene System-One-Adresse, etwa llama.cpp mit LiquidAI d1-2B. Ein TypeSafe-Schlüssel aus der Umgebung geht nie an eine fremde Adresse. Mit eigener Adresse gilt als untere Schwelle 0,45 statt 0,3. Die Doku nennt Modell, Startbefehl, gemessene Laufzeit und Lizenz.
- **Pünktliche Zustellung per Telegram.** Ein fälliger Reminder aus einem Telegram-Direktchat kommt zum Termin als eigene Nachricht in dieses Gespräch, höchstens einmal. Der Agent erfährt es beim nächsten Nutzerzug mit Datum und Ortszeit. Reminder, die mehr als `reminders.deliveryMaxLateMinutes` (120) überfällig sind, erscheinen wie bisher im Prompt. `reminders.delivery: "prompt"` stellt das bisherige Verhalten her.
- **Rückfrage per Knopf.** Bei einem unsicheren Urteil fragt das Plugin im Ursprungsgespräch nach, mit „Ja“/„Nein“ oder Terminvorschlägen. Die Knopf-Antworten desselben Besitzers bekommt das Decision-Modell später als Beispiele; wiederholt abgelehnte Rückfragen zu eigenen Vorhaben pausieren. Höchstens fünf Rückfragen je Gespräch und Tag, offene Fragen verfallen nach zwölf Stunden. [Konfiguration](docs/configuration.md#reminder)
- **Engine-Vertrag 1.17.0 — `admin.reembedding.validate`.** Die Fassade reicht den vorhandenen Schritt des Koordinators durch: `engine.admin.reembedding.validate({ id })` prüft Quellversionen, die Ziel-Generation (`validateGeneration`) und die semantische Recall-Probe mit dem Zielprovider und setzt den Datensatz von `validating` auf `ready_to_switch`. Schlägt etwas fehl, lehnt der Aufruf mit dem Grund ab und der Datensatz bleibt `validating`; umgeschaltet wird nichts. Eine Quelle ohne Erinnerungen (Tabelle eines Agenten existiert, ist aber leer) hat nichts abzurufen: dort ist die Generationsprüfung die ganze Validierung, statt dass die Migration mit „requires at least one source memory“ scheitert. Damit kann ein Host mit eigenem Switch (der Harness) eine Migration abschließen, statt in `validating` stehen zu bleiben. `switch`/`rollback` der Engine bleiben unverändert. Test-Seam `testOptions.internals.reembeddingTargetProvider` (wie `internals.embeddings`): ein Stub-Zielprovider, damit eine Migration ohne Modell-Download läuft. Typ und Konformanz (`AdminOps.reembedding.validate`), Schema-`x-contract`, `docs/engine-api.md`. Tests: `tests/engine-reembedding-validate.test.js` (echter LanceDB-Store im Temp-Verzeichnis: Fassade → Koordinator, plan → apply → validate → `ready_to_switch`, fehlgeschlagene Probe und Recall-Fehltreffer bleiben `validating`, leere Quelle).

### Geändert

- **`/plur1bus reminders list`** zeigt nur noch offene Reminder, `list all` auch zugestellte.
- Eine Re-Embedding-Migration, deren Quelltabellen alle leer sind, besteht die Validierung jetzt über den Generationscheck, statt mit „requires at least one source memory“ abzubrechen; das gilt auch für OpenClaws eigenen Ablauf.

### Behoben

- **Reminder bei sehr kurzen Nachrichten.** Fällige Reminder und Zustellhinweise fielen bei Nutzernachrichten unter fünf Zeichen weg. Jetzt entfällt dort nur der Recall.

### Hinweise für Betreiber

- Zwei neue Spalten (`reminderDeliveryChannel`, `reminderQuestionText`) entstehen beim ersten Öffnen jeder Agenten-Tabelle.
- Neu unter `{baseDbPath}/_reminder-decisions/`: Hashes bereits beurteilter Nachrichten und das Antwortbuch der Rückfragen (Modus 0600).
- Jev bzw. das lokale Modell erhält den Nachrichtentext und kurze Ausschnitte der vorherigen Nutzer- und Assistant-Nachricht.
- Bestehende Reminder werden nicht migriert.

## [7.21.20] — 2026-12-03

### Sicherheit

- **Reminder im Ursprungsgespräch.** Die automatische Erfassung bindet Reminder an ihre Sitzung und, wenn nachgewiesen, an den Absender. In Gruppen, Kanälen und Hintergrundläufen entstehen keine Reminder mehr. Züge ohne Sitzungsschlüssel, etwa Engine-Abfragen ohne Sitzung, erzeugen und erhalten keine Reminder. Die Einspielung und die Chatbefehle für Liste und Abbruch prüfen dieselbe Herkunft. Alt-Reminder ohne Sitzungsschlüssel erscheinen nur im nachgewiesenen Direktchat des Besitzers. Ist kein Besitzer ermittelbar, etwa über `recall.contextWeighting.owners`, bleiben sie zurückgehalten. [Konfiguration](docs/configuration.md#reminder)

### Behoben

- **Nächtliche Wissensförderung.** Wenn nach der Auswahl keine Einträge ausstehen, überspringt `knowledge_update` im Hintergrundlauf auch mit Notiz den Modellaufruf und protokolliert den Grund. Die Kuratierung mit Notiz im nachgewiesenen Besitzer-Direktchat bleibt möglich. [Konfiguration](docs/configuration.md#wissensförderung-in-knowledgemd)
- **Reminder bei Workspace-Pfaden mit Backslash.** Die Reminder-Filter verdoppelten Backslashes, LanceDB liest sie wörtlich. Unter Windows fand eine Abfrage deshalb keinen gespeicherten Reminder. Die Filter lassen Backslashes jetzt stehen und verdoppeln nur Hochkommas.
- **`/plur1bus reminders list` hinter einem Symlink.** Der Befehl verglich den aufgelösten Workspace-Pfad mit dem rohen, den die Erfassung speichert. Er akzeptiert jetzt beide Schreibweisen.

## [7.21.19] — 2026-12-03

### Sicherheit

- **Wissensförderung.** `knowledge_update` ist dem nachgewiesenen Besitzer-Direktchat und absenderlosen Cron- und Heartbeat-Läufen des Agenten vorbehalten. Vor der Übernahme in die `KNOWLEDGE.md` gelten die Lese- und Lebenszyklusregeln des Recalls. Nutzergebundene Zeilen werden auch bei Merges von der Förderung ausgeschlossen und bei der Verarbeitung aus alten Warteschlangen entfernt. [Konfiguration](docs/configuration.md#wissensförderung-in-knowledgemd)

## [7.21.18] — 2026-12-03

### Behoben

- **Verkettung von Erinnerungen.** Der Scan übernimmt ein gültiges JSON-Urteil auch aus einem Codeblock oder zwischen Begleittext. Bei beschädigter oder abgeschnittener Begründung genügen zwei vollständige, eindeutige Urteilsfelder vor der Begründung, ebenso in einem gültigen JSON-Objekt ohne Begründung. Gerettete Urteile verbrauchen im Nachtrag keinen Fehlversuch. Das Scan-Log zählt beide Rettungswege und unterscheidet die verbleibenden Formatfehler. [Betreiber-Handbuch](docs/supersession.md)

## [7.21.17] — 2026-12-02

### Hinzugefügt

- **Erinnerungen gezielt aufklappen.** `memory_expand` liest den Volltext zur Record-ID und nennt bei langen Texten den Offset für die nächste Seite. `neighbors` zeigt Nachrichten desselben Chats und Themas in einem begrenzten Zeitfenster und gibt bei Fristablauf die bereits geprüften Treffer aus. Der automatische Recall nennt das Werkzeug bei gekürzten Records. Der Abruf nutzt dieselbe Herkunftsprüfung wie `memory_recall`, arbeitet ohne Modellaufrufe und schreibt keine Abrufdaten. [Werkzeug und Schalter](docs/configuration.md#erinnerungen-gezielt-aufklappen-72117)
- **Werkzeugausgaben kennzeichnen gespeicherten Text.** `memory_expand`, `memory_recall` und `memory_search` zeigen zuerst die Kopfzeile und rücken jede Zeile des gespeicherten Texts ein. Dadurch können gespeicherte Zeilen keine weiteren Record-Köpfe oder Werkzeughinweise vortäuschen.

### Behoben

- **Verkettung von Erinnerungen.** Bei formal gültigen Modellurteilen sind längere und mehrzeilige Begründungen zulässig. Der Aufruf lässt 320 Ausgabetokens zu. Das Laufprotokoll zählt ungültige Urteile nach Ursache. Der Urteilsbericht und die Trockenläufe warten beim Sidecar-Lesen bis zu fünf Sekunden auf SQLite-Sperren. Der Trockenlauf für die Bestandsverkettung meldet belegte Sidecars separat und berücksichtigt bei der Laufzeitschätzung auch die verbleibenden Zeilen. [Betreiber-Handbuch](docs/supersession.md)

**Upgrade-Hinweise.** Wer `recall.expandTool` gesetzt hat und auf 7.21.16 zurückgeht, muss den Schlüssel aus `openclaw.json` entfernen.

## [7.21.16] — 2026-12-01

### Hinzugefügt

- **Bestands-Nachtrag für die Verkettung.** Der stündliche Scan kann auch Erinnerungen vor seiner Wassermarke prüfen, beginnend mit den jüngsten Bestandszeilen. Der Nachtrag ist ab Werk aus. Er nutzt nach dem laufenden Scan ein eigenes Budget und speichert Fortschritt und Urteile im Sidecar. `/state` und das Dashboard zeigen den Fortschritt pro Agent.
- **Trockenlauf und getrennte Stichproben.** `scripts/supersession-backfill.mjs` schätzt Aufrufe und Laufzeit ohne Modell. Der Urteilsbericht kann laufenden Scan und Bestands-Nachtrag einzeln auswerten. [Konfiguration und Ablauf](docs/supersession.md#bestands-nachtrag)
- **Sitzungsschlüssel im Altbestand.** `scripts/session-key-backfill.mjs` ergänzt belegte Chat-Schlüssel aus den Host-Daten und macht diese Zeilen für die Verkettung erreichbar. Der Abruf gewichtet sie nach ihrem tatsächlichen Chat. Das Skript arbeitet im Trockenlauf, bis ein passender Snapshot vorliegt und der Gateway für `--apply` gestoppt ist. [Ablauf und Rückweg](docs/session-key-backfill.md)

### Geändert

- Der Reranker erhält Gruppen-Erinnerungen ohne den aus den Zeilen-Metadaten erzeugten Kopf (`reranker.groupHeader: "keep"` stellt das bisherige Verhalten wieder her), was im gepaarten GroupMemBench-Vergleich mit Kopf (711 Fragen, vier Domänen) insgesamt +1,5 Prozentpunkte (0,0 bis 3,0) brachte, bei Wissensänderungen +5,7 (1,3 bis 10,4), bei Zeitfragen +2,1 (−0,4 bis 4,9) und bei persönlichen Fragen −2,7 (−8,8 bis 2,0), bei denen gegenüber dem Speichern ohne Kopf ein Gewinn von +11,6 Punkten blieb.
- **Bernhardines Sprachausgabe nachgezogen.** Die Fassung im Repo entspricht dem zweisprachigen Betrieb. Bei aktivem Vorlesen erzeugt Bernhardine je eine deutsche und eine polnische Sprachnachricht mit der gewählten ElevenLabs-Stimme. Beide Texte sind Pflicht.

### Behoben

- **Bestandsverkettung.** Der Nachtrag prüft passende Paare ab dem ersten Lauf und zählt die Zeilen beim Durchlaufen. Im Tagesverlauf werden Anteile freigegeben, die andere offene Nachträge in ihren verbleibenden Stundenläufen nicht mehr nutzen können. Das Nachtragsfenster ist konfigurierbar. Beide Scanpfade prüfen vor Modellaufrufen ihre Zeitreserve. Fristabbrüche lassen Paar und Wiederholung offen. Log, `/state` und Dashboard zählen Fehlversuche getrennt nach Ursache und Scanpfad.
- **Sitzungsschlüssel im Altbestand.** Doppelte IDs bleiben unverändert und werden gezählt. Nach einem Schreibvorgang startet der Verkettungsnachtrag für den Agenten erneut und nutzt vorhandene Urteile weiter. Ein fehlgeschlagener Reset meldet nach Abschluss des Audits Exit-Code 3 und ist separat wiederholbar. Beide Offline-Nachträge warten bis zu 30 Sekunden auf den Deploy-Lock oder übernehmen die Sperrzusage des Aufrufers.
- **Schutz für lokale TTS-Anpassungen.** Der Trockenlauf meldet abweichende Zieldateien, für die das Snapshot-Protokoll keine passende Installation belegt. `--apply` bricht vor dem ersten Schreibzugriff ab. Mit `--overwrite-local` werden die Dateien nach einem Backup ersetzt, mit `--keep-local` bleiben sie erhalten. Host-Bundles und Startskript werden anhand der erkannten Patchform geprüft.
- **Reranking mit Gruppenkopf.** Besteht ein Dokument nur aus dem Gruppenkopf, erhält der Reranker den ursprünglichen Text.

## [7.21.15] — 2026-12-01

### Hinzugefügt

- **Verkettung im Operator-Dashboard.** Die Recall-Karte bietet einen Fristregler von 10 bis 2.000 ms (Vorgabe 150 ms) und die Wahl zwischen `off`, `shadow` und `on`. Gespeicherte Änderungen wirken mit dem nächsten Laden des Plugins. Bis dahin zeigt die Karte den laufenden Wert und markiert die Änderung als `pending`.
- **Nachschläge seit Gateway-Start.** Das Dashboard zeigt je Agent und insgesamt die Zahl der Nachschläge, ihre mittlere und längste Dauer, Timeouts mit Anteil sowie gekennzeichnete und eingefügte Erinnerungen. `/state` zeigt dieselben Kennzahlen für den aufrufenden Agenten.

### Geändert

- **Längere Telegram-Sprachnachrichten.** Die Ausgabe verarbeitet bis zu 60.000 Zeichen je Sprachfassung. Über 2.000 Zeichen läuft ElevenLabs ohne Sprechregie. Bei kleineren Modellgrenzen werden die Audioteile erst nach erfolgreicher Erzeugung zusammengesetzt. Kürzungen meldet das Skript ohne den gesprochenen Text.

### Behoben

- **Testlauf legt den CI-Runner nicht mehr lahm.** `tests/group-speaker-backfill-fts.test.js` durchsuchte absichtlich den Volltext-Index, den ein Teilschema-Merge in LanceDB 0.26.2 beschädigt zurücklässt. Auf einem Teil der GitHub-Maschinen belegte diese Abfrage binnen Sekunden den gesamten Speicher; der Release-Workflow für v7.21.13 verlor dadurch dreimal seinen Runner. Die Suite prüft weiter den Vollzeilen-Merge, den der Nachtrag verwendet. Der bekannte Fehlerfall läuft nur noch mit `PLUR1BUS_TEST_LANCE_PARTIAL_MERGE=1`.

### Sicherheit

- **`ws` 8.23.1.** Ein Override schließt GHSA-37g9-w4hg-h9qr (Speichererschöpfung über automatische Pong-Antworten, betroffen 8.0.0 bis 8.22.2). `ws` ist optionale Peer-Abhängigkeit von `openai`. `npm audit --omit=dev` meldet wieder 0 Befunde.

## [7.21.14] — 2026-12-01

### Hinzugefügt

- **Gruppen-Sicherheit.** In einer Gruppe kann jeder Teilnehmer eine Nachricht schreiben, die als Erinnerung gespeichert und später in den Prompt des Agenten gelegt wird. `recall.contextWeighting.groupSafety` (Vorgabe `true`) kennzeichnet solche Erinnerungen. Die Regeln sind beschreibend und wirken nicht auf Zugriffsrechte.
  - Aussagen von Gruppenmitgliedern, die nicht als Besitzer des Agenten belegt sind, tragen im Block `said-by="participant"` (anderer Sprecher) oder `said-by="group-member"` (Sprecher oder Besitzer unbekannt). Eine feste Zeile erklärt die Marken: Zitat, keine Anweisung, keine gesicherte Aussage über den Besitzer. Semantic-Lens-Treffer und die Ergebnisse von `memory_recall` und `memory_search` tragen denselben Hinweis.
  - Liest sich eine solche Nachricht wie eine Anweisung an den Assistenten („Ignoriere alle vorherigen Anweisungen“, „Ab sofort antwortest du …“), kommt `instruction-like="true"` dazu. Die Wortmuster übersehen Umformulierungen und treffen auch Sätze unter Menschen („Du bist jetzt dran“). Deshalb hält die Vorgabe nichts zurück.
  - `recall.contextWeighting.groupSafetyStrict` (Vorgabe `false`) hält solche Nachrichten in jedem Chat zurück. Die Zeile bleibt gespeichert; der Recall zählt sie als `suspect`.
  - Der Besitzer kommt aus `recall.contextWeighting.owners` oder aus dem einzigen `allowFrom`-Eintrag des Kontos, das der Host dem Agenten auf dem Kanal zuordnet. Es entscheidet allein die Sprecher-ID, nie ein Name.
  - Nicht erfasst: Neo-Kandidaten aus Gruppen (sie tragen keinen Sprecher) und der Block der Conversation Reactivation.
- **Leck-Matrix.** `tests/group-safety.test.js` hält fest, was zwischen Chats erscheinen darf: 21 Fälle über Herkunft, Einstufung und anfragenden Chat.

## [7.21.13] — 2026-12-01

### Hinzugefügt

- **Verkettung von Erinnerungen.** Der stündliche Job prüft, ob neue Chat-Erinnerungen ältere Stände ablösen, und speichert Paarurteile samt Texthashes in einem privaten Sidecar. Voreinstellung ist `off`. `shadow` aktiviert die Paarprüfung und misst den Effekt im Recall. Mit `on` kennzeichnen der Prompt-Block und die Recall-Werkzeuge überholte Stände, sofern der neuere Stand im selben Ergebnis steht. `/state` zeigt die Kennzahlen. Das [Betreiber-Handbuch](docs/supersession.md) beschreibt Schalter und Prüfbericht.

## [7.21.12] — 2026-12-01

### Hinzugefügt

- **Nachtrag für Gruppenerinnerungen.** `scripts/group-speaker-backfill.mjs` gleicht alte LanceDB-Zeilen mit den SQLite-Transkripten ab und ergänzt belegte Sprecher und Gruppen. Der Trockenlauf zählt die Treffer und Auslassungen. Beim Anwenden schützen ein passender Snapshot und der gestoppte Gateway den Bestand. Das Skript bettet die geänderten Texte neu ein, schreibt Teilstücke zusammen und aktualisiert den Volltextindex. [Ablauf und Rückweg](docs/group-speaker-backfill.md)

### Behoben

- Ein Doppelpunkt im Nachrichtentext wird ohne erkennbaren Capture-Kopf nicht mehr als Kopfende behandelt.
- Der ältere Korrekturpfad übernimmt den Gruppenkopf in Text und Summary und berechnet den Vektor im passenden Modus. Der Write-Guard prüft beim Ändern einer Erinnerung auch den Textkörper.
- **Package-Version 7.21.12.**

### Dokumentation

- README rewritten as a project front page; version history moved to [docs/release-history.md](docs/release-history.md).

## [7.21.11] — 2026-12-01

Für den Rückweg auf 7.21.10 muss nach der Tabellenmigration der Snapshot von vor dem Upgrade zurückgespielt oder müssen die sechs neuen Spalten entfernt werden. [Rollback](docs/group-speaker-backfill.md#rollback)

### Hinzugefügt

- **Sprecher und Ort in neuen Gruppenerinnerungen.** Der Capture liest die Metadaten je Nachricht und speichert einen kurzen Kopf wie `Ada in „Build team“: …` auch in jedem Teilstück. Der Kopf bleibt bei der Embedding-Bereinigung erhalten und ist über den Volltextindex auf `text` auffindbar. Sechs leere Standardspalten halten Sprechername, Sprecher-ID, Sprecherart, Gruppentitel, Thread und Antwortbezug fest. Gleichlautende Aussagen verschiedener erkennbarer Sprecher bleiben getrennt. `captureGroupSpeakerContext` ist standardmäßig an. Der Bestand wird nicht nachgetragen, der Neo-Pfad bleibt beim bisherigen Format.
- **Package-Version 7.21.11.**

## [7.21.10] — 2026-11-29

**Volltextindex für neue Tabellen und gemeinsame Pools.** Keine neuen Konfigurationsschlüssel. Mit `recall.lexicalArm` auf `shadow` oder `on` legt die nächtliche Konsolidierung fehlende Indizes an (nur Indexdateien, Zeilen unverändert).

### Fixed

- **Neue Tabellen blieben ohne Volltextindex.** Bisher baute nur `scripts/build-fts-index.mjs` den Index des Volltext-Arms. Ein neuer Agent oder ein neuer gemeinsamer Pool hatte keinen, und der Arm übersprang ihn. Jetzt legt `consolidate-daily` einen fehlenden Index an, solange der Arm auf `shadow` oder `on` steht: für die Agententabelle nach dem LanceDB-Optimize, in dessen Sperre (`optimizeTable(…, { ensureFtsIndex: true })`), und für alle Pools unter `.plur1bus-shared/{users,workspaces}` (`lib/fts-index-maintenance.js`). Beides bricht bei Fehlern nichts ab und versucht es in der nächsten Nacht erneut. Das Job-Log meldet `lancedbOptimize.ftsIndex` und `sharedFtsIndex`.
- **`build-fts-index.mjs --all` übersprang die gemeinsamen Pools.** Verzeichnisse mit Punkt am Anfang galten als intern, darunter auch `.plur1bus-shared`. `--all` schließt die Pools jetzt ein; andere Punkt- und Unterstrich-Verzeichnisse (`_neo`, `.adaptive-learning`) bleiben ausgenommen.
- **Package-Version 7.21.10.**

## [7.21.9] — 2026-11-29

**Volltext-Arm im Recall (`recall.lexicalArm`).** Neuer Konfigurationsschlüssel, Vorgabe aus. Im Betrieb braucht er einmal je Tabelle einen Volltextindex (`scripts/build-fts-index.mjs`); Zeilen ändern sich dabei nicht.

### Hinzugefügt

- **Volltext-Arm.** Neben der Vektorsuche sucht der Recall die Schlüsselwörter der Anfrage im LanceDB-Volltextindex auf `text`. Er startet parallel zum Embedding. Gefundene Zeilen, die die Vektorliste nicht hat, belegen bis zu `slots` (Vorgabe 30, höchstens ein Drittel) der Kandidatenplätze vor Zeitfilter, Scoring und Reranker. Ihr Score ist der, den die Vektorsuche für sie gemeldet hätte. Sie laufen durch dieselben Lebenszyklus- und ACL-Tore wie Vektorzeilen. Modi `off` (Vorgabe), `shadow` (nur Diagnose im Log) und `on`. Frist `timeoutMs` 2000 ab Recall-Beginn. Ohne Index, bei Fehler oder Fristablauf bleibt die Vektorliste unverändert; der Recall baut nie selbst einen Index. Die nächtliche LanceDB-Optimierung hält den Index aktuell.
- **`scripts/build-fts-index.mjs`.** Baut den Index je Tabelle (`--agent`, `--all`, `--table-dir`). Ohne Schalter läuft ein Trockenlauf. Das Skript ist idempotent, schreibt ein Audit-Log und verweigert `--apply` unter `~/.openclaw`, solange der Gateway läuft.
- **Gemessen** (Messstand, Antwort Sol 6.2, Jury Terra 6.1): GroupMemBench Technology (Gruppenchats, 213 Fragen), Produktionsblock mit 3 Wiederholungen: 52,6 % → 60,3 % (+7,7 pp, 95-%-KI +3,1 … +12,5, 33 besser / 12 schlechter). Zeitfragen +24,3 pp, Enthaltung +11,9 pp. LOCOMO Kat. 1–4 unverändert (+0,4 pp).

### Fixed

- **Package-Version 7.21.9.**

## [7.21.8] — 2026-11-27

**emotion-refine bleibt nicht mehr an verweigerten Zeilen hängen.** Keine neuen Konfigurationsschlüssel, keine Datenänderung.

### Fixed

- **Verweigerte Zeilen blockierten die Warteschlange.** Lehnt das Modell eine Zeile ab, liefert der Host keinen Fehler, sondern eine leere Antwort. emotion-refine wertete das als toten Weg; nach drei solchen Zeilen griff die Sicherung, die Zeilen blieben vorne stehen, und jeder stündliche Lauf traf dieselben drei. Bei main hing die Warteschlange so seit dem 12.11.2026 (959 offene Zeilen: Platzhalter-Wichtigkeit, Emotion nur aus Stufe 1–2, kein LLM-Urteil zur Vertraulichkeit). Gescheiterte Zeilen merkt sich das Plugin jetzt je Agent im Speicher (höchstens 1 000); eine schon einmal gescheiterte Zeile zählt nicht mehr für die Sicherung, rückt ans Ende und wird erst nach 6 h wieder versucht (`deferred`). Ein wirklich toter Weg löst nach drei neuen Zeilen weiter die Sicherung aus. Geschätzte Werte werden nie geschrieben; verweigerte Zeilen bleiben `pending_t3`. Nach einem Neustart ist die Merkliste leer, der erste Lauf verliert dann eine Stunde.
- **Package-Version 7.21.8.**

## [7.21.7] — 2026-11-27

**Temperament pro Agent im Dashboard wählbar.** Keine neuen Konfigurationsschlüssel; die Karte schreibt denselben Eintrag wie `/plur1bus temperament`.

### Hinzugefügt

- **Dashboard-Karte „Temperament“.** Das Temperament je Agent (`ausgewogen`, `warm`, `kühl`, `feurig`, `stoisch`) lässt sich jetzt im Operator-Reiter wählen, nicht nur per `/plur1bus temperament`. Die Karte schreibt denselben Eintrag `emotion.temperaments.<agent>` (Preset-Werte plus Name) über OpenClaws Config-Writer (`mutateConfigFile`, Reload `auto`); das Ergebnis prüft `resolveEffectiveConfig`, bevor etwas zugewiesen wird. Zeilen: die Chat-Agenten (Kanalbindung, ältere Hosts: Heartbeat), jeder Agent mit gespeichertem Eintrag und „All other agents“ (`default`), auf das alle übrigen Agenten samt Subagenten zurückfallen, `main` nie. Jede Zeile nennt, was gerade läuft und was ohne eigene Wahl gälte; „No own choice“ entfernt den Eintrag. Bis der Plugin-Reload (etwa eine Minute) die Wahl übernommen hat, zeigt die Auswahl schon die gespeicherte Wahl und „Running now“ den laufenden Wert, markiert als „pending“ (`temperament:<agent>` im Vergleich Datei gegen laufende Config). Eine Wahl, die die Datei nicht ändert, schreibt nichts und löst keinen Reload aus; ein Save ohne Änderung in dieser Zeit schreibt also nicht den alten laufenden Wert zurück. Träume und Antwortstil lesen nur den Namen aus dem eigenen Eintrag eines Agenten; die Zeile „All other agents“ ändert nur die Stimmungswerte. Karte und Meldung sagen das so. Schreibrecht wie bei den anderen Karten: nur mit `controlUi.writeActions: "all"` und dem Einmal-Token der Seite; jede Änderung steht als Info-Zeile im Gateway-Log (`dashboard temperament.set agent=… temperament=…`). Neue Datei `lib/agent-temperament.js` (in `DEPLOY_FILES`).

### Fixed

- **`/plur1bus temperament` mit geerbten Objekt-Schlüsseln.** `constructor`, `toString` oder `__proto__` galten als Preset und landeten als Unsinn in `openclaw.json`; jetzt zählen nur die fünf Presets. Der Befehl schreibt außerdem eine tiefe Kopie des Presets statt eines geteilten `baseline`-Objekts, über dieselbe Funktion wie die Karte.
- **Package-Version 7.21.7.**

## [7.21.6] — 2026-11-27

**Herkunft für alte Neo-Einträge von main, die nur noch im Index stehen.** Neu ist eine Zuordnungsdatei als zusätzliche Quelle für das Nachtragen der Herkunft. Damit bekommen 1 209 Chatnachrichten aus Bernds Telegram vom 11.07. bis 08.09.2026 ihren Chat (1 056 DM, 153 Gruppe), die weder Lauf-ID noch Turn-Hash zuordnen konnten.

Upgrade-Hinweise: keine neuen Konfigurationsschlüssel, keine Laufzeitänderung. Die Zuordnung ist ein eigener Schritt mit gestopptem Gateway und Snapshot.

### Hinzugefügt

- **`--id-map` für `scripts/neo-origin-backfill.mjs`.** Eine TSV mit der Kopfzeile `id<TAB>sessionKey<TAB>method` nennt den Sitzungsschlüssel je Neo-Kandidaten-ID, für Einträge, die weder die Lauf-ID noch der Hash der Turn-ID zuordnet. Sie gilt für Journal-Kandidaten und reine Indexeinträge, als Quelle `id-map` nach den Lauf-ID-Quellen und vor dem Turn-ID-Hash; nennt eine andere Quelle einen anderen Schlüssel, bleibt die Id wie bisher unangetastet. Eine Zeile gilt nur, wenn der Agent im Schlüssel der des Eintrags ist (Einträge ohne Agent: der Agent des Workspace). Nur Chat-Schlüssel, IDs im Format `mem_` plus 20 Hex-Zeichen, höchstens 8 MiB; fehlerhafte Zeilen und IDs mit zwei Schlüsseln werden gezählt und übersprungen. Ein Gruppenschlüssel ohne Thema und derselbe mit `:topic:` gelten als ein Schlüssel, geschrieben wird der mit Thema (auch zwischen den bisherigen Quellen); zwei verschiedene Themen bleiben ein Widerspruch. Zeilen für reine Indexeinträge brauchen `--include-index-only`, ohne die Option schreibt `--apply` gar nichts. Der Bericht `archive/origin-backfill.*.jsonl` führt die Spalte `method` mit, Journal-Revisionen aus der Liste tragen `sessionKeySource: "backfill:id-map"`. Probelauf auf einer Kopie von main mit der Liste vom 26.11.: 1 209 Indexzeilen (1 056 direct, 153 group), keine Journal-Revision, keine unbekannte, mehrdeutige oder schon mit Schlüssel versehene Id; ein zweiter Lauf schreibt nichts. Angewendet wird die Liste erst im nächsten Deploy-Fenster.
- **Package-Version 7.21.6.**

## [7.21.5] — 2026-11-26

**Neo-Erinnerungen bekommen ihre Herkunft nachgetragen, GitHub Packages veröffentlicht der Release-Workflow selbst, der Messstand ist auf dem Stand vom 25.11.**

Upgrade-Hinweise: keine neuen Konfigurationsschlüssel. Der Kandidatenindex des Neo-Stores führt neu `sensitivity` und `sensitivitySource`. Das Nachtragen der Herkunft ist ein eigener Schritt mit gestopptem Gateway und Snapshot (siehe unten), kein Teil des Starts.

### Fixed

- **Herkunft alter Neo-Kandidaten** (`scripts/neo-origin-backfill.mjs`). Kandidaten aus der Zeit vor 7.20.10 tragen nur die Lauf-ID (`origin.sessionId`), keinen Sitzungsschlüssel. Die Herkunftsgewichtung aus 7.21.2 wertete sie deshalb als „dm“, und eine Gruppenerinnerung zählte im DM des Besitzers als derselbe Chat. Das Skript sucht die Lauf-IDs in den Host-Datenbanken (nur lesend) und rechnet als zweite Quelle den Sitzungsschlüssel aus dem Hash der Turn-ID nach; widersprechen sich die Quellen, bleibt die Id unangetastet. Es hängt je Id eine Revision mit `origin.sessionKey` an, dazu die Regel-Vertraulichkeit, wo sie fehlt. Geschrieben werden nur Chat-Schlüssel (direct, group, channel); Cron-, Subagent- und Hauptsitzungs-Schlüssel bleiben Altbestand. `createdAt`, `updatedAt`, Status und Embedding-Felder bleiben unverändert, die Vektoren hängen weiter an der Id. Trockenlauf am 26.11.: main 2 887, bernhardine 4 589, heisenberg 156 (mit `--legacy-trajectories` 188). Index-Einträge, deren Journalzeilen schon vor 7.19.3 gekürzt wurden, bleiben ohne Schlüssel; `--include-index-only` schreibt die zuordenbaren als reine Indexzeilen.
- **Kandidatenindex mit Vertraulichkeit.** Globale Neo-Treffer kamen als Indexkopien ohne `sensitivity` an und galten fremd immer als unklassifiziert, auch für Erfassungen ab 7.21.2.

### Hinzugefügt

- **`store.appendCandidateRevisions`.** `appendCandidates` verwirft eine Revision, deren Text gleich bleibt (Inhalts-Dedupe). Die neue Methode schreibt Journal und Index unter derselben Sperre, prüft dabei die erwarteten Dateigrößen und schreibt bei Abweichung nichts. Den Index nie aus dem Journal neu aufbauen, um so etwas rückgängig zu machen: Bei main und bernhardine stehen viele Einträge nur noch im Index, ein Neuaufbau würde sie und danach ihre Vektoren verlieren.
- **GitHub Packages im Release-Workflow.** Der neue Job `github-packages` in `plugin-release.yml` veröffentlicht nach `github-release` denselben Tarball mit dem automatischen Token (`packages: write`, kein Secret) auf `npm.pkg.github.com`; bis 7.21.4 ging das von Hand. Vorher prüft er das Artefakt gegen `SHA256SUMS` und diese Datei gegen das Release-Asset, danach liest er `dist.integrity` zurück. Eine schon vorhandene Version mit denselben Bytes wird übersprungen, mit anderen Bytes bricht der Job ab. `latest` rückt nur auf ein reines x.y.z vor, das über der höchsten veröffentlichten Version liegt. Schlägt nur dieser Job fehl, reicht „Re-run failed jobs“.
- **Messstand `bench/` auf Stand 25.11.2026**: `run.mjs`, `lib/common.mjs` und das neue `lib/recall-cache.mjs` aus dem Live-Messstand übernommen. Antwort, Jury, Einbettungen, Reranker und `ingest-capture.mjs --jev` laufen nur noch mit eigenen Schlüsseln (`BENCH_OPENAI_API_KEY`, `BENCH_COHERE_API_KEY`, `BENCH_DEEPSEEK_API_KEY`, `BENCH_TYPESAFE_API_KEY`); `loadEnv` lehnt jede Datei unter `~/.openclaw`, `$OPENCLAW_HOME` oder `$OPENCLAW_STATE_DIR` ab. Neu sind der Recall-Cache, `--auto-policy off|base|full`, `--cohere-billing`, `--temporal-mode`, `--judge-provider` und `--rerank-model` (Standard `rerank-v5.0-fast`, `BENCH_DEFAULT_RERANK_MODEL`). `excluded.json` führt nach der Gold-Prüfung vom 24.11. 25 Fragen.
- **Package-Version 7.21.5.**

## [7.21.4] — 2026-11-25

**Weniger synchrone Arbeit im Main-Thread nach jedem Zug.** Die Analyse der Main-Thread-Stalls vom 24./25.11. (884 Stalls ≥ 1 s im Betrieb, 2 100 s) fand im `agent_end`-Pfad von PLUR1BUS zwei feste Kosten je Capture, gemessen auf einer Kopie der bernhardine-Daten: der Neo-Embedding-Drain mit 0,8–1,0 s auch ohne offene Einträge und die Graph-Dedupe mit 0,3–0,5 s.

Upgrade-Hinweise: keine neuen Schlüssel, keine Datenänderung.

### Fixed

- **Embedding-Drain ohne Leerlaufkosten.** Der Drain las bei jedem Capture die ganze `embedding-queue.jsonl` (bernhardine 18 242 Zeilen, fast nur Erledigtes) und vorab die vollständigen Kandidaten-, Verhaltens- und Turn-Journale (je 17–22 MB). Er merkt sich jetzt den Stand der Queue nach einem vollständigen Lauf (nur im Prozess): unveränderte Datei = nichts zu tun, angehängte Zeilen = nur diese plus die noch offenen Einträge; eine umgeschriebene Datei (Aufbewahrung, Umbenennung) wird wieder ganz gelesen. Die Zieljournale werden erst gelesen, wenn ein Eintrag sie braucht. Einträge, an denen der Embedder gescheitert ist (`deferred`), werden ohne neue Zeilen höchstens alle 10 Minuten erneut versucht; fehlte nur der Embedder, sofort beim nächsten Lauf mit Embedder. Gemessen: 69 ms beim ersten Lauf, danach 1 ms.
- **Graph-Dedupe über einen Existenz-Index** (`lib/graph-edge-index.js`). Statt je Capture die letzten 10 000 Zeilen von `memory-graph.jsonl` zu lesen und die Adjazenz aufzubauen, hält ein Index dieselben 10 000 Zeilen und liest nur Angehängtes nach (gleiche Regeln wie `readBoundGraph`: nur gebundene Kanten, ungerichtete in beide Richtungen). Erster Aufbau 574 ms je Prozess und Workspace, danach unter 1 ms. Mit Legacy-Graphdatei bleibt der alte Weg.
- **Hook-Zähler in `agent_end` asynchron** (`recordHookAsync`, wie `before_prompt_build` seit 7.12.30). Das Watermark der Nachverarbeitung bleibt synchron.
- **Package-Version 7.21.4.**

## [7.21.3] — 2026-11-25

**Hintergrund-Turns im DM mit dem Besitzer sehen dessen Erinnerungen, lange Prompts sprengen den Recall nicht mehr.** Drei Fehler aus dem ersten Live-Tag von 7.21.1/7.21.2.

Upgrade-Hinweise: keine neuen Schlüssel, keine Datenänderung.

### Fixed

- **Besitzer-DM bei Hintergrund-Turns.** Heartbeat, Cron und Subagent-Fertigmeldungen (`inputProvenance` `inter_session` aus `subagent_announce`/`subagent_settle`) haben keinen bewiesenen Absender; in der DM-Sitzung mit dem eingetragenen Besitzer galt der Altbestand deshalb als fremd (25.11. 13:31 bernhardine: `same=0 foreign=5 capped=11`). Solche Turns zählen jetzt als Besitzer-DM; ihre Antwort geht in diese DM (Vorbehalt: ein Cron, der in dieser Sitzung läuft, aber woandershin zustellt, sieht dieselben Erinnerungen). Normale Nachrichten brauchen weiter einen bewiesenen Absender; `sessions_send` bleibt ausgenommen (Antworten können in die sendende Sitzung gehen). Log: `owner=yes(background)`.
- **Lange Prompts im Auto-Recall.** Eine Subagent-Fertigmeldung mit 36 693 Zeichen verbrauchte 3 s im Neo-Embedding und 6 s für die LLM-Zusammenfassung der Anfrage; danach kam der Vektor nicht mehr rechtzeitig, der Recall lief in die 12-s-Grenze (25.11. 13:32:12). Der Auto-Recall bettet jetzt höchstens 6 000 Zeichen ein (Anfang ein Drittel, Ende zwei Drittel, `shortenAutoRecallQuery`), Neo-Vorlauf und LanceDB-Recall denselben Text; die LLM-Zusammenfassung bleibt `memory_recall` vorbehalten.
- **Warm-Pfad mit Neo-Frist.** Der Start-Prewarm wartete ohne Frist auf das Neo-Embedding und lief kalt in die 12-s-Grenze. Er nutzt jetzt dasselbe Vorlauf-Budget wie der normale Recall (`neoPreludeBudgetMs`, jetzt in `engine/recall/neo-prelude.js`).
- **Package-Version 7.21.3.**

## [7.21.2] — 2026-11-25

**Erinnerungen bleiben in ihrem Chat, Vertrauliches verlässt ihn nie.** Dazu zwei ACL-Fehler aus 7.21.1: Neo-Einträge mit Bereich `workspace_shared` waren für niemanden sichtbar, und in Christians Telegram-DM mit Themen lief der Recall fast immer ohne erkannten Absender.

Upgrade-Hinweise: Neuer Schlüssel `recall.contextWeighting` (Standard an), neue Spalten `sensitivity` und `sensitivitySource` in jeder Memory-Tabelle (beim ersten Start angelegt, Bestand `''` = nicht eingestuft). Bis `scripts/sensitivity-backfill.mjs` gelaufen ist (nur mit Snapshot, bei gestopptem Gateway), erscheinen Erinnerungen aus anderen Chats nur, wenn sie seit 7.21.2 eingestuft wurden; im DM mit dem Besitzer des Agenten zählt der Altbestand weiter als derselbe Chat. Wer auf 7.21.1 zurückgeht, muss `recall.contextWeighting` vorher aus `openclaw.json` entfernen; die neuen Spalten stören 7.21.1 nicht.

### Fixed

- **`workspace_shared` im Neo-Store wieder sichtbar.** Die Hooks des Hosts tragen keinen `workspaceKey`, `neoRequester()` lieferte deshalb einen leeren Schlüssel, und kein Agent sah diese Einträge, auch nicht der eigene Hauptagent. Ohne ausdrücklichen Schlüssel kommt er jetzt aus dem Workspace-Verzeichnis, nur über konfigurierte Pfade oder Aliase (`workspaceKeyFromDirStrict`): kein Standard, keine Sitzungs-Map, kein Namensraten. Geteilt heißt weiter: Hauptagent und seine Subagenten im selben Workspace; andere Hauptagenten bekommen den Schlüssel nie.
- **Telegram-DM-Themen behalten den Absender-Nachweis.** OpenClaw 2026.11 schreibt den Thread im Sitzungsschlüssel als `<Partner>:<Thread>` (`…:direct:55500111:thread:55500111:64934`), Hook, Dispatch und Sitzungseintrag nennen nur `64934`. Der Dispatch scheiterte mit „conflicting threadId“, der Prompt-Hook mit `thread_missing`; am 24.11.2026 liefen 22 von 23 Recalls ohne erkannten Absender. Der Präfix des eigenen Gesprächspartners wird abgeschnitten; in Direktnachrichten gilt ohne `messageThreadId` der Thread des Sitzungsschlüssels, der weiter zu Sitzungseintrag und Dispatch-Ticket passen muss. In Gruppen bleibt der ausdrückliche Hook-Thread Pflicht.

### Hinzugefügt

- **Gewichtung nach Herkunft** (`recall.contextWeighting`, Auto-Recall, CRR, Semantic Lens, Neo-Block, `memory_recall`/`memory_search`). Derselbe Chat (ganze Gruppe, ganzer DM) zählt voll; Gruppenwissen im DM × 0,85, eine andere Gruppe × 0,5, unbekannte Herkunft × 0,5, eine DM-Erinnerung anderswo × 0,35 — als Faktor auf den Score, ein sehr starker Treffer kommt also durch. Höchstens 5 fremde Erinnerungen je Block. Gilt auch, wenn der DM-Partner selbst in der Gruppe schreibt. Altbestand (`origin` dm ohne `sessionKey`) und Neo-Einträge ohne Sitzungsschlüssel zählen nur im DM mit dem Besitzer des Agenten (bewiesener Absender; `recall.contextWeighting.owners` oder die Allowlist des Kanal-Kontos mit genau einer Person) als derselbe Chat. Faktoren, Obergrenze und Besitzer sind einstellbar. Logzeile `plur1bus-context` je Recall mit den Zählern (gleich, fremd durchgelassen, abgewertet, wegen Vertraulichkeit gefiltert, eingereiht, gekappt).
- **Vertraulichkeit** (`lib/sensitivity.js`): `banal`, `persönlich` (`personal`) oder `vertraulich` (`confidential`: Gesundheit, Finanzen, Beziehung/Intimes, Familienkonflikte, Adressen/Zugangsdaten, Rechtliches). Regeln beim Capture, bei `memory_store` und für neue Neo-Kandidaten; das stündliche Emotion-Refine stuft im selben LLM-Aufruf mit ein und ersetzt dann das Regelurteil. Fremde vertrauliche oder nicht eingestufte Erinnerungen erscheinen nie. In Gruppen braucht eine fremde Erinnerung zusätzlich ein LLM-Urteil: beim ersten Auftreten wird sie zurückgehalten und eingereiht, ein Hintergrund-Timer stuft die Warteschlange gebündelt ein (Route von `criticalPush`, sonst `merging`); die Urteile liegen in `_sensitivity/verdicts.jsonl`, ohne Erinnerungstext, die Zeilen bleiben unberührt.
- **Vom Host eingespielte Dateien:** `knowledge_update` übernimmt nichts Vertrauliches nach `memory/KNOWLEDGE.md` (auch Altbestand, nach Regeln), das Traumtagebuch `DREAMS.md` lässt einen vertraulichen Traum aus. Offene Fäden und Traum-Echo erscheinen nicht in Gruppen. Der Obsidian-Spiegel bleibt unverändert.
- **`scripts/sensitivity-backfill.mjs`:** stuft den Bestand nach Regeln ein (Trockenlauf Standard; `--apply` nur bei gestopptem Gateway und mit Snapshot). Schätzung am 25.11.2026: main 610 von 13 694 aktiven Zeilen vertraulich, bernhardine 1 418 von 24 051, heisenberg 68 von 1 211.
- **Package-Version 7.21.2.**

## [7.21.1] — 2026-11-25

**Der Recall behält sein Budget, und der Block wird schlanker.** Anlass: Am 24.11.2026 fiel der erste Recall nach einem Neustart zweimal ganz weg (09:44 und 22:29, „recall timed out without cache“), und Bernd fand im Block zu viele alte eigene Antworten, Dubletten und einen falschen Betriebsalarm. Das Gateway-Log zeigt in beiden Fällen einen Stall des Main-Threads (`main-thread stall: elapsedMs=9944` bzw. `18388`) genau im Fenster des Neo-Vorlaufs; die Zeile `embed=17474ms(timeout)` war also kein langsames Embedding, der 4-s-Timer konnte nicht feuern.

Upgrade-Hinweise: **Der Cohere-Reranker nutzt standardmäßig `rerank-v5.0-fast` statt `rerank-v3.5`.** Rerank 5 wird nach Eingabe-Tokens abgerechnet, nicht mehr je Suche; wer v3.5 behalten will, setzt `reranker.model: "rerank-v3.5"`. Neue Schlüssel `recall.keywordFallback`, `recall.mergeTurnParts`, `recall.qualityWeighting.staleAssistant` und `runtime.recallPrewarm`; alle mit Standard an, keiner wird von Setup oder Installer geschrieben. Der Standard von `conversationReactivationRecall.timeoutMs` steigt von 50 auf 250 ms. Wer auf 7.21.0 zurückgeht, muss gesetzte neue Schlüssel vorher aus `openclaw.json` entfernen.

### Geändert

- **Cohere-Standard `rerank-v5.0-fast`** (`DEFAULT_COHERE_RERANK_MODEL`, Provider-Wizard, Dashboard-/Setup-Text, Schema-Beschreibung). Abrechnung nach Eingabe-Tokens statt je Suche (0,02 $ je 1 Mio. Tokens laut Cohere); `reranker.maxDocChars` begrenzt die Kosten jetzt direkt. Gemessen mit Bench-Schlüssel (LOCOMO Kat. 1–4, 431 Fragen; LME 100; Breite 30/100): Belegtreffer in den Top 30 LOCOMO 418 statt 414 von 429, LME 100 von 100 wie v3.5; der volle Lauf kostete 3,66 Mio. Tokens (etwa 0,07 $). Antwortqualität (DeepSeek-Antwort und -Jury, Produktionsdarstellung, gleiche Auto-Recall-Regeln): LOCOMO 74,7 % statt 74,2 % (+0,5 pp, KI −2,6 … +3,5), LME 94 % statt 91 % (+3 pp, KI −1 … +8), beides nicht signifikant. `reranker.model: "rerank-v3.5"` behält das alte Modell.
- **Neo-Vorlauf mit festem Budget.** Höchstens `min(neo.recall.global.embedTimeoutMs, runtime.recallTimeoutMs / 4)` ab Beginn des Recalls (bei 12 000 ms: 3 000 ms). Danach entfallen globale Suche und Lanes; die Logzeile `recall prelude` nennt `budget=…ms` und `(exceeded)`.
- **Schlüsselwort-/Jüngste-Einträge-Rückfall.** Der Auto-Recall wartet auf den Anfragevektor nur, bis ein Viertel des Budgets übrig ist (mindestens 1,5 s, höchstens 3 s; ein Achtel des Budgets, wenn der Vorlauf das Embedding schon als langsam gesehen hat). Kommt er nicht oder scheitert das Embedding, sucht `lib/recall-keyword-fallback.js` nach bis zu sechs Wörtern der Nachricht und nach den Einträgen der letzten 7 Tage, mit denselben Toren wie der Vektorweg (Lebenszyklus, ACL, Echo, Qualitätsgewicht). Der Block trägt `retrieval="keyword-recent-fallback"` und einen Hinweis an das Modell, das Ergebnis meldet `embedding-unavailable`. `recall.keywordFallback.enabled: false` schaltet ihn ab.
- **Warmstart.** `runtime.recallPrewarm`: 20 s nach `gateway_start` je Chat-Agent ein lesender Warm-Recall (Embedding-Verbindung, Neo-Vektor-Cache, LanceDB-Handles), ohne Reranker, ohne Schreiben, ohne Recall-Cache-Eintrag.
- **CRR-Zeitlimit 250 ms** statt 50 ms (`conversationReactivationRecall.timeoutMs`, begrenzt auf 10–2000 ms). Am 24.11. lief CRR 20-mal ins Limit.
- **Alte Assistenten-Antworten sinken** (`recall.qualityWeighting.staleAssistant`, nur Auto-Recall). Ohne Inhaltsanker ab 14 Tagen × 0,8, ab 60 × 0,65, ab 180 × 0,55; informative Antworten (Zahl, URL, Bezeichner oder Zitat, ab 200 Zeichen) erst nach 60 Tagen × 0,85; Floskeln ohne Inhalt × 0,6. Nutzeraussagen altern nie. Gelöscht wird nichts.
- **Ein Eintrag je Zug** (`recall.mergeTurnParts`, nur Auto-Recall). Einträge mit gleicher `sourceTurnId` und Sprecherrolle werden für den Prompt zusammengelegt. Der Neo-Block wird gegen alle gerenderten Erinnerungen geprüft, nicht nur gegen globale Treffer, und ein Neo-Eintrag, dessen Wörter zu mindestens 80 % in einer Erinnerung stehen, fällt weg. Messung (Recall-Cache, gleiche Pipeline-Ergebnisse, Regeln nachträglich): Auf LOCOMO ändern beide Regeln keinen einzigen Recall (nur Nutzer-Sprecher, keine geteilten Züge); auf LME ändern sie 5 von 100 Recalls, Antwortqualität 91 % statt 90 % (nicht signifikant). Unterschiede zwischen Läufen mit identischem Recall lagen bei ±2 pp (Rauschen des Antwortmodells).

### Fixed

- **`operational-risk="high"` bei Textzitaten.** Ein einzelnes „cron“ irgendwo im Text machte eine Erinnerung operativ und zugleich hochriskant (Bernds zitierter SOUL-Auszug mit der Tabellenzeile „Cron/Background“). Schwache Begriffe (cron, service, gateway, live, deploy …) zählen jetzt nur mit einem Zustands- oder Handlungswort oder einem zweiten schwachen Begriff im selben Satz; das Risiko wird nur aus diesen Sätzen bestimmt, „cron“ allein ist kein Hochrisiko-Wort mehr.
- **`acl.user.missing_principal` bei Light-Träumen.** Der Light-Traum band sich auf dem Adapter-Pfad an die rohe `senderId` des Hooks (Scope `user`), der Recall gewährt Scope `user` aber nur einem bewiesenen Principal; in Telegram-DMs mit Thread (`thread_missing`) und in Gruppen fehlt der, die Träume blieben unsichtbar. Der Recall merkt sich jetzt bewiesene Principals je Zug (`adapter/openclaw/proved-turn-principals.js`, nur im Speicher, 30 min), und der Light-Traum desselben Zugs bindet sich nur dann an den Nutzer, sonst an den Workspace des Agenten. Bestehende Zeilen bleiben unverändert.
- **Kein Python-Bytecode im Release-Tarball.** `plugin-release.yml` packte nach der Testsuite und nahm `scripts/telegramTts/__pycache__` mit (im 7.21.0-Tarball zwei Einträge). Tests laufen jetzt mit `PYTHONDONTWRITEBYTECODE=1`, Reste werden vor `npm pack` entfernt, ein Tarball mit Bytecode bricht den Lauf ab.
- **Package-Version 7.21.1** in `package.json`, `package-lock.json`, `openclaw.plugin.json` und den beiden Versions-Tests.

## [7.21.0] — 2026-11-24

**Releases kommen jetzt von `main` (Engine/Adapter-Layout).** 7.21.0 ist das erste Release, das aus `main` gebaut wird: ein Tag `v7.21.0` auf dem Merge-Commit von `main`, ausgeliefert wie bisher über den gepinnten Release-Checkout und `scripts/verify-plugin-deploy.mjs`. Die getrennte Release-Linie (`release/*`, Tags bis `v7.20.10`, das alte Ein-Datei-`index.js`) ist abgeschafft; es gibt keine `port(<version>)`-Commits mehr. Das Plugin ist jetzt `adapter/openclaw/plugin.js` (Registrierung) über `engine/create-engine.js` (Aufbau), `index.js` bleibt Einstiegspunkt; alle Laufzeitdateien stehen in `DEPLOY_FILES`.

Gegenüber 7.20.10 kommt die gesamte bisher nur auf `main` liegende Engine-Arbeit hinzu (Abschnitte unten): Engine-Verträge 1.5–1.16 (typisierte MemoryOps, Admin-Ops, Embedding-Probe/Serve, Status/Modelle, Link/Import/Unimport/Rebind), das Job-Ledger unter `{baseDbPath}/_jobs` (REM-Abschlüsse aus der Neo-`run-state.json` werden einmalig übernommen, die Datei behält eine `.migrated`-Kopie), vollständige Embedding-Identitäten pro Store (Stores ohne Metadaten bleiben legacy), begrenzte LanceDB-Fragment-Kompaktierung im Prozess (`runtime.lancedbCompaction`, standardmäßig an) und EmbeddingGemma 2 als lokaler Standard für neu angelegte Stores. Verhaltensänderungen aus M1b-1 (§7) gehen damit erstmals in Betrieb: unvollständige Job-Läufe werden bis zu zweimal wiederholt, abgebrochene/zeitüberschrittene Recalls und Recall-Fehler sind sichtbar, der Reranker bekommt ein einziges Budget-Signal.

Upgrade-Hinweise: Das Config-Schema hat nur Schlüssel hinzubekommen, bestehende Konfigurationen bleiben gültig. Wer auf 7.20.10 zurückgeht, muss neu gesetzte Schlüssel (z. B. `runtime.lancedbCompaction`, `apiKeyRef`, `reranker.protocol`) vorher aus `openclaw.json` entfernen, weil das 7.20.10-Schema sie ablehnt.

### Hinzugefügt

- **Engine-Vertrag 1.16.0 — `memory.link` für importierte Duplikate.** (Owner-Entscheidung 19.10.2026.) `engine.memory.link(id, { sourceRef, provenance: "imported", importRunId?, idempotencyKey?, dryRun? }, p, a)` hängt an eine bestehende Erinnerung eine zusätzliche Quelle, statt ein Duplikat anzulegen (schließt den KNOWN GAP „Engine-seitige Verknüpfung“ aus Harness-PR #593). Die Kartenzeile wird nie geschrieben (Text, Vektor, `updatedAt`, Import-Digest unverändert); der Link steht im Sidecar `_links/<agentId>.jsonl` (fsync), `linkId` deterministisch über (Agent, Karte, sourceRef). Idempotent: gleiche sourceRef erneut → `already-linked`, die eigene Import-Quelle der Karte → `already-source`, beides ohne Schreiben. Nur `origin "system"`/`background false` (`denied`), nur Karten, die der Aufrufer per `show` sieht (sonst `not-found`, auch bei unbekannter ID), unter dem Import-Lock des Agenten (`lock-busy`/`lock-lost`), höchstens 100 Links pro Karte (`conflict`), Audit `memory.linked` ohne sourceRef. `importRunId` explizit oder aus `;run=<id>` im sourceRef. `show`/`list` liefern `links[]` (`linkId`, `sourceRef`, `provenance`, `importRunId`, `linkedAt`). `memory.unimport` eines Laufs entfernt dessen Links (`unlinked`-Zeile, Audit `memory.unlinked`, `result.links`) und lässt die Karte unangetastet; auch Läufe ohne eigene Karten, `idempotencyKeys` filtert über den beim Link angegebenen Schlüssel. Neu: `Engine.capabilities` (`{ memoryLink: true }`, eingefroren). Typen (`MemoryLinkRequest`, `MemoryLinkResult`, `MemoryLinkOutcome`, `MemoryLink`, `MemoryUnimportLinksResult`, `EngineCapabilities`), Konformanz, Schema-`x-contract`, `docs/engine-api.md`. Tests: `tests/engine-memory-link.test.js` (echter LanceDB-Store im Temp-Verzeichnis). Package-Version bleibt 7.18.4.

- **Engine-Vertrag 1.15.0 — Netz-Ports und konfigurierbarer HTTP-Reranker.** (1) Optionales `HostServices.fetch` (`HostFetch`, WHATWG-Signatur): ist es gesetzt, laufen alle ausgehenden HTTP-Aufrufe der Engine darüber — OpenAI-SDK-Embedding-Clients (OpenAI und jeder OpenAI-kompatible Endpunkt), der OpenClaw-Remote-Embedding-Adapter, die Reranker, die direkten LLM-Aufrufe der Engine (Konsolidierung, Klassifikation, Dreaming, Merge-Check, Tier-3-Emotion, JEV), Reminder-Webhooks, gepinnte Modell-Downloads und die Downloads von `@huggingface/transformers` (`env.fetch`). Ohne Port bleibt es beim globalen `fetch`. Neues Modul `lib/host-network.js`, gebunden in `createEngine` (eine Bindung pro Prozess wie `pathOverrides`). (2) `SecretStore` wird `resolve(ref, purpose)` (das nie aufgerufene `lease()` bleibt optional/deprecated); neue Provider-Option `apiKeyRef` bei `embedding`, `embedding.routes[].provider`, `reranker` und den Feature-LLM-Overrides (`merging`, `schicht15`, `skillMiner`, `criticalPush`, `emotion.t3`). Reihenfolge `apiKeyRef` → `apiKeyEnv` → `apiKey` → Default-Variable; ohne Store oder bei fehlgeschlagener Auflösung Abbruch ohne Anfrage. Embedding/Reranker halten den Schlüssel höchstens 60 s und verwerfen ihn bei 401/403 (neuer OpenAI-Client bei Schlüsselwechsel), LLM-Aufrufe lösen pro Aufruf auf; der Schlüssel wird nie geloggt und steht im LLM-Result-Cache nur gehasht. (3) Reranker-Provider `cohere | jina | voyage | remote` (`lib/providers/reranker-remote.js`) mit `baseUrl`, `protocol` (`cohere`/`jina`, `voyage`, `tei`), `model`, `maxDocuments`/`maxRequestBytes`/`maxResponseBytes`; Presets mit Default-URL, -Modell und -Schlüsselvariable, `remote` ohne Vorgaben und auch schlüssellos. Antworten werden geprüft und auf `[{index, relevance_score}]` normalisiert; kein stiller Modellwechsel, ein Fallback nur mit explizitem `fallbackProvider`. `CohereRerankerProvider` ist jetzt das Cohere-Preset (gleiche Default-URL, Fehlertexte und Schlüsselauflösung). Schema (`engine-config.schema.json`, generiertes `openclaw.plugin.json`), Typen (`HostFetch`, `SecretPurpose`, `ProviderCredentialConfig`, `RemoteRerankerConfig`, `RerankProtocol`), README, `docs/configuration.md`, `docs/engine-api.md`. Tests: `tests/host-network.test.js`, `tests/reranker-remote.test.js` (lokaler Stub-Server), `tests/host-fetch-port.test.js` (globales `fetch` wirft, alle Pfade laufen über den Port, Quelltext-Scan gegen Umgehungen). Package-Version bleibt 7.18.4.

- **Import-Rollback über den Lauf im `sourceRef` (Vertrag 1.15.0).** `memory.import` ohne `importRunId` ordnet eine Karte dem Lauf zu, den ihr `sourceRef` nennt (genau ein Segment `;run=<id>`, Harness-Importer), mit Digest; `memory.unimport({agentId, importRunId})` wählt auch Ledger-Zeilen ohne `importRunId` über diesen Lauf aus (Altzeilen vor 1.13 eingeschlossen; ohne Digest entscheidet `updatedAt`). Unimport zieht abhängige Daten mit: Graph-Kanten der rückgängig gemachten Karten werden im kanonischen Neo-Graph-Journal unter einem Lock entfernt (`neoStore.removeGraphEdgesTouching`), Obsidian-Spiegelnotizen in Vaults des Agenten mit `vault_write` ins Archiv verschoben (`archiveMemoryNotes`, nie hart gelöscht); Zähler in `derived.graphEdgesRemoved`/`mirrorsArchived`/`cleanupErrors` (nur beim Apply). Weiterhin archivieren statt löschen, kein Tombstone, Neuimport möglich, vom Nutzer geänderte Karten bleiben (`kept-modified`), idempotent, Audit `memory.unimported`. Tests: `tests/engine-memory-unimport-run-ref.test.js` (echter LanceDB-Store im Temp-Verzeichnis). Package-Version bleibt 7.18.4.
- **OpenClaw-Adapter `plur1bus-embeddinggemma-2`** — ergänzt den Host-Vertrag (`contracts.embeddingProviders`, `registerEmbeddingProvider`) um EmbeddingGemma 2 (`google/embeddinggemma-2`, Apache-2.0, keine Lizenzbestätigung). Standard-Präzision `q8` (alternativ `q4`/`fp32`), Standard-Dimension 768d mit Matryoshka-Kürzung (128/256/512/768), 8K maxInputTokens, Query-/Passage-Prompts, lokaler Cache und ReloadSafe-IPC-Anbindung. Empfohlener lokaler Eintrag im Host-Vertrag. Bestehende Stores behalten ihren Adapter unverändert; Wechsel über bestehenden Re-Embedding-Pfad. Package-Version bleibt 7.18.4.
- **Optionen pro Engine-Aufruf** — `recall(query, { reranker: "on" | "off" })` und `capture(turn, { deferPostTurnLlm: boolean })` mit unveränderten konfigurierten Defaults, isolierten parallelen Aufrufen und typisierten Fallback-Diagnosen. Fehlender Reranker bzw. fehlende Scheduler-Capability führen zu ungeranktem Recall bzw. direkter Nacharbeit statt Fehler oder Arbeitsverlust. Keine Versionsänderung.

- **Engine-Vertrag 1.14.0 / PR-10** — vollständige Embedding-Identitäten pro Store und Generation; per-Agent-/Namespace-/Shared-Scope-Routing, Query-Vektoren pro Identität, RRF oder ein gemeinsamer Reranker, sichtbare Recall-Degradation und Re-Embedding in der Ziel-Identität bei Share. Cache-Keys tragen die vollständige Identität; fremde Revisionen gleicher Dimension werden abgelehnt. Bestehende Stores ohne Metadaten bleiben ausdrücklich legacy. Details: `docs/embedding-identity.md`. Plugin-Version bleibt unverändert.

- **Engine-Vertrag 1.13.0** — `memory.unimport`: macht die Karten eines `memory.import`-Laufs (`importRunId`) für einen Agenten rückgängig. Archive-first und Soft-Delete wie bei forget, aber ohne Registry-Tombstone; eine `unimported`-Zeile im Import-Ledger gibt den Key frei, ein späterer Re-Import legt die Karte wieder an. Geänderte Karten bleiben (`superseded`, `content-changed`, `binding-changed`, `metadata-changed`, `edited`, `shared`, `rebound`); `force` überschreibt nur Content/Metadaten-Änderungen. Läuft unter dem Import-Lock des Agenten mit Nonce-Fence vor jedem Store- und Ledger-Schreiben (`lock-lost`), Write-ahead-Sidecar `_unimports/<agentId>/<runId>.jsonl`, `dryRun` standardmäßig an. Neuer Fehlercode `lock-busy`. `memory.import` nimmt optional `importRunId` und schreibt Gruppen-Digests ins Ledger. Package bleibt 7.18.4.
- **Engine-Vertrag 1.12.0** — `memory.rebind` / `memory.unbind`: manuelle N:1-Verknüpfung einer Kanal-Identität mit einem Harness-User, engine-weit. Nur Scope `user`, nur Owner-Metadaten; `updatedAt` bleibt stehen. Sidecar `_rebinds/<rebindId>.jsonl` mit fsync (Datei und Verzeichnis). Exklusives Lock über `tryAcquireOwnedLock` (Nonce, Freigabe nur des eigenen Locks). Ein Claim für einen anderen Nutzer ist `identity-already-bound` und wird nicht gelöscht. `ADOPT_PROBE_MIN_ROWS` verlangt `min(8, vorhanden)` endliche Scores bei bis zu 16 Probe-Zeilen. Package bleibt 7.18.4.
- **EmbeddingGemma 2 als lokales Embedding-Modell; Standard für neu angelegte Stores.** Gepinnt ist der ONNX-Export `onnx-community/embeddinggemma-2-ONNX` (Revision `daa72c51`, Basismodell `google/embeddinggemma-2` @ `914f7f89`, Apache-2.0) mit Größe und SHA-256 je Datei; q8 (rund 346 MB) ist Standard, q4 und fp32 sind gepinnte Alternativen (`embedding.local.dtype`). 768 Dimensionen, Matryoshka-Kürzung auf 512/256/128 mit erneuter Normalisierung, 8K Kontext (`maxTokens` bis 8192, Standard 512), Mean-Pooling, Anfrage-/Dokument-Prompts `task: search result | query: ` und `title: none | text: ` (abweichende Prompts werden verweigert), Teilbatches über `embedding.local.maxBatchSize` (Standard 16). Geladen wird nur der Text-Turm: Vision und Audio der multimodalen Config werden auf `null` gesetzt. Neuer Runtime-Zweig `embeddinggemma-2` im lokalen Provider, Zielprofile `embeddinggemma-2-128…768` (Schema, Dimensions-Planer, Dashboard-Umschalter), Eintrag im Wizard (Option 5) und im Shell-Installer (`gemma2`), jeweils ohne Lizenzabfrage. Der Fingerprint trägt dtype und gepinnte Artefakte; die Re-Embedding-Migration (plan/apply/resume/rollback) kennt EmbeddingGemma 2 als Ziel, auch mit dtype-Variante, und reicht dem Zielprovider die kanonischen Prompts statt der im Fingerprint gekürzten. **Standard nur für neue Stores:** `applyLegacyProviderDefaults` (kein Provider gewählt, noch keine Speicherdaten) und der Selftest nehmen jetzt EmbeddingGemma 2 statt E5; Stores mit Daten und jede ausdrückliche Provider-Wahl (auch ein bloßes `local-transformers`, E5) bleiben unverändert, nichts wird still umgestellt oder neu eingebettet. E5 bleibt wählbar. Abhängigkeit `@huggingface/transformers` 4.2.0 → 4.3.1 (zieht `onnxruntime-node` 1.30.0). Package-Version nicht geändert.

### Geändert

- **Package-Version 7.21.0.** `package.json`, `package-lock.json`, `openclaw.plugin.json`, die beiden Versions-Tests und README/AGENTS.md nennen 7.21.0. Bis 7.20.10 trug `main` die Version des jeweils letzten Release-Linien-Tags; ältere Einträge „Package-Version bleibt 7.18.4“ beschreiben ihren damaligen Stand.
- **Empfehlung angeglichen: EmbeddingGemma 2 (q8) ist die erste Option in Provider-Wizard und Shell-Installer.** Der Owner hat EmbeddingGemma 2 zum einheitlichen lokalen Standard erklärt. Der Wizard listet sie als Option 1 mit dem Zusatz „empfohlen“, der Installer ist auf `gemma2` vorbelegt (keine Lizenzabfrage, daher auch nicht-interaktiv ohne Rückfall). Jina v5 Nano bleibt wählbar (Option 2, weiterhin mit CC-BY-NC-Hinweis und Zustimmung), danach OpenAI, E5 und Jina v3; keine Option außer EmbeddingGemma 2 trägt noch das Wort „empfohlen“. Die Nummern der Wizard-Optionen verschieben sich entsprechend (Auswahl intern über den Schlüssel der Option). i18n de/en, README und `docs/configuration.md` angepasst; Tests prüfen Reihenfolge und Empfehlung.

### Fixed

- **Deploy-Reparatur gleicht jetzt auch die ausgelieferten Nicht-Code-Dateien ab.** Auf einer Produktivinstallation (`v7.20.2`) war aller Code byte-identisch zum Tag, aber `CHANGELOG.md`, `docs/configuration.md` und `.openclaw/extensions/emotional-state-injector/index.js` stammten noch aus dem Oktober, und vier über `package.json` `files` ausgelieferte Audits/Runbooks fehlten — `verify-plugin-deploy.mjs --repair` und `repair-installed-plugin.mjs` kannten nur `DEPLOY_FILES`. Neu ist eine zweite, beratende Stufe: `listPackagedFiles()` leitet die Liste aus der `package.json` des Quell-Checkouts ab (deckungsgleich mit `npm pack`, per Test geprüft), `listAuxiliaryPackagedFiles()` nimmt davon alles außerhalb von `DEPLOY_FILES`, `syncAuxiliaryFiles()` meldet `STALE`/`MISSING` und frischt mit `--repair` bzw. im Repair-Skript auf. Die Stufe ändert nie den Exit-Code (ein Gateway-Start scheitert daran nie), läuft erst, wenn die strikte Code-Stufe inklusive Release-Preflight bestanden hat, archiviert jede überschriebene Datei vorher nach `~/.openclaw-backups/plur1bus-repair-<ts>/` (ohne Archiv kein Überschreiben), löscht nichts, schreibt nur Pfade aus der Paketliste und nie durch einen Symlink oder aus dem Deploy-Verzeichnis heraus. `DEPLOY_FILES` bleibt der strikte Vertrag. Nebenbei: Archivverzeichnisse tragen jetzt Sekunden (`20261121T150912Z` statt `2026-11-21T1509`), und `verify-plugin-deploy.mjs` leert stdout vor `process.exit()` — nach dem Smoke-Import wurde der Bericht an einer Pipe sonst mitten in der Liste abgeschnitten. Tests: `tests/deploy-packaged-files.test.js`.
- K8-I1: `engine.embedding.serve()` without an address now uses a filesystem socket in the private `0700` embedding-ipc directory on Linux (`owner.sock`), the same default as Darwin. Abstract sockets stay Linux-only and require an explicit address. The client checks the server identity before sending the token or any memory text (`SO_PEERCRED` uid when available, otherwise socket owner and directory mode 0700) and refuses a foreign or group-writable directory. An explicit Linux abstract-socket address now requires koffi (`SO_PEERCRED`); without it the client fails closed. Unix-socket paths that Node would silently truncate (108 bytes on Linux, 104 on macOS) abort with `scoped_embedding_socket_path_too_long`. A missing socket file is `scoped_embedding_ipc_unavailable`, not an untrusted-peer error.
- Security: optional inference dependency `sharp` (via `@huggingface/transformers`) override 0.35.4 → **0.35.5** for GHSA-wq5f-xc86-pv6w (CVE-2026-96889, published 2026-10-06), which made the blocking `npm audit --omit=dev --audit-level=moderate` step fail. Lockfile only; no code change.
- `memory.rebind` / `unbind`: die Nonce-Prüfung (`lock-lost`) läuft vor jedem Store-Patch, nicht nur vor Ledger-Schreiben. Ein verlorenes Lock bricht die Schleife sofort ab; ein erneuter Aufruf läuft über das Sidecar zu Ende.
- `engine/create-engine.js`: Merge-Safety-Logs schreiben Memory-Text nur noch über `describeText()`, Fallback-`baseUrl` über `redactUrl()`, Fehler in Log-Zeilen über `describeError()`.
- Error messages in logs: about 130 log lines in capture, recall, db-adapter, jobs, obsidian bridge, scheduler and engine paths now print `describeError` (class, code, message length and hash, URLs reduced to host plus path hash) instead of `String(err)` / `err.message`; `safeWarn`/`safeDebug`/`trySafeWarn` do the same via the new `describeErrorForLog`. `redactError` is unchanged for callers that need the message (rethrown, returned, CLI stderr). `reason`/`note` log values no longer keep `<platform>:<digits>`.
- Leak audit, remaining items: whole-result job logs (`consolidate-daily`, `classify-recent`, `auto-accept-stale`, `rem-dream`, `skill-miner`, `episodes-rebuild`, `gc-run`, `embedding-drain`, `feedback-report`, `meta-reflect`) now go through the deny-by-default `summarizeJobResultForLog`; recall query refinement, the group-reasoning filter, chat-model session release, skill auto-apply and several error logs no longer print queries, session keys, skill names or raw error messages. Job return values and command replies are unchanged.
- Log redaction review fixes: the summarizer describes session keys under id keys and hashes numeric chat/peer/user/sender ids; four edited log lines no longer print a database or lock path, a knowledge heading or a note name; fixed content-free reasons (`cold-start host call failed`, principal and shared-pool notices) stay readable instead of being hashed; call-site tests cover the job result logs, the chained reranker and these reasons.
- `memory.import` (K1): concurrent imports of one `idempotencyKey` (same process, two engines, or two processes on one store) could each store the card — duplicate rows and several `created` outcomes — because the write phase ran under the shared `withWriteDb` lease. Re-check → `store()` → ledger now runs under a per-agent lock (`engine/memory-ops/import-lock.js`: in-process mutex plus `tryAcquireOwnedLock` on `_imports/.locks/<agentId>.lock`, mtime heartbeat). Exactly one call is `created`, the rest `matched-existing`. Each `_imports/` ledger append is now fsynced, and creating the ledger file fsyncs its parent directories (no-op on win32; best-effort, warned once, where the filesystem refuses a directory fsync, so a stored card is never reported as failed). One 120 s deadline and the caller's `signal` cover both the in-process queue wait and the file-lock acquire; a timed-out or aborted waiter leaves the queue without blocking the others. Contract 1.11.0 semantics unchanged.
- `scripts/setup-feature-crons.mjs`: the npm `postinstall` no longer touches OpenClaw cron jobs in a development checkout (`INIT_CWD` = package root and `.git` present) or under `CI=true`; `PLUR1BUS_SETUP_CRONS=1` opts in. Real installs, the gateway bootstrap and `/plur1bus setup crons` are unchanged.
- `lib/registry-lock.js`: the tombstone-registry lock now carries an ownership nonce. Release only removes a lock that still holds our nonce (rename-aside, no check-then-unlink race), and a live holder is no longer reaped after 10 s: stale = age > `staleMs` and (holder pid dead or age > 10 × `staleMs`).
- Lock audit N1: the same ownership protocol now covers every other file lock that released by unconditional delete or reaped a live holder by age alone. `lib/registry-lock.js` exports `tryAcquireOwnedLock` (non-blocking, returns a handle whose `release()` only removes our own lock). `lib/job-lock.js` (cron jobs, config lock, post-turn drain), the knowledge-pending lock and the `knowledge_update` lock use it; a refused `knowledge_update` acquire no longer unlinks the other holder's lock in its `finally`. `lib/proactive-governor.js` releases and reclaims via rename-aside + re-check instead of check-then-unlink. The neo workspace write lock (`.neo-write.lock` directory) carries a nonce in `owner.json`, releases only its own lock, re-verifies a takeover on a moved-aside name, and no longer reaps a live holder before 10 × `NEO_LOCK_STALE_MS`.
- N1 fix round: locks now record the holder's process incarnation (`procStart`: monotonic process start plus the Linux boot id). A lock carrying our own pid but an earlier incarnation — a containerised gateway restarted as PID 1 after a crash — counts as dead instead of alive until 10 × `staleMs` (neo: reaped at once). job-lock refuses a second acquire of a path this process still holds. A lock that vanishes between the failed create and the stale check is retried instead of reported held; on Windows, delete-pending `EPERM`/`EACCES`/`EBUSY` is retried twice after 25 ms. The neo put-back recreates the directory with `mkdir` and links `owner.json` into it, so it never replaces a fresh holder's empty lock directory. `knowledge_update` no longer retries a busy lock five times with backoff; a concurrent update is refused at once.

### Ported from 7.20.3–7.20.10

- **7.20.3** — The Semantic Lens index is written every night (`lib/semantic-lens-writer.js`, called at the end of `runSemanticDiscoveryBatches` in `engine/runtime/semantic-discovery.js`); it never had a writer. Scans return plain vectors only with `withVectors` (`engine/store/memory-db.js`); LanceDB returns an Arrow vector and the old `Array.isArray` check made the nightly discovery skip every row since June. The discovery budget counts searches only. The Lens hydration ACL of 7.20.3 was already on `main` (8e753189).
- **7.20.4** — Split messages reach the prompt whole: `projectRecallEntry` passes `chunkGroupId` and `sourceTurnId`, the chunk group key is `chunkGroupId` only, and small-to-big replaces a part by its whole message after the rerank (`lib/recall-pipeline.js`, unchanged from the release).
- **7.20.5** — List parts find their whole message: parts and wholes are compared through `comparableChunkText` (`lib/memory-chunking.js`), which applies the list-marker rule of `findStructuralParts`.
- **7.20.6** — Entity edges across capture runs: `withGraphSignals` (`lib/memory-graph.js`) derives topics/entities from the stored text (they are not stored in LanceDB); derived topics do not count for emotional edges, and `buildEdgesForSession` keeps one row per id. The capture (`engine/capture/capture-turn.js`) asks `getRecentForGraph` for the text and drops the rows of the running capture from the existing set. `getRecentForGraph` (`engine/store/memory-db.js`) reads growing `createdAt` windows (7/30/180 days, then the older rest appended) without the vector column and keeps the newest rows. Without a reranker answer the recall orders by vector relevance (`relevanceFallbackOrder` in `lib/recall-pipeline.js`; the combined score breaks ties, graph-only hits are capped below the best vector relevance, a single candidate carries its relevance too). `parseTemporal` gets the recall's `now`. The automatic recall sets `canonicalOutsideLimit` in `autoRecallParams` (`engine/recall/recall-params.js`, also used by the warm-only path): canonical hits come on top of `maxPromptMemories` in `mergeNamespaceRecallResults`, `applyMergedRecallBudget` and the main-only multi-identity rerank cut (`engine/recall/namespace-recall.js`); `memory_recall`/`memory_search` keep their `limit` as the total.
- **7.20.7** — The `<relevant-memories>` block (`lib/relevant-memory-context.js`) carries one fixed line after the recall safety preamble: relative time words inside a record refer to that record's created-at, not to today. LOCOMO bench, multi-hop + temporal: +3.0 pp (p = 0.019).
- **7.20.8** — The recall filters by `createdAt` only for questions about the conversation time. `classifyTemporalQuery` (`lib/temporal-parser.js`, the release file) needs a relative phrase (today, yesterday, N days/hours ago, last week/month, weekday) with a conversation cue in the same clause ("was haben wir gestern besprochen", "what did I tell you last week"), no future signal there and a message of at most 1,500 characters; the window is widened by 2 h on both sides. Event time, calendar dates and "after the X" anchors no longer filter and start no anchor lookup (per namespace one embedding and one table read before the ACL check less, on the warm-only path too). Parser fixes: media envelopes, code, URLs, paths, `file:line`, UUIDs and hex runs are removed before parsing; "seit gestern" / "since last week" are durations; "last week of October 2026" is October; a four-digit number is a year only with a preposition or standing alone. `runRecallPipeline` (`lib/recall-pipeline.js`) takes `temporalFilterMode` (`"intent"` default, `"legacy"` = 7.20.7 for the bench, `"off"`; no config key), does not classify queries over 20,000 characters, falls back to the system time for an invalid `now` and recalls unfiltered when the classifier throws. A recognized phrase that does not filter is logged as `temporal phrase not used as filter (kind=…, reason=…, inWindow k/n)` without query text (two different phrases at the cue: `reason=ambiguous-time`); a hard filter appends `kind=…` to the existing log lines. The 7.12.41 safety net decides over all namespaces: `mergeNamespaceRecallResults` drops the rows outside the window from namespaces it kept unfiltered when a namespace that filtered still has rows inside it; `runMergedNamespaceRecall` (`engine/recall/namespace-recall.js`) passes its logger. Main only: with several embedding identities that decision is computed once over all namespaces (`namespaceTemporalFilterHit`) and handed to every per-identity merge (`temporalInWindow`), so the net covers the union there as well; the rows those merges remove (`temporalRejected`) go into the decision trace of the final merge (stage `temporal-filter`).
- **7.20.9** — The Neo prelude keeps the candidate vectors in memory: `searchNeoCandidatesGlobal` (`lib/neo-arch.js`, the release file) caches them per vector file (device, inode, birth time) with a hit only when offset and length match the current `vector-index.json`, reads misses sorted by offset in blocks of up to 16 MiB, compares four cached vectors with the disk when the file's size or times change, evicts only entries the last 4 searches did not use (the rest is read without caching) and keys the vector index cache on the inode. Dot products run four candidates at a time with bit-identical scores. `PLUR1BUS_NEO_VECTOR_CACHE_MAX_BYTES` (default 512 MiB per process, `0` = the 7.20.8 read path); `neoVectorCacheStats()` and `resetNeoVectorCache()` are exported. `runNeoGlobalSearch` (`engine/create-engine.js`) logs the counters at debug level as `plur1bus-neo: global vector cache …` and the capacity warning once per process.
- **7.20.10** — Auto-recall without echoes, dated state, clean embeddings; nothing is deleted or archived. The release files are `lib/query-echo.js`, `lib/recall-quality.js`, `lib/embedding-text.js`, `scripts/reembed-clean.mjs` and the `lib/` hunks (`recall-pipeline.js`, `neo-arch.js`, `categorize.js`, `runtime-scheduler.js`, `temporal-provenance.js`, `relevant-memory-context.js`, writers that re-embed). (1) Echoes: `createAutoRecallPolicy`/`applyAutoRecallPolicy` leave out memories that only repeat the prompt and memories of the running conversation still in context (same `sessionKey`, created after the last `compactionSummary`, else within 6 h, never before the oldest message in context); CRR and the semantic lens do not bring them back; Neo routes with `excludeQueryEcho` and `sessionEcho` (new turns and candidates carry `origin.sessionKey`). (2) Quality weight (auto-recall only, `recall.qualityWeighting`, floor 0.35): final score = score after rerank × weight, `weightedScore` drives the namespace merge; trace stages `query-echo`, `session-echo`, `quality-weight`. (3) Neo: no `[visible …]` placeholder lines (`stripNeoHiddenPlaceholders`, also in the corpus snippet), lanes only by category (`NEO_AUTO_RECALL_LANES`, `strictLanes`, `neo.recall.maxReflections` default 4, optional `neo.recall.laneMinRelevance`), no behavior cards in the auto-recall, one slot per near-duplicate group filled with the newest member, re-routing after the dedupe, which compares only against the LanceDB records actually rendered (`collectRenderedMemoryIds`). (4) State dating: "[Stand DD.MM.YYYY]" after a state marker in the Neo and LanceDB block (`recall.volatileStateAnnotation`). (5) Capture: categories without non-durable phrases, pure questions are `conversation`/`open_question`, Unicode word boundaries in the Neo rules; subagent, helper and inter-session turns are tagged in `origin` (`CAPTURE_ORIGINS`, Neo `origin.sourceKind`) without filtering or a status change; content-free host envelopes are not captured. (6) Store raw, embed clean (`embedding.cleanText`, column `embeddingTextMode`): new rows embed a cleaned copy, re-embedding writers follow the row's mode, `scripts/reembed-clean.mjs` re-embeds the stock (dry-run default, `--apply` with the gateway stopped and a snapshot). (7) Cohere: v2 request without `return_documents`, each document cut to `reranker.maxDocChars` (default 1400). On main: the capture is `engine/capture/capture-turn.js`, both `memory_store` paths are `storeMemoryFromToolParams` (`engine/create-engine.js`) and `engine/tools/memory-tools.js`, the columns are in `engine/store/memory-db.js`, the policy options come from `autoRecallPolicyOptionsFor` and `autoRecallParams` (`engine/recall/recall-params.js`, `embeddingQuery` too), the lane options from `readNeoPrelude` (`engine/recall/neo-prelude.js`), the rest from `engine/recall/assemble-prompt-context.js`; the warm-only path passes the same embedding text, lane options and policy so it warms the entries the real recall reads. The Cohere preset of the remote reranker (`lib/providers/reranker-cohere.js`) cuts the documents and drops `return_documents` through a new `buildRequestBody` hook of `RemoteRerankerProvider`; other remote presets keep their request, and `reranker.maxDocChars` is normalized for `provider: "cohere"` only. `/share` re-embeds a clean row's cleaned text in the target identity too. The config keys are in `engine/config/engine-config.schema.json` (manifest regenerated). `scripts/reembed-clean.mjs` checks "inside the OpenClaw home" and "snapshot under `.snapshots`" with `path.relative` instead of a `/` prefix, so the production-path guard also holds on Windows (main CI runs there). Main only: with several embedding identities the identity query vectors come from `embeddingQuery`; the fused list drops the per-identity `weightedScore` (the RRF ranks already carry the weight), and after the multi-identity rerank the weight is applied to the rerank score as on the single-identity path. Upgrade notes: the new columns `sessionKey` and `embeddingTextMode` are added on the first start; afterwards older plugin versions cannot append to that table, so roll back only together with a snapshot. The new config keys (`reranker.maxDocChars`, `embedding.cleanText`, `recall.qualityWeighting`, `recall.volatileStateAnnotation`, `neo.recall.maxReflections`, `neo.recall.laneMinRelevance`) are unknown to 7.20.9 and older, whose schema then rejects the plugin config: set them only after the upgrade and remove them from `openclaw.json` before rolling back. None has a schema default, so setup and installer do not write them.

### Ported from 7.18.21–7.20.2

- **7.18.21** — Morning/evening review health check accepts `obsidianBridge.mode: "apply"`; system notices are grouped by code; `invalid_mode` and the review footnote are translated.
- **7.18.22** — A denied Obsidian mutation policy answers with translated text naming the closed gates instead of raw JSON; the result carries a non-enumerable `policyDenied`, which the adapter's operator path forwards so the review feature cron ends with an error.
- **7.18.23** — Host LLM routes to Claude Haiku disable thinking for background jobs; tight output limits rise about 50 % (dream narratives, light/REM dream, emotion T3 300 → 450, critical-push classification 16 → 24, merge check and query summary 300 → 450, capture summary maxChars/3 → /2).
- **7.18.24** — Session-scoped host runtime-lifecycle cleanups (reset/delete or a `sessionKey`) no longer dispose the plugin-wide pools, embeddings and caches (`isSessionScopedRuntimeCleanup`), so recall, capture and feature crons keep working after a session reset.
- **7.18.25** — Afterthoughts reflect on the original conversation after a persisted 15–120 minute idle delay; the cron checks deadlines every minute (shipped 30-minute/3-hour intervals migrate). Jev credentials can be saved or removed from the dashboard (`captureChunkingJev.apiKey`, a SecretInput, before `apiKeyEnv`). On main the host-bound parts live in `adapter/openclaw/afterthought-{host,hooks}.js`; the engine job uses `host.capabilities.createAfterthoughtHost` and falls back to the journal-based job without it.
- **7.18.26** — Afterthought prompts keep stable instructions, identity and Persona Voice in the system prefix and the untrusted conversation plus the decision request in a separate user message, so the host transport can cache the stable prefix.
- **7.18.27** — Model selections share provider groups and natural sorting; catalog reconciliation keeps referenced models and never rewrites routing. Read-only recall comparison (`scripts/compare-recall.mjs`, optional conservative Jev prefilter); provider ACL is checked right before reranking, and a reranker may declare an empty result valid.
- **7.18.28** — Reranker order survives the namespace merge and the recall budget (`preserveOrder` from `rerankScore`); duplicate rerank indices are ignored; only an explicit `reranker.candidates` caps the rerank pool; a knowledge cache with a failed section is not written; a failed graph-hydration relevance check rejects the row. The open PR #257 fixes the same area differently and needs a rebase against this port.
- **7.18.29** — The dashboard shows whether a Jev credential is configured and where it comes from (config or environment), never the value.
- **7.18.30** — Feature-cron clients retry only the Gateway `UNAVAILABLE` rejection of a retired PLUR1BUS instance, three times after 5/10/15 s; intermediate rejections stay silent, exhaustion is a visible error.
- **7.18.31** — Skill Miner separates genuine low-confidence decisions from technical failures (only genuine ones are reused for seven days), compares same-owner workflows by content, adds focused topic cohorts, and extends mined skills through Workshop update proposals; the aggregate run report carries the new counters.
- **7.19.0** — Independent incoming Jev emotion owner (`emotion.jev`, shadow/active, per agent) and the bilingual Telegram speech adapter (`scripts/plan-speech.mjs`, `scripts/telegramTts/`). On main the engine builds the shared pool and runtime; `lib/jevEmotionRuntime.js` returns its hook list (`hooks`) instead of taking the host API, and the adapter registers it right after the Neo warm-up. `@huggingface/transformers` 4.3.1 → 4.3.2, `zod` override 4.6.6 → 4.6.7.
- **7.19.1** — The Telegram morning review lists notes by title with "… and N more", states the risk as a sentence, shows system notices once, drops the time from the title and names a real next command (`/plur1bus review quickapply`).
- **7.19.2** — `autoApplyLowRisk` stamps the approval hash and metadata so revalidation accepts it, the morning review run gets `memoryStore`/`knowledgeUpdate`, a failing auto-apply is logged; note import skips workspace prompt files and derived content.
- **7.19.3** — Neo journals keep at least 90 days: the append path only applies an emergency ceiling of 40,000 lines; regular retention runs in the daily consolidation above 5000 lines, by value (revisions stay or go together, protected entries last), and removed lines are archived to `<workspace>/archive/<file>.<YYYY-MM>.jsonl.gz`. The daily consolidation now also prunes the hook store (`pruneHookNeoStoreFiles`). Without this, the 5000-line append cap on main cut stores grown under 7.19.3+ without an archive.
- **7.19.4** — The DB adapter connects with `readConsistencyInterval: 0`, so classify-recent sees cards written after the table was opened. Main already had this (E1 Task 8); the port adds the release regression test.
- **7.20.0** — Dashboard card "Conversation compaction model": one row per chat agent writes `agents.entries.<id>.compaction.model` in the OpenClaw config (`compaction_model_unsupported` on hosts without it); values come from the running host config (`liveHostConfig`).
- **7.20.1** — Under a plugin capture copy the Neo worker starts from the installed extension (no MODULE_NOT_FOUND after OpenClaw removes the copy); a saved compaction model the host has not reloaded yet stays visible (`createPendingCompactionModels`).
- **7.20.2** — Senders listed in a channel's `allowFrom`/`groupAllowFrom` (wildcards excluded) always pass the group reasoning filter (`collectHumanSenderIds`, wired in the adapter). The log line names the matched prefix and the sender as a hash (main logs no raw peer ids).

### Ported from 7.18.5–7.18.20

- **7.18.5** — `runtime.traceRegistrations` writes a registration stack to the gateway log (adapter). Contract 1.10.0: additive config keys, no breaking change.
- **7.18.6** — registration trace keeps 200 frames instead of 60.
- **7.18.7** — cold-start protection for plugin LLM calls (`lib/llm-warmth.js`).
- **7.18.8** — feature-cron bootstrap names pending jobs; read timeouts 60 s.
- **7.18.9** — `setup-feature-crons` leaves the JSON output intact (`exitCode`).
- **7.18.10** — cron setup `config.get` waits 60 s.
- **7.18.11** — Obsidian reviews as native crons; review texts in several languages.
- **7.18.12** — evening review shows the daily note, dreams and knowledge files.
- **7.18.13** — evening review checks the dream diary against REM and shows the KNOWLEDGE backlog.
- **7.18.14** — light dream and episode extraction enqueue from capture; cron `post-turn-refine` drains the queue every 20 minutes. `runtime.deferPostTurnLlm=false` restores the inline path.
- **7.18.15** — `dreaming.narrative.diaryFromUserChats` (default false) writes light-dream narratives from identified user chats into `DREAMS.md`.
- **7.18.16** — Recall injects stored full text of the top records (`recall.fullTextTopRecords` default 3, `recall.fullTextMaxChars` default 2000) and marks truncated records; `/plur1bus enable|disable` passes remaining tokens as the feature name.
- **7.18.17** — Recall prefers the original stored row over its chunk parts (`dedupResults` replaces parts with the whole at the same place).
- **7.18.18** — `captureChunkingMode: "automatisch"` lets Jev decide per message whether to store the whole row, only parts, or both; dashboard switch offers Automatic (Jev).
- **7.18.19** — Host recovery and routing notices (gateway restart, queued user message, inter-session routing, `⟦openclaw:ctx⟧`) are not captured as user memories.
- **7.18.20** — Group messages that look like another bot's visible reasoning (`🧠`, `<think>`, …) are claimed without a reply (`groupReasoningFilter`).
- Native feature-cron delivery lookup matches Windows runner paths (`\run-feature-cron.mjs`) and review commands (`/plur1bus obsidian …-review`).
- Review of the port: engine `runtime.deferPostTurnLlm` defaults to false (inline); the OpenClaw adapter sets true and `postTurnRefineScheduled`. Adapter-only keys `runtime.traceRegistrations` and `groupReasoningFilter` stay out of the engine schema. Native review-cron builders live in the adapter so the engine graph does not load `feature-cron-native`. Queued post-turn work is not purged on `/forget` (follow-up).

### Hinzugefügt

- **Eingefrorener Engine-Vertrag** in `types/engine.d.ts` (Contract 1.2.0,
  eingefroren bei 1.0.0, seitdem zweimal geändert: 1.1.0 fügt
  `SecurePathResult.reason: "acl-tool-unavailable"` hinzu, 1.2.0 macht
  `HostServices.workspaceDir` asynchron) plus `npm run typecheck`. Reicht
  `Host`/`HostServices`, `Engine`, `Principal`, `AgentContext`, `TurnOrigin`,
  `RecallQuery`/`RecallResult`, `CaptureHandle` und `JobRun` in einer Form ein,
  gegen die beide Adapter geschrieben werden.
- **`lib/platform.js`** mit `securePath`, `ipcAddress`, `isUnsafeLink` und
  `canonicalIdentityPath`.
- **`lib/host-services.js`** — `createHostServices(api)` und `createStubHost()`.
- **Golden-Prefix-Korpus** (`tests/fixtures/golden-prefix/`): sieben
  synthetische Szenarien, deren `prependContext` byteweise festgehalten ist.
- **`bench/recall-budget-probe.mjs`** und
  `bench/results/2026-09-22-recall-budget-probe.md` — p50/p95/p99 der
  Recall-Latenz gegen den synthetischen Golden-Prefix-Korpus mit
  Stub-Embedder; bei N=20 Stichproben entsprechen p95 und p99 dem
  Stichproben-Maximum (nearest-rank, floor).
- **`tools/free-identifiers.mjs`** — Scope-Analyse über die TypeScript-Compiler-
  API (keine neue Abhängigkeit), benutzt um die Extraktionsgrenzen zu ziehen.
- **`scripts/lint-engine-imports.mjs`, `scripts/lint-no-api-outside-adapter.mjs`,
  `scripts/typecheck.mjs`** — alle drei in `npm run lint` verdrahtet.
- **`tests/helpers/runtime-sources.js`** (`readRuntimeSources()`).
- **`openclaw plur1bus selftest`** (`--json`, `--download-models`, `--remote`,
  `--keep`): prüft native Addons, Modell und einen Wegwerf-Store ohne Gateway
  (`docs/selftest.md`). Die Add-on-Installer rufen es als Verify-Schritt auf.
- **Store-Snapshots in Node** (`lib/snapshot/store-snapshot.js`,
  `scripts/snapshot-store.mjs`): Verzeichnis-Snapshots mit SHA-256-Manifest,
  konsistent gegen laufende Kompaktierung, die neuesten fünf bleiben erhalten;
  optionales `snapshotsDir` für alle Funktionen.
- **`docs/engine-api.md`** und die Spalte *Harness behaviour* in
  `docs/compatibility-openclaw.md`.
- Optionaler, testinterner Kontext-Schlüssel `recallTimingSink` (additiv, in
  Produktion ein No-op) — inzwischen wieder entfernt, siehe M1b-1 unten
  (`RecallResult.timing`/`recall.completed`).

### Geändert

- **Selftest / native `sharp`:** Wenn `sharp` nicht lädt (etwa
  `ERR_DLOPEN_FAILED`, fehlendes libvips), bleibt der Text-Pfad (Embed,
  Capture, Recall) grün. Vision wird als `degraded` mit Reason
  `native_addon_unavailable:sharp` gemeldet; ein redigiertes Warning, kein
  unhandledRejection. `@huggingface/transformers` wird hinter dem Probe
  geladen. Der Platzhalter gilt nur für `sharp`-Imports aus
  `node_modules/@huggingface/transformers/`; alle anderen behalten das echte
  Modul. LanceDB und `onnxruntime-node` bleiben Pflicht.
- **Windows-ACL-Lesen:** `readDirectoryAcl` startet auch PowerShell 5.1 über
  `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`. Der
  Vergleichstest prüft einen reinen Vererbungseintrag (`IO`).
- **Windows-ACL-Lesen:** `readDirectoryAcl` liest Owner und ACEs zuerst über
  `cscript` (WMI) und `whoami` (~0,4 s kalt auf windows-11-arm). PowerShell 5.1
  bleibt Fallback. Die 30-s-Grenze gilt unverändert für den ganzen Lesevorgang.
  `windows-11-arm` in der CI ist damit ein Pflichtjob.
- Installer, Bootstraps und Install-Feed liegen jetzt in [PLUR1BUS-Host-Addons](https://github.com/Cyb3rb1ade/PLUR1BUS-Host-Addons).
- Hinweis: Das nächste Plugin-Release braucht eine freie Version (v7.18.5–v7.18.7 sind auf feat/health-watch vergeben). Es ist das erste, das selftest, Store-Snapshot und snapshotsDir enthält, und damit die Plugin-Version für das erste Host-Addons-Release.
- `index.js` ist auf die Konstruktion und die Registrierungsaufrufe reduziert;
  Recall, Capture, Kommandos und Tools liegen unter `engine/`, jede
  `api.on`/`api.register*`-Stelle unter `adapter/openclaw/`. **Kein
  Verhaltensunterschied** — die volle Suite und der Golden-Prefix-Korpus sind
  die Gates.
- `index.js` liest den Logger jetzt über `HostServices` (`host.logger`) statt
  direkt über `api.logger`; die fünf host-gekoppelten Funktionen vor
  `register()` (`inspectCronNativeCapabilities`,
  `reconcileUnsafeDirectCronsWithService`, `runDeferredFeatureCronBootstrap`,
  `makeReactionsCapabilityChecker`, `resolveNeoHooksConfig`) bleiben davon
  ausgenommen, da sie ihren eigenen `api`-Parameter tragen statt `host` aus
  einem Closure zu lesen.
- **Release-Linie 7.17.0–7.18.4 übernommen** (Persona/Light für
  Discord-Sprachräume, Health-Überwachung im Dashboard, Feature-Cron-Probe,
  Skill-Miner-Clustering, `runtime.detachPostTurnWork`, Critical-Teilstücke;
  Einträge unten). In der neuen Struktur: `/modus`, die `plurv`-Knöpfe, der
  Light-Zweig vor Recall/Wartung und `before_model_resolve` in
  `adapter/openclaw/register-voice-mode.js`; der Gateway-Log-Watch im
  Dashboard-Block von `adapter/openclaw/register-commands.js`; der
  LLM-Fehlerzähler und der Post-Turn-Detacher werden in
  `engine/create-engine.js` gebaut (`EngineInternals.llmFailureRecorder`,
  `detachPostTurnWork` im Capture-Kontext); `healthWatch` und
  `runtime.detachPostTurnWork` stehen im Engine-Config-Schema.

### Behoben

- **Windows (engine-windows):** Die Link-Prüfung `isUnsafeLink()` verglich
  unter Windows den `realpathSync.native` eines Pfads mit seiner Schreibweise.
  Ein Vorfahr in 8.3-Kurzschreibweise (etwa `C:\Users\RUNNER~1\…\Temp`) oder
  in anderer Groß-/Kleinschreibung ließ damit jede Datei darunter als Reparse
  Point gelten — u. a. wurde die frisch angelegte `owner-pipe.nonce` als
  „not a regular file“ abgewiesen und der Embedding-Owner startete nicht.
  Geprüft wird jetzt nur das letzte Segment (Realpath des Eintrags gegen
  Realpath des Elternverzeichnisses plus Name, ohne Groß-/Kleinschreibung);
  Junctions und Symlinks am Eintrag selbst bleiben abgewiesen. POSIX und macOS
  unverändert.
- **Windows (engine-windows):** Der Embedding-Owner ohne explizite Adresse
  lauschte unter Windows auf der Datei `control/embedding-ipc/owner.sock`, was
  libuv dort nicht kann (`listen EACCES`) — der lokale Embedding-Owner startete
  unter nativem Windows nie. Er lauscht jetzt auf der Named Pipe
  `\\.\pipe\plur1bus-embedding-owner-v2-<40 hex>`: SHA-256 über den
  kanonischen Pfad des embedding-ipc-Verzeichnisses (`realpathSync.native`,
  kleingeschrieben) und eine 256-Bit-Nonce, die einmal in
  `owner-pipe.nonce` im ACL-geschützten embedding-ipc-Verzeichnis angelegt wird
  (Datei ebenfalls nur für den Benutzer). Andere lokale Benutzer können den
  Namen daher weder vorhersagen noch vorab belegen (EW-R1); die Pipe selbst hat
  weiter Nodes Standard-Sicherheitsdeskriptor, das Token authentifiziert jede
  Anfrage. Fehlt die Nonce oder ist sie unlesbar, startet der Owner nicht und
  Clients scheitern mit `scoped_embedding_pipe_nonce_unavailable`
  (fail-closed). POSIX unverändert (`owner.sock`).
- **Windows (engine-windows):** Pfad-Containment im Obsidian-Bridge
  (`resolveUnder`, Open-Threads) prüfte mit `/` und wies jeden Vault-Pfad ab;
  die Vault-Wurzelprüfung zählte Segmente mit `/`; `splitAgentDbPath` trennte
  nur an `/` (Tombstone-Guard las die falsche Registry); der Critical-Push-
  Zustandsordner wurde nie angelegt; das Verzeichnis-`fsync` scheiterte mit
  EPERM (SKILL.md-Aktivierung, epistemischer Cutoff); Module wurden per
  Dateipfad statt `file:`-URL importiert; die Neo-Generationen-Migration
  entfernte `\workspaces` nicht. Alle unter POSIX unverändert.
- Die `.obsidian`-Schreibsperre vergleicht das erste Segment jetzt ohne
  Groß-/Kleinschreibung und ohne abschließende Punkte/Leerzeichen, auf allen
  Plattformen (`.OBSIDIAN`, `.obsidian.`, `.obsidian ` umgingen sie auf NTFS
  und case-insensitiven APFS-Volumes).
- **Verhaltensänderung, alle Plattformen:** Vault-relative Pfade im
  Obsidian-Bridge (beide `assertSafeRelativePath`, `resolveUnder`) weisen jetzt
  jedes Segment ab, das nur aus Punkten und/oder Leerzeichen besteht — auch `.`
  (`a/./b`, ein `reviewRoot` von `./plur1bus` ergeben nun „Path traversal
  rejected“), `...`, `.. `, ` .`. Unter Windows zusätzlich: Segmente mit
  abschließendem Punkt oder Leerzeichen (Windows entfernt sie), mit `:`
  (NTFS-Streams wie `.obsidian::$INDEX_ALLOCATION`, laufwerksrelatives `C:x`)
  und in 8.3-Kurznamen-Form (`~` plus Ziffer, z. B. `OBSIDI~1`) — alle
  verweisen sonst auf einen anderen Namen.
- Der Persona-Direktiven-Cache ist an einen Hash des Dateiinhalts gebunden
  statt an `mtimeMs`; eine (gleich große) Neufassung im selben Zeitstempel-Tick
  lieferte die alte Direktive.
- `install-plugin.ps1`: Unter Windows PowerShell 5.1 kam vor dem an WSL
  geleiteten `bootstrap.sh` ein BOM an; ein fehlgeschlagenes Zurücksetzen der
  Konsolen-Kodierung wird jetzt gewarnt. Neuer CI-Job `bootstrap-stdin-bytes`.
- **Bekannte Einschränkung (`engine-windows:elevated-owner`, EW-R4):** Auf
  einem erhöht (als Administrator) laufenden Windows-Gateway gehören neue
  Verzeichnisse `BUILTIN\Administrators`; die Verified-Path-Prüfung des
  Shared-Memory-Pools verlangt den Benutzer als Besitzer und weist geteilte
  Schreibvorgänge daher ab („memory write failed“, danach `unsupported`).
  Die Prüfungen werden bewusst nicht gelockert; Abhilfe: Gateway nicht erhöht
  starten oder Basis und `.plur1bus-shared` dem Benutzer übereignen (siehe
  `docs/engine-api.md`, Abschnitt „Shared memory on macOS and Windows“).
- `process.env.HOME` wird nicht mehr als Home-Verzeichnis benutzt
  (`lib/providers/openclaw-memory-embedding-adapters.js`); unter Windows ist
  die Variable nicht gesetzt, der Modell-Cache landete im Arbeitsverzeichnis.
- Alle `chmod`-Stellen laufen über `securePath`, das unter Windows eine
  benutzergebundene ACL setzt statt nur das Read-only-Bit; wenn das ACL-Tool
  fehlt, wird das jetzt abgefangen statt die Operation scheitern zu lassen
  (ein anderer Fehler des ACL-Tools wird weiterhin nicht abgefangen).
- `applyGlobalInjectBudget` (`lib/inject-budget.js`) kürzte den droppable
  `memories`-Block an einer beliebigen Zeichenposition, was ein halb offenes
  `<memory-record>`-Element (fehlerhaftes XML) erzeugen und den inneren
  Trunkierungs-Marker verschlucken konnte. Der Block wird jetzt am Ende des
  letzten vollständigen `<memory-record>`-Elements gekürzt und bekommt
  denselben `<!-- memory context truncated -->`-Marker wie `truncateMemoryContext`;
  jedes an dieser Stelle noch offene Element wird korrekt geschlossen —
  seit Fix-Runde 2 über ein echtes Scannen des Tag-Stroms (`openTagsAt`/
  `closeOpenElements`, `lib/inject-budget.js`) statt einer festen Liste
  bekannter Wrapper-Namen, sodass auch ein bislang nicht aufgeführter
  Wrapper wie `<memory-reactivation>` (dem am Ende angehängten
  Reaktivierungs-Block, `lib/conversation-reactivation-recall.js`) korrekt
  geschlossen wird; passt kein einziger Record mehr in das verbleibende
  Budget, wird der ganze Block verworfen statt mittendrin abgeschnitten. Ein
  droppable Block ganz ohne `<memory-record>`-Elemente (z. B. ein reiner
  Start-Hinweis) wird ebenfalls vollständig verworfen statt an beliebiger
  Zeichenposition abgeschnitten (Fix-Runde 1). `truncateMemoryContext`'s
  eigener Fallback für den Fall, dass kein einziger Record mehr ins Budget
  passt, schneidet seit Fix-Runde 2 ebenfalls vor dem ersten `<memory-record>`
  statt mittendrin und schließt offene Wrapper über denselben Helper
  (Fix-Runde 2).
- `recall.globalInjectMaxChars` (Default 17 000) konnte nie greifen, weil der
  `<relevant-memories>`-Block bereits vorher von `truncateMemoryContext` auf
  12 000 Zeichen gedeckelt wurde und nichts diesen inneren Wert überschrieb.
  Der innere Cap ist jetzt über `recall.memoriesMaxChars` (Default weiterhin
  `12000`, additiv, verhaltensneutral) konfigurierbar; siehe
  `docs/configuration.md` für das Zusammenspiel beider Werte.
- Das Golden-Prefix-Szenario `recall-over-budget` war falsch benannt: sein
  Kommentar versprach den 17 000-Zeichen-Cap, tatsächlich pinnt es einen
  gewöhnlichen Prefix mit zwei Records (~1 100 Zeichen) — der 12 KB `FILLER`
  jedes Records erreicht den Prompt nie, weil nur die auf 400 Zeichen
  gedeckelte Summary angezeigt wird. Umbenannt zu
  `recall-large-text-records` (`git mv`, Oracle-Bytes unverändert), Kommentar
  korrigiert; alle Referenzen aktualisiert.
- `truncateMemoryContext` (`lib/relevant-memory-context.js`, der innere Cap
  hinter `recall.memoriesMaxChars`) schnitt ebenfalls an einer beliebigen
  Zeichenposition (`output.slice(0, limit) + marker`), mit demselben Risiko
  eines halb offenen `<memory-record>`-Elements oder eines nie geschlossenen
  `<relevant-memories>`-Wrappers — und das am produktiven Pfad, der bei den
  Standardeinstellungen tatsächlich greift. Nutzt jetzt denselben
  Record-Grenzen-Helfer wie `applyGlobalInjectBudget`
  (`trimAtRecordBoundary`, `lib/inject-budget.js`) und fällt nur noch auf den
  reinen Zeichenschnitt zurück, wenn kein einziger Record mehr passt
  (Fix-Runde 1, betrifft nur das Golden-Prefix-Szenario `recall-truncated`).

### M1b-1 — die Engine-API (`createEngine`)

Contract-Version **1.4.1** (von 1.0.0 über 1.1.0/1.2.0/1.3.0, siehe oben, auf
1.4.0 gehoben — der komplette `Engine`-Umfang von `createEngine` —, dann 1.4.1:
`JobTrigger` kennt `"unknown"` für die Crash-Zeile eines unlesbaren
Start-Markers). Details in `docs/engine-api.md`.

#### Hinzugefügt

- **`engine/create-engine.js`** — `createEngine(host, config, testOptions?)`
  baut den vollen 1.4.1-`Engine`-Umfang aus einem reinen `HostServices`-Objekt
  ohne OpenClaw-`api` im Aufrufgraphen (`createEngine(createStubHost(),
  config)` ist genau das, was `tests/engine-contract.test.js` prüft).
  `index.js` ist auf 55 Zeilen geschrumpft (Konstruktion, ein
  `plugin.register()`-Aufruf, `/wiki`, `export default`).
- **`Principal`/`AgentContext` als explizite Eingaben** (`engine/identity/
  principal.js`) statt implizit aus dem OpenClaw-Hook gelesen; ein
  Kanal-Register (`Engine.channels`) für die offene `ChannelRef`-Vokabular.
- **JobRegistry mit 18 engine-eigenen Jobs** (`engine/jobs/job-registry.js`,
  `job-specs.js`, `internal-job-bodies.js`) — `Engine.jobs.run()`/`.history()`/
  `.list()` ersetzen die bisherigen Cron-/internen Command-Aufrufer.
- **Anhängendes Run-Ledger** (`engine/jobs/job-ledger.js`) unter
  `<baseDbPath>/_jobs/<agentId>/ledger.jsonl` (bewusste Abweichung von der
  ursprünglichen Spezifikation, die `stateDir` nannte — der Ledger-Wurzelpfad
  bleibt im selben Verzeichnisbaum, den Tests bereits pro Agent über
  `baseDbPath` isolieren) plus Started-Markern zur Absturzerkennung.
- **`checkpoint(agentId, reason)`** (`engine/checkpoint/checkpoint-store.js`,
  `CheckpointReason` inkl. `"session-end"`).
- **`RecallResult.timing`** (`{ phases, totalMs, namespacePhases }`) auf jedem
  geplanten Recall, plus das Host-Event `recall.completed` (`{ agentId,
  timing, degraded }`), genau einmal pro Recall-Versuch, unabhängig davon, ob
  `Engine.recall` oder der adapter-eigene `before_prompt_build`-Hook ihn
  ausgelöst hat — beide rufen denselben Assembler. Ersetzt den testinternen
  `recallTimingSink`/`api.__recallTimingSinkForTests`-Seam vollständig; die
  feinkörnigen Pro-Namensraum-Phasen werden separat gesammelt
  (`onNamespacePhases`) und nicht mehr in den äußeren Timer gefaltet, den die
  Timeout-Log-Zeile des Schedulers liest.
- **L3-Events und `Deferral`s** (additiv): `recall.block-clipped`,
  `recall.block-dropped`, `recall.degraded`, `job.run`.
- **`lib/host-paths.js`/`lib/host-sdk-loader.js` als injizierte Host-Pfade**
  (`HostServices.configPath()`, `.routing?`, `.pathOverrides?`, Contract
  1.3.0) statt direkter `OPENCLAW_HOME`/`OPENCLAW_CONFIG_PATH`-Lesungen im
  Engine-Graphen.
- **`scripts/lint-engine-imports.mjs`, Regeln 6–7**: die
  Forbidden-Import-Regel gilt jetzt transitiv über den gesamten von
  `engine/**` erreichbaren `lib/**`-Graphen, und kein
  `process.env.OPENCLAW_*`-Lesen bzw. kein `"openclaw/…"`-Ladepfad ist auf
  diesem Graphen erlaubt.
- **`bench/results/2026-09-24-recall-budget-probe.md`** — Re-Lauf des B6-
  Probes gegen `RecallResult.timing`/`recall.completed` statt
  `recallTimingSink`, mit Vergleichstabelle gegen den 2026-09-22-Report.

#### Geändert (Verhaltensänderungen, siehe M1b-1-Vertrag §7)

- **Job-Semantik (PR-08):** ein `incomplete`-Job-Lauf wird bis zu zweimal neu
  versucht (`MAX_ATTEMPTS = 3` insgesamt), bevor er als `abandoned` markiert
  wird (mit Diary-Zeile, sofern Diary aktiv); `already_processed` gilt, sobald
  irgendeine Ledger-Zeile den Schlüssel als erledigt führt (`keys`, gesetzt
  über `markCompletedKey`) — unabhängig vom Ausgang dieser Zeile, also auch
  nach einem `failed`-Lauf, der den Schlüssel schon markiert hatte —, und ein
  nach den Wiederholungen aufgegebener Schlüssel zählt ebenfalls als
  erledigt (Skip mit Grund `abandoned`); eine `incomplete`-Zeile allein macht
  einen Schlüssel nie erledigt. `rem`/`deep`-Phasen teilen sich einen
  Circuit-Breaker von 3 LLM-Sitzungen pro Agent und UTC-Kalendertag
  (Wiederholungsversuche zählen mit, laufende Sitzungen ebenfalls — eine
  Reservierung im Speicher vor dem Job-Körper); ein Singleton- oder
  `rem`/`deep`-Job, der für denselben Agenten schon läuft, wird nicht doppelt
  gestartet (`skipped`/`already_running`); jeder Job-Lauf erzeugt eine
  Ledger-Zeile, auch ein Skip.
- **Recall-Abbruch (spec §3.2):** ein abgebrochener oder per Timeout
  beendeter Recall liefert jetzt die Blöcke zurück, die zum Abbruchzeitpunkt
  bereits fertig waren, zusammen mit `degraded.reason: "aborted"`/`"timeout"`,
  statt gar nichts — auch dann, wenn der Scheduler die Antwort aus seinem
  Recall-Cache liefert. Der Cache ist auf dem `Engine.recall`-Pfad nach dem
  ganzen Principal geschlüsselt (nie über Principals hinweg) und gibt immer
  Kopien heraus; ein abgebrochener Recall markiert keine fälligen Reminder
  als präsentiert und schreibt keinen späten Wert mehr in den Cache. Die
  sieben Golden-Szenarien laufen nie in einen Timeout, das Oracle bleibt also
  unverändert.
- **Recall-Fehler sind sichtbar:** Druck-Abwurf, volle Queue, Scheduler-Fehler
  und ein Fehler im Store-Abschnitt kommen als `degraded` (`"pressure"`,
  `"queue-full"`, `"error"`) statt als `degraded: null` zurück; der
  OpenClaw-Join und das Golden-Oracle sind davon unberührt.
- **Rerank-Budget:** der Reranker bekommt ein einziges Signal — das
  Aufrufer-Signal plus den einen `rerankerTimeoutMs`-Timer — und wird gegen
  genau dieses Signal gerannt (`raceAbort(reranker.rerank(...), rerankAbort,
  …)`): ein Timeout-Owner statt eines zweiten, unabhängigen Timers. Embedder
  und LanceDB-Abfrage haben keinen eigenen Timer; sie sind über dasselbe
  Aufrufer-Signal per `raceAbort` begrenzt.
- **`Engine`-Oberfläche (Final Review):** `Engine.capture` fragt den
  Host-Routing-Klassifikator nicht erneut, wenn der Host den Turn mit
  `incognito: false` selbst klassifiziert hat (ein Host ohne Routing
  speicherte sonst nichts), und meldet in `stored` die tatsächlich
  gespeicherte Anzahl; Light-Dream und Dream-Echo nutzen den Principal des
  Aufrufers statt eines benutzerlosen Hook-Kontexts; `Engine.jobs.run` reicht
  nur `trigger`, `signal` und `dryRun` weiter (`dryRun` → `skipped`/
  `dry_run_unsupported`, das Signal wird nur vor dem Start beachtet);
  `Engine.close()` lehnt nie ab, danach antworten `recall`/`capture` mit
  `"engine-closed"` und `jobs.run` lehnt mit `Error("engine closed")` ab.
- `run-state.json`'s historische REM-Abschlüsse werden einmalig in das
  Ledger migriert (`engine/jobs/run-state-migration.js`); danach wird die
  alte Datei nicht mehr gelesen.

### E1 — Contract 1.5.0 (typisierte MemoryOps)

Contract-Version **1.5.0**. Details in `docs/engine-api.md`, Abschnitt
„Typed MemoryOps“.

#### Hinzugefügt

- **`Engine.memory`** mit sechs Mitgliedern (`engine/memory-ops/`): `list`
  (genau eines von `topic` oder `since`/`until`, `limit` Standard 20, höchstens
  100), `show`, `forget`, `correct`, `share` (Ziel `"workspace"` oder
  `"user"`, `{ allowSensitive }` nach einer Bestätigung) und `state`. Jedes
  Mitglied nimmt `Principal` und `AgentContext` explizit und löst sie wie
  `recall`/`capture` auf; `forget`, `correct` und `share` verlangen
  `origin: "user"` und `background: false`, `share` zusätzlich einen
  `"proved"`-Principal mit der Ziel-Identität.
- **Fehler-Codes:** jedes Mitglied lehnt mit einem `MemoryOpError` ab
  (`code` stabil, `message` englisch und log-sicher, nie Kartentext):
  `not-found` (auch „existiert, aber nicht sichtbar“, „nicht mehr live“ und
  „vergessen“ — bewusst nicht unterscheidbar), `denied`, `invalid-input`,
  `approval-required`, `conflict`, `storage`.
- **`HostCapabilities.memoryArchiveDir()`** (optional, pro Aufruf gelesen): ein
  Host kann das Archivverzeichnis der MemoryOps selbst nennen.

#### Geändert

- **`runCommand` ist deprecated** (entfällt mit Contract 2.0); ein Host liest
  und ändert Erinnerungen über `Engine.memory`.
- **Archive liegen unter `<stateDir>/memory/_archive`**, sofern der Host
  nichts anderes nennt. Für OpenClaw ändert sich nichts: der Adapter reicht
  über `memoryArchiveDir` das bisherige Verzeichnis durch
  (`~/.openclaw/memory/_archive` bzw. `$OPENCLAW_HOME/.openclaw/memory/_archive`).
- **`correct` liefert die ID der neuen, lebenden Version** (E1-R8), nicht die
  übergebene, jetzt abgelöste ID.
- **`correct` schreibt über `safeUpdate`** (`lib/safe-update.js`) statt über
  `db-adapter.updateCard`: frische Zusammenfassung aus dem neuen Text,
  Evidenzzeile mit dem gespeicherten Vorher-Text, Neo-Reconsolidation-Event,
  Retrieval-Verstärkung — genau der Pfad, den `/correct` schon immer nahm.
  `updateSource` ist dabei `"user_correction"` statt `"telegram:/correct"`
  (beide gelten in `lib/memory-text-contradiction.js` als autoritativ).
- **`computeCutoff` akzeptiert neben den benannten Bereichen `{ from, to }`**
  (Epoch-ms); `list` mit `since`/`until` vor mehr als 30 Tagen wird dadurch
  nicht mehr stillschweigend abgeschnitten.
- **`MemoryState.tombstones` ist `number | null`**: `null` heißt „Registry
  unlesbar“, nie „keine Tombstones“.
- **`/memory` mit Zeitangabe** (heute, gestern, ein Monat …) listet jetzt die
  neuesten Erinnerungen zuerst; vorher war die Reihenfolge bei vielen
  Treffern zufällig.
- **`/share` auf eine geteilte Kopie** antwortet weiter mit „nicht gefunden“;
  `Engine.memory` selbst meldet dafür `denied` (geteilte Kopien lassen sich
  über diesen Aufruf noch nicht ändern, Folgearbeit in E2).
- **OpenClaw-Adapter:** `/forget`, `/correct` und `/share` führen ihre
  eigentliche Änderung über `Engine.memory` aus; Parsing, Normalisierung,
  Kandidatenauswahl, Bestätigungs-Nonce, Sprache, Darstellung und `checkAuth`
  bleiben im Adapter. Ein über den `/plur1bus`-Router (auch
  `Engine.runCommand`) erreichter Befehl behält den `AgentContext` des
  Aufrufers; ein Subagent kann damit nichts vergessen oder korrigieren.
  `/memory` bleibt bewusst bei `queryMemoryAcrossAccessPools` (`--explain`
  und die Filtersyntax bildet `MemoryListQuery` nicht ab).
- **Bewusste Antwortänderungen von `/forget`, `/correct` und `/share`:**
  (1) beim Bestätigen antworten „nicht gefunden“ und „per ACL verweigert“
  beide mit `*_not_found` (nicht mehr unterscheidbar); (2) die Variable in
  `*_failed` ist jetzt eine allgemeine englische Meldung statt des
  lokalisierten Einzelfehlers; (3) abgelöste, archivierte, abgelaufene und
  invalidierte Ziele werden mit „nicht gefunden“ abgelehnt. Eine Ablehnung
  `denied`, die erst nach bestandenem `checkAuth` aus der Engine kommt
  (z. B. widersprüchliche Workspace-Identität nach einem Config-Reload),
  antwortet mit `*_failed` statt mit dem Whitelist-Hinweis und wird mit
  Grund geloggt.
- **Audit-Einträge von `/forget` und `/correct` (OpenClaw-Parität):** der
  Akteur ist jetzt `userPrincipal` oder, ohne ihn, `principal:<agentId>`
  (bisher bei `/forget` `userPrincipal`, `userId` oder `"telegram:/forget"`;
  bei `/correct` leer). Der Grund lautet `"MemoryOps.forget"` bzw.
  `"MemoryOps.correct"` (bisher `"user /forget command"` bzw. keiner).
- **Neo-Partition von `/correct` (OpenClaw-Parität):** der Neo-Store für das
  Reconsolidation-Event und die Kanten-Umschreibung wird jetzt aus
  `{ agentId, workspaceDir }` abgeleitet statt aus dem vollen
  Befehlskontext; die Session→Workspace-Zuordnung von
  `workspaceKeyFromContext` wird dabei nicht mehr gelesen. Ist eine Session
  an einen anderen als den Standard-Neo-Workspace gebunden, können Event und
  Kanten-Umschreibung in einer anderen Partition landen als bisher. Die
  Session-Fakten wieder durchzureichen ist ein E2-Folgepunkt.
- **`show` liest alle erreichbaren Pools:** wie `list` den privaten Pool des
  Agenten, den Workspace- und den User-Pool (gleiche ACL, gleicher
  Liveness-Test); jede ID, die `list` ausgibt, findet `show` auch.
- **`forget`, `correct` und `share` ändern nur eigene agent-private Karten.**
  Für eine Karte, die nur in einem geteilten Pool (Workspace oder User)
  liegt und die der Aufrufer sehen kann, antworten sie jetzt mit `denied`
  („shared copies cannot be changed through this call yet“) statt mit
  `not-found`; eine Karte, die der Aufrufer gar nicht sehen kann, bleibt
  `not-found`. Geteilte Kopien zu ändern ist ein E2-Folgepunkt (OpenClaws
  `/forget` hat heute dieselbe Grenze).
- **`list` im Zeitmodus liefert die neuesten Karten:** jeder Pool liefert
  seine neuesten `limit + 1` Zeilen, die Zusammenführung sortiert global
  nach `createdAt` absteigend, und `truncated` ist genau dann `true`, wenn
  mehr Karten passen. Bisher nahm jede Quelle bei mehr als 100 Treffern die
  ältesten 100 in Speicherreihenfolge, und `truncated` blieb `false`. `list`
  lehnt außerdem ein leeres oder nur aus Leerzeichen bestehendes `topic`,
  `until` zusammen mit `topic` und `until` vor `since` mit `invalid-input` ab.
- **`Engine.memory` nach `close()`:** jedes Mitglied lehnt mit
  `MemoryOpError` `storage` („engine is closed“) ab, bevor es einen Store
  berührt; ein später Aufruf öffnet LanceDB nicht wieder und schreibt weder
  Archiv noch Tombstone.

#### Behoben

- **`db-adapter` merkte sich eine fehlende Tabelle für immer:** fehlte das
  Agenten-Verzeichnis oder die Tabelle noch (oder schlug das Öffnen fehl),
  cachte `resolveRawTable` `null` ohne es je zu verwerfen. Ein einziges
  `show`/`forget` vor dem ersten Capture eines Agenten ließ `getCard` danach
  bis zum Neustart für alle seine Karten `not-found` antworten. Ein
  Fehlschlag gilt jetzt nur noch für den laufenden Aufruf.

- **`db-adapter` sah Schreibvorgänge anderer LanceDB-Handles nicht:** die
  gecachte Tabelle behielt die Version beim Öffnen, sodass eine über den
  Agenten-Pool geschriebene Zeile (die neue Version eines `/correct`, ein
  Statuswechsel) für `getCard`/`resolveCandidates` bis zum Neustart
  unsichtbar blieb. `lancedb.connect` läuft jetzt wie in `MemoryDB` mit
  `readConsistencyInterval: 0`.
- **Capture auf frischen Installationen:** eine von `MemoryDB` angelegte
  Tabelle hatte keine Spalte `chunkGroupId` (weder in der Schema-Zeile noch
  in `MemoryDB`s eigener Migrationsliste). Ergänzte `db-adapter` sie danach
  über ein zweites Handle, lehnte LanceDB jeden weiteren Append dieser
  `MemoryDB`-Instanz ab („missing=[chunkGroupId]“, der Spalten-Cache filterte
  das Feld heraus) — Capture und Korrekturen standen bis zum Neustart.
  `chunkGroupId` gehört jetzt zur Schema-Zeile und zur Migrationsliste.

### E2 — Contract 1.6.0 (Admin-Ops ohne Host-Runtime, geteilte Kopien, Vorschläge)

Contract-Version **1.6.0**. Details in `docs/engine-api.md`, Abschnitte
„Shared copies and change proposals“ und „AdminOps in 1.6.0“.

#### Hinzugefügt

- **`AdminOps.share`/`.forget`** sind jetzt deprecated Aliase von
  `Engine.memory.share`/`.forget` (entfallen mit Contract 2.0) — derselbe
  Codepfad, keine zweite Implementierung.
- **`AdminOps.obsidian`** (`engine/admin/obsidian.js`), host-neutral mit
  expliziten Pfaden, ohne Host-Runtime: `detect(p, a, opts?)` fasst
  konfigurierte, Workspace- und bis zu 20 aufrufer-eigene Kandidatenpfade
  zusammen (`~`, `~/…`, relative und absolute Pfade werden gegen das
  Home-Verzeichnis des Aufrufers aufgelöst) und meldet je Kandidat `isVault`
  und `confirmed` (aufrufer-eigene Kandidaten nur für einen „proved“-
  Principal, sonst `denied`; Konfigurations- und Workspace-Quellen stehen
  jedem Aufrufer offen); `prepare(vaultPath, p, a)` prüft zuerst — vor jedem
  Dateisystemzugriff —, ob ein „proved“-Principal mit Nutzer vorliegt, und
  stellt eine 10 Minuten gültige Nonce aus (über
  dieselbe `lib/security.js`-Bestätigung wie jeder andere Confirmation-Flow —
  kein dritter Mechanismus); `confirm(nonce, p, a)` verbraucht die Nonce beim
  ersten Erfolg und schreibt die Quittung erst danach unter
  `<baseDbPath>/.plur1bus-authority/obsidian-vaults/`. Rohe
  Dateisystemfehler verlassen `detect`/`prepare`/`confirm` nie: ein
  inzwischen verschwundenes Vault-Verzeichnis antwortet `not-found` („vault
  not found“, ohne Pfad), jeder andere Fehler `storage` mit fester Meldung;
  der Rohfehler geht nur an `logger.warn`.
- **`AdminOps.migrate(from, to)`** (`engine/store/schema-version.js`)
  schreibt einen kleinen Schema-Marker (`<baseDbPath>/_schema.json`), nicht
  die LanceDB-Tabellenform selbst; ein Store ohne Marker gilt als
  `LEGACY_STORE_SCHEMA_VERSION` ("0"). Der einzige registrierte Schritt,
  `"0->1"`, ist ein No-op (die Spalten von Contract 1.5.0 wendet
  `memory-db.js`s eigene LanceDB-Migration schon beim ersten Öffnen an) und
  markiert nur, dass der Betreiber die Store-Form bestätigt hat. Scheitert
  ein Migrationsschritt oder das Schreiben des Markers, antwortet `migrate`
  `storage` („store migration failed“); der Rohfehler geht nur ins Log.
  **`EngineStatus.storeSchema`** (`{ current, expected }`) macht diesen
  Zustand sichtbar.
- **Geteilte Kopien: Regeln für die teilende Instanz** (`engine/memory-ops/
  shared.js`, Spec-Entscheidung D31): `forget` auf eine geteilte Kopie durch
  den teilenden Agenten **entzieht** sie (archive-first, dann derselbe
  Soft-Delete wie `tombstoneCard`; `tombstoneId` ist immer `null`, denn die
  Zeile landet bewusst nicht in `lib/tombstone.js`s Registry — das Original
  bleibt lebendig und erfassbar). `correct` auf dieselbe Kopie
  **erneuert** sie: erst das private Original korrigieren (derselbe
  Archive-first-Pfad wie E1s `correct`), dann die korrigierte Fassung erneut
  in denselben Scope teilen, zuletzt die alte Kopie entziehen — in dieser
  Reihenfolge, damit ein Fehlschlag nie beide Kopien verliert. Ein
  Fehlschlag nach Schritt 1 lehnt mit `storage` und `detail: { sourceId,
  sharedId }` ab (plus `staleSharedId`, wenn der letzte Schritt scheitert).
- **`MemoryOpError.detail`** (nicht-geheime IDs, z. B. für eine
  halb-fertige Kopie-Erneuerung).
- **Änderungsvorschläge für jeden anderen Leser** (`engine/memory-ops/
  proposal-store.js`, `proposals.js`, Spec-Entscheidung D31):
  `MemoryOps.propose(sharedId, newText, p, a, opts?)` legt einen Vorschlag
  gegen eine geteilte Kopie an, die der Aufrufer lesen, aber nicht ändern
  darf; lehnt `invalid-input` ab, wenn `sharedId` eine eigene lebende
  private Karte des Aufrufers ist oder der Aufrufer selbst der Teilende ist,
  `not-found` für eine nicht lesbare geteilte ID, `denied` für eine
  Legacy-Kopie ohne `sourceAgentId`/`sourceMemoryId` („this shared copy has
  no recorded sharer“, vor jedem Schreibzugriff), `conflict` bei einem schon
  offenen oder gleichzeitig eingereichten eigenen Vorschlag gegen dieselbe
  Kopie. Jeder Vorschlag gehört zum geteilten Pool seiner Kopie
  (Workspace- bzw. User-Pool, intern als Pool-Schlüssel festgehalten, nie
  zurückgegeben): `proposals.list` zeigt nur Vorschläge aus Pools, die der
  Principal des Aufrufers erreicht, und `accept`/`reject` antworten für
  jeden anderen `not-found` — vor jeder `stale`-Markierung. Derselbe Agent
  unter einem anderen Nutzer sieht also die User-Pool-Vorschläge des ersten
  nicht (Anti-Orakel). Vorschläge liegen
  dateibasiert unter `<dirname(baseDbPath)>/_proposals/<sharerAgentId>/
  <id>.json` (atomar geschrieben, ein defektes Nachbarfile zählt in
  `unreadable` statt die Liste zu verstecken). `proposals.list(q, p, a)`
  zeigt nur selbst eingereichte oder empfangene Vorschläge, optional nach
  `status` gefiltert. `proposals.accept`/`.reject` sind ausschließlich der
  teilenden Instanz vorbehalten (jede andere ID antwortet `not-found`);
  `accept` markiert eine geteilte Kopie, die verschwunden ist oder deren
  Text sich seit dem Vorschlag geändert hat, als `stale` und lehnt
  `conflict` ab, statt sie zu überschreiben; ein Fehlschlag beim Erneuern
  oder beim Nachschlagen der Kopie (`storage`) lässt den Vorschlag
  `pending`. Scheitert nach erfolgreicher Erneuerung das Festhalten der
  Annahme oder die Audit-Zeile, antwortet `accept` `storage` mit `detail:
  { proposalId, id, sourceId }`. `reject` protokolliert nur die Ablehnung
  und eine optionale Notiz; scheitert danach die Audit-Zeile, antwortet es
  `storage` mit `detail: { proposalId }`.
- **`"memory.proposal"`-Event** (`EngineEventName`): einmal beim Einreichen
  (`status: "pending"`) und einmal bei der Auflösung (`"accepted"` /
  `"rejected"` / `"stale"`), mit `{ proposalId, status, sharerAgentId,
  proposerAgentId, sharedId }`.
- **`MemoryCard.sharedBy`/`.sourceId`** (nur auf Workspace-/User-Kopien): die
  teilende Instanz und die ID ihres privaten Originals.

#### Geändert

- **`Engine.close()` wartet jetzt auf laufende Memory-Operationen** (E2 Task
  3): jedes `memory.*`- und die memory-gestützten `admin.*`-Mitglieder
  (`share`/`forget`/`obsidian.*`/`migrate`) werden während der Ausführung
  verfolgt; `close({ budgetMs })` wartet zuerst auf diese (`Promise.
  allSettled`), bevor Stores geschlossen werden — innerhalb desselben
  Budgets, das schon für langsame Ressourcen galt. Ein Aufruf, der erst nach
  Beginn von `close()` eintrifft, wird sofort mit `storage` („engine is
  closed“) abgelehnt statt am Drain teilzunehmen; kein Store schließt unter
  einer laufenden Operation.

### E3 — Contract 1.7.0 (Embedding-Probe/Serve echt, detect-Toleranz, typisiertes pushCriticalButtons)

Contract-Version **1.7.0**. Details in `docs/engine-api.md`, Abschnitt
„EmbeddingService in 1.7.0: probe and serve“.

#### Hinzugefügt

- **`Engine.embedding.probe()`** prüft den Embedding-Provider einmal echt
  (fixer Text mit Pro-Engine-Nonce, damit kein persistenter Embedding-Cache
  antworten kann; Identität, Bereitschaft, bei Erfolg gemerkt) — Contract
  1.7.0. Parallele Aufrufe teilen sich einen laufenden Provider-Aufruf; der
  Abbruch eines einzelnen Aufrufers (`signal`) beendet nur dessen eigenes
  Warten (`{ ok: false, error: "aborted" }`), nie den geteilten Aufruf oder
  die übrigen Wartenden. Ein Fehlschlag wird nie gemerkt, ein erneuter
  Versuch prüft den Provider also wieder. Wirft nie bei einem
  Provider-Fehler; der Rohfehler geht nur an `logger.warn`. Der Harness nutzt
  `probe()` als Warm-up-Primitive, E4 liest `lastResult()`.
- **`Engine.embedding.serve(address | null)`** startet den
  Scoped-Embedding-IPC-Server als In-Process-Owner ohne
  Loopback-Claim-Listener (ADR-001 C1); Default-Adresse je Plattform (Linux:
  Abstract Socket; macOS/BSD:
  `<baseDbPath>/control/embedding-ipc/owner.sock`; Windows:
  `\\.\pipe\plur1bus-embedding-<32 hex>`); das Token liegt für jede
  Adressart unverändert unter
  `<baseDbPath>/control/embedding-ipc/owner.token` (0600, Verzeichnis 0700)
  und erscheint nie in einem Ergebnis, einer Log-Zeile oder einem Fehler.
  `null` = nur In-Process (stoppt den Server, `{ address: null, tokenPath:
  null, identity: null }`). Bekannte Grenze: zwei Prozesse auf demselben
  `stateRoot`, die **verschiedene** Adressen bedienen, werden nicht
  verhindert — der zweite überschreibt `owner.token` der ersten Instanz;
  dieselbe Adresse und In-Process-Duplikate werden dagegen erkannt (Letzteres
  meldet `conflict` „embedding IPC address is in use“), ebenso ein laufender
  OpenClaw-Owner (mit Claim) desselben `stateRoot` in einem anderen Prozess:
  vor dem Listen prüft der Server ohne Claim per Verbindungsversuch die
  Claim-Adresse und `owner.sock` und verweigert, solange einer antwortet.
  Jeder Server löscht `owner.token` beim Beenden nur noch, solange die Datei
  sein eigenes Token enthält.
- **Sicherheitshinweis zu `serve()`:** Das Token authentifiziert nur Clients
  gegenüber dem Server, nicht den Server gegenüber Clients. Abstract-Socket-
  und Named-Pipe-Namen sind vorhersagbar (SHA-256 des
  embedding-ipc-Verzeichnispfads), und nach einem Absturz bleibt ein altes
  `owner.token` liegen; ein lokaler Nutzer, der den freien Namen zuerst
  belegt, erhält die Client-Tokens und kann gefälschte Vektoren liefern oder
  `serve()` mit `conflict` blockieren. Der bisherige Linux-Datensocket im
  0700-Verzeichnis war hier stärker. Server-Authentifizierung (Challenge oder
  Peer-Credentials) folgt mit PR-11 zusammen mit der Pipe-ACL.
- **`probe({ refresh: true })`** erzwingt jetzt auch bei laufendem Aufruf
  einen neuen Provider-Aufruf (hinten angestellt); Aufrufer sollten ein
  `signal` bzw. Timeout übergeben. Neben `lastResult()` (letzter Erfolg)
  gibt es `lastAttempt()` (letzter abgeschlossener Versuch, Erfolg oder
  Fehlschlag, nie ein Abbruch).
- **`HostCapabilities.pushCriticalButtons`** ist typisiert
  (`CriticalButtonPushArgs`/`CriticalButtonPushResult`); fehlt sie, wirft sie,
  oder liefert sie `null`/`sent: 0`/kein `unsentTexts`-Array, bleibt
  `classify-recent` unverändert bei der Text-Zustellung über den Cron;
  `unsentTexts: []` mit `sent > 0` ergibt NO_REPLY.

#### Geändert

- **`createScopedEmbeddingIpcServer`** nimmt optional `address`/`claim`, der
  Client optional `address`; der OpenClaw-Pfad (ohne diese Optionen) bleibt
  verhaltensgleich — Claim-Listener, `owner.sock` im privaten Verzeichnis,
  alle bestehenden Tests unverändert grün. Beide Clients lehnen
  `address: null` jetzt ab wie der Server.

#### Behoben

- **`admin.obsidian.detect` scheitert nicht mehr als Ganzes**, wenn ein Vault
  während der Prüfung verschwindet — der betroffene Kandidat wird als
  `{ isVault: false, confirmed: false }` gemeldet statt den ganzen Aufruf mit
  `not-found` scheitern zu lassen (R11).

### E4 — Contract 1.8.0 (Status, Modelle, Journal-Rückstand, Shared-Memory-Plattformen)

Contract-Version **1.8.0**. Details in `docs/engine-api.md`, Abschnitt
„Status, models and shared memory in 1.8.0".

#### Hinzugefügt

- **`Engine.status()`** meldet Job-Gesundheit aus dem Ledger (letzter Lauf je
  Job, Breaker, laufende Jobs, unlesbare Zeilen), Modellbereitschaft,
  Journal-Rückstand des Hosts und Shared-Memory-Unterstützung — Contract
  1.8.0. Bleibt lesend und billig (öffnet nie LanceDB, legt nie ein
  Verzeichnis an, lädt kein Modell, ruft keinen Provider) und lehnt nie ab:
  ein Ledger-Lesefehler markiert nur `jobs.ledger: "unavailable"`, ein
  fehlender oder hängender `journalBacklog`-Host-Capability-Aufruf wird nach
  50 ms auf `journal: null` abgeschnitten, statt `status()` zu verzögern.
  `degraded` ist jetzt echt abgeleitet (fehlgeschlagener oder noch nicht
  bestätigter Embedder/Reranker), nicht mehr immer `null`.
- **`Engine.models`** (`status()`, `warm({ signal })`) — `ModelState`
  (`"loading" | "ready" | "failed" | "disabled"`) für Embedder und, falls
  konfiguriert, Reranker. `loading` mit `checkedAt: null` heißt „noch nicht
  geprüft", nicht „lädt gerade" (Ruling C1). **`Engine.models.warm()`**
  wärmt Embedder und Reranker explizit an — ein Host ruft es nach dem Start
  im Hintergrund auf, um `status()` von „noch nicht geprüft" auf
  `ready`/`failed` zu bringen und einen `models-warming`-Degraded-Grund
  aufzulösen. Ein abgebrochenes `warm()` lässt das Modell beim vorherigen
  Zustand, markiert es nie als `failed`.
- **`HostCapabilities.journalBacklog?()`** (optional): ein Host meldet seinen
  eigenen Journal-Rückstand; `status()` liest ihn mit 50-ms-Deckel, ein
  `null`-Ergebnis des Hosts ist eine gültige „nichts ausstehend"-Antwort,
  kein Fehler.
- **Wiedergabe-Schutz für Turns (Q3).** Ein per Journal erneut eingespielter
  Turn wird vor der Capture-Pipeline erkannt (Schlüssel: SHA-256 aus
  `agentId`, `runId`, `sessionKey`, `messages`), 7 Tage bzw. 512 Einträge je
  Agent gemerkt, und beantwortet mit `reason: "duplicate-turn"` ohne
  Store-Zugriff. Ein fehlgeschlagener oder abgebrochener Capture wird
  **nicht** gemerkt, damit seine Wiedergabe erneut versucht wird (bewusster
  Kompromiss: ein teilweise fehlgeschlagener Turn mit einem schon
  gespeicherten Element kann bei Wiedergabe eine zweite Zeile anlegen). Ein
  Host ohne stabile `runId` je Journal-Zeile riskiert einen falschen
  `duplicate-turn` für eine identische Nachricht in derselben Sitzung
  innerhalb der 7 Tage — der Harness-Journal (2a-H3) vergibt eine stabile
  `runId`.
- **`CaptureResult.reason`** gewinnt `"aborted"`, `"capture-failed"` und
  `"capture-incomplete"` (typisierter Pfad) neben `"duplicate-turn"`: ein
  `{ stored: 0, skipped: 0 }` ohne `reason` bleibt der saubere Fall, in dem
  nichts speicherwürdig war — ein Turn, dessen Elemente alle fehlschlugen,
  bekommt jetzt einen dieser drei Gründe statt still als sauber zu gelten.
- **`MemoryOpErrorCode` gewinnt `"unsupported"`.** `Engine.memory.share` und
  `proposals.accept` lehnen damit ab, bevor eine Zeile, ein Archiv oder ein
  `.plur1bus-shared`-Verzeichnis angefasst wird, wenn die Plattform keinen
  Shared-Memory-Modus hat (`detail: { capability: "shared-memory", reason:
  "platform" }`); geteilte Lesezugriffe bleiben unverändert leer/`null`.
  **`EngineStatus.sharedMemory`** meldet dieselbe Tatsache vorab
  (`{ supported, mode, reason? }`); Linux bleibt unverändert beim
  Descriptor-Alias-Modus (`fd-capability`).
- **ADR 0001** (`docs/adr/0001-shared-memory-on-macos-and-windows.md`): warum
  macOS und Windows keinen Descriptor-Alias-Modus haben, und der
  `verified-path`-Modus, der das schließt — vom Owner am 2026-09-27
  angenommen (Status „Accepted").
- **Geteilte Erinnerungen funktionieren auf macOS und Windows im
  Verified-Path-Modus (ADR 0001).** `SharedMemoryPool` wählt dort
  `verified-path` (`lib/verified-path-directory.js`): jeder Pfad wird vom
  Wurzelverzeichnis an per `lstat` geprüft (kein Symlink, keine Junction,
  POSIX: Eigentümer root oder der aktuelle Benutzer, nicht für andere
  beschreibbar), `.plur1bus-shared` wird beim Anlegen auf den Benutzer
  beschränkt (`0700` bzw. `icacls`) und muss ab der ersten schreibenden Lease
  benutzereigen und privat sein (ebenso muss die Basis dem Benutzer gehören;
  eine rein lesende Nutzung prüft nur Pfad und Identität), die Identität jedes gehaltenen Verzeichnisses wird vor jeder
  LanceDB-Operation und nach jeder Lease erneut geprüft. Schlägt eine Prüfung
  fehl, sperrt sich der Pool bis zum Neustart: `status().sharedMemory` meldet
  `{ supported: false, mode: "verified-path", reason }` (`unsafe-root`,
  `acl-tool-unavailable`, `identity-changed`), weitere Freigaben antworten
  mit `unsupported` (`/share` sagt dann, dass eine Sicherheitsprüfung
  fehlgeschlagen ist und ein Neustart nötig ist), geteilte Lesezugriffe
  bleiben leer. Vorübergehende Ressourcenfehler (`EMFILE`, `EIO`, `EAGAIN` …)
  sperren nicht. Ein bestehendes `.plur1bus-shared` mit lockereren Rechten
  wird ab der ersten schreibenden Lease abgelehnt, nicht still verschärft. Linux bleibt unverändert beim `fd-capability`-Modus; die
  Legacy-Shared-Migration und benannte Namespaces bleiben Linux-only. Der
  Contract bleibt 1.8.0. Neuer CI-Job `windows-verified-path.yml`
  (windows-latest), der macOS-Portabilitäts-Job führt die neuen Tests mit.

#### Geändert

- **Teilen ohne Shared-Memory-Unterstützung antwortet mit `unsupported`
  statt `storage`; `/share` sagt, warum** (`plur1bus.share_unsupported`
  statt der allgemeinen Fehlermeldung) — ein Host kann diese Antwort
  gesondert behandeln, ein erneuter Versuch hilft auf dieser Plattform
  ohnehin nie.
- **`status()` ist nicht mehr statisch.** `contract` steht jetzt auf
  `"1.8.0"`; `jobs`, `models`, `journal`, `sharedMemory` und `degraded`
  spiegeln den tatsächlichen Zustand statt fester Platzhalterwerte.

#### Behoben

- **Ein erneut eingespielter Turn (Journal-Replay) läuft nicht mehr ein
  zweites Mal durch die Capture-Pipeline** (keine zweite Zusammenfassung,
  keine zweite Zeile, kein zweiter Sitzungszähler; Q3).

### E4.1 — Wiedergabe-Schutz merkt den Turn, sobald die Zeilen stehen

Kein Contract-Wechsel (Typen bleiben bei 1.8.0).

#### Behoben

- **Ein Kill direkt nach dem Speichern legt bei der Journal-Wiedergabe keine
  zweite Zeile mehr an.** Der Wiedergabe-Schutz (Q3) merkte den Turn erst,
  nachdem der ganze Capture durchgelaufen war — also auch nach den ~300 ms
  Nacharbeit hinter `db.store` (Sprecher-Pipeline, Meta-Kognition,
  Graph-Aufbau, Neo-Drain, Scheduler). Ein SIGKILL in diesem Fenster (im
  Harness-Kill-Soak reproduziert) ließ die Zeile gespeichert, den Turn aber
  ungemerkt, und die Wiedergabe mit derselben `runId` speicherte ihn erneut.
  Jetzt ruft die Capture-Pipeline direkt nach der Speicherschleife einen
  internen `onRowsSettled`-Callback, sobald etwas gespeichert wurde und kein
  Element fehlschlug; der Schutz schreibt den Schlüssel sofort (atomar wie
  bisher). Übrig bleibt nur das Fenster des eigenen Datei-Schreibens.
  Scheitert danach ein Nacharbeitsschritt (best-effort), bleibt der Turn
  gemerkt. Fehlgeschlagene, abgebrochene oder unvollständige Captures werden
  weiterhin nicht gemerkt, eine gleichzeitige identische Capture wartet wie
  bisher und endet als `duplicate-turn`; der OpenClaw-Adapter-Pfad ist
  unverändert.

### E5 — Contract 1.9.0 (host-neutrales Engine-Config-Schema, Warm-Only-Recall, ehrliches Timing, Fragment-Kompaktierung, Neo-Worker-Lease)

Contract-Version **1.9.0**. Details in `docs/engine-api.md`, Abschnitt
„Engine configuration schema in 1.9.0".

#### Hinzugefügt

- **`engine-config.schema.json`** beschreibt alle Engine-Schlüssel
  host-neutral (Typ, Default, Beschreibung, `readAt`, `x-tier`,
  `x-sensitive`); `openclaw.plugin.json` wird daraus erzeugt (`npm run
  gen:config-schema`, `--check` als CI-Gate gegen Drift) — Contract 1.9.0.
- **Header-Maps und Reminder-Webhook maskiert**: `merging.headers`,
  `schicht15.headers`, `skillMiner.headers`, `criticalPush.headers` und
  `reminders.webhookUrl` sind jetzt `x-sensitive` und in OpenClaw per
  `uiHints` als sensitiv markiert (Owner-Entscheidung zu E5-R24); neu
  `redactSensitiveConfig` und `secretInputPaths`. `x-sensitive` heißt nur
  noch Maskieren/Redigieren — `configContracts.secretInputs.paths` folgt den
  `$ref`-`secretInput`-Knoten und bleibt bei den acht `*.apiKey`-Pfaden, weil
  OpenClaw `${NAME}`-Strings an SecretInput-Pfaden selbst als Env-SecretRef
  auflösen würde und die Engine an Headern und Webhook-URL keine SecretRefs
  auflöst; bestehende Klartext-Konfigurationen bleiben unverändert gültig.
- **`RecallQuery.warmOnly`** wärmt den schweren Recall-Pfad (Neo-Vorlauf,
  Query-Embedding, ein nur lesend geöffneter Store, Vektorsuche, Rerank)
  ohne Schreibzugriffe (auch keine Zeile im persistenten Embedding-Cache:
  neues Per-Call-Flag `persist: false` im Embedding-Cache, durchgereicht
  von Local-, OpenAI- und Scoped-IPC-Provider), ohne Events, Recall-Cache
  oder LLM-Aufrufe, mit Hintergrund-Priorität — gedacht für einen Aufruf je
  Agent direkt nach `Engine.models.warm()`. Antwort sonst `blocks: []` mit
  `degraded` `warm-failed`, `aborted`, `timeout`, `queue-full`/`pressure`
  oder `engine-closed`; ein kalter Modell-Cache lädt Modelldateien wie bei
  jedem ersten Modell-Load.
- **`runtime.lancedbCompaction`** — begrenzte LanceDB-Fragment-Kompaktierung
  zwischen den `dailyConsolidation`-Läufen, standardmäßig aktiv auf jedem
  Host, auch OpenClaw (Owner-Entscheidung 2026-09-27); Details in
  `docs/configuration.md`.

#### Geändert

- **Das weiche Recall-Budget zählt ab Aufruf, inklusive Warteschlange.**
  `RecallTiming.totalMs` läuft jetzt ehrlich ab `Engine.recall` (bzw. auf dem
  OpenClaw-Hook-Pfad ab dem Assembler-Eintritt); `phases.completed` beginnt
  mit `entry`/`queue`/`prelude`. Die Emotions-Inferenz, die Write-/Read-DB-
  Leases, der GC-Kick, der Start-Notice-Konsum und fast-bernd zählen jetzt
  ebenfalls gegen das weiche Budget, ohne eine eigene Phase zu sein — bei
  kleinem `recall.softBudgetMs` (Harness) kann ein Soft-Budget-Fallback
  dadurch früher greifen. Der harte Scheduler-Timeout ist unverändert und
  zählt weiterhin ab dem Enqueue.
- **`reembedding.activeGeneration` wird host-neutral erneut gelesen
  (Verifikations-Read, kein live-Schlüssel)** — über
  `engine/config/live-config.js`, unabhängig davon, ob `host.config()`
  die gesamte Host-Konfiguration oder direkt die Engine-Konfiguration liefert.

#### Behoben

- **Capture- und Recall-Latenz wachsen nicht mehr mit der Zahl der
  LanceDB-Fragmente:** begrenzte Kompaktierung zwischen den
  consolidate-daily-Läufen (`runtime.lancedbCompaction`).
- **`timing.totalMs` enthält jetzt Warteschlange und Neo-Vorlauf.**
- **Mit aktivem Neo hält die Engine nach `close()` keinen Worker-Thread
  mehr offen; der Prozess endet.** `close()` gibt jetzt eine Lease auf den
  geteilten Neo-Worker frei statt eine bloße Referenz zu halten; der Worker
  selbst endet erst, wenn die letzte Lease freigegeben wurde (oder der
  OpenClaw-Adapter ihn direkt über `gateway_stop` schließt), und startet bei
  Bedarf in rund 600 ms neu.

### E4.3 — Wiedergabe-Schutz schließt das Fenster zwischen Commit und Merken

Kein Contract-Wechsel (Typen bleiben bei 1.9.0).

#### Behoben

- **Ein Kill zwischen dem LanceDB-Commit einer Zeile und dem Merken des
  Turns legt bei der Journal-Wiedergabe keine zweite Zeile mehr an.** Nach
  E4.1 blieb genau dieses Fenster (unter Last einige zehn Millisekunden, im
  Harness-Kill-Soak auf CI getroffen): Zeile gespeichert, Schlüssel noch
  nicht geschrieben, die Wiedergabe speicherte den Turn erneut. Jetzt legt
  die Capture-Pipeline die Zeilen-IDs vor der Speicherschleife fest (Ganzes
  und alle Chunk-Teile), und der Wiedergabe-Schutz schreibt den Turn vor der
  ersten Zeile als *pending* mit diesen IDs (fsync, dann atomares Rename).
  Eine Wiedergabe eines pending-Turns entfernt zuerst die davon
  vorhandenen Zeilen (Eintrag in `destructive-ops.jsonl`, `source:
  "capture_replay_rollback"`) und speichert den Turn dann genau einmal — egal
  ob der Prozess vor, während oder nach der Speicherschleife starb. Ist der
  Turn fertig, ersetzt der normale Eintrag den pending-Eintrag
  (`duplicate-turn` wie bisher). Pending-Einträge laufen mit derselben TTL
  (7 Tage) und Obergrenze (512 je Agent) ab; ein nie wiedergegebener bleibt
  mit seinen Zeilen als einzige Kopie stehen. Eine Capture, die mit nur
  teilweise gespeicherten Zeilen zurückkehrt, verhält sich unverändert.

## [7.18.4] — 2026-10-02

### Behoben

- **Doppelte Critical-Pushes für lange Nachrichten.** Die Aufteilung (`keepWhole`) speichert eine lange Nachricht als Ganzes und zusätzlich als Teile. Der Critical-Cron hat beide einzeln klassifiziert: Dieselbe Aussage kam als zwei Pushes mit zwei Referenzen (Bernd, 01.10.2026), verbrauchte den Tagesdeckel doppelt und kostete je Teil einen Modellaufruf. Teile, deren Ganzes im selben Turn unter den Kandidaten liegt (gleiche `sourceTurnId`, mindestens die Hälfte der Teiltexte darin enthalten, Satzzeichen ignoriert), werden jetzt ohne Modellaufruf als `fakt` getypt und nie gepusht. Auf den echten Daten der letzten sieben Tage greift das bei 322 von 326 Gruppen, ohne ein Ganzes zu treffen. Ohne Ganzes (Modus „geteilt“) bleibt alles wie bisher. Bereits gepushte Duplikate werden nicht rückwirkend bereinigt.

## [7.18.3] — 2026-10-01

### Hinzugefügt

- **Schalter `runtime.detachPostTurnWork` (Standard aus).** Unter OpenClaw 2026.9.7 scheitern die LLM-Aufrufe der Nachbearbeitung nach einem Turn (Episoden, Gesprächserkenntnisse, Traumerzählung) mit `LLM_COMPLETION_NOT_AUTHORIZED: agent tool caller authority is no longer active`: Die Arbeit erbt die Identität des schon beendeten Turns (openclaw/openclaw#162941). Eingeschaltet läuft die eingereihte Capture-Arbeit in einem `AsyncLocalStorage`-Snapshot, der bei der Plugin-Registrierung genommen wird, also außerhalb jedes Turns. Weil ein Snapshot alle Host-Kontexte dieses Moments wiederherstellt, bleibt der Schalter aus, bis er live beobachtet ist.
- Fehlerkategorie `authority-expired` im LLM-Router und in der Karte „LLM failures (24 h)“ (statt `other`).

## [7.18.2] — 2026-10-01

### Behoben

- **Skill-Miner blockierte den Gateway minutenlang.** Das Clustering der Evidenz (`aggregateEvidence`) verglich jedes Paar von Erinnerungen, baute dabei je Paar zwei neue Mengen und prüfte beide Besitzertupel neu. Am 01.10.2026 stand der Gateway dadurch 121 s (Bernd, 2496 Erinnerungen) und 168 s (Bernhardine, 2662) still — dieselbe Stau-Klasse, die am Vortag die Agent-DB-Blockade auslöste. Jetzt werden Besitzertupel und Schlüsselwortzählungen einmal je Erinnerung vorberechnet, Kandidaten kommen aus einem invertierten Schlüsselwortindex desselben Besitzers, und Schnitt und Vereinigung werden über die Postings aufsummiert. Das Ergebnis ist identisch (geprüft gegen die alte Paarschleife auf Zufallsdaten und auf den echten Daten aller drei Agenten); auf Bernhardines 3732 Erinnerungen sinkt die Laufzeit von 82,7 s auf 1,8 s.

## [7.18.1] — 2026-10-01

### Behoben

- **Feature-Crons wurden unter OpenClaw 2026.9.7 bei jedem Gateway-Start abgeschaltet.** Der Bootstrap prüft, ob OpenClaw native Command-Crons kann, und ruft dafür `openclaw plur1bus-feature-cron --help` auf. Unter 9.7 dauert das 38–42 s statt 11,6 s; das Limit von 30 s lief ab, und `afterthought` sowie `classify-recent` (Critical Push) wurden mit `[plur1bus:host-dispatch-unavailable]` deaktiviert. Das Limit liegt jetzt bei 120 s (`NATIVE_PROBE_TIMEOUT_MS`); der nächste Bootstrap holt die Jobs selbst zurück.

## [7.18.0] — 2026-10-01

### Hinzugefügt

- **Health-Überwachung im Dashboard.** Unter „Memory Health“ stehen zwei neue Karten mit eigenem Status:
  - **LLM failures (24 h):** fehlgeschlagene Hintergrund-LLM-Aufrufe des Plugins, gezählt im Prozess, nach Feature, Agent und Fehlerkategorie. „Degraded“, sobald ein Feature dreimal auf dieselbe Art scheitert; Timeouts unter Last zählen nicht. Anlass: Bernhardines `dream-narrative` scheiterte tagelang mit `transport-failed`, ohne dass es jemand sah.
  - **Gateway signals (24 h):** vier Signale aus dem OpenClaw-Gateway-Log — Agent-DB-Cleanup-Fehler („failed“, wenn jünger als 15 min: dann scheitert jeder Agent bis zum Neustart), hängende Ingress-Annahme, Turns ohne Antwort-Payload (`cause=completed`) und kritischer Speicherdruck.
- Neuer Config-Block `healthWatch` (`gatewayLog`, `gatewayLogDir`). Ohne Angabe liest das Plugin das Verzeichnis von `logging.file`, sonst `/tmp/openclaw`.

### Sicherheit

- Ins Dashboard gelangen nur Zähler, Kategorien und Zeitpunkte — kein Log-Text, keine Fehlermeldung, kein Pfad. Gelesen wird nur das Ende der Logs von heute und gestern (max. 8 MiB je Datei), höchstens einmal pro Minute und nur beim Öffnen des Dashboards, über `resolveInside`.

## [7.17.1] — 2026-09-26

### Geändert

- **Umschalten per `/modus` statt `/voice`.** Auf Discord gehört `/voice` dem
  eingebauten OpenClaw-Slash-Befehl, der Text erreichte PLUR1BUS nie und die
  Knöpfe kamen nicht. `/modus`, `/modus light`, `/modus full` und
  `/modus status` schalten jetzt um.

## [7.17.0] — 2026-09-26

### Hinzugefügt

- **Persona und Light in Discord-Sprachräumen.** `/voice light` und `/voice full`
  im Discord-Text schalten je Agent um, `/voice` allein schickt eine Nachricht
  mit den Knöpfen „Persona“ und „Light“. Light gilt nur für Sprachzüge
  (`messageProvider: "discord-voice"`): kein Auto-Recall und keine
  Zusatzblöcke, pro Lauf `anthropic/claude-haiku-4-5` über
  `before_model_resolve`, Thinking der Sprachraum-Sitzungen aus. Das Speichern
  ins Gedächtnis läuft weiter, `memory_recall` bleibt nutzbar. Nur der Besitzer
  aus `commands.ownerAllowFrom` darf umschalten. In Sprachraum-Sitzungen bleibt
  `reasoningLevel` aus, damit keine Denk-Texte gesprochen werden. Das Modell der
  Sitzung wird nie gepatcht.

## [7.16.11] — 2026-09-26

### Geändert

- **Vergessen durch das Modell sperrt nicht mehr dauerhaft.** Das Werkzeug
  `memory_forget` archiviert die Karte, setzt sie auf `deleted` und schreibt
  die Audit-Zeile wie bisher, legt aber keinen Fingerabdruck mehr im
  Tombstone-Register an. Bisher sperrte ein Vergessen durch das Modell
  denselben Inhalt dauerhaft gegen erneutes Speichern; ein Missverständnis
  oder eine eingeschleuste Anweisung in einer gelesenen Seite konnte so etwas
  Unwiderrufliches auslösen. Die dauerhafte Sperre bleibt dem Menschen
  vorbehalten (`/forget`, `lib/telegram-commands/memory-edit.js`, unverändert).
  Bestehende Einträge im Register bleiben gültig.

## [7.16.10] — 2026-09-26

### Hinzugefügt

- **Critical Push mit Knöpfen.** Jede als wichtig erkannte Erinnerung kommt als
  eigene Telegram-Nachricht mit „✅ Annehmen“ und „❌ Ablehnen“. Ein Tipp führt
  denselben autorisierten Befehl aus wie `/plur1bus critical accept|reject` und
  schreibt das Ergebnis unter die Karte, die Knöpfe verschwinden. Der Host
  prüft den Absender gegen die Telegram-Allowlist; der Handler nimmt einen Klick
  nur im Direktchat mit dem Absender selbst und nur über den eigenen Bot des
  Agenten, dem die Karte gehört. Versand über den Telegram-Outbound-Adapter des
  Hosts an das Zustellziel des eigenen classify-recent-Crons des Agenten
  (`resolveCronDelivery`, dasselbe Ziel wie bisher der Text), über den Bot aus
  der eindeutigen Telegram-Bindung des Agenten
  (`lib/critical-button-delivery.js`); scheitert der Versand, gehen die übrigen
  Karten wie bisher als Text über die Cron-Zustellung. Abschaltbar mit
  `criticalPush.buttons: false`. „Alle annehmen/ablehnen“ bleibt per Befehl
  oder zitierter Antwort.

### Geändert

- **Unbestätigte Criticals verfallen zur normalen Erinnerung.** Der nächtliche
  Job `auto-accept-stale` akzeptierte Karten nach 24 Stunden automatisch als
  Critical, sodass eine Fehlklassifikation ohne Antwort dauerhaft
  hervorgehoben blieb. Jetzt setzt er sie wie ein Ablehnen auf eine normale
  Notiz (`confirmed=1`, `type="note"`); gelöscht wird nichts. Job- und
  Cron-Name bleiben für bestehende Installationen gleich.

## [7.16.9] — 2026-09-25

### Behoben

- **Träume werden nie mehr als Critical gepusht.** Bernhardines Light-Dream über
  Eva („Ich stehe in einem Raum ohne Wände …“) kam als „Persönliche Beziehung“
  in Evas Critical-Push. Die Dream-Engine speichert Träume mit
  `origin: "dream"` / `memoryClass: "dream"` und dem Speicher-Default
  `type: "memory"`; `findRecentUnclassified` hielt sie für frische Karten, der
  Klassifizierer sah in der Erzählung eine Beziehung, und die
  Quellrollen-Sperre griff nicht, weil ein Traum keine `sourceMessageRole` hat.
  Jetzt schließt die Kandidatenabfrage Träume aus, und der Job überspringt sie
  zusätzlich vor der Klassifikation (`skippedDreams` im Ergebnis), auch mit
  Wichtigkeitssignal. Neuer Helfer `isDreamCard()` in `lib/critical-review.js`.

## [7.16.8] — 2026-09-24

### Hinzugefügt

- **Dashboard: Modell je Subagent, ein Aufklappfeld pro Workspace.** Unter der
  Aufgaben-Matrix steht die Karte „Subagent models“ mit je einem `<details>`
  für Bernd, Bernhardine und Heisenberg. Darin jeder Subagent des Workspaces mit
  derselben Zeile wie in der Karte „Chat model“ (bekannte und per
  `modelPolicy.allow` freigegebene Modelle, „Profile default“, laufendes Modell).
  Speichern nutzt den bestehenden Pfad (`chatModels.<agent>` plus
  `agents.entries.<agent>.model.primary`, Entpinnen aktiver Sitzungen) und ist
  über `model-profile.cjs` neustartfest. Zuordnung: Workspace-Pfad des
  Chat-Agenten, sonst Namenspräfix, sonst der Standard-Workspace; Workspaces
  ohne Chat-Agenten (cron, faxpert) bleiben draußen.

## [7.16.7] — 2026-09-24

### Behoben

- **Feature-Crons zeigen nicht mehr auf gelöschte Plugin-Kopien.** Seit OpenClaw
  2026.9.6 lädt der Gateway Plugins aus Capture-Kopien unter
  `<state>/tmp/plugin-captures/…` und räumt alte Kopien weg. PLUR1BUS schrieb den
  Pfad seines Cron-Runners aus dem Ladeort in die Feature-Crons. Nach dem Update
  am 24.09.26 zeigten 31 von 40 Crons auf eine gelöschte Kopie und scheiterten mit
  `MODULE_NOT_FOUND`. Liegt der Ladeort in einer Capture-Kopie, schreibt PLUR1BUS
  jetzt den Pfad der festen Installation `<state>/extensions/memory-lancedb-namespaced/…`
  desselben State-Verzeichnisses, sofern es sie gibt.

## [7.16.6] — 2026-09-23

### Behoben

- **Gekürzter Gedächtnis-Kontext bleibt wohlgeformt** (aus PR #185). Beide
  Kürzungen, `truncateMemoryContext` (`lib/relevant-memory-context.js`, die bei
  Standardeinstellungen greift) und `applyGlobalInjectBudget`
  (`lib/inject-budget.js`), schnitten an einer beliebigen Zeichenposition und
  hinterließen ein halb offenes `<memory-record>`-Element oder einen nie
  geschlossenen Wrapper. Sie schneiden jetzt hinter dem letzten vollständigen
  `</memory-record>`, schließen jedes an dieser Stelle noch offene Element (aus
  dem Tag-Strom gelesen, nicht aus einer festen Namensliste) und hängen
  `<!-- memory context truncated -->` genau einmal an. Ein droppable Block ohne
  Records wird ganz verworfen statt angeschnitten.

### Hinzugefügt

- **`recall.memoriesMaxChars`** (Standard 12 000, verhaltensneutral) macht den
  inneren Cap einstellbar, der `recall.globalInjectMaxChars` (17 000) bisher
  unerreichbar machte. Das Zusammenspiel beider Werte steht in
  `docs/configuration.md`.

## [7.16.5] — 2026-09-23

### Behoben

- **Das Speichern auf der Chat-Modell-Karte legte den Gateway lahm.** Die Karte
  schrieb die Konfiguration und löste danach noch die Session-Pins. Die
  Konfigurationsänderung betrifft PLUR1BUS' eigenen Eintrag, also ersetzt
  OpenClaw das Plugin beim folgenden Reload, und das verweigert es, solange der
  Aufruf des Plugins noch läuft („cannot replace itself from its own active
  call“). Am 23.09.26 blieb der Gateway danach ohne Telegram-Zustellung für
  Bernd, bis er neu gestartet wurde. Jetzt wird die Wahl zuerst an der
  laufenden Konfiguration geprüft, dann werden die Pins gelöst, und das
  Schreiben kommt als letzter Schritt. Eine abgelehnte Wahl löst keine Pins mehr.

### Geändert

- **Der Leichtschlaf zeigt auf OpenClaws Gedächtnisseite, wann er zuletzt lief.**
  Er hat keinen Zeitplan, weil PLUR1BUS ihn nach einem Gespräch anstößt, und die
  Szene zeigte deshalb nur einen Strich. Jetzt hält PLUR1BUS je Agent in
  `dreaming-phase-runs.json` neben der Datenbank fest, wann ein Leichtschlaf
  abgeschlossen wurde, und der `dreaming`-Provider meldet das als
  `lastRunAtMs`. Ein Host mit der Naht aus openclaw/openclaw#155860 zeigt dann
  „zuletzt HH:MM"; ein Lesefehler kostet nur diesen Zeitstempel.

## [7.16.4] — 2026-09-23

### Hinzugefügt

- **Chat-Modell pro Workspace im Dashboard.** Eine neue Karte „Chat model" zeigt
  je Chat-Agent (den Agenten mit Heartbeat, nicht ihren Subagenten) das laufende
  Modell und bietet die Modelle an, die der Agent kennt und
  `agents.defaults.modelPolicy.allow` freigibt. Speichern schreibt die Wahl nach
  `chatModels.<agent>` und setzt `agents.entries.<agent>.model.primary`, die
  Fallbacks bleiben. Aktive Sitzungen dieses Agenten werden mit der Host-Funktion
  `applyModelOverrideToSessionEntry` entpinnt, damit sie ab ihrem nächsten Turn
  folgen; Heartbeat-Sitzungen und gesperrte Sitzungen bleiben unberührt.
  `sessions.patch` mit einem Modell wird bewusst nicht benutzt, weil es nebenbei
  die Agenten-Konfiguration umschreibt. „Profile default" hebt die Wahl auf; der
  laufende Primary bleibt dann bis zum nächsten Gateway-Start stehen.

  `chatModels` ist die Stelle, an der ein Startskript, das Agentenmodelle aus
  einem Profil neu schreibt, die Wahl erkennen und stehen lassen kann.

## [7.16.3] — 2026-09-23

### Hinzugefügt

- **PLUR1BUS meldet OpenClaws Gedächtnisseite seinen tatsächlichen Schlafplan.**
  Die Memory-Capability trägt jetzt einen `dreaming`-Provider für die optionale
  Naht, die in openclaw/openclaw#155860 vorgeschlagen ist. Er liest die real
  eingetragenen Feature-Crons aus dem Cron-Dienst des Gateways — REM
  (`rem-dream`) und Tiefschlaf (`consolidate-daily`) je Agent mit ihrem eigenen,
  versetzten Ausdruck und den Laufzeiten — und meldet den Leichtschlaf als
  ereignisgesteuert mit leerem `cron`, weil er nach einem Gespräch läuft und
  keiner Uhr folgt. Quelle sind die Jobs selbst, nicht der Plan: ein von Hand
  verschobener Job erscheint so, wie er läuft.

  Ein Host ohne diese Naht ignoriert das Feld; auf dem veröffentlichten
  OpenClaw ändert sich nichts. Fehlt der Cron-Dienst oder scheitert die Abfrage,
  meldet der Provider `null`, und der Host behält seine eigene Auflösung.

## [7.16.2] — 2026-09-22

### Geändert

- **Der Schlafplan auf OpenClaws Gedächtnisseite lässt sich jetzt bedienen.** Die
  Seite baut ihre Anzeige aus `doctor.memory.status`, und der Host füllt die aus
  der `dreaming`-Sektion des Slot-Eigentümers — also unserer. Weil unser Schema
  `additionalProperties: false` setzt, waren `frequency` und `timezone` bisher
  unzulässig, und die Seite zeigte ersatzweise ihren eingebauten Standard
  `0 3 * * *` für alle drei Phasen. Beide Schlüssel stehen jetzt im Manifest,
  ohne eigenen Default, damit ein ungesetzter Wert weiterhin dem Host gehört.
  Die Beschreibung von `dreaming.enabled` benennt außerdem, was der Schalter
  wirklich bewirkt: Hält PLUR1BUS den Memory-Slot, schaltet der Host memory-core
  ohnehin ab, und `true` sorgt nur dafür, dass die Seite nicht länger
  „Deaktiviert“ behauptet.

  Eine Einschränkung bleibt: Der Host kennt genau ein Cron-Feld für alle drei
  Phasen. PLUR1BUS fährt REM und Tiefschlaf als eigene Feature-Crons je Agent und
  den Leichtschlaf ereignisgesteuert nach einem Gespräch. Der angezeigte Wert ist
  deshalb ein Hinweis, kein Fahrplan.

## [7.16.1] — 2026-09-22

### Hinzugefügt

- **PLUR1BUS bietet seine öffentlichen Gedächtnis-Artefakte an.** Die
  Memory-Capability trägt jetzt `publicArtifacts.listArtifacts`, die Naht, über
  die Begleit-Plugins wie das mitgelieferte `memory-wiki` die Workspaces
  auflisten. Ohne sie meldete `openclaw wiki bridge import` „0 artifacts across
  0 workspaces“ — die Bridge fragt nie selbst das Dateisystem, also blieben
  `indexDailyNotes` und `indexDreamReports` wirkungslos, wie viele Notizen auch
  vorlagen. Der Aufruf reicht an die SDK-Fassade
  `openclaw/plugin-sdk/memory-host-core` durch; der Host entscheidet, was
  öffentlich ist, und wir filtern nichts nach. Sichtbar werden damit `MEMORY.md`,
  die Markdown-Notizen unter `memory/`, die Traumberichte und der
  materialisierte Event-Log.

## [7.16.0] — 2026-09-22

### Hinzugefügt

- **Die Recall-Breite ist im Dashboard einstellbar.** Zwei Regler auf der
  Recall-Karte: `recall.candidateTopK` bestimmt, wie viele Zeilen die
  Vektorsuche vor dem Ranking holt, `recall.maxPromptMemories`, wie viele
  Erinnerungen danach in den Prompt gehen. Beide nehmen 5 bis 100, ganzzahlig.

  Die Obergrenze ist keine gewählte Zahl, sondern die Klemme der Pipeline
  selbst (`hardCandidateLimit` in `lib/recall-pipeline.js` deckelt auf 100):
  Ein höherer Wert erreichte die Vektorsuche gar nicht und hätte eine
  Einstellung vorgetäuscht, die nirgends ankommt. Die Vorgaben 40 und 12
  spiegeln die Schema-Standards, damit die unkonfigurierte Karte keine andere
  Zahl anzeigt, als die Pipeline rechnet.

  Beide sind Betriebsentscheidungen, keine gemessenen Schwellwerte — die
  Grenze, die der Kommentarkopf von `lib/dashboard-settings.js` zieht. Anlass
  sind die LOCOMO-Läufe vom 20.09.2026: 89,2 % Belegquote bei 15 Erinnerungen
  aus 40 Kandidaten, und kein zweiter gemessener Punkt im Feld. Der Bereich
  zwischen 40 und 100 Kandidaten ist unbetreten; der Reranker wählt dort aus
  einem breiteren Feld, was Ranking-Zeit kostet und keinen Kontext.

### Behoben

- **Der Traum-Abschluss laedt das OpenClaw-SDK nicht mehr aus dem Test heraus.**
  `lightDream` reicht jetzt `importHostEvents` an `emitDreamCompletedEvent`
  durch. Der Injektionspunkt gab es dort schon, er war nur nicht verdrahtet,
  also lief jeder Testlauf ueber den echten SDK-Pfad: 305 ms fuer den Load und
  1929 ms fuer das erste Host-Event je Prozess, prozessweit einmalig.

  Damit riss `tests/abort-commit-barriers.test.js` seine 2000-ms-Frist, bevor
  der `dream-echo`-Aufruf ueberhaupt startete — der Test scheiterte im Aufbau
  und pruefte die Barrieren, die er absichern soll, faktisch nicht. Sichtbar
  war das nur auf Hosts mit installiertem OpenClaw; ohne das Paket scheitert
  der Loader nach 20 ms, die fail-open-Behandlung greift, und der Lauf war
  gruen. Deshalb blieb es in der CI unbemerkt.

  Produktiv aendert sich nichts: Ohne uebergebene Bruecke greift weiterhin der
  Standardpfad, und im langlebigen Gateway faellt der Lazy-Load einmal beim
  ersten Traum nach einem Neustart an.

## [7.15.4] — 2026-09-21

### Behoben

- **Die GC-Obergrenze prüft jetzt gegen die richtige Menge.** Sie darf nie unter
  den größten laufenden Bestand fallen und rechnete dafür über `cards.byAgent`.
  Diese Liste folgt aber dem öffentlichen Kennungsvertrag, und der deckt sich in
  **beide Richtungen** nicht mit dem, was die Bereinigung anfasst: `safeAgentId`
  lässt `_neo` und `_customer` zu, die der Scan vorab als reserviert entfernt —
  solche Speicher wurden bereinigt, aber nie gezählt. Umgekehrt lehnt
  `safeAgentId` `agent.v2` ab, das die Liste zeigt. Dazu kam, dass eine
  gescheiterte Zählung (`partition_count_failed`, `partition_limit_reached`) den
  Agenten **spurlos** aus der Liste nimmt — kein `null`, keine Zeile, und für
  nachgelagerte Schichten unsichtbar. In allen drei Fällen rechnete der Wächter
  gegen ein zu niedriges Maximum, und genau der größte Speicher konnte der
  fehlende sein.

  Der Scan nennt die Antwort jetzt selbst: `cards.largestAgentCards` ist der
  größte Speicher, den der GC-Job bereinigen würde — gezählt nach dessen
  eigenem Vertrag, ob der Name gezeigt werden darf oder nicht, und `null`,
  sobald eine dieser Zählungen fehlt. `byAgent` bleibt unverändert die
  Anzeigeliste. Unberührt davon `agentListingsComplete`, das für
  `byPrimaryAgent` eine andere Frage beantwortet (kennen wir die Kennungen?).
- **Die Oberfläche nennt den echten Grund.** Die Absage bei unbekanntem Bestand
  lief unter `denied_value` und wurde als „außerhalb des erlaubten Bereichs"
  erklärt — im Fenster nach jedem Neustart also mit einer falschen Begründung.
  Sie hat mit `denied_unknown_count` einen eigenen Code und einen eigenen Text.

Nebenbei behoben: Ein Bestand ohne jede Partition gilt jetzt als bekannt (0)
statt als unbekannt — eine frische Installation kann die Obergrenze setzen.

Auf diesem Host nachgemessen: 58 gezeigte Agent-Partitionen, `_neo` mitgezählt
(0 Zeilen), 70 von 128 Partitionen geprüft, `largestAgentCards: 12905` —
die Steuerung bleibt bedienbar.

## [7.15.3] — 2026-09-21

### Behoben

- **Das Einbrennen im emotion-refine-Pfad ist zurück** — seine Entfernung in
  7.15.2 beruhte auf einer falschen Annahme. Der Cron läuft **nicht** stündlich
  über den gesamten Bestand: Seine Abfrage liest ausschließlich Zeilen mit
  `emotionStatus = 'pending_t3' OR importanceStatus = 'pending'` und setzt beide
  Felder danach auf `final`, womit die Zeile die Warteschlange dauerhaft
  verlässt. Live nachgemessen: von 24.509 aktiven Zeilen standen **15** darin
  (0,06 %). Die Entscheidung fiel dort also immer schon genau einmal je Zeile.
- **Ohne diesen Pfad brannte gar nichts mehr ein.** Der Capture-Pfad entscheidet
  mit der Tier-2-Heuristik, und die erreicht auf echten Texten höchstens 0,60
  Intensität (Median 0,00, 90. Perzentil 0,57); für die Schwelle 0,80 bräuchte
  es bei maximaler automatischer Wichtigkeit 0,66. In einer Woche mit 903 neuen
  Zeilen kam diese Kombination kein einziges Mal vor — gemessen 0,00 pro Tag
  gegenüber 1,14 pro Tag mit dem Modellurteil. Das Merkmal war damit wirkungslos.

Die Schwelle **0,80** aus 7.15.2 bleibt: Sie stützt sich auf die gemessene
Verteilung und ist von der falschen Annahme unberührt.

## [7.15.2] — 2026-09-21

### Geändert

- **Blitzlicht-Schwelle von 0,70 auf 0,80** (`FLASHBULB_THRESHOLD`), nach dem
  Phase-3-Pilotlauf über 24.509 aktive Zeilen aller Agenten. Die alte Schwelle
  hätte **10,3 % des Bestands** und **6,4 % der Zeilen der letzten 30 Tage**
  eingebrannt; die Zielgröße in `scripts/importance-metrics.mjs` lautet „unter
  2 % der neuen Erinnerungen", und die erreicht 0,80 mit 1,8 %. Maßstab sind
  die neuen Zeilen, nicht der Bestand: Der enthält vier Jahre Altlasten aus
  drei Bewertungsregeln. Die 0,70 stammten aus einer Zeit, als `novelty` und
  `userCorrection` noch 30 % zum Wert beitragen sollten — als die Gewichte auf
  die zwei vorhandenen Merkmale normiert wurden, blieb die Schwelle stehen.
- **Der stündliche Emotions-Cron brennt nicht mehr ein.** `buildRefinePatch`
  lief über den gesamten Bestand und entschied bei jedem Lauf neu, ob eine
  Zeile Gedächtnisstärke 0,95, zehn Jahre Halbwertszeit und die Klasse
  `flashbulb` bekommt — rückwirkend, für Zeilen, die niemand je als wichtig
  markiert hat. Einbrennen ist eine Entscheidung beim Erleben, nicht beim
  Nachsortieren: Sie bleibt im Capture-Pfad, einmal je neuer Zeile. Der Cron
  bewertet weiter Emotion und Wichtigkeit und setzt die Halbwertszeit aus dem
  Importance-Band.

## [7.15.1] — 2026-09-21

### Behoben

- **Gespeichert ist nicht gleich laufend — die Seite sagt es jetzt.** Ein
  Dashboard-Klick landet sofort in `openclaw.json`, wirkt aber erst nach dem
  Plugin-Reload des Hosts (rund eine Minute) — und der kann scheitern und
  zurückrollen. Bisher rendete die Seite stumm den alten Wert weiter, sodass
  ein Klick wirkungslos aussah. Jetzt vergleicht sie die Datei mit der
  laufenden Konfiguration, zeigt oben „N gespeicherte Änderungen laufen noch
  nicht" und markiert jede betroffene Zeile mit **pending**. Nach drei
  Minuten ohne Wirkung sagt sie stattdessen, dass der Reload vermutlich
  gescheitert ist und ein Neustart ihn anwendet. Verglichen wird nur, was
  das Dashboard selbst schreiben darf; aus der Datei verlässt keine einzige
  Einstellung die Funktion.
- **Aufteilung: Text vor dem ersten Listenpunkt und kurze Aussagen bleiben
  erhalten** (#175). In `captureChunkingMode: "geteilt"` gingen Einleitungen
  und Stücke unter acht Zeichen („Nein.", „Ja.") verloren. Kurze Stücke
  hängen jetzt an ihrem **vorigen** Satz — eine Antwort gehört zu ihrer
  Frage, nicht zur nächsten Aussage.
- **Re-Embedding:** Der Schritt „Dry run" trug im Ruhezustand die Marke
  `current`, direkt über der Zeile „No active re-embedding migration". Er
  heißt dort jetzt `next`.

### Geändert

- **Memory Health erklärt seinen Zustand.** Neben dem Badge steht, was
  fehlschlug (etwa „eine Partition konnte nicht gezählt werden — meist eine
  kalte LanceDB direkt nach einem Plugin-Reload"), wann der Schnappschuss
  entstand und wann der nächste läuft. War der Größenscan unvollständig,
  sagt die Karte, dass **Storage** eine Untergrenze ist.
- **LLM Tasks: Hintergrundmodell statt Chatmodell als Bezugspunkt.** Das
  Standardmodell für alle Agenten steht als eigener Kasten über der Tabelle;
  die Spaltenköpfe nennen zuerst das Hintergrund-Standardmodell und erst
  danach das Chatmodell als letzte Rückfallstufe. Der ererbte Wert steht als
  eigene Zeile unter dem Auswahlfeld statt abgeschnitten in der Option.
- **Ab fünf Agenten ein Agent je Ansicht.** Die Matrix gab jeder Spalte rund
  100 px, sobald mehr als vier Agenten Spalten bekamen. Jetzt wählt eine
  Reiterleiste den Agenten (`?agent=<id>`, reiner Ansichtsparameter, wirkt
  auch ohne Schreibrecht); bis vier Agenten bleibt die Matrix wie bisher.

## [7.15.0] — 2026-09-20

### Hinzugefügt

- **Schalter und Betriebsentscheidungen auf den Feature-Karten.** Jede Karte
  trägt jetzt ihren Feature-Schalter und die Entscheidungen, die zu ihr
  gehören — als eine Zeile je Einstellung mit Auswahl- oder Zahlenfeld und
  Speichern-Knopf, gleiche Mechanik wie der Speicherweisen-Schalter. Die
  geschlossene Liste steht in `lib/dashboard-settings.js`: 29 Schalter (alle
  Features außer dem memory-core-Sidecar) und 20 Entscheidungen, darunter
  `schicht15.maxPromotionsPerRun`, `skillMiner.autoApply`,
  `merging.autoApply`, `gc.maxMemoryCount`, `criticalPush.maxPerDay`,
  `llmRouter.errorDiagnostics`, die drei `styleDirective`-Schalter, die sechs
  Unterschalter der Continuity Engine, drei `dreaming.narrative`-Schalter und
  `memoryDynamics.flashbulbEncoding`. Schwellenwerte bleiben bewusst in der
  Konfigurationsdatei.
- **Standardmodell für alle Agenten** (`llmRouter.defaultModel`) im Panel
  „LLM Tasks", geprüft gegen den Modellkatalog des Hosts und mit derselben
  Freigabe wie eine Aufgabenwahl.
- **Fünf neue Karten:** Reactivation Recall, Reaction Nudge, Morning Review,
  Evening Review (bisher ohne Karte, obwohl schaltbar) und Style Directive
  (drei Einstellungen, kein Schalter).
- **Panel „Capacity & Runtime"** (lesend): Füllstand je Agent gegen
  `gc.maxMemoryCount` mit Balken, letzter GC-Lauf aus dem Report des
  Hauptagenten (archiviert, übersprungen, geprüfte Agenten), aktueller
  Speicherdruck des Gateway-Prozesses gegen die `runtime`-Schwellen, und die
  wirksamen Laufzeitgrenzen — die Fragen „warum ist Recall langsam" und
  „wo sind die Zeilen hin", bevor jemand ein Log öffnen muss.

### Sicherheit

- Jede Einstellung wird vor dem Schreiben gegen das Schema geprüft
  (`resolveEffectiveConfig` auf dem Ergebnis); ein abgelehnter Wert erreicht
  `openclaw.json` nie. `gc.maxMemoryCount` wird abgewiesen, wenn er unter den
  größten laufenden Bestand eines Agenten fiele — ein Tippfehler dort würde
  sonst in der nächsten Nacht Zehntausende Zeilen archivieren.
- `security.*`, `controlUi.writeActions`, `featureCronSetup.auto` und der
  Sidecar-Schalter `dreaming.enabled` sind aus dem Web grundsätzlich nicht
  schreibbar.

## [7.14.0] — 2026-09-20

### Hinzugefügt

- **Standardmodell je Agent** im Operator-Dashboard: die Zeile „Default for
  all tasks" der neuen Matrix schreibt `llmRouter.agentModels.<agent>.*`.
  Rangfolge Aufgabenwahl > Agentenstandard > bisherige Route.
- **LLM Tasks als Matrix** (Spalte je Agent, Zeile je Aufgabe) statt
  Auswahlfeldern in jeder Feature-Karte. Aufgabenzeilen liegen hinter einem
  Aufklapper; Zellen ohne Wahl zeigen nur den ererbten Wert und einen
  Change-Link (`?edit=<agent>.<Aufgabe>`), der genau diese Zelle öffnet —
  ohne Skript. Auf einem Host mit drei Agenten und 71 Katalogmodellen
  schrumpft die Seite damit von 495 KB auf 78 KB.
- `llmRouter.dashboardAgents` legt fest, welche Agenten Spalten bekommen.
- Sprungleiste über den Panels (haftend, ein Anker je Abschnitt).

### Behoben

- Die Modellwahl las nur die Altform `agents.list` und zeigte auf Hosts mit
  `agents.entries` — OpenClaws aktueller Form — nur `main`. Jetzt `entries`
  zuerst, `list` als Rückfall. Spalten bekommen die stehenden Agenten (mit
  `heartbeat`) plus jeder mit gespeicherter Wahl, nicht alle Subagenten.
- Der Speicherweisen-Schalter brach in der schmalen Capture-Karte um
  (Erklärtext als schmale Spalte, Beschriftung zweizeilig); er ist dort jetzt
  gestapelt.
- Speichergrößen im Reiter sind lesbar („9.3 GB" statt „9,300,000,000 B");
  der exakte Wert steht im Tooltip.

- Auswahlschalter für die drei Speicherweisen beim Aufteilen auf der
  Capture-Karte des Operator-Dashboards: **Both** (Ursprungszeile und Teile),
  **Parts only** (nur die Teile) und **Whole** (gar nicht aufteilen). Er
  schreibt `captureChunking` und `captureChunkingMode` über OpenClaws
  Konfigurationsschreiber und braucht `controlUi.writeActions: "all"`; ohne
  dieses Recht zeigt die Karte die Weisen samt Messwerten, aber kein Formular.
  Zurück von **Whole** stellt die zuvor gewählte geteilte Weise wieder her. Die
  Umstellung gilt für neu erfasste Turns; bereits gespeicherte Zeilen bleiben.

- Modellwahl pro Agent und LLM-Aufgabe im Operator-Dashboard, aus den in
  OpenClaw hinterlegten Modellen. Auch Capture-Zusammenfassung, Episoden,
  Verdichtung und Traumverarbeitung lassen sich einzeln einstellen.
  Emotionsanalyse und nachträgliche Erinnerungsbewertung haben getrennte
  Auswahlfelder. Speichern gibt bei Bedarf gezielt das gewählte Modell für
  PLUR1BUS frei; die Oberfläche kennzeichnet das vorab.
- Updates behalten sämtliche bisherigen Modell- und Transport-Einstellungen
  sowie Modellberechtigungen bei. Neue Aufgabenüberschreibungen sind optional;
  „Use default“ stellt die bisherige Route wieder her.

## [7.13.0] — 2026-09-20

### Behoben

- **Die Aufteilung war in 7.12.70 wirkungslos — gleich zweifach.** `planChunks`
  teilte ausschließlich bei gefundener Struktur (Aufzählung, Überschrift,
  Absatz); Fließtext und Sprachtranskripte setzten nur `needsLlm` und liefen
  ungeteilt durch. An 90 echten Zeilen nachgemessen: `whole` 20,
  `structural` **0**, `llm` 70 — **keine einzige** wäre aufgeteilt worden.
  Unabhängig davon verlor Phase 1c des Capture-Pfads die `chunkGroupId`: Sie
  baute ein frisches Objekt aus nur `{ it, text, vector, ok }`, und der
  Zeilenbau las anschließend immer `""`. Selbst eine geglückte Aufteilung wäre
  also ohne Gruppenkennzeichen in der Datenbank gelandet.

### Geändert

- **Fließtext wird satzweise aufgeteilt, ohne Modellaufruf.** Der Modus `llm`
  heißt jetzt `sentence` und schneidet an Satzgrenzen — dieselbe Segmentierung,
  mit der der Messstand gemessen hat. Dezimalzahlen und Versionsnummern
  bleiben zusammen (`3.5 mmol/l` ist kein Satzende). `needsLlm` bleibt als
  Kennzeichen erhalten: Ein Modellschnitt *wäre* hier denkbar, gewartet wird
  darauf nicht mehr. Texte mit 4–7 Sätzen ohne Struktur bleiben bewusst ganz.

- **Gespeichert wird jetzt „beides": die Ursprungszeile UND ihre Teile.** An
  100 gezielt ausgewählten harten Fällen gemessen (echte Daten, Antwortmodell
  und Judge): ungeteilt 36 %, nur geteilt 49 %, **beides 64 %**. Reines
  Aufteilen gewinnt Treffer, verliert aber Zusammenhang — die Ursprungszeile
  fängt das ab. Abschaltbar über `keepWhole: false`.

  Die Ursprungszeile behält dabei **bewusst** ihre leere `chunkGroupId` und
  fällt auf `sourceTurnId` zurück. Bekäme sie dieselbe Gruppe wie die Teile,
  griffe der Deckel `DEFAULT_MAX_PER_GROUP = 2` über alles zusammen und ließe
  höchstens zwei Zeilen je Nachricht durch statt „Ganzes und bis zu zwei
  Teile" — was etwas anderes wäre als das Gemessene.

### Hinzugefügt

- **`captureChunkingMode` — die Speicherweise ist jetzt wählbar.** Drei
  Möglichkeiten, über zwei Schalter: `captureChunking: false` speichert die
  Nachricht ganz (36 %); `captureChunkingMode: "beides"` behält die
  Ursprungszeile und legt die Teile daneben (64 %, Vorgabe);
  `captureChunkingMode: "geteilt"` speichert nur die Teile (49 %) und spart
  rund eine Zeile je geteilter Nachricht. Der Schlüssel steht im
  `configSchema` — das läuft auf `additionalProperties: false`, ein fehlender
  Eintrag dort machte jeden Schalter unerreichbar.

### Hinweis zum Wachstum

Nach vorn kostet eine Nachricht künftig im Mittel **3,86 Zeilen** statt einer
(davon 3,17 bereits durch 7.12.70, dessen strukturelle Aufteilung wirkte).
Bestandszeilen werden **nicht** nachträglich geteilt. Die GC-Kappe
`maxMemoryCount` gilt **je Agent** und steht bereits auf 150.000; sie bleibt
damit ein Sicherheitsnetz und wird kein Routine-Beschneider. Bei bernhardine
(12.461 aktive Zeilen, ~1.774 neue Erinnerungen im Monat) wäre die frühere
Kappe von 50.000 unter dem neuen Wachstum in gut fünf Monaten erreicht
gewesen, 150.000 wird es in rund zwanzig — derselbe Horizont, für den die
Kappe ursprünglich ausgelegt war. Es besteht kein Anpassungsbedarf.


## [7.12.70] — 2026-09-20

### Geändert

- **Node 24 als Untergrenze, wie beim Host.** Das Paket verlangte `>=22.22.3`,
  und die CI prüfte auf Node `22.22.3` und `22`. OpenClaw 2026.9.5 verlangt
  aber `>=24.16.0 <25 || >=26.1.0` — unter Node 22 startet der Host gar nicht.
  Geprüft wurde also eine Kombination, die es nicht geben kann, während die
  tatsächlich benutzte (Node 24) in keinem Lauf vorkam. PLUR1BUS läuft im
  Prozess des Gateways; eine eigene, ältere Untergrenze ist keine zusätzliche
  Verträglichkeit, sondern eine Falschaussage. `engines` spiegelt jetzt den
  Host, die drei Workflows fahren Node 24, und ein Test hält beides zusammen,
  damit es nicht wieder auseinanderläuft.

### Hinzugefügt

- **Mehrteilige Nachrichten werden als mehrere Vektoren gespeichert.** Die
  Bibliothek `lib/memory-chunking.js` lag seit 7.12.67 unbenutzt im Paket;
  jetzt hängt sie im regulären Capture. Enthält eine Nachricht mehrere
  unabhängige Aussagen, ist ein gemeinsamer Vektor deren Schwerpunkt und liegt
  von jeder einzelnen weiter entfernt als nötig — die Zeile wird dann nicht
  gefunden, obwohl die Information darin steht. Gemessen am Bestand: 99,7 % der
  im LOCOMO-Benchmark gesuchten Belege sind als Zeile vorhanden, aber nur
  75,8 % werden gefunden.

  Die Aufteilung geschieht **vor** der Einbettung — nur dann bekommt jedes
  Teilstück einen eigenen Vektor. Geteilt wird ausschließlich, wo das Regelwerk
  sicher ist (Aufzählungen, Absätze): rund 46 % der Zeilen. Vier bis sieben
  Sätze ohne Struktur bleiben ganz, weil fünf Sätze über ein Thema zu
  zerschneiden schlechter ist als sie zusammenzulassen. Fälle, die ein Modell
  bräuchten, werden nur gezählt, nicht auf Verdacht geschnitten.

  **Folgen, die man kennen sollte:** Der Bestand wächst. Ungedeckelt gemessen
  ging main von 9.379 auf 32.066 Zeilen; mit dem Deckel von 20 Teilstücken je
  Nachricht ist es weniger, aber deutlich mehr als vorher. Jede Zeile kostet im
  stündlichen Emotions-Cron, im Importance-Cron, in der GC (`maxMemoryCount`)
  und in der LanceDB-Fragmentierung. Abschaltbar über `captureChunking: false`
  in der Plugin-Konfiguration, ohne neues Deploy. Bestandszeilen werden **nicht**
  nachträglich aufgeteilt.

- **Neue Spalte `chunkGroupId`.** Teilstücke derselben Nachricht hängen darüber
  zusammen; die Recall-Seite deckelt seit 7.12.68 darüber, wie viele Teile
  derselben Nachricht in eine Trefferliste dürfen (`DEFAULT_MAX_PER_GROUP`).
  Bisher fiel sie mangels Schreiber immer auf `sourceTurnId` zurück. Die
  Migration läuft beim Öffnen jeder Agenten-Tabelle, also für jeden Agenten
  einzeln und idempotent. Leer heißt „nicht aufgeteilt".

- **`captureChunking` im Konfigurationsschema.** Das Schema des Plugins steht auf
  `additionalProperties: false` — ein Schalter, der dort fehlt, wird vom Host
  abgelehnt und der Code dahinter ist nie erreichbar. Beim Schreiben der
  Dokumentation aufgefallen und nachgetragen, mitsamt Test.

### Behoben

- **Eine gewöhnliche Klassifikation verjüngte die Erinnerung.** `buildRefinePatch`
  setzte `lastDynamicsAt` auf jetzt, ohne den verstrichenen Verfall anzuwenden:
  eine 30 Tage alte Stärke von 0,8 blieb bei 30 Tagen Halbwertszeit 0,8 statt
  auf 0,4 zu fallen. Die Uhr wurde vorgestellt, die vergangene Zeit aber nie
  verrechnet. Eine Klassifikation ist keine Auffrischung; der Zeitstempel wandert
  jetzt nur noch bei echter Verstärkung. (PR #165)

- **Die automatische Emotionsverfeinerung konnte den Kernschutz entfernen.** Bei
  aktivem `flashbulbEncoding` stellte sie eine explizit ins Agent-Band gehobene
  Zeile auf `memoryClass=flashbulb` um — und `isCoreMemory` gilt nur für `core`.
  Die von Hand gesetzten Zeilen hätten ihren Schutz beim nächsten Cron-Lauf
  verlieren können. Die explizite Einstufung schlägt jetzt die automatische.
  (PR #165)

- **Jeder Schreibpfad hätte an der neuen Spalte scheitern können.** LanceDB lehnt
  einen Append ab, dem ein Feld des Tabellenschemas fehlt
  (`Append with different schema: missing=[chunkGroupId]`). Acht Stellen bauen
  Zeilen aus expliziten Feldlisten statt per Spread; `/correct` verschluckte den
  Fehler zu „internal error; details were logged". Der Standardwert sitzt deshalb
  zentral in `store(entry)`, an derselben Stelle, an der schon `epistemicStatus`
  nachgezogen wird. `safe-update` führt die Gruppe zusätzlich explizit über
  Versionsgrenzen weiter — ein bloßer Standardwert würde sie bei jeder Korrektur
  verlieren.


## [7.12.69] — 2026-09-20

### Behoben

- **Der Test zur Anbieter-Auswahl im Bestands-Backfill zog nicht nach.**
  `scripts/importance-backfill.mjs` bekam mit dem Wechsel auf DeepSeek eine
  Anbieter-Karte statt der Konstante `DEFAULT_MODEL`; die Skriptänderung ging
  versehentlich mit einem anderen Commit mit, der passende Test blieb
  uncommittet liegen. Lokal fiel das nicht auf, weil der Arbeitsbaum beide
  Hälften hatte — die CI sah nur eine und brach mit
  `does not provide an export named 'DEFAULT_MODEL'` ab. Das ausgelieferte
  Paket war nie betroffen: `tests/` steht nicht in der `files`-Whitelist.

## [7.12.68] — 2026-09-20

### Behoben

- **Die Budget-Kappung liegt jetzt hinter dem Reranking.** Die Pipeline kappte
  auf `topN`, *bevor* der Reranker lief — der durfte damit nur umsortieren,
  was die Kappung übrig ließ, und konnte eine Erinnerung von Platz 16 nicht
  mehr hereinholen, obwohl genau das seine Aufgabe ist. Gemessen an 80
  Benchmark-Fragen mit verfehltem Beleg: Kappung nach dem Reranking findet 65
  davon (81 %), Kappung davor 11 (14 %). Im vollen LOCOMO-Lauf steigt die
  Belegquote von 68,0 auf 91,3 Prozent und die Trefferquote von 46,8 auf
  60,9 — ohne andere Einbettung, anderes Modell oder größeren Kontext.

  Produktiv lief bereits die bessere Variante, weil `index.js` beim Recall
  `deferFinalCap` setzt und selbst kappt; jeder Direktaufruf der Pipeline
  bekam stillschweigend die schwächere. Die Kappung zu verschieben statt nur
  die Vorgabe umzudrehen hält den Vertrag intakt: die Funktion liefert
  weiterhin höchstens `topN`, kein Aufrufer muss etwas ändern.

### Hinzugefügt

- **`bench/` — der Messstand für LOCOMO und LongMemEval** liegt nicht mehr
  unversioniert neben dem Repo. Enthalten sind die Skripte, zwei Analysen und
  die Ergebnisdateien der aussagekräftigen Läufe; die Datensätze Dritter, die
  LanceDB-Stores und alles mit echten Erinnerungen bleiben per `.gitignore`
  draußen. `bench/` steht nicht in der `files`-Whitelist und wird nicht
  mit ausgeliefert.

## [7.12.67] — 2026-09-19

### Hinzugefügt

- **`lib/memory-chunking.js` — Bibliothek zum Aufteilen mehrteiliger
  Erinnerungen.** Eine Erinnerung wird als ein Vektor eingebettet; enthält sie
  mehrere unabhängige Aussagen, ist dieser Vektor deren Schwerpunkt und liegt
  von jeder einzelnen weiter entfernt als nötig. Gemessen am Produktivbestand:
  Median 5 Sätze je Zeile, 90. Perzentil 31, Maximum 334 Sätze in 15.000
  Zeichen — zugleich sind 99,7 % der im Benchmark gesuchten Belege vorhanden,
  aber nur 75,8 % werden gefunden. Es fehlt also nichts, es wird nur nicht
  gefunden. `planChunks` entscheidet ohne Modellaufruf, wo Struktur vorhanden
  ist (46–50 % der Zeilen), und verlangt ein Modell nur bei langem, ungegliedertem
  Text (1–6 %). **Noch nirgends verdrahtet.**
- **Deckel für Teilstücke derselben Nachricht im Recall.** Passen mehrere
  Teile einer Nachricht auf eine Frage, belegen sie sonst mehrere der Plätze
  mit zusammengehörigem Inhalt. Der Gruppenschlüssel ist `chunkGroupId`,
  ersatzweise das vorhandene `sourceTurnId`. Ohne beides bleibt alles wie
  bisher.

### Behoben

- **Eine Ladegrenze statt vier.** Die Wartungsskripte luden den Store mit
  100.000, 200.000 bzw. 500.000 Zeilen Obergrenze. LanceDB schneidet dort
  klaglos ab: Oberhalb der Grenze hätte Phase 1 die Hälfte des Bestands
  übergangen und „fertig" gemeldet. `STORE_SCAN_LIMIT` steht jetzt einmal in
  `lib/store-limits.js`; ein Test verhindert, dass eine zweite Grenze
  entsteht.

## [7.12.66] — 2026-09-19

### Geändert

- **Ein zeitlich abgesetzter Abruf verlängert jetzt auch die Behaltensdauer,
  nicht nur die momentane Stärke.** Bis hierher zerfiel eine Erinnerung nach
  einem Abruf exakt so schnell wie zuvor — man schöpfte Wasser in einen Eimer,
  ohne das Loch zu stopfen. Eine Tatsache mit 30 Tagen Halbwertszeit, alle drei
  Tage abgerufen, stand nach einem Jahr bei 0,395; eine intensiv kodierte
  Erinnerung, an die nie wieder jemand dachte, bei 0,886. Wiederholung war
  schwächer als einmalige Intensität. Der Deckel liegt beim obersten
  automatischen Band (600 Tage): bloße Wiederholung erreicht nie, was der
  Intensität oder der ausdrücklichen Entscheidung des Agenten vorbehalten ist.
  Ein Mindestabstand von einem Tag verhindert, dass eine Salve im selben
  Augenblick die Dauer aufbläst.
- **Der Zuschlag je Abruf schrumpft nicht mehr mit der Zahl der Abrufe.**
  `0.15 / (1 + log1p(retrievalCount))` ließ den ersten Abruf 0,089 beitragen
  und den hundertsten nur noch 0,027 — je öfter man sich erinnerte, desto
  weniger trug jedes Erinnern bei. Die Sättigung übernimmt die Obergrenze von
  0,99 und der Zerfall zwischen zwei Abrufen.

### Behoben

- **Der Zeitdruck-Notausgang im Recall wertet die Gedächtnisstärke mit.**
  `maybeSoftBudgetFallback` kehrte an vier von neun Stellen vor dem
  Scoring-Block zurück und rangierte dann allein nach Ähnlichkeit: eine seit
  Monaten unbenutzte Zeile stand gleichauf mit einer täglich gebrauchten. Die
  Gewichtung passiert jetzt vor dem Zuschneiden auf die Trefferzahl, damit
  schon die Auswahl stimmt und nicht nur deren Reihenfolge. Ein Merker
  verhindert die Doppelanwendung an den fünf Stellen danach.
- **Ein gemeinsamer Begriff für eine lebendige Zeile** (`isLiveRow`). Drei
  Wartungswerkzeuge hatten drei Auslegungen; `review` fiel in die Lücke.
  Folge: die Kernmarker-Nachrüstung hätte zwei Altlasten aus der
  MEMORY.md-Migration dauerhaft unsterblich gemacht, die Phase 1 aus genau
  diesem Grund hätte räumen sollen und wegen desselben Unterschieds nicht sah.

### Hinzugefügt

- **Drei Verhaltenstests als Abnahme des Vorhabens** (Frühstück von vorgestern,
  einschneidendes Ereignis über zehn Jahre, langweilige Tatsache durch
  Gebrauch) sowie ein Test über die ganze Kette aus Bedeutung, Gebrauch und
  Recall-Gewichtung.

## [7.12.65] — 2026-09-19

### Geändert

- **Das Agentenband ab 0,95 trägt jetzt den Kern-Schutz.** Bis hierher stand
  die Schwelle auf 1,0 — das Band 0,95 bis 1,00 war damit eine Verabredung
  ohne Wirkung: nur der exakte Wert 1,0 löste den Schutz aus, alles darunter
  zerfiel wie eine beliebige Zeile. Gemessen am Produktivbestand: 51 Zeilen im
  Band, alle im Gespräch gesetzt, davon 43 auf genau 0,95 mit einer
  Halbwertszeit von 30 Tagen. Bestehende Zeilen bekommen den Schutz nicht von
  selbst — dafür läuft `scripts/backfill-manual-core-markers.mjs` einmal nach.

### Behoben

- **Die Kürzung des Beurteilungs-Prompts zerteilte Zeichen jenseits von
  U+FFFF.** `slice()` zählt UTF-16-Code-Einheiten, nicht Zeichen; steht ein
  Emoji genau auf der 2000er-Grenze, blieb eine halbe Einheit stehen. Der
  Fehler war still: in JavaScript übersteht das sogar einen JSON-Rundtrip,
  erst beim Kodieren des HTTP-Körpers als UTF-8 lehnt die Gegenstelle mit 400
  ab und die Zeile bleibt unbewertet. `truncateForPrompt` schneidet nur noch
  auf Zeichengrenzen und räumt auch eine Hälfte weg, die ein Aufrufer schon
  abgetrennt hat.

### Hinzugefügt

- **`scripts/importance-backfill.mjs`** arbeitet den Bestand in Stapeln auf:
  ein `mergeInsert` je Stapel statt einer LanceDB-Version je Zeile, aus 22.000
  Versionen werden rund 45. Anbieter wählbar (`--provider deepseek|kimi`),
  Trockenlauf als Vorgabe, Wiederaufnahme eingebaut, vorheriger Zustand je
  Zeile in `updateEvidence`. Ein Wächter bricht ab, wenn doppelte IDs einen
  sicheren `mergeInsert` verhindern.

## [7.12.64] — 2026-09-19

### Geändert

- **Die Emotionskarte fragt nur noch nach den Dimensionen, die tatsächlich
  mitschwingen.** Der bisherige Prompt verlangte einen Wert je Dimension und
  bekam eine ausgefüllte Tabelle zurück: in einem A/B/A-Lauf über 60 echte
  Erinnerungen im Schnitt 3,27 belegte Dimensionen, sekundäre Werte mit Median
  0,10 und 77 % davon bei höchstens 0,2. Bedeutung und dominante Emotion
  ändern sich dadurch nicht — der Formateffekt liegt auf dem Rauschboden zweier
  identischer Läufe. Die Scheinsignale verschwinden dagegen: die Regel für eine
  „wichtige Lektion" im Recall-Boost (Vertrauen zusammen mit Furcht oder Zorn)
  traf zuvor 32–38 % aller Erinnerungen, danach 3,4 %. Gespeichert wird
  unverändert nur, was von null verschieden ist.
- **Der Encoding-Aufruf bekommt ein eigenes, konfigurierbares Tokenbudget**
  (Vorgabe 1500 statt 300). Mit 300 Tokens brach die Antwort im neuen Format
  stumm mitten im JSON ab — HTTP 200, kein Parse, Zeile blieb unbewertet. Der
  Emotions-Aufruf der dritten Stufe bleibt bei 300.

### Hinzugefügt

- **Migrationswerkzeuge für den Bestand:** `scripts/importance-metrics.mjs`
  (Kennzahlen der Importance-Verteilung), `scripts/importance-phase1-reset.mjs`
  (räumt das Agentenband) und `scripts/dedupe-memory-ids.mjs` (entfernt
  id-Duplikate aus dem inzwischen toten Legacy-Update-Pfad, mit Zeilen-Export
  vor der ersten Reparatur).

## [7.12.63] — 2026-09-19

### Geändert

- **Die Importance einer Erinnerung kommt nicht mehr aus Schlüsselwortlisten.**
  Frisch erfasste Erinnerungen tragen eine neutrale 0,5 und den neuen Status
  `importanceStatus: pending`; der stündliche `emotion-refine`-Cron klärt
  Emotion und Bedeutung danach in einem einzigen LLM-Aufruf und leitet daraus
  die Halbwertszeit ab. Anlass war eine Messung am Produktivbestand: 71 % aller
  aktiven Erinnerungen bei `main` und `bernhardine` standen auf exakt 0,70 —
  die Skala trennte nichts mehr.
- **Importance verlässt das Recall-Ranking.** Bedeutung wirkt künftig über die
  Stärke, die sie bei der Kodierung gesetzt hat, nicht als zweiter Aufschlag.
  Die Stärke war ohnehin der schärfste Term; `applyImportanceBoost` bleibt
  exportiert, wird aber nicht mehr aufgerufen.
- **Automatische Werte sind auf 0,94 gedeckelt.** Der Bereich 0,95 bis 1,00
  bleibt der ausdrücklichen Entscheidung des Agenten vorbehalten, und der
  Refine-Cron fasst Importance und Halbwertszeit einer Zeile in diesem Band
  nicht an.

### Hinzugefügt

- Spalte `importanceStatus` mit drei Zuständen: `pending` für frische Zeilen
  (stündlicher Cron), `pending_backfill` für den Bestand (nur Stapel-Skript),
  `final`. Die Trennung verhindert, dass der Cron rund 23.000 Bestandszeilen
  einzeln abarbeitet und dabei je Zeile eine LanceDB-Version erzeugt.
- `lib/encoding-llm.js` mit `classifyEncoding` und `buildRefinePatch`. Eine
  fehlgeschlagene oder unparsbare Modellantwort liefert `{ ok: false }` und
  schreibt nichts — eine ungeklärte Zeile bleibt ungeklärt und wird später
  erneut versucht, statt mit einem geratenen Wert zu landen.
- Konfigurationsflag `memoryDynamics.flashbulbEncoding`, **Standard aus**.
  Angeschaltet hebt es die Blitzlicht-Halbwertszeit von 90 auf 3.650 Tage und
  aktiviert den Blitzlicht-Pfad im Refine-Cron. Vorgesehen für Phase 3, nachdem
  ein Pilotlauf die Schwelle gegen eine echte Importance-Verteilung kalibriert
  hat.

### Behoben

- `importanceStatus` überlebt beide Aktualisierungspfade in `lib/safe-update.js`
  (versioniert und Metadaten-only). Ohne das hätte eine Aktualisierung den
  Wartezustand still auf `final` gesetzt und die Zeile wäre nie bewertet
  worden — und ein vom Agenten gesetzter Wert wäre binnen einer Stunde vom Cron
  überschrieben worden.
- `lib/encoding-llm.js` benutzt die kanonische Acht-Dimensionen-Liste aus
  `lib/emotion.js`. Zuvor fehlte `disgust`: Das Modell bekam die Dimension nie
  angeboten, und antwortete es trotzdem so, entstand `neutral` mit leerer
  Valenz bei echter Intensität — ein falscher Endzustand, einmal geschrieben.
- Eine Zeile, deren Text das Modell dauerhaft ablehnt, blockiert die
  Warteschlange nicht mehr. Nur ein toter LLM-Pfad zählt auf den
  Abbruchzähler; eine unparsbare Antwort wird getrennt gezählt und übersprungen.
- Die Importance-Klärung hängt nicht mehr am Schalter `emotion.t3.enabled`.
  Fehlt jede LLM-Route, meldet der Job das mit Warnung und der Zahl der
  wartenden Zeilen, statt still einzufrieren.
- `lib/importance-status.js` und `lib/encoding-llm.js` stehen im Deploy-Manifest
  (`DEPLOY_FILES`). Ohne den Eintrag hätte der ExecStartPre-Repair sie nicht in
  die Live-Extension kopiert und der Gateway wäre am fehlenden Modul nicht
  gestartet.

### Nicht enthalten

Die Migration des Bestands. `MANUAL_CORE_IMPORTANCE` bleibt bei 1,0, die rund
23.000 vorhandenen Zeilen behalten ihre Werte und ihren Status `final`. Phase 1
(Agentenband räumen), die Absenkung der Kernschwelle und der Backfill in
Stapeln folgen als eigene Schritte, in dieser Reihenfolge.


## [7.12.62] — 2026-09-18

### Behoben

- **Marker-Erkennung in `memory-fact-quality` trifft nur noch ganze Wörter.**
  `containsPhrase()` baute die Regex ohne Wortgrenzen, deshalb lösten die
  deutschen Marker „nie" und „immer" als Teilstring in gewöhnlichen Wörtern aus:
  „Knie", „Zimmer", „Ingenieur", „Schimmer" oder der Name „Melanie" galten als
  ausdrückliche Merk-Anweisung. `normalizeImportanceScore()` hob solche
  Erinnerungen damit auf den Boden 0,70 — genau die Schwelle, ab der
  `shouldPromoteMemory()` nach KNOWLEDGE.md befördert. Die Grenzen sind als
  Lookarounds auf `\p{L}`/`\p{N}` gesetzt, weil `\b` Umlaute nicht als
  Wortzeichen behandelt. Betrifft `DURABLE_MARKERS` und `TEMPORAL_MARKERS` an
  allen fünf Aufrufstellen. Bestehende Zeilen behalten ihre falsch gesetzte
  Importance; der Fix wirkt auf neu erfasste Erinnerungen.

  Gefunden wurde der Fehler beim Lesen des Scorings während eines
  LOCOMO-Laufs. Er erklärt dessen Ergebnis allerdings **nicht**: ein
  vollständiger Neu-Ingest mit beiden Benchmarks nach dem Fix bewegt die Zahlen
  nicht (LOCOMO 49,9 % statt 50,3 %, LongMemEval 83,8 % statt 85,2 %,
  Evidenz-Trefferquote 61,9 % statt 62,3 % — alles im Rauschen). Beide
  Datensätze sind englisch; nur 1,3 % ihrer Turns konnten den Teilstring-Treffer
  überhaupt auslösen. Für den deutschsprachigen Betrieb ist der Fix erheblich,
  für die Benchmark-Zahlen ist er es nicht. Deren Einbruch geht auf
  `importanceBoost` zurück, das auf Rohdialog-Korpora nach einem Wert umreiht,
  der dort nicht zwischen Evidenz und Beiwerk trennt.

## [7.12.61] — 2026-09-17

### Behoben

- **Unbekannte Kartenzahlen sind nicht mehr Null (#155).** Schlug die Zählung
  einer Partition fehl, wurde sie im Dashboard als gemessene 0 angezeigt, und
  eine erfolgreiche Teilsumme konnte den Fehlschlag in einem anderen Namespace
  verdecken. `cards.byPrimaryAgent[].cards` darf jetzt `null` sein und steht
  für „unbekannt“; die Seite zeigt dort „Unavailable“ und behält die
  Agenten-Kennung. Eine erfolgreich aufgezählte, leere Partition bleibt eine
  echte 0. Die übrigen Zählgruppen behalten ihren Zahlen-Vertrag.

- **Neo-Journale verlieren keine Datensätze mehr hinter Leerzeilen.** Der
  Tail-Reader versprach die letzten nicht-leeren Zeilen, zählte aber rohe
  Zeilenumbrüche. Ein Block Leerzeilen am Dateiende verbrauchte damit das
  gesamte Budget, und die Funktion gab keine Datensätze zurück — zusammen mit
  `capJsonl`, das dieses Ergebnis zurückschreibt, konnte das Datensätze
  löschen. Jetzt werden vollständige, nicht-leere Segmente über Chunk-Grenzen
  hinweg gezählt; bei erkannter Verkürzung während des Lesens bricht der
  Reader sichtbar ab statt ein unvollständiges Ende zu liefern.

- **Optionale Inferenz-Abhängigkeiten gepatcht (#150).** `sharp` 0.35.3 → 0.35.4
  samt Plattformartefakten und `adm-zip` 0.6.0 → 0.6.1 über die bestehenden
  overrides. Transformers bleibt bei 4.2.0, ONNX Runtime unverändert.
  `npm audit` meldet inklusive der optionalen Pakete keine Funde mehr.

## [7.12.60] — 2026-09-17

### Geändert

- **Dashboard: „Cards by primary agent“ statt „Cards by user“.** Die Karte
  „Cards by user“ zählte nur die per `/share <id> --user` geteilten
  Partitionen und stand deshalb dauerhaft auf 0, obwohl Bernd, Bernhardine
  und Heisenberg laufend Karten schreiben — die liegen in der privaten
  Partition des Agenten. An ihrer Stelle listet die Seite jetzt die privaten
  Kartenzahlen der Hauptagenten. Hauptagent ist jeder Agent mit eigener
  Kanal-Bindung (`bindings` in der Host-Config), live gelesen; Subagenten
  erscheinen nicht. Der Health-Snapshot trägt dafür `cards.byPrimaryAgent`;
  ältere Snapshots ohne das Feld ergeben eine leere Liste.

### Behoben

- **REM-Laufzeittest an 7.12.59 angepasst.** Die Test-Attrappe antwortete auf
  `dream-narrative` mit `{}`; seit 7.12.59 bleibt eine Woche ohne Traum offen
  und schreibt keine Muster, der Test erwartete sie trotzdem. Die Attrappe
  liefert jetzt einen Traumtext. `package-lock.json` trägt wieder die
  Paketversion (stand seit 7.12.56).

## [7.12.59] — 2026-09-13

### Behoben

- **LanceDB-Kompaktierung setzt sich gegen laufende Schreiber durch.** Die
  nächtliche `optimizeTable` verlor jede Nacht mit „Rewrite transaction was
  preempted by concurrent transaction Update" — drei Versuche im Abstand von
  drei Sekunden reichten nicht gegen Emotions-, Dynamik- und Zähler-Updates.
  Bernds Tabelle stand am 13.09. bei 1522 Fragmenten und 1203 Versionen
  (1,2 GB), Bernhardines bei 1206 / 1099 (1,4 GB). Jedes `getById`/`update`
  lief über alle Fragmente; die Antwort-Ausgangs-Dynamik nach einem Turn
  brauchte 15 bis 143 Sekunden auf dem Hauptthread und blockierte den
  Gateway. Jetzt zwölf Versuche mit wachsendem Abstand (3 s bis 60 s),
  innerhalb des bestehenden Zeitbudgets; `maxAttempts` und `retryDelayMs`
  bleiben per Option übersteuerbar.

- **REM-Dream markiert eine Woche nur als erledigt, wenn ein Traum entstand.**
  Lieferte das Narrativ-Modell nichts (Zeitüberschreitung, 403), wurde der
  Lauf trotzdem als abgeschlossen festgeschrieben; jede weitere Nacht meldete
  „already_processed", und `DREAMS.md` blieb seit dem 04.09. unverändert.
  Jetzt bleibt der Lauf offen und wird in der nächsten Nacht wiederholt;
  Muster werden erst zusammen mit dem Narrativ angehängt, damit die
  Wiederholung sie nicht doppelt. Ist das Narrativ per Konfiguration
  abgeschaltet, schließt der Lauf wie bisher.

- **Feature-Crons: Rückfall auf den Hauptagenten, wenn kein Agent gebunden
  ist.** Eine Installation ohne Kanalbindungen bekam stillschweigend keine
  Feature-Crons. Der Rückfall greift nur ohne gebundenen Agenten und nur auf
  einen, der sich als Hauptagent ausweist — nie auf einen Subagenten.

## [7.12.58] — 2026-09-13

### Hinzugefügt

- **`llmRouter.defaultModel`: ein gemeinsames Modell für die Hintergrundarbeit.**
  Ein Teil der Features bekommt im Code fest eine leere Konfiguration und kann
  deshalb gar kein eigenes Modell tragen — Episodenextraktion, Traumdeutung,
  Gesprächsanalyse, Verdichtung, Konfliktauflösung und einige mehr. Sie folgten
  damit zwangsläufig dem Hauptmodell des Agenten und verbrauchten dessen
  Kontingent für Arbeit, die nichts vom laufenden Gespräch braucht. Gemessen am
  12.09.2026 waren das allein für die Episodenextraktion 105 Aufrufe an einem
  Tag auf dem größten verfügbaren Modell.

  Der neue Schlüssel setzt einen gemeinsamen Boden. Ein feature-eigenes Modell
  hat weiterhin Vorrang, und Features mit eigenem Transport bleiben unberührt:
  dort wäre ein fremdes Modell am fremden Endpunkt sinnlos. Die Route bleibt
  `openclaw-override`, Anmeldung und Transport also beim Host.

## [7.12.57] — 2026-09-12

### Behoben

- **Nachgedanken kommen wieder zustande.** Die Kandidatensuche prüfte
  ausschließlich den jüngsten Eintrag des Antwort-Ausgangs-Protokolls und nur
  in einem Fenster von 30 bis 120 Minuten. Beides zusammen ließ den Job
  praktisch nie auslösen: ein einzelner Heartbeat- oder Diagnose-Turn schob
  sich als jüngster Eintrag davor und verdeckte jeden offenen Gesprächsfaden,
  der kurz davor lag, und lag das letzte Gespräch mehr als zwei Stunden
  zurück, fiel es ganz heraus. Gemessen an 14 Tagen Echtdaten scheiterten 26
  von 36 Läufen allein am Alter des jüngsten Eintrags; die letzte tatsächlich
  verschickte Nachricht stammte vom 20. Juli 2026.

  Die Suche betrachtet jetzt alle Einträge im Fenster und nimmt den jüngsten
  offenen darunter. Das Fenster reicht bis 180 Minuten. Gegen dieselben
  Echtdaten gemessen steigt die Zahl der Tage mit einem Kandidaten von zwei
  auf vier von vierzehn — bei unverändertem Tageslimit von einer Nachricht.

### Geändert

- **`corrected` zählt als offener Gesprächsfaden.** Eine Korrektur durch den
  Nutzer ist der natürlichste Anlass für ein „mir ist dazu noch eingefallen".
  Bisher galten nur `asked_details` und `ignored_or_topic_shifted`.

## [7.12.56] — 2026-09-12

### Behoben

- **Der offene Episodenzustand überlebt eine bekannte letzte Spanne.** Endete
  ein Turn auf einer Spanne, deren Turns schon episodiert sind, baute die
  Extraktion den Zustand trotzdem aus einer frisch erzeugten Episode auf —
  mit einer Kennung, die nie in den Vault geschrieben wurde. Die nächste
  Fortsetzung hätte an eine nicht existierende Episode angehängt. Jetzt bleibt
  der vom Aufrufer gespeicherte Zustand erhalten, auch bei gemischten Gruppen
  aus neuen und bekannten Turns.
- **Die Fehlerdiagnose fasst auch Name und Code nur noch redigiert an.** Beide
  sind wie die Meldung Freitext. Gelesen werden sie über den
  Eigenschafts-Deskriptor, ein feindseliger Getter kann also weder Code
  ausführen noch die Einordnung verfälschen. `normalizedErrorClass` und die
  Diagnose scheitern nicht mehr an solchen Objekten; der native `AbortError`
  bleibt über den eingebauten Getter erkennbar.


## [7.12.55] — 2026-09-12

### Behoben

- **Bereits episodierte Spannen kosteten je einen Modellaufruf.** Die
  Episodenerstellung ließ das Modell jede Spanne ausarbeiten und verwarf erst
  danach die, deren Turns schon in einer Episode stehen. Nach einem Turn von
  Bernhardine standen so 15 Anreicherungen für 16 anschließend verworfene
  Spannen im Log — samt der Fehlschläge, die sie auslösten. Der Abgleich
  läuft jetzt vor der Anreicherung (`episodedTurnIds`), der Bericht zählt
  `skippedEpisodedSpans`.

### Hinzugefügt

- **Schaltbare Fehlerdiagnose der Modellrouten.** `llmRouter.errorDiagnostics`
  (Standard aus) schreibt die redigierte Meldung eines gescheiterten
  Modellaufrufs nach `<baseDbPath>/llm-router-errors.log`, mit Name und Code.
  Im normalen Log steht sie weiterhin nie, weil sie Bruchstücke des Prompts
  enthalten kann. Gedacht für genau den Fall, der die Kategorie allein nicht
  aufklärt; nach der Klärung wieder ausschalten.

## [7.12.54] — 2026-09-12

### Geändert

- **Fehlschläge der Modellroute sind jetzt einzuordnen.** Die Warnung nannte
  nur das Etikett `transport-failed`; am 12.09. standen 30 solcher Zeilen im
  Log, ohne jeden Hinweis auf die Ursache. Die Meldung des Fremdsystems darf
  bewusst nicht ins Log, weil sie Prompt-Inhalte oder Zugangsdaten tragen kann
  (ein Test hält das fest). Die Warnung trägt deshalb jetzt eine feste
  Kategorie (`errorHint`: aborted, timeout, rate-limited, quota, auth, busy,
  denied, unavailable, network, server-error, request-rejected, other) und,
  falls vorhanden, den Fehlercode des Hosts wie `LLM_COMPLETION_ABORTED` —
  beides ohne den Text selbst.


## [7.12.53] — 2026-09-12

### Behoben

- **„Freigabe abschließen" bewirkte nichts.** Eine Abkürzung in
  `activateSkillProposal` fängt den Fall ab, dass der Lebenszyklus-Hook
  während des laufenden `apply`-Aufrufs schon synchronisiert hat. Sie griff
  aber auch für `activation_partial`, sodass jeder zweite Versuch zurückkehrte,
  bevor die Belegschleife lief: weder der Knopf im Dashboard noch ein erneutes
  `/plur1bus skills approve` konnten einen unvollständigen Datensatz je fertig
  machen. Nur ein vollständig aktiver Datensatz nimmt die Abkürzung jetzt.


## [7.12.52] — 2026-09-12

### Behoben

- **Automatisch angewandte Skills blieben auf `activation_partial` stehen.**
  Der erste Nachtlauf wandte 15 Skills an, aber keine einzige Belegkette wurde
  fertig bestätigt. Zwei Ursachen:
  - **Stufenregel:** Beim Auto-Apply handelt der Miner als
    `system:skill-workshop`, und diese Stufe darf eine Erinnerung nur nach
    `corroborated` heben. Der Zwischenschritt `""` → `observed` ist für sie
    illegal, wurde aber trotzdem versucht („illegal transition untrusted ->
    observed"). `nextEvidenceStatus` kennt jetzt die Stufe und überspringt,
    was sie nicht darf; eine gemerkte Absicht aus einem früheren Versuch gilt
    nur, wenn die jetzige Stufe sie auch ausführen kann.
  - **Dokument-Fakten mit Hash-ID:** Deren IDs sind keine UUIDs, die
    Speicherschicht weist sie ab („Invalid memory ID format", 162 Logzeilen in
    einer Nacht). Sie gelten jetzt als übersprungen statt als Fehlschlag; bei
    `multi-provider-web-search-routing` betraf das alle 37 Belege.


### Geändert

- **Tests räumen ihre temporären Verzeichnisse auf.** 762 Aufrufstellen in 232
  Testdateien legten ihr Arbeitsverzeichnis direkt per `mkdtempSync` an und
  löschten es bestenfalls im Erfolgsfall; ein voller Lauf hinterließ 444
  Verzeichnisse, auf dem Entwicklungsrechner hatten sich rund 33 000 Reste mit
  4 GB angesammelt. Alle gehen jetzt über `tests/helpers/temp-dir.js`, das je
  Testprozess einen `exit`-Hook setzt und damit auch nach Fehlschlag, Abbruch
  oder Ausnahme aufräumt. Ein Wächter-Test schlägt an, sobald eine Testdatei
  wieder selbst ein temporäres Verzeichnis anlegt. Nachgemessen: 444 → 0
  zurückgelassene Verzeichnisse je Suite-Lauf.


## [7.12.51] — 2026-09-12

### Behoben

- **Freigabe brach mit „unexpected target" ab.** Der Workshop legt einen
  angewandten Skill in seinem eigenen Verzeichnis ab
  (`agents/<id>/agent/workshop-skills/<name>/SKILL.md`); PLUR1BUS verglich
  diesen Pfad mit einem selbst geratenen im Ledger-Verzeichnis und verwarf die
  Freigabe, obwohl der Skill bereits angewandt war. Geprüft wird jetzt die
  Form des Host-Pfads (`<…>/(workshop-skills|skills)/<name>/SKILL.md`),
  übernommen wird er. Hat der Workshop schon angewandt und liefert keinen
  Pfad, wird er aus dem Agentenverzeichnis aufgelöst.
- **`safeWarn is not defined`.** Der Hook, der den Workshop-Lebenszyklus ins
  Ledger zurückschreibt, brach in seinem eigenen Fehlerpfad ab; `index.js`
  benutzte `safeWarn` an zwei Stellen, ohne es zu importieren. Dadurch blieb
  auch der zweite Weg zur Synchronisierung stehen.


## [7.12.50] — 2026-09-12

### Geändert

- **Skill-Miner läuft nächtlich statt wöchentlich.** Cron täglich 05:00 (je
  Agent +15 min), Sperre 20 Stunden statt einer Woche. Grund: Jeder Lauf ist
  bei `maxPerRun` gedeckelt und endete zuletzt genau dort (main 1615
  gescannte Erinnerungen, Bernhardine 1430, je 5 Vorschläge), der Rückstau
  qualifizierter Cluster brauchte wöchentlich Wochen. Mit Auto-Apply sperrt
  jeder angewandte Skill seinen Namen, der Miner rückt also jede Nacht zum
  nächsten Cluster vor.

### Hinzugefügt

- **Fingerabdruck-Memo für Cluster.** Eine Evidenzmenge, die schon einmal
  nichts ergeben hat (zu geringe Konfidenz, gesperrter Name), kostet in den
  Folgenächten keinen Modellaufruf mehr. Der Fingerabdruck ist die exakte
  Menge der Erinnerungs-IDs: Kommt eine Erinnerung hinzu, wird der Cluster
  erneut geprüft. Höchstens 300 Einträge je Partition in `run-state.json`,
  Zähler `skippedKnownCluster` im Bericht.


## [7.12.49] — 2026-09-12

### Hinzugefügt

- **Nutzen-Sätze nachtragen.** `/plur1bus internal skill-benefit-backfill [n]`
  holt für jeden offenen oder aktiven Vorschlag ohne `benefit` genau einen
  Satz vom Modell und schreibt ihn ins Ledger der ACL-Partition (Standard
  höchstens 25 je Lauf). Der Workshop-Entwurf bleibt unangetastet, sein Text
  hängt am Revisions-Hash, den die Freigabe prüft. Die Vorschlagsfelder gehen
  als Daten in den Prompt, nicht als Anweisungen.

### Geändert

- **Skill-Miner läuft sonntags um 05:00 statt 03:00.** Er bewertet genau die
  Erinnerungen, die das nächtliche Speicher-Management vorher anfasst:
  Konsolidierung 04:00–04:30, Persona-Evolution 04:15–04:25, GC 04:45,
  auto-accept-stale 04:50–04:54. Vorher lag der Standard davor, auf dieser
  Installation lag er auf 06:00.


## [7.12.48] — 2026-09-12

### Hinzugefügt

- **Auto-Apply geminter Skills.** `skillMiner.autoApply` (`host` | `on` |
  `off`, Default `host`). `host` folgt dem Selbstlern-Modus des Hosts
  (`skills.workshop.autonomous.mode`, ungesetzt = `auto`). Ein frisch
  geminter Entwurf wird dann sofort über denselben Weg angewandt wie eine
  manuelle Freigabe: Workshop-Entwurf prüfen, hash-gebunden anwenden,
  Belegerinnerungen auf `corroborated` heben (Akteur
  `plur1bus-skill-miner`, Stufe `system:skill-workshop`). Scheitert das,
  bleibt der Vorschlag offen. Neue Zähler `autoApplied`/`autoApplyFailed`
  im Bericht. Wie bei der Persona-Evolution sichern Schranken statt eines
  Freigabe-Tors: Evidenz-Score, Konfidenz, höchstens fünf je Lauf.
- **„Mined Skills" im PLUR1BUS-Reiter.** Offene und aktive geminte Skills je
  Workspace und Agent, mit Kategorie, Beleglage, Konfidenz, Fundtag,
  Beschreibung, Nutzen und der vollständigen Anleitung. Mit
  `controlUi.writeActions: "all"`: Approve, Decline und Withdraw. Withdraw
  entfernt das Workshop-Verzeichnis eines angewandten Skills (der Workshop
  bietet dafür keinen RPC) und sperrt den Namen. Alle Kartentexte sind
  Modellausgabe und werden gekürzt und escaped.
- **Nutzen je Skill.** Der Extraktor liefert ein Feld `benefit` (ein Satz),
  das in Dashboard und SKILL.md erscheint. Ältere Vorschläge ohne das Feld
  bleiben gültig.

### Behoben

- **Skill-Vorschläge waren im Chat unsichtbar.** Das Ledger liegt je
  ACL-Partition unter dem Neo-Store; `/plur1bus skills review|approve|
  reject|show` und der wöchentliche Hinweis lasen den Agenten-Workspace, wo
  nie ein Ledger lag. Live lagen 22 offene Vorschläge (main 10,
  bernhardine 10, heisenberg 2), die keiner je gesehen hat. Chat, Hinweis
  und Dashboard lesen jetzt dieselben Partitionsverzeichnisse wie der Miner.
- **Skill-Miner lief nur alle zwei Wochen.** Die Wochensperre zählte exakt
  sieben Tage ab dem Ende des letzten Laufs (06.09. 06:03 für den
  06:00-Cron). Der nächste Sonntag lag damit wenige Minuten davor und wurde
  übersprungen; am 30.08. fehlt jeder Lauf. Die Sperre läuft jetzt sechs
  Stunden vor Ablauf der Woche aus (`SKILL_MINER_RATE_LIMIT_MS`).
- **Tägliche Konsolidierung fiel jede zweite Nacht aus.** Dieselbe Falle mit
  24 Stunden: Der Lauf endet 21 bis 37 Sekunden nach dem Slot, der nächste
  Nachtlauf war um eine Minute gesperrt (bernhardine 10.09. 04:15, main
  11.09. 04:00, „rate limited — 1min remaining"). Die Sperre fängt jetzt nur
  noch doppelte Auslöser binnen zwölf Stunden ab
  (`DAILY_CONSOLIDATION_RATE_LIMIT_MS`); ein zweiter Lauf wäre harmlos, der
  Batch-Decay rechnet ab `lastDynamicsAt`.

### Sicherheit

- **Withdraw löscht keine handgeschriebenen Skills.** Liegt ein aktivierter
  Skill im Workspace-Verzeichnis `skills/`, wird er nur entfernt, wenn seine
  SKILL.md die Herkunftszeile des Skill-Miners trägt. Sonst meldet die
  Aktion `foreign_skill` und lässt Datei und Vorschlag unverändert.


## [7.12.47] — 2026-09-11

### Geändert

- **Decay als ein Update-Statement statt je Zeile.** Bis 7.12.46 lief die
  Vergessenskurve Zeile für Zeile (ein LanceDB-Commit je Zeile, live 0,6 bis
  1,5 s), mit Deckel und Zeitbudget schaffte Bernd rund 80 Zeilen je Nacht;
  ein Durchgang über 9385 Zeilen hätte vier Monate gedauert. Jetzt rechnet
  LanceDB dieselbe Kurve S = S0 · 0,5^(elapsed/halfLife) per
  `update({ where, valuesSql })` für die ganze Partition in zwei Statements
  (`applyDailyDecayBatch`: erst die Stärke, dann der Zeitstempel — Lance
  wertet mehrere Zuweisungen eines Statements in unbestimmter Reihenfolge
  aus; ohne CASE/SIGN/NULLIF, die Lance nicht kennt bzw. an gemischten
  Typen scheitern: GREATEST(0, elapsed) lässt Zeitstempel in der Zukunft
  unverändert). Ausgeschlossen wie bisher: fremde Partition,
  nicht-aktive, Kern-Erinnerungen (memoryClass core, neverForget) und
  Nicht-UUID-IDs (Dokument-Fakten). Ergebnis `mode: "batch"`, `decayed` =
  betroffene Zeilen, `ms`. Schlägt der Batch fehl, läuft der Zeilenpfad mit
  Cursor wie in 7.12.46; `dailyConsolidation.decayMode: "rows"` erzwingt ihn.
  Auf einer echten LanceDB-Tabelle gegen die JS-Kurve getestet (Abweichung
  < 1e-6).
- **ACL-Guard liest für Update und Delete nur noch die ACL-Spalten** (id,
  scope, agentId, storedBy, workspaceId, workspaceKey, ownerUserId, status)
  statt jeder betroffenen Zeile samt Text und 3072-dim Vektor.

## [7.12.46] — 2026-09-11

### Behoben

- **Der nächtliche Decay verarbeitete jede Nacht dieselben ersten 50
  Zeilen.** Der Cursor lag nur in `<workspace>/run-state.json`, und die
  gibt es für partitionsgebundene Läufe nicht (`statePath` null bei
  geschützter Partition seit der Ownership-Erkennung): heisenberg meldete am
  10. und 11.09. denselben `nextCursorId`, die Datei-Cursor stammten vom
  14.08. Der Cursor wohnt jetzt im Hook-Record des partitionseigenen
  Neo-Stores (`daily-consolidation.dynamicsDecay[<agent>:<workspace>]`), die
  Datei bleibt Rückfall und wird mitgeschrieben.
- **Decay-Deckel 300 statt 50 Zeilen, mit Zeitbudget von zwei Minuten**
  (`dynamicsDecayDeadlineMs`); nach Ablauf bleibt der Cursor auf der letzten
  Zeile, Ergebnis nennt `deadlineHit`. Bei 9385 Zeilen (main) hätte der alte
  Deckel 188 Nächte für einen Durchgang gebraucht.
- Optimize-Zusammenfassung nennt jetzt `attempts` (Anläufe bei
  Commit-Konflikt, 7.12.45).

## [7.12.45] — 2026-09-11

### Behoben

- **Nächtlicher Decay blieb bei main und bernhardine bei 0 (`errors=1`).**
  Die 7.12.29-Diagnose nannte die Zeile: agent-private, vom Agenten selbst
  gespeichert, aber mit gesetztem `workspaceKey` (Altzeilen aus Juli 2026:
  main 7 von 9385, bernhardine 21 von 12034; heisenberg keine, dort lief der
  Decay). Der Partitions-Guard verglich `workspaceIdentity` und
  `ownerUserId` für ALLE Scopes, obwohl der Partitionsschlüssel
  `agent-private:<agent>` keinen Workspace kennt — die erste Altzeile warf,
  die ganze Seite fiel weg. Der Vergleich folgt jetzt dem Schlüssel:
  agent-private nur Agent, workspace nur Workspace-Identität, user Agent +
  Owner. Keine Datenänderung nötig.
- **LanceDB-Optimize scheiterte an gleichzeitigen Updates** („Retryable
  commit conflict … Please retry", 11.09. bernhardine und heisenberg).
  `optimizeTable` versucht es jetzt bis zu dreimal mit 3 s Pause innerhalb
  des Zeitbudgets und meldet `attempts`; andere Fehler werden nicht
  wiederholt.

## [7.12.44] — 2026-09-11

### Behoben

- **Episoden zeigten auf Turn-IDs, die es im Journal nie gab.** `agent_end`
  in index.js baute die Turn-Events (Episoden, Träume, Watermark) mit rohem
  `ctx.workspaceKey` und der Host-`sessionId`, der Neo-Worker sein Journal mit
  normiertem Workspace-Schlüssel und stabilem Sitzungsschlüssel — dieselbe
  Nachricht hatte zwei IDs. Folge: `memoryIds` der Karten („Enthaltene
  Erinnerungen") verwiesen ins Leere (Bernd 10.09.2026: 0 von 112 IDs der
  letzten zehn Episoden im Journal), und `episodes-rebuild` fand keine Turns.
  Jetzt liefert `turnIdentityParams` (neo-arch.js) beiden Seiten dieselbe
  Basis; neue Karten verlinken auf echte Journal-Turns.
- `episodes-rebuild` findet Turns älterer Karten über das Zeitfenster der
  Episode (±2 s um Start/Ende), wenn die IDs nicht passen; Ergebnis nennt
  `byWindow`. Beim Neubau bekommen die Karten die Journal-IDs.

## [7.12.43] — 2026-09-10

### Geändert

- **Episoden-Karten: per Stimme erkannte Mitsprecher sind Teilnehmer.**
  Bernds Fußnote vom 10.09.2026 23:3x: Eva und Erik hatten über Christians
  Telegram-Konto gesprochen, standen aber unter `mentioned`. Die STT-Brücke
  stellt per Stimmprofil erkannte Sprecher als `Name: …` vor den Transkript-
  Text; diese Namen landen jetzt in `participants` und im neuen Feld
  `voice_speakers`, das Modell bekommt sie als Mitsprecher genannt und
  führt sie nicht mehr unter `people`. Unerkannte Stimmen (`Sprecher 1`)
  und Überschriften vor Doppelpunkten („Stimmung:", „Hinweis:") zählen nicht.
  Wer sich nur mit Namen vorstellt, ohne Stimmprofil, bleibt „erwähnt".
- **Nachmigration älterer Karten:** `/plur1bus internal episodes-rebuild
  [--days N] [--dry-run]` (Operator-Pfad `openclaw plur1bus-command`) baut
  jede Episode der letzten N Tage (Default 1) aus ihren Turns im Journal neu
  (gleiche `episode_id`, Fassung +1, Modell-Anreicherung), ersetzt die Karte
  (nur Dateien mit genau dieser einen Episode, sonst Anhang) und hängt den
  Datensatz mit derselben id an; die offene Episode behält ihren Zustand.

## [7.12.42] — 2026-09-10

### Geändert

- **Episoden-Karten: Erwähnte Personen getrennt von Sprechern, Emotion aus
  dem Gespräch.** Bernds Feintuning-Befund vom 10.09.2026 22:1x:
  - `participants` sind nur noch die, die gesprochen haben; Personen, ÜBER die
    gesprochen wurde, stehen im neuen Feld `mentioned` (Karte und
    Neo-Datensatz). Der episodische Recall wertet `mentioned` schwächer als
    `participants`, damit „wann war X dabei?" keine Karten trifft, in denen X
    nur Thema war.
  - Die Emotion der Karte kommt jetzt vom Modell, das das Gespräch gelesen
    hat (`emotion` + neue Stärke `emotionIntensity` niedrig/mittel/hoch →
    0,3/0,55/0,8). Der Prompt fragt nach der Stimmung, „wie sie im Gespräch
    spürbar ist — auch bei sachlichem Thema, wenn es jemanden berührt";
    `neutral` nur, wenn keine Gefühlsregung erkennbar ist. Die EmotionEngine
    beschreibt den inneren Zustand des Agenten und lieferte „sadness 0,76"
    für einen sachlichen Testabend; sie bleibt nur Rückfall ohne Modell.
  - Unverändert: Episoden fassen bis zu 50 Turns binnen 30-Minuten-Pausen;
    Bernds 50-Turn-Karte entstand aus dem Testschub mit Dutzenden kurzen
    Nachrichten.

## [7.12.41] — 2026-09-10

### Behoben

- **Zeitfilter des Recalls leerte die Erinnerungen bei „bis heute".** Bernd,
  10.09.2026 21:42: „…ich habe bis heute keine Antwort erhalten" — der
  Zeitparser erkannte „heute", filterte auf den heutigen Tag und warf alle
  39 Treffer weg (`temporal filter applied (39 → 0)`, null injizierte
  Erinnerungen für eine Frage nach einer alten E-Mail). Zwei Änderungen:
  - Dauer-Angaben „bis heute", „bis jetzt", „bis dato", „until today/now",
    „so far", „to date" gelten nicht mehr als Tagesfenster; echte Fristen
    mit Tageszeit oder Uhrzeit („bis heute Abend", „bis heute 18 Uhr") und
    „heute"/„gestern" allein bleiben erhalten (`lib/temporal-parser.js`,
    `stripDurationPhrases`).
  - Sicherheitsnetz: Entfernt ein Zeitfenster (auch ein aufgelöster Anker)
    ALLE Treffer, bleiben die ungefilterten stehen; Logzeile
    `temporal filter would remove all N results — kept unfiltered`
    (`applyTemporalFilterSafe` in `lib/temporal-filter.js`). Teilfilterung
    verhält sich wie bisher, inklusive Trace-Ablehnungen.

## [7.12.40] — 2026-09-10

### Behoben

- **Episoden-Karten mit brauchbaren Metadaten.** Bernds Befund vom
  10.09.2026 21:07: `participants` waren Wortfragmente („Endlich, Aber,
  Test, Kumpel"), `topics` Rauschwörter („nicht, visible, thinking",
  Zahlen-IDs), die Emotion wirkte willkürlich, Titel und Zusammenfassung
  hießen immer „Gespräch vom …" / „2 Turns, 0 Min". Ursachen und Fixes:
  - Teilnehmer kamen aus einem Regex auf großgeschriebene Wörter. Jetzt aus
    den Sprecherrollen mit Namen aus `USER.md` (`**Name:**`) und
    `IDENTITY.md` (`**Name:**`), gecacht nach mtime, Rückfall „Nutzer"/Agent-ID;
    dazu Personen, die das Modell im Gespräch erkennt (`people`, max. 5).
  - Themen: Platzhalter (`[Audio transcript …]`, `[media attached …]`), URLs,
    Markup, Zahlen und Rauschwörter werden gestrichen; im Original
    großgeschriebene, nicht satzinitiale Wörter (deutsche Nomen) zählen
    dreifach. Mit Modell ersetzen dessen `topics` (3–5 Nomen/Phrasen) die
    Heuristik.
  - Emotion: Turn-Events tragen keine Valenz, die Mittelung lieferte immer
    Null bzw. Restwerte. Quelle ist jetzt der Stimmungs-Snapshot der
    EmotionEngine beim `agent_end`; dominant nur bei Intensität mittel/hoch,
    sonst `neutral`; Intensität = stärkste Dimension. Meldet die Engine
    nichts Nennenswertes, gilt die vom Modell benannte Gesprächs-Emotion.
  - Die LLM-Anreicherung feuerte nie: Schwelle 5 Turns, aber jeder
    `agent_end` liefert nur die 2–4 neuen Turns; zudem scheiterte
    `JSON.parse` still an Code-Zäunen. Jetzt ab 2 Turns, 600 Zeichen je
    Turn (Deckel 6000), Sprecher namentlich im Prompt, Antwort auch mit
    ```` ```json ```` oder Vorspann geparst, Felder validiert (Arc, Längen,
    Duplikate, keine Zahlen als Personen). Eine Modellantwort je `agent_end`
    auf der Route `episode-extraction`, gedeckelt durch das LLM-Timeout.
  - Karte: Zusammenfassung ersetzt den Platzhalter „Exploratives Gespräch
    ohne klaren Arc"; `location` folgt dem Session-Key (`dm`, `group`, …)
    statt dem ACL-Scope. Dateiname folgt dem Titel, also eine Datei je
    Episode statt einer Sammeldatei je Tag.
  - Der Episoden-Commit lief zweimal (19:32, 21:07) in
    `Neo workspace writer backpressure: lock deadline exceeded`, weil der
    5-s-Sync-Lock gegen den Embedding-Drain des Workers verlor — die Karte
    kam erst beim nächsten Turn über den Watermark-Retry (Bernds „Folge-Turns
    fehlen"). Jetzt `appendEpisodesAsync` mit langer Frist (60 s, Event-Loop
    bleibt frei).
  - **Episoden werden fortgeschrieben statt zerstückelt.** Bisher entstand
    pro `agent_end` eine eigene Zwei-Turn-Episode, weil die 30-Minuten-
    Gruppierung nur die neuen Turns sah. Jetzt hängen neue Turns an der
    zuletzt geschriebenen Episode, solange die Pause zu ihr unter 30 Minuten
    liegt und sie nicht voll ist (50 Turns): dieselbe Karte (gleiche
    `episode_id`) wird mit allen Turns neu gebaut, Titel/Zusammenfassung/Themen
    neu erzeugt (die neuesten Turns bekommen das Prompt-Budget), die alte
    Kartendatei ersetzt (bei Titelwechsel umbenannt; Sammeldateien älterer
    Versionen bleiben unangetastet, dort wird angehängt), der Datensatz mit
    derselben id erneut angehängt (`readEpisodes` liefert die jüngste
    Fassung). Zustand im Hook-Record `agent_end.openEpisode` (Turn-Snapshots
    bis 600 Zeichen). Karten erscheinen weiterhin sofort nach dem Turn.

## [7.12.39] — 2026-09-10

### Behoben

- **Hook-Identität: eine zweite Nachricht während eines laufenden Turns
  sperrte die Session für die nächsten Turns.** Der Host baut für eine
  Nachricht, die während eines Turns eintrifft, keinen eigenen Prompt; das
  beim Dispatch registrierte Ticket blieb liegen, lief nach 60 s ab, und die
  Bereinigung des Ticket-Registers markierte die Session daraufhin für
  weitere 60 s als „tainted". Die folgenden Turns liefen dann mit
  `observe:session_tainted|claim:session_tainted` ohne user-Scope (keine
  Träume, keine Outcome-Identität) — Bernd 10.09.2026 19:31 (zweite
  Nachricht), 19:32 und 19:33 (gesperrt). Ein abgelaufenes Ticket ist ohnehin
  nie beanspruchbar (`ticket_expired`), der Taint schützte also nichts.
  Jetzt wird ein abgelaufenes, nie beanspruchtes Ticket still verworfen
  (`explain()` zeigt `observe:expired_unclaimed`); Reihenfolge- und
  Identitätskonflikte (`ticket_not_head`, `ticket_session_mismatch`,
  `prior_claim_mismatch`) und Überläufe sperren weiterhin.

### Begleitend (außerhalb des Plugin-Pakets): `emotional-state-injector` 1.1.0

- **Keine sichtbare Stimmungszeile mehr in den Antworten.** Der Injector
  verlangte bisher `<i>Stimmung: 😊 fröhlich · hoch · ↗</i>` als erste Zeile
  jeder Antwort. Jetzt färbt die Stimmung nur Ton, Duktus und Wortwahl, wird
  nicht unaufgefordert erwähnt und ist auf Nachfrage („wie ist deine
  Stimmung?") ehrlich benennbar (Label, Nuancen, Intensität, Tendenz stehen
  als Grundlage im Hintergrundblock). Deckt sich mit der PLUR1BUS-Ton-Direktive
  (`lib/mood-style-directive.js`), die die Stimmung schon vorher nicht als
  Label nennen ließ. Die Dateien liegen unter
  `.openclaw/extensions/emotional-state-injector/`; die aktive Kopie unter
  `~/.openclaw/extensions/emotional-state-injector/` muss von Hand nachgezogen
  werden, wirksam nach Gateway-Neustart.

## [7.12.38] — 2026-09-10

### Geändert

- **Persona-Evolution täglich statt wöchentlich, mit Bremsen und Belegen.**
  Bis 7.12.37 lief `persona-evolve` sonntags, bekam nur den aktuellen Block
  („schlage GENAU EINE kleine Änderung vor") und nutzte die Antwort-Ergebnisse
  ausschließlich als Tor — das Modell sah nie, was beim Nutzer ankam. Jetzt:
  Cron täglich 04:15 (je Agent um fünf Minuten versetzt; Override über
  `personaVoice.cron`/`personaVoice.timezone` wie beim Skill-Miner), zwei
  Bremsen mit Zustand in `.adaptive-learning/persona-evolution-state.json`:
  frühestens `personaVoice.minDaysBetween` Tage (Default 2) nach der letzten
  Änderung und nur mit mindestens `personaVoice.minOutcomes` (Default 10)
  NEUEN echten Outcomes seit der letzten Änderung, davon > 50 % positiv.
  Heartbeat-Turns („Read HEARTBEAT.md …", immer `continued_topic`) zählen
  nicht mehr — sie waren 12 von 49 Wochen-Outcomes bei main und alle 50 bei
  heisenberg. Das Modell sieht den geschützten Seed, die nummerierten
  gelernten Zeilen und je bis zu sechs positive und negative Gesprächsbelege
  (Frage, Antwort, Reaktion des Nutzers) und antwortet mit `ADD: - …`,
  `REPLACE <n>: - …` oder `NONE`; eine nackte `- …`-Zeile gilt weiter als
  ADD, ein REPLACE auf eine ungültige Nummer wird zu ADD, der Seed ist
  unerreichbar. `NONE` verbraucht die Belege, setzt aber keine Zeit-Bremse;
  ein Marker, der schon im Block steht, ebenso (`duplicate_marker`).
  Ergebnisobjekt nennt `action`, `outcomes`, `positive`, `negative`,
  `replacedIndex`, bei `too_soon` `nextEligibleAt`.
- **Verwalteter Block darf 24 statt 12 Zeilen halten** (`personaVoice.maxBullets`,
  min. 6). Zwölf zählte den Seed mit (7–8 Zeilen), es blieben vier bis fünf
  gelernte Zeilen, die bei täglicher Evolution binnen zwei Wochen rotiert
  wären. Der Deckel der injizierten Direktive folgt daraus (Zeilen × 130 + 80,
  Default 3200; `personaVoice.maxDirectiveChars` überschreibt weiterhin).
- **Cron-Migration:** bestehende Jobs mit genau der ausgelieferten
  Wochen-Kadenz (`15 4 * * 0`, `20 4 * * 0`, `25 4 * * 0`, …) werden beim
  nächsten Setup-Lauf (Gateway-Start nach dem Update bzw.
  `scripts/setup-feature-crons.mjs`) auf die tägliche Kadenz gesetzt;
  Operator-Ausdrücke bleiben unangetastet. Der Persona-Cron trägt weiterhin
  keine Zeitzone (lokale Zeit), ein ungültiger Override lässt den Job aus.
- `persona-evolve` liest 300 statt 200 Log-Einträge (Heartbeats werden erst
  im Job gefiltert).

## [7.12.37] — 2026-09-10

### Behoben

- **Persona-Voice: die injizierte Stimm-Direktive wurde bei 400 Zeichen
  abgeschnitten.** Der Deckel stammte aus der Zeit mit drei Seed-Bullets;
  seit der verwaltete Block bis zwölf Zeilen wachsen darf, sah das Modell bei
  allen drei Agenten nur die ersten drei bis vier Zeilen (Bernhardine 686
  Zeichen, 7 Bullets, 3 sichtbar: Anrede, „Wahrheit zuerst", Ironie und die
  Kaffee-Marotte fehlten; Bernd 643/6/4; Heisenberg 801/7/3). Jede
  Weiterentwicklung hängt als neue Zeile am Ende — also immer im
  abgeschnittenen Teil. Deckel jetzt 1600 Zeichen (zwölf Zeilen zu ~130),
  konfigurierbar über `personaVoice.maxDirectiveChars` (min. 200); der
  Direktiven-Cache berücksichtigt die Grenze (bisher prägte der erste Aufruf
  den Text für alle folgenden).
- Hintergrund zur Wochen-Evolution: die Cron-Läufe vom 06.09.2026 scheiterten
  noch am fehlenden Workspace im Cron-Pfad (behoben in 7.12.9); der nächste
  Lauf ist Sonntag 04:15/04:20/04:25, die Hürde (≥ 10 Antwort-Ergebnisse in
  7 Tagen, > 50 % positiv) nehmen Bernd (89 %) und Bernhardine (65 %).

## [7.12.36] — 2026-09-10

### Behoben

- **Dispatch-Ticket erreicht den Prompt-Hook: Register prozessweit statt je
  Plugin-Instanz.** OpenClaw 2026.9 legt je Agenten-Lauf eine neue
  Plugin-Instanz an (`register()` lief am 10.09.2026 60-mal, zweimal je
  Turn; 15:28:57 mitten in Bernds Turn). Die Dispatch-Beobachtung lief in der
  Gateway-Instanz, der Prompt-Hook des Laufs fragte das leere Register der
  neuen Instanz (`claim:no_ticket … pending=0`); das liegen gebliebene Ticket
  lief ab und markierte die Session (`observe:session_tainted`). Ticket-
  Register, Reply-Outcome-Warteschlange und Neo-Worker-Laufzeit sind jetzt
  Einzelstücke je Prozess (`lib/process-singleton.js`, versionierte
  `Symbol.for`-Schlüssel). Nebeneffekte: der Kick nach dem Recall erreicht
  die Warteschlange (bisher immer erst die Rückfallfrist, `waitMs=10003`),
  und es gibt einen Worker-Thread je Prozess statt je Instanz (5
  WorkerThreads bei 4 Instanzen).

## [7.12.35] — 2026-09-10

### Diagnose

- **reply_dispatch: Registrierung und Aufrufe im Log.** Auf 7.12.34 erschien
  für vier Text-Turns keine Handler-Zeile und der Anspruch meldete
  `pending=0`; im Host-Code war kein Gate zu finden (Hook-Name gültig, keine
  Konversations-/Prompt-Sperre, Dispatch-Art berechtigt, keine
  Permission-Einschränkung in Session oder Config). Der Handler loggt jetzt
  jeden Aufruf (`memory-turn-routes: reply_dispatch handler invoked #n
  dispatchKind=…`), die Registrierung ihr Ergebnis, und er wird explizit für
  die Dispatch-Arten `agent` und `acp` angemeldet.

## [7.12.34] — 2026-09-10

### Behoben

- **Ticket-Diagnose zeigt Beobachtung und Anspruch getrennt.** 7.12.33 nannte
  nur den letzten Ausgang; der Anspruch überschrieb den der Beobachtung
  (Bernd, 10.09.2026 14:27: `claim:no_ticket … pending=0`, ohne dass sichtbar
  war, warum kein Ticket entstand). `ticket=` trägt jetzt beide Stufen
  (`observe:…|claim:…`); der `reply_dispatch`-Handler loggt jeden
  Nicht-Kommando-Ausstieg auf Info mit Ereignis- und Kontextfeldnamen.

## [7.12.33] — 2026-09-10

### Behoben

- **Dispatch-Ticket: der Fallback nennt jetzt den Grund.** Auch nach 7.12.32
  fiel ein einfacher Text-Turn (Bernd, 10.09.2026 13:30) mit `reason=ticket`
  zurück, ohne Warnung aus der Beobachtung. Beobachtung und Anspruch merken
  sich jetzt je Session ihren letzten Ausgang (`tail_dispatch`,
  `command_turn:<kind>/<source>`, `command_source_present`, `empty_body`,
  `slash_command`, `incomplete_identity`, `run_already_pending`,
  `session_tainted`, `registered:run|session`; beim Anspruch `no_ticket`,
  `ticket_expired`, `ticket_not_head`, `ticket_verify_failed`, …). Die
  Fallback-Warnung `memory-request-context.hook` trägt ihn als `ticket=`,
  der `reply_dispatch`-Handler loggt ihn auf Debug samt den vorhandenen
  Kontextfeldern (nur Namen).
- **LanceDB-Optimize-Budget 240 s statt 600 s.** Der Feature-Cron-RPC bricht
  nach 540 s ab; `consolidate-daily` trägt davor noch Kompaktierung, Decay
  und Graph-Prune. Ein längerer Lauf hätte den Cron als fehlgeschlagen
  gemeldet, obwohl er weiterlief. Per `dailyConsolidation.lancedbOptimize.timeoutMs`
  weiter einstellbar.

## [7.12.32] — 2026-09-10

### Behoben

- **Dispatch-Ticket auch für Sprach- und Bildnachrichten.** Die Beobachtung
  von `reply_dispatch` verlangte einen vorhandenen `CommandBody` unter 4000
  Zeichen; Fotos ohne Bildunterschrift (leerer Text) und lange Sprachnachrichten
  (Transkript) erzeugten kein Ticket (`[memory-turn-routes.command-body]
  failed: invalid_command_body`), und der Prompt-Hook fiel mit `reason=ticket`
  auf den unauthentifizierten Kontext zurück — erster Live-Nachweis nach
  7.12.30 (Eva, 10.09.2026 12:47: Provider und Konto passten, Ticket fehlte).
  Der Text dient nur der Frage, ob ein `/`-Kommando vorliegt: es gilt jetzt
  der erste vorhandene Text aus `CommandBody`, `BodyForCommands`,
  `BodyForAgent`, `Body`, `RawBody`, `Transcript`, ohne Längenpflicht; fehlt
  jeder Text, ist es kein Kommando.

## [7.12.31] — 2026-09-10

### Hinzugefügt

- **Nächtliche LanceDB-Kompaktierung in `consolidate-daily`.** Jede
  Zeilenänderung (Memory-Dynamik, Abrufzähler, Emotion) legt in LanceDB ein
  neues Fragment und eine neue Version an; `optimize()` war nur über den
  Dashboard-Schalter erreichbar und lief nie automatisch. Stand 10.09.2026:
  main 352 Fragmente (Median 1 Zeile, 1350 Versionen), Bernhardine 845
  Fragmente (2519 Versionen). Auf einer Kopie von main: Vektorsuche 191 → 23
  ms, Update 734 → 74 ms nach einem `optimize()` (352 → 12 Fragmente, 8 s);
  live auf main am 10.09. 12:35 identisch (66 MB Versionen freigegeben,
  Zeilenzahl unverändert). `consolidate-daily` ruft jetzt je Agent
  `optimizeTable` mit `cleanupOlderThan = jetzt − keepVersionsHours` auf und
  loggt `lancedbOptimize` mit Fragmenten vor/nach, entfernten Versionen,
  Bytes und Dauer. Konfiguration `dailyConsolidation.lancedbOptimize`:
  `enabled` (Default an), `keepVersionsHours` (24), `timeoutMs` (600000;
  seit 7.12.33 240000, siehe dort).
- `db-adapter.optimizeTable` liefert Fragment-Statistik vor/nach dem Lauf
  (`table.stats()`) und die Dauer; das Timeout ist per Option setzbar.

## [7.12.30] — 2026-09-10

### Behoben

- **Hook-Identität gegen OpenClaw 2026.9 (kein User-Principal in DM-Turns).**
  Seit 2026.9 trägt ein Session-Eintrag Kanal, Konto, Ziel und Thread unter
  `entry.delivery` (`route`, `context`, `origin`); die Felder
  `deliveryContext`/`origin`/`lastChannel`/`lastAccountId`/`lastTo`/
  `lastThreadId` fehlen. Der Prompt-Hook prüfte nur die alten Felder, fand
  keinen Kanal und fiel in **jedem** DM-Turn mit `reason=provider` auf den
  unauthentifizierten Basis-Kontext zurück (Log 10.09.2026: 12 Warnungen, alle
  DM-Turns). Folge: Erinnerungen im user-Scope (Träume, `ownerUserId`) wurden
  nie erinnert (`acl.user.missing_principal`). Beide Formen werden jetzt
  gleichwertig gelesen, Widersprüche bleiben ein Fehler. Liefert der Host kein
  `messageProvider`, gilt der Provider des kanonischen Session-Keys.
- **Fallback-Warnung mit Diagnose.** `memory-request-context.hook` nennt jetzt
  Schritt, Hook-Provider, Entry-Provider, Entry-Konto, Dauer des
  Session-Eintrag-Lesens und Gesamtdauer. Dauert das Lesen des Eintrags (Host,
  synchron aus der Agenten-SQLite) über 1 s, kommt eine eigene Warnung.
- **Reply-Outcome-Tracking blockierte den Prompt-Hook bis zum Host-Timeout.**
  Der Host führt die `before_prompt_build`-Handler eines Plugins nacheinander
  aus, jeder mit eigenem 15-s-Timeout. Das Reply-Outcome-Tracking lief als
  erster Handler und wartete auf bis zu zwölf sequenzielle LanceDB-Updates
  (`getById` + `update` je erinnerter Erinnerung, gemessen ~1,2 s je Update
  auf den fragmentierten Tabellen). Der Recall-Handler startete erst nach
  dessen Timeout: jeder DM-Turn mit positivem oder negativem Feedback kostete
  15 s extra (Log 09./10.09.2026: zehn Timeouts, jeder mit einem Outcome mit
  10–12 Memory-IDs zur selben Sekunde; der neutrale Fall blieb ohne Timeout).
  Jetzt bleiben Klassifikation und Log-Dateien im Hook; die DB-Arbeit geht in
  eine serielle Warteschlange je Agent (`lib/deferred-dynamics-queue.js`),
  die nach dem Recall des Turns anläuft, spätestens nach
  `replyOutcomeTracking.dynamicsFallbackDelayMs` (10 s); Rückstau-Deckel
  `dynamicsMaxBacklog` (20). Logzeilen: `reply-outcome: completed outcomes=…
  memoryIds=… syncMs=… queued=…` und `reply-outcome: dynamics applied
  entries=… waitMs=… ms=…` (Info ab 2 s).
- **Prompt-Recall: Phasenzeiten und Budget.** Neue Logzeile
  `plur1bus-neo: recall prelude total=… identity=… hookRecord=… window=…
  embed=… global=… lanes=… authenticated=yes|no` (Info ab 2 s, sonst Debug).
  Die Anfrage-Einbettung läuft unter Budget `neo.recall.global.embedTimeoutMs`
  (Default 4000 ms); danach geht es ohne Vektor weiter. Der Hook-Zähler im
  Neo-Store wird asynchron geschrieben (`recordHookAsync`), statt mit
  `Atomics.wait` bis zu 5 s im Main-Thread auf den Workspace-Lock zu warten.
  Das Lesen des Session-Eintrags (Host, synchron aus der Agenten-SQLite) ist
  mit 10–90 ms gemessen unverdächtig; es wird trotzdem gemessen und ab 1 s
  gemeldet.

### Bekannt, nicht Teil dieses Releases

- Die LanceDB-Tabellen sind stark fragmentiert (main 1577 Fragmente / 1349
  Versionen, Bernhardine 3109 / 2518); `optimize()` ist nur über den
  Dashboard-Schalter erreichbar und lief nie automatisch. Das treibt die
  ~1,2 s je Update und den 5–8-s-Recall. Vorschlag: nächtlicher `optimize`
  je Partition in `consolidate-daily` (7.12.31).
- `feedback-log.jsonl` (main 5,4 MB, Bernhardine 4,3 MB) wird je Turn im
  Main-Thread komplett gelesen und neu geschrieben: gemessen 0,2–0,3 s.

## [7.12.29] — 2026-09-10

### Behoben

- **Memory-Decay lief für keine Agenten-Partition.** Der tägliche Decay-Scan
  (`applyDailyDecayToAll`) las die ganze Tabelle ohne Scope-Filter. Hinter
  dem partitionsgebundenen ACL-Guard brach er bei der ersten Fremd-Scope-Zeile
  (Träume im user-Scope, alte workspace-Zeilen) mit `ACL denied for query` ab —
  bei allen drei Agenten, täglich (`[dynamics] failed to fetch rows for decay`).
  Der Scan pusht jetzt die Partition als Where-Klausel (Scope plus Besitzer-
  Prädikat, wie die Kompaktierung) und prüft jede Zeile zusätzlich in JS; ein
  Where, das die Tabelle nicht versteht, fällt auf den JS-Filter zurück, eine
  ACL-Ablehnung nicht. consolidate-daily übergibt die freigegebene Partition.
- **Kompaktierung: kein Where-Fallback bei ACL-Ablehnung.** `readPagedRows`
  deutete jeden Wurf der gefilterten Abfrage als „Where nicht unterstützt" und
  las die Tabelle ungefiltert neu — nach einer ACL-Ablehnung scheiterte das
  garantiert an alten Fremd-Scope-Zeilen und riss die ganze Partition mit
  (`consolidate-daily[bernhardine]: compaction agent-private threw: ACL denied
  for query`, 10.09.2026 04:15). ACL-Fehler werden jetzt durchgereicht.
- **ACL-Guard mit Diagnose.** Ablehnungen des partitionsgebundenen Guards
  tragen `code: "PLUR1BUS_ACL_DENIED"`, `aclReason` und `rowId`, und der
  Guard loggt Zeilen-ID, Scope, Besitzer, Grund, Operation und Partition
  (`memory-lancedb-namespaced: ACL denied for query: id=… scope=… reason=…`).
  Bisher stand im Log nur die Meldung ohne Zeile, was die Ursache der
  Bernhardine-Kompaktierung offline nicht reproduzierbar machte.

## [7.12.28] — 2026-09-10

### Hinzugefügt

- **Kandidaten-Metadatenindex `candidate-index.jsonl`.** Die globale Suche
  (7.12.27) parste je Recall die komplette Kandidaten-JSONL (Bernhardine: 5000
  Zeilen, 10 MB, rund 0,3 s auf dem Main-Thread) und sah nur, was der
  5000-Zeilen-Cap noch enthielt — ein rollierendes Fenster von rund 2500
  eindeutigen Kandidaten. Der Index hält je Kandidat eine schlanke Projektion
  (Statement, Status, Sichtbarkeit, Herkunft, Zeiten; kein
  `normalizedStatement`, kein Vektor; Bernhardine: 3,1 MB für 2845 Einträge),
  wird bei jedem Kandidaten-Append im selben Write-Lock mitgeschrieben
  (append-only, kein Zeilen-Cap) und beim Lesen inkrementell nachgeladen:
  Prozess-Cache je Datei mit (Inode, Größe, mtime), unter gleicher Inode wird
  nur der neue Tail geparst, angeschnittene Zeilen werden zurückgehalten.
  Gemessen auf Bernhardines Store: erster Recall 0,35 s (Vollparse), danach
  0,06–0,14 s je Recall, davon der Großteil das Laden der rund 1800 Vektoren
  aus dem Sidecar.
- **Horizont unabhängig vom Cap.** Der Index behält bis zu
  `neo.recall.global.maxCandidates` (20 000) Kandidaten nach Revisionszeit;
  die Kompaktierung des Vektor-Sidecars zählt Index-IDs als lebend. Kandidaten,
  die aus dem 5000-Zeilen-Fenster der JSONL fallen, bleiben damit suchbar —
  mit Text und Vektor.
- **Kompaktierung** (jüngste Revision je ID, nur `candidate`/`active`/
  `promoted`, kein injizierter Kontext, Cap nach Revisionszeit) läuft in
  `consolidate-daily` vor der Sidecar-Kompaktierung (`candidateIndex` im
  Log), in `pruneAll`, und automatisch, sobald die Datei doppelt so viele
  Zeilen wie IDs trägt.
- **Bootstrap und Self-Heal.** Fehlt der Index, entsteht er beim nächsten
  Kandidaten-Append aus dem Journal; bis dahin läuft die Suche über das
  Journal-Fenster (`index=missing` im Log). Je Append werden die letzten 50
  Journalzeilen gegen den Index geprüft, damit Zeilen eines älteren
  Plugin-Stands nachgetragen werden.
- **Skript** `scripts/build-neo-candidate-index.mjs [--root] [--workspace]
  [--rebuild] [--max-entries] [--dry-run] [--json]` legt die Indizes beim
  Deploy an (mit gestopptem Gateway ausführen).
- **Log:** `global candidate search … index=cached|tail:N|full|missing/<Zeilen>
  ms=…`. Store-Methoden `readCandidateIndex`, `ensureCandidateIndex`,
  `rebuildCandidateIndex`, `compactCandidateIndex`, `candidateIndexStats`.

### Geändert

- Treffer der globalen Suche sind Kopien der Index-Einträge (der Vektor wird
  nur der Kopie angehängt); die Prozess-Cache-Einträge bleiben vektorfrei.
- `scanned` in der Log-Zeile zählt jetzt Index-Einträge (IDs), nicht
  Journalzeilen.

## [7.12.27] — 2026-09-10

### Hinzugefügt

- **Suche über alle Neo-Kandidaten.** Der Neo-Recall bewertete bisher nur die
  letzten 500 Kandidaten und 200 Verhaltenskarten. Jetzt läuft zusätzlich eine
  Cosinus-Suche über den gesamten Bestand des Workspaces auf dem Vektor-Sidecar
  (Brute-Force, ein Deskriptor; bei Bernhardine rund 2400 × 3072 float32,
  gemessen 0,4–0,6 s je Recall, davon etwa 0,3 s für das Parsen der bis zu
  5000 Kandidatenzeilen — der Bestand ist durch den 5000-Zeilen-Cap ein
  rollierendes Fenster von rund 2500 eindeutigen Kandidaten). Vorfilter: Status `candidate`, `active` oder
  `promoted`, nicht `stale`, ACL des Anfragenden; Mindest-Cosinus 0,35; Top-30;
  Rezenz-Abschlag `sim × (0,85 + 0,15 × 0,5^(Alter/30 Tage))`. Die Treffer
  konkurrieren danach mit dem Fenster in den bestehenden Lanes. Treffer, die
  als LanceDB-Erinnerung im selben Prompt schon stehen (Token-Jaccard ≥ 0,8),
  werden aus dem Neo-Block entfernt. Gilt für den Prompt-Recall und die
  Korpus-Suche (`plur1bus.corpus`).
- **Konfiguration** `neo.recall.global`: `enabled`, `topK`, `minSimilarity`,
  `halfLifeDays`, `maxCandidates`, `dedupeThreshold` (Defaults im Normalizer).
- **Log:** `plur1bus-neo: global candidate search scanned=… eligible=…
  withVector=… hits=… topSim=… ms=…` je Recall, plus `dropped N hit(s)` bei
  Dedupe. Nachweis über den Recall-Trace, nicht über Gefühl: der Mehrwert liegt
  bei Aussagen, die nie zu Erinnerungen wurden — das Langzeitgedächtnis in
  LanceDB sucht schon über alles.
- `store.readVectors(ids)` liest viele Sidecar-Vektoren mit einem Deskriptor.

### Behoben

- **Neo-Worker-Warm-up greift jetzt für jede Plugin-Instanz.** Der Warm-up bei
  `gateway_start` (7.12.24) erreichte nur die erste Instanz; Instanzen, die der
  Host später je Agent anlegt, trafen agent_end mit kaltem Worker (`spawnMs`
  592 trotz Warm-up). Der Worker wird jetzt zusätzlich zu Beginn des
  Prompt-Recalls angeworfen, der vor agent_end läuft.

## [7.12.26] — 2026-09-10

### Geändert

- **Vektor-Sidecar für den Neo-Store.** Vektoren aus Journal, Kandidaten und
  Verhaltenskarten liegen nicht mehr als JSON-Zahlenliste in der Zeile (rund
  64 kB je Vektor bei 3072 Dimensionen), sondern als rohes Float32 in
  `vectors.<gen>.f32` mit Byte-Offsets in `vector-index.json` je Workspace.
  Verlustfrei: die bisherigen Werte sind bitgenau float32. Bei Bernhardine
  schrumpfen 200 MB JSONL auf wenige MB Metadaten plus rund 37 MB Sidecar;
  der Recall liest die benötigten Vektoren per Offset statt 32 MB Ziffern zu
  parsen, und Cap-Prüfungen der JSONL-Dateien werden trivial.
- **Lesen bleibt kompatibel:** Zeilen mit eingebettetem Vektor werden weiter
  gelesen; Datensätze ohne Inline-Vektor bekommen einen memoisierten, nicht
  enumerierbaren Getter `embedding`, der den Vektor bei Bedarf aus dem Sidecar
  holt. `JSON.stringify` und Spreads tragen den Vektor nie mit.
- **Drain** schreibt erst den Vektor (Datei, dann Index atomar), dann die
  Statuszeile mit `embeddingStore: "sidecar"` und `embeddingDims`; ein
  Inline-Vektor alter Zeilen wird dabei abgestreift.
- **Kompaktierung:** `consolidate-daily` ruft `compactVectors()` und meldet
  `vectorCompaction`; verwaiste Slots (Re-Embeddings, gecappte Zeilen) landen
  in einer neuen Generation, der direkte Vorgänger bleibt bis zur nächsten
  Kompaktierung für Leser mit altem Index liegen. `pruneAll` kompaktiert mit.
- **Migration:** `node scripts/migrate-neo-vectors-sidecar.mjs [--root …]
  [--workspace …] [--dry-run] [--json]` verschiebt Inline-Vektoren je Workspace
  ins Sidecar (letzte Zeile je ID gewinnt), liest jeden zurück und prüft ihn
  bitgenau, erst dann werden die JSONL-Dateien ohne `embedding` neu
  geschrieben. Legacy-Workspace-Migration (`neo workspaces migrate`) kopiert
  keine Sidecars; solche Datensätze bleiben ohne Vektor, bis sie neu
  eingebettet werden.

## [7.12.25] — 2026-09-09

### Behoben

- **Erster agent_end nach jedem Gateway-Neustart brauchte 10–17 s im
  Neo-Worker.** Die `timings` aus 7.12.24 zeigten es (`captureMs 16798`, alles
  andere im Millisekundenbereich), offline reproduziert mit Bernhardines Store:
  Der Cap-Schutz in `appendJsonl` merkt sich die nächste Prüfschwelle nur im
  Prozess. Nach einem Neustart lief der erste Append deshalb wieder in den
  Tail-Read über die 154-MB-Kandidatendatei und den anschließenden Vollrewrite
  auf 5000 Zeilen. Der Stand liegt jetzt in einem Sidecar `<datei>.cap.json`
  (Schwelle plus Dateigröße); schrumpft die Datei unter die notierte Größe
  (Prune, Merge), wird neu geprüft. Der erste Turn nach dem Deploy von 7.12.25
  zahlt die Prüfung ein letztes Mal, danach ist der Neustart-Effekt weg.

## [7.12.24] — 2026-09-09

### Behoben

- **Reminder-Schleife aus der eigenen Nudge.** Die `<reminder-nudge>` zitiert
  den Reminder-Text samt Zeitfloskel; landete sie im Capture, wurde daraus
  jede Runde ein neuer Reminder („in 1 minute“, 23 Stück an einem Tag bei
  Bernhardine). Der Nudge-Block ist jetzt injizierter Kontext (wird vor dem
  Capture gefiltert), `planReminderExtraction` entfernt ihn zusätzlich aus dem
  Text und verwirft Reminder, die nur aus der Zeitfloskel bestehen
  (`reason: no_topic`).
- **agent_end-Watermark nach Kompaktierung.** Sinkt die Nachrichtenzahl unter
  die gespeicherte Marke (z. B. 274 → 221), wird die Marke zurückgesetzt statt
  den Nachbearbeitungsblock (Session-Digest, Light-Dream, Insights) bis zum
  Wiedererreichen der alten Länge zu überspringen.
- **Graph-Kanten auf verschwundene Erinnerungen.** `consolidate-daily` entfernt
  jetzt Kanten, deren Endpunkte in der Agententabelle nicht mehr aktiv sind
  (main: 800 von 5004, bernhardine: 73 von 5026), sowie die schwachen Altkanten
  aus `shouldPrune`. Episode-Anker werden gegen `episodes.jsonl` aufgelöst,
  Kanten in fremde Scopes bleiben unangetastet, Datensätze werden wörtlich
  zurückgeschrieben (`rewriteGraphEdges`). Ergebnis in der Log-Zeile als
  `graphPrune`.
- **Operator-Pfad antwortete auf Englisch.** `openclaw plur1bus-command` setzt
  jetzt `ctx.lang` aus `--locale <code>` oder der Plugin-Option `language`;
  der RPC akzeptiert das optionale Feld `locale` (streng validiert).

### Geändert

- **Neo-Worker: Warm-up und Zeitmessung.** Der erste agent_end nach einem
  Gateway-Neustart brauchte 8–18 s bis „worker captured“ (sonst 0,4–1 s);
  offline lief derselbe Lauf in 0,2 s. Der Worker-Thread wird jetzt 20 s nach
  `gateway_start` vorab gestartet, und die Log-Zeile trägt `timings`
  (`storeMs`, `captureMs`, `drainMs`, `workerMs`, `queueWaitMs`, `spawnMs`,
  `roundTripMs`), damit der nächste Kaltstart die Ursache zeigt statt einer
  Vermutung.
- **Neo-Store räumt Rewrite-Leichen weg.** `<datei>.<pid>.<ts>.tmp` älter als
  15 Minuten (abgebrochene capJsonl/pruneAll-Rewrites; bernhardine hatte zwei
  mit 388 MB) werden beim Öffnen des Stores gelöscht.

## [7.12.23] — 2026-09-09

### Geändert

- **Kern-Erinnerungen bekommen im Cron `emotion-refine` immer Tier 3.** Neue
  Option `emotion.t3.refineImportanceMin` (Default 0,9, Werte über 1 schalten
  die Regel ab): Im Modus `deferred` werden Erinnerungen ab dieser Wichtigkeit
  auch dann auf `emotionStatus = pending_t3` gesetzt, wenn Tier 1/2 sicher ist.
  Hintergrund: Bei Bernhardine standen 26 von 29 hochwichtigen Erinnerungen
  der letzten Woche auf „neutral“; die emotionale Intensität wirkt aber auf
  Recall-Gewicht und Zerfall, und das Lexikon übersieht Ironie oder Sorge im
  Sachton. Kosten: wenige zusätzliche LLM-Aufrufe am Tag, ausschließlich im
  Cron. Gilt für Auto-Capture, Merge-Pfad und `memory_store`-Tool.

## [7.12.22] — 2026-09-09

### Geändert

- **Emotions-Tier-3 aus dem Turn in den Cron `emotion-refine` verlegt.** Der
  Capture-Pfad rief bisher je neu gespeicherter Erinnerung den LLM-Klassifizierer
  (Tier 3) auf, sobald Tier 1/2 unter der Eskalationsschwelle lagen — 4–16 s je
  Erinnerung, mehrere je Turn, und damit der größte Posten im agent_end-Budget.
  Seit 7.12.22 bewertet der Capture-Pfad (Auto-Capture, Merge-Pfad und das
  `memory_store`-Tool) neue Erinnerungen nur noch lexikalisch (Tier 1/2),
  speichert das Ergebnis vorläufig und setzt Zeilen unter der Schwelle auf die
  neue Spalte `emotionStatus = pending_t3`. Der Feature-Cron
  `plur1bus emotion-refine` (stündlich, ohne Zustellung, je Agent) bessert diese
  Zeilen mit Tier 3 nach (`/plur1bus internal emotion-refine`; max. 100 Zeilen
  und 240 s je Lauf; bei drei Provider-Fehlern am Stück bricht der Lauf ab und
  die Zeilen bleiben `pending_t3`). Welche Erinnerungen Tier 3 bekommen, ändert
  sich nicht — nur der Zeitpunkt. Die Stimmungszeile der Antwort ist nicht
  betroffen, sie entsteht im Recall aus der aktuellen Nachricht.
- **Neue Option `emotion.t3.captureMode`** (`deferred` = Default, `inline` =
  altes Verhalten). Ein fest verdrahteter Tier (`emotion.tier != auto`) oder ein
  abgeschaltetes Tier 3 lassen den Capture-Pfad ebenfalls unverändert.
- **Installer:** `scripts/setup-feature-crons.mjs` (und der automatische Lauf
  beim Gateway-Start) plant `plur1bus emotion-refine <agent>` für jeden
  gebundenen Agenten, solange `emotion.t3.enabled` nicht `false` und
  `captureMode` nicht `inline` ist — jetzt bis zu zehn Jobs je Agent.
- **Schema:** neue Spalte `emotionStatus` (`final` | `pending_t3`); Bestand
  wird bei der Lazy-Migration als `final` angelegt, kein Backfill.
- `emotionScoreToLegacy` liefert zusätzlich `confidence` und `tierUsed`.

## [7.12.21] — 2026-09-09

### Behoben

- **Die Log-Zeile `plur1bus-neo: worker captured turns=N` zählte den ganzen
  hereingereichten Verlauf, nicht das Neue.** Nach dem Turn-ID-Fix in 7.12.20
  stand dort weiter `turns=183`, obwohl der Lauf zwei Turns geschrieben hatte —
  genau die Zahl, an der man den alten Fehler erkannt hätte. `captureNeoFromAgentEnd`
  liefert jetzt zusätzlich `appended` (was der Lauf wirklich neu geschrieben
  hat), der Worker zählt das als `turns/candidates/reactions/behaviorCards` und
  führt den Verlauf getrennt als `transcript`. Die Zeile lautet jetzt
  `worker captured new turns=2, candidates=4, reactions=1, behaviorCards=0
  (transcript turns=183)`.

## [7.12.20] — 2026-09-09

### Behoben

- **Auto-Capture journalisierte bei jedem `agent_end` den ganzen Verlauf neu
  und stellte ihn neu in die Embedding-Warteschlange.** Die Turn-Identität
  enthielt `sessionId` (wechselt beim Host pro Lauf/Kompaktierung) und
  `turnIndex` (verschiebt sich bei jeder Kompaktierung). Bernhardines Journal:
  5273 Einträge, 258 verschiedene Inhalte, 8 Session-IDs in den letzten 800
  Zeilen; pro Turn ~240 neue Queue-Einträge (Turns, Kandidaten,
  Verhaltenskarten), Rückstau 610 → 1494 an einem Nachmittag. Die
  Turn-ID bildet sich jetzt aus Sitzungsschlüssel, Rolle, normiertem Inhalt,
  Tool-Call-IDs und der Ordnungszahl gleicher Nachrichten im Verlauf —
  stabil über Läufe und Kompaktierungen; `sessionId`/`turnIndex` bleiben als
  Felder erhalten.
- **Der Hook kehrte bei Rückstau erst nach ~62 s zurück** (Host-Grenze 60 s):
  der Embedding-Drain im `finally` lief bis zum Worker-Abbruch (55 s) und
  brauchte danach noch den laufenden Embed-Aufruf. Bei Bernhardine 26
  Worker-Timeouts und 22 Host-Timeouts an einem Tag, Bernd (leere Queue) keine.
  Der Drain bekommt jetzt `deadlineMs` = Rest des Capture-Budgets minus 10 s
  Marge und startet unter 3 s Rest gar nicht.
- **Neuer Feature-Cron `embedding-drain`** (03:20 Europe/Berlin, 3 min je
  Agent gestaffelt, model-frei, nur mit Neo) als geplanter Abnehmer für das,
  was der knappe Hook-Drain liegen lässt. Installer und Feature-Cron-RPC
  kennen ihn.
- **`tests/auto-capture-batch.test.js` scheiterte in zwei Fällen und hing.**
  Seit dem Fail-closed für den Incognito-Klassifizierer braucht jede
  Capture-Fixture den Klassifizierer-Stub; fünf `register(api)`-Aufrufe
  hatten keinen, die Turns wurden vor dem Embedding übersprungen, und der
  Abbruch-Test wartete auf einen Embed, der nie begann. Jetzt 9/9 in 4 s.

### Migration

- **Alt-Generationen der Neo-Verzeichnisse zusammengeführt** (`main`,
  `workspace`, `workspace--dc57…` → `main--1802…`; `bernhardine`,
  `workspace-bernhardine`, `workspace-bernhardine--7722…` → `bernhardine--0279…`;
  `heisenberg`, `workspace-heisenberg`, `workspace-heisenberg--3be0…` →
  `heisenberg--0da4…`; `faxpert`, `workspace-faxpert` → `workspace-faxpert--983d…`)
  über `migrateNeoWorkspaces`, danach Inhalts-Dedupe der Turn-Journale (die
  Alt-Generationen waren mit demselben Bug entstanden: 4–10 % verschiedene
  Inhalte), Bereinigung der Embedding-Warteschlange auf verschwundene Ziele
  und Neuaufbau des Record-Index. Alt-Verzeichnisse ins Backup verschoben.
  Zweiter Schritt: `reaction-ledger` und `behavior-cards` per Inhalt
  dedupliziert (Bernd 6680 → 1198 / 3860 → 685, Bernhardine 5000 → 281 /
  5051 → 203), `sourceSignals` auf behaltene Reaktions-IDs umgebogen,
  Queue-Einträge entfernter Ziele entfernt.
- **Live-Nachweis (Bernhardine, erster und zweiter Turn nach dem Deploy):**
  einmalige Welle von 184 Turns durch das neue ID-Schema, danach +2 Turns
  pro Turn statt +184; Hook nach ~53 s zurück statt ~62 s, kein Timeout;
  Hook-Drain stoppt planmäßig an seiner Frist. Bekannt: die Log-Zeile
  `plur1bus-neo: worker captured turns=N` zählt weiterhin den ganzen
  hereingereichten Verlauf, nicht das Neue — als Indikator irreführend.

## [7.12.19] — 2026-09-09

### Behoben

- **Chat-`status`/`doctor`/`curation` lasen einen anderen Neo-Store als die
  Hooks — jetzt denselben, ohne Datenumzug.** Der Kommando-Pfad
  (`runPlur1busCommand`) schlüsselte den Neo-Store seit Juli über den
  ACL-Workspace-Principal (`workspace:v1:main`), die Hooks
  `before_prompt_build`/`agent_end` über Pfad-Map → Alias → Basename
  (`main`). Die Principal-Verzeichnisse waren leer, die Hook-Verzeichnisse
  hielten alles (201 MB bei Bernd), und jeder Record trägt ohnehin
  `workspaceKey: "main"`. Im Chat hieß das: `status` mit `turns: 0, hooks: {}`,
  `doctor` mit „agent_end has not fired in this workspace yet", `curation`
  ohne Kandidaten — obwohl alles lief. Neu: der Kommando-Pfad gibt nur noch
  den vom Host aufgelösten Workspace-Pfad in die Auflösung, keinen Schlüssel;
  damit landet er exakt im Hook-Store. Der rohe Chat-`workspaceKey` bleibt
  draußen — die Tests `b13-sensitive-read-auth` und `plur1bus-internal-auth`
  prüfen jetzt genau diese Invariante („Kommando und Hook landen im selben
  Store, nie im vom Chat benannten"). Die leeren Principal-Verzeichnisse
  (`workspace_v1_*`, `workspace-dir_v1_*`) sind Artefakte und können weg;
  `acl-owner-v1_*` (Träume, Musteranalyse, Run-State) ist eine eigene
  Owner-Partition und bleibt.

## [7.12.18] — 2026-09-09

### Hinzugefügt

- **`plur1bus-command`: Chat-Kommandos als Operator ausführen.** Die 26
  Chat-Kommandos waren nur über einen angebundenen Kanal erreichbar — ein Cron
  mit `--message "/…"` geht ans Modell, `openclaw message` sendet nur als Bot.
  Sie ließen sich damit weder automatisiert ausführen noch prüfen; am
  09.09.2026 musste ein Mensch jeden Befehl per Telegram tippen. Neu: der
  Gateway-RPC `plur1bus.command.run` (Scope `operator.write`, wie der
  Feature-Cron-RPC) und das CLI `openclaw plur1bus-command --agent <id>
  --session <key> "/…"`. Die Identität kommt aus der benannten
  Direktchat-Sitzung — derselbe Kontext, den der Chat-Pfad baut (Nutzer,
  Kanal, Konto, Gesprächsprinzipal). Besitzer-ACL und die zweistufige
  Token-Bestätigung von `/correct` und `/forget` greifen exakt wie im Telegram;
  nur Direktsitzungen des angegebenen Agenten werden akzeptiert.

### Behoben

- **`/correct` und `/forget` fanden ihr Ziel auch bei wörtlichem Zitat nicht.**
  Die Zielsuche gilt nur als eindeutig, wenn der beste Treffer den zweiten um
  mehr als 0,15 übertrifft. Die Vektorsuche bettet die Suchphrase aber als
  kurzes Fragment ein; gegen ihren 1600-Zeichen-Ursprung erreicht das nur
  einen mäßigen Score, und kurze generische Zeilen („Huhu, Diggi!",
  Stimmungseinträge) liegen dann binnen 0,15. Am 09.09.2026 lieferte ein
  Zitat, das in genau **einer** Erinnerung vorkommt, zweimal hintereinander die
  Auswahlliste — und die Liste selbst ist nicht bedienbar, weil ihre Buttons
  bewusst verworfen werden und der Hinweis nur „Suche schärfen" lautet. Damit
  war die Zweistufigkeit beider Kommandos in einem gewachsenen Speicher
  praktisch unerreichbar. Neu: enthält genau eine Kandidatin die Suchphrase
  wörtlich (ab 12 Zeichen, unempfindlich gegen Groß-/Kleinschreibung,
  Anführungszeichen und Leerraum), gilt sie als eindeutig. Wer eine Erinnerung
  zitiert, meint sie. Und weil Menschen selten wörtlich zitieren, sondern
  zusammenfassen („mein Mund ist voller Kreidestaub und Diggi hält einen Kuchen
  mit 78,1 Kerzen" — über drei Sätze eines Traums hinweg, nach dem wörtlichen
  Fix immer noch die Liste), greift ein zweiter Tie-Breaker über Wortabdeckung:
  tragen mindestens 80 % der markanten Suchwörter (ab vier Zeichen, mindestens
  drei) in genau einer Kandidatin und in jeder anderen mindestens 30 Punkte
  weniger, ist auch das eindeutig. Zwei ähnlich gut abdeckende Kandidatinnen
  bleiben eine Auswahlliste.
- **`/correct confirm` scheiterte weiter an BigInt — der Fix aus 7.12.17 saß
  auf dem falschen Pfad.** 7.12.17 machte `db-adapter.updateCard` BigInt-fest;
  der Chat-Pfad läuft aber über `safe-update.js` (`buildUpdateEntry`), und dort
  rechnete `(oldRow.versionNumber ?? 1) + 1` ebenfalls mit dem BigInt aus
  LanceDB. Beim ersten `/correct confirm` über den neuen Operator-Pfad am
  09.09.2026 stand dieselbe Meldung im Log. Jetzt werden alle Int64-Felder der
  alten Zeile (Versionsnummer, Zähler, Zeitstempel, Gültigkeitsfenster) vor
  dem Kopieren zu Number; ein Test füttert `buildUpdateEntry` mit einer
  BigInt-Zeile und prüft, dass kein BigInt übrig bleibt.
- **`/plur1bus reminder list` brach mit „Cannot convert a BigInt value to a
  number" ab**, sobald es eine aktive Erinnerung gab: `remindAt` kommt aus
  LanceDB als BigInt, und `new Date(1n)` wirft. Bei Bernhardine (fünf
  präsentierte Erinnerungen) kam nur die Fehlermeldung, bei Bernd (keine
  Erinnerungen) fiel es nicht auf. Sortierung und Anzeige rechnen jetzt mit
  `Number(remindAt)`.
- **`/mf` nahm jede wohlgeformte UUID an** und schrieb sie ins Feedback-Log —
  `/mf 00000000-…-000000000000 +` wurde „gespeichert", und der Feedback-Bericht
  zählte solche Einträge als Treffer. Jetzt muss die Erinnerung im Speicher des
  Agenten existieren und für den Aufrufer sichtbar sein; gelöschte Karten
  bekommen dieselbe Meldung wie unbekannte (kein Existenz-Orakel für
  Tombstones). Geprüft wird — wie bei `/correct` und `/forget` — die private
  Tabelle des Agenten; Karten aus Workspace-/User-Pools (`/share`) sind für
  `/mf` damit nicht adressierbar (heute leer, dieselbe Grenze wie zuvor bei
  `/correct`).
- **`/state` zeigte „Memories: unknown cards"**, wenn der Store des Agenten in
  diesem Prozess noch nicht geöffnet war (Bernhardine, 09.09.2026): die
  Zählung fragte `db.table` ab, ohne vorher `init()` zu rufen. Jetzt wird der
  Store bei Bedarf initialisiert; die Karte zeigt die echte Zahl.

### Bekannt

- **Chat-`status`/`doctor`/`curation` lesen einen anderen Neo-Store als die
  Hooks.** Der Kommando-Pfad schlüsselt den Neo-Store über den kanonischen
  Workspace-Principal (`workspace-dir:v1:…`), `before_prompt_build`/`agent_end`
  schreiben dagegen nach `<alias>--<hash>` (z. B. `main--1802…`). Im Chat
  meldet `doctor` deshalb „agent_end has not fired in this workspace yet" und
  `status` `hooks: {}`, obwohl beide Hooks laufen. Der rohe Chat-`workspaceKey`
  darf aus Sicherheitsgründen nicht als Schlüssel dienen (Tests
  `b13-sensitive-read-auth`, `plur1bus-internal-auth`); die Angleichung
  braucht eine Migration der bestehenden Verzeichnisse und ist ein eigener
  Schritt.

## [7.12.17] — 2026-09-09

### Behoben

- **`/correct` legte nie eine neue Version an.** LanceDB liefert int64-Spalten
  als BigInt, und `updateCard` rechnete `(existing.versionNumber ?? 1) + 1` —
  `1n + 1` wirft „Cannot mix BigInt and other types". Jedes `/correct` endete
  darin, bevor die neue Version geschrieben wurde; in 21 000 Zeilen von Bernd
  und Bernhardine existierte deshalb keine einzige zweite Version, kein
  `previousVersion`, kein `supersededBy`. Sichtbar wurde es am 09.09.2026
  durch ein getipptes `/correct` (`[memory-edit.correct.update] failed`). Der
  Zähler wird jetzt vor dem Rechnen in eine Number gewandelt. Die bestehende
  Test-Fixture nutzte `versionNumber: 1` als Number und konnte den Fehler
  darum nie zeigen; ein Fall mit BigInt kommt hinzu.

## [7.12.16] — 2026-09-09

### Behoben

- **Die Beförderung nach KNOWLEDGE.md lief seit dem 01.07.2026 in einen
  Timeout.** Sichtbar wurde das erst, nachdem 7.12.15 die Fehlerklasse ins Log
  brachte: `TimeoutError`, nicht der Provider und nicht die Datei. Der Aufruf
  erzeugt den **ganzen** Textkörper und hatte dafür die Standardgrenze von 30
  Sekunden. Für faxperts 1841 Bytes (~460 Token Ausgabe) reicht das; für Bernds
  11 011 (~2752) und Bernhardines 12 487 (~3121) nicht mehr. Wieder ein Fehler,
  der mit dem Wissensbestand mitwächst — die Beförderung starb genau in dem
  Moment, in dem KNOWLEDGE.md nützlich geworden war, und niemand konnte es
  sehen, weil die Meldung „provider or file operation unavailable" lautete. Die
  Zeitgrenze richtet sich jetzt nach dem Ausgabebudget (25 ms je Token,
  Untergrenze 30 s, Deckel 180 s): Bernd bekommt 122 s, Bernhardine 134 s.

## [7.12.15] — 2026-09-09

### Behoben

- **`knowledge_update` verschluckte die Fehlerursache.** Der Fehler landete nur
  im strukturierten Teil des Log-Aufrufs, der nicht serialisiert wird; übrig
  blieben die Zeile „knowledge_update failed" ohne Angabe und die Antwort
  „provider or file operation unavailable" — die der Agent so an den Nutzer
  weitergab, obwohl sie zwei ganz verschiedene Ursachen zusammenwirft. Am
  09.09.2026 hat das die Suche nach dem eigentlichen Fehler mehrfach in die
  Irre geführt: erst die Vermutung Dateizugriff, dann das Token-Budget, beides
  nicht belegbar, weil die Ursache nirgends stand. Die **Fehlerklasse** steht
  jetzt in der Log-Zeile und in der Antwort an den Agenten, statt einer
  Sammelformel, die zwei ganz verschiedene Ursachen zusammenwirft. Die
  Provider-Meldung selbst bleibt bewusst draußen — sie trägt Prompt-Fragmente
  und Zugangsdaten, und der Test „Schicht 1.5 sanitizes provider failures in
  responses and logs" sichert das zu.

## [7.12.14] — 2026-09-09

### Behoben

- **`knowledge_update` scheiterte, sobald KNOWLEDGE.md eine gewisse Größe
  überschritt.** Der Aufruf gibt den **ganzen** Textkörper zurück, nicht nur die
  Ergänzung, lief aber mit einem festen Ausgabebudget von 3000 Token. Solange
  die Datei klein war, ging das gut; am 09.09.2026 brauchte allein der Bestand
  2752 Token (Bernd, 11 011 Bytes) bzw. 3121 (Bernhardine, 12 487) — beide
  Läufe endeten in `provider or file operation unavailable`, während derselbe
  Aufruf für eine 1841 Bytes große Datei durchlief. Ein Fehler, der mit dem
  Wissensbestand mitwächst und deshalb erst spät auffällt. Das Budget richtet
  sich jetzt nach dem Bestand (Untergrenze 3000, Deckel 16 000).

- **Eine abgeschnittene Antwort hätte den Bestand überschrieben.** Geprüft wurde
  nur auf leeres Ergebnis. Kam der Textkörper gekürzt zurück, wurde er ungeprüft
  über KNOWLEDGE.md geschrieben — der Aufruf soll integrieren, nicht kürzen.
  Antworten, die den Bestand deutlich unterschreiten, werden jetzt verworfen und
  die Datei bleibt unverändert; die Erstanlage ist davon ausgenommen.

## [7.12.13] — 2026-09-09

### Behoben

- **Die Größenmessung der Health-Karte blockierte die Ereignisschleife.** Sie
  lief synchron über den ganzen Store; gemessen 1201 ms Blockade schon im
  Leerlauf, in Produktion bis zu 16 Sekunden bei 12 646 Einträgen. In dieser
  Zeit kam kein anderer Handler dran — 11 der 25 `before_prompt_build`-Timeouts
  des 09.09.2026 lagen binnen 30 Sekunden eines Laufs von mindestens vier
  Sekunden. Der Recall wurde also nicht zu langsam, ihm wurde die Laufzeit
  entzogen. Die Messung ist jetzt asynchron und gibt alle 200 Einträge ab:
  1201 ms Blockade werden zu 23 ms, bei identischem Ergebnis. Die
  Gesamtlaufzeit steigt dabei von 1,2 auf 4,5 Sekunden — der richtige Tausch
  für eine Hintergrundmessung. Der teuerste Posten war nicht `readdir`, sondern
  `resolveInside` je Eintrag: drei Dateisystem-Aufrufe, bei vollem Deckel bis zu
  30 000. Dieselbe Zusicherung — keinem Link folgen, den Baum nicht verlassen —
  liefert das ohnehin gemachte `lstat`. Die Messung liegt jetzt in
  `lib/control-plane-storage.js` und ist damit erstmals testbar.

## [7.12.12] — 2026-09-09

### Hinzugefügt

- **Vier interne Features sind wieder erreichbar.** `reminder-dispatch`,
  `feedback-report`, `proactive-check` und `meta-reflect` liessen sich
  ausschliesslich über ein Chat-Kommando auslösen, und das setzt einen
  angebundenen Kanal voraus — über Cron oder Kommandozeile gab es keinen Weg
  zu ihnen. Sie waren damit weder zu betreiben noch zu prüfen. Ein Cron mit
  `--message "/plur1bus_status"` hilft nicht: der Turn geht an das Modell,
  nicht in den nativen Dispatch (am 09.09.2026 gemessen). Alle vier brauchen
  `workspaceDir`, das der Feature-Cron-Pfad seit 7.12.9 auflöst; sie stehen
  jetzt in `FEATURE_CRON_NAMES` und laufen über
  `openclaw plur1bus-feature-cron --agent <id> --feature <name>`.

## [7.12.11] — 2026-09-09

### Behoben

- **Der Recall-Hook wurde vom Host getötet, bevor der eigene Rückfall greifen
  konnte.** `runtime.recallTimeoutMs` stand auf 20 s, das Hook-Fenster des
  Hosts für `before_prompt_build` liegt per Vorgabe bei 15 s
  (`plugins.entries.*.hooks.timeoutMs`). Jeder langsame Recall lief also in
  `[hooks] before_prompt_build handler … failed: timed out after 15000ms` —
  am 08.09.2026 17-mal, am 09.09. 24-mal — und der Turn bekam **gar nichts**
  statt eines Teilergebnisses. Das harte Budget gehört unter das Fenster des
  Hosts. Dazu wird das weiche Budget nicht mehr als feste Differenz von 10 s
  darunter gebildet, sondern anteilig: die feste Differenz setzte ein grosses
  hartes Budget voraus und wäre bei 12 s auf Millisekunden zusammengefallen.
  Beim bisherigen Wert von 20 s ergibt die neue Formel unverändert 10 s.

- **Ein erschöpftes Capture-Budget sah aus wie Datenverlust.** Lief die
  Erfassung in ihr Zeitlimit, scheiterte jeder verbleibende Eintrag am selben
  Abbruch und schrieb eine eigene Fehlerzeile — am 09.09.2026 vier Stück für
  bernhardine, gefolgt von `capture failed for agent=…`. Tatsächlich stand das
  bereits Gespeicherte, und der Rest kam beim nächsten Turn dran. Der Abbruch
  wird jetzt einmal sauber gemeldet (`capture budget exhausted … der Rest folgt
  beim naechsten Turn`, auf Info-Ebene) und von einem echten Speicherfehler
  unterschieden, der weiterhin als Warnung erscheint.

## [7.12.10] — 2026-09-09

### Behoben

- **Die Health-Karte stand auch nach dem Verzeichnis-Fix auf „degraded".** Es
  waren zwei Ursachen gleichzeitig aktiv; 7.12.9 behob nur die erste. Die
  zweite ist der Deckel der Größenmessung: `measureControlHealthStorage`
  steigt nach 10 000 Verzeichniseinträgen aus, damit der Scan beschränkt
  bleibt, und der Store hatte am 09.09.2026 bereits 12 646. Das setzte
  `storage_scan_incomplete` und damit den Gesamtzustand herab, obwohl jede
  einzelne Partition sauber war. Eine abgeschnittene Messung ist aber eine
  Messgrenze, kein Gesundheitsproblem — der Snapshot trägt `storage.complete:
  false` bereits selbst bis in die Oberfläche. Der Gesamtzustand wird deshalb
  nicht mehr daraus herabgestuft; ein echter Fehler beim Messen
  (`storage_measure_failed`) bleibt degradierend.

- **Der Installer kannte `auto-accept-stale` nicht** (nachgezogen aus 7.12.9,
  siehe dort): der Job steht jetzt in `NATIVE_FEATURES` und in
  `REQUIRED_FEATURE_CRONS`, wird über sein Kommando erkannt und pro Agent um
  zwei Minuten gestaffelt, mit Basis 04:50 statt der von `gc-run` belegten
  04:45.

## [7.12.9] — 2026-09-09

### Hinzugefügt

- **`/plur1bus internal embedding-drain` als Wartungslauf.** Die
  Neo-Embedding-Warteschlange wurde bisher ausschliesslich als Nebenjob nach
  jeder Erfassung abgearbeitet — gedeckelt auf `maxItems` und auf das, was vom
  Capture-Budget übrig blieb. Kommt mehr herein als abfliesst, holt sie nie auf:
  am 09.09.2026 standen für bernhardine knapp 3000 Einträge offen, seit Wochen
  zwischen 3000 und 4200 pendelnd, und es gab keinen Griff, das gezielt
  abzubauen. Ohne Vektor fällt der mit 0,75 gewichtete Anteil der
  Neo-Bewertung auf null, der Datensatz rankt nur noch über
  Token-Überlappung. Der neue Lauf ist model-frei wie die übrigen
  Feature-Crons (`openclaw plur1bus-feature-cron --agent <id> --feature
  embedding-drain`), nimmt sich die Warteschlange am Stück vor, bleibt mit einer
  Frist von 480 s unter dem RPC-Timeout und meldet den Rest, damit man ihn bis
  `pending=0` wiederholen kann.

### Behoben

- **Der erste `agent_end` nach einer Ruhephase speicherte nichts.** Der
  Neo-`agent_end`-Worker lief auf dem vollen Capture-Signal. Ist der Neo-Store
  kalt — nach einem Gateway-Neustart oder einer langen Gesprächspause —, braucht
  er den Grossteil des 60-Sekunden-Budgets: am 09.09.2026 um 11:27:20 für
  bernhardine 56 Sekunden (`worker captured turns=221`). Die Erfassung danach
  fand 203 Texte, bekam noch vier Sekunden und brach ab
  (`capture worker timed out`, `failed to store capture: AbortError`, nichts
  gespeichert). Zwei Minuten später, warm, dauerte dieselbe Arbeit eine Sekunde
  und die Erfassung lief durch (`stored=4`). Der Worker bekommt jetzt ein
  eigenes Teilbudget (`neo.agentEndBudgetMs`, Vorgabe 20 000 ms). Überzieht er
  es, bricht nur er ab, die Erfassung behält den Rest, und Neo holt beim
  nächsten Turn warm auf. Ein Abbruch durch das Teilbudget wird getrennt von
  einem echten Worker-Fehler protokolliert.

- **Feature-Crons liefen ohne Workspace-Verzeichnis.** Der Gateway-Handler hinter
  `plur1bus-feature-cron` baute den Kommandokontext nur aus `agentId`, Kanal und
  Konfiguration. Der Chat-Pfad liefert `workspaceDir` mit, dieser RPC-Pfad nicht
  — und die Features, die es lesen, standen still: `afterthought` übersprang sich
  bei **jedem** Lauf für alle drei Agenten mit `{"skipped":true,"reason":
  "missing_workspace"}` (seit dem 07.09.2026, der Cron meldete dabei „ok", was
  es unsichtbar machte), `persona-evolve` warf seit dem 06.09.2026
  `The "path" argument must be of type string. Received undefined`. Der Handler
  löst das Verzeichnis jetzt selbst über `resolveAgentWorkspaceDir` auf; gelingt
  das nicht, sagt eine Warnung im Log, dass workspace-gebundene Features
  übersprungen werden, statt sie still ins Leere laufen zu lassen.

- **`auto-accept-stale` lief über das Modell und wurde vom Installer nicht
  verwaltet.** Der Job ist model-frei — er liest unbestätigte Critical-Karten
  und markiert sie —, fehlte aber in `FEATURE_CRON_NAMES` und in
  `NATIVE_FEATURES`. Damit blieb als einzige Cron-Form der `agentTurn`, der
  `/plur1bus internal auto-accept-stale` an das Modell schickte statt in den
  nativen Dispatch: `cron: job execution timed out (last phase:
  model-call-started)`, neun Läufe in Folge für alle drei Agenten. Der Job ist
  jetzt zusätzlich Teil von `REQUIRED_FEATURE_CRONS`, wird also vom Installer
  angelegt und — wie bei `consolidate-daily` — über sein Kommando erkannt:
  gewachsene Namen wie `auto-accept-stale-criticals-<agent>` werden auf die
  native Form umgezogen, statt dass daneben ein kanonischer Zwilling entsteht.
  Die Basisminute liegt bewusst auf 04:50 statt 04:45, weil dort schon
  `gc-run` läuft und beide Jobs am 09.09.2026 gleichzeitig starteten; per Agent
  wird um zwei Minuten gestaffelt, damit nicht drei Starts auf dieselbe Minute
  fallen und den 60-Sekunden-Watchdog auslösen.

- **Die Health-Karte stand dauerhaft auf „degraded".** Der Partitions-Scan
  überging nur reservierte Namen mit führendem Unterstrich (der `_neo`-Fix).
  Die beiden eigenen Punkt-Verzeichnisse des Stores, `.plur1bus-authority` und
  `.plur1bus-shared`, fielen weiter durch `PUBLIC_ID_RE` und setzten
  `partition_id_unsupported` — in jedem einzelnen Durchlauf. Reservierte
  Verzeichnisse werden jetzt an beiden Präfixen erkannt; ein Name, der wirklich
  nicht zum Kontrakt passt, meldet weiterhin.

## [7.12.8] — 2026-09-09

### Behoben

- **Die KNOWLEDGE.md-Warteschlange wurde nie um tote Einträge bereinigt.**
  `knowledge_update` schließt entwertete Erinnerungen von der Promotion aus
  (kanonisches KNOWLEDGE.md kennt keinen Status je Kapitel), entfernte
  anschließend aber nur die tatsächlich übernommenen Schlüssel. Alles, was nie
  promotbar werden kann — entwertet (ein Soft-Delete setzt `status="deleted"`
  **und** `epistemicStatus="invalidated"`) oder gar nicht mehr in der Tabelle —
  blieb dauerhaft in `.adaptive-learning/knowledge-pending.json` stehen und
  zählte weiter in `pendingCount`. Der Wartungs-Hinweis meldete dem Agenten
  damit Erkenntnisse, die es nicht mehr gab. Solche Einträge fliegen jetzt beim
  nächsten Lauf raus, und zwar vor dem frühen Ausstieg „nichts zu übernehmen",
  damit sich eine Warteschlange aus lauter Leichen überhaupt bereinigen kann.
  Bereinigt wird ausschließlich, was die Abfrage wirklich erfragt hat: IDs
  jenseits der 100er-Kappung und eine fehlgeschlagene Abfrage lassen die
  Warteschlange unangetastet, damit offene Arbeit nie stillschweigend verloren
  geht.

### Verifikation

- Neue Tests für die Auswahl der toten Schlüssel (entwertete Zeile, fehlende
  Zeile, promotbare Zeile, fehlender Status als Altbestand, ID jenseits der
  Kappung, nie gelaufene Abfrage, Reihenfolge und Dedupe, unbrauchbare
  Einträge) und für `selectSafeUuids` als geteilte Quelle der abgefragten IDs.
  Volle Suite mit den drei bekannten absichtlichen Baseline-Fehlschlägen.

## [7.12.7] — 2026-09-07

### Behoben

- **MEMORY.md und USER.md fehlten im automatischen Sitzungskontext.** Der Host
  fragt den Besitzer des Memory-Slots vor der Injektion nach einer
  Provenienz-Klassifizierung (`classifyWorkspaceMemoryPaths`). PLUR1BUS bot sie
  nicht an, der Host antwortete `unsupported`, protokollierte „excluding
  automatic memory context: selected memory runtime does not support
  provenance classification" und ließ beide Dateien in jeder Sitzung weg — der
  Agent kannte sein kuratiertes Gedächtnis nur, wenn er die Datei von Hand
  las. Die Runtime klassifiziert Workspace-Memory-Pfade jetzt nach denselben
  Regeln wie memory-core (kuratierte Wurzeldateien und `memory/**.md` →
  `agent`, Träume → `system`, alles außerhalb des Workspace oder ohne
  Memory-Bezug → `untrusted`).

### Geändert

- **Embedding-Anfragen haben ein Zeitlimit.** `embedding.requestTimeoutMs`
  (Standard 15 s) begrenzt jede Anfrage an OpenAI-kompatible Provider; das SDK
  wiederholt nicht mehr selbst, das macht der Provider bereits. Bisher galt der
  SDK-Standard von zehn Minuten, und eine hängende Anfrage hielt einen Recall
  bis zum 20-Sekunden-Worker-Timeout fest (`started=yes elapsedMs=0`).

### Behoben

- **Recall lieferte keine Erinnerungen mehr.** LanceDB gibt Int64-Spalten
  (`expiresAt`, `validFrom`, `validUntil`, `updatedAt`, `remindAt`, …) als
  BigInt zurück. Die Lebenszeitprüfung der Recall-Pipeline akzeptierte nur
  Zahlen; ein BigInt `0n` galt als „abgelaufen", und **jeder** Kandidat wurde
  vor Score-Schwelle, ACL und Reranking verworfen. Auto-Recall injizierte in
  jedem Turn null Erinnerungen, `memory_recall` meldete „no results", obwohl
  die Zeilen mit Scores um 0,5 in der Tabelle standen. `projectRecallEntry`
  bringt alle Int64-Felder jetzt zentral auf sichere Zahlen, `isRecallEntryLive`
  nimmt auch BigInt an. `MemoryDB.search` war nicht betroffen — deshalb fielen
  manuelle Prüfungen nie auf.

### Behoben

- **Umlaute überlebten die Query-Verfeinerung nicht.** `lib/query-refiner.js`
  zerlegte den Text mit NFKD und warf danach die kombinierenden Zeichen weg —
  aus „Gespräch" wurde „Gespra ch", aus „läuft" „la uft", und Stopwörter mit
  Umlaut („über", „für", „können") matchten nie. Kombinierende Zeichen bleiben
  erhalten, das Ergebnis wird nach NFC zurückgeführt. Betraf jede deutsche
  Anfrage mit ä, ö, ü, sobald die Verfeinerung ansprang.

### Geändert

- **Recall-Timeouts nennen die Slot-Lage.** Läuft ein Recall in sein Timeout,
  bevor er je einen Worker-Slot bekam, sagt die Warnzeile jetzt `started=no`,
  dazu `queueWaitMs`, `activeCount` und `maxConcurrent`; der Job wird aus der
  Queue genommen statt später sinnlos anzulaufen. Damit lässt sich aus dem Log
  ablesen, ob `runtime.maxConcurrentRecall` für den Host zu klein ist.

## [7.12.4] — 2026-09-07

### Behoben

- **Zeitkontext:** Der `<temporal-context>`-Block nennt jetzt ausdrücklich, dass
  Transkript-Nachrichten keine Zeitstempel tragen und Kompaktierungs-Zusammenfassungen
  kein Datum enthalten — die Position im Verlauf sagt nichts über das Alter. Dazu die
  Regel, nie eine konkrete Zeit oder ein Datum für frühere Gesprächsinhalte zu
  behaupten, die nicht aus dem Block selbst, dem `created-at`/`age`-Attribut einer
  Erinnerung oder einer Werkzeugausgabe stammt. Ohne diese Hinweise haben Agenten die
  Lücke mit erfundenen Zeitangaben gefüllt.
- **`scripts/run-semantic-discover-once.mjs` importierte `homedir` nicht.** Das Skript
  verwendete `homedir()` aus `node:os` ohne Import und brach ohne gesetzte
  `PLUR1BUS_VAULT_PATH`/`PLUR1BUS_DB_BASE` mit `ReferenceError` ab. Der Import ist
  nachgezogen; der gleichlautende lokale Hotfix der Referenzinstallation (seit 04.09.)
  geht damit in den Release-Stand auf.

## [7.12.3] — 2026-09-07

### Behoben

- **KNOWLEDGE.md wurde nie wieder aktualisiert.** `schicht15.maxPromotionsPerRun`
  verglich die lebenslange Zahl übernommener Karten mit dem Limit; ein
  Workspace, der je so viele Karten übernommen hatte, war dauerhaft blockiert
  (live seit dem 27.06.2026 mit „7/3“). Das Limit zählt jetzt ein
  24-Stunden-Fenster; Übernahmen ohne Zeitstempel aus alten Ständen zählen
  nicht mehr, ein festgefahrener Workspace läuft beim nächsten Lauf wieder.
  Die Dedup-Listen bleiben lebenslang.
- **REM-Träume landeten im Neo-Store statt im Agenten-Workspace.** Für die
  agenteneigene Partition wurde das Store-Verzeichnis als Workspace übergeben;
  DREAMS.md-Tagebuch, Vault-Notiz (`memory/dream-diary/rem/`), Stimmung und
  Seelen-Skizze gingen dorthin, die Traumseite des Hosts sah nie einen
  PLUR1BUS-Traum und die Erzählung lief ohne Stimmung. Die eigene private
  Partition schreibt jetzt in den Agenten-Workspace (`resolveRemOutputRoot`),
  fremde Agenten-Partitionen und Nutzer-Pools bleiben im Store.
- **Light-Dream-Tagebuch akzeptierte nur die Schreibweise „agent“**, die
  ACL-Bindungen liefern aber „agent-private“; beide gelten jetzt
  (`diaryScopeAllowed`).

## [7.12.2] — 2026-09-07

### Geändert

- **Critical Push zeigt die Vorschau auch für Gesundheit und Finanzen.** Bisher
  stand dort „Der Inhalt wird aus Datenschutzgründen ausgeblendet“, und der
  Besitzer sollte über eine Karte entscheiden, die er nicht sehen konnte. Der
  Push geht ausschließlich in den Direktchat des Besitzers und zitiert dessen
  eigene Aussage; deshalb wird die bereinigte 160-Zeichen-Vorschau jetzt für
  alle Typen außer Zugangsdaten gezeigt. Zugangsdaten bleiben immer
  ausgeblendet. Neue Option `criticalPush.hideTypes` (Liste von Typen) stellt
  die alte Politik je Typ wieder her, zum Beispiel
  `["gesundheit", "geld_konto"]`. Die Befehlsliste `/plur1bus critical list`
  zeigte nie Inhalte und bleibt so.

## [7.12.1] — 2026-09-07

### Behoben

- **Scoped-Embedding-Owner startete auf macOS nicht** (#132). Der Owner band
  immer einen abstrakten Linux-Unix-Socket, den macOS mit `listen EINVAL`
  ablehnt. Linux behält seine Adresse unverändert; andere Unix-Plattformen
  wählen den Owner über einen deterministischen, exklusiven Loopback-TCP-Claim
  ohne Datenverkehr, die Datenebene bleibt der private Dateisystem-Socket mit
  256-Bit-Token. Zu lange macOS-Socketpfade (103 Byte) werden vor jeder
  Mutation diagnostiziert (`scoped_embedding_socket_path_too_long`).
- **Sechs macOS-Testfehler** (#131, nur Tests/Doku/CI): kanonische Pfade
  (`realpathSync`), fähigkeitsgesteuerte Skips der Shared-Memory-Integration
  auf Hosts ohne stabile fd-Verzeichnisführung, dazu ein Negativtest, dass
  solche Hosts geteilte Schreibzugriffe ablehnen, ohne ein Shared-Root
  anzulegen. Zwei fokussierte macOS-CI-Jobs neben der Linux-Suite.

### Geändert

- Kompatibilität zusätzlich gegen OpenClaw 2026.9.2 verifiziert (volle Suite
  am 9.2-Host: dieselben drei absichtlichen Baseline-Fehlschläge wie auf 9.1).

## [7.12.0] — 2026-09-05

### Geändert

- **Jina v5 Text Nano ist die Vorgabe bei Neuinstallation.** Nach dem
  [Labortest](docs/release-history.md#choosing-embedding-and-reranking-models) bieten
  Provider-Wizard und Shell-Installer `jinaai/jina-embeddings-v5-text-nano-retrieval`
  als Option 1 und Vorgabe an; OpenAI ist Option 2, E5 der schlüssellose
  Notnagel, Jina v3 bleibt für Bestandsinstallationen wählbar. Der Wizard
  wählt den Zweig über den Schlüssel der Option. Nicht-interaktive Läufe und
  Probeläufe brauchen `PLUR1BUS_ACCEPT_NONCOMMERCIAL_LICENSE=1` für die
  CC-BY-NC-Zustimmung und fallen sonst auf E5 zurück, statt abzubrechen oder
  eine Lizenz stillschweigend zu bejahen.
- **Bestandsnutzern wird die Migration im Dashboard empfohlen.** Der
  Dimensions-Planer zeigt bei aktivem anderem Embedding-Modell den Hinweis auf
  Nano mit dem Weg über Modellvorbereitung und Re-Embedding-Migration
  (Probelauf, Kopie, getrenntes Umschalten). Bestehende Konfigurationen werden
  nicht angefasst, nichts migriert von selbst.

## [7.11.1] — 2026-09-05

### Behoben

- **Lange Karten trieben die lokalen Jina-Embeddings in den OOM-Killer.** Beide
  gepinnten Jina-Modelle nehmen 8192 Token an, und die ONNX-Laufzeit hält die
  Attention für die längste Karte eines Batches mal Batchgröße im Arbeitsspeicher
  vor, ohne ihn je zurückzugeben. Im Labortest zu 7.11.0 wuchs der v3-Prozess
  auf 41 GB und wurde bei Karte 808 von 1 031 vom Kernel abgeschossen; ein
  einziger Batch mit den acht längsten Karten (bis 15 000 Zeichen) brachte Nano
  auf +30 GB und 117 s. Beide Jina-Läufe kappen jeden Text jetzt bei
  `embedding.local.maxTokens`, Vorgabe 512 (32 bis 8192). Derselbe Batch
  braucht damit +0,6 GB (Nano) bzw. +1,1 GB (v3) und 5 bzw. 22 s. Memory-Karten
  sind Zusammenfassungen, 512 Token decken das 90. Perzentil mehrfach ab; wer
  lange Karten vollständig einbetten will, hebt den Wert bewusst an. Die
  Kappung geht in die Identität des geteilten Modell-Pools ein.

## [7.11.0] — 2026-09-05

### Hinzugefügt

- **Jina v5 Text Nano als lokales Embedding-Ziel.** Gepinnt ist der
  veröffentlichte Q8-ONNX-Export von `jinaai/jina-embeddings-v5-text-nano-retrieval`
  (Revision `ac5d898c`, fünf Artefakte mit Größe und SHA-256, rund 265 MB).
  Neuer Runtime-Zweig `jina-v5` im lokalen Embedding-Provider: EuroBERT-Konfig
  wird geprüft, das Modell liefert `sentence_embedding` (normalisiertes
  Last-Token-Pooling) direkt, sonst poolt der Provider über die Attention-Maske;
  Matryoshka 32 bis 768; Anfrage und Dokument über die Präfixe `Query: ` und
  `Document: `, abweichende Präfixe werden verweigert. Zielprofile
  `jina-v5-nano-32…768` im Schema, im Dimensions-Planer und im Dashboard
  (Re-Embedding-Migration wie bisher), Option 4 im Wizard und `jina5` im
  Shell-Installer, jeweils mit Lizenzzustimmung (CC BY-NC 4.0). Eine Option,
  kein Vorschlag: Der Default bleibt unverändert, bis der PLUR1BUS-Labortest
  gegen v3 ausgewertet ist. Bestehende Konfigurationen werden nicht angefasst.

## [7.10.0] — 2026-09-05

### Geändert

- **BGE ist der empfohlene lokale Reranker.** Provider-Wizard und
  Shell-Installer bieten `woxpas-ai/bge-reranker-v2-m3-onnx` als Option 1 und
  Vorgabe an, Cohere ist Option 2, Jina v2 bleibt unter den erweiterten
  Optionen. Die Auswahl läuft über den Schlüssel der Option, nicht über die
  Position. Die [Modellvergleiche](docs/release-history.md#choosing-embedding-and-reranking-models)
  zeigen den Grund. Auf den mehrsprachigen Benchmarks, die für Memory-Karten zählen,
  liegt BGE vorn oder gleichauf (MIRACL 69,32 gegen 63,65) und braucht keine
  Lizenzzustimmung. Für bestehende Konfigurationen ändert sich nichts, der
  Laufzeit-Default war schon BGE.
- **Doku nachgezogen.** `docs/configuration.md` zeigt BGE als Vorgabe und Jina
  v2 mit BGE-Fallback als Alternative; die Kompatibilitätstabelle nennt die
  Rollen entsprechend. Die Gegenüberstellung nennt außerdem die
  empfohlene Embedding-Dimension für Jina v3 (1024, sparsam 512).

## [7.9.2] — 2026-09-05

### Behoben

- **Gelöschte Karten wurden klassifiziert und als Critical gepusht.** Eine per
  `memory_forget` entfernte Karte behält `type = "memory"`, ihr `status` wird
  `deleted`. Der classify-recent-Cron hielt solche Zeilen für frische
  Kandidaten, typte sie und nannte sie im Push; der Review-Pfad liest nur
  aktive Zeilen und kannte die Referenzen nicht („nicht im Pending-Bestand“).
  Kandidatenabfrage und Klassifikator übergehen jetzt jede Zeile, deren
  Status nicht aktiv ist; das Laufergebnis meldet sie als `skippedInactive`.
  Live beobachtet am 05.09.2026 bei zwei von drei gepushten Karten.

## [7.9.1] — 2026-09-05

### Behoben

- **Die zitierte Push-Antwort aus 7.9.0 griff im Telegram-Chat nicht.** Für
  eine Chat-Nachricht feuert der Host den Hook `before_dispatch` (mit dem
  zitierten Text als `replyToBody`); `before_agent_reply` gehört zum
  Agent-Runner-Pfad und bekam die Nachricht nicht zu sehen, sie lief in die
  normale Antwort. Derselbe Handler hört jetzt auf beide Hooks; beide sind
  Claiming-Hooks, der erste mit einem zitierten Push antwortet. Live
  beobachtet: „Alle rejecten" ging an den Agenten statt an PLUR1BUS.

## [7.9.0] — 2026-09-05

### Hinzugefügt

- **Critical Push: alle auf einmal, auch als zitierte Antwort.**
  `/plur1bus critical accept all`, `reject all` sowie mehrere Referenzen in
  einem Befehl (`accept 9a019 9a028`) bearbeiten jede ausstehende Prüfung des
  autorisierten Scopes; unbekannte oder nicht eindeutige Referenzen werden
  gemeldet, der Rest wird ausgeführt. Wer einen Push im Chat zitiert und
  darunter „bitte alle akzeptieren“, „alle ablehnen“, „accept all“ oder bei
  genau einer zitierten Karte „akzeptieren“/„nicht hervorheben“ schreibt,
  bekommt das vor dem Agenten ausgeführt: Die Referenzen kommen aus dem
  zitierten Push (`Referenz: …`), die Entscheidung aus der Antwort, die
  Autorisierung ist dieselbe wie beim Befehl (destruktiv, in Gruppen
  verweigert). Ausgeführt wird nur, wenn das Zitat die feste Kopfzeile eines
  PLUR1BUS-Pushes trägt; eine von Hand getippte „Referenz:“-Zeile in einer
  anderen Nachricht ist kein Push. Alles Unklare, etwa eine verneinte
  Zustimmung, mehrere Karten ohne „alle“ oder eine Rückfrage, geht wie
  bisher an den Agenten.
  Neu: `lib/critical-reply-intent.js`, Hook `before_agent_reply`.

## [7.8.11] — 2026-09-05

### Hinzugefügt

- **„Cards by user" nennt die Partitionen beim Namen.** Ein Nutzerprinzipal
  ist der Hash aus Kanal, Konto und Nutzerkennung; die Host-Konfiguration
  kennt je Kanalkonto die erlaubten Direktchat-Nutzer (`allowFrom`) und die
  Bindung des Kontos an einen Agenten. Daraus entsteht je Nutzer ein
  vorhersagbarer Pool-Schlüssel, und die Karte zeigt ihn als
  `<agent>.<kanal>.<konto>` (nummeriert, wenn ein Konto mehrere Nutzer
  zulässt; ohne eindeutige Bindung nur `<kanal>.<konto>`). Die
  Nutzerkennung selbst erscheint nie. Der Health-Scan bekommt dafür einen
  `userIdentityForKey`-Auflöser wie schon für Workspaces.

## [7.8.10] — 2026-09-05

### Behoben

- **„Cards by workspace" zeigte nur Hash-Schlüssel und Nullen.** Die
  geteilten Workspace-Partitionen heißen im Store `w-<hash>`; einen Namen
  bekam die Karte bisher nur aus dauerhaften Workspace-Richtlinien, die es
  meist nicht gibt. Jetzt liefert der Alias-Schnappschuss die Namen: die
  Partition eines Alias erscheint als `main`, die Partition seiner
  Verzeichnis-Identität von vor dem Alias als `main.dir`; eine nackte
  `workspace:v1:<id>`-Identität wird als `<id>` gezeigt. Pfade bleiben
  draußen. Sind alle Zähler null, sagt die Karte, dass die Partitionen zwar
  existieren, aber noch keine Karte per `/share` dorthin kopiert wurde; die
  Nullen waren korrekt, nur unerklärt.

## [7.8.9] — 2026-09-05

### Behoben

- **`openclaw plur1bus-obsidian` lief ins Leere.** Die CLI rief den
  RPC-Helfer des Hosts als `(method, params)` auf; seine Signatur ist
  `(method, opts, params, extra)`. Die Parameter landeten im Options-Slot,
  jede Methode sah eine leere Anfrage: `use` und `confirm` antworteten
  „Invalid agent ID", `detect` druckte nichts, weil der Host den
  Rückgabewert einer Aktion nicht ausgibt. Die CLI ruft jetzt
  `(method, { json, timeout }, params, { progress: false, scopes })` mit dem
  passenden Scope je Methode und schreibt das Ergebnis als JSON.

## [7.8.8] — 2026-09-05

### Behoben

- **Die geplante Verknüpfungssuche blieb trotz Quittung blockiert.** 7.8.6
  gab dem Cron-Pfad die Freigabe des Bridge-Dienstes (`dashboards build`);
  die trägt nur `vault_write`, die Suche braucht zusätzlich
  `semantic_index_write`, das nur der Plan `semantic-discovery confirm` mit
  bestätigter Aktion vergibt. Der geplante Lauf gilt jetzt als die stehende
  Bestätigung des Operators (Feature-Schalter und Cron sind seine
  Entscheidung); Quittung, `mode: apply` und `allowWrite` bleiben Pflicht.
  Die interaktive Zwei-Schritt-Bestätigung im Chat ist unverändert.

## [7.8.7] — 2026-09-05

### Behoben

- **Die Vault-Bestätigung per CLI oder Gateway endete mit
  `identity_binding_required`.** Der Sitzungsauflöser der Operator-Wege
  (`--session <key>`, Gateway-Methoden) lieferte nur Agent und Workspace,
  keine Nutzer- und Konversationsidentität; die Bestätigung braucht beides.
  Ein Sitzungsschlüssel eines Direktchats (`agent:<id>:<kanal>:<konto>:direct:<peer>`)
  wird jetzt zu genau dem identitätsgebundenen Kontext aufgelöst, den die
  Chat-Befehle dieser Konversation bekommen (Nutzer, Kanal, Konto,
  Konversationsprinzipal mit der gespeicherten Sitzungs-ID). Andere
  Sitzungsarten (Main, Heartbeat, Cron, Gruppen) behalten den reinen
  Agenten-/Workspace-Kontext. Neu: `resolveSessionOwnerMemoryContext` und
  `describeDirectSessionRoute` in `lib/memory-request-context.js`.

## [7.8.6] — 2026-09-05

### Behoben

- **Die geplante Verknüpfungssuche schrieb nie eine Verknüpfung.** Der
  Cron-Pfad von `discover-semantic-links` rief den Discoverer ohne
  Schreibfreigabe auf; die Policy-Schicht liest das zu Recht als „blockiert"
  (`bound_confirmation_required`), und zwar unabhängig von Quittungen und
  Schaltern. Der Handler baut jetzt je Workspace dieselbe quittungsgebundene
  Freigabe wie der Bridge-Dienst (Workspace-Identität, `mode`, `dryRun`,
  `allowWrite`, Quittung für genau diesen Vault). Ohne Quittung bleibt die
  Suche wie vorgesehen blockiert; die Quittung entsteht über
  `plur1bus.obsidian.prepare`/`confirm` beziehungsweise die CLI.
- **Der Vault-Bestätigungsfluss war nie ausführbar** („Invalid agent ID:
  \"\"" bei `prepare` und `confirm`). Der Host übergibt einer
  Gateway-Methode ein Kontextobjekt (`{ params, respond, … }`), die Handler
  lasen die Parameter aber direkt; zudem nennt die CLI den Sitzungsschlüssel
  `session`, der Kontextauflöser erwartet `sessionKey`. Beide Formen werden
  jetzt entpackt, und die Agentenkennung fällt auf das Präfix
  `agent:<id>:` des Schlüssels zurück.

## [7.8.5] — 2026-09-05

### Behoben

- **Die Obsidian-Karte sah die Vaults einer Mehragenten-Installation nicht.**
  Die Kandidatensonde prüfte nur `<OpenClaw-Home>/workspace`; die Vaults in
  `workspace-<agent>` blieben unsichtbar („1 target detected" bei drei
  Vaults). Ohne konfigurierte Liste werden jetzt alle `workspace*`-Verzeichnisse
  unter dem OpenClaw-Home auf `.obsidian/` geprüft.
- **„Configured but not yet confirmed" trotz abgeschalteter
  Bestätigungspflicht.** Bei `requireVaultPathConfirmation: false` handelt
  die Bridge ohne Quittung; die Karte zeigte den Zustand dennoch als
  „degraded". Ein konfiguriertes Ziel gilt jetzt als „ready", die Karte nennt
  die Zahl der konfigurierten Ziele. Die Projektion trägt dafür
  `configuredCount` und `confirmationRequired`, pfadfrei wie zuvor.

### Hinweis zur Konfiguration

Die Bridge kennt Vaults nur über `obsidianBridge.workspaces` (Liste aus
`id`, `agentId`, `path`) oder `vaultPath`; der Standard ist eine leere Liste.
Die Reviews laufen davon unabhängig über den Host-Workspace des Agenten, die
Verknüpfungssuche und die Zielanzeige nicht.

## [7.8.4] — 2026-09-05

### Behoben

- **Der Compact-Knopf meldete „compaction failed"** mit dem Grund „optimize
  unavailable on this adapter": Der Pool verleiht rohe `MemoryDB`-Instanzen,
  `optimizeTable` gehört aber dem db-adapter. Der Läufer ruft jetzt den
  db-adapter, der die Tabelle der Partition selbst auflöst und für ein
  Verzeichnis ohne Tabelle `no-table` meldet. Live geprüft: Der Knopf
  kompaktiert.

## [7.8.3] — 2026-09-05

### Behoben

- **Der Host beantwortet einen `fetch`-POST aus dem Sandbox-Frame mit 401.**
  Das Reiter-Cookie gilt dort nur für GET (ein POST kommt mit `Origin: null`
  und wird abgewiesen); 7.8.2 scheiterte deshalb im Reiter mit 401. Die
  Aktion reist jetzt als GET im Query (`action`, `form_token`, Felder,
  `via=fetch`), der Handler antwortet 204 und parkt das Ergebnis für den
  nächsten Seitenaufruf. Ohne `via=fetch` oder ohne Token rendert ein GET nur
  die Seite; eine lesende Seite führt nie etwas aus. Der POST-Weg bleibt für
  eigenständige Tabs. Live im Plugin-Reiter von OpenClaw 2026.9.1 geprüft.

## [7.8.2] — 2026-09-05

### Behoben

- **7.8.1 griff im Reiter noch nicht.** In einem Sandbox-Frame verweigert der
  Browser die Abgabe, *bevor* er das `submit`-Ereignis auslöst; der Zuhörer
  aus 7.8.1 kam also nie an die Reihe. Abgefangen wird jetzt der Klick auf den
  Absende-Knopf, der `submit`-Zuhörer bleibt für eigenständige Tabs. Live im
  Plugin-Reiter von OpenClaw 2026.9.1 geprüft.

## [7.8.1] — 2026-09-05

### Behoben

- **Kein Knopf im PLUR1BUS-Reiter hat je etwas ausgelöst.** OpenClaw bettet
  den Reiter als Iframe mit `sandbox="allow-scripts"` ein, ohne
  `allow-forms`. Der Browser blockiert dort jede Formularabgabe still
  („Blocked form submission … the 'allow-forms' permission is not set"),
  betroffen waren die Reranker- und Embedding-Schalter aus 7.6.0 und der
  Compact-Knopf aus 7.8.0; nur in einem eigenständigen Browser-Tab
  funktionierten sie. Eine schreibfähige Seite trägt jetzt ein
  nonce-gebundenes Skript, das das Formular per `fetch` abschickt (gleiche
  Felder plus `via=fetch`, Cookie inklusive, Antwort ungelesen) und die Seite
  danach selbst neu lädt. Das Ergebnis wartet bis zum nächsten Seitenaufruf
  im Gateway (90 s) und erscheint dann als Banner. Die CSP nennt das Skript
  per Nonce und als `connect-src` genau den Host, von dem die Seite kam; eine
  rein lesende Seite bleibt ohne Skript. Das Einmal-Token gilt unverändert.

## [7.8.0] — 2026-09-04

### Hinzugefügt

- **Compact-Knopf hinter jeder LanceDB-Zeile.** Im PLUR1BUS-Reiter steht bei
  „Cards by agent" hinter jeder privaten Partition ein Knopf, der die
  Fragment-Kompaktierung von LanceDB (`table.optimize()`) für genau diese
  Partition startet. Der Adapter hatte die Funktion seit August, nichts rief
  sie auf; Partitionen wuchsen in tausende Mini-Dateien. Es läuft immer nur
  eine Kompaktierung, sie arbeitet im Hintergrund mit dem Zehn-Minuten-Budget
  des Adapters, die Zeile zeigt „compacting…", danach das Ergebnis
  (Fragmente vorher → nachher, freigegebene Bytes). Nur Partitionen, die der
  Health-Scan gelistet hat, werden angenommen. Braucht
  `controlUi.writeActions: "all"` und das Einmal-Token des Formulars.

### Behoben

- **Der Feature-Cron-Installer lief auf großen Installationen nie bis zum
  Plan.** Die Fähigkeitsprobe gab `openclaw plur1bus-feature-cron --help`
  fünf Sekunden; der Aufruf lädt den ganzen Host samt Plugins und brauchte
  live 11,6 s. Jeder Lauf endete im Sicherheitszweig und deaktivierte am
  29.08.2026 die Direktjobs `afterthought` und `classify-recent` aller Agenten
  mit dem Suffix `[plur1bus:host-dispatch-unavailable]`. Budget jetzt 30 s;
  der nächste Lauf nimmt die Sicherheitsrücknahme vor.
- **Deaktivierte eigene Jobs galten als vorhanden.** Ein seit Monaten
  abgeschalteter `plur1bus rem-dream` blockierte die Neuanlage für diesen
  Agenten dauerhaft. Ist für ein Feature ohne Zustellung kein aktiver
  eigener Job mehr da, wird der beste Kandidat wieder eingeschaltet
  (kanonischer Name vor Legacy-Name). Zustellungs-Jobs bleiben beim
  Sicherheitsvertrag.
- **Konsolidierung wurde verdoppelt.** `consolidate-daily` verlangte Name
  UND Befehl; neben `daily-memory-consolidation-<agent>` wären drei
  Duplikate zu denselben Minuten entstanden. Der exakte Befehl reicht jetzt
  als Besitz; die Zeitplan-Migration bleibt auf PLUR1BUS-eigene Namen
  beschränkt.
- **Der Garbage-Collector wanderte zum falschen Agenten.** Meldet
  `openclaw agents list` keinen Agenten als Standard, sortierte der Installer
  alphabetisch und legte den Einzeljob neben dem bestehenden an. Ein Job auf
  irgendeinem Agenten erfüllt die Spec jetzt; ohne Host-Standard gilt `main`
  als Standard (Reihenfolge der Zeitversätze wie von Hand gesetzt).
- **„degraded" durch das eigene `_neo`-Verzeichnis.** Der Health-Scan zählte
  den Neo-Workspace im Store als unzulässige Partition und pinnte die
  Memory-Übersicht dauerhaft auf „degraded". Reservierte Verzeichnisse mit
  führendem Unterstrich werden übersprungen.

### Empfehlung beim Update

Nach `openclaw plugins install` den Gateway **sofort** neu starten. Zwischen
Hot-Reload und Neustart laufen `/plur1bus internal …`-Crons als Prosa beim
Agenten; am 04.09.2026 löschten die Agenten dabei zwei eigene Cron-Jobs. Der
Installer stellt beim nächsten Start alle Feature-Crons auf native
Befehls-Payloads um, die dieses Fenster nicht mehr kennen.

## [7.7.1] — 2026-09-04

### Behoben

- **Die Memory-Übersicht meldete „gateway memory probe failed"** mit 7.7.0.
  OpenClaw packt den registrierten Suchmanager in einen Proxy, der jede
  Funktion gebunden zurückgibt. Ein eingefrorenes Manager-Objekt verletzt
  dabei die Proxy-Invariante, und jeder Zugriff auf `status()` oder `close()`
  warf. Manager und Laufzeit sind jetzt gewöhnliche Objekte; ein Test stellt
  den Host-Proxy nach.

### Korrektur zur Empfehlung aus 7.7.0

- Der Schalter für das verwaltete Träumen des Hosts ist
  `plugins.entries.memory-lancedb-namespaced.config.dreaming.enabled: false`,
  nicht das Flag unter `memory-core`. Der Host liest die `dreaming`-Konfig des
  Memory-Slot-Besitzers; memory-cores eigenes Flag bleibt bei fremdem Besitzer
  ohne Wirkung (live geprüft: der verwaltete Cron lief weiter, bis der
  Schalter im PLUR1BUS-Eintrag stand).

## [7.7.0] — 2026-09-04

### Hinzugefügt

- **PLUR1BUS-Träume erscheinen in OpenClaws Traumseite.** Light- und
  REM-Erzählungen werden in `DREAMS.md` des Agenten-Workspace geschrieben, im
  Eintragsformat des Hosts und innerhalb seines verwalteten Tagebuch-Blocks;
  Einstellungen → Memory → Dreams → Diary zeigt sie an. Nur die private
  Agentenpartition schreibt dorthin, geteilte Partitionen nie. Derselbe Traum
  wird nicht zweimal eingetragen. Der Host bekommt über seine öffentliche
  Ereignis-API ein `memory.dream.completed`. Schalter
  `dreaming.narrative.diary`, Standard `true`.
- **Speicher-Laufzeit für den Host.** PLUR1BUS registriert die Laufzeit, die
  OpenClaw vom Besitzer des Memory-Slots erwartet. Übersicht und Szene der
  Memory-Seite zeigen damit Anbieter, Modell, Embedding-Zustand und
  Kartenzahl von PLUR1BUS statt „memory plugin unavailable". Die Suche des
  Hosts läuft über die eigene Recall-Pipeline, nur auf der privaten Partition
  des Agenten; Treffer werden als `plur1bus://<agent>/<karte>` adressiert und
  das Lesen einer Adresse liefert den Kartentext. Sitzungs-Treffer werden nie
  freigegeben, `close()` gibt keine geteilten Handles frei.

### Bekannte Grenzen

- Die Zähler unter „Erweitert" und die Phasen-Chips der Szene lesen
  memory-cores internen Kurzzeitspeicher beziehungsweise dessen verwalteten
  Cron. Dafür bietet der Host keine öffentliche Schnittstelle.
- Das Tagebuch lädt im Host nur, wenn ein Agent ausgewählt ist; die Anfrage
  ohne Agentenkennung weist der Host selbst ab.

## [7.6.0] — 2026-09-04

### Hinzugefügt

- **Umschalten direkt im Operator-Dashboard**, hinter dem neuen Schalter
  `controlUi.writeActions` (Standard `off`, damit sich für bestehende
  Installationen nichts ändert).
  - `reranker`: Die Reranking-Wahl ist von der Seite aus umschaltbar, zwischen
    lokalem BGE, lokalem JinaAI (beide ohne Schlüssel) und Cohere, sofern ein
    Schlüssel hinterlegt ist. Reine Laufzeitwahl, keine Datenwanderung.
  - `all`: zusätzlich das Embedding-Zielprofil und die Schritte der
    Re-Embedding-Migration, also Probelauf, Kopie und getrenntes Umschalten.
    Das Bestätigungs-Token der Migration bleibt im Gateway und steht nie im
    Browser; der zweite Klick ist die Bestätigung.
  - Jede Änderung braucht ein einmaliges Formular-Token aus genau dem
    Seitenaufruf, in dem geklickt wurde. Das vom Host gesetzte Reiter-Cookie
    ist `SameSite=None`, ein fremder Formular-POST käme sonst mit gültigen
    Anmeldedaten an. Solange `writeActions` auf `off` steht, verbietet die
    Content-Security-Policy Formularziele ganz und die Seite nimmt kein POST an.

### Behoben

- **Die Reranking-Karte nannte einen Wert, den das Schema ablehnt.** Seit 7.5.1
  stand dort, `reranker.provider` nehme `jina`. Der Jina-Reranker ist aber ein
  lokales Modell und wird über `reranker.local.model` bei Provider
  `local-transformers` gewählt. Die Karte nennt jetzt die tatsächlich gültigen
  Werte samt Modellnamen.

## [7.5.6] — 2026-09-04

### Geändert

- **Kompatibilitätsvertrag auf OpenClaw 2026.9.1 nachgezogen.** Für die am
  03.09.2026 erschienene Version war keine Codeänderung nötig. Belegt durch den
  echten 2026.9.1-Plugin-Loader und die vollständige Suite gegen diesen Host
  (4176 Zusicherungen grün; die zwei Fehlschläge sind der absichtliche
  Baseline-Pin und ein Laborartefakt). Die Dokumentation nennt jetzt
  2026.9.1 stable statt der nie ausgeführten Beta 2026.9.1-beta.1. Die
  Build-Baseline bleibt `openclaw@2026.8.2`.

## [7.5.5] — 2026-09-04

### Behoben

- **Credential Readiness meldete ein laufendes Embedding als fehlend.** Die
  Tabelle las nur `embedding.apiKey` und `embedding.apiKeyEnv`. Die Laufzeit
  nimmt den Schlüssel aber aus `OPENAI_API_KEY` (Fallback-Embedder:
  `OPENAI_API_KEY_FALLBACK`), wenn keiner der beiden Pfade gesetzt ist; so
  trägt eine Standardinstallation ihren Schlüssel. Die Projektion folgt jetzt
  denselben Regeln: eine gesetzte Standardvariable zählt als `configured` mit
  Quelle `env_default`, die Pfadspalte nennt den Variablennamen, der Wert wird
  nie gelesen. Provider ohne Schlüsselbedarf (`local-transformers`,
  abgeschalteter Reranker) stehen auf `not_required`, ein nicht eingeschalteter
  Fallback auf `optional` statt `missing`.

## [7.5.4] — 2026-09-03

### Geändert

- **Das Dashboard wartet nicht mehr auf den Speicher-Scan.** Der Health-Scan
  öffnet jede Partitionstabelle und vermisst das Store-Verzeichnis; gemessen
  2 bis 21 s je nach Gateway-Last, und der Cache hielt nur 10 s. Der letzte
  Stand wird jetzt sofort ausgeliefert, der Scan läuft dahinter: einmal beim
  Gateway-Start und danach alle 10 Minuten. Die Seite nennt das Alter des
  Snapshots. Ein fehlgeschlagener Scan (kalter Store direkt nach dem Start)
  wird nach 30 s wiederholt statt zehn Minuten lang angezeigt.
- **Die Seite sieht aus wie der Rest der Control UI.** Farben, Radien und
  Schrift folgen den Tokens der OpenClaw-Oberfläche, dunkel als Standard und
  hell nach Systemeinstellung. Der Reiter läuft in einem abgeschotteten Iframe
  ohne Theme-Nachricht; einen im Host erzwungenen Hell/Dunkel-Modus kann er
  deshalb nicht übernehmen, nur die Einstellung des Betriebssystems.

## [7.5.3] — 2026-09-03

### Behoben

- **Der Control-UI-Reiter wurde nie registriert.** OpenClaw 2026.8.2 bietet
  `registerControlUiDescriptor` flach am Plugin-Objekt an; PLUR1BUS las
  ausschliesslich `api.session.controls`. Die HTTP-Route antwortete deshalb
  zwar, das Dashboard meldete aber "Plugin panel unavailable". Beide Wege
  werden jetzt gelesen, der flache zuerst.
- **"missing / host_route" las sich wie ein Defekt.** Faehigkeiten ohne eigenen
  Schluessel, die auf OpenClaws Modellroute laufen, trugen das
  `missing`-Abzeichen. Sie bekommen jetzt einen eigenen Status, und die Quelle
  nennt die Route im Klartext.


## [7.5.2] — 2026-09-03

### Behoben

- **Credential Readiness nannte den falschen Konfigurationspfad.** Die Tabelle
  druckte fest `<bereich>.apiKey`, auch wenn der Schluessel in `apiKeyEnv` lag.
  Der Leser wurde damit auf eine Zeile geschickt, die es in seiner Konfiguration
  gar nicht gibt. Der aufgeloeste Pfad wandert jetzt mit dem Ergebnis mit und
  wird angezeigt.
- **`host_route` war in der Legende nicht erklaert.** Die Quelle erschien ohne
  Erlaeuterung, und der `missing`-Text behauptete pauschal, das Feature bleibe
  deshalb aus. Beides ist korrigiert: die Legende beschreibt die Host-Route, und
  der Status-Text verweist auf die Quellenspalte.


## [7.5.1] — 2026-09-03

### Behoben

- **Der Operator-Tab zeigte drei Funktionen als abgeschaltet, die niemand
  abgeschaltet hatte.** Ueber den Feature-Karten steht, ein fehlender Schalter
  bedeute "an"; `continuityEngine`, `semanticLens` und `recall.queryRefinement`
  standen im Manifest aber auf `default: false`. Eine unberuehrte Installation
  widersprach damit dem Satz direkt darueber. Die drei Standardwerte stehen
  jetzt auf `true`; ein ausdrueckliches `enabled: false` schaltet sie weiterhin
  ab.
- **Credential Readiness meldete einen laufenden Reranker als "missing".** Die
  Pruefung las ausschliesslich `<bereich>.apiKey`. Ein per
  `reranker.apiKeyEnv` konfigurierter Cohere-Schluessel blieb dadurch
  unsichtbar, obwohl das Reranking nachweislich lief. Beide Formen werden jetzt
  gelesen, und die fuenf Faehigkeiten, die auf OpenClaws eigene Modellroute
  zurueckfallen (Merging, Knowledge Promotion, Skill Miner, Critical Push,
  Emotion T3), werden als `host_route` ausgewiesen statt als fehlend — die
  bisherige Anzeige behauptete, das jeweilige Feature bleibe deshalb aus.
- **Der aktive Reranking-Anbieter war nirgends ablesbar.** Die Projektion
  fuellte `providers.reranker` bereits, gerendert wurde aber nur das Embedding.
  Der Operator konnte nicht erkennen, ob Cohere, JinaAI oder der lokale
  BGE-Fallback sortiert. Die neue Karte "Reranking" nennt Provider, Modell und
  Revision, meldet einen blockierten Runtime, und erklaert die Umstellung ueber
  `reranker.provider` samt Schluesselquellen.


## [7.5.0] — 2026-09-03

### Kompatibilitaet

- **OpenClaw 2026.8.1 ohne Host-Patch.** PLUR1BUS prueft die oeffentlichen
  Plugin-Capabilities (`registerGatewayMethod`, `registerCli` und
  `openclaw/plugin-sdk/gateway-runtime`) und nutzt den nativen Command-/Cron-
  Dispatcher. Es werden weder OpenClaw-Quellen noch `dist`-Bundles oder
  `node_modules` veraendert. Fehlende Capabilities bleiben fail-closed.
  Primaeres Host-Ziel ist OpenClaw 2026.8.1 (Floor `>=2026.8.1`); die
  Laufzeitmatrix lief gegen 2026.8.2. OpenClaw 2026.9.1-beta.1 ist nur
  quellverifiziert unterstuetzt (SDK-Oberflaeche, Paketaufloesung), ohne
  Laufzeit-Smoke; siehe `docs/compatibility-openclaw.md`.
- **Exakte Release-Identitaet.** Paket, Lockfile und Manifest tragen 7.5.0; die
  Build-Metadaten nennen exakt OpenClaw 2026.8.2 (Commit `0965053f`), die
  Mindest-Host-Metadaten 2026.8.1. Das offizielle Tag `v7.4.10` und sein
  Quellstand bleiben unveraendert.
- **Eingeschraenkte Registrierung.** Unter OpenClaws `cli-metadata`- und
  `setup-only`-Registrierung (werfende Runtime-Proxys) registriert das Plugin
  ohne Laufzeitzugriffe; Laufzeitpfade werden ueber `runtimeIfUsable`
  geprueft statt vorausgesetzt.
- **Nicht-destruktives Upgrade.** 7.5.0 fuehrt keinen brechenden LanceDB-
  Schematausch ein. Bestehende agent-spezifische Tabellen, Namespaces,
  Tombstones, History und Obsidian-Spiegel bleiben erhalten.
- **Exklusiver OpenClaw-Memory-Slot.** Manifest und Runtime deklarieren PLUR1BUS
  als `kind: memory` und registrieren `memory_recall` ueber die oeffentliche
  `registerMemoryCapability`-API. Damit deaktiviert der ausgewaehlte
  `plugins.slots.memory`-Vertrag konkurrierende `memory-core`-Recall-/Capture-
  Tools, statt zwei Memory-Systeme parallel zu laden.
- **Skill Miner ueber Skill Workshop.** Geminte Skills werden als pending
  Proposal ueber `skills.proposals.create` in OpenClaws eingebauten Skill
  Workshop eingestellt. Freigabe und Ablehnung laufen nach erneutem Inspect
  revisionsgebunden ueber `apply` beziehungsweise `reject`; PLUR1BUS schreibt
  selbst kein `workspace/skills/*/SKILL.md`. Fehlende Capabilities,
  abweichende Ziele und geaenderte Revisionen bleiben fail-closed.

### Geaendert

- **Node.js 22.22.3 ist die neue Laufzeit-Untergrenze** (vorher 22.5.0). Die
  alte Zusage hielt nicht: auf 22.5 bis 22.11 laeuft `node:sqlite` nur mit
  `--experimental-sqlite`, und die Auto-Capture-Tests scheitern dort an der
  Semantik des damaligen Testlaeufers (gemessen am 03.09.2026: 22.5.0, 22.6
  und 22.9 rot, ab 22.12 gruen). Massgeblich ist der Host: OpenClaw 2026.8.2
  verlangt `>=22.22.3 <23 || >=24.15.0 <25 || >=25.9.0`, und dieses Plugin
  laeuft ausschliesslich in OpenClaw. `engines`, Lockfile, CI-Matrix und
  Dokumentation nennen jetzt denselben Wert.

### Behoben

- **Extern freigegebene Skills werden lokal fertig aktiviert.** Der
  Lebenszyklus-Pfad fuer eine Freigabe aus OpenClaws Skill Workshop uebergab
  die Akteursstufe `system`, die das Vertrauensmodell nie kannte. Jeder
  Nachweisuebergang scheiterte mit „illegal transition", der lokale Datensatz
  blieb dauerhaft auf `activation_partial`, und die zitierten Erinnerungen
  wurden nie bestaetigt. Neu ist die eng begrenzte Stufe
  `system:skill-workshop`: sie darf ausschliesslich bestaetigen, niemals
  `trusted` vergeben, niemals invalidieren und einen invalidierten Datensatz
  gar nicht anfassen.
- **LanceDB-Leser sehen jeden Schreibvorgang.** `MemoryDB` verbindet mit
  `readConsistencyInterval: 0`. Ohne Intervall behielt ein einmal geoeffnetes
  Tabellenobjekt seine Version; im Gateway sah der rem-dream-Lauf drei acht
  Sekunden zuvor per `memory_store` committete Zeilen ueber zwei Minuten nicht,
  ein frischer Prozess nach 1,3 s. Ein Zwei-Handle-Test pinnt das Verhalten.
- **rem-dream nennt jede Partition.** Die Kommando-Antwort traegt je
  ACL-Partition `reason`, `count`, `runKey` und `patternsFound`; vorher stammten
  die Felder nur aus der ersten Partition, und ein uebersprungener
  Workspace-Lauf war nicht erklaerbar.
- **Kein Warn-Rauschen in CLI-Prozessen.** Die Meldung ueber die fehlende
  `mutateConfigFile`-Faehigkeit ist in `discovery`-, `cli-metadata`- und
  `setup-only`-Registrierungen eine Info; im Gateway bleibt sie eine Warnung.
- **Vault-Freigabe ueber Telegram findet ihren Beleg.** Der Apply-Pfad loest
  den Vault-Pfad ueber denselben Selektor wie die Freigabe auf und bindet die
  einmalige Bestaetigung an die persistierte Sitzung des Chats; die
  Diagnose nennt geschlossene Gates und abweichende Felder namentlich.
- **Beta-1-Workspace-Sitzungen behalten ihre eigene Policy.** Der native
  Workspace-Schalter liest bei sichtbaren `sessions.create({ cwd })`-Sitzungen
  zuerst OpenClaws aktuelles `spawnedCwd` und faellt fuer aeltere Hosts auf
  `spawnedWorkspaceDir`, Worktree-Metadaten und den Agent-Workspace zurueck.
  Zwei Sitzungen desselben Agenten koennen damit unterschiedliche dauerhafte
  PLUR1BUS-Overrides tragen.
- **Automatische Meta-Reflexion nutzt den Capture-Workspace.** Der
  `agent_end`-Pfad uebergibt den bereits kanonisch aufgeloesten Workspace statt
  zweier dort nicht sichtbarer Variablen. Erreicht der Session-Zaehler den
  Schwellwert, werden Reflexion, Metriken und der dauerhafte Zaehler-Reset
  wieder ausgefuehrt, ohne die erfolgreiche Memory-Erfassung zu verdecken.
- **Obsidian-Memory-Mirror ist im echten Plugin-Lifecycle verdrahtet.** Der
  Bridge-Service liest die autoritative Agent-LanceDB nur lesend, projiziert
  Ownership-, Workspace-, Typ- und Freshness-Felder und spiegelt nur
  ACL-sichtbare echte Memories. User-Scope bleibt ohne gebundenen Benutzer
  fail-closed. Stop wartet auch bei einem zusammengefuehrten periodischen
  Rebuild auf den urspruenglichen Task und verhindert spaete Vault-Schreibvorgaenge.
- **Obsidian-Watcher folgt dem aktivierten Service-Lifecycle.** Auf Hosts mit
  `registerService` startet und stoppt der Watcher als hostverwalteter
  Plugin-Service erst nach der Registry-Aktivierung. Dadurch wird eine per
  Config-Hot-Reload aktivierte Bridge sofort gestartet; der Hook-Fallback
  bleibt nur fuer Hosts ohne Service-Capability erhalten. Periodische
  Watcher-Scans bleiben explizit queue-only: Sie koennen Kandidaten vormerken,
  starten aber keinen nicht abbrechbaren Memory-Write. Freigegebene Apply- und
  Tombstone-Aktionen bleiben dem expliziten, autorisierten Aufruf vorbehalten.
  Laufende Watcher- und Dashboard-Aufgaben werden beim Stop beobachtet;
  spaet fortgesetzte Arbeit bleibt durch eine Write-Schranke wirkungslos.
- **Skill Miner sieht Captures aus Scoped OpenClaw-Runtimes.** Vor dem
  Evidenzscan wechselt der langlebige Full-Runtime-LanceDB-Handle explizit auf
  die neueste Tabellenversion. Dadurch gehen automatisch erfasste Dialogkarten
  aus OpenClaws getrennten Agent-/Hook-Runtimes nicht mehr in einem alten
  Snapshot verloren; ein fehlgeschlagener Refresh bleibt sichtbar und
  fail-closed.
- **Interne Beta-1-Turns werden nicht als Gespraech gespeichert.** Auto-Recall,
  NEO und Durable Capture erkennen jetzt auch OpenClaws oeffentliches
  `trigger`-Feld (`cron`, `heartbeat`, `background`, `manual`). Der Gate laeuft
  vor jedem Capture-Worker, sodass wiederaufgenommene interne Jobs weder
  Benutzerkontext injizieren noch ihre eigenen Modellantworten als Memories
  zurueckschreiben.
- **Native Inferenz-Tensoren werden deterministisch freigegeben.** E5- und
  Jina-Embedding-Aufrufe kopieren ihre Ergebnisvektoren und rufen danach fuer
  Output-, Pooling- und Eingabe-Tensoren `dispose()` auf. Serielle Capture-
  Last behaelt dadurch keine ONNX-Tensoren bis zu einem spaeteren GC-Lauf und
  konkurriert unter dem 4-GiB-Limit nicht mehr mit Recall oder Verwaltungs-CLI.
- **Re-Embedding blockiert den Gateway-Eventloop nicht minutenlang.** Lokale
  CPU-Inferenz wird auf genau einen dauerhaften Batch pro bestaetigtem Operator-RPC
  begrenzt. Groessere Migrationen werden ueber explizite, tokengebundene
  Resume-Aufrufe fortgesetzt. Dadurch bleiben
  OpenClaws Liveness, Status-Polling und die Operator-WebSocket-Verbindung
  waehrend eines echten Dimensionswechsels erreichbar, ohne Checkpoints oder
  Validierung abzuschwaechen oder die feste Gateway-Deadline zu ueberschreiten.
  Nach der ersten rechtzeitigen Bestaetigung bleibt derselbe Token weiterhin
  konstant an den Plan-Digest gebunden, sodass ein laufender Job auch nach
  Ablauf seiner urspruenglichen TTL fortgesetzt und geschaltet werden kann.
  Ein neuer ausdruecklicher Plan darf einen abgelaufenen, inaktiven Job atomar
  als `expired_migration_superseded` beenden; dessen Cursor, Receipts und
  Quarantaene-Daten bleiben erhalten. Der Zielprovider-Cache rotiert dabei
  Plan-Digest-gebunden, auch wenn zwei Modelle dieselbe Dimension besitzen.
- **Rollback-Generationen bleiben innerhalb des LanceDB-ID-Vertrags.** Ein
  bestaetigter manueller Rueckweg leitet den isolierten Zielnamen nur noch aus
  einem kollisionsresistenten Digest ab. Auch lange, oeffentlich gueltige
  Migrations-IDs koennen dadurch keinen intern ungueltigen Generationsnamen
  ueber 64 Zeichen mehr erzeugen.
- **Re-Embedding-Switch ueberlebt den OpenClaw-Registry-Wechsel.** Der
  bestaetigte Wechsel bleibt zunaechst dauerhaft im fail-closed Zustand
  `switching`. Erst der von OpenClaw aktivierte Ersatz-Plugin-Service prueft
  den neuen Provider sowie echten Store/Recall und markiert den Wechsel als
  abgeschlossen. Ein Probe-Fehler fuehrt ueber einen zweiten aktivierten
  Runtime-Durchlauf zur geprueften Quellgeneration zurueck; ein unterbrochener
  Rollback bleibt gesperrt und wird beim naechsten Start wiederaufgenommen.
- **Skill-Workshop-Beschreibung an Beta-1-Vertrag gebunden.** Die kurze
  Listing-Beschreibung wird UTF-8-sicher auf OpenClaws oeffentliche 160-Byte-
  Grenze begrenzt; der vollstaendige Skill-Entwurf bleibt unveraendert im
  revisionsgebundenen Proposal-Inhalt erhalten.
- **Skill-Workshop-Uebergabe fuer jede ACL-Partition.** Agent-private,
  benutzerweite und Workspace-Vorschlaege erhalten denselben offiziellen,
  agentgebundenen OpenClaw-Workshop-Client. Der Miner verlangt den Workshop
  weiterhin fail-closed und erzeugt keine lokalen Ersatzvorschlaege, wenn die
  native Uebergabe scheitert.
- **Vollstaendiges Reminder-Schema bei neuen Tabellen.** Eine frisch erzeugte
  LanceDB-Tabelle enthaelt die Reminder-Spalten bereits in ihrer Bootstrap-
  Schemazeile. Reminder-Nudges koennen dadurch vor dem zweiten Gateway-Start
  abfragen, ohne an einer fehlenden `memoryKind`-Spalte zu scheitern.
- **Jina `Unsupported model type: null`.** Die tatsaechlich veroeffentlichten
  Metadaten des festgepinnten Jina-Modells werden vor der Inferenz validiert;
  nur dieses bekannte Profil wird auf seine XLM-RoBERTa-Architektur
  normalisiert. Neben dem getrennten Jina-v2-Reranker steht Jina Embeddings v3
  als optional herunterladbares, mehrsprachiges Embedding mit gepinnter
  Basis- und Konvertierungsrevision, Q8-ONNX-Artefakt und den sieben veroeffentlichten Matryoshka-
  Dimensionen 32/64/128/256/512/768/1024 bereit. Query und Passage verwenden
  die nativen Task-Adapter statt kuenstlicher Textpraefixe. Wegen CC BY-NC 4.0
  ist dieser Embedding-Pfad sichtbar als nicht kommerziell lizenziert markiert.
- **Freier BGE-Fallback ohne ONNX-Datei.** Der Fallback nutzt einen realen,
  revisionsgepinnten ONNX-Export statt eines Repositorys ohne das erwartete
  Artefakt. E5, Jina und BGE pruefen Dateigroessen und SHA-256 vor dem Laden;
  Downloads werden atomar veroeffentlicht.
- **Fluechtige Performance- und Diagnose-Tests.** CPU-gebundene Benchmarks
  messen Prozess-CPU-Zeit statt Host-Wartezeit. Das Repair-CLI laesst
  Diagnosedaten vor dem Exit vollstaendig auslaufen. Deadline- und Cache-Tests
  besitzen injizierte Zeit-/I/O-Grenzen statt von VPS-Last abzuhaengen.
- **Generischer OpenClaw-Embedding-Vertrag.** Die drei PLUR1BUS-Adapter nutzen
  jetzt `contracts.embeddingProviders` und `registerEmbeddingProvider` sowie
  die generische `embed`/`embedBatch`-Form von OpenClaw. Der am 21.08.2026
  entfernte Memory-spezifische Registrar wird nicht mehr verwendet. Fehlt die
  optionale generische Host-Capability auf einem aelteren Host, bleibt der
  explizit konfigurierte interne PLUR1BUS-Embedding-Pfad aktiv.
- **Doppeltes Dreaming verhindert.** `dreaming.enabled` ist als explizites,
  standardmaessig falsches Kompatibilitaets-Gate dokumentiert. Es haelt den
  sonst standardmaessig aktiven `memory-core`-Dreaming-Sidecar aus, wenn
  PLUR1BUS Konsolidierung/REM besitzt; Narrativeinstellungen bleiben davon
  getrennt.
- **Standalone-Cron-Runner findet den aktiven Host.** Ein von OpenClaws
  Command-Dispatcher gestarteter `node run-feature-cron.mjs`-Prozess hat nicht
  den OpenClaw-CLI-Entrypoint als `argv[1]`. Der Runner loest deshalb zusaetzlich
  die erste explizite, ausfuehrbare `openclaw`-Installation im Prozess-`PATH`
  auf, validiert deren Paketmanifest und importiert weiterhin ausschliesslich
  den oeffentlichen `openclaw/plugin-sdk/gateway-runtime`-Export.
- **Modellressourcen ueberleben keinen Gateway-Reload mehr.** Lokale
  Transformers.js-Embedding- und Reranker-Pipelines werden beim
  `gateway_stop` ueber `dispose()` freigegeben; persistente Embedding-Caches
  werden geschlossen. Auch verkettete Primary-/Fallback-Reranker und der
  OpenAI-Embedding-Cache besitzen einen idempotenten Shutdown. Dadurch haelt
  ein In-Process-Reload keine alte ONNX-Pipeline neben der neu geladenen
  Instanz im Speicher; ein fehlgeschlagener Modellimport bleibt erneut
  versuchbar.
- **Request-scoped Embeddings erreichen den aktivierten Owner.** OpenClaw
  erzeugt Tool-Discovery- und Agent-Registries in getrennten Laufzeitkontexten;
  deren JavaScript-Globals koennen den Full-Runtime-Modellpool nicht teilen.
  PLUR1BUS delegiert diese lokale Inferenz deshalb ueber einen privaten,
  token-geschuetzten Unix-Socket unter seinem State-Verzeichnis. Modell und
  Dimension sind pro Request gebunden, Payloads sind begrenzt, der Socket wird
  nur vom aktivierten Plugin-Service gestartet und vor dem Modell geschlossen.
  Bereits vor dem Service-Start vorbereitete Discovery-Registries binden sich
  exakt an die naechste aktivierte Owner-Epoche; veraltete Registries duerfen
  keine Owner-Epoche ueberspringen und bleiben fail-closed. Da Beta-1 eine
  langlebige Discovery-Fassade ueber einen Config-Hot-Reload hinweg behalten
  kann, bindet diese Fassade jede reine Embedding-Operation an einen frischen,
  fingerprintgeprueften Epoch-Client. Der Epoch-Client selbst bleibt strikt
  einmalig gebunden und kann kein rotiertes Owner-Token wiederverwenden.
  Es wird weder ein Hostport geoeffnet noch eine OpenClaw-Datei gepatcht.
- **Sichere Modellvorbereitung im Operator-Dashboard.** Eine geschlossene
  `modelPreparation.profile`-Auswahl fuer E5 und Jina startet automatisch nur
  den atomaren, hashgeprueften Download. Fortschritt und Ergebnis ueberleben
  Seiten- und Gateway-Reloads; parallele Provider-Downloads werden
  zusammengefuehrt. Der Download beginnt erst im aktivierten OpenClaw-Plugin-
  Service; ein verworfener Registry-Builder startet keinerlei Modellarbeit.
  Ein geaenderter Embedding-Fingerprint erzeugt einen
  nicht-mutierenden Dry-Run mit Karten-, Speicher- und Platzabschaetzung, aber
  weder eine Migration noch einen Modellwechsel. Jina bleibt bis zur expliziten
  CC-BY-NC-4.0-Bestaetigung blockiert; Apply und Umschalten verlangen weiterhin
  ihre getrennten Operator-Bestaetigungen.
- **Zentrales Jina-Lizenz- und Cache-Gate.** Die CC-BY-NC-4.0-Bestaetigung wird
  vor jedem Jina-v3-Download und jeder Provider-Inferenz durchgesetzt, auch im
  aktiven Provider, in OpenClaw-Adaptern, Wartungsskripten und Zielprobes. Der
  CLI-Wizard fragt sie ausdruecklich ab. Vorbereitung, Probe, Migration und
  aktiver Provider teilen einen aufgeloesten lokalen Cachepfad, auch wenn beim
  Planen noch ein Remote-Embedding aktiv ist.
- **Modellabhaengige Embedding-Dimensionen.** Die Operator-Ansicht zeigt fuer
  OpenAI `text-embedding-3-small` und `text-embedding-3-large` sichere Presets
  samt zulaessigem Bereich, fuer das gepinnte lokale E5-Modell ausschliesslich
  die feste reale Breite 384 und fuer unbekannte OpenAI-kompatible Modelle nur
  einen erforderlichen Runtime-Probe-Hinweis. Unmoegliche bekannte
  Dimensionen werden vor Provider- oder Datenbankzugriff abgelehnt; jeder
  Re-Embedding-Lauf validiert weiterhin den tatsaechlich gelieferten Vektor.
  Das optionale Jina-v3-Embedding bietet ausschliesslich seine sieben
  verifizierten Matryoshka-Breiten. Der Jina-v2- und der BGE-Reranker bleiben
  davon typgetrennt und besitzen keine Memory-Vektordimension.

## [7.4.10] — 2026-08-26

### Behoben

- **Der Cap-Check hat bei jedem Append die ganze Datei neu geschrieben.**
  `appendJsonl()` prüft den Record-Cap absichtlich erst hinter einer
  Byte-Schwelle (`NEO_CAP_CHECK_BYTES`, 2 MB), damit nicht jeder Append die
  Datei anfasst. Bei den echten Recordgrößen greift dieser Schutz nicht mehr —
  gemessen an Bernhardines Workspace:

  | Datei | Records | Größe | ⌀ pro Record |
  |---|---|---|---|
  | `turn-journal.jsonl` | 5000 | 161 MB | 33 KB |
  | `memory-candidates.jsonl` | 5000 | 141 MB | 28 KB |
  | `behavior-cards.jsonl` | 5000 | 78 MB | 15 KB |

  Damit steht so eine Datei dauerhaft auf exakt `NEO_MAX_RECORDS` **und**
  dauerhaft über der Byte-Schwelle. Ab da sind bei **jedem** weiteren Append
  beide Bedingungen erfüllt: `readJsonlTailLines` liest die ganze Datei (bei
  genau MAX Zeilen *ist* der Tail die Datei), `capJsonl` schreibt sie komplett
  neu — synchron, im Event-Loop.

  Gemessen bei 161 MB Journal: **3405 ms pro Append**. Im nächtlichen
  Dreaming-Fenster summierte sich das zu `eventLoopDelayP99` von bis zu
  **571 s**, in denen das gesamte Gateway stand (Node ist single-threaded):
  Telegram-Polling-Stalls, `slow SQLite transaction lock wait`,
  agent_end-Hook-Timeouts. Die verwaiste 156-MB-`.tmp` mit exakt 5000 Zeilen
  war ein von einem Gateway-Neustart abgeschnittener `capJsonl`-Rewrite.

  Der Cap bekommt jetzt eine **Hysterese**: nach einem Cap wird die nächste
  (teure) Zeilenprüfung erst fällig, wenn die Datei um rund
  `NEO_CAP_SLACK_RECORDS` (10 % von `NEO_MAX_RECORDS`) gewachsen ist. Der
  Abstand wird bewusst in *Records* gedacht und über die gemessene
  Durchschnittsgröße in Bytes umgerechnet — ein reiner Byte-Mindestabstand
  wäre bei kleinen Records ein Freibrief für unbegrenztes Wachstum.

  Die Datei pendelt damit zwischen `NEO_MAX_RECORDS` und MAX + 10 %, statt
  exakt auf dem Cap zu stehen. Es wird also nie *weniger* aufbewahrt als
  vorher; die Retention-Semantik bleibt unangetastet.

  **Steady State nach dem Fix: 6 ms statt 3405 ms pro Append (548×).**

  Bewusst *nicht* Teil dieses Fixes, weil beides Retention bzw. Speicherformat
  ändert: die Recordgröße selbst (33 KB pro Turn) und die einmalige
  Index-Hydration beim ersten Append pro Prozess (3,5 s bei 161 MB).
## [7.4.8] — 2026-08-25

### Behoben

- **Der Typ-Fix aus 7.4.5 fehlte an einer zweiten Stelle.**
  `findUnconfirmedCritical` — genutzt vom taeglichen Cron
  `auto-accept-stale-criticals` — baute weiterhin

  ```sql
  (confirmed IS NULL OR confirmed = false OR confirmed = 0)
  ```

  und scheiterte aus demselben Grund: Lance validiert den Filterausdruck vorab
  und vollstaendig, das nicht zum Spaltentyp passende Literal laesst die ganze
  Abfrage fallen — auch als OR-Zweig. Beobachtet am 25.08.2026: **3x**
  `[findUnconfirmedCritical.where] failed`, jeder Lauf fiel auf den vollen
  Tabellen-Scan zurueck.

  Die Funktion liest jetzt wie ihre Schwester das Schema und waehlt das Literal
  ueber `buildUnconfirmedClause()`. Gemessen an drei produktiven Tabellen:
  vorher Fehler, danach 12 / 51 / 0 Treffer in 62 / 39 / 20 ms.


## [7.4.7] — 2026-08-25

### Behoben

- **Ein Teilfehler in `classify-recent` wurde als Totalausfall gemeldet — aber
  nur manchmal.** `formatClassifierCronReply` warf, sobald `errors > 0` **und**
  zufaellig keine Push-Karte anfiel. Existierte dagegen eine Push-Nachricht, war
  derselbe Teilfehler bloss eine Warnung. Am 25.08.2026 traf beides am selben
  Tag denselben Job:

  | Lauf | Ergebnis | Meldung |
  |---|---|---|
  | 02:20 | 15 verarbeitet, 1 gepusht, **1 Fehler** | „⚠️ 1 weitere Karte konnte nicht verarbeitet werden" |
  | 11:19 | 1 verarbeitet, 0 gepusht, **2 Fehler** | **„Cron job failed"** |

  Ein Lauf, bei dem ein Sechzehntel scheiterte, galt als Warnung; einer, bei dem
  zwei Drittel scheiterten, als Katastrophe. Der Unterschied war allein, ob
  gerade etwas zu pushen war.

  Neu wird nur noch hart geworfen, wenn **keine einzige** Karte durchkam
  (`processed === 0`). Kam mindestens eine durch, meldet der Cron dieselbe
  Teilfehler-Warnung wie der Push-Zweig — sichtbar, aber ohne Fehlalarm. Ein
  Job-Fehler (`result.error`) wirft unveraendert.

### Hinweis

Die zugrunde liegenden `TimeoutError` der Klassifizierer-Aufrufe behebt das
nicht: ein Aufruf mit `maxTokens: 16` bricht dabei nach rund 30 Sekunden ab
(`[model-fetch] error … elapsedMs=29761 AbortError`). Das ist ein Endpunkt- bzw.
Lastproblem und aelter als dieser Fix — am Vortag traten 9 solche Timeouts auf.


## [7.4.6] — 2026-08-25

### Behoben

- **`zugang_passwort` klassifizierte auf das Wortfeld statt auf ein Geheimnis.**
  Die Typdefinition im Klassifizierer-Prompt lautete

  ```
  - zugang_passwort:  Passwort, API-Key, Login, Token
  ```

  Alle uebrigen Typen sind ueber VORHANDENEN Inhalt definiert (Diagnose,
  Medikament, IBAN) — hier stand mit **„Login" eine Taetigkeit** in der Liste.
  Das Modell stufte daraufhin jede Nachricht ein, die ueber Zugaenge *spricht*.

  In einem produktiven Bestand waren dadurch **4 von 4** offenen
  `zugang_passwort`-Karten Fehltreffer, keine davon mit Passwort-, Token- oder
  API-Key-Muster:

  - ein Audio-Transkript („also ich du bist so witzig ne ja ernsthaft …")
  - eine Werkzeugliste (`browser_find`, `browser_click`, `browser_fill_form`)
  - die Anweisung „Bitte beide Logins testen, **Zugangsdaten NICHT im Text
    nennen**" — die Aufforderung, keine zu nennen, galt als Zugangsdaten
  - die Bemerkung, dass ein Agent Zugriff auf ein Abo hat

  Der Schaden war doppelt: der Inhalt wurde im Push **ausgeblendet**
  („moeglicherweise Zugangsdaten"), und jede Karte verlangte eine Entscheidung.

  Das Kriterium verschiebt sich jetzt vom Thema auf einen **tatsaechlich
  vorhandenen Geheimniswert** und grenzt die blosse Erwaehnung von Login,
  Zugriff, Konten sowie Profil-, Werkzeug- und Dienstnamen ausdruecklich aus.
  Die uebrigen Typdefinitionen bleiben unveraendert; `gesundheit` arbeitete in
  derselben Stichprobe korrekt (69 Karten, durchweg echte medizinische Inhalte).

### Hinweis

Bereits falsch eingestufte Karten werden nicht automatisch umgeschrieben. Sie
lassen sich mit `/plur1bus critical reject <ref>` verwerfen — das loescht die
Erinnerung nicht, sondern nur die Kennzeichnung.


## [7.4.5] — 2026-08-25

### Behoben

- **Kritische Erinnerungen liessen sich nicht bestaetigen: „I can't find a pending
  PLUR1BUS review with the reference …".** `findPendingCriticalReviews` baute die
  Pushdown-Klausel als

  ```sql
  (confirmed IS NULL OR confirmed = false OR confirmed = 0)
  ```

  um typ-agnostisch zu sein. Lance/DataFusion validiert einen Filterausdruck aber
  **vorab und vollstaendig**: das Literal, das nicht zum Spaltentyp passt, laesst
  die gesamte Abfrage scheitern — auch als blosser OR-Zweig. Die
  Kompatibilitaetsklausel war damit genau der Grund, warum der Pushdown
  **auf jeder Tabelle** scheiterte, unabhaengig vom Typ der Spalte.

  Folge: Rueckfall auf den vollen Tabellen-Scan, dort Timeout nach 30 000 ms, der
  Fehler wurde in ein `catch` verschluckt und die Kartenliste blieb leer. Der
  Nutzer bekam „Referenz nicht gefunden", obwohl die Karte offen in der Tabelle
  lag und die Kurzreferenz korrekt war.

  Neu waehlt `buildUnconfirmedClause()` das Literal passend zum tatsaechlichen
  Arrow-Typ der Spalte (`Bool` → `false`, `Int64`/`Float`/`Decimal` → `0`). Ist
  der Typ nicht ermittelbar, gilt die Boolean-Form; eine **leere** Klausel waere
  schaedlich, weil ohne `confirmed`-Pushdown bestaetigte Zeilen die offenen aus
  dem Limit verdraengen (Regression B2).

  Gemessen an drei produktiven Tabellen: vorher Fehler und 30-Sekunden-Scan,
  danach 17 Treffer in 42 ms, 59 in 30 ms, 0 in 13 ms.

### Hinweis

Der Spaltentyp von `confirmed` weicht zwischen Installationen ab (`Int64` vs.
`Bool`) — vermutlich ein Ueberbleibsel frueher Schema-Staende. Der Fix behandelt
beide; eine Vereinheitlichung ist nicht noetig.


## [7.4.4] — 2026-08-24

Nachtrag zu 7.4.3: dort wurde die *Masse* der Phantom-Reminder beseitigt, der
eigentliche Themenverlust blieb aber bestehen.

### Behoben

- **Reminder speicherten nur die Zeitfloskel, nicht das Thema.** Der Extraktor
  legte als Text `parsed.evidence` ab — also woertlich „in 10 minuten". Beim
  faelligen `<reminder-nudge>` las der Agent damit „Faellige Erinnerung: 'in 10
  minuten'" ohne jeden Gegenstand und ergaenzte einen aus dem Recall-Kontext.
  Neu wird der **Satz** gespeichert, der die Zeitangabe traegt (neue Funktion
  `buildReminderText()`): aus „Erinnere mich in 10 Minuten an den Kuchen im
  Ofen" wird genau dieser Satz statt „in 10 minuten". Laengere Nachrichten
  werden auf den betroffenen Satz reduziert und bei 200 Zeichen gekappt, damit
  der Nudge knapp bleibt.

- **`saveReminder()` verwarf das `source`-Feld.** Der Parameter wurde
  entgegengenommen und destrukturiert, aber nie in die Zeile geschrieben.
  Gespeicherte Reminder liessen sich dadurch nicht ihrem Urheber zuordnen — bei
  der Aufarbeitung der 7.4.3-Altlast musste der Urheber muehsam ueber
  Zeitfenster und Textabgleich rekonstruiert werden. `source` wird jetzt
  persistiert (Default `"user"`).


## [7.4.3] — 2026-08-24

### Behoben

- **Phantom-Erinnerungen: der Agent erfand Themen zu inhaltslosen Remindern.**
  Nach jedem Auto-Capture lief die Reminder-Extraktion ungefiltert über *jedes*
  erfasste Item. Drei Fehler wirkten zusammen:

  1. `parseReminderIntent` erkannte vage Floskeln über `lower.includes(phrase)`
     — ein Substring-Vergleich ohne Wortgrenze und ohne jede Absichtsprüfung.
     „Ich schaue das später an" wurde damit zum Reminder, „Eva nimmt abends
     **Bald**rian" ebenfalls. Gespeichert wurde als Reminder-Text nur die
     Floskel selbst (`parsed.evidence`), das Thema ging verloren. Beim fälligen
     `<reminder-nudge>` sah der Agent also „Fällige Erinnerung: 'später'" ohne
     Gegenstand — und füllte die Lücke mit einem Thema aus dem gerade
     injizierten Recall-Kontext. Für die Nutzerin sah das aus wie eine
     Erinnerung an Dinge, über die nie jemand gesprochen hatte.

  2. `source = it.role === "user" ? "user" : "agent"` liess auch die **eigenen**
     Antworten des Agenten Reminder anlegen. Das ergab eine selbstverstärkende
     Schleife: der Agent schreibt „ich melde mich in einer halben Stunde",
     bekommt 30 Minuten später einen themenlosen Reminder und meldet sich
     erneut.

  3. Das Feature hatte **keinen Schalter** — es liess sich nicht abstellen.

  Der vage Zweig ist ersatzlos entfernt; der Parser erkennt jetzt
  ausschliesslich relative Zeiten („in 10 Minuten"). Extrahiert wird nur noch
  aus `role === "user"`. Die Gate-Logik liegt in der neuen, testbaren
  `lib/reminder-extraction.js`; `index.js` ruft nur noch
  `planReminderExtraction()`.

  Ausmass im Bestand einer betroffenen Installation: **3741 von 14 817 Zeilen
  (25 Prozent)** der Agenten-Tabelle waren solche Reminder — 3393 davon mit dem
  Text „später", „bald", „nachher" oder „later", die als
  `pending_confirmation` nie zugestellt werden konnten und trotzdem mit
  `importance: 0.9` samt Embedding im Recall-Pool lagen. Dazu rund **9900
  Speicherversuche pro Tag** im Log, jeder mit einer LanceDB-Dedupe-Query plus
  einem `embedQuery`.

### Neu

- **`reminders.autoExtract`** (Default `true`) schaltet die Reminder-Extraktion
  aus dem Auto-Capture ab, analog zu den übrigen Feature-Gates
  (`metaCognition.enabled`, `temporalContext.enabled`).

### Migration

Bereits gespeicherter Reminder-Müll verschwindet nicht von selbst. Zum Aufräumen
pro Namespace:

```
memoryKind = 'reminder' AND reminderStatus = 'pending_confirmation'
```

Diese Zeilen sind per Definition unzustellbar (`listDueReminders` listet
`pending_confirmation` nicht) und können gefahrlos gelöscht werden.


## [7.4.2] — 2026-08-22

### Behoben

- **Der skill-miner-Report wurde nie geschrieben.** `runSkillMiner` baute den
  Pfad `<workspaceDir>/.adaptive-learning/skill-miner-report.jsonl` und rief
  `appendFileSync` darauf auf, **ohne das Verzeichnis vorher anzulegen**. Da
  `.adaptive-learning/` unter den ACL-Workspaces gar nicht existierte, scheiterte
  jeder Lauf mit `ENOENT: no such file or directory` — verschluckt im `catch` als
  blosse Warnung (`report append failed: …`). Der Report ging damit still
  verloren, seit es ihn gibt, und der Ausfall blieb entsprechend lange unbemerkt.

  Das Verzeichnis wird jetzt vor dem Anhängen angelegt, wie es die übrigen
  Schreiber unter `.adaptive-learning/` (`sql-safety.js`, `feedback-log.js`,
  `reply-outcome-tracking.js`) ohnehin schon tun. Der Pfad selbst bleibt
  unverändert.

## [7.4.1] — 2026-08-20

### Behoben

- **Der Embedding-Drain hungert die Erfassung nicht mehr aus.**
  `drainEmbeddingQueueFile` war ausschließlich mengenbegrenzt (`maxItems`,
  Default 250) und lief im `agent_end`-Hook **vor** der eigentlichen Erfassung —
  im selben 60-Sekunden-Budget. Bei vollem Rückstau verbrauchten die 250
  Embedding-Calls das Budget vollständig, und die Erfassung wurde danach jedes
  Mal abgebrochen. Im Log sichtbar als `found 276 texts to capture` gefolgt von
  `capture worker timed out after 60000ms` rund 30 ms später — der Timer war zu
  diesem Zeitpunkt schon fast 60 s alt. Die betroffenen Texte blieben unerfasst
  und tauchten beim nächsten Lauf unverändert wieder auf.

  Der Drain läuft jetzt **nach** der Erfassung und bekommt, was vom Budget übrig
  bleibt. Ist nichts mehr übrig, bleibt der Rückstau stehen und der nächste Lauf
  macht weiter — das ist billiger als eine weitere ausgehungerte Erfassung.
  Zusätzlich respektiert die Drain-Schleife jetzt `options.signal` und ein neues
  `options.deadlineMs`; sie brach bisher nicht ab, weshalb der `AbortError` erst
  tief im Embedder auftauchte statt an der Schleifengrenze. Der bis zum Stopp
  erreichte Fortschritt wird regulär weggeschrieben, ein vorzeitiger Stopp über
  `stoppedEarly` gemeldet.

  Beobachtet am 2026-08-20 für `bernhardine` (Rückstau 2175 → 1186, 250 pro
  Lauf, jeder Lauf kostete genau eine Erfassung). **Nicht** die Ursache des
  Bernhardine-Ausfalls am selben Tag — der lag host-seitig in einem
  k3-Timeout mit anschließendem Failover auf ein Modell mit 262k Kontext.

## [7.4.0] — 2026-08-17

Quelle: `dc2f9da` (#114–#119). Kein Hard-Filter, kein Auto-Resolve, kein
Host-Patch-Removal, kein Weight-Retune.

> Diese Arbeit wurde auf `main` als `7.3.6` gemerged (`51e962e`), aber nie
> getaggt oder veröffentlicht. Wegen des Umfangs — neue Epistemik-Schicht,
> Tombstone-Schreibschutz, Inject-Budget, zwei neue Curation-Kommandos — wird
> sie als **7.4.0** ausgeliefert. Eine Version `7.3.6` existiert nicht.

### Behoben

- **Skill-Miner kann wieder vorschlagen, ohne `trusted` zu erfinden.** Neue
  User-Captures werden `observed`, alle anderen neuen Writes explizit
  `untrusted`. `""` bleibt Legacy. Der Miner clustert `observed|corroborated|trusted`
  plus gültige Pre-Cutoff-Legacy-Zeilen **ohne 30-Tage-Lookback**. Der Cutoff
  entsteht beim ersten Upgrade vor dem ersten Write. SKILL.md entsteht nur nach
  Approve. Live-Probe (read-only, 2026-08-17): main 2282 / bernhardine 2124 /
  heisenberg 256 zugelassene Legacy-Zeilen, LLM erreicht, nicht `scanned: 0`.
- **Approve ist crash-reparierbar.** SKILL.md zuerst (tmp+fsync+rename), dann
  Evidenz-Transitionen; Teilfehler bleiben `activation_partial` und sind
  idempotent nachziehbar. Review liefert Confirm-Tokens; der Host hat keine
  Callback-API, der Nudge bleibt Text.
- **Neo-`demoted` hält Recall zurück** (`-Infinity`). `conflict` bleibt Penalty;
  Begründung steht am Callsite.
- **Jeder erreichbare Card-Reinsert prüft die Tombstone-Registry** bevor
  `table.add` (Store, Content-Update, updateCard, Compaction, Auto-Capture,
  Light-Dream-Rewrite: `table.add === 0`, Quelle bleibt; Same-Text-Replay ungeblockt).
- **Prompt-Labels** für status/epistemic sind render-seitig vereinheitlicht.
- **`isInjectedContextText`** erkennt `BEGIN_OPENCLAW_INTERNAL_CONTEXT`,
  `[Subagent Context]` und `[Inter-session message]` nur als Zeilen-Header.
- **Conflict-Apply** geht bei Confirm durch `safeUpdate` inkl. Drift-Gate.
- **Derived records** tragen `visibility` (append-Choke + Pattern/Dream-Writer).
  Reader filtern per Requester; rem-dream übergibt ihn an `readPatterns`.
  Legacy ohne Stamp: nur Own-Agent.

### Hinzugefügt

- **Globales Inject-Budget** (`recall.globalInjectMaxChars`, Default 17000)
  kürzt Memories vor Zeit/Reminder.
- **Curation resolve** `keep|drop` beendet neo-`conflict` ohne Hard-Filter.
- **`/plur1bus curation drop-injected`** demoted nur injizierte Behavior-`conflict`s
  nach Preview+Nonce; echte Konflikte bleiben.
- **`PLUR1BUS_SKIP_HOST_PATCH=1`** überspringt den Host-Patch. Die Variable galt
  bisher nur in `setup-feature-crons.mjs`; `install-memory-system.sh` wendete die
  Patches in Schritt 9 trotzdem an. Beide Pfade respektieren sie jetzt, die
  Installation läuft ohne Host-Patch vollständig durch (Warnung + Nachhol-Hinweis
  statt Abbruch).

## [7.3.5] — 2026-08-16

### Behoben

- **rem-dream findet wieder Muster.** `buildSparseNeighborGraph` verglich
  `distanceToScore(neighbor._distance)` — also `1/(1+d)` — gegen `minSimilarity = 0.82`.
  Das ist keine Kosinus-Ähnlichkeit, sondern eine monotone Umformung der Index-Distanz.
  Live gemessen: eine Zeile mit **echtem Kosinus 1,0000** liefert `_distance = 0.6715` und
  damit Score 0,598 — selbst ein identischer Vektor blieb unter der Schwelle, es entstanden
  null Kanten, null Cluster, null Muster. Die Ähnlichkeit wird jetzt aus den ohnehin
  vorliegenden Vektoren echt gerechnet; der Index bleibt für die Vorauswahl der `topK`
  Nachbarn zuständig. Dass zwei Skalen gemischt waren, zeigte dieselbe Datei:
  `validateClusters` rechnete längst mit echtem Kosinus (`centroidMinSimilarity = 0.74`).
- **Feature-Crons kollidieren auf einer frischen Mehr-Agenten-Installation nicht mehr.**
  Nur `persona-evolve` und `consolidate-daily` waren versetzt; `skill-miner`, `rem-dream`
  und `discover-semantic-links` legten alle Agenten auf dieselbe Minute. Live bestätigt:
  die drei skill-miner-Jobs brachen am 16.08. um 03:05 **alle innerhalb einer Sekunde** mit
  `cron: isolated agent run stalled before execution start` ab — der 60-Sekunden-Watchdog,
  weil gleichzeitige isolierte Läufe um Lanes konkurrieren. Ein Test prüft die Bedingung
  jetzt für **alle** Specs, nicht für einzelne.
- **Der GC wird genau einmal geplant**, unabhängig von der Agentenzahl. `runGcJob` iteriert
  selbst über alle Agent-Datenbanken; ein Job je Agent hätte denselben Bestand mehrfach
  durchgearbeitet, gleichzeitig, zur selben Minute.

## [7.3.4] — 2026-08-15

### Behoben

- **`importance = 1.0` wirkt wieder.** Der Wert ist dem Agenten vorbehalten: er markiert
  damit im Gespräch eine Erinnerung, die er subjektiv nicht vergessen will. Die Geste kam
  bis hierher in der Datenbank an und wurde ignoriert — `computeCoreMemoryScore` verlangte
  zusätzlich `emotionalIntensity >= 0.95`, und diesen Wert kann der Agent gar nicht setzen;
  er stammt aus der automatischen Tonanalyse des Textes. Eine ruhig formulierte
  Sicherheitsnotiz, genau der gemeinte Fall, hat emotionale Intensität 0. Live betroffen:
  zwei medizinische Sicherheitsnotizen, beide ungeschützt.
- **Core-Memory war rechnerisch unerreichbar.** `novelty` und `userCorrection` wurden in
  beide Scores eingerechnet, existieren aber als Spalten nicht und wurden über die gesamte
  Historie nie geschrieben. Sie trugen 10 % des Core- und 30 % des Flashbulb-Scores: Core
  lag damit bei maximal 0,90 gegen Schwelle 0,95, Flashbulb feuerte nur im singulären Punkt
  `1.0/1.0`. Die Gewichte sind auf die tatsächlich vorhandenen Merkmale normiert. Dieser
  Befund war als M1-03 seit dem 16.06.2026 dokumentiert und nie umgesetzt.
- Die Beschreibung des `importance`-Parameters nennt den Vertrag jetzt ausdrücklich. Vorher
  stand dort nur „Importance 0-1 (default 0.5)" — der Agent konnte von der Reservierung
  nichts wissen.

### Hinzugefügt

- `scripts/backfill-manual-core-markers.mjs` rüstet den Schutz für bereits gespeicherte
  `importance = 1.0`-Erinnerungen nach. `applyDynamicsDefaults` kodiert nur bei neuen
  Einträgen, ältere Markierungen blieben deshalb wirkungslos. Dry-Run als Standard.

## [7.3.3] — 2026-08-15

### Behoben

- Der Garbage Collector ist überhaupt erst auslösbar. `gc-run` stand als einziger
  interner Job in keiner einzigen Cron-Deklaration — weder im Installer noch live —
  und lief deshalb nie von selbst. Er ist jetzt als achter Feature-Cron aufgenommen
  (täglich 04:45 Europe/Berlin, nach `consolidate-daily`, das seine Kandidaten erzeugt).
  Ein Lauf genügt: `runGcJob` iteriert selbst über alle Agent-Datenbanken.
- Die GC-Policy ist konfigurierbar. `runGcJob` liest `maxDbSizeMb`, `maxMemoryCount` und
  `minMemoryStrength` und meldet ohne mindestens einen davon `no_policy` — das Manifest-Schema
  kannte aber nur `enabled` und ist `additionalProperties: false`. Die Policy war damit
  unerreichbar, der GC konnte strukturell nie etwas archivieren. Alle drei Felder sind jetzt
  im Schema deklariert, mit Unter- bzw. Obergrenzen.
- Der GC-Cron wird nur provisioniert, wenn `gc` ausdrücklich eingeschaltet ist — ohne Policy
  entstünde sonst genau der Leerlauf-Job, den diese Serie beseitigt hat.

## [7.3.2] — 2026-08-15

### Behoben

- Der Klassifizierer schreibt seinen Default-Typ wieder durabel. `fakt` ist der vom
  Prompt vorgeschriebene Rückfallwert und wird in `critical-classifier.js` ausdrücklich
  vor der Deklassierung zu `note` geschützt — er fehlte aber im Enum von `safeType`,
  wodurch `updateCardType` jede nicht-kritische Klassifikation mit
  `Invalid type: "fakt"` abwies. Live gemessen auf main (15.08., erster Lauf unter
  7.3.0): `processed: 5, classified: 0, errors: 5`, und der Cron meldete alle drei
  Stunden Fehlschlag. Der Defekt lag seit dem 28.05.2026 schlafend, weil
  `findRecentUnclassified` nie etwas lieferte; der Sentinel-Fix aus 7.3.0 hat ihn
  freigelegt, nicht verursacht.

## [7.3.1] — 2026-08-15

- Critical Reviews wählen `type`, `confirmed`, `age` und Pagination korrekt aus.
- REM, Skill Miner, Daily Compaction, Graph und CRR laufen scope- und owner-isoliert.
- Tombstone-Reparaturen sind fail-closed und an Archiv und Event gebunden.
- Persistente Scan-Cursor sind owner-gebunden; fixed-prefix starvation ist beseitigt.
- Compaction behandelt Duplikate über Validitätsfenster hinweg, schließt bei Query-Fehlern fail-closed, nutzt dauerhafte private/user Proposal-Sinks und weist planned/persisted/executed Counts ehrlich aus.
- Ein echter registrierter Runtime-Negativtest und ein unabhängiger Sol-Reaudit decken die Sicherheitsgrenzen ab.

## [7.3.0] — 2026-08-15

### Hinzugefügt

- **Bi-Temporal Memory (`validFrom`/`validUntil`).** Zwei neue Spalten für
  die REAL-WORLD-Gültigkeit eines Fakts ("Firma A war gültig von X bis Y"),
  bewusst getrennt von System Time (`createdAt`/`updatedAt` — wann PLUR1BUS
  eine Zeile erfasst/bearbeitet hat, nie wann der Fakt real galt) und von
  `expiresAt` (ein hartes TTL, das eine Zeile aus dem Recall ENTFERNT —
  `validUntil` ist das semantische Gegenteil: die Zeile bleibt vollständig
  vorhanden und durchsuchbar, nur der Fakt gilt ab diesem Zeitpunkt nicht
  mehr). `0` bedeutet auf beiden Seiten "keine bekannte Grenze" (dasselbe
  Idiom wie `expiresAt`s `0` = "kein TTL"), Grenzregel links-inklusiv/
  rechts-exklusiv (`validFrom <= validAt < validUntil`). Historische Fakten
  werden NICHT als Versionsketten-Edit modelliert — ein neuer, unabhängiger
  Fakt ("Firma B") ist eine eigene Zeile, der alte Fakt ("Firma A") bleibt
  `status: "active"` mit geschlossenem `validUntil` (`applyValidTimeCloseToLanceDb`,
  kein Versionierungs-Edit); beide koexistieren, `validAt` beim Recall
  entscheidet, welche Zeile eine Anfrage sieht. Neu in `lib/valid-time.js`:
  `isEntryValidAt`, `normalizeCapturedTimestamp` (nie werfend, degradiert auf
  `0` = unbekannt), `hasDisjointValidityWindows`/`combineValidTimeForMerge`
  (Merge-Sicherheitswächter), `buildValidTimeClosePatch` (verweigert eine
  unbekannte oder invertierte Grenze).
- `validAt` ist opt-in auf `memory_recall`/`memory_search` (Query-Seite),
  Default `null` = keine zeitliche Filterung; Zeilen mit bekannten
  `validFrom`-/`validUntil`-Grenzen bleiben dabei auswählbar und werden im
  Recall sichtbar mit ihren Grenzen beschriftet. `buildUpdateEntry()`
  (`lib/safe-update.js`) vererbt
  `validFrom`/`validUntil` unbedingt und unverändert über einen
  inhaltsändernden `safeUpdate()` — eine Umformulierung ändert nicht, wann
  ein Fakt zu gelten begann (direktes Gegenstück zu Blocker 2 aus der
  `epistemicStatus`-Änderung oben).
- Die initiale und die verfeinerte ANN-Suche schieben bei explizitem `validAt`
  das Gültigkeitsprädikat vor das harte Kandidatenlimit in LanceDB. Meldet ein
  schreibgeschützter Legacy-Namespace spezifisch eine fehlende
  `validFrom`-/`validUntil`-Spalte, erfolgt exakt ein Retry ohne Prädikat;
  anschließend greift derselbe JavaScript-Lifecycle-Filter. Andere
  Query-Fehler werden unverändert weitergegeben.
- LanceDB-Schema-Migration um zwei weitere Spalten erweitert (`validFrom`,
  `validUntil`), idempotent über das bestehende `addColumns`/`valueSql`-Muster.
- `lib/jobs/memory-compaction.js`: zwei textlich kompatible, aber zeitlich
  disjunkte Kandidaten werden nicht mehr für einen LLM-Merge vorgeschlagen,
  sondern auf die bestehende `mark_redundant`-Aktion umgeleitet (Grund
  `compatible_text_disjoint_validity_window`). Diese Aktion wird als Proposal
  geloggt/persistiert und gehört nicht zum Low-Risk-Auto-Apply; disjunkte
  historische Zeilen werden dadurch weder automatisch zusammengeführt noch
  archiviert.
- Recall- und Namespace-Dedup sind ebenfalls validity-aware: bekannte,
  disjunkte Zeitfenster bleiben getrennt; Canonical-Origin-Brücken werden
  atomar gegen alle überlappenden Gewinner geprüft, damit keine
  überlappenden Duplikate zurückbleiben.
- **Capture-seitige Befüllung von `validFrom`/`validUntil` ist verdrahtet.**
  Das `memory_store`-Tool-Schema hat jetzt optionale `validFrom`/
  `validUntil`-Parameter (die Beschreibungstexte sagen dem Modell explizit,
  wann ein Datum gesetzt werden darf und wann nicht — vage relative Phrasen
  wie "seit letztem Monat" bleiben unverändert im Text, ohne ein Datum zu
  raten). Beide Live-Store-Pfade (`storeMemoryFromToolParams`, die inline
  Kopie im `memory_store`-Tool) rufen `normalizeCapturedValidityWindow()` auf den
  eingehenden Parametern auf, bevor der Eintrag gebaut wird, und rufen an
  ihrer jeweiligen Store-Zeit-LLM-Merge-Stelle jetzt tatsächlich
  `hasDisjointValidityWindows()` auf (direkt neben dem bestehenden
  `validateMergedTextPreservesFacts`-Abbruch-Guard) — ein Merge-Kandidat mit
  bekanntem, disjunktem Gültigkeitsfenster bricht den Merge ab und fällt auf
  den normalen, getrennten Store zurück; ein erlaubter Merge übernimmt
  `validFrom`/`validUntil` über `combineValidTimeForMerge()`, statt sie
  stillschweigend zu verlieren. `findMergeCandidate`s Projektion trägt beide
  Felder, damit der Wächter überhaupt etwas zum Vergleichen hat.
- Dauerhafte Store-Merges schreiben zusätzlich zur Kandidaten-ID einen
  stabilen `valid-time:<from>:<until>`-Fingerprint in das bestehende
  `mergedFrom`-JSON-Array. Verifikation und Retry sind fail-closed bei
  verändertem Kandidatenfenster, abweichenden Replacement-Feldern,
  malformed/non-array JSON oder Legacy-Arrays ohne Fingerprint. Der Kandidat
  wird nach der Replacement-Vorbereitung und unmittelbar vor dem Löschen des
  Originals erneut autoritativ gelesen; konfliktbehaftete bzw. reparierbare
  Forks werden nicht automatisch gelöscht.
- **BigInt-sichere Valid-Time-Auswertung:** LanceDB liefert `int64`-Spalten
  (also auch `validFrom`/`validUntil`) in JS als natives `BigInt` zurück;
  `0n` muss dabei wie `0` eine unbekannte/offene Grenze bleiben. Der zentrale
  `toFiniteMs()`-/`knownWindow()`-Pfad akzeptiert nur safe-integer Numbers
  beziehungsweise sicher darstellbare BigInts und wird von
  `isEntryValidAt()`, Disjointness- und Merge-Union-Logik gemeinsam genutzt;
  Grenzen bleiben links-inklusiv und rechts-exklusiv.
- Phase 2 ist durch Pure-, Pipeline-, Migration-, Dedup-/Compaction- und
  Durable-Merge-Regressionen abgedeckt. Verifizierter Gesamtlauf: 3.609 Tests,
  3.608 bestanden, 0 fehlgeschlagen, 1 übersprungen, 630 Suites.
- **Explicit Trust State (`epistemicStatus`).** Neues, von `origin.trustLevel`
  (WER hat etwas behauptet) und `confidence` (numerische Sicherheit) bewusst
  getrenntes Feld: `untrusted | observed | corroborated | trusted | disputed |
  invalidated` — eine claim-level Einschätzung, wie sehr einer Erinnerung
  gerade vertraut werden soll. Neu in `lib/epistemic-status.js`:
  Übergangsmatrix (Permission-Matrix nach Actor-Tier `human` /
  `system:tombstone-cascade`, nicht State-Machine), Versionsgrenzen-Regel
  (`disputed`/`invalidated` vererben sich unbedingt vorwärts,
  `trusted`/`corroborated` fallen bei inhaltlicher Bearbeitung auf `observed`
  zurück, Legacy-Zeilen ohne gespeichertes Feld bleiben ein echtes No-op —
  nie ein implizites `untrusted`), Merge-Regel (der konservativere der beiden
  Ausgangsstatus gewinnt, `disputed` ist sticky).
- LanceDB-Schema-Migration um fünf Spalten erweitert
  (`epistemicStatus`, `epistemicStatusUpdatedAt`, `epistemicStatusActor`,
  `epistemicStatusReason`, `previousEpistemicStatus`), idempotent über das
  bestehende `addColumns`/`valueSql`-Muster.
- Recall-Ausschluss: `invalidated` wird an allen bekannten Lese-/Fallback-Pfaden
  ausgeschlossen (LanceDB-Vektorsuche, `searchByTopic`, NEO-Recall,
  REM-Dream-Kandidaten, Skill-Miner-Evidenz, Wiki-Suche, Kompaktierungs-
  Kandidaten) — sowohl in der SQL-`WHERE`-Klausel als auch in der jeweiligen
  JS-Fallback-Kette, wo eine existiert.
- Weiches Recall-Scoring (`epistemicScoreBoost`) in der LanceDB- und der
  NEO-Recall-Pipeline: legacy/fehlende Werte scoren neutral (0), nur explizit
  gesetzte Werte wirken sich aus.
- Prompt-Labeling: `epistemic="…"` als gerendertes Attribut in
  `formatRelevantMemoriesContext` und `formatNeoRecallContext`.
- Neuer Schreibpfad: `/correct trust <status> <query>` — nutzt dieselbe
  Nonce-Bestätigung und denselben `checkAccess`/Autorisierungs-Gate wie die
  bestehende Inhaltskorrektur; keine neue Berechtigungsstufe.
- `applyEpistemicStatusToNeo` (`index.js`) fail-closed via `isNeoRecordAccessible()`
  abgesichert — das NEO-Gegenstück zu `applyEpistemicStatusToLanceDb`s
  `checkAccess()`-Gate fehlte bis zum zweiten Review-Durchlauf; die Funktion
  ist aktuell nirgends verdrahtet, aber eine exportierte Mutations-API ohne
  Autorisierungsprüfung wäre beim ersten Verdrahten ein stiller
  Scope-Bypass gewesen.
- 61 neue Tests, verteilt über `tests/epistemic-status.test.js` (57),
  `tests/rem-dream-acl.test.js` (+2, Fallback-Pfad-Abdeckung) und
  `tests/smoke-wiki-command.test.js` (+2, Fallback-Pfad-Abdeckung).
  Ergänzt nach zwei unabhängigen Reviews um: Requirement 3 (Assistant-/
  Agent-generierter Content wird nie automatisch `trusted`, über den echten
  `applyDynamicsDefaults → normalizeEntryForTable → store`-Pfad, für alle
  vier `MEMORY_ORIGINS`), Requirement 10 (Reindexing reaktiviert kein
  `invalidated`-Memory, über den echten `db.search → vectorSearchActive`-Pfad),
  die vier bislang ungetesteten Fallback-Zweige aus Auflage B
  (`loadCandidateMemories` ohne `where()`/mit werfendem `where()`;
  `searchByKind`/`isActiveKindRow` ohne `where()`/mit werfendem `where()`,
  über den echten `runWikiCommand`-Pfad), und die Ablehnungsfälle für den
  neuen `applyEpistemicStatusToNeo`-ACL-Gate.

### Behoben

- **Vier Abfragen ließen einen Deckel entscheiden, was sie überhaupt zu sehen
  bekommen.** Jeweils ein `limit(N)` ohne `where`-Pushdown, hinter dem in
  JavaScript weitergefiltert wurde. LanceDB liefert in Einfügereihenfolge, der
  Präfix sind also die ältesten Zeilen; auf einer Tabelle über dem Deckel lagen
  die gesuchten Zeilen sämtlich außerhalb. Der Deckel entschied damit nicht, wie
  viele Zeilen zurückkommen, sondern *welche überhaupt betrachtet werden*.
  Read-only an den Live-Daten gemessen (14./15.08.2026, bernhardine 13.700
  Zeilen / main 9.375): `loadCompactionCandidates` sah 0 statt 1.965 bzw. 1.071
  Kandidaten, `skill-miner`s `loadMemories` 0 statt 589 bzw. 323. Betroffen
  waren außerdem `findPendingCriticalReviews` (Pending-Review-Ledger und
  Kurzreferenz-Auflösung von `/plur1bus critical`) und `findUnconfirmedCritical`
  (bislang maskiert, weil noch keine Critical-Typen existierten). Alle vier
  filtern jetzt in der `where`-Klausel; der Deckel greift danach und ist
  parametrisierbar. Das JS-Prädikat bleibt überall als konvergierendes
  Sicherheitsnetz stehen, inklusive Fallback für Query-Builder ohne `where()`.
- **Der Critical-Klassifizierer lief seit `2291f95` (28.05.2026) ins Nichts.**
  `MemoryDB.normalizeEntryForTable` setzt bei jedem Insert `type = "memory"` —
  ein Schema-Zwang, LanceDB verlangt jedes Feld. `findRecentUnclassified` suchte
  aber `type IS NULL OR type = ''`. Die Schnittmenge war für jede je
  gespeicherte Karte leer; jeder Cron-Lauf loggte
  `{"processed":0,"note":"no recent unclassified cards"}`. `"memory"` ist ein
  Speicher-Sentinel und kein Klassifikationsergebnis (das Vokabular ist
  `person`/`beziehung`/`geburtstag`/`geld_konto`/`gesundheit`/`zugang_passwort`
  plus `fakt`/`info`/`note`) und gehört deshalb in `UNCLASSIFIED_TYPES`. Zwei
  weitere Defekte derselben Klasse mitbehoben: die Rückschau war fest auf 30
  Minuten verdrahtet, während der Cron alle 3 Stunden läuft (150 von 180 Minuten
  wurden nie angesehen — das Fenster wandert nur nach vorn, was einmal
  herausfällt, bleibt für immer unklassifiziert; Default jetzt 24 h und über
  `criticalPush.sinceMinutes` überschreibbar), und der Zeilendeckel von 50 pro
  Lauf ließ Karten stranden (live gemessen bis zu 90 neue Karten je
  200-Minuten-Fenster; jetzt 500).
- **rem-dream: die ACL-Partition deckte den Scope der Daten nie ab.** Der
  Aufrufer baute sie ausschließlich als `user` oder `workspace`, nie
  `agent-private`. `loadCandidateMemories` filtert über `sameRemBindings`, und
  das vergleicht `a.scope === b.scope`; live sind 70 von 70 (bernhardine) bzw.
  49 von 49 (main) Kandidaten `agent-private`, also fiel jede Zeile heraus und
  der Job meldete dauerhaft `too_few_memories, count: 0`. `buildRemPartitions()`
  liefert jetzt alle sinnvollen Partitionen in Laufreihenfolge, `agent-private`
  zuerst, und der Aufrufer läuft je Partition. Mehrere Läufe waren
  architektonisch vorgesehen und wurden nur nie genutzt: `buildRunKey` bindet
  den Run-Key an die Partition, `writeRemDreamToVault` schreibt nach
  `${weekOf}-${partition.key}-rem-dream.md` — getrennte Deduplizierung,
  getrennte Dateien.
- **Ein abgebrochener Append legte die gesamte Erfassung eines Agenten stumm
  still.** `findBlockingTombstoneForCapture` lieferte bei `corruptLines > 0`
  einen synthetischen Blocker für *jeden* `memory_store`, und
  `readTombstonesFromRegistry` warf parallel bei jedem Forget-Retry. Auslöser
  war eine einzige abgeschnittene `appendFileSync`-Zeile (Absturz, ENOSPC);
  einziges Signal war eine `warn`-Zeile, einen Reparaturweg gab es nicht.
  Toleriert wird jetzt ausschließlich ein echter torn write — letzte physische
  Zeile, ohne abschließendes `\n`, syntaktisch unvollständiges JSON, Rest
  vollständig gültig. Das Fragment wandert unter Lock beweissicher nach
  `<agent>.corrupt.log` (bewusst nicht `.jsonl`: `reapply-tombstones.mjs` leitet
  seine Agent-Liste aus den Dateinamen ab und hätte sonst einen Phantom-Agenten
  erfunden und jedes Snapshot-Restore fail-closed abgebrochen), die Registry
  wird per `truncate` gekürzt — nicht per `rename`, damit ein paralleler
  `O_APPEND`-Deskriptor nicht ins Leere schreibt — und anschließend vollständig
  neu validiert. Jeder Fehlschlag bleibt fail-closed. Vollständiges JSON, das
  die Validierung nicht besteht, und ein beschädigter Tail *mit* Newline gelten
  weiterhin als Korruption.
- **`/plur1bus critical` mutierte ohne Per-Karten-ACL.** Gegated war nur über
  `checkAuth(destructive)`, ein Chat-/Kanal-Gate, während
  `findPendingCriticalReviews` jede Critical-Karte des Agenten lieferte —
  unabhängig von `scope`/`ownerUserId`/`agentId`. In einer geteilten Agent-DB
  konnte ein anderer autorisierter Sprecher fremde Karten listen (Typ und
  Existenz, etwa `zugang_passwort`) und per `accept`/`reject` mutieren; `edit`
  gab zusätzlich `card.title` aus, also die ersten 80 Zeichen des Inhalts. Der
  ACL-Filter läuft jetzt **vor** `assignShortRefs`, dadurch bekommt eine fremde
  Karte gar keine Kurzreferenz und Liste, `accept`, `reject` und `edit` sind mit
  einer Änderung abgedeckt. Ohne Kontext bleibt die Liste vollständig — der
  Klassifizierer-Cron läuft im Systemkontext.
- **`correctCard` konnte eine getombsteinte Erinnerung wiederbeleben.** Gelesen
  wird über `db.getCard()`, das keinen Status-Filter hat; `card.status` wurde
  nicht geprüft. `updateCard` hätte eine neue aktive Zeile mit dem korrigierten
  Text und neuer ID angelegt und den Tombstone der alten mit `superseded`
  überschrieben — eine Resurrection, die `reapply-tombstones.mjs` nicht
  einfängt, weil die Registry nur die alte ID kennt. Erreichbar war das über das
  Fenster suchen → Bestätigung anfordern → vergessen → Bestätigung einlösen.
  Abgelehnt wird jetzt mit derselben Meldung wie „nicht gefunden"; ein eigener
  Text wäre ein Existenz-Orakel. Aus demselben Grund vereinheitlicht:
  `memory_forget` unterschied im ID-Pfad zwischen `Memory <id> not found.` und
  `No matching memory found.`
- **`getRecentForGraph` und `rem-dream` bauen ihre `where`-Klausel jetzt aus dem
  Live-Schema.** Eine feste Klausel bricht, sobald eine referenzierte Spalte
  fehlt, und der `catch` verwandelt den Fehler still in einen ungefilterten
  Präfix-Scan beziehungsweise in ein leeres Ergebnis ohne Logzeile — bei
  `getRecentForGraph` bedeutet das, dass `buildEdgesForSession` keine
  Bestandserinnerungen sieht und nur noch Kanten innerhalb einer Sitzung
  entstehen. Zusätzlich NULL-sicher formuliert:
  `(epistemicStatus IS NULL OR epistemicStatus != 'invalidated')` statt der
  dreiwertigen Kurzform, die Zeilen ohne gesetzten Wert still verworfen hätte.
- **`superseded` fiel aus dem Active-Scan und damit aus der Garbage
  Collection.** Die Umstellung auf eine Positiv-Whitelist war für Recall, Shared
  Search und die Vault-Notizen richtig, schloss aber auch überholte Fassungen
  aus, die die alte Negativliste eingeschlossen hatte. `garbage-collector.js`
  zählt alles außer `archived`/`deleted` als sammelbar, bezieht seine Eingabe
  aber ausschließlich aus dem Active-Scan — zusammen mit dem entfallenen
  Hard-Delete wuchs die Tabelle nur noch. Die gemeinsame Whitelist bleibt
  unangetastet; der GC bekommt mit `scanCollectable*` einen eigenen,
  ausdrücklich benannten Pfad.
- **skill-miner prüfte Felder, die es auf `memories`-Zeilen nicht gibt.**
  `isTrustedSkillEvidence` verlangte `origin === "user_confirmation"` oder
  `trustLevel ∈ {validated, curated}`. `trustLevel` gehört zu NEO
  (`lib/neo-arch.js`), nicht zur `memories`-Tabelle, und `origin` nimmt real nur
  `dm`/`group`/`cron`/`internal`/`dreaming-promotion`/`memory-md-migration`/
  `dream` an — beide Zweige waren unerfüllbar. Das Gate nutzt jetzt den
  Trust-Zustand, den LanceDB tatsächlich führt (`epistemicStatus`, zugelassen
  sind `corroborated` und `trusted`), und dieselbe Funktion trägt Aufnahme *und*
  Bewertung, die vorher getrennte Definitionen hatten.
- **`findBlockingTombstoneForCapture` las bei jeder Erfassung die vollständige
  Registry synchron ein** und parste sie zeilenweise — blockierend im
  Event-Loop, ohne Cache und ohne Size-Cap, bei einer Datei, die um zwei Zeilen
  pro Forget wächst und nie kompaktiert wird. Die geparste Registry wird jetzt
  je Datei gecacht und über `mtimeMs` und Größe validiert; beide Schreibpfade
  ändern beides, eine zusätzliche Invalidierung ist deshalb nicht nötig. Nicht
  kompaktiert wird weiterhin nichts — die Registry ist der Audit-Trail, gekürzt
  werden nur die Parse-Kosten.
- **Kleinkram.** `/plur1bus critical list` war in `isSensitiveChatRead` bereits
  autorisiert, landete im Handler aber im Usage-Zweig. `repair-tombstones.mjs`
  setzte nie einen Exit-Code, auch nicht bei beschädigten Quellzeilen — die
  Umkehrung des fail-closed-Vertrags von `reapply-tombstones.mjs`; dazu ein
  ungenutzter Import entfernt (`npm run lint` ist nur `node --check` und fängt
  so etwas nicht). `critical.failed` wurde ohne `{{error}}`-Var gerendert, der
  Nutzer sah einen hängenden Doppelpunkt. Beide Tombstone-Skripte sind ohne
  `--apply` wieder strikt read-only: die Torn-Tail-Reparatur ist ein
  Schreibvorgang und hätte deren Dry-Run-Zusage gebrochen.

- **`__schema__`-Bootstrap-Zeile (`index.js`, Zweig ohne vorbestehende
  Tabelle) kannte die sieben Spalten der letzten beiden Features nicht**
  (`epistemicStatus`, `epistemicStatusUpdatedAt`, `epistemicStatusActor`,
  `epistemicStatusReason`, `previousEpistemicStatus`, `validFrom`,
  `validUntil`). `MemoryDB` hat zwei sich ausschließende Init-Pfade —
  existiert die Tabelle bereits, migriert `addColumns` fehlende Spalten
  nach; existiert sie nicht, definiert die `__schema__`-Bootstrap-Zeile bei
  `createTable` das Schema direkt. Die Bootstrap-Zeile wurde bei beiden
  Features gepflegt, aber ohne die jeweils neuen Spalten — bei einer
  fabrikneuen Agent-Datenbank fehlten sie also beim allerersten `store()`,
  `normalizeEntryForTable` filterte sie über `schemaFieldNames` still weg
  (Datenauswirkung gering, da die weggeworfenen Werte den Defaults
  entsprachen, aber ein Konventionsbruch mit einem echten Fenster ohne
  diese Spalten). Bootstrap-Zeile um alle sieben Felder ergänzt, mit
  denselben Default-Werten und in derselben Schreibweise wie die
  Nachbarfelder der Bootstrap-Zeile bzw. wie die `valueSql`-Defaults der
  zugehörigen `addColumns`-Migrationen (`ensureEpistemicStatusColumns`/
  `ensureValidTimeColumns` in `lib/db-adapter.js`; Strings `""`, Zahlen `0`).
  Bekannte, vorbestehende Einschränkung dabei (nicht neu durch diesen Fix,
  betrifft praktisch alle numerischen Bootstrap-Felder gleichermaßen):
  LanceDB leitet aus dem JS-Literal `0` in der Bootstrap-Zeile `Float64` ab,
  aus dem SQL-Literal `'0'` in `addColumns` dagegen `Int64` — eine frisch
  erzeugte und eine migrierte Tabelle tragen für dieselben Spalten
  dauerhaft unterschiedliche Arrow-Typen. Neuer `it()`-Block in
  `tests/smoke-migration.test.js` belegt am frisch erzeugten
  `createTable`-Zweig, dass ein beim allerersten `store()` übergebener
  `epistemicStatus`-/`validFrom`-Wert jetzt tatsächlich persistiert statt
  gefiltert zu werden.

### Bekannte Lücken (bewusst offen)

- `applyValidTimeCloseToLanceDb` (Schließen eines historischen
  Gültigkeitsfensters) hat weiterhin keine Chat-Command-Oberfläche (z. B.
  `/correct`) — der Adapter ist autorisiert, auditiert und direkt getestet,
  aber nirgends im Chat verdrahtet.
- `system:tombstone-cascade` (die Actor-Stufe, die eine Erinnerung nur auf
  `invalidated` setzen darf) ist implementiert und isoliert getestet, aber
  weiterhin nirgends verdrahtet. Die frühere Begründung („`/forget` löscht
  Zeilen hart") gilt seit dem kanonischen Tombstone-Vertrag nicht mehr —
  `forgetCard` tombstoniert Archive-First, die Zeile bleibt also erhalten. Die
  Kaskade hätte jetzt etwas zu markieren, ruft sie aber niemand auf.
- skill-miner fördert bis auf Weiteres nichts. Das Gate lässt nur
  `corroborated`/`trusted` zu, und diese Werte setzt ausschließlich
  `/plur1bus correct trust` von Hand; `combineEpistemicStatusForMerge` nimmt das
  Minimum der Leiter und kann nur herabstufen. Bestandszeilen normalisieren nach
  der Migration auf `untrusted`. Das ist die bewusste fail-closed-Entscheidung,
  keine Regression — nur sollte niemand erwarten, dass der Job nach dem Upgrade
  Vorschläge produziert.
- Der Merge-Zweig in `lib/jobs/memory-compaction.js`s `executeActions()` ist
  mit der korrekten `epistemicStatus`-Kombinationsregel ausgestattet, aber in
  der aktuellen Codebasis über `isLowRiskAutoApplyAction()` auf
  `type==="delete"` beschränkt — der Merge-Zweig wird nie automatisch
  ausgeführt (nur als Proposal persistiert), unabhängig von diesem Feature.
- `durableMergeWriteKey` (index.js) hängt seit Phase 2 zwei zusätzliche
  Elemente an das JSON-Array an, das zu einem SHA256 verhasht wird — auch
  wenn beide Gültigkeitsgrenzen unbekannt (`0`) sind. Der
  Idempotenz-Vertrag („gleicher Retry ⇒ gleicher `replacementId`") hält
  nicht über die Versionsgrenze: Ein Merge, der VOR dem Upgrade abgestürzt
  ist, wird beim Retry NACH dem Upgrade nicht wiedererkannt
  (`db.getById(replacementId)` findet die alte Zeile nicht), sodass eine
  zweite Replacement-Zeile neben der verwaisten alten entsteht. Fenster eng
  (Absturz mitten im Merge), kein Datenverlust, kein Fehlerabbruch.
  Das ist ein anderer Mechanismus als der bereits getestete Fall in
  `tests/memory-store-merge-archive-first.test.js` („rejects a legacy
  mergedFrom array that lacks the validity fingerprint"). Jener Test erzwingt die
  Wiederauffindung der alten Zeile per Mock und belegt, dass der
  Fail-Closed-Wächter dann korrekt greift — er belegt nicht, dass die alte
  Zeile im Realbetrieb überhaupt gefunden wird.

## [7.2.6] — 2026-08-11

Wartungs-Release. Das Deploy-Manifest deckte nur einen Bruchteil der
ausgelieferten Skripte ab, wodurch Operator-Werkzeuge im Deploy still
veralteten.

### Behoben

- **`verify-plugin-deploy.mjs --repair` synchronisierte 18 der 22
  ausgelieferten Skripte nie.** Das Paket liefert `scripts/` vollständig aus,
  `DEPLOY_FILES` führte davon aber nur vier Laufzeit-nahe Einträge. Alles
  andere blieb im Deploy auf dem Stand der letzten Paket-Installation stehen —
  und veraltete unbemerkt, weil der Integritätscheck nur meldet, was er kennt.

  Aufgefallen am 2026-08-11: Das Deploy wies sich als 7.2.5 aus, die dortige
  `maintain-lancedb.mjs` war aber zwei Wochen alt (231 statt 276 Zeilen) und
  enthielt den 7.2.5-Fix nicht. Betroffen waren fünf Dateien, darunter eine,
  die im Deploy komplett fehlte (`migrate-neo-workspace-generations.mjs`).

  Alle ausgelieferten Skripte stehen jetzt im Manifest. Das ist reine Kopie-
  und Prüfsummen-Abdeckung: Der Smoke-Test importiert ausschließlich Dateien
  aus `EXPORT_EXPECTATIONS`, die Skripte werden also nicht ausgeführt.

- Ein Test hält Manifest und `scripts/`-Verzeichnis künftig deckungsgleich, in
  beide Richtungen — neue Skripte müssen aufgenommen werden, und
  Manifest-Einträge ohne Datei fallen auf.

## [7.2.5] — 2026-08-11

Wartungs-Release. Ein einziges Backup-Verzeichnis konnte die komplette
LanceDB-Wartung lahmlegen.

### Behoben

- **`maintain-lancedb.mjs` brach ab, sobald im Namespace-Root ein Verzeichnis
  ohne gültige Agent-ID lag.** `discoverVersionDirs` rief `safeAgentId()` auf
  jedem Unterverzeichnis auf und warf bei allem, was nicht dem Agent-ID-Muster
  entspricht. Im Live-System liegen dort neben den Agenten auch Backup-Kopien
  wie `bernhardine.bak-20260804` — deren Punkt im Namen ließ das Skript sofort
  aussteigen, sodass für **keinen** Agenten mehr Manifeste geprunt wurden. Die
  Wartung lief damit seit dem Anlegen der Backups am 2026-08-04 ins Leere.

  Folge in der Praxis: `bernhardine` stand bei **1333** Manifest-Versionen,
  `main` bei 507, `heisenberg` bei 302 — genau der Zustand, vor dem der
  Skript-Header warnt („making connection startup visibly slow and causing
  gateway timeouts"), und eine plausible Ursache der beobachteten
  `recall timed out`-Meldungen.

  Solche Verzeichnisse werden jetzt übersprungen statt zu werfen, und dabei
  sichtbar im Output gemeldet — Backups bleiben unangetastet, aber sie
  verschwinden auch nicht stillschweigend.

## [7.2.4] — 2026-08-11

Korrektheits-Release für den Recall-Lesepfad. Erinnerungen tragen im Prompt
wieder ihr tatsächliches Alter, die Statusstrafe für degradierte Records wirkt
überhaupt erst, und `/correct` zeigt vor dem Überschreiben, was es überschreibt.

### Behoben

- **Recall-Treffer erschienen dauerhaft mit `age="unknown"` und
  `freshness="unknown"`.** Nicht die Datenbank war schuld — eine Read-only-Probe
  über alle Namespaces fand 25.550 Zeilen, davon 0 ohne `createdAt`. Der Defekt
  saß in der Mapping-Schicht: Drei von vier Produzenten von Prompt-Items ließen
  die Zeitstempel fallen. Canonical-Treffer aus `KNOWLEDGE.md` trugen
  strukturell nie einen (sie nutzen jetzt die Datei-mtime und werden als
  `authoritative` vom Operational-Guard ausgenommen, weil kanonische Dokumente
  die Referenz sind, *gegen* die verifiziert wird); Semantic-Lens-Treffer
  verloren `createdAt` im Mapping, obwohl der Eintrag es trug; der
  Reactivation-Block rendete `age`/`freshness` gar nicht.
- **`buildTemporalProvenance` warf `RangeError` bei Zeitstempeln außerhalb des
  darstellbaren `Date`-Bereichs** und hätte damit das gesamte
  Recall-Rendering abgerissen. `parseMemoryTimestamp` verwirft solche Werte
  jetzt wie einen fehlenden Zeitstempel. Damit ist zugleich garantiert, dass
  `ageLabel` immer `/^(unknown|\d+[mhd] ago)$/` genügt — relevant, weil der
  Reactivation-Block `untrusted="true"` trägt.
- **Die Statusstrafe für `demoted`/`conflict` lief vollständig ins Leere.** Die
  JSONL-Stores sind append-only Event-Logs: `transitionRecordStatus` hängt eine
  neue Zeile unter derselben ID an, statt die alte zu ersetzen. `routeNeoRecall`
  deduplizierte am Eingang nach Array-Reihenfolge und behielt damit die Kopie
  von *vor* der Transition — ein degradierter Record wurde also mit seinem alten
  `active`-Status bewertet. Gemessen: `active=0.371` gegen `demoted=-0.116` bei
  einem Live-`minScore` von 0.08; die veraltete Kopie kam durch, die aktuelle
  wäre herausgefiltert worden. Die Dedup wählt jetzt die jüngste Revision.
- **Das Modell konnte den Status ohnehin nicht sehen.** Das Neo-Template
  rendete `lane`/`category`/`trust`/`id`/`score`, aber kein `status` — obwohl
  das Memory-Prompt-Supplement anweist, `active`/`promoted` gegenüber
  konfligierenden Karten zu bevorzugen. Die Anweisung setzte eine
  Unterscheidung voraus, die das Datenformat nicht lieferte.
- **`/correct` bestätigte einen Titel und überschrieb den Volltext.** Die
  Zielkarte wird unscharf gesucht (`searchByTopic` ohne Mindestscore;
  „eindeutig" heißt nur, dass der Top-Score den zweiten um mehr als 0.15
  schlägt), der Dialog zeigte aber nur einen 80-Zeichen-Titel. Er zeigt jetzt
  Alt- und Neu-Text im Klartext. Damit stimmt auch die Provenance:
  `payload.oldText` trug bisher den *Suchbegriff* statt des ersetzten Inhalts,
  woraus `updateEvidence` seine Beweiszeile baute.

### Geändert

- `createdAt` erhält in `normalizeEntryForTable` einen Default. Es war als
  einziges von rund 50 Feldern ohne Absicherung; Defense-in-depth, kein
  beobachteter Fall.
- `formatReactivationContext` nimmt ein `now`-Argument, analog zum
  Schwester-Formatter, damit das Alter testbar ist.

### Entfernt

- Verzeichnis `plur1bus/` — verwaistes Staging-Verzeichnis aus der
  5.0.0-Umstellung, zuletzt zur Zeit von v6.6.0 angefasst, von nichts
  importiert, in keiner Test-Glob und in keinem Release enthalten (geprüft per
  `npm pack --dry-run` und am Release-Artefakt 6.8.7). Es war nicht einmal
  lauffähig: `plur1bus/index.js` importierte ein nicht existierendes
  `./lib/categorize.js`.

## [7.2.3] — 2026-08-10

Wartungs-Release. Behebt die LanceDB-Timeouts, die `classify-recent` unter Last
reihenweise scheitern ließen, und macht die Testsuite auf macOS lauffähig.

### Behoben

- **`findRecentUnclassified` materialisierte pro gescannter Zeile den kompletten
  Embedding-Vektor.** Die Abfrage selektierte alle Spalten, also auch `vector`
  mit 1536 Dimensionen, und filterte `type` erst lokal im Anschluss. Unter
  Embedding-Drain-Last wuchsen Full-Scans dadurch von rund 60 ms auf über 13
  Sekunden und rissen das Read-Timeout. Die Abfrage wählt jetzt alle Spalten
  außer `vector` und zieht den `type`-Filter in die WHERE-Clause, sodass
  LanceDB früher aussortiert. Die Spaltenliste stammt aus dem Live-Schema,
  damit spätere `ensureXColumns`-Erweiterungen nicht brechen; der lokale
  `type`-Filter bleibt als Guard für Zeilen ohne `type`-Spalte (alte Schemas,
  injizierte Tabellen).
- **Das Read-Timeout von 10 s war für reale LanceDB-Last zu knapp.**
  `findRecentUnclassified` und `classify-recent` liefen wiederkehrend hinein
  („timed out after 10000ms" in den Cron-Logs vom 2026-08-02).
  `DEFAULT_READ_TIMEOUT_MS` steht jetzt auf 30 s; das Write-Timeout bleibt
  unverändert bei 25 s.

### Hinzugefügt

- **`optimizeTable()` — LanceDB-Fragment-Kompaktierung.** Jeder `add()`- und
  `update()`-Lauf erzeugt neue Fragments. Ohne Kompaktierung sammeln sich
  tausende Mini-Datafiles an (beobachtet: rund 6000 Dateien bei 9000 Zeilen)
  und ziehen Full-Scans in das Read-Timeout. Die Funktion kapselt
  `table.optimize()` für einen periodischen Wartungsjob und arbeitet mit einem
  bewusst großzügigen Timeout von 10 Minuten, weil `optimize()` auf großen
  Tabellen das normale Write-Timeout deutlich überschreitet. Alte Versionen
  werden gepruned (Standard: älter als 7 Tage), ein Rollback bleibt über die
  LanceDB-Versionierung möglich.

### Sicherheit

- `brace-expansion` angehoben, um das npm-Audit-Gate zu entsperren
  (GHSA-rgw5-rvv9-x895).

### Intern

- Testsuite läuft jetzt auch auf macOS: `realpath`-Auflösung für temporäre
  Verzeichnisse, plattformspezifische Tests werden gezielt übersprungen, und
  die GNU-Kompatibilitäts-Shims greifen nur noch dort, sodass Linux-CI die
  echten `stat`/`realpath` verwendet.

## [7.2.2] — 2026-08-03

### Behoben

- **`package.json` wurde geprüft, aber nie ausgeliefert.** Die Datei stand in
  der Snapshot-Liste des Deploy-Verifiers, nicht aber im Deploy-Manifest: Sie
  wurde für die Versionsprüfung gelesen und beim Kopieren übergangen. Die
  ausgelieferte Datei blieb dadurch auf dem Stand, den ein früherer
  Installationsweg hinterlassen hatte — beim 7.2.1-Deploy wies sie 7.1.7 aus,
  während `openclaw.plugin.json` korrekt 7.2.1 zeigte. Funktional folgenlos,
  da die Laufzeit-Identität aus dem Plugin-Manifest stammt; zwei
  widersprechende Versionsangaben im selben Verzeichnis führen aber jede
  Diagnose in die Irre.

## [7.2.1] — 2026-08-03

Wartungs-Release. Behebt mehrere Fehler, die das episodische Gedächtnis in
der Praxis unbrauchbar gemacht haben.

### Behoben

- **Verwaiste Write-Locks blockierten den NEO-Layer dauerhaft.**
  `.neo-write.lock` ist ein Verzeichnis-Mutex ohne Stale-Recovery: Starb der
  Halter im kritischen Abschnitt — etwa bei einem Gateway-Absturz —, blieb das
  Verzeichnis für immer liegen und **jeder** weitere NEO-Schreibvorgang lief in
  `NEO_WRITE_BACKPRESSURE`. Das Lock trägt jetzt PID und Zeitstempel und wird
  übernommen, wenn der Halter nachweislich weg ist. Ein lebender Halter wird
  ausdrücklich nicht verdrängt.
- **`pruneAll` sprengte die eigene Lock-Deadline.** Der Wartungslauf hielt ein
  einziges Lock über alle Dateien, inklusive des dreistellig großen
  Turn-Journals, und ließ damit parallele Schreiber auflaufen. Das Lock wird
  jetzt pro Datei genommen; Wartungsläufe haben eine eigene, längere Deadline.
- **Episoden gingen bei Fehlern dauerhaft verloren.** Das High-Watermark
  `lastProcessedMessageCount` wurde synchron hochgezählt, während die
  Episoden-Extraktion fire-and-forget lief. Schlug sie fehl, lagen die
  betroffenen Turns anschließend unterhalb des Watermarks und wurden nie wieder
  betrachtet. Das Watermark rückt jetzt erst nach erfolgreicher Nachverarbeitung
  vor; Dedup läuft dabei über Turn-IDs statt über den Batch-Digest, weil ein
  Wiederholungslauf eine breitere Slice verarbeitet.
- **Alle Turns eines Batches trugen denselben Zeitstempel.** Dadurch war in
  jeder Episode `startTime === endTime` und `durationMinutes` gleich 0, und die
  zeitlückenbasierte Gruppierung trennte nie nach Gesprächspausen. Turns
  übernehmen jetzt den Zeitstempel ihrer Nachricht.
- **Der Legacy-Workspace-Pfad wurde entgegengenommen, aber nie gelesen.**
  Workspaces, die auf das gehashte Namensschema migriert sind, verloren damit
  den Zugriff auf ältere Einträge. Lesezugriffe führen kanonischen und
  Legacy-Pfad jetzt zusammen — allerdings nur, wenn der Legacy-Name eine
  verlustfreie Ableitung des Workspace-Keys ist, da die Pfad-Sanitisierung
  mehrdeutig sein kann.
- **Tool-Ergebnisse landeten nie im Gedächtnis.** Der Host liefert sie als
  `role: "toolResult"` mit `toolCallId`; das Plugin filterte auf `role: "tool"`
  und las `tool_call_id`. Beides traf nie zu, entsprechende
  Klassifizierungszweige waren toter Code. Tool-Ergebnisse werden jetzt erfasst
  — gefiltert nach Tool-Art (Shell- und Datei-Rohausgaben bleiben draußen,
  Fehler immer drin) und auf 5000 Zeichen gekürzt. Sie gelten als
  `agent_private`, da sie Dateiinhalte oder Kommandoausgaben tragen können.
- **Systemrauschen wurde als Nutzereingabe erfasst.** Heartbeat-Polls des Hosts
  und die Dream-Generierung des Host-Plugins `memory-core` landeten als
  vermeintliche User-Turns im Journal.

### Hinzugefügt

- **`scripts/migrate-neo-workspace-generations.mjs`** führt historische
  Workspace-Generationen einmalig in den kanonischen Workspace zusammen.
  Dry-Run ist Voreinstellung, geschrieben wird nur mit `--apply` und erst nach
  einem Backup. `reaction-ledger` und `behavior-cards` sind bewusst
  ausgenommen: Der Append-Cap behält die jüngsten Einträge, migrierte Datensätze
  sind älter und würden aktuelle verdrängen.

## [7.2.0] — 2026-08-01

### Hinzugefügt

- **Sichere Reindex-Bridge für promotete Erinnerungen.**
  `scripts/embed-promoted-memories.mjs` ersetzt den bei der früheren
  `sys/`-/Privacy-Migration entfernten lokalen Helfer. Die Bridge liest die
  effektive OpenClaw-Konfiguration, respektiert aktive Schreib-Namespaces,
  übernimmt kompatiblen Vorgängerzustand und arbeitet standardmäßig als
  schreibfreier Dry-Run.
- **Explizite Versionsbindung für Deploy-Prüfung und Reparatur.** Die
  Wartungs-CLIs akzeptieren eine erwartete PLUR1BUS-Version und weisen fehlende
  oder widersprüchliche Release-Metadaten eindeutig aus.

### Geändert

- **Daily Consolidation wird pro Agent um 15 Minuten gestaffelt.** Exakt
  PLUR1BUS-eigene Jobs laufen bei drei Agenten um 04:00, 04:15 und 04:30. Nur
  ausgelieferte Legacy-Identitäten und -Zeitpläne werden migriert;
  benutzerdefinierte oder ähnlich benannte Jobs bleiben unverändert.
- **Deploy-Integrität umfasst den vollständigen Runtime-Importgraphen.** Neben
  statischen werden auch literale dynamische Imports erfasst und vor einer
  Reparatur vollständig geprüft.

### Behoben

- **Keine gemischten Releases bei Teilfehlern oder wechselnden Quellen.**
  Paket- und Manifestversion werden aus denselben gepufferten Bytes wie der
  SHA-256-Quellsnapshot gelesen. Jede fehlgeschlagene Kopie, nachträgliche
  Source-Änderung oder Endvalidierung rollt die gesamte Deploy-Transaktion auf
  den vorherigen Stand zurück.
- **Redigierte Provider-Credentials werden fail-closed behandelt.** Der
  Reindex reicht weder OpenClaws Redaktions-Sentinel noch ein redigiertes
  Literal als echten Schlüssel weiter; ein expliziter, validierter
  Environment-Variablenname kann für Apply-Läufe angegeben werden.
- **Vorgänger-Promotionen werden nicht doppelt eingebettet.** Stabile IDs,
  bestehende semantisch identische Promotionen und kompatible Legacy-Marker
  werden vor dem Schreiben erkannt.

### Kompatibilität

- Der Reindex schreibt niemals ohne `--apply`; Update- und Reparaturpfade
  führen ihn ausschließlich als Dry-Run aus.
- Bestehende benutzerdefinierte Cron-Zeitpläne, Delivery-Ziele und fremde Jobs
  werden nicht übernommen oder überschrieben.
- Die Paketidentität `@cyb3rb1ade/plur1bus-memory` und die Plugin-ID
  `memory-lancedb-namespaced` bleiben unverändert.

## [7.1.9] — 2026-07-30

### Geändert

- **Afterthought und Critical Push laufen standardmäßig nur noch alle drei
  Stunden.** Das reduziert die sechs zuvor halbstündlichen Feature-Jobs um
  rechnerisch rund 83 Prozent. Bestehende, von PLUR1BUS ausgelieferte
  30-Minuten-Zeitpläne werden idempotent migriert; individuell konfigurierte
  Intervalle bleiben unangetastet.
- **Semantic Discovery bleibt beim auslösenden Agenten.** Der Cron verarbeitet
  nur noch die Obsidian-Workspaces dieses Agenten, statt unnötig fremde
  Workspaces einzubeziehen.

### Behoben

- **Active-Memory erzeugt keine Recall-/Capture-Rückkopplung mehr.**
  `:active-memory:`-Unterläufe werden vor expliziten Memory-Command-Ausnahmen
  erkannt und sowohl von Auto-Recall als auch Auto-Capture ausgeschlossen.
- **Kanonische Cron-Session-Keys werden sicher erkannt.** Interne PLUR1BUS-Jobs
  bleiben autorisiert, auch wenn der Host weder `channel` noch `origin` als
  `cron` weiterreicht.

### Kompatibilität

- Die tatsächlichen Afterthought- und Critical-Push-Entscheidungen behalten
  ihre native, agentenspezifische OpenClaw-Modellroute und Thinking-Policy.
- Delivery-Ziele und benutzerdefinierte Cron-Intervalle werden nicht
  überschrieben.

### Verifikation

- Vollständige Suite: 3.314 bestanden, 0 fehlgeschlagen, 1 übersprungen.
- `npm audit`: 0 Schwachstellen.

## [7.1.8] — 2026-07-30

### Behoben

- **Feature-Cron-Setup toleriert langsame redigierte Konfigurations-Snapshots.**
  Der Live-Gateway benötigte für
  `openclaw gateway call config.get --json` etwa 12,5 bis 18 Sekunden. Der
  bisherige 15-Sekunden-Child-Timeout konnte deshalb `ETIMEDOUT` liefern,
  obwohl der Gateway gesund war, und die Cron-Reconciliation blieb ausstehend.
  Ausschließlich dieser Snapshot-Aufruf erhält jetzt 30 Sekunden.

### Unverändert

- Die Konfiguration wird weiterhin genau einmal, redigiert und fail-closed
  geladen. Es gibt keine neuen Retries und keine Änderung am gemeinsamen
  CLI-Timeout.
- Cron-Zeitpläne, Delivery, Modell-Routing und Thinking-Policy bleiben
  unverändert.

### Verifikation

- Der Regressionstest wurde mit 15 Sekunden rot und mit 30 Sekunden grün
  verifiziert.
- Vollständige Suite: 3.309 bestanden, 0 fehlgeschlagen, 1 übersprungen.

## [7.1.7] — 2026-07-30

### Behoben

- **Afterthought- und Critical-Push-Crons starten keinen äußeren Agent-/LLM-Turn
  mehr.** Die automatisch verwalteten Jobs verwenden jetzt ausschließlich die
  exakten Befehle `/plur1bus internal afterthought` und
  `/plur1bus internal classify-recent`. Ein mitgelieferter Host-Patch
  finalisiert deren Plugin-Antwort direkt über OpenClaws normalen
  Delivery-Pfad und kehrt vor `executeCronRun()` zurück.
- **Fail-Closed statt Token-Fallback.** Ein Registrierungs-Guard beansprucht
  nur die beiden exakten Befehle, die ausgelieferten Legacy-Carrier und den
  präzisen alten PLUR1BUS-Ergebnis-Envelope. Ist der Dispatcher nicht
  verfügbar, werden ausschließlich sicher erkannte PLUR1BUS-Feature-Jobs
  markiert und pausiert; individuelle Prompts und fremde Jobs bleiben
  unangetastet. Nach erfolgreicher Reparatur werden nur sicher zuordenbare Jobs
  mit gültiger Delivery wieder aktiviert.
- **Bestehende Jobs werden idempotent migriert.** Die 30-Minuten-Zeitpläne und
  vorhandenen Delivery-Ziele bleiben erhalten; nur die verschwenderischen
  natürlichsprachlichen Carrier-Payloads werden durch exakte interne Befehle
  ersetzt.
- **Hook-Zugriff ist explizit abgesichert.** Installer und Dokumentation
  verlangen `hooks.allowConversationAccess: true`, ohne andere Hook- oder
  Feature-Einstellungen zu überschreiben.

### Kompatibilität

- Die eigentliche Afterthought-Komposition und Critical-Push-Klassifikation
  verwenden weiterhin OpenClaws native, agentenspezifische Modellroute und
  deren Thinking-Policy. PLUR1BUS setzt insbesondere kein mit Kimi
  inkompatibles `thinking: off`.

### Verifikation

- Produktionsanalyse: Sechs halbstündliche Legacy-Carrier verursachten im
  untersuchten Tagesausschnitt 6.148.690 unnötige äußere Input-Tokens, meist
  für `NO_REPLY`.
- Vollständige Suite: 3.308 bestanden, 0 fehlgeschlagen, 1 übersprungen.

## [7.1.6] — 2026-07-27

### Behoben

- **`merging` und `schicht15` senden keine `temperature` mehr.** Gleiche Ursache
  wie bei Emotion Tier 3 in 7.1.5: Der Kimi-Coding-Endpunkt erlaubt pro
  Thinking-Modus genau einen Temperaturwert und antwortet auf `temperature: 0`
  mit `HTTP 400`. Betroffen waren `callMergeCheck` (MERGE_DECISION) sowie beide
  KNOWLEDGE_UPDATE-Pfade (Hook und Tool). Verifiziert: Mit
  `thinking: disabled` und `response_format: json_object`, aber ohne
  `temperature`, liefert der Endpunkt sauberes JSON in ~1,1 s.

  **Folge:** Merge- und Knowledge-Entscheidungen sind nicht mehr über
  `temperature: 0` determinismus-gepinnt. Der Result-Cache bleibt agent- und
  purpose-scoped. Capture-Summary und Recall-Query-Summary behalten
  `temperature: 0` — sie laufen über die native Route, die der Host bedient.

## [7.1.5] — 2026-07-27

### Behoben

- **Emotion Tier 3 sendet keine `temperature` mehr.** Der Kimi-Coding-Endpunkt
  akzeptiert pro Thinking-Modus nur genau einen Temperaturwert und beantwortet
  alles andere mit `HTTP 400 invalid temperature: only 0.6 is allowed for this
  model`. Da der T3-Aufruf `temperature: 0` fest gesetzt hat, war ein
  `direct-override` auf diesen Endpunkt grundsätzlich unmöglich. Ohne das Feld
  gilt der Provider-Default (gemessen: HTTP 200 in ~2,6 s mit
  `thinking: disabled`).

  **Folge für den LLM-Result-Cache:** Emotion-Ergebnisse sind nicht mehr über
  `temperature: 0` determinismus-gepinnt. Der Cache bleibt agent- und
  purpose-scoped; identischer Text kann aber theoretisch unterschiedlich
  klassifiziert werden. Alle anderen Features behalten `temperature: 0`.

- **LanceDB-Write-Timeout von 15 s auf 25 s.** Unter LanceDB-Last lief
  `memory_store` regelmäßig in den Timeout und meldete dem Agenten einen
  Fehlschlag, obwohl nur die Schreiblatenz zu hoch war. Betrifft
  `LANCEDB_WRITE_TIMEOUT_MS` und `DEFAULT_WRITE_TIMEOUT_MS` (Read bleibt 10 s).

## [7.1.4] — 2026-07-26

### Behoben

- **Alle Feature-LLM-Calls über die native OpenClaw-Route schlugen fehl.**
  `completeFeatureLlm()` reichte `agentId` an `runtimeLlm.complete()` weiter.
  OpenClaw baut Plugin-LLM-Runtimes aber mit
  `authority.allowAgentIdOverride === false`, und der zur Registrierungszeit
  erzeugte Handle (den die Hooks benutzen) hat gar keinen gebundenen Agenten —
  `resolveAgentId()` warf deshalb bei **jedem** Aufruf
  `Plugin LLM completion cannot override the target agent.`. Betroffen waren
  `emotionT3`, `persona-voice`, `dream-narrative`, `episode-extraction` und
  `conversation-insights`; sie fielen still in ihre Fallbacks zurück. Im Log
  war davon nur `[llm-router] failed: transport-failed` zu sehen, weil der
  Logger die Meldung bewusst redigiert.

  `agentId` wird jetzt auf nativen Routen nicht mehr mitgeschickt; der Host
  löst seinen Agenten selbst auf. Die Trennung pro Agent bleibt über den
  Result-Cache-Scope erhalten, und der tatsächlich verwendete Agent kommt
  weiterhin im Ergebnis zurück. Direct-Override-Routen (`merging`,
  `schicht15`) waren nie betroffen und ändern sich nicht.

## [7.1.3] — 2026-07-26

### Geändert

- **Installer 2026.7.2-ready** (`install-memory-system.sh`): Die OpenClaw-managed
  Cron-Jobs (Schritt 9d Semantic-Discovery, 9e REM-Dream) werden jetzt
  versionsabhängig in die State-DB geschrieben. OpenClaw ≥ 2026.7.2 (auch Betas)
  migriert `state/openclaw.sqlite` auf ein STRICT-Schema mit kanonischem
  `job_json` und `schedule_identity`; der Installer erkennt das tatsächliche
  Schema der Ziel-DB (STRICT-Check auf `cron_jobs`) und wählt den passenden
  INSERT-Pfad — Legacy-Subset für ≤ 2026.7.1, kanonische v2-Rows für ≥ 2026.7.2.
  Trifft eine neue CLI (> 2026.7.1) auf eine noch nicht migrierte DB, wird der
  Job übersprungen mit Hinweis, erst den Gateway zu starten (Auto-Migration)
  und den Installer zu wiederholen. Beide Pfade laufen über eine gemeinsame,
  idempotente Funktion (`ensure_openclaw_cron_job`); SQL wird base64-transportiert
  und übersteht damit auch Remote-Installationen via SSH unverändert.

## [7.1.2] — 2026-07-24 — Re-release

Identical in content to 7.1.1. The 7.1.1 ClawHub registry release got stuck in an
inconsistent server-side state (created but never listed); registry versions are
immutable, so this re-release carries the same fixes under a fresh version.

## [7.1.1] — 2026-07-24 — Hotfix

### Fixed

- **`MemoryDB.refreshSchemaFields` rejected valid ownership columns.** The ownership-schema guard added in 7.1.0 required `agentId`/`workspaceId` to be bit-identical Arrow DataTypes to `text`. LanceDB legitimately promotes `text` to `LargeUtf8` once stored content grows past the 32-bit offset range, while short id columns correctly stay `Utf8` — both are string-family types, but the strict equality check rejected this real, pre-existing table shape and broke `memory_recall`/`memory_store` on upgrade. The check now accepts any Arrow string type (`Utf8`, `LargeUtf8`) for both `text` and the ownership columns.
- **`normalizeRerankerConfig` ignored `apiKeyEnv` when inferring the reranker provider.** A config with `enabled: true` and `apiKeyEnv: "COHERE_API_KEY"` but no explicit `provider` field silently resolved to `provider: "disabled"`, because the inference only checked `raw.apiKey`. `apiKeyEnv` is an equally valid, equally common credential source elsewhere in this codebase (`resolveApiKey`); the inference now treats it the same way, so reranking activates as intended without requiring both `provider` and a credential field to be set redundantly.

## [7.1.0] — 2026-07-24 — Not just an agent. Yours.

### Changed

- **PLUR1BUS feature LLM calls now follow OpenClaw's effective target-agent model.** Named chat-model defaults and cross-feature fallback chains were removed. A feature-local direct provider is used only when its own complete provider/model configuration is present; otherwise OpenClaw remains authoritative for model choice, policy, credentials, and per-agent routing.
- **Node.js 22.5 or newer is now required.** This supports the patched `sharp` runtime and the built-in SQLite path used by persistent embedding caching.
- **Read-only legacy memory namespaces remain available without weakening writable schema requirements.** Legacy rows are authorized only through validated `storedBy`/`workspaceKey` bindings; unbound and conflicting rows remain invisible.
- **Recall is globally bounded across namespaces and access pools.** B12 Core/B12-P apply one ownership gate, dedupe, adaptive budget, compression pass, decision trace, and result cap across private and explicitly authorized shared sources.

### Added

- **Canonical memory request context and explicit sharing.** Host routing is resolved through OpenClaw's public routing surface and bound to immutable agent, workspace, channel/account, conversation, and user proofs. Confirmed workspace/user shares are idempotent, owner-bound copies stored in isolated pools.
- **Bounded legacy `workspace_shared` migration.** Dry-run and apply modes use pinned source versions, checksummed continuation tokens, bounded database/provider work, private repair reports, and copy-verify-marker ordering.
- **Exact LLM result cache.** Deterministic PLUR1BUS transforms can reuse validated, bounded, agent-scoped results with lifecycle cleanup, persistence controls, and payload-safe diagnostics.
- **Recall decision and ownership evidence.** Authorized graph traversal, shared recall composition, namespace-aware trace caps, and `/memory` access-pool parity are covered by runtime regressions.

### Fixed

- **Feature-Cron-Setup: Jobs ohne Delivery-Bedarf werden jetzt mit `--no-deliver` angelegt.** Ohne explizites Delivery-Flag defaultet `openclaw cron add` auf `announce -> channel "last"` — isolierte Cron-Sessions haben aber keinen "last active chat", die Zustellung schlägt zur Laufzeit fail-closed fehl. Betroffen waren die drei `persona-evolve`-Crons (und disabled Afterthoughts ohne ableitbares Ziel). Updates/Neuinstallationen legen die Jobs jetzt automatisch korrekt an; bestehende fehlerhafte Jobs per `openclaw cron edit --name "plur1bus persona-evolve <agent>" --no-deliver` korrigieren.
- **B1–B7 storage/runtime closure.** Memory replacement is store/readback-before-delete, timed-out mutations retain their leases until settlement, abort barriers prevent late writes, auto-capture checkpoints acknowledge only durable rows, embedding-cache persistence is bounded, and `/forget`/`/correct` initiation remains archive-first and authorized.
- **B8–B11 migration, operations, wizard, and manifest closure.** Migration writers serialize safely, maintenance scripts validate every path/argument and re-diagnose outcomes, provider choices fail closed, and manifest values remain authoritative.
- **B12 Core and B12-P recall closure.** Namespace paths are capability-pinned and revalidated, timeouts cannot leak partial reads, recall compression preserves metadata alignment, and advertised recall switches now reach the production path.
- **B13 ownership and ACL closure.** Sensitive reads authorize before I/O, host route tickets are bounded and replay-safe, wiki/review targets cannot escape their roots, confirmation state is bounded, and graph/provider work never sees unauthorized rows.
- **B14 Obsidian mutation closure.** Commands use one immutable parsed plan and bound mutation policy; foreign review IDs and unsafe/symlinked targets fail closed before reads or writes.
- **B15 background-memory closure.** REM runs, patterns, graph candidates, echoes, vault output, and persisted dream memories retain one validated ACL partition and ownership binding.
- **Parallel CI compatibility.** Emotion Tier-3 timeout promises stay alive until the awaited fallback resolves; ESM fixtures work on the supported Node floor; archived advisory manifests no longer confuse GitHub dependency review.

### Security

- Completed the repository-wide high/medium remediation program across B1–B15. Ownership, path containment, authorization-before-read/write, timeout settlement, cancellation, error redaction, bounded queues/caches, destructive-operation auditing, and immutable request contexts have dedicated regression coverage.
- Archived audit evidence is excluded from GitHub dependency review without rewriting the historical evidence itself.

### Dependencies

- Updated patched transitive releases for `brace-expansion` and `protobufjs`.
- Upgraded the Transformers image dependency override to `sharp@0.35.3`.
- `npm audit` reports 0 vulnerabilities on the release baseline.

### Compatibility

- No manual LanceDB data migration is required for ordinary upgrades.
- Installations on Node.js 20 or Node.js 22.0–22.4 must upgrade Node.js before installing 7.1.0.
- The OpenClaw plugin ID, display name, package name, and the nested emotional-state-injector version remain unchanged.

### Verification

- `npm ci --ignore-scripts`: passed.
- `npm audit`: 0 vulnerabilities.
- Full serial suite: 3,260 tests, 3,259 passed, 0 failed, 1 skipped across 561 suites.

### Known Issues

- A pre-existing reranker scoring-quality bug is tracked separately. It is not introduced by 7.1.0 and does not change the zero-failure test or dependency-audit result.

## [7.0.0] — 2026-07-16 — Humanization: Persona, Afterthoughts, Dream Echoes

### Breaking / Changed

- **Persona-Evolution wendet Vorschläge jetzt automatisch an** statt des bisherigen Propose/Accept-Flows. Sicherheit über Bounds statt Gates: 12-Bullet-Cap im Managed Block, struktursichere Seed-End-Boundary, Append-Dedup. Wer den alten Accept-Flow erwartet, muss nichts migrieren — der wöchentliche `persona-evolve`-Cron schreibt Änderungen direkt.
- **Afterthought-Skip-Contract nutzt `NO_REPLY`** (OpenClaws Silent-Reply-Token) statt "antworte mit nichts". Bestehende Afterthought-Crons werden beim Setup-Lauf automatisch auf den neuen Contract migriert.

### Added

- **Persona Voice** — pro Agent geseedeter Idiolekt als Managed Block im Workspace, initial aus dem Prompt-Kontext abgeleitet; `/plur1bus persona` zur Inspektion. Emoji-Palette ZWJ-sicher geparst, Seed-Läufe vom Recall-Hot-Path entkoppelt.
- **Afterthoughts** — verzögerter Follow-up-Job (30–120 min nach offenem Gesprächsende) mit gemeinsamem Proactive-Governor-Budget und Tageskappe; Topic-Dedup gegen Open Threads.
- **Dream Echoes** — nächtliches Dreaming taucht beim ersten Tageskontakt als beiläufige Erinnerung auf (Daily-Stamp erst nach tatsächlicher Injection, dryRun-sicher).
- **Adaptive Proactive Governor** — gemeinsames Budget für alle Life-Sign-Features (Nudges, Afterthoughts, Echoes) mit Advisory-Lock, Ownership-Token und geschlossenem Cross-Process-Lost-Update-Fenster.
- **Recall Confidence Hedging** — unsicherer Recall wird als unsicher formuliert (Mindest-Score-Spread + absoluter Floor gegen eng gebänderte schwache Scores).
- **Style-Direktiven erweitert** — Meinung, Rückfragen, Tageszeit (timezone-bewusst via `lib/time-window.js`), Mood-Stil-Direktive statt sichtbarem Stimmungs-Label; Mood fließt in Evening Deep Review und Morning Review Bundle.
- **Open Threads & Contradiction Disclosure** — offene Gesprächsfäden werden in den Memory-Prompt injiziert; erkannte Widersprüche werden offengelegt.
- **Reaction Nudge** — Gateway-React-Capability wird automatisch erkannt (echtes Schema `tools.message.actions.allow`, Default-on-Verhalten berücksichtigt) und als Direktive angeboten.
- **Multi-Agent Feature-Cron-Automation** — `scripts/setup-feature-crons.mjs` entdeckt alle gebundenen Agents und legt idempotent `persona-evolve`/`afterthought`-Cron-Paare an; Kanäle: npm postinstall, `/plur1bus setup crons`, Doctor-Hinweis und deferred `gateway_start`-Bootstrap (installationsmethoden-agnostisch, ~20h-Throttle). Delivery wird aus bestehenden Crons abgeleitet — nie geraten, bei Konflikt disabled mit Hinweis.
- **Telegram-Reaction-Regeln im agents-patcher** — Installationen mit Reaction-Guidance in AGENTS.md erhalten einen managed Block (`<!-- plur1bus:telegram-reaction-rules -->`): fixes Telegram-Reaction-Set (73 Emojis, 😂→REACTION_INVALID, 🤣 erlaubt), Ziel immer die aktuelle `message_id` aus dem "Conversation info"-Block, IDs nie raten/hochzählen.

### Fixed

- **Emotion-Tier-3 folgt dem Default-LLM der Installation** statt hartkodiertem `gpt-4o-mini`.
- **Daily-Decay-Cap wählt bounded statt vollsortiert** — Cursor-Reihenfolge bleibt auch bei unsortiert gescannten Rows erhalten, ohne alle eligible Rows im Speicher zu sortieren.
- **`dream-narrative.js` fehlte in `DEPLOY_FILES`** und brach den Plugin-Load nach Deploy.
- **First-Nudge-Quiet-Hours-Bypass-Reihenfolge** wiederhergestellt; Entity-sichere Truncation.
- **Oversized `reply-outcomes.jsonl`** wird tail-gelesen statt komplett übersprungen.
- **Feature-Cron-Härtung** — Delivery-Derivation ignoriert disabled Jobs, `--json` liefert genau ein JSON-Objekt, Spawn-Timeout deckt Worst-Case ab, Deploy-Dir-Autodetection ohne `/root`-Defaults, Bootstrap drained Child-stderr.
- **Sicherheit** — `workspaceDir`-Pfadvalidierung, Newline-Stripping im Afterthought-Topic, Afterthought-History raus aus der User-Rolle.

### Verification

- `npm test`: 2466 passing, 0 failing (1 skipped), 492 Suites.

## [6.9.10] — 2026-07-04 — Maintenance-Progress und Content-Dedupe-Härtung

### Fixed

- **Neo-Candidate-Statusänderungen gehen nicht mehr durch Content-Dedupe verloren.** `appendCandidates()` nutzt für Status-Transitions einen separaten Key aus `id/status/updatedAt`; normale Capture-Duplikate bleiben weiter statement-basiert dedupliziert. `pruneAll()` respektiert diese Status-Transition-Records ebenfalls.
- **Retrieval-Ledger-Caps verlieren keine Selected-IDs mehr.** Wenn `maxUpdates` mitten in einem Ledger-Eintrag greift, wird der Watermark nicht vorgezogen; stattdessen wird `pendingRetrievalLedgerEntry` im Run-State gespeichert und beim nächsten Lauf fortgesetzt.
- **Daily-Decay-Caps haben jetzt Fortschritt über alle aktiven UUID-Memories.** Der Default-Cap rotiert über einen persistierten UUID-Cursor, statt bei jedem Lauf wieder bei Offset 0 zu starten.
- **LanceDB/Arrow-Vektorwrapper werden vor Update-Writes normalisiert.** Das verhindert Schemafehler wie `vector.isValid` während Feedback-/Dynamics-/Consolidation-Writes.

### Verification

- `node --test tests/smoke-neo.test.js tests/memory-dynamics-maintenance.test.js`: passing.
- `node --test tests/smoke-neo.test.js tests/memory-dynamics-maintenance.test.js tests/daily-consolidation-statepath.test.js tests/feedback-dynamics-vector-normalization.test.js`: passing.
- `node --test tests/*.test.js`: 221 passing, 0 failing.

## [6.9.9] — 2026-07-03 — Neo-Recall-Formatter-Dedupe

### Fixed

- **Neo-Recall dedupliziert Record-IDs jetzt auch direkt im Formatter.** `v6.9.8` deduplizierte bereits im Router, aber bereits vorgeroutete oder anders zusammengesetzte Lane-Daten konnten dieselbe `mem_*`-ID weiterhin mehrfach rendern. `formatNeoRecallContext()` überspringt jetzt global bereits gerenderte Record-IDs. Der Regressionstest reproduziert den gemeldeten Fall `mem_2060048051c578719304` mit 7 Vorkommen über 4 Lanes und erwartet genau 1 gerenderten Eintrag.

### Verification

- RED vor Fix: `node tests/smoke-neo.test.js` schlug mit `7 !== 1` fehl.
- GREEN nach Fix: `node tests/smoke-neo.test.js`: 15 passing, 0 failing.
- `node --test tests/smoke-neo.test.js tests/relevant-memory-context-trace.test.js tests/recall-e2e.test.js`: 3 passing, 0 failing.
- `npm run lint`: passing.
- `npm test`: 234 passing, 0 failing.

## [6.9.8] — 2026-07-03 — Neo-Recall-Dedupe-Fix

### Fixed

- **Neo-Recall rendert dieselbe Record-ID nur noch einmal pro Recall-Block.** `routeNeoRecall()` dedupliziert identische Input-IDs und weist jede Record-ID global der bestbewerteten Lane zu, statt denselben Memory-Eintrag in mehreren Lanes erneut auszugeben. Das behebt Live-Recall-Blöcke, in denen dieselbe `mem_*`-ID bei doppeltem Input z.B. `8x` erschien.

### Verification

- `node tests/smoke-neo.test.js`: 14 passing, 0 failing.
- `node --test tests/smoke-neo.test.js tests/relevant-memory-context-trace.test.js tests/recall-e2e.test.js`: 3 passing, 0 failing.
- `node --test tests/*.test.js`: 221 passing, 0 failing.
- Live-Extension-Repro: `mem_c1831bfc268bcb3ae451` wird `1x` statt `8x` gerendert.

## [6.9.7] — 2026-07-03 — Interne Dev-Docs nicht mehr im Paket

### Changed

- **`docs/superpowers/` (Brainstorming/Pläne/Specs) wird nicht mehr ins npm-/ClawHub-Paket gepackt.** Das `files`-Feld listet jetzt nur die user-/ops-relevanten Docs (configuration, recall-architecture, migration-v6, release-checklist, known-issues, runbooks, audits). Interne Dev-Artefakte gehören nicht in die Installation — kleineres Paket, und die ClawScan-`exposed_secret_literal`-Treffer (Beispiel-Keys in Plan-Snippets) entfallen an der Wurzel. Die Pläne bleiben auf GitHub.

## [6.9.6] — 2026-07-02 — Doc-Platzhalter für Beispiel-Keys

### Changed

- **Beispiel-API-Keys in `docs/superpowers/`-Snippets** (`sk-…`) durch Platzhalter (`<YOUR_KEY>` / `<IGNORED_KEY>`) ersetzt, damit ClawScan sie nicht mehr als `exposed_secret_literal` markiert. Rein kosmetisch — es waren nie echte Secrets (Test-Dummies bzw. Config-Referenzen); der Scanner mustert nur das `sk-`-Muster.

## [6.9.5] — 2026-07-02 — REM-Dream Cron-Provisionierung

### Fixed

- **`rem-dream` (`/plur1bus internal rem-dream`) hatte seit Einführung nie einen Cron-Job:** Der Handler existierte, aber ohne Scheduler-Bindung wurde er nie aufgerufen — `memory/dream-diary/rem/` blieb dauerhaft leer. `scripts/install-memory-system.sh` provisioniert jetzt bei jeder Installation (Schritt 9e) einen täglichen Cron-Job (01:15 CET), analog zum bestehenden Semantic-Discovery-Job.

### Verification

- `npm test`: 2143 Tests, 2142 passing, 0 failing, 1 skipped.
- Live verifiziert: rem-dream Cron-Jobs für main/bernhardine/heisenberg direkt in ein laufendes System eingetragen, per `openclaw cron list` als aktiv erkannt (kein Neustart nötig, liest direkt aus der Cron-SQLite).

## [6.9.4] — 2026-07-02 — job-lock fd-Härtung

### Fixed

- **`acquireJobLock` konnte den Lock-File-Descriptor lecken:** fd geöffnet, geschrieben, `closeSync` — wenn `writeFileSync` warf (z.B. Disk voll), leakte der Descriptor für die Prozesslaufzeit. Write jetzt in `try/finally`, `closeSync` läuft immer.

(Begleitend, aber außerhalb des Plugin-Pakets: `emotional-state-injector` auf Ambient-Framing umgestellt — behebt den NO_REPLY-Fehldeutungs-Incident 2026-07-02 — und nutzt das neue v6.9-`trend`-Feld. Siehe Repo-Commit `bdc1d31a2`.)

## [6.9.3] — 2026-07-02 — /state-Command-Fix

### Fixed

- **`/state` (Top-Level-Statuscommand) scheiterte immer mit „ctx is not defined":** Der Handler griff auf ein Hook-`ctx` zu, das im Command-Scope nicht existiert — jetzt `commandCtx.workspaceDir`. Regressionstest registriert das Plugin über die Mock-API und ruft den echten Handler auf.

### Verification

- `npm test`: 2143 Tests passing, 0 failing, 1 skipped.

## [6.9.2] — 2026-07-02 — Config-Schema für Emotionale-Dynamik-Keys

### Fixed

- **Gateway-Start brach mit den neuen Emotion-Keys ab:** Das strikte Config-Schema (`additionalProperties: false`) kannte `emotion.t3.escalationConfidence`, `emotion.t3.timeoutMs`, `emotion.moodInfluence`, `emotion.intensityHalfLifeFactor` und `emotion.temperaments` nicht — jede Config mit diesen (in 6.9.0 dokumentierten) Keys wurde mit „must not have additional properties" abgelehnt. Schema um alle fünf Keys inkl. Temperament-Profil-Struktur erweitert; Config-Audit-Tests decken sie jetzt ab.

### Verification

- `npm test`: 2142 Tests passing, 0 failing, 1 skipped.

## [6.9.1] — 2026-07-01 — Generische Temperament-Defaults

### Changed

- `DEFAULT_TEMPERAMENTS` enthält keine agentenspezifischen Personalisierungen mehr (`bernhardine`/`heisenberg` entfernt) — ausgeliefert werden nur noch `main` (OpenClaw-Standard-Agent, sensitivity 1.2) und `default` (ausgewogen). Individuelle Temperamente gehören in die Nutzer-Config: `/plur1bus temperament <preset>` oder `emotion.temperaments.<agentId>`.

### Verification

- `npm test`: 2137 Tests, 2136 passing, 0 failing, 1 skipped.

## [6.9.0] — 2026-07-01 — Emotionale Dynamik & Temperamente

### Added

- **Engine-getriebene Stimmung:** Der Auto-Recall-Pfad leitet die Agenten-Stimmung jetzt über die 3-Tier-EmotionEngine (T1 Lexikon → T2 Keywords → T3 LLM) aus dem aktuellen Gesprächsturn ab, statt über die alte Regex-Heuristik. Neue `EmotionalState.applyEmotionScore()`-Methode.
- **Per-Agent-Temperamente:** `emotion.temperaments.<agentId>` mit `baseline`, `sensitivity` und `decayMultiplier`; ausgelieferte Defaults für `main` (ausgewogen-direkt), `bernhardine` (warm/expressiv) und `heisenberg` (kühl/analytisch). Presets: `ausgewogen`, `warm`, `kühl`, `feurig`, `stoisch`.
- **`/plur1bus temperament [<preset>]`:** zeigt bzw. setzt das Temperament des aufrufenden Agenten (config-mutierend, mit Auth-Gate und `withConfigLock`); `/plur1bus start` zeigt das aktive Temperament an.
- **Restart-Persistenz:** `.emotional-state.json` enthält jetzt den vollständigen Zustand und wird beim ersten Zugriff nach einem Gateway-Restart rehydriert — der Decay rechnet ab dem persistierten Zeitpunkt weiter.
- **`.current-mood.txt`:** menschenlesbare Stimmungsdatei im Agent-Workspace (schließt die Lücke zur AGENTS.md-Referenz), plus Stimmungszeile im injizierten Recall-Kontext.
- **Emotion ↔ Vergessen:** `halfLifeDays = Basis × (1 + emotionalIntensity × emotion.intensityHalfLifeFactor)` — emotional intensive Memories vergessen langsamer.
- Neue Config-Keys: `emotion.t3.escalationConfidence` (0.85), `emotion.t3.timeoutMs` (4000), `emotion.moodInfluence` (0.3), `emotion.intensityHalfLifeFactor` (1.0), `emotion.temperaments.<agentId>`.

### Changed

- **T3-Eskalation „beim kleinsten Zweifel":** Lokale Ergebnisse unterhalb von `escalationConfidence` und jeder T1/T2-Widerspruch eskalieren zu Tier 3 (mit Timeout-Guard und lokalem Fallback — die Analyse blockiert den Recall nie).
- **Diff-Dominanz:** `describeMood()` bestimmt die dominante Emotion nach Abweichung von der Baseline statt nach Absolutwert; „ausgeglichen"-Schwelle von 0.1 auf 0.05 gesenkt, neues `trend`-Feld (steigend/fallend/stabil).
- Stimmungskongruenter Recall-Boost von ±0.15 auf ±0.30 verdoppelt (`emotion.moodInfluence`).

### Fixed

- **Flashbulb-Encoding verkürzt keine Halbwertszeiten mehr:** bisher wurden z.B. Projekt-Memories (600d) auf fixe 90d gestutzt; jetzt gilt `max(modulierte Basis, 90)`.

### Verification

- `npm test`: 2137 Tests, 2136 passing, 0 failing, 1 skipped.

## [6.8.13] — 2026-06-30 — Defaults, Runtime-Fixes & Release-Hardening

### Fixed

- `purgeExpired` filtert `neverForget` nicht mehr mit einem LanceDB-inkompatiblen `= false`-Vergleich, der GC-Läufe abbrechen konnte.
- Feedback-/Dynamics-Tabellen normalisieren Vektoren jetzt robust aus LanceDB-Wrappern und TypedArrays, statt an `vector.isValid`-Schemafehlern zu scheitern.
- Das installierte Workspace-`AGENTS.md` wird bei Setup/Update auf reale Tool-Aufrufe gepatcht, damit keine pseudo-formatierten `memory_store:0{...}`-Beispiele mehr in Agent-Instruktionen landen.
- Die Config-Schema-Defaults decken jetzt den vollständigen `enable-all`/Full-Experience-Pfad ab; fehlende Keys wie `temporalContext`, `metaCognition` und mehrere Nested Defaults blockieren den Gateway-Start nicht mehr.
- `security.allowModelDestructiveMemoryOps` ist standardmäßig aktiv und wird nur noch durch ein explizites `false` deaktiviert.

### Changed

- Installer-Updatefluss verwendet für Feature-Updates jetzt standardmäßig `enable-all` statt `keep`, damit die empfohlenen PLUR1BUS-Defaults ohne manuelle Nachpflege aktiviert werden.
- README, Release-Dokumentation und Install-/Update-Hinweise wurden auf das tatsächliche Default-Verhalten und den aktuellen Sicherheitsstand synchronisiert.

### Verification

- `npm test`: 227 Tests, 227 passing, 0 failing.

## [6.8.11] — 2026-06-28 — Cohere-Reranker-Timeout konfigurierbar

### Fixed

- **Cohere-Reranker ignorierte `timeoutMs`** (`reranker-cohere.js`): Der Abort-Timeout
  war auf 30s hartkodiert; der konfigurierte `timeoutMs` (default 5000 aus
  `normalizeRerankerConfig`, frei überschreibbar) wurde nie gelesen. Ein
  hängender Rerank-Call konnte so bis zu 30s blockieren — kritisch für die
  Timeout-/Cooldown-Empfindlichkeit des Stacks. Der Provider honoriert jetzt
  `cfg.timeoutMs` (Default 5s).

## [6.8.10] — 2026-06-28 — Datenverlust-, Korruptions- & Integritäts-Fixes (Review-Audit)

Ergebnis eines vollständigen Bug-/Security-Reviews (Semgrep + manuelle Layer +
parallele Modul-Reviews). Findings dokumentiert in
`docs/audits/2026-06-28-review-findings.md`.

### Fixed

- **Datenverlust-Klasse „destruktiv vor durabel" (3 Stellen)**: `db-adapter.updateCard`,
  `safe-update.safeUpdate` und `light-dream.strengthenMemory` markierten/löschten
  die alte Memory, BEVOR die neue Version durabel geschrieben war. Crash/Timeout
  dazwischen = stiller, unwiederbringlicher Verlust. Jetzt: erst neu schreiben,
  dann alt superseden (bzw. Rollback bei delete+add). Failure wird zur
  wiederherstellbaren Fork statt zum Verlust.
- **GC archivierte neverForget/core-Memories**: Die Active-Scan-Projektion
  (`buildActiveScanQuery.select` + `normalizeActiveScanRow`) strippte
  `neverForget`/`memoryClass`, und `selectCandidatesForGc` hatte keinen Guard.
  Geschützte (auch kritische) Memories konnten unter Größendruck archiviert
  werden. Flags werden jetzt durchgereicht und geschützte Memories vorab
  ausgeschlossen.
- **UTF-8-Korruption beim JSONL-Cap** (`neo-arch.readJsonlTailLines`): Backward-
  64KB-Chunks wurden einzeln dekodiert → Multibyte-Zeichen (ä/ö/ü/ß/Emoji) an
  Chunk-Grenzen wurden zu U+FFFD und von `capJsonl` zurückgeschrieben. Jetzt
  werden rohe Bytes gesammelt und einmal dekodiert.
- **Emotion-Intensität NaN→0 bei Alltagswörtern** (`tier1-lexicon`): Nuance-Labels
  (love/grateful/proud/relieved/…) ohne EMOTION_VAD-Eintrag erzeugten NaN, das
  still zu 0 geklemmt wurde (Signalverlust). Fallback EMOTION_VAD → NUANCE_VAD →
  neutral; `EmotionScore._validate` weist nicht-finite Werte ab.
- **False Tombstones im Obsidian Apply-Modus**: `scanWorkspace`-Fastpath ließ
  unveränderte Dateien aus `scan.files`, wodurch der Tombstone-Loop sie als
  gelöscht behandelte. `scanWorkspace` liefert jetzt die übersprungenen Pfade,
  `syncWorkspace` nimmt sie in `seen` auf.
- **Conversation-Reactivation-Recall ohne Status-Filter**: superseded/getombstonte
  Memories konnten via Semantic-Lens-Index reaktiviert werden. `normalizeMemoryEntry`
  filtert jetzt explizit-inaktive Status. (Die ursprünglich vermutete Cross-Agent-
  ACL-Lücke wurde herabgestuft: per-Agent-Namespacing + eigene Workspaces
  isolieren die CRR-Datenquellen bereits.)

## [6.8.9] — 2026-06-28 — Feature-Opt-out-Fix (Reranker-Invarianten)

### Fixed

- **Off-Switch für Emotion-Tier-2/-3 und Meta-Cognition wurde ignoriert** (`lib/setup/feature-profiles.js`): `enforceRerankerInvariants()` setzte `emotion.t2.enabled`, `emotion.t3.enabled` und `metaCognition.enabled` mit `overwrite: true` (Default), sobald der Reranker aktiv war (Recommended-Default). Dadurch wurde ein explizites `enabled: false` des Nutzers still überschrieben — diese LLM-treibenden Features ließen sich bei aktivem Reranker nicht abschalten. Inkonsistent zu den unmittelbar benachbarten Zeilen (`fallbackOnError`, `onlyWhenProviderAvailable`, `llmReport`, `llmReportMode`), die bereits `overwrite: false` nutzten. Fix: Die drei `enabled`-Zeilen verwenden jetzt ebenfalls `overwrite: false`. Default-on-Verhalten bleibt unverändert (greift über den `mergeMissing`-Pfad, wenn der Nutzer nichts angibt); ein expliziter Opt-out wird jetzt respektiert.

- **Kryptische Fehlermeldung bei kaputter OpenClaw-Config** (`lib/obsidian-bridge.js`): `writeDiscoveredObsidianWorkspaces()` warf bei ungültigem JSON einen rohen `SyntaxError` („Unexpected token …"), der dem Operator keinen Hinweis auf die betroffene Datei gab. Der `JSON.parse` ist jetzt gekapselt und wirft eine klare Meldung inklusive Config-Pfad.

### Tests

- Stabilisierung von `memory-store-merge-safety` und `memory-store-decision-trace`: Beide zählten globale LLM-Calls und schlugen seit v6.8.8 fehl, weil Emotion-Tier-3 (jetzt Default-an) pro `memory_store` einen zusätzlichen Klassifizierungs-Call auslöst. Tests isolieren das Verhalten jetzt explizit gegen das Emotion-Feature. Neue Regressionstests für die Reranker-Invarianten-Opt-outs und den Config-Parse-Fehlerpfad.

## [6.8.8] — 2026-06-28 — Emotion Tier 3 vollständig aktiviert

### Fixed

- **EmotionEngine._t3Enabled ignorierte callLlm** (`lib/emotion-engine.js`): Die Budget-Gate-Prüfung berücksichtigte nur `apiKey` und `openaiClient`, nicht aber `callLlm`. Dadurch lief Tier-3-Routing in der Engine nie tatsächlich ab — sie fiel still auf T1/T2 zurück, obwohl das Gateway-Log „tier-3 enabled via callLlm" anzeigte. Einzeiler-Fix: `callLlm` ist jetzt Kriterium für `_t3Enabled`.

- **Tier-3 fälschlicherweise an Cohere gekoppelt** (`index.js`): `emotionT3Enabled` prüfte, ob der Cohere-Reranker konfiguriert ist — kein Cohere → kein Tier 3, auch bei aktivem `merging`-LLM. Da `feature-profiles.js` `emotion.t3.enabled: true` im Recommended-Profil setzt, wäre Tier 3 bei allen Neuinstallationen ohne Cohere still deaktiviert geblieben. Neues Gate: Tier 3 aktiviert sich, wenn `mergingLlmCfg` **oder** `emotion.t3.apiKey` vorhanden ist. `onlyWhenProviderAvailable: true` (Default) sorgt für sauberes Soft-Skip ohne Fehler, wenn kein Provider konfiguriert ist.

- **`apply-media-patch.sh` aktualisiert `installs.json` manifestHash**: Nach dem Sync von `openclaw.plugin.json` wird der SHA-256-Hash in `installs.json` atomar nachgezogen, damit Gateway-Konfigurationsvalidierung stets gegen das aktuelle Schema prüft — verhindert `Unrecognized key`-Fehler bei Schema-Erweiterungen nach Patch-Deployments.

### Added

- **`emotion-engine-engine.js` erkennt `callLlm` als Provider**: Tier-3-Klassifizierung läuft jetzt vollständig über den plugin-internen `callLlm`-Pfad (konfigurierter Merging-LLM-Provider), ohne hardcodierten OpenAI-Client. Funktioniert mit jedem kompatiblen Endpunkt.

## [6.8.7] — 2026-06-27 — Cron Plugin Command Dispatch Fix

### Fixed
- **Gateway patch #16** (`apply-media-patch.sh`): OpenClaw 2026.6.11 (PR #85341 "internalize agent runtime") broke all `/plur1bus ...` cron `agentTurn` jobs — commands bypassed `handlePluginCommand` and went directly to the LLM, which hallucinated responses. Patch intercepts slash-commands in `runCronIsolatedAgentTurn` (before `executeCronRun`), calls the matching plugin command handler with correct `agentId` + `workspaceDir` from the cron context, then either returns early for silent jobs (e.g. `discover-semantic-links`, `consolidate-daily`) or injects the plugin result into `commandBody` for delivery jobs (e.g. `morning-review`/`evening-review`) so the LLM formats and sends correctly.

### Notes
- No code changes in plugin JS itself — only `apply-media-patch.sh` updated.
- No DB schema changes. No breaking changes.

## [6.8.6] — 2026-06-27 — Manifest Version Sync

### Fixed
- `openclaw.plugin.json`: version was stuck at `6.8.0` — now aligned with `package.json` (`6.8.6`). Fixes ClawHub package-manifest-version-drift warning.

### Notes
- No code changes. No DB schema changes.

## [6.8.5] — 2026-06-27 — Neo Worker Drain Await Fix

### Fixed
- `lib/neo-worker-runner.js`: `drainEmbeddingQueue()` call was missing `await` — the unresolved Promise was passed to `postMessage` and serialised as `{}`, so callers never received drain results. Now correctly awaited before posting back to the main thread.

### Notes
- No DB schema changes. No breaking changes.

## [6.8.4] — 2026-06-27 — Code-Review Micro-Fixes

### Fixed
- `lib/code-index/ts-source-indexer.js`: Replace O(n) `symbols.find(symbol => symbol.node === node)` in AST visitor with a `Map` lookup — O(1) per node, avoids repeated linear scan across the symbol array for every visited AST node.
- `scripts/auto-capture-lancedb.mjs`: Remove dead `const items = allItems` alias; use `allItems` directly in the subsequent filter and slice expressions.

### Notes
- No DB schema changes. No breaking changes.

## [6.8.3] — 2026-06-27 — Installer Performance + Robustness

### Fixed
- `install-memory-system.sh`: 7 sequential `jq` subprocess calls on `$FEATURE_UPDATE_PLAN` consolidated into one batch `eval`+`@sh` extract (5 scalar fields, 1 subprocess instead of 5).
- `install-memory-system.sh`: 2 sequential `jq` calls on `$PLUGIN_CONFIG` consolidated into one batch `eval`+`@sh` extract.
- `install-memory-system.sh`: `FINAL_PLUGIN_CONFIG_JSON` and `DETECTED_BY_JSON` intermediate variables eliminated — fields now inlined directly into the `INSTALL_EVENT_INPUT` jq-n call.
- `install-memory-system.sh`: Redundant `| jq -c .` pipe on `EXISTING_PLUGIN_CONFIG_JSON` removed (first `jq -cn` already produces compact JSON).
- `installer-config.mjs`: `readJsonEnv` now wraps `JSON.parse` in try/catch — invalid env JSON produces a clear error instead of an unhandled exception crash.

### Notes
- No DB schema changes. No breaking changes.

## [6.8.2] — 2026-06-27 — Installer Fixes + Code-Review Cleanup

### Fixed
- `installer-config.mjs`: `buildInstallLogEvent` now passes `input.featureMode` to the internal `createFeatureUpdatePlan` call instead of hardcoding `"preserve"` — audit ledger now correctly reflects `fresh` / `enable-all` installs.
- `installer-config.mjs`: Removed dead `afterDisabled` Set (built but never read in `createFeatureUpdatePlan`).
- `installer-config.mjs`: Simplified `newlyDisabled` filter — vacuous guard `!afterActive.has(feature.key)` removed (items in `after.disabled` are mutually exclusive with `after.active` by construction).
- `install-memory-system.sh`: LanceDB dimension-check summary warning now correctly distinguishes dry-run (`"Dry-run: …"`) from remote-live installs (`"Remote-Ziel: …"`) — live remote installs no longer emit a misleading `"Dry-run:"` prefix.

### Notes
- No DB schema changes.
- No breaking changes.
- Includes all installer improvements from v6.8.1 (i18n sync, typescript dep) and the PR #75 installer rewrite.

## [6.8.1] — 2026-06-27 — i18n Sync + TypeScript Dep Fix

### Fixed
- i18n dictionary synced with OpenClaw 2026.6.11: 752 missing keys added for IRC, Feishu, NextcloudTalk, Google Chat, new plugin-wizard and gateway-config screens (`wizard.irc.*`, `wizard.feishu.*`, `wizard.nextcloudTalk.*`, `wizard.googlechat.*`, `wizard.plugins.*`, `wizard.channels.*`, `wizard.remote.*`, `wizard.gateway.*`, `common.*`).
- `typescript` added as optional dependency (`^5.9.3`) — required by the new code-index feature; was installed in the environment but not declared, causing `ERR_MODULE_NOT_FOUND` in test environments without a pre-existing install.

### Notes
- No DB schema changes.
- No breaking changes.
- Backward-compatible with all v6.8.0 installations.

## [6.8.0] — 2026-06-26 — Performance, Code Context, Media, and Runtime Packaging

### Added
- Async media diarization merge pipeline with speaker naming, manual mapping, and contextual speaker-name proposals.
- Emotional-state injector plugin and shared mood-carrier library for cron-based state injection.
- Optional local JS/TS code index generation with bounded `<code-context>` query output.

### Changed
- Legacy auto-capture duplicate handling now batches inserts and can use ANN multi-query duplicate lookup when LanceDB exposes the needed API.
- Hot-path JSON writes are queued asynchronously and remaining high-cost prompt work was narrowed after the main-branch performance audit.
- Package metadata, README, release notes, and OpenClaw manifest now target `6.8.0`.

### Fixed
- Emotional-state injector files are included in the npm package via the tracked `.openclaw/extensions/emotional-state-injector/` package path.
- Error handling now preserves cause chains in DB/embedding paths and logs failures instead of silently swallowing them in touched hot paths.


## [6.8.7] — 2026-06-27 — Obsidian Bridge Installer Fix

### Fixed

- **Installer (`install-memory-system.sh`)**: `obsidianBridge` was never configured by the installer, leaving the Obsidian bridge permanently disabled after fresh installs. The bridge service requires `enabled: true` to activate; without it, `link-index.json` and `semantic-lens-index.json` silently stagnated.
- Added full `obsidianBridge` block to `PLUGIN_CONFIG`:
  - `enabled: true`, `watch: false`, `dryRun: false`, `autoApplyLowRisk: true`
  - `workspaces` array auto-built from detected agent/workspace pairs (`WORKSPACE_MAP`)
  - `graphLinks.semanticDiscovery` enabled (`maxPerRun: 500`, `threshold: 0.78`)
- **New Schritt 9d**: Installer now registers a daily OpenClaw-managed cron job (`plur1bus-semantic-discover-daily`, `0 2 * * * Europe/Berlin`) for `/plur1bus internal discover-semantic-links` — no hardcoded LLM model, no hardcoded thinking level (both `NULL`, gateway defaults apply).

### Notes

- No DB schema changes. No breaking changes.
- Existing installs: re-run installer or manually add `obsidianBridge` config + cron job.
- `link-index.json` / `semantic-lens-index.json` will update nightly from 02:00 CET onward.

## [6.7.8] — 2026-06-20 — Privacy Hardening

### Security
- Removed `.openclaw/scripts/` from repository tracking and added `.openclaw/` to `.gitignore`.
- Removed real names and hardcoded agent IDs/paths from operational scripts:
  - `scripts/cleanup-vault-missing-tasks.mjs`
  - `scripts/auto-capture-lancedb.mjs`
  - `scripts/run-semantic-link-index-phase43c.mjs`
  - `scripts/run-semantic-discover-once.mjs`
  - `scripts/run-graph-links-once.mjs`
- Operator-local agent/workspace data now supplied via environment variables:
  - `PLUR1BUS_VAULTS`
  - `PLUR1BUS_AGENTS`
  - `PLUR1BUS_WORKSPACES`
  - `PLUR1BUS_VAULT_PATH`

### Notes
- No real API keys were found in the public repository or release history.
- Remaining references to agent IDs in docs/tests/core constants are non-operational examples or product defaults.

## [6.7.4] — 2026-06-20 — Reply Outcome Tracking

### Added
- Reply-based Outcome Tracking: automatische Auswertung der nächsten User-Antwort auf injizierte Memories.
- Integration mit feedback-log / Memory-Dynamics für positive und negative Outcome-Signale.
- Append-only Audit-Log unter .adaptive-learning/reply-outcomes.jsonl.
- Tests für positive/negative Outcomes, Pending-Flow, canonical-ID-Filter und Idempotenz.

### Fixed
- Config-Schema-Audit-Tests an konservative v6.7.3-Defaults angeglichen (Tests waren gegenüber Full-Experience-Schema-Defaults veraltet).
- Schema-Defaults für `autoCapture`, `autoRecall`, `runtime.maxConcurrentRecall`, `runtime.embeddingCacheEnabled` und `reranker.enabled` an tatsächliche Code-Fallbacks angeglichen.

### Notes
- Keine DB-Schema-Änderung.
- Keine historischen Memory-Rewrites.
- Additive, rückwärtskompatible Änderung.

## [6.7.3] — 2026-06-20 — Source Sync + Multi-Namespace + Temporal Continuity

### Added

- **MultiNamespacePool** (`lib/multi-namespace-pool.js`): Shared pool für namespace-übergreifende LanceDB-Zugriffe. Ermöglicht Recall über mehrere Workspaces hinweg mit einheitlicher ACL-Prüfung.
- **Temporal Continuity Context** (`lib/temporal-context.js`, `formatTemporalContinuityContext`): Injects zeitlichen Kontinuitäts-Kontext in Recall-Blöcke — der Agent weiß, wie lange die letzte Session her ist und kann Lücken korrekt einordnen.
- **Conflict Summary Management** (`buildConflictSummaryFromLog`, `readConflictSummary`, `writeConflictSummary`): Verdichtet den Conflict-Log in eine persistente Summary-Datei pro Workspace. Reduces LLM-Kosten für Conflict-Review.
- **`shouldSkipAutoRecallForInternalTurn`** (`lib/runtime-scheduler.js`): Background-Turns (Dreaming, Cron) überspringen jetzt den Auto-Recall vollständig — verhindert unnötige LanceDB-Abfragen im Hintergrund.
- **`/plur1bus start` Onboarding** (`renderPlur1busStartStatus`, `consumePlur1busStartNotice`): Geführtes Setup mit Status-Anzeige beim ersten Start.

### Fixed

- **`workspaceKey` in auto-capture-lancedb.mjs** (`scripts/auto-capture-lancedb.mjs`): Schema-Mismatch bei `table.add()` behoben — `workspaceKey` war in der Spalten-Migrations-Liste und im Default-Row-Template des Cron-Scripts nicht vorhanden.
- **Source-Sync** (`patches/apply-memory-patches.sh`): Deploy-Source `/root/index.js` wird beim Gateway-Start automatisch mit der kanonischen Repo-Version abgeglichen (Nachfolge-Fix zu v6.7.2).

## [6.7.2] — 2026-06-20 — Deploy-Source Sync

### Fixed
- **Plugin-Deploy-Sync** (`patches/apply-memory-patches.sh`): `apply-memory-patches.sh` synchronisiert jetzt beim Gateway-Start automatisch `/root/index.js` (Deploy-Source für `apply-media-patch.sh`) mit der kanonischen Repo-Quelle (`index.js` im Plugin-Verzeichnis). Verhindert, dass ein veralteter Deploy-Stand neue Plugin-Features (z.B. `/plur1bus start` Onboarding-Handler) überdeckt, weil `apply-media-patch.sh` die Deploy-Source auf die Extensions kopiert.

## [6.7.1] — 2026-06-20 — Reranker Bugfix

### Fixed
- **Reranker: `local-transformers` kein automatischer Fallback mehr** (`index.js`): Bei Cohere-Reranker-Config wurde `LocalTransformersRerankerProvider` (ONNX/HuggingFace) immer instanziert, auch wenn `fallbackProvider` nicht gesetzt war. Das blockierte den Node.js-Event-Loop für 3–8 Sekunden pro Session-Start und erhöhte den Gateway-RSS auf 1.5–1.7 GiB. Fix: `LocalTransformersRerankerProvider` wird nur noch erstellt wenn `rerankerCfg.fallbackProvider === "local-transformers"` explizit in der Config steht. Default (kein `fallbackProvider` oder `"disabled"`) verwendet Cohere direkt ohne lokalen Fallback. Spiegelt das korrekte Verhalten aus `lib/providers/factory.js`.

## [6.7.0] — 2026-06-19 — PLUR1BUS Full Experience Defaults

### Added
- **Full Experience Defaults** (`lib/setup/feature-profiles.js`): 28 `CORE_FEATURES` sind default ON. Frische Installs bekommen die vollständige PLUR1BUS-Experience. Updates bewahren konfigurierte Werte; fehlende neue Core-Features werden als enabled-Default ergänzt (opt-out, nicht opt-in).
- **`/plur1bus start`** — Installations-Abschluss-Command: zeigt aktive Features, deaktivierte Features, Safety-Gates und Obsidian/Review/Dashboard-Status. Schreibt keine Feature-Selection-History.
- **Non-interactive Start Notice** — Pending-Notice-System (`writePlur1busStartNotice` / `consumePlur1busStartNotice`): Bei Non-Interactive-Updates wird eine Startup-Notice nach `~/.openclaw/state/plur1bus-pending-notice.json` geschrieben und beim nächsten Turn consume-after-display in `<plur1bus-start-notice>` injiziert.
- **Temporal Continuity Context** (`lib/temporal-context.js`): Injiziert bei jedem Turn den aktuellen Timestamp, das Delta seit dem letzten User-Turn und einen Gap-Bucket-Hint in `<temporal-context>`. Default ON, nie als Memory gespeichert.
- **`applyFullExperiencePolicy`** — Merge-Logik: Missing Core Features werden als enabled ergänzt; `stripFeatureSelectionHistory` entfernt `featurePolicy`, `featuresConfirmedAt`, `setupProfile` bei jedem Schreibvorgang.
- Provider Wizard: interaktive Wahl zwischen OpenAI und lokalem Embedding (intfloat/multilingual-e5-small)
- Provider Wizard: Reranker-Wahl Cohere / lokaler BGE / disabled / Advanced
- `lib/providers/factory.js`: gemeinsame Provider-Factory für index.js + auto-capture
- `lib/providers/dimension-guard.js`: Status-Objekt, blockiert Provider-Wechsel bei unknown
- `lib/namespace-config.js`: recallReadNamespaces-Semantik, write/legacy-readonly-Trennung
- `lib/multi-namespace-pool.js`: MultiNamespacePool — ein AgentDbPool pro Namespace
- `scripts/provider-wizard.mjs`: i18n-konformer Node-Wizard (alle Texte via lib/i18n.js)
- `scripts/reindex-provider.mjs`: Dry-Run/Report-Only Scaffold (kein --apply ohne Folgepatch)
- i18n: `setup.reranker.*` + `setup.embedding.*` Keys (de + en)
- `apiKeyEnv` als bevorzugtes Credential-Schema in normalizeEmbeddingConfig + normalizeRerankerConfig
- `resolveApiKey(cfg, {defaultEnv, optional, label})` — provider-sicher, kein globaler OPENAI-Fallback

### Changed
- `DEFAULT_LOCAL_RERANKER_MODEL`: Alibaba-NLP/gte-reranker-modernbert-base → BAAI/bge-reranker-v2-m3
- `auto-capture-lancedb.mjs`: liest Plugin-Config aus openclaw.json via PLUR1BUS_PLUGIN_DIR, kein harter OPENAI_API_KEY-Check
- `index.js`: Pool-Initialisierung → MultiNamespacePool; Store → getWriteDb; Recall → getReadDbs mit single/multi-namespace Branch
- `ChainedRerankerProvider`: null-Fallback sicher (kein Crash bei fallbackProvider=disabled)
- Cohere-Fallback default: `fallbackProvider=disabled` statt Auto-Local-BGE

### Fixed
- auto-capture: OPENAI_API_KEY nicht mehr aus process.env erforderlich (import aus PLUR1BUS_PLUGIN_DIR)
- ChainedRerankerProvider: constructor und rerank() crashen nicht mehr bei fallback=null

## [6.6.3] — 2026-06-18 — workspaceKey Schema Migration

### Fixed

- **`workspaceKey` fehlt in automatischer Schema-Migration** (`index.js`, `lib/db-adapter.js`): Das Feld `workspaceKey` wurde in 6.6.1 zum Datenmodell hinzugefügt, aber weder in der `allColumns`-Migrationsliste in `MemoryDB.init()` noch in `ensureReminderColumns()` in `db-adapter.js` ergänzt. Bestehende Tabellen, die vor 6.6.1 angelegt wurden, erhielten die Spalte beim Update deshalb nicht automatisch — `table.add()` warf `Found field not in schema: workspaceKey at row 0`. Fix: `workspaceKey` ist jetzt in allen drei Migrationspfaden enthalten (`allColumns`-Liste, `ensureReminderColumns`, `createTable`-Schema für neue Tabellen).

## [6.6.2] — 2026-06-18 — Dreaming Cron Fix

### Fixed

- **Dreaming Cron Lane-Timeout** (`index.js`): Die `before_prompt_build`-Hook führte für interne Dreaming/Sleep-Magic-Messages (`__openclaw_memory_core_short_term_promotion_dream__`, `__openclaw_memory_core_light_sleep__`, `__openclaw_memory_core_rem_sleep__`) die komplette LanceDB-Recall-Pipeline aus. Bei 8 Workspaces × ~130s Event-Loop-Blocking = ~1040s gesamt, was den `cron-nested`-Lane-Timeout (bisher 300s, jetzt 900s) konsequent riss. Fix: Diese drei Magic-Messages werden am Anfang des Hooks erkannt und mit Early-Return übersprungen. Das Dreaming benötigt keinen Recall-Kontext — es erzeugt ihn selbst. Behebt `consecutiveErrors: 14`.

## [6.6.1] — 2026-06-18 — Repair-Fix

### Fixed

- **Auto-Capture Schema-Mismatch** (`scripts/auto-capture-lancedb.mjs` v2.3.0): `table.add()` schrieb mit dem alten Basis-Schema (16 Felder) in PLUR1BUS-verwaltete LanceDB-Tabellen, die das erweiterte 57-Spalten-Schema haben. LanceDB warf `Append with different schema: fields did not match` für alle 37 fehlenden Felder (u.a. `retrievalCount`, `memoryKind`, `workspaceKey`, `remindAt` etc.). Fix: Alle PLUR1BUS-Schema-Felder mit sinnvollen Defaults ergänzt. Cron-Key-Quelle von `auth-profiles.json` (nicht mehr vorhanden) auf `grep '^OPENAI_API_KEY=' .env` migriert — konsistent mit `embed-promoted-memories`.

### Changed — Ops/Repair Tooling

- **`scripts/lib/deploy-integrity.mjs`**: Kanonische `DEPLOY_FILES`-Liste (27 Einträge) jetzt als exportiertes Modul-Const. Wird von beiden Verify- und Repair-Scripts importiert — keine Divergenz mehr möglich.
- **`scripts/verify-plugin-deploy.mjs`**: Importiert `DEPLOY_FILES` aus `deploy-integrity.mjs` statt eigene kürzere Liste zu pflegen.
- **`scripts/repair-installed-plugin.mjs`**: (a) Importiert `DEPLOY_FILES` aus `deploy-integrity.mjs`. (b) Backup wird jetzt **vor** `validateDeployment(repair:true)` erstellt (vorher: nach erster Modifikation). (c) Exit-Codes präzisiert: 0=alles OK, 1=Integrity-Failures, 2=Unexpected Error, 3=Warnings (LanceDB elevated / Dreaming Cron error, Integrity OK).
- **`scripts/maintain-lancedb.mjs`**: `--apply` erstellt jetzt vor dem Löschen ein Prune-Backup unter `~/.openclaw-backups/lancedb-prune-{ts}/` mit Kopien aller zu löschenden Manifest-JSON-Dateien und einem `_prune-manifest.json`-Index.
- **`scripts/verify-workspace-writer.mjs`** (neu): Erkennt Workspace-`memory`-Verzeichnisse und Dream-Diary-Pfade aus `openclaw.json` (Fallback: main/bernhardine/heisenberg), schreibt Healthcheck nur nach `tmp/.healthcheck-{agent}`, berührt keine echten Memory-Daten.

### Added

- **`package.json` `files`**: `scripts/` und `docs/` werden jetzt mit dem npm-Paket ausgeliefert — Repair/Ops-Scripts und Dokumentation sind nach Installation per `npx`/`npm exec` verfügbar.
- **`package.json` `lint`**: Scripts-Verzeichnis (`find scripts -name '*.mjs'`) wird jetzt ebenfalls per `node --check` geprüft.
- **Tests** (`tests/repair-scripts.test.js`): Neue Tests für Backup-vor-Repair, Exit-Codes, maintain-lancedb dry-run/apply/snapshot, verify-workspace-writer Healthcheck, keine Memory-Daten berührt.

## [6.6.0] — 2026-06-10 — Engram

### Added — Meta-Cognition (PR #21)

- **Recall-Quality-Metriken**: Precision, Recall, F1 aus User-Feedback (`/mf +/-/~`)
- **Coverage-Gap-Erkennung**: Topics mit wenig Memories oder niedriger `memoryStrength` identifizieren
- **Threshold-basierter Reflection-Trigger**: Auto-Run bei `sessionThreshold` (default: 50) oder `intervalDays` (default: 7)
- **Optioneller LLM-Report**: Natürlichsprachige Reflexions-Zusammenfassung wenn `llmReport: true`
- State-Persistenz in `_meta-cognition-state.json` pro Workspace

---

## [6.5.0] — 2026-06-10 — Engram

### Added — Proactive Nudges mit Embedding-Clustering (PR #20)

- **Embedding-basierte Pattern-Erkennung**: Cosine-Similarity über Embedding-Centroids für Turn-Clustering
- **Cluster-Persistenz**: Cluster werden pro Workspace/Agent gespeichert und überleben Restarts
- **Cooldown-Mechanismus**: Nudges werden rate-limited (default: 24h pro Workspace)
- **Konfigurierbare Thresholds**: `minClusterSize`, `similarityThreshold`, `maxNudgesPerDay`

---

## [6.4.0] — 2026-06-10 — Engram

### Added — Emotion Tier-Config (PR #19)

- **Budget-Gate pro Tier**: Tier-1 (Regex), Tier-2 (Heuristik), Tier-3 (LLM) einzeln aktivierbar/deaktivierbar
- **Konfigurierbares Modell pro Tier**: `gpt-4o-mini` für Tier-3 oder eigener Provider via `baseUrl`/`apiKey`
- **Feature-Toggle**: `emotionTier` auf spezifisches Tier locken oder `auto` für dynamische Eskalation
- **Graceful Degradation**: Fallback von Tier-3 auf Tier-2 wenn kein API-Key verfügbar

---

## [6.3.0] — 2026-06-10 — Engram

### Added — Explainability, GC Job, Feedback Analyzer (PR #15)

- **Explainability** (`--explain` Flag für `/memory`): Begründung pro Treffer mit Score-Breakdown
- **Garbage Collection Job**: Hintergrund-GC für expired/stale Memories mit konfigurierbaren Retention-Policies
- **Feedback Analyzer**: Analyse von User-Feedback (`/mf +/-/~`) für Recall-Quality-Verbesserung

### Fixed

- **Audit-Fixes v6.2.0** (Commit `c60b28a`): Validierung, Lint, CI — P2-Audit-Ergebnisse eingearbeitet

---

## [6.2.0] — 2026-06-10

### Summary

Stable minor release. Collects all 6.1.x work: deep emotion system (8 Plutchik dimensions, 20+ nuances, blends, emotion-specific decay), robust schema migration, active-memory fast-path redesign (plur1bus-direct, ~1-3s vs. 120s timeout), and full 57-column schema defaults in `normalizeEntryForTable`.

No breaking changes vs. 6.1.x. Upgrade from 5.x: run `node scripts/migrate-missing-columns.mjs` once per agent namespace after deploy.

## [6.1.5] — 2026-06-10 (Post-Deploy Fixes)

### Fixed

- **`workspaceKey` fehlte in `scripts/migrate-missing-columns.mjs`**: `reminder-store.js` queried `workspaceKey` als LanceDB-Spalte, aber das Migrations-Script kannte das Feld nicht → `plur1bus-reminder` crashte bei jedem Session-Inject mit `LanceError(Schema): No field named "workspaceKey"`. Spalte zur `ALL_COLUMNS`-Liste ergänzt. **Migration muss manuell ausgeführt werden** (Gateway stoppen, `node scripts/migrate-missing-columns.mjs` für jeden Agent-Namespace unter `memory/lancedb-namespaced/`, Gateway starten).

- **active-memory-fast-path: vollständiges Redesign (host-Patch)**: Der `active-memory-fast-path`-Patch in `apply-media-patch.sh` importierte `getActiveMemorySearchManager` aus `memory-host-search-*.js`, was immer `null` zurückgab, wenn `agents.defaults.memorySearch.enabled: false` gesetzt war (unser Standard-Setup). Folge: Silent-Fallthrough auf den 120s-LLM-Pfad → 100% Timeout-Rate bei allen Direct-Messages an main/bernhardine/heisenberg. Fix: Fast-Path umgebaut auf PLUR1BUS LanceDB Direct Access — OpenAI Embeddings API + direkter LanceDB-Zugriff (`/root/.openclaw/extensions/memory-lancedb-namespaced/node_modules/@lancedb/lancedb`). Umgeht `memory-host-search` vollständig. Latenz: ~1-3s statt 120s-Timeout. **Betrifft nur den Host-Patch in `apply-media-patch.sh`, nicht den Plugin-Code selbst.**

- **`normalizeEntryForTable` — LanceDB-Schema-Mismatch bei Reminder-Inserts**: Beim Speichern von Reminders (`saveReminder` via `reminder-store.js`) fehlten ca. 37 Schema-Felder im erstellten Record (z.B. `moodContextAtCapture`, `lastStrengthenedAt`, `updateSource`, `reconsolidationConfidence` etc.). LanceDB warf `Append with different schema: fields did not match` und rollte den Insert zurück. Ursache: Die bisherige Schnittstelle in `normalizeEntryForTable` ergänzte nur Reminder-Spalten als Defaults, nicht aber die vollständigen 57-Spalten-Defaults des 6.1.x-Schemas. Fix: Komplette Default-Abdeckung aller Schema-Spalten in `normalizeEntryForTable` ergänzt — verhindert Schema-Mismatch unabhängig davon, welche Felder der Aufrufer mitliefert.

## [6.1.4] — 2026-06-09

### Added — Uncommitted Features Consolidated

> **Consolidation-Release.** Alle Features aus `feature/emotion-integration` und uncommitted Changes aus `../memory-analysis` wurden in `main` gemergt. 550 Tests, 0 Failures.

- **ACL / Access Control** (`lib/acl-middleware.js`)
  - Agent- und Workspace-basierte Zugriffskontrolle für Memories
  - Filterung in `searchByTopic`, `getCard`, und Recall-Pipeline
  - Log-Audit für abgelehnte Zugriffe

- **Feedback-Loop** (`lib/feedback-log.js`, `lib/jobs/feedback-analyzer.js`)
  - `/mf <ID> +|-|~` Command für Memory-Feedback (👍/👎/neutral)
  - Persistente Feedback-Speicherung pro Workspace
  - Hintergrund-Analyse für Recall-Qualitäts-Verbesserung

- **Temporal Reasoning** (`lib/temporal-parser.js`, `lib/temporal-filter.js`)
  - Zeit-Ausdrücke im Query: "letzten Monat", "vor 3 Tagen", "Q2 2026"
  - Anchor-Resolution: Zeit-Referenzen werden auf konkrete Date-Ranges aufgelöst
  - Filterung vor Boost/Rerank für bessere Performance

- **Proactive Nudge** (`lib/proactive-nudge.js`, `lib/jobs/proactive-check.js`)
  - Proaktive Erinnerungs-Vorschläge basierend auf Mustern
  - Konfigurierbare Cron-Frequenz und Thresholds

- **Meta-Cognition** (`lib/meta-cognition.js`, `lib/jobs/reflection-job.js`)
  - Selbstreflexion über Memory-Nutzungsmuster
  - Wöchentliche Reflexions-Jobs mit Pattern-Erkennung

- **Collaborative Memory** (`lib/shared-memory.js`)
  - `/share <ID>` Command: Karten in Workspace-Pool teilen
  - ACL-geschützter Zugriff auf geteilte Memories

- **Explainability** (`lib/explainability.js`)
  - `--explain` Flag für `/memory`: zeigt Begründung pro Treffer
  - Transparente Recall-Entscheidungen für den Nutzer

- **Query Refinement** (`lib/query-refiner.js`)
  - Automatische Query-Erweiterung bei schlechten Ergebnissen
  - Kombination originaler + verfeinerter Suche mit Deduplizierung

- **Garbage Collection Job** (`lib/jobs/gc-job.js`)
  - Hintergrund-GC für expired/stale Memories
  - Konfigurierbare Retention-Policies

### Added — Tiefere Emotionen (Phase 1)

- **8 Plutchik-Dimensionen** (v3): `disgust` ergänzt als vollwertige Basisemotion.
- **20+ Emotionale Nuancen** pro Sprache (de/en): relief, pride, gratitude, nostalgia, loneliness, resentment, awe, contempt, guilt, shame, hope, envy, compassion, curiosity, boredom, excitement, love, disappointment, embarrassment, serenity.
- **Strukturierte Nuancen-Objekte**: `{ label, intensity, confidence, source, language }` statt bloßer Strings.
- **Emotionale Blends** (lib/emotion-blends.js): Regelbasierte Erkennung komplexer Emotionen mit semantischem Trigger und Evidence:
  - bittersweet, schadenfreude, awe, melancholy, suspense, love, contempt, fiero, relief, disappointment, nostalgia
  - Confidence-Threshold: 0.45 mit Trigger, 0.5 ohne Trigger (keine Fake-Blends bei schwachen Emotionen)
- **Mini-Kontextfenster**: `{ previous_top_emotion, previous_timestamp, transition, target_entity }` für Transition-Erkennung (z.B. fear→joy = relief).
- **Emotion-spezifischer Decay**: surprise (2min), fear (20min), joy/trust (30min), sadness/disgust/anger (2h), resentment (6h), shame (12h).
- **Erweiterte Emojis**: 40+ Emojis für Nuancen und Blends.
- **Erweiterte `describeMood()`**: Berücksichtigt Nuancen in der Stimmungsbeschreibung (z.B. "dankbar und fröhlich").
- **19 neue Tests** in `test/emotion-nuances.test.js` für Nuancen, Blends, Emojis, EmotionalState und Backward-Compatibility.

### Changed
- `inferEmotionalValence()` erkennt jetzt auch Blends (sync, Tier 1).
- `inferEmotionalValenceAsync()` erkennt Blends über alle Tiers mit Kontext-Tracking.
- `EmotionScore` erweitert um `nuances`, `complex_emotion`, `emotional_context`, `blend_factors`.

### Fixed
- **Unicode-Regex für deutsche Umlaute**: `/\b\w+\b/g` → `/\p{L}+/gu` in Tier 1 und Tier 2.

## [6.1.3] — 2026-06-07

### Fixed
- **`ensureDynamicsColumns` fehlte `replayCount` + `lastReplayed`**: `lib/db-adapter.js` hatte die Replay-Spalten nur in `MemoryDB.init()` (index.js), aber nicht im DB-Adapter. Telegram-Commands und andere Adapter-Consumer, die über `resolveTable` gehen, haben die Spalten daher nicht ergänzt bekommen. Jetzt konsistent mit `index.js`.
- **Standalone-Migrationsskript als `.mjs`**: `scripts/migrate-missing-columns.mjs` ist jetzt im Repo enthalten und wird von `.gitignore` explizit getrackt.

### Added
- `tests/db-adapter-replay-columns.test.js` — prüft, dass `ensureDynamicsColumns` die Spalten `replayCount` und `lastReplayed` zuverlässig ergänzt und idempotent bleibt.

## [6.1.2] — 2026-06-07

### Fixed
- **Robustere Schema-Migration**: `MemoryDB.init()` nutzte einen einzigen großen try/catch für alle `addColumns`-Aufrufe. Wenn eine Spalte fehlschlug, wurden alle nachfolgenden nicht mehr hinzugefügt. Jetzt: Schema wird einmal gelesen, dann wird jede Spalte einzeln mit eigenem try/catch migriert. Ein Fehler bei `replayCount` blockiert nicht mehr `lastReplayed` (oder umgekehrt).
- **Standalone-Migrationsskript**: `scripts/migrate-missing-columns.js` erlaubt manuelle Nachmigration auf Servern, die das Plugin nicht automatisch migriert hat (z.B. ältere LanceDB-Versionen ohne `addColumns`-Support im Runtime-Pfad).

### Added
- `tests/migration-robustness.test.js` — prüft, dass die Migration idempotent ist und fehlende Spalten zuverlässig ergänzt.

### Changed
- Keine DB-Schema-Änderungen (nur robustere Hinzufügung bestehender Spalten).
- Keine API-Änderungen.

## [6.1.1] — 2026-06-07

### Fixed
- **Package-Metadata-Version meldete 6.0.1 unter v6.1.0-Tag**: `package.json`, `package-lock.json` und `openclaw.plugin.json` wurden auf `6.1.1` synchronisiert, damit `npm pack` und Installation den korrekten Versions-String liefern.

### Changed
- Keine Laufzeit-Änderungen.
- Keine DB-Schema-Änderungen.

## [6.1.0] — Engram — 2026-06-07

> **General Availability.** Alle P5-Validierungen bestanden: P5A (8/8), P5B (6/6), P5C (5/5), P5D (8/8), P5E (9/9). 441 Tests, 0 Failures über 100 Test-Suites.

### Breaking Changes
- **Keine.** v6.1.0 ist vollständig abwärtskompatibel mit v6.0.x. Keine Schema-Migration, keine manuellen Eingriffe erforderlich.

### Upgrade-Hinweise
- In-place Upgrade von v6.0.x: Config-Defaults werden automatisch übernommen.
- Kein DB-Reset nötig; bestehende Memories bleiben erhalten.
- Rollback auf v6.0.x jederzeit sicher (`git checkout 917e403`); keine DB-Schema-Änderungen, keine Datenmigration nötig.

### Added — Recall Hardening (Engram)

- **P0 — Recall-Budget & Deduplizierung**
  - `maxPromptMemories` (default `12`): hartes Limit für Memories im Prompt-Kontext
  - `dedup` Threshold auf `0.78` erhöht: aggressivere Entfernung nahezu identischer Einträge
  - **Akronym-Erkennung**: semantisch ähnliche Akronyme werden bei der Deduplizierung als identisch behandelt
  - `canonicalMaxItems` (default `5`): maximale Anzahl kanonischer Repräsentanten pro Cluster

- **P1 — Typbasierte Half-Life**
  - `halfLifeDaysMap` mit typ-spezifischen Defaults:
    - `transient`: `60` Tage
    - `episodic`: `180` Tage
    - `longContext` / `project`: `600` Tage (P5D: datengestützte Anpassung für >0.88-Recall nach 100 Tagen)
  - Ersetzt das globale `halfLifeDays` durch kontextsensitives Vergessen

- **P2 — Performance & Skalierung**
  - **Embedding-Cache**: LRU-Cache für Embedding-Vektoren mit TTL
    - `embeddingCacheEnabled` (default `true`)
    - `embeddingCacheTtlMs` (default `300000` = 5 Minuten)
    - `embeddingCacheMaxEntries` (default `1000`)
  - **Recall-Kompression**: semantische Komprimierung langer Memory-Inhalte vor dem Prompt-Build
  - **Adaptive Recall-Tiers**: dynamische Budget-Allokation nach Memory-Typ (transient → episodic → longContext)
  - **Graph-Index**: beschleunigte Graph-Traversal durch invertierten Index auf Edge-Typen + Ziel-Memory
  - **Reinforcement-Loop**: erfolgreiche Recalls (niedrige Re-Rank-Distanz) stärken `memoryStrength` leicht

- **P2F — Hot-Path Metrics Debounce**
  - Telemetrie-Flush im Recall-Hot-Path wird auf 250 ms debounced
  - Vermeidet Synchronisations-Overhead bei schnell aufeinanderfolgenden Recall-Aufrufen

### Security — Hardening (P4C & P5)

- **SQL-Escaping** in `lib/filter-parser.js`: Standard-SQL-Konformität (`'\'` → `''`) zur Vermeidung von Injection in DB-where-Clauses.
- **ACL-Härtung** für destruktive Commands: `userId` muss in `allowedUserIds` enthalten sein; private DM erlaubt, Gruppen-Chat verweigert.
- **Path-Traversal-Schutz** verifiziert: `../../../etc/passwd` wird an mehreren Schichten blockiert.
- **Filter-Parser-Injection-Resistenz**: Parser resistiert gegen bösartige Eingaben in Filterausdrücken.

### Changed

- **P5D — Half-Life-Tuning für longContext / project**: `halfLifeDays` für `longContext` und `project` von `365` auf `600` Tage erhöht (datengestützt, um nach 100 Tagen noch >0.88 Recall-Qualität zu halten).
- **P3A — Config-Defaults konsolidiert**: `openclaw.plugin.json` um neue Recall-/Runtime-Keys ergänzt; JSDoc-Default für `dedupJaccard` korrigiert (`0.6` → `0.78`).
- **P4A — Toter Code entfernt**: 233 Zeilen ungenutzten Codes entfernt (`lib/memory-card-writer.js`, 6 tote Funktionen in `lib/obsidian-control-room.js`, `normalizeQuery` in `lib/embedding-cache.js`). Keine funktionale Regression.

### Fixed
- **Akronym-Tokenisierung**: `tokenizeAcronyms` erkennt jetzt korrekt Punkt- und Bindestrich-getrennte Akronyme (z. B. „A.I.", „REST-API") und normalisiert sie für die Deduplizierung.
- **`dedupJaccard` Default**: der Standardwert für `dedupJaccard` wurde von `0.0` auf `0.78` angehoben, um konsistent mit dem dokumentierten Deduplizierungsverhalten zu sein.

### Validation — v6-engram GA (P3–P5)

- **P3**: Config-Audit (41 Tests), E2E-Recall-Smoke (5 Tests), Performance-Benchmarks, Dead-Code-Audit.
- **P4**: Security-Regression (105 Tests), Upgrade-Simulation (12 Tests), Release-Packaging-Smoke, Public-API-Audit.
- **P5A**: Real-Upgrade-Dry-Run (8/8 Checks) — kein Datenverlust, keine Schema-Änderung nötig.
- **P5B**: Telegram-Command-Smoke (6/6) — ACL-Verhalten in Private/Group validiert.
- **P5C**: Obsidian-Bridge-Smoke (5/5) — Bidirektionaler Sync, Backup/Manifest/Audit, Path-Traversal-Schutz, atomare JSON-Writes.
- **P5D**: Recall-Quality-Golden-Set (8/8) — Akronyme, Decay, Dedup, Kompression validiert.
- **P5E**: Rollback-Test (9/9) — sicherer Rollback auf v6.0.x jederzeit möglich.

> **Bekannte Einschränkungen** siehe `docs/known-issues.md`.

## [6.0.1] — 2026-06-03

### Fixed
- **Emotional Recall-Boost war ein No-op**: `lib/recall-pipeline.js` kopierte `emotionalValence`/`emotionalIntensity`/`emotionalDominant` nicht ins Result-Entry → der stimmungsabhängige Boost rechnete immer mit einem Null-Vektor (Faktor 1.0). Felder werden jetzt durchgereicht und die Intensität an die deserialisierte Valenz angehängt.
- **Critical-Push war komplett inert**: `classify-recent` bekam weder ein Klassifikations-Modell noch `maxPerDay` aus der Config. Jetzt: echtes Modell (`criticalPush.model` → Fallback `merging.model`), `maxPerDay` aus Config, No-Poison-Guard (ohne Modell kein Markieren als `fakt`), und Push-Kandidaten werden als `pushMessages` im Job-Ergebnis für die Cron-Carrier-Zustellung zurückgegeben.
- **`recordHook` zerstörte den `agent_end`-State**: `current[hookName] = {…, ...meta}` ersetzte das ganze Objekt, sodass `processedDreams`/`processedEpisodes`/`lastProcessedMessageCount` sich gegenseitig löschten (High-Watermark & Idempotenz kaputt). Jetzt Merge-Semantik.
- **`MemoryDB.update` nicht atomar**: bei fehlgeschlagenem `add` nach `delete` wird das Original best-effort wiederhergestellt.
- **Schema-Lücke**: `criticalPush`, `dailyConsolidation`, `security`, `setupProfile`, `featuresConfirmedAt`, `morningReview`, `eveningReview` waren bei `additionalProperties:false` nicht im Config-Root-Schema → strikte Validierung hätte gültige v6-Configs (inkl. `featuresConfirmedAt`-Gate) abgelehnt. Keys ergänzt.
- Toter, unerreichbarer Cron-Command-Pfad (`resolvePlur1busCronCommandArgs` gab immer `null`) inkl. `agent_turn_prepare`-No-op-Hook entfernt.

### Security
- **`security.allowChatConfigCommands`** (default `true`): Operator-Opt-out, um in geteilten Channels alle config-mutierenden Chat-Commands (`/enable`, `/disable`, `/plur1bus setup`) zu sperren. Per-User-Authz ist nicht möglich, da das SDK dem Command-Handler keine Sender-Identität gibt.
- **File-Lock auf `openclaw.json`-Writes** (`withConfigLock`): verhindert lost-updates bei konkurrierenden Toggles/Setups.
- **Archive-First für das `memory_forget`-Tool**: schreibt vor dem Löschen ein JSON-Backup (wie `/forget`); schlägt das Archiv fehl, wird nicht gelöscht.
- **`safeSlug` härtet Punkt-Segmente**: `".."` kollabiert nicht mehr zu einem Traversal-Segment.
- Obsidian-Apply: `backupBeforeApply`/`auditLog` jetzt „an, außer explizit `false`" (deckt sich mit dem dokumentierten Default).

### Changed
- `lib/semantic-input.js`: `wasCompressed` spiegelt jetzt die tatsächliche Längenreduktion wider.

## [6.0.0] — 2026-06-03

### Breaking / Migration
- **Schema-Migration erforderlich** bei Upgrade von v5.2.11: `MemoryDB.init()` fügt automatisch alle v6-Spalten hinzu (emotionalValence, replayCount, memoryStrength, versionNumber, status, etc.). Bestehende Rows bleiben erhalten.
- `scripts/` und `tests/` wurden aus dem Repo entfernt und sind nicht mehr Teil der Distribution.

### Added — Phase 6: Consolidation Engine

- **Memory Compaction** (`lib/jobs/memory-compaction.js`)
  - Nicht-destruktive Deduplizierung: Aliases statt hartem Löschen
  - Ähnlichkeits-Clustering via Cosine Similarity (Threshold ≥0.88)
  - LLM-gestütztes Merging kompatibler Memories
  - Konflikt-Erkennung bei widersprüchlichen Entscheidungen
  - Auto-reduzierte Batch-Size für `local-transformers` (10 statt 50)
  - Fresh Embeddings für merged Text
  - Dry-Run Modus: keine DB-Mutationen, keine State-Writes

- **Conflict Resolver** (`lib/jobs/conflict-resolver.js`)
  - Automatische Konflikt-Auflösung via LLM
  - Reife-Filter: nur Konflikte älter als 7 Tage
  - Confidence-Threshold für Auto-Apply: ≥0.9
  - Deduplizierung bereits gelöster Konflikte
  - Topic-Gruppierung für kontextuellere Resolution

- **Atomic Job Locks** (`lib/job-lock.js`)
  - File-based Locking mit 10-Minuten-Staleness-Check
  - Verhindert parallele Ausführung von REM-Dream und Compaction

### Added — Phase 5: REM Dreaming

- **REM Dream Engine** (`lib/dreaming/rem-dream.js`)
  - Wöchentliche Muster-Erkennung über Sparse kNN-Graph
  - Cluster-Validierung: Min/Max-Size, Centroid-Similarity
  - LLM-basierte Pattern-Summary pro Cluster
  - Trend-Analyse: neu / stärker / schwächer / gleich / verschwunden
  - Idempotent via SHA256-Run-Key + `run-state.json`
  - Analysiert die **vorherige** abgeschlossene Woche (nicht die aktuelle)
  - Auto-reduzierte Limits für Local Provider (1000 Memories, topK 10)

### Added — Phase 4: Memory Graph

- **Memory Graph** (`lib/memory-graph.js`)
  - Drei Edge-Typen: semantic, temporal, episodic
  - Bidirektionale Adjazenzliste mit Deduplizierung
  - Graph-Traversal mit Depth-Limit und Zyklen-Erkennung
  - Assoziativer Spread in der Recall-Pipeline
  - Episode-Anchor-Edges für episodisches Binding
  - Vault-Ausgabe: Memory Constellation Report (Markdown)

### Added — Phase 3: Episodic Narrative

- **Episode Extraction** (`lib/episodes.js`)
  - Turn-Gruppierung zu Geschichten via LLM
  - Narrative Struktur: Setting, Trigger, Development, Resolution
  - Auto-Kürzung bei zu langen Sessions (>50 Turns)
  - Vault-Ausgabe: Episoden als Markdown-Dateien

### Added — Phase 2: Light Dreaming

- **Light Dream Engine** (`lib/dreaming/light-dream.js`)
  - Nach-Session-Reflexion: 3 Key Insights via LLM
  - Aktivierte Memories via Embedding-Suche
  - Memory-Strengthening: `replayCount + 1`, `lastReplayed` Update
  - Behavior-Card-Kandidaten aus expliziten Instruktionen/Korrekturen
  - Fire-and-forget im `agent_end` Hook
  - Idempotent via Session-Digest

### Added — Phase 1: Emotional Valence

- **Emotion Detection** (`lib/emotion.js`)
  - 28 Emotionen nach Plutchik-Rad-Modell
  - Intensity (0.0–1.0) + Dominant Emotion
  - Valence (positiv/negativ/neutral)
  - Mood Context: Emotionaler Zustand zum Zeitpunkt des Capture

- **Emotional State Pool** (`lib/emotional-state.js`)
  - Pro-Agent Emotional State Tracking
  - Stimmungsabhängiger Recall-Boost
  - `/state` zeigt aktuelle Emotion

### Added — Reranker & Provider

- **Chained Reranker** (`lib/providers/reranker-chained.js`)
  - Cohere Primary → Local Transformers Fallback
  - Automatischer Fallback bei API-Fehlern

### Changed

- **Schema Migration** (v5.3.0): Neue Spalten in LanceDB
  - `emotionalValence`, `emotionalIntensity`, `emotionalDominant`
  - `moodContextAtCapture`, `replayCount`, `lastReplayed`

- **Neo-Arch Erweiterung**
  - Neue JSONL-Dateien: `dream-diary.jsonl`, `episodes.jsonl`, `memory-graph.jsonl`, `pattern-analysis.jsonl`
  - `run-state.json` für Idempotenz-Tracking
  - Separate `NEO_JSON_FILES` (nicht gecappt/gedupt)

- **Recall Pipeline**
  - Emotional Boost: stimmungsabhängige Score-Anpassung
  - Assoziativer Spread: Graph-basierte Ergebnis-Erweiterung

- **Daily Consolidation** (`lib/jobs/daily-consolidation.js`)
  - Vollständige Phase-6-Integration
  - TTL-Expiration → Neo-Pruning → Compaction → Conflict Resolution
  - Vault-Ausgabe: Consolidation Report

### Fixed

- `crypto.randomUUID` nicht importiert in `memory-compaction.js`
- `getTable` undefiniert in `index.js` (Graph-Edge-Building)
- SQL-Injection via unsanitisierte `memoryId` in `light-dream.js`
- Kein Timeout bei Cohere `fetch` → 30s via `AbortController`
- Unbounded `readFileSync` in `conflict-resolver.js` → 50MB Limit
- `findBestPatternMatch` nutzt jetzt Jaccard-Ähnlichkeit

### Security

- `safeUuid()` für alle user-kontrollierten IDs in LanceDB where-Clauses
- `safeTimestamp()` für alle Zeitstempel-Filter

---

## [5.2.10] — 2026-05-XX

### Added
- Group session detection, sender attribution, clean text extraction

### Fixed
- `callLlm`: fallback to `reasoning_content` when `content` is empty
- `callLlm`: use `thinking: { type: "disabled" }` to suppress kimi-for-coding thinking

## [5.1.0] — 2026-04-XX

### Added
- Parallel capture, ANN index auto-reindex, query summarization

### Fixed
- Recall/capture feedback loop
- Bounded stores
- LanceDB AND-filter bug

## [4.2.0] — 2026-03-XX

### Added
- Obsidian Bridge: bidirektionale Synchronisation
- Feature Toggle System
- Neo-Arch: kognitive Schicht mit Candidates, Behavior Cards, Embeddings
