/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CASES, wrongWith } from './http-gate.mjs';

test('a request is right that the program read the answer of and the server was asked once', ()=>{
    const led = /** @type {import('./http-gate.mjs').Case} */ (
        CASES.find(one=>one.asked.length === 2));
    const ran = { at: 0, code: led.code, losses: [] };
    assert.equal(wrongWith(led, ran, led.asked), null);
    assert.match(String(wrongWith(led, { ...ran, code: 12029 }, led.asked)), /exited with 12029/);
    assert.match(String(wrongWith(led, ran, led.asked.slice(1))), /the server was asked/);
    assert.equal(wrongWith(led, undefined, []), 'did not run');
    assert.equal(wrongWith(led, { at: 0, error: 'TypeError: gone' }, []), 'TypeError: gone');
});

test('a request that failed has to be said to be a loss', ()=>{
    const gone = /** @type {import('./http-gate.mjs').Case} */ (CASES.find(one=>one.gone));
    const ran = { at: 0, code: gone.code, losses: ['HTTP transport failed: 502'] };
    assert.equal(wrongWith(gone, ran, []), null);
    assert.match(String(wrongWith(gone, { ...ran, losses: [] }, [])), /no loss/);
});
