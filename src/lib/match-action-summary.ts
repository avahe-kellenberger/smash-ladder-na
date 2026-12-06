import type { MatchGame, RatingMatch } from "@/generated/prisma/client";
import {
  bothCharactersLocked,
  characterPickState,
  gameTurnState,
  REPORT_TIMEOUT_MS,
  STRIKE_TIMEOUT_MS,
} from "@/lib/match-games";

export function isDisputedGame(game: {
  winnerId: string | null;
  reportedWinnerId: string | null;
  secondReportWinnerId: string | null;
}) {
  return !game.winnerId && !!game.secondReportWinnerId && game.secondReportWinnerId !== game.reportedWinnerId;
}

// Discriminated summary of the single most important next step in a live set,
// derived from the same state the lobby page action sections render,
// so the banner reflects what those sections offer.
// Kept as data so the banner renderer owns all the copy.
export type MatchActionSummary =
  | { kind: "start-game"; gameNumber: number }
  | {
      kind: "pick-character";
      gameNumber: number;
      mine: boolean;
      deadlineIso: string | null;
    }
  | {
      kind: "stage";
      gameNumber: number;
      phase: "striking" | "picking";
      mine: boolean;
      strikeCount: number;
      deadlineIso: string;
    }
  | {
      kind: "report-game";
      gameNumber: number;
      mine: boolean;
      deadlineIso: string | null;
    }
  | { kind: "contest"; gameNumber: number; escalated: boolean }
  | { kind: "match-disputed" }
  | { kind: "waiting" };

export function getMatchActionSummary(
  userId: string,
  match: Pick<RatingMatch, "status" | "mode">,
  games: MatchGame[],
): MatchActionSummary {
  // A match-level dispute (an escalated game, or a legacy row) has no
  // playable next step — everyone is waiting on a mod.
  if (match.status === "DISPUTED") return { kind: "match-disputed" };

  // The playable game in flight — a disputed/contested game is skipped here
  // (it doesn't block the rest of the set), mirroring GameSection.
  const current = games.find((g) => !g.winnerId && !isDisputedGame(g));

  if (!current) {
    const lastGame = games[games.length - 1];
    if (lastGame && isDisputedGame(lastGame)) {
      return {
        kind: "contest",
        gameNumber: lastGame.gameNumber,
        escalated: !!lastGame.disputeRequestedAt,
      };
    }
    return { kind: "start-game", gameNumber: games.length + 1 };
  }

  const gameNumber = current.gameNumber;

  if (!bothCharactersLocked(current, match.mode)) {
    const pick = characterPickState(current, userId);
    if (pick.yourCharacter) {
      // Locked in yourself — the pick clock now belongs to the opponent. On
      // game 1 that's the same shared window you both started on; on games
      // 2+ it restarted when you locked in (see pickGameCharacter).
      return {
        kind: "pick-character",
        gameNumber,
        mine: false,
        deadlineIso: current.characterPickDeadline.toISOString(),
      };
    }
    if (pick.canPickNow) {
      return {
        kind: "pick-character",
        gameNumber,
        mine: true,
        deadlineIso: current.characterPickDeadline.toISOString(),
      };
    }
    // Games 2+: the previous game's winner (actor A) must lock in before you
    // can pick. This pre-lock window isn't a per-player clock — nothing
    // auto-resolves while neither side has locked in — so no countdown.
    return {
      kind: "pick-character",
      gameNumber,
      mine: false,
      deadlineIso: null,
    };
  }

  const turn = gameTurnState(current);

  if (turn.phase === "done") {
    // The report clock only starts once someone has actually reported (see
    // ReportGameSection) — anchored on reportedAt, not on when the stage was
    // picked.
    const mine = current.reportedById !== userId;
    const deadlineIso = current.reportedAt
      ? new Date(current.reportedAt.getTime() + REPORT_TIMEOUT_MS).toISOString()
      : null;
    return { kind: "report-game", gameNumber, mine, deadlineIso };
  }

  const struckSoFar = current.struckStages.length;
  return {
    kind: "stage",
    gameNumber,
    phase: turn.phase,
    mine: turn.actorId === userId,
    strikeCount:
      turn.phase === "striking"
        ? struckSoFar < current.actorAStrikes
          ? current.actorAStrikes - struckSoFar
          : current.actorAStrikes + current.actorBStrikes - struckSoFar
        : 1,
    deadlineIso: new Date(current.turnStartedAt.getTime() + STRIKE_TIMEOUT_MS).toISOString(),
  };
}
