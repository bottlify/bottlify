/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { NoRoom } from '@bottlify/cellar';
import { trackedRun } from '../../system/byte-range.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { mediaModule } from './module.js';
import { bufferPort } from '../../system/port.js';

test('a build with no decoder binary comes up and says so', async()=>{
    const api = await mediaModule.create({});
    assert.equal(api.available(), false);

    const diagnostics = mediaModule.diagnostics();
    assert.equal(diagnostics.metrics?.configured, false);
    assert.match(diagnostics.issues?.[0] ?? '', /no decoder binary/i);

    await assert.rejects(()=>api.open(new Uint8Array(8)), /no decoder binary/);
    await mediaModule.dispose();
});

test('a configured build is not instantiated until something is opened', async()=>{
    // The bytes are never valid wasm: reaching instantiation at all is the
    // failure this is watching for, and it would show up as a rejection here.
    const api = await mediaModule.create({ wasmBytes: new Uint8Array([0, 1, 2]) });
    assert.equal(api.available(), true);
    assert.equal(mediaModule.diagnostics().status, 'created');
    assert.deepEqual(mediaModule.diagnostics().issues, []);
    await mediaModule.dispose();
});

test('the first open builds the decoder, once for every caller', async()=>{
    const api = await mediaModule.create({ wasmBytes: new Uint8Array([0, 1, 2]) });
    const opens = [api.open(new Uint8Array(1)), api.open(new Uint8Array(1))];
    await Promise.allSettled(opens);
    assert.equal(mediaModule.diagnostics().issues?.length, 1, 'one instantiation for both');
    await mediaModule.dispose();
});

test('the diagnostics name every library the layer stands in for', async()=>{
    await mediaModule.create({});
    assert.deepEqual(mediaModule.diagnostics().metrics?.libraries, [],
        'no way into guest memory, so no hosted library');
    await mediaModule.dispose();

    const memory = new Uint8Array(0x1000);
    const api = await mediaModule.create({
        guest: ()=>bufferPort(memory),
        allocate: ()=>0,
    });
    assert.deepEqual(mediaModule.diagnostics().metrics?.libraries, Object.keys(api.libraries()),
        'every library the loader is handed is one the diagnostics report');
    assert.ok(api.libraries()['ijl15.dll']);
    assert.deepEqual(api.runtimes(), ['ijl15.dll'], 'a runtime answered whoever brought a copy');
    await mediaModule.dispose();
});

test('disposal while awaiting a decoder cannot open another clip', async()=>{
    const instance = {
        open: ()=>assert.fail('late open'),
        openFrom: ()=>assert.fail('late stream'),
    };
    const api = await mediaModule.create({ instance });
    const first = api.open(new Uint8Array(8));
    const second = api.openFrom(async()=>0);
    await mediaModule.dispose();
    await assert.rejects(first, /closed during open/);
    await assert.rejects(second, /closed during open/);
});

test('closing everything is safe before anything was opened', async()=>{
    const api = await mediaModule.create({});
    api.closeAll();
    await mediaModule.dispose();
});

test('a binary that cannot come up says so in the issues', async()=>{
    const api = await mediaModule.create({ wasmBytes: new Uint8Array([0, 1, 2]) });
    await api.prepare().catch(()=>undefined);
    assert.match(mediaModule.diagnostics().issues?.[0] ?? '', /could not be instantiated/);
    await mediaModule.dispose();
});

test('a machine attaches to a decoder an earlier one made', async()=>{
    let closed = 0;
    const clip = { close(){ closed++; } };
    const instance = {
        open: ()=>clip,
        closeAll(){ closed++; },
        diagnostics: ()=>({ opened: 1, clips: 1, heapBytes: 0 }),
    };

    // No binary, and none needed: the instance is the decoder.
    const first = await mediaModule.create({ instance });
    assert.equal(first.available(), true, 'a given instance is enough to decode');
    assert.equal(first.instance(), instance);
    assert.equal(mediaModule.diagnostics().metrics?.configured, true);
    assert.equal(await first.open(new Uint8Array(1)), clip);

    await mediaModule.dispose();
    assert.equal(closed, 1, 'dispose closed the clip this machine opened');

    // The instance outlives the machine that used it, and the next one is
    // handed the same object rather than instantiating anything of its own.
    const second = await mediaModule.create({ instance });
    assert.equal(second.instance(), instance, 'the same decoder serves the next machine');
    await mediaModule.dispose();
});

