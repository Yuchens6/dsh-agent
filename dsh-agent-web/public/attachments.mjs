import { downloadAttachment } from "./downloads.mjs";
export async function uploadAttachment(file,api,key,config){
  if(!config.enabled)throw new Error("附件上传尚未启用。");
  const image=["image/png","image/jpeg","image/webp","image/gif"].includes(file.type);
  const document=config.documentExtensions?.includes(file.name.split(".").at(-1).toLowerCase());
  const maximum=image?config.maxFileBytes:document?(config.maxDocumentBytes??Infinity):0;
  if(!maximum || file.size<1 || file.size>maximum)throw new Error("文件类型不支持、文件为空或超过配置的大小限制。");
  const bytes=new Uint8Array(await file.arrayBuffer());let binary="";
  for(let i=0;i<bytes.length;i+=32768)binary+=String.fromCharCode(...bytes.subarray(i,i+32768));
  return api("/attachments","POST",{name:file.name,mediaType:file.type,data:btoa(binary)},key);
}
export const uploadImage=uploadAttachment;
export const attachmentRetentionHint=seconds=>seconds>0?`上传附件保存 ${seconds} 秒，到期后不可读取，请及时下载。`:"上传附件未启用自动过期。";
export function attachmentIds(draft){
  if(draft?.items.some(item=>!item.uploaded))throw new Error("请等待附件上传完成，或移除上传失败的附件。");
  return draft?.items.map(item=>item.uploaded.id)??[];
}
export function mountAttachmentPicker(parent,{$,button,api,draft,disabled,isCurrent}){
  const area=$("div",{class:"attachment-picker"}),status=$("p",{class:"small muted",role:"status"}),list=$("div",{});
  const picker=$("input",{type:"file",accept:"image/png,image/jpeg,image/webp,image/gif,.pdf,.docx,.xlsx,.pptx,.txt,.md,.csv,.json",multiple:true,"aria-label":"上传图片或文档附件",disabled:true});
  area.append($("label",{},"添加图片或文档",picker),status,list);parent.append(area);
  function draw(){
    if(!area.isConnected)return;
    list.replaceChildren(...draft.items.map(item=>$("div",{class:"actions"},$("span",{},item.file.name+" · "+(item.uploaded?"已上传":item.busy?"上传中…":item.error??"等待上传")),
      !item.busy&&!item.uploaded?button("重试",()=>upload(item)):null,button("移除",()=>{draft.items=draft.items.filter(x=>x!==item);draw();},"quiet",disabled))));
  }
  async function upload(item){
    if(item.busy || disabled)return;item.busy=true;draw();
    try{const uploaded=await uploadImage(item.file,api,item.key,draft.config);if(isCurrent()&&draft.items.includes(item))item.uploaded=uploaded;}
    catch(error){item.error=error.message;}
    finally{item.busy=false;draw();}
  }
  picker.addEventListener("change",async()=>{
    if(disabled || !isCurrent() || !draft.config?.enabled)return;
    const files=[...picker.files];picker.value="";
    if(draft.items.length+files.length>draft.config.maxPerMessage){status.textContent="每条消息最多 4 个附件。";return;}
    const added=files.map(file=>({file,key:crypto.randomUUID(),busy:false}));draft.items.push(...added);draw();
    for(const item of added){if(!isCurrent())break;await upload(item);}
  });
  draw();
  void (async()=>{
    try{draft.config??=await api("/attachments/config");if(!isCurrent()||!area.isConnected)return;
      picker.disabled=disabled||!draft.config.enabled;status.textContent=draft.config.enabled?"每条最多 4 个附件。图片最多 4 MiB，需视觉模型；文档不设单文件大小上限，受磁盘可用空间约束，支持 PDF、DOCX、XLSX、PPTX、TXT、Markdown、CSV、JSON。文档上传后由智能体按需解析；扫描 PDF 暂不支持 OCR。"+attachmentRetentionHint(draft.config.retentionSeconds):"附件上传尚未启用，请联系管理员。";
    }catch{if(area.isConnected)status.textContent="暂时无法获取上传配置。";}
  })();
}
export function attachmentLink(button,attachment){
  const expired=attachment.expiresAt && Date.parse(attachment.expiresAt)<=Date.now();
  const name=attachment.file?.name??attachment.image?.name??"附件";
  const link=button(name+(expired?"（已过期）":""),()=>downloadAttachment(attachment),"quiet");
  link.disabled=!!expired;
  if(attachment.expiresAt)link.title="到期时间："+new Date(attachment.expiresAt).toLocaleString();
  return link;
}
export function mountUploadedFiles(parent,{$,button,api,sessionId}){
  if(!sessionId)return;
  const section=$("details",{open:true}),rows=$("ul",{class:"file-tree-list"}),status=$("p",{class:"small muted"});let cursor;
  const more=button("更多上传附件",()=>load());more.hidden=true;
  section.append($("summary",{},"📁 上传附件"),rows,status,more);parent.append(section);
  async function load(){
    more.disabled=true;
    try{
      const page=await api(`/sessions/${sessionId}/attachments?limit=100${cursor?"&after="+cursor:""}`);
      if(!section.isConnected)return;
      rows.append(...page.items.map(a=>$("li",{},attachmentLink(button,a))));cursor=page.nextCursor;more.hidden=!cursor;
      status.textContent=rows.childNodes.length?"图片由模型直接查看，文档由智能体按需读取解析。点击文件名下载：文档保留原始字节，图片为规范化版本。":"本会话尚无已发送的附件。";
    }catch(error){if(section.isConnected)status.textContent="附件加载失败："+error.message;}
    finally{more.disabled=false;}
  }
  void load();
}
