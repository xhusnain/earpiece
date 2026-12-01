// Speaks demo/script.json with the macOS system voices and writes one WAV per line to
// public/demo, plus a manifest the app and the benchmark read. The audio is generated on your
// machine and is not committed.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OUT = path.join(ROOT, 'public', 'demo');
const TMP = path.join(ROOT, '.tmp');
const FFMPEG = process.env.FFMPEG || 'ffmpeg';

if (process.platform !== 'darwin') {
  console.error('This script uses the macOS "say" command. On other systems, record the lines in demo/script.json yourself as public/demo/00.wav, 01.wav, ...');
  process.exit(1);
}

const script = JSON.parse(fs.readFileSync(path.join(ROOT, 'demo', 'script.json'), 'utf8'));
const installed = execFileSync('say', ['-v', '?'], { encoding: 'utf8' });
const voice = (name) => (installed.includes(name) ? ['-v', name] : []);

fs.mkdirSync(OUT, { recursive: true });
fs.mkdirSync(TMP, { recursive: true });

const lines = script.lines.map((line, i) => {
  const file = `${String(i).padStart(2, '0')}.wav`;
  const aiff = path.join(TMP, `demo-${i}.aiff`);
  execFileSync('say', [...voice(script.voices[line.speaker]), '-r', String(script.rate[line.speaker]), '-o', aiff, line.text]);
  execFileSync(FFMPEG, ['-y', '-loglevel', 'error', '-i', aiff, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', path.join(OUT, file)]);
  fs.rmSync(aiff);
  const durationMs = Math.round(((fs.statSync(path.join(OUT, file)).size - 44) / 2 / 16000) * 1000);
  return { speaker: line.speaker, text: line.text, file, durationMs, gapAfterMs: line.gapAfterMs };
});

fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify({ title: script.title, lines }, null, 2));
const total = lines.reduce((n, l) => n + l.durationMs + l.gapAfterMs, 0);
console.log(`Wrote ${lines.length} lines to public/demo (${Math.round(total / 1000)} s call).`);
