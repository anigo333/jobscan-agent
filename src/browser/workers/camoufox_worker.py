#!/usr/bin/env python3
"""Provider-neutral Camoufox browser mechanics over strict JSON lines."""

from __future__ import annotations

import base64
import json
import os
import sys
import time
from typing import Any
from urllib.parse import urlsplit, urlunsplit

ALLOWED_OPS = {
    "open", "navigate", "wait", "discover", "fill", "select", "select_listbox_option", "check",
    "read", "upload", "read_upload", "click", "snapshot", "observe",
    "screenshot", "challenge_state", "close", "cancel",
}


def emit(request_id: str, ok: bool, *, result: Any = None, code: str = "", message: str = "") -> None:
    response: dict[str, Any] = {"id": request_id, "ok": ok}
    if ok:
        response["result"] = result if result is not None else {}
    else:
        response["error"] = {"code": code, "message": message}
    sys.stdout.write(json.dumps(response, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def safe_url(value: str) -> str:
    parsed = urlsplit(value)
    if parsed.scheme not in {"http", "https"}:
        raise ValueError("unsupported URL protocol")
    suffix = "?[REDACTED]" if parsed.query else ""
    return urlunsplit((parsed.scheme, parsed.hostname or "", parsed.path, "", "")) + suffix


def control_kind(element: Any) -> str:
    tag = element.evaluate("node => node.tagName.toLowerCase()")
    control_type = (element.get_attribute("type") or "").lower()
    if tag == "textarea":
        return "textarea"
    if tag == "select":
        return "select"
    return {
        "radio": "radio", "checkbox": "checkbox-group", "file": "file",
        "hidden": "hidden", "submit": "submit",
    }.get(control_type, "submit" if tag == "button" else "text")


def locate(page: Any, selector: str) -> Any:
    marker = " >> "
    if marker not in selector:
        return page.locator(selector)
    frame_selector, inner = selector.split(marker, 1)
    try:
        frame_name = page.locator(frame_selector).get_attribute("name", timeout=10_000)
    except Exception as error:
        raise RuntimeError("frame selector unavailable") from error
    if frame_name:
        frame = page.frame(name=frame_name)
        if frame is not None:
            return frame.locator(inner)
    return page.frame_locator(frame_selector).locator(inner)


def stable_locator(page: Any, locator: dict[str, str]) -> Any:
    strategy, value = locator["strategy"], locator["value"]
    if strategy == "test-id":
        return page.get_by_test_id(value)
    if strategy == "id":
        return page.locator("[id=" + json.dumps(value) + "]")
    if strategy == "name":
        return page.locator("[name=" + json.dumps(value) + "]")
    if strategy == "aria":
        return page.get_by_label(value)
    if strategy == "role":
        role, _, name = value.partition(":")
        return page.get_by_role(role, name=name or None)
    if strategy == "css":
        return page.locator(value)
    raise ValueError("unsupported locator strategy")


def main() -> int:
    try:
        from camoufox.sync_api import Camoufox  # type: ignore[import-not-found]
    except Exception:
        Camoufox = None

    manager = None
    browser = None
    page = None
    network: list[dict[str, Any]] = []
    screenshots: list[str] = []

    for raw in sys.stdin:
        request_id = "unknown"
        op: Any = "unknown"
        request: Any = {}
        try:
            request = json.loads(raw)
            if not isinstance(request, dict) or set(request) - {
                "id", "op", "attemptId", "url", "selector", "value", "checked",
                "filePath", "name", "locator", "label",
            }:
                raise ValueError("invalid request shape")
            candidate_id = request.get("id")
            op = request.get("op")
            if not isinstance(candidate_id, str) or not candidate_id:
                raise ValueError("invalid request id")
            request_id = candidate_id
            if op not in ALLOWED_OPS:
                raise ValueError("unsupported browser operation")

            if op == "open":
                if Camoufox is None:
                    emit(request_id, False, code="unavailable", message="Camoufox runtime unavailable")
                    continue
                manager = Camoufox(headless=os.environ.get("JOBSCAN_CAMOUFOX_HEADFUL") != "1")
                browser = manager.__enter__()
                page = browser.new_page()

                def response_observer(response: Any) -> None:
                    if len(network) < 50:
                        network.append({
                            "method": response.request.method,
                            "redactedUrl": safe_url(response.url),
                            "status": response.status,
                        })

                page.on("response", response_observer)
                emit(request_id, True, result={"available": True})
                continue
            if page is None:
                raise RuntimeError("browser is not open")
            if op == "navigate":
                page.goto(request["url"], wait_until="domcontentloaded")
                # Bounded blank-shell retry only.
                if not page.locator("body").inner_text().strip():
                    time.sleep(0.25)
                    page.reload(wait_until="domcontentloaded")
                emit(request_id, True)
            elif op == "wait":
                locate(page, request["selector"]).wait_for(state="attached", timeout=10_000)
                emit(request_id, True)
            elif op == "fill":
                locate(page, request["selector"]).fill(request["value"])
                emit(request_id, True)
            elif op == "select":
                locate(page, request["selector"]).select_option(request["value"])
                emit(request_id, True)
            elif op == "select_listbox_option":
                target = locate(page, request["selector"])
                controls = target.get_attribute("aria-controls")
                if not controls:
                    raise RuntimeError("listbox control has no aria-controls")
                options = page.locator(f'#{controls}').get_by_role("option", name=request["label"], exact=True)
                if options.count() != 1:
                    raise RuntimeError("listbox option is missing or ambiguous")
                options.click()
                emit(request_id, True)
            elif op == "check":
                target = locate(page, request["selector"])
                target.check() if request["checked"] else target.uncheck()
                emit(request_id, True)
            elif op == "read":
                target = locate(page, request["selector"])
                target_type = (target.get_attribute("type") or "").lower()
                tag = target.evaluate("node => node.tagName.toLowerCase()")
                value = (str(target.is_checked()).lower() if target_type in {"radio", "checkbox"}
                         else target.input_value() if tag in {"input", "textarea", "select"}
                         else target.text_content())
                emit(request_id, True, result={"value": value})
            elif op == "upload":
                locate(page, request["selector"]).set_input_files(request["filePath"])
                emit(request_id, True)
            elif op == "click":
                locate(page, request["selector"]).click()
                emit(request_id, True)
            elif op == "discover":
                controls = []
                for element in page.locator("input,textarea,select,button").all():
                    element_id = element.get_attribute("id")
                    name = element.get_attribute("name")
                    aria = element.get_attribute("aria-label")
                    locator = ({"strategy": "id", "value": element_id} if element_id else
                               {"strategy": "name", "value": name} if name else
                               {"strategy": "aria", "value": aria} if aria else
                               {"strategy": "css", "value": element.evaluate("el => { const p=[]; for(let e=el;e&&e.nodeType===1;e=e.parentElement){let s=e.tagName.toLowerCase(),i=1;for(let x=e.previousElementSibling;x;x=x.previousElementSibling)if(x.tagName===e.tagName)i++;p.unshift(s+':nth-of-type('+i+')')}return p.join(' > ')}")})
                    kind = control_kind(element)
                    control: dict[str, Any] = {
                        "kind": kind, "locator": locator, "label": aria,
                        "required": element.get_attribute("required") is not None,
                        "visible": element.is_visible(), "disabled": element.is_disabled(),
                    }
                    widget = element.evaluate("el => el.closest('[data-widget=\"react-select\"],.react-select') ? 'react-select' : 'native'")
                    control["widget"] = widget
                    if kind in {"radio", "checkbox-group"}:
                        control["checked"] = element.is_checked()
                    if kind == "select":
                        control["options"] = element.locator("option").evaluate_all("els => els.slice(0,200).map(o => ({id:o.value || o.text, label:o.text, selected:o.selected}))")
                    elif widget == "react-select" and element.get_attribute("aria-controls"):
                        options_id = element.get_attribute("aria-controls")
                        control["options"] = page.locator(f'#{options_id} [role="option"]').evaluate_all("els => els.slice(0,200).map(o => ({id:(o.textContent||'').trim(),label:(o.textContent||'').trim(),selected:o.getAttribute('aria-selected')==='true'})).filter(o => o.id)")
                    if kind == "file":
                        selected = element.evaluate("el => el.files && el.files[0] ? ({name:el.files[0].name,size:el.files[0].size}) : null")
                        if selected:
                            control["uploadedFile"] = selected
                    controls.append(control)
                emit(request_id, True, result={"controls": controls})
            elif op == "snapshot":
                emit(request_id, True, result={"snapshot": {
                    "url": page.url, "title": page.title(),
                    "text": page.locator("body").inner_text()[:20_000],
                    "controls": page.locator("input,textarea,select,button").evaluate_all("els => els.slice(0,1000).map(e => ({selector:e.id ? '#'+CSS.escape(e.id) : e.name ? '[name='+JSON.stringify(e.name)+']' : e.tagName.toLowerCase(), value:(e.type==='checkbox'||e.type==='radio') ? String(e.checked) : ('value' in e ? String(e.value) : (e.textContent||''))}))"),
                }})
            elif op == "observe":
                emit(request_id, True, result={"observation": {
                    "url": safe_url(page.url), "title": page.title(), "redactedText": "[REDACTED]",
                    "formPresent": page.locator("form").count() > 0,
                    "submitControlPresent": page.locator('button[type="submit"],input[type="submit"]').count() > 0,
                    "validationErrors": page.locator(":invalid").evaluate_all("els => els.slice(0,100).map(e => e.validationMessage).filter(Boolean)"),
                    "network": network[:50], "screenshots": screenshots[-20:],
                    "uploadedFiles": page.locator('input[type="file"]').evaluate_all("els => els.flatMap(e => Array.from(e.files || []).slice(0,20).map(f => ({locatorId:e.id ? 'id:'+e.id : 'name:'+e.name,name:f.name,size:f.size}))).slice(0,20)"),
                }})
            elif op == "screenshot":
                data = page.screenshot()
                screenshots.append(request["name"])
                emit(request_id, True, result={"name": request["name"], "bytesBase64": base64.b64encode(data).decode("ascii")})
            elif op == "read_upload":
                locator = request["locator"]
                value = stable_locator(page, locator).evaluate("async el => { const f=el.files&&el.files[0]; if(!f)return null; const d=await crypto.subtle.digest('SHA-256',await f.arrayBuffer()); return {name:f.name,size:f.size,sha256:Array.from({length:d.byteLength},(_,i)=>new DataView(d).getUint8(i).toString(16).padStart(2,'0')).join('')}; }")
                emit(request_id, True, result={"file": value})
            elif op == "challenge_state":
                visible = page.locator('iframe[src*="captcha"], [class*="captcha" i], [id*="captcha" i]').count() > 0
                token = page.locator('textarea[name="g-recaptcha-response"], input[name="cf-turnstile-response"]').first
                solved = token.count() > 0 and bool(token.input_value())
                emit(request_id, True, result={"solved": solved and visible})
            elif op in {"close", "cancel"}:
                emit(request_id, True)
                break
        except Exception as error:
            operation = "frame fill" if op == "fill" and " >> " in request.get("selector", "") else op
            detail = str(error) if isinstance(error, RuntimeError) else type(error).__name__
            emit(request_id, False, code="browser_error", message=f"{operation}: {detail}")

    if manager is not None:
        try:
            manager.__exit__(None, None, None)
        except Exception:
            pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
