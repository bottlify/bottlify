/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchToSave } from './fetch-to-save.js';

/** Lets what is settled be heard. */
const settle = ()=>new Promise(resolve=>setImmediate(resolve));

test('once a run ended its fetches are waited for 20 s together, one under way or asked later',
    async t=>{
        t.mock.timers.enable({ apis: ['setTimeout'] });
        let now = 0;
        t.mock.method(performance, 'now', ()=>now);
        const pass = async(/** @type {number} */ ms)=>{
            now += ms;
            t.mock.timers.tick(ms);
            await settle();
        };
        let asked = 0;
        const hangs = fetchToSave(()=>{
            asked++;
            return new Promise(()=>{});
        });
        /** @type {string[]} */
        const failed = [];
        const ask = ()=>void hangs.fetch([]).catch(e=>failed.push(e.message));
        ask();
        await pass(60_000);
        assert.deepEqual(failed, [], 'a program that runs waits as long as it takes');
        hangs.end();
        await pass(12_000);
        ask();
        await pass(7_999);
        assert.equal(failed.length, 0);
        await pass(1);
        assert.equal(failed.length, 2, 'both at the one bound');
        assert.match(failed[0], /the run ended/);
        await pass(6000);
        ask();
        await pass(0);
        assert.deepEqual([failed.length, asked], [3, 3], 'and none after it waits');
    });

test('after a refusal none is asked for 5 s, and one that answers in time is no failure',
    async t=>{
        let now = 0;
        t.mock.method(performance, 'now', ()=>now);
        let asked = 0;
        let offline = true;
        const save = fetchToSave(async()=>{
            asked++;
            if (offline)
            {
                throw new Error('offline');
            }
        });
        await assert.rejects(save.fetch([]), /offline/);
        offline = false;
        now = 4999;
        await assert.rejects(save.fetch([]), /offline/);
        assert.equal(asked, 1);
        now = 5000;
        await save.fetch([]);
        save.end();
        now = 100_000;
        await save.fetch([]);
        assert.equal(asked, 3, 'what is at hand is had after the bound too');
    });
