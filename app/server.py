#!/usr/bin/env python3
"""论文手搓工作台 · 本地服务

只用 Python 标准库：http.server 托管页面和接口，sqlite3 保存初稿、修改稿和修改轨迹。

    python app/server.py              # 启动并自动打开浏览器
    python app/server.py --no-browser --port 8765 --db path/to/workbench.db
"""
import argparse
import difflib
import json
import os
import re
import sqlite3
import sys
import threading
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import reading  # noqa: E402  论文阅读模式：arXiv 抓取与翻译
import chatgpt_auth  # noqa: E402  用 ChatGPT 账号登录，翻译用订阅额度
import review  # noqa: E402  审阅批注模式：中英 PDF 对照、批注、审阅包
import guest  # noqa: E402  把审阅界面共享给老师：带口令的访客入口 + Cloudflare 临时隧道

VERSION = "0.6.0"
APP_DIR = os.path.dirname(os.path.abspath(__file__))
if getattr(sys, "frozen", False):
    # 打包成可执行文件（PyInstaller）时：页面资源在解包目录，数据放在可执行文件旁边
    STATIC_DIR = os.path.join(getattr(sys, "_MEIPASS", APP_DIR), "static")
    ROOT_DIR = os.path.dirname(os.path.abspath(sys.executable))
else:
    STATIC_DIR = os.path.join(APP_DIR, "static")
    ROOT_DIR = os.path.dirname(APP_DIR)
DEFAULT_DB = os.path.join(ROOT_DIR, "data", "workbench.db")
EXPORT_DIR = os.path.join(ROOT_DIR, "exports")

# --------------------------------------------------------------------------- 数据库

SCHEMA = """
CREATE TABLE IF NOT EXISTS documents (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  source_name TEXT,
  source_text TEXT,              -- 导入时的原始全文，便于以后重新切分
  created_at TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS paragraphs (
  id INTEGER PRIMARY KEY,
  doc_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  heading TEXT,                  -- 段前的 Markdown 标题（可空），右栏当前文字
  heading_ai TEXT,               -- 标题的 AI 原文
  heading_level INTEGER,
  kind TEXT NOT NULL DEFAULT 'text'   -- text：正常切句；verbatim：代码块、公式块，整段一个单元
);
CREATE TABLE IF NOT EXISTS units (     -- 架构文档中的 documents 表：每个单元的 AI 原文与当前文本
  id INTEGER PRIMARY KEY,
  doc_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  para_id INTEGER NOT NULL REFERENCES paragraphs(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,          -- 全文顺序
  ai_text TEXT NOT NULL,         -- 左栏：AI 初稿，永不修改
  cur_text TEXT NOT NULL,        -- 右栏：我的修改稿
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS traces (    -- 每次写入右栏都记一条
  id INTEGER PRIMARY KEY,
  doc_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  unit_kind TEXT NOT NULL,       -- sent | para | heading（heading 时 unit_ids 为空，段落 id 在 meta.heading）
  unit_ids TEXT NOT NULL,        -- JSON 数组：涉及的句子 id
  ai_text TEXT,                  -- 该单元的 AI 原文
  before_text TEXT,              -- 写入前右栏的文字
  after_text TEXT,               -- 你最终写下的文字
  context_before TEXT,           -- 上下文快照（前一句 / 前一段）
  context_after TEXT,
  kind TEXT NOT NULL,            -- manual 自主修改 | restore 恢复原文 | undo 撤销
  meta TEXT,                     -- JSON：{"units": {id: [before, after]}}，用于撤销
  ref_trace INTEGER,             -- undo 指向被撤销的那条
  undone INTEGER NOT NULL DEFAULT 0,
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE INDEX IF NOT EXISTS ix_units_doc ON units(doc_id, idx);
CREATE INDEX IF NOT EXISTS ix_paras_doc ON paragraphs(doc_id, idx);
CREATE INDEX IF NOT EXISTS ix_traces_doc ON traces(doc_id, id);
"""

DB_PATH = DEFAULT_DB
PDF_DIR = os.path.join(ROOT_DIR, "data", "pdfs")
_db_lock = threading.Lock()


def now():
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def connect():
    con = sqlite3.connect(DB_PATH, timeout=10)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys = ON")
    return con


def init_db():
    os.makedirs(os.path.dirname(os.path.abspath(DB_PATH)), exist_ok=True)
    con = connect()
    con.executescript(SCHEMA)
    cols = {r[1] for r in con.execute("PRAGMA table_info(paragraphs)")}
    if "heading_ai" not in cols:  # v0.1 的数据文件：补上标题原文列
        con.execute("ALTER TABLE paragraphs ADD COLUMN heading_ai TEXT")
        con.execute("UPDATE paragraphs SET heading_ai = heading")
    # v0.3：论文阅读模式。documents.kind 区分初稿（draft）和阅读的论文（reading）；译文单独存，不碰原有字段
    for table, col, decl in (("documents", "kind", "TEXT NOT NULL DEFAULT 'draft'"), ("documents", "meta", "TEXT"),
                             ("paragraphs", "heading_trans", "TEXT"), ("paragraphs", "extra", "TEXT"),
                             ("units", "trans_text", "TEXT"), ("units", "trans_by", "TEXT"),
                             ("units", "anchor", "TEXT"),    # PDF 模式：这句在页面上的位置
                             # v0.6：论文库。分级（精读/泛读/存档）、阅读状态、标签、笔记、最近打开时间
                             ("documents", "grade", "TEXT"), ("documents", "status", "TEXT"),
                             ("documents", "tags", "TEXT"), ("documents", "notes", "TEXT"),
                             ("documents", "opened_at", "TEXT"),
                             # 会议 / 期刊：JSON {name, type, full, src}；NULL = 还没查过，{} = 查过但没有（预印本）
                             ("documents", "venue", "TEXT")):
        if col not in {r[1] for r in con.execute("PRAGMA table_info(%s)" % table)}:
            con.execute("ALTER TABLE %s ADD COLUMN %s %s" % (table, col, decl))
    review.init(con)   # 审阅批注模式的表（独立于上面几张）
    con.execute("PRAGMA user_version = 4")
    con.commit()
    con.close()


# --------------------------------------------------------------------------- 切分

CJK = re.compile(r"[　-〿一-鿿＀-￯]")
ABBR = {
    "e.g", "i.e", "et al", "al", "etc", "fig", "figs", "eq", "eqs", "vs", "cf", "sec", "secs",
    "tab", "no", "nos", "dr", "mr", "ms", "prof", "approx", "resp", "ref", "refs", "ch",
    "vol", "pp", "p", "thm", "lem", "def", "alg", "app", "appx", "st", "jr", "inc", "ltd",
}
_BOUNDARY = re.compile(r"([.!?]+[\"'”’)\]]*)(\s+)|([。！？]+[”’」』）)]*)\s*")
# 不在这些片段内部断句：公式 $…$ $$…$$ \(…\) \[…\]、加粗 **…**、行内代码 `…`
_PROTECT = re.compile(r"\$\$.+?\$\$|(?<!\\)\$[^$\n]+?(?<!\\)\$|\\\(.+?\\\)|\\\[.+?\\\]|\*\*.+?\*\*|`[^`]+`")


def _protected(text):
    return [(m.start(), m.end()) for m in _PROTECT.finditer(text)]


def split_sentences(text):
    text = re.sub(r"\s+", " ", text).strip()
    if not text:
        return []
    out, start = [], 0
    spans = _protected(text)
    for m in _BOUNDARY.finditer(text):
        pos = m.start()
        if any(a <= pos < b for a, b in spans):
            continue
        if m.group(1):
            end, nxt = m.end(1), m.end()
            if nxt >= len(text) or text[nxt].islower():
                continue
            before = text[start:m.start(1)]
            word = re.split(r"\s", before)[-1].lower() if before else ""
            word = word.lstrip("([\"'")
            if m.group(1).startswith(".") and (
                word in ABBR or " ".join(before.lower().split()[-2:]) in ABBR
                or re.fullmatch(r"[a-z]", word)  # 姓名缩写 J.
                or re.fullmatch(r"(?:[a-z]\.)+[a-z]", word)  # e.g / i.e 的变体
            ):
                continue
        else:
            end, nxt = m.end(3), m.end()
        piece = text[start:end].strip()
        if piece:
            out.append(piece)
        start = nxt
    tail = text[start:].strip()
    if tail:
        out.append(tail)
    return out


