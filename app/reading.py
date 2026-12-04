"""论文阅读模式：按 arXiv ID 抓取英文原文，调用翻译接口逐句 / 逐段翻译。

只用 Python 标准库。
- 原文：优先 arxiv.org/html/<id>（LaTeXML 生成的 HTML），没有就试 ar5iv，再不行只取摘要。
- 翻译：OpenAI 兼容的大模型接口（DeepSeek、通义千问、Kimi、Ollama 等都可以）、DeepL、Google 翻译网页接口。
  公式先换成占位符再送去翻译，翻译回来再换回去，保证公式一个字符都不变。
"""
import html
import json
import re
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from html.parser import HTMLParser

UA = "PaperWorkbench/0.3 (local reading tool)"

# --------------------------------------------------------------------------- 网络


class FetchError(Exception):
    pass


# 代理：""=跟随系统（环境变量 HTTP(S)_PROXY，Windows 上还会读“设置 → 网络 → 代理”里的手动代理）；
# "direct"=不走代理；其他=代理地址，例如 http://127.0.0.1:7890
_proxy = ""


def set_proxy(value):
    global _proxy
    v = (value or "").strip()
    if v and v.lower() not in ("direct", "none", "off", "不走代理") and "://" not in v:
        v = "http://" + v
    _proxy = v


def _opener():
    if not _proxy:
        return urllib.request.build_opener()
    if _proxy.lower() in ("direct", "none", "off", "不走代理"):
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return urllib.request.build_opener(urllib.request.ProxyHandler({"http": _proxy, "https": _proxy}))


def describe_proxy():
    if _proxy and _proxy.lower() in ("direct", "none", "off", "不走代理"):
        return "不走代理（直连）"
    if _proxy:
        return "手动代理 " + _proxy
    sys_p = urllib.request.getproxies()
    p = sys_p.get("https") or sys_p.get("http")
    return ("系统代理 " + p) if p else "没检测到系统代理（直连）"


def http(url, data=None, headers=None, timeout=45, method=None, raw=False):
    """返回 (最终 URL, 状态码, 文本或字节)。HTTP 错误也返回内容，网络错误抛 FetchError。"""
    h = {"User-Agent": UA}
    h.update(headers or {})
    if isinstance(data, str):
        data = data.encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=h, method=method)
    try:
        with _opener().open(req, timeout=timeout) as r:
            body = r.read()
            if raw:
                return r.geturl(), r.status, body
            charset = r.headers.get_content_charset() or "utf-8"
            return r.geturl(), r.status, body.decode(charset, "replace")
    except urllib.error.HTTPError as e:
        try:
            body = e.read().decode("utf-8", "replace")
        except Exception:  # noqa
            body = ""
        return url, e.code, body
    except urllib.error.URLError as e:
        raise FetchError("连不上 %s（%s）。当前网络：%s" % (urllib.parse.urlparse(url).netloc, e.reason, describe_proxy()))
    except (TimeoutError, OSError) as e:
        raise FetchError("访问 %s 超时或失败（%s）。当前网络：%s" % (urllib.parse.urlparse(url).netloc, e, describe_proxy()))


# --------------------------------------------------------------------------- arXiv ID

_NEW_ID = re.compile(r"(\d{4}\.\d{4,5})(v\d+)?")
_OLD_ID = re.compile(r"([a-z\-]+(?:\.[A-Z]{2})?/\d{7})(v\d+)?", re.I)


def normalize_arxiv_id(s):
    s = (s or "").strip()
    s = re.sub(r"^(arxiv:|arXiv:)\s*", "", s)
    m = re.search(r"arxiv\.org/(?:abs|pdf|html)/([^\s?#]+)", s)
    if m:
        s = m.group(1)
    s = re.sub(r"\.pdf$", "", s).strip("/")
    m = _NEW_ID.fullmatch(s) or _NEW_ID.search(s)
    if m:
        return m.group(1) + (m.group(2) or "")
    m = _OLD_ID.fullmatch(s)
    if m:
        return m.group(1) + (m.group(2) or "")
    return None


def fetch_meta(aid):
    """arXiv API：标题、作者、摘要。失败返回 None。"""
    bare = re.sub(r"v\d+$", "", aid)
    try:
        _, code, text = http("https://export.arxiv.org/api/query?id_list=" + urllib.parse.quote(bare), timeout=30)
    except FetchError:
        return None
    if code != 200:
        return None
    ns = {"a": "http://www.w3.org/2005/Atom"}
    try:
        root = ET.fromstring(text)
    except ET.ParseError:
        return None
    e = root.find("a:entry", ns)
    if e is None or e.find("a:title", ns) is None:
        return None
    clean = lambda x: re.sub(r"\s+", " ", x or "").strip()
    title = clean(e.findtext("a:title", "", ns))
    if not title or title.lower() == "error":
        return None
    ax = {"x": "http://arxiv.org/schemas/atom"}
    return {
        "title": title,
        "abstract": clean(e.findtext("a:summary", "", ns)),
        "authors": [clean(a.findtext("a:name", "", ns)) for a in e.findall("a:author", ns)],
        "published": (e.findtext("a:published", "", ns) or "")[:10],
        "journal_ref": clean(e.findtext("x:journal_ref", "", ax)),
        "comment": clean(e.findtext("x:comment", "", ax)),
    }


