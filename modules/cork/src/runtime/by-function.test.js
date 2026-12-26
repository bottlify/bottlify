/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of regions formed by a map of the image's functions (`by-function.js`): seeded
 * programs run with the image's own map, with a spoiled one and with none end as the
 * interpreter ends them, at both widths, code written over in the middle among them; and the
 * map only says what lies together, each rule alone and both.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { cacheSpace } from '../../../core/src/layers/cache/module.js';
import { openRunCache } from '../../../core/src/process/run-cache.js';
import { createMachine } from '../machine.js';
import { CORPUS, compare } from '../testing/long-machine.js';
import { CODE, DATA, functionProgram, spoiledMap } from '../testing/function-programs.js';
import { finish, imageFile, little, readerOf } from '../testing/images.js';
import { ifRoom } from '../testing/memory64.js';
import { machine, translateUntil, untilTranslatorsLoaded } from '../testing/seeded-pieces.js';
import { random } from '../testing/sequences.js';
import { createRuntimeRunner64 } from '../testing/runtime-runner64.js';
import { codeMapSteps } from './code-map-made.js';
import { memoryTranslationStore } from './cache.js';
import { CODE_MAPS, SCAN_HOT, SCAN_TAKEN, codeMapKey } from './code-maps.js';

const BASE = 0x100000, STACK = 0xf0000, SIZE = 0x10000;
const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
const RULES = /** @type {const} */ ([['both', { functionStarts: true, functionStops: true }],
    ['starts', { functionStarts: true }], ['stops', { functionStops: true }]]);
const PLACE = { space: 'files', prefix: 'game/', firstBlock: 0, blockSize: 0x4000, size: SIZE };

/** An image whose map is made, as a host tells a runtime of it.
 * @param {number} from @param {() => Uint8Array} map @param {Int32Array} changed */
const imageOf = (from, map, changed)=>({ from, end: from + SIZE,
    words: Int32Array.of(SCAN_HOT | SCAN_TAKEN), at: 0, changed, live: ()=>true, place: PLACE,
    maps: { look: ()=>/** @type {const} */ ('hot'), put: ()=>false,
        with: (/** @type {string} */ _, /** @type {(map: Uint8Array) => any} */ read)=>
            read(map()) } });

/** @param {any} figures @param {Record<string, number>} into */
const add = (figures, into)=>Object.entries(figures).forEach(([key, value])=>{
    into[key] = (into[key] ?? 0) + Number(value);
});

/**
 * A 32-bit program run to its end, then again with a constant of one function written over.
 * @param {ReturnType<typeof functionProgram>} program @param {Record<string, unknown>} config
 * @param {Uint8Array | null} map
 */
async function run({ code, data, places }, config, map){
    const m = createMachine({ ramSize: 4 << 20, config: { hashSlots: 1 << 12,
        // Its loops are short: a function's middle is met hot as often as its start.
        hotThreshold: 3, ...config } });
    const changed = new Int32Array(64);
    map && m.runtime.imageMapped?.(imageOf(BASE, ()=>map, changed));
    m.load(BASE + CODE, code);
    m.load(BASE + DATA, data);
    const ends = [];
    for (const patched of [false, true])
    {
        if (patched)
        {
            // add eax, imm32 at a function's start, over what it began with; ret
            const at = BASE + CODE + /** @type {number} */ (places.get('f2'));
            changed[at >>> 21] |= 1 << (at >>> 16 & 31);
            m.load(at, [0x05, 0x34, 0x12, 0, 0, 0xc3]);
        }
        REGISTERS.forEach((name, i)=>m.setReg(name, i * 0x1111));
        m.setReg('esp', STACK);
        m.setReg('eip', BASE + CODE);
        const { reason, retired } = await m.run({ maxInstructions: 5e6 });
        ends.push([reason, retired, ...REGISTERS.map(name=>m.reg(name) >>> 0)]);
    }
    const { byFunction, regions } = /** @type {any} */ (m.diagnostics());
    return { ends, byFunction, regions };
}

