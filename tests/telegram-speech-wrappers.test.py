"""Real copied wrappers/manager/bridge/helper, only provider and ffmpeg doubled."""
import json,os,pathlib,re,shutil,subprocess,tempfile,unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
AGENTS={'main':'workspace','bernhardine':'workspace-bernhardine','heisenberg':'workspace-heisenberg'}
def assert_fixture_safe(base):
 for p in base.rglob('*'):
  if p.is_file() and p.suffix in ('.sh','.py','.mjs'):
   source=p.read_text()
   if '/root/.openclaw' in source or '/tmp/openclaw' in source:
    raise AssertionError('live path in copied fixture: '+str(p))

class FixtureGuardTests(unittest.TestCase):
 def test_live_destination_is_rejected_before_commands(self):
  with tempfile.TemporaryDirectory() as d:
   base=pathlib.Path(d);(base/'manager.sh').write_text('STATE_DIR="/root/.openclaw/settings/tts-toggle"')
   with self.assertRaises(AssertionError):assert_fixture_safe(base)

class SkillInstructionsTests(unittest.TestCase):
 def test_operational_skill_commands_target_their_own_agent(self):
  for agent in AGENTS:
   text=(ROOT/'scripts/telegramTts'/agent/'SKILL.md').read_text()
   commands=re.findall(r'tts-manager\.sh (enable|disable|set-voice|status) ([a-z]+)',text)
   self.assertEqual({command for command,_ in commands},{'enable','disable','set-voice','status'})
   for command,target in commands:self.assertEqual(target,agent,agent+' '+command)

class WrapperTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.base=pathlib.Path(self.tmp.name).resolve()
  self.env=dict(os.environ,TEST_LOG=str(self.base/'calls'),ELEVENLABS_API_KEY='test-secret',ELEVENLABS_MODEL='eleven_v4',PYTHONPATH=str(self.base),TYPESAFE_API_KEY='')
  fake=self.base/'external-tools';fake.mkdir();ff=fake/'ffmpeg';ff.write_text('#!/usr/bin/env python3\nimport os,pathlib,sys\nif os.getenv("FAIL_CONVERT"):sys.exit(1)\npathlib.Path(sys.argv[-1]).write_bytes(b"audio")\n');ff.chmod(0o755);self.env['PATH']=str(fake)+':'+os.environ['PATH']
  edge=fake/'edge-tts'
  edge.write_text('#!/bin/sh\ntouch "$EDGE_ATTEMPT"\nexit 1\n')
  edge.chmod(0o755)
  self.env['EDGE_ATTEMPT']=str(self.base/'edge-attempt')
  (self.base/'sitecustomize.py').write_text('''import urllib.request,json,os
class Response:
 def __enter__(self):return self
 def __exit__(self,*a):pass
 def read(self):return b'a'*1024
def send(req,**kwargs):
 body=json.loads(req.data)
 with open(os.environ['TEST_LOG'],'a') as f:f.write(json.dumps({'body':body,'url':req.full_url,'timeout':kwargs['timeout']})+'\\n')
 if os.getenv('FAIL_SYNTH') or body['text']=='FAIL':raise TimeoutError()
 return Response()
urllib.request.urlopen=send
# Only the external helper invocation is doubled on selected failure paths.
import subprocess,pathlib
original_run=subprocess.run
def run(args,*pos,**kw):
 if len(args)>2 and args[2]=='say-prepared':
  out=args[args.index('--out')+1];language='de' if out.endswith('-de.ogg') else 'pl'
  if os.getenv('HELPER_ATTEMPT_LOG'):
   with open(os.environ['HELPER_ATTEMPT_LOG'],'a') as f:f.write(json.dumps({'language':language,'output':out})+'\\n')
  failure=os.getenv('HELPER_FAILURE','')
  if failure.startswith(language+'-'):
   pathlib.Path(out).write_bytes(b'partial')
   if failure.endswith('-timeout'):raise subprocess.TimeoutExpired(args,100,output='DO_NOT_LOG_SECRET')
   raise OSError('DO_NOT_LOG_SECRET')
 return original_run(args,*pos,**kw)
subprocess.run=run
''')
  for agent,ws in AGENTS.items():
   dest=self.base/ws/'skills/telegram-tts-toggle';shutil.copytree(ROOT/'scripts/telegramTts'/agent,dest)
   for p in (dest/'bin').glob('*.sh'):
    s=p.read_text()
    for w in sorted(AGENTS.values(),key=len,reverse=True):s=s.replace('/root/.openclaw/'+w,str(self.base/w))
    s=s.replace('/root/.openclaw/settings/tts-toggle',str(self.base/'toggles')).replace('/root/.openclaw/tools/elevenlabs-tts.py',str(self.base/'helper.py')).replace('/root/.openclaw/tools/plur1bus-speech-bridge.py',str(self.base/'bridge.py')).replace('/tmp/openclaw',str(self.base/'audio'))
    s=s.replace('/root/.openclaw',str(self.base/'runtime'))
    p.write_text(s);p.chmod(0o755)
  limits=ROOT/'scripts/telegramTts/tts-limits.sh'
  if limits.exists():
   tools=self.base/'runtime/tools';tools.mkdir(parents=True)
   shutil.copy2(limits,tools/limits.name)
  (self.base/'helper.py').write_text((ROOT/'scripts/telegramTts/elevenlabs-tts.py').read_text().replace('/root/.openclaw',str(self.base/'runtime')).replace('/tmp/openclaw',str(self.base/'audio')));(self.base/'helper.py').chmod(0o755)
  config={'agents':{'list':[{'id':a,'workspace':str(self.base/w)} for a,w in AGENTS.items()]},'plugins':{'entries':{'memory-lancedb-namespaced':{'config':{}}}}};(self.base/'config.json').write_text(json.dumps(config));(self.base/'config.json').chmod(0o600)
  cli=(ROOT/'scripts/plan-speech.mjs').read_text().replace("'../lib/telegramSpeech.js'",json.dumps((ROOT/'lib/telegramSpeech.js').as_uri())).replace('/root/.openclaw/openclaw.json',str(self.base/'config.json'))
  (self.base/'planner.mjs').write_text(cli)
  bridge=(ROOT/'scripts/telegramTts/speech-bridge.py').read_text().replace('/root/.openclaw/extensions/memory-lancedb-namespaced/scripts/plan-speech.mjs',str(self.base/'planner.mjs')).replace('/root/.openclaw/tools/elevenlabs-tts.py',str(self.base/'helper.py'));(self.base/'bridge.py').write_text(bridge)
  # Fail before the first subprocess: no copied executable may retain a live destination.
  assert_fixture_safe(self.base)
  self.set_enabled(True)
 def manager(self,agent,*args):
  return subprocess.run(['bash',str(self.base/AGENTS[agent]/'skills/telegram-tts-toggle/bin/tts-manager.sh'),*args],env=self.env,capture_output=True,text=True)
 def set_enabled(self,enabled):
  for a in AGENTS:
   r=self.manager(a,'enable' if enabled else 'disable',a);self.assertEqual(r.returncode,0,r.stderr)
   r=self.manager(a,'set-voice',a,'el-otto');self.assertEqual(r.returncode,0,r.stderr)
 def run_script(self,agent,name,*args,input=None):
  return subprocess.run(['bash',str(self.base/AGENTS[agent]/'skills/telegram-tts-toggle/bin'/name),agent,*args],env=self.env,capture_output=True,text=True,timeout=15,input=input)
 def calls(self):
  p=self.base/'calls';return [json.loads(l) for l in p.read_text().splitlines()] if p.exists() else []
 def expressive_config(self,mode):
  p=self.base/'config.json';c=json.loads(p.read_text());c['plugins']['entries']['memory-lancedb-namespaced']['config']={'emotion':{'jev':{'enabled':True,'agents':{a:True for a in AGENTS},'mode':mode}},'captureChunkingJev':{'apiKey':'synthetic-jev-key'}};p.write_text(json.dumps(c))
  preload=self.base/'fetch.mjs';preload.write_text("""import fs from 'node:fs';
  globalThis.fetch=async(url,request)=>{const body=JSON.parse(request.body);fs.appendFileSync(process.env.JEV_LOG,JSON.stringify({questions:Object.keys(body.questions),context:JSON.parse(body.state).context})+'\\n');const answers=Object.fromEntries(Object.keys(body.questions).map(k=>[k,{type:'choice',choice:k.startsWith('pair_')?'equivalent':k.endsWith('_action')?'none':k.endsWith('_intent')?(process.env.JEV_DELIVERY==='firm'?'boundary':process.env.JEV_DELIVERY==='neutral'?'neutral':'praise'):(process.env.JEV_DELIVERY||'warm'),confidence:1}]));return {ok:true,json:async()=>({answers})};};
  """)
  self.env['NODE_OPTIONS']='--import '+str(preload);self.env['JEV_LOG']=str(self.base/'jev-calls')
 def test_bilingual_active_batches_once_and_shadow_sends_neutral(self):
  for mode in ['active','shadow']:
   self.expressive_config(mode)
   r=self.run_script('bernhardine','tts-bilingual.sh','Danke 🐈','Dziękuję 🐈');self.assertEqual(r.returncode,0,r.stderr);self.assertEqual(len(r.stdout.splitlines()),2)
  calls=self.calls();self.assertEqual([c['body']['text'] for c in calls],['[warm]Danke 🐈','[warm]Dziękuję 🐈','Danke 🐈','Dziękuję 🐈']);self.assertEqual(len(set(c['url'] for c in calls)),1)
  jev=[json.loads(l) for l in (self.base/'jev-calls').read_text().splitlines()];self.assertEqual(len(jev),2);self.assertTrue(all('v0_s0_intent' in j['questions'] and 'v1_s0_intent' in j['questions'] for j in jev))
 def test_shadow_logs_distinct_closed_proposals_without_speaking_them(self):
  self.expressive_config('shadow');summaries=[]
  for delivery in ['warm','firm','neutral']:
   self.env['JEV_DELIVERY']=delivery
   r=self.run_script('bernhardine','tts-bilingual.sh','Confidential DE words','Confidential PL words');self.assertEqual(r.returncode,0,r.stderr)
   line=next(line for line in r.stderr.splitlines() if line.startswith('speech_shadow_decision:'))
   self.assertTrue(line.split(':',1)[1].startswith('{'),'missing structured shadow proposal summary')
   summary=json.loads(line.split(':',1)[1]);summaries.append(summary)
   self.assertEqual(summary['versions'][0]['proposed'][0]['delivery'],delivery)
   for forbidden in ['Confidential','test-secret','synthetic-jev-key']:self.assertNotIn(forbidden,r.stderr)
   self.assertTrue(all(line.startswith(('OK_DE:','OK_PL:')) for line in r.stdout.splitlines()))
  self.assertNotEqual(summaries[0],summaries[1]);self.assertNotEqual(summaries[1],summaries[2])
  self.assertEqual([c['body']['text'] for c in self.calls()],['Confidential DE words','Confidential PL words']*3)
 def test_each_language_timeout_or_spawn_failure_preserves_the_other_success(self):
  self.env['HELPER_ATTEMPT_LOG']=str(self.base/'helper-attempts')
  for failure in ['de-timeout','pl-timeout','de-spawn','pl-spawn']:
   with self.subTest(failure=failure):
    self.env['HELPER_FAILURE']=failure
    before=len((self.base/'helper-attempts').read_text().splitlines()) if (self.base/'helper-attempts').exists() else 0
    r=self.run_script('bernhardine','tts-bilingual.sh','Hallo','Cześć');self.assertNotEqual(r.returncode,0)
    failed_language=failure.split('-')[0];other='pl' if failed_language=='de' else 'de'
    self.assertIn('OK_'+other.upper()+':',r.stdout);self.assertNotIn('OK_'+failed_language.upper()+':',r.stdout)
    success=pathlib.Path(r.stdout.strip().split(':',1)[1]);self.assertTrue(success.is_file());self.assertGreater(success.stat().st_size,0)
    self.assertIn('ERR_'+failed_language.upper()+':'+('timeout' if failure.endswith('timeout') else 'spawn_failed'),r.stderr);self.assertNotIn('DO_NOT_LOG_SECRET',r.stderr)
    attempts=[json.loads(line) for line in (self.base/'helper-attempts').read_text().splitlines()[before:]];self.assertEqual([a['language'] for a in attempts],['de','pl'])
    self.assertFalse(pathlib.Path(next(a['output'] for a in attempts if a['language']==failed_language)).exists())
 def test_bound_run_context_is_used_and_stale_or_forged_context_is_not_borrowed(self):
  import time
  self.expressive_config('active');private=self.base/'workspace'/'.plur1bus';private.mkdir(mode=0o700);directory=private/'speech-context';directory.mkdir(mode=0o700);file=directory/('a'*64+'.json');now=int(time.time()*1000)
  context={'version':1,'agentId':'main','runId':'exact-run','sessionId':'session','createdAt':now-100,'expiresAt':now+60000,'mood':{'joy':.5},'persona':'','context':[{'role':'user','content':'Synthetic current user'}]};file.write_text(json.dumps(context));file.chmod(0o600);self.env['PLUR1BUS_SPEECH_CONTEXT_FILE']=str(file);self.env['PLUR1BUS_SPEECH_RUN_ID']='exact-run'
  for case in ['bound','forged','stale']:
   if case=='forged':self.env['PLUR1BUS_SPEECH_RUN_ID']='different-run'
   if case=='stale':self.env['PLUR1BUS_SPEECH_RUN_ID']='exact-run';context['createdAt']=now-2000;context['expiresAt']=now-1000;file.write_text(json.dumps(context))
   r=self.run_script('main','tts-auto.sh','Danke');self.assertEqual(r.returncode,0,r.stderr)
  logged=[json.loads(l)['context'] for l in (self.base/'jev-calls').read_text().splitlines()];self.assertEqual(logged,[[{'role':'user','content':'Synthetic current user'}],[],[]])
 def test_mixed_text_keeps_speaker_and_unique_files(self):
  texts=['Guten Tag. Dzień dobry. Jetzt weiter po polsku.','Dzień dobry. Teraz po polsku.']
  payload=json.dumps([{'id':'pl','text':texts[1]},{'id':'de','text':texts[0]}],ensure_ascii=False)
  paths=[]
  for _ in range(2):
   r=self.run_script('bernhardine','tts-auto.sh','--stdin',input=payload)
   self.assertEqual(r.returncode,0,r.stderr)
   paths.extend(self.audio_paths(r.stdout,['OK_DE','OK_PL']))
  self.assertEqual(len(set(paths)),4)
  self.assertEqual([c['body']['text'] for c in self.calls()],texts*2)
  self.assertEqual(len({c['url'] for c in self.calls()}),1)
 def audio_paths(self,stdout,expected_labels):
  outputs=[line.split(':',1) for line in stdout.splitlines()]
  self.assertEqual([label for label,_ in outputs],expected_labels)
  paths=[pathlib.Path(path) for _,path in outputs]
  for path in paths:
   self.assertEqual(path.parent,self.base/'audio')
   self.assertEqual(path.suffix,'.ogg')
   self.assertGreater(path.stat().st_size,0)
  return paths
 def test_all_identities_exact_words_stdout_and_no_fallback(self):
  voices={'main':'el:MainTestVoice123','bernhardine':'el:BernhardineTestVoice123','heisenberg':'el:HeisenbergTestVoice123'}
  expected=[]
  for agent,voice in voices.items():
   with self.subTest(agent=agent):
    self.assertEqual(self.manager(agent,'set-voice',agent,voice).returncode,0)
    texts=['Danke 🐈','Dziękuję 🐈'] if agent=='bernhardine' else ['Danke 🐈']
    labels=['OK_DE','OK_PL'] if agent=='bernhardine' else ['OK']
    r=self.run_script(agent,'tts-auto.sh',*(f'**{text}**' for text in texts))
    self.assertEqual(r.returncode,0,r.stderr)
    self.audio_paths(r.stdout,labels)
    self.assertNotIn('test-secret',r.stdout+r.stderr)
    expected.extend((text,voice[3:]) for text in texts)
  self.assertEqual([(c['body']['text'],c['url'].split('/text-to-speech/',1)[1].split('?',1)[0])
                    for c in self.calls()],expected)
 def test_9500_characters_pass_through_without_jev(self):
  self.expressive_config('active')
  text='ä🐈'*4750
  r=self.run_script('main','tts-auto.sh',text)
  self.assertEqual(r.returncode,0,r.stderr)
  self.assertEqual([c['body']['text'] for c in self.calls()],[text])
  self.assertEqual(self.calls()[0]['timeout'],900)
  self.assertFalse((self.base/'jev-calls').exists())
 def test_bilingual_stdin_passes_both_60000_code_point_versions(self):
  text='🐈'*60000
  r=self.run_script('bernhardine','tts-bilingual.sh','--stdin',
                    input=json.dumps([{'id':'de','text':text},{'id':'pl','text':text}],ensure_ascii=False))
  self.assertEqual(r.returncode,0,r.stderr)
  self.assertEqual(len(r.stdout.splitlines()),2)
  self.assertEqual([c['body']['text'] for c in self.calls()],[text,text])
 def test_70000_characters_are_clipped_and_reported_without_words(self):
  text=('ä🐈 '*23332)+'Ende'
  self.assertEqual(len(text),70000)
  r=self.run_script('heisenberg','tts-auto.sh','--stdin',input=text)
  self.assertEqual(r.returncode,0,r.stderr)
  self.assertIn('speech_truncated:default',r.stderr)
  self.assertNotIn('ä🐈',r.stderr)
  self.assertEqual([c['body']['text'] for c in self.calls()],['ä🐈 '*19999+'ä🐈…'])
 def test_edge_uses_file_input_and_keeps_all_60000_code_points(self):
  fake=self.base/'external-tools/edge-tts'
  fake.write_text("""#!/usr/bin/env python3
import os, pathlib, sys
args=sys.argv
assert '--text' not in args
data=pathlib.Path(args[args.index('--file')+1]).read_bytes()
voice=args[args.index('--voice')+1]
(pathlib.Path(os.environ['EDGE_INPUT'])/voice).write_bytes(data)
pathlib.Path(args[args.index('--write-media')+1]).write_bytes(b'audio')
""")
  fake.chmod(0o755)
  received=self.base/'edge-input';received.mkdir();self.env['EDGE_INPUT']=str(received)
  text='ä🐈'*29999+'ä.'
  self.assertGreater(len(text.encode()),131071)
  self.assertEqual(self.manager('bernhardine','set-voice','bernhardine','edge-katja').returncode,0)
  payload=[{'id':'de','text':text},{'id':'pl','text':'Dzień dobry.'}]
  r=self.run_script('bernhardine','tts-bilingual.sh','--stdin',input=json.dumps(payload,ensure_ascii=False))
  self.assertEqual(r.returncode,0,r.stderr)
  self.audio_paths(r.stdout,['OK_DE','OK_PL'])
  self.assertEqual((received/'de-DE-KatjaNeural').read_text(),text)
  self.assertEqual((received/'pl-PL-ZofiaNeural').read_text(),'Dzień dobry.')
  self.assertNotIn('speech_truncated',r.stderr)
 def test_piper_caps_utf8_argument_at_kernel_limit_and_reports_it(self):
  sherpa=self.base/'runtime/tools/sherpa-onnx-tts'
  fake=sherpa/'runtime/bin/sherpa-onnx-offline-tts'
  model=sherpa/'models/vits-piper-de_DE-thorsten-high/model.onnx'
  fake.parent.mkdir(parents=True);model.parent.mkdir(parents=True);model.touch()
  fake.write_text("""#!/usr/bin/env python3
import os, pathlib, sys
pathlib.Path(os.environ['PIPER_INPUT']).write_bytes(os.fsencode(sys.argv[-1]))
out=next(arg.split('=',1)[1] for arg in sys.argv if arg.startswith('--output-filename='))
pathlib.Path(out).write_bytes(b'audio')
""")
  fake.chmod(0o755)
  received=self.base/'piper-input';self.env['PIPER_INPUT']=str(received)
  text='🐈'*60000
  self.assertEqual(self.manager('main','set-voice','main','thorsten').returncode,0)
  r=self.run_script('main','tts-auto.sh','--stdin',input=text)
  self.assertEqual(r.returncode,0,r.stderr)
  self.assertTrue(r.stdout.startswith('OK:'))
  self.assertIn('speech_truncated:argument_bytes',r.stderr)
  data=received.read_bytes()
  self.assertEqual(len(data),131071)
  self.assertEqual(data.decode('utf-8'),'🐈'*32767+'…')
 def test_disabled_no_calls(self):
  self.set_enabled(False);r=self.run_script('main','tts-auto.sh','Hallo');self.assertEqual(r.stdout,'');self.assertEqual(self.calls(),[])
 def test_raw_directives_text_only(self):
  r=self.run_script('main','tts-auto.sh','[laughs] Hallo');self.assertNotEqual(r.returncode,0);self.assertEqual(r.stdout,'');self.assertEqual(self.calls(),[])
 def test_synth_and_conversion_failure_no_success(self):
  for key in ['FAIL_SYNTH','FAIL_CONVERT']:
   self.env[key]='1';r=self.run_script('main','tts-auto.sh','Hallo');self.assertNotEqual(r.returncode,0);self.assertEqual(r.stdout,'');self.env.pop(key)
 def test_empty_or_missing_language_is_rejected_before_synthesis(self):
  for voice in ['el-otto','edge-katja']:
   self.assertEqual(self.manager('bernhardine','set-voice','bernhardine',voice).returncode,0)
   for script,args,payload in [
    ('tts-bilingual.sh',('','Dzień dobry.'),None),
    ('tts-auto.sh',('Hallo.',' \t'),None),
    ('tts-auto.sh',('Hallo.','\u00a0'),None),
    ('tts-auto.sh',('Hallo.',),None),
    ('tts-auto.sh',('--stdin',),[{'id':'de','text':'Hallo.'}]),
    ('tts-bilingual.sh',('--stdin',),[{'id':'de','text':'Hallo.'},{'id':'pl','text':' \t'}]),
    ('tts-auto.sh',('--stdin',),[{'id':'pl','text':'Dzień dobry.'},{'id':'de','text':''}]),
   ]:
    with self.subTest(voice=voice,script=script,args=args,payload=payload):
     r=self.run_script('bernhardine',script,*args,input=None if payload is None else json.dumps(payload))
     self.assertNotEqual(r.returncode,0)
     self.assertEqual(r.stdout,'')
     self.assertIn('requires both nonempty German and Polish versions',r.stderr)
  self.assertEqual(self.calls(),[])
  self.assertFalse((self.base/'edge-attempt').exists())
  self.assertEqual(list((self.base/'audio').glob('*.ogg')),[])
 def test_partial_bilingual_success_and_one_speaker(self):
  r=self.run_script('bernhardine','tts-auto.sh','Hallo','FAIL')
  self.assertNotEqual(r.returncode,0)
  self.audio_paths(r.stdout,['OK_DE'])
  self.assertIn('ERR_PL:generation_failed',r.stderr)
  self.assertEqual([c['body']['text'] for c in self.calls()],['Hallo','FAIL']);self.assertEqual(len(set(c['url'] for c in self.calls())),1)
 def test_one_line_thinking_block_does_not_swallow_the_answer(self):
  edge=self.base/'external-tools/edge-tts'
  edge.write_text('#!/bin/sh\ncat > "$EDGE_ATTEMPT"\nfor last; do :; done\nprintf mp3 > "$last"\n')
  for agent,ws in AGENTS.items():
   for text,spoken in [('<thinking>kurz</thinking>\nHallo Eva.\nZweiter Satz.','Hallo Eva.\nZweiter Satz.'),
                       ('<reasoning>1 < 2</reasoning>Hallo Eva.','Hallo Eva.'),
                       ('Eins <thinking>a</thinking>zwei <thinking>b</thinking>drei.','Eins zwei drei.'),
                       ('<thinking>\nlang\n</thinking>\nHallo Eva.','Hallo Eva.')]:
    with self.subTest(agent=agent,text=text):
     script=self.base/ws/'skills/telegram-tts-toggle/bin/tts-generate.sh'
     r=subprocess.run(['bash',str(script),'--stdin','edge-katja',str(self.base/'out.wav')],input=text,text=True,capture_output=True,env=self.env)
     self.assertEqual(r.returncode,0,r.stderr)
     self.assertEqual((self.base/'edge-attempt').read_text().strip(),spoken)
 def test_thinking_is_removed_as_for_elevenlabs(self):
  edge=self.base/'external-tools/edge-tts'
  edge.write_text('#!/bin/sh\ncat > "$EDGE_ATTEMPT"\nfor last; do :; done\nprintf mp3 > "$last"\n')
  cases=[('<thinking>a\nb</thinking> Hallo Eva.','Hallo Eva.'),
         ('Vorab. <thinking>a\nb</thinking>\nHallo Eva.','Vorab.\nHallo Eva.'),
         ('<thinking>1 < 2</thinking>Eins. <thinking>c<d\ne</thinking>Zwei.','Eins. Zwei.'),
         ('<think>a</think> Hallo.\n<analysis>\nb\n</analysis>\nEva.','Hallo.\n\nEva.'),
         ('<Reasoning effort="high">a<think>b</think>c</Reasoning>Hallo.','Hallo.'),
         ('Hallo.\n<thinking>nie\ngeschlossen','Hallo.'),
         ('Rest</thinking> Hallo.','Rest Hallo.'),
         ('<extended-thinking>a\nb</extended-thinking> Hallo.','Hallo.'),
         ('1 < 2 und <3, sagt der thinking man.','1 < 2 und <3, sagt der thinking man.')]
  lib=(ROOT/'lib/speechText.js').as_uri()
  r=subprocess.run(['node','--input-type=module','-e','const {prepareSpeechText}=await import(process.argv[1]);console.log(JSON.stringify(JSON.parse(process.argv[2]).map((t)=>prepareSpeechText(t).text)))',lib,json.dumps([text for text,_ in cases])],text=True,capture_output=True)
  self.assertEqual(json.loads(r.stdout),[spoken for _,spoken in cases],r.stderr)
  # Only the shell knows the heading of a thinking section.
  cases+=[('## Thinking\nabc\n\nHallo.','Hallo.'),
          ('## Plan\n\nHallo.','## Plan\n\nHallo.')]
  for agent,ws in AGENTS.items():
   for text,spoken in cases:
    with self.subTest(agent=agent,text=text):
     script=self.base/ws/'skills/telegram-tts-toggle/bin/tts-generate.sh'
     r=subprocess.run(['bash',str(script),'--stdin','edge-katja',str(self.base/'out.wav')],input=text,text=True,capture_output=True,env=self.env)
     self.assertEqual(r.returncode,0,r.stderr)
     self.assertEqual((self.base/'edge-attempt').read_text(),spoken)
   (self.base/'edge-attempt').unlink()
   r=subprocess.run(['bash',str(script),'--stdin','edge-katja',str(self.base/'out.wav')],input='<think>nur\nGedanken</think>',text=True,capture_output=True,env=self.env)
   self.assertEqual(r.returncode,1)
   self.assertFalse((self.base/'edge-attempt').exists())
 def test_list_voices_names_the_edge_voice_that_is_used(self):
  for agent,ws in AGENTS.items():
   folder=self.base/ws/'skills/telegram-tts-toggle/bin'
   used=dict(re.findall(r'(edge-[a-z]+)\)\s+EDGE_VOICE="([^"]+)"',(folder/'tts-generate.sh').read_text()))
   r=subprocess.run(['bash',str(folder/'tts-manager.sh'),'list-voices',agent],text=True,capture_output=True,env=self.env)
   self.assertEqual(r.returncode,0,r.stderr)
   self.assertEqual(dict(re.findall(r'(edge-[a-z]+)\s.*\(([^)]+)\)',r.stdout)),used)
if __name__=='__main__':unittest.main(verbosity=2)
