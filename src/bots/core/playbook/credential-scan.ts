/**
 * Credential formats a playbook rule must never carry: a grammar check on prefixes, not a judgement of meaning. za scans with
 * secretlint's recommended preset; the SDK has no such dependency, so this is the same list the Slack front uses for outgoing text.
 */
const FORMATS: readonly (readonly [string, RegExp])[] = [
  ["slack-token", /\bxox[abposr]-[A-Za-z0-9-]{8,}/],
  ["slack-app-token", /\bxapp-[0-9]-[A-Za-z0-9-]{8,}/],
  ["github-token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/],
  ["github-pat", /\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ["google-oauth", /\bya29\.[A-Za-z0-9_-]{20,}/],
  ["google-api-key", /\bAIza[A-Za-z0-9_-]{30,}/],
  ["aws-key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["private-key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ["bearer-url-credentials", /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i],
];

/** The name of the credential format `text` contains, or undefined. The match itself is never returned. */
export function credentialFormat(text: string): string | undefined {
  for (const [name, pattern] of FORMATS) if (pattern.test(text)) return name;
  return undefined;
}
