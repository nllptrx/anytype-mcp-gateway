export const SPACES_EMPTY = "No spaces available";
export const SPACES_UNAVAILABLE = "No spaces available right now.";
export const SPACE_SERVICE_UNAVAILABLE =
  "Space service is temporarily unavailable — please try again in a moment.";

const TRANSIENT =
  /fetch failed|unreachable|econnrefused|econnreset|etimedout|enotfound|enotconn|network|socket|aborted|timeout|eai_again|ehostunreach|econnaborted/i;

export function isTransientSpaceError(message: string): boolean {
  return TRANSIENT.test(message);
}

/** Friendly copy for listing spaces (empty table, never raw helper errors). */
export function spacesListEmptyMessage(errorMessage?: string | null): string {
  if (errorMessage && isTransientSpaceError(errorMessage)) {
    return SPACES_UNAVAILABLE;
  }
  if (errorMessage) {
    return SPACES_UNAVAILABLE;
  }
  return SPACES_EMPTY;
}

/** Keep Join/Leave errors explicit, but never leak raw `fetch failed`. */
export function friendlySpaceActionError(message: string): string {
  if (isTransientSpaceError(message) || /fetch failed/i.test(message)) {
    return SPACE_SERVICE_UNAVAILABLE;
  }
  return message;
}
