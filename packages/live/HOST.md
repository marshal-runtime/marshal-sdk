# One host for live audio calls

A surface asks for a call. The host runs it. The surface never touches sound.

```ts
const call = hostCall({
  ticket: (carry) => api.openCall(carry),   // your server: a one-use token, never a key
  tools: { search_orders: { run: (args, { signal }) => api.search(args, signal) } },
  sight: { kind: "captured", frame: () => pictureOfTheirTab() },   // or "none", said out loud
  hands: { driver, decide },
  on: { state: draw, problem: report, end: saveNotes },
});
button.onclick = () => call.start();        // inside the click: browsers need it for sound
```

## The six things a surface works with

| | What it is | Rule |
|---|---|---|
| **Ticket** | what your server returns to open one call: model, address, one-use token | instructions, voice and tool schemas are set on the server, when the call is made |
| **Call** | `start`, `end`, `setMuted`, `type`, `tell`, `tellWhenQuiet`, `getState` | one object for the whole call, whatever happens to the line |
| **Tools** | functions the model may call | answer within 15 s; trust the call you received, not the model saying "done" |
| **Sight** | who supplies the picture of what the person is looking at, one a second | every surface says it: a frame source, several in order, or `"none"` |
| **Hands** | a driver that acts on the screen | optional |
| **Events** | state, transcript lines, problems, end | for drawing and notes; never for steering the voice |

## What the host owns

