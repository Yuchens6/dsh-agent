export function defaultPolicy() {
  return { enabled:true, mode:"guided", instructions:"", categories:[], exclude:[],
    autoRecall:true, autoRemember:true, rememberCorrections:true, rememberNegativePreferences:true,
    requireApproval:false, expirationDays:null };
}

export function memoryPanel(draft, { $, field, check, button, editable, changed, redraw }) {
  const policy = draft.memory;
  const panel = $("section", {class:"panel memory-panel"},
    $("div", {class:"panel-heading"}, $("h2", {}, "04 / 个人长期记忆"),
      check("启用记忆", !!policy?.enabled, enabled => {
        draft.memory = { ...defaultPolicy(), ...policy, enabled }; redraw();
      }, !editable)),
    $("p", {class:"muted small"}, "只读取当前用户授权的个人记忆。此策略随智能体版本发布，应用可按角色进一步关闭记忆。"));
  if (!policy?.enabled) return panel;
  const select = $("select", { disabled:!editable, onChange:e=>{policy.mode=e.target.value;changed();} },
    ...[["guided","重点记忆 · 优先指定分类"],["automatic","自主记忆 · 模型判断"],
      ["strict","严格记忆 · 仅允许指定分类"],["explicit","手动记忆 · 用户明确要求"]]
      .map(([value,label])=>$("option",{value,selected:policy.mode===value},label)));
  panel.append($("label",{class:"field"},$("span",{},"记忆模式"),select),
    field("希望模型重点记住什么？",policy.instructions,value=>policy.instructions=value,
      {multiline:true, maxlength:2000,placeholder:"例如，记住长期设计偏好、目标受众和修改意见，忽略单次任务。"}),
    $("div",{class:"panel-heading"},$("strong",{},"记忆分类"),
      button("+ 添加分类",()=>{policy.categories.push({name:"",description:"",priority:5});redraw();},"button compact",!editable||policy.categories.length>=20)));
  policy.categories.forEach((c,i)=>panel.append($("div",{class:"sub-panel memory-category"},
    field("名称",c.name,v=>c.name=v,{maxlength:64,placeholder:"设计风格"}),
    field("分类说明",c.description,v=>c.description=v,{maxlength:200,placeholder:"配色、字体与排版偏好"}),
    field("优先级",c.priority,v=>c.priority=Number(v),{inputmode:"numeric",maxlength:2}),
    button("移除",()=>{policy.categories.splice(i,1);redraw();},"quiet danger",!editable))));
  panel.append(field("忽略内容或关键词，每行一条",policy.exclude.join("\n"),value=>{
    policy.exclude=value.split("\n").map(v=>v.trim()).filter(Boolean);
  },{multiline:true,placeholder:"临时任务\n调试日志"}),
    field("记忆有效天数，留空长期保留",policy.expirationDays,v=>policy.expirationDays=v.trim()?Number(v):null,{inputmode:"numeric",maxlength:4}),
    $("div",{class:"checks"}, ...[["autoRecall","自动召回"],["autoRemember","允许模型保存"],
      ["rememberCorrections","允许纠正已有记忆"],["rememberNegativePreferences","记录负面偏好"],["requireApproval","保存前始终由用户确认"]]
      .map(([key,label])=>check(label,policy[key],v=>policy[key]=v,!editable))));
  return panel;
}

