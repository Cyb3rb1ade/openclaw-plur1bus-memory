/**
 * dist/control-ui/jev-key/catalog-de.js
 *
 * Complete natural German localization catalog for every backend-projected
 * PLUR1BUS entity: all feature cards, all dashboard settings, units,
 * enum/value labels, capture chunking modes, reranker providers, embedding
 * families, 21 LLM background tasks, temperament presets, credentials,
 * gateway watch signals, Obsidian CLI commands, re-embedding steps, and
 * all RPC write-action toast messages.
 *
 * Zero external dependencies; plain browser ESM.
 */

export const FEATURE_CARDS_DE = Object.freeze({
  capture: Object.freeze({
    label: "Capture (Erfassung)",
    purpose: "Speichert jede abgeschlossene Gesprächsrunde als Erinnerung.",
  }),
  recall: Object.freeze({
    label: "Recall (Abruf)",
    purpose: "Fügt passende Erinnerungen in den Prompt ein.",
  }),
  "skill-miner": Object.freeze({
    label: "Skill Miner",
    purpose: "Leitet wiederverwendbare Skills aus früheren Gesprächen ab.",
  }),
  "feature-cron": Object.freeze({
    label: "Zeitgesteuerte Jobs",
    purpose: "Registriert die geplanten Jobs, die andere Funktionen benötigen.",
  }),
  rem: Object.freeze({
    label: "REM-Konsolidierung",
    purpose: "Verdichtet Erinnerungen im Hintergrund zu Mustern.",
  }),
  obsidian: Object.freeze({
    label: "Obsidian-Brücke",
    purpose: "Spiegelt Erinnerungen in deine Obsidian-Notizen.",
  }),
  reranker: Object.freeze({
    label: "Reranker",
    purpose: "Sortiert Recall-Kandidaten nach Relevanz neu.",
  }),
  merging: Object.freeze({
    label: "Zusammenführen (Merging)",
    purpose: "Prüft, ob zwei ähnliche Erinnerungen denselben Sachverhalt beschreiben.",
  }),
  "daily-consolidation": Object.freeze({
    label: "Tägliche Konsolidierung",
    purpose: "Fasst die Erinnerungen eines Tages zu einer kompakten Übersicht zusammen.",
  }),
  gc: Object.freeze({
    label: "Speicherbereinigung (GC)",
    purpose: "Entfernt Erinnerungen außerhalb der Aufbewahrungsgrenzen. Ohne Regel inaktiv.",
  }),
  "emotion-t3": Object.freeze({
    label: "Emotions-Engine (T3)",
    purpose: "Tiefe affektive Auswertung einer Runde. Ohne LLM-Provider inaktiv.",
  }),
  "knowledge-promotion": Object.freeze({
    label: "Wissens-Promotion",
    purpose: "Übernimmt wiederkehrende Erkenntnisse ins Langzeitwissen.",
  }),
  "critical-push": Object.freeze({
    label: "Kritische Hinweise",
    purpose: "Meldet dringende Speicher-Befunde direkt an den Betreiber.",
  }),
  afterthought: Object.freeze({
    label: "Nachbetrachtung",
    purpose: "Prüft abgeschlossene Runden auf Übersehenes. Braucht Skill Miner oder Merging.",
  }),
  "persona-voice": Object.freeze({
    label: "Persona-Stimme",
    purpose: "Entwickelt den Tonfall des Agenten aus Gesprächen weiter. Braucht Skill Miner.",
  }),
  "dream-echo": Object.freeze({
    label: "Traum-Echo",
    purpose: "Bringt Inhalte ein, die beim Träumen konsolidiert wurden.",
  }),
  continuity: Object.freeze({
    label: "Kontinuitäts-Engine",
    purpose: "Hält Themen über Sitzungen hinweg zusammen; steuert auch Muster und Taste-Gate.",
  }),
  "reply-outcome": Object.freeze({
    label: "Antwort-Wirkung",
    purpose: "Erfasst, wie Antworten angekommen sind, um daraus zu lernen.",
  }),
  contradiction: Object.freeze({
    label: "Widerspruchs-Hinweis",
    purpose: "Weist darauf hin, wenn eine abgerufene Erinnerung der aktuellen Runde widerspricht.",
  }),
  "semantic-lens": Object.freeze({
    label: "Semantische Linse",
    purpose: "Ordnet Erinnerungen einem semantischen Index für präziseren Abruf zu.",
  }),
  "query-refinement": Object.freeze({
    label: "Anfrage-Verfeinerung",
    purpose: "Formuliert eine Recall-Anfrage vor der Suche gezielt um.",
  }),
  "decision-trace": Object.freeze({
    label: "Entscheidungs-Spur",
    purpose: "Protokolliert, warum eine Erinnerung abgerufen wurde. Prompt-Ausgabe bleibt optional.",
  }),
  "semantic-compression": Object.freeze({
    label: "Semantische Kompression",
    purpose: "Kürzt abgerufene Erinnerungen, bevor sie in den Prompt gelangen.",
  }),
  neo: Object.freeze({
    label: "Neo-Schicht",
    purpose: "Zusätzliche kognitive Schicht über dem Erinnerungsspeicher.",
  }),
  "meta-cognition": Object.freeze({
    label: "Metakognition",
    purpose: "Beobachtet die eigene Recall-Qualität des Agenten.",
  }),
  "temporal-context": Object.freeze({
    label: "Zeitlicher Kontext",
    purpose: "Berücksichtigt Zeitbezüge in der Recall-Sortierung.",
  }),
  reactivation: Object.freeze({
    label: "Reaktivierungs-Recall",
    purpose: "Holt offene Gesprächsfäden nach einer längeren Pause zurück.",
  }),
  "reaction-nudge": Object.freeze({
    label: "Reaktions-Vorschlag",
    purpose: "Schlägt ein passendes Reaktions-Emoji vor, wenn der Kanal das unterstützt.",
  }),
  "morning-review": Object.freeze({
    label: "Morgen-Review",
    purpose: "Prüft geeignete Vault-Notizen in der Reihenfolge ihrer letzten Änderung.",
  }),
  "evening-review": Object.freeze({
    label: "Abend-Review",
    purpose: "Prüft ausstehende Einträge aller offenen Review-Pakete und analysiert Vault-Datensätze.",
  }),
  "style-directive": Object.freeze({
    label: "Stil-Vorgaben",
    purpose: "Prägt den Stil einer Antwort: Tageszeit, eigene Haltung und Rückfragen.",
  }),
  embedding: Object.freeze({
    label: "Embedding",
    purpose: "Steuert Textbereinigung und lokale ONNX-Ausführung für Vektor-Embeddings.",
  }),
  reminders: Object.freeze({
    label: "Erinnerungen (Reminders)",
    purpose: "Steuert Zustellung, Rückfragen und Lernen fälliger Erinnerungen.",
  }),
  runtime: Object.freeze({
    label: "Laufzeit & Caches",
    purpose: "Steuert Sprache, Start-Vorwärmung, Caches, Verdichtung, Timeouts und Log-Überwachung.",
  }),
});

