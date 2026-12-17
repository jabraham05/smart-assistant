// Process-level wiring for the auth service: one store, one startup run
// (retried after a failure, so a database outage at boot fails closed and
// recovers), and the internal headers proxy.ts sets for route handlers.
import { configFromEnv, startup, type AuthConfig } from "./service";
import { PgAuthStore, poolFromEnv } from "./store-pg";
import type { AuthStore } from "./store";

// Set by proxy.ts only, after verifying the credential. proxy.ts deletes any
// client-supplied copies first, so a route handler can trust them.
export const PRINCIPAL_HEADER = "x-amy-principal";
export const CREDENTIAL_ID_HEADER = "x-amy-credential-id";
export const CREDENTIAL_KIND_HEADER = "x-amy-credential-kind";
export const INTERNAL_HEADERS = [PRINCIPAL_HEADER, CREDENTIAL_ID_HEADER, CREDENTIAL_KIND_HEADER];

let store: AuthStore | null = null;
let ready: Promise<{ cfg: AuthConfig; csrfSecret: string }> | null = null;

export function getStore(): AuthStore {
  store ??= new PgAuthStore(poolFromEnv());
  return store;
}

/** Config + startup (password-change revocation, CSRF secret). Throws if the store is down or config is missing. */
export function getAuthRuntime(): Promise<{ cfg: AuthConfig; csrfSecret: string; store: AuthStore }> {
  if (!ready) {
    ready = (async () => {
      const cfg = configFromEnv();
      const { csrfSecret, revoked } = await startup(getStore(), process.env.AMY_AUTH_PASSWORD!, new Date());
      if (revoked) console.warn(`auth: password changed, revoked ${revoked} credential(s)`);
      return { cfg, csrfSecret };
    })();
    ready.catch(() => { ready = null; });
  }
  return ready.then((r) => ({ ...r, store: getStore() }));
}

export interface RequestAuth {
  principal: string;
  credentialId: string;
  kind: "browser" | "ios";
}

/** The verified principal proxy.ts attached to this request, or null (the route must then refuse). */
export function requestAuth(req: Request): RequestAuth | null {
  const principal = req.headers.get(PRINCIPAL_HEADER);
  const credentialId = req.headers.get(CREDENTIAL_ID_HEADER);
  const kind = req.headers.get(CREDENTIAL_KIND_HEADER);
  if (!principal || !credentialId || (kind !== "browser" && kind !== "ios")) return null;
  return { principal, credentialId, kind };
}

/**
 * The client address for login-abuse counting (§3.7.2). chat-ui has no
 * trusted reverse proxy: Next fills x-forwarded-for from the socket only when
 * the client didn't send one, so a client can choose this value. The per-
 * address limit is therefore advisory; the global slowdown is the backstop.
 */
export function sourceAddress(req: Request): string {
  const xff = req.headers.get("x-forwarded-for");
  const first = xff?.split(",")[0]?.trim();
  return first ? first.slice(0, 64) : "unknown";
}
