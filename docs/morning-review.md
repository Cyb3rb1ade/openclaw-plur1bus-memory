# Die Morgen-Review in Obsidian

Die Morgen-Review zeigt Vorschläge aus dem Vault. Du kannst sie auch mit
`/plur1bus obsidian morning-review` aufrufen. Ist `obsidianBridge.autoApplyLowRisk`
aktiv, übernimmt PLUR1BUS zuerst die zulässigen Vorschläge mit niedrigem
Risiko. Die Karte im privaten Besitzerchat zeigt anschließend nur die
Vorschläge, über die du noch entscheiden kannst. Gibt es keine, entfällt
die Karte. Beim manuellen Aufruf und im Telegram-Cron bleibt dann die
normale Zusammenfassung. Wartungsfehler und Systemhinweise aus der
Zusammenfassung stehen auch auf der Karte. Sofort und später zugestellte
Karten nennen automatische Übernahmen, Duplikate, Wiederaufnahmen und
blockierte Versuche aus dem geschützten Paket. Der Hinweis auf die Automatik
bleibt auch dann sichtbar, wenn alle Versuche Duplikate oder Konflikte
ergeben. Veränderte verwaltete Blöcke stehen unter „Bitte prüfen“.
Karten zur Einzelprüfung zeigen den gespeicherten Text ohne Formatierung in
Anführungszeichen. Zeilenumbrüche stehen als `\n`, vor Anführungszeichen und
Rückstrichen steht `\`. Eckige und spitze Klammern, Backticks, unsichtbare
Zeichen und Schrägstriche, aus denen ein Befehl werden könnte, erscheinen als
`\u…`. Emojis, die Unicode als feste Folge führt (Berufe, Familien, Flaggen),
bleiben unverändert. Adressen bleiben lesbar. In Discord und bei getippten Befehlen steht der
Text im Codeblock. Übersichten kürzen lange Texte und setzen sie bei Bedarf in
Codeschrift, ein Backtick erscheint dort als `'`.

Das Änderungsprotokoll erfasst automatische Freigabe und Übernahme
getrennt als `obsidian.review.approve` und `obsidian.review.apply`.
Als Entscheider steht dort `auto`. Bei einem manuellen Chatbefehl steht die
bestätigte Nutzer-ID separat in `triggeredBy`. Ein Cron-Ziel, der
Operator-Weg oder ein Gateway-Client zählen dafür nicht als Auslöser. Das Protokoll enthält keine Notiz- oder Aufgabentexte.

## Welche Quellen zählen

Vor der Auswahl der jüngsten Dateien filtert die Review zurückgestellte
Pfade, die Importausschlüsse und geschützte Verzeichnisse. Dazu gehören
der Papierkorb, das Löscharchiv und die eigenen Ausgaben, auch wenn
`reviewRoot` auf `.` steht. Der feste Ausschluss für `memory/KNOWLEDGE.md`
gilt nur für diesen Pfad. Gedächtnisspiegel und Löschvermerke erkennt
PLUR1BUS auch nach dem Verschieben am YAML-Kopf. So wird eine private
Erinnerung beim Wechsel des Spiegelordners nicht zum Workspace-Import.
Das gilt auch für Bridge-Entwürfe vom Typ `memory_card` oder `decision`
ohne `memory_id`. Frühere Ausgabeverzeichnisse erkennt die Review an
geschützten Paketen desselben Vaults. Auch verschobene Review-Pakete
und markierte Aufgabenlisten bleiben ausgeschlossen. Eine persönliche
`README.md` im Vault-Stamm bleibt bei `reviewRoot: "."` eine Quelle.
Die automatisch erzeugte Anleitung erkennt PLUR1BUS am Inhalt.
Einen eigenen Ordner als `reviewRoot` liest auch die Bridge nicht als Quelle.
Lege dort keine persönlichen Notizen ab.

Vor einer neuen Übernahme aus einem offenen Paket gelten die aktuellen
Importausschlüsse und das aktuelle Größenlimit. Die Quelle muss weiterhin
eine reguläre Markdown-Datei sein. Bereits geschriebene Einträge prüft
PLUR1BUS zuerst anhand ihrer Belege.

Der Inhalt beginnt nach dem YAML-Kopf, auch bei Windows-Zeilenenden
und UTF-8-BOM. Der Prüfwert erfasst die unveränderte Datei, auch wenn
ihr Text mit `sha256:` beginnt. Der Name einer Quelldatei wie `LanceDB.md`
ist kein Schreibziel. Warnungen und Blockaden aus dem gesamten Notiztext
gelten auch für die Aufgaben derselben Notiz. Die Zusammenfassung nutzt
die erste sichtbare Textstelle nach dem Überspringen von Überschriften,
Kommentaren, Codeblöcken und reinen Formatierungszeilen. Fehlt eine
verwertbare Stelle oder enthält die Zusammenfassung einen verdächtigen
Befehl, bleibt der Import gesperrt. `review explain` zählt
Sicherheitsblockaden getrennt von offenen Vorschlägen.
Weicht eine ältere automatische Zusammenfassung vom heute sichtbaren
Text ab, bleibt der alte Vorschlag unverändert als veraltet im Paket.
Die korrigierte Fassung braucht eine eigene Einzelfreigabe.

Die Review erkennt offene Checkboxen in Aufzählungen und nummerierten
Listen, auch in eingerückten Unterlisten, sowie eigene `TODO`-Zeilen.
Beispiele in mehrzeiligem Inline-Code erzeugen keine eigenen Aufgaben.
Code innerhalb einer echten Aufgabe bleibt erhalten. Codeblöcke, Kommentare und Wörter wie
`TODO-Liste` erzeugen keine Aufgaben. Sichtbarer Text vor und nach
`<!-- … -->` und `%% … %%` bleibt erhalten. Bei `TODO: -20 °C prüfen` bleibt
das Minus erhalten. Bereits unverändert eingetragene Aufgaben und
Wiederholungen derselben Zeile belegen keine weiteren Vorschlagsplätze.

Eine reine Kommentarzeile hält den Absatz auch dann offen, wenn die
Linkprüfung den vorausgehenden Inline-Code ausblendet. Linkdefinitionen
dürfen bis zu 999 Unicode-Zeichen im Label haben. Gültige Definitionen
liefern weder Aufgaben noch Linkhinweise aus dem Titel.

## Welche Pakete noch offen sind

`/plur1bus review show`, die Morgenkarte und die Morgen- und Abendberichte
nennen weitere offene Pakete desselben Agenten, Workspaces und Vaults. Für
Vorschläge siehst du `/plur1bus review show <Paket-ID>`. Bei wartenden
Freigaben steht dort `/plur1bus review apply <Paket-ID>`. Das gilt auch
für ein Paket, in dem nur noch eine genehmigte Aufgabe auf Ausführung wartet.
Die Knöpfe gelten weiterhin nur für das aktuelle Paket. Öffnest du ein
älteres Paket ausdrücklich, nennen die Folgebefehle dessen ID, auch bei
ausgeschalteten Knöpfen. Bei `morningReview.writeReviewBundle: false`
zeigt die ungespeicherte Vorschau frühere gespeicherte Pakete gesondert
mit einem `show`-Befehl je Paket.

Bei mehr als fünf weiteren Paketen führt der letzte Befehl zur nächsten
Seite. Mit `/plur1bus review backlog` beginnst du die Liste von vorn.
Jede Seite liest den aktuellen Stand. Wurde das erste Paket der Folgeseite
inzwischen abgeschlossen, beginnt die Liste wieder oben. Ist ein anderes
Paket beschädigt, zeigt `/plur1bus review show <Paket-ID>` das lesbare
Paket und meldet, dass der Rückstand nicht verfügbar ist. Die Auswahl
ohne ID ist erst wieder möglich, wenn der Bestand vollständig lesbar ist.
Kann PLUR1BUS den geschützten Bestand vor der Veröffentlichung nicht
prüfen, bricht es die Erstellung ab. So bleiben die Wartezeit zwischen
Paketen und bestehende Zurückstellungen wirksam.

Der Abendbericht im Chat und im Vault verwendet bei beiden Schalterstellungen
die geschützten Entscheidungen. Eine alte Anzeigedatei kann abgelehnte,
zurückgestellte oder erledigte Vorschläge nicht wieder öffnen.
Für benutzerdefinierte Agenten gilt die bestätigte Workspace-Zuordnung.
Die bisherige Namensregel gilt für ältere Aufrufe ohne bestätigte Zuordnung.

Wenn mehrere Workspaces demselben Agenten gehören, entscheidet der Pfad
oder die Workspace-ID. Der Agentenname allein ist dann mehrdeutig.
Hat ein Agent nur einen Vault, benutzt ihn der Chat auch dann, wenn
`neo.workspaces` seinem Arbeitsordner eine andere ID gibt. Trägt der Vault
eines anderen Agenten diese ID, wird keiner ausgewählt.
Bei mehreren Vaults braucht jeder Eintrag eine eigene `id`. Welchen
der Chat benutzt, legt ein Eintrag in `neo.workspaces` fest: `workspaceKey` ist
die ID des Vaults, dazu `agentId` und als `path` der Arbeitsordner des Agenten.
Danach den Gateway neu starten. Workspace-Karten, Freigaben und Schalter, die
unter der alten ID gespeichert sind, gelten dann nicht mehr. Passt kein Vault
eindeutig, nennt der Chat die Einträge und führt den Befehl nicht aus.
Die Workspace-Suche überspringt leere Pfadangaben, löst `~/` auf und prüft
vor dem Speichern die Konfiguration samt Aliasnamen wie beim Engine-Start.
Fehlende Verzeichnisse, Dateien anstelle von Ordnern und mehrdeutige
Agentenzuordnungen verhindern das Hinzufügen. Eine lokale `AGENTS.md`
ändert die Zuordnung aus der Host-Liste nicht. Auch `init workspaces`
verwendet bei getrennter Host-Kennung den eindeutig zugeordneten Vault
und prüft dafür die Bestätigung.

Die leichte Wartung und der Vault-Doctor nutzen ebenfalls den geschützten
Status und die konfigurierte Frist. Der Doctor kennzeichnet historische
Anzeigen mit Zeitstempel-ID als `markdown`. Fehlt für eine UUID ein
passender Beleg, bleibt ihr Status unbekannt.

## Berichte und Archiv

`obsidian conflicts` legt Paketkonflikte unter `conflicts/bundles-<Datum>.md`
ab. `obsidian conflicts build` schreibt Strukturkonflikte separat nach
`conflicts/structure-<Datum>.md`. Frühere gemeinsame Tagesberichte bleiben
unverändert. Der Wochenbericht zählt alle sichtbaren Kandidaten und
Konfliktdatensätze einschließlich älterer und bereits erledigter Einträge.
Erst nach erfolgreichem Schreiben der Woche wird der Wochenindex aktualisiert.

In einem Vault mehrerer Agenten steht der Agent am Ende des Dateinamens
(`bundles-<Datum>-<Agent>.md`, `evening-deep-review-<Datum>-<HHMM>-<Agent>.md`).
Antworten im Chat lassen dort Datensätze anderer Agenten weg und nennen ihre
Zahl als `withheld`. Bei alten Dateien mit `agentId: main` ohne das Feld
`target` ist der Besitzer oft nicht feststellbar, auch bei den Verhaltenskarten
der Selbstreflexion bis 7.0, und `records rebuild` ersetzt sie nicht. Wer eine solche Datei aus dem Vault verschiebt, bekommt sie beim
nächsten Lauf mit dem richtigen Agenten neu, wenn die Aussage noch zu den
neuesten 500 gehört. Dass ein Vault früher gemeinsam war, erkennt PLUR1BUS an
Datensätzen, die einen anderen Agenten nennen. Wer nur diese löscht und die
ungeklärten stehen lässt, macht deren Inhalt im Chat wieder sichtbar.

Die Projektübersicht zählt alle zum Thema gehörenden Einträge, auch
abgeschlossene. Berichte und Archivrotation verwenden den vom Befehl
vorgegebenen Zeitpunkt. Mit `--max-size-mb` berücksichtigt die Rotation
zuerst das Mindestalter. Nur wenn die ausgewählten Dateien zusammen
das Limit überschreiten, verschiebt sie die ältesten bis zum Erreichen
des Limits. Das gilt auch bei ausdrücklich gewählter Löschung.

Wartung, Vorschau und Ausführung berücksichtigen nur unveränderte eigene
Dateien in `review-bundles/`, `conflicts/` und `weekly/`. Der Prüfwert muss
zur ganzen Datei passen. Persönliche Notizen, Aufgabenlisten, ergänzte
Berichte, der Wochenindex und Altdateien ohne Beleg bleiben erhalten,
auch bei `reviewRoot: "."`.

Bei vielen Dateien liefert `/plur1bus obsidian rotate` eine Vorschau in
mehreren Seiten. `count` nennt die Gesamtzahl, `page` und `pages` geben
die aktuelle Seite und die Seitenzahl an. Der Befehl unter `next` behält
Alters- und Größengrenzen bei und liest die Auswahl erneut. Bei Änderungen
im Ordner beginnt man die Prüfung erneut auf Seite 1. `--apply` gilt für
die ganze aktuelle Auswahl und ist nur ohne Seitenzahl zulässig. Die
Ausführung nennt die Summen und bei langen Listen unter `omitted` die
Anzahl der weggelassenen Dateieinträge.

Ist der Zielname unter `stale/` bereits belegt, prüft die Rotation den
nächsten Bericht. Beide Fassungen bleiben erhalten. Bei einem Größenlimit
zeigt `limitReached` an, ob die vorgesehene oder ausgeführte Rotation
das Limit erreicht. Die Rotation schreibt den Wochenindex nicht um.
Beim nächsten `weekly build` entfallen Links auf entfernte Berichte.

## Was die Abendprüfung schreibt

Die Abendprüfung berücksichtigt offene Pakete jeden Alters. Blockiert die
Tiefenprüfung eine der für die Schnellübernahme vorgesehenen Änderungen,
entfällt die Empfehlung. Auch bei einer manuellen Übernahme prüft PLUR1BUS
diese Regeln erneut. Die Abendprüfung selbst speichert keine Erinnerungen.

Die Analyse liest YAML-Köpfe auch mit Windows-Zeilenenden und UTF-8-BOM.
Zwei Dateien mit derselben ID ergeben einen Konflikt. Dateien ohne ID
bleiben in der Pflichtfeldprüfung. Sie erzeugen keine gemeinsamen
Herkunfts- oder Auswirkungsdateien unter einem Ersatznamen. Für den
Vergleich zählen Zusammenfassung, gemeinsame Memory-IDs und das im
Spiegel gespeicherte Ziel. Für Neo-Kandidaten und Verhaltenskarten zählen
die aktuellen Live-Daten, auch bei veraltetem Spiegel. Bei Benutzerbeiträgen
liefert die Herkunft den Agenten und Geltungsbereich. Für Links und die
Pflichtfeldprüfung zählt weiterhin die tatsächliche Datei.
Das Dashboard zeigt bei fehlender Spiegeldatei die ID ohne Link.

Duplikate und semantische Konflikte erhalten je ID-Paar einen stabilen
Dateinamen aus dem Hash der sortierten IDs. Ältere Dateien bleiben bestehen.
Fehlt die ID, unterscheidet die Wartung Aufgaben anhand des Quellpfads.
Bei gekürztem Dateinamen prüft die Bereinigung die vollständige ID im
Beleg. Passen mehrere Quellen zum Dateinamen, bleibt die Aufgabe erhalten.

Die Linkprüfung vergleicht sichtbare Wiki-Linkziele mit den Dateinamen im Vault.
Beispiele in Code und Kommentaren bleiben außen vor.
Überschriften und Anzeigenamen gehören dabei nicht zum Ziel. Ein Wort
wie `missing` im Fließtext löst keine Aufgabe aus. Die Wartungsakten
nennen den Grund und die Quelle. Die Frist für ausstehende Entscheidungen
beträgt standardmäßig 45 Tage (`deepMaintenance.staleDecisionAfterDays`).
Sie ist unabhängig vom Paketverfall.

Chat und Markdown kennzeichnen deaktivierte Prüfungen. Der Bericht im Vault
zählt pro Schreibvorgang die neuen oder geänderten Dateien, unveränderte
Dateien und Konflikte. Ein Konflikt bei den Analysen oder den Dashboards
bedeutet, dass PLUR1BUS eine Datei absichtlich nicht angefasst hat. Er steht
im Log und lässt den Lauf nicht fehlschlagen. Ein unlesbarer oder gesperrter
Pfad, ein Konflikt beim Abschlussbericht oder ein Fehler beim Aufräumen schon. Die Einleitung zählt offene
Punkte aus den geschützten Paketen auch bei abgeschalteter Inhaltsprüfung.
Die Zahl der geprüften Inhalte steht gesondert in der Tabelle.
Ein Schreibkonflikt ändert die Zahl der gefundenen Wartungsmängel,
semantischen Konflikte und Duplikate in Bericht und Chat nicht.

Sind alle Prüfungen abgeschlossen, bleiben bei einem Schreibfehler
Warnungen und die `show`-Befehle für offene Pakete sichtbar. Blockiert die
Tiefenprüfung eine bestehende Freigabe, verweist die Abendmeldung auf
`review show` statt auf `review apply`. Das gilt für `/plur1bus evening`.

Der geplante Lauf schreibt nur, wenn im neuesten Paket der letzten 24 Stunden
Vorschläge auf eine Entscheidung warten: einen Satz mit der Anzahl und
`/plur1bus review show`, bei aktiver Zustellung an den bestätigten
Telegram-Besitzer. Sonst bleibt er still. Schlägt er fehl, meldet der Cron
`evening_write_failed`. Über den Fehler selbst geht keine Nachricht raus. Die Cron-Ausgabe
bleibt bei `NO_REPLY`.

