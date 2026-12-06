import { expect, test } from "vitest";
import { GET, POST } from "./route";
import { POST as setRoomCode } from "./match-room-code/route";
import { generateApiToken } from "@/lib/api-tokens";
import { createTestUser } from "@/test/factories";
import { prisma } from "@/lib/db";
import { MatchStatus } from "@/generated/prisma/enums";

function createLobbyRequest(token: string, method: string) {
  return new Request("http://localhost/api/v1/lobby", {
    method,
    headers: { Authorization: `Bearer ${token}` },
  });
}

function createRoomCodeRequest(token: string, matchId: string, roomCode: string) {
  return new Request("http://localhost/api/v1/lobby/match-room-code", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ matchId, roomCode }),
  });
}

async function createMatch() {
  const first = await createTestUser({ arenaPassword: "1234" });
  const second = await createTestUser({ arenaPassword: "5678" });
  const firstToken = await generateApiToken(first.id, "switch");
  const secondToken = await generateApiToken(second.id, "switch");

  expect((await POST(createLobbyRequest(firstToken, "POST"))).status).toBe(200);
  expect((await POST(createLobbyRequest(secondToken, "POST"))).status).toBe(200);

  const firstResponse = await (await GET(createLobbyRequest(firstToken, "GET"))).json();
  const secondResponse = await (await GET(createLobbyRequest(secondToken, "GET"))).json();
  const firstMatch = firstResponse.entry.match;
  const secondMatch = secondResponse.entry.match;
  const hostToken = firstMatch.isHost ? firstToken : secondToken;
  const guestToken = firstMatch.isHost ? secondToken : firstToken;

  return { firstMatch, secondMatch, hostToken, guestToken };
}

test("matched players receive the host's arena details", async () => {
  const { firstMatch, secondMatch, hostToken, guestToken } = await createMatch();
  const hostPassword = firstMatch.isHost ? "1234" : "5678";

  expect(firstMatch.isHost).toBe(!secondMatch.isHost);
  expect(firstMatch.arenaPassword).toBe(hostPassword);
  expect(secondMatch.arenaPassword).toBe(hostPassword);

  const response = await setRoomCode(createRoomCodeRequest(hostToken, firstMatch.id, "ABC12"));
  expect(response.status).toBe(200);

  const guestResponse = await (await GET(createLobbyRequest(guestToken, "GET"))).json();
  expect(guestResponse.entry.match.roomCode).toBe("ABC12");
});

test("rejects invalid room code requests", async () => {
  const { firstMatch, hostToken, guestToken } = await createMatch();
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

  const oldMatch = await setRoomCode(createRoomCodeRequest(hostToken, "old-match", "ABC12"));
  expect(oldMatch.status).toBe(404);

  const invalidCode = await setRoomCode(createRoomCodeRequest(hostToken, firstMatch.id, "invalid"));
  expect(invalidCode.status).toBe(400);

  await prisma.ratingMatch.update({ where: { id: firstMatch.id }, data: { status: MatchStatus.DISPUTED } });
  const disputedMatch = await setRoomCode(createRoomCodeRequest(hostToken, firstMatch.id, "XYZ89"));
  expect(disputedMatch.status).toBe(404);

  const match = await prisma.ratingMatch.findUniqueOrThrow({ where: { id: firstMatch.id } });
  expect(match.roomCode).toBeNull();
});
