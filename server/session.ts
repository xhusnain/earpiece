// One call. Audio segments come in, transcript lines, cues, instant cards and call numbers go out.
import type { WebSocket } from 'ws';
import type { ChecklistItem, ClientMessage, CueTimings, ServerMessage, Speaker } from '../shared/protocol.ts';
import type { SegmentHeader } from '../shared/vad.ts';
import { CFG } from './config.ts';
import type { Engine } from './llm.ts';
import { matchInstant } from './playbook.ts';
import type { Playbook } from './playbook.ts';
import { checklistPrompt, cuePrompt, summaryPrompt } from './prompts.ts';
import { computeSignals, monologueMs, questionCount, wordCount } from './signals.ts';
import type { Line } from './signals.ts';
import { log } from './stt.ts';
import type { Whisper } from './stt.ts';

interface Eager {
  state: 'pending' | 'done';
  text: string;
  speechEndAt: number;
  talkMs: number;
  /** The turn ended with nothing said after this segment: its transcript is the final one. */
  promote: boolean;
  /** Set with promote when the speaker kept talking: a piece of a longer turn, no cue yet. */
  cont: boolean;
}

interface ActiveCue {
  cid: number;
  forId: string | null;
  text: string;
  speculative: boolean;
  confirmed: boolean;
  running: boolean;
  abort: AbortController;
}

const norm = (t: string): string => t.toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface Deps {
  stt: Whisper;
  engine: () => Engine;
  playbook: () => Playbook;
}

let sessionSeq = 0;

export class Session {
  private ws: WebSocket;
  private deps: Deps;
  private sid = ++sessionSeq;
  private lines: Line[] = [];
  private startedAt = 0;
  private finalized = new Set<string>();
  private eager = new Map<string, Eager>();
  private pendingStt = 0;
  private liveRepMs = 0;
  private longestMonologueMs = 0;
  private cue: ActiveCue | null = null;
  private cueSeq = 0;
  private instantSeq = 0;
  private instantShownAt = new Map<string, number>();
  private monologueNudged = false;
  private talkNudgedAt = 0;
  private checklist: ChecklistItem[] = [];
  private checklistTimer: NodeJS.Timeout | null = null;
  private checklistRunning = false;
  private checklistDirty = false;
  private background = new AbortController();
  private closed = false;

  constructor(ws: WebSocket, deps: Deps) {
    this.ws = ws;
    this.deps = deps;
    this.resetChecklist();
    const pb = deps.playbook();
    this.send({ type: 'hello', engine: deps.engine().name, stt: deps.stt.name, seller: pb.seller, product: pb.product, checklist: this.checklist, monologueLimitMs: CFG.monologueLimitMs });
  }

  close(): void {
    this.closed = true;
    this.cue?.abort.abort();
    this.background.abort();
    if (this.checklistTimer) clearTimeout(this.checklistTimer);
  }

  private send(msg: ServerMessage): void {
    if (!this.closed && this.ws.readyState === 1) this.ws.send(JSON.stringify(msg));
  }

  private resetChecklist(): void {
    this.checklist = this.deps.playbook().checklist.map((c) => ({ ...c, evidence: null }));
  }

  // ---- audio in -------------------------------------------------------------------------------

