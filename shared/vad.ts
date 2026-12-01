// Voice activity detection and utterance segmentation. Runs in the browser and in the benchmark,
// so both measure the same path.
//
// Three kinds of segment leave here:
//   partial  the utterance so far, sent while the person is still talking (live transcript)
//   eager    the utterance so far, sent after a short pause (eagerMs). The server transcribes it
//            and starts a coaching cue speculatively, before we are sure the turn is over.
//   final    the turn is over (silenceMs of silence). If nothing was said since the eager segment,
//            the final carries no audio and just promotes the eager result: no second STT pass.
// If speech resumes after an eager segment, a resume event cancels the speculation.
//
// Long speech is cut into pieces so the transcript keeps moving. A piece ends at a natural pause
// once it is longer than softMaxMs, never in the middle of a word unless it reaches maxMs. Those
// finals are marked `cont`: the speaker is still talking, so it is not yet time for a cue.

export const SAMPLE_RATE = 16000;
export const FRAME = 320;

export type SegmentKind = 'partial' | 'eager' | 'final';

export interface SegmentEvent {
  type: 'segment';
  id: string;
  kind: SegmentKind;
  pcm: Int16Array | null;
  endAgoMs: number;
  promote: boolean;
  /** The speaker is still talking; this is one piece of a longer turn. */
  cont: boolean;
}

export interface ResumeEvent {
  type: 'resume';
  id: string;
}

export type VadEvent = SegmentEvent | ResumeEvent;

export interface VadOptions {
  silenceMs?: number;
  eagerMs?: number;
  softMaxMs?: number;
  cutPauseMs?: number;
  maxMs?: number;
  partialMs?: number;
  minSpeechMs?: number;
  preRollMs?: number;
  minThreshold?: number;
}

export class Segmenter {
  level = 0;
  inSpeech = false;

  private onEvent: (e: VadEvent) => void;
  private silenceMs: number;
  private eagerMs: number;
  private softMaxMs: number;
  private cutPauseMs: number;
  private maxMs: number;
  private partialMs: number;
  private minSpeechMs: number;
  private preRollMs: number;
  private minThreshold: number;
  private noise = 0.003;
  private pre: Float32Array[] = [];
  private frames: Float32Array[] = [];
  private voicedMs = 0;
  private silentMs = 0;
  private pauseMs = 0;
  private voicedRun = 0;
  private sinceLastPartial = 0;
  private eagerSent = false;
  private seq = 0;
  private id = '';

  constructor(onEvent: (e: VadEvent) => void, opts: VadOptions = {}) {
    this.onEvent = onEvent;
    this.silenceMs = opts.silenceMs ?? 600;
    this.eagerMs = opts.eagerMs ?? 280;
    this.softMaxMs = opts.softMaxMs ?? 8000;
    this.cutPauseMs = opts.cutPauseMs ?? 140;
    this.maxMs = opts.maxMs ?? 14000;
    this.partialMs = opts.partialMs ?? 1500;
    this.minSpeechMs = opts.minSpeechMs ?? 250;
    this.preRollMs = opts.preRollMs ?? 240;
    this.minThreshold = opts.minThreshold ?? 0.008;
  }

