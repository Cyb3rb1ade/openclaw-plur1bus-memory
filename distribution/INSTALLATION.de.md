# PLUR1BUS für Hermes installieren

## Verfügbarkeit und Geltungsbereich

**Ab 7.12.47-hermes.0:** Das macOS-PKG enthält den grafischen
Einrichtungsassistenten. Bei älteren Assets startet man nach dem PKG noch
`Install PLUR1BUS.command` in
`/Applications/PLUR1BUS Installer`.

Diese Anleitung beschreibt den Hermes-Installer **7.29.7-hermes.0**.

### Medien einrichten

1. Unter **PLUR1BUS → Medien → Medieneinstellungen** den Medienraum und Bilder oder Audio aktivieren.
2. Für Medienimport und automatisches Erinnern jeweils **An** wählen, die fehlenden Werte prüfen und **Speichern bestätigen**. Bestehende Werte bleiben erhalten.
3. Auf Apple Silicon und Linux unter **Medien** bei Bedarf LiteRT-LM einrichten. Erst nach Bestätigung werden das Modell von Hugging Face und das passende SDK von PyPI heruntergeladen, zusammen bis zu 514 MB. Das Textmodell bleibt unverändert.
4. Das Profil-Gateway nach dem Speichern neu starten. Anschließend den Dienst unter **Medien** starten oder beim nächsten Import starten lassen. Falls beim Import „Startet“ erscheint, nach dem Start aktualisieren und den Import erneut auslösen.
5. Für die Kalibrierung nach einer bekannten Datei suchen und am passenden Treffer die gemessenen Werte prüfen. Die relative Schwelle gilt für beide Medientypen. Beim besten Treffer beträgt sie 100 %, damit werden nur gleich gute Treffer berücksichtigt. Die Kalibrierung lässt sich vor dem Speichern abbrechen.

Automatische Medienverweise erscheinen nur in privaten lokalen Hauptsitzungen. Die gespeicherten Dateien bleiben beim jeweiligen Profil. Der Dienst wird von den Profilen gemeinsam genutzt und endet mit dem Hermes-Prozess, der ihn gestartet hat.
Der macOS-Assistent folgt der System- bzw. App-Sprache. Deutsch und Englisch
sind enthalten; für andere Sprachen gilt Englisch als Rückfall. Auch die
Begrüßungs- und Abschlussseiten des PKG sind übersetzt. Technische
Backend-Protokolle bleiben unverändert. Der angezeigte App-Name lautet auf
Deutsch **PLUR1BUS einrichten**, auf Englisch **PLUR1BUS Setup**; der bisherige
Installationspfad bleibt erhalten.
Maßgeblich für die Verfügbarkeit sind
die veröffentlichten Assets samt Prüfberichten unter dem passenden Release-Tag.
Portable Archive und Python-Wheels sind die
plattformübergreifenden Referenzartefakte. Native Installer sind separat nach
Architektur gekennzeichnet; Signatur und Notarisierung sind je Asset in der
Release-Beschreibung ausgewiesen.

Ältere Hermes-Releases enthalten andere Asset-Sätze. Diese Anleitung gilt nur
für die Assets des jeweiligen Release-Tags; GitHubs automatisch erzeugtes
„Source code“-ZIP ist kein fertiges Installationspaket.

Seit 7.19.2-hermes.3 gelten für fehlende Einstellungen die OpenClaw-Defaults
für Semantic Lens, Merge-Vorschläge, Schicht 1.5, Skill Workshop, Persona Voice
und die Archivierung abgelaufener Erinnerungen. Gespeicherte Profilwerte haben
Vorrang. Im gewählten Profil „Sicher“ bleiben diese Funktionen bei fehlendem
Schalter aus. Jev und Auto-Apply erfordern weiterhin eine ausdrückliche Auswahl.
Dream Echo bleibt aus, bis Hermes dafür eine mit OpenClaw vergleichbare
Begrenzung hat.

Den Jev-API-Schlüssel hinterlegst du für das gewählte Profil unter
**Hermes-Einstellungen → Gedächtnis → PLUR1BUS**. Wähle anschließend unter
**PLUR1BUS → Einstellungen → Speicherung → Speicherweise** ausdrücklich
**Automatisch (Jev)**. Nach dem Gateway-Neustart kann PLUR1BUS neue
Gesprächsinhalte zur Entscheidung über die Speicherweise an api.typesafe.ai
senden.

