import { NextResponse } from "next/server";
import { resolveApiUser } from "@/lib/api-auth";
import { effectiveArenaPassword } from "@/lib/arena";
import {
  CANCEL_GRACE_PERIOD_SECONDS,
  getRoomHostId,
  getUnresolvedMatchForUser,
  hasDecidedOrReportedGame,
  opponentActivityBlocksCancel,
} from "@/lib/matches";
import {
  getActiveLobbyEntry,
  joinLobbyAndTryPair,
  retryPairForWaitingUser,
  cancelLobbyEntry,
  touchWaitingLobbyEntry,
  ROOM_CODE_PATTERN,
} from "@/lib/lobby";
import { MatchMode, MatchStatus } from "@/generated/prisma/enums";
import type { MatchGame, RatingMatch } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { getMatchActionSummary, isDisputedGame, type MatchActionSummary } from "@/lib/match-action-summary";
import { characterPickState, lastPlayedStage, lastSameBans, tallySetWins } from "@/lib/match-games";
import { COUNTERPICK_STAGES, GAME_ONE_STAGES } from "@/lib/stages";
import { characterPickLabel } from "@/lib/characters";
import { getLobbyChat } from "./chat/get-lobby-chat";

export async function GET(request: Request) {
  const auth = await resolveApiUser(request);
  if (!auth.ok) return auth.response;

  const { userId } = auth;

  await retryPairForWaitingUser(userId);
  const entry = await getActiveLobbyEntry(userId);
  if (entry?.status === "WAITING") await touchWaitingLobbyEntry(userId);

  if (entry?.status === "PAIRED" && entry.match) {
    const match = entry.match;
    const hostId = getRoomHostId(match);
    const host = hostId === match.player1Id ? match.player1 : match.player2;
    const opponentId = match.player1Id === userId ? match.player2Id : match.player1Id;

    const [games, { chat, opponentCommented }] = await Promise.all([
      prisma.matchGame.findMany({
        where: { matchId: match.id },
        orderBy: { gameNumber: "asc" },
      }),
      getLobbyChat(userId, match.id, opponentId, new URL(request.url).searchParams),
    ]);

    const finished = match.status === MatchStatus.CONFIRMED ||
      match.status === MatchStatus.CANCELLED ||
      match.status === MatchStatus.EXPIRED;

    const opponentUnavailable = finished && !match.player1LeftAt && !match.player2LeftAt
      ? !!(await getUnresolvedMatchForUser(opponentId))
      : false;

    const matchOptions = getMatchOptions(userId, match, games, opponentCommented);

    const disputedGames = games.filter(isDisputedGame).map((game) => {
      const isReporter = game.reportedById === userId;
      return {
        number: game.gameNumber,
        underReview: game.disputeRequestedAt !== null,
        youReportedWon: (isReporter ? game.reportedWinnerId : game.secondReportWinnerId) === userId,
        resolutionVote: game.disputeResolutionById && game.disputeResolutionWinnerId
          ? {
            yours: game.disputeResolutionById === userId,
            youWon: game.disputeResolutionWinnerId === userId,
          }
          : null,
        yourConfirmed: !!(isReporter ? game.reporterConfirmedAt : game.secondReporterConfirmedAt),
        opponentConfirmed: !!(isReporter ? game.secondReporterConfirmedAt : game.reporterConfirmedAt),
      };
    });

    const wins = tallySetWins(games);

    return NextResponse.json({
      entry: {
        ...entry,
        match: {
          ...match,
          isHost: hostId === userId,
          arenaPassword: effectiveArenaPassword(host),
          opponentUnavailable,
          matchOptions,
          chat,
          game: getPlayerGameDetails(userId, match, games),
          score: { yours: wins[userId] ?? 0, opponent: wins[opponentId] ?? 0 },
          disputedGames,
        },
      },
    });
  }

  return NextResponse.json({ entry });
}

function getMatchOptions(
  userId: string,
  match: RatingMatch & { connectionReports: { id: string }[] },
  games: MatchGame[],
  opponentCommented: boolean,
) {
  if (match.status !== MatchStatus.PENDING_REPORT && match.status !== MatchStatus.REPORTED) return null;

  const opponentId = match.player1Id === userId ? match.player2Id : match.player1Id;
  const gameOne = games.find((game) => game.gameNumber === 1) ?? null;
  const requiresSurrender = hasDecidedOrReportedGame(games) ||
    opponentActivityBlocksCancel(opponentId, gameOne, opponentCommented);

  const isPlayer1 = match.player1Id === userId;
  const cancelReadyAt = match.createdAt.getTime() + CANCEL_GRACE_PERIOD_SECONDS * 1000;

  return {
    exitAction: requiresSurrender ? "surrender" : "cancel",
    cancelAvailableInSeconds: Math.max(0, Math.ceil((cancelReadyAt - Date.now()) / 1000)),
    youRequestedCancel: !!(isPlayer1 ? match.player1CancelRequestedAt : match.player2CancelRequestedAt),
    opponentRequestedCancel: !!(isPlayer1 ? match.player2CancelRequestedAt : match.player1CancelRequestedAt),
    connectionReported: match.connectionReports.length > 0,
  };
}

