"""论文手搓工作台 · 审阅批注模式

左栏是你本地编译出的英文 PDF，右栏是论文项目翻译出的中文 PDF，逐句对齐。
在任意一栏拖选文字留批注，批注按「轮」保存（每次重新编译、重新翻译算一轮），
可以导出成自带说明的 Markdown 审阅包，交给论文项目里的 Claude 理解并修改。

版面识别和中英对齐都在浏览器里做（pdflayout.js / align.js），这里只存结果。
"""
import difflib
import json
import os
import re
from datetime import datetime, timezone

SCHEMA = """
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  created_at TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS review_rounds (     -- 每一轮 = 一次编译出的中英 PDF
  id INTEGER PRIMARY KEY,
  review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  n INTEGER NOT NULL,
  en_pdf TEXT NOT NULL, en_name TEXT, en_meta TEXT,   -- meta：{pages, sizes}
  zh_pdf TEXT NOT NULL, zh_name TEXT, zh_meta TEXT,
  stats TEXT,
  created_at TEXT
);
CREATE TABLE IF NOT EXISTS review_segs (       -- 对齐好的一组：若干英文句 ↔ 若干中文句
  id INTEGER PRIMARY KEY,
  round_id INTEGER NOT NULL REFERENCES review_rounds(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  kind TEXT NOT NULL,                          -- heading | text | caption
  pno INTEGER, section TEXT,
  en_text TEXT, zh_text TEXT,
  en_rects TEXT, zh_rects TEXT,                -- JSON：[[page, l, t, r, b], …]，按页面宽高归一化
  en_page INTEGER, zh_page INTEGER
);
CREATE TABLE IF NOT EXISTS annotations (
  id INTEGER PRIMARY KEY,
  review_id INTEGER NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
  round_id INTEGER NOT NULL REFERENCES review_rounds(id) ON DELETE CASCADE,
  no INTEGER NOT NULL,                         -- 批注编号，跨轮不变（A1、A2…）
  side TEXT NOT NULL,                          -- en | zh：在哪一栏选的
  page INTEGER,
  quote TEXT NOT NULL, prefix TEXT, suffix TEXT,
  rects TEXT, seg_ids TEXT,
  kind TEXT, note TEXT,
  status TEXT NOT NULL DEFAULT 'open',         -- open 待处理 | done 已解决 | dropped 不改了
  origin_id INTEGER,                           -- 上一轮的同一条批注
  carry TEXT,                                  -- 从上一轮带过来时：same 原句还在 | changed 原句改过 | lost 找不到了
  prev_text TEXT,                              -- 带过来时上一轮的整句，用来对照改动
  created_at TEXT, updated_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_rsegs ON review_segs(round_id, idx);
CREATE INDEX IF NOT EXISTS ix_annos ON annotations(round_id, no);
"""

KINDS = {"wording": "措辞", "logic": "逻辑", "term": "术语", "cite": "引用", "question": "疑问", "other": "其他"}
STATUS = {"open": "待处理", "done": "已解决", "dropped": "不改了"}
SIDE = {"en": "英文", "zh": "中文"}
CJK = re.compile(r"[　-〿㐀-鿿豈-﫿＀-￯]")


class ReviewError(Exception):
    def __init__(self, status, msg):
        super().__init__(msg)
        self.status, self.msg = status, msg


def now():
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def init(con):
    con.executescript(SCHEMA)
    cols = {r[1] for r in con.execute("PRAGMA table_info(annotations)")}
    if "author" not in cols:      # 别人（老师）写的批注：作者名；自己写的为空
        con.execute("ALTER TABLE annotations ADD COLUMN author TEXT")
    if "ext_id" not in cols:      # 从老师交回的批注文件导入时的原编号，重复导入不会多出来
        con.execute("ALTER TABLE annotations ADD COLUMN ext_id TEXT")


def norm(t):
    """比较用：合并空白，中文字之间的空格去掉。"""
    t = re.sub(r"\s+", " ", t or "").strip()
    return re.sub(r"(?<=[　-鿿＀-￯]) (?=[　-鿿＀-￯])", "", t)


def _j(v, default=None):
    if v is None or v == "":
        return default
    try:
        return json.loads(v)
    except ValueError:
        return default


