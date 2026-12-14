/* MDhist – Markdown editor s históriou, hlavná logika UI.
   Beží v troch prostrediach:
   - webová stránka (GitHub Pages): súbory sa otvárajú výberom / pretiahnutím a ukladajú stiahnutím;
   - natívna macOS aplikácia (macos/, WKWebView): súbory priamo na disku cez window.webkit.messageHandlers.mdhist;
   - Claude artefakt / jeho desktop aplikácia: sťahovanie cez "downloads", disk cez schopnosť "desktop".
   V oboch desktopových variantoch je dokument dvojica súborov <meno>.md + <meno>.mdhist
   (Quarto: <meno>.qmd + <meno>.qmdhist) a ⌘S zapíše oba. */
(function () {
  'use strict';

  const H = window.MdHistory, T = window.MdTrack, D = window.MdDiff;
  const APP_VERSION = '8.1';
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
  // Natívna macOS aplikácia (macos/MDhist): most do Swiftu, každé volanie vracia Promise.
  const nativeMac = !!(window.MDHIST_NATIVE && window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.mdhist);
  const nat = (cmd, args) => window.webkit.messageHandlers.mdhist.postMessage(Object.assign({ cmd }, args || {}));

  // disk = prístup k súborom na disku (natívna aplikácia alebo Claude desktop s full-access), null = sťahovanie
  let disk = null;
  let menuMode = false;   // New/Open/Save sú v menu aplikácie (macOS), nie v paneli
  let mdPath = null;      // dokument = <meno>.md a vedľa neho <meno>.mdhist
  let diskMtime = 0;      // čas zmeny .md na disku, keď sme ho naposledy čítali / zapisovali
  let diskEol = '\n';     // konce riadkov pôvodného .md (CRLF sa zachová)
  let histBroken = false; // .mdhist sa nedal načítať – pred prepísaním sa zazálohuje ako .mdhist.bak
  let lastDiskSave = 0;
  let docExt = 'md';      // 'md' alebo 'qmd' (Quarto); určuje aj príponu histórie .mdhist / .qmdhist
  const TEXT_EXT = /\.(md|markdown|qmd|txt)$/i;
  const HIST_FILE = /\.q?mdhist(\.json)?$/i;
  const histExtFor = (ext) => (ext === 'qmd' ? '.qmdhist' : '.mdhist');
  const histExt = () => histExtFor(docExt) + (inArtifact && !disk ? '.json' : '');
  const stripExt = (p) => p.replace(/\.q?mdhist\.json$/i, '').replace(/\.(q?mdhist|md|markdown|qmd|txt|json)$/i, '');
  const extOf = (p) => (/\.(qmd|qmdhist(\.json)?)$/i.test(p) ? 'qmd' : 'md');
  const mdPathFor = (p) => (TEXT_EXT.test(p) ? p : stripExt(p) + '.' + extOf(p));
  const histPathFor = (md) => stripExt(md) + histExtFor(extOf(md));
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
  const dlg = $('dlg'), dlgMsg = $('dlgMsg'), dlgYes = $('dlgYes'), dlgNo = $('dlgNo'), dlgAlt = $('dlgAlt');
  let dlgResolve = null;
  function closeDlg(val) {
    if (!dlgResolve) return;
    const r = dlgResolve; dlgResolve = null;
    dlg.hidden = true;
    r(val);
  }
  // ask(text) -> true/false; ask(text, true) = len OK;
  // ask(text, {yes, no, alt}) -> true / false / 'alt' (tretie tlačidlo, napr. Don't Save)
  function ask(msg, opt) {
    if (dlgResolve) closeDlg(false);
    const o = opt === true ? { yes: 'OK', no: null } : Object.assign({ yes: 'Continue', no: 'Cancel', alt: null }, opt || {});
    dlgMsg.textContent = msg;
    dlgYes.textContent = o.yes;
    dlgNo.hidden = !o.no; dlgNo.textContent = o.no || '';
    dlgAlt.hidden = !o.alt; dlgAlt.textContent = o.alt || '';
    dlg.hidden = false;
    dlgYes.focus();
    return new Promise((res) => { dlgResolve = res; });
  }
  const notify = (msg) => ask(msg, true);
  dlgYes.onclick = () => closeDlg(true);
  dlgNo.onclick = () => closeDlg(false);
  dlgAlt.onclick = () => closeDlg('alt');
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
  let discarded = false;   // „Don't Save“ pri zatvorení natívnej aplikácie: lokálna kópia sa zahodí
  function saveLocal() {
    clearTimeout(saveTimer);
    if (discarded) return;
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ doc, cpRev, diffOn, rw, dirtySinceExport, mdPath, docExt, diskMtime, diskEol, histBroken }));
      lastSaved = Date.now(); lastSaveError = null;
    } catch (e) {
      lastSaveError = 'Local save failed (history too large?) – save the ' + histExtFor(docExt) + ' file.';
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
      mdPath = typeof st.mdPath === 'string' ? st.mdPath : (typeof st.histPath === 'string' ? mdPathFor(st.histPath) : null);
      docExt = st.docExt === 'qmd' ? 'qmd' : (mdPath ? extOf(mdPath) : 'md');
      diskMtime = st.diskMtime || 0;
      diskEol = st.diskEol === '\r\n' ? '\r\n' : '\n';
      histBroken = !!st.histBroken;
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
  // file = { mdPath, mtime, eol, histBroken } pri dokumente spojenom so súbormi na disku, { ext } bez cesty
  function loadDoc(d, file) {
    doc = d;
    viewRev = null; cpRev = 0; diffOn = false; rw = true; dirtySinceExport = false; listLimit = LIST_PAGE;
    mdPath = file && file.mdPath ? file.mdPath : null;
    docExt = file && file.ext ? file.ext : mdPath ? extOf(mdPath) : 'md';
    diskMtime = file ? file.mtime || 0 : 0;
    diskEol = file && file.eol === '\r\n' ? '\r\n' : '\n';
    histBroken = !!(file && file.histBroken);
    lastDiskSave = 0;
    docName.value = doc.name;
    presentSegs = null; presentSel = null;
    edEl.scrollTop = 0;
    editor.setReadOnly(false);
    editor.setMode('final');
    editor.setSegs(annotate(cpRev, doc.revisions.length), { caret: 0, resetUndo: true });
    refreshHistoryUi();
    updateModeUi();
    saveLocal();
    updateFileUi();
    editor.focus(0);
  }

  // pred nahradením dokumentu: v desktop verzii Save / Don't Save / Cancel, na webe upozornenie
  async function confirmReplace() {
    flush();
    if (!dirtySinceExport) return true;
    if (!doc.revisions.length && !doc.current && !mdPath) return true;
    if (disk) {
      const r = await ask('Do you want to save the changes made to “' + docTitle() + '”?\n' +
        'The text (.' + docExt + ') and its history (' + histExtFor(docExt) + ') will be saved.', { yes: 'Save', no: 'Cancel', alt: 'Don’t Save' });
      if (r === true) return saveDoc(false);
      return r === 'alt';
    }
    return ask('The current document and its history will be replaced.\nUnsaved changes (' + histExt() + ') will be lost. Continue?');
  }

  // otvorenie súboru bez cesty (web: výber súboru, pretiahnutie)
  async function openText(name, text) {
    const base = stripExt(name), ext = extOf(name);
    let parsed = null;
    if (HIST_FILE.test(name) || /\.json$/i.test(name) || /^\s*\{/.test(text)) {
      try { parsed = H.parse(text); } catch (e) {
        if (HIST_FILE.test(name)) { notify('Could not open the file: ' + e.message); return false; }
      }
    }
    if (!(await confirmReplace())) return false;
    if (parsed) {
      const err = H.verify(parsed);
      if (err) notify('Warning: ' + err + '\nThe saved current text will be shown; part of the history may be unreliable.');
      parsed.name = base;   // názov dokumentu = názov otvoreného súboru
      loadDoc(parsed, { ext });
      toastStatus('History loaded: ' + nf(doc.revisions.length) + ' ' + plRev(doc.revisions.length) + '.');
      return 'hist';
    } else {
      loadDoc(H.create(text.replace(/\r\n?/g, '\n'), base), { ext });
      toastStatus('Text loaded; history starts from this state.');
      return 'text';
    }
  }

  function openFile(file) {
    const reader = new FileReader();
    reader.onload = () => openText(file.name, String(reader.result));
    reader.readAsText(file, 'utf-8');
  }

  // ---------- súbory priamo na disku (natívna aplikácia, Claude desktop) ----------
  const dirOf = (p) => p.slice(0, p.lastIndexOf('/')) || '/';
  const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);
  const asStr = (x) => '"' + String(x).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  const lastDir = () => (mdPath ? dirOf(mdPath) : null);
  const docTitle = () => (mdPath ? baseOf(mdPath) : (doc.name || 'Untitled'));
  const normText = (t) => t.replace(/\r\n?/g, '\n');
  const isMissing = (e) => /^ENOENT/.test(String(e && e.message || e));

  // natívna macOS aplikácia: všetko robí Swift (macos/MDhist/main.swift)
  function macDisk() {
    return {
      kind: 'mac',
      pickOpen: (dir) => nat('pickOpen', { dir }),
      pickSave: (name, dir) => nat('pickSave', { name, dir, ext: extOf(name) }),
      read: (p) => nat('read', { path: p }),             // -> {text, mtime}
      stat: (p) => nat('stat', { path: p }),             // -> {mtime} | null
      write: (p, text) => nat('write', { path: p, text }), // -> {mtime}
      copy: (p, to) => nat('copy', { path: p, to }),
      reveal: (p) => nat('reveal', { path: p }),
    };
  }

  // Claude desktop (artefakt nainštalovaný ako aplikácia, povolenie full-access); dialógy cez osascript
  function claudeDisk(desktop) {
    const osa = (script) => new Promise((resolve, reject) => {
      const pr = desktop.childProcess.spawn('osascript', ['-e', script]);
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
    const inDir = (dir) => (dir ? ' default location (POSIX file ' + asStr(dir) + ')' : '');
    const mtimeOf = async (p) => (await desktop.fs.stat(p)).mtimeMs;
    return {
      kind: 'claude',
      pickOpen: (dir) => osa('POSIX path of (choose file with prompt "Open .md, .qmd, .mdhist or .qmdhist"' + inDir(dir) + ')'),
      pickSave: (name, dir) => osa('POSIX path of (choose file name with prompt ' +
        asStr('Save the text (.md or .qmd); its history is saved next to it (.mdhist / .qmdhist)') + ' default name ' + asStr(name) + inDir(dir) + ')'),
      read: async (p) => ({ text: await desktop.fs.readFile(p, 'utf8'), mtime: await mtimeOf(p) }),
      stat: async (p) => { try { return { mtime: await mtimeOf(p) }; } catch (e) { if (isMissing(e)) return null; throw e; } },
      write: async (p, text) => { await desktop.fs.writeFile(p, text, 'utf8'); return { mtime: await mtimeOf(p) }; },
      copy: (p, to) => desktop.fs.copyFile(p, to),
      reveal: (p) => desktop.shell.showItemInFolder(p),
    };
  }

  async function readMaybe(p) {
    try { return await disk.read(p); } catch (e) { if (isMissing(e)) return null; throw e; }
  }

  // chyba prístupu k disku; v Claude desktop bez povolenia sa vráti k sťahovaniu
  function fsFail(e) {
    const m = String(e && e.message || e);
    if (/^EPERM/.test(m) && disk && disk.kind === 'claude') {
      disk = null;
      updateFileUi();
      toastStatus('Access to files was not allowed – files are downloaded instead.');
    } else notify('File operation failed: ' + m);
    return false;
  }

  // operácie, ktoré menia otvorený dokument, idú po jednej (Finder môže poslať súbor kedykoľvek)
  let fileOps = Promise.resolve();
  function serial(fn) {
    const r = fileOps.then(fn, fn);
    fileOps = r.catch(() => {});
    return r;
  }

  // otvorí .md alebo .mdhist z disku (Open…, Finder, pretiahnutie): načíta oba súbory dvojice a zosúladí ich
  function openPath(p) {
    return serial(async () => {
      if (!disk) return false;
      try {
        flush();
        const md = mdPathFor(p);
        if (mdPath && md === mdPath) { await checkDisk(true); return true; }   // ten istý dokument: len kontrola disku
        if (!(await confirmReplace())) return false;
        return await loadFromDisk(md, p);
      } catch (e) { return fsFail(e); }
    });
  }

  async function loadFromDisk(md, requested, keep) {
    const hp = histPathFor(md);
    const mdF = await readMaybe(md);
    const hF = await readMaybe(hp);
    if (!mdF && !hF) { notify('File not found: ' + (requested || md)); return false; }
    const name = baseOf(stripExt(md));
    let d = null, warn = '', note = '', dirty = false, broken = false;
    if (hF) {
      try {
        d = H.parse(hF.text);
        const err = H.verify(d);
        if (err) warn = 'Warning: ' + baseOf(hp) + ': ' + err + '\nThe saved current text is shown; part of the history may be unreliable.';
      } catch (e) {
        d = null; broken = true;
        warn = 'The history file ' + baseOf(hp) + ' could not be read (' + e.message + ').\n' +
          'A new history starts from ' + baseOf(md) + '. When you save, the old file is kept as ' + baseOf(hp) + '.bak.';
      }
    }
    const mdText = mdF ? normText(mdF.text) : null;
    if (d) {
      d.name = name;
      if (mdText === null) {
        note = baseOf(md) + ' does not exist – Save creates it from the history.';
        dirty = true;
      } else if (mdText !== d.current) {
        if (mdF.mtime > hF.mtime) {
          // .md upravil iný program po poslednom uložení histórie -> zmena sa pridá ako nová revízia
          H.commit(d, mdText, Date.now());
          note = baseOf(md) + ' was changed outside MDhist – the change was added to the history as rev. ' + nf(d.revisions.length) + '.';
        } else {
          note = baseOf(md) + ' is older than its history – the newer text from ' + baseOf(hp) + ' is shown; Save updates ' + baseOf(md) + '.';
        }
        dirty = true;
      } else {
        note = 'Opened ' + baseOf(md) + ' with its history (' + nf(d.revisions.length) + ' ' + plRev(d.revisions.length) + ').';
      }
    } else {
      d = H.create(mdText, name);
      if (!broken) note = 'Opened ' + baseOf(md) + ' – it has no ' + baseOf(hp) + ' yet, the history starts now.';
    }
    loadDoc(d, { mdPath: md, mtime: mdF ? mdF.mtime : 0, eol: mdF && /\r\n/.test(mdF.text) ? '\r\n' : '\n', histBroken: broken });
    if (keep) {   // obnovenie posledného dokumentu po štarte: zachovať base a zobrazenie
      cpRev = Math.min(keep.cpRev || 0, doc.revisions.length);
      diffOn = !!keep.diffOn; rw = keep.rw !== false;
      editor.setMode(diffOn ? 'suggestion' : 'final');
      editor.setSegs(annotate(cpRev, doc.revisions.length), { caret: doc.current.length, resetUndo: true });
      editor.setReadOnly(!isRw());
      refreshHistoryUi(); updateModeUi();
    }
    if (dirty) dirtySinceExport = true;
    saveLocal();
    rememberLast();
    if (warn) notify(warn); else if (!keep || dirty) toastStatus(note);
    return true;
  }

  // zmena .md iným programom -> nová revízia (nič sa nestratí, predošlý text ostáva v histórii)
  function applyExternal(text) {
    H.commit(doc, text, Date.now());
    if (viewRev === null) editor.setSegs(annotate(cpRev, doc.revisions.length));
    else presentSegs = null;
    dirtySinceExport = true;
    refreshHistoryUi();
    updateModeUi();
    saveLocal();
  }

  // kontrola, či .md na disku nezmenil iný program (návrat do okna, opätovné otvorenie)
  let checking = false;
  async function checkDisk(explicit) {
    if (!disk || !mdPath || checking || saving) return;
    checking = true;
    try {
      const st = await disk.stat(mdPath);
      if (!st) { if (explicit) toastStatus(baseOf(mdPath) + ' no longer exists – Save creates it again.'); return; }
      if (st.mtime === diskMtime) { if (explicit) toastStatus(baseOf(mdPath) + ' is already open and up to date.'); return; }
      const f = await disk.read(mdPath);
      const text = normText(f.text);
      flush();
      if (text === doc.current) { diskMtime = f.mtime; saveLocal(); return; }
      if (dirtySinceExport) {
        const ok = await ask(baseOf(mdPath) + ' was changed by another program.\n' +
          'Load the version from disk? Your unsaved text stays in the history.', { yes: 'Load from disk', no: 'Keep mine' });
        diskMtime = f.mtime;
        if (!ok) { saveLocal(); return; }
        applyExternal(text);
      } else {
        diskMtime = f.mtime;
        applyExternal(text);
        await writeHist(mdPath);   // .md je už na disku, doplní sa len história
        dirtySinceExport = false; lastDiskSave = Date.now();
        saveLocal();
      }
      toastStatus(baseOf(mdPath) + ' was changed outside MDhist – added to the history as rev. ' + nf(doc.revisions.length) + '.');
    } catch (e) { console.warn('Kontrola disku:', e); }
    finally { checking = false; updateStatus(); }
  }

  async function writeHist(md) {
    const hp = histPathFor(md);
    if (histBroken && md === mdPath) {
      try { await disk.copy(hp, hp + '.bak'); } catch (e) { /* nebol */ }
    }
    await disk.write(hp, H.serialize(doc));
    histBroken = false;
  }

  // ⌘S: text do <meno>.md a celá história do <meno>.mdhist; Save As… = nová dvojica súborov
  let saving = false;
  async function saveDoc(asNew) {
    if (!disk || saving) return false;
    saving = true;
    try {
      flush();
      let md = mdPath;
      if (!md || asNew) {
        const picked = await disk.pickSave(safeName() + '.' + docExt, lastDir());
        if (!picked) return false;
        md = TEXT_EXT.test(picked) ? picked : picked + '.' + docExt;
        const hp = histPathFor(md);
        if (md !== mdPath && await disk.stat(hp) &&
            !(await ask(baseOf(hp) + ' already exists in that folder and will be replaced by the history of this document. Continue?'))) return false;
      } else {
        // .md medzitým zmenil iný program?
        const st = await disk.stat(md);
        if (st && diskMtime && st.mtime !== diskMtime) {
          const f = await disk.read(md);
          const text = normText(f.text);
          if (text !== doc.current) {
            if (!(await ask(baseOf(md) + ' was changed by another program since it was opened.\n' +
              'Overwrite it? Its content from disk is kept in the history.', { yes: 'Overwrite' }))) return false;
            const mine = doc.current;
            H.commit(doc, text, Date.now());   // verzia z disku ostane v histórii
            H.commit(doc, mine, Date.now());
            refreshHistoryUi();
          }
        }
      }
      if (md !== mdPath) histBroken = false;
      const out = diskEol === '\r\n' ? doc.current.replace(/\n/g, '\r\n') : doc.current;
      const r = await disk.write(md, out);
      await writeHist(md);
      mdPath = md;
      docExt = extOf(md);
      diskMtime = r && r.mtime ? r.mtime : 0;
      doc.name = baseOf(stripExt(md));
      docName.value = doc.name;
      dirtySinceExport = false;
      lastDiskSave = Date.now();
      saveLocal();
      rememberLast();
      toastStatus('Saved ' + baseOf(md) + ' + ' + baseOf(histPathFor(md)));
      return true;
    } catch (e) { return fsFail(e); }
    finally { saving = false; updateStatus(); }
  }

  async function openDialog() {
    if (!disk) { $('fileInput').click(); return; }
    let p;
    try { p = await disk.pickOpen(lastDir()); } catch (e) { return fsFail(e); }
    if (p) await openPath(p);
  }

  const LAST_KEY = 'mdhist-desktop:last';
  function rememberLast() {
    if (!disk) return;
    try { if (mdPath) localStorage.setItem(LAST_KEY, mdPath); else localStorage.removeItem(LAST_KEY); } catch (e) { /* nevadí */ }
  }

  let lastNativeState = '';
  function pushNativeState() {
    if (!nativeMac) return;
    const st = { title: docTitle() + ' — MDhist', path: mdPath, dirty: !!dirtySinceExport };
    const k = JSON.stringify(st);
    if (k === lastNativeState) return;
    lastNativeState = k;
    nat('state', st).catch(() => {});
  }

  function updateFileUi() {
    const d = !!disk;
    $('fileGroup').hidden = d && menuMode;
    $('btnSaveAs').hidden = !d;
    const hx = histExtFor(docExt);
    $('btnExportMd').hidden = d;   // v desktop verzii ⌘S ukladá .md aj .mdhist naraz
    $('btnExportMd').textContent = 'Save .' + docExt;
    $('btnExportMd').title = 'Download the current text as .' + docExt;
    $('btnSaveHist').textContent = d ? 'Save' : 'Save ' + hx;
    $('btnSaveHist').title = d
      ? 'Save ' + (mdPath ? baseOf(mdPath) + ' + ' + baseOf(histPathFor(mdPath)) : 'the text (.' + docExt + ') and its history (' + hx + ')') + ' (⌘S)'
      : 'Download the text with its full history as ' + hx + ' (Ctrl/⌘+S)';
    docName.readOnly = d && !!mdPath;
    docName.title = d && mdPath ? mdPath : '';
    pushNativeState();
  }

  // web / Claude artefakt bez disku: sťahovanie
  function exportMd() {
    flush();
    download(safeName() + '.' + docExt, doc.current, 'text/markdown;charset=utf-8');
  }

  async function saveHist(asNew) {
    if (disk) return saveDoc(asNew === true);
    flush();
    const fname = safeName() + histExt();
    if (!(await download(fname, H.serialize(doc), 'application/json;charset=utf-8'))) return false;
    dirtySinceExport = false;
    saveLocal();
    toastStatus('Downloaded ' + fname);
    return true;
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
    $('stSave').textContent = toastMsg || lastSaveError || (disk
      ? (dirtySinceExport ? 'unsaved changes' : lastDiskSave ? 'saved ' + fmtTimeSec(lastDiskSave) : mdPath ? 'saved' : 'not saved yet')
      : (lastSaved ? 'autosaved in browser ' + fmtTimeSec(lastSaved) : '') +
        (dirtySinceExport ? ' · ' + histExtFor(docExt) + ' not downloaded yet' : ''));
    if (disk) pushNativeState();
  }

  // ---------- udalosti ----------
  edEl.addEventListener('blur', flush);
  docName.addEventListener('input', () => { doc.name = docName.value; scheduleSave(); });

  function newDoc() {
    return serial(async () => {
      if (!(await confirmReplace())) return false;
      loadDoc(H.create('', disk ? 'Untitled' : 'document'));
      rememberLast();
      return true;
    });
  }
  $('btnNew').onclick = newDoc;
  $('btnOpen').onclick = openDialog;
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
            if (st === 'granted' || st === 'prompt') { disk = claudeDisk(desktop); updateFileUi(); updateStatus(); }
          }
        } catch (e) { console.warn('Súbory na disku nie sú dostupné:', e); }
        // New / Open / Save v menu aplikácie (len macOS, Windows menu bar nemá)
        try {
          if ((await desktop.os.platform()) === 'darwin') {
            await desktop.Menu.setApplicationMenu([
              { label: 'File', submenu: [
                { label: 'New', accelerator: 'CmdOrCtrl+N', click: () => { newDoc(); } },
                { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: () => { openDialog(); } },
                { type: 'separator' },
                { label: 'Save', accelerator: 'CmdOrCtrl+S', click: () => { saveHist(); } },
                { label: 'Save As…', accelerator: 'CmdOrCtrl+Shift+S', click: () => { saveHist(true); } },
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

  // ---------- natívna macOS aplikácia (macos/MDhist) ----------
  // príkazy z menu aplikácie a z Findera; Swift ich volá cez callAsyncJavaScript
  window.MDhistApp = {
    openPath: (p) => openPath(p),
    async command(name) {
      switch (name) {
        case 'new': return newDoc();
        case 'open': await openDialog(); return true;
        case 'save': return saveDoc(false);
        case 'saveAs': return saveDoc(true);
        case 'reveal': if (disk && mdPath) { await disk.reveal(mdPath); return true; } return false;
        case 'undo': editor.undo(); return true;
        case 'redo': editor.redo(); return true;
        case 'toggleHist': setHistVisible(!histVisible); return true;
        case 'toggleDiff': setDiff(!diffOn); return true;
        case 'toggleRw': setRw(!isRw()); return true;
        case 'focusHistory': if (activePane === 'history') focusEditor(); else focusHistory(); return true;
        default: return false;
      }
    },
    // pred zatvorením okna / ukončením: dokončiť revíziu a povedať, či sú neuložené zmeny
    prepareClose() {
      flush();
      saveLocal();
      return { dirty: !!dirtySinceExport, name: docTitle(), ext: docExt };
    },
    // „Don't Save“: lokálna kópia s neuloženými zmenami sa zahodí
    discard() {
      discarded = true;
      try { localStorage.removeItem(STORE_KEY); } catch (e) { /* nevadí */ }
      return true;
    },
  };

  async function startNative() {
    disk = macDisk();
    menuMode = true;
    updateFileUi();
    updateStatus();
    let launch = null;
    try { launch = await nat('ready'); } catch (e) { console.warn('MDhist native:', e); }
    if (launch && launch.open) { await openPath(launch.open); return; }
    // bez súboru z Findera: posledný dokument
    let last = mdPath;
    try { last = last || localStorage.getItem(LAST_KEY); } catch (e) { /* nevadí */ }
    if (dirtySinceExport && (doc.revisions.length || doc.current)) {
      toastStatus('Unsaved changes from the last session were restored.');
      await serial(() => checkDisk(false));
    } else if (last) {
      const keep = { cpRev, diffOn, rw };
      await serial(async () => {
        try {
          if (await disk.stat(last) || await disk.stat(histPathFor(last))) return await loadFromDisk(last, last, last === mdPath ? keep : null);
        } catch (e) { console.warn('Posledný dokument:', e); }
        return false;
      });
    }
  }
  // návrat do okna: nezmenil .md medzitým iný program (Claude Code, git, iný editor)?
  window.addEventListener('focus', () => { if (disk && disk.kind === 'mac') serial(() => checkDisk(false)); });

  // ---------- štart ----------
  if (!loadLocal()) doc = H.create('', 'document');
  docName.value = doc.name;
  editor.setMode(diffOn ? 'suggestion' : 'final');
  editor.setSegs(annotate(cpRev, doc.revisions.length), { resetUndo: true });
  editor.setReadOnly(!isRw());
  refreshHistoryUi();
  updateModeUi();
  updateFileUi();
  editor.focus(doc.current.length);
  updateCaret({ start: doc.current.length, end: doc.current.length, focus: doc.current.length });
  if (nativeMac) startNative();
})();
