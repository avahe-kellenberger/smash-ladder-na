import { NextResponse } from "next/server";
import { z } from "zod";
import { AccountBannedError } from "@/lib/account";
import { accountBannedResponse, resolveApiUser } from "@/lib/api-auth";
import { getActiveLobbyEntry } from "@/lib/lobby";
import { LocalizedError } from "@/lib/localized-error";
import { sendMatchComment } from "@/lib/match-comments";
import { DEFAULT_QUICK_MESSAGES } from "@/lib/quick-messages";

const requestSchema = z.object({
  matchId: z.string().min(1),
  quickMessageIndex: z.int().min(0).max(DEFAULT_QUICK_MESSAGES.length - 1),
});

export async function POST(request: Request) {
  const auth = await resolveApiUser(request);
  if (!auth.ok) return auth.response;

  const body = await request.json().catch(() => null);
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0].message },
      { status: 400 },
    );
  }

  const { matchId, quickMessageIndex } = parsed.data;
  const entry = await getActiveLobbyEntry(auth.userId);
  if (entry?.match?.id !== matchId) {
    return NextResponse.json(
      { error: "No active match found" },
      { status: 404 },
    );
  }

  try {
    await sendMatchComment(auth.userId, matchId, { quickMessageIndex });
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof AccountBannedError) return accountBannedResponse();
    if (!(error instanceof LocalizedError)) throw error;

    return NextResponse.json(
      { error: error.message },
      { status: 400 },
    );
  }
}
