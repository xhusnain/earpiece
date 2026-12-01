import type { ChecklistItem, CueKind, ServerMessage, Signals, Speaker } from '../shared/protocol.ts';

export interface Line {
  id: string;
  speaker: Speaker;
  text: string;
  final: boolean;
  /** Seconds after the speaker stopped that the full line was on screen. */
  afterMs: number | null;
}

export interface Cue {
  cid: number;
  quote: string;
  text: string;
  status: 'thinking' | 'streaming' | 'done' | 'cancelled' | 'error';
  firstWordMs: number | null;
  error?: string;
}

export interface ParsedCue {
  pass: boolean;
  label: string;
  kind: CueKind | null;
  say: string;
  points: string[];
  ask: string;
}

export interface Instant {
  iid: number;
  kind: 'battlecard' | 'objection' | 'nudge';
  title: string;
  points: string[];
  sinceSpeechEndMs: number | null;
  at: number;
}

export interface State {
  conn: 'connecting' | 'open' | 'closed';
  engine: string;
  stt: string;
  seller: string;
  monologueLimitMs: number;
  phase: 'idle' | 'live' | 'review';
  mode: 'demo' | 'live' | null;
  startedAt: number | null;
  endedAt: number | null;
  speaking: Record<Speaker, boolean>;
  sources: Record<Speaker, boolean>;
  lines: Line[];
  cues: Cue[];
  instants: Instant[];
  signals: Signals | null;
  checklist: ChecklistItem[];
  latency: { transcript: number[]; cueFirst: number[]; instant: number[]; instantEarly: number };
  summary: { status: 'idle' | 'writing' | 'done' | 'error'; text: string; error?: string };
  note: string | null;
}

export const initialState: State = {
  conn: 'connecting',
  engine: '',
  stt: '',
  seller: '',
  monologueLimitMs: 25000,
  phase: 'idle',
  mode: null,
  startedAt: null,
  endedAt: null,
  speaking: { rep: false, prospect: false },
  sources: { rep: false, prospect: false },
  lines: [],
  cues: [],
  instants: [],
  signals: null,
  checklist: [],
  latency: { transcript: [], cueFirst: [], instant: [], instantEarly: 0 },
  summary: { status: 'idle', text: '' },
  note: null,
};

export type Action =
  | { type: 'conn'; conn: State['conn'] }
  | { type: 'server'; m: ServerMessage }
  | { type: 'start'; mode: 'demo' | 'live' }
  | { type: 'end' }
  | { type: 'new' }
  | { type: 'speaking'; speaker: Speaker; on: boolean }
  | { type: 'source'; speaker: Speaker; on: boolean }
  | { type: 'note'; note: string | null };

const KINDS: CueKind[] = ['objection', 'question', 'signal', 'risk', 'discovery'];

/** Reads a cue as it streams in. Lines that have not fully arrived yet are simply not matched. */
export function parseCue(text: string): ParsedCue {
  const out: ParsedCue = { pass: false, label: '', kind: null, say: '', points: [], ask: '' };
  const trimmed = text.trim();
  if (/^PASS\b/i.test(trimmed) || (trimmed.length > 0 && 'PASS'.startsWith(trimmed.toUpperCase()))) {
    out.pass = true;
    return out;
  }
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^LABEL:\s*(.*)$/i))) out.label = m[1].replace(/^"|"$/g, '');
    else if ((m = line.match(/^KIND:\s*(\w+)/i))) out.kind = KINDS.find((k) => k === m![1].toLowerCase()) ?? null;
    else if ((m = line.match(/^SAY:\s*(.*)$/i))) out.say = m[1];
    else if ((m = line.match(/^ASK:\s*(.*)$/i))) out.ask = m[1];
    else if ((m = line.match(/^[-•*]\s+(.*)$/))) out.points.push(m[1]);
  }
  return out;
}

/** The cue on screen: the newest one that has something to say and was not withdrawn. */
export function shownCue(cues: Cue[]): { cue: Cue; parsed: ParsedCue } | null {
  for (let i = cues.length - 1; i >= 0; i--) {
    const cue = cues[i];
    if (cue.status === 'cancelled' || cue.status === 'error') continue;
    const parsed = parseCue(cue.text);
    if (!parsed.pass && parsed.say) return { cue, parsed };
  }
  return null;
}

export function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const v = [...xs].sort((a, b) => a - b);
  return v[Math.floor((v.length - 1) / 2)];
}

function patchCue(cues: Cue[], cid: number, patch: (c: Cue) => Cue): Cue[] {
  return cues.map((c) => (c.cid === cid ? patch(c) : c));
}

