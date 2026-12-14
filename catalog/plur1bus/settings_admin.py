"""Closed, profile-bound operator settings; saved does not mean activated."""
from __future__ import annotations

import copy
from contextlib import contextmanager
import json
import re

from .feature_models import PURPOSE_FEATURE, configured_routes
from .feature_profiles import PARITY_DEFAULT_FEATURES, parity_feature_enabled, targeted_recall_arm
from .experience import FEATURES as EXPERIENCE_FEATURES, LEVELS, experience_row, permitted, selection
from .generation import _atomic_json, _reject_symlink_components
from .jev_chunk_decider import credential_status as jev_credential_status
from .mood import PRESETS as TEMPERAMENT_PRESETS
from .retrieval_admin import active_runtime_view, config_path, context_revision
from .validation import ValidationError
from .writer_lock import writer_lock

# Only paths with an actual native runtime consumer belong here.
BOOLEANS = {
    "autoCapture": True, "autoRecall": True, "merging.enabled": True,
    "gc.enabled": True, "obsidianBridge.watch": False, "obsidianBridge.autoApplyLowRisk": False,
    "skillWorkshop.enabled": True,
    "schicht15.enabled": True, "semanticLens.enabled": True,
    "conversationReactivationRecall.enabled": True, "dreamEcho.enabled": True,
    "personaVoice.enabled": True, "continuityEngine.enabled": True,
    "memoryDynamics.flashbulbEncoding": False,
    "emotion.t3.enabled": False, "recall.queryRefinement.enabled": True,
    "metaCognition.enabled": False, "contradictionDisclosure.enabled": True,
    "dreaming.narrative.diaryFromUserChats": False,
    "recall.chronologicalGrouping": True,
    "recall.scopeArm.enabled": True,
    "recall.neighborExpansion.enabled": True,
}
LABELS = {
    "experience.level": "PLUR1BUS-Erlebnis",
    "dreaming.narrative.diaryFromUserChats": "Light-Träume aus Nutzer-Chats im Traumtagebuch",
    "autoCapture": "Automatisch speichern", "autoRecall": "Automatisch erinnern",
    "merging.enabled": "Ähnliche Erinnerungen zusammenführen", "gc.enabled": "Speicherbereinigung",
    "obsidianBridge.watch": "Obsidian-Änderungen beobachten", "skillWorkshop.enabled": "Skill Workshop",
    "obsidianBridge.autoApplyLowRisk": "Risikoarme Obsidian-Notizen automatisch importieren",
    "schicht15.enabled": "Schicht 15", "semanticLens.enabled": "Semantic Lens",
    "conversationReactivationRecall.enabled": "Gesprächsreaktivierung", "dreamEcho.enabled": "Dream Echo",
    "personaVoice.enabled": "Persona Voice", "continuityEngine.enabled": "Kontinuität",
    "memoryDynamics.flashbulbEncoding": "Flashbulb-Erinnerungen", "emotion.t3.enabled": "Emotionserkennung mit LLM (T3)",
    "recall.queryRefinement.enabled": "Suchanfragen verfeinern", "metaCognition.enabled": "Meta-Kognition",
    "contradictionDisclosure.enabled": "Widersprüche anzeigen", "capture.mode": "Speicherweise",
    "dailyConsolidation.decayMode": "Konsolidierung: Verfallsberechnung",
    "emotion.temperament": "Temperament",
    "recall.lexicalArm.mode": "Volltextsuche im Auto-Recall",
    "recall.chronologicalGrouping": "Erinnerungen chronologisch anzeigen",
    "embedding.encodingFormat": "Übertragungsformat für Embeddings",
    "recall.scopeArm.enabled": "Gezielte Suche in Quellunterhaltungen",
    "recall.adaptiveWidth.mode": "Kontextbreite an Trefferqualität anpassen",
    "recall.neighborExpansion.enabled": "Benachbarte Nachrichten einbeziehen",
}
ENUMS = {
    "experience.level": ("", *LEVELS),
    "dailyConsolidation.decayMode": ("batch", "rows"),
    "emotion.temperament": ("", *TEMPERAMENT_PRESETS),
    "recall.lexicalArm.mode": ("off", "shadow", "on"),
    "embedding.encodingFormat": ("float", "base64"),
    "recall.adaptiveWidth.mode": ("off", "shadow", "on"),
}
INTEGERS = {"recall.candidateTopK": (40, 5, 100), "recall.maxPromptMemories": (12, 5, 100)}
LABELS.update({"recall.candidateTopK": "Suchkandidaten vor dem Ranking",
               "recall.maxPromptMemories": "Erinnerungen im Prompt"})
