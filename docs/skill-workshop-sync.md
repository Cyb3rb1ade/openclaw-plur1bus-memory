# Skill-Workshop-Abgleich und archivierte Ziele (7.27.0)

Seit OpenClaw 2026.12 ändert der Skill Workshop Skills sofort und macht jede Änderung rückholbar. Der Kurator archiviert Skills, die 30 Tage nicht benutzt wurden; eigene Entwürfe von OpenClaw (Modus `propose`) warten in einer Warteschlange von höchstens 50. Diese Seite beschreibt, was PLUR1BUS davon mitbekommt, was es selbst tut und was dafür eingeschaltet werden muss.

## Was immer gilt (Fehlerbehebung, kein Schalter)

- **Archiviertes Ziel:** Ein Update-Vorschlag auf einen Skill, den der Workshop archiviert hat, lässt sich nicht freigeben. PLUR1BUS erkennt das (`workshop_target_archived`) und sagt es im Dashboard und in Telegram mit Skillname und Weg zurück, statt „Der Skill Workshop hat die Änderung abgelehnt“. Ablehnen geht weiter und liest nie live. Ein Create unter dem Namen eines archivierten Skills bleibt zulässig und legt neu an.
- **Weitere typisierte Meldungen:** `workshop_base_changed`, `workshop_revision_changed`, `workshop_draft_queue_full`, `workshop_invalid_name`, `workshop_too_large`, `workshop_target_exists`.
- **Miner:** Er überspringt archivierte Namen (Zähler `skippedArchivedTarget`) und merkt sich dauerhaft gescheiterte Veröffentlichungen 3 Tage (`archived_target`, `publish_failed`), statt es jede Nacht neu zu versuchen. Ist die Entwurfswarteschlange voll, ruft der Rest des Laufs den Host nicht mehr auf (`workshopQueueFull`).
- **Zurückziehen:** „Zurückziehen“ eines angewandten Skills läuft über `skills.workshop.archive` (rückholbar) und schreibt einen Audit-Eintrag, statt das Verzeichnis zu löschen. Der alte Pfad `skills/` behält sein Verhalten.
- **Zurückgezogene API:** `skills.proposals.*` wird nicht mehr bei jedem Lauf zuerst probiert (Merker je Host-Objekt, 6 Stunden).

## Was nur mit Option gilt

Alles Weitere ist **aus**, solange `skillMiner.hostSync.enabled` nicht `true` ist. Ohne den Schalter fragt PLUR1BUS den Host nicht öfter als bisher, lädt das Sync-Modul nicht und schreibt weder Präfix noch Change-Ids.

| Schlüssel | Default | Wirkung |
| --- | --- | --- |
| `skillMiner.hostSync.enabled` | `false` | Liest Änderungsfeed und Liste des Workshops, zeigt sie im Dashboard und in Telegram, schaltet die Aktionen unten frei. |
| `skillMiner.hostSync.minRefreshSeconds` | `300` (30 bis 3600) | Mindestabstand zwischen zwei Host-Runden (Dashboard-Öffnen, Befehle). Es gibt keinen eigenen Timer. |
| `skillMiner.autoApplyMinConfidence` | aus (`null`) | Auto-Apply wendet nur an, wenn die Konfidenz mindestens so hoch ist. Wirkt zusätzlich zur Belegregel (UND), ersetzt sie nie. Geschützte Einstellung (Admin). |

### Was gelesen wird

Eine Runde ist ein Aufruf `changes` (`limit: 500`, nie `beforeMs`) und ein Aufruf `list`. Sie läuft vor dem Miner-Lauf, beim Öffnen des Dashboards (mit Zeitgrenze 2,5 s, danach gilt der gespeicherte Stand), auf Zuruf (Knopf „Aktualisieren“, `/plur1bus skills host`) und nach eigenen Schreibaktionen. Entwurfsinhalte werden nur für fremde Entwürfe gelesen, höchstens 10 je Runde.

Der Stand liegt in einer Nebendatei, nie im Ledger: `<Ledger-Verzeichnis>/.adaptive-learning/skill-workshop-sync.json` (Datei `0600`, Verzeichnis `0700`). Sie enthält nur Metadaten (höchstens 200 Ereignisse, 500 gesehene Change-Ids, Skill-Zustände, Entwurfsliste). Texte des Hosts sind unvertrauenswürdig und werden gekürzt und von Steuerzeichen befreit. Die Datei lässt sich löschen; die nächste Runde baut sie neu auf.

Der Feed wird als Menge abgeglichen, nicht „bis zur bekannten Id“: Der Host trägt Zeilen verschiedener Skills nicht streng in zeitlicher Reihenfolge ein. Fehlt jede bekannte Id in der Antwort, meldet PLUR1BUS eine Lücke (`gap`, bei 500 Zeilen; sonst `feed_reset`) und zeigt eine Warnung.

