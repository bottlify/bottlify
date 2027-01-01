/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import vm from 'node:vm';
import {
    TRACED_KEYS, clearTranslations, createCacheTranslationStore,
    createMemoryDirectory, fileNameOf, namesUnder, packSeed, recordsPrefixOf,
    resolveTranslationStore, storeSpecOf, unpackSeed,
} from './translation-store.js';
import { NoRoom } from '@bottlify/cellar';
import { createDirectoryTranslationStore } from '../../../process/directory-translation-store.js';
import { openRunCache } from '../../../process/run-cache.js';
import { fakeOpfs } from '../../filesystem/internal/opfs.fixture.js';
import { STORE_FOLDER } from '../../cache/store.js';
import { frame, unframe } from '../../../../../cork/src/runtime/record-frame.js';
import { cacheSpace } from '../../cache/module.js';
import * as recordFrames from '../../../../../cork/src/runtime/record-frame.js';

/** As the run asks the engine for them. */
const framesOf = async()=>recordFrames;

/** A run's cache on the origin's store `root`. @param {any} root */
const runOn = root=>openRunCache({ budget: 16 << 20, store: root,
    onLoss: detail=>assert.fail(detail) });

/** Bytes that compress, and bytes too few to. */
const LARGE = new Uint8Array(8000).map((_, i)=>i % 7);
const SMALL = Uint8Array.of(1, 2, 3);

test('a record put is read back, at once and later; another key misses', async()=>{
    const run = await runOn(fakeOpfs().root);
    const store = createCacheTranslationStore(run, 'game', recordFrames);
    await store.put('region-a', LARGE.slice());
    await store.put('region-b', SMALL.slice());
    assert.deepEqual(store.getNow('region-a'), LARGE);
    assert.deepEqual(await store.get('region-b'), SMALL);
    assert.equal(store.getNow('region-c'), null);
    const stats = store.stats();
    assert.deepEqual([stats.records, stats.hits, stats.misses, stats.puts, stats.brokenBy],
        [2, 2, 1, 2, null]);
    assert.equal(run.under(recordsPrefixOf('game')).bodies, 2, 'bodies of the run\'s cache');
    await store.close();
    run.close();
});

test('what a lookup reads its record by is held no longer than the lookup, and is its own again after'
    + ' another inside it', async()=>{
    v8.setFlagsFromString('--expose-gc');
    const gc = vm.runInNewContext('gc');
    const run = await runOn(fakeOpfs().root);
    const store = createCacheTranslationStore(run, 'game', recordFrames);
    await store.put('outer', SMALL.slice());
    await store.put('inner', LARGE.slice());
    const readBy = (/** @type {object} */ machine)=>/** @type {any} */ (store).readCurrent('outer',
        (/** @type {Uint8Array} */ outer)=>[outer.length, /** @type {any} */ (store).readCurrent(
            'inner', (/** @type {Uint8Array} */ inner)=>inner.length), Object.keys(machine).length]);
    const weak = (()=>{
        const machine = { memory: 1 };
        assert.deepEqual(readBy(machine), [SMALL.length, LARGE.length, 1]);
        return new WeakRef(machine);
    })();
    for (let round = 0; round < 4 && weak.deref() !== undefined; round++)
    {
        await new Promise(resolve=>setTimeout(resolve, 5));
        gc();
    }
    assert.equal(weak.deref(), undefined, 'the machine of a process that is over');
    await store.close();
    run.close();
});

test('the store says whether its translators share: a key put again, a miss of a put on its way,'
    + ' keys missed then put and missed for good', async()=>{
    const run = await runOn(fakeOpfs().root);
    const store = createCacheTranslationStore(run, 'game', recordFrames);
    await store.put('twice', SMALL.slice());
    await store.put('twice', SMALL.slice());
    assert.equal(store.getNow('later'), null);
    await store.put('later', SMALL.slice());
    assert.equal(store.getNow('never'), null);
    const packed = await frame(LARGE);
    const coming = store.roomFor?.('coming', packed.length);
    assert.ok(coming);
    assert.equal(store.getNow('coming'), null, 'asked before the put was kept');
    coming.view.set(packed);
    assert.ok(coming.done(true));
    assert.deepEqual(store.getNow('coming'), LARGE);
    assert.deepEqual(store.stats().sharing, { putAgain: 1, missedInFlight: 1, missedThenPut: 2,
        missedNeverPut: 1, keys: 4, untraced: 0 });
    for (let i = 0; i < TRACED_KEYS; i++)
    {
        store.getNow(`past ${i}`);
    }
    const { keys, untraced, missedNeverPut } = store.stats().sharing ?? {};
    assert.deepEqual([keys, untraced, missedNeverPut], [TRACED_KEYS, 4, TRACED_KEYS - 3]);
    await store.close();
    run.close();
});