function getPlayerGameDetails(
  userId: string,
  match: Pick<RatingMatch, "mode" | "status">,
  games: MatchGame[],
) {
  const action = getMatchActionSummary(userId, match, games);
  if (action.kind === "start-game") {
    return action.gameNumber === 1 ? { number: 1, phase: "start", yourTurn: true } : null;
  }
  if (action.kind === "match-disputed" || action.kind === "waiting") return null;

  const game = games.find((game) => game.gameNumber === action.gameNumber);
  if (!game) return null;

  const status = getPlayerGameStatus(action, game);
  if (!status) return null;

  const characters = characterPickState(game, userId);

  const stageProposal = game.proposedStage && game.proposedById
    ? { stage: game.proposedStage, yours: game.proposedById === userId }
    : null;

  const opponentReportedYouWon = game.reportedById && game.reportedById !== userId
    ? game.reportedWinnerId === userId
    : null;

  const yourCharacter = characters.yourCharacter
    ? characterPickLabel(characters.yourCharacter, characters.yourMoveset)
    : null;

  const opponentCharacter = characters.opponentCharacter
    ? characterPickLabel(characters.opponentCharacter, characters.opponentMoveset)
    : null;

  const stagePool = game.gameNumber === 1 ? GAME_ONE_STAGES : COUNTERPICK_STAGES;
  let canUndoStrike = false;
  let canSameBans = false;
  let canRunItBack = false;

  if (action.kind === "stage" && action.phase === "striking") {
    const lastStrikeIndex = game.struckStages.length - 1;
    if (lastStrikeIndex >= 0) {
      const lastStriker = lastStrikeIndex < game.actorAStrikes ? game.actorAId : game.actorBId;
      canUndoStrike = lastStriker === userId;
    }

    if (action.mine && game.actorAId === userId && game.actorAStrikes === 3 && game.struckStages.length === 0) {
      const sameBans = lastSameBans(games, userId);
      canSameBans = sameBans !== null && sameBans.stages.every((stage) => game.stagesRemaining.includes(stage));
    }
  }

  if (action.kind === "stage" && action.phase === "picking" && action.mine) {
    const previousStage = lastPlayedStage(games, game.gameNumber);
    canRunItBack = previousStage !== null && game.stagesRemaining.includes(previousStage);
  }

  return {
    ...status,
    stagePool,
    stagesRemaining: game.stagesRemaining,
    struckStages: game.struckStages,
    canUndoStrike,
    canSameBans,
    canRunItBack,
    stage: game.finalStage,
    stageProposal,
    opponentReportedYouWon,
    yourCharacter,
    opponentCharacter,
  };
}

function getPlayerGameStatus(action: MatchActionSummary, game: MatchGame) {
  switch (action.kind) {
    case "pick-character":
      return {
        number: action.gameNumber,
        phase: "character",
        yourTurn: action.mine,
        timeRemainingSeconds: getTimeRemainingSeconds(action.deadlineIso),
      };
    case "stage":
      return {
        number: action.gameNumber,
        phase: action.phase,
        strikeCount: action.phase === "striking" ? action.strikeCount : null,
        yourTurn: action.mine,
        timeRemainingSeconds: getTimeRemainingSeconds(action.deadlineIso),
      };
    case "report-game": {
      const phase = action.mine && game.reportedById ? "confirm-result" : "done";
      return {
        number: action.gameNumber,
        phase,
        yourTurn: action.mine,
        timeRemainingSeconds: getTimeRemainingSeconds(action.deadlineIso),
      };
    }
    case "contest":
      return {
        number: action.gameNumber,
        phase: action.escalated ? "under-review" : "disputed",
        yourTurn: false,
      };
    default:
      return null;
  }
}

function getTimeRemainingSeconds(deadlineIso: string | null) {
  if (!deadlineIso) return null;
  return Math.max(0, Math.ceil((Date.parse(deadlineIso) - Date.now()) / 1000));
}

// Joins the queue, or hands back the existing entry if already queued/paired
// — same "not an error to call twice" behavior joinLobbyAndTryPair already
// has for the web UI (see its own comments on the race it handles).
export async function POST(request: Request) {
  const auth = await resolveApiUser(request);
  if (!auth.ok) return auth.response;

  const { userId } = auth;

  const body = await request.json().catch(() => ({}));
  const isPracticing = body?.isPracticing === true;
  const roomCode = typeof body?.roomCode === "string" ? body.roomCode : null;
  if (roomCode && !ROOM_CODE_PATTERN.test(roomCode)) {
    return NextResponse.json({ error: "Room code must be exactly 5 characters (A-Z or 0-9)" }, { status: 400 });
  }
  // Omitting it stays a standard join, so an existing caller keeps working;
  // without this, though, the API could only ever queue for the main ladder
  // while the site had a second queue.
  if (body?.mode !== undefined && body?.mode !== MatchMode.STANDARD && body?.mode !== MatchMode.RANDITTO) {
    return NextResponse.json({ error: "mode must be STANDARD or RANDITTO" }, { status: 400 });
  }
  const mode = body?.mode === MatchMode.RANDITTO ? MatchMode.RANDITTO : MatchMode.STANDARD;

  try {
    const entry = await joinLobbyAndTryPair(userId, isPracticing, roomCode, mode);
    return NextResponse.json({ entry });
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Something went wrong" }, { status: 400 });
  }
}

export async function DELETE(request: Request) {
  const auth = await resolveApiUser(request);
  if (!auth.ok) return auth.response;

  const { userId } = auth;

  await cancelLobbyEntry(userId);
  return NextResponse.json({ ok: true });
}
