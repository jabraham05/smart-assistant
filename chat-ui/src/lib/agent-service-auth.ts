// ID-0 step 4 (docs/memory-wp-id-0-step4-callers.md): chat-ui's caller
// credential for agent-service, plus the principal of the credential the
// request was verified with (step 3, proxy.ts). Server-side only.
// AGENT_SERVICE_TOKEN unset => no Authorization header; agent-service in
// log mode records the call as missing_credential and still serves it.
export const PRINCIPAL_HEADER = "X-Amy-Principal";

export function agentServiceHeaders(principal?: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const token = process.env.AGENT_SERVICE_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (principal) headers[PRINCIPAL_HEADER] = principal;
  return headers;
}