`/plur1bus obsidian conflicts build` meldet die Zahl der fachlichen Konflikte
unter `count`, die Schreibbilanz der Datensätze unter `writes` und abgewiesene
Zielpfade einschließlich der Berichtsdatei unter `failedPaths`. Bei einem
Schreibkonflikt ist `ok` falsch.

Bei langen Antworten von `conflicts build` und `records rebuild` zeigt
die Kurzfassung die Schreibbilanz und die Zahl der Fehlerpfade unter
`failedCount`. Passt die Liste nicht in die Antwort, nennt `failedPathsReport`
den Bericht unter `conflicts/writes-<Prüfwert>.md`. Er enthält die Bilanz und
alle abgewiesenen relativen Pfade. Er enthält keine Notiztexte. Die Datei
bleibt bei der Archivrotation erhalten. Ist der Bericht selbst blockiert,
liefert der Befehl die vollständige Liste direkt als kompaktes JSON.
Die Prüfung der Liste erfordert keine erneute Ausführung.

PLUR1BUS legt Prüfwerte für neu erzeugte Dashboard-Blöcke, Konfliktberichte,
Linkvorschläge (`link-suggestions.md` und `.jsonl`), Wochenberichte samt Index,
`commands.md`, Datensätze, Projekt-Hubs und Wartungsaufgaben unter
`<baseDbPath>/.plur1bus-authority/generated/` ab. Beim Aktualisieren bleiben
eigene Ergänzungen außerhalb des belegten Blocks erhalten. Bei Datensätzen
prüft PLUR1BUS zusätzlich die selbst erzeugten YAML-Felder. Ein neuer
Memory-Verweis wird auch bei identischem Text übernommen. Eigene YAML-Felder
und Kommentare bleiben erhalten. Geänderte verwaltete Felder und Dateien
ohne Beleg führen zum Konflikt. Verschiebe diese Dateien bei
Bedarf an einen sicheren Ort, damit der nächste Lauf sie neu anlegen kann.

Dateien aus 7.29.3 oder älter haben noch keinen Beleg. Ist ihr erzeugter Block
unverändert, übernimmt PLUR1BUS sie beim nächsten Schreiben von selbst. Eigene
Felder und eigener Text bleiben erhalten. Werte in den Feldern, die PLUR1BUS
verwaltet, werden wie bisher durch die aktuellen ersetzt. Steht dort ein
Kommentar oder eine eigene Zeile, bleibt die Datei unberührt. Eigene Einträge
in einer verwalteten Liste wie `sourceRefs` zählen als Wert und werden ersetzt. Das Original liegt danach als Kopie
unter `<baseDbPath>/.plur1bus-authority/legacy-exports/<Vault-Prüfwert>/`, mit
demselben Pfad wie im Vault. `commands.md` hatte früher keine Prüfsumme und
wird ganz ersetzt, wenn Kopf und Titel passen und keine weitere Überschrift
folgt. Alte Aufgaben zu fehlenden Feldern übernimmt PLUR1BUS nur ohne eigenen
Text und ohne eigene Einträge im Kopf, weil es sie nach der Erledigung löscht.

Welche Dateien das betrifft, zeigt `/plur1bus obsidian doctor` unter
`warnings` mit dem Code `unverified_generated_files`. Nach dem Update von
7.29.3 oder älter sind das geänderte Dateien sowie früher erzeugte Bases und
`link-suggestions.jsonl`, die keine eigene Prüfsumme tragen. Verschiebe sie
aus dem Review-Ordner.
`commands.md` und die Dashboards legt der nächste automatische Lauf neu
an, für die übrigen nennt der Eintrag den Befehl. Bei Datensätzen hängt er vom Unterordner ab, etwa `provenance build` für `records/provenance/`. Für Hubs aus mehreren Dateien gilt `project-hub <Thema> --refresh`, für einfache Hub-Dateien `project-hub <Thema>`. Die Chat-Antwort kürzt lange Namenslisten und nennt unter `filesOmitted`, wie viele fehlen. `count` ist immer die volle Anzahl. `ok` wird durch fehlende
Belege nicht falsch. Bei Hubs, Erklärungen und Datensätzen erkennt der
Doctor fehlende Belege und geänderte Blöcke, aber keine geänderten
YAML-Felder. Ältere Wochenberichte listet er nicht.

Beim Aktualisieren eines Projekt-Hubs ersetzt PLUR1BUS nur den belegten
Block. Der gesamte YAML-Kopf bleibt erhalten, auch bei Windows-Zeilenenden,
Kommentaren und verschachtelten Eigenschaften. Das gilt auch für ältere Hubs
ohne Beleg, deren Block unverändert ist. Heißt der Ordner nach heutiger Regel
anders, etwa bei Leerzeichen im Thema, entsteht ein neuer Hub. Den alten
Ordner listet der Doctor. Bei Datensätzen, deren ID Leerzeichen oder
Sonderzeichen enthält, entsteht ebenso eine neue Datei. Die alte bleibt
liegen, ohne dass der Doctor sie nennt; sie kann gelöscht werden.
Für bestehende Graph-Blöcke muss genau eine passende Prüfsumme im
Startmarker stehen. Fehlt sie, bleibt der Block samt eigenen Einträgen erhalten.

Eine Aufgabe zu einem fehlenden Feld entfällt nur, wenn die zugehörige
Quelldatei eindeutig vorliegt, das Feld ausgefüllt ist und die gesamte
Aufgabendatei dem Beleg entspricht. Bei fehlender Quelle oder Änderungen
bleibt die Datei erhalten. Der Bericht zählt die zurückbehaltenen Aufgaben.

Kann PLUR1BUS eigene Dateien nicht lesen, nennt der Bericht ihre Anzahl. Sie
gelten nicht als gelöscht, und Verweise auf sie bleiben erhalten. Prüfe in dem
Fall die Dateirechte im Vault.

## Bei einem Vault-Wechsel

Neue Pakete sind an den kanonischen Vault-Pfad gebunden. Der Wechsel zu
einem anderen bestätigten Vault überträgt weder Pakete noch Aufgaben.
Auch `review refresh` und der Verfallsdienst beachten diese Grenze.
Bei älteren geschützten Paketen ohne Pfadbindung muss es für den Agenten
und Workspace genau eine Vault-Bestätigung geben. Sie muss zum aktuellen
Vault passen und beim Erstellen des Pakets bereits vorgelegen haben.
Bestätigst du denselben Vault erneut, bleibt der erste gültige
Bestätigungszeitpunkt erhalten. Kann PLUR1BUS den Nachweis wegen eines
Lesefehlers nicht prüfen, bricht es die Auswahl und Veröffentlichung ab.
Fehlt dieser Nachweis, bleibt das Paket unberührt. Mit
`/plur1bus review prepare` kannst du die aktuellen Quellen neu prüfen.

## Wenn die Vault-Anzeige fehlt

Eine Entscheidung gilt, sobald das geschützte Paket gespeichert ist.
Scheitert danach das Laden der nächsten Karte, bleibt die Bestätigung
erhalten. Mit `/plur1bus review show <Paket-ID>` siehst du den Stand.
Wenn das Schreiben der Anzeige scheitert, nennt die Antwort die Paket-ID.
Mit `/plur1bus review refresh <Paket-ID>` kannst du Markdown und JSON im
bestätigten Vault aktualisieren. Der Befehl benötigt Schreibzugriff auf
den Vault und führt keine Entscheidung erneut aus. Du kannst ihn auch
zwischen Freigabe und Übernahme verwenden. Die aktualisierte Checkliste
bietet die Sammelfreigabe nur für offene Vorschläge mit niedrigem Risiko an.
Bei Einzelentscheidungen nennt sie die ID oder verweist auf `review explain`.
Ein Übernahmebefehl erscheint erst bei vorliegenden Freigaben.
PLUR1BUS ersetzt nur Dateien, die einer bekannten erzeugten Fassung entsprechen. Verschiebe
eine selbst bearbeitete Datei an einen sicheren Ort, wenn PLUR1BUS die
Anzeige neu anlegen soll.

Für Pakete mit UUID verwenden `show` und `explain` ausschließlich den
geschützten Stand. Nur historische IDs im Format `rb-JJJJ-MM-TT-HHmm`
erlauben die Anzeige einer Vault-Kopie. Dafür müssen die Bestätigung des
Vaults sowie die Paket-, Agenten- und Workspace-Angaben passen. Diese
Ansicht gibt keine Übernahmeempfehlung.

## Fehlerbehebungen auch ohne Knöpfe

- Bei Aufgabenübersichten, Akten und erzeugten Linkdateien protokolliert die Bridge den geplanten Wechsel mit Prüfsummen unter .plur1bus-authority/generated. Nach einem Abbruch zwischen den Schreibvorgängen kann der nächste Export nur die belegte Zwischenfassung abschließen. Änderungen bleiben geschützt. Gleiche Blockkennungen bei Akte und Graph ergeben einen Konflikt. Die semantische Planung vergleicht kurze und kanonische Workspace-Kennungen. Widersprüchliche Paketfelder erzeugen keine Verknüpfung. Bei einem Platzhalter bleibt die nachgetragene YAML-Zusammenfassung sichtbar. Neue Exporte kennzeichnen einen ausdrücklich gesetzten Titel, der der ID entspricht. Titel und Zusammenfassungen dürfen auch die Zahl Null enthalten.

- Wenn globaler Vault und ausgewählter Workspace auf dasselbe Verzeichnis zeigen, berücksichtigt die Einrichtung die lokale Einstellung für .obsidian. Eine bestehende Bridge-Markierung bleibt beim Wechsel zwischen Kurzname und vollständiger Workspace-Kennung gültig. Auch der Doctor im Chat meldet belegte Pflichtordner. Die Folgeseite des Rückstands ist mit groß- und kleingeschriebener UUID erreichbar.

- Kartenanzahl, Detailansicht, Teilen und Vergessen schließen Termine aus. Das Werkzeug zum Vergessen liest nach ausgeschlossenen Treffern weiter. Beim Teilen bleibt die Quelle nach der Einbettung bis zum Ende der Kopie gesperrt. Korrekturen prüfen die Gültigkeit vor dem Einfügen erneut. Die Verdichtung wartet auf den letzten Bestandsabgleich der Bereinigung. Lesefehler beim Auffinden einer Agententabelle machen den Lauf unvollständig, andere Tabellen bleiben erreichbar. Überholte Fassungen belegen keine Graphplätze. Die Textsuche erkennt Zitate über Zeilengrenzen, Korrekturen trennen am letzten Pfeil, Datumsfilter lehnen unmögliche Kalendertage ab und wichtig akzeptiert das Dezimalkomma. Beim Zusammenführen bleiben Passivrollen mit „durch“, die Position von Verneinungen und vorzeichenbehaftete Divisoren erhalten.

- Bei der Einrichtung lassen sich widersprüchliche Empfänger oder Kanäle aktiver Aufträge nicht mehr durch das Standardziel des Kanals auflösen. Fehlt ein verwendbares Bestandsziel, bleibt der konfigurierte Standard möglich. Der Critical-Textversand kann bei Discord ein fehlendes Konto neben einem expliziten Konto ergänzen, wenn die Konfiguration denselben privaten Empfänger und dasselbe Konto ergibt. Private Modell- und Mergefragen erkennen auch die Schreibweise discord:user:42 beim Standardziel.

- Doctor und Morgenwartung lesen die fünf Pflichtfelder einer Paketansicht ohne nachgestellte YAML-Kommentare. Leerzeichen und leere Listen gelten als fehlende Werte. Für den Status eines geschützten Pakets bleibt der hinterlegte Stand maßgeblich.

- Beim Archivieren eines alten Spiegels kann die Bridge die vollständige Zusammenfassung aus dem zurückgenommenen Import prüfen. Der Graph unterscheidet Speicherkarte und Entscheidung am Zielpfad. Nach erneutem Einlesen kann ein Verweis auf eine gekürzte Aufgabenkennung über den unveränderten Export mit passender Originalkennung aufgelöst werden. Die Typen task und tasks funktionieren beim Export und erneuten Lesen auch ohne explizite ID. Ein Graphblock mit dem Präfix record- verdeckt keine manuelle Zusammenfassung. Linkvorschläge verwenden auch numerische Werte und die Überschrift einer exportierten Projektakte ohne Zusammenfassung.

- Vor dem Einrichten prüft die Bridge die Pflichtordner und ihre Eltern. Eine Datei oder ein symbolischer Link an dieser Stelle ergibt workspace_directory_conflict. Für .obsidian gilt die lokale Einstellung auch bei Auswahl über den Pfad. In einem bereits markierten Ordner ergänzt die Bridge nur fehlende Dateien. Eine bestehende Markierung allein belegt keine unveränderte Konfiguration. Review-Befehle gleichen die UUID unabhängig von der Großschreibung ab. Ältere Zeitstempelnamen behalten ihre Schreibweise.

- Die Textsuche für Korrekturen liest bei Bedarf über 200 Zeilen hinaus. Die Zeitliste und die Kartensuche lassen Termine aus. „Bis“ schließt den gesamten lokalen Tag ein. Beim Teilen gilt die Ablaufzeit auch nach der Einbettung und unmittelbar vor dem Einfügen. Abgelaufene Karten belegen keine Graphplätze. Beim Zusammenführen bleiben Verneinung, Modulo, Division mit Vorzeichen und Rollen im Passiv erhalten. Leerzeichen vor dem Prozentzeichen ändern den Betrag nicht. Die Bereinigung stimmt ihren letzten Bestandsabgleich mit der Klassifikation ab und zählt keine Termine. Bei Lesefehlern bleibt die gemessene Größe unbekannt. Eine erforderliche fehlgeschlagene Messung oder ein fehlgeschlagener Bericht kennzeichnet den Lauf als unvollständig.

- Bei neuen Telegram-Aufträgen entspricht eine positive Chatnummer einem direkten Ziel. Wenn nur ein Teil gleich adressierter Aufträge das Konto nennt, prüft der Planer die Konfiguration. Kanal, Empfänger, Thread und aufgelöstes Konto müssen übereinstimmen. Ein in der Telegram-Adresse genanntes Thema zählt wie dieselbe Nummer in `threadId`. Der Gruppenfilter erkennt gespeicherte Supergruppen auch ohne Angabe von `chatType`. Auch bei Reflexionen kann ein fehlendes Konto für denselben Empfänger aus der Konfiguration folgen.

- Ein Wechsel der Graphblock-ID ändert den Dublettenvergleich nicht. Er lässt intakte Graphblöcke auch mit früheren Kennungen in der Vergleichskopie aus. Bei deaktivierter Neuanlage kann der Soul-Patch eine bereits vorhandene leere SOUL.md oder SOUL.MD ergänzen. Fehlende Paketfelder erscheinen auch bei älteren Meldungen in der Sprache des Chats. Der Markdown-Bericht bleibt englisch.

- Alte Workspace-Namen mit führender Raute werden nur bei belegbarer Zuordnung übernommen. Semantische Links wählen bei Namensgleichheit den eindeutigen Erinnerungsspiegel vor einer Akte. Aufgaben mit dem Typfeld plur1bus_type behalten beim Export ihre Ersatzkennung. Bei abweichender Exportkennung wird für die Graphanzeige ein zusätzlicher Nachweis an den vollständigen Schreibbeleg gebunden. Er entsteht beim nächsten erfolgreichen regulären Export. Eindeutig reguläre Aufgaben zählen auch bei ähnlichem Dateinamen nicht zur Pflichtfeldwartung. Einfache Blocklisteneinträge dürfen Klammern im Namen enthalten. Leere YAML-Listen ersetzen weder Kennungen noch Pflichtfelder. Linkvorschläge und Graphbeschriftungen verwenden bei leerem Titel die Zusammenfassung.

- Die Übernahme einer unveränderten Anzeige aus 7.29.3 prüft auch den damaligen Wortlaut der Warnung bei einem geänderten Block. Die aktuelle Warnung bleibt erhalten. Ohne deklarierte ID oder Agentenbindung kann das Label des Spiegels den eindeutig bestätigten Besitzer des globalen Vaults auswählen, wenn beide Pfade dasselbe Verzeichnis bezeichnen.

- Unmittelbar vor der Archivierung prüft die Bereinigung die Auswahl erneut. Änderungen und Löschungen desselben Agenten im Gateway warten während dieser letzten Prüfung und des Schreibens. Bei fremder Revision oder inzwischen erreichter Ablaufzeit wartet der Mengenlauf auf eine neue Auswahl. Abgelaufene Karten zählen beim Mengenlimit und bei der Bearbeitungssuche nicht mit. Stärke und Größe werden separat geprüft. Beim Teilen gilt ein leerer Altstatus wie beim Lesen als aktiv. Der Textvergleich berücksichtigt Großschreibung in zugewiesenen absoluten Pfaden, logische Negation, beide Summanden und den Wechsel ins Passiv bei gemeinsamen Namen. Leerzeichen vor einem geklammerten Divisor sind unerheblich. Die Tagesanzeige folgt der lokalen Zeitgrenze. Termine erscheinen in der konfigurierten Zeitzone. Bestätigung und Telegram-Wiederholung berücksichtigen eine verspätete Bestätigung genau einer geänderten Zeile.

- Bei Telegram zählen ein explizites und ein eindeutig ergänzbares Konto für denselben Empfänger als ein Ziel. Ebenso dürfen eine direkte und eine allgemeine Bindung dasselbe Konto bestätigen. Abweichende Konten oder Empfänger bleiben ein Konflikt. Bei fehlendem Botkonto nennt der Textplan die ID des betroffenen Auftrags. Critical gleicht vollständige UUIDs unabhängig von der Großschreibung ab. Nach einer eindeutigen Absage versucht die Reflexion bei einem Schreibfehler einmal erneut, den Tagesplatz freizugeben.

