import { afterEach, expect, test, vi } from "vitest";
import { prisma } from "@/lib/db";
import { COUNTERPICK_STAGES } from "@/lib/stages";
import { createDirectMatch } from "@/lib/lobby";
import { sendMatchComment } from "@/lib/match-comments";
import { GET as getMe } from "../me/route";
import { PATCH as updateRoomCode } from "./room-code/route";
import { POST as sendChat } from "./chat/route";
import { CHAT_HISTORY_LIMIT, chatIdsHash } from "./chat/sync";
import { DELETE, GET, POST } from "./route";
import { POST as handleGameAction } from "./game-action/route";
import { POST as updateMatch } from "./finished-match-action/route";
import { POST as setRoomCode } from "./match-room-code/route";
import { generateApiToken } from "@/lib/api-tokens";
import { createTestUser } from "@/test/factories";
import { CANCEL_GRACE_PERIOD_SECONDS, getRoomHostId, leaveMatch, requestMutualCancel } from "@/lib/matches";
import {
  CHARACTER_TIMEOUT_MS,
  REPORT_TIMEOUT_MS,
  STRIKE_TIMEOUT_MS,
  acceptProposedStage,
  pickGameCharacter,
  pickGameStage,
  proposeGameStage,
  reportGameResult,
  startFirstGame,
  strikeGameStage,
} from "@/lib/match-games";

function createApiRequest(token: string, method: string, path: string, query?: Record<string, string>) {
  const url = new URL(`http://localhost/api/v1/${path}`);
  url.search = new URLSearchParams(query).toString();

  return new Request(url, {
    method,
    headers: { Authorization: `Bearer ${token}` },
  });
}

async function joinQueue(userId: string, expectedStatus: "WAITING" | "PAIRED") {
  const token = await generateApiToken(userId, "switch");
  const response = await POST(createApiRequest(token, "POST", "lobby"));
  expect(response.status).toBe(200);
  expect((await response.json()).entry.status).toBe(expectedStatus);
  return token;
}

async function getLobbyMatch(token: string, query?: Record<string, string>) {
  const response = await GET(createApiRequest(token, "GET", "lobby", query));
  expect(response.status).toBe(200);
  const body = await response.json();
  return body.entry.match;
}

function expectTimeRemaining(seconds: number, timeoutMs: number) {
  const timeoutSeconds = timeoutMs / 1000;
  const elapsedTimeAllowanceSeconds = 30;
  expect(seconds).toBeGreaterThan(timeoutSeconds - elapsedTimeAllowanceSeconds);
  expect(seconds).toBeLessThanOrEqual(timeoutSeconds);
}

