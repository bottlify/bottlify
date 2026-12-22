/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * PROTOTYPE, never merged: the functions, blocks and jump tables a pass at load finds in a
 * PE image, with no symbols and no code made. See README.md beside it.
 *
 *     node tools/prototype/skeleton-scan/scan.mjs image.exe [--ran blocks.json]
 *         [--truth symbols.txt] [--json out.json] [--warm N]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const args = process.argv.slice(2); const opt = n => { const i = args.indexOf(n); return i < 0 ? null : args[i + 1]; };
const { decodeScratch, MODE_64 } = await import('../../../modules/cork/src/decode/decoder.js');
export function scan(file) {
    const v = new DataView(file.buffer, file.byteOffset, file.byteLength); const u16 = a => v.getUint16(a, true), u32 = a => v.getUint32(a, true);
    const pe = u32(0x3c), n = u16(pe + 6), oh = pe + 24, wide = u16(oh) === 0x20b, soh = u16(pe + 20);
    const base = wide ? Number(v.getBigUint64(oh + 24, true)) : u32(oh + 28), size = u32(oh + 56), dir = i => { const at = oh + (wide ? 112 : 96) + i * 8; return i < u32(oh + (wide ? 108 : 92)) ? [u32(at), u32(at + 4)] : [0, 0]; };
    const mem = new Uint8Array(size + 16); const secs = [];
    for (let i = 0; i < n; i++) { const s = oh + soh + i * 40, vs = u32(s + 8), va = u32(s + 12), rs = u32(s + 16), rp = u32(s + 20), fl = u32(s + 36);
        mem.set(file.subarray(rp, rp + Math.min(rs, vs || rs)), va); secs.push({ va, end: va + (vs || rs), code: !!(fl & 0x20000000), drop: !!(fl & 0x02000000), data: !!(fl & 0x40) }); }
    const m = new DataView(mem.buffer); const text = secs.filter(s => s.code); const isCode = r => { for (const s of text) if (r >= s.va && r < s.end) return true; return false; };
    const mode = wide ? MODE_64 : undefined; const read = a => mem[a - base] ?? 0;
    const t0 = performance.now();
    const relocs = new Set(); { let [r, l] = dir(5); const end = r + l; while (r && r + 8 <= end) { const page = m.getUint32(r, true), sz = m.getUint32(r + 4, true); if (sz < 8) break; for (let k = r + 8; k < r + sz; k += 2) { const e = m.getUint16(k, true); if (e >> 12 === 3 || e >> 12 === 10) relocs.add(page + (e & 0xfff)); } r += sz; } }
    const kinds = {}; const starts = new Map(); const work = []; const blockOf = new Map(); // block rva -> owner
    const seed = (r, kind) => { if (r >= 0 && isCode(r) && !starts.has(r)) { starts.set(r, kind); work.push(r); } };
    const tables = new Map(); let insns = 0; const inside = new Uint8Array(size);
    const ptr = r => wide ? Number(m.getBigUint64(r, true)) - base : m.getUint32(r, true) - base;
    const readTable = (at, from, step, limit = 1024) => { // entries from rva `at`
        if (tables.has(at)) return tables.get(at); const out = [];
        for (let i = 0; i < limit && at + i * step + step <= size; i++) { const slot = at + i * step; if (i && tables.has(slot)) break;
            const t = from === null ? (relocs.size && !relocs.has(slot) ? -1 : ptr(slot)) : m.getInt32(slot, true) + from; if (!isCode(t)) break; out.push(t); }
        tables.set(at, out); return out; };
    const edges = new Map(); const edge = (a, t) => { const l = edges.get(a); if (l) l.push(t); else edges.set(a, [t]); };
    const explore = f => { const todo = [f];
        while (todo.length) { const b = todo.pop(); if (blockOf.has(b) || !isCode(b)) continue; blockOf.set(b, f); if (inside[b]) continue; /* its rest is decoded: a way into the middle only splits it */ let cur = b; let at = b; const walked = []; let lea = -1, load = null, bound = 0;
            for (let k = 0; k < 65536; k++) { /* a jump left with no table is walked to again by a block that brings its base */ if (inside[at] === 1 || inside[at] === 2 && lea < 0) { if (at !== cur) edge(cur, at); break; } const i = decodeScratch(read, at + base, mode); if (!i.op || !i.length) break; insns++; inside[at] = 1; if (wide) walked.push(at); const next = at + i.length; const o = i.operands, op = i.op;
                if (op === 'lea' && o[1].rip) lea = Number(o[1].disp) - base + 0; else if (op === 'lea' && wide && o[1].base === undefined && o[1].index === undefined) lea = Number(o[1].disp) - base;
                if ((op === 'mov' || op === 'movsxd') && o[1]?.kind === 'mem' && (o[1].index ?? -1) >= 0 && (o[1].scale === 4 || o[1].scale === 8)) load = { reg: o[0].reg, op, size: o[1].size, base: o[1].base ?? -1, disp: Number(o[1].disp ?? 0), scale: o[1].scale };
                if (op === 'jmp') { if (o[0].kind === 'rel') { const t = o[0].target - base; if (starts.has(t) && t !== f) { /* a tail call */ } else { todo.push(t); edge(cur, t); } }
                    else { let list = null; const d = o[0].kind === 'mem' && (o[0].index ?? -1) >= 0 ? { base: o[0].base ?? -1, disp: Number(o[0].disp ?? 0), scale: o[0].scale, size: o[0].size } : o[0].kind === 'reg' ? load : null;
                        if (d && d.base < 0) list = readTable(d.disp - base, null, d.scale); else if (d && lea >= 0 && d.scale === 4) list = readTable(lea + d.disp, lea, 4); else if (d && lea >= 0) list = readTable(lea + d.disp, null, 8);
                        if (list) for (const t of list) { todo.push(t); edge(cur, t); } else for (const w of walked) inside[w] = 2; } break; }
                if (op === 'call') { if (o[0].kind === 'rel') { const t = o[0].target - base; if (t !== next) seed(t, 'call'); } at = next; edge(cur, at); if (blockOf.has(at)) break; blockOf.set(at, f); cur = at; continue; }
                if (op === 'ret' || i.faults === 'halt' || i.faults === 'invalid') break;
                if (i.cc !== undefined && op[0] === 'j' || op.startsWith('loop') || op === 'jecxz') { todo.push(o[0].target - base); todo.push(next); edge(cur, o[0].target - base); edge(cur, next); break; }
                at = next; if (blockOf.has(at)) { edge(cur, at); break; } } } };
    const drain = () => { while (work.length) explore(work.shift()); };
    const [xr, xl] = dir(3); const pd = []; if (wide) for (let r = xr; r && r + 12 <= xr + xl; r += 12) { const s = m.getUint32(r, true), u = m.getUint32(r + 8, true); if (!(mem[u] >> 3 & 4)) pd.push(s); }
    seed(u32(oh + 16), 'entry'); for (const s of pd) seed(s, 'pdata');
    const [er] = dir(0); if (er) { const c = m.getUint32(er + 20, true), t = m.getUint32(er + 28, true); for (let i = 0; i < c; i++) seed(m.getUint32(t + i * 4, true), 'export'); }
    drain();
    const inTable = new Set(); const pointed = new Set();
    if (relocs.size) for (const r of relocs) { const t = ptr(r); if (isCode(t)) pointed.add(t); }
    else for (const s of secs) if (!s.code && !s.drop && s.data) for (let r = s.va; r + (wide ? 8 : 4) <= s.end; r += wide ? 8 : 4) { const t = ptr(r); if (isCode(t)) pointed.add(t); }
    for (const l of tables.values()) for (const t of l) inTable.add(t);
    // Code pointers in ascending order; one inside an instruction or a block already known is no start.
    for (const t of [...pointed].sort((a, b) => a - b)) if (!inTable.has(t) && !blockOf.has(t) && !inside[t]) { seed(t, relocs.size ? 'reloc' : 'scan'); drain(); }
    const ms = performance.now() - t0; const blocks = [...blockOf.keys()].sort((a, b) => a - b); const fs = [...starts.keys()].sort((a, b) => a - b);
    // The blocks on a loop of their function: a way into a decoded block split it, its first part going on into the second.
    { let last = -1; for (const b of blocks) { if (edges.has(b)) last = b; else if (last >= 0 && blockOf.get(last) === blockOf.get(b)) { edges.set(b, edges.get(last)); edges.set(last, [b]); last = b; } } }
    const looped = []; { const order = new Map(), low = new Map(), on = new Set(), st = []; let c = 0; const out = b => (edges.get(b) ?? []).filter(t => blockOf.get(t) === blockOf.get(b));
        for (const root of blocks) { if (order.has(root)) continue; const work = [[root, out(root), 0]]; order.set(root, ++c); low.set(root, c); st.push(root); on.add(root);
            while (work.length) { const w = work[work.length - 1]; if (w[2] < w[1].length) { const t = w[1][w[2]++]; if (!order.has(t)) { order.set(t, ++c); low.set(t, c); st.push(t); on.add(t); work.push([t, out(t), 0]); } else if (on.has(t)) low.set(w[0], Math.min(low.get(w[0]), order.get(t))); continue; }
                work.pop(); if (work.length) { const p = work[work.length - 1][0]; low.set(p, Math.min(low.get(p), low.get(w[0]))); }
                if (low.get(w[0]) === order.get(w[0])) { const comp = []; let x; do { x = st.pop(); on.delete(x); comp.push(x); } while (x !== w[0]); if (comp.length > 1 || w[1].includes(w[0])) looped.push(...comp); } } } }
    const varint = d => d < 128 ? 1 : d < 16384 ? 2 : 3; let bytes = 0; let p = 0; for (const b of blocks) { bytes += varint(b - p); p = b; } p = 0; for (const f of fs) { bytes += varint(f - p); p = f; } for (const l of tables.values()) bytes += 4 + 2;
    for (const k of starts.values()) kinds[k] = (kinds[k] ?? 0) + 1;
    return { base, size, mem, wide, text: text.reduce((s, x) => s + x.end - x.va, 0), ms, insns, relocs: relocs.size, starts: fs.map(f => f + base), kinds, blocks: blocks.map(b => b + base), looped: looped.map(b => b + base), tables: [...tables].filter(t => t[1].length > 1).length, bytes };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
const f = args[0]; const file = new Uint8Array(readFileSync(f)); const warm = Number(opt('--warm') ?? 3); let first; let r; for (let i = 0; i < warm; i++) { r = scan(file); first ??= r.ms; }
console.log('on a loop', r.looped.length, 'of', r.blocks.length); console.log(`${f.split('/').pop()}: ${r.wide ? 64 : 32} bits, code ${r.text} B, ${r.insns} instructions, relocations ${r.relocs}; ${r.starts.length} functions ${JSON.stringify(r.kinds)}, ${r.blocks.length} blocks, ${r.tables} tables; first ${first.toFixed(0)} ms, warm ${r.ms.toFixed(0)} ms; skeleton ${r.bytes} B`);
if (opt('--ran')) { const ran = JSON.parse(readFileSync(opt('--ran'))).map(x => x[0]).filter(a => a >= r.base && a < r.base + 0x2000000); const bl = new Set(r.blocks); const miss = ran.filter(a => !bl.has(a));
    console.log(`  blocks that ran ${ran.length}, in the skeleton ${ran.length - miss.length} (${(100 * (1 - miss.length / ran.length)).toFixed(1)} %)`);
    if (opt('--truth')) { const syms = [...new Set(readFileSync(opt('--truth'), 'utf8').trim().split('\n').map(l => parseInt(l.split(' ')[0], 16)))].sort((a, b) => a - b); const own = a => { let l = 0, h = syms.length - 1; while (l < h) { const k = l + h + 1 >> 1; if (syms[k] <= a) l = k; else h = k - 1; } return syms[l]; };
        const entered = new Set(ran.filter(a => a <= syms[syms.length - 1]).map(own)); const found = new Set(r.starts); const s = new Set(syms); const lost = [...entered].filter(a => !found.has(a));
        console.log(`  functions a run entered ${entered.size}, found ${entered.size - lost.length} (${(100 * (1 - lost.length / entered.size)).toFixed(1)} %); starts that are no symbol ${r.starts.filter(a => !s.has(a)).length} of ${r.starts.length}`, lost.slice(0, 6).map(x => x.toString(16))); } }
if (opt('--json')) writeFileSync(opt('--json'), JSON.stringify({ starts: r.starts, blocks: r.blocks, looped: r.looped }));
}
