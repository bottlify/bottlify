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
import { createCodeReckoning } from './code-reckoning.js';
import { createCompiledBytes } from './compiled-bytes.js';

const MIB = 2 ** 20;
/** What a byte of wasm is reckoned to make as it is made, and warm. */
const COLD = 2.5, WARM = 4.15;
const STARTS = { room: (/** @type {number} */ used, /** @type {number} */ room)=>used / room };
/** @param {import('../../cache/account.js').RunAccounts} run @param {number} holder */
const countOf = (run, holder)=>createCompiledBytes(run, holder, createCodeReckoning());
/** Nearly so many bytes: an account counts by whole units.
 * @param {number} bytes @param {number} wanted */
const about = (bytes, wanted)=>assert.ok(Math.abs(bytes - wanted) < 2 ** 16, `${bytes} ${wanted}`);

test('what every executor and process of a run had compiled is one count', ()=>{
    const run = testAccount();
    const [one, other] = [claimRunHolder(run), claimRunHolder(run)];
    const executors = [one, one, other].map(holder=>countOf(run, holder));
    const born = executors.map((executor, i)=>executor.take((i + 1) * MIB, 0));
    about(executors[0].used(), COLD * MIB);
    const look = ()=>executors.forEach(executor=>executor.look(STARTS, 30 * MIB, 0));
    look();
    executors.forEach(executor=>about(executor.used(), 6 * COLD * MIB));
    assert.ok(Math.abs(executors[0].wanted() - 0.5) < 0.01, 'what decides is told of all of it');
    const more = executors[0].take(6 * MIB, 0);
    assert.ok(Math.abs(executors[0].wanted() - 1) < 0.01, 'and of what is made before a look');
    executors[0].give(6 * MIB, more);
    executors[1].give(MIB, born[1]);
    executors[2].end();
    look();
    about(executors[0].used(), 2 * COLD * MIB);
    releaseRunHolder(run, one);
    look();
    assert.equal(executors[0].used(), 0, 'a process that is gone has none');
});

test('what runs on takes more of the room, and gives all of it back once collected', ()=>{
    const compiled = countOf(testAccount(), 0);
    const born = compiled.take(MIB, 1000);
    compiled.look(STARTS, 30 * MIB, 100_000);
    const some = compiled.used();
    assert.ok(some > COLD * MIB && some < WARM * MIB, `${some}`);
    compiled.look(STARTS, 30 * MIB, 1e9);
    about(compiled.used(), WARM * MIB);
    compiled.give(MIB, born);
    about(compiled.used(), 0);
});

test('a process held back hears of what another let go of, compiling nothing itself', ()=>{
    const run = testAccount();
    const [one, other] = [claimRunHolder(run), claimRunHolder(run)]
        .map(holder=>countOf(run, holder));
    const decides = { room: (/** @type {number} */ used)=>1 + used };
    one.take(MIB, 0);
    const born = other.take(4 * MIB, 0);
    one.look(decides, 5 * MIB, 0);
    other.give(4 * MIB, born);
    for (let looks = 0; looks < 64; looks++)
    {
        one.look(decides, 5 * MIB, 0);
    }
    about(one.used(), COLD * MIB);
});

test('a module collected after its executor ended is given back once', ()=>{
    const run = testAccount();
    const compiled = countOf(run, claimRunHolder(run));
    const born = compiled.take(MIB, 0);
    compiled.end();
    compiled.give(MIB, born);
    compiled.end();
    assert.equal(openAccount(run.code).figures().used, 0);
});