### Herkunft

Jedes Ereignis trägt eine Herkunft: Kurator, Review, Agent, Nutzer oder PLUR1BUS. „PLUR1BUS“ gilt nur mit Beleg: die Change-Id stammt aus einer eigenen Aktion oder steht im Ledger (`openClawWorkshop.changeId`, `retireChangeId`). Das Präfix `PLUR1BUS skill miner:` im Entwurfsgrund ist nur ein Anzeigehinweis und gibt nie Rechte. Das Präfix und die Ledger-Ids schreibt PLUR1BUS nur bei eingeschaltetem Abgleich; Aktionen aus der Zeit davor erscheinen als „Nutzer“.

### Dashboard (PLUR1BUS-App, Tab „Skills & Kuratierung“)

- Karten zeigen den Host-Zustand: „Ziel archiviert“ (Update auf archivierten Skill), „Im Workshop archiviert“, „Im Workshop nicht gefunden“.
- **Wiederherstellen und freigeben** (nur Admin, mit Dialog) ersetzt „Freigeben“, wenn das Ziel archiviert ist.
- Der Abschnitt „Im Workshop passiert“ zeigt je Agent Host-Modus, letzten Abgleich, Warnungen (Lücke, Hostfehler, Warteschlange ab 40 von 50, Kurator auf `auto`), die letzten 20 Ereignisse und die **Entwürfe von OpenClaw** mit Auszug. **Übernehmen** und **Verwerfen** gibt es nur mit Admin-Recht und Dialog; „Aktualisieren“ braucht nur Schreibrecht und liest nur.
- Ein Entwurf wird als „Skill seit dem Entwurf geändert“ markiert, wenn der Skill nach dem Entwurf eine Änderung hatte. Die Übernahme überschreibt dann diese Änderungen und braucht die ausdrückliche Bestätigung (`apply-draft-overwrite`). Fehlt die Feed-Auskunft, gilt der Entwurf als veraltet. Zielt ein Entwurf auf einen archivierten Namen, legt der Host den Skill neu an; der Dialog sagt das.
- Die SSR-Seite zeigt dieselben Zustände nur lesend (eine Zeile „Workshop sync“ je Agent, Abzeichen auf den Karten). Aktionen gibt es dort nicht.

### Wiederherstellen und freigeben

Die Schritte laufen immer frisch auf dem Host-Stand, auch zwischen Anzeige und Klick oder `skills restore` und `skills confirm`:

1. Der Vorschlag muss ein offenes, gebundenes Update sein; der Zielskill muss archiviert sein (`live === false`).
2. Die neueste Archivversion wird gelesen und gegen den Basis-Hash des Vorschlags geprüft; sonst `workshop_base_changed`, nichts wird angerührt.
3. Direkt vor dem Restore prüft ein frischer `list`-Aufruf, dass der Name nicht inzwischen live ist (der Host-Restore würde einen lebenden Skill ersetzen).
4. `restore`, danach die normale Freigabe. Scheitert sie, bleibt der Skill wiederhergestellt und der Vorschlag offen (`workshop_restored_not_applied`); nichts wird zurückarchiviert.

Zwischen Schritt 3 und 4 bleibt ein Fenster von einem Host-Aufruf, weil der Host keinen Vergleich-und-Setze-Aufruf hat. Die Sicherungsversion des Hosts macht ein dazwischen entstandenes Überschreiben rückholbar.

### Telegram

| Befehl | Wirkung |
| --- | --- |
| `/plur1bus skills host` | Liest den gespeicherten Stand (bei altem Stand eine Runde mit 4 s Zeitgrenze): Hostmodus, Ereignisse der letzten 7 Tage, archivierte Skills, fremde Entwürfe. Ohne Option: Hinweistext, kein Hostaufruf. |
| `/plur1bus skills restore <id>` | Prüft Vorschlag und Archivzustand zur Anzeige und legt eine Bestätigung an. Nur von Hand getippter Zug und `operator.admin`. |
| `/plur1bus skills confirm <nonce>` | Führt Wiederherstellen und Freigeben aus, mit allen Prüfungen neu. |

`skills review` markiert archivierte Ziele und gehaltene Vorschläge aus dem gespeicherten Stand, ohne Hostaufruf. Fremde Entwürfe lassen sich in Telegram nicht übernehmen oder verwerfen (Dashboard oder `/learn drafts` in OpenClaw).

### Konfidenz-Schwelle

