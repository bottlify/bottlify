/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An interface between processes by a MIDL proxy and stub (proxied_ps.h): the
 * format strings a stubless proxy and an interpreted stub are walked by, a
 * client and a server of the same width and of different ones. Apart from
 * `com-pairs.itest.js`, whose files are a minute's work already.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PAIRS, fixture, runPair } from './com-pair.fixture.js';

for (const { client, server, concurrency, where } of PAIRS)
{
    test('an interface its MIDL proxy describes crosses: numbers in registers and on the stack,'
        + ' strings, a BSTR, full pointers, arrays, structures, a union, interfaces, a fault'
        + ` (${where})`, { timeout: 120000 }, async t=>{
        const program = (/** @type {number} */ bits)=>
            fixture(bits === 64 ? 'proxied64.exe' : 'proxied.exe');
        const { lines } = await runPair(t, { client: await program(client),
            server: await program(server), concurrency });
        // Two processes at once interleave their writes: the verdicts are counted.
        assert.equal(lines.match(/ok {3}/g)?.length, 21, lines);
    });
}
