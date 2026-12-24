/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A COM client and the server it starts, each of either width: the pairs, and
 * a run of one, for the tests of how each kind of interface crosses.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

/**
 * A client of one width and the server COM starts for it of the same or the
 * other, on one thread or each in a worker of its own.
 *
 * @type {{ client: 32 | 64, server: 32 | 64, concurrency: number, where: string }[]}
 */
export const PAIRS = [[32, 32], [64, 64], [32, 64], [64, 32]].flatMap(([client, server])=>
    [1, 2].map(concurrency=>/** @type {any} */ ({ client, server, concurrency,
        where: `${client} to ${server}, concurrency ${concurrency}` })));

/** @param {string} name */
export const fixture = async name=>new Uint8Array(await readFile(new URL(`../test/fixtures/${name}`,
    import.meta.url)));

/**
 * Runs a client whose class's LocalServer32 is C:\\App\\server.exe, and holds the
 * run to one server and to where each process ran.
 *
 * @param {any} t @param {{ client: Uint8Array, server: Uint8Array, concurrency: number,
 *     files?: { path: string, bytes: Uint8Array }[] }} pair
 * @returns {Promise<{ lines: string, server: any }>}  what the two said, and the server's start
 */
export async function runPair(t, { client, server, concurrency, files = [] }){
    const app = await createApp({
        executable: client,
        imagePath: 'C:\\App\\client.exe',
        machine: 'amd64',
        concurrency: /** @type {any} */ (concurrency),
        storage: { load: async()=>({
            files: [{ path: 'C:\\App\\server.exe', bytes: server }, ...files],
        }) },
    });
    t.after(()=>app.dispose());
    /** @type {string[]} */
    const output = [];
    app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
        output.push(text));
    /** @type {any[]} */
    const servers = [];
    app.on('process-server', (/** @type {any} */ event)=>servers.push(event));
    /** @type {any[]} */
    const started = [];
    app.on('process-started', (/** @type {any} */ event)=>started.push(event));
    /** @type {string[]} */
    const said = [];
    app.on('divergence', (/** @type {any} */ event)=>said.push(event.detail));
    assert.equal(await app.run({ timeoutMs: 60000 }), 0, [...output, ...said].join('\n'));
    const lines = output.join('');
    assert.doesNotMatch(lines, /FAIL/);
    assert.equal(servers.length, 1, 'one server started');
    // With room for it, the server is a process in a worker of its own,
    // its client in another, and the call between them crosses the run.
    assert.equal(started.filter(event=>event.worker).length, concurrency > 1 ? 2 : 0);
    return { lines, server: servers[0] };
}
