// The bucket read through the organization, as the cloud app host reads it: many reads in one call, and what did not fit asked again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import { gcloud, gcsCat, gcsGlob, gcsRead } from "../src/gcs";
import { connectOrg } from "../src/org";

test("in the cloud the bucket is read through the organization, and nothing runs gcloud", async (t) => {
  process.env.APP_HOST_ROOT = "/app-host";
  t.after(() => delete process.env.APP_HOST_ROOT);
  const asked: { path: string; names?: string[] }[] = [];
  connectOrg({
    tryGet: () =>
      (async (path: string, init?: { body: string }) => {
        const names = init ? (JSON.parse(init.body) as { names: string[] }).names : undefined;
        asked.push({ path, ...(names ? { names } : {}) });
        if (!names) return { status: 200, body: JSON.stringify({ items: [{ name: "runs/1/a.json", size: 2 }, { name: "runs/1/deep/b.txt", size: 2 }] }) };
        const [first, ...later] = names;
        const object = first!.endsWith("missing.json") ? null : { generation: "7", gzip: gzipSync(first!).toString("base64") };
        return { status: 200, body: JSON.stringify({ objects: { [first!]: object }, later, tooLarge: [] }) };
      }) as never,
  });
  const [text, read, missing] = await Promise.all([gcsCat("gs://bucket/runs/1/a.json"), gcsRead("gs://bucket/runs/1/b.json"), gcsRead("gs://bucket/runs/1/missing.json")]);
  assert.equal(text, "runs/1/a.json");
  assert.deepEqual([read?.data.toString(), read?.generation, missing], ["runs/1/b.json", "7", undefined]);
  assert.deepEqual(asked.map((call) => call.names?.length), [3, 2, 1]);
  assert.deepEqual(await gcsGlob("gs://bucket/runs/**/*.json"), ["gs://bucket/runs/1/a.json"]);
  await assert.rejects(gcloud(["storage", "cp", "a", "b"]), /works on the Mac/);
});
