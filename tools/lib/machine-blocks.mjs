/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which machine instructions a run of a guest block executes, told from V8's listing of a region
 * emitted with its blocks marked (`markBlocks`).
 */

import { BLOCK_MARK_ARM, BLOCK_MARK_END } from '../../modules/cork/src/emit/region.js';

/** Where a line of V8's listing jumps to, as a byte of the function; -1 for none. */
const JUMP = /\s(?:j[a-z]+|b(?:\.[a-z]+)?|cbn?z|tbn?z)\s.*<\+0x([0-9a-f]+)>$/;
/** A line control does not go on from, and one it never comes to. */
const TRAP = /\s(?:int3l|ud2)(?:\s|$)/;
const ENDS = /\s(?:jmp|ret[lq]?|br|b|int3l|ud2)(?:\s|$)/;

/**
 * What a run of the code from one of its lines executes up to the next mark, by the shortest of
 * its ways: a guard's far side - a fault, a spent budget, a slow look - is longer, or meets no
 * mark and leaves. The lines to the next mark in memory are not that: V8 lays the cold code of
 * the blocks around behind a block, and a block of three instructions was given 189.
 *
 * @param {string[]} lines @param {number} from @param {ReadonlySet<number>} stops  the marks' lines
 * @param {ReadonlyMap<number, number>} placed  by byte of the function, its line
 * @returns {string[]}
 */
function shortestRun(lines, from, stops, placed){
    /** By line, the one it was come to from. @type {Map<number, number>} */
    const before = new Map([[from, -1]]);
    /** The shortest way that leaves, for a block with no way to another. */
    let out = -1;
    let end = -1;
    for (const at of before.keys())
    {
        if (stops.has(at))
        {
            end = at;
            break;
        }
        const line = lines[at];
        const target = placed.get(Number.parseInt(JUMP.exec(line)?.[1] ?? '', 16));
        const next = ENDS.test(line) ? [] : [at + 1];
        target !== undefined && next.push(target);
        next.length === 0 && out < 0 && !TRAP.test(line) && (out = at);
        for (const to of next)
        {
            to < lines.length && !before.has(to) && before.set(to, at);
        }
    }
    const run = [];
    for (let at = end < 0 ? out : /** @type {number} */ (before.get(end)); at >= 0;
        at = /** @type {number} */ (before.get(at)))
    {
        run.push(lines[at]);
    }
    return run.reverse();
}

/**
 * The machine code of each block, by the marks a diagnostic build stores at
 * their starts (`blockMark`): x86-64 holds the mark as an immediate, arm64 builds
 * it in a register with `mov`/`movk` before the store. A block emitted twice (a
 * hoisted loop's two copies), or whose code the compiler made twice (a loop it
 * unrolled), keeps its cheapest copy, the one its turns mostly run; a block
 * ending in a switch is its code before the case arms and its cheapest arm (each
 * arm marked with `BLOCK_MARK_ARM`), as a run takes one. Each is what a run executes
 * (`shortestRun`), so the prologue, the dispatch and the cold paths belong to no block.
 *
 * @param {string[]} lines  the function's instructions, without the padding
 * @param {number} markOffset  where a mark is stored, in the state page
 * @returns {{ code: Map<number, string[]>, marks: Set<string> }}
 */
export function blockCode(lines, markOffset){
    /** @type {Map<string, string[][]>} by block and copy, each time its mark comes */
    const segments = new Map();
    /** Each mark's line, and whose it is. @type {Map<number, string>} */
    const starts = new Map();
    const marks = new Set();
    for (let i = 0; i < lines.length; i++)
    {
        const line = lines[i];
        let mark = -1;
        // V8 prints x27 as `cp` where it is free for other values.
        const arm = /(movk|movz)\s+([wx]\d+|cp), #0x6b5a(0000)?(, lsl #16)?$/.exec(line);
        const x64 = arm === null ? /0x6b5a([0-9a-f]{4})\b/.exec(line) : null;
        if (x64)
        {
            mark = Number.parseInt(x64[1], 16);
            marks.add(line);
        }
        else if (arm)
        {
            // movz of the low half then movk of the high one, or one movz
            // of the whole when the low half is zero.
            mark = 0;
            marks.add(line);
            const reg = arm[2] === 'cp' ? 'cp' : `[wx]${arm[2].slice(1)}`;
            const low = new RegExp(`movz?\\s+${reg}, #(0x[0-9a-f]+|\\d+)$`)
                .exec(lines[i - 1] ?? '');
            if (arm[1] === 'movk' && low)
            {
                mark = Number(low[1]);
                marks.add(lines[i - 1]);
            }
            // The store of the value made, where it follows close.
            const stored = new RegExp(`str\\s+${arm[2] === 'cp' ? 'w27'
                : `w${arm[2].slice(1)}`}, \\[x\\d+, #${markOffset}\\]`);
            const store = lines.slice(i + 1, i + 4).find(next=>stored.test(next));
            if (store)
            {
                marks.add(store);
            }
        }
        if (mark >= 0)
        {
            const index = mark & 0xfff;
            starts.set(i, index === BLOCK_MARK_END ? '' : `${index}:${mark >> 12}`);
        }
    }
    const stops = new Set(starts.keys());
    const placed = new Map(lines.map((line, i)=>
        [Number.parseInt(line.trim().split(/\s+/)[1], 16), i]));
    for (const [at, key] of starts)
    {
        key !== '' && segments.set(key,
            [...segments.get(key) ?? [], shortestRun(lines, at + 1, stops, placed)]);
    }
    /** @type {Map<number, string[]>} */
    const byIndex = new Map();
    /** @type {Map<number, string[]>} by block, its cheapest switch arm */
    const arms = new Map();
    for (const [key, instances] of segments)
    {
        const [index, copy] = key.split(':').map(Number);
        const kept = copy === BLOCK_MARK_ARM ? arms : byIndex;
        for (const segment of instances)
        {
            const real = segment.filter(line=>!marks.has(line));
            const known = kept.get(index);
            if (known === undefined || real.length < known.length)
            {
                kept.set(index, real);
            }
        }
    }
    // A run of a block that ends in a switch runs its code before the arms and one arm.
    for (const [index, arm] of arms)
    {
        byIndex.set(index, [...byIndex.get(index) ?? [], ...arm]);
    }
    return { code: byIndex, marks };
}
