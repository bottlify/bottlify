/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the store across a link: a store asked directly and the same
 * store asked from a process across a link, every value crossing through the
 * link's codec, given the same seeded programs of puts and lookups, answer
 * every lookup alike -- the bytes of a record, or that there is none.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeValue, encodeValue } from '@bottlify/cellar/advanced';
import {
    createCacheTranslationStore, createMemoryDirectory, recordsIn,
} from './translation-store.js';
import { openRunCache } from '../../../process/run-cache.js';
import { createDirectoryTranslationStore } from '../../../process/directory-translation-store.js';
import { remoteStore, storeHandlers, withHeldModules } from './store-link.js';
import { answerStoreAsks, storeClient } from './store-relay.js';
import { createLinkMemory, createMemory, linkBytes, openAccount, openLink }
    from '@bottlify/cellar';
import { CACHE_CALLS } from '../../../process/run-cache.js';
import { linkSide } from '../../../system/run-link.js';

/** The run's memory a process's link to the run lies in. */
const placing = await createMemory({ memory: { hot: 64 << 20 } });
import { sharedModulesOf } from '@bottlify/cork';
import { SETTINGS } from '../../../../../cork/src/runtime/settings.js';
import { machine, piece, translateUntil } from '../../../../../cork/src/testing/seeded-pieces.js';
import { placeTestWorkspace } from '../../../../../cork/src/testing/workspace.fixture.js';
import { testAccount } from '../testing.fixture.js';
import { TRANSLATION_WEIGHT, runSharedCharge } from './shared-charge.js';
import * as recordFrames from '../../../../../cork/src/runtime/record-frame.js';

/** @param {any} value */
const across = value=>decodeValue(encodeValue(value));

/** A small generator, so a failing seed runs again the same. @param {number} seed */
function random(seed){
    let state = seed >>> 0 || 1;
    return (/** @type {number} */ below)=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % below;
    };
}

/** A store opened on a directory of its own. */
async function opened(){
    const store = await createDirectoryTranslationStore(createMemoryDirectory(), 'gate',
        recordFrames);
    await store.prepare();
    return store;
}

/**
 * The store as a process across a link has it: what it asks crosses the
 * codec both ways, and what it puts is answered later, as a call is.
 *
 * @param {any} store
 * @param {(message: any) => void} [post]  how its compiled modules go to the store's thread
 */
function overLink(store, post = undefined){
    const { store: handlers } = storeHandlers(store);
    /** @type {Promise<any>[]} */
    const calls = [];
    const remote = remoteStore({
        ask: (method, args)=>{
            const answer = /** @type {any} */ (handlers)[method](...across(args));
            assert.ok(!(answer instanceof Promise), `${method} answered at once`);
            return across(answer);
        },
        call: (method, args)=>{
            const pending = Promise.resolve(/** @type {any} */ (handlers)[method](...across(args)))
                .then(across);
            calls.push(pending);
            return pending;
        },
        tell: (method, args)=>{
            calls.push(Promise.resolve(/** @type {any} */ (handlers)[method](...across(args))));
        },
        ...post ? { post } : {},
    });
    return { remote, settled: ()=>Promise.all(calls) };
}

/** @param {Uint8Array | null | undefined} bytes */
const shown = bytes=>(bytes === null || bytes === undefined ? String(bytes)
    : Array.from(bytes).join(','));

test('a link transfers decoded records but only lends shared writes to immediate consumers',
    async()=>{
        const run = await openRunCache({ budget: 16 << 20 });
        const room = run.reader.hold('source', 2048);
        assert.ok(room);
        const cache = createCacheTranslationStore(run, 'test', recordFrames);
        const received = /** @type {Uint8Array[]} */ ([]);
        /** @param {string} key @param {Uint8Array} bytes */
        const keep = async(key, bytes)=>{
            await Promise.resolve();
            received.push(bytes);
        };
        // A wrapper can replace either write and still have the cache's other methods.
        const retaining = { ...cache, put: keep, append: keep };
        try
        {
            for (const store of [cache, retaining])
            {
                const direct = storeHandlers(store).store;
                const relay = answerStoreAsks({ store, failed: detail=>assert.fail(detail) });
                for (const side of [direct, relay.handlers])
                {
                    const part = room.subarray(11, 14);
                    part.set([1, 2, 3]);
                    const put = side.put('record', part);
                    part.fill(4);
                    const append = side.append('parts', part);
                    part.fill(5);
                    await Promise.all([put, append]);
                    if (store === cache)
                    {
                        assert.deepEqual(cache.getNow('record'), Uint8Array.of(1, 2, 3));
                        assert.deepEqual(cache.getNow('parts'), Uint8Array.of(4, 4, 4));
                        cache.forget('parts');
                    }
                    else
                    {
                        assert.deepEqual(received.splice(0), [Uint8Array.of(1, 2, 3),
                            Uint8Array.of(4, 4, 4)]);
                        const own = Uint8Array.of(9);
                        await side.put('own', own);
                        assert.equal(received.shift(), own);
                    }
                }
            }
        }
        finally
        {
            run.reader.abandon('source');
            await cache.close();
            run.close();
        }
    });

