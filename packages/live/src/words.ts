/**
 * Where each word of a text begins. Chinese, Japanese and Thai put no space between words, so counted by spaces a whole sentence of theirs is one word and nothing
 * said after its first moment would be new.
 */
const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "word" }) : undefined;

export function wordStarts(text: string): number[] {
  if (!segmenter) return [...text.matchAll(/\S+/g)].map(({ index }) => index);
  return [...segmenter.segment(text)].flatMap(({ isWordLike, index }) => (isWordLike ? [index] : []));
}
