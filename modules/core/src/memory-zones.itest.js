/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run's report is its account and what the account does not count
 * (`memory-zones.js`): the guest's by what the program took, not by its RAM,
 * the run's cache once, and a pool nothing measured said so rather than
 * counted as nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeBottle, describeRunPlaces } from '../../../tools/lib/run-report.mjs';
import { createApp } from './app.js';
import { NOT_MEASURED } from './memory-zones.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

test('a run given two gigabytes of RAM holds what its program took, the report summing to it',
    { timeout: 60000 }, async t=>{
        // mov ecx, 1000000; L: inc eax; dec ecx; jnz L; push 0; call [ExitProcess]
        const loop = [0xb9, ...u32(1_000_000), 0x40, 0x49, 0x75, 0xfc];
        const executable = buildExe({
            imports: { 'KERNEL32.dll': ['ExitProcess'] },
            codeSize: 0x20,
            code: ({ iat })=>[...loop, 0x6a, 0x00, 0xff, 0x15, ...u32(iat('ExitProcess'))],
        });
        const app = await createApp({ executable,
            memorySize: 2 * 1024 * 1024 * 1024,
            // The one that keeps its translations in the run's cache.
            cork: { config: { emitRust: false } } });
        t.after(()=>app.dispose());
        assert.equal(await app.run(), 0);

        const report = await app.report();
        /** @param {string} name */
        const table = name=>report.diagnostics.find((/** @type {{ name: string }} */ one)=>
            one.name === name);
        // What the bottle holds, as a page can ask it of an engine in a worker: plain data, every
        // page of the memory somebody's.
        const { runCache, runPlaces } = JSON.parse(JSON.stringify(report));
        assert.match(describeBottle(runPlaces, runCache), /the programs' frames [1-9]/);
        assert.match(describeRunPlaces(runPlaces), /by name .*tables [1-9]/);
        assert.ok(runCache.given.bytes > 0 && runPlaces.ranges.length <= 16);
        const { free, frames, cache, taken, placed } = runPlaces;
        assert.ok(free + frames + cache + taken + placed <= 2 ** 31);
        const zones = table('zones');
        assert.ok(zones, 'the zones\' sums are in the report');
        assert.equal(report.diagnostics.at(-1).name, 'zones', 'last, over every other table');
        const { guest, translation } = zones.metrics.zones;
        const { account, tab, notAccounted, total } = zones.metrics;
        // The image, its stacks and a few heap blocks: megabytes of the RAM's
        // two gigabytes, every pool measured.
        assert.deepEqual(guest.notMeasured, []);
        assert.ok(guest.pools['app.images'] >= 0x1000, `image ${guest.pools['app.images']}`);
        assert.ok(guest.pools['app.mainStack'] >= 0x10000);
        assert.ok(guest.pools['app.heap'] > 0, 'the runtime\'s own blocks');
        assert.equal(typeof guest.pools['kernel.stacks'], 'number');
        assert.ok(guest.accounted > 0 && guest.accounted < 64 * 1024 * 1024,
            `guest ${guest.accounted}`);
        assert.ok(translation.pools['cpu.tables'] > 0, 'the engine\'s tables are measured');
        const modules = translation.pools['cpu.modules'];
        assert.ok(modules > 0 || translation.notMeasured.includes('cpu.modules'),
            `the translator's modules are measured or said not to be, never nothing: ${modules}`);
        assert.equal(notAccounted['graphics.engine'], NOT_MEASURED);
        assert.ok(account.kinds.cache > 0, 'the run\'s cache, a kind of the account');
        assert.equal(Object.values(account.kinds).reduce((/** @type {number} */ sum, bytes)=>sum
            + /** @type {number} */ (bytes), 0), account.used, 'the kinds sum to the account');
        assert.ok(!Object.keys(notAccounted).some(key=>key.endsWith('.cache')),
            'the cache is not counted again outside the account');
        assert.ok(tab.kinds.engine > 0, 'the engine\'s parts, a kind of the tab\'s account');
        assert.equal(tab.kinds.translation, translation.accounted);
        assert.ok(total >= account.used + tab.used);
        assert.equal(typeof NOT_MEASURED, 'string');
    });
