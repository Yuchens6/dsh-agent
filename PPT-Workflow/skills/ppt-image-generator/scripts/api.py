"""Image API adapters and bounded execution. No network calls at import time."""

import base64
from dataclasses import dataclass
from decimal import Decimal
from http.client import HTTPException
import json
import mimetypes
import os
from threading import Event, Lock
from time import monotonic
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import uuid4

from inputs import path_at
from modes import amount
from state import now


MAX_BYTES = 50 * 1024 * 1024


class APIError(Exception):
    def __init__(self, message, retryable=False, stop_run=False, cost=None, uncertain=False):
        super().__init__(message)
        self.retryable, self.stop_run, self.cost = retryable, stop_run, cost
        self.uncertain = uncertain


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request_bytes(request, timeout):
    generation = request.get_method() == "POST"
    try:
        with build_opener(NoRedirect).open(request, timeout=timeout) as response:
            data = response.read(MAX_BYTES + 1)
            if len(data) > MAX_BYTES:
                raise APIError("API 响应超过大小上限", uncertain=generation)
            return data
    except HTTPError as error:
        code = error.code
        if code in {401, 403, 402}:
            raise APIError(f"API HTTP {code}，检查密钥、权限或余额", stop_run=True) from None
        if code == 429:
            # 429 may mean rate limits or exhausted quota. Only retry an explicit
            # rate-limit response so exhausted balances cannot trigger repeated calls.
            hint = error.headers.get("Retry-After")
            sample = error.read(8192).lower()
            retry = bool(hint) and not any(word in sample for word in (b"insufficient_quota", b"quota_exceeded", b"balance"))
            raise APIError("API HTTP 429，限流或额度不足", retryable=retry, stop_run=not retry) from None
        raise APIError(f"API HTTP {code}", uncertain=generation and (code == 408 or 500 <= code < 600),
                       stop_run=code in {301, 302, 307, 308, 404}) from None
    except (URLError, OSError, HTTPException):
        raise APIError("API 网络连接失败或请求超时", uncertain=generation) from None


def request_fields(settings, prompt):
    return {"model": settings["model"], "prompt": prompt, "size": settings["size"],
            "quality": settings["quality"], "n": 1}


def json_base64(settings, prompt, references):
    values = request_fields(settings, prompt)
    values["aspect_ratio"] = "16:9"
    values["references"] = []
    for ref in references:
        path = path_at(ref["path"])
        values["references"].append({"role": ref["role"], "purpose": ref["purpose"],
                                     "mime_type": mimetypes.guess_type(path.name)[0],
                                     "base64": base64.b64encode(path.read_bytes()).decode("ascii")})
    return json.dumps(values, ensure_ascii=False).encode(), "application/json"


def multipart_images(settings, prompt, references):
    boundary = uuid4().hex
    parts = []
    for key, value in request_fields(settings, prompt).items():
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode())
    for number, ref in enumerate(references, 1):
        path = path_at(ref["path"])
        mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        parts.extend([f'--{boundary}\r\nContent-Disposition: form-data; name="image[]"; filename="ref{number}{path.suffix.lower()}"\r\nContent-Type: {mime}\r\n\r\n'.encode(),
                      path.read_bytes(), b"\r\n"])
    parts.append(f"--{boundary}--\r\n".encode())
    return b"".join(parts), f"multipart/form-data; boundary={boundary}"


ADAPTERS = {"json_base64": json_base64, "multipart_images": multipart_images}


@dataclass
class Result:
    data: bytes | None
    cost: dict | None
    model: str
    url: str | None = None


def reported_cost(payload, currency):
    cost = payload.get("cost")
    if not isinstance(cost, dict) or cost.get("currency") != currency:
        return None
    try:
        return {"amount": str(amount(cost["amount"])), "currency": currency}
    except (ValueError, KeyError):
        return None