test('a record the cache has no room for is said once, counted each time, and the store goes on',
    async()=>{
        const run = await runOn(null);
        let full = true;
        const reader = { ...run.reader,
            reserve: (/** @type {Parameters<typeof run.reader.reserve>} */ ...args)=>(full
                ? null : run.reader.reserve(...args)) };
        /** @type {string[]} */
        const said = [];
        const store = await resolveTranslationStore('local', 'game', { ...run, reader }, framesOf,
            detail=>said.push(detail));
        assert.ok(store?.stats && store.getNow && store.close);
        await store.put('module/a', LARGE);
        await store.put('module/b', SMALL);
        assert.equal(store.stats().refused, 2);
        assert.equal(said.length, 1);
        assert.match(said[0], /did not write module\/a: no room for its \d+ bytes/);
        assert.equal(store.stats().keptElsewhere, 0);
        full = false;
        await store.put('module/a', LARGE);
        assert.deepEqual(store.getNow('module/a'), LARGE);
        await store.close();
        run.close();
    });

test('a record another writer has under way, or was given meanwhile, is no loss: counted apart, and'
    + ' there to read once kept', async()=>{
    const run = await runOn(null);
    /** Another put of the name taking it back from this one before it is committed. */
    let taken = false;
    const reader = { ...run.reader, commit: (/** @type {string} */ name)=>{
        if (!taken)
        {
            return run.reader.commit(name);
        }
        run.reader.abandon(name);
        return false;
    } };
    const store = await resolveTranslationStore('local', 'game', { ...run, reader }, framesOf,
        detail=>assert.fail(detail));
    assert.ok(store?.stats && store.getNow && store.roomFor && store.close);
    const room = store.roomFor('module/a', SMALL.length);
    assert.ok(room);
    await store.put('module/a', SMALL);
    assert.deepEqual([store.stats().refused, store.stats().keptElsewhere], [0, 1], 'under way');
    taken = true;
    room.done(true);
    await store.put('module/b', SMALL);
    assert.deepEqual([store.stats().refused, store.stats().keptElsewhere], [0, 3],
        'given to another');
    taken = false;
    await store.put('module/b', SMALL);
    assert.deepEqual(store.getNow('module/b'), SMALL);
    assert.equal(store.stats().puts, 1);
    await store.close();
    run.close();
});

test('opening and reporting count only live records without collecting their names', async()=>{
    const run = await runOn(null);
    const prefix = recordsPrefixOf('game');
    const reader = { ...run.reader, names: ()=>assert.fail('enumerated names') };
    const store = createCacheTranslationStore({ ...run, reader }, 'game', recordFrames);
    assert.equal(store.stats().opened.records, 0);
    assert.ok(run.reader.put(`${prefix}.seeded`, SMALL));
    assert.ok(run.reader.put(`${prefix}unrelated`, SMALL));
    assert.equal(store.getNow('later'), null);
    assert.equal(store.getNow('later'), null);
    assert.equal(store.stats().sharing?.missedNeverPut, 1);
    await store.put('later', SMALL);
    await store.put('later', SMALL);
    assert.equal(store.stats().records, 1);
    assert.equal(store.stats().sharing?.missedThenPut, 1);
    assert.equal(store.stats().sharing?.missedNeverPut, 0);
    store.forget('later');
    assert.equal(store.stats().records, 0);
    await store.close();
    run.close();
});

test('a run that translates, saves and ends leaves its records to the next run on the same store',
    async()=>{
        const opfs = fakeOpfs();
        const first = await runOn(opfs.root);
        const written = createCacheTranslationStore(first, 'game', recordFrames);
        for (let i = 0; i < 50; i++)
        {
            await written.put(`region-${i}`, Uint8Array.of(i, i + 1, i + 2));
        }
        await written.flush();
        await written.close();
        first.close();
        assert.ok(opfs.names(STORE_FOLDER).some(file=>file.startsWith('pack')));

        const second = await runOn(opfs.root);
        const read = createCacheTranslationStore(second, 'game', recordFrames);
        assert.equal(read.stats().opened.records, 50, 'the names the last run knew');
        for (let i = 0; i < 50; i++)
        {
            assert.deepEqual(read.getNow(`region-${i}`), Uint8Array.of(i, i + 1, i + 2));
        }
        assert.equal(read.stats().hits, 50);
        assert.equal(createCacheTranslationStore(second, 'other',
            recordFrames).getNow('region-1'), null,
        'another bundle\'s names are its own');
        await read.close();
        second.close();
    });

