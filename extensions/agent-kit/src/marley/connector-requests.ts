// Extract of zygstinct apps/agent-server/src/connector-requests.ts at 854edecba: only canonical, safeName.
/** A name with every separator, space, punctuation mark and diacritic removed, lower case: `Google-Ads`, `google.ads` and `googleads` are the same name. */
export const canonical = (value: string): string => value.normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

const unsafe = (code: number): boolean => code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);

const spaced = (value: string): string => Array.from(value, (char) => (unsafe(char.codePointAt(0)!) ? " " : char)).join("");

const clean = (value: string, max: number) => spaced(value).replace(/\s+/g, " ").trim().slice(0, max);

/**
 * The source's name as shown in the fixed line (the server's own text, which the channel layer parses for tags and links): a short run of
 * letters, digits, spaces and . & ' + _ ( ) - only, so no markup, no link and no tag can ride in it. Anything else falls back to the slug.
 */
export function safeName(raw: string, slug: string | null): string {
  const cleaned = clean(raw, 60);
  const plain = /^[\p{L}\p{N}][\p{L}\p{N} .&'+_()-]*$/u.test(cleaned) && !/[\p{L}\p{N}]\.[\p{L}]{2,}|www/iu.test(cleaned) && !/\b(?:https?|ftp|file|voice|react)\b/iu.test(cleaned);
  return plain ? cleaned : slug ?? "";
}
