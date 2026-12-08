import { createSystemMessage, createUserMessage, freezeMessage, MessageId } from "@deepseek-ai/dsh-llm";
import { Session, SessionId } from "@deepseek-ai/dsh-session";
import type { ExecutionInput } from "@dsh-agent/contracts";
import type { Message } from "@dsh-agent/contracts";
import type { ContentBlock } from "@deepseek-ai/dsh-llm";
import type { ImageAttachmentRef,FileAttachmentRef } from "@deepseek-ai/dsh-attachment";
export function withoutExpiredAttachments(input:ExecutionInput,now=Date.now()):ExecutionInput{
  return {...input,context:{...input.context,
    ...(input.context.attachmentMessages?{attachmentMessages:input.context.attachmentMessages.map(m=>({...m,attachments:m.attachments.filter(a=>!a.expiresAt || Date.parse(a.expiresAt)>now)}))}:{}),
    messages:input.context.messages.map(message=>{
    const expired=(message.attachments??[]).filter(a=>a.expiresAt && Date.parse(a.expiresAt)<=now);
    if(!expired.length)return message;
    return {...message,attachments:message.attachments!.filter(a=>!expired.includes(a)),
      content:message.content+"\n[附件已过期，原文件不可读取，需要用户重新上传："+JSON.stringify(expired.map(a=>a.file?.name??a.image?.name??a.id))+"]"};
  })}};
}
export function attachmentMessages(input:ExecutionInput):Pick<Message,"id"|"attachments">[]{
  const all=new Map((input.context.attachmentMessages??[]).map(m=>[m.id,m as Pick<Message,"id"|"attachments">]));
  for(const message of input.context.messages)if(message.attachments?.length)all.set(message.id,message);
  return [...all.values()].sort((a,b)=>a.id.localeCompare(b.id));
}
export function messageContent(message:Message):ContentBlock[]{
  return [{type:"text",text:message.content},...(message.attachments??[]).map(a=>a.image
    ?{type:"image" as const,attachment:a.image as ImageAttachmentRef}
    :{type:"file" as const,attachment:a.file as FileAttachmentRef})];
}

// Expiry is a storage policy. Record replacements through DSH's native surface
// API, preserving the original events and deterministic request reconstruction.
export function attachmentExpiryProjection(input:ExecutionInput) {
  const messages=attachmentMessages(input);
  return (session:Session,now=Date.now()):void=>{
    const expired=new Map(messages.map(message=>[message.id,new Set((message.attachments??[])
      .filter(a=>a.expiresAt && Date.parse(a.expiresAt)<=now).map(a=>(a.image??a.file)!.attachmentId))]));
    if(![...expired.values()].some(ids=>ids.size))return;
    const active=new Set(session.surface.nodes);
    for(const event of session.snapshotEvents()) {
      if(!active.has(event.seq) || event.type!=="user/message")continue;
      const ids=expired.get(event.data.id);
      if(!ids?.size)continue;
      const message=session.deriveEventMessage(event);
      if(message?.role!=="user")continue;
      let changed=false;
      const content=message.content.map(block=>{
        if((block.type==="file" || block.type==="image") && ids.has(block.attachment.attachmentId)) {
          changed=true;
          return {type:"text" as const,text:"[附件已过期，原文件不可读取，需要用户重新上传："+block.attachment.name+"]"};
        }
        return block;
      });
      if(changed)session.append("user/message",createUserMessage({source:message.source,content}),{
        surfaceOp:{op:"replace",startSeq:event.seq,endSeq:event.seq},sourceEventSeqs:[event.seq]});
    }
  };
}

// One-time migration of pre-persistence Chat conversations. Subsequent turns
// resume the native log; never use this to overwrite an existing native session.
export function historySeed(input: ExecutionInput) {
  if (input.context.truncated) throw new Error("Truncated legacy context cannot be executed");
  const session = Session.create(SessionId(input.context.sessionId));
  let turn = 0, open = false;
  const close = () => {
    if (!open) return;
    session.append("step/end", { turn, step: 1 });
    session.append("turn/end", { turn, reason: { kind: "completed" } });
    open = false;
  };
  for (const item of input.context.messages.slice(0, -1)) {
    if (item.role === "user" || !open) {
      close(); turn++; open = true;
      session.append("turn/start", { turn });
      session.append("step/start", { turn, step: 1 });
      if(turn===1)session.append("system/message",{turn,step:1,message:createSystemMessage("")},{surfaceOp:"append"});
    }
    const content = messageContent(item);
    if (item.role === "user") {
      session.append("user/message", freezeMessage({ id: MessageId(item.id), role: "user", content,
        source: { kind: "user" } }), { surfaceOp: "append" });
    } else {
      session.append("assistant/message", { turn, step: 1, stream: [], message: freezeMessage({
        id: MessageId(item.id), role: "assistant", content, source: { kind: "model",
          provider: input.definition.model.provider, model: input.definition.model.name },
      }) }, { surfaceOp: "append" });
    }
  }
  close();
  return session.snapshotEvents();
}