test('a store finishes reading shared input before its link can return the room', async()=>{
    const run = await runOn(null);
    const store = createCacheTranslationStore(run, 'game', recordFrames);
    const room = run.reader.hold('source', LARGE.length + 10);
    assert.ok(room);
    const lent = room.subarray(5, 5 + LARGE.length);
    try
    {
        lent.set(LARGE);
        const large = store.put('large', lent);
        lent.set(SMALL);
        const part = lent.subarray(0, SMALL.length);
        const small = store.put('small', part);
        const first = store.append('append', part);
        lent.fill(4);
        const second = store.append('append', part);
        lent.fill(5);
        await Promise.all([large, small, first, second]);
        assert.deepEqual(store.getNow('large'), LARGE);
        assert.deepEqual(store.getNow('small'), SMALL);
        assert.deepEqual(readWhole(store, 'append').bytes, Uint8Array.of(1, 2, 3, 4, 4, 4));
    }
    finally
    {
        run.reader.abandon('source');
        await store.close();
        run.close();
    }
});

test('an addition refused for room in a call is made once the call is over, in its order, and the'
    + ' store goes on; one never had room for is said', async t=>{
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const run = await runOn(null);
    /** @type {string[]} */
    const said = [];
    let short = false;
    const { reader } = run;
    const [read, reserve] = [reader.with, reader.reserve];
    reader.with = /** @type {any} */ ((/** @type {any[]} */ ...asked)=>{
        if (short && asked[2]?.wait)
        {
            throw new NoRoom(asked[0], 1539661, 'nothing');
        }
        return /** @type {any} */ (read)(...asked);
    });
    reader.reserve = /** @type {any} */ ((/** @type {any[]} */ ...asked)=>(short ? null
        : /** @type {any} */ (reserve)(...asked)));
    const store = createCacheTranslationStore(run, 'game', recordFrames, line=>said.push(line));
    const all = [];
    for (let i = 0; i < 40; i++)
    {
        // As calls of the program come and go, some with room and some with none.
        short = i % 5 > 1;
        await store.append('index', new Uint8Array(10).fill(i));
        all.push(...new Array(10).fill(i));
        short = false;
        i % 9 === 0 && t.mock.timers.tick(1000);
    }
    t.mock.timers.tick(1000);
    assert.equal(store.stats().brokenBy, null);
    assert.deepEqual([...readWhole(store, 'index').bytes], all);
    assert.deepEqual(said, []);
    short = true;
    await store.append('index', new Uint8Array(10));
    for (let i = 0; i < 8; i++)
    {
        assert.deepEqual(said, []);
        t.mock.timers.tick(1000);
    }
    assert.match(said.join(), /did not write index: no room for its 10 bytes/);
    short = false;
    await store.put('other', SMALL);
    assert.deepEqual(store.getNow('other'), SMALL);
    await store.close();
    run.close();
});

test('a failed inflate on append gives the reservation back before starting a new record',
    async()=>{
        const run = await runOn(null);
        const store = createCacheTranslationStore(run, 'game', recordFrames);
        const name = `${recordsPrefixOf('game')}${fileNameOf('cut')}`;
        assert.ok(run.reader.put(name, Uint8Array.of(2, 64, 0, 0, 0, 1)));
        // Laid together once every piece's place is taken, the record's own bytes are asked for.
        for (let i = 0; i <= recordFrames.pieceKeys('cut').length; i++)
        {
            await store.append('cut', new Uint8Array(10).fill(i));
        }
        assert.equal(store.stats().brokenBy, null);
        const parts = (/** @type {number} */ count)=>Uint8Array.from({ length: 10 * count },
            (_, i)=>Math.floor(i / 10));
        assert.deepEqual(store.getNow('cut'), parts(16));
        assert.deepEqual(readWhole(store, 'cut'), { bytes: parts(17), pieces: 1 });
        await store.close();
        run.close();
    });

/** A record and its pieces as whoever reads it lays them together.
 * @param {ReturnType<typeof createCacheTranslationStore>} store @param {string} key */
function readWhole(store, key){
    const parts = [key, ...recordFrames.pieceKeys(key)].map(name=>store.getNow(name) ?? null);
    return { bytes: Uint8Array.from(parts.flatMap(part=>[...part ?? []])),
        pieces: parts.slice(1).filter(part=>part !== null).length };
}
/** What the keeper gave the disk. @param {Awaited<ReturnType<typeof runOn>>} run */
const writtenBytes = run=>/** @type {any} */ (run.figures()).writtenBytes;

test('a record grows by its additions, read whole with its pieces', async()=>{
    const run = await runOn(null);
    const store = createCacheTranslationStore(run, 'game', recordFrames);
    await store.append('blocks', Uint8Array.of(1, 2));
    await store.append('blocks', Uint8Array.of(3));
    assert.deepEqual(readWhole(store, 'blocks').bytes, Uint8Array.of(1, 2, 3));
    // A record first put whole (compressed) and then added to.
    await store.put('map', LARGE.slice());
    await store.append('map', Uint8Array.of(9));
    assert.deepEqual(readWhole(store, 'map').bytes, Uint8Array.from([...LARGE, 9]));
    assert.deepEqual(store.getNow('map'), LARGE, 'the record itself is as it was');
    run.close();
});