# --------------------------------------------------------------------------- 会议 / 期刊（论文库用）
# 依次看：arXiv 的 journal_ref → arXiv 作者备注里的 “Accepted at …” → DBLP → Semantic Scholar。都没有就算预印本。

# 常见会议 / 期刊的简称；type：conf 会议，journal 期刊
VENUES = [
    ("NeurIPS", "conf", r"NeurIPS|NIPS|Neural Information Processing Systems"),
    ("ICML", "conf", r"ICML|International Conference on Machine Learning"),
    ("ICLR", "conf", r"ICLR|International Conference on Learning Representations"),
    ("AAAI", "conf", r"AAAI"),
    ("IJCAI", "conf", r"IJCAI"),
    ("ACL", "conf", r"ACL|Annual Meeting of the Association for Computational Linguistics"),
    ("EMNLP", "conf", r"EMNLP|Empirical Methods in Natural Language Processing"),
    ("NAACL", "conf", r"NAACL|North American Chapter of the Association for Computational Linguistics"),
    ("EACL", "conf", r"EACL"), ("COLING", "conf", r"COLING"), ("COLM", "conf", r"COLM"),
    ("CVPR", "conf", r"CVPR|Computer Vision and Pattern Recognition"),
    ("ICCV", "conf", r"ICCV|International Conference on Computer Vision"),
    ("ECCV", "conf", r"ECCV|European Conference on Computer Vision"),
    ("KDD", "conf", r"KDD|Knowledge Discovery and Data Mining"),
    ("WWW", "conf", r"WWW|The Web Conference"), ("SIGIR", "conf", r"SIGIR"), ("CIKM", "conf", r"CIKM"),
    ("WSDM", "conf", r"WSDM"), ("ICDE", "conf", r"ICDE"), ("VLDB", "conf", r"VLDB|PVLDB"),
    ("SIGMOD", "conf", r"SIGMOD"), ("CHI", "conf", r"CHI"), ("UIST", "conf", r"UIST"), ("CSCW", "conf", r"CSCW"),
    ("MM", "conf", r"ACM MM|ACM Multimedia"), ("ICRA", "conf", r"ICRA"), ("IROS", "conf", r"IROS"),
    ("CoRL", "conf", r"CoRL"), ("RSS", "conf", r"Robotics: Science and Systems"), ("AISTATS", "conf", r"AISTATS"),
    ("UAI", "conf", r"UAI"), ("COLT", "conf", r"COLT"), ("INTERSPEECH", "conf", r"INTERSPEECH"),
    ("ICASSP", "conf", r"ICASSP"), ("MICCAI", "conf", r"MICCAI"), ("ICSE", "conf", r"ICSE"),
    ("TACL", "journal", r"TACL|Transactions of the Association for Computational Linguistics"),
    ("JMLR", "journal", r"JMLR|Journal of Machine Learning Research"),
    ("TMLR", "journal", r"TMLR|Transactions on Machine Learning Research"),
    ("TPAMI", "journal", r"TPAMI|Pattern Analysis and Machine Intelligence"),
    ("IJCV", "journal", r"IJCV|International Journal of Computer Vision"),
    ("TIP", "journal", r"IEEE Trans(?:actions|\.)? on Image Processing"),
    ("TKDE", "journal", r"TKDE|Knowledge and Data Engineering"),
    ("TNNLS", "journal", r"TNNLS|Neural Networks and Learning Systems"),
    ("Nature", "journal", r"Nature(?! Communications| Machine| Methods)"),
    ("Nature Communications", "journal", r"Nature Communications|Nat\. Commun"),
    ("Nature Machine Intelligence", "journal", r"Nature Machine Intelligence"),
    ("Science", "journal", r"Science(?! China|s)"),
    ("PNAS", "journal", r"PNAS|Proceedings of the National Academy of Sciences"),
]
_VENUE_RE = [(n, t, re.compile(r"(?<![A-Za-z])(?:%s)(?![a-z])" % pat)) for n, t, pat in VENUES]
_YEAR = re.compile(r"(?<!\d)(?:19|20)\d{2}(?!\d)|'(\d{2})(?!\d)")
_ACCEPT = re.compile(r"(?:accepted|to appear|published|presented|appear(?:s|ed)?|camera[- ]ready|oral|spotlight)"
                     r"[^.;]{0,24}?\b(?:at|to|by|in|for)\s+(?:the\s+)?([^.;()\[\]]{3,90})", re.I)


def _year_of(text, fallback=None):
    m = _YEAR.search(text or "")
    if not m:
        return fallback
    return ("20" + m.group(1)) if m.group(1) else m.group(0)


