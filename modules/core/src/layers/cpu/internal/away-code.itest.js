/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Hot code whose page goes to the page file before a translator has read it, or as it does, is
 * translated once the program is in it again: it is not left to the interpreter for good.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { createCorkHost } from './cork-host.js';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount, testPageFile } from '../testing.fixture.js';

const F = 0x10000;
const MAIN = 0x100000, CODE = 0x200000, STACK = 0x300000;
/** L: call edi; dec ecx; jnz L; hlt */
const main = [0xff, 0xd7, 0xff, 0xc9, 0x75, 0xfa, 0xf4];
/** mov edx, 9; M: add eax, edx; dec edx; jnz M; ret */
const called = [0xba, 9, 0, 0, 0, 0x01, 0xd0, 0xff, 0xca, 0x75, 0xfa, 0xc3];
const turn = ()=>new Promise(resolve=>setTimeout(resolve, 2));

/** @param {32 | 64} bits @param {boolean} asAsked  its page is put out once the
 * translator is asked, not before */
async function played(bits, asAsked){
    const run = await createMemory({ memory: { hot: 2 ** 28 } });
    /** @type {string[]} */
    const lost = [];
    const host = /** @type {any} */ (createCorkHost({ memoryBudget: testAccount(), engine, run, bits,
        memorySize: 2 ** 27, space: 2 ** (bits === 32 ? 31 : 33), trapPort: 0x1234,
        entryVector: 0x7000, initialStack: STACK, pageFile: testPageFile(),
        onLoss: (/** @type {string} */ detail)=>lost.push(detail),
        cork: { sliceMs: Infinity, hashSlots: 1 << 12, worker: true, emitRust: 'alone' } }));
    const cork = host.cork();
    try
    {
        for (const at of [MAIN, CODE, STACK - F, STACK])
        {
            assert.ok(host.back(at, at + F));
        }
        host.writePhysical(MAIN, Uint8Array.from(main));
        host.writePhysical(CODE, Uint8Array.from(called));
        while (host.corkDiagnostics().translatorsReady === 0)
        {
            await turn();
        }
        const away = ()=>{
            assert.equal(host.frames().evictNow(CODE, F), 1, 'its page is let go');
            host.frames().settle();
        };
        asAsked || away();
        cork.noteHot(CODE, 0, 64);
        const asked = cork.translatePending();
        asAsked && away();
        await asked;
        // The translator reads the page as it is, and answers while the program is elsewhere.
        for (let looks = 0; looks < 20; looks++)
        {
            await turn();
            await cork.translatePending();
        }
        for (let turns = 0; turns < 200 && cork.entryOf(CODE, 0) < 0; turns++)
        {
            host.writeReg32('esp', STACK);
            host.writeReg32('edi', CODE);
            host.writeReg32('ecx', 200);
            host.writeReg32('eip', MAIN);
            host.wake();
            while (!host.halted())
            {
                host.runSlice(20_000);
            }
            await cork.translatePending();
            await turn();
        }
        return { entry: cork.entryOf(CODE, 0), lost };
    }
    finally
    {
        await cork.flush();
        run.close();
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const asAsked of [false, true])
    {
        test(`code away ${asAsked ? 'as' : 'before'} the translator reads it is translated once`
            + ` the program is in it again: ${bits} bits`, async()=>{
            const { entry, lost } = await played(bits, asAsked);
            assert.ok(entry >= 0, `no entry; ${lost.join('; ')}`);
            assert.deepEqual(lost, []);
        });
    }
}
