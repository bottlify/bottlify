/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a walk told which code ran (`ran` of `formRegion`) takes, over random programs of both
 * widths: the blocks a second look at the whole region would keep, and the same region again
 * when it is formed from its record.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MODE_64 } from '../decode/decoder.js';
import { calleesOf, formRegion, formedWith, waysOn } from '../region.js';

const BASE = 0x1000;

/** @param {number} seed */
const randomly = seed=>()=>{
    seed = Math.imul(seed ^ seed >>> 15, seed | 1);
    seed ^= seed + Math.imul(seed ^ seed >>> 7, seed | 61);
    return (seed ^ seed >>> 14) >>> 0;
};

/**
 * A program of short instructions that branch, call and return among themselves.
 * @param {() => number} next @param {number} count
 */
function program(next, count){
    /** @type {{ at: number, bytes: number[], to?: number }[]} */
    const all = [];
    let at = BASE;
    for (let i = 0; i < count; i++)
    {
        const pick = next() % 12;
        const bytes = pick < 5 ? [0x01, 0xc8] : pick < 9 ? [0x0f, 0x84, 0, 0, 0, 0]
            : pick === 9 ? [0xe9, 0, 0, 0, 0] : pick === 10 ? [0xe8, 0, 0, 0, 0] : [0xc3];
        all.push({ at, bytes, ...pick < 5 || pick > 10 ? {} : { to: next() % count } });
        at += bytes.length;
    }
    const code = new Uint8Array(at - BASE + 16).fill(0xc3);
    for (const { at: from, bytes, to } of all)
    {
        code.set(bytes, from - BASE);
        if (to !== undefined)
        {
            new DataView(code.buffer).setInt32(from - BASE + bytes.length - 4,
                all[to].at - (from + bytes.length), true);
        }
    }
    return { starts: all.map(one=>one.at),
        read: (/** @type {number} */ address)=>code[address - BASE] ?? 0xc3 };
}

/**
 * The blocks to keep of a region formed with everything: from the entry, a branch's target
 * that ran or that a kept block runs on into, and a callee that ran, whole. All of it where
 * the entry is in a loop and nothing kept past that loop ran.
 *
 * @param {import('../region.js').Region} whole @param {(address: number) => boolean} ran
 * @param {boolean} calls  whether callees are formed in
 */
function keptOf({ blocks, entry }, ran, calls){
    const at = new Map(blocks.map(block=>[block.start, block]));
    const own = new Set([entry]);
    /** @type {Set<number>} */
    const called = new Set();
    /** @type {number[]} */
    const work = [entry];
    /** @type {Set<number>} */
    const fallen = new Set();
    for (let start = work.pop(); start !== undefined; start = work.pop())
    {
        const { exit } = /** @type {import('../region.js').Block} */ (at.get(start));
        const block = /** @type {import('../region.js').Block} */ (at.get(start));
        for (const way of waysOn(block, [0]))
        {
            const falls = way === exit.next && ['fallthrough', 'jcc', 'loop', 'trap']
                .includes(exit.kind);
            falls && fallen.add(way);
            if (at.has(way) && !own.has(way) && (falls || ran(way)))
            {
                own.add(way);
                work.push(way);
            }
        }
    }
    // What leads back to the entry, by a search from each block.
    const leadsBack = (/** @type {number} */ from)=>{
        const met = new Set([from]);
        for (const start of met)
        {
            for (const way of waysOn(/** @type {import('../region.js').Block} */ (at.get(start)),
                [0]).filter(to=>own.has(to)))
            {
                if (way === entry)
                {
                    return true;
                }
                met.add(way);
            }
        }
        return false;
    };
    if (leadsBack(entry) && ![...own].some(start=>ran(start) && !leadsBack(start)))
    {
        return new Set(at.keys());
    }
    for (const start of calls ? own : [])
    {
        const block = /** @type {import('../region.js').Block} */ (at.get(start));
        work.push(...calleesOf(block.exit).filter(to=>at.has(to)
            && (ran(to) || to === entry || fallen.has(to))));
    }
    for (let start = work.pop(); start !== undefined; start = work.pop())
    {
        const block = at.get(start);
        if (block !== undefined && !called.has(start))
        {
            called.add(start);
            work.push(...waysOn(block, [0]));
        }
    }
    return new Set([...own, ...called]);
}

/** @param {import('../region.js').Region} region */
const shapeOf = ({ blocks, hash, stops })=>({ hash, stops, blocks: blocks.map(
    ({ start, end, exit })=>[start, end, exit.kind, [...exit.targets], exit.next,
        exit.backEdge, exit.apart]) });

