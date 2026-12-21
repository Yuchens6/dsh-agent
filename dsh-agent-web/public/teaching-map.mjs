const version=n=>n.draft??n.current;
const stateOf=n=>n.draft?"待确认":n.stale.length?"待同步":"已发布";
function layout(nodes){
  const byId=new Map(nodes.map(n=>[n.id,n])),depth=new Map(),pending=new Set(nodes);
  while(pending.size){
    const count=pending.size;
    for(const node of pending){
      const inputs=version(node).inputs.filter(i=>byId.has(i.id));
      if(inputs.some(i=>!depth.has(i.id)))continue;
      depth.set(node.id,Math.max(0,...inputs.map(i=>depth.get(i.id)+1)));
      pending.delete(node);
    }
    if(count===pending.size)break;
  }
  const cols=[],points=new Map();
  for(const n of nodes){
    const i=depth.get(n.id)??0;
    (cols[i]??=[]).push(n);
  }
  const rows=Math.max(1,...cols.map(c=>c.length));
  cols.forEach((col,i)=>col.forEach((n,j)=>points.set(n.id,{x:24+i*270,y:24+(j+(rows-col.length)/2)*127})));
  return {points,width:cols.length*270+4,height:rows*127+22};
}
function svg(tag,attrs){
  const el=document.createElementNS("http://www.w3.org/2000/svg",tag);
  for(const [key,value] of Object.entries(attrs))el.setAttribute(key,value);
  return el;
}
export function mapPanel(s,ui){
  const {$,button,nameOf,artifact,pick,focus,discuss}=ui;
  const root=$("div",{class:"qh-map"});
  const viewport=$("div",{class:"qh-viewport",tabindex:0,"aria-label":"教学关系地图，可拖动空白区域平移"});
  const detail=$("div",{class:"qh-detail"});
  const nodes=s.nodes,byId=new Map(nodes.map(n=>[n.id,n]));
  const filter=$("select",{"aria-label":"筛选产物类型"},$("option",{value:""},"全部类型"),
    [...new Set(nodes.map(n=>version(n).kind))].map(k=>$("option",{value:k},nameOf(k))));
  const status=$("select",{"aria-label":"筛选产物状态"},["全部状态","待确认","待同步","已发布"].map((v,i)=>$("option",{value:i?v:""},v)));
  const selection=byId.get(focus)??nodes.find(n=>n.stale.length||n.draft)??nodes[0];
  let selected=selection?.id,scale=1,drag;
  const zoom=$("span",{class:"small muted"},"100%");
  const row=(...items)=>$("div",{class:"qh-row"},items);
  const adjust=d=>{scale=d?Math.min(1.6,Math.max(.4,scale+d)):1;paint(true);};
  root.append(row(filter,status,button("－",()=>adjust(-.2),"button compact"),zoom,
    button("＋",()=>adjust(.2),"button compact"),button("重置",()=>adjust(0),"quiet"),
    $("small",{class:"muted"},"上游 → 下游 · 拖动空白区域平移")),viewport,detail);
  viewport.onpointerdown=e=>{
    if(e.target.closest("button")||e.button!==0)return;
    drag=[e.clientX+viewport.scrollLeft,e.clientY+viewport.scrollTop];
    viewport.setPointerCapture(e.pointerId);
  };
  viewport.onpointermove=e=>{if(drag){viewport.scrollLeft=drag[0]-e.clientX;viewport.scrollTop=drag[1]-e.clientY;}};
  viewport.onpointerup=viewport.onlostpointercapture=()=>{drag=null;};
  const choose=id=>{
    const node=byId.get(id);
    if(filter.value && version(node).kind!==filter.value)filter.value="";
    if(status.value && stateOf(node)!==status.value)status.value="";
    selected=id;pick(id);paint(true);
  };
  filter.onchange=status.onchange=()=>paint(true);
  function paint(center){
    const filtered=nodes.filter(n=>(!filter.value||version(n).kind===filter.value)&&
      (!status.value||(status.value==="待同步"?n.stale.length:stateOf(n)===status.value)));
    if(!filtered.some(n=>n.id===selected))selected=filtered[0]?.id;
    const node=byId.get(selected);
    if(!node){
      viewport.replaceChildren($("p",{class:"empty"},"当前没有匹配的产物。"));
      detail.replaceChildren();return;
    }
    const input=version(node).inputs;
    const output=nodes.filter(n=>version(n).inputs.some(i=>i.id===selected));
    const nearby=new Set([selected,...input.map(i=>i.id),...output.map(n=>n.id)]);
    const shown=nodes.filter(n=>nearby.has(n.id)||filtered.includes(n));
    const {width,height,points}=layout(shown);
    const stage=$("div",{class:"qh-stage"});
    stage.style.width=width+"px";stage.style.height=height+"px";stage.style.transform="scale("+scale+")";
    const lines=svg("svg",{width,height,"aria-hidden":"true"});
    stage.append(lines);
    for(const child of shown){
      const v=version(child),to=points.get(child.id);
      for(const parent of v.inputs){
        const from=points.get(parent.id);if(!from)continue;
        const x=from.x+209,y=from.y+47,X=to.x-5,Y=to.y+47;
        const active=selected===child.id||selected===parent.id;
        const stroke=active?"#337aaf":"#c4cfdb";
        const mid=(x+X)/2;
        lines.append(svg("path",{d:"M"+x+" "+y+" C"+mid+" "+y+" "+mid+" "+Y+" "+X+" "+Y,
          fill:"none",stroke,"stroke-width":active?2:1.4}),
          svg("path",{d:"M"+(X-6)+" "+(Y-4)+"l7 4 -7 4z",fill:stroke}));
      }
      const task=s.tasks.find(t=>t.id===v.taskId);
      const cls=s.classes.find(c=>c.id===task?.classroomId);
      const item=button($("span",{},$("small",{},nameOf(v.kind)+" · v"+v.version),$("strong",{},v.title),
        $("small",{},[task?.lesson?"第 "+task.lesson+" 课":"单元",cls?.name,stateOf(child)].filter(Boolean).join(" · "))),
        ()=>choose(child.id),"qh-node");
      item.setAttribute("aria-pressed",String(selected===child.id));
      item.classList.toggle("dim",!nearby.has(child.id));
      item.classList.toggle("stale",!!child.stale.length);
      item.classList.toggle("pending",!!child.draft);
      item.style.left=to.x+"px";item.style.top=to.y+"px";stage.append(item);
    }
    const canvas=$("div",{class:"qh-canvas"},stage);
    canvas.style.width=width*scale+"px";canvas.style.height=height*scale+"px";
    viewport.replaceChildren(canvas);
    zoom.textContent=Math.round(scale*100)+"%";
    if(center){
      const pt=points.get(selected);
      viewport.scrollLeft=(pt.x+105)*scale-viewport.clientWidth/2;
      viewport.scrollTop=(pt.y+47)*scale-viewport.clientHeight/2;
    }
    const navigate=(id,label)=>button(label,()=>{filter.value=status.value="";choose(id);},"quiet");
    detail.replaceChildren(row($("strong",{},"当前节点"),button("围绕此节点对话",()=>discuss(node),"button compact",!ui.enabled)),
      row($("small",{},"上游 "+input.length),input.filter(i=>byId.has(i.id)).map(i=>navigate(i.id,version(byId.get(i.id)).title+" @"+i.version)),
        $("small",{},"下游 "+output.length),output.map(n=>navigate(n.id,version(n).title))),
      artifact(node,s));
  }
  paint(false);
  requestAnimationFrame(()=>{if(viewport.isConnected)paint(true);});
  return root;
}
