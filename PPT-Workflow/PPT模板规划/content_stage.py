"""Version and review outlines, then publish page content and layout plans."""

from collections import defaultdict
from pathlib import Path

import content_assets
import content_cover
import content_outline as outline
import slide_content as slides
from content_inputs import save_changed
from inputs import file_hash, object_hash, read_json
from state import now


def checked_files(project, records):
    return bool(records) and all(project.output(v["path"]).is_file()
                                 and file_hash(project.output(v["path"])) == v["sha256"] for v in records.values())


class ContentStage:
    def __init__(self, workflow, input_summary):
        self.workflow = workflow
        self.project = workflow.project
        self.args = workflow.args
        self.summary = input_summary
        self.manifest, self.documents, self.input_fingerprint = outline.load_inputs(self.project)
        self.scope = object_hash({"requirements": {key: value for key, value in self.manifest["requirements"].items()
                                                   if key != "visual_style"},
                                  "content": self.manifest["outputs"]["content"]["sha256"],
                                  "sources": self.manifest["outputs"]["sources"]["sha256"]})
        self.ledger = workflow.state.setdefault("content_review", {"outlines": [], "contents": [], "asset_policies": []})
        self.policies = self.ledger.setdefault("policies", {})

    def result(self, stage, reason, **fields):
        if getattr(self.args, "action", None) in content_cover.OPERATIONS and "cover_page_id" not in fields:
            raise ValueError(f"当前项目尚无可用的封面任务。{reason}")
        return self.workflow.result(stage, mode="content", reason=reason, input_fingerprint=self.input_fingerprint,
                                    **self.summary, **fields)

    @property
    def latest(self):
        return self.ledger["outlines"][-1] if self.ledger["outlines"] else None

    def archive_outline(self, data, action, feedback, before=None):
        version = len(self.ledger["outlines"]) + 1
        digest = object_hash(data)
        directory = f"outline/versions/v{version:03d}-{digest[:12]}"
        archive = outline.write_outline(self.project, data, directory)
        files = outline.write_outline(self.project, data)
        old = {p["page_id"]: p for p in (before or {}).get("pages", [])}
        new = {p["page_id"]: p for p in data["pages"]}
        modified = [key for key in new.keys() & old.keys() if
                    {k: v for k, v in new[key].items() if k != "order"} !=
                    {k: v for k, v in old[key].items() if k != "order"}]
        record = {"version": version, "scope": self.scope, "input_fingerprint": self.input_fingerprint,
                  "fingerprint": object_hash({"version": version, "digest": digest, "scope": self.scope}),
                  "created_at": now().isoformat(), "files": files, "archive": archive,
                  "change": {"action": action, "feedback": feedback, "added": sorted(new.keys() - old.keys()),
                             "deleted": sorted(old.keys() - new.keys()), "modified": sorted(modified),
                             "order": list(new)}}
        self.invalidate("发布了新大纲版本")
        self.ledger["outlines"].append(record)
        self.ledger["next_page_id"] = max(self.ledger.get("next_page_id", 1),
                                           max(int(key[1:]) for key in new) + 1)
        return record

    def migrate_outline(self):
        if self.latest:
            return
        checkpoint = self.workflow.state.get("checkpoint", {})
        files = checkpoint.get("outline", {})
        if (checkpoint.get("stage") == "awaiting_outline_confirmation" and
                checkpoint.get("input_fingerprint") == self.input_fingerprint and outline.publication_valid(self.project, files)):
            data = read_json(self.project.output(files["json"]["path"]))
            self.archive_outline(data, "stage_two_import", "接入既有待确认大纲")
            self.workflow.save()

    def invalidate(self, reason):
        if self.latest and self.latest.get("approval") and not self.latest.get("invalidated"):
            self.latest["invalidated"] = {"at": now().isoformat(), "reason": reason}

    def active(self):
        self.migrate_outline()
        record = self.latest
        if not record:
            return None
        archive = {key: record["archive"][key] for key in outline.OUTLINE_FILES}
        if (record["scope"] != self.scope or not outline.publication_valid(self.project, record["files"])
                or not checked_files(self.project, archive)):
            self.invalidate("第一阶段内容资料变化，或大纲文件未通过哈希校验")
            return None
        return record

    def outline_data(self, record):
        file = record["archive"]["json"]
        if checked_files(self.project, {"json": file}):
            return read_json(self.project.output(file["path"]))
        if record is self.latest and outline.publication_valid(self.project, record["files"]):
            return read_json(self.project.output(record["files"]["json"]["path"]))
        raise ValueError("历史大纲文件缺失或校验失败")

    def outline_status(self, record):
        approval = record.get("approval")
        return {**record["files"], "version": record["version"], "fingerprint": record["fingerprint"],
                "confirmation_status": "invalidated" if record.get("invalidated") else
                ("confirmed" if approval else "pending"), "approval": approval, "change": record["change"]}

    def require_outline(self, *, approval=False):
        active = self.active()
        if active is None:
            raise ValueError("当前没有可用的大纲，请运行 advance 核对输入或恢复大纲")
        if approval and (not active.get("approval") or active.get("invalidated")):
            raise ValueError("当前大纲需要用户确认才能细化内容")
        return active

    def check_outline_token(self, record):
        if self.args.outline_fingerprint != record["fingerprint"]:
            raise ValueError("大纲版本已经变更，请重新查看当前版本")

    def show(self):
        record = self.require_outline()
        return {"project": str(self.project.root), "stage": self.workflow.state.get("checkpoint", {}).get("stage"),
                "outline": self.outline_status(record),
                "markdown": self.project.output(record["files"]["markdown"]["path"]).read_text(encoding="utf-8"),
                "history": [{key: entry.get(key) for key in ("version", "fingerprint", "created_at", "files", "archive",
                            "approval", "invalidated", "change")} for entry in self.ledger["outlines"]]}

    def approve(self):
        record = self.require_outline()
        self.check_outline_token(record)
        test_fixture = self.workflow.state.get("test_fixture") is True and self.project.root.name.startswith("verification-")
        if bool(self.args.test_confirmation) != test_fixture:
            raise ValueError("模拟确认仅适用于独立验收项目，正式项目须由用户确认")
        if record.get("invalidated"):
            raise ValueError("此确认版本已经失效，请发布并查看新的大纲版本")
        if not record.get("approval"):
            record["approval"] = {"at": now().isoformat(), "version": record["version"],
                                  "fingerprint": record["fingerprint"], "by": "test_fixture" if test_fixture else "user",
                                  "json_sha256": record["files"]["json"]["sha256"],
                                  "markdown_sha256": record["files"]["markdown"]["sha256"]}
            self.workflow.save()
        return self.advance()

    def change_outline(self):
        active = self.active()
        previous = self.outline_data(self.latest) if self.latest else None
        action = self.args.action
        if action == "edit-outline":
            if self.latest is None:
                raise ValueError("请先生成大纲")
            self.check_outline_token(self.latest)
            draft = self.edited_draft(previous, read_json(self.args.changes))
        else:
            if self.args.input_fingerprint != self.input_fingerprint:
                raise ValueError("第一阶段资料已经变更，请获取新指纹")
            draft = read_json(self.args.draft)
            if isinstance(draft, dict) and isinstance(draft.get("pages"), list) and previous:
                old_titles = {page["title"]: page["page_id"] for page in previous["pages"]}
                claimed = {page["page_id"] for page in draft["pages"] if isinstance(page, dict) and isinstance(page.get("page_id"), str)}
                for page in draft["pages"]:
                    if isinstance(page, dict) and "page_id" not in page and isinstance(page.get("title"), str):
                        match = old_titles.get(page["title"].strip())
                        if match and match not in claimed:
                            page["page_id"] = match
                            claimed.add(match)
        data = outline.make_outline(draft, self.manifest, self.documents, self.input_fingerprint, previous,
                                    self.ledger.get("next_page_id", 1))
        same = previous is not None and data == previous
        if self.latest and active and (not same or self.args.outline_fingerprint):
            self.check_outline_token(self.latest)
        if same and self.latest["scope"] == self.scope and not self.latest.get("invalidated"):
            outline.write_outline(self.project, data)
            directory = str(Path(self.latest["archive"]["json"]["path"]).parent.as_posix())
            outline.write_outline(self.project, data, directory)
        else:
            self.archive_outline(data, action, getattr(self.args, "feedback", ""), previous)
        return self.advance()

    @staticmethod
    def edited_draft(previous, changes):
        allowed = {"update", "remove", "add", "order"}
        if not isinstance(changes, dict) or not changes or set(changes) - allowed:
            raise ValueError("编辑文件支持 update、remove、add、order")
        draft = outline.draft_from_outline(previous)
        pages = {page["page_id"]: page for page in draft["pages"]}
        updates, additions = changes.get("update", {}), changes.get("add", [])
        remove = outline.references(changes.get("remove", []), pages, "删除页号")
        if not isinstance(updates, dict) or not isinstance(additions, list):
            raise ValueError("update 使用页号映射，add 使用页面数组")
        if set(updates) - pages.keys() or set(updates) & set(remove):
            raise ValueError("修改页号无效或同时删除了同一页")
        for key in remove:
            pages.pop(key)
        for key, update in updates.items():
            if not isinstance(update, dict) or set(update) - set(outline.PAGE_FIELDS):
                raise ValueError("修改只能设置大纲页面内容字段")
            pages[key].update(update)
        for index, page in enumerate(additions, 1):
            if not isinstance(page, dict) or "page_id" in page:
                raise ValueError("新增页面由工作流分配页号")
            pages[f"new:{index}"] = page
        order = outline.references(changes.get("order", list(pages)), pages, "完整页面顺序")
        if set(order) != pages.keys():
            raise ValueError("新顺序必须列出增删后所有页面")
        return {**draft, "pages": [pages[key] for key in order]}

    def set_asset(self):
        record = self.require_outline()
        self.check_outline_token(record)
        asset_id = self.args.asset_id
        data = self.outline_data(record)
        context = slides.Context(self.project, self.manifest, self.documents, data, self.policies)
        value = content_assets.policy(read_json(self.args.policy), context.assets.get(asset_id), context.pages)
        if value != self.policies.get(asset_id):
            previous = self.policies.get(asset_id)
            if value is None:
                self.policies.pop(asset_id, None)
            else:
                self.policies[asset_id] = value
            self.ledger["asset_policies"].append({"asset_id": asset_id, "at": now().isoformat(), "previous": previous, "policy": value})
            self.workflow.save()
        return self.advance()

    def plan_content(self, record):
        context = slides.Context(self.project, self.manifest, self.documents, self.outline_data(record), self.policies)
        last = self.ledger["contents"][-1] if self.ledger["contents"] else None
        cache = read_json(self.project.output(last["draft"]["path"])) if last and checked_files(self.project, {"draft": last["draft"]}) else {}
        reusable = {key: cache[key] for key in context.pages if key in cache and
                    context.dependency(key, cache[key]) == last["pages"][key]["dependency"]}
        availability = {key: asset["available"] for key, asset in context.assets.items()}
        basis = object_hash({"publisher": slides.FORMAT, "outline": record["fingerprint"], "input": self.input_fingerprint, "policies": self.policies,
                             "availability": availability})
        task = object_hash({"basis": basis, "last": last["version"] if last else None})
        candidate_assets = {key for page in context.pages.values() for key in page["asset_ids"]}
        candidate_assets.update(asset_id for page in reusable.values() for asset_id in page.get("assets", {}))
        pending = [key for key in context.pages if key not in reusable]
        return context, last, reusable, {"task_fingerprint": task, "basis": basis, "requested_page_ids": pending,
                                          "reusable_page_ids": list(reusable), "asset_issues": [
                                              {"asset_id": key, "message": asset["issue"]}
                                              for key, asset in context.assets.items() if not asset["available"]], "unassigned_asset_ids": [
                                              key for key, asset in context.assets.items() if asset["category"] == "content"
                                              and key not in candidate_assets and not self.policies.get(key, {}).get("page_ids")]}

    def advance(self):
        record = self.active()
        if not record:
            return self.result("awaiting_outline", "等待生成或更新逐页内容大纲", skill=str(outline.SKILL),
                               previous_outline=self.outline_status(self.latest) if self.latest else None)
        outline_status = self.outline_status(record)
        if outline_status["confirmation_status"] != "confirmed":
            return self.result("awaiting_outline_confirmation", "等待用户确认当前逐页内容大纲", outline=outline_status)
        _, last, _, task = self.plan_content(record)
        failure = self.ledger.get("content_failure")
        if failure and failure["task_fingerprint"] == task["task_fingerprint"]:
            return self.result("content_validation_failed", "逐页内容校验发现阻塞项", outline=outline_status,
                               content_task=task, validation=failure)
        if last and last["basis"] == task["basis"] and not task["requested_page_ids"] and checked_files(self.project, last["files"]):
            fields = {"outline": outline_status, "content": last, "content_task": task}
            prior = self.workflow.state.get("checkpoint", {}).get("layout") or self.ledger.get("layout_plan")
            if self.args.action == "plan-layout" or prior:
                layout = self.workflow.content_layout(self.manifest, record, last, prior,
                                                      publish=self.args.action == "plan-layout")
                if layout:
                    self.ledger["layout_plan"] = layout
                    if layout["gap_page_ids"]:
                        return self.result("blocked_layout_planning", "部分页面仍有版式适配缺口", layout=layout, **fields)
                    return content_cover.advance(self, layout, fields)
            if self.args.action in content_cover.OPERATIONS:
                raise ValueError("当前内容或版式计划已失效，请先完成内容校验和 plan-layout")
            return self.result("awaiting_layout_planning", "逐页内容与素材规划已就绪", outline=outline_status,
                               content=last, content_task=task)
        return self.result("awaiting_content_detail", "等待细化或更新逐页内容", outline=outline_status,
                           skill=str(outline.SKILL), content_task=task)

    def record_content(self):
        record = self.require_outline(approval=True)
        context, last, reusable, task = self.plan_content(record)
        if self.args.task_fingerprint != task["task_fingerprint"]:
            raise ValueError("内容任务已变更，请重新读取待处理的页面和素材")
        submission = read_json(self.args.draft)
        outline.fields(submission, ("pages", "blockers"), "逐页内容草稿")
        edits = submission["pages"]
        if not isinstance(edits, dict) or set(edits) - context.pages.keys():
            raise ValueError("内容草稿只能使用当前已确认的大纲页号")
        drafts = {**reusable, **edits}
        issues = [{"blocking": True, "message": message} for message in outline.lines(submission["blockers"], "提交阻塞项")]
        pages, omissions, dependencies = [], defaultdict(list), {}
        for key, page in context.pages.items():
            try:
                if key not in drafts:
                    raise ValueError("待生成、待修订或原有内容已失效")
                draft = drafts[key]
                item = context.record(page, draft)
                dependency = context.dependency(key, draft)
                fingerprint = object_hash({"dependency": dependency, "draft": draft})
                old = (last or {}).get("pages", {}).get(key, {})
                dependencies[key] = {"dependency": dependency, "fingerprint": fingerprint,
                                     "version": old.get("version", 0) + (fingerprint != old.get("fingerprint"))}
                pages.append({**item, "content_version": dependencies[key]["version"], "page_fingerprint": fingerprint})
                for asset_id, reason in draft["omit_assets"].items():
                    omissions[asset_id].append(reason)
            except (ValueError, TypeError, KeyError) as error:
                issues.append({"blocking": True, "page_id": key, "message": str(error)})
        asset_summary, asset_issues = content_assets.summarize(pages, context.assets, self.policies, omissions)
        issues.extend(asset_issues)
        seen_titles, seen_body = set(), set()
        for page in pages:
            text = "\n".join(page["display_text"].splitlines()[1:]).strip()
            title = page["title"].casefold()
            if title in seen_titles or (text and text in seen_body):
                issues.append({"blocking": True, "page_id": page["page_id"], "message": "页面标题或展示正文与其他页面完全重复"})
            seen_titles.add(title)
            if text:
                seen_body.add(text)
        validation = {"format": "ppt-content-validation/v1", "status": "blocked" if any(issue["blocking"] for issue in issues) else "passed",
                      "outline_version": record["version"], "task_fingerprint": task["task_fingerprint"],
                      "input_fingerprint": self.input_fingerprint, "page_count_expected": len(context.pages),
                      "page_count_checked": len(pages), "issues": issues,
                      "source_refs_checked": sum(len(page["sources"]) for page in pages),
                      "number_refs_checked": sum(len(page["numbers"]) for page in pages),
                      "asset_refs_checked": sum(len(page["assets"]) for page in pages)}
        if validation["status"] == "blocked":
            path = "content/content_validation.json"
            archived_path = f"content/validation_failures/{object_hash(validation)}.json"
            report = slides.json_bytes(validation)
            save_changed(self.project.output(archived_path), report)
            save_changed(self.project.output(path), report)
            self.ledger["content_failure"] = {"path": path, "archive": archived_path,
                                             "task_fingerprint": task["task_fingerprint"], "issues": issues}
            return self.advance()
        self.ledger.pop("content_failure", None)
        signature = object_hash({"basis": task["basis"], "pages": dependencies})
        version = last["version"] if last and last["fingerprint"] == signature else len(self.ledger["contents"]) + 1
        version_reference = {"version": record["version"], "fingerprint": record["fingerprint"], "approval": record["approval"]}
        sources = {key: self.manifest["outputs"][key]["sha256"] for key in ("content", "sources", "assets")}
        dataset = {"format": slides.FORMAT, "version": version, "fingerprint": signature,
                   "test_fixture": record["approval"]["by"] == "test_fixture", "outline": version_reference,
                   "input_fingerprint": self.input_fingerprint, "input_artifact_sha256": sources,
                   "asset_policy_fingerprint": object_hash(self.policies), "page_count": len(pages), "pages": pages}
        reused = [key for key in context.pages if key in reusable and key not in edits]
        validation.update(version=version, reused_page_ids=reused, drafted_page_ids=list(edits))
        usage = {"format": "ppt-content-asset-usage/v1", "content_version": version, "content_fingerprint": signature,
                 "asset_index_sha256": sources["assets"], "assets": asset_summary}
        values = {"json": dataset, "markdown": slides.render(dataset), "assets": usage, "validation": validation}
        directory = f"content/versions/v{version:03d}-{signature[:12]}"
        if last and version == last["version"] and checked_files(self.project, last["archive"]):
            for key, entry in last["archive"].items():
                save_changed(self.project.output(last["files"][key]["path"]), self.project.output(entry["path"]).read_bytes())
        else:
            archive = slides.write_bundle(self.project, values, directory)
            files = slides.write_bundle(self.project, values)
            raw_path = f"{directory}/draft.json"
            raw_hash = save_changed(self.project.output(raw_path), slides.json_bytes(drafts))
            result = {"version": version, "fingerprint": signature, "basis": task["basis"], "files": files, "archive": archive,
                      "draft": {"path": raw_path, "sha256": raw_hash}, "pages": dependencies, "created_at": now().isoformat(),
                      "reused_page_ids": reused, "drafted_page_ids": list(edits)}
            if last and version == last["version"]:
                self.ledger["contents"][-1] = result
            else:
                self.ledger["contents"].append(result)
        if last and last["fingerprint"] != signature:
            # Never leave a page approval appearing current after publishing new
            # official copy. Images may be reused by the normal registration path.
            self.workflow.state.pop("approval_b", None)
            self.workflow.state["content_binding_invalidated"] = {
                "from_version": last["version"], "to_version": version,
                "content_fingerprint": signature, "reason": "official_content_changed"}
        return self.advance()