def short_venue(text, year=None):
    """把一段会议 / 期刊名字压成 {name, type, full}，认不出的保留原文（截短）。"""
    text = re.sub(r"\s+", " ", text or "").strip(" ,.;:")
    if not text or re.fullmatch(r"(?i)(arxiv(\.org)?|corr|preprint|arxiv preprint.*|corr abs/.*)", text):
        return None
    y = _year_of(text, year)
    for name, typ, rx in _VENUE_RE:
        if rx.search(text):
            ws = re.search(r"(?i)\bworkshops?\b|\bfindings\b", text)
            if ws and re.search(r"(?i)findings", text):
                name = "Findings of " + name
            elif ws:
                name = name + " Workshop"
            return {"name": name + (" " + y if y else ""), "type": typ, "full": text[:200]}
    typ = "journal" if re.search(r"(?i)journal|transactions|letters|review|magazine", text) else \
        "conf" if re.search(r"(?i)conference|proceedings|symposium|workshop|meeting", text) else "other"
    name = re.sub(r"(?i)^(proceedings of (the )?|in )", "", text)
    name = re.sub(r",?\s*(vol(ume)?\.?|pp\.?|pages)\s.*$", "", name, flags=re.I).strip(" ,.")
    name = re.sub(r"[\s,]*\d[\d\s,.\-–:()]*$", "", name).strip(" ,") or name
    if len(name) > 60:
        name = name[:58].rstrip() + "…"
    if y and y not in name:
        name += " " + y
    return {"name": name, "type": typ, "full": text[:200]}


def venue_from_arxiv(meta):
    year = (meta.get("published") or "")[:4] or None
    jr = meta.get("journal_ref") or ""
    if jr:
        v = short_venue(jr, None)
        if v:
            v["src"] = "arxiv"
            return v
    com = meta.get("comment") or ""
    m = _ACCEPT.search(com)
    if m:
        v = short_venue(m.group(1), _year_of(com, None))
        if v and v["type"] != "other":
            v["src"] = "arxiv"
            return v
    for name, typ, rx in _VENUE_RE:      # 备注里直接写 “NeurIPS 2023” 之类
        hit = rx.search(com)
        if hit and re.search(r"(?i)accept|appear|publish|camera|oral|spotlight|proceedings|main conference", com):
            y = _year_of(com[hit.start():hit.start() + 40], None) or _year_of(com, None)
            return {"name": name + (" " + y if y else ""), "type": typ, "full": com[:200], "src": "arxiv"}
    return None


def _norm_title(t):
    return re.sub(r"[^a-z0-9]+", "", (t or "").lower())


def venue_from_dblp(title):
    if not title:
        return None
    q = urllib.parse.quote(re.sub(r"[^\w\s-]", " ", title)[:200])
    _, code, text = http("https://dblp.org/search/publ/api?format=json&h=10&q=" + q, timeout=15)
    if code != 200:
        return None
    try:
        hits = (json.loads(text).get("result", {}).get("hits", {}) or {}).get("hit") or []
    except ValueError:
        return None
    want = _norm_title(title)
    for h in hits:
        info = h.get("info") or {}
        if _norm_title(info.get("title")) != want or info.get("venue") in (None, "CoRR"):
            continue
        if "Informal" in (info.get("type") or ""):
            continue
        venue = info.get("venue")
        venue = venue[0] if isinstance(venue, list) else venue
        v = short_venue(venue, info.get("year"))
        if v:
            if v["type"] == "other":
                v["type"] = "journal" if "Journal" in (info.get("type") or "") else "conf"
            v["src"] = "dblp"
            return v
    return None


def venue_from_s2(aid, title):
    fields = "?fields=title,venue,year,journal,publicationVenue"
    if aid:
        url = "https://api.semanticscholar.org/graph/v1/paper/arXiv:" + urllib.parse.quote(re.sub(r"v\d+$", "", aid)) + fields
    elif title:
        url = "https://api.semanticscholar.org/graph/v1/paper/search/match?query=" + urllib.parse.quote(title[:300]) + "&" + fields[1:]
    else:
        return None
    _, code, text = http(url, timeout=15)
    if code != 200:
        return None
    try:
        d = json.loads(text)
    except ValueError:
        return None
    if isinstance(d.get("data"), list):
        d = d["data"][0] if d["data"] else {}
    pv = d.get("publicationVenue") or {}
    name = pv.get("name") or d.get("venue") or (d.get("journal") or {}).get("name") or ""
    v = short_venue(name, str(d["year"]) if d.get("year") else None)
    if not v:
        return None
    if v["type"] == "other" and pv.get("type") in ("conference", "journal"):
        v["type"] = "conf" if pv["type"] == "conference" else "journal"
    v["src"] = "s2"
    return v


def lookup_venue(aid=None, title=None):
    """返回 {name, type, full, src} 或 None（确实查不到 = 预印本）。网络全失败时抛 FetchError。"""
    errors, tried = [], 0
    meta = None
    if aid:
        try:
            meta = fetch_meta(aid)
            tried += 1 if meta else 0
        except FetchError as e:
            errors.append(str(e))
        if meta:
            title = title or meta.get("title")
            v = venue_from_arxiv(meta)
            if v:
                return v
    steps = ([lambda: venue_from_dblp(title)] if title else []) + ([lambda: venue_from_s2(aid, title)] if aid or title else [])
    for fn in steps:
        try:
            v = fn()
            tried += 1
            if v:
                return v
        except FetchError as e:
            errors.append(str(e))
    if not tried and errors:
        raise FetchError(errors[0])
    return None


# --------------------------------------------------------------------------- LaTeXML HTML 解析

VOID = {"br", "img", "hr", "meta", "link", "input", "col", "area", "base", "wbr", "source", "embed", "param", "track"}