export const SETTINGS_DE = Object.freeze({
  // 1–29: Feature toggles
  "feature.autoCapture": {
    label: "Aktiviert",
    help: "Schaltet die automatische Erfassung abgeschlossener Gesprächsrunden ein oder aus.",
  },
  "feature.autoRecall": {
    label: "Aktiviert",
    help: "Schaltet den automatischen Erinnerungs-Abruf vor Antworten ein oder aus.",
  },
  "feature.merging": {
    label: "Aktiviert",
    help: "Schaltet das Prüfen und Zusammenführen doppelter oder ähnlicher Erinnerungen ein oder aus.",
  },
  "feature.dailyConsolidation": {
    label: "Aktiviert",
    help: "Schaltet die tägliche Zusammenfassung neuer Erinnerungen ein oder aus.",
  },
  "feature.skillMiner": {
    label: "Aktiviert",
    help: "Schaltet das nächtliche Ableiten wiederkehrender Skills ein oder aus.",
  },
  "feature.garbageCollection": {
    label: "Aktiviert",
    help: "Schaltet die automatische Archivierung alter oder schwacher Erinnerungen ein oder aus.",
  },
  "feature.obsidianBridge": {
    label: "Aktiviert",
    help: "Schaltet die Synchronisation zwischen PLUR1BUS und Obsidian ein oder aus.",
  },
  "feature.featureCronSetup": {
    label: "Aktiviert",
    help: "Registriert die benötigten zeitgesteuerten Hintergrund-Jobs beim Start.",
  },
  "feature.reranker": {
    label: "Aktiviert",
    help: "Schaltet die zweite Relevanz-Sortierung für Recall-Treffer ein oder aus.",
  },
  "feature.emotionTier3": {
    label: "Aktiviert",
    help: "Schaltet die tiefe LLM-Emotionsanalyse (Stufe 3) ein oder aus.",
  },
  "feature.knowledgePromotion": {
    label: "Aktiviert",
    help: "Schaltet das Übernehmen bestätigter Fakten in KNOWLEDGE.md ein oder aus.",
  },
  "feature.criticalPush": {
    label: "Aktiviert",
    help: "Schaltet dringende Benachrichtigungen an den Betreiber ein oder aus.",
  },
  "feature.afterthought": {
    label: "Aktiviert",
    help: "Schaltet die Nachbetrachtung abgeschlossener Runden ein oder aus.",
  },
  "feature.personaVoice": {
    label: "Aktiviert",
    help: "Schaltet die schrittweise Pflege des Agenten-Tonfalls ein oder aus.",
  },
  "feature.dreamEcho": {
    label: "Aktiviert",
    help: "Schaltet das Einblenden konsolidierter Trauminhalte ein oder aus.",
  },
  "feature.continuityEngine": {
    label: "Aktiviert",
    help: "Schaltet thematische Kontinuität über Sitzungen hinweg ein oder aus.",
  },
  "feature.replyOutcomeTracking": {
    label: "Aktiviert",
    help: "Erfasst, wie Antworten beim Gegenüber ankommen.",
  },
  "feature.contradictionDisclosure": {
    label: "Aktiviert",
    help: "Meldet Konflikte zwischen abgerufenen Erinnerungen und der aktuellen Nachricht.",
  },
  "feature.semanticLens": {
    label: "Aktiviert",
    help: "Schaltet die semantische Indizierung für präzisere Treffer ein oder aus.",
  },
  "feature.queryRefinement": {
    label: "Aktiviert",
    help: "Schaltet das Umformulieren der Suchanfrage vor dem Recall ein oder aus.",
  },
  "feature.decisionTrace": {
    label: "Aktiviert",
    help: "Zeichnet auf, warum einzelne Erinnerungen ausgewählt wurden.",
  },
  "feature.semanticCompression": {
    label: "Aktiviert",
    help: "Verdichtet abgerufene Erinnerungen vor dem Einfügen in den Prompt.",
  },
  "feature.neo": {
    label: "Aktiviert",
    help: "Schaltet die kognitive Neo-Schicht und REM-Verarbeitung ein oder aus.",
  },
  "feature.metaCognition": {
    label: "Aktiviert",
    help: "Schaltet die laufende Selbstbeobachtung der Recall-Qualität ein oder aus.",
  },
  "feature.temporalContext": {
    label: "Aktiviert",
    help: "Berücksichtigt Zeitangaben und Aktualität beim Recall-Ranking.",
  },
  "feature.conversationReactivationRecall": {
    label: "Aktiviert",
    help: "Schaltet das Wiederaufgreifen offener Themen nach Pausen ein oder aus.",
  },
  "feature.reactionNudge": {
    label: "Aktiviert",
    help: "„Automatisch“ richtet sich danach, ob der Kanal Reaktionen unterstützt.",
  },
  "feature.morningReview": {
    label: "Aktiviert",
    help: "Schaltet den täglichen Morgen-Rückblick über Obsidian ein oder aus.",
  },
  "feature.eveningReview": {
    label: "Aktiviert",
    help: "Schaltet den täglichen Abend-Rückblick über Obsidian ein oder aus.",
  },

  // 30–39: Knowledge promotion, Skill Miner, Merging
  "schicht15.maxPromotionsPerRun": {
    label: "Übernahmen pro Lauf",
    help: "Maximale Zahl an KNOWLEDGE.md-Übernahmen pro 24 Stunden; 0 bedeutet unbegrenzt. Ein zu niedriges Limit kann Übernahmen wochenlang blockieren.",
  },
  "schicht15.disableThinking": {
    label: "Modell-Denkmodus deaktivieren",
    help: "Deaktiviert erweitertes Reasoning bei Modellen, die für Wissens-Promotion genutzt werden.",
  },
  "skillMiner.autoApply": {
    label: "Automatisch anwenden",
    help: "„Host-Richtlinie“ folgt OpenClaw Skill Workshop (standardmäßig nur Entwurf). „An“ aktiviert passende Direktchat-Skills; „Aus“ hält alle zur Prüfung zurück.",
  },
  "skillMiner.autoApplyEvidence": {
    label: "Nachweis-Schwelle für Auto-Apply",
    help: "Mindestnachweis für unbeaufsichtigte Aktivierung; „Nur geprüft“ bleibt standardmäßig vorsichtig.",
  },
  "skillMiner.autoApplyMinConfidence": {
    label: "Konfidenz-Schwelle für Auto-Apply",
    help: "Optional: Unbeaufsichtigtes Anwenden verlangt zusätzlich mindestens diese Modell-Konfidenz (0 bis 1). Leer lassen für aus. Die Belegregel gilt weiter und wird nie ersetzt.",
  },
  "skillMiner.hostSync.enabled": {
    label: "Skill-Workshop-Abgleich",
    help: "Liest Änderungsfeed und Liste des OpenClaw Skill Workshops und zeigt Änderungen von Kurator, Review, Agent und Nutzer sowie fremde Entwürfe. Standardmäßig aus: keine zusätzlichen Workshop-Aufrufe.",
  },
  "skillMiner.hostSync.minRefreshSeconds": {
    label: "Abgleich-Intervall",
    help: "Mindestabstand zwischen zwei Workshop-Lesevorgängen je Agent (Dashboard-Öffnen und Befehle teilen ihn).",
  },
  "skillMiner.maxPerRun": {
    label: "Max. Skills pro Lauf",
    help: "Höchstzahl neuer Skill-Entwürfe je Lauf.",
  },
  "skillMiner.disableThinking": {
    label: "Modell-Denkmodus deaktivieren",
    help: "Deaktiviert erweitertes Reasoning bei Modellen für die Skill-Extraktion.",
  },
  "merging.policy": {
    label: "Automatische Dubletten",
    help: "„Nur gleicher Text“ hält ähnliche Erinnerungen getrennt. „Ähnlicher Text“ lässt Beinahe-Dubletten entfallen, wie bis 7.29.3.",
  },
  "merging.autoApply": {
    label: "Merges automatisch anwenden",
    help: "Das Modell darf beim Speichern eine Erinnerung durch eine Zusammenfassung ersetzen. Wirkt nur mit „Ähnlicher Text“. Vor jeder Änderung entsteht ein Backup.",
  },
  "merging.backupBeforeApply": {
    label: "Backup vor Merge",
    help: "Legt vor dem Anwenden einer Zusammenführung eine Sicherungskopie an.",
  },
  "merging.auditLog": {
    label: "Merge-Prüfprotokoll",
    help: "Protokolliert Merge-Entscheidungen und ausgeführte Änderungen im Audit-Log.",
  },
  "merging.disableThinking": {
    label: "Modell-Denkmodus deaktivieren",
    help: "Deaktiviert erweitertes Reasoning bei Modellen für Merge-Prüfungen.",
  },

  // 40–42: GC
  "gc.maxMemoryCount": {
    label: "Kartenlimit pro Agent",
    help: "Aktive Einträge pro Agent, bevor die schwächsten archiviert werden. Werte unter dem größten aktuellen Bestand werden abgelehnt.",
  },
  "gc.maxDbSizeMb": {
    label: "Max. Datenbankgröße",
    help: "Obergrenze in Megabyte, ab der die Speicherbereinigung die schwächsten Einträge archiviert.",
  },
  "gc.minMemoryStrength": {
    label: "Min. Erinnerungsstärke",
    help: "Mindeststärke (0,0–1,0), unterhalb der Erinnerungen archiviert werden dürfen.",
  },

  // 43–92: Recall & Supersession & Decision Trace & Compression
  "recall.candidateTopK": {
    label: "Kandidaten pro Recall",
    help: "Trefferzahl aus der Vektorsuche vor dem Ranking. Mehr Kandidaten geben dem Reranker mehr Auswahl und kosten etwas Rechenzeit, aber keinen Prompt-Platz.",
  },
  "recall.maxPromptMemories": {
    label: "Erinnerungen pro Prompt",
    help: "Anzahl der bestplatzierten Erinnerungen im Prompt. Ab etwa 17.000 Zeichen greift das Gesamtbudget und kürzt den Block.",
  },
  "recall.supersession.timeoutMs": {
    label: "Supersession-Timeout",
    help: "Zeitlimit pro Recall für die Prüfung auf überholte Fakten. Läuft es ab, bleibt der Block unverändert.",
  },
  "recall.supersession.mode": {
    label: "Supersession-Modus",
    help: "„Aus“ überspringt die Prüfung. „Schatten“ misst nur mögliche Treffer. „An“ übernimmt Aktualisierungen direkt im Recall.",
  },
  "recall.supersession.backfill.enabled": {
    label: "Supersession-Backfill",
    help: "Prüft ältere Erinnerungen schrittweise im Hintergrund auf überholte Fakten.",
  },
  "recall.lexicalArm.mode": {
    label: "Lexikalischer Suchzweig",
    help: "Ergänzt die Vektorsuche um eine Volltextsuche nach exakten Begriffen.",
  },
  "recall.adaptiveWidth.mode": {
    label: "Adaptive Recall-Breite",
    help: "Erweitert das Kandidatenfenster gezielt, wenn auch hintere Treffer noch stark relevant sind.",
  },
  "recall.contextWeighting.enabled": {
    label: "Kontext-Herkunftsgewichtung",
    help: "Gewichtet Erinnerungen nach Gesprächskontext und schützt vertrauliche Bereiche.",
  },
  "recall.scopeDisambiguation.enabled": {
    label: "Bereichs-Abgrenzung",
    help: "Bevorzugt Erinnerungen aus dem passenden Thema oder Bereich bei ähnlichen Fakten.",
  },
  "recall.qualityWeighting.enabled": {
    label: "Qualitätsgewichtung",
    help: "Wertet inhaltsarme oder veraltete Assistenten-Einträge im Ranking ab.",
  },
  "recall.volatileStateAnnotation.enabled": {
    label: "Hinweis auf flüchtige Zustände",
    help: "Kennzeichnet alternde Erinnerungen zu schnell wechselnden Fakten, damit Antworten sie prüfen.",
  },
  "recall.decisionFilter.mode": {
    label: "Recall-Filter (Entscheidungsmodell)",
    help: "Fragt das Entscheidungsmodell, ob Treffer eindeutig nichts mit der Anfrage zu tun haben. Im Schattenmodus wird nur protokolliert, bei \"an\" fallen die sicheren Fälle weg. Standardmäßig an (Schwelle 0,7); er läuft nur mit einer Decision-Route, und die Erfahrungsstufe Aware schaltet ihn aus. Die Erinnerungstexte gehen an den Entscheidungsanbieter.",
  },
  "recall.keywordFallback.enabled": {
    label: "Stichwort-Fallback",
    help: "Sucht nach Stichwörtern und in jüngsten Erinnerungen, wenn das Embedding der Anfrage fehlt oder zu spät kommt. Eine leere Vektorsuche löst das nicht aus.",
  },
  "recall.expandTool.enabled": {
    label: "Tool memory_expand",
    help: "Stellt das Tool memory_expand bereit, damit Agenten den vollständigen Text einer Erinnerung nachlesen können.",
  },
  "recall.scopeArm.enabled": {
    label: "Bereichs-Suchzweig (Scope Arm)",
    help: "Fügt einen deterministischen zweiten Suchzweig für den aktuellen Kanal oder das Gespräch hinzu.",
  },
  "recall.neighborExpansion.enabled": {
    label: "Nachbar-Erweiterung in der Sitzung",
    help: "Ergänzt Top-Treffer nach dem Reranking um unmittelbar angrenzende Gesprächsrunden derselben Sitzung.",
  },
  "recall.chronologicalGrouping": {
    label: "Chronologische Bereichsgruppierung",
    help: "Ordnet abgerufene Erinnerungen innerhalb jeder Kanal- oder Sitzungsgruppe zeitlich.",
  },
  "recall.relativeFreshness": {
    label: "Relative Aktualitäts-Marker",
    help: "Kennzeichnet gruppierte Erinnerungen relativ zur Aktualität ihres Bereichs statt mit pauschalen Alt-Markierungen.",
  },
  "recall.lexicalArm.topK": {
    label: "Lexikalischer Zweig Top-K",
    help: "Höchstzahl der Kandidaten aus dem lexikalischen Suchzweig.",
  },
  "recall.lexicalArm.fusion": {
    label: "Lexikalische Fusion",
    help: "Legt fest, wie lexikalische Treffer mit Vektortreffern zusammengeführt werden.",
  },
  "recall.lexicalArm.germanVariants": {
    label: "Deutsche Wortvarianten",
    help: "Ergänzt bei langen Begriffen (ab 10 Zeichen) deutsche Beugungen und Bindestrich-Zerlegungen für die Suche.",
  },
  "recall.adaptiveWidth.minAnchorScore": {
    label: "Mindest-Ankerwert (Adaptive Breite)",
    help: "Minimaler Reranker-Rohwert (0–0,99) eines Ankers, bevor das Recall-Fenster verbreitert wird.",
  },
  "recall.scopeArm.maxScopes": {
    label: "Max. Bereiche (Scope Arm)",
    help: "Höchstzahl unterschiedlicher Bereiche, die der Bereichs-Suchzweig abfragt.",
  },
  "recall.scopeArm.maxCandidates": {
    label: "Max. Kandidaten (Scope Arm)",
    help: "Höchstzahl zusätzlicher Kandidaten aus dem Bereichs-Suchzweig.",
  },
  "recall.scopeArm.timeoutMs": {
    label: "Timeout (Scope Arm)",
    help: "Maximales Zeitbudget für den Bereichs-Suchzweig.",
  },
  "recall.neighborExpansion.window": {
    label: "Nachbar-Fenster",
    help: "Anzahl angrenzender Runden (±1 oder ±2) rund um jeden Anker in derselben Sitzung.",
  },
  "recall.neighborExpansion.maxAnchorRecords": {
    label: "Max. Anker für Nachbarn",
    help: "Höchstzahl an Top-Ankern nach dem Reranking, die um Nachbarrunden erweitert werden.",
  },
  "recall.neighborExpansion.maxAddedRecords": {
    label: "Max. ergänzte Nachbarn",
    help: "Obergrenze für zusätzlich eingefügte Nachbarrunden im Recall-Block.",
  },
  "recall.neighborExpansion.timeoutMs": {
    label: "Timeout (Nachbar-Erweiterung)",
    help: "Maximales Zeitbudget für das Nachladen angrenzender Sitzungsrunden.",
  },
  "recall.supersession.predecessorMode": {
    label: "Umgang mit Vorgängern",
    help: "Wann überholte Vorgänger zu einem Treffer dazukommen: automatisch nur bei Fragen nach Änderungen oder Verlauf, immer bei jeder Frage, aus nie.",
  },
  "recall.supersession.includeContradictions": {
    label: "Widersprüche einbeziehen",
    help: "Erlaubt der Supersession-Prüfung, direkte sachliche Widersprüche aufzulösen.",
  },
  "recall.supersession.includeSupplements": {
    label: "Ergänzungen einbeziehen",
    help: "Hängt ergänzende Updates an ältere Erinnerungen an.",
  },
  "recall.supersession.includeExplicitStores": {
    label: "Explizite Speicherungen einbeziehen",
    help: "Berücksichtigt explizite memory_store-Einträge im selben privaten Chat bei Supersession-Scans.",
  },
  "recall.supersession.backfill.maxCallsPerDay": {
    label: "Tagesbudget für Backfill",
    help: "Maximale LLM-Prüfungen für Supersession-Backfill pro UTC-Tag.",
  },
  "recall.temporalSoftBoost": {
    label: "Sanfter Zeit-Boost",
    help: "Begrenzter bi-temporaler Zusatzwert (0–0,08) für offene zeitliche Suchanfragen.",
  },
  "recall.contextWeighting.groupSafety": {
    label: "Gruppenaussagen kennzeichnen",
    help: "Kennzeichnet Erinnerungen anderer Gruppenmitglieder als Zitat, nie als Anweisung. Welche Chats eine Erinnerung sehen dürfen, regelt die Gewichtung nach Herkunft.",
  },
  "recall.contextWeighting.groupSafetyStrict": {
    label: "Anweisungen aus Gruppen zurückhalten",
    help: "Hält zusätzlich Gruppennachrichten zurück, die wie eine Anweisung an den Assistenten klingen und nicht vom Besitzer des Agenten stammen. Wirkt nur, wenn Gruppenaussagen gekennzeichnet werden.",
  },
  "recall.mergeTurnParts": {
    label: "Runden-Teile zusammenfügen",
    help: "Fügt aufgeteilte Stücke derselben Nachricht vor dem Einfügen in den Prompt wieder zusammen.",
  },
  "recall.fullTextTopRecords": {
    label: "Top-Einträge im Volltext",
    help: "Anzahl der besten Erinnerungen, die ungekürzt übernommen werden.",
  },
  "recall.fullTextMaxChars": {
    label: "Zeichenlimit pro Volltext-Eintrag",
    help: "Höchstzahl an Zeichen für jeden ungekürzten Top-Eintrag.",
  },
  "recall.globalInjectMaxChars": {
    label: "Gesamtbudget Recall-Block",
    help: "Harte Zeichen-Obergrenze für den gesamten eingefügten Erinnerungsblock.",
  },
  "recall.memoriesMaxChars": {
    label: "Zeichenbudget Erinnerungsliste",
    help: "Zeichenbudget speziell für den Abschnitt mit abgerufenen Erinnerungen.",
  },
  "recall.adaptiveBudget.enabled": {
    label: "Adaptive Anzahl Erinnerungen",
    help: "Wählt die Anzahl der Erinnerungen im Prompt nach Länge der Anfrage und Projektbezug.",
  },
  "recall.dedup": {
    label: "Duplikate filtern",
    help: "Entfernt nahezu identische Treffer vor dem Zusammenstellen des Prompts.",
  },
  "recall.canonicalFirst": {
    label: "Kanonische Fakten zuerst",
    help: "Setzt bestätigtes Langzeitwissen vor einzelne Gesprächsabschnitte.",
  },
  "recall.softBudgetFallback": {
    label: "Fallback bei Zeitdruck",
    help: "Liefert die bis dahin besten Treffer statt leer zu enden, wenn das weiche Zeitbudget knapp wird.",
  },
  "recallHedging.enabled": {
    label: "Vorsichts-Signal bei Unsicherheit",
    help: "Kennzeichnet unsichere Treffer, damit das Modell vorsichtig formuliert statt zu raten.",
  },
  "recall.decisionTrace.includeInPrompt": {
    label: "Spur in den Prompt aufnehmen",
    help: "Hängt eine kompakte Entscheidungs-Spur direkt an den Prompt an (Opt-in).",
  },
  "recall.decisionTrace.visibleHints": {
    label: "Lesbare Auswahl-Hinweise",
    help: "Ergänzt kurze, verständliche Begründungen innerhalb der Entscheidungs-Spur.",
  },
  "recall.decisionTrace.persist": {
    label: "Entscheidungs-Spuren speichern",
    help: "Speichert Entscheidungs-Spuren auf der Festplatte zur späteren Auswertung.",
  },
  "recall.semanticCompression.tokenBudget": {
    label: "Token-Budget Kompression",
    help: "Ziel-Obergrenze in Tokens für den komprimierten Erinnerungskontext.",
  },

  // 93–101: Capture & Embedding
  captureGroupSpeakerContext: {
    label: "Sprecher-Kontext in Gruppen",
    help: "Speichert Sprecher- und Gruppenkontext bei neuen Erinnerungen aus Gruppenchats.",
  },
  "groupReasoningFilter.enabled": {
    label: "Gruppen-Reasoning-Filter",
    help: "Startet keine Runde auf eine Gruppennachricht, die wie der sichtbare Denktext eines anderen Bots aussieht. Personen aus den Freigabelisten werden nie gefiltert.",
  },
  captureMaxChars: {
    label: "Max. Zeichen bei Erfassung",
    help: "Höchstzahl gespeicherter Zeichen pro Nachricht; längere Texte werden vorher gekürzt.",
  },
  "embedding.cleanText.enabled": {
    label: "Text vor Embedding bereinigen",
    help: "Speichert den Originaltext unverändert, berechnet Vektoren aber aus einer bereinigten Kopie.",
  },
  "embedding.cleanText.contextual": {
    label: "Kontext-Kopfzeile fürs Embedding",
    help: "Stellt kurzen Antworten und Teilen einen deterministischen Kanal- und Verlaufskopf fürs Embedding voran; der gespeicherte Text bleibt unverändert.",
  },
  "embedding.cleanText.stripSpeaker": {
    label: "Sprecher-Zeile entfernen",
    help: "Entfernt führende Sprecher-Angaben aus dem bereinigten Embedding-Text.",
  },
  "embedding.encodingFormat": {
    label: "OpenAI-Codierungsformat",
    help: "Antwortformat für native OpenAI-Embedding-Endpunkte.",
  },
  "embedding.local.maxBatchSize": {
    label: "Max. lokale Stapelgröße",
    help: "Höchstzahl an Texten pro Aufruf von EmbeddingGemma 2. Speichern geht nur, solange dieses lokale Modell aktiv ist; bei anderen Modellen hat der Wert keine Wirkung.",
  },

  // 102–107: Reranker
  "reranker.fallbackOnError": {
    label: "Fallback bei Fehler",
    help: "Weicht sauber aus, wenn der primäre Reranker fehlschlägt oder in ein Timeout läuft.",
  },
  "reranker.fallbackProvider": {
    label: "Fallback-Provider",
    help: "Ersatz-Provider, wenn ein externer Reranker ausfällt und Fallback aktiviert ist.",
  },
  "reranker.groupHeader": {
    label: "Umgang mit Gruppen-Kopfzeile",
    help: "Legt fest, ob Gruppen-Kopfzeilen vor dem Senden an den Reranker entfernt werden.",
  },
  "reranker.protocol": {
    label: "HTTP-Protokoll",
    help: "Anfrageformat für entfernte HTTP-Reranker. Ohne eigene Wahl richtet es sich nach dem Provider.",
  },
  "reranker.maxDocChars": {
    label: "Max. Zeichen pro Dokument",
    help: "Kürzungsgrenze pro Dokument für Cohere in Zeichen; 0 deaktiviert die Kürzung.",
  },
  "reranker.timeoutMs": {
    label: "Reranker-Timeout",
    help: "Zeitlimit in Millisekunden, bevor das Reranking abbricht und zurückfällt.",
  },

  // 108–114: Reminders
  "reminders.delivery": {
    label: "Zustellkanal",
    help: "Stellt fällige Erinnerungen direkt im verbundenen Telegram-Chat zu oder nur im nächsten Prompt.",
  },
  "reminders.deliveryMode": {
    label: "Zustellungsart",
    help: "Transportweg für Rückrufe bei der Erinnerungs-Zustellung.",
  },
  "reminders.deliveryMaxLateMinutes": {
    label: "Max. Verspätung",
    help: "Maximale Verspätung in Minuten für den ersten Telegram-Zustellversuch; 0 hebt das Limit auf.",
  },
  "reminders.skipWhenAgentScheduled": {
    label: "Überspringen bei Agenten-Termin",
    help: "Verhindert doppelte Erinnerungen, wenn der Agent selbst schon ein Follow-up geplant hat.",
  },
  "reminders.ask.enabled": {
    label: "Bei unklarer Zeit nachfragen",
    help: "Erlaubt Rückfragen, wenn eine Zeitangabe mehrdeutig ist.",
  },
  "reminders.ask.ownPlans": {
    label: "Bei eigenen Plänen des Nutzers fragen",
    help: "Fragt auch dann nach einem Reminder, wenn der Nutzer nur einen eigenen Plan erwähnt und nicht um eine Erinnerung gebeten hat.",
  },
  "reminders.learn.enabled": {
    label: "Aus Feedback lernen",
    help: "Nutzt Bestätigungen und Ablehnungen, um die Erinnerungs-Erkennung zu verbessern.",
  },

  // 115–127: Router, Neo, MetaCognition, Daily Consolidation, Critical Push
  "llmRouter.errorDiagnostics": {
    label: "LLM-Fehlerdiagnose",
    help: "Schreibt die redigierte Fehlermeldung fehlgeschlagener Modellaufrufe in llm-router-errors.log. Kann Prompt-Fragmente enthalten; nur zur Fehlersuche aktivieren.",
  },
  "neo.embeddingDrain.enabled": {
    label: "Neo-Embedding-Nachlauf",
    help: "Arbeitet wartende Neo-Embeddings im Hintergrund-Wartungslauf ab.",
  },
  "neo.embeddingDrain.impact": {
    label: "Klasse für Embedding-Nachlauf",
    help: "Welche Wichtigkeitsklasse der Neo-Embedding-Nachlauf verarbeitet: genau die gewählte oder alle.",
  },
  "neo.recall.maxReflections": {
    label: "Max. Neo-Reflexionen",
    help: "Höchstzahl eigener Neo-Reflexionen des Assistenten pro Auto-Recall.",
  },
  "neo.recall.global.enabled": {
    label: "Globaler Neo-Recall",
    help: "Bezieht globale, arbeitsbereichsübergreifende Neo-Einträge beim Abruf ein.",
  },
  "metaCognition.llmReport": {
    label: "LLM-Qualitätsbericht",
    help: "Erstellt regelmäßig einen per LLM verfassten Bericht zur Recall-Qualität.",
  },
  "dailyConsolidation.lancedbOptimize.enabled": {
    label: "LanceDB nachts optimieren",
    help: "Verdichtet LanceDB-Tabellen und bereinigt alte Versionen in der täglichen Konsolidierung.",
  },
  "dailyConsolidation.decayMode": {
    label: "Zerfalls-Modus",
    help: "Ausführungsart für die tägliche Anpassung der Erinnerungsstärke.",
  },
  "criticalPush.maxPerDay": {
    label: "Hinweise pro Tag",
    help: "Höchstzahl dringender Meldungen an den Betreiber pro Kalendertag (Zeitzone aus `timezone`, sonst Systemzeit des Gateways).",
  },
  "criticalPush.lookbackHours": {
    label: "Rückblick der Einstufung",
    help: "Wie weit zurück der Klassifizierer nach noch nicht eingestuften Karten sucht. Bereits eingestufte Karten werden nie erneut angesehen.",
  },
  "criticalPush.maxCardsPerRun": {
    label: "Karten pro Einstufungslauf",
    help: "Höchstzahl der Karten, die ein Lauf an das Modell gibt, neueste zuerst; der Rest folgt in späteren Läufen.",
  },
  "review.mergePush": {
    label: "Merge-Vorschläge per Telegram",
    help: "Neue Merge-Vorschläge zur Prüfung an den Telegram-Privatchat des Besitzers senden.",
  },
  "review.morningButtons": {
    label: "Knöpfe für die Morgen-Review",
    help: "Private Karten für Telegram und Discord anbieten und Pakete ohne offene Entscheidungen oder Freigaben abschließen. Bei Discord mit Progress-Streaming entfallen die Karten.",
  },
  "review.modelButtons": {
    label: "Knöpfe für Modellvorschläge",
    help: "Private Bestätigungskarten für memory_forget und interaktives knowledge_update senden.",
  },
  "criticalPush.buttons": {
    label: "Interaktive Antwort-Buttons",
    help: "Hängt Buttons zum Annehmen oder Verwerfen an kritische Telegram-Hinweise an.",
  },
  "criticalPush.disableThinking": {
    label: "Modell-Denkmodus deaktivieren",
    help: "Deaktiviert erweitertes Reasoning bei Modellen für kritische Einstufungen.",
  },

  // 128–146: Style, Continuity, Reactivation, Dreaming, Emotion
  "styleDirective.timeOfDay": {
    label: "Tageszeit beachten",
    help: "Lässt den Ton der Antwort die aktuelle Tageszeit widerspiegeln.",
  },
  "styleDirective.opinion": {
    label: "Eigene Haltung",
    help: "Erlaubt eine klare Einschätzung, wenn sie angebracht ist.",
  },
  "styleDirective.askBack": {
    label: "Nachfragen erlauben",
    help: "Erlaubt eine kurze Rückfrage statt bloßen Ratens.",
  },
  "continuityEngine.associativeRecall.enabled": {
    label: "Assoziativer Recall",
    help: "Folgt Verknüpfungen zwischen zusammenhängenden Erinnerungen beim Abruf.",
  },
  "continuityEngine.patternSurfacing.enabled": {
    label: "Muster einblenden",
    help: "Greift wiederkehrende Muster in der Antwort auf.",
  },
  "continuityEngine.tasteGate.enabled": {
    label: "Taste-Gate",
    help: "Begrenzt Assoziationen pro Sitzung auf die treffendsten Treffer.",
  },
  "continuityEngine.overlays.enabled": {
    label: "Kontinuitäts-Overlays",
    help: "Fügt das aktuelle Kontinuitäts-Overlay in den Prompt ein.",
  },
  "continuityEngine.contradictionDetection.enabled": {
    label: "Widerspruchsprüfung",
    help: "Prüft aktive Overlays gegeneinander auf Widersprüche.",
  },
  "continuityEngine.doctor.enabled": {
    label: "Kontinuitäts-Check (Doctor)",
    help: "Führt eine Selbstprüfung des Kontinuitäts-Graphen aus.",
  },
  "continuityEngine.associativeRecall.graphIndex.enabled": {
    label: "Assoziativer Graph-Index",
    help: "Pflegt einen schnellen Graph-Index für assoziative Sprünge im Recall.",
  },
  "continuityEngine.overlays.autoCreateOnRecall": {
    label: "Overlays beim Recall anlegen",
    help: "Erzeugt beim Abruf automatisch vorläufige Kontinuitäts-Overlays.",
  },
  "continuityEngine.overlays.provisionalByDefault": {
    label: "Neue Overlays vorläufig",
    help: "Markiert neue Overlays als vorläufig, bis sie mehrfach bestätigt sind.",
  },
  "continuityEngine.overlays.autoResolveContradictions": {
    label: "Overlay-Konflikte automatisch lösen",
    help: "Ersetzt widersprüchliche Overlays mit geringerer Sicherheit automatisch.",
  },
  "conversationReactivationRecall.visibleHints": {
    label: "Sichtbare Reaktivierungs-Hinweise",
    help: "Kennzeichnet wieder aufgegriffene Gesprächsfäden deutlich im Kontext.",
  },
  "dreaming.narrative.enabled": {
    label: "Traum-Erzählung",
    help: "Schreibt aus jeder Konsolidierung eine kurze zusammenhängende Erzählung.",
  },
  "dreaming.narrative.diary": {
    label: "Traum-Tagebuch",
    help: "Hängt jede Erzählung an die Datei DREAMS.md des Agenten an.",
  },
  "dreaming.narrative.storeAsMemory": {
    label: "Erzählung als Erinnerung speichern",
    help: "Speichert jede Traum-Erzählung zusätzlich als eigene Erinnerung.",
  },
  "dreaming.narrative.diaryFromUserChats": {
    label: "Tagebuch aus Nutzerchats",
    help: "Schreibt auch leichte Traum-Notizen aus zugeordneten Nutzerchats in DREAMS.md.",
  },
  "memoryDynamics.flashbulbEncoding": {
    label: "Flashbulb-Verankerung",
    help: "Verleiht stark emotionalen Erinnerungen eine fast dauerhafte Stärke.",
  },

  // 147–156: Emotion & Jev
  "emotion.tier": {
    label: "Stufe der Emotions-Engine",
    help: "Höchste Analysestufe für die affektive Auswertung eingehender Nachrichten.",
  },
  "emotion.t2.enabled": {
    label: "Emotions-Stufe 2",
    help: "Aktiviert die kontextuelle Zwischenstufe vor einer möglichen LLM-Auswertung.",
  },
  "emotion.t3.captureMode": {
    label: "T3-Erfassungsmodus",
    help: "„Verzögert“ führt Stufe 3 im Hintergrund-Job aus; „Direkt“ direkt während der Erfassung.",
  },
  "emotion.t3.onlyWhenProviderAvailable": {
    label: "T3 nur bei verfügbarem Provider",
    help: "Überspringt Stufe 3 lautlos, wenn keine LLM-Route eingerichtet ist.",
  },
  "emotion.jev.enabled": {
    label: "Jev-Emotions-Engine",
    help: "Aktiviert die eigenständige Jev-Emotionslaufzeit.",
  },
  "emotion.jev.mode": {
    label: "Jev-Emotionsmodus",
    help: "„Schatten“ protokolliert den Jev-Zustand ohne Prompt-Ausgabe; „Aktiv“ bindet ihn ein.",
  },
  "emotion.jev.agents.main": {
    label: "Jev für main aktiv",
    help: "Aktiviert die Jev-Emotionsverfolgung für den Agenten main.",
  },
  "emotion.jev.agents.bernhardine": {
    label: "Jev für bernhardine aktiv",
    help: "Aktiviert die Jev-Emotionsverfolgung für den Agenten bernhardine.",
  },
  "emotion.jev.agents.heisenberg": {
    label: "Jev für heisenberg aktiv",
    help: "Aktiviert die Jev-Emotionsverfolgung für den Agenten heisenberg.",
  },

  // 157–183: Obsidian & Reviews
  "obsidianBridge.mode": {
    label: "Brücken-Modus",
    help: "„Ergänzen“ erstellt Prüfpakete; „Anwenden“ schreibt freigegebene Änderungen in verwaltete Vault-Notizen.",
  },
  "obsidianBridge.dryRun": {
    label: "Trockenlauf (Dry Run)",
    help: "Simuliert Vault-Vorgänge, ohne Markdown-Dateien zu verändern.",
  },
  "obsidianBridge.allowWrite": {
    label: "Vault-Schreibzugriff erlauben",
    help: "Hauptschalter zum Schreiben gespiegelter Notizen in den bestätigten Vault.",
  },
  "obsidianBridge.autoApplyLowRisk": {
    label: "Risikoarme Updates automatisch anwenden",
    help: "Übernimmt rein ergänzende Notiz-Updates ohne manuelle Paket-Freigabe.",
  },
  "obsidianBridge.watch": {
    label: "Vault-Änderungen beobachten",
    help: "Überwacht bestätigte Vault-Dateien auf externe Bearbeitungen.",
  },
  "obsidianBridge.requireUserApproval": {
    label: "Freigabe vor Änderung verlangen",
    help: "Verlangt eine ausdrückliche Zustimmung, bevor bestehende Vault-Notizen geändert werden.",
  },
  "obsidianBridge.dashboardLayer.enabled": {
    label: "Obsidian-Dashboard-Ebene",
    help: "Erzeugt strukturierte Markdown-Übersichten innerhalb des Vaults.",
  },
  "obsidianBridge.tombstoneOnDelete": {
    label: "Löschmarker statt Hartlöschung",
    help: "Setzt einen Tombstone-Vermerk, statt entfernte gespiegelte Einträge sofort zu löschen.",
  },
  "obsidianBridge.applyApprovedOnly": {
    label: "Nur freigegebene Einträge anwenden",
    help: "Lehnt jedes Prüfpaket-Element ab, das keine ausdrückliche Freigabe hat.",
  },
  "obsidianBridge.backupBeforeApply": {
    label: "Backup vor Vault-Änderung",
    help: "Legt vor dem Bearbeiten von Vault-Notizen einen Sicherungsstand an.",
  },
  "obsidianBridge.auditLog": {
    label: "Obsidian-Prüfprotokoll",
    help: "Protokolliert die Änderungen der Vault-Brücke. Lesezugriffe werden nicht protokolliert.",
  },
  "obsidianBridge.requireVaultPathConfirmation": {
    label: "Vault-Pfadbestätigung verlangen",
    help: "Verlangt eine signierte Einmal-Bestätigung, bevor in einen Vault-Pfad geschrieben wird.",
  },
  "obsidianBridge.semanticGraph.enabled": {
    label: "Semantischer Graph-Export",
    help: "Exportiert semantische Verknüpfungen in den Obsidian-Graphen.",
  },
  "obsidianBridge.provenanceGraph.enabled": {
    label: "Herkunfts-Graph",
    help: "Verknüpft verdichtete Notizen zurück mit ihren ursprünglichen Erinnerungen.",
  },
  "obsidianBridge.deepMaintenance.enabled": {
    label: "Tiefenwartung",
    help: "Prüft gespiegelte Notizen regelmäßig auf verwaiste oder defekte Links.",
  },
  "obsidianBridge.adversarialDeep.enabled": {
    label: "Kritische Tiefenprüfung",
    help: "Sucht bei der Wartung gezielt nach Widersprüchen im gespiegelten Wissen.",
  },
  "obsidianBridge.weekly.enabled": {
    label: "Wöchentlicher Vault-Bericht",
    help: "Erstellt einmal pro Woche eine konsolidierte Übersicht im Vault.",
  },
  "obsidianBridge.soulPatch.enabled": {
    label: "SOUL-Patch-Vorschläge",
    help: "Erlaubt Vorschläge für Identitäts- und SOUL-Anpassungen über Obsidian-Prüfpakete.",
  },
  "obsidianBridge.morningReview.delivery": {
    label: "Zustellung",
    help: "Legt fest, ob der Morgen-Review im Chat gemeldet oder still geschrieben wird.",
  },
  "obsidianBridge.morningReview.session": {
    label: "Sitzungsmodus",
    help: "Führt den Rückblick in einer isolierten Cron-Sitzung oder im laufenden Chat aus.",
  },
  "obsidianBridge.morningReview.status": {
    label: "Einrichtungsstatus",
    help: "Zeigt an, ob die Cron-Einrichtung für den Morgen-Review abgeschlossen ist.",
  },
  "obsidianBridge.morningReview.writeReviewBundle": {
    label: "Prüfpaket schreiben",
    help: "Schreibt ein strukturiertes Morgen-Review-Paket in Obsidian.",
  },
  "obsidianBridge.eveningReview.delivery": {
    label: "Zustellung",
    help: "Legt fest, ob der Abend-Review im Chat gemeldet oder still geschrieben wird.",
  },
  "obsidianBridge.eveningReview.session": {
    label: "Sitzungsmodus",
    help: "Führt den Rückblick in einer isolierten Cron-Sitzung oder im laufenden Chat aus.",
  },
  "obsidianBridge.eveningReview.status": {
    label: "Einrichtungsstatus",
    help: "Zeigt an, ob die Cron-Einrichtung für den Abend-Review abgeschlossen ist.",
  },

  // 184–205: Runtime, Caches & Global Model Default
  language: {
    label: "Sprache der Oberfläche",
    help: "Standardsprache für PLUR1BUS-Befehlsantworten und Operator-Oberflächen.",
  },
  "healthWatch.gatewayLog": {
    label: "Gateway-Log-Überwachung",
    help: "Prüft aktuelle Gateway-Logs auf stockende Antworten, DB-Sperren und Speicherdruck.",
  },
  "namespaces.crossNamespaceRecall": {
    label: "Namespace-übergreifender Recall",
    help: "Lässt den Recall auch die konfigurierten Partner-Namespaces mitlesen. Speichern geht nur, wenn openclaw.json einen Block namespaces hat.",
  },
  "runtime.recallPrewarm.enabled": {
    label: "Recall-Vorwärmung beim Start",
    help: "Wärmt Embedding- und LanceDB-Handles kurz nach dem Start vor, um die erste Antwort zu beschleunigen.",
  },
  "runtime.detachPostTurnWork": {
    label: "Nachlauf vom Aufrufer trennen",
    help: "Führt die Hintergrund-Extraktion nach einer Runde getrennt von der Aufrufer-Identität aus.",
  },
  "runtime.deferPostTurnLlm": {
    label: "Post-Turn-LLM aufschieben",
    help: "Reiht leichte Traum- und Episoden-Extraktion für den Nachlauf-Job ein statt direkt im Turn.",
  },
  "runtime.lancedbCompaction.enabled": {
    label: "Automatische LanceDB-Verdichtung",
    help: "Verdichtet fragmentierte LanceDB-Partitionen automatisch ab der Fragment-Schwelle.",
  },
  "runtime.pressureGateEnabled": {
    label: "Speicherdruck-Schutz",
    help: "Drosselt unkritische Hintergrundarbeit, wenn der Prozess-RAM die Warnschwelle erreicht.",
  },
  "runtime.embeddingCacheEnabled": {
    label: "Embedding-Cache",
    help: "Hält aktuelle Anfrage- und Textvektoren im RAM, um doppelte Embedding-Aufrufe zu sparen.",
  },
  "runtime.llmResultCacheEnabled": {
    label: "LLM-Ergebnis-Cache",
    help: "Speichert deterministische PLUR1BUS-Hintergrundklassifikationen zwischen.",
  },
  "runtime.lancedbCompaction.fragmentThreshold": {
    label: "Fragment-Schwelle für Verdichtung",
    help: "Anzahl der Fragmente pro Partition, ab der LanceDB automatisch verdichtet wird.",
  },
  "runtime.embeddingCachePersist": {
    label: "Embedding-Cache dauerhaft sichern",
    help: "Speichert den Embedding-Cache über Gateway-Neustarts hinweg auf der Festplatte.",
  },
  "runtime.embeddingCacheScope": {
    label: "Geltungsbereich Embedding-Cache",
    help: "Trennt zwischengespeicherte Embeddings pro Agent oder teilt sie zwischen Agenten.",
  },
  "runtime.embeddingCacheMetrics": {
    label: "Metriken für Embedding-Cache",
    help: "Protokolliert regelmäßig Treffer- und Fehlerraten des Embedding-Caches.",
  },
  "runtime.embeddingCacheCoalesce": {
    label: "Parallele Embeddings bündeln",
    help: "Fasst identische gleichzeitig laufende Embedding-Anfragen zusammen.",
  },
  "runtime.llmResultCachePersist": {
    label: "LLM-Cache dauerhaft sichern",
    help: "Speichert zwischengespeicherte Hintergrund-LLM-Ergebnisse über Neustarts hinweg.",
  },
  "runtime.llmResultCacheMetrics": {
    label: "Metriken für LLM-Cache",
    help: "Erfasst Treffer- und Fehlerraten für den Hintergrund-LLM-Cache.",
  },
  "runtime.recallTimeoutMs": {
    label: "Recall-Timeout",
    help: "Hartes Zeitlimit für einen einzelnen Recall-Vorgang.",
  },
  "runtime.captureTimeoutMs": {
    label: "Capture-Timeout",
    help: "Hartes Zeitlimit für die Nachbearbeitung nach einer Runde.",
  },
  "runtime.backgroundPriority": {
    label: "Priorität Hintergrundjobs",
    help: "Ausführungspriorität für nicht-interaktive Wartungsaufgaben.",
  },
  "runtime.traceRegistrations": {
    label: "Plugin-Registrierungen loggen",
    help: "Gibt beim Start ausführliche Registrierungs-Logs aus (nur für Fehlersuche).",
  },
  "llmRouter.defaultModel": {
    label: "Standardmodell für alle Agenten",
    help: "Wird für alle Hintergrundaufgaben genutzt, solange weder Agent noch Aufgabe ein eigenes Modell festlegen. Ein noch nicht freigegebenes Modell erhält beim Speichern automatisch die nötige Plugin-Berechtigung.",
  },
});