HELP = {
    "experience.level": "Aware nutzt die Grundfunktionen. Accurate erlaubt zusätzlich Reranking und Suchverfeinerung. Active ergänzt Hintergrundverarbeitung. Alive erlaubt auch Skill Workshop, Persona und Afterthought. Ausgeschaltete Einzelfunktionen und gesonderte Freigaben gelten weiter.",
    "dreaming.narrative.diaryFromUserChats": "Light-Träume dürfen im isolierten Nutzer-Workspace ein Traumtagebuch schreiben. Gruppen und REM-Träume bleiben ausgeschlossen.",
    "recall.candidateTopK": "5 bis 100 Kandidaten je Suchpfad vor dem Ranking, Standard 40. Mehr Kandidaten können Ranking-Zeit kosten; sie landen nicht automatisch im Prompt.",
    "recall.maxPromptMemories": "Höchstens 5 bis 100 Erinnerungen im Prompt, Standard 12. Mehr Treffer können mehr Kontext-Tokens verbrauchen; das Zeichenbudget begrenzt zusätzlich.",
    "autoCapture": "Neue Gesprächsinhalte automatisch für das Langzeitgedächtnis verarbeiten. Manuelles Speichern bleibt davon unabhängig.",
    "autoRecall": "Passende Erinnerungen automatisch in den Gesprächskontext einfügen. Abschalten löscht keine gespeicherten Inhalte.",
    "merging.enabled": "Inhaltlich verwandte Erinnerungen auf eine Zusammenführung prüfen. Die bestehenden Sicherheits- und Freigaberegeln gelten weiter.",
    "gc.enabled": "Die konfigurierte Speicherbereinigung aktivieren. Ein globales Kartenlimit lässt sich in dieser Hermes-Version noch nicht über die Oberfläche festlegen.",
    "obsidianBridge.watch": "Änderungen im konfigurierten Obsidian-Workspace beobachten. Ohne eingerichteten Workspace gibt es nichts zu synchronisieren.",
    "obsidianBridge.autoApplyLowRisk": "Nur beim aktivierten Obsidian-Watch: kurze, risikoarme Notizen automatisch als unbestätigte Erinnerungen im privaten Profil speichern. Gemeinsame Speicher und KNOWLEDGE.md bleiben unangetastet.",
    "skillWorkshop.enabled": "Wiederkehrende Abläufe als Skill-Vorschläge aufbereiten. Vorschläge lassen sich im Skill Workshop prüfen und veröffentlichen.",
    "schicht15.enabled": "Zusätzliche kognitive Verarbeitung aktivieren. Verfügbarkeit und LLM-Nutzung hängen von den eingerichteten Funktionen ab.",
    "semanticLens.enabled": "Den Abruf um semantisch verknüpfte Erinnerungen ergänzen. Der private Index funktioniert auch ohne Obsidian. Bei gewählter Erlebnisstufe ist dafür mindestens Accurate nötig.",
    "conversationReactivationRecall.enabled": "Nach Gesprächspausen passende Erinnerungen und offene Themen ergänzen, damit der Wiedereinstieg leichter fällt.",
    "dreamEcho.enabled": "Passende Ergebnisse der Hintergrundverarbeitung in den Recall einbeziehen. Dafür müssen entsprechende Ergebnisse vorhanden sein.",
    "personaVoice.enabled": "Die konfigurierte Persona bei dafür vorgesehenen internen Verarbeitungsschritten berücksichtigen. Ändert nicht das Chat-Modell.",
    "continuityEngine.enabled": "Zusammenhänge und offene Gesprächsfäden über einzelne Nachrichten hinweg berücksichtigen.",
    "memoryDynamics.flashbulbEncoding": "Besonders wichtige oder emotional intensive Erinnerungen bei der Verarbeitung hervorheben und länger gewichten.",
    "emotion.t3.enabled": "Ein LLM für die zusätzliche Emotionseinschätzung verwenden. Benötigt ein verfügbares Aufgabenmodell und kann zusätzliche Tokens verbrauchen.",
    "emotion.temperament": "Bestimmt, wie stark dieser Agent reagiert und wie lange die Stimmung anhält. Ohne eigenes Preset gilt die gespeicherte Einstellung des Agenten oder Ausgewogen.",
    "recall.queryRefinement.enabled": "Bei schwachen ersten Suchtreffern eine verfeinerte Anfrage versuchen. Kann zusätzliche Embedding-Arbeit auslösen.",
    "recall.lexicalArm.mode": "Ergänzt die automatische Suche um Treffer zu Kennungen und Namen. Im Testlauf fließen die Volltexttreffer nur in die Diagnose ein. Die Funktion greift, sobald der Volltextindex verfügbar ist.",
    "recall.chronologicalGrouping": "Wählt zuerst nach Relevanz aus. Zeigt die ausgewählten Erinnerungen innerhalb derselben Quellunterhaltung von alt nach neu an.",
    "embedding.encodingFormat": "Base64 überträgt Vektoren kompakter. Es gilt für die native OpenAI-API. Andere Anbieter verwenden weiterhin ihr übliches Format.",
    "recall.adaptiveWidth.mode": "Kann bei vielen ähnlich guten Treffern mehr Erinnerungen aufnehmen. Das globale Zeichenbudget gilt weiterhin. Der Testlauf protokolliert nur die Entscheidung.",
    "recall.neighborExpansion.enabled": "Ergänzt freigegebene Nachrichten unmittelbar vor und nach guten Treffern aus derselben Quellunterhaltung, soweit sie ins Zeichenbudget passen.",
    "recall.scopeArm.enabled": "Sucht bei automatischem Recall zusätzliche Treffer in den Quellunterhaltungen der besten Treffer. Zusätzliche Treffer durchlaufen dieselben Freigabeprüfungen und das Reranking.",
    "metaCognition.enabled": "Lokale Feedback-Metriken mit einem LLM reflektieren. Die Reflexion ändert keine Einstellungen automatisch und kann Tokens verbrauchen.",
    "contradictionDisclosure.enabled": "Erkannte Widersprüche beim Erinnern sichtbar machen. Gegensätzliche Aussagen werden dadurch nicht automatisch gelöscht.",
    "capture.mode": "Ganz speichert Volltext, geteilt Segmente, beides beide Varianten. Automatisch lässt Jev entscheiden und sendet den Text an api.typesafe.ai. Ohne TYPESAFE_API_KEY bleibt es bei beides. Gilt für neue Captures.",
    "dailyConsolidation.decayMode": "Batch berechnet die Verfallsverarbeitung gebündelt; Einzelzeilen verwendet den zeilenweisen Pfad. Die Einstellung gilt für die nächste Konsolidierung.",
}
MODEL_LABELS = {"*": "Standard für interne Aufgaben", "conversation-insights": "Gesprächserkenntnisse",
    "emotion-encoding": "Emotionale Einordnung", "emotionT3": "Emotionserkennung (T3)",
    "episode-extraction": "Episoden erkennen", "merging": "Erinnerungen zusammenführen",
    "persona-voice": "Persona-Stimme", "recall-query-summary": "Suchanfrage zusammenfassen",
    "rem-pattern-analysis": "Muster im Hintergrund analysieren", "skillMiner": "Skills ableiten"}
