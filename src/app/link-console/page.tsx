import { auth, primaryProviderId, signIn } from "@/auth";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { getLang } from "@/lib/i18n";
import { tr } from "@/lib/lang";
import { LinkConsoleForm } from "./form";

export default async function LinkConsolePage() {
  const [session, lang] = await Promise.all([auth(), getLang()]);

  return (
    <main className="mx-auto w-full max-w-lg px-6 py-16">
      <h1 className="text-2xl font-semibold">{tr(lang, {
        en: "Link a switch",
        es: "Vincular una switch"
      })}</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        {tr(lang, {
          en: "Enter the code shown on your switch.",
          es: "Introduce el código que aparece en tu switch."
        })}
      </p>
      <Card className="mt-6">
        <CardContent className="space-y-4 pt-4">
          {session?.user?.id ? (
            <LinkConsoleForm lang={lang} />
          ) : (
            <form
              action={async () => {
                "use server";
                await signIn(primaryProviderId, { redirectTo: "/link-console" });
              }}
            >
              <Button type="submit">{tr(lang, {
                en: "Sign in to link",
                es: "Inicia sesión para vincular"
              })}</Button>
            </form>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
