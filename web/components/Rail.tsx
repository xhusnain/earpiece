import { median } from '../state.ts';
import type { State } from '../state.ts';
import { seconds } from './CuePanel.tsx';

function Row({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className="row">
      <span className="row-label">{label}</span>
      <span className="row-value">{warn && <i className="dot dot-danger" />}{value}</span>
    </div>
  );
}

const orDash = (ms: number | null): string => (ms === null ? '–' : seconds(ms));

export function Rail({ state }: { state: State }) {
  const s = state.signals;
  const total = s ? s.repTalkMs + s.prospectTalkMs : 0;
  const repShare = total ? Math.round((s!.repTalkMs / total) * 100) : null;
  const done = state.checklist.filter((c) => c.evidence).length;
  const { transcript, cueFirst, instant, instantEarly } = state.latency;
  const instantValue = instant.length ? seconds(median(instant)!) : instantEarly ? 'before they finish' : '–';

  return (
    <aside className="rail">
      <section>
        <h2>Talk share</h2>
        <div className="share" role="img" aria-label={repShare === null ? 'No one has spoken yet' : `You ${repShare}%, prospect ${100 - repShare}%`}>
          <div className={`share-rep ${repShare !== null && repShare >= 65 ? 'over' : ''}`} style={{ width: `${repShare ?? 0}%` }} />
        </div>
        <div className="share-legend">
          <span>You {repShare === null ? '–' : `${repShare}%`}</span>
          <span>Prospect {repShare === null ? '–' : `${100 - repShare}%`}</span>
        </div>
        {state.phase === 'live' && (
          <Row label="Current monologue" value={s ? `${Math.round(s.monologueMs / 1000)} s` : '–'} warn={!!s && s.monologueMs >= state.monologueLimitMs} />
        )}
        <Row label="Longest monologue" value={s ? `${Math.round(s.longestMonologueMs / 1000)} s` : '–'} />
        <Row label="Your pace" value={s?.repWpm ? `${s.repWpm} words/min` : '–'} />
        <Row label="Questions you asked" value={s ? String(s.repQuestions) : '–'} />
      </section>

      <section>
        <h2>Discovery <span className="count">{done} of {state.checklist.length}</span></h2>
        <ul className="checklist">
          {state.checklist.map((c) => (
            <li key={c.key} className={c.evidence ? 'done' : ''}>
              <i className={`dot ${c.evidence ? 'dot-success' : 'dot-hollow'}`} />
              <div>
                <span className="check-label">{c.label}</span>
                <span className="check-note">{c.evidence ?? c.hint}</span>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section>
        <h2>Latency this call</h2>
        <Row label="Transcript, after they stop" value={orDash(median(transcript))} />
        <Row label="First cue word, after they stop" value={orDash(median(cueFirst))} />
        <Row label="Instant card" value={instantValue} />
        <p className="foot">
          Medians. {state.stt || 'Speech to text'} on this machine; cues from {state.engine || 'the model'}.
        </p>
      </section>
    </aside>
  );
}