  onSegment(h: SegmentHeader, pcm: Int16Array | null): void {
    const recvAt = Date.now();
    if (!this.startedAt) this.startedAt = recvAt;
    const speaker: Speaker = h.speaker === 'rep' ? 'rep' : 'prospect';
    const speechEndAt = recvAt - (h.endAgoMs || 0);
    const key = `${this.sid}:${h.id}`;

    if (h.kind === 'final' && h.promote) {
      const e = this.eager.get(h.id);
      if (!e) return;
      e.cont = !!h.cont;
      if (e.state === 'done') this.finalize(h.id, speaker, e.text, e.speechEndAt, e.talkMs, 0, e.cont);
      else e.promote = true;
      return;
    }
    if (!pcm || pcm.length < 1600) return;
    const audioMs = Math.round(pcm.length / 16);
    const talkMs = Math.max(300, audioMs - (h.endAgoMs || 0));

    if (h.kind === 'partial') {
      if (speaker === 'rep') this.updateLiveRep(audioMs);
      this.deps.stt.enqueue(key, 'partial', pcm, ({ text, sttMs }) => {
        if (!text || this.finalized.has(h.id)) return;
        this.send({ type: 'transcript', id: h.id, speaker, text, final: false, eager: false, t: this.clock(), sttMs, sinceSpeechEndMs: null });
        // A competitor or pricing word is enough to show its card while they are still talking.
        if (speaker === 'prospect') this.instantCards(h.id, text, null);
      });
      return;
    }

    if (h.kind === 'eager') {
      const e: Eager = { state: 'pending', text: '', speechEndAt, talkMs, promote: false, cont: false };
      this.eager.set(h.id, e);
      this.pendingStt++;
      this.deps.stt.enqueue(key, 'eager', pcm, ({ text, sttMs, dropped }) => {
        this.pendingStt--;
        if (dropped || this.eager.get(h.id) !== e) return; // they kept talking, or a newer segment replaced this one
        e.state = 'done';
        e.text = text;
        if (e.promote) {
          this.finalize(h.id, speaker, text, e.speechEndAt, e.talkMs, sttMs, e.cont);
          return;
        }
        if (!text) return;
        this.send({ type: 'transcript', id: h.id, speaker, text, final: false, eager: true, t: this.clock(), sttMs, sinceSpeechEndMs: Date.now() - e.speechEndAt });
        if (speaker === 'prospect') {
          this.instantCards(h.id, text, e.speechEndAt);
          // Start the cue now. If they keep talking it is cancelled; if the turn is over it is already on its way.
          if (this.cueWorthy(`${this.latestProspectTurn()} ${text}`)) this.startCue({ forId: h.id, text, speculative: true, speechEndAt: e.speechEndAt });
        }
      });
      return;
    }

    this.eager.delete(h.id);
    this.pendingStt++;
    this.deps.stt.enqueue(key, 'final', pcm, ({ text, sttMs, dropped }) => {
      this.pendingStt--;
      if (!dropped) this.finalize(h.id, speaker, text, speechEndAt, talkMs, sttMs, !!h.cont);
    });
  }

  onMessage(m: ClientMessage): void {
    if (m.type === 'resume') {
      this.eager.delete(m.id);
      const c = this.cue;
      if (c && c.forId === m.id && c.speculative && !c.confirmed) this.cancelCue();
    } else if (m.type === 'ask') {
      const text = String(m.text || '').trim().slice(0, 500);
      this.startCue({ forId: null, text: this.latestProspectTurn(), speculative: false, speechEndAt: null, manual: text || undefined });
    } else if (m.type === 'end') {
      void this.summarize();
    } else if (m.type === 'reset') {
      this.reset();
    }
  }

  private clock(): number {
    return this.startedAt ? Date.now() - this.startedAt : 0;
  }

  private reset(): void {
    this.cue?.abort.abort();
    this.background.abort();
    this.background = new AbortController();
    if (this.checklistTimer) clearTimeout(this.checklistTimer);
    this.lines = [];
    this.startedAt = 0;
    this.finalized.clear();
    this.eager.clear();
    this.liveRepMs = 0;
    this.longestMonologueMs = 0;
    this.cue = null;
    this.instantShownAt.clear();
    this.monologueNudged = false;
    this.talkNudgedAt = 0;
    this.checklistRunning = false;
    this.checklistDirty = false;
    this.resetChecklist();
    this.send({ type: 'reset' });
    this.send({ type: 'checklist', items: this.checklist });
  }

  // ---- transcript -----------------------------------------------------------------------------

  private finalize(id: string, speaker: Speaker, text: string, speechEndAt: number, talkMs: number, sttMs: number, cont: boolean): void {
    if (this.finalized.has(id)) return;
    this.finalized.add(id);
    this.eager.delete(id);
    if (speaker === 'rep') this.liveRepMs = 0;
    if (!text) {
      this.send({ type: 'transcript_drop', id });
      if (this.cue?.forId === id) this.cancelCue();
      return;
    }
    const now = Date.now();
    this.lines.push({ id, speaker, text, at: now, talkMs });
    log(`[${speaker}] ${text}  (${now - speechEndAt} ms after speech end)`);
    this.send({ type: 'transcript', id, speaker, text, final: true, eager: false, t: this.clock(), sttMs, sinceSpeechEndMs: now - speechEndAt });

    if (speaker === 'prospect') {
      this.monologueNudged = false;
      this.instantCards(id, text, speechEndAt);
      const c = this.cue;
      if (cont) {
        // They are still talking. Keep the line, wait for the end of the turn before coaching.
        if (c && c.forId === id && c.speculative) this.cancelCue();
      } else if (c && c.forId === id && c.speculative && norm(c.text) === norm(text)) {
        c.confirmed = true;
        this.send({ type: 'cue_confirm', cid: c.cid });
      } else if (this.cueWorthy(this.latestProspectTurn())) {
        this.startCue({ forId: id, text, speculative: false, speechEndAt });
      }
    }
    this.sendSignals();
    this.nudges();
    this.scheduleChecklist();
  }

