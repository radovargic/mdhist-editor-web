/* Zvýrazňovanie markdownu (aj Quarto / Pandoc rozšírení): pre každý znak sa vypočítajú bitové príznaky,
   z ktorých sa potom poskladá HTML. Rovnaký mechanizmus značí aj pridaný/zmazaný text.
   Quarto: YAML hlavička, matematika $…$ / $$…$$, atribúty {#fig-x width=50%}, odkazy a citácie @fig-x,
   bloky ::: {.callout-note}, bunky ```{python} s voľbami #| / %%|, shortcody {{< … >}}, komentáre <!-- -->. */
(function (global) {
  'use strict';

  const F = {
    H: 1, B: 2, I: 4, C: 8, FENCE: 16, Q: 32, L: 64, K: 128, M: 256, S: 512, U: 1024,
    INS: 4096, DEL: 8192,
    Y: 1 << 14, YK: 1 << 15, X: 1 << 16, A: 1 << 17, D: 1 << 18, R: 1 << 19, O: 1 << 20, SC: 1 << 21, CM: 1 << 22,
  };
  const NAMES = [
    [F.H, 'h'], [F.B, 'b'], [F.I, 'i'], [F.C, 'c'], [F.FENCE, 'f'], [F.Q, 'q'], [F.L, 'l'],
    [F.K, 'k'], [F.M, 'm'], [F.S, 's'], [F.U, 'u'],
    [F.Y, 'y'], [F.YK, 'yk'], [F.X, 'x'], [F.A, 'a'], [F.D, 'd'], [F.R, 'r'], [F.O, 'o'], [F.SC, 'sc'], [F.CM, 'cm'],
    [F.INS, 'ins'], [F.DEL, 'del'],
  ];

  function fill(fl, a, b, f) { for (let i = a; i < b; i++) fl[i] |= f; }

  function inline(line, base, fl) {
    const mask = new Uint8Array(line.length);
    const free = (a, b) => { for (let i = a; i < b; i++) if (mask[i]) return false; return true; };
    let m;

    // `kód`
    const codeRe = /(`+)(.+?)\1(?!`)/g;
    while ((m = codeRe.exec(line))) {
      const a = m.index, b = a + m[0].length, t = m[1].length;
      fill(fl, base + a, base + b, F.C);
      fill(fl, base + a, base + a + t, F.M);
      fill(fl, base + b - t, base + b, F.M);
      mask.fill(1, a, b);
    }

    // <!-- komentár -->
    const cmRe = /<!--[\s\S]*?-->/g;
    while ((m = cmRe.exec(line))) {
      const a = m.index, b = a + m[0].length;
      if (!free(a, b)) continue;
      fill(fl, base + a, base + b, F.CM);
      mask.fill(1, a, b);
    }

    // shortcode {{< video … >}}
    const scRe = /\{\{<[^\n]*?>\}\}/g;
    while ((m = scRe.exec(line))) {
      const a = m.index, b = a + m[0].length;
      if (!free(a, b)) continue;
      fill(fl, base + a, base + b, F.SC);
      mask.fill(1, a, b);
    }

    // matematika $$…$$ a $…$ (ako Pandoc: za otváracím $ nie je medzera, pred zatváracím tiež nie, za ním nie číslica)
    const mathRe = /\$\$[^\n]+?\$\$|(?<![\\$])\$(?=[^\s$])(?:\\.|[^$\\\n])*?(?<=[^\s\\])\$(?![\d$])/g;
    while ((m = mathRe.exec(line))) {
      const a = m.index, b = a + m[0].length;
      if (!free(a, b) || m[0] === '$$') continue;
      const t = m[0].startsWith('$$') ? 2 : 1;
      fill(fl, base + a, base + b, F.X);
      fill(fl, base + a, base + a + t, F.M);
      fill(fl, base + b - t, base + b, F.M);
      mask.fill(1, a, b);
    }

    // [text](url) a ![alt](url)
    const linkRe = /!?\[([^\]\n]*)\]\(([^)\s]*)(\s+"[^"]*")?\)/g;
    while ((m = linkRe.exec(line))) {
      const a = m.index, b = a + m[0].length;
      if (!free(a, b)) continue;
      const textStart = a + m[0].indexOf('[') + 1, textEnd = textStart + m[1].length;
      fill(fl, base + a, base + b, F.M);
      fill(fl, base + textStart, base + textEnd, F.K);
      for (let i = textStart; i < textEnd; i++) fl[base + i] &= ~F.M;
      fill(fl, base + textEnd + 2, base + textEnd + 2 + m[2].length, F.U);
      mask.fill(1, a, b);
    }

    // atribúty {#fig-x width=50%}, {.unnumbered}, {fig-align="center"}
    const attrRe = /\{(?=[#.]|[\w-]+=)[^{}\n]*\}/g;
    while ((m = attrRe.exec(line))) {
      const a = m.index, b = a + m[0].length;
      if (!free(a, b)) continue;
      fill(fl, base + a, base + b, F.A);
      mask.fill(1, a, b);
    }

    // <https://...> a holé URL
    const urlRe = /<https?:\/\/[^>\s]+>|https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/g;
    while ((m = urlRe.exec(line))) {
      const a = m.index, b = a + m[0].length;
      if (!free(a, b)) continue;
      fill(fl, base + a, base + b, F.U);
      mask.fill(1, a, b);
    }

    // krížové odkazy a citácie: @fig-x, -@tbl-x, [@kluc; @kluc2] (nie e-mail)
    const refRe = /(?<![\w@.])-?@[A-Za-z0-9_](?:[\w:.#$%&+?<>~\/-]*\w)?/g;
    while ((m = refRe.exec(line))) {
      const a = m.index, b = a + m[0].length;
      if (!free(a, b)) continue;
      fill(fl, base + a, base + b, F.R);
      mask.fill(1, a, b);
    }

    // **tučné** / __tučné__
    const boldRe = /(\*\*|__)(?=\S)([\s\S]*?\S)\1/g;
    while ((m = boldRe.exec(line))) {
      const a = m.index, b = a + m[0].length;
      if (!free(a, a + 2) || !free(b - 2, b)) continue;
      fill(fl, base + a, base + b, F.B);
      fill(fl, base + a, base + a + 2, F.M);
      fill(fl, base + b - 2, base + b, F.M);
    }

    // ~~prečiarknuté~~
    const strikeRe = /~~(?=\S)([\s\S]*?\S)~~/g;
    while ((m = strikeRe.exec(line))) {
      const a = m.index, b = a + m[0].length;
      if (!free(a, a + 2)) continue;
      fill(fl, base + a, base + b, F.S);
      fill(fl, base + a, base + a + 2, F.M);
      fill(fl, base + b - 2, base + b, F.M);
    }

    // *kurzíva* / _kurzíva_
    const itRe = /(?<![*\\])\*(?![\s*])([^*]*?[^\s*\\])\*(?!\*)|(?<![\w\\])_(?![\s_])([^_]*?[^\s_\\])_(?!\w)/g;
    while ((m = itRe.exec(line))) {
      const a = m.index, b = a + m[0].length;
      if (!free(a, a + 1)) continue;
      fill(fl, base + a, base + b, F.I);
      fill(fl, base + a, base + a + 1, F.M);
      fill(fl, base + b - 1, base + b, F.M);
    }
  }

  function computeFlags(text) {
    const fl = new Uint32Array(text.length);
    const lines = text.split('\n');
    let pos = 0;
    let inFence = false, fenceCh = '', fenceLen = 0, cell = false;
    let inYaml = lines.length > 1 && /^---\s*$/.test(lines[0]);   // YAML hlavička na začiatku dokumentu
    let yamlStart = inYaml, inMath = false, inComment = false;
    for (const line of lines) {
      const s = pos, e = pos + line.length;
      let m;
      if (inYaml) {
        fill(fl, s, e, F.Y);
        if (yamlStart) { fill(fl, s, e, F.M); yamlStart = false; }
        else if (/^(---|\.\.\.)\s*$/.test(line)) { fill(fl, s, e, F.M); inYaml = false; }
        else if ((m = line.match(/^(\s*(?:-\s+)?)([\w.-]+)(\s*:)(?=\s|$)/))) {
          fill(fl, s + m[1].length, s + m[1].length + m[2].length, F.YK);
          fill(fl, s + m[1].length + m[2].length, s + m[0].length, F.M);
        }
        pos = e + 1;
        continue;
      }
      if (inComment) {
        fill(fl, s, e, F.CM);
        if (line.includes('-->')) inComment = false;
        pos = e + 1;
        continue;
      }
      const fm = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (inFence) {
        fill(fl, s, e, F.FENCE);
        if (fm && fm[1][0] === fenceCh && fm[1].length >= fenceLen && /^\s*$/.test(line.slice(fm[0].length))) {
          inFence = false;
          fill(fl, s, e, F.M);
        } else if (cell && (m = line.match(/^\s*(#\||%%\||\/\/\|)/))) {
          fill(fl, s, e, F.O);   // voľby bunky #| echo: false
        }
      } else if (inMath) {
        if ((m = line.match(/^(\s*)\$\$/))) {
          inMath = false;
          fill(fl, s + m[1].length, s + m[0].length, F.M);
          if (m[0].length < line.length) inline(line.slice(m[0].length), s + m[0].length, fl);   // napr. {#eq-x}
        } else fill(fl, s, e, F.X);
      } else if (fm) {
        inFence = true; fenceCh = fm[1][0]; fenceLen = fm[1].length;
        fill(fl, s, e, F.FENCE | F.M);
        const info = line.slice(fm[0].length);
        const br = info.match(/^\s*(\{[^}\n]*\})/);
        cell = !!br;   // ```{python} = spustiteľná bunka
        if (br) { const a = s + fm[0].length + br[0].length - br[1].length; fill(fl, a, a + br[1].length, F.A); }
      } else if ((m = line.match(/^(\s*(?:[-*+]\s+|\d{1,9}[.)]\s+)?)\$\$(?!.*\$\$)/))) {
        // začiatok blokovej rovnice $$ (aj v položke zoznamu)
        inMath = true;
        if (m[1].trim()) inline(m[1], s, fl);
        fill(fl, s + m[1].length, s + m[0].length, F.M);
        fill(fl, s + m[0].length, e, F.X);
      } else if ((m = line.match(/^ {0,3}(:{3,})/))) {
        // Quarto blok ::: {.callout-note title="…"} / koniec :::
        fill(fl, s, e, F.D);
        fill(fl, s, s + m[0].length, F.M);
        const rest = line.slice(m[0].length);
        const at = rest.match(/^(\s*)(\{[^}\n]*\}|[\w-]+)/);
        if (at) fill(fl, s + m[0].length + at[1].length, s + m[0].length + at[0].length, F.A);
      } else if (/^\s*<!--/.test(line) && !/-->/.test(line)) {
        inComment = true;
        fill(fl, s, e, F.CM);
      } else {
        let off = 0;
        if ((m = line.match(/^ {0,3}(#{1,6})(?=\s|$)/))) {
          fill(fl, s, e, F.H);
          fill(fl, s, s + m[0].length, F.M);
          off = m[0].length;
        } else if (/^ {0,3}([-*_])( *\1){2,} *$/.test(line)) {
          fill(fl, s, e, F.M);
          off = line.length;
        } else {
          if ((m = line.match(/^ {0,3}(> ?)+/))) {
            fill(fl, s, e, F.Q);
            fill(fl, s, s + m[0].length, F.M);
            off = m[0].length;
          }
          const rest = line.slice(off);
          if ((m = rest.match(/^(\s*)([-*+]|\d{1,9}[.)])(\s+)(\[[ xX]\]\s)?/))) {
            const a = s + off + m[1].length;
            fill(fl, a, s + off + m[0].length, F.L);
            off += m[0].length;
          }
        }
        if (off < line.length) inline(line.slice(off), s + off, fl);
      }
      pos = e + 1;
    }
    return fl;
  }

  const clsCache = new Map();
  function cls(f) {
    let c = clsCache.get(f);
    if (c === undefined) {
      c = NAMES.filter(([bit]) => f & bit).map(([, n]) => n).join(' ');
      clsCache.set(f, c);
    }
    return c;
  }

  function esc(s) {
    return s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'));
  }

  function toHtml(text, fl) {
    let html = '';
    const n = text.length;
    let i = 0;
    while (i < n) {
      const f = fl[i];
      let j = i + 1;
      while (j < n && fl[j] === f) j++;
      const seg = esc(text.slice(i, j));
      html += f ? '<span class="' + cls(f) + '">' + seg + '</span>' : seg;
      i = j;
    }
    return html;
  }

  function highlight(text) { return toHtml(text, computeFlags(text)); }

  // segs z MdDiff.diffText -> HTML so zvýraznením a vyznačením zmien
  function highlightDiff(segs) {
    const text = segs.map((s) => s[1]).join('');
    const fl = computeFlags(text);
    let pos = 0;
    for (const [t, s] of segs) {
      if (t > 0) fill(fl, pos, pos + s.length, F.INS);
      else if (t < 0) fill(fl, pos, pos + s.length, F.DEL);
      pos += s.length;
    }
    return toHtml(text, fl);
  }

  // HTML pre editovateľný editor: zmazaný text je needitovateľný (data-skip),
  // na začiatku každého riadku nového textu je značka s číslom riadku.
  // Vracia pole HTML reťazcov, jeden blok (span.vl) pre každý zobrazený riadok – BEZ znaku \n
  // (koniec riadku je hranica bloku; pridaný/zmazaný koniec riadku sa vyznačí triedou nl-ins / nl-del).
  // Všetky znaky (aj zmazané) sú obyčajný text, takže každá pozícia kurzora zodpovedá znaku.
  // Riadky aktuálneho textu majú triedu "n" – číslo riadku dopĺňa CSS counter.
  function editorLines(segs) {
    const text = segs.map((s) => s[1]).join('');
    const fl = computeFlags(text);
    let pos = 0;
    for (const [t, s] of segs) {
      if (t > 0) fill(fl, pos, pos + s.length, F.INS);
      else if (t < 0) fill(fl, pos, pos + s.length, F.DEL);
      pos += s.length;
    }
    const n = text.length;
    const out = [];
    let shown = false, ls = 0;
    for (;;) {
      let le = text.indexOf('\n', ls);
      const hasNl = le !== -1;
      if (!hasNl) le = n;
      const endIncl = hasNl ? le + 1 : le;
      let live = !hasNl && ls === n;
      for (let i = ls; i < endIncl && !live; i++) if (!(fl[i] & F.DEL)) live = true;
      let c = 'vl' + (live && !shown ? ' n' : '');
      if (hasNl && (fl[le] & F.INS)) c += ' nl-ins';
      if (hasNl && (fl[le] & F.DEL)) c += ' nl-del';
      if (le === ls) c += ' empty';
      let html = '<span class="' + c + '">';
      if (live) shown = true;
      let i = ls;
      while (i < le) {
        const f = fl[i];
        let j = i + 1;
        while (j < le && fl[j] === f) j++;
        const seg = esc(text.slice(i, j));
        html += f ? '<span class="' + cls(f) + '">' + seg + '</span>' : seg;
        i = j;
      }
      if (le === ls) html += '<br>';
      out.push(html + '</span>');
      if (!hasNl) break;
      if (!(fl[le] & F.DEL)) shown = false;
      ls = le + 1;
    }
    return out;
  }

  const api = { highlight, highlightDiff, editorLines, computeFlags, F };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.MdHighlight = api;
})(typeof window !== 'undefined' ? window : globalThis);