# --------------------------------------------------------------------------- 读取

def list_reviews(con):
    out = []
    for r in con.execute("SELECT * FROM reviews ORDER BY updated_at DESC, id DESC"):
        last = con.execute("SELECT id, n FROM review_rounds WHERE review_id=? ORDER BY n DESC LIMIT 1", (r["id"],)).fetchone()
        open_n = con.execute("SELECT COUNT(*) FROM annotations WHERE round_id=? AND status='open'",
                             (last["id"] if last else -1,)).fetchone()[0]
        out.append({"id": r["id"], "title": r["title"], "updated_at": r["updated_at"],
                    "rounds": last["n"] if last else 0, "open": open_n})
    return out


def get_review_row(con, rid):
    r = con.execute("SELECT * FROM reviews WHERE id=?", (rid,)).fetchone()
    if not r:
        raise ReviewError(404, "找不到这份审阅")
    return r


def round_row(con, rid, n=None):
    if n:
        r = con.execute("SELECT * FROM review_rounds WHERE review_id=? AND n=?", (rid, n)).fetchone()
    else:
        r = con.execute("SELECT * FROM review_rounds WHERE review_id=? ORDER BY n DESC LIMIT 1", (rid,)).fetchone()
    if not r:
        raise ReviewError(404, "找不到这一轮")
    return r


def seg_payload(s):
    return {"id": s["id"], "idx": s["idx"], "kind": s["kind"], "pno": s["pno"], "section": s["section"],
            "en": s["en_text"] or "", "zh": s["zh_text"] or "",
            "en_rects": _j(s["en_rects"], []), "zh_rects": _j(s["zh_rects"], []),
            "en_page": s["en_page"], "zh_page": s["zh_page"]}


def anno_payload(a):
    return {"id": a["id"], "round_id": a["round_id"], "no": a["no"], "side": a["side"], "page": a["page"],
            "quote": a["quote"], "prefix": a["prefix"] or "", "suffix": a["suffix"] or "",
            "rects": _j(a["rects"], []), "seg_ids": _j(a["seg_ids"], []), "kind": a["kind"] or "other",
            "note": a["note"] or "", "status": a["status"], "origin_id": a["origin_id"], "carry": a["carry"],
            "prev_text": a["prev_text"], "author": a["author"] or "", "created_at": a["created_at"], "updated_at": a["updated_at"]}


def round_payload(r):
    return {"id": r["id"], "n": r["n"], "created_at": r["created_at"],
            "en": dict(_j(r["en_meta"], {}), key=r["en_pdf"], name=r["en_name"]),
            "zh": dict(_j(r["zh_meta"], {}), key=r["zh_pdf"], name=r["zh_name"]),
            "stats": _j(r["stats"], {})}


def history_of(con, a):
    """沿 origin_id 往回找：这条批注在之前各轮的样子（最早的在前）。"""
    out, seen, oid = [], set(), a["origin_id"]
    while oid and oid not in seen:
        seen.add(oid)
        o = con.execute("SELECT a.*, r.n FROM annotations a JOIN review_rounds r ON r.id=a.round_id WHERE a.id=?",
                        (oid,)).fetchone()
        if not o:
            break
        out.append({"round": o["n"], "status": o["status"], "note": o["note"] or "", "carry": o["carry"],
                    "quote": o["quote"]})
        oid = o["origin_id"]
    return list(reversed(out))


def review_payload(con, rid, n=None):
    r = get_review_row(con, rid)
    rnd = round_row(con, rid, n)
    rounds = [{"n": x["n"], "created_at": x["created_at"],
               "open": con.execute("SELECT COUNT(*) FROM annotations WHERE round_id=? AND status='open'", (x["id"],)).fetchone()[0],
               "total": con.execute("SELECT COUNT(*) FROM annotations WHERE round_id=?", (x["id"],)).fetchone()[0]}
              for x in con.execute("SELECT * FROM review_rounds WHERE review_id=? ORDER BY n", (rid,))]
    segs = [seg_payload(s) for s in con.execute("SELECT * FROM review_segs WHERE round_id=? ORDER BY idx", (rnd["id"],))]
    annos = []
    for a in con.execute("SELECT * FROM annotations WHERE round_id=? ORDER BY no", (rnd["id"],)):
        p = anno_payload(a)
        p["history"] = history_of(con, a)
        annos.append(p)
    return {"id": r["id"], "title": r["title"], "rounds": rounds, "round": round_payload(rnd), "segs": segs,
            "annotations": annos, "latest": rounds[-1]["n"] if rounds else 0}


