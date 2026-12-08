// An unopened conversation is only browser memory: no server-side session or workspace request.
export function conversationDraft(item, projectId) {
  return { name: item.name, definition: { id: item.id, version: item.version }, ...(projectId ? { projectId } : {}), attempt: null, inFlight: null };
}

export function submitFirstMessage(draft, content, api, maxCharacters = 32000,attachmentIds=[]) {
  const text = content.trim();
  if (!text || text.length > maxCharacters) return Promise.reject(new Error("消息为空或超过单条文本传输容量。"));
  if (draft.attempt && (draft.attempt.body.content !== text || JSON.stringify(draft.attempt.body.attachmentIds??[])!==JSON.stringify(attachmentIds)))
    return Promise.reject(new Error("上次发送结果尚未确认，请先用原消息重试，避免重复创建会话。"));
  if (draft.inFlight) return draft.inFlight;
  draft.attempt ??= { key: crypto.randomUUID(), uncertain: false,
    body: { title: draft.name.slice(0, 160) + " · " + new Date().toLocaleString("zh-CN", { hour: "2-digit", minute: "2-digit" }),
      definition: { ...draft.definition }, ...(draft.projectId ? { projectId: draft.projectId } : {}), content: text,...(attachmentIds.length?{attachmentIds:[...attachmentIds]}:{}) } };
  const attempt = draft.attempt;
  draft.inFlight = Promise.resolve().then(() => api("/sessions/start", "POST", structuredClone(attempt.body), attempt.key))
    .catch(error => {
      // A prior ambiguous response remains ambiguous even if a later retry is rate-limited / rejected.
      if (!attempt.uncertain && [400, 401, 403, 404, 413, 429].includes(error.status)) draft.attempt = null;
      else attempt.uncertain = true;
      throw error;
    }).finally(() => { draft.inFlight = null; });
  return draft.inFlight;
}
