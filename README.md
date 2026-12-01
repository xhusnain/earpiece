# Earpiece

A live sales coach. It listens to both sides of a call, writes the transcript, and shows the rep the next thing to say about two seconds after the prospect stops talking.

![Earpiece coaching a call](docs/demo.gif)

The GIF is the demo call at three times speed. The full run at normal speed, ending in the call review, is [docs/demo.mp4](docs/demo.mp4).

Built in one day as a working prototype. Everything runs on one Mac: speech to text is local (whisper.cpp), and the cues come from Claude.

## What it does during a call

- **Cue.** One sentence to say now, one or two supporting points and a question to ask next, streamed as it is written. It only uses facts from the playbook, so the rep never repeats an invented number.
- **Instant cards.** A competitor name, a price question or a stall phrase shows its battlecard with no model call. On the demo call two of them appear 2.6 s and 4.4 s *before* the prospect finishes the sentence.
- **Nudges.** "You have talked for 26 seconds without a pause." Talk share, monologue length, pace and questions asked are computed from the transcript, not by a model.
- **Discovery checklist.** Pain, impact, decision maker, competition, timeline, next step: ticked with the prospect's own words as evidence.
- **Review.** When the call ends: what went well, what was missed, next steps, and a follow-up email ready to send.

## Latency

Measured on the two-minute demo call, played in real time through the same voice detector and WebSocket path the browser uses (`npm run bench`). Times are from the moment the prospect stops talking. MacBook with Apple silicon, whisper.cpp `large-v3-turbo` (q5), cues from Claude Haiku through the `claude` CLI.

| Stage | Median | Worst of 5 turns |
| --- | --- | --- |
| Full transcript of the turn on screen | 0.87 s | 1.07 s |
| First word of the cue | 1.88 s | 2.03 s |
| Whole cue written | 2.45 s | 2.67 s |

Where the 1.88 s goes: 0.28 s to decide the turn may be over, about 0.6 s for Whisper, about 1.0 s for the model's first word.

What I did to get there, and what I tried and dropped:

- **Eager end of turn.** A normal voice detector waits 600 ms of silence before it calls a turn finished. Earpiece sends the audio for transcription after 280 ms and keeps listening. If the person keeps talking, the result is thrown away. If they really stopped, the final carries no audio at all and just promotes the transcript that is already done. That removes 320 ms from every turn. On the demo call 12 of the 15 final segments were promoted this way, and 8 of the 20 eager transcriptions were wasted on mid-sentence pauses.
- **Speculative cue.** When the eager transcript is back before the turn is confirmed, the cue request starts at once and is cancelled if the speaker resumes. With local Whisper (0.6 s) the turn is always confirmed first, so on this setup the saving comes from the eager transcript alone; the path matters with a faster streaming recogniser.
- **No model on the hot path where rules will do.** Battlecards, nudges and call numbers are pattern matches and arithmetic. They run on partial transcripts, which is why they can beat the end of the sentence.
- **One system prompt for every task.** The playbook sits in a byte-identical system prompt (cached on the API, fixed at start-up for the CLI pool) and the task goes in the user message.
- **A warm pool instead of cold starts.** Without an API key the cues come from three `claude` CLI processes kept warm. A cancelled request is left to finish unheard so its process can be reused.
- **Cut long speech at a pause.** Long turns are sent in pieces so the transcript keeps moving. Cutting at a fixed length split words in half and Whisper garbled them; pieces now end at the first pause after 8 s.
- **Dropped: a smaller Whisper audio context.** It cut transcription from about 0.6 s to 0.35 s, but across 24 runs it produced "RCO" for "our COO" and "4.90" for "490", and one line took 1.8 to 2.3 s every time. A wrong number in the transcript becomes a wrong number in the cue, so it stays off.

What I would do next to get the first cue word under one second:

1. **Streaming speech to text** instead of whole-utterance Whisper. The transcript would already be complete when the turn ends, which removes most of the 0.6 s.
2. **Start the cue on a stable partial**, before the pause. The speculative path and its cancel are already built; they need a recogniser fast enough to feed them.
3. **The API with a cached prompt** instead of the CLI pool, for a faster first word.
4. **A turn detector that reads the words**, not only the silence, so "…and the other thing is" does not count as the end of a turn.

Not measured yet: the Anthropic API path (`ANTHROPIC_API_KEY`). The code is there and type-checked, but I had no key on this machine, so the numbers above are all from the CLI path, which is the slower of the two.

## Run it

Needs macOS on Apple silicon, Node 24, and either the `claude` CLI logged in or an `ANTHROPIC_API_KEY` in `.env`.

```bash
brew install whisper-cpp ffmpeg
mkdir -p ~/.local/share/whisper
curl -L -o ~/.local/share/whisper/ggml-large-v3-turbo-q5_0.bin \
  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin

npm install
npm run demo:audio   # speaks the demo call with the macOS voices
npm run build
npm start            # http://127.0.0.1:4780
```

Open the page in Chrome and press **Play the demo call**. For a real call, open the meeting in a Chrome tab, press **Share a call tab**, pick that tab with "Also share tab audio" on, then **Add my mic**. Wear headphones so your mic does not pick up the other side.

```bash
npm run bench        # latency report (with the server running)
npm test             # voice detector tests
npm run dev          # server with reload + Vite on :5180
```

## How it is put together

```
browser                                   server (Node, TypeScript)
tab audio ─┐                              ┌─ whisper.cpp (one queue: finals, then eager, then partials)
mic ───────┼─ worklet 16 kHz ─ voice ─────┤
demo call ─┘                   detector   ├─ rules: instant cards, nudges, call numbers
              binary segments over WS     ├─ Claude: cue (streamed), checklist, review
           ◄──────── JSON events ─────────┘
```

- `shared/vad.ts` voice detector and segmenter, used by the browser and the benchmark.
- `shared/protocol.ts` every message between browser and server.
- `server/session.ts` one call: transcript, eager and speculative logic, cues, checklist, review.
- `server/stt.ts` whisper.cpp process and its priority queue.
- `server/llm.ts` the two Claude engines behind one interface.
- `server/signals.ts` call numbers. `server/playbook.ts` instant-card matching.
- `playbook/` what the coach knows. Edit it during a call and the next cue uses it.
- `web/` the React app.

## Limits

- One machine, one call at a time: Whisper runs as a single local process.
- The demo voices are synthetic and clean. Real speech has more mid-sentence pauses, so more eager transcriptions will be wasted; the thresholds are in `shared/vad.ts`.
- English only as configured (`WHISPER_LANG`).
- The seller, the competitor and all numbers in `playbook/` are made up for the demo.
