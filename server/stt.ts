// Speech to text with a local whisper.cpp server (Metal on Apple silicon). One model, one queue:
// finals go first, then eager segments, and partials only run when nothing else is waiting.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { SegmentKind } from '../shared/vad.ts';
import { CFG, ROOT } from './config.ts';

export const log = (...a: unknown[]): void => console.log(new Date().toISOString().slice(11, 23), ...a);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface SttResult {
  text: string;
  sttMs: number;
  /** A newer segment of the same utterance replaced this one before it ran. */
  dropped?: boolean;
}

interface Job {
  key: string;
  kind: SegmentKind;
  pcm: Int16Array;
  done: (r: SttResult) => void;
}

const RANK: Record<SegmentKind, number> = { final: 0, eager: 1, partial: 2 };

// Whisper invents these on silence or noise.
const HALLUCINATIONS = new Set([
  'thank you', 'thanks for watching', 'thank you for watching', 'you', 'bye', 'so', 'uh', 'um', 'hmm', 'mm',
  'the end', 'please subscribe', 'like and subscribe', 'see you next time', 'thank you very much',
]);

export function cleanText(raw: string): string {
  const s = raw.replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|[♪♫]+/g, ' ').replace(/\s+/g, ' ').trim();
  const norm = s.toLowerCase().replace(/[.!?,\s]+$/g, '').trim();
  if (norm.replace(/[^a-z0-9]/gi, '').length < 2) return '';
  if (HALLUCINATIONS.has(norm) || /^(subtitles|transcribed|captions) by/i.test(s)) return '';
  return s;
}

function wav(pcm: Int16Array): Buffer {
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
}

export class Whisper {
  name = 'whisper.cpp';
  private proc: ChildProcess | null = null;
  private queue: Job[] = [];
  private busy = false;

  async start(vocabulary: string[]): Promise<void> {
    if (await portOpen(CFG.whisperPort)) {
      log(`whisper port ${CFG.whisperPort} already open; reusing it`);
      return;
    }
    const model = CFG.whisperModels.find((m) => fs.existsSync(m));
    if (!model) throw new Error(`no whisper model found; looked in: ${CFG.whisperModels.join(', ')}`);
    if (!fs.existsSync(CFG.whisperBin)) throw new Error(`whisper-server not found at ${CFG.whisperBin} (brew install whisper-cpp)`);
    this.name = `whisper.cpp ${path.basename(model).replace(/^ggml-|\.bin$/g, '')}`;
    const tmp = path.join(ROOT, '.tmp');
    fs.mkdirSync(tmp, { recursive: true });
    // The prompt biases recognition toward the playbook's product and competitor names.
    const args = ['-m', model, '--host', '127.0.0.1', '--port', String(CFG.whisperPort), '-l', CFG.whisperLang, '-t', CFG.whisperThreads,
      '-nt', '-nf', '-sns', '--prompt', `${vocabulary.join(', ')}.`, '--tmp-dir', tmp];
    log(`starting whisper-server (${path.basename(model)})`);
    const proc = spawn(CFG.whisperBin, args, { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'] });
    this.proc = proc;
    let errTail = '';
    proc.stderr?.on('data', (d) => { errTail = (errTail + d).slice(-2000); });
    proc.on('exit', (code) => {
      log(`whisper-server exited (${code})`);
      if (code) log(errTail);
      this.proc = null;
    });
    const t0 = Date.now();
    while (!(await portOpen(CFG.whisperPort))) {
      if (!this.proc) throw new Error('whisper-server failed to start');
      if (Date.now() - t0 > 120000) throw new Error('whisper-server start timeout');
      await sleep(150);
    }
    await this.transcribe(new Int16Array(16000)).catch(() => {}); // load the model before the first real segment
    log(`whisper ready in ${Date.now() - t0} ms`);
  }

  stop(): void {
    this.proc?.kill('SIGTERM');
  }

  /** `key` identifies the utterance: a newer segment of the same utterance replaces older queued ones. */
  enqueue(key: string, kind: SegmentKind, pcm: Int16Array, done: (r: SttResult) => void): void {
    if (kind === 'partial' && (this.busy || this.queue.length)) return;
    const replaced = (j: Job): boolean => (j.key === key && RANK[j.kind] >= RANK[kind]) || (kind !== 'partial' && j.kind === 'partial');
    for (const j of this.queue.filter(replaced)) j.done({ text: '', sttMs: 0, dropped: true });
    this.queue = this.queue.filter((j) => !replaced(j));
    const at = this.queue.findIndex((j) => RANK[j.kind] > RANK[kind]);
    const job = { key, kind, pcm, done };
    if (at >= 0) this.queue.splice(at, 0, job);
    else this.queue.push(job);
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    const job = this.queue.shift();
    if (!job) return;
    this.busy = true;
    const t0 = Date.now();
    try {
      const text = cleanText(await this.transcribe(job.pcm));
      job.done({ text, sttMs: Date.now() - t0 });
    } catch (e) {
      log('transcribe error', (e as Error).message);
      job.done({ text: '', sttMs: Date.now() - t0 });
    } finally {
      this.busy = false;
      void this.pump();
    }
  }

  private async transcribe(pcm: Int16Array): Promise<string> {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(wav(pcm))], { type: 'audio/wav' }), 'seg.wav');
    form.append('response_format', 'json');
    form.append('temperature', '0.0');
    const res = await fetch(`http://127.0.0.1:${CFG.whisperPort}/inference`, { method: 'POST', body: form });
    if (!res.ok) throw new Error(`whisper ${res.status}`);
    const j = (await res.json()) as { text?: string };
    return String(j.text || '').replace(/\s+/g, ' ').trim();
  }
}
