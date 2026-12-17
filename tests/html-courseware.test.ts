import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  AgentDefinition,
  CoursewareBuild,
  DownloadFile,
  ExecutionInput,
  HTML_COURSEWARE_MEDIA_TYPE,
  WorkspaceToolCall,
  WorkspaceToolResult,
  type AgentToolCall,
  type AgentToolResult,
  type RunProgress,
  type WorkspaceAuthorization,
} from "@dsh-agent/contracts";
import {
  contrastRatio,
  coursewareBuilder,
  scopeSlideCss,
  validateAndCompileCourseware,
} from "../dsh-agent-workspace/src/html-courseware.js";
import { createWorkspaceApp } from "../dsh-agent-workspace/src/app.js";
import { WorkspaceRepository } from "../dsh-agent-workspace/src/repository.js";
import { summaryText } from "../dsh-agent-workspace/src/summary-text.js";
import { RunRepository } from "../dsh-agent-run-control/src/repository.js";
import { runEngine } from "../dsh-agent-runtime-dsh/src/engine.js";
import { deepseekProvider } from "../dsh-agent-runtime-dsh/src/provider.js";
import { messagesEncoder } from "./messages-fixture.js";
import { MemoryBlobs, serviceDatabase } from "./workspace-catalog-helpers.js";
import { alice } from "./helpers.js";

test("HTML courseware agent definition: valid contract, inline skill, and zero-preset domain neutrality", async () => {
  const raw = await readFile("dsh-agent-catalog/definitions/html-courseware-agent.v1.json", "utf8");
  const definition = AgentDefinition.parse(JSON.parse(raw));

  assert.equal(definition.id, "html-courseware-agent");
  assert.equal(definition.version, 1);
  assert.deepEqual(definition.tools, [
    "workspace.list",
    "workspace.read",
    "workspace.write",
    "courseware.build",
  ]);
  assert.equal(definition.skills.length, 1);
  assert.equal(definition.skills[0]!.id, "interactive-courseware-kit");
  assert.ok(definition.skills[0]!.instructions.includes("Courseware.setupCanvas"));
  assert.ok(definition.skills[0]!.instructions.includes("Courseware.bindControls"));
  assert.ok(definition.skills[0]!.instructions.includes("Courseware.setThreshold"));
  assert.ok(definition.skills[0]!.instructions.includes("data-cw-poe"));
  assert.ok(definition.skills[0]!.instructions.includes("data-cw-compare"));
  assert.ok(definition.skills[0]!.instructions.includes("data-cw-misconception"));
  assert.ok(definition.skills[0]!.instructions.includes("data-cw-stepper"));
  assert.ok(definition.skills[0]!.instructions.includes("data-cw-inspector"));
  assert.ok(definition.skills[0]!.instructions.includes("data-cw-quiz"));

  // Ensure zero hardcoded subject style bias
  assert.ok(definition.systemPrompt.includes("零预设视觉与背景肌理推导"));
  assert.ok(!definition.systemPrompt.includes("宣纸"));
  assert.ok(!definition.systemPrompt.includes("山水手卷"));
  assert.ok(!definition.systemPrompt.includes("Campbell Biology"));
});

