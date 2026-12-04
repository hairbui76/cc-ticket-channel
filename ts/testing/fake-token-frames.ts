// Redacted fixtures. Codex is shaped by app-server 0.173.0's generated
// ThreadTokenUsageUpdatedNotification schema. ACP is from the agy 1.5.24 staging prompt result.
export const CODEX_TOKEN_NOTIFICATION = {
  jsonrpc: "2.0",
  method: "thread/tokenUsage/updated",
  params: {
    threadId: "thread-redacted",
    turnId: "turn-redacted",
    tokenUsage: {
      total: { inputTokens: 120, cachedInputTokens: 45, cacheWriteInputTokens: 15, outputTokens: 22,
        reasoningOutputTokens: 10, totalTokens: 142 },
      last: { inputTokens: 70, cachedInputTokens: 25, cacheWriteInputTokens: 10, outputTokens: 12,
        reasoningOutputTokens: 6, totalTokens: 82 },
      modelContextWindow: 200_000,
    },
  },
};

export const AGY_PROMPT_RESPONSE = {
  jsonrpc: "2.0",
  id: 0,
  result: {
    stopReason: "end_turn",
    usage: { inputTokens: 16183, outputTokens: 844, cachedReadTokens: 22609, cachedWriteTokens: 0,
      thoughtTokens: 533, totalTokens: 39636 },
  },
};
