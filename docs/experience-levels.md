# PLUR1BUS-Erlebnis: die vier Stufen

Eine Stufe legt fest, wie viel PLUR1BUS für einen Agenten arbeitet und was das kostet. Sie liegt über den Einzelschaltern, schreibt sie aber nie um. Ein Wechsel gilt beim nächsten Turn oder Job, ein Neustart des Gateways ist nicht nötig.

## Die Stufen

| Stufe | Kurz | Kosten |
| --- | --- | --- |
| Aware (`aware`) | Erinnern und Wiederfinden, ohne Zusatzkosten. | Nur Embeddings, keine LLM-Aufrufe der Funktionen (die Reminder-Erkennung nutzt das Decision-Modell, sofern eines gewählt ist). |
| Accurate (`accurate`) | Bessere Treffer; Kosten nur beim Abrufen. | Aware plus Reranker, Semantic Lens, Anfrage-Verfeinerung und Recall-Filter (Standard an, nur mit Decision-Route) bei jedem Abruf. |
| Active (`active`) | Der Agent denkt auch zwischen den Gesprächen mit. | Accurate plus LLM-Aufrufe im Hintergrund. |
| Alive (`alive`) | Alle Funktionen. | Active plus Skills, Persona, Afterthought und Obsidian-Reviews. |

Was jede Stufe enthält:

- **Aware:** `autoCapture`, `autoRecall`, `neo`, `temporalContext`, `decisionTrace` und die Recall-Zusätze ohne LLM (`recall.scopeArm`, `recall.neighborExpansion`, `recall.chronologicalGrouping`, `recall.relativeFreshness`). Diese vier Zusätze sind ungemessen. Aus sind Reranker (der Aufruf wird übersprungen), Recall-Filter, Semantic Lens, Anfrage-Verfeinerung, semantische Verdichtung, Gesprächs-Reaktivierung und alle LLM-Funktionen im Hintergrund.
- **Accurate:** zusätzlich `reranker`, `semanticLens`, `recall.queryRefinement`, `recall.decisionFilter` (Standard an, nur mit Decision-Route).
- **Active:** zusätzlich `merging`, `dailyConsolidation`, `emotion.t3`, `schicht15` (mit `maxPromotionsPerRun` 8, solange der Wert nicht ausdrücklich gesetzt ist), `criticalPush`, `conversationReactivationRecall`, `dreamEcho`, `continuityEngine`, `replyOutcomeTracking`, `contradictionDisclosure`.
- **Alive:** zusätzlich `skillMiner` (nur mit Skill-Workshop), `personaVoice` (nur mit `skillMiner`), `afterthought`, `metaCognition`, `reactionNudge`, `recall.semanticCompression`, `obsidianBridge` mit Morgen- und Abend-Review (nur mit konfiguriertem Vault: `obsidianBridge.vaultPath` oder ein Eintrag mit Pfad in `obsidianBridge.workspaces`). Den Bridge-Dienst selbst (Spiegel, Dashboards, Sync) steuern `obsidianBridge.enabled` und `obsidianBridge.watch`. Er läuft unabhängig von der Stufe; die Stufe betrifft die Reviews und den Vault-Export.

Nie Teil einer Stufe sind die 23 geschützten Schalter (`GUARDED_SETTING_IDS`), Auto-Apply, Obsidian-Schreibrechte, Reranker-Anbieter, Schlüssel und `baseUrl`, `embedding.cleanText.contextual`, `recall.adaptiveWidth.mode`, `dreaming.enabled`, die löschende Garbage Collection und die Vertraulichkeitsprüfung für Gruppen. Ohne LLM-Urteil gilt dort weiter: im Zweifel nicht freigeben.

## Rangfolge

`experience.agents.<agentId>` vor `experience.agents.default` vor `experience.level` vor den Einzelschaltern. Eine Stufe schaltet nie ein, was global ausdrücklich `false` ist; das ist die Obergrenze. Ein Wechsel schreibt keine Einzelschalter. „global“ und „default“ sind Zeilenkennungen (Grundwert und alle übrigen Agenten), nie Agenten-IDs: Unter `experience.agents` lehnt das Schema „global“ ab (ohne Rücksicht auf Groß- und Kleinschreibung), „default“ ist dort die Zeile für alle übrigen Agenten, und ein Agent mit dieser ID bekommt keine eigene Zeile. Zwei Zustände werden berechnet und sind nicht wählbar: „Eigene Auswahl (nächste Stufe X, n Abweichungen)“, wenn ein ausdrücklich abgeschalteter Einzelschalter einen Teil der Stufe verhindert, und „Ungewählt“. Eine fehlende Voraussetzung (zum Beispiel kein Vault bei Alive) steht als Hinweis bei den Abweichungen, macht die Stufe aber nicht zur eigenen Auswahl.

