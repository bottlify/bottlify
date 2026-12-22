/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { allocationPerAwait } from '../../../../../../tools/fixtures/allocation.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { KEPT_OPTIONS, KEPT_SPACE, STORE_SPACE, UNDER_WAY, answerStoreAsks, storeClient }
    from './store-relay.js';
import { testCache } from '../../cache/testing.fixture.js';
import { createCacheTranslationStore, sharedRecords } from './translation-store.js';
import { createLinkMemory, createMemory, createReader, linkBytes, openKeeper, openLink }
    from '@bottlify/cellar';
import { cacheSpace } from '../../cache/module.js';
import { opfsDisk } from '../../filesystem/internal/opfs-disk.js';
import { fakeOpfs } from '../../filesystem/internal/opfs.fixture.js';
import { LINK_BYTES } from './executor-channel.js';
import { frame, framing } from '../../../../../cork/src/runtime/record-frame.js';
import { linkSide } from '../../../system/run-link.js';
import * as recordFrames from '../../../../../cork/src/runtime/record-frame.js';

/** The links opened here, closed once the tests end: a link served keeps node alive. */
const links = /** @type {import('@bottlify/cellar').Link[]} */ ([]);
after(()=>links.forEach(link=>link.close()));

/**
 * An executor's link to its process on this thread, both sides served: the
 * process's answers the store's handlers, and `crossed` keeps what each `get`
 * answered.
 *
 * @param {ReturnType<typeof answerStoreAsks>} answerer
 * @param {import('../engine.js').RecordFrames} [frames]  the executor's
 */
function linked(answerer, frames = recordFrames){
    /** @type {any[]} */
    const crossed = [];
    const memory = createLinkMemory();
    const process = openLink(memory.a, { store: { ...answerer.handlers,
        get: async(/** @type {string} */ key, /** @type {boolean} */ fixed)=>{
            const got = await answerer.handlers.get(key, fixed);
            crossed.push(got);
            return got;
        } } });
    const executor = openLink(memory.b, {});
    links.push(process, executor);
    process.serve().catch(()=>{});
    executor.serve().catch(()=>{});
    const client = storeClient({ ask: (method, args)=>executor.ask('store', method, args, 5000),
        call: (method, args)=>executor.call('store', method, args),
        tell: (method, args)=>executor.tell('store', method, args) }, frames);
    return { client, crossed };
}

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
 * A process and `count` executors on one thread, each over a link of its own.
 *
 * @param {import('../engine.js').TranslationStore} store @param {number} count
 * @param {Awaited<ReturnType<typeof testCache>> | null} made
 */
