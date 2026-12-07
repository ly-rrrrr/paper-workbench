/* 论文手搓工作台 · 论文阅读模式（左栏英文原文，右栏译文，逐句 / 逐段对照） */
(function () {
  'use strict';
  var PW = window.PW;
  var esc = PW.esc, api = PW.api, toast = PW.toast, store = PW.store;
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };

  var R = {
    docs: [], doc: null,
    mode: store.get('rmode') === 'para' ? 'para' : 'sent',
    sel: null,          // {kind:'sent'|'para'|'heading', id}
    editing: false,     // 译文编辑框是否打开
    busy: {},           // para id -> 正在翻译
    job: null,          // {total, done, stop, docId}
    cfg: null,
    unitIdx: {}, order: [], paraOrder: [], paraNo: {},
    shown: false,
    view: store.get('rview') === 'lib' ? 'lib' : 'read',   // lib：论文库；read：对照阅读
    lf: { q: '', status: 'all', grade: 'all', venue: 'all', tag: null, sort: store.get('lsort') || 'opened' },
    layout: store.get('llayout') === 'list' ? 'list' : 'grid',
    editLib: null,      // 论文库里正在编辑信息的论文 id
    vq: null, vfail: null   // 会议 / 期刊自动识别的队列和失败信息
  };

  var GRADES = [['deep', '精读'], ['skim', '泛读'], ['archive', '存档']];
  var GRADE_NAME = { deep: '精读', skim: '泛读', archive: '存档' };
  var STATUSES = [['todo', '待读'], ['reading', '在读'], ['done', '已读']];
  var STATUS_NAME = { todo: '待读', reading: '在读', done: '已读' };

  var PRESETS = {
    deepseek: ['https://api.deepseek.com/v1', 'deepseek-chat'],
    qwen: ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-plus'],
    kimi: ['https://api.moonshot.cn/v1', 'moonshot-v1-8k'],
    glm: ['https://open.bigmodel.cn/api/paas/v4', 'glm-4-flash'],
    siliconflow: ['https://api.siliconflow.cn/v1', 'Qwen/Qwen2.5-7B-Instruct'],
    openai: ['https://api.openai.com/v1', 'gpt-4o-mini'],
    ollama: ['http://127.0.0.1:11434/v1', 'qwen2.5:7b']
  };
  var PROVIDER_NAME = { openai: '大模型接口', chatgpt: 'ChatGPT 订阅', deepl: 'DeepL', google: 'Google 翻译', manual: '手动修改' };
  function modelOf(c) { return c.provider === 'openai' ? c.model : c.provider === 'chatgpt' ? c.chatgpt_model : ''; }

  // ------------------------------------------------------------------ 索引
  function indexDoc() {
    R.unitIdx = {}; R.order = []; R.paraOrder = []; R.paraNo = {};
    if (!R.doc) return;
    var no = 0, pno = 0;
    R.doc.paragraphs.forEach(function (p) {
      if (p.units.length && p.kind !== 'verbatim') { pno++; R.paraNo[p.id] = pno; R.paraOrder.push(p.id); }
      p.units.forEach(function (u) {
        no++; R.unitIdx[u.id] = { unit: u, para: p, no: no };
        if (p.kind !== 'verbatim') R.order.push(u.id);
      });
    });
  }
  function paraById(id) {
    if (!R.doc) return null;
    for (var i = 0; i < R.doc.paragraphs.length; i++) if (R.doc.paragraphs[i].id === id) return R.doc.paragraphs[i];
    return null;
  }
  function selPara(sel) {
    if (!sel) return null;
    return sel.kind === 'sent' ? (R.unitIdx[sel.id] || {}).para : paraById(sel.id);
  }
  function needs(p) {
    if (p.kind === 'verbatim') return false;
    if (p.heading_ai && !p.heading_trans) return true;
    return p.units.some(function (u) { return u.trans == null; });
  }
  function joinTrans(list) { return PW.joinSentences(list.filter(Boolean)); }
  function lang() {
    var c = R.cfg, code = c ? c.target_lang : 'zh-CN';
    var hit = c && c.langs ? c.langs.filter(function (l) { return l.code === code; })[0] : null;
    return hit ? hit.name : '简体中文';
  }

  // ------------------------------------------------------------------ 数据
  function refreshList() {
    return api('docs?kind=reading').then(function (d) { R.docs = d.docs; renderChrome(); });
  }
  function loadCfg() {
    return api('translate/config').then(function (c) { R.cfg = c; return c; }).catch(function () { return null; });
  }
  function loadDoc(id, noMark) {
    return api('docs/' + id).then(function (doc) {
      R.doc = doc; R.sel = null; R.editing = false; R.pin = null;
      store.set('rdoc', String(doc.id));
      indexDoc();
      render();
      if (!noMark) markOpened(doc);
    });
  }
  // 打开过就记一下时间（论文库按“最近打开”排序用）；待读的论文一打开就算在读
  function markOpened(doc) {
    var lib = doc.lib || {}, body = { opened: true };
    if (lib.status === 'todo') body.status = 'reading';
    api('docs/' + doc.id + '/lib', { method: 'POST', body: body, quiet: true }).then(function (l) {
      if (R.doc && R.doc.id === doc.id) R.doc.lib = l;
      var d = docInList(doc.id); if (d) d.lib = l;
      if (body.status && R.view === 'read' && R.doc && R.doc.id === doc.id) renderHead();
    }).catch(function () {});
  }
  function docInList(id) {
    for (var i = 0; i < R.docs.length; i++) if (R.docs[i].id === id) return R.docs[i];
    return null;
  }

  // ------------------------------------------------------------------ 渲染
  function renderChrome() {
    var sel = $('#r-select');
    sel.innerHTML = R.docs.map(function (d) {
      return '<option value="' + d.id + '"' + (R.doc && d.id === R.doc.id ? ' selected' : '') + '>' + esc(d.title) + '</option>';
    }).join('');
    var lib = R.view === 'lib' && R.docs.length > 0;
    $('#r-pick').hidden = lib || R.docs.length < 2;
    $('#r-libbtn').setAttribute('aria-pressed', String(lib));
    $('#r-libbtn').hidden = !R.docs.length;
    $('#r-libn').textContent = R.docs.length ? String(R.docs.length) : '';
    $('#r-back').hidden = !(lib && R.doc);
    if (R.doc) $('#r-back').textContent = '← 回到《' + R.doc.title + '》';
    $('#r-seg').hidden = lib;
    $$('#r-seg button').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.rmode === R.mode)); });
    renderCounter();
  }

  function renderCounter() {
    var has = !!R.doc && R.view !== 'lib';
    $('#r-translate').hidden = !has;
    $$('#r-pop [data-r]').forEach(function (a) { a.hidden = !has; });
    $('#r-pop .menu-lbl').hidden = !has;
    if (!has) { $('#r-counter').innerHTML = ''; return; }
    var total = 0, done = 0;
    R.doc.paragraphs.forEach(function (p) {
      if (p.kind === 'verbatim') return;
      p.units.forEach(function (u) { total++; if (u.trans != null) done++; });
    });
    $('#r-counter').innerHTML = '已译 <b>' + done + '</b> / ' + total + ' 句';
    var b = $('#r-translate');
    if (R.job && R.job.docId === R.doc.id) {
      b.innerHTML = '<span class="spin" aria-hidden="true"></span>翻译中 ' + R.job.done + ' / ' + R.job.total + ' 段 · 停止';
      b.classList.add('btn-busy');
    } else {
      b.classList.remove('btn-busy');
      var left = R.doc.paragraphs.filter(needs).length;
      b.textContent = left === 0 ? '已全部翻译' : (done ? '继续翻译（剩 ' + left + ' 段）' : '翻译全文');
      b.disabled = left === 0;
    }
  }

  function render() {
    renderChrome();
    var lib = R.view === 'lib' && R.docs.length > 0;
    var has = !!R.doc && !lib;
    $('#r-empty').hidden = has || lib;
    $('#r-lib').hidden = !lib;
    $('#r-head').hidden = !has;
    $('#r-compare').hidden = !has;
    if (lib) { renderLib(); return; }
    if (!has) { renderCfgNote(); return; }
    renderHead();
    renderCompare();
  }

  // 论文库 ⇄ 对照阅读。切回同一篇论文时不重画 PDF，保留原来读到的位置
  function setView(v) {
    if (v === R.view) return;
    if (v === 'lib') R.readY = window.scrollY;
    R.view = v; store.set('rview', v);
    if (v === 'read' && R.doc && $('#r-compare').dataset.doc === String(R.doc.id)) {
      renderChrome();
      $('#r-lib').hidden = true; $('#r-empty').hidden = true;
      $('#r-head').hidden = false; $('#r-compare').hidden = false;
      renderHead();
      var y = R.readY || 0;
      requestAnimationFrame(function () { window.scrollTo(0, y); });
      return;
    }
    render();
    if (v === 'lib') window.scrollTo(0, 0);
  }

  function renderCfgNote() {
    var el = $('#r-cfg-note');
    if (!R.cfg) { el.innerHTML = ''; return; }
    el.innerHTML = R.cfg.ready ? '译文来自：' + esc(PROVIDER_NAME[R.cfg.provider]) + (modelOf(R.cfg) ? ' · ' + esc(modelOf(R.cfg)) : '') + '，译成' + esc(lang()) + '。<a href="#settings">改设置</a>'
      : '还没有配置翻译接口，原文照样能打开，翻译前先去 <a href="#settings">设置</a> 填一下。';
  }

  function gradePick(id, grade, compact) {
    return '<span class="gpick' + (compact ? ' compact' : '') + '" role="group" aria-label="分级">' + GRADES.map(function (g) {
      var on = grade === g[0];
      return '<button type="button" class="g-' + g[0] + '" data-lib-grade="' + g[0] + '" data-id="' + id + '" aria-pressed="' + on + '" title="' +
        (on ? '再点一次取消分级' : '标为' + g[1]) + '"><span class="g-dot g-' + g[0] + '"></span>' + g[1] + '</button>';
    }).join('') + '</span>';
  }
  function statusPick(id, status) {
    return '<select class="spick st-' + status + '" data-lib-status data-id="' + id + '" aria-label="阅读状态">' + STATUSES.map(function (st) {
      return '<option value="' + st[0] + '"' + (st[0] === status ? ' selected' : '') + '>' + st[1] + '</option>';
    }).join('') + '</select>';
  }

  function renderHead() {
    var m = R.doc.meta || {};
    var authors = (m.authors || []);
    var au = authors.slice(0, 6).join(', ') + (authors.length > 6 ? ' 等 ' + authors.length + ' 位作者' : '');
    var links = [];
    if (m.url) links.push('<a href="' + esc(m.url) + '" target="_blank" rel="noopener">arXiv 页面</a>');
    if (m.html_url) links.push('<a href="' + esc(m.html_url) + '" target="_blank" rel="noopener">HTML 原文</a>');
    if (m.url) links.push('<a href="' + esc(m.url.replace('/abs/', '/pdf/')) + '" target="_blank" rel="noopener">PDF</a>');
    var cfg = R.cfg;
    var trans = !cfg ? '' : cfg.ready
      ? '<span class="chip chip-green"><span class="dot"></span>' + esc(PROVIDER_NAME[cfg.provider]) + (modelOf(cfg) ? ' · ' + esc(modelOf(cfg)) : '') + ' → ' + esc(lang()) + '</span>'
      : '<a class="chip chip-warn" href="#settings"><span class="dot"></span>还没配置翻译接口，点这里去设置</a>';
    var L = R.doc.lib || { status: 'reading', grade: null, tags: [] };
    $('#r-head').innerHTML =
      '<div class="r-libctl">' + gradePick(R.doc.id, L.grade) + statusPick(R.doc.id, L.status) +
      (docInList(R.doc.id) ? venueHtml(Object.assign({}, docInList(R.doc.id), { lib: L })) : '') +
      (L.tags && L.tags.length ? '<span class="lib-tags">' + L.tags.map(function (t) { return '<button type="button" class="lib-tag" data-lib-tagjump="' + esc(t) + '" title="在论文库里看同标签的论文">#' + esc(t) + '</button>'; }).join('') + '</span>' : '') +
      '</div>' +
      '<div class="r-meta"><span class="pill">' + (m.id ? 'arXiv:' + esc(m.id) : '本地 PDF') + '</span>' + (m.published ? '<span class="muted small">' + esc(m.published) + '</span>' : '') +
      (au ? '<span class="muted small r-authors" title="' + esc(authors.join(', ')) + '">' + esc(au) + '</span>' : '') + '</div>' +
      '<div class="r-links">' + links.join('') + trans + '</div>' +
      (m.note ? '<p class="r-note" title="' + esc(m.note) + '">' + esc(m.note) + '</p>' : '');
  }

  function unitHtml(p, u, side, st) {
    var isSent = R.mode === 'sent', sel = R.sel;
    var isSel = isSent && sel && sel.kind === 'sent' && sel.id === u.id;
    var cls = 'sent' + (isSel ? ' sel' : '') + (side === 'right' && u.trans_by === 'manual' ? ' manual' : '');
    var attrs = ' data-uid="' + u.id + '"' + (isSent ? ' tabindex="0" role="button"' : '');
    var capBold = function (h) {
      return p.kind === 'figure' && u === p.units[0]
        ? h.replace(/^((?:Figure|Fig\.|Table|Algorithm|Listing|图|表|算法|圖)\s*[\dA-Z][\w.\-]*\s*[:：.]?)/, '<b class="cap-tag">$1</b>') : h;
    };
    if (side === 'left') return '<span class="' + cls + '"' + attrs + '>' + capBold(PW.renderInline(u.ai, st)) + '</span>';
    if (u.trans == null) {
      return '<span class="' + cls + ' pending"' + attrs + ' title="还没翻译">' + (R.busy[p.id] ? '翻译中…' : '待翻译') + '</span>';
    }
    return '<span class="' + cls + '"' + attrs + '>' + capBold(PW.renderInline(u.trans, st)) + '</span>';
  }

  function headingHtml(p, side) {
    if (!p.heading_ai && !p.heading) return '';
    var lvl = 'h' + (p.heading_level || 2);
    var isSel = R.sel && R.sel.kind === 'heading' && R.sel.id === p.id;
    var src = p.heading_ai || p.heading;
    var text = side === 'left' ? src : p.heading_trans;
    var cls = lvl + ' r-head-t' + (isSel ? ' sel' : '');
    if (side === 'right' && !text) {
      return '<h3 class="' + cls + ' pending" data-hid="' + p.id + '" tabindex="0" role="button">' +
        PW.renderInline(src) + ' <span class="tag">' + (R.busy[p.id] ? '翻译中…' : '待翻译') + '</span></h3>';
    }
    return '<h3 class="' + cls + '" data-hid="' + p.id + '" tabindex="0" role="button">' + PW.renderInline(text) + '</h3>';
  }

  function slotHtml(p) {
    var sel = R.sel;
    if (!sel) return '';
    var selPid = sel.kind !== 'heading' ? (selPara(sel) || {}).id : null;
    return ((selPid === p.id && sel.kind !== 'heading') || (sel.kind === 'heading' && sel.id === p.id)) ? '<div class="ed-slot"></div>' : '';
  }

  function cellsHtml(p) {
    var isSent = R.mode === 'sent', sel = R.sel;
    var selPid = sel && sel.kind !== 'heading' ? (selPara(sel) || {}).id : null;
    var psel = !isSent && sel && sel.kind === 'para' && sel.id === p.id;
    var ex = p.extra || {};
    var body = function (side) {
      if (isPdf() && p.kind === 'verbatim') {
        return '<p class="r-mathnote" data-pid="' + p.id + '">公式，见左侧原文</p>';
      }
      if (!p.units.length) return '';
      if (p.kind === 'verbatim') {
        var kindCls = PW.blockKind(p.units[0].ai);
        return '<p class="para verbatim ' + kindCls + '" data-pid="' + p.id + '">' +
          p.units.map(function (u) { return '<span class="sent" data-uid="' + u.id + '">' + PW.renderBlock(u.ai) + '</span>'; }).join('') + '</p>';
      }
      var st = { bold: false };
      var spans = p.units.map(function (u) { return unitHtml(p, u, side, st); }).join('');
      var cls = 'para' + (p.kind === 'figure' ? ' caption' : '') + (psel ? ' psel' : '') + (R.busy[p.id] ? ' busy' : '');
      return '<p class="' + cls + '" data-pid="' + p.id + '"' + (!isSent ? ' tabindex="0" role="button"' : '') + '>' + spans + '</p>';
    };
    var fig = '';
    var slot = slotHtml(p);
    if (isPdf()) return '<div class="r-pblock" data-pid="' + p.id + '">' + headingHtml(p, 'right') + body('right') + slot + '</div>';
    return '<div class="cell left" data-pid="' + p.id + '"><div class="para-wrap">' + headingHtml(p, 'left') + fig + body('left') + '</div></div>' +
      '<div class="cell right" data-pid="' + p.id + '"><div class="para-wrap">' + headingHtml(p, 'right') + body('right') + slot + '</div></div>';
  }

  function renderCompare() {
    $('#r-compare').dataset.doc = String(R.doc.id);
    if (isPdf()) { renderPdfCompare(); return; }
    var h = [];
    h.push('<div class="cell left head"><h2>英文原文</h2><span class="pill">只读</span></div>');
    h.push('<div class="cell right head"><h2>译文 · ' + esc(lang()) + '</h2><span class="legend">' +
      '<span><i class="sw sw-hl"></i>对应</span><span><i class="sw sw-sel"></i>选中</span><span><i class="sw sw-manual"></i>改过</span></span></div>');
    R.doc.paragraphs.forEach(function (p) {
      var fr = p.kind === 'figure' ? figRowHtml(p) : '';
      var tableFirst = p.extra && p.extra.table;  // 表格：原文是表题在上；图：图在上、图注在下
      if (!tableFirst) h.push(fr);
      h.push(cellsHtml(p));
      if (tableFirst) h.push(fr);
    });
    h.push('<div class="cell left foot"></div><div class="cell right foot"></div>');
    var c = $('#r-compare');
    c.className = 'compare reading ' + (R.mode === 'sent' ? 'mode-sent' : 'mode-para');
    c.innerHTML = h.join('');
    mountFigures(c);
    mountCard();
  }

  // ------------------------------------------------------------------ 图表：按原文样式放在 iframe 里，整行显示，可放大
  function figRowHtml(p) {
    var ex = p.extra || {};
    if (!ex.html && !(ex.imgs && ex.imgs.length)) {
      return ex.table && (R.doc.meta || {}).html_url
        ? '<div class="r-figrow slim"><a class="small" href="' + esc(R.doc.meta.html_url) + '" target="_blank" rel="noopener">这个表格请看 HTML 原文 ↗</a></div>' : '';
    }
    return '<div class="r-figrow' + (ex.table ? ' is-table' : '') + '" data-fig="' + p.id + '">' +
      '<div class="r-figbox"><iframe class="r-frame" title="' + (ex.table ? '表格' : '图') + '" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" loading="lazy"></iframe>' +
      '<button type="button" class="r-figcover" data-zoom="' + p.id + '" title="点击放大查看" aria-label="放大查看"></button></div>' +
      '<button type="button" class="btn btn-small r-zoom-btn" data-zoom="' + p.id + '">放大查看</button></div>';
  }

  var FRAME_CSS = 'html,body{margin:0;background:#fff;color:#222}body{padding:6px 4px;font-family:"Source Serif 4",Georgia,serif;font-size:15px;line-height:1.45;overflow:hidden}' +
    'figure{margin:0 auto!important;text-align:center}img{max-width:100%;height:auto}svg{max-width:none}' +
    '.ltx_flex_figure{display:flex;flex-wrap:wrap;justify-content:center;align-items:center;gap:6px}.ltx_flex_break{flex-basis:100%;height:0}' +
    '.ltx_flex_cell{flex:0 1 auto}.ltx_flex_size_1{width:100%}.ltx_flex_size_2{width:48%}.ltx_flex_size_3{width:31%}.ltx_flex_size_4{width:23%}' +
    '.ltx_inline-block{display:inline-block;vertical-align:top}.ltx_centering{margin-left:auto;margin-right:auto;text-align:center}' +
    'table.ltx_tabular{border-collapse:collapse;margin:0 auto;font-size:13px}.ltx_tabular td,.ltx_tabular th{padding:3px 7px}' +
    '.ltx_border_t{border-top:1px solid #333}.ltx_border_b{border-bottom:1px solid #333}.ltx_border_tt{border-top:2px solid #333}.ltx_border_bb{border-bottom:2px solid #333}' +
    '.ltx_border_l{border-left:1px solid #333}.ltx_border_r{border-right:1px solid #333}.ltx_align_left{text-align:left}.ltx_align_right{text-align:right}.ltx_align_center{text-align:center}' +
    '.ltx_font_bold{font-weight:700}.ltx_font_italic,.ltx_emph{font-style:italic}.ltx_font_typewriter{font-family:monospace}.ltx_font_sansserif{font-family:sans-serif}' +
    '.ltx_caption,figcaption{font-size:13px;color:#555;margin-top:4px}.ltx_listing{text-align:left;font-family:monospace;font-size:12.5px;white-space:pre}' +
    'body{text-align:center}.r-wrap{display:inline-block;text-align:left;vertical-align:top}a{color:#9C2C50}.ltx_page_main,.ltx_page_content{padding:0!important;margin:0!important;max-width:none!important}';

  function frameDoc(p) {
    var ex = p.extra || {}, m = R.doc.meta || {};
    // 旧版本存下的图片地址多拼了一段（/html/2611.41696/2611.41696v1/…），顺手修正
    var body = ex.html || ex.imgs.map(function (s) { return '<img src="' + esc(s.replace(/\/html\/([^\/]+)\/(\1v\d+\/)/, '/html/$2')) + '" alt="">'; }).join(' ');
    var links = (m.css || []).map(function (h) { return '<link rel="stylesheet" href="' + esc(h) + '">'; }).join('');
    return '<!doctype html><html><head><meta charset="utf-8"><base target="_blank">' + links +
      '<style>' + FRAME_CSS + '</style></head><body><div class="r-wrap ltx_page_main"><div class="ltx_page_content"><div class="ltx_document">' + body + '</div></div></div></body></html>';
  }

  function fitFrame(fr, opts) {
    opts = opts || {};
    var d;
    try { d = fr.contentDocument; } catch (e) { return; }
    if (!d || !d.body) return;
    d.body.style.zoom = '';
    var wrap = d.querySelector('.r-wrap');
    var avail = fr.clientWidth - 10, w = wrap ? wrap.offsetWidth : d.documentElement.scrollWidth;
    var z = opts.zoom || (w > avail + 2 && avail > 0 ? avail / w : 1);
    if (z !== 1) d.body.style.zoom = String(z);
    if (!opts.keepHeight) fr.style.height = Math.max(40, Math.ceil(d.documentElement.scrollHeight) + 2) + 'px';
    fr.dataset.fit = z;
  }

  function mountFigures(c) {
    $$('.r-figrow[data-fig]', c).forEach(function (row) {
      var p = paraById(+row.dataset.fig), fr = $('iframe', row);
      if (!p || !fr) return;
      fr.addEventListener('load', function () {
        fitFrame(fr);
        try {  // 图片晚到时再量一次高度
          $$('img', fr.contentDocument).forEach(function (im) { if (!im.complete) im.addEventListener('load', function () { fitFrame(fr); }); });
        } catch (e) { /* 忽略 */ }
        setTimeout(function () { fitFrame(fr); }, 800);
      });
      fr.srcdoc = frameDoc(p);
    });
  }

  var resizeTimer = null;
  window.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () { $$('#r-compare .r-frame').forEach(function (f) { fitFrame(f); }); }, 200);
  });

  function openZoom(pid) {
    var p = paraById(pid);
    if (!p) return;
    var ov = document.createElement('div');
    ov.className = 'r-lightbox';
    ov.innerHTML = '<div class="r-lb-bar"><span class="r-lb-title">' + PW.renderInline((p.units[0] || {}).ai || '') + '</span>' +
      '<span class="spacer"></span><button type="button" class="btn btn-small" data-z="out">缩小</button>' +
      '<button type="button" class="btn btn-small" data-z="fit">适合窗口</button><button type="button" class="btn btn-small" data-z="in">放大</button>' +
      '<button type="button" class="btn btn-small btn-primary" data-z="close">关闭（Esc）</button></div>' +
      '<div class="r-lb-body"><iframe class="r-lb-frame" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"></iframe></div>';
    document.body.appendChild(ov);
    var fr = $('iframe', ov), body = $('.r-lb-body', ov), z = 1;
    var apply = function () {
      var d = fr.contentDocument; if (!d || !d.body) return;
      d.body.style.overflow = 'visible';
      d.body.style.zoom = String(z);
      fr.style.width = Math.max(body.clientWidth - 4, Math.ceil(d.documentElement.scrollWidth)) + 'px';
      fr.style.height = Math.max(body.clientHeight - 4, Math.ceil(d.documentElement.scrollHeight)) + 'px';
    };
    var fit = function () {
      var d = fr.contentDocument; if (!d || !d.body) return;
      d.body.style.zoom = '1'; fr.style.width = (body.clientWidth - 4) + 'px'; fr.style.height = (body.clientHeight - 4) + 'px';
      var wrap = d.querySelector('.r-wrap');
      var w = wrap ? wrap.offsetWidth + 12 : d.documentElement.scrollWidth, h = wrap ? wrap.offsetHeight + 16 : d.documentElement.scrollHeight;
      z = Math.max(0.2, Math.min((body.clientWidth - 24) / w, (body.clientHeight - 24) / h, 4));
      apply();
    };
    fr.addEventListener('load', function () { fit(); setTimeout(fit, 600); });
    fr.srcdoc = frameDoc(p);
    var close = function () { ov.remove(); document.removeEventListener('keydown', onKey, true); };
    var onKey = function (e) {
      if (e.key === 'Escape') { e.stopPropagation(); close(); }
      else if (e.key === '+' || e.key === '=') { z = Math.min(6, z * 1.25); apply(); }
      else if (e.key === '-') { z = Math.max(0.2, z / 1.25); apply(); }
    };
    document.addEventListener('keydown', onKey, true);
    ov.addEventListener('click', function (e) {
      var b = e.target.closest('[data-z]');
      if (!b) { if (e.target === ov || e.target === body) close(); return; }
      var a = b.dataset.z;
      if (a === 'close') close();
      else if (a === 'fit') fit();
      else if (a === 'in') { z = Math.min(6, z * 1.25); apply(); }
      else if (a === 'out') { z = Math.max(0.2, z / 1.25); apply(); }
    });
  }

  function updateRow(pid) {
    var p = paraById(pid), c = $('#r-compare');
    if (!p || !c || c.hidden) return;
    if (isPdf()) {
      var blk = $('.r-pblock[data-pid="' + pid + '"]', c);
      if (!blk) return;
      var t2 = document.createElement('div');
      t2.innerHTML = cellsHtml(p);
      blk.replaceWith(t2.firstChild);
      var sp2 = selPara(R.sel) || (R.sel && R.sel.kind === 'heading' ? paraById(R.sel.id) : null);
      if (sp2 && sp2.id === pid) mountCard(); else drawSel();
      return;
    }
    var left = $('.cell.left[data-pid="' + pid + '"]', c), right = $('.cell.right[data-pid="' + pid + '"]', c);
    if (!left || !right) return;
    var tmp = document.createElement('div');
    tmp.innerHTML = cellsHtml(p);
    left.replaceWith(tmp.children[0]);
    right.replaceWith(tmp.children[0]);
    var sp = selPara(R.sel) || (R.sel && R.sel.kind === 'heading' ? paraById(R.sel.id) : null);
    if (sp && sp.id === pid) mountCard();
  }

  function replaceParagraph(np) {
    var ps = R.doc.paragraphs;
    for (var i = 0; i < ps.length; i++) if (ps[i].id === np.id) { ps[i] = np; break; }
    indexDoc();
  }

  // ------------------------------------------------------------------ 选中后的小卡片
  function mountCard() {
    drawSel();
    applyPin();
    var slot = $('#r-compare .ed-slot');
    if (!slot || !R.sel) return;
    var sel = R.sel, p = sel.kind === 'heading' ? paraById(sel.id) : selPara(sel);
    if (!p) return;
    var label, src, tr, canEdit = sel.kind !== 'para';
    if (sel.kind === 'sent') {
      var e = R.unitIdx[sel.id]; label = '第 ' + e.no + ' 句'; src = e.unit.ai; tr = e.unit.trans;
    } else if (sel.kind === 'heading') {
      label = '标题'; src = p.heading_ai || p.heading; tr = p.heading_trans;
    } else {
      label = '第 ' + (R.paraNo[p.id] || '?') + ' 段'; src = PW.joinSentences(p.units.map(function (u) { return u.ai; }));
      tr = p.units.every(function (u) { return u.trans != null; }) ? joinTrans(p.units.map(function (u) { return u.trans; })) : null;
    }
    var by = sel.kind === 'sent' ? R.unitIdx[sel.id].unit.trans_by : null;
    var busy = R.busy[p.id];
    var ed = document.createElement('div');
    ed.className = 'editor r-card';
    ed.innerHTML =
      '<div class="ed-head"><span class="ed-title">' + label + '</span>' +
      '<span class="ed-sub">' + (by === 'manual' ? '译文是你改过的' : by && PROVIDER_NAME[by] ? '译文来自' + PROVIDER_NAME[by] : (tr == null ? '还没翻译' : '')) + '</span>' +
      '<button type="button" class="icon-btn" data-c="close" aria-label="收起" title="收起（Esc）"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg></button></div>' +
      '<div class="r-src"><span class="lbl">原文</span><div class="txt">' + PW.renderInline(src) + '</div></div>' +
      (R.editing && canEdit
        ? '<div class="ed-box"><label class="ed-label" for="r-ed">修改译文（改好后右栏会显示你的版本，重新翻译会覆盖它）</label>' +
          '<textarea id="r-ed" class="ed-text" rows="2"></textarea>' +
          '<div class="ed-diff ed-preview" id="r-prev-row" hidden><span class="lbl">排版预览：</span><span class="txt" id="r-prev"></span></div>' +
          '<div class="ed-actions"><span class="spacer"></span><button type="button" class="btn btn-small" data-c="cancel">取消</button>' +
          '<button type="button" class="btn btn-small btn-primary" data-c="save">保存译文</button></div>' +
          '<div class="ed-keys"><kbd>Ctrl</kbd>+<kbd>Enter</kbd> 保存 · <kbd>Esc</kbd> 取消</div></div>'
        : '<div class="ed-actions">' +
          '<button type="button" class="btn btn-small btn-primary" data-c="retrans"' + (busy ? ' disabled' : '') + '>' + (busy ? '翻译中…' : (tr == null ? '翻译' : '重新翻译') + (sel.kind === 'sent' ? '这句' : sel.kind === 'para' ? '这段' : '')) + '</button>' +
          (canEdit ? '<button type="button" class="btn btn-small" data-c="edit">修改译文</button>' : '') +
          (tr ? '<button type="button" class="btn btn-small" data-c="copy">复制译文</button>' : '') +
          '<span class="spacer"></span>' +
          (sel.kind !== 'heading' ? '<span class="ed-keys"><kbd>Alt</kbd>+<kbd>↓</kbd>/<kbd>↑</kbd> 换一' + (sel.kind === 'sent' ? '句' : '段') + ' · <kbd>Esc</kbd> 收起</span>' : '') +
          '</div>' + (sel.kind === 'para' ? '<p class="small muted">要逐句修改译文，切到“按句”。</p>' : ''));
    slot.innerHTML = '';
    slot.appendChild(ed);
    var ta = $('#r-ed', ed);
    if (ta) {
      ta.value = tr || '';
      var upd = function () {
        ta.style.height = 'auto'; ta.style.height = (ta.scrollHeight + 2) + 'px';
        var v = ta.value, show = /\$|\\\(|\*\*|`/.test(v);
        $('#r-prev-row', ed).hidden = !show;
        if (show) $('#r-prev', ed).innerHTML = PW.renderInline(v);
      };
      ta.addEventListener('input', upd);
      ta.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); saveEdit(ta.value); }
        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); R.editing = false; mountCard(); }
      });
      requestAnimationFrame(function () { upd(); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); });
    }
    ed.addEventListener('click', function (e) {
      var b = e.target.closest('[data-c]');
      if (!b || b.disabled) return;
      var a = b.dataset.c;
      if (a === 'close') closeCard();
      else if (a === 'edit') { R.editing = true; mountCard(); }
      else if (a === 'cancel') { R.editing = false; mountCard(); }
      else if (a === 'save') saveEdit(ta.value);
      else if (a === 'copy') copyText(tr);
      else if (a === 'retrans') retranslate();
    });
    requestAnimationFrame(function () { reveal(ed, 'nearest'); });
  }

  function copyText(t) {
    var plain = (t || '').trim();
    var done = function () { toast('译文已复制。'); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(plain).then(done, fallback);
    else fallback();
    function fallback() {
      var ta = document.createElement('textarea'); ta.value = plain; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请手动选中复制。', { err: true }); }
      ta.remove();
    }
  }

  // 单击：两栏对齐并固定高亮（不弹卡片）；右栏双击才打开卡片
  function applyPin() {
    var c = $('#r-compare');
    if (!c) return;
    $$('.pin', c).forEach(function (el) { el.classList.remove('pin'); });
    if (R.pin) $$(R.pin, c).forEach(function (el) { el.classList.add('pin'); });
    if (isPdf()) drawBoxes('pin', R.pin ? rectsForKey(R.pin) : []);
  }
  function paneOf(el) {
    var pane = el.closest('.r-pane');
    return pane && pane.scrollHeight > pane.clientHeight + 1 ? pane : null;
  }
  function offscreen(el) {
    var r = el.getBoundingClientRect(), pane = paneOf(el);
    if (pane) { var p = pane.getBoundingClientRect(); return r.bottom < p.top + 10 || r.top > p.bottom - 10; }
    return r.bottom < 140 || r.top > innerHeight - 40;
  }
  // 把某个元素滚进它所在的那一栏（只动那一栏，不动整个页面）
  function reveal(el, block) {
    var pane = paneOf(el);
    if (!pane) { el.scrollIntoView({ block: block, behavior: 'smooth' }); return; }
    var r = el.getBoundingClientRect(), p = pane.getBoundingClientRect(), d = 0;
    if (block === 'nearest') {
      if (r.height > p.height - 24 || r.top < p.top) d = r.top - p.top - 12;
      else if (r.bottom > p.bottom) d = r.bottom - p.bottom + 12;
    } else d = r.top - p.top - Math.max(12, (p.height - r.height) / 2);
    if (d) pane.scrollBy({ top: d, behavior: 'smooth' });
  }
  function setPin(key, from) {
    if (R.pin === key) key = null;   // 再点一次取消
    R.pin = key;
    applyPin();
    if (!key) return;
    var c = $('#r-compare'), target = null;
    if (from === 'pdf') target = $$(key, c).filter(function (el) { return el.closest('.right'); })[0];
    else if (from === 'right') target = isPdf() ? $('#r-compare .r-box.pin') : $$(key, c).filter(function (el) { return el.closest('.left'); })[0];
    if (target && offscreen(target)) reveal(target, 'center');
  }

  function closeCard() {
    var prev = selPara(R.sel) || (R.sel && R.sel.kind === 'heading' ? paraById(R.sel.id) : null);
    R.sel = null; R.editing = false;
    // 只重画卡片所在的那一段，PDF 页面不重画，视角不乱跳
    if (prev && $('#r-compare [data-pid="' + prev.id + '"]')) { updateRow(prev.id); drawSel(); applyPin(); }
    else renderCompare();
    // 回到双击打开卡片之前的位置
    if (R.returnY != null) {
      var y = R.returnY; R.returnY = null;
      requestAnimationFrame(function () {
        window.scrollTo({ top: y.w, behavior: 'smooth' });
        var rp = $('#r-rpane');
        if (rp && y.r != null) rp.scrollTo({ top: y.r, behavior: 'smooth' });
      });
    }
  }

  function select(kind, id) {
    var prevPara = selPara(R.sel) || (R.sel && R.sel.kind === 'heading' ? paraById(R.sel.id) : null);
    R.sel = { kind: kind, id: id }; R.editing = false;
    var p = kind === 'heading' ? paraById(id) : selPara(R.sel);
    // 只重画受影响的两行，长论文也不卡
    $$('#r-compare .sel, #r-compare .psel').forEach(function (el) { el.classList.remove('sel', 'psel'); });
    if (prevPara && (!p || prevPara.id !== p.id)) updateRow(prevPara.id);
    if (p) updateRow(p.id);
    if (p && needs(p) && !R.busy[p.id] && R.cfg && R.cfg.ready) translatePara(p.id).catch(function () {});
  }

  function step(dir) {
    if (!R.doc) return;
    var list = R.mode === 'sent' ? R.order : R.paraOrder;
    if (!list.length) return;
    var cur = R.sel && R.sel.kind === R.mode ? list.indexOf(R.sel.id) : -1;
    var next = cur < 0 ? (dir > 0 ? 0 : list.length - 1) : cur + dir;
    if (next < 0 || next >= list.length) { toast(dir > 0 ? '已经到最后了。' : '已经是第一' + (R.mode === 'sent' ? '句' : '段') + '了。'); return; }
    select(R.mode, list[next]);
  }

  function saveEdit(text) {
    var sel = R.sel, body = { text: text };
    if (sel.kind === 'heading') body.heading = sel.id; else body.unit_id = sel.id;
    api('docs/' + R.doc.id + '/trans', { method: 'POST', body: body }).then(function (d) {
      replaceParagraph(d.paragraph);
      R.editing = false;
      updateRow(d.paragraph.id);
      renderCounter();
      toast(text.trim() ? '译文已保存。' : '译文已清空，可以重新翻译。');
    }).catch(function (e) { toast(e.message, { err: true }); });
  }

  // ------------------------------------------------------------------ 翻译
  function ensureReady() {
    if (R.cfg && R.cfg.ready) return true;
    toast('还没有配置翻译接口。', { err: true, action: { label: '去设置', fn: function () { location.hash = '#settings'; } } });
    return false;
  }

  function translatePara(pid, opts) {
    opts = opts || {};
    var docId = R.doc.id;
    R.busy[pid] = true;
    updateRow(pid);
    var body = opts.unitId ? { unit_id: opts.unitId, force: !!opts.force } : { para_id: pid, force: !!opts.force };
    return api('docs/' + docId + '/translate', { method: 'POST', body: body, quiet: true }).then(function (d) {
      delete R.busy[pid];
      if (!R.doc || R.doc.id !== docId) return d;
      replaceParagraph(d.paragraph);
      updateRow(pid);
      renderCounter();
      return d;
    }, function (e) {
      delete R.busy[pid];
      if (R.doc && R.doc.id === docId) { updateRow(pid); renderCounter(); }
      throw e;
    });
  }

  function retranslate() {
    if (!ensureReady()) return;
    var sel = R.sel, p = sel.kind === 'heading' ? paraById(sel.id) : selPara(sel);
    var opts = { force: true };
    if (sel.kind === 'sent') opts.unitId = sel.id;
    var run = sel.kind === 'heading'
      ? api('docs/' + R.doc.id + '/trans', { method: 'POST', body: { heading: p.id, text: '' } }).then(function (d) { replaceParagraph(d.paragraph); return translatePara(p.id); })
      : translatePara(p.id, opts);
    run.then(function () { toast('重新翻译好了。'); }).catch(function (e) { toast(e.message, { err: true, action: settingsAction(e) }); });
  }

  function settingsAction(e) {
    return /Key|接口|模型|权限|配置|额度|余额/.test(e.message || '') ? { label: '去设置', fn: function () { location.hash = '#settings'; } } : null;
  }

  function translateAll() {
    if (!R.doc) return;
    if (R.job && R.job.docId === R.doc.id) { R.job.stop = true; toast('正在停下，已经发出的几段翻完就停。'); return; }
    if (!ensureReady()) return;
    var docId = R.doc.id;
    var queue = R.doc.paragraphs.filter(needs).map(function (p) { return p.id; });
    if (!queue.length) { toast('这篇已经全部翻译好了。'); return; }
    var job = R.job = { docId: docId, total: queue.length, done: 0, stop: false, failed: null };
    renderCounter();
    var workers = Math.max(1, Math.min(8, (R.cfg && R.cfg.concurrency) || 3));
    function next() {
      if (job.stop || job.failed || !queue.length) return Promise.resolve();
      var pid = queue.shift();
      if (!R.doc || R.doc.id !== docId) { job.stop = true; return Promise.resolve(); }
      return translatePara(pid).then(function () {
        job.done++; renderCounter();
      }, function (e) {
        if (!job.failed) job.failed = e;
      }).then(next);
    }
    var pool = [];
    for (var i = 0; i < workers; i++) pool.push(next());
    Promise.all(pool).then(function () {
      R.job = null;
      if (R.doc && R.doc.id === docId) renderCounter();
      if (job.failed) toast('翻译停下了：' + job.failed.message, { err: true, action: settingsAction(job.failed) });
      else if (job.stop) toast('已停止，译好了 ' + job.done + ' 段。随时可以“继续翻译”。');
      else toast('全文翻译好了，共 ' + job.done + ' 段。');
    });
  }

  // ------------------------------------------------------------------ PDF 模式：左栏原版 PDF，右栏按页放译文
  function isPdf() { return !!(R.doc && R.doc.meta && R.doc.meta.mode === 'pdf'); }
  var PDF = { key: null, doc: null, loading: null, observer: null, hit: {} };

  function pdfjs() {
    var lib = window.pdfjsLib;
    if (!lib) throw new Error('PDF 组件没有加载成功，请刷新页面');
    lib.GlobalWorkerOptions.workerSrc = 'vendor/pdfjs/pdf.worker.min.js';
    return lib;
  }
  function openPdf(key) {
    if (PDF.key === key && PDF.loading) return PDF.loading;
    PDF.key = key;
    PDF.loading = pdfjs().getDocument({ url: '/api/pdf/' + encodeURIComponent(key), standardFontDataUrl: 'vendor/pdfjs/standard_fonts/' })
      .promise.then(function (d) { PDF.doc = d; return d; });
    PDF.loading.catch(function () { PDF.key = null; PDF.loading = null; });
    return PDF.loading;
  }

  function buildPdfDoc(key, meta, replace) {
    var L = window.PWPdfLayout;
    return openPdf(key).then(function (doc) {
      var pages = [], sizes = [], vps = [], i = 0;
      function next() {
        if (i >= doc.numPages) return Promise.resolve();
        var n = ++i;
        if (n % 3 === 1) toast('正在识别版面：第 ' + n + ' / ' + doc.numPages + ' 页…');
        return doc.getPage(n).then(function (pg) {
          var vp = pg.getViewport({ scale: 1 });
          vps.push(vp); sizes.push([Math.round(vp.width * 10) / 10, Math.round(vp.height * 10) / 10]);
          return pg.getTextContent().then(function (tc) {
            var v = pg.view;   // [x0, y0, x1, y1]
            pages.push({ w: v[2] - v[0], h: v[3] - v[1], items: tc.items });
          });
        }).then(next);
      }
      return next().then(function () {
        var res = L.analyze(pages);
        var norm = function (r) {
          var vp = vps[r[0]], q = vp.convertToViewportRectangle([r[1], r[2], r[3], r[4]]);
          var f = function (x) { return Math.round(x * 10000) / 10000; };
          return [r[0], f(Math.min(q[0], q[2]) / vp.width), f(Math.min(q[1], q[3]) / vp.height), f(Math.max(q[0], q[2]) / vp.width), f(Math.max(q[1], q[3]) / vp.height)];
        };
        res.paras.forEach(function (p) {
          p.rects = (p.rects || []).map(norm);
          (p.sents || []).forEach(function (s) { s.r = s.r.map(norm); });
        });
        var note = res.garbled > 5 ? '这份 PDF 有些段落的文字层是乱码（字体没有编码表），这些段落没法翻译，请直接看左侧原文。' : null;
        meta = Object.assign({}, meta || {});
        if (!meta.id && res.title && res.title.length > 8) meta.title = res.title;
        return api('reading/pdf-doc', { method: 'POST', quiet: true,
          body: { key: key, meta: meta, paras: res.paras, pages: doc.numPages, sizes: sizes, note: note, replace: replace || null } });
      });
    });
  }

  function uploadPdf(file) {
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') { toast('请选一个 PDF 文件。', { err: true }); return; }
    toast('正在读入 ' + file.name + '…');
    fetch('/api/pdf/upload?name=' + encodeURIComponent(file.name), { method: 'POST', body: file }).then(function (r) {
      return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || '上传失败'); return d; });
    }).then(function (d) { return buildPdfDoc(d.key, d.meta); }).then(function (doc) {
      R.doc = doc; R.sel = null; R.editing = false; R.pin = null; R.view = 'read'; store.set('rview', 'read');
      store.set('rdoc', String(doc.id));
      indexDoc();
      $('#r-pop').hidden = true;
      return refreshList().then(function () {
        if (location.hash !== '#read') location.hash = '#read';
        render();
        if (R.cfg && R.cfg.ready) toast('识别好了（' + R.order.length + ' 句）。点右上角“翻译全文”开始翻译。');
        else toast('识别好了（' + R.order.length + ' 句）。配置好翻译接口后就能翻译。');
      });
    }).catch(function (e) { toast(e instanceof TypeError ? '连不上本地服务，请确认启动窗口还开着' : e.message, { err: true }); });
  }

  function renderPdfCompare() {
    var m = R.doc.meta, n = m.pages || 1, sizes = m.sizes || [];
    var byPage = [];
    for (var i = 0; i < n; i++) byPage.push([]);
    var lastPage = 0;
    R.doc.paragraphs.forEach(function (p) {
      var pg = p.extra && p.extra.page != null ? p.extra.page : lastPage;
      lastPage = pg;
      (byPage[pg] || byPage[n - 1]).push(p);
    });
    var h = [];
    h.push('<div class="cell left head"><h2>原文 PDF</h2><div class="r-headr">' + toolHtml() + '<div class="r-zoom" role="group" aria-label="缩放">' +
      '<button type="button" data-z="out" title="缩小（Ctrl + 滚轮也可以）" aria-label="缩小">−</button>' +
      '<button type="button" data-z="fit" class="r-zv" title="恢复为适合宽度">' + Math.round(zoom() * 100) + '%</button>' +
      '<button type="button" data-z="in" title="放大（Ctrl + 滚轮也可以）" aria-label="放大">+</button></div></div></div>');
    h.push('<div class="cell right head"><h2>译文 · ' + esc(lang()) + '</h2><div class="r-headr"><span class="legend">' +
      '<span><i class="sw sw-hl"></i>对应</span><span><i class="sw sw-sel"></i>选中</span><span><i class="sw sw-manual"></i>改过</span></span>' +
      '<div class="menu-wrap"><button type="button" class="btn btn-sm r-ty-btn" data-ty="toggle" aria-haspopup="dialog" title="调整译文的字号、字体和间距">Aa 排版</button>' +
      typePanelHtml() + '</div></div></div>');
    // 左右两栏各自滚动：左栏是 PDF 页面，右栏是逐页译文
    var L = [], Rt = [];
    for (var k = 0; k < n; k++) {
      var sz = sizes[k] || sizes[0] || [612, 792];
      L.push('<div class="r-pl" data-page="' + k + '"><div class="r-pagebox" data-page="' + k + '" style="aspect-ratio:' + sz[0] + '/' + sz[1] + '">' +
        '<canvas></canvas><div class="r-boxes"></div><div class="r-tl"></div><span class="r-pno">' + (k + 1) + ' / ' + n + '</span></div></div>');
      Rt.push('<div class="r-pr" data-page="' + k + '"><div class="r-pr-no">第 ' + (k + 1) + ' 页</div>' +
        (byPage[k].length ? byPage[k].map(cellsHtml).join('') : '<p class="muted small r-empty-page">这一页没有需要翻译的正文。</p>') + '</div>');
    }
    h.push('<div class="r-pane left" id="r-lpane">' + L.join('') + '</div>');
    h.push('<div class="r-pane right" id="r-rpane">' + Rt.join('') + '</div>');
    h.push('<div class="cell left foot"></div><div class="cell right foot"></div>');
    var c = $('#r-compare');
    c.classList.toggle('tool-text', tool() === 'text');
    var keep = PDF.shown === R.doc.id && $('#r-lpane') ? { l: $('#r-lpane').scrollTop, r: $('#r-rpane').scrollTop } : null;
    PDF.shown = R.doc.id;
    c.className = 'compare reading pdfmode ' + (R.mode === 'sent' ? 'mode-sent' : 'mode-para');
    c.innerHTML = h.join('');
    c.style.setProperty('--pdf-zoom', zoom());
    applyType();
    sizePanes();
    if (keep) { $('#r-lpane').scrollTop = keep.l; $('#r-rpane').scrollTop = keep.r; }
    buildHitIndex();
    mountCard();
    openPdf(m.pdf).then(function () { observePages(c); }).catch(function (e) { toast('PDF 打不开：' + e.message, { err: true }); });
  }

  // ---- 左栏缩放
  var ZOOMS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
  // 左栏 PDF 的鼠标模式：拖动画面（默认）或选择文字；双击空白处切换
  function tool() { return store.get('rtool') === 'text' ? 'text' : 'pan'; }
  function toolHtml() {
    var t = tool();
    return '<div class="r-tool" role="group" aria-label="鼠标模式" title="双击 PDF 空白处也能切换">' +
      '<button type="button" data-tool="pan" aria-pressed="' + (t === 'pan') + '">拖动</button>' +
      '<button type="button" data-tool="text" aria-pressed="' + (t === 'text') + '">选文字</button></div>';
  }
  function setTool(t, announce) {
    store.set('rtool', t);
    var c = $('#r-compare');
    if (c) c.classList.toggle('tool-text', t === 'text');
    $$('#r-compare [data-tool]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.tool === t)); });
    if (t === 'pan') { var s = window.getSelection(); if (s) s.removeAllRanges(); }
    if (announce) toast(t === 'text' ? '已切到“选文字”：在 PDF 上拖选就能复制。双击空白处切回拖动。' : '已切到“拖动”：按住鼠标拖动画面。双击空白处切回选文字。');
  }
  function zoom() { var z = parseFloat(store.get('rzoom')); return z >= 0.5 && z <= 3 ? z : 1; }
  // 100% = 整页正好放满左栏。超过它页面会超出左栏，先问一下
  function askZoom(target) {
    var head = $('#r-compare .cell.left.head');
    if (!head || $('#r-compare .r-zask')) return;
    var d = document.createElement('div');
    d.className = 'r-zask';
    d.setAttribute('role', 'dialog');
    d.innerHTML = '<p><b>已经是整页宽度了。</b>再放大，页面会超出左栏，需要按住鼠标拖动（或拖底部滚动条）左右移动来看。</p>' +
      '<label class="small"><input type="checkbox" class="r-zask-cb"> 以后不再询问</label>' +
      '<div class="r-zask-act"><button type="button" class="btn btn-sm" data-zask="no">保持整页宽度</button>' +
      '<button type="button" class="btn btn-sm btn-primary" data-zask="yes">继续放大</button></div>';
    head.appendChild(d);
    d.addEventListener('click', function (e) {
      var b = e.target.closest('[data-zask]');
      e.stopPropagation();
      if (!b) return;
      if (b.dataset.zask === 'yes') {
        if (d.querySelector('.r-zask-cb').checked) store.set('rzoom_ok', '1');
        d.remove();
        setZoom(target, true);
        toast('页面超出左栏时，按住鼠标拖动就能左右、上下移动。');
      } else d.remove();
    });
    setTimeout(function () { var y = d.querySelector('[data-zask="yes"]'); if (y) y.focus(); }, 30);
  }
  function setZoom(z, force) {
    z = Math.max(0.5, Math.min(3, Math.round(z * 100) / 100));
    if (z > 1 && zoom() <= 1 && !force && store.get('rzoom_ok') !== '1') {
      if (zoom() < 1) setZoom(1);   // 先放到整页宽度，再问
      askZoom(z);
      return;
    }
    var lp = $('#r-lpane'), c = $('#r-compare');
    if (!lp || z === zoom()) { if (lp) $('#r-compare .r-zv').textContent = Math.round(z * 100) + '%'; return; }
    var fy = (lp.scrollTop + lp.clientHeight / 2) / Math.max(1, lp.scrollHeight);
    var fx = lp.scrollWidth > lp.clientWidth ? (lp.scrollLeft + lp.clientWidth / 2) / lp.scrollWidth : 0.5;
    store.set('rzoom', String(z));
    c.style.setProperty('--pdf-zoom', z);
    $('#r-compare .r-zv').textContent = Math.round(z * 100) + '%';
    lp.scrollTop = fy * lp.scrollHeight - lp.clientHeight / 2;
    lp.scrollLeft = fx * lp.scrollWidth - lp.clientWidth / 2;
    clearTimeout(PDF.zoomT);
    PDF.zoomT = setTimeout(redrawNear, 160);
  }
  function stepZoom(dir) {
    var z = zoom(), i;
    if (dir > 0) { for (i = 0; i < ZOOMS.length && ZOOMS[i] <= z + 0.001; i++); setZoom(ZOOMS[Math.min(i, ZOOMS.length - 1)]); }
    else { for (i = ZOOMS.length - 1; i >= 0 && ZOOMS[i] >= z - 0.001; i--); setZoom(ZOOMS[Math.max(i, 0)]); }
  }
  function redrawNear() {
    var lp = $('#r-lpane');
    var pr = lp && lp.scrollHeight > lp.clientHeight + 1 ? lp.getBoundingClientRect() : { top: 0, bottom: innerHeight };
    $$('#r-compare .r-pagebox').forEach(function (b) {
      var r = b.getBoundingClientRect();
      if (r.bottom > pr.top - 800 && r.top < pr.bottom + 800) drawPage(b);
    });
  }

  // ---- 右栏排版：字号、字体、行距、段距
  var TY_DEF = { size: 16, font: 'serif', lh: 1.9, gap: 4 };
  var TY_FONTS = { serif: ['宋体', 'var(--serif)'], sans: ['黑体', 'var(--sans)'], kai: ['楷体', '"KaiTi", "STKaiti", "Kaiti SC", var(--serif)'], fang: ['仿宋', '"FangSong", "STFangsong", "FangSong_GB2312", var(--serif)'] };
  var TY_LH = [[1.6, '紧凑'], [1.9, '标准'], [2.3, '宽松']];
  var TY_GAP = [[0, '紧'], [4, '标准'], [14, '松'], [26, '很松']];
  function typeCfg() {
    var t = {};
    try { t = JSON.parse(store.get('rtype') || '{}') || {}; } catch (e) { t = {}; }
    return { size: t.size >= 12 && t.size <= 26 ? t.size : TY_DEF.size, font: TY_FONTS[t.font] ? t.font : TY_DEF.font,
      lh: t.lh >= 1.3 && t.lh <= 2.8 ? t.lh : TY_DEF.lh, gap: t.gap >= 0 && t.gap <= 40 ? t.gap : TY_DEF.gap };
  }
  function seg(name, list, cur) {
    return '<div class="r-ty-seg">' + list.map(function (o) {
      return '<button type="button" data-ty-' + name + '="' + o[0] + '" aria-pressed="' + (String(o[0]) === String(cur)) + '">' + o[1] + '</button>';
    }).join('') + '</div>';
  }
  function typePanelHtml() {
    var t = typeCfg();
    return '<div class="menu r-ty" hidden role="dialog" aria-label="译文排版">' +
      '<div class="r-ty-row"><span class="r-ty-l">字号</span><div class="r-ty-size"><button type="button" data-ty="smaller" aria-label="字小一点">A−</button>' +
      '<span class="r-ty-v">' + t.size + '</span><button type="button" data-ty="bigger" aria-label="字大一点">A+</button></div></div>' +
      '<div class="r-ty-row"><span class="r-ty-l">字体</span>' + seg('font', Object.keys(TY_FONTS).map(function (k) { return [k, TY_FONTS[k][0]]; }), t.font) + '</div>' +
      '<div class="r-ty-row"><span class="r-ty-l">行距</span>' + seg('lh', TY_LH, t.lh) + '</div>' +
      '<div class="r-ty-row"><span class="r-ty-l">段距</span>' + seg('gap', TY_GAP, t.gap) + '</div>' +
      '<button type="button" class="link-btn small r-ty-reset" data-ty="reset">恢复默认</button></div>';
  }
  function applyType() {
    var c = $('#r-compare'), t = typeCfg();
    if (!c) return;
    c.style.setProperty('--tr-size', t.size + 'px');
    c.style.setProperty('--tr-font', TY_FONTS[t.font][1]);
    c.style.setProperty('--tr-lh', t.lh);
    c.style.setProperty('--tr-gap', t.gap + 'px');
    var v = $('#r-compare .r-ty-v');
    if (v) v.textContent = t.size;
    $$('#r-compare .r-ty [data-ty-font]').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.tyFont === t.font)); });
    $$('#r-compare .r-ty [data-ty-lh]').forEach(function (b) { b.setAttribute('aria-pressed', String(+b.dataset.tyLh === t.lh)); });
    $$('#r-compare .r-ty [data-ty-gap]').forEach(function (b) { b.setAttribute('aria-pressed', String(+b.dataset.tyGap === t.gap)); });
  }
  function setType(patch) {
    var rp = $('#r-rpane'), anchor = null, off = 0;
    // 记住右栏当前顶部那一段，改完字号后滚回它，不会跳走
    if (rp) {
      var pt = rp.getBoundingClientRect().top;
      anchor = $$('.r-pblock', rp).find(function (b) { return b.getBoundingClientRect().bottom > pt + 40; });
      if (anchor) off = anchor.getBoundingClientRect().top - pt;
    }
    var t = typeCfg();
    if (patch === null) t = Object.assign({}, TY_DEF); else Object.keys(patch).forEach(function (k) { t[k] = patch[k]; });
    store.set('rtype', JSON.stringify(t));
    applyType();
    if (rp && anchor) rp.scrollTop += anchor.getBoundingClientRect().top - rp.getBoundingClientRect().top - off;
  }

  // 两栏的高度：正好放满一屏（页面不用整体滚动）
  function sizePanes() {
    var c = $('#r-compare'), lp = $('#r-lpane');
    if (!c || !lp) return;
    var top = lp.getBoundingClientRect().top + window.scrollY;
    c.style.setProperty('--pane-h', Math.max(420, Math.round(innerHeight - top - 10)) + 'px');
  }
  function observePages(c) {
    if (PDF.observer) PDF.observer.disconnect();
    var lp = $('#r-lpane');
    var scrollable = lp && lp.scrollHeight > lp.clientHeight + 1;
    PDF.observer = new IntersectionObserver(function (ents) {
      ents.forEach(function (en) {
        if (en.isIntersecting) { drawPage(en.target); return; }
        // 离得很远的页面先把画布清掉，省内存；滚回来会重画
        var cv = en.target.querySelector('canvas');
        if (cv && cv.width) { cv.width = 0; cv.height = 0; en.target.dataset.drawn = ''; var tl = en.target.querySelector('.r-tl'); if (tl) tl.innerHTML = ''; }
      });
    }, { root: scrollable ? lp : null, rootMargin: '800px 0px' });
    $$('.r-pagebox', c).forEach(function (b) { PDF.observer.observe(b); });
  }

  var drawQueue = Promise.resolve();
  function drawPage(box) {
    var w = box.clientWidth;
    if (!w || +box.dataset.drawn === w) return;
    box.dataset.drawn = w;
    var no = +box.dataset.page + 1;
    drawQueue = drawQueue.then(function () {
      if (!PDF.doc || !box.isConnected) return;
      return PDF.doc.getPage(no).then(function (pg) {
        var vp1 = pg.getViewport({ scale: 1 });
        var dpr = Math.min(window.devicePixelRatio || 1, 2.5, 3200 / w);   // 放得很大时限制画布尺寸，免得占太多内存
        var vp = pg.getViewport({ scale: w / vp1.width * dpr });
        var cv = box.querySelector('canvas');
        cv.width = Math.floor(vp.width); cv.height = Math.floor(vp.height);
        return pg.render({ canvasContext: cv.getContext('2d'), viewport: vp }).promise.then(function () {
          return pg.getTextContent();
        }).then(function (tc) {
          // 透明文字层：切到“选文字”时可以拖选、复制原文
          var tl = box.querySelector('.r-tl'), scale = w / vp1.width;
          if (!tl || !window.pdfjsLib || !pdfjsLib.renderTextLayer) return;
          tl.innerHTML = '';
          tl.style.setProperty('--scale-factor', scale);
          return pdfjsLib.renderTextLayer({ textContentSource: tc, container: tl, viewport: pg.getViewport({ scale: scale }), textDivs: [] }).promise;
        });
      });
    }).catch(function () { box.dataset.drawn = ''; });
  }
  var pdfResize = null;
  window.addEventListener('resize', function () {
    clearTimeout(pdfResize);
    pdfResize = setTimeout(function () { if (isPdf()) { sizePanes(); redrawNear(); } }, 250);
  });

  function unitRects(u) { return (u && u.anchor) || []; }
  function rectsForKey(key) {
    var m;
    if ((m = /data-uid="(\d+)"/.exec(key))) return unitRects((R.unitIdx[+m[1]] || {}).unit);
    if ((m = /data-pid="(\d+)"/.exec(key))) { var p = paraById(+m[1]); return p ? (p.units.length ? [].concat.apply([], p.units.map(unitRects)) : ((p.extra || {}).rects || [])) : []; }
    if ((m = /data-hid="(\d+)"/.exec(key))) { var hp = paraById(+m[1]); return hp ? ((hp.extra || {}).rects || []) : []; }
    return [];
  }
  function drawBoxes(cls, rects) {
    $$('#r-compare .r-box.' + cls).forEach(function (b) { b.remove(); });
    rects.forEach(function (r) {
      var layer = $('#r-compare .r-pagebox[data-page="' + r[0] + '"] .r-boxes');
      if (!layer) return;
      var d = document.createElement('div');
      d.className = 'r-box ' + cls;
      d.style.left = (r[1] * 100) + '%'; d.style.top = (r[2] * 100) + '%';
      d.style.width = ((r[3] - r[1]) * 100) + '%'; d.style.height = ((r[4] - r[2]) * 100) + '%';
      layer.appendChild(d);
    });
  }
  function drawSel() {
    if (!isPdf()) return;
    var s = R.sel, key = !s ? null : s.kind === 'sent' ? '.sent[data-uid="' + s.id + '"]' : s.kind === 'para' ? '.para[data-pid="' + s.id + '"]' : '[data-hid="' + s.id + '"]';
    drawBoxes('sel', key ? rectsForKey(key) : []);
  }
  function buildHitIndex() {
    PDF.hit = {};
    var add = function (r, it) { (PDF.hit[r[0]] || (PDF.hit[r[0]] = [])).push({ r: r, it: it }); };
    R.doc.paragraphs.forEach(function (p) {
      if (p.heading_ai && !p.units.length) ((p.extra || {}).rects || []).forEach(function (r) { add(r, { kind: 'heading', id: p.id, key: '[data-hid="' + p.id + '"]' }); });
      if (p.kind === 'verbatim') return;
      p.units.forEach(function (u) { unitRects(u).forEach(function (r) { add(r, { kind: 'sent', uid: u.id, pid: p.id }); }); });
    });
  }
  function hitTest(page, fx, fy) {
    var list = PDF.hit[page] || [], pad = 0.002;
    for (var i = 0; i < list.length; i++) {
      var r = list[i].r;
      if (fx >= r[1] - pad && fx <= r[3] + pad && fy >= r[2] - pad && fy <= r[4] + pad) {
        var it = list[i].it;
        if (it.kind === 'heading') return it;
        return { kind: 'sent', uid: it.uid, pid: it.pid, key: R.mode === 'sent' ? '.sent[data-uid="' + it.uid + '"]' : '.para[data-pid="' + it.pid + '"]' };
      }
    }
    return null;
  }

  // ------------------------------------------------------------------ 论文库
  function freshFilter() { return { q: '', status: 'all', grade: 'all', venue: 'all', tag: null, sort: R.lf.sort }; }
  function V(d) {   // 会议 / 期刊状态：wait 还没查；pre 预印本；pub 已发表
    var v = d.lib && d.lib.venue;
    if (!v) return { state: 'wait' };
    if (!v.name) return { state: 'pre', src: v.src };
    return { state: 'pub', name: v.name, type: v.type || 'other', full: v.full, src: v.src, base: v.name.replace(/\s*(?:19|20)\d{2}$/, '') };
  }
  function yearOf(d) {
    var v = V(d), m = v.name && v.name.match(/(?:19|20)\d{2}$/);
    return m ? m[0] : (d.published || '').slice(0, 4);
  }
  function venueHtml(d, big) {
    var v = V(d);
    if (v.state === 'wait') {
      var busy = R.vq && R.vq.cur === d.id;
      return '<span class="venue v-wait" title="还没识别会议 / 期刊">' + (busy ? '<span class="spin" aria-hidden="true"></span>识别中' : '未识别') + '</span>';
    }
    if (v.state === 'pre') return '<span class="venue v-pre" title="' + (d.arxiv ? '没查到正式发表的会议或期刊' : '') + '">预印本</span>';
    var icon = v.type === 'journal'
      ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="M4 4h12a4 4 0 0 1 4 4v12H8a4 4 0 0 1-4-4z"/></svg>'
      : v.type === 'conf' ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" aria-hidden="true"><path d="M12 3 2 8l10 5 10-5z"/><path d="M6 10.5V16c2 2 10 2 12 0v-5.5"/></svg>' : '';
    var src = { arxiv: 'arXiv 元数据', dblp: 'DBLP', s2: 'Semantic Scholar', manual: '手动填写' }[v.src] || '';
    return '<span class="venue v-' + (v.type === 'conf' ? 'conf' : v.type === 'journal' ? 'journal' : 'other') + '" title="' + esc((v.full || v.name) + (src ? '（来源：' + src + '）' : '')) + '">' + icon + '<span class="vn">' + esc(v.name) + '</span></span>';
  }
  function axHtml(d) {
    return d.arxiv ? '<a class="axid" href="https://arxiv.org/abs/' + esc(d.arxiv) + '" target="_blank" rel="noopener" title="在 arXiv 打开"><span class="pre">arXiv</span>' + esc(d.arxiv) + '</a>'
      : '<span class="axid local">本地 PDF</span>';
  }
  function venueKey(d) { var v = V(d); return v.state === 'pub' ? v.type : 'pre'; }

  function libMatch(d, f, skip) {
    var L = d.lib || {};
    if (skip !== 'status' && f.status !== 'all' && L.status !== f.status) return false;
    if (skip !== 'grade' && f.grade !== 'all' && (L.grade || 'none') !== f.grade) return false;
    if (skip !== 'venue' && f.venue !== 'all') {
      if (f.venue.indexOf('name:') === 0) { if (V(d).base !== f.venue.slice(5)) return false; }
      else if (venueKey(d) !== f.venue) return false;
    }
    if (skip !== 'tag' && f.tag && (L.tags || []).indexOf(f.tag) < 0) return false;
    if (f.q) {
      var v = V(d);
      var hay = [d.title, (d.authors || []).join(' '), d.arxiv || '', v.name || '', v.full || '', (L.tags || []).join(' '), L.notes || '', d.published || ''].join(' ').toLowerCase();
      var words = f.q.toLowerCase().split(/\s+/).filter(Boolean);
      for (var i = 0; i < words.length; i++) if (hay.indexOf(words[i].replace(/^#/, '')) < 0) return false;
    }
    return true;
  }
  var GRADE_ORDER = { deep: 0, skim: 1, none: 2, archive: 3 };
  function libSort(list) {
    var by = R.lf.sort, t = function (d) { return (d.lib && d.lib.opened_at) || d.created_at || ''; };
    var prog = function (d) { return d.translatable ? d.translated / d.translatable : 0; };
    return list.slice().sort(function (a, b) {
      if (by === 'added') return (b.created_at || '').localeCompare(a.created_at || '') || b.id - a.id;
      if (by === 'title') return a.title.localeCompare(b.title, 'zh');
      if (by === 'progress') return prog(b) - prog(a) || t(b).localeCompare(t(a));
      if (by === 'year') return (yearOf(b) || '0').localeCompare(yearOf(a) || '0') || t(b).localeCompare(t(a));
      if (by === 'venue') {
        var va = V(a), vb = V(b);
        return (va.state === 'pub' ? 0 : 1) - (vb.state === 'pub' ? 0 : 1) || (va.base || '').localeCompare(vb.base || '') || (yearOf(b) || '').localeCompare(yearOf(a) || '');
      }
      if (by === 'grade') return GRADE_ORDER[(a.lib && a.lib.grade) || 'none'] - GRADE_ORDER[(b.lib && b.lib.grade) || 'none'] || t(b).localeCompare(t(a));
      return t(b).localeCompare(t(a)) || b.id - a.id;
    });
  }
  function count(skip, fn) {
    var f = R.lf;
    return R.docs.filter(function (d) { return libMatch(d, f, skip) && fn(d); }).length;
  }

  function renderStats() {
    var all = R.docs, n = all.length, f = R.lf;
    var cnt = function (fn) { return all.filter(fn).length; };
    var monthAgo = new Date(Date.now() - 30 * 864e5).toISOString();
    var recent = cnt(function (d) { return (d.created_at || '') >= monthAgo; });
    var doneTr = cnt(function (d) { return d.translatable && d.translated >= d.translatable; });
    var bar = function (parts) {
      var tot = parts.reduce(function (s, p) { return s + p[1]; }, 0) || 1;
      return '<div class="lib-bars">' + parts.filter(function (p) { return p[1]; }).map(function (p) {
        return '<i style="width:' + (p[1] * 100 / tot) + '%;background:' + p[2] + '" title="' + p[0] + ' ' + p[1] + '"></i>';
      }).join('') + '</div>';
    };
    var legend = function (parts, key) {
      return '<div class="lib-legend">' + parts.map(function (p) {
        return '<button type="button" data-lf-' + key + '="' + p[3] + '" aria-pressed="' + (f[key] === p[3]) + '"><span class="sw2" style="background:' + p[2] + '"></span>' + p[0] + ' <b>' + p[1] + '</b></button>';
      }).join('') + '</div>';
    };
    var st = [['待读', cnt(function (d) { return d.lib.status === 'todo'; }), '#E9B65C', 'todo'],
      ['在读', cnt(function (d) { return d.lib.status === 'reading'; }), '#2C7A69', 'reading'],
      ['已读', cnt(function (d) { return d.lib.status === 'done'; }), '#CDBFC3', 'done']];
    var gr = GRADES.map(function (g) { return [g[1], cnt(function (d) { return d.lib.grade === g[0]; }), 'var(--g-' + g[0] + ')', g[0]]; })
      .concat([['未分级', cnt(function (d) { return !d.lib.grade; }), 'var(--g-none)', 'none']]);
    var vn = [['会议', cnt(function (d) { return venueKey(d) === 'conf'; }), '#8D74CF', 'conf'],
      ['期刊', cnt(function (d) { return venueKey(d) === 'journal'; }), '#3E9A8E', 'journal'],
      ['其他', cnt(function (d) { return venueKey(d) === 'other'; }), '#C9A27E', 'other'],
      ['预印本', cnt(function (d) { return venueKey(d) === 'pre'; }), '#E4D8DC', 'pre']].filter(function (p) { return p[1] || p[3] === 'pre'; });
    var pub = n - vn.filter(function (p) { return p[3] === 'pre'; })[0][1];
    $('#lib-stats').innerHTML =
      '<div class="lib-stat lib-stat-hero"><h4>论文库</h4><div class="lib-big">' + n + '<small>篇</small></div>' +
        '<div class="lib-hero-sub">近 30 天新加 ' + recent + ' 篇 · 已译完 ' + doneTr + ' 篇</div></div>' +
      '<div class="lib-stat"><h4><span>阅读进度</span><span>已读 ' + (n ? Math.round(st[2][1] * 100 / n) : 0) + '%</span></h4>' + bar(st) + legend(st, 'status') + '</div>' +
      '<div class="lib-stat"><h4><span>分级</span><span>精读 ' + gr[0][1] + ' 篇</span></h4>' + bar(gr) + legend(gr, 'grade') + '</div>' +
      '<div class="lib-stat"><h4><span>发表情况</span><span>已发表 ' + pub + ' / ' + n + '</span></h4>' + bar(vn) + legend(vn, 'venue') + '</div>';
  }

  function renderLib() {
    var f = R.lf;
    renderStats();
    if ($('#lib-q').value !== f.q) $('#lib-q').value = f.q;
    $('#lib-sort').value = f.sort;
    $$('#lib-layout button').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.layout === R.layout)); });
    $('#lib-status').innerHTML = [['all', '全部']].concat(STATUSES).map(function (st) {
      var n = count('status', function (d) { return st[0] === 'all' || d.lib.status === st[0]; });
      return '<button type="button" data-lf-status="' + st[0] + '" aria-pressed="' + (f.status === st[0]) + '">' + st[1] + '<span class="n">' + n + '</span></button>';
    }).join('');
    $('#lib-grades').innerHTML = '<span class="lbl">分级</span>' + [['all', '全部']].concat(GRADES, [['none', '未分级']]).map(function (g) {
      var n = count('grade', function (d) { return g[0] === 'all' || (d.lib.grade || 'none') === g[0]; });
      if (!n && g[0] !== 'all' && f.grade !== g[0]) return '';
      return '<button type="button" class="lib-chip g-' + g[0] + '" data-lf-grade="' + g[0] + '" aria-pressed="' + (f.grade === g[0]) + '">' +
        (g[0] === 'all' ? '' : '<span class="g-dot"></span>') + g[1] + '<span class="n">' + n + '</span></button>';
    }).join('');
    // 会议 / 期刊：先按类型，再列出出现最多的几个名字
    var names = {};
    R.docs.forEach(function (d) { var v = V(d); if (v.base) names[v.base] = (names[v.base] || 0) + 1; });
    var top = Object.keys(names).sort(function (a, b) { return names[b] - names[a] || a.localeCompare(b); }).slice(0, 10);
    var vchips = [['all', '全部'], ['conf', '会议'], ['journal', '期刊'], ['other', '其他'], ['pre', '预印本']].map(function (o) {
      var n = count('venue', function (d) { return o[0] === 'all' || venueKey(d) === o[0]; });
      if (!n && o[0] !== 'all' && f.venue !== o[0]) return '';
      return '<button type="button" class="lib-chip" data-lf-venue="' + o[0] + '" aria-pressed="' + (f.venue === o[0]) + '">' + o[1] + '<span class="n">' + n + '</span></button>';
    }).join('') + top.map(function (nm) {
      return '<button type="button" class="lib-chip" data-lf-venue="name:' + esc(nm) + '" aria-pressed="' + (f.venue === 'name:' + nm) + '">' + esc(nm) + '<span class="n">' + names[nm] + '</span></button>';
    }).join('');
    $('#lib-venues').innerHTML = '<span class="lbl">发表</span>' + vchips;
    var tags = {};
    R.docs.forEach(function (d) { ((d.lib && d.lib.tags) || []).forEach(function (t) { tags[t] = (tags[t] || 0) + 1; }); });
    var tagList = Object.keys(tags).sort(function (a, b) { return tags[b] - tags[a] || a.localeCompare(b, 'zh'); });
    if (f.tag && !tags[f.tag]) f.tag = null;
    $('#lib-tags').innerHTML = tagList.length ? '<span class="lbl">标签</span>' + tagList.map(function (t) {
      return '<button type="button" class="lib-chip" data-lf-tag="' + esc(t) + '" aria-pressed="' + (f.tag === t) + '">#' + esc(t) + '<span class="n">' + tags[t] + '</span></button>';
    }).join('') : '';
    renderVenueNote();

    var list = libSort(R.docs.filter(function (d) { return libMatch(d, f); }));
    var box = $('#lib-list');
    box.classList.toggle('as-list', R.layout === 'list');
    if (!list.length) {
      box.innerHTML = '<div class="lib-none">没有符合条件的论文。<button type="button" class="link-btn" data-lf-clear>清除筛选</button></div>';
      return;
    }
    var h = [], lastG = null;
    var groupOf = function (d) {
      if (f.sort === 'grade') { var g = (d.lib && d.lib.grade) || 'none'; return [g, '<span class="g-dot g-' + g + '"></span>' + (GRADE_NAME[g] || '未分级')]; }
      if (f.sort === 'year') { var y = yearOf(d) || '年份不明'; return [y, esc(y)]; }
      if (f.sort === 'venue') { var v = V(d); return v.base ? [v.base, esc(v.base)] : ['~pre', '预印本 / 未识别']; }
      return null;
    };
    var groupN = {};
    list.forEach(function (d) { var g = groupOf(d); if (g) groupN[g[0]] = (groupN[g[0]] || 0) + 1; });
    if (R.layout === 'list') h.push('<div class="lib-head"><span></span><span>论文</span><span class="c-venue">会议 / 期刊</span><span class="c-ax">arXiv</span><span class="c-year">年份</span><span class="c-grade">分级</span><span class="c-st">状态 · 翻译</span><span></span></div>');
    list.forEach(function (d) {
      var g = groupOf(d);
      if (g && g[0] !== lastG) { h.push('<div class="lib-group">' + g[1] + '<span class="n">' + groupN[g[0]] + ' 篇</span></div>'); lastG = g[0]; }
      h.push(R.layout === 'list' ? libLineHtml(d) : libCardHtml(d));
    });
    box.innerHTML = h.join('');
    queueVenues();
  }

  function renderVenueNote() {
    var el = $('#lib-note'), q = R.vq;
    if (q && q.cur) { el.hidden = false; el.innerHTML = '<span class="spin" aria-hidden="true"></span>正在识别会议 / 期刊：' + q.done + ' / ' + q.total; return; }
    if (R.vfail) { el.hidden = false; el.innerHTML = '<span>会议 / 期刊识别没连上网络（' + esc(R.vfail) + '）。</span><button type="button" class="link-btn" data-lib-vretry>再试一次</button>'; return; }
    el.hidden = true; el.innerHTML = '';
  }

  var MORE_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
  function authorsShort(d, k) {
    var a = d.authors || [];
    return a.slice(0, k).join(', ') + (d.n_authors > k ? ' 等' : '');
  }
  function progHtml(d) {
    var pct = d.translatable ? Math.round(d.translated * 100 / d.translatable) : 0;
    return '<span class="lib-prog" title="已译 ' + d.translated + ' / ' + d.translatable + ' 句"><span class="ring" style="--p:' + pct + '"></span>' +
      (pct >= 100 ? '已译完' : pct ? pct + '%' : '未翻译') + '</span>';
  }
  function libCardHtml(d) {
    var L = d.lib, yr = yearOf(d), au = authorsShort(d, 3);
    return '<article class="lib-card g-' + (L.grade || 'none') + ' st-' + L.status + (R.doc && R.doc.id === d.id ? ' is-current' : '') + '" data-lib-id="' + d.id + '">' +
      '<div class="lib-ctop">' + venueHtml(d) + axHtml(d) + '</div>' +
      '<button type="button" class="lib-title" data-lib-open="' + d.id + '" title="' + esc(d.title) + '">' + esc(d.title) + '</button>' +
      ((au || yr) ? '<div class="lib-au" title="' + esc((d.authors || []).join(', ')) + '">' + (yr ? '<span class="yr">' + yr + '</span>' + (au ? ' · ' : '') : '') + esc(au) + '</div>' : '') +
      (L.tags.length ? '<div class="lib-tags">' + L.tags.map(function (t) { return '<button type="button" class="lib-tag" data-lf-tag="' + esc(t) + '">#' + esc(t) + '</button>'; }).join('') + '</div>' : '') +
      (L.notes ? '<p class="lib-notes">' + esc(L.notes) + '</p>' : d.abstract ? '<p class="lib-abs">' + esc(d.abstract) + '</p>' : '') +
      '<div class="lib-cfoot">' + gradePick(d.id, L.grade, true) + statusPick(d.id, L.status) + '<span class="grow"></span>' + progHtml(d) +
        '<button type="button" class="lib-more" data-lib-edit="' + d.id + '" title="编辑会议期刊、标签、笔记" aria-label="编辑">' + MORE_ICON + '</button></div>' +
    '</article>';
  }
  function libLineHtml(d) {
    var L = d.lib;
    return '<div class="lib-line g-' + (L.grade || 'none') + ' st-' + L.status + '" data-lib-id="' + d.id + '">' +
      '<span class="gbar"></span>' +
      '<div class="cell-main"><button type="button" class="lib-title" data-lib-open="' + d.id + '" title="' + esc(d.title) + '">' + esc(d.title) + '</button>' +
        '<span class="lib-au">' + esc(authorsShort(d, 4)) + (L.tags.length ? ' · ' + L.tags.map(function (t) { return '#' + esc(t); }).join(' ') : '') + '</span></div>' +
      '<span class="c-venue">' + venueHtml(d) + '</span>' +
      '<span class="c-ax">' + axHtml(d) + '</span>' +
      '<span class="c-year yr">' + (yearOf(d) || '—') + '</span>' +
      '<span class="c-grade">' + gradePick(d.id, L.grade, true) + '</span>' +
      '<span class="c-st r-libctl">' + statusPick(d.id, L.status) + '<span class="c-prog">' + progHtml(d) + '</span></span>' +
      '<button type="button" class="lib-more" data-lib-edit="' + d.id + '" title="编辑" aria-label="编辑">' + MORE_ICON + '</button>' +
    '</div>';
  }

  function applyLib(id, l) {
    var d = docInList(id); if (d) d.lib = l;
    if (R.doc && R.doc.id === id) R.doc.lib = l;
  }
  function setLib(id, patch) {
    return api('docs/' + id + '/lib', { method: 'POST', body: patch }).then(function (l) {
      applyLib(id, l);
      if (R.view === 'lib') renderLib(); else if (R.doc) renderHead();
      return l;
    }).catch(function (e) { toast(e.message, { err: true }); });
  }

  // 进论文库时，把还没识别过会议 / 期刊的论文挨个查一遍（arXiv → DBLP → Semantic Scholar）
  function queueVenues(force) {
    if (R.vq || (R.vfail && !force)) return;
    var todo = R.docs.filter(function (d) { return !d.lib.venue; }).map(function (d) { return d.id; });
    if (!todo.length) return;
    R.vfail = null;
    var q = R.vq = { total: todo.length, done: 0, cur: null };
    var next = function () {
      var id = todo.shift();
      if (!id) { R.vq = null; if (R.view === 'lib') renderLib(); return; }
      q.cur = id;
      if (R.view === 'lib') renderLib();
      api('docs/' + id + '/venue', { method: 'POST', body: {}, quiet: true }).then(function (l) {
        applyLib(id, l); q.done++; next();
      }).catch(function (e) {
        R.vq = null; R.vfail = e.message.split('（')[0].slice(0, 60);
        if (R.view === 'lib') renderLib();
      });
    };
    next();
  }

  function openEdit(id) {
    var d = docInList(id); if (!d) return;
    R.editLib = id;
    var v = V(d), f = $('#lib-form');
    $('#lib-form-title').textContent = d.title;
    f.venue.value = v.name || '';
    f.vtype.value = v.type === 'journal' || v.type === 'other' ? v.type : 'conf';
    f.tags.value = d.lib.tags.join(', ');
    f.notes.value = d.lib.notes || '';
    var src = { arxiv: '来自 arXiv 元数据', dblp: '来自 DBLP', s2: '来自 Semantic Scholar', manual: '手动填写' }[v.src];
    $('#lf-vsrc').textContent = v.state === 'wait' ? '还没自动识别过。' : (v.full && v.full !== v.name ? '原始信息：' + v.full + '。' : '') + (src ? src + '。' : '');
    $('#lib-modal').hidden = false;
    setTimeout(function () { f.venue.focus(); }, 20);
  }
  function closeEdit() { $('#lib-modal').hidden = true; R.editLib = null; }

  function openFromLib(id) {
    if (R.doc && R.doc.id === id) { setView('read'); markOpened(R.doc); return; }
    R.view = 'read'; store.set('rview', 'read');
    toast('正在打开…');
    loadDoc(id).then(function () { window.scrollTo(0, 0); }).catch(function (e) { toast(e.message, { err: true }); });
  }

  function bindLib() {
    $('#r-libbtn').addEventListener('click', function () { setView(R.view === 'lib' ? 'read' : 'lib'); });
    $('#r-back').addEventListener('click', function () { setView('read'); });
    var q = $('#lib-q'), qt = null;
    q.addEventListener('input', function () {
      clearTimeout(qt);
      qt = setTimeout(function () { R.lf.q = q.value.trim(); renderLib(); }, 120);
    });
    q.addEventListener('keydown', function (e) { if (e.key === 'Escape' && q.value) { e.stopPropagation(); q.value = ''; R.lf.q = ''; renderLib(); } });
    $('#lib-sort').addEventListener('change', function (e) { R.lf.sort = e.target.value; store.set('lsort', R.lf.sort); renderLib(); });
    $$('#lib-layout button').forEach(function (b) {
      b.addEventListener('click', function () { R.layout = b.dataset.layout; store.set('llayout', R.layout); renderLib(); });
    });

    var view = $('#view-read');
    view.addEventListener('click', function (e) {
      var b;
      if ((b = e.target.closest('[data-lf-status]'))) { var s = b.dataset.lfStatus; R.lf.status = R.lf.status === s && s !== 'all' && b.closest('.lib-legend') ? 'all' : s; renderLib(); }
      else if ((b = e.target.closest('[data-lf-grade]'))) { var g = b.dataset.lfGrade; R.lf.grade = R.lf.grade === g && b.closest('.lib-legend') ? 'all' : g; renderLib(); }
      else if ((b = e.target.closest('[data-lf-venue]'))) { var vv = b.dataset.lfVenue; R.lf.venue = R.lf.venue === vv && vv !== 'all' ? 'all' : vv; renderLib(); }
      else if ((b = e.target.closest('[data-lf-tag]'))) { R.lf.tag = R.lf.tag === b.dataset.lfTag ? null : b.dataset.lfTag; renderLib(); }
      else if ((b = e.target.closest('[data-lib-tagjump]'))) { R.lf = freshFilter(); R.lf.tag = b.dataset.libTagjump; setView('lib'); }
      else if (e.target.closest('[data-lf-clear]')) { R.lf = freshFilter(); renderLib(); }
      else if (e.target.closest('[data-lib-vretry]')) queueVenues(true);
      else if ((b = e.target.closest('[data-lib-grade]'))) {
        var id = +b.dataset.id, d = docInList(id) || R.doc, cur = d && d.lib ? d.lib.grade : null;
        setLib(id, { grade: cur === b.dataset.libGrade ? null : b.dataset.libGrade });
      }
      else if ((b = e.target.closest('[data-lib-open]'))) openFromLib(+b.dataset.libOpen);
      else if ((b = e.target.closest('[data-lib-edit]'))) openEdit(+b.dataset.libEdit);
    });
    view.addEventListener('change', function (e) {
      var s = e.target.closest('[data-lib-status]');
      if (s) setLib(+s.dataset.id, { status: s.value });
    });

    var modal = $('#lib-modal'), form = $('#lib-form');
    modal.addEventListener('click', function (e) { if (e.target === modal || e.target.closest('[data-lib-close]')) closeEdit(); });
    modal.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeEdit(); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); }
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var id = R.editLib, d = docInList(id), v = d ? V(d) : {};
      var body = { tags: form.tags.value, notes: form.notes.value };
      var name = form.venue.value.trim();
      // 会议期刊没动就不改（保留自动识别的来源）
      if (name !== (v.name || '') || (name && form.vtype.value !== v.type) || (!name && v.state === 'wait')) { body.venue = name; body.venue_type = form.vtype.value; }
      setLib(id, body).then(function (l) { if (l) { closeEdit(); toast('已保存。'); } });
    });
    $('#lf-auto').addEventListener('click', function () {
      var id = R.editLib, b = $('#lf-auto');
      b.disabled = true; b.textContent = '识别中…';
      api('docs/' + id + '/lib', { method: 'POST', body: { venue_reset: true }, quiet: true })
        .then(function () { return api('docs/' + id + '/venue', { method: 'POST', body: {}, quiet: true }); })
        .then(function (l) {
          applyLib(id, l);
          if (R.editLib === id) openEdit(id);
          renderLib();
          toast(l.venue && l.venue.name ? '识别到：' + l.venue.name : '没查到正式发表的会议或期刊，记为预印本。');
        }).catch(function (er) { toast(er.message, { err: true }); })
        .then(function () { b.disabled = false; b.textContent = '自动识别'; });
    });
    $('#lf-del').addEventListener('click', function () {
      var d = docInList(R.editLib);
      if (d) { closeEdit(); deleteDoc(d.id, d.title); }
    });
  }

  // ------------------------------------------------------------------ 打开论文
  function fetchPaper(raw, btn) {
    raw = (raw || '').trim();
    if (!raw) { toast('先填一个 arXiv 编号，例如 1706.03762。', { err: true }); return; }
    var old = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '正在获取…'; }
    toast('正在从 arXiv 下载 PDF…');
    api('arxiv/pdf', { method: 'POST', body: { id: raw }, quiet: true }).then(function (d) {
      if (d.doc) { d.doc.existing = true; return d.doc; }
      return buildPdfDoc(d.key, d.meta);
    }).then(function (doc) {
      R.doc = doc; R.sel = null; R.editing = false; R.pin = null; R.view = 'read'; store.set('rview', 'read');
      store.set('rdoc', String(doc.id));
      indexDoc();
      $('#r-pop').hidden = true;
      $$('[data-fetch] input').forEach(function (i) { i.value = ''; });
      return refreshList().then(function () {
        if (location.hash !== '#read') location.hash = '#read';
        render();
        var n = R.order.length;
        if (doc.existing) { toast('这篇之前打开过，直接接着读。'); markOpened(doc); }
        else if (R.cfg && R.cfg.ready) toast('原文已就位（' + n + ' 句）。点右上角“翻译全文”开始翻译。');
        else toast('原文已就位（' + n + ' 句）。配置好翻译接口后就能翻译。', { action: { label: '去设置', fn: function () { location.hash = '#settings'; } } });
      });
    }).catch(function (e) { toast(e.message, { err: true }); })
      .then(function () { if (btn) { btn.disabled = false; btn.textContent = old; } });
  }

  function exportBilingual() {
    if (!R.doc) return;
    var m = R.doc.meta || {}, out = [];
    R.doc.paragraphs.forEach(function (p) {
      var hashes = new Array((p.heading_level || 2) + 1).join('#');
      if (p.heading_ai) {
        out.push(hashes + ' ' + p.heading_ai + (p.heading_trans ? '｜' + p.heading_trans : ''));
      }
      if (!p.units.length) return;
      if (p.kind === 'verbatim') { out.push(p.units.map(function (u) { return u.ai; }).join('\n')); return; }
      if (p.kind === 'figure' && p.extra && p.extra.imgs) p.extra.imgs.forEach(function (s) { out.push('![](' + s + ')'); });
      out.push(PW.joinSentences(p.units.map(function (u) { return u.ai; })));
      var tr = joinTrans(p.units.map(function (u) { return u.trans; }));
      if (tr) out.push('> ' + tr);
    });
    var text = (m.url ? '<!-- ' + m.url + ' -->\n\n' : '') + out.join('\n\n') + '\n';
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    a.download = (R.doc.title || 'paper').replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 80) + ' · 中英对照.md';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    toast('已开始下载中英对照稿。');
  }

  function clearAll() {
    if (!R.doc || !window.confirm('清空《' + R.doc.title + '》的全部译文并重新翻译？你手动改过的译文也会被覆盖。')) return;
    if (!ensureReady()) return;
    var docId = R.doc.id, ps = R.doc.paragraphs.filter(function (p) { return p.kind !== 'verbatim' && (p.units.length || p.heading_ai); });
    var reqs = [];
    ps.forEach(function (p) {
      p.units.forEach(function (u) { if (u.trans != null) reqs.push({ unit_id: u.id, text: '' }); });
      if (p.heading_trans) reqs.push({ heading: p.id, text: '' });
    });
    var chain = Promise.resolve();
    reqs.forEach(function (b) { chain = chain.then(function () { return api('docs/' + docId + '/trans', { method: 'POST', body: b, quiet: true }); }); });
    toast('正在清空译文…');
    chain.then(function () { return loadDoc(docId); }).then(translateAll).catch(function (e) { toast(e.message, { err: true }); });
  }

  function refetch() {
    if (!R.doc) return;
    var old = R.doc.id, m = R.doc.meta || {};
    toast('正在重新识别原文，已有的译文会按句保留…');
    var run = m.mode === 'pdf'
      ? buildPdfDoc(m.pdf, { id: m.id, url: m.url, authors: m.authors, published: m.published, abstract: m.abstract, title: R.doc.title, source_name: m.id ? 'arXiv:' + m.id : null }, old)
      : (m.id ? api('arxiv/pdf', { method: 'POST', body: { id: m.id, refetch: true }, quiet: true }).then(function (d) { return buildPdfDoc(d.key, d.meta, old); })
        : Promise.reject(new Error('这篇没有 arXiv 编号，没法重新获取')));
    run.then(function (doc) {
      R.doc = doc; R.sel = null; R.editing = false; R.pin = null; R.view = 'read'; store.set('rview', 'read');
      store.set('rdoc', String(doc.id));
      indexDoc();
      return refreshList().then(function () {
        render();
        var left = R.doc.paragraphs.filter(needs).length;
        toast('原文已更新' + (left ? '，还有 ' + left + ' 段没译，点“继续翻译”。' : '。'));
      });
    }).catch(function (e) { toast(e.message, { err: true }); });
  }

  function deleteDoc(id, title) {
    if (id == null) { if (!R.doc) return; id = R.doc.id; title = R.doc.title; }
    if (!window.confirm('从论文库删除《' + title + '》？译文、分级和笔记会一起删掉。')) return;
    var cur = R.doc && R.doc.id === id;
    api('docs/' + id, { method: 'DELETE' }).then(function () {
      if (cur) { R.doc = null; R.sel = null; }
      return refreshList().then(function () {
        if (R.view === 'lib' && R.docs.length) { render(); return; }
        if (!cur) { render(); return; }
        if (R.docs.length) return loadDoc(R.docs[0].id);
        indexDoc(); render();
      });
    }).then(function () { toast('已删除。'); }).catch(function (e) { toast(e.message, { err: true }); });
  }

  // ------------------------------------------------------------------ 设置页：翻译接口
  function renderSettings() {
    loadCfg().then(function (c) {
      if (!c) return;
      $('#tr-provider').value = c.provider;
      $('#tr-base').value = c.base_url || '';
      $('#tr-model').value = c.model || '';
      $('#tr-key').value = '';
      $('#tr-key').placeholder = c.has_key ? '已保存 ' + c.key_hint + '（留空不改）' : 'sk-…（本机模型可不填）';
      $('#tr-dkey').value = '';
      $('#tr-dkey').placeholder = c.has_deepl_key ? '已保存 ' + c.deepl_key_hint + '（留空不改）' : '';
      $('#tr-lang').innerHTML = c.langs.map(function (l) { return '<option value="' + l.code + '"' + (l.code === c.target_lang ? ' selected' : '') + '>' + esc(l.name) + '</option>'; }).join('');
      $('#tr-conc').value = c.concurrency || 3;
      $('#tr-gloss').value = c.glossary || '';
      $('#tr-proxy').value = c.proxy || '';
      $('#tr-proxy-now').textContent = '现在实际用的：' + (c.proxy_now || '');
      var preset = '';
      Object.keys(PRESETS).forEach(function (k) { if (PRESETS[k][0] === c.base_url) preset = k; });
      $('#tr-preset').value = preset;
      $('#tr-result').hidden = true;
      syncProvider();
      setState(c);
    });
  }
  function setState(c) {
    var s = $('#tr-state');
    s.textContent = c.ready ? '已配置' : '未配置';
    s.className = 'tag ' + (c.ready ? 'k-ok' : 'k-restore');
  }
  function syncProvider() {
    var v = $('#tr-provider').value;
    $$('#tr-form .tr-group').forEach(function (g) { g.hidden = g.dataset.for !== v; });
    $('#tr-gloss').disabled = v !== 'openai' && v !== 'chatgpt';
    if (v === 'chatgpt') cgRefresh();
  }

  // ChatGPT 订阅：登录状态、模型列表
  var CG = { models: null, poll: null };
  function cgRefresh(loadModels) {
    return api('chatgpt/status', { quiet: true }).then(function (st) {
      var el = $('#cg-status');
      if (st.pending) el.innerHTML = '<span class="spin" aria-hidden="true"></span> 等你在浏览器里完成登录…（登录页没弹出来的话，再点一次“登录”）';
      else if (st.signed_in) el.innerHTML = '<span class="cg-dot ok"></span>已登录' + (st.email ? '：<b>' + esc(st.email) + '</b>' : '') +
        (st.plan_usage ? '' : '<br><span class="bad-t">这次授权没有包含“使用订阅额度”的权限，请退出后重新登录并同意授权。</span>') +
        (st.usage_blocked ? '<br><span class="bad-t">订阅额度暂时用完了，可以在 ChatGPT 的“设置 → Usage”里查看。</span>' : '');
      else el.innerHTML = '<span class="cg-dot"></span>还没登录' + (st.error ? '<br><span class="bad-t">' + esc(st.error) + '</span>' : '');
      $('#cg-login').textContent = st.signed_in ? '重新登录' : '用 ChatGPT 账号登录';
      $('#cg-login').classList.toggle('btn-primary', !st.signed_in);
      $('#cg-logout').hidden = !st.signed_in;
      if (st.signed_in && st.plan_usage && (loadModels || !CG.models)) cgModels();
      if (!st.signed_in) { CG.models = null; $('#cg-model').innerHTML = '<option value="">登录后可选</option>'; }
      return st;
    }).catch(function (e) { $('#cg-status').textContent = e.message; });
  }
  function cgModels() {
    var sel = $('#cg-model');
    CG.models = CG.models || [];
    sel.innerHTML = '<option value="">正在读取可用模型…</option>';
    return api('chatgpt/models', { quiet: true }).then(function (d) {
      CG.models = d.models || [];
      var want = (R.cfg && R.cfg.chatgpt_model) || '';
      if (!CG.models.length) { sel.innerHTML = '<option value="">这个账号没有可用的模型</option>'; return; }
      if (!CG.models.some(function (m) { return m.slug === want; })) want = CG.models[0].slug;
      sel.innerHTML = CG.models.map(function (m) { return '<option value="' + esc(m.slug) + '"' + (m.slug === want ? ' selected' : '') + '>' + esc(m.name) + '</option>'; }).join('');
    }).catch(function (e) { CG.models = null; sel.innerHTML = '<option value="">读不到模型列表</option>'; toast(e.message, { err: true }); });
  }
  function cgLogin() {
    var w = window.open('about:blank', '_blank');   // 先开窗口，避免被浏览器当成弹窗拦掉
    api('chatgpt/login', { method: 'POST', quiet: true }).then(function (d) {
      if (w && !w.closed) w.location.href = d.url; else location.href = d.url;
      cgRefresh();
      clearInterval(CG.poll);
      var n = 0;
      CG.poll = setInterval(function () {
        if (++n > 300) { clearInterval(CG.poll); return; }
        cgRefresh().then(function (st) {
          if (!st || st.pending) return;
          clearInterval(CG.poll);
          if (!st.signed_in) return;
          // 登录好了：读模型列表，并把“ChatGPT 订阅”存成当前翻译接口
          $('#tr-provider').value = 'chatgpt';
          cgModels().then(function () {
            return api('translate/config', { method: 'POST', body: formBody() });
          }).then(function (c2) {
            R.cfg = c2; setState(c2);
            toast('ChatGPT 登录好了，翻译会用你的订阅额度。可以点“测试翻译”试一下。');
          }).catch(function (e) { toast(e.message, { err: true }); });
        });
      }, 2000);
    }).catch(function (e) { if (w) w.close(); toast(e.message, { err: true }); });
  }
  function formBody() {
    return {
      provider: $('#tr-provider').value, base_url: $('#tr-base').value.trim(), model: $('#tr-model').value.trim(),
      api_key: $('#tr-key').value.trim(), deepl_key: $('#tr-dkey').value.trim(), target_lang: $('#tr-lang').value,
      glossary: $('#tr-gloss').value, concurrency: +$('#tr-conc').value || 3, proxy: $('#tr-proxy').value.trim(),
      chatgpt_model: $('#cg-model').value
    };
  }

  // ------------------------------------------------------------------ 事件
  function bind() {
    $$('#r-seg button').forEach(function (b) {
      b.addEventListener('click', function () {
        if (R.mode === b.dataset.rmode) return;
        var prev = R.sel;
        R.mode = b.dataset.rmode; store.set('rmode', R.mode); R.pin = null;
        if (prev && R.doc) {
          if (R.mode === 'para' && prev.kind === 'sent') R.sel = { kind: 'para', id: R.unitIdx[prev.id].para.id };
          else if (R.mode === 'sent' && prev.kind === 'para') { var p = paraById(prev.id); R.sel = p && p.units.length ? { kind: 'sent', id: p.units[0].id } : null; }
        }
        R.editing = false;
        renderChrome();
        if (R.doc) renderCompare();
      });
    });

    var c = $('#r-compare');
    // 悬停：左右两栏对应的句子（段）一起亮
    var hlKey = null;
    function hlTarget(t) {
      if (!t || !t.closest || t.closest('.editor')) return null;
      var h = t.closest('[data-hid]');
      if (h) return '[data-hid="' + h.dataset.hid + '"]';
      if (R.mode === 'sent') { var s = t.closest('.sent[data-uid]'); if (s && !s.closest('.verbatim')) return '.sent[data-uid="' + s.dataset.uid + '"]'; }
      else { var p = t.closest('.para[data-pid]'); if (p && !p.classList.contains('verbatim')) return '.para[data-pid="' + p.dataset.pid + '"]'; }
      return null;
    }
    function setHl(key) {
      if (key === hlKey) return;
      $$('.hl', c).forEach(function (el) { el.classList.remove('hl'); });
      hlKey = key;
      if (key) $$(key, c).forEach(function (el) { el.classList.add('hl'); });
      if (isPdf()) drawBoxes('hl', key ? rectsForKey(key) : []);
    }
    R.setHl = setHl;
    // PDF 页面上：鼠标指到哪句，就亮哪句；单击固定对齐高亮
    var pdfHit = function (e) {
      var box = e.target.closest && e.target.closest('.r-pagebox');
      if (!box || !isPdf()) return null;
      var rc = box.getBoundingClientRect();
      return hitTest(+box.dataset.page, (e.clientX - rc.left) / rc.width, (e.clientY - rc.top) / rc.height);
    };
    // 页面比左栏宽时：按住鼠标拖动来左右（和上下）移动
    var pan = null;
    c.addEventListener('mousedown', function (e) {
      var lp = e.button === 0 && isPdf() && tool() === 'pan' && e.target.closest('.r-pane.left');
      if (!lp || (lp.scrollWidth <= lp.clientWidth + 1 && lp.scrollHeight <= lp.clientHeight + 1)) return;
      if (e.target.closest('button, a, input, select, .r-zask')) return;
      e.preventDefault();   // 拖动模式下不选中文字
      pan = { lp: lp, x: e.clientX, y: e.clientY, sl: lp.scrollLeft, st: lp.scrollTop, moved: false };
    });
    window.addEventListener('mousemove', function (e) {
      if (!pan) return;
      var dx = e.clientX - pan.x, dy = e.clientY - pan.y;
      if (!pan.moved && Math.abs(dx) + Math.abs(dy) < 5) return;
      if (!pan.moved) { pan.moved = true; pan.lp.classList.add('panning'); }
      e.preventDefault();
      pan.lp.scrollLeft = pan.sl - dx;
      pan.lp.scrollTop = pan.st - dy;
    });
    window.addEventListener('mouseup', function () {
      if (!pan) return;
      if (pan.moved) { PDF.panned = true; setTimeout(function () { PDF.panned = false; }, 0); }
      pan.lp.classList.remove('panning');
      pan = null;
    });
    c.addEventListener('mousemove', function (e) {
      if (!isPdf() || !e.target.closest('.r-pagebox') || (pan && pan.moved)) return;
      var h = pdfHit(e);
      setHl(h ? h.key : null);
      var lp = $('#r-lpane');
      e.target.closest('.r-pagebox').style.cursor = h ? 'pointer' : tool() === 'text' ? 'text' : (lp && lp.scrollWidth > lp.clientWidth + 1 ? 'grab' : '');
    });
    c.addEventListener('click', function (e) {
      if (!isPdf() || !e.target.closest('.r-pagebox') || PDF.panned) return;
      var ws = window.getSelection();
      if (ws && !ws.isCollapsed && String(ws).trim()) return;   // 刚拖选了文字，不算单击
      var h = pdfHit(e);
      if (h) setPin(h.key, 'pdf');
    });
    c.addEventListener('click', function (e) {
      var b = e.target.closest('[data-tool]');
      if (b) setTool(b.dataset.tool, false);
    });
    // 双击 PDF 空白处：在“拖动”和“选文字”之间切换（双击句子、文字不切换）
    c.addEventListener('dblclick', function (e) {
      if (!isPdf() || !e.target.closest('.r-pane.left')) return;
      if (e.target.closest('.r-pagebox') && pdfHit(e)) return;
      if (e.target.closest('.r-tl span')) return;
      var s = window.getSelection(); if (s) s.removeAllRanges();
      setTool(tool() === 'pan' ? 'text' : 'pan', true);
    });
    c.addEventListener('mouseover', function (e) { if (!e.target.closest('.r-pagebox')) setHl(hlTarget(e.target)); });
    c.addEventListener('mouseleave', function () { setHl(null); });
    c.addEventListener('focusin', function (e) { setHl(hlTarget(e.target)); });

    c.addEventListener('click', function (e) {
      var z = e.target.closest('[data-zoom]');
      if (z) { e.stopPropagation(); openZoom(+z.dataset.zoom); }
    }, true);
    var pick = function (t) {
      if (t.closest('.editor') || t.closest('a') || t.closest('.r-figrow')) return;
      var h = t.closest('[data-hid]');
      if (h) { var hid = +h.dataset.hid; if (!(R.sel && R.sel.kind === 'heading' && R.sel.id === hid)) select('heading', hid); return; }
      if (R.mode === 'sent') {
        var s = t.closest('.sent[data-uid]');
        if (!s || s.closest('.verbatim')) return;
        var id = +s.dataset.uid;
        if (!(R.sel && R.sel.kind === 'sent' && R.sel.id === id)) select('sent', id);
      } else {
        var p = t.closest('.para[data-pid]');
        if (!p || p.classList.contains('verbatim')) return;
        var pid = +p.dataset.pid;
        if (!(R.sel && R.sel.kind === 'para' && R.sel.id === pid)) select('para', pid);
      }
    };
    // 左栏缩放、右栏排版
    c.addEventListener('click', function (e) {
      var z = e.target.closest('[data-z]');
      if (z) { e.stopPropagation(); if (z.dataset.z === 'in') stepZoom(1); else if (z.dataset.z === 'out') stepZoom(-1); else setZoom(1); return; }
      var t = e.target.closest('[data-ty], [data-ty-font], [data-ty-lh], [data-ty-gap]');
      if (!t) {
        var open = $('#r-compare .r-ty:not([hidden])');
        if (open && !e.target.closest('.r-ty')) open.hidden = true;
        var ask = $('#r-compare .r-zask');
        if (ask && !e.target.closest('.r-zask')) ask.remove();
        return;
      }
      e.stopPropagation();
      var cur = typeCfg();
      if (t.dataset.ty === 'toggle') { var pnl = t.parentNode.querySelector('.r-ty'); pnl.hidden = !pnl.hidden; }
      else if (t.dataset.ty === 'bigger') setType({ size: Math.min(26, cur.size + 1) });
      else if (t.dataset.ty === 'smaller') setType({ size: Math.max(12, cur.size - 1) });
      else if (t.dataset.ty === 'reset') setType(null);
      else if (t.dataset.tyFont) setType({ font: t.dataset.tyFont });
      else if (t.dataset.tyLh) setType({ lh: +t.dataset.tyLh });
      else if (t.dataset.tyGap != null) setType({ gap: +t.dataset.tyGap });
    }, true);
    document.addEventListener('click', function (e) {
      var open = $('#r-compare .r-ty:not([hidden])');
      if (open && !e.target.closest('.r-ty') && !e.target.closest('[data-ty="toggle"]')) open.hidden = true;
    });
    c.addEventListener('wheel', function (e) {
      if (!(e.ctrlKey || e.metaKey) || !isPdf() || !e.target.closest('.r-pane.left')) return;
      e.preventDefault();
      if ($('#r-compare .r-zask')) return;
      var nz = zoom() * (e.deltaY < 0 ? 1.1 : 1 / 1.1);
      if (zoom() < 1 && nz > 1) nz = 1;     // 先停在整页宽度
      setZoom(nz);
    }, { passive: false });

    // 单击 = 两栏对齐高亮；双击 = 打开卡片（重新翻译、修改、复制）
    c.addEventListener('click', function (e) {
      if (e.target.closest('.r-pagebox') || e.target.closest('.editor') || e.target.closest('a') || e.target.closest('.r-figrow')) return;
      if (window.getSelection && String(window.getSelection())) return;
      var key = hlTarget(e.target);
      if (key) setPin(key, e.target.closest('.left') ? 'left' : 'right');
    });
    c.addEventListener('dblclick', function (e) {
      if (e.target.closest('.r-pagebox') || e.target.closest('.editor') || !hlTarget(e.target)) return;
      var ws = window.getSelection && window.getSelection();
      if (ws) ws.empty ? ws.empty() : ws.removeAllRanges();
      R.pin = hlTarget(e.target);
      if (!R.sel) R.returnY = { w: window.scrollY, r: $('#r-rpane') ? $('#r-rpane').scrollTop : null };
      pick(e.target);
    });
    c.addEventListener('keydown', function (e) {
      if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('.editor') && e.target.matches('.sent, .para, [data-hid]')) { e.preventDefault(); pick(e.target); }
    });
    document.addEventListener('keydown', function (e) {
      if (location.hash !== '#read') return;
      var inField = /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '');
      if (e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); step(e.key === 'ArrowDown' ? 1 : -1); }
      else if (e.key === 'Escape' && !$('#r-pop').hidden) $('#r-pop').hidden = true;
      else if (e.key === 'Escape' && R.sel && !inField) closeCard();
    });

    $('#r-translate').addEventListener('click', translateAll);
    bindLib();
    $('#r-select').addEventListener('change', function (e) { loadDoc(+e.target.value).catch(function (er) { toast(er.message, { err: true }); }); });

    var pop = $('#r-pop'), ob = $('#r-open');
    ob.addEventListener('click', function (e) {
      e.stopPropagation(); pop.hidden = !pop.hidden; ob.setAttribute('aria-expanded', String(!pop.hidden));
      if (!pop.hidden) setTimeout(function () { $('#r-id').focus(); }, 20);
    });
    document.addEventListener('click', function (e) { if (!pop.hidden && !e.target.closest('#r-pop') && !e.target.closest('#r-open')) pop.hidden = true; });
    pop.addEventListener('click', function (e) {
      var a = e.target.closest('[data-r]');
      if (!a) return;
      pop.hidden = true;
      if (a.dataset.r === 'export') exportBilingual();
      else if (a.dataset.r === 'refetch') refetch();
      else if (a.dataset.r === 'upload') $('#r-file').click();
      else if (a.dataset.r === 'retranslate') clearAll();
      else if (a.dataset.r === 'delete') deleteDoc();
    });
    $$('[data-upload]').forEach(function (b) { b.addEventListener('click', function () { $('#r-file').click(); }); });
    $('#r-file').addEventListener('change', function (e) {
      var f = e.target.files[0]; e.target.value = '';
      if (f) uploadPdf(f);
    });
    $$('[data-fetch]').forEach(function (f) {
      f.addEventListener('submit', function (e) { e.preventDefault(); fetchPaper(f.querySelector('input').value, f.querySelector('button')); });
    });

    // 设置
    $('#tr-provider').addEventListener('change', syncProvider);
    $('#cg-login').addEventListener('click', cgLogin);
    $('#cg-logout').addEventListener('click', function () {
      api('chatgpt/logout', { method: 'POST' }).then(function () { return cgRefresh(); }).then(function () { return loadCfg(); })
        .then(function (c) { if (c) setState(c); toast('已退出 ChatGPT 登录。'); });
    });
    $('#tr-preset').addEventListener('change', function (e) {
      var p = PRESETS[e.target.value];
      if (p) { $('#tr-base').value = p[0]; $('#tr-model').value = p[1]; }
    });
    $('#tr-form').addEventListener('submit', function (e) {
      e.preventDefault();
      api('translate/config', { method: 'POST', body: formBody() }).then(function (c2) {
        R.cfg = c2; setState(c2);
        $('#tr-proxy-now').textContent = '现在实际用的：' + (c2.proxy_now || '');
        $('#tr-key').value = ''; $('#tr-dkey').value = '';
        $('#tr-key').placeholder = c2.has_key ? '已保存 ' + c2.key_hint + '（留空不改）' : 'sk-…（本机模型可不填）';
        $('#tr-dkey').placeholder = c2.has_deepl_key ? '已保存 ' + c2.deepl_key_hint + '（留空不改）' : '';
        toast(c2.ready ? '翻译接口已保存。可以点“测试翻译”试一下。' : c2.provider === 'chatgpt' ? '已保存，但还没登录 ChatGPT 或没选模型。' : '已保存，但还缺必要的信息（Key、地址或模型）。');
      }).catch(function (er) { toast(er.message, { err: true }); });
    });
    $('#tr-test').addEventListener('click', function () {
      var b = $('#tr-test'), out = $('#tr-result');
      b.disabled = true; b.textContent = '测试中…';
      out.hidden = false; out.className = 'tr-result small'; out.textContent = '正在请求翻译接口…';
      api('translate/test', { method: 'POST', body: formBody(), quiet: true }).then(function (d) {
        out.className = 'tr-result small ok';
        out.innerHTML = '<b>能用。</b>' + PW.renderInline(d.result) + '<br><span class="muted">网络：' + esc(d.proxy || '') + '</span>';
      }).catch(function (er) {
        out.className = 'tr-result small bad'; out.textContent = er.message;
      }).then(function () { b.disabled = false; b.textContent = '测试翻译'; });
    });
  }

  // ------------------------------------------------------------------ 视图
  function onView(v) {
    if (v === 'settings') { renderSettings(); return; }
    if (v !== 'read') return;
    loadCfg().then(function () {
      if (R.shown) { render(); return; }
      R.shown = true;
      return refreshList().then(function () {
        var want = +store.get('rdoc');
        var id = R.docs.some(function (d) { return d.id === want; }) ? want : (R.docs[0] && R.docs[0].id);
        if (id) return loadDoc(id, R.view === 'lib');
        render();
      });
    }).catch(function (e) { toast(e.message, { err: true }); });
  }

  bind();
  window.PWRead = { onView: onView };
})();