- Die Dublettensuche lässt intakte Graphblöcke aus dem Textvergleich heraus. Für Widersprüche zählt die erste gefüllte Aussage. Nach Entfernen der letzten Akte aktualisiert der Dienst vorhandene belegte Dashboards. Ein Risikofeld mit bloßen Leerzeichen bleibt offen. Der Projekt-Hub berücksichtigt vollständige Wörter wie „pending“, keine Teiltreffer in „spending“. Der Soul-Patch verwendet im Workspace `SOUL.md` oder die vorhandene ältere Schreibweise `SOUL.MD`. Bei beiden Dateien meldet er einen Konflikt. Windows-Zeilenenden allein lösen keine Änderung aus.

- Eine führende Raute in einer alten Memory-ID lässt sich mit eindeutigem Kopf, passendem Dateinamen und vollständigem Nachweis wiederherstellen. Der Wissensgraph schützt ungeklärte Verweise und liest Kommas in einfachen YAML-Blockeinträgen als Teil der ID. Bei gleichen IDs führen `memoryIds` zum Spiegel und `sourceRefs` zur Akte. Die Ersatzkennung für Aufgaben ohne ID oder Agentenfeld entsteht vor der Agentenzuordnung. Auch bei einem Namen wie `missing-risk-assessment` erhalten nachweislich regulär exportierte Aufgaben Graphlinks. Pflichtfeldaufgaben und unklare Fälle bleiben geschützt.

- Bei einer Anzeige ohne gespeicherte Prüfwerte vergleicht der Dienst auch das frühere Markdown aus 7.29.3 mit der exakten JSON-Begleitdatei. Lassen sich beide nicht vollständig aus dem geschützten Zustand nachbilden, bleiben die vorhandenen Dateien erhalten. Verschiebe sie bei Bedarf an einen sicheren Ort und rufe `/plur1bus review refresh <Paket-ID>` auf. Ein ausdrücklich benannter Agent ist beim Verfall über seine bestätigte Host-ID auswählbar, auch wenn der Spiegel eine andere ID hat. Das Label des Spiegels gilt nur für die zugehörige Partition. Bei einem abgeleiteten Agentenfeld erscheint die Verzeichniskennung nur als kurzer Prüfwert im Protokoll.

- Die Bereinigung greift bei Überschreiten von `gc.maxDbSizeMb` nur ein, wenn auch die geschätzte Größe der sammelbaren Karten darüber liegt. Die Schätzung zählt UTF-8-Bytes der gelesenen Kartenfelder und vier Bytes je Vektordimension. Der Bericht weist die physische Überschreitung mit `physicalOverLimit` und dann die Schätzung mit `collectableSizeMb` aus. Ein Statuswechsel gibt keinen Plattenplatz frei. Beim Mengenlimit gehen überholte Fassungen vor. Ändert sich die Tabellenrevision durch einen anderen Schreiber, wartet die Bereinigung nach Menge oder Größe bis zum nächsten Lauf. Die Mindeststärke bleibt ein eigener Grund. Die Bestandsanzeige zählt auch aktive Altzeilen mit leerem Status. Bei der Terminerkennung gilt jede Modellantwort einzeln. Nur beim Ausfall der eingehenden Nachricht greift dort der Parser. Ein verspätet bestätigter Eintrag weckt den Terminversand. Beim Zusammenführen bleiben Rollenfolgen und Potenzen erhalten. Leerzeichen um eine Division in einer Gleichung ändern die Aussage nicht.

- Für ein privates Discord-Ziel gelten etwa `discord:user:7`, `user:7` und `<@7>` als gleichwertig. Bei der Einzelplanung bestimmt die Reihenfolge aller Agenten im Workspace den Zeitversatz. Scheitert eine Reservierung vor dem Versand, gibt der Dienst bereits belegte Plätze wieder frei. Er versucht eine fehlgeschlagene Rückbuchung einmal erneut und bearbeitet auch bei bleibendem Fehler die übrigen Plätze. Bei ungewissem Versand bleibt der Platz belegt.

- Der Integrationstest zur Stichwortsuche steuert die Fristen mit einer Testuhr. Er prüft für den automatischen Recall mit und ohne Neo den vollständigen Kontext und den gemeldeten Grund für den Rückfall. Das Zeitbudget im Betrieb bleibt unverändert.

- Dateiname und Nachweis der Konfliktakte berücksichtigen die vollständige Kennung. Ältere Akten ohne eindeutigen Nachweis bleiben erhalten. Bei einer leeren Zusammenfassung in handgeschriebenen Akten prüft die Dublettensuche die nächste vorhandene Aussage oder den normalen Text. Mehrdeutige verwaltete Altakten bleiben ausgenommen. Trägt man nur die bisher fehlende ID nach, verwendet die Wartung eine nachweislich unveränderte Aufgabe für denselben Pfad und dasselbe offene Feld weiter.

- Der Graphschreiber lässt die vom Wartungsdienst verwalteten Pflichtfeldaufgaben zum Schutz ihres vollständigen Dateinachweises aus. Die Bridge und die semantische Verknüpfung verwenden passende Zusammenfassungen der Quelle auch für normale IDs mit einem alten Workspace-Namen wie „Atlas #2“. Ist eine wörtliche alte Memory-ID ungeklärt, meldet der KNOWLEDGE-Aufbau einen Konflikt und erhält vorhandene Links. Für Aufgaben ohne ID verwendet der Index denselben Ersatznamen wie der Export. Fehlen Titel und Zusammenfassung, zeigt die Übersicht auch die Kennung 0 oder die alternative ID.

- Der Verfallsdienst zählt technische Fehler beim Auflösen eines Aufgabenpfads auch nach einem Wechsel des Review-Ordners. Teilen sich bestätigte Vaults dasselbe Paketverzeichnis, zählt eine unlesbare Datei einmal. Der Dienst prüft die übrigen Pakete weiter für jeden Vault.

- Die Bereinigung ermittelt Tabellen und Größen am aktiven Speicherort. Alle Termine bleiben in der Terminverwaltung. Vor der Archivierung prüft der Dienst unter Sperre die Mindeststärke oder die unveränderten Rangwerte. Er protokolliert Absicht und Ergebnis je Karte im betroffenen Agenten-Workspace, ersatzweise unter dem Basispfad. Ohne ersten Audit-Eintrag erfolgt keine Archivierung. Ein Schreib- oder Lesefehler führt zu einem unvollständigen Job. Nach Zeitablauf bleibt die bestätigte Teilbilanz sichtbar. Bei der Themensuche zählen nur sichtbare, aktive und unterschiedliche Treffer. Verschiedene Abstände um ein Minus in einer Formel und die Großschreibung des englischen Artikels „a“ bei gleicher Wortfolge erzeugen keine zweite Karte.

- Die Einrichtung akzeptiert bei einem einzigen Discord-Standardkonto auch die Bindung ohne eigenes Kontofeld. Private Nutzererwähnungen wie `<@7>` oder `<@!7>` werden als Nutzerziel behandelt. Bei einem fehlenden Ziel zeigt der Einrichtungsbefehl die Auftrags-ID. Nach sicher ausgebliebenem Versand versucht der Dienst die Rückbuchung des Wochenbudgets bei Schreibfehlern einmal erneut und gibt den Tagesplatz auch bei dauerhaftem Fehler frei. Die Versuchspause bleibt erhalten.

- Bei ähnlich geschriebenen Kennungen trennt die Wartung die Aufgaben für fehlende Pflichtfelder. Alte Aufgaben werden nur mit passendem Nachweis für Inhalt, Quelle und Aufgabe entfernt. Fristwarnungen für aktive Entscheidungen und ausstehende Genehmigungen erhalten unterscheidbare Namen und Belege. Unklare Altdateien bleiben erhalten. Neue verwaltete Akten vermerken bei eingebetteter Belegliste die Länge der Zusammenfassung. Apostrophe und Prozentzeichen im Inneren eines Quellpfads bleiben erhalten, Kommentare hinter Schlagwörtern entfallen. Fehlt eine Agentenangabe samt Herkunft, verwendet der Export den aufrufenden Agenten.

- Bei Aufgaben gilt die erste verwendbare Kennung aus `id` und `plur1bus_id`, einschließlich der Zahl 0. Ohne Kennung bleibt der aus den Daten erzeugte Name erhalten. Der Index sucht den Spiegel unter demselben Namen wie der Export. Bei alten Spiegeln mit einer Raute in der ID kann die vollständige Zusammenfassung aus der zugehörigen Quelle den Herkunftsnachweis ergänzen. Fehlt dieser Nachweis, wird keine verkürzte Kennung für den Vektorabgleich verwendet. Die Ergänzung des Agenten erkennt auch zweifelsfrei belegte alte Workspace-Namen wie „Atlas #2“.

- Bei einem Spiegel ohne Agent und ohne Workspace-ID vergleicht der Dienst auch das tatsächliche Host-Verzeichnis mit dem Spiegelpfad. Am globalen Ziel muss der Besitzer eindeutig bestätigt sein. Beim Verfall zählt jedes Paket mit einem Lese- oder Schreibfehler einmal. Ein belegtes Paket und ein inhaltlicher Konflikt bleiben bis zur Klärung offen.

- Termine durchlaufen ausschließlich die Terminverwaltung. Auch nach vielen Stornos findet die Dublettenprüfung den aktiven Termin. Die Zeitliste liest bei verdeckten oder doppelten Einträgen weiter. „Gestern“ folgt dem lokalen Kalender auch bei Zeitumstellungen. Abgeschlossene Monate enden vor Mitternacht des Folgemonats. Ein leerer Altstatus gilt auch in Listen und im Graphen als aktiv. Bei einer Erfassung zählt je ungerichteter Beziehung die stärkste Beobachtung. Die Textprüfung erhält Vorzeichen in Formeln und Kennungen wie „Werk A“. Klammern im Begleittext zu C++ ändern die Bedeutung allein noch nicht.

- Antworten wie „Beide annehmen“ und „reject both“ entscheiden nur genau zwei verschiedene Karten im Zitat. „Alle“ gilt weiterhin für die ganze Auswahl. Für neu angelegte Critical- und Nachgedanken-Aufträge kann die Einrichtung ein aktives privates Discord-Ziel übernehmen, wenn Konto, Agentenbindung und Empfänger eindeutig zusammenpassen. Aufträge ohne Ziel erscheinen mit ihrer ID unter `missingDelivery`. Bei einer konfigurierten Bridge genügt der Standardwert für `enabled`, damit die Einrichtung alte Review-Pfade auch ohne andere Pflichtaufträge prüft.

- Bei ausgeschalteter Speicherung ist die Morgen-Review eine reine Vorschau, auch bei aktivierter Automatik. Die Linkprüfung verwendet für Dateien ohne ID den Pfad und trennt die Aufgaben für fehlende Kennungen und defekte Links. Herkunftsberichte erhalten bei vereinfachten Dateinamen einen Hash der Quellkennung und einen Schreibbeleg für die Originalkennung. Unklare Altdateien bleiben bei einem Schreibkonflikt erhalten.

- Die Aufgabenakten verwenden bei vereinfachten Dateinamen einen Hash der ursprünglichen ID. Eine alte Akte ohne eindeutigen Nachweis dieser ID bleibt bei einem Konflikt erhalten. Für die Übernahme einer alten Aufgabenübersicht müssen Markdown und JSONL im früheren Ausgabeformat übereinstimmen. Verweise wie 42 und „42“ erscheinen nur einmal, „0042“ bleibt getrennt. Bei unveränderten alten Spiegeln darf „ #2“ zur Kennung gehören. Bei Projektangaben in YAML bleiben Kommentare außen vor. Mehrere vollständige Evidence-Abschnitte in einer Altakte führen zu einer leeren Zusammenfassung in Index und Erklärung.

- Liegt der Spiegel eines Workspace ohne festen Agenten in einem anderen Ordner als der globale Vault, muss die Bestätigung für den Verfall weiterhin eindeutig sein. Ein fehlgeschlagener Belegabruf lässt das betroffene Paket offen und erhöht den Fehlerzähler. Ein gelesener Beleg mit ausstehender Reparatur oder einem Konflikt lässt das Paket ebenfalls offen und zählt als erfolgreicher Abruf.

- Die Klassifizierung prüft vor der Reservierung nach, welche Karten noch offen sind. Zurückgegebene Tagesplätze sind bereits im laufenden Auftrag verfügbar. Bei spät eingestuften Karten gelten die vollen 24 Stunden ab Einstufung. Ein separater Zeitbeleg lässt Erfassungszeit und Importdaten unverändert. Die Dublettenprüfung beachtet auch Klammern und wiederholt genannte Namen. Leerraum bei numerischer Division in einer Formel bleibt unerheblich.

- Bei zitierten Critical-Nachrichten zählen nur eindeutige Kurzantworten wie „Übernehmen“, „Bitte alle akzeptieren“ oder „nicht hervorheben“. Fragen, sonstige Verneinungen und widersprüchliche Verben entscheiden keine Karte. Beim Klick bleibt die zur Kennung passende ursprüngliche Kurzreferenz sichtbar. Fehlt der Kartentext, ergänzt die Bestätigung den fünfstelligen Kurzverweis um die kompakte Kartenkennung.

- Für vereinfachte oder gekürzte Namen ergänzt der Export von Projektübersichten, Erklärungen und Wirkungsberichten einen Hash der ursprünglichen Kennung. Der Schreibbeleg enthält jetzt die Zuordnung zum Original. Bestehende Berichte ohne eindeutigen Beleg bleiben erhalten und können einen Schreibkonflikt melden. Die Abend-Review warnt, wenn das Vorschlagslimit der Dublettensuche weitere Vergleiche verhindert.

- Der Export setzt mehrdeutige Agenten- und Workspace-Kennungen in Anführungszeichen. Bei alten Spiegeln akzeptiert er beide Schreibweisen nur mit vollständigem Nachweis des bisherigen Inhalts. Aufgaben übernehmen die Verweise aus beiden Feldnamen. Für ältere Übersichten muss die frühere Darstellung zur zugehörigen JSONL-Datei passen. Zwischenüberschriften im Beleg liefern keine Schlagwörter für die Zusammenfassung.

- Teilt ein Spiegel ohne Agentenangabe seinen Ordner mit dem globalen Vault, prüft der Dashboard-Dienst die Zuordnung für seine Workspace-ID auch nach dem Lesen der Schreibbelege erneut. Ausdrücklich eingetragene Agenten und Workspaces können im selben Ordner unabhängig davon ihre fälligen Pakete abschließen.

- Auch bei hoher Wortüberschneidung bleiben vertauschte Beteiligte und unterschiedliche Rechenregeln getrennt. Der Klassifizierer stellt eine aufgeteilte Nachricht an der 500er-Grenze vollständig zurück. Die Speicherfrist gilt auch für die Liste offener Critical-Karten und ihre Entscheidungen.

- Critical-Karten tragen eine dauerhafte Kennung. Alte Knöpfe und Zitate ohne diese Kennung bleiben wirkungslos. Für eine manuelle Entscheidung bitte die aktuelle Liste aufrufen. Das Tageslimit wird nach der Einstufung gebucht. Der Gateway gibt nur Plätze für nachweislich ungesendete Karten frei.

- Der Test für einen nicht antwortenden Reranker prüft das konfigurierte Abbruchsignal und den Rückfall auf die ursprüngliche Trefferliste. Die Zeitvorgaben im Betrieb bleiben unverändert.

- memory explain und impact analyze verwenden die gesamte Kennung aus allen Positionsargumenten. Die Dublettensuche liest auch den Teil einer Zusammenfassung hinter einer eigenen Evidence-Überschrift. Bei langen Befehlsantworten zeigt die Wartung die Zahl der Feststellungen und die Bereinigung, die Dublettensuche die Zahl der Paare und den Umfang der Prüfung. Die Abendprüfung verarbeitet weiterhin die vollständigen Listen.

- Auch die Kennungen null, false und 0 kennzeichnen zusammen mit Scope oder Prüfsumme einen alten Spiegel. Die Prüfung unterscheidet untrusted von trusted, neue Aufgabenvorschauen vereinheitlichen untrusted und obsidian_untrusted vor dem Erstellen der Prüfsumme. Der Wissensgraph liest flache Quellenlisten auch in der Folgezeile. Pfade mit Leerzeichen und Klammern bleiben erhalten. Eindeutige Quellenpfade und IDs derselben Akte ergeben einen Link. YAML-Kommentare außerhalb von Anführungszeichen ändern die Aussage einer Akte nicht.

- Ohne globalen Vault ermittelt der Dienst alle Spiegel ohne Agentenfeld vor der ersten Host-Zuordnung. Landet ein benannter Agent in einem solchen Ordner, prüft der Dienst den eindeutigen Besitzer auch nach der asynchronen Belegprüfung. Ausdrücklich für diesen Pfad konfigurierte Paare aus Agent und Workspace bleiben zugeordnet.

- Ein abgeschlossener Import kann nach einem Generationswechsel über dieselbe aktive, zugängliche Karte und ihren Beleg bestätigt werden. Offene Vorgänge bleiben an die bisherige Generation gebunden. Für KNOWLEDGE gilt die aktuelle Freigabe. Der Klassifizierer überspringt abgelaufene Karten vor dem Modellaufruf und reserviert jeden Push unter Sperre. Ein gescheiterter Direktversand gibt den Platz frei. Scheitern alle Schreibversuche, meldet der Cron einen Fehler. Die Dublettenprüfung unterscheidet in Backticks gesetzte Bezeichner. Eine Synthese darf die übereinstimmende Reihenfolge zweier Namen nicht umkehren.

