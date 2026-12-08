// Existing scenarios describe complete text/tool frames in Chat Completions form.
// Only this test fixture converts those frames to the native Messages SSE protocol.
// One encoder belongs to one HTTP response; input calls must end at frame boundaries.
export function messagesEncoder() {
  let started = false, index = 0, open = false;
  const event = (type: string, value: Record<string, unknown> = {}) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`;
  return (source: string) => source.split("\n\n").filter(Boolean).map(frame => {
    if (!frame.startsWith("data: ")) return frame + "\n\n";
    const data = frame.slice(6);
    if (data === "[DONE]") return "";
    const chunk = JSON.parse(data);
    if (!chunk.choices) return frame + "\n\n";
    let result = "";
    if (!started) {
      started = true;
      result += event("message_start", { message: {
        id: "msg_fixture", type: "message", role: "assistant", model: "test", content: [],
        usage: { input_tokens: 0, output_tokens: 0 },
      } });
    }
    const choice = chunk.choices[0], delta = choice.delta ?? {};
    if (delta.content) {
      if (!open) {
        open = true;
        result += event("content_block_start", { index, content_block: { type: "text", text: "" } });
      }
      result += event("content_block_delta", { index, delta: { type: "text_delta", text: delta.content } });
    }
    for (const tool of delta.tool_calls ?? []) {
      if (open) { result += event("content_block_stop", { index }); index++; open = false; }
      result += event("content_block_start", { index, content_block: {
        type: "tool_use", id: tool.id, name: tool.function.name, input: {},
      } });
      result += event("content_block_delta", { index, delta: {
        type: "input_json_delta", partial_json: tool.function.arguments,
      } });
      result += event("content_block_stop", { index }); index++;
    }
    if (choice.finish_reason) {
      if (open) { result += event("content_block_stop", { index }); open = false; index++; }
      const usage = chunk.usage ?? {};
      result += event("message_delta", {
        delta: {
          stop_reason: choice.finish_reason === "length" ? "max_tokens" : choice.finish_reason === "tool_calls" ? "tool_use" : "end_turn",
          stop_sequence: null,
        },
        usage: {
          input_tokens: (usage.prompt_tokens ?? 0) - (usage.prompt_cache_hit_tokens ?? 0),
          output_tokens: usage.completion_tokens ?? 0,
          ...(usage.prompt_cache_hit_tokens ? { cache_read_input_tokens: usage.prompt_cache_hit_tokens } : {}),
        },
      });
      result += event("message_stop");
    }
    return result;
  }).join("");
}
