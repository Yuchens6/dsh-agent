import { downloadButton } from "./downloads.mjs";

// Virtual directories only. Maps keep names such as '__proto__' ordinary filenames.
export function buildFileTree(files) {
  const root={directories:new Map(),files:new Map()};
  for(const file of files){
    const parts=file.path.split("/");let node=root,prefix="";
    for(const name of parts.slice(0,-1)){
      prefix+= (prefix?"/":"")+name;
      if(!node.directories.has(name))node.directories.set(name,{name,path:prefix,directories:new Map(),files:new Map()});
      node=node.directories.get(name);
    }
    node.files.set(parts.at(-1),{...file,name:parts.at(-1)});
  }
  const sort=node=>({directories:[...node.directories.values()].sort((a,b)=>a.name.localeCompare(b.name,"zh-CN")).map(sort),
    files:[...node.files.values()].sort((a,b)=>a.name.localeCompare(b.name,"zh-CN")),...(node.name?{name:node.name,path:node.path}:{})});
  return sort(root);
}

export function mountFileTree(parent,{$,button,api,sessionId,onPending}) {
  const panel=$("section",{class:"panel session-file-tree","aria-label":"会话文件树"});
  const status=$("p",{class:"small muted",role:"status"}),body=$("div",{class:"file-tree-body"});
  const closed=new Set();let items=new Map(),workspaceId=null,cursor=null,pages=1,busy=false,fingerprint="",timer;
  const more=button("加载更多文件",()=>load(true)),refreshButton=button("刷新文件树",()=>load(false));
  more.hidden=true;
  panel.append($("div",{class:"actions"},$("h3",{},"会话文件树"),refreshButton),
    $("p",{class:"small muted"},"按目录展示文件与自动总结；点击文件名下载。"),status,body,more);parent.append(panel);
  function renderTree(node){
    const list=$("ul",{class:"file-tree-list"});
    for(const directory of node.directories){
      const details=$("details",{open:!closed.has(directory.path)});
      details.append($("summary",{},"📁 "+directory.name),renderTree(directory));
      details.addEventListener("toggle",()=>{if(details.open)closed.delete(directory.path);else closed.add(directory.path);});
      list.append($("li",{},details));
    }
    for(const file of node.files){
      const name=file.current?downloadButton(button,workspaceId,file.current,"📄 "+file.name):$("span",{class:"file-tree-name"},"📄 "+file.name);
      list.append($("li",{class:"file-tree-file"},$("div",{class:"file-tree-entry"},
        name),$("p",{class:"file-tree-summary"},fileSummaryLabel(file))));
    }
    return list;
  }
  async function load(append=false){
    if(busy || !panel.isConnected)return;
    if(!sessionId){status.textContent="发送第一条消息后，生成的文件将显示在这里。";return;}
    if(append && !cursor)return;
    busy=true;more.disabled=true;refreshButton.disabled=true;
    try{
      let next=append?cursor:null,loaded=0,newWorkspace=workspaceId;const collected=append?new Map(items):new Map();
      do{
        const page=await api(`/sessions/${sessionId}/files?${new URLSearchParams({limit:"100",...(next?{after:next}:{})})}`);
        if(!panel.isConnected)return;
        newWorkspace=page.workspaceId;
        for(const file of page.items)collected.set(file.path,file);
        next=page.nextCursor;loaded++;
      }while(!append && next && loaded<pages);
      workspaceId=newWorkspace;items=collected;cursor=next;pages=append?pages+1:loaded;
      const current=JSON.stringify([...items.values()]);
      if(current!==fingerprint){
        fingerprint=current;
        body.replaceChildren(renderTree(buildFileTree(items.values())));
      }
      more.hidden=!cursor;
      status.textContent=items.size?`已展示 ${items.size} 个关联文件${cursor?"，还有更多文件":""}。`:
        "尚无关联文件。Agent 成功保存文件后将自动显示。";
    }catch(error){if(panel.isConnected)status.textContent="文件树加载失败："+error.message;}
    finally{
      busy=false;more.disabled=false;refreshButton.disabled=false;clearTimeout(timer);
      const pending = panel.isConnected && [...items.values()].some(f=>f.current && (!f.summary || ["pending","running"].includes(f.summary.state)));
      if (panel.isConnected) onPending?.(pending);
      if(pending){
        timer=setTimeout(()=>void load(false),30000);timer.unref?.();
      }
    }
  }
  void load();return {refresh:()=>load(false),panel};
}
export function fileSummaryLabel(file){
  if(!file.current)return "文件已删除。";
  const prefix=file.state==="changed"?"文件已更新。":"";
  if(file.summary?.state==="ready")return prefix+file.summary.text+(file.summary.partial?"（基于提取到的部分内容）":"");
  return prefix+({pending:"等待自动总结…",running:"正在总结文件内容…",failed:"总结生成失败，文件仍可下载。",unsupported:"暂无法提取此文件内容进行总结。"}[file.summary?.state??"pending"]);
}
