export const DAY_MS = 86_400_000;

const MAX_LEAD_MS = 1_000;
let lastCreatedAt = 0;

/**
 * Now, as an ISO timestamp this process never hands out twice: a row made in the same millisecond as the one
 * before it takes the next millisecond, so rows listed by created_at keep the order this process made them in.
 */
export function creationTime(): string {
  const now = Date.now();
  // WHY: a clock set back by more than MAX_LEAD_MS is trusted again rather than outrun with ever later stamps.
  lastCreatedAt = now > lastCreatedAt || lastCreatedAt - now > MAX_LEAD_MS ? now : lastCreatedAt + 1;
  return new Date(lastCreatedAt).toISOString();
}