Mit `skillMiner.autoApplyMinConfidence` wartet ein Vorschlag mit zu niedriger Konfidenz auf die Freigabe, auch wenn die Belege für Auto-Apply reichen. Fehlende oder nicht endliche Konfidenz gilt als unter der Schwelle. Der Haltegrund steht in der Karte, auf der SSR-Seite und in `skills review`. Eine Freigabe durch einen Menschen ignoriert die Schwelle. Ungültige Werte (außerhalb 0 bis 1, Text, `NaN`) schalten sie aus und werden im Log gemeldet.

## Default: PLUR1BUS leads

Auf einer Installation mit PLUR1BUS ist PLUR1BUS standardmäßig das führende Skill-System (Entscheidung S-5, eine ausdrückliche Ausnahme von der Regel „Neues nur als Option“, wie beim Recall-Filter). Der Stand besteht aus **zwei Werten**:

| Wert | Pfad | Wirkung |
| --- | --- | --- |
| Kurator-Modus | `plugins.entries.skill-workshop.config.autonomous.mode = "propose"` | Der OpenClaw-Kurator archiviert nicht mehr und lernt nur noch Entwürfe. |
| Gleichlauf | `plugins.entries.memory-lancedb-namespaced.config.skillMiner.hostSync.enabled = true` | PLUR1BUS liest den Workshop mit (siehe oben). |

**Der Schema-Default von `hostSync.enabled` bleibt `false`.** PLUR1BUS schreibt keinen der beiden Werte von selbst, weder beim Start noch im Dashboard-Aufbau, im Miner-Lauf oder im Selftest. Geschrieben wird nur durch eine Nutzeraktion, und zwar immer über denselben Schreiber (`createSkillDefaultMutator` in `lib/setup/skill-default.js`, ein einziger `mutateConfigFile`-Aufruf mit nur diesen beiden Schlüsseln, vorab gegen das Config-Schema geprüft). An drei Orten wird er angeboten:

1. **Host-Addons-Installer** (Installation und `--update`, „PLUR1BUS führt“ vorausgewählt; Merker des Installers siehe dessen Doku).
2. **Chat:** `/plur1bus setup skills` zeigt eine Vorschau (Vorher/Nachher beider Schlüssel, Folge: Neustart), `/plur1bus skills confirm <nonce>` schreibt. Die Bestätigung ist an Nutzer und Chat gebunden und gilt zehn Minuten und einmal. Erlaubt ist das wie bei anderen Konfig-Befehlen nur in einem privaten Chat des Besitzers (mit Whitelist nur `allowedUserIds`) und nie bei `security.allowChatConfigCommands = false`. `/plur1bus setup skills status` zeigt den Stand ohne zu schreiben, `/plur1bus setup skills revert` **löscht** beide Schlüssel (es schreibt kein ausdrückliches `auto` oder `false`; der Host läuft dann wieder im Modus `auto`). `setup recommended` und `setup safe` berühren `plugins.entries["skill-workshop"]` nicht. Vom Terminal aus: `plur1bus-command --agent <id> --session <key> "/plur1bus setup skills"`. Einen eigenen Unterbefehl `openclaw plur1bus setup` gibt es nicht.
3. **Dashboard (ClawHub-Installationen ohne Installer):** Der Hinweis im Tab „Skills & Kuratierung“ und in der Übersicht hat die Knöpfe „PLUR1BUS führen lassen“ (bei bereits gesetztem `propose`: „Skill-Sync einschalten“) und „Nicht mehr zeigen“. Der Knopf ist eine Admin-Aktion (`skill.default.apply`, nur bei `controlUi.writeActions = all` und mit `operator.admin`), fragt vorher mit den Ist-Werten und der Neustartfolge und startet den Gateway **kontrolliert neu** (`afterWrite: restart`), statt per Hot-Reload zu wechseln. Die Antwort an die Seite wird vor dem Neustart geliefert; der Neustart wartet ohne Frist auf laufende Antworten und Agentenläufe (gemessen: 150 s Wartezeit bei einem langsamen Lauf, danach der Neustart). Unter systemd beendet sich der Prozess dann mit Code 0 und die Unit muss `Restart=always` haben; bis „gateway ready“ vergehen in einer kleinen Installation rund 2 Minuten (gemessen 104 s nach dem Beenden), in einer großen Installation 5 bis 8 Minuten (Start-Summen im Betrieb 250 bis 510 s plus Vorlauf der Unit). In dieser Zeit ist der Gateway nicht erreichbar. Ein Hot-Reload ist nicht der Weg, weil beim Plugin-Wechsel im laufenden Prozess schon Crons verloren gingen; nach dem Neustart gilt: in `cron_jobs` kein Eintrag mit dem Suffix `[plur1bus:host-dispatch-unavailable]`.