test('a second instance in one realm does not take the first one\'s decoder', async()=>{
    // A process replacement runs `create()` again in the same realm, and the
    // plan for two machines in one worker needs two decoder views at once.
    // The instance a machine was given belongs to that machine, so a second
    // create() cannot take the first one's clips or its given decoder.
    const instance = {
        open: (/** @type {Uint8Array} */ bytes)=>({ bytes }),
        closeAll(){},
        diagnostics: ()=>({ opened: 1, clips: 1, heapBytes: 0 }),
    };
    const first = await mediaModule.create({ instance });
    const second = await mediaModule.create({});

    assert.equal(first.available(), true, 'the first still has the decoder it was given');
    assert.deepEqual(await first.open(new Uint8Array([7])), { bytes: new Uint8Array([7]) });
    assert.equal(second.available(), false, 'the second has none');
    await assert.rejects(()=>second.open(new Uint8Array(1)), /no decoder binary/);

    await mediaModule.dispose();
});

test('a disposed media refuses to open rather than throwing', async()=>{
    // A host call that was in flight when the machine was disposed retires
    // afterwards and asks for a clip. A build that is gone can decode
    // nothing, so it refuses the way a build with no decoder binary does, and
    // answers the synchronous questions empty rather than dereferencing what
    // disposal took away.
    const instance = {
        open: ()=>({}),
        closeAll(){},
        diagnostics: ()=>({}),
    };
    const api = await mediaModule.create({ instance });

    await mediaModule.dispose();

    assert.equal(api.available(), false);
    assert.equal(api.instance(), null);
    assert.deepEqual(api.libraries(), {});
    assert.deepEqual(api.runtimes(), []);
    assert.deepEqual(api.ordinals(), {});
    assert.doesNotThrow(()=>api.closeAll());
    await assert.rejects(()=>api.open(new Uint8Array(1)), /no decoder binary/);
    await assert.rejects(()=>api.prepare(), /no decoder binary/);
});

test('diagnostics answers for the live instance', async()=>{
    await mediaModule.create({});
    const second = await mediaModule.create({ wasmBytes: new Uint8Array([0, 1, 2]) });

    const report = mediaModule.diagnostics();
    assert.equal(report.status, 'created');
    assert.equal(report.metrics?.configured, true,
        'the live instance was given a binary, whatever the one before it was');
    assert.equal(second.available(), true);
    await mediaModule.dispose();
});

// A module exporting a memory and media_alloc(i32) returning 1, just enough
// to prepare a decoder. Exercises real streaming compilation without FFmpeg.
const fixture = Uint8Array.of(
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 6, 1, 0x60, 1, 0x7f, 1, 0x7f,
    3, 2, 1, 0,
    5, 3, 1, 0, 1,
    7, 24, 2, 6, ...new TextEncoder().encode('memory'), 2, 0,
    11, ...new TextEncoder().encode('media_alloc'), 0, 0,
    10, 6, 1, 4, 0, 0x41, 1, 0x0b,
);
const wasmUrl = 'https://example.test/vendor/video-decoder.wasm';

test('a URL is dormant until an explicit prepare or first clip, even for concurrent callers',
    async t=>{
        const fetched = t.mock.method(globalThis, 'fetch',
            async(/** @type {string} */ url)=>{
                assert.equal(url, wasmUrl);
                return new Response(fixture, { headers: { 'content-type': 'application/wasm' } });
            });
        const streamed = t.mock.method(WebAssembly, 'instantiateStreaming');
        const api = await mediaModule.create({ wasmUrl });
        assert.ok(api.available());
        assert.equal(mediaModule.diagnostics().metrics?.configured, true);
        assert.equal(api.instance(), null);
        assert.equal(fetched.mock.callCount(), 0);
        const first = api.open(new Uint8Array(0));
        await Promise.all([assert.rejects(first, /invalid container size/), api.prepare()]);
        const built = api.instance();
        assert.ok(built);
        await api.prepare();
        assert.equal(api.instance(), built);
        assert.equal(mediaModule.diagnostics().status, 'ready');
        assert.equal(fetched.mock.callCount(), 1);
        assert.equal(streamed.mock.callCount(), 1);
        await mediaModule.dispose();
        assert.equal(api.instance(), null);
        assert.equal(api.available(), false);
    });

test('an optional decoder can retry network and HTTP failures and use a generic MIME type',
    async t=>{
        let attempts = 0;
        t.mock.method(globalThis, 'fetch', async()=>{
            attempts++;
            if (attempts === 1)
            {
                throw new Error('offline');
            }
            return attempts === 2 ? new Response(null, { status: 503 }) : new Response(fixture);
        });
        const api = await mediaModule.create({ wasmUrl });
        await assert.rejects(api.prepare(), /offline/);
        await assert.rejects(api.prepare(), /HTTP 503/);
        assert.equal(mediaModule.diagnostics().issues?.length, 1);
        assert.equal(api.instance(), null);
        assert.ok(api.available(), 'a configured source still permits retry');
        await api.prepare();
        assert.ok(api.instance());
        assert.equal(attempts, 3);
        assert.deepEqual(mediaModule.diagnostics().issues, []);
        await mediaModule.dispose();
    });

