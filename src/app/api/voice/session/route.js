import { NextResponse } from "next/server";
import { startVoiceSession } from "@/lib/voice/session.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/voice/session - open a call; the response body is its event stream
// (SSE). Dropping the connection hangs up. Local-only, see dashboardGuard.js.
export async function POST(request) {
  const encoder = new TextEncoder();
  let controller = null;
  const queued = [];
  const send = (event) => {
    const data = event.type === "audio" ? { type: "audio", data: event.pcm.toString("base64") } : event;
    const chunk = encoder.encode(`data: ${JSON.stringify(data)}\n\n`);
    if (!controller) return queued.push(chunk);
    try {
      controller.enqueue(chunk);
      if (event.type === "end") controller.close();
    } catch { /* browser already disconnected */ }
  };

  let session;
  try {
    const body = await request.json().catch(() => ({}));
    session = await startVoiceSession(send, {
      harness: String(body?.harness || "none"),
      persona: { name: body?.persona?.name, style: body?.persona?.style },
    });
  } catch (error) {
    console.log("Error starting voice session:", error.message);
    return NextResponse.json({ error: error.message }, { status: error.status || 502 });
  }
  request.signal.addEventListener("abort", session.close, { once: true });

  const stream = new ReadableStream({
    start(c) {
      controller = c;
      send({ type: "session", id: session.id });
      for (const chunk of queued.splice(0)) c.enqueue(chunk);
    },
    cancel: () => session.close(),
  });

  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform" },
  });
}
