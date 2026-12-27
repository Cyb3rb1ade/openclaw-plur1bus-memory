#!/usr/bin/env bash
# protect-deploy.sh — guard the deployed PLUR1BUS extension against silent reverts.
#
# This is a tracked mirror of the live ops script. It runs in production from
# /root/.openclaw/scripts/protect-plur1bus-deploy.sh (outside this repo, on a
# */15 cron) — there is no automated sync between the two copies yet, so any
# change here must be applied there by hand too. See "Offene Risiken" in
# docs/superpowers/plans/2026-06-16-installer-deploy-integrity-followup.md.
#
# A `plugins update` (or a stale package install) can overwrite the deployed
# extension with code that is version-stamped but missing fixes. This guard
# compares every file of the source's own DEPLOY_FILES manifest against the
# deployed extension and, if they drift, restores the whole set and restarts the
# gateway. Compare, copy and rollback are the ones of
# scripts/lib/deploy-integrity.mjs in the source checkout, the same that
# verify-plugin-deploy.mjs and repair-installed-plugin.mjs use: a list kept here
# by hand once installed a few new files into an old plugin, which then could
# not be loaded, and called the result healthy.
#
# Nothing is written unless the source holds every file of its manifest and is
# one release. A drifted deploy is saved before the first copy, once per
# content: a restore that fails every time does not add a copy per run. Saved
# copies are never deleted here. A failed copy is rolled back. A restart that did not happen is remembered in
# <log dir>/<extension>.restart-pending and reported by every following run
# until the gateway has been restarted. The same files never cause a restart.
# The shell scripts in scripts/ are brought up to date as well, without a
# restart: the gateway does not load them.
#
# Config via env (sensible OpenClaw defaults):
#   PLUR1BUS_SRC      canonical plugin source     (default: <state-dir>/plur1bus-release)
#   PLUR1BUS_DEPLOY   installed extension path     (default: <state-dir>/extensions/memory-lancedb-namespaced)
#   PLUR1BUS_GW       systemd --user gateway unit  (default: openclaw-gateway[-<profile>].service)
#   PLUR1BUS_NO_RESTART=1  restore but do not restart the gateway
#   OPENCLAW_HOME, OPENCLAW_STATE_DIR, OPENCLAW_PROFILE  name the state directory
#                     the way the host does (default: $HOME/.openclaw); cron must
#                     be given them like the gateway. OPENCLAW_HOME may also be
#                     the state directory itself.
#
# 2026-06-16 incident: PLUR1BUS_SRC used to default to /root/plur1bus, a stale
# leftover subdirectory from a pre-restructure layout (real source moved to
# repo root). /root/plur1bus/lib/neo-arch.js had decayed into a broken
# `export * from "../../lib/neo-arch.js"` re-export stub — a path only valid
# inside the repo tree, not in this standalone deploy dir. Every legitimate
# deploy got silently "repaired" back into that stub by this very script.
# Default now points at the real source (repo root) and a stub-guard below
# refuses to ever propagate a broken re-export again, regardless of SRC.
# See docs/superpowers/plans/2026-06-16-installer-deploy-integrity-followup.md
#
# 2026-07-18: default SRC is now the pinned release checkout
# <openclaw-home>/plur1bus-release — a git worktree fixed at the tag of the
# INSTALLED version (maintained by the deploy step). A moving dev branch or a
# stale secondary checkout (the old /root default had decayed to 6.9.11 while
# 7.0.0 was installed) must never be the restore source. All path defaults
# derive from the state directory so the guard also works on installs that
# don't live under /root.
set -euo pipefail

