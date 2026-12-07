import { expect, test } from "vitest";
import { prisma } from "@/lib/db";
import { COUNTERPICK_STAGES } from "@/lib/stages";
import { GET, POST } from "./route";
import { POST as handleGameAction } from "./game-action/route";
import { POST as updateMatch } from "./finished-match-action/route";
import { POST as setRoomCode } from "./match-room-code/route";
import { generateApiToken } from "@/lib/api-tokens";
import { createTestUser } from "@/test/factories";
import { requestDisputeResolution } from "@/lib/disputes";
import { CANCEL_GRACE_PERIOD_SECONDS, requestMutualCancel } from "@/lib/matches";
import {
  CHARACTER_TIMEOUT_MS,
  REPORT_TIMEOUT_MS,
  STRIKE_TIMEOUT_MS,
  acceptProposedStage,
  escalateGameDispute,
  pickGameCharacter,
  pickGameStage,
  proposeGameStage,
  reportGameResult,
  startFirstGame,
  strikeGameStage,
} from "@/lib/match-games";

function createLobbyRequest(token: string, method: string) {
  return new Request("http://localhost/api/v1/lobby", {
    method,
    headers: { Authorization: `Bearer ${token}` },
  });
}

async function getLobbyMatch(token: string) {
  const response = await GET(createLobbyRequest(token, "GET"));
  const body = await response.json();
  return body.entry.match;
}

function expectTimeRemaining(seconds: number, timeoutMs: number) {
  const timeoutSeconds = timeoutMs / 1000;
  const elapsedTimeAllowanceSeconds = 30;
  expect(seconds).toBeGreaterThan(timeoutSeconds - elapsedTimeAllowanceSeconds);
  expect(seconds).toBeLessThanOrEqual(timeoutSeconds);
}

function createRoomCodeRequest(token: string, matchId: string, roomCode: string) {
  return new Request("http://localhost/api/v1/lobby/match-room-code", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ matchId, roomCode }),
  });
}

async function createMatch() {
  const notificationsDisabled = ["DM_MATCH_FOUND", "DM_MATCH_REPORTS", "DM_DISPUTES"];
  const first = await createTestUser({ arenaPassword: "1234", notificationsDisabled });
  const second = await createTestUser({ arenaPassword: "5678", notificationsDisabled });
  const firstToken = await generateApiToken(first.id, "switch");
  const secondToken = await generateApiToken(second.id, "switch");

  expect((await POST(createLobbyRequest(firstToken, "POST"))).status).toBe(200);
  expect((await POST(createLobbyRequest(secondToken, "POST"))).status).toBe(200);

  const firstMatch = await getLobbyMatch(firstToken);
  const secondMatch = await getLobbyMatch(secondToken);
  const hostToken = firstMatch.isHost ? firstToken : secondToken;
  const guestToken = firstMatch.isHost ? secondToken : firstToken;
  const hostId = firstMatch.isHost ? first.id : second.id;
  const guestId = firstMatch.isHost ? second.id : first.id;

  return { firstMatch, secondMatch, hostToken, guestToken, hostId, guestId };
}

async function createContestedGame() {
  const match = await createMatch();
  const { firstMatch, hostId, guestId } = match;
  const matchId = firstMatch.id;

  await startFirstGame(hostId, matchId);
  await pickGameCharacter(hostId, matchId, 1, "Mario");
  await pickGameCharacter(guestId, matchId, 1, "Fox");
  await proposeGameStage(hostId, matchId, 1, "Battlefield");
  await acceptProposedStage(guestId, matchId, 1);
  await reportGameResult(hostId, matchId, 1, true);
  await reportGameResult(guestId, matchId, 1, true);

  return { ...match, matchId };
}