function postRequest(token: string, path: string, body: object) {
  return new Request(`http://localhost/api/v1/lobby/${path}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
}

function postRoomCode(token: string, matchId: string, roomCode: string) {
  return setRoomCode(postRequest(token, "match-room-code", { matchId, roomCode }));
}

function postFinishedAction(token: string, matchId: string, action: "leave" | "rematch") {
  return updateMatch(postRequest(token, "finished-match-action", { matchId, action }));
}

function postGameAction(token: string, matchId: string, action: string, details: object = {}) {
  return handleGameAction(postRequest(token, "game-action", { matchId, action, ...details }));
}

function postChat(token: string, matchId: string, quickMessageIndex: number) {
  return sendChat(postRequest(token, "chat", { matchId, quickMessageIndex }));
}

async function cancelTogether(matchId: string, hostId: string, guestId: string) {
  await requestMutualCancel(hostId, matchId);
  await requestMutualCancel(guestId, matchId);
}

async function createMatch() {
  const notificationsDisabled = ["DM_MATCH_FOUND", "DM_MATCH_REPORTS", "DM_DISPUTES"];
  const first = await createTestUser({ notificationsDisabled });
  const second = await createTestUser({ notificationsDisabled });
  const match = await prisma.$transaction((tx) => createDirectMatch(tx, first.id, second.id, "AUTO"));
  const [host, guest] = getRoomHostId(match) === first.id ? [first, second] : [second, first];
  const hostToken = await generateApiToken(host.id, "switch");
  const guestToken = await generateApiToken(guest.id, "switch");

  return {
    matchId: match.id,
    hostId: host.id,
    guestId: guest.id,
    hostToken,
    guestToken,
  };
}

async function createGameWithCharacters() {
  const match = await createMatch();
  const { matchId, hostId, guestId } = match;

  await startFirstGame(hostId, matchId);
  await pickGameCharacter(hostId, matchId, 1, "Mario");
  await pickGameCharacter(guestId, matchId, 1, "Fox");
  return match;
}

async function createPlayedGame(stage = "Battlefield") {
  const match = await createGameWithCharacters();
  const { hostId, guestId, matchId } = match;

  await proposeGameStage(hostId, matchId, 1, stage);
  await acceptProposedStage(guestId, matchId, 1);
  return match;
}

async function createContestedGame() {
  const match = await createPlayedGame();
  const { hostId, guestId, matchId } = match;
  await reportGameResult(hostId, matchId, 1, true);
  await reportGameResult(guestId, matchId, 1, true);

  return match;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

test("a ban blocks all authenticated endpoints until reinstatement", async () => {
  const user = await createTestUser();
  const token = await generateApiToken(user.id, "switch");
  await prisma.user.update({ where: { id: user.id }, data: { status: "BANNED" } });

  const endpoints = [
    ["GET", "me", getMe],
    ["GET", "lobby", GET],
    ["POST", "lobby", POST],
    ["DELETE", "lobby", DELETE],
    ["PATCH", "lobby/room-code", updateRoomCode],
    ["POST", "lobby/match-room-code", setRoomCode],
    ["POST", "lobby/game-action", handleGameAction],
    ["POST", "lobby/finished-match-action", updateMatch],
    ["POST", "lobby/chat", sendChat],
  ] as const;

  for (const [method, path, handle] of endpoints) {
    const endpoint = `${method} /api/v1/${path}`;
    const response = await handle(createApiRequest(token, method, path));
    expect(response.status, endpoint).toBe(403);
    expect(await response.json(), endpoint).toMatchObject({ code: "ACCOUNT_BANNED" });
  }

  await prisma.user.update({ where: { id: user.id }, data: { status: "ACTIVE" } });
  expect((await getMe(createApiRequest(token, "GET", "me"))).status).toBe(200);

  await prisma.apiToken.updateMany({ where: { userId: user.id }, data: { revokedAt: new Date() } });
  expect((await getMe(createApiRequest(token, "GET", "me"))).status).toBe(401);
});

test("console players must be in the launch region to join the queue", async () => {
  vi.stubEnv("LAUNCH_REGION_LOCK", "USA Pacific");
  const player = await createTestUser({ region: "USA East" });
  const token = await generateApiToken(player.id, "switch");

  const blocked = await POST(createApiRequest(token, "POST", "lobby"));
  expect(blocked.status).toBe(400);
  expect((await blocked.json()).error).toContain("USA Pacific");
  expect(await prisma.ratingLobbyEntry.count({ where: { userId: player.id } })).toBe(0);

  await prisma.user.update({ where: { id: player.id }, data: { region: "USA Pacific" } });
  const allowed = await POST(createApiRequest(token, "POST", "lobby"));
  expect(allowed.status).toBe(200);
  expect((await allowed.json()).entry.status).toBe("WAITING");
});

test("game actions enforce the launch region for authenticated players", async () => {
  const { hostToken, matchId } = await createMatch();
  vi.stubEnv("LAUNCH_REGION_LOCK", "USA Pacific");

  const blocked = await postGameAction(hostToken, matchId, "start");
  expect(blocked.status).toBe(400);
  expect((await blocked.json()).error).toContain("USA Pacific");
  expect(await prisma.matchGame.count({ where: { matchId } })).toBe(0);

  vi.stubEnv("LAUNCH_REGION_LOCK", "USA East");
  expect((await postGameAction(hostToken, matchId, "start")).status).toBe(200);
});

test.each([
  { path: "chat", handle: sendChat, payload: { quickMessageIndex: 0 } },
  { path: "game-action", handle: handleGameAction, payload: { action: "start" } },
])("$path blocks a player banned after authentication", async ({ path, handle, payload }) => {
  const { hostId, hostToken, matchId } = await createMatch();
  const body = { matchId, ...payload };
  const request = postRequest(hostToken, path, body);

  // Apply the ban after token authentication and before the action runs.
  vi.spyOn(request, "json").mockImplementationOnce(async () => {
    await prisma.user.update({ where: { id: hostId }, data: { status: "BANNED" } });
    return body;
  });

  const response = await handle(request);
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ code: "ACCOUNT_BANNED" });
  expect(await prisma.matchComment.count({ where: { matchId } })).toBe(0);
  expect(await prisma.matchGame.count({ where: { matchId } })).toBe(0);
});

test("quick chat uses the sender's slots and delivers each message once to the opponent", async () => {
  const { matchId, hostId, hostToken, guestToken } = await createMatch();
  const sender = await prisma.user.update({
    where: { id: hostId },
    data: { quickMessages: ["", "Good luck!", "", "Ready?"] },
  });

  const host = await getLobbyMatch(hostToken);
  expect(host.chat.quickMessages).toEqual(["Hey!", "Good luck!", "gg!", "Ready?"]);
  expect((await postChat(hostToken, matchId, 3)).status).toBe(200);

  const sent = await getLobbyMatch(hostToken);
  expect(sent.chat.messages).toMatchObject([{ body: "Ready?", author: sender.username, yours: true }]);
  expect(sent.matchOptions.exitAction).toBe("cancel");

  const guest = await getLobbyMatch(guestToken);
  expect(guest.chat.reset).toBe(true);
  expect(guest.chat.messages).toMatchObject([{ body: "Ready?", author: sender.username, yours: false }]);
  expect(guest.chat.quickMessages).toEqual(["Hey!", "glhf!", "gg!", "ggs!"]);

  const id = guest.chat.messages[0].id;
  const cursor = { chatMatch: matchId, chatAfter: id, chatHash: chatIdsHash([id]) };
  const unchanged = await getLobbyMatch(guestToken, cursor);
  expect(unchanged.chat).toMatchObject({ reset: false, messages: [] });
  expect(unchanged.matchOptions.exitAction).toBe("surrender");

  await postChat(hostToken, matchId, 0);
  const updated = await getLobbyMatch(guestToken, cursor);
  expect(updated.chat).toMatchObject({ reset: false, messages: [{ body: "Hey!" }] });
});

test("a full chat window tracks late arrivals and keeps older opponent activity for cancellation", async () => {
  const { matchId, hostId, guestId, guestToken } = await createMatch();
  // Only the oldest message is from the opponent. It falls outside even the two pages read for a cursor.
  const historySize = CHAT_HISTORY_LIMIT * 2 + 1;
  const idWidth = String(historySize).length;
  const ids = Array.from({ length: historySize }, (_, i) => String(i).padStart(idWidth, "0"));
  const createdAt = new Date();

  await prisma.matchComment.createMany({
    data: ids.map((id, index) => ({
      id, matchId, createdAt, authorId: index === 0 ? hostId : guestId, body: "hi",
    })),
  });

  const currentPage = ids.slice(-CHAT_HISTORY_LIMIT);
  const initial = await getLobbyMatch(guestToken);
  expect(initial.chat.messages).toHaveLength(CHAT_HISTORY_LIMIT);
  expect(initial.chat.messages[0].id).toBe(currentPage[0]);
  expect(initial.matchOptions.exitAction).toBe("surrender");

  const previousPage = ids.slice(-CHAT_HISTORY_LIMIT - 1, -1);
  const previousLastId = previousPage[previousPage.length - 1];
  const latestId = currentPage[currentPage.length - 1];
  const match = await getLobbyMatch(guestToken, {
    chatMatch: matchId,
    chatAfter: previousLastId,
    chatHash: chatIdsHash(previousPage),
  });

  expect(match.chat).toMatchObject({ reset: false, messages: [{ id: latestId }] });
  expect(match.matchOptions.exitAction).toBe("surrender");

  // The late write sorts between the last two messages already seen by the console.
  const lateId = `${previousLastId}a`;
  await prisma.matchComment.create({
    data: { id: lateId, matchId, createdAt, authorId: guestId, body: "late" },
  });

  const refreshed = await getLobbyMatch(guestToken, {
    chatMatch: matchId,
    chatAfter: latestId,
    chatHash: chatIdsHash(currentPage),
  });

  expect(refreshed.chat.reset).toBe(true);
  expect(refreshed.chat.messages).toHaveLength(CHAT_HISTORY_LIMIT);
  expect(refreshed.chat.messages[0].id).toBe(currentPage[1]);
  expect(refreshed.chat.messages.slice(-2)).toMatchObject([{ id: lateId }, { id: latestId }]);
});

test("quick chat requires the player's current match and a valid slot", async () => {
  const { matchId, hostToken } = await createMatch();
  const outsider = await createTestUser();
  const token = await generateApiToken(outsider.id, "switch");

  expect((await postChat(token, matchId, 0)).status).toBe(404);
  expect((await postChat(hostToken, "stale", 0)).status).toBe(404);
  expect((await postChat(hostToken, matchId, -1)).status).toBe(400);
  expect((await postChat(hostToken, matchId, 4)).status).toBe(400);
  expect(await prisma.matchComment.count({ where: { matchId } })).toBe(0);
});

test("typed and quick messages share a per-player limit across matches", async () => {
  const { hostToken, hostId, guestId, matchId } = await createMatch();
  const previous = await prisma.ratingMatch.create({
    data: { player1Id: hostId, player2Id: guestId, status: "CANCELLED", expiresAt: new Date() },
  });

  const messagesPerMinute = 15;
  await prisma.matchComment.createMany({
    data: Array.from({ length: messagesPerMinute - 2 }, () => ({
      matchId: previous.id, authorId: hostId, body: "hi",
    })),
  });

  await sendMatchComment(hostId, matchId, "Hello");
  expect((await postChat(hostToken, matchId, 0)).status).toBe(200);

  const blocked = await postChat(hostToken, matchId, 1);
  expect(blocked.status).toBe(400);
  expect((await blocked.json()).error).toContain("Too many requests");
  expect(await prisma.matchComment.count({ where: { matchId } })).toBe(2);
});

test("each player can chat after the match until they leave", async () => {
  const { matchId, hostId, guestId, hostToken, guestToken } = await createMatch();
  await cancelTogether(matchId, hostId, guestId);

  expect((await postChat(hostToken, matchId, 2)).status).toBe(200);
  const guest = await getLobbyMatch(guestToken);
  expect(guest.chat.messages).toMatchObject([{ body: "gg!", yours: false }]);

  await leaveMatch(hostId, matchId);
  const afterLeaving = await postChat(hostToken, matchId, 3);
  expect(afterLeaving.status).toBe(400);
  expect((await afterLeaving.json()).error).toContain("left this match");

  expect((await postChat(guestToken, matchId, 2)).status).toBe(200);
  await leaveMatch(guestId, matchId);
  expect((await postChat(guestToken, matchId, 3)).status).toBe(400);
  expect(await prisma.matchComment.count({ where: { matchId } })).toBe(2);
});

test("lobby polling retries pairing when players' rating ranges widen", async () => {
  const preferences = {
    gamesPlayed: 50,
    maxRatingGap: 100,
    widenFiltersWhileWaiting: true,
    notificationsDisabled: ["DM_MATCH_FOUND"],
  };

  const first = await createTestUser({ ...preferences, rating: 1500 });
  const second = await createTestUser({ ...preferences, rating: 1680 });
  const firstToken = await joinQueue(first.id, "WAITING");
  await joinQueue(second.id, "WAITING");

  const before = await GET(createApiRequest(firstToken, "GET", "lobby"));
  const waiting = (await before.json()).entry;
  expect(waiting.status).toBe("WAITING");

  await prisma.ratingLobbyEntry.updateMany({
    where: { userId: { in: [first.id, second.id] }, status: "WAITING" },
    data: { joinedAt: new Date(Date.now() - 6 * 60 * 1000) },
  });

  const after = await GET(createApiRequest(firstToken, "GET", "lobby"));
  const paired = (await after.json()).entry;
  expect(paired.status).toBe("PAIRED");
  const players = [paired.match.player1Id, paired.match.player2Id];
  expect(players).toContain(first.id);
  expect(players).toContain(second.id);
});

test("matched players receive the host's arena details", async () => {
  const notificationsDisabled = ["DM_MATCH_FOUND"];
  const first = await createTestUser({ arenaPassword: "1234", notificationsDisabled });
  const second = await createTestUser({ arenaPassword: "5678", notificationsDisabled });
  const firstToken = await joinQueue(first.id, "WAITING");
  const secondToken = await joinQueue(second.id, "PAIRED");

  const firstMatch = await getLobbyMatch(firstToken);
  const secondMatch = await getLobbyMatch(secondToken);
  const hostPassword = firstMatch.isHost ? first.arenaPassword : second.arenaPassword;
  expect(secondMatch.id).toBe(firstMatch.id);
  expect(secondMatch.isHost).toBe(!firstMatch.isHost);
  expect(firstMatch.arenaPassword).toBe(hostPassword);
  expect(secondMatch.arenaPassword).toBe(hostPassword);

  const hostToken = firstMatch.isHost ? firstToken : secondToken;
  const guestToken = firstMatch.isHost ? secondToken : firstToken;
  const response = await postRoomCode(hostToken, firstMatch.id, "ABC12");
  expect(response.status).toBe(200);

  const guestMatch = await getLobbyMatch(guestToken);
  expect(guestMatch.roomCode).toBe("ABC12");
});

test("console players can review and resolve a dispute in the final game", async () => {
  const { matchId, hostToken, guestToken, hostId, guestId } = await createMatch();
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
  expect(resolvedMatch.reportedWinnerId).toBe(hostId);
  expect(resolvedMatch.disputedGames).toEqual([]);
});

test("rejects invalid room code requests", async () => {
  const { matchId, hostToken, guestToken, hostId, guestId } = await createMatch();
  const invalidRequest = new Request("http://localhost/api/v1/lobby/match-room-code", {
    method: "POST",
    headers: { Authorization: `Bearer ${hostToken}` },
    body: "{",
  });
  const invalidResponse = await setRoomCode(invalidRequest);
  expect(invalidResponse.status).toBe(400);
  expect(await invalidResponse.json()).toEqual({ error: "Invalid JSON" });

  const guestResponse = await postRoomCode(guestToken, matchId, "ABC12");
  expect(guestResponse.status).toBe(400);
  expect(await guestResponse.json()).toEqual({ error: "Only the assigned host can set the room code" });

  const oldMatch = await postRoomCode(hostToken, "old-match", "ABC12");
  expect(oldMatch.status).toBe(404);

  const invalidCode = await postRoomCode(hostToken, matchId, "invalid");
  expect(invalidCode.status).toBe(400);

  await cancelTogether(matchId, hostId, guestId);

  const finishedMatch = await postRoomCode(hostToken, matchId, "XYZ89");
  expect(finishedMatch.status).toBe(404);
  expect((await getLobbyMatch(guestToken)).roomCode).toBeNull();
});

test("players can request a rematch and leave a finished match", async () => {
  const { matchId, hostToken, guestToken, hostId, guestId } = await createMatch();

  expect((await postFinishedAction(hostToken, matchId, "leave")).status).toBe(404);
  expect((await postRoomCode(hostToken, matchId, "ABC12")).status).toBe(200);
  await cancelTogether(matchId, hostId, guestId);

  expect((await postFinishedAction(hostToken, matchId, "rematch")).status).toBe(200);

  const guestMatch = await getLobbyMatch(guestToken);
  expect(guestMatch.id).toBe(matchId);
  expect(guestMatch.opponentUnavailable).toBe(false);
  const hostIsFirst = guestMatch.player1Id === hostId;
  expect(guestMatch.player1RematchRequestedAt).toEqual(hostIsFirst ? expect.any(String) : null);
  expect(guestMatch.player2RematchRequestedAt).toEqual(hostIsFirst ? null : expect.any(String));

  expect((await postFinishedAction(guestToken, matchId, "rematch")).status).toBe(200);

  const rematch = await getLobbyMatch(hostToken);
  expect(rematch.id).not.toBe(matchId);
  expect(rematch.isHost).toBe(true);
  expect(rematch.roomCode).toBe("ABC12");
  expect((await getLobbyMatch(guestToken)).roomCode).toBe("ABC12");

  await cancelTogether(rematch.id, hostId, guestId);

  const response = await postFinishedAction(hostToken, rematch.id, "leave");

  expect(response.status).toBe(200);
  const finishedMatch = await getLobbyMatch(guestToken);
  const hostLeftFirstSeat = finishedMatch.player1Id === hostId;
  expect(finishedMatch.player1LeftAt).toEqual(hostLeftFirstSeat ? expect.any(String) : null);
  expect(finishedMatch.player2LeftAt).toEqual(hostLeftFirstSeat ? null : expect.any(String));
});

test("console players can report a connection problem", async () => {
  const { matchId, hostToken, guestToken, hostId, guestId } = await createMatch();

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

test("suspended console players can chat but cannot report connections", async () => {
  const { matchId, hostToken, hostId } = await createMatch();
  await prisma.user.update({ where: { id: hostId }, data: { status: "SUSPENDED" } });

  expect((await postChat(hostToken, matchId, 0)).status).toBe(200);
  expect(await prisma.matchComment.count({ where: { matchId, authorId: hostId } })).toBe(1);

  const response = await postGameAction(hostToken, matchId, "report-connection");
  expect(response.status).toBe(400);
  expect(await prisma.connectionReport.count({ where: { matchId } })).toBe(0);
});

test("console players can cancel an unstarted match after the grace period", async () => {
  const { matchId, hostToken } = await createMatch();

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
  const { matchId, guestToken, hostId } = await createMatch();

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
  const { matchId, hostToken, guestToken } = await createMatch();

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
  const { matchId, hostToken, guestToken } = await createMatch();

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

  const proposal = await postGameAction(hostToken, matchId, "propose", {
    gameNumber: 1,
    stage: "Battlefield",
  });

  expect(proposal.status).toBe(200);
  const guestBeforePick = await getLobbyMatch(guestToken);
  expect(guestBeforePick.game).toMatchObject({
    number: 1,
    phase: "character",
    yourTurn: true,
    opponentCharacter: null,
    stageProposal: { stage: "Battlefield", yours: false },
  });
  expectTimeRemaining(guestBeforePick.game.timeRemainingSeconds, CHARACTER_TIMEOUT_MS);

  const guestPickResponse = await postGameAction(guestToken, matchId, "character", {
    gameNumber: 1,
    character: "Fox",
  });

  expect(guestPickResponse.status).toBe(200);

  const hostAfterPick = await getLobbyMatch(hostToken);
  const guestAfterPick = await getLobbyMatch(guestToken);
  expectTimeRemaining(guestAfterPick.game.timeRemainingSeconds, STRIKE_TIMEOUT_MS);
  expect(hostAfterPick.game).toMatchObject({
    phase: "striking",
    yourTurn: expect.any(Boolean),
    yourCharacter: "Mario",
    opponentCharacter: "Fox",
  });

  expect(guestAfterPick.game).toMatchObject({
    phase: "striking",
    strikeCount: expect.any(Number),
    yourTurn: !hostAfterPick.game.yourTurn,
    yourCharacter: "Fox",
    opponentCharacter: "Mario",
  });
});

test("console stage actions expose strikes and reject stale proposal acceptance", async () => {
  const { matchId, hostToken, guestToken } = await createGameWithCharacters();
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
  const stages = COUNTERPICK_STAGES;
  const { matchId, hostToken, guestToken, hostId, guestId } = await createPlayedGame(stages[3]);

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
  const { matchId, hostToken, guestToken } = await createPlayedGame();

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

  expect(guestMatch.matchOptions.exitAction).toBe("surrender");
  expectTimeRemaining(guestMatch.game.timeRemainingSeconds, REPORT_TIMEOUT_MS);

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
  expect(contested.disputedGames).toEqual([
    {
      number: 1,
      underReview: false,
      youReportedWon: true,
      resolutionVote: null,
      yourConfirmed: false,
      opponentConfirmed: false,
    },
  ]);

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
  expect(resolvedMatch.matchOptions.exitAction).toBe("surrender");
  expect(resolvedMatch.score).toEqual({ yours: 1, opponent: 0 });
  expect(resolvedMatch.disputedGames).toEqual([]);
});