export async function mountMemories(parent, { $, button, heading, api, confirmAction, notice }) {
  heading(parent,"PERSONAL MEMORY","我的记忆","同一账号在当前租户内跨会话共享。其他成员和智能体创建者无法从这里查看你的记忆。");
  const host = $("div",{class:"memory-page"},"正在读取个人记忆…");
  parent.append(host);
  let page = await api("/memories"), busy=false;
  async function save(change, question) {
    if (busy || !host.isConnected) return;
    busy=true;
    try {
      if (question && !await confirmAction(question)) return;
      if (!host.isConnected) return;
      page=await api("/memories","POST",change);
      draw();
      notice("已更新个人记忆");
    } catch (error) {
      if (error.status===409) {
        page=await api("/memories");draw();
        throw new Error("记忆已变化或存在同名记录，请检查最新内容。");
      }
      throw error;
    } finally { busy=false; }
  }
  const input=(label,value="",limit=64)=> {
    const control=$(limit===500?"textarea":"input",{maxlength:limit,required:true});
    control.value=value;
    return {node:$("label",{class:"field"},$("span",{},label),control), read:()=>control.value.trim()};
  };
  function card(item) {
    const active=item.state==="active", removal=item.state==="removal", ref={id:item.id,version:item.version};
    const actions=$("div",{class:"actions"});
    const article=$("article",{class:"panel memory-entry"},
      $("div",{class:"panel-heading"},$("strong",{},item.category+" / "+item.key),
        $("span",{class:"pill blue"},active?"已保存":removal?"待确认删除":"待确认保存")),
      $("p",{},item.content),
      $("div",{class:"panel-heading"},$("small",{class:"muted"},
        new Date(item.updatedAt).toLocaleDateString()+" 更新"+(item.expiresAt?" · "+new Date(item.expiresAt).toLocaleDateString()+" 到期":"")),actions));
    if (active && page.enabled) actions.append(button("编辑",()=>{
      const content=input("记忆内容",item.content,500);
      article.replaceChildren(content.node,$("div",{class:"actions"},button("取消",draw),
        button("保存",()=>save({action:"edit",...ref,content:content.read()}),"button primary")));
    },"button compact"));
    if (!active && page.enabled) actions.append(button(removal?"确认删除":"确认保存",()=>save({action:"approve",...ref},
      removal?"确认删除这条已保存的记忆？":"确认保存这条个人记忆？"),"button primary compact"));
    actions.append(button(active?"删除":"拒绝",()=>save({action:"delete",...ref},active?"删除后将停止后续召回，已有聊天记录会保留。":undefined),"quiet danger"));
    return article;
  }
  function draw() {
    const settings={action:"settings",enabled:page.enabled,requireApproval:page.requireApproval};
    const panel=$("section",{class:"panel memory-panel"},
      $("div",{class:"panel-heading"},$("h2",{},page.enabled?"个人记忆已开启":"个人记忆已关闭"),
        button(page.enabled?"关闭记忆":"开启记忆",()=>save({...settings,enabled:!page.enabled},
          page.enabled?"关闭后停止新的记忆读写，仍保留已有记录。":"启用记忆的智能体将能读取这些个人信息，并将其提供给模型。确认开启？"),"button primary")),
      $("p",{class:"muted small"},"记忆会跨项目使用。关闭或删除不会清除已进入对话的内容。请勿保存密钥、密码和验证码。"),
      $("div",{class:"panel-heading"},$("strong",{},page.requireApproval?"模型保存前需我确认":"允许模型直接保存"),
        button(page.requireApproval?"允许直接保存":"改为逐条确认",()=>save({...settings,requireApproval:!page.requireApproval},
          page.requireApproval?"允许模型直接写入个人记忆？智能体要求逐条确认时仍需确认。":undefined),"button compact",!page.enabled)));
    if (page.enabled) {
      const category=input("分类","偏好"),key=input("名称"),content=input("记忆内容","",500);
      panel.append($("details",{},$("summary",{},"＋ 手动添加记忆"),
        $("div",{class:"two-columns"},category.node,key.node),content.node,
        button("添加",()=>save({action:"add",category:category.read(),key:key.read(),content:content.read()}),"button primary")));
    }
    host.replaceChildren(panel);
    for (const [pending,label] of [[true,"待确认"],[false,"已保存"]]) {
      const items=page.items.filter(i=>(i.state!=="active")===pending);
      if (items.length) host.append($("h2",{},label+" · "+items.length),...items.map(card));
    }
    if (!page.items.length) host.append($("p",{class:"muted"},"还没有记忆。你可以手动添加，也可以在对话中告诉智能体希望记住什么。"));
    if (page.next) host.append(button("加载更多",async()=>{
      if (busy) return;
      busy=true;
      try {
        const more=await api("/memories?after="+encodeURIComponent(page.next));
        page={...more,items:[...page.items,...more.items]};draw();
      } finally {busy=false;}
    }));
  }
  draw();
}