test("HTML courseware static validator: WCAG contrast, CSS scoping, offline zero-CDN, JS syntax, and interactivity gate", () => {
  assert.ok(contrastRatio("#0f172a", "#f8fafc") > 15);
  assert.ok(contrastRatio("#777777", "#888888") < 2);

  const scoped = scopeSlideCss(
    `.diagram, h3 { color: red; } @keyframes pulse { from { opacity: 0.4; } to { opacity: 1; } } @media (min-width: 100px) { .card { padding: 8px; } }`,
    "#cw-slide-2",
  );
  assert.ok(scoped.includes("#cw-slide-2 .diagram, #cw-slide-2 h3"));
  assert.ok(scoped.includes("@keyframes pulse"));
  assert.ok(!scoped.includes("#cw-slide-2 @keyframes"));
  assert.ok(scoped.includes("#cw-slide-2 .card"));

  const baseSlides = [
    {
      id: "s1",
      title: "封面",
      kind: "cover" as const,
      path: "slides/01-cover.html",
      version: randomUUID(),
    },
    {
      id: "s2",
      title: "概念",
      kind: "concept" as const,
      path: "slides/02-concept.html",
      version: randomUUID(),
    },
    {
      id: "s3",
      title: "实验",
      kind: "simulation" as const,
      path: "slides/03-lab.html",
      version: randomUUID(),
    },
  ];

  // 1. Rejects low contrast, external CDN script/fetch, document wrapper, JS syntax error, and missing interactivity
  const badBuild = CoursewareBuild.parse({
    title: "测试低对比与违规外部依赖",
    theme: {
      mode: "light",
      background: "#f1f5f9",
      surface: "#ffffff",
      ink: "#cbd5e1", // too light against #f1f5f9 / #ffffff!
      inkMuted: "#94a3b8",
      accent: "#2563eb",
    },
    slides: baseSlides,
    outputPath: "courseware/bad.html",
    expectedVersion: null,
  });

  const badOutcome = validateAndCompileCourseware(badBuild, [
    { meta: baseSlides[0]!, html: `<html><body><h1>违规完整文档标签</h1></body></html>` },
    {
      meta: baseSlides[1]!,
      html: `<div><img src="https://cdn.example.com/chart.png"><script>fetch("https://api.example.com/data");</script></div>`,
    },
    {
      meta: baseSlides[2]!,
      html: `<div>语法错误页</div><script>const broken = { a: 1,, };</script>`,
    },
  ]);

  assert.equal(badOutcome.ok, false);
  const codes = new Set(badOutcome.issues.map(i => i.code));
  assert.ok(codes.has("LOW_CONTRAST"));
  assert.ok(codes.has("DOCUMENT_WRAPPER_FORBIDDEN"));
  assert.ok(codes.has("EXTERNAL_RESOURCE_FORBIDDEN"));
  assert.ok(codes.has("NETWORK_API_FORBIDDEN"));
  assert.ok(codes.has("SCRIPT_SYNTAX_ERROR"));
  assert.ok(
    badOutcome.issues.some(i => i.code === "SCRIPT_SYNTAX_ERROR" && i.path === "slides/03-lab.html"),
  );

  // 2. Rejects 3+ slide static deck with zero interactive slides (while allowing inline SVG xmlns)
  const staticBuild = CoursewareBuild.parse({
    title: "纯静态课件拦截测试",
    theme: {
      mode: "dark",
      background: "0B1120",
      surface: "1E293B",
      ink: "F8FAFC",
      inkMuted: "94A3B8",
      accent: "38BDF8",
    },
    slides: baseSlides,
    outputPath: "courseware/static.html",
    expectedVersion: null,
  });

  const staticOutcome = validateAndCompileCourseware(staticBuild, [
    {
      meta: baseSlides[0]!,
      html: `<div class="cw-slide-inner"><h1>静态页 1</h1><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 40"><circle cx="20" cy="20" r="10"/></svg></div>`,
    },
    { meta: baseSlides[1]!, html: `<div class="cw-slide-inner"><h2>静态页 2</h2><p>纯静态段落</p></div>` },
    { meta: baseSlides[2]!, html: `<div class="cw-slide-inner"><h2>静态页 3</h2><p>没有任何交互组件</p></div>` },
  ]);

  assert.equal(staticOutcome.ok, false);
  assert.deepEqual(
    staticOutcome.issues.map(i => i.code),
    ["MISSING_INTERACTIVITY"],
  );

  // 3. Rejects 4+ slide shallow clickwork-only deck (SHALLOW_INTERACTIVITY) and monotonous repeated layout (MONOTONOUS_LAYOUT)
  const fourSlides = [
    { id: "p1", title: "P1", kind: "cover" as const, layout: "bento-asymmetric" as const, path: "slides/01.html", version: randomUUID() },
    { id: "p2", title: "P2", kind: "concept" as const, layout: "bento-asymmetric" as const, path: "slides/02.html", version: randomUUID() },
    { id: "p3", title: "P3", kind: "concept" as const, layout: "bento-asymmetric" as const, path: "slides/03.html", version: randomUUID() },
    { id: "p4", title: "P4", kind: "summary" as const, layout: "hero-focus" as const, path: "slides/04.html", version: randomUUID() },
  ];
  const shallowOutcome = validateAndCompileCourseware(
    CoursewareBuild.parse({
      title: "伪交互与版式单调拦截测试",
      theme: {
        mode: "dark",
        background: "0B1120",
        surface: "1E293B",
        ink: "F8FAFC",
        inkMuted: "94A3B8",
        accent: "38BDF8",
        backdrop: "dot-grid",
      },
      slides: fourSlides,
      outputPath: "courseware/shallow.html",
      expectedVersion: null,
    }),
    [
      { meta: fourSlides[0]!, html: `<div class="cw-slide-inner"><h1>封面</h1></div>` },
      { meta: fourSlides[1]!, html: `<div class="cw-slide-inner" data-cw-reveal><strong>点我翻牌</strong><div data-cw-reveal-body>静态文字</div></div>` },
      { meta: fourSlides[2]!, html: `<div class="cw-slide-inner" data-cw-tabs><button data-cw-tab="a">A</button><div data-cw-panel="a">仅选项卡切换</div></div>` },
      { meta: fourSlides[3]!, html: `<div class="cw-slide-inner"><h2>总结</h2></div>` },
    ],
  );
  assert.equal(shallowOutcome.ok, false);
  assert.deepEqual(
    shallowOutcome.issues.map(i => i.code).sort(),
    ["MONOTONOUS_LAYOUT", "SHALLOW_INTERACTIVITY"],
  );

  // 4. Accepts POE + Counterfactual Compare + Misconception Quiz with varied layouts and dot-grid backdrop
  const richSlides = [
    { id: "p1", title: "P1", kind: "cover" as const, layout: "hero-focus" as const, path: "slides/01.html", version: randomUUID() },
    { id: "p2", title: "P2", kind: "comparison" as const, layout: "dual-contrast" as const, path: "slides/02.html", version: randomUUID() },
    { id: "p3", title: "P3", kind: "simulation" as const, layout: "split-stage-left" as const, path: "slides/03.html", version: randomUUID() },
    { id: "p4", title: "P4", kind: "quiz" as const, layout: "diagnostic-focus" as const, path: "slides/04.html", version: randomUUID() },
  ];
  const richOutcome = validateAndCompileCourseware(
    CoursewareBuild.parse({
      title: "深度教学交互测试",
      theme: {
        mode: "dark",
        background: "0B1120",
        surface: "1E293B",
        ink: "F8FAFC",
        inkMuted: "94A3B8",
        accent: "38BDF8",
        backdrop: "dot-grid",
      },
      slides: richSlides,
      outputPath: "courseware/rich.html",
      expectedVersion: null,
    }),
    [
      { meta: richSlides[0]!, html: `<div class="cw-slide-inner cw-cover"><h1>核心导学</h1></div>` },
      {
        meta: richSlides[1]!,
        html: `<div class="cw-card" data-cw-compare><div class="cw-compare-modes"><button data-cw-mode="a" class="is-active">原文</button><button data-cw-mode="both">并排</button></div><div class="cw-compare-views"><div data-cw-view="a">A</div><div data-cw-view="b">B</div></div></div>`,
      },
      {
        meta: richSlides[2]!,
        html: `<div class="cw-slide-inner"><div class="cw-formula-bar"><span data-cw-var="k">k</span><div data-cw-threshold></div></div><div data-cw-poe><button data-cw-predict-choice data-cw-predict-correct="true">预测</button><div data-cw-poe-status></div><div data-cw-poe-explain>解析</div></div><input type="range" name="k" value="1"></div>`,
      },
      {
        meta: richSlides[3]!,
        html: `<div class="cw-card" data-cw-quiz data-cw-goto-slide="3"><button data-cw-option data-cw-correct="false" data-cw-misconception="线性外推误区">错项</button><button data-cw-option data-cw-correct="true">对项</button><div data-cw-feedback></div></div>`,
      },
    ],
  );
  assert.equal(richOutcome.ok, true);
  if (richOutcome.ok) {
    assert.ok(richOutcome.html.includes('data-cw-backdrop="dot-grid"'));
    assert.ok(richOutcome.html.includes('data-cw-layout="dual-contrast"'));
    assert.ok(richOutcome.html.includes("cw-misconception-tag"));
  }
});

