/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An interface pointer between a client and a server of the same width and of
 * different ones: IDispatch, which ole32 marshals itself, and an interface of
 * the program's own that its type library describes.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PAIRS, fixture, runPair } from './com-pair.fixture.js';

// The same program at either width: every pointer and slot is the process's
// own on each side, and what crosses knows no width.
for (const { client, server, concurrency, where } of [...PAIRS,
    /** @type {const} */ ({ client: 32, server: 32, concurrency: 4,
        where: '32 to 32, concurrency 4' })])
{
    test(`a client's call reaches the server COM started for it, and comes back answered`
        + ` (${where})`, { timeout: 120000 }, async t=>{
        const program = (/** @type {number} */ bits)=>fixture(bits === 64 ? 'com64.exe' : 'com.exe');
        const { lines, server: started } = await runPair(t, { client: await program(client),
            server: await program(server), concurrency });
        assert.match(lines, /ok {3}server: class object registered/);
        assert.match(lines, /ok {3}client: an instance from the server it started/);
        assert.match(lines, /ok {3}client: a call made in the server, its answer written back/);
        assert.match(lines, /ok {3}client: a method that faults in the server is answered RPC/);
        assert.match(lines, /ok {3}client: and the server goes on serving/);
        assert.match(started.clsid, /6B2F0C1E-3D4A-4E8B-9A51-2C7D10E348B6/i);
    });
}

for (const { client, server, concurrency, where } of PAIRS)
{
    test('an interface its type library describes crosses: floats in registers and on the'
        + ' stack, strings, a VARIANT by value, an array, and an object of the client\'s called'
        + ` back while it waits (${where})`, { timeout: 120000 }, async t=>{
        const program = (/** @type {number} */ bits)=>
            fixture(bits === 64 ? 'typed64.exe' : 'typed.exe');
        const { lines } = await runPair(t, { client: await program(client),
            server: await program(server), concurrency,
            files: [{ path: 'C:\\App\\typed32.tlb', bytes: await fixture('typed32.tlb') },
                { path: 'C:\\App\\typed64.tlb', bytes: await fixture('typed64.tlb') }] });
        // Two processes at once interleave their writes: the verdicts are counted.
        assert.equal(lines.match(/ok {3}/g)?.length, 9, lines);
    });
}