test('a relay writes in the outgoing stash before the incoming link can close', async()=>{
    const memory = createLinkMemory();
    const cache = await opened();
    const system = openLink(memory.a, storeHandlers(cache));
    const process = openLink(memory.b, {});
    const run = await openRunCache({ budget: 16 << 20 });
    const room = run.reader.hold('source', 2048);
    assert.ok(room);
    try
    {
        const remote = remoteStore({ ask: ()=>assert.fail(), call: async()=>assert.fail(),
            tell: ()=>assert.fail('staged a private record'), rooms: process });
        const relay = answerStoreAsks({ store: remote, failed: detail=>assert.fail(detail) });
        const sent = room.subarray(17, 2001);
        sent.fill(13);
        const put = relay.handlers.put('record', sent);
        sent.fill(14);
        const append = relay.handlers.append('parts', sent);
        sent.fill(15);
        run.reader.abandon('source');
        await Promise.all([put, append]);
        assert.equal(process.figures().lentBytes, 2 * sent.length);
        system.pump();
        await cache.flush();
        assert.deepEqual(cache.getNow('record'), new Uint8Array(sent.length).fill(13));
        assert.deepEqual(cache.getNow('parts'), new Uint8Array(sent.length).fill(14));
    }
    finally
    {
        process.close();
        system.close();
        await cache.close();
        run.close();
    }
});

test('a relay returns unsent rooms, reports failures and refuses a full stash',
    async()=>{
        const run = await openRunCache({ budget: 16 << 20 });
        const source = run.reader.hold('source', 2048);
        const outgoing = run.reader.hold('outgoing', 2048);
        assert.ok(source && outgoing);
        const failures = /** @type {string[]} */ ([]);
        const queued = /** @type {Uint8Array[]} */ ([]);
        let givenBack = 0;
        try
        {
            const remote = remoteStore({ ask: ()=>assert.fail(), call: async()=>assert.fail(),
                tell: (method, args)=>queued.push(args[1]),
                rooms: { buffer: ()=>givenBack ? null : outgoing,
                    giveBack: room=>{
                        assert.equal(room, outgoing);
                        givenBack++;
                        return true;
                    },
                    tell: ()=>{
                        throw new Error('send cancelled');
                    } } }, undefined, null, detail=>failures.push(detail));
            const relay = answerStoreAsks({ store: remote, failed: detail=>failures.push(detail) });
            await relay.handlers.put('lost', source);
            assert.equal(givenBack, 1);
            assert.deepEqual(failures,
                ['the translation store did not write lost: send cancelled']);
            source.fill(17);
            await relay.handlers.append('later', source);
            source.fill(20);
            assert.deepEqual(queued, []);
            assert.equal(failures.length, 2);
            assert.match(failures[1], /refused append later: .*stash/);
            assert.equal(remote.stats?.().refused, 1);
            const oversized = remoteStore({ ask: ()=>assert.fail(), call: async()=>assert.fail(),
                tell: ()=>assert.fail(), rooms: {
                    buffer: ()=>{ throw new RangeError('oversized'); },
                    giveBack: ()=>assert.fail(), tell: ()=>assert.fail(),
                } }, undefined, null, detail=>failures.push(detail));
            await oversized.put('large', source);
            assert.equal(oversized.stats?.().refused, 1);
            assert.match(failures[2], /refused put large: oversized/);
        }
        finally
        {
            run.reader.abandon('outgoing');
            run.reader.abandon('source');
            run.close();
        }
    });

