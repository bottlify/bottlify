/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The defaults that are an engine's own (`BY_ENGINE`): under JavaScriptCore's no region holds
 * more blocks than its bound, and no store hands one engine the regions cut for the other.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryTranslationStore } from './cache.js';
import { runtimeSettings } from './settings.js';
import { REGION_BLOCKS } from '../region.js';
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
        .map(config=>runtimeSettings(config).relinkAfter), [160, 160, 0], 'no relink there');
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