test('an addition writes itself and not the record, and few pieces are ever there', async()=>{
    const run = await runOn(createMemoryDirectory());
    const store = createCacheTranslationStore(run, 'game', recordFrames);
    const record = new Uint8Array(1 << 20).map((_, i)=>i * 31);
    await store.append('blocks', record);
    run.save();
    const before = writtenBytes(run);
    assert.ok(before >= record.length, 'the record is on the disk');
    const part = 240;
    for (let i = 0; i < 200; i++)
    {
        await store.append('blocks', new Uint8Array(part).fill(i));
        run.save();
        assert.ok(readWhole(store, 'blocks').pieces <= 16);
    }
    const written = writtenBytes(run) - before;
    // Each of them once, and with the others each time the places are all taken.
    assert.ok(written < 10 * 200 * part, `${written} bytes for ${200 * part} added`);
    const { bytes } = readWhole(store, 'blocks');
    assert.equal(bytes.length, record.length + 200 * part);
    assert.deepEqual(bytes.subarray(0, record.length), record);
    await store.close();
    run.close();
});

test('additions of any length and number read as if each was laid behind the last, a run cut off'
    + ' at any of them too', async()=>{
    for (const seed of [1, 2, 3, 4])
    {
        let state = seed;
        const next = (/** @type {number} */ below)=>{
            state = Math.imul(state, 0x5bd1e995) + 0x3039 >>> 0;
            return (state >>> 8) % below;
        };
        const folder = createMemoryDirectory();
        /** @type {number[]} */
        let plain = [];
        for (let start = 0; start < 5; start++)
        {
            const run = await runOn(folder);
            const store = createCacheTranslationStore(run, 'game', recordFrames);
            assert.deepEqual(readWhole(store, 'blocks').bytes, Uint8Array.from(plain),
                `seed ${seed}, start ${start}`);
            for (let k = next(60); k > 0; k--)
            {
                const part = Uint8Array.from({ length: next(5) === 0 ? 0 : next(400) },
                    ()=>next(256));
                await store.append('blocks', part);
                plain = plain.concat([...part]);
                if (next(8) === 0)
                {
                    assert.deepEqual(readWhole(store, 'blocks').bytes, Uint8Array.from(plain));
                }
            }
            // Written out, and nothing closed: the page has gone.
            run.save();
            start % 2 === 0 && await store.close();
            run.close();
        }
    }
});

test('a record whose frame does not read is a miss, counted and let go of', async()=>{
    const run = await runOn(null);
    /** @type {string[]} */
    const said = [];
    const store = createCacheTranslationStore(run, 'game', recordFrames, one=>said.push(one));
    const name = `${recordsPrefixOf('game')}${fileNameOf('bad')}`;
    assert.ok(run.reader.put(name, Uint8Array.of(7, 1, 2)), 'a frame of no kind');
    assert.equal(store.getNow('bad'), null);
    assert.equal(store.stats().unreadable, 1);
    assert.deepEqual(said, ['the stored translation bad does not read, it is made again']);
    assert.equal(run.reader.look(name), null, 'let go of, made again');
    run.close();
});

test('a store whose put fails answers nothing from then on, and says why', async()=>{
    const run = await runOn(null);
    const reader = Object.create(run.reader);
    // A record is written into a body the cache reserves for it.
    reader.reserve = ()=>{
        throw new RangeError('a body past the budget');
    };
    const store = createCacheTranslationStore({ ...run, reader }, 'game', recordFrames);
    await store.put('a', SMALL.slice());
    const stats = store.stats();
    assert.equal(stats.broken, true);
    assert.match(String(stats.brokenBy), /a put: a body past the budget/);
    assert.equal(store.getNow('a'), null);
    run.close();
});

test('forget lets a record go; touch reads nothing', async()=>{
    const run = await runOn(null);
    const store = createCacheTranslationStore(run, 'game', recordFrames);
    await store.put('a', SMALL.slice());
    store.touch('a');
    assert.equal(store.stats().hits, 0, 'touch is no lookup');
    store.forget('a');
    assert.equal(store.getNow('a'), null);
    assert.equal(store.stats().records, 0);
    run.close();
});

