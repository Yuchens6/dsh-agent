"""Choose an available execution mode and validate the public configuration."""

from decimal import Decimal, InvalidOperation
import os
from pathlib import Path
import re
from urllib.parse import urlsplit

from inputs import read_json


EXAMPLE = Path(__file__).resolve().parents[1] / "references/generation_config.json"
MODES = ("auto", "agent_native", "api", "manual")
CAPABILITIES = ("image_generation", "reference_read", "reference_input", "multiple_references",
                "aspect_control", "result_access", "local_save", "batch_execution")


def amount(value):
    try:
        result = Decimal(str(value))
        if result.is_finite() and result >= 0:
            return result
    except InvalidOperation:
        pass
    raise ValueError("费用或预算需要非负的有限金额")


def integer(value, lower, upper, field):
    if type(value) is not int or not lower <= value <= upper:
        raise ValueError(f"{field} 需为 {lower} 到 {upper} 的整数")


def settings(project):
    defaults = read_json(EXAMPLE)
    filename = project.output("generation_config.json")
    supplied = read_json(filename) if filename.exists() else {}
    config = {**defaults, **supplied}
    for section in ("output", "native", "api"):
        config[section] = {**defaults[section], **supplied.get(section, {})}
    if config["mode"] not in MODES:
        raise ValueError("未知生图模式")
    output = config["output"]
    for key in ("width", "height", "min_width", "min_height"):
        integer(output[key], 1, 16000, key)
    if output["width"] * 9 != output["height"] * 16 or output["width"] * output["height"] > 40_000_000:
        raise ValueError("输出尺寸需要精确 16:9，且最多 4000 万像素")
    integer(config["native"]["lease_seconds"], 1, 86400, "native.lease_seconds")
    integer(config["native"]["retries"], 0, 3, "native.retries")
    return config


def validate_api(api):
    allowed = {"adapter", "endpoint", "key_env", "model", "size", "quality", "max_reference_images",
               "workers", "timeout_seconds", "retries", "request_interval_seconds", "budget_limit",
               "cost_ceiling_per_request", "currency"}
    if set(api) - allowed:
        raise ValueError("API 配置含有未知字段，密钥只通过 key_env 指定")
    endpoint = urlsplit(api["endpoint"])
    if (endpoint.scheme != "https" or not endpoint.hostname or not endpoint.path.strip("/")
            or endpoint.username or endpoint.password or endpoint.query or endpoint.fragment):
        raise ValueError("API 需要无内嵌凭证、查询参数或片段的 HTTPS 端点")
    if api["adapter"] not in {"json_base64", "multipart_images"}:
        raise ValueError("API 适配器未注册")
    if not api["model"] or not re.fullmatch(r"[A-Za-z_]\w*", api["key_env"]):
        raise ValueError("API 需要模型名与有效的密钥环境变量名")
    if not os.environ.get(api["key_env"], "").strip():
        raise ValueError(f"缺少 API 密钥环境变量 {api['key_env']}")
    for name, lower, upper in [("workers", 1, 16), ("timeout_seconds", 1, 900),
                               ("retries", 0, 5), ("request_interval_seconds", 0, 300),
                               ("max_reference_images", 1, 20)]:
        integer(api[name], lower, upper, f"api.{name}")
    if not re.fullmatch(r"[A-Z]{3}", api["currency"]):
        raise ValueError("API 预算币种需要三字母大写代码")
    budget, ceiling = amount(api["budget_limit"]), amount(api["cost_ceiling_per_request"])
    if not 0 < ceiling <= budget:
        raise ValueError("API 需要正的预算与单次请求费用上限，且单次上限不得超过总预算")


def select(config, requested, capabilities_path, authorized):
    mode = requested or config["mode"]
    caps = read_json(capabilities_path) if capabilities_path else {}
    report = {key: caps.get(key, "unknown") for key in CAPABILITIES}
    necessary = ("image_generation", "reference_read", "reference_input", "result_access", "local_save")
    missing = [key for key in necessary if report[key] is not True]
    if not caps.get("tool"):
        missing.append("tool")
    reasons = [str(caps["reason"])] if caps.get("reason") else []
    if mode in {"auto", "agent_native"}:
        if not missing:
            alternatives = {"multiple_references": "仅随附确认封面，沿用文字版式规范",
                            "aspect_control": "在提示词中要求 16:9，按真实像素校验",
                            "batch_execution": "采用逐页串行调用"}
            for key in alternatives:
                if report[key] is not True:
                    reasons.append(f"原生能力 {key} 不可用或未确认，{alternatives[key]}")
            return {"requested": mode, "effective": "agent_native", "tool": caps["tool"],
                    "reference_transport": caps.get("reference_transport"),
                    "capabilities": report, "reasons": reasons, "max_references": 20 if report["multiple_references"] is True else 1}
        reasons.append("原生生图不可用或未验证的能力 " + "、".join(missing))
        if mode == "agent_native":
            return {"requested": mode, "effective": None, "capabilities": report, "reasons": reasons}
    if mode in {"auto", "api"}:
        try:
            validate_api(config["api"])
        except ValueError as error:
            reasons.append(str(error))
        else:
            if authorized:
                api = config["api"]
                return {"requested": mode, "effective": "api", "tool": api["adapter"], "capabilities": report,
                        "reasons": reasons, "max_references": api["max_reference_images"]}
            reasons.append("API 已配置，当前批次需要用户确认费用和服务商")
        if mode == "api":
            return {"requested": mode, "effective": None, "capabilities": report, "reasons": reasons}
    return {"requested": mode, "effective": "manual", "tool": "manual_import", "capabilities": report,
            "reasons": reasons, "max_references": 20}


def generation_parameters(config, selected):
    result = {"output": config["output"]}
    mode = selected["effective"]
    if mode == "api":
        result["api"] = {key: config["api"][key] for key in
                         ("endpoint", "adapter", "model", "size", "quality", "max_reference_images")}
    return result
