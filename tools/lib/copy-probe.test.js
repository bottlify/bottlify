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
