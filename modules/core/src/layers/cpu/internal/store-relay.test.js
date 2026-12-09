/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KEPT_OPTIONS, KEPT_SPACE, STORE_SPACE, answerStoreAsks, storeClient }
    from './store-relay.js';
import { testCache } from '../../cache/testing.fixture.js';

/** A store holding `records`, counting its lookups. @param {Record<string, Uint8Array>} records */
function countedStore(records){
    const looked = /** @type {string[]} */ ([]);
    return {
        looked,
        /** @type {import('../engine.js').TranslationStore} */
        store: {
            get: async key=>{
                looked.push(key);
                return records[key]?.slice() ?? null;
            },
            layRecord: (key, fill)=>{
                looked.push(key);
                const record = records[key];
                return record === undefined ? null : fill(record.length, into=>into.set(record));
            },
            put: async()=>{},
        },
    };
}

/**
 * A process and `count` executors on one thread: each executor's messages go
 * to the process's answerer for it, and back; what crossed back is kept.
 *
 * @param {import('../engine.js').TranslationStore} store @param {number} count
 * @param {Awaited<ReturnType<typeof testCache>> | null} made
 */
function wired(store, count, made){
    return Array.from({ length: count }, ()=>{
        /** @type {any[]} */
        const crossed = [];
        /** @type {ReturnType<typeof storeClient>} */
        let client;
        /** @type {(message: any) => void} */
        let tell = ()=>{};
        // The keeper's memory and root, as the run's `join` hands them a thread.
        const keeper = /** @type {any} */ (made?.keeper);
        const joined = made === null ? null
            : { shared: keeper.shared };
        const answerer = answerStoreAsks({ store,
            space: made === null ? undefined : made.space(STORE_SPACE),
            post: message=>{
                crossed.push(message);
                tell(message);
            },
            failed: detail=>assert.fail(detail) });
        client = storeClient(message=>answerer.answer(message));
        tell = message=>client.take(message);
        client.join(joined);
        return { client, answerer, crossed };
    });
}

const MODULE = new Uint8Array(1 << 16).map((_, i)=>i * 7);

/** What a read in place answers: the record\'s length, and whether it lay in shared memory.
 * @param {Uint8Array} record */
const looked = record=>({ length: record.length,
    shared: record.buffer instanceof SharedArrayBuffer });

test('a batch module two executors read in place is laid once in the run\'s cache and read '
    + 'there, sent to neither', async()=>{
    const made = await testCache();
    const { store, looked: asked } = countedStore({ 'm/1': MODULE,
        'r/1': new Uint8Array([1, 2, 3]) });
    const [first, second] = wired(store, 2, made);
    const read = /** @type {NonNullable<typeof first.client.store.withRecord>} */ (
        first.client.store.withRecord);
    assert.ok(read, 'the executor\'s store reads records in place');
    const one = await read('m/1', looked);
    const two = await second.client.store.withRecord?.('m/1', looked);
    assert.deepEqual(one, { length: MODULE.length, shared: true }, 'read in the run\'s cache');
    assert.deepEqual(two, one);
    assert.deepEqual(asked, ['m/1'], 'the store read once, for the first executor');
    const sent = first.crossed.filter(message=>message.bytes);
    assert.equal(sent.length, 0, 'no bytes crossed to an executor');
    assert.deepEqual(first.crossed.map(message=>message.cached), [true]);
    assert.deepEqual(second.crossed, [], 'the second executor did not ask the process');
    assert.equal(second.client.counts.cacheHits, 1);
    assert.equal(first.answerer.counts.cachedBytes, MODULE.length);
    assert.deepEqual(made.space(STORE_SPACE).with('m/1', body=>[...body]), [...MODULE]);
    // A record that may change under its key still crosses as it was read.
    assert.deepEqual(await second.client.store.get('r/1'), new Uint8Array([1, 2, 3]));
    assert.equal(made.space(STORE_SPACE).look('r/1'), null, 'and is not kept');
});

test('a record read in place from a store that lays its own is laid in the run\'s cache from '
    + 'there, never copied out', async()=>{
    const made = await testCache();
    const kept = made.space('kept');
    kept.put('m/1', MODULE);
    /** @type {import('../engine.js').TranslationStore} */
    const store = {
        get: async()=>assert.fail('read in place, not copied out'),
        put: async()=>{},
        layRecord: (key, fill)=>kept.with(key, body=>fill(body.length, into=>into.set(body)))
            ?? null,
    };
    // Laid in place where the cache reserves it, not handed to it to copy.
    const [first] = wired(store, 1, { ...made, space: name=>({ ...made.space(name),
        put: ()=>assert.fail('laid in place, not put as a copy') }) });
    assert.deepEqual(await first.client.store.withRecord?.('m/1', looked),
        { length: MODULE.length, shared: true });
    assert.deepEqual(made.space(STORE_SPACE).with('m/1', body=>[...body]), [...MODULE]);
});

test('without the run\'s cache, a module read in place crosses to each executor as a copy',
    async()=>{
        const { store, looked: asked } = countedStore({ 'm/1': MODULE });
        const [first, second] = wired(store, 2, null);
        assert.deepEqual(await first.client.store.withRecord?.('m/1', record=>[...record]),
            [...MODULE]);
        assert.deepEqual(await second.client.store.withRecord?.('m/1', record=>[...record]),
            [...MODULE]);
        assert.deepEqual(asked, ['m/1', 'm/1']);
        assert.equal(first.crossed[0].bytes.length, MODULE.length);
    });

