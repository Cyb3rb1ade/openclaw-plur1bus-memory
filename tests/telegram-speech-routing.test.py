"""Run routing regressions against the isolated toolchain."""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch
import runpy
ROOT=Path(__file__).resolve().parent

def module(name,path):
 spec=importlib.util.spec_from_file_location(name,path);result=importlib.util.module_from_spec(spec);spec.loader.exec_module(result);return result
fixture=module('speech_fixture',ROOT/'telegram-speech-wrappers.test.py')
original=module('installed_cases',ROOT/'fixtures/telegramSpeech/installed-tts-routing.py')


class CapturedReferenceSafety(unittest.TestCase):
 def test_direct_entry_refuses_before_unittest_or_external_execution(self):
  with patch('unittest.main',side_effect=AssertionError('unsafe direct test runner reached')), patch('subprocess.run',side_effect=AssertionError('external execution forbidden')):
   with self.assertRaisesRegex(SystemExit,'import-only'):
    runpy.run_path(str(ROOT/'fixtures/telegramSpeech/installed-tts-routing.py'),run_name='__main__')
 def test_original_setup_refuses_before_any_live_fixture_access(self):
  with patch('tempfile.TemporaryDirectory',side_effect=AssertionError('unsafe live fixture setup reached')), patch('subprocess.run',side_effect=AssertionError('external execution forbidden')):
   with self.assertRaisesRegex(RuntimeError,'import-only'):
    original.TtsRoutingTest().setUp()

class InstalledRoutingCases(unittest.TestCase):
 manager=fixture.WrapperTests.manager
 set_enabled=fixture.WrapperTests.set_enabled
 audio_paths=fixture.WrapperTests.audio_paths
 def setUp(self):
  fixture.WrapperTests.setUp(self)  # Includes fail-fast live-path guard before any command.
  for agent in ['main','bernhardine','heisenberg']:
   result=self.manager(agent,'set-voice',agent,original.LUCY);self.assertEqual(result.returncode,0,result.stderr)
 def run_script(self,workspace,name,agent,*args):
  expected={'workspace':'main','workspace-bernhardine':'bernhardine','workspace-heisenberg':'heisenberg'}[workspace]
  self.assertEqual(agent,expected)
  if self.env.get('TEST_ENABLED')=='false':self.set_enabled(False)
  if self.env.get('TEST_FAIL_GENERATION')=='true':self.env['FAIL_SYNTH']='1'
  return fixture.WrapperTests.run_script(self,agent,name,*args)
 def calls(self):
  return [[c['body']['text'],'el:'+c['url'].split('/text-to-speech/',1)[1].split('?',1)[0]] for c in fixture.WrapperTests.calls(self)]

 def test_elevenlabs_failure_does_not_switch_to_german_piper(self):
  generator=self.base/'workspace-bernhardine/skills/telegram-tts-toggle/bin/tts-generate.sh'
  fallback=self.base/'fallback-attempt'
  generator.write_text('#!/bin/sh\ntouch "$FALLBACK_ATTEMPT"\nexit 1\n')
  self.env['FALLBACK_ATTEMPT']=str(fallback)
  self.env['TEST_FAIL_GENERATION']='true'
  result=self.run_script('workspace-bernhardine','tts-auto.sh','bernhardine','Guten Tag.','Dzień dobry.')
  self.assertNotEqual(result.returncode,0)
  self.assertEqual(self.calls(),[['Guten Tag.',original.LUCY],['Dzień dobry.',original.LUCY]])
  self.assertEqual(result.stdout,'')
  self.assertIn('ERR_DE:generation_failed',result.stderr)
  self.assertIn('ERR_PL:generation_failed',result.stderr)
  self.assertFalse(fallback.exists())
  self.assertEqual(list((self.base/'audio').glob('*.ogg')),[])

 def test_mixed_text_uses_two_requests_with_selected_voice_and_unique_files(self):
  texts=['Guten Tag. Dzień dobry. Jetzt weiter po polsku.','Dzień dobry. Teraz po polsku.']
  paths=[]
  for _ in range(2):
   result=self.run_script('workspace-bernhardine','tts-auto.sh','bernhardine',*texts)
   self.assertEqual(result.returncode,0,result.stderr)
   paths.extend(self.audio_paths(result.stdout,['OK_DE','OK_PL']))
  self.assertEqual(self.calls(),[[text,original.LUCY] for text in texts*2])
  self.assertEqual(len(set(paths)),4)

 def test_conversion_failure_never_reports_success(self):
  self.env['FAIL_CONVERT']='1'
  expected=[]
  for workspace,agent in zip(original.WORKSPACES,['main','bernhardine','heisenberg']):
   with self.subTest(agent=agent):
    texts=['Hallo.','Cześć.'] if agent=='bernhardine' else ['Hallo.']
    result=self.run_script(workspace,'tts-auto.sh',agent,*texts)
    self.assertEqual(result.stdout,'')
    self.assertNotEqual(result.returncode,0)
    expected.extend([text,original.LUCY] for text in texts)
  self.assertEqual(self.calls(),expected)
  self.assertEqual(list((self.base/'audio').glob('*.ogg')),[])

 test_bilingual_keeps_lucy_for_german_and_polish=original.TtsRoutingTest.test_bilingual_keeps_lucy_for_german_and_polish
 test_bilingual_partial_failure_returns_error_with_valid_german_path=original.TtsRoutingTest.test_bilingual_partial_failure_returns_error_with_valid_german_path
 test_disabled_bilingual_makes_no_audio=original.TtsRoutingTest.test_disabled_bilingual_makes_no_audio

if __name__=='__main__':unittest.main(verbosity=2)
