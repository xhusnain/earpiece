import { useEffect, useState } from 'react';
import type { State } from '../state.ts';

function clock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function CallClock({ startedAt, endedAt }: { startedAt: number; endedAt: number | null }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (endedAt) return;
    const t = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(t);
  }, [endedAt]);
  return <span className="clock">{clock((endedAt ?? now) - startedAt)}</span>;
}

interface Props {
  state: State;
  onEnd: () => void;
  onNew: () => void;
  onToggleMic: () => void;
}

export function TopBar({ state, onEnd, onNew, onToggleMic }: Props) {
  const { phase, mode, speaking, sources, startedAt, endedAt, conn } = state;
  return (
    <header className="bar">
      <div className="brand">
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
          <rect x="2" y="7" width="3" height="6" rx="1.5" fill="currentColor" />
          <rect x="8.5" y="3" width="3" height="14" rx="1.5" fill="currentColor" />
          <rect x="15" y="6" width="3" height="8" rx="1.5" fill="currentColor" />
        </svg>
        <span>Earpiece</span>
      </div>

      {phase !== 'idle' && startedAt && (
        <div className="call">
          <span className={`dot ${phase === 'live' ? 'dot-live' : ''}`} />
          <span className="call-state">{phase === 'live' ? (mode === 'demo' ? 'Demo call' : 'Live call') : 'Call ended'}</span>
          <CallClock startedAt={startedAt} endedAt={endedAt} />
        </div>
      )}

      {phase === 'live' && (
        <div className="voices" aria-label="Who is talking">
          <span className={`voice ${speaking.prospect ? 'on' : ''}`}><i className="dot" />Prospect</span>
          <span className={`voice ${speaking.rep ? 'on' : ''} ${sources.rep ? '' : 'off'}`}><i className="dot" />You{sources.rep ? '' : ' (mic off)'}</span>
        </div>
      )}

      <div className="bar-end">
        {conn !== 'open' && <span className="conn"><i className="dot dot-danger" />{conn === 'connecting' ? 'Connecting' : 'Server offline'}</span>}
        {phase === 'live' && mode === 'live' && (
          <button className="btn" onClick={onToggleMic}>{sources.rep ? 'Turn my mic off' : 'Add my mic'}</button>
        )}
        {phase === 'live' && <button className="btn" onClick={onEnd}>End call</button>}
        {phase === 'review' && <button className="btn btn-primary" onClick={onNew}>New call</button>}
      </div>
    </header>
  );
}