test("lobby polling retries pairing when players' rating ranges widen", async () => {
  const notificationsDisabled = ["DM_MATCH_FOUND"];
  const first = await createTestUser({
    rating: 1500,
    gamesPlayed: 50,
    maxRatingGap: 100,
    widenFiltersWhileWaiting: true,
    notificationsDisabled,
  });
  const second = await createTestUser({
    rating: 1680,
    gamesPlayed: 50,
    maxRatingGap: 100,
    widenFiltersWhileWaiting: true,
    notificationsDisabled,
  });
  const firstToken = await generateApiToken(first.id, "switch");
  const secondToken = await generateApiToken(second.id, "switch");

  const firstJoin = await POST(createLobbyRequest(firstToken, "POST"));
  const secondJoin = await POST(createLobbyRequest(secondToken, "POST"));
  expect(firstJoin.status).toBe(200);
  expect(secondJoin.status).toBe(200);

  const before = await GET(createLobbyRequest(firstToken, "GET"));
  const waiting = (await before.json()).entry;
  expect(waiting.status).toBe("WAITING");

  await prisma.ratingLobbyEntry.updateMany({
    where: { userId: { in: [first.id, second.id] }, status: "WAITING" },
    data: { joinedAt: new Date(Date.now() - 6 * 60 * 1000) },
  });

  const after = await GET(createLobbyRequest(firstToken, "GET"));
  const paired = (await after.json()).entry;
  expect(paired.status).toBe("PAIRED");
  const players = [paired.match.player1Id, paired.match.player2Id];
  expect(players).toContain(first.id);
  expect(players).toContain(second.id);
});

test("matched players receive the host's arena details", async () => {
  const { firstMatch, secondMatch, hostToken, guestToken } = await createMatch();
  const hostPassword = firstMatch.isHost ? "1234" : "5678";

  expect(firstMatch.isHost).toBe(!secondMatch.isHost);
  expect(firstMatch.arenaPassword).toBe(hostPassword);
  expect(secondMatch.arenaPassword).toBe(hostPassword);

  const response = await setRoomCode(createRoomCodeRequest(hostToken, firstMatch.id, "ABC12"));
  expect(response.status).toBe(200);

  const guestMatch = await getLobbyMatch(guestToken);
  expect(guestMatch.roomCode).toBe("ABC12");
});

test("players receive the current game state", async () => {
  const { firstMatch, hostToken, guestToken, hostId, guestId } = await createMatch();
  const matchId = firstMatch.id;

  await startFirstGame(hostId, matchId);
  await proposeGameStage(hostId, matchId, 1, "Battlefield");
  await pickGameCharacter(hostId, matchId, 1, "Mario");

  const guestPicking = await getLobbyMatch(guestToken);
  expect(guestPicking.game).toMatchObject({
    number: 1,
    phase: "character",
    yourTurn: true,
    opponentCharacter: null,
    stageProposal: { stage: "Battlefield", yours: false },
  });
  expectTimeRemaining(guestPicking.game.timeRemainingSeconds, CHARACTER_TIMEOUT_MS);

  await pickGameCharacter(guestId, matchId, 1, "Fox");

  const hostStage = await getLobbyMatch(hostToken);
  const guestStage = await getLobbyMatch(guestToken);
  expect(hostStage.game).toMatchObject({
    phase: "striking",
    yourCharacter: "Mario",
    opponentCharacter: "Fox",
    strikeCount: expect.any(Number),
  });
  expectTimeRemaining(hostStage.game.timeRemainingSeconds, STRIKE_TIMEOUT_MS);
  expect(hostStage.game.yourTurn).toEqual(expect.any(Boolean));
  expect(guestStage.game.yourTurn).toBe(!hostStage.game.yourTurn);
});

test("players see reported and disputed results", async () => {
  const { firstMatch, hostToken, guestToken, hostId, guestId } = await createMatch();
  const matchId = firstMatch.id;

  await startFirstGame(hostId, matchId);
  await pickGameCharacter(hostId, matchId, 1, "Mario");
  await pickGameCharacter(guestId, matchId, 1, "Fox");
  await proposeGameStage(hostId, matchId, 1, "Battlefield");
  await acceptProposedStage(guestId, matchId, 1);
  await reportGameResult(hostId, matchId, 1, true);

  const guestMatch = await getLobbyMatch(guestToken);
  expect(guestMatch.matchOptions.exitAction).toBe("surrender");
  expect(guestMatch.game).toMatchObject({
    number: 1,
    phase: "confirm-result",
    yourTurn: true,
    opponentReportedYouWon: false,
  });
  expectTimeRemaining(guestMatch.game.timeRemainingSeconds, REPORT_TIMEOUT_MS);

  await reportGameResult(guestId, matchId, 1, true);

  const disputedMatch = await getLobbyMatch(hostToken);
  expect(disputedMatch.game.number).toBe(2);
  expect(disputedMatch.disputedGames).toEqual([
    {
      number: 1,
      underReview: false,
      youReportedWon: true,
      resolutionVote: null,
      yourConfirmed: false,
      opponentConfirmed: false,
    },
  ]);

  await escalateGameDispute(hostId, matchId, 1);
  const reviewedMatch = await getLobbyMatch(hostToken);
  expect(reviewedMatch.disputedGames[0].underReview).toBe(true);

  await requestDisputeResolution(hostId, matchId, 1, hostId);
  await requestDisputeResolution(guestId, matchId, 1, hostId);

  const resolvedMatch = await getLobbyMatch(hostToken);
  expect(resolvedMatch.matchOptions.exitAction).toBe("surrender");
  expect(resolvedMatch.disputedGames).toEqual([]);
  expect(resolvedMatch.score).toEqual({ yours: 1, opponent: 0 });
});