for (const seed of [1, 2, 3, 4, 5, 6])
{
    test(`a store across a link answers as the store itself (seed ${seed})`, async()=>{
        const next = random(seed);
        const direct = await opened();
        const { remote, settled } = overLink(await opened());
        const keys = Array.from({ length: 12 }, (_, i)=>`region-${seed}-${i}`);
        for (let step = 0; step < 200; step++)
        {
            const key = keys[next(keys.length)];
            const op = next(4);
            if (op === 0)
            {
                const bytes = Uint8Array.from({ length: 1 + next(64) }, ()=>next(256));
                await direct.put(key, bytes);
                await remote.put(key, bytes);
                await settled();
            }
            else if (op === 1)
            {
                assert.equal(shown(remote.getNow?.(key)), shown(direct.getNow(key)),
                    `step ${step}: getNow ${key}`);
            }
            else if (op === 2)
            {
                const asked = Array.from({ length: next(5) }, ()=>keys[next(keys.length)]);
                assert.deepEqual(remote.getManyNow(asked)?.map(shown),
                    asked.map(one=>shown(direct.getNow(one))), `step ${step}: getManyNow`);
            }
            else
            {
                assert.equal(shown(await remote.get(key)), shown(await direct.get(key)),
                    `step ${step}: get ${key}`);
            }
        }
    });
}

for (const seed of [7, 8, 9])
{
    test(`a store whose records the process reads in place answers as the store itself, and `
        + `a lookup crosses nothing (seed ${seed})`, async()=>{
        const next = random(seed);
        const direct = await opened();
        const run = await openRunCache({});
        try
        {
            const kept = createCacheTranslationStore(run, 'gate', recordFrames);
            const { store: handlers } = storeHandlers(kept);
            /** @type {string[]} */
            const crossed = [];
            /** @type {Promise<any>[]} */
            const calls = [];
            const remote = remoteStore({
                ask: method=>{
                    crossed.push(method);
                    return undefined;
                },
                call: (method, args)=>{
                    crossed.push(method);
                    const pending = Promise.resolve(/** @type {any} */ (handlers)[method](
                        ...across(args)));
                    calls.push(pending);
                    return pending;
                },
                tell: (method, args)=>{
                    crossed.push(method);
                    calls.push(Promise.resolve(/** @type {any} */ (handlers)[method](
                        ...across(args))));
                },
            }, undefined, recordsIn(run.reader, kept.records, recordFrames));
            const keys = Array.from({ length: 12 }, (_, i)=>`region-${seed}-${i}`);
            for (let step = 0; step < 200; step++)
            {
                const key = keys[next(keys.length)];
                const op = next(4);
                if (op === 0)
                {
                    // Plain records and ones long enough to be kept compressed.
                    const length = next(2) === 0 ? 1 + next(64) : 4096 + next(4096);
                    const bytes = Uint8Array.from({ length }, (_, i)=>(i < 64 ? next(256) : 7));
                    await direct.put(key, bytes);
                    await remote.put?.(key, bytes.slice());
                    await Promise.all(calls);
                    await kept.flush();
                }
                else if (op === 1)
                {
                    assert.equal(shown(remote.getNow?.(key)), shown(direct.getNow(key)),
                        `step ${step}: getNow ${key}`);
                }
                else if (op === 2)
                {
                    const read = await remote.withRecord?.(key, record=>shown(record));
                    assert.equal(read ?? 'null', shown(direct.getNow(key)),
                        `step ${step}: withRecord ${key}`);
                }
                else
                {
                    assert.equal(shown(await remote.get(key)), shown(await direct.get(key)),
                        `step ${step}: get ${key}`);
                }
            }
            assert.deepEqual(crossed.filter(method=>method !== 'recorded'), [],
                'only what is written crosses');
        }
        finally
        {
            run.close();
        }
    });
}

test('a record the process reads in place is lent from the run\'s cache, not copied', async()=>{
    const run = await openRunCache({});
    try
    {
        const kept = createCacheTranslationStore(run, 'gate', recordFrames);
        await kept.put('module', Uint8Array.of(1, 2, 3));
        await kept.flush();
        const records = recordsIn(run.reader, kept.records, recordFrames);
        const remote = remoteStore({ ask: ()=>assert.fail('asked'), call: async()=>assert.fail(
            'called'), tell: ()=>assert.fail('told') }, undefined, records);
        const lent = remote.withRecord?.('module', record=>({ bytes: shown(record),
            shared: record.buffer instanceof SharedArrayBuffer }));
        assert.deepEqual(lent, { bytes: '1,2,3', shared: true });
        assert.equal(remote.withRecord?.('none', ()=>assert.fail('no record')), null);
    }
    finally
    {
        run.close();
    }
});

