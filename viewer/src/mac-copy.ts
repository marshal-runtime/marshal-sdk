// What the viewer reads from folders on the Mac (its local runs, the procedure records, which clouds it lists) kept as a copy in
// a private organization room, and put back at the same ~ paths in the cloud app host, whose home is the person's own. So the
// folder host reads the copy as it reads the Mac. The Mac's files are only read. Tokens and linked hosts are never copied.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { configuredProcedures } from "./procedures";
import { expandHome, findStores, runFolderOf } from "./store";

type Row = Record<string, any>;
interface Rooms {
  execute?: (request: Row, invocation: unknown) => Promise<{ status: string; error?: { message?: string }; result?: { output?: any } }>;
}

const KIND = "mac-copy";
const ROOM_KIND = `@omer/marshal-sdk-sessions/${KIND}`;
const WORKSPACE = "ws:zyg";
const SETTINGS = "settings";
const ARRIVAL_MS = 15_000;
const NOT_COPIED = "The Mac has not copied its runs yet: open SDK sessions there once.";
/** The settings the cloud needs; hosts (their tokens), the review API and the cache folder stay on the Mac. */
const COPIED_SETTINGS = ["roots", "pullRoot", "cloud", "procedures", "person"];

interface Part {
  name: string;
  files: string[];
  /** Text to copy that is no file. */
  text?: string;
}

const tilde = (file: string): string => (file.startsWith(os.homedir() + path.sep) ? `~${file.slice(os.homedir().length)}` : file);
const under = (folder: string, keep: (relative: string) => boolean): string[] => {
  if (!fs.existsSync(folder)) return [];
  return (fs.readdirSync(folder, { recursive: true }) as string[]).filter(keep).map((relative) => path.join(folder, relative)).filter((file) => fs.statSync(file).isFile());
};

function partsOf(configuration: Row | undefined, roots: readonly string[], pullRoot: string): Part[] {
  const settings = Object.fromEntries(COPIED_SETTINGS.filter((key) => configuration?.[key] !== undefined).map((key) => [key, configuration![key]]));
  const pulled = expandHome(pullRoot);
  const parts: Part[] = [{ name: SETTINGS, text: JSON.stringify(settings), files: fs.existsSync(pulled) ? fs.readdirSync(pulled).filter((name) => /^cloud-(discovered-.*|links)\.json$/.test(name)).map((name) => path.join(pulled, name)) : [] }];
  for (const store of findStores(roots)) {
    const pages = ["data", "page-studio"].flatMap((folder) => under(path.join(runFolderOf(store), folder, "pages"), (name) => name.endsWith(".json")));
    parts.push({ name: tilde(store), files: [...under(store, (name) => /(^|\/)(index\.json|decisions\.jsonl|transcript\.jsonl|events\.jsonl)$/.test(name)), ...pages] });
  }
  const sources = new Set(configuredProcedures(configuration).flatMap((group) => group.sources).filter((source) => !source.startsWith("gs://")));
  for (const source of sources) {
    const files = under(path.join(expandHome(source), "runs"), (name) => /(^|\/)summary\.json$|\/sessions\/[^/]+\.jsonl$/.test(name));
    if (files.length) parts.push({ name: tilde(expandHome(source)), files });
  }
  return parts;
}

const versionOf = ({ files, text }: Part): string => {
  const hash = createHash("sha256").update(text ?? "");
  for (const file of files) {
    const { mtimeMs, size } = fs.statSync(file);
    hash.update(`\n${tilde(file)} ${mtimeMs} ${size}`);
  }
  return hash.digest("hex");
};

const roomsOf = (context: Rooms, invocation: unknown) => async (operation: string, input: Row): Promise<any> => {
  if (!context.execute) throw new Error("This Marshal has no organization rooms.");
  const answer = await context.execute({ protocolVersion: "1.0.0", targetType: "operation", target: `marshal.org.rooms.${operation}`, input }, invocation);
  const output = answer.result?.output;
  if (answer.status !== "success" || !output?.ok) throw new Error(`Rooms: ${output?.error ?? answer.error?.message ?? "unavailable"}`);
  return output;
};