## Decision-Modell

Welches Decision-Modell läuft (TypeSafe, lokal, eigener Anbieter oder aus), bleibt eine eigene globale Wahl (`decisionModel.provider`, ersatzweise `reminders.decider`; siehe [configuration.md](configuration.md)). Die Stufe legt nur fest, wofür ein Agent es nutzt:

| Nutzung | ab Stufe |
| --- | --- |
| Reminder-Erkennung | Aware |
| Capture-Aufteilung (`captureChunkingMode` automatisch) | Accurate |
| Recall-Filter | Accurate (Standard an; Aware schaltet ihn aus) |
| Emotion | Active (nur TypeSafe oder eigener Anbieter) |

Ist das Modell aus oder nicht verfügbar (Anbieter `off`, `reminders.decider` ist `parser`, oder es fehlt der Schlüssel), entfällt die Nutzung still. Die Capture-Aufteilung wählt die Stufe nur, wenn `captureChunkingMode` nicht ausdrücklich gesetzt ist; sie läuft auch über einen lokalen oder eigenen Anbieter, nur `off` sperrt. Emotion läuft nur über TypeSafe oder einen eigenen Anbieter, nicht lokal.

Der Recall-Filter (`recall.decisionFilter.mode`, Standard `on`, Schwelle 0,7) hat eine eigene Zeile: Die Stufe schaltet ihn nicht gegen die Config ein, sie maskiert ihn nur. Unter Accurate (also Aware) ist er aus, weil Aware „ohne Zusatzkosten“ verspricht; ab Accurate gilt der Config-Wert, ein ausdrückliches `off` bleibt aus. Ungewählt gilt ebenfalls der Config-Wert. Ohne Decision-Route (kein TypeSafe-Schlüssel, Anbieter `off`) fragt er nichts. Auf einer langsamen Route (lokales CPU-Modell) ruht er sichtbar mit `route-too-slow` und ruht auf der lokalen Route, bis `recall.decisionFilter.localEstimateMs` gesetzt ist; ein eigener Anbieter wird nach der ersten Messung von selbst wirksam, sobald er schnell genug ist. Die TypeSafe-Route gilt für ihn, die Capture-Aufteilung und Emotion mit eingerichtetem Schlüssel als freigegeben; eine eigene Adresse außerhalb privater Netze braucht die Bestätigung des Datenabflusses für den Host. `emotion.jev.agents` nimmt jede gültige Agenten-ID auf, nicht mehr nur `main`, `bernhardine` und `heisenberg`.

## Hintergrundjobs

Jobs prüfen zur Laufzeit die Stufe des Agenten und beenden sich bei zu niedriger Stufe sofort mit `experience-level`, ohne LLM-Aufruf.

| Ab Stufe | Jobs |
| --- | --- |
| immer | `embedding-drain`, `gc-run`, `reminder-dispatch`, `consolidate-daily` (Neo-Aufbewahrung, Index- und Vektorpflege, Graph-Prune und LanceDB-Optimize laufen auf jeder Stufe; die LLM-Verdichtung und die Konfliktauflösung darin erst ab Active) |
| Accurate | `discover-semantic-links` für den privaten Semantic-Lens-Index, auch ohne Obsidian |
| Active | `emotion-refine`, `post-turn-refine`, `supersession-scan`, `classify-recent`, `auto-accept-stale`, `rem-dream`, `episodes-rebuild`, `light-dream` |
| Alive | `skill-miner`, `skill-benefit-backfill`, `persona-evolve`, `afterthought`, `meta-reflect`, `feedback-report`, `proactive-check`, die Reviews und der optionale Obsidian-Export von `discover-semantic-links` (nur mit Vault, nach der Stufe des Agenten) |

## Wählen

