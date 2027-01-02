/* Markdown editor s históriou – hlavná logika UI. */
(function () {
  'use strict';

  const H = window.MdHistory, D = window.MdDiff, HL = window.MdHighlight;
  const STORE_KEY = 'mdhist-editor:doc';
  const IDLE_MS = 1200;      // po tejto pauze v písaní sa uloží revízia
  const MAX_PENDING_MS = 8000;

  const $ = (id) => document.getElementById(id);
  const ta = $('ta'), hl = $('hl'), wrap = $('editorWrap'), banner = $('banner');
  const slider = $('slider'), sliderLabel = $('sliderLabel'), list = $('histList');
  const btnDiff = $('btnDiff'), cpInfo = $('cpInfo'), docName = $('docName');

  let doc;
  let viewRev = null;   // null = súčasnosť (editovanie), číslo = náhľad stavu po n revíziách
  let cpRev = 0;        // checkpoint, voči ktorému sa porovnáva
  let diffOn = false;
  let pendingSince = 0, flushTimer = 0, saveTimer = 0, playTimer = 0, rafId = 0;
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

  // ---------- história ----------
  function flush() {
    clearTimeout(flushTimer);
    flushTimer = 0;
    pendingSince = 0;
    if (ta.value === doc.current) return false;
    H.commit(doc, ta.value, Date.now());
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
    scheduleRender();
    updateStatus();
  }

  // ---------- lokálne ukladanie ----------
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveLocal, 400);
  }
  function saveLocal() {
    clearTimeout(saveTimer);
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ doc, cpRev, dirtySinceExport }));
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
      dirtySinceExport = !!st.dirtySinceExport;
      return true;
    } catch (e) {
      console.warn('Nepodarilo sa načítať lokálny dokument', e);
      return false;
    }
  }

  // ---------- vykreslenie editora ----------
  function scheduleRender() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => { rafId = 0; renderEditor(); });
  }

  function displayedText() { return viewRev === null ? ta.value : H.textAt(doc, viewRev); }

  function renderEditor() {
    const viewing = diffOn || viewRev !== null;
    wrap.classList.toggle('viewing', viewing);
    let html, bannerHtml = '';
    if (diffOn) {
      const segs = D.diffText(H.textAt(doc, cpRev), displayedText());
      const st = D.stats(segs);
      html = HL.highlightDiff(segs);
      bannerHtml =
        '<b>Porovnanie</b> checkpoint ' + esc(revLabel(cpRev)) + ' → ' +
        (viewRev === null ? 'súčasnosť' : esc(revLabel(viewRev))) +
        ' &nbsp; <span class="legend-ins">+' + nf(st.ins) + ' pridané</span>' +
        ' <span class="legend-del">−' + nf(st.del) + ' zmazané</span>' +
        '<span class="spacer"></span><span>len na čítanie</span>' +
        '<button type="button" class="small" data-act="diffoff">Upravovať text</button>';
    } else {
      html = HL.highlight(displayedText());
    }
    if (!diffOn && viewRev !== null) {
      bannerHtml = '<b>Náhľad</b> stavu ' + esc(revLabel(viewRev)) +
        '<span class="spacer"></span><span>len na čítanie</span>' +
        '<button type="button" class="small" data-act="restore">Obnoviť tento stav</button>' +
        '<button type="button" class="small" data-act="now">Späť do súčasnosti</button>';
    } else if (diffOn && viewRev !== null) {
      bannerHtml += '<button type="button" class="small" data-act="now">Späť do súčasnosti</button>';
    }
    hl.innerHTML = html + '\n ';
    banner.hidden = !bannerHtml;
    banner.innerHTML = bannerHtml;
    if (!viewing) hl.scrollTop = ta.scrollTop;
  }

  function revLabel(n) {
    if (n <= 0) return 'začiatok (' + fmtFull(doc.created) + ')';
    const lab = doc.labels.find((l) => l.rev === n);
    return (lab ? '„' + lab.name + '“ ' : '') + fmtFull(H.timeAt(doc, n));
  }

  // ---------- panel histórie ----------
  function refreshHistoryUi() {
    const N = doc.revisions.length;
    slider.max = N;
    if (viewRev === null) slider.value = N;
    if (cpRev > N) cpRev = N;
    renderList();
    updateSliderUi();
    updateCpInfo();
    updateStatus();
    if (diffOn) scheduleRender();
  }

  function renderList() {
    const groups = H.minuteGroups(doc);
    const items = groups.map((g) => ({ kind: 'group', rev: g.rev, t: g.t, g }));
    for (const l of doc.labels) items.push({ kind: 'label', rev: l.rev, t: l.t, l });
    items.push({ kind: 'start', rev: 0, t: doc.created });
    items.sort((a, b) => (b.rev - a.rev) || (a.kind === 'label' ? -1 : 1));

    let html = '', lastDay = '';
    for (const it of items) {
      const day = fmtDay(it.t);
      if (day !== lastDay) { html += '<li class="hist-day">' + esc(day) + '</li>'; lastDay = day; }
      const cls = ['hist-item', it.kind];
      if (it.rev === cpRev && (it.kind !== 'group' || !items.some((o) => o.kind === 'label' && o.rev === it.rev))) cls.push('cp');
      if (viewRev !== null && it.rev === viewRev) cls.push('viewed');
      let top = '', snip = '';
      if (it.kind === 'group') {
        const g = it.g;
        top = '<span class="hist-time">' + fmtTime(g.t) + '</span>' +
          '<span class="hist-stats"><span class="p">+' + nf(g.ins) + '</span> <span class="n">−' + nf(g.del) + '</span> · ' +
          g.count + (g.count === 1 ? ' úprava' : g.count < 5 ? ' úpravy' : ' úprav') + '</span>';
        const ins = oneLine(g.sampleIns, 70), del = oneLine(g.sampleDel, 70);
        snip = ins ? esc(ins) : del ? '<span class="del">' + esc(del) + '</span>' : '<i>(zmena medzier)</i>';
      } else if (it.kind === 'label') {
        top = '<span class="hist-time">' + fmtTime(it.t) + '</span><span class="hist-name">★ ' + esc(it.l.name) + '</span>';
      } else {
        top = '<span class="hist-time">' + fmtTime(it.t) + '</span><span class="hist-name">Začiatok</span>';
        snip = doc.initial ? esc(oneLine(doc.initial, 70)) : '<i>prázdny dokument</i>';
      }
      if (cls.includes('cp')) top += ' <span class="cp-badge">checkpoint</span>';
      html += '<li class="' + cls.join(' ') + '" data-rev="' + it.rev + '" title="Klik: porovnať súčasnosť s týmto stavom">' +
        '<div class="hist-top">' + top + '</div>' +
        (snip ? '<div class="hist-snip">' + snip + '</div>' : '') +
        '<div class="hist-actions"><button type="button" data-act="view" title="Náhľad tohto stavu">náhľad</button>' +
        (it.kind === 'label' ? '<button type="button" data-act="unlabel" title="Odstrániť pomenovanie">×</button>' : '') +
        '</div></li>';
    }
    list.innerHTML = html;
  }

  function updateSliderUi() {
    const N = doc.revisions.length, v = Number(slider.value);
    sliderLabel.textContent = v >= N
      ? 'súčasnosť · ' + nf(N) + ' revízií'
      : 'stav ' + nf(v) + ' / ' + nf(N) + ' · ' + (v === 0 ? 'začiatok' : fmtFull(H.timeAt(doc, v)));
    $('btnRestore').disabled = viewRev === null;
    $('btnNow').disabled = viewRev === null;
    $('btnPrev').disabled = v <= 0;
    $('btnStart').disabled = v <= 0;
    $('btnNext').disabled = v >= N;
    $('btnPlay').textContent = playTimer ? '⏸' : '▶';
  }

  function updateCpInfo() {
    cpInfo.textContent = 'checkpoint: ' + (cpRev === 0 ? 'začiatok' : revLabel(cpRev));
    btnDiff.setAttribute('aria-pressed', String(diffOn));
  }

  function setView(n) {
    flush();
    const N = doc.revisions.length;
    n = Math.max(0, Math.min(N, n));
    viewRev = n >= N ? null : n;
    slider.value = n;
    updateSliderUi();
    renderList();
    renderEditor();
    if (viewRev === null && !diffOn) ta.focus();
  }

  function setCheckpoint(n, showDiff) {
    flush();
    cpRev = Math.max(0, Math.min(doc.revisions.length, n));
    if (showDiff) diffOn = true;
    updateCpInfo();
    renderList();
    renderEditor();
    scheduleSave();
  }

  function setDiff(on) {
    flush();
    diffOn = on;
    updateCpInfo();
    renderEditor();
    if (!on && viewRev === null) ta.focus();
  }

  function restoreView() {
    if (viewRev === null) return;
    flush();
    const text = H.textAt(doc, viewRev);
    const when = revLabel(viewRev);
    ta.value = text;
    H.commit(doc, text, Date.now());
    viewRev = null;
    diffOn = false;
    dirtySinceExport = true;
    scheduleSave();
    refreshHistoryUi();
    renderEditor();
    ta.focus();
    toastStatus('Obnovený stav ' + when + ' (ako nová revízia, nič sa nestratilo).');
  }

  function togglePlay() {
    if (playTimer) { stopPlay(); return; }
    const N = doc.revisions.length;
    if (!N) return;
    let v = Number(slider.value);
    if (v >= N) v = 0;
    const step = Math.max(1, Math.ceil(N / 400));
    setView(v);
    playTimer = setInterval(() => {
      v = Math.min(N, v + step);
      setView(v);
      if (v >= N) stopPlay();
    }, 30);
    updateSliderUi();
  }
  function stopPlay() { clearInterval(playTimer); playTimer = 0; updateSliderUi(); }

  function addLabel() {
    flush();
    const n = viewRev === null ? doc.revisions.length : viewRev;
    const name = prompt('Názov checkpointu:', 'verzia ' + (doc.labels.length + 1));
    if (!name) return;
    doc.labels = doc.labels.filter((l) => l.rev !== n);
    doc.labels.push({ rev: n, name: name.trim(), t: Date.now() });
    scheduleSave();
    renderList();
  }

  // ---------- súbory ----------
  function newDoc(initial, name) {
    stopPlay();
    doc = H.create(initial, name);
    viewRev = null; cpRev = 0; diffOn = false; dirtySinceExport = false;
    ta.value = doc.current;
    docName.value = doc.name;
    ta.scrollTop = 0;
    refreshHistoryUi();
    renderEditor();
    saveLocal();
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
      stopPlay();
      doc = parsed;
      if (!doc.name) doc.name = base;
      viewRev = null; cpRev = 0; diffOn = false; dirtySinceExport = false;
      ta.value = doc.current;
      docName.value = doc.name;
      refreshHistoryUi();
      renderEditor();
      saveLocal();
      toastStatus('Načítaná história: ' + nf(doc.revisions.length) + ' revízií.');
    } else {
      newDoc(text.replace(/\r\n/g, '\n'), base);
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
  function updateStatus() {
    const t = ta.value;
    const words = (t.match(/[\p{L}\p{N}_]+/gu) || []).length;
    const lines = t ? t.split('\n').length : 0;
    $('stText').textContent = nf(t.length) + ' znakov · ' + nf(words) + ' slov · ' + nf(lines) + ' riadkov';
    $('stHist').textContent = nf(doc.revisions.length) + ' revízií od ' + fmtFull(doc.created);
    $('stSave').textContent = toastMsg || lastSaveError ||
      (lastSaved ? 'automaticky uložené v prehliadači ' + fmtTimeSec(lastSaved) : '') +
      (dirtySinceExport ? ' · .mdhist ešte nestiahnutý' : '');
  }

  // ---------- udalosti ----------
  ta.addEventListener('input', onInput);
  ta.addEventListener('scroll', () => { hl.scrollTop = ta.scrollTop; });
  ta.addEventListener('blur', flush);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      document.execCommand('insertText', false, '  ');
    }
  });

  docName.addEventListener('input', () => { doc.name = docName.value; scheduleSave(); });

  $('btnNew').onclick = () => { if (confirmReplace()) newDoc('', 'dokument'); };
  $('btnOpen').onclick = () => $('fileInput').click();
  $('fileInput').onchange = (e) => { const f = e.target.files[0]; if (f) openFile(f); e.target.value = ''; };
  $('btnExportMd').onclick = exportMd;
  $('btnSaveHist').onclick = saveHist;
  btnDiff.onclick = () => setDiff(!diffOn);
  $('btnLabel').onclick = addLabel;

  slider.addEventListener('input', () => { stopPlay(); setView(Number(slider.value)); });
  $('btnStart').onclick = () => { stopPlay(); setView(0); };
  $('btnPrev').onclick = () => { stopPlay(); setView(Number(slider.value) - 1); };
  $('btnNext').onclick = () => { stopPlay(); setView(Number(slider.value) + 1); };
  $('btnNow').onclick = () => { stopPlay(); setView(doc.revisions.length); };
  $('btnPlay').onclick = togglePlay;
  $('btnSetCp').onclick = () => setCheckpoint(Number(slider.value), true);
  $('btnRestore').onclick = restoreView;

  banner.addEventListener('click', (e) => {
    const act = e.target.dataset && e.target.dataset.act;
    if (act === 'diffoff') { setDiff(false); setView(doc.revisions.length); }
    else if (act === 'restore') restoreView();
    else if (act === 'now') { stopPlay(); setView(doc.revisions.length); }
  });

  list.addEventListener('click', (e) => {
    const li = e.target.closest('.hist-item');
    if (!li) return;
    const rev = Number(li.dataset.rev);
    const act = e.target.dataset.act;
    if (act === 'view') { stopPlay(); setView(rev); }
    else if (act === 'unlabel') {
      doc.labels = doc.labels.filter((l) => l.rev !== rev);
      scheduleSave(); renderList();
    } else setCheckpoint(rev, true);
  });

  hl.addEventListener('dblclick', () => {
    if (viewRev === null && diffOn) setDiff(false);
  });

  document.addEventListener('keydown', (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); saveHist(); }
    else if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); $('btnOpen').click(); }
    else if (e.key === 'Escape' && (diffOn || viewRev !== null)) {
      stopPlay(); diffOn = false; updateCpInfo(); setView(doc.revisions.length);
    }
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
  ta.value = doc.current;
  docName.value = doc.name;
  refreshHistoryUi();
  renderEditor();
  ta.focus();
})();