class Node:
    __slots__ = ("tag", "attrs", "children", "parent")

    def __init__(self, tag, attrs=None, parent=None):
        self.tag, self.attrs, self.children, self.parent = tag, dict(attrs or {}), [], parent

    @property
    def cls(self):
        return self.attrs.get("class") or ""

    def has(self, *names):
        c = self.cls.split()
        return any(n in c for n in names)

    def iter(self):
        for ch in self.children:
            if isinstance(ch, Node):
                yield ch
                yield from ch.iter()

    def find_all(self, pred):
        return [n for n in self.iter() if pred(n)]


class TreeBuilder(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = Node("#root")
        self.cur = self.root

    def handle_starttag(self, tag, attrs):
        n = Node(tag, attrs, self.cur)
        self.cur.children.append(n)
        if tag not in VOID:
            self.cur = n

    def handle_startendtag(self, tag, attrs):
        self.cur.children.append(Node(tag, attrs, self.cur))

    def handle_endtag(self, tag):
        n = self.cur
        while n is not None and n.tag != tag:
            n = n.parent
        if n is not None and n.parent is not None:
            self.cur = n.parent

    def handle_data(self, data):
        self.cur.children.append(data)


SKIP_TAGS = {"script", "style", "nav", "header", "footer", "button", "form", "noscript", "svg", "head", "annotation",
             "annotation-xml"}
SKIP_CLASSES = ("ltx_page_footer", "ltx_authors", "ltx_bibliography", "ltx_TOC", "ltx_dates", "ltx_note",
                "ltx_role_affiliation", "ltx_classification", "ltx_page_logo", "ltx_tocentry", "ltx_toclist",
                "package-alerts", "html-header-nav", "ar5iv-footer", "ltx_ERROR", "ltx_rdf", "sr-only", "modal",
                "ltx_pagination", "ltx_author_notes")


def _skip(n):
    return n.tag in SKIP_TAGS or n.has(*SKIP_CLASSES) or n.attrs.get("id") in ("header", "footer")


def _norm(s):
    return re.sub(r"\s+", " ", s).strip()


def inline_text(n):
    """把一个元素拍平成一行文字，公式换成 $…$ / $$…$$。"""
    out = []

    def walk(x):
        if isinstance(x, str):
            out.append(x)
            return
        if _skip(x):
            return
        if x.tag == "math":
            alt = (x.attrs.get("alttext") or "").strip()
            if alt:
                alt = alt.replace("\n", " ")
                if x.attrs.get("display") == "block":
                    out.append(" $$" + alt + "$$ ")
                else:
                    out.append("$" + alt + "$")
            return
        if x.tag == "br":
            out.append(" ")
            return
        if x.tag in ("img", "figure", "table") and not x.has("ltx_tabular"):
            return
        for ch in x.children:
            walk(ch)

    walk(n)
    text = _norm("".join(out))
    text = re.sub(r"\s+([,.;:)\]])", r"\1", text)
    text = re.sub(r"([(\[])\s+", r"\1", text)
    return text


def _eq_tex(table):
    rows = [r for r in table.iter() if r.tag == "tr" and r.has("ltx_eqn_row", "ltx_equation")] or \
           [r for r in table.iter() if r.tag == "tr"]
    lines, tags = [], []
    for r in rows:
        parts = []
        for cell in r.children:
            if not isinstance(cell, Node):
                continue
            if cell.has("ltx_eqn_eqno"):
                t = _norm(inline_text_raw(cell)).strip("()")
                if t:
                    tags.append(t)
                continue
            for m in cell.find_all(lambda z: z.tag == "math") if cell.tag != "math" else [cell]:
                alt = (m.attrs.get("alttext") or "").strip()
                if alt:
                    parts.append(alt)
        if parts:
            lines.append(" ".join(parts))
    if not lines:
        return None
    if len(lines) == 1:
        tex = lines[0]
        if len(tags) == 1:
            tex += r" \tag{" + tags[0] + "}"
        return tex
    return r"\begin{gathered}" + r" \\ ".join(lines) + r"\end{gathered}"


def inline_text_raw(n):
    out = []
    for x in [n] + list(n.iter()):
        if isinstance(x, Node):
            for ch in x.children:
                if isinstance(ch, str):
                    out.append(ch)
    return " ".join(out)


FRAG_DROP = {"script", "style", "iframe", "embed", "form", "input", "button", "textarea", "select", "link", "meta",
             "noscript", "head", "title", "base"}


def make_resolver(page_url, base_href=None):
    """arXiv HTML 里的相对地址有两种写法：'2611.41696v1/x.png'（相对 /html/）和 'x1.png'（相对论文目录）。"""
    p = urllib.parse.urlparse(page_url)
    html_root = "%s://%s/html/" % (p.scheme, p.netloc)
    page_dir = page_url if page_url.endswith("/") else page_url + "/"

    def resolve(src):
        src = (src or "").strip()
        if not src or src.startswith(("data:", "#")) or re.match(r"^[a-z][a-z0-9+.-]*:", src, re.I):
            return src
        if base_href:
            return urllib.parse.urljoin(urllib.parse.urljoin(page_url, base_href), src)
        if src.startswith("/"):
            return urllib.parse.urljoin(page_url, src)
        if "ar5iv" in p.netloc:
            return urllib.parse.urljoin(page_url, src)
        if re.match(r"^\d{4}\.\d{4,5}(v\d+)?/", src):
            return urllib.parse.urljoin(html_root, src)
        return urllib.parse.urljoin(page_dir, src)

    return resolve


def serialize(node, resolve, page_url, drop=()):
    """把一个元素原样写回 HTML（去掉脚本和事件属性，地址改成绝对地址），用来在 iframe 里按原文样式显示图表。"""
    out = []

    def attrs_of(x):
        parts = []
        for k, v in x.attrs.items():
            if v is None:
                parts.append(k)
                continue
            kl = k.lower()
            if kl.startswith("on"):
                continue
            if kl in ("src", "href", "data", "xlink:href", "poster"):
                if re.match(r"^\s*(javascript|vbscript|data:text/html)", v, re.I):
                    continue
                v = (page_url + v) if (kl == "href" and v.startswith("#")) else resolve(v)
            if kl == "srcset":
                continue
            parts.append('%s="%s"' % (k, html.escape(v, quote=True)))
        return (" " + " ".join(parts)) if parts else ""

    def walk(x):
        if isinstance(x, str):
            out.append(html.escape(x, quote=False))
            return
        if x.tag in FRAG_DROP or x in drop or x.tag.startswith("#"):
            if x.tag == "#root":
                for ch in x.children:
                    walk(ch)
            return
        if x.has("sr-only", "ltx_note"):
            return
        if x.tag == "object":  # LaTeXML 用 <object> 放 SVG 图，换成 <img> 不会执行里面的脚本
            data = x.attrs.get("data")
            if data:
                a = {k: v for k, v in x.attrs.items() if k in ("class", "style", "width", "height", "id")}
                a["src"] = data
                out.append("<img" + attrs_of(Node("img", a)) + ' alt="">')
            return
        out.append("<" + x.tag + attrs_of(x) + ">")
        if x.tag in VOID:
            return
        for ch in x.children:
            walk(ch)
        out.append("</" + x.tag + ">")

    walk(node)
    return "".join(out)


def parse_latexml(page, page_url):
    """返回 (标题, 块列表, 样式表地址)。块：heading / para / math / figure / code。"""
    tb = TreeBuilder()
    tb.feed(page)
    tb.close()
    root = tb.root
    base_el = next((x for x in root.iter() if x.tag == "base" and x.attrs.get("href")), None)
    resolve = make_resolver(page_url, base_el.attrs["href"] if base_el is not None else None)
    blocks, state = [], {"title": None, "prefix": ""}
    css = []
    for l in root.iter():
        if l.tag == "link" and "stylesheet" in (l.attrs.get("rel") or "") and l.attrs.get("href"):
            href = resolve(l.attrs["href"])
            if re.search(r"ar5iv|arxiv-html|latexml|ltx", href, re.I):
                css.append(href)

    def heading_level(n):
        try:
            return max(1, min(6, int(n.tag[1])))
        except (ValueError, IndexError):
            return 3

    def emit_para(text, parent=None):
        text = (state["prefix"] + text).strip() if state["prefix"] else text
        state["prefix"] = ""
        if not text:
            return
        # 同一段被中间插的图打断（原文里图浮在段落中间）：把后半段接回前半段，图放在段后
        if parent is not None:
            i = len(blocks) - 1
            while i >= 0 and blocks[i]["type"] == "figure":
                i -= 1
            if 0 <= i < len(blocks) - 1 and blocks[i]["type"] == "para" and blocks[i].get("_pp") is parent \
                    and not text[:1].isupper():
                blocks[i]["text"] += " " + text
                return
        blocks.append({"type": "para", "text": text, "_pp": parent})

    def figure(n):
        imgs = []
        for im in n.find_all(lambda z: z.tag in ("img", "object")):
            src = im.attrs.get("src") if im.tag == "img" else im.attrs.get("data")
            if src and not src.startswith("data:") and "logo" not in (im.cls + src):
                imgs.append(resolve(src))
        caps, cap_nodes = [], set()
        for fc in n.find_all(lambda z: z.tag == "figcaption"):
            p = fc.parent
            while p is not None and p.tag != "figure":
                p = p.parent
            if p is n:
                caps.append(inline_text(fc))
                cap_nodes.add(fc)
        cap = " ".join(c for c in caps if c)
        is_table = n.has("ltx_table") or bool(re.match(r"^(Table|TABLE)\b", cap))
        body = serialize(n, resolve, page_url.split("#")[0], drop=cap_nodes)
        has_body = bool(imgs) or bool(n.find_all(lambda z: z.tag in ("svg", "table", "pre") or z.has("ltx_listing")))
        if len(body) > 800000 or not has_body:
            body = None
        if cap or imgs or body:
            blocks.append({"type": "figure", "caption": cap, "imgs": imgs[:12], "table": is_table, "html": body})

    def walk(n):
        for ch in n.children:
            if not isinstance(ch, Node) or _skip(ch):
                continue
            t = ch.tag
            if re.fullmatch(r"h[1-6]", t) and (ch.has("ltx_title") or "ltx_" in ch.cls):
                text = inline_text(ch)
                if ch.has("ltx_title_document"):
                    state["title"] = text
                    blocks.append({"type": "heading", "level": 1, "text": text})
                elif ch.has("ltx_title_abstract"):
                    blocks.append({"type": "heading", "level": 2, "text": text or "Abstract"})
                elif ch.has("ltx_runin", "ltx_title_theorem", "ltx_title_proof", "ltx_title_definition"):
                    if text:
                        state["prefix"] = "**" + text + "** "
                elif ch.has("ltx_title_paragraph", "ltx_title_subparagraph"):
                    if text:
                        blocks.append({"type": "heading", "level": 4, "text": text})
                elif text:
                    blocks.append({"type": "heading", "level": heading_level(ch), "text": text})
            elif t == "figure" or ch.has("ltx_float"):
                figure(ch)
            elif t == "table" and ch.has("ltx_equation", "ltx_equationgroup", "ltx_eqn_table"):
                tex = _eq_tex(ch)
                if tex:
                    blocks.append({"type": "math", "tex": tex})
            elif t == "p" or ch.has("ltx_p"):
                emit_para(inline_text(ch), ch.parent)
            elif ch.has("ltx_listing") or t == "pre":
                lines = [inline_text_raw(l).strip() for l in ch.find_all(lambda z: z.has("ltx_listingline"))]
                code = "\n".join(lines) if lines else inline_text_raw(ch)
                if code.strip():
                    blocks.append({"type": "code", "text": code})
            elif t == "li" or ch.has("ltx_item"):
                tag = next((inline_text(x) for x in ch.children if isinstance(x, Node) and x.has("ltx_tag")), "")
                state["prefix"] = (tag + " ") if tag else ""
                walk(ch)
                state["prefix"] = ""
            elif ch.has("ltx_tag") and n.has("ltx_item"):
                continue
            elif t == "math":
                emit_para(inline_text(ch))
            else:
                walk(ch)

    main = next((x for x in root.iter() if x.has("ltx_page_main", "ltx_document")), None) or root
    walk(main)
    if state["title"]:  # 有些论文在摘要后又手排了一遍标题
        key = _norm(state["title"]).lower()
        blocks = [b for i, b in enumerate(blocks)
                  if not (b["type"] == "para" and i < 8 and _norm(b["text"]).strip("* ").lower() == key)]
    if not state["title"]:
        t = next((x for x in root.iter() if x.tag == "title"), None)
        if t is not None:
            state["title"] = re.sub(r"^\[[^\]]+\]\s*", "", _norm(inline_text_raw(t)))
    for b in blocks:
        b.pop("_pp", None)
    return state["title"], blocks, css


def fetch_paper(aid):
    """抓取一篇 arXiv 论文。返回 {id, title, authors, abstract, url, source, blocks, note}。"""
    meta = fetch_meta(aid) or {}
    tried, errors = [], []
    for url, label in (("https://arxiv.org/html/" + aid, "arxiv-html"),
                       ("https://ar5iv.labs.arxiv.org/html/" + aid, "ar5iv")):
        try:
            final, code, page = http(url, timeout=60)
        except FetchError as e:
            errors.append(str(e))
            continue
        tried.append(label)
        if code != 200 or "ltx_document" not in page or "/abs/" in urllib.parse.urlparse(final).path:
            continue
        title, blocks, css = parse_latexml(page, final)
        n_para = sum(1 for b in blocks if b["type"] == "para")
        if n_para < 2:
            continue
        return {"id": aid, "title": meta.get("title") or title or aid, "authors": meta.get("authors") or [],
                "abstract": meta.get("abstract"), "published": meta.get("published"),
                "url": "https://arxiv.org/abs/" + aid, "html_url": final, "source": label, "blocks": blocks,
                "css": css, "note": None}
    if meta:
        blocks = [{"type": "heading", "level": 1, "text": meta["title"]},
                  {"type": "heading", "level": 2, "text": "Abstract"},
                  {"type": "para", "text": meta["abstract"]}]
        return {"id": aid, "title": meta["title"], "authors": meta.get("authors") or [], "abstract": meta["abstract"],
                "published": meta.get("published"), "url": "https://arxiv.org/abs/" + aid, "html_url": None,
                "source": "abstract", "blocks": blocks,
                "note": "这篇论文在 arXiv 上没有 HTML 全文版本，只取到了标题和摘要。"}
    if errors and not tried:
        raise FetchError(errors[0] + "。请检查网络，或者确认能在浏览器里打开 arxiv.org。")
    raise FetchError("在 arXiv 上没找到 %s，确认一下编号对不对。" % aid)


# --------------------------------------------------------------------------- 翻译

LANGS = {
    "zh-CN": ("简体中文", "ZH-HANS", "zh-CN"),
    "zh-TW": ("繁體中文", "ZH-HANT", "zh-TW"),
    "ja": ("日本語", "JA", "ja"),
    "ko": ("한국어", "KO", "ko"),
}

DEFAULT_CONFIG = {
    "provider": "openai",          # openai | deepl | google
    "base_url": "https://api.deepseek.com/v1",
    "model": "deepseek-chat",
    "api_key": "",
    "deepl_key": "",
    "target_lang": "zh-CN",
    "glossary": "",
    "concurrency": 3,
    "chatgpt_model": "",           # provider=chatgpt 时用：ChatGPT 订阅里的模型
    "proxy": "",                   # 空=跟随系统；direct=不走代理；或 http://127.0.0.1:7890
}

_MATH = re.compile(r"\$\$.+?\$\$|(?<!\\)\$[^$\n]+?(?<!\\)\$|\\\(.+?\\\)|\\\[.+?\\\]")
_PH_BACK = re.compile(r"[\[［【]\s*[MmＭ]\s*(\d+)\s*[\]］】]")


class TranslateError(Exception):
    pass


def mask(text):
    maths = []

    def rep(m):
        maths.append(m.group(0))
        return "[M%d]" % len(maths)

    return _MATH.sub(rep, text), maths


def unmask(text, maths):
    used = set()

    def rep(m):
        i = int(m.group(1))
        if 1 <= i <= len(maths):
            used.add(i)
            return maths[i - 1]
        return m.group(0)

    out = _PH_BACK.sub(rep, text)
    missing = [maths[i - 1] for i in range(1, len(maths) + 1) if i not in used]
    if missing:  # 翻译时弄丢了占位符：把公式补在句末，宁可位置不准也不能丢
        out = out.rstrip() + " " + " ".join(missing)
    return out


def _glossary_lines(cfg):
    lines = [l.strip() for l in (cfg.get("glossary") or "").splitlines() if l.strip()]
    return lines[:200]


def _chat_url(base):
    base = (base or "").strip().rstrip("/")
    if not base:
        raise TranslateError("还没有填接口地址（Base URL）。")
    return base if base.endswith("/chat/completions") else base + "/chat/completions"


def _openai(cfg, items, lang_name, context):
    gl = _glossary_lines(cfg)
    system = (
        "你是一名资深的学术论文译者，负责把英文论文翻译成%s，供研究者对照阅读。\n"
        "要求：\n"
        "1. 忠实准确，符合该领域%s论文的表达习惯；术语译法前后一致，专业术语第一次出现时可在译名后用括号保留英文。\n"
        "2. 形如 [M1]、[M2] 的占位符代表公式，必须原样保留在译文中合适的位置，不能删除、合并或改写。\n"
        "3. 引用标记（如 [12]、(Smith et al., 2021)）、模型名、数据集名、代码保持原样。\n"
        "4. 输入是一个 JSON 字符串数组，每个元素是一个标题或一句话。输出必须是同样长度的 JSON 字符串数组，按顺序一一对应，"
        "不要合并、拆分或省略任何一项，不要输出数组以外的任何内容。"
    ) % (lang_name, lang_name)
    if gl:
        system += "\n5. 按下面的术语表翻译：\n" + "\n".join(gl)
    user = ""
    if context:
        user += "（上下文，仅供理解，不要翻译）" + context + "\n\n"
    user += json.dumps(items, ensure_ascii=False)
    if cfg.get("provider") == "chatgpt":
        import chatgpt_auth
        try:
            content = chatgpt_auth.respond((cfg.get("chatgpt_model") or "").strip(), system, user)
        except chatgpt_auth.AuthError as e:
            raise TranslateError(str(e))
        return _parse_llm(content, items)
    body = {"model": (cfg.get("model") or "").strip(), "temperature": 0.2,
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]}
    if not body["model"]:
        raise TranslateError("还没有填模型名称。")
    headers = {"Content-Type": "application/json"}
    if cfg.get("api_key"):
        headers["Authorization"] = "Bearer " + cfg["api_key"].strip()
    try:
        _, code, text = http(_chat_url(cfg.get("base_url")), json.dumps(body), headers, timeout=120)
    except FetchError as e:
        raise TranslateError(str(e))
    if code != 200:
        raise TranslateError(_api_error(code, text))
    try:
        content = json.loads(text)["choices"][0]["message"]["content"] or ""
    except (ValueError, KeyError, IndexError, TypeError):
        raise TranslateError("接口返回的内容看不懂：" + text[:200])
    return _parse_llm(content, items)


