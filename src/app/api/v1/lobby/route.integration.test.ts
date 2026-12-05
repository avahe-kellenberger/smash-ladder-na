import { expect, test } from "vitest";
import { GET, POST } from "./route";
import { generateApiToken } from "@/lib/api-tokens";
import { createTestUser } from "@/test/factories";

function request(token: string, method: string) {
  return new Request("http://localhost/api/v1/lobby", {
    method,
    headers: { Authorization: `Bearer ${token}` },
  });
}

test("matched players receive the host and arena password", async () => {
  const first = await createTestUser({ arenaPassword: "1234" });
  const second = await createTestUser({ arenaPassword: "5678" });
  const firstToken = await generateApiToken(first.id, "switch");
  const secondToken = await generateApiToken(second.id, "switch");

  expect((await POST(request(firstToken, "POST"))).status).toBe(200);
  expect((await POST(request(secondToken, "POST"))).status).toBe(200);

  const firstResponse = await (await GET(request(firstToken, "GET"))).json();
  const secondResponse = await (await GET(request(secondToken, "GET"))).json();
  const firstMatch = firstResponse.entry.match;
  const secondMatch = secondResponse.entry.match;
  const hostPassword = firstMatch.isHost ? "1234" : "5678";

  expect(firstMatch.isHost).toBe(!secondMatch.isHost);
  expect(firstMatch.arenaPassword).toBe(hostPassword);
  expect(secondMatch.arenaPassword).toBe(hostPassword);
});