if (( $# > 0 )); then
  echo "ERROR: unknown argument: $1. This script takes none, nothing was checked or restored." >&2
  exit 2
fi

# cron has no XDG_RUNTIME_DIR, and without it systemctl --user finds no bus.
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"

STATE_DIR="$HOME/.openclaw"
if [[ "${OPENCLAW_HOME:-}${OPENCLAW_STATE_DIR:-}${OPENCLAW_PROFILE:-}" =~ [^[:space:]] ]]; then
  # The rule of openclawStateDir() in lib/store-location.js. Repeated here,
  # because the installed copy may be the damaged one; a test compares both.
  STATE_DIR="$(node --input-type=module -e '
    import { existsSync } from "node:fs";
    import { homedir } from "node:os";
    import { join, resolve } from "node:path";
    const set = (name) => process.env[name]?.trim() || null;
    const inHome = (path, home) => path.replace(/^~(?=$|[\\/])/, () => home);
    const home = resolve(inHome(set("OPENCLAW_HOME") || "~", homedir()));
    const profile = set("OPENCLAW_PROFILE");
    let state = join(home, profile && profile.toLowerCase() !== "default" ? `.openclaw-${profile}` : ".openclaw");
    if (set("OPENCLAW_HOME") && !existsSync(join(state, "openclaw.json"))) state = home;
    process.stdout.write(set("OPENCLAW_STATE_DIR") ? resolve(inHome(set("OPENCLAW_STATE_DIR"), home)) : state);
  ')"
fi
# The host names the unit of a profile after it. Restarting the default unit
# would leave the restored gateway on the old code.
UNIT="openclaw-gateway"
read -r PROFILE <<< "${OPENCLAW_PROFILE:-}" || true
case "$PROFILE" in ""|[Dd][Ee][Ff][Aa][Uu][Ll][Tt]) ;; *) UNIT="$UNIT-$PROFILE" ;; esac
SRC="${PLUR1BUS_SRC:-$STATE_DIR/plur1bus-release}"
DEPLOY="${PLUR1BUS_DEPLOY:-$STATE_DIR/extensions/memory-lancedb-namespaced}"
GW="${PLUR1BUS_GW:-$UNIT.service}"
LOG="${PLUR1BUS_LOG:-$STATE_DIR/logs/protect-deploy.log}"

# Shipped files outside the code manifest that are restored with it.
METADATA_FILES=(README.md LICENSE)
# Marker that must be present in the code (proves the fix is in place).
MARKER_FILE="lib/neo-arch.js"
MARKER="isInjectedContextText"

mkdir -p "$(dirname "$LOG")"
log() { printf '%s %s\n' "$(date '+%Y-%m-%dT%H:%M:%S%z')" "$*" >> "$LOG"; }

[ -d "$SRC" ]    || { log "ERROR: source missing: $SRC"; exit 1; }
[ -d "$DEPLOY" ] || { log "ERROR: deploy missing: $DEPLOY"; exit 1; }
SRC="$(cd -- "$SRC" && pwd -P)"
DEPLOY="$(cd -- "$DEPLOY" && pwd -P)"
PENDING="$(dirname "$LOG")/$(basename "$DEPLOY").restart-pending"

# The manifest must belong to the version that is copied, so it is always read
# from the source, never from a copy beside this script.
CHECKER="$SRC/scripts/lib/deploy-integrity.mjs"
if [ ! -f "$CHECKER" ] || [ -L "$CHECKER" ]; then
  log "ERROR: deploy-integrity checker missing or unsafe: $CHECKER"
  exit 1
fi

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

# Exit codes of the guard program.
CLEAN_FAILURE=1   # nothing was changed, or every change was rolled back
DRIFTED=10

read -r -d '' GUARD_PROGRAM <<'JS' || true
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const [mode, checkerPath, src, deploy, work, backup, markerFile, marker, ...metadata] = process.argv.slice(1);
const DRIFTED = 10;
const say = (line) => process.stdout.write(`${line}\n`);
const sha = (content) => createHash("sha256").update(content).digest("hex");
const digestsPath = join(work, "digests.json");
const srcReal = realpathSync(src);

/** Digest of a regular source file reached without any symlink; null when it does not exist. */
function sourceDigest(file) {
  let current = src;
  const parts = file.split("/");
  for (const [index, part] of parts.entries()) {
    if (!part || part === "." || part === "..") throw new Error(`refusing unsafe source candidate: ${file} (invalid path)`);
    current = join(current, part);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return null;
    if (stat.isSymbolicLink()) throw new Error(`refusing unsafe source candidate: ${file} (symlink component: ${current})`);
    if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error(`refusing unsafe source candidate: ${file} (not a regular file: ${current})`);
    }
  }
  if (relative(srcReal, realpathSync(current)).startsWith("..")) {
    throw new Error(`refusing unsafe source candidate: ${file} (outside the canonical source root)`);
  }
  return sha(readFileSync(current));
}