def _parse_llm(content, items):
    content = re.sub(r"<think>.*?</think>", "", content, flags=re.S).strip()
    content = re.sub(r"^```(?:json)?\s*|\s*```$", "", content).strip()
    arr = None
    try:
        arr = json.loads(content)
    except ValueError:
        a, b = content.find("["), content.rfind("]")
        if a >= 0 and b > a:
            try:
                arr = json.loads(content[a:b + 1])
            except ValueError:
                arr = None
    if isinstance(arr, list) and len(arr) == len(items) and all(isinstance(x, str) for x in arr):
        return arr
    if len(items) == 1:
        if isinstance(arr, list) and arr and isinstance(arr[0], str):
            return [" ".join(arr)]
        return [content]
    return None  # 对不上，由调用方逐条重试


def _api_error(code, text):
    msg = ""
    try:
        j = json.loads(text)
        e = j.get("error") if isinstance(j, dict) else None
        msg = (e.get("message") if isinstance(e, dict) else e) or j.get("message") or ""
    except (ValueError, AttributeError):
        msg = text[:200]
    hint = {401: "API Key 不对或已失效", 403: "没有权限", 404: "接口地址或模型名不对", 429: "请求太频繁或额度用完了",
            402: "账户余额不足"}.get(code, "接口返回错误")
    return "%s（HTTP %d）%s" % (hint, code, ("：" + str(msg)[:200]) if msg else "")


