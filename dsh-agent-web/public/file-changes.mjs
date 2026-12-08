import { downloadButton } from "./downloads.mjs";
const kinds = { added: "新增", modified: "修改", deleted: "删除", unchanged: "内容未变" };
const states = { queued: "排队中", running: "执行中", succeeded: "已完成", failed: "失败", canceled: "已取消" };
export function diffDescription(diff) {
  if (diff.change.diffStatus === "binary") return "二进制文件：仅记录版本与大小，不展示文本差异。";
  if (diff.change.diffStatus === "expired") return "内容快照已过期或超过工作区历史容量，变更记录仍保留。";
  if (diff.change.diffStatus === "unchanged") return "写入成功，文本内容未改变。";
  return `新增 ${diff.addedLines} 行，删除 ${diff.removedLines} 行` +
    (diff.algorithm === "coarse" ? " · 内容差异较大，显示整段替换。" : "") +
    (diff.truncated ? " · 差异超过 2000 行，以下仅展示部分内容。" : "");
}

// All filenames and source lines are text nodes, never HTML. Detached panels ignore late responses.
export function mountFileChanges(parent, { $, button, api, sessionId, workspaceId, currentRunId }) {
  const panel = $("section", { class: "panel file-changes", "aria-label": "文件变更" });
  const status = $("p", { class: "small muted", role: "status" });
  const list = $("div", { class: "change-list" });
  const select = $("select", { "aria-label": "选择查看文件变更的运行" });
  const controls = $("div", { class: "actions" });
  let selected = currentRunId ?? "", cursor = null, runCursor = null, ready = false, busy = false, epoch = 0, pinned = false;
  const runs = new Map();
  const more = button("更多变更", () => load(true));
  const older = button("更早运行", () => loadRuns(true));
  panel.append($("h3", {}, "文件变更"), $("p", { class: "small muted" },
    "按实际文件提交记录；同一文件多次修改分别展示。运行失败或取消后，已经提交的修改仍会保留。"), controls, status, list, more);
  controls.append(button("刷新", () => refresh()));
  if (sessionId) controls.append(select, older);
  parent.append(panel);
  function renderRuns() {
    const values = [...runs.values()];
    if (selected && !runs.has(selected)) values.unshift({ id: selected, state: "进行中" });
    select.replaceChildren(...values.map(run => $("option", { value: run.id },
      `${run.createdAt ? new Date(run.createdAt).toLocaleString() + " · " : ""}${run.id.slice(0, 8)} · ${states[run.state] ?? run.state}`)));
    select.value = selected;
    older.hidden = !runCursor;
  }
  async function loadRuns(append = false) {
    const page = await api(`/runs?sessionId=${sessionId}&limit=100${append && runCursor ? "&after=" + runCursor : ""}`);
    if (!panel.isConnected) return;
    for (const run of page.items) runs.set(run.id, run);
    runCursor = page.nextCursor;
    if (!selected) selected = page.items[0]?.id ?? "";
    renderRuns();
  }
  async function show(change, target) {
    if (target.childNodes.length) { target.replaceChildren(); return; }
    const diff = await api(`/workspaces/${workspaceId}/changes/${change.id}`);
    if (!target.isConnected) return;
    target.append($("p", { class: "small" }, diffDescription(diff)),
      $("p", { class: "small muted change-version" }, `版本：${change.beforeVersion ?? "无"} → ${change.afterVersion ?? "无"}`));
    if (diff.lines.length) {
      const code = $("div", { class: "diff-code", role: "region", tabindex: 0, "aria-label": change.path + " 文本差异" });
      for (const line of diff.lines) code.append($("div", { class: "diff-line diff-" + line.kind },
        $("span", { class: "diff-number" }, line.oldLine ?? ""), $("span", { class: "diff-number" }, line.newLine ?? ""),
        $("span", { class: "diff-text" }, (line.kind === "added" ? "+ " : line.kind === "removed" ? "- " : "  ") + line.text.replaceAll("\r", "␍").replaceAll("\uFEFF", "⟨BOM⟩") + (line.noNewline ? " ⟵ 无末尾换行" : ""))));
      target.append(code);
    }
  }
  function row(change) {
    const detail = $("div", { class: "change-detail" });
    return $("article", { class: "change-row" }, $("div", { class: "change-heading" },
      $("strong", {}, `${kinds[change.kind]} · ${change.path}`), $("div",{class:"actions"},button("查看 / 收起差异", () => show(change, detail)),
        change.afterVersion?downloadButton(button,workspaceId,{path:change.path,version:change.afterVersion,sizeBytes:change.afterBytes},"下载此版本"):$("span",{class:"small muted"},"已删除，无文件可下载"))),
      $("p", { class: "small muted" }, `${new Date(change.createdAt).toLocaleString()} · ${change.source === "agent" ? "Agent · 运行 " + change.runId + " · 尝试 " + change.attempt : "用户操作"} · ${change.beforeBytes} → ${change.afterBytes} 字节`), detail);
  }
  async function load(append = false) {
    const version = ++epoch, run = selected;
    if (!workspaceId || sessionId && !run) {
      list.replaceChildren(); more.hidden = true; status.textContent = "尚无可查看的运行文件变更。"; return;
    }
    const query = new URLSearchParams({ limit: "20" });
    if (run) query.set("runId", run);
    if (append && cursor) query.set("after", cursor);
    const page = await api(`/workspaces/${workspaceId}/changes?${query}`);
    if (!panel.isConnected || version !== epoch) return;
    if (!append) list.replaceChildren();
    if (!append) panel.dataset.latest = page.items[0]?.id ?? "";
    list.append(...page.items.map(row)); cursor = page.nextCursor; more.hidden = !cursor;
    status.textContent = list.childNodes.length ? "只展示已提交的修改；不代表整个任务已成功。" : "尚无已记录的文件修改（只读操作不产生差异，接入前的修改不补录）。";
  }
  select.addEventListener("change", () => { pinned = true; selected = select.value; cursor = null; void load().catch(fail); });
  function fail(error) { if (panel.isConnected) status.textContent = "文件变更加载失败：" + error.message; }
  async function refresh(runId) {
    if (!panel.isConnected || busy) return;
    busy = true;
    try {
      if (!workspaceId && sessionId) workspaceId = (await api(`/sessions/${sessionId}`)).workspaceId;
      if (runId && !pinned && selected !== runId) { selected = runId; cursor = null; list.replaceChildren(); renderRuns(); }
      if (sessionId && !ready) { await loadRuns(); ready = true; }
      // Do not collapse an expanded diff or discard pagination on background polling.
      if (runId && workspaceId && selected && list.childNodes.length) {
        const selection = selected, version = epoch;
        const query = new URLSearchParams({ limit: "1", runId: selected });
        const page = await api(`/workspaces/${workspaceId}/changes?${query}`);
        if (!panel.isConnected || selection !== selected || version !== epoch) return;
        if (page.items[0]?.id === panel.dataset.latest) return;
      }
      await load();
    } catch (error) { fail(error); } finally { busy = false; }
  }
  void refresh();
  return { refresh };
}
