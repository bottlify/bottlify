/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * PROTOTYPE, never merged (`skeleton` in the settings): what a pass over a mapped image knows of
 * its functions, blocks and loops, for judging the skeleton on games
 * (`roadmap/skeleton-plan.md`). A hint: it says what to form together, never what to leave out.
 */

import { imageIn } from '../image.js';
import { isLooped, isStart, scanCode } from '../scan.js';

function scanImage(mem, base){
    const from = performance.now();
    const image = imageIn(mem, base);
    if (image === null) { return { name: '', starts: [], blocks: [], looped: [], ms: 0, text: 0 }; }
    const { blocks, marks } = scanCode(image);
    const those = is=>[...blocks].filter((_, k)=>is(marks[k])).map(at=>at + base);
    return { name: '', starts: those(isStart), blocks: those(()=>true), looped: those(isLooped),
        ms: performance.now() - from, text: image.code.reduce((sum, [a, b])=>sum + b - a, 0) };
}

/** The last of `sorted` at or before `value`, or -1. @param {number[]} sorted @param {number} value */
function before(sorted, value){
    let low = 0, high = sorted.length;
    while (low < high) { const mid = low + high >>> 1; if (sorted[mid] <= value) low = mid + 1; else high = mid; }
    return low - 1;
}

/**
 * The skeleton of the images a process runs code in, each scanned when its first block runs hot.
 *
 * @param {(address: number) => number} read
 * @param {((start: number, end: number) => Uint8Array) | undefined} readBytes
 * @param {number} codeBase  what the image's own pointers have over the translator's addresses
 */
export function createSkeleton(read, readBytes, codeBase){
    /** @type {any[]} */
    const images = [];
    const none = new Set();
    const tried = new Set();
    const word = a => read(a) | read(a + 1) << 8;
    const dword = a => (word(a) | word(a + 2) << 16) >>> 0;
    const scanned = (at, size) => {
        const mem = new Uint8Array(size + 16);
        if (readBytes) mem.set(readBytes(at, at + size)); else for (let i = 0; i < size; i++) mem[i] = read(at + i);
        return scanImage(mem, at + codeBase);
    };
    const imageOf = address => {
        for (const one of images) if (address >= one.at && address < one.at + one.size) return one;
        const granule = Math.floor(address / 0x10000);
        if (none.has(granule)) return null;
        for (let at = granule * 0x10000, k = 0; at > 0 && k < 2048; at -= 0x10000, k++)
        {
            if (word(at) !== 0x5a4d) continue;
            const pe = dword(at + 0x3c);
            if (pe > 0x1000 || dword(at + pe) !== 0x4550) continue;
            const size = dword(at + pe + 24 + 56);
            if (address >= at + size) break;
            const r = scanned(at, size);
            const one = { at, size, r, blocks: new Set(r.blocks), looped: new Set(r.looped), scans: 1, ms: r.ms,
                begun: 0, inside: 0, unknown: 0, missed: 0, stopped: 0 };
            images.push(one);
            return one;
        }
        none.add(granule);
        return null;
    };
    const rva = (one, address) => address + codeBase;
    return {
        tried,
        /** The start of the function an address lies in, or -1. @param {number} address */
        owner(address){
            const one = imageOf(address);
            if (one === null) return -1;
            const k = before(one.r.starts, rva(one, address));
            return k < 0 ? -1 : one.r.starts[k] - codeBase;
        },
        /** @param {number} address */
        looped: address => { const one = imageOf(address); return one !== null && one.looped.has(rva(one, address)); },
        /** A region formed: counted, and an image whose pages were not in memory scanned again. */
        formed(entry, stops){
            const one = imageOf(entry);
            if (one === null) return;
            const at = rva(one, entry);
            if (one.r.starts[before(one.r.starts, at)] === at) one.begun++; else if (one.blocks.has(at)) one.inside++; else { one.unknown++; one.missed++; }
            if (stops > 0) one.stopped++;
            if (one.missed > 100 && one.scans < 4)
            {
                const r = scanned(one.at, one.size);
                Object.assign(one, { r, blocks: new Set(r.blocks), looped: new Set(r.looped), scans: one.scans + 1, ms: one.ms + r.ms, missed: 0 });
            }
        },
        report: () => images.map(one => ({ name: one.r.name, at: one.at + codeBase, size: one.size, code: one.r.text, functions: one.r.starts.length,
            blocks: one.r.blocks.length, looped: one.r.looped.length, scans: one.scans, scanMs: Math.round(one.ms),
            regionsAtAStart: one.begun, regionsInside: one.inside, regionsUnknown: one.unknown, regionsStopped: one.stopped })),
    };
}
