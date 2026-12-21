import {applicationPanel} from "./application.mjs";
import { memoryPanel, mountMemories } from "./memory.mjs";
import { toolNames, knowledgeWarnings, latestDefinitions, newDraft, validateDraft } from "./model.mjs";
import { readEvents } from "./event-channel.mjs";
import { watchRun } from "./watch-run.mjs";
import { conversationDraft, submitFirstMessage, submitNextMessage } from "./conversation.mjs";
import { mountSkillLibrary } from "./skills.mjs";
import { mountFileChanges } from "./file-changes.mjs";
let fileChanges;
import { mountFileTree } from "./file-tree.mjs";
let fileTree, summaryStop;
import { mountAttachmentPicker,attachmentIds,attachmentLink,mountUploadedFiles } from "./attachments.mjs";
import { mountSkillCalls } from "./skill-calls.mjs";
let skillCalls;

const root = document.querySelector("#app");
const state = { tab: "agents", actor: null, project: null, projectCreate: null, projectBusy: false, definitions: [], studio: { enabled: false, canPublish: false, items: [] },
  sessions: [], details: new Map(), draft: null, base: null, session: null, newConversation: null, messages: [], running: false, sending: false, runId: null, preview: "", progress: "", warnings: [], steps: [], dirty: false };
let config, csrfToken, streamStop, authEpoch = 0;
const authChannel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("dsh-auth");
const $ = (tag, attrs = {}, ...children) => {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key.startsWith("on")) element.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === "class") element.className = value;
    else if (key === "text") element.textContent = value;
    else if (value !== undefined && value !== false) element.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) if (child !== undefined && child !== null) element.append(child instanceof Node ? child : document.createTextNode(String(child)));
  return element;
};
const button = (label, action, className = "button", disabled = false) => $("button", { type: "button", class: className, disabled, onClick: () => safely(action) }, label);
function notice(message, bad = false) {
  const box = document.querySelector("#notice"); box.textContent = message; box.className = bad ? "notice error" : "notice";
  clearTimeout(notice.timer); notice.timer = setTimeout(() => { box.className = ""; box.textContent = ""; }, 6500);
}
async function safely(work) { try { await work(); } catch (error) { notice(error.message || "操作失败，请稍后重试。", true); } }
function confirmAction(message) {
  return new Promise(resolve => {
    const modal = $("dialog", { class: "dialog", "aria-label": "操作确认" });
    const done = answer => { modal.close(); modal.remove(); resolve(answer); };
    modal.append($("h2", {}, "确认操作"), $("p", { class: "muted" }, message), $("div", { class: "actions" },
      button("取消", () => done(false), "button"), button("确认", () => done(true), "button primary")));
    modal.addEventListener("cancel", event => { event.preventDefault(); done(false); });
    root.append(modal); modal.showModal();
  });
}
function chooseUpgrade({ definitionId, fromVersion, targetVersion }) {
  return new Promise(resolve => {
    const modal = $("dialog", { class: "dialog", "aria-label": "选择会话版本" });
    const done = action => { modal.close(); modal.remove(); resolve(action); };
    modal.append($("h2", {}, `${definitionId} · v${fromVersion} → v${targetVersion}`),
      $("p", {}, "新版本未通过自动兼容检查。升级会保留聊天记录和工作区文件，从聊天历史重新开始运行，不会继承原版的工具状态、工作流进度或检查点。"),
      $("div", { class: "actions" },
        button("取消", () => done(null)),
        button("本轮用原版发送", () => done("keep")),
        button("升级并发送", () => done("upgrade"), "button primary")));
    modal.addEventListener("cancel", event => { event.preventDefault(); done(null); });
    root.append(modal); modal.showModal();
  });
}
const errors = { FORBIDDEN: "没有此操作的权限，请联系租户管理员。", NOT_FOUND: "该资源不存在或未授权给当前租户。",
  VERSION_CONFLICT: "版本已变化，请刷新后重新编辑；不会覆盖已发布内容。", IDEMPOTENCY_CONFLICT: "请求与原幂等操作不一致。",
  SKILL_NAME_CONFLICT: "本租户已存在同名技能，请使用其他名称；更新已有技能请使用上传新版本。", INVALID_STATE: "技能已删除，请先在回收站恢复后再操作。",
  QUOTA_EXCEEDED: "已达到配额或版本数量上限，请联系管理员。", DEPENDENCY_UNAVAILABLE: "后端暂不可用，请检查本地服务状态。",
  ATTACHMENT_EXPIRED: "附件已过期，请重新上传后发送。",
  STORAGE_FULL: "附件存储空间不足，请联系管理员清理磁盘或扩容后重试。",
  UNAUTHENTICATED: "登录已过期，请重新登录。", INVALID_REQUEST: "配置未通过后端校验，请检查名称、步骤预算与技能内容。" };