test('seed export keeps name order when selection reorders and repeats records', async()=>{
    const run = await runOn(null);
    const store = createCacheTranslationStore(run, 'game', recordFrames);
    const prefix = recordsPrefixOf('game');
    assert.ok(run.reader.put(prefix + '.seeded', SMALL));
    assert.ok(run.reader.put(prefix + 'other.cork', await frame(SMALL)));
    await store.put('a', SMALL);
    await store.put('b', LARGE);
    const all = await store.exportSeed();
    const selected = await store.exportSeed({
        select: records=>[...records.reverse(), ...records] });
    assert.deepEqual(selected, all);
    assert.deepEqual(unpackSeed(all)?.map(([name])=>name),
        [fileNameOf('a'), fileNameOf('b')].sort());
    assert.deepEqual(unpackSeed(await store.exportSeed({ select: ()=>[] })), []);
    await store.close();
    run.close();
});

test('a seed is taken in once before the lookups waiting for it, and exported again', async()=>{
    const run = await runOn(fakeOpfs().root);
    const store = createCacheTranslationStore(run, 'game', recordFrames);
    const seed = packSeed([[fileNameOf('a'), await frame(LARGE.slice())],
        [fileNameOf('b'), await frame(SMALL.slice())]]);
    const taking = store.seed(Promise.resolve(seed), 'sha-1');
    assert.equal(store.getNow('a'), undefined, 'not yet: the translator asks `get`');
    assert.deepEqual(await store.get('a'), LARGE);
    assert.deepEqual(await taking, { taken: true, added: 2, present: 0 });
    assert.equal(await store.seededWith(), 'sha-1');
    assert.deepEqual(await store.seed(seed), { taken: true, added: 0, present: 2 });
    assert.deepEqual(await store.seed(Uint8Array.of(1, 2)), { taken: false, added: 0, present: 0 });
    const exported = unpackSeed(await store.exportSeed());
    assert.deepEqual(exported?.map(([recordName])=>recordName).sort(),
        [fileNameOf('a'), fileNameOf('b')].sort());
    const chosen = unpackSeed(await store.exportSeed({
        select: records=>records.filter(([, record])=>record.length === SMALL.length) }));
    assert.deepEqual(chosen?.map(([recordName])=>recordName), [fileNameOf('b')]);
    run.close();
});

test('the records a seed is exported from are the run\'s cache\'s names under the store, put by'
    + ' whichever opening of it, with no list of its own', async()=>{
    const run = await runOn(fakeOpfs().root);
    const one = createCacheTranslationStore(run, 'game', recordFrames);
    const other = createCacheTranslationStore(run, 'game', recordFrames);
    await one.put('a', SMALL.slice());
    await other.put('b', LARGE.slice());
    for (const store of [one, other])
    {
        const exported = unpackSeed(await store.exportSeed());
        assert.deepEqual(exported?.map(([recordName])=>recordName),
            [fileNameOf('a'), fileNameOf('b')].sort());
        assert.equal(store.stats().records, 2);
    }
    assert.deepEqual(run.reader.names(recordsPrefixOf('game')).sort(),
        [fileNameOf('a'), fileNameOf('b')].sort().map(name=>`${recordsPrefixOf('game')}${name}`),
        'no body beside the records');
    await one.close();
    await other.close();
    run.close();
});

test('clearing a bundle\'s translations lets them go as the next run opens the store', async()=>{
    const opfs = fakeOpfs();
    const first = await runOn(opfs.root);
    const store = createCacheTranslationStore(first, 'game', recordFrames);
    await store.put('a', SMALL.slice());
    await store.close();
    first.close();
    assert.equal(await clearTranslations('game', opfs.root), 1);
    const second = await runOn(opfs.root);
    assert.equal(createCacheTranslationStore(second, 'game', recordFrames).getNow('a'), null);
    second.close();
});

test('a run by the Rust alone keeps no translations, and lets go of the bundle\'s kept before it',
    async()=>{
        assert.deepEqual([undefined, {}, { emitRust: true }].map(storeSpecOf),
            ['local', 'local', 'local']);
        assert.equal(storeSpecOf({ emitRust: 'alone' }), null);
        assert.equal(storeSpecOf({ emitRust: 'alone', store: 'local' }), 'local');
        const opfs = fakeOpfs();
        const first = await runOn(opfs.root);
        for (const name of ['game', 'other'])
        {
            const store = createCacheTranslationStore(first, name, recordFrames);
            await store.put('a', SMALL.slice());
            await store.close();
        }
        first.close();
        const alone = await openRunCache({ budget: 16 << 20, store: opfs.root,
            forget: [recordsPrefixOf('game')], onLoss: detail=>assert.fail(detail) });
        alone.close();
        // Gone from the disk too, not from that run alone.
        const next = await runOn(opfs.root);
        assert.equal(createCacheTranslationStore(next, 'game', recordFrames).getNow('a'), null);
        assert.deepEqual(createCacheTranslationStore(next, 'other', recordFrames).getNow('a'),
            SMALL);
        next.close();
    });

