"""Run one PPTX production project and pause for human or image-tool input."""

import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from uuid import uuid4
from zipfile import BadZipFile

from lxml.etree import XMLSyntaxError
from PIL import Image

from merge_r28 import merge, package, single_slide, slides, verify_graph

WORK = Path(__file__).resolve().parent.parent
RUNS = WORK / "PPT模板规划" / "runs"
SKILLS = WORK / "skills"
GENERATOR = SKILLS / "ppt-image-generator" / "scripts" / "generate.py"
PLANNER = SKILLS / "ppt-template-planner" / "scripts" / "plan.py"
BUILDER = SKILLS / "ppt-prompt-builder" / "scripts" / "build.py"
INDEX = WORK / "PPT版式知识库" / "layout_index.json"
R28 = WORK / "ppt-rebuilder-king-test" / "work" / "compat-runtime"
PACKAGE = "PPT Rebuilder King-20261117-controller-r28"

sys.path.insert(0, str(GENERATOR.parent))
sys.path.insert(0, str(BUILDER.parent))
from inputs import file_hash, object_hash, read_json
from state import Project, now, render_png, write_file, write_json
import content_inputs
import content_outline
import content_cover
import content_prompts
import ppt_motion
from content_stage import (ACTIONS as CONTENT_ACTIONS, ContentStage, add_arguments as content_stage_arguments,
                           checked_files)


def r28_node_modules():
    configured = os.environ.get("PPT_R28_NODE_MODULES") or os.environ.get("CODEX_PRIMARY_RUNTIME_NODE_MODULES")
    if configured:
        return configured
    portable = WORK / "dependencies" / "r28" / "node_modules"
    if (portable / "setimmediate").is_dir():
        return str(portable)
    bundled = (Path(folder).parent / "node_modules" for folder in os.get_exec_path()
               if "OpenAI.CodexPrimaryRuntime." in folder)
    return next((str(path) for path in bundled if (path / "setimmediate").is_dir()), None)


def run_python(*arguments, at=WORK, accepted=(0,)):
    environment = {**os.environ, "PYTHONUTF8": "1"}
    if at == R28:
        configured = r28_node_modules()
        if configured:
            environment["NODE_PATH"] = os.pathsep.join(filter(None, (configured, environment.get("NODE_PATH"))))
    result = subprocess.run([sys.executable, "-B", *map(str, arguments)], cwd=at,
                            env=environment, capture_output=True, text=True, encoding="utf-8")
    if result.returncode not in accepted or not result.stdout.strip():
        raise ValueError(result.stderr.strip() or result.stdout.strip() or
                         f"{arguments[0]} 退出码 {result.returncode}")
    return json.loads(result.stdout)


def check_file(path, digest, label):
    if not path.is_file() or file_hash(path) != digest:
        raise ValueError(f"{label}已变更或丢失 {path}")
    return path


def optical_image(path):
    with Image.open(path) as image:
        kind = image.format
        image.verify()
    if kind not in {"PNG", "JPEG", "WEBP"}:
        raise ValueError("参考封面和成图应使用 PNG、JPEG 或 WebP")
    return kind.lower().replace("jpeg", "jpg")


