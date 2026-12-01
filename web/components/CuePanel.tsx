import { useEffect, useState } from 'react';
import type { CueKind } from '../../shared/protocol.ts';
import { parseCue, shownCue } from '../state.ts';
import type { Instant, State } from '../state.ts';

const KIND_DOT: Record<CueKind, string> = {
  objection: 'dot-warning',
  risk: 'dot-danger',
  signal: 'dot-success',
  question: 'dot-info',
  discovery: 'dot-info',
};

const INSTANT_LABEL: Record<Instant['kind'], string> = { battlecard: 'Battlecard', objection: 'Objection', nudge: 'Heads up' };
const INSTANT_TTL_MS = 30000;

export const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

function instantTiming(i: Instant): string {
  if (i.kind === 'nudge') return '';
  if (i.sinceSpeechEndMs === null) return 'shown while they were still talking';
  return `${seconds(i.sinceSpeechEndMs)} after they stopped`;
}

/** The newest instant cards, dropped from view once they are stale. */
function useFreshInstants(instants: Instant[]): Instant[] {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);
  return instants.filter((i) => now - i.at < INSTANT_TTL_MS).slice(-2);
}

interface Props {
  state: State;
  onAsk: (text: string) => void;
}

export function CuePanel({ state, onAsk }: Props) {
  const [question, setQuestion] = useState('');
  const shown = shownCue(state.cues);
  const instants = useFreshInstants(state.instants);
  const last = state.cues.at(-1);
  // A newer cue is on its way while the previous one is still on screen.
  const thinking = !!last && (last.status === 'thinking' || last.status === 'streaming') && last.cid !== shown?.cue.cid && !parseCue(last.text).pass;
  const failed = last?.status === 'error' ? last.error : null;

  return (
    <section className="cue" aria-live="polite">
      <div className="cue-main">
        <div className="cue-head">
          {shown ? (
            <>
              <i className={`dot ${shown.parsed.kind ? KIND_DOT[shown.parsed.kind] : 'dot-info'}`} />
              <span className="cue-label">{shown.parsed.label || 'Say next'}</span>
              {shown.cue.firstWordMs != null && <span className="meta">first word {seconds(shown.cue.firstWordMs)} after they stopped</span>}
            </>
          ) : (
            <span className="cue-label muted">Listening</span>
          )}
          {thinking && <span className="meta thinking">next cue on its way</span>}
        </div>

        {shown ? (
          <div className={`cue-body ${shown.cue.status === 'streaming' ? 'streaming' : ''}`}>
            <p className="say">{shown.parsed.say}</p>
            {shown.parsed.points.length > 0 && (
              <ul className="points">
                {shown.parsed.points.map((p, i) => <li key={i}>{p}</li>)}
              </ul>
            )}
            {shown.parsed.ask && (
              <p className="ask"><span>Ask next</span>{shown.parsed.ask}</p>
            )}
          </div>
        ) : (
          <p className="cue-placeholder">The next thing to say appears here when the prospect raises something worth answering.</p>
        )}

        {failed && <p className="cue-error"><i className="dot dot-danger" />The coach could not answer: {failed}</p>}

        <form
          className="ask-form"
          onSubmit={(e) => {
            e.preventDefault();
            onAsk(question.trim());
            setQuestion('');
          }}
        >
          <input
            className="input"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder="Ask the coach something, or press Enter for a cue now"
            aria-label="Ask the coach"
          />
        </form>
      </div>

      <div className="cue-side">
        {instants.length === 0 && <p className="meta">Battlecards and nudges appear here the moment a competitor, a price or a stall comes up.</p>}
        {instants.map((i) => (
          <article key={i.iid} className="instant">
            <header>
              <i className={`dot ${i.kind === 'nudge' ? 'dot-danger' : 'dot-warning'}`} />
              <strong>{i.title}</strong>
              <span className="meta">{INSTANT_LABEL[i.kind]}{instantTiming(i) ? ` · ${instantTiming(i)}` : ''}</span>
            </header>
            <ul>
              {i.points.map((p, k) => <li key={k}>{p}</li>)}
            </ul>
          </article>
        ))}
      </div>
    </section>
  );
}