  push(frame: Float32Array): void {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
    const rms = Math.sqrt(sum / frame.length);
    this.level = rms;
    const ms = (frame.length / SAMPLE_RATE) * 1000;
    const voiced = rms > Math.max(this.minThreshold, this.noise * 3.5);

    if (!this.inSpeech) {
      if (!voiced) this.noise = this.noise * 0.995 + Math.min(rms, 0.05) * 0.005;
      this.pre.push(frame);
      const maxPre = Math.ceil(this.preRollMs / ms);
      while (this.pre.length > maxPre) this.pre.shift();
      if (voiced) this.begin(this.pre.slice(), ms);
      return;
    }

    this.frames.push(frame);
    this.sinceLastPartial += ms;
    if (voiced) {
      if (this.voicedRun === 0) this.pauseMs = this.silentMs;
      this.voicedMs += ms;
      this.silentMs = 0;
      this.voicedRun++;
      // Two voiced frames in a row: a click does not count as the person talking again.
      if (this.voicedRun === 2) {
        const long = (this.frames.length - 2) * ms >= this.softMaxMs;
        if (long && (this.eagerSent || this.pauseMs >= this.cutPauseMs)) {
          this.cutAtPause(ms);
          return;
        }
        if (this.eagerSent) {
          this.eagerSent = false;
          this.onEvent({ type: 'resume', id: this.id });
        }
      }
    } else {
      this.silentMs += ms;
      this.voicedRun = 0;
    }

    if (this.silentMs >= this.silenceMs) {
      this.finish(this.silentMs);
      return;
    }
    if (this.frames.length * ms >= this.maxMs) {
      // No pause to cut at: cut here anyway.
      this.emit('final', this.silentMs, false, true);
      this.begin([], 0);
      return;
    }
    const enough = this.voicedMs >= this.minSpeechMs;
    if (!this.eagerSent && enough && this.silentMs >= this.eagerMs) {
      this.eagerSent = true;
      this.emit('eager', this.silentMs, false, false);
    } else if (enough && this.silentMs === 0 && this.sinceLastPartial >= this.partialMs) {
      this.sinceLastPartial = 0;
      this.emit('partial', 0, false, false);
    }
  }

  /** End the current utterance now (the source was stopped). */
  flush(): void {
    if (this.inSpeech) this.finish(this.silentMs);
  }

  /**
   * They paused and are talking again, and this piece is already long: end it at the pause and
   * carry the two frames of new speech into the next piece. If the pause was long enough for an
   * eager segment, that segment already holds this exact audio, so the final just promotes it.
   */
  private cutAtPause(ms: number): void {
    const tail = this.frames.splice(-2);
    this.emit('final', this.pauseMs + 2 * ms, this.eagerSent, true);
    this.begin(tail, 2 * ms);
    this.voicedRun = 2;
  }

  private begin(frames: Float32Array[], voicedMs: number): void {
    this.inSpeech = true;
    this.id = `${Date.now().toString(36)}-${++this.seq}`;
    this.frames = frames;
    this.pre = [];
    this.voicedMs = voicedMs;
    this.silentMs = 0;
    this.voicedRun = voicedMs > 0 ? 1 : 0;
    this.sinceLastPartial = 0;
    this.eagerSent = false;
  }

  private finish(endAgoMs: number): void {
    if (this.voicedMs >= this.minSpeechMs) this.emit('final', endAgoMs, this.eagerSent, false);
    this.inSpeech = false;
    this.frames = [];
    this.pre = [];
    this.voicedMs = 0;
    this.silentMs = 0;
    this.eagerSent = false;
  }

  private emit(kind: SegmentKind, endAgoMs: number, promote: boolean, cont: boolean): void {
    this.onEvent({ type: 'segment', id: this.id, kind, pcm: promote ? null : this.concat(), endAgoMs, promote, cont });
  }

  private concat(): Int16Array {
    let n = 0;
    for (const f of this.frames) n += f.length;
    const out = new Int16Array(n);
    let o = 0;
    for (const f of this.frames) {
      for (let i = 0; i < f.length; i++) {
        const s = Math.max(-1, Math.min(1, f[i]));
        out[o++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      }
    }
    return out;
  }
}

export interface SegmentHeader {
  id: string;
  speaker: 'rep' | 'prospect';
  kind: SegmentKind;
  endAgoMs: number;
  promote: boolean;
  cont: boolean;
}

/** Wire format for one segment: [u32 header length][header JSON][16-bit PCM, 16 kHz mono]. */
export function encodeSegment(header: SegmentHeader, pcm: Int16Array | null): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify(header));
  const buf = new ArrayBuffer(4 + json.length + (pcm ? pcm.byteLength : 0));
  new DataView(buf).setUint32(0, json.length, true);
  new Uint8Array(buf, 4, json.length).set(json);
  if (pcm) new Uint8Array(buf, 4 + json.length).set(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  return buf;
}
