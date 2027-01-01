/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The count of what a program touches of a target it locked, with the program's code translated:
 * its reads are met as its stores are, and it goes on with the bytes that lie there.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../../cpu/testing.fixture.js';
import { createCorkHost } from '../../cpu/internal/cork-host.js';
import { createPageHolds } from '../../memory/internal/page-holds.js';
import { SURFACE_TYPE } from '../d3d9/validity.js';
import { createLockTouches } from './lock-touches.js';

const RAM = 64 << 20;
const CODE = 0x50000;
const TARGET = 0x1000000;

for (const [name, window] of /** @type {[string, object][]} */ ([['by the table', {}],
    ['in one run', { window: 2 ** 31 }]]))
{
    test(`translated reads and stores of a locked target are both counted, ${name}`, async()=>{
        await engine.loadInterpreter();
        const run = await createMemory({ memory: { hot: RAM, limit: 2 * RAM, ...window },
            threads: 2 });
        /** @type {any} */
        const host = createCorkHost({ space: 2 ** 31, memorySize: RAM, trapPort: 0x1234,
            entryVector: 0x7000, initialStack: 0x300000, engine, memoryBudget: testAccount(), run,
            cork: { hashSlots: 1 << 16, sliceMs: Infinity, checkReads: true, hotThreshold: 2 } });
        for (const from of [CODE, 0x2f0000, TARGET])
        {
            host.back(from, from + 0x10000);
        }
        // L: mov eax, [ebx]; add eax, [ebx + 0x5000]; mov [ebx + 0x9000], eax; inc edx; jmp L
        host.writePhysical(CODE, Uint8Array.of(0xbb, 0, 0, 0, 1, 0x31, 0xd2,
            0x8b, 0x03, 0x03, 0x83, 0, 0x50, 0, 0, 0x89, 0x83, 0, 0x90, 0, 0, 0x42, 0xeb, 0xef));
        const holds = createPageHolds({ lost: assert.fail,
            close: (at, length)=>host.holdPages(at, length, true),
            open: (at, length)=>host.holdPages(at, length, false) });
        host.onHeldPage((/** @type {number} */ at)=>holds.faulted(at));
        const touches = createLockTouches({ memory: {
            watchPages: (at, length, reader)=>holds.hold(at, length, reader, true),
            guest: { foldBytes: (at, length, take, seed)=>
                take(seed, 0, host.readPhysical(at, length)) } } });
        const surface = { kind: SURFACE_TYPE.RENDER_TARGET, base: TARGET, pitch: 4096,
            GetDesc: (/** @type {any} */ out)=>{
                out.desc = { Format: 22, Width: 1024, Height: 16 };
            } };
        host.onTrap(()=>{});
        host.writeReg32('esp', 0x300000);
        host.writeReg32('eip', CODE);
        const go = async()=>{
            for (let k = 0; k < 40; k++)
            {
                host.runSlice(5000);
                assert.equal(host.fault(), null);
                await host.cork().translatePending();
            }
        };
        await go();
        assert.ok(host.cork().diagnostics().modules > 0, 'translated');
        host.writePhysical(TARGET, Uint8Array.of(3));
        host.writePhysical(TARGET + 0x5000, Uint8Array.of(4));
        touches.locked(surface, null, 0);
        await go();
        touches.unlocked(surface);
        assert.equal(host.readPhysical(TARGET + 0x9000, 1)[0], 7);
        assert.match(touches.lines()[0], /of 16 pages a lock 3\.0 touched, 1\.0 changed/);
        run.close();
    });
}
