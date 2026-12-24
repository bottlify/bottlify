/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContext, runInContext } from 'node:vm';
import { copyLines, watchCopies } from './copy-probe.mjs';

async function fixture(){
    const realm = createContext({ performance, setInterval, clearInterval });
    runInContext(`
        const Platform = ArrayBuffer;
        const first = new Platform(70000);
        const second = new Platform(80000);
        globalThis.TextEncoder = class TextEncoder { encode() { return new Uint8Array(0); } };
        globalThis.Response = class Response {
            async arrayBuffer() { return first; }
        };
        globalThis.ReadableStreamDefaultReader = class ReadableStreamDefaultReader {
            async read() { return { value: new Uint8Array(second, 2, 8) }; }
        };`, realm);
    let released = 0;
    let fail = false;
    const cdp = {
        on(){},
        async send(method, params){
            switch (method)
            {
                case 'Runtime.evaluate':
                    if (params.expression === 'ArrayBuffer.prototype')
                    {
                        return { result: { objectId: 'prototype' } };
                    }
                    return { result: { value: runInContext(params.expression, realm) } };
                case 'Runtime.getHeapUsage':
                    return { backingStorageSize: 123 };
                case 'Runtime.queryObjects':
                    if (fail)
                    {
                        throw new Error('worker gone');
                    }
                    assert.equal(params.prototypeObjectId, 'prototype');
                    return { objects: { objectId: 'objects' } };
                case 'Runtime.callFunctionOn':
                    assert.equal(params.objectId, 'objects');
                    return { result: { value: runInContext(
                        '(' + params.functionDeclaration + ').call([first,second,other,{},tiny])',
                        realm) } };
                case 'Runtime.releaseObjectGroup':
                    assert.equal(params.objectGroup, 'bottlify-heap-walk');
                    released++;
                    break;
            }
        },
    };
    const probe = await watchCopies(cdp, 'page', { allocations: true });
    return { probe, realm, released: ()=>released, fail: ()=>{ fail = true; } };
}

test('stream views share a store, an ordinary view is free and the walk counts only sizes',
    async()=>{
        const { probe, realm, released } = await fixture();
        try
        {
            await runInContext(`(async()=>{
                await new Response().arrayBuffer();
                const reader = new ReadableStreamDefaultReader();
                await reader.read();
                await reader.read();
            })()`, realm);
            runInContext(`const other = new Platform(90000);
                const tiny = new Uint8Array(10).buffer; new Uint8Array(other);`, realm);
            const [walk] = await probe.walk();
            assert.equal(walk.bytes, 240010);
            assert.equal(walk.count, 4);
            assert.equal(walk.before, 123);
            assert.equal(walk.after, 123);
            assert.equal(walk.largest[0].site, 'unattributed');
            assert.match(walk.largest[1].site, /ReadableStreamDefaultReader.read/);
            assert.match(walk.largest[2].site, /Response.arrayBuffer/);
            assert.equal(released(), 1);
        }
        finally
        {
            const records = await probe.collect();
            assert.deepEqual(records[0].platform, { count: 2, bytes: 150000, largest: 80000,
                sampledPeak: 150000 });
            assert.match(copyLines(records).join(' '), /sampled peak 150000/);
        }
    });

test('an unavailable walk is reported and releases its temporary references', async()=>{
    const { fail, probe, released } = await fixture();
    try
    {
        fail();
        assert.match((await probe.walk())[0].unavailable, /worker gone/);
        assert.equal(released(), 1);
    }
    finally
    {
        await probe.collect();
    }
});