MODEL_TASKS = sorted(set(PURPOSE_FEATURE.values()) | {"episode-extraction", "persona-voice", "*"})
EN_LABELS = {
    "experience.level": "PLUR1BUS experience",
    "dreaming.narrative.diaryFromUserChats": "Dream diary from user chats",
    "autoCapture": "Automatically save", "autoRecall": "Automatically recall",
    "merging.enabled": "Review similar memories for merging", "gc.enabled": "Storage cleanup",
    "obsidianBridge.watch": "Watch Obsidian changes", "skillWorkshop.enabled": "Skill Workshop",
    "obsidianBridge.autoApplyLowRisk": "Automatically import low-risk Obsidian notes",
    "schicht15.enabled": "Layer 1.5", "semanticLens.enabled": "Semantic Lens",
    "conversationReactivationRecall.enabled": "Conversation reactivation", "dreamEcho.enabled": "Dream Echo",
    "personaVoice.enabled": "Persona Voice", "continuityEngine.enabled": "Continuity",
    "memoryDynamics.flashbulbEncoding": "Flashbulb memories", "emotion.t3.enabled": "LLM emotion assessment (T3)",
    "recall.queryRefinement.enabled": "Refine search queries", "metaCognition.enabled": "Metacognition",
    "contradictionDisclosure.enabled": "Show contradictions", "capture.mode": "Storage mode",
    "dailyConsolidation.decayMode": "Consolidation decay calculation",
    "emotion.temperament": "Temperament",
    "recall.candidateTopK": "Search candidates before ranking", "recall.maxPromptMemories": "Memories in the prompt",
    "recall.lexicalArm.mode": "Full-text search in automatic recall",
    "recall.chronologicalGrouping": "Show memories chronologically",
    "embedding.encodingFormat": "Embedding transfer format",
    "recall.scopeArm.enabled": "Search within source conversations",
    "recall.adaptiveWidth.mode": "Adjust context width to match quality",
    "recall.neighborExpansion.enabled": "Include neighboring messages",
}
EN_HELP = {
    "experience.level": "Aware uses the core features. Accurate adds reranking and query refinement. Active allows background processing. Alive adds Skill Workshop, persona, and afterthought. Individual opt-outs and separate approvals still apply.",
    "dreaming.narrative.diaryFromUserChats": "Light dreams may write a diary in the isolated user workspace. Group chats and REM dreams are excluded.",
    "recall.candidateTopK": "Consider 5 to 100 candidates per search path before ranking. The default is 40. More candidates can increase ranking time.",
    "recall.maxPromptMemories": "Include 5 to 100 memories in the prompt, subject to the character budget. The default is 12.",
    "autoCapture": "Process new conversation content for long-term memory. Manual saving remains available.",
    "autoRecall": "Add matching memories to the conversation context. Stored records are retained when disabled.",
    "merging.enabled": "Review related memories for a possible merge. The existing approval rules apply.",
    "gc.enabled": "Run the configured memory cleanup. A global card limit is not editable here.",
    "obsidianBridge.watch": "Watch changes in the configured Obsidian workspace.",
    "obsidianBridge.autoApplyLowRisk": "With Obsidian watching enabled, save short low-risk notes as unverified private memories.",
    "skillWorkshop.enabled": "Turn recurring workflows into skill proposals. Review and publish proposals in the Skill Workshop.",
    "schicht15.enabled": "Enable additional cognitive processing for the configured features and models.",
    "semanticLens.enabled": "Supplement recall with semantically related memories. The private index works without Obsidian. When using experience levels, choose Accurate or higher.",
    "conversationReactivationRecall.enabled": "Surface relevant memories and open topics when a conversation resumes.",
    "dreamEcho.enabled": "Include related results from background processing in recall when those results are available.",
    "personaVoice.enabled": "Use the configured persona for supported internal tasks. The chat model stays the same.",
    "continuityEngine.enabled": "Track relationships and open threads across messages.",
    "memoryDynamics.flashbulbEncoding": "Highlight important or emotionally intense memories and keep them weighted for longer.",
    "emotion.t3.enabled": "Use a task model for additional emotion assessment. This can use extra tokens.",
    "emotion.temperament": "Controls how strongly this agent reacts and how long the mood lasts. Without an override, the agent uses its saved preset or Balanced.",
    "recall.queryRefinement.enabled": "Try a refined query when the initial search has weak results. This may run another embedding request.",
    "recall.lexicalArm.mode": "Find matching names and identifiers during automatic recall. In shadow mode, full-text matches are used only for diagnostics. Full-text search starts once the index is available.",
    "recall.chronologicalGrouping": "Select by relevance first. Show the selected memories from oldest to newest within the same source conversation.",
    "embedding.encodingFormat": "Base64 transfers vectors more compactly on the native OpenAI API. Other providers keep their usual format.",
    "recall.adaptiveWidth.mode": "Include more memories when many results score similarly well, within the global character budget. Shadow mode logs the decision only.",
    "recall.neighborExpansion.enabled": "Include authorized messages immediately before and after strong matches in their source conversation, within the character budget.",
    "recall.scopeArm.enabled": "Automatic recall can search the source conversations of its strongest matches. Additional candidates pass access checks and reranking.",
    "metaCognition.enabled": "Ask a task model to reflect on local feedback metrics. The reflection does not change settings.",
    "contradictionDisclosure.enabled": "Show contradictions during recall. Conflicting memories are retained.",
    "capture.mode": "Save full text, segments, or both. Automatic (Jev) sends eligible new capture text to api.typesafe.ai and falls back to both without a key.",
    "dailyConsolidation.decayMode": "Batch processes decay together. Per row uses the individual path. This applies to the next consolidation.",
}
EN_MODEL_LABELS = {
    "*": "Default for internal tasks", "conversation-insights": "Conversation insights",
    "emotion-encoding": "Emotion encoding", "emotionT3": "Emotion assessment (T3)",
    "episode-extraction": "Episode extraction", "merging": "Memory merging", "persona-voice": "Persona Voice",
    "recall-query-summary": "Summarize recall query", "rem-pattern-analysis": "Background pattern analysis",
    "skillMiner": "Skill mining",
}



