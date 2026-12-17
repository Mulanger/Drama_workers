export interface SpendState {
  day: string;
  spentUsd: number;
  capUsd: number;
  breakerOpen: boolean;
}

export interface SpendJob {
  status: string;
  dispatchedAt: string | null;
  costUsd: number;
}

const CONSUMING = new Set(["dispatched", "running", "succeeded", "failed", "escalated"]);

export function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 10000) / 10000;
}

export function spendFromJobs(jobs: readonly SpendJob[], capUsd: number, now: Date): SpendState {
  const day = utcDay(now);
  let spentUsd = 0;
  for (const job of jobs) {
    if (!job.dispatchedAt || !CONSUMING.has(job.status)) continue;
    if (utcDay(new Date(job.dispatchedAt)) !== day) continue;
    spentUsd = roundMoney(spentUsd + job.costUsd);
  }
  return { day, spentUsd, capUsd, breakerOpen: spentUsd >= capUsd };
}

/**
 * Circuit breaker: a dispatch that would push the UTC day over the cap is
 * refused, and the breaker stays shut while the next job still does not fit.
 */
export function authorizeSpend(
  state: SpendState,
  costUsd: number,
  now: Date,
): { state: SpendState; allowed: boolean } {
  const day = utcDay(now);
  const base: SpendState =
    state.day === day ? state : { day, spentUsd: 0, capUsd: state.capUsd, breakerOpen: false };
  if (base.spentUsd + costUsd > base.capUsd) {
    return { state: { ...base, breakerOpen: true }, allowed: false };
  }
  const spentUsd = roundMoney(base.spentUsd + costUsd);
  return {
    state: { day, spentUsd, capUsd: base.capUsd, breakerOpen: spentUsd >= base.capUsd },
    allowed: true,
  };
}