export const UNITS_DE = Object.freeze({
  skills: "Skills",
  cards: "Karten",
  MB: "MB",
  rows: "Zeilen",
  memories: "Erinnerungen",
  ms: "ms",
  scopes: "Bereiche",
  turns: "Runden",
  records: "Einträge",
  "calls/day": "Aufrufe/Tag",
  chars: "Zeichen",
  tokens: "Tokens",
  texts: "Texte",
  min: "Min.",
  s: "Sek.",
  hours: "Std.",
  fragments: "Fragmente",
});

// Keyed by exact English label OR raw enum value so both `valueLabels` and raw enums localize cleanly.
export const VALUE_LABELS_DE = Object.freeze({
  "Same text only": "Nur gleicher Text",
  "Similar text": "Ähnlicher Text",
  // By English valueLabel
  Auto: "Automatisch",
  On: "An",
  Off: "Aus",
  "Host policy": "Host-Richtlinie",
  "Reviewed only": "Nur geprüft",
  "Direct repeated": "Direkt wiederholt",
  Shadow: "Schatten",
  "Reserved slots": "Reservierte Plätze",
  "Reciprocal rank fusion": "Reciprocal Rank Fusion (RRF)",
  Always: "Immer",
  "Float (default)": "Float (Standard)",
  "Base64 (compact)": "Base64 (kompakt)",
  "Local transformers": "Lokal (Transformers)",
  Disabled: "Deaktiviert",
  "Strip header": "Kopfzeile entfernen",
  "Keep header": "Kopfzeile behalten",
  Cohere: "Cohere",
  Jina: "Jina",
  Voyage: "Voyage",
  TEI: "TEI",
  "Telegram direct chat": "Telegram-Direktchat",
  "Prompt only": "Nur im Prompt",
  "Pending only": "Nur ausstehend",
  Webhook: "Webhook",
  "Host callback": "Host-Callback",
  Augment: "Ergänzen",
  Medium: "Mittel",
  High: "Hoch",
  Critical: "Kritisch",
  All: "Alle",
  Batch: "Stapelweise",
  "Per-row": "Zeilenweise",
  "T1 (lexical)": "T1 (lexikalisch)",
  "T2 (extended)": "T2 (erweitert)",
  "T3 (LLM)": "T3 (LLM)",
  "Deferred (recommended)": "Verzögert (empfohlen)",
  Inline: "Direkt (Inline)",
  Active: "Aktiv",
  Apply: "Anwenden",
  Announce: "Ankündigen",
  Silent: "Still",
  Isolated: "Isoliert",
  Current: "Aktuell",
  "Pending setup": "Einrichtung offen",
  Deutsch: "Deutsch",
  English: "English",
  "Per agent": "Pro Agent",
  Shared: "Geteilt",
  Low: "Niedrig",
  Normal: "Normal",
  // By raw enum value (fallback when valueLabels omitted)
  auto: "Automatisch",
  host: "Host-Richtlinie",
  on: "An",
  off: "Aus",
  reviewed: "Nur geprüft",
  "direct-repeated": "Direkt wiederholt",
  shadow: "Schatten",
  slots: "Reservierte Plätze",
  rrf: "Reciprocal Rank Fusion (RRF)",
  always: "Immer",
  float: "Float (Standard)",
  base64: "Base64 (kompakt)",
  "local-transformers": "Lokal (Transformers)",
  disabled: "Deaktiviert",
  strip: "Kopfzeile entfernen",
  keep: "Kopfzeile behalten",
  telegram: "Telegram-Direktchat",
  prompt: "Nur im Prompt",
  pending_only: "Nur ausstehend",
  webhook: "Webhook",
  host_callback: "Host-Callback",
  augment: "Ergänzen",
  low: "Niedrig",
  medium: "Mittel",
  high: "Hoch",
  critical: "Kritisch",
  all: "Alle",
  batch: "Stapelweise",
  rows: "Zeilenweise",
  t1: "T1 (lexikalisch)",
  t2: "T2 (erweitert)",
  t3: "T3 (LLM)",
  deferred: "Verzögert (empfohlen)",
  inline: "Direkt (Inline)",
  active: "Aktiv",
  apply: "Anwenden",
  announce: "Ankündigen",
  silent: "Still",
  isolated: "Isoliert",
  current: "Aktuell",
  pending_setup: "Einrichtung offen",
  agent: "Pro Agent",
  shared: "Geteilt",
  normal: "Normal",
});

