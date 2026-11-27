/**
 * Feature flags.
 *
 * Native history is gated off until the live compaction gate passes. The
 * default is deliberately off: an unverified hook-supplied window is silently
 * dropped by opencode, and a silent drop looks like a successful compaction
 * until the next turn is missing context.
 */
export function nativeHistoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.MUSE_NATIVE_HISTORY?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "on";
}

/**
 * Context-integrity renderer, on by default.
 *
 * `MUSE_CONTEXT_INTEGRITY=0` restores the old prefix fill for one release so
 * the two renderers can be diffed on the same prompt. The flag is about the
 * policy (which blocks survive), not about disclosure: disclosure has no
 * switch.
 */
export function contextIntegrityEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.MUSE_CONTEXT_INTEGRITY?.trim().toLowerCase();
  return value !== "0" && value !== "false" && value !== "off";
}
