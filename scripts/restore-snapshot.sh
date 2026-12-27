#!/usr/bin/env bash
set -euo pipefail

DRY_RUN=true
SNAPSHOT_PATH=""

# Parse arguments
for arg in "$@"; do
  case "$arg" in
    --confirm)
      DRY_RUN=false
      ;;
    --help|-h)
      echo "Usage: $0 [--confirm] <snapshot-path>"
      echo ""
      echo "  Default: dry-run (shows what would be restored)"
      echo "  --confirm: actually restore"
      echo ""
      echo "Examples:"
      echo "  $0 ~/.openclaw/.snapshots/plur1bus-20260101-120000"
      echo "  $0 --confirm ~/.openclaw/.snapshots/plur1bus-20260101-120000"
      exit 0
      ;;
    -*)
      echo "Unknown option: $arg"
      exit 1
      ;;
    *)
      if [[ -n "${SNAPSHOT_PATH:-}" ]]; then
        echo "Error: multiple snapshot paths provided"
        exit 1
      fi
      SNAPSHOT_PATH="$arg"
      ;;
  esac
done

if [[ -z "${SNAPSHOT_PATH:-}" ]]; then
  echo "Error: no snapshot path provided"
  echo "Usage: $0 [--confirm] <snapshot-path>"
  exit 1
fi

if [[ ! -d "$SNAPSHOT_PATH" ]]; then
  echo "Error: snapshot directory does not exist: $SNAPSHOT_PATH"
  exit 1
fi

# Die Konfiguration nennt State-Verzeichnis, Store und Tombstone-Registry. Ist
# ihr Ort unklar, wird nichts angefasst. Die Registry wird NICHT aus dem Snapshot
# restauriert (der Snapshot ist älter). Sie bleibt erhalten und wird nach dem
# Restore erneut angewendet. Nur Einträge, die dort fehlen, kommen aus dem
# Snapshot. Eigene Variablennamen: Ein exportiertes OPENCLAW_HOME erreichte sonst
# jeden späteren Aufruf mit falschem Wert.
REAPPLY="$(dirname "$0")/reapply-tombstones.mjs"
PATHS="$(node "$REAPPLY" --paths)" || {
  echo "ERROR: cannot locate the store and the deletion registry, nothing was restored."
  exit 1
}
{ IFS= read -r STATE_DIR; IFS= read -r STORE_ROOT; IFS= read -r TOMBSTONE_REGISTRY; } <<< "$PATHS"

# Validate snapshot path with realpath (prefix match, not string contains)
SNAPSHOT_REAL="$(realpath "$SNAPSHOT_PATH")"
home_real="$(realpath "$STATE_DIR")"
snapshots_expected="$home_real/.snapshots"

