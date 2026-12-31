/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * After how many jumps to it a loop is translated (`hotThreshold`), by the interpreter and by its
 * reference in JavaScript alike: past 128 a count of a byte stands for several jumps each, and
 * from 64 on it is looked for in the slice after, too (`hot-starts.js`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCorkHost } from './cork-host.js';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';

const RAM = 16 << 20;
const CODE = 0x20000;
/** L: dec ecx; jnz L; hlt */
const TURNS = 1e6;
/** Fewer than the count of a slice that waits for no other. */
const TURNS_A_SLICE = 500;
const LOOP = [0x49, 0x75, 0xfd, 0xf4];

/** The jumps to L before it had a region. @param {number} hotThreshold
 * @param {boolean} wasmInterpreter */
async function jumpsUntilTranslated(hotThreshold, wasmInterpreter){
    const host = createCorkHost({ memoryBudget: testAccount(), engine, memorySize: RAM,
        trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x300000, cork: { sliceMs: Infinity,
            clock: 'virtual', worker: false, feed: 'slice', hotThreshold, wasmInterpreter } });
    host.writePhysical(CODE, Uint8Array.from(LOOP));
    host.writeReg32('ecx', TURNS);
    host.writeReg32('eip', CODE);
    for (let slices = 0; slices < 10_000; slices++)
    {
        host.runSlice(2 * TURNS_A_SLICE + 1);
        await host.cork().translatePending();
        if (host.cork().entryOf(CODE, 0) >= 0)
        {
            return TURNS - host.readReg32('ecx');
        }
    }
    return Infinity;
}

test('a loop is translated once it was jumped to so often, whichever interpreter counts', async()=>{
    for (const [threshold, jumps] of [[2, 2], [64, 64], [128, 128], [256, 256], [1000, 1024],
        [4096, 4096]])
    {
        for (const wasm of [true, false])
        {
            const took = await jumpsUntilTranslated(threshold, wasm);
            // The start of a slice is no jump to the reference, one turn of five hundred.
            const most = threshold < 64 ? jumps * 1.01 + 1 : 2.02 * jumps + TURNS_A_SLICE;
            assert.ok(took >= jumps && took <= most, `${threshold}, ${wasm
                ? 'the interpreter' : 'the reference'}: ${took} jumps`);
        }
    }
});
