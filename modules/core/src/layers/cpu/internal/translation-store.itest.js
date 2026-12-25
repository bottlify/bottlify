/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A seed end to end on the cork host: a benchmark program (`modules/cork/bench/micro`)
 * run once with a store, the store exported, a fresh store seeded from it, and
 * the program run again -- its first iteration takes its regions from the
 * seed and emits nothing. And a seed that does not fit -- made with other
 * features, another layout, another emitting setting, for another precision
 * control, or from other code bytes -- answers no lookup, and the program's
 * own checksum is what it is without one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createCorkHost } from './cork-host.js';
import {
    createMemoryDirectory, fileNameOf,
} from './translation-store.js';
import { createDirectoryTranslationStore } from '../../../process/directory-translation-store.js';
import * as engine from '../../../../../cork/src/index.js';
import { seedRecords } from '../../../../../cork/src/runtime/cache.js';
import { features } from '../../../../../cork/src/wasm/features.js';
import { testAccount } from '../testing.fixture.js';
import { createMemory } from '@bottlify/cellar';
import * as recordFrames from '../../../../../cork/src/runtime/record-frame.js';

const IMAGES = new URL('../../../../../cork/bench/micro/images/', import.meta.url);
const IMAGE_BASE = 0x401000;
const ENTRY_VECTOR = 0x7000;

/**
 * How a host is made beyond its image and store: the translator's settings,
 * the engine module, the guest's memory (which the layout's identity names).
 *
 * @typedef {{ cork?: Record<string, unknown>, module?: any, memorySize?: number,
 *     taken?: number }} HostOptions
 */

/**
 * A host over a benchmark image, as the benchmark makes one.
 *
 * @param {Uint8Array} image @param {any} store @param {HostOptions} [options]
 */
async function hostFor(image, store, { cork = {}, module = engine, memorySize = 16 << 20,
    taken = -1 } = {})
{
    // In a space (`taken` the pages of its run's memory taken before the host is made), the
    // process's state and tables lie where its run gave it pages: after those taken.
    const run = taken < 0 ? undefined : await createMemory({ memory: { hot: memorySize } });
    if (run !== undefined && taken > 0)
    {
        run.pages.takeRun(taken);
    }
    const host = createCorkHost({ memoryBudget: testAccount(),
        ...run === undefined ? {} : { space: 2 ** 31, run },
        engine: module, memorySize, trapPort: 0xb077, entryVector: ENTRY_VECTOR,
        // The store is what these count, over every start the images run twice: a count,
        // not the host's rate (`hotThreshold` 64, halved every `hotDecay`).
        initialStack: 0x800000, cork: { store, bundleId: 'bench', timings: true, hotThreshold: 2,
            hotDecay: 0, ...cork },
    });
    if (run !== undefined)
    {
        host.back(0, 0x10000);
        host.back(IMAGE_BASE & ~0xffff, (IMAGE_BASE + image.length + 0x2ffff) & ~0xffff);
        host.back(0x7f0000, 0x800000);
    }
    host.writePhysical(IMAGE_BASE, image);
    const vector = new Uint8Array(4);
    new DataView(vector.buffer).setUint32(0, IMAGE_BASE, true);
    host.writePhysical(ENTRY_VECTOR, vector);
    return host;
}

/**
 * One call of the program's main, to its `hlt`, the event loop turning between
 * slices as the engine's frames let it: a store answers between them.
 *
 * @param {Awaited<ReturnType<typeof hostFor>>} host
 */
async function iteration(host){
    host.runSlice(100_000);
    while (!host.halted())
    {
        host.cork().translatePending().catch(()=>{});
        await new Promise(resolve=>setImmediate(resolve));
        host.runSlice(100_000);
    }
    return (host.readReg32('eax') >>> 0).toString(16);
}

