/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Long mode's half of `path-stores.itest.js` (cork): what a region stores at its ways out and
 * reloads after its calls, over sixteen registers, on the host a 64-bit process runs on, flat
 * and by the frame table. Seeded functions leave what they leave interpreted, one with another
 * thread's state put in the block between its slices.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { CODE, DATA, STACK, pathProgram } from '../../../../../cork/src/testing/path-programs.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const REGISTERS = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10',
    'r11', 'r12', 'r13', 'r14', 'r15'];

/** What programs `first` to `first` + `count` leave. @param {number} first @param {number} count
 * @param {number} slice  the instructions of a turn @param {object} cork
 * @param {boolean} [switches]  another thread's context comes and goes after each turn */
async function run(first, count, slice, cork, switches = false){
    const memory = await createMemory({ memory: { hot: 2 ** 27, window: 2 ** 31 } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
        memorySize: 64 << 20, bits: 64, space: 2 ** 33, trapPort: 0x1234, entryVector: 0x7000,
        initialStack: STACK, closedBelow: 0x10000, stack: [STACK - 0x10000, STACK],
        pageFile: testPageFile(), cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 2,
            worker: false, clock: 'virtual', blockProfile: true, ...cork } });
    try
    {
        const codeEnd = CODE + count * 0x2000 + 0xffff & ~0xffff;
        for (const [from, to] of [[CODE & ~0xffff, codeEnd], [DATA, DATA + 0x10000],
            [STACK - 0x10000, STACK]])
        {
            assert.ok(h.back(from, to));
        }
        const left = [];
        /** @type {any} */
        let mine = null;
        // A thread with nothing of the program's: every register, the flags and their record.
        const other = h.captureContext();
        other.block.fill(0x5a, 0, 0x200);
        /** One turn of the program's, its flags read as a debugger reads a stopped thread's. */
        const turn = ()=>{
            h.runSlice(slice);
            if (switches)
            {
                mine = h.captureContext(mine ?? undefined);
                assert.equal(typeof h.readReg32('eflags'), 'number');
                h.restoreContext(other);
                h.restoreContext(mine);
            }
        };
        for (let seed = first; seed < first + count; seed++)
        {
            // Each in pages of its own: one written over again and again is left interpreted.
            const pieces = pathProgram(seed * 7919, 64, (seed - first) * 0x2000);
            for (const { at, code } of pieces)
            {
                h.writePhysical(at, Uint8Array.from(code));
            }
            // Twice over, so that the second is its regions'.
            for (let time = 0; time < 2; time++)
            {
                h.writePhysical(DATA, new Uint8Array(0x200));
                h.writeReg64('rsp', BigInt(STACK));
                h.writeReg32('eip', pieces[0].at);
                for (const { at } of pieces)
                {
                    h.cork()?.noteHot(at, 0);
                }
                await h.cork()?.translatePending();
                turn();
                for (let slices = 0; slices < 200_000 && !h.halted(); slices++)
                {
                    await h.cork()?.translatePending();
                    turn();
                }
                assert.ok(h.halted(), `seed ${seed} halts`);
            }
            left.push(`seed ${seed}: ${REGISTERS.map(name=>h.readReg64(name).toString(16))} ${
                Buffer.from(h.readPhysical(DATA, 0x190)).toString('hex')}`);
        }
        const { retired = 0, mechanisms } = h.corkDiagnostics() ?? {};
        return { left, retired, returned: mechanisms?.RET_TO_CALL ?? 0 };
    }
    finally
    {
        memory.close();
    }
}

for (const [first, slice, cork, switches] of /** @type {[number, number, object, boolean?][]} */ ([
    [1, 1_000_000, {}], [201, 37, {}], [401, 113, { formDepth: 0 }],
    [601, 1_000_000, { flatSpace: false }], [801, 23, {}, true]]))
{
    test(`64 bits: registers at ways out and back from calls leave what the interpreter leaves`
        + ` (seeds ${first}.., slices of ${slice}, ${JSON.stringify(cork)}${
            switches ? ', threads switched' : ''})`, async()=>{
        const interpreted = await run(first, 100, 1_000_000, { translate: false });
        const { left, retired, returned } = await run(first, 100, slice, cork,
            switches);
        assert.deepEqual(left, interpreted.left);
        assert.ok(retired > 50_000, `${retired} instructions translated`);
        assert.ok(returned > 1000, `${returned} returns to a wasm call`);
    });
}
