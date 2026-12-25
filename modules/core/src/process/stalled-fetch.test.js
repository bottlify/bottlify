/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A bundle's request that goes silent: stopped, let go of, and made again (`retryingFetch`). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { pour, rangeFetcher } from '../bundle-fetch.js';
import { retryingFetch } from './bundle-mount.js';

const STALL = 20_000;

/** What is settled is heard. */
const settle = async()=>{
    for (let turn = 0; turn < 5; turn++)
    {
        await new Promise(resolve=>setImmediate(resolve));
    }
};

/** A clock moved by hand, a second at a time. @param {import('node:test').TestContext} t */
function handClock(t){
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let now = 0;
    t.mock.method(performance, 'now', ()=>now);
    return async(/** @type {number} */ seconds)=>{
        for (let second = 0; second < seconds; second++)
        {
            now += 1000;
            t.mock.timers.tick(1000);
            await settle();
        }
    };
}

/** `retryingFetch` over `fetch`, two attempts at once after another, and what it said.
 * @param {import('../bundle-fetch.js').BundleFetch} fetch @param {number} [stallMs] */
function retried(fetch, stallMs){
    /** @type {string[]} */
    const said = [];
    return { said, get: retryingFetch({ fetch, retry: { attempts: 2, baseDelayMs: 0, stallMs },
        events: { emit: (/** @type {string} */ name, /** @type {any} */ what)=>
            said.push(`${name}: ${what.reason}`) } }) };
}

/** A body whose chunks the test hands on, and whether it was let go of. */
function body(){
    /** @type {any} */
    let at;
    const state = { cancelled: false };
    const stream = new ReadableStream({ start(controller){ at = controller; },
        cancel(){ state.cancelled = true; } });
    return { stream, state, chunk: (/** @type {number[]} */ ...bytes)=>
        at.enqueue(Uint8Array.from(bytes)), end: ()=>at.close() };
}

test('a body that stops half way is stopped after the limit and asked for again', async t=>{
    const pass = handClock(t);
    const bodies = [body(), body()];
    let asked = 0;
    const { get, said } = retried((offset, places, watch)=>
        pour(bodies[asked++].stream, places, watch));
    const place = new Uint8Array(4);
    let done = false;
    const got = get(0, [place]).then(()=>{ done = true; });
    bodies[0].chunk(1, 2);
    await settle();
    await pass(STALL / 1000 - 1);
    assert.equal(asked, 1);
    await pass(1);
    assert.equal(bodies[0].state.cancelled, true, 'the stream is let go of');
    // The wait before the next attempt.
    await pass(2);
    assert.equal(asked, 2);
    assert.deepEqual(said, ['bundle-retry: nothing arrived for 20000 ms']);
    bodies[1].chunk(5, 6, 7, 8);
    bodies[1].end();
    await got;
    assert.equal(done, true);
    assert.deepEqual([...place], [5, 6, 7, 8]);
});

test('a body that trickles for longer than the limit in all arrives', async t=>{
    const pass = handClock(t);
    const one = body();
    const { get, said } = retried((offset, places, watch)=>pour(one.stream, places, watch));
    const place = new Uint8Array(6);
    const got = get(0, [place]);
    for (let k = 0; k < 6; k++)
    {
        await pass(STALL / 1000 - 1);
        one.chunk(k);
        await settle();
    }
    one.end();
    await got;
    assert.deepEqual([[...place], said], [[0, 1, 2, 3, 4, 5], []]);
});

test('a line that falls to a crawl under a read waiting for more is heard, not stopped', async t=>{
    const pass = handClock(t);
    /** @type {any} */
    let line;
    const stream = new ReadableStream({ type: 'bytes', start(controller){ line = controller; } });
    const { get, said } = retried((offset, places, watch)=>pour(stream, places, watch));
    const bytes = new Uint8Array(100 << 10).map((_, at)=>at * 7);
    const place = new Uint8Array(bytes.length);
    const got = get(0, [place]);
    let at = 0;
    const send = async(/** @type {number} */ count)=>{
        line.enqueue(bytes.slice(at, at += count));
        await settle();
    };
    // Fast to begin with, so that a read waits for a whole buffer; then 512 bytes a second.
    for (let k = 0; k < 8; k++)
    {
        await send(8 << 10);
    }
    while (at < bytes.length)
    {
        await pass(1);
        await send(512);
    }
    line.close();
    line.byobRequest?.respond(0);
    await got;
    assert.deepEqual(said, []);
    assert.deepEqual(place, bytes);
});

test('an attempt stopped is waited for to its end before the places are another\'s', async t=>{
    const pass = handClock(t);
    let asked = 0;
    /** @type {() => void} */
    let letGo = ()=>{};
    const { get } = retried(async(offset, places, watch)=>{
        if (asked++ === 0)
        {
            await new Promise((resolve, reject)=>{
                letGo = ()=>reject(watch?.signal?.reason);
            });
        }
    });
    const got = get(0, [new Uint8Array(1)]);
    await pass(60);
    assert.equal(asked, 1, 'it has not let go yet');
    letGo();
    await settle();
    await pass(2);
    await got;
    assert.equal(asked, 2);
});

test('a source\'s own abort is a failed attempt like any other', async()=>{
    let asked = 0;
    const { get, said } = retried(async()=>{
        if (asked++ === 0)
        {
            throw new DOMException('stopped by its owner', 'AbortError');
        }
    });
    await get(0, [new Uint8Array(1)]);
    assert.deepEqual([asked, said], [2, ['bundle-retry: stopped by its owner']]);
});

test('a server that never answers, and one that stops, have their requests closed', async t=>{
    /** @type {string[]} */
    const closed = [];
    const server = createServer((request, response)=>{
        const kind = /** @type {string} */ (request.url);
        response.on('close', ()=>closed.push(kind));
        if (kind === '/half')
        {
            response.writeHead(206, { 'content-length': 4 });
            response.write(Uint8Array.of(1, 2));
        }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(()=>{
        server.closeAllConnections();
        server.close();
    });
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    for (const kind of ['/silent', '/half'])
    {
        const { get, said } = retried(rangeFetcher(`http://127.0.0.1:${port}${kind}`), 100);
        await assert.rejects(get(0, [new Uint8Array(4)]),
            /did not arrive in 2 attempts: nothing arrived for 100 ms/);
        assert.equal(said.at(-1), 'bundle-unavailable: nothing arrived for 100 ms');
        while (closed.filter(one=>one === kind).length < 2)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
    }
});
