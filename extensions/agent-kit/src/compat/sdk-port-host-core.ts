// The core entry's view of `@zygstinct/marshal-sdk-port/host`: only the Antigravity bridge's source (sandbox/runtime-bridges.ts hashes it). The host itself
// (createMarshalHost) needs the provider layer, which only a host entry brings, so the core entry never reaches it.
export { ANTIGRAVITY_BRIDGE_SOURCE } from "../../../../packages/providers/src/backend/antigravity/bridge-source.js";