- **Neue Installation:** `/plur1bus start` zeigt die Stufen mit Kosten und macht einen Vorschlag. Ohne Chat- und Reranker-Schlüssel ist das Aware, sonst Accurate. Gewählt wird mit `/plur1bus setup aware|accurate|active|alive`. Das ist derselbe Weg wie `/plur1bus level <stufe> global`: erst eine Vorschau, geschrieben wird nach der Bestätigung (Knopf oder `/plur1bus level confirm <nonce>`). Die Bestätigung schreibt `experience.level` und, wenn leer, `setupProfile` (`custom`, da kein Profil angewendet wird) und `featuresConfirmedAt`. Ein lokaler Reranker wird nur mit ausdrücklicher Zustimmung eingerichtet: `/plur1bus setup accurate --local-reranker` (einmaliger Download beim ersten Einsatz).
- **Profile:** `setupProfile` bleibt `safe`, `recommended` oder `custom`. Die Profile sind keine Stufen: `recommended` schaltet auch Funktionen ein, die erst zu Active und Alive gehören, `safe` ist ein eigener Satz von Schaltern. `setup safe` und `setup recommended` wenden ihr Profil an und setzen keine Stufe. Ein Profilname wird nie als Stufe gelesen.
- **Sicherheit:** Die Wahl im Chat verlangt wie `/enable` eine berechtigte Person (Whitelist oder privater 1:1-Chat; eine Stufenänderung ist bewusst strenger und in Gruppen immer abgelehnt, auch mit Whitelist, `security.allowChatConfigCommands` nicht `false`) und einen Zug, den eine Person getippt hat. Subagents, Hintergrund- und Cron-Läufe werden abgewiesen. Jeder Wechsel erzeugt einen Audit-Eintrag in `.adaptive-learning/destructive-ops.jsonl`.
- **Anzeigen:** `/plur1bus state` und `/plur1bus start` nennen die Stufe des Agenten. Das Dashboard bekommt den Zustand als `experience` in der Projektion, mit Banner bei „Ungewählt“.

## Bestandsnutzer

Bestehende Installationen werden nicht umgestellt. Ohne `experience.level` in der Config gilt „Ungewählt“, und alles läuft wie bisher, also wie Alive. Der Recall-Filter ist die Ausnahme: Er ist seit 7.26.2 Standard an und läuft mit TypeSafe-Schlüssel auch ohne Stufe. Das Schema hat dafür bewusst keinen Standardwert. Beim Update wird nichts geschrieben; es gibt nur den Hinweis in `/plur1bus state`, `/plur1bus start`, im Dashboard und einmal im Startlog. Wer sparen will, wählt eine niedrigere Stufe, pro Agent oder für alle.

## Standardwerte

Alive entspricht den Manifest-Standardwerten (`tests/experience-defaults-parity.test.js`). Zwei Ausnahmen sind benannt: Ohne konfigurierten Vault bleiben Bridge und Reviews aus, und die Stufe begrenzt `schicht15.maxPromotionsPerRun` auf 8, wo das Manifest 0 (unbegrenzt) hat. Seit 7.26.0 zeigt das Dashboard für zehn nicht gesetzte Schalter den Wert, den die Laufzeit tatsächlich rechnet: `recall.contextWeighting.enabled`, `recall.scopeDisambiguation.enabled`, `recall.qualityWeighting.enabled`, `recall.volatileStateAnnotation.enabled`, `recall.expandTool.enabled`, `neo.recall.global.enabled` und `neo.recall.maxReflections` (4) stehen jetzt auf „an“ bzw. 4, `embedding.cleanText.stripSpeaker` auf „aus“, `captureMaxChars` auf 15000 und `reranker.fallbackProvider` auf `disabled`.

## Sofortige Wirkung nach einem Wechsel

Ein Wechsel schreibt `openclaw.json` mit `afterWrite.mode = "none"`. Der Gateway löst dann keinen Reload aus und aktualisiert auch `runtime.config.current()` nicht. Damit die Stufe trotzdem beim nächsten Turn gilt, legt der Mutator den geschriebenen Block in einem prozessweiten Overlay ab (`lib/setup/experience-overlay.js`, Prozess-Singleton, damit auch eine zweite Modulkopie des Plugins es sieht). Jede Gate-Instanz bevorzugt das Overlay, solange der Host noch den Wert von vor dem Schreiben liefert. Liefert er etwas anderes (Reload oder Änderung von außen), gewinnt der Host und das Overlay entfällt.

## Hinweise der Vorschau und Zusatzaufrufe der Befehle

- Ist unbekannt, ob der Skill Workshop von OpenClaw verfügbar ist, zeigt die Vorschau für Alive den Hinweis „Nicht prüfbar“ (Chat) bzw. „Cannot be checked“ (Dashboard) und im Dashboard die Voraussetzung als „unknown“. Die Laufzeit rechnet unverändert mit „verfügbar“; der Hinweis ändert kein Verhalten.
- Die LLM-Zusatzaufrufe der Chat-Befehle gehören zur Funktion „Doppeltes zusammenführen“ (`merging`) und folgen der Stufe des Agenten: die Abfrage-Zusammenfassung bei `/memory`, `/forget` und `/correct`, die Antwort von `/wiki`, die Persona-Erzeugung (`persona regenerate`) und die Widerspruchsprüfung der Overlays. Unter Aware und Accurate laufen sie nicht; ohne Stufe bleibt alles wie bisher.
- Das Dashboard rechnet die Karte nur neu, wenn sich Roh-Config, abgeleitete Config, Agentenliste oder Fähigkeiten ändern.
