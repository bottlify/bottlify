/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What is interpreted, counted by why it is not translated (`interpretedBy`, met-code.js). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { le } from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000, CODE = 0x20000, RARE = CODE + 0x1000, STACK = [0x80000, 0x90000];
const TURNS = 4000;

/** ebp turns of: a loop of 20 by ecx; and, every 256th turn, a call of RARE. */
const PROGRAM = (()=>{
    // mov ecx, 20; L: add eax, ecx; rol eax, 3; dec ecx; jnz L; test ebp, 0xff; jnz past
    const code = [0xb9, ...le(20), 0x01, 0xc8, 0xc1, 0xc0, 3, 0xff, 0xc9, 0x75, 0xf7,
        0xf7, 0xc5, ...le(0xff), 0x75, 5];
    code.push(0xe8, ...le(RARE - CODE - code.length - 5));
    // past: dec ebp; jnz the start; hlt
    code.push(0xff, 0xcd, 0x0f, 0x85);
    code.push(...le(-code.length - 4), 0xf4);
    return code;
})();
/** xor eax, n; ret */
const SELDOM = [0x35, ...le(0x1234567), 0xc3];

/** @param {32 | 64} bits @param {number | false} interpretedBy */
async function run(bits, interpretedBy){
    const memory = await createMemory({ memory: { hot: 2 ** 25, window: 2 ** 27 } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory, bits,
        memorySize: 2 ** 25, space: bits === 64 ? 2 ** 33 : 2 ** 32, trapPort: 0x1234,
        entryVector: 0x7000, initialStack: STACK[1] - 0x100, stack: /** @type {any} */ (STACK),
        closedBelow: FRAME, pageFile: testPageFile(), cork: { sliceMs: Infinity, hotThreshold: 64,
            worker: false, clock: 'virtual', interpretedBy } });
    for (const [from, to] of [[CODE, CODE + FRAME], STACK])
    {
        assert.ok(h.back(from, to));
    }
    h.writePhysical(CODE, Uint8Array.from(PROGRAM));
    h.writePhysical(RARE, Uint8Array.from(SELDOM));
    for (const [name, value] of Object.entries({ eax: 1, ebp: TURNS, esp: STACK[1] - 0x100,
        eip: CODE }))
    {
        h.writeReg32(/** @type {'eax'} */ (name), value);
    }
    // The count begins by a timer, and loads what it reports with.
    for (let k = 0; k < 400 && (h.corkDiagnostics().metCode === null) === (interpretedBy !== false);
        k++)
    {
        await new Promise(done=>void setTimeout(done, 5));
    }
    const ran = [];
    while (!h.halted())
    {
        ran.push(h.runSlice(3000));
        await h.cork().translatePending();
    }
    const { metCode, interpreted, regionPace } = h.corkDiagnostics();
    const eax = h.readReg32('eax');
    await h.cork().flush();
    memory.close();
    return { metCode, regionPace, interpreted, ran, eax };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`what is interpreted is told by why, and nothing else changes, ${bits} bits`, async()=>{
        const counted = await run(bits, 0), plain = await run(bits, false);
        assert.equal(plain.metCode, null);
        assert.deepEqual([counted.ran, counted.eax, counted.interpreted],
            [plain.ran, plain.eax, plain.interpreted]);
        const { ran, leftOut, byWhy, asItRan, top } = counted.metCode;
        // Each instruction the interpreter ran is under one cause.
        assert.equal(ran, counted.interpreted);
        assert.equal(leftOut, 0);
        for (const sums of [Object.values(asItRan),
            Object.values(byWhy).map((/** @type {any} */ one)=>one.ran)])
        {
            assert.equal(sums.reduce((all, one)=>all + one, 0), ran);
        }
        const at = (/** @type {number} */ address)=>top.find((/** @type {any} */ one)=>
            one.address === address);
        // Called once in 256 turns: never hot, and each of its runs is counted.
        assert.deepEqual([at(RARE)?.why, at(RARE)?.times], ['cold: not often enough yet',
            Math.floor(TURNS / 256)]);
        // The one report asked for has the regions' pace too.
        assert.ok(counted.regionPace.instructions > 0);
        assert.ok(byWhy['translated by now'].ran > 0, 'the loop, interpreted till it was hot');
    });
}
