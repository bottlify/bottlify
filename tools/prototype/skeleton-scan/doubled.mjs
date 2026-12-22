/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * PROTOTYPE, never merged: which guest code a run's regions hold more than once, and why.
 * See README.md beside it.
 *
 *     node tools/prototype/skeleton-scan/doubled.mjs blocks.json --image FILE[@BASE]... [--top N]
 *
 * blocks.json: { blocks: [[address, count, ...]], regions: [[entry, bytes, [[start, end]...]]] }
 */
import { readFileSync } from 'node:fs';
import { scan } from './scan.mjs';
import { decodeScratch, MODE_64 } from '../../../modules/cork/src/decode/decoder.js';

const args = process.argv.slice(2); const top = Number(args.includes('--top') ? args[args.indexOf('--top') + 1] : 12);
const { blocks, regions } = JSON.parse(readFileSync(args[0], 'utf8'));
if (!Array.isArray(regions) || !regions.length) throw new Error('no `regions` in the blocks file: this run cannot say what is doubled');
const images = args.flatMap((a, i) => args[i - 1] === '--image' ? [a] : []).map(spec => { const m = /^(.*?)(?:@(?:0x)?([0-9a-f]+))?$/i.exec(spec); const r = scan(new Uint8Array(readFileSync(m[1])));
    const at = m[2] ? parseInt(m[2], 16) : r.base; return { ...r, name: m[1].split('/').pop(), at, starts: r.starts.map(s => s - r.base + at) }; });
const imageOf = a => images.find(i => a >= i.at && a < i.at + i.size);
/** The start of the function an address lies in, by the scan; null outside the images. */
const ownerOf = a => { const s = imageOf(a)?.starts; if (!s?.length || a < s[0]) return null; let l = 0, h = s.length - 1; while (l < h) { const k = l + h + 1 >> 1; if (s[k] <= a) l = k; else h = k - 1; } return s[l]; };
const count = new Map(blocks.map(b => [b[0], b[1]]));
/** A block's last instruction: where it goes on in its function, and what it calls. */
const ways = new Map(); const waysOf = (start, end) => { const known = ways.get(start); if (known) return known; const im = imageOf(start); const out = { on: [], calls: [] }; ways.set(start, out); if (!im) return out;
    const read = a => im.mem[a - im.at] ?? 0; let at = start, last = null; while (at < end) { const i = decodeScratch(read, at, im.wide ? MODE_64 : undefined); if (!i.length || !i.op) break; last = { op: i.op, cc: i.cc, rel: i.operands[0]?.kind === 'rel' ? i.operands[0].target : null }; at += i.length; }
    if (!last) return out; if (last.op === 'call') { if (last.rel !== null) out.calls.push(last.rel); out.on.push(at); } else if (last.op === 'jmp') { if (last.rel !== null) out.on.push(last.rel); } else if (last.op !== 'ret') { out.on.push(at); if (last.rel !== null) out.on.push(last.rel); } return out; };
/** The blocks of a region that run on one of its loops, a callee called from a loop among them. */
const looped = spans => { const ends = new Map(spans); const nodes = [...ends.keys()]; const index = new Map(), low = new Map(), on = new Set(), stack = [], out = new Set(); let n = 0;
    for (const root of nodes) { if (index.has(root)) continue; const work = [[root, 0]]; while (work.length) { const f = work[work.length - 1]; const [v] = f; if (f[1] === 0) { index.set(v, n); low.set(v, n++); stack.push(v); on.add(v); }
        const to = waysOf(v, ends.get(v)).on.filter(t => ends.has(t)); if (f[1] < to.length) { const w = to[f[1]++]; if (!index.has(w)) work.push([w, 0]); else if (on.has(w)) low.set(v, Math.min(low.get(v), index.get(w))); if (w === v) out.add(v); continue; }
        work.pop(); if (work.length) { const p = work[work.length - 1][0]; low.set(p, Math.min(low.get(p), low.get(v))); }
        if (low.get(v) === index.get(v)) { const c = []; let w; do { w = stack.pop(); on.delete(w); c.push(w); } while (w !== v); if (c.length > 1) c.forEach(x => out.add(x)); } } }
    const work = [...out]; while (work.length) { const v = work.pop(); for (const c of waysOf(v, ends.get(v)).calls) { const seen = [c]; while (seen.length) { const b = seen.pop(); if (!ends.has(b) || out.has(b)) continue; out.add(b); work.push(b); seen.push(...waysOf(b, ends.get(b)).on); } } }
    return out; };