function wired(store, count, made){
    return Array.from({ length: count }, ()=>{
        // The keeper's memory and root, as the run's `join` hands them a thread.
        const keeper = /** @type {any} */ (made?.keeper);
        const answerer = answerStoreAsks({ store,
            space: made === null ? undefined : made.space(STORE_SPACE),
            failed: detail=>assert.fail(detail) });
        const { client, crossed } = linked(answerer);
        const joined = made === null ? null : { shared: keeper.shared };
        client.join(joined, sharedRecords(store, joined));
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
    assert.deepEqual(first.crossed, [true], 'laid, no bytes crossed to an executor');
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
        assert.equal(first.crossed[0].length, MODULE.length);
    });

test('a module the cache has no room for crosses, and a record the store has not is a miss',
    async()=>{
        const made = await testCache({ budget: 1 << 12, segmentBytes: 1 << 12 });
        const { store } = countedStore({ 'm/1': MODULE });
        const [first] = wired(store, 1, made);
        assert.deepEqual(await first.client.store.withRecord?.('m/1', looked),
            { length: MODULE.length, shared: false });
        assert.ok(first.crossed[0] instanceof Uint8Array, 'its bytes crossed');
        assert.equal(first.client.counts.copied, 1);
        assert.equal(first.client.counts.copiedBytes, MODULE.length);
        assert.equal(await first.client.store.withRecord?.('m/2', looked), null);
    });

test('a relay that lays records for its executors over a store or a space that cannot lay '
    + 'them is refused as it is made, not left to copy', async()=>{
    const made = await testCache();
    const space = made.space(STORE_SPACE);
    const failed = ()=>{};
    /** @type {import('../engine.js').TranslationStore} */
    const copying = { get: async()=>null, put: async()=>{} };
    assert.throws(()=>answerStoreAsks({ store: copying, space, failed }), /layRecord/);
    const { store } = countedStore({});
    const { fill, ...unfilled } = space;
    void fill;
    assert.throws(()=>answerStoreAsks({ store, space: /** @type {any} */ (unfilled), failed }),
        /fill/);
    // Without the run's cache there is nothing to lay.
    answerStoreAsks({ store: copying, failed });
});

test('a put, an addition, a touch and a function kept reach the process across the link',
    async()=>{
        /** @type {any[]} */
        const reached = [];
        const made = await testCache();
        const kept = made.space(KEPT_SPACE, KEPT_OPTIONS);
        const answerer = answerStoreAsks({ failed: detail=>assert.fail(detail), kept,
            store: { get: async()=>null,
                put: async(key, bytes, options)=>{
                    reached.push(['put', key, [...bytes], options]);
                },
                append: async(key, bytes)=>{
                    reached.push(['append', key, [...bytes]]);
                },
                touch: key=>{
                    reached.push(['touch', key]);
                } } });
        const { client } = linked(answerer);
        client.join({ shared: /** @type {any} */ (made.keeper).shared });
        client.store.put('r/1', Uint8Array.of(1, 2, 3), { needs: 'sse2' });
        client.store.append?.('blocks', new Uint8Array(8).subarray(2, 4).fill(5));
        client.store.touch?.('r/1');
        client.kept()?.space.put('f1', Uint8Array.of(9));
        for (let turn = 0; turn < 50 && kept.look('f1') !== 'hot'; turn++)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        assert.equal(kept.with('f1', body=>body[0]), 9);
        assert.deepEqual(reached, [['put', 'r/1', [1, 2, 3], { needs: 'sse2' }],
            ['append', 'blocks', [5, 5]], ['touch', 'r/1']]);
    });

test('the translator\'s functions go to the run\'s disk when idle, and come back', async()=>{
    const made = await testCache({ coldAfterMs: 1000, disk: opfsDisk(fakeOpfs().root) });
    const kept = made.space(KEPT_SPACE, KEPT_OPTIONS);
    const other = made.space('reads');
    assert.equal(kept.put('f', new Uint8Array(64).fill(7)), true);
    assert.equal(other.put('r', new Uint8Array(64).fill(8)), true);
    made.idle(5000);
    assert.equal(other.look('r'), null, 'a body of another space idle past coldAfterMs: gone');
    assert.equal(kept.look('f'), 'cold', 'a function idle as long: on the disk');
    assert.equal(kept.with('f', body=>body[0]), undefined, 'asked back by the miss');
    assert.equal(kept.with('f', body=>body[0]), 7);
});

test('an executor reads and writes functions in place and joins its translation workers', async()=>{
    const made = await testCache();
    const keeper = /** @type {any} */ (made.keeper);
    /** @type {any[]} */
    const sent = [];
    const client = storeClient({ ask: (method, args)=>{
        sent.push({ method, args });
        return made.reader.reserve('scratch', 2)?.byteOffset ?? -1;
    }, call: async()=>null, tell: (method, args)=>{
        sent.push({ method, args });
    } }, recordFrames);
    assert.equal(client.kept(), null, 'none before the executor is joined');
    client.join({ shared: keeper.shared });
    const kept = /** @type {import('../engine.js').KeptStore} */ (client.kept());
    assert.equal(kept.prefix, `${KEPT_SPACE}/`);
    made.space(KEPT_SPACE, KEPT_OPTIONS).put('f1', Uint8Array.of(1, 2, 3));
    assert.deepEqual(kept.space.with('f1', body=>[...body]), [1, 2, 3], 'read in place');
    const bytes = Uint8Array.of(9, 9);
    assert.equal(kept.space.put('f2', bytes), true);
    made.reader.abandon('scratch');
    assert.deepEqual(sent, [{ method: 'keepRoom', args: ['f2', 2] },
        { method: 'kept', args: ['f2', true] }]);
    // A worker joined through the executor is handed the cache the executor was.
    const joined = /** @type {any} */ (kept.join?.());
    assert.ok(joined.shared.memory instanceof WebAssembly.Memory);
});

test('a record the store did not write or read is said, and a read that failed is answered as none',
    async()=>{
        /** @type {string[]} */
        const said = [];
        const answerer = answerStoreAsks({
            store: {
                get: async()=>{
                    throw new Error('the file is gone');
                },
                put: async()=>{
                    throw new Error('no room');
                },
            },
            failed: detail=>said.push(detail),
        });
        answerer.handlers.put('k1', Uint8Array.of(1));
        assert.equal(await answerer.handlers.get('k2', false), null);
        await new Promise(resolve=>setTimeout(resolve, 0));
        assert.deepEqual(said, ['the translation store did not write k1: no room',
            'the translation store could not read k2: the file is gone']);
    });

test('a record asked to be read in place of a relay with no cache to lay it in is said, '
    + 'and answered as none', async()=>{
    /** @type {string[]} */
    const said = [];
    const { store } = countedStore({ 'm/1': MODULE });
    const answerer = answerStoreAsks({ store, failed: detail=>said.push(detail) });
    assert.equal(await answerer.handlers.get('m/1', true), null);
    assert.equal(said.length, 1);
    assert.match(said[0], /could not read m\/1/);
});

/** The run's memory an executor's link lies in, as the run's attach places it. */
const inRun = await createMemory({ memory: { hot: 64 << 20 } });

/**
 * The executor's store over a link of the executor's shape in the run's memory, both sides
 * opened as the executor and its process open theirs (`linkSide`) and served on this thread.
 *
 * @param {Omit<Parameters<typeof answerStoreAsks>[0], 'run'>} options
 * @param {typeof inRun} [run]
 */
function linkedInRun(options, run = inRun){
    const shape = { capacity: LINK_BYTES, words: 2 };
    const memory = createLinkMemory({ ...shape, memory: run.memory,
        at: run.place(linkBytes(shape)) });
    const lost = (/** @type {string} */ detail)=>assert.fail(detail);
    const processSide = linkSide({ handlers: { store: answerStoreAsks(options).handlers }, lost });
    const executorSide = linkSide({ handlers: {}, lost });
    const process = processSide.open(run.link(memory.a, processSide.handlers));
    const executor = executorSide.open(run.link(memory.b, executorSide.handlers));
    links.push(process, executor);
    process.serve().catch(()=>{});
    executor.serve().catch(()=>{});
    return storeClient({ ask: (method, args)=>executor.ask('store', method, args, 5000),
        call: (method, args)=>executor.call('store', method, args),
        tell: (method, args)=>executor.tell('store', method, args) }, recordFrames);
}

// A translated module, a relink's above all, is often longer than the 64 KiB the executor's
// link gathers a record in, and longer than its stash (256 KiB) it never fits: Cellar refused
// it at the sender.
for (const length of [300 << 10, 3 << 20])
{
    test(`a record of ${length} bytes crosses the executor's link whole both ways: asked,`
        + ' put, added to and kept', async()=>{
        const record = new Uint8Array(length).map((_, i)=>(i * 31) ^ (i >>> 8));
        /** @type {[string, string, number][]} */
        const reached = [];
        const made = await testCache();
        const kept = made.space(KEPT_SPACE, KEPT_OPTIONS);
        const client = linkedInRun({ failed: detail=>assert.fail(detail), kept,
            store: {
                get: async key=>(key === 'r/1' ? record.slice() : null),
                put: async(key, bytes)=>{
                    reached.push(['put', key, bytes.length]);
                    assert.deepEqual(bytes, record, 'put whole');
                },
                append: async(key, bytes)=>{
                    reached.push(['append', key, bytes.length]);
                },
            } });
        const { small, runBytes } = inRun.figures().places;
        const got = await client.store.get('r/1');
        assert.ok(got !== null, 'asked: not a miss');
        assert.deepEqual(got, record, 'asked: whole');
        client.join(made.join());
        client.store.put('r/2', record);
        client.store.append?.('blocks', record);
        client.kept()?.space.put('f1', record);
        for (let turn = 0; turn < 200 && kept.look('f1') !== 'hot'; turn++)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        assert.deepEqual(reached, [['put', 'r/2', length], ['append', 'blocks', length]]);
        assert.equal(kept.with('f1', body=>body.length), length);
        const now = inRun.figures().places;
        assert.equal(now.small.used + now.runBytes, small.used + runBytes,
            'every place given back');
    });
}

// A module of 12-14 MiB (Doom 3) sent through the link took a range of the run's memory as
// long as it, then one twice that as the arguments after it were written, and a run with no
// such room lost it. Written by the executor into the room the process reserves in the run's
// cache, it crosses the link as a key and a place, whatever the link's arena holds.
test('a module put from the run\'s memory reaches a store of the caller\'s own as it was, though'
    + ' its range is another\'s once the put settles', async()=>{
    const records = /** @type {Map<string, Uint8Array>} */ (new Map());
    const client = linkedInRun({ store: { get: async()=>null, put: async(key, bytes)=>{
        records.set(key, bytes.slice());
    } }, failed: detail=>assert.fail(detail) });
    const at = inRun.place(MODULE.length);
    const lent = new Uint8Array(inRun.memory.buffer, at, MODULE.length);
    lent.set(MODULE);
    await client.store.put('module', lent);
    lent.fill(0xff);
    inRun.give(at);
    while (!records.has('module'))
    {
        await new Promise(resolve=>setTimeout(resolve, 1));
    }
    assert.ok(Buffer.from(records.get('module') ?? []).equals(MODULE), 'the bytes it was put as');
});

test('a module longer than the link\'s arena holds is written into the run\'s cache from the '
    + 'executor, framed there, and crosses the link as a place', async t=>{
    const made = await testCache();
    const store = createCacheTranslationStore({
        reader: made.reader, persistent: false, persist: ()=>{}, join: made.join,
        under: prefix=>made.keeper.under(prefix),
    }, 'big', recordFrames);
    t.after(()=>store.close());
    /** @type {string[]} */
    const said = [];
    const small = await createMemory({ memory: { hot: 8 << 20 } });
    const client = linkedInRun({ store, space: made.space(STORE_SPACE),
        failed: detail=>said.push(detail) }, small);
    const joined = made.join();
    client.join(joined, sharedRecords(store, joined));
    const module = new Uint8Array(6 << 20).map((_, i)=>(i * 31) ^ (i >>> 8));
    await client.store.put('module', module, { needs: 'region' });
    for (let turn = 0; turn < 200 && store.getNow('module') === null && said.length === 0; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 1));
    }
    assert.deepEqual(said, []);
    assert.deepEqual(store.getNow('module'), module);
    assert.ok(store.readCurrent('module', bytes=>bytes.length) === module.length);
    assert.equal(client.counts.refused, 0);
});