function clearLogin() {
  state.uploadDraft=null;
  authEpoch++; csrfToken = undefined; streamStop?.abort();
  Object.assign(state, { actor: null, definitions: [], studio: { enabled: false, canPublish: false, items: [] },
    sessions: [], details: new Map(), draft: null, base: null, session: null, newConversation: null, project: null, projectCreate: null, projectBusy: false, messages: [], running: false, sending: false, retryMessage: null, unsent: "",
    runId: null, preview: "", progress: "", warnings: [], steps: [], dirty: false, pending: null });
  render();
}
authChannel?.addEventListener("message", event => { if (event.data === "logout") { clearLogin(); notice("已在其他页面退出登录。"); } });
async function session() {
  const response = await fetch("/auth/session", { credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error("登录服务暂不可用，请稍后刷新。");
  const value = await response.json(); csrfToken = value.csrfToken; return value;
}
async function authRequest(path, body) {
  if (!csrfToken) await session();
  const response = await fetch(path, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf-token": csrfToken },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error("登录状态已变化或服务不可用，请刷新页面后重试。");
  return response.json();
}
async function api(path, method = "GET", body, key) {
  const epoch = authEpoch;
  const response = await fetch("/api/v1" + path, { method, credentials: "same-origin", headers: { ...(method === "GET" ? {} : { "x-csrf-token": csrfToken }),
    ...(body === undefined ? {} : { "content-type": "application/json" }), ...(key ? { "idempotency-key": key } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20000) });
  const value = await response.json();
  if (epoch !== authEpoch) throw new Error(errors.UNAUTHENTICATED);
  if (response.status === 401) clearLogin();
  if (!response.ok) throw Object.assign(new Error((errors[value.error?.code] ?? "请求失败") + `（${response.status}）`), { status: response.status, code: value.error?.code });
  return value;
}
async function login(method = "password") {
  const value = await authRequest("/auth/login", { method });
  location.assign(value.authorizationUrl);
}
async function refresh() {
  const [actor, definitions, studio, sessions] = await Promise.all([api("/me"), api("/definitions"), api("/studio"), api("/sessions?limit=20")]);
  Object.assign(state, { actor, definitions: definitions.items, studio, sessions: sessions.items }); state.details.clear(); render();
}
async function detail(item) {
  const key = item.id + ":" + item.version;
  if (!state.details.has(key)) state.details.set(key, await api(`/definitions/${item.id}/versions/${item.version}`));
  return state.details.get(key);
}
async function go(tab) {
  if (state.sending || state.skillBusy || state.projectBusy) throw new Error("请求正在提交，请稍候。");
  if (state.dirty && !await confirmAction("离开会丢弃未发布的修改，是否继续？")) return;
  state.draft = null; state.dirty = false; state.tab = tab; render();
}
function shell() {
  const sidebar = $("aside", { class: "sidebar" }, $("a", { href: "/", class: "brand" }, $("span", { class: "brand-symbol" }, "d"), $("span", {}, "DSH", $("small", {}, "AGENT STUDIO"))),
    $("div", { class: "section-label" }, "构建与运行"));
  for (const [key, icon, label] of [["agents", "◈", "智能体"], ["workflows", "⌘", "工作流"], ["skills", "✦", "技能库"], ["chat", "▤", "对话测试"], ["memories", "◇", "我的记忆"]])
    sidebar.append(button($("span", {}, $("span", { class: "nav-icon" }, icon), label), () => go(key), "nav-item " + (state.tab === key ? "selected" : ""), state.sending));
  if (config?.projectsEnabled) sidebar.append(button("项目任务中心",()=>go("objects"),"nav-item "+(state.tab==="objects"?"selected":""),state.sending));
  if (config?.projectsEnabled) sidebar.append(button("青禾备课", () => go("teaching"), "nav-item " + (state.tab === "teaching" ? "selected" : ""), state.sending));
  if (config?.projectsEnabled) sidebar.append(button("▣ 个人项目", () => go("projects"), "nav-item " + (state.tab === "projects" ? "selected" : ""), state.projectBusy));
  if (state.project) sidebar.append($("p", { class: "sidebar-note small" }, "当前项目：", state.project.name), button("查看项目文件", () => go("projects"), "recent"));
  sidebar.append($("div", { class: "section-label recent-label" }, "最近会话"));
  for (const session of state.sessions.slice(0, 7)) sidebar.append(button(session.title, () => openSession(session), "recent", state.running || state.sending));
  if (!state.sessions.length) sidebar.append($("p", { class: "muted small sidebar-note" }, "发送第一条消息后，会话会出现在这里。"));
  sidebar.append($("div", { class: "sidebar-bottom" }, $("span", { class: "live-dot" }), "DSH 原生执行", $("small", {}, "权限由服务端校验")));
  const identity = state.actor ? $("div", { class: "identity" }, $("span", { class: "avatar" }, state.actor.uid.slice(0, 2).toUpperCase()),
    $("div", {}, $("strong", {}, state.actor.tenantId), $("small", {}, state.studio.canPublish ? "租户管理员" : "租户成员")),
    button("退出", async () => { if (state.running && !await confirmAction("退出只关闭当前页面连接，不会取消后台任务。重新登录后可从最近会话恢复。继续？")) return;
      if (state.dirty && !await confirmAction("退出会丢弃未发布修改。继续？")) return;
      const result = await authRequest("/auth/logout", {});
      clearLogin(); authChannel?.postMessage("logout");
      if (result.identityLogout === "pending" && !await confirmAction("平台已退出；身份服务暂不可用，后台将在限定时间内继续注销。是否仍尝试打开身份平台清理其登录状态？")) return;
      location.assign(result.logoutUrl); }, "quiet")) : button("登录工作台", login, "button primary");
  return { sidebar, topbar: $("header", { class: "topbar" }, $("div", { class: "breadcrumb" }, "工作空间", $("span", {}, "/"), "智能体工作台"), identity) };
}
function render() {
  summaryStop?.abort(); summaryStop = undefined;
  const { sidebar, topbar } = shell(); const content = $("main", { class: "content" });
  root.replaceChildren(sidebar, $("div", { class: "main-shell" }, topbar, content));
  if (!state.actor) { landing(content); return; }
  if (state.project && !["chat", "projects"].includes(state.tab)) content.append($("p", { class: "banner" }, `当前项目：${state.project.name} · 新对话将在该项目中开始`));
  if (state.draft) editor(content);
  else if (state.tab === "chat") chat(content);
  else if(state.tab==="objects") safely(async()=>{
    const {mountObjects}=await import("./objects.mjs");
    await mountObjects(content,{$,button,heading,api,notice,confirmAction,go,launch,project:state.project,
      definitions:state.definitions.filter(d=>d.tools.includes("project.objects")),preferred:state.preferredObjects});
  });
  else if (state.tab === "teaching") safely(async () => {
    const {mountTeaching}=await import("./teaching.mjs");
    const focus=state.teachingFocus?.projectId===state.project?.id?state.teachingFocus?.id:undefined;
    state.teachingFocus=null;
    await mountTeaching(content,{ $,button,heading,api,notice,confirmAction,go,launch,project:state.project,focus,
      definitions:state.definitions.filter(d=>d.tools.includes("teaching.design")), preferred:state.preferredTeaching });
  });
  else if (state.tab === "memories") safely(() => mountMemories(content, { $, button, heading, api, confirmAction, notice }));
  else if (state.tab === "skills") safely(() => skillLibrary(content));
  else if (state.tab === "projects") safely(async () => { const { mountProjects } = await import("./projects.mjs"); await mountProjects(content, { state, api, $, button, heading, selectProject, openSession, go }); });
  else collection(content);
}
function heading(parent, eyebrow, title, description, action) {
  parent.append($("div", { class: "page-heading" }, $("div", {}, $("div", { class: "eyebrow" }, eyebrow), $("h1", {}, title), $("p", { class: "muted" }, description)), action));
}
function landing(parent) {
  heading(parent, "YOUR AGENT WORKSPACE", "让专业能力，成为智能体。", "组合技能，定义工作流，让团队在同一个受控工作空间里协作。");
  parent.append($("section", { class: "welcome-panel" }, $("div", {}, $("span", { class: "pill blue" }, "原生 DSH · 租户隔离"),
    $("h2", {}, "从一个想法，到一套可运行的流程。"), $("p", {}, "登录后查看租户已授权的智能体与工作流。管理员可从技能库选择技能、自定义执行步骤，并发布不可变版本。"),
    $("div", { class: "actions" }, button("密码登录 ↗", login, "button primary"),
      config.emailClientId ? button("邮箱验证码登录", () => login("email")) : null),
    config.emailClientId ? $("p", { class: "small muted" }, "验证码仅发送至已有账号绑定且已验证的邮箱，不会自动注册或分配租户。") : null), $("div", { class: "flow-illustration", "aria-label": "配置、原生执行与结果流程" },
      $("div", { class: "mini-node" }, "01", $("strong", {}, "设定目标"), $("small", {}, "提示词 + 技能")), $("span", {}, "↓"),
      $("div", { class: "mini-node active" }, "02", $("strong", {}, "DSH 原生执行"), $("small", {}, "工具与步骤授权")), $("span", {}, "↓"),
      $("div", { class: "mini-node" }, "03", $("strong", {}, "实时获取结果"), $("small", {}, "状态 + 正文推送")))));
  parent.append($("div", { class: "feature-grid" }, ...[["◈", "专属智能体", "复用已授权模板，保持模型、工具和预算的权限边界。"], ["✦", "可组合技能", "技能库统一上传，在智能体中选择复用，支持 /技能名 调用。"], ["⌘", "团队工作流", "选择租户已有流程运行，也可由管理员发布新流程。"]].map(([icon, title, text]) => $("article", { class: "feature" }, $("span", {}, icon), $("h3", {}, title), $("p", {}, text)))));
}
function collection(parent) {
  const workflows = state.tab === "workflows";
  heading(parent, workflows ? "WORKFLOW LIBRARY" : "AGENT LIBRARY", workflows ? "把复杂任务，交给流程。" : "你的智能体，从这里开始。",
    workflows ? "租户已授权的流程，可直接运行。顺序与条件由 DSH 原生工作流引擎处理。" : "将指令、技能与工具组合为智能体。每次发布保留独立版本。",
    button(workflows ? "+ 新建工作流" : "+ 创建智能体", () => chooseTemplate(workflows), "button primary", !state.studio.canPublish));
  if (!state.studio.canPublish) parent.append($("p", { class: "banner" }, state.studio.enabled ? "成员模式 · 可运行已授权定义。编辑与发布需要 tenant-admin（租户管理员）角色。" : "只读模式 · 后端尚未启用工作台发布。已授权模板仍可直接运行。"));
  const all = latestDefinitions(state.definitions);
  const items = all.filter(item => workflows ? item.kind === "workflow" : item.kind !== "workflow");
  const search = $("input", { type: "search", placeholder: "搜索名称或描述…", "aria-label": "搜索定义", class: "search" });
  const grid = $("div", { class: "card-grid" });
  const fill = () => {
    const selected = items.filter(item => (item.name + item.description).toLowerCase().includes(search.value.toLowerCase()));
    grid.replaceChildren(...selected.map(item => definitionCard(item)));
    if (!selected.length) grid.append($("div", { class: "empty" }, "暂无匹配定义。请切换分类或联系管理员授权模板。"));
  };
  search.addEventListener("input", fill); fill();
  parent.append($("div", { class: "collection-toolbar" }, $("div", { class: "tabs-label" }, workflows ? "已授权工作流" : "全部智能体", $("span", { class: "count" }, items.length)), search), grid,
    $("p", { class: "footnote" }, "每张卡片展示最新授权版本。已有会话始终保留创建时绑定的版本，不会被后续发布替换。"));
}
function definitionCard(item) {
  const own = state.studio.items.find(value => value.id === item.id);
  return $("article", { class: "definition-card" }, $("div", { class: "card-top" }, $("span", { class: "card-icon " + (item.kind === "workflow" ? "violet" : "") }, item.kind === "workflow" ? "⌘" : "◈"),
    $("span", { class: "pill" }, own ? "租户自定义" : "平台模板")), $("h2", {}, item.name), $("p", { class: "description" }, item.description || "暂无描述"),
    $("div", { class: "tool-tags" }, ...item.tools.map(tool => $("span", {}, toolNames[tool]))),
    $("div", { class: "card-footer" }, $("span", { class: "muted small" }, `v${item.version}${item.isDefault ? " · 默认" : ""}`),
      $("div", { class: "actions" }, button(own ? "编辑" : "查看 / 自定义", () => editDefinition(item), "quiet"), button("运行 ↗", () => launch(item), "button compact", state.running || state.sending))));
}
async function chooseTemplate(workflow) {
  const templates = latestDefinitions(state.definitions).filter(item => !state.studio.items.some(own => own.id === item.id));
  const modal = $("dialog", { class: "dialog" });
  modal.append($("h2", {}, "选择授权模板"), $("p", { class: "muted" }, "自定义配置不能扩大模板的模型、工具、知识源和执行预算。"));
  for (const item of templates) modal.append(button($("span", {}, item.name, $("small", {}, `${item.kind === "workflow" ? "工作流" : "智能体"} · v${item.version}`)), async () => {
    modal.close(); modal.remove(); await editDefinition(item);
    if (workflow && !state.draft.workflow) { state.draft.workflow = { steps: [{ id: "step-1", instructions: "根据用户任务输出结果。", maxTurns: 1, tools: [] }] }; render(); }
  }, "template-option"));
  modal.append(button("取消", () => { modal.close(); modal.remove(); }, "button")); root.append(modal); modal.showModal();
}
async function editDefinition(item) {
  if (state.dirty && !await confirmAction("丢弃当前未发布的修改？")) return;
  const document = await detail(item), metadata = state.studio.items.find(value => value.id === item.id);
  state.base = metadata ? await detail(metadata.base) : document;
  state.draft = newDraft(document, metadata); state.tab = document.workflow ? "workflows" : "agents"; state.dirty = false; render();
}
function field(label, value, change, options = {}) {
  const { multiline, rows = 3, ...attributes } = options;
  const input = $(multiline ? "textarea" : "input", { ...attributes, ...(multiline ? { rows } : { type: "text" }), disabled: !state.studio.canPublish });
  input.value = value ?? ""; input.addEventListener("input", () => { change(input.value); state.dirty = true; });
  return $("label", { class: "field" }, $("span", {}, label), input);
}
function check(label, checked, change, disabled = false) {
  const input = $("input", { type: "checkbox", checked, disabled });
  input.addEventListener("change", () => { change(input.checked); state.dirty = true; });
  return $("label", { class: "check" }, input, label);
}
function clearCondition(step) {
  delete step.whenPreviousContains;
  delete step.whenPreviousEquals;
}
function stepCondition(step,editable) {
  const exact=step.whenPreviousEquals;
  return $("div",{},check("使用上一步 JSON 字段精确匹配",!!exact,enabled=>{
    clearCondition(step);
    if(enabled)step.whenPreviousEquals={key:"decision",value:""};
    render();
  },!editable),exact?[
    $("p",{class:"small muted"},"上一成功步骤需返回 JSON 对象。字段缺失、格式错误或字符串不一致时跳过本步。"),
    $("div",{class:"two-columns"},field("字段名",exact.key,v=>exact.key=v,{maxlength:64}),
      field("等于此字符串",exact.value,v=>exact.value=v,{maxlength:200}))
  ]:field("条件：上一步包含此文本才执行（留空始终执行）",step.whenPreviousContains,v=>{
    if(v)step.whenPreviousContains=v;else delete step.whenPreviousContains;
  },{maxlength:200}));
}
function editor(parent) {
  const draft = state.draft, base = state.base, editable = state.studio.canPublish;
  const applicationTool=draft.objectPolicy?"project.objects":draft.application?"teaching.design":null;
  heading(parent, "AGENT BUILDER", draft.expectedVersion ? `编辑 · ${draft.name}` : "构建你的智能体", "配置是数据，不是执行脚本。保存后生成不可变版本，供本租户使用。",
    $("div", { class: "actions" }, button("返回", () => go(state.tab), "button"), button(`发布 v${draft.expectedVersion + 1}`, publish, "button primary", !editable)));
  const form = $("div", { class: "editor-main" });
  form.append($("section", { class: "panel" }, $("h2", {}, "01 / 基本设定"),
    $("div", { class: "two-columns" }, field("显示名称", draft.name, value => draft.name = value, { maxlength: 100 }),
      field("唯一标识（发布后不变）", draft.slug, value => draft.slug = value, { maxlength: 48, readonly: draft.expectedVersion > 0, placeholder: "例如 team-researcher" })),
    field("简短描述", draft.description, value => draft.description = value, { maxlength: 1000 }),
    field("系统提示词", draft.systemPrompt, value => draft.systemPrompt = value, { multiline: true, rows: 7, maxlength: 16000 }),
    $("h3", {}, "启用工具"), $("div", { class: "checks" }, ...base.tools.map(tool => check(toolNames[tool], draft.tools.includes(tool), enabled => {
      draft.tools = enabled ? [...draft.tools, tool] : draft.tools.filter(value => value !== tool);
      if (!enabled) for (const step of draft.workflow?.steps ?? []) step.tools = step.tools.filter(value => value !== tool);
      render();
    }, !editable || tool===applicationTool)))));
  if (draft.expectedVersion && !applicationTool) form.append(check(
    `声明可从 v${draft.expectedVersion} 的聊天历史安全续接（仅在模型、工具、技能、工作流、记忆策略和执行配置不变时自动升级）`,
    !!draft.compatibleFrom, enabled => {
      if (enabled) draft.compatibleFrom = [draft.expectedVersion];
      else delete draft.compatibleFrom;
    }, !editable));
  const skillNames=new Map();
  const policy = draft.skillLibrary ?? { mode: "auto" }, policyPanel = $("section", { class: "panel" },
    $("div", { class: "panel-heading" }, $("h2", {}, "02 / 从技能库添加"), button("管理技能库", () => go("skills"), "button compact")),
    $("p", { class: "small muted" }, "选择已上传的技能，多个智能体可以复用同一版本，无需重复创建。新技能请先在技能库上传。"));
  const mode = $("select", { "aria-label": "独立技能库使用策略", disabled: !editable },
    $("option", { value: "selected" }, "从技能库选择技能"), $("option", { value: "auto" }, "自动发现当前用户获准使用的技能"), $("option", { value: "off" }, "不使用独立技能库"));
  mode.value = policy.mode;
  mode.addEventListener("change", () => { draft.skillLibrary = mode.value === "selected" ? { mode: "selected", skills: [] } : { mode: mode.value }; state.dirty = true; render(); });
  policyPanel.append(mode, $("p", { class: "small muted" }, "所选技能按版本引用，DSH 在可用技能中按需加载；每次运行仍会检查使用者权限。自动发现模式在运行时选择最新授权版本。"));
  if (policy.mode === "selected") safely(async () => {
    const loading = $("p", { class: "small muted", role: "status" }, "正在加载技能库…"); policyPanel.append(loading);
    let available;
    try { available = await api("/skills"); }
    catch (error) { if (policyPanel.isConnected) loading.textContent = `技能库加载失败：${error.message}。请重新打开编辑页后选择。`; return; }
    if (!policyPanel.isConnected) return;
    loading.remove();
    if (!available.enabled) policyPanel.append($("p", { class: "empty" }, "技能库尚未启用，请联系管理员配置存储。"));
    const active = available.items.filter(item => item.active);
    if (available.enabled && !active.length) policyPanel.append($("p", { class: "empty" }, "暂无可选技能，请先到技能库上传，或请管理员发布租户共享技能。"));
    const count = $("p", { class: "small muted", role: "status" }, `已选择 ${policy.skills.length}/20 个技能`);
    const warning = $("p", { class: "small muted" }, "共享智能体请选择租户共享技能。个人技能不会随智能体发布而共享，其他成员运行时会被拒绝。");
    policyPanel.append(count, warning);
    for (const skill of active) {
      skillNames.set(skill.id,skill.name);
      const selected = policy.skills.find(ref => ref.id === skill.id);
      policyPanel.append($("div", { class: "sub-panel" }, check(`${skill.name} · v${selected?.version ?? skill.version} · ${skill.visibility === "private" ? "个人" : "租户共享"}`, !!selected, enabled => {
        policy.skills = enabled ? [...policy.skills, { id: skill.id, version: selected?.version ?? skill.version }] : policy.skills.filter(ref => ref.id !== skill.id);
        if(applicationTool)render();
        count.textContent = `已选择 ${policy.skills.length}/20 个技能`;
      }, !editable), $("p", { class: "small muted" }, skill.description)));
    }
    for (const ref of policy.skills.filter(ref => !available.items.some(item => item.active && item.id === ref.id)))
      policyPanel.append(check(`不可用版本 ${ref.id} · v${ref.version}（取消勾选可移除）`, true, () => { policy.skills = policy.skills.filter(item => item !== ref); state.dirty = true; render(); }, !editable));
  });
  if (draft.skills.length) {
    const legacy = $("details", {}, $("summary", {}, `旧版内嵌技能 · ${draft.skills.length} 个（兼容）`),
      $("p", { class: "small muted" }, "这些技能随旧版本保留，只读且不自动迁入技能库。需要复用时请在技能库上传，再从上方选择；移除会在发布新版本后生效。"));
    draft.skills.forEach((skill, index) => legacy.append($("div", { class: "sub-panel" }, $("div", { class: "panel-heading" },
      $("strong", {}, `${skill.name ?? skill.id} · v${skill.version}`), button("移除旧技能", () => { draft.skills.splice(index, 1); state.dirty = true; render(); }, "quiet danger", !editable)),
      $("p", { class: "small muted" }, skill.description || "旧版技能"), $("details", {}, $("summary", {}, "查看旧技能正文"), $("pre", {}, skill.instructions)))));
    policyPanel.append(legacy);
  }
  form.append(policyPanel);
  if(applicationTool) form.append(applicationPanel(draft,{ $,field,check,button,editable,skillNames,
    changed:()=>{state.dirty=true;},redraw:()=>{state.dirty=true;render();} }));
  const workflow = $("section", { class: "panel" }, $("div", { class: "panel-heading" }, $("h2", {}, "03 / 原生工作流"),
    check("启用多步骤流程", !!draft.workflow, enabled => { draft.workflow = enabled ? { steps: [{ id: "step-1", instructions: "根据用户任务输出结果。", maxTurns: 1, tools: [] }] } : undefined; render(); }, !editable || !!applicationTool)),
    $("p", { class: "muted small" }, "各步顺序执行；条件匹配上一成功步骤的输出。总调用预算不超过模板上限。"));
  draft.workflow?.steps.forEach((step, index) => {
    workflow.append($("div", { class: "sub-panel step-panel" }, $("div", { class: "panel-heading" }, $("strong", {}, `${String(index + 1).padStart(2, "0")} / 执行步骤`),
      $("div", { class: "actions" }, button("上移", () => { [draft.workflow.steps[index - 1], draft.workflow.steps[index]] = [step, draft.workflow.steps[index - 1]]; clearCondition(draft.workflow.steps[0]); state.dirty = true; render(); }, "quiet", !editable || index === 0),
        button("移除", () => { draft.workflow.steps.splice(index, 1); if (draft.workflow.steps[0]) clearCondition(draft.workflow.steps[0]); state.dirty = true; render(); }, "quiet danger", !editable))),
      $("div", { class: "two-columns" }, field("步骤标识", step.id, value => step.id = value, { maxlength: 128 }),
        field("最多模型调用次数", step.maxTurns, value => step.maxTurns = Number(value), { inputmode: "numeric" })),
      field("步骤指令", step.instructions, value => step.instructions = value, { multiline: true, maxlength: 4000 }),
      index > 0 ? stepCondition(step,editable) : null,
      $("div", { class: "checks" }, ...draft.tools.map(tool => check(toolNames[tool], step.tools.includes(tool), enabled => { step.tools = enabled ? [...step.tools, tool] : step.tools.filter(value => value !== tool);
        if(step.access && tool==="knowledge.search") {step.access.knowledge=enabled;render();}
      }, !editable)))));
  });
  if (draft.workflow) workflow.append(button("+ 添加步骤", () => { draft.workflow.steps.push({ id: `step-${crypto.randomUUID().slice(0, 6)}`, instructions: "", maxTurns: 1, tools: applicationTool?[applicationTool]:[], ...(applicationTool?{access:{label:"新角色",writes:[],memory:false,classroom:false,content:false,knowledge:false,skillIds:[]}}:{}) }); state.dirty = true; render(); }, "button", !editable || draft.workflow.steps.length >= 8));
  form.append(workflow, memoryPanel(draft, { $, field, button, check, editable,
    changed: () => { state.dirty = true; }, redraw: () => { state.dirty = true; render(); } }));
  const aside = $("aside", { class: "editor-aside panel" }, $("span", { class: "pill blue" }, "权限与预算"), $("h3", {}, base.name), $("p", { class: "muted small" }, `来源版本 v${base.version}`),
    $("dl", {}, $("dt", {}, "模型"), $("dd", {}, base.model.name), $("dt", {}, "总调用上限"), $("dd", {}, `${base.execution.maxTurns} 次`),
      $("dt", {}, "输出上限"), $("dd", {}, `${base.execution.maxOutputTokens} 词元`), $("dt", {}, "最长执行"), $("dd", {}, `${base.execution.timeoutSeconds} 秒`)),
    $("hr"), $("p", { class: "small muted" }, "发布仅对当前租户授权，不改变租户默认智能体。所选技能固定版本；自动发现的技能在每次运行时冻结。"),
    $("p", { class: "small muted" }, "不要在提示词或技能中放入密钥。草稿仅存在当前页面内存，离开或刷新会丢失。"));
  parent.append($("div", { class: "editor-layout" }, form, aside));
}
async function publish() {
  const error = validateDraft(state.draft, state.base); if (error) throw new Error(error);
  if (!await confirmAction(`发布「${state.draft.name}」v${state.draft.expectedVersion + 1}？本租户成员将可以使用这个版本。`)) return;
  const published = await api("/studio/agents", "POST", state.draft);
  state.dirty = false; state.draft = null; state.tab = published.workflow ? "workflows" : "agents"; await refresh(); notice(`已发布 ${published.name} · v${published.version}`);
}
async function skillLibrary(parent) {
  heading(parent, "SKILL LIBRARY", "独立上传，按需使用。", "个人技能与租户技能独立管理，不必先绑定智能体。");
  const independent = $("section", {}); parent.append(independent);
  await mountSkillLibrary(independent, { api, el: $, button, confirm: confirmAction, notice, canShare: state.studio.canPublish,
    busy: value => { state.skillBusy = value; } });
  if (!parent.isConnected) return;
  parent.append($("h2", {}, "已有智能体内嵌技能（兼容）"));
  const grid = $("div", { class: "card-grid" }); parent.append(grid);
  const documents = await Promise.all(latestDefinitions(state.definitions).map(detail));
  if (!parent.isConnected) return;
  const skills = new Map();
  for (const document of documents) for (const skill of document.skills) {
    const key = JSON.stringify(skill); if (!skills.has(key)) skills.set(key, { skill, document });
  }
  for (const { skill, document } of skills.values()) grid.append($("article", { class: "definition-card" }, $("div", { class: "card-top" }, $("span", { class: "card-icon amber" }, "✦"), $("span", { class: "pill" }, "原生文本技能")),
    $("h2", {}, skill.name ?? skill.id), $("p", { class: "description" }, skill.description || "按需加载的技能指令"),
    $("div", { class: "tool-tags" }, $("span", {}, skill.invocation?.userInvocable === false ? "不可显式调用" : "/" + (skill.name ?? skill.id)), $("span", {}, skill.invocation?.modelInvocable === false ? "手动加载" : "模型可加载")),
    $("div", { class: "card-footer" }, $("span", { class: "small muted" }, document.name), button("查看所在智能体", () => editDefinition(document), "quiet"))));
  if (!skills.size) grid.append($("div", { class: "empty" }, "当前授权定义没有旧版内嵌技能。新技能请使用上方上传入口。"));
}
async function selectProject(project) {
  if (state.running || state.sending || state.skillBusy || state.projectBusy) throw new Error("请先完成当前提交或运行，再切换项目。");
  if (state.dirty && !await confirmAction("切换项目会丢弃未发布的智能体修改。继续？")) return;
  if (state.newConversation?.attempt && !await confirmAction("上次首发结果尚未确认，建议先重试原消息。仍要切换项目？")) return;
  streamStop?.abort();
  Object.assign(state, { project, tab: "projects", draft: null, dirty: false, session: null, newConversation: null, messages: [], preview: "", progress: "", pending: null, runId: null, retryMessage: null, unsent: "" });
  render();
}
async function launch(item, taskId, instruction="") {
  if(item.tools?.includes("project.objects") && !taskId){state.preferredObjects=item.id;return go("objects");}
  if (item.tools?.includes("teaching.design") && !taskId) {state.preferredTeaching=item.id;return go("teaching");}
  if (state.running || state.sending || state.skillBusy || state.projectBusy) throw new Error("请先等待当前提交或运行结束。");
  if (state.dirty && !await confirmAction("离开会丢弃未发布修改。继续？")) return;
  if (state.newConversation?.attempt && !await confirmAction("上次发送可能已被接受。建议先重试原消息确认结果，或到最近会话核对。仍要另开对话？")) return;
  streamStop?.abort();
  state.uploadDraft=null;
  Object.assign(state, { draft: null, dirty: false, session: null, newConversation: conversationDraft(item, state.project?.id, taskId), tab: "chat",
    messages: [], preview: "", progress: "", warnings: [], steps: [], runId: null, pending: null, unsent: instruction, retryMessage: null });
  render();
}
async function openSession(session) {
  if (state.running || state.sending || state.skillBusy || state.projectBusy) throw new Error("当前有正在提交或运行的会话，请先完成或取消。");
  if (state.dirty && !await confirmAction("离开会丢弃未发布修改。继续？")) return;
  if (state.newConversation?.attempt && !await confirmAction("上次发送结果尚未确认，切换后可在最近会话核对。继续？")) return;
  streamStop?.abort();
  state.uploadDraft=null;
  state.project = session.projectId ? await api(`/projects/${session.projectId}`) : null;
  state.draft = null; state.dirty = false; state.session = session; state.newConversation = null; state.retryMessage = null; state.tab = "chat"; state.preview = ""; state.progress = ""; state.warnings = []; state.steps = []; state.runId = null; state.pending = null; state.unsent = "";
  await loadHistory(); render();
  const pending = state.pending;
  const runs = await api(`/runs?sessionId=${session.id}&limit=100`);
  if (state.session !== session || state.pending !== pending || state.running || state.sending) return;
  const active = runs.items.find(run => ["queued", "running"].includes(run.state));
  if (active) { state.runId = active.id; state.pending = { id: active.messageId }; state.running = true; state.progress = "正在恢复运行状态"; render(); watch(active); }
}
async function loadHistory() {
  const messages = []; let after;
  do {
    const page = await api(`/sessions/${state.session.id}/history?limit=100${after ? "&after=" + after : ""}`); messages.push(...page.items); after = page.nextCursor;
  } while (after);
  state.messages = messages;
}
function chat(parent) {
  const cancel = state.running ? button("取消运行", async () => {
    const id = state.runId;
    if (!id) return;
    await api(`/runs/${id}/cancel`, "POST");
    if (state.running && state.runId === id) { state.progress = "已请求取消，等待服务端终态"; updateChat(); }
  }, "button danger", !state.runId) : null;
  if (cancel) cancel.id = "cancel-run";
  if (state.project) parent.append($("p", { class: "banner" }, `当前项目：${state.project.name} · 文件仅在本项目的对话间共享`));
  heading(parent, "PLAYGROUND", state.session?.title ?? state.newConversation?.name ?? "与智能体对话", state.session ? `当前定义：${state.session.agentDefinitionId} · v${state.session.agentDefinitionVersion}` : state.newConversation ?
    `新对话 · ${state.newConversation.definition.id} · v${state.newConversation.definition.version} · 发送第一条消息后才保存为会话` : "从智能体或工作流卡片点击“运行”，即可开始。",
    cancel);
  if (!state.session && !state.newConversation) { parent.append($("div", { class: "empty" }, "选一个智能体，开启第一轮对话。", button("浏览智能体", () => go("agents"), "button primary"))); return; }
  const transcript = $("div", { class: "transcript", id: "transcript", role: "log", "aria-label": "会话消息" });
  for (const message of state.messages) transcript.append($("article", { class: "message " + message.role },
    $("div", { class: "message-author" }, message.role === "user" ? "你" : "DSH 智能体"),
    $("div", { class: "message-content" }, message.content),
    $("div", { class: "actions" }, ...(message.attachments ?? []).map(a => attachmentLink(button, a)))));
  if (state.running) transcript.append($("article", { class: "message assistant" }, $("div", { class: "message-author" }, $("span", { class: "live-dot" }), "DSH 智能体"),
    $("div", { class: "message-content", id: "live-answer" }), $("small", { class: "muted" }, "预览可能变化，以最终回答为准。")));
  if (!state.messages.length && !state.running) transcript.append($("div", { class: "chat-empty" }, $("span", { class: "card-icon" }, "◈"), $("h2", {}, "准备就绪"), $("p", { class: "muted" }, "发送任务后，这里会实时显示状态与回答。")));
  const session=state.session;
  if(!state.running && session?.projectId && state.messages.length && state.definitions.some(d=>
    d.id===session.agentDefinitionId && d.version===session.agentDefinitionVersion && d.tools.includes("teaching.design"))){
    const messages=state.messages.slice();
    safely(async()=>{
      const {mountTeachingCards}=await import("./teaching-cards.mjs");
      if(transcript.isConnected)await mountTeachingCards(transcript,{session,messages,api,$,button,notice,confirmAction,
        open:id=>{state.teachingFocus={projectId:session.projectId,id};return go("teaching");}});
    });
  }
  const composer = $("form", { class: "composer" });
  const input = $("textarea", { id: "message-input", rows: 3, placeholder: "描述你的任务，或输入 /技能名…", maxlength: config?.maxMessageCharacters ?? 32000, "aria-label": "消息内容", disabled: state.running || state.sending });
  input.value = state.unsent ?? "";
  input.addEventListener("input", () => state.unsent = input.value);
  const submit = $("button", { class: "button primary", type: "submit", disabled: state.running || state.sending }, state.sending ? "正在提交…" : state.running ? "正在执行…" : "发送 ↑");
  composer.append(input, $("div", { class: "composer-footer" }, $("span", { class: "small muted" }, "技能和工作流由 DSH 执行 · 工具权限由平台校验"), submit));
  state.uploadDraft??={items:[]};const uploadDraft=state.uploadDraft;
  mountAttachmentPicker(composer,{$,button,api,draft:uploadDraft,disabled:state.running||state.sending,isCurrent:()=>state.uploadDraft===uploadDraft});
  composer.addEventListener("submit", event => { event.preventDefault(); safely(() => send(input.value)); });
  parent.append($("div", { class: "chat-layout" }, $("div", {}, transcript, composer), $("aside", { class: "panel run-panel" }, $("h3", {}, "执行状态"), $("div", { id: "run-status", role: "status" }), $("div", { id: "run-warnings", role: "status" }), $("div", { id: "workflow-steps" }))));
  fileTree = mountFileTree(parent, { $, button, api, sessionId: state.session?.id, onPending: watchSummaries });
  mountUploadedFiles(fileTree.panel,{$,button,api,sessionId:state.session?.id});
  fileChanges = state.session ? mountFileChanges(parent, { $, button, api, sessionId: state.session.id,
    workspaceId: state.session.workspaceId, currentRunId: state.runId }) : null;
  skillCalls = state.session ? mountSkillCalls(parent, { $, button, api, sessionId: state.session.id, currentRunId: state.runId }) : null;
  updateChat();
  transcript.scrollTop = transcript.scrollHeight;
}
// After a run ends, keep a connection only while summaries are outstanding.
// A failed subscription falls back to the file tree's slow reconciliation.
function watchSummaries(pending) {
  if (!pending || state.running) { summaryStop?.abort(); summaryStop = undefined; return; }
  if (summaryStop || !state.session) return;
  const controller = summaryStop = new AbortController();
  let refresh;
  void readEvents({ sessionId: state.session.id, api, csrf: () => csrfToken, signal: controller.signal,
    connected() {},
    deliver({ event }) {
      if (event.eventType === "workspace.summary.changed.v1" && !refresh) {
        refresh = setTimeout(() => {
          refresh = undefined;
          if (!controller.signal.aborted) void fileTree?.refresh();
        }, 200);
      }
      return !controller.signal.aborted;
    },
  }).catch(() => {}).finally(() => {
    clearTimeout(refresh);
    if (summaryStop === controller) summaryStop = undefined;
  });
}
function updateChat(append) {
  const transcript = document.querySelector("#transcript"); if (!transcript) return;
  const live = document.querySelector("#live-answer");
  if (live) {
    const follow = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 48;
    if (append && live.firstChild) live.firstChild.appendData(append);
    else {
      const text = state.preview || state.progress || "任务已接收，等待执行…";
      if (live.textContent !== text) live.textContent = text;
    }
    if (follow) transcript.scrollTop = transcript.scrollHeight;
    document.querySelector("#cancel-run").disabled = !state.runId;
  }
  const status = document.querySelector("#run-status");
  if (status.textContent !== (state.progress || "等待输入")) status.textContent = state.progress || "等待输入";
  if (append) return;
  document.querySelector("#run-warnings").replaceChildren(...state.warnings.map(code => $("p", { class: "small" }, knowledgeWarnings[code])));
  const labels = { pending: "等待", running: "进行中", succeeded: "完成", skipped: "已跳过", interrupted: "已中断" };
  document.querySelector("#workflow-steps").replaceChildren(...state.steps.map(step => $("div", { class: "step-status" }, $("strong", {}, step.id), $("span", { class: "pill" }, labels[step.state] ?? step.state))));
}
async function send(content) {
  const ids=attachmentIds(state.uploadDraft);if(!content.trim()&&ids.length)content="请分析上传的附件内容。";
  if (!content.trim() || state.running || state.sending) return;
  if (!state.session && !state.newConversation) return;
  // Reuse the request key after an ambiguous network failure; never silently duplicate a submitted message.
  if(state.session && state.retryMessage && (state.retryMessage.content!==content || JSON.stringify(state.retryMessage.attachmentIds)!==JSON.stringify(ids)))throw new Error("上次发送结果尚未确认，请使用原消息和附件重试。");
  if (state.session && !state.retryMessage)
    state.retryMessage = { content,attachmentIds:[...ids], session: state.session.id, key: crypto.randomUUID() };
  state.sending = true; render();
  let pending;
  try {
    if (state.newConversation) {
      const started = await submitFirstMessage(state.newConversation, content, api, config?.maxMessageCharacters ?? 32000,ids);
      state.session = started.session; state.newConversation = null; pending = started.message;
      state.sessions = [started.session, ...state.sessions.filter(item => item.id !== started.session.id)];
    } else {
      const attempt = state.retryMessage;
      pending = await submitNextMessage(attempt, api, chooseUpgrade);
      if (!pending) { state.retryMessage = null; return; }
      const choice = attempt.body.versionChoice;
      state.session.agentDefinitionVersion = choice.action === "upgrade" ? choice.targetVersion : choice.fromVersion;
      if (choice.action === "upgrade") notice(`已升级到 v${choice.targetVersion}，将从聊天历史续接。`);
    }
  } catch (error) {
    if (state.retryMessage) {
      if (!state.retryMessage.body || error.code === "VERSION_CONFLICT" ||
          (!state.retryMessage.uncertain && [400,401,403,404,409,410,413,429].includes(error.status))) state.retryMessage = null;
      else state.retryMessage.uncertain = true;
    }
    if (error.code === "VERSION_CONFLICT") error.message = "会话或可用版本已变化，本次未提交。请重新发送以检查版本。";
    state.progress = state.newConversation?.attempt || state.retryMessage?.uncertain ? "发送结果尚未确认，请重试原消息；不会自动重发。" : "消息未提交，请检查后重试。";
    throw error;
  } finally { state.sending = false; render(); }
  state.uploadDraft=null;state.pending = pending; state.retryMessage = null; state.unsent = ""; state.running = true; state.runId = null; state.preview = ""; state.warnings = []; state.steps = []; state.progress = "任务已接收，正在排队";
  if (!state.messages.some(message => message.id === pending.id)) state.messages.push(pending);
  render(); watch();
}
function watch(initial) {
  streamStop?.abort();
  const controller = streamStop = new AbortController();
  watchRun({ initial, controller, current: () => streamStop === controller, state, api, updateChat, render, safely,
    csrf: () => csrfToken,
    refreshPanels(id, panel) {
      if (!panel || panel === "files") {
        void fileChanges?.refresh(id);
        void fileTree?.refresh();
      }
      if (!panel || panel === "skills") void skillCalls?.refresh(id);
    },
  });
}
window.addEventListener("beforeunload", event => { if (state.dirty) { event.preventDefault(); event.returnValue = ""; } });
await safely(async () => {
  config = await (await fetch("/config")).json();
  sessionStorage.removeItem("dsh-login"); // Remove obsolete PKCE state left by an older build.
  const failed = new URLSearchParams(location.search).has("auth_error");
  if (location.search) history.replaceState(null, "", "/");
  if ((await session()).authenticated) await refresh();
  if (failed) notice("登录未完成或已过期，请重新登录。", true);
});
render();