/** @param {string} name */
const imageOf = name=>new Uint8Array(readFileSync(new URL(`${name}.bin`, IMAGES)));

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/**
 * A program with x87 in every region it forms, run under the precision control
 * `control` loads: a hundred thousand rounds of fld1; faddp, the sum stored and
 * returned. The control word is data, not code, so two controls are the same
 * code bytes.
 *
 * @param {number} control
 */
function x87Program(control){
    const image = new Uint8Array(0x1008);
    image.set([
        0xd9, 0x2d, ...u32(0x402004), // fldcw [0x402004]
        0xb9, ...u32(100_000), // mov ecx, 100000
        0xd9, 0xee, // fldz
        0xd9, 0xe8, // fld1
        0xde, 0xc1, // faddp st1, st0
        0x49, // dec ecx
        0x75, 0xf9, // jnz back to the fld1
        0xdb, 0x1d, ...u32(0x402000), // fistp dword [0x402000]
        0xa1, ...u32(0x402000), // mov eax, [0x402000]
        0xf4, // hlt
    ]);
    new DataView(image.buffer).setUint16(0x1004, control, true);
    return image;
}

/**
 * A run of `iterations` with a fresh store, open before the host starts,
 * exported as a seed.
 *
 * @param {Uint8Array} image @param {HostOptions} [options]
 */
async function capture(image, options = {}, iterations = 3){
    const store = await createDirectoryTranslationStore(createMemoryDirectory(), 'bench',
        recordFrames);
    await store.prepare();
    const host = await hostFor(image, store, options);
    for (let i = 0; i < iterations; i++)
    {
        await iteration(host);
    }
    await host.cork().flush();
    return store.exportSeed({ select: records=>seedRecords(records, fileNameOf) });
}

/**
 * The first iteration of a run on a fresh store, seeded when there is a seed,
 * and open before the host starts, as a launch's start leaves it.
 *
 * @param {Uint8Array} image @param {Uint8Array | null} seed @param {HostOptions} [options]
 */
async function firstIteration(image, seed, options = {}){
    const store = await createDirectoryTranslationStore(createMemoryDirectory(), 'bench',
        recordFrames);
    await store.prepare();
    if (seed !== null)
    {
        await store.seed(seed);
    }
    const host = await hostFor(image, store, options);
    const eax = await iteration(host);
    return { eax, cork: host.cork().diagnostics() };
}

test('a seeded store gives a run\'s first iteration every region it formed, and no emit',
    { timeout: 120_000 }, async()=>{
        const image = imageOf('load-x87');
        const cold = await firstIteration(image, null);
        assert.ok(cold.cork.emitMs > 0 && cold.cork.cacheMisses > 0, 'cold, the regions are made');
        // Slices bounded by the clock end where the machine's load puts them,
        // and where they end decides what is formed: on a loaded machine the
        // seeded run formed up to a dozen regions of 1500 the capture never
        // had. Bounded by their instruction count alone, both runs form the
        // same regions.
        const counted = { cork: { sliceMs: Infinity } };
        const seed = await capture(image, counted);
        const seeded = await firstIteration(image, seed, counted);
        assert.equal(seeded.eax, cold.eax, 'the program\'s own checksum');
        assert.ok(seeded.cork.cacheHits > 1000, `hits: ${seeded.cork.cacheHits}`);
        assert.equal(seeded.cork.cacheMisses, 0, 'every region formed was in the seed');
        assert.equal(seeded.cork.emitMs, 0, 'nothing emitted');
    });

// A process in a space has its state and tables where its run's memory gave it pages,
// another place each run: its translations are stored as made for no place and set to
// the process's own as they are loaded (`roadmap/decisions.md`).
test('a seed made where the state of a process lay is taken where it lies in another run',
    { timeout: 120_000 }, async()=>{
        const image = imageOf('load-x87');
        const space = { memorySize: 64 << 20, cork: { sliceMs: Infinity, hashSlots: 1 << 16 } };
        const cold = await firstIteration(image, null, { ...space, taken: 0 });
        const seed = await capture(image, { ...space, taken: 0 });
        const moved = await firstIteration(image, seed, { ...space, taken: 37 });
        assert.equal(moved.eax, cold.eax, 'the checksum of the program');
        assert.ok(moved.cork.cacheHits > 1000, `hits: ${moved.cork.cacheHits}`);
        assert.equal(moved.cork.cacheMisses, 0, 'every region formed was in the seed');
    });

