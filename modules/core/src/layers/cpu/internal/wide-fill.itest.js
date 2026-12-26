/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A 32-bit process in a run whose memory passes 4 GiB (a memory64): `rep stos` of a value that is
 * not one byte repeated is translated, and leaves what the interpreter leaves.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { createCorkHost } from './cork-host.js';
import { testAccount } from '../testing.fixture.js';
import * as engine from '../../../../../cork/src/index.js';
import { ifRoom } from '../../../../../cork/src/testing/memory64.js';

const CODE = 0x100000, DATA = 0x108000, STACK = 0x300000;
const NAMES = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];

const le = (/** @type {number} */ value)=>[0, 8, 16, 24].map(by=>value >> by & 0xff);
/** `mov ecx, n; mov edi, at; std or cld; rep stos; cld`: up and down, words and dwords, a short one. */
const FILLS = [[100, 0x10, 0xfc, 0xab], [100, 0x700, 0xfd, 0xab],
    [300, 0x803, 0xfc, 0x66, 0xab], [11, 0xf0, 0xfc, 0xab]]
    .flatMap(([count, at, way, ...stos])=>[0xb9, ...le(count), 0xbf, ...le(DATA + at), way, 0xf3,
        ...stos, 0xfc]);
/** mov ebx, 9; the fills; dec ebx; jnz back to them; hlt */
const PROGRAM = [0xbb, ...le(9), ...FILLS, 0x4b, 0x0f, 0x85, ...le(-FILLS.length - 7), 0xf4];

/** @param {number} hot  the bytes the run's memory may have @param {Record<string, unknown>} cork */
async function leaves(hot, cork){
    const run = await createMemory({ memory: { hot } });
    const host = /** @type {any} */ (createCorkHost({ memoryBudget: testAccount(), engine,
        memorySize: 2 ** 28, space: 2 ** 31, run, trapPort: 0xb077, entryVector: 0x7000,
        initialStack: STACK, bits: 32,
        cork: { sliceMs: Infinity, hotThreshold: 2, hashSlots: 1 << 12, ...cork } }));
    try
    {
        for (const at of [0, CODE, STACK - 0x10000, STACK])
        {
            assert.ok(host.back(at, at + 0x10000));
        }
        host.writePhysical(CODE, Uint8Array.from(PROGRAM));
        const seen = [];
        for (let turn = 0; turn < 8; turn++)
        {
            NAMES.forEach((name, k)=>
                host.writeReg32(name, k === 4 ? STACK : 0x11223344 + turn + k));
            host.writeReg32('eip', CODE);
            host.wake();
            for (let slices = 0; !host.halted(); slices++)
            {
                assert.ok(slices < 100_000, 'it ends');
                host.runSlice(20_000);
            }
            await host.cork()?.translatePending();
            seen.push(NAMES.map(name=>host.readReg32(name) >>> 0),
                Buffer.from(host.readPhysical(DATA, 0x1000)).toString('hex'));
        }
        return { seen, address: run.address, regions: host.corkDiagnostics?.()?.regions };
    }
    finally
    {
        await host.cork()?.flush();
    }
}

test('a run of one value stored in a memory64, a word at a time, as interpreted', ifRoom(async()=>{
    const model = await leaves(2 ** 28, { translate: false, wasmInterpreter: false });
    // A module the engine refuses throws here (`onLoss`).
    const { seen, address, regions } = await leaves(6 * 2 ** 30, {});
    assert.equal(address, 'i64');
    assert.ok(regions > 0, 'translated');
    assert.deepEqual(seen, model.seen);
}));
