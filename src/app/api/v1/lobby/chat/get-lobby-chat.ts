import { prisma } from "@/lib/db";
import { hasOpponentCommented } from "@/lib/matches";
import { resolveQuickMessages } from "@/lib/quick-messages";
import { CHAT_HISTORY_LIMIT, chatPage } from "./sync";

export async function getLobbyChat(userId: string, matchId: string, opponentId: string, query: URLSearchParams) {
  // A cursor needs the previous page as well as new messages to verify the console's cache.
  const historySize = query.has("chatAfter") ? CHAT_HISTORY_LIMIT * 2 : CHAT_HISTORY_LIMIT;
  const [comments, viewer] = await Promise.all([
    prisma.matchComment.findMany({
      where: { matchId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: historySize,
      select: { id: true, body: true, authorId: true, author: { select: { username: true } } },
    }),
    prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { quickMessages: true },
    }),
  ]);

  // An older comment outside the polling window still prevents a free cancellation.
  const opponentCommented =
    comments.some((comment) => comment.authorId === opponentId) ||
    (comments.length === historySize && await hasOpponentCommented(matchId, opponentId));

  const page = chatPage(comments.reverse(), matchId, query);
  const chat = {
    quickMessages: resolveQuickMessages(viewer.quickMessages),
    reset: page.reset,
    messages: page.messages.map(({ id, authorId, author, body }) => ({
      id,
      yours: authorId === userId,
      author: author.username,
      body,
    })),
  };

  return { chat, opponentCommented };
}
