// The loop breaker (DESIGN-v4 §7, M5.1): runaway protection per bot, all kinds of session together; it is not a budget.
export const BREAKER_LIMITS = { perDay: 200, perHour: 40 } as const;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export interface SessionStart {
  id: string;
  at: string;
}

export type BreakerState = { tripped: false } | { tripped: true; window: "hour" | "day"; count: number; limit: number };

/** Counts the starts of the last hour and day from the list the host keeps (pruned to a day). */
export function breakerState(starts: readonly SessionStart[], now: Date): BreakerState {
  const at = now.getTime();
  const hour = starts.filter((start) => at - Date.parse(start.at) < HOUR_MS).length;
  const day = starts.filter((start) => at - Date.parse(start.at) < DAY_MS).length;
  if (hour >= BREAKER_LIMITS.perHour) return { tripped: true, window: "hour", count: hour, limit: BREAKER_LIMITS.perHour };
  if (day >= BREAKER_LIMITS.perDay) return { tripped: true, window: "day", count: day, limit: BREAKER_LIMITS.perDay };
  return { tripped: false };
}

/** Adds a session once (by id) and drops what is older than a day. */
export function noteStart(starts: readonly SessionStart[], id: string, now: Date): SessionStart[] {
  const kept = starts.filter((start) => now.getTime() - Date.parse(start.at) < DAY_MS);
  return kept.some((start) => start.id === id) ? kept : [...kept, { id, at: now.toISOString() }];
}
