/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { alone, apart } from './load-garbage.mjs';

test('two loads tell what a start makes from what each megabyte does, by thread and site', ()=>{
    /** @param {number} megabytes @param {Record<string, Record<string, number>>} threads */
    const load = (megabytes, threads)=>/** @type {any} */ ({ megabytes, threads:
        Object.entries(threads).map(([name, sites])=>({ name,
            total: Object.values(sites).reduce((sum, bytes)=>sum + bytes, 0),
            sites: Object.entries(sites).map(([site, bytes])=>({ site, bytes, via: [] })) })) });
    const [engine, late] = apart(load(2, { engine: { read: 120, begin: 1000 } }),
        load(6, { late: { met: 60 }, engine: { read: 320, begin: 1000 } }));
    assert.deepEqual([engine.name, engine.each, engine.start], ['engine', 50, 1020]);
    assert.deepEqual(engine.sites.map(({ site, each, start })=>[site, each, start]),
        [['read', 50, 20], ['begin', 0, 1000]]);
    assert.deepEqual([late.name, late.each, late.start], ['late', 15, -30],
        'a thread the shorter load had none of');
});

test('a load is counted on the engine\'s thread and the translator\'s, all of it read',
    { timeout: 120_000 }, ()=>{
        const { threads, compiled, read } = alone(2, 8192, 128);
        const engine = threads.find(({ name })=>name === 'engine');
        const translator = threads.find(({ name })=>name.startsWith('translator'));
        assert.ok(compiled >= 128, `${compiled} regions of the 128 routines and more`);
        assert.ok(read > 1 << 20, `${read} bytes of the bundle`);
        assert.ok(engine?.sites.some(({ site })=>/^recode .*recode\.js/.test(site)),
            'its blocks unpacked');
        assert.ok(engine?.sites.some(({ site })=>/^handler .*files\.js/.test(site)),
            'its files read');
        assert.ok(translator?.sites.some(({ site })=>/ modules\/cork\/src\//.test(site)),
            'its code translated');
    });