def _deepl(cfg, items, lang):
    key = (cfg.get("deepl_key") or "").strip()
    if not key:
        raise TranslateError("还没有填 DeepL 的 Auth Key。")
    host = "https://api-free.deepl.com" if key.endswith(":fx") else "https://api.deepl.com"
    form = [("source_lang", "EN"), ("target_lang", LANGS[lang][1]), ("tag_handling", "xml"),
            ("ignore_tags", "m")]
    xml_items = []
    for it in items:
        # it 已经是带 [M1] 占位符的文字；转成 XML 标签让 DeepL 原样保留
        s = html.escape(it, quote=False)
        s = re.sub(r"\[M(\d+)\]", r'<m i="\1"/>', s)
        xml_items.append(s)
    form += [("text", s) for s in xml_items]
    try:
        _, code, text = http(host + "/v2/translate", urllib.parse.urlencode(form),
                             {"Authorization": "DeepL-Auth-Key " + key,
                              "Content-Type": "application/x-www-form-urlencoded"}, timeout=90)
    except FetchError as e:
        raise TranslateError(str(e))
    if code != 200:
        raise TranslateError(_api_error(code, text))
    try:
        outs = [t["text"] for t in json.loads(text)["translations"]]
    except (ValueError, KeyError, TypeError):
        raise TranslateError("DeepL 返回的内容看不懂：" + text[:200])
    return [html.unescape(re.sub(r'<m i="(\d+)"\s*/>', r"[M\1]", o)) for o in outs]


