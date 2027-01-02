/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What is interpreted, counted by why it is not translated (`interpretedBy`, met-code.js). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { placesOf } from '../../../../../cork/src/interp-builds.js';
import * as engine from '../../../../../cork/src/index.js';
import { le } from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000, CODE = 0x20000,
    RARE = CODE + 0x1000, STACK = [0x80000, 0x90000];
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

/** The records the interpreter keeps of the instructions it read. */
const { count: RECORDS = 0 } = placesOf(0);
/** A loop of so many, add eax, n each. @param {number} many */
const loopOf = many=>[...Array.from({ length: many }, (_, k)=>[0x83, 0xc0, k & 127]).flat(),
    0xff, 0xcd, 0x0f, 0x85, ...le(-3 * many - 8), 0xf4];

/** @param {32 | 64} bits @param {number | false} interpretedBy
 * @param {{ program?: number[], turns?: number, hotThreshold?: number, hotDecay?: number,
 *     manyRead?: boolean, between?: (h: any, slice: number) => void | Promise<void>,
 *     tellInterpreted?: (brief: Record<string, any>) => void }} [how] */
async function run(bits, interpretedBy, how = {}){
    const { program = PROGRAM, turns = TURNS, hotThreshold = 64, hotDecay, between,
        tellInterpreted, manyRead = false } = how;
    const memory = await createMemory({ memory: { hot: manyRead ? 2 ** 26 : 2 ** 25,
        window: 2 ** 27 } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory, bits,
        memorySize: 2 ** 25, space: bits === 64 ? 2 ** 33 : 2 ** 32, trapPort: 0x1234,
        entryVector: 0x7000, initialStack: STACK[1] - 0x100, stack: /** @type {any} */ (STACK),
        closedBelow: FRAME, pageFile: testPageFile(), tellInterpreted, cork: {
            sliceMs: Infinity, hotThreshold, hotDecay, worker: false, clock: 'virtual',
            interpretedBy, manyRead } });
    for (const [from, to] of [[CODE, CODE + 6 * FRAME], STACK])
    {
        assert.ok(h.back(from, to));
    }
    h.writePhysical(CODE, Uint8Array.from(program));
    program === PROGRAM && h.writePhysical(RARE, Uint8Array.from(SELDOM));
    for (const [name, value] of Object.entries({ eax: 1, ebp: turns, esp: STACK[1] - 0x100,
        eip: CODE }))
    {
        h.writeReg32(/** @type {'eax'} */ (name), value);
    }
    const ran = [];
    while (!h.halted())
    {
        ran.push(h.runSlice(3000));
        await between?.(h, ran.length);
        await h.cork().translatePending();
    }
    const { metCode, interpreted, regionPace, lentRecords } = h.corkDiagnostics();
    const eax = h.readReg32('eax');
    await h.cork().flush();
    memory.close();
    return { metCode, regionPace, interpreted, ran, eax, lentRecords };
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
    test(`an instruction read again is told by what became of its record, ${bits} bits`, async()=>{
        const never = { hotThreshold: 2 ** 24 };
        // Fewer than there are records, the constant of the first written once over.
        const few = await run(bits, 0, { ...never, between: (h, slice)=>void (slice === 2
            && h.writePhysical(CODE + 1, Uint8Array.of(21))) });
        assert.equal(few.metCode.read.rewritten, 1);
        assert.equal(few.metCode.read.pushedOut, 0);
        const turns = 12;
        /** What of a loop's instructions was read again, a turn. @param {number} many */
        const again = async many=>{
            const { read } = (await run(bits, 0, { ...never, program: loopOf(many), turns }))
                .metCode;
            assert.equal(read.rewritten, 0);
            return read.pushedOut / many / (turns - 1);
        };
        // Half as many as there are, round and round: read but once, or so.
        assert.ok(await again(RECORDS / 2) < 0.01);
        // Half as many again as there are: a good part has its record still, not none.
        const some = await again(1.5 * RECORDS);
        assert.ok(some > 0.2 && some < 0.7, `${some}`);
    });

    test(`a loop longer than what is kept is lent room for more, and runs the same, ${bits} bits`,
        async()=>{
            const loop = { hotThreshold: 2 ** 24, program: loopOf(1.5 * RECORDS), turns: 40 };
            const [lent, kept] = [await run(bits, 0, { ...loop, hotDecay: 2 ** 17 }),
                await run(bits, 0, loop)];
            assert.deepEqual([lent.eax, lent.interpreted], [kept.eax, kept.interpreted]);
            assert.deepEqual([lent.lentRecords.lent, kept.lentRecords.lent], [1, 0]);
            const [less, more] = [lent, kept].map(one=>one.metCode.read.pushedOut);
            assert.ok(less < more / 2, `${less} read again, ${more} without`);
        });

    test(`a loop four times what is kept is read once where the most is, and runs the same, ${bits
    } bits`, async()=>{
        const loop = { hotThreshold: 2 ** 24, program: loopOf(4 * RECORDS), turns: 8 };
        const [most, kept] = [await run(bits, 0, { ...loop, manyRead: true }),
            await run(bits, 0, loop)];
        assert.deepEqual([most.eax, most.interpreted], [kept.eax, kept.interpreted]);
        assert.ok(most.metCode.read.pushedOut < 0.1 * 4 * RECORDS);
        assert.ok(kept.metCode.read.pushedOut > 4 * 4 * RECORDS);
    });

    test(`an executor at work says what was counted unasked, ${bits} bits`, async()=>{
        /** @type {any[]} */
        const told = [];
        const { metCode } = await run(bits, 0, {
            between: (_, slice)=>(slice === 20 ? new Promise(done=>void setTimeout(done, 3100))
                : undefined),
            tellInterpreted: brief=>told.push(brief) });
        assert.equal(told.length, 1);
        const [{ metCode: then, regionPace, allRetired, instructionsRead }] = told;
        assert.ok(then.ran > 0 && then.ran <= metCode.ran);
        assert.ok(regionPace.instructions > 0 && allRetired > 3000 * 20 && instructionsRead > 0);
    });
}