test('disposing during a decoder request cancels it and leaves no live instance', async t=>{
    let aborted = false;
    t.mock.method(globalThis, 'fetch', (/** @type {string} */ _url,
        /** @type {RequestInit} */ options)=>new Promise((resolve, reject)=>{
        options.signal?.addEventListener('abort', ()=>{
            aborted = true;
            reject(new Error('aborted'));
        });
    }));
    const api = await mediaModule.create({ wasmUrl });
    const load = api.prepare();
    const open = api.open(new Uint8Array(1));
    await mediaModule.dispose();
    await Promise.all([assert.rejects(load, /aborted/), assert.rejects(open, /aborted/)]);
    assert.ok(aborted);
    assert.equal(api.instance(), null);
    await assert.rejects(api.prepare(), /no decoder/);
});

test('direct decoder bytes and a supplied instance both take precedence over a URL', async t=>{
    t.mock.method(globalThis, 'fetch', ()=>assert.fail('unexpected download'));
    const direct = await mediaModule.create({ wasmUrl, wasmBytes: fixture });
    await direct.prepare();
    const instance = direct.instance();
    assert.ok(instance);
    await mediaModule.dispose();
    const given = await mediaModule.create({ wasmUrl, wasmBytes: Uint8Array.of(0), instance });
    await given.prepare();
    assert.equal(given.instance(), instance);
    await mediaModule.dispose();
});

/** @typedef {import('./internal/decoder.js').PutPiece} PutPiece */

test('a whole-file decoder borrows its one run range up to clip close or disposal', async()=>{
    const run = await trackedRun();
    let closed = 0;
    const instance = {
        /** @param {Uint8Array} bytes */
        open(bytes){
            assert.equal(bytes.buffer, run.memory.buffer);
            assert.deepEqual(bytes, Uint8Array.of(7, 9, 3, 5));
            return Object.freeze({ width: 7, frame: ()=>bytes, close(){
                assert.equal(run.count(), 1);
                closed++;
            } });
        },
    };
    const api = await mediaModule.create({ instance, run });
    /** @param {PutPiece} put */
    const read = async put=>{
        put(Uint8Array.of(7, 9), 0, 4);
        await Promise.resolve();
        put(Uint8Array.of(7, 9, 3), 0, 4);
        put(Uint8Array.of(5), 3, 4);
        return 4;
    };
    const clip = await api.openFrom(read);
    assert.equal(run.count(), 1);
    assert.equal(clip.width, 7);
    assert.equal(clip.frame().buffer, run.memory.buffer);
    clip.close();
    clip.close();
    assert.equal(run.count(), 0);
    await api.openFrom(read);
    await mediaModule.dispose();
    assert.equal(closed, 2);
    run.close();
});

test('legacy clip load errors, malformed input and a late close give the run its range back',
    async()=>{
        const run = await trackedRun();
        let closes = 0;
        let cancel = false;
        const instance = {
            async open(){
                if (cancel)
                {
                    api.closeAll();
                    return { close(){ closes++; } };
                }
                throw new Error('bad film');
            },
        };
        const api = await mediaModule.create({ instance, run });
        await assert.rejects(api.openFrom(async(/** @type {PutPiece} */ put)=>{
            put(Uint8Array.of(1), 0, 5);
            put(Uint8Array.of(2), 3, 5);
            return 5;
        }), /invalid container range/);
        await assert.rejects(api.openFrom(async(/** @type {PutPiece} */ put)=>{
            put(Uint8Array.of(1), 0, 5);
            return 1;
        }), /incomplete container/);
        /** @param {PutPiece} put */
        const read = async put=>{
            put(Uint8Array.of(7), 0, 1);
            return 1;
        };
        await assert.rejects(api.openFrom(read), /bad film/);
        cancel = true;
        await assert.rejects(api.openFrom(read), /closed during open/);
        assert.equal(closes, 1);
        await mediaModule.dispose();
        const refused = await mediaModule.create({ instance, run: { ...run, place(){
            throw new NoRoom('test', 1, 'held');
        } } });
        await assert.rejects(refused.openFrom(read), NoRoom);
        await mediaModule.dispose();
        run.close();
    });