# --------------------------------------------------------------------------- 写入

def _check_pdf(side, pdf_dir):
    if not isinstance(side, dict):
        raise ReviewError(400, "缺少 PDF")
    key = side.get("key") or ""
    if not re.fullmatch(r"[A-Za-z0-9._\-]+\.pdf", key) or not os.path.isfile(os.path.join(pdf_dir, key)):
        raise ReviewError(400, "PDF 文件不见了，请重新选择")
    return key, (side.get("name") or key)[:200], json.dumps({"pages": side.get("pages"), "sizes": side.get("sizes")})


def insert_round(con, rid, body, pdf_dir):
    en = _check_pdf(body.get("en"), pdf_dir)
    zh = _check_pdf(body.get("zh"), pdf_dir)
    segs = body.get("segs") or []
    if not any(s.get("en_text") for s in segs):
        raise ReviewError(400, "没能从英文 PDF 里识别出正文（可能是扫描版或文字层是乱码）")
    if not any(s.get("zh_text") for s in segs):
        raise ReviewError(400, "没能从中文 PDF 里识别出正文（可能是扫描版，或字体没有带文字编码）")
    n = (con.execute("SELECT MAX(n) FROM review_rounds WHERE review_id=?", (rid,)).fetchone()[0] or 0) + 1
    t = now()
    rnd = con.execute("INSERT INTO review_rounds(review_id, n, en_pdf, en_name, en_meta, zh_pdf, zh_name, zh_meta, stats, created_at) "
                      "VALUES (?,?,?,?,?,?,?,?,?,?)", (rid, n) + en + zh + (json.dumps(body.get("stats") or {}), t)).lastrowid
    for i, s in enumerate(segs):
        con.execute("INSERT INTO review_segs(round_id, idx, kind, pno, section, en_text, zh_text, en_rects, zh_rects, en_page, zh_page) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                    (rnd, i, s.get("kind") if s.get("kind") in ("heading", "caption") else "text", s.get("pno"),
                     (s.get("section") or "")[:300], s.get("en_text") or "", s.get("zh_text") or "",
                     json.dumps(s.get("en_rects") or []), json.dumps(s.get("zh_rects") or []),
                     s.get("en_page"), s.get("zh_page")))
    con.execute("UPDATE reviews SET updated_at=? WHERE id=?", (t, rid))
    return rnd, n


def create_review(con, body, pdf_dir):
    title = (body.get("title") or "").strip() or "未命名审阅"
    t = now()
    rid = con.execute("INSERT INTO reviews(title, created_at, updated_at) VALUES (?,?,?)", (title[:200], t, t)).lastrowid
    insert_round(con, rid, body, pdf_dir)
    return review_payload(con, rid)


def _locate(new_segs, side, quote, old_text):
    """在新一轮里找回一条批注：先找原文，找不到就找最像的那一句。"""
    key = side + "_text"
    q = norm(quote)
    texts = [norm(s[key]) for s in new_segs]
    if q:
        for i, t in enumerate(texts):
            if q in t:
                return [i], "same"
        for i in range(len(texts) - 1):   # 跨两句
            if q in texts[i] + (" " if side == "en" else "") + texts[i + 1]:
                return [i, i + 1], "same"
    ref = norm(old_text) or q
    if not ref:
        return [], "lost"
    best, bi = 0.0, -1
    sm = difflib.SequenceMatcher(autojunk=False)
    sm.set_seq2(ref)
    for i, t in enumerate(texts):
        if not t or abs(len(t) - len(ref)) > max(len(t), len(ref)) * 0.7:
            continue
        sm.set_seq1(t)
        if sm.real_quick_ratio() < best or sm.quick_ratio() < best:
            continue
        r = sm.ratio()
        if r > best:
            best, bi = r, i
    if bi >= 0 and best >= 0.5:
        return [bi], "changed"
    return [], "lost"