function onServer(s: State, m: ServerMessage): State {
  switch (m.type) {
    case 'hello':
      return { ...s, engine: m.engine, stt: m.stt, seller: m.seller, checklist: m.checklist, monologueLimitMs: m.monologueLimitMs };
    case 'transcript': {
      const prev = s.lines.find((l) => l.id === m.id);
      // The first time the whole line is on screen is what the person waiting for it experiences.
      const complete = m.final || m.eager;
      const afterMs = prev?.afterMs ?? (complete ? m.sinceSpeechEndMs : null);
      const line: Line = { id: m.id, speaker: m.speaker, text: m.text, final: m.final, afterMs };
      const lines = prev ? s.lines.map((l) => (l.id === m.id ? line : l)) : [...s.lines, line];
      const first = prev?.afterMs == null && afterMs != null;
      return { ...s, lines, latency: first ? { ...s.latency, transcript: [...s.latency.transcript, afterMs] } : s.latency };
    }
    case 'transcript_drop':
      return { ...s, lines: s.lines.filter((l) => l.id !== m.id) };
    case 'cue_start':
      return { ...s, cues: [...s.cues, { cid: m.cid, quote: m.quote, text: '', status: 'thinking', firstWordMs: null }] };
    case 'cue_first':
      return { ...s, cues: patchCue(s.cues, m.cid, (c) => ({ ...c, status: 'streaming', firstWordMs: m.sinceSpeechEndMs })) };
    case 'cue_delta':
      return { ...s, cues: patchCue(s.cues, m.cid, (c) => ({ ...c, text: c.text + m.text })) };
    case 'cue_confirm':
      return s;
    case 'cue_end': {
      const cue = s.cues.find((c) => c.cid === m.cid);
      if (!cue) return s;
      const status = m.outcome === 'done' ? 'done' : m.outcome;
      const first = m.timings?.sinceSpeechEndFirstMs;
      const counts = m.outcome === 'done' && first != null && !parseCue(cue.text).pass;
      return {
        ...s,
        cues: patchCue(s.cues, m.cid, (c) => ({ ...c, status, error: m.error })),
        latency: counts ? { ...s.latency, cueFirst: [...s.latency.cueFirst, first] } : s.latency,
      };
    }
    case 'instant': {
      const instant: Instant = { iid: m.iid, kind: m.kind, title: m.title, points: m.points, sinceSpeechEndMs: m.sinceSpeechEndMs, at: Date.now() };
      let latency = s.latency;
      if (m.kind !== 'nudge') {
        latency = m.sinceSpeechEndMs === null
          ? { ...latency, instantEarly: latency.instantEarly + 1 }
          : { ...latency, instant: [...latency.instant, m.sinceSpeechEndMs] };
      }
      return { ...s, instants: [...s.instants, instant], latency };
    }
    case 'signals':
      return { ...s, signals: m.signals };
    case 'checklist':
      return { ...s, checklist: m.items };
    case 'summary_start':
      return { ...s, summary: { status: 'writing', text: '' } };
    case 'summary_delta':
      return { ...s, summary: { ...s.summary, text: s.summary.text + m.text } };
    case 'summary_end':
      return { ...s, summary: m.error ? { status: 'error', text: s.summary.text, error: m.error } : { ...s.summary, status: 'done' } };
    case 'reset':
      return { ...s, lines: [], cues: [], instants: [], signals: null, latency: initialState.latency, summary: initialState.summary };
    case 'status':
      return { ...s, note: m.note };
  }
}

export function reducer(s: State, a: Action): State {
  switch (a.type) {
    case 'conn':
      return { ...s, conn: a.conn };
    case 'server':
      return onServer(s, a.m);
    case 'start':
      return { ...s, phase: 'live', mode: a.mode, startedAt: Date.now(), endedAt: null, note: null };
    case 'end':
      return { ...s, phase: 'review', endedAt: Date.now(), speaking: { rep: false, prospect: false }, sources: { rep: false, prospect: false }, summary: { status: 'writing', text: '' } };
    case 'new':
      return { ...s, phase: 'idle', mode: null, startedAt: null, endedAt: null, note: null };
    case 'speaking':
      return s.speaking[a.speaker] === a.on ? s : { ...s, speaking: { ...s.speaking, [a.speaker]: a.on } };
    case 'source':
      return { ...s, sources: { ...s.sources, [a.speaker]: a.on } };
    case 'note':
      return { ...s, note: a.note };
  }
}