def join_sentences(sents):
    out = ""
    for s in sents:
        if not s:
            continue
        if out and not (CJK.search(out[-1]) or CJK.search(s[0])):
            out += " "
        out += s
    return out


def join_lines(lines):
    out = ""
    for ln in lines:
        ln = ln.strip()
        if not ln:
            continue
        if out and not (CJK.search(out[-1]) and CJK.search(ln[0])):
            out += " "
        out += ln
    return out


def parse_draft(text):
    """把纯文本 / Markdown 初稿切成段落，返回 [{heading, level, kind, sents}]。"""
    text = text.replace("\r\n", "\n").replace("\r", "\n").lstrip("﻿")
    lines = text.split("\n")
    paras, buf, heading = [], [], None

    def flush(kind="text", raw=None):
        nonlocal buf, heading
        if kind == "verbatim":
            paras.append({"heading": heading and heading[1], "level": heading and heading[0],
                          "kind": "verbatim", "sents": [raw]})
            heading = None
        elif buf:
            body = join_lines(buf)
            paras.append({"heading": heading and heading[1], "level": heading and heading[0],
                          "kind": "text", "sents": split_sentences(body)})
            heading = None
        buf = []

    i = 0
    while i < len(lines):
        ln = lines[i]
        s = ln.strip()
        fence = s[:3] if s.startswith(("```", "~~~")) else ("$$" if s.startswith("$$") else None)
        if fence:
            flush()
            block = [ln]
            closed = fence == "$$" and len(s) > 2 and s.endswith("$$")
            i += 1
            while not closed and i < len(lines):
                block.append(lines[i])
                if lines[i].strip().startswith(fence) or (fence == "$$" and lines[i].strip().endswith("$$")):
                    closed = True
                i += 1
            flush("verbatim", "\n".join(block).strip())
            continue
        m = re.match(r"^(#{1,6})\s+(.*)$", s)
        if m:
            flush()
            if heading:  # 连续两个标题：前一个单独成段
                paras.append({"heading": heading[1], "level": heading[0], "kind": "text", "sents": []})
            heading = (len(m.group(1)), m.group(2).strip())
        elif not s:
            flush()
        else:
            buf.append(s)
        i += 1
    flush()
    if heading:
        paras.append({"heading": heading[1], "level": heading[0], "kind": "text", "sents": []})
    return paras


def align_to_units(new_text, n, kind="text"):
    """段落改写后，把新文字分配回原来的 n 个句子单元（多出的并入最后一句，少的留空）。"""
    if n == 0:
        return []
    new = [new_text.strip()] if kind == "verbatim" else split_sentences(new_text)
    if len(new) <= n:
        return new + [""] * (n - len(new))
    return new[: n - 1] + [join_sentences(new[n - 1:])]


def change_ratio(a, b):
    a, b = (a or "").split(), (b or "").split()
    if not a and not b:
        return 0.0
    return round(1 - difflib.SequenceMatcher(None, a, b, autojunk=False).ratio(), 3)


# --------------------------------------------------------------------------- 数据访问

class ApiError(Exception):
    def __init__(self, status, msg):
        super().__init__(msg)
        self.status, self.msg = status, msg


def get_doc_row(con, doc_id):
    row = con.execute("SELECT * FROM documents WHERE id=?", (doc_id,)).fetchone()
    if not row:
        raise ApiError(404, "找不到这份初稿")
    return row


def para_payload(con, p):
    units = con.execute("SELECT id, idx, ai_text, cur_text, trans_text, trans_by, anchor FROM units WHERE para_id=? ORDER BY idx",
                        (p["id"],)).fetchall()
    return {
        "id": p["id"], "idx": p["idx"], "heading": p["heading"], "heading_ai": p["heading_ai"],
        "heading_level": p["heading_level"],
        "kind": p["kind"],
        "heading_trans": p["heading_trans"],
        "extra": json.loads(p["extra"]) if p["extra"] else None,
        "units": [{"id": u["id"], "idx": u["idx"], "ai": u["ai_text"], "cur": u["cur_text"], "trans": u["trans_text"],
                   "trans_by": u["trans_by"], "anchor": json.loads(u["anchor"]) if u["anchor"] else None} for u in units],
    }


def doc_stats(con, doc_id):
    total, edited = con.execute(
        "SELECT COUNT(*), COALESCE(SUM(cur_text <> ai_text), 0) FROM units WHERE doc_id=?", (doc_id,)).fetchone()
    traces = con.execute("SELECT COUNT(*) FROM traces WHERE doc_id=? AND kind <> 'undo' AND undone=0",
                         (doc_id,)).fetchone()[0]
    return {"units": total, "edited": edited, "traces": traces}


def doc_payload(con, doc_id):
    d = get_doc_row(con, doc_id)
    paras = con.execute("SELECT * FROM paragraphs WHERE doc_id=? ORDER BY idx", (doc_id,)).fetchall()
    return {
        "id": d["id"], "title": d["title"], "source_name": d["source_name"],
        "kind": d["kind"] or "draft", "meta": json.loads(d["meta"]) if d["meta"] else None,
        "created_at": d["created_at"], "updated_at": d["updated_at"],
        "paragraphs": [para_payload(con, p) for p in paras],
        "stats": doc_stats(con, doc_id),
        "lib": lib_payload(d) if (d["kind"] or "draft") == "reading" else None,
    }


# --------------------------------------------------------------------------- 论文库（分级、状态、标签、笔记）

GRADES = ("deep", "skim", "archive")        # 精读 / 泛读 / 存档；None = 还没分级
STATUSES = ("todo", "reading", "done")      # 待读 / 在读 / 已读


def lib_payload(r):
    try:
        tags = json.loads(r["tags"]) if r["tags"] else []
    except ValueError:
        tags = []
    try:
        venue = json.loads(r["venue"]) if r["venue"] else None
    except ValueError:
        venue = None
    return {"grade": r["grade"] if r["grade"] in GRADES else None, "venue": venue,
            "status": r["status"] if r["status"] in STATUSES else "reading",
            "tags": tags, "notes": r["notes"] or "", "opened_at": r["opened_at"]}


def clean_tags(raw):
    if isinstance(raw, str):
        raw = re.split(r"[,，;；\n]+", raw)
    out = []
    for t in raw or []:
        t = re.sub(r"\s+", " ", str(t)).strip().lstrip("#")[:40]
        if t and t.lower() not in {x.lower() for x in out}:
            out.append(t)
    return out[:20]


def update_lib(con, doc_id, body):
    d = get_doc_row(con, doc_id)
    if (d["kind"] or "draft") != "reading":
        raise ApiError(400, "只有阅读列表里的论文能分级")
    sets = {}
    if "grade" in body:
        g = body.get("grade") or None
        if g is not None and g not in GRADES:
            raise ApiError(400, "分级只能是 精读、泛读、存档 或不分级")
        sets["grade"] = g
    if "status" in body:
        st = body.get("status")
        if st not in STATUSES:
            raise ApiError(400, "状态只能是 待读、在读、已读")
        sets["status"] = st
    if "tags" in body:
        sets["tags"] = json.dumps(clean_tags(body.get("tags")), ensure_ascii=False)
    if "notes" in body:
        sets["notes"] = str(body.get("notes") or "")[:5000]
    if "venue" in body:   # 手动填写；空字符串 = 预印本 / 没有发表
        name = re.sub(r"\s+", " ", str(body.get("venue") or "")).strip()[:80]
        typ = body.get("venue_type") if body.get("venue_type") in ("conf", "journal", "other") else None
        if name and not typ:
            auto = reading.short_venue(name) or {}
            typ = auto.get("type") if auto.get("name") == name else None
        sets["venue"] = json.dumps({"name": name, "type": typ or "other", "full": name, "src": "manual"} if name
                                   else {"src": "manual"}, ensure_ascii=False)
    if body.get("venue_reset"):
        sets["venue"] = None
    if body.get("opened"):
        sets["opened_at"] = now()
    if sets:
        con.execute("UPDATE documents SET %s WHERE id=?" % ", ".join(k + "=?" for k in sets),
                    list(sets.values()) + [doc_id])
    return lib_payload(get_doc_row(con, doc_id))


