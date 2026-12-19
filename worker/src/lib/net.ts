// Network failures that are worth trying again: the connection dropped or never opened, so the
// other side most likely never acted on the request. 19 Dec 2026: a Telegram message after WF4's
// Instagram run died on "read ECONNRESET" after 0 s and the whole run was reported as failed.
const CODES = /\b(ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT)\b|socket hang up|other side closed/i;

export function isNetworkError(e: any): boolean {
  if (!e) return false;
  const c = e.cause;
  const text = [e.code, e.message, c?.code, c?.message, c?.cause?.code].filter(Boolean).join(' ');
  return CODES.test(text);
}

/** "fetch failed" says nothing on its own; add the low-level reason (ECONNRESET, EAI_AGAIN...). */
export function netReason(e: any): string {
  const c = e?.cause;
  return c ? [c.code, c.message].filter(Boolean).join(' ') : '';
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