test("console players can review and resolve a dispute in the final game", async () => {
  const { firstMatch, hostToken, guestToken, hostId, guestId } = await createMatch();
  const matchId = firstMatch.id;
  // The first four games end 2-2. In games 2-5, the previous winner picks first.
  const winners = [hostId, hostId, guestId, guestId];

  await startFirstGame(hostId, matchId);

  for (const [index, winner] of winners.entries()) {
    const gameNumber = index + 1;
    const firstPicker = index === 0 ? hostId : winners[index - 1];
    const secondPicker = firstPicker === hostId ? guestId : hostId;

    await pickGameCharacter(firstPicker, matchId, gameNumber, "Mario");
    await pickGameCharacter(secondPicker, matchId, gameNumber, "Fox");
    await proposeGameStage(hostId, matchId, gameNumber, "Battlefield");
    await acceptProposedStage(guestId, matchId, gameNumber);
    await reportGameResult(hostId, matchId, gameNumber, winner === hostId);
    await reportGameResult(guestId, matchId, gameNumber, winner === guestId);
  }

  await pickGameCharacter(guestId, matchId, 5, "Fox");
  await pickGameCharacter(hostId, matchId, 5, "Mario");
  await proposeGameStage(hostId, matchId, 5, "Battlefield");
  await acceptProposedStage(guestId, matchId, 5);
  await reportGameResult(hostId, matchId, 5, true);
  await reportGameResult(guestId, matchId, 5, true);

  const disputedMatch = await getLobbyMatch(hostToken);
  expect(disputedMatch.game).toMatchObject({ number: 5, phase: "disputed" });

  const review = await postGameAction(hostToken, matchId, "dispute", { gameNumber: 5 });
  expect(review.status).toBe(200);
  const reviewedMatch = await getLobbyMatch(hostToken);
  expect(reviewedMatch.game).toMatchObject({ number: 5, phase: "under-review" });

  const hostVote = await postGameAction(hostToken, matchId, "resolve-dispute", { gameNumber: 5, won: true });
  expect(hostVote.status).toBe(200);

  const guestVote = await postGameAction(guestToken, matchId, "resolve-dispute", { gameNumber: 5, won: false });
  expect(guestVote.status).toBe(200);

  const resolvedMatch = await getLobbyMatch(hostToken);
  expect(resolvedMatch.status).toBe("CONFIRMED");
  expect(resolvedMatch.disputedGames).toEqual([]);
});

test("rejects invalid room code requests", async () => {
  const { firstMatch, hostToken, guestToken, hostId, guestId } = await createMatch();
  const invalidRequest = new Request("http://localhost/api/v1/lobby/match-room-code", {
    method: "POST",
    headers: { Authorization: `Bearer ${hostToken}` },
    body: "{",
  });
  const invalidResponse = await setRoomCode(invalidRequest);
  expect(invalidResponse.status).toBe(400);
  expect(await invalidResponse.json()).toEqual({ error: "Invalid JSON" });

  const guestResponse = await setRoomCode(createRoomCodeRequest(guestToken, firstMatch.id, "ABC12"));
  expect(guestResponse.status).toBe(400);
  expect(await guestResponse.json()).toEqual({ error: "Only the assigned host can set the room code" });

  const oldMatch = await setRoomCode(createRoomCodeRequest(hostToken, "old-match", "ABC12"));
  expect(oldMatch.status).toBe(404);

  const invalidCode = await setRoomCode(createRoomCodeRequest(hostToken, firstMatch.id, "invalid"));
  expect(invalidCode.status).toBe(400);

  await requestMutualCancel(hostId, firstMatch.id);
  await requestMutualCancel(guestId, firstMatch.id);

  const finishedMatch = await setRoomCode(createRoomCodeRequest(hostToken, firstMatch.id, "XYZ89"));
  expect(finishedMatch.status).toBe(404);
  expect((await getLobbyMatch(guestToken)).roomCode).toBeNull();
});

