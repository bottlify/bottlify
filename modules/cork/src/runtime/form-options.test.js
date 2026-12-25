/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The defaults that are an engine's own (`BY_ENGINE`): under JavaScriptCore's no region holds
 * more blocks than its bound. And no store hands a run regions formed otherwise than it asks.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryTranslationStore } from './cache.js';
import { formOptionsOf, formingKey } from './form-options.js';
import { runtimeSettings } from './settings.js';
import { EXIT_KINDS, REGION_BLOCKS } from '../region.js';
import { machine, translateUntil } from '../testing/seeded-pieces.js';

const CODE = 0x2000;
const ENGINES = [undefined, 'JavaScriptCore'];
const SHORT = runtimeSettings({ engine: 'JavaScriptCore' }).maxRegionBlocks;

test('an engine\'s own defaults stand under what a host asks, and no other engine has any', ()=>{
    const blocksOf = (/** @type {object} */ config)=>runtimeSettings(config).maxRegionBlocks;
    assert.ok(SHORT < REGION_BLOCKS, `${SHORT} blocks`);
    assert.equal(blocksOf({ engine: 'JavaScriptCore', maxRegionBlocks: 64 }), 64);
    assert.deepEqual([{}, { engine: 'V8' }].map(blocksOf), [REGION_BLOCKS, REGION_BLOCKS]);
    assert.deepEqual([{}, { engine: 'V8' }, { engine: 'JavaScriptCore' }]
        .map(config=>runtimeSettings(config).relinkAfter), [16, 16, 0], 'no relink there');
});

test('a region has no more blocks than its engine\'s bound, and is stored for that', async()=>{
    // dec ecx; jz +0: a block each, three hundred of them; hlt.
    const code = [...new Array(300).fill([0x49, 0x74, 0x00]).flat(), 0xf4];
    const store = memoryTranslationStore();
    /** @param {string | undefined} engine */
    const run = async engine=>{
        const m = machine({ store, bundleId: 'test', engine });
        try
        {
            m.write(CODE, code);
            m.runtime.noteHot(CODE, 0, 64);
            await translateUntil(m, ()=>m.runtime.entryOf(CODE) >= 0);
            const { cacheHits } = /** @type {any} */ (m.runtime.diagnostics());
            return { hits: cacheHits, blocks: /** @type {any} */ (m.runtime)
                .recordOf(m.runtime.entryOf(CODE)).blocks };
        }
        finally
        {
            await m.runtime.flush();
        }
    };
    const [usual, short] = [await run(ENGINES[0]), await run(ENGINES[1])];
    assert.deepEqual([usual.hits, short.hits], [0, 0], 'neither had the other\'s');
    // The entry's own function has as much room again past the bound (`formRegion`).
    assert.ok(short.blocks <= 2 * SHORT, `${short.blocks} blocks`);
    assert.ok(usual.blocks > 2 * SHORT, `${usual.blocks} blocks`);
    assert.deepEqual([(await run(ENGINES[1])).hits, (await run(ENGINES[0])).hits], [1, 1]);
});

/** Each setting that shapes a region, by the option it goes into, and a value not its own. */
const SHAPING = Object.entries({ maxBlocks: { maxRegionBlocks: 64 },
    leafCalls: { leafCalls: false },
    leafBytes: { leafBytes: 8 }, formDepth: { formDepth: 0 }, coldReach: { coldReach: 16 },
    helpers: { helpers: false } });

test('a store gives a run no region formed under other settings, whichever it is', async()=>{
    const options = (/** @type {object} */ config)=>/** @type {Record<string, unknown>} */ (
        formOptionsOf(runtimeSettings(config), /** @type {any} */ ({ bits: 32 })));
    assert.deepEqual(SHAPING.map(([name])=>name).sort(),
        Object.keys({ ...options({}), helpers: true }).sort(), 'an option has no case here');
    const store = memoryTranslationStore();
    const own = [{ helpersAlso: [{ name: 'own', does: 'memcpy', code: [0x90, 0xc3] }] },
        ...SHAPING.map(([name, config])=>{
            assert.notEqual(options(config)[name], options({})[name], name);
            return config;
        }), {}];
    /** @param {object} config */
    const hits = async config=>{
        const m = machine({ store, bundleId: 'test', ...config });
        try
        {
            m.write(CODE, [0x49, 0x75, 0xfd, 0xf4]); // L: dec ecx; jnz L; hlt
            m.runtime.noteHot(CODE, 0, 64);
            await translateUntil(m, ()=>m.runtime.entryOf(CODE) >= 0);
            return /** @type {any} */ (m.runtime.diagnostics()).cacheHits;
        }
        finally
        {
            await m.runtime.flush();
        }
    };
    for (const expected of [0, 1])
    {
        for (const config of own)
        {
            assert.equal(await hits(config), expected, JSON.stringify(config));
        }
    }
});

test('a key says in a few letters that a host has functions of its own', ()=>{
    // It stands in every record kept: a host's list of a hundred, written out, was six times
    // the record.
    const layout = /** @type {any} */ ({ bits: 32 });
    const own = Array.from({ length: 100 }, (_, k)=>(
        { name: `own${k}`, does: /** @type {const} */ ('memcpy'), code: [0x90, k, 0xc3] }));
    const keyOf = (/** @type {typeof own} */ helpersAlso)=>formingKey(
        formOptionsOf(runtimeSettings({ helpersAlso }), layout), layout);
    assert.ok(keyOf(own).length < 32, keyOf(own));
    assert.notEqual(keyOf(own), keyOf(own.slice(1)));
    assert.equal(keyOf(own), keyOf(own.map(one=>({ ...one }))));
});

test('long mode\'s ways out share as many groups of stores as the engine has them, and a record'
    + ' of another number is another key', ()=>{
    const layout = /** @type {any} */ ({ bits: 64 });
    const of = (/** @type {object} */ config)=>{
        const options = formOptionsOf(runtimeSettings(config), layout);
        return { kinds: options.exitKinds, key: formingKey(options, layout) };
    };
    const [usual, safari, asked] = [{}, { engine: 'JavaScriptCore' },
        { engine: 'JavaScriptCore', longExitKinds: 5 }].map(of);
    assert.deepEqual([usual.kinds, safari.kinds, asked.kinds], [EXIT_KINDS, 2, 5]);
    assert.equal(usual.key, '');
    assert.equal(new Set([usual, safari, asked].map(({ key })=>key)).size, 3);
    assert.equal('exitKinds' in formOptionsOf(runtimeSettings({}),
        /** @type {any} */ ({ bits: 32 })), false, 'a 32-bit region has the one number');
});
