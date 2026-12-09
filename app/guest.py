"""论文手搓工作台 · 访客入口（把审阅批注界面共享给老师）

主服务只监听本机，里面有 API key、ChatGPT 登录和所有论文，绝不能直接暴露到外网。
开启共享时，这里另起一个只监听 127.0.0.1 的小服务，地址里带一串随机口令（/g/<口令>/），只放行：
  - 指定那一份审阅的读取、它用到的 PDF；
  - 在这份审阅上写批注（作者记成访客填写的称呼），修改、删除访客自己写的批注。
其他一切都是 404。外网链接由 Cloudflare 的临时隧道（cloudflared）转到这个小服务上，
所以只有拿到完整链接的人能进来；在工作台里点「关闭」，口令作废，隧道也一并关掉。
"""
import glob
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

import review

# 访客页面能拿到的静态文件（index.html 会改写成访客版）
STATIC_OK = re.compile(r"^(index\.html|guest\.js|review\.js|style\.css|vendor/pdfjs/[A-Za-z0-9_./-]+)$")
TUNNEL_URL = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com")

CTX = {}          # server.py 传进来：connect, db_lock, pdf_dir, static_dir, mime
STATE = {"httpd": None, "thread": None, "port": None, "token": None, "review_id": None,
         "tunnel": None, "tunnel_url": None, "tunnel_state": "off", "tunnel_msg": "", "log": []}
LOCK = threading.Lock()


class GuestError(Exception):
    def __init__(self, status, msg):
        super().__init__(msg)
        self.status, self.msg = status, msg


# --------------------------------------------------------------------------- cloudflared

def find_cloudflared():
    p = shutil.which("cloudflared")
    if p:
        return p
    if os.name == "nt":
        cands = [os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\WinGet\Links\cloudflared.exe"),
                 os.path.expandvars(r"%ProgramFiles%\cloudflared\cloudflared.exe"),
                 os.path.expandvars(r"%ProgramFiles(x86)%\cloudflared\cloudflared.exe")]
        cands += glob.glob(os.path.expandvars(r"%LOCALAPPDATA%\Microsoft\WinGet\Packages\Cloudflare.cloudflared*\cloudflared.exe"))
    else:
        cands = ["/usr/local/bin/cloudflared", "/opt/homebrew/bin/cloudflared", "/usr/bin/cloudflared"]
    cands.append(os.path.join(os.path.dirname(os.path.abspath(sys.argv[0] or ".")), "cloudflared.exe" if os.name == "nt" else "cloudflared"))
    for c in cands:
        if c and os.path.isfile(c):
            return c
    return None


def _start_tunnel(port):
    exe = find_cloudflared()
    if not exe:
        STATE.update(tunnel_state="missing", tunnel_msg="没找到 cloudflared")
        return
    kw = {}
    if os.name == "nt":
        kw["creationflags"] = 0x08000000   # CREATE_NO_WINDOW：不弹黑窗口
    try:
        proc = subprocess.Popen([exe, "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:%d" % port],
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, **kw)
    except OSError as e:
        STATE.update(tunnel_state="error", tunnel_msg="cloudflared 启动失败：%s" % e)
        return
    STATE.update(tunnel=proc, tunnel_state="starting", tunnel_msg="正在连接 Cloudflare…", tunnel_url=None, log=[])

    def pump():
        for raw in iter(proc.stdout.readline, b""):
            line = raw.decode("utf-8", "replace").rstrip()
            STATE["log"] = (STATE["log"] + [line])[-30:]
            m = TUNNEL_URL.search(line)
            if m and STATE.get("tunnel") is proc and not STATE.get("tunnel_url"):
                STATE.update(tunnel_url=m.group(0), tunnel_state="on", tunnel_msg="")
        if STATE.get("tunnel") is proc:
            tail = " / ".join(l for l in STATE["log"][-3:] if l)[-300:]
            STATE.update(tunnel_state="error", tunnel_url=None,
                         tunnel_msg="隧道断开了" + ("：" + tail if tail else "") + "。可以点「重新连接」。")

    threading.Thread(target=pump, daemon=True).start()


def _stop_tunnel():
    proc = STATE.get("tunnel")
    STATE.update(tunnel=None, tunnel_url=None, tunnel_state="off", tunnel_msg="")
    if proc and proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=5)
        except Exception:  # noqa
            try:
                proc.kill()
            except Exception:  # noqa
                pass


# --------------------------------------------------------------------------- 开关