const deployDigest = (file) => (existsSync(join(deploy, file)) ? sha(readFileSync(join(deploy, file))) : null);

async function loadChecker() {
  let checker;
  try {
    checker = await import(pathToFileURL(checkerPath).href);
  } catch (error) {
    throw new Error(`deploy-integrity checker is broken: ${checkerPath} (${error.name})`);
  }
  if (typeof checker.validateDeployment !== "function" || typeof checker.detectBrokenStub !== "function"
    || !Array.isArray(checker.DEPLOY_FILES) || checker.DEPLOY_FILES.length === 0) {
    throw new Error(`deploy-integrity checker lacks DEPLOY_FILES, detectBrokenStub or validateDeployment: ${checkerPath}`);
  }
  return checker;
}

// The pinned source decides the version, not the drifted deploy.
const sourceVersion = () => JSON.parse(readFileSync(join(src, "package.json"), "utf8")).version;

/** An earlier backup that already holds exactly these deployed files; newest first. */
function savedBefore(files) {
  const root = dirname(backup);
  if (files.length === 0 || !existsSync(root)) return null;
  const prefix = basename(backup).replace(/[^-]*$/, "");
  const deployed = new Map();
  const same = (dir, file) => {
    const saved = join(root, dir, file);
    if (lstatSync(saved, { throwIfNoEntry: false })?.isFile() !== true) return false;
    if (!deployed.has(file)) deployed.set(file, readFileSync(join(deploy, file)));
    return readFileSync(saved).equals(deployed.get(file));
  };
  const found = readdirSync(root).filter((dir) => dir.startsWith(prefix)).sort().reverse()
    .find((dir) => files.every((file) => same(dir, file)));
  return found ? join(root, found) : null;
}

/** Compare everything and record the source digests. Writes only into the work folder. */
function check({ DEPLOY_FILES, detectBrokenStub, validateDeployment }) {
  const digests = {};
  const missing = [];
  for (const file of new Set([...DEPLOY_FILES, ...metadata])) {
    const digest = sourceDigest(file);
    if (digest) digests[file] = digest;
    else if (!metadata.includes(file)) missing.push(file);
  }
  if (missing.length > 0) {
    throw new Error(`source is incomplete: ${missing.length} of ${DEPLOY_FILES.length} manifest files are missing, first ${missing[0]}`);
  }
  for (const file of Object.keys(digests)) {
    if (/\.m?js$/.test(file) && detectBrokenStub(join(src, file)).isBroken) {
      throw new Error(`refusing to propagate broken re-export stub from ${join(src, file)}`);
    }
  }
  if (!readFileSync(join(src, markerFile), "utf8").includes(marker)) {
    throw new Error(`source lacks the marker ${marker} in ${markerFile}`);
  }
  const reasons = [];
  const existing = [];
  for (const [file, digest] of Object.entries(digests)) {
    const deployed = deployDigest(file);
    if (deployed) existing.push(file);
    if (deployed !== digest) reasons.push(`${deployed ? "mismatch" : "missing"}:${file}`);
  }
  if (reasons.length === 0) return 0;
  // Before the backup: a source the restore refuses would cost one copy per run.
  const { preflight } = validateDeployment({ deployDir: deploy, repoDir: src, files: Object.keys(digests), expectedVersion: sourceVersion() });
  if (!preflight.ok) throw new Error(`source refused: ${preflight.reasons.join(", ")}; ${reasons.length} files drifted, deploy left untouched`);
  writeFileSync(digestsPath, JSON.stringify(digests));
  writeFileSync(join(work, "existing"), existing.map((file) => `${file}\n`).join(""));
  writeFileSync(join(work, "saved"), savedBefore(existing) ?? "");
  say(`DRIFT detected: ${reasons.slice(0, 20).join(" ")}${reasons.length > 20 ? ` and ${reasons.length - 20} more` : ""}`);
  return DRIFTED;
}

