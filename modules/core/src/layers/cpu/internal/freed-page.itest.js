/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Code whose page is freed, or closed, by a call it makes: the return into it faults, as on a
 * processor and under the interpreter, whether its memory is given back with it or not. A
 * library that unloads itself on a thread still inside it is such code.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { le } from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000;
const PORT = 0x1234;
const MAIN = 0x30000, AWAY = 0x20000, FREED = 0x200000;
const STACK = /** @type {[number, number]} */ ([0x700000, 0x710000]);

/** What the host does of the page. @type {Record<string, (h: any) => void>} */
const WAYS = {
    'given back': h=>h.unback(FREED, FREED + FRAME, 'the test'),
    'closed': h=>assert.ok(h.pageAccess(FREED, FRAME, false)),
    'closed and given back': h=>{
        assert.ok(h.pageAccess(FREED, FRAME, false));
        h.unback(FREED, FREED + FRAME, 'the test');
    },
};

for (const [way, away] of Object.entries(WAYS))
{
    for (const [name, cork, translated] of /** @type {[string, object, boolean][]} */ ([
        ['interpreted', { translate: false }, false],
        ['hot, over the run', { hotThreshold: 1 }, true],
        ['hot, by the frame table', { hotThreshold: 1, flatSpace: false }, true],
        ['translated from its first block', { translateFirst: true }, true]]))
    {
        test(`a return into a page ${way} by the call faults there: ${name}`, async()=>{
            const memory = await createMemory({ memory: { hot: 2 ** 30, window: 2 ** 31 } });
            const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
                memorySize: 2 ** 30, space: 2 ** 31, trapPort: PORT, entryVector: 0x7000,
                initialStack: STACK[1], stack: STACK, closedBelow: FRAME,
                cork: { sliceMs: Infinity, hashSlots: 1 << 16, worker: false, clock: 'virtual',
                    ...cork } });
            for (const at of [MAIN, AWAY, FREED, STACK[0]])
            {
                assert.ok(h.back(at, at + FRAME));
            }
            // L: mov eax, FREED; call eax; dec ecx; jnz L; hlt
            h.writePhysical(MAIN, Uint8Array.from([0xb8, ...le(FREED), 0xff, 0xd0, 0x49, 0x75, 0xf6,
                0xf4]));
            // mov eax, AWAY; call eax; mov eax, 0x1234; ret
            h.writePhysical(FREED, Uint8Array.from([0xb8, ...le(AWAY), 0xff, 0xd0,
                0xb8, ...le(0x1234), 0xc3]));
            // cmp ecx, 1; jne past; mov edx, PORT; out dx, al; past: ret
            h.writePhysical(AWAY, Uint8Array.from([0x83, 0xf9, 1, 0x75, 6, 0xba, ...le(PORT), 0xee,
                0xc3]));
            h.onTrap(()=>away(h));
            for (const [register, value] of Object.entries({ eip: MAIN, esp: STACK[1] - 0x100,
                ecx: 2000 }))
            {
                h.writeReg32(/** @type {'eax'} */ (register), value);
            }
            for (let slices = 0; slices < 200 && !h.halted(); slices++)
            {
                h.runSlice(1000);
                await h.cork().translatePending();
            }
            assert.ok(h.halted());
            assert.equal(h.corkDiagnostics().translatedShare > 0.9, translated);
            const fault = h.fault();
            assert.deepEqual([fault?.vector, fault?.eip], [14, FREED + 7]);
            memory.close();
        });
    }
}