test('a seed made with other features, another layout or another emitting setting answers'
    + ' nothing', { timeout: 120000 }, async()=>{
    const image = imageOf('crc-x87');
    const cold = await firstIteration(image, null);
    const probed = features();
    /** The engine module, with the features it finds replaced. @param {object} changed */
    const withFeatures = changed=>({ ...engine,
        createEngine: (/** @type {any} */ env)=>engine.createEngine({ ...env,
            features: { ...probed, ...changed } }) });
    const same = await firstIteration(image, await capture(image));
    assert.ok(same.cork.cacheHits > 0, `the same settings: ${same.cork.cacheHits} hits`);
    for (const [what, made, run] of /** @type {[string, HostOptions, HostOptions][]} */ ([
        ['another default NaN',
            { module: withFeatures({ defaultNaNNegative: !probed.defaultNaNNegative }) }, {}],
        // Without tail calls there is no entry hash, and no tier resumed from it.
        ['no tail calls', { module: withFeatures({ tailCalls: false }) }, {}],
        ['another layout', { memorySize: 32 << 20 }, {}],
        // Each setting named on both sides, so a default that moves leaves
        // every case a pair of different settings.
        ['precise, against not', { cork: { precise: true } }, { cork: { precise: false } }],
        ['dispatch, against none', { cork: { dispatch: true } }, { cork: { dispatch: false } }],
        ['no dispatch, against it', { cork: { dispatch: false } }, { cork: { dispatch: true } }],
        ['call targets, against none', { cork: { callTargets: true } },
            { cork: { callTargets: false } }],
        ['no call targets, against them', { cork: { callTargets: false } },
            { cork: { callTargets: true } }],
        ['another trap port', { cork: { trapPort: 0xb078 } }, { cork: { trapPort: 0xb077 } }],
    ]))
    {
        const seeded = await firstIteration(image, await capture(image, made), run);
        assert.equal(seeded.cork.cacheHits, 0, `${what}: no hit`);
        assert.ok(seeded.cork.cacheMisses > 0, `${what}: looked up`);
        assert.equal(seeded.eax, cold.eax, `${what}: the same checksum`);
    }
});

test('a seed made under another precision control answers no x87 region', { timeout: 120_000 },
    async()=>{
        // Double extended (wide), single (narrow), and a test at every
        // rounding from the start (wideFirst off, mixed).
        const extended = x87Program(0x37f);
        const single = x87Program(0x07f);
        const same = await firstIteration(extended, await capture(extended));
        assert.equal(same.eax, (100_000).toString(16));
        assert.ok(same.cork.cacheHits > 0, 'the same control: from the seed');
        const mixed = { cork: { wideFirst: false } };
        const first = { cork: { wideFirst: true } };
        for (const [what, from, made, to, run] of
            /** @type {[string, Uint8Array, HostOptions, Uint8Array, HostOptions][]} */ ([
                ['wide, against narrow', extended, first, single, first],
                ['narrow, against wide', single, first, extended, first],
                ['wide, against mixed', extended, first, extended, mixed],
                ['narrow, against mixed', single, first, single, mixed],
                ['mixed, against wide', extended, mixed, extended, first],
            ]))
        {
            const seeded = await firstIteration(to, await capture(from, made), run);
            assert.equal(seeded.cork.cacheHits, 0, `${what}: no hit`);
            assert.ok(seeded.cork.cacheMisses > 0, `${what}: looked up`);
            assert.equal(seeded.eax, same.eax, `${what}: the same sum`);
        }
    });

