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
 * that ran or that a kept block runs on into, and a callee that ran, whole.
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
