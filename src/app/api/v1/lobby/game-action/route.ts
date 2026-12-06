import { NextResponse } from "next/server";
import { z } from "zod";
import { MatchStatus } from "@/generated/prisma/enums";
import { requireNotBanned } from "@/lib/account";
import { resolveApiUser } from "@/lib/api-tokens";
import { getActiveLobbyEntry } from "@/lib/lobby";
import { prisma } from "@/lib/db";
import { getMatchActionSummary } from "@/lib/match-action-summary";
import { LocalizedError } from "@/lib/localized-error";
import {
  acceptProposedStage, declineProposedStage, pickGameCharacter, pickGameStage, pickSameStage,
  proposeGameStage, reportGameResult, startFirstGame, strikeGameStage, strikeSameBans, unstrikeLastGameStage,
  withdrawProposedStage,
} from "@/lib/match-games";

const requestSchema = z.discriminatedUnion("action", [
  z.object({ matchId: z.string().min(1), action: z.literal("start") }),
  z.object({
    matchId: z.string().min(1),
    action: z.literal("character"),
    gameNumber: z.number().int().positive(),
    character: z.string().min(1),
    moveset: z.string().optional(),
  }),
  z.object({
    matchId: z.string().min(1),
    action: z.enum(["strike", "pick-stage", "propose"]),
    gameNumber: z.number().int().positive(),
    stage: z.string().min(1),
  }),
  z.object({
    matchId: z.string().min(1),
    action: z.literal("report"),
    gameNumber: z.number().int().positive(),
    won: z.boolean(),
  }),
  z.object({
    matchId: z.string().min(1),
    action: z.literal("accept-proposal"),
    gameNumber: z.number().int().positive(),
    expectedStage: z.string().min(1),
  }),
  z.object({
    matchId: z.string().min(1),
    action: z.enum(["undo-strike", "same-bans", "run-it-back", "decline-proposal", "withdraw-proposal"]),
    gameNumber: z.number().int().positive(),
  }),
]);

export async function POST(request: Request) {
  const userId = await resolveApiUser(request);
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
  }

  const match = (await getActiveLobbyEntry(userId))?.match;
  if (!match || match.id !== parsed.data.matchId ||
    (match.status !== MatchStatus.PENDING_REPORT && match.status !== MatchStatus.REPORTED)) {
    return NextResponse.json({ error: "No active match found" }, { status: 404 });
  }

  try {
    await requireNotBanned(userId);

    if (parsed.data.action === "start") {
      await startFirstGame(userId, match.id);
      return NextResponse.json({ ok: true });
    }

    const games = await prisma.matchGame.findMany({
      where: { matchId: match.id },
      orderBy: { gameNumber: "asc" },
    });

    const current = getMatchActionSummary(userId, match, games);
    if (parsed.data.action === "report") {
      if (current.kind !== "report-game" || !current.mine || current.gameNumber !== parsed.data.gameNumber) {
        return NextResponse.json(
          { error: "Game reporting is no longer available" },
          { status: 409 },
        );
      }

      await reportGameResult(userId, match.id, parsed.data.gameNumber, parsed.data.won);
      return NextResponse.json({ ok: true });
    }

    if (
      (current.kind !== "pick-character" && current.kind !== "stage") ||
      current.gameNumber !== parsed.data.gameNumber
    ) {
      return NextResponse.json(
        { error: "Game action is no longer available" },
        { status: 409 },
      );
    }

    const { action, gameNumber } = parsed.data;
    switch (action) {
      case "character":
        if (current.kind !== "pick-character" || !current.mine) {
          return NextResponse.json(
            { error: "Character selection is no longer available" },
            { status: 409 },
          );
        }

        await pickGameCharacter(userId, match.id, gameNumber, parsed.data.character, parsed.data.moveset);
        break;

      case "strike":
        await strikeGameStage(userId, match.id, gameNumber, parsed.data.stage);
        break;

      case "pick-stage":
        await pickGameStage(userId, match.id, gameNumber, parsed.data.stage);
        break;

      case "propose":
        await proposeGameStage(userId, match.id, gameNumber, parsed.data.stage);
        break;

      case "undo-strike":
        await unstrikeLastGameStage(userId, match.id, gameNumber);
        break;

      case "same-bans":
        await strikeSameBans(userId, match.id, gameNumber);
        break;

      case "run-it-back":
        await pickSameStage(userId, match.id, gameNumber);
        break;

      case "accept-proposal":
        await acceptProposedStage(userId, match.id, gameNumber, parsed.data.expectedStage);
        break;

      case "decline-proposal":
        await declineProposedStage(userId, match.id, gameNumber);
        break;

      case "withdraw-proposal":
        await withdrawProposedStage(userId, match.id, gameNumber);
        break;
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof LocalizedError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }
}