for (const [name, rules] of RULES)
{
    test(`32-bit programs of functions run by a map, a spoiled one and none as interpreted:`
        + ` ${name}`, async()=>{
        /** @type {Record<string, number>} */
        const right = {};
        /** @type {Record<string, number>} */
        const wrong = {};
        for (let seed = 1; seed <= 25; seed++)
        {
            const program = functionProgram(seed, 32, BASE, [0xf4]);
            const { ends } = await run(program, { translate: false }, null);
            assert.equal(ends[0][0], 'halt');
            assert.deepEqual((await run(program, rules, null)).ends, ends, `seed ${seed}, none`);
            const known = await run(program, rules, program.map);
            assert.deepEqual(known.ends, ends, `seed ${seed}, its map`);
            add(known.byFunction, right);
            const spoiled = await run(program, rules, spoiledMap(seed, program.code.length));
            assert.deepEqual(spoiled.ends, ends, `seed ${seed}, a spoiled map`);
            add(spoiled.byFunction, wrong);
        }
        for (const figures of [right, wrong])
        {
            assert.equal(figures.starts > 0, 'functionStarts' in rules, JSON.stringify(figures));
            assert.equal(figures.stops > 0, 'functionStops' in rules, JSON.stringify(figures));
        }
        assert.equal(right.otherTop > 0, 'functionStarts' in rules, 'over a value of a caller\'s');
    });
}

test('64-bit programs of functions run by a map and a spoiled one as interpreted', ifRoom(()=>{
    /** @type {Record<string, number>} */
    const all = {};
    const from = CORPUS.codeAt - CODE;
    for (let seed = 1; seed <= 10; seed++)
    {
        const { code, map, places } = functionProgram(seed, 64, from, []);
        const drawn = random(seed);
        const labels = [...places.values()].sort(()=>drawn() - 0.5);
        for (const one of [map, spoiledMap(seed, code.length)])
        {
            /** @type {any} */
            let runtime;
            const cases = CORPUS.cases.slice(0, 1).map((/** @type {any} */ given)=>({ ...given,
                text: `seed ${seed}`, code: Buffer.from(code).toString('hex') }));
            for (const budget of [31, 100000])
            {
                const { failures, exits } = compare(cases, { budget,
                    makeRunner: (/** @type {any} */ memory, /** @type {any} */ layout)=>{
                        const runner = createRuntimeRunner64({ memory, layout,
                            config: { functionStarts: true, functionStops: true } });
                        ({ runtime } = runner);
                        runtime.imageMapped(imageOf(from, ()=>one, new Int32Array(4096)));
                        const { run: runs } = runner;
                        let begun = false;
                        /** @param {any} state @param {number} most */
                        const warmed = (state, most)=>{
                            // Some of its places hot before it runs, in any order: here a start
                            // is met first else, and holds its function.
                            for (const at of begun ? [] : labels.slice(0, labels.length >> 1))
                            {
                                runtime.noteHot(CORPUS.codeAt + at, 0, 1);
                                void runtime.translatePending();
                            }
                            begun = true;
                            return runs(state, most);
                        };
                        return { ...runner, run: warmed };
                    } });
                assert.deepEqual(failures, [], `seed ${seed}, budget ${budget}`);
                assert.equal(exits, 1);
                add(runtime.diagnostics().byFunction, all);
            }
        }
    }
    assert.ok(all.starts > 0 && all.stops > 0, JSON.stringify(all));
}));

/**
 * The labels of a seeded program asked for one by one, in a seeded order: the region each
 * came to lie in, formed on the engine's thread or `apart`.
 * @param {number} seed @param {Record<string, unknown>} rules @param {boolean} apart
 */