# Each field is shown only through the authenticated, profile-bound settings view.
# Large integer ranges are bounded at both ends without expanding every option.
EXTENSIONS = {
    "skillWorkshop.hostSync.enabled": (False, "Check published skills", "Veröffentlichte Skills prüfen",
        "Compare published skills with the files in this profile. Manual edits are preserved.",
        "Veröffentlichte Skills mit den Dateien dieses Profils abgleichen. Manuelle Änderungen bleiben erhalten."),
    "mediaSpace.recall.mode": (("off", "on"), "Include media in recall", "Medien beim Erinnern",
        "Only for private local sessions. Switching on allows a prepared local service to start when needed. Calibrate thresholds from a search result in Media.",
        "Nur für private lokale Sitzungen. Nach dem Einschalten darf der eingerichtete Dienst bei Bedarf starten. Unter Medien kannst du die Schwellen mit einem Suchtreffer kalibrieren."),
    "mediaSpace.recall.maxSlots": ((2, 1, 4), "Media results", "Medientreffer", "Maximum additional results for a private recall.", "Höchstzahl zusätzlicher Treffer im privaten Recall."),
    "mediaSpace.recall.armTimeoutMs": ((300, 50, 2000), "Media time limit (ms)", "Zeitlimit für Medien (ms)", "Skip the media search when this budget expires.", "Nach Ablauf wird die Mediensuche übersprungen."),
    "mediaSpace.recall.relativeGatePercent": ((90, 1, 100), "Relative threshold (%)", "Relative Schwelle (%)", "Minimum similarity relative to the best match.", "Mindestähnlichkeit im Verhältnis zum besten Treffer."),
    "mediaSpace.recall.imageMinScorePercent": ((50, 1, 100), "Image threshold (%)", "Bildschwelle (%)", "Set from your measured image similarity scores.", "Nach den gemessenen Ähnlichkeiten für Bilder einstellen."),
    "mediaSpace.recall.audioMinScorePercent": ((50, 1, 100), "Audio threshold (%)", "Audioschwelle (%)", "Set from your measured audio similarity scores.", "Nach den gemessenen Ähnlichkeiten für Audio einstellen."),
    "review.mergePush": (True, "Merge proposals", "Merge-Vorschläge",
        "Send daily consolidation proposals to Telegram, grouped from six onwards. Without a Telegram route, "
        "show one request in the next verified Discord or Slack DM. List all with /plur1bus curation merges list.",
        "Vorschläge der täglichen Konsolidierung an Telegram senden, ab sechs als Übersicht. Ohne Telegram-Ziel "
        "erscheint eine Frage im nächsten bestätigten Discord- oder Slack-Privatchat. Alle mit /plur1bus curation merges list anzeigen."),
    "review.modelButtons": (True, "Model review requests", "Bestätigung für Modellvorschläge",
        "Ask for confirmation of memory_forget or interactive knowledge_update in the original private chat. "
        "Use the Telegram buttons, reply with Yes or No and the reference, or type /plur1bus review-op <id>.",
        "Im ursprünglichen Privatchat um Bestätigung für memory_forget oder interaktives knowledge_update bitten. "
        "Nutze die Telegram-Schaltflächen, antworte mit Ja oder Nein plus Referenz oder gib /plur1bus review-op <id> ein."),
    "criticalPush.enabled": (True, "Critical reviews", "Kritische Hinweise",
        "Flag potentially critical memories for review. Pending cards stay out of automatic recall. "
        "After 24 hours without a decision, they become regular notes.",
        "Mögliche kritische Erinnerungen zur Prüfung vormerken. Offene Karten bleiben vom automatischen Abruf ausgeschlossen. "
        "Ohne Entscheidung werden sie nach 24 Stunden zu normalen Notizen."),
    "criticalPush.maxPerDay": ((3, 0, 500), "Reviews per day", "Hinweise pro Tag", "Daily budget in the configured time zone.", "Tagesbudget in der eingestellten Zeitzone."),
    "criticalPush.lookbackHours": ((24, 1, 168), "Lookback (hours)", "Rückblick (Stunden)", "Consider recent unclassified cards in this window.", "Noch ungeprüfte Karten aus diesem Zeitraum einbeziehen."),
    "criticalPush.maxCardsPerRun": ((100, 1, 500), "Cards per pass", "Karten je Prüfung", "Inspect the newest unclassified cards first.", "Die neuesten ungeprüften Karten zuerst prüfen."),
    "skillWorkshop.autoApplyMinConfidence": ((60, 60, 100), "Minimum confidence for auto-apply (%)", "Mindestkonfidenz zur automatischen Freigabe (%)",
        "Only applies when auto-apply is already enabled. Evidence and permission checks still apply.",
        "Gilt nur bei bereits aktivierter automatischer Freigabe. Belege und Berechtigungen werden weiterhin geprüft."),
    "schicht15.knowledgeMaxTokens": ((32000, 4000, 128000), "KNOWLEDGE.md token limit", "Tokenlimit für KNOWLEDGE.md",
        "Maximum output per knowledge edit for this agent. Larger budgets allow longer edits and may cost more.",
        "Maximale Ausgabe pro Wissensbearbeitung für diesen Agenten. Größere Budgets erlauben längere Texte und können mehr kosten."),
    "schicht15.llmIntegration": (False, "Integrate reviewed knowledge with a model", "Geprüftes Wissen mit Modell einarbeiten",
        "Use the configured task model for approved private cards. The model receives the existing knowledge and new material.",
        "Das konfigurierte Aufgabenmodell erhält den Wissensbestand und freigegebene private Karten zur Einarbeitung."),
    "decisionModel.provider": (("", "auto", "jev", "local", "custom", "off"), "Decision provider", "Entscheidungsmodell",
        "Routes capture, emotion, reminders and recall. Auto can send content to TypeSafe with a configured key. Local and custom require an operator-configured endpoint.",
        "Steuert Aufteilung, Emotion, Erinnerungsaufgaben und Recall. Automatik kann Inhalte mit hinterlegtem Schlüssel an TypeSafe senden. Lokal und eigener Dienst erfordern eine eingerichtete Adresse."),
    "localInference.uses.decision": (("off", "local", "auto"), "Allow local decisions", "Lokale Entscheidungen zulassen",
        "Select Local here and as the decision provider to use an existing loopback server.",
        "Hier und beim Entscheidungsmodell Lokal wählen, um einen laufenden Dienst auf diesem Rechner zu nutzen."),
    "localInference.decision.wire": (("systemone", "chat"), "Local interface", "Lokale Schnittstelle",
        "Choose System One for a decision server or Chat for a compatible local model.",
        "System One für einen Entscheidungsdienst oder Chat für ein kompatibles lokales Modell wählen."),
    "decisionModel.typesafeEgressRevoked": (False, "Block TypeSafe transfers", "Übertragung an TypeSafe sperren",
        "Prevent decision requests to TypeSafe even with a configured key.", "Anfragen des Entscheidungsmodells an TypeSafe auch bei hinterlegtem Schlüssel sperren."),
    "recall.decisionFilter.mode": (("on", "shadow", "off"), "Relevance check", "Relevanzprüfung",
        "The decision provider receives the query and short excerpts. Shadow mode evaluates hits without hiding any.",
        "Das Entscheidungsmodell erhält Suchanfrage und kurze Auszüge. Der Testlauf bewertet Treffer, ohne sie auszublenden."),
    "recall.decisionFilter.tool": (False, "Filter manual recall", "Manuelle Suche filtern",
        "Also check results requested through the memory tool. This can add latency and provider costs.",
        "Auch Ergebnisse des Memory-Tools prüfen. Das kann die Suche verlängern und Kosten verursachen."),
    "recall.decisionFilter.minConfidence": ((70, 50, 100), "Confidence threshold (%)", "Konfidenzschwelle (%)",
        "Only hide a hit when the provider is at least this confident it is irrelevant.",
        "Einen Treffer nur ausblenden, wenn das Modell ihn mindestens mit dieser Sicherheit für unpassend hält."),
    "mediaSpace.enabled": (False, "Media library", "Medienraum",
        "Opt in to separate profile storage. Image and audio search uses the shared local LiteRT-LM service.",
        "Separaten Speicher für dieses Profil einschalten. Die Bild- und Audiosuche verwendet den gemeinsamen lokalen LiteRT-LM-Dienst."),
    "mediaSpace.modalities.image": (False, "Images", "Bilder", "Allow local JPEG and PNG imports for this profile.", "Lokale JPEG- und PNG-Dateien für dieses Profil zulassen."),
    "mediaSpace.modalities.audio": (False, "Audio", "Audio", "Allow local uncompressed PCM WAV recordings.", "Lokale unkomprimierte PCM-WAV-Aufnahmen zulassen."),
    "mediaSpace.capture.mode": (("off", "shadow", "on"), "Media import", "Medienimport",
        "Test mode checks files without storing them. Select a format and review any missing limits together when switching on.",
        "Der Testlauf prüft Dateien ohne Speicherung. Wähle ein Format und bestätige fehlende Grenzwerte beim Einschalten gemeinsam."),
    "mediaSpace.capture.maxFileBytes": ((12582912, 1, 12582912), "Input size (bytes)", "Eingabegröße (Bytes)", "Maximum size of an individual imported file.", "Maximale Größe einer einzelnen importierten Datei."),
    "mediaSpace.capture.maxImagePixels": ((20000000, 1, 100000000), "Image pixels", "Bildpixel", "Required for images. Bounds decoded image size.", "Für Bilder erforderlich. Begrenzt die entpackte Bildgröße."),
    "mediaSpace.capture.maxAudioSeconds": ((120, 1, 86400), "Audio duration (seconds)", "Audiodauer (Sekunden)", "Required for audio. Longer recordings are rejected.", "Für Audio erforderlich. Längere Aufnahmen werden abgewiesen."),
    "mediaSpace.blob.maxBlobBytes": ((12582912, 1, 12582912), "Stored file size (bytes)", "Dateigröße im Speicher (Bytes)", "Maximum size of each saved media item.", "Maximale Größe einer gespeicherten Mediendatei."),
    "mediaSpace.blob.maxStoreBytes": ((1073741824, 1, 1099511627776), "Library quota (bytes)", "Speicherlimit (Bytes)", "Storage budget for this profile's media files.", "Speicherbudget für die Medien dieses Profils."),
    "mediaSpace.storage.retentionDays": ((0, 0, 36500), "Keep media (days)", "Medien aufbewahren (Tage)", "Zero keeps items indefinitely. Expired items disappear from search.", "Null bedeutet unbegrenzt. Abgelaufene Einträge verschwinden aus der Suche."),
    "mediaSpace.storage.archiveRetentionDays": ((30, 1, 3650), "Keep archived files (days)", "Archivfrist (Tage)", "Retention period for archived media before cleanup.", "Aufbewahrungsfrist für archivierte Medien vor der Bereinigung."),
}
for _key, (_spec, _en, _de, _en_help, _de_help) in EXTENSIONS.items():
    EN_LABELS[_key], LABELS[_key] = _en, _de
    EN_HELP[_key], HELP[_key] = _en_help, _de_help
    if isinstance(_spec, bool):
        BOOLEANS[_key] = _spec
    elif isinstance(_spec[0], int):
        INTEGERS[_key] = _spec
    else:
        ENUMS[_key] = _spec
