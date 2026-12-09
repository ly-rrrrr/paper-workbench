/* 论文手搓工作台 · 访客版（老师通过共享链接打开审阅批注时用，代替 app.js）
   只提供 review.js 需要的几样工具；所有请求都发到 /g/<口令>/api/…，服务端只放行这一份审阅。 */
(function () {
  'use strict';
  var m = location.pathname.match(/^\/g\/[A-Za-z0-9_-]+/);
  var BASE = m ? m[0] : '';
  var $ = function (s, r) { return (r || document).querySelector(s); };

  var store = {
    get: function (k) { try { return localStorage.getItem('pwg.' + k); } catch (e) { return null; } },
    set: function (k, v) { try { localStorage.setItem('pwg.' + k, v); } catch (e) { /* 忽略 */ } }
  };
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  var G = { base: BASE, name: store.get('name') || '' };
  function api(path, opts) {
    opts = opts || {};
    var init = { method: opts.method || 'GET', headers: { 'X-Guest-Name': encodeURIComponent(G.name || '') } };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    return fetch(BASE + '/api/' + path, init).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) throw new Error(data.error || ('请求失败（' + r.status + '）'));
        return data;
      });
    }, function () { throw new Error('连不上作者的电脑了：可能对方关掉了共享，或者网络断了。'); });
  }
  var toastTimer = null;
  function toast(msg, opt) {
    opt = opt || {};
    var el = $('#toast');
    el.className = 'toast' + (opt.err ? ' err' : '');
    el.innerHTML = '<span>' + esc(msg) + '</span>';
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, opt.err ? 6000 : 4200);
  }
  var TOK = /\s+|[　-〿一-鿿＀-￯]|[^\s　-〿一-鿿＀-￯]+/g;
  function diffHtml(a, b) {
    a = a || ''; b = b || '';
    if (a === b) return esc(b);
    var A = a.match(TOK) || [], B = b.match(TOK) || [];
    var n = A.length, mm = B.length;
    if (n * mm > 600000) return esc(b);
    var W = mm + 1, dp = new Int32Array((n + 1) * (mm + 1));
    for (var i = n - 1; i >= 0; i--) for (var j = mm - 1; j >= 0; j--)
      dp[i * W + j] = A[i] === B[j] ? dp[(i + 1) * W + j + 1] + 1 : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
    var ops = [], x = 0, y = 0;
    function push(t, s) { var l = ops[ops.length - 1]; if (l && l[0] === t) l[1] += s; else ops.push([t, s]); }
    while (x < n && y < mm) {
      if (A[x] === B[y]) { push('=', A[x]); x++; y++; }
      else if (dp[(x + 1) * W + y] >= dp[x * W + y + 1]) { push('-', A[x]); x++; }
      else { push('+', B[y]); y++; }
    }
    while (x < n) push('-', A[x++]);
    while (y < mm) push('+', B[y++]);
    return ops.map(function (o) {
      if (o[0] === '=') return esc(o[1]);
      if (!o[1].trim()) return o[0] === '+' ? ' ' : '';
      return o[0] === '+' ? '<ins>' + esc(o[1]) + '</ins>' : '<del>' + esc(o[1]) + '</del>';
    }).join('');
  }

  window.PW_GUEST = G;
  window.PW = { esc: esc, api: api, toast: toast, store: store, diffHtml: diffHtml, base: BASE };

  // ---- 顶栏：换成访客版
  function setupChrome() {
    var sub = $('#brand-sub');
    if (sub) { sub.textContent = '审阅批注 · 访客'; sub.removeAttribute('title'); }
    var nav = $('.nav'); if (nav) nav.remove();
    var chips = $('.status-chips');
    if (chips) chips.innerHTML = '<button type="button" class="chip" id="g-name" title="修改称呼"></button>';
    renderName();
    $$('.view').forEach(function (v) { v.hidden = v.id !== 'view-review'; });
  }
  function $$(s) { return Array.prototype.slice.call(document.querySelectorAll(s)); }
  function renderName() {
    var b = $('#g-name');
    if (b) b.innerHTML = '<span class="dot"></span>' + (G.name ? esc(G.name) : '填写称呼');
  }
  function askName(then) {
    var wrap = document.createElement('div');
    wrap.className = 'modal';
    wrap.innerHTML = '<div class="modal-card g-name-card" role="dialog" aria-modal="true" aria-labelledby="g-name-t">' +
      '<div class="modal-head"><h2 id="g-name-t">您好，请问怎么称呼？</h2></div>' +
      '<p class="small muted">您写的批注会署上这个名字，作者那边能直接看到。</p>' +
      '<input type="text" class="input" id="g-name-in" maxlength="40" placeholder="例如 王老师">' +
      '<p class="small muted">用法：在左右任意一栏<b>拖选文字</b>就能写批注；鼠标移到一句话上，中英两栏对应的句子会一起高亮；单击一句，另一栏会滚到同一句。</p>' +
      '<div class="modal-actions"><button type="button" class="btn btn-primary" id="g-name-ok">开始审阅</button></div></div>';
    document.body.appendChild(wrap);
    var inp = $('#g-name-in', wrap);
    inp.value = G.name;
    setTimeout(function () { inp.focus(); }, 30);
    function ok() {
      var v = inp.value.trim();
      if (!v) { inp.focus(); return; }
      G.name = v.slice(0, 40); store.set('name', G.name); renderName();
      wrap.remove();
      if (then) then();
    }
    $('#g-name-ok', wrap).addEventListener('click', ok);
    inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') ok(); });
  }
  G.askName = askName;

  document.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('#g-name')) askName();
  });
  window.addEventListener('load', function () {
    setupChrome();
    if (window.PWReview) window.PWReview.onView('review');
    if (!G.name) askName();
  });
})();
