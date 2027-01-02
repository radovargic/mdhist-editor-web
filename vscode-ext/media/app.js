/* MDhist pre VS Code – logika webview (odvodené z webovej verzie 7).
   Text drží TextDocument vo VS Code, história sa ukladá do .mdhist pri uložení súboru. */
(function () {
  'use strict';

  const vscode = acquireVsCodeApi();
  const H = window.MdHistory, T = window.MdTrack, D = window.MdDiff;
  const IDLE_MS = 1200;      // po tejto pauze v písaní sa uloží revízia
  const MAX_PENDING_MS = 8000;
  const LIST_PAGE = 300;

  const $ = (id) => document.getElementById(id);
  const edEl = $('ed'), banner = $('banner');
  const list = $('histList'), histCount = $('histCount');
  const segBtns = document.querySelectorAll('.seg [data-mode]'), rwBtns = document.querySelectorAll('.seg [data-rw]'), vsInfo = $('vsInfo'), cpInfo = $('cpInfo'), diffStats = $('diffStats');

  let doc;
  let viewRev = null;   // null = súčasnosť (editovanie), číslo = náhľad stavu po n revíziách
  let cpRev = 0;        // base, voči ktorej sa porovnáva
  let diffOn = false;   // zobrazenie: false = Clean, true = Base diff
  let rw = true;        // mód v súčasnosti: true = R/W, false = View (staršie verzie sú vždy View)
  let listLimit = LIST_PAGE;
  let pendingSince = 0, flushTimer = 0, saveTimer = 0;
  let lastSaved = null, lastSaveError = null, dirtySinceExport = false;

  // ---------- pomocné ----------
  const pad = (n) => String(n).padStart(2, '0');
  const fmtTime = (t) => { const d = new Date(t); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
  const fmtTimeSec = (t) => { const d = new Date(t); return fmtTime(t) + ':' + pad(d.getSeconds()); };
  const fmtDay = (t) => new Date(t).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const fmtFull = (t) => fmtDay(t) + ' ' + fmtTimeSec(t);
  const nf = (n) => n.toLocaleString('en-US');
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const oneLine = (s, n) => { s = s.replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };

  // ---------- editor ----------
  const editor = window.MdEditor.createEditor(edEl, {
    onChange: onInput,
    onCaret: updateCaret,
    onRender: (st) => {
      diffStats.innerHTML = diffOn
        ? '<span class="p">+' + nf(st.ins) + '</span> <span class="n">−' + nf(st.del) + '</span>'
        : '';
    },
  });

  // ---------- história ----------
  function flush() {
    clearTimeout(flushTimer);
    flushTimer = 0;
    pendingSince = 0;
    if (!doc || viewRev !== null) return false;
    const text = editor.getText();
    if (text === doc.current) return false;
    H.commit(doc, text, Date.now());
    dirtySinceExport = true;
    scheduleSave();
    refreshHistoryUi();
    return true;
  }

  // zmena textu -> TextDocument vo VS Code (zlúčené v rámci jednej udalosti)
  let editQueued = false;
  function postEdit() {
    if (editQueued) return;
    editQueued = true;
    queueMicrotask(() => { editQueued = false; vscode.postMessage({ type: 'edit', text: editor.getText() }); });
  }

  function onInput() {
    postEdit();
    const now = Date.now();
    if (!pendingSince) pendingSince = now;
    clearTimeout(flushTimer);
    if (now - pendingSince > MAX_PENDING_MS) flush();
    else flushTimer = setTimeout(flush, IDLE_MS);
    updateStatus();
  }

  // ---------- ukladanie histórie (cez rozšírenie do <meno>.mdhist) ----------
  let histFile = null;
  function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(saveLocal, 400); }
  function saveLocal(save) {
    clearTimeout(saveTimer);
    if (!doc) return;
    vscode.setState({ cpRev, diffOn, rw, hist: histVisible });
    if (save) vscode.postMessage({ type: 'history', data: H.serialize(doc), save: true });
    updateStatus();
  }

  // ---------- zobrazenie ----------
  function revLabel(n) {
    if (n <= 0) return 'start (' + fmtFull(doc.created) + ')';
    const lab = doc.labels.find((l) => l.rev === n);
    return (lab ? '“' + lab.name + '” · ' : '') + fmtFull(H.timeAt(doc, n));
  }

  // anotácia stavu `to` voči checkpointu `from`, poskladaná z revízií histórie
  function annotate(from, to) {
    let segs;
    if (to >= from) {
      segs = T.fromText(H.textAt(doc, from));
      for (let i = from; i < to; i++) segs = T.applyRevision(segs, doc.revisions[i], D.diffText);
    }
    if (!segs || T.live(segs) !== H.textAt(doc, to)) {
      // checkpoint je neskôr než zobrazený stav (alebo nekonzistencia) -> porovnanie diffom
      segs = D.diffText(H.textAt(doc, from), H.textAt(doc, to));
    }
    return segs;
  }

  let presentSegs = null;   // anotácia súčasnosti počas prezerania staršej verzie
  let presentSel = null;    // výber v súčasnosti, obnoví sa po návrate
  let histCursor = null;    // označená verzia v prehliadači histórie (je zobrazená vľavo)
  let renaming = null;      // revízia, ktorej názov sa práve upravuje
  let activePane = 'editor';

  const isRw = () => viewRev === null && rw;

  function updateModeUi() {
    segBtns.forEach((b) => b.setAttribute('aria-checked', String((b.dataset.mode === 'suggestion') === diffOn)));
    rwBtns.forEach((b) => b.setAttribute('aria-checked', String((b.dataset.rw === 'rw') === isRw())));
    if (viewRev !== null) {
      banner.hidden = false;
      banner.innerHTML = '<b>View</b> of version ' + esc(revLabel(viewRev)) +
        '<span class="spacer"></span><span>double-click the text or R/W to edit (restores it as a new revision)</span>' +
        '<button type="button" class="small" data-act="now">Back to latest</button>';
    } else {
      banner.hidden = true;
      banner.innerHTML = '';
    }
    $('btnRestore').disabled = viewRev === null;
    if (!diffOn) diffStats.innerHTML = '';
    else { const st = editor.stats(); diffStats.innerHTML = '<span class="p">+' + nf(st.ins) + '</span> <span class="n">−' + nf(st.del) + '</span>'; }
    updateCpInfo();
  }

  function plRev(n) { return n === 1 ? 'revision' : 'revisions'; }

  // ---------- panel histórie (každá revízia zvlášť) ----------
  function refreshHistoryUi() {
    const N = doc.revisions.length;
    if (cpRev > N) cpRev = N;
    if (viewRev === null) histCursor = N;   // pri písaní je označená najnovšia verzia
    histCount.textContent = '(' + nf(N) + ' ' + plRev(N) + ')';
    renderList();
    updateCpInfo();
    updateStatus();
  }

  function renderList() {
    if (renaming !== null) return;          // neprekresľovať počas úpravy názvu
    const N = doc.revisions.length;
    const lo = Math.max(0, N - listLimit);
    const labels = new Map();
    for (const l of doc.labels) { if (!labels.has(l.rev)) labels.set(l.rev, []); labels.get(l.rev).push(l); }

    let html = '', lastDay = '';
    const item = (rev, t, top, snip, extraCls) => {
      const day = fmtDay(t);
      if (day !== lastDay) { html += '<li class="hist-day">' + esc(day) + '</li>'; lastDay = day; }
      const cls = ['hist-item'];
      if (extraCls) cls.push(extraCls);
      if (rev === cpRev) { cls.push('cp'); top += ' <span class="cp-badge">base</span>'; }
      if (rev === histCursor) cls.push('cursor');
      html += '<li class="' + cls.join(' ') + '" data-rev="' + rev + '" title="Click/↑↓: show · Enter: rename · double-click/Space: base">' +
        '<div class="hist-top">' + top + '</div>' +
        (snip ? '<div class="hist-snip">' + snip + '</div>' : '') + '</li>';
    };

    for (let n = N; n >= Math.max(1, lo + 1); n--) {
      const r = doc.revisions[n - 1];
      const labs = labels.get(n);
      let top = '<span class="hist-time">' + fmtTimeSec(r.t) + '</span><span class="hist-rev">rev. ' + nf(n) + '</span>' +
        '<span class="hist-stats">' + (r.i.length ? '<span class="p">+' + nf(r.i.length) + '</span> ' : '') +
        (r.d.length ? '<span class="n">−' + nf(r.d.length) + '</span>' : '') + '</span>';
      if (labs) top += labs.map((l) => ' <span class="hist-name" title="' + esc(l.name) + '">★ ' + esc(l.name) + '</span>').join('');
      const ins = oneLine(r.i, 80), del = oneLine(r.d, 80);
      const snip = (ins ? esc(ins) : '') + (del ? (ins ? ' ' : '') + '<span class="del">' + esc(del) + '</span>' : '') ||
        '<i>(spaces / line breaks)</i>';
      item(n, r.t, top, snip, labs ? 'label' : '');
    }
    if (lo > 0) {
      html += '<li><button type="button" class="small more" data-act="more">Show older (' + nf(lo) + ')</button></li>';
    } else {
      const labs = labels.get(0);
      let top = '<span class="hist-time">' + fmtTimeSec(doc.created) + '</span><span class="hist-rev">rev. 0</span><span class="hist-name">Start</span>';
      if (labs) top += labs.map((l) => ' <span class="hist-name">★ ' + esc(l.name) + '</span>').join('');
      item(0, doc.created, top, doc.initial ? esc(oneLine(doc.initial, 80)) : '<i>empty document</i>', 'label');
    }
    list.innerHTML = html;
  }

  function updateCpInfo() {
    cpInfo.textContent = revLabel(cpRev);
    vsInfo.hidden = !diffOn;
    const cpLab = doc.labels.find((l) => l.rev === cpRev);
    vsInfo.innerHTML = 'vs. <b>rev. ' + nf(cpRev) + (cpLab ? ' (' + esc(cpLab.name) + ')' : '') + '</b>';
    vsInfo.title = 'Base: ' + revLabel(cpRev);
  }

  // zobrazí verziu n vľavo; staršia verzia je vždy v móde View
  function setView(n) {
    flush();
    const N = doc.revisions.length;
    n = Math.max(0, Math.min(N, n));
    const wasPreview = viewRev !== null;
    viewRev = n >= N ? null : n;
    if (viewRev !== null && viewRev < N - listLimit) listLimit = N - viewRev + 50;
    if (viewRev !== null) {
      if (!wasPreview) { presentSegs = editor.getSegs(); presentSel = editor.knownSel(); }
      editor.setSegs(annotate(cpRev, viewRev));
    } else if (wasPreview) {
      editor.setSegs(presentSegs || annotate(cpRev, N), presentSel ? { caret: presentSel.focus } : undefined);
      presentSegs = null; presentSel = null;
    }
    editor.setReadOnly(!isRw());
    renderList();
    updateModeUi();
  }

  // výber verzie v histórii (klik, šípky): označí ju a hneď zobrazí
  function selectRev(rev) {
    setCursor(rev);
    if (rev !== (viewRev === null ? doc.revisions.length : viewRev)) setView(rev);
    setCursor(rev);
  }

  // prepnutie módu View / R/W
  function setRw(on) {
    if (on && viewRev !== null) {
      if (H.textAt(doc, viewRev) === doc.current) { rw = true; selectRev(doc.revisions.length); }
      else { rw = true; restoreView(); return; }
    } else {
      rw = on;
      editor.setReadOnly(!isRw());
      updateModeUi();
    }
    scheduleSave();
    if (isRw()) editor.focus();
  }

  function setCheckpoint(n) {
    flush();
    cpRev = Math.max(0, Math.min(doc.revisions.length, n));
    diffOn = true;
    const N = doc.revisions.length;
    if (viewRev === null) editor.setSegs(annotate(cpRev, N));
    else { editor.setSegs(annotate(cpRev, viewRev)); presentSegs = null; }
    toastStatus('Base: ' + revLabel(cpRev));
    editor.setMode('suggestion');
    renderList();
    updateModeUi();
    scheduleSave();
  }

  function setDiff(on) {
    flush();
    diffOn = on;
    editor.setMode(on ? 'suggestion' : 'final');
    updateModeUi();
    scheduleSave();
    if (isRw()) editor.focus();
  }

  function restoreView() {
    if (viewRev === null) return;
    flush();
    const text = H.textAt(doc, viewRev);
    const when = revLabel(viewRev);
    H.commit(doc, text, Date.now());
    viewRev = null;
    presentSegs = null; presentSel = null;
    rw = true;
    dirtySinceExport = true;
    editor.setReadOnly(false);
    editor.setSegs(annotate(cpRev, doc.revisions.length), { caret: 0, resetUndo: true });
    postEdit();
    scheduleSave();
    refreshHistoryUi();
    updateModeUi();
    editor.focus(0);
    toastStatus('Restored version ' + when + ' (as a new revision, nothing was lost).');
  }

  // ---------- aktívne okno: editor alebo prehliadač histórie ----------
  const editorCol = document.querySelector('.editor-col'), histPane = document.querySelector('.history');
  function setActivePane(p) {
    activePane = p;
    editorCol.classList.toggle('pane-active', p === 'editor');
    histPane.classList.toggle('pane-active', p === 'history');
  }
  // zobrazenie / skrytie panela histórie (pamätá sa v prehliadači)
  let histVisible = (vscode.getState() || {}).hist !== false;
  function setHistVisible(on) {
    histVisible = on;
    $('layout').classList.toggle('hist-hidden', !on);
    $('btnHist').setAttribute('aria-pressed', String(on));
    vscode.setState(Object.assign({}, vscode.getState() || {}, { hist: on }));
    if (!on && histPane.contains(document.activeElement)) editor.focus();
  }
  setHistVisible(histVisible);

  function focusHistory() {
    if (!histVisible) setHistVisible(true);
    flush();
    if (histCursor === null || !list.querySelector('.hist-item[data-rev="' + histCursor + '"]')) {
      setCursor(viewRev !== null ? viewRev : doc.revisions.length);
    }
    list.focus({ preventScroll: true });
  }
  function focusEditor() { editor.focus(); }

  function setCursor(rev) {
    histCursor = rev;
    list.querySelectorAll('.hist-item.cursor').forEach((x) => x.classList.remove('cursor'));
    const li = list.querySelector('.hist-item[data-rev="' + rev + '"]');
    if (li) { li.classList.add('cursor'); li.scrollIntoView({ block: 'nearest' }); }
  }

  function moveCursor(delta, absolute) {
    let items = [...list.querySelectorAll('.hist-item')];
    if (!items.length) return;
    let i = items.findIndex((li) => Number(li.dataset.rev) === histCursor);
    if (i < 0) i = 0;
    let j = absolute === 'first' ? 0 : absolute === 'last' ? items.length - 1 : i + delta;
    if (j > items.length - 1 && list.querySelector('[data-act="more"]')) {
      listLimit += LIST_PAGE;
      renderList();
      items = [...list.querySelectorAll('.hist-item')];
    }
    j = Math.max(0, Math.min(items.length - 1, j));
    selectRev(Number(items[j].dataset.rev));
  }

  // Enter / dvojklik: pomenovať alebo okomentovať verziu; prázdny text = bez mena
  function startRename(rev) {
    const li = list.querySelector('.hist-item[data-rev="' + rev + '"]');
    if (!li || renaming !== null) return;
    renaming = rev;
    const cur = (doc.labels.find((l) => l.rev === rev) || {}).name || '';
    const box = document.createElement('div');
    box.className = 'rename';
    box.innerHTML = '<input type="text" class="rename-input" spellcheck="false" placeholder="Name or comment (empty = unnamed)">' +
      '<span class="rename-hint">Enter saves · Esc cancels</span>';
    li.appendChild(box);
    const inp = box.querySelector('input');
    inp.value = cur;
    inp.focus();
    inp.select();
    inp.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); finishRename(inp.value, true); }
      else if (e.key === 'Escape') { e.preventDefault(); finishRename(null, false); }
    });
    inp.addEventListener('blur', () => { if (renaming === rev) finishRename(inp.value, true, true); });
  }

  function finishRename(value, save, fromBlur) {
    const rev = renaming;
    if (rev === null) return;
    renaming = null;
    if (save) {
      const name = (value || '').trim();
      const before = (doc.labels.find((l) => l.rev === rev) || {}).name || '';
      if (name !== before) {
        doc.labels = doc.labels.filter((l) => l.rev !== rev);
        if (name) doc.labels.push({ rev, name, t: Date.now() });
        dirtySinceExport = true;
        scheduleSave();
        toastStatus(name ? 'Version named: “' + name + '”' : 'Version is unnamed.');
      }
    }
    renderList();
    updateCpInfo();
    if (!fromBlur) list.focus({ preventScroll: true });
  }

  function addLabel() {
    focusHistory();
    startRename(histCursor);
  }

  // ---------- stavový riadok ----------
  let toastMsg = '', toastTimer = 0;
  function toastStatus(msg) {
    toastMsg = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastMsg = ''; updateStatus(); }, 5000);
    updateStatus();
  }

  function updateCaret(sel, liveText) {
    const t = liveText !== undefined ? liveText : editor.getText();
    const f = sel.focus;
    const ls = t.lastIndexOf('\n', f - 1) + 1;
    let line = 1;
    for (let i = t.indexOf('\n'); i !== -1 && i < f; i = t.indexOf('\n', i + 1)) line++;
    let txt = 'Line ' + nf(line) + ', column ' + nf(f - ls + 1);
    if (sel.end > sel.start) txt += ' · selected ' + nf(sel.end - sel.start);
    $('stCaret').textContent = txt;
  }

  function updateStatus() {
    const t = editor.getText();
    const words = (t.match(/[\p{L}\p{N}_]+/gu) || []).length;
    const lines = t ? t.split('\n').length : 1;
    $('stText').textContent = nf(t.length) + ' characters · ' + nf(words) + ' words · ' + nf(lines) + (lines === 1 ? ' line' : ' lines');
    $('stHist').textContent = nf(doc.revisions.length) + ' ' + plRev(doc.revisions.length) + ' since ' + fmtFull(doc.created);
    $('stSave').textContent = toastMsg || lastSaveError ||
      (!histFile ? 'history is kept only while open (untitled file)' :
        (lastSaved ? 'history saved to ' + histFile + ' ' + fmtTimeSec(lastSaved) : 'history: ' + histFile) +
        (dirtySinceExport ? ' · unsaved history changes (saved with the file)' : ''));
  }

  // ---------- udalosti ----------
  edEl.addEventListener('blur', flush);
  segBtns.forEach((b) => { b.onclick = () => setDiff(b.dataset.mode === 'suggestion'); });
  rwBtns.forEach((b) => { b.onclick = () => setRw(b.dataset.rw === 'rw'); });
  $('btnLabel').onclick = addLabel;
  $('btnHist').onclick = () => setHistVisible(!histVisible);

  $('btnSetCp').onclick = () => setCheckpoint(histCursor !== null ? histCursor : doc.revisions.length);
  $('btnRestore').onclick = restoreView;

  banner.addEventListener('click', (e) => {
    const act = e.target.dataset && e.target.dataset.act;
    if (act === 'now') selectRev(doc.revisions.length);
  });

  list.addEventListener('click', (e) => {
    if (e.target.closest('.rename')) return;
    const act = e.target.dataset && e.target.dataset.act;
    if (act === 'more') { listLimit += LIST_PAGE; renderList(); list.focus({ preventScroll: true }); return; }
    const li = e.target.closest('.hist-item');
    if (!li) return;
    selectRev(Number(li.dataset.rev));
    list.focus({ preventScroll: true });
  });
  list.addEventListener('dblclick', (e) => {
    const li = e.target.closest('.hist-item');
    if (li && !e.target.closest('.rename')) setCheckpoint(Number(li.dataset.rev));
  });

  list.addEventListener('keydown', (e) => {
    if (renaming !== null) return;
    if (e.key === 'ArrowUp') { e.preventDefault(); moveCursor(-1); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); moveCursor(1); }
    else if (e.key === 'PageUp') { e.preventDefault(); moveCursor(-10); }
    else if (e.key === 'PageDown') { e.preventDefault(); moveCursor(10); }
    else if (e.key === 'Home') { e.preventDefault(); moveCursor(0, 'first'); }
    else if (e.key === 'End') { e.preventDefault(); moveCursor(0, 'last'); }
    else if (e.key === 'Enter') { e.preventDefault(); if (histCursor !== null) startRename(histCursor); }
    else if (e.key === ' ') { e.preventDefault(); if (histCursor !== null) setCheckpoint(histCursor); }
    else if (e.key === 'Escape') { e.preventDefault(); focusEditor(); }
  });

  // Esc v editore prepne do histórie; aktívne okno sa určuje podľa fokusu
  edEl.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); focusHistory(); }
  });
  // dvojklik do textu v móde View -> R/W
  edEl.addEventListener('dblclick', () => { if (!isRw()) setRw(true); });
  editorCol.addEventListener('focusin', () => setActivePane('editor'));
  histPane.addEventListener('focusin', () => setActivePane('history'));
  list.addEventListener('focus', () => {
    if (histCursor === null || !list.querySelector('.hist-item[data-rev="' + histCursor + '"]')) {
      setCursor(viewRev !== null ? viewRev : doc.revisions.length);
    }
  });

  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.shiftKey && e.key.toLowerCase() === 'h') { e.preventDefault(); setHistVisible(!histVisible); }
    else if (mod && e.shiftKey && e.key.toLowerCase() === 'm') { e.preventDefault(); setDiff(!diffOn); }
  });
  // klávesy, ktoré spracoval editor (⌘Z, ⌘B, šípky, Tab…), neposielať ďalej do VS Code
  document.addEventListener('keydown', (e) => { if (e.defaultPrevented) e.stopPropagation(); });

  // ---------- zmena súboru mimo editora (iný editor, Claude Code, git, Undo vo VS Code) ----------
  function onExternal(text) {
    if (!doc) return;
    flush();
    const cur = doc.current;
    if (text === cur) return;
    let p = 0;
    const n = Math.min(cur.length, text.length);
    while (p < n && cur[p] === text[p]) p++;
    let e1 = cur.length, e2 = text.length;
    while (e1 > p && e2 > p && cur[e1 - 1] === text[e2 - 1]) { e1--; e2--; }
    const r = { p, d: cur.slice(p, e1), i: text.slice(p, e2) };
    const adj = (x) => (x <= p ? x : x >= e1 ? x + r.i.length - r.d.length : p + r.i.length);
    H.commit(doc, text, Date.now());
    dirtySinceExport = true;
    if (viewRev === null) {
      const s = editor.knownSel();
      editor.setSegs(T.applyRevision(editor.getSegs(), r, D.diffText), s ? { caret: adj(s.focus) } : undefined);
    } else {
      presentSegs = presentSegs ? T.applyRevision(presentSegs, r, D.diffText) : null;
      if (presentSel) presentSel = { anchor: adj(presentSel.anchor), focus: adj(presentSel.focus) };
    }
    scheduleSave();
    refreshHistoryUi();
    updateModeUi();
  }

  function init(m) {
    let d = null, note = '';
    if (m.hist) {
      try {
        d = H.parse(m.hist);
        const err = H.verify(d);
        if (err) note = 'Warning: ' + err;
      } catch (e) {
        d = null;
        note = m.histFile + ' could not be read (' + e.message + '); a backup will be made on save.';
        vscode.postMessage({ type: 'histBroken' });
      }
    }
    if (!d) d = H.create(m.text, m.name);
    d.name = m.name;
    doc = d;
    histFile = m.histFile;
    if (doc.current !== m.text) {
      H.commit(doc, m.text, Date.now());
      dirtySinceExport = true;
      note = note || 'The file was changed outside MDhist; the change is recorded as a new revision.';
    }
    const st = vscode.getState() || {};
    cpRev = Math.min(st.cpRev || 0, doc.revisions.length);
    diffOn = !!st.diffOn;
    rw = st.rw !== false;
    editor.setMode(diffOn ? 'suggestion' : 'final');
    editor.setSegs(annotate(cpRev, doc.revisions.length), { resetUndo: true, caret: 0 });
    editor.setReadOnly(!isRw());
    refreshHistoryUi();
    updateModeUi();
    if (isRw()) editor.focus(0);
    updateCaret({ start: 0, end: 0, focus: 0 });
    if (note) toastStatus(note);
  }

  window.addEventListener('message', (ev) => {
    const m = ev.data || {};
    if (m.type === 'init') init(m);
    else if (m.type === 'external') onExternal(m.text);
    else if (m.type === 'flush') { flush(); saveLocal(!!m.save); }
    else if (m.type === 'saved') { lastSaved = m.t; dirtySinceExport = false; lastSaveError = null; updateStatus(); }
  });

  // ---------- štart: text a históriu pošle rozšírenie ----------
  vscode.postMessage({ type: 'ready' });
})();
