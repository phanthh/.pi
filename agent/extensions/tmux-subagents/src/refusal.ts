/** Provider error text only; never scan the child's prose for refusal triggers. */
const REFUSAL_PATTERNS = [
  /flagged for possible cybersecurity risk/i,
  /\bcontent.?filter(?:ing)?\b/i,
  /\bsafety.?(system|policy)\b/i,
  /\binvalid_prompt\b/i,
];
// Treat underscores as separators too (e.g. insufficient_quota, rate_limit_exceeded).
const NON_REFUSAL = /(?:^|[^a-z0-9])(?:unauthorized|unauthenticated|forbidden|authentication|authorization|invalid.?api.?key|invalid.?token|expired.?token|token.?expired|quota|rate.?limit(?:ed|ing)?|insufficient.?credits?|billing|timeout|timed.?out|econn\w*|enotfound|network|401|403|429|5\d\d)(?:$|[^a-z0-9])/i;

/** Tight transient provider failure; retry the same model/session, never switch models. */
export function isRetryableModelAccessError(error: string): boolean {
  return /unable to verify model access right now\.\s*please retry\.?/i.test(error);
}

/** Subscription usage limit reached; plain rate limits (429) are transient and do not match. */
export function isUsageLimit(error: string): boolean {
  return /\busage limit\b/i.test(error);
}

export function isProviderRefusal(error: string, rawStopReason?: string): boolean {
  // Claude names a refusal in the stop reason; its text is free and can contain any word.
  if (rawStopReason === "refusal" || rawStopReason === "sensitive") return true;
  return !NON_REFUSAL.test(error) && REFUSAL_PATTERNS.some((pattern) => pattern.test(error));
}
