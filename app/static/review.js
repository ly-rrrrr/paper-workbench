/* 论文手搓工作台 · 审阅批注模式
   左栏：你本地编译出的英文 PDF；右栏：论文项目翻译出的中文 PDF。两栏逐句对齐、悬停联动。
   在任意一栏拖选文字即可留批注；批注按轮次保存，可导出成审阅包交给论文项目的 Claude。 */
(function () {
  'use strict';
  var PW = window.PW;
  var G = window.PW_GUEST || null;          // 老师通过共享链接打开时（guest.js）
  var esc = PW.esc, api = PW.api, toast = PW.toast, store = PW.store;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  var KINDS = [['wording', '措辞'], ['logic', '逻辑'], ['term', '术语'], ['cite', '引用'], ['question', '疑问'], ['other', '其他']];
  var KIND_NAME = {}; KINDS.forEach(function (k) { KIND_NAME[k[0]] = k[1]; });
  var STATUS = [['open', '待处理'], ['done', '已解决'], ['dropped', '不改了']];
  var STATUS_NAME = { open: '待处理', done: '已解决', dropped: '不改了' };
  var SIDE_NAME = { en: '英文', zh: '中文' };
  var OTHER = { en: 'zh', zh: 'en' };
  var CJ = /[　-〿㐀-鿿豈-﫿＀-￯]/;

  var RV = {
    list: [], rev: null, shown: false,
    pdf: { en: null, zh: null }, pdfKey: { en: null, zh: null },
    seg: {}, hit: { en: {}, zh: {} }, ahit: { en: {}, zh: {} },
    hover: null, pin: null, focus: null,      // seg id / seg id / annotation id
    filter: store.get('rvfilter') || 'open',
    side: store.get('rvside') !== '0',
    draft: null, observers: {}, queue: { en: Promise.resolve(), zh: Promise.resolve() }
  };

  function latest() { return RV.rev && RV.rev.round.n === RV.rev.latest; }
  function zoom() { var z = parseFloat(store.get('rvzoom')); return z >= 0.5 && z <= 3 ? z : 1; }

  // ------------------------------------------------------------------ 数据
  function refreshList() {
    return api('reviews').then(function (d) { RV.list = d.reviews; });
  }
  function loadReview(id, n) {
    return api('reviews/' + id + (n ? '?round=' + n : '')).then(function (d) { setReview(d); });
  }
  function setReview(d) {
    RV.rev = d; RV.pin = null; RV.hover = null; RV.focus = null;
    store.set('rvid', String(d.id));
    index();
    render();
  }
  function index() {
    RV.seg = {}; RV.hit = { en: {}, zh: {} };
    if (!RV.rev) return;
    RV.rev.segs.forEach(function (s) {
      RV.seg[s.id] = s;
      ['en', 'zh'].forEach(function (side) {
        (s[side + '_rects'] || []).forEach(function (r) { (RV.hit[side][r[0]] || (RV.hit[side][r[0]] = [])).push({ r: r, id: s.id }); });
      });
    });
    indexAnnos();
  }
  function indexAnnos() {
    RV.ahit = { en: {}, zh: {} };
    RV.rev.annotations.forEach(function (a) {
      (a.rects || []).forEach(function (r) { (RV.ahit[a.side][r[0]] || (RV.ahit[a.side][r[0]] = [])).push({ r: r, id: a.id }); });
    });
  }
  function annoById(id) { return RV.rev.annotations.filter(function (a) { return a.id === id; })[0]; }

  // ------------------------------------------------------------------ PDF
  function pdfjs() {
    var lib = window.pdfjsLib;
    if (!lib) throw new Error('PDF 组件没有加载成功，请刷新页面');
    lib.GlobalWorkerOptions.workerSrc = 'vendor/pdfjs/pdf.worker.min.js';
    return lib;
  }
  var docCache = {};
  function openPdf(key) {
    if (docCache[key]) return docCache[key];
    var p = pdfjs().getDocument({ url: (PW.base || '') + '/api/pdf/' + encodeURIComponent(key), standardFontDataUrl: 'vendor/pdfjs/standard_fonts/' }).promise;
    docCache[key] = p;
    p.catch(function () { delete docCache[key]; });
    return p;
  }

  // 识别一份 PDF 的版面（和论文阅读模式同一套算法），坐标归一化到页面宽高
  function analyzePdf(key, label) {
    return openPdf(key).then(function (doc) {
      var pages = [], sizes = [], vps = [], i = 0;
      function next() {
        if (i >= doc.numPages) return Promise.resolve();
        var n = ++i;
        if (n % 4 === 1) toast('正在识别' + label + '：第 ' + n + ' / ' + doc.numPages + ' 页…');
        return doc.getPage(n).then(function (pg) {
          var vp = pg.getViewport({ scale: 1 });
          vps.push(vp); sizes.push([Math.round(vp.width * 10) / 10, Math.round(vp.height * 10) / 10]);
          return pg.getTextContent().then(function (tc) {
            var v = pg.view;
            pages.push({ w: v[2] - v[0], h: v[3] - v[1], items: tc.items });
          });
        }).then(next);
      }
      return next().then(function () {
        var res = window.PWPdfLayout.analyze(pages);
        var norm = function (r) {
          var vp = vps[r[0]], q = vp.convertToViewportRectangle([r[1], r[2], r[3], r[4]]);
          var f = function (x) { return Math.round(x * 10000) / 10000; };
          return [r[0], f(Math.min(q[0], q[2]) / vp.width), f(Math.min(q[1], q[3]) / vp.height), f(Math.max(q[0], q[2]) / vp.width), f(Math.max(q[1], q[3]) / vp.height)];
        };
        res.paras.forEach(function (p) {
          p.rects = (p.rects || []).map(norm);
          (p.sents || []).forEach(function (s) { s.r = s.r.map(norm); });
        });
        return { paras: res.paras, pages: doc.numPages, sizes: sizes, title: res.title, garbled: res.garbled };
      });
    });
  }

  function upload(file) {
    return fetch('/api/pdf/upload?name=' + encodeURIComponent(file.name), { method: 'POST', body: file }).then(function (r) {
      return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || '上传失败'); return d; });
    });
  }

  // 两份 PDF → 上传、识别、对齐，返回可以直接存的一轮
  function buildRound(files) {
    var keys = {};
    return upload(files.en).then(function (d) { keys.en = d.key; return upload(files.zh); }).then(function (d) {
      keys.zh = d.key;
      return analyzePdf(keys.en, '英文 PDF');
    }).then(function (en) {
      return analyzePdf(keys.zh, '中文 PDF').then(function (zh) { return { en: en, zh: zh }; });
    }).then(function (a) {
      if (!a.en.paras.some(function (p) { return (p.sents || []).length; })) throw new Error('英文 PDF 里识别不出正文（可能是扫描版或文字层是乱码）');
      if (!a.zh.paras.some(function (p) { return (p.sents || []).length; })) throw new Error('中文 PDF 里识别不出正文（可能是扫描版，或字体没有带文字编码）');
      toast('正在逐句对齐中英文…');
      var res = window.PWAlign.align(a.en.paras, a.zh.paras);
      return {
        title: a.en.title || '',
        en: { key: keys.en, name: files.en.name, pages: a.en.pages, sizes: a.en.sizes },
        zh: { key: keys.zh, name: files.zh.name, pages: a.zh.pages, sizes: a.zh.sizes },
        segs: res.segs, stats: res.stats
      };
    });
  }

  // ------------------------------------------------------------------ 渲染
  function renderChrome() {
    var has = !!RV.rev;
    $('#rv-empty').hidden = has;
    $('#rv-main').hidden = !has;
    $('#rv-pick').hidden = !RV.list.length;
    $('#rv-round-pick').hidden = !has;
    $('#rv-pack-wrap').hidden = !has;
    $('#rv-side-btn').hidden = !has;
    $('#rv-share-btn').hidden = !has;
    if (G) {
      $('#rv-pack-wrap').hidden = true; $('#rv-share-btn').hidden = true; $('#rv-pick').hidden = true;
      $('#rv-more').parentElement.hidden = true;
    }
    $('#rv-side-btn').setAttribute('aria-pressed', String(RV.side));
    $$('#rv-more-menu [data-need]').forEach(function (a) { a.hidden = !has; });
    $('#rv-select').innerHTML = RV.list.map(function (r) {
      return '<option value="' + r.id + '"' + (has && r.id === RV.rev.id ? ' selected' : '') + '>' + esc(r.title) + '</option>';
    }).join('');
    if (has) {
      $('#rv-round').innerHTML = RV.rev.rounds.map(function (r) {
        return '<option value="' + r.n + '"' + (r.n === RV.rev.round.n ? ' selected' : '') + '>第 ' + r.n + ' 轮 · ' +
          (r.n === RV.rev.latest ? '最新' : esc((r.created_at || '').slice(5, 10).replace('-', '/'))) + '</option>';
      }).join('');
    }
    renderCounter();
  }
  function renderCounter() {
    var el = $('#rv-counter');
    if (!RV.rev) { el.innerHTML = ''; return; }
    var A = RV.rev.annotations, open = A.filter(function (a) { return a.status === 'open'; }).length;
    var st = RV.rev.round.stats || {};
    el.innerHTML = '待处理 <b>' + open + '</b> / 共 ' + A.length + ' 条批注' +
      (st.pairs != null ? '<span class="rv-dot">·</span>对齐 ' + st.pairs + ' 组' : '');
  }

  function render() {
    renderChrome();
    if (!RV.rev) return;
    var R = RV.rev.round, z = zoom();
    var col = function (side) {
      var m = R[side], n = m.pages || 1, sizes = m.sizes || [], h = [];
      for (var k = 0; k < n; k++) {
        var sz = sizes[k] || sizes[0] || [612, 792];
        h.push('<div class="rv-pl"><div class="rv-page" data-side="' + side + '" data-page="' + k + '" style="aspect-ratio:' + sz[0] + '/' + sz[1] + '">' +
          '<canvas></canvas><div class="rv-boxes"></div><div class="rv-tl"></div><span class="rv-pno">' + (k + 1) + ' / ' + n + '</span></div></div>');
      }
      return '<div class="rv-col" data-side="' + side + '"><div class="rv-colhead"><h2>' + SIDE_NAME[side] + ' PDF</h2>' +
        '<span class="rv-fname" title="' + esc(m.name || '') + '">' + esc(m.name || '') + '</span>' +
        (side === 'en' ? '<div class="r-zoom" role="group" aria-label="缩放"><button type="button" data-z="out" aria-label="缩小">−</button>' +
          '<button type="button" data-z="fit" class="r-zv" title="恢复为适合宽度">' + Math.round(z * 100) + '%</button>' +
          '<button type="button" data-z="in" aria-label="放大">+</button></div>' : '') +
        '</div><div class="rv-pane" data-side="' + side + '" style="--rv-zoom:' + z + '">' + h.join('') + '</div></div>';
    };
    var banner = latest() ? '' : '<div class="rv-banner">这是第 ' + R.n + ' 轮的存档，只能改批注状态。新批注请在<a href="#" data-rv="go-latest">最新一轮</a>里写。</div>';
    var main = $('#rv-main');
    main.innerHTML = banner + '<div class="rv-grid' + (RV.side ? '' : ' no-side') + '">' + col('en') + col('zh') +
      '<aside class="rv-side" aria-label="批注列表"><div class="rv-side-head"><h2>批注</h2><div class="seg rv-filter" role="group" aria-label="筛选">' +
      '<button type="button" data-f="open">待处理</button><button type="button" data-f="done">已处理</button><button type="button" data-f="all">全部</button></div></div>' +
      '<div class="rv-list" id="rv-list"></div></aside></div>';
    sizePanes();
    ['en', 'zh'].forEach(function (side) {
      openPdf(R[side].key).then(function (doc) { RV.pdf[side] = doc; observe(side); })
        .catch(function (e) { toast(SIDE_NAME[side] + ' PDF 打不开：' + e.message, { err: true }); });
    });
    paintAnnos();
    renderList();
  }

  function sizePanes() {
    $$('#rv-main .rv-pane').forEach(function (p) {
      var top = p.getBoundingClientRect().top;
      p.style.height = Math.max(320, window.innerHeight - top - 12) + 'px';
    });
    var l = $('#rv-list');
    if (l) l.style.maxHeight = Math.max(320, window.innerHeight - l.getBoundingClientRect().top - 12) + 'px';
  }

  function observe(side) {
    var pane = $('#rv-main .rv-pane[data-side="' + side + '"]');
    if (!pane) return;
    if (RV.observers[side]) RV.observers[side].disconnect();
    var ob = RV.observers[side] = new IntersectionObserver(function (ents) {
      ents.forEach(function (en) { if (en.isIntersecting) drawPage(en.target); });
    }, { root: pane, rootMargin: '600px 0px' });
    $$('.rv-page', pane).forEach(function (b) { ob.observe(b); });
  }

  function drawPage(box) {
    var side = box.dataset.side, doc = RV.pdf[side], w = box.clientWidth;
    if (!doc || !w || +box.dataset.w === w) return;
    box.dataset.w = w;
    RV.queue[side] = RV.queue[side].then(function () {
      if (!box.isConnected) return;
      return doc.getPage(+box.dataset.page + 1).then(function (pg) {
        var base = pg.getViewport({ scale: 1 }), scale = w / base.width, dpr = Math.min(window.devicePixelRatio || 1, 2.5);
        var vp = pg.getViewport({ scale: scale * dpr }), cv = $('canvas', box);
        cv.width = Math.floor(vp.width); cv.height = Math.floor(vp.height);
        return pg.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise.then(function () {
          return pg.getTextContent();
        }).then(function (tc) {
          var tl = $('.rv-tl', box);
          tl.innerHTML = '';
          tl.style.setProperty('--scale-factor', scale);
          return pdfjs().renderTextLayer({ textContentSource: tc, container: tl, viewport: pg.getViewport({ scale: scale }), textDivs: [] }).promise;
        });
      });
    }).catch(function () { box.dataset.w = ''; });
  }

  // ---- 页面上的高亮框
  function boxesOf(side, page) { return $('#rv-main .rv-page[data-side="' + side + '"][data-page="' + page + '"] .rv-boxes'); }
  function addBox(side, r, cls, attrs) {
    var host = boxesOf(side, r[0]);
    if (!host) return null;
    var b = document.createElement('div');
    b.className = 'rv-box ' + cls;
    b.style.left = (r[1] * 100) + '%'; b.style.top = (r[2] * 100) + '%';
    b.style.width = ((r[3] - r[1]) * 100) + '%'; b.style.height = ((r[4] - r[2]) * 100) + '%';
    if (attrs) for (var k in attrs) b.setAttribute(k, attrs[k]);
    host.appendChild(b);
    return b;
  }
  function clearBoxes(cls) { $$('#rv-main .rv-box.' + cls).forEach(function (b) { b.remove(); }); }
  function paintSeg(cls, id) {
    clearBoxes(cls);
    var s = id != null ? RV.seg[id] : null;
    if (!s) return;
    ['en', 'zh'].forEach(function (side) { (s[side + '_rects'] || []).forEach(function (r) { addBox(side, r, cls); }); });
  }
  function visible(a) {
    if (RV.filter === 'open') return a.status === 'open';
    if (RV.filter === 'done') return a.status !== 'open';
    return true;
  }
  function paintAnnos() {
    clearBoxes('anno'); clearBoxes('anno-tw'); clearBoxes('anno-no');
    RV.rev.annotations.forEach(function (a) {
      var st = ' s-' + a.status + (a.author ? ' by-other' : '') + (a.id === RV.focus ? ' focus' : '');
      (a.rects || []).forEach(function (r, i) {
        addBox(a.side, r, 'anno' + st, { 'data-aid': a.id });
        if (!i) {   // 编号标在页边，像 Word 的批注气泡，不挡正文
          var right = r[1] > 0.5;
          var tag = addBox(a.side, [r[0], right ? 0.988 : 0.012, r[2], right ? 0.988 : 0.012, r[4]], 'anno-no' + (right ? ' at-r' : '') + st, { 'data-aid': a.id });
          if (tag) tag.textContent = 'A' + a.no;
        }
      });
      // 另一栏对应的句子：淡淡的虚线框
      var other = OTHER[a.side];
      (a.seg_ids || []).forEach(function (sid) {
        var s = RV.seg[sid];
        if (s) (s[other + '_rects'] || []).forEach(function (r) { addBox(other, r, 'anno-tw' + st); });
      });
    });
    paintSeg('pin', RV.pin);
  }

  // ---- 命中测试
  function locate(e) {
    var box = e.target.closest && e.target.closest('.rv-page');
    if (!box) return null;
    var rc = box.getBoundingClientRect();
    return { side: box.dataset.side, page: +box.dataset.page, x: (e.clientX - rc.left) / rc.width, y: (e.clientY - rc.top) / rc.height };
  }
  function hitIn(list, p, pad) {
    var best = null, bestD = 1e9;
    (list || []).forEach(function (h) {
      var r = h.r;
      if (p.x >= r[1] - pad && p.x <= r[3] + pad && p.y >= r[2] - pad && p.y <= r[4] + pad) {
        var d = Math.abs(p.y - (r[2] + r[4]) / 2);
        if (d < bestD) { bestD = d; best = h.id; }
      }
    });
    return best;
  }
  function segAt(p) { return hitIn(RV.hit[p.side][p.page], p, 0.004); }
  function annoAt(p) { return hitIn(RV.ahit[p.side][p.page], p, 0.002); }

  // ---- 滚动：让某个框出现在窗格里
  function scrollToRect(side, r, offset) {
    var pane = $('#rv-main .rv-pane[data-side="' + side + '"]'), box = pane && $('.rv-page[data-page="' + r[0] + '"]', pane);
    if (!box) return;
    var pr = pane.getBoundingClientRect(), br = box.getBoundingClientRect();
    var y = br.top - pr.top + pane.scrollTop + r[2] * br.height;
    pane.scrollTo({ top: Math.max(0, y - (offset != null ? offset : pane.clientHeight * 0.3)), behavior: 'smooth' });
  }
  function rectVisible(side, r) {
    var pane = $('#rv-main .rv-pane[data-side="' + side + '"]'), box = pane && $('.rv-page[data-page="' + r[0] + '"]', pane);
    if (!box) return false;
    var pr = pane.getBoundingClientRect(), br = box.getBoundingClientRect();
    var top = br.top + r[2] * br.height, bot = br.top + r[4] * br.height;
    return top >= pr.top + 8 && bot <= pr.bottom - 8;
  }
  function pinSeg(id, fromSide, offset) {
    RV.pin = id;
    paintSeg('pin', id);
    var s = RV.seg[id];
    if (!s) return;
    var other = fromSide ? OTHER[fromSide] : null;
    ['en', 'zh'].forEach(function (side) {
      if (fromSide && side === fromSide) return;
      var r = (s[side + '_rects'] || [])[0];
      if (r && (!fromSide || !rectVisible(side, r))) scrollToRect(side, r, side === other ? offset : null);
    });
  }

  // ------------------------------------------------------------------ 拖选 → 批注
  function selectionInfo() {
    var sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    var range = sel.getRangeAt(0);
    var startEl = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
    var pane = startEl && startEl.closest('#rv-main .rv-pane');
    if (!pane) return null;
    var side = pane.dataset.side;
    var boxes = $$('.rv-page', pane).map(function (b) { return { b: b, rc: b.getBoundingClientRect() }; });
    var lines = {};
    Array.prototype.forEach.call(range.getClientRects(), function (c) {
      if (c.width < 0.5 || c.height < 0.5) return;
      var cx = c.left + c.width / 2, cy = c.top + c.height / 2;
      var hit = boxes.filter(function (x) { return cx >= x.rc.left && cx <= x.rc.right && cy >= x.rc.top && cy <= x.rc.bottom; })[0];
      if (!hit) return;
      var rc = hit.rc;
      if (c.height > rc.height * 0.08 || c.width > rc.width * 0.97) return;   // 文字层末尾的占位元素
      var pg = +hit.b.dataset.page;
      var r = [pg, (c.left - rc.left) / rc.width, (c.top - rc.top) / rc.height, (c.right - rc.left) / rc.width, (c.bottom - rc.top) / rc.height];
      var key = pg + ':' + Math.round(((r[2] + r[4]) / 2) * 400);
      var L = lines[key];
      if (!L) lines[key] = r;
      else { L[1] = Math.min(L[1], r[1]); L[2] = Math.min(L[2], r[2]); L[3] = Math.max(L[3], r[3]); L[4] = Math.max(L[4], r[4]); }
    });
    var rects = Object.keys(lines).map(function (k) { return lines[k].map(function (v, i) { return i ? Math.round(v * 10000) / 10000 : v; }); })
      .sort(function (a, b) { return a[0] - b[0] || a[2] - b[2] || a[1] - b[1]; });
    var quote = cleanQuote(sel.toString());
    if (!rects.length || !quote) return null;
    // 落在哪些句子上
    var ids = [];
    RV.rev.segs.forEach(function (s) {
      var hitSeg = (s[side + '_rects'] || []).some(function (r) {
        return rects.some(function (q) {
          if (q[0] !== r[0]) return false;
          var ov = Math.min(q[4], r[4]) - Math.max(q[2], r[2]), h = Math.min(q[4] - q[2], r[4] - r[2]);
          return ov > h * 0.4 && Math.min(q[3], r[3]) > Math.max(q[1], r[1]);
        });
      });
      if (hitSeg) ids.push(s.id);
    });
    var text = ids.map(function (i) { return RV.seg[i][side]; }).join(side === 'en' ? ' ' : '');
    var at = text.indexOf(quote), prefix = '', suffix = '';
    if (at >= 0) { prefix = text.slice(Math.max(0, at - 40), at); suffix = text.slice(at + quote.length, at + quote.length + 40); }
    var last = range.getClientRects();
    last = last[last.length - 1];
    return { side: side, page: rects[0][0], quote: quote, rects: rects, seg_ids: ids, prefix: prefix, suffix: suffix,
      x: last ? last.right : 0, y: last ? last.bottom : 0, top: last ? last.top : 0 };
  }
  function cleanQuote(t) {
    t = (t || '').replace(/\s+/g, ' ').trim();
    return t.replace(/(\S) (?=\S)/g, function (m, a, i, s) { return CJ.test(a) && CJ.test(s.charAt(i + 2)) ? a : m; });
  }

  function openBubble(d) {
    closeBubble();
    if (!latest()) { toast('这是旧一轮的存档，新批注请在最新一轮里写。', { err: true }); return; }
    RV.draft = d;
    var kind = store.get('rvkind') || 'wording';
    var b = document.createElement('div');
    b.className = 'rv-bubble';
    b.setAttribute('role', 'dialog');
    b.setAttribute('aria-label', '添加批注');
    b.innerHTML = '<div class="rv-bq">「' + esc(d.quote.length > 90 ? d.quote.slice(0, 88) + '…' : d.quote) + '」</div>' +
      '<div class="rv-kinds" role="group" aria-label="批注类型">' + KINDS.map(function (k) {
        return '<button type="button" data-k="' + k[0] + '" aria-pressed="' + (k[0] === kind) + '">' + k[1] + '</button>';
      }).join('') + '</div>' +
      '<textarea class="rv-note-in" rows="3" placeholder="写下你的疑惑或意见（也可以空着，只做标记）"></textarea>' +
      '<div class="rv-bubble-foot"><span class="muted small">Ctrl + Enter 保存 · Esc 取消</span>' +
      '<button type="button" class="btn btn-sm" data-b="cancel">取消</button><button type="button" class="btn btn-sm btn-primary" data-b="save">保存批注</button></div>';
    document.body.appendChild(b);
    var w = b.offsetWidth, h = b.offsetHeight;
    var x = Math.min(Math.max(8, d.x - w / 2), window.innerWidth - w - 8);
    var y = d.y + 10 + h < window.innerHeight - 8 ? d.y + 10 : Math.max(8, d.top - h - 10);
    b.style.left = x + 'px'; b.style.top = y + 'px';
    b.addEventListener('mousedown', function (e) { e.stopPropagation(); });
    b.addEventListener('click', function (e) {
      var k = e.target.closest('[data-k]');
      if (k) { $$('[data-k]', b).forEach(function (x) { x.setAttribute('aria-pressed', String(x === k)); }); store.set('rvkind', k.dataset.k); return; }
      var a = e.target.closest('[data-b]');
      if (!a) return;
      if (a.dataset.b === 'cancel') closeBubble(); else saveDraft();
    });
    var ta = $('.rv-note-in', b);
    ta.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveDraft(); }
      if (e.key === 'Escape') { e.preventDefault(); closeBubble(); }
    });
    // 选区的预览框
    clearBoxes('draft');
    d.rects.forEach(function (r) { addBox(d.side, r, 'draft'); });
    setTimeout(function () { ta.focus(); }, 20);
  }
  function closeBubble() {
    var b = $('.rv-bubble');
    if (b) b.remove();
    RV.draft = null;
    clearBoxes('draft');
  }
  function saveDraft() {
    var d = RV.draft, b = $('.rv-bubble');
    if (!d || !b) return;
    if (G && !G.name) { G.askName(saveDraft); return; }
    var kind = ($('[data-k][aria-pressed="true"]', b) || {}).dataset;
    var body = { round_id: RV.rev.round.id, side: d.side, page: d.page, quote: d.quote, prefix: d.prefix, suffix: d.suffix,
      rects: d.rects, seg_ids: d.seg_ids, kind: kind ? kind.k : 'other', note: $('.rv-note-in', b).value };
    api('annotations', { method: 'POST', body: body }).then(function (a) {
      RV.rev.annotations.push(a);
      closeBubble();
      var s = window.getSelection(); if (s) s.removeAllRanges();
      if (RV.filter === 'done') setFilter('open');
      RV.focus = a.id;
      indexAnnos(); paintAnnos(); renderList(); renderCounter();
      toast('已记下批注 A' + a.no + '。');
    }).catch(function (e) { toast(e.message, { err: true }); });
  }

  // ------------------------------------------------------------------ 批注列表
  function sortKey(a) {
    var s = (a.seg_ids || []).map(function (i) { return RV.seg[i]; }).filter(Boolean)[0];
    var r = (a.rects || [])[0];
    return s ? s.idx * 10 + (a.side === 'en' ? 0 : 1) : 1e9 + (r ? r[0] * 10 + r[2] : 0);
  }
  function setFilter(f) {
    RV.filter = f; store.set('rvfilter', f);
    renderList();
  }
  function renderList() {
    var host = $('#rv-list');
    if (!host) return;
    $$('#rv-main .rv-filter button').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.f === RV.filter)); });
    var A = RV.rev.annotations.filter(visible).sort(function (a, b) { return sortKey(a) - sortKey(b); });
    if (!A.length) {
      var none = RV.rev.annotations.length ? '这个筛选下没有批注。' :
        '还没有批注。<br>在左右任意一栏<b>拖选文字</b>，就会弹出批注框。<br><br>悬停一句，两栏会同时高亮对应的句子；单击可以把对面滚到同一句。';
      host.innerHTML = '<p class="rv-none">' + none + '</p>';
      return;
    }
    host.innerHTML = A.map(cardHtml).join('');
    var f = RV.focus && $('.rv-card[data-aid="' + RV.focus + '"]', host);
    if (f) f.scrollIntoView({ block: 'nearest' });
  }
  // 老师看到的、别人（作者或其他老师）写的批注：只读
  function guestCardHtml(a) {
    var r = (a.rects || [])[0];
    var where = SIDE_NAME[a.side] + (r ? ' · 第 ' + (r[0] + 1) + ' 页' : '');
    var st = a.status === 'open' ? '' : '<span class="rv-st">' + STATUS_NAME[a.status] + '</span>';
    return '<div class="rv-card s-' + a.status + (a.author ? ' by-other' : ' by-author') + (a.id === RV.focus ? ' focus' : '') + '" data-aid="' + a.id + '" tabindex="0">' +
      '<div class="rv-card-head"><b class="rv-no">A' + a.no + '</b><span class="rv-by">' + esc(a.author || '作者') + '</span>' +
      '<span class="rv-kind-tag k-' + a.kind + '">' + (KIND_NAME[a.kind] || '其他') + '</span>' + st + '<span class="rv-where">' + where + '</span></div>' +
      '<blockquote class="rv-quote">' + esc(a.quote) + '</blockquote>' +
      '<div class="rv-note ro">' + (a.note ? esc(a.note) : '<span class="muted">（没写说明）</span>') + '</div></div>';
  }
  function carryHtml(a) {
    if (!a.carry) return '';
    var lbl = { same: '上一轮带过来 · 原句没变', changed: '上一轮带过来 · 原句已改', lost: '上一轮带过来 · 找不到原句' }[a.carry];
    var h = '<div class="rv-carry c-' + a.carry + '">' + lbl + '</div>';
    if (a.carry === 'changed') {
      var now = (a.seg_ids || []).map(function (i) { return RV.seg[i] ? RV.seg[i][a.side] : ''; }).join(a.side === 'en' ? ' ' : '');
      h += '<details class="rv-diff"><summary>对照上一轮的原句</summary><div class="rv-diff-body">' + PW.diffHtml(a.prev_text || '', now) + '</div></details>';
    } else if (a.carry === 'lost' && a.prev_text) {
      h += '<details class="rv-diff"><summary>上一轮的原句</summary><div class="rv-diff-body">' + esc(a.prev_text) + '</div></details>';
    }
    return h;
  }
  function mine(a) { return !G || (a.author || '') === G.name; }
  function cardHtml(a) {
    if (G && !mine(a)) return guestCardHtml(a);
    var r = (a.rects || [])[0];
    var where = SIDE_NAME[a.side] + (r ? ' · 第 ' + (r[0] + 1) + ' 页' : '');
    var hist = (a.history || []).length ? '<div class="rv-hist">' + a.history.map(function (h, i) {
      return '第 ' + h.round + ' 轮' + (i ? '复审未解决' : '提出');
    }).join(' → ') + ' → 本轮复审</div>' : '';
    return '<div class="rv-card s-' + a.status + (a.author ? ' by-other' : '') + (a.id === RV.focus ? ' focus' : '') + '" data-aid="' + a.id + '" tabindex="0">' +
      '<div class="rv-card-head"><b class="rv-no">A' + a.no + '</b>' + (a.author ? '<span class="rv-by" title="' + esc(a.author) + ' 写的">' + esc(a.author) + '</span>' : '') +
      '<select class="rv-kind-sel k-' + a.kind + '" data-act="kind" aria-label="批注类型">' + KINDS.map(function (k) {
        return '<option value="' + k[0] + '"' + (k[0] === a.kind ? ' selected' : '') + '>' + k[1] + '</option>';
      }).join('') + '</select><span class="rv-where">' + where + '</span>' +
      '<button type="button" class="rv-del" data-act="del" title="删除这条批注" aria-label="删除批注 A' + a.no + '">' +
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg></button></div>' +
      '<blockquote class="rv-quote">' + esc(a.quote) + '</blockquote>' + carryHtml(a) +
      '<div class="rv-note" data-act="note" title="点击修改">' + (a.note ? esc(a.note) : '<span class="muted">点这里写批注说明…</span>') + '</div>' + hist +
      (G ? '' : '<div class="rv-status" role="group" aria-label="状态">' + STATUS.map(function (s) {
        return '<button type="button" data-act="status" data-s="' + s[0] + '" aria-pressed="' + (s[0] === a.status) + '">' + s[1] + '</button>';
      }).join('') + '</div>') + '</div>';
  }
  function patchAnno(a, body) {
    return api('annotations/' + a.id, { method: 'POST', body: body }).then(function (n) {
      var i = RV.rev.annotations.indexOf(a);
      if (i >= 0) RV.rev.annotations[i] = n;
      indexAnnos(); paintAnnos(); renderList(); renderCounter();
      return n;
    }).catch(function (e) { toast(e.message, { err: true }); });
  }
  function focusAnno(id, scroll) {
    RV.focus = id;
    var a = annoById(id);
    $$('#rv-list .rv-card').forEach(function (c) { c.classList.toggle('focus', +c.dataset.aid === id); });
    paintAnnos();
    if (!a) return;
    if (scroll) {
      var r = (a.rects || [])[0];
      if (r) scrollToRect(a.side, r);
      var s = RV.seg[(a.seg_ids || [])[0]], o = OTHER[a.side];
      var r2 = s && (s[o + '_rects'] || [])[0];
      if (r2) scrollToRect(o, r2);
    }
  }
  function editNote(card, a) {
    var el = $('.rv-note', card);
    if (!el || $('textarea', el)) return;
    el.innerHTML = '<textarea class="rv-note-in" rows="3">' + esc(a.note) + '</textarea><div class="rv-note-foot"><span class="muted small">Ctrl + Enter 保存</span>' +
      '<button type="button" class="btn btn-sm" data-act="note-cancel">取消</button><button type="button" class="btn btn-sm btn-primary" data-act="note-save">保存</button></div>';
    var ta = $('textarea', el);
    ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
    ta.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); patchAnno(a, { note: ta.value }); }
      if (e.key === 'Escape') { e.preventDefault(); renderList(); }
    });
  }

  // ---- 自动刷新批注：共享给老师时，两边都能很快看到对方新写的批注
  var SYNC = { sig: '', busy: false };
  function annoSig(list) { return JSON.stringify((list || []).map(function (a) { return [a.id, a.note, a.kind, a.status, a.author, a.rects]; })); }
  function syncAnnos() {
    if (SYNC.busy || !RV.rev || document.hidden) return;
    if (document.body.dataset.view !== 'review') return;
    if ($('.rv-bubble') || $('#rv-list textarea') || (window.getSelection() && !window.getSelection().isCollapsed)) return;
    SYNC.busy = true;
    var id = RV.rev.id, n = RV.rev.round.n;
    api('reviews/' + id + '?round=' + n).then(function (d) {
      if (!RV.rev || RV.rev.id !== id || RV.rev.round.n !== n) return;
      if (annoSig(d.annotations) === annoSig(RV.rev.annotations)) return;
      var known = {}; RV.rev.annotations.forEach(function (a) { known[a.id] = 1; });
      var fresh = d.annotations.filter(function (a) { return !known[a.id] && a.author && (!G || a.author !== G.name); });
      RV.rev.annotations = d.annotations;
      RV.rev.rounds = d.rounds;
      indexAnnos(); paintAnnos(); renderList(); renderCounter();
      if (fresh.length) toast(fresh[0].author + ' 新写了 ' + fresh.length + ' 条批注。');
    }).catch(function () { /* 下次再试 */ }).then(function () { SYNC.busy = false; });
  }
  setInterval(syncAnnos, 6000);

  // ------------------------------------------------------------------ 审阅包
  function getPack(all) {
    return api('reviews/' + RV.rev.id + '/pack?round=' + RV.rev.round.n + (all ? '&all=1' : ''));
  }
  function copyText(t, msg) {
    var done = function () { toast(msg); };
    if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(t).then(done, fallback); else fallback();
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请用“预览审阅包”手动复制。', { err: true }); }
      ta.remove();
    }
  }
  function packAction(kind) {
    if (!RV.rev) return;
    if (kind === 'copy' || kind === 'copy-all') {
      getPack(kind === 'copy-all').then(function (d) {
        copyText(d.text, '审阅包已复制，粘贴到 Claude 桌面版的论文项目对话里即可。');
      }).catch(function (e) { toast(e.message, { err: true }); });
    } else if (kind === 'download') {
      getPack(false).then(function (d) {
        var a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([d.text], { type: 'text/markdown;charset=utf-8' }));
        a.download = d.name;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
      }).catch(function (e) { toast(e.message, { err: true }); });
    } else if (kind === 'save') {
      api('reviews/' + RV.rev.id + '/pack', { method: 'POST', body: { round: RV.rev.round.n } }).then(function (d) {
        toast('已保存到 ' + d.path + '，可以作为文件上传给论文项目。');
      }).catch(function (e) { toast(e.message, { err: true }); });
    } else if (kind === 'preview') {
      getPack(false).then(function (d) {
        $('#rv-preview-text').value = d.text;
        $('#rv-preview').hidden = false;
      }).catch(function (e) { toast(e.message, { err: true }); });
    }
  }

  // ------------------------------------------------------------------ 分享给老师
  // 把这一轮的两份 PDF 逐页渲染成图片，连同批注拼成一个自带查看器的 HTML。
  // 这个文件不依赖工作台、不联网，双击就能看，也能原样发布成 claude.ai 的公开链接（单页上限 16 MB）。
  var SHARE = { busy: false };
  var LINK_LIMIT = 16 * 1024 * 1024;
  function openShare() {
    if (!RV.rev) return;
    var m = $('#rv-share');
    $('#rv-share-prog').hidden = true;
    $('#rv-share-done').hidden = true;
    $('#rv-share-err').hidden = true;
    $('#rv-share-form').hidden = false;
    $('#rvs-letter').value = store.get('rvsletter') || '';
    $$('[data-share]', m).forEach(function (b) { b.hidden = false; b.disabled = false; });
    m.hidden = false;
    $('#rv-live-box').innerHTML = '<span class="rv-live-state">读取中…</span>';
    liveLoad();
  }
  function closeShare() { if (!SHARE.busy) { $('#rv-share').hidden = true; clearTimeout(LIVE.timer); } }

  // ---- 在线共享：带口令的访客入口 + Cloudflare 临时隧道（服务端见 app/guest.py）
  var LIVE = { st: null, timer: null, busy: false };
  function liveLoad() {
    clearTimeout(LIVE.timer);
    return api('guest').then(function (st) {
      LIVE.st = st; renderLive();
      if (!$('#rv-share').hidden && st.on && st.tunnel === 'starting') LIVE.timer = setTimeout(liveLoad, 1500);
    }).catch(function (e) { $('#rv-live-box').innerHTML = '<p class="form-error">' + esc(e.message) + '</p>'; });
  }
  function liveDo(path, body) {
    if (LIVE.busy) return;
    LIVE.busy = true;
    api('guest/' + path, { method: 'POST', body: body || {} }).then(function (st) {
      LIVE.st = st; renderLive();
      if (st.on && st.tunnel === 'starting') LIVE.timer = setTimeout(liveLoad, 1200);
    }).catch(function (e) { toast(e.message, { err: true }); }).then(function () { LIVE.busy = false; });
  }
  var INSTALL_HELP = '<div class="rv-live-help">还没装 <b>cloudflared</b>（Cloudflare 免费的临时隧道，不用注册账号）。装一次就行：<br>' +
    'Windows：按 Win+R 输入 <code>cmd</code> 回车，运行 <code>winget install --id Cloudflare.cloudflared</code><br>' +
    'macOS：<code>brew install cloudflared</code><br>装好后<b>关掉工作台的启动窗口再重新打开</b>，回到这里点「重新连接」。</div>';
  function renderLive() {
    var box = $('#rv-live-box'), st = LIVE.st;
    if (!box || !st || !RV.rev) return;
    var h = '';
    if (!st.on) {
      h = '<div class="rv-live-row"><span class="rv-live-state">未开启</span><span style="flex:1"></span>' +
        '<button type="button" class="btn btn-primary" data-live="start">开启在线共享</button></div>' + (st.cloudflared ? '' : INSTALL_HELP);
    } else {
      var other = st.review_id !== RV.rev.id;
      var other_t = other ? ((RV.list.filter(function (r) { return r.id === st.review_id; })[0] || {}).title || '另一份审阅') : '';
      var state = { on: ['on', '已开启，老师可以通过下面的链接进来'], starting: ['', '正在连接 Cloudflare…（通常几秒钟）'],
        missing: ['err', '访客入口已开，但没找到 cloudflared，所以还没有外网链接'], error: ['err', st.tunnel_msg || '外网连接失败'],
        off: ['err', '外网连接没开'] }[st.tunnel] || ['', ''];
      h = '<div class="rv-live-row"><span class="rv-live-state ' + state[0] + '">' + esc(state[1]) + '</span></div>';
      if (other) h += '<div class="rv-live-row"><span class="small">现在共享的是「' + esc(other_t) + '」。</span><button type="button" class="btn btn-sm" data-live="switch">改为共享这一份</button></div>';
      if (st.public_url) {
        h += '<div class="rv-live-row"><input class="rv-live-url" id="rv-live-url" readonly value="' + esc(st.public_url) + '">' +
          '<button type="button" class="btn btn-primary" data-live="copy">复制链接</button></div>' +
          '<p class="small muted" style="margin:0">把链接发给老师即可（微信、邮件都行）。链接里带一串随机口令，只有拿到完整链接的人能打开。每次重新开启都会换一个新链接。</p>';
      }
      if (st.tunnel === 'missing') h += INSTALL_HELP;
      if (st.tunnel === 'missing' || st.tunnel === 'error' || st.tunnel === 'off') {
        h += '<p class="small muted" style="margin:0">如果你用别的内网穿透工具（比如 cpolar、frp），把它指向本机端口 <b>' + st.port + '</b>，链接路径是 <code>' + esc((st.local_url || '').replace(/^http:\/\/127\.0\.0\.1:\d+/, '')) + '</code>。</p>';
      }
      h += '<div class="rv-live-row"><span style="flex:1"></span>' +
        (st.tunnel !== 'on' && st.tunnel !== 'starting' ? '<button type="button" class="btn" data-live="retry">重新连接</button>' : '') +
        (st.local_url ? '<a class="btn" href="' + esc(st.local_url) + '" target="_blank" rel="noopener" title="在本机用访客身份打开，看看老师看到的样子">预览老师看到的</a>' : '') +
        '<button type="button" class="btn" data-live="stop">关闭共享</button></div>';
    }
    box.innerHTML = h;
  }
  function liveClick(e) {
    var b = e.target.closest('[data-live]');
    if (!b) return;
    var k = b.dataset.live;
    if (k === 'start' || k === 'switch' || k === 'retry') liveDo('start', { review_id: RV.rev.id });
    if (k === 'stop') liveDo('stop');
    if (k === 'copy') copyText($('#rv-live-url').value, '链接已复制，发给老师就行。');
  }
  function sharePageImage(doc, n, width) {
    return doc.getPage(n).then(function (pg) {
      var base = pg.getViewport({ scale: 1 }), vp = pg.getViewport({ scale: width / base.width });
      var cv = document.createElement('canvas');
      cv.width = Math.round(vp.width); cv.height = Math.round(vp.height);
      var ctx = cv.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height);
      return pg.render({ canvasContext: ctx, viewport: vp }).promise.then(function () {
        var src = cv.toDataURL('image/webp', 0.8);
        if (src.indexOf('data:image/webp') !== 0) src = cv.toDataURL('image/jpeg', 0.82);
        cv.width = cv.height = 0;
        return { w: Math.round(base.width), h: Math.round(base.height), src: src };
      });
    });
  }
  function shareData(opts, onProgress) {
    var R = RV.rev.round, sides = opts.zh ? ['en', 'zh'] : ['en'];
    var width = opts.hi ? 2000 : 1300;
    var total = sides.reduce(function (t, s) { return t + (R[s].pages || 0); }, 0), done = 0;
    var out = {};
    var chain = Promise.resolve();
    sides.forEach(function (side) {
      chain = chain.then(function () { return openPdf(R[side].key); }).then(function (doc) {
        var pages = [], n = doc.numPages;
        var step = function (i) {
          if (i > n) return Promise.resolve();
          onProgress(++done, Math.max(total, done));
          return sharePageImage(doc, i, width).then(function (p) { pages.push(p); return step(i + 1); });
        };
        return step(1).then(function () { out[side] = { name: R[side].name || '', pages: pages }; });
      });
    });
    return chain.then(function () {
      var annos = RV.rev.annotations.filter(function (a) { return opts.scope === 'all' || a.status === 'open'; })
        .map(function (a) {
          var other = OTHER[a.side], ss = (a.seg_ids || []).map(function (i) { return RV.seg[i]; }).filter(Boolean);
          var twin = [];
          ss.forEach(function (s) { (s[other + '_rects'] || []).forEach(function (r) { twin.push(r); }); });
          var sec = ss.map(function (s) { return s.section; }).filter(Boolean)[0] || '';
          return {
            no: a.no, side: a.side, other: other, rects: a.rects || [], twin: twin,
            kind_name: KIND_NAME[a.kind] || '其他', status: a.status, status_name: STATUS_NAME[a.status] || a.status,
            quote: a.quote, note: a.note || '', section: sec, author: a.author || '', seg_ids: a.seg_ids || [],
            en: ss.map(function (s) { return s.en; }).filter(Boolean).join(' '),
            zh: opts.zh ? ss.map(function (s) { return s.zh; }).filter(Boolean).join('') : '',
            history: (a.history || []).filter(function (h) { return h.note; }).map(function (h) { return { round: h.round, note: h.note }; })
          };
        });
      // 按在论文里出现的先后排：页码，再按纵向位置
      var key = function (a) { var r = (a.rects.length ? a.rects : a.twin)[0]; return r ? r[0] * 10 + r[2] : 1e9 + a.no; };
      annos.sort(function (x, y) { return key(x) - key(y) || x.no - y.no; });
      var d = new Date(), pad = function (x) { return (x < 10 ? '0' : '') + x; };
      // 正文句子（带位置）：老师在分享页里单击一句或框选区域时，用来知道选中的是哪句
      var segs = RV.rev.segs.filter(function (s) { return s.en || s.zh; }).map(function (s) {
        var o = { id: s.id, s: s.section || '', en: s.en || '', zh: opts.zh ? (s.zh || '') : '' };
        if ((s.en_rects || []).length) o.er = s.en_rects;
        if (opts.zh && (s.zh_rects || []).length) o.zr = s.zh_rects;
        return o;
      });
      return {
        title: RV.rev.title, round: R.n, letter: (opts.letter || '').trim(),
        exported: d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()),
        stamp: d.getTime(),
        source: { review_id: RV.rev.id, round_id: R.id },
        sides: out, annos: annos, segs: segs
      };
    });
  }
  function buildShare(opts, onProgress) {
    var tpl;
    return fetch('share/viewer.html').then(function (r) {
      if (!r.ok) throw new Error('找不到分享页模板（app/static/share/viewer.html）');
      return r.text();
    }).then(function (t) { tpl = t; return shareData(opts, onProgress); }).then(function (data) {
      var json = JSON.stringify(data).replace(/</g, '\\u003c');   // 放在 <script type="application/json"> 里，只需防 </script>
      var html = tpl.split('__TITLE__').join(esc(data.title + ' · 审阅批注')).split('__SHARE_DATA__').join(json);
      return { html: html, name: data.title + ' · 审阅批注 · 第' + data.round + '轮' };
    });
  }
  function fmtMB(n) { return (n / 1048576).toFixed(n < 10 * 1048576 ? 1 : 0) + ' MB'; }
  function runShare(how) {
    if (SHARE.busy || !RV.rev) return;
    var m = $('#rv-share');
    var opts = {
      scope: ($('input[name="rvs-scope"]:checked', m) || {}).value || 'all',
      zh: $('#rvs-zh').checked,
      hi: (($('input[name="rvs-q"]:checked', m) || {}).value === 'hi'),
      letter: $('#rvs-letter').value
    };
    store.set('rvsletter', opts.letter);
    SHARE.busy = true;
    var prog = $('#rv-share-prog'), err = $('#rv-share-err');
    err.hidden = true; $('#rv-share-done').hidden = true;
    $$('[data-share]', m).forEach(function (b) { b.disabled = true; });
    prog.hidden = false; prog.textContent = '准备中…';
    buildShare(opts, function (i, n) { prog.textContent = '正在把 PDF 渲染成图片：第 ' + i + ' / ' + n + ' 页…'; }).then(function (res) {
      var blob = new Blob([res.html], { type: 'text/html;charset=utf-8' });
      if (how === 'download') {
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = res.name.replace(/[\\/:*?"<>|]+/g, ' ') + '.html';
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
        return { bytes: blob.size, path: null };
      }
      prog.textContent = '正在保存…';
      return fetch('/api/share/save?name=' + encodeURIComponent(res.name), { method: 'POST', headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: blob })
        .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || '保存失败'); return d; }); });
    }).then(function (d) {
      prog.hidden = true;
      var big = d.bytes > LINK_LIMIT;
      var box = $('#rv-share-done');
      box.innerHTML = (d.path ? '已保存：<code>' + esc(d.path) + '</code>' : '已下载到浏览器的下载文件夹。') +
        '（' + fmtMB(d.bytes) + '）' +
        '<ol><li><b>直接发文件</b>：微信、邮件把这个 .html 发给老师，双击用浏览器打开即可，不需要联网。</li>' +
        '<li><b>要一个链接</b>：把文件交给 Claude，让它发布成 claude.ai 页面，再在页面右上角「Share」里选「Anyone with the link」，复制链接发给老师；老师不需要 Claude 账号。' +
        (big ? '<br><span class="warn">这个文件超过 16 MB，放不进链接页面。换成「标准」清晰度，或者不附中文 PDF 再导出一次。</span>' : '') + '</li></ol>';
      box.hidden = false;
    }).catch(function (e) {
      prog.hidden = true;
      err.textContent = e.message || String(e); err.hidden = false;
    }).then(function () {
      SHARE.busy = false;
      $$('[data-share]', m).forEach(function (b) { b.disabled = false; });
    });
  }

  // ---- 导入老师交回的批注（分享页里「交回批注」生成的 .json，或复制出来的文字）
  function openFeedback() {
    if (!RV.rev) return;
    $('#rv-fb-text').value = '';
    $('#rv-fb-err').hidden = true;
    $('#rv-fb-file').value = '';
    $('#rv-fb').hidden = false;
  }
  function importFeedback(text) {
    var body;
    try { body = JSON.parse(String(text || '').trim()); } catch (e) {
      var err = $('#rv-fb-err'); err.textContent = '读不懂这段内容。请选老师发回的 .json 文件，或粘贴老师复制给你的整段文字。'; err.hidden = false; return;
    }
    var rid = RV.rev.id, src = (body && body.source) || {};
    if (src.review_id && src.review_id !== rid && RV.list.some(function (r) { return r.id === src.review_id; })) rid = src.review_id;
    api('reviews/' + rid + '/feedback', { method: 'POST', body: body }).then(function (d) {
      $('#rv-fb').hidden = true;
      toast('已导入' + d.reviewer + '的批注：新增 ' + d.added + ' 条' + (d.updated ? '，更新 ' + d.updated + ' 条' : '') + '（第 ' + d.round + ' 轮）。');
      return loadReview(rid, d.round);
    }).catch(function (e) { var err = $('#rv-fb-err'); err.textContent = e.message; err.hidden = false; });
  }

  // ------------------------------------------------------------------ 新建审阅 / 新一轮
  var MODAL = { mode: 'new', files: {} };
  function openModal(mode) {
    MODAL.mode = mode; MODAL.files = {};
    var m = $('#rv-modal');
    $('#rv-modal-title').textContent = mode === 'new' ? '新建审阅' : '开始第 ' + (RV.rev.latest + 1) + ' 轮审阅';
    $('#rv-modal-sub').textContent = mode === 'new'
      ? '两份 PDF 都从本机选择。工作台只读取它们，不会改动你的文件。'
      : '选重新编译后的英文 PDF 和重新翻译的中文 PDF。上一轮还没处理的批注会自动带过来，并标出原句有没有改动。';
    $('#rv-title-row').hidden = mode !== 'new';
    $('#rv-title').value = '';
    $$('.rv-file', m).forEach(function (l) { l.classList.remove('has'); $('[data-v]', l).textContent = '点这里选择，或把文件拖进来'; $('input', l).value = ''; });
    $('#rv-modal-err').hidden = true;
    $('#rv-go').disabled = true;
    $('#rv-go').textContent = mode === 'new' ? '开始审阅' : '开始新一轮';
    m.hidden = false;
  }
  function closeModal() { $('#rv-modal').hidden = true; }
  function setFile(side, f) {
    if (!f) return;
    if (!/\.pdf$/i.test(f.name) && f.type !== 'application/pdf') { toast('请选一个 PDF 文件。', { err: true }); return; }
    MODAL.files[side] = f;
    var l = $('#rv-modal .rv-file[data-side="' + side + '"]');
    l.classList.add('has');
    $('[data-v]', l).textContent = f.name;
    $('#rv-go').disabled = !(MODAL.files.en && MODAL.files.zh);
  }
  function go() {
    var btn = $('#rv-go'), old = btn.textContent, err = $('#rv-modal-err');
    btn.disabled = true; btn.textContent = '正在识别…'; err.hidden = true;
    var title = $('#rv-title').value.trim();
    buildRound(MODAL.files).then(function (round) {
      if (MODAL.mode === 'new') {
        round.title = title || round.title || MODAL.files.en.name.replace(/\.pdf$/i, '');
        return api('reviews', { method: 'POST', body: round });
      }
      return api('reviews/' + RV.rev.id + '/rounds', { method: 'POST', body: round });
    }).then(function (d) {
      closeModal();
      return refreshList().then(function () {
        setReview(d);
        var st = d.round.stats || {};
        var msg = '对齐好了：' + (st.pairs || 0) + ' 组中英句子' + (st.en_only ? '，' + st.en_only + ' 句英文没找到对应中文' : '') + '。';
        if (d.carried) {
          var c = d.carried, tot = c.same + c.changed + c.lost;
          if (tot) msg = '上一轮的 ' + tot + ' 条待处理批注已带过来：原句改过 ' + c.changed + ' 条，没变 ' + c.same + ' 条' + (c.lost ? '，找不到 ' + c.lost + ' 条' : '') + '。';
        }
        toast(msg + '拖选文字就能批注。');
      });
    }).catch(function (e) {
      err.textContent = e instanceof TypeError ? '连不上本地服务，请确认启动窗口还开着' : e.message;
      err.hidden = false;
    }).then(function () { btn.disabled = !(MODAL.files.en && MODAL.files.zh); btn.textContent = old; });
  }

  // ------------------------------------------------------------------ 事件
  function closeMenus() {
    $$('#view-review .menu').forEach(function (m) { m.hidden = true; });
    $$('#view-review [aria-haspopup="menu"]').forEach(function (b) { b.setAttribute('aria-expanded', 'false'); });
  }
  function setZoom(z) {
    store.set('rvzoom', String(z));
    $$('#rv-main .rv-pane').forEach(function (p) { p.style.setProperty('--rv-zoom', z); });
    var zv = $('#rv-main .r-zv'); if (zv) zv.textContent = Math.round(z * 100) + '%';
    setTimeout(redraw, 60);
  }
  var ZOOMS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
  function redraw() {
    ['en', 'zh'].forEach(function (side) {
      var pane = $('#rv-main .rv-pane[data-side="' + side + '"]');
      if (!pane) return;
      var pr = pane.getBoundingClientRect();
      $$('.rv-page', pane).forEach(function (b) {
        var r = b.getBoundingClientRect();
        if (r.bottom > pr.top - 800 && r.top < pr.bottom + 800) drawPage(b);
      });
    });
  }

  function bind() {
    var view = $('#view-review');
    view.addEventListener('click', function (e) {
      var t = e.target;
      var rv = t.closest('[data-rv]');
      if (rv) {
        e.preventDefault(); closeMenus();
        var k = rv.dataset.rv;
        if (k === 'new') openModal('new');
        else if (k === 'round') openModal('round');
        else if (k === 'feedback') openFeedback();
        else if (k === 'go-latest') loadReview(RV.rev.id).catch(function (er) { toast(er.message, { err: true }); });
        else if (k === 'rename') {
          var name = window.prompt('新的标题', RV.rev.title);
          if (name && name.trim()) api('reviews/' + RV.rev.id + '/rename', { method: 'POST', body: { title: name.trim() } }).then(function (d) {
            RV.rev.title = d.title; return refreshList();
          }).then(renderChrome).catch(function (er) { toast(er.message, { err: true }); });
        } else if (k === 'delete') {
          if (!window.confirm('删除「' + RV.rev.title + '」的全部轮次和批注？PDF 原文件不受影响。')) return;
          api('reviews/' + RV.rev.id, { method: 'DELETE' }).then(function () {
            RV.rev = null; return refreshList();
          }).then(function () {
            if (RV.list.length) return loadReview(RV.list[0].id);
            render();
          }).then(function () { toast('已删除。'); }).catch(function (er) { toast(er.message, { err: true }); });
        }
        return;
      }
      var pk = t.closest('[data-pack]');
      if (pk) { e.preventDefault(); closeMenus(); packAction(pk.dataset.pack); return; }
      var mb = t.closest('[aria-haspopup="menu"]');
      if (mb) {
        var menu = mb.parentElement.querySelector('.menu'), open = menu.hidden;
        closeMenus();
        menu.hidden = !open; mb.setAttribute('aria-expanded', String(open));
        return;
      }
      if (!t.closest('.menu')) closeMenus();
      if (t.closest('#rv-side-btn')) {
        RV.side = !RV.side; store.set('rvside', RV.side ? '1' : '0');
        $('#rv-side-btn').setAttribute('aria-pressed', String(RV.side));
        var g = $('#rv-main .rv-grid'); if (g) g.classList.toggle('no-side', !RV.side);
        setTimeout(function () { sizePanes(); redraw(); }, 30);
        return;
      }
      var z = t.closest('[data-z]');
      if (z) {
        var cur = zoom(), i = ZOOMS.indexOf(cur);
        if (i < 0) i = ZOOMS.indexOf(1);
        setZoom(z.dataset.z === 'fit' ? 1 : ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, i + (z.dataset.z === 'in' ? 1 : -1)))]);
        return;
      }
      var f = t.closest('.rv-filter [data-f]');
      if (f) { setFilter(f.dataset.f); paintAnnos(); return; }
      // 批注卡片
      var card = t.closest('.rv-card');
      if (card) {
        var a = annoById(+card.dataset.aid);
        if (!a) return;
        var act = t.closest('[data-act]');
        var kind = act && act.dataset.act;
        if (kind === 'status') { patchAnno(a, { status: act.dataset.s }); return; }
        if (kind === 'del') {
          if (!window.confirm('删除批注 A' + a.no + '？')) return;
          api('annotations/' + a.id, { method: 'DELETE' }).then(function () {
            RV.rev.annotations = RV.rev.annotations.filter(function (x) { return x.id !== a.id; });
            indexAnnos(); paintAnnos(); renderList(); renderCounter();
          }).catch(function (er) { toast(er.message, { err: true }); });
          return;
        }
        if (kind === 'note') { editNote(card, a); return; }
        if (kind === 'note-save') { patchAnno(a, { note: $('textarea', card).value }); return; }
        if (kind === 'note-cancel') { renderList(); return; }
        if (kind === 'kind' || t.closest('textarea, summary, details')) return;
        focusAnno(a.id, true);
      }
    });
    view.addEventListener('change', function (e) {
      if (e.target.id === 'rv-select') { loadReview(+e.target.value).catch(function (er) { toast(er.message, { err: true }); }); return; }
      if (e.target.id === 'rv-round') { loadReview(RV.rev.id, +e.target.value).catch(function (er) { toast(er.message, { err: true }); }); return; }
      if (e.target.dataset.act === 'kind') {
        var a = annoById(+e.target.closest('.rv-card').dataset.aid);
        if (a) patchAnno(a, { kind: e.target.value });
      }
    });

    // 悬停联动
    var raf = 0, lastEv = null;
    view.addEventListener('mousemove', function (e) {
      lastEv = e;
      if (raf) return;
      raf = requestAnimationFrame(function () {
        raf = 0;
        var p = locate(lastEv), id = p ? segAt(p) : null;
        if (id !== RV.hover) { RV.hover = id; paintSeg('hl', id); }
      });
    });
    view.addEventListener('mouseleave', function () { RV.hover = null; paintSeg('hl', null); });

    // 拖选与单击
    var down = null;
    view.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      down = e.target.closest('#rv-main .rv-page') ? { x: e.clientX, y: e.clientY } : null;
      if (!e.target.closest('.rv-bubble') && $('.rv-bubble')) closeBubble();
    });
    view.addEventListener('mouseup', function (e) {
      if (!down) return;
      var moved = Math.abs(e.clientX - down.x) + Math.abs(e.clientY - down.y) > 4;
      down = null;
      setTimeout(function () {
        var info = selectionInfo();
        if (info) { openBubble(info); return; }
        if (moved) return;
        var p = locate(e);
        if (!p) return;
        var aid = annoAt(p);
        if (aid) {
          if (!RV.side) { RV.side = true; store.set('rvside', '1'); var g = $('#rv-main .rv-grid'); if (g) g.classList.remove('no-side'); setTimeout(sizePanes, 30); }
          var a = annoById(aid);
          if (a && !visible(a)) setFilter('all');
          focusAnno(aid, false);
          renderList();
          return;
        }
        var id = segAt(p);
        if (id) {
          var pane = $('#rv-main .rv-pane[data-side="' + p.side + '"]');
          pinSeg(RV.pin === id ? null : id, p.side, e.clientY - pane.getBoundingClientRect().top);
        }
      }, 0);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && $('.rv-bubble')) closeBubble();
    });

    // 弹窗
    var modal = $('#rv-modal');
    $$('[data-close]', modal).forEach(function (b) { b.addEventListener('click', closeModal); });
    $$('input[type=file]', modal).forEach(function (inp) {
      inp.addEventListener('change', function () { setFile(inp.dataset.file, inp.files[0]); });
    });
    $$('.rv-file', modal).forEach(function (l) {
      l.addEventListener('dragover', function (e) { e.preventDefault(); l.classList.add('drag'); });
      l.addEventListener('dragleave', function () { l.classList.remove('drag'); });
      l.addEventListener('drop', function (e) {
        e.preventDefault(); l.classList.remove('drag');
        var f = e.dataTransfer.files && e.dataTransfer.files[0];
        setFile(l.dataset.side, f);
      });
    });
    $('#rv-go').addEventListener('click', go);
    var fb = $('#rv-fb');
    $$('[data-close]', fb).forEach(function (b) { b.addEventListener('click', function () { fb.hidden = true; }); });
    $('#rv-fb-file').addEventListener('change', function () {
      var f = this.files && this.files[0];
      if (f) f.text().then(importFeedback);
    });
    $('#rv-fb-go').addEventListener('click', function () { importFeedback($('#rv-fb-text').value); });
    var sh = $('#rv-share');
    $$('[data-close]', sh).forEach(function (b) { b.addEventListener('click', closeShare); });
    $$('[data-share]', sh).forEach(function (b) { b.addEventListener('click', function () { runShare(b.dataset.share); }); });
    $('#rv-share-btn').addEventListener('click', openShare);
    $('#rv-live-box').addEventListener('click', liveClick);
    var prev = $('#rv-preview');
    $$('[data-close]', prev).forEach(function (b) { b.addEventListener('click', function () { prev.hidden = true; }); });
    $('[data-pack]', prev).addEventListener('click', function () { copyText($('#rv-preview-text').value, '审阅包已复制。'); });

    var rt = null;
    window.addEventListener('resize', function () {
      clearTimeout(rt);
      rt = setTimeout(function () { if (document.body.dataset.view === 'review' && RV.rev) { sizePanes(); redraw(); } }, 200);
    });
  }

  // ------------------------------------------------------------------ 视图
  function onView(v) {
    if (v !== 'review') { closeBubble(); return; }
    if (RV.shown) { if (RV.rev) setTimeout(function () { sizePanes(); redraw(); }, 30); return; }
    RV.shown = true;
    refreshList().then(function () {
      var want = +store.get('rvid');
      var id = RV.list.some(function (r) { return r.id === want; }) ? want : (RV.list[0] && RV.list[0].id);
      if (id) return loadReview(id);
      render();
    }).catch(function (e) { toast(e.message, { err: true }); });
  }

  bind();
  window.PWReview = { onView: onView, _rv: RV };
})();