test('a lookup the link cannot answer is no answer, and the translator asks again later',
    ()=>{
        const remote = remoteStore({
            ask: ()=>{
                throw new Error('the link is closed');
            },
            call: async()=>null,
            tell: ()=>{},
        });
        assert.equal(remote.getNow?.('anything'), undefined);
        assert.equal(remote.getManyNow(['a', 'b']), undefined);
    });

// A read across the link that fails answers a miss - the region is formed again - and is
// said: it read as a record the store did not have.
test('a record the link failed to read is a miss, and said', async()=>{
    /** @type {string[]} */
    const said = [];
    const remote = remoteStore({ ask: ()=>{
        throw new Error('the link is closed');
    }, call: async()=>{
        throw new Error('the store\'s thread went away');
    }, tell: ()=>{} }, undefined, null, detail=>said.push(detail));
    assert.equal(await remote.get('a'), null, 'a miss');
    assert.equal(await remote.layRecord?.('b', ()=>assert.fail('laid')), null);
    assert.equal(said.length, 2);
    assert.match(said[0], /record a was not read .*went away/);
});

test('a process across the link sends each module it compiles to the store\'s thread, which '
    + 'keeps the ones used last up to its cap and still answers as the store it wraps', async()=>{
    const store = await opened();
    const kept = withHeldModules(store, 300, { holderOf: sharedModulesOf });
    const hold = kept.hold;
    assert.ok(hold, 'held where V8 runs');
    /** @type {any[]} */
    const sent = [];
    const remote = remoteStore({ ask: (method, args)=>across(/** @type {any} */ (
        storeHandlers(kept).store)[method](...args)), call: async()=>null,
    tell: ()=>{}, post: message=>sent.push(message) });
    const module = new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    remote.hold?.('a', module, 100);
    assert.deepEqual(sent, [{ type: 'module', key: 'a', module, bytes: 100 }]);
    assert.equal(remoteStore({ ask: ()=>null, call: async()=>null, tell: ()=>{} }).hold, undefined,
        'a link that cannot carry a module offers none');
    for (const key of ['a', 'b', 'c'])
    {
        hold(key, module, 100);
    }
    // Used again, `a` is the last to go: `d` takes `b`'s room.
    hold('a', module, 100);
    hold('d', module, 100);
    hold('e', module, 400);
    assert.deepEqual(kept.stats().heldModules,
        { held: 3, bytes: 300, hits: 1, added: 4, dropped: 1, retired: 0 });
    await kept.put('k', new Uint8Array([1, 2, 3]));
    assert.deepEqual([...await kept.get('k') ?? []], [1, 2, 3], 'the store it wraps answers');
    assert.ok(kept.stats().records >= 1, 'with the store\'s own figures');
});

test('the last modules held on the store\'s thread go in time, though no module comes after them',
    async t=>{
        let now = 0;
        t.mock.method(performance, 'now', ()=>now);
        t.mock.timers.enable({ apis: ['setTimeout'] });
        /** @param {number} ms */
        const pass = ms=>{
            now += ms;
            t.mock.timers.tick(ms);
        };
        let paid = 0;
        const charge = { take: (/** @type {number} */ n)=>{ paid += n; return true; },
            give: (/** @type {number} */ n)=>{ paid -= n; } };
        const kept = withHeldModules(await opened(), 1000,
            { holderOf: sharedModulesOf, charge });
        const module = new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
        const held = ()=>kept.stats().heldModules.held;
        const cold = SETTINGS.coldMs.value;
        kept.hold?.('a', module, 100);
        pass(cold / 2);
        kept.hold?.('b', module, 100);
        pass(cold / 2 - 1);
        assert.equal(held(), 2, 'both younger than the age');
        pass(1);
        assert.equal(held(), 1, 'the older gone at its age');
        // Held again, it is used now.
        kept.hold?.('b', module, 100);
        pass(cold - 1);
        assert.equal(held(), 1);
        pass(1);
        assert.deepEqual([held(), paid], [0, 0], 'and what it was paid with is given back');
        kept.hold?.('c', module, 100);
        pass(cold);
        assert.equal(held(), 0, 'one held after a rest goes too');
    });