HELP["capture.mode"] = "Volltext, Segmente oder beide Varianten speichern. Automatisch verwendet das Entscheidungsmodell und fällt ohne verfügbare Route auf beide Varianten zurück."
EN_HELP["capture.mode"] = "Store full text, segments or both. Automatic uses the decision provider and falls back to both when no route is available."


def media_rpc(params, *, session_id=None):
    """Restrict local media operations to operator RPC for the server-selected profile."""
    if (session_id or not isinstance(params, dict) or set(params) - {"profile"} != {"expectedProfile", "verb", "payload"}
            or not isinstance(params["payload"], dict) or not isinstance(params["verb"], str)):
        raise ValueError("Invalid PLUR1BUS media request.")
    view = rpc_profile_view(params)
    from .media_space import media_action
    try:
        return media_action(view, params)
    except (OSError, RuntimeError, ValueError):
        raise ValueError("PLUR1BUS media operation failed.") from None


def rpc_profile_view(params):
    """Require the active provider in the profile already bound by Hermes."""
    from hermes_cli.config import load_config_readonly

    view = active_runtime_view()
    # Shared gateways add a profile selector to the RPC envelope. Hermes has
    # already routed it. Assert both names against the server-owned scope.
    if params["expectedProfile"] != view.profile or params.get("profile", view.profile) != view.profile:
        raise ValueError("PLUR1BUS backend profile mismatch.")
    memory = load_config_readonly().get("memory") or {}
    if (not isinstance(memory, dict) or memory.get("provider") != "plur1bus"
            or memory.get("memory_enabled", True) is not True):
        raise ValueError("PLUR1BUS is not active in this profile.")
    return view


def settings_rpc(params, *, session_id=None):
    """Read or save one profile's settings through Hermes session control."""
    fields = set(params) - {"profile"}
    if session_id or fields not in (
        {"expectedProfile"}, {"expectedProfile", "language"},
        {"expectedProfile", "identifier", "value", "revision"},
    ):
        raise ValueError("Invalid PLUR1BUS settings request.")
    view = rpc_profile_view(params)
    access = {"profile": view.profile, "profileBinding": 1, "memoryProviderEnabled": True, "writable": True}
    if fields == {"expectedProfile"}:
        return access
    if "language" in params:
        language = params["language"]
        if language not in ("en", "de"):
            raise ValueError("Invalid PLUR1BUS settings language.")
        return {**public_settings(view, language=language), **access}
    identifier, revision = params["identifier"], params["revision"]
    if not isinstance(identifier, str) or not isinstance(revision, str) or not re.fullmatch(r"[a-f0-9]{64}", revision):
        raise ValueError("Invalid PLUR1BUS settings request.")
    try:
        return save_setting(view, identifier, params["value"], revision)
    except (ValueError, OSError):
        raise ValueError("PLUR1BUS could not save this setting.") from None


