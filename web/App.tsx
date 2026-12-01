import { useCallback, useEffect, useReducer, useRef } from 'react';
import type { ClientMessage, DemoManifest, ServerMessage, Speaker } from '../shared/protocol.ts';
import { encodeSegment } from '../shared/vad.ts';
import type { VadEvent } from '../shared/vad.ts';
import { AudioPipeline } from './audio.ts';
import { CuePanel } from './components/CuePanel.tsx';
import { EmptyState } from './components/EmptyState.tsx';
import { Rail } from './components/Rail.tsx';
import { Review } from './components/Review.tsx';
import { TopBar } from './components/TopBar.tsx';
import { Transcript } from './components/Transcript.tsx';
import { initialState, reducer } from './state.ts';

const params = new URLSearchParams(location.search);
const MUTED = params.has('mute');

export function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const ws = useRef<WebSocket | null>(null);
  const audio = useRef<AudioPipeline | null>(null);

  const send = useCallback((data: ClientMessage | ArrayBuffer) => {
    const sock = ws.current;
    if (sock?.readyState !== WebSocket.OPEN) return;
    sock.send(data instanceof ArrayBuffer ? data : JSON.stringify(data));
  }, []);

  useEffect(() => {
    let closed = false;
    let retry: number | undefined;
    const connect = () => {
      const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
      sock.binaryType = 'arraybuffer';
      ws.current = sock;
      sock.onopen = () => dispatch({ type: 'conn', conn: 'open' });
      sock.onmessage = (ev) => dispatch({ type: 'server', m: JSON.parse(ev.data as string) as ServerMessage });
      sock.onclose = () => {
        if (closed) return;
        dispatch({ type: 'conn', conn: 'closed' });
        retry = window.setTimeout(connect, 1000);
      };
    };
    connect();
    return () => {
      closed = true;
      window.clearTimeout(retry);
      ws.current?.close();
    };
  }, []);

  const pipeline = useCallback((): AudioPipeline => {
    audio.current ??= new AudioPipeline({
      onVad: (speaker: Speaker, e: VadEvent) => {
        const id = `${speaker}-${e.id}`;
        if (e.type === 'resume') send({ type: 'resume', id });
        else send(encodeSegment({ id, speaker, kind: e.kind, endAgoMs: Math.round(e.endAgoMs), promote: e.promote, cont: e.cont }, e.pcm));
      },
      onSpeaking: (speaker, on) => dispatch({ type: 'speaking', speaker, on }),
      onSourceEnded: (speaker) => dispatch({ type: 'source', speaker, on: false }),
    });
    return audio.current;
  }, [send]);

  const endCall = useCallback(() => {
    audio.current?.stopAll();
    audio.current = null;
    dispatch({ type: 'end' });
    // Give the last utterance a moment to leave the voice detector before asking for the review.
    window.setTimeout(() => send({ type: 'end' }), 300);
  }, [send]);

  const startDemo = useCallback(async () => {
    let manifest: DemoManifest;
    try {
      const res = await fetch('/demo/manifest.json');
      if (!res.ok) throw new Error('missing');
      manifest = (await res.json()) as DemoManifest;
    } catch {
      dispatch({ type: 'note', note: 'The demo call audio has not been generated yet. Run "npm run demo:audio", then "npm run build".' });
      return;
    }
    send({ type: 'reset' });
    dispatch({ type: 'start', mode: 'demo' });
    dispatch({ type: 'source', speaker: 'rep', on: true });
    dispatch({ type: 'source', speaker: 'prospect', on: true });
    try {
      const finished = await pipeline().playDemo(manifest, { muted: MUTED });
      if (finished) endCall();
    } catch (e) {
      dispatch({ type: 'note', note: `Could not play the demo call: ${(e as Error).message}` });
    }
  }, [send, pipeline, endCall]);

  const startTab = useCallback(async () => {
    try {
      await pipeline().startTab();
      if (state.phase !== 'live') {
        send({ type: 'reset' });
        dispatch({ type: 'start', mode: 'live' });
      }
      dispatch({ type: 'source', speaker: 'prospect', on: true });
    } catch (e) {
      const err = e as Error;
      if (err.name !== 'NotAllowedError') dispatch({ type: 'note', note: err.message });
    }
  }, [pipeline, send, state.phase]);

  const toggleMic = useCallback(async () => {
    if (state.sources.rep) {
      audio.current?.stopSource('rep');
      dispatch({ type: 'source', speaker: 'rep', on: false });
      return;
    }
    try {
      await pipeline().startMic();
      dispatch({ type: 'source', speaker: 'rep', on: true });
    } catch (e) {
      dispatch({ type: 'note', note: `Could not open the microphone: ${(e as Error).message}` });
    }
  }, [pipeline, state.sources.rep]);

  const newCall = useCallback(() => {
    send({ type: 'reset' });
    dispatch({ type: 'new' });
  }, [send]);

  return (
    <div className="app">
      <TopBar state={state} onEnd={endCall} onNew={newCall} onToggleMic={toggleMic} />
      {state.note && (
        <div className="banner" role="status">
          <span>{state.note}</span>
          <button className="btn btn-ghost btn-sm" onClick={() => dispatch({ type: 'note', note: null })}>Dismiss</button>
        </div>
      )}
      <div className={`main ${state.phase === 'idle' ? 'solo' : ''}`}>
        <main className="stage">
          {state.phase === 'idle' && <EmptyState ready={state.conn === 'open'} onDemo={startDemo} onTab={startTab} />}
          {state.phase === 'live' && (
            <>
              <CuePanel state={state} onAsk={(text) => send({ type: 'ask', text })} />
              <Transcript lines={state.lines} />
            </>
          )}
          {state.phase === 'review' && <Review state={state} />}
        </main>
        {state.phase !== 'idle' && <Rail state={state} />}
      </div>
    </div>
  );
}