- Critical Push sendet ausstehende Texte direkt über den Kanaladapter. Die Cron-Ausgabe bleibt still. Liste und Sammelentscheidung erfassen bis zu 500 sichtbare Karten, einzelne Referenzen alle sichtbaren offenen Karten. Fehler beim Lesen oder Schreiben lassen die Knöpfe stehen. Einfache Cron-Aufrufe erkennen Paketpfade mit @ und +. Nachgedanken prüfen bei fehlender Nachrichten-ID Position und Fingerabdruck, berücksichtigen weitere Sitzungen nach einem Lesefehler und wiederholen die Sperranfrage bei belegtem Zustand einmal für Aktivität und Freigabe.

- Bei langen Antworten von `links suggest` stehen die Anzahl der Vorschläge und die vollständige Schreibbilanz im Chat. Für Einzelbefunde zählt der Agent der Akte, ersatzweise der Aufrufer. Bei unterschiedlichen Zuständigkeiten führt der Wochenbericht gemeinsame Befunde unter `unknown`. Das gilt auch bei mehrfach vorhandenen IDs. Der Konfliktbericht prüft Assistentenherkunft und Vertrauensstufe unabhängig und unterscheidet `untrusted` von `trusted`. Für die Projektchronik gehen beide Schreibweisen des Aktualisierungsdatums dem Erstellungsdatum vor.

- Ein bereits vollständiges HTML-Tag mit Kommentar im Attribut zählt bei der Belegwahl als Formatierung. Kommentierte Typangaben schließen verschobene Löschvermerke weiter aus. Der Abgleich alter Spiegel berücksichtigt beide vom Ergänzungswerkzeug geschriebenen Reihenfolgen von Agent und Workspace und prüft die ganze Datei. Kurzlisten dürfen unter dem Verweisfeld beginnen. Kommentare nach Herkunft oder Vertrauensstufe erzeugen keinen Konflikt. Beim Kürzen von Graphlinks bleiben Zeichenpaare erhalten.

- Für konfigurierte Spiegel ohne Agentenangabe prüft der Verfallsdienst den eindeutig bestätigten Besitzer auch nach dem Lesen ausstehender Belege. Die zusätzliche Suche über Host-Verzeichnisse überspringt dieselben physischen Pfade. Das gilt auch bei gleichrangigen Einträgen.

- Eine unterbrochene Korrektur lässt sich mit derselben belegten Änderung abschließen. Bis dahin bleiben beide Versionen von der Einzelentscheidung und dem automatischen Ablauf ausgenommen. Bei einem bereits klassifizierten Merge-Ersatz und noch vorhandenem Original erhält die Einzelablehnung beide Zeilen. Klassifikationsläufe prüfen vor dem Schreiben die gesamte Gruppe erneut. Fehler beim Lesen gelten weder für die Klassifikation noch für den Ablauf als leerer Bestand. Rollen, Nutzung und Vorlieben bleiben unterscheidbar. Neue Zahlen in einer Synthese verhindern die Übernahme.

- Die Gesamtplanung prüft veraltete generierte Review-Pfade aller gebundenen Agenten. Workspace-Aufträge wie die Persona bleiben beim Vertreter. Critical, der Verfall unbeantworteter Critical-Karten und Nachgedanken laufen pro gebundenem Agenten. Die Planung liest vollständig zitierte Argumente und den über Node gestarteten Host-Unterbefehl. Bei Nachgedanken kann eine weitere fällige Sitzung zum Zug kommen, wenn der erste Verlauf leer oder bereits ausgewertet ist. Bei eindeutigem Nichtversand wird das Versandbudget freigegeben, auch wenn schon die Reservierung scheitert. Modellversuch und Wiederholungspause zählen weiter. Ein ungewisser Versand wird weiterhin nicht wiederholt.

- Eine widersprüchliche Paketkennung zählt in Auswirkungsanalyse und Einzelerklärung nicht als Bezug. Andere ausdrückliche Verweise bleiben gültig. Für Herkunft und Auswirkungen zählt zuerst der Agent der Akte, ersatzweise der aufrufende Agent. Das Dashboard liest auch `agent_id` und `updated_at`. Der Befehl `review snooze` setzt den Entscheidungszeitpunkt und prüft die Frist der Antwort mit derselben Uhr. Die Gültigkeit zugestellter Karten bleibt davon unabhängig.

- Die Belegauswahl prüft die Abschnitte vor und nach einem Kommentar getrennt. Bei Altspiegeln berücksichtigt der vollständige Vergleich auch das UTF-8-Ersatzzeichen am alten Titellimit. Neue Titel enden vor einem geteilten Zeichen. Flache YAML-Kurzlisten können über mehrere Zeilen laufen und Leerzeichen im Pfad enthalten. Bei unlesbaren Entscheidungsverweisen bleiben davon abhängige Rückverweise erhalten. Abgesetzte Kommentare hinter Kennungen, Status und Agentenangaben ändern die Zuordnung nicht.

- Ohne globalen Vault ermittelt der Verfallsdienst auch Host-Agenten ohne eigenen Workspace-Eintrag, einschließlich des impliziten Standardagenten. Pro Agent gelten dieselbe Ordnerwahl wie im Chat, die genaue Vault-Bestätigung, die Filter und die Berechtigung `review_expire`. Die Ermittlung legt keine Spiegel an und schreibt keine Erinnerungen.

- Bei einem abgeschlossenen Import auf derselben Speicherroute kann der ursprüngliche Beleg eine inzwischen klassifizierte Karte als Duplikat bestätigen. Für Merges gilt das erst nach dem Löschen des Originals mit passendem Nachweis. Die aktuelle Freigabe entscheidet weiterhin über KNOWLEDGE. Solange bei einer Korrektur beide Versionen aktiv sind, wartet die Klassifikation. Ein Wechsel des gemeinsamen Pronomens im erzeugten Merge-Text verhindert die Zusammenführung. Nach einem vorübergehenden Protokollfehler enthält die wiederholte Stornoantwort dieselbe Warnung vor laufendem Versand.

- Einfache Shell-Aufrufe erkennen dieselben Node-Programmnamen wie direkte Aufrufe. Bei einem relativen Skriptpfad kann die Planung den installierten Runner über ein absolutes `payload.cwd` und den tatsächlichen Dateipfad erkennen. Eigene Aufträge bleiben manuell gepflegt. Setzt die Persona-Planung wegen eines Vertreterwechsels aus, reserviert sie auch den alten Wochentermin des Vertreters für die gesamte Planung.

- Bei `memory explain <id> --deep` zählt ein Schreibfehler der Erklärung selbst zu den abgewiesenen Pfaden. Bei langen Fehlerlisten verweist `failedPathsReport` auf die vollständige Liste. Herkunftsakten verwenden die erste gültige Kennung aus `agentId` und `agent_id`. Für die Fristprüfung gelten auch `stale_after` und `created_at`. Die Prüfung der Pflichtfelder liest weiterhin den unveränderten Dateikopf.

- Beim Abgleich älterer Spiegel prüft der Schreiber auch die aktuelle vollständige Zusammenfassung zum alten Text. Ein unpassender Prüfwert bleibt ein Konflikt. In Akten unterstützen Verweisfelder flache YAML-Kurzlisten und bewahren die Text-IDs `true`, `false` und `null`. Eine fehlerhafte Kurzliste verhindert das Überschreiben des Graphblocks in dieser Datei. Abgesetzte Kommentare gehören nicht zur Paketkennung.

- Bei einem ausdrücklich benannten Agenten ohne eigenen Spiegelpfad prüft der Verfallsdienst auch ohne globalen Vault das vom Host gelieferte Verzeichnis. Workspace-Filter, Bestätigung und die Berechtigung `review_expire` gelten weiter. Daraus entsteht kein zusätzlicher Spiegel.

- Für einfache Einfügungen kann der ursprüngliche Beleg auch nach einer Klassifikation geprüft werden. Der aktuelle Typ bleibt bestehen, die Übernahme ins Wissen setzt weiterhin die heutige Eignung voraus. Für Merge-Originale bleibt der Abgleich unverändert. Das Abrufjournal prüft Abbrüche bis zum Schreiben. Die Duplikatprüfung beachtet Hostnamen und Personalpronomen. Eine Stornierung weist auch bei laufendem externem Versand auf mögliche Zustellung hin.

- Eindeutige Node-Optionen wie `--no-warnings` vor dem Runner sind für die Termin- und Zielprüfung zulässig. Solche angepassten Aufträge bleiben manuell zu prüfen. Sind bei fester Vorgabe alle regulären Abstände belegt, sucht die Einrichtung ab dem errechneten Termin minutenweise weiter. Ist keine Minute frei, unterbleiben Anlage oder Verschiebung. Das Setup meldet `scheduleConflict` mit Agent und vorhandener Job-ID.

- Konfliktberichte lesen `memory_ids` und `memoryIds` zusammen. Herkunfts- und Auswirkungsakten berücksichtigen zusätzlich `source_refs` und `sourceRefs` und führen jeden Verweis einmal auf. Herkunftsangaben enthalten nur eindeutige Paketkennungen. Lange Antworten auf `impact analyze` nennen das Ziel, die Zahl erfolgreicher Ausgaben und die Fehlerpfade oder deren Bericht unter `failedPathsReport`.

- Bei Altspiegeln prüft der Schreiber den ursprünglichen Inhalt einschließlich der Zeilenenden sowie den Graphblock getrennt. Für Verweise auf verwandte Review-Akten muss die Paketkennung über `reviewBundleId` und `review_bundle_id` eindeutig sein. Verweislisten dürfen in Spalte eins beginnen. In `source_memories` ist nach einer Kurzliste ein durch Leerraum getrennter Kommentar erlaubt.

- Ist nur noch eine blockierte Altfreigabe übrig, verweist der Rückstand auf `review show <Paket-ID>`. Der Eintrag zählt weder als neuer Vorschlag noch als ausführbare Freigabe.

- Vor dem Telegram-Versand prüft der Dienst die Reservierung samt Versuchsnummer und Zeitpunkt erneut. Eine Stornierung während des Adapterladens verhindert die Zustellung. Nach Freigabe des Transports kann die Nachricht noch eintreffen. Die Tagespflege wartet bei Abbruch auf begonnene Zugriffe und prüft das Signal auch im Einzelmodus vor der Änderung. Die Duplikatprüfung unterscheidet etwa „bei Berlin“ von „in Berlin“ und „works for“ von „works with“. Die Zusammenführung darf aus einer früheren Zuständigkeit keine gegenwärtige machen und aus einer Nutzung keine Vorliebe.

- Die Zielprüfung berücksichtigt auch absolute Dateilinks auf den installierten Runner, unabhängig vom Linknamen. Zusatzargumente eines eindeutig zuordenbaren Konsolidierungsaufrufs lösen eine manuelle Prüfung aus. Bei der Staffelung bleiben Minuten und Stunden aus Listen, Bereichen und Intervallen belegt. Für Nachgedanken prüft der Lauf nach einer archivierten Sitzung die nächste fällige Sitzung des Agenten.

- Im Quellenblatt einer Projektübersicht werden Verweise aus `source_refs` und `sourceRefs` derselben Akte zusammengeführt. Der Wochenbericht zählt fehlende und leere Agentenkennungen gemeinsam unter `unknown`.

- Ein vollständiger HTML-Tag vor einem Kommentar kann über mehrere Zeilen reichen, ohne zum Zitat zu werden. Neue Spiegel verwenden LF auch bei eingefügtem Text mit CRLF. Beim Prüfen früherer Dateien berücksichtigt PLUR1BUS außerdem einen ursprünglich mit CRLF gespeicherten Text unter einem LF-Kopf. Bei älteren Nachtspiegeln dürfen nur Standardangaben zu Agent und Workspace fehlen. Abweichende Zuordnungen bleiben ein Konflikt. In den Verweislisten von Akten bleibt eine Raute in Anführungszeichen Teil der Kennung. Kommentare hinter einer Kennung beeinflussen die Zuordnung nicht. Graphlinks berücksichtigen auch `memory_ids` und `source_refs`.

- Die Review schreibt eine Aufgabe nach einem Wechsel des Ausgabeordners erst, wenn derselbe Ordner bei der Duplikatprüfung auffindbar ist. Bei einer Störung bleibt die Freigabe bestehen. Nach Behebung der Störung setzt `review apply` die Übernahme fort.

- Bei einem Abbruch vor dem ersten Aufruf des Telegram-Transports gibt der Dienst den Hinweis wieder frei. Bleibt das Ergebnis nach Aufruf des Transports unklar, bleibt der Hinweis reserviert. Das gilt auch, wenn Telegram nur den ersten Teil einer langen Nachricht angenommen hat. Lehnt Telegram die Nachricht eindeutig ab, sind weitere Versuche erlaubt. Bei der Tagespflege verhindert ein Abbruch auch nach der zweiten Tabellenabfrage den Beginn des nächsten Teilupdates. Enthalten zwei Texte Vergangenheit und Gegenwart oder Nutzung und Vorliebe, vergleicht die Duplikatprüfung die Zuordnung zu den einzelnen Aussagen. Eine Zusammenführung muss beide Zuordnungen erhalten.

- Ein Dateilink auf den ausgelieferten Runner belegt auch unter anderem Namen den Termin. Bei der Umstellung wöchentlicher Persona-Aufträge auf tägliche Termine gilt die übernommene Zeitzone schon bei der Platzsuche. Bei einem Vertreterwechsel erscheint die bisherige Auftrags-ID im Startbericht unter `manualCheck`, auch wenn keine Einrichtung aussteht. Für Nachgedanken prüft der Vertreter nur seine eigenen Sitzungen. Andere Agenten benötigen für ihre Sitzungen einen eigenen Auftrag. Sperre und Tagesbudget bleiben je Workspace gemeinsam.

- Die Projektübersicht berücksichtigt die Kennungen im Beleg gespeicherter Paaranalysen auch ohne zugehörigen Quellpfad. Die Abendprüfung zählt unveränderte Pflichtfeldaufgaben mit, solange das Feld noch fehlt. Im Wochenindex ergänzt der nächste erfolgreiche Aufbau fehlende Links auf nachweislich erzeugte Wochenberichte.

- Der Nachtlauf schreibt für jede geprüfte geeignete Erinnerung eine Notiz. Reichen Suchbudget oder Zeit nicht für alle, folgen die übrigen in den nächsten Nächten. Unveränderte Einträge verbrauchen kein Suchbudget. Bei alten Spiegeln prüft der Schreiber den bisherigen Text mit Metadaten und den abschließenden Graphblock getrennt. Nur bei exakter Übereinstimmung bleibt der Anhang beim Aktualisieren erhalten. Ein Wechsel zu CRLF allein verhindert die Aktualisierung eines belegten Spiegels nicht. In `source_memories` dürfen hinter Einträgen einer YAML-Blockliste Kommentare stehen. Rauten in Anführungszeichen bleiben Teil der ID. Die Zitatsuche überspringt auch HTML-Tags, die sich über mehrere Zeilen eines Absatzes erstrecken.

- Aufgaben bleiben bei einem Wechsel von `reviewRoot` am bisherigen Ort. Die Review prüft die bekannten Ordner desselben Vaults vor der Übernahme erneut. Geänderte oder mehrdeutige Blöcke führen zu einem Konflikt. Neue Aufgabenbelege halten den Zielordner fest. Bei älteren Belegen müssen Zielprüfwert und Block eindeutig passen. Ein Workspace-Label kann den Verfall auch am globalen Vault auswählen, wenn die einzige Bestätigung zur deklarierten Workspace-ID gehört.

- Abrufe und positives Feedback speichern eine Buchungsnummer zusammen mit dem Zähler auf der Karte. Nach einem Abbruch prüft die Pflege diese Nummer vor dem nächsten Zählerwechsel. Bei uneindeutigem Ergebnis bleibt die Buchung offen. Die neue Textspalte `retrievalOperationId` ist für vorhandene Karten zunächst leer. Für alte Aufträge und Tabellen ohne Spalte gilt die bisherige Prüfung anhand von Zähler und Zeitpunkt. Der bisherige Zählerstand bleibt erhalten. Vor einem Rückweg die Pflege anhalten, offene Buchungen prüfen und den Stand sichern. Eine ältere Version kann neue Zeilen anhängen, führt die Buchungsnummer aber nicht fort. Vor erneutem Einschalten die letzten Nummern mit den offenen Buchungen abgleichen. Nach dem Rückwechsel in eine frühere Speichergeneration bleibt ein nicht nachweisbarer Vorgang zur Klärung zurück. Andere Karten werden weiter verarbeitet.

- Eine positive Rückmeldung wird vor dem Einreihen der Datenbankarbeit im jeweiligen Speicher vorgemerkt. Nach einer Unterbrechung kann die reguläre Abrufpflege sie übernehmen. Die letzten 50.000 erledigten Rückmeldungen pro Partition erkennt sie bei erneuter Übergabe an einer Prüfsumme. Für geteilte Treffer muss der Antwortende weiterhin Zugriff haben. Alte Rückmeldungen ohne Speicherzuordnung werden nur im privaten Speicher nachgeschlagen.

- Feedback berücksichtigt ausstehende Abrufbuchungen. Der tägliche Abbau überspringt Karten, deren letzte Verstärkung oder Berechnung nach dem Laufbeginn liegt. Bei der Duplikatprüfung bleiben etwa „war“ und „ist“ verschieden. Bestätigt der Speicher eine Reservierung erst verspätet, wird sie vor dem Versand geprüft und gegebenenfalls freigegeben. Ein laufender Abruf prüft vor der Anzeige, ob inzwischen ein neuer Versandversuch begonnen hat.

