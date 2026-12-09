import importlib.util,json,pathlib,shutil,subprocess,sys,tempfile,unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('deploy',ROOT/'scripts/telegramTts/deploy.py');deploy=importlib.util.module_from_spec(spec);spec.loader.exec_module(deploy)
class DeployTests(unittest.TestCase):
 def install_fixture(self,directory):
  base=pathlib.Path(directory).resolve()
  runtime=base/'runtime';dist=base/'dist';package=base/'package'
  source=package/'scripts/telegramTts'
  runtime.mkdir();dist.mkdir();source.parent.mkdir(parents=True)
  shutil.copytree(ROOT/'scripts/telegramTts',source,ignore=shutil.ignore_patterns('__pycache__'))
  (package/'lib').symlink_to(ROOT/'lib',target_is_directory=True)
  script=source/'deploy.py'
  script.write_text(script.read_text().replace('/root/.openclaw',str(runtime)).replace('/usr/lib/node_modules/openclaw/dist',str(dist)))
  (runtime/'openclaw.json').write_text(json.dumps({'plugins':{'entries':{'memory-lancedb-namespaced':{'config':{}}}}}))
  (runtime/'openclaw.json').chmod(0o600)
  self.assertNotIn('/root/.openclaw',script.read_text())
  self.assertNotIn('/usr/lib/node_modules/openclaw/dist',script.read_text())
  def run(*args):
   return subprocess.run([sys.executable,str(script),*args],capture_output=True,text=True,check=False)
  return runtime,dist,source,run

 def test_local_change_refuses_all_writes_and_both_policies_handle_each_target(self):
  for option in ['--overwrite-local','--keep-local']:
   with self.subTest(option=option), tempfile.TemporaryDirectory(prefix='speech-deploy-') as d:
    runtime,_,source,run=self.install_fixture(d)
    tools=runtime/'tools';tools.mkdir()
    identical=tools/'elevenlabs-tts.py';shutil.copy2(source/identical.name,identical)
    recorded=tools/'plur1bus-speech-bridge.py';recorded.write_text('previous release')
    local=tools/'tts-limits.sh';local.write_text('operator edit with no history')
    new=runtime/'patches/patch-exec-speech-context.mjs'
    snapshots=runtime/'.snapshots'
    old=snapshots/'telegram-speech-20261025-120000';old.mkdir(parents=True)
    old_manifest=old/'manifest.json'
    old_manifest.write_text(json.dumps({'version':1,'files':[
     {'target':str(recorded),'backup':None,'installed':deploy.digest(recorded)},
    ]}))
    identical.chmod(0o600)
    def tree():
     return {p.relative_to(runtime):(p.read_bytes(),p.stat().st_mode,p.stat().st_mtime_ns)
             if p.is_file() else None for p in runtime.rglob('*')}
    original=tree()
    preview=run()
    self.assertEqual(preview.returncode,0,preview.stderr)
    self.assertEqual([line for line in preview.stdout.splitlines() if line.startswith('LOCAL CHANGE ')],
                     [f'LOCAL CHANGE {local}'])
    self.assertEqual(tree(),original)
    refused=run('--apply')
    self.assertNotEqual(refused.returncode,0)
    self.assertIn(f'LOCAL CHANGE {local}',refused.stderr)
    self.assertEqual(tree(),original)
    self.assertNotEqual(run('--apply','--overwrite-local','--keep-local').returncode,0)
    self.assertEqual(tree(),original)

    installed=run('--apply',option)
    self.assertEqual(installed.returncode,0,installed.stderr)
    snapshot,=set(snapshots.iterdir())-{old}
    records={item['target']:item for item in json.loads((snapshot/'manifest.json').read_text())['files']}
    self.assertEqual(tree()[identical.relative_to(runtime)],original[identical.relative_to(runtime)])
    self.assertNotIn(str(identical),records)
    self.assertEqual(deploy.digest(recorded),deploy.digest(source/'speech-bridge.py'))
    self.assertEqual(deploy.digest(new),deploy.digest(source/new.name))
    for target in [recorded,new]:
     self.assertEqual(records[str(target)]['installed'],deploy.digest(target))
    if option=='--overwrite-local':
     self.assertEqual(deploy.digest(local),deploy.digest(source/local.name))
     self.assertEqual((snapshot/records[str(local)]['backup']).read_text(),'operator edit with no history')
    else:
     self.assertEqual(tree()[local.relative_to(runtime)],original[local.relative_to(runtime)])
     self.assertNotIn(str(local),records)

    # Reapplying the same artifacts does not touch files or create a snapshot.
    after_apply=tree()
    retry=run('--apply',option)
    self.assertEqual(retry.returncode,0,retry.stderr)
    self.assertEqual(tree(),after_apply)
    # The next release recognizes the newest installation record for this target.
    (source/'speech-bridge.py').write_text('next release')
    repeat=run()
    self.assertEqual(repeat.returncode,0,repeat.stderr)
    self.assertNotIn(f'LOCAL CHANGE {recorded}',repeat.stdout)
    if option=='--keep-local':
     self.assertIn(f'LOCAL CHANGE {local}',repeat.stdout)
    rollback=run('--rollback',str(snapshot),'--apply')
    self.assertEqual(rollback.returncode,0,rollback.stderr)
    self.assertEqual(recorded.read_text(),'previous release')
    self.assertEqual(local.read_text(),'operator edit with no history')
    self.assertFalse(new.exists())
    after_rollback=run()
    self.assertEqual(after_rollback.returncode,0,after_rollback.stderr)
    self.assertNotIn(f'LOCAL CHANGE {recorded}',after_rollback.stdout)
    self.assertIn(f'LOCAL CHANGE {local}',after_rollback.stdout)

 def test_only_latest_installed_digest_authorizes_overwrite(self):
  with tempfile.TemporaryDirectory(prefix='speech-deploy-') as d:
   runtime,_,_,run=self.install_fixture(d)
   target=runtime/'tools/tts-limits.sh';target.parent.mkdir()
   for day,content in [(25,'old release'),(26,'last release'),(27,'incomplete write'),(28,'legacy backup only')]:
    snapshot=runtime/'.snapshots'/f'telegram-speech-202610{day}-120000'
    snapshot.mkdir(parents=True);target.write_text(content)
    record={'target':str(target),'backup':None,'installed':deploy.digest(target)}
    if day==27:
     record['pending']=True
    elif day==28:
     record['backup']='0.original';shutil.copy2(target,snapshot/record['backup'])
    (snapshot/'manifest.json').write_text(json.dumps({'version':1,'files':[record]}))
   for content,is_local in [('legacy backup only',True),('incomplete write',True),('old release',True),('last release',False)]:
    target.write_text(content)
    preview=run()
    self.assertEqual(preview.returncode,0,preview.stderr)
    self.assertEqual(f'LOCAL CHANGE {target}' in preview.stdout,is_local)

 def test_mapping_never_targets_toggle_or_host_config_and_covers_three_skills(self):
  pairs=deploy.mapping();targets=[str(t) for _,t in pairs]
  self.assertFalse(any('/settings/' in t or t.endswith('/openclaw.json') for t in targets));self.assertEqual(len(targets),len(set(targets)))
  self.assertIn((deploy.SOURCE/'tts-limits.sh',deploy.RUNTIME/'tools/tts-limits.sh'),pairs)
  for ws in ['workspace','workspace-bernhardine','workspace-heisenberg']:
   self.assertTrue(any('/'+ws+'/skills/telegram-tts-toggle/bin/tts-generate.sh' in t for t in targets))
 def test_startup_is_idempotent_and_refuses_ambiguous_entrypoint(self):
  source='#!/bin/bash\nrc=0\nexit $rc\n';patched=deploy.startup_source(source);self.assertEqual(deploy.startup_source(patched),patched);self.assertIn('"$DIST_DIR" --apply || rc=1',patched)
  for changed in ['exit 0\n',source+source]:
   with self.assertRaises(ValueError):deploy.startup_source(changed)
 def test_targeted_rollback_restores_only_matching_manifest_files_and_refuses_operator_changes(self):
  import json
  from unittest.mock import patch
  with tempfile.TemporaryDirectory() as d:
   base=pathlib.Path(d);runtime=base/'runtime';runtime.mkdir();dist=base/'dist';dist.mkdir();snapshot=base/'snapshot';snapshot.mkdir();target=runtime/'helper';target.write_text('installed');original=snapshot/'original';original.write_text('previous')
   (snapshot/'manifest.json').write_text(json.dumps({'files':[{'target':str(target),'backup':'original','installed':deploy.digest(target)}]}))
   with patch.object(deploy,'RUNTIME',runtime),patch.object(deploy,'DIST',dist):
    deploy.rollback(snapshot,False);self.assertEqual(target.read_text(),'installed');deploy.rollback(snapshot,True);self.assertEqual(target.read_text(),'previous')
    with self.assertRaises(ValueError):deploy.rollback(snapshot,True)
 def test_rollback_refuses_a_parent_symlink_escape_before_writing(self):
  import json
  from unittest.mock import patch
  with tempfile.TemporaryDirectory() as d:
   base=pathlib.Path(d);runtime=base/'runtime';runtime.mkdir();outside=base/'outside';outside.mkdir();(runtime/'link').symlink_to(outside,target_is_directory=True);target=runtime/'link'/'file';target.write_text('operator');snapshot=base/'snapshot';snapshot.mkdir();(snapshot/'old').write_text('old');(snapshot/'manifest.json').write_text(json.dumps({'files':[{'target':str(target),'backup':'old','installed':deploy.digest(target)}]}))
   with patch.object(deploy,'RUNTIME',runtime),patch.object(deploy,'DIST',base/'dist'):
    with self.assertRaises(ValueError):deploy.rollback(snapshot,False)
   self.assertEqual(target.read_text(),'operator')
 def test_inside_rejects_escape_and_symlink(self):
  with tempfile.TemporaryDirectory() as d:
   base=pathlib.Path(d);(base/'link').symlink_to('/tmp')
   for name in ['../escape','link/escaped']:
    with self.assertRaises(ValueError):deploy.inside(base,name)
 def test_real_install_backs_up_all_host_bundles_before_patch_and_rolls_back_with_drift_refusal(self):
  for failure in [None,'partial','operator','keep-local']:
   fail_after_first_write=failure in ('partial','operator')
   with tempfile.TemporaryDirectory(prefix='speech-deploy-') as d:
    base=pathlib.Path(d).resolve()
    runtime,dist,source,run=self.install_fixture(d)
    script=source/'deploy.py'
    startup=runtime/'patches/apply-media-patch.sh';startup.parent.mkdir()
    startup.write_text('#!/bin/bash\nrc=0\nexit $rc\n')
    originals={}
    for name in ['bash-tools','builtin-openclaw','context-engine-maintenance']:
     target=dist/(name+'-fixture.mjs');originals[str(target)]=(ROOT/'tests/fixtures/telegramSpeech'/(name+'-host.mjs')).read_text();target.write_text(originals[str(target)])
    selected=list(originals)
    if failure=='keep-local':
     skipped=selected.pop()
     originals[skipped]='// unknown host bundle'
     pathlib.Path(skipped).write_text(originals[skipped])
    # Fail inside the real patch subprocess unless every original is already durable.
    patcher=source/'patch-exec-speech-context.mjs'
    guard = """import * as testFs from 'node:fs';
 if (process.argv.includes('--apply')) {
  const snapshotRoot = TEST_RUNTIME + '/.snapshots';
  const snapshot = snapshotRoot + '/' + testFs.readdirSync(snapshotRoot).sort().at(-1);
  const manifest = JSON.parse(testFs.readFileSync(snapshot + '/manifest.json'));
  for (const target of TEST_TARGETS) {
   const record = manifest.files.find(item => item.target === target);
   if (!record?.backup || testFs.readFileSync(snapshot + '/' + record.backup, 'utf8') !== testFs.readFileSync(target, 'utf8')) throw new Error('missing_original_before_patch');
  }
 }
 """.replace('TEST_RUNTIME',json.dumps(str(runtime))).replace('TEST_TARGETS',json.dumps(selected))
    patched_source=patcher.read_text().replace('/usr/lib/node_modules/openclaw/dist',str(dist)).replace('#!/usr/bin/env node\n','#!/usr/bin/env node\n'+guard)
    if fail_after_first_write:
     action="writeFileSync(file, 'unknown operator bytes'); " if failure=='operator' else ''
     patched_source=patched_source.replace('renameSync(temporary, file);', "renameSync(temporary, file); "+action+"throw new Error('fixture_partial_apply');")
    patcher.write_text(patched_source)
    # All generated executable destinations must be private before any subprocess runs.
    for artifact in [script,patcher,runtime/'patches/apply-media-patch.sh']:
     text=artifact.read_text()
     self.assertNotIn('/root/.openclaw',text);self.assertNotIn('/usr/lib/node_modules/openclaw/dist',text)
     self.assertTrue(artifact.resolve().is_relative_to(base))
    preview=run('--host-patch');self.assertEqual(preview.returncode,0,preview.stderr)
    self.assertNotIn(f'LOCAL CHANGE {startup}',preview.stdout)
    self.assertFalse((runtime/'.snapshots').exists())
    for name in selected:
     self.assertNotIn(f'LOCAL CHANGE {name}',preview.stdout)
    if failure=='keep-local':
     self.assertIn(f'LOCAL CHANGE {skipped}',preview.stdout)
     unknown = pathlib.Path(skipped)
     unknown.write_bytes(b'\xff')
     binary_preview=run('--host-patch')
     self.assertEqual(binary_preview.returncode,0,binary_preview.stderr)
     self.assertIn(f'LOCAL CHANGE {skipped}',binary_preview.stdout)
     unknown.write_text(originals[skipped])
     for policy in [[], ['--overwrite-local']]:
      blocked=run('--host-patch','--apply',*policy)
      self.assertNotEqual(blocked.returncode,0)
      self.assertIn(f'LOCAL CHANGE {skipped}',blocked.stderr)
      self.assertFalse((runtime/'.snapshots').exists())
    result=run('--host-patch','--apply',*(['--keep-local'] if failure=='keep-local' else []))
    if fail_after_first_write:self.assertNotEqual(result.returncode,0)
    else:self.assertEqual(result.returncode,0,result.stderr)
    snapshot,=(runtime/'.snapshots').iterdir()
    if failure is None:
     # Recognized patched bytes still work with no matching installation history.
     snapshots=runtime/'.snapshots'
     hidden=runtime/'hidden-snapshot'
     snapshot.rename(hidden)
     repeated=run('--host-patch','--apply')
     self.assertEqual(repeated.returncode,0,repeated.stderr)
     self.assertIn('No files to install.',repeated.stdout)
     self.assertNotIn('LOCAL CHANGE',repeated.stdout)
     self.assertEqual(list(snapshots.iterdir()),[])
     hidden.rename(snapshot)
    manifest=json.loads((snapshot/'manifest.json').read_text())
    host_records=[item for item in manifest['files'] if item['target'] in originals]
    self.assertEqual({item['target'] for item in host_records},set(selected))
    if failure=='keep-local':
     self.assertEqual(pathlib.Path(skipped).read_text(),originals[skipped])
     self.assertEqual(startup.read_text(),'#!/bin/bash\nrc=0\nexit $rc\n')
    if failure=='operator':
     first=host_records[0]
     self.assertNotEqual(first['installed'],deploy.digest(pathlib.Path(first['target'])))
     before={item['target']:pathlib.Path(item['target']).read_bytes() for item in manifest['files']}
     self.assertNotEqual(run('--rollback',str(snapshot),'--apply').returncode,0)
     self.assertEqual({name:pathlib.Path(name).read_bytes() for name in before},before)
     continue
    for item in host_records:
     self.assertEqual((snapshot/item['backup']).read_text(),originals[item['target']])
     self.assertEqual(item['installed'],deploy.digest(pathlib.Path(item['target'])))
    self.assertEqual(sum(pathlib.Path(item['target']).read_text()!=originals[item['target']] for item in host_records),1 if fail_after_first_write else len(selected))
    # A change to any host bundle must reject the entire rollback before restoring any file.
    last=pathlib.Path(host_records[-1]['target']);installed=last.read_text();last.write_text('operator change')
    unchanged={item['target']:pathlib.Path(item['target']).read_bytes() for item in manifest['files']}
    refused=run('--rollback',str(snapshot),'--apply');self.assertNotEqual(refused.returncode,0)
    self.assertEqual({name:pathlib.Path(name).read_bytes() for name in unchanged},unchanged)
    last.write_text(installed)
    restored=run('--rollback',str(snapshot),'--apply');self.assertEqual(restored.returncode,0,restored.stderr)
    for name,original in originals.items():self.assertEqual(pathlib.Path(name).read_text(),original)
if __name__=='__main__':unittest.main(verbosity=2)