def status():
    on = bool(STATE["httpd"])
    out = {"on": on, "review_id": STATE["review_id"], "tunnel": STATE["tunnel_state"], "tunnel_msg": STATE["tunnel_msg"],
           "cloudflared": bool(find_cloudflared())}
    if on:
        path = "/g/%s/#review" % STATE["token"]
        out["local_url"] = "http://127.0.0.1:%d%s" % (STATE["port"], path)
        out["port"] = STATE["port"]
        out["public_url"] = (STATE["tunnel_url"] + path) if STATE["tunnel_url"] else None
    return out


def start(review_id, tunnel=True):
    with LOCK:
        with CTX["db_lock"]:
            con = CTX["connect"]()
            try:
                review.get_review_row(con, review_id)
            finally:
                con.close()
        if STATE["httpd"]:
            STATE["review_id"] = review_id       # 换一份审阅共享：口令不变
        else:
            httpd = None
            for port in range(8790, 8830):
                try:
                    httpd = ThreadingHTTPServer(("127.0.0.1", port), GuestHandler)
                    break
                except OSError:
                    continue
            if not httpd:
                raise GuestError(500, "找不到空闲端口来开访客入口")
            httpd.daemon_threads = True
            t = threading.Thread(target=httpd.serve_forever, daemon=True)
            t.start()
            STATE.update(httpd=httpd, thread=t, port=httpd.server_address[1], token=secrets.token_urlsafe(12), review_id=review_id)
        if tunnel and STATE["tunnel_state"] in ("off", "missing", "error"):
            _stop_tunnel()
            _start_tunnel(STATE["port"])
    return status()


def stop():
    with LOCK:
        _stop_tunnel()
        httpd = STATE["httpd"]
        STATE.update(httpd=None, thread=None, port=None, token=None, review_id=None)
        if httpd:
            threading.Thread(target=lambda: (httpd.shutdown(), httpd.server_close()), daemon=True).start()
    return status()


def route(method, parts, read_body):
    """主服务 /api/guest…（只有本机能访问）。"""
    if parts == ["guest"] and method == "GET":
        return status()
    if parts == ["guest", "start"] and method == "POST":
        b = read_body()
        try:
            rid = int(b.get("review_id"))
        except (TypeError, ValueError):
            raise GuestError(400, "要共享哪一份审阅？")
        return start(rid, tunnel=b.get("tunnel", True) is not False)
    if parts == ["guest", "stop"] and method == "POST":
        return stop()
    return None


# --------------------------------------------------------------------------- 访客服务

def _review_keys(con, rid):
    keys = set()
    for r in con.execute("SELECT en_pdf, zh_pdf FROM review_rounds WHERE review_id=?", (rid,)):
        keys.add(r["en_pdf"]); keys.add(r["zh_pdf"])
    return keys


def guest_page():
    with open(os.path.join(CTX["static_dir"], "index.html"), encoding="utf-8") as f:
        html = f.read()
    html = html.replace("<body", '<body class="guest" data-view="review"', 1)
    html = html.replace('<script src="vendor/katex/katex.min.js"></script>', "")
    html = html.replace('<link rel="stylesheet" href="vendor/katex/katex.min.css">', "")
    html = html.replace('<script src="app.js"></script>', '<script src="guest.js"></script>')
    for s in ("pdflayout.js", "read.js", "align.js"):
        html = html.replace('<script src="%s"></script>' % s, "")
    return html.encode("utf-8")