test("players can request a rematch and leave a finished match", async () => {
  const { firstMatch, hostToken, guestToken, hostId, guestId } = await createMatch();
  const createActionRequest = (token: string, matchId: string, action: string) =>
    new Request("http://localhost/api/v1/lobby/finished-match-action", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ matchId, action }),
    });

  expect((await updateMatch(createActionRequest(hostToken, firstMatch.id, "leave"))).status).toBe(404);
  expect((await setRoomCode(createRoomCodeRequest(hostToken, firstMatch.id, "ABC12"))).status).toBe(200);
  await requestMutualCancel(hostId, firstMatch.id);
  await requestMutualCancel(guestId, firstMatch.id);

  expect((await updateMatch(createActionRequest(hostToken, firstMatch.id, "rematch"))).status).toBe(200);

  const guestMatch = await getLobbyMatch(guestToken);
  expect(guestMatch.id).toBe(firstMatch.id);
  expect(guestMatch.opponentUnavailable).toBe(false);
  expect(guestMatch.player1RematchRequestedAt ?? guestMatch.player2RematchRequestedAt).toBeTruthy();

  expect((await updateMatch(createActionRequest(guestToken, firstMatch.id, "rematch"))).status).toBe(200);

  const rematch = await getLobbyMatch(hostToken);
  expect(rematch.id).not.toBe(firstMatch.id);
  expect(rematch.isHost).toBe(true);
  expect(rematch.roomCode).toBe("ABC12");
  expect((await getLobbyMatch(guestToken)).roomCode).toBe("ABC12");

  await requestMutualCancel(hostId, rematch.id);
  await requestMutualCancel(guestId, rematch.id);

  const response = await updateMatch(createActionRequest(hostToken, rematch.id, "leave"));

  expect(response.status).toBe(200);
  const finishedMatch = await getLobbyMatch(guestToken);
  const leftAt = finishedMatch.player1Id === hostId ? finishedMatch.player1LeftAt : finishedMatch.player2LeftAt;
  expect(leftAt).not.toBeNull();
});


function postGameAction(token: string, matchId: string, action: string, details: object = {}) {
  const request = new Request("http://localhost/api/v1/lobby/game-action", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ matchId, action, ...details }),
  });
  return handleGameAction(request);
}

test("console players can report a connection problem", async () => {
  const { firstMatch, hostToken, guestToken, hostId, guestId } = await createMatch();
  const matchId = firstMatch.id;

  const before = await getLobbyMatch(hostToken);
  expect(before.matchOptions.connectionReported).toBe(false);

  const report = await postGameAction(hostToken, matchId, "report-connection");
  expect(report.status).toBe(200);

  const hostMatch = await getLobbyMatch(hostToken);
  const guestMatch = await getLobbyMatch(guestToken);
  expect(hostMatch.matchOptions.connectionReported).toBe(true);
  expect(guestMatch.matchOptions.connectionReported).toBe(false);

  const reports = await prisma.connectionReport.findMany({ where: { matchId } });
  expect(reports).toHaveLength(1);
  expect(reports[0]).toMatchObject({ reporterId: hostId, reportedUserId: guestId });
});

test("suspended console players cannot report connections", async () => {
  const { firstMatch, hostToken, hostId } = await createMatch();
  await prisma.user.update({ where: { id: hostId }, data: { status: "SUSPENDED" } });

  const response = await postGameAction(hostToken, firstMatch.id, "report-connection");
  expect(response.status).toBe(400);
  expect(await prisma.connectionReport.count({ where: { matchId: firstMatch.id } })).toBe(0);
});