def new_round(con, rid, body, pdf_dir):
    get_review_row(con, rid)
    prev = round_row(con, rid)
    rnd, n = insert_round(con, rid, body, pdf_dir)
    new_segs = con.execute("SELECT * FROM review_segs WHERE round_id=? ORDER BY idx", (rnd,)).fetchall()
    old_segs = {s["id"]: s for s in con.execute("SELECT * FROM review_segs WHERE round_id=?", (prev["id"],))}
    t = now()
    carried = {"same": 0, "changed": 0, "lost": 0}
    for a in con.execute("SELECT * FROM annotations WHERE round_id=? AND status='open' ORDER BY no", (prev["id"],)).fetchall():
        side = a["side"]
        old_text = (" " if side == "en" else "").join(
            (old_segs[i][side + "_text"] or "") for i in _j(a["seg_ids"], []) if i in old_segs)
        idxs, how = _locate(new_segs, side, a["quote"], old_text)
        segs = [new_segs[i] for i in idxs]
        rects = []
        for s in segs:
            rects += _j(s[side + "_rects"], [])
        carried[how] += 1
        con.execute("INSERT INTO annotations(review_id, round_id, no, side, page, quote, prefix, suffix, rects, seg_ids, kind, note, "
                    "status, origin_id, carry, prev_text, author, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (rid, rnd, a["no"], side, rects[0][0] if rects else a["page"], a["quote"], a["prefix"], a["suffix"],
                     json.dumps(rects), json.dumps([s["id"] for s in segs]), a["kind"], a["note"], "open", a["id"], how,
                     old_text or None, a["author"], t, t))
    out = review_payload(con, rid, n)
    out["carried"] = carried
    return out


def add_annotation(con, body):
    rnd = con.execute("SELECT * FROM review_rounds WHERE id=?", (body.get("round_id"),)).fetchone()
    if not rnd:
        raise ReviewError(404, "找不到这一轮")
    quote = norm(body.get("quote") or "")
    if not quote:
        raise ReviewError(400, "没有选中文字")
    side = "zh" if body.get("side") == "zh" else "en"
    kind = body.get("kind") if body.get("kind") in KINDS else "other"
    no = (con.execute("SELECT MAX(no) FROM annotations WHERE review_id=?", (rnd["review_id"],)).fetchone()[0] or 0) + 1
    t = now()
    aid = con.execute("INSERT INTO annotations(review_id, round_id, no, side, page, quote, prefix, suffix, rects, seg_ids, kind, note, "
                      "status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                      (rnd["review_id"], rnd["id"], no, side, body.get("page"), quote[:4000], (body.get("prefix") or "")[:200],
                       (body.get("suffix") or "")[:200], json.dumps(body.get("rects") or []),
                       json.dumps([int(i) for i in body.get("seg_ids") or []]), kind, (body.get("note") or "").strip()[:8000],
                       "open", t, t)).lastrowid
    con.execute("UPDATE reviews SET updated_at=? WHERE id=?", (t, rnd["review_id"]))
    a = con.execute("SELECT * FROM annotations WHERE id=?", (aid,)).fetchone()
    p = anno_payload(a)
    p["history"] = []
    return p


def update_annotation(con, aid, body):
    a = con.execute("SELECT * FROM annotations WHERE id=?", (aid,)).fetchone()
    if not a:
        raise ReviewError(404, "找不到这条批注")
    sets, vals = [], []
    if "note" in body:
        sets.append("note=?"); vals.append((body.get("note") or "").strip()[:8000])
    if "kind" in body and body["kind"] in KINDS:
        sets.append("kind=?"); vals.append(body["kind"])
    if "status" in body and body["status"] in STATUS:
        sets.append("status=?"); vals.append(body["status"])
    if sets:
        t = now()
        con.execute("UPDATE annotations SET %s, updated_at=? WHERE id=?" % ", ".join(sets), vals + [t, aid])
        con.execute("UPDATE reviews SET updated_at=? WHERE id=?", (t, a["review_id"]))
    a = con.execute("SELECT * FROM annotations WHERE id=?", (aid,)).fetchone()
    p = anno_payload(a)
    p["history"] = history_of(con, a)
    return p


