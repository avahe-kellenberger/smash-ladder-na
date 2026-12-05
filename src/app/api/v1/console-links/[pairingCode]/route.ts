import { NextResponse } from "next/server";
import { confirmConsoleTokenSaved, getConsoleLinkStatus } from "@/lib/console-link";

type Context = { params: Promise<{ pairingCode: string }> };
const noStoreHeaders = { "Cache-Control": "private, no-store" };

export async function GET(request: Request, { params }: Context) {
  const { pairingCode } = await params;
  const link = await getConsoleLinkStatus(pairingCode, request.headers.get("X-Device-Secret") ?? "");
  if (!link) {
    return NextResponse.json({ error: "Link not found" }, { status: 404, headers: noStoreHeaders });
  }
  return NextResponse.json(link, { headers: noStoreHeaders });
}

export async function DELETE(request: Request, { params }: Context) {
  const { pairingCode } = await params;
  const deleted = await confirmConsoleTokenSaved(pairingCode, request.headers.get("X-Device-Secret") ?? "");
  if (!deleted) {
    return NextResponse.json({ error: "Link not found" }, { status: 404, headers: noStoreHeaders });
  }
  return new NextResponse(null, { status: 204, headers: noStoreHeaders });
}