test("console players can cancel an unstarted match after the grace period", async () => {
  const { firstMatch, hostToken } = await createMatch();
  const matchId = firstMatch.id;

  const beforeGrace = await getLobbyMatch(hostToken);
  expect(beforeGrace.matchOptions.exitAction).toBe("cancel");
  expect(beforeGrace.matchOptions.cancelAvailableInSeconds).toBeGreaterThan(0);

  const earlyCancel = await postGameAction(hostToken, matchId, "cancel");
  expect(earlyCancel.status).toBe(400);
  expect((await earlyCancel.json()).error).toMatch(/moment to show up/i);

  const pastGrace = new Date(Date.now() - (CANCEL_GRACE_PERIOD_SECONDS + 5) * 1000);
  await prisma.ratingMatch.update({
    where: { id: matchId },
    data: { createdAt: pastGrace },
  });

  const ready = await getLobbyMatch(hostToken);
  expect(ready.matchOptions.cancelAvailableInSeconds).toBe(0);

  const cancel = await postGameAction(hostToken, matchId, "cancel");
  expect(cancel.status).toBe(200);

  const cancelled = await getLobbyMatch(hostToken);
  expect(cancelled.status).toBe("CANCELLED");
  expect(cancelled.matchOptions).toBeNull();
});

test("console players can surrender when their opponent has engaged", async () => {
  const { firstMatch, guestToken, hostId } = await createMatch();
  const matchId = firstMatch.id;

  await startFirstGame(hostId, matchId);
  await pickGameCharacter(hostId, matchId, 1, "Mario");

  const guestMatch = await getLobbyMatch(guestToken);
  expect(guestMatch.matchOptions.exitAction).toBe("surrender");

  const staleCancel = await postGameAction(guestToken, matchId, "cancel");
  expect(staleCancel.status).toBe(400);
  expect((await staleCancel.json()).error).toMatch(/no longer free/i);

  const stillActive = await getLobbyMatch(guestToken);
  expect(stillActive.status).toBe("PENDING_REPORT");

  const surrender = await postGameAction(guestToken, matchId, "surrender");
  expect(surrender.status).toBe(200);

  const finished = await getLobbyMatch(guestToken);
  expect(finished.status).toBe("CONFIRMED");
  expect(finished.reportedWinnerId).toBe(hostId);
});

test("console players can request and accept mutual cancellation", async () => {
  const { firstMatch, hostToken, guestToken } = await createMatch();
  const matchId = firstMatch.id;

  const request = await postGameAction(hostToken, matchId, "mutual-cancel");
  expect(request.status).toBe(200);

  const hostMatch = await getLobbyMatch(hostToken);
  const guestMatch = await getLobbyMatch(guestToken);
  expect(hostMatch.matchOptions).toMatchObject({
    youRequestedCancel: true,
    opponentRequestedCancel: false,
  });
  expect(guestMatch.matchOptions).toMatchObject({
    youRequestedCancel: false,
    opponentRequestedCancel: true,
  });

  const accept = await postGameAction(guestToken, matchId, "mutual-cancel");
  expect(accept.status).toBe(200);

  const cancelled = await getLobbyMatch(hostToken);
  expect(cancelled.status).toBe("CANCELLED");
});

test("console players can start a game and choose characters", async () => {
  const { firstMatch, hostToken, guestToken } = await createMatch();
  const matchId = firstMatch.id;

  for (const token of [hostToken, guestToken]) {
    const match = await getLobbyMatch(token);
    expect(match.game).toMatchObject({ phase: "start", yourTurn: true });
  }

  const [hostStartResponse, guestStartResponse] = await Promise.all([
    postGameAction(hostToken, matchId, "start"),
    postGameAction(guestToken, matchId, "start"),
  ]);

  expect(hostStartResponse.status).toBe(200);
  expect(guestStartResponse.status).toBe(200);
  expect(await prisma.matchGame.count({ where: { matchId, gameNumber: 1 } })).toBe(1);

  const hostPickResponse = await postGameAction(hostToken, matchId, "character", {
    gameNumber: 1,
    character: "Mario",
  });
  expect(hostPickResponse.status).toBe(200);

  const guestBeforePick = await getLobbyMatch(guestToken);
  expect(guestBeforePick.game.opponentCharacter).toBeNull();

  const guestPickResponse = await postGameAction(guestToken, matchId, "character", {
    gameNumber: 1,
    character: "Fox",
  });
  expect(guestPickResponse.status).toBe(200);

  const guestAfterPick = await getLobbyMatch(guestToken);
  expect(guestAfterPick.game).toMatchObject({
    phase: "striking",
    yourCharacter: "Fox",
    opponentCharacter: "Mario",
  });
});