test("HTML courseware end-to-end build: exceeds 64 KiB text cap, supports /execution/v1/tools, summary extraction, receipt replay, and run-control capability", async () => {
  const { pg, db } = await serviceDatabase("workspace", "run_control");
  try {
    const blobs = new MemoryBlobs();
    const repository = new WorkspaceRepository(db, blobs);
    const workspace = await repository.ensure(alice);
    const sessionId = randomUUID();
    const runId = randomUUID();
    const leaseId = randomUUID();

    const scope: WorkspaceAuthorization = {
      actor: alice,
      workspaceId: workspace.id,
      sessionId,
      runId,
      workerId: "worker-1",
      attempt: 1,
      leaseId,
      leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
      tool: "courseware.build",
    };

    // Write 3 modular slide fragments (including detailed inline SVG padding so final bundle > 65,536 bytes!)
    const svgVectorGrid = Array.from(
      { length: 420 },
      (_, idx) =>
        `<circle cx="${(idx % 30) * 32 + 20}" cy="${Math.floor(idx / 30) * 36 + 20}" r="6" fill="rgba(56,189,248,0.22)" data-node="${idx}" />`,
    ).join("\n");

    const s1 = await repository.write(
      alice,
      workspace.id,
      {
        path: "slides/01-cover.html",
        expectedVersion: null,
        content: `<div class="cw-slide-inner cw-cover">
  <div class="cw-eyebrow">INTERACTIVE MODULE · 交互导学</div>
  <h1 class="cw-title">简谐振动与相位合成探究</h1>
  <p class="cw-subtitle">通过实时调节频率、振幅与初相，直观观察波形叠加机制。</p>
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 520">${svgVectorGrid}</svg>
</div>`,
      },
      undefined,
      scope,
    );

    const s2 = await repository.write(
      alice,
      workspace.id,
      {
        path: "slides/02-simulation.html",
        expectedVersion: null,
        content: `<style>.wave-note { border-left: 3px solid var(--cw-accent); padding-left: 12px; }</style>
<div class="cw-slide-inner">
  <header class="cw-header">
    <div>
      <div class="cw-eyebrow">02 · 参数实验沙盒</div>
      <h2 class="cw-title">频率与振幅实时波形实验</h2>
    </div>
    <span class="cw-badge">Canvas 实时仿真</span>
  </header>
  <div class="cw-split-60-40">
    <div class="cw-stage-box"><canvas width="960" height="600"></canvas></div>
    <div class="cw-card cw-controls">
      <div class="cw-control">
        <div class="cw-control-header"><span>角频率 ω</span><span class="cw-control-value" data-cw-value="omega" data-cw-decimals="1">2.0</span></div>
        <input class="cw-slider" type="range" name="omega" min="0.5" max="6.0" step="0.1" value="2.0">
      </div>
      <div class="cw-row">
        <button type="button" class="cw-btn" data-cw-preset='{"omega":1.0}'>基频</button>
        <button type="button" class="cw-btn" data-cw-preset='{"omega":4.0}'>四倍频</button>
      </div>
      <p class="wave-note">拖动滑块或按 R 键重置实验参数。</p>
    </div>
  </div>
</div>
<script>
const stage = Courseware.setupCanvas(slideRoot.querySelector("canvas"), { width: 960, height: 600 });
Courseware.bindControls(slideRoot, { omega: 2.0 }, state => {
  stage.clear();
  const { ctx, width, height } = stage;
  ctx.strokeStyle = "#38bdf8";
  ctx.lineWidth = 4;
  ctx.beginPath();
  for (let x = 0; x <= width; x += 4) {
    const y = height / 2 - Math.sin((x / width) * Math.PI * 2 * state.omega) * 180;
    if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.stroke();
});
</script>`,
      },
      undefined,
      scope,
    );

    const s3 = await repository.write(
      alice,
      workspace.id,
      {
        path: "slides/03-quiz.html",
        expectedVersion: null,
        content: `<div class="cw-slide-inner">
  <header class="cw-header"><div><div class="cw-eyebrow">03 · 概念迁移诊断</div><h2 class="cw-title">角频率加倍时周期如何变化？</h2></div></header>
  <div class="cw-card cw-flex-1" data-cw-quiz>
    <div class="cw-quiz-options">
      <button type="button" data-cw-option data-cw-correct="false" data-cw-explain="T = 2π/ω，ω 加倍则周期减半而非加倍。">A. 周期变为原来的 2 倍</button>
      <button type="button" data-cw-option data-cw-correct="true" data-cw-explain="回答正确！由 T = 2π/ω 可知角频率加倍时周期减半。">B. 周期减半为原来的 1/2</button>
    </div>
    <div data-cw-feedback></div>
  </div>
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 520">${svgVectorGrid}</svg>
</div>`,
      },
      undefined,
      scope,
    );

    // Build via Fastify /execution/v1/tools route to verify full WorkspaceToolCall / WorkspaceToolResult wiring
    const app = createWorkspaceApp({
      repository,
      authenticate: async () => ({ service: "dsh-agent-api", actor: alice }),
      authorizeExecution: async (_header, tool) => ({ ...scope, tool }),
      ready: async () => {},
    });

    const buildArgs = {
      title: "简谐振动交互教学课件",
      subtitle: "高中物理波动与振动专题",
      language: "zh-CN",
      theme: {
        mode: "dark" as const,
        background: "#0B1120",
        surface: "#162033",
        ink: "#F8FAFC",
        inkMuted: "#94A3B8",
        accent: "#38BDF8",
        accentSecondary: "#818CF8",
      },
      slides: [
        { id: "cover", title: "简谐振动导学", kind: "cover" as const, path: s1.path, version: s1.version, notes: "引导学生观察生活与工程中的周期性振动现象。" },
        { id: "lab", title: "频率与波形实验", kind: "simulation" as const, path: s2.path, version: s2.version, notes: "请学生先预测 ω=4.0 时屏幕内出现几个完整波长，再拖动滑块验证。" },
        { id: "quiz", title: "周期与角频率诊断", kind: "quiz" as const, path: s3.path, version: s3.version, notes: "巩固 T = 2π/ω 定量关系。" },
      ],
      outputPath: "courseware/harmonic-motion.html",
      expectedVersion: null,
    };

    const callPayload = WorkspaceToolCall.parse({ tool: "courseware.build", arguments: buildArgs });
    const res = await app.inject({
      method: "POST",
      url: "/execution/v1/tools",
      headers: { authorization: "Bearer test-cap" },
      payload: callPayload,
    });
    assert.equal(res.statusCode, 200, res.body);

    const parsed = WorkspaceToolResult.parse(res.json());
    assert.equal(parsed.tool, "courseware.build");
    assert.equal(parsed.result.ok, true);
    if (!parsed.result.ok) throw new Error("Expected ok=true");

    assert.equal(parsed.result.slideCount, 3);
    assert.equal(parsed.result.interactiveSlides, 2);
    assert.equal(parsed.result.cleanedFragments, 3);
    assert.equal(parsed.result.file.path, "courseware/harmonic-motion.html");
    assert.equal(parsed.result.file.mediaType, HTML_COURSEWARE_MEDIA_TYPE);
    // Verify compiled bundle exceeds 65,536 bytes cleanly!
    assert.ok(
      parsed.result.file.sizeBytes > 65_536,
      `Expected compiled HTML (${parsed.result.file.sizeBytes} bytes) to exceed 64 KiB`,
    );

    // Verify all 3 intermediate slides/*.html fragments were automatically cleaned from workspace.files!
    const remainingWorkspaceFiles = await repository.list(alice, workspace.id, { limit: 20 });
    assert.deepEqual(
      remainingWorkspaceFiles.items.map(f => f.path),
      ["courseware/harmonic-motion.html"],
    );

    // Idempotent replay with same scope + arguments STILL returns identical version even after fragments were cleaned!
    const putsBeforeReplay = blobs.puts;
    const replayRes = await app.inject({
      method: "POST",
      url: "/execution/v1/tools",
      headers: { authorization: "Bearer test-cap" },
      payload: callPayload,
    });
    assert.equal(replayRes.statusCode, 200);
    const replayParsed = WorkspaceToolResult.parse(replayRes.json());
    assert.equal(replayParsed.tool, "courseware.build");
    assert.equal(replayParsed.result.ok, true);
    if (replayParsed.result.ok) {
      assert.equal(replayParsed.result.file.version, parsed.result.file.version);
      assert.equal(replayParsed.result.cleanedFragments, 0);
    }
    assert.equal(blobs.puts, putsBeforeReplay);

    // A new draft can reuse the original path. The old receipt must leave both
    // the current file and its newer session association intact.
    const replacement = await repository.write(alice, workspace.id, {
      path: s1.path, expectedVersion: null, content: "<h1>New draft</h1>",
    }, undefined, scope);
    const later = await app.inject({ method: "POST", url: "/execution/v1/tools", payload: callPayload });
    assert.equal(later.statusCode, 200, later.body);
    assert.equal(later.json().result.cleanedFragments, 0);
    assert.equal((await repository.read(alice, workspace.id, s1.path)).version, replacement.version);
    const links = await repository.sessionFiles(alice, workspace.id, sessionId, { limit: 20 });
    assert.equal(links.items.find(item => item.path === s1.path)?.lastVersion, replacement.version);

    // Stale slide version check -> 409 VERSION_CONFLICT on an uncleaned fragment
    const tempSlide = await repository.write(alice, workspace.id, {
      path: "slides/temp-stale.html",
      expectedVersion: null,
      content: "<div class='cw-slide-inner'><h1>Temp</h1></div>",
    });
    const staleBuilder = coursewareBuilder(repository);
    await assert.rejects(
      () =>
        staleBuilder(
          {
            ...buildArgs,
            outputPath: "courseware/stale.html",
            slides: [{ id: "temp", title: "Temp", kind: "cover", path: tempSlide.path, version: randomUUID() }],
          },
          scope,
          async () => {},
          new AbortController().signal,
        ),
      (err: { status?: number; code?: string }) => err.status === 409 && err.code === "VERSION_CONFLICT",
    );
    await repository.delete(alice, workspace.id, tempSlide.path, tempSlide.version);

    // Download & summaryText verification
    const downloaded = DownloadFile.parse(
      await repository.download(alice, workspace.id, parsed.result.file.path, parsed.result.file.version),
    );
    assert.equal(downloaded.mediaType, HTML_COURSEWARE_MEDIA_TYPE);
    const htmlBytes = Buffer.from(downloaded.dataBase64, "base64");
    const htmlText = htmlBytes.toString("utf8");
    assert.ok(htmlText.includes("<!DOCTYPE html>"));
    assert.ok(htmlText.includes('id="cw-stage"'));
    assert.ok(htmlText.includes("window.Courseware = Courseware"));
    assert.ok(htmlText.includes("#cw-slide-2 .wave-note"));

    const extracted = await summaryText(htmlBytes, HTML_COURSEWARE_MEDIA_TYPE);
    assert.equal(extracted.partial, true);
    assert.ok(extracted.content.includes("幻灯片 1:"));
    assert.ok(extracted.content.includes("简谐振动与相位合成探究"));
    assert.ok(extracted.content.includes("幻灯片 2:"));
    assert.ok(extracted.content.includes("幻灯片 3:"));
    assert.ok(!extracted.content.includes("Courseware.setupCanvas"));

    // The deliverable and the new draft remain. The other two original fragments have no stale links.
    const sessionFiles = await repository.sessionFiles(alice, workspace.id, sessionId, { limit: 20 });
    assert.deepEqual(
      sessionFiles.items.map(item => item.path),
      ["courseware/harmonic-motion.html", s1.path],
    );
    const htmlEntry = sessionFiles.items[0]!;
    assert.equal(htmlEntry.current?.mediaType, HTML_COURSEWARE_MEDIA_TYPE);

    // Run-control workspaceCapability & authorizeWorkspace check for definition with only ["courseware.build"]
    const runRepo = new RunRepository(db);
    const msgId = randomUUID();
    await runRepo.accept({
      eventId: randomUUID(),
      eventType: "conversation.message.accepted.v1",
      producer: "dsh-agent-chat",
      tenantId: alice.tenantId,
      ownerUid: alice.uid,
      sessionId,
      subjectId: msgId,
      occurredAt: new Date().toISOString(),
      traceId: "trace-1",
      payload: { messageId: msgId },
    });
    const claimed = await runRepo.claim("worker-1");
    assert.ok(claimed);
    await runRepo.input("worker-1", claimed.run.id, claimed.lease, async () => ({
      runId: claimed.run.id,
      capturedAt: new Date().toISOString(),
      context: {
        sessionId,
        messageId: msgId,
        binding: { workspaceId: workspace.id, agentDefinitionId: "html-courseware-agent", agentDefinitionVersion: 1 },
        messages: [{ id: msgId, sessionId, role: "user", content: "生成简谐振动交互课件", createdAt: new Date().toISOString() }],
        truncated: false,
      },
      definition: {
        id: "html-courseware-agent",
        version: 1,
        name: "HTML 交互课件助手",
        description: "交互课件",
        systemPrompt: "生成交互课件",
        model: { provider: "deepseek-official", name: "deepseek-flash" },
        tools: ["courseware.build"],
        skills: [],
        execution: { maxTurns: 10, maxOutputTokens: 8192, timeoutSeconds: 300 },
      },
    }));
    const cap = await runRepo.workspaceCapability("worker-1", claimed.run.id, claimed.lease, async (_ref, exp) => ({
      token: "signed-cap",
      expiresAt: exp,
    }));
    assert.equal(cap.token, "signed-cap");
    const auth = await runRepo.authorizeWorkspace({
      runId: claimed.run.id,
      workerId: "worker-1",
      leaseId: claimed.lease.leaseId,
      attempt: claimed.lease.attempt,
      tool: "courseware.build",
    });
    assert.equal(auth.tool, "courseware.build");
    assert.equal(auth.workspaceId, workspace.id);

    await app.close();
  } finally {
    await pg.close();
  }
});

