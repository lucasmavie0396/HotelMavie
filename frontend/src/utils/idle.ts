export const IDLE_LIMIT_MS = 5 * 60_000;
export const IDLE_WARNING_MS = 30_000;

const ACTIVITY_KEY = 'mavie-hgest-activity';

export function markActivity(at = Date.now()) {
  try {
    sessionStorage.setItem(ACTIVITY_KEY, String(at));
  } catch {}
}

export function lastActivity() {
  try {
    const value = Number(sessionStorage.getItem(ACTIVITY_KEY));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

export function clearActivity() {
  try {
    sessionStorage.removeItem(ACTIVITY_KEY);
  } catch {}
}

export function idleExpired(now = Date.now()) {
  const last = lastActivity();
  return last !== null && now - last >= IDLE_LIMIT_MS;
}
