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
    { timeout: 240_000 }, ()=>{
        // The profiler draws what it tells, and on a machine with other work a thread's sample can
        // come empty: then the load is run once more, and only what both miss is missing.
        const named = (/** @type {ReturnType<typeof alone>} */ { threads }, /** @type {RegExp} */
            thread, /** @type {RegExp} */ site)=>threads.some(one=>thread.test(one.name)
            && one.sites.some(each=>site.test(each.site)));
        /** @type {[string, RegExp, RegExp][]} */
        const wanted = [['its blocks unpacked', /^engine$/, /^recode .*recode\.js/],
            ['its files read', /^engine$/, /^handler .*files\.js/],
            ['its code translated', /^translator/, / modules\/cork\/src\//]];
        const first = alone(2, 8192, 128);
        assert.ok(first.compiled >= 128, `${first.compiled} regions of the 128 routines and more`);
        assert.ok(first.read > 1 << 20, `${first.read} bytes of the bundle`);
        const missed = wanted.filter(([, thread, site])=>!named(first, thread, site));
        const again = missed.length > 0 ? alone(2, 8192, 128) : first;
        assert.deepEqual(missed.filter(([, thread, site])=>!named(again, thread, site))
            .map(([what])=>what), []);
    });