test("console stage actions expose strikes and reject stale proposal acceptance", async () => {
  const { firstMatch, hostToken, guestToken, hostId, guestId } = await createMatch();
  const matchId = firstMatch.id;

  await startFirstGame(hostId, matchId);
  await pickGameCharacter(hostId, matchId, 1, "Mario");
  await pickGameCharacter(guestId, matchId, 1, "Fox");

  const hostMatch = await getLobbyMatch(hostToken);
  const game = hostMatch.game;
  const striker = game.yourTurn ? hostToken : guestToken;
  const opponent = game.yourTurn ? guestToken : hostToken;
  const [struckStage, proposedStage] = game.stagePool;
  expect(game.stagesRemaining).toEqual(game.stagePool);

  const strikeResponse = await postGameAction(striker, matchId, "strike", {
    gameNumber: 1,
    stage: struckStage,
  });
  expect(strikeResponse.status).toBe(200);

  const strikerMatch = await getLobbyMatch(striker);
  expect(strikerMatch.game).toMatchObject({
    struckStages: [struckStage],
    canUndoStrike: true,
  });

  const proposalResponse = await postGameAction(striker, matchId, "propose", {
    gameNumber: 1,
    stage: proposedStage,
  });
  expect(proposalResponse.status).toBe(200);

  const opponentMatch = await getLobbyMatch(opponent);
  expect(opponentMatch.game.stageProposal).toEqual({ stage: proposedStage, yours: false });

  const staleResponse = await postGameAction(opponent, matchId, "accept-proposal", {
    gameNumber: 1,
    expectedStage: struckStage,
  });
  expect(staleResponse.status).toBe(400);

  const acceptResponse = await postGameAction(opponent, matchId, "accept-proposal", {
    gameNumber: 1,
    expectedStage: proposedStage,
  });
  expect(acceptResponse.status).toBe(200);

  const finalMatch = await getLobbyMatch(striker);
  expect(finalMatch.game.stage).toBe(proposedStage);
});

test("console stage shortcuts repeat previous bans and the last stage", async () => {
  const { firstMatch, hostToken, guestToken, hostId, guestId } = await createMatch();
  const matchId = firstMatch.id;
  const stages = [...COUNTERPICK_STAGES];

  await startFirstGame(hostId, matchId);
  await pickGameCharacter(hostId, matchId, 1, "Mario");
  await pickGameCharacter(guestId, matchId, 1, "Fox");
  await proposeGameStage(hostId, matchId, 1, stages[3]);
  await acceptProposedStage(guestId, matchId, 1);
  await reportGameResult(hostId, matchId, 1, true);
  await reportGameResult(guestId, matchId, 1, false);

  await pickGameCharacter(hostId, matchId, 2, "Mario");
  await pickGameCharacter(guestId, matchId, 2, "Fox");
  for (const stage of stages.slice(0, 3)) {
    await strikeGameStage(hostId, matchId, 2, stage);
  }
  await pickGameStage(guestId, matchId, 2, stages[3]);
  await reportGameResult(hostId, matchId, 2, true);
  await reportGameResult(guestId, matchId, 2, false);

  await pickGameCharacter(hostId, matchId, 3, "Mario");
  await pickGameCharacter(guestId, matchId, 3, "Fox");

  const hostMatch = await getLobbyMatch(hostToken);
  expect(hostMatch.game.canSameBans).toBe(true);

  const sameBansResponse = await postGameAction(hostToken, matchId, "same-bans", { gameNumber: 3 });
  expect(sameBansResponse.status).toBe(200);

  const guestMatch = await getLobbyMatch(guestToken);
  expect(guestMatch.game).toMatchObject({
    struckStages: stages.slice(0, 3),
    canRunItBack: true,
  });

  const runItBackResponse = await postGameAction(guestToken, matchId, "run-it-back", { gameNumber: 3 });
  expect(runItBackResponse.status).toBe(200);

  const finalMatch = await getLobbyMatch(hostToken);
  expect(finalMatch.game.stage).toBe(stages[3]);
});