- **Transport.** WebRTC wherever the platform has it. WebSocket only where it does not (a node process, the Mac app's script engine) and for gemini-4-live.
- **Microphone.** Echo cancellation, noise suppression and gain control on. Mute sends silence; it never stops the stream. Muted while the call is still connecting, it opens muted.
- **Speaker.** Every word is played once, in order, as it comes. There is no pause, hold, volume or cut on a Duplex call, and no way to ask for one. Over a WebSocket a voice that is more than 250 ms behind catches up on silence only (below).
- **Tool round trip.** Also across a dropped line: an answer, a typed word or news that the dead line may not have brought to the model is given again on the next one. In 4 of 4 real calls whose answer was lost in the cut, the model got it that way and told it. An answer that had arrived after all is refused by Google ("Unknown function_result call_id"): that comes to `problem`, and the call goes on (7 of 7).
- **Reconnecting.** To the same `interaction.id` with the same ticket, microphone kept open and tools still running. Without a network it is tried for 50 s (Google keeps a conversation for 60), and at once when the page is online again. A new ticket only after that, after three tries that Google refused, or when the ticket has expired: set its expiry to the longest call you allow. The new conversation is told what tools finished meanwhile and which still run. Over WebRTC, voice that the browser had not played yet ends with the dropped line.
- **Words said while the line is down.** The next line hears them first (the last 15 s at the most), then the live microphone. What the person says meanwhile waits behind them; only the inside of their pauses is left out, until the call is in step again. Mute stops it at once.
- **A dead line.** Duplex sends sound without a break, over both transports (the longest pause in 11 recorded calls was 5.1 s). After 10 s without any, the line counts as dropped, whatever the socket says. A ticket that turns on Google's standby (`standby_config`) may break this rule: not tried.
- **The end.** When Google ends the conversation, what the model said last is heard to its end (10 s at the most) before the call ends. In 10 real calls cut while a tool ran, the call was back in 1.6 to 2.4 s and still knew what was said.
- **Measuring.** `call.sound()` says which transport runs and how far behind the voice is.
- **Sound the browser pauses** (a phone call, another app, a device that changed). The host starts it again at once, or with the next click or key where the browser insists on one; `problem` says so after a second. Words that came over a WebSocket meanwhile are heard then, not dropped.

## Sight

A model that sees the screen does what it is asked; one that does not, often only says so. Spoken orders on one test page, and how many got the press requested (24 Dec, real Duplex calls, recorded English voices):

| What the call saw | Marley's setup | Google's bare sample |
|---|---|---|
| Nothing | 9 of 48 | 4 of 24 |
| A drawing the page makes of itself | 29 of 48 | not run |
| A screenshot a second | 41 of 48 | 18 of 24 |

He does not act sooner with a picture, only more often. In a smaller run side by side the screenshot got 18 of 24 and the drawing 16 of 24, so the gap between those two is not settled.

**Who supplies it.** A `FrameSource`: `{ kind, start?, frame, stop? }`.

| `kind` | Who | When |
|---|---|---|
| `"captured"` | a host that can take real pixels: the Chrome extension its tab, the Mac app or Electron the window, a page the tab the person shared | first choice |
| `"drawn"` | the page draws its own view, without asking the person | when nobody captures. It cannot show another tab, the inside of a frame, or a picture another site protects |
| `"none"` instead of a source | nobody | a call that is not about a screen. The server's instructions then say that the model sees nothing |

Give several in order (`sight: [captured, drawn]`): each second the first that has a picture is used, so a capture that stops is covered, and takes over again when it is back.

**What the source owes.** `frame()` answers with what the person is on *now*, as base64 JPEG: it follows them to another tab or window, and never answers with a tab they left. With nothing to show it throws the reason in words a person can read ("Chrome does not let this page be captured"). A page that draws itself does so when it is hidden: the person is somewhere else. A password shows as dots, and what may not leave the machine is the source's to leave out.

**What the host does.**

- One picture a second on the stream `screen`, also when nothing changed. Google silently drops a second one within a second, per stream. A page that is slow to draw is asked less often, so drawing takes a fifth of its time at the most.
- At most 1280 px on the long edge. Over WebRTC a picture must also fit one message (about 48 KB of JPEG): a larger one is made smaller, first in quality, then in size.
- A source that does not answer within 3 s has none for that second, and the next source is asked. What it brings late is still used, up to 8 s after it was asked.
- After 6 s without any picture the model is told so, once, on a card it does not speak about: it cannot see the screen, why, that the last picture is old, and to use its tools or ask. Once more when it sees again. A new conversation after a drop is told anew.
- `getState().sight` says which kind the call sees now, `sightProblem` why it sees nothing. A surface shows the person that the call is looking.

**What it costs.** $0.105 a minute with pictures against $0.09 without (Google's prices).

`eyes` and `lookAt` stay for something beside the screen that is looked at for a while, such as a camera. Its name is its stream, so it may not be called `screen` on a call with sight.

**Open.** Google prefers a video track to pictures for a screen over WebRTC: it would carry more than 48 KB a second allows, but it cannot be started in the middle of a call. Not built or measured.

## What a surface may never do

1. Create a player, or an AudioContext for the voice.
2. Pause, hold, lower, cut, reorder or replay the voice, or decide from the microphone that it should.
3. Wait for `interrupted`. Duplex never sends it.
4. Copy the package's files.
5. Import `@marshal/live-core/internal`. The package itself offers no player, no line and no `LiveCall`, and `context.call` in a tool is the same call a surface has.

Need one of these? Change the host, for everyone, with a number.

A screen that is worked from another process than the call's (a Marshal extension, while the app holds the call): that process makes the screen tools with `createHandsTools({ driver, decide })`, and the call's tools of the same names ask it.

`@marshal/live-core/internal` has the parts: for a platform with sound of its own, and for surfaces from before `hostCall`. Whoever uses it answers for the voice. A platform with no web audio (the Mac app) calls `hostCallOn(options, { device })` from there; `device` is its microphone and its speaker, in four methods: start, play, flush, stop. The host paces the voice for it.

## Setting it up

| Where | What it needs |
|---|---|
| Web page, Electron window | Load `dist/index.js` as it is or through a bundler. The content policy must allow `https://generativelanguage.googleapis.com` and `wss://generativelanguage.googleapis.com` in `connect-src`, and `blob:` in `script-src`; without `blob:`, use `tapUrl` |
| Chrome extension | Its policy forbids `blob:` scripts, and without `tapUrl` the call fails at `start`. Copy `dist/mic-tap.js` into the extension and pass `tapUrl: chrome.runtime.getURL("mic-tap.js")` |
| Node, a script engine | No microphone or speaker of its own: `hostCallOn` with a `device`. Without `OffscreenCanvas`, pass `drawNote` too, or typed words and news only reach a Duplex model with its next tool answer. Node 22 or later |

## Silence, over a WebSocket

Duplex sends ahead of the clock, silence included. Google: keep the queue near 250 ms, and do not cut the voice. Both hold only if the queue shortens on silence. On 40 recorded streams (2,061 s of voice), in the 5 s after the person cuts in:

| Rule | Words lost | Worst lateness |
|---|---|---|
| No limit | 0 | 5.6 s |
| 250 ms limit that drops | 59.6 s | 0.5 s |
| 400 ms limit that drops | 53.2 s | 0.65 s |
| **When more than 250 ms waits, drop only silence between words** | 0 | 1.8 s, median 0.1 s |

The last one is in Bots 0.8.24, confirmed on 12 live calls. The host's form of it (`catchUp` in `pcm.ts`) also keeps the quiet pieces next to a word. Replayed on 58 saved calls, over the whole call, a word is 0.21 s late (median) against 3.25 s with no limit.

- What is already handed to the speakers (up to 250 ms) comes on top of the 250 ms that may wait, so silence starts to go at about 500 ms behind.
- Only the inside of a pause goes: a soft consonant is as quiet as silence.
- **There is no upper limit.** After a long network stall, or in one long sentence, the voice stays late until enough pauses have passed.
- WebRTC needs none of this.

## Where we depart from Google's guide

Google's Duplex guide is the default to the letter. A row here needs a recorded number **measured at the speaker**. Without one it is not in the host.

| Departure | Number | Status |
|---|---|---|
| WebSocket from a page | First word 3.0 against 3.7 s. His own echo taken for the owner in 0 of 6 against 6 of 6 calls (zygstinct #4618). Quiet 1.0 against 2.0 s after an early cut-in in the side panel, 8 calls each; a later test found no such gap (1.5 against 1.4 to 1.7 s) | **Not in.** The echo was mixed in by software, not heard by a microphone, and the site's echo gate works on the blocks a WebSocket sends. It is a real warning: measure WebRTC with a real speaker before Marley's page moves |
| Holding his voice while the owner speaks | Began in 8 of 48 pauses against 26 of 48; answers start 0.8 s later (zygstinct docs/knowledge/duplex-line-20261223.md) | **Not in.** Omer, 24 Dec |
| Dropping queued voice over 400 ms (marshal #754) | A simulation on 32 saved calls: speech lost in 28 | **Not in.** WebRTC needs no such cap |
| Leaving out silence when over 250 ms waits | The table above. From recorded streams and live calls, not at a speaker | **In, over a WebSocket only.** It is how the guide's 250 ms is met without cutting a word |
| A spoken cue with a note card | Typed request done 4 of 4, against 0 of 10 with the card alone (cue.ts) | **In, for typed words and news only.** The model takes no text mid-call. It covers the person's microphone for 1.4 s. It is a count of answers, not of sound at the speaker, so it does not meet the rule either. `cue: false` turns it off: cards are then only shown, three times |
| "Frequency: LOW" blocks | none | **Not in.** Optional in the guide; Omer said no on 17 Dec |

## Known and not solved by any host

- The model needs about 1.5 s to go quiet when spoken over, with Google's own client too (1.4 to 1.5 s).
- It often misses a lone "Wait." (Google's client: 5 of 8) and may start again after "be quiet" (about 3 of 8).
- Over WebRTC on a machine too busy to play in real time, Chrome lets its buffer grow to 2.5 to 3 s and then empties it: over 2 s of speech lost, once in each of 2 of 4 calls on an overloaded machine, never in 4 on an idle one. A page cannot stop it. Over a WebSocket the voice only gets late.
