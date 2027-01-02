/* Markdown editor s históriou, verzia 6 – hlavná logika UI. */
(function () {
  'use strict';

  const H = window.MdHistory, T = window.MdTrack, D = window.MdDiff;
  const STORE_KEY = 'mdhist-editor-v6:doc';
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
  const fmtDay = (t) => new Date(t).toLocaleDateString('sk-SK', { weekday: 'short', day: 'numeric', month: 'numeric', year: 'numeric' });
  const fmtFull = (t) => fmtDay(t) + ' ' + fmtTimeSec(t);
  const nf = (n) => n.toLocaleString('sk-SK');
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const oneLine = (s, n) => { s = s.replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n) + '…' : s; };

  function download(name, text, type) {
    const blob = new Blob([text], { type });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }
  function safeName() { return (doc.name || 'dokument').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'dokument'; }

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
      localStorage.setItem(STORE_KEY, JSON.stringify({ doc, cpRev, diffOn, rw, dirtySinceExport }));
      lastSaved = Date.now(); lastSaveError = null;
    } catch (e) {
      lastSaveError = 'Lokálne uloženie zlyhalo (príliš veľká história?) – uložte .mdhist.';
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
      return true;
    } catch (e) {
      console.warn('Nepodarilo sa načítať lokálny dokument', e);
      return false;
    }
  }

  // ---------- zobrazenie ----------
  function revLabel(n) {
    if (n <= 0) return 'začiatok (' + fmtFull(doc.created) + ')';
    const lab = doc.labels.find((l) => l.rev === n);
    return (lab ? '„' + lab.name + '“ · ' : '') + fmtFull(H.timeAt(doc, n));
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
      banner.innerHTML = '<b>View</b> verzie ' + esc(revLabel(viewRev)) +
        '<span class="spacer"></span><span>dvojklik do textu alebo R/W = upraviť (obnoví ako novú revíziu)</span>' +
        '<button type="button" class="small" data-act="now">Späť do súčasnosti</button>';
    } else {
      banner.hidden = true;
      banner.innerHTML = '';
    }
    $('btnRestore').disabled = viewRev === null;
    if (!diffOn) diffStats.innerHTML = '';
    else { const st = editor.stats(); diffStats.innerHTML = '<span class="p">+' + nf(st.ins) + '</span> <span class="n">−' + nf(st.del) + '</span>'; }
    updateCpInfo();
  }

  function plRev(n) { return n === 1 ? 'revízia' : n >= 2 && n <= 4 ? 'revízie' : 'revízií'; }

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
      html += '<li class="' + cls.join(' ') + '" data-rev="' + rev + '" title="Klik/↑↓: zobraziť · Enter: pomenovať · dvojklik/Medzerník: base">' +
        '<div class="hist-top">' + top + '</div>' +
        (snip ? '<div class="hist-snip">' + snip + '</div>' : '') + '</li>';
    };

    for (let n = N; n >= Math.max(1, lo + 1); n--) {
      const r = doc.revisions[n - 1];
      const labs = labels.get(n);
      let top = '<span class="hist-time">' + fmtTimeSec(r.t) + '</span>' +
        '<span class="hist-stats">' + (r.i.length ? '<span class="p">+' + nf(r.i.length) + '</span> ' : '') +
        (r.d.length ? '<span class="n">−' + nf(r.d.length) + '</span>' : '') + '</span>';
      if (labs) top += labs.map((l) => ' <span class="hist-name" title="' + esc(l.name) + '">★ ' + esc(l.name) + '</span>').join('');
      const ins = oneLine(r.i, 80), del = oneLine(r.d, 80);
      const snip = (ins ? esc(ins) : '') + (del ? (ins ? ' ' : '') + '<span class="del">' + esc(del) + '</span>' : '') ||
        '<i>(medzery / nové riadky)</i>';
      item(n, r.t, top, snip, labs ? 'label' : '');
    }
    if (lo > 0) {
      html += '<li><button type="button" class="small more" data-act="more">Zobraziť staršie (' + nf(lo) + ')</button></li>';
    } else {
      const labs = labels.get(0);
      let top = '<span class="hist-time">' + fmtTimeSec(doc.created) + '</span><span class="hist-name">Začiatok</span>';
      if (labs) top += labs.map((l) => ' <span class="hist-name">★ ' + esc(l.name) + '</span>').join('');
      item(0, doc.created, top, doc.initial ? esc(oneLine(doc.initial, 80)) : '<i>prázdny dokument</i>', 'label');
    }
    list.innerHTML = html;
  }

  function updateCpInfo() {
    cpInfo.textContent = revLabel(cpRev);
    vsInfo.hidden = !diffOn;
    vsInfo.innerHTML = 'voči base <b>' + esc(revLabel(cpRev)) + '</b>';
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
    toastStatus('Obnovený stav ' + when + ' (ako nová revízia, nič sa nestratilo).');
  }

  // ---------- aktívne okno: editor alebo prehliadač histórie ----------
  const editorCol = document.querySelector('.editor-col'), histPane = document.querySelector('.history');
  function setActivePane(p) {
    activePane = p;
    editorCol.classList.toggle('pane-active', p === 'editor');
    histPane.classList.toggle('pane-active', p === 'history');
  }
  function focusHistory() {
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
    box.innerHTML = '<input type="text" class="rename-input" spellcheck="false" placeholder="Názov alebo komentár (prázdne = bez mena)">' +
      '<span class="rename-hint">Enter uloží · Esc zruší</span>';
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
        toastStatus(name ? 'Verzia pomenovaná: „' + name + '“' : 'Verzia je bez mena.');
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

  function confirmReplace() {
    flush();
    if (!doc.revisions.length && !doc.current) return true;
    if (!dirtySinceExport) return true;
    return confirm('Aktuálny dokument a jeho história budú nahradené.\nNeuložené zmeny (.mdhist) sa stratia. Pokračovať?');
  }

  function openText(name, text) {
    const base = name.replace(/\.(mdhist|md|markdown|txt|json)$/i, '');
    let parsed = null;
    if (/\.(mdhist|json)$/i.test(name) || /^\s*\{/.test(text)) {
      try { parsed = H.parse(text); } catch (e) {
        if (/\.mdhist$/i.test(name)) { alert('Súbor sa nepodarilo načítať: ' + e.message); return; }
      }
    }
    if (!confirmReplace()) return;
    if (parsed) {
      const err = H.verify(parsed);
      if (err) alert('Upozornenie: ' + err + '\nZobrazí sa uložený aktuálny text; časť histórie môže byť nespoľahlivá.');
      if (!parsed.name) parsed.name = base;
      loadDoc(parsed);
      toastStatus('Načítaná história: ' + nf(doc.revisions.length) + ' revízií.');
    } else {
      loadDoc(H.create(text.replace(/\r\n?/g, '\n'), base));
      toastStatus('Načítaný text; história začína týmto stavom.');
    }
  }

  function openFile(file) {
    const reader = new FileReader();
    reader.onload = () => openText(file.name, String(reader.result));
    reader.readAsText(file, 'utf-8');
  }

  function exportMd() {
    flush();
    download(safeName() + '.md', doc.current, 'text/markdown;charset=utf-8');
  }

  function saveHist() {
    flush();
    download(safeName() + '.mdhist', H.serialize(doc), 'application/json;charset=utf-8');
    dirtySinceExport = false;
    saveLocal();
    toastStatus('Stiahnuté ' + safeName() + '.mdhist');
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
    let txt = 'Riadok ' + nf(line) + ', stĺpec ' + nf(f - ls + 1);
    if (sel.end > sel.start) txt += ' · vybraté ' + nf(sel.end - sel.start);
    $('stCaret').textContent = txt;
  }

  function updateStatus() {
    const t = editor.getText();
    const words = (t.match(/[\p{L}\p{N}_]+/gu) || []).length;
    const lines = t ? t.split('\n').length : 1;
    $('stText').textContent = nf(t.length) + ' znakov · ' + nf(words) + ' slov · ' + nf(lines) + ' riadkov';
    $('stHist').textContent = nf(doc.revisions.length) + ' revízií od ' + fmtFull(doc.created);
    $('stSave').textContent = toastMsg || lastSaveError ||
      (lastSaved ? 'automaticky uložené v prehliadači ' + fmtTimeSec(lastSaved) : '') +
      (dirtySinceExport ? ' · .mdhist ešte nestiahnutý' : '');
  }

  // ---------- udalosti ----------
  edEl.addEventListener('blur', flush);
  docName.addEventListener('input', () => { doc.name = docName.value; scheduleSave(); });

  $('btnNew').onclick = () => { if (confirmReplace()) loadDoc(H.create('', 'dokument')); };
  $('btnOpen').onclick = () => $('fileInput').click();
  $('fileInput').onchange = (e) => { const f = e.target.files[0]; if (f) openFile(f); e.target.value = ''; };
  $('btnExportMd').onclick = exportMd;
  $('btnSaveHist').onclick = saveHist;
  segBtns.forEach((b) => { b.onclick = () => setDiff(b.dataset.mode === 'suggestion'); });
  rwBtns.forEach((b) => { b.onclick = () => setRw(b.dataset.rw === 'rw'); });
  $('btnLabel').onclick = addLabel;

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
    if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); saveHist(); }
    else if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); $('btnOpen').click(); }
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

  // ---------- štart ----------
  if (!loadLocal()) doc = H.create('', 'dokument');
  docName.value = doc.name;
  editor.setMode(diffOn ? 'suggestion' : 'final');
  editor.setSegs(annotate(cpRev, doc.revisions.length), { resetUndo: true });
  editor.setReadOnly(!isRw());
  refreshHistoryUi();
  updateModeUi();
  editor.focus(doc.current.length);
  updateCaret({ start: doc.current.length, end: doc.current.length, focus: doc.current.length });
})();
