/**
 * The parts a call is made of: the whole LiveCall, a line, the player, the page's microphone. For the package itself, its tests, a platform that brings sound of its own
 * (hostCallOn), and surfaces from before hostCall. Whoever builds on this can touch the voice, and answers for it: a surface uses index.ts, where nobody can (HOST.md).
 */
export * from "./index.js";
export * from "./call.js";
export { HeldVoice, type HeldVoiceOptions, type VoiceEvent } from "./hold-voice.js";
export { hostCallOn, type Platform, type VoiceDevice } from "./host.js";
export * from "./line.js";
export * from "./moments.js";
export * from "./pcm.js";
export * from "./reflex.js";
export { TurnOver, type AskTurnOver, type TurnOverOptions } from "./turn-over.js";
export * from "./voice-player.js";
export * from "./web-audio.js";
export * from "./webrtc.js";
export * from "./wire.js";
