import { NextResponse } from "next/server";
import { createConsoleLink, PairingRateLimitError, isValidDeviceSecret } from "@/lib/console-link";
import { extractClientIp } from "@/lib/ip-bans";

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body.device_secret !== "string" || !isValidDeviceSecret(body.device_secret)) {
    return NextResponse.json({ error: "Invalid device secret" }, { status: 400 });
  }

  try {
    // Trust IP headers by default because Vercel replaces client-supplied values.
    // A null IP skips the per-IP limit. A global limit applies to all requests.
    const clientIp = process.env.TRUST_PROXY_IP_HEADERS !== "false"
      ? extractClientIp(request.headers.get("x-forwarded-for"), request.headers.get("x-real-ip"))
      : null;

    const link = await createConsoleLink(body.device_secret, clientIp);

    return NextResponse.json(
      {
        pairing_code: link.code,
        expires_at: link.expiresAt.toISOString(),
      },
      { status: 201, headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    if (error instanceof PairingRateLimitError) {
      return NextResponse.json({ error: error.message }, { status: 429 });
    }

    console.error("Could not create console link", error);
    return NextResponse.json({ error: "Could not create pairing code" }, { status: 503 });
  }
}