  private updateLiveRep(audioMs: number): void {
    this.liveRepMs = audioMs;
    this.sendSignals();
    this.nudges();
  }

  private sendSignals(): void {
    const signals = computeSignals(this.lines, this.liveRepMs, this.longestMonologueMs);
    this.longestMonologueMs = signals.longestMonologueMs;
    this.send({ type: 'signals', signals });
  }

  private transcriptText(sinceMs?: number): string {
    const since = sinceMs ? Date.now() - sinceMs : 0;
    // A long turn arrives in pieces; the model should read it as the one turn it was.
    let rows: string[] = [];
    let last: Speaker | null = null;
    for (const l of this.lines) {
      if (l.at < since) continue;
      if (l.speaker === last) rows[rows.length - 1] += ` ${l.text}`;
      else rows.push(`${l.speaker === 'rep' ? 'Rep' : 'Prospect'}: ${l.text}`);
      last = l.speaker;
    }
    while (rows.join('\n').length > 8000 && rows.length > 1) rows = rows.slice(1);
    return rows.join('\n');
  }

  /** Everything the prospect has said since the rep last spoke. */
  private latestProspectTurn(): string {
    const out: string[] = [];
    for (let i = this.lines.length - 1; i >= 0 && this.lines[i].speaker === 'prospect'; i--) out.unshift(this.lines[i].text);
    return out.join(' ');
  }

  // ---- instant cards and nudges (no model) ----------------------------------------------------

  private instantCards(forId: string, text: string, speechEndAt: number | null): void {
    const now = Date.now();
    for (const rule of matchInstant(this.deps.playbook(), text)) {
      if (now - (this.instantShownAt.get(rule.key) ?? 0) < 60000) continue;
      this.instantShownAt.set(rule.key, now);
      this.send({ type: 'instant', iid: ++this.instantSeq, kind: rule.kind, title: rule.title, points: rule.points, forId, sinceSpeechEndMs: speechEndAt === null ? null : now - speechEndAt });
    }
  }

  private nudges(): void {
    const mono = monologueMs(this.lines, this.liveRepMs);
    if (mono >= CFG.monologueLimitMs && !this.monologueNudged) {
      this.monologueNudged = true;
      this.send({ type: 'instant', iid: ++this.instantSeq, kind: 'nudge', title: 'Long monologue', points: [`You have talked for ${Math.round(mono / 1000)} seconds without a pause.`, 'Stop and ask a question.'], forId: null, sinceSpeechEndMs: null });
    }
    const s = computeSignals(this.lines, this.liveRepMs, this.longestMonologueMs);
    const total = s.repTalkMs + s.prospectTalkMs;
    const share = total ? s.repTalkMs / total : 0;
    const now = Date.now();
    // One nudge at a time: a long monologue already says "stop talking".
    if (total >= 60000 && share >= CFG.talkShareLimit && now - this.talkNudgedAt > 90000 && !this.liveRepMs && !this.monologueNudged) {
      this.talkNudgedAt = now;
      this.send({ type: 'instant', iid: ++this.instantSeq, kind: 'nudge', title: 'Talk share', points: [`You are doing ${Math.round(share * 100)}% of the talking.`, 'Ask an open question and let them answer.'], forId: null, sinceSpeechEndMs: null });
    }
  }

  // ---- cues (model) ---------------------------------------------------------------------------

  private cueWorthy(text: string): boolean {
    return questionCount(text) > 0 || wordCount(text) >= 4;
  }

  private cancelCue(): void {
    const c = this.cue;
    if (!c) return;
    this.cue = null;
    c.abort.abort();
    this.send({ type: 'cue_end', cid: c.cid, outcome: 'cancelled' });
  }