# --------------------------------------------------------------------------- 导入老师交回的批注

FEEDBACK_FORMAT = "paper-workbench/review-feedback"


def _rect(r):
    try:
        p, l, t, rr, b = int(r[0]), float(r[1]), float(r[2]), float(r[3]), float(r[4])
    except (TypeError, ValueError, IndexError):
        return None
    c = lambda v: max(0.0, min(1.0, round(v, 4)))
    return [max(0, p), c(l), c(t), c(rr), c(b)]


def import_feedback(con, rid, body):
    """老师在分享页里写的批注（导出成 JSON 文件交回来），并进对应那一轮。同一条重复导入只会更新。"""
    if not isinstance(body, dict) or body.get("format") != FEEDBACK_FORMAT:
        raise ReviewError(400, "这不是分享页导出的批注文件")
    get_review_row(con, rid)
    src = body.get("source") or {}
    rnd = None
    if src.get("round_id"):
        rnd = con.execute("SELECT * FROM review_rounds WHERE id=? AND review_id=?", (src.get("round_id"), rid)).fetchone()
    if not rnd and src.get("round"):
        rnd = con.execute("SELECT * FROM review_rounds WHERE review_id=? AND n=?", (rid, src.get("round"))).fetchone()
    if not rnd:
        raise ReviewError(400, "这份批注对应的轮次不在这份审阅里。请切换到老师看的那份审阅再导入。")
    seg_ids = {r["id"] for r in con.execute("SELECT id FROM review_segs WHERE round_id=?", (rnd["id"],))}
    reviewer = (body.get("reviewer") or "").strip()[:40] or "老师"
    rkey = re.sub(r"[^A-Za-z0-9_-]", "", str(body.get("reviewer_id") or ""))[:40] or "r"
    added = updated = 0
    t = now()
    for x in body.get("notes") or []:
        if not isinstance(x, dict):
            continue
        xid = re.sub(r"[^A-Za-z0-9_-]", "", str(x.get("id") or ""))[:40]
        if not xid:
            continue
        ext = rkey + ":" + xid
        side = "zh" if x.get("side") == "zh" else "en"
        rects = [r for r in (_rect(r) for r in (x.get("rects") or [])[:40]) if r]
        sids = [int(i) for i in (x.get("seg_ids") or []) if isinstance(i, int) and i in seg_ids]
        quote = norm(x.get("quote") or "")[:4000] or "（第 %d 页的框选区域）" % ((rects[0][0] + 1) if rects else 1)
        kind = x.get("kind") if x.get("kind") in KINDS else "other"
        note = (x.get("note") or "").strip()[:8000]
        if x.get("reply_to"):
            note = "回复 A%s：%s" % (re.sub(r"\D", "", str(x.get("reply_to")))[:6], note)
        old = con.execute("SELECT id FROM annotations WHERE round_id=? AND ext_id=?", (rnd["id"], ext)).fetchone()
        if old:
            con.execute("UPDATE annotations SET side=?, page=?, quote=?, rects=?, seg_ids=?, kind=?, note=?, author=?, updated_at=? WHERE id=?",
                        (side, rects[0][0] if rects else None, quote, json.dumps(rects), json.dumps(sids), kind, note, reviewer, t, old["id"]))
            updated += 1
            continue
        no = (con.execute("SELECT MAX(no) FROM annotations WHERE review_id=?", (rid,)).fetchone()[0] or 0) + 1
        con.execute("INSERT INTO annotations(review_id, round_id, no, side, page, quote, prefix, suffix, rects, seg_ids, kind, note, "
                    "status, author, ext_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (rid, rnd["id"], no, side, rects[0][0] if rects else None, quote, "", "", json.dumps(rects), json.dumps(sids),
                     kind, note, "open", reviewer, ext, t, t))
        added += 1
    con.execute("UPDATE reviews SET updated_at=? WHERE id=?", (t, rid))
    return {"ok": True, "added": added, "updated": updated, "reviewer": reviewer, "round": rnd["n"]}


# --------------------------------------------------------------------------- 审阅包

