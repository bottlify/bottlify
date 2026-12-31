/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';
import { blobFetcher, bundleReaders, placesLength, pour, rangeFetcher } from './bundle-fetch.js';

/** A stream of these chunks. @param {number[][]} chunks */
const streamOf = chunks=>new ReadableStream({ start(controller){
    for (const chunk of chunks)
    {
        controller.enqueue(Uint8Array.from(chunk));
    }
    controller.close();
} });

test('a stream is poured into its places across chunk edges, a count passed over', async()=>{
    const first = new Uint8Array(3);
    const second = new Uint8Array(4);
    // 0..9 in chunks of 2, 5 and 3: the first place ends inside a chunk, the
    // skipped two bytes straddle a chunk's edge, the empty place is no place.
    await pour(streamOf([[0, 1], [2, 3, 4, 5, 6], [7, 8, 9]]),
        [first, new Uint8Array(0), 2, second, 1]);
    assert.deepEqual([...first], [0, 1, 2]);
    assert.deepEqual([...second], [5, 6, 7, 8]);
    assert.equal(placesLength([first, 2, second]), 9);
});

test('a stream short or long of its places is a failure that says which', async()=>{
    await assert.rejects(pour(streamOf([[1, 2]]), [new Uint8Array(3)]), /short read: 2 of 3/);
    await assert.rejects(pour(streamOf([[1, 2], [3, 4]]), [new Uint8Array(2), 1]),
        /long read: more than the 3 bytes/);
    await assert.rejects(pour(streamOf([[1]]), [2, new Uint8Array(1)]), /short read: 1 of 3/);
});

/**
 * A byte stream as a platform's body is one (a fetch's, a Blob's): a read with a view of
 * its own is written into that view, any other read is handed a chunk the stream makes.
 *
 * @param {Uint8Array} bytes @param {number} most  the most a chunk carries
 */
const byteStreamOf = (bytes, most)=>{
    const made = { chunks: 0, bytes: 0 };
    let at = 0;
    const stream = new ReadableStream({ type: 'bytes', pull(controller){
        const request = controller.byobRequest;
        const count = Math.min(most, bytes.length - at, request?.view?.byteLength ?? most);
        if (count === 0)
        {
            controller.close();
            request?.respond(0);
            return;
        }
        if (request?.view)
        {
            new Uint8Array(request.view.buffer, request.view.byteOffset, count)
                .set(bytes.subarray(at, at + count));
            request.respond(count);
        }
        else
        {
            controller.enqueue(bytes.slice(at, at + count));
            made.chunks++;
            made.bytes += count;
        }
        at += count;
    } });
    return { stream, made };
};

// A range of 4 MiB answered in chunks of 16 KiB was 256 arrays of the stream's own, the
// whole range made again on the heap before each was copied where it goes: read with a
// view of the pour's own, the stream makes none.
test('a byte stream is read into one buffer of the pour\'s own, the stream making no chunk',
    async()=>{
        const bytes = new Uint8Array(4 << 20).map((_, at)=>at * 7);
        const { stream, made } = byteStreamOf(bytes, 16 << 10);
        const memory = new Uint8Array(new SharedArrayBuffer(bytes.length + 2));
        await pour(stream, [memory.subarray(0, 3), 2, memory.subarray(5, bytes.length)]);
        assert.deepEqual(made, { chunks: 0, bytes: 0 }, 'no chunk made by the stream');
        assert.deepEqual(memory.subarray(0, 3), bytes.subarray(0, 3));
        assert.deepEqual(memory.subarray(5, bytes.length), bytes.subarray(5));
        await assert.rejects(pour(byteStreamOf(bytes.subarray(0, 5), 2).stream,
            [new Uint8Array(6)]), /short read: 5 of 6/);
        await assert.rejects(pour(byteStreamOf(bytes.subarray(0, 5), 2).stream,
            [new Uint8Array(4)]), /long read: more than the 4 bytes/);
    });

// Safari counts a read's whole buffer as made anew, however little of it came: read piece by
// piece, a line of 8 KB pieces cost its heap eight times the bytes it brought.
test('a byte stream in small pieces is read by whole buffers', async t=>{
    const bytes = new Uint8Array((1 << 20) + 5000).map((_, at)=>at * 7);
    const read = t.mock.method(ReadableStreamBYOBReader.prototype, 'read');
    const into = new Uint8Array(bytes.length);
    let arrived = 0;
    await pour(byteStreamOf(bytes, 8 << 10).stream, [into], { arrived: ()=>void arrived++ });
    assert.deepEqual(into, bytes);
    assert.ok(arrived <= 37, `${arrived} reads: 33 full, and four at the most to begin with`);
    assert.equal(read.mock.callCount(), arrived + 1, 'and one that finds the end');
});

test('a slow line is heard as its bytes come, not once a buffer is full', async t=>{
    // 1 KB a second, by a clock of the test's own: 32 KB take longer than a stall is waited for.
    let now = 0;
    t.mock.method(performance, 'now', ()=>now);
    const bytes = new Uint8Array(200 << 10).map((_, at)=>at * 7);
    let at = 0;
    const stream = new ReadableStream({ type: 'bytes', pull(controller){
        now += 1000;
        controller.enqueue(bytes.slice(at, at + 1024));
        at += 1024;
        at === bytes.length && controller.close();
    } });
    let last = 0;
    let longest = 0;
    const into = new Uint8Array(bytes.length);
    await pour(stream, [into], { arrived(){
        longest = Math.max(longest, now - last);
        last = now;
    } });
    assert.deepEqual(into, bytes);
    assert.ok(longest <= 4000, `${longest} ms with nothing said`);
});