test("Workspace cleans only generated slide versions from the current session and attempt", async t => {
  const { pg, db } = await serviceDatabase("workspace");
  t.after(() => pg.close());
  const repository = new WorkspaceRepository(db, new MemoryBlobs());
  const workspace = await repository.ensure(alice);
  const scope: WorkspaceAuthorization = {
    actor: alice, workspaceId: workspace.id, runId: randomUUID(), sessionId: randomUUID(),
    attempt: 1, leaseId: randomUUID(), workerId: "worker-1", tool: "courseware.build",
    leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
  };
  const app = createWorkspaceApp({
    repository, ready: async () => {},
    authenticate: async () => ({ service: "dsh-agent-api", actor: alice }),
    authorizeExecution: async (_header, tool) => ({ ...scope, tool }),
  });
  t.after(() => app.close());
  const content = '<div class="cw-slide-inner"><h1>课程导学</h1></div>';
  const write = (path: string, origin?: WorkspaceAuthorization, expectedVersion: string | null = null) =>
    repository.write(alice, workspace.id, { path, content, expectedVersion }, undefined, origin);
  const user = await write("slides/user.html");
  const older = await write("slides/previous.html", { ...scope, runId: randomUUID() });
  const other = await write("slides/shared.html", { ...scope, sessionId: randomUUID(), runId: randomUUID() });
  const previousAttempt = await write("slides/retry.html", { ...scope, attempt: 2 });
  const source = await write("slides/source.html");
  const edited = await write(source.path, scope, source.version);
  const reference = await write("resources/lesson.html", scope);
  const keep = await write("slides/keep.html", scope);
  const generated = await write("slides/generated.html", scope);
  const sources = [user, older, other, previousAttempt, edited, reference, keep, generated];
  for (const [i, file] of sources.entries()) {
    const response = await app.inject({
      method: "POST", url: "/execution/v1/tools",
      payload: { tool: "courseware.build", arguments: {
        title: "课程导学", outputPath: `courseware/lesson-${i}.html`, expectedVersion: null,
        theme: { mode: "dark", background: "#0F172A", surface: "#1E293B", ink: "#F8FAFC", inkMuted: "#94A3B8", accent: "#38BDF8" },
        slides: [{ id: "cover", title: "课程导学", kind: "cover", path: file.path, version: file.version }],
        cleanFragments: file !== keep,
      } },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().result.ok, true, response.body);
    assert.equal(response.json().result.cleanedFragments, file === generated ? 1 : 0, file.path);
    if (file !== generated) assert.equal((await repository.read(alice, workspace.id, file.path)).version, file.version);
  }
  const links = await repository.sessionFiles(alice, workspace.id, scope.sessionId, { limit: 30 });
  assert.equal(links.items.find(item => item.path === older.path)?.lastVersion, older.version);
  assert.equal(links.items.some(item => item.path === generated.path), false);
  const files = await repository.list(alice, workspace.id, { limit: 30 });
  assert.equal(files.items.some(item => item.path === generated.path), false);
  assert.equal((await repository.get(alice, workspace.id)).usedBytes, files.items.reduce((sum, f) => sum + f.sizeBytes, 0));
});

test("HTML courseware DSH runtime loop: loads inline skill, self-heals JS syntax error on ok=false, and compiles final .html", async t => {
  const { pg, db } = await serviceDatabase("workspace");
  t.after(() => pg.close());

  const blobs = new MemoryBlobs();
  const repository = new WorkspaceRepository(db, blobs);
  const workspace = await repository.ensure(alice);
  const build = coursewareBuilder(repository);

  const rawDef = await readFile("dsh-agent-catalog/definitions/html-courseware-agent.v1.json", "utf8");
  const agentDef = AgentDefinition.parse(JSON.parse(rawDef));
  const sessionId = randomUUID();
  const messageId = randomUUID();
  const runId = randomUUID();
  const leaseId = randomUUID();

  const scopeBase: Omit<WorkspaceAuthorization, "tool"> = {
    actor: alice,
    workspaceId: workspace.id,
    sessionId,
    runId,
    workerId: "worker-1",
    attempt: 1,
    leaseId,
    leaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
  };

  let latestSlideVersion = "";
  const requests: Array<Record<string, unknown>> = [];

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push(body);
    const turn = requests.length;

    let step: { text: string } | { tool: string; args: unknown };
    if (turn === 1) {
      step = { tool: "skill", args: { name: "interactive-courseware-kit" } };
    } else if (turn === 2) {
      step = {
        tool: "workspace_write",
        args: {
          path: "slides/01-lab.html",
          expectedVersion: null,
          content: `<div class="cw-slide-inner"><h1 class="cw-title">实验页</h1></div><script>const broken = {;</script>`,
        },
      };
    } else if (turn === 3) {
      step = {
        tool: "courseware_build",
        args: {
          title: "运行时自愈测试课件",
          theme: {
            mode: "dark",
            background: "#0F172A",
            surface: "#1E293B",
            ink: "#F8FAFC",
            inkMuted: "#94A3B8",
            accent: "#38BDF8",
          },
          slides: [
            { id: "lab", title: "实验页", kind: "simulation", path: "slides/01-lab.html", version: latestSlideVersion },
          ],
          outputPath: "courseware/self-healed.html",
          expectedVersion: null,
        },
      };
    } else if (turn === 4) {
      step = {
        tool: "workspace_write",
        args: {
          path: "slides/01-lab.html",
          expectedVersion: latestSlideVersion,
          content: `<div class="cw-slide-inner"><h1 class="cw-title">实验页</h1><div class="cw-stage-box"><canvas width="640" height="360"></canvas></div></div><script>const stage = Courseware.setupCanvas(slideRoot.querySelector("canvas")); stage.clear();</script>`,
        },
      };
    } else if (turn === 5) {
      step = {
        tool: "courseware_build",
        args: {
          title: "运行时自愈测试课件",
          theme: {
            mode: "dark",
            background: "#0F172A",
            surface: "#1E293B",
            ink: "#F8FAFC",
            inkMuted: "#94A3B8",
            accent: "#38BDF8",
          },
          slides: [
            { id: "lab", title: "实验页", kind: "simulation", path: "slides/01-lab.html", version: latestSlideVersion },
          ],
          outputPath: "courseware/self-healed.html",
          expectedVersion: null,
        },
      };
    } else {
      step = { text: "交互课件已通过静态校验并保存至 courseware/self-healed.html。" };
    }

    const encode = messagesEncoder();
    const write = res.write.bind(res);
    const end = res.end.bind(res);
    res.write = ((chunk: string) => write(encode(chunk))) as typeof res.write;
    res.end = ((chunk?: string) => end(chunk ? encode(chunk) : undefined)) as typeof res.end;
    res.writeHead(200, { "content-type": "text/event-stream" });

    const delta =
      "tool" in step
        ? {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_" + turn,
                type: "function",
                function: { name: step.tool, arguments: JSON.stringify(step.args) },
              },
            ],
          }
        : { role: "assistant", content: step.text };
    const finishReason = "tool" in step ? "tool_calls" : "stop";
    res.write("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] }) + "\n\n");
    res.write(
      "data: " +
        JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
          usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
        }) +
        "\n\n",
    );
    res.end("data: [DONE]\n\n");
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const modelUrl = "http://127.0.0.1:" + (server.address() as { port: number }).port;

  const execInput = ExecutionInput.parse({
    runId,
    capturedAt: new Date().toISOString(),
    definition: agentDef,
    context: {
      sessionId,
      messageId,
      binding: { workspaceId: workspace.id, agentDefinitionId: agentDef.id, agentDefinitionVersion: agentDef.version },
      truncated: false,
      messages: [{ id: messageId, sessionId, role: "user", content: "生成单页实验交互课件", createdAt: new Date().toISOString() }],
    },
  });

  const progressEvents: RunProgress[] = [];
  const buildResults: Array<boolean> = [];

  const finalReply = await runEngine(
    execInput,
    deepseekProvider("test-key", modelUrl),
    async (call: AgentToolCall): Promise<AgentToolResult> => {
      if (call.tool === "workspace.write") {
        const written = await repository.write(
          alice,
          workspace.id,
          call.arguments,
          undefined,
          scopeBase,
        );
        latestSlideVersion = written.version;
        return { tool: "workspace.write", result: written };
      }
      if (call.tool === "courseware.build") {
        const built = await build(
          call.arguments,
          { ...scopeBase, tool: "courseware.build" },
          async () => {},
          new AbortController().signal,
        );
        buildResults.push(built.ok);
        return { tool: "courseware.build", result: built };
      }
      throw new Error(`Unexpected tool call: ${call.tool}`);
    },
    AbortSignal.timeout(15_000),
    10,
    async () => {},
    async event => {
      progressEvents.push(event);
    },
  );

  assert.match(finalReply, /courseware\/self-healed\.html/);
  assert.deepEqual(buildResults, [false, true]);
  assert.ok(progressEvents.some(p => p.kind === "skill" && p.phase === "started" && p.name === "interactive-courseware-kit"));
  assert.ok(progressEvents.some(p => p.kind === "tool" && p.tool === "courseware.build"));
  assert.match(JSON.stringify(requests[3]), /SCRIPT_SYNTAX_ERROR/);

  const listed = await repository.list(alice, workspace.id, { limit: 10 });
  assert.deepEqual(
    listed.items.map(f => f.path),
    ["courseware/self-healed.html"],
  );
  assert.equal(listed.items[0]!.mediaType, HTML_COURSEWARE_MEDIA_TYPE);
});
