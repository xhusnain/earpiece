import { useState } from 'react';
import type { State } from '../state.ts';
import { TranscriptRows } from './Transcript.tsx';

const SECTIONS = ['WENT WELL', 'MISSED', 'NEXT STEPS', 'FOLLOW-UP EMAIL'] as const;
const TITLES: Record<(typeof SECTIONS)[number], string> = {
  'WENT WELL': 'Went well',
  MISSED: 'Missed',
  'NEXT STEPS': 'Next steps',
  'FOLLOW-UP EMAIL': 'Follow-up email',
};

/** Splits the streamed review into its sections; text that has not reached a heading yet is skipped. */
function parseReview(text: string): { key: (typeof SECTIONS)[number]; body: string }[] {
  const out: { key: (typeof SECTIONS)[number]; body: string }[] = [];
  for (const line of text.split('\n')) {
    const key = SECTIONS.find((s) => line.trim().toUpperCase().startsWith(`${s}:`));
    if (key) out.push({ key, body: line.trim().slice(key.length + 1).trim() });
    else if (out.length) out[out.length - 1].body += `${out[out.length - 1].body ? '\n' : ''}${line}`;
  }
  return out;
}

function Bullets({ body }: { body: string }) {
  const items = body.split('\n').map((l) => l.replace(/^\s*[-•*]\s*/, '').trim()).filter(Boolean);
  return <ul className="points">{items.map((t, i) => <li key={i}>{t}</li>)}</ul>;
}

function Email({ body }: { body: string }) {
  const [copied, setCopied] = useState(false);
  const text = body.trim();
  return (
    <div className="email">
      <pre>{text}</pre>
      <button
        className="btn btn-sm"
        onClick={() => {
          void navigator.clipboard.writeText(text).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          });
        }}
      >
        {copied ? 'Copied' : 'Copy email'}
      </button>
    </div>
  );
}

export function Review({ state }: { state: State }) {
  const { summary, lines } = state;
  const sections = parseReview(summary.text);
  return (
    <div className="review">
      <div className="review-inner">
        <h1>Call review</h1>
        {summary.status === 'writing' && sections.length === 0 && <p className="muted">Writing the review…</p>}
        {summary.status === 'error' && <p className="cue-error"><i className="dot dot-danger" />{summary.error}</p>}
        {sections.map((s) => (
          <section key={s.key}>
            <h2>{TITLES[s.key]}</h2>
            {s.key === 'FOLLOW-UP EMAIL' ? <Email body={s.body} /> : <Bullets body={s.body} />}
          </section>
        ))}
        {lines.length > 0 && (
          <section>
            <h2>Transcript</h2>
            <TranscriptRows lines={lines} />
          </section>
        )}
      </div>
    </div>
  );
}