test('the modules a process\'s relinks replaced are let go on the store\'s thread too: what it '
    + 'keeps for the run falls back to one generation', async()=>{
    placeTestWorkspace();
    const kept = withHeldModules(await opened(), 256 << 20, { holderOf: sharedModulesOf });
    // As the process's worker posts them, handled as the run's thread does (`beside.js`).
    const { remote } = overLink(kept, message=>(message.type === 'module'
        ? kept.hold?.(message.key, message.module, message.bytes) : kept.retire?.(message.key)));
    const m = machine({ store: remote, bundleId: 'gate', sharedModuleBytes: 256 << 20,
        batchRegions: 2, maxBatchRegions: 2, relinkAfter: 8, relinkQuiet: 0 });
    /** @type {number[]} */
    const running = [];
    // Waves of new code: each relinks the regions of the waves before it again.
    for (let wave = 0, next = 0x2000; wave < 6; wave++)
    {
        for (let i = 0; i < 8; i++, next += 0x1000)
        {
            m.write(next, piece(wave * 8 + i, 50, 3).code);
            m.runtime.noteHot(next, 0, 2);
            running.push(next);
        }
        const { relinks } = /** @type {any} */ (m.runtime.diagnostics());
        await translateUntil(m, ()=>{
            for (const at of running)
            {
                const entry = m.runtime.entryOf(at);
                if (entry >= 0)
                {
                    m.runtime.run(entry, 1000);
                }
            }
            return /** @type {any} */ (m.runtime.diagnostics()).relinks > relinks
                && running.every(at=>m.runtime.entryOf(at) >= 0);
        });
    }
    const { heldModules, relinked } = /** @type {any} */ (m.runtime.diagnostics());
    const store = kept.stats().heldModules;
    assert.ok(relinked >= 30, `${relinked} regions relinked`);
    assert.ok(store.added > heldModules, `${store.added} modules sent, more than one generation`);
    assert.ok(store.held <= heldModules,
        `the store's thread keeps ${store.held} modules for the process's ${heldModules}`);
    assert.ok(store.retired > 0 && store.retired <= store.dropped,
        `${store.retired} of the ${store.dropped} let go were replaced by a relink`);
    await m.runtime.flush();
});

test('a process across the link has a store made for it, and where JavaScriptCore runs the run '
    + 'keeps no modules alive for later processes and the process sends none', async()=>{
    // JavaScriptCore is not known to hand one worker's compiled code to another
    // by its bytes: the modules kept would be up to their cap for nothing.
    const webKit = 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 '
        + '(KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1';
    const chrome = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 '
        + '(KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36';
    const store = await opened();
    assert.equal(withHeldModules(store, 300, { holderOf: sharedModulesOf, agent: webKit }), store,
        'none held on JavaScriptCore');
    const onV8 = { holderOf: sharedModulesOf, agent: chrome };
    assert.equal(typeof withHeldModules(store, 300, onV8).hold, 'function', 'held on V8');
    assert.equal(withHeldModules(store, 0, onV8), store, 'none held with a cap of 0');
    /** @type {any[]} */
    const sent = [];
    const link = { ask: ()=>null, call: async()=>null, tell: ()=>{},
        post: (/** @type {any} */ message)=>sent.push(message) };
    assert.equal(remoteStore(link, webKit).hold, undefined, 'none sent on JavaScriptCore');
    const remote = remoteStore(link, chrome);
    assert.equal(remote.alone, true, 'made for the process: nothing kept beside it for others');
    remote.hold?.('a', new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])),
        8);
    assert.equal(sent.length, 1, 'sent on V8');
});

test('the modules kept for processes across the link are the one holder cork keeps for the '
    + 'store, paid from the tab\'s account as the modules of its own runtimes are', async()=>{
    const store = await opened();
    const account = testAccount({ machineMemory: 1 << 30 });
    const charge = runSharedCharge(account);
    const translation = ()=>openAccount(account.tab).figures().kinds.translation.bytes;
    const before = translation();
    const kept = withHeldModules(store, 300, { holderOf: sharedModulesOf, charge });
    const module = new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
    kept.hold?.('a', module, 100);
    // A runtime of this thread on the same store and charge finds it: one holder, not two.
    assert.equal(sharedModulesOf(kept, 300, charge)?.get('a')?.module, module);
    assert.ok(translation() > before, 'paid from the translation kind of the run');
});