test('a message cloned is counted by its sender, what it hands over is not', async()=>{
    const realm = createContext({ performance, setInterval, clearInterval, Buffer });
    runInContext(`
        globalThis.sent = [];
        globalThis.MessagePort = class MessagePort {
            postMessage(message, moved) { sent.push([message, moved]); }
        };
        globalThis.TextEncoder = class TextEncoder { encode() { return new Uint8Array(0); } };`,
    realm);
    const probe = await watchCopies(/** @type {any} */ ({ on(){},
        send: async(/** @type {string} */ method, /** @type {any} */ params)=>(
            method === 'Runtime.evaluate'
                ? { result: { value: runInContext(params.expression, realm) } } : {}) }), 'page');
    runInContext(`function says(port){
            const moved = new ArrayBuffer(4096);
            port.postMessage({ type: 'regions', text: 'abcd', bytes: new Uint8Array(1000),
                shared: new Uint8Array(new SharedArrayBuffer(65536)), moved }, [moved]);
            port.postMessage({ type: 'regions', bytes: new Uint8Array(3000) },
                { transfer: [] });
        }
        says(new MessagePort());`, realm, 'sender.js');
    const [{ sites }] = await probe.collect();
    const posted = sites.filter(site=>site.kind === 'posted');
    assert.equal(posted.length, 2, 'a line each');
    assert.match(posted[0].at, /^regions says .*sender\.js/);
    assert.ok(posted[0].bytes >= 1008 && posted[0].bytes < 1200, `${posted[0].bytes}`);
    assert.ok(posted[1].bytes >= 3000 && posted[1].bytes < 3200, `${posted[1].bytes}`);
    assert.equal(runInContext('sent.length', realm), 2, 'and went on as it was');
});

test('a copy within shared memory is counted, a window without what came before it, by the frame',
    async()=>{
        const realm = createContext({ performance, setInterval, clearInterval });
        runInContext(`globalThis.TextEncoder = class TextEncoder {
            encode() { return new Uint8Array(0); } };`, realm);
        const probe = await watchCopies(/** @type {any} */ ({ on(){},
            send: async(/** @type {string} */ method, /** @type {any} */ params)=>(
                method === 'Runtime.evaluate' ? { result: {
                    value: runInContext(params.expression, realm) } } : {}) }), 'page');
        runInContext(`const run = new Uint8Array(new SharedArrayBuffer(65536));
            const own = new Uint8Array(4096);
            function loads(){ run.set(own); }
            function moves(){ run.set(run.subarray(0, 2048), 8192); }
            function shifts(){ new Uint32Array(run.buffer).copyWithin(1, 0, 256); }
            function apart(){ own.set(new Uint8Array(100)); own.copyWithin(0, 8); }
            loads();`, realm, 'copier.js');
        await probe.restart();
        runInContext('moves(); moves(); shifts(); apart();', realm);
        const copies = await probe.collect();
        const sites = copies[0].sites.map(({ kind, count, bytes })=>({ kind, count, bytes }));
        assert.deepEqual(sites, [{ kind: 'set-within', count: 2, bytes: 4096 },
            { kind: 'within', count: 1, bytes: 1024 }]);
        assert.match(copyLines(copies, 25, 4).join('\n'), /1\.0 KiB a frame +2 x +set-within +moves/);
        assert.equal(runInContext('run[8192] === run[0]', realm), true, 'and copied');
    });

test('a copy that finds its own bytes there is counted as one that changed nothing', async()=>{
    const realm = createContext({ performance, setInterval, clearInterval });
    runInContext(`globalThis.TextEncoder = class TextEncoder {
        encode() { return new Uint8Array(0); } };`, realm);
    const probe = await watchCopies(/** @type {any} */ ({ on(){},
        send: async(/** @type {string} */ method, /** @type {any} */ params)=>(
            method === 'Runtime.evaluate' ? { result: {
                value: runInContext(params.expression, realm) } } : {}) }), 'page', { same: true });
    runInContext(`const run = new Uint8Array(new SharedArrayBuffer(4096));
        const own = new Uint8Array(100).fill(7);
        for (let turn = 0; turn < 3; turn++) run.set(own, 1000);
        for (let turn = 0; turn < 3; turn++) run.copyWithin(2000, 1000, 1100);
        const words = new Uint16Array(run.buffer, 3000, 8);
        const bytes = new Uint8Array(new SharedArrayBuffer(8)).fill(1);
        for (let turn = 0; turn < 3; turn++) words.set(bytes);`, realm, 'copier.js');
    const copies = await probe.collect();
    assert.deepEqual(copies[0].sites.map(({ kind, count, same, sameBytes })=>
        ({ kind, count, same, sameBytes })), [
        { kind: 'set-in', count: 3, same: 2, sameBytes: 200 },
        { kind: 'within', count: 3, same: 2, sameBytes: 200 },
        { kind: 'set-within', count: 3, same: 0, sameBytes: 0 }], 'a type changed is not compared');
    assert.match(copyLines(copies, 25, 0, true)[1], /2 changed nothing, 200 bytes/);
    assert.equal(runInContext('run[2099]', realm), 7);
});
