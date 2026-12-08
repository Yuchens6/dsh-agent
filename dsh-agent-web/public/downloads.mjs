const maxBytes=8*1024*1024;
export function downloadUrl(workspaceId,file) {
  const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if(!uuid.test(workspaceId)||!uuid.test(file.version)||typeof file.path!=="string"||!file.path)throw new Error("文件下载信息不完整，请刷新列表。");
  return `/api/v1/workspaces/${workspaceId}/download?${new URLSearchParams({path:file.path,version:file.version})}`;
}
function saveBlob(blob,name){
  const url=URL.createObjectURL(blob),link=document.createElement("a");
  link.href=url;link.download=name;link.hidden=true;document.body.append(link);
  try{link.click();}finally{link.remove();setTimeout(()=>URL.revokeObjectURL(url),30_000);}
}
export async function downloadWorkspaceFile(workspaceId,file,{fetchImpl=fetch,save=saveBlob}={}) {
  const isPresentation=file.mediaType==="application/vnd.openxmlformats-officedocument.presentationml.presentation" || /\.pptx$/i.test(file.path);
  return downloadFile(downloadUrl(workspaceId,file),file,{fetchImpl,save,maximumBytes:isPresentation?file.sizeBytes:maxBytes});
}
export async function downloadAttachment(attachment,options){
  if(!/^[0-9a-f-]{36}$/i.test(attachment.id))throw new Error("附件信息无效。");
  const extension=attachment.image?.mediaType.split("/")[1].replace("jpeg","jpg");
  const name=attachment.file?.name??(attachment.image?.name??"image").replace(/\.[^.]*$/,"")+"."+extension;
  return downloadFile(`/api/v1/attachments/${attachment.id}/download`,{path:name,sizeBytes:(attachment.image??attachment.file).bytes},{...options,maximumBytes:(attachment.image??attachment.file).bytes});
}
async function downloadFile(url,file,{fetchImpl=fetch,save=saveBlob,maximumBytes=maxBytes}={}){
  const response=await fetchImpl(url,{credentials:"same-origin",redirect:"error",cache:"no-store",signal:AbortSignal.timeout(30_000)});
  if(!response.ok){
    await response.body?.cancel();
    throw new Error(response.status===410?"附件已过期，请重新上传。":response.status===401?"登录已过期，请刷新页面后重新登录。":response.status===404?"该文件版本已被覆盖、删除或不可访问，请刷新文件列表后选择当前版本。":response.status===403?"没有下载此文件的权限。":"下载失败，文件服务暂不可用，请稍后重试。");
  }
  if(!/^attachment(?:;|$)/i.test(response.headers.get("content-disposition")??"")){await response.body?.cancel();throw new Error("下载响应无效，请重试。");}
  const reader=response.body?.getReader();if(!reader)throw new Error("文件内容不可用。");
  const parts=[];let length=0;
  try{while(true){const part=await reader.read();if(part.done)break;length+=part.value.byteLength;if(length>maximumBytes)throw new Error("文件超过下载大小限制。");parts.push(part.value);}}
  finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
  if(length!==file.sizeBytes)throw new Error("文件下载不完整，请重试。");
  // Always a download, never navigate to generated HTML/SVG or insert model output into the page.
  await save(new Blob(parts,{type:"application/octet-stream"}),file.path.split("/").at(-1));
}
export function downloadButton(button,workspaceId,file,label="下载") {
  let busy=false;
  const control=button(label,async()=>{
    if(busy)return;busy=true;control.disabled=true;control.textContent="下载中…";
    try{await downloadWorkspaceFile(workspaceId,file);}
    finally{busy=false;control.disabled=false;control.textContent=label;}
  },"button");
  return control;
}