test('a module the cache has no room for crosses, and a record the store has not is a miss',
    async()=>{
        const made = await testCache({ budget: 1 << 12, segmentBytes: 1 << 12 });
        const { store } = countedStore({ 'm/1': MODULE });
        const [first] = wired(store, 1, made);
        assert.deepEqual(await first.client.store.withRecord?.('m/1', looked),
            { length: MODULE.length, shared: false });
        assert.equal(first.crossed[0].cached, undefined);
        assert.equal(first.client.counts.copied, 1);
        assert.equal(await first.client.store.withRecord?.('m/2', looked), null);
    });

test('a relay that lays records for its executors over a store or a space that cannot lay '
    + 'them is refused as it is made, not left to copy', async()=>{
    const made = await testCache();
    const space = made.space(STORE_SPACE);
    const post = ()=>{};
    const failed = ()=>{};
    /** @type {import('../engine.js').TranslationStore} */
    const copying = { get: async()=>null, put: async()=>{} };
    assert.throws(()=>answerStoreAsks({ store: copying, space, post, failed }), /layRecord/);
    const { store } = countedStore({});
    const { fill, ...unfilled } = space;
    void fill;
    assert.throws(()=>answerStoreAsks({ store, space: /** @type {any} */ (unfilled), post,
        failed }), /fill/);
    // Without the run's cache there is nothing to lay.
    answerStoreAsks({ store: copying, post, failed });
});

test('a put and an addition hand their buffer across, the whole of one; a part of one is copied',
    ()=>{
        /** @type {[any, any[] | undefined][]} */
        const sent = [];
        const { store } = storeClient((message, transfer)=>sent.push([message, transfer]));
        const record = new Uint8Array([1, 2, 3]);
        const blocks = new Uint8Array([4, 5]);
        const part = new Uint8Array(8).subarray(2, 4);
        store.put('r/1', record);
        store.append?.('blocks', blocks);
        store.append?.('blocks', part);
        assert.deepEqual(sent.map(([, transfer])=>transfer),
            [[record.buffer], [blocks.buffer], []]);
    });

test('the translator\'s functions stay in the run\'s cache however long idle; others go', async()=>{
    const made = await testCache({ coldAfterMs: 1000 });
    const kept = made.space(KEPT_SPACE, KEPT_OPTIONS);
    const other = made.space('reads');
    assert.equal(kept.put('f', new Uint8Array(64).fill(7)), true);
    assert.equal(other.put('r', new Uint8Array(64).fill(8)), true);
    made.idle(5000);
    assert.equal(other.look('r'), null, 'a body of another space idle past coldAfterMs: gone');
    assert.equal(kept.with('f', body=>body[0]), 7, 'a function idle as long: still there');
});

test('an executor reads the functions the run kept in place, and sends each it keeps to the'
    + ' process; its translation workers are joined through it', async()=>{
    const made = await testCache();
    const keeper = /** @type {any} */ (made.keeper);
    /** @type {any[]} */
    const sent = [];
    const client = storeClient((message, transfer)=>sent.push({ message, transfer }));
    assert.equal(client.kept(), null, 'none before the executor is joined');
    client.join({ shared: keeper.shared });
    const kept = /** @type {import('../engine.js').KeptStore} */ (client.kept());
    assert.equal(kept.prefix, `${KEPT_SPACE}/`);
    made.space(KEPT_SPACE, KEPT_OPTIONS).put('f1', Uint8Array.of(1, 2, 3));
    assert.deepEqual(kept.space.with('f1', body=>[...body]), [1, 2, 3], 'read in place');
    const bytes = Uint8Array.of(9, 9);
    assert.equal(kept.space.put('f2', bytes), true);
    assert.deepEqual(sent.map(one=>one.message), [{ type: 'kept',
        entries: [{ name: 'f2', bytes }] }], 'sent to the process, not put here');
    assert.deepEqual(sent[0].transfer, [bytes.buffer], 'its buffer handed over');
    // A worker joined through the executor is handed the cache the executor was.
    const joined = /** @type {any} */ (kept.join?.());
    assert.ok(joined.shared.memory instanceof WebAssembly.Memory);
    assert.equal(client.take({ type: 'cache', message: {} }), false, 'no message from the cache');
});

test('a record the store did not write or read is said, and a read that failed is answered as none',
    async()=>{
        /** @type {string[]} */
        const said = [];
        /** @type {any[]} */
        const crossed = [];
        const answerer = answerStoreAsks({
            store: {
                get: async()=>{
                    throw new Error('the file is gone');
                },
                put: async()=>{
                    throw new Error('no room');
                },
            },
            post: message=>crossed.push(message),
            failed: detail=>said.push(detail),
        });
        answerer.answer({ method: 'put', key: 'k1', bytes: Uint8Array.of(1) });
        answerer.answer({ id: 7, method: 'get', key: 'k2' });
        await new Promise(resolve=>setTimeout(resolve, 0));
        assert.deepEqual(said, ['the translation store did not write k1: no room',
            'the translation store could not read k2: the file is gone']);
        assert.deepEqual(crossed, [{ type: 'store', id: 7, bytes: null }]);
    });

test('a record asked to be read in place of a relay with no cache to lay it in is said, '
    + 'and answered as none', async()=>{
    /** @type {string[]} */
    const said = [];
    /** @type {any[]} */
    const crossed = [];
    const { store } = countedStore({ 'm/1': MODULE });
    const answerer = answerStoreAsks({ store, post: message=>crossed.push(message),
        failed: detail=>said.push(detail) });
    answerer.answer({ id: 3, method: 'get', key: 'm/1', fixed: true });
    await new Promise(resolve=>setTimeout(resolve, 0));
    assert.equal(said.length, 1);
    assert.match(said[0], /could not read m\/1/);
    assert.deepEqual(crossed, [{ type: 'store', id: 3, bytes: null }]);
});