test('the code after a loop never left is taken with its callees, and judged once it was', ()=>{
    // L: dec ecx; jz OUT; jmp L; OUT: call F; ret; F: inc eax; ret
    const code = [0x49, 0x74, 0x02, 0xeb, 0xfb, 0xe8, 0x01, 0, 0, 0, 0xc3, 0x40, 0xc3];
    const read = (/** @type {number} */ address)=>code[address - BASE] ?? 0xc3;
    const [out, callee] = [BASE + 5, BASE + 11];
    const starts = (/** @type {import('../region.js').Region} */ { blocks })=>
        blocks.map(({ start })=>start);
    const never = formRegion(read, BASE, { ran: at=>at === BASE });
    assert.deepEqual(starts(never), starts(formRegion(read, BASE)));
    assert.equal(never.stops, undefined);
    const left = formRegion(read, BASE, { ran: at=>at === BASE || at === out });
    assert.ok(starts(left).includes(out));
    assert.deepEqual(left.stops, [BASE + 10, callee], 'the call was never made');
});

test('a switch\'s case that never ran stays out of a loop never left', ()=>{
    // L: cmp eax, 1; ja OUT; jmp [TABLE + eax*4]; A: dec ecx; jnz L; jmp OUT;
    // B: inc ecx; jmp L; OUT: ret -- an interpreter's loop: what a case never taken leads to
    // is the loop's own, not the code after it.
    const table = BASE + 0x100;
    const [first, second, out] = [BASE + 12, BASE + 17, BASE + 20];
    const code = new Uint8Array(0x200).fill(0xcc);
    code.set([0x83, 0xf8, 0x01, 0x77, 0x0f, 0xff, 0x24, 0x85, table & 0xff, table >>> 8, 0, 0,
        0x49, 0x75, 0xf1, 0xeb, 0x03, 0x41, 0xeb, 0xec, 0xc3]);
    new Uint32Array(code.buffer, 0x100, 2).set([first, second]);
    const read = (/** @type {number} */ address)=>code[address - BASE] ?? 0xcc;
    const starts = (/** @type {import('../region.js').Region} */ { blocks })=>
        blocks.map(({ start })=>start);
    assert.ok([first, second, out].every(at=>starts(formRegion(read, BASE)).includes(at)));
    const region = formRegion(read, BASE, { ran: at=>at === BASE || at === first });
    assert.ok(starts(region).includes(out), 'the way out is taken');
    assert.deepEqual(region.stops, [second]);
});

for (const [bits, mode] of /** @type {const} */ ([[32, undefined], [64, MODE_64]]))
{
    const form = mode === undefined ? {} : { mode };
    test(`a walk told what ran forms what is worth keeping of the whole, ${bits}-bit`, ()=>{
        const next = randomly(bits);
        let stopped = 0;
        for (let round = 0; round < 3000; round++)
        {
            const { starts, read } = program(next, 6 + next() % 40);
            const part = 1 + next() % 7;
            const ranAt = new Set(starts.filter(()=>next() % 8 < part));
            const ran = (/** @type {number} */ address)=>ranAt.has(address);
            const [entry] = starts;
            const alone = { ...form, leafCalls: round % 2 === 0 };
            const whole = formRegion(read, entry, alone);
            const region = formRegion(read, entry, { ...alone, ran });
            assert.deepEqual(shapeOf(formRegion(read, entry,
                { ...alone, ...formedWith({ stops: region.stops }) })), shapeOf(region),
            `round ${round}: formed again from its record`);
            stopped += region.stops === undefined ? 0 : 1;
            if (round % 2 === 1)
            {
                // With no callee formed in, the blocks are the entry's own and none is capped.
                // By bytes: a stop leaves two blocks one.
                const covered = (/** @type {import('../region.js').Region} */ { blocks })=>
                    blocks.reduce((sum, { start, end })=>sum + end - start, 0);
                const kept = keptOf(whole, ran, false);
                assert.equal(covered(region), whole.blocks.filter(({ start })=>kept.has(start))
                    .reduce((sum, { start, end })=>sum + end - start, 0), `round ${round}`);
            }
        }
        assert.ok(stopped > 1000, `${stopped} regions stopped`);
    });

    test(`and the same region again where the caps cut it, ${bits}-bit`, ()=>{
        const next = randomly(bits + 1);
        let differ = 0;
        let moved = 0;
        for (let round = 0; round < 3000; round++)
        {
            const { starts, read } = program(next, 60 + next() % 100);
            const ranAt = new Set(starts.filter(()=>next() % 3 > 0));
            const caps = { ...form, maxBlocks: 4 + next() % 20, maxBytes: 40 + next() % 300 };
            const region = formRegion(read, starts[0], { ...caps, ran: at=>ranAt.has(at) });
            if (region.moved)
            {
                moved++;
                continue;
            }
            const again = formRegion(read, starts[0],
                { ...caps, ...formedWith({ stops: region.stops }) });
            differ += JSON.stringify(shapeOf(again)) === JSON.stringify(shapeOf(region)) ? 0 : 1;
        }
        assert.equal(differ, 0, `${differ} of 3000, ${moved} moved`);
    });
}
