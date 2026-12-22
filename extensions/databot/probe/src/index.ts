// @zyg/databot-probe: test-only. One capability, probe.wait, so a run has something slow to wait on.
const VERSION = "0.1.0";
const PROTOCOL_VERSION = "1.0.0";

const descriptor = {
  protocolVersion: PROTOCOL_VERSION,
  name: "probe.wait",
  version: VERSION,
  title: "Wait",
  description: "Sleeps for the given seconds (at most 180) and returns. Test only.",
  tags: ["probe"],
  inputSchema: { type: "object", additionalProperties: false, properties: { seconds: { type: "number", minimum: 0, maximum: 180 } }, required: ["seconds"] },
  outputSchema: { type: "object", additionalProperties: false, properties: { ok: { type: "boolean" }, waited: { type: "number" }, error: { type: "string" } }, required: ["ok"] },
  permissions: [{ permission: "probe.wait", risk: "low" }],
};

export const CAPABILITY_NAMES = ["probe.wait"];

export function activate() {
  return {
    capabilityProviders: [
      {
        id: "@zyg/databot-probe",
        version: VERSION,
        list: () => [descriptor],
        get: (name: string) => (name === descriptor.name ? descriptor : undefined),
        async invoke(name: string, value: unknown) {
          if (name !== "probe.wait") throw new Error(`Unknown capability "${name}".`);
          const seconds = Math.min(Math.max(Number((value as { seconds?: unknown } | undefined)?.seconds ?? 0) || 0, 0), 180);
          await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
          return { output: { ok: true, waited: seconds } };
        },
      },
    ],
  };
}

export default { activate };
