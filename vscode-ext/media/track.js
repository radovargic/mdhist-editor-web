/* Sledovanie zmien voči checkpointu („track changes“).
   Anotovaný text = pole úsekov [typ, text]: 0 = pôvodný (z checkpointu), 1 = pridaný, -1 = zmazaný.
   Živý text (aktuálny stav) = úseky typu 0 a 1.
   Zmeny sa NEpočítajú diffom, ale aplikujú sa po operáciách:
   - zmazanie pôvodného textu -> označí sa ako zmazaný (preškrtnutý),
   - zmazanie pridaného textu -> úplne zmizne,
   - vloženie -> pridaný text za prípadný zmazaný úsek v mieste vloženia. */
(function (global) {
  'use strict';

  function norm(segs) {
    const out = [];
    for (const [t, s] of segs) {
      if (!s) continue;
      const last = out[out.length - 1];
      if (last && last[0] === t) out[out.length - 1] = [t, last[1] + s];
      else out.push([t, s]);
    }
    return out;
  }

  function fromText(text) { return text ? [[0, text]] : []; }

  function live(segs) {
    let s = '';
    for (const [t, x] of segs) if (t >= 0) s += x;
    return s;
  }

  function annLength(segs) { let n = 0; for (const [, x] of segs) n += x.length; return n; }

  // anotovaná pozícia -> počet živých znakov pred ňou
  function annToLive(segs, a) {
    let acc = 0, L = 0;
    for (const [t, x] of segs) {
      if (acc + x.length >= a) { if (t >= 0) L += a - acc; return L; }
      acc += x.length;
      if (t >= 0) L += x.length;
    }
    return L;
  }

  // živá pozícia -> anotovaná; 'start' = hneď za živým znakom L-1 (pred zmazaným úsekom),
  // 'end' = tesne pred živým znakom L (za zmazaným úsekom)
  function liveToAnn(segs, L, bias) {
    let acc = 0, l = 0;
    for (let i = 0; i < segs.length; i++) {
      const [t, x] = segs[i];
      if (t < 0) {
        if (l === L && bias === 'start') return acc;
        acc += x.length;
        continue;
      }
      if (l + x.length > L || (l + x.length === L && bias === 'start')) return acc + (L - l);
      l += x.length; acc += x.length;
    }
    return acc;
  }

  function split(segs, a) {
    const L = [], R = [];
    let acc = 0;
    for (const sg of segs) {
      const [t, x] = sg;
      if (acc + x.length <= a) L.push(sg);
      else if (acc >= a) R.push(sg);
      else { L.push([t, x.slice(0, a - acc)]); R.push([t, x.slice(a - acc)]); }
      acc += x.length;
    }
    return [L, R];
  }

  function deleteAnn(segs, a, b) {
    if (b <= a) return segs;
    const [L, rest] = split(segs, a);
    const [M, R] = split(rest, b - a);
    const mid = [];
    for (const [t, x] of M) if (t !== 1) mid.push([-1, x]);
    return norm(L.concat(mid, R));
  }

  function insertAnn(segs, a, s) {
    if (!s) return segs;
    const [L, R] = split(segs, a);
    return norm(L.concat([[1, s]], R));
  }

  function deleteLive(segs, L1, L2) {
    if (L2 <= L1) return segs;
    return deleteAnn(segs, liveToAnn(segs, L1, 'end'), liveToAnn(segs, L2, 'start'));
  }

  function insertLive(segs, L, s) { return insertAnn(segs, liveToAnn(segs, L, 'end'), s); }

  // revízia histórie {p, d, i}; jemne sa rozloží diffom, aby zlúčené úpravy neoznačili nezmenený text
  function applyRevision(segs, r, diffText) {
    if (!r.d) return insertLive(segs, r.p, r.i);
    if (!r.i) return deleteLive(segs, r.p, r.p + r.d.length);
    let L = r.p;
    for (const [t, s] of diffText(r.d, r.i)) {
      if (t === 0) L += s.length;
      else if (t < 0) segs = deleteLive(segs, L, L + s.length);
      else { segs = insertLive(segs, L, s); L += s.length; }
    }
    return segs;
  }

  // živý text v rozsahu anotovaných pozícií
  function liveSlice(segs, a, b) {
    let acc = 0, out = '';
    for (const [t, x] of segs) {
      const s = Math.max(a, acc), e = Math.min(b, acc + x.length);
      if (t >= 0 && e > s) out += x.slice(s - acc, e - acc);
      acc += x.length;
      if (acc >= b) break;
    }
    return out;
  }

  // celý zobrazený text (aj zmazaný) v rozsahu anotovaných pozícií
  function annSlice(segs, a, b) {
    let acc = 0, out = '';
    for (const [, x] of segs) {
      const s = Math.max(a, acc), e = Math.min(b, acc + x.length);
      if (e > s) out += x.slice(s - acc, e - acc);
      acc += x.length;
      if (acc >= b) break;
    }
    return out;
  }

  function stats(segs) {
    let ins = 0, del = 0;
    for (const [t, x] of segs) { if (t > 0) ins += x.length; else if (t < 0) del += x.length; }
    return { ins, del };
  }

  const api = { norm, fromText, live, annLength, annToLive, liveToAnn, deleteAnn, insertAnn, deleteLive, insertLive, applyRevision, liveSlice, annSlice, stats };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.MdTrack = api;
})(typeof window !== 'undefined' ? window : globalThis);
