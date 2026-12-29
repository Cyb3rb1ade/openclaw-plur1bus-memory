/**
 * lib/i18n-dictionary.js — PLUR1BUS translations.
 *
 * Structure: dictionary[key][lang][tone]
 *
 * Every key MUST have at least `en.default`.
 * Tone variants: "casual", "formal", "default".
 */

export const dictionary = {
  // ─── Maintenance nudges (before_prompt_build) ──────────────────────────────
  "nudge.knowledge_pending": {
    de: { default: "{{count}} wichtige Erinnerungen warten auf KNOWLEDGE.md-Integration{{stale}}. Rufe knowledge_update nach einer Architektur-Entscheidung, einer stabilen Präferenz oder einem abgeschlossenen Projekt auf." },
    en: { default: "{{count}} high-importance memories pending KNOWLEDGE.md integration{{stale}}. Call knowledge_update after an architectural decision, a stable preference, or a finished project." },
  },
  "nudge.knowledge_stale": {
    de: { default: " (letzte Aktualisierung vor {{days}} Tagen)" },
    en: { default: " (last update {{days}} days ago)" },
  },
  "nudge.conflict_review": {
    de: { default: "{{count}} ungeprüfte Entscheidungs-Konflikte ({{sizeKb}} KB). Sprich das proaktiv an und biete eine Durchsicht an; das Log nicht ohne ausdrückliche Bestätigung rotieren/löschen." },
    en: { default: "{{count}} unreviewed decision-conflicts ({{sizeKb}} KB). Surface this proactively and offer to review; do not rotate/delete the log without explicit confirmation." },
  },

  // ─── Reminder Commands ─────────────────────────────────────────────────────
  "reminder.list_failed": {
    de: { default: "Die Erinnerungen konnten nicht geladen werden. Bitte versuche es später erneut." },
    en: { default: "Could not load reminders. Please try again later." },
  },
  "reminder.list_none_open": {
    de: { default: "🔔 Keine offenen Reminder." },
    en: { default: "🔔 No open reminders." },
  },
  "reminder.list_none_all": {
    de: { default: "🔔 Keine aktiven Reminder." },
    en: { default: "🔔 No active reminders." },
  },
  "reminder.list_header_open": {
    de: { default: "🔔 Offene Reminder:" },
    en: { default: "🔔 Open reminders:" },
  },
  "reminder.list_header_all": {
    de: { default: "🔔 Aktive Reminder:" },
    en: { default: "🔔 Active reminders:" },
  },
  "reminder.help": {
    de: { default: "/plur1bus reminders list – offene Reminder anzeigen\n/plur1bus reminders list all – auch zugestellte Reminder anzeigen\n/plur1bus reminders cancel <id> – Reminder abbrechen" },
    en: { default: "/plur1bus reminders list – show open reminders\n/plur1bus reminders list all – also show delivered reminders\n/plur1bus reminders cancel <id> – cancel a reminder" },
  },
  "reminder.telegram_message": {
    de: { default: "⏰ Erinnerung: {{text}}" },
    en: { default: "⏰ Reminder: {{text}}" },
  },
  "reminder.ask_question": {
    de: { default: "⏰ Soll ich dich daran erinnern?" },
    en: { default: "⏰ Should I remind you about this?" },
  },
  "reminder.ask_quote": {
    de: { default: "„{{text}}“" },
    en: { default: "“{{text}}”" },
  },
  "reminder.ask_when": {
    de: { default: "Mir fehlt eine eindeutige Zeit. Wähle eine aus oder schreib die Bitte noch einmal, zum Beispiel: Erinnere mich in 2 Stunden an den Tee." },
    en: { default: "I need a clear time. Pick one or send the request again, for example: Remind me in 2 hours to make tea." },
  },
  "reminder.ask_yes": { de: { default: "Ja" }, en: { default: "Yes" } },
  "reminder.ask_no": { de: { default: "Nein" }, en: { default: "No" } },
  "reminder.ask_hour": { de: { default: "In 1 Std." }, en: { default: "In 1 hour" } },
  "reminder.ask_tomorrow": { de: { default: "Morgen 9:00" }, en: { default: "Tomorrow 9:00" } },
  "reminder.ask_set": {
    de: { default: "✅ Erinnerung gesetzt: {{when}}" },
    en: { default: "✅ Reminder set: {{when}}" },
  },
  "reminder.ask_declined": {
    de: { default: "❌ Keine Erinnerung" },
    en: { default: "❌ No reminder" },
  },
  "reminder.ask_past": {
    de: { default: "⚠️ Termin schon vorbei" },
    en: { default: "⚠️ The time has already passed" },
  },
  "reminder.ask_closed": {
    de: { default: "⚠️ Nicht mehr offen" },
    en: { default: "⚠️ No longer open" },
  },
  "reminder.awaiting_answer": {
    de: { default: "wartet auf Antwort" },
    en: { default: "awaiting answer" },
  },
  "reminder.delivered_header": {
    de: { default: "Diese Reminder wurden bereits per Telegram zugestellt." },
    en: { default: "These reminders have already been delivered via Telegram." },
  },
  "reminder.delivered_item": {
    de: { default: "• {{when}} · {{text}}" },
    en: { default: "• {{when}} · {{text}}" },
  },
  "reminder.list_item": {
    de: { default: "• {{when}} — {{text}} [{{status}}] (ID: {{id}})" },
    en: { default: "• {{when}} — {{text}} [{{status}}] (ID: {{id}})" },
  },
  "reminder.list_more": {
    de: { default: "Weitere Reminder mit `{{command}}` anzeigen." },
    en: { default: "Show more reminders with `{{command}}`." },
  },
  "reminder.list_hint": {
    de: { default: "Zugestellte anzeigen mit `/plur1bus reminders list all`. Abbrechen mit `/plur1bus reminders cancel <id>`." },
    en: { default: "Include delivered reminders with `/plur1bus reminders list all`. Cancel with `/plur1bus reminders cancel <id>`." },
  },
  "reminder.cancel_usage": {
    de: { default: "Benutzung: `/plur1bus reminders cancel <id>`" },
    en: { default: "Usage: `/plur1bus reminders cancel <id>`" },
  },
  "reminder.cancel_success": {
    de: { default: "✅ Reminder {{id}} abgebrochen." },
    en: { default: "✅ Reminder {{id}} cancelled." },
  },
  "reminder.cancel_inflight": {
    de: { default: "✅ Reminder {{id}} abgebrochen. Eine bereits gestartete Nachricht kann noch eintreffen." },
    en: { default: "✅ Reminder {{id}} cancelled. A message already in transit may still arrive." },
  },
  "reminder.cancel_unknown": {
    de: { default: "Kein aktiver Reminder mit dieser ID gefunden." },
    en: { default: "No active reminder found for this ID." },
  },
  "reminder.cancel_failed": {
    de: { default: "❌ Reminder {{id}} konnte nicht abgebrochen werden: {{error}}" },
    en: { default: "❌ Could not cancel reminder {{id}}: {{error}}" },
  },
  "reminder.unknown": {
    de: { default: "Unbekannter Reminder-Befehl: {{sub}}. Verfügbar: list [all], cancel <id>, help" },
    en: { default: "Unknown reminder command: {{sub}}. Available: list [all], cancel <id>, help" },
  },

  // ─── Command input and configuration ─────────────────────────────────────
  "input.too_long": {
    de: { default: "Die Eingabe ist zu lang: {{received}} Zeichen, erlaubt sind höchstens {{maxLength}}." },
    en: { default: "The input is too long: {{received}} characters, at most {{maxLength}} are allowed." },
  },
  "config.unreadable": {
    de: { default: "openclaw.json ist nicht lesbar: {{error}}" },
    en: { default: "openclaw.json not readable: {{error}}" },
  },
  "config.save_failed": {
    de: { default: "Die Konfiguration ließ sich nicht speichern: {{error}}" },
    en: { default: "Saving config failed: {{error}}" },
  },

  // ─── Skill Commands ──────────────────────────────────────────────────────
  "skill.no_proposals": {
    de: {
      casual: "Keine offenen Skill-Vorschläge. Der Skill Miner läuft jede Nacht und schlägt neue Skills vor, sobald genug Belege da sind.",
      formal: "Keine offenen Skill-Vorschläge. Der Skill Miner wird jede Nacht ausgeführt und schlägt neue Skills vor, sobald ausreichend Belege vorliegen.",
      default: "Keine offenen Skill-Vorschläge. Der Skill Miner läuft jede Nacht.",
    },
    en: {
      casual: "No open skill proposals. The Skill Miner runs every night and suggests new skills once enough evidence is available.",
      formal: "No open skill proposals. The Skill Miner is executed every night and proposes new skills once sufficient evidence has been gathered.",
      default: "No open skill proposals. The Skill Miner runs every night.",
    },
  },
  "skill.proposals_header": {
    de: { default: "🛠️ Skill-Vorschläge:" },
    en: { default: "🛠️ Skill Proposals:" },
  },
  "skill.proposal_item": {
    de: { default: "• {{title}} (ID: {{id}})" },
    en: { default: "• {{title}} (ID: {{id}})" },
  },
  "skill.proposal_evidence": {
    de: { default: "  Konfidenz: {{confidence}} | Unabhängige Belege: {{evidence}}" },
    en: { default: "  Confidence: {{confidence}} | Independent sources: {{evidence}}" },
  },
  "skill.proposal_evidence_memories": {
    de: { default: "  Konfidenz: {{confidence}} | Belege: {{evidence}} Erinnerungen" },
    en: { default: "  Confidence: {{confidence}} | Evidence: {{evidence}} memories" },
  },
  "skill.proposal_commands": {
    de: { default: "Befehle: `/plur1bus skills approve <id>` | `/plur1bus skills reject <id>` | `/plur1bus skills show <id>`" },
    en: { default: "Commands: `/plur1bus skills approve <id>` | `/plur1bus skills reject <id>` | `/plur1bus skills show <id>`" },
  },
  "skill.approve_success": {
    de: { default: "✅ Skill \"{{title}}\" bestätigt.\nGespeichert unter: {{path}}" },
    en: { default: "✅ Skill \"{{title}}\" approved.\nSaved to: {{path}}" },
  },
  "skill.approve_partial": {
    de: { default: "⚠️ Skill \"{{title}}\" geschrieben, Evidenz nur teilweise markiert. Erneut `/plur1bus skills approve` ausführen. Datei: {{path}}" },
    en: { default: "⚠️ Skill \"{{title}}\" written, evidence only partly marked. Re-run `/plur1bus skills approve`. File: {{path}}" },
  },
  "skill.approve_not_found": {
    de: { default: "❌ Vorschlag {{id}} nicht gefunden." },
    en: { default: "❌ Proposal {{id}} not found." },
  },
  "skill.approve_not_pending": {
    de: { default: "❌ Vorschlag {{id}} ist nicht mehr offen." },
    en: { default: "❌ Proposal {{id}} is not pending." },
  },
  "skill.workshop_failed": {
    de: { default: "❌ OpenClaw Skill Workshop hat die Aktion sicher abgebrochen: {{reason}}." },
    en: { default: "❌ OpenClaw Skill Workshop safely stopped the action: {{reason}}." },
  },
  "skill.workshop_target_archived": {
    de: { default: "❌ Der Skill „{{name}}“ ist im OpenClaw Skill Workshop archiviert. Diese Erweiterung lässt sich erst nach dem Wiederherstellen freigeben. Ablehnen geht weiterhin. Wiederherstellen: openclaw skills workshop restore {{name}}" },
    en: { default: "❌ The skill “{{name}}” is archived in the OpenClaw Skill Workshop. This extension can only be approved after the skill is restored. Declining still works. Restore with: openclaw skills workshop restore {{name}}" },
  },
  "skill.workshop_target_archived_restore": {
    de: { default: "❌ Der Skill „{{name}}“ ist im OpenClaw Skill Workshop archiviert. Diese Erweiterung lässt sich erst nach dem Wiederherstellen freigeben. Wiederherstellen und freigeben: /plur1bus skills restore {{id}} (Ablehnen geht weiterhin)." },
    en: { default: "❌ The skill “{{name}}” is archived in the OpenClaw Skill Workshop. This extension can only be approved after the skill is restored. Restore and approve: /plur1bus skills restore {{id}} (declining still works)." },
  },
  "skill.active_item_archived": {
    de: { default: "⚠️ im Workshop archiviert" },
    en: { default: "⚠️ archived in the Workshop" },
  },
  "skill.workshop_base_changed": {
    de: { default: "❌ Der Skill „{{name}}“ wurde seit dem Entwurf verändert. Es wurde nichts angewendet; prüfe den Vorschlag {{id}} neu." },
    en: { default: "❌ The skill “{{name}}” changed after the draft was made. Nothing was applied; review proposal {{id}} again." },
  },
  "skill.workshop_revision_changed": {
    de: { default: "❌ Der Workshop-Entwurf zu „{{name}}“ hat sich geändert. Es wurde nichts angewendet; prüfe den Vorschlag {{id}} neu." },
    en: { default: "❌ The Workshop draft for “{{name}}” changed. Nothing was applied; review proposal {{id}} again." },
  },
  "skill.workshop_draft_missing": {
    de: { default: "❌ Den Workshop-Entwurf zu „{{name}}“ gibt es nicht mehr. Es wurde nichts angewendet. Vorschlag entfernen: /plur1bus skills reject {{id}}" },
    en: { default: "❌ The Workshop draft for “{{name}}” no longer exists. Nothing was applied. Clear the proposal with: /plur1bus skills reject {{id}}" },
  },
  "skill.workshop_already_applied": {
    de: { default: "❌ Der Entwurf zu „{{name}}“ ist im Workshop schon angewendet, der Skill ist in Gebrauch. Freigabe abschließen: /plur1bus skills approve {{id}}" },
    en: { default: "❌ The draft for “{{name}}” is already applied in the Workshop and the skill is in use. Finish the approval with: /plur1bus skills approve {{id}}" },
  },
  "skill.workshop_draft_queue_full": {
    de: { default: "❌ Die Entwurfswarteschlange des OpenClaw Skill Workshops ist voll. Prüfe die wartenden Entwürfe mit /learn drafts und versuche es dann erneut." },
    en: { default: "❌ The OpenClaw Skill Workshop draft queue is full. Review the waiting drafts with /learn drafts, then try again." },
  },
  "skill.reject_success": {
    de: { default: "🚫 Skill „{{title}}“ abgelehnt. Er wird nicht noch einmal vorgeschlagen." },
    en: { default: "🚫 Skill \"{{title}}\" rejected. Will not be suggested again." },
  },
  "skill.reject_not_found": {
    de: { default: "❌ Vorschlag {{id}} nicht gefunden." },
    en: { default: "❌ Proposal {{id}} not found." },
  },
  "skill.active_none": {
    de: { default: "Keine aktiven Skills. Bestätige Vorschläge mit `/plur1bus skills approve <id>`." },
    en: { default: "No active skills. Approve proposals with `/plur1bus skills approve <id>`." },
  },
  "skill.active_header": {
    de: { default: "✅ Aktive Skills:" },
    en: { default: "✅ Active Skills:" },
  },
  "skill.active_item": {
    de: { default: "• {{title}} → {{path}}" },
    en: { default: "• {{title}} → {{path}}" },
  },
  "skill.show_not_found": {
    de: { default: "❌ Vorschlag {{id}} nicht gefunden." },
    en: { default: "❌ Proposal {{id}} not found." },
  },
  "skill.show_description": {
    de: { default: "**Beschreibung:**" },
    en: { default: "**Description:**" },
  },
  "skill.show_instructions": {
    de: { default: "**Anweisungen:**" },
    en: { default: "**Instructions:**" },
  },
  "skill.show_examples": {
    de: { default: "**Beispiele:**" },
    en: { default: "**Examples:**" },
  },

  // ─── Memory Edit ─────────────────────────────────────────────────────────
  "forget.db_read_error": {
    de: { default: "DB-Lesefehler: {{error}}" },
    en: { default: "DB read error: {{error}}" },
  },
  "forget.card_not_found": {
    de: { default: "Erinnerung „{{id}}“ nicht gefunden." },
    en: { default: 'Card "{{id}}" not found.' },
  },
  "forget.archive_failed": {
    de: { default: "Archivierung fehlgeschlagen — NICHT gelöscht: {{error}}" },
    en: { default: "Archive failed — NOT deleted: {{error}}" },
  },
  "forget.delete_error": {
    de: { default: "Fehler beim Löschen (Archivkopie vorhanden): {{error}}" },
    en: { default: "Delete error (archive exists): {{error}}" },
  },
  "forget.audit_failed": {
    de: { default: "Audit-Schreiben fehlgeschlagen — Löschung nicht bestätigt; bitte erneut versuchen." },
    en: { default: "Audit write failed — deletion not confirmed; please retry." },
  },
  "forget.success": {
    de: { default: "✅ Vergessen: „{{title}}“\n_(Archiv: {{path}})_" },
    en: { default: '✅ Forgotten: "{{title}}"\n_(Archive: {{path}})_' },
  },
  "forget.failed": {
    de: { default: "❌ Vergessen fehlgeschlagen: {{error}}" },
    en: { default: "❌ Forget failed: {{error}}" },
  },
  "correct.db_read_error": {
    de: { default: "DB-Lesefehler: {{error}}" },
    en: { default: "DB read error: {{error}}" },
  },
  "correct.card_not_found": {
    de: { default: "Erinnerung „{{id}}“ nicht gefunden." },
    en: { default: 'Card "{{id}}" not found.' },
  },
  "correct.archive_failed": {
    de: { default: "Archivierung fehlgeschlagen — NICHT geändert: {{error}}" },
    en: { default: "Archive failed — NOT changed: {{error}}" },
  },
  "correct.update_error": {
    de: { default: "Änderung nicht möglich: {{error}}" },
    en: { default: "Update not possible: {{error}}" },
  },
  "correct.success": {
    de: { default: "✅ Korrigiert: „{{title}}“\n_(Archiv: {{path}})_" },
    en: { default: '✅ Corrected: "{{title}}"\n_(Archive: {{path}})_' },
  },
  "correct.failed": {
    de: { default: "❌ Korrektur fehlgeschlagen: {{error}}" },
    en: { default: "❌ Correction failed: {{error}}" },
  },
  "candidate_choice.forget": {
    de: { default: "🧠 Mehrere Treffer — welche Erinnerung soll vergessen werden?" },
    en: { default: "🧠 Multiple matches — which one should be forgotten?" },
  },
  "candidate_choice.correct": {
    de: { default: "🧠 Mehrere Treffer — welche Erinnerung soll korrigiert werden?" },
    en: { default: "🧠 Multiple matches — which one should be corrected?" },
  },
  "candidate_item": {
    de: { default: "{{n}}. {{title}}\n   _{{source}} · {{date}}_" },
    en: { default: "{{n}}. {{title}}\n   _{{source}} · {{date}}_" },
  },
  "candidate_button": {
    de: { default: "{{n}}. {{title}}" },
    en: { default: "{{n}}. {{title}}" },
  },

  // ─── Memory Query ────────────────────────────────────────────────────────
  "memory.help_header": {
    de: { default: "🧠 /memory — Erinnerungen einsehen" },
    en: { default: "🧠 /memory — View memories" },
  },
  "memory.help_examples": {
    de: { default: "Beispiele:\n• /memory heute\n• /memory diese Woche\n• /memory Mai\n• /memory über Eva\n• /memory was weißt du über Riva\n• /memory Eva über:person\n• /memory Bug aus:github\n• /memory Projekt wichtig:0.7\n• /memory Meeting seit:2026-01-01 bis:2026-03-31\n• /memory Erfolg gefühl:freude" },
    en: { default: "Examples:\n• /memory today\n• /memory this week\n• /memory May\n• /memory about Eva\n• /memory what do you know about Riva\n• /memory Eva about:person\n• /memory Bug source:github\n• /memory Project important:0.7\n• /memory Meeting since:2026-01-01 to:2026-03-31\n• /memory Success emotion:joy" },
  },
  "memory.help_filters": {
    de: { default: "Filter (optional):\n• über: / about: / cat: — Kategorie (exakter Wert)\n  Beispiele: person, project, decision, fact, general, work\n• aus: / source: / src: — Quelle\n  z.B. github, dm, group, voice, note\n• wichtig: / min: / important: — Wichtigkeit (0.0–1.0)\n• seit: / after: / von: — Datum von (YYYY-MM-DD)\n• bis: / before: / to: — Datum bis (YYYY-MM-DD)\n• gefühl: / emotion: / mood: — Emotion" },
    en: { default: "Filters (optional):\n• about: / cat: — Category (exact value)\n  Examples: person, project, decision, fact, general, work\n• source: / src: — Source (German alias: aus:)\n  e.g. github, dm, group, voice, note\n• important: / min: — Importance (0.0–1.0)\n• since: / after: — Date from (YYYY-MM-DD)\n• to: / before: — Date until (YYYY-MM-DD)\n• emotion: / mood: — Emotion" },
  },
  "memory.help_filter_error_header": {
    de: { default: "❓ Filter nicht verstanden:" },
    en: { default: "❓ Could not understand filter:" },
  },
  "memory.no_results_time": {
    de: { default: "🧠 Keine Erinnerungen {{range}}." },
    en: { default: "🧠 No memories {{range}}." },
  },
  "memory.no_results_topic": {
    de: { default: 'Nichts gefunden zu "{{topic}}".' },
    en: { default: 'Nothing found for "{{topic}}".' },
  },
  "memory.no_results": {
    de: { default: "🧠 Keine Erinnerungen gefunden." },
    en: { default: "🧠 No memories found." },
  },
  "memory.header_time": {
    de: { default: "🧠 Erinnerungen {{range}} ({{count}}):" },
    en: { default: "🧠 Memories {{range}} ({{count}}):" },
  },
  "memory.header_topic": {
    de: { default: '🧠 Treffer für "{{topic}}" ({{count}}):' },
    en: { default: '🧠 Results for "{{topic}}" ({{count}}):' },
  },
  "memory.header_default": {
    de: { default: "🧠 Erinnerungen ({{count}}):" },
    en: { default: "🧠 Memories ({{count}}):" },
  },
  "memory.item": {
    de: { default: "• {{title}}\n  _{{source}} · {{date}}_" },
    en: { default: "• {{title}}\n  _{{source}} · {{date}}_" },
  },
  "memory.more_results": {
    de: { default: "(Mehr: {{count}} weitere — /memory mit engerer Frage)" },
    en: { default: "(More: {{count}} more — use /memory with a more specific query)" },
  },
  "memory.withheld": {
    de: { default: "🔒 {{count}} Treffer werden hier nicht gezeigt. Sie gehören nicht zu diesem Chat und sind vertraulich oder noch nicht eingestuft. Der Besitzer sieht sie im Direktchat." },
    en: { default: "🔒 {{count}} results are not shown here. They do not belong to this chat and are confidential or not classified yet. The owner sees them in the direct chat." },
  },
  "memory.withheld_one": {
    de: { default: "🔒 Ein Treffer wird hier nicht gezeigt. Er gehört nicht zu diesem Chat und ist vertraulich oder noch nicht eingestuft. Der Besitzer sieht ihn im Direktchat." },
    en: { default: "🔒 One result is not shown here. It does not belong to this chat and is confidential or not classified yet. The owner sees it in the direct chat." },
  },
  "memory.feedback_hint": {
    de: { default: "💡 Feedback: `/mf <ID> +` (👍) oder `/mf <ID> -` (👎)" },
    en: { default: "💡 Feedback: `/mf <ID> +` (👍) or `/mf <ID> -` (👎)" },
  },
  "range.today": {
    de: { default: "von heute" },
    en: { default: "from today" },
  },
  "range.yesterday": {
    de: { default: "von gestern" },
    en: { default: "from yesterday" },
  },
  "range.this_week": {
    de: { default: "aus dieser Woche" },
    en: { default: "from this week" },
  },
  "range.this_month": {
    de: { default: "aus diesem Monat" },
    en: { default: "from this month" },
  },
  "range.month": {
    de: { default: "aus {{month}}" },
    en: { default: "from {{month}}" },
  },

  // ─── Feature Toggle ──────────────────────────────────────────────────────
  "toggle.no_feature": {
    de: { default: "Kein Feature angegeben." },
    en: { default: "No feature specified." },
  },
  "toggle.unknown_feature": {
    de: { default: 'Feature "{{name}}" unbekannt.' },
    en: { default: 'Feature "{{name}}" unknown.' },
  },
  "toggle.config_not_found": {
    de: { default: "openclaw.json nicht gefunden." },
    en: { default: "openclaw.json not found." },
  },
  "toggle.config_read_error": {
    de: { default: "openclaw.json lässt sich nicht lesen: {{error}}" },
    en: { default: "openclaw.json cannot be read: {{error}}" },
  },
  "toggle.write_error": {
    de: { default: "Schreiben fehlgeschlagen: {{error}}" },
    en: { default: "Write failed: {{error}}" },
  },
  "toggle.success": {
    de: { default: "✅ {{label}} ist jetzt {{state}}. Restart erforderlich: systemctl --user restart openclaw-gateway" },
    en: { default: "✅ {{label}} is now {{state}}. Restart required: systemctl --user restart openclaw-gateway" },
  },
  "toggle.list_header": {
    de: { default: "Bekannte Features:" },
    en: { default: "Known Features:" },
  },
  "toggle.list_item": {
    de: { default: "• {{name}} — {{description}}" },
    en: { default: "• {{name}} — {{description}}" },
  },
  "toggle.list_usage": {
    de: { default: "Benutzung: /enable <feature>  oder  /disable <feature>" },
    en: { default: "Usage: /enable <feature>  or  /disable <feature>" },
  },
  "toggle.lock_error": {
    de: { default: "Config wird gerade von einem anderen Prozess geschrieben (Lock aktiv): {{error}}" },
    en: { default: "Config is being written by another process (lock active): {{error}}" },
  },
  "toggle.error_known": {
    de: { default: "❌ {{error}}\nBekannt: {{known}}" },
    en: { default: "❌ {{error}}\nKnown: {{known}}" },
  },
  "toggle.unknown_error": {
    de: { default: "Unbekannter Fehler." },
    en: { default: "Unknown error." },
  },
  "toggle.feature.vaultSync": {
    de: { default: "Vault-Sync (Obsidian-Bridge)" },
    en: { default: "Vault-Sync (Obsidian-Bridge)" },
  },
  "toggle.feature.kritischPush": {
    de: { default: "Push bei kritischen Memories" },
    en: { default: "Push on critical memories" },
  },
  "toggle.feature.dailyConsolidation": {
    de: { default: "Tägliche Konsolidierung" },
    en: { default: "Daily consolidation" },
  },
  "toggle.feature.emotionTier": {
    de: { default: "Emotion Tier-3 (LLM-basiert)" },
    en: { default: "Emotion Tier-3 (LLM-based)" },
  },
  "toggle.state_on": {
    de: { default: "an" },
    en: { default: "on" },
  },
  "toggle.state_off": {
    de: { default: "aus" },
    en: { default: "off" },
  },

  // ─── Status ──────────────────────────────────────────────────────────────
  "status.headline_ok": {
    de: { default: "alles gut" },
    en: { default: "all good" },
  },
  "status.headline_issues": {
    de: { default: "{{count}} Hinweis(e)" },
    en: { default: "{{count}} hint(s)" },
  },
  "status.memory_count": {
    de: { default: "• Erinnerungen: {{count}} Karten" },
    en: { default: "• Memories: {{count}} cards" },
  },
  "status.memory_count_updated": {
    de: { default: "• Erinnerungen: {{count}} Karten (zuletzt aktualisiert vor {{minutes}} Min)" },
    en: { default: "• Memories: {{count}} cards (last updated {{minutes}} min ago)" },
  },
  "status.vault_sync_active": {
    de: { default: "• Vault-Sync: aktiv, verbunden mit {{devices}} Geräten" },
    en: { default: "• Vault-Sync: active, connected to {{devices}} devices" },
  },
  "status.vault_sync_inactive": {
    de: { default: "• Vault-Sync: inaktiv (0 Geräte)" },
    en: { default: "• Vault-Sync: inactive (0 devices)" },
  },
  "status.vault_sync_unconfigured": {
    de: { default: "• Vault-Sync: {{status}}" },
    en: { default: "• Vault-Sync: {{status}}" },
  },
  "status.plausibility": {
    de: { default: "• Plausibilitätsprüfung: zuletzt {{lastRun}}" },
    en: { default: "• Plausibility check: last run {{lastRun}}" },
  },
  "status.mood": {
    de: { default: "• Stimmung: {{emoji}} {{label}} (Intensität: {{intensity}})" },
    en: { default: "• Mood: {{emoji}} {{label}} (intensity: {{intensity}})" },
  },
  // describeMood() names the strength in German; the names are part of stored mood files.
  "status.mood_niedrig": { de: { default: "niedrig" }, en: { default: "low" } },
  "status.mood_mittel": { de: { default: "mittel" }, en: { default: "medium" } },
  "status.mood_hoch": { de: { default: "hoch" }, en: { default: "high" } },
  "status.graph_edges": { de: { default: "  Kanten: {{count}}" }, en: { default: "  Edges: {{count}}" } },
  "status.graph_by_type": { de: { default: "  Nach Art: {{types}}" }, en: { default: "  By type: {{types}}" } },
  "status.graph_hydration_miss": { de: { default: "  Karte zur Kante nicht gefunden: {{rate}}%" }, en: { default: "  Hydration miss: {{rate}}%" } },
  "status.graph_latency": { de: { default: "  Dauer: {{ms}}ms" }, en: { default: "  Latency: {{ms}}ms" } },
  "status.obsidian_heading": { de: { default: "📁 Obsidian-Abgleich" }, en: { default: "📁 Obsidian Sync" } },
  "status.obsidian_scanned": { de: { default: "  Geprüft: {{count}}" }, en: { default: "  Scanned: {{count}}" } },
  "status.obsidian_skipped": { de: { default: "  Übersprungen: {{count}}" }, en: { default: "  Skipped: {{count}}" } },
  "status.obsidian_written": { de: { default: "  Geschrieben: {{count}}" }, en: { default: "  Written: {{count}}" } },
  "status.llm_cache_heading": { de: { default: "🪙 Zwischenspeicher für Modellantworten" }, en: { default: "🪙 LLM Result Cache" } },
  "status.llm_cache_rate": { de: { default: "  Trefferquote: {{rate}}% ({{hits}}/{{requests}})" }, en: { default: "  Hit rate: {{rate}}% ({{hits}}/{{requests}})" } },
  "status.llm_cache_hits": { de: { default: "  Treffer: Arbeitsspeicher={{memory}}, Festplatte={{persistent}}" }, en: { default: "  Hits: memory={{memory}}, persistent={{persistent}}" } },
  "status.llm_cache_tokens": { de: { default: "  Gesparte Token: Eingabe={{input}}, Ausgabe={{output}}" }, en: { default: "  Avoided tokens: input={{input}}, output={{output}}" } },
  "status.llm_cache_persist_active": { de: { default: "  Speichern auf Festplatte: aktiv" }, en: { default: "  Persistence: active" } },
  "status.llm_cache_persist_inactive": { de: { default: "  Speichern auf Festplatte: eingestellt, aber nicht aktiv" }, en: { default: "  Persistence: configured but inactive" } },
  "status.llm_cache_persist_off": { de: { default: "  Speichern auf Festplatte: aus" }, en: { default: "  Persistence: off" } },
  "status.supersession_heading": { de: { default: "Ersetzte Erinnerungen ({{mode}})" }, en: { default: "Supersession ({{mode}})" } },
  "status.supersession_off": { de: { default: "  Die Suche nach ersetzten Erinnerungen ist aus." }, en: { default: "  Supersession lookup is off." } },
  "status.supersession_causes": { de: { default: "Zeitüberschreitung {{timeout}}, Anbieter {{provider}}, ungültig {{invalid}}" }, en: { default: "timeout {{timeout}}, provider {{provider}}, invalid {{invalid}}" } },
  "status.supersession_scan": { de: { default: "  Prüflauf: {{checked}} Paare, {{failed}} fehlgeschlagen ({{causes}}), {{skipped}} Tabellen übersprungen (Vektorsuche), {{ms}} ms" }, en: { default: "  Scan: {{checked}} pairs, {{failed}} failed ({{causes}}), {{skipped}} tables skipped (vector search), {{ms}} ms" } },
  "status.supersession_backfill": { de: { default: "  Bestand{{paused}}: bisher {{checked}} geprüft, {{eligible}} geeignet, {{calls}} Aufrufe heute (UTC), Stand {{cursor}}, fertig: {{done}}, {{open}} offene / {{final}} endgültige Fehler ({{causes}})" }, en: { default: "  Backfill{{paused}}: {{checked}} checked so far, {{eligible}} eligible, {{calls}} calls today (UTC), cursor {{cursor}}, done {{done}}, {{open}} open / {{final}} final failures ({{causes}})" } },
  "status.supersession_paused": { de: { default: " (angehalten)" }, en: { default: " (paused)" } },
  "status.yes": { de: { default: "ja" }, en: { default: "yes" } },
  "status.no": { de: { default: "nein" }, en: { default: "no" } },
  "status.supersession_recall": { de: { default: "  Recall seit dem Gateway-Start: {{recalls}} Abfragen, im Mittel {{avg}} ms, höchstens {{max}} ms, {{timeouts}} Zeitüberschreitungen ({{rate}}%)" }, en: { default: "  Recall since gateway start: {{recalls}} lookups, {{avg}} ms average, {{max}} ms max, {{timeouts}} timeouts ({{rate}}%)" } },
  "status.supersession_marked": { de: { default: "  {{marked}} markiert, {{inserted}} eingefügt ({{plannedMarked}}/{{plannedInserted}} geplant), {{ms}} ms insgesamt" }, en: { default: "  {{marked}} marked, {{inserted}} inserted ({{plannedMarked}}/{{plannedInserted}} planned), {{ms}} ms total" } },
  "status.issues_header": {
    de: { default: "Hinweise:" },
    en: { default: "Hints:" },
  },
  "status.issue_reason": {
    de: { default: "  Grund: {{reason}}" },
    en: { default: "  Reason: {{reason}}" },
  },
  "status.issue_what_it_does": {
    de: { default: "  Was es macht: {{text}}" },
    en: { default: "  What it does: {{text}}" },
  },
  "status.issue_what_you_lose": {
    de: { default: "  Was du ohne es verlierst: {{text}}" },
    en: { default: "  What you lose without it: {{text}}" },
  },
  "status.issue_how_to_fix": {
    de: { default: "  Einschalten: {{text}}" },
    en: { default: "  Enable: {{text}}" },
  },
  "status.unknown": {
    de: { default: "unbekannt" },
    en: { default: "unknown" },
  },

  // ─── PLUR1BUS Commands (index.js) ────────────────────────────────────────
  "plur1bus.help_quick": {
    de: {
      default: "PLUR1BUS Befehle (auch mit /plur1bus Präfix):\n\n/plur1bus start — Installation abschließen und Erlebnis-Stufe anzeigen\n/memory <Anfrage> — Erinnerungen abrufen\n/forget <Beschreibung> — Erinnerung löschen\n/correct <alt> zu <neu> — Erinnerung ändern\n/state — Systemstatus\n/enable <feature> — Feature aktivieren\n/disable <feature> — Feature deaktivieren\n/plur1bus level — PLUR1BUS-Erlebnis: Stufe aware, accurate, active oder alive wählen\n\n/plur1bus setup <profil> — Feature-Profil anwenden (recommended, safe)\n/plur1bus temperament <preset> — Temperament des Agenten wählen (ausgewogen, warm, kühl, feurig, stoisch)\n/plur1bus skills review — Offene Skill-Vorschläge anzeigen\n/plur1bus skills list — Aktive Skills anzeigen\n/plur1bus reminders list [all] — Offene Reminder anzeigen, mit all auch zugestellte\nErweitert: /plur1bus help advanced",
    },
    en: {
      default: "PLUR1BUS commands (also work with /plur1bus prefix):\n\n/plur1bus start — complete installation and show the experience level\n/memory <query> — recall memories\n/forget <description> — delete a memory\n/correct <old> -> <new> — edit a memory\n/state — system state\n/enable <feature> — enable a feature\n/disable <feature> — disable a feature\n/plur1bus level — PLUR1BUS experience: choose aware, accurate, active or alive\n\n/plur1bus setup <profile> — apply a feature profile (recommended, safe)\n/plur1bus temperament <preset> — choose the agent's temperament (ausgewogen, warm, kühl, feurig, stoisch)\n/plur1bus skills review — show open skill proposals\n/plur1bus skills list — show active skills\n/plur1bus reminders list [all] — show open reminders, include delivered with all\nAdvanced: /plur1bus help advanced",
    },
  },
  "plur1bus.help_advanced": {
    de: {
      default: "PLUR1BUS erweiterte Befehle:\n/plur1bus start\n/plur1bus status\n/plur1bus doctor\n/plur1bus curation merges list\n/plur1bus setup recommended --full\n/plur1bus review show\n/plur1bus review explain\n/plur1bus obsidian help\n/plur1bus obsidian doctor\n/plur1bus obsidian dashboards build\n/plur1bus obsidian conflicts build\n/plur1bus obsidian rotate — Alte Archive rotieren (dryRun default)",
    },
    en: {
      default: "PLUR1BUS advanced commands:\n/plur1bus start\n/plur1bus status\n/plur1bus doctor\n/plur1bus curation merges list\n/plur1bus setup recommended --full\n/plur1bus review show\n/plur1bus review explain\n/plur1bus obsidian help\n/plur1bus obsidian doctor\n/plur1bus obsidian dashboards build\n/plur1bus obsidian conflicts build\n/plur1bus obsidian rotate — Rotate old archives (dryRun default)",
    },
  },
  "plur1bus.setup_header": {
    de: { default: "PLUR1BUS Feature-Profil Setup:" },
    en: { default: "PLUR1BUS Feature Profile Setup:" },
  },
  "plur1bus.setup_profiles": {
    de: { default: "Verfügbare Profile:\n• recommended — PLUR1BUS Full Experience\n• safe — Nur Kern-Features, keine LLM-intensiven Jobs\n\nVerwendung: /plur1bus setup <profil>\nFull Experience neu anwenden: /plur1bus setup recommended --full" },
    en: { default: "Available Profiles:\n• recommended — PLUR1BUS Full Experience\n• safe — Core features only, no LLM-intensive jobs\n\nUsage: /plur1bus setup <profile>\nReapply Full Experience: /plur1bus setup recommended --full" },
  },
  "plur1bus.setup_unknown": {
    de: { default: "❌ Unbekanntes Profil: {{profile}}. Bekannt: recommended, safe" },
    en: { default: "❌ Unknown profile: {{profile}}. Known: recommended, safe" },
  },
  "plur1bus.setup_confirm": {
    de: { default: '✅ PLUR1BUS Profil "{{profile}}" bestätigt.' },
    en: { default: '✅ PLUR1BUS profile "{{profile}}" confirmed.' },
  },
  "plur1bus.setup_activated": {
    de: { default: "Aktivierte Features:" },
    en: { default: "Activated Features:" },
  },
  "plur1bus.setup_pending": {
    de: { default: "⚠️ Pending Setup (bitte manuell bestätigen):" },
    en: { default: "⚠️ Pending Setup (please confirm manually):" },
  },
  "plur1bus.setup_restart": {
    de: { default: "Restart erforderlich: systemctl --user restart openclaw-gateway" },
    en: { default: "Restart required: systemctl --user restart openclaw-gateway" },
  },
  "plur1bus.setup_blocked": {
    de: { default: "🔒 Konfigurationsänderungen per Chat sind abgeschaltet (security.allowChatConfigCommands=false). Bitte openclaw.json direkt bearbeiten und den Gateway neu starten." },
    en: { default: "🔒 Chat config changes are disabled (security.allowChatConfigCommands=false). Please edit openclaw.json directly and restart the gateway." },
  },
  "plur1bus.setup_update_mode": {
    de: { default: "🔄 Update einer bestehenden Einrichtung" },
    en: { default: "🔄 Update of an existing setup" },
  },
  "plur1bus.setup_fresh_install": {
    de: { default: "🆕 Ersteinrichtung" },
    en: { default: "🆕 Fresh installation" },
  },
  "plur1bus.setup_obsidian_found": {
    de: { default: "✅ Obsidian-Vault erkannt: {{paths}}" },
    en: { default: "✅ Obsidian vault detected: {{paths}}" },
  },
  "plur1bus.setup_obsidian_missing": {
    de: { default: "⚠️ Kein Obsidian-Vault gefunden — obsidianBridge wartet auf Vault-Pfad-Bestätigung." },
    en: { default: "⚠️ No Obsidian vault found — obsidianBridge awaits vault path confirmation." },
  },
  "plur1bus.setup_disabled": {
    de: { default: "abgeschaltet" },
    en: { default: "disabled" },
  },
  "plur1bus.setup_needs_confirmation": {
    de: { default: "wartet auf Bestätigung" },
    en: { default: "awaiting confirmation" },
  },
  "plur1bus.setup_reason_delivery_target_not_confirmed": {
    de: { default: "Zustellziel nicht bestätigt" },
    en: { default: "delivery target not confirmed" },
  },
  "plur1bus.setup_reason_vault_path_not_confirmed": {
    de: { default: "Vault-Pfad nicht bestätigt" },
    en: { default: "vault path not confirmed" },
  },
  "plur1bus.setup_already_active": {
    de: { default: "bereits aktiv" },
    en: { default: "already active" },
  },
  "plur1bus.setup_newly_active": {
    de: { default: "✅ neu aktiviert" },
    en: { default: "✅ newly activated" },
  },
  "plur1bus.setup_obsidian_backup_warn": {
    de: { default: "⚠️ Falls ein bestehendes .obsidian-Verzeichnis gefunden wird, das nicht bridge-managed ist, wird es automatisch gesichert." },
    en: { default: "⚠️ If an existing .obsidian directory is found that is not bridge-managed, it will be backed up automatically." },
  },

  // ─── Neo records and overlays (/plur1bus memory, behavior) ────────────────
  "command.usage": {
    de: { default: "Verwendung: {{command}}" },
    en: { default: "Usage: {{command}}" },
  },
  "obsidian.syntax.unknown_flag": {
    de: { default: "Unbekannte Option {{flag}}" },
    en: { default: "Unknown flag {{flag}}" },
  },
  "obsidian.syntax.duplicate_flag": {
    de: { default: "Option {{flag}} ist doppelt angegeben" },
    en: { default: "Duplicate flag {{flag}}" },
  },
  "obsidian.syntax.flag_value": {
    de: { default: "Option {{flag}} braucht einen Wert" },
    en: { default: "Flag {{flag}} requires a value" },
  },
  "obsidian.syntax.contradictory_flags": {
    de: { default: "Widersprüchliche Optionen: --dry-run lässt sich nicht mit {{flags}} verbinden" },
    en: { default: "Contradictory flags: --dry-run cannot be combined with {{flags}}" },
  },
  "obsidian.syntax.items_selector": {
    de: { default: "--items ist leer oder für diesen Befehl nicht erlaubt" },
    en: { default: "Unsupported or empty --items selector" },
  },
  "obsidian.syntax.rotate_delete": {
    de: { default: "rotate --delete braucht zusätzlich --apply und --allow-delete" },
    en: { default: "rotate --delete requires --apply and --allow-delete" },
  },
  "obsidian.syntax.duplicate_selector": {
    de: { default: "Nur eine dieser Optionen angeben: {{flags}}" },
    en: { default: "Duplicate selector, use only one of: {{flags}}" },
  },
  "obsidian.syntax.selector_scope": {
    de: { default: "Agent und Workspace im Befehl müssen zu diesem Chat gehören" },
    en: { default: "Obsidian selector scope must exactly match canonical request identity" },
  },
  "obsidian.error.vault_missing": {
    de: { default: "Für diesen Agenten ist kein Obsidian-Vault eingerichtet." },
    en: { default: "Vault path unavailable" },
  },
  "obsidian.error.vault_ambiguous": {
    de: { default: "Kein Vault-Eintrag dieses Agenten passt eindeutig zu diesem Chat. Infrage kommen: {{entries}}. Zur Auswahl in der Plugin-Konfiguration unter neo.workspaces einen Eintrag mit workspaceKey = ID des gewünschten Vaults, agentId = {{agentId}} und path = Arbeitsordner des Agenten anlegen oder anpassen und das Gateway neu starten. Vaults, bei denen workspaces[…] steht, brauchen zuerst eine eigene workspaceId." },
    en: { default: "No single vault entry of this agent fits this chat. Candidates: {{entries}}. To choose one, add or change an entry in neo.workspaces in the plugin configuration: workspaceKey = the id of the wanted vault, agentId = {{agentId}}, path = the agent's workspace folder. Then restart the gateway. Vaults shown with workspaces[…] need a workspaceId of their own first." },
  },
  "obsidian.error.review_busy": {
    de: { default: "Gerade läuft eine andere Review-Aktion. Bitte gleich noch einmal versuchen." },
    en: { default: "Review lock is currently busy; please retry." },
  },
  "obsidian.error.store_merge_pending": {
    de: { default: "Die Erinnerung wurde nicht gespeichert, weil eine Zusammenführung offen ist." },
    en: { default: "Memory store failed: merge pending" },
  },
  "obsidian.error.store_failed": {
    de: { default: "Die Erinnerung konnte nicht gespeichert werden." },
    en: { default: "Memory store failed" },
  },
  "plur1bus.workspace_revision_required": {
    de: { default: "Die erwartete Revision fehlt oder ist negativ. Zuerst /plur1bus workspace status ausführen." },
    en: { default: "A non-negative expected policy revision is required. Run /plur1bus workspace status first." },
  },
  "plur1bus.workspace_revision_conflict_on": {
    de: { default: "Nichts geändert: Revision {{expected}} stimmt nicht. PLUR1BUS ist für diesen Workspace eingeschaltet (Revision {{current}}). Mit dem aktuellen Stand: {{command}}" },
    en: { default: "Nothing changed: revision {{expected}} does not match. PLUR1BUS is enabled for this workspace (revision {{current}}). With the current state: {{command}}" },
  },
  "plur1bus.workspace_revision_conflict_off": {
    de: { default: "Nichts geändert: Revision {{expected}} stimmt nicht. PLUR1BUS ist für diesen Workspace ausgeschaltet (Revision {{current}}). Mit dem aktuellen Stand: {{command}}" },
    en: { default: "Nothing changed: revision {{expected}} does not match. PLUR1BUS is disabled for this workspace (revision {{current}}). With the current state: {{command}}" },
  },
  "plur1bus.migration_option": {
    de: { default: "Nichts geändert: {{option}} ist unbekannt, doppelt oder hat keinen gültigen Wert. Verwendung: /plur1bus migrate-legacy-shared [--apply] [--report <Dateiname>] [--cursor <Token>]" },
    en: { default: "Nothing changed: {{option}} is unknown, repeated or has no valid value. Usage: /plur1bus migrate-legacy-shared [--apply] [--report <file name>] [--cursor <token>]" },
  },
  "plur1bus.migration_report_exists": {
    de: { default: "Nichts geändert: Den Bericht {{name}} gibt es schon. Gib mit --report einen anderen Namen an oder lass --report weg." },
    en: { default: "Nothing changed: the report {{name}} already exists. Give another name with --report or leave --report out." },
  },
  "plur1bus.migration_cursor": {
    de: { default: "Das Token aus --cursor passt nicht zu diesem Lauf. Starte den Befehl ohne --cursor neu." },
    en: { default: "The token given with --cursor does not fit this run. Start the command again without --cursor." },
  },
  "plur1bus.feature_crons_hint": {
    de: { default: "Feature-Crons prüfen: node scripts/setup-feature-crons.mjs oder /plur1bus setup crons" },
    en: { default: "Check the feature crons: node scripts/setup-feature-crons.mjs or /plur1bus setup crons" },
  },
  "plur1bus.workspace_disabled": {
    de: { default: "PLUR1BUS ist für diesen Workspace ausgeschaltet." },
    en: { default: "PLUR1BUS is disabled for this workspace." },
  },
  "neo.migration_unknown_option": {
    de: { default: "Unbekannte Option, es wurde nichts geändert. Verwendung: /plur1bus neo workspaces migrate [--dry-run] [--verbose] [--backup-dir <dir>]" },
    en: { default: "Unknown migration option; nothing was changed. Usage: /plur1bus neo workspaces migrate [--dry-run] [--verbose] [--backup-dir <dir>]" },
  },
  "neo.demote_usage": {
    de: { default: "Verwendung: /plur1bus memory demote <id> — nimmt die neueste Neo-Fassung aus dem Abruf. Rückgängig mit /plur1bus memory promote <id>." },
    en: { default: "Usage: /plur1bus memory demote <id> — withholds the newest neo revision from recall. Reversible with /plur1bus memory promote <id>." },
  },
  "neo.record_is_behavior": {
    de: { default: "Der Eintrag {{id}} ist eine Verhaltenskarte. Dafür gilt /plur1bus behavior {{hint}} {{id}}" },
    en: { default: "Record {{id}} is a BehaviorCard; use /plur1bus behavior {{hint}} {{id}}" },
  },
  "neo.record_not_found": {
    de: { default: "Kein Neo-Eintrag von PLUR1BUS gefunden für {{id}}" },
    en: { default: "No PLUR1BUS neo record found for {{id}}" },
  },
  "neo.behavior_not_found": {
    de: { default: "Keine Verhaltenskarte gefunden für {{id}}" },
    en: { default: "No BehaviorCard found for {{id}}" },
  },
  "overlay.audit_recovered": {
    de: { default: "Fehlendes Protokoll für {{sub}} {{id}} nachgetragen." },
    en: { default: "Recovered pending audit log for {{sub}} {{id}}." },
  },
  "overlay.audit_missing": {
    de: { default: "Die Änderung am Overlay ist gespeichert, das Protokoll dazu ließ sich nicht schreiben (audit_missing)." },
    en: { default: "Overlay mutation committed, but destructive audit log could not be written (audit_missing)." },
  },
  "overlay.no_workspace": {
    de: { default: "Kein Workspace-Ordner verfügbar." },
    en: { default: "No workspace directory available." },
  },
  "overlay.invalid_id": {
    de: { default: "Ungültige Overlay-ID: {{id}}" },
    en: { default: "Invalid overlay id: {{id}}" },
  },
  "overlay.not_found": {
    de: { default: "Kein Overlay gefunden für {{id}}" },
    en: { default: "No overlay found for {{id}}" },
  },
  "overlay.disabled": {
    de: { default: "Overlay {{id}} ausgeschaltet." },
    en: { default: "Overlay {{id}} disabled." },
  },
  "overlay.disable_failed": {
    de: { default: "{{id}} ließ sich nicht ausschalten." },
    en: { default: "Could not disable {{id}}." },
  },
  "overlay.no_llm": {
    de: { default: "Es ist kein Modell für das Zusammenführen eingerichtet. Widersprüche lassen sich so nicht suchen." },
    en: { default: "LLM merging is not configured; cannot scan for contradictions." },
  },
  "overlay.superseded": {
    de: { default: "Overlay {{id}} ersetzt." },
    en: { default: "Overlay {{id}} superseded." },
  },
  "overlay.supersede_failed": {
    de: { default: "{{id}} ließ sich nicht ersetzen." },
    en: { default: "Could not supersede {{id}}." },
  },
  "overlay.doctor_disabled": {
    de: { default: "Der Memory-Doctor ist ausgeschaltet. Einschalten mit continuityEngine.doctor.enabled." },
    en: { default: "Memory doctor is disabled. Enable it with continuityEngine.doctor.enabled." },
  },
  "overlay.unknown": {
    de: { default: "Unbekannter Overlay-Befehl: {{sub}}" },
    en: { default: "Unknown overlay subcommand: {{sub}}" },
  },

  // ─── Wiki Command ───────────────────────────────────────────────────────────
  "wiki.usage": {
    de: { default: "📖 Wiki-Befehle:\n• `/wiki <Begriff>` — Wissen abrufen\n• `/wiki add Begriff: Text` — Eintrag speichern\n• `/wiki delete <Begriff>` — Eintrag löschen\n• `/wiki delete id:<UUID>` — direkt per ID löschen" },
    en: { default: "📖 Wiki commands:\n• `/wiki <term>` — look up knowledge\n• `/wiki add term: text` — store an entry\n• `/wiki delete <term>` — delete the entry with this name\n• `/wiki delete id:<UUID>` — delete by ID" },
  },
  "wiki.more_entries": {
    de: { default: "Es passen noch weitere Einträge. Genauer geht es mit dem Namen des Eintrags." },
    en: { default: "More entries match. Use the name of the entry to be more specific." },
  },
  "wiki.not_found": {
    de: { default: "❌ Kein Eintrag für '{{query}}' bekannt." },
    en: { default: "❌ No entry found for '{{query}}'." },
  },
  "wiki.result": {
    de: { default: "📖 {{query}}\n\n{{answer}}" },
    en: { default: "📖 {{query}}\n\n{{answer}}" },
  },
  "wiki.added": {
    de: { default: "✅ Wiki-Eintrag gespeichert: {{term}}" },
    en: { default: "✅ Wiki entry stored: {{term}}" },
  },
  "wiki.duplicate": {
    de: { default: "⚠️ Ähnlicher Eintrag existiert bereits: «{{existing}}»\nKein Duplikat gespeichert." },
    en: { default: "⚠️ Similar entry already exists: «{{existing}}»\nNot stored as duplicate." },
  },
  "wiki.duplicate_withheld": {
    de: { default: "⚠️ Ein ähnlicher Eintrag existiert bereits. Kein Duplikat gespeichert." },
    en: { default: "⚠️ A similar entry already exists. Not stored as duplicate." },
  },
  "wiki.deleted": {
    de: { default: "🗑 Wiki-Eintrag gelöscht (archiviert): {{title}}" },
    en: { default: "🗑 Wiki entry deleted (archived): {{title}}" },
  },
  "wiki.archive_failed": {
    de: { default: "Archivierung fehlgeschlagen — NICHT gelöscht: {{error}}" },
    en: { default: "Archive failed — NOT deleted: {{error}}" },
  },
  "wiki.audit_unavailable": {
    de: { default: "Audit-Protokoll nicht verfügbar — Wiki-Eintrag wurde NICHT gelöscht." },
    en: { default: "Audit log unavailable — Wiki entry was NOT deleted." },
  },
  "wiki.delete_ambiguous": {
    de: { default: "Mehrere Treffer für '{{query}}' — bitte ID angeben:\n\n{{list}}\n\nLöschen mit: `/wiki delete id:<UUID>`" },
    en: { default: "Multiple matches for '{{query}}' — please specify ID:\n\n{{list}}\n\nDelete with: `/wiki delete id:<UUID>`" },
  },
  "wiki.delete_similar": {
    de: { default: "Kein Eintrag heißt '{{query}}'. Nichts gelöscht. Am ähnlichsten:\n\n{{list}}\n\nLöschen mit: `/wiki delete id:<UUID>`" },
    en: { default: "No entry is called '{{query}}'. Nothing deleted. Closest entries:\n\n{{list}}\n\nDelete with: `/wiki delete id:<UUID>`" },
  },
  "wiki.delete_not_found": {
    de: { default: "❌ Kein Eintrag gefunden." },
    en: { default: "❌ No entry found." },
  },
  "wiki.input_too_long": {
    de: { default: "❌ Die Wiki-Eingabe ist zu lang: {{received}} Zeichen, erlaubt sind höchstens {{maxLength}}." },
    en: { default: "❌ The wiki input is too long: {{received}} characters, at most {{maxLength}} are allowed." },
  },
  "wiki.add_usage": {
    de: { default: "Benutzung: `/wiki add Begriff: Beschreibung`" },
    en: { default: "Usage: `/wiki add term: description`" },
  },
  "wiki.search_error": {
    de: { default: "❌ Wiki-Fehler: {{error}}" },
    en: { default: "❌ Wiki error: {{error}}" },
  },
  "wiki.no_workspace": {
    de: { default: "❌ Nichts gespeichert: Zu diesem Chat gehört kein Workspace." },
    en: { default: "❌ Nothing stored: no workspace belongs to this chat." },
  },
  "wiki.unauthorized": {
    de: { default: "🔒 Keine Berechtigung für diesen Wiki-Befehl." },
    en: { default: "🔒 Not authorized for this wiki command." },
  },
  "wiki.result_wiki": {
    de: { default: "📖 {{query}} (Wiki)\n\n{{answer}}" },
    en: { default: "📖 {{query}} (Wiki)\n\n{{answer}}" },
  },
  "wiki.result_fallback": {
    de: { default: "📖 {{query}}\n\n_Kein kuratierter Wiki-Eintrag heißt genau so. Am ähnlichsten aus Wiki und Erinnerungen:_\n\n{{answer}}" },
    en: { default: "📖 {{query}}\n\n_No curated wiki entry is called exactly that. Closest from wiki and memories:_\n\n{{answer}}" },
  },
  "wiki.delete_not_wiki": {
    de: { default: "Kein löschbarer Wiki-Eintrag gefunden für: {{query}}\nNormale Erinnerungen werden von /wiki delete nicht gelöscht." },
    en: { default: "No deletable wiki entry found for: {{query}}\nNormal memories cannot be deleted via /wiki delete." },
  },
  "plur1bus.skills_help": {
    de: {
      default: "🛠️ Skill-Befehle:\n\n/plur1bus skills review — Offene Vorschläge anzeigen\n/plur1bus skills confirm <nonce> — Review-Bestätigung\n/plur1bus skills approve <id> — Skill bestätigen\n/plur1bus skills reject <id> — Skill ablehnen\n/plur1bus skills restore <id> — Archivierten Skill wiederherstellen und Erweiterung freigeben (nur mit Abgleich)\n/plur1bus skills list — Aktive Skills anzeigen\n/plur1bus skills show <id> — Vorschlag-Details\n/plur1bus skills host — Workshop-Stand (nur mit Abgleich)",
    },
    en: {
      default: "🛠️ Skill Commands:\n\n/plur1bus skills review — show open proposals\n/plur1bus skills confirm <nonce> — confirm a review token\n/plur1bus skills approve <id> — approve a skill\n/plur1bus skills reject <id> — reject a skill\n/plur1bus skills restore <id> — restore an archived skill and approve the extension (needs the sync option)\n/plur1bus skills list — show active skills\n/plur1bus skills show <id> — proposal details\n/plur1bus skills host — Workshop state (needs the sync option)",
    },
  },
  "plur1bus.migration_switching": {
    de: { default: "⏳ Das Gedächtnis wird gerade umgestellt und ist kurz gesperrt. Bitte gleich noch einmal versuchen." },
    en: { default: "⏳ The memory is being switched over and is locked for a moment. Please try again shortly." },
  },
  "plur1bus.workspace_unavailable": {
    de: { default: "❌ Der eingetragene Workspace-Ordner ist gerade nicht erreichbar. Das Gedächtnis dieses Agenten pausiert, bis er wieder da ist. Gelöscht wurde nichts." },
    en: { default: "❌ The configured workspace folder cannot be reached right now. This agent's memory is paused until it is back. Nothing was deleted." },
  },
  "plur1bus.no_workspace": {
    de: { default: "❌ Kein Workspace verfügbar." },
    en: { default: "❌ No workspace available." },
  },
  "plur1bus.skills_show_usage": {
    de: { default: "❌ Verwendung: /plur1bus skills show <id>" },
    en: { default: "❌ Usage: /plur1bus skills show <id>" },
  },
  "plur1bus.skills_approve_usage": {
    de: { default: "❌ Verwendung: /plur1bus skills approve <id>" },
    en: { default: "❌ Usage: /plur1bus skills approve <id>" },
  },
  "plur1bus.skills_reject_usage": {
    de: { default: "❌ Verwendung: /plur1bus skills reject <id>" },
    en: { default: "❌ Usage: /plur1bus skills reject <id>" },
  },
  "skill.proposal_target_archived": {
    de: { default: "⚠️ Ziel archiviert: /plur1bus skills restore {{id}} stellt den Skill wieder her und gibt frei." },
    en: { default: "⚠️ Target archived: /plur1bus skills restore {{id}} restores the skill and approves." },
  },
  "skill.proposal_confidence_hold": {
    de: { default: "⏸️ Wartet auf Freigabe: Konfidenz {{have}} % liegt unter der Schwelle {{floor}} % für automatisches Anwenden." },
    en: { default: "⏸️ Waiting for approval: confidence {{have}}% is below the {{floor}}% floor for automatic apply." },
  },
  "plur1bus.skills_restore_usage": {
    de: { default: "❌ Verwendung: /plur1bus skills restore <id>" },
    en: { default: "❌ Usage: /plur1bus skills restore <id>" },
  },
  "plur1bus.skills_restore_off": {
    de: { default: "ℹ️ Wiederherstellen und freigeben gibt es nur mit dem Workshop-Abgleich (skillMiner.hostSync.enabled). Es wurde nichts verändert." },
    en: { default: "ℹ️ Restore and approve needs the Workshop sync (skillMiner.hostSync.enabled). Nothing was changed." },
  },
  "skill.restore_confirm": {
    de: { default: "♻️ Skill „{{name}}“ ist archiviert. Bestätigen stellt die neueste Archivversion wieder her und gibt danach den Vorschlag {{id}} frei (Basis-Prüfung vorher).\nBestätigen: /plur1bus skills confirm {{nonce}}" },
    en: { default: "♻️ The skill “{{name}}” is archived. Confirming restores its newest archive version and then approves proposal {{id}} (base check first).\nConfirm: /plur1bus skills confirm {{nonce}}" },
  },
  "skill.restore_success": {
    de: { default: "✅ Skill „{{name}}“ wiederhergestellt und die Erweiterung angewandt." },
    en: { default: "✅ Skill “{{name}}” restored and the extension applied." },
  },
  "skill.restore_not_archived": {
    de: { default: "❌ Der Skill „{{name}}“ ist nicht (mehr) archiviert. Es wurde nichts wiederhergestellt." },
    en: { default: "❌ The skill “{{name}}” is not (or no longer) archived. Nothing was restored." },
  },
  "skill.restore_not_applicable": {
    de: { default: "❌ Vorschlag {{id}} lässt sich so nicht wiederherstellen: Er muss ein offenes, an den Workshop gebundenes Update sein." },
    en: { default: "❌ Proposal {{id}} cannot be restored this way: it must be an open update bound to the Workshop." },
  },
  "skill.restore_base_changed": {
    de: { default: "❌ Die Archivversion von „{{name}}“ passt nicht mehr zur Basis des Vorschlags. Es wurde nichts wiederhergestellt; prüfe {{id}} neu." },
    en: { default: "❌ The archive version of “{{name}}” no longer matches the proposal's base. Nothing was restored; review {{id}} again." },
  },
  "skill.restore_not_applied": {
    de: { default: "⚠️ Skill „{{name}}“ ist wieder live, die Erweiterung wurde aber nicht angewandt. Gib {{id}} erneut frei oder lehne ihn ab." },
    en: { default: "⚠️ The skill “{{name}}” is live again, but the extension was not applied. Approve {{id}} again or decline it." },
  },
  "skill.restore_failed": {
    de: { default: "❌ Wiederherstellen fehlgeschlagen ({{reason}}). Details stehen im Gateway-Log." },
    en: { default: "❌ Restore failed ({{reason}}). See the gateway log." },
  },
  "plur1bus.skills_host_off": {
    de: { default: "ℹ️ Der Workshop-Abgleich ist aus (skillMiner.hostSync.enabled). Es wurde nichts am Skill Workshop gelesen." },
    en: { default: "ℹ️ The Workshop sync is off (skillMiner.hostSync.enabled). Nothing was read from the Skill Workshop." },
  },
  "plur1bus.skills_host_unavailable": {
    de: { default: "ℹ️ Noch kein Workshop-Stand vorhanden ({{reason}})." },
    en: { default: "ℹ️ No Workshop state yet ({{reason}})." },
  },
  "plur1bus.skills_host_header": {
    de: { default: "🛠️ Skill Workshop (Host-Modus {{mode}}, letzter Abgleich {{when}})" },
    en: { default: "🛠️ Skill Workshop (host mode {{mode}}, last sync {{when}})" },
  },
  "plur1bus.skills_host_warn": {
    de: { default: "⚠️ {{what}}" },
    en: { default: "⚠️ {{what}}" },
  },
  "plur1bus.skills_host_archived": {
    de: { default: "Archiviert ({{count}}): {{names}}" },
    en: { default: "Archived ({{count}}): {{names}}" },
  },
  "plur1bus.skills_host_events": {
    de: { default: "Änderungen der letzten 7 Tage ({{count}}):" },
    en: { default: "Changes in the last 7 days ({{count}}):" },
  },
  "plur1bus.skills_host_drafts": {
    de: { default: "Fremde Entwürfe ({{count}}), im Dashboard übernehmbar oder in OpenClaw mit /learn drafts:" },
    en: { default: "Foreign drafts ({{count}}), applicable in the dashboard or in OpenClaw with /learn drafts:" },
  },
  "plur1bus.skills_host_none": {
    de: { default: "keine" },
    en: { default: "none" },
  },
  "plur1bus.skills_unknown": {
    de: { default: "❌ Unbekannter skills-Befehl: {{sub}}" },
    en: { default: "❌ Unknown skills command: {{sub}}" },
  },
  "plur1bus.status_failed": {
    de: { default: "❌ /status fehlgeschlagen: {{error}}" },
    en: { default: "❌ /status failed: {{error}}" },
  },
  "plur1bus.memory_failed": {
    de: { default: "❌ /memory fehlgeschlagen: {{error}}" },
    en: { default: "❌ /memory failed: {{error}}" },
  },
  "plur1bus.speaker_failed": {
    de: { default: "❌ /speaker fehlgeschlagen: {{error}}" },
    en: { default: "❌ /speaker failed: {{error}}" },
  },
  "plur1bus.forget_usage": {
    de: { default: "Verwendung: /forget <Beschreibung der zu löschenden Erinnerung>" },
    en: { default: "Usage: /forget <description of memory to forget>" },
  },
  "plur1bus.forget_failed": {
    de: { default: "❌ /forget fehlgeschlagen: {{error}}" },
    en: { default: "❌ /forget failed: {{error}}" },
  },
  "plur1bus.forget_not_found": {
    de: { default: "Nichts gefunden zu „{{query}}“." },
    en: { default: "Nothing found for \"{{query}}\"." },
  },
  "plur1bus.forget_media_unchecked": {
    de: { default: "Keine Erinnerung mit der ID {{query}} gefunden. Ob es ein Medium mit dieser ID gibt, konnte ich gerade nicht prüfen." },
    en: { default: "No memory with the ID {{query}} found. Whether a medium has this ID could not be checked right now." },
  },
  "plur1bus.correct_usage": {
    de: { default: "Verwendung: /correct <alt> zu <neu>  (oder: <alt> → <neu>)" },
    en: { default: "Usage: /correct <old> -> <new>" },
  },
  "plur1bus.correct_failed": {
    de: { default: "❌ /correct fehlgeschlagen: {{error}}" },
    en: { default: "❌ /correct failed: {{error}}" },
  },
  "plur1bus.correct_not_found": {
    de: { default: "Nichts gefunden zu „{{query}}“." },
    en: { default: "Nothing found for \"{{query}}\"." },
  },
  "plur1bus.correct_no_separator": {
    de: { default: "❌ Kein Trennzeichen gefunden. Erwartet: /correct <alt> zu <neu>" },
    en: { default: "❌ No separator found. Expected: /correct <old> -> <new>" },
  },
  "plur1bus.correct_ambiguous": {
    de: { default: "Im Text steht mehr als ein Trennzeichen, deshalb ist nicht klar, wo der neue Text beginnt. Bitte die ID nehmen, die /memory anzeigt: `/correct <ID> -> <neuer Text>`" },
    en: { default: "The text holds more than one separator, so it is not clear where the new text starts. Please use the ID that /memory shows: `/correct <ID> -> <new text>`" },
  },
  "plur1bus.shared_copy_foreign": {
    de: { default: "❌ Diese geteilte Erinnerung kann nur der Agent ändern oder zurückziehen, der sie geteilt hat." },
    en: { default: "❌ Only the agent that shared this memory can change or retract it." },
  },
  "plur1bus.shared_copy_orphan": {
    de: { default: "❌ Zu dieser geteilten Kopie gibt es kein aktuelles Original mehr, deshalb lässt sie sich nicht ändern. Zurückziehen: `/forget {{id}}`" },
    en: { default: "❌ This shared copy no longer has a current original, so it cannot be changed. Retract it: `/forget {{id}}`" },
  },
  "plur1bus.shared_copies.forget": {
    de: { default: "Noch geteilt und weiter abrufbar, auch für andere Agenten. Zurückziehen:" },
    en: { default: "Still shared and still recalled, by other agents too. To retract:" },
  },
  "plur1bus.shared_copies.correct": {
    de: { default: "Davon ist eine Kopie geteilt. Sie behält den alten Text. Original und Kopie zusammen ändern:" },
    en: { default: "A copy of this is shared and keeps the old text. To change the original and the copy together:" },
  },
  "plur1bus.shared_copies.corrected": {
    de: { default: "Noch mit dem alten Text geteilt. Zurückziehen:" },
    en: { default: "Still shared with the old text. To retract:" },
  },
  "plur1bus.shared_copies.unchecked": {
    de: { default: "Ob davon noch eine geteilte Kopie besteht, konnte ich gerade nicht prüfen." },
    en: { default: "Whether a shared copy of this still exists could not be checked right now." },
  },
  "plur1bus.shared_copies.found": {
    de: { default: "In den geteilten Erinnerungen gefunden:" },
    en: { default: "Found among the shared memories:" },
  },
  "plur1bus.shared_copies.orphan": {
    de: { default: "Nur zum Zurückziehen, das aktuelle Original fehlt: `/forget {{id}}`" },
    en: { default: "Can only be retracted, its current original is gone: `/forget {{id}}`" },
  },
  "plur1bus.shared_copies.search_unchecked": {
    de: { default: "Die geteilten Erinnerungen konnte ich gerade nicht durchsuchen." },
    en: { default: "The shared memories could not be searched right now." },
  },
  "plur1bus.id_with_text": {
    de: { default: "❌ Direkt hinter der ID steht weiterer Text. Erwartet: `{{command}}`" },
    en: { default: "❌ There is more text right behind the ID. Expected: `{{command}}`" },
  },
  "plur1bus.forget_media_left": {
    de: { default: "⚠️ Das Medium aus derselben Nachricht ist noch nicht vollständig gelöscht. PLUR1BUS versucht es beim nächsten Aufräumen erneut." },
    en: { default: "⚠️ The media item from the same message is not completely deleted yet. PLUR1BUS tries again at the next cleanup." },
  },
  "plur1bus.forget_media_left_unchecked": {
    de: { default: "Ob zu dieser Nachricht ein Medium gespeichert ist, konnte ich nicht prüfen. PLUR1BUS prüft es beim nächsten Aufräumen und löscht es dann mit, sofern es keine andere Erinnerung aus dieser Nachricht gibt." },
    en: { default: "Whether a media item is stored for this message could not be checked. PLUR1BUS checks it at the next cleanup and then deletes it too, unless another memory of that message exists." },
  },
  "plur1bus.forget_media_left_unrecorded": {
    de: { default: "⚠️ Ob zu dieser Nachricht noch ein Medium gespeichert ist, ist unklar. Einen neuen Versuch konnte PLUR1BUS nicht vormerken, die Ursache steht im Gateway-Log." },
    en: { default: "⚠️ It is unclear whether a media item is still stored for this message. PLUR1BUS could not schedule another try, the cause is in the gateway log." },
  },
  "plur1bus.forget_media_deleted": {
    de: { default: "Das Medium aus derselben Nachricht ist mit gelöscht. Eine Kopie bleibt nur bis zum Ablauf der Frist im Medien-Archiv." },
    en: { default: "The media item from the same message is deleted too. A copy stays in the media archive only until its retention period ends." },
  },
  "plur1bus.forget_media_kept": {
    de: { default: "Das Medium aus derselben Nachricht bleibt, weil es noch eine andere Erinnerung aus dieser Nachricht gibt. Es geht mit der letzten von ihnen." },
    en: { default: "The media item from the same message stays, because another memory of that message still exists. It goes with the last of them." },
  },
  "plur1bus.forget_media_kept_unchecked": {
    de: { default: "Ob zu dieser Nachricht ein Medium gespeichert ist, konnte ich nicht prüfen. Falls ja, bleibt es, weil es noch eine andere Erinnerung aus dieser Nachricht gibt." },
    en: { default: "Whether a media item is stored for this message could not be checked. If there is one, it stays, because another memory of that message still exists." },
  },
  "plur1bus.forget_media_preview": {
    de: { default: "Das Medium aus derselben Nachricht wird mit gelöscht, endgültig." },
    en: { default: "The media item from the same message is deleted too, for good." },
  },
  "plur1bus.forget_media_preview_unchecked": {
    de: { default: "Ob zu dieser Nachricht ein Medium gespeichert ist, konnte ich nicht prüfen. Falls ja, wird es mit gelöscht, endgültig, sofern es keine andere Erinnerung aus dieser Nachricht gibt." },
    en: { default: "Whether a media item is stored for this message could not be checked. If there is one, it is deleted too, for good, unless another memory of that message exists." },
  },
  "plur1bus.memory_op.storage": {
    de: { default: "Der Speicher ließ sich nicht lesen oder schreiben, der Vorgang ist nicht abgeschlossen. Bitte noch einmal versuchen." },
    en: { default: "The store could not be read or written, so the operation is not complete. Please try again." },
  },
  "plur1bus.memory_op.committed": {
    de: { default: "Die Korrektur ist gespeichert, aber noch nicht protokolliert. Bitte dieselbe Korrektur noch einmal ausführen." },
    en: { default: "The correction is stored but not logged yet. Please run the same correction again." },
  },
  "plur1bus.memory_op.committed_forget": {
    de: { default: "Die Erinnerung ist gelöscht, die Löschung aber noch nicht protokolliert. Bitte /forget mit derselben ID noch einmal ausführen." },
    en: { default: "The memory is deleted, but the deletion is not logged yet. Please run /forget with the same ID again." },
  },
  "plur1bus.memory_op.conflict": {
    de: { default: "Die Erinnerung hat sich inzwischen geändert, oder der neue Text gehört zu einer gelöschten Erinnerung." },
    en: { default: "The memory has changed meanwhile, or the new text belongs to a deleted memory." },
  },
  "plur1bus.memory_op.denied": {
    de: { default: "Das ist für diese Erinnerung nicht erlaubt." },
    en: { default: "This is not allowed for this memory." },
  },
  "plur1bus.memory_op.other": {
    de: { default: "Der Vorgang ist fehlgeschlagen." },
    en: { default: "The operation failed." },
  },
  "plur1bus.config_blocked": {
    de: { default: "🔒 Konfigurationsänderungen per Chat sind abgeschaltet (security.allowChatConfigCommands=false). Bitte openclaw.json direkt bearbeiten und den Gateway neu starten." },
    en: { default: "🔒 Chat config changes are disabled (security.allowChatConfigCommands=false). Please edit openclaw.json directly and restart the gateway." },
  },
  "plur1bus.toggle_failed": {
    de: { default: "❌ Umschalten fehlgeschlagen: {{error}}" },
    en: { default: "❌ Toggle failed: {{error}}" },
  },
  "plur1bus.unauthorized": {
    de: { default: "🔒 Nicht autorisiert. Destruktive Befehle erfordern eine Whitelist-Konfiguration (security.allowedUserIds / security.allowedChatIds)." },
    en: { default: "🔒 Unauthorized. Destructive commands require a whitelist configuration (security.allowedUserIds / security.allowedChatIds)." },
  },
  "plur1bus.security.no_auth_configured": {
    de: { default: "🔒 Sicherheits-Whitelist nicht konfiguriert. Destruktive Befehle sind deaktiviert. Füge security.allowedUserIds oder security.allowedChatIds in openclaw.json hinzu." },
    en: { default: "🔒 Security whitelist not configured. Destructive commands are disabled. Add security.allowedUserIds or security.allowedChatIds to openclaw.json." },
  },
  "plur1bus.security.origin_not_user": {
    de: { default: "🔒 Diese Aktion ändert Verhalten oder Daten des Agenten und geht nur in einem Zug, den eine Person selbst geschrieben hat (nicht durch Subagents, Hintergrund- oder Systemläufe)." },
    en: { default: "🔒 This action changes the agent's behaviour or data and only works in a turn a person typed themselves (not by subagents, background or system runs)." },
  },
  "plur1bus.security.skills_need_admin": {
    de: { default: "🔒 Skills freigeben oder ablehnen geht nur mit operator.admin. Dieser Aufruf kam über das Gateway mit weniger Rechten." },
    en: { default: "🔒 Approving or rejecting skills needs operator.admin. This call came through the Gateway with fewer scopes." },
  },
  "plur1bus.experience.feature_off": {
    de: { default: "Diese Funktion gehört nicht zur Erlebnis-Stufe dieses Agenten." },
    en: { default: "This feature is not part of this agent's experience level." },
  },
  "plur1bus.security.user_not_allowed": {
    de: { default: "🔒 Dein Benutzer ist nicht in der erlaubten Liste (security.allowedUserIds)." },
    en: { default: "🔒 Your user is not in the allowed list (security.allowedUserIds)." },
  },
  "plur1bus.security.no_user_identity": {
    de: { default: "🔒 Dieser Channel liefert keine Benutzer-ID an den Command-Handler — destruktive Befehle können nicht autorisiert werden. (OpenClaw-Version/Channel prüfen.)" },
    en: { default: "🔒 This channel provides no user ID to the command handler — destructive commands cannot be authorized. (Check your OpenClaw version/channel.)" },
  },
  "plur1bus.security.chat_not_allowed": {
    de: { default: "🔒 Dieser Chat ist nicht in der erlaubten Liste (security.allowedChatIds)." },
    en: { default: "🔒 This chat is not in the allowed list (security.allowedChatIds)." },
  },
  "plur1bus.forget_confirm": {
    de: { default: 'Soll ich "{{title}}" wirklich löschen?' },
    en: { default: 'Should I really delete "{{title}}"?' },
  },
  "plur1bus.correct_confirm": {
    de: { default: 'Soll ich "{{title}}" wirklich ändern?' },
    en: { default: 'Should I really edit "{{title}}"?' },
  },
  "plur1bus.confirm_yes": {
    de: { default: "✅ Ja" },
    en: { default: "✅ Yes" },
  },
  "plur1bus.confirm_no": {
    de: { default: "❌ Nein" },
    en: { default: "❌ No" },
  },
  "plur1bus.security.neither_user_nor_chat_allowed": {
    de: { default: "🔒 Nicht autorisiert (weder User noch Chat freigegeben)." },
    en: { default: "🔒 Not authorized (neither user nor chat is allowlisted)." },
  },
  "plur1bus.forget_confirm_text": {
    de: { default: '🗑️ Löschen vorbereitet: "{{title}}".\nZum Bestätigen ausführen: `/forget confirm {{token}}`\n(Archive-first — wiederherstellbar.)' },
    en: { default: '🗑️ Deletion prepared: "{{title}}".\nTo confirm, run: `/forget confirm {{token}}`\n(Archive-first — recoverable.)' },
  },
  "plur1bus.forget_audit_confirm_text": {
    de: { default: "Die Erinnerung ist schon gelöscht, nur der Eintrag im Löschprotokoll fehlt.\nZum Nachtragen ausführen: `/forget confirm {{token}}`" },
    en: { default: "The memory is already deleted, only its entry in the deletion log is missing.\nTo add it, run: `/forget confirm {{token}}`" },
  },
  "plur1bus.forget_media_confirm_text": {
    de: { default: '🗑️ Löschen vorbereitet: Medium "{{title}}".\nZum Bestätigen ausführen: `/forget confirm {{token}}`\n(Endgültig. Eine Kopie bleibt nur bis zum Ablauf der Frist im Medien-Archiv.)' },
    en: { default: '🗑️ Deletion prepared: media item "{{title}}".\nTo confirm, run: `/forget confirm {{token}}`\n(Final. A copy stays in the media archive only until its retention period ends.)' },
  },
  "plur1bus.correct_confirm_text": {
    de: { default: '✏️ Änderung vorbereitet: "{{title}}".\n\nALT:\n{{oldText}}\nNEU:\n{{newText}}\n\nStimmt die getroffene Erinnerung? Zum Bestätigen ausführen: `/correct confirm {{token}}`' },
    en: { default: '✏️ Edit prepared: "{{title}}".\n\nOLD:\n{{oldText}}\nNEW:\n{{newText}}\n\nIs this the right memory? To confirm, run: `/correct confirm {{token}}`' },
  },
  "plur1bus.forget_done": {
    de: { default: "✅ Gelöscht (archiviert). ID: {{id}}" },
    en: { default: "✅ Deleted (archived). ID: {{id}}" },
  },
  "plur1bus.correct_done": {
    de: { default: "✅ Aktualisiert. ID: {{id}}" },
    en: { default: "✅ Updated. ID: {{id}}" },
  },
  "plur1bus.correct_trust_invalid_status": {
    de: { default: "❌ Unbekannter Trust-Status \"{{status}}\". Gültig: {{valid}}" },
    en: { default: "❌ Unknown trust status \"{{status}}\". Valid: {{valid}}" },
  },
  "plur1bus.correct_trust_illegal_transition": {
    de: { default: "❌ Übergang {{from}} → {{to}} ist nicht erlaubt." },
    en: { default: "❌ Transition {{from}} → {{to}} is not allowed." },
  },
  "plur1bus.correct_trust_confirm_text": {
    de: { default: '🔏 Trust-Änderung vorbereitet: "{{title}}".\n\n{{from}} → {{to}}\n\nZum Bestätigen ausführen: `/correct confirm {{token}}`' },
    en: { default: '🔏 Trust change prepared: "{{title}}".\n\n{{from}} → {{to}}\n\nTo confirm, run: `/correct confirm {{token}}`' },
  },
  "plur1bus.correct_trust_done": {
    de: { default: "✅ Trust-Status auf \"{{status}}\" gesetzt. ID: {{id}}" },
    en: { default: "✅ Trust status set to \"{{status}}\". ID: {{id}}" },
  },
  "plur1bus.correct_trust_failed": {
    de: { default: "❌ Trust-Änderung fehlgeschlagen: {{error}}" },
    en: { default: "❌ Trust change failed: {{error}}" },
  },
  "plur1bus.share_usage": {
    de: { default: "Verwendung: /share <uuid> [--user] oder /share confirm <nonce>" },
    en: { default: "Usage: /share <uuid> [--user] or /share confirm <nonce>" },
  },
  "plur1bus.share_confirm_text": {
    de: { default: "⚠️ Diese Erinnerung benötigt eine Bestätigung. Ausführen: `/share confirm {{token}}`" },
    en: { default: "⚠️ This memory requires confirmation. Run: `/share confirm {{token}}`" },
  },
  "plur1bus.share_done": {
    de: { default: "✅ Geteilt. ID: {{id}}" },
    en: { default: "✅ Shared. ID: {{id}}" },
  },
  "plur1bus.share_not_found": {
    de: { default: "❌ Erinnerung nicht gefunden." },
    en: { default: "❌ Memory not found." },
  },
  "plur1bus.share_user_required": {
    de: { default: "❌ Teilen mit einem Benutzer erfordert eine authentifizierte Benutzeridentität." },
    en: { default: "❌ Sharing to a user requires an authenticated user identity." },
  },
  "plur1bus.share_failed": {
    de: { default: "❌ Teilen fehlgeschlagen." },
    en: { default: "❌ Sharing failed." },
  },
  "plur1bus.share_unsupported": {
    de: { default: "❌ Geteilte Erinnerungen sind auf diesem System noch nicht verfügbar." },
    en: { default: "❌ Shared memories are not available on this system yet." },
  },
  "plur1bus.share_safety_check_failed": {
    de: { default: "❌ Geteilte Erinnerungen sind gesperrt: eine Sicherheitsprüfung des Ablageorts ist fehlgeschlagen. Bitte die Ursache beheben (siehe Status) und neu starten." },
    en: { default: "❌ Shared memories are locked: a safety check on their storage location failed. Fix the cause (see status) and restart." },
  },
  "plur1bus.refine_hint": {
    de: { default: "Mehrere Treffer. Bitte die Suche genauer fassen oder die ID aus der Liste nehmen: `{{command}}`" },
    en: { default: "Multiple matches. Refine your query or use the ID from the list: `{{command}}`" },
  },
  "plur1bus.confirm_failed": {
    de: { default: "❌ Bestätigung fehlgeschlagen ({{reason}}). Token evtl. falsch oder abgelaufen — Befehl erneut ausführen." },
    en: { default: "❌ Confirmation failed ({{reason}}). The token may be wrong or expired — re-run the command." },
  },
  "plur1bus.mf_usage": {
    de: { default: "💡 Nutzung: `/mf <ID> +` (👍) oder `/mf <ID> -` (👎) oder `/mf <ID> ~` (neutral)" },
    en: { default: "💡 Usage: `/mf <ID> +` (👍) or `/mf <ID> -` (👎) or `/mf <ID> ~` (neutral)" },
  },
  "plur1bus.mf_no_workspace": {
    de: { default: "❌ Feedback erfordert einen Workspace-Kontext." },
    en: { default: "❌ Feedback requires a workspace context." },
  },
  "plur1bus.mf_done": {
    de: { default: "✅ Feedback gespeichert: {{id}} → {{feedback}}" },
    en: { default: "✅ Feedback recorded: {{id}} → {{feedback}}" },
  },
  "plur1bus.mf_not_found": {
    de: { default: "❌ Keine Erinnerung mit der ID {{id}} gefunden. IDs stehen unter jedem Treffer von `/memory`." },
    en: { default: "❌ No memory with id {{id}} found. Ids are shown under each `/memory` result." },
  },
  "plur1bus.mf_failed": {
    de: { default: "❌ Feedback fehlgeschlagen: {{error}}" },
    en: { default: "❌ Feedback failed: {{error}}" },
  },

  // ─── Nudge Renderer ──────────────────────────────────────────────────────
  "nudge.skill_proposal": {
    de: {
      casual: 'Ich habe mir unsere Gespräche angeschaut und ein wiederkehrendes Muster entdeckt: "{{description}}". Soll ich daraus einen Skill machen, damit ich es dir automatisch anbiete? Sag ja, nein oder schau dir alle Vorschläge mit `/plur1bus skills review` an.{{more}}',
      formal: 'Bei der Analyse unserer Gespräche ist ein wiederkehrendes Muster aufgefallen: "{{description}}". Soll dies in einen wiederverwendbaren Skill überführt werden? Bestätigen mit "ja", ablehnen mit "nein", oder alle Vorschläge mit `/plur1bus skills review` prüfen.{{more}}',
      default: 'Ich habe ein Muster in unseren Gesprächen entdeckt: "{{description}}". Soll ich daraus einen Skill erstellen? Du kannst ja, nein sagen oder `/plur1bus skills review` nutzen.{{more}}',
    },
    en: {
      casual: 'I\'ve been reviewing our conversations and noticed a repeatable pattern: "{{description}}". Want me to turn this into a skill so I always act on it? Say yes, no, or review all suggestions with `/plur1bus skills review`.{{more}}',
      formal: 'Analysis of our conversations reveals a repeatable pattern: "{{description}}". Shall this be converted into a reusable skill? Confirm with "yes", decline with "no", or review all proposals via `/plur1bus skills review`.{{more}}',
      default: 'I noticed a pattern in our conversations: "{{description}}". Should I create a skill from this? You can say yes, no, or use `/plur1bus skills review`.{{more}}',
    },
  },
  "nudge.skill_proposal_more": {
    de: {
      casual: " (und {{count}} weitere)",
      formal: " (und {{count}} weitere)",
      default: " (und {{count}} weitere)",
    },
    en: {
      casual: " (and {{count}} more)",
      formal: " (and {{count}} more)",
      default: " (and {{count}} more)",
    },
  },

  // ─── Emotions ────────────────────────────────────────────────────────────
  "emotion.joy": {
    de: { default: "Freude" },
    en: { default: "Joy" },
  },
  "emotion.trust": {
    de: { default: "Vertrauen" },
    en: { default: "Trust" },
  },
  "emotion.anticipation": {
    de: { default: "Erwartung" },
    en: { default: "Anticipation" },
  },
  "emotion.sadness": {
    de: { default: "Traurigkeit" },
    en: { default: "Sadness" },
  },
  "emotion.disgust": {
    de: { default: "Abneigung" },
    en: { default: "Disgust" },
  },
  "emotion.anger": {
    de: { default: "Ärger" },
    en: { default: "Anger" },
  },
  "emotion.fear": {
    de: { default: "Sorge" },
    en: { default: "Fear" },
  },
  "emotion.surprise": {
    de: { default: "Überraschung" },
    en: { default: "Surprise" },
  },
  "emotion.neutral": {
    de: { default: "Neutral" },
    en: { default: "Neutral" },
  },

  // ─── Reminders ───────────────────────────────────────────────────────────
  "reminder.due_header": {
    de: { default: "⏰ Fällige Erinnerungen:" },
    en: { default: "⏰ Due reminders:" },
  },
  "reminder.due_item": {
    de: { default: "  • \"{{text}}\" (fällig seit {{elapsed}})" },
    en: { default: "  • \"{{text}}\" (due {{elapsed}} ago)" },
  },
  "reminder.none": {
    de: { default: "Keine fälligen Erinnerungen." },
    en: { default: "No due reminders." },
  },

  // ─── Time Context ────────────────────────────────────────────────────────
  "time.context": {
    de: { default: "Letzte Aktivität: vor {{elapsed}}. Aktuelle Zeit (UTC): {{time}}." },
    en: { default: "Last activity: {{elapsed}} ago. Current time (UTC): {{time}}." },
  },
  "time.first_activity": {
    de: { default: "Erste Aktivität. Aktuelle Zeit (UTC): {{time}}." },
    en: { default: "First activity. Current time (UTC): {{time}}." },
  },

  // ─── Semantic Input ─────────────────────────────────────────────────────-
  "semantic.input_missing": {
    de: { default: "Input fehlt oder ist kein Text." },
    en: { default: "Input missing or not text." },
  },
  "semantic.input_too_large": {
    de: { default: "Diese Eingabe ist zu groß für einen Slash-Command ({{length}} Zeichen). Bitte als Datei/Vault-Note/Quelle übergeben, dann verarbeite ich sie vollständig." },
    en: { default: "This input is too large for a slash command ({{length}} chars). Please pass it as a file/vault note/source and I'll process it fully." },
  },

  // ─── Setup: Embedding Wizard ────────────────────────────────────────────────
  "setup.embedding.title": {
    de: { default: "=== Embedding-Provider-Konfiguration ===" },
    en: { default: "=== Embedding Provider Configuration ===" },
  },
  "setup.embedding.description": {
    de: { default: "Embedding erzeugt Vektor-Darstellungen deiner Memories. Welchen Provider möchtest du nutzen?" },
    en: { default: "Embedding converts your memories to vectors. Which provider do you want to use?" },
  },
  "setup.embedding.option.openai": {
    de: { default: "OpenAI text-embedding-3-large (gehostet, kostenpflichtig, 3072d)" },
    en: { default: "OpenAI text-embedding-3-large (hosted, paid, 3072d)" },
  },
  "setup.embedding.option.openai_help": {
    de: { default: "Benötigt OPENAI_API_KEY. Remote, kein lokales Modell, sehr schnell." },
    en: { default: "Requires OPENAI_API_KEY. Remote, no local model download, very fast." },
  },
  "setup.embedding.option.local_e5": {
    de: { default: "Lokal: intfloat/multilingual-e5-small (kein API-Key, mehrsprachig, 384d)" },
    en: { default: "Local: intfloat/multilingual-e5-small (no API key, multilingual, 384d)" },
  },
  "setup.embedding.option.local_e5_help": {
    de: { default: "Lädt das verifizierte ONNX-Modell beim ersten Aufruf (~470 MB). CPU-intensiv, kein API-Key nötig." },
    en: { default: "Downloads the verified ONNX model on first run (~470 MB). CPU-intensive, no API key needed." },
  },
  "setup.embedding.option.local_jina": {
    de: { default: "Lokal: JinaAI jina-embeddings-v3 (mehrsprachig, 1024d/Matryoshka)" },
    en: { default: "Local: JinaAI jina-embeddings-v3 (multilingual, 1024d/Matryoshka)" },
  },
  "setup.embedding.option.local_jina_help": {
    de: { default: "Bestandsoption; Neuinstallationen nehmen EmbeddingGemma 2. Optionaler ~0,58-GB-Q8-Download, kein API-Key. CC BY-NC 4.0: nicht für kommerzielle Nutzung." },
    en: { default: "Kept for existing installs; new installs take EmbeddingGemma 2. Optional ~0.58 GB Q8 download, no API key. CC BY-NC 4.0: non-commercial use only." },
  },
  "setup.embedding.option.local_jina_v5_nano": {
    de: { default: "Lokal: JinaAI jina-embeddings-v5-text-nano (15 europäische Sprachen, 768d/Matryoshka, CC BY-NC 4.0)" },
    en: { default: "Local: JinaAI jina-embeddings-v5-text-nano (15 European languages, 768d/Matryoshka, CC BY-NC 4.0)" },
  },
  "setup.embedding.option.local_jina_v5_nano_help": {
    de: { default: "Wählbar, nicht mehr die Vorgabe: im PLUR1BUS-Labortest gleiche Rangqualität wie v3, klarere Trennung vom Rauschen, dreifache Migrationsgeschwindigkeit, halber Speicher. ~0,26-GB-Q8-Download, kein API-Key. CC BY-NC 4.0: nicht für kommerzielle Nutzung." },
    en: { default: "Selectable, no longer the default: level with v3 on ranking in the PLUR1BUS lab test, clearer separation from noise, three times the migration speed, half the memory. ~0.26 GB Q8 download, no API key. CC BY-NC 4.0: non-commercial use only." },
  },
  "setup.embedding.option.local_embeddinggemma2": {
    de: { default: "Lokal: google/embeddinggemma-2 (Apache-2.0, 768d, empfohlen)" },
    en: { default: "Local: google/embeddinggemma-2 (Apache-2.0, 768d, recommended)" },
  },
  "setup.embedding.option.local_embeddinggemma2_help": {
    de: { default: "Mehrsprachig, 8K Kontext, Matryoshka 128/256/512/768d. ~0,35-GB-Q8-Download (q4/fp32 wählbar), kein API-Key, auch kommerziell nutzbar. Empfohlen: der einheitliche lokale Standard, auch für neu angelegte Stores ohne Provider-Auswahl." },
    en: { default: "Multilingual, 8K context, Matryoshka 128/256/512/768d. ~0.35 GB Q8 download (q4/fp32 selectable), no API key, commercial use allowed. Recommended: the uniform local default, also for newly created stores that choose no provider." },
  },
  "setup.embedding.local_jina_license_confirm": {
    de: { default: "CC BY-NC 4.0 erlaubt nur nicht-kommerzielle Nutzung. Mit 'yes' bestätigst du diese Lizenz ausdrücklich." },
    en: { default: "CC BY-NC 4.0 permits non-commercial use only. Type 'yes' to acknowledge this license explicitly." },
  },
  "setup.embedding.local_jina_license_required": {
    de: { default: "Die Lizenzbestätigung ist erforderlich; Jina wurde nicht konfiguriert." },
    en: { default: "License acknowledgement is required; Jina was not configured." },
  },
  "setup.embedding.api_key_ask": {
    de: { default: "OPENAI_API_KEY: [1] als Env-Referenz speichern (empfohlen) / [2] als Literal" },
    en: { default: "OPENAI_API_KEY: [1] store as env reference (recommended) / [2] as literal" },
  },

  // ─── Setup: Reranker Wizard ─────────────────────────────────────────────────
  "setup.reranker.title": {
    de: { default: "Schritt 2/2: Reranker" },
    en: { default: "Step 2/2: Reranker" },
  },
  "setup.reranker.description": {
    de: { default: "Reranker verbessert die Recall-Qualität, kostet aber zusätzliche Laufzeit. Empfohlen ist der lokale BGE-Reranker. Welche Option möchtest du nutzen?" },
    en: { default: "A reranker improves recall quality but adds latency. The local BGE reranker is the recommended choice. Which option do you want to use?" },
  },
  "setup.reranker.option.cohere": {
    de: { default: "Cohere rerank-v5.0-fast (gehostet, kostenpflichtig, Abrechnung nach Tokens)" },
    en: { default: "Cohere rerank-v5.0-fast (hosted, paid per token)" },
  },
  "setup.reranker.option.cohere_help": {
    de: { default: "Benötigt COHERE_API_KEY. Keine lokale CPU-/RAM-Last. Bei Fehler: Recall läuft ohne Reranker weiter." },
    en: { default: "Requires COHERE_API_KEY. No local CPU/RAM load. On error: recall continues without reranker." },
  },
  "setup.reranker.option.local_bge": {
    de: { default: "Lokal: woxpas-ai/bge-reranker-v2-m3-onnx (mehrsprachig, kein API-Key, empfohlen)" },
    en: { default: "Local: woxpas-ai/bge-reranker-v2-m3-onnx (multilingual, no API key, recommended)" },
  },
  "setup.reranker.option.local_bge_help": {
    de: { default: "Empfohlen für Deutsch/Mehrsprachig: auf MIRACL vor Jina v2, Apache 2.0, 8k Kontext. Lazy load beim ersten Recall (~570 MB). Kostet CPU/RAM." },
    en: { default: "Recommended for German/multilingual: ahead of Jina v2 on MIRACL, Apache 2.0, 8k context. Lazy loads on first recall (~570 MB). Uses CPU/RAM." },
  },
  "setup.reranker.option.disabled": {
    de: { default: "Kein Reranker (schnellste und stabilste Basis)" },
    en: { default: "No reranker (fastest and most stable baseline)" },
  },
  "setup.reranker.option.disabled_help": {
    de: { default: "Recall bleibt voll funktional. Keine Zusatzkosten, keine lokale Modelllast." },
    en: { default: "Recall remains fully functional. No extra cost, no local model load." },
  },
  "setup.reranker.option.advanced": {
    de: { default: "Advanced-Optionen (weitere lokale Modelle)" },
    en: { default: "Advanced options (additional local models)" },
  },
  "setup.reranker.option.advanced_help": {
    de: { default: "Alibaba-NLP/gte-reranker-modernbert-base (Englisch/Long-Context/Code), jinaai/jina-reranker-v2-base-multilingual (halb so tief wie BGE, schneller auf CPU, CC BY-NC 4.0)" },
    en: { default: "Alibaba-NLP/gte-reranker-modernbert-base (English/long-context/code), jinaai/jina-reranker-v2-base-multilingual (half the depth of BGE, faster on CPU, CC BY-NC 4.0)" },
  },
  "setup.reranker.cost_paid": {
    de: { default: "kostenpflichtig" },
    en: { default: "paid" },
  },
  "setup.reranker.needs_api_key": {
    de: { default: "benötigt {{keyName}}" },
    en: { default: "requires {{keyName}}" },
  },
  "setup.reranker.local_cpu_warning": {
    de: { default: "Hinweis: Lokaler Reranker ist CPU-intensiv. Empfohlen bei ≥8 GB RAM." },
    en: { default: "Note: Local reranker is CPU-intensive. Recommended with ≥8 GB RAM." },
  },
  "setup.reranker.lazy_load_notice": {
    de: { default: "Modell wird beim ersten Recall geladen (~{{sizeMb}} MB). Kein Download jetzt." },
    en: { default: "Model downloads on first recall (~{{sizeMb}} MB). No download now." },
  },
  "setup.reranker.selected": {
    de: { default: "✓ Reranker konfiguriert: {{provider}}" },
    en: { default: "✓ Reranker configured: {{provider}}" },
  },
  "setup.reranker.invalid_choice": {
    de: { default: "Ungültige Auswahl. Bitte 1, 2, 3 oder 4 eingeben." },
    en: { default: "Invalid choice. Please enter 1, 2, 3, or 4." },
  },
  "setup.reranker.invalid_advanced_choice": {
    de: { default: "Ungültige Auswahl. Bitte a oder b eingeben." },
    en: { default: "Invalid choice. Please enter a or b." },
  },
  "setup.reranker.cohere_fallback_ask": {
    de: { default: "Bei Cohere-Fehler: Recall ohne Reranker fortsetzen [1] oder lokalen BGE laden [2]?" },
    en: { default: "On Cohere error: continue without reranker [1] or load local BGE [2]?" },
  },
  "setup.reranker.dimension_unknown": {
    de: { default: "Konnte bestehende LanceDB-Tabelle nicht prüfen: {{error}}. Bitte manuell sichern bevor du den Provider wechselst." },
    en: { default: "Could not read existing LanceDB table: {{error}}. Please back up manually before switching provider." },
  },
  "setup.reranker.reindex_confirm": {
    de: { default: "Option C erstellt eine neue DB und schaltet nach Validierung um. Alte DB bleibt als Rollback. Fortfahren? [y/n]" },
    en: { default: "Option C creates a new DB and switches after validation. Old DB remains for rollback. Proceed? [y/n]" },
  },

  // ─── OpenClaw wizard / channel i18n (synced from openclaw 2026.6.11) ────────
  // common.back
  "common.back": { en: { default: "Back" } },
  // common.docs
  "common.docs": { en: { default: "Docs:" } },
  // common.done
  "common.done": { en: { default: "Done" } },
  // common.finished
  "common.finished": { en: { default: "Finished" } },
  // common.noAuth
  "common.noAuth": { en: { default: "No auth" } },
  // common.password
  "common.password": { en: { default: "Password" } },
  // common.required
  "common.required": { en: { default: "Required" } },
  // common.skip
  "common.skip": { en: { default: "Skip" } },
  // common.skipForNow
  "common.skipForNow": { en: { default: "Skip for now" } },
  // common.tokenRecommended
  "common.tokenRecommended": { en: { default: "Token (recommended)" } },
  // wizard.channels
  "wizard.channels.account": { en: { default: "{label} account" } },
  "wizard.channels.configureDmPolicies": { en: { default: "Configure DM access policies now? (default: pairing)" } },
  "wizard.channels.configuredAction": { en: { default: "{label} already configured. What do you want to do?" } },
  "wizard.channels.configuredDeleteUnsupported": { en: { default: "{label} does not support deleting config entries." } },
  "wizard.channels.deleteAccount": { en: { default: "Delete {label} account \"{account}\"?" } },
  "wizard.channels.deleteConfig": { en: { default: "Delete config" } },
  "wizard.channels.disableKeepConfig": { en: { default: "Disable (keeps config)" } },
  "wizard.channels.disabledBeforeSetup": { en: { default: "{channel} cannot be configured while {hint}. Enable it before setup." } },
  "wizard.channels.disabledDuringSetup": { en: { default: "{channel} cannot be configured while {hint}. Enable it, then run {command} again." } },
  "wizard.channels.dmAccessTitle": { en: { default: "{label} DM access" } },
  "wizard.channels.dmPolicy": { en: { default: "{label} DM policy" } },
  "wizard.channels.dmPolicyAllowlist": { en: { default: "Allowlist DMs: {policyKey}=\"allowlist\" + {allowFromKey} entries." } },
  "wizard.channels.dmPolicyAllowlistOption": { en: { default: "Allowlist (specific users only)" } },
  "wizard.channels.dmPolicyApprove": { en: { default: "Approve: {command}" } },
  "wizard.channels.dmPolicyDefault": { en: { default: "Default: pairing (unknown DMs get a pairing code)." } },
  "wizard.channels.dmPolicyDisabledOption": { en: { default: "Disabled (ignore DMs)" } },
  "wizard.channels.dmPolicyMultiUser": { en: { default: "Multi-user DMs: run: {command} (or \"per-account-channel-peer\" for multi-account channels) to isolate sessions." } },
  "wizard.channels.dmPolicyOpen": { en: { default: "Public DMs: {policyKey}=\"open\" + {allowFromKey} includes \"*\"." } },
  "wizard.channels.dmPolicyOpenOption": { en: { default: "Open (public inbound DMs)" } },
  "wizard.channels.dmPolicyPairing": { en: { default: "Pairing (recommended)" } },
  "wizard.channels.docs": { en: { default: "Docs: {link}" } },
  "wizard.channels.doneHint": { en: { default: "Done" } },
  "wizard.channels.modifySettings": { en: { default: "Modify settings" } },
  "wizard.channels.noInteractiveSetup": { en: { default: "{channel} does not have an interactive setup screen yet. Run {command} for supported flags." } },
  "wizard.channels.pluginEnableFailed": { en: { default: "Cannot enable {channel}: {reason}. Run {command} to inspect plugin state." } },
  "wizard.channels.pluginMissingRecoverable": { en: { default: "{channel} plugin not available (continuing with setup). If the channel still doesn't work after setup, run `{listCommand}` and `{enableCommand}`, then restart the gateway." } },
  "wizard.channels.pluginNotAvailable": { en: { default: "{channel} plugin not available." } },
  "wizard.channels.removeTitle": { en: { default: "Remove channel" } },
  "wizard.channels.select": { en: { default: "Select a channel" } },
  "wizard.channels.selectQuickstart": { en: { default: "Select channel (QuickStart)" } },
  "wizard.channels.selectedTitle": { en: { default: "Selected channels" } },
  "wizard.channels.setupConfirm": { en: { default: "Set up a chat channel now?" } },
  "wizard.channels.setupTitle": { en: { default: "Channel setup" } },
  "wizard.channels.skipLaterHint": { en: { default: "You can add channels later via `{command}`" } },
  "wizard.channels.skipLeaveAsIs": { en: { default: "Skip (leave as-is)" } },
  "wizard.channels.statusBundledEnable": { en: { default: "bundled · enable to use" } },
  "wizard.channels.statusConfigured": { en: { default: "configured" } },
  "wizard.channels.statusConfiguredConnectionNotVerified": { en: { default: "configured (connection not verified)" } },
  "wizard.channels.statusConfiguredPluginDisabled": { en: { default: "configured (plugin disabled)" } },
  "wizard.channels.statusConnectedAs": { en: { default: "connected as {name}" } },
  "wizard.channels.statusInstallPluginEnable": { en: { default: "install plugin to enable" } },
  "wizard.channels.statusInstalled": { en: { default: "installed" } },
  "wizard.channels.statusInstalledPluginDisabled": { en: { default: "installed (plugin disabled)" } },
  "wizard.channels.statusLinked": { en: { default: "linked" } },
  "wizard.channels.statusLoggedIn": { en: { default: "logged in" } },
  "wizard.channels.statusNeedsAppCredentials": { en: { default: "needs app credentials" } },
  "wizard.channels.statusNeedsAppCreds": { en: { default: "needs app creds" } },
  "wizard.channels.statusNeedsAuth": { en: { default: "needs auth" } },
  "wizard.channels.statusNeedsHostNick": { en: { default: "needs host + nick" } },
  "wizard.channels.statusNeedsPrivateKey": { en: { default: "needs private key" } },
  "wizard.channels.statusNeedsQrLogin": { en: { default: "needs QR login" } },
  "wizard.channels.statusNeedsServiceAccount": { en: { default: "needs service account" } },
  "wizard.channels.statusNeedsSetup": { en: { default: "needs setup" } },
  "wizard.channels.statusNeedsToken": { en: { default: "needs token" } },
  "wizard.channels.statusNeedsTokenIncomingWebhook": { en: { default: "needs token + incoming webhook" } },
  "wizard.channels.statusNeedsTokenSecret": { en: { default: "needs token + secret" } },
  "wizard.channels.statusNeedsTokenUrl": { en: { default: "needs token + url" } },
  "wizard.channels.statusNeedsTokens": { en: { default: "needs tokens" } },
  "wizard.channels.statusNeedsUsernameTokenClientId": { en: { default: "needs username, token, and clientId" } },
  "wizard.channels.statusNotConfigured": { en: { default: "not configured" } },
  "wizard.channels.statusNotLinked": { en: { default: "not linked" } },
  "wizard.channels.statusRecommendedConfigured": { en: { default: "recommended · configured" } },
  "wizard.channels.statusRecommendedLoggedIn": { en: { default: "recommended · logged in" } },
  "wizard.channels.statusRecommendedNewcomerFriendly": { en: { default: "recommended · newcomer-friendly" } },
  "wizard.channels.statusRecommendedQrLogin": { en: { default: "recommended · QR login" } },
  "wizard.channels.statusSelfHostedChat": { en: { default: "self-hosted chat" } },
  "wizard.channels.statusSignalCliFound": { en: { default: "signal-cli found" } },
  "wizard.channels.statusSignalCliMissing": { en: { default: "signal-cli missing" } },
  "wizard.channels.statusTitle": { en: { default: "Channel status" } },
  "wizard.channels.statusUrbitMessenger": { en: { default: "urbit messenger" } },
  // wizard.channelsPrimer
  "wizard.channelsPrimer.approveWith": { en: { default: "Approve with: {command}" } },
  "wizard.channelsPrimer.docs": { en: { default: "Docs: {link}" } },
  "wizard.channelsPrimer.inboundSafety": { en: { default: "Inbound DM safety defaults to pairing: unknown senders get a pairing code first." } },
  "wizard.channelsPrimer.multiUserDm": { en: { default: "For multi-user DMs, isolate sessions with: {command} (or \"per-account-channel-peer\" for multi-account channels)." } },
  "wizard.channelsPrimer.openDm": { en: { default: "Open/public DMs require dmPolicy=\"open\" plus allowFrom=[\"*\"]." } },
  "wizard.channelsPrimer.title": { en: { default: "How channels work" } },
  // wizard.completion
  "wizard.completion.cacheFailed": { en: { default: "Failed to generate completion cache. Run `{command}` later." } },
  "wizard.completion.enable": { en: { default: "Enable {shell} shell completion for {cli}?" } },
  "wizard.completion.installed": { en: { default: "Shell completion installed. {reloadHint}" } },
  "wizard.completion.reloadPowerShell": { en: { default: "Restart your shell or run: {command}" } },
  "wizard.completion.reloadShell": { en: { default: "Restart your shell or run: source {profile}" } },
  "wizard.completion.title": { en: { default: "Shell completion" } },
  // wizard.customProvider
  "wizard.customProvider.apiBaseUrl": { en: { default: "API Base URL" } },
  "wizard.customProvider.apiKeyPrompt": { en: { default: "API Key (leave blank if not required)" } },
  "wizard.customProvider.changeBaseUrl": { en: { default: "Change base URL" } },
  "wizard.customProvider.changeBaseUrlAndModel": { en: { default: "Change base URL and model" } },
  "wizard.customProvider.changeModel": { en: { default: "Change model" } },
  "wizard.customProvider.compatibility": { en: { default: "Endpoint compatibility" } },
  "wizard.customProvider.detectedAnthropic": { en: { default: "Detected Anthropic-compatible endpoint." } },
  "wizard.customProvider.detectedOpenAi": { en: { default: "Detected OpenAI-compatible endpoint." } },
  "wizard.customProvider.detectedOpenAiResponses": { en: { default: "Detected OpenAI Responses-compatible endpoint." } },
  "wizard.customProvider.detectionFailed": { en: { default: "Could not detect endpoint type." } },
  "wizard.customProvider.detectionFailedNote": { en: { default: "This endpoint did not respond to OpenAI Chat, OpenAI Responses, or Anthropic style requests." } },
  "wizard.customProvider.detectionNoteTitle": { en: { default: "Endpoint detection" } },
  "wizard.customProvider.detectionProgress": { en: { default: "Detecting endpoint type..." } },
  "wizard.customProvider.endpointId": { en: { default: "Endpoint ID" } },
  "wizard.customProvider.endpointIdRenamed": { en: { default: "Endpoint ID \"{from}\" already exists for a different base URL. Using \"{to}\"." } },
  "wizard.customProvider.endpointIdRequired": { en: { default: "Endpoint ID is required." } },
  "wizard.customProvider.endpointIdTitle": { en: { default: "Endpoint ID" } },
  "wizard.customProvider.imageInput": { en: { default: "Does this model support image input?" } },
  "wizard.customProvider.modelAlias": { en: { default: "Model alias (optional)" } },
  "wizard.customProvider.modelAliasPlaceholder": { en: { default: "e.g. local, ollama" } },
  "wizard.customProvider.modelId": { en: { default: "Model ID" } },
  "wizard.customProvider.modelIdPlaceholder": { en: { default: "e.g. llama3, claude-3-7-sonnet" } },
  "wizard.customProvider.modelIdRequired": { en: { default: "Model ID is required" } },
  "wizard.customProvider.retryChoice": { en: { default: "What would you like to change?" } },
  "wizard.customProvider.validUrl": { en: { default: "Please enter a valid URL (e.g. http://...)" } },
  "wizard.customProvider.verificationFailedError": { en: { default: "Verification failed: {error}" } },
  "wizard.customProvider.verificationFailedStatus": { en: { default: "Verification failed: status {status}" } },
  "wizard.customProvider.verificationSuccessful": { en: { default: "Verification successful." } },
  "wizard.customProvider.verifying": { en: { default: "Verifying..." } },
  // wizard.discord
  "wizard.discord.allowFromInvalidWithoutToken": { en: { default: "Bot token missing; use numeric user ids (or mention form) only." } },
  "wizard.discord.allowFromPrompt": { en: { default: "Discord allowFrom (usernames or ids)" } },
  "wizard.discord.allowlistIntro": { en: { default: "Allowlist Discord DMs by username (we resolve to user ids)." } },
  "wizard.discord.allowlistTitle": { en: { default: "Discord allowlist" } },
  "wizard.discord.examples": { en: { default: "Examples:" } },
  "wizard.discord.multipleEntries": { en: { default: "Multiple entries: comma-separated." } },
  // wizard.feishu
  "wizard.feishu.allowFromPrompt": { en: { default: "Feishu allowFrom (user open_ids)" } },
  "wizard.feishu.allowlistFindUser": { en: { default: "You can find user open_id in Feishu admin console or via API." } },
  "wizard.feishu.allowlistIntro": { en: { default: "Allowlist Feishu DMs by open_id or user_id." } },
  "wizard.feishu.allowlistTitle": { en: { default: "Feishu allowlist" } },
  "wizard.feishu.appIdPrompt": { en: { default: "Enter Feishu App ID" } },
  "wizard.feishu.appSecretKeep": { en: { default: "Feishu App Secret already configured. Keep it?" } },
  "wizard.feishu.appSecretPrompt": { en: { default: "Enter Feishu App Secret" } },
  "wizard.feishu.botConfigured": { en: { default: "Bot configured." } },
  "wizard.feishu.configuring": { en: { default: "Configuring..." } },
  "wizard.feishu.credentialsEnvTip": { en: { default: "Tip: you can also set FEISHU_APP_ID / FEISHU_APP_SECRET env vars." } },
  "wizard.feishu.credentialsStepCreateApp": { en: { default: "2) Create a self-built app" } },
  "wizard.feishu.credentialsStepGetCredentials": { en: { default: "3) Get App ID and App Secret from Credentials page" } },
  "wizard.feishu.credentialsStepOpenPlatform": { en: { default: "1) Go to Feishu Open Platform (open.feishu.cn)" } },
  "wizard.feishu.credentialsStepPermissions": { en: { default: "4) Enable required permissions: im:message, im:chat, contact:user.base:readonly" } },
  "wizard.feishu.credentialsStepPublish": { en: { default: "5) Publish the app or add it to a test group" } },
  "wizard.feishu.credentialsTitle": { en: { default: "Feishu credentials" } },
  "wizard.feishu.domainFeishu": { en: { default: "Feishu (feishu.cn) - China" } },
  "wizard.feishu.domainLark": { en: { default: "Lark (larksuite.com) - International" } },
  "wizard.feishu.domainPrompt": { en: { default: "Which Feishu domain?" } },
  "wizard.feishu.examples": { en: { default: "Examples:" } },
  "wizard.feishu.existingBotPrompt": { en: { default: "We found an existing bot (App ID: {appId}). Use it for this setup?" } },
  "wizard.feishu.fetchingConfig": { en: { default: "Fetching configuration results..." } },
  "wizard.feishu.groupPolicyAllowlist": { en: { default: "Allowlist - only respond in specific groups" } },
  "wizard.feishu.groupPolicyDisabled": { en: { default: "Disabled - don't respond in groups" } },
  "wizard.feishu.groupPolicyOpen": { en: { default: "Open - respond in all groups (requires mention)" } },
  "wizard.feishu.groupPolicyPrompt": { en: { default: "Group chat policy" } },
  "wizard.feishu.scanCompleted": { en: { default: "Scan completed." } },
  "wizard.feishu.scanDenied": { en: { default: "User denied authorization. Falling back to manual input." } },
  "wizard.feishu.scanError": { en: { default: "Registration error: {error}. Falling back to manual input." } },
  "wizard.feishu.scanExpired": { en: { default: "Session expired. Falling back to manual input." } },
  "wizard.feishu.scanQr": { en: { default: "Scan the QR with Lark/Feishu on your phone. If the mobile app does not react, rerun setup and choose manual input." } },
  "wizard.feishu.scanTimedOut": { en: { default: "Scan timed out. Falling back to manual input." } },
  "wizard.feishu.scanTitle": { en: { default: "Feishu scan-to-create" } },
  "wizard.feishu.scanUnavailable": { en: { default: "Scan-to-create is not available in this environment. Falling back to manual input." } },
  "wizard.feishu.setupMethodManual": { en: { default: "Enter App ID and App Secret manually" } },
  "wizard.feishu.setupMethodPrompt": { en: { default: "How do you want to connect Feishu?" } },
  "wizard.feishu.setupMethodScan": { en: { default: "Scan a QR code to create a bot automatically" } },
  "wizard.feishu.setupTitle": { en: { default: "Feishu setup" } },
  // wizard.finalize
  "wizard.finalize.addNodes": { en: { default: "Add nodes for extra features:" } },
  "wizard.finalize.alreadyInstalled": { en: { default: "Gateway service already installed" } },
  "wizard.finalize.backupWorkspace": { en: { default: "Back up your agent workspace." } },
  "wizard.finalize.bootstrapHatchMessage": { en: { default: "Wake up, my friend!" } },
  "wizard.finalize.browserHatch": { en: { default: "Hatch in Browser" } },
  "wizard.finalize.codexNativeSearchOnly": { en: { default: "Used only for Codex-capable models." } },
  "wizard.finalize.codexNativeSearchTitle": { en: { default: "Codex native search" } },
  "wizard.finalize.controlUiDocs": { en: { default: "Docs: https://docs.openclaw.ai/web/control-ui" } },
  "wizard.finalize.controlUiTitle": { en: { default: "Control UI" } },
  "wizard.finalize.daemonRuntime": { en: { default: "Gateway service runtime" } },
  "wizard.finalize.daemonRuntimeNode": { en: { default: "Node (recommended)" } },
  "wizard.finalize.daemonRuntimeNodeHint": { en: { default: "Required for WhatsApp + Telegram. Bun can corrupt memory on reconnect." } },
  "wizard.finalize.dashboardCopyPaste": { en: { default: "Copy/paste this URL in a browser on this machine to control OpenClaw." } },
  "wizard.finalize.dashboardLinkWithToken": { en: { default: "Dashboard link (with token): {url}" } },
  "wizard.finalize.dashboardOpenAnytime": { en: { default: "Open the dashboard anytime: {command}" } },
  "wizard.finalize.dashboardOpened": { en: { default: "Opened in your browser. Keep that tab to control OpenClaw." } },
  "wizard.finalize.dashboardReady": { en: { default: "Dashboard ready" } },
  "wizard.finalize.dashboardTokenMemory": { en: { default: "Web UI keeps dashboard URL tokens in memory for the current tab and strips them from the URL after load." } },
  "wizard.finalize.dashboardTokenPrompt": { en: { default: "If prompted: paste the token into Control UI settings (or use the tokenized dashboard URL)." } },
  "wizard.finalize.dashboardWhenReady": { en: { default: "When you're ready: {command}" } },
  "wizard.finalize.editBootstrap": { en: { default: "Edit BOOTSTRAP.md later to change how the agent introduces itself." } },
  "wizard.finalize.firstTerminalChat": { en: { default: "The first Terminal chat run will send: \"Wake up, my friend!\"" } },
  "wizard.finalize.gatewayInstallBlocked": { en: { default: "Gateway install blocked:" } },
  "wizard.finalize.gatewayInstallFixAuth": { en: { default: "Fix gateway auth config/token input and rerun setup." } },
  "wizard.finalize.gatewayNotDetected": { en: { default: "Gateway not detected yet." } },
  "wizard.finalize.gatewayNotDetectedStatus": { en: { default: "Gateway: not detected{detail}" } },
  "wizard.finalize.gatewayReachable": { en: { default: "Gateway: reachable" } },
  "wizard.finalize.gatewayService": { en: { default: "Gateway service" } },
  "wizard.finalize.gatewayServiceInstallFailed": { en: { default: "Gateway service install failed." } },
  "wizard.finalize.gatewayServiceInstallFailedWithError": { en: { default: "Gateway service install failed: {error}" } },
  "wizard.finalize.gatewayServiceInstalled": { en: { default: "Gateway service installed." } },
  "wizard.finalize.gatewayServiceInstalling": { en: { default: "Installing Gateway service..." } },
  "wizard.finalize.gatewayServicePreparing": { en: { default: "Preparing Gateway service..." } },
  "wizard.finalize.gatewayServiceRestartScheduled": { en: { default: "Gateway service restart scheduled." } },
  "wizard.finalize.gatewayServiceRestarted": { en: { default: "Gateway service restarted." } },
  "wizard.finalize.gatewayServiceRestarting": { en: { default: "Restarting Gateway service..." } },
  "wizard.finalize.gatewayServiceUninstalled": { en: { default: "Gateway service uninstalled." } },
  "wizard.finalize.gatewayServiceUninstalling": { en: { default: "Uninstalling Gateway service..." } },
  "wizard.finalize.gatewayTokenGenerate": { en: { default: "Generate token: {command}" } },
  "wizard.finalize.gatewayTokenShared": { en: { default: "Gateway token: shared auth for the Gateway + Control UI." } },
  "wizard.finalize.gatewayTokenStored": { en: { default: "Stored in: $OPENCLAW_CONFIG_PATH (default: ~/.openclaw/openclaw.json) under gateway.auth.token, or in OPENCLAW_GATEWAY_TOKEN." } },
  "wizard.finalize.gatewayTokenView": { en: { default: "View token: {command}" } },
  "wizard.finalize.gatewayWsUrl": { en: { default: "Gateway WS: {url}" } },
  "wizard.finalize.hatchLater": { en: { default: "Hatch later" } },
  "wizard.finalize.hatchPrompt": { en: { default: "How do you want to hatch your agent?" } },
  "wizard.finalize.hatchYourAgent": { en: { default: "Hatch your agent" } },
  "wizard.finalize.healthCheckHelp": { en: { default: "Health check help" } },
  "wizard.finalize.installGateway": { en: { default: "Install Gateway service (recommended)" } },
  "wizard.finalize.laterTitle": { en: { default: "Later" } },
  "wizard.finalize.managedWebSearchSkipped": { en: { default: "Managed web search provider was skipped." } },
  "wizard.finalize.noBackgroundGatewayExpected": { en: { default: "Setup was run without Gateway service install, so no background gateway is expected." } },
  "wizard.finalize.nodeAndroid": { en: { default: "Android app (camera/canvas)" } },
  "wizard.finalize.nodeIos": { en: { default: "iOS app (camera/canvas)" } },
  "wizard.finalize.nodeMac": { en: { default: "macOS app (system + notifications)" } },
  "wizard.finalize.optionalApps": { en: { default: "Optional apps" } },
  "wizard.finalize.outroDashboardLink": { en: { default: "Onboarding complete. Use the dashboard link above to control OpenClaw." } },
  "wizard.finalize.outroDashboardOpened": { en: { default: "Onboarding complete. Dashboard opened; keep that tab to control OpenClaw." } },
  "wizard.finalize.quickstartNodeRuntime": { en: { default: "QuickStart uses Node for the Gateway service (stable + supported)." } },
  "wizard.finalize.reinstall": { en: { default: "Reinstall" } },
  "wizard.finalize.rerunInstallDaemon": { en: { default: "Or rerun with: {command}" } },
  "wizard.finalize.restart": { en: { default: "Restart" } },
  "wizard.finalize.secretRefAuthFailed": { en: { default: "Could not resolve {field} SecretRef for setup auth." } },
  "wizard.finalize.securityReminder": { en: { default: "Running agents on your computer is risky — harden your setup: https://docs.openclaw.ai/security" } },
  "wizard.finalize.skipControlUi": { en: { default: "Skipping Control UI/TUI prompts." } },
  "wizard.finalize.skipHealthNextTime": { en: { default: "Or skip this probe next time: {command}" } },
  "wizard.finalize.startGatewayNow": { en: { default: "Start now: {command}" } },
  "wizard.finalize.systemdInstallSkipped": { en: { default: "Systemd user services are unavailable; skipping service install. Use your container supervisor or `docker compose up -d`." } },
  "wizard.finalize.systemdLingerReason": { en: { default: "Linux installs use a systemd user service by default. Without lingering, systemd stops the user session on logout/idle and kills the Gateway." } },
  "wizard.finalize.systemdUnavailable": { en: { default: "Systemd user services are unavailable. Skipping lingering checks and service install." } },
  "wizard.finalize.terminalHatch": { en: { default: "Hatch in Terminal (recommended)" } },
  "wizard.finalize.webDocs": { en: { default: "Docs: https://docs.openclaw.ai/tools/web" } },
  "wizard.finalize.webSearchAuthProfile": { en: { default: "Credential: existing {provider} auth profile." } },
  "wizard.finalize.webSearchAutoDetected": { en: { default: "Web search is available via {provider} (auto-detected)." } },
  "wizard.finalize.webSearchDisabled": { en: { default: "Web search ({provider}) is configured but disabled." } },
  "wizard.finalize.webSearchEnabled": { en: { default: "Web search is enabled, so your agent can look things up online when needed." } },
  "wizard.finalize.webSearchGetKey": { en: { default: "Get your key at: {url}" } },
  "wizard.finalize.webSearchKeyEnv": { en: { default: "API key: provided via {env} env var." } },
  "wizard.finalize.webSearchKeyFree": { en: { default: "Web search is ready — this provider works with no API key." } },
  "wizard.finalize.webSearchKeyRef": { en: { default: "API key: configured via secret reference." } },
  "wizard.finalize.webSearchKeyStored": { en: { default: "API key: stored in config." } },
  "wizard.finalize.webSearchNeedsKey": { en: { default: "web_search will not work until a key is added." } },
  "wizard.finalize.webSearchNoKey": { en: { default: "Provider {provider} is selected but no API key was found." } },
  "wizard.finalize.webSearchOAuthProfile": { en: { default: "Credential: existing {provider} OAuth sign-in." } },
  "wizard.finalize.webSearchProvider": { en: { default: "Provider: {provider}" } },
  "wizard.finalize.webSearchProviderUnavailable": { en: { default: "Web search provider {provider} is selected but unavailable under the current plugin policy." } },
  "wizard.finalize.webSearchReenable": { en: { default: "Re-enable: {command}" } },
  "wizard.finalize.webSearchSkipped": { en: { default: "Web search was skipped. You can enable it later:" } },
  "wizard.finalize.webSearchTitle": { en: { default: "Web search" } },
  "wizard.finalize.webSearchUnavailableAction": { en: { default: "web_search will not work until the provider is re-enabled or a different provider is selected." } },
  "wizard.finalize.webUiUrl": { en: { default: "Web UI: {url}" } },
  "wizard.finalize.webUiWithTokenUrl": { en: { default: "Web UI (with token): {url}" } },
  "wizard.finalize.whatNow": { en: { default: "What now: https://openclaw.ai/showcase (\"What People Are Building\")." } },
  "wizard.finalize.whatNowTitle": { en: { default: "What now" } },
  "wizard.finalize.workspaceBackupTitle": { en: { default: "Workspace backup" } },
  "wizard.finalize.workspaceDocs": { en: { default: "Docs: https://docs.openclaw.ai/concepts/agent-workspace" } },
  "wizard.finalize.workspaceReady": { en: { default: "Your workspace is ready." } },
  // wizard.gateway
  "wizard.gateway.accessProtection": { en: { default: "Gateway access protection" } },
  "wizard.gateway.auth": { en: { default: "Gateway auth" } },
  "wizard.gateway.authPasswordMode": { en: { default: "How do you want to provide the gateway password?" } },
  "wizard.gateway.authPasswordStoredMessage": { en: { default: "Where is this gateway password stored?" } },
  "wizard.gateway.authTokenMode": { en: { default: "How do you want to provide the gateway token?" } },
  "wizard.gateway.authTokenStoredMessage": { en: { default: "Where is this gateway token stored?" } },
  "wizard.gateway.bindAddress": { en: { default: "Gateway bind address" } },
  "wizard.gateway.bindAuto": { en: { default: "Auto (Loopback -> LAN)" } },
  "wizard.gateway.bindAutoHint": { en: { default: "Try loopback first" } },
  "wizard.gateway.bindCustom": { en: { default: "Custom IP" } },
  "wizard.gateway.bindCustomHint": { en: { default: "Bind to one local address" } },
  "wizard.gateway.bindCustomIp": { en: { default: "Custom IP address" } },
  "wizard.gateway.bindLan": { en: { default: "LAN (0.0.0.0)" } },
  "wizard.gateway.bindLanHint": { en: { default: "Reachable on your local network" } },
  "wizard.gateway.bindLoopback": { en: { default: "Loopback (127.0.0.1)" } },
  "wizard.gateway.bindLoopbackHint": { en: { default: "This machine only" } },
  "wizard.gateway.bindTailnet": { en: { default: "Tailnet (Tailscale IP)" } },
  "wizard.gateway.bindTailnetHint": { en: { default: "Reachable over Tailscale" } },
  "wizard.gateway.existingPasswordConfirm": { en: { default: "Use existing gateway password ({password})?" } },
  "wizard.gateway.existingTokenConfirm": { en: { default: "Use existing gateway token ({token})?" } },
  "wizard.gateway.passwordPrompt": { en: { default: "Gateway password" } },
  "wizard.gateway.plaintextPasswordHint": { en: { default: "Stores the password directly in OpenClaw config" } },
  "wizard.gateway.plaintextPasswordLabel": { en: { default: "Enter password now" } },
  "wizard.gateway.plaintextTokenHint": { en: { default: "Default" } },
  "wizard.gateway.plaintextTokenLabel": { en: { default: "Generate/store plaintext token" } },
  "wizard.gateway.port": { en: { default: "Gateway port" } },
  "wizard.gateway.refHint": { en: { default: "Store a reference instead of plaintext" } },
  "wizard.gateway.refLabel": { en: { default: "Use SecretRef" } },
  "wizard.gateway.remotePasswordMode": { en: { default: "How do you want to provide this gateway password?" } },
  "wizard.gateway.remoteTokenMode": { en: { default: "How do you want to provide this gateway token?" } },
  "wizard.gateway.tailscaleExposure": { en: { default: "Tailscale exposure" } },
  "wizard.gateway.tailscaleReset": { en: { default: "Reset Tailscale serve/funnel on exit?" } },
  "wizard.gateway.tokenPlaceholder": { en: { default: "Needed for multi-machine or non-loopback access" } },
  "wizard.gateway.tokenPromptGenerate": { en: { default: "Gateway token (blank to generate)" } },
  // wizard.gatewayNotes
  "wizard.gatewayNotes.bindTitle": { en: { default: "Gateway bind" } },
  "wizard.gatewayNotes.tailscaleBindLoopback": { en: { default: "Tailscale exposure requires bind=loopback. I will switch the bind address to loopback." } },
  "wizard.gatewayNotes.tailscaleFunnelPassword": { en: { default: "Tailscale Funnel requires password auth. I will switch Gateway auth to password." } },
  // wizard.gatewayTailscale
  "wizard.gatewayTailscale.docsNote": { en: { default: "Docs:\nhttps://docs.openclaw.ai/gateway/tailscale\nhttps://docs.openclaw.ai/web" } },
  "wizard.gatewayTailscale.missingBinNote": { en: { default: "Tailscale binary not found in PATH or /Applications.\nEnsure Tailscale is installed from:\n  https://tailscale.com/download/mac\n\nYou can continue setup, but serve/funnel will fail at runtime." } },
  "wizard.gatewayTailscale.off": { en: { default: "Off" } },
  "wizard.gatewayTailscale.warningTitle": { en: { default: "Tailscale Warning" } },
  // wizard.googlechat
  "wizard.googlechat.allowFromPrompt": { en: { default: "Google Chat allowFrom (users/<id> or raw email; avoid users/<email>)" } },
  "wizard.googlechat.appUrl": { en: { default: "App URL" } },
  "wizard.googlechat.appUrlRecommended": { en: { default: "App URL (recommended)" } },
  "wizard.googlechat.authMethod": { en: { default: "Google Chat auth method" } },
  "wizard.googlechat.projectNumber": { en: { default: "Project number" } },
  "wizard.googlechat.serviceAccountFile": { en: { default: "Service account JSON file" } },
  "wizard.googlechat.serviceAccountInline": { en: { default: "Paste service account JSON" } },
  "wizard.googlechat.serviceAccountJson": { en: { default: "Service account JSON (single line)" } },
  "wizard.googlechat.serviceAccountPath": { en: { default: "Service account JSON path" } },
  "wizard.googlechat.setupAudience": { en: { default: "Webhook verification requires audience type + audience value." } },
  "wizard.googlechat.setupScopes": { en: { default: "Set the Chat API scopes in your service account and configure the Chat app URL." } },
  "wizard.googlechat.setupServiceAccount": { en: { default: "Google Chat apps use service-account auth and an HTTPS webhook." } },
  "wizard.googlechat.setupTitle": { en: { default: "Google Chat setup" } },
  "wizard.googlechat.useEnvPrompt": { en: { default: "Use GOOGLE_CHAT_SERVICE_ACCOUNT env vars?" } },
  "wizard.googlechat.webhookAudienceType": { en: { default: "Webhook audience type" } },
  // wizard.hooks
  "wizard.hooks.configuredTitle": { en: { default: "Hooks Configured" } },
  "wizard.hooks.enable": { en: { default: "Enable hooks?" } },
  "wizard.hooks.introTitle": { en: { default: "Hooks" } },
  "wizard.hooks.noHooksMessage": { en: { default: "No eligible hooks found. You can configure hooks later in your config." } },
  "wizard.hooks.noHooksTitle": { en: { default: "No Hooks Available" } },
  // wizard.imessage
  "wizard.imessage.imsgFound": { en: { default: "imsg found" } },
  "wizard.imessage.imsgMissing": { en: { default: "imsg missing" } },
  // wizard.irc
  "wizard.irc.allowFromInvalid": { en: { default: "Use an IRC nick or nick!user@host entry." } },
  "wizard.irc.allowFromPrompt": { en: { default: "IRC allowFrom (nick or nick!user@host)" } },
  "wizard.irc.allowlistIntro": { en: { default: "Allowlist IRC DMs by sender." } },
  "wizard.irc.allowlistTitle": { en: { default: "IRC allowlist" } },
  "wizard.irc.autoJoinPrompt": { en: { default: "Auto-join IRC channels (optional, comma-separated)" } },
  "wizard.irc.envPrompt": { en: { default: "IRC_HOST and IRC_NICK detected. Use env vars?" } },
  "wizard.irc.examples": { en: { default: "Examples:" } },
  "wizard.irc.helpEnvVars": { en: { default: "Env vars supported: IRC_HOST, IRC_PORT, IRC_TLS, IRC_NICK, IRC_USERNAME, IRC_REALNAME, IRC_PASSWORD, IRC_CHANNELS, IRC_NICKSERV_PASSWORD, IRC_NICKSERV_REGISTER_EMAIL." } },
  "wizard.irc.helpGroupControl": { en: { default: "Set channels.irc.groupPolicy=\"allowlist\" and channels.irc.groups for tighter channel control." } },
  "wizard.irc.helpMentionGate": { en: { default: "Note: IRC channels are mention-gated by default. To allow unmentioned replies, set channels.irc.groups[\"#channel\"].requireMention=false (or \"*\" for all)." } },
  "wizard.irc.helpNeedsHostNick": { en: { default: "IRC needs server host + bot nick." } },
  "wizard.irc.helpNickServOptional": { en: { default: "Optional: NickServ identify/register can be configured after the basic account fields." } },
  "wizard.irc.helpRecommendedTls": { en: { default: "Recommended: TLS on port 6697." } },
  "wizard.irc.multipleEntries": { en: { default: "Multiple entries: comma-separated." } },
  "wizard.irc.nextRestartGateway": { en: { default: "Next: restart gateway and verify status." } },
  "wizard.irc.nextStatusCommand": { en: { default: "Command: openclaw channels status --probe" } },
  "wizard.irc.nextStepsTitle": { en: { default: "IRC next steps" } },
  "wizard.irc.nickPrompt": { en: { default: "IRC nick" } },
  "wizard.irc.nickServConfigurePrompt": { en: { default: "Configure NickServ identify/register?" } },
  "wizard.irc.nickServPasswordEnvPrompt": { en: { default: "IRC_NICKSERV_PASSWORD detected. Use env var?" } },
  "wizard.irc.nickServPasswordPrompt": { en: { default: "NickServ password (blank to disable NickServ auth)" } },
  "wizard.irc.nickServRegisterEmailPrompt": { en: { default: "NickServ register email" } },
  "wizard.irc.nickServRegisterPrompt": { en: { default: "Send NickServ REGISTER on connect?" } },
  "wizard.irc.nickServServicePrompt": { en: { default: "NickServ service nick" } },
  "wizard.irc.nickServUpdatePrompt": { en: { default: "Update NickServ settings?" } },
  "wizard.irc.realNamePrompt": { en: { default: "IRC real name" } },
  "wizard.irc.requireMentionPrompt": { en: { default: "Require @mention to reply in IRC channels?" } },
  "wizard.irc.serverHostPrompt": { en: { default: "IRC server host" } },
  "wizard.irc.serverPortPrompt": { en: { default: "IRC server port" } },
  "wizard.irc.setupTitle": { en: { default: "IRC setup" } },
  "wizard.irc.tlsPrompt": { en: { default: "Use TLS for IRC?" } },
  "wizard.irc.usernamePrompt": { en: { default: "IRC username" } },
  // wizard.line
  "wizard.line.allowFromInvalid": { en: { default: "LINE allowFrom requires raw user ids like U1234567890abcdef1234567890abcdef." } },
  "wizard.line.allowFromPrompt": { en: { default: "LINE allowFrom (user id)" } },
  "wizard.line.allowlistIntro": { en: { default: "Allowlist LINE DMs by user id." } },
  "wizard.line.allowlistTitle": { en: { default: "LINE allowlist" } },
  "wizard.line.channelAccessToken": { en: { default: "channel access token" } },
  "wizard.line.channelSecret": { en: { default: "channel secret" } },
  "wizard.line.completionDefaultWebhook": { en: { default: "Default webhook URL: https://<gateway-host>/line/webhook" } },
  "wizard.line.completionEnableWebhook": { en: { default: "Enable Use webhook in the LINE console after saving credentials." } },
  "wizard.line.completionWebhookPath": { en: { default: "If you set channels.line.webhookPath, update the URL to match." } },
  "wizard.line.examples": { en: { default: "Examples:" } },
  "wizard.line.helpCopyCredentials": { en: { default: "2) Copy the channel access token and channel secret" } },
  "wizard.line.helpEnableWebhook": { en: { default: "3) Enable Use webhook in the Messaging API settings" } },
  "wizard.line.helpOpenConsole": { en: { default: "1) Open the LINE Developers Console and create or pick a Messaging API channel" } },
  "wizard.line.helpWebhookUrl": { en: { default: "4) Point the webhook at https://<gateway-host>/line/webhook" } },
  "wizard.line.idsCaseSensitive": { en: { default: "LINE ids are case-sensitive." } },
  "wizard.line.messagingApiTitle": { en: { default: "LINE Messaging API" } },
  "wizard.line.multipleEntries": { en: { default: "Multiple entries: comma-separated." } },
  "wizard.line.secretEnvPrompt": { en: { default: "LINE_CHANNEL_SECRET detected. Use env var?" } },
  "wizard.line.secretInputPrompt": { en: { default: "Enter LINE channel secret" } },
  "wizard.line.secretKeepPrompt": { en: { default: "LINE channel secret already configured. Keep it?" } },
  "wizard.line.tokenEnvPrompt": { en: { default: "LINE_CHANNEL_ACCESS_TOKEN detected. Use env var?" } },
  "wizard.line.tokenInputPrompt": { en: { default: "Enter LINE channel access token" } },
  "wizard.line.tokenKeepPrompt": { en: { default: "LINE channel access token already configured. Keep it?" } },
  "wizard.line.webhookTitle": { en: { default: "LINE webhook" } },
  // wizard.mattermost
  "wizard.mattermost.baseUrlPrompt": { en: { default: "Enter Mattermost base URL" } },
  "wizard.mattermost.botToken": { en: { default: "bot token" } },
  "wizard.mattermost.botTokenInput": { en: { default: "Enter Mattermost bot token" } },
  "wizard.mattermost.botTokenKeep": { en: { default: "Mattermost bot token already configured. Keep it?" } },
  "wizard.mattermost.botTokenTitle": { en: { default: "Mattermost bot token" } },
  "wizard.mattermost.envPrompt": { en: { default: "MATTERMOST_BOT_TOKEN + MATTERMOST_URL detected. Use env vars?" } },
  "wizard.mattermost.helpBaseUrl": { en: { default: "3) Use your server base URL (e.g., https://chat.example.com)" } },
  "wizard.mattermost.helpBotMember": { en: { default: "Tip: the bot must be a member of any channel you want it to monitor." } },
  "wizard.mattermost.helpCreateBot": { en: { default: "2) Create a bot + copy its token" } },
  "wizard.mattermost.helpOpenConsole": { en: { default: "1) Mattermost System Console -> Integrations -> Bot Accounts" } },
  // wizard.migration
  "wizard.migration.appliedTitle": { en: { default: "Migration applied" } },
  "wizard.migration.apply": { en: { default: "Apply this migration now?" } },
  "wizard.migration.cancelled": { en: { default: "migration cancelled" } },
  "wizard.migration.complete": { en: { default: "Migration complete. Run `openclaw doctor` next." } },
  "wizard.migration.previewTitle": { en: { default: "Migration preview" } },
  "wizard.migration.source": { en: { default: "Migration source" } },
  "wizard.migration.sourceAgentHome": { en: { default: "Source agent home" } },
  "wizard.migration.sourcePathHint": { en: { default: "Enter a source path next" } },
  "wizard.migration.targetWorkspace": { en: { default: "Target workspace directory" } },
  // wizard.model
  "wizard.model.allProviders": { en: { default: "All providers" } },
  "wizard.model.allowed": { en: { default: "allowed" } },
  "wizard.model.allowedNotInCatalog": { en: { default: "allowed (not in catalog)" } },
  "wizard.model.allowlistPicker": { en: { default: "Models in /model picker (multi-select)" } },
  "wizard.model.allowlistText": { en: { default: "Allowlist models (comma-separated provider/model; blank to keep current)" } },
  "wizard.model.browseAll": { en: { default: "Browse all models" } },
  "wizard.model.clearAllowlist": { en: { default: "Clear the model allowlist? (shows all models)" } },
  "wizard.model.configured": { en: { default: "configured" } },
  "wizard.model.configuredNotInCatalog": { en: { default: "configured (not in catalog)" } },
  "wizard.model.configuredTitle": { en: { default: "Model configured" } },
  "wizard.model.current": { en: { default: "current" } },
  "wizard.model.currentNotInCatalog": { en: { default: "current (not in catalog)" } },
  "wizard.model.defaultModel": { en: { default: "Default model" } },
  "wizard.model.defaultModelBlankToKeep": { en: { default: "Default model (blank to keep)" } },
  "wizard.model.defaultSet": { en: { default: "Default model set to {model}" } },
  "wizard.model.enterManually": { en: { default: "Enter model manually" } },
  "wizard.model.filterByProvider": { en: { default: "Filter models by provider" } },
  "wizard.model.keepCurrent": { en: { default: "Keep current ({value})" } },
  "wizard.model.keepCurrentDefault": { en: { default: "Keep current (default: {value})" } },
  "wizard.model.keptExistingDefault": { en: { default: "Kept existing default model {current}; {selected} is available." } },
  "wizard.model.loadingModels": { en: { default: "Loading available models" } },
  "wizard.model.loadsProviderCatalogs": { en: { default: "loads provider catalogs" } },
  "wizard.model.modelCount": { en: { default: "{count} model{plural}" } },
  "wizard.model.providerSetupUnavailable": { en: { default: "Provider setup requires agent and runtime context." } },
  "wizard.model.providerSetupUnavailableTitle": { en: { default: "Provider setup unavailable" } },
  "wizard.model.removeProviderModels": { en: { default: "Remove these provider models from the /model picker?" } },
  "wizard.model.resolvesTo": { en: { default: "resolves to {value}" } },
  // wizard.msteams
  "wizard.msteams.allowFromPrompt": { en: { default: "MS Teams allowFrom (usernames or ids)" } },
  "wizard.msteams.allowlistIntro": { en: { default: "Allowlist MS Teams DMs by display name, UPN/email, or user id." } },
  "wizard.msteams.allowlistResolve": { en: { default: "We resolve names to user IDs via Microsoft Graph when credentials allow." } },
  "wizard.msteams.allowlistTitle": { en: { default: "MS Teams allowlist" } },
  "wizard.msteams.channelLookupFailed": { en: { default: "Channel lookup failed; keeping entries as typed. {error}" } },
  "wizard.msteams.channelsLabel": { en: { default: "MS Teams channels" } },
  "wizard.msteams.couldNotResolve": { en: { default: "Could not resolve: {entries}" } },
  "wizard.msteams.delegatedAuthConfigured": { en: { default: "Delegated auth configured" } },
  "wizard.msteams.delegatedAuthPrompt": { en: { default: "Enable delegated auth? (required for reactions and write operations)" } },
  "wizard.msteams.delegatedAuthRetry": { en: { default: "You can retry later via the setup wizard." } },
  "wizard.msteams.delegatedAuthTitle": { en: { default: "MS Teams delegated auth" } },
  "wizard.msteams.delegatedOAuthProgress": { en: { default: "MSTeams Delegated OAuth" } },
  "wizard.msteams.enterAtLeastOneUser": { en: { default: "Enter at least one user." } },
  "wizard.msteams.examples": { en: { default: "Examples:" } },
  "wizard.msteams.graphLookupUnavailable": { en: { default: "Graph lookup unavailable. Use user IDs only." } },
  "wizard.msteams.resolvedChannels": { en: { default: "Resolved channels: {entries}" } },
  "wizard.msteams.resolvedTeams": { en: { default: "Resolved teams: {entries}" } },
  "wizard.msteams.unresolvedKept": { en: { default: "Unresolved (kept as typed): {entries}" } },
  // wizard.nextcloudTalk
  "wizard.nextcloudTalk.apiPassword": { en: { default: "API password" } },
  "wizard.nextcloudTalk.apiPasswordInput": { en: { default: "Enter Nextcloud Talk API password" } },
  "wizard.nextcloudTalk.apiPasswordKeep": { en: { default: "Nextcloud Talk API password already configured. Keep it?" } },
  "wizard.nextcloudTalk.apiUserPrompt": { en: { default: "Nextcloud Talk API user" } },
  "wizard.nextcloudTalk.botSecret": { en: { default: "bot secret" } },
  "wizard.nextcloudTalk.botSecretEnvPrompt": { en: { default: "NEXTCLOUD_TALK_BOT_SECRET detected. Use env var?" } },
  "wizard.nextcloudTalk.botSecretInput": { en: { default: "Enter Nextcloud Talk bot secret" } },
  "wizard.nextcloudTalk.botSecretKeep": { en: { default: "Nextcloud Talk bot secret already configured. Keep it?" } },
  "wizard.nextcloudTalk.configureApiCredentials": { en: { default: "Configure optional Nextcloud Talk API credentials for room lookups?" } },
  "wizard.nextcloudTalk.helpCopySecret": { en: { default: "3) Copy the shared secret you used in the command" } },
  "wizard.nextcloudTalk.helpEnableRoom": { en: { default: "4) Enable the bot in your Nextcloud Talk room settings" } },
  "wizard.nextcloudTalk.helpEnvTip": { en: { default: "Tip: you can also set NEXTCLOUD_TALK_BOT_SECRET in your env." } },
  "wizard.nextcloudTalk.helpInstallCommand": { en: { default: "2) Run: ./occ talk:bot:install \"OpenClaw\" \"<shared-secret>\" \"<webhook-url>\" --feature webhook --feature response --feature reaction" } },
  "wizard.nextcloudTalk.helpSsh": { en: { default: "1) SSH into your Nextcloud server" } },
  "wizard.nextcloudTalk.instanceUrlPrompt": { en: { default: "Enter Nextcloud instance URL (e.g., https://cloud.example.com)" } },
  "wizard.nextcloudTalk.setupTitle": { en: { default: "Nextcloud Talk bot setup" } },
  // wizard.nostr
  "wizard.nostr.allowFromPrompt": { en: { default: "Nostr allowFrom" } },
  "wizard.nostr.allowlistIntro": { en: { default: "Allowlist Nostr DMs by npub or hex pubkey." } },
  "wizard.nostr.allowlistTitle": { en: { default: "Nostr allowlist" } },
  "wizard.nostr.examples": { en: { default: "Examples:" } },
  "wizard.nostr.helpEnvVars": { en: { default: "Env vars supported: NOSTR_PRIVATE_KEY (default account only)." } },
  "wizard.nostr.helpPrivateKeyFormat": { en: { default: "Use a Nostr private key in nsec or 64-character hex format." } },
  "wizard.nostr.helpRelaysOptional": { en: { default: "Relay URLs are optional. Leave blank to keep the default relay set." } },
  "wizard.nostr.multipleEntries": { en: { default: "Multiple entries: comma-separated." } },
  "wizard.nostr.privateKeyEnvPrompt": { en: { default: "NOSTR_PRIVATE_KEY detected. Use env var?" } },
  "wizard.nostr.privateKeyInput": { en: { default: "Nostr private key (nsec... or hex)" } },
  "wizard.nostr.privateKeyKeep": { en: { default: "Nostr private key already configured. Keep it?" } },
  "wizard.nostr.privateKeyTitle": { en: { default: "Nostr private key" } },
  "wizard.nostr.relayUrlsKeep": { en: { default: "Relay URLs set ({value}). Keep them?" } },
  "wizard.nostr.relayUrlsPrompt": { en: { default: "Relay URLs (comma-separated, optional)" } },
  "wizard.nostr.relaysTitle": { en: { default: "Nostr relays" } },
  "wizard.nostr.relaysWsOnly": { en: { default: "Use ws:// or wss:// relay URLs." } },
  "wizard.nostr.setupTitle": { en: { default: "Nostr setup" } },
  // wizard.plugins
  "wizard.plugins.arrayPlaceholder": { en: { default: "value1, value2" } },
  "wizard.plugins.arrayPromptSuffix": { en: { default: " (comma-separated, empty to clear)" } },
  "wizard.plugins.configureBackHint": { en: { default: "Return to section menu" } },
  "wizard.plugins.configureEmpty": { en: { default: "No plugins with configurable fields found." } },
  "wizard.plugins.configureEmptyTitle": { en: { default: "Plugins" } },
  "wizard.plugins.configureFieldsTitle": { en: { default: "Plugin setup" } },
  "wizard.plugins.configurePlugin": { en: { default: "Configure {plugin}" } },
  "wizard.plugins.configureSelect": { en: { default: "Select plugin to configure" } },
  "wizard.plugins.configureSelectOnboard": { en: { default: "Configure plugins (select to set up now, or skip)" } },
  "wizard.plugins.configuredCount": { en: { default: "{configured}/{total} configured" } },
  "wizard.plugins.currentValue": { en: { default: "Keep current ({value})" } },
  "wizard.plugins.downloadFromClawHub": { en: { default: "Download from ClawHub ({spec})" } },
  "wizard.plugins.downloadFromNpm": { en: { default: "Download from npm ({spec})" } },
  "wizard.plugins.enableFailed": { en: { default: "Cannot enable {plugin}: {reason}." } },
  "wizard.plugins.fieldsCount": { en: { default: "{count} field{plural}" } },
  "wizard.plugins.installFailed": { en: { default: "Failed to install {spec}: {error}" } },
  "wizard.plugins.installFailedShort": { en: { default: "Install failed: {plugin}" } },
  "wizard.plugins.installPluginPrompt": { en: { default: "Install {plugin} plugin?" } },
  "wizard.plugins.installTimedOut": { en: { default: "Installing {spec} timed out after {duration}." } },
  "wizard.plugins.installTimedOutShort": { en: { default: "Install timed out: {plugin}" } },
  "wizard.plugins.installTitle": { en: { default: "Plugin install" } },
  "wizard.plugins.installedPlugin": { en: { default: "Installed {plugin} plugin" } },
  "wizard.plugins.installingPlugin": { en: { default: "Installing {plugin} plugin…" } },
  "wizard.plugins.noRemoteInstallSource": { en: { default: "No remote install source is available for {plugin}. Returning to selection." } },
  "wizard.plugins.officialInstall": { en: { default: "Install optional plugins" } },
  "wizard.plugins.officialSkipHint": { en: { default: "Continue without installing optional plugins" } },
  "wizard.plugins.preparingInstall": { en: { default: "Preparing" } },
  "wizard.plugins.returningToSelection": { en: { default: "Returning to selection." } },
  "wizard.plugins.sensitiveField": { en: { default: "\"{label}\" is sensitive. Set it via:\n  openclaw config set plugins.entries.{plugin}.config.{field} <value>\nor use the Web UI Settings page." } },
  "wizard.plugins.sensitiveTitle": { en: { default: "Sensitive field" } },
  "wizard.plugins.skipConfigHint": { en: { default: "Continue without configuring plugins" } },
  "wizard.plugins.useLocalPluginPath": { en: { default: "Use local plugin path" } },
  "wizard.plugins.useLocalPluginPathInstead": { en: { default: "Use local plugin path instead? ({path})" } },
  "wizard.plugins.useNpmPackageInstead": { en: { default: "Use npm package instead? ({spec})" } },
  // wizard.remote
  "wizard.remote.auth": { en: { default: "Gateway auth" } },
  "wizard.remote.bonjour": { en: { default: "Discover gateway on LAN (Bonjour)?" } },
  "wizard.remote.connectionMethod": { en: { default: "Connection method" } },
  "wizard.remote.directAccessTitle": { en: { default: "Direct remote" } },
  "wizard.remote.directDefaultsTls": { en: { default: "Direct remote access defaults to TLS." } },
  "wizard.remote.enterUrlManually": { en: { default: "Enter URL manually" } },
  "wizard.remote.fingerprintMissing": { en: { default: "not advertised (connection will not be pinned)" } },
  "wizard.remote.foundGateways": { en: { default: "Found {count} gateway(s)" } },
  "wizard.remote.gatewayPasswordStoredMessage": { en: { default: "Where is this gateway password stored?" } },
  "wizard.remote.gatewayTokenStoredMessage": { en: { default: "Where is this gateway token stored?" } },
  "wizard.remote.insecureRemoteUrl": { en: { default: "Use wss:// for remote hosts, or ws://127.0.0.1/localhost via SSH tunnel. Break-glass: OPENCLAW_ALLOW_INSECURE_PRIVATE_WS=1 for trusted private networks." } },
  "wizard.remote.loopbackSshHint": { en: { default: "If your gateway is loopback-only, choose SSH tunnel and keep ws://127.0.0.1:18789." } },
  "wizard.remote.noGatewaysFound": { en: { default: "No gateways found" } },
  "wizard.remote.passwordPrompt": { en: { default: "Gateway password" } },
  "wizard.remote.plaintextPasswordHint": { en: { default: "Stores the password directly in OpenClaw config" } },
  "wizard.remote.plaintextPasswordLabel": { en: { default: "Enter password now" } },
  "wizard.remote.plaintextTokenHint": { en: { default: "Stores the token directly in OpenClaw config" } },
  "wizard.remote.plaintextTokenLabel": { en: { default: "Enter token now" } },
  "wizard.remote.searchProgress": { en: { default: "Searching for gateways..." } },
  "wizard.remote.selectGateway": { en: { default: "Select gateway" } },
  "wizard.remote.sshTunnel": { en: { default: "SSH tunnel (loopback)" } },
  "wizard.remote.sshTunnelTitle": { en: { default: "SSH tunnel" } },
  "wizard.remote.tokenPrompt": { en: { default: "Gateway token" } },
  "wizard.remote.trustGateway": { en: { default: "Trust this gateway? Host: {host} TLS fingerprint: {fingerprint}" } },
  "wizard.remote.validWebSocketUrl": { en: { default: "URL must start with ws:// or wss://" } },
  "wizard.remote.websocketUrl": { en: { default: "Gateway WebSocket URL" } },
  // wizard.search
  "wizard.search.chooseProvider": { en: { default: "Choose a provider. Some providers need an API key, and some work key-free." } },
  "wizard.search.configureLaterHint": { en: { default: "Configure later with openclaw configure --section web" } },
  "wizard.search.configured": { en: { default: "configured" } },
  "wizard.search.docsLine": { en: { default: "Docs: {url}" } },
  "wizard.search.intro": { en: { default: "Web search lets your agent look things up online." } },
  "wizard.search.keyFree": { en: { default: "key-free" } },
  "wizard.search.noProvidersAction": { en: { default: "Enable plugins or remove deny rules, then run setup again." } },
  "wizard.search.noProvidersByPolicy": { en: { default: "No web search providers are currently available under this plugin policy." } },
  "wizard.search.providerPrompt": { en: { default: "Search provider" } },
  "wizard.search.title": { en: { default: "Web search" } },
  // wizard.security
  "wizard.security.askForHelp": { en: { default: "Ask someone experienced to help before enabling tools or exposing it to the internet." } },
  "wizard.security.baselineDmSessions": { en: { default: "Shared inboxes: isolate DM sessions (session.dmScope: per-channel-peer) and keep tool access minimal." } },
  "wizard.security.baselinePairing": { en: { default: "Pairing/allowlists + mention gating." } },
  "wizard.security.baselineSandbox": { en: { default: "Sandbox + least-privilege tools." } },
  "wizard.security.baselineSecrets": { en: { default: "Keep secrets out of the agent's reachable filesystem." } },
  "wizard.security.baselineSharedInbox": { en: { default: "Multi-user/shared inbox: split trust boundaries (separate gateway/credentials, ideally separate OS users/hosts)." } },
  "wizard.security.baselineStrongModel": { en: { default: "Use the strongest available model for any bot with tools or untrusted inboxes." } },
  "wizard.security.beta": { en: { default: "OpenClaw is a hobby project and still in beta. Expect sharp edges." } },
  "wizard.security.confirm": { en: { default: "I understand this is personal-by-default and shared/multi-user use requires lock-down. Continue?" } },
  "wizard.security.hardeningRequired": { en: { default: "If you're not comfortable with security hardening and access control, don't run OpenClaw." } },
  "wizard.security.learnMore": { en: { default: "Learn more" } },
  "wizard.security.notMultitenant": { en: { default: "OpenClaw is not a hostile multi-tenant boundary by default." } },
  "wizard.security.personalAgent": { en: { default: "By default, OpenClaw is a personal agent: one trusted operator boundary." } },
  "wizard.security.promptRisk": { en: { default: "A bad prompt can trick it into doing unsafe things." } },
  "wizard.security.recommendedBaseline": { en: { default: "Recommended baseline" } },
  "wizard.security.runRegularly": { en: { default: "Run regularly" } },
  "wizard.security.sharedAuthority": { en: { default: "If multiple users can message one tool-enabled agent, they share that delegated tool authority." } },
  "wizard.security.title": { en: { default: "Security disclaimer" } },
  "wizard.security.toolAccess": { en: { default: "This bot can read files and run actions if tools are enabled." } },
  // wizard.setup
  "wizard.setup.authChoiceRequired": { en: { default: "auth choice is required" } },
  "wizard.setup.channelsTitle": { en: { default: "Channels" } },
  "wizard.setup.configHandling": { en: { default: "Config handling" } },
  "wizard.setup.existingConfigTitle": { en: { default: "Existing config detected" } },
  "wizard.setup.flowAdvanced": { en: { default: "Manual setup" } },
  "wizard.setup.flowAdvancedHint": { en: { default: "Choose Gateway port, network exposure, Tailscale, and auth." } },
  "wizard.setup.flowQuickstart": { en: { default: "QuickStart (recommended)" } },
  "wizard.setup.flowQuickstartHint": { en: { default: "Recommended local setup. Change details later with {command}." } },
  "wizard.setup.intro": { en: { default: "OpenClaw setup" } },
  "wizard.setup.invalidConfigTitle": { en: { default: "Invalid config" } },
  "wizard.setup.keepCurrent": { en: { default: "Keep current values" } },
  "wizard.setup.localGateway": { en: { default: "Local gateway (this machine)" } },
  "wizard.setup.localGatewayMissing": { en: { default: "No gateway detected ({url})" } },
  "wizard.setup.localGatewayReachable": { en: { default: "Gateway reachable ({url})" } },
  "wizard.setup.modifyCurrent": { en: { default: "Review and update" } },
  "wizard.setup.pluginCompatibilityTitle": { en: { default: "Plugin compatibility" } },
  "wizard.setup.quickstartAuthTokenDefault": { en: { default: "Token (default)" } },
  "wizard.setup.quickstartDirectChannels": { en: { default: "Direct to chat channels." } },
  "wizard.setup.quickstartGatewayAuth": { en: { default: "Gateway auth: {auth}" } },
  "wizard.setup.quickstartGatewayBind": { en: { default: "Gateway bind: {bind}" } },
  "wizard.setup.quickstartGatewayCustomIp": { en: { default: "Gateway custom IP: {host}" } },
  "wizard.setup.quickstartGatewayPort": { en: { default: "Gateway port: {port}" } },
  "wizard.setup.quickstartKeepSettings": { en: { default: "Keeping your current gateway settings:" } },
  "wizard.setup.quickstartOnlyLocal": { en: { default: "QuickStart only supports local gateways. Switching to Manual mode." } },
  "wizard.setup.quickstartTailscaleExposure": { en: { default: "Tailscale exposure: {exposure}" } },
  "wizard.setup.quickstartTitle": { en: { default: "QuickStart" } },
  "wizard.setup.remoteConfigured": { en: { default: "Remote gateway configured." } },
  "wizard.setup.remoteGateway": { en: { default: "Remote gateway (info-only)" } },
  "wizard.setup.remoteGatewayMissing": { en: { default: "No remote URL configured yet" } },
  "wizard.setup.remoteGatewayReachable": { en: { default: "Gateway reachable ({url})" } },
  "wizard.setup.remoteGatewayUnreachable": { en: { default: "Configured but unreachable ({url})" } },
  "wizard.setup.resetBefore": { en: { default: "Reset before setup" } },
  "wizard.setup.resetConfig": { en: { default: "Config only" } },
  "wizard.setup.resetConfigCredsSessions": { en: { default: "Config + creds + sessions" } },
  "wizard.setup.resetFull": { en: { default: "Full reset (config + creds + sessions + workspace)" } },
  "wizard.setup.resetScope": { en: { default: "Reset scope" } },
  "wizard.setup.riskNotAccepted": { en: { default: "risk not accepted" } },
  "wizard.setup.searchTitle": { en: { default: "Search" } },
  "wizard.setup.secretRefProbeFailed": { en: { default: "Could not resolve {field} SecretRef for setup probe." } },
  "wizard.setup.setupMode": { en: { default: "Setup mode" } },
  "wizard.setup.skillsTitle": { en: { default: "Skills" } },
  "wizard.setup.skipChannels": { en: { default: "Skipping channel setup." } },
  "wizard.setup.skipSearch": { en: { default: "Skipping search setup." } },
  "wizard.setup.skipSkills": { en: { default: "Skipping skills setup." } },
  "wizard.setup.whatSetup": { en: { default: "What do you want to set up?" } },
  "wizard.setup.workspaceDirectory": { en: { default: "Workspace directory" } },
  // wizard.signal
  "wizard.signal.accountKeep": { en: { default: "Signal account set ({value}). Keep it?" } },
  "wizard.signal.allowFromPrompt": { en: { default: "Signal allowFrom (E.164 or uuid)" } },
  "wizard.signal.allowlistIntro": { en: { default: "Allowlist Signal DMs by sender id." } },
  "wizard.signal.allowlistTitle": { en: { default: "Signal allowlist" } },
  "wizard.signal.botNumberPrompt": { en: { default: "Signal bot number (E.164)" } },
  "wizard.signal.examples": { en: { default: "Examples:" } },
  "wizard.signal.installPrompt": { en: { default: "signal-cli not found. Install now?" } },
  "wizard.signal.multipleEntries": { en: { default: "Multiple entries: comma-separated." } },
  "wizard.signal.nextLinkDevice": { en: { default: "Link device with: signal-cli link -n \"OpenClaw\"" } },
  "wizard.signal.nextScanQr": { en: { default: "Scan QR in Signal -> Linked Devices" } },
  "wizard.signal.nextStepsTitle": { en: { default: "Signal next steps" } },
  "wizard.signal.reinstallPrompt": { en: { default: "signal-cli detected. Reinstall/update now?" } },
  // wizard.skills
  "wizard.skills.allReadyTitle": { en: { default: "All skills ready" } },
  "wizard.skills.configure": { en: { default: "Configure skills now? (recommended)" } },
  "wizard.skills.containerBrewHidden": { en: { default: "Brew-only skill installs are hidden in Linux containers because the official image does not ship Homebrew." } },
  "wizard.skills.containerBrewManual": { en: { default: "Use a custom image with Homebrew preinstalled or install those dependencies manually." } },
  "wizard.skills.containerInstallsTitle": { en: { default: "Container skill installs" } },
  "wizard.skills.docsLine": { en: { default: "Docs: https://docs.openclaw.ai/skills" } },
  "wizard.skills.enterEnv": { en: { default: "Enter {env}" } },
  "wizard.skills.homebrewCommand": { en: { default: "Show Homebrew install command?" } },
  "wizard.skills.homebrewInstallTitle": { en: { default: "Homebrew install" } },
  "wizard.skills.homebrewRecommendedTitle": { en: { default: "Homebrew recommended" } },
  "wizard.skills.installDeps": { en: { default: "Install missing skill dependencies" } },
  "wizard.skills.installFailed": { en: { default: "Install failed: {name}{code}{detail}" } },
  "wizard.skills.installed": { en: { default: "Installed {name}" } },
  "wizard.skills.installedWithWarnings": { en: { default: "Installed {name} (with warnings)" } },
  "wizard.skills.installing": { en: { default: "Installing {name}..." } },
  "wizard.skills.nodeManager": { en: { default: "Preferred node manager for skill installs" } },
  "wizard.skills.setEnv": { en: { default: "Set {env} for {name}?" } },
  "wizard.skills.skipDepsHint": { en: { default: "Continue without installing dependencies" } },
  "wizard.skills.statusTitle": { en: { default: "Skills status" } },
  // wizard.synologyChat
  "wizard.synologyChat.accessControlTitle": { en: { default: "Synology Chat access control" } },
  "wizard.synologyChat.allowedUserIdsInvalid": { en: { default: "Synology Chat user ids must be numeric." } },
  "wizard.synologyChat.allowedUserIdsPrompt": { en: { default: "Allowed Synology Chat user ids" } },
  "wizard.synologyChat.allowlistIntro": { en: { default: "Allowlist Synology Chat DMs by numeric user id." } },
  "wizard.synologyChat.allowlistTitle": { en: { default: "Synology Chat allowlist" } },
  "wizard.synologyChat.defaultPath": { en: { default: "Default path: {path}" } },
  "wizard.synologyChat.examples": { en: { default: "Examples:" } },
  "wizard.synologyChat.helpAllowedUsers": { en: { default: "4) Keep allowed user IDs handy for DM allowlisting" } },
  "wizard.synologyChat.helpIncomingWebhook": { en: { default: "1) Create an incoming webhook in Synology Chat and copy its URL" } },
  "wizard.synologyChat.helpOutgoingWebhook": { en: { default: "2) Create an outgoing webhook and copy its secret token" } },
  "wizard.synologyChat.helpPointWebhook": { en: { default: "3) Point the outgoing webhook to https://<gateway-host>{path}" } },
  "wizard.synologyChat.incomingWebhookHelpReplies": { en: { default: "This is the URL OpenClaw uses to send replies back to Chat." } },
  "wizard.synologyChat.incomingWebhookHelpUseUrl": { en: { default: "Use the incoming webhook URL from Synology Chat integrations." } },
  "wizard.synologyChat.incomingWebhookKeep": { en: { default: "Incoming webhook URL set ({value}). Keep it?" } },
  "wizard.synologyChat.incomingWebhookTitle": { en: { default: "Synology Chat incoming webhook" } },
  "wizard.synologyChat.incomingWebhookUrlPrompt": { en: { default: "Incoming webhook URL" } },
  "wizard.synologyChat.multipleEntries": { en: { default: "Multiple entries: comma-separated." } },
  "wizard.synologyChat.outgoingWebhookPathHelp": { en: { default: "Change this only if you need multiple Synology Chat webhook routes." } },
  "wizard.synologyChat.outgoingWebhookPathKeep": { en: { default: "Outgoing webhook path set ({value}). Keep it?" } },
  "wizard.synologyChat.outgoingWebhookPathPrompt": { en: { default: "Outgoing webhook path (optional)" } },
  "wizard.synologyChat.outgoingWebhookPathTitle": { en: { default: "Synology Chat outgoing webhook path" } },
  "wizard.synologyChat.setupTitle": { en: { default: "Synology Chat webhook setup" } },
  "wizard.synologyChat.tokenEnvPrompt": { en: { default: "SYNOLOGY_CHAT_TOKEN detected. Use env var?" } },
  "wizard.synologyChat.tokenInput": { en: { default: "Enter Synology Chat outgoing webhook token" } },
  "wizard.synologyChat.tokenKeep": { en: { default: "Synology Chat webhook token already configured. Keep it?" } },
  "wizard.synologyChat.webhookTokenTitle": { en: { default: "Synology Chat webhook token" } },
  // wizard.telegram
  "wizard.telegram.allowFromInvalid": { en: { default: "Telegram allowFrom requires numeric sender ids. DM your bot first, then copy from.id from logs or getUpdates." } },
  "wizard.telegram.allowFromPrompt": { en: { default: "Telegram allowFrom (numeric sender id)" } },
  "wizard.telegram.botToken": { en: { default: "Telegram bot token" } },
  "wizard.telegram.tokenEnvPrompt": { en: { default: "TELEGRAM_BOT_TOKEN detected. Use env var?" } },
  "wizard.telegram.tokenInputPrompt": { en: { default: "Enter Telegram bot token" } },
  "wizard.telegram.tokenKeepPrompt": { en: { default: "Telegram token already configured. Keep it?" } },
  "wizard.telegram.userIdTitle": { en: { default: "Telegram user id" } },
  // wizard.tlon
  "wizard.tlon.addGroupsPrompt": { en: { default: "Add group channels manually? (optional)" } },
  "wizard.tlon.autoDiscoveryPrompt": { en: { default: "Enable auto-discovery of group channels?" } },
  "wizard.tlon.dmAllowlistPrompt": { en: { default: "DM allowlist (comma-separated ship names)" } },
  "wizard.tlon.groupChannelsPrompt": { en: { default: "Group channels (comma-separated)" } },
  "wizard.tlon.helpExampleShip": { en: { default: "Example ship: ~sampel-palnet" } },
  "wizard.tlon.helpExampleUrl": { en: { default: "Example URL: https://your-ship-host" } },
  "wizard.tlon.helpNeedsUrlCode": { en: { default: "You need your Urbit ship URL and login code." } },
  "wizard.tlon.helpPrivateNetwork": { en: { default: "If your ship URL is on a private network (LAN/localhost), you must explicitly allow it during setup." } },
  "wizard.tlon.loginCodePrompt": { en: { default: "Login code" } },
  "wizard.tlon.privateNetworkPrompt": { en: { default: "Ship URL looks like a private/internal host. Allow private network access? (SSRF risk)" } },
  "wizard.tlon.restrictDmsPrompt": { en: { default: "Restrict DMs with an allowlist?" } },
  "wizard.tlon.setupTitle": { en: { default: "Tlon setup" } },
  "wizard.tlon.shipPrompt": { en: { default: "Ship name" } },
  "wizard.tlon.shipUrlPrompt": { en: { default: "Ship URL" } },
  // wizard.twitch
  "wizard.twitch.accessTokenKeep": { en: { default: "Access token already configured. Keep it?" } },
  "wizard.twitch.allowFromPrompt": { en: { default: "Twitch allowFrom (user IDs, one per line, recommended for security)" } },
  "wizard.twitch.botUsernamePrompt": { en: { default: "Twitch bot username" } },
  "wizard.twitch.channelJoinPrompt": { en: { default: "Channel to join" } },
  "wizard.twitch.clientIdPrompt": { en: { default: "Twitch Client ID" } },
  "wizard.twitch.clientSecretPrompt": { en: { default: "Twitch Client Secret (for token refresh)" } },
  "wizard.twitch.envPrompt": { en: { default: "Twitch env var OPENCLAW_TWITCH_ACCESS_TOKEN detected. Use env token?" } },
  "wizard.twitch.helpCopyToken": { en: { default: "3. Copy the token (starts with 'oauth:') and Client ID" } },
  "wizard.twitch.helpCreateApp": { en: { default: "1. Create a Twitch application at https://dev.twitch.tv/console" } },
  "wizard.twitch.helpEnvVars": { en: { default: "Env vars supported: OPENCLAW_TWITCH_ACCESS_TOKEN" } },
  "wizard.twitch.helpGenerateToken": { en: { default: "2. Generate a token with scopes: chat:read and chat:write" } },
  "wizard.twitch.helpRequiresBot": { en: { default: "Twitch requires a bot account with OAuth token." } },
  "wizard.twitch.helpTokenTools": { en: { default: "   Use https://twitchtokengenerator.com/ or https://twitchapps.com/tmi/" } },
  "wizard.twitch.oauthTokenPrompt": { en: { default: "Twitch OAuth token (oauth:...)" } },
  "wizard.twitch.refreshTokenInputPrompt": { en: { default: "Twitch Refresh Token" } },
  "wizard.twitch.refreshTokenPrompt": { en: { default: "Enable automatic token refresh (requires client secret and refresh token)?" } },
  "wizard.twitch.setupTitle": { en: { default: "Twitch setup" } },
  // wizard.zalo
  "wizard.zalo.botToken": { en: { default: "bot token" } },
  "wizard.zalo.tokenEnvPrompt": { en: { default: "ZALO_BOT_TOKEN detected. Use env var?" } },
  "wizard.zalo.tokenInput": { en: { default: "Enter Zalo bot token" } },
  "wizard.zalo.tokenKeep": { en: { default: "Zalo token already configured. Keep it?" } },
  "wizard.zalo.webhookModePrompt": { en: { default: "Use webhook mode for Zalo?" } },
  "wizard.zalo.webhookPathPrompt": { en: { default: "Webhook path (optional)" } },
  "wizard.zalo.webhookSecret": { en: { default: "webhook secret" } },
  "wizard.zalo.webhookSecretInput": { en: { default: "Webhook secret (8-256 chars)" } },
  "wizard.zalo.webhookSecretKeep": { en: { default: "Zalo webhook secret already configured. Keep it?" } },
  "wizard.zalo.webhookSecretLength": { en: { default: "Webhook secret must be between 8 and 256 characters." } },
  "wizard.zalo.webhookTitle": { en: { default: "Zalo webhook" } },
  "wizard.zalo.webhookUrlPrompt": { en: { default: "Webhook URL (https://...) " } },
  // wizard.zalouser
  "wizard.zalouser.allowFromPlaceholder": { en: { default: "Alice, 123456789, or leave empty to configure later" } },
  "wizard.zalouser.allowFromPrompt": { en: { default: "Zalouser allowFrom (name or user id)" } },
  "wizard.zalouser.allowlistTitle": { en: { default: "Zalo Personal allowlist" } },
  "wizard.zalouser.couldNotResolve": { en: { default: "Could not resolve: {entries}. Use numeric user ids or exact friend names." } },
  "wizard.zalouser.directChatsBlocked": { en: { default: "Direct chats will stay blocked until you add people later." } },
  "wizard.zalouser.dmAccessTitle": { en: { default: "Zalo Personal DM access" } },
  "wizard.zalouser.dmHelpAllowlist": { en: { default: "- allowlist: only listed people can DM" } },
  "wizard.zalouser.dmHelpAllowlistEmpty": { en: { default: "If you choose allowlist now, you can leave it empty and add people later." } },
  "wizard.zalouser.dmHelpDisabled": { en: { default: "- disabled: ignore DMs" } },
  "wizard.zalouser.dmHelpOpen": { en: { default: "- open: anyone can DM" } },
  "wizard.zalouser.dmHelpPairing": { en: { default: "- pairing (default): unknown people get a pairing code" } },
  "wizard.zalouser.dmHelpSeparate": { en: { default: "Direct chats are configured separately from group chats." } },
  "wizard.zalouser.dmPolicyPrompt": { en: { default: "Zalo Personal DM policy" } },
  "wizard.zalouser.groupChatsBlocked": { en: { default: "Group chats will stay blocked until you add groups later." } },
  "wizard.zalouser.groupLookupFailed": { en: { default: "Group lookup failed; keeping entries as typed. {error}" } },
  "wizard.zalouser.groupMentionRequirement": { en: { default: "Mention requirement stays on by default for groups you allow later." } },
  "wizard.zalouser.groupsLookupTip": { en: { default: "Tip: use `{command}` after onboarding to find group IDs." } },
  "wizard.zalouser.groupsPlaceholder": { en: { default: "Family, Work, 123456789, or leave empty for now" } },
  "wizard.zalouser.groupsTitle": { en: { default: "Zalo groups" } },
  "wizard.zalouser.helpQrLogin": { en: { default: "Zalo Personal Account login via QR code." } },
  "wizard.zalouser.helpZcaJs": { en: { default: "This plugin uses zca-js directly (no external CLI dependency)." } },
  "wizard.zalouser.keepSessionPrompt": { en: { default: "Zalo Personal already logged in. Keep session?" } },
  "wizard.zalouser.loginPendingTitle": { en: { default: "Login pending" } },
  "wizard.zalouser.loginQrPrompt": { en: { default: "Login via QR code now?" } },
  "wizard.zalouser.noDmAllowlist": { en: { default: "No DM allowlist entries added yet." } },
  "wizard.zalouser.noGroupAllowlist": { en: { default: "No group allowlist entries added yet." } },
  "wizard.zalouser.peersLookupTip": { en: { default: "Tip: use `{command}` to look up people after onboarding." } },
  "wizard.zalouser.qrImageSaved": { en: { default: "QR image saved to: {path}" } },
  "wizard.zalouser.qrImageWriteFailed": { en: { default: "Could not write QR image file; use gateway web login UI instead." } },
  "wizard.zalouser.qrLoginTitle": { en: { default: "QR Login" } },
  "wizard.zalouser.qrScannedPrompt": { en: { default: "Did you scan and approve the QR on your phone?" } },
  "wizard.zalouser.scanApproveContinue": { en: { default: "Scan + approve on phone, then continue." } },
  "wizard.zalouser.setupTitle": { en: { default: "Zalo Personal Setup" } },

  // ─── Critical-Memory-Review (gemeinsamer UX-Vertrag) ─────────────────────
  "critical.headline": {
    de: { default: "🧠 PLUR1BUS hat eine Erinnerung als möglicherweise besonders wichtig erkannt." },
    en: { default: "🧠 PLUR1BUS recognized a memory as possibly especially important." },
  },
  "critical.reason": {
    de: { default: "Grund: {{reason}}" },
    en: { default: "Reason: {{reason}}" },
  },
  "critical.source": {
    de: { default: "Quelle: {{source}}" },
    en: { default: "Source: {{source}}" },
  },
  "critical.question": {
    de: { default: "Soll diese Erinnerung besonders hervorgehoben werden?" },
    en: { default: "Should this memory be especially highlighted?" },
  },
  "critical.accept_command": {
    de: { default: "Bestätigen: {{command}}" },
    en: { default: "Confirm: {{command}}" },
  },
  "critical.reject_command": {
    de: { default: "Nicht hervorheben: {{command}}" },
    en: { default: "Don't highlight: {{command}}" },
  },
  "critical.edit_command": {
    de: { default: "Korrigieren: {{command}}" },
    en: { default: "Correct: {{command}}" },
  },
  "critical.reject_hint": {
    de: { default: "„Nicht hervorheben“ löscht die Erinnerung nicht, sondern verwirft nur die besondere Kennzeichnung." },
    en: { default: "“Don't highlight” does not delete the memory; it only dismisses the special marking." },
  },
  "critical.accepted": {
    de: { default: "✅ Die Erinnerung wird nun besonders hervorgehoben." },
    en: { default: "✅ The memory is now especially highlighted." },
  },
  "critical.rejected": {
    de: { default: "Die Erinnerung wird nicht besonders hervorgehoben. Sie bleibt gespeichert." },
    en: { default: "The memory will not be especially highlighted. It remains stored." },
  },
  "critical.not_found": {
    de: { default: "Ich finde keine ausstehende PLUR1BUS-Prüfung mit der Referenz {{ref}}." },
    en: { default: "I can't find a pending PLUR1BUS review with the reference {{ref}}." },
  },
  "critical.ambiguous": {
    de: { default: "Die Referenz {{ref}} ist nicht eindeutig. Bitte verwende {{suggestions}}." },
    en: { default: "The reference {{ref}} is not unique. Please use {{suggestions}}." },
  },
  "critical.or": {
    de: { default: " oder " },
    en: { default: " or " },
  },
  "critical.edit_description": {
    de: { default: "<Beschreibung>" },
    en: { default: "<description>" },
  },
  "critical.edit_text": {
    de: { default: "<korrigierter Text>" },
    en: { default: "<corrected text>" },
  },
  "critical.invalid_ref": {
    de: { default: "Ungültige Referenz. Bitte verwende die angezeigte Kurzreferenz." },
    en: { default: "Invalid reference. Please use the displayed short reference." },
  },
  "critical.list_headline": {
    de: { default: "Ausstehende PLUR1BUS-Prüfungen:" },
    en: { default: "Pending PLUR1BUS reviews:" },
  },
  "critical.list_empty": {
    de: { default: "Keine ausstehenden PLUR1BUS-Prüfungen." },
    en: { default: "No pending PLUR1BUS reviews." },
  },
  "critical.list_item": {
    de: { default: "{{index}}. [{{ref}}] {{type}}" },
    en: { default: "{{index}}. [{{ref}}] {{type}}" },
  },
  "critical.edit_hint": {
    de: { default: "✏️ Um diese Erinnerung zu korrigieren, verwende: {{command}}" },
    en: { default: "✏️ To correct this memory, use: {{command}}" },
  },
  "critical.usage": {
    de: { default: "Bis zur Prüfung bleibt die Karte vom automatischen Abruf ausgeschlossen. Mit accept gibst du sie als kritisch frei, mit reject als normale Notiz.\n/plur1bus critical [show <ref> | accept <ref>… | accept all | reject <ref>… | reject all | edit <ref>]" },
    en: { default: "Pending cards stay out of automatic recall. Accept releases a critical card. Reject releases it as a regular note.\n/plur1bus critical [show <ref> | accept <ref>… | accept all | reject <ref>… | reject all | edit <ref>]" },
  },
  "review.effect_duplicates": {
    de: { default: "Duplikate: {{count}}" },
    en: { default: "Duplicates: {{count}}" },
  },
  "review.effect_recovered": {
    de: { default: "Wiederaufgenommen: {{count}}" },
    en: { default: "Recovered: {{count}}" },
  },
  "review.effect_hygiene": {
    de: { default: "Pflegeeinträge: {{count}}" },
    en: { default: "Hygiene items: {{count}}" },
  },
  "review.quick_saved_one": {
    de: { default: "✅ 1 Eintrag gespeichert" },
    en: { default: "✅ 1 entry saved" },
  },
  "review.quick_saved_other": {
    de: { default: "✅ {{count}} Einträge gespeichert" },
    en: { default: "✅ {{count}} entries saved" },
  },
  "review.quick_approved_one": {
    de: { default: "⏳ 1 genehmigte Aktion wartet auf Ausführung." },
    en: { default: "⏳ 1 approved action is waiting to run." },
  },
  "review.quick_approved_other": {
    de: { default: "⏳ {{count}} genehmigte Aktionen warten auf Ausführung." },
    en: { default: "⏳ {{count}} approved actions are waiting to run." },
  },
  "review.quick_blocked_one": {
    de: { default: "⚠️ 1 Eintrag blockiert" },
    en: { default: "⚠️ 1 entry blocked" },
  },
  "review.quick_blocked_other": {
    de: { default: "⚠️ {{count}} Einträge blockiert" },
    en: { default: "⚠️ {{count}} entries blocked" },
  },
  "review.eveningFailure": {
    de: { default: "Die Abendprüfung konnte nicht alles speichern. Deine Erinnerungen sind davon nicht betroffen. Einzelheiten: /plur1bus obsidian doctor" },
    en: { default: "The evening review could not save everything. Your memories are not affected. Details: /plur1bus obsidian doctor" },
  },
  "review.eveningDecisions_one": {
    de: { default: "Heute ist noch 1 Vorschlag offen. Ansehen und entscheiden: /plur1bus review show" },
    en: { default: "1 proposal from today is still open. View and decide: /plur1bus review show" },
  },
  "review.eveningDecisions_other": {
    de: { default: "Heute sind noch {{count}} Vorschläge offen. Ansehen und entscheiden: /plur1bus review show" },
    en: { default: "{{count}} proposals from today are still open. View and decide: /plur1bus review show" },
  },
  "review.eveningConflictFiles": {
    de: { default: "Welche Dateien PLUR1BUS nicht mehr aktualisiert, zeigt /plur1bus obsidian doctor." },
    en: { default: "/plur1bus obsidian doctor lists the files PLUR1BUS no longer updates." },
  },
  "review.rootMissing": {
    de: { default: "Der Review-Ordner fehlt oder wurde noch nicht angelegt." },
    en: { default: "The review folder is missing or has not been created yet." },
  },
  "review.bundleFieldMissing": {
    de: { default: "Das Feld {{field}} fehlt." },
    en: { default: "Missing {{field}}" },
  },
  "review.oldDecision": {
    de: { default: "Eine Entscheidung steht seit mehr als {{days}} Tagen aus." },
    en: { default: "A decision has been pending for more than {{days}} days." },
  },
  "review.duplicateId": {
    de: { default: "Mehrere Dateien verwenden dieselbe Datensatz-ID." },
    en: { default: "Multiple files share a record ID." },
  },
  "review.authorityBlock": {
    de: { default: "Die Notiz soll Obsidian zur maßgeblichen Quelle machen. Die Übernahme ist blockiert." },
    en: { default: "The note would make Obsidian authoritative. Import blocked." },
  },
  "review.configDisabled": {
    de: { default: "Die Review ist in der Konfiguration ausgeschaltet." },
    en: { default: "Review is disabled in the configuration." },
  },
  "review.noBundle": {
    de: { default: "Noch kein Review-Paket vorhanden. Starte /plur1bus morning." },
    en: { default: "No review bundle found. Run /plur1bus morning first." },
  },
  "review.decision": {
    de: { default: "Paket {{id}} · Auswahl {{selector}}\nGeändert: {{count}}" },
    en: { default: "Bundle {{id}} · Selection {{selector}}\nChanged: {{count}}" },
  },
  "review.checkSelection": {
    de: { default: "Freigegeben. Bitte prüfe die Auswahl vor der Übernahme im Paket." },
    en: { default: "Approved. Check the selection in the bundle before applying." },
  },
  "review.approvedSelection": {
    de: { default: "Freigegeben. Jetzt ausführen" },
    en: { default: "Approved. Apply now" },
  },
  "review.noChange": {
    de: { default: "Keine Entscheidung geändert." },
    en: { default: "No decisions changed." },
  },
  "review.alreadyStored": {
    de: { default: "Bereits gespeichert: {{count}}. Die Entscheidung konnte die Speicherung nicht rückgängig machen." },
    en: { default: "Already stored: {{count}}. This decision could not undo the write." },
  },
  "review.mergePending": {
    de: { default: "Paket {{bundleId}} · {{id}} · Das Original wurde geändert. Lehne den Eintrag einzeln ab, um beide Fassungen zu behalten." },
    en: { default: "Bundle {{bundleId}} · {{id}} · The original changed (stale merge candidate). Reject this item individually to keep both versions." },
  },
  "review.mergeOriginalChanged": {
    de: { default: "Konflikt beim Zusammenführen. Das Original wurde geändert." },
    en: { default: "Merge conflict. The original has changed." },
  },
  "review.partial_blocked": {
    de: { default: "Blockierte Einträge: {{ids}}" },
    en: { default: "Blocked items: {{ids}}" },
  },
  "review.partial_completed": {
    de: { default: "Abgeschlossen: {{ids}}" },
    en: { default: "Completed: {{ids}}" },
  },
  "review.partial_failed": {
    de: { default: "Übernahme fehlgeschlagen oder unbestätigt: {{ids}}" },
    en: { default: "Failed or unconfirmed: {{ids}}" },
  },
  "review.partial_remaining": {
    de: { default: "Noch nicht bearbeitet: {{ids}}" },
    en: { default: "Not attempted: {{ids}}" },
  },
  "review.mergeConflict": {
    de: { default: "Konflikt beim Zusammenführen. Beide Fassungen bleiben erhalten." },
    en: { default: "Merge conflict. Both versions have been kept." },
  },
  "review.rejectDone": {
    de: { default: "Auswahl verworfen." },
    en: { default: "Selection rejected." },
  },
  "review.snoozeHere": {
    de: { default: "Die Zurückstellung gilt nur für dieses Paket." },
    en: { default: "Snoozed in this bundle only." },
  },
  "review.snoozeUntil": {
    de: { default: "Zurückgestellt bis {{until}}." },
    en: { default: "Snoozed until {{until}}." },
  },
  "review.resultTitle": {
    de: { default: "Paket {{id}}" },
    en: { default: "Bundle {{id}}" },
  },
  "review.written": {
    de: { default: "Übernommen: {{count}}" },
    en: { default: "Applied: {{count}}" },
  },
  "review.blockedCount": {
    de: { default: "Blockiert: {{count}}" },
    en: { default: "Blocked: {{count}}" },
  },
  "review.effects": {
    de: { default: "Ins Gedächtnis geschrieben: {{memories}}\nWissensupdates: {{knowledge}}\nAufgaben: {{tasks}}\nDuplikate: {{duplicates}}\nWiederaufgenommen: {{recovered}}\nPflegeeinträge: {{hygiene}}" },
    en: { default: "Memory DB writes: {{memories}}\nKnowledge updates: {{knowledge}}\nTask/proposal files: {{tasks}}\nDuplicates: {{duplicates}}\nRecovered: {{recovered}}\nReview-only hygiene items: {{hygiene}}" },
  },
  "review.origin": {
    de: { default: "Arbeitsbereich: {{workspace}} · Agent: {{agent}}" },
    en: { default: "Workspace: {{workspace}} · Agent: {{agent}}" },
  },
  "review.openHygiene": {
    de: { default: "Offene Pflegehinweise: {{count}}" },
    en: { default: "Pending maintenance items: {{count}}" },
  },
  "review.proposedBy": {
    de: { default: "Verarbeitete Vorschläge von {{agents}}" },
    en: { default: "Proposed by: {{agents}}" },
  },
  "review.knowledgeBlock": {
    de: { default: "Direktes Überschreiben von KNOWLEDGE.md ist gesperrt." },
    en: { default: "Direct KNOWLEDGE.md overwrite attempt." },
  },
  "review.databaseBlock": {
    de: { default: "Direkte Änderungen an LanceDB sind gesperrt." },
    en: { default: "Direct LanceDB mutation attempt; use PLUR1BUS routines only." },
  },
  "review.privateBlock": {
    de: { default: "Die Übernahme privater Inhalte in den Arbeitsbereich erfordert eine ausdrückliche Freigabe." },
    en: { default: "agent_private to workspace_shared requires explicit approved promotion." },
  },
  "review.globalBlock": {
    de: { default: "Die globale Übernahme aus dem Arbeitsbereich erfordert eine ausdrückliche Freigabe." },
    en: { default: "workspace_shared to global_user requires explicit policy/user approval." },
  },
  "review.assistantBlock": {
    de: { default: "Eine Aussage des Assistenten allein genügt nicht als Beleg für eine vertrauenswürdige oder globale Erinnerung." },
    en: { default: "Assistant-only assertion cannot become trusted/global memory." },
  },
  "review.conflictWarning": {
    de: { default: "Für dieses Ziel besteht bereits ein Konflikt." },
    en: { default: "Target already has an open conflict." },
  },
  "review.trustBlock": {
    de: { default: "Die Quelle ist für die gewünschte Änderung nicht ausreichend vertrauenswürdig." },
    en: { default: "Source trust is weaker than requested mutation." },
  },
  "review.balance": {
    de: { default: "Vorschläge insgesamt: {{total}}\nVerarbeitet: {{processed}}\nOffen: {{pending}}\nSicherheitsblockaden: {{safety}}\nFehlgeschlagen: {{failed}}\nFreigegeben und ausstehend: {{approved}}\nManuell abgelehnt: {{rejected}}\nZurückgestellt: {{snoozed}}\nAutomatisch abgelehnt: {{automatic}}\nVerfallene Freigaben: {{expired}}" },
    en: { default: "Total items: {{total}}\nMarked applied: {{processed}}\nStill pending: {{pending}}\nSafety blocks: {{safety}}\nItems with status blocked/stale/invalid: {{failed}}\nApproved but not applied: {{approved}}\nRejected: {{rejected}}\nSnoozed: {{snoozed}}\nAutomatically rejected: {{automatic}}\nExpired approvals: {{expired}}" },
  },
  "review.failureGroup": {
    de: { default: "Fehlgeschlagene Einträge" },
    en: { default: "Failed items" },
  },
  "review.approvedGroup": {
    de: { default: "Wartende Freigaben" },
    en: { default: "Awaiting execution" },
  },
  "review.pendingGroup": {
    de: { default: "Offene Vorschläge" },
    en: { default: "Still open" },
  },
  "review.safetyGroup": {
    de: { default: "Sicherheitsblockaden" },
    en: { default: "Safety blocks" },
  },
  "review.examples": {
    de: { default: "Geschrieben" },
    en: { default: "Written" },
  },
  "review.nextPage": {
    de: { default: "Weitere Einträge" },
    en: { default: "More items" },
  },
  "review.sourceExcluded": {
    de: { default: "Die Quelle erfüllt die aktuellen Importregeln nicht." },
    en: { default: "The source does not meet the current import rules." },
  },
  "review.sourceMissing": {
    de: { default: "Die Quelldatei ist nicht lesbar oder fehlt." },
    en: { default: "The source file is missing or unreadable." },
  },
  "review.sourceChanged": {
    de: { default: "Die Quelldatei wurde geändert." },
    en: { default: "source hash mismatch" },
  },
  "review.tasksRenewed": {
    de: { default: "Neue Aufgaben zur Einzelfreigabe: {{count}}." },
    en: { default: "New tasks requiring individual approval: {{count}}." },
  },
  "review.tasksStale": {
    de: { default: "Veraltete Aufgaben: {{count}}. Die ursprüngliche Aufgabe ließ sich in der Quelle nicht bestätigen." },
    en: { default: "Stale tasks: {{count}}. The original task could not be verified against its source." },
  },
  "review.renewalPending": {
    de: { default: "Weitere Aufgaben stehen aus. Setze die Prüfung mit der jeweiligen ID fort." },
    en: { default: "More tasks are pending. Continue the review with each listed ID." },
  },
  "review.taskConflict": {
    de: { default: "Aufgabenbeleg unklar. Prüfe die Aufgabe im Vault. Mit diesem Befehl behältst du die Datei und verwirfst weitere Übernahmeversuche." },
    en: { default: "Unresolved task receipt. Check the task in the vault. This command keeps the file and cancels further attempts." },
  },
  "review.taskChanged": {
    de: { default: "Der verwaltete Block wurde geändert." },
    en: { default: "Managed block changed." },
  },
  "review.staleBundle": {
    de: { default: "Die Frist von {{days}} Tagen ist erreicht." },
    en: { default: "The {{days}}-day deadline has been reached." },
  },
  "review.noteAction": {
    de: { default: "Prüfe die Zusammenfassung vor der Übernahme." },
    en: { default: "Review the summary before applying it." },
  },
  "review.noteReason": {
    de: { default: "Diese Notiz ist ein Vorschlag für das Gedächtnis." },
    en: { default: "This note is a memory candidate." },
  },
  "review.taskAction": {
    de: { default: "Die geprüfte Aufgabe zur Aufgabenliste hinzufügen." },
    en: { default: "Add the reviewed task to the task list." },
  },
  "review.unsafeNote": {
    de: { default: "Die Notiz enthält anweisungsähnlichen Text. Prüfe die Zusammenfassung sorgfältig." },
    en: { default: "The note contains instruction-like text. Check the summary carefully." },
  },
  "review.broad": {
    de: { default: "Die vorgeschlagene Änderung betrifft einen zu großen Bereich." },
    en: { default: "The proposed mutation is broad; risk label or target scope is unsafe." },
  },
  "review.noEvidence": {
    de: { default: "Dem Vorschlag fehlt ein Beleg." },
    en: { default: "Proposal lacks user/tool evidence." },
  },
  "review.untrusted": {
    de: { default: "Die Notiz muss vor der Übernahme geprüft werden." },
    en: { default: "Review the untrusted note before applying it." },
  },
  "review.noSummary": {
    de: { default: "Keine sichere Zusammenfassung verfügbar." },
    en: { default: "No safe source summary available for promotion." },
  },
  "review.cardTitle": {
    de: { default: "Vorschlag" },
    en: { default: "Proposal" },
  },
  "review.cardSource": {
    de: { default: "Quelle" },
    en: { default: "Source" },
  },
  "review.help": {
    de: { default: "PLUR1BUS · Review-Befehle\n/plur1bus morning — Vorschläge vorbereiten\n/plur1bus evening — Abendprüfung starten\n/plur1bus review show [Paket-ID] — Vorschläge und Eintrags-IDs anzeigen\n/plur1bus review explain [Paket-ID] [Seite] — Ergebnisse und Gründe\n/plur1bus review explain <Paket-ID> task <Eintrags-ID> [Seite] — ganze Aufgabe\n/plur1bus review backlog — offene Pakete\n/plur1bus review refresh <Paket-ID> — Vault-Anzeige erneut schreiben\n/plur1bus review approve <Paket-ID> low-risk\n/plur1bus review reject <Paket-ID> all\n/plur1bus review approve <Paket-ID> --items <Eintrags-ID>\n/plur1bus review reject <Paket-ID> --items <Eintrags-ID>\n/plur1bus review snooze <Paket-ID> --items <Eintrags-ID> [--until YYYY-MM-DD]\n/plur1bus review apply <Paket-ID> [--items ID1,ID2]\n/plur1bus review quickapply [Paket-ID] [--items ID1,ID2]\nOhne Paket-ID gilt das jüngste Paket, auch nach Abschluss. approve gibt frei, apply führt aus. quickapply führt zulässige Vorschläge mit niedrigem Risiko direkt aus. Höhere Risiken erfordern eine einzelne ID. Ohne künftigen Termin gilt snooze nur im Paket.\n/plur1bus help advanced" },
    en: { default: "PLUR1BUS review commands\n/plur1bus morning — prepare proposals\n/plur1bus evening — run evening checks\n/plur1bus review show [bundle-id] — proposals and item IDs\n/plur1bus review explain [bundle-id] [page] — results and reasons\n/plur1bus review explain <bundle-id> task <item-id> [page] — full task\n/plur1bus review backlog — open bundles\n/plur1bus review refresh <bundle-id> — retry the vault display\n/plur1bus review approve <bundle-id> low-risk\n/plur1bus review reject <bundle-id> all\n/plur1bus review approve <bundle-id> --items <item-id>\n/plur1bus review reject <bundle-id> --items <item-id>\n/plur1bus review snooze <bundle-id> --items <item-id> [--until YYYY-MM-DD]\n/plur1bus review apply <bundle-id> [--items ID1,ID2]\n/plur1bus review quickapply [bundle-id] [--items ID1,ID2]\nWithout a bundle ID the latest bundle is selected even if closed. approve records approval, apply runs it. quickapply processes eligible low-risk items. Higher risks require a single ID. Without a future date snooze applies only to this bundle.\n/plur1bus help advanced" },
  },
  "review.quick_details": {
    de: { default: "→ /plur1bus review show{{suffix}} für Details" },
    en: { default: "→ /plur1bus review show{{suffix}} for details" },
  },
  "review.bundleExpired": {
    de: { default: "Dieses Review-Bundle ist verfallen. Bitte öffne die neueste Review." },
    en: { default: "This review bundle has expired. Please open the latest review." },
  },
  "review.bundleClosed": {
    de: { default: "Dieses Review-Bundle ist abgeschlossen. Bitte öffne die neueste Review." },
    en: { default: "This review bundle is closed. Please open the latest review." },
  },
  "review.bundleNotFound": {
    de: { default: "Review-Paket {{id}} nicht gefunden." },
    en: { default: "Review bundle {{id}} not found." },
  },
  "review.newTaskApprovalRequired": {
    de: { default: "Neue Einzelfreigabe der Aufgabe erforderlich." },
    en: { default: "New task approval required." },
  },
  "review.noVerifiedTaskSource": {
    de: { default: "Keine geprüfte Aufgabenquelle gefunden." },
    en: { default: "No verified task source." },
  },
  "review.taskRenewalPending": {
    de: { default: "Weitere Aufgaben stehen zur Erneuerung aus." },
    en: { default: "Task renewal pending." },
  },
  "review.sourcePathMissing": {
    de: { default: "Quelldatei fehlt: {{path}}." },
    en: { default: "Source path missing: {{path}}." },
  },
  "review.targetPathMissing": {
    de: { default: "Zieldatei fehlt: {{path}}." },
    en: { default: "Target path missing: {{path}}." },
  },
  "review.targetChanged": {
    de: { default: "Die Zieldatei wurde geändert." },
    en: { default: "Target file changed." },
  },
  "review.individualApprovalRequired": {
    de: { default: "Einzelfreigabe erforderlich." },
    en: { default: "Individual approval required." },
  },
  "review.taskReceiptConflict": {
    de: { default: "Aufgabenbeleg unklar – bitte Aufgabendatei prüfen." },
    en: { default: "Task receipt conflict — check the task file." },
  },
  "review.taskFileChanged": {
    de: { default: "Die Aufgabendatei wurde während des Schreibens geändert." },
    en: { default: "Task file changed during write." },
  },
  "review.symlinkBlocked": {
    de: { default: "Symlink im Vault blockiert." },
    en: { default: "Symlink inside vault blocked." },
  },
  "review.targetNotFile": {
    de: { default: "Zielpfad ist keine reguläre Datei." },
    en: { default: "Target path is not a regular file." },
  },
  "review.taskNoLongerVisible": {
    de: { default: "Die Aufgabe ist in der Quelldatei nicht mehr sichtbar." },
    en: { default: "Task is no longer visible in the source file." },
  },
  "review.preconditionFailed": {
    de: { default: "Vorbedingung nicht mehr erfüllt." },
    en: { default: "Precondition failed." },
  },
  "review.memoryStoreUnavailable": {
    de: { default: "Speicher-Rückruf in dieser Laufzeit nicht verfügbar." },
    en: { default: "Memory store callback unavailable in this runtime." },
  },
  "review.knowledgeUpdateUnavailable": {
    de: { default: "Wissens-Update-Rückruf in dieser Laufzeit nicht verfügbar." },
    en: { default: "Knowledge update callback unavailable in this runtime." },
  },
  "review.invalidTaskOrWriteDisabled": {
    de: { default: "Ungültige Aufgabe oder Vault-Schreibvorgänge deaktiviert." },
    en: { default: "Invalid task or vault writes disabled." },
  },
  "review.revalidationFailed": {
    de: { default: "Erneute Prüfung fehlgeschlagen." },
    en: { default: "Revalidation failed." },
  },
  "review.invalidApprovalPayload": {
    de: { default: "Die freigegebene Nutzlast ist ungültig oder weicht ab." },
    en: { default: "Approved payload is invalid or drifted." },
  },
  "review.summaryChanged": {
    de: { default: "Zusammenfassung geändert; bitte die neue Fassung einzeln freigeben." },
    en: { default: "Summary changed; approve the updated visible summary individually." },
  },
  "review.candidateNotPending": {
    de: { default: "Der Erinnerungskandidat steht nicht mehr zur Prüfung offen." },
    en: { default: "MemoryCandidate is no longer pending." },
  },
  "review.maintenanceBlock": {
    de: { default: "Die Wartungsprüfung blockiert diesen Eintrag." },
    en: { default: "Maintenance review blocks this item." },
  },
  "review.adversarialBlock": {
    de: { default: "Die Sicherheitsprüfung blockiert diesen Eintrag." },
    en: { default: "Adversarial review blocks this item." },
  },
  "review.type_note_import_candidate": {
    de: { default: "Notizimport" },
    en: { default: "Note import" },
  },
  "review.type_memory_promotion": {
    de: { default: "Erinnerungsvorschlag" },
    en: { default: "Memory proposal" },
  },
  "review.type_memory_demotion": {
    de: { default: "Herabstufung" },
    en: { default: "Memory demotion" },
  },
  "review.type_tombstone": {
    de: { default: "Löschvermerk" },
    en: { default: "Tombstone" },
  },
  "review.type_task_suggestion": {
    de: { default: "Aufgabe" },
    en: { default: "Task" },
  },
  "review.type_knowledge_update": {
    de: { default: "Wissensupdate" },
    en: { default: "Knowledge update" },
  },
  "review.type_conflict_resolution": {
    de: { default: "Konfliktlösung" },
    en: { default: "Conflict resolution" },
  },
  "review.type_stale_review": {
    de: { default: "Veralteter Eintrag" },
    en: { default: "Stale item" },
  },
  "review.type_project_hub_update": {
    de: { default: "Projekt-Hub" },
    en: { default: "Project hub" },
  },
  "review.type_vault_hygiene": {
    de: { default: "Pflegehinweis" },
    en: { default: "Vault hygiene" },
  },
  "review.category_fact": {
    de: { default: "Fakt" },
    en: { default: "Fact" },
  },
  "review.category_decision": {
    de: { default: "Entscheidung" },
    en: { default: "Decision" },
  },
  "review.category_preference": {
    de: { default: "Vorliebe" },
    en: { default: "Preference" },
  },
  "review.category_entity": {
    de: { default: "Entität" },
    en: { default: "Entity" },
  },
  "review.category_knowledge": {
    de: { default: "Wissen" },
    en: { default: "Knowledge" },
  },
  "review.category_episode": {
    de: { default: "Episode" },
    en: { default: "Episode" },
  },
  "review.category_other": {
    de: { default: "Sonstiges" },
    en: { default: "Other" },
  },
  "review.scope_agent_private": {
    de: { default: "Privat (Agent)" },
    en: { default: "Agent-private" },
  },
  "review.scope_workspace": {
    de: { default: "Arbeitsbereich" },
    en: { default: "Workspace" },
  },
  "review.scope_user": {
    de: { default: "Nutzerweit" },
    en: { default: "User-wide" },
  },
  "review.closedNotice": {
    de: { default: "Dieses Review-Paket ist abgeschlossen. Es gibt keine offenen Vorschläge." },
    en: { default: "This review bundle is closed. No proposals remain open." },
  },
  "review.expiredNotice": {
    de: { default: "Dieses Review-Paket ist abgelaufen und damit abgeschlossen. Es gibt keine offenen Vorschläge." },
    en: { default: "This review bundle has expired and is closed. No proposals remain open." },
  },
  "review.quick_empty": {
    de: { default: "✅ Nichts zu tun — keine freigegebenen Einträge." },
    en: { default: "✅ Nothing to do — no approved entries." },
  },
  "review.morningLow": {
    de: { default: "✅ Niedriges Risiko übernehmen" },
    en: { default: "✅ Apply low-risk proposals" },
  },
  "review.morningChoice": {
    de: { default: "Vorschläge mit niedrigem Risiko übernehmen? Mit Nein siehst du die Vorschläge einzeln durch." },
    en: { default: "Apply low-risk proposals? Choose No to review them individually." },
  },
  "review.morningIndividual": {
    de: { default: "Vorschläge einzeln durchsehen? Mit Nein beendest du die Ansicht ohne Änderung." },
    en: { default: "Review proposals individually? Choose No to close this view without making changes." },
  },
  "review.morningStale": {
    de: { default: "Diese Karte ist nicht mehr aktuell, siehe neueste Review." },
    en: { default: "This card is out of date. See the latest review." },
  },
  "review.morningDeliveryFailed": {
    de: { default: "Die nächste Karte konnte nicht zugestellt werden. Öffne das Paket mit /plur1bus review show {{bundleId}}" },
    en: { default: "The next card could not be delivered. Open the bundle with /plur1bus review show {{bundleId}}" },
  },
  "review.backlogUnavailable": {
    de: { default: "Der Rückstand ist derzeit nicht verfügbar." },
    en: { default: "The backlog is currently unavailable." },
  },
  "review.displayFailed": {
    de: { default: "Paket gespeichert. Prüfe die Vault-Anzeige auf eigene Änderungen. Verschiebe bei Bedarf beide Anzeigedateien an einen sicheren Ort. Erneut anzeigen mit /plur1bus review refresh {{bundleId}}" },
    en: { default: "Bundle saved. Check the vault display for manual edits. Move both display files to a safe place if needed. Retry with /plur1bus review refresh {{bundleId}}" },
  },
  "review.displayUpdated": {
    de: { default: "Vault-Anzeige für {{bundleId}} aktualisiert." },
    en: { default: "Updated the vault display for {{bundleId}}." },
  },
  "review.morningRejected": {
    de: { default: "Vorschlag verworfen." },
    en: { default: "Proposal rejected." },
  },
  "review.morningApplied": {
    de: { default: "✅ Vorschlag übernommen." },
    en: { default: "✅ Proposal applied." },
  },
  "review.tombstoneBlocked": {
    de: { default: "Der Löschschutz hat die erneute Übernahme blockiert (tombstone_blocked)." },
    en: { default: "Deletion protection prevented another import attempt (tombstone_blocked)." },
  },
  "review.morningBlocked": {
    de: { default: "Die erneute Prüfung hat die Übernahme blockiert." },
    en: { default: "Revalidation blocked this proposal." },
  },
  "review.morningOpen": {
    de: { default: "Die Karte gilt bis zum Verfall des Pakets oder bis zur nächsten Review." },
    en: { default: "This card is valid until the bundle expires or the next review starts." },
  },
  "review.morningDiscord": {
    de: { default: "Beim Discord-Host gelten Knöpfe standardmäßig 30 Minuten, höchstens 24 Stunden. Danach kannst du die Textreferenz nutzen, solange die Karte aktuell ist." },
    en: { default: "The Discord host sets a 30-minute default and a 24-hour limit for buttons. After that, use the text reference while the card is still current." },
  },
  "review.expired": {
    de: { default: "⌛ Abgelaufen oder bereits bearbeitet." },
    en: { default: "⌛ Review expired or unavailable. No change made." },
  },
  "review.accept": {
    de: { default: "✅ Übernehmen" },
    en: { default: "✅ Accept" },
  },
  "review.confirm": {
    de: { default: "✅ Bestätigen" },
    en: { default: "✅ Confirm" },
  },
  "review.reject": {
    de: { default: "❌ Verwerfen" },
    en: { default: "❌ Reject" },
  },
  "review.next": {
    de: { default: "Weiter" },
    en: { default: "Next" },
  },
  "review.start": {
    de: { default: "Einzeln durchsehen" },
    en: { default: "Review individually" },
  },
  "review.all": {
    de: { default: "Alle verwerfen" },
    en: { default: "Reject all" },
  },
  "review.summary": {
    de: { default: "{{count}} Merge-Vorschläge offen" },
    en: { default: "{{count}} pending merge proposals" },
  },
  "review.rejected": {
    de: { default: "{{count}} Vorschläge verworfen." },
    en: { default: "Rejected {{count}} proposals." },
  },
  "review.sent": {
    de: { default: "Bestätigungskarte im Privatchat. Nichts geändert." },
    en: { default: "Confirmation card sent to the private chat. No change made." },
  },
  "review.failed": {
    de: { default: "Prüfung nicht abgeschlossen. Bitte den Status prüfen." },
    en: { default: "Review incomplete. Check the status." },
  },
  "review.yes": {
    de: { default: "Ja" },
    en: { default: "Yes" },
  },
  "review.no": {
    de: { default: "Nein" },
    en: { default: "No" },
  },
  "review.readNext": {
    de: { default: "Nächste Seite lesen? Nein verwirft den Vorschlag." },
    en: { default: "Read the next page? No rejects the proposal." },
  },
  "review.readNextYes": {
    de: { default: "Nächste Seite lesen?" },
    en: { default: "Read the next page?" },
  },
  "review.apply": {
    de: { default: "Diese Änderung bestätigen? Nein verwirft den Vorschlag." },
    en: { default: "Confirm this change? No rejects the proposal." },
  },
  "review.applyYes": {
    de: { default: "Diese Änderung bestätigen?" },
    en: { default: "Confirm this change?" },
  },
  "review.cannotReject": {
    de: { default: "Dieser Schritt kann nicht mehr verworfen werden. Antworte mit Ja zum Fortsetzen." },
    en: { default: "This step can no longer be rejected. Reply with Yes to continue." },
  },
  "review.questionYes": {
    de: { default: "Antworte direkt mit Ja oder sende „Ja {{ref}}“. [PLUR1BUS {{ref}}]" },
    en: { default: "Reply with Yes or send “Yes {{ref}}”. [PLUR1BUS {{ref}}]" },
  },
  "review.question": {
    de: { default: "Antworte direkt auf diese Karte mit Ja oder Nein, sonst mit „Ja {{ref}}“ oder „Nein {{ref}}“. [PLUR1BUS {{ref}}]" },
    en: { default: "Reply to this card with Yes or No, or send “Yes {{ref}}” or “No {{ref}}”. [PLUR1BUS {{ref}}]" },
  },
  "review.hint": {
    de: { default: "Ohne Antwort verfällt der Vorschlag nach 24 Stunden." },
    en: { default: "Unanswered proposals expire after 24 hours." },
  },
  "critical.quote": {
    de: { default: "„{{text}}“" },
    en: { default: "“{{text}}”" },
  },
  "critical.partial_failure_one": {
    de: { default: "⚠️ {{count}} {{more}}Karte konnte in diesem Lauf nicht verarbeitet werden." },
    en: { default: "⚠️ {{count}} {{more}}card could not be processed in this run." },
  },
  "critical.partial_failure_other": {
    de: { default: "⚠️ {{count}} {{more}}Karten konnten in diesem Lauf nicht verarbeitet werden." },
    en: { default: "⚠️ {{count}} {{more}}cards could not be processed in this run." },
  },
  "critical.partial_failure_more": {
    de: { default: "weitere " },
    en: { default: "more " },
  },
  "voice_mode.light": {
    de: { default: "🎙️ Sprachräume: **Light** — schnell, ohne vorgeladenes Gedächtnis, Thinking aus." },
    en: { default: "🎙️ Voice rooms: **Light** — fast, without preloaded memory, thinking off." },
  },
  "voice_mode.persona": {
    de: { default: "🎙️ Sprachräume: **Persona** — volles Gedächtnis und Thinking." },
    en: { default: "🎙️ Voice rooms: **Persona** — full memory and thinking." },
  },
  "voice_mode.discord_only": {
    de: { default: "Persona/Light gilt nur für Discord-Sprachräume." },
    en: { default: "Persona/Light applies to Discord voice rooms only." },
  },
  "voice_mode.owner_only": {
    de: { default: "Nur der Besitzer darf den Sprachmodus umschalten." },
    en: { default: "Only the owner may switch the voice mode." },
  },
  "voice_mode.failed": {
    de: { default: "Sprachmodus konnte nicht umgeschaltet werden, Details im Log." },
    en: { default: "Could not switch the voice mode, details in the log." },
  },
  "critical.button_accept": {
    de: { default: "✅ Annehmen" },
    en: { default: "✅ Accept" },
  },
  "critical.button_reject": {
    de: { default: "❌ Ablehnen" },
    en: { default: "❌ Reject" },
  },
  "critical.buttons_hint": {
    de: { default: "Annehmen hebt die Erinnerung besonders hervor, Ablehnen lässt sie eine normale Erinnerung. Ohne Antwort verfällt die Markierung nach etwa einem Tag. Gelöscht wird nichts." },
    en: { default: "Accept highlights the memory, Reject keeps it a normal memory. Without an answer the marking lapses after about a day. Nothing is deleted." },
  },
  "critical.button_accepted": {
    de: { default: "hervorgehoben" },
    en: { default: "highlighted" },
  },
  "critical.button_rejected": {
    de: { default: "normale Erinnerung" },
    en: { default: "normal memory" },
  },
  "critical.button_failed": {
    de: { default: "nicht mehr offen" },
    en: { default: "no longer pending" },
  },
  "critical.bulk_accepted": {
    de: { default: "✅ {{count}} Erinnerung(en) werden nun besonders hervorgehoben." },
    en: { default: "✅ {{count}} memory(ies) are now especially highlighted." },
  },
  "critical.bulk_rejected": {
    de: { default: "{{count}} Erinnerung(en) werden nicht besonders hervorgehoben. Sie bleiben gespeichert." },
    en: { default: "{{count}} memory(ies) will not be especially highlighted. They remain stored." },
  },
  "critical.bulk_skipped": {
    de: { default: "Übersprungen (unbekannt oder nicht eindeutig): {{refs}}" },
    en: { default: "Skipped (unknown or not unique): {{refs}}" },
  },
  "critical.already_handled": {
    de: { default: "Diese Prüfung wurde bereits bearbeitet oder ist abgelaufen." },
    en: { default: "This review was already handled or has expired." },
  },
  "critical.read_failed": {
    de: { default: "Die ausstehenden Prüfungen konnten nicht geladen werden. Bitte erneut versuchen." },
    en: { default: "Could not load pending reviews. Please try again." },
  },
  "critical.write_failed": {
    de: { default: "Die Entscheidung konnte nicht bestätigt werden. Bitte den Stand mit /plur1bus critical list prüfen." },
    en: { default: "Could not confirm the decision. Check the current status with /plur1bus critical list." },
  },
  "critical.failed": {
    de: { default: "❌ Critical-Review fehlgeschlagen: {{error}}" },
    en: { default: "❌ Critical review failed: {{error}}" },
  },

  // ─── Obsidian Reviews (morning / evening / weekly) ─────────────────────────
  "review.title_morning": {
    de: { default: "🌅 Morgen-Review" },
    en: { default: "🌅 Morning review" },
  },
  "review.title_evening": {
    de: { default: "🌙 Abend-Review" },
    en: { default: "🌙 Evening review" },
  },
  "review.title_weekly": {
    de: { default: "📅 Wochen-Review" },
    en: { default: "📅 Weekly review" },
  },
  "review.title_default": {
    de: { default: "🧠 Memory-Review" },
    en: { default: "🧠 Memory review" },
  },
  "review.cooldown": {
    de: { default: "Kurze Pause: Nächstes Bundle in {{remaining}} möglich." },
    en: { default: "Short pause: next bundle possible in {{remaining}}." },
  },
  "review.cooldown_existing": {
    de: { default: "Vorhandenes Bundle: `/plur1bus review show`" },
    en: { default: "Existing bundle: `/plur1bus review show`" },
  },
  "review.subtitle_maintenance": {
    de: { default: "Nur Systemwartung · Kein Memory-Import" },
    en: { default: "System maintenance only · no memory import" },
  },
  "review.processed": {
    de: { default: "Bereits verarbeitet ({{count}}) · {{memories}} ins Gedächtnis übernommen · {{tasks}} für die Aufgabenliste" },
    en: { default: "Already processed ({{count}}) · {{memories}} saved to memory · {{tasks}} for the task list" },
  },
  "review.unsaved_preview": {
    de: { default: "Ungespeicherte Vorschau · keine Übernahme" },
    en: { default: "Unsaved Preview · nothing will be applied" },
  },
  "review.subtitle_preview": {
    de: { default: "Vorschau · noch nichts übernommen" },
    en: { default: "Preview · nothing applied yet" },
  },
  "review.subtitle_evening": {
    de: { default: "Abendprüfung abgeschlossen · Keine Erinnerungen übernommen" },
    en: { default: "Evening review complete · No memories applied" },
  },
  "review.adversarial_blocked": {
    de: { default: "❌ Sicherheitsprüfung: {{count}} blockiert" },
    en: { default: "❌ Safety check: {{count}} blocked" },
  },
  "review.adversarial_warnings_one": {
    de: { default: "⚠️ Sicherheitsprüfung: 1 Warnung" },
    en: { default: "⚠️ Safety check: 1 warning" },
  },
  "review.adversarial_warnings_other": {
    de: { default: "⚠️ Sicherheitsprüfung: {{count}} Warnungen" },
    en: { default: "⚠️ Safety check: {{count}} warnings" },
  },
  "review.system_errors_one": {
    de: { default: "❌ System: 1 Fehler — automatisch verwaltet" },
    en: { default: "❌ System: 1 error — managed automatically" },
  },
  "review.system_errors_other": {
    de: { default: "❌ System: {{count}} Fehler — automatisch verwaltet" },
    en: { default: "❌ System: {{count}} errors — managed automatically" },
  },
  "review.system_warnings_one": {
    de: { default: "⚠️ System: 1 Hinweis — automatisch verwaltet" },
    en: { default: "⚠️ System: 1 notice — managed automatically" },
  },
  "review.system_warnings_other": {
    de: { default: "⚠️ System: {{count}} Hinweise — automatisch verwaltet" },
    en: { default: "⚠️ System: {{count}} notices — managed automatically" },
  },
  "review.system_ok": {
    de: { default: "✅ System: keine Probleme" },
    en: { default: "✅ System: no issues" },
  },
  "review.tasks_one": {
    de: { default: "1 Aufgabe" },
    en: { default: "1 task" },
  },
  "review.tasks_other": {
    de: { default: "{{count}} Aufgaben" },
    en: { default: "{{count}} tasks" },
  },
  "review.new_notes_one": {
    de: { default: "1 neue Notiz" },
    en: { default: "1 new note" },
  },
  "review.new_notes_other": {
    de: { default: "{{count}} neue Notizen" },
    en: { default: "{{count}} new notes" },
  },
  "review.proposals_one": {
    de: { default: "1 Vorschlag" },
    en: { default: "1 proposal" },
  },
  "review.proposals_other": {
    de: { default: "{{count}} Vorschläge" },
    en: { default: "{{count}} proposals" },
  },
  "review.notes_one": {
    de: { default: "1 Notiz" },
    en: { default: "1 note" },
  },
  "review.notes_other": {
    de: { default: "{{count}} Notizen" },
    en: { default: "{{count}} notes" },
  },
  "review.others": {
    de: { default: "{{count}} weitere" },
    en: { default: "{{count}} more" },
  },
  "review.pending_extra": {
    de: { default: " ({{pending}} offen, {{approved}} freigegeben)" },
    en: { default: " ({{pending}} pending, {{approved}} approved)" },
  },
  "review.hygiene_entries": {
    de: { default: "🔧 {{count}} Systemwartungs-Einträge" },
    en: { default: "🔧 {{count}} system maintenance entries" },
  },
  "review.please_check": {
    de: { default: "⚠️ Bitte prüfen:" },
    en: { default: "⚠️ Please check:" },
  },
  "review.more": {
    de: { default: "• … {{count}} weitere" },
    en: { default: "• … {{count}} more" },
  },
  "review.system_notes": {
    de: { default: "ℹ️ Systemhinweise, kein Handeln nötig:" },
    en: { default: "ℹ️ System notes, no action needed:" },
  },
  "review.maintenance_notes": {
    de: { default: "Wartungshinweise:" },
    en: { default: "Maintenance notes:" },
  },
  "review.next_maintenance": {
    de: { default: "ℹ️ Kein Memory-Handeln nötig — `/plur1bus review show{{suffix}}` für Details" },
    en: { default: "ℹ️ No memory action needed — `/plur1bus review show{{suffix}}` for details" },
  },
  "review.next_blocks": {
    de: { default: "⚠️ Bitte Sicherheitswarnungen prüfen\n➡️ /plur1bus review show" },
    en: { default: "⚠️ Please check the safety warnings\n➡️ /plur1bus review show" },
  },
  "review.next_default": {
    de: { default: "👉 Übernehmen: /plur1bus review quickapply" },
    en: { default: "👉 Apply: /plur1bus review quickapply" },
  },
  "review.unknown": {
    de: { default: "unbekannt" },
    en: { default: "unknown" },
  },
  "review.risk": {
    de: { default: "Risiko: {{parts}}" },
    en: { default: "Risk: {{parts}}" },
  },
  "review.risk_low": {
    de: { default: "niedrig" },
    en: { default: "low" },
  },
  "review.risk_medium": {
    de: { default: "mittel" },
    en: { default: "medium" },
  },
  "review.risk_high": {
    de: { default: "hoch" },
    en: { default: "high" },
  },
  "review.risk_critical": {
    de: { default: "kritisch" },
    en: { default: "critical" },
  },
  "review.finding_managed_block": {
    de: { default: "Interner Block wurde verändert. Bitte prüfe die Änderungen." },
    en: { default: "Internal block changed. Please check the edits." },
  },
  "review.finding_generated_link": {
    de: { default: "Dashboard-Link zu prüfen (meist kein Problem)" },
    en: { default: "Dashboard link to check (usually not a problem)" },
  },
  "review.finding_unreadable": {
    de: { default: "Nicht lesbare oder verschwundene Dateien und Ordner übersprungen: {{count}}." },
    en: { default: "Skipped {{count}} unreadable or vanished files or folders." },
  },
  "review.finding_invalid_mode": {
    de: { default: "Obsidian-Bridge-Modus ungültig (erlaubt: augment, apply)" },
    en: { default: "Invalid Obsidian Bridge mode (allowed: augment, apply)" },
  },
  "review.risk_all_low": {
    de: { default: "alle mit niedrigem Risiko" },
    en: { default: "all low risk" },
  },
  "review.notes_more": {
    de: { default: "… und {{count}} weitere" },
    en: { default: "… and {{count}} more" },
  },
  "review.savedBacklog": {
    de: { default: "Frühere gespeicherte Pakete" },
    en: { default: "Earlier saved bundles" },
  },
  "review.taskLabel": {
    de: { default: "Aufgabe" },
    en: { default: "Task" },
  },
  "review.noteLabel": {
    de: { default: "Notiz" },
    en: { default: "Note" },
  },
  "review.proposalLabel": {
    de: { default: "Vorschlag" },
    en: { default: "Proposal" },
  },
  "review.subtitle_auto": {
    de: { default: "Automatische Übernahme aktiv (autoApplyLowRisk)" },
    en: { default: "Automatic application enabled (autoApplyLowRisk)" },
  },
  "review.auto_applied_one": {
    de: { default: "✅ 1 Notiz automatisch ins Gedächtnis übernommen" },
    en: { default: "✅ 1 note applied to memory automatically" },
  },
  "review.auto_applied_other": {
    de: { default: "✅ {{count}} Notizen automatisch ins Gedächtnis übernommen" },
    en: { default: "✅ {{count}} notes applied to memory automatically" },
  },
  "review.auto_tasks_one": {
    de: { default: "✅ 1 Aufgabe automatisch übernommen" },
    en: { default: "✅ 1 task applied automatically" },
  },
  "review.auto_tasks_other": {
    de: { default: "✅ {{count}} Aufgaben automatisch übernommen" },
    en: { default: "✅ {{count}} tasks applied automatically" },
  },
  "review.omitted_tasks_one": {
    de: { default: "1 weitere Aufgabe passte nicht ins Paket (Grenze: maxItems). Sie folgt, sobald andere Aufgaben übernommen sind." },
    en: { default: "1 more task did not fit into the bundle (limit: maxItems). It follows once other tasks are applied." },
  },
  "review.omitted_tasks_other": {
    de: { default: "{{count}} weitere Aufgaben passten nicht ins Paket (Grenze: maxItems). Sie folgen, sobald andere Aufgaben übernommen sind." },
    en: { default: "{{count}} more tasks did not fit into the bundle (limit: maxItems). They follow once other tasks are applied." },
  },
  "review.auto_blocked_one": {
    de: { default: "⚠️ 1 Vorschlag konnte nicht übernommen werden" },
    en: { default: "⚠️ 1 proposal could not be applied" },
  },
  "review.auto_blocked_other": {
    de: { default: "⚠️ {{count}} Vorschläge konnten nicht übernommen werden" },
    en: { default: "⚠️ {{count}} proposals could not be applied" },
  },
  "review.morning_note_auto": {
    de: { default: "Zulässige Vorschläge mit niedrigem Risiko übernimmt PLUR1BUS automatisch (autoApplyLowRisk). Alles andere wartet auf deine Freigabe." },
    en: { default: "PLUR1BUS applies eligible low-risk proposals automatically (autoApplyLowRisk). Everything else waits for your approval." },
  },
  "review.morning_note": {
    de: { default: "Das Morgen-Review macht nur Vorschläge. Ohne deine Freigabe wird nichts übernommen." },
    en: { default: "Morning review prepares proposals only; it never applies changes without explicit approval." },
  },
  "obsidian.policy_denied_title": {
    de: { default: "⚠️ PLUR1BUS hat nichts geschrieben: „{{command}}“ darf gerade nicht schreiben." },
    en: { default: "⚠️ PLUR1BUS wrote nothing: “{{command}}” is not allowed to write right now." },
  },
  "obsidian.policy_gate_mode": {
    de: { default: "• Die Obsidian-Bridge läuft im Modus „{{mode}}“. Schreiben geht nur mit obsidianBridge.mode = \"apply\"." },
    en: { default: "• The Obsidian Bridge runs in mode “{{mode}}”. Writing requires obsidianBridge.mode = \"apply\"." },
  },
  "obsidian.policy_gate_dry_run": {
    de: { default: "• Trockenlauf ist aktiv (obsidianBridge.dryRun)." },
    en: { default: "• Dry run is active (obsidianBridge.dryRun)." },
  },
  "obsidian.policy_gate_allow_write": {
    de: { default: "• Schreiben ist ausgeschaltet (obsidianBridge.allowWrite)." },
    en: { default: "• Writing is switched off (obsidianBridge.allowWrite)." },
  },
  "obsidian.policy_gate_vault": {
    de: { default: "• Der Vault ist für diesen Chat nicht bestätigt: /plur1bus obsidian vault-confirm prepare" },
    en: { default: "• The vault is not confirmed for this chat: /plur1bus obsidian vault-confirm prepare" },
  },
  "obsidian.policy_gate_action": {
    de: { default: "• Die Aktion wurde nicht bestätigt." },
    en: { default: "• The action was not confirmed." },
  },
  "obsidian.policy_gate_other": {
    de: { default: "• Gesperrt: {{gate}}" },
    en: { default: "• Blocked: {{gate}}" },
  },
  "obsidian.policy_denied_footer": {
    de: { default: "Es wurde nichts geändert. Technisch: {{gates}}" },
    en: { default: "Nothing was changed. Technical: {{gates}}" },
  },
  "review.finding_default": {
    de: { default: "Bitte prüfen." },
    en: { default: "Please check." },
  },
  "review.checkDisabled": {
    de: { default: "deaktiviert" },
    en: { default: "disabled" },
  },
  "review.writeBalance": {
    de: { default: "{{written}} geschrieben, {{unchanged}} unverändert, {{conflicts}} Konflikte" },
    en: { default: "{{written}} written, {{unchanged}} unchanged, {{conflicts}} conflicts" },
  },
  "review.check_maintenance": {
    de: { default: "Systemprüfung" },
    en: { default: "System check" },
  },
  "review.check_adversarial": {
    de: { default: "Sicherheit" },
    en: { default: "Safety" },
  },
  "review.check_semanticConflicts": {
    de: { default: "Konflikte" },
    en: { default: "Conflicts" },
  },
  "review.check_duplicates": {
    de: { default: "Duplikate" },
    en: { default: "Duplicates" },
  },
  "review.check_provenance": {
    de: { default: "Herkunft" },
    en: { default: "Provenance" },
  },
  "review.check_impact": {
    de: { default: "Auswirkung" },
    en: { default: "Impact" },
  },
  "review.check_dashboards": {
    de: { default: "Dashboards" },
    en: { default: "Dashboards" },
  },
  "review.pending_waiting_one": {
    de: { default: "📋 1 Vorschlag wartet" },
    en: { default: "📋 1 proposal waiting" },
  },
  "review.pending_waiting_other": {
    de: { default: "📋 {{count}} Vorschläge warten" },
    en: { default: "📋 {{count}} proposals waiting" },
  },
  "review.none_pending": {
    de: { default: "✅ Keine Vorschläge offen" },
    en: { default: "✅ No proposals pending" },
  },
  "review.workspace_header": {
    de: { default: "📂 Geschrieben:" },
    en: { default: "📂 Written:" },
  },
  "review.ws_daily_ok": {
    de: { default: "✅ Tagesnotiz: {{when}}" },
    en: { default: "✅ Daily note: {{when}}" },
  },
  "review.ws_daily_stale": {
    de: { default: "⚠️ Tagesnotiz: zuletzt {{when}} — seit {{days}} Tagen keine neue" },
    en: { default: "⚠️ Daily note: last {{when}} — none for {{days}} days" },
  },
  "review.ws_light": {
    de: { default: "💭 Light-Traum: {{when}}" },
    en: { default: "💭 Light dream: {{when}}" },
  },
  "review.ws_rem_ok": {
    de: { default: "✅ REM-Traum {{week}}: {{when}}" },
    en: { default: "✅ REM dream {{week}}: {{when}}" },
  },
  "review.ws_rem_stale": {
    de: { default: "⚠️ REM-Traum {{week}}: {{when}} — überfällig" },
    en: { default: "⚠️ REM dream {{week}}: {{when}} — overdue" },
  },
  "review.ws_diary": {
    de: { default: "📖 Traumtagebuch: {{when}}" },
    en: { default: "📖 Dream diary: {{when}}" },
  },
  "review.ws_knowledge": {
    de: { default: "📚 KNOWLEDGE.md: {{when}}" },
    en: { default: "📚 KNOWLEDGE.md: {{when}}" },
  },
  "review.ws_memory": {
    de: { default: "🧠 MEMORY.md: {{when}}" },
    en: { default: "🧠 MEMORY.md: {{when}}" },
  },
  "review.ws_age_one": {
    de: { default: " (vor 1 Tag)" },
    en: { default: " (1 day ago)" },
  },
  "review.ws_age_other": {
    de: { default: " (vor {{count}} Tagen)" },
    en: { default: " ({{count}} days ago)" },
  },
  "review.ws_diary_rem_ok": {
    de: { default: "✅ Traumtagebuch (mit REM): {{when}}" },
    en: { default: "✅ Dream diary (with REM): {{when}}" },
  },
  "review.ws_diary_rem_missing": {
    de: { default: "⚠️ Traumtagebuch: {{when}} — Eintrag zum REM-Traum {{week}} fehlt" },
    en: { default: "⚠️ Dream diary: {{when}} — entry for REM dream {{week}} missing" },
  },
  "review.ws_knowledge_clear": {
    de: { default: "✅ KNOWLEDGE.md: {{when}} · nichts offen" },
    en: { default: "✅ KNOWLEDGE.md: {{when}} · nothing pending" },
  },
  "review.ws_knowledge_pending": {
    de: { default: "✅ KNOWLEDGE.md: {{when}} · {{count}} offen seit {{since}}" },
    en: { default: "✅ KNOWLEDGE.md: {{when}} · {{count}} pending since {{since}}" },
  },
  "review.ws_knowledge_stale": {
    de: { default: "⚠️ KNOWLEDGE.md: {{when}} · {{count}} offen seit {{since}} — über eine Woche nicht eingearbeitet" },
    en: { default: "⚠️ KNOWLEDGE.md: {{when}} · {{count}} pending since {{since}} — not merged for over a week" },
  },
  // 7.26.0: /plur1bus level (PLUR1BUS-Erlebnis, vier Stufen)
  "plur1bus.level.usage": {
    de: { default: "PLUR1BUS-Erlebnis: aware | accurate | active | alive\n/plur1bus level — Übersicht\n/plur1bus level <stufe> — Stufe für diesen Agenten wählen\n/plur1bus level <stufe> agent <id> — Stufe für einen anderen Agenten\n/plur1bus level <stufe> default — Vorgabe für alle Agenten ohne eigene Wahl\n/plur1bus level <stufe> global — globale Stufe\n/plur1bus level reset [agent <id> | default | global] — Wahl entfernen\nJede Änderung wird erst nach Bestätigung geschrieben und gilt ab dem nächsten Zug, ohne Neustart." },
    en: { default: "PLUR1BUS experience: aware | accurate | active | alive\n/plur1bus level — overview\n/plur1bus level <level> — choose the level for this agent\n/plur1bus level <level> agent <id> — level for another agent\n/plur1bus level <level> default — default for all agents without their own choice\n/plur1bus level <level> global — global level\n/plur1bus level reset [agent <id> | default | global] — remove the choice\nEvery change is written only after confirmation and applies from the next turn, without a restart." },
  },
  "plur1bus.level.header": {
    de: { default: "PLUR1BUS-Erlebnis — vier Stufen" },
    en: { default: "PLUR1BUS experience — four levels" },
  },
  "plur1bus.level.cost_none": {
    de: { default: "keine Zusatzkosten" },
    en: { default: "no extra cost" },
  },
  "plur1bus.level.cost_per_recall": {
    de: { default: "Kosten beim Abrufen" },
    en: { default: "cost when recalling" },
  },
  "plur1bus.level.cost_background": {
    de: { default: "LLM-Aufrufe im Hintergrund" },
    en: { default: "LLM calls in the background" },
  },
  "plur1bus.level.active_for": {
    de: { default: "Stufe für {{agent}}:" },
    en: { default: "Level for {{agent}}:" },
  },
  "plur1bus.level.state_level": {
    de: { default: "{{name}} ({{source}})" },
    en: { default: "{{name}} ({{source}})" },
  },
  "plur1bus.level.state_custom": {
    de: { default: "Eigene Auswahl (nächste Stufe {{name}}, {{count}} Abweichungen)" },
    en: { default: "Custom selection (nearest level {{name}}, {{count}} deviations)" },
  },
  "plur1bus.level.state_unchosen": {
    de: { default: "Ungewählt (verhält sich wie bisher, am nächsten: {{name}})" },
    en: { default: "Not chosen (behaves as before, nearest: {{name}})" },
  },
  "plur1bus.level.source_agent": {
    de: { default: "für diesen Agenten gewählt" },
    en: { default: "chosen for this agent" },
  },
  "plur1bus.level.source_default": {
    de: { default: "Vorgabe für alle Agenten" },
    en: { default: "default for all agents" },
  },
  "plur1bus.level.source_global": {
    de: { default: "global gewählt" },
    en: { default: "chosen globally" },
  },
  "plur1bus.level.deviations": {
    de: { default: "Abweichungen: {{list}}" },
    en: { default: "Deviations: {{list}}" },
  },
  "plur1bus.level.agents_header": {
    de: { default: "Agenten:" },
    en: { default: "Agents:" },
  },
  "plur1bus.level.rows": {
    de: { default: "Zeilen in der Config — Standard: {{def}} · global: {{global}}" },
    en: { default: "Config rows — default: {{def}} · global: {{global}}" },
  },
  "plur1bus.level.none": {
    de: { default: "keine" },
    en: { default: "none" },
  },
  "plur1bus.level.unchosen_banner": {
    de: { default: "Hinweis: Es ist noch keine Stufe gewählt. Alles läuft wie bisher (entspricht Alive); der Recall-Filter läuft mit TypeSafe-Schlüssel auch ohne Stufe. Wähle eine Stufe mit /plur1bus level <stufe>." },
    en: { default: "Note: no level has been chosen yet. Everything runs as before (same as Alive); the recall filter also runs with a TypeSafe key. Choose one with /plur1bus level <level>." },
  },
  "plur1bus.level.group_view": {
    de: { default: "In Gruppen zeigt diese Übersicht nur den aktuellen Agenten. Ändern geht im privaten Chat oder im Dashboard." },
    en: { default: "In groups this overview shows only the current agent. Changing works in the private chat or in the dashboard." },
  },
  "plur1bus.level.group_denied": {
    de: { default: "🔒 Die Erlebnis-Stufe lässt sich nur im privaten Chat ändern. Nutze das Dashboard (Karte „PLUR1BUS-Erlebnis“) oder schreibe dem Agenten privat." },
    en: { default: "🔒 The experience level can only be changed in a private chat. Use the dashboard (card “PLUR1BUS Experience”) or message the agent privately." },
  },
  "plur1bus.level.origin_not_user": {
    de: { default: "🔒 Die Stufe kann nur in einem Zug geändert werden, den eine Person selbst geschrieben hat (nicht durch Subagents, Hintergrund-, Cron- oder Systemläufe)." },
    en: { default: "🔒 The level can only be changed in a turn a person typed themselves (not by subagents, background, cron or system runs)." },
  },
  "plur1bus.level.unavailable": {
    de: { default: "❌ Die Config-Änderung ist auf diesem Host nicht verfügbar. Nutze das Dashboard oder ändere experience.* in openclaw.json." },
    en: { default: "❌ Config mutation is not available on this host. Use the dashboard or edit experience.* in openclaw.json." },
  },
  "plur1bus.level.unknown_agent": {
    de: { default: "❌ Agent „{{id}}“ ist nicht bekannt. Bekannt: {{known}}." },
    en: { default: "❌ Agent \"{{id}}\" is not known. Known: {{known}}." },
  },
  "plur1bus.level.reserved_agent": {
    de: { default: "❌ „{{id}}“ ist keine Agenten-ID für eine eigene Wahl. Nutze „default“ für die Vorgabe aller Agenten oder „global“ für die globale Stufe." },
    en: { default: "❌ \"{{id}}\" is not an agent id for a per-agent choice. Use \"default\" for the default of all agents or \"global\" for the global level." },
  },
  "plur1bus.level.no_change": {
    de: { default: "Nichts zu ändern: {{scope}} steht bereits auf {{level}}." },
    en: { default: "Nothing to change: {{scope}} is already set to {{level}}." },
  },
  "plur1bus.level.reset_none": {
    de: { default: "Nichts zu entfernen: für {{scope}} ist keine Wahl gesetzt." },
    en: { default: "Nothing to remove: no choice is set for {{scope}}." },
  },
  "plur1bus.level.preview_set": {
    de: { default: "Vorschau: {{scope}} → {{level}} ({{previous}})" },
    en: { default: "Preview: {{scope}} → {{level}} ({{previous}})" },
  },
  "plur1bus.level.preview_reset": {
    de: { default: "Vorschau: Wahl für {{scope}} entfernen ({{previous}}) — danach gilt: {{after}}" },
    en: { default: "Preview: remove the choice for {{scope}} ({{previous}}) — afterwards: {{after}}" },
  },
  "plur1bus.level.previous_none": {
    de: { default: "bisher keine eigene Wahl" },
    en: { default: "no choice so far" },
  },
  "plur1bus.level.previous_was": {
    de: { default: "bisher {{level}}" },
    en: { default: "so far {{level}}" },
  },
  "plur1bus.level.after_unchosen": {
    de: { default: "Ungewählt, Verhalten wie bisher" },
    en: { default: "not chosen, behaviour as before" },
  },
  "plur1bus.level.preview_on": {
    de: { default: "Wird eingeschaltet: {{list}}" },
    en: { default: "Switched on: {{list}}" },
  },
  "plur1bus.level.preview_off": {
    de: { default: "Wird ausgeschaltet: {{list}}" },
    en: { default: "Switched off: {{list}}" },
  },
  "plur1bus.level.preview_same": {
    de: { default: "Unverändert: {{count}} Funktionen" },
    en: { default: "Unchanged: {{count}} features" },
  },
  "plur1bus.level.preview_warn": {
    de: { default: "Bleibt trotz Stufe aus: {{list}}" },
    en: { default: "Stays off despite the level: {{list}}" },
  },
  "plur1bus.level.preview_unknown": {
    de: { default: "Nicht prüfbar: {{list}}" },
    en: { default: "Cannot be checked: {{list}}" },
  },
  "plur1bus.level.preview_decision": {
    de: { default: "Decision-Modell nutzt dieser Agent für: {{list}}" },
    en: { default: "This agent uses the decision model for: {{list}}" },
  },
  "plur1bus.level.preview_nothing": {
    de: { default: "(nichts)" },
    en: { default: "(nothing)" },
  },
  "plur1bus.level.preview_note": {
    de: { default: "Es werden keine Einzelschalter geschrieben und nie geschützte Schalter berührt. Wirkt ab dem nächsten Zug, ohne Neustart." },
    en: { default: "No single switch is written and no protected switch is touched. Takes effect from the next turn, without a restart." },
  },
  "plur1bus.level.confirm_line": {
    de: { default: "Bestätigen (10 Minuten): /plur1bus level confirm {{nonce}}" },
    en: { default: "Confirm (10 minutes): /plur1bus level confirm {{nonce}}" },
  },
  "plur1bus.level.cancel_line": {
    de: { default: "Abbrechen: /plur1bus level cancel {{nonce}}" },
    en: { default: "Cancel: /plur1bus level cancel {{nonce}}" },
  },
  "plur1bus.level.button_confirm": {
    de: { default: "✅ Übernehmen" },
    en: { default: "✅ Apply" },
  },
  "plur1bus.level.button_cancel": {
    de: { default: "✖ Abbrechen" },
    en: { default: "✖ Cancel" },
  },
  "plur1bus.level.cancelled": {
    de: { default: "Abgebrochen. Die Stufe bleibt unverändert." },
    en: { default: "Cancelled. The level stays unchanged." },
  },
  "plur1bus.level.done_set": {
    de: { default: "✅ {{scope}} steht jetzt auf {{level}}. Gilt ab dem nächsten Zug, kein Neustart nötig." },
    en: { default: "✅ {{scope}} is now set to {{level}}. Applies from the next turn, no restart needed." },
  },
  "plur1bus.level.done_reset": {
    de: { default: "✅ Wahl für {{scope}} entfernt. Gilt ab dem nächsten Zug, kein Neustart nötig." },
    en: { default: "✅ Choice for {{scope}} removed. Applies from the next turn, no restart needed." },
  },
  "plur1bus.level.done_unchanged": {
    de: { default: "Nichts geändert: Die Config enthielt diese Wahl bereits." },
    en: { default: "Nothing changed: the config already held this choice." },
  },
  "plur1bus.level.failed": {
    de: { default: "❌ Stufenwechsel nicht bestätigt. Bitte mit /level prüfen." },
    en: { default: "❌ Level change unconfirmed. Please check with /level." },
  },
  "plur1bus.level.scope_agent": {
    de: { default: "Agent {{id}}" },
    en: { default: "Agent {{id}}" },
  },
  "plur1bus.level.scope_default": {
    de: { default: "Standard für alle Agenten" },
    en: { default: "Default for all agents" },
  },
  "plur1bus.level.scope_global": {
    de: { default: "Globale Stufe" },
    en: { default: "Global level" },
  },
  "plur1bus.level.deviates": {
    de: { default: "ℹ️ Weicht von Stufe {{level}} ab (Eigene Auswahl)." },
    en: { default: "ℹ️ Deviates from level {{level}} (custom selection)." },
  },
  "plur1bus.level.above_level": {
    de: { default: "ℹ️ {{feature}} gehört nicht zu Stufe {{level}} und bleibt für diesen Agenten aus, bis die Stufe gewechselt wird (/plur1bus level)." },
    en: { default: "ℹ️ {{feature}} is not part of level {{level}} and stays off for this agent until the level is changed (/plur1bus level)." },
  },
  "media.status.line": {
    de: { default: "🖼️ Medienraum: Aufnahme {{capture}}, wartend {{queued}}, eingebettet {{embedded}}, abgelehnt {{rejected}}, zurückgestellt {{deferred}}" },
    en: { default: "🖼️ Media space: capture {{capture}}, queued {{queued}}, embedded {{embedded}}, rejected {{rejected}}, deferred {{deferred}}" },
  },
  "media.command.usage": {
    de: { default: "Medienraum: /plur1bus media status | run | reconcile <seit-ms> [bis-ms]" },
    en: { default: "Media space: /plur1bus media status | run | reconcile <since-ms> [until-ms]" },
  },
  "media.command.no_worker": {
    de: { default: "Der Medien-Worker läuft nicht (nur im vollständig registrierten Gateway mit mediaSpace.enabled)." },
    en: { default: "The media worker is not running (only in a fully registered gateway with mediaSpace.enabled)." },
  },
  "media.command.run_done": {
    de: { default: "Medien-Durchlauf beendet: {{status}}, eingebettet {{embedded}}, zurückgestellt {{deferred}}." },
    en: { default: "Media pass finished: {{status}}, embedded {{embedded}}, deferred {{deferred}}." },
  },
  "media.command.reconcile_done": {
    de: { default: "Medien-Abgleich: {{status}}, geprüfte Ereignisse {{examined}}, mit Medien {{withMedia}}." },
    en: { default: "Media reconcile: {{status}}, events examined {{examined}}, with media {{withMedia}}." },
  },
  "media.command.reconcile_taken": {
    de: { default: "Eingereiht {{queued}}, schon bekannt {{duplicate}}, übersprungen {{skipped}}." },
    en: { default: "Queued {{queued}}, already known {{duplicate}}, skipped {{skipped}}." },
  },
  "media.command.skip.owner": {
    de: { default: "Direktchat ohne eindeutigen Besitzer {{count}}" },
    en: { default: "direct chat without a clear owner {{count}}" },
  },
  "media.command.skip.chat": {
    de: { default: "Chatart nicht freigegeben {{count}}" },
    en: { default: "kind of chat not enabled {{count}}" },
  },
  "media.command.skip.kind": {
    de: { default: "Medienart nicht freigegeben {{count}}" },
    en: { default: "kind of medium not enabled {{count}}" },
  },
  "media.command.skip.file": {
    de: { default: "Datei nicht verfügbar {{count}}" },
    en: { default: "file not available {{count}}" },
  },
  "media.command.skip.size": {
    de: { default: "zu groß oder zu lang {{count}}" },
    en: { default: "too large or too long {{count}}" },
  },
  "media.command.skip.window": {
    de: { default: "außerhalb des Zeitraums {{count}}" },
    en: { default: "outside the window {{count}}" },
  },
  "media.command.skip.deleted": {
    de: { default: "endgültig gelöscht {{count}}" },
    en: { default: "deleted for good {{count}}" },
  },
  "media.command.skip.full": {
    de: { default: "Warteschlange voll {{count}}" },
    en: { default: "queue full {{count}}" },
  },
  "media.command.skip.other": {
    de: { default: "Herkunft oder Zeit unklar {{count}}" },
    en: { default: "origin or time unclear {{count}}" },
  },
  "media.command.skip.failed": {
    de: { default: "Schreibfehler {{count}}" },
    en: { default: "write failure {{count}}" },
  },
  "media.command.reconcile_cold": {
    de: { default: "Vom Host ins Archiv ausgelagert und deshalb nicht geprüft: {{count}} Nachricht(en). Medien daraus wurden nicht nachgetragen." },
    en: { default: "Moved to the host's archive and therefore not examined: {{count}} message(s). Their media were not added." },
  },
  "media.command.reconcile_unreadable": {
    de: { default: "Nicht lesbar und deshalb nicht geprüft: {{count}} Nachricht(en)." },
    en: { default: "Unreadable and therefore not examined: {{count}} message(s)." },
  },
  "media.command.window_required": {
    de: { default: "Der Abgleich braucht ein ausdrückliches Fenster: /plur1bus media reconcile <seit-ms> [bis-ms]." },
    en: { default: "The reconcile run needs an explicit window: /plur1bus media reconcile <since-ms> [until-ms]." },
  },
};
