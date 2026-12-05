"use client";

import { useActionState } from "react";
import { Button } from "@/components/ui/button";
import type { Lang } from "@/lib/i18n";
import { tr } from "@/lib/lang";
import { linkConsoleToAccountAction } from "./actions";

export function LinkConsoleForm({ lang }: { lang: Lang }) {
  const [state, formAction, isPending] = useActionState(linkConsoleToAccountAction, {
    error: null,
    linked: false,
  });

  if (state.linked) {
    return (
      <p>
        {tr(lang, {
          en: "Link approved. Your switch will finish linking automatically.",
          es: "Vinculación aprobada. Tu switch terminará de vincularse automáticamente.",
        })}
      </p>
    );
  }

  return (
    <form action={formAction} className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {tr(lang, {
          en: "Only approve a code shown on your own switch.",
          es: "Aprueba solo el código que aparezca en tu propia switch.",
        })}
      </p>
      <label className="flex flex-col gap-1 text-sm">
        {tr(lang, {
          en: "Pairing code",
          es: "Código de vinculación"
        })}
        <input
          name="code"
          maxLength={4}
          required
          autoCapitalize="characters"
          autoComplete="off"
          placeholder="K7PM"
          className="h-9 w-full rounded-lg border border-border bg-background px-3 font-mono uppercase outline-none focus-visible:border-ring"
        />
      </label>
      {state.error && (
        <p className="text-sm text-destructive" role="alert">
          {state.error}
        </p>
      )}
      <Button type="submit" disabled={isPending}>
        {tr(lang, {
          en: "Link switch",
          es: "Vincular switch"
        })}
      </Button>
    </form>
  );
}