def _google_one(text, lang):
    form = urllib.parse.urlencode({"client": "gtx", "sl": "en", "tl": LANGS[lang][2], "dt": "t", "q": text})
    try:
        _, code, body = http("https://translate.googleapis.com/translate_a/single", form,
                             {"Content-Type": "application/x-www-form-urlencoded;charset=utf-8"}, timeout=40)
    except FetchError as e:
        raise TranslateError(str(e) + "。Google 翻译在部分网络下无法访问，可以换成大模型接口或 DeepL。")
    if code != 200:
        raise TranslateError("Google 翻译返回错误（HTTP %d），可能被限流了，稍后再试或换一个翻译接口。" % code)
    try:
        data = json.loads(body)
        return "".join(seg[0] for seg in data[0] if seg and seg[0])
    except (ValueError, TypeError, IndexError):
        raise TranslateError("Google 翻译返回的内容看不懂。")


def _google(cfg, items, lang):
    joined = "\n".join(i.replace("\n", " ") for i in items)
    out = _google_one(joined, lang).split("\n")
    if len(out) == len(items):
        return out
    return [_google_one(i, lang) for i in items]


def translate(cfg, items, context=""):
    """把一组英文片段（标题或句子）翻译成目标语言，返回等长列表。"""
    if not items:
        return []
    lang = cfg.get("target_lang") if cfg.get("target_lang") in LANGS else "zh-CN"
    masked = [mask(i) for i in items]
    texts = [m[0] for m in masked]
    provider = cfg.get("provider") or "openai"
    if provider == "deepl":
        outs = _deepl(cfg, texts, lang)
    elif provider == "google":
        outs = _google(cfg, texts, lang)
    elif provider in ("openai", "chatgpt"):
        outs = _openai(cfg, texts, LANGS[lang][0], context)
        if outs is None:  # 数量对不上：一条一条翻
            outs = [(_openai(cfg, [t], LANGS[lang][0], context) or [""])[0] for t in texts]
    else:
        raise TranslateError("未知的翻译接口：%s" % provider)
    return [unmask((o or "").strip(), m[1]) for o, m in zip(outs, masked)]