test("console players can report and confirm a game result", async () => {
  const { firstMatch, hostToken, guestToken, hostId, guestId } = await createMatch();
  const matchId = firstMatch.id;

  await startFirstGame(hostId, matchId);
  await pickGameCharacter(hostId, matchId, 1, "Mario");
  await pickGameCharacter(guestId, matchId, 1, "Fox");
  await proposeGameStage(hostId, matchId, 1, "Battlefield");
  await acceptProposedStage(guestId, matchId, 1);

  const report = await postGameAction(hostToken, matchId, "report", {
    gameNumber: 1,
    won: true,
  });
  expect(report.status).toBe(200);

  const duplicate = await postGameAction(hostToken, matchId, "report", {
    gameNumber: 1,
    won: true,
  });
  expect(duplicate.status).toBe(409);

  const guestMatch = await getLobbyMatch(guestToken);
  expect(guestMatch.game).toMatchObject({
    phase: "confirm-result",
    opponentReportedYouWon: false,
    yourTurn: true,
  });

  const confirmation = await postGameAction(guestToken, matchId, "report", {
    gameNumber: 1,
    won: false,
  });
  expect(confirmation.status).toBe(200);

  const nextMatch = await getLobbyMatch(hostToken);
  expect(nextMatch.game.number).toBe(2);
  expect(nextMatch.score).toEqual({ yours: 1, opponent: 0 });
});

test("console players can resolve a contested earlier game while the set continues", async () => {
  const { matchId, hostToken, guestToken } = await createContestedGame();

  const contested = await getLobbyMatch(guestToken);
  expect(contested.game.number).toBe(2);
  expect(contested.disputedGames[0]).toMatchObject({ number: 1, youReportedWon: true });

  const confirm = await postGameAction(hostToken, matchId, "report", { gameNumber: 1, won: true });
  expect(confirm.status).toBe(200);

  const afterConfirmation = await getLobbyMatch(guestToken);
  expect(afterConfirmation.disputedGames[0].opponentConfirmed).toBe(true);

  const change = await postGameAction(guestToken, matchId, "report", { gameNumber: 1, won: false });
  expect(change.status).toBe(200);

  const resolvedMatch = await getLobbyMatch(hostToken);
  expect(resolvedMatch.disputedGames).toEqual([]);

  const stale = await postGameAction(hostToken, matchId, "dispute", { gameNumber: 1 });
  expect(stale.status).toBe(409);
});

test("console players can request review and agree on a disputed result", async () => {
  const { matchId, hostToken, guestToken } = await createContestedGame();

  const earlyVote = await postGameAction(hostToken, matchId, "resolve-dispute", { gameNumber: 1, won: true });
  expect(earlyVote.status).toBe(409);

  const review = await postGameAction(hostToken, matchId, "dispute", { gameNumber: 1 });
  expect(review.status).toBe(200);

  const reviewedMatch = await getLobbyMatch(guestToken);
  expect(reviewedMatch.disputedGames[0].underReview).toBe(true);

  const vote = await postGameAction(hostToken, matchId, "resolve-dispute", { gameNumber: 1, won: true });
  expect(await vote.json()).toMatchObject({ ok: true, resolved: false });

  const pendingVote = await getLobbyMatch(guestToken);
  expect(pendingVote.disputedGames[0].resolutionVote).toEqual({
    yours: false,
    youWon: false,
  });

  const disagreement = await postGameAction(guestToken, matchId, "resolve-dispute", { gameNumber: 1, won: true });
  expect(await disagreement.json()).toMatchObject({ ok: true, stillDisputed: true });

  const afterDisagreement = await getLobbyMatch(hostToken);
  expect(afterDisagreement.disputedGames[0].resolutionVote).toBeNull();

  await postGameAction(hostToken, matchId, "resolve-dispute", { gameNumber: 1, won: true });

  const agreement = await postGameAction(guestToken, matchId, "resolve-dispute", { gameNumber: 1, won: false });
  expect(await agreement.json()).toMatchObject({ ok: true, resolved: true });

  const resolvedMatch = await getLobbyMatch(hostToken);
  expect(resolvedMatch.disputedGames).toEqual([]);
});