export const CAPTURE_CHUNKING_DE = Object.freeze({
  automatisch: Object.freeze({
    label: "Automatisch (Jev)",
    detail: "Jev entscheidet je Nachricht: Zusammenhängendes (Rezept, Anleitung) bleibt ganz, unabhängige Punkte werden geteilt, unklare Fälle behalten beides. Sendet die Nachricht an TypeSafe; braucht einen Jev-API-Key, sonst wirkt es wie Beides.",
  }),
  beides: Object.freeze({
    label: "Beides",
    detail: "Behält die ganze Nachricht und speichert zusätzlich die einzelnen Teile. Bester Recall in der Messung: 64 %.",
  }),
  geteilt: Object.freeze({
    label: "Nur Teile",
    detail: "Speichert nur die einzelnen Teile. Spart etwa eine Zeile pro geteilter Nachricht, verliert aber Kontext: 49 %.",
  }),
  ganz: Object.freeze({
    label: "Ganz",
    detail: "Keine Aufteilung, die Nachricht bleibt eine einzelne Zeile: 36 %.",
  }),
});

export const RERANKER_CHOICES_DE = Object.freeze({
  "local-bge": Object.freeze({
    label: "Lokal BGE",
    detail: "Mehrsprachig, lokal integriert, kein API-Key nötig. Der kostenlose Standard.",
  }),
  "local-jina": Object.freeze({
    label: "Lokal JinaAI",
    detail: "Mehrsprachiger Jina-Reranker v2, läuft lokal ohne API-Key. Wird beim ersten Einsatz geladen und per Hash geprüft.",
  }),
  cohere: Object.freeze({
    label: "Cohere",
    detail: "Gehostetes Cohere-Reranking (Standard rerank-v5.0-fast). Braucht COHERE_API_KEY oder reranker.apiKey/apiKeyRef/apiKeyEnv.",
  }),
  jina: Object.freeze({
    label: "JinaAI (Gehostet)",
    detail: "Gehostete Jina-Reranking-API (jina-reranker-v2-base-multilingual). Braucht JINA_API_KEY oder reranker.apiKey/apiKeyRef/apiKeyEnv.",
  }),
  voyage: Object.freeze({
    label: "Voyage AI",
    detail: "Gehostetes Voyage-AI-Reranking (rerank-2.5). Braucht VOYAGE_API_KEY oder reranker.apiKey/apiKeyRef/apiKeyEnv.",
  }),
  remote: Object.freeze({
    label: "Eigener HTTP-Reranker",
    detail: "Selbst gehosteter oder eigener HTTP-Reranker (Cohere/Jina/Voyage/TEI-Protokoll). Braucht reranker.baseUrl; API-Key ist optional.",
  }),
  disabled: Object.freeze({
    label: "Aus",
    detail: "Kein Reranking. Recall liefert Kandidaten direkt nach Vektor-Ähnlichkeit.",
  }),
});

