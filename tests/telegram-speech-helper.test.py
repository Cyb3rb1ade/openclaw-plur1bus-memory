import importlib.util, io, json, os, pathlib, subprocess, tempfile, unittest
from unittest.mock import patch
ROOT=pathlib.Path(__file__).resolve().parents[1]
SPEC=importlib.util.spec_from_file_location('tts',ROOT/'scripts/telegramTts/elevenlabs-tts.py')
helper=importlib.util.module_from_spec(SPEC);SPEC.loader.exec_module(helper)
class PreparedTests(unittest.TestCase):
 def test_exact_unicode_payload_not_reclipped(self):
  text='🐈 '*999+'…'
  with tempfile.TemporaryDirectory() as d, patch.object(helper,'_request',return_value=b'x'*1000) as req:
   helper.say_prepared({'version':1,'text':text,'speech':'[warm]'+text},'el-otto','eleven_v4',d+'/x.mp3')
   self.assertEqual(req.call_args.args[1]['text'],'[warm]'+text)
 def test_legacy_say_clips_once_and_reports_it(self):
  from contextlib import redirect_stderr
  text='ä🐈 '*23332+'Ende'
  errors=io.StringIO()
  with tempfile.TemporaryDirectory() as d, patch.object(helper,'_request',return_value=b'x'*1000) as req, redirect_stderr(errors):
   helper.say(text,'el-otto','eleven_v4',d+'/x.mp3')
   self.assertEqual(req.call_args.args[1]['text'],'ä🐈 '*19999+'ä🐈…')
   self.assertEqual(errors.getvalue(),'speech_truncated:characters\n')
 def test_reject_word_changes_raw_tags_and_unknown_tags(self):
  for text,speech in [('Hallo','[warm]Anders'),('[laughs]Hallo','[laughs]Hallo'),('Hallo','[evil]Hallo'),('Hallo','[warm]'*65+'Hallo')]:
   with self.subTest(speech=speech),patch.object(helper,'_request') as req:
    with self.assertRaises((ValueError,SystemExit)): helper.say_prepared({'version':1,'text':text,'speech':speech},'el-otto','eleven_v4','/tmp/unused.mp3')
    req.assert_not_called()
 def test_provider_and_conversion_failures_do_not_advertise_output(self):
  with tempfile.TemporaryDirectory() as d, patch.object(helper,'_request',return_value=b'x'*1000),patch.object(helper.subprocess,'run',return_value=subprocess.CompletedProcess([],1,'','failed')):
   with self.assertRaises(SystemExit): helper.say_prepared({'version':1,'text':'Hallo','speech':'Hallo'},'el-otto','eleven_v4',d+'/out.ogg')
   self.assertFalse(pathlib.Path(d+'/out.ogg').exists())
 def test_small_model_splits_on_sentences_and_concats_without_mp3_reencoding(self):
  sentences=['A'*2999+'.',' B'*1400+'.',' C'*1400+'.']
  text=''.join(sentences)
  speech=sentences[0]+'[warm]'+sentences[1]+sentences[2]
  def convert(args,**kwargs):
   self.assertEqual(args[args.index('-f')+1],'concat')
   self.assertEqual(args[args.index('-c:a')+1],'copy')
   listing=pathlib.Path(args[args.index('-i')+1])
   parts=[listing.parent/line.split()[1] for line in listing.read_text().splitlines()]
   self.assertEqual([p.read_bytes() for p in parts],[b'a'*1000,b'b'*1000,b'c'*1000])
   pathlib.Path(args[-1]).write_bytes(b'assembled')
   return subprocess.CompletedProcess(args,0)
  with tempfile.TemporaryDirectory() as d, patch.object(helper,'_request',side_effect=[b'a'*1000,b'b'*1000,b'c'*1000]) as req, patch.object(helper.subprocess,'run',side_effect=convert):
   out=pathlib.Path(d)/'joined.mp3'
   helper.say_prepared({'version':1,'text':text,'speech':speech},'el-otto','eleven_v3',str(out))
   chunks=[c.args[1]['text'] for c in req.call_args_list]
   self.assertEqual(chunks,[sentences[0],'[warm]'+sentences[1],sentences[2]])
   self.assertEqual(out.read_bytes(),b'assembled')
   self.assertEqual(list(pathlib.Path(d).iterdir()),[out])
 def test_fallback_split_does_not_cut_a_tag_at_the_request_boundary(self):
  prefix='a'*4898
  text=prefix+'b'*100
  speech=prefix+'[warm]'+'b'*100
  with tempfile.TemporaryDirectory() as d, patch.object(helper,'_request',side_effect=[b'a'*1000,SystemExit('second chunk failed')]) as req, patch.object(helper.subprocess,'run') as concat:
   with self.assertRaisesRegex(SystemExit,'second chunk failed'):
    helper.say_prepared({'version':1,'text':text,'speech':speech},'el-otto','unlisted',d+'/joined.mp3')
   self.assertEqual([c.args[1]['text'] for c in req.call_args_list],[prefix,'[warm]'+'b'*100])
   concat.assert_not_called()
   self.assertEqual(list(pathlib.Path(d).iterdir()),[])
if __name__=='__main__':unittest.main(verbosity=2)
