/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Loops that go over memory by any stride, a byte to 64 KiB, wherever a program's memory lies: in
 * the run its code reads flat, past what the run is made of, and past the run, where a frame is
 * anywhere. A loop's window test answers for many turns at once, and one wider than the run let
 * addresses past it by: the loop left the memory, or read the null range. Each loop runs translated
 * and interpreted, and the two leave the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { le } from '../../../../../cork/src/testing/frame-programs.js';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000, CODE = 0x20000, STACK = [0x700000, 0x720000];
/**
 * A program, by how many frames the run holds as it is begun.
 * @typedef {(held: number) => { code: number[], said: string }} Program
 */

/** The program's half megabyte. */
const AREA = 8 * FRAME;
/** Loops tried at each place, a program each: a region that misses eight times is made otherwise. */
const LOOPS = 12;
const PLACES = [0x300000, 0x1ff0000, 0x30000000, 0x3f000000, 0x40000000, 0x7ff00000, 0x80000000,
    0xfff00000];

/**
 * A loop over `at` and the next half megabyte, by a stride, a few turns, run so many times over
 * that it is translated; what it reads is summed in esi. Each of its four kinds goes by a page a
 * turn first, as what touches memory does.
 * @param {32 | 64} bits @param {number} at @param {number} seed
 */
function programOf(bits, at, seed){
    const next = random(seed);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    const stride = seed <= 4 ? 4096 : pick(2) ? 2 ** pick(17) : 1 + pick(2 ** (1 + pick(16)));
    const turns = 1 + pick(Math.min(40, Math.floor(0x70000 / stride)));
    const down = pick(3) === 0;
    const how = seed % 4;
    const first = at + pick(64) + (down ? (turns - 1) * stride : 0);
    // mov ebp, 3000; OUTER: mov eax, first; mov ecx, turns; LOOP:
    const code = [0xbd, ...le(3000)];
    const outer = code.length;
    code.push(0xb8, ...le(first), 0xb9, ...le(turns));
    const loop = code.length;
    code.push(...[[0x8b, 0x10, 0x01, 0xd6],       // mov edx, [eax]; add esi, edx
        [0x89, 0x08],                             // mov [eax], ecx
        [0x8b, 0x10, 0x01, 0xd6, 0x89, 0x08],
        [0xf6, 0x00, 0x01, 0x83, 0xd6, 0x00]][how]); // test byte [eax], 1; adc esi, 0
    // add or sub eax, stride (rax in long mode); dec ecx; jnz LOOP; dec ebp; jnz OUTER; hlt
    code.push(...bits === 64 ? [0x48] : [], down ? 0x2d : 0x05, ...le(stride), 0xff, 0xc9);
    code.push(0x75, loop - (code.length + 2) & 0xff, 0xff, 0xcd);
    code.push(0x75, outer - (code.length + 2) & 0xff, 0xf4);
    return { code, said: `${['read', 'write', 'read and write', 'test'][how]} by ${
        down ? '-' : ''}${stride}, ${turns} turns` };
}

/**
 * A loop of one read a turn over `at`, again and again, and then over the null range.
 * @param {32 | 64} bits @param {number} at @param {number} stride
 */
function strayOf(bits, at, stride){
    // mov ebp, 2; mov ebx, 3000; mov edi, at; AGAIN: mov eax, edi; mov ecx, 3
    const code = [0xbd, ...le(2), 0xbb, ...le(3000), 0xbf, ...le(at)];
    const again = code.length;
    code.push(0x89, 0xf8, 0xb9, ...le(3));
    const loop = code.length;
    // mov edx, [eax]; add esi, edx; add eax, stride; dec ecx; jnz LOOP; dec ebx; jnz AGAIN
    code.push(0x8b, 0x10, 0x01, 0xd6, ...bits === 64 ? [0x48] : [], 0x05, ...le(stride),
        0xff, 0xc9);
    code.push(0x75, loop - (code.length + 2) & 0xff, 0xff, 0xcb);
    code.push(0x75, again - (code.length + 2) & 0xff);
    // mov edi, 0x54; mov ebx, 1; dec ebp; jnz AGAIN; hlt
    code.push(0xbf, ...le(0x54), 0xbb, ...le(1), 0xff, 0xcd);
    code.push(0x75, again - (code.length + 2) & 0xff, 0xf4);
    return { code, said: `over the null range by ${stride}` };
}