test('the run\'s kept modules hold the tab\'s account, never the guest\'s room; past the tab\'s'
    + ' own limit the oldest go', async()=>{
    // Doom 3's demo under 2 GiB: the modules kept for the run's runtimes held 1.36 GB of one
    // account with the guest, and the game's heap blocks of 30 MB were refused.
    const store = await opened();
    const account = testAccount({ machineMemory: 64 << 20, tabMemory: 64 << 20 });
    const run = await openRunCache({ account: account.machine });
    try
    {
        const charge = runSharedCharge(account);
        const kept = withHeldModules(store, 64 << 20, { holderOf: sharedModulesOf, charge });
        const module = ()=>new WebAssembly.Module(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0,
            0, 0]));
        // Each weighs 15 MiB of the tab: four fill most of it.
        const bytes = (15 << 20) / TRANSLATION_WEIGHT;
        for (const key of ['a', 'b', 'c', 'd'])
        {
            kept.hold?.(key, module(), bytes);
        }
        const tab = ()=>openAccount(account.tab).figures();
        assert.ok(tab().kinds.translation.bytes >= 56 << 20, 'the tab held by them');
        const guest = openAccount(account.machine, { room: run.room });
        assert.equal(guest.take(48 << 20, 'guest'), true, 'the guest given the machine whole');
        kept.hold?.('e', module(), bytes);
        const holder = sharedModulesOf(kept, 64 << 20, charge);
        assert.equal(holder?.get('a'), undefined, 'the oldest let go for the newest');
        assert.ok(holder?.get('e'), 'the newest kept');
        assert.equal(openAccount(account.machine).figures().refused, 0);
        assert.ok(tab().used <= (64 << 20), 'the tab within its limit');
    }
    finally
    {
        run.close();
    }
});

