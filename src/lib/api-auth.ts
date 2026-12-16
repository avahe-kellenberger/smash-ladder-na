import { NextResponse } from "next/server";
import { UserStatus } from "@/generated/prisma/enums";
import { ACCOUNT_BANNED } from "@/lib/account";
import { hashToken } from "@/lib/api-tokens";
import { prisma } from "@/lib/db";

function unauthorized() {
  const response = NextResponse.json(
    { error: "Unauthorized" },
    { status: 401 },
  );

  return { ok: false, response } as const;
}

// The Switch keeps the link during a ban, but discards an invalid token on 401.
export function accountBannedResponse() {
  return NextResponse.json(
    { error: ACCOUNT_BANNED.en, code: "ACCOUNT_BANNED" },
    { status: 403 },
  );
}

export async function resolveApiUser(request: Request) {
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return unauthorized();

  const rawToken = header.slice("Bearer ".length).trim();
  if (!rawToken) return unauthorized();

  const tokenHash = hashToken(rawToken);
  const token = await prisma.apiToken.findUnique({
    where: { tokenHash, revokedAt: null },
    select: { userId: true, user: { select: { status: true } } },
  });

  if (!token) return unauthorized();

  if (token.user.status === UserStatus.BANNED) {
    return { ok: false, response: accountBannedResponse() } as const;
  }

  // A failed usage timestamp should never block an authenticated request.
  prisma.apiToken
    .update({ where: { tokenHash }, data: { lastUsedAt: new Date() } })
    .catch(() => {});

  return { ok: true, userId: token.userId } as const;
}
