import { randomBytes, createHash } from "node:crypto";
import { prisma } from "@/lib/db";
import { LocalizedError } from "@/lib/localized-error";

// Identifiable prefix (like GitHub PATs) so a leaked token is recognizable
// on sight. Only the hash is ever persisted — same reasoning as a password,
// a DB read alone can't hand out something usable.
const TOKEN_PREFIX = "snma_";

export function hashToken(rawToken: string) {
  return createHash("sha256").update(rawToken).digest("hex");
}

// Derive the token from the device secret during polling so the server does not need to store the raw token.
export function deriveConsoleToken(deviceSecret: string) {
  return TOKEN_PREFIX + createHash("sha256").update("console-link\0").update(deviceSecret).digest("base64url");
}

export async function generateApiToken(userId: string, name: string) {
  const trimmedName = name.trim();
  if (!trimmedName)
    throw new LocalizedError({
      en: "Give the token a name so you can tell it apart later.",
      es: "Ponle un nombre al token para distinguirlo después.",
    });

  const rawToken = TOKEN_PREFIX + randomBytes(32).toString("base64url");
  await prisma.apiToken.create({
    data: { userId, name: trimmedName, tokenHash: hashToken(rawToken) },
  });
  // Only time the raw value exists outside this function — the caller must
  // show it to the player now, it can't be recovered afterward.
  return rawToken;
}

export async function listApiTokens(userId: string) {
  return prisma.apiToken.findMany({
    where: { userId, revokedAt: null },
    orderBy: { createdAt: "desc" },
    select: { id: true, name: true, createdAt: true, lastUsedAt: true },
  });
}

export async function revokeApiToken(userId: string, tokenId: string) {
  // Scoped to userId so one player can't revoke another's token by guessing
  // an id — updateMany silently no-ops instead of throwing on a mismatch.
  await prisma.apiToken.updateMany({
    where: { id: tokenId, userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}
