import { expect, test } from "vitest";
import { chatIdsHash, chatPage } from "./sync";

function cursor(ids: string[]) {
  return new URLSearchParams({
    chatMatch: "match",
    chatAfter: ids.at(-1) ?? "",
    chatHash: chatIdsHash(ids),
  });
}

test("chat hashes match the Switch client", () => {
  expect(chatIdsHash([])).toBe("cbf29ce484222325");
  expect(chatIdsHash(["one"])).toBe("0715b7b46adb7d5d");
  expect(chatIdsHash(["one", "two"])).toBe("c28e716f55d88ff3");
});

test("an empty cache can receive its first message without resetting", () => {
  const messages = [{ id: "one" }];
  expect(chatPage(messages, "match", cursor([]))).toEqual({ reset: false, messages });
});

test("a different match, unknown cursor or late message forces a fresh history", () => {
  const messages = [{ id: "one" }, { id: "two" }];
  const reset = { reset: true, messages };

  expect(chatPage(messages, "another", cursor(["one"]))).toEqual(reset);
  expect(chatPage(messages, "match", cursor(["missing"]))).toEqual(reset);
  expect(chatPage(messages, "match", cursor(["two"]))).toEqual(reset);
});

test("a full cache can roll forward until all 150 messages have been replaced", () => {
  const messages = Array.from({ length: 300 }, (_, index) => ({ id: String(index) }));
  const cached = cursor(messages.slice(0, 150).map(({ id }) => id));

  expect(chatPage(messages.slice(0, 151), "match", cached)).toEqual({
    reset: false,
    messages: [messages[150]],
  });
  expect(chatPage(messages, "match", cached)).toEqual({
    reset: true,
    messages: messages.slice(150),
  });
});