  private startCue(o: { forId: string | null; text: string; speculative: boolean; speechEndAt: number | null; manual?: string }): void {
    if (this.cue?.running) this.cancelCue();
    const cid = ++this.cueSeq;
    const cue: ActiveCue = { cid, forId: o.forId, text: o.text, speculative: o.speculative, confirmed: !o.speculative, running: true, abort: new AbortController() };
    this.cue = cue;
    // A speculative cue is asked for before its line is in the transcript, so add the line here.
    let transcript = this.transcriptText(CFG.contextMs);
    let latest = this.latestProspectTurn();
    if (o.speculative) {
      transcript += `${transcript ? '\n' : ''}Prospect: ${o.text}`;
      latest = `${latest} ${o.text}`.trim();
    }
    const startedAt = Date.now();
    let firstAt = 0;
    this.send({ type: 'cue_start', cid, forId: o.forId, speculative: o.speculative, quote: o.manual || o.text });
    const timings = (): CueTimings => {
      const end = Date.now();
      return {
        ttftMs: firstAt ? firstAt - startedAt : null,
        totalMs: end - startedAt,
        sinceSpeechEndFirstMs: firstAt && o.speechEndAt ? firstAt - o.speechEndAt : null,
        sinceSpeechEndFullMs: o.speechEndAt ? end - o.speechEndAt : null,
      };
    };
    this.deps.engine().ask(cuePrompt(transcript, latest, o.manual), (delta) => {
      if (cue.abort.signal.aborted) return;
      if (!firstAt) {
        firstAt = Date.now();
        this.send({ type: 'cue_first', cid, ttftMs: firstAt - startedAt, sinceSpeechEndMs: o.speechEndAt ? firstAt - o.speechEndAt : null });
      }
      this.send({ type: 'cue_delta', cid, text: delta });
    }, cue.abort.signal).then(
      () => {
        cue.running = false;
        if (cue.abort.signal.aborted) return;
        const t = timings();
        log(`cue #${cid}${o.speculative ? ' (speculative)' : ''}: first word ${t.ttftMs} ms after ask, ${t.sinceSpeechEndFirstMs} ms after speech end`);
        this.send({ type: 'cue_end', cid, outcome: 'done', timings: t });
      },
      (e: Error) => {
        cue.running = false;
        if (cue.abort.signal.aborted) return;
        log('cue error', e.message);
        this.send({ type: 'cue_end', cid, outcome: 'error', error: e.message });
      },
    );
  }

  // ---- discovery checklist (model, in the background) -----------------------------------------

  private scheduleChecklist(): void {
    if (this.lines.length < 2) return;
    if (this.checklistTimer) clearTimeout(this.checklistTimer);
    this.checklistTimer = setTimeout(() => void this.runChecklist(), 1200);
  }

  private async runChecklist(): Promise<void> {
    if (this.checklistRunning) { this.checklistDirty = true; return; }
    this.checklistRunning = true;
    this.checklistDirty = false;
    const signal = this.background.signal;
    let out = '';
    try {
      await this.deps.engine().ask(checklistPrompt(this.transcriptText(), this.deps.playbook().checklist), (d) => { out += d; }, signal, 500);
      const json = out.match(/\{[\s\S]*\}/);
      if (json && !signal.aborted) {
        const found = JSON.parse(json[0]) as Record<string, unknown>;
        // Once an item is established it stays established: a later pass must not un-tick it.
        this.checklist = this.checklist.map((c) => {
          const v = found[c.key];
          return typeof v === 'string' && v.trim() ? { ...c, evidence: v.trim() } : c;
        });
        this.send({ type: 'checklist', items: this.checklist });
      }
    } catch (e) {
      if (!signal.aborted) log('checklist error', (e as Error).message);
    } finally {
      if (!signal.aborted) {
        this.checklistRunning = false;
        if (this.checklistDirty) this.scheduleChecklist();
      }
    }
  }

  // ---- post-call summary ----------------------------------------------------------------------

  private async summarize(): Promise<void> {
    if (this.cue?.running) this.cancelCue();
    // The last utterance may still be in the speech-to-text queue.
    for (let i = 0; i < 40 && this.pendingStt > 0; i++) await sleep(100);
    if (this.lines.length < 2) {
      this.send({ type: 'summary_end', error: 'Not enough was said to review.' });
      return;
    }
    const s = computeSignals(this.lines, 0, this.longestMonologueMs);
    const total = s.repTalkMs + s.prospectTalkMs || 1;
    const stats = `rep talked ${Math.round((s.repTalkMs / total) * 100)}% of the time; longest rep monologue ${Math.round(s.longestMonologueMs / 1000)} s; rep asked ${s.repQuestions} questions; discovery items established: ${this.checklist.filter((c) => c.evidence).map((c) => c.label).join(', ') || 'none'}; not established: ${this.checklist.filter((c) => !c.evidence).map((c) => c.label).join(', ') || 'none'}.`;
    this.send({ type: 'summary_start' });
    try {
      await this.deps.engine().ask(summaryPrompt(this.transcriptText(), stats), (d) => this.send({ type: 'summary_delta', text: d }), this.background.signal, 900);
      this.send({ type: 'summary_end' });
    } catch (e) {
      if (!this.background.signal.aborted) this.send({ type: 'summary_end', error: (e as Error).message });
    }
  }
}
