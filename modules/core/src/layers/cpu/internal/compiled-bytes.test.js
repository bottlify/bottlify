/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openAccount } from '@bottlify/cellar';
import { claimRunHolder, releaseRunHolder } from '../../cache/account.js';
import { testAccount } from '../testing.fixture.js';
import { createCompiledBytes } from './compiled-bytes.js';

const MIB = 2 ** 20;
const STARTS = { room: (/** @type {number} */ used, /** @type {number} */ room)=>used / room };

test('what every executor and process of a run had compiled is one count', ()=>{
    const run = testAccount();
    const [one, other] = [claimRunHolder(run), claimRunHolder(run)];
    const executors = [one, one, other].map(holder=>createCompiledBytes(run, holder));
    executors.forEach((executor, i)=>executor.take((i + 1) * MIB));
    assert.equal(executors[0].used(), MIB, 'the others are seen at the next look');
    executors.forEach(executor=>executor.look(STARTS, 12 * MIB));
    assert.deepEqual(executors.map(executor=>executor.used()), [6 * MIB, 6 * MIB, 6 * MIB]);
    assert.equal(executors[0].wanted(), 0.5, 'what decides is told of all of it');
    executors[0].take(6 * MIB);
    assert.equal(executors[0].wanted(), 1, 'and of what is made before the next look');
    executors[0].give(6 * MIB);
    executors[1].give(MIB);
    executors[2].end();
    executors[0].look(STARTS, 12 * MIB);
    assert.equal(executors[0].used(), 2 * MIB);
    releaseRunHolder(run, one);
    executors[0].look(STARTS, 12 * MIB);
    assert.equal(executors[0].used(), 0, 'a process that is gone has none');
});

test('a process held back hears of what another let go of, compiling nothing itself', ()=>{
    const run = testAccount();
    const [one, other] = [claimRunHolder(run), claimRunHolder(run)]
        .map(holder=>createCompiledBytes(run, holder));
    const decides = { room: (/** @type {number} */ used)=>1 + used };
    one.take(MIB);
    other.take(4 * MIB);
    one.look(decides, 5 * MIB);
    other.give(4 * MIB);
    for (let looks = 0; looks < 64; looks++)
    {
        one.look(decides, 5 * MIB);
    }
    assert.equal(one.used(), MIB);
});

test('a module collected after its executor ended is given back once', ()=>{
    const run = testAccount();
    const compiled = createCompiledBytes(run, claimRunHolder(run));
    compiled.take(MIB);
    compiled.end();
    compiled.give(MIB);
    compiled.end();
    assert.equal(openAccount(run.code).figures().used, 0);
});