class Workflow:
    def __init__(self, project, args):
        self.project = project
        self.args = args
        self.state_file = project.output("workflow_state.json")
        self.state = read_json(self.state_file) if self.state_file.exists() else {}
        if self.state and self.state.get("format") != "ppt-template-workflow/v1":
            raise ValueError("项目状态格式未知")

    def save(self):
        self.state["updated_at"] = now().isoformat()
        write_json(self.state_file, self.state)

    def result(self, stage, **data):
        info = {"stage": stage, **data}
        self.state["checkpoint"] = info
        self.save()
        return {"project": str(self.project.root), **info}

    def start(self):
        if self.state:
            raise ValueError("该项目已经建立，请用 advance 继续或另取项目名")
        source = self.args.reference.resolve(strict=True)
        kind = optical_image(source)
        data = source.read_bytes()
        local = f"inputs/reference.{kind}"
        digest = sha256(data).hexdigest()
        brief = read_json(self.args.brief) if self.args.brief else None
        if self.args.brief and not isinstance(brief, dict):
            raise ValueError("页型配额需要 JSON 对象")
        expected_files = {local, ".workflow.lock"}
        if brief is not None:
            expected_files.add("inputs/brief.json")
        existing_files = {p.relative_to(self.project.root).as_posix()
                          for p in self.project.root.rglob("*") if p.is_file()}
        if (existing_files - expected_files
                or (local in existing_files and file_hash(self.project.output(local)) != digest)
                or ("inputs/brief.json" in existing_files
                    and read_json(self.project.output("inputs/brief.json")) != brief)):
            raise ValueError("请选择尚未使用的项目名，现有项目文件已保留")
        write_file(self.project.output(local), data)
        self.state = {"format": "ppt-template-workflow/v1", "started_at": now().isoformat(),
                      "reference": {"path": local, "sha256": digest, "original_name": source.name},
                      "count": self.args.count or 6, "cover_revision": 1, "covers": [],
                      "cover_decisions": [], "page_reviews": [], "rebuilds": {}}
        self.state["animation_mode"] = getattr(self.args, "animation", ppt_motion.DEFAULT)
        self.state["animation_transition"] = getattr(self.args, "transition", ppt_motion.DEFAULT_TRANSITION)
        if brief is not None:
            write_json(self.project.output("inputs/brief.json"), brief)
            self.state["brief"] = "inputs/brief.json"
        self.save()
        return self.advance()

    def start_content(self):
        if self.state and (self.state.get("mode") != "content" or
                           self.project.output(content_inputs.MANIFEST).is_file()):
            raise ValueError("该项目已建立，请使用 import-content 或另取项目名")
        if not self.state and any(path.name != ".workflow.lock" for path in self.project.root.iterdir()):
            raise ValueError("请选择尚未使用的项目名，现有项目文件已保留")
        request = content_inputs.request(self.args)
        if not self.state:
            self.state = {"format": "ppt-template-workflow/v1", "mode": "content", "started_at": now().isoformat()}
            self.state["animation_mode"] = getattr(self.args, "animation", ppt_motion.DEFAULT)
            self.state["animation_transition"] = getattr(self.args, "transition", ppt_motion.DEFAULT_TRANSITION)
            self.result("awaiting_content_input", mode="content")
        content_inputs.register(self.project, request)
        return self.advance()

    def import_content(self):
        if self.state.get("mode") != "content":
            raise ValueError("该项目为模板生产项目。请用 start-content 创建内容项目")
        content_inputs.register(self.project, content_inputs.request(self.args))
        return self.advance_content(refresh=True)

    def advance_content(self, *, refresh=False):
        old = self.state.get("checkpoint", {})
        manifest = content_inputs.read_manifest(self.project)
        if manifest is None:
            return self.result("awaiting_content_input", mode="content", reason="等待登记内容输入")
        if refresh or manifest["input_status"] == "pending" or "outputs" not in old:
            inputs = content_inputs.process(self.project)
        else:
            inputs = {key: old[key] for key in content_outline.INPUT_CHECKPOINT_KEYS if key in old}
        current = ContentStage(self, inputs).advance()
        if current["stage"] == "awaiting_image_generation" and self.args.action != "build-prompts":
            return self.advance_content_images(current)
        return current

    def advance_content_images(self, current):
        from confirmation import pilot_preview
        from inputs import resolve_inputs
        from modes import settings

        args = self.args
        action = args.action
        cover = self.state["approved_cover"]["fingerprint"]
        details = {key: value for key, value in current.items() if key not in {"project", "stage", "reason"}}
        pilot = self.state.get("page_pilot")
        if pilot and pilot["cover_fingerprint"] != cover:
            pilot = None
        if action == "generate-pages":
            plan, rows, _, _, _ = resolve_inputs(self.project.root, settings(self.project))
            requested = set(args.page)
            inner = [page["page_id"] for page in plan if rows[page["page_id"]]["status"] == "ready"]
            if requested - set(inner):
                raise ValueError("试生成仅接受当前正式内页编号")
            if not pilot:
                if len(requested) != min(3, len(inner)):
                    raise ValueError("首次请指定三张代表性内页，内页不足三张时请指定全部")
                pilot = {"pages": [page for page in inner if page in requested], "cover_fingerprint": cover}
                self.state["page_pilot"] = pilot
                self.save()
            elif not pilot.get("approved") and requested and requested != set(pilot["pages"]):
                raise ValueError("首批尚未确认，仅能继续当前试生成页")
        if not pilot:
            if action in {"approve-pilot", "approve-pages", "regenerate"}:
                raise ValueError("当前内容项目还没有首批生成记录")
            return current
        extra = {}
        if action == "approve-pilot":
            if not args.user_confirmed:
                raise ValueError("必须由用户实际确认当前首批预览")
            with self.project.lock():
                sample = pilot_preview(self.project, pilot["pages"])
            if sample["status"] != "ready" or sample["fingerprint"] != args.fingerprint:
                raise ValueError("首批页面未就绪或预览版本已变化")
            if not pilot.get("approved"):
                pilot["approved"] = {"fingerprint": args.fingerprint, "at": now().isoformat(),
                                     "pages": [row["page_id"] for row in sample["pages"]]}
                self.save()
                extra["jobs"] = self.content_dispatch([], args)
        if action == "regenerate":
            if not args.feedback.strip():
                raise ValueError("需要记录指定页的设计反馈")
            preview = self.preview() if pilot.get("approved") else pilot_preview(self.project, pilot["pages"])
            if preview.get("fingerprint") != args.fingerprint:
                raise ValueError("请使用当前预览指纹指定页面")
            allowed = {row["page_id"] for row in preview["pages"]}
            if set(args.page) - allowed:
                raise ValueError("所选页面不在当前预览中。封面修改使用 reject-cover")
            if current["cover_page_id"] in args.page:
                raise ValueError("封面修改使用当前封面确认指纹及 reject-cover")
            self.state.pop("approval_b", None)
            self.state.setdefault("page_reviews", []).append(
                {"decision": "regenerate", "pages": args.page, "fingerprint": args.fingerprint,
                 "feedback": args.feedback, "at": now().isoformat()})
            self.save()
            extra["jobs"] = self.content_dispatch(args.page, args, regenerate=True)
        if action == "generate-pages":
            selection = args.page if pilot.get("approved") else [current["cover_page_id"], *pilot["pages"]]
            extra["jobs"] = self.content_dispatch(selection, args)
        if not pilot.get("approved"):
            if action == "approve-pages":
                raise ValueError("首批确认与整套确认 B 是两个关口")
            with self.project.lock():
                sample = pilot_preview(self.project, pilot["pages"])
            status = "awaiting_pilot_approval" if sample["status"] == "ready" else "awaiting_image_generation"
            return self.result(status, **details, **extra, pilot=sample)
        preview = self.preview()
        if action == "approve-pages":
            if not args.user_confirmed:
                raise ValueError("必须由用户实际确认当前整套预览")
            approval = self.generate("confirm", "--fingerprint", args.fingerprint, "--user-confirmed")
            if self.state.get("approval_b") != args.fingerprint:
                self.state.setdefault("page_reviews", []).append(
                    {"decision": "approved", "fingerprint": args.fingerprint, "at": now().isoformat()})
                self.state["approval_b"] = args.fingerprint
            return self.result("awaiting_r28_conversion", **details, approval_b=approval["manifest"],
                               page_fingerprint=args.fingerprint)
        if preview.get("confirmed") and preview["fingerprint"] == self.state.get("approval_b"):
            return self.content_conversion(details, preview["fingerprint"])
        self.state.pop("approval_b", None)
        status = "awaiting_page_approval" if preview["status"] == "ready" else "awaiting_image_generation"
        return self.result(status, **details, **extra, page_preview=preview)

    def content_conversion(self, details, signature):
        """Keep the pilot separate from full publication and bind both to approval B."""
        action = self.args.action
        common = {**details, "page_fingerprint": signature,
                  "approval_b": str(self.project.output("approved_images.json"))}
        current = self.state.get("content_rebuilds", {}).get(signature)
        if action not in {"r28-start", "r28-submit", "approve-r28-pilot", "r28-publish"} and not current:
            return self.result("awaiting_r28_conversion", **common)
        approval = self.approved_pages()
        pages = {page["page_id"]: page for page in approval["pages"]}
        from content_r28 import assert_content_binding
        assert_content_binding(self.project, common, list(pages.values()))
        if action == "r28-start":
            chosen = set(self.args.page)
            if not chosen or chosen - pages.keys() or len(chosen) > 3:
                raise ValueError("首次转换请指定一到三张已确认页面")
            pilot = [key for key in pages if key in chosen]
            if current and current["pilot"] != pilot:
                raise ValueError("当前确认版本已登记另一组试转换页面")
            if not current:
                current = {"pilot": pilot, "pages": {}}
                self.state.setdefault("content_rebuilds", {})[signature] = current
                self.save()
        if not current:
            raise ValueError("请先登记 R28 试转换页面")
        if action == "r28-publish" and not current.get("pilot_approval"):
            raise ValueError("试转换尚未确认")
        made = current["pages"]
        if action == "r28-submit":
            from content_r28 import convert

            page_id = self.args.page
            if page_id not in (pages if current.get("pilot_approval") else current["pilot"]):
                raise ValueError("该页不在当前允许转换的范围")
            if configured := r28_node_modules():
                os.environ["NODE_PATH"] = os.pathsep.join(filter(None, (configured, os.environ.get("NODE_PATH"))))
            try:
                measurement = read_json(self.args.submission)
                receipt = convert(self.project, common, pages[page_id],
                                  measurement, R28, PACKAGE)
            except (ValueError, OSError, RuntimeError, KeyError) as error:
                current.setdefault("failures", {})[page_id] = {"at": now().isoformat(), "reason": str(error)}
                self.save()
                raise
            made[page_id] = receipt
            current.get("failures", {}).pop(page_id, None)
            self.save()
        for key, receipt in made.items():
            if key not in pages or receipt["image_sha256"] != pages[key]["image_sha256"]:
                raise ValueError(f"{key} 转换回执与确认 B 不匹配")
            check_file(self.project.output(receipt["pptx"]), receipt["sha256"], f"{key} 已登记单页")
            recorded = self.project.output(receipt["receipt"])
            if not recorded.is_file():
                write_json(recorded, receipt)
            elif read_json(recorded) != receipt:
                raise ValueError(f"{key} 转换回执与工作流登记不符")
        pilot = current["pilot"]
        finished = [key for key in pages if key in made]
        if all(key in made for key in pilot):
            pilot_signature = object_hash([signature, [made[key]["sha256"] for key in pilot]])
            if current.get("pilot_approval", {}).get("fingerprint") != pilot_signature:
                current.pop("pilot_approval", None)
            folder = f"rebuild/{signature[:16]}/pilot-{pilot_signature[:16]}"
            deck = self.project.output(f"{folder}/apple-report-r28-pilot.pptx")
            manifest = self.project.output(f"{folder}/pilot_index.json")
            if not manifest.is_file():
                merge([self.project.output(made[key]["pptx"]) for key in pilot], deck)
                write_json(manifest, {"review_fingerprint": signature, "pilot_fingerprint": pilot_signature,
                                      "page_ids": pilot, "sha256": file_hash(deck),
                                      "pptx": str(deck), "pages": [made[key] for key in pilot]})
            check_file(deck, read_json(manifest)["sha256"], "三页试转换 PPTX")
            common.update(pilot_pptx=str(deck), pilot_index=str(manifest), pilot_fingerprint=pilot_signature)
            if action == "approve-r28-pilot":
                if not self.args.user_confirmed or self.args.fingerprint != pilot_signature:
                    raise ValueError("需要用户确认当前试转换文件和指纹")
                current["pilot_approval"] = {"fingerprint": pilot_signature, "at": now().isoformat()}
                self.save()
            if not current.get("pilot_approval"):
                return self.result("awaiting_r28_pilot_approval", **common, completed=finished)
        if action == "r28-publish":
            if not current.get("pilot_approval") or finished != list(pages):
                raise ValueError("试转换尚未确认或仍有缺页")
            if self.args.validation is None:
                folder = f"rebuild/{signature[:16]}/review"
                input_hashes = [made[key]["sha256"] for key in pages]
                review = self.project.output(f"{folder}/{object_hash(input_hashes)[:16]}.pptx")
                if not review.is_file():
                    merge([self.project.output(made[key]["pptx"]) for key in pages], review)
                return self.result("awaiting_r28_conversion", **common, completed=finished,
                                   review_pptx=str(review), review_sha256=file_hash(review))
            verification = read_json(self.args.validation)
            expected = {key: made[key]["sha256"] for key in pages}
            if (verification.get("page_hashes") != expected or verification.get("visual_review") != "passed"
                    or verification.get("blocking_issues") != [] or
                    len(verification.get("rendered_pages", [])) != len(pages)):
                raise ValueError("需要与当前单页哈希匹配的渲染复核及兼容性记录")
            for path in verification["rendered_pages"]:
                optical_image(self.project.output(path))
            if not verification.get("compatibility"):
                raise ValueError("需要记录实际渲染软件及未验证的兼容性范围")
            return self.publish(approval, [self.project.output(made[key]["pptx"]) for key in pages],
                                made, content_checkpoint=common, validation=verification)
        delivery = self.project.output(f"output/{signature[:16]}/delivery_index.json")
        if delivery.is_file() and finished == list(pages) and current.get("pilot_approval"):
            prior = read_json(delivery)
            if (prior.get("review_fingerprint") == signature
                    and [row["sha256"] for row in prior["pages"]] == [made[key]["sha256"] for key in pages]):
                deck = check_file(self.project.output(f"output/{signature[:16]}/content.pptx"), prior["sha256"], "成品 PPTX")
                return self.complete_delivery(deck, delivery, prior, approval, common)
        return self.result("awaiting_r28_conversion", **common, completed=finished, conversion_pilot=pilot,
                           conversion_failures=current.get("failures", {}))

    def content_dispatch(self, pages, args, *, regenerate=False):
        options = [item for key in ("mode", "capabilities") if (value := getattr(args, key, None))
                   for item in ("--" + key, value)]
        if getattr(args, "allow_paid_api", False):
            options.append("--allow-paid-api")
        if regenerate:
            options.extend(["--regenerate", "--regeneration-request", object_hash([args.fingerprint, args.page,
                            args.feedback]), "--feedback", args.feedback])
        for page in pages:
            options.extend(["--page", page])
        return self.generate("run", *options, accepted=(0, 2))

    def content_action(self):
        checkpoint = self.state.get("checkpoint", {})
        summary = {key: checkpoint[key] for key in content_outline.INPUT_CHECKPOINT_KEYS if key in checkpoint}
        stage = ContentStage(self, summary)
        return getattr(stage, CONTENT_ACTIONS[self.args.action])()

    def build_content_prompts(self):
        current = self.advance_content()
        if current["stage"] not in content_prompts.READY_STAGES:
            raise ValueError(f"第六阶段输入尚未就绪，当前状态 {current['stage']}。{current.get('reason', '')}")
        args = self.args
        options = [item for key in ("page", "use_layout_image", "layout_reference", "no_layout_image")
                   for value in getattr(args, key) for item in ("--" + key.replace("_", "-"), value)]
        receipt = run_python(BUILDER, "--content", "--project", self.project.root, *options)
        self.state["prompt_build"] = receipt
        blocked = bool(receipt["diagnostics"]["blockers"])
        details = {key: value for key, value in current.items()
                   if key not in {"project", "stage", "prompt_build", "prompt_build_issue", "reason"}}
        return self.result("blocked_prompt_building" if blocked else "awaiting_image_generation", **details,
                           reason="逐页提示词存在待处理的页面" if blocked else "提示词及素材任务已就绪，等待批量生图",
                           prompt_build=receipt)

    def content_layout(self, manifest, outline_record, content, prior, *, publish):
        sys.path.insert(0, str(PLANNER.parent))
        import content_plan
        from plan import LayoutLibrary, input_assets, workspace_path, write_plan

        library = LayoutLibrary(INDEX)
        revision = content_plan.engine_version()
        inputs = {"index_sha256": file_hash(INDEX), "content_version": content["version"],
                  "content_fingerprint": content["fingerprint"], "content_files": content["files"],
                  "outline": {"version": outline_record["version"], "fingerprint": outline_record["fingerprint"],
                              "json": outline_record["files"]["json"]},
                  "asset_index": manifest["outputs"]["assets"],
                  "input_manifest": {"path": content_inputs.MANIFEST,
                                     "sha256": file_hash(self.project.output(content_inputs.MANIFEST))},
                  "style_inputs": {}}
        basis = object_hash([revision, inputs])
        previous = None
        if prior and checked_files(self.project, prior["archive"]):
            previous = read_json(self.project.output(prior["archive"]["json"]["path"]))
            if (prior["basis"] == basis and checked_files(self.project, prior["files"])
                    and all(content_plan.spec_current(library, page) for page in previous["pages"])):
                return prior
        if not publish:
            return None

        def load(item, label):
            return read_json(check_file(self.project.output(item["path"]), item["sha256"], label))

        files = content["files"]
        dataset = load(files["json"], "逐页内容")
        approved = load(outline_record["files"]["json"], "已确认大纲")
        outline_info = dataset["outline"]
        if (dataset["fingerprint"] != content["fingerprint"] or dataset["version"] != content["version"]
                or outline_info["version"] != outline_record["version"]
                or outline_info["fingerprint"] != outline_record["fingerprint"]
                or outline_info["approval"] != outline_record["approval"]
                or [(page["page_id"], page["order"]) for page in approved["pages"]] !=
                [(page["page_id"], page["order"]) for page in dataset["pages"]]):
            raise ValueError("逐页内容与当前确认大纲的版本、页号或顺序不一致")
        cover, style, preferences = input_assets(None, None)
        ratio = cover["width_px"] / cover["height_px"] if cover else 16 / 9
        context = {"cover": cover, "style": style, "canvas_ratio": ratio, "project": workspace_path(self.project.root)}
        plan = content_plan.build_plan(
            library, self.project, dataset, load(files["assets"], "素材使用计划"),
            load(files["validation"], "逐页内容校验"), load(inputs["asset_index"], "素材索引"),
            manifest, inputs, context, preferences, previous, revision)
        version = prior["version"] + 1 if prior else 1
        signature = object_hash([basis, plan["pages"]])
        if prior and signature == prior["fingerprint"]:
            plan = previous or plan
            version = prior["version"]
        plan.update(version=version, fingerprint=signature)
        relative = f"layout/versions/v{version:03d}-{signature[:12]}"
        archive_dir = self.project.output(relative)
        write_plan(archive_dir, library, plan)
        write_plan(self.project.root, library, plan)

        def receipt(directory):
            return {key: {"path": path.relative_to(self.project.root).as_posix(), "sha256": file_hash(path)}
                    for key, path in (("json", directory / "template_plan.json"),
                                      ("markdown", directory / "template_plan.md"))}

        return {"version": version, "fingerprint": signature, "basis": basis, "files": receipt(self.project.root),
                "archive": receipt(archive_dir), "content_version": content["version"], "page_count": plan["page_count"],
                "gap_page_ids": [page["page_id"] for page in plan["library_gaps"]],
                "checks": {key: plan["selection_checks"][key] for key in
                           ("reused_page_ids", "rematched_page_ids", "retained_after_check_page_ids", "reordered_page_ids")}}

    def cover_dir(self):
        return self.project.output(f"covers/v{self.state['cover_revision']:03}")

    def current_cover(self):
        return next((entry for entry in self.state["covers"]
                     if entry["revision"] == self.state["cover_revision"]), None)

    def cover_returns(self):
        directory = self.cover_dir()
        raw = self.project.output(directory / "received")
        if raw.is_file():
            return [raw]
        return [self.project.output(path) for path in sorted(directory.glob("original-*")) if path.is_file()]

    def cover_task(self, reference, *, begin=False, content=None, report=None):
        report = report or self.result
        revision = self.state["cover_revision"]
        feedback = content["design_feedback"] if content else (
            self.state["cover_decisions"][-1]["feedback"] if revision > 1 else "")
        note = (
            "设计一张原创 PPT 模板封面，输出单张 16:9 横版完整幻灯片，占满画布。"
            "参考附件的色彩关系、字体气质、留白、插画或照片的处理。"
            "用新的画面主体、构图和示例文字，移除原品牌、标志与水印。"
            "示例文字尽量短，留足可编辑文字的空间，重要内容避开边缘。"
            "保留可延续到目录、章节和内容页的视觉语言。"
        )
        if feedback:
            note += f"\n\n用户对上版的修改意见\n{feedback}"
        if content:
            note = content_cover.prompt(content, feedback)
        prompt = self.cover_dir() / "prompt.md"
        raw = self.cover_dir() / "received"
        task = {"revision": revision, "reference": str(reference) if reference else None,
                "prompt": str(prompt), "raw_path": str(raw)}
        if content:
            task_file = self.cover_dir() / "task.json"
            task.update(direction=content["direction"]["kind"], task_file=str(task_file),
                        tool_mode="agent_native", expected_images=1)
            if begin and self.state.get("cover_requested_revision") != revision:
                write_json(task_file, {**content, "revision": revision, "cover_input_fingerprint": content_cover.signature(content)})
                write_file(prompt, (note + "\n").encode("utf-8"))
        else:
            write_file(prompt, (note + "\n").encode("utf-8"))
        images = self.cover_returns()
        if images:
            return report("cover_ready_to_record", **task, images=[str(path) for path in images])
        if self.state.get("cover_requested_revision") == revision:
            return report("awaiting_cover_image", **task)
        if begin:
            self.state["cover_requested_revision"] = revision
            pending = report("awaiting_cover_image", **task)
            return {**pending, "stage": "invoke_cover_image"}
        return report("awaiting_cover_generation" if content else "generate_cover", **task)

    def check_cover_revision(self):
        if self.args.revision != self.state["cover_revision"]:
            raise ValueError("原创封面任务已更新，请使用当前版本")

    def begin_cover(self):
        self.check_cover_revision()
        if self.current_cover():
            raise ValueError("当前封面候选已登记，请查看当前状态")
        reference = self.state["reference"]
        path = check_file(self.project.output(reference["path"]), reference["sha256"], "参考封面")
        return self.cover_task(path, begin=True)

    def retry_cover(self):
        self.check_cover_revision()
        if self.current_cover():
            raise ValueError("当前封面候选已登记，请用 reject-cover 提交重生意见")
        revision = self.state["cover_revision"]
        if self.state.get("cover_requested_revision") != revision and not self.cover_returns():
            raise ValueError("当前版本尚未开始生图，请使用 begin-cover")
        self.state["cover_decisions"].append({"revision": revision, "decision": "retried",
                                               "feedback": self.args.feedback, "at": now().isoformat()})
        self.state["cover_revision"] += 1
        self.save()

    def record_cover(self, content=None):
        self.check_cover_revision()
        candidate = self.current_cover()
        if candidate:
            if self.args.image is not None and file_hash(self.args.image) != candidate["source_sha256"]:
                raise ValueError("当前封面候选已登记，请先确认或请求重生")
            return
        source = self.args.image
        if source is None:
            images = self.cover_returns()
            if len(images) != 1:
                raise ValueError("无法唯一确定封面原图，请恢复本次回图或用 --image 指定已有原图")
            source = images[0]
        source = source.resolve(strict=True)
        kind = optical_image(source)
        source_data = source.read_bytes()
        digest = sha256(source_data).hexdigest()
        original = self.cover_dir() / f"original-{digest[:16]}.{kind}"
        if original.is_file():
            check_file(original, digest, "已保存的封面原图")
        elif content and source == self.cover_dir() / "received":
            source.replace(original)
        else:
            write_file(original, source_data)
        data, _, _ = render_png(original, 1920, 1080, 1280, 720, crop=self.args.crop)
        if content:
            data, placements = content_cover.composite(self.project, self.cover_dir(), data, content)
        image = self.cover_dir() / "candidate.png"
        write_file(image, data)
        candidate = {"revision": self.args.revision, "path": image.relative_to(self.project.root).as_posix(),
                     "sha256": sha256(data).hexdigest(), "source_sha256": digest,
                     "cropped": self.args.crop}
        if content:
            candidate.update(original_path=original.relative_to(self.project.root).as_posix(),
                             cover_input_fingerprint=content_cover.signature(content),
                             page_id=content["page_id"], mode=content["direction"]["kind"],
                             tool=self.args.tool or "unspecified", model=self.args.model,
                             design_fingerprint=content_cover.design_signature(content),
                             asset_placement={"path": f"covers/v{self.args.revision:03}/asset-placement.json",
                                              "sha256": file_hash(self.cover_dir() / "asset-placement.json")} if placements else None)
            if placements:
                base = self.cover_dir() / "design-base.png"
                candidate["design_base"] = {"path": base.relative_to(self.project.root).as_posix(),
                                            "sha256": file_hash(base)}
            candidate["fingerprint"] = object_hash(candidate)
        else:
            candidate["fingerprint"] = object_hash([self.state["reference"]["sha256"], candidate])
        self.state["covers"].append(candidate)
        self.save()

    def review_cover(self, *, content=False):
        candidate = self.current_cover()
        if not candidate or candidate["fingerprint"] != self.args.fingerprint:
            raise ValueError("封面候选已变更，请确认当前指纹")
        check_file(self.project.output(candidate["path"]), candidate["sha256"], "封面候选")
        approved = self.state.get("approved_cover")
        if approved and not (content and self.args.action == "reject-cover"):
            if self.args.action == "approve-cover" and approved == candidate:
                return
            raise ValueError("这个项目的封面已经确认，请使用新项目切换封面")
        accepted = self.args.action == "approve-cover"
        decision = {"revision": candidate["revision"], "fingerprint": candidate["fingerprint"],
                    "decision": "approved" if accepted else "rejected",
                    "feedback": getattr(self.args, "feedback", ""), "at": now().isoformat()}
        if content:
            decision.update(sha256=candidate["sha256"],
                            by="test_fixture" if getattr(self.args, "test_confirmation", False) else "user")
        self.state["cover_decisions"].append(decision)
        if accepted:
            self.state["approved_cover"] = candidate
        elif content:
            content_cover.invalidate(self.state, "封面被用户要求重做", advance_revision=True)
            return
        else:
            self.state["cover_revision"] += 1
        self.save()

    def record_style(self, content=None):
        cover = self.state.get("approved_cover")
        if not cover or cover["fingerprint"] != self.args.cover_fingerprint:
            raise ValueError("请先确认封面 A，并使用本次封面指纹登记风格")
        check_file(self.project.output(cover["path"]), cover["sha256"], "已确认封面")
        if self.state.get("approval_b") or self.state.get("regeneration"):
            raise ValueError("当前项目已有整套确认或正在重生，请使用新项目调整全局风格")
        style = content_cover.style_draft(self.project, self.state, cover, self.args) if content else read_json(self.args.style)
        if not isinstance(style, dict) or style.get("preview_only"):
            raise ValueError("需要正式风格 JSON")
        for key in ("style_prompt", "negative_prompt"):
            lines = style.get(key)
            if isinstance(lines, str):
                lines = [lines]
            if not isinstance(lines, list) or not lines or any(
                    not isinstance(line, str) or not line.strip() for line in lines):
                raise ValueError(f"全局视觉风格缺少有效字段 {key}")
        if content:
            style = content_cover.bind_style(cover, style)
        else:
            style["style_version"] = style.get("style_version") or f"cover-{cover['sha256'][:12]}"
        style["source_cover_sha256"] = cover["sha256"]
        path = self.project.output(f"inputs/visual-style-{object_hash(style)[:16]}.json")
        write_json(path, style)
        receipt = {"path": path.relative_to(self.project.root).as_posix(), "sha256": file_hash(path)}
        if content:
            receipt.update(cover_fingerprint=cover["fingerprint"], cover_sha256=cover["sha256"],
                           style_version=style["style_version"], design_fingerprint=cover["design_fingerprint"])
            history = self.state.setdefault("style_history", [])
            if not history or history[-1] != receipt:
                history.append(receipt)
        self.state["style"] = receipt
        if not content:
            self.save()

    def generate(self, *arguments, accepted=(0,)):
        return run_python(GENERATOR, "--project", self.project.root, *arguments, accepted=accepted)

    def plan(self, cover, style):
        plan_path = self.project.output("template_plan.json")
        prompts = self.project.output("prompts/prompt_index.json")
        selection = ["--count", self.state["count"]]
        if "brief" in self.state:
            selection = ["--brief", self.project.output(self.state["brief"])]
        signature = object_hash([file_hash(INDEX), file_hash(cover), file_hash(style),
                                 file_hash(selection[1]) if "brief" in self.state else selection[1]])
        products = self.state.get("plan", {})
        if (products.get("basis") != signature or not plan_path.is_file() or not prompts.is_file()
                or products.get("sha256") != file_hash(plan_path) or products.get("prompts_sha256") != file_hash(prompts)):
            run_python(PLANNER, "plan", "--cover", cover, "--style", style, "--index", INDEX,
                       "--output", self.project.root, *selection)
            run_python(BUILDER, "--plan", plan_path, "--project", self.project.root)
            self.state["plan"] = {"basis": signature, "sha256": file_hash(plan_path),
                                  "prompts_sha256": file_hash(prompts)}
            self.save()
        return read_json(plan_path), read_json(prompts)

    def preview(self):
        return self.generate("preview")

    def review_pages(self):
        if not self.state.get("approved_cover") or not self.state.get("style") or not self.state.get("plan"):
            raise ValueError("当前项目尚未通过封面确认与页面生成阶段")
        if self.state.get("regeneration"):
            raise ValueError("指定页面重生仍在进行，请先恢复当前重生任务")
        manifest = self.generate("confirm", "--fingerprint", self.args.fingerprint)
        if self.state.get("approval_b") != self.args.fingerprint:
            self.state["page_reviews"].append({"decision": "approved", "fingerprint": self.args.fingerprint,
                                               "at": now().isoformat()})
            self.state["approval_b"] = manifest["review_fingerprint"]
            self.save()

    def request_regeneration(self):
        pages = sorted(set(self.args.page))
        existing = self.state.get("regeneration")
        if existing and existing["fingerprint"] == self.args.fingerprint and existing["pages"] == pages:
            return
        preview = self.preview()
        if preview.get("fingerprint") != self.args.fingerprint:
            raise ValueError("整套页面总览已更新，请使用最新指纹请求重生")
        allowed = {page["page_id"]: page["final_image_version"] for page in preview["pages"]}
        invalid = sorted(set(pages) - allowed.keys())
        if invalid:
            raise ValueError("当前总览没有这些页号 " + "、".join(invalid))
        entry = {"id": uuid4().hex, "fingerprint": self.args.fingerprint, "pages": pages,
                 "baseline": {key: allowed[key] for key in pages},
                 "feedback": self.args.feedback, "at": now().isoformat()}
        if any(allowed[page] == "source" for page in pages):
            cover = self.state.pop("approved_cover")
            self.state["cover_decisions"].append({"revision": cover["revision"], "fingerprint": cover["fingerprint"],
                                                   "decision": "reopened_from_pages", "feedback": self.args.feedback,
                                                   "at": entry["at"]})
            self.state["cover_revision"] += 1
            self.state.pop("style", None)
            self.state.pop("plan", None)
            self.state.pop("regeneration", None)
            self.state["page_reviews"].append({"decision": "reopen_cover", **entry})
        else:
            self.state["regeneration"] = entry
            self.state["page_reviews"].append({"decision": "regenerate", **entry})
        self.state.pop("approval_b", None)
        self.save()

    def dispatch(self, page_ids, regeneration=None):
        options = []
        for key, flag in (("mode", "--mode"), ("capabilities", "--capabilities")):
            if value := getattr(self.args, key, None):
                options.extend([flag, value])
        if getattr(self.args, "allow_paid_api", False):
            options.append("--allow-paid-api")
        if regeneration:
            options.extend(["--regenerate", "--regeneration-request", regeneration["id"]])
        for page_id in page_ids:
            options.extend(["--page", page_id])
        jobs = self.generate("run", *options, accepted=(0, 2))
        preview = self.preview()
        if regeneration and self.regeneration_finished(preview, regeneration):
            return self.show_review(preview)
        if not regeneration and preview["status"] == "ready":
            return self.show_review(preview)
        return self.result("generate_pages", jobs=jobs, missing=preview.get("missing", {}),
                           feedback=(regeneration or {}).get("feedback"))

    def regeneration_finished(self, preview, regeneration):
        if preview["status"] != "ready":
            return False
        versions = {page["page_id"]: page["final_image_version"] for page in preview["pages"]}
        if not all(isinstance(versions.get(key), int) and versions[key] > version
                   for key, version in regeneration["baseline"].items()):
            return False
        self.state.pop("regeneration")
        self.save()
        return True

    def show_review(self, preview):
        return self.result("awaiting_page_approval", fingerprint=preview["fingerprint"],
                           previews=[str(self.project.output(path)) for path in preview["previews"]],
                           page_ids=[page["page_id"] for page in preview["pages"]])

    def approved_pages(self):
        approval = self.generate("handoff")
        if approval["review_fingerprint"] != self.state.get("approval_b"):
            raise ValueError("本项目仍需要确认整套页面 B")
        return approval

    def r28_paths(self, approval, page):
        if not re.fullmatch(r"PAGE-\d+", page["page_id"]):
            raise ValueError("转换清单页号不合法")
        run = self.project.output(f"rebuild/{approval['review_fingerprint'][:16]}")
        return run / page["page_id"], run / f"{page['page_id']}-action.json"

    def r28_action(self, approval, page, submission=None):
        job, action_file = self.r28_paths(approval, page)
        source = check_file(self.project.output(page["final_image_path"]), page["image_sha256"], "已确认页图")
        options = ["--work", job, "--expected-package", PACKAGE, "--compact"]
        if submission:
            if not (job / "state.json").is_file():
                raise ValueError("请先运行 advance，读取该页当前 R28 动作")
            options.extend(["--input", submission.resolve(strict=True)])
        else:
            options.extend(["--file-actions", "--action-file", action_file])
            if not (job / "state.json").is_file():
                options.extend(["--source", source, "--sequential-layers", "--foreground-components", "--keyed-materials"])
        return run_python("-m", "newpath", *options, at=R28, accepted=(0, 2))

    def rebuild(self, approval):
        signature = approval["review_fingerprint"]
        made = self.state["rebuilds"].setdefault(signature, {})
        page_files = []
        for page in approval["pages"]:
            page_id = page["page_id"]
            job, action_file = self.r28_paths(approval, page)
            prior = made.get(page_id)
            if prior:
                page_files.append(check_file(self.project.output(prior["pptx"]), prior["sha256"], page_id + " PPTX"))
                continue
            submission = getattr(self.args, "submission", None)
            if submission and self.args.page != page_id:
                raise ValueError(f"当前 R28 作业为 {page_id}，请按该动作继续")
            action = self.r28_action(approval, page, submission)
            if submission:
                self.args.submission = None
                if action["kind"] == "invoke_once":
                    waiting = self.r28_action(approval, page)
                    if waiting["kind"] not in {"await_results", "registration_required"}:
                        raise ValueError("R28 已领取，等待状态校验失败，请恢复同一作业")
                    info = self.result("rebuild_page", page_id=page_id, job=str(job), action_file=str(action_file),
                                       page=page, r28_kind=waiting["kind"], completed=list(made))
                    return {**info, "r28_kind": "invoke_once", "invocation": action}
                write_json(action_file, {**action, "action_file": str(action_file)})
            if action.get("kind") == "error":
                if submission:
                    raise ValueError(action["message"])
                return self.result("rebuild_blocked", page_id=page_id, job=str(job), action_file=str(action_file),
                                   reason=action["message"], completed=list(made))
            if action.get("kind") != "done":
                return self.result("rebuild_page", page_id=page_id, job=str(job), action_file=str(action_file),
                                   page=page, r28_kind=action["kind"], completed=list(made))
            receipt = read_json(job / "receipt.json")
            source = read_json(job / "initialization.json")
            if source.get("byte_sha256") != page["image_sha256"] or receipt.get("kind") != "done":
                raise ValueError(f"{page_id} R28 回执与当前确认原图不匹配")
            pptx = Path(receipt["pptx"]).resolve()
            if not pptx.is_relative_to(job.resolve()):
                raise ValueError(f"{page_id} R28 成品路径位于作业目录之外")
            check_file(pptx, receipt["sha256"], page_id + " PPTX")
            counts = single_slide(pptx)[-1]
            made[page_id] = {"pptx": pptx.relative_to(self.project.root).as_posix(), "sha256": receipt["sha256"],
                             "image_sha256": page["image_sha256"], "editable_objects": counts,
                             "receipt": str(job / "receipt.json"), "warnings": receipt.get("warnings", []),
                             "skipped": receipt.get("skipped", []), "delivery_summary": receipt.get("delivery_summary")}
            page_files.append(pptx)
            self.save()
        if getattr(self.args, "submission", None):
            raise ValueError("该页 R28 作业已完成，请用 advance 查看成品")
        return self.publish(approval, page_files, made)

    def animation_delivery(self, deck, digest, approval, rows, mode, transition):
        if mode == "none" or (mode == "transition_only" and transition == "none"):
            return {"mode": "none"}
        pages = approval["pages"]
        expected = {page["page_id"]: page.get("content_ref") or {} for page in pages}
        content = {}
        static_assets = set()
        path = self.project.output("content/slide_content.json")
        if mode in {"simple", "standard"} and any(expected.values()):
            if path.is_file():
                document = read_json(path)
                content = {page["page_id"]: page for page in document["pages"]
                           if expected.get(page["page_id"], {}).get("fingerprint") == document["fingerprint"]}
            assets = self.project.output("inputs/asset_index.json")
            if assets.is_file():
                original_ids = {asset["asset_id"] for row in rows for asset in row.get("originals", [])}
                static_assets = {asset["asset_id"] for asset in read_json(assets)["assets"]
                                 if asset.get("role") == "logo" and asset["asset_id"] in original_ids}
        basis = [ppt_motion.VERSION, digest, mode, transition, approval["review_fingerprint"],
                 content, sorted(static_assets)]
        token = object_hash(basis)[:16]
        relative = deck.parent.relative_to(self.project.root) / "animations" / f"{mode}-{token}"
        output = self.project.output(relative / (deck.stem + "-animated.pptx"))
        manifest = self.project.output(relative / "animation_index.json")
        fields = {"mode": mode, "transition": transition, "basis": token, "source_sha256": digest,
                  "pptx": output.relative_to(self.project.root).as_posix(),
                  "index": manifest.relative_to(self.project.root).as_posix()}
        if manifest.is_file() and output.is_file():
            prior = read_json(manifest)
            if all(prior.get(key) == value for key, value in fields.items()):
                check_file(output, prior["sha256"], "动画版 PPTX")
                return {**fields, "sha256": prior["sha256"]}
        by_page = {row["page_id"]: row for row in rows}
        report = ppt_motion.animate(deck, output, pages, by_page, content, static_assets, mode, transition)
        motion = {**fields, "sha256": file_hash(output)}
        write_json(manifest, {**motion, "format": ppt_motion.VERSION, "engine": ppt_motion.ENGINE, "pages": report})
        return motion

    def delivery_fields(self, deck, index, receipt, animation):
        result = {"pptx": str(deck), "static_pptx": str(deck), "delivery_index": str(index),
                  "page_count": len(receipt["pages"]), "animation_mode": animation["mode"]}
        if animation["mode"] != "none":
            animated = str(self.project.output(animation["pptx"]))
            result.update(pptx=animated, animated_pptx=animated,
                          animation_index=str(self.project.output(animation["index"])))
        return result

    def complete_delivery(self, deck, index, receipt, approval, checkpoint=None):
        current = receipt.get("animation") or {}
        mode = current.get("mode") or self.state.get("animation_mode", ppt_motion.DEFAULT)
        transition = current.get("transition") or self.state.get("animation_transition", ppt_motion.DEFAULT_TRANSITION)
        animation = self.animation_delivery(deck, receipt["sha256"], approval, receipt["pages"], mode, transition)
        if animation != current:
            write_json(index, {**receipt, "animation": animation})
        return self.result("done", **(checkpoint or {}), **self.delivery_fields(deck, index, receipt, animation))

    def animate_delivery(self):
        approval = self.approved_pages()
        signature = approval["review_fingerprint"]
        index = self.project.output(f"output/{signature[:16]}/delivery_index.json")
        if not index.is_file():
            raise ValueError("请先完成当前已确认版本的 PPTX 交付")
        receipt = read_json(index)
        if (receipt["review_fingerprint"] != signature or
                [row["page_id"] for row in receipt["pages"]] != [page["page_id"] for page in approval["pages"]]):
            raise ValueError("当前页序与交付索引不符")
        deck = check_file(self.project.output(receipt["pptx"]), receipt["sha256"], "已交付 PPTX")
        current = receipt.get("animation") or {}
        mode = self.args.animation or current.get("mode") or self.state.get("animation_mode", ppt_motion.DEFAULT)
        transition = (self.args.transition or current.get("transition")
                      or self.state.get("animation_transition", ppt_motion.DEFAULT_TRANSITION))
        animation = self.animation_delivery(deck, receipt["sha256"], approval, receipt["pages"], mode, transition)
        if self.args.set_current and animation != current:
            write_json(index, {**receipt, "animation": animation})
        return {"project": str(self.project.root), "stage": "done",
                **self.delivery_fields(deck, index, receipt, animation)}

    def publish(self, approval, page_files, made, *, content_checkpoint=None, validation=None):
        signature = approval["review_fingerprint"]
        output_dir = f"output/{signature[:16]}"
        filename = "content.pptx" if content_checkpoint else "template.pptx"
        deck = self.project.output(f"{output_dir}/{filename}")
        index = self.project.output(f"{output_dir}/delivery_index.json")
        ordered = [{"page_id": page["page_id"], "image_version": page["final_image_version"],
                    **made[page["page_id"]]} for page in approval["pages"]]
        if index.is_file():
            prior = read_json(index)
            if (prior.get("review_fingerprint") == signature and prior.get("pages") == ordered
                    and prior.get("validation") == validation and deck.is_file()):
                check_file(deck, prior["sha256"], "成品 PPTX")
                return self.complete_delivery(deck, index, prior, approval, content_checkpoint)
        if content_checkpoint:
            reviewed = check_file(self.project.output(validation["reviewed_pptx"]), validation["merged_sha256"],
                                  "已渲染复核的成品")
            staged = self.project.output(f"rebuild/{signature[:16]}/review/{object_hash([row['sha256'] for row in ordered])[:16]}.pptx")
            if reviewed.resolve() != staged.resolve():
                raise ValueError("成品复核记录应来自工作流生成的合并预览")
            parts = package(reviewed)
            page_parts = slides(parts)[-1]
            if len(page_parts) != len(ordered) or len(set(page_parts)) != len(ordered):
                raise ValueError("合并 PPTX 的页面数量或顺序索引不符")
            verify_graph(parts, page_parts)
            for pptx, part in zip(page_files, page_parts, strict=True):
                saved, page, _, _ = single_slide(pptx)
                if saved[page] != parts[part]:
                    raise ValueError("合并 PPTX 与已登记单页的原生对象或顺序不符")
            write_file(deck, reviewed.read_bytes())
        else:
            merge(page_files, deck)
        delivery = {"format": "ppt-template-delivery/v1", "review_fingerprint": signature,
                    "cover_fingerprint": self.state["approved_cover"]["fingerprint"],
                    "page_count": len(ordered), "pptx": str(deck), "sha256": file_hash(deck),
                    "pages": ordered, "finished_at": now().isoformat(),
                    **({"mode": "content", "project": self.project.root.name,
                        "validation": validation} if content_checkpoint else {})}
        return self.complete_delivery(deck, index, delivery, approval, content_checkpoint)

    def advance(self):
        if self.state.get("mode") == "content":
            return self.advance_content()
        reference = self.state["reference"]
        reference_path = check_file(self.project.output(reference["path"]), reference["sha256"], "参考封面")
        cover = self.state.get("approved_cover")
        if not cover:
            candidate = self.current_cover()
            if not candidate:
                return self.cover_task(reference_path)
            image = check_file(self.project.output(candidate["path"]), candidate["sha256"], "原创封面候选")
            return self.result("awaiting_cover_approval", image=str(image), fingerprint=candidate["fingerprint"])
        cover_path = check_file(self.project.output(cover["path"]), cover["sha256"], "已确认封面")
        style = self.state.get("style")
        if not style:
            return self.result("extract_style", cover=str(cover_path), cover_fingerprint=cover["fingerprint"])
        style_path = check_file(self.project.output(style["path"]), style["sha256"], "风格规范")
        plan, prompts = self.plan(cover_path, style_path)
        blockers = {row["page_id"]: {"status": row["status"], "issues": row.get("issues", [])}
                    for row in prompts["pages"] if row["status"] not in {"ready", "reuse_cover"}}
        if blockers or sum(row["status"] == "reuse_cover" for row in prompts["pages"]) != 1:
            return self.result("blocked_plan", pages=blockers, gaps=plan["library_gaps"],
                               reason="整套规划需要一个复用封面和全部可提交内页")
        if not self.project.index_path.is_file():
            self.generate("init")
        preview = self.preview()
        regeneration = self.state.get("regeneration")
        if regeneration:
            if self.regeneration_finished(preview, regeneration):
                return self.show_review(preview)
            return self.dispatch(regeneration["pages"], regeneration)
        if preview["status"] == "incomplete":
            if self.state.pop("approval_b", None):
                self.save()
            return self.dispatch(list(preview["missing"]))
        if preview["status"] != "ready":
            return self.result("blocked_pages", preview=preview)
        if preview["fingerprint"] != self.state.get("approval_b") or not preview.get("confirmed"):
            if self.state.pop("approval_b", None):
                self.save()
            return self.show_review(preview)
        return self.rebuild(self.approved_pages())