Downloads ausschließlich unter [GitHub Releases](https://github.com/Cyb3rb1ade/openclaw-plur1bus-memory/releases).
Ein CI-Artefakt oder diese Anleitung ist keine Release-Freigabe. Erst wenn das
entsprechende Hermes-Release veröffentlicht ist, die dort aufgeführten Assets
und deren Prüfsummen verwenden. GitHubs automatisch erzeugtes „Source code“-ZIP
ist ebenfalls **kein fertiges Installationspaket**.

## Welches Paket brauche ich?

Optional ist eine begleitende Installations-/Diagnoseanleitung als
[Hermes Skills Hub-Quelle](https://github.com/Cyb3rb1ade/plur1bus-hermes-skills)
veröffentlicht:

```sh
hermes skills install Cyb3rb1ade/plur1bus-hermes-skills/skills/plur1bus-hermes
hermes skills tap add Cyb3rb1ade/plur1bus-hermes-skills
```

Der Skill ersetzt kein Paket und aktiviert PLUR1BUS nicht. Der zweite Befehl
macht die Community-Quelle im Hub durchsuchbar. Hermes' Scan und
Installationsbestätigung vor der Übernahme prüfen.

`VERSION` steht nachfolgend für die tatsächlich veröffentlichte Hermes-Version.
Die Dateinamen in der Tabelle entsprechen den veröffentlichten oder im
Release ausdrücklich als optional gekennzeichneten Build-Artefakten.

| Zielsystem | Paket / Start | Voraussetzung und Grenze |
| --- | --- | --- |
| macOS Apple Silicon | `plur1bus-VERSION-macos-arm64.pkg` oder entsprechendes ZIP/TAR | Native ARM64-Hermes-Umgebung |
| Windows x64 | `plur1bus-VERSION-windows-x64-setup-unsigned.exe` oder entsprechendes ZIP | Native x64-Hermes-Umgebung; passende Microsoft-C++-Runtime für native Bibliotheken |
| Windows ARM64 | `plur1bus-VERSION-windows-arm64-setup-unsigned.exe` oder entsprechendes ZIP | ARM-Speicher-Wheel-Paar für klassisches CPython 3.13 oder Hermes-PM-Python 3.14; passende releasegebundene PM-Abnahmebelege prüfen |
| Linux x64 / ARM64 | `plur1bus-VERSION.tar.gz` oder ZIP, darin `install.sh` | Native Hermes-Umgebung derselben Architektur |
| WSL2 | Linux-Archiv und `install.sh` **innerhalb der Distribution** | Hermes samt Python innerhalb WSL; keine Windows-Python-Pfade verwenden |

Es gibt also native Installer-Builds. Sie installieren **PLUR1BUS in ein bereits
vorhandenes Hermes**, nicht Hermes selbst, und enthalten keine Modellgewichte.
Die `.exe` bringt Python für den Installationsassistenten mit; die eigentliche
Memory-Laufzeit verwendet weiterhin die ausgewählte Hermes-Python-Umgebung.
Die `.pkg` stellt den Assistenten bereit, aktiviert aber noch kein Profil.

`unsigned` bedeutet: keine Publisher-Signatur bzw. keine zugesicherte
Notarisierung. Prüfsummen ersetzen keine Signatur. Schutzmechanismen wie
Gatekeeper, SmartScreen oder Antivirus nicht global abschalten. Bei einer
Sperre Herkunft und Integrität prüfen und die eigene Sicherheitsrichtlinie
beachten; gegebenenfalls auf signierte Pakete warten.

## Vor jeder Installation

1. Hermes nach dessen [offizieller Anleitung](https://github.com/NousResearch/hermes-agent#readme)
   installieren und einmal einrichten. Hermes muss ohne PLUR1BUS starten können.
2. Tatsächliches Hermes-Home und dessen virtuelles Python-Environment bestimmen.
   Übliche Homes: macOS/Linux/WSL `~/.hermes`, Windows `%LOCALAPPDATA%\hermes`.
   Eigene Installationspfade und `HERMES_HOME` können davon abweichen.
   Bei aktuellen Hermes-Versionen ist die von PM ausgewählte Python-3.14-Umgebung
   maßgeblich, nicht ein eventuell noch vorhandenes älteres `hermes-agent/venv`.
   PLUR1BUS deklariert seine Python-Pakete im Plugin-Verzeichnis, damit Hermes
   sie bei späteren PM-Umgebungsgenerationen erneut berücksichtigt. Python 3.14
   unterstützt NumPy 2.4.3–2.5.x sowie passende native ONNX-/Tokenizers-Abhängigkeiten;
   Jina-Nano-ONNX und BGE-ONNX können ohne kundenspezifischen Tokenizers-Fork
   betrieben werden. Auf Plattformen mit unterstütztem Transformer-Stack bleibt
   auch dieser als separater Provider verfügbar. Vorhandene Provider- und
   Modellkonfiguration wird nicht stillschweigend auf einen anderen Provider
   umgestellt.
3. Bestehende Konfiguration, Memory-Daten und Python-Environment sichern.
   Der Installer sichert geänderte Plugin-/Konfigurationsdateien, aber erstellt
   **kein vollständiges Backup der Python-Abhängigkeiten**.
4. Passendes Paket und die zugehörigen veröffentlichten Prüfsummen herunterladen.
   Vor dem Entpacken/Start abgleichen:

   ```sh
   # macOS: Ausgabe mit dem Eintrag im veröffentlichten SHA256SUMS vergleichen
   shasum -a 256 /Pfad/zum/Paket.zip
   # Linux/WSL
   sha256sum /Pfad/zum/Paket.tar.gz
   ```

   ```powershell
   # Windows: Hash mit dem veröffentlichten Eintrag vergleichen
   Get-FileHash -Algorithm SHA256 -LiteralPath 'C:\Pfad\zum\Paket.zip'
   ```

5. Vor dem bestätigten Schreibschritt Desktop, Gateway, CLI-Sitzungen und
   Hintergrundjobs stoppen, die die betroffenen Daten oder das gemeinsame
   Hermes-Environment verwenden. Als normaler Hermes-Benutzer arbeiten, nicht
   den PLUR1BUS-Assistenten pauschal mit `sudo`/als Administrator starten.

## macOS: Apple Silicon

Der neue grafische Assistent benötigt macOS 13 oder neuer auf Apple Silicon.
Die Einrichtung hat zwei klar getrennte Schritte:

1. **PKG öffnen und installieren.** Der Apple-Installer legt die App
   **PLUR1BUS einrichten** unter Programme ab. Start- und Abschlussseite weisen
   ausdrücklich darauf hin: Noch kein Hermes-Profil wurde eingerichtet.
2. **Programme → PLUR1BUS einrichten öffnen.** Kein Terminal nötig:
   - Hermes-Home bestätigen oder über die Ordnerauswahl wählen; **Profile erkennen** klicken.
   - Alle vorhandenen Profile sind vorausgewählt. Alternativ **Nur Standardprofil
     (default)** klicken oder einzelne Profile an-/abwählen. Aktivierungsstatus
     und unvollständige Aktivierungen werden pro Profil angezeigt.
   - **PLUR1BUS aktivieren** ist vorausgewählt. Dies setzt den Memory-Provider
     sowie `memory.memory_enabled=true` und aktiviert Hauptplugin, Dashboard
     und Controls. Abwählen bedeutet
     ausdrücklich „nur Dateien installieren“, nicht „PLUR1BUS verfügbar machen“.
   - **Installationsplan prüfen**, konkrete Profile kontrollieren, betroffene
     Hermes-Laufzeiten beenden und **Jetzt installieren und aktivieren** klicken.
   - Erfolgsmeldung abwarten und Hermes neu starten. Modelle/Zugangsdaten werden
     nicht automatisch eingerichtet; bestehende Modelle und Erinnerungen bleiben erhalten.

Der Assistent zeigt während der Einrichtung das aktuelle Profil und die Dauer
des Schritts. Er findet auch das von Hermes PM ausgewählte Python einer frischen
Hermes-Installation. Bei PM-verwalteten Installationen prüft er vor dem Staging, ob ein
Gateway läuft oder Hermes noch einen Umgebungswechsel abschließt. Auf macOS
prüft er zusätzlich, ob die Dateisystem-Synchronisierung von Hermes antwortet.
Scheitert diese Vorprüfung, zeigt der Assistent den Grund in den Details an.
Bei Hermes 0.23.0 verwendet die Installation auf macOS nach Prüfung der
PM-Dateien die Volume-Synchronisierung für ihre Hermes-PM-Prozesse. Der
Installer protokolliert diese Auswahl im Installationsjournal.
Bei einer Unterbrechung während der Übernahme enthält das Backup-Journal das
zuletzt begonnene Profil. Den dort dokumentierten Vorgang vor einem neuen Lauf
prüfen und eine ausstehende Hermes-Veröffentlichung mit Hermes PM auflösen.

**Die Auswahl ist im grafischen PLUR1BUS-Assistenten, nicht auf Apples
PKG-Komponentenseite.** Er läuft als normaler Benutzer und verändert kein
erratenes Benutzerprofil aus einem privilegierten PKG-Skript heraus.
Für später angelegte Profile denselben Assistenten erneut öffnen. Die Auswahl
„alle“ gilt nur für die konkret aufgelisteten, bestehenden Profile.

Die Desktop-Oberfläche ist bei Hermes appweit. Existiert bereits eine gemeinsame
PLUR1BUS-Oberfläche im Root-Verzeichnis, kann auch ein Update nur eines benannten
Profils diese UI-Dateien aktualisieren. Der Plan zeigt diese zusätzlichen
Frontend-Pfade unter `sharedDesktop`; sie sind gesichert und zurückrollbar.
Das aktiviert **nicht** das Standardprofil und ändert dort weder Provider noch
Erinnerungen. Alte Materialisierungsmarker werden wiederherstellbar aus dem
aktiven Pfad genommen, damit Hermes beim Neustart nicht den gesamten UI-Ordner
einschließlich eigener Zusatzdateien ersetzt.

Alternativ das zur Architektur passende ZIP/TAR in einen neuen Ordner entpacken,
im Terminal in den enthaltenen Ordner `plur1bus-VERSION` wechseln und starten:

```sh
sh ./install.sh
```

Dieses Release bietet keine Intel-Mac-Edition. Keine unter Rosetta laufende
Python-Umgebung als native Apple-Silicon-Installation verwenden.

## Windows x64

Die passende `...windows-x64-setup-unsigned.exe` als normaler Benutzer öffnen.
Sie startet einen **Terminalassistenten**, keinen vollständig grafischen Wizard.

Alternative ohne `.exe`: ZIP vollständig entpacken, PowerShell im enthaltenen
Ordner öffnen und den Installer direkt mit dem vorhandenen Hermes-Python starten:

```powershell
# Beispiel für das Standard-Home; bei anderer Installation anpassen.
$HermesPython = Join-Path $env:LOCALAPPDATA 'hermes\hermes-agent\venv\Scripts\python.exe'
& $HermesPython .\installer.py --interactive
```

Damit ist keine Änderung der PowerShell-ExecutionPolicy nötig. `install.ps1`
ist ein zusätzlicher Launcher, wenn lokale Richtlinien dessen Start erlauben.

Bei `WinError 1114`, `c10.dll` oder ähnlichen nativen Ladefehlern zunächst den
Import im **betroffenen** Python prüfen und die
[offizielle Microsoft Visual C++ Runtime](https://learn.microsoft.com/en-us/cpp/windows/latest-supported-vc-redist)
kontrollieren. Der Fehler allein beweist keine einzelne Ursache. Keine DLLs von
Download-Sammelseiten beziehen und nicht blind Torch downgraden. Nach einer
Reparatur den Plan neu erstellen und die vollständige Installation erneut prüfen.

## Windows ARM64

Das native ARM64-Paket verwenden, nicht die x64-Ausgabe unter Emulation. Es gibt
getrennte, ABI-passende Speicher-Wheel-Paare: **CPython 3.13 ARM64 mit
Standard-GIL** für klassische Hermes-venvs und **CPython 3.14 ARM64** für die
von aktuellem Hermes PM ausgewählte Laufzeit. Niemals Wheels zwischen diesen
ABIs austauschen. Das Paket installiert weder Hermes noch ersetzt es ein
vorhandenes x64-Python automatisch.

Das CPython-3.13-Paar für klassisches Hermes steht im Bundle-Manifest unter
`nativeDependencies["win32/ARM64"]` und im Installationsplan unter
`nativeWheels`. Das separate CPython-3.14-Paar für Hermes PM steht unter
`pmNativeDependencies["win32/ARM64/cp314"]`, wird als Plugin-Quelle für PM
mitgeliefert und erscheint im Plan unter `pmNativeWheels`—nicht unter
`nativeWheels`. Der Plan muss den tatsächlich ausgewählten Interpreter samt
Architektur und das passende Wheel-Paar zeigen.

Vor der PM-Aufnahme kann Hermes CPython 3.14 `ruamel.yaml` statt PyYAML
bereitstellen; der Installer liest und schreibt Configs dann mit dem Safe-
Backend-Fallback, ohne vorab Pakete in die PM-Umgebung zu installieren. Die zwei
freigegebenen ARM-Wheels werden checksumgebunden und versionsgebunden gemeinsam
unter `<Hermes-Home>/.plur1bus-managed/native-wheels/` abgelegt. PM-Profile
verweisen auf dieselben absoluten Wheelpfade; diese liegen außerhalb der PM-
Generationen und werden vor jedem Sync erneut geprüft. Bei Rollback bleiben die
geteilten Cachedateien absichtlich erhalten, da eine veröffentlichte PM-
Generation sie noch referenzieren kann. Der Installer führt dafür keine
automatische Cachebereinigung durch.

Wenn ein nicht ausgewähltes, aktives Profil noch eine ältere oder abweichende
PLUR1BUS-Version beziehungsweise nicht-kanonische native Wheelquellen nutzt,
verweigert der Plan die profilweise Aktualisierung. Dann alle aktiven Profile
gemeinsam auswählen; ein default-only-Vorgang ändert unselektierte Profile nicht.

Hermes-PM-Installation gilt nur für eine konkrete Release-Version als
abgenommen, wenn deren releasegebundene Acceptance-Belege die erfolgreiche
PM-Aufnahme in die ausgewählte CPython-3.14-Umgebung und den installierten
Runtime-Smoke nachweisen. Dazu `hermes-pm-acceptance.json` gemeinsam mit
`source-pinned-provenance.json` und `native-executable-plan.json` aus dem
Abnahme-Artefakt dieser Release prüfen; Paket-/Quellrevision und PM-Wheel-Paar
müssen dazu passen. Der Storage-Lauf `37129076589` belegt nur native
Speicherfunktion, keine PM-Aufnahme. Fehlen passende, erfolgreiche Belege,
PM-Unterstützung für diese Release nicht als bestanden behandeln. Siehe den
[Release-Abnahmenachweis](ACCEPTANCE.md). Eine Interpreter- oder
`--python`-Ausweichlösung umgeht keine Ablehnung.

Python 3.14 unterstützt NumPy 2.4.3–2.5.x. Tokenizers kommt als reguläres PyPI-Wheel mit
CPython-3.10+-Stable-ABI; ein kundenspezifischer Tokenizers-Fork ist nicht nötig.
Lokale Jina-Nano- und BGE-Rerank-Inferenz läuft über ONNX, nicht über Torch.
Für Windows ARM64 wird keine automatische Torch-Installation versprochen;
konfiguriere ONNX oder einen unterstützten Remote-Provider.
Ein optionaler separater ARM-Desktop-Launcher ist im
[technischen Installer-Handbuch](README.md#additional-native-windows-arm-desktop-launcher)
beschrieben. Auch dieser setzt einen bereits vorhandenen ARM64-Hermes-Desktop
voraus. Eine vollständig automatische Hermes-ARM-Neuinstallation wird nicht versprochen.

## Linux und WSL2

Archiv in einen neuen Ordner auf dem Linux-Dateisystem entpacken. Im enthaltenen
Ordner `plur1bus-VERSION` ausführen:

```sh
sh ./install.sh
```

Hermes-Python benötigt mindestens Version 3.11 und passende native Abhängigkeiten.
Bei frischem Linux-x64-Environment zeigt der Plan eine CPU-Torch-Installation;
eine bestehende Torch-Ausgabe wird erhalten. ARM64 benötigt die für seine
Architektur verfügbaren Abhängigkeiten. Ein erfolgreicher x64-Test ist kein
ARM64-Nachweis.

In WSL gehört das Backend samt venv und Memory-Daten ins Linux-Dateisystem,
nicht in einen Windows-Python-Ordner. Für einen zusätzlichen Windows-Desktop
im dortigen Assistenten **Desktop UI only** auswählen. Das kopiert nur die
Oberfläche: Backend, Provider-Aktivierung und Modellkonfiguration müssen separat
innerhalb WSL eingerichtet werden. Ein funktionierender, profilrichtig
verbundener Hermes-Backend-Endpunkt ist weiterhin Voraussetzung. Für Hermes
ist kein `npm install` des OpenClaw-Plugins erforderlich.

## Die Fragen des Assistenten

1. **Hermes root home:** vorhandenes Home auswählen, nicht das entpackte Paket.
2. **Install for which profiles:** `all` für alle bestehenden Profile ist im
   neuen Terminalassistenten vorausgewählt. Alternativ `default` oder ein
   vorhandenes benanntes Profil eingeben. Es werden keine Profile angelegt.
3. **Desktop UI only:** normalerweise Nein; Ja nur für die getrennte Oberfläche
   eines bereits separat betriebenen WSL-/Remote-Backends.
4. **Hermes venv Python executable:** tatsächliches passendes venv-Python wählen.
5. **Operation:** `install` für Paketinstallation; Modellwechsel ist ein anderer Vorgang.
6. **Install AND activate PLUR1BUS:** Ja ist im neuen Terminalassistenten
   vorausgewählt (`Y/n`). Nein installiert nur Dateien und erhält die bisherige
   Aktivierung. Ein widersprüchlicher Provider-/Plugin-Status wird im Plan gewarnt.
7. Plan auf Version, Home, Profile, Architektur und Abhängigkeiten prüfen.
   Erst nach Stoppen der betroffenen Laufzeiten `INSTALL` eingeben.

Pip-Abhängigkeiten können von mehreren Profilen gemeinsam genutzt werden, auch
wenn die Plugin-Dateien profilbezogen installiert werden. Fehlgeschlagene
Abhängigkeitstests nicht mit `--no-deps` übergehen. Erfolgreiche Installation
meldet den Backup-/Receipt-Pfad. Danach Hermes selbst neu starten.

## Nachkontrolle, Modelle und Wiederherstellung

- In jedem aktivierten Profil PLUR1BUS öffnen, Profil-/Agent-Identität prüfen,
  Seite aktualisieren und zwischen Profilen wechseln. Je nach Hermes-Version
  ist die Navigation über Sidebar, Statusleiste oder Befehlspalette erreichbar.
- Bei fehlender Oberfläche **PLUR1BUS: Desktop-Kompatibilität prüfen** aufrufen.
  Ein inkompatibles Hermes-Binary bekommt durch Paketinstallation nicht
  automatisch eine neue Sidebar-API. Der Host-Helper ist eine getrennte,
  manuell geprüfte Build-Vorbereitung; er ersetzt oder startet die installierte
  App nicht automatisch. Hermes 0.23 leitet Profil-APIs selbst weiter.
  In der lokalen Desktop-App lassen sich PLUR1BUS-Einstellungen im gewählten
  Profil prüfen und speichern. Für Modell- und Speichermigrationen über eine
  weitergeleitete Verbindung das Zielprofil als Backend-Startprofil öffnen.
  `--modern-profile-api` ist für ältere, im Plan
  als kompatibel ausgewiesene Hermes-Quellen vorgesehen.
  Details und Grenzen stehen im [technischen Installer-Handbuch](README.md).
  Nach Prüfung der Quelle kann der Helper aus dem entpackten Paket zunächst
  nur einen Plan anzeigen:

  ```sh
  python helpers/plur1bus-desktop-host.py --source /absoluter/hermes-agent-checkout \
    --output-root /absoluter/build-ordner --modern-profile-api
  ```

  Für den Build dieselben Argumente mit `--apply --confirm HASH_AUS_DEM_PLAN`
  wiederholen. Der Build bleibt isoliert und muss separat geprüft werden;
  es gibt keine automatische Patch-Auswahl, Installation oder Ersetzung der
  signierten Hermes-App.
- Mit einer harmlosen Test-Erinnerung tatsächlich **Speichern und Abrufen**
  prüfen. Ein erfolgreiches Speichern/Queueing allein belegt noch keinen Capture.
- Embedding-/Reranking-Provider werden durch das Paket nicht automatisch
  gewechselt. Modellgewichte und gegebenenfalls Zugangsdaten/Lizenzzustimmung
  sind separat erforderlich. Neue, noch uninitialisierte Stores sind nicht mit
  einem funktionsfähigen Recall gleichzusetzen.
- Unter **Provider & Dimensionen** Änderungen erst planen und bestätigen.
  Embedding-Wechsel benötigen Re-Embedding, auch bei gleicher Dimension.
  Vorhandene Daten nicht durch eine leere Datenbank ersetzen. Remote-Migration
  überträgt Memory-Inhalte und kann Kosten verursachen.
- Bei Fehlern das Journal unter `<Hermes-Home>/plur1bus-install-backups/`
  sichern und prüfen. Dateibackups rollen keine pip-Änderungen oder späteren
  Memory-Migrationen zurück. Details zu Plan, Staging, Aktivierung und Rollback
  stehen im [technischen Installer-Handbuch](README.md).

Die Release Notes sind maßgeblich für die **tatsächlich getesteten** Plattformen,
bekannte Einschränkungen und verfügbare Assets. CI-Erfolg, Installation,
Oberflächentest und realer Modellbetrieb sind getrennte Prüfschritte.

## Medienraum und lokale Modelle in 7.27.3

Der Installer ändert keine Modellwahl und migriert keine vorhandenen Vektoren.
Unter **PLUR1BUS → Einstellungen → Medienraum** kannst du Bild und Audio einzeln
zulassen. Speichere die vorgeschlagenen Grenzwerte für Eingabegröße, Dateigröße
und Speicherplatz sowie Pixelzahl oder Audiodauer. Ein Testlauf prüft die Datei
ohne Speicherung. Erst der Modus **An** speichert sie.

Für die Suche und den Import im Modus **An** muss der lokale LiteRT-LM-Dienst
laufen. Auf macOS und Linux verwenden alle Profile denselben Dienst und getrennte
Medienindizes. Das Modell gehört nicht zum Installer.
Lade für den Dienst die Datei
[embeddinggemma-2-740m.litertlm](https://huggingface.co/litert-community/embeddinggemma-2-740m-litert-lm)
herunter. Verwende eine eigene Python-Umgebung mit installiertem PLUR1BUS-Hermes-Wheel
und passe den Pfad zur Modelldatei an.

    python -m pip install 'litert-lm-api==0.20.1'
    python -m plur1bus_hermes.litert_embedding --socket-path "$HOME/.hermes/plur1bus/litert/embed.sock" --model-file /Pfad/zu/embeddinggemma-2-740m.litertlm

Der Dienst prüft die SHA-256-Summe beim Start. Lass ihn laufen, solange die
Profile das Modell verwenden. Das Textmodell lässt sich unabhängig davon unter
**Modelle & Speicher** wechseln. Bei vorhandenen Erinnerungen zuerst den
Migrationsplan prüfen. Alte, noch nicht aktivierte Pläne mit separater
Metadatentabelle bitte neu erstellen.

## Ausweichmodelle für KNOWLEDGE.md

Unter **Einstellungen → Wissen → Tokenlimit für KNOWLEDGE.md** siehst du für
den aktiven Agenten die Reihenfolge der Ausweichmodelle. Das Ausgabelimit
lässt sich hier ändern. Die Liste selbst wird in der Plugin-Konfiguration
festgelegt. Die Standardeinstellung ist eine leere Liste.

```json
{
  "schicht15": {
    "knowledgeFallbackModels": [],
    "agents": {
      "writer": { "knowledgeFallbackModels": ["local/second"] }
    }
  }
}
```

Dieses Beispiel setzt eine bereits eingerichtete Modellroute `local/second`
unter `llmRouter.modelRoutes` voraus. Jede Route hat ihren eigenen Endpunkt
und gegebenenfalls einen eigenen Zugang über `apiKeyEnv`. Die Liste eines
Agenten ersetzt die globale Liste. Mit `[]` lässt sich der Wechsel für diesen
Agenten abschalten. Neu eingerichtete Modellrouten brauchen einen Neustart.

Nur eine Ablehnung löst den Wechsel aus. Bei der Verdichtung erhält das
Primärmodell zuerst eine Klarstellung. Danach bekommt jedes Ausweichmodell
höchstens einen Versuch mit der ursprünglichen Aufgabe und demselben
Ausgabelimit. Bei Zeitüberschreitung, fehlender Berechtigung, abgeschnittener
oder zu stark gekürzter Antwort endet der Lauf. Unbekannte Modellnamen werden
mit einer Warnung übersprungen. Jeder ausgewählte Anbieter kann den vollständigen
zu bearbeitenden Text und die neuen Karten erhalten und Kosten verursachen.

Ab 85 % der Ausgabekapazität oder bei zu wenig Platz für die freigegebene
Karte verdichtet Hermes den bisherigen Inhalt vor der Übernahme. Danach prüft
es den verfügbaren Platz erneut. Beide Schritte werden gemeinsam erst nach
erfolgreicher Prüfung der bisherigen und der neuen Inhalte gespeichert.
Die nachträgliche Verdichtung entfällt.

## Beim Update auf 7.29.7 für Hermes

Wähle deine bisherigen Profile aus. Der Installer liefert Controls für Chatbefehle und private Freigaben mit. Schließe eine unterbrochene Wiederherstellung im alten v1-Format vor dem Update ab. Für eine noch nicht aktivierte v1-Umrechnung brauchst du einen neuen Plan. Bereits aktive Speicher bleiben lesbar. Das Update startet keine Umrechnung.

1. Wähle das gewünschte Profil und öffne **PLUR1BUS → Einstellungen → Obsidian**. Prüfe vor dem Einschalten die Zustellung. Die Stufe „Lebendig“ kann Prüfungen für einen eingerichteten Arbeitsbereich still vorbereiten. Ein ausdrücklich aktivierter Zeitplan sieht normalerweise eine Ankündigung vor. Wähle „Still“, wenn du keine Nachricht möchtest. Automatische Übernahmen erfordern eine eigene Freigabe.
2. Im bestätigten Privatchat kannst du `/plur1bus obsidian morning-review`, `/plur1bus review backlog` und `/plur1bus evening` verwenden. Die Tagespflege lässt offene Prüfungen standardmäßig nach sieben Tagen verfallen, auch wenn die Ordnerbeobachtung ausgeschaltet ist. Ohne eingerichtete Jobs nutze die manuellen Befehle.
3. Unter **Modelle & Speicher → Provider-Einstellungen öffnen** in Hermes Desktop siehst du Ziel, Profil und Platzbedarf. Beende konkurrierende Dienste nach dem Hinweis im Fenster. Sichere und prüfe den umgerechneten Textspeicher vor der Aktivierung. Für unterbrochene Medienläufe wähle **Medien → Umrechnung fortsetzen**. Beim Verwerfen einer unfertigen Umrechnung entfallen nur die Zwischenergebnisse dieses Laufs.

Der [Funktionsabgleich](https://github.com/Cyb3rb1ade/openclaw-plur1bus-memory/blob/codex/hermes-distribution-7297/docs/audits/hermes-7.29.7-coverage.md) beschreibt die Besonderheiten der Hermes-Version.

## Beim Update auf Hermes 7.29.2

Gespeicherte Einstellungen und vorhandene Karten bleiben erhalten. Bereits versandte
Hermes-Karten gelten bis zu ihrer ursprünglichen Frist. Ein Klick, der vor dem
Update ohne Wirkung blieb, wird nicht automatisch wiederholt. Öffne den offenen
Vorschlag im ursprünglichen Privatchat und prüfe die Vorschau vor der Bestätigung.
Für einen Erinnerungsvorschlag braucht Hermes weiterhin die ID der Zielkarte.

Ältere fehlgeschlagene Speichervorgänge ohne eindeutige Chat-Zuordnung bleiben
in der Warteschlange. So kann kein anderer Chat diese Einträge übernehmen.

## Private Freigaben in Hermes

Wähle zuerst das gewünschte Profil und öffne **PLUR1BUS → Einstellungen → Private Freigaben**.
Die Schalter für Merge-Vorschläge und Bestätigungskarten lassen sich getrennt
speichern. Beide sind standardmäßig an. Ein ausgeschalteter Schalter stoppt
den jeweiligen Versand. Er gibt dem Modell keine zusätzlichen Rechte.

Der vollständige Installer liefert auch **PLUR1BUS Controls**. Aktiviere
beide Plugins im gewünschten Profil. Hermes und PLUR1BUS müssen den
Absender zulassen. Die Einrichtung ändert keine Telegram-Freigaben.

- Öffne einen Modellvorschlag im ursprünglichen Privatchat mit
  `/plur1bus review-op <id>` oder tippe auf die Karte.
- Mit `/plur1bus curation merges list` siehst du offene Zusammenführungen.
  `/plur1bus curation merges preview <id>` zeigt die Quellen und das Ergebnis.
  Ab sechs Vorschlägen erhältst du in Telegram eine Übersicht.
- Lies die Vorschau bis zur letzten Seite. Erst dort kannst du bestätigen.
  Persönliche Bestätigungscodes gehören ausschließlich in den Privatchat.
- Discord und Slack unterstützen verifizierte Direktnachrichten mit
  `Ja <Referenz>` oder `Nein <Referenz>`. Dafür muss der Besitzer dem Agenten
  unter `recall.contextWeighting.owners.<agentId>` ausdrücklich zugeordnet sein,
  zum Beispiel mit `["discord:123456789"]`. In Slack ist die Referenz erforderlich.

Offene Vorschläge verfallen nach 24 Stunden ohne Ausführung. Nach einem Neustart
kannst du offene Vorschläge weiter prüfen. Nach dem Wiederherstellen eines Backups
sind frühere Freigaben ungültig. Unbestätigte kritische Erinnerungen bleiben beim
Abruf ausgeblendet. Nach 24 Stunden ohne Antwort macht die nächste Wartung daraus
gewöhnliche Notizen.
