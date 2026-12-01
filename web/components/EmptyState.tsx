interface Props {
  ready: boolean;
  onDemo: () => void;
  onTab: () => void;
}

export function EmptyState({ ready, onDemo, onTab }: Props) {
  return (
    <div className="empty">
      <svg width="144" height="96" viewBox="0 0 144 96" aria-hidden="true">
        {[18, 34, 58, 40, 72, 48, 26, 62, 36, 20, 44, 28].map((h, i) => (
          <rect key={i} x={6 + i * 11.5} y={(96 - h) / 2} width="5" height={h} rx="2.5" className={i === 4 ? 'bar-accent' : 'bar-muted'} />
        ))}
      </svg>
      <h1>Coach a call while it is happening</h1>
      <p>
        Earpiece listens to both sides, writes the transcript and shows the next thing to say, a second or two after
        the other person stops talking.
      </p>
      <div className="empty-actions">
        <button className="btn btn-primary btn-lg" disabled={!ready} onClick={onDemo}>Play the demo call</button>
        <button className="btn btn-lg" disabled={!ready} onClick={onTab}>Share a call tab</button>
      </div>
      <p className="empty-foot">
        The demo is a two-minute recorded sales call, played through the same pipeline a live call uses.
        For a live call, open the meeting in a Chrome tab and share that tab with its audio.
      </p>
    </div>
  );
}