test('a store over a directory of its own keeps its records for the next one there', async()=>{
    const directory = createMemoryDirectory();
    const first = await createDirectoryTranslationStore(directory, 'game', recordFrames);
    await first.put('a', SMALL.slice());
    await first.close();
    const second = await createDirectoryTranslationStore(directory, 'game', recordFrames);
    assert.deepEqual(second.getNow('a'), SMALL);
    await assert.rejects(createDirectoryTranslationStore(directory, 'game', recordFrames), /in use/,
        'a directory another keeper holds is refused');
    await second.close();
});

test('the run\'s store is its cache\'s, one of the caller\'s, or none', async()=>{
    const run = await runOn(null);
    assert.equal(await resolveTranslationStore('local', 'game', null, framesOf), null,
        'no cache, no store');
    assert.equal(await resolveTranslationStore('local', 'game', run, async()=>null), null,
        'no engine of this core\'s, no store');
    assert.ok(await resolveTranslationStore('local', 'game', run, framesOf));
    const mine = { get: async()=>null, put: async()=>{} };
    assert.equal(await resolveTranslationStore(mine, 'game', run, framesOf), mine);
    assert.equal(await resolveTranslationStore(null, 'game', run, framesOf), null);
    run.close();
});

test('a record framed by the worker that made it is the body the store would have laid, and the'
    + ' store compresses nothing', async()=>{
    const run = await runOn(null);
    let framings = 0;
    const counting = { ...recordFrames, framing: (/** @type {Uint8Array} */ bytes)=>{
        framings++;
        return recordFrames.framing(bytes);
    } };
    const store = createCacheTranslationStore(run, 'game', counting);
    const body = (/** @type {string} */ key)=>run.reader.with(
        recordsPrefixOf('game') + fileNameOf(key), bytes=>bytes.slice());
    for (const [i, record] of [SMALL, LARGE].entries())
    {
        await store.put(`own/${i}`, record);
        assert.equal(framings, i + 1);
        const framed = frame(record);
        await store.put(`made/${i}`, record, { framed });
        assert.equal(framings, i + 1, 'compressed again');
        assert.deepEqual(body(`made/${i}`), body(`own/${i}`));
        // Lent until the put settles, the store's own after.
        framed.fill(0xff);
        assert.deepEqual(store.getNow(`made/${i}`), record);
    }
    await store.close();
    run.close();
});

test('a record put is framed into the body the cache reserves for it, no array of its own',
    async()=>{
        const run = await runOn(null);
        const store = createCacheTranslationStore(run, 'game', recordFrames);
        const record = new Uint8Array(200000).map((_, i)=>(i * 7) % 251 & (i >> 9));
        /** @type {number[]} */
        const made = [];
        const saved = globalThis.Uint8Array;
        globalThis.Uint8Array = /** @type {any} */ (new Proxy(saved, { construct(target, args){
            const array = Reflect.construct(target, args);
            // Memory of its own made, not a view of the cache's.
            if (typeof args[0] === 'number' && array.byteLength >= 1024)
            {
                made.push(array.byteLength);
            }
            return array;
        } }));
        try
        {
            await store.put('big', record);
        }
        finally
        {
            globalThis.Uint8Array = saved;
        }
        assert.deepEqual(made, [], 'no array of the framed record\'s size');
        assert.deepEqual(store.getNow('big'), record);
        run.close();
    });

test('a record read in place is handed its body\'s bytes, never copied out; one compressed is '
    + 'inflated', async()=>{
    const run = await runOn(null);
    const store = createCacheTranslationStore(run, 'game', recordFrames);
    // Bytes deflate does not shrink: kept as they are.
    let seed = 1;
    const record = new Uint8Array(4096).map(()=>(seed = seed * 1103515245 + 12345 >>> 0) >>> 24);
    await store.put('plain', record);
    await store.put('compressed', LARGE.slice());
    const read = (/** @type {string} */ key)=>store.withRecord(key, bytes=>({
        same: bytes.every((byte, i)=>byte === (key === 'plain' ? record : LARGE)[i]),
        length: bytes.length, inPlace: bytes.buffer instanceof SharedArrayBuffer }));
    assert.deepEqual(read('plain'), { same: true, length: record.length, inPlace: true });
    assert.deepEqual(read('compressed'), { same: true, length: LARGE.length, inPlace: true });
    assert.equal(store.withRecord('none', ()=>assert.fail('no record')), null);
    assert.equal(store.stats().hits, 2);
    run.close();
});