/** The person's room with everything in it; undefined when they have none. */
async function openRoom(rooms: ReturnType<typeof roomsOf>): Promise<{ roomId: string; parts: Map<string, Row> } | undefined> {
  const me = (await rooms("identity", {})).identity.person;
  const [roomId] = ((await rooms("list", { kind: ROOM_KIND })).rooms as Row[]).filter((room) => room.owner === me).map((room) => String(room.id)).sort();
  if (!roomId) return undefined;
  await rooms("open", { roomId });
  for (const until = Date.now() + ARRIVAL_MS; ; ) {
    const read = await rooms("query", { roomId });
    if (read.synced) return { roomId, parts: new Map((read.records as Row[]).map((record) => [String(record.fields.name), record.fields as Row])) };
    if (Date.now() > until) throw new Error("Rooms: the Mac's copy is still arriving.");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

const copied = new Map<string, string>();
/** On the Mac: copies what changed since the last copy. Says when the copy was current, or why it is not; the Mac's own screens do not depend on it. */
export async function copyToRoom(context: Rooms & { configuration?: Row }, invocation: unknown, roots: readonly string[], pullRoot: string): Promise<{ currentAt: string } | { error: string }> {
  try {
    const parts = partsOf(context.configuration, roots, pullRoot).map((part) => ({ ...part, version: versionOf(part) }));
    const gone = [...copied.keys()].filter((name) => !parts.some((part) => part.name === name));
    if (gone.length || parts.some((part) => copied.get(part.name) !== part.version)) {
      const rooms = roomsOf(context, invocation);
      const room = (await openRoom(rooms)) ?? { roomId: String((await rooms("create", { kind: KIND, workspaceId: WORKSPACE, title: "SDK sessions of this Mac" })).room.id), parts: new Map<string, Row>() };
      const keyOf = (name: string) => `part:${createHash("sha256").update(name).digest("hex").slice(0, 32)}`;
      for (const part of parts) {
        if (room.parts.get(part.name)?.version !== part.version) {
          const file = path.join(os.tmpdir(), `sdk-sessions-copy-${process.pid}-${part.version.slice(0, 16)}.json`);
          fs.writeFileSync(file, JSON.stringify({ text: part.text, files: Object.fromEntries(part.files.map((name) => [tilde(name), fs.readFileSync(name, "utf8")])) }), { mode: 0o600 });
          try {
            const { ref } = await rooms("files.put", { roomId: room.roomId, path: file, contentType: "application/json" });
            await rooms("set", { roomId: room.roomId, key: keyOf(part.name), fields: { name: part.name, version: part.version, content: ref } });
          } finally {
            fs.rmSync(file, { force: true });
          }
        }
        copied.set(part.name, part.version);
      }
      // A run folder removed on the Mac leaves the lists there, so it leaves the copy's too.
      for (const [name, fields] of room.parts) {
        if (parts.some((part) => part.name === name) || fields.version === "") continue;
        await rooms("set", { roomId: room.roomId, key: keyOf(name), fields: { ...fields, version: "" } });
      }
      for (const name of gone) copied.delete(name);
    }
    return { currentAt: new Date().toISOString() };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

/** Where a copied file goes in the cloud: the same ~ path, never outside the person's home there. */
function placeOf(name: string): string {
  const file = path.resolve(expandHome(name));
  if (!name.startsWith("~/") || !file.startsWith(os.homedir() + path.sep)) throw new Error(`The Mac's copy names a file outside its home: ${name}`);
  return file;
}

const restored = new Map<string, { version: string; files: string[] }>();
let settings: Row | undefined;
let restoring: Promise<Row> | undefined;
let restoredAt = 0;
const RESTORE_EVERY_MS = 20_000;

async function restore(context: Rooms, invocation: unknown): Promise<Row> {
  const rooms = roomsOf(context, invocation);
  const room = await openRoom(rooms);
  if (!room) throw new Error(NOT_COPIED);
  for (const [name, fields] of room.parts) {
    const was = restored.get(name);
    if (was?.version === fields.version) continue;
    const copy = fields.version === "" ? { files: {} } : (JSON.parse(fs.readFileSync((await rooms("files.path", { roomId: room.roomId, ref: fields.content })).path, "utf8")) as { text?: string; files: Record<string, string> });
    const files = Object.keys(copy.files).map(placeOf);
    for (const file of was?.files ?? []) if (!files.includes(file)) fs.rmSync(file, { force: true });
    for (const [index, text] of Object.values(copy.files).entries()) {
      fs.mkdirSync(path.dirname(files[index]!), { recursive: true });
      fs.writeFileSync(files[index]!, text, { mode: 0o600 });
    }
    if (name === SETTINGS) settings = JSON.parse(copy.text ?? "{}") as Row;
    restored.set(name, { version: String(fields.version), files });
  }
  restoredAt = Date.now();
  return settings ?? {};
}

/** In the cloud: puts the Mac's copy back and answers its settings. */
export function restoreFromRoom(context: Rooms, invocation: unknown): Promise<Row> {
  if (settings && Date.now() - restoredAt < RESTORE_EVERY_MS) return Promise.resolve(settings);
  return (restoring ??= restore(context, invocation).finally(() => {
    restoring = undefined;
  }));
}
