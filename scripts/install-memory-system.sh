#!/usr/bin/env bash
# install-memory-system.sh — Installiert/aktualisiert das memory-lancedb-namespaced-System
# in eine OpenClaw-Instanz (lokal oder remote via SSH).
#
# Stand: 2026-05-28
#
# Verwendung:
#   ./install-memory-system.sh                          # Auto-Erkennung lokaler Installationen
#   ./install-memory-system.sh <ziel>                   # lokal: /home/user/.openclaw
#   ./install-memory-system.sh user@host:/path          # remote via SSH
#   ./install-memory-system.sh --dry-run <ziel>         # Vorschau ohne Änderungen
#   ./install-memory-system.sh --update-plugin-only <ziel>  # Nur Plugin aktualisieren; Memory/Embeddings/Provider bleiben erhalten
#   ./install-memory-system.sh --rollback <ziel>        # Letzten Snapshot wiederherstellen
#   ./install-memory-system.sh --legacy-host-cron <ziel> # Legacy-User-Crontab-Job für GC explizit einrichten
#
# Ohne Ziel-Argument: sucht automatisch nach lokalen OpenClaw-Installationen
# (prüft ~/.openclaw, /root/.openclaw, /home/*/.openclaw, /opt/, /srv/ etc.)
# und zeigt ein Auswahlmenü wenn mehrere gefunden werden.
#
# Snapshot-/Daten-Verhalten: Vor jeder Installation wird ein LanceDB-Snapshot
# unter {ziel}/memory/.snapshots/ erstellt. Max. 5 Snapshots, ältere werden
# gelöscht. Plugin-Updates löschen nicht {ziel}/memory/lancedb-namespaced,
# bestehende Embeddings, Provider-Konfiguration oder Cohere-Reranker-Settings.
#
# Runtime-Verhalten: Der v4-Normalbetrieb nutzt OpenClaw-Hooks, Plugin-Services
# und OpenClaw-managed Crons. Dieses Script richtet keine Host-/User-Crontabs
# als Primärpfad ein, außer --legacy-host-cron wird ausdrücklich gesetzt.
#
# Voraussetzungen (Quellinstanz):
#   - Node.js (für jq-ähnliche JSON-Operationen via node)
#   - rsync (für Dateiübertragung)
#   - ssh (bei Remote-Ziel)
#   - python3 (für Versions-Anzeige im Auswahlmenü)
#   - Bash 4 oder neuer (assoziative Arrays, mapfile); macOS bringt nur Bash 3.2 mit

if [ -z "${BASH_VERSINFO:-}" ] || [ "${BASH_VERSINFO[0]}" -lt 4 ]; then
  echo "install-memory-system.sh braucht Bash 4 oder neuer (gefunden: ${BASH_VERSION:-unbekannt})." >&2
  echo "Unter macOS: brew install bash, danach mit \"\$(brew --prefix)/bin/bash\" $0 … starten." >&2
  exit 1
fi

set -euo pipefail

# ─── Konstanten ──────────────────────────────────────────────────────────────

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SOURCE_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"  # /root/.openclaw
PLUGIN_SRC="$SOURCE_DIR/extensions/memory-lancedb-namespaced"
STOCK_SRC="$SOURCE_DIR/extensions/memory-lancedb-stock"
DOC_FILES=("README.md" "CHANGELOG.md" "how-to-memory.md" "how-to-memory-perfect.md" "HOW-TO-OBSIDIAN.md" "HOW-TO-UPDATE.md")
GC_SCRIPT="$SOURCE_DIR/scripts/memory-gc.mjs"
MIN_OPENCLAW_VERSION="2026.5.10-beta.5"
PLUGIN_ID="memory-lancedb-namespaced"
EXIT_PLUGIN_BLOCKED=3
INSTALLER_CONFIG_HELPER="$SOURCE_DIR/scripts/lib/installer-config.mjs"
AGENTS_PATCHER_HELPER="$SOURCE_DIR/scripts/lib/patch-agents-memory-instructions.mjs"
INSTALL_LOG_FILE="plur1bus-install-log.jsonl"

RED='\033[0;31m'; YELLOW='\033[1;33m'; GREEN='\033[0;32m'; CYAN='\033[0;36m'; RESET='\033[0m'
BOLD='\033[1m'

# ─── Hilfsfunktionen ─────────────────────────────────────────────────────────

info()    { echo -e "${CYAN}[info]${RESET} $*"; }
ok()      { echo -e "${GREEN}[ok]${RESET}   $*"; }
warn()    { echo -e "${YELLOW}[warn]${RESET} $*"; }
error()   { echo -e "${RED}[error]${RESET} $*" >&2; }
step()    { echo -e "\n${BOLD}▶ $*${RESET}"; }
dryrun()  { echo -e "${YELLOW}[dry-run]${RESET} $*"; }

usage() {
  cat <<EOF
Verwendung: $0 [--dry-run] [--update-plugin-only] [--rollback] [ziel]

Ziele:
  Lokal:              $0 /home/user/.openclaw
  Remote:             $0 user@host:/home/user/.openclaw
  Auto-Erkennung:     $0

Optionen:
  --dry-run              Vorschau ohne Änderungen
  --update-plugin-only   Plugin-Dateien und Registry aktualisieren; Reminder nur bei ausdrücklicher Modellwahl ändern
  --rollback             Letzten Snapshot wiederherstellen (Gateway vorher stoppen)
  --accept-defaults      Keine Prompts; Recommended/Full-Experience-Defaults verwenden
  --non-interactive      Alias für --accept-defaults
  --reminder-model MODE  jev, d1-2b, kev-4b, parser oder none (vorhandene Einstellung/Vorgabe)
  --accept-lfm-licence   LFM-Lizenz für d1-2B ausdrücklich akzeptieren (auch PLUR1BUS_ACCEPT_LFM_LICENSE=1)
  --legacy-host-cron     Legacy-User-Crontab-Job für GC explizit einrichten
  -h, --help             Diese Hilfe anzeigen

Exit-Codes:
  0  erfolgreich
  1  abgebrochen, die Meldung nennt den Grund
  2  ungültige Option oder mehr als ein Ziel
  $EXIT_PLUGIN_BLOCKED  installiert, aber openclaw.json schließt PLUR1BUS aus (Grund und Befehl stehen in der Ausgabe)
     Bei --update-plugin-only ist das nur eine Warnung mit Exit-Code 0.
EOF
}

version_ge() {
  local have="$1" need="$2"
  [[ -z "$have" || -z "$need" ]] && return 1

  local have_rank need_rank
  have_rank=$(version_rank "$have") || return 1
  need_rank=$(version_rank "$need") || return 1
  [[ "$have_rank" -ge "$need_rank" ]]
}

version_rank() {
  local version="$1"
  local major minor patch beta patch_release prerelease_rank
  version="${version#v}"
  if [[ "$version" =~ ^([0-9]{4})\.([0-9]{1,2})\.([0-9]{1,2})(-beta\.([0-9]+))?(-([0-9]+))?$ ]]; then
    major="${BASH_REMATCH[1]}"
    minor="${BASH_REMATCH[2]}"
    patch="${BASH_REMATCH[3]}"
    beta="${BASH_REMATCH[5]:-}"
    patch_release="${BASH_REMATCH[7]:-0}"
    if [[ -n "$beta" ]]; then
      prerelease_rank="$beta"
    else
      # Stable releases on the same date are newer than all beta builds.
      prerelease_rank=$((100000 + patch_release))
    fi
    printf '%04d%02d%02d%06d\n' "$major" "$minor" "$patch" "$prerelease_rank"
    return 0
  fi
  return 1
}

