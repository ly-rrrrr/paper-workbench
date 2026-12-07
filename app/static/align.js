/* 论文手搓工作台 · 中英对齐：把英文 PDF 与中文 PDF 识别出的段落、句子一一配对。
   先按段落对齐（标题编号做锚点），再在配好的段落里按句子对齐。两步都是 Gale-Church 式的长度动态规划，
   中英长度比按全文自动估计。纯函数，浏览器里由 review.js 调用，也能在 Node 里单独测试。 */
(function (root) {
  'use strict';

  var CJG = /[　-〿㐀-鿿豈-﫿＀-￯]/g;
  // 中文一个字约等于两个英文字符的信息量，长度统一折算成“字符当量”
  function len(t) { var c = (t.match(CJG) || []).length; return Math.max(1, (t.replace(/\s+/g, '').length - c) + 2 * c); }

  // 标准正态分布的双尾概率（Abramowitz-Stegun 近似），取负对数当代价
  function tailCost(d) {
    d = Math.abs(d);
    var t = 1 / (1 + 0.2316419 * d);
    var p = 0.3989423 * Math.exp(-d * d / 2) * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return -Math.log(Math.max(2 * p, 1e-12));
  }
  function lenCost(le, lz, c, s2) {
    if (!le || !lz) return 0;
    return tailCost((lz - c * le) / Math.sqrt(s2 * (c * le + lz) / 2 + 1));
  }

  // 通用对齐：A、B 两个序列，beads 为允许的配对形状 [a, b, 先验代价]，pair(i0, i1, j0, j1) 返回额外代价
  function dp(A, B, beads, pair) {
    var n = A.length, m = B.length, INF = 1e18;
    var cost = [], back = [];
    for (var i = 0; i <= n; i++) { cost.push(new Float64Array(m + 1).fill(INF)); back.push(new Int8Array(m + 1).fill(-1)); }
    cost[0][0] = 0;
    for (i = 0; i <= n; i++) {
      for (var j = 0; j <= m; j++) {
        if (i === 0 && j === 0) continue;
        var best = INF, bk = -1;
        for (var k = 0; k < beads.length; k++) {
          var a = beads[k][0], b = beads[k][1];
          if (i < a || j < b) continue;
          var prev = cost[i - a][j - b];
          if (prev >= INF) continue;
          var c = prev + beads[k][2] + pair(i - a, i, j - b, j);
          if (c < best) { best = c; bk = k; }
        }
        cost[i][j] = best; back[i][j] = bk;
      }
    }
    var out = [];
    i = n; j = m;
    while (i > 0 || j > 0) {
      var kk = back[i][j];
      if (kk < 0) break;
      var aa = beads[kk][0], bb = beads[kk][1];
      out.push([i - aa, i, j - bb, j]);
      i -= aa; j -= bb;
    }
    return out.reverse();
  }

  function secNo(t) {
    var m = /^\s*((\d+(\.\d+)*)|([A-Z](\.\d+)+)|([IVX]+))[.\s]/.exec(t + ' ');
    return m ? m[1] : null;
  }
  function capNo(t) {
    var m = /^\s*(Figure|Fig\.|Table|Algorithm|Listing|图|表|算法)\s*([A-Z]?\d+)/.exec(t);
    if (!m) return null;
    var kind = { 'Figure': 'f', 'Fig.': 'f', '图': 'f', 'Table': 't', '表': 't', 'Algorithm': 'a', '算法': 'a', 'Listing': 'l' }[m[1]];
    return kind + m[2];
  }
  function headWord(t) {
    var s = t.replace(/^\s*[\dIVX.]+\s*/, '').replace(/\s+/g, '').toLowerCase();
    var map = { abstract: 'abs', '摘要': 'abs', references: 'ref', bibliography: 'ref', '参考文献': 'ref', acknowledgments: 'ack', acknowledgements: 'ack', acknowledgment: 'ack', '致谢': 'ack',
      appendix: 'app', '附录': 'app', introduction: 'intro', '引言': 'intro', '介绍': 'intro', '绪论': 'intro', conclusion: 'concl', conclusions: 'concl', '结论': 'concl', relatedwork: 'rel', '相关工作': 'rel' };
    return map[s] || null;
  }

  // ---------------------------------------------------------------- 段落层
  function paraItems(paras) {
    return paras.filter(function (p) { return p.kind !== 'math'; }).map(function (p) {
      var text = p.kind === 'heading' ? p.text : (p.sents || []).map(function (s) { return s.t; }).join(' ');
      return { p: p, kind: p.kind, text: text, len: len(text), sec: p.kind === 'heading' ? secNo(p.text) : null,
        word: p.kind === 'heading' ? headWord(p.text) : null, cap: p.kind === 'caption' ? capNo(p.text) : null };
    }).filter(function (it) { return it.kind === 'heading' || (it.p.sents || []).length; });
  }

  function ratio(E, Z) {
    var le = 0, lz = 0;
    E.forEach(function (x) { if (x.kind !== 'heading') le += x.len; });
    Z.forEach(function (x) { if (x.kind !== 'heading') lz += x.len; });
    var c = le && lz ? lz / le : 1;
    return Math.min(3, Math.max(0.33, c));
  }

  function alignParas(E, Z, c) {
    var beads = [[1, 1, 0], [1, 0, 4.6], [0, 1, 4.6], [2, 1, 2.6], [1, 2, 2.6], [3, 1, 5], [1, 3, 5]];
    return dp(E, Z, beads, function (i0, i1, j0, j1) {
      if (i0 === i1 || j0 === j1) {
        var lone = (i1 > i0 ? E[i0] : Z[j0]);
        return lone.kind === 'heading' ? 2 : 0;
      }
      var es = E.slice(i0, i1), zs = Z.slice(j0, j1);
      var eh = es.filter(function (x) { return x.kind === 'heading'; }).length, zh = zs.filter(function (x) { return x.kind === 'heading'; }).length;
      if (eh || zh) {
        if (es.length !== 1 || zs.length !== 1 || eh !== zh) return 30;   // 标题只和标题一对一
        var a = es[0], b = zs[0], k = 0;
        if (a.sec && b.sec) k += a.sec === b.sec ? -6 : 8;
        else if (a.word && b.word) k += a.word === b.word ? -6 : 8;
        else if (!!a.sec !== !!b.sec) k += 3;
        return k;
      }
      var k2 = 0;
      var ec = es.filter(function (x) { return x.kind === 'caption'; }), zc = zs.filter(function (x) { return x.kind === 'caption'; });
      if (ec.length !== zc.length) k2 += 6;
      else if (ec.length === 1 && ec[0].cap && zc[0].cap) k2 += ec[0].cap === zc[0].cap ? -3 : 6;
      var le = 0, lz = 0;
      es.forEach(function (x) { le += x.len; });
      zs.forEach(function (x) { lz += x.len; });
      return k2 + lenCost(le, lz, c, 3.5);
    });
  }

  // ---------------------------------------------------------------- 句子层
  function alignSents(es, zs, c) {
    if (!es.length || !zs.length) return [[0, es.length, 0, zs.length]];
    var beads = [[1, 1, 0], [1, 0, 4.2], [0, 1, 4.2], [2, 1, 2.3], [1, 2, 2.3], [3, 1, 4.6], [1, 3, 4.6], [2, 2, 4.6]];
    var EL = es.map(function (s) { return len(s.t); }), ZL = zs.map(function (s) { return len(s.t); });
    return dp(es, zs, beads, function (i0, i1, j0, j1) {
      var le = 0, lz = 0, i, j;
      for (i = i0; i < i1; i++) le += EL[i];
      for (j = j0; j < j1; j++) lz += ZL[j];
      return lenCost(le, lz, c, 3.5);
    });
  }

  // ---------------------------------------------------------------- 输出
  function align(enParas, zhParas) {
    var E = paraItems(enParas), Z = paraItems(zhParas), c = ratio(E, Z);
    var beads = alignParas(E, Z, c);
    var segs = [], pno = 0, section = '';
    function rectsOf(list) { var r = []; list.forEach(function (s) { r = r.concat(s.r || []); }); return r; }
    function push(kind, el, zl, extra) {
      var seg = {
        kind: kind, pno: pno, section: section,
        en_text: el.map(function (s) { return s.t; }).join(' '), zh_text: zl.map(function (s) { return s.t; }).join(''),
        en_rects: rectsOf(el), zh_rects: rectsOf(zl)
      };
      seg.en_page = seg.en_rects.length ? seg.en_rects[0][0] : null;
      seg.zh_page = seg.zh_rects.length ? seg.zh_rects[0][0] : null;
      if (extra) for (var k in extra) seg[k] = extra[k];
      segs.push(seg);
    }
    var stats = { pairs: 0, en_only: 0, zh_only: 0, ratio: Math.round(c * 100) / 100 };
    beads.forEach(function (b) {
      var es = E.slice(b[0], b[1]), zs = Z.slice(b[2], b[3]);
      var head = es.concat(zs).filter(function (x) { return x.kind === 'heading'; })[0];
      if (head) {
        var eh = es[0], zh = zs[0];
        if (eh && eh.kind === 'heading') section = eh.text;
        pno++;
        push('heading', eh ? [{ t: eh.text, r: eh.p.rects }] : [], zh ? [{ t: zh.text, r: zh.p.rects }] : []);
        return;
      }
      pno++;
      var kind = es.concat(zs).some(function (x) { return x.kind === 'caption'; }) ? 'caption' : 'text';
      var esents = [], zsents = [];
      es.forEach(function (x) { esents = esents.concat(x.p.sents || []); });
      zs.forEach(function (x) { zsents = zsents.concat(x.p.sents || []); });
      alignSents(esents, zsents, c).forEach(function (sb) {
        var el = esents.slice(sb[0], sb[1]), zl = zsents.slice(sb[2], sb[3]);
        if (el.length && zl.length) stats.pairs++; else if (el.length) stats.en_only++; else stats.zh_only++;
        push(kind, el, zl);
      });
    });
    return { segs: segs, stats: stats };
  }

  var api = { align: align, len: len, secNo: secNo, capNo: capNo };
  root.PWAlign = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : this);