def lookup_doc_venue(doc_id):
    """联网查会议 / 期刊（arXiv → DBLP → Semantic Scholar），查到存起来，查不到记成预印本。"""
    _locked(get_translate_config)  # 载入代理设置

    def load(con):
        d = get_doc_row(con, doc_id)
        if (d["kind"] or "draft") != "reading":
            raise ApiError(400, "只有阅读列表里的论文能查会议 / 期刊")
        return d["title"], (json.loads(d["meta"]) if d["meta"] else {}).get("id")
    title, aid = _locked(load)
    try:
        v = reading.lookup_venue(aid, title)
    except reading.FetchError as e:
        raise ApiError(502, str(e))

    def save(con):
        cur = get_doc_row(con, doc_id)
        old = json.loads(cur["venue"]) if cur["venue"] else None
        if old and old.get("src") == "manual":   # 查的时候用户手动填了，以手填为准
            return lib_payload(cur)
        con.execute("UPDATE documents SET venue=? WHERE id=?", (json.dumps(v or {}, ensure_ascii=False), doc_id))
        return lib_payload(get_doc_row(con, doc_id))
    return _locked(save)


def carry_library(con, old_id, new_id):
    """重新识别原文会换一个新的文档 id，分级、状态、标签、笔记、会议期刊跟着搬过去。"""
    con.execute("""UPDATE documents SET (grade, status, tags, notes, opened_at, created_at, venue) =
                   (SELECT grade, status, tags, notes, opened_at, created_at, venue FROM documents WHERE id=?) WHERE id=?""",
                (old_id, new_id))


def list_docs(con, kind="draft"):
    rows = con.execute("""
        SELECT d.id, d.title, d.created_at, d.updated_at, COALESCE(d.kind, 'draft') AS kind,
               (SELECT COUNT(*) FROM units u WHERE u.doc_id=d.id) AS units,
               (SELECT COALESCE(SUM(u.cur_text <> u.ai_text),0) FROM units u WHERE u.doc_id=d.id) AS edited,
               (SELECT COUNT(u.trans_text) FROM units u WHERE u.doc_id=d.id) AS translated
        FROM documents d WHERE COALESCE(d.kind, 'draft')=? ORDER BY d.updated_at DESC, d.id DESC""", (kind,)).fetchall()
    if kind != "reading":
        return [dict(r) for r in rows]
    out = []
    for r in rows:
        x = dict(r)
        full = con.execute("SELECT * FROM documents WHERE id=?", (r["id"],)).fetchone()
        m = json.loads(full["meta"]) if full["meta"] else {}
        x["translatable"] = con.execute(
            "SELECT COUNT(*) FROM units u JOIN paragraphs p ON p.id=u.para_id WHERE u.doc_id=? AND p.kind<>'verbatim'",
            (r["id"],)).fetchone()[0]
        x["translated"] = con.execute(
            "SELECT COUNT(*) FROM units u JOIN paragraphs p ON p.id=u.para_id WHERE u.doc_id=? AND p.kind<>'verbatim' "
            "AND u.trans_text IS NOT NULL", (r["id"],)).fetchone()[0]
        x.update({"arxiv": m.get("id"), "authors": (m.get("authors") or [])[:12], "n_authors": len(m.get("authors") or []),
                  "published": m.get("published"), "pages": m.get("pages"), "abstract": (m.get("abstract") or "")[:600],
                  "lib": lib_payload(full)})
        out.append(x)
    return out


def create_doc(con, title, text, source_name=None):
    if not text or not text.strip():
        raise ApiError(400, "初稿是空的")
    paras = parse_draft(text)
    if not any(p["sents"] for p in paras):
        raise ApiError(400, "没有找到可切分的正文")
    if not title:
        first = next((p["heading"] for p in paras if p["heading"]), None)
        title = first or (os.path.splitext(source_name)[0] if source_name else "未命名初稿")
    t = now()
    cur = con.execute("INSERT INTO documents(title, source_name, source_text, created_at, updated_at) VALUES (?,?,?,?,?)",
                      (title[:200], source_name, text, t, t))
    doc_id = cur.lastrowid
    uidx = 0
    for pi, p in enumerate(paras):
        pid = con.execute("INSERT INTO paragraphs(doc_id, idx, heading, heading_ai, heading_level, kind) VALUES (?,?,?,?,?,?)",
                          (doc_id, pi, p["heading"], p["heading"], p["level"], p["kind"])).lastrowid
        for s in p["sents"]:
            con.execute("INSERT INTO units(doc_id, para_id, idx, ai_text, cur_text, updated_at) VALUES (?,?,?,?,?,?)",
                        (doc_id, pid, uidx, s, s, t))
            uidx += 1
    return doc_id


def para_text(units, field="cur_text"):
    return join_sentences([u[field] for u in units])


def neighbour_context(con, doc_id, unit_kind, anchor):
    """上下文快照：句模式取前后各一句，段模式取前后各一段（右栏当前文字）。"""
    if unit_kind == "sent":
        prev = con.execute("SELECT cur_text FROM units WHERE doc_id=? AND idx<? AND cur_text<>'' ORDER BY idx DESC LIMIT 1",
                           (doc_id, anchor)).fetchone()
        nxt = con.execute("SELECT cur_text FROM units WHERE doc_id=? AND idx>? AND cur_text<>'' ORDER BY idx LIMIT 1",
                          (doc_id, anchor)).fetchone()
        return (prev[0] if prev else ""), (nxt[0] if nxt else "")
    out = []
    for op, order in (("<", "DESC"), (">", "ASC")):
        p = con.execute(f"SELECT id FROM paragraphs WHERE doc_id=? AND idx{op}? ORDER BY idx {order} LIMIT 1",
                        (doc_id, anchor)).fetchone()
        if p:
            us = con.execute("SELECT cur_text FROM units WHERE para_id=? ORDER BY idx", (p[0],)).fetchall()
            out.append(para_text(us))
        else:
            out.append("")
    return out[0], out[1]


def trace_payload(r):
    d = dict(r)
    d["unit_ids"] = json.loads(d["unit_ids"])
    for k in ("meta",):
        if d.get(k):
            d[k] = json.loads(d[k])
    d["change"] = change_ratio(d["before_text"], d["after_text"])
    return d


