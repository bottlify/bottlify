/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { compileFrom, giveRustEmitter, loadRustEmitter } from './emit-rust-file.js';

const FILE = new URL('./emit-rust.wasm', import.meta.url);

test('the emitter is compiled from its file, once a thread', async()=>{
    const module = await loadRustEmitter();
    assert.ok(module instanceof WebAssembly.Module);
    assert.equal(await loadRustEmitter(), module);
});

test('a memory64\'s emitter is a file of its own, which nothing else asks for', async()=>{
    const says = (/** @type {WebAssembly.Module} */ module)=>
        WebAssembly.Module.exports(module).some(({ name })=>name === 'wide');
    assert.equal(says(await loadRustEmitter()), false);
    assert.equal(says(await loadRustEmitter(true)), true);
    /** @type {any[]} */
    const posted = [];
    const worker = { post: (/** @type {any} */ message)=>posted.push(message) };
    await giveRustEmitter(worker, true);
    await giveRustEmitter(worker, true, true);
    assert.deepEqual(posted.map(({ module, wide })=>[says(module), wide]),
        [[false, false], [true, true]]);
});

test('a worker opened is given the module compiled here, and none where the Rust is not asked',
    async()=>{
        /** @type {any[]} */
        const posted = [];
        const worker = { post: (/** @type {any} */ message)=>posted.push(message) };
        await giveRustEmitter(worker, false);
        assert.equal(posted.length, 0);
        await giveRustEmitter(worker, 'alone');
        assert.equal(posted.length, 1);
        assert.equal(posted[0].module, await loadRustEmitter());
    });

test('fetched, it is compiled whatever type its server names, and one not there is said',
    async t=>{
        const bytes = readFileSync(FILE);
        const server = createServer((request, response)=>{
            const type = /** @type {Record<string, string>} */ ({ '/typed': 'application/wasm',
                '/untyped': 'application/octet-stream' })[String(request.url)];
            response.writeHead(type === undefined ? 404 : 200,
                { 'content-type': type ?? 'text/html' });
            response.end(type === undefined ? 'no' : bytes);
        }).listen(0, '127.0.0.1');
        t.after(()=>server.close());
        await once(server, 'listening');
        const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
        const at = (/** @type {string} */ path)=>new URL(`http://127.0.0.1:${port}/${path}`);
        const wanted = WebAssembly.Module.exports(await loadRustEmitter());
        for (const path of ['typed', 'untyped'])
        {
            assert.deepEqual(WebAssembly.Module.exports(await compileFrom(at(path))), wanted, path);
        }
        await assert.rejects(compileFrom(at('gone')), /gone: 404/);
    });
