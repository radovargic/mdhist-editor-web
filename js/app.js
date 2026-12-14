/* Markdown editor s históriou, verzia 7 – hlavná logika UI. */
(function () {
  'use strict';

  const H = window.MdHistory, T = window.MdTrack, D = window.MdDiff;
  const APP_VERSION = '7.9';
  document.title = 'MDhist v' + APP_VERSION;   // titulok okna / karty s verziou
  document.getElementById('stVer').textContent = 'MDhist v' + APP_VERSION;
  const STORE_KEY = 'mdhist-editor-v7:doc';
  const IDLE_MS = 1200;      // po tejto pauze v písaní sa uloží revízia
  const MAX_PENDING_MS = 8000;
  const LIST_PAGE = 300;

  const $ = (id) => document.getElementById(id);
  const edEl = $('ed'), banner = $('banner');
  const list = $('histList'), histCount = $('histCount');
  const segBtns = document.querySelectorAll('.seg [data-mode]'), rwBtns = document.querySelectorAll('.seg [data-rw]'), vsInfo = $('vsInfo'), cpInfo = $('cpInfo'), docName = $('docName'), diffStats = $('diffStats');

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

  // V artefakte (claude.ai) je sťahovanie cez <a download> zablokované – ukladá sa cez schopnosť "downloads".
  // Prípona .mdhist tam nie je povolená, preto sa história ukladá ako .mdhist.json.
  const inArtifact = !!(window.claude && typeof window.claude.use === 'function');
  let dlApi = null;
  if (inArtifact) {
    try { window.claude.use('downloads').then((x) => { dlApi = x; }).catch(() => {}); } catch (e) { /* nedostupné */ }
  }
  // V nainštalovanej aplikácii na macOS (povolenie full-access) sa ukladá priamo na disk – fsApi je potom desktop API.
  let fsApi = null;
  let menuMode = false;   // New/Open/Save sú v menu aplikácie (macOS), nie v paneli
  let histPath = null, mdPath = null;   // súbor .mdhist / .md, s ktorým je dokument spojený
  const histExt = () => (inArtifact && !fsApi ? '.mdhist.json' : '.mdhist');
  const DL_ERR = {
    declined: 'Download cancelled.',
    rate_limited: 'Another download is waiting for confirmation – try again in a moment.',
    host_unavailable: 'This app cannot save files here – open the page in a browser or on a computer.',
  };

  // vráti Promise<boolean> – true, ak sa súbor uložil
  async function download(name, text, type) {
    if (inArtifact) {
      if (!dlApi) { toastStatus('Saving files is not available in this view.'); return false; }
      try { await dlApi.save({ filename: name, data: text }); return true; }
      catch (e) {
        toastStatus(DL_ERR[e && e.code] || ('Download failed' + (e && e.message ? ': ' + e.message : '.')));
        return false;
      }
    }
    const blob = new Blob([text], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    return true;
  }

  // vlastný dialóg namiesto confirm/alert (v artefakte sú zablokované)
  const dlg = $('dlg'), dlgMsg = $('dlgMsg'), dlgYes = $('dlgYes'), dlgNo = $('dlgNo');
  let dlgResolve = null;
  function closeDlg(val) {
    if (!dlgResolve) return;
    const r = dlgResolve; dlgResolve = null;
    dlg.hidden = true;
    r(val);
  }
  function ask(msg, okOnly) {
    if (dlgResolve) closeDlg(false);
    dlgMsg.textContent = msg;
    dlgNo.hidden = !!okOnly;
    dlgYes.textContent = okOnly ? 'OK' : 'Continue';
    dlg.hidden = false;
    dlgYes.focus();
    return new Promise((res) => { dlgResolve = res; });
  }
  const notify = (msg) => ask(msg, true);
  dlgYes.onclick = () => closeDlg(true);
  dlgNo.onclick = () => closeDlg(false);
  dlg.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') { e.preventDefault(); closeDlg(false); }
  });
  function safeName() { return (doc.name || 'document').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'document'; }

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
    if (viewRev !== null) return false;
    const text = editor.getText();
    if (text === doc.current) return false;
    H.commit(doc, text, Date.now());
    dirtySinceExport = true;
    scheduleSave();
    refreshHistoryUi();
    return true;
  }

  function onInput() {
    const now = Date.now();
    if (!pendingSince) pendingSince = now;
    clearTimeout(flushTimer);
    if (now - pendingSince > MAX_PENDING_MS) flush();
    else flushTimer = setTimeout(flush, IDLE_MS);
    updateStatus();
  }

  // ---------- lokálne ukladanie ----------
  function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(saveLocal, 400); }
  function saveLocal() {
    clearTimeout(saveTimer);
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ doc, cpRev, diffOn, rw, dirtySinceExport, histPath, mdPath }));
      lastSaved = Date.now(); lastSaveError = null;
    } catch (e) {
      lastSaveError = 'Local save failed (history too large?) – save the .mdhist file.';
    }
    updateStatus();
  }
  function loadLocal() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return false;
      const st = JSON.parse(raw);
      const d = H.parse(JSON.stringify(st.doc));
      const err = H.verify(d);
      if (err) console.warn('Lokálna história:', err);
      doc = d;
      cpRev = Math.min(st.cpRev || 0, doc.revisions.length);
      diffOn = !!st.diffOn;
      rw = st.rw !== false;
      dirtySinceExport = !!st.dirtySinceExport;
      histPath = typeof st.histPath === 'string' ? st.histPath : null;
      mdPath = typeof st.mdPath === 'string' ? st.mdPath : null;
      return true;
    } catch (e) {
      console.warn('Nepodarilo sa načítať lokálny dokument', e);
      return false;
    }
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
  const UI_KEY = 'mdhist-editor-v7:ui';
  let histVisible = true;
  try { histVisible = (JSON.parse(localStorage.getItem(UI_KEY) || '{}').hist) !== false; } catch (e) { /* predvolené */ }
  function setHistVisible(on) {
    histVisible = on;
    $('layout').classList.toggle('hist-hidden', !on);
    $('btnHist').setAttribute('aria-pressed', String(on));
    try { localStorage.setItem(UI_KEY, JSON.stringify({ hist: on })); } catch (e) { /* nevadí */ }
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

  // ---------- súbory ----------
  function loadDoc(d) {
    doc = d;
    viewRev = null; cpRev = 0; diffOn = false; rw = true; dirtySinceExport = false; listLimit = LIST_PAGE;
    histPath = null; mdPath = null;
    docName.value = doc.name;
    presentSegs = null; presentSel = null;
    edEl.scrollTop = 0;
    editor.setReadOnly(false);
    editor.setMode('final');
    editor.setSegs(annotate(cpRev, doc.revisions.length), { caret: 0, resetUndo: true });
    refreshHistoryUi();
    updateModeUi();
    saveLocal();
    editor.focus(0);
  }

  async function confirmReplace() {
    flush();
    if (!doc.revisions.length && !doc.current) return true;
    if (!dirtySinceExport) return true;
    return ask('The current document and its history will be replaced.\nUnsaved changes (' + histExt() + ') will be lost. Continue?');
  }

  async function openText(name, text) {
    const base = name.replace(/(\.mdhist)?\.(mdhist|md|markdown|txt|json)$/i, '');
    let parsed = null;
    if (/\.(mdhist|json)$/i.test(name) || /^\s*\{/.test(text)) {
      try { parsed = H.parse(text); } catch (e) {
        if (/\.mdhist(\.json)?$/i.test(name)) { notify('Could not open the file: ' + e.message); return false; }
      }
    }
    if (!(await confirmReplace())) return false;
    if (parsed) {
      const err = H.verify(parsed);
      if (err) notify('Warning: ' + err + '\nThe saved current text will be shown; part of the history may be unreliable.');
      parsed.name = base;   // názov dokumentu = názov otvoreného súboru
      loadDoc(parsed);
      toastStatus('History loaded: ' + nf(doc.revisions.length) + ' ' + plRev(doc.revisions.length) + '.');
      return 'hist';
    } else {
      loadDoc(H.create(text.replace(/\r\n?/g, '\n'), base));
      toastStatus('Text loaded; history starts from this state.');
      return 'text';
    }
  }

  function openFile(file) {
    const reader = new FileReader();
    reader.onload = () => openText(file.name, String(reader.result));
    reader.readAsText(file, 'utf-8');
  }

  // ---------- súbory priamo na disku (nainštalovaná aplikácia, macOS) ----------
  const dirOf = (p) => p.slice(0, p.lastIndexOf('/')) || '/';
  const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);
  const asStr = (x) => '"' + String(x).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  const lastDir = () => (histPath || mdPath ? dirOf(histPath || mdPath) : null);

  // spustí AppleScript; vráti výstup, null pri zrušení dialógu
  function osa(script) {
    return new Promise((resolve, reject) => {
      const pr = fsApi.childProcess.spawn('osascript', ['-e', script]);
      let out = '', err = '';
      pr.stdout.on('data', (c) => { out += c; });
      pr.stderr.on('data', (c) => { err += c; });
      pr.on('error', reject);
      pr.on('close', (code) => {
        if (code === 0) resolve(out.replace(/\n$/, ''));
        else if (/-128/.test(err)) resolve(null);
        else reject(new Error(err.trim() || 'osascript exited with ' + code));
      });
    });
  }
  const inDir = (dir) => (dir ? ' default location (POSIX file ' + asStr(dir) + ')' : '');
  const pickOpen = () => osa('POSIX path of (choose file with prompt "Open .md or .mdhist"' + inDir(lastDir()) + ')');
  const pickSave = (prompt, name) => osa('POSIX path of (choose file name with prompt ' + asStr(prompt) + ' default name ' + asStr(name) + inDir(lastDir()) + ')');

  // chyba prístupu k disku: bez povolenia sa vráti k sťahovaniu
  function fsFail(e) {
    const m = String(e && e.message || e);
    if (/^EPERM/.test(m)) {
      fsApi = null;
      updateFileUi();
      toastStatus('Access to files was not allowed – files are downloaded instead.');
    } else notify('File operation failed: ' + m);
    return false;
  }

  async function openNative() {
    let p, text;
    try {
      p = await pickOpen();
      if (!p) return;
      text = await fsApi.fs.readFile(p, 'utf8');
    } catch (e) { return fsFail(e); }
    const kind = await openText(baseOf(p), text);
    if (!kind) return;
    if (kind === 'hist') histPath = p; else mdPath = p;
    saveLocal();
  }

  async function writeTo(p, text) {
    await fsApi.fs.writeFile(p, text, 'utf8');
  }

  async function saveHistNative(asNew) {
    flush();
    let p = histPath;
    try {
      if (!p || asNew) {
        p = await pickSave('Save the text with its full history', safeName() + '.mdhist');
        if (!p) return false;
        if (!/\.(mdhist|json)$/i.test(p)) {
          p += '.mdhist';
          if (await fsApi.fs.exists(p) && !(await ask('File ' + baseOf(p) + ' already exists.\nReplace it?'))) return false;
        }
      }
      await writeTo(p, H.serialize(doc));
    } catch (e) { return fsFail(e); }
    histPath = p;
    dirtySinceExport = false;
    saveLocal();
    toastStatus('Saved ' + p);
    return true;
  }

  async function saveMdNative() {
    flush();
    let p = mdPath;
    try {
      if (!p) {
        p = await pickSave('Save the current text as Markdown', safeName() + '.md');
        if (!p) return false;
      }
      await writeTo(p, doc.current);
    } catch (e) { return fsFail(e); }
    mdPath = p;
    saveLocal();
    toastStatus('Saved ' + p);
    return true;
  }

  function updateFileUi() {
    const nat = !!fsApi;
    $('fileGroup').hidden = menuMode && nat;
    $('btnSaveAs').hidden = !nat;
    $('btnSaveHist').textContent = nat ? 'Save' : 'Save .mdhist';
    $('btnSaveHist').title = nat
      ? 'Save the text with its full history to ' + (histPath ? histPath : 'a .mdhist file') + ' (Ctrl/⌘+S)'
      : 'Download the text with its full history as .mdhist (Ctrl/⌘+S)';
    $('btnExportMd').title = nat ? 'Save the current text as .md' + (mdPath ? ' to ' + mdPath : '') : 'Download the current text as .md';
    docName.title = nat && histPath ? histPath : '';
  }

  function exportMd() {
    if (fsApi) return saveMdNative();
    flush();
    download(safeName() + '.md', doc.current, 'text/markdown;charset=utf-8');
  }

  async function saveHist(asNew) {
    if (fsApi) return saveHistNative(asNew === true);
    flush();
    const fname = safeName() + histExt();
    if (!(await download(fname, H.serialize(doc), 'application/json;charset=utf-8'))) return;
    dirtySinceExport = false;
    saveLocal();
    toastStatus('Downloaded ' + fname);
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
      (lastSaved ? 'autosaved in browser ' + fmtTimeSec(lastSaved) : '') +
      (dirtySinceExport ? (fsApi ? ' · unsaved changes' : ' · .mdhist not downloaded yet') : '');
    if (fsApi) updateFileUi();
  }

  // ---------- udalosti ----------
  edEl.addEventListener('blur', flush);
  docName.addEventListener('input', () => { doc.name = docName.value; scheduleSave(); });

  async function newDoc() { if (await confirmReplace()) loadDoc(H.create('', 'document')); }
  function openAny() { if (fsApi) openNative(); else $('fileInput').click(); }
  $('btnNew').onclick = newDoc;
  $('btnOpen').onclick = openAny;
  $('btnSaveAs').onclick = () => saveHist(true);
  $('fileInput').onchange = (e) => { const f = e.target.files[0]; if (f) openFile(f); e.target.value = ''; };
  $('btnExportMd').onclick = exportMd;
  $('btnSaveHist').onclick = () => saveHist();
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
    if (menuMode && mod && /^[sone]$/i.test(e.key)) return;   // tieto skratky obsluhuje menu aplikácie
    if (mod && e.shiftKey && e.key.toLowerCase() === 's') { e.preventDefault(); saveHist(true); }
    else if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); saveHist(); }
    else if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); $('btnOpen').click(); }
    else if (mod && e.shiftKey && e.key.toLowerCase() === 'h') { e.preventDefault(); setHistVisible(!histVisible); }
    else if (mod && e.shiftKey && e.key.toLowerCase() === 'm') { e.preventDefault(); setDiff(!diffOn); }
  });

  // drag & drop súborov
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { if (e.dataTransfer.types.includes('Files')) { dragDepth++; $('dropHint').hidden = false; } });
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('dropHint').hidden = true; } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault(); dragDepth = 0; $('dropHint').hidden = true;
    const f = e.dataTransfer.files[0];
    if (f) openFile(f);
  });

  window.addEventListener('beforeunload', () => { flush(); saveLocal(); });
  document.addEventListener('visibilitychange', () => { if (document.hidden) { flush(); saveLocal(); } });

  // ---------- desktopová aplikácia (Claude desktop) ----------
  function drawIcon() {
    const c = document.createElement('canvas');
    c.width = c.height = 256;
    const g = c.getContext('2d');
    const r = 52, x = 16, y = 16, w = 224, h = 224;
    g.beginPath();
    g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
    const grad = g.createLinearGradient(0, y, 0, y + h);
    grad.addColorStop(0, '#3b6fc6'); grad.addColorStop(1, '#244c93');
    g.fillStyle = grad; g.fill();
    g.fillStyle = '#ffffff';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = '700 96px Menlo, "SF Mono", monospace';
    g.fillText('MD', 128, 112);
    g.fillStyle = 'rgba(255,255,255,.75)';
    g.font = '400 42px Menlo, "SF Mono", monospace';
    g.fillText('hist', 128, 182);
    return c.toDataURL('image/png');
  }

  if (inArtifact) {
    (async () => {
      let desktop = null;
      try { desktop = await window.claude.use('desktop'); } catch (e) { return; }
      if (!desktop) return;
      if (desktop.app && desktop.app.dock) {
        // beží v okne nainštalovanej aplikácie
        desktop.app.dock.setIcon(drawIcon()).catch((e) => console.warn('Ikona aplikácie:', e));
        // priame ukladanie na disk: len macOS (dialógy cez osascript) a len ak povolenie nie je odmietnuté
        try {
          if (desktop.fs && desktop.childProcess && (await desktop.os.platform()) === 'darwin') {
            const st = await desktop.permissions.state('full-access');
            if (st === 'granted' || st === 'prompt') { fsApi = desktop; updateFileUi(); updateStatus(); }
          }
        } catch (e) { console.warn('Súbory na disku nie sú dostupné:', e); }
        // New / Open / Save v menu aplikácie (len macOS, Windows menu bar nemá)
        try {
          if ((await desktop.os.platform()) === 'darwin') {
            await desktop.Menu.setApplicationMenu([
              { label: 'File', submenu: [
                { label: 'New', accelerator: 'CmdOrCtrl+N', click: () => { newDoc(); } },
                { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: () => { openAny(); } },
                { type: 'separator' },
                { label: 'Save', accelerator: 'CmdOrCtrl+S', click: () => { saveHist(); } },
                { label: 'Save As…', accelerator: 'CmdOrCtrl+Shift+S', click: () => { saveHist(true); } },
                { type: 'separator' },
                { label: 'Save as Markdown (.md)', accelerator: 'CmdOrCtrl+E', click: () => { exportMd(); } },
              ] },
              { role: 'editMenu' },
              { label: 'View', submenu: [
                { label: 'History Bar', click: () => { setHistVisible(!histVisible); } },
                { label: 'Clean / Base Diff', click: () => { setDiff(!diffOn); } },
              ] },
              { role: 'windowMenu' },
            ]);
            menuMode = true;
            updateFileUi();
          }
        } catch (e) { console.warn('Menu aplikácie:', e); }
        return;
      }
      const btn = $('btnInstall');
      const offer = (state) => {
        if (state === 'opened' || state === 'cancelled') return;
        const open = state === 'installed' && desktop.install.open;
        if (open || state === 'available') {
          btn.hidden = false;
          btn.textContent = open ? 'Open app' : 'Install as app';
          btn.onclick = () => desktop.install[open ? 'open' : 'request']().then(offer, (e) => toastStatus('Install failed: ' + (e && e.message || e)));
        } else {
          btn.hidden = true;
        }
      };
      try { offer(await desktop.install.state()); } catch (e) { /* nedostupné */ }
    })();
  }

  // ---------- štart ----------
  if (!loadLocal()) doc = H.create('', 'document');
  docName.value = doc.name;
  editor.setMode(diffOn ? 'suggestion' : 'final');
  editor.setSegs(annotate(cpRev, doc.revisions.length), { resetUndo: true });
  editor.setReadOnly(!isRw());
  refreshHistoryUi();
  updateModeUi();
  editor.focus(doc.current.length);
  updateCaret({ start: doc.current.length, end: doc.current.length, focus: doc.current.length });
})();