def generate(settings, prompt, references):
    body, kind = ADAPTERS[settings["adapter"]](settings, prompt, references)
    if len(body) > MAX_BYTES:
        raise APIError("API 请求超过大小上限")
    headers = {"Content-Type": kind, "Authorization": f"Bearer {os.environ[settings['key_env']].strip()}"}
    request = Request(settings["endpoint"], data=body, headers=headers, method="POST")
    response = request_bytes(request, settings["timeout_seconds"])
    cost = None
    try:
        payload = json.loads(response)
        cost = reported_cost(payload, settings["currency"])
        if len(payload["data"]) != 1 or not isinstance(payload["data"], list):
            raise ValueError("需要恰好一张图片")
        image = payload["data"][0]
        model = payload.get("model")
        model = model if isinstance(model, str) else settings["model"]
        if image.get("b64_json"):
            output = base64.b64decode(image["b64_json"], validate=True)
            if not output:
                raise ValueError("生图结果为空")
            return Result(output, cost, model)
        return Result(None, cost, model, image_url(image["url"]))
    except (KeyError, TypeError, AttributeError, ValueError):
        raise APIError("服务商响应缺少可读取的单张图片结果", cost=cost, uncertain=True) from None


def image_url(value):
    url = urlsplit(value)
    if url.scheme != "https" or not url.hostname or url.username or url.password:
        raise ValueError("图片地址无效")
    return url.geturl()


def download_image(settings, url):
    # Download the existing result without forwarding the API authorization header.
    data = request_bytes(Request(image_url(url)), settings["timeout_seconds"])
    if not data:
        raise APIError("生成图下载结果为空")
    return data


class RunBudget:
    """Reserve an upper bound before each billable request across threads."""

    def __init__(self, project, settings):
        self.project = project
        self.settings = settings
        self.limit = amount(settings["budget_limit"])
        self.ceiling = amount(settings["cost_ceiling_per_request"])
        self.run_id = uuid4().hex
        self.stopped = Event()
        self.rate_lock = Lock()
        self.next_request = 0.0
        with project.lock():
            index = project.read()
            index["api_runs"].append({"run_id": self.run_id, "currency": settings["currency"],
                                      "budget_limit": str(self.limit), "started_at": now().isoformat(),
                                      "requests": [], "reported_total": "0", "unknown_count": 0})
            project.save(index)

    def get_run(self, index):
        return next(run for run in index["api_runs"] if run["run_id"] == self.run_id)

    def reserve(self, page_id, token, retry_count):
        with self.rate_lock:
            if self.stopped.wait(max(0, self.next_request - monotonic())):
                raise APIError("当前 API 批次已停止")
            with self.project.lock():
                index = self.project.read()
                row = index["pages"][page_id]
                self.project.task(row, token)
                run = self.get_run(index)
                exposure = sum((Decimal(str(item["accounted"])) for item in run["requests"]), Decimal(0))
                if exposure + self.ceiling > self.limit:
                    raise APIError("本批次剩余预算不足")
                request_id = uuid4().hex
                run["requests"].append({"id": request_id, "page_id": page_id, "token": token, "cost": None,
                                         "status": "started", "started_at": now().isoformat(),
                                         "accounted": str(self.ceiling)})
                run["unknown_count"] += 1
                row["api_calls"] = row.get("api_calls", 0) + 1
                row["retry_count"] = retry_count
                self.project.save(index)
            self.next_request = monotonic() + self.settings["request_interval_seconds"]
            return request_id

    def settle(self, request_id, cost, status):
        with self.project.lock():
            index = self.project.read()
            run = self.get_run(index)
            request = next(item for item in run["requests"] if item["id"] == request_id)
            request.update(cost=cost, status=status, finished_at=now().isoformat())
            if cost is not None:
                actual = amount(cost["amount"])
                request["accounted"] = str(actual)
                run["reported_total"] = str(amount(run["reported_total"]) + actual)
                run["unknown_count"] -= 1
                if actual > self.ceiling:
                    self.stopped.set()
                    run["budget_warning"] = "服务商报告的实收高于配置的单次费用上限，停止后续请求"
            self.project.save(index)
