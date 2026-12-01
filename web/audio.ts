// Audio in the browser. Each speaker has a chain: source -> 16 kHz downsampler (worklet) ->
// voice detector -> segments for the server. The source is a shared call tab (prospect), the
// microphone (rep), or the recorded demo call (both).
import type { DemoManifest, Speaker } from '../shared/protocol.ts';
import { Segmenter } from '../shared/vad.ts';
import type { VadEvent } from '../shared/vad.ts';

interface Chain {
  input: GainNode;
  node: AudioWorkletNode;
  segmenter: Segmenter;
  stream: MediaStream | null;
  source: MediaStreamAudioSourceNode | null;
}

export interface AudioEvents {
  onVad: (speaker: Speaker, e: VadEvent) => void;
  onSpeaking: (speaker: Speaker, on: boolean) => void;
  onSourceEnded: (speaker: Speaker) => void;
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

export class AudioPipeline {
  private events: AudioEvents;
  private ctx: AudioContext | null = null;
  private chains: Partial<Record<Speaker, Chain>> = {};
  private demoAbort: AbortController | null = null;

  constructor(events: AudioEvents) {
    this.events = events;
  }

  private async context(): Promise<AudioContext> {
    if (!this.ctx) {
      this.ctx = new AudioContext();
      await this.ctx.audioWorklet.addModule('/worklet.js');
    }
    await this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  private async chain(speaker: Speaker): Promise<Chain> {
    const existing = this.chains[speaker];
    if (existing) return existing;
    const ctx = await this.context();
    const input = ctx.createGain();
    const node = new AudioWorkletNode(ctx, 'downsampler');
    const sink = ctx.createGain();
    sink.gain.value = 0; // the worklet only runs while it leads to the output; this keeps it silent
    input.connect(node);
    node.connect(sink).connect(ctx.destination);
    const segmenter = new Segmenter((e) => this.events.onVad(speaker, e));
    let speaking = false;
    node.port.onmessage = (ev: MessageEvent<Float32Array>) => {
      segmenter.push(ev.data);
      if (segmenter.inSpeech !== speaking) {
        speaking = segmenter.inSpeech;
        this.events.onSpeaking(speaker, speaking);
      }
    };
    const chain: Chain = { input, node, segmenter, stream: null, source: null };
    this.chains[speaker] = chain;
    return chain;
  }

  private async attach(speaker: Speaker, stream: MediaStream): Promise<void> {
    const chain = await this.chain(speaker);
    chain.stream = stream;
    chain.source = this.ctx!.createMediaStreamSource(stream);
    chain.source.connect(chain.input);
    for (const t of stream.getTracks()) t.addEventListener('ended', () => { this.stopSource(speaker); this.events.onSourceEnded(speaker); });
  }

  /** The rep's own voice. */
  async startMic(): Promise<void> {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    await this.attach('rep', stream);
  }

  /** The other side of the call: the audio of the browser tab the meeting runs in. */
  async startTab(): Promise<void> {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      // Not in the TypeScript DOM types yet; Chrome uses them to offer tab audio and hide this tab.
      ...({ systemAudio: 'include', selfBrowserSurface: 'exclude' } as object),
    });
    for (const v of stream.getVideoTracks()) { v.stop(); stream.removeTrack(v); }
    if (!stream.getAudioTracks().length) {
      for (const t of stream.getTracks()) t.stop();
      throw new Error('No audio was shared. Choose the meeting tab and turn on "Also share tab audio".');
    }
    await this.attach('prospect', stream);
  }

  stopSource(speaker: Speaker): void {
    const chain = this.chains[speaker];
    if (!chain) return;
    chain.segmenter.flush();
    chain.source?.disconnect();
    chain.source = null;
    for (const t of chain.stream?.getTracks() ?? []) t.stop();
    chain.stream = null;
  }

  /**
   * Plays the recorded call through the same chains a live call uses, one line at a time.
   * Resolves true when it played to the end, false when it was stopped.
   */
  async playDemo(manifest: DemoManifest, opts: { muted: boolean }): Promise<boolean> {
    const ctx = await this.context();
    const abort = new AbortController();
    this.demoAbort = abort;
    const chains = { rep: await this.chain('rep'), prospect: await this.chain('prospect') };
    const buffers = await Promise.all(
      manifest.lines.map(async (l) => ctx.decodeAudioData(await (await fetch(`/demo/${l.file}`)).arrayBuffer())),
    );
    const monitor = ctx.createGain();
    monitor.gain.value = opts.muted ? 0 : 1;
    monitor.connect(ctx.destination);
    await sleep(600, abort.signal);
    for (let i = 0; i < manifest.lines.length && !abort.signal.aborted; i++) {
      const src = ctx.createBufferSource();
      src.buffer = buffers[i];
      src.connect(chains[manifest.lines[i].speaker].input);
      src.connect(monitor);
      const ended = new Promise<void>((resolve) => { src.onended = () => resolve(); });
      abort.signal.addEventListener('abort', () => { try { src.stop(); } catch { /* already stopped */ } }, { once: true });
      src.start();
      await ended;
      src.disconnect();
      await sleep(manifest.lines[i].gapAfterMs, abort.signal);
    }
    monitor.disconnect();
    return !abort.signal.aborted;
  }

  /** Stops everything and sends whatever was still being said. */
  stopAll(): void {
    this.demoAbort?.abort();
    this.demoAbort = null;
    for (const speaker of ['rep', 'prospect'] as const) this.stopSource(speaker);
    void this.ctx?.close();
    this.ctx = null;
    this.chains = {};
  }
}
