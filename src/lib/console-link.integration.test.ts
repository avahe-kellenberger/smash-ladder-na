import { describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import { resolveApiUser } from "@/lib/api-tokens";
import { createTestUser } from "@/test/factories";
import {
  confirmConsoleTokenSaved,
  createConsoleLink,
  getConsoleLinkStatus,
  isValidPairingCode,
  linkConsoleToAccount,
} from "./console-link";

const deviceSecret = "ab".repeat(32);
const otherDeviceSecret = "cd".repeat(32);

describe("console linking", () => {
  it("links an account and confirms the saved token", async () => {
    const user = await createTestUser();
    const link = await createConsoleLink(deviceSecret, null);

    expect(await getConsoleLinkStatus(link.code, deviceSecret)).toEqual({ state: "pending" });
    await linkConsoleToAccount(link.code, user.id);

    const status = await getConsoleLinkStatus(link.code, deviceSecret);
    if (!status || status.state !== "approved") {
      throw new Error("Expected an approved link");
    }

    const request = new Request("https://example.com/api/v1/me", {
      headers: { Authorization: `Bearer ${status.api_token}` },
    });
    expect(await resolveApiUser(request)).toBe(user.id);
    expect(await confirmConsoleTokenSaved(link.code, deviceSecret)).toBe(true);
    expect(await getConsoleLinkStatus(link.code, deviceSecret)).toBeNull();
  });

  it("rejects invalid or expired codes and incorrect device secrets", async () => {
    const user = await createTestUser();
    const link = await createConsoleLink(deviceSecret, null);

    expect(isValidPairingCode("ABC0")).toBe(false);
    expect(await getConsoleLinkStatus(link.code, otherDeviceSecret)).toBeNull();
    expect(await confirmConsoleTokenSaved(link.code, otherDeviceSecret)).toBe(false);

    await prisma.consoleLink.update({ where: { code: link.code }, data: { expiresAt: new Date(0) } });
    await expect(linkConsoleToAccount(link.code, user.id)).rejects.toThrow();
    expect(await getConsoleLinkStatus(link.code, deviceSecret)).toBeNull();
  });

  it("allows only one account to claim a code concurrently", async () => {
    const first = await createTestUser();
    const second = await createTestUser();
    const link = await createConsoleLink(deviceSecret, null);

    const results = await Promise.allSettled([
      linkConsoleToAccount(link.code, first.id),
      linkConsoleToAccount(link.code, second.id),
    ]);

    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(await prisma.apiToken.count()).toBe(1);
  });
});
