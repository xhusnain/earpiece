// Messages between the browser and the server. Audio segments travel as binary frames
// (see encodeSegment in vad.ts); everything else is JSON in these shapes.

export type Speaker = 'rep' | 'prospect';

export type CueKind = 'objection' | 'question' | 'signal' | 'risk' | 'discovery';

export interface ChecklistItem {
  key: string;
  label: string;
  hint: string;
  evidence: string | null;
}

export interface Signals {
  repTalkMs: number;
  prospectTalkMs: number;
  /** Rep's current uninterrupted talk time, including the utterance in progress. */
  monologueMs: number;
  longestMonologueMs: number;
  repWpm: number | null;
  repQuestions: number;
  prospectQuestions: number;
}

export interface CueTimings {
  ttftMs: number | null;
  totalMs: number;
  /** Speech end to first cue word. Null for cues that were asked for by hand. */
  sinceSpeechEndFirstMs: number | null;
  sinceSpeechEndFullMs: number | null;
}

export type ServerMessage =
  | { type: 'hello'; engine: string; stt: string; seller: string; product: string; checklist: ChecklistItem[]; monologueLimitMs: number }
  | { type: 'transcript'; id: string; speaker: Speaker; text: string; final: boolean; eager: boolean; t: number; sttMs: number; sinceSpeechEndMs: number | null }
  | { type: 'transcript_drop'; id: string }
  | { type: 'cue_start'; cid: number; forId: string | null; speculative: boolean; quote: string }
  | { type: 'cue_first'; cid: number; ttftMs: number; sinceSpeechEndMs: number | null }
  | { type: 'cue_delta'; cid: number; text: string }
  | { type: 'cue_confirm'; cid: number }
  | { type: 'cue_end'; cid: number; outcome: 'done' | 'cancelled' | 'error'; timings?: CueTimings; error?: string }
  | { type: 'instant'; iid: number; kind: 'battlecard' | 'objection' | 'nudge'; title: string; points: string[]; forId: string | null; sinceSpeechEndMs: number | null }
  | { type: 'signals'; signals: Signals }
  | { type: 'checklist'; items: ChecklistItem[] }
  | { type: 'summary_start' }
  | { type: 'summary_delta'; text: string }
  | { type: 'summary_end'; error?: string }
  | { type: 'reset' }
  | { type: 'status'; note: string };

export type ClientMessage =
  | { type: 'resume'; id: string }
  | { type: 'ask'; text?: string }
  | { type: 'end' }
  | { type: 'reset' };

export interface DemoLine {
  speaker: Speaker;
  text: string;
  file: string;
  durationMs: number;
  gapAfterMs: number;
}

export interface DemoManifest {
  title: string;
  lines: DemoLine[];
}