def generation_arguments(parser):
    parser.add_argument("--mode", choices=("auto", "agent_native", "manual", "api"))
    parser.add_argument("--capabilities", type=Path)
    parser.add_argument("--allow-paid-api", action="store_true")


def arguments():
    parser = argparse.ArgumentParser(description="PPTX 模板生产、内容细化与版式规划")
    parser.add_argument("--project", required=True, help="runs 目录下的项目名")
    commands = parser.add_subparsers(dest="action", required=True)
    action = commands.add_parser("start")
    action.add_argument("--reference", type=Path, required=True)
    size = action.add_mutually_exclusive_group()
    size.add_argument("--count", type=int)
    size.add_argument("--brief", type=Path)
    content_inputs.add_arguments(commands)
    for name in ("start", "start-content"):
        commands.choices[name].add_argument("--animation", choices=ppt_motion.MODES, default=ppt_motion.DEFAULT)
        commands.choices[name].add_argument("--transition", choices=ppt_motion.TRANSITION_MODES,
                                            default=ppt_motion.DEFAULT_TRANSITION)
    content_stage_arguments(commands)
    action = commands.add_parser("build-prompts")
    for name in ("page", "use-layout-image", "layout-reference", "no-layout-image"):
        action.add_argument("--" + name, action="append", default=[])
    commands.add_parser("status")
    generation_arguments(commands.add_parser("advance"))
    action = commands.add_parser("generate-pages")
    action.add_argument("--page", action="append", default=[])
    generation_arguments(action)
    action = commands.add_parser("approve-pilot")
    action.add_argument("--fingerprint", required=True)
    action.add_argument("--user-confirmed", action="store_true")
    generation_arguments(action)
    action = commands.add_parser("begin-cover")
    action.add_argument("--revision", type=int, required=True)
    action = commands.add_parser("retry-cover")
    action.add_argument("--revision", type=int, required=True)
    action.add_argument("--feedback", default="")
    action.add_argument("--unusable-return", action="store_true")
    action = commands.add_parser("record-cover")
    action.add_argument("--revision", type=int, required=True)
    action.add_argument("--image", type=Path)
    action.add_argument("--crop", action="store_true")
    action.add_argument("--tool")
    action.add_argument("--model")
    for name in ("approve-cover", "reject-cover", "approve-pages", "regenerate"):
        action = commands.add_parser(name)
        action.add_argument("--fingerprint", required=True)
        if name == "approve-cover":
            approval = action.add_mutually_exclusive_group()
            approval.add_argument("--user-confirmed", action="store_true")
            approval.add_argument("--test-confirmation", action="store_true")
        if name == "approve-pages":
            action.add_argument("--user-confirmed", action="store_true")
        if name in {"reject-cover", "regenerate"}:
            action.add_argument("--feedback", default="")
        if name == "reject-cover":
            action.add_argument("--keep-design", action="store_true", help="内容模式仅修正文字或局部呈现，延续设计要求")
        if name == "regenerate":
            action.add_argument("--page", action="append", required=True)
            generation_arguments(action)
    action = commands.add_parser("record-style")
    action.add_argument("--cover-fingerprint", required=True)
    draft = action.add_mutually_exclusive_group(required=True)
    draft.add_argument("--style", type=Path)
    draft.add_argument("--reuse-style")
    action.add_argument("--adaptation", type=Path)
    generation_arguments(action)
    action = commands.add_parser("r28-submit")
    action.add_argument("--page", required=True)
    action.add_argument("--submission", type=Path, required=True)
    action = commands.add_parser("r28-start")
    action.add_argument("--page", action="append", required=True)
    action = commands.add_parser("approve-r28-pilot")
    action.add_argument("--fingerprint", required=True)
    action.add_argument("--user-confirmed", action="store_true")
    action = commands.add_parser("r28-publish")
    action.add_argument("--validation", type=Path)
    action = commands.add_parser("animate-delivery", help="为当前已交付 PPTX 另存动画版")
    action.add_argument("--animation", choices=ppt_motion.MODES)
    action.add_argument("--transition", choices=ppt_motion.TRANSITION_MODES)
    action.add_argument("--set-current", action="store_true", help="将此动画版登记为当前交付版本")
    args = parser.parse_args()
    if getattr(args, "count", None) is not None and args.count < 1:
        parser.error("--count 需要正整数")
    return args


