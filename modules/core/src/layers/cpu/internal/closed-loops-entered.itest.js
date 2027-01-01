/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A loop held by a region that is entered only in the middle of a block, where a run once left
 * and no jump goes: the interpreter runs the loop, and the region has to give it a way in.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engine from '../../../../../cork/src/index.js';
import { le } from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const CODE = 0x20000;
const TURNS = 20_000;
/** The instructions of two turns, one past the jump and one not. */
const PAIR = 15;

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const wasmInterpreter of [true, false])
    {
        test(`a loop inside a region no jump enters is translated yet: ${bits} bits, ${
            wasmInterpreter ? 'wasm' : 'JavaScript'} interpreter`, async()=>{
            const h = createCorkHost({ memoryBudget: testAccount(), engine, memorySize: 16 << 20,
                bits, trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x80000,
                cork: { sliceMs: Infinity, worker: false, clock: 'virtual', wasmInterpreter,
                    // The exits of translated code, of which it has none here.
                    missThreshold: 1000 } });
            // L: mov eax, [esi]; test cl, 1; jnz past; add ebx, eax; past: xor edx, eax;
            // MIDDLE: add ebx, eax; dec ecx; jnz L; hlt
            const body = [0x8b, 0x06, 0xf6, 0xc1, 1, 0x75, 2, 0x01, 0xc3, 0x31, 0xc2];
            const middle = CODE + body.length;
            body.push(0x01, 0xc3, 0xff, 0xc9);
            body.push(0x0f, 0x85, ...le(-(body.length + 6)), 0xf4);
            h.writePhysical(CODE, Uint8Array.from(body));
            h.writePhysical(0x30000, Uint8Array.from(le(3)));
            for (const [name, value] of Object.entries({ esi: 0x30000, ebx: 0, edx: 0,
                ecx: TURNS, eip: CODE }))
            {
                h.writeReg32(/** @type {'eax'} */ (name), value);
            }
            // Its blocks have run, each less than a hot one has; and a run left in the middle.
            h.runSlice(PAIR * 20);
            h.cork().noteHot(middle, 0, 256);
            await h.cork().translatePending();
            assert.ok(h.cork().entryOf(middle, 0) >= 0 && h.cork().entryOf(CODE, 0) < 0,
                'the loop is a region\'s with no way in at its head');
            for (let slices = 0; slices < 4000 && !h.halted(); slices++)
            {
                // Whole turns, so that no slice begins where the region has its entry.
                h.runSlice(PAIR * 100);
                await h.cork().translatePending();
            }
            assert.ok(h.halted());
            assert.equal(h.readReg32('ebx') >>> 0, 3 * 3 * TURNS / 2);
            const { translatedShare, regions } = h.corkDiagnostics();
            assert.ok(translatedShare > 0.8, `${translatedShare} translated`);
            assert.equal(regions, 1, 'the region with the way in is in the first one\'s place');
        });
    }
}
