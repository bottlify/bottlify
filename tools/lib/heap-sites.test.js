/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { heapSites, sampledAs, siteLines } from './heap-sites.mjs';

let ids = 0;
/**
 * A node of V8's sampling heap profile.
 * @param {string} functionName @param {string} url @param {number} line  from 1; 0 for a built-in
 * @param {number} selfSize @param {any[]} [children]
 */
const node = (functionName, url, line, selfSize, children = [])=>({ id: ++ids, selfSize, children,
    callFrame: { functionName, url, lineNumber: line - 1, columnNumber: 0 } });

/** The profile of `head`, a sample for each node that made anything. @param {any} head */
const profileOf = head=>{
    /** @type {any[]} */
    const samples = [];
    const walk = (/** @type {any} */ one)=>{
        if (one.selfSize > 0)
        {
            samples.push({ nodeId: one.id, size: one.selfSize, ordinal: samples.length });
        }
        one.children.forEach(walk);
    };
    walk(head);
    return { head, samples };
};

const FILE = 'http://127.0.0.1:8080/modules/core/src/a.js';

test('a built-in\'s bytes, and those a built-in it called made, are its JS caller\'s', ()=>{
    const { total, sites } = heapSites(profileOf(node('(root)', '', 0, 0, [
        node('ready', FILE, 10, 100, [
            node('filter', '', 0, 40, [node('slice', '', 0, 5)]),
            node('now', 'node:internal/perf/performance', 137, 16),
        ]),
    ])));
    assert.equal(total, 161);
    assert.equal(sites.length, 1);
    assert.equal(sites[0].site, 'ready modules/core/src/a.js:10');
    assert.equal(sites[0].bytes, 161);
    assert.equal(sites[0].samples, 4);
    assert.deepEqual(sites[0].via, [['filter', 40], ['now', 16], ['slice', 5]]);
});

test('a linked package is named by its package.json, whatever its folder; a wasm module by no hash',
    t=>{
        const folder = mkdtempSync(join(tmpdir(), 'heap-sites-'));
        t.after(()=>rmSync(folder, { recursive: true }));
        mkdirSync(join(folder, 'cellar-2/src'), { recursive: true });
        writeFileSync(join(folder, 'cellar-2/package.json'), '{ "name": "@bottlify/cellar" }');
        const sites = (/** @type {string} */ url)=>heapSites(profileOf(node('(root)', '', 0, 0, [
            node('wait', url, 9, 8)]))).sites.map(one=>one.site);
        assert.deepEqual(sites(pathToFileURL(join(folder, 'cellar-2/src/bell.js')).href),
            ['wait cellar/src/bell.js:9']);
        assert.deepEqual(sites('http://127.0.0.1:8080/packages/@bottlify/cellar/src/bell.js?v=1'),
            ['wait cellar/src/bell.js:9'], 'as a page is served it');
        assert.match(sites(pathToFileURL(join(folder, 'loose/src/bell.js')).href)[0],
            /^wait \.\.\/.*loose\/src\/bell\.js:9$/, 'one of no package lies where it lies');
        assert.deepEqual(sites('wasm://wasm/37fc74da'), ['wait wasm:9']);
    });

test('one function reached from two callers is one site, its callers apart', ()=>{
    const { sites } = heapSites(profileOf(node('(root)', '', 0, 0, [
        node('one', FILE, 1, 0, [node('make', FILE, 20, 30)]),
        node('two', FILE, 5, 0, [node('forEach', '', 0, 0, [node('make', FILE, 20, 50)])]),
    ])));
    assert.deepEqual(sites.map(({ site, bytes })=>[site, bytes]),
        [['make modules/core/src/a.js:20', 80]]);
    assert.deepEqual(sites[0].callers,
        [['two modules/core/src/a.js:5', 50], ['one modules/core/src/a.js:1', 30]]);
});

test('what no JS function reached is said so, not given to one', ()=>{
    const { sites } = heapSites(profileOf(node('(root)', '', 0, 0, [
        node('(V8 API)', '', 0, 64)])));
    assert.equal(sites[0].site, '(no JS caller)');
    assert.deepEqual(sites[0].via, [['(V8 API)', 64]]);
});