export const EMBEDDING_FAMILIES_DE = Object.freeze({
  "jina-v5-nano": Object.freeze({
    familyLabel: "JinaAI v5 Text Nano",
    description: "Schnelles mehrsprachiges Retrieval-Modell mit klarer Trennung von Treffern und Rauschen bei geringem Speicherbedarf.",
    recommendedSuffix: "Empfohlene Breite ({d}d).",
  }),
  "embeddinggemma-2": Object.freeze({
    familyLabel: "EmbeddingGemma 2",
    description: "Kommerziell nutzbares Apache-2.0-Modell für viele Sprachen mit 8K-Kontext; Standard für neue lokale Speicher.",
    defaultSuffix: "Standardbreite für neue lokale Speicher ({d}d).",
  }),
  "jina-v3-multilingual": Object.freeze({
    familyLabel: "JinaAI v3 Multilingual",
    description: "Matryoshka-Modell für 89 Sprachen, erhalten für bestehende Speicher und hohe Dimensionen.",
  }),
  "e5-multilingual": Object.freeze({
    familyLabel: "E5 Multilingual Small",
    description: "Kompaktes Modell mit fester Breite ohne API-Key, kommerziell nutzbar.",
  }),
});

export const LLM_TASKS_DE = Object.freeze({
  merging: "Merge-Entscheidungen",
  "capture-summary": "Capture-Zusammenfassung",
  "recall-query-summary": "Suchanfragen-Zusammenfassung",
  "memory-compaction": "Erinnerungs-Verdichtung",
  "conflict-resolution": "Konfliktlösung",
  "rem-pattern-analysis": "Musteranalyse",
  "conversation-insights": "Gesprächs-Erkenntnisse",
  "dream-narrative": "Traum-Erzählung",
  "dream-echo": "Traum-Echo",
  "episode-extraction": "Episoden-Extraktion",
  afterthought: "Nachbetrachtung",
  "persona-voice": "Persona-Stimme",
  wiki: "Wiki-Antwort-Synthese",
  "continuity-overlay": "Kontinuitäts-Overlay",
  "overlay-audit-contradiction": "Overlay-Widerspruchsprüfung",
  "memory-text-contradiction": "Erinnerungs-Widerspruchsprüfung",
  emotionT3: "Emotionsanalyse",
  "emotion-encoding": "Erinnerungs-Gewichtung / Encoding",
  schicht15: "Wissens-Promotion",
  skillMiner: "Skill-Extraktion",
  criticalPush: "Kritische Einstufung",
});