- Auch bei direkter Argumentliste erfordert der Paket-Runner vier Argumente. Der CLI-Aufruf mit Gleichheitszeichen bleibt gültig. Ein über einen Verzeichnislink erreichbarer Paket-Runner belegt seine Minute, ohne eine automatische Änderung zu erlauben. Für feste Zeiten vergleicht die Planung die Zeitverschiebungen der kommenden 366 Tage und beachtet den Wechsel des Wochentags. Bei einem neuen Vertreter desselben Workspace meldet die automatische Gesamteinrichtung den vorhandenen Persona-Auftrag mit ID zur manuellen Prüfung. Eine ausdrückliche Einzelplanung bleibt möglich.

- Die Projektsuche prüft die Inhalte und Verweise der Akten. Für eine Akte ohne Kennung zeigt die Einzelerklärung den Pfad. Solange eine Base fehlt, nennt das Dashboard den Befehl `/plur1bus obsidian bases build`. Der nächste Dashboard-Aufbau verlinkt die vorhandene Datei.

- Beim Ergänzen von Graphlinks vermerkt der Schreiber die Länge seines Abschnitts in `mirror_graph_length` und erneuert den Prüfwert am verifizierten Spiegel. Der Nachtlauf verwendet für Altzeilen ohne Zuordnung den ausgewählten Agenten und Workspace, meldet `mirrorErrors` zusätzlich im Fehlerzähler und lässt das Suchbudget unverändert. `source_memories` unterstützt auch flache YAML-Kurzlisten. Unlesbare Listen lösen einen Konflikt aus, fehlende Listen lassen den Block stehen.

- Bei mehreren Spiegelordnern prüft der Verfall den vom Host bestätigten Pfad. Die Workspace-Suche verlangt bei ungültigen Ordnernamen eine ausdrückliche Agentenzuordnung. Ab der ersten Ausgabe hinterlegt die Review einen Prüfwert pro Anzeigedatei. Nach dem Wechsel zurück zum früheren Ausgabeordner kann `review refresh` unveränderte Anzeigen wieder aktualisieren.

- Bei der manuellen Konsolidierung nutzt das Benutzerjournal für jeden Abruf die geprüfte Quellbindung der Karte und denselben Buchungsbeleg wie die Hintergrundpflege. Die Abschwächung bleibt auf Karten des aufgerufenen Agenten begrenzt. Bei einem ausstehenden externen Wiederholungsversuch erscheint der lokale Hinweis nur nach erfolgreicher Entnahme des passenden Termins aus der Warteschlange. Beim Vergleich und Zusammenführen bleiben englische Verknüpfungen mit ihren Nachbarbegriffen erhalten.

- Bei abweichender Jobzuordnung reserviert das Setup die Ausführung für den im Befehl angegebenen Agenten und meldet die Job-ID zur manuellen Prüfung. Es ändert den Auftrag nicht. Für feste Uhrzeiten berücksichtigt es Überschneidungen von Tages- und Wochenplänen. Ein einfacher Paketaufruf mit falscher Argumentzahl bleibt als manuell zu prüfen sichtbar. Mehrdeutige Shell-Aufrufe sperren die Zustellung weiterhin.

- Eine ungerade Zahl von Rückstrichen vor `[[` maskiert den Wiki-Link für die Wartung. Die Base `open-conflicts.base` und das Dashboard schließen `applied`, `resolved`, `closed` und `rejected` aus.

- Die Spiegelprüfung liest ID und Prüfwert aus dem YAML-Kopf. Bei kollidierenden Dateinamen oder unklarer Zuordnung zählt der Schreiber einen Fehler je betroffener Zeile. Gleiche Prüfwerte lassen den Spiegel unverändert. Neue Spiegel tragen zusätzlich `mirror_hash` für die gesamte erzeugte Datei. Bei verändertem Inhalt ersetzt der Schreiber Altbestände ohne Dateiprüfwert nur, wenn er die bisherige Datei exakt nachbilden kann. Andernfalls bleibt sie erhalten. Eine Importrücknahme archiviert nur eindeutig zugeordnete Spiegel. Bei der Prüfung von Quellen zählen `42` und `"42"` als dieselbe Kennung, `0042` bleibt eigenständig. Im Wissensgraphen gelten kopierte Spiegel als fehlendes Ziel. Nach Bestätigung entfernt der Lauf auch den letzten veralteten Verweis aus einem unveränderten verwalteten Block.

- Bei einem benannten Workspace ohne eigenen Spiegelpfad prüft der Verfallsdienst zusätzlich die Host-Identität des Agenten. Die Bestätigung muss zur jeweiligen Partition passen. Für `init workspaces` zählt bei fehlendem eigenen Spiegelpfad der globale Vault. Ohne globalen Vault kann eine eindeutige Workspace-ID auch ohne Agentenfeld den Pfad bestimmen.

- In einem gemeinsamen Workspace klärt die Konsolidierung offene Abrufbuchungen, bevor sie denselben Zähler erneut ändert. Bei einem Schemafehler wechselt sie zur Einzelprüfung. Die Abschwächung liest die Karte unter der Schreibsperre erneut. Beim Speichern zählen auch Trennzeichen in E-Mail-Adressen. Ein Abbruch vor der Ausgabe nimmt die eigene Anzeigebuchung zurück. Spätere Stornierungen bleiben erhalten. Die Warteschlange entfernt bereits angezeigte Hinweise nur bei passender ID und passendem Termin.

- Die Einrichtung reserviert je Funktion bestehende und neu vergebene Minuten. Bei sechs Cron-Feldern bleibt das Sekundenfeld stehen. Der Paket-Runner verlangt getrennte Argumente. Einen fehlerhaften Aufruf mit Gleichheitszeichen meldet die Einrichtung zur Prüfung und plant die fehlende Konsolidierung. Beim Start nennt `manualRecovery` die IDs der betroffenen Aufträge. Die Diagnose erkennt auch Direktnachrichten mit Thread bei Botkonten namens `group` oder `channel`.

- Mit `/plur1bus obsidian adversarial deep` prüfst du offene und noch nicht ausgeführte freigegebene Vorschläge des aktuellen Workspace. Die Antwort nennt die Gesamtzahlen und zeigt jede ID einmal mit ihrem Prüfergebnis unter `reviewed`. Bei mehreren Seiten liefert `next` den Folgebefehl, etwa `/plur1bus obsidian adversarial deep 2`. Jede Seite liest den aktuellen Bestand erneut. Bei fehlender Hauptkennung nutzt die Auswertung eine vorhandene Ersatz-ID. Die Pflichtfeldprüfung meldet die Lücke weiterhin und unterscheidet bei doppelter ID beide Dateien anhand ihrer Pfade. In der Projektübersicht kennzeichnet `undated` ein fehlendes Datum.

- Bei Importen und Aufgaben prüfen die einfache und die tiefe Prüfung die tatsächliche Aktion und das Schreibziel. Steht `[ ]` allein am Listenanfang, kann die nächste sichtbare Zeile desselben Absatzes den Aufgabentext liefern. Diese Zeile dient als Beleg. Die Workspace-Ergänzung erhält BOM, Anführungszeichen und Zeilenenden. Bei mehrfach vorhandenen Spiegeln fällt der Graphlink bis zur eindeutigen Zuordnung weg.

- Fehlt die Workspace-ID bei einem bekannten Agenten, prüft der Dienst die vom Host aufgelöste und für diesen Vault bestätigte Identität. Ohne Spiegelpfad entsteht dadurch kein neuer Spiegel. Die Suche reserviert bei bestehenden Einträgen ohne ID `workspace-<Array-Index>`. `review refresh` legt für die eigene Ausgabe einen separaten Prüfwert ab. Auch nach dem Verfall bleiben manuelle Änderungen geschützt.

- Ein benutzerbezogener Nachweis unter `.retrieval-receipts` im Neo-Verzeichnis hält offene Buchungen mit gehashten Kennungen, Vorgangs-ID, Zählern und Zeitwerten fest. Der nächste Agent prüft das Ergebnis vor seiner eigenen Buchung. Die Duplikat- und Zusammenführungsprüfung bewahrt auch URL-Pfade und Pfade in Backticks. Konfliktantworten mit ungültiger Struktur oder einer Konfidenz außerhalb von 0 bis 1 zählen als technische Fehlversuche und werden nicht aus dem Cache übernommen. Bereits abgelegte ungültige Werte berechtigen zu keiner neuen Übernahme. Während eines externen Versands wartet der lokale Hinweis auf das Ergebnis.

- Auch bei `--agent` bestimmt die Position in der vollständigen Agentenliste den Zeitversatz. Bei fehlender Position weicht die Planung belegten Minuten derselben Funktion aus. Nach einem Host-Ausfall bleibt ein angepasster, vom Plugin deaktivierter Auftrag bis zur manuellen Prüfung aus. Die Ausgabe nennt seine ID und `manualRecovery: true`, die offene Arbeit zählt weiter. Die Sitzungsdiagnose erkennt auch Direktnachrichten über Botkonten namens `group`, `channel` oder `thread`.

- Pflegehinweise zählen beim Abschluss nur dann als neu bearbeitet, wenn sie noch offen waren. Auswirkungsanalyse und Erklärung folgen auch exakten Verweisen auf den eindeutigen Spiegel. Bei mehrfach belegten IDs unterscheidet die Linkprüfung die Dateien nach Pfad und das Dashboard kennzeichnet den mehrdeutigen Spiegel. Wochenberichte nennen bei fehlender Hauptkennung die alternative ID oder den Dateipfad.

- Die Vorschau zählt HTML-Beispiele in Backticks und maskierte öffnende Winkelklammern zum sichtbaren Inhalt. Notiz- und Aufgabenbelege enden spätestens nach 200 UTF-16-Codeeinheiten, bei einem geteilten Zeichen eine Einheit früher. Ein bestehender leerer oder mehrfach gesetzter Agenten- oder Workspace-Schlüssel verhindert die Ergänzung der Spiegeldatei. Teilen sich mehrere Live-IDs einen Dateinamen, erscheinen die Linkvorschläge als Text.

- Der Filter `workspaceId` vergleicht die Workspace-ID und das Label. Der allgemeine Filter `workspace` unterstützt weiterhin Agentennamen. Ohne eigenen Spiegelpfad gelten für den Verfall die ausdrücklich benannten Paare aus Agent und Workspace im bestätigten globalen Vault. Gibt es gar keinen Spiegelpfad, initialisiert `init workspaces` den bestätigten globalen Vault. Fehlt jedes Ziel, meldet der Befehl einen Fehler.

- Ein späterer Chat holt ausgefallene lokale Abrufverstärkungen nach. Der tägliche Lauf berücksichtigt auch Karten jenseits der ersten Million und prüft bei Bedarf alle Episodenrevisionen. Wird der Lauf während der Abfrage zur Abschwächung abgebrochen, bleiben die Karten unverändert. Stornierte Hinweise verschwinden aus der Warteschlange. Die Liste meldet Lesefehler. Nach einem externen Fehlversuch merkt sich die lokale Warteschlange die Anzeige im Chat anhand von ID und Termin, damit sie beim erneuten Versand ausbleibt.

- Bei `/plur1bus setup crons --dry-run` meldet auch eine fehlgeschlagene Host-Prüfung nur geplante Änderungen. Chat und Skript verlangen getrennte Werte wie `--agent main` und lehnen unbekannte oder wiederholte Optionen ab. Für die Wiederherstellung und die Zeitplanumstellung zählen Vorlagennamen mit und ohne Agentenzusatz. Direkte Aufträge über `plur1bus-feature-cron` belegen ihren Platz im Plan und bleiben zur manuellen Prüfung unverändert.

- Die Abendprüfung liest reguläre Projekte und Quellen mit einem einzelnen Präfix wie `impact-`, `prov-` oder `dup-`. Die Einzelerklärung erkennt den genauen Pfad eines eindeutigen Spiegels als Quellenverweis. Für Wiki-Links mit `./` oder `../` prüft die Wartung den aufgelösten Pfad im Vault. Eine Archivkopie mit passendem Pfadende reicht dafür nicht aus.

- Bei einem Schnitt nach 200 Zeichen vergleicht die Übernahme denselben getrimmten Vorschautext wie bei der Freigabe. Der Beleg bleibt unverändert. Sichtbare URI- und E-Mail-Links können die erste Passage bilden. In Zitaten bleiben die Abstände beiderseits eines ausgeblendeten Kommentars erhalten.
- `links suggest` verknüpft den eindeutigen Spiegel unter seinem tatsächlichen Pfad. Bei mehreren Spiegeln mit derselben ID wird kein Pfad ausgewählt. Die Ergänzung fehlender Workspace-Angaben akzeptiert auch Agenten-IDs wie `"007"` und erhält die Schreibweise des vorhandenen Headers.

- Die Auswahl erkennt frühere Ausgabeordner auch mit doppeltem oder abschließendem Schrägstrich. Für den Verfall funktioniert `workspace:v1:beta` wie `beta`. Bereits mehrfach belegte IDs und neue Ordner ohne eindeutigen Agenten stoppen die gesamte Workspace-Erkennung vor dem Schreiben. Die Vorschau nennt den Grund.

- Die Abrufpflege verarbeitet Workspace- und Nutzerkarten aus der Agententabelle im passenden Kontext. Geteilte Nutzerkarten behalten ihren Quellagenten. Alte Einträge mit unpassender Bindung halten spätere Buchungen nicht auf. Die Graphpflege prüft auch Karten hinter Zeile 500.000. Die Reflexion aktualisiert Rückmeldungen zu bereits bewerteten Sitzungen.
- Die Duplikatprüfung unterscheidet Gleichheit und Ungleichheit auch bei Textwerten. Technische Fehler beim Konfliktvergleich zählen separat. Für jeden betroffenen Vergleich gibt es bis zu zwei weitere Versuche in späteren Läufen.
- Der Chat lässt externe Reservierungen bis zum Versand stehen. Die Versandvorschau berücksichtigt sie innerhalb der Grenze von 50 Aufträgen. Nach einem Wechsel auf `pending_only` gibt der nächste Job sie für den Chat frei.

- Bei der Cron-Einrichtung brauchen `--agent` und `--account` einen Wert. Ein Konto setzt einen Agenten voraus. Die Reihenfolge der beiden Runner-Optionen `--feature` und `--agent` spielt für die Erkennung bestehender Aufträge keine Rolle.

- Die Paaranalyse verwendet vollständige Live-IDs, auch wenn ihre gekürzten
  Dateinamen übereinstimmen. Sie ordnet einen Spiegel nur einer eindeutigen
  ID zu. Graph-Links bei `reviewRoot: "."` beginnen im Vault-Stamm.
  `memory explain --deep` und `impact analyze` vergleichen IDs und
  strukturierte Verweise vollständig. So bleibt `mem-420` bei einer Suche
  nach `mem-42` außen vor, außer es verweist ausdrücklich darauf.

- Die Notizsuche liest höchstens 80 Dateien und übernimmt höchstens
  `maxItems` geeignete Quellen. So können nach leeren oder selbst erzeugten
  Dateien weitere Notizen nachrücken. Notizen haben im Paket Vorrang, bis zu
  ein Viertel der Plätze bleibt aber für offene Aufgaben frei. Weggelassene
  Aufgaben zählt die Zusammenfassung. Sie rücken nach, sobald andere Aufgaben
  übernommen sind. Die Zusammenfassung erkennt Absätze
  wie `--- Termin verschoben`.
  Der Aufgabenbeleg bewahrt Leerzeichen zwischen Zitatzeichen und `TODO`.

- Beim Verfall gilt der Workspace-Filter auch für die Zuordnung des Hosts.
  Ein leerer globaler Pfad lässt den bestätigten Workspace-Pfad gelten.
  Ist nur ein globaler Vault eingerichtet, prüft und initialisiert
  `obsidian init workspaces` diesen Vault. Beanspruchen mehrere Verzeichnisse
  dieselbe Workspace-ID, meldet `discover workspaces` einen Konflikt und
  schreibt keine Teilkonfiguration.

- Bei Duplikaten und Zusammenführungen bleiben Fachzeichen wie in C++ und
  C# sowie die Richtung von Pfeilen erhalten. Auch die Verdichtung prüft
  beide vollständigen Texte vor dem Vorschlag und der Übernahme. Ein
  Abbruch stoppt weitere Modellvergleiche im laufenden Cluster.
- Webhooks und Host-Callbacks nehmen ausdrücklich reservierte Aufträge nach
  einem Neustart vor dem ersten Versandversuch wieder auf. Bei einem
  begonnenen Versuch ohne Bestätigung bleibt der Versand offen. Ältere
  Einträge ohne eindeutige Reservierung lösen keinen erneuten Versand aus.
- Die Sitzungsreflexion zählt die ausgewählten Karten über eine gehashte
  Sitzungskennung. Ohne Messung bleibt die Sitzung für spätere Läufe offen.
  Die Workspace-Metriken werden trotzdem planmäßig aktualisiert.
  Ein Abruf im bestätigten Nutzerkontext verarbeitet das zugehörige
  Benutzerjournal im Hintergrund. Bei einem fehlgeschlagenen
  Fortschrittseintrag meldet die Konsolidierung einen Teilfehler.
  Nach Fristablauf bestätigte Einzeländerungen zählen beim Verfall als Erfolg.

- Eine native Konsolidierung mit eigenen Optionen wird zur manuellen
  Prüfung markiert und weder geändert noch doppelt angelegt. Fehlt bei
  einem Standardauftrag ein erforderliches Zustellziel, bleibt die Meldung
  auch nach einer erneuten Prüfung sichtbar.
- Morgen-Review, `review prepare` und `memory explain --deep` nutzen für
  neue Pakete und Auswirkungsberichte denselben vorgegebenen Zeitpunkt
  wie die anderen Berichte.
- Bei Duplikaten und semantischen Konflikten nennt der Bericht beide
  Quell-IDs, auch wenn zu ihnen keine Datei existiert. Die Abendmeldung
  unterscheidet geschriebene Berichte von übernommenen Erinnerungen.
