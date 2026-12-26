/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A stored module that does not read - cut short, or a byte of it wrong - is as one not there:
 * neither a translator nor the engine's thread ends of it, the program does as it does with
 * nothing stored, the loss is said once by the record's name, and the record goes, so the next
 * run finds a whole one. In memory and on the disk, by every road a module is read: a batch
 * taken whole or cut, on a translator or here, and a relink taking functions of it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cacheSpace } from '../../../core/src/layers/cache/module.js';
import { openRunCache } from '../../../core/src/process/run-cache.js';
import { fakeOpfs } from '../../../core/src/layers/filesystem/internal/opfs.fixture.js';
import { createCacheTranslationStore } from '../../../core/src/layers/cpu/internal/translation-store.js';
import { machine, piece, translateUntil, untilTranslatorsLoaded } from '../testing/seeded-pieces.js';
import { workspaceRun } from '../emit/workspace.js';
import { unpackRegion } from './cache.js';
import * as recordFrames from './record-frame.js';
import { expectInvalid } from '../testing/valid-modules.js';

// Records are spoiled here on purpose.
expectInvalid();

const { frame, plain, unframe } = recordFrames;
// The memory translators compile over, as much as the machines here ask for.
const ofThread = /** @type {import('../emit/workspace.js').WorkspaceRun} */ (workspaceRun());
ofThread.give(ofThread.place(8 << 20));

const STARTS = Array.from({ length: 12 }, (_, i)=>0x2000 + 0x1000 * i);

/** What is wrong with a module's record. @type {Record<string, (body: Uint8Array) => Uint8Array>} */
const SPOILED = {
    'cut short': body=>body.slice(0, body.length >> 1),
    'a byte of its frame wrong': body=>{
        const whole = frame(/** @type {Uint8Array} */ (unframe(body))).slice();
        whole.fill(0xff, whole.length >> 1, (whole.length >> 1) + 8);
        return whole;
    },
    'its module\'s bytes wrong': body=>{
        const record = /** @type {Uint8Array} */ (unframe(body)).slice();
        // Past the record's own words, in the sections' lengths.
        const { module } = /** @type {any} */ (unpackRegion(record));
        record.fill(0xff, record.length - module.length + 9, record.length - module.length + 24);
        return plain(record);
    },
};

for (const [road, config] of /** @type {[string, any][]} */ ([
    ['cut on a translator', { moduleBytes: 0 }], ['whole, on a translator', {}],
    ['cut here', { moduleBytes: 0, here: true }], ['whole, here', { here: true }],
    ['by a relink', { relink: true }]]))
{
    for (const [what, spoil] of Object.entries(SPOILED))
    {
        for (const cold of [false, true])
        {
            test(`a stored module with ${what} is none: ${road}${cold ? ', on the disk' : ''}`,
                async()=>{
                    await met(config, spoil, cold);
                });
        }
    }
}

