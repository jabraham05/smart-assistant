"use client";

// ID-0 step 3 browser glue (docs/memory-wp-id-0-auth-contract.md §3.7.1, §3.7.3):
//  - every same-origin state-changing fetch carries X-CSRF-Token, echoed
//    from the amy_csrf cookie (the server checks it against the session);
//  - a 401 from an API route (expired, revoked or legacy credential) sends
//    the browser to /login instead of leaving a broken page.
// Installed once at module load, before any component fetches.

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const PATCHED = Symbol.for("amy.authFetch");

function csrfCookie(): string | null {
  const m = document.cookie.match(/(?:^|;\s*)amy_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

function install() {
  if (typeof window === "undefined") return;
  const w = window as unknown as Record<symbol, boolean>;
  if (w[PATCHED]) return;
  w[PATCHED] = true;
  const original = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = input instanceof Request ? input.url : String(input);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const url = new URL(rawUrl, window.location.href);
    const sameOrigin = url.origin === window.location.origin;
    if (sameOrigin && MUTATING.has(method)) {
      const token = csrfCookie();
      if (token) {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        headers.set("x-csrf-token", token);
        init = { ...init, headers };
      }
    }
    const res = await original(input, init);
    if (
      res.status === 401 &&
      sameOrigin &&
      url.pathname.startsWith("/api/") &&
      url.pathname !== "/api/auth/login" &&
      window.location.pathname !== "/login"
    ) {
      window.location.href = `/login?from=${encodeURIComponent(window.location.pathname)}`;
    }
    return res;
  };
}

install();

export function AuthFetch() {
  return null;
}
