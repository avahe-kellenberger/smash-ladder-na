import { loadUnbannedAccount } from "@/lib/account";
import { createHash, createHmac, randomInt } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/db";
import { deriveConsoleToken, hashToken } from "@/lib/api-tokens";
import { LocalizedError } from "@/lib/localized-error";

// Exclude 0, 1, I, and O because they are easily confused on the switch screen.
const PAIRING_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const PAIRING_CODE_LENGTH = 4;
const MAX_PAIRING_CODE_ATTEMPTS = 10;
const LINK_LIFETIME_MS = 10 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

const hashDeviceSecret = (deviceSecret: string) => createHash("sha256").update(deviceSecret).digest("hex");

export const isValidDeviceSecret = (deviceSecret: string) => /^[a-f0-9]{64}$/.test(deviceSecret);
export const isValidPairingCode = (code: string) =>
  code.length === PAIRING_CODE_LENGTH &&
  [...code].every((character) => PAIRING_CODE_ALPHABET.includes(character));

export class PairingRateLimitError extends LocalizedError {
  constructor() {
    super({
      en: "Too many pairing attempts. Please try again later.",
      es: "Demasiados intentos de vinculación. Inténtalo de nuevo más tarde.",
    });
  }
}

// Limit code creation and guessing.
// The database updates the counter atomically, so concurrent requests cannot bypass it.
async function enforcePairingRateLimit(key: string, maxAttempts: number) {
  const now = new Date();
  const expiresAt = new Date(now.getTime() + RATE_LIMIT_WINDOW_MS);

  const rows = await prisma.$queryRaw<{ count: number }[]>`
    INSERT INTO "ConsoleLinkLimit" ("key", "count", "expiresAt")
    VALUES (${key}, 1, ${expiresAt})
    ON CONFLICT ("key") DO UPDATE SET
      "count" = CASE
        WHEN "ConsoleLinkLimit"."expiresAt" <= ${now} THEN 1
        ELSE "ConsoleLinkLimit"."count" + 1
      END,
      "expiresAt" = CASE
        WHEN "ConsoleLinkLimit"."expiresAt" <= ${now} THEN EXCLUDED."expiresAt"
        ELSE "ConsoleLinkLimit"."expiresAt"
      END
    WHERE "ConsoleLinkLimit"."expiresAt" <= ${now}
       OR "ConsoleLinkLimit"."count" < ${maxAttempts}
    RETURNING "count"
  `;

  // A full, unexpired window prevents the update and returns no row.
  if (rows.length === 0) {
    throw new PairingRateLimitError();
  }
}

export async function createConsoleLink(deviceSecret: string, clientIp: string | null) {
  if (clientIp && !process.env.AUTH_SECRET && process.env.NODE_ENV === "production") {
    throw new Error("AUTH_SECRET must be configured");
  }

  await prisma.consoleLinkLimit.deleteMany({ where: { expiresAt: { lte: new Date() } } });

  if (clientIp) {
    // Keep client addresses out of the rate-limit table.
    const hashedClientIp = createHmac("sha256", process.env.AUTH_SECRET || "local-development")
      .update(clientIp)
      .digest("hex");
    await enforcePairingRateLimit(`create:${hashedClientIp}`, 10);
  }

  await enforcePairingRateLimit("create:global", 1000);
  await prisma.consoleLink.deleteMany({ where: { expiresAt: { lte: new Date() } } });

  const secretHash = hashDeviceSecret(deviceSecret);
  const tokenHash = hashToken(deriveConsoleToken(deviceSecret));

  // Codes are short, so a randomly generated code may already be in use.
  // Try another one, but stop after a few collisions instead of looping forever.
  for (let attempt = 0; attempt < MAX_PAIRING_CODE_ATTEMPTS; attempt++) {
    let code = "";
    for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
      const randomIndex = randomInt(PAIRING_CODE_ALPHABET.length);
      code += PAIRING_CODE_ALPHABET[randomIndex];
    }

    try {
      return await prisma.consoleLink.create({
        data: {
          code,
          secretHash,
          tokenHash,
          expiresAt: new Date(Date.now() + LINK_LIFETIME_MS),
        },
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") {
        throw error;
      }

      // Retry only if the code is taken, otherwise fail.
      const codeInUse = await prisma.consoleLink.findUnique({ where: { code } });
      if (!codeInUse) {
        throw error;
      }
    }
  }
  throw new Error(`Could not generate a unique pairing code after ${MAX_PAIRING_CODE_ATTEMPTS} attempts`);
}

export async function linkConsoleToAccount(code: string, userId: string) {
  await loadUnbannedAccount(userId);
  await enforcePairingRateLimit(`approve:${userId}`, 10);

  return prisma.$transaction(async (tx) => {
    // Assign the account only if the code hasn't expired or been used.
    // This update prevents two accounts from approving the same code.
    const [link] = await tx.consoleLink.updateManyAndReturn({
      where: { code, userId: null, expiresAt: { gt: new Date() } },
      data: { userId },
      select: { tokenHash: true },
    });

    if (!link) {
      throw new LocalizedError({
        en: "The pairing code is invalid, has expired, or has already been used.",
        es: "El código de vinculación no es válido, ha caducado o ya se ha utilizado.",
      });
    }
    await tx.apiToken.create({ data: { userId, name: `switch ${code}`, tokenHash: link.tokenHash } });
  });
}

export async function getConsoleLinkStatus(code: string, deviceSecret: string) {
  if (!isValidPairingCode(code) || !isValidDeviceSecret(deviceSecret)) {
    return null;
  }

  const link = await prisma.consoleLink.findUnique({ where: { code } });
  if (!link || link.secretHash !== hashDeviceSecret(deviceSecret) || link.expiresAt <= new Date()) {
    return null;
  }

  if (!link.userId) {
    return { state: "pending" as const };
  }

  const apiToken = await prisma.apiToken.findUnique({ where: { tokenHash: link.tokenHash } });
  if (!apiToken || apiToken.revokedAt || apiToken.userId !== link.userId) {
    return null;
  }
  return { state: "approved" as const, api_token: deriveConsoleToken(deviceSecret) };
}

export async function confirmConsoleTokenSaved(code: string, deviceSecret: string) {
  if (!isValidPairingCode(code) || !isValidDeviceSecret(deviceSecret)) {
    return false;
  }

  // The switch reports that it saved the token, so remove the completed request.
  const deleted = await prisma.consoleLink.deleteMany({
    where: {
      code,
      secretHash: hashDeviceSecret(deviceSecret),
      userId: { not: null },
      expiresAt: { gt: new Date() },
    },
  });

  return deleted.count === 1;
}