export const TEMPERAMENTS_DE = Object.freeze({
  ausgewogen: Object.freeze({
    label: "ausgewogen · reagiert ×1,0 · Stimmung hält ×1,0",
    legend: "Reagiert ×1,0, Stimmung hält ×1,0, neutrale Grundstimmung.",
  }),
  warm: Object.freeze({
    label: "warm · reagiert ×1,5 · Stimmung hält ×1,3",
    legend: "Reagiert ×1,5, Stimmung hält ×1,3, Grundstimmung Freude 0,35, Vertrauen 0,5.",
  }),
  kühl: Object.freeze({
    label: "kühl · reagiert ×0,8 · Stimmung hält ×0,7",
    legend: "Reagiert ×0,8, Stimmung hält ×0,7, Grundstimmung Neugier 0,3, Freude 0,15.",
  }),
  feurig: Object.freeze({
    label: "feurig · reagiert ×1,8 · Stimmung hält ×1,5",
    legend: "Reagiert ×1,8, Stimmung hält ×1,5, Grundstimmung Freude 0,3, Neugier 0,3.",
  }),
  stoisch: Object.freeze({
    label: "stoisch · reagiert ×0,5 · Stimmung hält ×0,6",
    legend: "Reagiert ×0,5, Stimmung hält ×0,6, neutrale Grundstimmung.",
  }),
});

export const CREDENTIALS_DE = Object.freeze({
  embedding: Object.freeze({
    label: "Embedding",
    purpose: "Wandelt Texte in Vektoren für Speicherung und Abruf um.",
  }),
  embeddingFallback: Object.freeze({
    label: "Embedding-Fallback",
    purpose: "Ersatz-Provider bei Ausfall des primären Embedding-Dienstes.",
  }),
  reranker: Object.freeze({
    label: "Reranker",
    purpose: "Sortiert Recall-Kandidaten nach Relevanz neu.",
  }),
  merging: Object.freeze({
    label: "Zusammenführen (Merging)",
    purpose: "Prüft, ob zwei ähnliche Erinnerungen denselben Sachverhalt meinen.",
  }),
  knowledgePromotion: Object.freeze({
    label: "Wissens-Promotion",
    purpose: "Übernimmt wiederkehrende Erkenntnisse in KNOWLEDGE.md.",
  }),
  skillMiner: Object.freeze({
    label: "Skill Miner",
    purpose: "Leitet wiederverwendbare Workflow-Skills aus Gesprächen ab.",
  }),
  criticalPush: Object.freeze({
    label: "Kritische Hinweise",
    purpose: "Stuft dringende Befunde ein und meldet sie dem Betreiber.",
  }),
  emotionTier3: Object.freeze({
    label: "Emotions-Stufe 3",
    purpose: "Tiefe affektive Auswertung einzelner Gesprächsrunden.",
  }),
  remindersJev: Object.freeze({
    label: "Erinnerungen (Jev)",
    purpose: "Gehosteter TypeSafe-Jev-Dienst für die Erinnerungs-Erkennung.",
  }),
  captureChunkingJev: Object.freeze({
    label: "Capture-Aufteilung (Jev)",
    purpose: "Gehosteter TypeSafe-Jev-Klassifikator zum Aufteilen langer Nachrichten.",
  }),
});

export const GATEWAY_SIGNALS_DE = Object.freeze({
  "agent-db-cleanup": "Bereinigung der Agent-Datenbank fehlgeschlagen",
  "ingress-stall": "Übernahme eingehender Kanal-Nachrichten stockt",
  "reply-dropped": "Runde ohne Antwort-Payload abgeschlossen",
  "memory-critical": "Gateway-Speicherdruck kritisch",
});

export const LLM_FAILURE_HINTS_DE = Object.freeze({
  timeout: "Zeitüberschreitung",
  auth: "Authentifizierung fehlgeschlagen",
  rate_limit: "Rate-Limit erreicht",
  quota: "Kontingent erschöpft",
  network: "Netzwerkfehler",
  model_unavailable: "Modell nicht verfügbar",
  permission_denied: "Berechtigung fehlt",
  invalid_response: "Ungültige Modellantwort",
  provider_error: "Provider-Fehler",
  unknown: "Unbekannte Ursache",
});

export const OPS_RUNTIME_DE = Object.freeze({
  recallTimeoutMs: "Recall-Timeout",
  captureTimeoutMs: "Capture-Timeout",
  maxConcurrentRecall: "Parallele Recalls",
  maxConcurrentCapturePerAgent: "Parallele Captures pro Agent",
  maxQueueDepthRecall: "Recall-Warteschlange",
  maxQueueDepthCapturePerAgent: "Capture-Warteschlange pro Agent",
  backgroundPriority: "Hintergrund-Priorität",
  pressureGateEnabled: "Speicherdruck-Schutz",
  recallCacheTtlMs: "Recall-Cache-TTL",
  embeddingCacheEnabled: "Embedding-Cache",
  llmResultCacheEnabled: "LLM-Ergebnis-Cache",
  llmResultCacheTtlMs: "LLM-Cache-TTL",
});

export const OBSIDIAN_COMMANDS_DE = Object.freeze({
  detect: "Listet alle auf diesem Rechner gefundenen Obsidian-Ziele auf.",
  use: "Übernimmt ein vorhandenes Ziel und erzeugt ein Einmal-Token.",
  create: "Legt ein neues Ziel an und erzeugt ein Einmal-Token.",
  confirm: "Löst das Token ein; erst dieser Schritt schreibt die Bestätigung.",
});

export const REEMBEDDING_STEPS_DE = Object.freeze({
  "dry-run": "Trockenlauf",
  estimate: "Größen- und Aufwandsschätzung",
  "target-fingerprint": "Ziel-Fingerabdruck prüfen",
  checkpoint: "Kopierfortschritt & Checkpoint",
  validation: "Rücklese- und Recall-Prüfung",
  switch: "Kontrollierte Umschaltung",
  rollback: "Rollback-Plan",
});

export const FEATURE_REASONS_DE = Object.freeze({
  workspace_disabled: "Workspace deaktiviert",
  conversation_access_disabled: "Gesprächszugriff deaktiviert",
  skill_workshop_unavailable: "Skill Workshop nicht verfügbar",
  cron_dispatch_unavailable: "Cron-Dispatch nicht verfügbar",
  reranker_unavailable: "Reranker-Laufzeit nicht verfügbar",
  merging_route_unavailable: "Merging-Route nicht verfügbar",
  feature_unavailable: "Funktion nicht verfügbar",
});

export const DEPENDENCIES_DE = Object.freeze({
  conversation_access: "Gesprächszugriff",
  skill_workshop: "Skill Workshop",
  cron_dispatch: "Cron-Dispatch",
  merging_route: "Merging-Route",
  reranker_runtime: "Reranker-Laufzeit",
});

export const PAUSED_HOOKS_DE = Object.freeze({
  automatic_capture: "Automatische Erfassung",
  automatic_recall: "Automatischer Recall",
  embedding: "Embedding",
  reranking: "Reranking",
  skill_miner: "Skill Miner",
  workspace_cron: "Workspace-Cron",
  workspace_obsidian: "Workspace-Obsidian",
  workspace_maintenance: "Workspace-Wartung",
});

