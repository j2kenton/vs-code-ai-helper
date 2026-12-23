/**
 * bugs10 item 6: a long pause reason made the task unopenable.
 *
 * When every model in a stage's chain failed, `pauseTaskWithReason` saved `pausedReason` with the providers' full
 * error texts (2,492 characters on 2026-11-26), and the task-progress loader refuses a `pausedReason` over 2,000
 * characters, so the task showed "needs recovery — invalidFieldValue" and could not be opened. The writer now cuts
 * the reason to the limit, and the loader trims an over-long one instead of refusing it. The full provider errors
 * belong in the run log or the card's evidence.
 *
 * No imports, so both the writer and the decoder can use it without a cycle.
 */

/** The loader's bound on `pausedReason` (taskProgressDecoderV1, `case "pausedReason"`). */
export const PAUSED_REASON_MAX_CHARS_V1 = 2000;

/** Keeps the start of the reason and ends it with "…" when it is over the limit; otherwise returns it unchanged. */
export function capPausedReasonV1(reason: string): string {
  if (reason.length <= PAUSED_REASON_MAX_CHARS_V1) {return reason;}
  return `${reason.slice(0, PAUSED_REASON_MAX_CHARS_V1 - 1)}…`;
}
