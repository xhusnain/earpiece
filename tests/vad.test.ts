import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FRAME, Segmenter } from '../shared/vad.ts';
import type { VadEvent } from '../shared/vad.ts';

const loud = new Float32Array(FRAME).fill(0.2);
const quiet = new Float32Array(FRAME);

/** Feeds a pattern like [['loud', 1000], ['quiet', 700]] (milliseconds) and returns what came out. */
function run(pattern: ['loud' | 'quiet', number][]): VadEvent[] {
  const events: VadEvent[] = [];
  const seg = new Segmenter((e) => events.push(e));
  for (const [kind, ms] of pattern) for (let t = 0; t < ms; t += 20) seg.push(kind === 'loud' ? loud : quiet);
  return events;
}
const kinds = (events: VadEvent[]): string[] => events.map((e) => (e.type === 'resume' ? 'resume' : e.promote ? 'final:promote' : e.kind));

test('a turn that ends cleanly sends one eager segment, then a final that reuses it', () => {
  const events = run([['quiet', 200], ['loud', 1000], ['quiet', 800]]);
  assert.deepEqual(kinds(events), ['eager', 'final:promote']);
  const [eager, final] = events;
  assert.ok(eager.type === 'segment' && eager.pcm && eager.pcm.length > 16000, 'eager carries the audio');
  assert.ok(final.type === 'segment' && final.pcm === null, 'the promoted final carries no audio');
});

test('a pause in the middle of a sentence cancels the eager segment', () => {
  const events = run([['loud', 1000], ['quiet', 400], ['loud', 1000], ['quiet', 800]]);
  // The partial is the live transcript catching up once they are talking again.
  assert.deepEqual(kinds(events), ['eager', 'resume', 'partial', 'eager', 'final:promote']);
  const ids = new Set(events.map((e) => e.id));
  assert.equal(ids.size, 1, 'it is still one utterance');
});

test('a pause shorter than the eager threshold changes nothing', () => {
  assert.deepEqual(kinds(run([['loud', 800], ['quiet', 200], ['loud', 400], ['quiet', 800]])), ['eager', 'final:promote']);
});

test('long speech sends partials while it is going on', () => {
  const events = run([['loud', 4000], ['quiet', 800]]);
  assert.deepEqual(kinds(events), ['partial', 'partial', 'eager', 'final:promote']);
});

const finals = (events: VadEvent[]) => events.filter((e) => e.type === 'segment' && e.kind === 'final') as Extract<VadEvent, { type: 'segment' }>[];

test('long speech is cut at the next pause, not in the middle of a word', () => {
  const events = run([['loud', 8500], ['quiet', 200], ['loud', 1000], ['quiet', 800]]);
  const [first, second] = finals(events);
  assert.equal(finals(events).length, 2);
  assert.ok(first.cont && first.pcm, 'the first piece carries its audio and says the turn goes on');
  // 8.5 s of speech plus the 0.2 s pause, and none of the speech that came after it.
  assert.ok(Math.abs(first.pcm.length / 16 - 8700) <= 60, `cut at the pause, got ${first.pcm.length / 16} ms`);
  assert.ok(!second.cont && second.promote, 'the second piece ends the turn');
  assert.notEqual(first.id, second.id);
});

test('a long piece that already has an eager transcript is not transcribed twice', () => {
  const events = run([['loud', 8500], ['quiet', 400], ['loud', 1000], ['quiet', 800]]);
  assert.deepEqual(kinds(events).filter((k) => k !== 'partial'), ['eager', 'final:promote', 'eager', 'final:promote']);
  assert.deepEqual(finals(events).map((f) => f.cont), [true, false]);
});

test('speech with no pause at all is still cut at the hard limit', () => {
  const [first, second] = finals(run([['loud', 15000], ['quiet', 800]]));
  assert.ok(first.cont && first.pcm);
  assert.ok(!second.cont);
});

test('a click is not speech', () => {
  assert.deepEqual(run([['quiet', 500], ['loud', 100], ['quiet', 900]]), []);
});
