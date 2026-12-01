import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import type { ClientMessage } from '../shared/protocol.ts';
import type { SegmentHeader } from '../shared/vad.ts';
import { CFG, ROOT } from './config.ts';
import { createEngine } from './llm.ts';
import { loadPlaybook, watchPlaybook } from './playbook.ts';
import { systemPrompt } from './prompts.ts';
import { Session } from './session.ts';
import { log, Whisper } from './stt.ts';

let playbook = loadPlaybook();
const engine = createEngine(systemPrompt(playbook));
const stt = new Whisper();
log(`cue engine: ${engine.name}`);

// Edit the playbook during a call and the next cue uses it.
watchPlaybook(() => {
  try {
    playbook = loadPlaybook();
    engine.reload(systemPrompt(playbook));
    log('playbook reloaded');
  } catch (e) {
    log('playbook reload failed:', (e as Error).message);
  }
});

const DIST = path.join(ROOT, 'dist');
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.json': 'application/json', '.wav': 'audio/wav', '.png': 'image/png',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, engine: engine.name, stt: stt.name }));
    return;
  }
  const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
  const file = path.resolve(DIST, rel);
  if (!file.startsWith(DIST + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end(fs.existsSync(DIST) ? 'not found' : 'Run "npm run build" first, or use "npm run dev".');
    return;
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
  fs.createReadStream(file).pipe(res);
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8 * 1024 * 1024 });
wss.on('connection', (ws) => {
  const session = new Session(ws, { stt, engine: () => engine, playbook: () => playbook });
  ws.on('close', () => session.close());
  ws.on('message', (data, isBinary) => {
    const buf = Buffer.isBuffer(data) ? data : Buffer.concat(data as Buffer[]);
    if (!isBinary) {
      try { session.onMessage(JSON.parse(buf.toString('utf8')) as ClientMessage); } catch { /* not ours */ }
      return;
    }
    if (buf.length < 4) return;
    const hlen = buf.readUInt32LE(0);
    let header: SegmentHeader;
    try { header = JSON.parse(buf.subarray(4, 4 + hlen).toString('utf8')) as SegmentHeader; } catch { return; }
    const body = buf.subarray(4 + hlen);
    let pcm: Int16Array | null = null;
    if (body.length >= 2) {
      // Copy: the frame's bytes are not guaranteed to sit on a 2-byte boundary.
      pcm = new Int16Array(body.length >> 1);
      Buffer.from(pcm.buffer).set(body.subarray(0, pcm.length * 2));
    }
    session.onSegment(header, pcm);
  });
});

function shutdown(): void {
  log('shutting down');
  engine.stop();
  stt.stop();
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await stt.start(playbook.vocabulary);
server.listen(CFG.port, '127.0.0.1', () => log(`Earpiece ready: http://127.0.0.1:${CFG.port}`));
