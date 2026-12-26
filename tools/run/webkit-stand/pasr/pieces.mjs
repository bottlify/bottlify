#!/usr/bin/env node
// Whose each piece of a WebKit tab is: a folder of capture.sh -> a table. Every resident page is laid to one row, so the rows add up to the tab.
import { readFileSync, openSync, readSync, fstatSync, closeSync } from 'node:fs';
const [, , dir, NM] = process.argv; const MB = 2 ** 20, PAGE = 4096;
// the maps
const maps = []; let cur; for (const l of readFileSync(dir + '/smaps', 'utf8').split('\n')) { const m = /^([0-9a-f]+)-([0-9a-f]+) (\S+) (\S+) \S+ (\d+)\s*(.*)$/.exec(l); if (m) maps.push(cur = { a: parseInt(m[1], 16), z: parseInt(m[2], 16), p: m[3], off: parseInt(m[4], 16), file: m[6], rss: 0 }); else if (l.startsWith('Rss:')) cur.rss = +l.split(/\s+/)[1] * 1024; }
const bottle = maps.filter(m=>!m.file && m.p[1] === 'w' && m.p[2] !== 'x').reduce((p, m)=>m.rss > p.rss ? m : p); const jsc = maps.find(m=>/libjavascriptcoregtk/.test(m.file)); const base = jsc.a - jsc.off;
// the pages, one buffer a run
const rawIx = readFileSync(dir + '/snap.index'); const ix = new BigUint64Array(rawIx.buffer.slice(rawIx.byteOffset, rawIx.byteOffset + rawIx.length)); const fd = openSync(dir + '/snap.pages'); const size = fstatSync(fd).size; const parts = []; const PART = 2 ** 30; for (let at = 0; at < size; at += PART) { const b = Buffer.allocUnsafeSlow(Math.min(PART, size - at)); let got = 0; while (got < b.length) got += readSync(fd, b, got, b.length - got, at + got); parts.push(b); } closeSync(fd);
const pageAt = new Map(); { let off = 0; for (let i = 0; i < ix.length; i += 2) { const from = Number(ix[i]), n = Number(ix[i + 1]); for (let k = 0; k < n; k += PAGE) pageAt.set((from + k) / PAGE, off + k); off += n; } }
const words = parts.map(b=>new Uint32Array(b.buffer, b.byteOffset, b.length / 4)); const wordAt = (off)=>words[Math.floor(off / PART)][(off % PART) / 4];
const read64 = at=>{ const p = pageAt.get(Math.floor(at / PAGE)); if (p === undefined) return 0; const o = p + at % PAGE; return wordAt(o + 4) * 2 ** 32 + wordAt(o); };
// the pieces
const raw = readFileSync(dir + '/pieces'); const R = new BigUint64Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length)); let n = 0; for (let i = 2; i < R.length; i += 3) if (R[i] === 2n) n++;
let at = new Float64Array(n), len = new Float64Array(n); const kinds = [[], []]; for (let i = 0, k = 0; i < R.length; i += 3) { const kind = Number(R[i + 2]); if (kind === 2) { at[k] = Number(R[i]); len[k++] = Number(R[i + 1]); } else kinds[kind].push([Number(R[i]), Number(R[i + 1])]); }
{ const o = Array.from(at.keys()).sort((x, y)=>at[x] - at[y]); at = Float64Array.from(o, i=>at[i]); len = Float64Array.from(o, i=>len[i]); }
const firstIn = new Map(); for (let i = 0; i < n; i++) { for (let p = Math.floor(at[i] / PAGE); p <= Math.floor((at[i] + len[i] - 1) / PAGE); p++) if (!firstIn.has(p)) firstIn.set(p, i); }
const pieceOf = p=>{ let i = firstIn.get(Math.floor(p / PAGE)); if (i === undefined) return -1; while (i < n && at[i] + len[i] <= p) i++; return i < n && at[i] <= p ? i : -1; };
// names of vtables; cells' classes by their structures
const V = new Map(), names = new Map(); for (const l of readFileSync(NM, 'utf8').split('\n')) { const m = /^([0-9a-f]+) \w (vtable for (.*)|(JSC::\S+::s_info|JSC::\S*s_info))$/.exec(l); if (m && m[3]) V.set(base + parseInt(m[1], 16) + 16, m[3].replace(/JSC::|WTF::|bmalloc::/g, '')); else if (m && m[4]) names.set(base + parseInt(m[1], 16), m[4].replace(/::s_info$/, '').replace(/JSC::/g, '')); }
const own = new Array(n).fill(null); const blocks = [];
const CLASS_AT = 80; const classOf = new Map(); let baseOfStructures = null;
const isBlock = a=>{ const h = read64(a), m = read64(a + 8); const p = pageAt.get(a / PAGE); if (p === undefined) return false; return h > 2 ** 46 && h % 8 === 0 && m > 2 ** 46 && m % 16 === 0 && wordAt(p + 28) >>> 25 === 0x7f && wordAt(p + 32) > 0 && wordAt(p + 32) < 2 ** 20; };
for (let i = 0; i < n; i++) { if (len[i] === 16384 && at[i] % 16384 === 0 && isBlock(at[i])) { own[i] = 'JavaScript cells'; blocks.push(i); } else { const v = V.get(read64(at[i])); if (v) own[i] = v; } }
export const S = { n, at, len, own, blocks, V, names, read64, pieceOf, pageAt, wordAt, maps, bottle, base, kinds };
if (process.argv[1].endsWith('pieces.mjs')) {
 const sum = new Map(); for (let i = 0; i < n; i++) { const k = own[i] ?? (len[i] > 65536 ? 'untold, over 64 KB' : 'untold'); const e = sum.get(k) ?? sum.set(k, [0, 0]).get(k); e[0]++; e[1] += len[i]; }
 console.log('pieces', n, 'MB', (len.reduce((a, b)=>a + b, 0) / MB).toFixed(1), 'vtables known', V.size, 'classes', names.size); for (const [k, [c, b]] of [...sum].sort((a, b)=>b[1][1] - a[1][1]).slice(0, 30)) console.log((b / MB).toFixed(2).padStart(8), String(c).padStart(7), k); }