export const RPC_RESULTS_DE = Object.freeze({
  reminder_download_started: "Der Download wurde gestartet.",
  reminder_switched: "Die Reminder-Erkennung wurde umgeschaltet.",
  reminder_restart_started: "Der Modellserver wird neu gestartet.",
  reminder_restart_unchanged: "Ein Neustart ist nur nach einem Ausfall des Modellservers verfügbar.",
  reminder_removed: "Das Modell wurde entfernt. Die Auswahl steht wieder auf Automatisch.",
  reminder_removed_unused: "Das Modell wurde entfernt. Die Auswahl der Erkennung bleibt unverändert.",
  reminder_not_ready: "Das Modell muss zuerst vollständig geladen und geprüft werden.",
  reminder_unsupported_platform: "Diese Plattform wird für lokale Modelle nicht unterstützt.",
  reminder_download_busy: "Es läuft bereits ein Download für ein anderes Modell.",
  reminder_non_commercial_license_acknowledgement_required: "Bestätige vor dem Download die LFM Open License v1.0.",
  reminder_config_write_unavailable: "Die Konfiguration kann in diesem Gateway nicht geändert werden.",
  decision_custom_saved: "Eigener Provider gespeichert. Er gilt sofort in der laufenden Generation; Schlüssel stehen nur als Name oder Verweis in der Konfiguration.",
  decision_custom_cleared: "Eigener Provider entfernt.",
  decision_egress_acknowledged: "Bestätigt: Erinnerungstexte, Nachrichten und Anfragen gehen an diesen Host. Die Bestätigung gilt nur für genau diesen Host.",
  decision_egress_revoked: "Bestätigung zurückgenommen. Externe Nutzungen ruhen, bis neu bestätigt wird.",
  decision_value_refused: "Die Eingabe wurde abgelehnt. https ist Pflicht; http nur für Loopback, private Netze, Tailnet und *.local; keine Zugangsdaten oder Query-Angaben in der Adresse; Link-Local- und Metadaten-Adressen nie. Schlüssel nur als Umgebungsvariable oder Secret-Name.",
  decision_custom_not_configured: "Dafür ist zuerst ein eigener Provider mit gültiger Adresse nötig.",
  instance_added: "Endpunkt hinzugefügt und einmal geprüft. Ohne Bestätigung der Datenweitergabe bleibt er gesperrt.",
  instance_updated: "Endpunkt geändert.",
  instance_removed_audit_failed: "Endpunkt entfernt. Der Eintrag im Prüfprotokoll ist fehlgeschlagen.",
  instance_removed: "Endpunkt entfernt. Zwecke, die ihn gewählt hatten, nehmen den nächsten Kandidaten.",
  instance_acknowledge_egress: "Bestätigt: Erinnerungstexte und Anfragen der freigegebenen Zwecke gehen an diesen Host. Die Bestätigung gilt nur für genau diesen Host.",
  instance_revoke_egress: "Bestätigung zurückgenommen. Der Endpunkt ist gesperrt und wird für keinen Zweck gewählt.",
  instance_profile_added: "Embedding-Profil gespeichert.",
  instance_profile_removed: "Embedding-Profil entfernt.",
  instance_use_set: "Zweck umgestellt. Er gilt sofort in der laufenden Generation.",
  instance_probed: "Probe abgeschlossen. Der Zustand der Endpunkte steht in der Tabelle.",
  instance_install_started: "Der Download wurde gestartet. Der Fortschritt steht im Bereich Lokaler Rückfall.",
  instance_install_cancelled: "Der Download wurde abgebrochen.",
  instance_install_unchanged: "Es läuft kein Download für diesen Platz.",
  instance_uninstalled_audit_failed: "Modell entfernt. Der Eintrag im Prüfprotokoll ist fehlgeschlagen.",
  instance_uninstalled: "Modell entfernt und Platz gestoppt.",
  instance_started: "Platz gestartet. Der Soll-Zustand bleibt auch nach einem Neustart des Gateways.",
  instance_stopped: "Platz gestoppt. Der Soll-Zustand ist jetzt gestoppt.",
  instance_restart_started: "Der Server dieses Platzes wird neu gestartet.",
  instance_restart_unchanged: "Ein Neustart ist nur nach einem Ausfall des Servers möglich.",
  instance_local_set: "Einstellung gespeichert.",
  instance_value_refused: "Die Eingabe wurde abgelehnt. https ist Pflicht; http nur für Loopback, private Netze, Tailnet und *.local; keine Zugangsdaten in der Adresse; Link-Local- und Metadaten-Adressen nie. Schlüssel nur als Umgebungsvariable oder Secret-Name; Schlüsselnamen anderer Dienste sind gesperrt.",
  instance_in_use: "Das geht nicht, solange diese Instanz als Embedding-Anbieter oder -Ziel dient.",
  instance_endpoint_exists: "Einen Endpunkt mit dieser Kennung gibt es schon.",
  instance_endpoint_unknown: "Diesen Endpunkt gibt es nicht.",
  instance_profile_exists: "Ein Profil mit dieser Kennung gibt es schon.",
  instance_profile_unknown: "Dieses Embedding-Profil gibt es nicht.",
  instance_not_ready: "Das Modell muss zuerst vollständig geladen und geprüft werden.",
  instance_capability_missing: "Der Endpunkt kann das nicht (Fähigkeit fehlt).",
  instance_reserved: "Diese Kennung ist für den lokalen Rückfall reserviert.",
  instance_config_write_unavailable: "Die Konfiguration kann in diesem Gateway nicht geändert werden.",
  instance_runtime_unavailable: "Die Instanz ist im Gateway derzeit nicht verfügbar.",
  instance_invalid_model: "Dieses Modell kennt der Katalog nicht.",
  instance_unsupported_platform: "Diese Plattform wird für lokale Modelle nicht unterstützt.",
  instance_download_busy: "Es läuft bereits ein Download.",
  instance_license_required: "Bestätige vor dem Download die Lizenz des Modells.",
  instance_artifact_not_pinned: "Für Embedding-Modelle ist kein Download festgelegt. Eigene Datei: openclaw plur1bus instance install --file …",
  instance_download_failed: "Der Download ist fehlgeschlagen. Es wurde nichts übernommen.",
  instance_integrity_failed: "Die Prüfung der Datei ist fehlgeschlagen (Hash, Größe oder Weiterleitung). Es wurde nichts übernommen.",
  reminder_custom_not_configured: "Dafür ist zuerst ein eigener Provider mit gültiger Adresse nötig (nur mit operator.admin einzurichten).",
  reminder_runtime_unavailable: "Die lokale Modellverwaltung ist im Gateway derzeit nicht verfügbar.",
  setting_saved: "In openclaw.json gespeichert. OpenClaw lädt das Plugin in etwa einer Minute neu; bis dahin bleibt der laufende Wert aktiv und die Änderung wird als ausstehend markiert.",
  capture_chunking_switched: "Speicherweise gespeichert. Der Plugin-Reload dauert rund eine Minute; danach gilt sie für neu erfasste Runden, bestehende Erinnerungen bleiben unverändert.",
  jev_key_saved: "Jev-API-Key gespeichert. OpenClaw lädt das Plugin in rund einer Minute neu; der Schlüssel wird hier niemals angezeigt.",
  jev_key_removed: "Gespeicherter Jev-API-Key entfernt. Nach dem Plugin-Reload nutzt Jev bei Bedarf wieder die Umgebungsvariable.",
  jev_key_unchanged: "Das Eingabefeld war leer. Der Jev-API-Key blieb unverändert.",
  chat_model_saved: "Chat-Modell gespeichert: Neue Sitzungen nutzen es nach dem Reload (ca. eine Minute), und angeheftete aktive Sitzungen wurden gelöst. Heartbeat-Sitzungen behalten ihr eigenes Modell.",
  chat_model_reset: "Chat-Modell-Auswahl entfernt. Der Agent behält sein aktuelles Modell bis zum nächsten Gateway-Start.",
  compaction_model_saved: "Modell für Gesprächs-Kompaktierung in openclaw.json gespeichert. Es gilt ab der nächsten Kompaktierung nach dem Reload.",
  compaction_model_reset: "Auswahl für das Kompaktierungs-Modell entfernt. Sitzungen nutzen wieder die gemeinsame Vorgabe oder ihr eigenes Modell.",
  compaction_model_unsupported: "Keine Änderung: Diese OpenClaw-Version unterstützt kein eigenes Kompaktierungs-Modell pro Agent. Bis dahin gilt nur der gemeinsame Standard.",
  knowledge_budget_saved: "Ausgabelimit für KNOWLEDGE.md gespeichert. Es gilt ab dem nächsten Lauf.",
  knowledge_budget_reset: "Agentenwert entfernt. Ab dem nächsten Lauf gilt das globale Limit oder der Standard.",
  knowledge_budget_unchanged: "Das Ausgabelimit für KNOWLEDGE.md ist unverändert.",
  temperament_saved: "Temperament in openclaw.json gespeichert. Nach dem Plugin-Reload reagiert und beruhigt sich der Agent mit dem neuen Temperament.",
  temperament_reset: "Eigene Temperament-Auswahl entfernt. Nach dem Reload gilt wieder die angegebene Rückfall-Stufe.",
  temperament_unchanged: "Nichts zu speichern: openclaw.json enthält dieses Temperament bereits.",
  experience_saved: "Erlebnis-Stufe gespeichert. Sie gilt ab dem nächsten Gespräch oder Job, ein Neustart ist nicht nötig. Einzelschalter bleiben unverändert.",
  experience_reset: "Auswahl der Erlebnis-Stufe entfernt. Ab dem nächsten Gespräch oder Job gilt die nächsthöhere Zeile (übrige Agenten, dann Grundstufe) oder alles läuft wie bisher.",
  experience_unchanged: "Nichts zu speichern: openclaw.json enthält diese Erlebnis-Stufe für die Zeile bereits.",
  feature_model_saved: "Modellauswahl in openclaw.json gespeichert. Nach dem Plugin-Reload (~1 Min.) gilt sie für neue Läufe; laufende Jobs beenden ihren aktuellen Durchgang.",
  reranker_switched: "Reranker in openclaw.json umgeschaltet. Bis der Plugin-Reload (~1 Min.) durchläuft, bleibt der bisherige Reranker aktiv.",
  embedding_profile_switched: "Embedding-Ziel gewählt. Das Modell wird jetzt geladen und geprüft; sobald es bereit ist, erscheinen die Migrations-Schaltflächen.",
  reembedding_planned: "Trockenlauf abgeschlossen. Prüfe unten die Schätzung und starte danach die Kopie.",
  reembedding_applied: "Kopie abgeschlossen und in der isolierten Ziel-Generation geprüft. Bereit zur Umschaltung.",
  reembedding_batch_applied: "Kopier-Stapel im Checkpoint gesichert. Setze fort, um den nächsten Stapel zu kopieren.",
  reembedding_resumed: "Nächster Kopier-Stapel abgeschlossen. Setze erneut fort, um die restlichen Karten zu kopieren.",
  reembedding_ready: "Alle Karten kopiert und semantische Recall-Prüfung bestanden. Bereit zur Umschaltung.",
  reembedding_switched: "Aktive Embedding-Generation umgeschaltet. Der Recall läuft jetzt im neuen Vektorraum.",
  reembedding_estimated: "Schätzung fertig. Prüfe unten Umfang, Preis und Dauer, bevor du die Kopie planst.",
  reembedding_run_started: "Die Kopie läuft im Hintergrund. Der Fortschritt steht unten; Änderungen während der Kopie werden automatisch nachgezogen.",
  reembedding_paused: "Kopie an der nächsten Stapelgrenze angehalten. Starte sie erneut, um dort weiterzumachen.",
  reembedding_cancelled: "Migration abgebrochen. Das aktive Gedächtnis ist unberührt; die Ziel-Kopie bleibt, bis du sie verwirfst.",
  reembedding_discarded: "Ziel-Kopie entfernt. Das aktive Gedächtnis wurde nicht angefasst.",
  reembedding_switched_back: "Auf das vorherige Embedding zurückgeschaltet. Seit dem Umschalten geschriebene Erinnerungen gibt es nur in der neueren Kopie.",
  reembedding_egress_acknowledged: "Bestätigt: Erinnerungstexte gehen für das Re-Embedding an diesen Host. Die Bestätigung gilt nur für genau diesen Host.",
  reembedding_egress_revoked: "Bestätigung zurückgenommen. Planen, Kopieren, Prüfen und Messen mit diesem Host sind gesperrt.",
  denied_egress: "Dieser eigene Endpunkt ist noch nicht bestätigt: Erinnerungstexte würden an ihn gehen. Bestätige zuerst den Host in der Embedding-Karte (oder per CLI acknowledge-egress).",
  denied_target: "Dieses Ziel ist ungültig. Prüfe Anbieter, Modell, Dimensionen, Schlüssel-Variable und Endpunkt.",
  denied_admin: "Skills freigeben, ablehnen oder zurückziehen braucht operator.admin: Der Workshop-Aufruf läuft über den Admin-Client des Plugins.",
  denied_state: "Die Migration ist gerade nicht in einem Zustand, in dem das möglich ist.",
  denied_neo_open: "Der Neo-Schritt dieser Migration ist noch offen. Bette die Neo-Vektoren in der Embedding-Karte neu ein oder überspringe sie und schalte dann erneut um. Das aktive Gedächtnis wurde nicht angefasst.",
  denied_catchup_open: "Es läuft noch eine Kopie, oder Änderungen seit der Prüfung fehlen in der Kopie. Warte die laufende Kopie ab oder nutze Nachziehen und schalte dann erneut um. Das aktive Gedächtnis wurde nicht angefasst.",
  denied_writes_pending: "Es werden noch Erinnerungen geschrieben. Versuch es gleich noch einmal; geändert wurde nichts.",
  denied_duplicate_ids: "Mehrere Erinnerungen haben dieselbe ID, deshalb wurde nichts geplant und nichts eingebettet. Das Gateway-Log nennt die Tabelle und die IDs. Bereinige sie zuerst (für Agenten-Tabellen mit scripts/dedupe-memory-ids.mjs) und plane dann neu.",
  denied_deletions_open: "Löschungen seit dem Umschalten ließen sich in der vorherigen Embedding-Generation nicht nachholen. Deshalb wurde nichts zurückgeschaltet, die aktuelle bleibt aktiv. Das Gateway-Log nennt Agent und Grund. Behebe ihn und versuche es dann erneut.",
  denied_source_changed: "Das aktive Gedächtnis hat sich nach der Prüfung geändert, und diese Kopie kann nicht nachziehen. Nutze Nachziehen, falls es angeboten wird; sonst brich die Migration ab und plane eine neue. Das aktive Gedächtnis wurde nicht angefasst.",
  denied_ack: "Bestätige zuerst, dass alles verloren geht, was seit dem Umschalten geschrieben oder geändert wurde. Löschungen bleiben erhalten.",
  denied_confirm: "Bestätige diesen Schritt zuerst.",
  reembedding_neo_started: "Die Neo-Vektoren werden im Hintergrund neu eingebettet. Der Fortschritt steht unten.",
  reembedding_neo_paused: "Neo-Einbettung angehalten. Starte sie erneut, um dort weiterzumachen.",
  reembedding_neo_skipped: "Neo-Vektoren für diese Migration übersprungen. Im neuen Raum sucht Neo nur nach Wörtern; ein Zurückschalten stellt die alten Vektoren wieder her.",
  reembedding_catchup_started: "Nachziehen gestartet. Änderungen seit der Prüfung werden kopiert und erneut geprüft; der Fortschritt steht unten.",
  reembedding_cleanup_dry: "Trockenlauf fertig. Es wurde nichts gelöscht; die Liste unten zeigt, was eine Bereinigung entfernen würde.",
  reembedding_cleanup_applied: "Bereinigung fertig. Die Liste unten zeigt, was entfernt wurde.",
  reembedding_rollback_planned: "Manueller Rollback-Trockenlauf geplant. Prüfe den Plan und starte die Kopie zur Wiederherstellung.",
  compaction_started: "Verdichtung gestartet. Die Partitionszeile zeigt den Fortschritt; Speicherwerte aktualisieren sich beim nächsten Health-Scan.",
  denied_busy: "Es läuft bereits eine Verdichtung. Warte, bis sie beendet ist.",
  denied_partition: "Unbekannte Partition.",
  denied_mode: "Dieses Dashboard ist schreibgeschützt. Setze controlUi.writeActions, um Änderungen freizuschalten.",
  denied_token: "Die Anfrage war abgelaufen. Bitte neu laden und erneut versuchen.",
  denied_action: "Unbekannte Aktion.",
  denied_choice: "Unbekannte Auswahl.",
  denied_value: "Der Wert wurde abgelehnt: Er liegt außerhalb des zulässigen Bereichs oder würde aktive Erinnerungen archivieren.",
  denied_batch_model: "Es wurde nichts geändert: Die Stapelgröße wirkt nur, solange das lokale Embedding-Modell EmbeddingGemma 2 aktiv ist.",
  denied_no_namespaces: "Es wurde nichts geändert: In openclaw.json fehlt der Block namespaces, es gibt also keinen weiteren Namensraum zum Mitlesen. Der Schalter allein würde den Speicher in eine andere Ablage verlegen.",
  denied_unknown_count: "Keine Änderung: Aktuelle Kartenzahlen sind noch nicht verfügbar, sodass das Limit nicht geprüft werden kann.",
  denied_key: "Dieser Provider benötigt zuerst einen API-Key. Richte ihn unter OpenClaw Secrets ein.",
  denied_key_replace: "Es wurde nichts geändert. Der gespeicherte Reranker-Schlüssel gehört zu einem anderen Provider oder einer anderen Adresse und würde bei diesem Wechsel gelöscht. „Aus“ und die lokalen Modelle behalten ihn. Bestätige das Löschen, wenn du trotzdem umschalten willst.",
  denied_key_unclear: "Es wurde nichts geändert. Aus der Konfiguration geht nicht hervor, zu welchem Provider der gespeicherte Reranker-Schlüssel gehört, deshalb bleibt er erhalten. Setze reranker.provider in openclaw.json einmal auf diesen Provider (zum Beispiel cohere) und schalte danach hier um. Oder bestätige, dass der Schlüssel gelöscht werden darf.",
  denied_not_ready: "Das vorbereitete Ziel ist noch nicht bereit.",
  skill_approved: "Skill freigegeben und im OpenClaw Skill Workshop aktiviert. Neue Sitzungen des Agenten laden ihn.",
  skill_approved_partial: "Skill aktiviert, aber einige Nachweis-Erinnerungen konnten noch nicht markiert werden. Bitte noch einmal freigeben.",
  skill_rejected: "Skill abgelehnt. Der Entwurf wurde verworfen und der Name für künftiges Mining gesperrt.",
  skill_retired: "Skill zurückgezogen: Er liegt jetzt im Workshop-Archiv (wiederherstellbar), der Name ist für künftiges Mining gesperrt.",
  skill_sync_off: "Der Skill-Workshop-Abgleich ist aus (skillMiner.hostSync.enabled), diese Aktion steht deshalb nicht zur Verfügung.",
  skill_sync_done: "Workshop-Stand aktualisiert.",
  skill_default_restart: "Gespeichert: Skill-Workshop-Modus propose und Skill-Gleichlauf an. Der Gateway startet dazu neu und ist einige Minuten nicht erreichbar (kleine Installation etwa 2, große bis zu 8); eine noch laufende Antwort wird zuvor abgewartet.",
  skill_default_applied: "Gespeichert: Skill-Workshop-Modus propose und Skill-Gleichlauf an.",
  skill_default_unchanged: "Nichts zu ändern: Skill-Workshop-Modus und Skill-Gleichlauf stehen schon so, oder der Workshop ist ausgeschaltet.",
  skill_default_conflict: "Die Config wurde im selben Moment von anderer Seite geändert. Es wurde nichts geschrieben; lade die Seite neu und versuche es erneut.",
  skill_default_in_progress: "Die Änderung läuft bereits. Warte einen Moment und lade die Seite neu.",
  skill_default_dismissed: "Ausgeblendet. Der Hinweis bleibt als Zeile ohne Knopf stehen.",
  skill_sync_failed: "Der Skill Workshop ließ sich nicht lesen. Der zuletzt bekannte Stand bleibt; siehe Gateway-Log.",
  skill_target_not_archived: "Der Skill ist nicht (mehr) archiviert, deshalb wurde nichts wiederhergestellt. Lade die Seite neu.",
  skill_restore_approved: "Skill aus dem Workshop-Archiv wiederhergestellt und die Erweiterung angewandt.",
  skill_restored_not_applied: "Der Skill wurde wiederhergestellt und ist wieder live, die Erweiterung wurde aber nicht angewandt. Gib sie erneut frei oder lehne sie ab.",
  skill_draft_changed: "Der Workshop-Entwurf hat sich geändert, seit du ihn geöffnet hast. Es wurde nichts getan. Lade die Seite neu.",
  skill_draft_missing: "Den Workshop-Entwurf zu diesem Vorschlag gibt es nicht mehr, daher wurde nichts angewendet. Lehne den Vorschlag ab, um ihn zu entfernen.",
  skill_already_applied: "Dieser Entwurf ist im Workshop schon angewendet, der Skill ist in Gebrauch. Gib den Vorschlag frei, um ihn abzuschließen.",
  skill_draft_not_found: "Dieser Workshop-Entwurf existiert nicht mehr. Lade die Seite neu.",
  skill_draft_unavailable: "Der OpenClaw Skill Workshop konnte zu diesem Entwurf nicht befragt werden (Zeitüberschreitung, fehlende Berechtigung oder Host nicht erreichbar). Es wurde nichts verändert; Details stehen im Gateway-Log.",
  skill_draft_bound: "Dieser Entwurf gehört zu einem PLUR1BUS-Vorschlag. Gib den Vorschlag frei oder lehne ihn ab.",
  skill_draft_stale: "Der Skill wurde nach diesem Entwurf geändert. Die Übernahme würde diese Änderungen überschreiben; bestätige das Überschreiben, um fortzufahren.",
  skill_draft_applied: "Entwurf über den OpenClaw Skill Workshop übernommen. Die vorherige Fassung bleibt dort wiederherstellbar.",
  skill_draft_discarded: "Entwurf über den OpenClaw Skill Workshop verworfen.",
  skill_target_archived: "Der Skill ist im OpenClaw Skill Workshop archiviert, deshalb lässt sich diese Erweiterung nicht freigeben. Stelle den Skill zuerst wieder her (openclaw skills workshop restore <Name>) oder lehne den Entwurf ab. Es wurde nichts verändert.",
  skill_base_changed: "Der Skill wurde seit diesem Entwurf verändert, deshalb wurde nichts angewendet. Bitte den Vorschlag neu prüfen.",
  skill_revision_changed: "Der Workshop-Entwurf hat sich geändert, seit du ihn geöffnet hast, deshalb wurde nichts angewendet. Bitte Ansicht aktualisieren und neu prüfen.",
  skill_queue_full: "Die Entwurfswarteschlange des Skill Workshops ist voll. Prüfe die wartenden Entwürfe (/learn drafts in OpenClaw) und versuche es erneut.",
  denied_skill: "Unbekannter Agent oder Entwurf.",
  skill_not_found: "Dieser Entwurf existiert im Verzeichnis nicht mehr.",
  skill_not_pending: "Dieser Entwurf steht nicht mehr zur Prüfung aus. Bitte Ansicht aktualisieren.",
  skill_not_active: "Dieser Skill ist nicht aktiv und kann nicht zurückgezogen werden.",
  skill_unbound: "Dieser Entwurf entstand vor der Workshop-Anbindung und kann nur abgelehnt werden.",
  skill_workshop_unavailable: "Der OpenClaw Skill Workshop ist für das Plugin nicht erreichbar, der Skill wurde nicht zurückgezogen. Es wurde nichts verändert.",
  skill_failed: "Der Skill Workshop hat die Änderung abgelehnt. Details stehen im Gateway-Log.",
  failed: "Die Änderung wurde nicht übernommen. Nichts wurde verändert.",
});