class GuestHandler(BaseHTTPRequestHandler):
    server_version = "PaperWorkbenchGuest"

    def log_message(self, fmt, *args):
        pass

    def _send(self, data, ctype, status=200, cache="no-cache"):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Robots-Tag", "noindex")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _json(self, obj, status=200):
        self._send(json.dumps(obj, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8", status)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 1024 * 1024:
            raise GuestError(413, "内容太大了")
        try:
            return json.loads((self.rfile.read(n) if n else b"{}").decode("utf-8") or "{}")
        except ValueError:
            raise GuestError(400, "请求格式不对")

    def _name(self):
        n = unquote(self.headers.get("X-Guest-Name") or "").strip()
        n = re.sub(r"[\x00-\x1f<>]", "", n)[:40]
        if not n:
            raise GuestError(400, "请先填写您的称呼")
        return n

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def do_DELETE(self):
        self._dispatch("DELETE")

    def _dispatch(self, method):
        try:
            token, rid = STATE.get("token"), STATE.get("review_id")
            path = urlparse(self.path).path
            m = re.match(r"^/g/([A-Za-z0-9_-]+)(/.*)?$", path)
            if not token or not m or not secrets.compare_digest(m.group(1), token):
                return self._json({"error": "这个链接已经失效了"}, 404)
            rest = m.group(2) or ""
            if rest == "":
                self.send_response(301)
                self.send_header("Location", "/g/%s/" % token)
                self.end_headers()
                return
            rest = rest[1:]
            if not rest.startswith("api/"):
                if method != "GET":
                    return self._json({"error": "not found"}, 404)
                rel = rest or "index.html"
                if not STATIC_OK.match(rel) or ".." in rel:
                    return self._json({"error": "not found"}, 404)
                if rel == "index.html":
                    return self._send(guest_page(), "text/html; charset=utf-8")
                full = os.path.normpath(os.path.join(CTX["static_dir"], rel))
                if not full.startswith(CTX["static_dir"]) or not os.path.isfile(full):
                    return self._json({"error": "not found"}, 404)
                with open(full, "rb") as f:
                    data = f.read()
                return self._send(data, CTX["mime"].get(os.path.splitext(full)[1], "application/octet-stream"))
            parts = [p for p in rest[4:].split("/") if p]
            res = self._api(method, parts, rid)
            if res is None:
                return self._json({"error": "访客不能做这个操作"}, 404)
            if isinstance(res, tuple):
                return self._send(res[0], res[1], cache="private, max-age=3600")
            return self._json(res)
        except (GuestError, review.ReviewError) as e:
            return self._json({"error": e.msg}, e.status)
        except Exception as e:  # noqa
            import traceback
            traceback.print_exc()
            return self._json({"error": "服务出错了"}, 500)

    def _api(self, method, parts, rid):
        q = {}
        query = urlparse(self.path).query
        for kv in query.split("&") if query else []:
            k, _, v = kv.partition("=")
            q[k] = unquote(v)
        if parts == ["guest", "me"] and method == "GET":
            return {"guest": True}
        # PDF：只给这份审阅用到的
        if method == "GET" and len(parts) == 2 and parts[0] == "pdf":
            key = parts[1]
            with CTX["db_lock"]:
                con = CTX["connect"]()
                try:
                    ok = key in _review_keys(con, rid)
                finally:
                    con.close()
            path = os.path.join(CTX["pdf_dir"], key)
            if not ok or not re.fullmatch(r"[A-Za-z0-9._\-]+\.pdf", key) or not os.path.isfile(path):
                raise GuestError(404, "找不到这个 PDF")
            with open(path, "rb") as f:
                return (f.read(), "application/pdf")
        with CTX["db_lock"]:
            con = CTX["connect"]()
            try:
                res = self._api_db(con, method, parts, q, rid)
                con.commit()
                return res
            finally:
                con.close()

    def _api_db(self, con, method, parts, q, rid):
        if parts == ["reviews"] and method == "GET":
            return {"reviews": [r for r in review.list_reviews(con) if r["id"] == rid]}
        if len(parts) == 2 and parts[0] == "reviews" and method == "GET":
            if parts[1] != str(rid):
                raise GuestError(404, "找不到这份审阅")
            return review.review_payload(con, rid, int(q["round"]) if q.get("round", "").isdigit() else None)
        if parts == ["annotations"] and method == "POST":
            name = self._name()
            b = self._body()
            rnd = con.execute("SELECT review_id FROM review_rounds WHERE id=?", (b.get("round_id"),)).fetchone()
            if not rnd or rnd["review_id"] != rid:
                raise GuestError(404, "找不到这一轮")
            a = review.add_annotation(con, b)
            con.execute("UPDATE annotations SET author=? WHERE id=?", (name, a["id"]))
            a["author"] = name
            return a
        if len(parts) == 2 and parts[0] == "annotations" and parts[1].isdigit() and method in ("POST", "DELETE"):
            name = self._name()
            aid = int(parts[1])
            a = con.execute("SELECT review_id, author FROM annotations WHERE id=?", (aid,)).fetchone()
            if not a or a["review_id"] != rid:
                raise GuestError(404, "找不到这条批注")
            if (a["author"] or "") != name:
                raise GuestError(403, "只能修改您自己写的批注")
            if method == "DELETE":
                con.execute("DELETE FROM annotations WHERE id=?", (aid,))
                return {"ok": True}
            b = self._body()
            return review.update_annotation(con, aid, {k: b[k] for k in ("note", "kind") if k in b})
        return None