def public_config(cfg):
    def hint(k):
        k = (k or "").strip()
        return (k[:3] + "…" + k[-4:]) if len(k) > 10 else ("已保存" if k else "")

    out = {k: v for k, v in cfg.items() if k not in ("api_key", "deepl_key")}
    out.update({"has_key": bool(cfg.get("api_key")), "key_hint": hint(cfg.get("api_key")),
                "has_deepl_key": bool(cfg.get("deepl_key")), "deepl_key_hint": hint(cfg.get("deepl_key")),
                "langs": [{"code": c, "name": v[0]} for c, v in LANGS.items()], "proxy_now": describe_proxy()})
    out["ready"] = (cfg.get("provider") == "google" or
                    (cfg.get("provider") == "deepl" and bool(cfg.get("deepl_key"))) or
                    (cfg.get("provider") == "openai" and bool(cfg.get("base_url")) and bool(cfg.get("model"))
                     and (bool(cfg.get("api_key")) or re.search(r"//(127\.0\.0\.1|localhost)", cfg.get("base_url") or ""))))
    if cfg.get("provider") == "chatgpt":
        import chatgpt_auth
        st = chatgpt_auth.status()
        out["chatgpt"] = st
        out["ready"] = bool(st["plan_usage"] and cfg.get("chatgpt_model"))
    out["ready"] = bool(out["ready"])
    return out


def fetch_pdf(aid):
    """下载 arXiv 的 PDF，返回字节。"""
    try:
        final, code, data = http("https://arxiv.org/pdf/" + aid, timeout=120, raw=True)
    except FetchError as e:
        raise FetchError(str(e) + "。请确认浏览器能打开 arxiv.org，或在设置里配置网络代理。")
    if code == 404:
        raise FetchError("在 arXiv 上没找到 %s，确认一下编号对不对。" % aid)
    if code != 200 or not data.startswith(b"%PDF"):
        raise FetchError("arXiv 没有返回 PDF（HTTP %s），稍后再试。" % code)
    return data