test('a range by HTTP is poured as its body arrives, and only a 206 is taken', async t=>{
    const original = globalThis.fetch;
    t.after(()=>{
        globalThis.fetch = original;
    });
    /** @type {string[]} */
    const asked = [];
    let status = 206;
    globalThis.fetch = async(/** @type {any} */ url, /** @type {any} */ init)=>{
        asked.push(init.headers.Range);
        return new Response(streamOf([[10, 11], [12]]), { status });
    };
    const into = new Uint8Array(2);
    await rangeFetcher('https://example.invalid/b.btl')(100, [1, into]);
    assert.deepEqual(asked, ['bytes=100-102']);
    assert.deepEqual([...into], [11, 12]);
    status = 200;
    await assert.rejects(rangeFetcher('https://example.invalid/b.btl')(0, [new Uint8Array(3)]),
        /answered 200, not 206/);
});

test('a range of a file the page holds is streamed into its places', async()=>{
    const file = new Blob([Uint8Array.from({ length: 64 }, (_, at)=>at)]);
    const into = new Uint8Array(3);
    await blobFetcher(file)(10, [into, 4]);
    assert.deepEqual([...into], [10, 11, 12]);
    await assert.rejects(blobFetcher(file)(60, [new Uint8Array(8)]), /past the bundle's end/);
});

test('a local handle fills the supplied fixed SAB views without a Blob or a staging array',
    async()=>{
        const readers = bundleReaders();
        const into = new Uint8Array(new SharedArrayBuffer(64));
        const first = into.subarray(8, 12);
        const second = into.subarray(21, 24);
        /** @type {number[]} */
        const calls = [];
        let closed = 0;
        const fetch = await readers.open({
            getFile: ()=>assert.fail('read a Blob despite having random access'),
            /** @param {{mode: string}} how */
            async createSyncAccessHandle(how){
                assert.equal(how.mode, 'read-only');
                return {
                    getSize: ()=>128,
                    /** @param {Uint8Array} view @param {{at: number}} where */
                    read(view, { at }){
                        calls.push(at);
                        assert.equal(view.buffer, into.buffer);
                        if (at === 64)
                        {
                            assert.equal(view, first);
                        }
                        if (at === 70)
                        {
                            assert.equal(view, second);
                        }
                        const read = Math.min(2, view.length);
                        view.fill(at, 0, read);
                        return read;
                    },
                    close(){
                        closed++;
                    },
                };
            },
        });
        await fetch(64, [first, 2, second]);
        assert.deepEqual(calls, [64, 66, 70, 72]);
        assert.deepEqual([...first], [64, 64, 66, 66]);
        assert.deepEqual([...second], [70, 70, 72]);
        await assert.rejects(()=>fetch(125, [first]), /past the bundle's end/);
        readers.close();
        readers.close();
        assert.equal(closed, 1);
    });

test('a file of the origin\'s told by its path is opened there, and read in place', async t=>{
    const { root } = fakeOpfs();
    const writing = await (await (await root.getDirectoryHandle('bundles', { create: true }))
        .getFileHandle('game.btl', { create: true })).createWritable();
    await writing.write(Uint8Array.of(5, 6, 7, 8));
    await writing.close();
    const had = /** @type {PropertyDescriptor} */ (
        Object.getOwnPropertyDescriptor(globalThis, 'navigator'));
    Object.defineProperty(globalThis, 'navigator', { configurable: true,
        value: { storage: { getDirectory: async()=>root } } });
    t.after(()=>Object.defineProperty(globalThis, 'navigator', had));
    const readers = bundleReaders();
    const fetch = await readers.open({ opfs: ['bundles', 'game.btl'] });
    const into = new Uint8Array(new SharedArrayBuffer(2));
    await fetch(1, [into]);
    assert.deepEqual([...into], [6, 7]);
    assert.ok(fetch.now?.(2, into), 'in place, with no stream');
    readers.close();
    await assert.rejects(readers.open({ opfs: ['bundles', 'gone.btl'] }), /does not exist/);
});

test('an older worker can read an OPFS handle through its Blob', async()=>{
    const readers = bundleReaders();
    const fetch = await readers.open({
        getFile: async()=>new Blob([Uint8Array.of(7, 8, 9)]),
        createSyncAccessHandle: async()=>{ throw new TypeError('unsupported mode'); },
    });
    const output = new Uint8Array(2);
    await fetch(1, [output]);
    assert.deepEqual([...output], [8, 9]);
    readers.close();
});

test('a short local range fails and every already opened layer closes on error', async()=>{
    const readers = bundleReaders();
    let closed = 0;
    const source = {
        getFile: ()=>assert.fail('should not hide a disk failure'),
        createSyncAccessHandle: async()=>({
            getSize: ()=>100,
            read: ()=>0,
            close(){
                closed++;
            },
        }),
    };
    const fetch = await readers.open(source);
    await readers.open(source);
    await assert.rejects(()=>fetch(0, [new Uint8Array(2)]), /short read/);
    await assert.rejects(()=>readers.open({ ...source,
        createSyncAccessHandle: async()=>{ throw new Error('disk failure'); } }), /disk failure/);
    readers.close();
    assert.equal(closed, 2);
});
