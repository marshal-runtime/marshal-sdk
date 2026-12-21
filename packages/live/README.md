# @marshal/live-core

One live voice and interface-control core for every surface: Marshal, Marley's site and calls, the Chrome extension, calls with bots, the browser engine and the Mac app.
No dependencies. Runs in a page, an extension, Electron and Node. Each host vendors `src/`, as Marshal does with `packages/permissions`.

| File | What it is |
|---|---|
| `mint.ts` (server) | makes a call and its one-use token; the key stays on the server |
| `wire.ts` | Google's two Live protocols as one set of events (`gemini-live-duplex-1`, `gemini-4-live`) |
| `line.ts`, `webrtc.ts` | one open line, over a WebSocket or WebRTC |
| `web-audio.ts`, `note-card.ts` | microphone and voice in a page; words drawn for a model that takes no text mid-call |
| `call.ts` | the whole call: state, tools, eyes, typing, reconnecting |
| `driver.ts` | what an interface implements once to be driven |
| `dom.ts` | that driver for any web page the code runs in |
| `decide.ts` (server) | one typed decision: the next step on this screen |
| `hands.ts` | look, decide, gate, act; the person's own input always wins |
| `reflex.ts` | acts on the person's words while they are still talking |

## Why the reflex

The Live models call their tool 2.7 to 5.6 s after the person stops talking (`bench/reaction.ts`, 2026-12-22). `gemini-live-duplex-1` sends the words it hears while they are being said, so each new piece goes with the
current screen to one fast decision (about 0.35 s) and a clear step is done at once. When the model's own `do` comes, the hands see the step in their history and answer that it is done. `gemini-4-live` sends its
transcript only when the person stops, so the reflex gains nothing there.

A step that submits, sends, buys, deletes or publishes waits for the end of the words and for the host's `allowChange`, which refuses unless the host says otherwise.

## Benches

`bench/reaction.ts` times a tool call; `bench/talk.ts` runs a whole call in a real Chrome on `bench/shop.html`, where the page reports its own changes.