def main():
    args = arguments()
    is_reserved = getattr(os.path, "isreserved", lambda name: Path(name).is_reserved())
    if not re.fullmatch(r"[\w-]{1,72}", args.project) or is_reserved(args.project):
        raise ValueError("项目名支持汉字、字母、数字、下划线或连字符")
    directory = RUNS / args.project
    if not directory.resolve().is_relative_to(RUNS.resolve()) or not RUNS.resolve().is_relative_to(WORK):
        raise ValueError("项目目录必须位于当前 Work 的 runs 内")
    if args.action in {"start", "start-content"}:
        directory.mkdir(parents=True, exist_ok=True)
    project = Project(directory)
    with project.lock(".workflow.lock"):
        workflow = Workflow(project, args)
        if args.action == "start":
            result = workflow.start()
        elif args.action == "start-content":
            result = workflow.start_content()
        else:
            if not workflow.state:
                raise ValueError("项目尚未启动，请先用 start 或 start-content")
            if args.action == "status":
                checkpoint = workflow.state.get("checkpoint", {})
                if (workflow.state.get("mode") == "content" or checkpoint.get("stage") == "done"
                        or checkpoint.get("r28_kind") == "invoke_once"):
                    result = workflow.advance()
                else:
                    result = {"project": str(project.root), **checkpoint}
            elif args.action == "import-content":
                result = workflow.import_content()
            elif args.action == "animate-delivery":
                result = workflow.animate_delivery()
            elif workflow.state.get("mode") == "content":
                if args.action == "build-prompts":
                    result = workflow.build_content_prompts()
                elif args.action in CONTENT_ACTIONS:
                    result = workflow.content_action()
                elif args.action in {"r28-start", "r28-submit", "approve-r28-pilot", "r28-publish"}:
                    workflow.approved_pages()
                    previous = workflow.state["checkpoint"]
                    try:
                        result = workflow.advance()
                    except (ValueError, OSError, KeyError, RuntimeError):
                        if previous.get("stage") in {"awaiting_r28_conversion", "awaiting_r28_pilot_approval", "done"}:
                            workflow.state["checkpoint"] = previous
                            workflow.save()
                        raise
                    if "approval_b" not in result:
                        raise ValueError("当前有效版本需要确认 B 后才能转换")
                elif args.action in {"advance", "generate-pages", "approve-pilot", "approve-pages", "regenerate"} or args.action in content_cover.OPERATIONS:
                    result = workflow.advance()
                    if args.action in {"generate-pages", "approve-pilot", "approve-pages", "regenerate"} and "prompt_build" not in result:
                        raise ValueError("第六阶段正式提示词尚未就绪")
                else:
                    raise ValueError("内容模式支持资料登记、大纲确认、逐页内容、素材和版式规划")
            elif args.action in CONTENT_ACTIONS or args.action == "build-prompts":
                raise ValueError(f"{args.action} 仅适用于内容模式")
            elif args.action == "begin-cover":
                result = workflow.begin_cover()
            else:
                actions = {"record-cover": workflow.record_cover, "retry-cover": workflow.retry_cover,
                           "approve-cover": workflow.review_cover,
                           "reject-cover": workflow.review_cover, "record-style": workflow.record_style,
                           "approve-pages": workflow.review_pages, "regenerate": workflow.request_regeneration}
                if args.action in actions:
                    actions[args.action]()
                if args.action == "r28-submit":
                    result = workflow.rebuild(workflow.approved_pages())
                else:
                    result = workflow.advance()
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    try:
        main()
    except (ValueError, OSError, KeyError, TypeError, RuntimeError, BadZipFile, XMLSyntaxError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(2)
