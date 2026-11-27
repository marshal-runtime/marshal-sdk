// Extract of zygstinct apps/agent-server/src/state/metric-revisions.ts at 854edecba: only jobRevisionNote, REVISION_NOTE_HEADER.
/**
 * When a house metric's definition changed in production. A figure for it that the brand's sheet holds from before that time was computed the old way,
 * and the sheet is what a chat and the composer answer from in seconds: on 2026-11-24 production kept answering "blended ROAS about 1.07" (the
 * paid-credited ratio) from a sheet line a background check wrote at 12:05 UTC, before the definition fix (#2185, MLY-842) was released, while the
 * shop's blended ROAS was about 2.95. Each revision is shown on the sheet while it is recent, and every section last written before it is marked.
 * `at` is when production started using the new definition (a time after the release finished, never before it: an early time leaves old lines unmarked).
 */
export interface MetricRevision {
  /** The metric as people and the sheet name it. */
  metric: string;
  /** When production started using the new definition (ms). */
  at: number;
  /** What it is now. */
  now: string;
  /** What lines written before `at` mean by it, and the name that figure has now. */
  was: string;
}

export const METRIC_REVISIONS: readonly MetricRevision[] = [
  {
    metric: "blended ROAS",
    at: Date.parse("2026-11-24T15:20:00Z"),
    now: "all the shop's revenue (every order and channel, organic and untracked included, net of refunds) / total paid ad spend of the same window",
    was: "only the revenue tracking credits to paid channels / spend, which is now called attributed ROAS",
  },
  {
    metric: "NC ROAS and NC CPA",
    at: Date.parse("2026-11-24T19:30:00Z"),
    now: "every channel's new-customer revenue and orders (organic and untracked included) against total paid ad spend",
    was: "only the new customers tracking credits to paid channels, which are now attributed NC ROAS and attributed NC CPA",
  },
];

/** The note's own first words: the composer's prompt names them (outbox/composer.ts COMPOSE_SYSTEM), so the two cannot drift. */
export const REVISION_NOTE_HEADER = "[Definitions changed]";

/** How long a revision is shown after it: by then the sheet's sections have been re-measured or curated many times. */
export const REVISION_SHOWN_MS = 30 * 86_400_000;

const utc = (ms: number): string => new Date(ms).toISOString().slice(0, 16).replace("T", " ");

/** The revisions in effect and still recent at `now` (within `shownMs`) that something written at `writtenAt` predates. */
export function revisionsAfter(writtenAt: number, now: number, revisions: readonly MetricRevision[] = METRIC_REVISIONS, shownMs = REVISION_SHOWN_MS): MetricRevision[] {
  return revisions.filter((revision) => revision.at <= now && now - revision.at <= shownMs && writtenAt < revision.at);
}

/**
 * The server's line under a wake-up or event job set before a definition changed, or null. A job's prompt is fixed when it is set and can spell out a
 * formula: Hadar's daily scorecard (set 2026-11-19) says "blended ROAS = sum(orders_ltno_conversion_value)/spend" and wrote the 1.07 line every morning.
 * Shown for as long as the job lives, since its prompt never changes.
 */
export function jobRevisionNote(setAt: number, now: number, revisions: readonly MetricRevision[] = METRIC_REVISIONS): string | null {
  const changed = revisionsAfter(setAt, now, revisions, Number.POSITIVE_INFINITY);
  if (!changed.length) return null;
  const lines = changed.map((revision) => `- ${revision.metric}, since ${utc(revision.at)} UTC: ${revision.now} (what the job may call it is ${revision.was}).`);
  return `${REVISION_NOTE_HEADER} This job was set before these definitions changed. Compute each one as defined here, whatever formula the job spells out, and name the old figure only as what it is called now:\n${lines.join("\n")}`;
}
