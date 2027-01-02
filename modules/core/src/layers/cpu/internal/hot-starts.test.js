/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHotStarts } from './hot-starts.js';
import { createWasmInterpreter, loadInterpreter, WASM_INTERPRETER_AREA }
    from '../../../../../cork/src/interp-wasm.js';
import { ownLayout, pagesFor, tablesSize } from '../../../../../cork/src/runtime/layout.js';
import { random } from '../../../../../cork/src/testing/seeded-pieces.js';

const START = 0x1000, OTHER = 0x2000, SLOTS = 1 << 20;

await loadInterpreter({ bits: 32 });

/** The interpreter's own, and the counts they go by. @param {boolean} warmCode */
const inRust = warmCode=>(/** @type {number} */ threshold)=>{
    const layout = ownLayout({ ramSize: 0x10000, hashSlots: 1 << 16 });
    const area = layout.tables + tablesSize(layout);
    const initial = pagesFor(layout, tablesSize(layout) + WASM_INTERPRETER_AREA);
    const memory = new WebAssembly.Memory({ initial, maximum: initial });
    const tier = createWasmInterpreter({ memory, layout, area, hotThreshold: threshold,
        trapPort: 0x1234, parkBase: 0xffff0000, warmCode });
    assert.ok(tier);
    return { counts: tier.hotCounts, hot: tier.hotStarts };
};
/** @param {boolean} warm */
const inJavaScript = warm=>(/** @type {number} */ threshold)=>{
    const counts = new Uint8Array(SLOTS);
    return { counts, hot: createHotStarts(counts, threshold, warm) };
};

for (const [where, of] of /** @type {const} */ (
    [['Rust', inRust(false)], ['JavaScript', inJavaScript(false)],
        ['Rust, warm code', inRust(true)], ['JavaScript, warm code', inJavaScript(true)]]))
{
    /** @param {number} threshold */
    const machine = threshold=>{
        const { counts, hot } = of(threshold);
        /** A start jumped to so many times, as the interpreter counts it: when it was a candidate.
         * @param {number} address @param {number} times */
        const jump = (address, times)=>{
            for (let i = 1; i <= times; i++)
            {
                const count = ++counts[address >>> 2];
                if (count >= threshold && (count & count - 1) === 0 && hot.still(address))
                {
                    return i;
                }
            }
            return 0;
        };
        return { hot, jump, counts };
    };

    test(`a start hot in one slice is a candidate once it is hot in a later one too, in `
        + `${where}`, ()=>{
        const { hot, jump, counts } = machine(64);
        assert.equal(jump(START, 500), 0, 'a burst of one slice');
        assert.equal(jump(OTHER, 63), 0);
        hot.next();
        assert.ok(counts[START >>> 2] > 0, 'a start that ran is counted as one that did');
        hot.next();
        assert.equal(jump(OTHER, 1), 0, 'hot for the first time');
        assert.ok(jump(START, 64) > 0);
    });

    test(`a start past 4 GiB is met again as any other, in ${where}`, ()=>{
        const { hot } = of(64);
        assert.equal(hot.still(0x140001000), false);
        hot.next();
        assert.equal(hot.still(0x140001000), true);
    });

    test(`of a slice's hot starts the first is the first in the next, wherever that `
        + `begins, in ${where}`, ()=>{
        const { hot, jump } = machine(64);
        /** Turns of a loop until one of its starts is a candidate. @param {number[]} starts */
        const candidate = starts=>{
            for (let turn = 0; turn < 64; turn++)
            {
                for (const start of starts)
                {
                    if (jump(start, 1) > 0)
                    {
                        return start;
                    }
                }
            }
            return 0;
        };
        assert.equal(candidate([START, OTHER]), 0);
        hot.next();
        assert.equal(candidate([OTHER, START]), START);
    });

    test(`one at work the whole of a long slice does not wait for the next, in ${where}`, ()=>{
        const { jump } = machine(64);
        const waited = jump(START, 1e5);
        assert.ok(waited > 60 * 64 && waited <= 64 * 64, `${waited} jumps`);
    });

    test(`hot before the counts were halved is hot for the first time after, in ${where}`, ()=>{
        const { hot, jump } = machine(64);
        jump(START, 64);
        hot.forget();
        hot.next();
        assert.equal(jump(START, 64), 0);
        hot.next();
        assert.ok(jump(START, 64) > 0);
    });

    test(`a threshold under the usual one asks for code at once, in ${where}`, ()=>{
        assert.equal(machine(32).jump(START, 100), 32);
    });

    test(`a candidate that runs on is told of at every power of two after, as before, `
        + `in ${where}`, ()=>{
        const { hot, jump, counts } = machine(64);
        jump(START, 64);
        hot.next();
        jump(START, 64);
        assert.equal(counts[START >>> 2], 64);
        assert.equal(jump(START, 100), 64);
        assert.equal(counts[START >>> 2], 128);
    });

    test(`a start asked to be so many times hotter is a candidate at that many times, `
        + `in ${where}`, ()=>{
        for (const [used, wanted] of [[84, 1], [85, 2], [92, 4], [97, 29], [100, 240]])
        {
            const { hot } = of(64);
            // KiB used of a hundred.
            assert.equal(hot.room(used, 100), wanted);
            let told = 1;
            while (!hot.still(START))
            {
                told++;
                // A slice each few times it is hot, so that none is long enough by itself.
                told % 3 === 0 && hot.next();
            }
            assert.ok(told >= wanted && told <= wanted + 4, `${told} times for ${wanted}`);
        }
    });
}

test('the two answer alike, whatever is counted, cooled, halved and used of the room', ()=>{
    for (const [threshold, warm, many] of /** @type {[number, boolean, number][]} */ ([
        ...[32, 64, 128, 200].flatMap(one=>[[one, false, 300], [one, true, 300]]),
        // More than there are places.
        [64, true, 40_000]]))
    {
        const seeded = random(threshold);
        const next = (/** @type {number} */ most)=>Math.floor(seeded() * most);
        const [rust, script] = [inRust(warm)(threshold), inJavaScript(warm)(threshold)];
        const starts = Array.from({ length: many }, ()=>next(2 ** 24) * 256 + next(64) * 4);
        let told = 0;
        for (let step = 0; step < 60_000; step++)
        {
            const what = next(1000);
            const address = starts[Math.min(next(many), next(many))];
            const used = next(200), room = 100 * next(2);
            const both = (/** @type {(hot: any, counts: Uint8Array) => any} */ ask)=>{
                const answers = [rust, script].map(({ hot, counts })=>ask(hot, counts));
                assert.deepEqual(answers[0], answers[1], `step ${step}`);
                return answers[0];
            };
            what < 960 ? told += Number(both((hot, counts)=>[hot.still(address),
                counts[(address >>> 2) & (SLOTS - 1)]])[0])
                : what < 980 ? both(hot=>void hot.next())
                    : what < 985 ? both(hot=>void hot.forget())
                        : what < 990 ? both(hot=>void hot.entered(address))
                            : both(hot=>[hot.room(used, room), hot.heldBack()]);
            what >= 960 && many === 300 && assert.deepEqual(
                starts.map(at=>rust.counts[(at >>> 2) & (SLOTS - 1)]),
                starts.map(at=>script.counts[(at >>> 2) & (SLOTS - 1)]));
        }
        assert.ok(told > 100 && told < 57_000 || threshold < 64 || many > 300, `${told} told`);
    }
});
