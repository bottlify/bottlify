/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A loop of a list without a lock: it reads or writes what the head names, offers another head, and
 * where the head moved meanwhile goes round with the one it was told (`cmpxchg8b` in 32 bits,
 * `cmpxchg16b` in 64, the head's address in edx). Every turn's access is another page's: the one
 * that names a closed page faults at it, however many turns one test of the loop's accesses answers
 * for, and nothing was written there; and a store into code is one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { createCorkHost } from './cork-host.js';
import { testAccount } from '../testing.fixture.js';
import * as engine from '../../../../../cork/src/index.js';

const CODE = 0x10000, HEADS = 0x20000, OPEN = 0x60000, CLOSED = 0x72000, STACK = 0x80000;
/** The heads a run goes through, the last one's page closed: its loop is translated by then. */
const TURNS = 12_000;
const PAGE_FAULT = 14;

/** @param {32 | 64} bits @param {boolean} store  the turn writes there, or reads */
function codeOf(bits, store){
    const wide = bits === 64 ? [0x48] : [];
    const turn = [
        ...wide, ...store ? [0x89, 0x02] : [0x8b, 0x0a], // mov [edx], eax; or mov ecx, [edx]
        0x31, 0xdb, //                                     xor ebx, ebx
        ...wide, 0x83, 0xc6, bits / 4, //                  add esi, a head's bytes
        0xf0, ...wide, 0x0f, 0xc7, 0x0e, //                lock cmpxchg8b or 16b [esi]
    ];
    return [...turn, 0x75, 256 - turn.length - 2, 0xf4]; // jnz; hlt
}

/** @param {32 | 64} bits @param {boolean} store @param {Record<string, unknown>} cork */
async function run(bits, store, cork){
    const memory = await createMemory({ memory: { hot: 2 ** 26 } });
    const h = /** @type {any} */ (createCorkHost({ engine, memoryBudget: testAccount(), run: memory,
        memorySize: 2 ** 25, space: 2 ** (bits === 64 ? 33 : 31), bits, trapPort: 0xb077,
        entryVector: 0x7000, initialStack: STACK,
        cork: { sliceMs: Infinity, hotThreshold: 2, hashSlots: 1 << 12, ...cork } }));
    try
    {
        assert.ok(h.back(0, 0x90000));
        h.writePhysical(CODE, Uint8Array.from(codeOf(bits, store)));
        // By turns a number no head has, and where it is: no exchange is ever made.
        const word = bits / 32;
        const heads = new Uint32Array((TURNS + 1) * 2 * word);
        const end = CODE + codeOf(bits, store).length - 1;
        for (let k = 0; k <= TURNS; k++)
        {
            heads[k * 2 * word] = k + 1;
            // The one before the last names the code after the loop, which went with it.
            heads[k * 2 * word + word] = k === TURNS ? CLOSED : k === TURNS - 1 ? end
                : OPEN + k % 1024 * 8;
        }
        h.writePhysical(HEADS, new Uint8Array(heads.buffer));
        h.pageAccess(CLOSED, 0x1000, false);
        for (const [name, value] of Object.entries({ esi: HEADS, edx: OPEN, eax: 0, eip: CODE }))
        {
            h.writeReg32(name, value);
        }
        while (cork.worker !== false && h.corkDiagnostics().translatorsReady === 0)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        for (let slices = 0; slices < 400 && h.fault() === null; slices++)
        {
            // Short till its loop is translated, which begins at the next one's start; then the
            // rest in one, with no more tests than the loop itself makes.
            h.runSlice(slices < 300 ? 20 : 1_000_000);
            await h.cork().translatePending();
            // A translator's answer comes through this thread's loop.
            cork.worker !== false && await new Promise(resolve=>setTimeout(resolve, 1));
        }
        const { translatedShare, invalidations } = h.corkDiagnostics();
        const fault = h.fault();
        return { translatedShare, invalidations,
            fault: [fault?.vector, fault?.address, h.readReg32('eip')],
            turns: (h.readReg32('esi') - HEADS) / (bits / 4) };
    }
    finally
    {
        h.release?.();
        memory.close();
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const store of [false, true])
    {
        for (const [by, cork] of Object.entries({ 'the interpreter': { translate: false,
            worker: false }, 'the JavaScript\'s code': { worker: false },
        'the Rust\'s code': { worker: true, emitRust: 'alone' } }))
        {
            test(`a turn that ${store ? 'writes' : 'reads'} where the last exchange told it to is`
                + ` tested anew: ${bits} bits, by ${by}`, { timeout: 120_000 }, async()=>{
                const { translatedShare, invalidations, fault, turns } = await run(bits, store,
                    cork);
                assert.deepEqual([fault, turns], [[PAGE_FAULT, CLOSED, CODE], TURNS]);
                assert.ok(by === 'the interpreter' ? translatedShare === 0
                    : translatedShare > 0.3, `${translatedShare} of it translated`);
                by === 'the interpreter' || assert.equal(invalidations > 0, store,
                    'a store into code is seen');
            });
        }
    }
}