// A translated module of a game - 2.2 MB of Doom 3's - runs past the 1 MiB a process's link to
// the run gathers a record in, and a batch's lookups answered together further still: Cellar
// refused the answer at the run's side, and the failure reached the program inside a host call.
test('records longer than a process\'s link to the run gathers cross it whole both ways: put,'
    + ' added to, looked up one by one and a batch at once', async()=>{
    const store = await opened();
    const memory = createLinkMemory({ ...CACHE_CALLS, memory: placing.memory,
        at: placing.place(linkBytes(CACHE_CALLS)) });
    // Both sides as the run and the process open theirs (`beside.js`, `process.worker.js`).
    const lost = (/** @type {string} */ detail)=>assert.fail(detail);
    const systemSide = linkSide({ handlers: storeHandlers(store), lost });
    const processSide = linkSide({ handlers: {}, lost });
    const system = systemSide.open(placing.link(memory.a, systemSide.handlers));
    const process = processSide.open(placing.link(memory.b, processSide.handlers));
    system.serve().catch(()=>{});
    process.serve().catch(()=>{});
    try
    {
        const remote = remoteStore({
            ask: (method, args)=>process.ask('store', method, args),
            call: (method, args)=>process.call('store', method, args),
            tell: (method, args)=>process.tell('store', method, args) }, undefined, null,
        detail=>assert.fail(detail));
        const before = placing.figures().pages.free;
        /** @param {Uint8Array | null | undefined} bytes */
        const digest = bytes=>(bytes ? `${bytes.length}:${bytes.reduce((sum, b, at)=>
            (sum + b * (at % 251 + 1)) >>> 0, 0)}` : String(bytes));
        const record = Uint8Array.from({ length: 2224143 }, (_, i)=>(i * 31) ^ (i >>> 9));
        await remote.put('m/1', record.slice());
        await remote.append?.('blocks', record.slice(0, 2 << 20));
        const reached = async()=>(await store.get('m/1')) !== null
            && (await store.get('blocks')) !== null;
        for (let turn = 0; turn < 500 && !await reached(); turn++)
        {
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        assert.equal(digest(await store.get('m/1')), digest(record), 'put whole');
        assert.equal((await store.get('blocks'))?.length, 2 << 20, 'added to whole');
        assert.equal(digest(await remote.get('m/1')), digest(record), 'looked up whole');
        assert.deepEqual(remote.getManyNow(['m/1', 'none', 'm/1'])?.map(digest),
            [digest(record), 'null', digest(record)], 'a batch looked up whole');
        system.pump();
        process.pump();
        assert.equal(placing.figures().pages.free, before, 'every arena page given back');
    }
    finally
    {
        system.close();
    }
});

for (const side of ['process', 'executor'])
{
    test(`a full link arena loses a module and keeps the ${side} running`, async t=>{
        const memory = createLinkMemory({ memory: placing.memory,
            at: placing.place(linkBytes({})) });
        const losses = /** @type {string[]} */ ([]);
        const sizes = /** @type {number[]} */ ([]);
        const received = /** @type {string[]} */ ([]);
        const receiver = openLink(memory.a, { store: answerStoreAsks({
            store: { get: async()=>null, put: async key=>{ received.push(key); } },
            failed: detail=>losses.push(detail) }).handlers });
        const sender = openLink(memory.b, {}, { arena: { memory: placing.memory,
            take: size=>{
                sizes.push(size);
                return -1;
            }, give: ()=>assert.fail() } });
        t.after(()=>{
            sender.close();
            receiver.close();
            t.diagnostic(`arena requests ${sizes}, losses ${losses.length}`);
        });
        const link = { ask: ()=>assert.fail(), call: async()=>assert.fail(), rooms: sender,
            tell: (/** @type {string} */ method, /** @type {any[]} */ args)=>
                sender.tell('store', method, args) };
        const client = storeClient(link, recordFrames);
        const store = side === 'executor' ? client.store
            : remoteStore(link, undefined, null, detail=>losses.push(detail));
        await store.put('large', new Uint8Array(13 << 20));
        await store.put('small', Uint8Array.of(1));
        receiver.pump();
        assert.deepEqual(received, ['small']);
        assert.equal(store.stats?.().refused ?? client.counts.refused, 1);
        assert.equal(sizes.length, 1);
        assert.equal(losses.length, 1);
        assert.match(losses[0], /large.*arena has no room/);
    });
}

test('a process publishes a shared module in the run cache and sends only its key and status',
    async t=>{
        const run = await openRunCache({ budget: 64 << 20 });
        const kept = createCacheTranslationStore(run, 'published', recordFrames);
        const size = 13 << 20;
        const source = run.reader.hold('source', size);
        assert.ok(source);
        t.after(async()=>{
            run.reader.abandon('source');
            await kept.close();
            run.close();
        });
        const handler = storeHandlers(kept).store;
        const sent = /** @type {any[][]} */ ([]);
        const remote = remoteStore({ ask: ()=>assert.fail(), call: async()=>assert.fail(),
            tell: (method, args)=>{
                sent.push([method, ...args]);
                handler.recorded(args[0], args[1]);
            } }, undefined, recordsIn(run.reader, kept.records,
            recordFrames), detail=>assert.fail(detail));
        source.fill(7);
        const writing = remote.put('module', source);
        source.fill(9);
        await writing;
        assert.deepEqual(sent, [['recorded', 'module', true]]);
        assert.equal(kept.stats().puts, 1);
        assert.equal(kept.withRecord('module', bytes=>bytes.length === size
            && bytes.every(b=>b === 7)), true);
        t.diagnostic(`one ${size} byte put, module bytes sent 0, stored ${kept.stats().bytes}`);
    });

test('a room a process across the link gives its executor tells the store\'s thread whether '
    + 'the record was kept', async t=>{
    const run = await openRunCache({ budget: 64 << 20 });
    const kept = createCacheTranslationStore(run, 'rooms', recordFrames);
    t.after(async()=>{
        await kept.close();
        run.close();
    });
    const handler = storeHandlers(kept).store;
    const sent = /** @type {any[][]} */ ([]);
    const remote = remoteStore({ ask: ()=>assert.fail(), call: async()=>assert.fail(),
        tell: (method, args)=>{
            sent.push([method, ...args]);
            handler.recorded(args[0], args[1]);
        } }, undefined, recordsIn(run.reader, kept.records,
        recordFrames), detail=>assert.fail(detail));
    const room = remote.roomFor?.('module', 4);
    assert.ok(room);
    // One writer a key: a second room for it is under way, said by neither.
    assert.equal(remote.roomFor?.('module', 4), false);
    room.view.set([0, 1, 2, 3]);
    assert.equal(room.done(true), true);
    const dropped = remote.roomFor?.('dropped', 4);
    assert.ok(dropped);
    dropped.done(false);
    assert.deepEqual(sent, [['recorded', 'module', true], ['recorded', 'dropped', false]]);
    assert.deepEqual(kept.getNow('module'), Uint8Array.of(1, 2, 3));
    assert.equal(kept.getNow('dropped'), null);
    assert.deepEqual([kept.stats().puts, kept.stats().refused], [1, 1]);
});
