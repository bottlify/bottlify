/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the time of an executor went to (`paceOver`): a call into the host is
 * the host's time, and the guest code such a call runs is the program's again.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCorkHost } from './cork-host.js';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';

const MAIN = 0x11000, INNER = 0x12000;
const HOST_MS = 30, TURNS = 200_000;

/** @param {number} ms */
const busy = ms=>{
    for (const until = performance.now() + ms; performance.now() < until;)
    {
        // The host's own work.
    }
};

test('a slice\'s time is the program\'s, its calls\' the host\'s, and guest code in one the'
    + ' program\'s', { skip: !process.env.BOTTLIFY_REALTIME
    && 'timed against a clock, it runs alone: npm run test:realtime' }, ()=>{
    const h = /** @type {any} */ (createCorkHost({ memoryBudget: testAccount(), engine,
        memorySize: 16 << 20, trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x300000,
        cork: { sliceMs: Infinity, clock: 'virtual', worker: false } }));
        // mov dx, port; out dx, eax; nop; hlt; and L: dec ecx; jnz L; hlt
    h.writePhysical(MAIN, Uint8Array.of(0x66, 0xba, 0x34, 0x12, 0xef, 0x90, 0xf4));
    h.writePhysical(INNER, Uint8Array.of(0x49, 0x75, 0xfd, 0xf4));
    let innerMs = 0;
    h.onTrap(()=>{
        busy(HOST_MS);
        const eip = h.readReg32('eip');
        h.writeReg32('ecx', TURNS);
        h.writeReg32('eip', INNER);
        const from = performance.now();
        h.runSlice(TURNS);
        innerMs = performance.now() - from;
        h.writeReg32('eip', eip);
        busy(HOST_MS);
    });
    assert.equal(h.paceOver(), null, 'nobody looked yet');
    h.writeReg32('eip', MAIN);
    h.runSlice(100);
    const { translatedMs, interpretedMs, hostMs } = h.paceOver();
    assert.ok(hostMs >= 2 * HOST_MS && hostMs < 2 * HOST_MS + innerMs / 2 + 5,
        `${hostMs} ms of the host's, ${innerMs} of the code it ran`);
    const guestMs = translatedMs + interpretedMs;
    assert.ok(guestMs > 0 && guestMs < innerMs + HOST_MS / 2,
        `${guestMs} ms of the program's, ${innerMs} of them in the call`);
    assert.equal(h.paceOver(), null);
});