def apply_edit(con, doc_id, body):
    get_doc_row(con, doc_id)
    unit_kind = body.get("unit_kind")
    unit_id = body.get("unit_id")
    kind = body.get("kind", "manual")
    if kind not in ("manual", "restore"):
        raise ApiError(400, "未知的修改类型")
    text = (body.get("text") or "").strip()
    t = now()

    if unit_kind == "sent":
        u = con.execute("SELECT * FROM units WHERE id=? AND doc_id=?", (unit_id, doc_id)).fetchone()
        if not u:
            raise ApiError(404, "找不到这一句")
        if kind == "restore":
            text = u["ai_text"]
        changes = {u["id"]: (u["cur_text"], text)}
        para_id, ai, before, after = u["para_id"], u["ai_text"], u["cur_text"], text
        ctx = neighbour_context(con, doc_id, "sent", u["idx"])
    elif unit_kind == "para":
        p = con.execute("SELECT * FROM paragraphs WHERE id=? AND doc_id=?", (unit_id, doc_id)).fetchone()
        if not p:
            raise ApiError(404, "找不到这一段")
        us = con.execute("SELECT * FROM units WHERE para_id=? ORDER BY idx", (p["id"],)).fetchall()
        if not us:
            raise ApiError(400, "这一段只有标题，没有正文")
        new = [x["ai_text"] for x in us] if kind == "restore" else align_to_units(text, len(us), p["kind"])
        changes = {x["id"]: (x["cur_text"], n) for x, n in zip(us, new)}
        para_id, ai, before = p["id"], para_text(us, "ai_text"), para_text(us)
        after = join_sentences(new)
        ctx = neighbour_context(con, doc_id, "para", p["idx"])
    elif unit_kind == "heading":
        return edit_heading(con, doc_id, unit_id, text, kind, t)
    else:
        raise ApiError(400, "unit_kind 只能是 sent、para 或 heading")

    trace = None
    if any(b != a for b, a in changes.values()):
        for uid, (_, a) in changes.items():
            con.execute("UPDATE units SET cur_text=?, updated_at=? WHERE id=?", (a, t, uid))
        tid = con.execute(
            """INSERT INTO traces(doc_id, unit_kind, unit_ids, ai_text, before_text, after_text, context_before,
                                  context_after, kind, meta, created_at)
               VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
            (doc_id, unit_kind, json.dumps(list(changes.keys())), ai, before, after, ctx[0], ctx[1], kind,
             json.dumps({"units": {str(k): list(v) for k, v in changes.items()}}, ensure_ascii=False), t)).lastrowid
        con.execute("UPDATE documents SET updated_at=? WHERE id=?", (t, doc_id))
        trace = trace_payload(con.execute("SELECT * FROM traces WHERE id=?", (tid,)).fetchone())
    p = con.execute("SELECT * FROM paragraphs WHERE id=?", (para_id,)).fetchone()
    return {"paragraph": para_payload(con, p), "trace": trace, "stats": doc_stats(con, doc_id)}


def edit_heading(con, doc_id, para_id, text, kind, t):
    p = con.execute("SELECT * FROM paragraphs WHERE id=? AND doc_id=?", (para_id, doc_id)).fetchone()
    if not p or p["heading"] is None:
        raise ApiError(404, "找不到这个标题")
    if kind == "restore":
        text = p["heading_ai"] or p["heading"]
    text = re.sub(r"\s+", " ", text).strip().lstrip("#").strip()
    if not text:
        raise ApiError(400, "标题不能为空，想换回原来的可以点“恢复 AI 原文”")
    trace = None
    if text != p["heading"]:
        con.execute("UPDATE paragraphs SET heading=? WHERE id=?", (text, p["id"]))
        tid = con.execute(
            """INSERT INTO traces(doc_id, unit_kind, unit_ids, ai_text, before_text, after_text, kind, meta,
                                  created_at) VALUES (?,?,?,?,?,?,?,?,?)""",
            (doc_id, "heading", "[]", p["heading_ai"], p["heading"], text, kind,
             json.dumps({"heading": {"para_id": p["id"], "before": p["heading"], "after": text}}, ensure_ascii=False),
             t)).lastrowid
        con.execute("UPDATE documents SET updated_at=? WHERE id=?", (t, doc_id))
        trace = trace_payload(con.execute("SELECT * FROM traces WHERE id=?", (tid,)).fetchone())
    p = con.execute("SELECT * FROM paragraphs WHERE id=?", (p["id"],)).fetchone()
    return {"paragraph": para_payload(con, p), "trace": trace, "stats": doc_stats(con, doc_id)}


def undo_last(con, doc_id):
    get_doc_row(con, doc_id)
    r = con.execute("SELECT * FROM traces WHERE doc_id=? AND kind<>'undo' AND undone=0 ORDER BY id DESC LIMIT 1",
                    (doc_id,)).fetchone()
    if not r:
        raise ApiError(400, "没有可以撤销的修改")
    full_meta = json.loads(r["meta"] or "{}")
    meta = full_meta.get("units", {})
    t = now()
    para_ids = set()
    h = full_meta.get("heading")
    if h:
        con.execute("UPDATE paragraphs SET heading=? WHERE id=? AND doc_id=?", (h["before"], h["para_id"], doc_id))
        para_ids.add(h["para_id"])
    for uid, (before, _after) in meta.items():
        con.execute("UPDATE units SET cur_text=?, updated_at=? WHERE id=? AND doc_id=?", (before, t, int(uid), doc_id))
        row = con.execute("SELECT para_id FROM units WHERE id=?", (int(uid),)).fetchone()
        if row:
            para_ids.add(row[0])
    con.execute("UPDATE traces SET undone=1 WHERE id=?", (r["id"],))
    con.execute(
        """INSERT INTO traces(doc_id, unit_kind, unit_ids, ai_text, before_text, after_text, kind, meta,
                              ref_trace, created_at) VALUES (?,?,?,?,?,?,'undo',?,?,?)""",
        (doc_id, r["unit_kind"], r["unit_ids"], r["ai_text"], r["after_text"], r["before_text"],
         json.dumps({"units": {k: [v[1], v[0]] for k, v in meta.items()},
                     **({"heading": {"para_id": h["para_id"], "before": h["after"], "after": h["before"]}} if h else {})},
                    ensure_ascii=False), r["id"], t))
    con.execute("UPDATE documents SET updated_at=? WHERE id=?", (t, doc_id))
    paras = [para_payload(con, p) for p in con.execute(
        f"SELECT * FROM paragraphs WHERE id IN ({','.join('?' * len(para_ids))}) ORDER BY idx", tuple(para_ids))]
    return {"paragraphs": paras, "undone": trace_payload(r), "stats": doc_stats(con, doc_id)}


def list_traces(con, doc_id, unit_id=None, para_id=None, limit=500):
    rows = con.execute("SELECT * FROM traces WHERE doc_id=? ORDER BY id DESC LIMIT ?", (doc_id, limit)).fetchall()
    out = [trace_payload(r) for r in rows]
    if para_id is not None:
        ids = {r[0] for r in con.execute("SELECT id FROM units WHERE para_id=?", (para_id,))}
        out = [t for t in out if ids & set(t["unit_ids"])
               or ((t.get("meta") or {}).get("heading") or {}).get("para_id") == para_id]
    elif unit_id is not None:
        out = [t for t in out if unit_id in t["unit_ids"]]
    return out


def stats_payload(con, doc_id):
    s = doc_stats(con, doc_id)
    kinds = {r[0]: r[1] for r in con.execute(
        "SELECT kind, COUNT(*) FROM traces WHERE doc_id=? AND undone=0 GROUP BY kind", (doc_id,))}
    traces = list_traces(con, doc_id, limit=1000)
    eff = [t for t in traces if t["kind"] != "undo" and not t["undone"]]
    avg = round(sum(t["change"] for t in eff) / len(eff), 3) if eff else None
    units = con.execute("SELECT ai_text, cur_text FROM units WHERE doc_id=?", (doc_id,)).fetchall()
    ai_all = " ".join(u[0] for u in units)
    cur_all = " ".join(u[1] for u in units if u[1])
    return {"stats": s, "kinds": kinds, "avg_change": avg, "doc_change": change_ratio(ai_all, cur_all),
            "ai_words": len(ai_all.split()), "cur_words": len(cur_all.split()), "traces": traces[:200]}


def export_text(con, doc_id, fmt, version="mine"):
    d = get_doc_row(con, doc_id)
    field = "ai_text" if version == "ai" else "cur_text"
    blocks = []
    for p in con.execute("SELECT * FROM paragraphs WHERE doc_id=? ORDER BY idx", (doc_id,)).fetchall():
        heading = (p["heading_ai"] or p["heading"]) if version == "ai" else p["heading"]
        if heading:
            blocks.append(("#" * (p["heading_level"] or 1) + " " if fmt == "md" else "") + heading)
        us = con.execute(f"SELECT {field} FROM units WHERE para_id=? ORDER BY idx", (p["id"],)).fetchall()
        body = "\n".join(u[0] for u in us if u[0]) if p["kind"] == "verbatim" else join_sentences([u[0] for u in us])
        if body:
            blocks.append(body)
    return d["title"], "\n\n".join(blocks) + "\n"


def export_jsonl(con, doc_id):
    d = get_doc_row(con, doc_id)
    lines = []
    for r in con.execute("SELECT * FROM traces WHERE doc_id=? ORDER BY id", (doc_id,)).fetchall():
        t = trace_payload(r)
        t.pop("meta", None)
        t["doc_title"] = d["title"]
        lines.append(json.dumps(t, ensure_ascii=False))
    return d["title"], "\n".join(lines) + ("\n" if lines else "")


# --------------------------------------------------------------------------- 论文阅读：导入、翻译

def get_translate_config(con):
    row = con.execute("SELECT value FROM settings WHERE key='translate'").fetchone()
    cfg = dict(reading.DEFAULT_CONFIG)
    if row:
        try:
            cfg.update(json.loads(row[0]))
        except ValueError:
            pass
    reading.set_proxy(cfg.get("proxy"))
    return cfg


def save_translate_config(con, body):
    cfg = get_translate_config(con)
    for k in ("provider", "base_url", "model", "target_lang", "glossary", "proxy", "chatgpt_model"):
        if k in body and body[k] is not None:
            cfg[k] = str(body[k]).strip() if k != "glossary" else str(body[k])
    reading.set_proxy(cfg.get("proxy"))
    if cfg["provider"] not in ("openai", "deepl", "google", "chatgpt"):
        raise ApiError(400, "未知的翻译接口")
    if cfg["target_lang"] not in reading.LANGS:
        cfg["target_lang"] = "zh-CN"
    for k in ("api_key", "deepl_key"):  # 留空表示不改
        if body.get(k):
            cfg[k] = str(body[k]).strip()
        if body.get("clear_" + k):
            cfg[k] = ""
    if "concurrency" in body:
        try:
            cfg["concurrency"] = max(1, min(8, int(body["concurrency"])))
        except (TypeError, ValueError):
            pass
    con.execute("INSERT INTO settings(key, value) VALUES ('translate', ?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (json.dumps(cfg, ensure_ascii=False),))
    return cfg


def _locked(fn):
    with _db_lock:
        con = connect()
        try:
            out = fn(con)
            con.commit()
            return out
        finally:
            con.close()


def create_reading_doc(con, paper):
    """把抓到的论文块写成段落 / 句子单元。左栏原文存在 ai_text（cur_text 同值，不改），译文存在 trans_text。"""
    paras, heading = [], None
    for b in paper["blocks"]:
        t = b["type"]
        if t == "heading":
            if heading:
                paras.append({"heading": heading, "kind": "text", "sents": [], "extra": None})
            heading = (b["level"], b["text"])
            continue
        if t == "para":
            item = {"kind": "text", "sents": split_sentences(b["text"]), "extra": None}
        elif t == "math":
            item = {"kind": "verbatim", "sents": ["$$\n" + b["tex"] + "\n$$"], "extra": None}
        elif t == "code":
            item = {"kind": "verbatim", "sents": ["```\n" + b["text"] + "\n```"], "extra": None}
        elif t == "figure":
            item = {"kind": "figure", "sents": split_sentences(b["caption"]) if b["caption"] else [],
                    "extra": {"imgs": b["imgs"], "table": b["table"], "html": b.get("html")}}
        else:
            continue
        if not item["sents"] and not item["extra"]:
            continue
        if t == "figure" and heading:  # 标题单独成行，图表不挂标题，这样图能按原文位置整行显示
            paras.append({"heading": heading, "kind": "text", "sents": [], "extra": None})
            heading = None
        item["heading"] = heading
        heading = None
        paras.append(item)
    if heading:
        paras.append({"heading": heading, "kind": "text", "sents": [], "extra": None})
    if not paras:
        raise ApiError(400, "没有从这篇论文里解析出正文")
    t = now()
    meta = {k: paper.get(k) for k in ("id", "authors", "url", "html_url", "source", "published", "note", "css")}
    doc_id = con.execute(
        "INSERT INTO documents(title, source_name, source_text, created_at, updated_at, kind, meta) VALUES (?,?,?,?,?,?,?)",
        (paper["title"][:200], "arXiv:" + paper["id"], None, t, t, "reading", json.dumps(meta, ensure_ascii=False))).lastrowid
    uidx = 0
    for pi, p in enumerate(paras):
        h = p["heading"]
        pid = con.execute(
            "INSERT INTO paragraphs(doc_id, idx, heading, heading_ai, heading_level, kind, extra) VALUES (?,?,?,?,?,?,?)",
            (doc_id, pi, h and h[1], h and h[1], h and h[0], p["kind"],
             json.dumps(p["extra"], ensure_ascii=False) if p["extra"] else None)).lastrowid
        for s in p["sents"]:
            # 公式块、代码块不用翻译，译文直接等于原文
            tr = s if p["kind"] == "verbatim" else None
            con.execute("INSERT INTO units(doc_id, para_id, idx, ai_text, cur_text, trans_text, trans_by, updated_at) "
                        "VALUES (?,?,?,?,?,?,?,?)", (doc_id, pid, uidx, s, s, tr, "copy" if tr else None, t))
            uidx += 1
    return doc_id


def import_arxiv(body):
    _locked(get_translate_config)  # 载入代理设置
    aid = reading.normalize_arxiv_id(body.get("id") or "")
    if not aid:
        raise ApiError(400, "看不出这是哪个 arXiv 编号，试试 2305.14314 或 arxiv.org/abs/… 这样的格式")
    if not body.get("refetch"):
        hit = _locked(lambda con: con.execute(
            "SELECT id FROM documents WHERE kind='reading' AND source_name IN (?, ?) ORDER BY id DESC LIMIT 1",
            ("arXiv:" + aid, "arXiv:" + re.sub(r"v\d+$", "", aid))).fetchone())
        if hit:
            out = _locked(lambda con: doc_payload(con, hit[0]))
            out["existing"] = True
            return out
    try:
        paper = reading.fetch_paper(aid)
    except reading.FetchError as e:
        raise ApiError(502, str(e))
    replace = body.get("replace")

    def save(con):
        new_id = create_reading_doc(con, paper)
        if replace:
            old = con.execute("SELECT id, title FROM documents WHERE id=? AND kind='reading'", (replace,)).fetchone()
            if old:
                carry_translations(con, old["id"], new_id)
                carry_library(con, old["id"], new_id)
                con.execute("DELETE FROM documents WHERE id=?", (old["id"],))
        return doc_payload(con, new_id)

    return _locked(save)


def import_arxiv_pdf(body):
    """PDF 模式第一步：下载 PDF（存到 data/pdfs）。版面分析在浏览器里做，做完再调 reading/pdf-doc 建文档。"""
    _locked(get_translate_config)  # 载入代理设置
    aid = reading.normalize_arxiv_id(body.get("id") or "")
    if not aid:
        raise ApiError(400, "看不出这是哪个 arXiv 编号，试试 2305.14314 或 arxiv.org/abs/… 这样的格式")
    if not body.get("refetch"):
        def find(con):
            for r in con.execute("SELECT id, meta FROM documents WHERE kind='reading' AND source_name IN (?, ?) "
                                 "ORDER BY id DESC", ("arXiv:" + aid, "arXiv:" + re.sub(r"v\d+$", "", aid))):
                m = json.loads(r["meta"] or "{}")
                if m.get("mode") == "pdf" and os.path.isfile(os.path.join(PDF_DIR, m.get("pdf") or "-")):
                    return doc_payload(con, r["id"])
            return None
        hit = _locked(find)
        if hit:
            return {"doc": hit, "existing": True}
    key = "arxiv_" + re.sub(r"[^A-Za-z0-9.\-]+", "_", aid) + ".pdf"
    path = os.path.join(PDF_DIR, key)
    if not os.path.isfile(path) or body.get("refetch"):
        try:
            data = reading.fetch_pdf(aid)
        except reading.FetchError as e:
            raise ApiError(502, str(e))
        os.makedirs(PDF_DIR, exist_ok=True)
        with open(path, "wb") as f:
            f.write(data)
    meta = reading.fetch_meta(aid) or {}
    meta.update({"id": aid, "url": "https://arxiv.org/abs/" + aid, "source_name": "arXiv:" + aid})
    meta["venue"] = reading.venue_from_arxiv(meta)
    return {"key": key, "meta": meta}


def create_pdf_doc(con, body):
    key = body.get("key") or ""
    if not re.fullmatch(r"[A-Za-z0-9._\-]+\.pdf", key) or not os.path.isfile(os.path.join(PDF_DIR, key)):
        raise ApiError(400, "PDF 文件不见了，请重新打开")
    m = body.get("meta") or {}
    paras = body.get("paras") or []
    if not any(p.get("sents") for p in paras):
        raise ApiError(400, "没能从这份 PDF 里识别出正文（可能是扫描版或文字层是乱码）")
    title = (m.get("title") or next((p["text"] for p in paras if p.get("kind") == "heading"), "") or "未命名论文")[:200]
    meta = {"mode": "pdf", "pdf": key, "id": m.get("id"), "url": m.get("url"), "authors": m.get("authors") or [],
            "published": m.get("published"), "pages": body.get("pages"), "html_url": None, "sizes": body.get("sizes"),
            "note": body.get("note"), "abstract": (m.get("abstract") or "")[:3000] or None}
    t = now()
    doc_id = con.execute(
        "INSERT INTO documents(title, source_name, source_text, created_at, updated_at, kind, meta, status, opened_at, venue) "
        "VALUES (?,?,?,?,?,?,?,'reading',?,?)",
        (title, (m.get("source_name") or ("arXiv:" + m["id"] if m.get("id") else "PDF:" + key))[:200], None, t, t,
         "reading", json.dumps(meta, ensure_ascii=False), t,
         json.dumps(m["venue"], ensure_ascii=False) if isinstance(m.get("venue"), dict) and m["venue"].get("name") else None)).lastrowid
    uidx = 0
    for pi, p in enumerate(paras):
        kind = p.get("kind")
        extra = {"page": p.get("page"), "rects": p.get("rects") or [], "pdf": True}
        if kind == "heading":
            con.execute("INSERT INTO paragraphs(doc_id, idx, heading, heading_ai, heading_level, kind, extra) "
                        "VALUES (?,?,?,?,?,?,?)", (doc_id, pi, p["text"][:500], p["text"][:500], p.get("level") or 2,
                                                   "text", json.dumps(extra)))
            continue
        pkind = {"caption": "figure", "math": "verbatim"}.get(kind, "text")
        if kind == "caption":
            extra["caption"] = True
        pid = con.execute("INSERT INTO paragraphs(doc_id, idx, heading, heading_ai, heading_level, kind, extra) "
                          "VALUES (?,?,?,?,?,?,?)", (doc_id, pi, None, None, None, pkind, json.dumps(extra))).lastrowid
        sents = [{"t": p.get("text") or "", "r": p.get("rects") or []}] if kind == "math" else (p.get("sents") or [])
        for s in sents:
            text = (s.get("t") or "").strip()
            if not text:
                continue
            tr = text if kind == "math" else None
            con.execute("INSERT INTO units(doc_id, para_id, idx, ai_text, cur_text, trans_text, trans_by, anchor, updated_at) "
                        "VALUES (?,?,?,?,?,?,?,?,?)", (doc_id, pid, uidx, text, text, tr, "copy" if tr else None,
                                                     json.dumps(s.get("r") or []), t))
            uidx += 1
    replace = body.get("replace")
    if replace:
        old = con.execute("SELECT id FROM documents WHERE id=? AND kind='reading'", (replace,)).fetchone()
        if old and old[0] != doc_id:
            carry_translations(con, old[0], doc_id)
            carry_library(con, old[0], doc_id)
            con.execute("DELETE FROM documents WHERE id=?", (old[0],))
    return doc_payload(con, doc_id)


def carry_translations(con, old_id, new_id):
    """重新获取原文后，把旧版里已有的译文按原文逐句对上搬过来。"""
    units = {}
    for r in con.execute("SELECT ai_text, trans_text, trans_by FROM units WHERE doc_id=? AND trans_text IS NOT NULL",
                         (old_id,)):
        units.setdefault(r[0], (r[1], r[2]))
    for u in con.execute("SELECT id, ai_text FROM units WHERE doc_id=? AND trans_text IS NULL", (new_id,)).fetchall():
        hit = units.get(u[1])
        if hit:
            con.execute("UPDATE units SET trans_text=?, trans_by=? WHERE id=?", (hit[0], hit[1], u[0]))
    heads = {r[0]: r[1] for r in con.execute(
        "SELECT heading_ai, heading_trans FROM paragraphs WHERE doc_id=? AND heading_trans IS NOT NULL", (old_id,))}
    for p in con.execute("SELECT id, heading_ai FROM paragraphs WHERE doc_id=? AND heading_ai IS NOT NULL",
                         (new_id,)).fetchall():
        if p[1] in heads:
            con.execute("UPDATE paragraphs SET heading_trans=? WHERE id=?", (heads[p[1]], p[0]))


def translate_test(body):
    cfg = _locked(get_translate_config)
    for k in ("provider", "base_url", "model", "target_lang", "glossary", "chatgpt_model"):
        if body.get(k):
            cfg[k] = body[k]
    if "proxy" in body:
        reading.set_proxy(body.get("proxy"))
    for k in ("api_key", "deepl_key"):
        if body.get(k):
            cfg[k] = body[k]
    sample = ["Retrieval-augmented generation (RAG) grounds the outputs of large language models in external "
              "documents, where the relevance score is computed as $s(q, d) = q^\\top d$."]
    used = reading.describe_proxy()
    try:
        out = reading.translate(cfg, sample)
    except reading.TranslateError as e:
        raise ApiError(502, str(e))
    finally:
        reading.set_proxy(_locked(get_translate_config).get("proxy"))  # 测试用的代理不留下
    return {"ok": True, "source": sample[0], "result": out[0], "proxy": used}


def chatgpt_route(method, parts):
    try:
        if parts == ["status"] and method == "GET":
            return chatgpt_auth.status()
        if parts == ["login"] and method == "POST":
            return {"url": chatgpt_auth.start_login()}
        if parts == ["logout"] and method == "POST":
            chatgpt_auth.logout()
            return chatgpt_auth.status()
        if parts == ["models"] and method == "GET":
            return {"models": chatgpt_auth.list_models()}
    except chatgpt_auth.AuthError as e:
        raise ApiError(401 if e.relogin else 502, str(e))
    raise ApiError(404, "没有这个接口")


def translate_paragraph(doc_id, body):
    """翻译一段（或其中一句）。先读数据，再联网翻译（不占锁），最后写回。"""
    para_id, unit_id, force = body.get("para_id"), body.get("unit_id"), bool(body.get("force"))

    def load(con):
        d = get_doc_row(con, doc_id)
        if (d["kind"] or "draft") != "reading":
            raise ApiError(400, "只有阅读模式的论文可以翻译")
        if unit_id:
            u = con.execute("SELECT * FROM units WHERE id=? AND doc_id=?", (unit_id, doc_id)).fetchone()
            if not u:
                raise ApiError(404, "找不到这一句")
            p = con.execute("SELECT * FROM paragraphs WHERE id=?", (u["para_id"],)).fetchone()
            units = [u]
        else:
            p = con.execute("SELECT * FROM paragraphs WHERE id=? AND doc_id=?", (para_id, doc_id)).fetchone()
            if not p:
                raise ApiError(404, "找不到这一段")
            units = con.execute("SELECT * FROM units WHERE para_id=? ORDER BY idx", (p["id"],)).fetchall()
        prev = con.execute("SELECT heading_ai FROM paragraphs WHERE doc_id=? AND idx<=? AND heading_ai IS NOT NULL "
                           "ORDER BY idx DESC LIMIT 1", (doc_id, p["idx"])).fetchone()
        return d, p, units, (prev[0] if prev else ""), get_translate_config(con)

    d, p, units, section, cfg = _locked(load)
    todo = [u for u in units if p["kind"] != "verbatim" and (force or u["trans_text"] is None)]
    want_head = (not unit_id) and p["heading_ai"] and (force or p["heading_trans"] is None)
    items = ([p["heading_ai"]] if want_head else []) + [u["ai_text"] for u in todo]
    if items:
        ctx = "论文《%s》，当前章节：%s" % (d["title"], section) if section else "论文《%s》" % d["title"]
        try:
            outs = reading.translate(cfg, items, ctx)
        except reading.TranslateError as e:
            raise ApiError(502, str(e))
    else:
        outs = []

    def write(con):
        t = now()
        o = list(outs)
        if want_head:
            con.execute("UPDATE paragraphs SET heading_trans=? WHERE id=?", (o.pop(0), p["id"]))
        for u, tr in zip(todo, o):
            con.execute("UPDATE units SET trans_text=?, trans_by=?, updated_at=? WHERE id=?",
                        (tr, cfg.get("provider"), t, u["id"]))
        if items:
            con.execute("UPDATE documents SET updated_at=? WHERE id=?", (t, doc_id))
        np = con.execute("SELECT * FROM paragraphs WHERE id=?", (p["id"],)).fetchone()
        return {"paragraph": para_payload(con, np), "translated": len(items)}

    return _locked(write)


def edit_translation(con, doc_id, body):
    d = get_doc_row(con, doc_id)
    if (d["kind"] or "draft") != "reading":
        raise ApiError(400, "只有阅读模式的论文有译文")
    text = (body.get("text") or "").strip()
    t = now()
    if body.get("heading"):
        p = con.execute("SELECT * FROM paragraphs WHERE id=? AND doc_id=?", (body["heading"], doc_id)).fetchone()
        if not p:
            raise ApiError(404, "找不到这个标题")
        con.execute("UPDATE paragraphs SET heading_trans=? WHERE id=?", (text or None, p["id"]))
    else:
        u = con.execute("SELECT * FROM units WHERE id=? AND doc_id=?", (body.get("unit_id"), doc_id)).fetchone()
        if not u:
            raise ApiError(404, "找不到这一句")
        con.execute("UPDATE units SET trans_text=?, trans_by=?, updated_at=? WHERE id=?",
                    (text or None, "manual" if text else None, t, u["id"]))
        p = con.execute("SELECT * FROM paragraphs WHERE id=?", (u["para_id"],)).fetchone()
    con.execute("UPDATE documents SET updated_at=? WHERE id=?", (t, doc_id))
    return {"paragraph": para_payload(con, con.execute("SELECT * FROM paragraphs WHERE id=?", (p["id"],)).fetchone())}


# --------------------------------------------------------------------------- HTTP

MIME = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
        ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".json": "application/json; charset=utf-8"}


def safe_filename(name):
    name = re.sub(r'[\\/:*?"<>|\r\n\t]+', " ", name or "").strip()
    return name[:80] or "修改稿"


class Handler(BaseHTTPRequestHandler):
    server_version = "PaperWorkbench/" + VERSION

    def log_message(self, fmt, *args):  # 安静一些，只打印错误
        if args and isinstance(args[1] if len(args) > 1 else None, str) and str(args[1]).startswith(("4", "5")):
            sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))

    # ---- 输出
    def send_json(self, obj, status=200):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def send_download(self, filename, text, mime):
        data = text.encode("utf-8")
        ascii_name = re.sub(r"[^A-Za-z0-9._-]+", "_", filename) or "export"
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Content-Disposition",
                         f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(filename)}")
        self.end_headers()
        self.wfile.write(data)

    def send_static(self, path):
        rel = "index.html" if path in ("", "/") else path.lstrip("/")
        full = os.path.normpath(os.path.join(STATIC_DIR, rel))
        if not full.startswith(STATIC_DIR) or not os.path.isfile(full):
            self.send_json({"error": "not found"}, 404)
            return
        with open(full, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", MIME.get(os.path.splitext(full)[1], "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def read_body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > 20 * 1024 * 1024:
            raise ApiError(413, "内容太大了")
        raw = self.rfile.read(n) if n else b"{}"
        try:
            return json.loads(raw.decode("utf-8") or "{}")
        except ValueError:
            raise ApiError(400, "请求格式不对")

    # ---- 路由
    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def dispatch(self, method):
        url = urlparse(self.path)
        if not url.path.startswith("/api/"):
            if method == "GET":
                return self.send_static(url.path)
            return self.send_json({"error": "not found"}, 404)
        q = {k: v[-1] for k, v in parse_qs(url.query).items()}
        parts = url.path[len("/api/"):].strip("/").split("/")
        try:
            if method == "GET" and len(parts) == 2 and parts[0] == "pdf":
                return self.send_pdf(parts[1])
            net = self.net_route(method, parts)  # 要联网的接口：联网时不占着数据库锁
            if net is not None:
                return self.send_json(net)
            with _db_lock:
                con = connect()
                try:
                    result = self.route(con, method, parts, q)
                    con.commit()
                finally:
                    con.close()
            if result is not None:
                self.send_json(result)
        except (ApiError, review.ReviewError, guest.GuestError) as e:
            self.send_json({"error": e.msg}, e.status)
        except Exception as e:  # noqa
            import traceback
            traceback.print_exc()
            self.send_json({"error": "服务出错：%s" % e}, 500)

    def send_pdf(self, key):
        if not re.fullmatch(r"[A-Za-z0-9._\-]+\.pdf", key or ""):
            raise ApiError(404, "找不到这个 PDF")
        path = os.path.join(PDF_DIR, key)
        if not os.path.isfile(path):
            raise ApiError(404, "本机没有这个 PDF 了，请重新打开论文")
        with open(path, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", "application/pdf")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "max-age=86400")
        self.end_headers()
        self.wfile.write(data)

    def upload_pdf(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0:
            raise ApiError(400, "没有收到文件")
        if n > 150 * 1024 * 1024:
            raise ApiError(413, "PDF 太大了（超过 150 MB）")
        data = self.rfile.read(n)
        if not data.startswith(b"%PDF"):
            raise ApiError(400, "这不是 PDF 文件")
        import hashlib
        key = "upload_" + hashlib.sha1(data).hexdigest()[:16] + ".pdf"
        os.makedirs(PDF_DIR, exist_ok=True)
        with open(os.path.join(PDF_DIR, key), "wb") as f:
            f.write(data)
        name = (parse_qs(urlparse(self.path).query).get("name") or [""])[-1]
        title = re.sub(r"\.pdf$", "", name, flags=re.I).strip() or "本地 PDF"
        return {"key": key, "meta": {"title": title, "source_name": "PDF:" + (name or key)}}

    def save_share(self):
        """审阅批注的「分享给老师」页面：浏览器里拼好的单个 HTML，存到 exports 文件夹。"""
        n = int(self.headers.get("Content-Length") or 0)
        if n <= 0:
            raise ApiError(400, "没有收到内容")
        if n > 200 * 1024 * 1024:
            raise ApiError(413, "页面太大了（超过 200 MB），换成标准清晰度再试")
        data = self.rfile.read(n)
        if not data.lstrip().lower().startswith(b"<!doctype html"):
            raise ApiError(400, "这不是分享页面")
        name = (parse_qs(urlparse(self.path).query).get("name") or [""])[-1]
        name = safe_filename(re.sub(r"\.html?$", "", name, flags=re.I)) + ".html"
        os.makedirs(EXPORT_DIR, exist_ok=True)
        path = os.path.join(EXPORT_DIR, name)
        with open(path, "wb") as f:
            f.write(data)
        return {"ok": True, "path": os.path.abspath(path), "dir": os.path.abspath(EXPORT_DIR), "name": name, "bytes": n}

    def net_route(self, method, parts):
        if parts and parts[0] == "chatgpt":
            return chatgpt_route(method, parts[1:])
        if parts and parts[0] == "guest":
            return guest.route(method, parts, self.read_body)
        if method != "POST":
            return None
        if parts == ["arxiv"]:
            return import_arxiv(self.read_body())
        if parts == ["arxiv", "pdf"]:
            return import_arxiv_pdf(self.read_body())
        if parts == ["pdf", "upload"]:
            return self.upload_pdf()
        if parts == ["share", "save"]:
            return self.save_share()
        if parts == ["translate", "test"]:
            return translate_test(self.read_body())
        if len(parts) == 3 and parts[0] == "docs" and parts[2] == "venue":
            try:
                doc_id = int(parts[1])
            except ValueError:
                raise ApiError(404, "找不到这篇论文")
            return lookup_doc_venue(doc_id)
        if len(parts) == 3 and parts[0] == "docs" and parts[2] == "translate":
            try:
                doc_id = int(parts[1])
            except ValueError:
                raise ApiError(404, "找不到这篇论文")
            return translate_paragraph(doc_id, self.read_body())
        return None

    def route(self, con, method, parts, q):
        if parts == ["info"]:
            size = os.path.getsize(DB_PATH) if os.path.exists(DB_PATH) else 0
            return {"version": VERSION, "db_path": os.path.abspath(DB_PATH), "db_bytes": size,
                    "docs": con.execute("SELECT COUNT(*) FROM documents WHERE COALESCE(kind,'draft')='draft'").fetchone()[0],
                    "export_dir": os.path.abspath(EXPORT_DIR),
                    "papers": con.execute("SELECT COUNT(*) FROM documents WHERE kind='reading'").fetchone()[0]}
        if parts and parts[0] in ("reviews", "annotations"):
            res = review.route(con, method, parts, q, self.read_body, PDF_DIR, EXPORT_DIR, safe_filename)
            if res is None:
                raise ApiError(404, "没有这个接口")
            return res
        if parts == ["reading", "pdf-doc"] and method == "POST":
            return create_pdf_doc(con, self.read_body())
        if parts == ["translate", "config"]:
            if method == "GET":
                return reading.public_config(get_translate_config(con))
            if method == "POST":
                return reading.public_config(save_translate_config(con, self.read_body()))
        if parts == ["docs"]:
            if method == "GET":
                return {"docs": list_docs(con, "reading" if q.get("kind") == "reading" else "draft")}
            if method == "POST":
                b = self.read_body()
                doc_id = create_doc(con, (b.get("title") or "").strip(), b.get("text") or "", b.get("source_name"))
                return doc_payload(con, doc_id)
        if len(parts) >= 2 and parts[0] == "docs":
            try:
                doc_id = int(parts[1])
            except ValueError:
                raise ApiError(404, "找不到这份初稿")
            sub = parts[2:]
            if not sub:
                if method == "GET":
                    return doc_payload(con, doc_id)
                if method == "DELETE":
                    get_doc_row(con, doc_id)
                    con.execute("DELETE FROM documents WHERE id=?", (doc_id,))
                    return {"ok": True}
            elif sub == ["rename"] and method == "POST":
                title = (self.read_body().get("title") or "").strip()
                if not title:
                    raise ApiError(400, "标题不能为空")
                get_doc_row(con, doc_id)
                con.execute("UPDATE documents SET title=?, updated_at=? WHERE id=?", (title[:200], now(), doc_id))
                return {"ok": True, "title": title[:200]}
            elif sub == ["lib"] and method == "POST":
                return update_lib(con, doc_id, self.read_body())
            elif sub == ["trans"] and method == "POST":
                return edit_translation(con, doc_id, self.read_body())
            elif sub == ["trans-clear"] and method == "POST":
                get_doc_row(con, doc_id)
                con.execute("UPDATE units SET trans_text=NULL, trans_by=NULL WHERE doc_id=? AND COALESCE(trans_by,'')<>'copy'", (doc_id,))
                con.execute("UPDATE paragraphs SET heading_trans=NULL WHERE doc_id=?", (doc_id,))
                return doc_payload(con, doc_id)
            elif sub == ["edit"] and method == "POST":
                return apply_edit(con, doc_id, self.read_body())
            elif sub == ["undo"] and method == "POST":
                return undo_last(con, doc_id)
            elif sub == ["traces"] and method == "GET":
                get_doc_row(con, doc_id)
                uid = int(q["unit_id"]) if q.get("unit_id") else None
                pid = int(q["para_id"]) if q.get("para_id") else None
                return {"traces": list_traces(con, doc_id, uid, pid)}
            elif sub == ["stats"] and method == "GET":
                return stats_payload(con, doc_id)
            elif sub == ["save-export"] and method == "POST":
                b = self.read_body()
                fmt, version = b.get("fmt", "md"), b.get("version", "mine")
                if fmt not in ("md", "txt", "jsonl"):
                    raise ApiError(400, "不支持的导出格式")
                if fmt == "jsonl":
                    title, text = export_jsonl(con, doc_id)
                    name = safe_filename(title) + " · 修改轨迹.jsonl"
                else:
                    title, text = export_text(con, doc_id, fmt, version)
                    name = safe_filename(title) + (" · AI 初稿." if version == "ai" else " · 修改稿.") + fmt
                os.makedirs(EXPORT_DIR, exist_ok=True)
                path = os.path.join(EXPORT_DIR, name)
                with open(path, "w", encoding="utf-8", newline="\n") as f:
                    f.write(text)
                return {"ok": True, "path": os.path.abspath(path), "dir": os.path.abspath(EXPORT_DIR), "name": name}
            elif sub == ["export"] and method == "GET":
                fmt = q.get("fmt", "md")
                if fmt == "jsonl":
                    title, text = export_jsonl(con, doc_id)
                    self.send_download(safe_filename(title) + " · 修改轨迹.jsonl", text,
                                       "application/x-ndjson; charset=utf-8")
                    return None
                if fmt not in ("md", "txt"):
                    raise ApiError(400, "不支持的导出格式")
                version = q.get("version", "mine")
                title, text = export_text(con, doc_id, fmt, version)
                suffix = " · AI 初稿" if version == "ai" else " · 修改稿"
                self.send_download(safe_filename(title) + suffix + "." + fmt, text,
                                   ("text/markdown" if fmt == "md" else "text/plain") + "; charset=utf-8")
                return None
        raise ApiError(404, "没有这个接口")


def find_server(host, port):
    last = None
    for p in range(port, port + 20):
        try:
            return ThreadingHTTPServer((host, p), Handler)
        except OSError as e:
            last = e
    raise SystemExit("找不到可用端口：%s" % last)


def main():
    global DB_PATH, EXPORT_DIR
    ap = argparse.ArgumentParser(description="论文手搓工作台 · 本地服务")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--db", default=DEFAULT_DB, help="数据文件路径（SQLite）")
    ap.add_argument("--export-dir", default=EXPORT_DIR, help="“保存到文件夹”时写入的目录")
    ap.add_argument("--no-browser", action="store_true", help="不自动打开浏览器")
    args = ap.parse_args()
    DB_PATH = os.path.abspath(args.db)
    EXPORT_DIR = os.path.abspath(args.export_dir)
    global PDF_DIR
    PDF_DIR = os.path.join(os.path.dirname(DB_PATH), "pdfs")
    chatgpt_auth.set_data_dir(os.path.dirname(DB_PATH))
    init_db()
    guest.CTX.update(connect=connect, db_lock=_db_lock, pdf_dir=PDF_DIR, static_dir=STATIC_DIR, mime=MIME)
    httpd = find_server(args.host, args.port)
    url = "http://%s:%d/" % (args.host, httpd.server_address[1])
    try:
        print("论文手搓工作台已启动：%s" % url)
        print("数据文件：%s" % DB_PATH)
        print("关闭这个窗口或按 Ctrl+C 即可停止。")
    except UnicodeEncodeError:
        print("Paper workbench running at %s  (data: %s)" % (url, DB_PATH))
    sys.stdout.flush()
    if not args.no_browser:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        guest.stop()
        httpd.server_close()


if __name__ == "__main__":
    main()
