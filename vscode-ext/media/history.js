/* História editovania (.mdhist).
   Dokument = počiatočný text + zoznam revízií. Každá revízia je jedna náhrada
   {t: čas v ms, p: pozícia, d: zmazaný text, i: vložený text}, takže sa dá ísť dopredu aj späť.
   Každých KEY_EVERY revízií sa uloží celý text (kľúčový snímok) na rýchle skoky a kontrolu. */
(function (global) {
  'use strict';

  const FORMAT = 'mdhist';
  const VERSION = 1;
  const KEY_EVERY = 200;

  function create(initial, name) {
    const now = Date.now();
    return {
      format: FORMAT, version: VERSION, app: 'Markdown editor with history',
      name: name || 'document', created: now,
      initial: initial || '', current: initial || '',
      revisions: [], keyframes: [], labels: [],
    };
  }

  function isHigh(c) { return c >= 0xd800 && c <= 0xdbff; }
  function isLow(c) { return c >= 0xdc00 && c <= 0xdfff; }

  // jedna súvislá náhrada a -> b
  function span(a, b) {
    const minL = Math.min(a.length, b.length);
    let p = 0;
    while (p < minL && a.charCodeAt(p) === b.charCodeAt(p)) p++;
    if (p > 0 && isHigh(a.charCodeAt(p - 1))) p--;
    let s = 0;
    while (s < minL - p && a.charCodeAt(a.length - 1 - s) === b.charCodeAt(b.length - 1 - s)) s++;
    if (s > 0 && isLow(a.charCodeAt(a.length - s))) s--;
    return { p, d: a.slice(p, a.length - s), i: b.slice(p, b.length - s) };
  }

  function apply(text, r) {
    if (text.substr(r.p, r.d.length) !== r.d) throw new Error('History is corrupted (revision does not match the text).');
    return text.slice(0, r.p) + r.i + text.slice(r.p + r.d.length);
  }

  function unapply(text, r) {
    return text.slice(0, r.p) + r.d + text.slice(r.p + r.i.length);
  }

  function commit(doc, newText, t) {
    if (newText === doc.current) return null;
    const r = Object.assign({ t: t || Date.now() }, span(doc.current, newText));
    doc.revisions.push(r);
    doc.current = newText;
    if (doc.revisions.length % KEY_EVERY === 0) doc.keyframes.push({ rev: doc.revisions.length, text: newText });
    return r;
  }

  // cache posledného rekonštruovaného stavu (na plynulé prehrávanie)
  const caches = new WeakMap();

  // text po aplikovaní prvých n revízií (0 = začiatok, revisions.length = súčasnosť)
  function textAt(doc, n) {
    const N = doc.revisions.length;
    n = Math.max(0, Math.min(N, n));
    if (n === N) return doc.current;
    let c = caches.get(doc);
    let from = 0, text = doc.initial;
    for (const k of doc.keyframes) if (k.rev <= n && k.rev > from) { from = k.rev; text = k.text; }
    if (c && c.rev <= n && c.rev >= from) { from = c.rev; text = c.text; }
    // ísť späť od súčasnosti, ak je to bližšie
    if (N - n < n - from) {
      text = doc.current;
      for (let i = N - 1; i >= n; i--) text = unapply(text, doc.revisions[i]);
    } else {
      for (let i = from; i < n; i++) text = apply(text, doc.revisions[i]);
    }
    caches.set(doc, { rev: n, text });
    return text;
  }

  function timeAt(doc, n) { return n <= 0 ? doc.created : doc.revisions[Math.min(n, doc.revisions.length) - 1].t; }

  // overí, že revízie vedú od initial ku current; vráti chybový text alebo null
  function verify(doc) {
    try {
      let text = doc.initial;
      for (let i = 0; i < doc.revisions.length; i++) {
        text = apply(text, doc.revisions[i]);
        const k = doc.keyframes.find((kf) => kf.rev === i + 1);
        if (k && k.text !== text) return 'Keyframe ' + k.rev + ' does not match.';
      }
      if (text !== doc.current) return 'Reconstructed text does not match the saved current state.';
      return null;
    } catch (e) { return e.message; }
  }

  function parse(json) {
    const doc = JSON.parse(json);
    if (!doc || doc.format !== FORMAT) throw new Error('The file is not in .mdhist format.');
    if (doc.version > VERSION) throw new Error('The file comes from a newer version of the app.');
    doc.initial = doc.initial || '';
    doc.revisions = doc.revisions || [];
    doc.keyframes = doc.keyframes || [];
    doc.labels = doc.labels || [];
    if (typeof doc.current !== 'string') doc.current = null;
    if (doc.current === null) {
      let text = doc.initial;
      for (const r of doc.revisions) text = apply(text, r);
      doc.current = text;
    }
    return doc;
  }

  // JSON čitateľný človekom: hlavička odsadená, každá revízia na jednom riadku
  function serialize(doc) {
    const head = {
      format: doc.format, version: doc.version, app: doc.app, name: doc.name,
      created: doc.created, saved: Date.now(),
      initial: doc.initial, current: doc.current, labels: doc.labels,
    };
    let out = JSON.stringify(head, null, 2).replace(/\n}$/, '');
    out += ',\n  "revisions": [';
    out += doc.revisions.map((r) => '\n    ' + JSON.stringify(r)).join(',');
    out += doc.revisions.length ? '\n  ],' : '],';
    out += '\n  "keyframes": [';
    out += doc.keyframes.map((k) => '\n    ' + JSON.stringify(k)).join(',');
    out += doc.keyframes.length ? '\n  ]' : ']';
    out += '\n}\n';
    return out;
  }

  // zoskupenie revízií po minútach pre panel histórie
  function minuteGroups(doc) {
    const groups = [];
    let g = null;
    doc.revisions.forEach((r, idx) => {
      const key = Math.floor(r.t / 60000);
      if (!g || g.key !== key) {
        g = { key, t: r.t, firstRev: idx, rev: idx + 1, count: 0, ins: 0, del: 0, sampleIns: '', sampleDel: '' };
        groups.push(g);
      }
      g.rev = idx + 1; g.count++; g.tEnd = r.t;
      g.ins += r.i.length; g.del += r.d.length;
      if (g.sampleIns.length < 120) g.sampleIns += r.i;
      if (g.sampleDel.length < 120) g.sampleDel += r.d;
    });
    return groups;
  }

  const api = { create, commit, textAt, timeAt, verify, parse, serialize, minuteGroups, span, apply };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.MdHistory = api;
})(typeof window !== 'undefined' ? window : globalThis);
