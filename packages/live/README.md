# @marshal/live-core

One live voice and interface-control core for every surface: Marshal, Marley's site and calls, the Chrome extension, calls with bots, the browser engine and the Mac app.
No dependencies. Runs in a page, an extension, Electron and Node.

**To put a call on a surface, use `hostCall` and read [HOST.md](HOST.md).** Install the packed package at a fixed version (CI packs it on every change); do not copy `src/`. A page without a build step loads `dist/index.js` and `dist/mic-tap.js` as they are.

| File | What it is |
|---|---|
| `mint.ts` (server) | makes a call and its one-use token; the key stays on the server |
| `wire.ts` | Google's two Live protocols as one set of events (`gemini-live-duplex-1`, `gemini-4-live`) |
| `line.ts`, `webrtc.ts` | one open line, over a WebSocket or WebRTC |
| `web-audio.ts`, `note-card.ts` | microphone and voice in a page; words drawn for a model that takes no text mid-call |
| `host.ts` | `hostCall`: the one way to host a call. Picks the line, owns microphone and voice |
| `internal.ts` | the parts below the host, as `@marshal/live-core/internal`: for platforms with sound of their own and surfaces from before `hostCall` |
| `voice-player.ts` | plays the voice as it comes |
| `sight.ts` | the picture a second of what the person is looking at: who supplies it, its size, what the model is told without one |
| `call.ts` | the whole call: state, tools, eyes, typing, news, reconnecting |
| `moments.ts` | when held news may be told, when a line went quiet, how long tool answers wait |
| `driver.ts` | what an interface implements once to be driven |
| `dom.ts` | that driver for any web page the code runs in |
| `frames.ts` | the same hands inside a page's sealed frames: `serveFrame` goes in as the frame's first script, `createDomDriver({ frames: true })` reaches them |
| `decide.ts` (server) | one typed decision: the next step on this screen |
| `question.ts` (server) | reads that decision's question from a page or phone; every server uses it |
| `hands.ts` | look, decide, gate, act; the person's own input always wins |
| `reflex.ts` | acts on the person's words while they are still talking |

## Why the reflex, and why it has its own ears

The Live models call their tool 2.7 to 5.6 s after the person stops talking (`bench/reaction.ts`, 2026-12-22). The hands don't wait for that: each new piece of what the person says goes with the current
screen to one fast decision (about 0.35 s), and a clear step is done at once. When the model's own `do` comes, the hands first ask whether that goal is already met, so nothing is done twice.

The words come from a second, listen-only line (`gemini-3.5-transcribe-live`; mint with `ears: true`). The transcript of `gemini-live-duplex-1` loses words, a different few each time, and the hands acted on what was left.
The ears had every word of our recordings, about 0.3 s behind the speech. Their last message is used only as the end of the sentence: its text was sometimes something nobody said. If the ears can't open, the call goes on
with the voice model's transcript.

A step that submits, sends, buys, deletes or publishes waits for the end of the words and for the host's `allowChange`, which refuses unless the host says otherwise.

When the person takes back something already entered ("Add buy milk… no wait, oat milk"), the hands don't enter the new text next to the old one: the voice model's own call replaces it.

## Marks and pointing

A mark belongs to a thing on the screen, not to a spot: it moves when that scrolls and is gone while it is out of sight. The model names the thing by ref (`read_screen` also lists headings, rows and pictures), or, for a part
of a chart or picture, by a box on the picture it sees; the box is then tied to what is under it. Marks take no clicks. The other way round, `call.pointed(...)` tells the call what the person points at, and "this" in their next words means that.

## Showing, before the model gets to it

When they ask to be shown something ("highlight the export button"), the reflex outlines it from their words: one decision on the words alone (nothing is read unless they ask), then one on what is on the screen. That can lead on to another window they named, or to a search by one of their own words when the thing is below what one look holds. `read_screen` then tells the voice model what is outlined, and the marks it draws itself replace these. A miss costs nothing: the model's own `point_at` still comes. The server that decides must take the questions `shown` and `which` (`decide.ts`); `reflex: { show: false }` turns it off.

## Benches

- `bench/frames.ts` checks hands in sealed frames, a frame in a frame, and marks that follow, in a headless Chromium. No model, no key.

- `bench/reaction.ts` times a tool call.
- `bench/greeting.ts` times the silence before a call that is to speak first does.
- `bench/talk.ts` runs a whole call in a real Chrome on `bench/shop.html`, where the page reports its own changes.
- `bench/stops.ts` measures how soon the voice is quiet when the person takes the talk, over a WebSocket and over WebRTC, and when held news is told.
- `bench/decide.ts` asks the decisions alone, on written screens.
- `bench/show.ts` asks whether they want to be shown something, and which thing it is.
- `bench/pace.ts <out> <label> bench/ears.json` replays nine recorded requests, with their real timing, against small simulated apps.

## Tests

`npm test` here bundles `test/` and runs it on stand-in lines and speakers; `.github/workflows/live.yml` runs it on every change, and installs the packed package as a surface would.