def _quote_block(text):
    return "\n".join("> " + line for line in (text or "").splitlines() or [""])


def build_pack(con, rid, n=None, include_all=False):
    r = get_review_row(con, rid)
    rnd = round_row(con, rid, n)
    segs = {s["id"]: s for s in con.execute("SELECT * FROM review_segs WHERE round_id=?", (rnd["id"],))}
    q = "SELECT * FROM annotations WHERE round_id=?" + ("" if include_all else " AND status='open'") + " ORDER BY no"
    annos = con.execute(q, (rnd["id"],)).fetchall()
    # 按在论文里出现的先后排
    def pos(a):
        ids = [i for i in _j(a["seg_ids"], []) if i in segs]
        return (segs[ids[0]]["idx"] if ids else 10 ** 9, a["no"])
    annos = sorted(annos, key=pos)
    en_name, zh_name = rnd["en_name"] or rnd["en_pdf"], rnd["zh_name"] or rnd["zh_pdf"]
    kinds = {}
    for a in annos:
        kinds[a["kind"] or "other"] = kinds.get(a["kind"] or "other", 0) + 1
    L = []
    L.append("# 审阅批注 · %s · 第 %d 轮" % (r["title"], rnd["n"]))
    L.append("")
    L.append("> 给论文项目的 Claude：")
    L.append("> 这是我对照英文 PDF 与中文 PDF 逐句审阅后留下的批注，共 %d 条。" % len(annos))
    L.append("> 每条都带着我选中的原文、它所在的整句英文与对应的中文、章节和页码，以及我的疑问或意见。")
    L.append("> 请逐条处理：")
    L.append("> 1. 在 tex 源码里找到对应位置（可以用整句英文搜索）；")
    L.append("> 2. 先判断我的意见是否成立：成立就修改英文；不成立请说明理由，不要硬改；")
    L.append("> 3. 按编号回复，格式为「A3：改了什么 / 为什么 / 中文稿是否需要同步重译」。")
    L.append("> 带「历史」的条目在之前的轮次提过，请参考当时的情况，避免重复同样的改法。")
    others = sorted({a["author"] for a in annos if a["author"]})
    if others:
        L.append("> 标着「来自%s」的是%s直接在稿子上写的批注，优先处理，并在回复里单独列出。" % ("/".join(others), "、".join(others)))
    L.append("")
    L.append("- 英文 PDF：%s" % en_name)
    L.append("- 中文 PDF：%s" % zh_name)
    L.append("- 本轮开始于：%s" % (rnd["created_at"] or "")[:16].replace("T", " "))
    if kinds:
        L.append("- 批注类型：" + "、".join("%s %d 条" % (KINDS.get(k, k), v) for k, v in kinds.items()))
    L.append("")
    for a in annos:
        ids = [i for i in _j(a["seg_ids"], []) if i in segs]
        ss = [segs[i] for i in ids]
        en = " ".join(s["en_text"] for s in ss if s["en_text"])
        zh = "".join(s["zh_text"] for s in ss if s["zh_text"])
        sec = next((s["section"] for s in ss if s["section"]), "")
        pg = (a["page"] + 1) if a["page"] is not None else None
        head = "## A%d · %s" % (a["no"], KINDS.get(a["kind"] or "other", "其他"))
        if a["author"]:
            head += " · 来自%s" % a["author"]
        bits = []
        if sec:
            bits.append("§ " + sec)
        if pg:
            bits.append("%s PDF 第 %d 页" % (SIDE[a["side"]], pg))
        if include_all:
            bits.append(STATUS.get(a["status"], a["status"]))
        if bits:
            head += " · " + " · ".join(bits)
        L.append(head)
        L.append("")
        L.append("**%s选中的%s**：「%s」" % (a["author"] or "我", SIDE[a["side"]], a["quote"]))
        L.append("")
        if en:
            L.append("**所在英文句**：")
            L.append(_quote_block(en))
            L.append("")
        if zh:
            L.append("**对应中文**：")
            L.append(_quote_block(zh))
            L.append("")
        if not en and not zh:
            L.append("（这段文字没有对应到正文句子，可能在公式、图表或页眉里，请按选中的原文和页码查找。）")
            L.append("")
        who = ("%s的批注" % a["author"]) if a["author"] else "我的批注"
        L.append("**%s**：" % who + (a["note"] or "（没写说明，请根据选中的文字判断哪里不妥）"))
        L.append("")
        hist = history_of(con, a)
        if hist or a["carry"]:
            L.append("**历史**：")
            for i, h in enumerate(hist):
                L.append("- 第 %d 轮%s%s" % (h["round"], "复审时仍未解决" if i else "提出",
                                         ("，当时的批注：" + h["note"]) if h["note"] and h["note"] != (a["note"] or "") else ""))
            if a["carry"] == "same":
                L.append("- 本轮重新编译后，这句话没有变化。")
            elif a["carry"] == "changed":
                L.append("- 本轮这句话已经改过。上一轮的原句：")
                L.append("  " + _quote_block(a["prev_text"] or "").replace("\n", "\n  "))
            elif a["carry"] == "lost":
                L.append("- 本轮找不到原句了（可能被删除或大幅改写）。上一轮的原句：")
                L.append("  " + _quote_block(a["prev_text"] or a["quote"]).replace("\n", "\n  "))
            L.append("")
    if not annos:
        L.append("（本轮还没有待处理的批注。）")
        L.append("")
    return r["title"], rnd["n"], "\n".join(L).rstrip() + "\n"