test('a record laid where the cache gives room is inflated straight into it, no array of its '
    + 'own; one whose frame does not read is let go of, the room with it', async()=>{
    const run = await runOn(null);
    const store = createCacheTranslationStore(run, 'game', recordFrames);
    const space = cacheSpace(run.reader, 'laid');
    const record = new Uint8Array(200000).map((_, i)=>(i * 7) % 251 & (i >> 9));
    await store.put('big', record);
    /** @type {number[]} */
    const made = [];
    const saved = globalThis.Uint8Array;
    globalThis.Uint8Array = /** @type {any} */ (new Proxy(saved, { construct(target, args){
        const array = Reflect.construct(target, args);
        if (typeof args[0] === 'number' && array.byteLength >= 1024)
        {
            made.push(array.byteLength);
        }
        return array;
    } }));
    let laid;
    try
    {
        laid = store.layRecord('big', (length, write)=>space.fill?.('big', length, write)
            === true);
    }
    finally
    {
        globalThis.Uint8Array = saved;
    }
    assert.equal(laid, true);
    assert.deepEqual(made, [], 'no array of the record\'s size');
    assert.equal(space.with('big', body=>body.every((byte, i)=>byte === record[i])
        && body.length === record.length), true);
    assert.equal(store.layRecord('none', ()=>assert.fail('no record')), null);
    // A compressed frame cut short: its length says 64, its deflate ends early.
    const name = `${recordsPrefixOf('game')}${fileNameOf('bad')}`;
    assert.ok(run.reader.put(name, Uint8Array.of(2, 64, 0, 0, 0, 0x01)));
    assert.equal(store.layRecord('bad', (length, write)=>space.fill?.('bad', length, write)
        === true), null, 'no record');
    assert.equal(store.stats().unreadable, 1);
    assert.equal(run.reader.look(name), null, 'let go of, made again');
    assert.equal(space.look('bad'), null, 'its room let go of, nothing laid');
    run.close();
});

test('a mutable record borrows its plain body or its inflation room', async t=>{
    const run = await runOn(fakeOpfs().root);
    t.after(()=>run.close());
    const store = createCacheTranslationStore(run, 'game', recordFrames);
    assert.equal(store.readCurrent('before', ()=>assert.fail()), null);
    await store.put('region', SMALL.slice());
    const score = store.readCurrent('region', (bytes, lent)=>{
        assert.equal(lent, true);
        assert.ok(bytes.buffer instanceof SharedArrayBuffer);
        return bytes[0] + bytes[1] + bytes[2];
    });
    assert.equal(score, 6);
    await store.put('region', LARGE.slice());
    assert.equal(store.readCurrent('region', (bytes, lent)=>{
        assert.equal(lent, true);
        assert.deepEqual(bytes, LARGE);
        return bytes.length;
    }), LARGE.length);
});

test('module reads and borrowed writes make no private record buffers', async t=>{
    const run = await runOn(null);
    t.after(()=>run.close());
    const store = createCacheTranslationStore(run, 'probe', recordFrames);
    t.after(()=>store.close());
    const length = 256 << 10;
    const source = run.reader.hold('input', length);
    assert.ok(source);
    source.fill(17);
    await store.put('module', Uint8Array.from(source));
    const packed = store.stats().bytes;
    assert.ok(packed < length);
    const saved = globalThis.Uint8Array;
    const slice = saved.prototype.slice;
    const made = /** @type {number[]} */ ([]);
    let snapshots = 0;
    let copies = 0;
    let borrowed = 0;
    globalThis.Uint8Array = /** @type {any} */ (new Proxy(saved, { construct(target, args){
        const array = Reflect.construct(target, args);
        if (typeof args[0] === 'number' && array.length >= length)
        {
            made.push(array.length);
        }
        return array;
    } }));
    /** @param {number} [from] @param {number} [end] */
    saved.prototype.slice = function(from, end){
        const copy = slice.call(this, from, end);
        if (this.buffer === source.buffer)
        {
            snapshots += copy.length;
            copies++;
        }
        return copy;
    };
    try
    {
        for (let i = 0; i < 4; i++)
        {
            assert.equal(store.withRecord('module', bytes=>{
                borrowed += bytes.buffer instanceof SharedArrayBuffer ? bytes.length : 0;
                return bytes.length;
            }), length);
            await store.put('shared', source);
        }
    }
    finally
    {
        globalThis.Uint8Array = saved;
        saved.prototype.slice = slice;
        run.reader.abandon('input');
    }
    t.diagnostic(`4 reads, 4 puts of ${length}, packed ${packed}, private buffers ${made.length}`
        + ` / ${made.reduce((a, b)=>a + b, 0)} bytes, snapshots ${copies} / ${snapshots}, lent ${borrowed}`);
    assert.deepEqual(made, []);
    assert.equal(snapshots, 0);
    assert.equal(borrowed, length * 4);
});

