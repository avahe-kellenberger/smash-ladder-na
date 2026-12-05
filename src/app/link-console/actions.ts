"use server";

import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { getLang } from "@/lib/i18n";
import { tr } from "@/lib/lang";
import { errorMessage } from "@/lib/localized-error";
import { linkConsoleToAccount, isValidPairingCode } from "@/lib/console-link";

export type LinkConsoleState = {
  error: string | null;
  linked: boolean,
};

export async function linkConsoleToAccountAction(
  _previousState: LinkConsoleState,
  formData: FormData,
): Promise<LinkConsoleState> {
  const session = await auth();
  if (!session?.user?.id) {
    redirect("/link-console");
  }

  const code = String(formData.get("code") ?? "")
    .trim()
    .toUpperCase();

  if (!isValidPairingCode(code)) {
    return {
      error: tr(await getLang(), {
        en: "Enter a valid pairing code.",
        es: "Introduce un código de vinculación válido.",
      }),
      linked: false,
    };
  }

  try {
    await linkConsoleToAccount(code, session.user.id);
    return { error: null, linked: true };
  } catch (error) {
    return {
      error: errorMessage(error, await getLang()),
      linked: false
    };
  }
}
