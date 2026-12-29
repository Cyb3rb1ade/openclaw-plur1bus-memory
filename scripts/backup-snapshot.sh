#!/usr/bin/env bash
set -euo pipefail

if (( $# > 0 )); then
  echo "ERROR: unknown argument: $1. This script takes none, nothing was saved." >&2
  exit 2
fi

# The configuration names the state directory and the store.
# Own variable names: an exported OPENCLAW_HOME would reach every later command.
LIVE="$(node "$(dirname "$0")/reapply-tombstones.mjs" --live)" || {
  echo "ERROR: cannot locate the store, nothing was saved." >&2
  exit 1
}
PLACE_KEYS=()
PLACE_PATHS=()
MISSING=()
EXCLUDE=()
while IFS=$'\t' read -r kind value path; do
  case "$kind" in
    state) STATE_DIR="$value" ;;
    store) STORE_ROOT="$value" ;;
    registry) REGISTRY="$value" ;;
    generation) GENERATION="$value" ;;
    place) PLACE_KEYS+=("$value"); PLACE_PATHS+=("$path") ;;
    missing) MISSING+=("$value $path") ;;
    places) PLACES_JSON="$value" ;;
    excluded) EXCLUDED_JSON="$value" ;;
    exclude) EXCLUDE+=("$value") ;;
  esac
done <<< "$LIVE"
SNAPSHOT_DIR="$STATE_DIR/.snapshots"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
SNAPSHOT_PATH="$SNAPSHOT_DIR/plur1bus-$TIMESTAMP"
# Fixed place of the store in every snapshot. The scripts that check one look here.
STORE_REL="memory/lancedb-namespaced"

# What a killed restore left behind must not pass for a good snapshot.
for unfinished in "$SNAPSHOT_DIR/.restore-unfinished:restore-snapshot.sh" "$STATE_DIR/memory/.snapshots/.restore-unfinished:snapshot-store.mjs"; do
  if [[ -e "${unfinished%:*}" ]]; then
    echo "ERROR: a restore with scripts/${unfinished##*:} did not finish, or still runs. The store may be incomplete, nothing was saved. Run that restore again first." >&2
    exit 1
  fi
done

if [[ ! -d "$STORE_ROOT" ]]; then
  echo "ERROR: no store at $STORE_ROOT, nothing was saved." >&2
  exit 1
fi

# Other paths to back up (all relative to the state directory)
BACKUP_PATHS=(
  "memory/_archive"
  "memory/run-state.json"
  "vault"
  "memory/merge-proposals.jsonl"
)