/**
 * @param {32 | 64} bits @param {number} at  where the program's half megabyte lies
 * @param {Program} program
 * @param {import('../engine.js').EngineConfig} cork
 * @param {boolean} [astray]  the homes of the half megabyte are another's, full of its bytes
 */
async function run(bits, at, program, cork, astray = false){
    const memory = await createMemory({ memory: { hot: 2 ** 30, window: 2 ** 30 } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
        memorySize: 2 ** 30, ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 32 },
        trapPort: 0x1234, entryVector: 0x7000, initialStack: STACK[1] - 0x100,
        stack: /** @type {any} */ (STACK), closedBelow: FRAME, pageFile: testPageFile(),
        cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 2, worker: false,
            clock: 'virtual', onLoss: (/** @type {string} */ lost)=>assert.fail(lost), ...cork } });
    try
    {
        for (let i = 0; i < (astray ? AREA / FRAME : 0); i++)
        {
            const home = memory.pages.takeHome(memory.pages.homesAt + at / FRAME + i);
            assert.ok(home !== null);
            memory.pages.placed(home.page);
            new Uint8Array(memory.memory.buffer, home.page * FRAME, FRAME).fill(0xd7);
        }
        for (const [from, to] of [[CODE, CODE + FRAME], STACK, [at, at + AREA]])
        {
            assert.ok(h.back(from, to));
        }
        const { code, said } = program(memory.memory.buffer.byteLength / FRAME
            - memory.pages.homesAt);
        h.writePhysical(CODE, Uint8Array.from(code));
        const next = random(at + code.length);
        h.writePhysical(at, Uint8Array.from({ length: AREA }, ()=>next() * 256));
        for (const [name, value] of Object.entries({ esi: 0, esp: STACK[1] - 0x100, eip: CODE }))
        {
            h.writeReg32(/** @type {'eax'} */ (name), value);
        }
        for (let n = 0; n < 4000 && !h.halted() && h.fault() === null; n++)
        {
            h.runSlice(20_000);
            await h.cork().translatePending();
        }
        const fault = h.fault();
        assert.ok(h.halted() || fault !== null, 'ended');
        let sum = 0;
        for (const byte of h.readPhysical(at, AREA))
        {
            sum = Math.imul(sum, 31) + byte | 0;
        }
        return { left: { sum, esi: h.readReg32('esi') >>> 0, eax: h.readReg32('eax') >>> 0,
            fault: fault && [fault.vector, fault.address, fault.eip] }, said,
        share: h.corkDiagnostics().translatedShare };
    }
    finally
    {
        await h.cork().flush();
        memory.close();
    }
}

/** The loop translated, its reads untested and tested, leaves what it does interpreted.
 * @param {32 | 64} bits @param {number} at @param {Program} program @param {boolean} [astray] */
async function alike(bits, at, program, astray = false){
    const wanted = await run(bits, at, program, { translate: false }, astray);
    for (const how of [{}, { checkReads: true }])
    {
        const got = await run(bits, at, program, how, astray);
        assert.deepEqual(got.left, wanted.left, got.said);
        assert.ok(got.share > 0.5, `${got.share} translated`);
    }
    return wanted.left;
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const at of PLACES)
    {
        // Only a frame that has a home in the run can find another's bytes there.
        for (const astray of at <= 0x30000000 ? [false, true] : [false])
        {
            test(`loops of any stride at 0x${at.toString(16)}${astray ? ', its homes another\'s'
                : ''}, ${bits} bits, leave what interpreted ones do`, async()=>{
                for (let seed = 1; seed <= LOOPS; seed++)
                {
                    await alike(bits, at, ()=>programOf(bits, at, seed), astray);
                }
            });
        }
    }
    test(`a loop that comes to the null range faults there, at any stride, ${bits} bits`,
        async()=>{
            // By as many bytes as the run holds frames, a window of 65536 turns is wider than the
            // run by less than the null range: it let the range's first bytes by, unsaid.
            for (const strideOf of /** @type {((held: number) => number)[]} */ ([()=>4, ()=>1024, ()=>4096, held=>held - 1, held=>held,
                held=>held + 1]))
            {
                const { fault } = await alike(bits, 0x300000,
                    held=>strayOf(bits, 0x300000, strideOf(held)));
                assert.deepEqual(fault?.slice(0, 2), [14, 0x54]);
            }
        });
}
