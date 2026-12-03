#!/usr/bin/env node
import { planTelegramSpeech, loadSpeechConfig } from '../lib/telegramSpeech.js';
try {
  const chunks=[];
  let bytes=0;
  for await (const chunk of process.stdin) {
    bytes+=chunk.length;
    if (bytes>500_000) throw new Error('input_too_large');
    chunks.push(chunk);
  }
  const data=Buffer.concat(chunks).toString('utf8');
  const input=JSON.parse(data);
  const options=loadSpeechConfig('/root/.openclaw/openclaw.json',input.agentId);
  process.stdout.write(JSON.stringify(await planTelegramSpeech(input,options))+'\n');
} catch { process.stderr.write('speech_plan_failed\n'); process.exitCode=1; }
