/* Editor nad contenteditable: text je v modeli (reťazec), DOM sa po každej úprave
   prekreslí. Všetky vstupy sa zachytia (beforeinput, paste, copy, IME), takže
   zmazaný text zobrazený voči checkpointu (needitovateľné úseky) nikdy nevstúpi do modelu. */
(function (global) {
  'use strict';

  const HL = global.MdHighlight, D = global.MdDiff;
  const WORD = /[\p{L}\p{N}_]/u;

  function createEditor(el, opts) {
    opts = opts || {};
    let text = '';
    let base = null;            // text checkpointu alebo null (bez porovnania)
    let readOnly = false;
    let nodes = null;           // cache editovateľných textových uzlov
    let composing = false, compRange = null, pendingComp = false;
    let undo = [], redo = [], lastKind = null, lastEditT = 0;
    let stats = { ins: 0, del: 0 };

    el.contentEditable = 'true';
    el.spellcheck = false;
    el.setAttribute('autocapitalize', 'off');
    el.setAttribute('autocorrect', 'off');
    el.setAttribute('role', 'textbox');
    el.setAttribute('aria-multiline', 'true');

    // ---------- mapovanie DOM <-> pozícia v texte ----------
    // index: pre každý riadok (span.vl) jeho začiatok v texte a editovateľné textové uzly
    function index() {
      if (nodes) return nodes;
      const lines = [], starts = [], map = new Map();
      let acc = 0;
      for (const vl of el.children) {
        if (!vl.classList.contains('vl')) continue;
        const ns = [];
        const w = document.createTreeWalker(vl, NodeFilter.SHOW_TEXT, null);
        let n;
        while ((n = w.nextNode())) if (!n.parentElement.closest('[data-skip]')) ns.push(n);
        const info = { start: acc, nodes: ns };
        for (const t of ns) acc += t.length;
        lines.push(info); starts.push(info.start); map.set(vl, info);
      }
      nodes = { lines, starts, map };
      return nodes;
    }

    function domToOff(node, off) {
      const ix = index();
      if (node === el) return off < ix.lines.length ? ix.lines[off].start : text.length;
      const e = node.nodeType === 1 ? node : node.parentElement;
      const vl = e && e.closest('.vl');
      const info = vl && ix.map.get(vl);
      if (!info) return text.length;
      const r = document.createRange();
      try { r.setStart(node, off); r.collapse(true); } catch (err) { return text.length; }
      let acc = info.start;
      for (const t of info.nodes) {
        if (t === node) return acc + Math.min(off, t.length);
        if (r.comparePoint(t, 0) >= 0) return acc;
        acc += t.length;
      }
      return acc;
    }

    function offToDom(o) {
      const ix = index();
      const end = [el, Math.max(0, el.childNodes.length - 1)];  // pred koncovým <br>
      if (o >= text.length || !ix.lines.length) return end;
      let lo = 0, hi = ix.starts.length - 1;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ix.starts[mid] <= o) lo = mid; else hi = mid - 1; }
      for (let j = lo; j < ix.lines.length; j++) {
        let acc = ix.lines[j].start;
        for (const t of ix.lines[j].nodes) {
          if (o < acc + t.length) return [t, o - acc];
          acc += t.length;
        }
      }
      return end;
    }

    function getSel() {
      const s = window.getSelection();
      if (!s || !s.rangeCount || !el.contains(s.anchorNode) || !el.contains(s.focusNode)) return null;
      const a = domToOff(s.anchorNode, s.anchorOffset);
      const f = domToOff(s.focusNode, s.focusOffset);
      return { start: Math.min(a, f), end: Math.max(a, f), anchor: a, focus: f };
    }

    function setSel(a, f) {
      if (f === undefined) f = a;
      const [n1, o1] = offToDom(a), [n2, o2] = offToDom(f);
      try { window.getSelection().setBaseAndExtent(n1, o1, n2, o2); } catch (e) { /* ignorovať */ }
    }

    // ---------- vykreslenie ----------
    function render(selA, selF) {
      let segs;
      if (base !== null) { segs = D.diffText(base, text); stats = D.stats(segs); }
      else { segs = text ? [[0, text]] : []; stats = { ins: 0, del: 0 }; }
      const st = el.scrollTop;
      patchLines(HL.editorLines(segs));
      nodes = null;
      el.scrollTop = st;
      if (selA !== undefined && document.activeElement === el) setSel(selA, selF);
      if (opts.onRender) opts.onRender(stats);
    }

    // prekreslí iba riadky, ktoré sa zmenili (zhodný začiatok a koniec sa ponechajú)
    let shownLines = [];
    const tpl = document.createElement('template');
    function patchLines(lines) {
      const old = shownLines;
      if (!old || el.childNodes.length !== old.length + 1) {      // DOM nesedí (napr. po zásahu prehliadača)
        el.innerHTML = lines.join('') + '<br data-skip="">';
        shownLines = lines;
        return;
      }
      const max = Math.min(old.length, lines.length);
      let p = 0;
      while (p < max && old[p] === lines[p]) p++;
      let q = 0;
      while (q < max - p && old[old.length - 1 - q] === lines[lines.length - 1 - q]) q++;
      for (let i = old.length - q - 1; i >= p; i--) el.removeChild(el.childNodes[i]);
      if (lines.length - q > p) {
        tpl.innerHTML = lines.slice(p, lines.length - q).join('');
        el.insertBefore(tpl.content, el.childNodes[p]);
      }
      shownLines = lines;
    }

    function ensureVisible() {
      const s = window.getSelection();
      if (!s.rangeCount) return;
      let rect = s.getRangeAt(0).getBoundingClientRect();
      if (!rect || (!rect.height && !rect.top)) {
        const n = s.focusNode && (s.focusNode.nodeType === 1 ? s.focusNode : s.focusNode.parentElement);
        if (!n || n === el) return;
        rect = n.getBoundingClientRect();
      }
      const er = el.getBoundingClientRect();
      if (rect.bottom > er.bottom - 24) el.scrollTop += rect.bottom - er.bottom + 60;
      else if (rect.top < er.top + 8) el.scrollTop -= er.top - rect.top + 60;
    }

    // ---------- úpravy ----------
    function edit(a, b, ins, kind) {
      if (readOnly) return;
      if (a === b && !ins) { render(a, a); return; }
      const now = Date.now();
      const boundary = kind === 'type' && /^\s+$/.test(ins);
      if (kind !== lastKind || now - lastEditT > 1200 || kind === 'paste' || kind === 'cut' || boundary) {
        undo.push({ text, a, b });
        if (undo.length > 2000) undo.shift();
      }
      redo.length = 0;
      lastKind = kind; lastEditT = now;
      text = text.slice(0, a) + ins + text.slice(b);
      const c = a + ins.length;
      render(c, c);
      ensureVisible();
      if (opts.onChange) opts.onChange(text);
    }

    function doUndo() {
      if (readOnly || !undo.length) return;
      const s = getSel();
      redo.push({ text, a: s ? s.start : 0, b: s ? s.end : 0 });
      const u = undo.pop();
      text = u.text; lastKind = null;
      render(u.b, u.b); ensureVisible();
      if (opts.onChange) opts.onChange(text);
    }

    function doRedo() {
      if (readOnly || !redo.length) return;
      const s = getSel();
      undo.push({ text, a: s ? s.start : 0, b: s ? s.end : 0 });
      const r = redo.pop();
      text = r.text; lastKind = null;
      render(r.b, r.b); ensureVisible();
      if (opts.onChange) opts.onChange(text);
    }

    function prevPos(a, type) {
      if (a <= 0) return 0;
      if (/Line/.test(type)) {
        const ls = text.lastIndexOf('\n', a - 1) + 1;
        return ls === a ? a - 1 : ls;
      }
      if (/Word/.test(type)) {
        const m = text.slice(0, a).match(/(?:[^\S\n]*[\p{L}\p{N}_]+|[^\S\n]*[^\s\p{L}\p{N}_]+|\s)$/u);
        return a - (m ? m[0].length : 1);
      }
      const c = text.charCodeAt(a - 1);
      return (c >= 0xdc00 && c <= 0xdfff && a >= 2) ? a - 2 : a - 1;
    }

    function nextPos(b, type) {
      const n = text.length;
      if (b >= n) return n;
      if (/Line/.test(type)) {
        const le = text.indexOf('\n', b);
        return le === -1 ? n : (le === b ? b + 1 : le);
      }
      if (/Word/.test(type)) {
        const m = text.slice(b).match(/^(?:[\p{L}\p{N}_]+[^\S\n]*|[^\s\p{L}\p{N}_]+[^\S\n]*|\s)/u);
        return b + (m ? m[0].length : 1);
      }
      const c = text.charCodeAt(b);
      return (c >= 0xd800 && c <= 0xdbff) ? b + 2 : b + 1;
    }

    // Enter: pokračovanie zoznamu / citátu
    function newline(a, b) {
      const ls = text.lastIndexOf('\n', a - 1) + 1;
      const line = text.slice(ls, a);
      const m = line.match(/^(\s*)(?:([-*+])|(\d{1,9})([.)]))(\s+)(\[[ xX]\]\s+)?/) || line.match(/^(\s*>\s?)+/);
      if (m && a === b) {
        const restEmpty = !/^[^\n]/.test(text.slice(a, a + 1));
        if (line.length === m[0].length && restEmpty) {
          // prázdna položka -> ukončiť zoznam
          edit(ls, a, '', 'enter');
          return;
        }
        let prefix;
        if (m[2] || m[3]) prefix = m[1] + (m[3] ? (Number(m[3]) + 1) + m[4] : m[2]) + m[5] + (m[6] ? '[ ] ' : '');
        else prefix = m[0];
        edit(a, b, '\n' + prefix, 'enter');
        return;
      }
      edit(a, b, '\n', 'enter');
    }

    function wrapSel(mark) {
      const s = getSel();
      if (!s || readOnly) return;
      const inner = text.slice(s.start, s.end);
      edit(s.start, s.end, mark + inner + mark, 'format');
      setSel(s.start + mark.length, s.start + mark.length + inner.length);
    }

    function targetRange(e) {
      const rs = e.getTargetRanges ? e.getTargetRanges() : [];
      if (rs.length) {
        const r = rs[0];
        let a = domToOff(r.startContainer, r.startOffset), b = domToOff(r.endContainer, r.endOffset);
        if (a > b) [a, b] = [b, a];
        return [a, b];
      }
      const s = getSel();
      return s ? [s.start, s.end] : [text.length, text.length];
    }

    const norm = (s) => (s || '').replace(/\r\n?/g, '\n');

    el.addEventListener('beforeinput', (e) => {
      const t = e.inputType;
      if (t.includes('Composition')) return;        // IME rieši compositionend
      e.preventDefault();
      if (readOnly) return;
      if (t === 'historyUndo') return doUndo();
      if (t === 'historyRedo') return doRedo();
      let [a, b] = targetRange(e);
      if (t === 'insertText' || t === 'insertReplacementText') {
        const d = e.data != null ? e.data : (e.dataTransfer ? e.dataTransfer.getData('text/plain') : '');
        edit(a, b, norm(d), 'type');
      } else if (t === 'insertLineBreak' || t === 'insertParagraph') {
        newline(a, b);
      } else if (t === 'insertFromPaste' || t === 'insertFromYank') {
        const d = e.dataTransfer ? e.dataTransfer.getData('text/plain') : (e.data || '');
        if (d) edit(a, b, norm(d), 'paste');
      } else if (t.startsWith('delete') && t !== 'deleteByDrag' && t !== 'deleteByCut') {
        if (a === b) { if (/Backward/.test(t)) a = prevPos(a, t); else b = nextPos(b, t); }
        if (a !== b) edit(a, b, '', 'del');
      }
    });

    el.addEventListener('paste', (e) => {
      e.preventDefault();
      if (readOnly) return;
      const s = getSel();
      if (!s) return;
      const d = norm(e.clipboardData.getData('text/plain'));
      if (d) edit(s.start, s.end, d, 'paste');
    });

    el.addEventListener('copy', (e) => {
      const s = getSel();
      if (!s) return;
      e.preventDefault();
      e.clipboardData.setData('text/plain', text.slice(s.start, s.end));
    });

    el.addEventListener('cut', (e) => {
      const s = getSel();
      if (!s) return;
      e.preventDefault();
      e.clipboardData.setData('text/plain', text.slice(s.start, s.end));
      if (s.start !== s.end) edit(s.start, s.end, '', 'cut');
    });

    el.addEventListener('drop', (e) => {
      if (!e.dataTransfer || !e.dataTransfer.files.length) e.preventDefault();
    });

    el.addEventListener('keydown', (e) => {
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      if (mod && !e.altKey && k === 'z') { e.preventDefault(); if (e.shiftKey) doRedo(); else doUndo(); }
      else if (mod && !e.altKey && k === 'y') { e.preventDefault(); doRedo(); }
      else if (mod && !e.altKey && !e.shiftKey && k === 'b') { e.preventDefault(); wrapSel('**'); }
      else if (mod && !e.altKey && !e.shiftKey && k === 'i') { e.preventDefault(); wrapSel('*'); }
      else if ((e.metaKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) || (e.ctrlKey && (e.key === 'Home' || e.key === 'End'))) {
        // začiatok / koniec dokumentu
        e.preventDefault();
        const toEnd = e.key === 'ArrowDown' || e.key === 'End';
        const s = getSel();
        const target = toEnd ? text.length : 0;
        setSel(e.shiftKey && s ? s.anchor : target, target);
        ensureVisible();
        if (toEnd) el.scrollTop = el.scrollHeight;
        else el.scrollTop = 0;
      }
      else if (e.key === 'Tab' && !mod && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        const s = getSel();
        if (s && !readOnly) edit(s.start, s.end, '  ', 'type');
      }
    });

    el.addEventListener('compositionstart', () => {
      composing = true;
      const s = getSel();
      compRange = s ? [s.start, s.end] : [text.length, text.length];
    });
    el.addEventListener('compositionend', (e) => {
      const data = e.data || '';
      const [a, b] = compRange || [text.length, text.length];
      pendingComp = true;
      setTimeout(() => {
        composing = false; pendingComp = false;
        shownLines = null;   // DOM zmenil prehliadač, prekresliť celé
        if (readOnly) { render(); return; }
        edit(a, b, data, 'type');
      }, 0);
    });

    // poistka: ak prehliadač zmenil DOM bez beforeinput, prevziať text z DOM
    el.addEventListener('input', () => {
      if (composing || pendingComp) return;
      nodes = null;
      const dom = extract();
      const s = getSel();
      shownLines = null;
      if (dom === text) { render(s ? s.anchor : undefined, s ? s.focus : undefined); return; }
      if (readOnly) { render(); return; }
      undo.push({ text, a: 0, b: 0 });
      text = dom;
      const c = s ? s.focus : text.length;
      render(c, c);
      if (opts.onChange) opts.onChange(text);
    });

    function extract() {
      let out = '';
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (c.nodeType === 3) out += c.data;
          else if (c.nodeType === 1) {
            if (c.hasAttribute('data-skip')) continue;
            if (c.tagName === 'BR') { out += '\n'; continue; }
            const block = /^(DIV|P)$/.test(c.tagName);
            if (block && out && !out.endsWith('\n')) out += '\n';
            walk(c);
          }
        }
      };
      walk(el);
      return out;
    }

    document.addEventListener('selectionchange', () => {
      if (!opts.onCaret) return;
      const s = getSel();
      if (s) opts.onCaret(s);
    });

    render();

    return {
      getText: () => text,
      setText(t, caret) {
        text = t;
        render(caret === undefined ? undefined : caret, caret);
      },
      setBase(b) {
        base = b;
        const s = getSel();
        render(s ? s.anchor : undefined, s ? s.focus : undefined);
      },
      setReadOnly(r) {
        readOnly = r;
        el.contentEditable = r ? 'false' : 'true';
        el.classList.toggle('readonly', r);
      },
      clearUndo() { undo = []; redo = []; lastKind = null; },
      focus(caret) {
        el.focus({ preventScroll: true });
        if (caret !== undefined) setSel(caret, caret);
      },
      selection: getSel,
      stats: () => stats,
    };
  }

  global.MdEditor = { createEditor };
})(window);
