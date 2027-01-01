/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program run with the list of what its last run translated (cork's `known-code.js`) against the
 * same one without: what it computes is the same, and the code it comes to is translated before it
 * is interpreted. And what is no list of its own, a list of other bytes at its addresses, one cut
 * short or one of noise, is passed over.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { le } from '../../../../../cork/src/testing/frame-programs.js';
import { random } from '../../../../../cork/src/testing/seeded-pieces.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000, CODE = 0x20000, FUNCTIONS = 0x30000, DATA = 0x50000;
const STACK = [0x80000, 0x90000];
const MANY = 120, SPACING = 0x80;

/** Functions of a few blocks each, called one after another, four thousand times each.
 * @param {number} seed */
function programOf(seed){
    const next = random(seed);
    const pick = (/** @type {number} */ most)=>Math.floor(next() * most);
    const functions = new Uint8Array(MANY * SPACING).fill(0xcc);
    for (let k = 0; k < MANY; k++)
    {
        // imul eax, eax, n; test al, m; jz L; add eax, p; L: xor [DATA + 4k], eax; ret
        const body = [0x69, 0xc0, ...le(pick(2 ** 31) | 1), 0xa8, 1 << pick(8), 0x74, 5,
            0x05, ...le(pick(2 ** 31)), 0x31, 0x04, 0x25, ...le(DATA + 4 * k), 0xc3];
        functions.set(body, k * SPACING);
    }
    /** @type {number[]} */
    const code = [];
    for (let k = 0; k < MANY; k++)
    {
        // mov ecx, 4000; L: call f; dec ecx; jnz L
        code.push(0xb9, ...le(4000));
        code.push(0xe8, ...le(FUNCTIONS + k * SPACING - (CODE + code.length) - 5));
        code.push(0xff, 0xc9, 0x75, 0xf7);
    }
    code.push(0xf4);
    return { code: Uint8Array.from(code), functions };
}

/** @param {32 | 64} bits @param {number} seed @param {Uint8Array | null} list */
async function run(bits, seed, list){
    const memory = await createMemory({ memory: { hot: 2 ** 25, window: 2 ** 27 } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory, bits,
        memorySize: 2 ** 25, space: bits === 64 ? 2 ** 33 : 2 ** 32, trapPort: 0x1234,
        entryVector: 0x7000, initialStack: STACK[1] - 0x100, stack: /** @type {any} */ (STACK),
        closedBelow: FRAME, pageFile: testPageFile(), cork: { sliceMs: Infinity,
            hashSlots: 1 << 16, worker: true, translators: 1 } });
    for (const [from, to] of [[CODE, CODE + FRAME], [FUNCTIONS, FUNCTIONS + FRAME],
        [DATA, DATA + FRAME], STACK])
    {
        assert.ok(h.back(from, to));
    }
    const { code, functions } = programOf(seed);
    h.writePhysical(CODE, code);
    h.writePhysical(FUNCTIONS, functions);
    for (const [name, value] of Object.entries({ eax: 1, esp: STACK[1] - 0x100, eip: CODE }))
    {
        h.writeReg32(/** @type {'eax'} */ (name), value);
    }
    const known = /** @type {any} */ (h.cork()).knownCode;
    list && known.begin(list);
    const turn = ()=>new Promise(go=>{
        setTimeout(go, 5);
    });
    // A film, a menu: the program does nothing yet, and a translator is free.
    for (let quiet = 0, came = -1; quiet < 60; quiet++)
    {
        h.formPending();
        await turn();
        quiet = known.figures().came === came ? quiet : 0;
        ({ came } = known.figures());
    }
    for (let slices = 0; slices < 5000 && !h.halted(); slices++)
    {
        h.runSlice(4000);
        h.formPending();
        await turn();
    }
    assert.ok(h.halted() && h.fault() === null, 'ended');
    const { interpreted, rounds } = h.corkDiagnostics();
    const left = { eax: h.readReg32('eax') >>> 0, data: [...h.readPhysical(DATA, 4 * MANY)] };
    const kept = known.kept(), figures = known.figures();
    await h.cork().flush();
    h.release();
    memory.close();
    return { left, kept, figures, interpreted, rounds };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`what the last run translated is translated before it is asked for, ${bits} bits`,
        async()=>{
            const first = await run(bits, 1, null);
            assert.ok(first.kept !== null && first.figures.met > 20, JSON.stringify(first.figures));
            const second = await run(bits, 1, first.kept);
            assert.deepEqual(second.left, first.left);
            assert.equal(second.figures.listed, first.figures.met);
            assert.ok(second.figures.asked > 20 && second.figures.alike > 20
                && second.figures.otherBytes * 20 < second.figures.alike,
            JSON.stringify(second.figures));
            // What calls them is interpreted until a translator answers, a slice or a few.
            assert.ok(second.interpreted * 2 < first.interpreted,
                `${second.interpreted} interpreted for ${first.interpreted}`);
            // The same program's again, and another's at the same addresses.
            const other = await run(bits, 2, null), misled = await run(bits, 2, first.kept);
            assert.deepEqual(misled.left, other.left);
            assert.ok(misled.figures.asked < second.figures.asked / 4,
                JSON.stringify(misled.figures));
        });
}

test('what is no list is none', async()=>{
    const first = await run(32, 1, null);
    const body = /** @type {Uint8Array} */ (first.kept);
    const next = random(7);
    const noise = Uint8Array.from({ length: 4000 }, ()=>Math.floor(next() * 256));
    const half = body.subarray(0, body.length / 2 | 0);
    for (const list of [new Uint8Array(0), body.subarray(0, 3), half, noise,
        Uint8Array.from([...body.subarray(0, 8), ...noise])])
    {
        const { left } = await run(32, 1, list);
        assert.deepEqual(left, first.left);
    }
});
