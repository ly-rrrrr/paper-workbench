"""用 ChatGPT 账号登录（OpenAI 官方的 Sign in with ChatGPT），翻译时用订阅里的额度。

流程按 OpenAI 开发者文档（developers.openai.com/siwc）：
- 浏览器打开 auth.openai.com 的授权页，用户自己登录、授权（OAuth + PKCE，不需要密钥）。
- 本机 127.0.0.1 上临时开一个回调监听（默认端口 1455，路径 /auth/callback），拿到授权码和本应用的 client_id。
- 用授权码换 access_token / refresh_token，存在 data/chatgpt-auth.json（只有本机能读，不会上传）。
- 翻译时调用 https://api.openai.com/v1/responses（store=false, stream=true），扣的是 ChatGPT 订阅额度。

只用 Python 标准库。
"""
import base64
import hashlib
import json
import os
import secrets
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer

import reading

AUTH_URL = "https://auth.openai.com/api/accounts/authorize"
TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token"
API = "https://api.openai.com/v1"
SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
APP_NAME = "Paper Workbench"
PORTS = [1455, 1456, 1457, 1458, 0]   # 1455 是文档里的示例端口；被占用时顺延，最后让系统随便给一个
CALLBACK_PATH = "/auth/callback"

DATA_DIR = "data"
_lock = threading.RLock()
_login = {"pending": False, "error": None, "server": None, "started": 0}


class AuthError(Exception):
    def __init__(self, msg, code=None, relogin=False):
        super().__init__(msg)
        self.code = code
        self.relogin = relogin


# --------------------------------------------------------------------------- 本地文件
def set_data_dir(path):
    global DATA_DIR
    DATA_DIR = path


def _path(name):
    return os.path.join(DATA_DIR, name)


def _read(name):
    try:
        with open(_path(name), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def _write(name, obj):
    os.makedirs(DATA_DIR, exist_ok=True)
    tmp = _path(name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=1)
    os.replace(tmp, _path(name))
    try:
        os.chmod(_path(name), 0o600)
    except OSError:
        pass


def _host_id():
    h = _read("chatgpt-host.json")
    if not h.get("host_id"):
        h = {"host_id": "urn:uuid:" + str(uuid.uuid4())}
        _write("chatgpt-host.json", h)
    return h["host_id"]


def _b64url(b):
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")


def _jwt_claims(tok):
    try:
        part = tok.split(".")[1]
        return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))
    except Exception:  # noqa
        return {}


# --------------------------------------------------------------------------- 状态
def status():
    a = _read("chatgpt-auth.json")
    tok = a.get("tokens") or {}
    signed = bool(tok.get("refresh_token") or tok.get("access_token"))
    scope = tok.get("scope") or ""
    with _lock:
        pending = _login["pending"] and time.time() - _login["started"] < 600
        err = _login["error"]
    return {"signed_in": signed, "email": a.get("email") or "", "name": a.get("name") or "",
            "plan_usage": signed and "chatgpt.tokens.use.direct" in scope.split(),
            "pending": pending, "error": err, "usage_blocked": a.get("usage_blocked") or ""}


def logout():
    a = _read("chatgpt-auth.json")
    # 保留 client_id，下次登录不用重新注册；令牌全部丢掉
    _write("chatgpt-auth.json", {"client_id": a.get("client_id")} if a.get("client_id") else {})
    with _lock:
        _login["error"] = None