display_default() {
  local prompt_text="$1" default_val="${2:-}"
  if [[ "$prompt_text" =~ ([Kk]ey|[Ss]ecret|API) && -n "$default_val" && "$default_val" != \$\{* ]]; then
    printf '%s' '***'
  else
    printf '%s' "$default_val"
  fi
}

confirm() {
  local prompt="$1" default="${2:-y}"
  local yn
  if [[ "$DRY_RUN" == "1" ]]; then
    dryrun "Würde Ja/Nein fragen: $prompt (default=$default)"
    [[ "$default" =~ ^[Yy]$ ]]
    return $?
  fi
  if [[ "$NON_INTERACTIVE" == "1" ]]; then
    info "Non-interactive: $prompt (default=$default)"
    [[ "$default" =~ ^[Yy]$ ]]
    return $?
  fi
  read -rp "$prompt [y/n, default=$default]: " yn || return 1
  yn="${yn:-$default}"
  [[ "$yn" =~ ^[Yy]$ ]]
}

prompt_choice() {
  local var_name="$1" prompt_text="$2" default_val="$3"
  shift 3
  local choices=("$@")
  local val valid
  if [[ "$DRY_RUN" == "1" ]]; then
    dryrun "Würde Auswahl fragen: $prompt_text (default=$default_val; Optionen: ${choices[*]})"
    printf -v "$var_name" '%s' "$default_val"
    return 0
  fi
  if [[ "$NON_INTERACTIVE" == "1" ]]; then
    info "Non-interactive: $prompt_text -> $default_val"
    printf -v "$var_name" '%s' "$default_val"
    return 0
  fi
  while true; do
    read -rp "  $prompt_text [${default_val}] (${choices[*]}): " val || return 1
    val="${val:-$default_val}"
    valid=0
    for choice in "${choices[@]}"; do
      [[ "$val" == "$choice" ]] && valid=1 && break
    done
    if [[ "$valid" == "1" ]]; then
      printf -v "$var_name" '%s' "$val"
      return 0
    fi
    warn "Ungültige Auswahl: $val"
  done
}

prompt_secret() {
  local var_name="$1" prompt_text="$2" default_hint="${3:-}"
  local val
  if [[ -n "$default_hint" ]]; then
    echo -e "  ${CYAN}$prompt_text${RESET} [$(display_default "$prompt_text" "$default_hint")]:"
  else
    echo -e "  ${CYAN}$prompt_text${RESET}:"
  fi
  if [[ "$DRY_RUN" == "1" ]]; then
    dryrun "Würde Secret abfragen: $prompt_text"
    printf -v "$var_name" '%s' "$default_hint"
    return 0
  fi
  if [[ "$NON_INTERACTIVE" == "1" ]]; then
    info "Non-interactive: Secret-Prompt übersprungen: $prompt_text"
    printf -v "$var_name" '%s' "$default_hint"
    return 0
  fi
  read -rs val || return 1
  echo
  val="${val:-$default_hint}"
  printf -v "$var_name" '%s' "$val"
}

prompt_input() {
  local var_name="$1" prompt_text="$2" default_val="${3:-}"
  local val
  if [[ "$DRY_RUN" == "1" ]]; then
    dryrun "Würde Eingabe abfragen: $prompt_text [$(display_default "$prompt_text" "$default_val")]"
    printf -v "$var_name" '%s' "$default_val"
    return 0
  fi
  if [[ "$NON_INTERACTIVE" == "1" ]]; then
    info "Non-interactive: $prompt_text -> $(display_default "$prompt_text" "$default_val")"
    printf -v "$var_name" '%s' "$default_val"
    return 0
  fi
  read -rp "  $prompt_text [$(display_default "$prompt_text" "$default_val")]: " val || return 1
  val="${val:-$default_val}"
  printf -v "$var_name" '%s' "$val"
}

# Setzt OBSIDIAN_VAULT_PATH. Der erste Pfad ist die Vorgabe, bei mehreren gelten
# auch ihre Nummern. Die Bridge löst einen relativen Pfad gegen ihr eigenes
# Arbeitsverzeichnis auf, deshalb kommt keiner in die Config.
prompt_vault_path() {
  local prompt_text="$1"
  shift
  while true; do
    prompt_input OBSIDIAN_VAULT_PATH "$prompt_text" "$1" || return 1
    if (($# > 1)) && [[ "$OBSIDIAN_VAULT_PATH" =~ ^[1-9][0-9]{0,2}$ ]] && ((OBSIDIAN_VAULT_PATH <= $#)); then
      OBSIDIAN_VAULT_PATH="${!OBSIDIAN_VAULT_PATH}"
    fi
    case "$OBSIDIAN_VAULT_PATH" in
      "~/"*) OBSIDIAN_VAULT_PATH="$TARGET_HOME/${OBSIDIAN_VAULT_PATH#"~/"}" ;;
    esac
    # Ohne Rückfrage käme dieselbe Vorgabe immer wieder.
    [[ "$OBSIDIAN_VAULT_PATH" != /* && "$NON_INTERACTIVE$DRY_RUN" == "00" ]] || return 0
    warn "Bitte einen absoluten Pfad oder einen mit ~/ angeben$( (($# < 2)) || echo ", oder eine Nummer von 1 bis $#"): $OBSIDIAN_VAULT_PATH"
  done
}

# ─── Remote/Lokal-Abstraktion ─────────────────────────────────────────────────

# Quotiert einen Wert für einen Befehl von run_target. Pfade aus der Config
# dürfen Leerzeichen und Apostrophe enthalten.
q() {
  printf '%q' "$1"
}

# Gibt einen Wert als JSON-String aus, für erzeugten JavaScript-Code.
json_string() {
  jq -nc --arg value "$1" '$value'
}

# Führt einen Befehl auf dem Ziel aus (lokal oder remote)
run_target() {
  if [[ "$IS_REMOTE" == "1" ]]; then
    ssh "$SSH_HOST" "$REMOTE_ENV$1"
  else
    bash -c "$1"
  fi
}

# Angefangene Dateien auf dem Ziel. Hört der Installer vorzeitig auf, auch mit
# Strg-C, löscht er sie. Fertige Dateien tragen da längst ihren endgültigen Namen.
UNFINISHED_FILES=()
remove_unfinished_files() {
  local status=$? path
  trap '' INT TERM HUP
  for path in ${UNFINISHED_FILES[@]+"${UNFINISHED_FILES[@]}"}; do
    run_target "rm -f -- $(q "$path")" </dev/null || warn "Bitte löschen: $path"
  done
  exit "$status"
}
trap remove_unfinished_files EXIT
interrupted() {
  echo >&2
  error "Der Installer wurde unterbrochen. Starte ihn erneut, wenn er fertig werden soll."
  exit "$1"
}
exit_on_signals() {
  trap 'interrupted 130' INT
  trap 'interrupted 143' TERM
  trap 'interrupted 129' HUP
}
exit_on_signals

# Kopiert eine Datei/Verzeichnis zum Ziel
copy_to_target() {
  local src="$1" dest="$2"
  if [[ "$DRY_RUN" == "1" ]]; then
    dryrun "rsync -a '$src' '$dest'"
    return 0
  fi
  if [[ "$IS_REMOTE" == "1" ]]; then
    # Vor Version 3.2.4 zerlegt die entfernte Shell den Pfad, danach quotiert
    # rsync selbst. Mit -s kommt er in jeder Fassung unverändert an. Andere
    # rsync-Programme kennen -s nicht immer, deshalb nur, wo es nötig ist.
    if [[ "$(q "$dest")" == "$dest" ]]; then
      rsync -a --delete "$src" "${SSH_HOST}:${dest}"
    else
      rsync -a -s --delete "$src" "${SSH_HOST}:${dest}"
    fi
  else
    rsync -a --delete "$src" "$dest"
  fi
}

# Schreibt Text mit Zeilenende in eine Datei auf dem Ziel, ganz oder gar nicht:
# Der neue Stand entsteht daneben und bekommt den Namen erst, wenn er vollständig
# ist. Eine abgerissene Verbindung sieht auf dem Ziel wie das Ende der Eingabe
# aus, deshalb zählt die Länge. Rechte und ein symbolischer Link bleiben.
write_target_file() {
  local path="$1" content="$2" size
  if [[ "$DRY_RUN" == "1" ]]; then
    dryrun "Schreibe nach '$path'"
    return 0
  fi
  size=$(printf '%s\n' "$content" | wc -c)
  printf '%s\n' "$content" | run_target "file=$(q "$path"); size=$((size)); "'
    if [ -L "$file" ]; then file=$(readlink -f "$file") || exit 1; fi
    tmp=$file.tmp.$$
    trap "exit 1" HUP INT TERM
    trap "rm -f -- \"\$tmp\"" EXIT
    if [ -e "$file" ]; then cp -p "$file" "$tmp" || exit 1; fi
    cat > "$tmp" && [ $(wc -c < "$tmp") -eq $size ] && mv -f "$tmp" "$file"
  ' && return 0
  error "$path konnte nicht geschrieben werden und ist unverändert."
  return 1
}

# Hängt eine JSONL-Zeile oder Text sicher an eine Datei auf dem Ziel an.
append_target_file() {
  local path="$1" content="$2"
  if [[ "$DRY_RUN" == "1" ]]; then
    dryrun "Hänge an '$path' an"
    return 0
  fi
  if [[ "$IS_REMOTE" == "1" ]]; then
    local escaped_path
    escaped_path=$(printf '%q' "$path")
    ssh "$SSH_HOST" "cat >> $escaped_path" <<< "$content"
  else
    printf '%s\n' "$content" >> "$path"
  fi
}

# Liest eine Datei vom Ziel
read_target_file() {
  local path="$1"
  if [[ "$IS_REMOTE" == "1" ]]; then
    ssh "$SSH_HOST" "cat $(q "$path") 2>/dev/null || echo ''"
  else
    cat "$path" 2>/dev/null || echo ""
  fi
}

# Meint dieselbe Datei oder denselben Ordner auf dem Ziel, auch über Symlinks.
same_target_path() {
  [[ "$1" == "$2" ]] || run_target "[ $(q "$1") -ef $(q "$2") ]" </dev/null 2>/dev/null
}

# openclaw für die Instanz des Ziels, nicht für die in der Umgebung des Aufrufers.
target_openclaw_env() {
  printf 'OPENCLAW_STATE_DIR=%q OPENCLAW_CONFIG_PATH=%q' "$TARGET_DIR" "$TARGET_CONFIG"
}

# Pfade der Config, die OpenClaw erst mit HOME auflösen kann.
config_needs_home() {
  run_target "cat $(q "$TARGET_CONFIG")" 2>/dev/null | jq -e --arg id "$PLUGIN_ID" '
    [(.agents? | .. | objects | .workspace?), (.env? | .. | strings),
     (.plugins?.entries?[$id]?.config? | .baseDbPath?, (.obsidianBridge?.workspaces?[]?.path?))]
    | any(.[]; type == "string" and test("^\\s*~(/|$)|\\$\\{HOME\\}"))' >/dev/null 2>&1
}

# Bestimmt HOME für das Ziel. Gehört es einem anderen Benutzer, läuft der
# Installer als dieser Benutzer weiter: Sonst gehörten openclaw.json und die
# Speicherordner danach dem Aufrufer, und der Gateway könnte sie nicht nutzen.
resolve_target_account() {
  local probe uid caller owner owner_home owner_match home_match caller_home other
  probe=$(run_target "
    dir=$(q "$TARGET_DIR")
    set -- \$(ls -ldn \"\$dir\" 2>/dev/null); uid=\$3
    set -- \$(ls -ld \"\$dir\" 2>/dev/null); name=\$3
    home=
    case \$name in *[!A-Za-z0-9._-]*) ;; [A-Za-z_]*) eval \"home=~\$name\" ;; esac
    case \$home in /*) ;; *) home= ;; esac
    own=no; mine=no
    [ -n \"\$home\" ] && [ \"\$home/.openclaw\" -ef \"\$dir\" ] && own=yes
    [ \"\$HOME/.openclaw\" -ef \"\$dir\" ] && mine=yes
    [ \"\${OPENCLAW_STATE_DIR:-/dev/null}\" -ef \"\$dir\" ] && mine=yes
    [ \"\${OPENCLAW_HOME:-/dev/null}/.openclaw\" -ef \"\$dir\" ] && mine=yes
    [ -d \"\$home\" ] || home=
    printf '%s\n' \"\$uid\" \"\$(id -u)\" \"\$name\" \"\$home\" \$own \$mine \"\$HOME\"
  " </dev/null) || return 0
  { read -r uid; read -r caller; read -r owner; IFS= read -r owner_home; read -r owner_match; read -r home_match; IFS= read -r caller_home || true; } <<< "$probe"
  TARGET_HOME="$caller_home"
  # Einen fehlenden Ordner melden die Prüfungen danach.
  [[ -n "$uid" ]] || return 0

  if [[ "$uid" == "$caller" ]]; then
    [[ "$home_match" == "no" ]] || return 0
    other="$caller_home"
  else
    other="$owner_home"
  fi
  if [[ "$owner_match" == "yes" ]]; then
    TARGET_HOME="$owner_home"
  elif [[ "$TARGET_DIR" == */.openclaw ]]; then
    TARGET_HOME="${TARGET_DIR%/.openclaw}"
    [[ -n "$TARGET_HOME" ]] || TARGET_HOME=/
    if [[ -n "$other" && "$other" != "$TARGET_HOME" ]] && config_needs_home; then
      error "Das HOME des Gateways ist nicht eindeutig: $TARGET_HOME oder $other. openclaw.json nennt Pfade mit ~ oder \${HOME}."
      if [[ "$uid" == "$caller" && "$IS_REMOTE" == "0" ]]; then
        error "Starte den Installer mit HOME=$(q "$TARGET_HOME") oder, falls $other gilt, mit OPENCLAW_STATE_DIR=$(q "$TARGET_DIR"). Es wurde nichts geändert."
      else
        error "Trage dort absolute Pfade ein und starte den Installer erneut. Es wurde nichts geändert."
      fi
      exit 1
    fi
  else
    TARGET_HOME="$other"
  fi

  if [[ "$uid" == "$caller" ]]; then
    [[ "$TARGET_HOME" != "$caller_home" ]] || return 0
    info "HOME des Ziels: $TARGET_HOME"
    if [[ "$IS_REMOTE" == "1" ]]; then
      REMOTE_ENV="unset OPENCLAW_HOME OPENCLAW_STATE_DIR OPENCLAW_CONFIG_PATH OPENCLAW_WORKSPACE_DIR OPENCLAW_PROFILE; export HOME=$(q "$TARGET_HOME"); "
    else
      export HOME="$TARGET_HOME"
      unset OPENCLAW_HOME OPENCLAW_STATE_DIR OPENCLAW_CONFIG_PATH OPENCLAW_WORKSPACE_DIR OPENCLAW_PROFILE
    fi
    return 0
  fi

  if [[ "$IS_REMOTE" == "1" || "$caller" != "0" || -z "$TARGET_HOME" || ! "$owner" =~ ^[A-Za-z_] ]] || ! command -v runuser >/dev/null 2>&1; then
    error "$TARGET_DIR gehört dem Benutzer $owner (UID $uid), der Installer läuft auf dem Ziel mit UID $caller."
    error "Starte ihn als $owner. Es wurde nichts geändert."
    exit 1
  fi
  if [[ -e "$TARGET_CONFIG" ]] && ! runuser -u "$owner" -- test -r "$TARGET_CONFIG" -a -w "$TARGET_CONFIG"; then
    error "$owner kann $TARGET_CONFIG nicht lesen und schreiben, etwa nach einer früheren Installation als root."
    error "Behebe das mit: chown -R $(q "$owner") $(q "$TARGET_DIR"). Es wurde nichts geändert."
    exit 1
  fi
  local needed readable=1
  for needed in "$SCRIPT_DIR/${BASH_SOURCE[0]##*/}" "$INSTALLER_CONFIG_HELPER" "$PLUGIN_SRC" "$STOCK_SRC"; do
    [[ ! -e "$needed" ]] || runuser -u "$owner" -- test -r "$needed" || readable=0
  done
  if [[ "$readable" == "0" ]]; then
    error "$TARGET_DIR gehört $owner. Der Installer muss mit diesem Benutzer laufen, der $SOURCE_DIR aber nicht lesen kann."
    error "Lege die Installationsquelle an einen für $owner lesbaren Ort und starte den Installer von dort. Es wurde nichts geändert."
    exit 1
  fi
  info "$TARGET_DIR gehört $owner. Der Installer läuft als $owner weiter."
  cd /
  exec runuser -u "$owner" -- env -i PATH="$PATH" HOME="$TARGET_HOME" USER="$owner" LOGNAME="$owner" \
    TERM="${TERM:-dumb}" LANG="${LANG:-C.UTF-8}" XDG_RUNTIME_DIR="/run/user/$uid" \
    PLUR1BUS_ACCEPT_LFM_LICENSE="$ACCEPT_LFM_LICENSE" \
    PLUR1BUS_ACCEPT_NONCOMMERCIAL_LICENSE="${PLUR1BUS_ACCEPT_NONCOMMERCIAL_LICENSE:-0}" \
    bash "$SCRIPT_DIR/${BASH_SOURCE[0]##*/}" ${OPTIONS[@]+"${OPTIONS[@]}"} "$TARGET_DIR"
}

# Prüft, ob die Ziel-Config genau ein striktes JSON-Objekt ist. OpenClaw liest
# auch JSON5, jq nicht. Ohne diese Prüfung gälte eine bestehende Installation als neu.
require_strict_target_config() {
  local quoted_config
  printf -v quoted_config '%q' "$TARGET_CONFIG"
  if ! run_target "cat $quoted_config" | jq -es 'length == 1 and (.[0] | type == "object")' >/dev/null 2>&1; then
    error "$TARGET_CONFIG ist kein striktes JSON. Der Installer kann Kommentare, überzählige Kommas und Schlüssel ohne Anführungszeichen nicht erhalten."
    error "Entferne sie und starte den Installer erneut. Es wurde nichts geändert."
    return 1
  fi
  if ! run_target "jq -e . $quoted_config >/dev/null" 2>/dev/null; then
    error "jq fehlt auf dem Ziel oder kann $TARGET_CONFIG nicht lesen. Es wurde nichts geändert."
    return 1
  fi
  # Schlüssel neben einem $include überdecken dessen Inhalt. Der Installer sieht
  # ihn nicht und würde die vorhandenen Werte durch Vorgaben ersetzen.
  local included
  included=$(run_target "cat $quoted_config" | jq -r --arg id "$PLUGIN_ID" '
    def part($name; $value): if ($value | [.. | objects | has("$include")] | any) then $name else empty end;
    [(if has("$include") then "oberste Ebene" else empty end),
     (.plugins? | objects
       | (if has("$include") then "plugins" else empty end),
         part("plugins.slots"; .slots?),
         (.entries? | objects
           | (if has("$include") then "plugins.entries" else empty end),
             part("plugins.entries." + $id; .[$id]?),
             part("plugins.entries.active-memory"; .["active-memory"]?))),
     part("agents"; .agents?)]
    | join(", ")')
  if [[ -n "$included" ]]; then
    error "$TARGET_CONFIG bindet Teile per \$include ein ($included). Der Installer kann sie nicht lesen und würde sie überdecken."
    error "Trage diese Teile direkt ein oder nutze --update-plugin-only. Es wurde nichts geändert."
    return 1
  fi
}

# Nennt den Grund, aus dem OpenClaw das Plugin mit dieser Config nicht lädt, und
# den Befehl dagegen. Leer, wenn nichts im Weg steht.
plugin_blocker() {
  run_target "cat $(q "$TARGET_CONFIG")" 2>/dev/null | jq -r --arg id "$PLUGIN_ID" '
    def text: if type == "string" then gsub("^\\s+|\\s+$"; "") else "" end;
    (.plugins? // {}) as $plugins
    | if [., $plugins, ($plugins.slots? // {}), ($plugins.entries? // {})] | any(has("$include"))
        then "Der Ladezustand ist wegen $include nicht prüfbar. Prüfe ihn mit: openclaw plugins inspect " + $id
      elif $plugins.enabled == false
        then "Plugins sind abgeschaltet. Einschalten: openclaw config set plugins.enabled true"
      elif any($plugins.deny[]?; text == $id)
        then "plugins.deny sperrt " + $id + ". Entferne den Eintrag."
      elif (($plugins.allow? // []) | length > 0 and all(.[]; text != $id))
        then "plugins.allow enthält " + $id + " nicht. Ergänze den Eintrag."
      elif $plugins.entries[$id]?.enabled == false
        then "Der Plugin-Eintrag ist abgeschaltet. Einschalten: openclaw config set plugins.entries." + $id + ".enabled true"
      elif ($plugins.slots?.memory? | text) != $id
        then "plugins.slots.memory steht auf \"" + (($plugins.slots?.memory? | text) | if . == "" then "memory-core" else . end)
          + "\". OpenClaw lädt nur dieses Speicher-Plugin. Umstellen: openclaw config set plugins.slots.memory " + $id
      else empty end' || echo "Der Ladezustand ist aus $TARGET_CONFIG nicht lesbar. Prüfe ihn mit: openclaw plugins inspect $PLUGIN_ID"
}

# Bis 7.29.3 legte der Installer plugins.allow selbst an und sperrte damit alle
# übrigen mitgelieferten Plugins. Eine gewollte Liste sieht genauso aus.
warn_installer_allowlist() {
  if run_target "cat $(q "$TARGET_CONFIG")" 2>/dev/null | jq -e --arg id "$PLUGIN_ID" '
      .plugins.allow | length > 0 and all(.[]; . == $id or . == "active-memory")' >/dev/null 2>&1; then
    warn "plugins.allow lässt nur PLUR1BUS und active-memory zu. OpenClaw sperrt damit alle anderen Plugins, auch mitgelieferte wie browser."
    warn "Stammt die Liste von einem früheren Installer, entferne sie: openclaw config unset plugins.allow"
  fi
}

# Ersetzt openclaw.json auf dem Ziel. Eine Ausgabe, die keine Config ist, etwa
# eine leere, bleibt draußen.
write_target_config() {
  if ! jq -e 'type == "object"' <<< "$1" >/dev/null 2>&1; then
    error "$TARGET_CONFIG konnte nicht geändert werden und ist unverändert."
    return 1
  fi
  write_target_file "$TARGET_CONFIG" "$1"
}

# Schreibt die lokale Config neu. Argumente: jq-Optionen und Filter, ohne Datei.
patch_local_config() {
  local config
  config=$(jq "$@" "$TARGET_CONFIG") || config=""
  write_target_config "$config"
}

# Aktualisiert die OpenClaw-Plugin-Registry, damit Versionsanzeigen nicht aus
# plugins/installs.json veralten, nachdem Dateien direkt kopiert wurden.
refresh_plugin_registry() {
  if [[ "$DRY_RUN" == "1" ]]; then
    dryrun "openclaw plugins registry --refresh"
    return 0
  fi
  if ! run_target "command -v openclaw >/dev/null 2>&1"; then
    warn "openclaw CLI nicht gefunden — Plugin-Registry nicht aktualisiert"
    return 0
  fi
  if run_target "$(target_openclaw_env) openclaw plugins registry --refresh >/dev/null"; then
    ok "OpenClaw Plugin-Registry aktualisiert"
  else
    warn "OpenClaw Plugin-Registry konnte nicht aktualisiert werden"
  fi
}

# ─── Reminder-Erkennung ──────────────────────────────────────────────────────

reminder_runtime_supported() {
  # Das Artefaktverzeichnis stammt aus dem Quell-Plugin, die Plattformprüfung
  # läuft auf dem Ziel (auch bei einer Installation per SSH).
  local artifacts="$PLUGIN_SRC/lib/local-decision/artifacts.js"
  [[ -f "$artifacts" ]] || return 1
  {
    cat "$artifacts"
    printf '\nconsole.log(runtimeArtifact() ? "yes" : "no");\n'
  } | run_target 'node --input-type=module -' 2>/dev/null | grep -Fxq yes
}

target_dotenv_has() {
  local dotenv
  printf -v dotenv '%q' "$TARGET_DIR/.env"
  run_target "node -e '
    const fs = require(\"node:fs\");
    const name = process.argv[2];
    const path = process.argv[1];
    const stat = fs.statSync(path, {throwIfNoEntry: false});
    if (!stat?.isFile() || stat.size > 1048576) process.exit(1);
    const env = require(\"node:util\").parseEnv(fs.readFileSync(path, \"utf8\"));
    process.exitCode = env[name]?.trim() ? 0 : 1;
  ' $dotenv $1" </dev/null >/dev/null 2>&1
}

show_lfm_license() {
  info "LFM Open License v1.0: Kommerzielle Nutzung nur unter 10 Mio. USD Jahresumsatz."
  info "https://huggingface.co/LiquidAI/d1-2B-GGUF/blob/4a181094d1b6addfaa3a0956f78e7ab2aa406a0c/LICENSE"
}

select_reminder_model() {
  local selection default_choice=4 recommendation="" key_available=0
  local choices=(1 4)
  if [[ -z "$REMINDER_MODEL" && ( "$NON_INTERACTIVE" == "1" || "$UPDATE_ONLY" == "1" ) ]]; then
    REMINDER_MODEL=none
  fi
  if [[ "$DRY_RUN" == "1" ]]; then
    case "$REMINDER_MODEL" in
      "") dryrun "Würde nach dem Embedding die Reminder-Erkennung abfragen und die Auswahl anwenden." ;;
      none) dryrun "Reminder-Erkennung: Plugin-Vorgabe oder vorhandene Einstellung beibehalten." ;;
      jev|parser) dryrun "Würde die Reminder-Erkennung auf $REMINDER_MODEL einstellen." ;;
      d1-2b|kev-4b)
        if [[ "$REMINDER_MODEL" == "d1-2b" && "$ACCEPT_LFM_LICENSE" == "0" ]]; then
          dryrun "d1-2b benötigt die Bestätigung der LFM-Lizenz."
          show_lfm_license
        fi
        dryrun "Würde Plattform und freien Platz prüfen, den Gateway starten und $REMINDER_MODEL nach Selftest per Decision-CLI herunterladen und aktivieren."
        ;;
    esac
    return 0
  fi

  if [[ -z "$REMINDER_MODEL" ]]; then
    local quoted_config
    printf -v quoted_config '%q' "$TARGET_CONFIG"
    if run_target 'case ${TYPESAFE_API_KEY:-} in *[![:space:]]*) exit 0 ;; *) exit 1 ;; esac' 2>/dev/null || target_dotenv_has TYPESAFE_API_KEY ||
      run_target "jq -e '(.plugins.entries[\"memory-lancedb-namespaced\"].config.reminders.jev // {}) as \$jev
        | [.env.TYPESAFE_API_KEY, .env.vars.TYPESAFE_API_KEY,
          (if (\$jev.baseUrl // \"\") == \"\" then \$jev.apiKey else null end)]
        | any(.[]; type == \"object\" or (type == \"string\" and test(\"\\\\S\")))' $quoted_config >/dev/null" 2>/dev/null; then
      key_available=1
    fi
    if reminder_runtime_supported; then
      choices=(1 2 3 4)
      default_choice=2
    fi
    [[ "$key_available" == "0" ]] || default_choice=1
    step "Reminder-Erkennung"
    info "Ein Decision-Modell erkennt Erinnerungsbitten in Nutzernachrichten."
    [[ "$key_available" == "0" ]] || recommendation=" (empfohlen)"
    info "  1) Jev (TypeSafe)$recommendation – schnell, Cloud, mit TypeSafe-Schlüssel."
    if [[ "${#choices[@]}" == "4" ]]; then
      recommendation=""
      [[ "$key_available" == "1" ]] || recommendation=" (empfohlen ohne TypeSafe-Schlüssel)"
      info "  2) LiquidAI d1-2B$recommendation – 1,1 GB, rund 10 s je Nachricht auf 6 CPU-Threads."
      show_lfm_license
      info "  3) Kev-4B – Apache-2.0, 3 GB, etwa fünfmal langsamer als d1-2B."
    else
      warn "Für das Ziel gibt es kein passendes llama.cpp-Paket. Lokale Modelle werden nicht angeboten."
    fi
    info "  4) Nur Zeitparser – keine Erkennung per Modell."
    if run_target "jq -e '.plugins.entries[\"memory-lancedb-namespaced\"].config.reminders.decider | strings' $quoted_config >/dev/null" 2>/dev/null; then
      info "  5) Bisherige Einstellung behalten."
      choices+=(5)
      default_choice=5
    fi
    if ! prompt_choice selection "Reminder-Erkennung" "$default_choice" "${choices[@]}"; then
      REMINDER_MODEL=none
      return 0
    fi
    case "$selection" in
      1) REMINDER_MODEL=jev ;;
      2) REMINDER_MODEL=d1-2b ;;
      3) REMINDER_MODEL=kev-4b ;;
      4) REMINDER_MODEL=parser ;;
      5) REMINDER_MODEL=none ;;
    esac
  fi

  if [[ "$REMINDER_MODEL" == "jev" && "$NON_INTERACTIVE" == "0" && "$UPDATE_ONLY" == "0" ]]; then
    info 'Eingabetaste übernimmt einen vorhandenen Jev-Schlüssel oder den Verweis auf TYPESAFE_API_KEY.'
    prompt_secret REMINDER_API_KEY "TypeSafe API Key" || REMINDER_API_KEY=""
  fi
  if [[ "$REMINDER_MODEL" == "d1-2b" && "$ACCEPT_LFM_LICENSE" == "0" ]]; then
    if [[ "$NON_INTERACTIVE" == "0" && "$UPDATE_ONLY" == "0" ]]; then
      [[ -n "${selection:-}" ]] || show_lfm_license
      if confirm "LFM Open License v1.0 für d1-2B ausdrücklich akzeptieren?" "n"; then
        ACCEPT_LFM_LICENSE=1
      fi
    fi
    if [[ "$ACCEPT_LFM_LICENSE" == "0" ]]; then
      warn "d1-2B übersprungen (LFM-Lizenz nicht bestätigt). Für die Installation ohne Dialog: --accept-lfm-licence oder PLUR1BUS_ACCEPT_LFM_LICENSE=1."
      REMINDER_STATUS=skipped
    fi
  fi
}

patch_reminder_settings() {
  jq --arg model "$REMINDER_MODEL" --rawfile key <(printf '%s' "$REMINDER_API_KEY") '
    if $model == "parser" then .decider = "parser"
    elif $model == "jev" then
      .decider = "auto"
      | .jev |= (
          (. // {})
          | if (.baseUrl // "") != "" then del(.baseUrl, .model, .apiKey, .apiKeyEnv) else . end
          | if $key == "${TYPESAFE_API_KEY}" then del(.apiKey) | .apiKeyEnv = "TYPESAFE_API_KEY"
            elif ($key | test("\\S")) then del(.apiKeyEnv) | .apiKey = $key
            elif (.apiKey // "") == "" and (.apiKeyEnv // "") == "" then .apiKeyEnv = "TYPESAFE_API_KEY"
            else . end)
    else . end'
}

update_reminder_settings() {
  local quoted_config settings config
  printf -v quoted_config '%q' "$TARGET_CONFIG"
  settings=$(run_target "jq -e '.plugins.entries[\"memory-lancedb-namespaced\"].config | objects' $quoted_config" 2>/dev/null |
    jq '.reminders // {}' | patch_reminder_settings) || return 1
  # Die neuen Einstellungen kommen über stdin, damit Schlüssel nicht in
  # Argumentlisten stehen.
  config=$(run_target "jq --slurpfile reminders /dev/stdin '
      .plugins.entries[\"memory-lancedb-namespaced\"].config.reminders = \$reminders[0]
    ' $quoted_config" <<< "$settings" 2>/dev/null) || return 1
  write_target_config "$config"
}

run_reminder_cli() {
  local state args
  printf -v state '%q' "$TARGET_DIR"
  printf -v args ' %q' "$@"
  # Ein URL-Override aus gateway.env darf das gewählte lokale Profil nicht umgehen.
  run_target "cd $state && OPENCLAW_GATEWAY_URL= openclaw$args" </dev/null 2>/dev/null
}

reminder_cli_json() {
  # OpenClaw kann vor dem JSON-Bericht Plugin-Startmeldungen ausgeben.
  run_reminder_cli "$@" | sed -n '/^{/,$p'
}

check_reminder_cli_json() {
  local filter="$1"
  shift
  reminder_cli_json "$@" | jq -e "$filter" >/dev/null 2>&1
}

reminder_gateway_matches_target() {
  local config status cli daemon state
  printf -v config '%q' "$TARGET_CONFIG"
  run_target 'test -z "${OPENCLAW_GATEWAY_URL:-}"' >/dev/null 2>&1 || return 1
  if target_dotenv_has OPENCLAW_GATEWAY_URL; then return 1; fi
  run_target "jq -e '(.gateway.mode // \"local\") == \"local\"
    and ((.env.OPENCLAW_GATEWAY_URL // \"\") == \"\")
    and ((.env.vars.OPENCLAW_GATEWAY_URL // \"\") == \"\")
    and (has(\"\$include\") | not) and ((.gateway // {}) | has(\"\$include\") | not)' $config" >/dev/null 2>&1 || return 1
  # Prüfe die vom CLI und Service tatsächlich aufgelösten Pfade. Erzwungene
  # Pfade würden auch einen Gateway für ein anderes Profil passend erscheinen lassen.
  status=$(reminder_cli_json gateway status --json --no-probe) || return 1
  jq -e '.service.loaded == true and .service.targetRole != "diagnostic-only" and .portCli == null' <<< "$status" >/dev/null 2>&1 || return 1
  cli=$(jq -r '.config.cli.path // empty' <<< "$status")
  daemon=$(jq -r '.config.daemon.path // empty' <<< "$status")
  state=$(jq -r '.service.command.environment.OPENCLAW_STATE_DIR // empty' <<< "$status")
  same_target_path "$cli" "$TARGET_CONFIG" && same_target_path "$daemon" "$TARGET_CONFIG" &&
    same_target_path "${state:-$TARGET_DIR}" "$TARGET_DIR"
}

reminder_setup_failed() {
  REMINDER_STATUS=failed
  warn "Reminder-Erkennung: $1"
  warn 'Nachholen im Dashboard auf der Karte „Reminder-Erkennung“ oder per CLI für dieselbe OpenClaw-Instanz:'
  local accept=""
  if [[ "$REMINDER_MODEL" == "d1-2b" ]]; then
    accept=" --accept-license"
    info "--accept-license nur verwenden, wenn du die LFM-Lizenz akzeptierst."
  fi
  info "  openclaw plur1bus decision download --model $REMINDER_MODEL$accept --wait"
  info "  openclaw plur1bus decision switch --mode local --model $REMINDER_MODEL"
}

prepare_local_reminder_model() {
  local min_bytes=1300000000 required="1,3 GB" quoted_state free_bytes
  local license=(--accept-license)
  if [[ "$REMINDER_MODEL" == "kev-4b" ]]; then
    min_bytes=3200000000
    required="3,2 GB"
    license=()
  fi
  if ! reminder_runtime_supported; then
    reminder_setup_failed "Für das Ziel gibt es kein passendes llama.cpp-Paket."
    return 0
  fi
  printf -v quoted_state '%q' "$TARGET_DIR"
  free_bytes=$(run_target "node -e 'const fs = require(\"node:fs\").statfsSync(process.argv[1], {bigint: true}); console.log(String(fs.bavail * fs.bsize));' $quoted_state" 2>/dev/null) || free_bytes=""
  if [[ ! "$free_bytes" =~ ^[0-9]+$ ]] || (( free_bytes < min_bytes )); then
    reminder_setup_failed "Im OpenClaw-Zustandsverzeichnis sind $required freier Platz nötig. Nicht genug freier Platz ermittelt."
    return 0
  fi
  if ! reminder_gateway_matches_target; then
    reminder_setup_failed "Die Gateway-Konfiguration für dieses Ziel konnte nicht bestätigt werden. Wähle die passende OpenClaw-Instanz."
    return 0
  fi
  if ! check_reminder_cli_json '.schema == "plur1bus.selftest/1" and .ok == true' plur1bus selftest --json --state-dir "$TARGET_DIR"; then
    reminder_setup_failed "PLUR1BUS Selftest fehlgeschlagen. Prüfe den Plugin-Status."
    return 0
  fi
  if ! run_reminder_cli gateway restart >/dev/null; then
    reminder_setup_failed "Gateway konnte nicht neu gestartet werden. Starte ihn vor dem Nachholen."
    return 0
  fi
  REMINDER_GATEWAY_RESTARTED=1
  if ! check_reminder_cli_json ".supported == true and .writable == true and any(.models[]?; .id == \"$REMINDER_MODEL\")" plur1bus decision status; then
    reminder_setup_failed "Decision-Status nicht verfügbar. Prüfe den laufenden Gateway und seine Schreibrechte."
    return 0
  fi
  info "Lade $REMINDER_MODEL über den Gateway und warte auf die Modellprüfung."
  if ! check_reminder_cli_json '.ok == true' plur1bus decision download --model "$REMINDER_MODEL" "${license[@]}" --wait; then
    reminder_setup_failed "Download fehlgeschlagen."
    return 0
  fi
  if ! check_reminder_cli_json '.ok == true' plur1bus decision switch --mode local --model "$REMINDER_MODEL"; then
    reminder_setup_failed "Umschalten fehlgeschlagen."
    return 0
  fi
  REMINDER_STATUS=configured
  ok "Reminder-Erkennung mit $REMINDER_MODEL aktiviert."
}

# ─── Argument-Parsing ─────────────────────────────────────────────────────────

DRY_RUN=0
UPDATE_ONLY=0
ROLLBACK=0
LEGACY_HOST_CRON=0
NON_INTERACTIVE=0
REMINDER_MODEL=""
REMINDER_STATUS=default
REMINDER_GATEWAY_RESTARTED=0
REMINDER_API_KEY=""
ACCEPT_LFM_LICENSE=0
[[ "${PLUR1BUS_ACCEPT_LFM_LICENSE:-0}" != "1" ]] || ACCEPT_LFM_LICENSE=1
TARGET=""
OPTIONS=()

while (($#)); do
  [[ "$1" != -* ]] || OPTIONS+=("$1")
  case "$1" in
    -h|--help)          usage; exit 0 ;;
    --dry-run)            DRY_RUN=1 ;;
    --update-plugin-only) UPDATE_ONLY=1 ;;
    --rollback)           ROLLBACK=1 ;;
    --accept-defaults|--non-interactive) NON_INTERACTIVE=1 ;;
    --legacy-host-cron)    LEGACY_HOST_CRON=1 ;;
    --accept-lfm-licence)  ACCEPT_LFM_LICENSE=1 ;;
    --reminder-model)
      case "${2:-}" in
        jev|d1-2b|kev-4b|parser|none) REMINDER_MODEL="$2"; OPTIONS+=("$2"); shift ;;
        *) error "--reminder-model erwartet jev, d1-2b, kev-4b, parser oder none."; exit 2 ;;
      esac ;;
    -*)                   error "Unbekannte Option: $1"; usage; exit 2 ;;
    *)
      [[ -z "$TARGET" ]] || { error "Mehr als ein Ziel: $TARGET und $1"; usage; exit 2; }
      TARGET="$1" ;;
  esac
  shift
done

if [[ "$UPDATE_ONLY" == "1" ]]; then
  NON_INTERACTIVE=1
fi

# ─── Auto-Erkennung lokaler OpenClaw-Instanzen ────────────────────────────────

detect_local_installations() {
  local found=()
  local search_dirs=(
    "$HOME/.openclaw"
    "/root/.openclaw"
    "/home/*/.openclaw"
    "/opt/openclaw"
    "/opt/*/openclaw"
    "/srv/openclaw"
    "/var/lib/openclaw"
  )
  for pattern in "${search_dirs[@]}"; do
    for dir in $pattern; do
      [[ -f "$dir/openclaw.json" ]] && found+=("$dir")
    done
  done
  # Deduplizieren
  local seen=()
  for d in "${found[@]}"; do
    local abs
    abs=$(realpath "$d" 2>/dev/null || echo "$d")
    local already=0
    for s in "${seen[@]}"; do [[ "$s" == "$abs" ]] && already=1 && break; done
    [[ "$already" == "0" ]] && seen+=("$abs")
  done
  ((${#seen[@]} == 0)) || printf '%s\n' "${seen[@]}"
}

if [[ -z "$TARGET" ]]; then
  # Kein Ziel angegeben — lokale Instanzen suchen
  mapfile -t FOUND_INSTALLS < <(detect_local_installations)

  if [[ ${#FOUND_INSTALLS[@]} -eq 0 ]]; then
    usage
    echo
    warn "Keine lokale OpenClaw-Installation gefunden. Bitte Pfad manuell angeben."
    exit 1

  elif [[ ${#FOUND_INSTALLS[@]} -eq 1 ]]; then
    echo -e "${BOLD}Gefundene OpenClaw-Installation:${RESET}"
    echo "  ${FOUND_INSTALLS[0]}"
    echo
    if [[ "$NON_INTERACTIVE" == "1" || "$DRY_RUN" == "1" ]]; then
      info "Verwende gefundene Installation ${FOUND_INSTALLS[0]}"
      TARGET="${FOUND_INSTALLS[0]}"
    else
      read -rp "Diese Installation verwenden? [Y/n]: " yn
      yn="${yn:-y}"
      if [[ ! "$yn" =~ ^[Yy]$ ]]; then
        read -rp "Pfad manuell eingeben: " TARGET
      else
        TARGET="${FOUND_INSTALLS[0]}"
      fi
    fi

  else
    echo -e "${BOLD}Mehrere OpenClaw-Installationen gefunden:${RESET}"
    echo
    for i in "${!FOUND_INSTALLS[@]}"; do
      # Version aus openclaw.json lesen falls vorhanden
      ver=$(python3 -c "
import json, sys
try:
    d = json.load(open('${FOUND_INSTALLS[$i]}/openclaw.json'))
    print(d.get('meta',{}).get('lastTouchedVersion','?'))
except: print('?')
" 2>/dev/null || echo "?")
      echo "  [$((i+1))] ${FOUND_INSTALLS[$i]}  (v${ver})"
    done
    echo "  [m] Pfad manuell eingeben"
    echo
    if [[ "$NON_INTERACTIVE" == "1" || "$DRY_RUN" == "1" ]]; then
      TARGET="${FOUND_INSTALLS[0]}"
      info "Verwende erste gefundene Installation $TARGET"
    else
      while true; do
        read -rp "Auswahl [1-${#FOUND_INSTALLS[@]}]: " sel
        if [[ "$sel" == "m" ]]; then
          read -rp "Pfad: " TARGET
          break
        elif [[ "$sel" =~ ^[0-9]+$ ]] && (( sel >= 1 && sel <= ${#FOUND_INSTALLS[@]} )); then
          TARGET="${FOUND_INSTALLS[$((sel-1))]}"
          break
        else
          warn "Ungültige Auswahl. Bitte Zahl zwischen 1 und ${#FOUND_INSTALLS[@]} eingeben."
        fi
      done
    fi
  fi

  [[ -z "$TARGET" ]] && { error "Kein Ziel gewählt."; exit 1; }
fi

# ─── Ziel analysieren ─────────────────────────────────────────────────────────

IS_REMOTE=0
SSH_HOST=""
REMOTE_ENV=""
TARGET_DIR=""
TARGET_HOME=""

if [[ "$TARGET" == *":"* ]]; then
  IS_REMOTE=1
  SSH_HOST="${TARGET%%:*}"
  TARGET_DIR="${TARGET#*:}"
else
  # Normalize local path — prevents traversal via symlinks or relative components
  TARGET_DIR="$(realpath -m "$TARGET" 2>/dev/null || echo "$TARGET")"
fi

TARGET_CONFIG="$TARGET_DIR/openclaw.json"

# ─── Header ───────────────────────────────────────────────────────────────────

echo -e "\n${BOLD}╔══════════════════════════════════════════════════════════╗${RESET}"
echo -e "${BOLD}║   memory-lancedb-namespaced — Installationsskript        ║${RESET}"
echo -e "${BOLD}╚══════════════════════════════════════════════════════════╝${RESET}"
echo
info "Quelle:  $SOURCE_DIR"
if [[ "$IS_REMOTE" == "1" ]]; then
  info "Ziel:    $SSH_HOST:$TARGET_DIR (remote)"
else
  info "Ziel:    $TARGET_DIR (lokal)"
fi
[[ "$DRY_RUN" == "1" ]] && warn "DRY-RUN-Modus — keine Änderungen werden vorgenommen."
[[ "$UPDATE_ONLY" == "1" ]] && info "UPDATE-PLUGIN-ONLY-Modus — Reminder-Änderungen nur bei ausdrücklicher Modellwahl."
[[ "$ROLLBACK" == "1" ]] && warn "ROLLBACK-Modus — stellt letzten Snapshot wieder her."
[[ "$LEGACY_HOST_CRON" == "1" ]] && warn "LEGACY-HOST-CRON-Modus — User-Crontab-Job für GC wird explizit eingerichtet."
echo
resolve_target_account

# ─── Rollback: Schnellpfad ────────────────────────────────────────────────────

if [[ "$ROLLBACK" == "1" ]]; then
  step "Rollback"

  SNAPSHOT_DIR="$TARGET_DIR/memory/.snapshots"
  LATEST_SNAP=$(run_target "ls -t $(q "$SNAPSHOT_DIR")/*.tar.gz 2>/dev/null | head -1" 2>/dev/null || echo "")

  if [[ -z "$LATEST_SNAP" ]]; then
    error "Kein Snapshot gefunden unter $SNAPSHOT_DIR"
    exit 1
  fi

  info "Neuester Snapshot: $LATEST_SNAP"

  # Zum Snapshot gehört die Sicherung mit demselben Zeitstempel. Bis 7.29.3 entstand
  # sie erst später im selben Lauf und trägt den nächsten. Eine ältere stammt aus
  # einem früheren Lauf. OpenClaw legt daneben eigene an (.bak.1 und weitere).
  MATCHING_BAK=""
  SNAP_STAMP=$(basename "$LATEST_SNAP" .tar.gz)
  SNAP_STAMP="${SNAP_STAMP#lancedb-}"
  if [[ "$SNAP_STAMP" =~ ^[0-9]{8}-[0-9]{6}$ ]]; then
    while IFS= read -r backup; do
      if [[ -n "$backup" && ! "${backup##*.bak.}" < "$SNAP_STAMP" ]]; then
        MATCHING_BAK="$backup"
        break
      fi
    done < <(run_target "ls $(q "$TARGET_CONFIG.bak.")[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9] 2>/dev/null | LC_ALL=C sort" </dev/null || true)
  fi
  [[ -n "$MATCHING_BAK" ]] || warn "Zu diesem Snapshot gibt es keine Sicherung von openclaw.json. Die Config bleibt, wie sie ist."

  # Snapshots eines Speichers außerhalb des Standardorts nennen ihn in einer
  # Datei daneben. Alle anderen stammen aus memory/lancedb-namespaced.
  STORE_PATH=$(read_target_file "${LATEST_SNAP%.tar.gz}.store")
  [[ -n "$STORE_PATH" ]] || STORE_PATH="$TARGET_DIR/memory/lancedb-namespaced"
  # Seit 7.29.5: die aktive Generation und die Ordner außerhalb des Speichers.
  SNAP_CONTENT=$(read_target_file "${LATEST_SNAP%.tar.gz}.json")
  [[ -n "$SNAP_CONTENT" ]] || SNAP_CONTENT='{}'
  STORE_NAME=$(jq -r --arg name "$(basename "$STORE_PATH")" '.folder // $name' <<< "$SNAP_CONTENT")

  if [[ "$DRY_RUN" == "1" ]]; then
    [[ -z "$MATCHING_BAK" ]] || dryrun "cp '$MATCHING_BAK' '$TARGET_DIR/openclaw.json'"
    dryrun "Würde '$LATEST_SNAP' daneben entpacken, spätere Löschungen erneut anwenden und gegen '$STORE_PATH' tauschen"
    while IFS= read -r path; do
      [[ -z "$path" ]] || dryrun "Würde ebenso '$path' zurückspielen"
    done < <(jq -r '.places[]?.path' <<< "$SNAP_CONTENT")
  else
    command -v jq &>/dev/null || { error "Voraussetzung fehlt: 'jq' nicht gefunden."; exit 1; }

    # Ein laufender Gateway schreibt weiter in den alten Speicher.
    GATEWAY_STATUS=$(reminder_cli_json gateway status --json --no-probe || true)
    GATEWAY_DAEMON=$(jq -r '.config.daemon.path // empty' <<< "$GATEWAY_STATUS" 2>/dev/null || true)
    GATEWAY_CLI=$(jq -r '.config.cli.path // empty' <<< "$GATEWAY_STATUS" 2>/dev/null || true)
    DAEMON_MATCHES=0
    CLI_MATCHES=0
    [[ -z "$GATEWAY_DAEMON" ]] || ! same_target_path "$GATEWAY_DAEMON" "$TARGET_CONFIG" || DAEMON_MATCHES=1
    [[ -z "$GATEWAY_CLI" ]] || ! same_target_path "$GATEWAY_CLI" "$TARGET_CONFIG" || CLI_MATCHES=1
    if jq -e --arg daemon "$DAEMON_MATCHES" --arg cli "$CLI_MATCHES" '
        ($daemon == "1" and .service.runtime.status == "running")
        or ($cli == "1" and .port.status == "busy")' <<< "$GATEWAY_STATUS" >/dev/null 2>&1; then
      error "Der Gateway dieser Installation läuft. Stoppe ihn (systemctl --user stop openclaw-gateway.service) und starte den Rollback erneut."
      exit 1
    elif [[ "$DAEMON_MATCHES" == "0" && "$CLI_MATCHES" == "0" ]]; then
      warn "Der Gateway-Status dieser Installation konnte nicht geprüft werden. Der Gateway dieser Installation muss gestoppt sein."
    fi

    # Prüfsummen, Tausch und das erneute Anwenden späterer Löschungen übernimmt
    # snapshot-store.mjs. Es läuft dort, wo der Speicher liegt.
    SNAPSHOT_TOOL=""
    TOOL_ROOTS=("$TARGET_DIR/extensions/memory-lancedb-namespaced")
    [[ "$IS_REMOTE" == "1" ]] || TOOL_ROOTS=("$PLUGIN_SRC" "$SOURCE_DIR" "${TOOL_ROOTS[@]}")
    for tool_root in "${TOOL_ROOTS[@]}"; do
      if run_target "test -f $(q "$tool_root/scripts/snapshot-store.mjs") && test -f $(q "$tool_root/lib/snapshot/reapply-tombstones.js")"; then
        SNAPSHOT_TOOL="$tool_root/scripts/snapshot-store.mjs"
        break
      fi
    done
    if [[ -z "$SNAPSHOT_TOOL" ]]; then
      error "scripts/snapshot-store.mjs fehlt auf dem Ziel. Aktualisiere zuerst das Plugin (--update-plugin-only). Es wurde nichts geändert."
      exit 1
    fi

    CONFIG_BEFORE=""
    STORE_EXISTED=0
    if run_target "test -d $(q "$STORE_PATH")"; then STORE_EXISTED=1; fi
    # Nicht unter memory: Das kann selbst der Speicher sein, der getauscht wird.
    ROLLBACK_WORK=$(run_target "mktemp -d $(q "$TARGET_DIR/.plur1bus-rollback.XXXXXX")")
    abort_rollback() {
      error "$1"
      if [[ -n "$CONFIG_BEFORE" ]]; then
        run_target "cp -p $(q "$CONFIG_BEFORE") $(q "$TARGET_CONFIG")" || error "openclaw.json liegt unter $CONFIG_BEFORE"
      fi
      run_target "rm -rf -- $(q "$ROLLBACK_WORK")" || warn "Bitte löschen: $ROLLBACK_WORK"
      # snapshot-store.mjs legt sie vor dem ersten Umbenennen an und löscht sie erst nach dem Tausch.
      if run_target "test -f $(q "$SNAPSHOT_DIR/.restore-unfinished")"; then
        error "Rollback abgebrochen. Der Tausch des Speichers ist nicht fertig geworden, der Speicher ist möglicherweise unvollständig."
        error "Starte den Gateway nicht. Starte den Rollback erneut: Er stellt zuerst den vorherigen Stand wieder her."
      elif [[ "$STORE_EXISTED" == "1" ]] && ! run_target "test -d $(q "$STORE_PATH")"; then
        error "Rollback abgebrochen. Der Speicher fehlt unter $STORE_PATH, die Meldung oben nennt seinen Ort."
      else
        error "Rollback abgebrochen. Speicher und openclaw.json sind unverändert."
      fi
      exit 1
    }
    trap 'abort_rollback "Der Rollback wurde unterbrochen."' INT TERM HUP

    if ! run_target "tar -xzf $(q "$LATEST_SNAP") -C $(q "$ROLLBACK_WORK") && test -d $(q "$ROLLBACK_WORK/$STORE_NAME")"; then
      abort_rollback "Snapshot unvollständig oder nicht lesbar: $LATEST_SNAP"
    fi
    while IFS=$'\t' read -r key file; do
      [[ -n "$key" ]] || continue
      folder="$ROLLBACK_WORK/places/$key"
      run_target "mkdir -p $(q "$folder") && tar -xzf $(q "$SNAPSHOT_DIR/$file") -C $(q "$folder")" </dev/null ||
        abort_rollback "Snapshot unvollständig oder nicht lesbar: $SNAPSHOT_DIR/$file"
    done < <(jq -r '.places[]? | "\(.key)\t\(.file)"' <<< "$SNAP_CONTENT")

    # Die alte Config gehört zum alten Speicher und nennt den Speicherort, den
    # das Anwenden der Löschungen braucht. Deshalb kommt sie zuerst.
    if [[ -n "$MATCHING_BAK" ]]; then
      saved_config="$TARGET_CONFIG.pre-rollback.$(date +%Y%m%d-%H%M%S)"
      run_target "cp -p $(q "$TARGET_CONFIG") $(q "$saved_config")" || abort_rollback "openclaw.json konnte nicht gesichert werden."
      CONFIG_BEFORE="$saved_config"
      run_target "cp $(q "$MATCHING_BAK") $(q "$TARGET_CONFIG")" || abort_rollback "openclaw.json konnte nicht zurückgesetzt werden."
    fi

    # Der übernommene Snapshot nennt die Orte, von denen er stammt. Daran prüft
    # snapshot-store.mjs, ob er zur Config gehört. Kann es die Config nicht lesen,
    # geht er nur an diese Orte zurück.
    IMPORT_SNAPSHOT=$(cat << 'NODEEOF'
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const [tool, stateDir, work, copy, store, text] = process.argv.slice(2);
const content = JSON.parse(text);
const load = (path) => import(pathToFileURL(join(dirname(tool), "..", path)).href);
try {
  const { configuredStoreRoot, configuredWriterRoot, readPluginConfigFile } = await load("lib/store-location.js");
  const { createSnapshot } = await load("lib/snapshot/store-snapshot.js");
  const real = (path) => (existsSync(path) ? realpathSync(path) : resolve(path));
  let config;
  try { config = readPluginConfigFile(stateDir); } catch (error) { console.error(`snapshot-store: warning: ${error.message}`); }
  if (config?.baseDbPath && ![configuredStoreRoot(config, stateDir), configuredWriterRoot(config, stateDir)].some((path) => real(path) === real(store))) {
    throw new Error(`The snapshot holds ${store}, openclaw.json names ${configuredStoreRoot(config, stateDir)}`);
  }
  const places = content.places ?? [];
  const { id, dir } = await createSnapshot({ stateDir, baseDbPath: join(work, copy), label: "installer-rollback", configured: false,
    excludeStoreNames: content.excluded ?? [], live: { places: places.map(({ key }) => ({ key, path: join(work, "places", key) })), registryDir: join(work, "registry") } });
  const file = join(dir, "snapshot.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  if (places.length > 0 && manifest.places?.length !== places.length) throw new Error("The plugin on the target is too old for this snapshot. Update it first (--update-plugin-only)");
  delete manifest.activeGeneration;
  Object.assign(manifest, { baseDbPath: store, configured: true, places: places.map(({ key, path }) => ({ key, path })) },
    "activeGeneration" in content ? { activeGeneration: content.activeGeneration } : {});
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  // The deletions lie next to the path as configured. Only the config names it for sure.
  console.log(JSON.stringify({ id, target: config ? real(store) : store }));
} catch (error) {
  console.error(`snapshot-store: ${error.message}`);
  process.exitCode = 1;
}
NODEEOF
)
    # Ohne baseDbPath liegt der Speicher im HOME des Gateways, auch bei einem anderen State-Verzeichnis.
    TOOL_ENV=""
    if [[ "$STORE_PATH" == "$TARGET_HOME/.openclaw/memory/lancedb-namespaced" ]]; then TOOL_ENV="OPENCLAW_STATE_DIR=$(q "$TARGET_DIR") "; fi
    IMPORTED=$(run_target "${TOOL_ENV}node --input-type=module - $(q "$SNAPSHOT_TOOL") $(q "$TARGET_DIR") $(q "$ROLLBACK_WORK") $(q "$STORE_NAME") $(q "$STORE_PATH") $(q "$SNAP_CONTENT")" <<< "$IMPORT_SNAPSHOT") ||
      abort_rollback "Der Snapshot konnte nicht übernommen werden."
    RESTORE_STATUS=0
    # Ab hier passen Speicher und Config erst nach dem Tausch wieder zusammen.
    trap '' INT TERM HUP
    RESTORED=$(run_target "${TOOL_ENV}node $(q "$SNAPSHOT_TOOL") restore --state-dir $(q "$TARGET_DIR") --base-db-path $(q "$(jq -r '.target' <<< "$IMPORTED")") --id $(q "$(jq -r '.id' <<< "$IMPORTED")") --json") || RESTORE_STATUS=$?
    if [[ "$RESTORE_STATUS" != "0" ]] && ! jq -e '.error.reason == "carry-over-incomplete"' <<< "$RESTORED" >/dev/null 2>&1; then
      if jq -e '.error.message | strings | contains("$include")' <<< "$RESTORED" >/dev/null 2>&1; then
        error "Setze den Inhalt von \$include selbst in ${MATCHING_BAK:-$TARGET_CONFIG} ein und starte den Rollback erneut."
      fi
      abort_rollback "Der Speicher konnte nicht wiederhergestellt werden."
    fi
    exit_on_signals
    run_target "rm -rf -- $(q "$ROLLBACK_WORK")" || warn "Bitte löschen: $ROLLBACK_WORK"
    [[ -z "$CONFIG_BEFORE" ]] || ok "openclaw.json wiederhergestellt aus: $MATCHING_BAK (vorherige Fassung: $CONFIG_BEFORE)"
    ok "LanceDB wiederhergestellt aus: $LATEST_SNAP"
    while IFS= read -r place; do
      [[ -z "$place" ]] || ok "Ebenso zurückgespielt: $place"
    done < <(jq -r '.result.places[]? | "\(.path) (vorher: \(.preRestorePath // "keiner"))"' <<< "$RESTORED")
    info "Seitdem gelöschte Erinnerungen bleiben gelöscht. Vorheriger Speicher: $(jq -r '.result.preRestorePath // "keiner"' <<< "$RESTORED")"
    if [[ "$RESTORE_STATUS" != "0" ]]; then
      error "Ein Teil des Speichers liegt noch im vorherigen Ordner, siehe Meldung oben."
      exit 1
    fi
  fi

  echo
  echo -e "${BOLD}Rollback abgeschlossen.${RESET}"
  echo "  Gateway starten:"
  if [[ "$IS_REMOTE" == "1" ]]; then
    echo "    ssh $SSH_HOST 'systemctl --user start openclaw-gateway.service'"
  else
    echo "    systemctl --user start openclaw-gateway.service"
  fi
  echo
  exit 0
fi

# ─── Update-Only: Schnellpfad ─────────────────────────────────────────────────

if [[ "$UPDATE_ONLY" == "1" ]]; then
  step "Plugin-Update (--update-plugin-only)"

  EXTENSIONS_DIR="$TARGET_DIR/extensions"

  if [[ "$IS_REMOTE" == "1" ]]; then
    if ! ssh -o ConnectTimeout=5 -o BatchMode=yes "$SSH_HOST" "echo ok" &>/dev/null; then
      error "SSH-Verbindung zu '$SSH_HOST' fehlgeschlagen."
      exit 1
    fi
  fi

  if [[ ! -d "$PLUGIN_SRC" ]]; then
    error "Plugin nicht gefunden: $PLUGIN_SRC"
    exit 1
  fi

  info "Kopiere memory-lancedb-namespaced..."
  copy_to_target "$PLUGIN_SRC" "$EXTENSIONS_DIR/"
  [[ "$DRY_RUN" == "1" ]] || ok "Plugin aktualisiert: $EXTENSIONS_DIR/memory-lancedb-namespaced/"
  refresh_plugin_registry
  if [[ -n "$REMINDER_MODEL" ]]; then
    select_reminder_model
    if [[ "$DRY_RUN" == "0" && "$REMINDER_STATUS" != "skipped" ]]; then
      case "$REMINDER_MODEL" in
        jev|parser)
          if update_reminder_settings; then
            ok "Reminder-Erkennung auf $REMINDER_MODEL eingestellt."
          else
            warn 'Reminder-Einstellungen konnten nicht geschrieben werden. Prüfe openclaw.json oder nutze die Dashboard-Karte „Reminder-Erkennung“.'
          fi ;;
        d1-2b|kev-4b) prepare_local_reminder_model ;;
      esac
    fi
  fi

  echo
  echo -e "${BOLD}Plugin-Update abgeschlossen.${RESET}"
  PLUGIN_BLOCKER=$(plugin_blocker)
  [[ -z "$PLUGIN_BLOCKER" ]] || warn "PLUR1BUS wird mit dieser Config nicht als aktiv bestätigt. $PLUGIN_BLOCKER"
  warn_installer_allowlist
  echo
  if [[ "$REMINDER_GATEWAY_RESTARTED" == "0" ]]; then
    echo "  Gateway neu starten:"
    if [[ "$IS_REMOTE" == "1" ]]; then
      echo "    ssh $SSH_HOST 'systemctl --user restart openclaw-gateway.service'"
    else
      echo "    systemctl --user restart openclaw-gateway.service"
    fi
  fi
  echo
  exit 0
fi

# ─── Schritt 0: Voraussetzungen prüfen ────────────────────────────────────────

step "Schritt 0: Voraussetzungen prüfen"

# Lokale Voraussetzungen
for cmd in rsync jq node; do
  if ! command -v "$cmd" &>/dev/null; then
    error "Voraussetzung fehlt: '$cmd' nicht gefunden."
    exit 1
  fi
done
ok "rsync, jq, node verfügbar"

# Plugin-Quellen vorhanden?
if [[ ! -d "$PLUGIN_SRC" ]]; then
  error "Plugin nicht gefunden: $PLUGIN_SRC"
  exit 1
fi
if [[ ! -d "$STOCK_SRC" ]]; then
  error "LanceDB stock nicht gefunden: $STOCK_SRC"
  exit 1
fi
if [[ ! -f "$INSTALLER_CONFIG_HELPER" ]]; then
  error "Installer-Config-Helper nicht gefunden: $INSTALLER_CONFIG_HELPER"
  exit 1
fi
ok "Plugin-Quellen vorhanden"

# Führt einen Befehl des Helfers aus, die Eingabe kommt über stdin. Ein Ergebnis,
# das nicht der Bedingung entspricht, ist ein Fehler, auch bei Exit-Code 0: Sonst
# stünde es als leerer Eintrag in openclaw.json.
installer_config() {
  local command="$1" condition="${2:-type == \"object\"}" output
  output=$(node "$INSTALLER_CONFIG_HELPER" "$command" --stdin) || return 1
  if ! jq -e "$condition" <<< "$output" >/dev/null 2>&1; then
    error "Der Installer-Helfer hat für $command kein brauchbares Ergebnis geliefert: $INSTALLER_CONFIG_HELPER"
    return 1
  fi
  printf '%s\n' "$output"
}
PLUGIN_ENTRY_CONDITION='type == "object" and (.config | type == "object")'

# Remote-Verbindung testen
if [[ "$IS_REMOTE" == "1" ]]; then
  if ! ssh -o ConnectTimeout=5 -o BatchMode=yes "$SSH_HOST" "echo ok" &>/dev/null; then
    error "SSH-Verbindung zu '$SSH_HOST' fehlgeschlagen. SSH-Key eingerichtet?"
    exit 1
  fi
  ok "SSH-Verbindung zu $SSH_HOST erfolgreich"
fi

# Ziel-openclaw.json vorhanden?
if ! run_target "test -f $(q "$TARGET_CONFIG")" 2>/dev/null; then
  error "Keine openclaw.json gefunden unter $TARGET_CONFIG"
  error "Ist das ein gültiges OpenClaw-Verzeichnis?"
  exit 1
fi
require_strict_target_config || exit 1
ok "openclaw.json gefunden"

# Mindestversion prüfen. CLI-Version ist maßgeblich; meta.lastTouchedVersion in
# openclaw.json kann nach Updates stale sein.
OPENCLAW_VERSION_RAW=$(run_target "openclaw --version 2>/dev/null | head -1" 2>/dev/null || true)
OPENCLAW_VERSION=$(printf '%s\n' "$OPENCLAW_VERSION_RAW" | grep -Eo '[0-9]{4}\.[0-9]{1,2}\.[0-9]{1,2}(-beta\.[0-9]+)?(-[0-9]+)?' | head -1 || true)
if [[ -z "$OPENCLAW_VERSION" ]]; then
  warn "OpenClaw-Version konnte nicht automatisch erkannt werden."
  warn "Dieses Release benötigt OpenClaw >= $MIN_OPENCLAW_VERSION."
elif version_ge "$OPENCLAW_VERSION" "$MIN_OPENCLAW_VERSION"; then
  ok "OpenClaw-Version kompatibel: $OPENCLAW_VERSION >= $MIN_OPENCLAW_VERSION"
else
  error "OpenClaw $OPENCLAW_VERSION erkannt; erforderlich ist >= $MIN_OPENCLAW_VERSION."
  error "Bitte zuerst OpenClaw aktualisieren, dann Installer erneut ausführen."
  exit 1
fi

# ─── Schritt 1: API-Keys abfragen ─────────────────────────────────────────────

step "Schritt 1: API-Keys"
echo "  Diese Keys werden in die Ziel-openclaw.json eingetragen."
echo "  Leer lassen = Umgebungsvariablen-Syntax verwenden (\${VAR})."
echo

OPENAI_KEY=""
COHERE_KEY=""
USE_MERGING="n"
USE_EMBEDDING_FALLBACK="n"
EMBEDDING_FALLBACK_KEY=""
EMBEDDING_FALLBACK_BASEURL=""
EMBEDDING_FALLBACK_MODEL=""
USE_ACTIVE_MEMORY="n"
KEEP_EXISTING_MEMORY_CONFIG=0
KEEP_EXISTING_ACTIVE_MEMORY_CONFIG=0
MEMORY_CONFIG_MODE=""
ACTIVE_MEMORY_MODE=""
FEATURE_UPDATE_MODE="preserve"
FEATURE_POLICY_MODE="preserve"
FEATURE_UPDATE_PLAN=""
FEATURE_UPDATE_IS_UPDATE="false"
INSTALL_LOG_PATH="$TARGET_DIR/state/$INSTALL_LOG_FILE"
INSTALL_LOG_CONTENT=""

# Bestehende Config als Default verwenden. Full-Install darf bei Updates nicht
# versehentlich Keys, Pfade oder moderne 4.x-Konfigurationen überschreiben.
EXISTING_PLUGIN_ENTRY=$(run_target "jq -c '.plugins.entries[\"memory-lancedb-namespaced\"] // null' $(q "$TARGET_CONFIG") 2>/dev/null" || echo "null")
EXISTING_EMBEDDING_PROVIDER=$(run_target "jq -r '.plugins.entries[\"memory-lancedb-namespaced\"].config.embedding.provider // empty' $(q "$TARGET_CONFIG") 2>/dev/null" || true)
EXISTING_EMBEDDING_MODEL=$(run_target "jq -r '.plugins.entries[\"memory-lancedb-namespaced\"].config.embedding.model // empty' $(q "$TARGET_CONFIG") 2>/dev/null" || true)
EXISTING_EMBEDDING_BASE_URL=$(run_target "jq -r '.plugins.entries[\"memory-lancedb-namespaced\"].config.embedding.baseUrl // empty' $(q "$TARGET_CONFIG") 2>/dev/null" || true)
EXISTING_EMBEDDING_DIMS=$(run_target "jq -r '.plugins.entries[\"memory-lancedb-namespaced\"].config.embedding.dimensions // empty' $(q "$TARGET_CONFIG") 2>/dev/null" || true)
EXISTING_RERANKER_PROVIDER=$(run_target "jq -r '.plugins.entries[\"memory-lancedb-namespaced\"].config.reranker.provider // empty' $(q "$TARGET_CONFIG") 2>/dev/null" || true)
EXISTING_RERANKER_MODEL=$(run_target "jq -r '.plugins.entries[\"memory-lancedb-namespaced\"].config.reranker.model // empty' $(q "$TARGET_CONFIG") 2>/dev/null" || true)
# Ein Schlüssel kann auch als Verweis eingetragen sein. Der Installer liest ihn
# nicht, er lässt den Eintrag mit KEEP_CREDENTIAL stehen.
KEEP_CREDENTIAL="__plur1bus_keep_credential__"
has_existing_credential() {
  jq -e --arg block "$1" '.config?[$block]? | objects | [.apiKey, .apiKeyRef, .apiKeyEnv] | any(. != null and . != "")' <<< "$EXISTING_PLUGIN_ENTRY" >/dev/null 2>&1
}
if [[ -z "$EXISTING_RERANKER_PROVIDER" ]] && has_existing_credential reranker; then EXISTING_RERANKER_PROVIDER="cohere"; fi
EXISTING_MEMORY_SLOT=$(run_target "jq -r '.plugins.slots.memory // empty' $(q "$TARGET_CONFIG") 2>/dev/null" || true)
MEMORY_SEARCH_EMBEDDING_KEY=$(run_target "jq -r '.agents.defaults.memorySearch.remote.apiKey | strings' $(q "$TARGET_CONFIG") 2>/dev/null" || true)
MEMORY_SEARCH_EMBEDDING_MODEL=$(run_target "jq -r '.agents.defaults.memorySearch.model // empty' $(q "$TARGET_CONFIG") 2>/dev/null" || true)
EXISTING_ACTIVE_MEMORY_ENTRY=$(run_target "jq -c '.plugins.entries[\"active-memory\"] // null' $(q "$TARGET_CONFIG") 2>/dev/null" || echo "null")
DEFAULT_CHAT_MODEL=$(run_target "jq -r '.agents.defaults.model.primary // empty' $(q "$TARGET_CONFIG") 2>/dev/null" || true)
DEFAULT_CHAT_FALLBACK=$(run_target "jq -r '.agents.defaults.model.fallbacks[0] // empty' $(q "$TARGET_CONFIG") 2>/dev/null" || true)
INSTALL_LOG_CONTENT=$(read_target_file "$INSTALL_LOG_PATH" || true)

# Speicherort nach der bestehenden Config. Eine Neukonfiguration behält ihn.
# Auf einem entfernten Ziel zählt dessen HOME; seine Umgebung ist hier unbekannt.
STORE_ROOT=""
WRITER_ROOT=""
SNAPSHOT_ROOT=""
CONFIGURED_DIMENSIONS=""
DIMENSIONS_PROBLEM=""
STORE_CONTENT='{}'
# Mit einem Argument gilt dieser Speicherort statt des eingetragenen.
describe_store() {
  local input location
  if (($#)); then
    input=$(jq --arg stateDir "$TARGET_DIR" --arg path "$1" '{stateDir: $stateDir, pluginConfig: ((.config? // {}) + {baseDbPath: $path})}' <<< "$EXISTING_PLUGIN_ENTRY")
  elif [[ "$IS_REMOTE" == "1" ]]; then
    input=$(jq --arg stateDir "$TARGET_DIR" '{stateDir: $stateDir, pluginConfig: (.config? // null)}' <<< "$EXISTING_PLUGIN_ENTRY")
  else
    input=$(jq -n --arg stateDir "$TARGET_DIR" '{stateDir: $stateDir}')
  fi
  location=$(HOME="$TARGET_HOME" installer_config describe-store <<< "$input") || return 1
  STORE_ROOT=$(jq -r '.storeRoot' <<< "$location")
  WRITER_ROOT=$(jq -r '.writerRoot' <<< "$location")
  SNAPSHOT_ROOT=$(jq -r '.snapshotRoot // empty' <<< "$location")
  CONFIGURED_DIMENSIONS=$(jq -r '.dimensions // empty' <<< "$location")
  DIMENSIONS_PROBLEM=$(jq -r '.dimensionsProblem // empty' <<< "$location")
  STORE_CONTENT=$(jq -c '{activeGeneration, places, excluded, problem}' <<< "$location")
}
# Die Ordner mit einer Tabelle in diesem Speicherordner: `agents` und, in
# `skipped`, Kopien wie main.bak-20260804, die das Plugin nicht liest.
store_folders() {
  run_target "for table in $(q "$1")/*/memories.lance; do if [ -e \"\$table\" ]; then basename \"\$(dirname \"\$table\")\"; fi; done" </dev/null |
    jq -Rn '{names: [inputs]}' | installer_config agent-folders
}
store_agents() {
  store_folders "$1" | jq -r '.agents[]'
}

TARGET_STORE="$TARGET_DIR/memory/lancedb-namespaced"
PLUGIN_DEFAULT_STORE="$TARGET_HOME/.openclaw/memory/lancedb-namespaced"
# Ohne Eintrag, aber im Speicherplatz läuft das Plugin mit seinen Vorgaben.
PLUGIN_IN_USE=0
if [[ ( "$EXISTING_PLUGIN_ENTRY" != "null" && -n "$EXISTING_PLUGIN_ENTRY" ) || "$EXISTING_MEMORY_SLOT" == "$PLUGIN_ID" ]]; then PLUGIN_IN_USE=1; fi
if [[ "$PLUGIN_IN_USE" == "0" ]]; then
  describe_store "$TARGET_STORE"
  if ! same_target_path "$TARGET_STORE" "$PLUGIN_DEFAULT_STORE" && [[ -n "$(store_agents "$PLUGIN_DEFAULT_STORE")" ]]; then
    info "Unter $PLUGIN_DEFAULT_STORE liegt ein weiterer PLUR1BUS-Speicher. Diese Installation nutzt ihn nicht, sie bekommt einen eigenen unter $TARGET_STORE."
  fi
elif ! describe_store; then
  warn "Der Speicherort aus openclaw.json ist nicht auflösbar. Snapshot, Dimensionsprüfung, Speicherordner und GC-Script werden ausgelassen."
elif ! jq -e '.config?.baseDbPath? | strings | test("\\S")' <<< "$EXISTING_PLUGIN_ENTRY" >/dev/null 2>&1 &&
  ! same_target_path "$STORE_ROOT" "$PLUGIN_DEFAULT_STORE"; then
  # Ohne baseDbPath schreibt das Plugin in das HOME des Gateways. Ob es dort den
  # Speicher dieser Installation hat, weiß nur der Nutzer.
  CONFIGURED_STORE="$STORE_ROOT"
  describe_store "$PLUGIN_DEFAULT_STORE"
  if [[ -z "$(store_agents "$WRITER_ROOT")" ]]; then
    describe_store "$CONFIGURED_STORE"
  else
    warn "openclaw.json nennt keinen baseDbPath. Das Plugin nutzt dann $PLUGIN_DEFAULT_STORE, und dort liegt ein Speicher."
    [[ -n "$(store_agents "$CONFIGURED_STORE")" ]] || warn "Unter $CONFIGURED_STORE liegt keiner."
    if [[ "$NON_INTERACTIVE" == "1" ]] || ! confirm "Gehört der Speicher unter $PLUGIN_DEFAULT_STORE zu dieser Installation?" "y"; then
      error "Der Speicher dieser Installation ist nicht eindeutig. Trage seinen Ort in $TARGET_CONFIG ein und starte den Installer erneut:"
      error "  plugins.entries.$PLUGIN_ID.config.baseDbPath"
      error "Es wurde nichts geändert."
      exit 1
    fi
  fi
fi

FEATURE_PLAN_INPUT=$(jq -n \
  --slurpfile existing <(printf '%s' "$EXISTING_PLUGIN_ENTRY") \
  --arg log "$INSTALL_LOG_CONTENT" \
  '($existing[0]) as $existing | {
    existingPluginEntry: (if $existing == null then null else $existing end),
    existingPluginConfig: (if $existing == null then null else ($existing.config // {}) end),
    proposedPluginConfig: (if $existing == null then {} else ($existing.config // {}) end),
    installLogContent: $log,
    mode: "preserve"
  }')
if ! FEATURE_UPDATE_PLAN=$(installer_config feature-plan <<< "$FEATURE_PLAN_INPUT"); then
  error "Mit der bestehenden PLUR1BUS-Config startet das Plugin nicht, der Grund steht darüber."
  error "Korrigiere die Einstellung in $TARGET_CONFIG und starte den Installer erneut. Es wurde nichts geändert."
  exit 1
fi
eval "$(printf '%s' "$FEATURE_UPDATE_PLAN" | jq -r '@sh "FEATURE_UPDATE_IS_UPDATE=\(.isUpdate) DETECTED_BY_CONFIG=\(.detectedBy.config) DETECTED_BY_LOG=\(.detectedBy.log) NEW_FEATURE_COUNT=\(.newlyActivated | length) PRESERVED_DISABLED_COUNT=\(.preservedDisabled | length)"')"

if [[ "$FEATURE_UPDATE_IS_UPDATE" == "true" ]]; then
  info "Bestehende PLUR1BUS-Installation erkannt (config=$DETECTED_BY_CONFIG, log=$DETECTED_BY_LOG)."
  if [[ "$NEW_FEATURE_COUNT" -gt 0 ]]; then
    info "Fehlende Core-Features mit wirksamen Manifest-Defaults (ohne die Rohconfig umzuschreiben):"
    printf '%s\n' "$FEATURE_UPDATE_PLAN" | jq -r '.newlyActivated[]? | "  - " + .label'
  fi
  if [[ "$PRESERVED_DISABLED_COUNT" -gt 0 ]]; then
    warn "Explizit deaktivierte Features bleiben im sicheren Update-Modus deaktiviert:"
    printf '%s\n' "$FEATURE_UPDATE_PLAN" | jq -r '.preservedDisabled[]? | "  - " + .label'
  fi
  if [[ "$NON_INTERACTIVE" == "1" ]]; then
    FEATURE_UPDATE_MODE="recommended"
    info "--accept-defaults: Recommended wurde ausdrücklich ausgewählt."
  else
    prompt_choice FEATURE_UPDATE_MODE "Feature-Profil: preserve=unverändert, safe=Safe, recommended=Recommended" "preserve" "preserve" "safe" "recommended"
  fi
else
  info "Keine bestehende PLUR1BUS-Installation in Config/Install-Log erkannt."
  if [[ "$NON_INTERACTIVE" == "1" ]]; then
    FEATURE_UPDATE_MODE="recommended"
    info "--accept-defaults: Recommended wurde ausdrücklich ausgewählt."
  else
    prompt_choice FEATURE_UPDATE_MODE "Feature-Profil: safe=Safe, recommended=Recommended" "safe" "safe" "recommended"
  fi
fi

case "$FEATURE_UPDATE_MODE" in
  preserve|safe|recommended) FEATURE_POLICY_MODE="$FEATURE_UPDATE_MODE" ;;
  *) error "Ungültiger Feature-Modus: $FEATURE_UPDATE_MODE"; exit 2 ;;
esac
EMBEDDING_KEY_DEFAULT="$MEMORY_SEARCH_EMBEDDING_KEY"
[[ -z "$EMBEDDING_KEY_DEFAULT" ]] && EMBEDDING_KEY_DEFAULT='${OPENAI_API_KEY}'
OPENAI_KEY_DEFAULT="$EMBEDDING_KEY_DEFAULT"
if has_existing_credential embedding; then
  EMBEDDING_KEY_DEFAULT="$KEEP_CREDENTIAL"
  # Der Schlüssel eines anderen Anbieters gehört nicht zu OpenAI.
  case "${EXISTING_EMBEDDING_BASE_URL%/}" in
    ""|https://api.openai.com/v1) OPENAI_KEY_DEFAULT="$KEEP_CREDENTIAL" ;;
    *) OPENAI_KEY_DEFAULT='${OPENAI_API_KEY}' ;;
  esac
fi
EMBEDDING_MODEL_DEFAULT="$EXISTING_EMBEDDING_MODEL"
[[ -z "$EMBEDDING_MODEL_DEFAULT" ]] && EMBEDDING_MODEL_DEFAULT="$MEMORY_SEARCH_EMBEDDING_MODEL"
[[ -z "$EMBEDDING_MODEL_DEFAULT" ]] && EMBEDDING_MODEL_DEFAULT="text-embedding-3-large"

if [[ "$EXISTING_PLUGIN_ENTRY" != "null" && -n "$EXISTING_PLUGIN_ENTRY" ]]; then
  info "Bestehende memory-lancedb-namespaced-Config gefunden."
  info "Der Installer kann bestehende Provider/Modelle unverändert übernehmen oder bewusst neu konfigurieren."
  prompt_choice MEMORY_CONFIG_MODE "Memory-Konfigurationsmodus: keep=unverändert übernehmen, reconfigure=neu konfigurieren" "keep" "keep" "reconfigure"
else
  info "Keine bestehende memory-lancedb-namespaced-Config gefunden — Fresh-Install wird konfiguriert."
  MEMORY_CONFIG_MODE="fresh"
fi

case "$MEMORY_CONFIG_MODE" in
  keep)
    KEEP_EXISTING_MEMORY_CONFIG=1
    info "Memory-Config wird übernommen; keine provider-spezifischen Defaults werden gesetzt."
    ;;
  reconfigure)
    info "Der Installer fragt nur die wichtigsten Einstellungen ab. Alle anderen bleiben, wie sie sind."
    ;;
  fresh)
    info "Memory-Config wird neu angelegt."
    ;;
esac

if [[ "$EXISTING_ACTIVE_MEMORY_ENTRY" != "null" && -n "$EXISTING_ACTIVE_MEMORY_ENTRY" ]]; then
  info "Bestehende active-memory-Config gefunden."
  prompt_choice ACTIVE_MEMORY_MODE "ActiveMemory-Modus: keep=unverändert übernehmen, reconfigure=neu konfigurieren, disable=nicht anfassen/deaktiviert lassen" "keep" "keep" "reconfigure" "disable"
  if [[ "$ACTIVE_MEMORY_MODE" == "keep" ]]; then
    KEEP_EXISTING_ACTIVE_MEMORY_CONFIG=1
    USE_ACTIVE_MEMORY="y"
  elif [[ "$ACTIVE_MEMORY_MODE" == "reconfigure" ]]; then
    USE_ACTIVE_MEMORY="y"
  fi
else
  prompt_choice ACTIVE_MEMORY_MODE "ActiveMemory installieren? yes=ja, no=nein" "yes" "yes" "no"
  [[ "$ACTIVE_MEMORY_MODE" == "yes" ]] && USE_ACTIVE_MEMORY="y"
fi

EMBEDDING_PROVIDER="openai"
EMBEDDING_BASE_URL=""
EMBEDDING_DIMENSIONS=""
EMBEDDING_LOCAL_MODEL="intfloat/multilingual-e5-small"
EMBEDDING_LOCAL_REVISION="614241f622f53c4eeff9890bdc4f31cfecc418b3"
EMBEDDING_LOCAL_QUERY_PREFIX="query: "
EMBEDDING_LOCAL_PASSAGE_PREFIX="passage: "
EMBEDDING_LOCAL_CACHE_DIR="\${OPENCLAW_HOME}/models/plur1bus"
JINA_LICENSE_ACCEPTED="false"
MODEL_PREPARATION_PROFILE=""
RERANKER_PROVIDER="cohere"
RERANKER_MODEL="rerank-v3.5"
RERANKER_LOCAL_MODEL="woxpas-ai/bge-reranker-v2-m3-onnx"
RERANKER_LOCAL_CACHE_DIR="\${OPENCLAW_HOME}/models/plur1bus"

# Provider-Wizard: neue Installationen nutzen scripts/provider-wizard.mjs (Node i18n-konform).
# Das interaktive Bash-Fallback unten bleibt für Kompatibilität aktiv.
# Aufruf via Node: node "$(dirname "$0")/provider-wizard.mjs" > /tmp/wizard-out.json

# Nach einem Re-Embedding gehört der Embedding-Block zur aktiven Generation. Ein
# anderer Block schaltet auf den alten Speicher zurück oder verhindert den Start.
KEEP_EMBEDDING=0
EXISTING_VECTOR_MODEL=$(jq -r '.config?.embedding? | objects
  | if .provider == "local-transformers" then .local.model? elif .provider == "local-inference" then .instance.profile? else .model end
  | strings' <<< "$EXISTING_PLUGIN_ENTRY")
KEEP_RERANKER=0
KEEP_OBSIDIAN=0
use_existing_embedding() {
  KEEP_EMBEDDING=1
  EMBEDDING_PROVIDER="${EXISTING_EMBEDDING_PROVIDER:-openai-compatible}"
  EMBEDDING_MODEL="$EXISTING_EMBEDDING_MODEL"
  EMBEDDING_DIMENSIONS="$CONFIGURED_DIMENSIONS"
  EMBEDDING_BASE_URL="$EXISTING_EMBEDDING_BASE_URL"
}
if [[ "$MEMORY_CONFIG_MODE" == "reconfigure" ]] && jq -e '.config.reembedding.activeGeneration // empty' <<< "$EXISTING_PLUGIN_ENTRY" >/dev/null; then
  use_existing_embedding
  info "Das Embedding bleibt unverändert: Der Speicher wurde bereits auf ein anderes Modell umgestellt. Wechsle es im Dashboard."
fi

if [[ "$KEEP_EXISTING_MEMORY_CONFIG" != "1" && "$KEEP_EMBEDDING" == "0" ]]; then
echo ""
info "Embedding-Provider-Auswahl:"
info "  1) Local google/embeddinggemma-2 — empfohlen: einheitlicher lokaler Standard, Apache 2.0 (auch kommerziell nutzbar), 768d/Matryoshka, 8K Kontext, verifizierter ~0,35-GB-Q8-Download."
info "  2) Local JinaAI jina-embeddings-v5-text-nano — wählbar: 15 europäische Sprachen, Matryoshka, verifizierter ~0,26-GB-Q8-Download."
warn "     Lizenz: CC BY-NC 4.0 — nicht für kommerzielle Nutzung."
info "  3) OpenAI text-embedding-3-large — remote, API-Key erforderlich."
info "  4) Local multilingual-e5-small — lokal/privat, kein API-Key, CPU/Download-Hinweis."
info "  5) Local JinaAI jina-embeddings-v3 — Bestandsoption; mehrsprachig, Matryoshka, optionaler verifizierter ~0,58-GB-Q8-Download."
warn "     Lizenz: CC BY-NC 4.0 — nicht für kommerzielle Nutzung."
info "  6) Custom OpenAI-compatible — OpenRouter, lokales Gateway oder kompatible Provider."
if [[ "$MEMORY_CONFIG_MODE" == "reconfigure" ]]; then
  info "Bisher: ${EXISTING_EMBEDDING_PROVIDER:-Vorgabe des Plugins} ${EXISTING_VECTOR_MODEL}"
  prompt_choice EMBEDDING_PROVIDER_MODE "Embedding provider: keep=unverändert lassen, gemma2=EmbeddingGemma 2 empfohlen, jina5=JinaAI v5 Nano, openai=remote, local=E5, jina=JinaAI v3, custom=OpenAI-kompatibel" "keep" "keep" "gemma2" "jina5" "openai" "local" "jina" "custom"
else
  prompt_choice EMBEDDING_PROVIDER_MODE "Embedding provider: gemma2=EmbeddingGemma 2 empfohlen, jina5=JinaAI v5 Nano, openai=remote, local=E5, jina=JinaAI v3, custom=OpenAI-kompatibel" "gemma2" "gemma2" "jina5" "openai" "local" "jina" "custom"
fi

# Nicht-interaktiv oder Probelauf: Die (nicht mehr voreingestellte) Nano-Wahl braucht die ausdrückliche
# Lizenzzustimmung. Ohne PLUR1BUS_ACCEPT_NONCOMMERCIAL_LICENSE=1 fällt der
# Installer auf E5 zurück, statt abzubrechen oder eine Lizenz stillschweigend
# zu bejahen.
if [[ "$EMBEDDING_PROVIDER_MODE" == "jina5" && ( "$NON_INTERACTIVE" == "1" || "$DRY_RUN" == "1" ) && "${PLUR1BUS_ACCEPT_NONCOMMERCIAL_LICENSE:-0}" != "1" ]]; then
  warn "Nicht-interaktiv ohne PLUR1BUS_ACCEPT_NONCOMMERCIAL_LICENSE=1: CC BY-NC 4.0 kann nicht bestätigt werden, Embedding fällt auf multilingual-e5-small zurück."
  EMBEDDING_PROVIDER_MODE="local"
fi

case "$EMBEDDING_PROVIDER_MODE" in
  keep)
    use_existing_embedding
    ;;
  openai)
    EMBEDDING_PROVIDER="openai"
    OPENAI_KEY="$OPENAI_KEY_DEFAULT"
    prompt_secret OPENAI_KEY "OpenAI API Key" "$OPENAI_KEY"
    EMBEDDING_MODEL="text-embedding-3-large"
    EMBEDDING_DIMENSIONS=3072
    ;;
  local)
    EMBEDDING_PROVIDER="local-transformers"
    EMBEDDING_LOCAL_MODEL="intfloat/multilingual-e5-small"
    EMBEDDING_LOCAL_REVISION="614241f622f53c4eeff9890bdc4f31cfecc418b3"
    EMBEDDING_LOCAL_QUERY_PREFIX="query: "
    EMBEDDING_LOCAL_PASSAGE_PREFIX="passage: "
    EMBEDDING_MODEL="$EMBEDDING_LOCAL_MODEL"
    EMBEDDING_DIMENSIONS=384
    info "Lokaler Provider nutzt $EMBEDDING_MODEL (384d) mit query/passage Prefixing."
    info "Erster echter Local-Smoke/Call lädt das Modell nach $EMBEDDING_LOCAL_CACHE_DIR."
    ;;
  jina)
    if ! confirm "CC BY-NC 4.0 für JinaAI jina-embeddings-v3 ausdrücklich akzeptieren?" "n"; then
      error "JinaAI jina-embeddings-v3 wird ohne ausdrückliche Zustimmung zur CC BY-NC 4.0 nicht konfiguriert."
      exit 1
    fi
    JINA_LICENSE_ACCEPTED="true"
    MODEL_PREPARATION_PROFILE="jina-v3-multilingual-1024"
    EMBEDDING_PROVIDER="local-transformers"
    EMBEDDING_LOCAL_MODEL="jinaai/jina-embeddings-v3"
    EMBEDDING_LOCAL_REVISION="68ed94909d564380f954be27ae2e133214c1adc9"
    EMBEDDING_LOCAL_QUERY_PREFIX=""
    EMBEDDING_LOCAL_PASSAGE_PREFIX=""
    EMBEDDING_MODEL="$EMBEDDING_LOCAL_MODEL"
    EMBEDDING_DIMENSIONS=1024
    info "Lokaler Provider nutzt $EMBEDDING_MODEL (1024d; Matryoshka: 32/64/128/256/512/768/1024)."
    warn "CC BY-NC 4.0: Diese lokale Modelloption ist nur für nicht-kommerzielle Nutzung vorgesehen."
    info "Der erste echte Aufruf lädt den gepinnten Q8-ONNX-Export nach $EMBEDDING_LOCAL_CACHE_DIR."
    ;;
  jina5)
    if [[ "${PLUR1BUS_ACCEPT_NONCOMMERCIAL_LICENSE:-0}" == "1" ]]; then
      info "CC BY-NC 4.0 für JinaAI jina-embeddings-v5-text-nano per PLUR1BUS_ACCEPT_NONCOMMERCIAL_LICENSE=1 bestätigt."
    elif ! confirm "CC BY-NC 4.0 für JinaAI jina-embeddings-v5-text-nano ausdrücklich akzeptieren?" "n"; then
      error "JinaAI jina-embeddings-v5-text-nano wird ohne ausdrückliche Zustimmung zur CC BY-NC 4.0 nicht konfiguriert."
      exit 1
    fi
    JINA_LICENSE_ACCEPTED="true"
    MODEL_PREPARATION_PROFILE="jina-v5-nano-768"
    EMBEDDING_PROVIDER="local-transformers"
    EMBEDDING_LOCAL_MODEL="jinaai/jina-embeddings-v5-text-nano-retrieval"
    EMBEDDING_LOCAL_REVISION="ac5d898c8d382b17167c33e5c8af644a3519b47d"
    EMBEDDING_LOCAL_QUERY_PREFIX="Query: "
    EMBEDDING_LOCAL_PASSAGE_PREFIX="Document: "
    EMBEDDING_MODEL="$EMBEDDING_LOCAL_MODEL"
    EMBEDDING_DIMENSIONS=768
    info "Lokaler Provider nutzt $EMBEDDING_MODEL (768d; Matryoshka: 32/64/128/256/512/768; Präfixe Query:/Document:)."
    warn "CC BY-NC 4.0: Diese lokale Modelloption ist nur für nicht-kommerzielle Nutzung vorgesehen."
    ;;
  gemma2)
    # Apache 2.0: keine Lizenzabfrage, kein modelPreparation-Block; der Provider lädt und prüft die gepinnten Artefakte beim ersten Aufruf.
    EMBEDDING_PROVIDER="local-transformers"
    EMBEDDING_LOCAL_MODEL="google/embeddinggemma-2"
    EMBEDDING_LOCAL_REVISION="daa72c51243991dfcaf9f9137d2c573d8f7790c0"
    EMBEDDING_LOCAL_QUERY_PREFIX="task: search result | query: "
    EMBEDDING_LOCAL_PASSAGE_PREFIX="title: none | text: "
    EMBEDDING_MODEL="$EMBEDDING_LOCAL_MODEL"
    EMBEDDING_DIMENSIONS=768
    info "Lokaler Provider nutzt $EMBEDDING_MODEL (768d; Matryoshka: 128/256/512/768; Prompts task: search result | query: / title: none | text:)."
    info "Der erste echte Aufruf lädt den gepinnten Q8-ONNX-Export nach $EMBEDDING_LOCAL_CACHE_DIR."
    ;;
  custom)
    EMBEDDING_PROVIDER="openai-compatible"
    prompt_secret OPENAI_KEY "Embedding API Key" "$EMBEDDING_KEY_DEFAULT"
    prompt_input EMBEDDING_BASE_URL "Embedding Base-URL" "${EXISTING_EMBEDDING_BASE_URL:-}"
    EMBEDDING_MODEL="$EMBEDDING_MODEL_DEFAULT"
    prompt_input EMBEDDING_MODEL "Embedding-Modell" "$EMBEDDING_MODEL"
    EMBEDDING_DIMENSIONS="${EXISTING_EMBEDDING_DIMS:-}"
    if [[ -z "$EMBEDDING_DIMENSIONS" && "$EMBEDDING_MODEL" == *"text-embedding-3-large"* ]]; then
      EMBEDDING_DIMENSIONS=3072
    elif [[ -z "$EMBEDDING_DIMENSIONS" && ( "$EMBEDDING_MODEL" == *"small"* || "$EMBEDDING_MODEL" == *"ada"* ) ]]; then
      EMBEDDING_DIMENSIONS=1536
    elif [[ -z "$EMBEDDING_DIMENSIONS" ]]; then
      EMBEDDING_DIMENSIONS=1024
    fi
    while true; do
      prompt_input EMBEDDING_DIMENSIONS "Embedding-Dimension (muss zur DB passen)" "$EMBEDDING_DIMENSIONS"
      [[ ! "$EMBEDDING_DIMENSIONS" =~ ^[1-9][0-9]{0,5}$ ]] || break
      warn "Die Dimension muss eine positive ganze Zahl sein."
      EMBEDDING_DIMENSIONS=1024
    done
    ;;
esac
fi

select_reminder_model

if [[ "$KEEP_EXISTING_MEMORY_CONFIG" != "1" ]]; then
echo ""
info "Reranker-Auswahl:"
info "  1) Local BGE reranker-v2-m3 — empfohlen: frei, mehrsprachig, Apache 2.0, verifizierter ~570-MB-ONNX-Download."
info "  2) Cohere rerank — remote, API-Key erforderlich."
info "  3) Disabled — Vector-only Recall."
if [[ "$MEMORY_CONFIG_MODE" == "reconfigure" ]]; then
  info "Bisher: ${EXISTING_RERANKER_PROVIDER:-keiner}"
  prompt_choice RERANKER_PROVIDER_MODE "Reranker provider: keep=unverändert lassen, local=BGE empfohlen, cohere=remote, disabled=aus" "keep" "keep" "local" "cohere" "disabled"
else
  prompt_choice RERANKER_PROVIDER_MODE "Reranker provider: local=BGE empfohlen, cohere=remote, disabled=aus" "local" "local" "cohere" "disabled"
fi
case "$RERANKER_PROVIDER_MODE" in
  keep)
    KEEP_RERANKER=1
    RERANKER_PROVIDER="${EXISTING_RERANKER_PROVIDER:-disabled}"
    ;;
  cohere)
    RERANKER_PROVIDER="cohere"
    COHERE_KEY='${COHERE_API_KEY}'
    # Schlüssel und Modell eines anderen Anbieters passen nicht zu Cohere.
    if [[ "$EXISTING_RERANKER_PROVIDER" == "cohere" ]]; then
      RERANKER_MODEL="${EXISTING_RERANKER_MODEL:-rerank-v3.5}"
      ! has_existing_credential reranker || COHERE_KEY="$KEEP_CREDENTIAL"
    fi
    prompt_secret COHERE_KEY "Cohere API Key" "$COHERE_KEY"
    prompt_input RERANKER_MODEL "Cohere Rerank-Modell" "$RERANKER_MODEL"
    ;;
  local)
    RERANKER_PROVIDER="local-transformers"
    RERANKER_MODEL="$RERANKER_LOCAL_MODEL"
    info "Lokaler Reranker nutzt den revisions- und hashgeprüften BGE-ONNX-Export."
    ;;
  disabled)
    RERANKER_PROVIDER="disabled"
    ;;
esac

# Embedding-Fallback
if [[ "$KEEP_EMBEDDING" == "0" ]]; then
echo ""
info "Embedding-Fallback: zweiter OpenAI/OpenAI-kompatibler Endpunkt falls Primary nicht erreichbar."
warn "  ⚠️  Fallback MUSS dasselbe Modell / dieselbe Dimension verwenden — LanceDB hat fixes Schema."
fi
if [[ "$KEEP_EMBEDDING" == "0" && "$EMBEDDING_PROVIDER" != "local-transformers" ]] && confirm "Embedding-Fallback konfigurieren?" "n"; then
  USE_EMBEDDING_FALLBACK="y"
  prompt_secret EMBEDDING_FALLBACK_KEY     "Fallback API Key" "\${OPENAI_API_KEY_FALLBACK}"
  prompt_input EMBEDDING_FALLBACK_BASEURL "Fallback Base-URL (leer = Provider-Default)" ""
  prompt_input EMBEDDING_FALLBACK_MODEL   "Fallback Modell (leer = wie Primary)" ""
fi

# Ohne Angabe ist das Merging an. Nur eine neue Installation schlägt „nein“ vor.
MERGING_DEFAULT="n"
if [[ "$MEMORY_CONFIG_MODE" == "reconfigure" ]] && ! jq -e '.config?.merging?.enabled? == false' <<< "$EXISTING_PLUGIN_ENTRY" >/dev/null; then
  MERGING_DEFAULT="y"
fi
if confirm "LLM-Merging aktivieren? (dedupliziert ähnliche Memories über das effektive OpenClaw-Agentenmodell)" "$MERGING_DEFAULT"; then
  USE_MERGING="y"
  info "Merging übernimmt die live OpenClaw-Modellauswahl; der Installer persistiert kein Chat-Modell und keine direkte Route."
fi

else
  EMBEDDING_PROVIDER="${EXISTING_EMBEDDING_PROVIDER:-openai-compatible}"
  EMBEDDING_MODEL="${EXISTING_EMBEDDING_MODEL:-}"
  EMBEDDING_DIMENSIONS="$CONFIGURED_DIMENSIONS"
  EMBEDDING_BASE_URL="${EXISTING_EMBEDDING_BASE_URL:-}"
  RERANKER_PROVIDER="${EXISTING_RERANKER_PROVIDER:-disabled}"
fi

# v2.1.1: Pre-Flight-Check — vergleiche neue Dim mit bestehenden LanceDBs.
# Verhindert silent Datenkorruption bei Provider-Wechsel.
echo ""
info "Pre-Flight: prüfe bestehende LanceDB-Dimensionen vs. neue Config (${EMBEDDING_DIMENSIONS:-unbekannt})…"
EXISTING_DBS=""
if [[ -n "$WRITER_ROOT" ]]; then
  STORE_FOLDERS=$(store_folders "$WRITER_ROOT")
  EXISTING_DBS=$(jq -r '.agents[]' <<< "$STORE_FOLDERS")
  STORE_COPIES=$(jq -r '.skipped | join(", ")' <<< "$STORE_FOLDERS")
  [[ -z "$STORE_COPIES" ]] || info "Übersprungen, kein Agentenname: $STORE_COPIES"
fi
if [[ -n "$EXISTING_DBS" ]]; then
  MISMATCH_COUNT=0
  UNCHECKED_COUNT=0
  STORE_TABLES="[]"
  if [[ "$DRY_RUN" == "1" ]]; then
    dryrun "Dry-run: LanceDB-Dimensionen wurden nicht live geprüft für: ${EXISTING_DBS//$'\n'/ }"
  elif [[ "$IS_REMOTE" == "1" ]]; then
    warn "Remote-Ziel: LanceDB-Dimensionen wurden nicht live geprüft für: ${EXISTING_DBS//$'\n'/ }"
  else
    DIMENSION_INPUT=$(jq -n --arg writerRoot "$WRITER_ROOT" --arg plugin "$PLUGIN_SRC" --arg stock "$STOCK_SRC" --arg source "$SOURCE_DIR" \
      '{writerRoot: $writerRoot, packageRoots: [$plugin, $stock, $source]}')
    STORE_TABLES=$(installer_config store-dimensions 'type == "array"' <<< "$DIMENSION_INPUT") || STORE_TABLES="[]"
  fi
  while IFS= read -r ag; do
    [[ -z "$ag" ]] && continue
    DB_DIM=$(jq -r --arg agent "$ag" '.[] | select(.agent == $agent) | .dimension // empty' <<< "$STORE_TABLES")
    if [[ -z "$DB_DIM" || -z "$EMBEDDING_DIMENSIONS" ]]; then
      UNCHECKED_COUNT=$((UNCHECKED_COUNT + 1))
      [[ "$DRY_RUN" == "1" || "$IS_REMOTE" == "1" ]] ||
        warn "  Agent '$ag': Dimension nicht geprüft ($(jq -r --arg agent "$ag" --arg none "${DIMENSIONS_PROBLEM:-kein Vergleichswert}" '[.[] | select(.agent == $agent) | .error // empty][0] // $none' <<< "$STORE_TABLES"))"
    elif [[ "$DB_DIM" != "$EMBEDDING_DIMENSIONS" ]]; then
      warn "  Agent '$ag': bestehende DB hat ${DB_DIM} dims, neue Config will $EMBEDDING_DIMENSIONS"
      MISMATCH_COUNT=$((MISMATCH_COUNT + 1))
    fi
  done <<< "$EXISTING_DBS"

  if [[ "$MISMATCH_COUNT" -gt 0 ]]; then
    warn ""
    warn "⚠ $MISMATCH_COUNT Agent-DB(s) haben andere Dimension als die neue Config."
    warn "   Speichern wird brechen, Recall wird brechen."
    warn ""
    warn "   Optionen:"
    warn "   1. Wechsel rückgängig (auf altes Modell zurück)"
    warn "   2. Fresh DBs: rm -r $WRITER_ROOT/<agent>/  → Dreaming/Migrate füllen sie wieder"
    warn ""
    # Bleibt das Embedding unverändert, macht ein Abbruch nichts besser.
    if [[ "$KEEP_EXISTING_MEMORY_CONFIG" != "1" && "$KEEP_EMBEDDING" == "0" ]] && ! confirm "Trotzdem fortfahren?" "n"; then
      error "Abgebrochen wegen Dim-Mismatch."
      exit 1
    fi
  elif [[ "$UNCHECKED_COUNT" -gt 0 ]]; then
    if [[ "$DRY_RUN" == "1" ]]; then
      warn "Dry-run: LanceDB-Dimensionen wurden nicht live geprüft; keine Kompatibilitätszusage."
    elif [[ "$IS_REMOTE" == "1" ]]; then
      warn "Remote-Ziel: LanceDB-Dimensionen wurden nicht live geprüft; keine Kompatibilitätszusage."
    else
      warn "$UNCHECKED_COUNT Agent-DB(s) wurden nicht geprüft; keine Kompatibilitätszusage."
    fi
  elif [[ "$MEMORY_CONFIG_MODE" == "reconfigure" && "$KEEP_EMBEDDING" == "0" && "$EMBEDDING_MODEL" != "$EXISTING_VECTOR_MODEL" ]]; then
    ok "Alle bestehenden DBs haben die passende Dimension."
    warn "Ihre Vektoren stammen aber von ${EXISTING_VECTOR_MODEL:-einem anderen Modell}. Der Recall findet alte Erinnerungen damit kaum noch."
    warn "Ohne Verlust wechselst du das Modell im Dashboard. Es berechnet die Vektoren neu."
  else
    ok "Alle bestehenden DBs sind kompatibel."
  fi
elif [[ -z "$WRITER_ROOT" ]]; then
  warn "LanceDB-Dimensionen wurden nicht geprüft; keine Kompatibilitätszusage."
else
  info "Keine bestehenden DBs gefunden — Fresh-Install."
fi

# ─── Schritt 2: Agenten ermitteln ─────────────────────────────────────────────

step "Schritt 2: Agenten ermitteln"

# Agenten und ihre Workspaces nach der Regel von OpenClaw, siehe describeAgents
# in installer-config.mjs. Von der Umgebung eines entfernten Ziels sind nur diese
# drei Variablen bekannt.
AGENT_ENV=null
if [[ "$IS_REMOTE" == "1" ]]; then
  AGENT_ENV=$(run_target "jq -nc '{HOME: env.HOME, OPENCLAW_HOME: env.OPENCLAW_HOME, OPENCLAW_WORKSPACE_DIR: env.OPENCLAW_WORKSPACE_DIR}'")
fi
AGENT_ROSTER=$(run_target "cat $(q "$TARGET_CONFIG")" |
  jq --arg stateDir "$TARGET_DIR" --argjson environment "$AGENT_ENV" '{stateDir: $stateDir, host: {agents, env}, environment: $environment}' |
  installer_config describe-agents 'type == "array" and length > 0') || { error "Die Agenten aus openclaw.json sind nicht lesbar."; exit 1; }
AGENT_LIST=()
while IFS= read -r agent; do
  AGENT_LIST+=("$agent")
done < <(jq -r '.[].id' <<< "$AGENT_ROSTER")

if jq -e '.[0].assumed' <<< "$AGENT_ROSTER" >/dev/null; then
  warn "Keine Agenten in openclaw.json gefunden. Nur Main-Agent wird angenommen."
fi

info "Gefundene Agenten: ${AGENT_LIST[*]}"

# Ohne bekannten Workspace bleibt der Eintrag leer. Die folgenden Schritte lassen
# den Workspace dieses Agenten dann aus.
declare -A WORKSPACE_MAP
for agent in "${AGENT_LIST[@]}"; do
  agent_info=$(jq -c --arg agent "$agent" '[.[] | select(.id == $agent)][0]' <<< "$AGENT_ROSTER")
  ws=$(jq -r '.workspace // empty' <<< "$agent_info")
  WORKSPACE_MAP["$agent"]="$ws"
  if [[ -z "$ws" ]]; then
    warn "  $agent: Der Workspace aus openclaw.json ist hier nicht auflösbar ($(jq -r '.problem' <<< "$agent_info")). Ordner, SOUL.md und AGENTS.md dieses Agenten werden ausgelassen."
    continue
  fi
  info "  $agent → $ws"
  previous=$(jq -r '.previous // empty' <<< "$agent_info")
  if [[ -n "$previous" && -n "$(run_target "[ $(q "$previous") -ef $(q "$ws") ] || ls -A $(q "$previous") 2>/dev/null || true")" ]]; then
    warn "  $agent: Frühere Installationen nutzten $previous. OpenClaw liest $ws. Der alte Ordner bleibt unverändert, übernimm seinen Inhalt bei Bedarf selbst."
  fi
done

# ─── Schritt 2b: Snapshot erstellen ──────────────────────────────────────────

step "Schritt 2b: LanceDB-Snapshot"

SNAPSHOT_DIR="$TARGET_DIR/memory/.snapshots"
# Snapshot und Sicherung der Config gehören zusammen: --rollback erkennt das am Zeitstempel.
STAMP=$(date +%Y%m%d-%H%M%S)
SNAP_FILE="$SNAPSHOT_DIR/lancedb-$STAMP.tar.gz"
CONFIG_BACKUP="$TARGET_CONFIG.bak.$STAMP"
back_up_config() {
  UNFINISHED_FILES+=("$CONFIG_BACKUP.partial")
  run_target "cp $(q "$TARGET_CONFIG") $(q "$CONFIG_BACKUP.partial") && mv $(q "$CONFIG_BACKUP.partial") $(q "$CONFIG_BACKUP")"
}

if [[ -z "$SNAPSHOT_ROOT" ]]; then
  warn "Kein Snapshot: Der Speicherort ist unbekannt oder enthält den Snapshot-Ordner selbst (${STORE_ROOT:-nicht auflösbar}). Sichere ihn getrennt."
elif run_target "test -d $(q "$SNAPSHOT_ROOT")"; then
  # tar würde statt des Speichers nur einen Link darauf sichern.
  SNAPSHOT_SOURCE=$(run_target "cd $(q "$SNAPSHOT_ROOT") && pwd -P" </dev/null)
  # Namespaces, Pools und Neo können außerhalb des Speichers liegen.
  SAVED_PLACES='[]'
  while IFS=$'\t' read -r key path; do
    [[ -n "$key" ]] && run_target "test -d $(q "$path")" </dev/null || continue
    SAVED_PLACES=$(jq -c --arg key "$key" --arg path "$path" --arg prefix "lancedb-$STAMP.place-" '. + [{key: $key, path: $path, file: "\($prefix)\(length + 1).tgz"}]' <<< "$SAVED_PLACES")
  done < <(jq -r '.places[] | "\(.key)\t\(.path)"' <<< "$STORE_CONTENT")
  PLACES_PROBLEM=$(jq -r '.problem // empty' <<< "$STORE_CONTENT")
  if [[ -n "$PLACES_PROBLEM" ]]; then
    warn "Der Snapshot enthält nur $SNAPSHOT_ROOT. Was sonst zum Speicher gehört, ist unklar ($PLACES_PROBLEM). Sichere Namespaces, gemeinsame Pools und Neo getrennt."
  fi
  if [[ "$DRY_RUN" == "1" ]]; then
    dryrun "mkdir -p '$SNAPSHOT_DIR' && tar -czf '$SNAP_FILE' -C '$(dirname "$SNAPSHOT_SOURCE")' '$(basename "$SNAPSHOT_SOURCE")'"
    while IFS= read -r path; do
      [[ -z "$path" ]] || dryrun "Würde ebenso '$path' sichern"
    done < <(jq -r '.[].path' <<< "$SAVED_PLACES")
  else
    run_target "mkdir -p $(q "$SNAPSHOT_DIR")"
    LEFTOVER_SNAPSHOTS=$(run_target "ls $(q "$SNAPSHOT_DIR")/*.partial 2>/dev/null || true" </dev/null)
    if [[ -n "$LEFTOVER_SNAPSHOTS" ]]; then
      warn "Unvollständige Snapshots früherer Läufe. Läuft gerade kein anderer Installer, kannst du sie löschen:"
      printf '    %s\n' "$LEFTOVER_SNAPSHOTS"
    fi
    SNAPSHOT_FAILED=0
    UNFINISHED_FILES+=("$SNAP_FILE.partial" "${SNAP_FILE%.tar.gz}.store" "${SNAP_FILE%.tar.gz}.json" "$CONFIG_BACKUP")
    while IFS=$'\t' read -r file path; do
      [[ -n "$file" ]] || continue
      UNFINISHED_FILES+=("$SNAPSHOT_DIR/$file")
      run_target "tar -czf $(q "$SNAPSHOT_DIR/$file") -C $(q "$path") ." </dev/null || { SNAPSHOT_FAILED=1; break; }
    done < <(jq -r '.[] | "\(.file)\t\(.path)"' <<< "$SAVED_PLACES")
    write_target_file "${SNAP_FILE%.tar.gz}.json" "$(jq -c --argjson places "$SAVED_PLACES" --arg folder "$(basename "$SNAPSHOT_SOURCE")" '{folder: $folder, activeGeneration, places: $places, excluded: (.excluded // [])}' <<< "$STORE_CONTENT")"
    # --rollback nimmt memory/lancedb-namespaced an, wenn nichts anderes danebensteht.
    if [[ "$SNAPSHOT_ROOT" != "$TARGET_STORE" ]]; then
      write_target_file "${SNAP_FILE%.tar.gz}.store" "$SNAPSHOT_ROOT"
    fi
    # Ist memory selbst der Speicher, liegen die Snapshots und die Liste der Löschungen darin.
    FOREIGN=""
    if same_target_path "$SNAPSHOT_ROOT" "$TARGET_DIR/memory"; then
      for name in .snapshots _tombstones; do
        FOREIGN+=" --exclude=$(q "$(basename "$SNAPSHOT_SOURCE")/$name")"
      done
    fi
    # mediaSpace.storage.snapshot: false. Ein Rollback lässt diese Ordner stehen.
    while IFS= read -r name; do
      [[ -z "$name" ]] || FOREIGN+=" --exclude=$(q "$(basename "$SNAPSHOT_SOURCE")/$name")"
    done < <(jq -r '.excluded[]?' <<< "$STORE_CONTENT")
    if [[ "$SNAPSHOT_FAILED" == "1" ]] ||
      ! run_target "tar -czf $(q "$SNAP_FILE.partial") $FOREIGN -C $(q "$(dirname "$SNAPSHOT_SOURCE")") $(q "$(basename "$SNAPSHOT_SOURCE")")"; then
      error "Der Snapshot des Speichers ist fehlgeschlagen, der Grund steht darüber. Meist schreibt der laufende Gateway gerade hinein, oder der Platz reicht nicht."
      if [[ "$IS_REMOTE" == "1" ]]; then
        error "Stoppe den Gateway mit: ssh $SSH_HOST 'systemctl --user stop openclaw-gateway.service'"
      else
        error "Stoppe den Gateway mit: systemctl --user stop openclaw-gateway.service"
      fi
      error "Starte danach den Installer erneut. Plugin, openclaw.json und Speicher sind unverändert."
      exit 1
    fi
    back_up_config
    # Mit dem Umbenennen gelten Snapshot, Ortsangabe und Sicherung zusammen.
    UNFINISHED_FILES=("$SNAP_FILE.partial")
    run_target "mv $(q "$SNAP_FILE.partial") $(q "$SNAP_FILE")"
    UNFINISHED_FILES=()
    ok "Snapshot erstellt: $SNAP_FILE"
    while IFS= read -r path; do
      [[ -z "$path" ]] || info "Darin enthalten ist auch $path."
    done < <(jq -r '.[].path' <<< "$SAVED_PLACES")
    LINKS=$(run_target "find $(q "$SNAPSHOT_ROOT")/ -type l 2>/dev/null || true" </dev/null | sed 's|//|/|' | grep -vxF -f <(jq -r '.[].path' <<< "$SAVED_PLACES"; echo "$SNAPSHOT_ROOT") || true)
    [[ -z "$LINKS" ]] || warn "Symbolische Links im Speicher. Ihre Ziele enthält der Snapshot nicht: $(head -5 <<< "$LINKS" | paste -sd ' ' -)"
    # Alte Snapshots aufräumen — max. 5 behalten
    run_target "ls -t $(q "$SNAPSHOT_DIR")/*.tar.gz 2>/dev/null | tail -n +6 | while IFS= read -r old; do rm -f -- \"\$old\" \"\${old%.tar.gz}.store\" \"\${old%.tar.gz}.json\" \"\${old%.tar.gz}\".place-*.tgz; done || true"
  fi
else
  if [[ "$PLUGIN_IN_USE" == "0" ]]; then
    info "Keine bestehende LanceDB gefunden — kein Snapshot nötig (Erstinstallation)."
  else
    info "Unter $SNAPSHOT_ROOT liegt noch kein Speicher, deshalb gibt es keinen Snapshot."
  fi
fi
if [[ "$DRY_RUN" == "0" ]]; then
  run_target "test -f $(q "$CONFIG_BACKUP")" || back_up_config
  info "Sicherung von openclaw.json: $CONFIG_BACKUP"
fi

# ─── Schritt 3: Plugins kopieren ──────────────────────────────────────────────

step "Schritt 3: Plugins kopieren"

EXTENSIONS_DIR="$TARGET_DIR/extensions"

if [[ "$DRY_RUN" == "0" ]]; then
  run_target "mkdir -p $(q "$EXTENSIONS_DIR")"
fi

info "Kopiere memory-lancedb-namespaced..."
copy_to_target "$PLUGIN_SRC" "$EXTENSIONS_DIR/"

info "Kopiere memory-lancedb-stock (LanceDB node_modules)..."
copy_to_target "$STOCK_SRC" "$EXTENSIONS_DIR/"

if [[ "$DRY_RUN" == "1" ]]; then
  dryrun "Würde Plugins nach $EXTENSIONS_DIR kopieren"
else
  ok "Plugins kopiert nach $EXTENSIONS_DIR"
fi

# ─── Schritt 3b: Feature-Cron-Plan (Vorschau) ─────────────────────────────────
# Nur advisory: der Gateway läuft an dieser Stelle noch mit der alten Config
# (ein Neustart folgt frühestens nach der Registry-Aktualisierung), daher nur --dry-run.
# setup-feature-crons.mjs selbst ist best-effort (exit 0 immer) — schlägt
# also nie den Installer fehl, egal ob openclaw/Gateway erreichbar sind.

step "Schritt 3b: Feature-Cron-Plan (Vorschau)"

FEATURE_CRON_SCRIPT="$EXTENSIONS_DIR/memory-lancedb-namespaced/scripts/setup-feature-crons.mjs"

if [[ "$DRY_RUN" == "1" ]]; then
  dryrun "Würde Feature-Cron-Plan anzeigen: node '$FEATURE_CRON_SCRIPT' --dry-run"
else
  if run_target "test -f $(q "$FEATURE_CRON_SCRIPT")"; then
    run_target "$(target_openclaw_env) node $(q "$FEATURE_CRON_SCRIPT") --dry-run" || true
    info "Hinweis: Nach dem Gateway-Neustart aktivieren mit:"
    info "  node '$FEATURE_CRON_SCRIPT'  (oder: /plur1bus setup crons)"
  else
    info "setup-feature-crons.mjs nicht im kopierten Plugin gefunden — übersprungen (nicht kritisch)."
  fi
fi

# ─── Schritt 4: openclaw.json patchen ─────────────────────────────────────────

step "Schritt 4: openclaw.json patchen"

if [[ "$KEEP_EXISTING_MEMORY_CONFIG" == "1" ]]; then
  # Der Speicher, den der Installer sichert und nennt, muss auch der des Plugins sein.
  PLUGIN_CONFIG=$(jq --arg store "$STORE_ROOT" '
    if $store == "" or (.config?.baseDbPath? // "" | tostring | test("\\S")) then . else .config.baseDbPath = $store end' <<< "$EXISTING_PLUGIN_ENTRY")
else
  # Reranker-Block aufbauen
  case "$RERANKER_PROVIDER" in
    cohere)
      if [[ -n "$COHERE_KEY" && "$COHERE_KEY" != "" ]]; then
        RERANKER_BLOCK=$(jq -n \
          --arg key "$COHERE_KEY" \
          --arg model "${RERANKER_MODEL:-rerank-v3.5}" \
          '{"provider": "cohere", "enabled": true, "apiKey": $key, "model": $model, "candidates": 20}')
      else
        RERANKER_BLOCK='{"provider": "disabled", "enabled": false}'
      fi
      ;;
    local-transformers)
      RERANKER_BLOCK=$(jq -n \
        --arg model "$RERANKER_LOCAL_MODEL" \
        --arg cacheDir "$RERANKER_LOCAL_CACHE_DIR" \
        '{"provider": "local-transformers", "enabled": true, "local": {"model": $model, "cacheDir": $cacheDir}, "candidates": 20}')
      ;;
    *)
      RERANKER_BLOCK='{"provider": "disabled", "enabled": false}'
      ;;
  esac

  # Merging-Block aufbauen
  if [[ "$USE_MERGING" == "y" ]]; then
    MERGING_BLOCK='{"enabled": true, "threshold": 0.70}'
    SCHICHT15_BLOCK='{"enabled": true, "minImportance": 0.7}'
  else
    MERGING_BLOCK='{"enabled": false}'
    SCHICHT15_BLOCK='{"enabled": false}'
  fi

  # Embedding Fallback Block
  if [[ "$USE_EMBEDDING_FALLBACK" == "y" ]]; then
    EMBEDDING_FALLBACK_BLOCK=$(jq -n \
      --arg key "$EMBEDDING_FALLBACK_KEY" \
      --arg baseUrl "$EMBEDDING_FALLBACK_BASEURL" \
      --arg model "$EMBEDDING_FALLBACK_MODEL" \
      '{
        "apiKey": (if $key == "" then null else $key end),
        "baseUrl": (if $baseUrl == "" then null else $baseUrl end),
        "model":   (if $model   == "" then null else $model   end)
      } | with_entries(select(.value != null))')
  else
    EMBEDDING_FALLBACK_BLOCK='null'
  fi

  # --- Obsidian-Vault einrichten -------------------------------------------
  # Bis 7.5.0 zeigte obsidianBridge.workspaces auf die Agenten-Workspaces, die
  # keine Vaults sind. requireVaultPathConfirmation blieb damit dauerhaft
  # unerfüllt und jede Installation stand auf "PENDING SETUP", ohne dass es
  # einen Weg gab, das abzuschliessen. Jetzt wird der Vault hier geklaert.
  OBSIDIAN_VAULT_PATH=""
  OBSIDIAN_BRIDGE_ENABLED="true"
  declare -a FOUND_VAULTS=()
  # Der Vault liegt beim Gateway, also auf dem Ziel.
  for probe_root in "$TARGET_HOME/Documents" "$TARGET_HOME/Obsidian" "$TARGET_HOME"; do
    while IFS= read -r marker; do
      [[ -n "$marker" ]] || continue
      FOUND_VAULTS+=("$(dirname "$(dirname "$marker")")")
    done < <(run_target "[ ! -d $(q "$probe_root") ] || find $(q "$probe_root") -maxdepth 3 -type f \
      \( -name app.json -o -name workspace.json \) -path '*/.obsidian/*' 2>/dev/null | head -20" </dev/null)
  done
  # Duplikate entfernen, Reihenfolge erhalten
  if ((${#FOUND_VAULTS[@]} > 0)); then
    mapfile -t FOUND_VAULTS < <(printf '%s\n' "${FOUND_VAULTS[@]}" | awk '!seen[$0]++')
  fi

  VAULT_CHOICES=("new" "skip")
  VAULT_QUESTION="new=neuen anlegen, skip=Bridge aus"
  if ((${#FOUND_VAULTS[@]} > 0)); then
    info "Obsidian erkannt. Gefundene Vaults:"
    for idx in "${!FOUND_VAULTS[@]}"; do
      printf '    [%d] %s\n' "$((idx + 1))" "${FOUND_VAULTS[$idx]}"
    done
    VAULT_CHOICES=("existing" "${VAULT_CHOICES[@]}")
    VAULT_QUESTION="existing=vorhandenen nutzen, $VAULT_QUESTION"
  else
    info "Kein Obsidian-Vault gefunden."
  fi
  if [[ "$MEMORY_CONFIG_MODE" == "reconfigure" ]]; then
    VAULT_CHOICES=("keep" "${VAULT_CHOICES[@]}")
    VAULT_QUESTION="keep=Einstellungen der Bridge unverändert lassen, $VAULT_QUESTION"
  fi
  prompt_choice OBSIDIAN_VAULT_MODE "Obsidian-Vault: $VAULT_QUESTION" "${VAULT_CHOICES[0]}" "${VAULT_CHOICES[@]}"

  case "$OBSIDIAN_VAULT_MODE" in
    keep)
      KEEP_OBSIDIAN=1
      ;;
    existing)
      if ((${#FOUND_VAULTS[@]} == 1)); then
        OBSIDIAN_VAULT_PATH="${FOUND_VAULTS[0]}"
      else
        prompt_vault_path "Nummer oder Pfad des zu nutzenden Vaults" "${FOUND_VAULTS[@]}"
      fi
      ;;
    new)
      prompt_vault_path "Pfad fuer den neuen Vault" "$TARGET_HOME/Documents/PLUR1BUS"
      if [[ "$DRY_RUN" == "1" ]]; then
        dryrun "Würde Vault anlegen: $OBSIDIAN_VAULT_PATH"
      elif [[ -n "$OBSIDIAN_VAULT_PATH" ]]; then
        vault_settings=$(q "$OBSIDIAN_VAULT_PATH/.obsidian/app.json")
        run_target "mkdir -p $(q "$OBSIDIAN_VAULT_PATH/.obsidian") && { [ -f $vault_settings ] ||
          printf '{\\n  \"attachmentFolderPath\": \"attachments\"\\n}\\n' > $vault_settings; }" </dev/null
        info "Vault angelegt: $OBSIDIAN_VAULT_PATH"
      fi
      ;;
    skip)
      OBSIDIAN_BRIDGE_ENABLED="false"
      info "Obsidian-Bridge bleibt ausgeschaltet."
      ;;
  esac

  if [[ "$OBSIDIAN_BRIDGE_ENABLED" == "true" && -n "$OBSIDIAN_VAULT_PATH" ]]; then
    info "Vault bestaetigen nach dem Start:"
    info "  plur1bus-obsidian use --session <key> --path $OBSIDIAN_VAULT_PATH"
    info "  plur1bus-obsidian confirm --session <key> --path $OBSIDIAN_VAULT_PATH --token <token>"
  fi

  # Workspaces-Array für obsidianBridge bauen: der gewaehlte Vault, sonst leer
  OBSIDIAN_WORKSPACES_JSON="["
  first_ws=1
  for agent in "${AGENT_LIST[@]}"; do
    # Der Bridge spiegelt in den Vault, nicht in den Agenten-Workspace. Ohne
    # gewaehlten Vault bleibt die Liste leer und die Bridge damit inaktiv.
    [[ -n "$OBSIDIAN_VAULT_PATH" ]] || continue
    [[ "$first_ws" -eq 0 ]] && OBSIDIAN_WORKSPACES_JSON+=","
    OBSIDIAN_WORKSPACES_JSON+=$(jq -n --arg id "$agent" --arg path "$OBSIDIAN_VAULT_PATH" \
      '{"workspaceId": $id, "agentId": $id, "path": $path}')
    first_ws=0
  done
  OBSIDIAN_WORKSPACES_JSON+="]"

  if [[ "$JINA_LICENSE_ACCEPTED" == "true" ]]; then
    MODEL_PREPARATION_BLOCK=$(jq -n \
      --arg profile "$MODEL_PREPARATION_PROFILE" \
      '{"profile": $profile, "acceptNonCommercialLicense": true}')
  else
    MODEL_PREPARATION_BLOCK='null'
  fi

  # Plugin-Config-Objekt
  PLUGIN_CONFIG=$(jq -n \
    --arg embedding_provider "$EMBEDDING_PROVIDER" \
    --arg openai_key "$OPENAI_KEY" \
    --arg embedding_model "$EMBEDDING_MODEL" \
    --arg embedding_base_url "${EMBEDDING_BASE_URL:-}" \
    --argjson embedding_dims "${EMBEDDING_DIMENSIONS:-3072}" \
    --arg embedding_local_model "$EMBEDDING_LOCAL_MODEL" \
    --arg embedding_local_revision "$EMBEDDING_LOCAL_REVISION" \
    --arg embedding_local_query_prefix "$EMBEDDING_LOCAL_QUERY_PREFIX" \
    --arg embedding_local_passage_prefix "$EMBEDDING_LOCAL_PASSAGE_PREFIX" \
    --arg embedding_local_cache_dir "$EMBEDDING_LOCAL_CACHE_DIR" \
    --arg db_path "${STORE_ROOT:-$TARGET_STORE}" \
    --argjson obsidian_workspaces "$OBSIDIAN_WORKSPACES_JSON" \
    --argjson obsidian_enabled "$OBSIDIAN_BRIDGE_ENABLED" \
    --argjson reranker "$RERANKER_BLOCK" \
    --argjson merging "$MERGING_BLOCK" \
    --argjson schicht15 "$SCHICHT15_BLOCK" \
    --argjson embedding_fallback "$EMBEDDING_FALLBACK_BLOCK" \
    --argjson model_preparation "$MODEL_PREPARATION_BLOCK" \
    '{
      "enabled": true,
      "config": ({
        "embedding": (
          if $embedding_provider == "local-transformers" then
            {
              "provider": "local-transformers",
              "local": {
                "model": $embedding_local_model,
                "revision": $embedding_local_revision,
                "dimensions": $embedding_dims,
                "queryPrefix": $embedding_local_query_prefix,
                "passagePrefix": $embedding_local_passage_prefix,
                "cacheDir": $embedding_local_cache_dir
              }
            }
          else
            {
              "provider": $embedding_provider,
              "apiKey": $openai_key,
              "model": $embedding_model,
              "dimensions": $embedding_dims
            }
          end
          | if $embedding_base_url != "" then . + {"baseUrl": $embedding_base_url} else . end
          | if $embedding_fallback != null then . + {"fallback": $embedding_fallback} else . end
        ),
        "baseDbPath": $db_path,
        "autoCapture": true,
        "autoRecall": true,
        "captureMaxChars": 15000,
        "summaryMaxWords": 150,
        "recallMinScore": 0.15,
        "autoRecallMinScore": 0.20,
        "duplicateThreshold": 0.95,
        "forgetThreshold": 0.30,
        "gc": {"enabled": true},
        "recall": {
          "importanceBoost": 0.3,
          "dedup": true,
          "dedupJaccard": 0.6,
          "canonicalFirst": true,
          "canonicalMinScore": 0.30,
          "canonicalMaxItems": 2
        },
        "reranker": $reranker,
        "merging": $merging,
        "schicht15": $schicht15,
        "obsidianBridge": {
          "enabled": $obsidian_enabled,
          "watch": false,
          "mode": "augment",
          "dryRun": true,
          "requireVaultPathConfirmation": true,
          "autoApplyLowRisk": false,
          "workspaces": $obsidian_workspaces,
          "graphLinks": {
            "semanticDiscovery": {
              "enabled": true,
              "maxPerRun": 500,
              "threshold": 0.78
            }
          }
        }
      } | if $model_preparation == null then . else . + {"modelPreparation": $model_preparation} end)
    }')
fi
if [[ "$MEMORY_CONFIG_MODE" == "reconfigure" ]]; then
  # Grundlage ist der bestehende Eintrag, der neue liefert nur die Antworten.
  RECONFIGURE_INPUT=$(jq --slurpfile old <(printf '%s' "$EXISTING_PLUGIN_ENTRY") --arg store "$STORE_ROOT" \
    --argjson agents "$AGENT_ROSTER" \
    --arg embedding "$KEEP_EMBEDDING" --arg reranker "$KEEP_RERANKER" --arg obsidianBridge "$KEEP_OBSIDIAN" '
    {existing: $old[0], selected: ., storeRoot: $store, folders: [$agents[].workspace // empty],
     keep: ($ARGS.named | with_entries(select(.value == "1")) | keys)}' <<< "$PLUGIN_CONFIG")
  if ! PLUGIN_CONFIG=$(HOME="${TARGET_HOME:-$HOME}" installer_config reconfigure-plugin-entry "$PLUGIN_ENTRY_CONDITION" <<< "$RECONFIGURE_INPUT"); then
    error "Mit dieser Auswahl würde das Plugin nicht starten, der Grund steht darüber. openclaw.json ist unverändert."
    exit 1
  fi
  while IFS= read -r kept_id; do
    info "Ein Agent arbeitet in dem Ordner, der bisher als Vault zur Workspace-ID '$kept_id' gehörte. Damit seine geteilten Karten und Freigaben gültig bleiben, steht die Zuordnung jetzt in neo.workspaces."
  done < <(jq -r --slurpfile old <(printf '%s' "$EXISTING_PLUGIN_ENTRY") \
    '(.config.neo.workspaces // []) - ($old[0].config.neo.workspaces // []) | .[].workspaceKey' <<< "$PLUGIN_CONFIG")
fi

PLUGIN_POLICY_INPUT=$(jq --arg mode "$FEATURE_POLICY_MODE" '{pluginEntry: ., mode: $mode}' <<< "$PLUGIN_CONFIG")
if ! PLUGIN_CONFIG=$(HOME="${TARGET_HOME:-$HOME}" installer_config complete-plugin-entry "$PLUGIN_ENTRY_CONDITION" <<< "$PLUGIN_POLICY_INPUT"); then
  error "Mit dieser Konfiguration würde das Plugin nicht starten, der Grund steht darüber. openclaw.json ist unverändert."
  exit 1
fi
if [[ "$DRY_RUN" == "0" && ( "$REMINDER_MODEL" == "jev" || "$REMINDER_MODEL" == "parser" ) ]]; then
  REMINDER_CONFIG=$(jq '.config.reminders // {}' <<< "$PLUGIN_CONFIG" | patch_reminder_settings)
  PLUGIN_CONFIG=$(jq --slurpfile reminders <(printf '%s' "$REMINDER_CONFIG") \
    '.config.reminders = $reminders[0]' <<< "$PLUGIN_CONFIG")
  REMINDER_STATUS=configured
fi
eval "$(printf '%s' "$PLUGIN_CONFIG" | jq -r '@sh "FINAL_MERGING_ENABLED=\(.config.merging.enabled // false)"')"

FINAL_FEATURE_PLAN_INPUT=$(jq -n \
  --slurpfile existing <(printf '%s' "$EXISTING_PLUGIN_ENTRY") \
  --slurpfile pluginEntry <(printf '%s' "$PLUGIN_CONFIG") \
  --arg log "$INSTALL_LOG_CONTENT" \
  --arg mode "$FEATURE_POLICY_MODE" \
  '($existing[0]) as $existing | {
    existingPluginEntry: (if $existing == null then null else $existing end),
    existingPluginConfig: (if $existing == null then {} else ($existing.config // {}) end),
    proposedPluginConfig: ($pluginEntry[0].config // {}),
    installLogContent: $log,
    mode: $mode
  }')
FEATURE_UPDATE_PLAN=$(installer_config feature-plan <<< "$FINAL_FEATURE_PLAN_INPUT")

# OpenClaw lädt genau ein Speicher-Plugin, das in plugins.slots.memory. Frühere
# Installer trugen dort memory-core ein und schlossen PLUR1BUS damit aus.
SWITCH_MEMORY_SLOT=0
if [[ "$EXISTING_MEMORY_SLOT" =~ [^[:space:]] && "$EXISTING_MEMORY_SLOT" != "$PLUGIN_ID" ]]; then
  slot_default="n"
  [[ "$EXISTING_MEMORY_SLOT" != "memory-core" ]] || slot_default="y"
  warn "plugins.slots.memory steht auf '$EXISTING_MEMORY_SLOT'. OpenClaw lädt nur dieses Speicher-Plugin, PLUR1BUS bliebe aus."
  # Ohne Rückfrage bleibt die Wahl bestehen, die Abschlussmeldung nennt den Befehl.
  if [[ "$NON_INTERACTIVE" == "0" && "$DRY_RUN" == "0" ]] && confirm "Auf $PLUGIN_ID umstellen?" "$slot_default"; then
    SWITCH_MEMORY_SLOT=1
  fi
fi

# Lokaler jq-Patch mit dem fertigen Plugin-Eintrag als Objekt
JQ_PATCH=$(cat <<'JQEOF'
# Plugin-Entry + Slot. Eine leere plugins.allow lässt alles zu, eine neue Liste
# würde alle anderen Plugins sperren. Deshalb nur eine vorhandene ergänzen.
if ((.plugins.allow // []) | length > 0 and index("memory-lancedb-namespaced") == null) then .plugins.allow += ["memory-lancedb-namespaced"] else . end
| if ((.plugins.slots.memory // "") | test("^\\s*$")) then .plugins.slots.memory = "memory-lancedb-namespaced" else . end
| .plugins.entries["memory-lancedb-namespaced"] = $plugin_config
JQEOF
)
[[ "$SWITCH_MEMORY_SLOT" == "0" ]] || JQ_PATCH+=$'\n| .plugins.slots.memory = "memory-lancedb-namespaced"'

if ! jq -e "$PLUGIN_ENTRY_CONDITION" <<< "$PLUGIN_CONFIG" >/dev/null 2>&1; then
  error "Der neue Plugin-Eintrag ist unvollständig. openclaw.json ist unverändert."
  exit 1
fi

# Nur Namen, denn unter den Einstellungen sind Schlüssel.
if [[ "$EXISTING_PLUGIN_ENTRY" != "null" && -n "$EXISTING_PLUGIN_ENTRY" ]]; then
  ENTRY_CHANGES=$(jq --slurpfile old <(printf '%s' "$EXISTING_PLUGIN_ENTRY") '{before: $old[0], after: .}' <<< "$PLUGIN_CONFIG" |
    installer_config compare-plugin-entries)
  info "Einstellungen von PLUR1BUS, die sich ändern: $(jq -r '.changed | if length == 0 then "keine" else join(", ") end' <<< "$ENTRY_CHANGES")"
  info "Unverändert bleiben: $(jq -r '.kept | if length == 0 then "keine" else join(", ") end' <<< "$ENTRY_CHANGES")"
fi

if [[ "$DRY_RUN" == "1" ]]; then
  dryrun "Würde openclaw.json mit Plugin-Config patchen"
  dryrun "  - eine vorhandene plugins.allow wird um memory-lancedb-namespaced ergänzt, eine neue nicht angelegt"
  if [[ "$EXISTING_MEMORY_SLOT" =~ [^[:space:]] ]]; then
    dryrun "  - plugins.slots.memory bleibt ohne Rückfrage '$EXISTING_MEMORY_SLOT'"
  else
    dryrun "  - plugins.slots.memory wird '$PLUGIN_ID'"
  fi
  dryrun "  - kein Backend-Wechsel: bestehende Legacy-Backends bleiben unverändert"
  dryrun "  - hooks.allowConversationAccess=true wird verbindlich sichergestellt; sonstige explizite Hooks bleiben erhalten"
  if [[ "$KEEP_EXISTING_MEMORY_CONFIG" == "1" ]]; then
    dryrun "  - bestehende Memory-Provider- und Embedding-Einstellungen übernehmen"
  elif [[ "$MEMORY_CONFIG_MODE" == "reconfigure" ]]; then
    dryrun "  - am bestehenden Eintrag ändern sich nur die oben genannten Einstellungen"
  else
    dryrun "  - plugins.entries.memory-lancedb-namespaced wird aus deiner Auswahl neu angelegt"
  fi
else
  # Config patchen (lokal: via jq + tmpfile, remote: via node inline)
  if [[ "$IS_REMOTE" == "1" ]]; then
    # Remote: Sende Plugin-Config als JSON, wende Patch via node.js an
    PLUGIN_CONFIG_ESCAPED=$(echo "$PLUGIN_CONFIG" | jq -c .)
    NEW_CONFIG=$(ssh "$SSH_HOST" node --input-type=module << NODEOF
import { readFileSync } from 'fs';
const cfg = JSON.parse(readFileSync($(json_string "$TARGET_CONFIG"), 'utf8'));
const plugin = ${PLUGIN_CONFIG_ESCAPED};
cfg.plugins = cfg.plugins || {};
if (cfg.plugins.allow?.length > 0 && !cfg.plugins.allow.includes('memory-lancedb-namespaced'))
  cfg.plugins.allow.push('memory-lancedb-namespaced');
cfg.plugins.slots = cfg.plugins.slots || {};
if ('${SWITCH_MEMORY_SLOT}' === '1' || !cfg.plugins.slots.memory?.trim()) cfg.plugins.slots.memory = 'memory-lancedb-namespaced';
cfg.plugins.entries = cfg.plugins.entries || {};
cfg.plugins.entries['memory-lancedb-namespaced'] = plugin;
console.log(JSON.stringify(cfg, null, 2));
NODEOF
    )
    write_target_config "$NEW_CONFIG"
  else
    # Lokal: via jq
    patch_local_config --slurpfile plugin_entries <(printf '%s' "$PLUGIN_CONFIG") \
      "\$plugin_entries[0] as \$plugin_config | $JQ_PATCH"
  fi
  ok "openclaw.json gepatcht"
fi

# ─── Schritt 4b: ActiveMemory-Plugin konfigurieren ────────────────────────────

if [[ "$USE_ACTIVE_MEMORY" == "y" ]]; then
  step "Schritt 4b: ActiveMemory-Plugin"

  if [[ "$KEEP_EXISTING_ACTIVE_MEMORY_CONFIG" == "1" ]]; then
    ACTIVE_MEMORY_CONFIG="$EXISTING_ACTIVE_MEMORY_ENTRY"
  else
    ACTIVE_MEMORY_MODEL="${DEFAULT_CHAT_MODEL:-}"
    ACTIVE_MEMORY_FALLBACK="${DEFAULT_CHAT_FALLBACK:-}"
    if [[ "$ACTIVE_MEMORY_MODE" == "reconfigure" ]]; then
      ACTIVE_MEMORY_MODEL=$(jq -r '.config?.model? // empty | strings' <<< "$EXISTING_ACTIVE_MEMORY_ENTRY")
      ACTIVE_MEMORY_FALLBACK=$(jq -r '.config?.modelFallback? // empty | strings' <<< "$EXISTING_ACTIVE_MEMORY_ENTRY")
    fi
    prompt_input ACTIVE_MEMORY_MODEL "ActiveMemory Modell (leer = OpenClaw default)" "$ACTIVE_MEMORY_MODEL"
    prompt_input ACTIVE_MEMORY_FALLBACK "ActiveMemory Fallback-Modell (leer = keiner)" "$ACTIVE_MEMORY_FALLBACK"

    ACTIVE_MEMORY_CONFIG=$(jq -n \
      --argjson existing "$EXISTING_ACTIVE_MEMORY_ENTRY" \
      --argjson agents "$(jq -c 'map(.id)' <<< "$AGENT_ROSTER")" \
      --arg model "$ACTIVE_MEMORY_MODEL" \
      --arg fallback "$ACTIVE_MEMORY_FALLBACK" \
      'if $existing != null then $existing | .enabled = true | .config.enabled = true else {
        "enabled": true,
        "config": {
          "enabled": true,
          "agents": $agents,
          "allowedChatTypes": ["direct"],
          "queryMode": "recent",
          "promptStyle": "balanced",
          "timeoutMs": 20000,
          "maxSummaryChars": 220,
          "persistTranscripts": false,
          "logging": true
        }
      } end
      | if $model != "" then .config.model = $model else . end
      | if $fallback != "" then .config.modelFallback = $fallback else . end')
  fi

  if [[ "$DRY_RUN" == "1" ]]; then
    if [[ "$KEEP_EXISTING_ACTIVE_MEMORY_CONFIG" == "1" ]]; then
      dryrun "Würde bestehende active-memory Config unverändert übernehmen"
    else
      dryrun "Würde active-memory aus deiner Auswahl konfigurieren; andere vorhandene Einstellungen bleiben"
    fi
  else
    if [[ "$IS_REMOTE" == "1" ]]; then
      ACTIVE_MEMORY_ESCAPED=$(echo "$ACTIVE_MEMORY_CONFIG" | jq -c .)
      NEW_CONFIG=$(ssh "$SSH_HOST" node --input-type=module << NODEOF2
import { readFileSync } from 'fs';
const cfg = JSON.parse(readFileSync($(json_string "$TARGET_CONFIG"), 'utf8'));
const am = ${ACTIVE_MEMORY_ESCAPED};
cfg.plugins = cfg.plugins || {};
if (cfg.plugins.allow?.length > 0 && !cfg.plugins.allow.includes('active-memory'))
  cfg.plugins.allow.push('active-memory');
cfg.plugins.entries = cfg.plugins.entries || {};
cfg.plugins.entries['active-memory'] = am;
console.log(JSON.stringify(cfg, null, 2));
NODEOF2
      )
      write_target_config "$NEW_CONFIG"
    else
      patch_local_config --argjson am "$ACTIVE_MEMORY_CONFIG" \
        'if ((.plugins.allow // []) | length > 0 and index("active-memory") == null) then .plugins.allow += ["active-memory"] else . end
         | .plugins.entries["active-memory"] = $am'
    fi
    ok "ActiveMemory-Plugin konfiguriert"
    if [[ "$ACTIVE_MEMORY_MODE" == "yes" ]]; then
      info "  ${#AGENT_LIST[@]} Agenten, queryMode=recent, promptStyle=balanced, timeout=20s, maxSummaryChars=220"
    fi
  fi
else
  info "ActiveMemory übersprungen (nicht aktiviert oder OpenClaw < 4.10)"
fi

# ─── Schritt 5: Speicherverzeichnisse anlegen ──────────────────────────────────

step "Schritt 5: Verzeichnisse anlegen"

if [[ "$DRY_RUN" == "0" ]]; then
  [[ -n "$WRITER_ROOT" ]] || warn "Speicherordner werden nicht angelegt: Der Speicherort ist nicht auflösbar."
  for agent in "${AGENT_LIST[@]}"; do
    [[ -z "$WRITER_ROOT" ]] || run_target "mkdir -p $(q "$WRITER_ROOT/$agent")"
    if [[ -n "${WORKSPACE_MAP[$agent]}" ]]; then
      run_target "mkdir -p $(q "${WORKSPACE_MAP[$agent]}/memory")"
      run_target "mkdir -p $(q "${WORKSPACE_MAP[$agent]}/.adaptive-learning")"
    fi
    ok "Verzeichnisse für Agent '$agent' angelegt"
  done
else
  dryrun "Würde Verzeichnisse anlegen für: ${AGENT_LIST[*]}"
fi

# ─── Schritt 6: memory-gc.mjs kopieren; Legacy-Cron nur explizit ─────────────

step "Schritt 6: TTL-GC-Script installieren"

TARGET_GC_SCRIPT="$TARGET_DIR/scripts/memory-gc.mjs"

# Maskiert einen Pfad für eine Crontab-Zeile. Sie läuft in /bin/sh, das $'…' aus
# printf %q nicht kennt, und cron macht aus einem % ohne \ einen Zeilenumbruch.
cron_quote() {
  printf "'%s'" "$(sed -e "s/'/'\\\\''/g" -e 's/%/\\%/g' <<< "$1")"
}

# Der Node-Pfad des Ziels. cron sucht nur in /usr/bin und /bin. Ein fester Ort
# überlebt ein Node-Update, den Pfad aus execPath gibt es danach oft nicht mehr.
TARGET_NODE=$(run_target "node -e '
  const fs = require(\"node:fs\");
  const own = fs.realpathSync(process.execPath);
  const fixed = [\"/usr/bin/node\", \"/usr/local/bin/node\", \"/opt/homebrew/bin/node\"];
  console.log(fixed.find((path) => fs.existsSync(path) && fs.realpathSync(path) === own) ?? own);
'" 2>/dev/null </dev/null | tail -n 1) || TARGET_NODE=""
[[ "$TARGET_NODE" == /* ]] || TARGET_NODE=""
CRON_LINE="0 3 * * * $(cron_quote "${TARGET_NODE:-/usr/bin/node}") $(cron_quote "$TARGET_GC_SCRIPT") >> $(cron_quote "$TARGET_DIR/logs/memory-gc.log") 2>&1"

# GC-Script mit angepassten Pfaden erstellen
GC_CONTENT=$(cat << GCEOF
#!/usr/bin/env node
// memory-gc.mjs — Purges expired LanceDB memories for all agents.
// Optional daily job for the user crontab, added by the installer with --legacy-host-cron:
// ${CRON_LINE}

import { existsSync } from "node:fs";
import { connect } from $(json_string "$TARGET_DIR/extensions/memory-lancedb-stock/node_modules/@lancedb/lancedb/dist/index.js");

const BASE = $(json_string "$WRITER_ROOT");
const AGENTS = $(jq -c 'map(.id)' <<< "$AGENT_ROSTER");
const TABLE = "memories";

const now = Date.now();
let totalPurged = 0;

console.log(\`[memory-gc] \${new Date().toISOString()} — start\`);

for (const agentId of AGENTS) {
  try {
    // connect() would create the folder.
    if (!existsSync(\`\${BASE}/\${agentId}\`)) {
      console.log(\`[memory-gc] \${agentId}: no store, skipping\`);
      continue;
    }
    const db = await connect(\`\${BASE}/\${agentId}\`);
    const tableNames = await db.tableNames();
    if (!tableNames.includes(TABLE)) {
      console.log(\`[memory-gc] \${agentId}: table not found, skipping\`);
      continue;
    }
    const table = await db.openTable(TABLE);
    const before = await table.countRows();
    await table.delete(\`expiresAt > 0 AND expiresAt < \${now}\`);
    const after = await table.countRows();
    const purged = before - after;
    console.log(\`[memory-gc] \${agentId}: \${purged} purged (\${after} remaining)\`);
    totalPurged += purged;
  } catch (e) {
    console.error(\`[memory-gc] \${agentId}: failed — \${e.message}\`);
  }
}

console.log(\`[memory-gc] done. total purged: \${totalPurged}\`);
GCEOF
)

if [[ -z "$WRITER_ROOT" ]]; then
  warn "GC-Script und Cron-Eintrag werden ausgelassen: Der Speicherort ist nicht auflösbar. Ein vorhandenes $TARGET_GC_SCRIPT bleibt unverändert; prüfe dort den Pfad in BASE."
elif [[ "$DRY_RUN" == "0" ]]; then
  run_target "mkdir -p $(q "$TARGET_DIR/scripts") $(q "$TARGET_DIR/logs")"
  write_target_file "$TARGET_GC_SCRIPT" "$GC_CONTENT"
  run_target "chmod +x $(q "$TARGET_GC_SCRIPT")"
  ok "memory-gc.mjs erstellt: $TARGET_GC_SCRIPT"
else
  dryrun "Würde $TARGET_GC_SCRIPT erstellen"
fi

# Cron-Eintrag — Legacy User-Crontab. Im v4-Normalbetrieb übernehmen
# OpenClaw-managed Agent-Crons/Plugin-Services die Wartung.
GC_CRON_ENTRIES=$(run_target "(crontab -l 2>/dev/null || true) | grep 'memory-gc' || true" </dev/null)

if [[ "$LEGACY_HOST_CRON" != "1" ]]; then
  info "Legacy-User-Crontab wird nicht eingerichtet. OpenClaw-managed Crons/Plugin-Services bleiben Primärpfad."
  info "Bei Bedarf explizit erneut mit --legacy-host-cron ausführen."
elif [[ -z "$WRITER_ROOT" ]]; then
  : # oben gemeldet
elif [[ "$DRY_RUN" == "1" ]]; then
  dryrun "Würde zu User-Crontab hinzufügen: $CRON_LINE"
else
  if [[ -n "$GC_CRON_ENTRIES" ]]; then
    warn "Cron-Eintrag 'memory-gc' in User-Crontab bereits vorhanden — übersprungen."
  elif [[ -z "$TARGET_NODE" ]]; then
    warn "Kein Cron-Eintrag: Der Pfad von Node auf dem Ziel ist nicht ermittelbar."
    warn "Trage die Zeile mit dem richtigen Pfad von Hand ein: $CRON_LINE"
  else
    if run_target "(crontab -l 2>/dev/null || true; printf '%s\\n' $(q "$CRON_LINE")) | crontab -" 2>/dev/null; then
      ok "Cron-Eintrag in User-Crontab eingetragen (täglich 03:00)"
    else
      warn "Konnte User-Crontab nicht schreiben."
      warn "Manuell eintragen: $CRON_LINE"
    fi
  fi
fi

# Bis 7.29.3 stand der Node-Pfad fest in der Zeile, und das Log lag in einem Ordner,
# den niemand anlegt. Fehlt eines von beiden, startet der Job nicht.
if [[ -z "$WRITER_ROOT" || -z "$GC_CRON_ENTRIES" ]]; then
  : # nichts zu melden
elif grep -F -- "$TARGET_GC_SCRIPT" <<< "$GC_CRON_ENTRIES" | grep -q '^[^#]*>> /tmp/openclaw/memory-gc\.log'; then
  warn "Der Cron-Eintrag 'memory-gc' stammt von einem früheren Installer. Er läuft nur, wenn es /usr/bin/node und den Ordner /tmp/openclaw gibt."
  warn "Er bleibt unverändert. Ersetze ihn mit crontab -e durch: $CRON_LINE"
elif [[ "$LEGACY_HOST_CRON" == "1" ]] && ! grep -Fxq -- "$CRON_LINE" <<< "$GC_CRON_ENTRIES"; then
  warn "Der Eintrag weicht von der Zeile für dieses Ziel ab und bleibt unverändert. Sie lautet: $CRON_LINE"
fi

# Frühere Fassungen trugen einen Job für maintain-knowledge-md.mjs ein. Das Skript
# liegt seit 5.0.0 nicht mehr bei, KNOWLEDGE.md pflegt das Plugin (knowledge_update).
STALE_MAINTAINER="$TARGET_DIR/scripts/maintain-knowledge-md.mjs"
if run_target "[ ! -f $(q "$STALE_MAINTAINER") ] && crontab -l 2>/dev/null | grep -q 'maintain-knowledge-md'"; then
  warn "Die User-Crontab ruft das nicht mehr vorhandene maintain-knowledge-md.mjs auf. Entferne die Zeile mit crontab -e."
fi

# ─── Schritt 7: Dokumentation kopieren ────────────────────────────────────────

step "Schritt 7: Dokumentation kopieren"

for doc in "${DOC_FILES[@]}"; do
  src_doc="$SOURCE_DIR/$doc"
  if [[ -f "$src_doc" ]]; then
    if [[ "$DRY_RUN" == "1" ]]; then
      dryrun "Würde kopieren: $doc → $TARGET_DIR/$doc"
    else
      if [[ "$IS_REMOTE" == "1" ]]; then
        ssh "$SSH_HOST" "cat > $(q "$TARGET_DIR/$doc")" < "$src_doc"
      else
        cp "$src_doc" "$TARGET_DIR/$doc"
      fi
      ok "Kopiert: $doc → $TARGET_DIR/$doc"
    fi
  else
    warn "$doc nicht gefunden in $SOURCE_DIR — übersprungen"
  fi
done

# ─── Schritt 8: SOUL.md — Conflict-Log-Sektion ────────────────────────────────

step "Schritt 8: SOUL.md Conflict-Log-Sektion"

SOUL_SECTION=$(cat << 'SOULEOF'

## 🔍 Conflict-Log — Decision-Konflikte

`.adaptive-learning/conflict-log.jsonl` ist ein Audit-Trail für widersprüchliche decision-Memories.
Prüfe in jeder Unterhaltung: wenn du im Kontext eine `<conflict-review-reminder>`-Notiz siehst,
sprich den Nutzer aktiv an: "Ich habe X unaufgelöste Konflikte im Log — willst du die durchgehen?"

**Wichtig:** Rotieren oder löschen ERST nach expliziter Bestätigung.
Unreviewed Konflikte sind nicht abgelaufen — sie warten auf Auflösung.
SOULEOF
)

for agent in "${AGENT_LIST[@]}"; do
  ws="${WORKSPACE_MAP[$agent]}"
  [[ -n "$ws" ]] || continue
  soul_path="$ws/SOUL.md"
  soul_exists=$(run_target "test -f $(q "$soul_path") && echo yes || echo no" 2>/dev/null)

  if [[ "$soul_exists" == "yes" ]]; then
    already=$(run_target "grep -q 'conflict-log' $(q "$soul_path") && echo yes || echo no" 2>/dev/null)
    if [[ "$already" == "yes" ]]; then
      info "SOUL.md von '$agent': Conflict-Log-Sektion bereits vorhanden — übersprungen"
    else
      if [[ "$DRY_RUN" == "1" ]]; then
        dryrun "Würde SOUL.md von '$agent' um Conflict-Log-Sektion ergänzen"
      else
        append_target_file "$soul_path" "$SOUL_SECTION"
        ok "SOUL.md von '$agent': Conflict-Log-Sektion hinzugefügt"
      fi
    fi
  else
    warn "SOUL.md für Agent '$agent' nicht gefunden ($soul_path) — übersprungen"
  fi
done

# ─── Schritt 8b: AGENTS.md Memory-Tool-Instruktionen ──────────────────────────

step "Schritt 8b: AGENTS.md Memory-Tool-Instruktionen"

for agent in "${AGENT_LIST[@]}"; do
  ws="${WORKSPACE_MAP[$agent]}"
  [[ -n "$ws" ]] || continue
  agents_path="$ws/AGENTS.md"
  agents_exists=$(run_target "test -f $(q "$agents_path") && echo yes || echo no" 2>/dev/null)

  if [[ "$agents_exists" == "yes" ]]; then
    if [[ "$DRY_RUN" == "1" ]]; then
      dryrun "Würde AGENTS.md von '$agent' auf echte Memory-Tool-Nutzung patchen"
      continue
    fi
    before_agents=$(read_target_file "$agents_path")
    after_agents=$(printf '%s' "$before_agents" | node "$AGENTS_PATCHER_HELPER" --stdin)
    if [[ -z "$after_agents" && -n "$before_agents" ]]; then
      error "Der Helfer für AGENTS.md hat kein Ergebnis geliefert. AGENTS.md von '$agent' ist unverändert."
      exit 1
    elif [[ "$after_agents" == "$before_agents" ]]; then
      info "AGENTS.md von '$agent': Memory-Tool-Instruktionen bereits aktuell — übersprungen"
    else
      write_target_file "$agents_path" "$after_agents"
      ok "AGENTS.md von '$agent': Legacy-Pseudo-Tool-Beispiel ersetzt"
    fi
  else
    warn "AGENTS.md für Agent '$agent' nicht gefunden ($agents_path) — übersprungen"
  fi
done

# ─── Schritt 9: Native OpenClaw-Integration ──────────────────────────────────
# Seit 7.5.0 nutzt PLUR1BUS ausschließlich öffentliche Plugin-, Gateway- und
# CLI-Capabilities. Der Installer verändert weder OpenClaw-Dist-Dateien noch
# node_modules. Fehlende Capabilities werden beim Pluginstart fail-closed
# gemeldet; nur die betroffenen Feature-Crons bleiben dann deaktiviert.

step "Schritt 9: Native OpenClaw-Integration"
info "Keine OpenClaw-Host-Patches erforderlich oder zulässig."

# Semantic-Discovery und REM-Dream legt setup-feature-crons.mjs mit den übrigen
# Feature-Crons an, je Agent und als Befehl. Es stellt auch die Jobs um, die
# dieser Installer bis 7.29.3 selbst in die State-DB schrieb.
info "Feature-Crons nach dem Gateway-Start anlegen: node $(q "$FEATURE_CRON_SCRIPT")  (oder: /plur1bus setup crons)"

# ─── Schritt 10: OpenClaw Plugin-Registry aktualisieren ──────────────────────

step "Schritt 10: OpenClaw Plugin-Registry aktualisieren"
refresh_plugin_registry
if [[ "$DRY_RUN" == "0" && "$REMINDER_STATUS" != "skipped" ]]; then
  case "$REMINDER_MODEL" in
    d1-2b|kev-4b) prepare_local_reminder_model ;;
  esac
fi

# ─── Schritt 11: Abschluss ────────────────────────────────────────────────────

PLUGIN_BLOCKER=""
[[ "$DRY_RUN" == "1" ]] || PLUGIN_BLOCKER=$(plugin_blocker)

echo
if [[ -z "$PLUGIN_BLOCKER" ]]; then
  echo -e "${BOLD}╔══════════════════════════════════════════════════════════╗${RESET}"
  echo -e "${BOLD}║   Installation abgeschlossen                              ║${RESET}"
  echo -e "${BOLD}╚══════════════════════════════════════════════════════════╝${RESET}"
else
  echo -e "${BOLD}${YELLOW}Dateien installiert, aber PLUR1BUS ist nicht aktiv.${RESET}"
  warn "$PLUGIN_BLOCKER"
fi
[[ "$DRY_RUN" == "1" ]] || warn_installer_allowlist
echo

if [[ "$DRY_RUN" == "1" ]]; then
  warn "DRY-RUN: Keine Änderungen vorgenommen. Erneut ohne --dry-run ausführen."
  exit 0
fi

case "$REMINDER_STATUS" in
  configured) REMINDER_SUMMARY="$REMINDER_MODEL" ;;
  failed|skipped) REMINDER_SUMMARY="$REMINDER_MODEL ausstehend. Öffne im Dashboard die Karte „Reminder-Erkennung“." ;;
  *) REMINDER_SUMMARY="Automatisch (Plugin-Vorgabe) oder vorhandene Einstellung" ;;
esac

if [[ "$NON_INTERACTIVE" == "1" ]]; then
  NOTICE_PATH="$TARGET_DIR/state/plur1bus-pending-notice.json"
  NOTICE_TEXT=$'+++ PLUR1BUS — Make your agent yours! +++\n\nPlease complete the installation by running:\n\n/plur1bus start'
  NOTICE_TEXT+=$'\n\nReminder-Erkennung: '"$REMINDER_SUMMARY"
  NOTICE_JSON=$(NOTICE_TEXT="$NOTICE_TEXT" node -e 'console.log(JSON.stringify({ kind: "plur1bus_start_notice", text: process.env.NOTICE_TEXT, createdAt: new Date().toISOString(), ttlMs: 604800000 }, null, 2))')
  run_target "mkdir -p $(q "$TARGET_DIR/state")"
  write_target_file "$NOTICE_PATH" "$NOTICE_JSON"
  ok "PLUR1BUS Start Notice bereitgestellt: $NOTICE_PATH"
fi

PACKAGE_VERSION=$(node -e "try { console.log(JSON.parse(require('fs').readFileSync(process.argv[1], 'utf8')).version || '') } catch { console.log('') }" "$SOURCE_DIR/package.json")
INSTALL_MODE="install"
[[ "$FEATURE_UPDATE_IS_UPDATE" == "true" ]] && INSTALL_MODE="update"
INSTALL_EVENT_INPUT=$(jq -n \
  --arg packageVersion "$PACKAGE_VERSION" \
  --arg installMode "$INSTALL_MODE" \
  --arg featureMode "$FEATURE_POLICY_MODE" \
  --arg reminderChoice "$REMINDER_MODEL" \
  --arg reminderStatus "$REMINDER_STATUS" \
  --slurpfile after <(jq '(.config // {}) | del(.reminders.jev.apiKey)' <<< "$PLUGIN_CONFIG") \
  --slurpfile before <(jq '(.config // {}) | del(.reminders.jev.apiKey)' <<< "$EXISTING_PLUGIN_ENTRY") \
  --argjson detectedBy "$(jq '.detectedBy' <<< "$FEATURE_UPDATE_PLAN")" \
  '{
    packageVersion: $packageVersion,
    installMode: $installMode,
    featureMode: $featureMode,
    reminderModel: {choice: $reminderChoice, status: $reminderStatus},
    detectedBy: $detectedBy,
    beforeConfig: $before[0],
    afterConfig: $after[0]
  }')
INSTALL_EVENT=$(installer_config install-event <<< "$INSTALL_EVENT_INPUT" | jq -c .)
run_target "mkdir -p $(q "$TARGET_DIR/state")"
append_target_file "$INSTALL_LOG_PATH" "$INSTALL_EVENT"
ok "PLUR1BUS Install-Log aktualisiert: $INSTALL_LOG_PATH"
info "Reminder-Erkennung: $REMINDER_SUMMARY"

echo -e "${BOLD}Nächste Schritte:${RESET}"
echo
if [[ "$REMINDER_GATEWAY_RESTARTED" == "1" ]]; then
  echo "  1. Gateway wurde neu gestartet."
else
  echo "  1. Gateway neu starten:"
  if [[ "$IS_REMOTE" == "1" ]]; then
    echo "     ssh $SSH_HOST 'systemctl --user restart openclaw-gateway.service'"
  else
    echo "     systemctl --user restart openclaw-gateway.service"
  fi
fi
echo
echo "  2. Plugin-Status prüfen:"
if [[ "$IS_REMOTE" == "1" ]]; then
  echo "     ssh $SSH_HOST 'journalctl --user -u openclaw-gateway -n 30 | grep memory-lancedb'"
else
  echo "     journalctl --user -u openclaw-gateway -n 30 | grep memory-lancedb"
fi
echo
if [[ -n "$WRITER_ROOT" ]]; then
  echo "  3. GC-Script testen:"
  echo "     node $TARGET_GC_SCRIPT"
else
  echo "  3. Speicherort in openclaw.json prüfen und den Installer erneut ausführen."
fi
echo
echo "  4. Erster Memory-Store und Recall testen (via Agent-Chat):"
echo "     Nutze das echte Tool memory_store mit: {\"text\":\"Testfakt\",\"category\":\"fact\",\"importance\":0.5}"
echo "     Nutze das echte Tool memory_recall mit: {\"query\":\"Testfakt\"}"
echo
if [[ "$FINAL_MERGING_ENABLED" != "true" ]]; then
  echo -e "${YELLOW}  Hinweis: LLM-Merging wurde nicht aktiviert. Für bessere Memory-Qualität${RESET}"
  echo -e "${YELLOW}  merging.enabled manuell oder über ein explizites Profil aktivieren; ohne Route nutzt es das effektive OpenClaw-Agentenmodell.${RESET}"
  echo -e "${YELLOW}  Pfad: plugins.entries.memory-lancedb-namespaced.config.merging${RESET}"
  echo
fi
if [[ "$USE_ACTIVE_MEMORY" == "n" ]]; then
  echo -e "${YELLOW}  Hinweis: ActiveMemory wurde nicht aktiviert (erfordert OpenClaw ≥ 4.10).${RESET}"
  echo -e "${YELLOW}  Manuell aktivieren: plugins.entries[\"active-memory\"] = {...}, bei gesetzter plugins.allow auch dort eintragen.${RESET}"
  echo -e "${YELLOW}  Doku: how-to-memory-perfect.md §ActiveMemory${RESET}"
  echo
fi

echo -e "  Daten erhalten: ${STORE_ROOT:-Speicherort nicht auflösbar, nicht verändert}"
echo -e "  Doku: ${TARGET_DIR}/how-to-memory.md"
echo -e "        ${TARGET_DIR}/HOW-TO-OBSIDIAN.md"
echo -e "        ${TARGET_DIR}/how-to-memory-perfect.md"
echo
echo -e "  Rollback (falls nötig):"
echo -e "    $0 --rollback $TARGET"
echo
if [[ -n "$PLUGIN_BLOCKER" ]]; then
  error "PLUR1BUS ist installiert, aber nicht aktiv. $PLUGIN_BLOCKER"
  exit "$EXIT_PLUGIN_BLOCKED"
fi