home_real="$(realpath "$STATE_DIR")"
store_real="$(realpath "$STORE_ROOT")"
case "$home_real/" in
  "$store_real"/*)
    echo "ERROR: the store $STORE_ROOT contains the OpenClaw directory, nothing was saved." >&2
    exit 1
    ;;
esac

# A snapshot holds private memories.
mkdir -p -m 700 "$SNAPSHOT_DIR"
# Two backups may start in the same second. Never into the folder of another run.
for ((copy = 2; ; copy++)); do
  [[ -e "$SNAPSHOT_PATH" ]] || break
  SNAPSHOT_PATH="$SNAPSHOT_DIR/plur1bus-$TIMESTAMP-$copy"
done
mkdir -m 700 "$SNAPSHOT_PATH"
# Half a snapshot must not be taken for one.
trap 'rm -rf "$SNAPSHOT_PATH"; echo "ERROR: the backup failed, no snapshot was kept." >&2' EXIT

SAVED_COUNT=0
SKIPPED_COUNT=0
TOTAL_SIZE=0

add_size() {
  # Calculate size from the cleaned snapshot (symlinks already removed).
  # Portable byte count: wc -c works on BSD/macOS and GNU/Linux alike
  # (avoids BSD-only `stat -f%z` vs GNU `stat -c%s`).
  local size
  if [[ -d "$1" ]]; then
    size=$(find "$1" -type f -exec cat {} + 2>/dev/null | wc -c | tr -d ' ')
  else
    size=$(wc -c < "$1" 2>/dev/null | tr -d ' ')
  fi
  TOTAL_SIZE=$((TOTAL_SIZE + ${size:-0}))
}

# Symbolic links are not followed, so a snapshot holds none.
drop_links() {
  local count
  count="$(find "$1" -type l -print | wc -l | tr -d ' ')"
  [[ "$count" == 0 ]] || echo "[SKIP] Symbolic links in ${1#"$SNAPSHOT_PATH"/}: $count"
  find "$1" -type l -delete
}

# cp keeps the rights of what is in a folder. Those of the folder itself: GNU, else BSD stat.
same_mode() { chmod "$(stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1")" "$2"; }

mkdir -p "$SNAPSHOT_PATH/$STORE_REL"
same_mode "$STORE_ROOT/" "$SNAPSHOT_PATH/$STORE_REL"
shopt -s dotglob nullglob
for src in "$STORE_ROOT"/*; do
  # A store set to <state>/memory also holds other snapshots, the deletion
  # registry and what BACKUP_PATHS names there.
  case "$(basename "$src")" in
    .snapshots|_tombstones) continue ;;
    _archive|run-state.json|merge-proposals.jsonl) if [[ "$store_real" == "$(realpath "$STATE_DIR/memory" 2>/dev/null)" ]]; then continue; fi ;;
  esac
  for name in ${EXCLUDE[@]+"${EXCLUDE[@]}"}; do
    [[ "$(basename "$src")" == "$name" ]] || continue
    echo "[SKIP] Not part of snapshots (mediaSpace.storage.snapshot is false): $name"
    SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
    continue 2
  done
  if [[ -L "$src" ]]; then
    echo "[SKIP] Symlink in the store: $(basename "$src")"
    SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
    continue
  fi
  cp -R "$src" "$SNAPSHOT_PATH/$STORE_REL/"
done
shopt -u dotglob nullglob
drop_links "$SNAPSHOT_PATH/$STORE_REL"
SAVED_COUNT=1
add_size "$SNAPSHOT_PATH/$STORE_REL"

# Live folders outside the store: namespaces and pools next to it, a separate Neo store.
for index in ${PLACE_KEYS[@]+"${!PLACE_KEYS[@]}"}; do
  dest="$SNAPSHOT_PATH/places/${PLACE_KEYS[$index]}"
  mkdir -p "$dest"
  same_mode "${PLACE_PATHS[$index]}/" "$dest"
  cp -R "${PLACE_PATHS[$index]}/." "$dest/"
  drop_links "$dest"
  SAVED_COUNT=$((SAVED_COUNT + 1))
  add_size "$dest"
done
for entry in ${MISSING[@]+"${MISSING[@]}"}; do
  echo "[SKIP] Missing (configured): $entry"
  SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
done

# A spare copy. The restore adds from it what the live registry does not hold.
for record in "$REGISTRY"/*.jsonl "$REGISTRY"/*.removals.log; do
  [[ -f "$record" ]] || continue
  mkdir -p "$SNAPSHOT_PATH/registry"
  cp -p "$record" "$SNAPSHOT_PATH/registry/"
done

for rel in "${BACKUP_PATHS[@]}"; do
  src="$STATE_DIR/$rel"
  dest="$SNAPSHOT_PATH/$rel"

  if [[ ! -e "$src" ]]; then
    echo "[SKIP] Missing (optional): $rel"
    SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
    continue
  fi

  # Validate source is inside the state directory (resolve symlinks for validation)
  src_real="$(realpath "$src")"
  case "$src_real" in
    "$home_real"/*) ;;
    *)
      echo "[SKIP] Outside the state directory: $rel"
      SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
      continue
      ;;
  esac

  # Skip if source itself is a symlink
  if [[ -L "$src" ]]; then
    echo "[SKIP] Symlink: $rel"
    SKIPPED_COUNT=$((SKIPPED_COUNT + 1))
    continue
  fi

  mkdir -p "$(dirname "$dest")"

  if [[ -d "$src" ]]; then
    # cp -R preserves symlinks as symlinks; cp -r follows them on macOS
    cp -R "$src" "$dest"
    drop_links "$dest"
    SAVED_COUNT=$((SAVED_COUNT + 1))
  else
    cp -p "$src" "$dest"
    SAVED_COUNT=$((SAVED_COUNT + 1))
  fi

  add_size "$dest"
done

# Write manifest
cat > "$SNAPSHOT_PATH/manifest.json" <<EOF
{
  "createdAt": "$TIMESTAMP",
  "openclawHome": "$STATE_DIR",
  "storeRoot": $(node -p 'JSON.stringify(process.argv[1])' "$STORE_ROOT"),
  "activeGeneration": $(node -p 'JSON.stringify(process.argv[1] === "-" ? null : process.argv[1])' "$GENERATION"),
  "places": $PLACES_JSON,
  "excluded": $EXCLUDED_JSON,
  "savedCount": $SAVED_COUNT,
  "skippedCount": $SKIPPED_COUNT,
  "totalSizeBytes": $TOTAL_SIZE
}
EOF
trap - EXIT

echo ""
echo "=== Backup Report ==="
echo "Snapshot:    $SNAPSHOT_PATH"
echo "Store:       $STORE_ROOT"
for path in ${PLACE_PATHS[@]+"${PLACE_PATHS[@]}"}; do echo "             $path"; done
echo "Saved:       $SAVED_COUNT items"
echo "Skipped:     $SKIPPED_COUNT items"
echo "Total size:  $(numfmt --to=iec-i $TOTAL_SIZE 2>/dev/null || echo "${TOTAL_SIZE} bytes")"
echo "====================="