„Nicht mehr zeigen“ schreibt keine Config, sondern `<baseDbPath>/skill-default-notice.json` (installationsweit, `0600`, bleibt über Versionen und Neustarts). Es braucht keinen Schreibmodus (`controlUi.writeActions` darf `off` sein), aber eine verbundene Sitzung mit Schreibrecht (eigene Gateway-Methode `plur1bus.control.dismissSkillNotice`). Danach verschwinden die Knöpfe; die Hinweiszeile bleibt. Das Plugin kennt die Ablehnung des Installers („Leave as is“) nicht und zeigt den Banner trotzdem, bis er hier ausgeblendet wird.

### Was der Hinweis sagt (ändert nichts)

- `skill-curator-auto`: Der Kurator läuft auf `auto` und der Miner ist an. Er archiviert Skills, die 30 Tage nicht benutzt wurden, und PLUR1BUS sieht das nicht. Der Hinweis nennt den Befehl zum Umstellen. Er bleibt nötig, weil jeder Patch den Modus jederzeit zurückstellen kann (am 08.12.2026 geschehen).
- `skill-sync-off`: Der Modus steht auf `propose`, der Gleichlauf ist aber nicht an (Teilzustand nach einem unterbrochenen Lauf oder einer Handänderung).

Beide erscheinen im Dashboard (Skills-Reiter und Übersicht, auch ohne Gleichlauf, genau einmal je Ansicht), als Warnung im `openclaw plur1bus selftest` (Feld `warnings`; der Installer-Verify wertet sie nicht aus) und als Zeile in `/plur1bus setup skills status`. Kein Hinweis erscheint bei Modus `off`, bei ausgeschaltetem Miner (Fall 1), bei nicht lesbarer Host-Config (`unknown`) oder wenn der Host das Workshop-Plugin wegen `plugins.deny`, `plugins.allow` oder `plugins.enabled = false` gar nicht lädt.

### Anzeige des Modus

Das Dashboard zeigt den **wirksamen** Modus des Hosts: ohne Eintrag `auto` (so rechnet der Host), mit ungültigem Wert `auto` samt Vermerk, mit `enabled = false` `off`, ohne lesbare Config `unknown` (nie als `auto` oder `propose` gelesen). Der alte Schlüssel `skills.workshop.autonomous.mode` zählt dabei nicht (der Host ignoriert ihn); ist er noch da, steht ein Hinweis daneben. Meldet der Gleichlauf den Modus aus der Host-Liste, gilt dieser Wert, bei Abweichung zeigt die Seite beide („Config sagt X, der Host meldet Y“). `/plur1bus skills host` und `/plur1bus status` zeigen dieselbe Zeile mit der Quelle in Klammern. Die **Auto-Apply-Entscheidung bleibt unverändert fail-closed**: Bei `skillMiner.autoApply = host` wendet nur ein ausdrückliches `auto` Vorschläge selbst an; kein Eintrag, ein ungültiger Wert und auch der Standardzustand `propose` plus Gleichlauf schalten es nie ein.

### Messungen und Grenzen (OpenClaw 2026.12.4)

- Gemessen: `afterWrite: restart` gilt auch für Plugin-Mutatoren; die Antwort kommt vor dem Neustart beim Client an, der Neustart folgt nach rund 6 s, „gateway ready“ nach rund 73 s, die Crons bleiben bestehen. Der Hot-Reload derselben Änderung brauchte rund 96 s Plugin-Wechsel im laufenden Prozess; der Vorfall vom 04.09. war ein Rennen mit feuernden Crons und lässt sich weder bestätigen noch ausschließen.
- **Nicht gemessen:** das Verhalten unter systemd (Produktion: Neustart des ganzen Prozesses durch den Supervisor) und der erzwungene Neustart bei einem noch laufenden Agentenlauf. Laufende Chats werden bis zum Ablauf der Wartefrist des Hosts abgewartet und danach unterbrochen. Auf dem Produktivrechner steht `commands.restart` auf `true`.
- Bei Plugin-Version unter 7.27.0 ist der Schlüssel `skillMiner.hostSync` im Schema unbekannt; ein Gateway mit ihm startet dann nicht (Exit 78). Der Installer entfernt ihn deshalb vor einem Downgrade. Das Plugin selbst schreibt ihn nur in der Version, die ihn kennt.

## Grenzen

- Der Kurator wird nicht von PLUR1BUS gesteuert. Dass er archiviert, entscheidet allein `plugins.entries.skill-workshop.config.autonomous.mode` im Host (bei `propose` archiviert er nicht). PLUR1BUS setzt den Modus nur auf eine Nutzeraktion hin (siehe „Default: PLUR1BUS leads“).
- Es gibt keine Diff-Ansicht für Entwürfe, nur Auszug und Größe.
- Kein Hook `skill_changed`: Er liefert weder Akteur noch Grund.
- Ein zweiter Prozess neben dem Gateway, der in dieselben Nebendateien schreibt, ist nicht vorgesehen.
