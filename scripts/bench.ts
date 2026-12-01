// Plays the demo call into a running server in real time, through the same voice detector and
// WebSocket path the browser uses, and reports how long each stage took after the prospect
// stopped talking. Run "npm start" in one terminal, then "npm run bench" in another.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import type { DemoManifest, ServerMessage, Speaker } from '../shared/protocol.ts';
import { encodeSegment, FRAME, Segmenter } from '../shared/vad.ts';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEMO = path.join(ROOT, 'public', 'demo');
const URL = process.env.EARPIECE_WS || 'ws://127.0.0.1:4780/ws';
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

if (!fs.existsSync(path.join(DEMO, 'manifest.json'))) {
  console.error('No demo audio yet. Run "npm run demo:audio" first.');
  process.exit(1);
}
const manifest = JSON.parse(fs.readFileSync(path.join(DEMO, 'manifest.json'), 'utf8')) as DemoManifest;

/** Samples of a 16 kHz mono 16-bit WAV, as floats. */
function readWav(file: string): Float32Array {
  const buf = fs.readFileSync(file);
  let off = 12;
  while (off + 8 <= buf.length && buf.toString('ascii', off, off + 4) !== 'data') off += 8 + buf.readUInt32LE(off + 4);
  const start = off + 8;
  const n = Math.min(buf.readUInt32LE(off + 4), buf.length - start) >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(start + i * 2) / 32768;
  return out;
}

const ws = new WebSocket(URL);
await new Promise<void>((resolve, reject) => {
  ws.once('open', () => resolve());
  ws.once('error', () => reject(new Error(`Cannot reach ${URL}. Is "npm start" running?`)));
});
const events: { at: number; m: ServerMessage }[] = [];
ws.on('message', (d) => events.push({ at: Date.now(), m: JSON.parse(String(d)) as ServerMessage }));
ws.send(JSON.stringify({ type: 'reset' }));

const endpointing = { eagerSegments: 0, resumedAfterEager: 0, finalsPromoted: 0, finalsTranscribedAgain: 0 };
const segmenters = {} as Record<Speaker, Segmenter>;
for (const speaker of ['rep', 'prospect'] as const) {
  segmenters[speaker] = new Segmenter((e) => {
    if (e.type === 'resume') endpointing.resumedAfterEager++;
    else if (e.kind === 'eager') endpointing.eagerSegments++;
    else if (e.kind === 'final') endpointing[e.promote ? 'finalsPromoted' : 'finalsTranscribedAgain']++;
    if (e.type === 'resume') ws.send(JSON.stringify({ type: 'resume', id: `${speaker}-${e.id}` }));
    else ws.send(encodeSegment({ id: `${speaker}-${e.id}`, speaker, kind: e.kind, endAgoMs: Math.round(e.endAgoMs), promote: e.promote, cont: e.cont }, e.pcm));
  });
}
const silence = new Float32Array(FRAME);
let clock = Date.now();
/** Feeds one 20 ms frame to each speaker, paced to real time. */
async function tick(frames: Partial<Record<Speaker, Float32Array>>): Promise<void> {
  clock += 20;
  const wait = clock - Date.now();
  if (wait > 0) await sleep(wait);
  segmenters.rep.push(frames.rep ?? silence);
  segmenters.prospect.push(frames.prospect ?? silence);
}

interface Row {
  line: string;
  transcriptMs: number | null;
  instantMs: number | null;
  instant: string | null;
  cueFirstMs: number | null;
  cueFullMs: number | null;
  modelTtftMs: number | null;
  speculative: boolean;
  cue: string;
}
const rows: Row[] = [];
const marks: { from: number; speechEnd: number; line: string }[] = [];

console.log(`Playing "${manifest.title}" (${manifest.lines.length} lines) in real time...\n`);
for (const line of manifest.lines) {
  const samples = readWav(path.join(DEMO, line.file));
  let lastVoiced = 0;
  for (let i = 0; i < samples.length; i++) if (Math.abs(samples[i]) > 0.02) lastVoiced = i;
  const from = Date.now();
  for (let off = 0; off + FRAME <= samples.length; off += FRAME) await tick({ [line.speaker]: samples.subarray(off, off + FRAME) });
  // When this line's last audible sample was "spoken", on the wall clock.
  const speechEnd = clock - ((samples.length - lastVoiced) / 16000) * 1000;
  if (line.speaker === 'prospect') marks.push({ from, speechEnd, line: line.text });
  process.stdout.write(`${line.speaker === 'rep' ? 'Rep     ' : 'Prospect'}  ${line.text.slice(0, 90)}${line.text.length > 90 ? '…' : ''}\n`);
  for (let t = 0; t < line.gapAfterMs; t += 20) await tick({});
}
for (let t = 0; t < 6000; t += 20) await tick({});