test('a module the run\'s cache has no room for is a loss, said once', async t=>{
    const made = await testCache({ budget: 1 << 20, segmentBytes: 1 << 20 });
    const store = createCacheTranslationStore({
        reader: made.reader, persistent: false, persist: ()=>{}, join: made.join,
        under: prefix=>made.keeper.under(prefix),
    }, 'full', recordFrames);
    t.after(()=>store.close());
    /** @type {string[]} */
    const said = [];
    const client = linkedInRun({ store, space: made.space(STORE_SPACE),
        failed: detail=>said.push(detail) });
    const joined = made.join();
    client.join(joined, sharedRecords(store, joined));
    // Noise, which deflate cannot make smaller than the budget.
    let seed = 7;
    await client.store.put('module', new Uint8Array(2 << 20).map(()=>
        (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 24));
    assert.equal(said.length, 1);
    assert.match(said[0], /did not write module: no room in the run's cache/);
    assert.equal(client.counts.refused, 1);
    assert.equal(store.getNow('module'), null);
});

// Two executors translating one module each asked room for it: the process's reader holds one
// reservation a name, so the second reserve let the first go, the first commit took the
// second's room before it was written, and the second's commit threw "was not reserved here"
// (Doom 3, a loss). A name with a room out is under way: no second room, and no put over it.
test('two executors asking room for one record: one writes it, the other is told it is under way',
    async t=>{
        const made = await testCache();
        const store = createCacheTranslationStore({
            reader: made.reader, persistent: false, persist: ()=>{}, join: made.join,
            under: prefix=>made.keeper.under(prefix),
        }, 'twice', recordFrames);
        t.after(()=>store.close());
        /** @type {string[]} */
        const said = [];
        const asks = ()=>answerStoreAsks({ store, space: made.space(STORE_SPACE),
            failed: detail=>said.push(detail) });
        const [one, two, closed] = [asks(), asks(), asks()];
        const module = new Uint8Array(64 << 10).map((_, i)=>(i * 7) ^ (i >>> 9));
        const framed = await framing(module);
        const { memory } = /** @type {NonNullable<ReturnType<typeof made.join>>} */ (made.join()).shared;
        /** @param {number} at */
        const write = at=>framed.write(new Uint8Array(memory.buffer, at, framed.length));

        const first = one.handlers.room('module', framed.length);
        assert.ok(first >= 0);
        assert.equal(two.handlers.room('module', framed.length), UNDER_WAY);
        // Nor does the process's own put of it, or an executor closed meanwhile, touch it.
        await store.put('module', module);
        assert.equal(closed.handlers.room('module', framed.length), UNDER_WAY);
        closed.end();
        write(first);
        one.handlers.recorded('module', true);
        assert.deepEqual(said, []);
        assert.deepEqual(store.getNow('module'), module);

        // Done, the name takes a room again; one told twice commits nothing of another's.
        const again = two.handlers.room('module', framed.length);
        assert.ok(again >= 0);
        one.handlers.recorded('module', true);
        write(again);
        two.handlers.recorded('module', true);
        two.handlers.recorded('module', true);
        assert.deepEqual(said, []);
        assert.deepEqual(store.getNow('module'), module);
    });

test('two executors borrow plain records and release inflation rooms after reading', async()=>{
    const made = await testCache();
    const store = createCacheTranslationStore({
        reader: made.reader, persistent: false, persist: ()=>{},
        join: ()=>({ shared: made.keeper.shared }),
        under: prefix=>made.keeper.under(prefix),
    }, 'translator', recordFrames);
    const index = made.keeper.shared;
    assert.equal(sharedRecords(store, { shared: { ...index } }), store.records);
    assert.equal(sharedRecords(store, { shared: { ...index, root: index.root + 1 } }), undefined);
    const warm = store.warm;
    /** @type {string[]} */
    const warmed = [];
    store.warm = async key=>{
        warmed.push(key);
        if (key === 'late')
        {
            await store.put(key, Uint8Array.of(9));
        }
        return await warm?.(key) ?? false;
    };
    await store.put('module', Uint8Array.of(1, 2, 3));
    await store.put('region', Uint8Array.of(4, 5));
    const [first, second] = wired(store, 2, made);
    const offset = store.readCurrent('module', bytes=>bytes.byteOffset);
    for (const { client, crossed, answerer } of [first, second])
    {
        const view = await client.store.withRecord?.('module', bytes=>({
            at: bytes.byteOffset, shared: bytes.buffer instanceof SharedArrayBuffer,
        }));
        assert.deepEqual(view, { at: offset, shared: true });
        assert.equal(await client.store.readCurrent?.('region', bytes=>bytes[1]), 5);
        assert.equal(client.counts.copied, 0);
        assert.equal(answerer.counts.cachedBytes, 0);
        assert.equal(client.counts.borrowedBytes, 5);
        assert.equal(client.counts.inflatedBytes, 0);
        assert.equal(client.counts.copiedBytes, 0);
        let visits = 0;
        assert.equal(await client.store.readCurrent?.('region', ()=>{
            visits++;
            return null;
        }), null);
        assert.equal(visits, 1);
        assert.equal(client.counts.reads, 3);
        assert.deepEqual(crossed, []);
    }
    assert.deepEqual(warmed, []);
    assert.equal(await first.client.store.readCurrent?.('late', bytes=>bytes[0]), 9);
    assert.deepEqual(warmed, ['late']);
    assert.equal(await second.client.store.readCurrent?.('late', bytes=>bytes[0]), 9);
    assert.deepEqual(warmed, ['late']);
    await store.put('region', Uint8Array.of(6, 7));
    assert.equal(await first.client.store.readCurrent?.('region', bytes=>bytes[1]), 7);
    await store.put('compressed', new Uint8Array(4096).fill(17));
    const borrowed = first.client.counts.borrowedBytes;
    assert.equal(await first.client.store.readCurrent?.('compressed', bytes=>bytes[1093]), 17);
    assert.equal(first.client.counts.borrowedBytes, borrowed);
    assert.equal(first.client.counts.inflatedBytes, 4096);
    assert.equal(first.client.counts.copiedBytes, 0);
    // The release follows the read across the link.
    await first.client.store.get('none');
    assert.equal(made.keeper.under(STORE_SPACE + '/').bodies, 0);
});

test('executor loans match owned reads as the same key changes between frames', async t=>{
    const made = await testCache();
    const store = createCacheTranslationStore({
        reader: made.reader, persistent: false, persist: ()=>{}, join: made.join,
        under: prefix=>made.keeper.under(prefix),
    }, 'gate', recordFrames);
    t.after(()=>store.close());
    const [first, second] = wired(store, 2, made);
    let seed = 59;
    for (let i = 0; i < 12; i++)
    {
        const input = Uint8Array.from({ length: 1024 + (seed & 65535) }, ()=>
            ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 24) & (i % 2 ? 7 : 255));
        await store.put('key', input);
        const expected = store.getNow('key');
        assert.ok(expected);
        const read = first.client.store.readCurrent?.('key', (bytes, lent)=>{
            assert.equal(lent, true);
            return bytes.slice();
        });
        const other = second.client.store.withRecord?.('key', async bytes=>{
            await Promise.resolve();
            return bytes.slice();
        });
        assert.deepEqual(await read, expected);
        assert.deepEqual(await other, expected);
    }
    for (const { client } of [first, second])
    {
        assert.ok(client.counts.inflatedBytes > 0 && client.counts.borrowedBytes > 0);
        assert.equal(client.counts.copiedBytes, 0);
        await client.store.get('none');
    }
    assert.equal(made.keeper.under(STORE_SPACE + '/').bodies, 0);
});

test('a record its worker framed is written from there, compressed neither by the executor nor'
    + ' the process', async t=>{
    const made = await testCache();
    const none = { ...recordFrames, framing: ()=>assert.fail('compressed again') };
    const store = createCacheTranslationStore({
        reader: made.reader, persistent: false, persist: ()=>{}, join: made.join,
        under: prefix=>made.keeper.under(prefix),
    }, 'framed', none);
    t.after(()=>store.close());
    const answer = answerStoreAsks({ store, failed: detail=>assert.fail(detail) });
    const { client } = linked(answer, none);
    const joined = made.join();
    client.join(joined, sharedRecords(store, joined));
    const framed = frame(MODULE);
    await client.store.put('module', MODULE, { framed });
    framed.fill(0xff);
    for (let turn = 0; turn < 100 && store.getNow?.('module') === null; turn++)
    {
        await new Promise(resolve=>setImmediate(resolve));
    }
    assert.deepEqual(store.getNow?.('module'), MODULE);
});

test('a record asked for as the link closes is a miss, compressed or not there', async t=>{
    const made = await testCache();
    const store = createCacheTranslationStore({
        reader: made.reader, persistent: false, persist: ()=>{}, join: made.join,
        under: prefix=>made.keeper.under(prefix),
    }, 'closing', recordFrames);
    t.after(()=>store.close());
    await store.put('compressed', new Uint8Array(4096).fill(17));
    /** @type {string[]} */
    const asked = [];
    const client = storeClient({ ask: ()=>assert.fail(), call(method){
        asked.push(method);
        return Promise.reject(new Error('closed'));
    }, tell: ()=>assert.fail('nothing was laid to release') }, recordFrames);
    const joined = made.join();
    client.join(joined, sharedRecords(store, joined));
    const take = ()=>assert.fail('no bytes came');
    assert.equal(await client.store.readCurrent?.('compressed', take), null);
    assert.equal(await client.store.readCurrent?.('absent', take), null);
    assert.deepEqual(asked, ['inflate', 'warm']);
});

test('allocation for requesting an inflation room', async t=>{
    const made = await testCache();
    const store = createCacheTranslationStore({
        reader: made.reader, persistent: false, persist: ()=>{}, join: made.join,
        under: prefix=>made.keeper.under(prefix),
    }, 'requests', recordFrames);
    t.after(()=>store.close());
    await store.put('compressed', new Uint8Array(4096).fill(17));
    // Refuse the reservation to isolate the executor's request from the
    // link and the process that would inflate the record.
    const refused = Promise.resolve(false);
    let last = '';
    /** @param {string} method @param {any[]} args */
    const call = (method, args)=>{
        assert.equal(method, 'inflate');
        assert.notEqual(args[1], last);
        last = args[1];
        return refused;
    };
    const client = storeClient({ ask: ()=>assert.fail(), call, tell: ()=>assert.fail() },
        recordFrames);
    const joined = made.join();
    client.join(joined, sharedRecords(store, joined));
    // The engine charges each awaiting function by its version: the same call and waits
    // alone are the measure.
    let sequence = 0;
    const bare = async()=>(await call('inflate', ['compressed', `bare/${sequence++}`]) ? 0 : null);
    const { heap } = await allocationPerAwait(async()=>{
        assert.equal(await client.store.readCurrent?.('compressed', ()=>0), null);
    }, { calls: 5000, empty: async()=>{
        assert.equal(await bare(), null);
    } });
    t.diagnostic(`${heap} bytes a request past its call and waits`);
    assert.ok(last);
    assert.ok(heap < 720, `${heap} B/request`);
});

test('a kept function crosses a full link arena through its final cache body', async t=>{
    const made = await testCache();
    const kept = made.space(KEPT_SPACE, KEPT_OPTIONS);
    const shape = { capacity: LINK_BYTES, words: 2 };
    const memory = createLinkMemory({ ...shape, memory: inRun.memory,
        at: inRun.place(linkBytes(shape)) });
    const losses = /** @type {string[]} */ ([]);
    const answer = answerStoreAsks({ store: null, failed: detail=>losses.push(detail), kept });
    const receiver = openLink(memory.a, { store: answer.handlers });
    const sender = openLink(memory.b, {}, { arena: { memory: inRun.memory,
        take: ()=>-1, give: ()=>assert.fail() } });
    t.after(()=>{
        sender.close();
        receiver.close();
    });
    const client = storeClient({ call: async()=>assert.fail(),
        ask: (method, args)=>sender.ask('store', method, args, 5000),
        tell: (method, args)=>sender.tell('store', method, args) }, recordFrames);
    client.join(made.join());
    const space = client.kept()?.space;
    assert.ok(space);
    for (const length of [31, 143564, 65536, 274704, 3 << 20])
    {
        const bytes = Uint8Array.from({ length }, (_, i)=>i ^ (i >>> 8));
        const name = 'fn' + length;
        const sent = space.put(name, bytes);
        receiver.pump();
        assert.deepEqual(losses, []);
        assert.ok(sent);
        assert.equal(space.with(name, body=>body.every((byte, i)=>bytes[i] === byte)
            && body.length === length), true);
    }
});

test('a kept function on the run\'s disk comes back for an executor that looks for it, asked for'
    + ' once until the process has answered', async t=>{
    const keeper = await openKeeper({ budget: 2 << 20, segmentBytes: 1 << 20,
        disk: opfsDisk(fakeOpfs().root) });
    await keeper.ready();
    t.after(()=>keeper.close());
    let raised = 0;
    const reader = createReader({ shared: keeper.shared, keeper: { ownThread: true,
        reserve: keeper.reserve, raise: name=>keeper.raise(name),
        raiseLater: name=>{
            raised++;
            keeper.raise(name);
        },
        drop: name=>{
            keeper.drop(name);
        } } });
    const kept = cacheSpace(reader, KEPT_SPACE, KEPT_OPTIONS);
    const answer = answerStoreAsks({ store: null, kept, failed: detail=>assert.fail(detail) });
    const { client } = linked(answer);
    client.join({ shared: keeper.shared });
    const space = client.kept()?.space;
    assert.ok(space);
    assert.ok(kept.put('function', Uint8Array.of(9, 8, 7)));
    // Other bodies of the run take the room: the function goes to the disk.
    const other = cacheSpace(reader, 'other');
    for (let n = 0; n < 16; n++)
    {
        assert.ok(other.put(`b${n}`, new Uint8Array(256 << 10).fill(n)));
    }
    assert.equal(space.look?.('function'), 'cold');
    assert.equal(space.with('absent', ()=>true), undefined);
    for (let look = 0; look < 100; look++)
    {
        assert.equal(space.with('function', ()=>true), undefined, 'not waited for');
    }
    for (let turn = 0; turn < 100 && space.with('function', ()=>true) === undefined; turn++)
    {
        await new Promise(resolve=>setImmediate(resolve));
    }
    assert.deepEqual(space.with('function', body=>[...body]), [9, 8, 7]);
    assert.ok(raised >= 1 && raised < 10, `${raised} times brought back`);
});

test('a function has one writer until it commits, fails or its executor ends', async()=>{
    const made = await testCache();
    const local = made.space(KEPT_SPACE, KEPT_OPTIONS);
    const open = ()=>answerStoreAsks({ store: null, kept: made.space(KEPT_SPACE, KEPT_OPTIONS),
        failed: detail=>assert.fail(detail) });
    const first = open();
    const second = open();
    const key = 'function';
    const data = Uint8Array.of(9, 8, 7);
    assert.ok(first.handlers.keepRoom(key, 3) >= 0);
    assert.equal(second.handlers.keepRoom(key, 3), UNDER_WAY);
    assert.equal(local.put(key, data), false);
    assert.equal(local.fill(key, 3, ()=>assert.fail()), false);
    first.end();
    assert.ok(second.handlers.keepRoom(key, 3) >= 0);
    second.handlers.kept(key, false);
    assert.equal(local.look(key), null);
    const at = second.handlers.keepRoom(key, 3);
    assert.ok(at >= 0);
    new Uint8Array(made.keeper.shared.memory.buffer, at, 3).set(data);
    first.handlers.kept(key, true);
    assert.equal(local.with(key, ()=>true), undefined);
    second.handlers.kept(key, true);
    assert.deepEqual(local.with(key, body=>[...body]), [...data]);
});

test('a failed function fill gives back its room and a cache refusal is reported once', async()=>{
    const made = await testCache({ budget: 1 << 20, segmentBytes: 1 << 20 });
    const losses = /** @type {string[]} */ ([]);
    const kept = made.space(KEPT_SPACE, KEPT_OPTIONS);
    const { client } = linked(answerStoreAsks({ store: null, kept,
        failed: detail=>losses.push(detail) }));
    client.join(made.join());
    const space = client.kept()?.space;
    assert.ok(space?.fill);
    assert.throws(()=>space.fill?.('f', 32, ()=>{ throw new Error('incomplete'); }), /incomplete/);
    assert.equal(space.fill('f', 32, into=>into.fill(7)), true);
    assert.equal(space.fill('big', 2 << 20, ()=>assert.fail()), false);
    assert.equal(kept.with('f', body=>body[0]), 7);
    assert.equal(client.counts.refused, 1);
    assert.equal(losses.length, 1);
    assert.match(losses[0], /did not write big: no room/);
});
