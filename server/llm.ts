// Two ways to reach Claude behind one interface:
//   ApiEngine  the Anthropic API (needs ANTHROPIC_API_KEY). Lowest time to first word.
//   CliEngine  a pool of warm `claude` CLI processes. Needs no key; uses the CLI's own login.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import Anthropic from '@anthropic-ai/sdk';
import { CFG, ROOT } from './config.ts';
import { log } from './stt.ts';

export interface Engine {
  name: string;
  /** Streams text to onDelta. Resolves when the reply is complete; rejects on error or abort. */
  ask(user: string, onDelta: (text: string) => void, signal: AbortSignal, maxTokens?: number): Promise<void>;
  /** The system prompt changed (playbook edited). */
  reload(system: string): void;
  stop(): void;
}

class ApiEngine implements Engine {
  name = `api:${CFG.apiModel}`;
  private client = new Anthropic();
  private system: string;

  constructor(system: string) {
    this.system = system;
    void this.warm();
  }

  private params(): Pick<Anthropic.MessageCreateParams, 'model' | 'system' | 'thinking' | 'output_config'> {
    return {
      model: CFG.apiModel,
      system: [{ type: 'text', text: this.system, cache_control: { type: 'ephemeral', ttl: '1h' } }],
      // A cue is one short reply that has to start now, so no thinking and the lowest effort.
      // Haiku 5.5 accepts disabled thinking at this effort; other models decide for themselves.
      ...(CFG.apiModel.startsWith('claude-haiku') ? { thinking: { type: 'disabled' as const } } : {}),
      output_config: { effort: 'low' },
    };
  }

  /** Opens the connection and writes the prompt cache before the first cue of the call. */
  private async warm(): Promise<void> {
    try {
      await this.client.messages.create({ ...this.params(), max_tokens: 0, messages: [{ role: 'user', content: 'warm-up' }] });
    } catch (e) {
      log('api warm-up skipped:', e instanceof Anthropic.APIError ? `${e.status} ${e.message}` : (e as Error).message);
    }
  }

  reload(system: string): void {
    this.system = system;
    void this.warm();
  }

  async ask(user: string, onDelta: (text: string) => void, signal: AbortSignal, maxTokens = 400): Promise<void> {
    const stream = this.client.messages.stream({ ...this.params(), max_tokens: maxTokens, messages: [{ role: 'user', content: user }] }, { signal });
    stream.on('text', onDelta);
    const msg = await stream.finalMessage();
    if (msg.stop_reason === 'refusal') throw new Error('the model declined this request');
    const u = msg.usage;
    log(`api usage: in ${u.input_tokens} cache_read ${u.cache_read_input_tokens ?? 0} out ${u.output_tokens}`);
  }

  stop(): void {}
}

interface Pending {
  onDelta: (text: string) => void;
  resolve: () => void;
  reject: (e: Error) => void;
}

class CliWorker {
  state: 'starting' | 'ready' | 'busy' | 'dead' = 'starting';
  turns = 0;
  private proc: ChildProcess;
  private buf = '';
  private pending: Pending | null = null;

