/* 论文手搓工作台 · 前端（无框架，无构建） */
(function () {
  'use strict';

  // ------------------------------------------------------------------ 状态
  var S = {
    docs: [],
    doc: null,          // 当前初稿：{id, title, paragraphs:[{id, heading, heading_level, kind, units:[{id, ai, cur}]}], stats}
    mode: 'sent',       // sent | para
    sel: null,          // {kind:'sent'|'para', id}
    open: false,        // 改写框是否展开
    drafts: {},         // 'sent:12' -> 未写入的文字
    view: 'work',
    unitIdx: {},        // unit id -> {unit, para, no}
    paraNo: {},         // para id -> 第几段（只数有正文的段）
    order: [],          // 全文句子 id 顺序
    paraOrder: [],      // 有正文的段 id 顺序
    busy: 0
  };

  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var store = {
    get: function (k) { try { return localStorage.getItem('pw.' + k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem('pw.' + k, v); } catch (e) { /* 忽略 */ } }
  };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  var CJK = /[　-〿一-鿿＀-￯]/;
  function joinSentences(list) {
    var out = '';
    list.forEach(function (s) {
      if (!s) return;
      if (out && !(CJK.test(out.charAt(out.length - 1)) || CJK.test(s.charAt(0)))) out += ' ';
      out += s;
    });
    return out;
  }

  // ------------------------------------------------------------------ 公式与行内格式
  // $…$ / \(…\) 行内公式，$$…$$ / \[…\] 独立公式，**加粗**、*斜体*、`代码`。加粗状态在同一段的句子之间延续。
  var INLINE = /\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|(?<!\\)\$([^$\n]+?)(?<!\\)\$|\*\*|`([^`]+)`/g;
  function tex(src, display) {
    if (!window.katex) return esc(display ? '$$' + src + '$$' : '$' + src + '$');
    try { return window.katex.renderToString(src, { displayMode: display, throwOnError: false, strict: 'ignore', output: 'html' }); }
    catch (e) { return esc(src); }
  }
  function plain(t) { return esc(t).replace(/(^|[^*\w])\*(?![\s*])([^*\n]+?)\*(?!\w)/g, '$1<em>$2</em>'); }
  function renderInline(text, st) {
    st = st || { bold: false };
    var out = st.bold ? '<strong>' : '', last = 0, m;
    INLINE.lastIndex = 0;
    while ((m = INLINE.exec(text))) {
      out += plain(text.slice(last, m.index));
      if (m[0] === '**') { st.bold = !st.bold; out += st.bold ? '<strong>' : '</strong>'; }
      else if (m[5] !== undefined) out += '<code>' + esc(m[5]) + '</code>';
      else if (m[1] !== undefined) out += tex(m[1], true);
      else if (m[2] !== undefined) out += tex(m[2], true);
      else if (m[3] !== undefined) out += tex(m[3], false);
      else out += tex(m[4], false);
      last = INLINE.lastIndex;
    }
    out += plain(text.slice(last));
    if (st.bold) out += '</strong>';
    return out;
  }
  function blockKind(t) { return /^\s*(```|~~~)/.test(t || '') ? 'code' : 'math'; }
  function renderBlock(t) {
    t = (t || '').trim();
    if (blockKind(t) === 'code') return '<code>' + esc(t.replace(/^(```|~~~)[^\n]*\n?/, '').replace(/\n?(```|~~~)\s*$/, '')) + '</code>';
    var inner = t.replace(/^\$\$|^\\\[/, '').replace(/\$\$$|\\\]$/, '');
    return tex(inner.trim(), true);
  }
  function hasMarkup(t) { return /\$|\\\(|\\\[|\*\*|`/.test(t || ''); }

  // ------------------------------------------------------------------ 接口
  function api(path, opts) {
    opts = opts || {};
    var init = { method: opts.method || 'GET', headers: {} };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    var saving = init.method !== 'GET' && !opts.quiet;
    if (saving) setSaving(1);
    return fetch('/api/' + path, init).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) throw new Error(data.error || ('请求失败（' + r.status + '）'));
        return data;
      });
    }).then(function (d) { if (saving) setSaving(-1); return d; }, function (e) {
      if (saving) setSaving(-1, true);
      if (e instanceof TypeError) e = new Error('连不上本地服务，请确认启动窗口还开着');
      throw e;
    });
  }

  function setSaving(delta, failed) {
    S.busy = Math.max(0, S.busy + delta);
    var chip = $('#save-chip');
    if (failed) { chip.className = 'chip chip-busy'; chip.innerHTML = '<span class="dot"></span>保存失败'; return; }
    if (S.busy) { chip.className = 'chip chip-busy'; chip.innerHTML = '<span class="dot"></span>正在保存…'; }
    else { chip.className = 'chip chip-green'; chip.innerHTML = '<span class="dot"></span>已存到本机'; }
  }

  // ------------------------------------------------------------------ 提示
  var toastTimer = null;
  // 给论文阅读模式（read.js）共用的工具
  window.PW = { esc: esc, renderInline: renderInline, renderBlock: renderBlock, blockKind: blockKind, api: api,
    toast: toast, store: store, joinSentences: joinSentences, diffHtml: diffHtml };
  function toast(msg, opt) {
    opt = opt || {};
    var el = $('#toast');
    el.className = 'toast' + (opt.err ? ' err' : '');
    el.innerHTML = '<span>' + esc(msg) + '</span>';
    if (opt.action) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 't-act'; b.textContent = opt.action.label;
      b.addEventListener('click', function () { el.hidden = true; opt.action.fn(); });
      el.appendChild(b);
    }
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, opt.err ? 6000 : 4200);
  }

  // ------------------------------------------------------------------ 文档索引
  function indexDoc() {
    S.unitIdx = {}; S.paraNo = {}; S.order = []; S.paraOrder = [];
    if (!S.doc) return;
    var no = 0, pno = 0;
    S.doc.paragraphs.forEach(function (p) {
      if (p.units.length) { pno++; S.paraNo[p.id] = pno; S.paraOrder.push(p.id); }
      p.units.forEach(function (u) { no++; S.unitIdx[u.id] = { unit: u, para: p, no: no }; S.order.push(u.id); });
    });
  }
  function paraById(id) {
    for (var i = 0; i < S.doc.paragraphs.length; i++) if (S.doc.paragraphs[i].id === id) return S.doc.paragraphs[i];
    return null;
  }
  function replaceParagraph(np) {
    var ps = S.doc.paragraphs;
    for (var i = 0; i < ps.length; i++) if (ps[i].id === np.id) { ps[i] = np; break; }
    indexDoc();
  }
  function keyOf(sel) { return sel.kind + ':' + sel.id; }
  function selPara(sel) { return sel.kind === 'sent' ? (S.unitIdx[sel.id] || {}).para : paraById(sel.id); }
  function textOf(sel, field) {
    if (sel.kind === 'sent') { var e = S.unitIdx[sel.id]; return e ? e.unit[field] : ''; }
    if (sel.kind === 'heading') { var hp = paraById(sel.id); return hp ? (field === 'ai' ? (hp.heading_ai || hp.heading) : hp.heading) || '' : ''; }
    var p = paraById(sel.id);
    if (!p) return '';
    var list = p.units.map(function (u) { return u[field]; });
    return p.kind === 'verbatim' ? list.filter(Boolean).join('\n') : joinSentences(list);
  }
  function labelOf(sel) {
    if (sel.kind === 'sent') return '第 ' + ((S.unitIdx[sel.id] || {}).no || '?') + ' 句';
    if (sel.kind === 'heading') return '标题';
    return '第 ' + (S.paraNo[sel.id] || '?') + ' 段';
  }
  function unitWord() { return S.mode === 'sent' ? '句' : '段'; }

  // ------------------------------------------------------------------ 文字对比
  var TOK = /\s+|[　-〿一-鿿＀-￯]|[^\s　-〿一-鿿＀-￯]+/g;
  function diffHtml(a, b) {
    a = a || ''; b = b || '';
    if (a === b) return esc(b);
    var A = a.match(TOK) || [], B = b.match(TOK) || [];
    var n = A.length, m = B.length;
    if (n * m > 600000) return esc(b);
    var W = m + 1, dp = new Int32Array((n + 1) * (m + 1));
    for (var i = n - 1; i >= 0; i--) for (var j = m - 1; j >= 0; j--)
      dp[i * W + j] = A[i] === B[j] ? dp[(i + 1) * W + j + 1] + 1 : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
    var ops = [], x = 0, y = 0;
    function push(t, s) { var l = ops[ops.length - 1]; if (l && l[0] === t) l[1] += s; else ops.push([t, s]); }
    while (x < n && y < m) {
      if (A[x] === B[y]) { push('=', A[x]); x++; y++; }
      else if (dp[(x + 1) * W + y] >= dp[x * W + y + 1]) { push('-', A[x]); x++; }
      else { push('+', B[y]); y++; }
    }
    while (x < n) push('-', A[x++]);
    while (y < m) push('+', B[y++]);
    return ops.map(function (o) {
      if (o[0] === '=') return esc(o[1]);
      if (!o[1].trim()) return o[0] === '+' ? ' ' : '';
      return o[0] === '+' ? '<ins>' + esc(o[1]) + '</ins>' : '<del>' + esc(o[1]) + '</del>';
    }).join('');
  }

  // ------------------------------------------------------------------ 渲染：顶栏与工具栏
  function renderChrome() {
    $('#brand-sub').innerHTML = S.doc ? '当前初稿：' + esc(S.doc.title) + ' <span class="pen" aria-hidden="true">✎</span>' : '还没有导入初稿';
    $('#brand-sub').classList.toggle('editable', !!S.doc);
    var sel = $('#doc-select');
    sel.innerHTML = S.docs.map(function (d) {
      return '<option value="' + d.id + '"' + (S.doc && d.id === S.doc.id ? ' selected' : '') + '>' + esc(d.title) + '</option>';
    }).join('');
    $('.doc-pick').hidden = S.docs.length < 2;
    $$('#view-work .seg button').forEach(function (b) { b.setAttribute('aria-pressed', String(b.dataset.mode === S.mode)); });
    $('#mode-hint').textContent = S.mode === 'sent'
      ? '点一下左栏或右栏的任意一句，就能在右栏改写它'
      : '点一下任意一段，整段一起改；写入后会按句重新对齐';
    renderCounters();
  }
  function renderCounters() {
    var st = S.doc ? S.doc.stats : null;
    $('#counter').innerHTML = st ? '已改 <b>' + st.edited + '</b> / ' + st.units + ' 句' : '';
    $('#trace-count').textContent = st ? st.traces : 0;
    $('#btn-undo').disabled = !st || !st.traces;
    $('#btn-export').disabled = !S.doc;
  }

  // ------------------------------------------------------------------ 渲染：双栏
  function renderWork() {
    renderChrome();
    var has = !!S.doc;
    $('#work-empty').hidden = has;
    $('#compare').hidden = !has;
    $('#footbar').hidden = !has;
    if (has) renderCompare();
  }

  function headingHtml(p, side) {
    if (!p.heading) return '';
    var ai = p.heading_ai || p.heading, text = side === 'left' ? ai : p.heading;
    var isSel = S.sel && S.sel.kind === 'heading' && S.sel.id === p.id;
    var cls = 'h' + (p.heading_level || 2) + ' head-edit' + (p.heading !== ai ? ' done' : '') + (isSel ? ' sel' : '');
    if (side === 'right' && S.drafts['heading:' + p.id] !== undefined) cls += ' draft';
    return '<h3 class="' + cls + '" data-hid="' + p.id + '" tabindex="0" role="button" title="点一下改写这个标题">' + renderInline(text) + '</h3>';
  }

  function renderCompare() {
    var sel = S.sel, isSent = S.mode === 'sent';
    var selParaId = sel && sel.kind !== 'heading' ? (selPara(sel) || {}).id : null;
    var headSel = sel && sel.kind === 'heading' ? sel.id : null;
    var h = [];
    h.push('<div class="cell left head"><h2>AI 初稿</h2><span class="pill">只读参照</span></div>');
    h.push('<div class="cell right head"><h2>我的修改稿</h2><span class="legend">' +
      '<span><i class="sw sw-done"></i>已改</span><span><i class="sw sw-sel"></i>正在改</span></span></div>');

    S.doc.paragraphs.forEach(function (p) {
      var psel = !isSent && sel && sel.kind === 'para' && sel.id === p.id;
      var pcls = 'para' + (p.kind === 'verbatim' ? ' verbatim' : '') + (psel ? ' psel' : '');
      var block = p.kind === 'verbatim' ? ' ' + blockKind((p.units[0] || {}).ai) : '';
      var body = function (side) {
        if (!p.units.length) return '';
        var st = { bold: false };
        var spans = p.units.map(function (u) {
          var isSel = isSent && sel && sel.kind === 'sent' && sel.id === u.id;
          var done = u.cur !== u.ai;
          var text = side === 'left' ? u.ai : u.cur;
          var cls = 'sent' + (done ? ' done' : '') + (isSel ? ' sel' : '');
          if (side === 'right' && S.drafts['sent:' + u.id] !== undefined) cls += ' draft';
          if (side === 'right' && !text) return '<span class="' + cls + ' gone" data-uid="' + u.id + '" tabindex="0" role="button" title="这一句已删去，点一下可以重新写">已删去</span>';
          var html = p.kind === 'verbatim' ? renderBlock(text) : renderInline(text, st);
          return '<span class="' + cls + '" data-uid="' + u.id + '"' + (isSent ? ' tabindex="0" role="button"' : '') + '>' + html + '</span>';
        }).join('');
        var draft = side === 'right' && S.drafts['para:' + p.id] !== undefined ? ' title="有未写入的草稿"' : '';
        return '<p class="' + pcls + block + '" data-pid="' + p.id + '"' + (!isSent ? ' tabindex="0" role="button"' : '') + draft + '>' + spans + '</p>';
      };
      var slot = (S.open && selParaId === p.id) ? '<div class="ed-slot"></div>' : '';
      var hslot = (S.open && headSel === p.id) ? '<div class="ed-slot"></div>' : '';
      h.push('<div class="cell left" data-pid="' + p.id + '"><div class="para-wrap">' + headingHtml(p, 'left') + body('left') + '</div></div>');
      h.push('<div class="cell right" data-pid="' + p.id + '"><div class="para-wrap">' + headingHtml(p, 'right') + hslot + body('right') + slot + '</div></div>');
    });
    h.push('<div class="cell left foot"></div><div class="cell right foot"></div>');

    var c = $('#compare');
    c.className = 'compare ' + (isSent ? 'mode-sent' : 'mode-para');
    c.innerHTML = h.join('');
    var slotEl = $('.ed-slot', c);
    if (slotEl) mountEditor(slotEl);
  }

  // ------------------------------------------------------------------ 改写框
  var CLOSE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';

  function mountEditor(slot) {
    var sel = S.sel, key = keyOf(sel), isHead = sel.kind === 'heading';
    var w = sel.kind === 'sent' ? '句' : sel.kind === 'para' ? '段' : '个标题';
    var cur = textOf(sel, 'cur'), ai = textOf(sel, 'ai');
    var hasDraft = S.drafts[key] !== undefined;
    var ed = document.createElement('div');
    ed.className = 'editor';
    ed.setAttribute('role', 'region');
    ed.setAttribute('aria-label', '手动改写 ' + labelOf(sel));
    ed.innerHTML =
      '<div class="ed-head"><span class="ed-title">手动改写 · ' + labelOf(sel) + '</span>' +
      '<span class="ed-sub">写入后存到本机，并记一条修改轨迹</span>' +
      '<button type="button" class="icon-btn" data-ed="close" aria-label="收起（未写入的文字会留作草稿）" title="收起（Esc）">' + CLOSE + '</button></div>' +
      '<div class="ed-box">' +
        '<label class="ed-label" for="ed-text">右栏这' + w + '现在的样子，直接改' + (hasDraft ? ' <span class="tag k-manual">草稿，还没写入</span>' : '') + '</label>' +
        '<textarea id="ed-text" class="ed-text' + (isHead ? ' ed-head-text' : '') + '" spellcheck="true" rows="' + (isHead ? 1 : 2) + '"></textarea>' +
        '<div class="ed-diff"><span class="lbl">和 AI 原文相比：</span><span class="txt" id="ed-diff"></span></div>' +
        '<div class="ed-diff ed-preview" id="ed-preview-row" hidden><span class="lbl">排版预览：</span><span class="txt" id="ed-preview"></span></div>' +
        '<div class="ed-actions">' +
          '<button type="button" class="btn btn-small btn-ghost" data-ed="restore"' + (cur === ai ? ' disabled' : '') + '>恢复 AI 原文</button>' +
          '<span class="spacer"></span>' +
          '<button type="button" class="btn btn-small" data-ed="cancel">放弃改动</button>' +
          (isHead ? '' : '<button type="button" class="btn btn-small" data-ed="save-next">写入并改下一' + w + '</button>') +
          '<button type="button" class="btn btn-small btn-primary" data-ed="save">写入右栏</button>' +
        '</div>' +
        (isHead ? '<div class="ed-keys"><kbd>Enter</kbd> 写入 · <kbd>Esc</kbd> 收起</div>'
          : '<div class="ed-keys"><kbd>Ctrl</kbd>+<kbd>Enter</kbd> 写入 · 加 <kbd>Shift</kbd> 写入并到下一' + w + ' · <kbd>Alt</kbd>+<kbd>↓</kbd> 换一' + w + ' · <kbd>Esc</kbd> 收起</div>') +
      '</div>' +
      '<details class="history" id="ed-history" hidden><summary>这' + w + '的修改记录 <span id="hist-n"></span></summary><ol id="hist-list"></ol></details>';
    slot.appendChild(ed);

    var ta = $('#ed-text', ed);
    ta.value = hasDraft ? S.drafts[key] : cur;
    var update = function () {
      autosize(ta);
      var v = ta.value.trim();
      $('#ed-diff', ed).innerHTML = v === ai ? '<span class="muted">还没有改动</span>'
        : (v ? diffHtml(ai, v) : '<span class="muted">' + (isHead ? '（标题不能为空）' : '（整' + w + '删去）') + '</span>');
      var showPrev = hasMarkup(v);
      $('#ed-preview-row', ed).hidden = !showPrev;
      if (showPrev) {
        var vp = selPara(sel);
        $('#ed-preview', ed).innerHTML = vp && vp.kind === 'verbatim' && !isHead ? renderBlock(v) : renderInline(v);
      }
    };
    ta.addEventListener('input', update);
    ta.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && isHead && !e.isComposing) { e.preventDefault(); save(false); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(e.shiftKey && !isHead); }
      else if (e.key === 'Escape') { e.preventDefault(); closeEditor(true); }
    });
    ed.addEventListener('click', function (e) {
      var b = e.target.closest('[data-ed]');
      if (!b || b.disabled) return;
      var a = b.dataset.ed;
      if (a === 'close') closeEditor(true);
      else if (a === 'cancel') { delete S.drafts[key]; closeEditor(false); }
      else if (a === 'save') save(false);
      else if (a === 'save-next') save(true);
      else if (a === 'restore') save(false, 'restore');
      else if (a === 'use') { ta.value = b.dataset.text; update(); ta.focus(); }
    });
    update();
    loadHistory(sel, ed);
    requestAnimationFrame(function () {
      autosize(ta);
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
      ed.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  }

  function autosize(ta) { ta.style.height = 'auto'; ta.style.height = (ta.scrollHeight + 2) + 'px'; }

  function fmtTime(iso) {
    var d = new Date(iso); if (isNaN(d)) return iso || '';
    var pad = function (x) { return (x < 10 ? '0' : '') + x; };
    var t = pad(d.getHours()) + ':' + pad(d.getMinutes());
    var today = new Date();
    return d.toDateString() === today.toDateString() ? '今天 ' + t : (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + t;
  }
  var KIND = { manual: '自主修改', restore: '恢复原文', undo: '撤销' };

  function loadHistory(sel, ed) {
    var q = sel.kind === 'sent' ? 'unit_id=' + sel.id : 'para_id=' + sel.id;
    var docId = S.doc.id;
    api('docs/' + docId + '/traces?' + q).then(function (d) {
      if (!S.doc || S.doc.id !== docId || !ed.isConnected) return;
      var list = d.traces.filter(function (t) { return (t.unit_kind === 'heading') === (sel.kind === 'heading'); });
      if (!list.length) return;
      $('#ed-history', ed).hidden = false;
      $('#hist-n', ed).textContent = '（' + list.length + '）';
      $('#hist-list', ed).innerHTML = list.map(function (t) {
        var usable = t.unit_kind === sel.kind && (sel.kind !== 'sent' || t.unit_ids[0] === sel.id) && t.kind !== 'undo';
        return '<li class="' + (t.undone ? 'undone' : '') + '"><div class="h-body"><div class="h-meta">' +
          '<span class="tag k-' + t.kind + '">' + (KIND[t.kind] || t.kind) + '</span>' + fmtTime(t.created_at) +
          (t.unit_kind !== sel.kind ? '<span>（按' + (t.unit_kind === 'sent' ? '句' : '段') + '改）</span>' : '') +
          (t.undone ? '<span>已撤销</span>' : '') + '</div>' +
          '<div class="h-text">' + diffHtml(t.before_text, t.after_text) + '</div></div>' +
          (usable ? '<button type="button" class="btn btn-small" data-ed="use" data-text="' + esc(t.after_text) + '">用这版</button>' : '') +
          '</li>';
      }).join('');
    }).catch(function () { /* 记录读不到不影响改写 */ });
  }

  function stashDraft() {
    if (!S.sel || !S.open) return;
    var ta = $('#ed-text');
    if (!ta) return;
    var key = keyOf(S.sel), v = ta.value;
    if (v.trim() !== textOf(S.sel, 'cur').trim()) S.drafts[key] = v; else delete S.drafts[key];
  }

  function select(kind, id) {
    stashDraft();
    S.sel = { kind: kind, id: id };
    S.open = true;
    renderCompare();
  }

  function closeEditor(keepDraft) {
    if (keepDraft) stashDraft();
    S.open = false;
    renderCompare();
    var key = S.sel && keyOf(S.sel);
    if (keepDraft && key && S.drafts[key] !== undefined) toast('已收起，没写入的文字留作草稿（虚线标记）。');
    var el = S.sel && (S.sel.kind === 'sent' ? $('.right .sent[data-uid="' + S.sel.id + '"]')
      : S.sel.kind === 'heading' ? $('.right .head-edit[data-hid="' + S.sel.id + '"]') : $('.right .para[data-pid="' + S.sel.id + '"]'));
    if (el && el.focus) el.focus({ preventScroll: true });
  }

  function step(dir) {
    if (!S.doc) return;
    var list = S.mode === 'sent' ? S.order : S.paraOrder;
    if (!list.length) return;
    var cur = S.sel && S.sel.kind === S.mode ? list.indexOf(S.sel.id) : -1;
    var next = cur < 0 ? (dir > 0 ? 0 : list.length - 1) : cur + dir;
    if (next < 0 || next >= list.length) { toast(dir > 0 ? '已经是最后一' + unitWord() + '了。' : '已经是第一' + unitWord() + '了。'); return; }
    select(S.mode, list[next]);
  }

  function save(goNext, kind) {
    var sel = S.sel, key = keyOf(sel), ta = $('#ed-text');
    var text = ta ? ta.value.trim() : '';
    kind = kind || 'manual';
    if (kind === 'manual' && text === textOf(sel, 'cur').trim()) {
      delete S.drafts[key];
      if (goNext) step(1); else closeEditor(false);
      return;
    }
    var w = sel.kind === 'sent' ? '句' : sel.kind === 'para' ? '段' : '个标题';
    if (sel.kind === 'heading' && !text && kind === 'manual') { toast('标题不能为空。想换回原来的，可以点“恢复 AI 原文”。', { err: true }); return; }
    $$('.editor button').forEach(function (b) { b.disabled = true; });
    api('docs/' + S.doc.id + '/edit', { method: 'POST', body: { unit_kind: sel.kind, unit_id: sel.id, text: text, kind: kind } })
      .then(function (d) {
        delete S.drafts[key];
        // 同一段里按句 / 按段的草稿互相覆盖，写入后一起清掉
        var para = selPara(sel);
        if (para && sel.kind !== 'heading') { delete S.drafts['para:' + para.id]; if (sel.kind === 'para') para.units.forEach(function (u) { delete S.drafts['sent:' + u.id]; }); }
        replaceParagraph(d.paragraph);
        S.doc.stats = d.stats;
        renderCounters();
        var msg = kind === 'restore' ? '这' + w + '已恢复成 AI 原文，记了一条「恢复原文」。'
          : '已写入右栏，记了一条「自主修改」。';
        toast(msg, { action: { label: '撤销', fn: undo } });
        if (goNext) { S.open = false; step(1); }
        else { S.open = false; renderCompare(); }
        refreshDocList();
      })
      .catch(function (e) {
        toast(e.message, { err: true });
        $$('.editor button').forEach(function (b) { b.disabled = false; });
      });
  }

  function undo() {
    if (!S.doc) return;
    stashDraft();
    api('docs/' + S.doc.id + '/undo', { method: 'POST', body: {} }).then(function (d) {
      d.paragraphs.forEach(replaceParagraph);
      S.doc.stats = d.stats;
      renderCounters();
      renderCompare();
      toast('已撤销' + unitLabelFromTrace(d.undone) + '的上一次写入。');
      refreshDocList();
      if (S.view === 'insights') renderInsights();
    }).catch(function (e) { toast(e.message, { err: true }); });
  }

  // ------------------------------------------------------------------ 初稿列表 / 载入
  function refreshDocList() {
    return api('docs').then(function (d) { S.docs = d.docs; renderChrome(); });
  }

  function loadDoc(id) {
    return api('docs/' + id).then(function (doc) {
      S.doc = doc; S.sel = null; S.open = false; S.drafts = {};
      store.set('doc', String(doc.id));
      indexDoc();
      renderAll();
    });
  }

  function renderAll() {
    renderWork();
    if (S.view === 'insights') renderInsights();
    if (S.view === 'settings') renderSettings();
  }

  // ------------------------------------------------------------------ 导入
  var SAMPLE_TITLE = 'Retrieval-Augmented Style Alignment（示例）';
  var SAMPLE = [
    '# Retrieval-Augmented Style Alignment for Human-Like Academic Rewriting',
    '',
    '## 1 Introduction',
    '',
    'Large language models (LLMs) have demonstrated remarkable capabilities across a wide range of natural language processing tasks. However, it is worth noting that their outputs often lack the nuanced perspective that characterizes expert human writing. In this paper, we propose a novel framework that leverages retrieval-augmented style alignment to bridge this gap.',
    '',
    'Our approach consists of three key components: style extraction, domain grounding, and preference-aware rewriting. Extensive experiments demonstrate that the proposed method significantly outperforms existing baselines. Furthermore, we conduct a comprehensive analysis to elucidate the underlying mechanisms.',
    '',
    '## 2 Related Work',
    '',
    'Style transfer has been extensively studied in the NLP community, e.g. in sentiment and formality transfer. Prior work (Smith et al. 2021) mainly focuses on sentence-level rewriting without considering discourse context. In contrast, our method operates at both the sentence and paragraph level, which allows it to preserve the argumentative structure of the paper.'
  ].join('\n');

  function openImport() {
    $('#import-error').hidden = true;
    $('#import-modal').hidden = false;
    setTimeout(function () { $('#import-text').focus(); }, 30);
  }
  function closeImport() { $('#import-modal').hidden = true; }

  function readFile(file) {
    if (!file) return;
    var r = new FileReader();
    r.onload = function () {
      $('#import-text').value = r.result;
      $('#import-text').dataset.source = file.name;
      if (!$('#import-name').value) $('#import-name').placeholder = file.name.replace(/\.[^.]+$/, '');
    };
    r.readAsText(file, 'utf-8');
  }

  function doImport(title, text, source) {
    return api('docs', { method: 'POST', body: { title: title, text: text, source_name: source || null } }).then(function (doc) {
      S.doc = doc; S.sel = null; S.open = false; S.drafts = {};
      store.set('doc', String(doc.id));
      indexDoc();
      return refreshDocList().then(function () {
        location.hash = '#work';
        showView('work');
        toast('导入好了：' + doc.stats.units + ' 句，左右两栏现在一模一样。点一句开始改吧。');
      });
    });
  }

  // ------------------------------------------------------------------ 写作轨迹
  function pct(x) { return x == null ? '—' : Math.round(x * 100) + '%'; }
  function headingOfTrace(t) { return ((t.meta || {}).heading || {}).para_id; }
  function unitLabelFromTrace(t) {
    if (t.unit_kind === 'heading') return '标题';
    var e = S.unitIdx[t.unit_ids[0]];
    if (!e) return '';
    return t.unit_kind === 'sent' ? '第 ' + e.no + ' 句' : '第 ' + S.paraNo[e.para.id] + ' 段';
  }
  function renderInsights() {
    if (!S.doc) {
      $('#ins-sub').textContent = '导入初稿后，每次写入右栏都会在这里留下记录。';
      $('#ins-tiles').innerHTML = '';
      $('#ins-list').innerHTML = '<li class="trace-empty">还没有初稿。</li>';
      $('#btn-export-jsonl').disabled = true;
      return;
    }
    $('#btn-export-jsonl').disabled = false;
    $('#ins-sub').textContent = '《' + S.doc.title + '》的每一次写入都留下了“AI 原文、写入前、你写下的”三段文字。';
    api('docs/' + S.doc.id + '/stats').then(function (d) {
      var k = d.kinds, st = d.stats;
      var tile = function (num, lbl, note, soon) {
        return '<div class="tile' + (soon ? ' soon' : '') + '"><span class="t-num">' + num + '</span><span class="t-lbl">' + lbl + '</span>' + (note ? '<span class="t-note">' + note + '</span>' : '') + '</div>';
      };
      $('#ins-tiles').innerHTML =
        tile(st.traces, '条有效修改轨迹', '自主修改 ' + (k.manual || 0) + ' · 恢复原文 ' + (k.restore || 0) + ' · 撤销 ' + (k.undo || 0)) +
        tile(st.edited + ' / ' + st.units, '句已经和 AI 原文不同', '') +
        tile(pct(d.doc_change), '整篇改动幅度', '按词计，AI 初稿 ' + d.ai_words + ' 词 → 现在 ' + d.cur_words + ' 词') +
        tile(pct(d.avg_change), '平均每次改动', '每次写入前后的词级差异');
      var list = d.traces;
      $('#ins-list').innerHTML = list.length ? list.map(function (t) {
        return '<li class="' + (t.undone ? 'undone' : '') + '"><div class="tr-meta">' +
          '<span class="tag k-' + t.kind + '">' + (KIND[t.kind] || t.kind) + '</span>' +
          '<span>' + fmtTime(t.created_at) + '</span><span>' + unitLabelFromTrace(t) + '</span>' +
          (t.kind !== 'undo' ? '<span>改动 ' + pct(t.change) + '</span>' : '') +
          (t.undone ? '<span>已撤销</span>' : '') +
          '<a class="tr-jump" data-jump="' + t.unit_kind + ':' + (t.unit_kind === 'heading' ? headingOfTrace(t) : t.unit_ids[0]) + '">去看看</a></div>' +
          '<div class="tr-diff">' + diffHtml(t.before_text, t.after_text) + '</div></li>';
      }).join('') : '<li class="trace-empty">还没有修改记录。回到工作台，点一句改改看。</li>';
    }).catch(function (e) { toast(e.message, { err: true }); });
  }

  // ------------------------------------------------------------------ 设置
  function renderSettings() {
    $('#rename-input').value = S.doc ? S.doc.title : '';
    $('#rename-input').disabled = !S.doc;
    $('#btn-delete-doc').disabled = !S.doc;
    api('info').then(function (d) {
      var kb = d.db_bytes > 1048576 ? (d.db_bytes / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(d.db_bytes / 1024)) + ' KB';
      $('#info-kv').innerHTML = '<dt>数据文件</dt><dd>' + esc(d.db_path) + '</dd><dt>大小</dt><dd>' + kb + '</dd>' +
        '<dt>导出文件夹</dt><dd>' + esc(d.export_dir) + '</dd>' +
        '<dt>初稿数量</dt><dd>' + d.docs + '</dd><dt>版本</dt><dd>' + esc(d.version) + '</dd>';
    }).catch(function () {});
  }

  // ------------------------------------------------------------------ 视图切换
  function showView(v) {
    if (['work', 'read', 'review', 'insights', 'settings'].indexOf(v) < 0) v = 'work';
    if (S.view === 'work' && v !== 'work') stashDraft();
    S.view = v;
    document.body.dataset.view = v;
    $$('.view').forEach(function (el) { el.hidden = el.id !== 'view-' + v; });
    $$('.nav a').forEach(function (a) { if (a.dataset.view === v) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); });
    if (v === 'work') renderWork();
    if (v === 'insights') renderInsights();
    if (v === 'settings') renderSettings();
    if (window.PWRead) window.PWRead.onView(v);
    if (window.PWReview) window.PWReview.onView(v);
    window.scrollTo(0, 0);
  }

  function exportAs(kind) {
    if (!S.doc) return;
    var map = { md: 'fmt=md', txt: 'fmt=txt', 'ai-md': 'fmt=md&version=ai', jsonl: 'fmt=jsonl' };
    var a = document.createElement('a');
    a.href = '/api/docs/' + S.doc.id + '/export?' + map[kind];
    document.body.appendChild(a); a.click(); a.remove();
    toast('已开始下载，文件在浏览器的“下载”文件夹里。想直接存进项目文件夹，可以用“保存到 exports 文件夹”。');
  }

  function saveExport(fmt) {
    if (!S.doc) return;
    api('docs/' + S.doc.id + '/save-export', { method: 'POST', body: { fmt: fmt } }).then(function (d) {
      toast('已保存到 ' + d.path);
    }).catch(function (e) { toast(e.message, { err: true }); });
  }

  // ------------------------------------------------------------------ 事件
  function bind() {
    window.addEventListener('hashchange', function () { showView(location.hash.slice(1)); });

    $$('#view-work .seg button').forEach(function (b) {
      b.addEventListener('click', function () {
        if (S.mode === b.dataset.mode) return;
        stashDraft();
        var prev = S.sel;
        S.mode = b.dataset.mode;
        store.set('mode', S.mode);
        if (prev && S.doc) {
          if (S.mode === 'para' && prev.kind === 'sent') S.sel = { kind: 'para', id: S.unitIdx[prev.id].para.id };
          else if (S.mode === 'sent' && prev.kind === 'para') { var p = paraById(prev.id); S.sel = p && p.units.length ? { kind: 'sent', id: p.units[0].id } : null; }
        }
        renderChrome();
        if (S.doc) renderCompare();
      });
    });

    var compare = $('#compare');
    var pick = function (target) {
      if (target.closest('.editor')) return false;
      var hd = target.closest('.head-edit');
      if (hd) {
        var hid = +hd.dataset.hid;
        if (!(S.open && S.sel && S.sel.kind === 'heading' && S.sel.id === hid)) select('heading', hid);
        return true;
      }
      if (S.mode === 'sent') {
        var s = target.closest('.sent');
        if (!s) return false;
        var id = +s.dataset.uid;
        if (S.open && S.sel && S.sel.kind === 'sent' && S.sel.id === id) return true;
        select('sent', id);
        return true;
      }
      var p = target.closest('.para');
      if (!p) return false;
      var pid = +p.dataset.pid;
      if (!(paraById(pid) || {}).units.length) return false;
      if (S.open && S.sel && S.sel.kind === 'para' && S.sel.id === pid) return true;
      select('para', pid);
      return true;
    };
    compare.addEventListener('click', function (e) { pick(e.target); });
    compare.addEventListener('keydown', function (e) {
      if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('.editor') && e.target.matches('.sent, .para, .head-edit')) {
        e.preventDefault(); pick(e.target);
      }
    });

    document.addEventListener('keydown', function (e) {
      var inField = /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || '');
      if (S.view === 'work' && e.altKey && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault(); step(e.key === 'ArrowDown' ? 1 : -1);
      } else if (!inField && (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && S.view === 'work' && $('#import-modal').hidden) {
        e.preventDefault(); undo();
      } else if (e.key === 'Escape' && !$('#import-modal').hidden) {
        closeImport();
      } else if (e.key === 'Escape' && !$('#export-menu').hidden) {
        $('#export-menu').hidden = true;
      }
    });

    $('#btn-undo').addEventListener('click', undo);
    $('#btn-import').addEventListener('click', openImport);
    $$('[data-act="import"]').forEach(function (b) { b.addEventListener('click', openImport); });
    $$('[data-act="sample"]').forEach(function (b) {
      b.addEventListener('click', function () { doImport(SAMPLE_TITLE, SAMPLE, 'sample.md').catch(function (e) { toast(e.message, { err: true }); }); });
    });
    $('#doc-select').addEventListener('change', function (e) { stashDraft(); loadDoc(+e.target.value).catch(function (er) { toast(er.message, { err: true }); }); });

    // 导出菜单
    var menu = $('#export-menu'), exb = $('#btn-export');
    exb.addEventListener('click', function (e) { e.stopPropagation(); menu.hidden = !menu.hidden; exb.setAttribute('aria-expanded', String(!menu.hidden)); });
    document.addEventListener('click', function (e) {
      var a = e.target.closest('[data-export], [data-save]');
      if (!a || a.disabled) return;
      if (a.dataset.export) exportAs(a.dataset.export); else saveExport(a.dataset.save);
      menu.hidden = true;
    });
    document.addEventListener('click', function (e) { if (!menu.hidden && !e.target.closest('.menu-wrap')) menu.hidden = true; });
    $('#btn-export-jsonl').addEventListener('click', function () { exportAs('jsonl'); });

    // 导入弹窗
    $$('#import-modal [data-close]').forEach(function (b) { b.addEventListener('click', closeImport); });
    $('#import-modal').addEventListener('mousedown', function (e) { if (e.target.id === 'import-modal') closeImport(); });
    $('#import-file').addEventListener('change', function (e) { readFile(e.target.files[0]); e.target.value = ''; });
    var ta = $('#import-text');
    ta.addEventListener('dragover', function (e) { e.preventDefault(); ta.classList.add('dragging'); });
    ta.addEventListener('dragleave', function () { ta.classList.remove('dragging'); });
    ta.addEventListener('drop', function (e) {
      e.preventDefault(); ta.classList.remove('dragging');
      if (e.dataTransfer.files && e.dataTransfer.files[0]) readFile(e.dataTransfer.files[0]);
    });
    $('#import-go').addEventListener('click', function () {
      var text = ta.value;
      var err = $('#import-error');
      if (!text.trim()) { err.textContent = '先粘贴一些正文，或者选一个文件。'; err.hidden = false; return; }
      var btn = $('#import-go'); btn.disabled = true;
      doImport($('#import-name').value.trim(), text, ta.dataset.source).then(function () {
        closeImport(); ta.value = ''; delete ta.dataset.source; $('#import-name').value = ''; $('#import-name').placeholder = '';
      }).catch(function (e) { err.textContent = e.message; err.hidden = false; })
        .then(function () { btn.disabled = false; });
    });

    // 跳转到某条轨迹
    $('#ins-list').addEventListener('click', function (e) {
      var a = e.target.closest('[data-jump]');
      if (!a) return;
      var parts = a.dataset.jump.split(':'), uid = +parts[1], entry = S.unitIdx[uid];
      if (parts[0] === 'heading') {
        if (!paraById(uid)) return;
        S.sel = { kind: 'heading', id: uid }; S.open = true; location.hash = '#work'; return;
      }
      if (!entry) return;
      S.mode = parts[0];
      store.set('mode', S.mode);
      S.sel = parts[0] === 'sent' ? { kind: 'sent', id: uid } : { kind: 'para', id: entry.para.id };
      S.open = true;
      location.hash = '#work';
    });

    // 设置
    $('#rename-form').addEventListener('submit', function (e) {
      e.preventDefault();
      var t = $('#rename-input').value.trim();
      if (!S.doc || !t) return;
      api('docs/' + S.doc.id + '/rename', { method: 'POST', body: { title: t } }).then(function (d) {
        S.doc.title = d.title; toast('标题已保存。'); refreshDocList();
      }).catch(function (er) { toast(er.message, { err: true }); });
    });
    $('#btn-delete-doc').addEventListener('click', function () {
      if (!S.doc) return;
      if (!window.confirm('确定删除《' + S.doc.title + '》吗？修改稿和修改轨迹会一起删除，不能恢复。')) return;
      api('docs/' + S.doc.id, { method: 'DELETE' }).then(function () {
        S.doc = null; S.sel = null; S.drafts = {};
        return refreshDocList().then(function () {
          if (S.docs.length) return loadDoc(S.docs[0].id);
          indexDoc(); renderAll();
        });
      }).then(function () { toast('已删除。'); renderSettings(); })
        .catch(function (er) { toast(er.message, { err: true }); });
    });

    $('#brand-sub').addEventListener('click', function () {
      if (!S.doc || $('#title-input')) return;
      var sub = $('#brand-sub'), inp = document.createElement('input');
      inp.id = 'title-input'; inp.className = 'title-input'; inp.value = S.doc.title; inp.setAttribute('aria-label', '初稿标题');
      sub.hidden = true; sub.parentNode.appendChild(inp); inp.focus(); inp.select();
      var done = false;
      var finish = function (ok) {
        if (done) return; done = true;
        var t = inp.value.trim(); inp.remove(); sub.hidden = false;
        if (!ok || !t || t === S.doc.title) return;
        api('docs/' + S.doc.id + '/rename', { method: 'POST', body: { title: t } }).then(function (d) {
          S.doc.title = d.title; toast('初稿标题已改好。'); refreshDocList();
        }).catch(function (er) { toast(er.message, { err: true }); });
      };
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); finish(true); }
        else if (e.key === 'Escape') finish(false);
      });
      inp.addEventListener('blur', function () { finish(true); });
    });

    var setTop = function () { document.documentElement.style.setProperty('--topbar-h', $('.topbar').offsetHeight + 'px'); };
    window.addEventListener('resize', setTop); setTop();

    window.addEventListener('beforeunload', function (e) {
      stashDraft();
      if (Object.keys(S.drafts).length) { e.preventDefault(); e.returnValue = ''; }
    });
  }

  // ------------------------------------------------------------------ 启动
  function boot() {
    S.mode = store.get('mode') === 'para' ? 'para' : 'sent';
    bind();
    refreshDocList().then(function () {
      var want = +store.get('doc');
      var pickId = S.docs.some(function (d) { return d.id === want; }) ? want : (S.docs[0] && S.docs[0].id);
      if (pickId) return loadDoc(pickId);
    }).catch(function (e) { toast(e.message, { err: true }); })
      .then(function () { showView(location.hash.slice(1) || 'work'); });
  }

  boot();
})();
