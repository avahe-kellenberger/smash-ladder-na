import { NextResponse } from "next/server";
import { z } from "zod";
import { MatchStatus } from "@/generated/prisma/enums";
import { resolveApiUser } from "@/lib/api-tokens";
import { getActiveLobbyEntry } from "@/lib/lobby";
import { LocalizedError } from "@/lib/localized-error";
import { leaveMatch, requestRematch } from "@/lib/matches";

const requestSchema = z.object({
  matchId: z.string().min(1),
  action: z.enum(["leave", "rematch"]),
});

export async function POST(request: Request) {
  const userId = await resolveApiUser(request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const parsedRequest = requestSchema.safeParse(body);
  if (!parsedRequest.success) {
    return NextResponse.json({ error: parsedRequest.error.issues[0].message }, { status: 400 });
  }

  const match = (await getActiveLobbyEntry(userId))?.match;
  if (!match || match.id !== parsedRequest.data.matchId) {
    return NextResponse.json({ error: "No finished match found" }, { status: 404 });
  }

  if (
    match.status !== MatchStatus.CONFIRMED &&
    match.status !== MatchStatus.CANCELLED &&
    match.status !== MatchStatus.EXPIRED
  ) {
    return NextResponse.json({ error: "No finished match found" }, { status: 404 });
  }

  try {
    if (parsedRequest.data.action === "leave") {
      await leaveMatch(userId, match.id);
    } else {
      await requestRematch(userId, match.id);
    }

    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof LocalizedError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    throw err;
  }
}
