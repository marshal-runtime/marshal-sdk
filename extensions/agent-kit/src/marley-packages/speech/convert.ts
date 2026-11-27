import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpeechError } from "./types.js";

export type ConvertOptions = {
  /** Path or name of the ffmpeg binary. Default "ffmpeg" from PATH. */
  ffmpegPath?: string;
  /** Stop after this many seconds of audio. */
  maxSeconds: number;
  /** Kill ffmpeg after this long. Default 120 000 ms. */
  timeoutMs?: number;
};

/** Turns audio or video bytes into Ogg Opus. Returns null when the media has no audio stream. */
export type Converter = (input: Buffer, options: ConvertOptions) => Promise<Buffer | null>;

const NO_AUDIO = /matches no streams|does not contain any stream|Output file does not contain|no audio/i;

/**
 * Runs ffmpeg to produce mono 16 kHz Ogg Opus from any audio file or the first audio track of a video (mp3, m4a/aac,
 * wav, amr, ogg, mp4, 3gp, mov, ...). The input goes through a temp file because mp4 and mov may keep their index at
 * the end, which a pipe cannot seek to.
 */
export const ffmpegConverter: Converter = async (input, options) => {
  const dir = await mkdtemp(join(tmpdir(), "zs-speech-"));
  const source = join(dir, "in.bin");
  const target = join(dir, "out.ogg");
  try {
    await writeFile(source, input);
    const args = [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
      "-i", source,
      "-map", "0:a:0", "-vn", "-sn", "-dn",
      "-t", String(Math.ceil(options.maxSeconds)),
      "-ac", "1", "-ar", "16000",
      "-c:a", "libopus", "-b:a", "24k", "-application", "voip", "-compression_level", "2",
      "-f", "ogg", target,
    ];
    await new Promise<void>((resolve, reject) => {
      execFile(options.ffmpegPath ?? "ffmpeg", args, { timeout: options.timeoutMs ?? 120_000, maxBuffer: 1_000_000 }, (error, _stdout, stderr) => {
        if (!error) return resolve();
        const failure = error as NodeJS.ErrnoException & { killed?: boolean };
        if (failure.code === "ENOENT") {
          return reject(new SpeechError("not-configured", `ffmpeg not found (${options.ffmpegPath ?? "ffmpeg"}); install it in the image`));
        }
        if (failure.killed) return reject(new SpeechError("timeout", "ffmpeg timed out converting the audio"));
        if (NO_AUDIO.test(stderr)) return reject(new NoAudioError());
        reject(new SpeechError("unsupported-audio", `ffmpeg could not read the media: ${stderr.trim().slice(0, 300)}`));
      });
    });
    const out = await readFile(target);
    return out.length > 0 ? out : null;
  } catch (error) {
    if (error instanceof NoAudioError) return null;
    throw error;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

class NoAudioError extends Error {}

export type PcmEncodeOptions = {
  /** Sample rate of the signed 16-bit little-endian mono PCM. */
  sampleRate: number;
  /** Speaking rate applied with `atempo` (pitch kept). Omit or 1 for none. */
  tempo?: number;
  ffmpegPath?: string;
  timeoutMs?: number;
};

/** Encodes mono 16-bit PCM as WhatsApp voice audio: mono 48 kHz Ogg Opus. */
export type PcmEncoder = (pcm: Buffer, options: PcmEncodeOptions) => Promise<Buffer>;

/** ffmpeg PCM encoder: stdin in, stdout out, about 32 kbps like the Cloud TTS notes it replaces. */
export const ffmpegPcmEncoder: PcmEncoder = (pcm, options) =>
  new Promise<Buffer>((resolve, reject) => {
    const args = [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-y",
      "-f", "s16le", "-ar", String(options.sampleRate), "-ac", "1", "-i", "pipe:0",
      ...(options.tempo && options.tempo !== 1 ? ["-af", `atempo=${options.tempo}`] : []),
      "-ac", "1", "-ar", "48000", "-c:a", "libopus", "-b:a", "32k", "-application", "voip",
      "-f", "ogg", "pipe:1",
    ];
    const child = spawn(options.ffmpegPath ?? "ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new SpeechError("timeout", "ffmpeg timed out encoding the voice note"));
    }, options.timeoutMs ?? 60_000);
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => { if (err.length < 2000) err += chunk.toString(); });
    child.on("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      reject(error.code === "ENOENT" ? new SpeechError("not-configured", `ffmpeg not found (${options.ffmpegPath ?? "ffmpeg"}); install it in the image`) : error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && out.length) return resolve(Buffer.concat(out));
      reject(new SpeechError("provider-error", `ffmpeg could not encode the voice note: ${err.trim().slice(0, 300)}`));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(pcm);
  });