/** @param {any} road @param {(body: Uint8Array) => Uint8Array} spoil @param {boolean} cold */
async function met({ here = false, relink = false, ...config }, spoil, cold){
    let time = 0;
    const run = await openRunCache({ budget: 32 << 20, now: ()=>time, sweepMs: 1,
        store: fakeOpfs().root });
    /** @type {string[]} */
    const losses = [];
    /** @param {string} detail */
    const say = detail=>{
        losses.push(detail);
    };
    const store = createCacheTranslationStore(run, 'spoiled', recordFrames, say);
    const kept = { space: cacheSpace(run.reader, 'cork'), prefix: 'cork/', join: ()=>run.join() };
    const toDisk = async()=>{
        time += 60_000;
        for (const until = performance.now() + 5000; run.figures().hotBytes > 0
            && performance.now() < until;)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        assert.equal(run.figures().hotBytes, 0, 'every record on the disk');
    };
    /** The modules' bodies by their names. */
    const modules = ()=>new Map(run.reader.names('').flatMap(name=>{
        const body = run.reader.with(name, (/** @type {Uint8Array} */ one)=>one.slice());
        const record = body && unframe(body);
        return record && (unpackRegion(record)?.module.length ?? 0) > 0 ? [[name, body]] : [];
    }));
    /** One batch's worth of every other: some of each to be cut out. */
    const wanted = config.moduleBytes === 0 ? STARTS.filter((_, i)=>i % 6 === 1) : STARTS;
    /** @param {() => void} [between]  before the relink, else before the run
     * @param {any} [from] */
    const ran = async(between = undefined, from = store)=>{
        const m = machine({ store: here ? { ...from, recordIndex: undefined } : from, kept,
            bundleId: 'gate', worker: true, batchRegions: relink ? 3 : 6,
            maxBatchRegions: relink ? 3 : 6, relinkAfter: relink ? 4 : 0,
            relinkQuiet: relink ? 1 << 12 : 0, sharedModuleBytes: 0, onLoss: say, ...config },
        { now: ()=>performance.now(), placed: true });
        try
        {
            await untilTranslatorsLoaded(m, 1);
            const starts = between === undefined || relink ? STARTS : wanted;
            STARTS.forEach((at, i)=>m.write(at, piece(i, 50, 3).code));
            // The host tells of hot code once: it is not left interpreted for that.
            starts.forEach(at=>m.runtime.noteHot(at, 0, 2));
            await translateUntil(m, ()=>starts.every(at=>m.runtime.entryOf(at) >= 0));
            const runAll = ()=>starts.map(at=>{
                for (let r = 0; r < 4; r++)
                {
                    m.setReg(r, r + 1);
                }
                assert.equal(m.runtime.run(m.runtime.entryOf(at), 1000).kind, 'halt');
                return [0, 1, 2, 3].map(r=>m.reg(r));
            });
            if (relink && between !== undefined)
            {
                assert.equal(/** @type {any} */ (m.runtime.diagnostics()).relinked, 0);
                await between();
                await translateUntil(m, ()=>{
                    runAll();
                    return /** @type {any} */ (m.runtime.diagnostics()).relinked >= STARTS.length;
                });
            }
            const { cacheHits, refused, translators } = /** @type {any} */ (
                m.runtime.diagnostics());
            return { left: runAll(), cacheHits, refused, translators };
        }
        finally
        {
            await m.runtime.flush();
        }
    };
    const spoilAll = async()=>{
        const bodies = modules();
        assert.ok(bodies.size >= 2, `${bodies.size} modules stored`);
        for (const [name, body] of bodies)
        {
            assert.ok(run.reader.put(name, spoil(body)));
        }
        cold && await toDisk();
        return bodies.size;
    };
    try
    {
        // A relink's is a run of the store's first modules: these are none yet.
        const first = await ran(undefined, relink ? null : store);
        assert.deepEqual(losses, []);
        let count = 0;
        if (!relink)
        {
            count = await spoilAll();
        }
        const second = await ran(async()=>{
            count = await spoilAll();
        });
        assert.equal(second.translators, 1, 'the translator is there yet');
        assert.deepEqual(second.left, first.left.filter((_, i)=>second.left.length
            === STARTS.length || wanted.includes(STARTS[i])));
        /** @type {string[]} */
        const said = losses.filter((/** @type {string} */ one)=>/does not read, it is made again/.test(one));
        assert.deepEqual(losses, said);
        assert.ok(said.length >= 1 && said.length <= count, `${said.length} of ${count}`);
        assert.equal(new Set(said.map(one=>/stored translation (\S+)/.exec(one)?.[1])).size,
            said.length, 'each once, by its name');
        if (!relink)
        {
            losses.length = 0;
            const third = await ran(()=>{});
            assert.deepEqual(losses, [], 'gone, and whole ones in their place');
            assert.equal(third.cacheHits, wanted.length);
            assert.deepEqual(third.left, second.left);
        }
    }
    finally
    {
        await store.close();
        run.close();
    }
}