const cancelled = new Set(events.filter((e) => e.m.type === 'cue_end' && e.m.outcome === 'cancelled').map((e) => (e.m as { cid: number }).cid));
const specStarted = events.filter((e) => e.m.type === 'cue_start' && e.m.speculative).length;
const specKept = events.filter((e) => e.m.type === 'cue_confirm').length;

marks.forEach((mark, i) => {
  const until = marks[i + 1]?.from ?? Infinity;
  const win = events.filter((e) => e.at >= mark.from && e.at < until);
  const transcript = win.find((e) => e.m.type === 'transcript' && e.m.speaker === 'prospect' && (e.m.eager || e.m.final) && e.at >= mark.speechEnd);
  const instant = win.find((e) => e.m.type === 'instant' && e.m.kind !== 'nudge');
  const starts = win.filter((e) => e.m.type === 'cue_start' && !cancelled.has(e.m.cid));
  const start = starts.at(-1)?.m as Extract<ServerMessage, { type: 'cue_start' }> | undefined;
  const first = start && events.find((e) => e.m.type === 'cue_first' && e.m.cid === start.cid);
  const end = start && events.find((e) => e.m.type === 'cue_end' && e.m.cid === start.cid && e.m.outcome === 'done');
  const text = start ? events.filter((e) => e.m.type === 'cue_delta' && e.m.cid === start.cid).map((e) => (e.m as { text: string }).text).join('') : '';
  rows.push({
    line: mark.line,
    transcriptMs: transcript ? Math.round(transcript.at - mark.speechEnd) : null,
    instantMs: instant ? Math.round(instant.at - mark.speechEnd) : null,
    instant: instant ? (instant.m as { title: string }).title : null,
    cueFirstMs: first ? Math.round(first.at - mark.speechEnd) : null,
    cueFullMs: end ? Math.round(end.at - mark.speechEnd) : null,
    modelTtftMs: first ? (first.m as { ttftMs: number }).ttftMs : null,
    speculative: !!start?.speculative,
    cue: text.trim(),
  });
});

const median = (xs: (number | null)[]): number | null => {
  const v = xs.filter((x): x is number => x !== null).sort((a, b) => a - b);
  return v.length ? v[Math.floor((v.length - 1) / 2)] : null;
};
const max = (xs: (number | null)[]): number | null => {
  const v = xs.filter((x): x is number => x !== null);
  return v.length ? Math.max(...v) : null;
};
const fmt = (ms: number | null): string => (ms === null ? '   -  ' : `${ms >= 0 ? ' ' : ''}${(ms / 1000).toFixed(2)} s`);

console.log('\nTime after the prospect stopped talking (negative = before they finished):\n');
console.log('transcript  instant card         first cue word  full cue   model first word');
for (const r of rows) {
  console.log(`${fmt(r.transcriptMs)}     ${(fmt(r.instantMs) + ' ' + (r.instant ?? '')).padEnd(20)} ${fmt(r.cueFirstMs)}         ${fmt(r.cueFullMs)}    ${fmt(r.modelTtftMs)}${r.speculative ? '  (started speculatively)' : ''}`);
}
const hello = events.find((e) => e.m.type === 'hello')?.m as Extract<ServerMessage, { type: 'hello' }> | undefined;
const summary = {
  engine: hello?.engine,
  stt: hello?.stt,
  prospectTurns: rows.length,
  transcriptMs: { median: median(rows.map((r) => r.transcriptMs)), max: max(rows.map((r) => r.transcriptMs)) },
  cueFirstWordMs: { median: median(rows.map((r) => r.cueFirstMs)), max: max(rows.map((r) => r.cueFirstMs)) },
  cueFullMs: { median: median(rows.map((r) => r.cueFullMs)), max: max(rows.map((r) => r.cueFullMs)) },
  modelFirstWordMs: { median: median(rows.map((r) => r.modelTtftMs)), max: max(rows.map((r) => r.modelTtftMs)) },
  speculativeCues: { started: specStarted, kept: specKept },
  endpointing,
};
console.log('\n' + JSON.stringify(summary, null, 2));
console.log('\nCues:');
for (const r of rows) console.log(`\n> ${r.line}\n${r.cue || '(no cue)'}`);

fs.mkdirSync(path.join(ROOT, 'bench'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'bench', 'latest.json'), JSON.stringify({ at: new Date().toISOString(), summary, rows }, null, 2));
ws.close();
process.exit(rows.every((r) => r.transcriptMs !== null) ? 0 : 1);
