/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { createLoadperfFunctions } from './functions.js';
import { argBytesOf } from '../../../system/signature.js';

test('a counter load and unload answer success, said once with the command line', ()=>{
    /** @type {string[]} */
    const divergences = [];
    const memory = new Uint8Array(0x3000);
    const guest = guestOver(memory);
    guest.writeWide(0x1000, 'lodctr aspnet_perf.ini');
    guest.writeAnsi(0x2000, 'unlodctr ASP.NET');
    const functions = createLoadperfFunctions({
        guest,
        divergence: (api, detail)=>divergences.push(`${api}: ${detail}`),
    });
    assert.equal(functions.LoadPerfCounterTextStringsW.handler([0x1000, 1]), 0);
    assert.equal(functions.UnloadPerfCounterTextStringsA.handler([0x2000, 1]), 0);
    assert.equal(argBytesOf(functions.LoadPerfCounterTextStringsW), 8);
    assert.deepEqual(divergences, ['LoadPerfCounterTextStringsW: performance counter text is '
        + 'taken and kept nowhere (lodctr aspnet_perf.ini)']);
});

test('in a 64-bit process a command line past 4 GiB is read whole', ()=>{
    /** @type {string[]} */
    const divergences = [];
    const base = 2 ** 32 + 0x10000;
    const guest = guestOver(new Uint8Array(0x100), 8, [], 0, base);
    guest.writeWide(base + 0x10, 'lodctr x.ini');
    const functions = createLoadperfFunctions({ guest,
        divergence: (api, detail)=>divergences.push(detail) });
    assert.equal(functions.LoadPerfCounterTextStringsW.handler([base + 0x10, 1]), 0);
    assert.match(divergences[0], /lodctr x\.ini/);
});
