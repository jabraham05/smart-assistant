// SSE passthrough from event-bus's GET /display/stream (internal-only, no
// published port) to the display page - see docs/amy-display.md.
const EVENT_BUS_URL = process.env.EVENT_BUS_URL ?? "http://event-bus:3004";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  let upstream: Response;
  try {
    upstream = await fetch(`${EVENT_BUS_URL}/display/stream`, { signal: request.signal, cache: "no-store" });
  } catch {
    return new Response("display stream unavailable", { status: 502 });
  }
  if (!upstream.ok || !upstream.body) {
    return new Response("display stream unavailable", { status: 502 });
  }
  return new Response(upstream.body, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