# --------------------------------------------------------------------------- 路由

def route(con, method, parts, q, read_body, pdf_dir, export_dir, safe_filename):
    """parts 已去掉开头的 'reviews' / 'annotations'。返回 None 表示没有这个接口。"""
    if parts[0] == "annotations":
        if parts == ["annotations"] and method == "POST":
            return add_annotation(con, read_body())
        if len(parts) == 2:
            try:
                aid = int(parts[1])
            except ValueError:
                raise ReviewError(404, "找不到这条批注")
            if method == "POST":
                return update_annotation(con, aid, read_body())
            if method == "DELETE":
                a = con.execute("SELECT review_id FROM annotations WHERE id=?", (aid,)).fetchone()
                if not a:
                    raise ReviewError(404, "找不到这条批注")
                con.execute("DELETE FROM annotations WHERE id=?", (aid,))
                return {"ok": True}
        return None
    if parts == ["reviews"]:
        if method == "GET":
            return {"reviews": list_reviews(con)}
        if method == "POST":
            return create_review(con, read_body(), pdf_dir)
        return None
    try:
        rid = int(parts[1])
    except (ValueError, IndexError):
        raise ReviewError(404, "找不到这份审阅")
    sub = parts[2:]
    if not sub:
        if method == "GET":
            return review_payload(con, rid, int(q["round"]) if q.get("round") else None)
        if method == "DELETE":
            get_review_row(con, rid)
            con.execute("DELETE FROM reviews WHERE id=?", (rid,))
            return {"ok": True}
    elif sub == ["feedback"] and method == "POST":
        return import_feedback(con, rid, read_body())
    elif sub == ["rounds"] and method == "POST":
        return new_round(con, rid, read_body(), pdf_dir)
    elif sub == ["rename"] and method == "POST":
        title = (read_body().get("title") or "").strip()
        if not title:
            raise ReviewError(400, "标题不能为空")
        get_review_row(con, rid)
        con.execute("UPDATE reviews SET title=?, updated_at=? WHERE id=?", (title[:200], now(), rid))
        return {"ok": True, "title": title[:200]}
    elif sub == ["pack"]:
        if method == "GET":
            title, n, text = build_pack(con, rid, int(q["round"]) if q.get("round") else None, q.get("all") == "1")
            return {"text": text, "name": "%s · 审阅批注 · 第%d轮.md" % (safe_filename(title), n)}
        if method == "POST":
            b = read_body()
            title, n, text = build_pack(con, rid, b.get("round"), bool(b.get("all")))
            name = "%s · 审阅批注 · 第%d轮.md" % (safe_filename(title), n)
            os.makedirs(export_dir, exist_ok=True)
            path = os.path.join(export_dir, name)
            with open(path, "w", encoding="utf-8", newline="\n") as f:
                f.write(text)
            return {"ok": True, "path": os.path.abspath(path), "name": name}
    return None