  constructor(system: string, onChange: () => void) {
    // Keep the login, drop everything that would make the child think it runs inside another session.
    const env = { ...process.env };
    for (const k of Object.keys(env)) {
      if (k === 'CLAUDECODE' || k === 'CLAUDE_PID' || k === 'CLAUDE_EFFORT' || (k.startsWith('CLAUDE_CODE_') && k !== 'CLAUDE_CODE_OAUTH_TOKEN')) delete env[k];
    }
    delete env.ANTHROPIC_API_KEY;
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--model', CFG.cliModel, '--effort', 'low', '--system-prompt', system, '--tools', '', '--no-session-persistence',
      '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands'];
    this.proc = spawn(CFG.claudeBin, args, { cwd: ROOT, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout?.on('data', (d) => this.onData(String(d)));
    this.proc.stderr?.on('data', (d) => { const s = String(d).trim(); if (s) log('claude stderr:', s.slice(0, 300)); });
    this.proc.stdin?.on('error', () => {});
    this.proc.on('error', (e) => log('claude spawn failed:', e.message));
    this.proc.on('close', () => {
      this.state = 'dead';
      this.pending?.reject(new Error('claude process exited'));
      this.pending = null;
      onChange();
    });
    // One throwaway turn so the process is connected and warm before a real cue needs it.
    this.send('Warm-up. Reply with exactly: OK', () => {}).then(
      () => { this.turns = 0; this.state = 'ready'; onChange(); },
      () => {},
    );
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (!line.trim()) continue;
      let m: { type?: string; event?: { type?: string; delta?: { type?: string; text?: string } }; is_error?: boolean; result?: string };
      try { m = JSON.parse(line); } catch { continue; }
      const p = this.pending;
      if (!p) continue;
      if (m.type === 'stream_event' && m.event?.type === 'content_block_delta' && m.event.delta?.type === 'text_delta') {
        p.onDelta(m.event.delta.text || '');
      } else if (m.type === 'result') {
        this.pending = null;
        if (m.is_error) p.reject(new Error(m.result || 'claude error'));
        else p.resolve();
      }
    }
  }

  send(text: string, onDelta: (text: string) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.state === 'dead') return reject(new Error('worker dead'));
      this.pending = { onDelta, resolve, reject };
      this.turns++;
      this.proc.stdin?.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
    });
  }

  kill(): void {
    if (this.state !== 'dead') this.proc.kill('SIGTERM');
  }
}

class CliEngine implements Engine {
  name = `claude-cli:${CFG.cliModel}`;
  private system: string;
  private workers: CliWorker[] = [];
  private waiters: ((w: CliWorker) => void)[] = [];
  private stopped = false;

  constructor(system: string) {
    this.system = system;
    this.fill();
  }

  private fill(): void {
    if (this.stopped) return;
    this.workers = this.workers.filter((w) => w.state !== 'dead');
    while (this.workers.length < CFG.cliPool) this.workers.push(new CliWorker(this.system, () => this.kick()));
  }

  private kick(): void {
    if (this.workers.some((w) => w.state === 'dead')) setTimeout(() => this.fill(), 200);
    while (this.waiters.length) {
      const w = this.workers.find((x) => x.state === 'ready');
      if (!w) break;
      w.state = 'busy';
      this.waiters.shift()!(w);
    }
  }

  private acquire(): Promise<CliWorker> {
    const w = this.workers.find((x) => x.state === 'ready');
    if (w) { w.state = 'busy'; return Promise.resolve(w); }
    this.fill();
    return new Promise((r) => { this.waiters.push(r); });
  }

  ready(): number {
    return this.workers.filter((w) => w.state === 'ready').length;
  }

  async ask(user: string, onDelta: (text: string) => void, signal: AbortSignal): Promise<void> {
    const w = await this.acquire();
    const release = (): void => {
      if (w.state === 'dead') return;
      // A worker is one growing conversation; retire it before old turns slow it down.
      if (w.turns >= CFG.cliMaxTurns) w.kill();
      else { w.state = 'ready'; this.kick(); }
    };
    if (signal.aborted) { release(); throw new Error('aborted'); }
    // Killing a process on every cancelled speculation would empty the pool, so an aborted request
    // is left to finish unheard and its worker rejoins the pool afterwards.
    const run = w.send(user, (t) => { if (!signal.aborted) onDelta(t); }).finally(release);
    await new Promise<void>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      run.then(resolve, reject);
    });
  }

  reload(system: string): void {
    this.system = system;
    for (const w of this.workers) {
      if (w.state === 'busy') w.turns = CFG.cliMaxTurns;
      else w.kill();
    }
  }

  stop(): void {
    this.stopped = true;
    for (const w of this.workers) w.kill();
  }
}

export function createEngine(system: string): Engine {
  if (CFG.provider === 'api') {
    if (process.env.ANTHROPIC_API_KEY) return new ApiEngine(system);
    log('PROVIDER=api but ANTHROPIC_API_KEY is not set; using the claude CLI instead');
  }
  return new CliEngine(system);
}
