// Call numbers that need no model: talk share, monologue length, pace, questions asked.
// They are recomputed from the transcript on every update, so they cost no latency.
import type { Signals, Speaker } from '../shared/protocol.ts';

export interface Line {
  id: string;
  speaker: Speaker;
  text: string;
  at: number;
  /** Time spent actually talking in this line, without the trailing silence. */
  talkMs: number;
}

const QUESTION_START = /^(what|how|why|when|where|who|which|do|does|did|is|are|was|were|can|could|will|would|should|have|has|any)\b/i;

export const wordCount = (t: string): number => t.split(/\s+/).filter(Boolean).length;

export function questionCount(text: string): number {
  const marks = (text.match(/\?/g) || []).length;
  return marks || (QUESTION_START.test(text.trim()) ? 1 : 0);
}

/** Rep's uninterrupted talk time at the end of the transcript, plus the utterance in progress. */
export function monologueMs(lines: Line[], liveRepMs: number): number {
  let ms = liveRepMs;
  for (let i = lines.length - 1; i >= 0 && lines[i].speaker === 'rep'; i--) ms += lines[i].talkMs;
  return ms;
}

export function computeSignals(lines: Line[], liveRepMs: number, longestMonologueMs: number): Signals {
  let repTalkMs = 0;
  let prospectTalkMs = 0;
  let repQuestions = 0;
  let prospectQuestions = 0;
  for (const l of lines) {
    if (l.speaker === 'rep') { repTalkMs += l.talkMs; repQuestions += questionCount(l.text); }
    else { prospectTalkMs += l.talkMs; prospectQuestions += questionCount(l.text); }
  }
  // Pace over the rep's most recent minute of talking.
  let words = 0;
  let ms = 0;
  for (let i = lines.length - 1; i >= 0 && ms < 60000; i--) {
    if (lines[i].speaker !== 'rep') continue;
    words += wordCount(lines[i].text);
    ms += lines[i].talkMs;
  }
  const mono = monologueMs(lines, liveRepMs);
  return {
    repTalkMs: repTalkMs + liveRepMs,
    prospectTalkMs,
    monologueMs: mono,
    longestMonologueMs: Math.max(longestMonologueMs, mono),
    repWpm: ms >= 5000 ? Math.round(words / (ms / 60000)) : null,
    repQuestions,
    prospectQuestions,
  };
}
