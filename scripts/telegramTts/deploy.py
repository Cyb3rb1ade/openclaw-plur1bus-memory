#!/usr/bin/env python3
"""Reviewable Telegram artifact installer. Dry-run default; no feature/toggle resets."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile

SOURCE = Path(__file__).resolve().parent
RUNTIME = Path('/root/.openclaw')
DIST = Path('/usr/lib/node_modules/openclaw/dist')
MARKER = '# PLUR1BUS trusted speech exec context'
SNAPSHOT_NAME = re.compile(r'telegram-speech-\d{8}-\d{6}(?:-\d{6})?')
SHA256 = re.compile(r'[0-9a-f]{64}')

def inside(root, *parts):
    root = root.resolve(strict=True)
    target = root.joinpath(*parts)
    resolved = target.resolve()
    if not resolved.is_relative_to(root) or target.is_symlink():
        raise ValueError('unsafe deployment path')
    return resolved

def digest(path):
    try:
        if not stat.S_ISREG(path.stat().st_mode):
            raise ValueError(f'not a regular deployment file: {path}')
        result = hashlib.sha256()
        with path.open('rb') as file:
            for block in iter(lambda: file.read(65536), b''):
                result.update(block)
        return result.hexdigest()
    except FileNotFoundError:
        return None

def save_manifest(path, manifest):
    with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            json.dump(manifest, file, indent=2)
            file.close()
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)

def last_installations(snapshot_root, targets):
    """Read the latest completed installation digest for each target."""
    installed = {}
    for path in sorted(snapshot_root.glob('telegram-speech-*'), reverse=True):
        if not SNAPSHOT_NAME.fullmatch(path.name):
            continue
        try:
            snapshot = inside(snapshot_root, path.name)
            manifest = json.loads(inside(snapshot, 'manifest.json').read_text())
            if not isinstance(manifest, dict) or not isinstance(manifest.get('files'), list):
                raise ValueError('invalid manifest')
        except FileNotFoundError:
            continue  # Snapshot creation can stop before the first manifest is saved.
        except (ValueError, OSError):
            print(f'WARNING: unable to read deployment history from {path}', file=sys.stderr)
            break
        if manifest.get('rolledBack'):
            continue
        for item in manifest['files']:
            if not isinstance(item, dict) or item.get('pending'):
                continue
            target, value = item.get('target'), item.get('installed')
            if not isinstance(target, str) or not isinstance(value, str) or not SHA256.fullmatch(value):
                continue
            target = Path(target)
            if target not in targets or target in installed:
                continue
            # Old manifests also used "installed" for the backup digest before the write.
            if 'pending' not in item and item.get('backup') is not None:
                try:
                    original = digest(inside(snapshot, item['backup']))
                except (OSError, ValueError, TypeError):
                    print(f'WARNING: unable to verify legacy deployment record for {target}', file=sys.stderr)
                    continue
                if original in (None, value):
                    continue
            installed[target] = value
        if len(installed) == len(targets):
            break
    return installed

def mapping(runtime=RUNTIME):
    files = [(SOURCE/'elevenlabs-tts.py', runtime/'tools/elevenlabs-tts.py'),
             (SOURCE/'speech-bridge.py', runtime/'tools/plur1bus-speech-bridge.py'),
             (SOURCE/'tts-limits.sh', runtime/'tools/tts-limits.sh'),
             (SOURCE/'patch-exec-speech-context.mjs', runtime/'patches/patch-exec-speech-context.mjs')]
    for agent, workspace in [('main','workspace'),('bernhardine','workspace-bernhardine'),('heisenberg','workspace-heisenberg')]:
        for source in sorted((SOURCE/agent).rglob('*')):
            if source.is_file():
                files.append((source,runtime/workspace/'skills/telegram-tts-toggle'/source.relative_to(SOURCE/agent)))
    return files

def startup_source(text):
    block = MARKER+'\nnode /root/.openclaw/patches/patch-exec-speech-context.mjs "$DIST_DIR" --apply || rc=1\n'
    if block in text:
        return text
    if MARKER in text or text.count('\nexit $rc\n') != 1:
        raise ValueError('unsupported startup entrypoint')
    return text.replace('\nexit $rc\n','\n'+block+'\nexit $rc\n')

def rollback(snapshot, apply):
    manifest_path=inside(snapshot,'manifest.json')
    manifest=json.loads(manifest_path.read_text())
    for item in manifest['files']:
        target=Path(item['target'])
        roots=[root for root in (RUNTIME,DIST) if target.is_relative_to(root)]
        if not roots:
            raise ValueError('unsafe rollback target')
        inside(roots[0],str(target.relative_to(roots[0])))
        if digest(target) != item['installed']:
            raise ValueError('rollback refuses changed target: '+str(target))
    for item in manifest['files']:
        target=Path(item['target']);print('RESTORE '+str(target))
        if apply:
            if item['backup'] is None:
                target.unlink(missing_ok=True)
            else:
                shutil.copy2(inside(snapshot,item['backup']),inside(target.parent,target.name))
    if apply and manifest_path.parent.parent == inside(RUNTIME, '.snapshots'):
        manifest['rolledBack'] = True
        save_manifest(manifest_path, manifest)

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply',action='store_true')
    parser.add_argument('--host-patch',action='store_true',help='also back up/patch all supported host bundles and startup entrypoint')
    parser.add_argument('--rollback',type=Path)
    local_policy = parser.add_mutually_exclusive_group()
    local_policy.add_argument('--overwrite-local', action='store_true', help='back up and replace locally changed targets')
    local_policy.add_argument('--keep-local', action='store_true', help='skip locally changed targets')
    args=parser.parse_args()
    if args.rollback:
        if args.overwrite_local or args.keep_local:
            parser.error('local-change options are for installation only')
        rollback(args.rollback,args.apply);return
    # Validate full plugin settings through the shipped effective-config contract.
    validator=SOURCE.parents[1]/'lib/telegramSpeech.js'
    subprocess.run(['node','--input-type=module','-e',
                    'const {loadSpeechConfig}=await import(process.argv[1]); for(const id of ["main","bernhardine","heisenberg"]) loadSpeechConfig("/root/.openclaw/openclaw.json",id);',validator.as_uri()],check=True,capture_output=True)
    files=mapping(RUNTIME)
    projected = {}
    current = {}
    for src,dst in files:
        inside(SOURCE,str(src.relative_to(SOURCE)));inside(RUNTIME,str(dst.relative_to(RUNTIME)))
        print(str(src)+' -> '+str(dst))
        projected[dst] = digest(src)
        current[dst] = digest(dst)
    entry = None
    bundles = []
    unsupported_host = []
    patcher=SOURCE/'patch-exec-speech-context.mjs'
    if args.host_patch:
        inspected=subprocess.run(['node',str(patcher),str(DIST),'--inspect'],check=True,capture_output=True,text=True)
        report=json.loads(inspected.stdout)
        paths=report.get('files')
        if not isinstance(paths,list) or len(paths)!=3 or len(set(paths))!=3 or report.get('file') not in paths:
            raise ValueError('unsupported host bundle inventory')
        for path in paths:
            bundle=Path(path)
            if not bundle.is_relative_to(DIST):
                raise ValueError('unsafe host bundle target')
            bundles.append(inside(DIST,str(bundle.relative_to(DIST))))
        projections={item['file']:item for item in report.get('targets',[])}
        if set(projections)!=set(paths):
            raise ValueError('unsupported host bundle projections')
        for bundle in bundles:
            projection=projections[str(bundle)]
            for key in ['originalSha256','patchedSha256']:
                value=projection.get(key)
                if not isinstance(value,str) or not SHA256.fullmatch(value):
                    raise ValueError('invalid host bundle digest')
            current[bundle] = digest(bundle)
            if current[bundle]!=projection['originalSha256']:
                raise ValueError('host bundle changed during preflight')
            if projection.get('unsupported') is True:
                unsupported_host.append(bundle)
            else:
                projected[bundle] = projection['patchedSha256']
        entry=inside(RUNTIME,'patches/apply-media-patch.sh')
        try:
            original = entry.read_bytes()
            text = original.decode('utf-8').replace('\r\n', '\n').replace('\r', '\n')
            patched = startup_source(text)
        except (FileNotFoundError, ValueError):
            unsupported_host.append(entry)
        else:
            content = original if patched == text else patched.encode('utf-8')
            current[entry] = hashlib.sha256(original).hexdigest()
            projected[entry] = hashlib.sha256(content).hexdigest()
        for bundle in bundles:print('HOST '+str(bundle))
        print('STARTUP '+str(entry))
    snapshot_root = inside(RUNTIME, '.snapshots')
    changes = {target for target, new_digest in projected.items() if current[target] != new_digest}
    existing = [target for _, target in files if target in changes and current[target] is not None]
    installed = last_installations(snapshot_root, set(existing)) if existing else {}
    local = [target for target in existing if current[target] != installed.get(target)]
    for target in local + unsupported_host:
        print(f'LOCAL CHANGE {target}', file=sys.stderr if args.apply else sys.stdout)
    if not args.apply:
        print('DRY RUN: no files changed; existing toggle JSON/config remain untouched.');return
    if unsupported_host and not args.keep_local:
        sys.exit('Installation refused before writing. Unsupported host patch targets require --keep-local or a supported host.')
    if local and not (args.overwrite_local or args.keep_local):
        sys.exit('Installation refused before writing. Use --overwrite-local or --keep-local.')
    if args.keep_local:
        changes.difference_update(local)
        if entry in changes and unsupported_host:
            # The startup patcher requires all three bundle shapes on the next boot.
            changes.discard(entry)
            print(f'SKIP STARTUP {entry}: a host bundle is unsupported', file=sys.stderr)
    if not changes:
        print('No files to install.');return
    snapshot=inside(RUNTIME, '.snapshots', 'telegram-speech-'+datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S-%f'))
    snapshot.mkdir(mode=0o700,parents=True,exist_ok=False)
    records=[]
    def backup(target):
        if digest(target) != current[target]:
            raise ValueError(f'target changed after preflight: {target}')
        name = None
        if current[target] is not None:
            name = str(len(records))+'.original'
            original = inside(snapshot, name)
            shutil.copy2(target, original)
            if digest(original) != current[target]:
                raise ValueError(f'target changed during backup: {target}')
        record = {'target':str(target), 'backup':name, 'installed':current[target], 'pending':True}
        records.append(record)
        save()
        return record
    def record_install(target, record):
        observed = digest(target)
        if observed == projected[target]:
            record.update(installed=observed, pending=False)
        elif observed != current[target]:
            # Rollback must refuse to replace bytes the installer cannot account for.
            record['installed'] = projected[target]
    # Read-only snapshots of relevant state/config for evidence; rollback never resets them.
    for name,source in [('openclaw.json',RUNTIME/'openclaw.json')]+[(a+'.json',RUNTIME/'settings/tts-toggle'/(a+'.json')) for a in ['main','bernhardine','heisenberg']]:
        if source.exists():shutil.copy2(inside(source.parent,source.name),inside(snapshot,'state-'+name))
    manifest=inside(snapshot,'manifest.json')
    def save():
        save_manifest(manifest, {'version':1,'files':records})
    save()
    for source,target in files:
        if target in changes:
            record=backup(target);target.parent.mkdir(parents=True,exist_ok=True)
            shutil.copy2(source,target)
            record_install(target, record);save()
            if record['pending']:
                raise ValueError(f'target differs from planned output: {target}')
    bundles = [bundle for bundle in bundles if bundle in changes]
    if bundles:
        # Record all selected originals before the patch subprocess can mutate any bundle.
        host_records=[(bundle,backup(bundle)) for bundle in bundles]
        expected = json.dumps({str(bundle): current[bundle] for bundle in bundles})
        try:
            subprocess.run(['node',str(patcher),str(DIST),'--apply','--expected-targets',expected],check=True)
        finally:
            for bundle,record in host_records:
                record_install(bundle, record)
            save()
        if any(record['pending'] for _,record in host_records):
            raise ValueError('host bundle changed during patch')
        for bundle in bundles:subprocess.run(['node','--check',str(bundle)],check=True)
    if entry in changes:
        record=backup(entry);entry.write_bytes(content)
        record_install(entry, record);save()
        if record['pending']:
            raise ValueError(f'target differs from planned output: {entry}')
    print('SNAPSHOT '+str(snapshot))
    print('ROLLBACK dry-run: python3 '+str(SOURCE/'deploy.py')+' --rollback '+str(snapshot))

if __name__=='__main__':
    try:main()
    except (ValueError,OSError,subprocess.SubprocessError,json.JSONDecodeError):
        sys.exit('Telegram deployment refused/failed; inspect snapshot manifest before rollback.')