/** Install the recorded source as one transaction. */
function restore({ validateDeployment }) {
  const digests = JSON.parse(readFileSync(digestsPath, "utf8"));
  const files = Object.keys(digests);
  for (const file of files) {
    if (sourceDigest(file) !== digests[file]) throw new Error(`source candidate changed after preflight: ${file}`);
    const deployed = deployDigest(file);
    if (deployed && deployed !== digests[file]) {
      const saved = join(backup, file);
      if (!existsSync(saved) || sha(readFileSync(saved)) !== deployed) {
        throw new Error(`backup hash verification failed for ${file}, deploy left untouched`);
      }
    }
  }
  const report = validateDeployment({
    deployDir: deploy,
    repoDir: src,
    files,
    repair: true,
    expectedVersion: sourceVersion(),
    readSourceFile: (path) => {
      const content = readFileSync(path);
      const file = relative(src, path).split(/[\\/]/).join("/");
      if (sha(content) !== digests[file]) throw new Error("source changed after preflight");
      return content;
    },
  });
  if (!report.ok) {
    const failed = report.results.filter((result) => !result.ok).map((result) => `${result.file}(${result.reasons.join(",")})`);
    throw new Error(`restore failed: ${report.preflight.reasons.join(", ") || "file verification"}; ${failed.length} files not restored, first ${failed[0] ?? "none"}`);
  }
  say(`verified restored file hashes from ${src} (${files.length} files, ${report.results.filter((result) => result.repaired).length} copied)`);
  return 0;
}

/** Bring the packaged shell scripts up to date. A replaced file is saved once per content. */
function syncScripts({ listAuxiliaryPackagedFiles, syncAuxiliaryFiles }) {
  if (typeof syncAuxiliaryFiles !== "function") return 0;
  const files = listAuxiliaryPackagedFiles(src).files.filter((file) => /^scripts\/[^/]+\.sh$/.test(file) && sourceDigest(file));
  const saved = `${backup.replace(/[^-]*$/, "")}scripts-${sha(files.map(deployDigest).join()).slice(0, 12)}`;
  for (const { file, status, reason } of syncAuxiliaryFiles({ deployDir: deploy, repoDir: src, files, refresh: true, backupDir: saved }).results) {
    if (status === "refreshed") say(`refreshed ${file}, no restart needed`);
    else if (status !== "current" && status !== "skipped") say(`WARN: ${file} is ${status} (${reason}). Run scripts/verify-plugin-deploy.mjs --repair`);
  }
  return 0;
}

try {
  const checker = await loadChecker();
  process.exitCode = { check, restore, scripts: syncScripts }[mode](checker);
} catch (error) {
  say(`ERROR: ${error.message}`);
  process.exitCode = 1;
}
JS

guard() {
  local mode="$1" backup="${2:-}" status=0 line
  node --input-type=module -e "$GUARD_PROGRAM" "$mode" "$CHECKER" "$SRC" "$DEPLOY" "$WORK" "$backup" \
    "$MARKER_FILE" "$MARKER" "${METADATA_FILES[@]}" > "$WORK/output" 2> "$WORK/errors" || status=$?
  while IFS= read -r line; do log "$line"; done < "$WORK/output"
  if [ "$status" -ne 0 ] && [ "$status" -ne "$DRIFTED" ] && [ ! -s "$WORK/output" ]; then
    log "ERROR: guard program failed in $mode (status=$status): $(head -c 400 "$WORK/errors" | tr '\n' ' ')"
  fi
  return "$status"
}

restart_gateway() {
  if systemctl --user restart "$GW" 2>>"$LOG"; then
    rm -f -- "$PENDING"
    log "gateway restarted ($GW)"
    return 0
  fi
  log "WARN: gateway restart failed ($GW): the restored files are on disk, the running gateway still holds the old code. Restart it manually"
  return 1
}

# "running <epoch>", "stopped" or "unknown". Read-only.
gateway_state() {
  local shown load active since
  shown="$(TZ=UTC LC_ALL=C systemctl --user show -p LoadState -p ActiveState -p ExecMainStartTimestamp "$GW" 2>/dev/null)" || { echo unknown; return; }
  load="$(sed -n 's/^LoadState=//p' <<< "$shown")"
  active="$(sed -n 's/^ActiveState=//p' <<< "$shown")"
  since="$(sed -n 's/^ExecMainStartTimestamp=//p' <<< "$shown")"
  [ "$load" = "loaded" ] || { echo unknown; return; }
  case "$active" in inactive|failed) echo stopped; return ;; esac
  # Empty while ExecStartPre still runs. date would read it as midnight today.
  [ -n "$since" ] || { echo unknown; return; }
  since="$(date -d "$since" +%s 2>/dev/null)" || { echo unknown; return; }
  echo "running $since"
}