# --------------------------------------------------------------------------- 登录
class _CB(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _page(self, code, title, msg):
        body = ("<!doctype html><meta charset='utf-8'><title>%s</title>"
                "<body style=\"font-family:system-ui,'PingFang SC','Microsoft YaHei',sans-serif;background:#FFF7F8;"
                "display:flex;align-items:center;justify-content:center;height:100vh;margin:0\">"
                "<div style='background:#fff;border:1px solid #F3DDE2;border-radius:20px;padding:32px 40px;max-width:460px'>"
                "<h2 style='margin:0 0 10px;color:#B23A5E'>%s</h2><p style='color:#5b4b50;line-height:1.7'>%s</p></div>"
                % (title, title, msg)).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path != CALLBACK_PATH:
            self._page(404, "找不到页面", "这是论文手搓工作台的登录回调地址。")
            return
        q = dict(urllib.parse.parse_qsl(u.query))
        flow = self.server.flow
        try:
            if q.get("error"):
                raise AuthError("授权没有完成：" + (q.get("error_description") or q.get("error")))
            if not q.get("state") or q.get("state") != flow["state"]:
                raise AuthError("登录校验没通过（state 不一致），请回到工作台重新点“登录”。")
            if not q.get("code"):
                raise AuthError("没有拿到授权码，请重新登录。")
            _finish(flow, q)
            self._page(200, "登录成功", "可以关掉这个页面，回到论文手搓工作台了。翻译会用你 ChatGPT 订阅里的额度。")
            with _lock:
                _login["error"] = None
        except AuthError as e:
            with _lock:
                _login["error"] = str(e)
            self._page(400, "登录没有成功", str(e))
        except Exception as e:  # noqa
            with _lock:
                _login["error"] = "登录时出错：%s" % e
            self._page(500, "登录没有成功", "登录时出错：%s" % e)
        finally:
            with _lock:
                _login["pending"] = False
            threading.Thread(target=self.server.shutdown, daemon=True).start()


def _finish(flow, q):
    auth = _read("chatgpt-auth.json")
    client_id = q.get("client_id") or auth.get("client_id")
    if not client_id or client_id == "dynamic_agent_client":
        raise AuthError("OpenAI 没有返回应用编号（client_id），请重新登录一次。")
    if client_id != auth.get("client_id"):
        auth["client_id"] = client_id          # 先存下来，失败重试时不会重复注册
        _write("chatgpt-auth.json", auth)
    form = {"grant_type": "authorization_code", "client_id": client_id, "code": q["code"],
            "code_verifier": flow["verifier"], "redirect_uri": flow["redirect_uri"], "resource": API}
    tok = _token_request(form)
    claims = _jwt_claims(tok.get("id_token") or "")
    if claims.get("nonce") and claims["nonce"] != flow["nonce"]:
        raise AuthError("登录校验没通过（nonce 不一致），请重新登录。")
    auth = _read("chatgpt-auth.json")
    auth.update({"client_id": client_id, "tokens": _norm_tokens(tok, {}), "id_token": tok.get("id_token"),
                 "email": claims.get("email") or auth.get("email") or "", "name": claims.get("name") or "",
                 "usage_blocked": ""})
    _write("chatgpt-auth.json", auth)


def start_login():
    """开回调监听，返回要在浏览器里打开的授权地址。"""
    with _lock:
        old = _login.get("server")
        if old:
            threading.Thread(target=old.shutdown, daemon=True).start()
        srv, last = None, None
        for p in PORTS:
            try:
                srv = HTTPServer(("127.0.0.1", p), _CB)
                break
            except OSError as e:
                last = e
        if not srv:
            raise AuthError("本机开不了登录回调端口（%s）。" % last)
        port = srv.server_address[1]
        verifier = _b64url(secrets.token_bytes(48))
        flow = {"state": secrets.token_urlsafe(24), "nonce": secrets.token_urlsafe(24), "verifier": verifier,
                "redirect_uri": "http://127.0.0.1:%d%s" % (port, CALLBACK_PATH)}
        srv.flow = flow
        srv.timeout = 1
        _login.update({"pending": True, "error": None, "server": srv, "started": time.time()})

    auth = _read("chatgpt-auth.json")
    params = {"response_type": "code", "redirect_uri": flow["redirect_uri"], "scope": SCOPE, "resource": API,
              "state": flow["state"], "nonce": flow["nonce"], "code_challenge_method": "S256",
              "code_challenge": _b64url(hashlib.sha256(verifier.encode("ascii")).digest()),
              "ext_agent_host_id": _host_id()}
    if auth.get("client_id"):
        params["client_id"] = auth["client_id"]
        if auth.get("id_token"):
            params["id_token_hint"] = auth["id_token"]
        if auth.get("email"):
            params["login_hint"] = auth["email"]
    else:
        params["client_id"] = "dynamic_agent_client"
        params["agent_name_hint"] = APP_NAME

    def serve():
        deadline = time.time() + 600       # 10 分钟没登录完就关掉监听
        srv_ = srv
        t = threading.Thread(target=srv_.serve_forever, kwargs={"poll_interval": 0.5}, daemon=True)
        t.start()
        while t.is_alive() and time.time() < deadline:
            t.join(1)
        if t.is_alive():
            srv_.shutdown()
            with _lock:
                if _login.get("server") is srv_:
                    _login.update({"pending": False, "error": "登录超时了，请重新点“登录”。"})
        srv_.server_close()

    threading.Thread(target=serve, daemon=True).start()
    return AUTH_URL + "?" + urllib.parse.urlencode(params, quote_via=urllib.parse.quote)


# --------------------------------------------------------------------------- 令牌
def _token_request(form):
    try:
        _, code, text = reading.http(TOKEN_URL, urllib.parse.urlencode(form),
                                     {"Content-Type": "application/x-www-form-urlencoded",
                                      "Accept": "application/json"}, timeout=60)
    except reading.FetchError as e:
        raise AuthError(str(e))
    try:
        j = json.loads(text)
    except ValueError:
        j = {}
    if code != 200 or not j.get("access_token"):
        e = j.get("error")
        err = e if isinstance(e, str) else ((e or {}).get("code") or "" if isinstance(e, dict) else "")
        desc = j.get("error_description") or ((e or {}).get("message") if isinstance(e, dict) else "") or (text[:160] if not j else "")
        relogin = err in ("invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired",
                          "refresh_token_invalidated", "refresh_token_reused")
        raise AuthError("登录凭证换取失败（HTTP %d %s）%s" % (code, err or "", ("：" + str(desc)[:160]) if desc else ""),
                        code=err, relogin=relogin)
    return j


def _norm_tokens(tok, old):
    now = time.time()
    return {"access_token": tok.get("access_token"),
            "refresh_token": tok.get("refresh_token") or old.get("refresh_token"),
            "scope": tok.get("scope") or old.get("scope") or "",
            "expires_at": now + int(tok.get("expires_in") or 3600),
            "earliest_refresh_at": tok.get("earliest_refresh_at") or 0}


def access_token(force_refresh=False):
    with _lock:
        a = _read("chatgpt-auth.json")
        tok = a.get("tokens") or {}
        if not tok.get("access_token") and not tok.get("refresh_token"):
            raise AuthError("还没有用 ChatGPT 账号登录。", relogin=True)
        if not force_refresh and tok.get("access_token") and tok.get("expires_at", 0) - time.time() > 120:
            return tok["access_token"]
        if not tok.get("refresh_token"):
            raise AuthError("登录已过期，请重新登录 ChatGPT。", relogin=True)
        try:
            new = _token_request({"grant_type": "refresh_token", "client_id": a.get("client_id"),
                                  "refresh_token": tok["refresh_token"], "resource": API})
        except AuthError as e:
            if e.relogin:   # 确认失效才清掉；网络问题不清
                a["tokens"] = {}
                _write("chatgpt-auth.json", a)
                raise AuthError("ChatGPT 登录已失效（%s），请在设置页重新登录。" % (e.code or "expired"), relogin=True)
            raise
        a["tokens"] = _norm_tokens(new, tok)
        _write("chatgpt-auth.json", a)
        return a["tokens"]["access_token"]


def _api(method, path, body=None, timeout=60):
    for attempt in (0, 1):
        t = access_token(force_refresh=attempt == 1)
        try:
            _, code, text = reading.http(API + path, json.dumps(body) if body is not None else None,
                                         {"Authorization": "Bearer " + t, "Content-Type": "application/json",
                                          "Accept": "text/event-stream" if body and body.get("stream") else "application/json"},
                                         timeout=timeout, method=method)
        except reading.FetchError as e:
            raise AuthError(str(e))
        if code == 401 and attempt == 0 and "subscription_sharing_invalid_user" not in text:
            continue      # 令牌可能刚过期，刷新一次再试
        return code, text
    return code, text


def _err_code(text):
    try:
        j = json.loads(text)
        e = j.get("error") if isinstance(j, dict) else None
        if isinstance(e, dict):
            return e.get("code") or e.get("type") or "", e.get("message") or ""
        return (e or ""), (j.get("detail") or j.get("message") or "")
    except (ValueError, AttributeError):
        return "", text[:200]


def _explain(code, err, msg):
    if err in ("subscription_sharing_usage_limit_exceeded", "subscription_sharing_usage_unavailable"):
        a = _read("chatgpt-auth.json")
        a["usage_blocked"] = err
        _write("chatgpt-auth.json", a)
        return "ChatGPT 订阅的额度暂时用完了，先停一下。可以在 ChatGPT 的“设置 → Usage”里查看。"
    if err == "subscription_sharing_user_not_eligible":
        return "这个 ChatGPT 账号暂时不能在第三方应用里用订阅额度（需要 Plus 或 Pro，且在支持的地区）。"
    if err in ("chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context") or code == 401:
        return "登录授权不完整或已失效，请在设置页退出后重新登录 ChatGPT。"
    if code == 404 or err == "model_not_found":
        return "这个模型当前账号用不了，请在设置页换一个模型。"
    return "ChatGPT 接口返回错误（HTTP %d %s）%s" % (code, err, ("：" + msg[:160]) if msg else "")


def list_models():
    code, text = _api("GET", "/models", timeout=40)
    if code != 200:
        err, msg = _err_code(text)
        raise AuthError(_explain(code, err, msg))
    try:
        j = json.loads(text)
    except ValueError:
        raise AuthError("模型列表看不懂：" + text[:160])
    items = j.get("models") if isinstance(j, dict) and isinstance(j.get("models"), list) else (j.get("data") or [])
    out = []
    for m in items:
        if not isinstance(m, dict):
            continue
        if m.get("visibility") not in (None, "list"):
            continue
        slug = m.get("slug") or m.get("id")
        if slug:
            out.append({"slug": slug, "name": m.get("display_name") or slug})
    return out


def respond(model, system, user, timeout=180):
    """调用 Responses API（流式），返回完整文字。"""
    if not model:
        raise AuthError("还没有选 ChatGPT 模型，请在设置页选一个。")
    body = {"model": model, "input": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "store": False, "stream": True}
    code, text = _api("POST", "/responses", body, timeout=timeout)
    if code != 200:
        err, msg = _err_code(text)
        raise AuthError(_explain(code, err, msg))
    parts, done, fail = [], None, None
    for block in text.replace("\r\n", "\n").split("\n\n"):
        data = "\n".join(l[5:].lstrip() for l in block.split("\n") if l.startswith("data:"))
        if not data or data == "[DONE]":
            continue
        try:
            ev = json.loads(data)
        except ValueError:
            continue
        t = ev.get("type")
        if t == "response.output_text.delta":
            parts.append(ev.get("delta") or "")
        elif t == "response.completed":
            done = ev.get("response") or {}
        elif t in ("response.failed", "error"):
            r = ev.get("response") or ev
            e = r.get("error") or {}
            fail = (e.get("code") or "", e.get("message") or "")
        elif t == "response.incomplete":
            fail = ("incomplete", ((ev.get("response") or {}).get("incomplete_details") or {}).get("reason") or "")
    if fail and not done:
        if fail[0] == "incomplete":
            raise AuthError("回答被截断了（%s），可以把并发调小或稍后重试。" % fail[1])
        raise AuthError(_explain(200, fail[0], fail[1]))
    if done is None:
        raise AuthError("ChatGPT 接口没有返回完整结果，请重试。")
    a = _read("chatgpt-auth.json")
    if a.get("usage_blocked"):
        a["usage_blocked"] = ""
        _write("chatgpt-auth.json", a)
    return "".join(parts)
