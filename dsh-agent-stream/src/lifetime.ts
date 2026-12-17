import type { Principal } from "@dsh-agent/contracts";

export function connectionLifetime(actor: Principal, sessionId: string, expiresAt: number, close: () => void) {
  const hardStop = Date.now() + 900_000;
  let timer: ReturnType<typeof setTimeout>, until = 0;
  function renew(identity: Principal, scope: string, expires: number) {
    const now = Date.now();
    const next = Math.min(hardStop, expires * 1000, now + 60_000);
    if (scope !== sessionId || identity.uid !== actor.uid || identity.tenantId !== actor.tenantId ||
        (until && now >= until) || !Number.isFinite(next) || next <= now) return false;
    if (next > until) {
      until = next;
      clearTimeout(timer);
      timer = setTimeout(close, until - now);
    }
    return true;
  }
  renew(actor, sessionId, expiresAt);
  return { renew, expired: () => Date.now() >= until, stop: () => clearTimeout(timer) };
}