test('boxed numbers are told from objects where the interval says them apart', ()=>{
    const numbers = (/** @type {number[]} */ sizes, /** @type {number} */ interval)=>
        heapSites(profileOf(node('(root)', '', 0, 0, sizes.map(size=>
            node(`made${size}`, FILE, 7, sampledAs(size, interval))))), { interval })
            .sites.filter(one=>one.numbers !== 0)
            .map(one=>[one.site.split(' ')[0], one.numbers === null ? null : 'numbers']);
    assert.deepEqual(numbers([16, 24, 40, 536], 1064), [['made16', 'numbers']]);
    // Compressed pointers: 16 bytes are an object of one field.
    assert.deepEqual(numbers([12, 16, 28], 32768), [['made12', 'numbers']]);
    // At 512 an object of 24 bytes says the same as a number, 528.
    assert.deepEqual(numbers([16, 40], 512), [['made16', null], ['made40', null]]);
});

test('V8 says a boxed number\'s size as sampledAs has it', async()=>{
    const session = new Session();
    session.connect();
    const kept = [0, {}];
    const boxes = (/** @type {number} */ n)=>{
        for (let i = 0; i < n; i++)
        {
            kept[i & 1] = Math.sqrt(i + 0.5);
        }
    };
    boxes(1000);
    await session.post('HeapProfiler.startSampling', { samplingInterval: 1064,
        includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
    boxes(200000);
    const { profile } = await session.post('HeapProfiler.stopSampling');
    session.disconnect();
    const site = heapSites(profile, { interval: 1064 }).sites
        .find(one=>one.site.startsWith('boxes '));
    assert.ok(site?.numbers && site.numbers > 0.95 * site.bytes,
        `${site?.numbers} of ${site?.bytes} bytes`);
});

test('a stand-in\'s bytes and those of what it called are left out when asked', ()=>{
    const { total, sites } = heapSites(profileOf(node('(root)', '', 0, 0, [
        node('draw', FILE, 3, 100, [node('record', 'http://h/fake-device.fixture.js', 5, 400,
            [node('push', '', 0, 30), node('back', FILE, 9, 20)])])])),
    { without: /fake-device\.fixture\.js$/ });
    assert.equal(total, 100);
    assert.deepEqual(sites.map(({ site })=>site), ['draw modules/core/src/a.js:3']);
});

test('what only node has is left out when asked, not what it called or did for us', ()=>{
    const { sites } = heapSites(profileOf(node('(root)', '', 0, 0, [
        node('processImmediate', 'node:internal/timers', 5, 64, [node('turn', FILE, 3, 100,
            [node('promiseInitHook', 'node:internal/async_hooks', 137, 16, [
                node('set', '', 0, 400)]), node('push', '', 0, 24),
            // A browser's streams make nothing on this heap but what they hand over.
            node('pull', 'node:internal/webstreams/readablestream', 9, 300, [
                node('withResolvers', '', 0, 50)]),
            // A browser's TextDecoder makes the string as well: the caller asked for it.
            node('decode', 'node:internal/encoding', 400, 30, [node('utf8', '', 0, 6)])])])])),
    { host: false });
    assert.deepEqual(sites.map(({ site, bytes })=>[site, bytes]),
        [['turn modules/core/src/a.js:3', 160]]);
});

test('bytes a second and a frame come from the window, and are not measured without one', ()=>{
    const found = heapSites(profileOf(node('(root)', '', 0, 0, [node('step', FILE, 7, 4096)])));
    const measured = siteLines(found, { seconds: 2, frames: 4 }).join('\n');
    assert.match(measured, /4096 bytes, 2048 a second, 1024 a frame/);
    assert.match(measured, /100\.0% +1024 +\? +1 +step modules\/core\/src\/a\.js:7/);
    const unknown = siteLines(found, {}).join('\n');
    assert.match(unknown, /a second not measured.*a frame not measured/);
    // No frame was presented in the window: a division by it says nothing.
    assert.match(siteLines(found, { seconds: 2, frames: 0 }).join('\n'), /a frame not measured/);
});

test('a profile that is not one is an error, and one without a sample says so, not zero', ()=>{
    assert.throws(()=>heapSites({ nodes: [], samples: [] }), /not a sampling heap profile/);
    assert.deepEqual(siteLines(heapSites(profileOf(node('(root)', '', 0, 0))), { seconds: 1 }),
        ['not measured: no allocation was sampled']);
});