- Bei `project-hub` bleibt das vollständige Thema für Suche und Titel
  erhalten. Auch der Dateiname wird aus dieser Schreibweise abgeleitet.
  Dadurch kann ein anderer Pfad entstehen als bei der früheren Umwandlung
  des ersten Worts in einen Befehlsnamen. Vorhandene Dateien bleiben am bisherigen Ort.
- Als Beleg für eine Notiz zählt ein Absatz, auch wenn er mit einem Tag
  beginnt. Unterstrichene Überschriften sind ebenso wie ATX-Überschriften
  ausgenommen. Aufgaben behalten den Abstand zwischen Zitat und Liste.
  Codebeispiele in Attributen eines ungeschlossenen Tags können folgende
  Aufgaben nicht mehr verdecken. Beim ersten Aufbau der Aufgabenübersicht
  ignoriert die Altformatprüfung Tags innerhalb einzelner Aufgabenblöcke.
- Die Konsolidierung prüft Konflikte mit beiden vollständigen Texten. Sie
  verwirft Zusammenführungen mit fehlenden Fakten und berücksichtigt einen
  Abbruch auch während der Modellantwort. Bei Textänderungen ohne neue
  Kurzfassung entfällt die bisherige Zusammenfassung.
- Bereits bestätigte Zustellungen und verbuchte Abrufe können nach einem
  fehlgeschlagenen Fortschrittseintrag nachgetragen werden. Telegram und
  der allgemeine Versand teilen die fälligen Einträge vor der Mengenbegrenzung
  auf. Inaktive Einträge belegen keinen Platz. Beim täglichen Verfall zählt
  ein leerer Status wie bei der Einzelprüfung als aktiv.
- Aufgabenbelege behalten Tabs und Leerzeichen hinter dem Listenzeichen.
  Eine vorangestellte Kommentarpassage macht eine ungültige Linkdefinition
  nicht unsichtbar. Öffnet hinter dem Kommentar eine neue Liste oder ein
  Zitat, beginnt dort wieder ein eigener Textabschnitt.
- Abruf und nächtliche Verstärkung nutzen dasselbe Protokoll je Speicher.
  Auch nach der gemeinsamen Sortierung über mehrere Embedding-Modelle
  bleibt der Ursprung der ausgewählten Treffer erhalten.
  Bei unlesbarem Fortschritt wartet die Verstärkung. Späte Abrufe setzen
  die Abschwächung nicht zurück.
- Konfliktentscheidungen gelten für den einzelnen Beleg. Die Übernahme
  verwendet die vollständige Fassung. Fehlende Belege blockieren andere
  Konflikte nicht. Das Ereignisprotokoll lässt Korrekturtexte weg.
- Nach einer Unterbrechung kann der Erinnerungsdienst die lokale Warteschlange
  aus offenen Markierungen ergänzen. Verspätete Versandbestätigungen zählen einmal.
- Lässt sich die Tabelle für eine Critical-Abfrage nicht öffnen, meldet
  der Chat den Lesefehler. Bei einer eindeutig zugeordneten Zitatantwort
  nennt die Sammelentscheidung die Zahl der bestätigten Änderungen
  und die Referenzen der fehlgeschlagenen Einträge.

Diese Korrekturen gelten auch mit `review.morningButtons: false`.

- Bei gleichzeitigen Änderungen an KNOWLEDGE.md bleibt die neuere Fassung
  erhalten. Nicht integrierte Einträge bleiben für den nächsten Lauf vorgemerkt.
- Das Kurationsprotokoll hält die Textlänge fest. Die Konfliktauflösung liest
  neue Belege aus `.adaptive-learning/conflict-evidence/`. Nur die Verweise und
  Statusangaben stehen in den Konfliktprotokollen. Bestehende Belege bleiben
  lesbar. Das Belegverzeichnis enthält private Texte und gehört zur Sicherung.
- Die tägliche Pflege berücksichtigt bereits verbuchte Abrufe beim erneuten
  Lauf und verarbeitet auch mehrere Abrufe aus derselben Millisekunde.
  Stärke und Bezugszeit ändern sich zusammen. REM wertet die abgeschlossene
  Woche von Montag bis Montag in der konfigurierten Zeitzone aus.
- Der Probelauf der Erinnerungszustellung verschickt nichts. `host_callback`
  benötigt einen Host mit `callApi`. Fehlt er, meldet der Job
  `delivery_unavailable` und lässt fällige Erinnerungen unangetastet.
- `/plur1bus review quickapply` übernimmt wie der Knopf nur offene,
  zulässige Vorschläge mit niedrigem Risiko. Auch mit `all` bleiben
  verworfene und zurückgestellte Einträge unberührt. Offene Pflegehinweise
  verarbeitet der Befehl auch dann, wenn kein Vorschlag zur Übernahme ansteht.
- Die Antwort zählt Sicherheitsblockaden getrennt von wartenden Vorschlägen.
  Ohne Knöpfe erscheint „mittleres/hohes Risiko“ nur, wenn alle verbleibenden
  Vorschläge in diese beiden Stufen fallen. Kann `quickapply` nichts übernehmen,
  nennt die Antwort die Zahl der noch auszuführenden Freigaben und den
  passenden Befehl `/plur1bus review apply <Paket-ID>`. Bei einer Sicherheitsblockade
  erklärt `approve` für die einzelne ID, warum die Freigabe ausbleibt.
  Auch bei älteren Freigaben zählt `quickapply` einen blockierten Eintrag nur einmal.
  Bei einem offenen Merge-Konflikt beschränkt sich der Übernahmebefehl
  auf die IDs der anderen ausführbaren Freigaben.
- Solange ein Paket auf `pending_user_review` steht, kannst du es per
  Befehl bearbeiten, auch nach Ablauf der Frist. `reviewed` und `expired`
  sind schreibgeschützt. Eine ausstehende Freigabe hält das Paket bis zur
  Ausführung oder zum Verfall offen. Das gilt auch für Aufgaben.
  Ein leeres Paket kannst du mit `review reject <Paket-ID> all`,
  `review apply <Paket-ID>` oder `review quickapply <Paket-ID>` abschließen.
  Ergibt die erneute Prüfung einer alten Aufgabe keinen Vorschlag mehr,
  schließt die Review bei aktiven Knöpfen das sonst erledigte Paket.
- Mit `/plur1bus review snooze <Eintrags-ID> --until 2027-01-15T08:00:00Z`
  stellst du die Quelle bis zum angegebenen Zeitpunkt zurück. Spätere Pakete
  desselben Agenten im selben Workspace lassen diesen Pfad auch dann
  aus, wenn sich der Inhalt ändert. Ab dem Termin kann die Quelle wieder erscheinen.
  Akzeptiert werden ein Kalenderdatum wie `2028-02-29` (Mitternacht UTC)
  oder Datum und Uhrzeit mit `T` und Zeitzone (`Z` oder etwa `+01:00`).
  Sekunden und bis zu drei Nachkommastellen sind optional. Ohne gültigen
  künftigen Termin gilt die Entscheidung nur im bearbeiteten Paket.
  Für Pflegehinweise und Vorschläge ohne Quellpfad gilt das auch mit Termin.
  Bei gemischter Auswahl zeigt die Antwort die Eintrags-IDs je Geltungsbereich.
  Auch bei alten Paketen verlängert ein unmögliches Datum wie `2027-02-29`
  die Zurückstellung nicht.
  Führende Leerzeichen im Dateinamen gehören zum Pfad.
  Zurückgestellte Dateien belegen keinen der 80 Plätze bei der Auswahl.
  Pro Agent und Workspace veröffentlicht PLUR1BUS Pakete nacheinander und
  prüft die Zurückstellungen unmittelbar davor erneut. Ändert sich die
  Auswahl während des Scans, ermittelt PLUR1BUS die Quellen erneut.
  Der Kartenzeiger folgt derselben Reihenfolge wie die Befehle, auch bei
  parallelen Scans.
- Dem Morgenbefehl und dem Morgen-Cron fehlt `memory_write`. Auch bei
  aktiver automatischer Übernahme bleiben Notizimporte daher offen
  (`pending`). Sie erscheinen in der Review und können am nächsten Tag
  erneut vorgeschlagen werden. Früher freigegebene, noch ungeschriebene
  Notizen (`approved`) bleiben bis zum Verfall sichtbar. Mit bestätigtem
  Inhaltsprüfwert zeigt `review explain` sie als wartende Freigaben mit
  `apply`. Fehlt dieser Beleg, erscheinen sie als offene Vorschläge.
  Der Rückstand verweist dann auf `show`. Ein allgemeines `apply` lässt
  diese Vorschläge bis zur erneuten Entscheidung offen.
- Die Zusammenfassung zählt automatisch übernommene Aufgaben und tatsächlich
  geschriebene Gedächtniseinträge getrennt. Scheitert schon das Lesen des
  Pakets zur automatischen Übernahme, meldet der Lauf `auto_apply_failed`.
  Enthält eine Notiz eine offene Checkbox (`- [ ]`), kann PLUR1BUS die
  Aufgabe übernehmen, während der Notizimport offen bleibt. PLUR1BUS erkennt offene Markdown-Aufgaben
  und Zeilen mit vorangestelltem `TODO`. Die Aufgabenliste übernimmt den
  geprüften Text samt Quellpfad. Agent, Workspace, Pfad und Text bestimmen
  die Identität. Gleichlautende Aufgaben aus derselben Datei zählen daher
  als eine Aufgabe, auch an Folgetagen. Bei einer manuellen Änderung am
  verwalteten Block bleibt die Datei erhalten und die Übernahme ist blockiert.
  Ein Wechsel zwischen LF und CRLF allein gilt dabei als unverändert.
  Das Paket zeigt nur offene Aufgaben mit einem leeren Kästchen an.
  Bereits geschriebene Platzhalter bleiben unverändert.
  `/plur1bus obsidian tasks build` aktualisiert einen eigenen Übersichtsblock
  in `tasks/task-suggestions.md`. Die Schreiber sperren die Datei während
  der Bearbeitung. Unvollständige, verschachtelte oder doppelte Marker
  und beschädigte Aufgaben-IDs führen zu einem Konflikt. Eine Übersicht
  aus 7.29.3 erhält nur dann einen Block, wenn Markdown und JSONL genau
  zur erwarteten alten Ausgabe passen. Bei abgehakten Kästchen oder
  Ergänzungen bleiben beide Dateien erhalten. Neue Aufgabenrecords
  tragen auch bei der Abendwartung die bestätigte Agenten-ID.
  Fremde Zuordnungen führen zum Konflikt. IDs wie `007` und `7`
  bleiben auch in älteren YAML-Köpfen unterscheidbar.
  Die JSONL-Datei darf der Generator nur ersetzen,
  wenn ihr Prüfwert mit dem der bisherigen Übersicht übereinstimmt.
  Bei Konflikten nennt das Ergebnis die betroffenen Pfade (`conflicts`)
  und zählt die erfolgreich geschriebenen Records (`recordsWritten`).

  Jede übernommene Aufgabe erhält sofort ihren geschützten Status. Bei
  einem Abbruch nach dem Dateischreiben prüfen der Verfallsdienst und
  die nächste Entscheidung für diesen Eintrag den vorgemerkten Block.
  Erkennt `apply`, `reject` oder `snooze` die Aufgabe wieder, zählt der
  Befehl sie einmal als Wiederaufnahme. Die bereits gespeicherte Aufgabe bleibt erhalten.
  Ein geänderter Block mit derselben ID hält das Paket offen. Über andere
  Einträge kannst du weiter entscheiden. Prüfe den Block im Vault. Mit
  `/plur1bus review reject <Paket-ID> <Eintrags-ID> --keep-task`
  verwirfst du weitere Übernahmeversuche für diesen Konflikt. Die Datei
  bleibt unverändert. Der Befehl erfordert beide IDs und gilt nur für
  eine einzelne Aufgabe mit ungeklärtem Beleg.
- Neue Quellenadressen enthalten den kanonischen Workspace-Schlüssel.
  Bereits gespeicherte Adressen bleiben unverändert.
- `apply` und `quickapply` melden die Ergebnisse des jeweiligen Aufrufs.
  `show` und `explain` geben den Stand des Pakets wieder. Duplikate,
  wiederaufgenommene Vorgänge und Pflegeeinträge zählen jeweils separat.
  Zur Paketbilanz gehören auch Aufgaben, die bereits bei der Erfassung
  als Duplikate erkannt wurden. Nur neue Schreibvorgänge erhöhen die Zahl
  gespeicherter Einträge.
- Bricht eine manuelle Mehrfachübernahme ab, nennt die Antwort die IDs
  der bestätigten, fehlgeschlagenen oder unbestätigten und noch ausstehenden
  Einträge getrennt. Der vorgeschlagene `apply --items`-Befehl beschränkt
  sich auf den unterbrochenen und die folgenden Einträge der Auswahl.
  Die Schnellübernahme zeigt daneben frühere offene Merge-Konflikte und
  für jeden den Ablehnungsbefehl. Die Konflikt-IDs bleiben aus der
  Wiederholung ausgeschlossen. Auch nach erfolgreicher Einzelübernahme
  per Karte bleibt der Ablehnungsbefehl für frühere Konflikte sichtbar.
  Das gilt auch beim Übernehmen per Karte. Die verbrauchte Karte kannst
  du dafür nicht erneut verwenden. Bereits als veraltet oder blockiert
  erkannte Einträge behalten diesen Status.
  Bei einer zu langen oder mehrdeutigen Auswahl führt der Hinweis zu `explain`.
- Nach einer Teilübernahme zeigt `review show`, wie viele Einträge bereits
  verarbeitet wurden und wie viele davon ins Gedächtnis und auf die
  Aufgabenliste gelangt sind. Ein Treffer im Löschschutz
  (`tombstone_blocked`) zählt als blockiert. Die ID der gelöschten
  Erinnerung ist kein Nachweis einer Übernahme.
- Vor dem Schreiben einer Erinnerung hält PLUR1BUS die vorgesehene ID
  im geschützten Paket fest. Nach einem Abbruch prüft der nächste Versuch
  diese ID in LanceDB, bevor er die Quelle erneut liest. Ein späterer
  Dateiwechsel verdeckt so keinen bereits erfolgten Import. Gelöschte oder
  invalidierte Treffer bleiben blockiert. Nach einem Timeout bleibt das Paket
  bis zum endgültigen Ergebnis des Schreibvorgangs gesperrt. Fehlt die Zeile
  danach am gleichen Speicherort, verwendet ein erneuter Schreibversuch
  dieselbe ID. Bei geändertem Namespace oder geänderter Generation bleibt
  ein offener Vorgang gesperrt. Schließe ihn am ursprünglichen Schreibziel ab.
  Bei einer abgeschlossenen Übernahme kann PLUR1BUS den Beleg am neuen
  Ziel weiterverwenden, wenn ID, Fingerabdruck und Zugriffsbindung der
  aktiven Karte übereinstimmen.
- Die Sperre gilt paketübergreifend für denselben genehmigten Inhalt
  in derselben Sitzung mit gleicher Zugriffsbindung. Auch in einer
  `:main`-Sitzung prüft die nächste Übernahme den gespeicherten Beleg.
  Eine reservierte Ersatz-ID gehört zum vorbereitenden Paket und Eintrag.
  Ein anderes Paket kann die Übernahme erst nach Klärung fortsetzen.
  Eine nachträgliche Ablehnung zeigt bereits gespeicherte Einträge an.
  Sie macht keinen abgeschlossenen Import rückgängig.
- Bei einer Zusammenführung speichert das geschützte Paket zusätzlich
  die Original-ID, die geplante Ersatzkarte und die Prüfdaten für beide
  Zeilen. `apply` kann die geprüfte Fassung ohne erneute Modellauswahl
  schreiben. Unmittelbar davor prüft PLUR1BUS die Quelle und ihre aktuelle
  Vertraulichkeit sowie den Löschschutz für Eingabe und Ersatz. Eine
  offene menschliche Löschung sperrt die Wiederaufnahme auch nach einem
  Speicherwechsel. Die Prüfung der Löschung liest die ursprüngliche Tabelle.
  Erst nach Prüfung beider Karten, Archivierung und protokollierter
  Löschabsicht entfernt PLUR1BUS das Original. Nach einem Abbruch zwischen
  Löschung und Abschluss prüft PLUR1BUS Ersatz, Archiv und Löschabsicht
  und trägt den Beleg nach. Hat sich das Original nach dem Speichern
  des Ersatzes geändert, zeigen `apply`, `show` und `explain` den Konflikt
  und den passenden Befehl an. Mit
  `/plur1bus review reject <Paket-ID> <Eintrags-ID>` schließt du ihn.
  PLUR1BUS lässt alle noch vorhandenen Fassungen stehen und protokolliert
  Entscheider, Paket, Eintrag und beide Karten-IDs. Fehlt das Original
  ohne passende eigene Löschabsicht, kannst du den Konflikt ebenso
  abschließen. Die Ablehnung stellt das Original nicht wieder her.
  Spätere Importe erkennen die geprüfte Ersatzkarte wieder. Ist für
  einen abgelehnten Import belegt, dass keine Karte geschrieben wurde,
  kann ein neuer Import auch nach einem Speicherwechsel beginnen.
- Ändert sich eine Obsidian-Datei während der Speicherung, lässt die
  Bridge die geänderte Datei stehen. In diesem Fall nennt der offene
  Konflikt `sync_conflict` die ID der bereits gespeicherten Karte.
- Die Vektorsuche nach Duplikaten und Kandidaten für Zusammenführungen
  endet, sobald die sortierten Treffer unter der Mindestähnlichkeit liegen.
  Gleichstände an der Grenze bleiben berücksichtigt. Die separate Suche
  nach exakt gleichem Text bleibt erhalten. Die Suche nach einem
  Merge-Kandidaten verwendet die bisherigen Vektortreffer weiter.