def add_arguments(commands):
    commands.add_parser("plan-layout", help="根据当前确认内容发布或增量更新逐页版式计划")
    command = commands.add_parser("record-outline", help="发布大纲初稿或重新生成的大纲")
    command.add_argument("--draft", type=Path, required=True)
    command.add_argument("--input-fingerprint", required=True)
    command.add_argument("--outline-fingerprint")
    command.add_argument("--feedback", default="")
    commands.add_parser("show-outline", help="查看大纲原文及其版本、确认记录")
    command = commands.add_parser("approve-outline", help="登记用户对当前大纲的确认")
    command.add_argument("--outline-fingerprint", required=True)
    mode = command.add_mutually_exclusive_group(required=True)
    mode.add_argument("--user-confirmed", action="store_true")
    mode.add_argument("--test-confirmation", action="store_true")
    command = commands.add_parser("edit-outline", help="按页号增删、修改或排序")
    command.add_argument("--outline-fingerprint", required=True)
    command.add_argument("--changes", type=Path, required=True)
    command.add_argument("--feedback", default="")
    command = commands.add_parser("set-content-asset", help="登记用户指定图片用途、位置和许可")
    command.add_argument("--outline-fingerprint", required=True)
    command.add_argument("--asset-id", required=True)
    command.add_argument("--policy", type=Path, required=True)
    command = commands.add_parser("record-content", help="校验并发布完整或部分逐页细化内容")
    command.add_argument("--task-fingerprint", required=True)
    command.add_argument("--draft", type=Path, required=True)


ACTIONS = {"record-outline": "change_outline", "show-outline": "show", "approve-outline": "approve",
           "edit-outline": "change_outline", "set-content-asset": "set_asset", "record-content": "record_content",
           "plan-layout": "advance"}
