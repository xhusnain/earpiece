import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function loadDotEnv(file: string): void {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
loadDotEnv(path.join(ROOT, '.env'));

const env = process.env;
const num = (v: string | undefined, d: number): number => (v === undefined || v === '' ? d : Number(v));
const whisperDir = path.join(os.homedir(), '.local/share/whisper');

export const CFG = {
  port: num(env.PORT, 4780),

  whisperPort: num(env.WHISPER_PORT, 4781),
  whisperBin: env.WHISPER_BIN || '/opt/homebrew/bin/whisper-server',
  whisperModels: [env.WHISPER_MODEL, path.join(whisperDir, 'ggml-large-v3-turbo-q5_0.bin'), path.join(whisperDir, 'ggml-small-q5_1.bin')].filter(
    (p): p is string => !!p,
  ),
  whisperLang: env.WHISPER_LANG || 'en',
  whisperThreads: String(num(env.WHISPER_THREADS, 8)),

  /** "api" needs ANTHROPIC_API_KEY. "cli" uses a pool of warm `claude` processes and needs no key. */
  provider: (env.PROVIDER || (env.ANTHROPIC_API_KEY ? 'api' : 'cli')).toLowerCase(),
  apiModel: env.ANTHROPIC_MODEL || 'claude-haiku-5-5',
  claudeBin: env.CLAUDE_BIN || 'claude',
  cliModel: env.CLI_MODEL || 'haiku',
  cliPool: num(env.CLI_POOL, 3),
  cliMaxTurns: num(env.CLI_MAX_TURNS, 6),

  /** How much of the call the model sees for a live cue. */
  contextMs: 4 * 60 * 1000,
  monologueLimitMs: num(env.MONOLOGUE_LIMIT_MS, 25000),
  talkShareLimit: num(env.TALK_SHARE_LIMIT, 0.65),
};
