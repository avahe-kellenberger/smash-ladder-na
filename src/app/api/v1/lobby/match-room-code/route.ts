import { NextResponse } from "next/server";
import { z } from "zod";
import { resolveApiUser } from "@/lib/api-tokens";
import { MatchStatus } from "@/generated/prisma/enums";
import { getActiveLobbyEntry, setMatchRoomCode } from "@/lib/lobby";
import { LocalizedError } from "@/lib/localized-error";

const roomCodeRequestSchema = z.object({
  matchId: z.string().min(1),
  roomCode: z.string(),
});

export async function POST(request: Request) {
  const userId = await resolveApiUser(request);
  if (!userId) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401 }
    );
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON" },
      { status: 400 },
    );
  }

  const parsedRequest = roomCodeRequestSchema.safeParse(body);
  if (!parsedRequest.success) {
    return NextResponse.json(
      { error: parsedRequest.error.issues[0].message },
      { status: 400 },
    );
  }

  const match = (await getActiveLobbyEntry(userId))?.match;
  if (!match || match.id !== parsedRequest.data.matchId) {
    return NextResponse.json(
      { error: "No active match found" },
      { status: 404 },
    );
  }

  if (match.status !== MatchStatus.PENDING_REPORT && match.status !== MatchStatus.REPORTED) {
    return NextResponse.json(
      { error: "No active match found" },
      { status: 404 },
    );
  }

  try {
    await setMatchRoomCode(userId, match, parsedRequest.data.roomCode);
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof LocalizedError) {
      return NextResponse.json(
        { error: err.message },
        { status: 400 },
      );
    }
    throw err;
  }
}
