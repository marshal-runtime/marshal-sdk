// The runs' bucket read through the signed-in person's organization, for the cloud app host: it has no gcloud login. The
// organization's server reads the bucket itself (zyg-agents docs/org-broker.md, /v1/broker/sdk-runs) and answers org admins.
import { gunzipSync } from "node:zlib";

const ORG_BROKER_FETCH = Symbol.for("@marshal/org:broker-fetch");
type OrgFetch = (path: string, init?: { method: string; headers: Record<string, string>; body: string }) => Promise<{ status: number; body: string }>;
let orgFetch: OrgFetch | undefined;

/** One read may name this many objects. */
const BATCH = 200;
const GATHER_MS = 5;

export function connectOrg(services: { tryGet<T>(token: symbol): T | undefined } | undefined): void {
  orgFetch = services?.tryGet<OrgFetch>(ORG_BROKER_FETCH);
}

/** Whether this is the cloud app host, which sets APP_HOST_ROOT. */
export const inCloud = (): boolean => process.env.APP_HOST_ROOT !== undefined;

async function ask<T>(path: string, body?: unknown): Promise<T> {
  if (!orgFetch) throw new Error("this Marshal has no organization sign-in for extensions");
  const response = await orgFetch(`/v1/broker/sdk-runs/${path}`, body === undefined ? undefined : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (response.status === 200) return JSON.parse(response.body) as T;
  const error = String((JSON.parse(response.body) as { error?: string }).error ?? "no reason");
  if (response.status === 503) throw new Error("The cloud runs are not available from the cloud yet. They open in Marshal on the Mac.");
  throw new Error(error === "not-allowed" ? "Your organization opens the cloud runs only to its admins." : `your organization answered ${response.status} (${error})`);
}

/** Every object under a prefix, or one page of folders deep with the delimiter "/". */
export async function orgList(prefix: string, delimiter = ""): Promise<{ name: string; size: number }[]> {
  const items: { name: string; size: number }[] = [];
  let pageToken = "";
  do {
    const page = await ask<{ items: { name: string; size: number }[]; nextPageToken?: string }>(`list?${new URLSearchParams({ prefix, delimiter, pageToken })}`);
    items.push(...page.items);
    pageToken = page.nextPageToken ?? "";
  } while (pageToken);
  return items;
}

export interface OrgObject {
  data: Buffer;
  generation: string;
}
type Waiting = { name: string; resolve: (object: OrgObject | undefined) => void; reject: (error: unknown) => void };
let waiting: Waiting[] = [];

async function readBatch(batch: Waiting[]): Promise<void> {
  try {
    const answer = await ask<{ objects: Record<string, { generation: string; gzip: string } | null>; later: string[]; tooLarge: string[] }>("read", { names: batch.map((entry) => entry.name) });
    const later = new Set(answer.later);
    const next: Waiting[] = [];
    for (const entry of batch) {
      const found = answer.objects[entry.name];
      if (later.has(entry.name)) next.push(entry);
      else if (answer.tooLarge.includes(entry.name)) entry.reject(new Error(`${entry.name} is too large to open here; it opens on the Mac.`));
      else entry.resolve(found ? { generation: found.generation, data: gunzipSync(Buffer.from(found.gzip, "base64")) } : undefined);
    }
    if (next.length) await readBatch(next);
  } catch (error) {
    for (const entry of batch) entry.reject(error);
  }
}

/** One object, undefined when there is none. Reads asked for together travel in one call: the organization counts calls, not objects. */
export function orgObject(name: string): Promise<OrgObject | undefined> {
  return new Promise((resolve, reject) => {
    waiting.push({ name, resolve, reject });
    if (waiting.length > 1) return;
    setTimeout(() => {
      const all = waiting;
      waiting = [];
      for (let at = 0; at < all.length; at += BATCH) void readBatch(all.slice(at, at + BATCH));
    }, GATHER_MS);
  });
}
