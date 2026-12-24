/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The bytes a buffer's move takes along are copied by guest code (`moveCopyCode`), with no call
 * into the host. A watch of the storage moved onto finds the pages it wrote, as it finds the
 * program's own: seeded locks of a buffer, 32 and 64 bits wide, interpreted and translated.
 * Where a store's window looks ahead (`write-watch.itest.js`), as a 64-bit copy's does, the page
 * after each of the copy's two runs may be found too.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '@bottlify/cork';
import { createCorkHost } from '../../cpu/internal/cork-host.js';
import { createWriteClock } from '../../cpu/internal/write-clock.js';
import { testAccount, testRun } from '../../cpu/testing.fixture.js';
import { I386, X64 } from './routines/assemble.js';
import { moveCopyCode } from './routines/locks.js';
import { BUFFER, SHADOW } from './block.js';

const CODE = 0x20000;
const RETURN = 0x21000;
const BLOCK = 0x22000;
const DEVICE = 0x30000;
const STACK = 0x300008;
const PAGE = 4096;
const PAGES = 12;
const RAM = 64 << 20;
/** A 64-bit process's space, as the runtime lays one out. */
const SPACE_64 = 2 ** 33;
/** Where the storages lie, a page of no storage's on either side of each. */
const LEFT = 0x100000;
const ONTO = 0x140000;

/** @param {number} seed */
const random = seed=>(/** @type {number} */ below)=>{
    seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
    return (seed >>> 8) % below;
};

/** @param {number[]} words */
const bytesOf = words=>new Uint8Array(Uint32Array.from(words).buffer);

/** @type {{ name: string, bits: 32 | 64, width: typeof I386 }[]} */
const WIDTHS = [{ name: 'i386', bits: 32, width: I386 }, { name: 'x86-64', bits: 64, width: X64 }];

for (const { name, bits, width } of WIDTHS)
{
    test(`${name}: a watch of the storage a buffer moves onto finds each page the guest's copy`
        + ' wrote, and none it could not reach', async t=>{
        // Both as the runtime lays a process out: a space whose frames are the run's.
        const run = await createMemory({ memory: { hot: RAM } });
        t.after(()=>run.close());
        const host = createCorkHost({ run, memoryBudget: testAccount(), memorySize: RAM,
            trapPort: 0xb077, entryVector: 0x7000, initialStack: 0x300000, closedBelow: 0x10000,
            engine, bits, space: bits === 64 ? SPACE_64 : 2 ** 31,
            cork: { hashSlots: 1 << 16, hotThreshold: 4, wasmInterpreter: true,
                sliceMs: Infinity } });
        host.onTrap(()=>{});
        assert.equal(host.back(0x7000, 0x301000), true);
        const clock = createWriteClock({ take: host.takeWrites, epochs: ()=>[] }, testRun);
        host.writePhysical(CODE, moveCopyCode(width));
        host.writePhysical(RETURN, new Uint8Array([0xf4]));
        const next = random(0x51ab + bits);
        let found = 0;
        for (let round = 0; round < 60; round++)
        {
            const length = PAGE + next((PAGES - 2) * PAGE);
            const start = next(3) * 16;
            const offset = next(4) === 0 ? 0 : next(length);
            // Zero is to the buffer's end, as the program may ask.
            const size = next(4) === 0 ? 0 : 1 + next(length - offset);
            const end = size === 0 ? length : offset + size;
            host.writePhysical(BLOCK + BUFFER.LENGTH, bytesOf([length]));
            host.writePhysical(BLOCK + BUFFER.DEVICE, bytesOf([DEVICE]));
            host.writePhysical(DEVICE + SHADOW.MOVE_COPIED, bytesOf([0, 0]));
            // Each byte differs, so a page copied into is a page changed.
            host.writePhysical(LEFT, new Uint8Array(PAGES * PAGE).fill(1 + round % 2));
            host.writePhysical(ONTO, new Uint8Array(PAGES * PAGE).fill(0x80));
            const watch = clock.watch(ONTO, PAGES * PAGE);
            watch.take(ONTO, PAGES * PAGE);

            // The return address, the storage left where `this` was, and the lock's arguments.
            const slots = [RETURN, LEFT + start, offset, size, 0, 0];
            host.writePhysical(STACK, bytesOf(slots.flatMap(slot=>(bits === 64 ? [slot, 0]
                : [slot]))));
            host.writeReg32('eax', ONTO + start + offset);
            host.writeReg32('ecx', BLOCK);
            host.writeReg32('edx', offset);
            host.writeReg32('esp', STACK);
            host.writeReg32('eip', CODE);
            for (let turn = 0; turn < 10_000 && (turn === 0 || !host.halted()); turn++)
            {
                host.runSlice(1 + next(300));
                await host.cork().translatePending();
            }
            const at = `round ${round}: ${length} bytes at ${start}, locked ${offset}..${end}`;
            const now = host.readPhysical(ONTO, PAGES * PAGE);
            assert.equal(now.reduce((/** @type {number} */ count, /** @type {number} */ byte)=>
                count + (byte === 0x80 ? 0 : 1), 0),
            length - (end - offset), `${at}: what lies outside the lock is copied`);
            /** @type {Set<number>} */
            const wanted = new Set();
            for (let k = 0; k < now.length; k++)
            {
                if (now[k] !== 0x80)
                {
                    wanted.add((ONTO + k) / PAGE | 0);
                }
            }
            const taken = new Set(watch.take(ONTO, PAGES * PAGE));
            assert.deepEqual([...wanted].filter(page=>!taken.has(page)), [], `${at}: missed`);
            const ahead = bits === 64 ? [offset, length].map(past=>(ONTO + start + past - 1)
                / PAGE + 1 | 0) : [];
            assert.deepEqual([...taken].filter(page=>!wanted.has(page) && !ahead.includes(page)),
                [], `${at}: found and not written`);
            found += wanted.size;
        }
        assert.ok(found > 200, `${found} pages found`);
        assert.ok(host.cork().diagnostics().modules > 0, 'translated');
    });
}
