/**
 * An Interactions line over WebRTC, with the same surface as a WebSocket so line.ts does not know the difference. The microphone and the voice are media tracks (the
 * browser's own echo cancellation and jitter buffer), and events go over one data channel.
 */
import type { LiveSocket } from "./line.js";
import { speakers, type WebAudio } from "./web-audio.js";

const ORIGIN = "https://generativelanguage.googleapis.com/v1beta/interactions";
/** A data channel message is at most 64 KiB. */
const MESSAGE_MAX = 62_000;
const ICE_WAIT_MS = 4_000;
const PLAYER_WAIT_MS = 1_000;
/** How often it is looked at whether sound still arrives. */
const ARRIVES_EVERY_MS = 500;
const VOICE_FROM = 0.012;
const VOICE_UNTIL = 0.006;
/** 100 ms ticks: two loud ones open the voice's turn, fourteen quiet ones close it, so a pause inside a sentence does not. */
const LOUD_TICKS = 2;
const QUIET_TICKS = 14;

/** `onProblem`: a microphone that could not be put on the line (the call goes on, but hears nothing), or a cue that did not play. */
export function createRtcSocket(url: string, audio: WebAudio, onProblem?: (error: unknown) => void): LiveSocket {
  const token = new URL(url).searchParams.get("auth_token") ?? "";
  const waiting: string[] = [];
  let peer: RTCPeerConnection | undefined;
  let channel: RTCDataChannel | undefined;
  let stopVoice: (() => void) | undefined;
  let state = 0;
  let outgoing: RTCRtpSender | undefined;
  let theirMic: MediaStreamTrack | null = null;
  /** What goes into the call in place of the microphone until its words have caught up, and when Google's sound last arrived. */
  let instead: MediaStreamTrack | undefined;
  let heardAt: number | undefined;
  let packets = 0;
  let arrivals: ReturnType<typeof setInterval> | undefined;
  let cue: object | undefined;
  let reached = false;
  let lingering = false;

  const deliver = (data: string) => socket.onmessage?.({ data } as MessageEvent);
  const post = (raw: string) => {
    if (channel?.readyState === "open") channel.send(raw);
    else waiting.push(raw);
  };
  const end = (code: number, reason: string) => {
    if (state === 3) return;
    state = 3;
    clearInterval(arrivals);
    stopVoice?.();
    channel?.close();
    peer?.close();
    socket.onclose?.({ code, reason } as CloseEvent);
  };
  const voice = (track: MediaStreamTrack) => {
    let speaking = false;
    let ticks = 0;
    stopVoice?.();
    stopVoice = audio.playTrack(track, (rms) => {
      ticks = (speaking ? rms < VOICE_UNTIL : rms > VOICE_FROM) ? ticks + 1 : 0;
      if (ticks < (speaking ? QUIET_TICKS : LOUD_TICKS)) return;
      ticks = 0;
      speaking = !speaking;
      deliver(JSON.stringify({ event_type: "remote_voice", speaking }));
    });
  };
  const start = async (interactionId: string) => {
    const connection = new RTCPeerConnection();
    peer = connection;
    const microphone = audio.microphone;
    const track = microphone?.getAudioTracks()[0];
    const sender = microphone && track ? connection.addTrack(track, microphone) : connection.addTransceiver("audio", { direction: "sendrecv" }).sender;
    outgoing = sender;
    theirMic = track ?? null;
    // A line that connected without a microphone sends the one the person allows later, on the same line.
    if (!track)
      void audio.microphoneLater?.().then((later) => {
        const allowed = later?.getAudioTracks()[0];
        if (!allowed || state === 3) return;
        theirMic = allowed;
        if (!cue && !instead) return sender.replaceTrack(allowed);
      }).catch((error: unknown) => onProblem?.(error));
    connection.addTransceiver("video", { direction: "recvonly" });
    // The server opens the channel that carries events; ours only has to be in the offer.
    connection.createDataChannel("events");
    connection.ontrack = ({ track: arrived }) => {
      if (arrived.kind !== "audio") return;
      voice(arrived);
      clearInterval(arrivals);
      // Google sends sound without a break, silence too.
      arrivals = setInterval(() => {
        connection.getStats(arrived).then(
          (stats) => {
            let count = 0;
            stats.forEach((entry: { type?: string; packetsReceived?: number }) => void (entry.type === "inbound-rtp" && (count += entry.packetsReceived ?? 0)));
            if (count > packets) heardAt = Date.now();
            packets = count;
          },
          // oxlint-disable-next-line landmines/no-silent-catch, zygstinct/no-swallowed-catch -- a connection that is being closed has no numbers to give
          () => undefined,
        );
      }, ARRIVES_EVERY_MS);
    };
    connection.onconnectionstatechange = () => {
      if (connection.connectionState === "failed" || connection.connectionState === "closed") end(1006, `webrtc ${connection.connectionState}`);
    };
    connection.ondatachannel = ({ channel: opened }) => {
      if (opened.label !== "events") return;
      channel = opened;
      opened.binaryType = "arraybuffer";
      const flush = () => {
        for (const raw of waiting.splice(0)) opened.send(raw);
      };
      opened.onopen = flush;
      opened.onmessage = ({ data }) => deliver(typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer));
      opened.onclose = () => {
        if (!lingering) end(1000, "events channel closed");
      };
      if (opened.readyState === "open") flush();
    };
    await connection.setLocalDescription(await connection.createOffer());
    if (connection.iceGatheringState !== "complete")
      await new Promise<void>((resolve) => {
        setTimeout(resolve, ICE_WAIT_MS);
        connection.onicegatheringstatechange = () => {
          if (connection.iceGatheringState === "complete") resolve();
        };
      });
    if (state === 3) return;
    const response = await fetch(`${ORIGIN}/${encodeURIComponent(interactionId)}:webrtc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": token },
      body: JSON.stringify({ offer_sdp: connection.localDescription?.sdp ?? "" }),
    });
    reached = true;
    if (!response.ok) return end(1011, `answer refused ${response.status}`);
    const { answer_sdp: sdp } = (await response.json()) as { answer_sdp?: string };
    if (!sdp) return end(1011, "no answer sdp");
    await connection.setRemoteDescription({ type: "answer", sdp });
  };

  const socket: LiveSocket = {
    get readyState() {
      // A channel that was open and is not any more takes nothing: what is sent now would wait for a channel that never comes.
      return state === 1 && (channel?.readyState === "closing" || channel?.readyState === "closed") ? 2 : state;
    },
    get heardAt() {
      return heardAt;
    },
    get reached() {
      return reached;
    },
    linger() {
      lingering = true;
    },
    binaryType: "arraybuffer",
    carriesSound: true,
    messageMax: MESSAGE_MAX,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(raw) {
      const message = JSON.parse(raw) as { event_type?: string; id?: string };
      // The first message says which interaction to join, and starts the negotiation.
      if (message.event_type === "interaction.connect") void start(message.id ?? "").catch((error: unknown) => end(1011, error instanceof Error ? error.name : "webrtc failed"));
      else post(raw);
    },
    instead() {
      const sender = outgoing;
      if (!sender || state === 3) return undefined;
      const context = new AudioContext();
      const out = context.createMediaStreamDestination();
      const track = out.stream.getAudioTracks()[0];
      let over = false;
      const begin = async () => {
        const started = await Promise.race([context.resume().then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), PLAYER_WAIT_MS))]);
        if (!started || !track || over || state === 3) return false;
        instead = track;
        if (!cue) await sender.replaceTrack(track);
        return true;
      };
      return {
        ...speakers(context, out),
        ready: begin().catch((error: unknown) => (onProblem?.(error), false)),
        end() {
          if (over) return;
          over = true;
          instead = undefined;
          if (!cue && state !== 3) sender.replaceTrack(theirMic).catch((error: unknown) => onProblem?.(error));
          context.close().catch((error: unknown) => onProblem?.(error));
        },
      };
    },
    play(sound) {
      const sender = outgoing;
      const skipped = (why: string) => onProblem?.(new Error(`A note card's cue was not played: ${why}.`));
      if (!sender) {
        skipped("the line has no sound yet");
        return Promise.resolve(false);
      }
      const context = new AudioContext();
      const clip = context.createBuffer(1, sound.length, 16_000);
      clip.getChannelData(0).set(Float32Array.from(sound, (sample) => sample / 32_768));
      const node = context.createBufferSource();
      const out = context.createMediaStreamDestination();
      node.buffer = clip;
      node.connect(out);
      const mine = {};
      let over = false;
      let started: (played: boolean) => void = () => {};
      const played = new Promise<boolean>((resolve) => void (started = resolve));
      const giveBack = () => {
        if (over) return;
        over = true;
        started(false);
        void context.close();
        if (cue !== mine) return;
        cue = undefined;
        if (state !== 3) sender.replaceTrack(instead ?? theirMic).catch((error: unknown) => onProblem?.(error));
      };
      node.onended = giveBack;
      const start = async () => {
        await context.resume();
        if (over || state === 3) return giveBack();
        cue = mine;
        await sender.replaceTrack(out.stream.getAudioTracks()[0] ?? null);
        node.start();
        started(true);
        setTimeout(giveBack, clip.duration * 1_000 + PLAYER_WAIT_MS);
      };
      // Without a click on the page a browser may never let the sound start: the line then keeps the microphone, and the card goes without its cue.
      setTimeout(() => {
        if (over || cue === mine) return;
        giveBack();
        skipped("the browser did not let sound start");
      }, PLAYER_WAIT_MS);
      start().catch((error: unknown) => {
        giveBack();
        onProblem?.(error);
      });
      return played;
    },
    close: (code = 1000) => end(code, "closed here"),
  };
  setTimeout(() => {
    if (state !== 0) return;
    state = 1;
    socket.onopen?.(new Event("open"));
  }, 0);
  return socket;
}