async function formed(seed, rules, apart){
    const program = functionProgram(seed, 32, BASE, [0xf4]);
    const drawn = random(seed);
    const labels = [...program.places.values()].sort(()=>drawn() - 0.5);
    const cache = await openRunCache({ budget: 16 << 20 });
    const maps = cacheSpace(cache.reader, CODE_MAPS, { disk: 'kept', idle: 'stay' });
    assert.ok(maps.put(codeMapKey(PLACE), program.map));
    const m = machine({ ...rules, batchRegions: 1, relinkAfter: 0, maxBatchRegions: 64,
        ...apart ? { worker: true, translators: 1,
            run: await createMemory({ memory: { hot: 32 << 20 } }) } : {} }, { shared: apart });
    const figures = ()=>/** @type {any} */ (m.runtime.diagnostics());
    try
    {
        await untilTranslatorsLoaded(m, apart ? 1 : 0);
        m.runtime.imageMapped?.({ ...imageOf(BASE, ()=>program.map, new Int32Array(64)),
            maps, shared: cache.join().shared });
        m.write(BASE + CODE, program.code);
        m.write(BASE + DATA, program.data);
        const ends = [];
        for (const at of labels.map(one=>BASE + CODE + one))
        {
            // Met less than has a block inside a loop of a region given a way in (`missThreshold`):
            // nothing comes of one here, whichever thread is done first.
            m.runtime.noteHot(at, 0, 63);
            let quiet = 0;
            await translateUntil(m, ()=>{
                const { queued, batchesOut, publishing } = figures();
                quiet = queued + batchesOut + publishing === 0 ? quiet + 1 : 0;
                return m.runtime.entryOf(at) >= 0 || quiet > 3;
            });
            const index = m.runtime.entryOf(at);
            const { entry, hash } = index < 0 ? {}
                : /** @type {any} */ (m.runtime).recordOf(index);
            ends.push([at, entry, hash]);
        }
        const { byFunction, firstsApart } = figures();
        return { ends, byFunction, firstsApart };
    }
    finally
    {
        await m.runtime.flush();
        await cache.close();
    }
}

test('a function not on the x87 stack is formed from its start at any top, one on it is not',
    async()=>{
        // test al, 1; jz +3; add eax, ecx; nop; ret - and the same over fld1; fstp st.
        const plain = [0xa8, 0x01, 0x74, 0x03, 0x01, 0xc8, 0x90, 0xc3];
        const onX87 = [0xd9, 0xe8, 0xdd, 0xd8, ...plain];
        const file = imageFile({ bits: 32, base: BASE, entry: CODE, sections: [
            { at: CODE, code: true, bytes: [...plain, ...new Array(24).fill(0xcc), ...onX87] },
            { at: DATA, bytes: little(BASE + CODE + 32) }] });
        const map = /** @type {Uint8Array} */ (finish(codeMapSteps(readerOf(file))));
        const m = machine({ functionStarts: true });
        try
        {
            m.runtime.imageMapped?.(imageOf(BASE, ()=>map, new Int32Array(64)));
            m.write(BASE + CODE, plain);
            m.write(BASE + CODE + 32, onX87);
            for (const [start, middle, from] of [[0, 4, true], [32, 40, false]])
            {
                const [at, inside] = [BASE + CODE + Number(start), BASE + CODE + Number(middle)];
                m.runtime.noteHot(inside, 7, 64);
                await translateUntil(m, ()=>m.runtime.entryOf(inside, 7) >= 0);
                assert.equal(m.runtime.entryOf(at, 7) >= 0, from);
                assert.equal(m.runtime.entryOf(at, 0) >= 0, from, 'the same code at each top');
            }
            const { byFunction, regions } = /** @type {any} */ (m.runtime.diagnostics());
            assert.deepEqual([byFunction.starts, byFunction.otherTop, regions], [1, 1, 2]);
        }
        finally
        {
            await m.runtime.flush();
        }
    });

/**
 * A program's hot code met as it runs, middles before their function's start, translated with a
 * store and its image's map, or none yet.
 * @param {ReturnType<typeof functionProgram>} program @param {Record<string, unknown>} config
 * @param {boolean} mapped
 */
