import { mountFileChanges } from "./file-changes.mjs";
import { downloadButton } from "./downloads.mjs";
export function submitProject(draft, body, api) {
  const data = { name: body.name.trim(), description: body.description ?? "" };
  if (!data.name || data.name.length > 100 || data.description.length > 1000) return Promise.reject(new Error("项目名称或说明超出范围。"));
  if (draft.attempt && JSON.stringify(draft.attempt.body) !== JSON.stringify(data)) return Promise.reject(new Error("上次创建结果尚未确认，请先用原项目名称重试。"));
  if (draft.inFlight) return draft.inFlight;
  draft.attempt ??= { key: crypto.randomUUID(), body: data, uncertain: false };
  const attempt = draft.attempt;
  draft.inFlight = Promise.resolve().then(() => api("/projects", "POST", structuredClone(attempt.body), attempt.key))
    .then(value => { draft.attempt = null; return value; })
    .catch(error => {
      if (!attempt.uncertain && [400, 401, 403, 404, 413, 429].includes(error.status)) draft.attempt = null;
      else attempt.uncertain = true;
      throw error;
    }).finally(() => { draft.inFlight = null; });
  return draft.inFlight;
}

export async function mountProjects(parent, { state, api, $, button, heading, selectProject, openSession, go }) {
  const project = state.project;
  heading(parent, "PERSONAL PROJECTS", project?.name ?? "个人项目", project ? "多个对话共用这个项目的文件；聊天记录各自独立。" : "按项目隔离文件。第一版仅本人可用，不开放多人协作。",
    project ? button("返回项目列表", () => selectProject(null)) : null);
  if (!project) {
    const panel = $("section", { class: "panel project-panel" }), form = $("form", { class: "project-form" });
    state.projectCreate ??= { attempt: null, inFlight: null };
    const name = $("input", { placeholder: "项目名称", maxlength: 100, required: true, "aria-label": "项目名称" });
    const description = $("input", { placeholder: "项目说明（可选）", maxlength: 1000, "aria-label": "项目说明" });
    name.value = state.projectCreate.attempt?.body.name ?? ""; description.value = state.projectCreate.attempt?.body.description ?? "";
    const create = $("button", { type: "submit", class: "button primary" }, "创建项目");
    form.append(name, description, create); panel.append($("h2", {}, "新建项目"), form,
      $("p", { class: "small muted" }, "创建项目不会创建空会话。每人最多 100 个项目；不自动搬迁已有文件。")); parent.append(panel);
    form.addEventListener("submit", async event => {
      event.preventDefault(); create.disabled = true; state.projectBusy = true;
      try { const value = await submitProject(state.projectCreate, { name: name.value, description: description.value }, api); state.projectBusy = false; await selectProject(value); }
      catch (error) { status.textContent = error.message; }
      finally { state.projectBusy = false; create.disabled = false; }
    });
    const status = $("p", { role: "status", class: "small muted" }); panel.append(status);
    const grid = $("div", { class: "card-grid" }); parent.append(grid);
    let cursor;
    const more = button("加载更多项目", async () => load());
    async function load() {
      more.disabled = true;
      try {
        const page = await api("/projects?limit=20" + (cursor ? "&after=" + cursor : "")); if (!grid.isConnected) return;
        for (const item of page.items) grid.append($("article", { class: "definition-card" }, $("span", { class: "pill" }, "个人项目"),
          $("h2", {}, item.name), $("p", { class: "description" }, item.description || "暂无说明"), button("进入项目", () => selectProject(item), "button primary")));
        if (!page.items.length && !cursor) grid.append($("div", { class: "empty" }, "还没有项目，可先创建一个。"));
        cursor = page.nextCursor; more.hidden = !cursor;
      } finally { more.disabled = false; }
    }
    parent.append(more); await load(); return;
  }
  const actions = $("div", { class: "actions" }, button("+ 在此项目开始对话", () => go("agents"), "button primary"));
  parent.append(actions, $("p", { class: "muted small" }, project.description || "所有新对话固定绑定当前项目工作区，不会自动读取其他会话历史。"));
  const rename = $("form", { class: "project-form panel" }), name = $("input", { value: project.name, maxlength: 100, required: true, "aria-label": "新的项目名称" });
  const save = $("button", { type: "submit", class: "button" }, "重命名"), renameStatus = $("span", { role: "status", class: "small muted" });
  rename.append(name, save, renameStatus); parent.append(rename);
  rename.addEventListener("submit", async event => {
    event.preventDefault(); save.disabled = true; state.projectBusy = true;
    try { const changed = await api(`/projects/${project.id}`, "PATCH", { name: name.value.trim(), expectedRevision: project.revision }); state.projectBusy = false; await selectProject(changed); }
    catch (error) { renameStatus.textContent = error.message + " 请重新进入项目刷新版本。"; }
    finally { state.projectBusy = false; save.disabled = false; }
  });
  const sessions = $("section", { class: "panel project-panel" }, $("h2", {}, "项目对话")); parent.append(sessions);
  let sessionCursor;
  const sessionMore = button("加载更多对话", async () => loadSessions()); sessions.append(sessionMore);
  async function loadSessions() {
    sessionMore.disabled = true;
    try {
      const page = await api(`/sessions?projectId=${project.id}&limit=20${sessionCursor ? "&after=" + sessionCursor : ""}`);
      if (!sessions.isConnected) return;
      for (const item of page.items) sessions.insertBefore($("div", { class: "project-file-row" }, button(item.title, () => openSession(item), "quiet"), $("span", { class: "small muted" }, item.agentDefinitionId)), sessionMore);
      if (!page.items.length && !sessionCursor) sessions.insertBefore($("p", { class: "muted" }, "暂无对话，发送第一条消息后才会创建。"), sessionMore);
      sessionCursor = page.nextCursor; sessionMore.hidden = !sessionCursor;
    } finally { sessionMore.disabled = false; }
  }
  const files = $("section", { class: "panel project-panel" }), fileRows = $("div", {}), preview = $("pre", { class: "project-file-preview", hidden: true }), fileStatus = $("p", { role: "status", class: "small muted" });
  let fileCursor;
  const fileMore = button("加载更多文件", async () => loadFiles(false));
  files.append($("div", { class: "actions" }, $("h2", {}, "项目共享文件"), button("刷新文件", async () => loadFiles(true))), fileStatus, fileRows, fileMore, preview); parent.append(files);
  async function read(path) {
    const file = await api(`/workspaces/${project.workspaceId}/file?path=${encodeURIComponent(path)}`);
    if (!preview.isConnected) return;
    preview.textContent = `${file.path}\n版本：${file.version}\n\n${file.content}`; preview.hidden = false;
  }
  let fileLoading = false;
  async function loadFiles(reset) {
    if (fileLoading) return; fileLoading = true; fileMore.disabled = true;
    if (reset) { fileCursor = undefined; fileRows.replaceChildren(); preview.hidden = true; }
    try {
      const page = await api(`/workspaces/${project.workspaceId}/files?limit=20${fileCursor ? "&after=" + encodeURIComponent(fileCursor) : ""}`);
      if (!fileRows.isConnected) return;
      for (const file of page.items) {
        const label = file.mediaType === "image/png" ? file.path : file.path + "（未审核草稿）";
        const action=file.mediaType ? $("span",{},label) : button(file.path,()=>read(file.path),"quiet");
        fileRows.append($("div", { class: "project-file-row" },action,$("span", { class: "small muted" }, `${file.sizeBytes} 字节`),downloadButton(button,project.workspaceId,file)));
      }
      fileStatus.textContent = !page.items.length && !fileCursor ? "暂无文件。具有写工具的智能体保存文件后，同项目其他对话可读取。" : "点击文件名查看当前版本。多个对话写同一路径时仍需通过版本检查。";
      fileCursor = page.nextCursor; fileMore.hidden = !fileCursor;
    } finally { fileLoading = false; fileMore.disabled = false; }
  }
  mountFileChanges(parent, { $, button, api, workspaceId: project.workspaceId });
  await Promise.all([loadSessions(), loadFiles(true)]);
}