- Automatische Zusammenführungen setzen dieselbe Eigentümerbindung,
  denselben Geltungsbereich und denselben Ablaufzeitpunkt voraus.
  Kern-Erinnerungen, unterdrückte Typen und Spezialkarten sind von
  automatischen Speicher-Merges ausgeschlossen. Die Prüfung unterscheidet
  etwa `5 Mb/s` und `5 MB/s`. Bei unklarer Verneinung bleiben Aussagen
  getrennt. Ist die Vertraulichkeitsdatei unlesbar, warten davon abhängige
  Schreibvorgänge bis zum nächsten erfolgreichen Leseversuch.
  Bei der Konsolidierung
  zeigt die Vorschau die Gültigkeit als Intervall in Unix-Millisekunden.
  Für die Archivierung eines Duplikats muss die verbleibende Karte den
  ganzen Zeitraum abdecken. Bei einem unterbrochenen bestätigten Merge
  kannst du innerhalb der Frist erneut prüfen und bestätigen. Die
  reservierte Ersatz-ID bleibt gleich. Sind die Originale bereits archiviert
  und ist der Ersatz nachgewiesen, ergänzt PLUR1BUS nur fehlende Verweise
  und Protokolle. Einen fehlgeschlagenen Versuch kannst du ablehnen, wenn
  beide Originale unverändert sind und der Ersatz nachweislich fehlt.
  Ist Duplikat A bereits archiviert, kannst du nach erneuter Prüfung
  von A und B die fehlenden Verweise und Protokolle ergänzen. Die Karte
  bietet in diesem Fall nur die Fortsetzung an.
- Nach einer Wiederaufnahme holt PLUR1BUS fehlende Vormerkungen für
  `KNOWLEDGE.md` nach. Bei Wiederaufnahmen und Duplikaten prüft PLUR1BUS
  die Promotionsvermerke für ID und Inhaltsprüfwert. Neue Vermerke gelten
  pro Workspace-Verzeichnis und Agent. Für Duplikate und das Tageslimit
  zählen auch frühere Host-Schlüssel desselben Agenten aus der dortigen
  `run-state.json`. Der Nachtlauf entfernt
  noch vorgemerkte, bereits integrierte Einträge unter der Warteschlangensperre.
  Die Integration liest bis zu 200 Einträge in
  Blöcken von 100 und prüft vor dem Schreiben den aktuellen Inhalt und
  die Zugriffsrechte. Die ausgewählten Quellen bleiben von der letzten
  Prüfung bis zum Dateischreiben gesperrt. Vertrauliche und zeitlich
  befristete Karten bleiben ausgeschlossen. Bereits übernommene IDs und
  Inhalte werden aus der Warteschlange entfernt.
  Bei einer Sperre oder einem Lesefehler warten neue Vormerkungen in
  `.adaptive-learning/knowledge-retry-*.json` auf die nächste erfolgreiche
  Aktualisierung der Warteschlange.
- Kann der Nachtlauf die vorgemerkten Quellen nicht lesen, meldet
  `knowledge_update` den Fehler `sources_unavailable`. Die betroffenen
  Vormerkungen bleiben für den nächsten Versuch erhalten.
- Vor der Veröffentlichung von `KNOWLEDGE.md` merkt sich PLUR1BUS
  die Prüfsummen beider Dateistände und die verifizierten Einträge
  in `run-state.json`. Erst wenn alle Promotionsvermerke dort gespeichert
  sind, entfernt es die Vormerkungen. Nach einer Unterbrechung kann
  der nächste Lauf den Abschluss am Dateistand erkennen. Passt keine
  Prüfsumme, bleibt der Vorgang zur Prüfung offen.
- Bei beschädigter `run-state.json` stoppt die Übernahme in
  `KNOWLEDGE.md`. Eine beschädigte Tageszählerdatei unter
  `memory/_critical-push-state/` stoppt den Critical-Push für den Agenten.
  Beide Funktionen starten nur bei fehlender Datei mit leeren Daten.
  Prüfe die betroffene Datei und stelle sie bei Bedarf aus einer Sicherung wieder her.
- Bei mehrdeutigen Karten-IDs bricht das Update ab. Nach einem
  unterbrochenen Versionswechsel übernimmt dieselbe Korrektur den
  passenden Nachfolger. Für eine inzwischen ersetzte Karte musst du
  die Löschung der aktuellen Fassung neu entscheiden.
- Fehlt nach einer Korrektur, Wiki-Löschung oder bestätigten
  Konfliktübernahme das Audit, meldet PLUR1BUS die bereits erfolgte
  Änderung. Wiederhole denselben Auftrag mit derselben Identität und
  bestätige ihn gegebenenfalls erneut. Anhand des gespeicherten Belegs
  ergänzt PLUR1BUS nur das Audit.
- Ohne Nachrichten-ID erkennt Capture wiederholte Texte an Sitzung, Rolle
  und Sprecher. In einer Sitzung ohne Gesprächspartner im Schlüssel, etwa
  der gemeinsamen Hauptsession, steht jede gespeicherte Zeile nur für eine
  Nachricht. Dieselbe Aussage aus einem anderen Chat wird deshalb eigens
  gespeichert.
- Bei älteren Tabellen ohne direkte Update-Funktion wartet PLUR1BUS nach
  einem Timeout das Ergebnis des Einfügens ab. Nur wenn das Einfügen
  scheitert, versucht PLUR1BUS die ursprüngliche Zeile wiederherzustellen.
- Die Abendzusammenfassung empfiehlt `quickapply` nur, wenn das jüngste
  Paket zulässige offene Vorschläge mit niedrigem Risiko enthält.
  Der Befehl nennt die Paket-ID.

## Wann ein Paket verfällt

Jeder Tageslauf `consolidate-daily` prüft die Pakete aller Agenten, auch
mit `obsidianBridge.watch: false`. Mit `watch: true` prüft zusätzlich
der Dashboard-Dienst die Frist beim Start und bei jedem Neuaufbau
(standardmäßig alle fünf Minuten). Ist beides aus, also auch
`dailyConsolidation.enabled: false`, verfällt kein Paket. Nach fünf
Fehlern in Folge pausiert der Dienst die automatischen Schreibvorgänge
des betroffenen Vaults und versucht es etwa stündlich erneut. Gelingt
ein Versuch, endet die Pause. Die Fristen aller Workspaces prüft er auch
während der Pause.
Für beide Wege braucht die Obsidian Bridge
`enabled: true`, `mode: "apply"`, `dryRun: false`,
`allowWrite: true` und die Bestätigung für den jeweiligen Vault.
Bei reinem `vaultPath` ohne `workspaces` muss genau eine geschützte
Bestätigung den kanonischen Pfad einem Agenten und Workspace zuordnen.
Fehlt sie, ist ein möglicher Beleg unlesbar oder ist die Zuordnung
mehrdeutig, bleibt der Bestand unverändert. Nach einer laufenden
Belegprüfung muss die Zuordnung weiterhin eindeutig sein.
Dieser Pfad startet keine zusätzliche Spiegelung oder Synchronisation.
Bei gleichzeitig konfigurierten `workspaces` hat der explizite `vaultPath`
für Reviews Vorrang. Fehlt die Workspace-ID, ermittelt der Dienst wie
der Befehl die Zuordnung aus dem vom Host aufgelösten Arbeitsverzeichnis
und den Aliasen. Auch nach einem Ordnerwechsel prüft der Dienst jede
ausdrücklich eingerichtete und bestätigte Workspace-ID des Agenten.
Fehlt die Agentenangabe, braucht der Dienst einen eindeutigen Beleg für
den Pfad und die angegebene ID. Dieser Beleg gilt nur für den Verfall.
Die Workspace-Suche liest zuerst `agents.entries`, bei älteren Installationen
`agents.list`. Bei einem geerbten Standardordner zählt der zugehörige
Agent, ohne Agentenliste also `main`. Teilen sich mehrere Agenten den
Ordner, muss die Zuordnung vor dem Speichern geklärt werden.
Für die Spiegelung bleibt der jeweilige Workspace-Pfad maßgeblich.
Bei deaktiviertem Workspace oder einem Generationswechsel pausiert
der Verfall. Der Dienst prüft die Freigabe nach dem Lesen der
Belege erneut und wartet auch im Fehlerfall auf alle laufenden Prüfungen.

Der Dienst prüft jedes Paket unabhängig vom Kartenzeiger. Beschädigte
Pakete bleiben unverändert. Andere Pakete können weiterhin verfallen.
Fehler bei dieser Prüfung zählen getrennt von Dashboard-Fehlern und
pausieren weder Spiegelung noch Dashboard-Erzeugung.

Ab `obsidianBridge.staleBundleMaxAgeDays` (Standard 7 Tage ab Erstellung)
setzt der Dienst das Paket auf `expired`. Auch ohne ausdrücklich übergebene
Frist verwendet der Verfallshelfer den konfigurierten Wert. Er prüft die
Frist unter derselben Sperre wie die Befehle. Ist die Sperre belegt,
versucht er es beim nächsten Lauf erneut. Er nutzt dafür nur
`review_expire` und erhält weder
`review_write` noch `memory_write`. Ohne gültiges Erstellungsdatum kann
der Dienst keine Frist feststellen. Gültig ist ein kalendarisch möglicher
UTC-Zeitstempel wie `2026-12-18T07:30:00.000Z`, auch ohne Millisekunden.
Für die Reihenfolge gilt bei ungültigem Datum die Dateizeit. Beim nächsten
Speichern bleibt der bisherige Ersatzzeitpunkt erhalten.

Offene Schreibbelege prüft der Dienst nur lesend. Er markiert einen
bestätigten Import als übernommen, wenn keine Nacharbeit aussteht.
Bei Lesefehlern, offenen Zusammenführungen oder ausstehenden Prüfungen
von Löschprotokoll oder KNOWLEDGE-Vormerkung bleibt das Paket offen.
Das gilt auch, solange das Paket eine Import-ID reserviert hat und
die zugehörige Karte noch fehlt oder der Reservierungsbeleg unlesbar ist.
Der Dienst gibt die Reservierung bei der Prüfung nicht frei.
Mit `/plur1bus review apply <Paket-ID> --items <Eintrags-ID>` kannst du
den Vorgang fortsetzen. Erst die berechtigte Übernahme trägt fehlende
Belege und Vormerkungen nach.

Offene Vorschläge und Pflegehinweise werden mit `auto_expired` abgelehnt.
Genehmigte, noch nicht ausgeführte Einträge wechseln mit demselben Grund
auf `expired`. Der Verfall schreibt keine Erinnerungen und führt keine
Aufgaben aus. Die nächste Review darf geeignete Quellen erneut vorschlagen.
Der Dienst aktualisiert den geschützten Status und entfernt die
Kartenreferenzen. Die bereits erzeugten Dateien im Vault bleiben
unverändert. Den aktuellen Status zeigt `/plur1bus review show <Paket-ID>`.

## Entscheidungen auf der Karte

- Bei eingeschalteten Morgenknöpfen zählt quickapply bereits genehmigte, noch ausführbare Aktionen auch nach einer erfolgreichen Speicherung als Freigaben. Die Antwort nennt den passenden apply-Befehl. Die Auswahl der gespeicherten Einträge bleibt auf das niedrige Risiko beschränkt.

- **✅ Niedriges Risiko übernehmen** erscheint nur, wenn noch Vorschläge
  mit niedrigem Risiko offen sind. Der Knopf gibt diese gemeinsam frei.
  PLUR1BUS prüft sie vor dem Schreiben erneut und
  meldet wie bei `/plur1bus review quickapply`, wie viele Einträge es
  gespeichert hat. Danach erscheint der erste übrige Vorschlag.
- **📋 Einzeln durchsehen** beginnt beim ersten offenen Vorschlag.
  Die Karte zeigt die Risikostufe, die vorgeschlagene Änderung und den
  zugehörigen Notiztext. Bei langen Texten führt **Weiter** zur nächsten
  Seite. **✅ Übernehmen** erscheint erst auf der letzten Seite.
  **❌ Verwerfen** gilt nur für diesen Vorschlag. Danach folgt die nächste Karte.

Mittleres, hohes und kritisches Risiko erfordern jeweils eine Einzelentscheidung.
Sicherheitsblockaden bleiben bestehen. PLUR1BUS verarbeitet Hinweise zur Vault-Pflege
automatisch. Bei aktiven Knöpfen schließt PLUR1BUS Pakete mit ausschließlich
blockierten Vorschlägen oder Pflegehinweisen schon beim Erstellen.
Das gilt auch für `review prepare` und `weekly`. Beide versenden keine Karte.

Die Karte gilt nur für das aktuelle Paket und seinen unveränderten Inhalt.
Jeder Klick prüft zusätzlich die Frist aus
`obsidianBridge.staleBundleMaxAgeDays` (Standard 7 Tage).
Bei Abschluss, Verfall oder Ablösung eines Pakets entfernt PLUR1BUS die zugehörigen
Referenzen, einschließlich der noch wartenden Karten. Geänderte Inhalte
oder eine Entscheidung per Befehl machen alte Karten ebenfalls ungültig.

Der Kartenzeiger in `current-review.json` kann nach Abschluss oder Verfall
noch auf das Paket zeigen. Der Paketstatus verhindert die Einlösung.
Das geschützte Paket hält fest, ob Knöpfe aktiviert waren. Bei der
Veröffentlichung und vor dem Einlösen prüft PLUR1BUS den Zeiger gegen
dieselbe Reihenfolge wie bei Befehlen. Nach einem unterbrochenen Wechsel
kann PLUR1BUS den Zeiger daraus wiederherstellen. Ein ausdrücklich leerer
Zeiger für das aktuelle Paket sperrt dessen Karten. Bei Lesefehlern behält
die Bereinigung ungeklärte Referenzen auch nach Ablauf der ursprünglich
auf der Karte vermerkten Frist. Die aktuelle Paketfrist zählt.
Ist der geschützte Bestand unvollständig lesbar, unterbleiben implizite
Auswahl und neue Vorschläge.

## Einzelprüfung in Discord

Fragt die Karte nach der Übernahme bei niedrigem Risiko, übernimmt **Ja**
diese Vorschläge und **Nein** startet die Einzelprüfung. Steht nur die
Einzelprüfung zur Wahl, startet **Ja** sie und **Nein** schließt die Ansicht
ohne Änderung. Auf einer Zwischenseite blättert **Ja** weiter,
auf der letzten Seite übernimmt es den Vorschlag. **Nein** verwirft jeweils
nur den angezeigten Vorschlag. Du kannst auf die Karte antworten oder die
angezeigte Referenz mitsenden, etwa `Ja m0123456789abcdef`.
Liefert der Host eine Nachrichten-ID, zählt ein einfaches Ja oder Nein
nur als Antwort auf genau diese Karte. Ohne ID gilt wie bisher das Zitat
mit einer eindeutigen Referenz.

## Private Zustellung im Cron

Die Cron-Einrichtung aktualisiert veraltete Node- und Skriptpfade bei
eindeutig erkannten, generierten Review-Aufrufen. Das gilt auch bei
aktiver Bridge ohne weitere Cron-Funktionen. Ziel, Zeitplan,
Zustellmodus, Laufzeit- und Ausgabelimit bleiben erhalten. Die Limits
gelten auch nach der Pfadkorrektur nativer Pflichtjobs. Scheitert der
Listenabruf oder die Agentenermittlung, bleibt die Prüfung ausstehend.
Eine Antwort ohne Jobliste löst keine Änderungen aus.

Eindeutig gescheiterte Discord-Zustellungen
hinterlassen eine Warnung mit der Agenten-ID.

`obsidianBridge.morningReview.enabled` und `obsidianBridge.eveningReview.enabled`
sind standardmäßig aktiv. Bei `false` bleibt die jeweilige Review auch für
bestehende Crons und manuelle Aufrufe aus. Die Erlebnisstufe kann den
Schalter weiter einschränken. Ein bestehender Cron meldet die Abschaltung
als `review_disabled`. Für beide Reviews verlangt der Runner ein positives
Ausführungsergebnis. Bei Abschaltung, fehlender Berechtigung, deaktiviertem
Workspace oder einer fehlgeschlagenen Prüfung endet er mit Exit-Code 1.
Das gilt auch bei fehlgeschlagener Wartung (`maintenance_failed`) oder
automatischer Übernahme (`auto_apply_failed`). Ein bereits vorbereitetes
Paket bleibt erhalten. Bei einem Schreibfehler zeigt die Zusammenfassung
den erneut gelesenen Stand der Freigaben.

Gib beim Erstellen eines einzelnen Crons und bei Workspace-Crons Kanal
und Ziel an, etwa `/plur1bus obsidian cron print-morning-review --channel telegram --to 12345`.
Für Telegram gilt nur eine positive Nutzer-ID ohne Thread. Verwende bei
Discord ein ausdrückliches Direktziel wie `--to user:12345`. Die Generatoren
lehnen nackte Discord-IDs ab. Der Workspace-Plan führt ausgelassene Jobs
unter `skipped`. Discord und Webchat unterstützen nur die Vorbereitung
am Morgen mit aktivierten Morgen-Knöpfen.

Die Einrichtung stellt alte `agentTurn`-Jobs nur bei passendem Vorlagennamen,
unverändertem Review-Befehl und geeignetem Telegram-Ziel automatisch um.
Eigene Arbeitsanweisungen bleiben erhalten. Prüfe die unter
`review_manual_check` gemeldeten Job-IDs einzeln, bevor du einen solchen Job
manuell umstellst. Ungeeignete Ziele meldet der Plan als `review_target_unsupported`.