finish_pending_restart() {
  local restored_at state
  if [ "${PLUR1BUS_NO_RESTART:-0}" = "1" ]; then
    rm -f -- "$PENDING"
    return 0
  fi
  restored_at="$(head -n 1 "$PENDING")"
  state="$(gateway_state)"
  case "$state" in
    stopped)
      rm -f -- "$PENDING"
      log "gateway is not running ($GW), its next start loads the restored files"
      return 0 ;;
    running\ *)
      if [ "${state#running }" -gt "$restored_at" ] 2>/dev/null; then
        rm -f -- "$PENDING"
        log "gateway was restarted after the restore ($GW)"
        return 0
      fi
      log "WARN: gateway restart still outstanding since the restore ($GW), trying again"
      restart_gateway
      return ;;
  esac
  # Without the start time a second restart could hit a gateway that already
  # runs the restored files, so this only reports.
  log "WARN: gateway restart still outstanding since the restore ($GW), its start time cannot be read. Restart it manually and delete $PENDING"
  return 1
}

# Drift-Backup bewusst ausserhalb des Extension-Scan-Roots ablegen: ein Backup-
# Verzeichnis neben der Extension wuerde dieselbe Plugin-ID erneut deklarieren.
BK_ROOT="${PLUR1BUS_BACKUP_DIR:-$HOME/.openclaw-backups/plur1bus-drift}"
BK="$BK_ROOT/$(basename "${DEPLOY%/}").drift-bak-$(date +%Y%m%dT%H%M%S)"

check_status=0
guard check "$BK" || check_status=$?
if [ "$check_status" -eq 0 ]; then
  guard scripts "$BK" || true
  if [ -f "$PENDING" ]; then
    finish_pending_restart || exit 1
  fi
  exit 0   # healthy, stay quiet (cron-friendly)
fi
[ "$check_status" -eq "$DRIFTED" ] || exit 1

if [ -s "$WORK/saved" ]; then
  BK="$(cat "$WORK/saved")"
  log "drifted deploy already saved in $BK, no further copy"
elif [ -s "$WORK/existing" ]; then
  # Under its final name only once it is complete: a full disk must not leave
  # one more half backup per run.
  if ! { mkdir -p "$BK_ROOT" && PARTIAL="$(mktemp -d "$BK_ROOT/.drift-partial.XXXXXX")"; }; then
    log "ERROR: backup failed, deploy left untouched"
    exit 1
  fi
  trap 'rm -rf -- "$WORK" "$PARTIAL"' EXIT
  # Not with tar -C: GNU tar reads the \t of a Windows path like C:\temp as a tab.
  if (cd -- "$DEPLOY" && tar -chf - -T "$WORK/existing") | (cd -- "$PARTIAL" && tar -xf -) \
    && [ ! -e "$BK" ] && mv -- "$PARTIAL" "$BK"; then
    log "backed up drifted deploy -> $BK"
  else
    log "ERROR: backup failed, incomplete copy removed, deploy left untouched"
    exit 1
  fi
fi

# Recorded before the first copy: a run that is killed after it leaves files
# the running gateway has not loaded.
had_pending=0
[ -f "$PENDING" ] && had_pending=1
if [ "$had_pending" -eq 0 ] && ! date +%s > "$PENDING"; then
  rm -f -- "$PENDING"
  log "ERROR: $PENDING cannot be written, deploy left untouched"
  exit 1
fi
restore_status=0
guard restore "$BK" || restore_status=$?
if [ "$restore_status" -ne 0 ]; then
  if [ "$restore_status" -eq "$CLEAN_FAILURE" ] && [ "$had_pending" -eq 0 ]; then rm -f -- "$PENDING"; fi
  exit 1
fi
log "restored canonical source from $SRC"
guard scripts "$BK" || true

if [ "${PLUR1BUS_NO_RESTART:-0}" = "1" ]; then
  rm -f -- "$PENDING"
  log "restore complete (restart suppressed by PLUR1BUS_NO_RESTART)"
  exit 0
fi

# A gateway that came up while the files were copied may hold a mix.
date +%s > "$PENDING"
restart_gateway || exit 1
exit 0