const holders = new Map(); let held = 0;
for (const [entry, , spans] of regions) { const loops = looped(spans); const mine = ownerOf(entry);
    for (const [start, end] of spans) { held += end - start; const kind = mine === null || ownerOf(start) === null ? 'outside the images' : ownerOf(start) !== mine ? loops.has(start) ? 'callee formed in, on a loop' : 'callee formed in, on no loop' : 'the same function';
        let list = holders.get(start); if (!list) holders.set(start, list = []); list.push([kind, entry, end - start]); } }
let distinct = 0;
const extra = {}; const cold = {}; const functions = new Map();
const order = ['the same function', 'callee formed in, on a loop', 'callee formed in, on no loop', 'outside the images'];
for (const [start, by] of holders) {
    // One holder is the block's own: a region of its function where there is one.
    by.sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
    distinct += by[0][2]; if (by.length < 2) continue; let again = 0;
    for (const [kind, , bytes] of by.slice(1)) { again += bytes; extra[kind] = (extra[kind] ?? 0) + bytes; if (!count.get(start)) cold[kind] = (cold[kind] ?? 0) + bytes; }
    const f = ownerOf(start); const e = functions.get(f) ?? { bytes: 0, regions: new Set() }; e.bytes += again; by.forEach(b => e.regions.add(b[1])); functions.set(f, e); }
const all = Object.values(extra).reduce((a, b) => a + b, 0); if (distinct + all !== held) throw new Error(`the parts do not add up: ${distinct} + ${all}, held ${held}`); const pc = (x, of) => `${(100 * x / of).toFixed(1)} %`;
console.log(`${regions.length} regions hold ${held} bytes of guest code, ${distinct} distinct (${(held / distinct).toFixed(2)}); held again ${all}${count.size ? '' : '; no counts, so what never ran is not measured'}`);
for (const kind of order) if (extra[kind]) console.log(`  ${kind.padEnd(30)} ${String(extra[kind]).padStart(9)} B  ${pc(extra[kind], all).padStart(7)}${count.size ? `   of it never ran ${pc(cold[kind] ?? 0, extra[kind])}` : ''}`);
const split = new Map(); for (const [entry] of regions) { const f = ownerOf(entry); if (f !== null) split.set(f, (split.get(f) ?? 0) + 1); }
const many = [...split.values()].filter(n => n > 1); console.log(`  functions with regions of their own ${split.size}; with more than one ${many.length}, which have ${many.reduce((a, b) => a + b, 0)} of them`);
console.log('most held again, by function:'); for (const [f, e] of [...functions].sort((a, b) => b[1].bytes - a[1].bytes).slice(0, top)) { const im = f === null ? null : imageOf(f); console.log(`  ${String(e.bytes).padStart(8)} B in ${String(e.regions.size).padStart(4)} regions  ${im ? `${im.name}+0x${(f - im.at).toString(16)}` : 'outside the images'}`); }
// The copies past the first, by how many regions hold a block and by how often the block ran. The
// profile counts a block by its address, all its copies together: which copy ran it does not say.
{
    const total = [...holders.values()].reduce((sum, list) => sum + (list.length - 1) * Math.max(...list.map(one => one[2])), 0);
    const by = (name, classes) => {
        const sums = new Map(classes.map(([label]) => [label, 0]));
        for (const [start, list] of holders) { const bytes = (list.length - 1) * Math.max(...list.map(one => one[2]));
            const [label] = classes.find(([, is]) => is(list.length, count.get(start) ?? 0)) ?? []; if (label !== undefined) sums.set(label, sums.get(label) + bytes); }
        console.log(`copies past the first, ${name}: ${[...sums].map(([label, bytes]) => `${label} ${(100 * bytes / Math.max(1, total)).toFixed(0)} %`).join(', ')}`); };
    by('by the regions that hold the block', [['2', n => n === 2], ['3-4', n => n > 2 && n < 5], ['5-8', n => n > 4 && n < 9], ['9 and more', n => n > 8]]);
    by('by the runs of the block', [['none', (_, runs) => runs === 0], ['1-999', (_, runs) => runs < 1000], ['1000-99999', (_, runs) => runs < 1e5], ['100000 and more', () => true]]);
}