Mit `obsidianBridge.morningReview.delivery: "silent"` entfallen Karte,
Vormerkung und Zusammenfassung auch bei bestehenden Jobs. Ohne eigene
Einstellung übernimmt `obsidianBridge.eveningReview.delivery` diesen Wert.
Das Dashboard zeigt den wirksamen Wert an. Ein ausdrückliches
`"announce"` am Abend hebt die Vererbung auf.
Neue stille Jobs verwenden `--no-deliver`. Ihre Beschreibung enthält
`plur1bus:review-delivery:v1:` mit einer Prüfsumme für Agent, Review-Art,
Kanal und Ziel. Bei einem Wechsel auf `announce` übernimmt PLUR1BUS
den privaten Versand, wenn Kennzeichnung, ursprüngliches Ziel und nativer
Runner zusammenpassen. Die Host-Zustellung bleibt ausgeschaltet.
Soll der Job dauerhaft still bleiben, entferne die Kennzeichnung und
belasse die Host-Zustellung auf `none`. Auch ältere Jobs ohne Kennzeichnung
bereiten mit `none` und bestätigtem Privatziel die Review nur still vor.

Der Zielabgleich erfasst Aufrufe über `run-feature-cron.mjs` und
`plur1bus-feature-cron`, auch als einfachen Shell-Befehl über `--command`.
Planung, Zielsuche und Anzeige lesen denselben Aufruf. Der Paket-Runner
verlangt zwei getrennte Optionspaare in beliebiger Reihenfolge. Die Host-CLI
akzeptiert auch `--agent=main`. Angepasste Aufträge können einen Termin
belegen, ohne dass PLUR1BUS sie ändern darf.
Bei einem erkennbaren, aber uneindeutigen Shell-Aufruf entfällt der Versand.
Alle aktiven Jobs für denselben Agenten und dieselbe Review-Art müssen dasselbe
private Ziel bestätigen. Deaktivierte Jobs zählen nur während eines manuellen
Laufs. Bei gemischten Kanälen, Gruppen, Threads oder einem weiteren Job
ohne Zustellung unterbleiben
Karte und private Zusammenfassung. Die Berechtigungsprüfung des Befehls
bleibt bestehen. Eine negative Telegram-ID ergibt nie eine Direktsitzung.
Widersprüchliche Telegram-Ziele sperren den Lauf. Auch ein nativer Aufruf
mit abweichender Agentenangabe in den Jobdaten verhindert den Versand.
Bei unklarem Ziel protokolliert PLUR1BUS `review_delivery_unresolved`.

Ein Konto darf beispielsweise `thread`, `topic` oder `group` heißen.
PLUR1BUS prüft den Sitzungsschlüssel und das Zustellziel getrennt.
Bei einem Telegram-Direktchat muss die Peer-ID vor der Thread-ID zum
selben Chat gehören. Ein Themenziel ist kein Ziel für Morgenkarten.
Bestehende Sitzungskennzeichen und Bestätigungen werden nicht umgeschrieben.

Hintergrundjobs melden nur freigegebene Betriebsdaten wie Zähler,
Kennungen und Fehlercodes. Bei einer abgelehnten Änderung oder einem
fehlgeschlagenen Lauf bleibt der Fehlerstatus erhalten. Critical Push
und Nachgedanken senden private Nachrichten außerhalb der Cron-Ausgabe.
Der ältere Journalweg für Nachgedanken benötigt dafür ein eindeutiges
direktes Telegram- oder Discord-Ziel. Bei unklarer Zuordnung scheitert der
Versand. Ein sicher abgewiesener Nachgedanke gibt Tageslimit und Wochenbudget
wieder frei. Bei unklarem Versand bleiben beide belegt. Ein direkter
Critical-Aufruf ohne Textzusteller zeigt keine Vorschau in der Cron-Historie.
Ein bereits in die Ursprungssitzung zugestellter Nachgedanke wird
kein zweites Mal verschickt.

Der Morgen- und der Abend-Cron geben auf der Standardausgabe nur `NO_REPLY`
aus. Auch bei SDK- und Gateway-Fehlern bleibt die Fehlerausgabe leer.
Bei aktivierter Zustellung erhält der bestätigte Telegram-Besitzer die
Zusammenfassung direkt über das geprüfte Bot-Konto,
auch bei ausgeschalteten Knöpfen oder wenn der Kartenversand fehlschlägt.
Nach fünf Sekunden ohne Bestätigung wartet PLUR1BUS bis zu 25 weitere Sekunden
auf Telegram. Bei Erfolg oder weiterhin ungewissem Ausgang entfällt die
zusätzliche Nachricht. Ein bestätigter Fehlschlag innerhalb dieser Zeit
gibt die Zusammenfassung frei.
Bei einem Fehler im Direktversand gelangen keine Notiztitel oder Inhalte
als Ersatz in den Laufverlauf.

**Webchat und App.** Der Host bietet `/plur1bus review show` im Webchat
wie in 7.29.3 nicht an. Eine Karte könnte dort weitere berechtigte
Sitzungsteilnehmer erreichen. Daher bereitet ein Morgen-Cron mit
zugeordneter Geräte-ID das Paket still vor. Es gibt im Webchat weder
eine Morgen-Karte noch eine Vormerkung. Die Befehle bleiben auf den
bisher unterstützten Kanälen verfügbar.

**Discord.** Die Morgen-Karte wartet auf den nächsten verifizierten privaten
Kontakt. Dafür muss `session.dmScope` auf `per-channel-peer` oder
`per-account-channel-peer` stehen. Bei `main` (auch ohne Einstellung)
oder `per-peer` fehlt der Kanal im Sitzungsschlüssel. PLUR1BUS warnt
einmal pro Registrierung. Ist die Karte nachweislich unsichtbar,
bleibt die Vormerkung für den nächsten Kontakt erhalten. Bei einem Fehler
nach Versandbeginn (`failedAfterSend`) kann die Karte bereits sichtbar sein.
Die Referenz bleibt einmal einlösbar und der nächste Kontakt löst keinen
erneuten Versand aus. Ohne abschließende
Rückmeldung des Hosts zählt die Annahme durch die Warteschlange.
Auch wenn der Host die Zustellung erst nach fünf Sekunden bestätigt,
gilt die Karte noch, solange Paket und Vormerkung aktuell sind.

Für die Knöpfe setzt der Discord-Host eine eigene Frist von standardmäßig
30 Minuten und höchstens 24 Stunden. Danach kannst du die Textreferenz
weiter verwenden, etwa `Ja m0123456789abcdef`, solange die Karte aktuell ist
und die Frist des Pakets läuft.

Bei `streaming.mode: "progress"` sendet PLUR1BUS keine Morgen-Karte und
merkt keine vor. Das gilt auch bei ausdrücklich aktivierten Blockantworten.
Eine über `session.identityLinks` umbenannte Discord-ID lässt sich beim
Abholen nicht sicher dem Absender zuordnen. In diesem Fall warnt PLUR1BUS
einmal und legt keine Vormerkung an. Mit
`/plur1bus review show` kannst du die Vorschläge weiterhin prüfen.

Bei Discord gilt zuerst das im Cron angegebene Konto, dann das Discord-Konto
der zuständigen Sitzung, danach eine eindeutige Kontobindung des Agenten
und zuletzt das Standardkonto. Groß- und Kleinschreibung unterscheiden
Konten nicht. Der Host behält den letzten Bindestrich in `work-` bei.
Auch `auto` und `last` sind gültige Kontonamen. Bei unklarer Zuordnung,
einem Kanal oder einer ausdrücklichen Thread-ID entfällt die Karte.
`user:<id>` bezeichnet einen Nutzer. Eine nackte ID zählt nur mit passendem
`allowFrom`-Eintrag als Direktziel.
In einem bereits autorisierten privaten Discord-Dialog genügt für Merge-
und Modellkarten wie bisher die passende Nutzer-ID als `defaultTo` des
gebundenen Kontos.

[Die Konfiguration](configuration.md#private-review-karten) beschreibt die
Zuordnung von Besitzer und Konto. Jede Karte gilt einmal im gebundenen
Dialog. Kann PLUR1BUS den geschützten Paketstand vorübergehend nicht
lesen, kannst du den Knopf nach Behebung des Fehlers erneut drücken.
Frist und Inhaltsprüfung gelten weiter.
Auch nach einem Neustart kann ein verbrauchter Knopf keine weitere
Änderung auslösen.

## Per Befehl

Ohne Paket-ID wählen `show`, `quickapply`, `approve`, `reject`, `snooze`,
`apply` und `explain` immer das zuletzt erstellte Paket. Maßgeblich ist
`createdAt` im geschützten Paket. Nur bei fehlendem oder ungültigem Datum
zählt die Änderungszeit der Datei. Bei Gleichstand entscheidet zuerst der
aktuelle Kartenzeiger, dann die Paket-ID. Auch nach Abschluss oder Verfall
bleibt dieses Paket ausgewählt. So greift ein Befehl ohne ID nie unbemerkt
auf ältere Vorschläge zurück. Ältere Pakete erreichst du über ihre ID.
Die Karte bleibt an ihr eigenes Paket und dessen Inhalt gebunden.

`review show` und `review explain` trennen offene Vorschläge, wartende
Freigaben, Sicherheitsblockaden und fehlgeschlagene Übernahmen. Pro Seite
siehst du bis zu vier Einträge mit ID und passendem Einzelbefehl. Der
Folgebefehl lautet etwa `/plur1bus review explain <Paket-ID> 2`.
Neben der ID stehen Typ, Risiko, Ziel und bei Aufgaben der Aufgabentext.
Lange Aufgaben kannst du mit
`/plur1bus review explain <Paket-ID> task <Eintrags-ID> [Seite]`
vollständig lesen.
Auch nach Abschluss bleiben Fehlergrund und Ziel erreichbar. Verfallene
Freigaben, automatische und manuelle Ablehnungen zählen einzeln.
Für ein abgeschlossenes oder verfallenes Paket selbst
entfallen die Aktionshinweise. Die Hinweise auf andere offene Pakete bleiben.
Der Übernahmehinweis nennt die Paket-ID, wenn das Paket gespeichert ist
und zulässige Vorschläge mit niedrigem Risiko offen sind. Bei einer
ungespeicherten Vorschau entfällt dieser Hinweis.
Ohne Knöpfe bleibt der Hinweis der Morgen-Review ohne ID. Mit
`/plur1bus review approve <Paket-ID> <Eintrags-ID>` gibst du einen
Vorschlag frei. `/plur1bus review apply <Paket-ID>` führt die Freigaben
nach erneuter Prüfung aus.

Bei `approve`, `reject` und `snooze` wirken `all` und `low-risk` nur auf
noch unentschiedene Einträge. Eine frühere Entscheidung änderst du mit
der einzelnen ID. Sammelfreigaben einschließlich ID-Listen erfassen nur
zulässige Vorschläge mit niedrigem Risiko. Ab mittlerem Risiko braucht
jeder Vorschlag eine eigene Freigabe. Alte Freigaben aus 7.29.3 bleiben
gültig, weil damals die Art der Auswahl nicht gespeichert wurde.

Eine Ausnahme sind die allgemeinen Aufgabenvorschläge aus 7.29.3.
Bei Freigabe oder Ausführung prüft PLUR1BUS die damalige Quelle erneut.
`approve` zählt den geänderten Altvorschlag und meldet neu vorgeschlagene
Aufgaben oder eine nicht mehr bestätigte Quelle getrennt. Die neuen
Aufgaben bleiben bis zur Einzelfreigabe offen.
Ist die Quelle unverändert und zulässig, erhält jede erkannte Aufgabe eine neue ID.
Prüfe den Text und bestätige jede gewünschte Aufgabe mit
`/plur1bus review approve <Paket-ID> <neue Eintrags-ID>`. Erst danach
übernimmt `/plur1bus review apply <Paket-ID>` die Aufgabe.
Pro Aufruf entstehen insgesamt höchstens `obsidianBridge.maxItems` neue
Aufgabenvorschläge. Sind noch Aufgaben übrig, nennt die Antwort die
alten IDs zum Fortsetzen. Mit `/plur1bus review approve <Paket-ID> <alte Eintrags-ID>`
setzt du die Prüfung der jeweiligen Quelle fort. So kannst du auch eine
verworfene oder zurückgestellte Altaufgabe in einem offenen Paket erneut
prüfen. Bei einer geänderten Quelle brauchst du ein neues Paket.

Mit `--items <Eintrags-ID>` kannst du `approve`, `reject`, `snooze`,
`apply` und `quickapply` einschränken. Mehrere IDs trennst du durch
Kommas, etwa `--items ID1, ID2` oder direkt `ID1, ID2` nach der Paket-ID.
Ein abschließendes Komma oder eine leere ID bricht den Befehl vor der
Änderung ab. Nach einer Einzelfreigabe beschränkt
der empfohlene `apply`-Befehl die Auswahl auf die freigegebene ID.
Bei sehr langen Listen oder mehrdeutigen eigenen IDs wie `alle` führt
der Hinweis zur Prüfung mit `explain`. Eine wirkungslose Freigabe empfiehlt
keine Übernahme. Erkennt die Belegprüfung vor `reject` oder `snooze` eine bereits gespeicherte Erinnerung
oder einen Löschschutz, nennt die Antwort das Ergebnis.
Die Option `--items` hat Vorrang
vor einer gleichzeitig angegebenen Auswahl. Alle anderen Review-Befehle
lehnen `--items` ab.

Karte und Befehl protokollieren Entscheidung und Übernahme vorab in
`destructive-ops.jsonl`. Der Eintrag nennt Entscheider, Aktion, Paket und
betroffene IDs. Bei Chatbefehl und Karte ist der Entscheider die
authentifizierte Person. Aufrufe über den Operator-Weg, einen Cron oder einen
Gateway-Client (auch Webchat und Control UI) stehen dort als `operator`. Die
Kennung der benannten Sitzung steht dann in `sessionPrincipal`. Frei vergebene IDs werden gehasht.
Notiztexte und Titel bleiben außen vor.

Ein Häkchen in der Obsidian-Datei erteilt keine Freigabe. Beim Speichern
per Review-Befehl oder Karte entfällt im Kurationsprotokoll der gesamte
Eintrag samt Metadaten. Das gilt auch bei Duplikaten und Zusammenführungen.

Im Dashboard unter **Morgen-Review** kannst du **Knöpfe für die Morgen-Review**
abschalten. Der Schalter `review.morningButtons` ist standardmäßig an.
Er ändert weder die automatische Übernahme noch die Verfallsfrist.
Bei ausgeschalteten Morgen-Knöpfen ignorieren Telegram und der
Antwortdialog Referenzen mit `m`-Präfix. Merge- und Modellkarten nutzen
weiterhin ihre bisherigen Referenzen. Die stille Vorbereitung für Discord
und Webchat setzt aktive Morgen-Knöpfe voraus.

## Workspace und Wartungsprüfung

Bei mehreren konfigurierten Workspaces berücksichtigt PLUR1BUS zuerst den
passenden Pfad und danach die Workspace-ID oder einen Alias. Eine Agenten-ID
allein genügt nur bei eindeutiger Zuordnung. Ein ausdrücklich einem anderen
Agenten zugeordneter Eintrag scheidet aus. Auch beim Verfall im globalen
Vault bleiben die Filter für Agent und Workspace wirksam.

Eine blockierte Wartungsprüfung verhindert die Freigabe. Die Übersicht,
die Einzelentscheidung und der Konfliktbericht zeigen den Grund an. Fehlt
ein eigener Grund, nennt die Meldung die Wartungsprüfung.

### Vorschau und Verfall

Mit `morningReview.writeReviewBundle: false` bleibt die Vorschau auch in einem neuen Vault ohne Review-Ordner. Der Doctor meldet vorhandene Dateien an den vorgesehenen Ordnerpfaden. Die Einrichtung prüft in einem bereits markierten Vault auch die Dateitypen der Obsidian-Konfiguration. Der Verfallsdienst kann ein nachweislich unverändertes Anzeigepaar aus einer älteren Version für die spätere Aktualisierung bestätigen. Er selbst schreibt dabei keine Anzeigen oder Erinnerungen.

Bei der einfachen Erklärung mit `memory explain` hat die direkte Angabe des Geltungsbereichs Vorrang. Fehlt sie, liest die Anzeige zuerst die Sichtbarkeit und danach die Herkunft der Neo-Karte.

### Nach unterbrochenen Schreibvorgängen

Eine verspätete Datenbankbestätigung kann den noch laufenden Versandversuch freigeben. Bleibt das Ergebnis des Versands selbst unklar, erfolgt keine automatische Wiederholung. Eine unterbrochene Korrektur lokal gespeicherter Workspace- und Nutzerkarten behält ihre Zählerbuchung für den nächsten passenden Abruf.

Bei der Prüfung gleicher Texte gelten LF, CR und CRLF auch für gleichzeitige Aufrufe als dieselbe Zeilengrenze. Im semantischen Modus bleibt die Verneinung einer Bedingung erhalten. Bei der Themensuche kann die Abfrage weitere Einträge nachladen, wenn vorrangige Originale Kopien verdrängen.

## Aufgaben und Akten im Vault

Nach einem Schreibfehler setzt der Export die Aufgabenübersicht beim nächsten
Lauf fort. Bereits freigegebene Einzelaufgaben und persönliche Ergänzungen
außerhalb des Übersichtsblocks bleiben erhalten. Kann die Bridge den Stand
des Blocks und der JSONL-Datei nicht belegen, meldet sie einen Konflikt.

Projektkennungen wie `C++` und `C#` erhalten bei Bedarf einen Zusatz im
Dateinamen. Die Bridge verschiebt keine Altakten. Verweist eine Speicherkennung
auf mehrere Dateien, lässt der Graph diesen Link aus. Eindeutige Verweise
über die Aktenkennung bleiben möglich.