async function started({ code, data, map, places }, config, mapped){
    const m = machine(config);
    mapped && m.runtime.imageMapped?.(imageOf(BASE, ()=>map, new Int32Array(64)));
    m.write(BASE + CODE, [...code]);
    m.write(BASE + DATA, [...data]);
    const middles = [...places].filter(([name])=>name.includes('.'));
    for (let i = 0; i < middles.length; i += 4)
    {
        for (const [, at] of middles.slice(i, i + 4))
        {
            m.runtime.noteHot(BASE + CODE + at, 0, 64);
        }
        for (let turn = 0; turn < 12; turn++)
        {
            await m.runtime.translatePending();
            await new Promise(resolve=>setTimeout(resolve, 0));
        }
    }
    const { heldBytes, cacheHits } = /** @type {any} */ (m.runtime.diagnostics());
    await m.runtime.flush();
    return { heldBytes, cacheHits };
}

test('what is stored before an image has its map is not taken for what is formed by it',
    async()=>{
        const rules = { functionStarts: true, functionStops: true };
        const [late, ready] = [{ heldBytes: 0, cacheHits: 0 }, { heldBytes: 0, cacheHits: 0 }];
        let without = 0;
        for (const seed of [1, 2, 3, 4, 5, 6])
        {
            const program = functionProgram(seed, 32, BASE, [0xf4]);
            const store = memoryTranslationStore();
            const kept = { ...rules, store, bundleId: 'x' };
            await started(program, { store, bundleId: 'x' }, false);
            // Formed with no map there, it is what a run without the rules keeps.
            without += (await started(program, kept, false)).cacheHits;
            add(await started(program, kept, true), late);
            add(await started(program, { ...rules, store: memoryTranslationStore(),
                bundleId: 'x' }, true), ready);
            assert.ok((await started(program, kept, true)).cacheHits > 0, 'and by it, by it');
        }
        assert.ok(without > 0);
        assert.equal(late.cacheHits, 0);
        assert.ok(late.heldBytes < 1.03 * ready.heldBytes,
            `${late.heldBytes} bytes held, ${ready.heldBytes} with the map there from the first`);
    });

test('a region stops for enough code left to others alone, and takes a short tail in again',
    async()=>{
        const at = (/** @type {number} */ least)=>run(functionProgram(3, 32, BASE, [0xf4]),
            { functionStops: true, functionStopBytes: least },
            functionProgram(3, 32, BASE, [0xf4]).map);
        const [all, some, none] = [await at(0), await at(40), await at(1 << 16)];
        assert.deepEqual(some.ends, all.ends);
        assert.deepEqual(none.ends, all.ends);
        assert.ok(all.byFunction.stops > some.byFunction.stops
            && some.byFunction.stops > 0 && none.byFunction.stops === 0,
        JSON.stringify([all, some, none].map(one=>one.byFunction.stops)));
    });

for (const [name, rules] of RULES)
{
    test(`a translator forms by a map what the engine's thread does: ${name}`, async()=>{
        /** @type {Record<string, number>} */
        const all = {};
        let compared = 0;
        for (const seed of [1, 2, 3, 4, 5, 6])
        {
            const [here, apart] = [await formed(seed, {}, false), await formed(seed, {}, true)];
            // The two part on some programs with no map: what they do by one is not told there.
            if (JSON.stringify(here.ends) !== JSON.stringify(apart.ends))
            {
                continue;
            }
            compared++;
            const by = [await formed(seed, rules, false), await formed(seed, rules, true)];
            assert.deepEqual(by[1].ends, by[0].ends, `seed ${seed}`);
            assert.deepEqual(by[1].byFunction, by[0].byFunction, `seed ${seed}`);
            assert.ok(by[1].firstsApart > 0, 'none was formed by the translator');
            add(by[1].byFunction, all);
        }
        assert.ok(compared >= 4, `${compared} programs compared`);
        assert.equal(all.starts > 0, 'functionStarts' in rules, JSON.stringify(all));
        assert.equal(all.stops > 0, 'functionStops' in rules, JSON.stringify(all));
    });
}
