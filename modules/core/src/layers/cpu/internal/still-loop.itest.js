/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What `standsStill` proves of a loop, and of which it says nothing: one that goes round until
 * another writes what it reads, and one that computes, writes, counts, or asks the time.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost, loadHostEngine } from './cork-host.js';

const CODE = 0x40000;
const DATA = 0x50000;
const STACK = 0x60000;
const CLOCK = 0x7ffe0000;

/** The loops, the same bytes at both widths but where `long` gives its own: ebx (rbx) names the
 * data, whose first word is 1, ecx is 1, edx 5. `jump` closes the loop.
 * @type {Record<string, { code: number[], still: boolean, long?: number[] }>} */
const LOOPS = {
    'a look at a word': { still: true, code: [0x8b, 0x03, 0x85, 0xc0, 0x7f, -6] },
    'with PAUSE': { still: true, code: [0xf3, 0x90, 0x8b, 0x03, 0x85, 0xc0, 0x7f, -8] },
    'a compare with memory': { still: true, code: [0x83, 0x3b, 0x01, 0x74, -5] },
    'through a pointer in memory': { still: true, // mov eax, [ebx+8]; cmp dword [eax], 1; je
        code: [0x8b, 0x43, 0x08, 0x83, 0x38, 0x01, 0x74, -8],
        long: [0x48, 0x8b, 0x43, 0x08, 0x83, 0x38, 0x01, 0x74, -9] },
    'of several blocks': { still: true,
        // cmp [ebx], 0; je out; cmp [ebx+4], 9; jne back; nop; jmp back
        code: [0x83, 0x3b, 0x00, 0x74, 0x09, 0x83, 0x7b, 0x04, 0x09, 0x75, -11, 0x90, 0xeb, -14] },
    'a cmpxchg that finds another value': { still: true,
        // mov eax, edx; lock cmpxchg [ebx], ecx; jne
        code: [0x89, 0xd0, 0xf0, 0x0f, 0xb1, 0x0b, 0x75, -8] },
    'an xchg of what is there': { still: true, // mov eax, ecx; xchg [ebx], eax; test eax, eax; jne
        code: [0x89, 0xc8, 0x87, 0x03, 0x85, 0xc0, 0x75, -8] },
    'a lock bts of a bit that is set': { still: true, // lock bts dword [ebx], 0; jc
        code: [0xf0, 0x0f, 0xba, 0x2b, 0x00, 0x72, -7] },
    'a cmpxchg that stores': { still: false, // mov eax, ecx; lock cmpxchg [ebx], ecx; je
        code: [0x89, 0xc8, 0xf0, 0x0f, 0xb1, 0x0b, 0x74, -8] },
    'an xchg of another value': { still: false, // xchg [ebx], edx; jmp
        code: [0x87, 0x13, 0xeb, -4] },
    'a lock bts and btr by turns': { still: false,
        // lock bts dword [ebx], 3; lock btr dword [ebx], 3
        code: [0xf0, 0x0f, 0xba, 0x2b, 0x03, 0xf0, 0x0f, 0xba, 0x33, 0x03, 0xeb, -12] },
    'a store of what is there': { still: false, // mov [ebx], ecx; jmp
        code: [0x89, 0x0b, 0xeb, -4] },
    'an add to memory': { still: false, code: [0x01, 0x0b, 0xeb, -4] },
    'a count in a register': { still: false, // cmp [ebx], 0; je; add esi, 1; jmp
        code: [0x83, 0x3b, 0x00, 0x74, 0x05, 0x83, 0xc6, 0x01, 0xeb, -10] },
    'a push and a pop': { still: false, code: [0x51, 0x59, 0xeb, -4] },
    'a call': { still: false, code: [0xe8, 0x02, 0, 0, 0, 0xeb, -7, 0xc3] },
    'rdtsc': { still: false, code: [0x0f, 0x31, 0x83, 0x3b, 0x01, 0x74, -7] },
    'cpuid': { still: false, code: [0x31, 0xc0, 0x0f, 0xa2, 0xeb, -6] },
    'a float compared': { still: false, code: [0xd9, 0x03, 0xdd, 0xd8, 0xeb, -6] },
    'a word of the time Windows keeps in memory': { still: false, // mov eax, [edi+8]; jmp
        code: [0x8b, 0x47, 0x08, 0xeb, -5] },
    'one longer than the look': { still: false, code: [...new Array(80).fill(0x90), 0xeb, -82] },
};

/** @param {boolean} long */
async function machine(long){
    const run = await createMemory({ memory: { hot: 64 << 20 }, threads: 2 });
    /** @type {any} */
    const config = { space: long ? 2 ** 33 : 2 ** 32, memorySize: 32 << 20, trapPort: 0x1234,
        entryVector: 0x7000, initialStack: STACK, ...long ? { bits: 64 } : {},
        memoryBudget: testAccount(), cork: { sliceMs: Infinity } };
    await loadHostEngine({ ...config, engine, run });
    const host = createCorkHost({ ...config, engine, run });
    assert.ok(host.back(CODE, STACK + 0x10000));
    assert.ok(host.back(CLOCK, CLOCK + 0x10000));
    /** @param {number[]} code */
    const load = code=>{
        host.writePhysical(CODE, Uint8Array.from(code));
        host.writePhysical(DATA, Uint8Array.of(1, 0, 0, 0, 3, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0, 0));
        for (const [name, value] of [['eax', 0], ['ebx', DATA], ['ecx', 1], ['edx', 5],
            ['esi', 0], ['edi', CLOCK], ['esp', STACK], ['eip', CODE]])
        {
            host.writeReg32(/** @type {string} */ (name), /** @type {number} */ (value));
        }
    };
    return { host, load, close: ()=>run.close() };
}

for (const long of [false, true])
{
    const bits = long ? 64 : 32;
    test(`which loops only wait for another's write, ${bits} bits`, async()=>{
        const { host, load, close } = await machine(long);
        for (const [name, { code, long: wide, still }] of Object.entries(LOOPS))
        {
            load(long && wide ? wide : code);
            // As a turn leaves it: its flags those of its last round.
            host.runSlice(1000);
            assert.equal(host.standsStill(64), still, `${name}, ${bits} bits`);
            assert.ok(host.stillRan() <= 64, `${name}: ${host.stillRan()} run`);
        }
        close();
    });

    test(`a loop goes on from the look as if none had been made, ${bits} bits`, async()=>{
        const { host, load, close } = await machine(long);
        // cmp [ebx], 0; je +5; add esi, 1; jmp back; hlt
        load([0x83, 0x3b, 0x00, 0x74, 0x05, 0x83, 0xc6, 0x01, 0xeb, 0xf6, 0xf4]);
        let ran = host.runSlice(400);
        for (let look = 0; look < 5; look++)
        {
            assert.equal(host.standsStill(64), false);
            ran += host.stillRan();
        }
        ran += host.runSlice(400);
        // Four instructions a round.
        assert.ok(Math.abs(host.readReg32('esi') - ran / 4) <= 1,
            `${host.readReg32('esi')} rounds in ${ran} instructions`);
        host.writePhysical(DATA, Uint8Array.of(0));
        host.runSlice(100);
        assert.equal(host.isHalted?.() ?? true, true);
        close();
    });
}