def _get(config, path, default=None):
    value = config
    for key in path.split("."):
        if not isinstance(value, dict) or key not in value:
            return default
        value = value[key]
    return value


def _put(config, path, value):
    node = config
    for key in path[:-1]:
        if not isinstance(node.get(key), dict):
            node[key] = {}
        node = node[key]
    node[path[-1]] = value


def _boolean_setting(config, key, default):
    if key in {"recall.scopeArm.enabled", "recall.neighborExpansion.enabled"}:
        return targeted_recall_arm(config, key.split(".")[1]).get("enabled") is True
    if key.startswith("review."):
        # Delivery defaults on only for absent fields. Match the runtime's
        # fail-closed handling of invalid hand-written configuration.
        review = config.get("review", {})
        return isinstance(review, dict) and review.get(key.removeprefix("review."), default) is True
    section = key.removesuffix(".enabled")
    if section in PARITY_DEFAULT_FEATURES:
        return parity_feature_enabled(config, section)
    value = _get(config, key, default)
    return value if type(value) is bool else default


_LOCAL_FIELDS = {"localInference.endpointUrl": "baseUrl", "localInference.model": "model"}


def _editable_endpoint(config):
    """Never change a credential-bearing, externally managed or multi-host route."""
    endpoints = _get(config, "localInference.endpoints", [])
    if endpoints == []:
        return {}
    if (isinstance(endpoints, list) and len(endpoints) == 1 and isinstance(endpoints[0], dict)
            and endpoints[0].get("id") == "hermes-decision" and set(endpoints[0]) <= {"id", "model", "baseUrl"}):
        return endpoints[0]
    return None


def _local_value(key, value):
    from .decision import MODEL_NAME
    from .decision_endpoint import endpoint_for
    if not isinstance(value, str):
        return False
    if key == "localInference.model":
        return not value or bool(MODEL_NAME.fullmatch(value))
    if not re.fullmatch(r"https?://(?:127[.]0[.]0[.]1|localhost|\[::1\])(?::[0-9]{1,5})?(?:/v1)?/?", value):
        return False
    try:
        return endpoint_for(value, local=True).loopback
    except ValueError:
        return False


def _knowledge_fallback_help(view, german):
    """Project the effective route names as read-only help in both Hermes clients."""
    from .feature_models import knowledge_primary_model
    from .knowledge_budget import resolve_knowledge_fallbacks

    primary = knowledge_primary_model(view.config, view.agent_id)
    models = resolve_knowledge_fallbacks(view.config.get("schicht15"), view.agent_id)
    order = " → ".join(model for model in models if model != primary)
    if not order:
        return "Keine Ausweichmodelle" if german else "No fallback models"
    if german:
        return (f"Ausweichmodelle · {order}\n"
                "Bei einer Ablehnung erhält jeder weitere angefragte Anbieter den vollständigen Text "
                "und gegebenenfalls neue Karten. Das kann zusätzliche Kosten verursachen.")
    return (f"Fallback models · {order}\n"
            "After a refusal, each additional provider contacted receives the full text and any new cards. "
            "This may incur extra costs.")


_MEDIA_MODES = {
    "mediaSpace.capture.mode": ("capture.maxFileBytes", "blob.maxBlobBytes", "blob.maxStoreBytes"),
    "mediaSpace.recall.mode": ("recall.maxSlots", "recall.armTimeoutMs", "recall.relativeGatePercent"),
}


def _media_setup(config, identifier):
    """Only fill absent fields. Inherited limits belong to the user too."""
    block = config.get("mediaSpace")
    required = list(_MEDIA_MODES[identifier])
    blocked = []
    if _get(block, "enabled") is not True:
        blocked.append("library")
    for kind, limit in (("image", "maxImagePixels"), ("audio", "maxAudioSeconds")):
        if _get(block, "modalities." + kind) is True:
            required.append("capture." + limit if identifier == "mediaSpace.capture.mode"
                            else "recall." + kind + "MinScorePercent")
    if len(required) == len(_MEDIA_MODES[identifier]):
        blocked.append("format")
    return {"missing": ["mediaSpace." + key for key in required if _get(block, key) is None],
            "blocked": blocked}


def _apply_media(scoped, config, changes):
    from .media_space import validate_media_config
    effective = copy.deepcopy(config.get("mediaSpace", {}))
    if not isinstance(effective, dict):
        raise ValidationError("invalid media settings")
    for key, value in changes.items():
        _put(effective, key.split(".")[1:], value)
    validate_media_config(effective)
    for key, value in changes.items():
        _put(scoped, key.split("."), value)


