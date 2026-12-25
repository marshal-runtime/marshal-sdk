/**
 * Where each word of a text begins. Chinese, Japanese and Thai put no space between words, so counted by spaces a whole sentence of theirs is one word and nothing
 * said after its first moment would be new.
 */
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : undefined;

export function wordStarts(text: string): number[] {
  if (!segmenter) return [...text.matchAll(/\S+/g)].map(({ index }) => index);
  return [...segmenter.segment(text)].flatMap(({ isWordLike, index }) => (isWordLike ? [index] : []));
}

/**
 * What a text says after the words of an earlier reading of its beginning. A stretch of talk is written again and again, better understood each time, so its beginning may
 * read a little differently and have a word more or less: it ends where it differs least from the earlier reading.
 */
export function afterWords(earlier: string, text: string): string {
  const read = (said: string) => wordStarts(said).map((from, at, starts) => said.slice(from, starts[at + 1]).toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""));
  const [was, now] = [read(earlier), read(text)];
  let differs = now.map((_, at) => at).concat(now.length);
  for (const [row, word] of was.entries()) {
    const next = [row + 1];
    for (const [at, other] of now.entries()) next.push(Math.min(differs[at]! + (word === other ? 0 : 1), differs[at + 1]! + 1, next[at]! + 1));
    differs = next;
  }
  const least = Math.min(...differs);
  const ends = differs.flatMap((count, at) => (count === least ? [at] : [])).sort((a, b) => Math.abs(a - was.length) - Math.abs(b - was.length))[0] ?? 0;
  return ends < now.length ? text.slice(wordStarts(text)[ends]) : "";
}
