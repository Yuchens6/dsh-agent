// Independent skill assets. Render all package contents as text, never as HTML or executable code.
export async function mountSkillLibrary(parent, { api, el, button, confirm, notice, canShare, busy }) {
  const data = await api("/skills"); if (!parent.isConnected) return;
  const introduction = el("p", { class: "muted" }, "技能可独立上传并供多个智能体复用。在智能体编辑页选择技能，或启用自动发现，由 DSH 在授权范围内按需加载；正文和附带资料不会一次性全部送入模型。");
  parent.append(introduction);
  if (!data.enabled) { parent.append(el("div", { class: "empty" }, "独立技能库尚未配置存储，请联系管理员。")); return; }
  const formHost = el("div", {}), grid = el("div", { class: "card-grid" });
  parent.append(button("+ 上传技能 ZIP", () => showUpload(), "button primary"), formHost, grid);
  async function reload() { parent.replaceChildren(); await mountSkillLibrary(parent, { api, el, button, confirm, notice, canShare, busy }); }
  function showUpload(existing) {
    const form = el("form", { class: "panel" }), slug = el("input", { required: true, maxlength: 128, pattern: "[a-z0-9]+(-[a-z0-9]+)*", "aria-label": "技能名称", readonly: !!existing });
    slug.value = existing?.slug ?? "";
    const file = el("input", { type: "file", accept: ".zip,application/zip", required: true, "aria-label": "技能 ZIP 压缩包" });
    const visibility = el("select", { "aria-label": "技能可见范围" }, el("option", { value: "private" }, "仅自己可用"),
      ...(canShare ? [el("option", { value: "tenant" }, "租户成员共享")] : []));
    visibility.value = existing?.visibility ?? "private";
    const submit = el("button", { type: "submit", class: "button primary" }, `上传并发布 v${(existing?.version ?? 0) + 1}`);
    const status = el("p", { class: "small", role: "status" });
    form.append(el("h2", {}, existing ? `更新 ${existing.name}` : "上传独立技能"),
      el("p", { class: "muted small" }, "ZIP 最大 256 KiB，包含 SKILL.md（必需的 name、description 元数据）及 references/、assets/ 下的 md、txt、json、csv 文本。技能正文最多 8000 字符，解压总量最多 128 KiB；不支持脚本、二进制、安装依赖、符号链接或嵌套压缩包。"),
      el("label", { class: "field" }, "技能名称（与 SKILL.md 中 name 一致）", slug),
      el("label", { class: "field" }, "压缩包", file), el("label", { class: "field" }, "可见范围", visibility),
      el("p", { class: "muted small" }, "同一租户内技能名称唯一，个人、共享、停用及回收站技能均保留名称；更新请使用“上传新版本”。私有技能不会分享给其他成员。"),
      el("div", { class: "actions" }, submit, button("关闭", () => formHost.replaceChildren(), "button")), status);
    let pending = false;
    form.addEventListener("submit", event => { event.preventDefault(); void (async () => {
      if (pending) return;
      const selected = file.files?.[0];
      if (!selected || selected.size > 256 * 1024) { status.textContent = "请选择不超过 256 KiB 的 ZIP 文件。"; return; }
      const request = { slug: slug.value, expectedVersion: existing?.version ?? 0, visibility: visibility.value };
      const duplicate = !existing && data.items.find(item => item.slug === request.slug);
      if (duplicate) { status.textContent = duplicate.deleted ? "同名技能在回收站，请先恢复，不可重复创建。" : "已存在同名技能，请使用该技能的“上传新版本”，不可重复创建。"; return; }
      pending = true; busy(true);
      const controls = [...form.querySelectorAll("input,select,button")];
      for (const control of controls) control.disabled = true;
      try {
        if (!await confirm(`发布 ${request.slug} v${request.expectedVersion + 1}？${request.visibility === "tenant" ? "本租户成员将能读取和使用整个技能包。" : "仅你自己可读取和使用。"}`)) return;
        if (!parent.isConnected || !form.isConnected) return;
        status.textContent = "正在校验并发布…";
        const bytes = new Uint8Array(await selected.arrayBuffer()); let binary = "";
        if (!parent.isConnected || !form.isConnected) return;
        for (const value of bytes) binary += String.fromCharCode(value);
        const result = await api("/skills", "POST", { ...request, archiveBase64: btoa(binary) });
        if (parent.isConnected) { notice(`已发布技能 ${result.name} · v${result.version}`); await reload(); }
      } catch (error) { if (parent.isConnected) status.textContent = `发布未确认：${error.message}。检查包结构与版本；网络失败可重试原文件，不会重复发布同一版本。`; }
      finally { pending = false; busy(false); for (const control of controls) control.disabled = false; }
    })(); });
    formHost.replaceChildren(form);
  }
  async function preview(skill) {
    const data = await api(`/skills/${skill.id}/versions/${skill.version}`); if (!parent.isConnected) return;
    const panel = el("section", { class: "panel" }, el("h2", {}, `${skill.name} · v${skill.version}`),
      el("p", { class: "muted small" }, "只读预览，不会执行指令或资源文件。"), el("pre", {}, data.package.instructions));
    for (const resource of data.package.resources) panel.append(el("details", {}, el("summary", {}, resource.path), el("pre", {}, resource.content)));
    panel.append(button("关闭预览", () => formHost.replaceChildren(), "button")); formHost.replaceChildren(panel);
  }
  let changing = false;
  async function lifecycle(skill, deleted) {
    if (changing) return;
    changing = true; busy(true);
    try {
      if (!await confirm(deleted ? `删除 ${skill.name}？技能将移入回收站，后续运行无法再加载；指定引用它的智能体需要重新选择技能。在途运行保留原快照，可在回收站恢复。` : `恢复 ${skill.name}？恢复后为停用状态，需要另行启用。`)) return;
      if (!parent.isConnected) return;
      await api(`/skills/${skill.id}${deleted ? "" : "/restore"}`, deleted ? "DELETE" : "POST", { expectedRevision: skill.revision });
      if (parent.isConnected) { notice(deleted ? "技能已移入回收站，可恢复。" : "技能已恢复，请按需启用。"); await reload(); }
    } finally { changing = false; busy(false); }
  }
  for (const skill of data.items.filter(item => !item.deleted)) grid.append(el("article", { class: "definition-card" },
    el("div", { class: "card-top" }, el("span", { class: "card-icon amber" }, "✦"), el("span", { class: "pill" }, skill.visibility === "private" ? "个人技能" : "租户共享")),
    el("h2", {}, skill.name), el("p", { class: "description" }, skill.description),
    el("p", { class: "small muted" }, `v${skill.version} · ${skill.fileCount} 个文件 · ${skill.active ? "已启用" : "已停用"}`),
    el("div", { class: "actions" }, button("查看内容", () => preview(skill), "quiet"),
      ...(skill.canManage ? [button("上传新版本", () => showUpload(skill), "quiet"), button(skill.active ? "停用" : "启用", async () => {
        if (!await confirm(`${skill.active ? "停用" : "启用"} ${skill.name}？改变后影响下一次运行的技能发现，不撤回已冻结运行的内容。`)) return;
        await api(`/skills/${skill.id}`, "PATCH", { active: !skill.active, expectedRevision: skill.revision });
        if (parent.isConnected) await reload();
      }, "quiet"), button("删除", () => lifecycle(skill, true), "quiet danger")] : []))));
  if (!data.items.some(item => !item.deleted)) grid.append(el("div", { class: "empty" }, "还没有独立技能。上传 ZIP 后可在智能体中选择；启用自动发现的智能体也可直接使用。"));
  const deleted = data.items.filter(item => item.deleted && item.canManage);
  if (deleted.length) {
    const trash = el("details", { class: "panel" }, el("summary", {}, `回收站 · ${deleted.length} 个技能`),
      el("p", { class: "muted small" }, "仅你能查看和恢复自己删除的技能。名称与历史版本仍保留，不可重新创建同名技能。"));
    for (const skill of deleted) trash.append(el("div", { class: "sub-panel" }, el("strong", {}, `${skill.name} · v${skill.version}`),
      button("恢复", () => lifecycle(skill, false), "quiet")));
    parent.append(trash);
  }
}
