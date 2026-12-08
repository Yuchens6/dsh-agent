import { isAbsolute, join } from "node:path";
import { createHash } from "node:crypto";
import type { ExecutionInput } from "@dsh-agent/contracts";
import { SessionId, type Session } from "@deepseek-ai/dsh-session";

export interface NativeSessionConfig { root: string; namespace?: string }

/** Storage names come exclusively from the authorized execution binding. */
export function nativeSessionLocation(input: ExecutionInput, config: NativeSessionConfig) {
  if (!isAbsolute(config.root)) throw new Error("DSH_SESSION_ROOT must be absolute");
  const {workspaceId, agentDefinitionId, agentDefinitionVersion} = input.context.binding;
  if (config.namespace && !/^[a-zA-Z0-9_-]+$/.test(config.namespace)) throw new Error("Invalid native session namespace");
  // Exact identity case matters even on Windows' case-insensitive filesystem.
  // A fixed-length binding digest also avoids long paths from definition/step ids.
  const scope=createHash("sha256").update(JSON.stringify([
    workspaceId.toLowerCase(),agentDefinitionId,agentDefinitionVersion,config.namespace ?? "conversation",
  ])).digest("hex");
  return {
    root: join(config.root, scope),
    id: SessionId(input.context.sessionId.toLowerCase()),
  };
}

/** Platform idempotency uses DSH's durable message id, not a second transcript. */
export function completedNativeReply(session: Session, messageId: string): string | undefined {
  const events = session.snapshotEvents();
  const start = events.findIndex(e => e.type === "user/message" && e.data.id === messageId);
  if (start < 0) return undefined;
  const rest = events.slice(start + 1);
  const end = rest.findIndex(e => e.type === "turn/end");
  const terminal = rest[end];
  if (terminal?.type !== "turn/end" || terminal.data.reason.kind !== "completed") {
    throw new Error("Native message already admitted but not completed; do not replay possible tool side effects");
  }
  const answer = rest.slice(0, end).findLast(e => e.type === "assistant/message");
  if (answer?.type !== "assistant/message") throw new Error("Completed native turn has no assistant message");
  return answer.data.message.content.filter(b => b.type === "text").map(b => b.text).join("");
}
