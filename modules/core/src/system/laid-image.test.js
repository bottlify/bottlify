/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bodiesFile } from './laid-image.js';

const PLACE = { space: 'blocks', prefix: 'f/', firstBlock: 0, blockSize: 16, size: 64 };

test('who waits for a body fetched again is woken by its refusal, not by a commit alone',
    { timeout: 10000 }, async()=>{
        /** @type {string[]} */
        const asked = [];
        /** @type {string | null} */
        let why = null;
        let refuse = ()=>{};
        const file = bodiesFile({
            with: ()=>undefined,
            // The commit of a body that was refused: it never comes.
            waitForAsync: ()=>new Promise(()=>{}),
        }, PLACE, name=>{
            asked.push(name);
            return why ?? new Promise(resolve=>{
                refuse = ()=>resolve(undefined);
            });
        });
        assert.equal(file.read(20, new Uint8Array(4)), false);
        const arrival = file.arrival?.();
        why = 'the bundle did not answer';
        refuse();
        assert.equal(await arrival, false, 'over, and not here: looked at again');
        assert.equal(file.read(20, new Uint8Array(4)), false);
        assert.equal(file.arrival?.(), why, 'and then why');
        assert.deepEqual(asked, ['f/1', 'f/1']);
    });

test('who waits for a body fetched again is woken by its commit before the fetch is over',
    { timeout: 10000 }, async()=>{
        const file = bodiesFile({ with: ()=>undefined, waitForAsync: ()=>Promise.resolve(true) },
            PLACE, ()=>new Promise(()=>{}));
        file.read(0, new Uint8Array(4));
        assert.equal(await file.arrival?.(), true);
    });

test('one wait brings back every body the reads before it missed, each once', ()=>{
    /** @type {string[]} */
    const asked = [];
    const file = bodiesFile({ with: (key, read)=>(asked.includes(key)
        ? read(new Uint8Array(PLACE.blockSize)) : undefined) }, PLACE, name=>{
        asked.push(name);
        return true;
    });
    const all = new Uint8Array(PLACE.size);
    assert.equal(file.read(0, all), false);
    assert.equal(file.read(0, all), false);
    assert.equal(file.wait?.(), true);
    assert.equal(asked.length, Math.ceil(PLACE.size / PLACE.blockSize));
    assert.ok(asked.length > 1 && new Set(asked).size === asked.length);
    assert.equal(file.read(0, all), true, 'all of it here');
    assert.equal(file.wait?.(), false, 'nothing missing: a wait is for something else');
});

test('a body that cannot come says why, and is not asked for again by the next wait', ()=>{
    const file = bodiesFile({ with: ()=>undefined }, PLACE, ()=>'the bundle did not answer');
    file.read(0, new Uint8Array(PLACE.size));
    assert.equal(file.wait?.(), 'the bundle did not answer');
    assert.equal(file.wait?.(), false);
});
