export type AttemptStatus =
  | "queued"
  | "dispatched"
  | "running"
  | "succeeded"
  | "failed"
  | "escalated"
  | "cancelled";

export interface AttemptState {
  status: AttemptStatus;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
}

export function initialAttempt(maxAttempts = 3): AttemptState {
  if (maxAttempts < 1 || maxAttempts > 3) {
    throw new Error("max_attempts must be between 1 and 3");
  }
  return { status: "queued", attempts: 0, maxAttempts, lastError: null };
}

export function canDispatch(job: AttemptState): boolean {
  return job.status === "queued" && job.attempts < job.maxAttempts;
}

export function beginAttempt(job: AttemptState): AttemptState {
  if (!canDispatch(job)) {
    throw new Error("job cannot be dispatched");
  }
  return { ...job, attempts: job.attempts + 1, status: "dispatched", lastError: null };
}

export function finishSuccess(job: AttemptState): AttemptState {
  return { ...job, status: "succeeded", lastError: null };
}

export function finishFailure(
  job: AttemptState,
  error: string,
): { job: AttemptState; escalate: boolean } {
  if (job.attempts >= job.maxAttempts) {
    return { job: { ...job, status: "escalated", lastError: error }, escalate: true };
  }
  return { job: { ...job, status: "queued", lastError: error }, escalate: false };
}