def public_settings(view, *, language="en"):
    """Expose known scalar values and model IDs, never routes or credentials."""
    settings = [{"id": key, "value": _boolean_setting(view.config, key, default), "choices": [True, False]}
                for key, default in BOOLEANS.items()]
    mode = ("ganz" if view.config.get("captureChunking") is False else
            view.config.get("captureChunkingMode") if view.config.get("captureChunkingMode") in {"geteilt", "automatisch"} else "beides")
    settings.append({"id": "capture.mode", "value": mode, "choices": ["ganz", "beides", "geteilt", "automatisch"]})
    level, level_source = selection(view.config, view.agent_id)
    from .media_space import media_service_status
    service = media_service_status(view)
    for key, choices in ENUMS.items():
        fallback = "off" if key == "recall.decisionFilter.mode" and view.config.get("setupProfile") == "safe" else choices[0]
        value = level if key == "experience.level" else _get(view.config, key, fallback)
        if key == "decisionModel.provider" and value == "typesafe":
            value = "jev"
        settings.append({"id": key, "value": value if value in choices else choices[0], "choices": list(choices)})
        if key in _MEDIA_MODES:
            settings[-1]["setup"] = {**_media_setup(view.config, key), "service": service}
    router = view.config.get("llmRouter") or {}
    for key, (default, minimum, maximum) in INTEGERS.items():
        value = _get(view.config, key, default)
        if key == "schicht15.knowledgeMaxTokens":
            from .knowledge_budget import resolve_knowledge_budget
            value = resolve_knowledge_budget(view.config.get("schicht15"), view.agent_id)["cap"]
        if key in {"recall.decisionFilter.minConfidence", "skillWorkshop.autoApplyMinConfidence"}:
            raw = _get(view.config, key)
            value = round(raw * 100) if type(raw) in (int, float) and 0 <= raw <= 1 else default
        value = max(minimum, min(maximum, value)) if type(value) is int else default
        settings.append({"id": key, "value": value, "choices": [] if maximum - minimum > 100 else list(range(minimum, maximum + 1)),
                         "suggestion": key.startswith("mediaSpace.") and _get(view.config, key) is None and ".storage." not in key,
                         "minimum": minimum, "maximum": maximum})
    overrides = (router.get("agentModels") or {}).get(view.agent_id) or {}
    catalog = configured_routes(view.config)
    for task in MODEL_TASKS:
        selected = overrides.get(task, "")
        settings.append({"id": "model." + task, "value": selected if isinstance(selected, str) and selected in catalog else "",
                         "choices": ["", *catalog]})
    german = language == "de"
    review_group = "Private Freigaben" if german else "Private approvals"
    review_help = (
        "PLUR1BUS Controls sendet Anfragen nur in verifizierte Privatchats. Für Discord und Slack musst du den "
        "Besitzer pro Agent hinterlegen. Telegram unterstützt Schaltflächen. Ohne Entscheidung verfallen Vorschläge "
        "nach 24 Stunden. Die Befehle bleiben auch bei ausgeschaltetem Versand verfügbar."
        if german else
        "PLUR1BUS Controls sends requests only to verified private chats. For Discord and Slack, assign an owner "
        "to this agent. Telegram supports buttons. Undecided proposals expire after 24 hours. "
        "Review commands remain available when delivery is off."
    )
    local = _editable_endpoint(view.config)
    if local is not None:
        for key, field in _LOCAL_FIELDS.items():
            value = local.get(field)
            settings.append({"id": key, "value": value if _local_value(key, value) else "",
                             "editor": "text", "choices": [], "placeholder":
                             "http://127.0.0.1:8080" if field == "baseUrl" else "model-id"})
    labels, help_text, task_labels = (LABELS, HELP, MODEL_LABELS) if german else (EN_LABELS, EN_HELP, EN_MODEL_LABELS)
    labels = {**labels, "localInference.endpointUrl": "Lokale Adresse" if german else "Local address",
              "localInference.model": "Lokales Entscheidungsmodell" if german else "Local decision model"}
    help_text = {**help_text, "localInference.endpointUrl": (
        "Nur localhost oder Loopback mit Port. Keine Schlüssel eingeben. Der Dienst muss bereits laufen."
        if german else "Use localhost or a loopback address and port. Never enter keys here. The server must already be running."),
        "localInference.model": ("Modell-ID des lokalen Dienstes. Leer übernimmt dessen Standardmodell."
        if german else "Model ID on the local server. Leave blank to use its default model.")}
    capture_labels = ({"ganz": "Volltext", "geteilt": "Segmente", "beides": "Volltext und Segmente", "automatisch": "Automatisch (Jev)"}
        if german else {"ganz": "Full text", "geteilt": "Segments", "beides": "Full text and segments", "automatisch": "Automatic (Jev)"})
    decay_labels = {"batch": "Gebündelt (Batch)", "rows": "Einzelzeilen"} if german else {"batch": "Batch", "rows": "Per row"}
    temperament_labels = ({"balanced": "Ausgewogen", "warm": "Warm", "cool": "Kühl", "fiery": "Feurig", "stoic": "Stoisch"}
        if german else {"balanced": "Balanced", "warm": "Warm", "cool": "Cool", "fiery": "Fiery", "stoic": "Stoic"})
    lexical_labels = ({"off": "Aus", "shadow": "Testlauf", "on": "An"} if german
                      else {"off": "Off", "shadow": "Shadow mode", "on": "On"})
    experience_labels = {"": "Einzeleinstellungen oder Vorgabe" if german else "Individual settings or inherited level",
                         **{level: level.title() for level in LEVELS}}
    choice_labels = {"experience.level": experience_labels, "capture.mode": capture_labels, "dailyConsolidation.decayMode": decay_labels,
                     "emotion.temperament": temperament_labels, "recall.lexicalArm.mode": lexical_labels,
                     "recall.adaptiveWidth.mode": lexical_labels, "mediaSpace.capture.mode": lexical_labels,
                     "recall.decisionFilter.mode": lexical_labels, "mediaSpace.recall.mode": lexical_labels,
                     "decisionModel.provider": {"": "Bestehende Regeln" if german else "Existing rules", "auto": "Automatisch" if german else "Automatic", "jev": "Jev / TypeSafe",
                         "local": "Lokal" if german else "Local", "custom": "Eigener Dienst" if german else "Custom",
                         "off": lexical_labels["off"]}}
    for setting in settings:
        key = setting["id"]
        task = key.removeprefix("model.")
        setting["label"] = labels.get(key, task_labels.get(task, task))
        setting["description"] = help_text.get(key, (
            "Modell für diese interne Aufgabe im aktiven Profil. Der Standard erbt die bestehende Modellzuordnung."
            if german else "Model for this internal task in the active profile. The default inherits the current assignment."
        ))
        if key == "schicht15.knowledgeMaxTokens":
            setting["description"] = _knowledge_fallback_help(view, german) + "\n" + setting["description"]
        setting["choiceLabels"] = choice_labels.get(key, {})
        governed = next((name for name, (_, path) in EXPERIENCE_FEATURES.items() if path == key), None)
        if governed is not None and level:
            setting["effectiveValue"] = permitted(view.config, view.agent_id, governed, setting["value"], promote=False)
        if key == "experience.level":
            setting["group"] = "Erlebnisstufe" if german else "Experience level"
        elif key.startswith("review."):
            setting["group"] = review_group
            setting["editor"] = "switch"
            # These controls govern delivery only. A profile's security policy
            # is enforced independently and never enters the writable schema.
            security = view.config.get("security", {})
            if key == "review.modelButtons" and (not isinstance(security, dict)
                    or security.get("allowModelDestructiveMemoryOps", True) is not True):
                notice = ("Modellvorschläge sind für dieses Profil gesperrt." if german
                          else "Model requests are blocked for this profile.")
                setting["description"] = notice + "\n" + setting["description"]
        elif key.startswith("criticalPush."):
            setting["group"] = "Kritische Hinweise" if german else "Critical reviews"
        elif key.startswith("skillWorkshop."):
            setting["group"] = "Skill Workshop"
        elif key.startswith("mediaSpace."):
            setting["group"] = "Medienraum" if german else "Media library"
        elif key.startswith(("decisionModel.", "recall.decisionFilter.", "localInference.")):
            setting["group"] = "Entscheidungsmodell" if german else "Decision model"
        elif key.startswith("schicht15."):
            setting["group"] = "Wissen" if german else "Knowledge"
        elif key.startswith("model."):
            setting["group"] = "Aufgabenmodelle" if german else "Task models"
        elif key in {"capture.mode", "autoCapture", "merging.enabled", "gc.enabled", "dailyConsolidation.decayMode"}:
            setting["group"] = "Speicherung" if german else "Storage"
        elif key.startswith("emotion."):
            setting["group"] = "Emotion"
        else:
            setting["group"] = "Gedächtnisfunktionen" if german else "Memory features"
    return {"agentId": view.agent_id, "profile": view.profile,
            "jevCredentials": jev_credential_status(view.config, hermes_home=view.hermes_home),
            "revision": context_revision(view), "settings": settings,
            "groupHelp": {review_group: review_help},
            "experience": {"level": level, "source": level_source},
            "activation": "unknown", "restartRequiredAfterSave": True,
            "notice": "Saved profile configuration. Running gateway activation is not inferred from this view."}


