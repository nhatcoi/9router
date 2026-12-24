import { NextResponse } from "next/server";
import { getVoiceSession } from "@/lib/voice/session.js";

export const runtime = "nodejs";

const MAX_CHUNK_BYTES = 64 * 1024; // about 2 s of 16 kHz PCM

// POST /api/voice/session/[id]/audio - raw 16-bit 16 kHz mono PCM from the microphone.
export async function POST(request, { params }) {
  const { id } = await params;
  const session = getVoiceSession(id);
  if (!session) return NextResponse.json({ error: "Call not found" }, { status: 404 });

  const declared = Number(request.headers.get("content-length") || 0);
  if (declared > MAX_CHUNK_BYTES) return NextResponse.json({ error: "Audio chunk too large" }, { status: 413 });
  const pcm = Buffer.from(await request.arrayBuffer());
  if (pcm.length > MAX_CHUNK_BYTES) return NextResponse.json({ error: "Audio chunk too large" }, { status: 413 });

  session.pushAudio(pcm);
  return new Response(null, { status: 204 });
}