test('an empty store\'s first iteration forms and emits what one without a store does',
    { timeout: 120_000 }, async()=>{
        // A lookup answered a turn later let the program run on interpreted
        // and turn other starts hot: crc-x87 formed and emitted two regions,
        // in two modules, where without a store it forms one. Both on the wasm interpreter
        // from the start: the stretch before it is the process's, so the first host alone would
        // run it, and what has run by the time a region is formed decides what it takes in.
        // A slice is cut by its count alone: by the clock too, a busy machine forms at other
        // moments.
        const tier = { cork: { wasmInterpreterAfter: 0, sliceMs: Infinity } };
        for (const name of ['crc-x87', 'fmath-x87', 'game-x87'])
        {
            const image = imageOf(name);
            const host = await hostFor(image, null, tier);
            const eax = await iteration(host);
            const without = host.cork().diagnostics();
            const empty = await firstIteration(image, null, tier);
            assert.equal(empty.eax, eax, name);
            // One made and gone since to a larger one was looked up as well.
            assert.deepEqual([empty.cork.regions, empty.cork.modules, empty.cork.cacheMisses],
                [without.regions, without.modules, without.regions + without.absorbed],
                `${name}: regions, modules`);
        }
    });

test('a program that writes its own code sums the same with an empty store or a seed as with none',
    { timeout: 120_000 }, async()=>{
        // patch-x87 calls a routine that rewrites an immediate of its own
        // before it runs it: a region formed there before a store answers is
        // out of date by the time it would be published.
        const image = imageOf('patch-x87');
        const without = await iteration(await hostFor(image, null));
        const empty = await firstIteration(image, null);
        const seeded = await firstIteration(image, await capture(image));
        assert.equal(empty.eax, without, 'an empty store');
        assert.equal(seeded.eax, without, 'a seed');
    });

test('a code byte changed since the seed was made is translated from the bytes it now holds',
    { timeout: 120_000 }, async()=>{
        const image = imageOf('crc-x87');
        const seed = await capture(image);
        // The CRC's initial value, `mov eax, 0xffffffff` at 0x401101, becomes
        // 0xfffffffe: a region answered from the seed would compute the old sum.
        const changed = image.slice();
        assert.equal(changed[0x102], 0xff);
        changed[0x102] = 0xfe;
        const original = await firstIteration(image, seed);
        const expected = await firstIteration(changed, null);
        const seeded = await firstIteration(changed, seed);
        assert.notEqual(expected.eax, original.eax, 'the change changes the sum');
        assert.equal(seeded.eax, expected.eax, 'the changed code ran, not the seed\'s');
        assert.ok(seeded.cork.cacheMisses > 0, 'the changed region missed');
    });

test('a run that translated, saved and ended gives the next run on the same folder its regions, '
    + 'nothing translated again', { timeout: 120_000 }, async()=>{
    const image = imageOf('load-x87');
    const counted = { cork: { sliceMs: Infinity } };
    const folder = createMemoryDirectory();
    const first = await createDirectoryTranslationStore(folder, 'bench', recordFrames);
    const cold = await hostFor(image, first, counted);
    const sum = await iteration(cold);
    for (let i = 1; i < 3; i++)
    {
        await iteration(cold);
    }
    await cold.cork().flush();
    await first.close();

    const second = await createDirectoryTranslationStore(folder, 'bench', recordFrames);
    const warm = await hostFor(image, second, counted);
    const eax = await iteration(warm);
    const cork = warm.cork().diagnostics();
    assert.equal(eax, sum, 'the program\'s own checksum, as its first iteration had it');
    assert.ok(cork.cacheHits > 1000, `hits: ${cork.cacheHits}`);
    assert.equal(cork.cacheMisses, 0, 'every region formed was kept');
    assert.equal(cork.emitMs, 0, 'nothing emitted');
    assert.equal(second.stats().brokenBy, null);
    await second.close();
});