def validate_change(view, identifier, value):
    """Reject unknown fields, coerced booleans and models without owned routes."""
    if identifier in _MEDIA_MODES and value == "on-with-defaults":
        plan = _media_setup(view.config, identifier)
        if plan["blocked"] or not plan["missing"]:
            raise ValidationError("media setup unavailable or already configured")
        return
    if identifier in _LOCAL_FIELDS:
        if _editable_endpoint(view.config) is not None and _local_value(identifier, value):
            return
        raise ValidationError("invalid or managed local decision endpoint")
    if identifier in BOOLEANS and type(value) is bool:
        return
    if identifier in INTEGERS and type(value) is int:
        _, minimum, maximum = INTEGERS[identifier]
        if minimum <= value <= maximum:
            return
    if identifier == "capture.mode" and isinstance(value, str) and value in {"ganz", "beides", "geteilt", "automatisch"}:
        return
    if identifier in ENUMS and isinstance(value, str) and value in ENUMS[identifier]:
        return
    if isinstance(identifier, str) and identifier.startswith("model."):
        task = identifier[6:]
        if task in MODEL_TASKS and isinstance(value, str) and (value == "" or value in configured_routes(view.config)):
            return
    raise ValidationError("unsupported setting or value")


@contextmanager
def _edit_profile(view, revision):
    """Share revision checks, profile binding, backup and atomic commit across edits."""
    with writer_lock(view.data_dir):
        if context_revision(view) != revision:
            raise ValidationError("configuration changed; review again")
        path = config_path(view)
        original = json.loads(path.read_text()) if path.exists() else {}
        if not isinstance(original, dict):
            raise ValidationError("invalid profile configuration")
        updated = copy.deepcopy(original)
        profiles = updated.setdefault("profileSettings", {})
        if not isinstance(profiles, dict) or not isinstance(profiles.get(view.profile, {}), dict):
            raise ValidationError("invalid profile settings")
        yield profiles.setdefault(view.profile, {})
        path.parent.mkdir(parents=True, exist_ok=True)
        if path.exists():
            backup = path.with_name("config.before-settings-" + revision[:16] + ".json")
            _reject_symlink_components(view.hermes_home, backup, message="unsafe settings backup")
            if not backup.exists():
                _atomic_json(backup, original)
        _atomic_json(path, updated)


def save_calibration(view, revision, kind, minimum, relative):
    """Save only the two reviewed, locally measured thresholds."""
    if kind not in ("image", "audio"):
        raise ValidationError("invalid media type")
    changes = {f"mediaSpace.recall.{kind}MinScorePercent": minimum,
               "mediaSpace.recall.relativeGatePercent": relative}
    with _edit_profile(view, revision) as scoped:
        for identifier, value in changes.items():
            validate_change(view, identifier, value)
        _apply_media(scoped, view.config, changes)
    return {"saved": True, "restartRequired": True, "activation": "unverified"}


def save_setting(view, identifier, value, revision):
    """Atomically back up and save a reviewed setting in the active profile."""
    with _edit_profile(view, revision) as scoped:
        validate_change(view, identifier, value)
        if identifier == "capture.mode":
            scoped["captureChunking"] = value != "ganz"
            if value != "ganz":
                scoped["captureChunkingMode"] = value
        elif identifier in _LOCAL_FIELDS:
            endpoint = {**_editable_endpoint(view.config), "id": "hermes-decision", _LOCAL_FIELDS[identifier]: value}
            _put(scoped, ["localInference", "endpoints"], [endpoint])
        elif identifier == "decisionModel.provider" and value == "":
            decision = scoped.get("decisionModel", {})
            if not isinstance(decision, dict):
                raise ValidationError("invalid decision configuration")
            decision.pop("provider", None)
        elif identifier == "schicht15.knowledgeMaxTokens":
            _put(scoped, ["schicht15", "agents", view.agent_id, "knowledgeMaxTokens"], value)
        elif identifier in {"recall.decisionFilter.minConfidence", "skillWorkshop.autoApplyMinConfidence"}:
            _put(scoped, identifier.split("."), value / 100)
        elif identifier.startswith("mediaSpace."):
            leaf = None if identifier == "mediaSpace.storage.retentionDays" and value == 0 else value
            changes = {identifier: leaf}
            if value == "on-with-defaults":
                plan = _media_setup(view.config, identifier)
                changes = {key: INTEGERS[key][0] for key in plan["missing"]}
                changes[identifier] = "on"
            if (identifier == "mediaSpace.recall.mode" and changes[identifier] == "on"
                    and _get(view.config, "mediaSpace.recall.startOnDemand") is None):
                changes["mediaSpace.recall.startOnDemand"] = True
            _apply_media(scoped, view.config, changes)
        elif identifier == "experience.level":
            section = scoped.setdefault("experience", {})
            if not isinstance(section, dict) or not isinstance(section.get("agents", {}), dict):
                raise ValidationError("invalid experience settings")
            rows = section.setdefault("agents", {})
            row = experience_row(view.agent_id)
            if value:
                rows[row] = value
            else:
                rows.pop(row, None)
        elif identifier.startswith("model."):
            # Sparse overrides keep inherited routes/credential rotation live.
            _put(scoped, ["llmRouter", "agentModels", view.agent_id, identifier[6:]], value)
        else:
            parts = identifier.split(".")
            _put(scoped, parts, value)
    return {"saved": True, "restartRequired": identifier != "experience.level", "activation": "unverified"}
