import { useEffect, useRef } from 'react';
import type { Line } from '../state.ts';
import { seconds } from './CuePanel.tsx';

export function TranscriptRows({ lines }: { lines: Line[] }) {
  return (
    <>
      {lines.map((l, i) => (
        <div key={l.id} className={`line ${l.final ? '' : 'partial'}`}>
          {/* A long turn arrives in pieces: name the speaker once. */}
          <span className="who">{lines[i - 1]?.speaker === l.speaker ? '' : l.speaker === 'rep' ? 'You' : 'Prospect'}</span>
          <span className="text">{l.text}</span>
          <span className="meta" title="How long after they stopped talking the full line was on screen">
            {l.afterMs != null ? seconds(l.afterMs) : ''}
          </span>
        </div>
      ))}
    </>
  );
}

export function Transcript({ lines }: { lines: Line[] }) {
  const box = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  useEffect(() => {
    const el = box.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  return (
    <section className="transcript">
      <div className="transcript-head">
        <h2>Transcript</h2>
        {lines.length > 0 && <span className="meta">on screen, after they stopped</span>}
      </div>
      <div
        className="transcript-rows"
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        {lines.length === 0 ? <p className="muted">Waiting for someone to speak.</p> : <TranscriptRows lines={lines} />}
      </div>
    </section>
  );
}
