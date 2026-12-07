/* 论文手搓工作台 · 从 PDF 文字层识别版面：行 → 栏 → 段落 → 句子，并记下每句在页面上的位置。
   纯函数，浏览器里由 read.js 调用，也能在 Node 里单独测试。坐标都用 PDF 原始单位（左下角为原点）。 */
(function (root) {
  'use strict';

  var ABBR = ['e.g', 'i.e', 'et al', 'al', 'etc', 'fig', 'figs', 'eq', 'eqs', 'vs', 'cf', 'sec', 'secs', 'tab', 'no', 'nos',
    'dr', 'mr', 'ms', 'prof', 'approx', 'resp', 'ref', 'refs', 'ch', 'vol', 'pp', 'p', 'thm', 'lem', 'def', 'alg', 'app',
    'appx', 'st', 'jr', 'inc', 'ltd', 'cor', 'prop', 'sect', 'eqn', 'eqns', 'ex', 'resp', 'viz', 'ibid', 'est', 'max', 'min'];
  var LIG = { 'ﬀ': 'ff', 'ﬁ': 'fi', 'ﬂ': 'fl', 'ﬃ': 'ffi', 'ﬄ': 'ffl', 'ﬅ': 'st', 'ﬆ': 'st' };
  function clean(s) { return s.replace(/[ﬀ-ﬆ]/g, function (c) { return LIG[c]; }).replace(/­/g, '').replace(/\s+/g, ' '); }
  // 中日韩文字与全角标点：中文 PDF（比如论文项目翻译出的中文稿）也走同一套识别
  var CJ = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/;
  var CJG = /[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]/g;
  function cjkCount(t) { return (t.match(CJG) || []).length; }
  function median(a) { if (!a.length) return 0; var b = a.slice().sort(function (x, y) { return x - y; }); return b[Math.floor(b.length / 2)]; }

  // ---------------------------------------------------------------- 句子切分（带字符位置）
  function lead(piece) { return piece.length - piece.replace(/^\s+/, '').length; }
  function splitSentences(text) {
    var cj = cjkCount(text);
    if (cj && cj >= 0.2 * (text.replace(/\s/g, '').length)) return splitZh(text);
    return splitEn(text);
  }
  // 中文：在 。！？ 后断句（连同后面的引号、括号）；英文句号后面紧跟中文也断
  function splitZh(text) {
    var out = [], start = 0, re = /[。！？]+[”’」』）)]*|[!?]+[”’」』）)]*(?=\s*[\u3400-\u9fff])|\.(?=\s*[\u3400-\u9fff“「（])/g, m;
    while ((m = re.exec(text))) {
      var end = m.index + m[0].length, piece = text.slice(start, end);
      if (piece.trim()) out.push([start + lead(piece), end]);
      start = end;
    }
    var rest = text.slice(start);
    if (rest.trim()) out.push([start + lead(rest), text.replace(/\s+$/, '').length]);
    return out;
  }
  function splitEn(text) {
    var out = [], start = 0, re = /([.!?]+["'”’)\]]*)(\s+)/g, m;
    while ((m = re.exec(text))) {
      var end = m.index + m[1].length, nxt = re.lastIndex;
      if (nxt >= text.length) break;
      var after = text.charAt(nxt);
      if (/[a-z0-9(,;]/.test(after)) continue;
      var before = text.slice(start, m.index);
      var word = (before.split(/\s/).pop() || '').toLowerCase().replace(/^[(\["']+/, '');
      if (m[1].charAt(0) === '.') {
        var two = before.toLowerCase().split(/\s+/).slice(-2).join(' ');
        if (ABBR.indexOf(word) >= 0 || ABBR.indexOf(two) >= 0 || /^[a-z]$/.test(word) || /^(?:[a-z]\.)+[a-z]$/.test(word) || /^\d+$/.test(word) && after === '') continue;
      }
      var piece = text.slice(start, end);
      if (piece.trim()) out.push([start + (piece.length - piece.replace(/^\s+/, '').length), end]);
      start = nxt;
    }
    if (text.slice(start).trim()) out.push([start + (text.slice(start).length - text.slice(start).replace(/^\s+/, '').length), text.replace(/\s+$/, '').length]);
    return out;
  }

  // ---------------------------------------------------------------- 一页：文字块 → 行
  function pageLines(items, pw, ph) {
    var its = [];
    items.forEach(function (it) {
      var tr = it.transform, s = it.str;
      if (!s || !s.trim()) return;
      if (Math.abs(tr[1]) > 0.01 || Math.abs(tr[2]) > 0.01) return;   // 旋转的文字（arXiv 侧边水印等）
      var size = Math.abs(tr[3]) || it.height || 10;
      if (size < 3) return;
      its.push({ s: clean(s), x: tr[4], y: tr[5], w: it.width || s.length * size * 0.5, size: size });
    });
    its.sort(function (a, b) { return b.y - a.y || a.x - b.x; });
    // 按基线分组（容许上下标）
    var bands = [];
    its.forEach(function (it) {
      var b = bands.length ? bands[bands.length - 1] : null;
      if (b && Math.abs(b.y - it.y) < Math.max(2, 0.45 * Math.min(b.size, it.size))) { b.items.push(it); if (it.size > b.size) { b.size = it.size; } }
      else bands.push({ y: it.y, size: it.size, items: [it] });
    });
    var lines = [];
    bands.forEach(function (b) {
      b.items.sort(function (p, q) { return p.x - q.x; });
      var cur = null;
      b.items.forEach(function (it) {
        var gap = cur ? it.x - cur.x1 : 0;
        if (!cur || gap > Math.max(1.1 * cur.size, 9)) {   // 大间距：另一栏
          cur = { items: [], text: '', segs: [], x0: it.x, x1: it.x, size: 0, sizes: [] };
          lines.push(cur);
        }
        var sep = '';
        if (cur.text && gap > 0.12 * it.size && !/\s$/.test(cur.text) && !/^\s/.test(it.s) &&
            !(CJ.test(cur.text.charAt(cur.text.length - 1)) && CJ.test(it.s.charAt(0)))) sep = ' ';
        cur.text += sep;
        var cs = cur.text.length;
        cur.text += it.s;
        cur.segs.push({ cs: cs, ce: cur.text.length, x: it.x, w: it.w });
        cur.x1 = Math.max(cur.x1, it.x + it.w);
        for (var k = 0; k < it.s.length; k++) cur.sizes.push(it.size);
        cur.items.push(it);
      });
    });
    lines.forEach(function (l) {
      l.size = median(l.sizes);
      // 基线取字号最常见的那些字的位置（避开上下标）
      var ys = l.items.filter(function (i) { return Math.abs(i.size - l.size) < 0.5; }).map(function (i) { return i.y; });
      l.y = ys.length ? median(ys) : l.items[0].y;
      l.text = l.text.replace(/\s+$/, '');
      l.top = l.y + 0.82 * l.size; l.bottom = l.y - 0.24 * l.size;
      delete l.sizes;
    });
    return lines;
  }

  // ---------------------------------------------------------------- 整篇
  function analyze(pages) {
    // pages: [{w, h, items}]（items 为 pdf.js getTextContent().items）
    var all = [];
    pages.forEach(function (pg, pi) {
      pg.lines = pageLines(pg.items, pg.w, pg.h);
      pg.lines.forEach(function (l) { l.page = pi; all.push(l); });
    });
    var sizeCount = {};
    all.forEach(function (l) { var k = Math.round(l.size * 2) / 2; sizeCount[k] = (sizeCount[k] || 0) + l.text.length; });
    var body = +Object.keys(sizeCount).sort(function (a, b) { return sizeCount[b] - sizeCount[a]; })[0] || 10;

    var order = [];
    pages.forEach(function (pg, pi) {
      var W = pg.w, H = pg.h, mid = W / 2;
      var lines = pg.lines.filter(function (l) {
        if (/^\s*\d{1,4}\s*$/.test(l.text) && (l.y < H * 0.1 || l.y > H * 0.9)) return false;   // 页码
        if ((l.y > H * 0.955 || l.y < H * 0.035) && l.text.length < 90) return false;      // 页眉页脚
        return true;
      });
      lines.forEach(function (l) {
        l.col = (l.x0 < mid - 0.04 * W && l.x1 > mid + 0.04 * W) ? 'full' : (l.x1 <= mid + 0.03 * W ? 'L' : (l.x0 >= mid - 0.03 * W ? 'R' : 'full'));
      });
      var nL = lines.filter(function (l) { return l.col === 'L' && l.size > body * 0.85; }).length;
      var nR = lines.filter(function (l) { return l.col === 'R' && l.size > body * 0.85; }).length;
      var twoCol = nL >= 6 && nR >= 6;
      if (!twoCol) lines.forEach(function (l) { l.col = 'full'; });
      lines.sort(function (a, b) { return b.y - a.y || a.x0 - b.x0; });
      // 双栏：连续的非通栏行组成一段“带”，带内先左栏后右栏
      var i = 0;
      while (i < lines.length) {
        if (lines[i].col === 'full') { order.push(lines[i]); i++; continue; }
        var band = [];
        while (i < lines.length && lines[i].col !== 'full') { band.push(lines[i]); i++; }
        band.filter(function (l) { return l.col === 'L'; }).forEach(function (l) { order.push(l); });
        band.filter(function (l) { return l.col === 'R'; }).forEach(function (l) { order.push(l); });
      }
      // 每栏的左右边界，用来判断缩进和行尾
      ['L', 'R', 'full'].forEach(function (c) {
        var ls = lines.filter(function (l) { return l.col === c && Math.abs(l.size - body) < 0.6; });
        var x0 = ls.length ? median(ls.map(function (l) { return l.x0; })) : (c === 'R' ? mid : 0);
        var x1 = ls.length ? Math.max.apply(null, ls.map(function (l) { return l.x1; })) : (c === 'L' ? mid : W);
        lines.filter(function (l) { return l.col === c; }).forEach(function (l) { l.cx0 = x0; l.cx1 = x1; });
      });
    });

    // ---------------- 行 → 段落
    var paras = [], cur = null, inRefs = false;
    var CAP = /^((Figure|Fig\.|Table|Algorithm|Listing)\s*[A-Z]?\d+[.:]?|(图|表|算法)\s*[A-Z]?\d+)/;
    var HEAD_NUM = /^((\d+(\.\d+)*\.?)|([A-Z](\.\d+)*\.?)|([IVX]+\.))(\s+[A-Z]|\s*[\u3400-\u9fff])[^.。]{1,90}$/;
    var HEAD_WORD = /^((Abstract|ABSTRACT|References|REFERENCES|Bibliography|Acknowledg(e)?ments?|ACKNOWLEDG(E)?MENTS?|Appendix|APPENDIX|Introduction|INTRODUCTION|Conclusions?|CONCLUSIONS?|Related Work|RELATED WORK)\b\.?|摘\s*要|参\s*考\s*文\s*献|致\s*谢|附\s*录|引\s*言|结\s*论|相关工作)$/;
    var REFS = /^(\d+\.?\s*)?(References|REFERENCES|Bibliography|参\s*考\s*文\s*献)/;
    var END = /[.!?:。！？：]["'”’)）」』]?$/;
    function letters(t) { return (t.match(/[A-Za-z]/g) || []).length + cjkCount(t); }
    function words(t) { return (t.match(/[A-Za-z]{3,}/g) || []).length + Math.floor(cjkCount(t) / 2); }
    function isMath(l) {
      var t = l.text, lt = letters(t);
      var centered = l.x0 > l.cx0 + 2 * body && l.x1 < l.cx1 - 1.5 * body;
      var eqno = /\(\d+[a-z]?\)\s*$/.test(t);
      var nw = words(t);
      return (eqno && (centered || nw < 6)) || (centered && nw < 3 && t.length > 2) || (lt / Math.max(1, t.length) < 0.35 && t.length > 4 && nw < 4);
    }
    function close() { if (cur) { if (!cur.inList) paras.push(cur); cur.inList = true; cur = null; } }
    function start(kind, l, extra) {
      close();
      cur = { kind: kind, lines: [l], page: l.page, col: l.col, size: l.size };
      if (extra) for (var k in extra) cur[k] = extra[k];
    }
    var prev = null;
    order.forEach(function (l) {
      var t = l.text.trim();
      if (!t) return;
      var small = l.size < body * 0.84, big = l.size > body * 1.12;
      var short = (l.x1 - l.x0) < 0.7 * (l.cx1 - l.cx0);
      // 标题
      var headWord = HEAD_WORD.test(t), headNum = HEAD_NUM.test(t) && short && !/[.,;:。，；：]$/.test(t) && t.split(' ').length <= 14 && cjkCount(t) <= 30;
      if ((big && t.length < 200 && !CAP.test(t)) || headWord || (headNum && l.size >= body * 0.95 && !(cur && cur.kind === 'text' && cur.lines.length && !END.test(cur.lines[cur.lines.length - 1].text.trim()) && cur.page === l.page && Math.abs(cur.lines[cur.lines.length - 1].y - l.y) < 1.6 * body))) {
        if (cur && cur.kind === 'heading' && cur.page === l.page && Math.abs(l.size - cur.size) < 0.6 && prev && prev.y - l.y < 2.2 * l.size && prev.col === l.col) { cur.lines.push(l); prev = l; return; }
        inRefs = REFS.test(t);
        start('heading', l, { level: big ? (l.size > body * 1.6 ? 1 : 2) : (/^\d+\.\d+/.test(t) ? 3 : 2) });
        prev = l; return;
      }
      if (inRefs) { prev = l; return; }   // 参考文献不翻译
      if (CAP.test(t) && l.size <= body * 1.05) { start('caption', l); prev = l; return; }
      if (cur && cur.kind === 'caption' && Math.abs(l.size - cur.size) < 0.6 && prev && prev.page === l.page && prev.col === l.col && prev.y - l.y < 1.8 * l.size) { cur.lines.push(l); prev = l; return; }
      if (small) { prev = l; if (cur && cur.kind !== 'text') close(); return; }   // 图里的字、脚注
      if (isMath(l)) {
        if (cur && cur.kind === 'math' && prev && prev.page === l.page && prev.y - l.y < 3 * body) cur.lines.push(l);
        else { close(); cur = { kind: 'math', lines: [l], page: l.page, col: l.col, size: l.size, after: paras.length }; }
        prev = l; return;
      }
      // 正文
      var newPara = true;
      if (cur && cur.kind === 'text') {
        var last = cur.lines[cur.lines.length - 1], lt = last.text.trim();
        var sameFlow = last.page === l.page && last.col === l.col;
        var lead = last.y - l.y;
        var ended = END.test(lt);
        var lastShort = last.x1 < last.cx1 - 2.5 * body;
        var indent = l.x0 > l.cx0 + 0.7 * body && l.x0 < l.cx0 + 4 * body;
        if (sameFlow) {
          newPara = lead > 1.75 * body || lead < 0 || (ended && lastShort) || (ended && indent) || Math.abs(l.size - cur.size) > 0.8;
        } else {
          // 跨栏 / 跨页：没说完的话接着上一段
          newPara = ended || /^[A-Z]/.test(t) && indent;
        }
      }
      if (newPara && (/^[a-z]/.test(t) || CJ.test(t.charAt(0)) && cur && cur.kind === 'text' && !(cur.lines[cur.lines.length - 1].page === l.page && cur.lines[cur.lines.length - 1].col === l.col))) {
        // 小写开头：多半是被图、表、公式或分栏打断的上一段，接回去
        var back = cur && cur.kind === 'text' ? cur : null;
        for (var j = paras.length - 1; !back && j >= 0 && j >= paras.length - 6; j--) {
          if (paras[j].kind === 'text') { back = paras[j]; break; }
          if (paras[j].kind === 'heading') break;
        }
        if (back && !/[.!?。！？]["'”’)）」』]?$/.test(back.lines[back.lines.length - 1].text.trim())) {
          if (cur !== back) close();
          cur = back; cur.lines.push(l); prev = l; return;
        }
      }
      if (newPara) start('text', l); else cur.lines.push(l);
      prev = l;
    });
    close();

    // ---------------- 段落 → 文字与句子
    var out = [], garbled = 0;
    paras.forEach(function (p) {
      var text = '', segs = [];
      p.lines.forEach(function (l, k) {
        var t = l.text, base;
        if (text) {
          if (/[A-Za-z]-$/.test(text) && /^[a-z]/.test(t)) { text = text.slice(0, -1); }   // 断词连字符
          else if (!(CJ.test(text.charAt(text.length - 1)) && CJ.test(t.charAt(0)))) text += ' ';   // 中文换行不加空格
        }
        base = text.length;
        text += t;
        l.segs.forEach(function (s) { if (s.cs < t.length) segs.push({ cs: base + s.cs, ce: base + Math.min(s.ce, t.length), x: s.x, w: s.w, l: l }); });
      });
      text = text.replace(/\s+$/, '');
      if (!text) return;
      var rectsOf = function (a, b) {
        var per = {};
        segs.forEach(function (s) {
          if (s.ce <= a || s.cs >= b) return;
          var n = Math.max(1, s.ce - s.cs);
          var xa = s.x + s.w * (Math.max(a, s.cs) - s.cs) / n, xb = s.x + s.w * (Math.min(b, s.ce) - s.cs) / n;
          var key = s.l.page + ':' + s.l.y.toFixed(1) + ':' + s.l.x0.toFixed(0);
          var r = per[key] || (per[key] = [s.l.page, xa, s.l.bottom, xb, s.l.top]);
          r[1] = Math.min(r[1], xa); r[3] = Math.max(r[3], xb);
        });
        return Object.keys(per).map(function (k) { return per[k].map(function (v, i) { return i ? Math.round(v * 10) / 10 : v; }); });
      };
      var all = rectsOf(0, text.length);
      if (p.kind === 'heading') { out.push({ kind: 'heading', level: p.level, text: text, page: p.page, rects: all }); return; }
      if (p.kind === 'math') { out.push({ kind: 'math', text: text, page: p.page, rects: all }); return; }
      if (p.kind === 'text' && text.length + cjkCount(text) < 30 && !END.test(text)) return;   // 图里的零散文字
      var bad = (text.match(/[\u0000-\u0008\u000b-\u001f\uFFFD]/g) || []).length;
      if (bad > text.length * 0.1) { garbled++; return; }   // 字体没有编码表，文字层是乱码
      var sents = splitSentences(text).map(function (r) { return { t: text.slice(r[0], r[1]).trim(), r: rectsOf(r[0], r[1]) }; })
        .filter(function (s) { return s.t; });
      out.push({ kind: p.kind === 'caption' ? 'caption' : 'text', text: text, page: p.page, sents: sents, rects: all });
    });
    // 首页摘要之前的作者、单位、邮箱不翻译，只保留论文标题
    var title = '';
    for (var ai = 0; ai < out.length && out[ai].page <= 1; ai++) {
      if (out[ai].kind === 'heading' && /^(\d+\.?\s*)?(abstract\b|摘\s*要)/i.test(out[ai].text)) break;
      if (out[ai].kind === 'text' && /^(\d+\.?\s*)?(abstract\b|摘\s*要)/i.test(out[ai].text)) break;
    }
    if (ai < out.length && out[ai].page <= 1 && ai > 0) {
      var front = out.slice(0, ai), t0 = front[0];
      if (t0.kind === 'heading') {
        // 标题可能被拆成相邻的两行“标题”
        var k = 1;
        while (k < front.length && front[k].kind === 'heading' && front[k].page === t0.page &&
               Math.abs(((front[k].rects[0] || [])[2] || 0) - ((t0.rects[t0.rects.length - 1] || [])[2] || 0)) < body * 3.2 && /^[A-Z]/.test(t0.text) && !/[,*∗†‡§¶]|\d$/.test(front[k].text)) {
          t0 = { kind: 'heading', text: t0.text + ' ' + front[k].text, page: t0.page, rects: t0.rects.concat(front[k].rects) };
          k++;
        }
        t0.level = 1; title = t0.text;
        out = [t0].concat(out.slice(ai));
      } else out = out.slice(ai);
    }
    return { body: body, paras: out, garbled: garbled, title: title };
  }

  var api = { analyze: analyze, splitSentences: splitSentences, pageLines: pageLines, cjkCount: cjkCount };
  root.PWPdfLayout = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : this);