test('borrowed reads match owned decoding across random private and shared puts', async t=>{
    const run = await runOn(null);
    const store = createCacheTranslationStore(run, 'gate', recordFrames);
    const source = run.reader.hold('source', 1 << 18);
    assert.ok(source);
    t.after(async()=>{
        run.reader.abandon('source');
        await store.close();
        run.close();
    });
    let seed = 123;
    const next = ()=>(seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    for (const size of [0, 1, 1023, 1024, 1025, 65536, 200000])
    {
        for (const mask of [7, 255])
        {
            const input = Uint8Array.from({ length: size }, ()=>(next() >>> 24) & mask);
            const expected = unframe(await frame(input));
            assert.ok(expected);
            const part = source.subarray(5, 5 + size);
            part.set(input);
            for (const record of [input, part])
            {
                const putting = store.put('key', record);
                part.fill(0);
                await putting;
                const current = store.readCurrent('key', (bytes, lent)=>({
                    bytes: bytes.slice(), lent,
                }));
                assert.deepEqual(current, { bytes: expected, lent: true });
                assert.deepEqual(await store.withRecord('key', bytes=>bytes.slice()), expected);
                assert.deepEqual(store.getNow('key'), expected);
                part.set(input);
            }
        }
    }
});

test('overlapping compilations keep separate rooms and release them even on rejection', async t=>{
    const run = await runOn(null);
    const store = createCacheTranslationStore(run, 'overlap', recordFrames);
    t.after(async()=>{
        await store.close();
        run.close();
    });
    await store.put('one', LARGE.slice());
    await store.put('two', new Uint8Array(LARGE.length).fill(42));
    const before = run.reader.figures().abandoned;
    const reading = store.withRecord('one', async bytes=>{
        await Promise.resolve();
        assert.deepEqual(bytes, LARGE);
        throw new Error('compiler refused');
    });
    assert.equal(store.withRecord('two', bytes=>bytes[0]), 42);
    assert.equal(run.reader.figures().abandoned, before + 1);
    assert.ok(reading instanceof Promise);
    await assert.rejects(reading, /compiler refused/);
    assert.equal(run.reader.figures().abandoned, before + 2);
    assert.equal(store.stats().broken, false);
});

test('a record read inside another\'s read leaves each its own reader', async t=>{
    const run = await runOn(null);
    const store = createCacheTranslationStore(run, 'nested', recordFrames);
    t.after(async()=>{
        await store.close();
        run.close();
    });
    await store.put('small', SMALL.slice());
    await store.put('large', LARGE.slice());
    const inner = ()=>store.withRecord('small', bytes=>`inner ${bytes.length}`);
    const outer = (/** @type {string} */ key)=>store.withRecord(key, bytes=>[inner(),
        store.withRecord('none', ()=>assert.fail('no such record')), `outer ${bytes.length}`]);
    assert.deepEqual(outer('large'), ['inner 3', null, 'outer 8000']);
    assert.deepEqual(outer('small'), ['inner 3', null, 'outer 3']);
    assert.equal(inner(), 'inner 3');
});

test('no inflation room is a temporary miss and leaves the compressed record intact', async t=>{
    const run = await runOn(null);
    const store = createCacheTranslationStore(run, 'pressure', recordFrames);
    t.after(async()=>{
        await store.close();
        run.close();
    });
    const large = new Uint8Array(20 << 20);
    await store.put('key', large);
    assert.equal(store.withRecord('key', ()=>assert.fail('read without room')), null);
    assert.equal(store.stats().misses, 1);
    assert.equal(store.stats().unreadable, 0);
    assert.equal(store.stats().broken, false);
    assert.equal(store.stats().records, 1);
    await store.put('small', SMALL);
    assert.equal(store.withRecord('small', bytes=>bytes[0]), 1);
});

test('a record keeps the name it has on disk from earlier runs', ()=>{
    assert.deepEqual(['', 'cork/1/b/401000/x-s', 'cork/1/b/0/blocks'].map(fileNameOf),
        ['811c9dc501000193.cork', '3dc2a03022c75a2e.cork', '4aaf5f695e186f7f.cork']);
});

test('a record\'s name is made once for as long as it is asked for, and is its own key\'s', ()=>{
    const nameOf = namesUnder('records/game/');
    const keys = Array.from({ length: 5000 }, (_, i)=>`cork/1st/layout/game/${(0x401000 + i * 16)
        .toString(16)}/${i % 3 === 0 ? 'x' : i % 8}-f`);
    // Past what is kept, each still answers its own.
    for (const round of [0, 1])
    {
        keys.forEach((key, i)=>assert.equal(nameOf(key), `records/game/${fileNameOf(key)}`,
            `${round}: ${i}`));
    }
    assert.equal(nameOf(''), `records/game/${fileNameOf('')}`);
});
