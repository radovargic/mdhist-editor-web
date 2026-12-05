/* Textový diff: Myersov algoritmus nad slovami, s pádom na riadky pri veľkých zmenách.
   Výstup: pole segmentov [typ, text], typ 0 = rovnaké, -1 = zmazané, 1 = pridané. */
(function (global) {
  'use strict';

  const TOKEN_RE = /\r?\n|[^\S\r\n]+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;
  const WORD_RE = /[\p{L}\p{N}_]/u;

  function tokenize(s) { return s.match(TOKEN_RE) || []; }
  function splitLines(s) { return s.match(/[^\n]*\n|[^\n]+/g) || []; }
  function isWord(ch) { return ch !== undefined && WORD_RE.test(ch); }

  // Myers O((N+M)D); pamäť O(D^2). Pri D > limit vráti null.
  function myers(a, b, limit) {
    const n = a.length, m = b.length, max = n + m;
    if (max === 0) return [];
    const off = max + 1;
    const v = new Int32Array(2 * max + 3);
    const trace = [];
    for (let d = 0; d <= max; d++) {
      if (d > limit) return null;
      trace.push(v.slice(off - d - 1, off + d + 2));
      for (let k = -d; k <= d; k += 2) {
        let x = (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) ? v[off + k + 1] : v[off + k - 1] + 1;
        let y = x - k;
        while (x < n && y < m && a[x] === b[y]) { x++; y++; }
        v[off + k] = x;
        if (x >= n && y >= m) return backtrack(trace, a, b, n, m, d);
      }
    }
    return null;
  }

  function backtrack(trace, a, b, n, m, D) {
    const out = [];
    let x = n, y = m;
    for (let d = D; d > 0; d--) {
      const vv = trace[d];
      const g = (k) => vv[k + d + 1];
      const k = x - y;
      const prevK = (k === -d || (k !== d && g(k - 1) < g(k + 1))) ? k + 1 : k - 1;
      const prevX = g(prevK), prevY = prevX - prevK;
      while (x > prevX && y > prevY) { x--; y--; out.push([0, a[x]]); }
      if (x === prevX) { y--; out.push([1, b[y]]); } else { x--; out.push([-1, a[x]]); }
    }
    while (x > 0 && y > 0) { x--; y--; out.push([0, a[x]]); }
    out.reverse();
    return out;
  }

  function pushSeg(out, type, text) {
    if (!text) return;
    const last = out[out.length - 1];
    if (last && last[0] === type) last[1] += text; else out.push([type, text]);
  }

  // V úsekoch zmien dá zmazané pred pridané a zlúči krátke medzery medzi zmenami.
  function cleanup(input) {
    // krátka medzera medzi dvoma zmenami sa stane súčasťou zmeny
    const segs = [];
    for (let j = 0; j < input.length; j++) {
      const [t, s] = input[j];
      const between = j > 0 && j < input.length - 1 && input[j - 1][0] !== 0 && input[j + 1][0] !== 0;
      if (t === 0 && between && /^[^\S\n]{1,2}$/.test(s)) { segs.push([-1, s], [1, s]); }
      else segs.push([t, s]);
    }
    const out = [];
    let i = 0;
    while (i < segs.length) {
      if (segs[i][0] === 0) { pushSeg(out, 0, segs[i][1]); i++; continue; }
      let del = '', ins = '';
      while (i < segs.length && segs[i][0] !== 0) {
        if (segs[i][0] < 0) del += segs[i][1]; else ins += segs[i][1];
        i++;
      }
      pushSeg(out, -1, del);
      pushSeg(out, 1, ins);
    }
    return out;
  }

  function diffText(A, B) {
    if (A === B) return A ? [[0, A]] : [];
    const minL = Math.min(A.length, B.length);
    let p = 0;
    while (p < minL && A.charCodeAt(p) === B.charCodeAt(p)) p++;
    // neorezávať v strede slova
    while (p > 0 && isWord(A[p - 1]) && (isWord(A[p]) || isWord(B[p]))) p--;
    let s = 0;
    while (s < minL - p && A.charCodeAt(A.length - 1 - s) === B.charCodeAt(B.length - 1 - s)) s++;
    while (s > 0 && isWord(A[A.length - s]) && (isWord(A[A.length - s - 1]) || isWord(B[B.length - s - 1]))) s--;

    const midA = A.slice(p, A.length - s), midB = B.slice(p, B.length - s);
    const segs = [];
    pushSeg(segs, 0, A.slice(0, p));

    let ops = null;
    if (midA && midB) {
      ops = myers(tokenize(midA), tokenize(midB), 3000);
      if (!ops) ops = myers(splitLines(midA), splitLines(midB), 3000);
    }
    if (ops) for (const [t, tok] of ops) pushSeg(segs, t, tok);
    else { pushSeg(segs, -1, midA); pushSeg(segs, 1, midB); }

    pushSeg(segs, 0, A.slice(A.length - s));
    return cleanup(segs);
  }

  function stats(segs) {
    let ins = 0, del = 0;
    for (const [t, s] of segs) { if (t > 0) ins += s.length; else if (t < 0) del += s.length; }
    return { ins, del };
  }

  const api = { diffText, stats, tokenize, myers };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.MdDiff = api;
})(typeof window !== 'undefined' ? window : globalThis);