case "$SNAPSHOT_REAL" in
  "$snapshots_expected"/*)
    ;;
  *)
    echo "Error: invalid snapshot path (must be inside $snapshots_expected)"
    exit 1
    ;;
esac

# Validate manifest exists
if [[ ! -f "$SNAPSHOT_PATH/manifest.json" ]]; then
  echo "Error: manifest.json missing in snapshot (not a valid snapshot?)"
  exit 1
fi

# GNU, else BSD stat.
mode_of() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }

# Create the folder $3 in $2 as it is in $1.
make_folder() {
  [[ ! -d "$2/$3" ]] || return 0
  make_folder "$1" "$2" "$(dirname "$3")" && mkdir "$2/$3" && chmod "$(mode_of "$1/$3")" "$2/$3"
}

# Put the symbolic links of the folder $1 back into $2, where their place is free.
put_links() {
  local link
  [[ -d "$1" ]] || return 0
  while IFS= read -r -d '' link; do
    link="${link#"$1"/}"
    if [[ -L "$2/$link" ]]; then continue; fi
    if [[ -e "$2/$link" ]] || ! make_folder "$1" "$2" "$(dirname "$link")"; then
      echo "[REPLACED] The snapshot fills the place of the link $2/$link, it is now only in $1"
      continue
    fi
    cp -P "$1/$link" "$2/$link"
  done < <(find "$1" -type l -print0)
}

# A restore that did not get to its end left a store without its links. They,
# the media and the current receipts are only in the safety copy of that run.
# The links come first: the check below finds the folders behind them.
UNFINISHED="$snapshots_expected/.restore-unfinished"
if [[ -e "$home_real/memory/.snapshots/.restore-unfinished" ]]; then
  echo "ERROR: a restore with scripts/snapshot-store.mjs did not finish. Run its restore command again first, it puts the previous state back. Nothing was restored."
  exit 1
fi
ORIGIN=""
ORIGIN_STORE=""
if [[ -f "$UNFINISHED" ]]; then
  { IFS= read -r ORIGIN || true; IFS= read -r ORIGIN_STORE || true; } < "$UNFINISHED"
  if [[ -n "$ORIGIN" && -f "$snapshots_expected/$ORIGIN/manifest.json" ]]; then
    ORIGIN="$snapshots_expected/$ORIGIN"
    echo "NOTE: an earlier restore did not finish. What was there before it is in $ORIGIN."
    if $DRY_RUN; then echo "      --confirm puts its links back first."
    elif [[ -d "$ORIGIN_STORE" ]]; then put_links "$ORIGIN/memory/lancedb-namespaced" "$ORIGIN_STORE"; fi
  else
    ORIGIN=""
  fi
fi

# Checked before anything is touched, also in a dry run.
PLAN="$(node "$REAPPLY" --check-snapshot "$SNAPSHOT_REAL")" || {
  echo "ERROR: the snapshot does not fit this installation, nothing was restored."
  exit 1
}
PLACE_KEYS=()
PLACE_PATHS=()
KEPT=()
EXCLUDE=()
MEDIA=()
while IFS=$'\t' read -r kind value path; do
  case "$kind" in
    store) STORE_DEST="$value" ;;
    whole) STORE_SAVED="$value" ;;
    generation) GENERATION="$value" ;;
    place) PLACE_KEYS+=("$value"); PLACE_PATHS+=("$path") ;;
    kept) KEPT+=("$path ($value)") ;;
    places) PLACES_JSON="$value" ;;
    excluded) EXCLUDED_JSON="$value" ;;
    exclude) EXCLUDE+=("$value") ;;
    media) MEDIA+=("$value") ;;
  esac
done <<< "$PLAN"
if [[ "$ORIGIN_STORE" != "$STORE_DEST" ]]; then ORIGIN=""; fi

echo "=== Restore Report ==="
echo "Snapshot:    $SNAPSHOT_REAL"
echo "Mode:        $(if $DRY_RUN; then echo "DRY-RUN (use --confirm to restore)"; else echo "LIVE"; fi)"
echo ""

# Paths to restore (same as backup)
RESTORE_PATHS=(
  "memory/lancedb-namespaced"
  "memory/_archive"
  "memory/run-state.json"
  "vault"
  "memory/merge-proposals.jsonl"
)

# Snapshots up to 7.29.3 name no store. They hold memory/lancedb-namespaced of
# the OpenClaw directory and go back there. Newer ones hold the configured store.
STORE_REL="memory/lancedb-namespaced"
STORE_IS_MEMORY=false
if [[ -d "$STORE_DEST" && "$(realpath "$STORE_DEST")" == "$(realpath "$STATE_DIR/memory" 2>/dev/null)" ]]; then STORE_IS_MEMORY=true; fi
case "$home_real/" in
  "$(realpath "$STORE_DEST" 2>/dev/null || echo "$STORE_DEST")"/*)
    echo "ERROR: the store $STORE_DEST contains the OpenClaw directory, nothing was restored."
    exit 1
    ;;
esac

# A store set to <state>/memory also holds the snapshots, the deletion registry
# and what RESTORE_PATHS names there. What the snapshot left out on purpose
# stays in the live store and is not part of the safety copy either.
store_entries() {
  local entry name
  shopt -s dotglob nullglob
  for entry in "$1"/*; do
    if [[ "$1" == "$STORE_DEST" ]]; then
      for name in ${EXCLUDE[@]+"${EXCLUDE[@]}"}; do if [[ "$(basename "$entry")" == "$name" ]]; then continue 2; fi; done
    fi
    case "$(basename "$entry")" in
      .snapshots|_tombstones) ;;
      _archive|run-state.json|merge-proposals.jsonl) $STORE_IS_MEMORY || printf '%s\0' "$entry" ;;
      *) printf '%s\0' "$entry" ;;
    esac
  done
  shopt -u dotglob nullglob
}

copy_store() {
  local entry
  if [[ ! -d "$2" ]]; then
    mkdir -p "$2"
    chmod "$(mode_of "$1/")" "$2"
    # Pools are for the owner alone.
    if [[ "$(basename "$2")" == .plur1bus-shared ]]; then chmod 700 "$2"; fi
  fi
  while IFS= read -r -d '' entry; do cp -R "$entry" "$2/"; done < <(store_entries "$1")
}

# Replace the content of $2 with that of $1. A snapshot holds no symbolic links.
# Those of the live folder come back from its safety copy $3.
replace_store() {
  local entry
  while IFS= read -r -d '' entry; do rm -rf "$entry"; done < <(store_entries "$2")
  copy_store "$1" "$2"
  put_links "$3" "$2"
}

# Safety backup of current state before live restore
if ! $DRY_RUN; then
  SAFETY_TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
  SAFETY_PATH="$snapshots_expected/pre-restore-safety-$SAFETY_TIMESTAMP"
  # Never into the copy of another run.
  for ((copy = 2; ; copy++)); do
    [[ -e "$SAFETY_PATH" ]] || break
    SAFETY_PATH="$snapshots_expected/pre-restore-safety-$SAFETY_TIMESTAMP-$copy"
  done
  mkdir -m 700 "$SAFETY_PATH"
  echo "Creating safety backup: $SAFETY_PATH"

  if [[ -d "$STORE_DEST" ]]; then
    copy_store "$STORE_DEST" "$SAFETY_PATH/$STORE_REL"
  fi
  for rel in "${RESTORE_PATHS[@]}"; do
    if [[ "$rel" == "$STORE_REL" ]]; then continue; fi
    src="$STATE_DIR/$rel"
    dest="$SAFETY_PATH/$rel"
    if [[ -e "$src" ]]; then
      mkdir -p "$(dirname "$dest")"
      if [[ -d "$src" ]]; then
        cp -R "$src" "$dest"
      else
        cp -p "$src" "$dest"
      fi
    fi
  done
  for index in ${PLACE_KEYS[@]+"${!PLACE_KEYS[@]}"}; do
    [[ -d "${PLACE_PATHS[$index]}" ]] || continue
    mkdir -p "$SAFETY_PATH/places/${PLACE_KEYS[$index]}"
    chmod "$(mode_of "${PLACE_PATHS[$index]}/")" "$SAFETY_PATH/places/${PLACE_KEYS[$index]}"
    cp -R "${PLACE_PATHS[$index]}/." "$SAFETY_PATH/places/${PLACE_KEYS[$index]}/"
  done
  if [[ -d "$TOMBSTONE_REGISTRY" ]]; then
    case "$TOMBSTONE_REGISTRY" in
      "$STATE_DIR"/*) dest="$SAFETY_PATH/${TOMBSTONE_REGISTRY#"$STATE_DIR"/}" ;;
      *) dest="$SAFETY_PATH/_tombstones" ;;
    esac
    mkdir -p "$(dirname "$dest")"
    cp -R "$TOMBSTONE_REGISTRY" "$dest"
  fi

  cat > "$SAFETY_PATH/manifest.json" <<EOF
{
  "createdAt": "$SAFETY_TIMESTAMP",
  "reason": "pre-restore-safety",
  "openclawHome": "$STATE_DIR",
$(if $STORE_SAVED && [[ -d "$STORE_DEST" ]]; then echo "  \"storeRoot\": $(node -p 'JSON.stringify(process.argv[1])' "$STORE_DEST"),"; fi)
  "activeGeneration": $(node -p 'JSON.stringify(process.argv[1] === "-" ? null : process.argv[1])' "$GENERATION"),
  "places": $PLACES_JSON,
  "excluded": $EXCLUDED_JSON,
  "restoredFrom": "$SNAPSHOT_REAL"
}
EOF
  echo "Safety backup created."
  if [[ -z "$ORIGIN" ]]; then printf '%s\n%s\n' "$(basename "$SAFETY_PATH")" "$STORE_DEST" > "$UNFINISHED"; fi
  trap 'echo "ERROR: restore is INCOMPLETE (recovery state preserved at $SAFETY_PATH)."' EXIT
  echo ""
fi

RESTORED_COUNT=0
SKIPPED_COUNT=0
VAULT_DEST=""

for rel in "${RESTORE_PATHS[@]}"; do
  if [[ "$rel" == "$STORE_REL" && -d "$SNAPSHOT_PATH/$STORE_REL" ]]; then
    if $DRY_RUN; then
      echo "[WOULD RESTORE] store $STORE_DEST"
    else
      replace_store "$SNAPSHOT_PATH/$STORE_REL" "$STORE_DEST" "$SAFETY_PATH/$STORE_REL"
      echo "[RESTORED] store $STORE_DEST"
    fi
    RESTORED_COUNT=$((RESTORED_COUNT + 1))
    continue
  fi
  src="$SNAPSHOT_PATH/$rel"
  dest="$STATE_DIR/$rel"

  if [[ ! -e "$src" ]]; then
    echo "[SKIP] Missing in snapshot: $rel"
    SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
    continue
  fi

  # Validate destination would be inside the state directory
  dest_parent="$(dirname "$dest")"
  dest_parent_real="$(realpath "$dest_parent" 2>/dev/null || echo "$dest_parent")"
  case "$dest_parent_real" in
    "$home_real"/*|"$home_real")
      ;;
    *)
      echo "[SKIP] Would write outside the state directory: $rel"
      SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
      continue
      ;;
  esac

  if $DRY_RUN; then
    echo "[WOULD RESTORE] $rel"
    RESTORED_COUNT=$((RESTORED_COUNT + 1))
  else
    mkdir -p "$(dirname "$dest")"
    if [[ "$rel" == "memory/_archive" ]]; then
      # Archives written after the snapshot are the only copy of what was
      # forgotten or merged since then. None is removed or replaced.
      ADDED="$(node "$REAPPLY" --add-archive "$src" "$dest")"
      echo "[RESTORED] $rel ($ADDED)"
      RESTORED_COUNT=$((RESTORED_COUNT + 1))
      continue
    fi
    if [[ -d "$src" ]]; then
      rm -rf "$dest"
      cp -R "$src" "$dest"
    else
      cp -p "$src" "$dest"
    fi
    if [[ "$rel" == vault ]]; then
      VAULT_DEST="$dest"
      for copy in "$SAFETY_PATH" ${ORIGIN:+"$ORIGIN"}; do put_links "$copy/$rel" "$dest"; done
    fi
    echo "[RESTORED] $rel"
    RESTORED_COUNT=$((RESTORED_COUNT + 1))
  fi
done

for index in ${PLACE_KEYS[@]+"${!PLACE_KEYS[@]}"}; do
  if $DRY_RUN; then
    echo "[WOULD RESTORE] ${PLACE_KEYS[$index]} ${PLACE_PATHS[$index]}"
  else
    replace_store "$SNAPSHOT_PATH/places/${PLACE_KEYS[$index]}" "${PLACE_PATHS[$index]}" "$SAFETY_PATH/places/${PLACE_KEYS[$index]}"
    if [[ -n "$ORIGIN" ]]; then put_links "$ORIGIN/places/${PLACE_KEYS[$index]}" "${PLACE_PATHS[$index]}"; fi
    echo "[RESTORED] ${PLACE_KEYS[$index]} ${PLACE_PATHS[$index]}"
  fi
  RESTORED_COUNT=$((RESTORED_COUNT + 1))
done
for entry in ${KEPT[@]+"${KEPT[@]}"}; do
  echo "[KEPT] Not in the snapshot: $entry"
  SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
done
for name in ${EXCLUDE[@]+"${EXCLUDE[@]}"}; do
  if [[ -e "$STORE_DEST/$name" ]]; then echo "[KEPT] Left out of the snapshot: $STORE_DEST/$name"; fi
done
for name in ${MEDIA[@]+"${MEDIA[@]}"}; do
  if $DRY_RUN; then
    echo "[WOULD REMOVE] Media not in the snapshot: $STORE_DEST/$name (--confirm keeps a copy in the safety backup)"
  else
    echo "[REMOVED] Media not in the snapshot: $STORE_DEST/$name. The only copy is now $SAFETY_PATH/$STORE_REL/$name"
  fi
done
# The other vaults keep their files, so the digests that prove them stay, too.
# After an unfinished restore the safety copy may already have those of the snapshot.
if ! $DRY_RUN; then
  for copy in "$SAFETY_PATH" ${ORIGIN:+"$ORIGIN"}; do
    RECEIPTS=("$copy/$STORE_REL" "$STORE_DEST")
    if [[ -n "$VAULT_DEST" ]]; then RECEIPTS+=("$VAULT_DEST" "$copy/vault"); fi
    node "$REAPPLY" --keep-receipts "${RECEIPTS[@]}"
  done
fi

echo ""
echo "======================"
echo "Restored:    $RESTORED_COUNT items"
echo "Skipped:     $SKIPPED_COUNT items"
echo "======================"

# Tombstone-Reconciliation: nach dem Restore die erhaltene Tombstone-Registry
# erneut auf die wiederhergestellte LanceDB anwenden, damit keine nach dem
# Snapshot gelöschte Erinnerung reaktiviert wird.
if ! $DRY_RUN; then
  RECORDS="$(node "$REAPPLY" --add-records "$SNAPSHOT_PATH/registry" "$TOMBSTONE_REGISTRY")"
  while IFS= read -r name; do
    if [[ -n "$name" ]]; then echo "[RESTORED] missing deletion records: $name"; fi
  done <<< "$RECORDS"
  trap - EXIT
  echo ""
  echo "Reapplying tombstones to restored state..."
  # The store is named, so this call cannot arrive at another one than the check above.
  # Whether an interrupted /forget deleted its card is only known from the replaced store.
  REAPPLY_OUTPUT="$(node "$REAPPLY" --apply --base-db-path "$STORE_ROOT" ${ORIGIN:+--previous "$ORIGIN"} --previous "$SAFETY_PATH" 2>&1)" || {
    echo "ERROR: tombstone reconciliation failed — restore is INCOMPLETE (recovery state preserved at $SAFETY_PATH)."
    echo "$REAPPLY_OUTPUT"
    exit 1
  }
  echo "$REAPPLY_OUTPUT"
  echo "Tombstone reconciliation complete."
  rm -f "$UNFINISHED"
  if [[ -n "$ORIGIN" ]]; then echo "NOTE: what the unfinished restore replaced stays in $ORIGIN."; fi
else
  echo ""
  echo "[DRY-RUN] Would reapply tombstones from $TOMBSTONE_REGISTRY to the restored state."
fi

if ! $DRY_RUN; then
  echo ""
  echo "NOTE: If the gateway is running, restart it to apply restored state:"
  echo "  systemctl --user restart openclaw-gateway  (or equivalent)"
fi
