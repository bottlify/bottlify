/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../../tools/fixtures/allocation.mjs';
import { createDeviceAnswers } from './device-answers.js';

const NEVER = new Promise(()=>{});
const passes = (/** @type {number} */ ms)=>new Promise(resolve=>setTimeout(resolve, ms));

test('an answer and a refusal come through, and nothing is owed after', async()=>{
    const answers = createDeviceAnswers({ device: {} });
    assert.equal(await answers.of(Promise.resolve(7), 'a number'), 7);
    await assert.rejects(answers.of(Promise.reject(new Error('no')), 'a number'), /^Error: no$/);
    assert.equal(answers.owed(), 0);
});

test('a lost device refuses all it owes and all it is asked for after', async()=>{
    const answers = createDeviceAnswers({
        device: { lost: Promise.resolve({ reason: 'unknown', message: 'a hung GPU' }) } });
    await assert.rejects(answers.of(NEVER, 'a pipeline'),
        /the GPU was lost before a pipeline came: a hung GPU/);
    await assert.rejects(answers.of(Promise.resolve(1), 'a count'), /lost before a count came/);
    assert.equal(answers.owed(), 0);
});

test('a device the host destroyed refuses nothing: the run ends', async()=>{
    const answers = createDeviceAnswers({
        device: { lost: Promise.resolve({ reason: 'destroyed' }) } });
    let settled = false;
    answers.of(NEVER, 'a pipeline').then(()=>settled = true, ()=>settled = true);
    await passes(10);
    assert.equal(settled, false);
});

test('an answer owed for long is said once, with what it is; one that came is not', async()=>{
    /** @type {string[]} */
    const said = [];
    const answers = createDeviceAnswers({ device: {}, say: detail=>said.push(detail), after: 60 });
    await answers.of(passes(20), 'a quick one');
    await passes(80);
    assert.deepEqual(said, []);
    answers.of(NEVER, 'a pipeline');
    answers.of(NEVER, 'a count');
    await passes(200);
    assert.equal(said.length, 1);
    assert.match(said[0], /owed a pipeline for .* 1 answers more/);
    answers.of(NEVER, 'another');
    await passes(100);
    assert.equal(said.length, 1);
});

test('a thread that was busy is not a GPU that owes', async()=>{
    /** @type {string[]} */
    const said = [];
    const answers = createDeviceAnswers({ device: {}, say: detail=>said.push(detail), after: 50 });
    /** @type {(value: number) => void} */
    let answer = ()=>{};
    const asked = answers.of(new Promise(resolve=>{
        answer = resolve;
    }), 'a pipeline');
    // The answer is there, behind the timer, once the thread is its own again.
    setTimeout(()=>setTimeout(answer, 0, 1), 0);
    const until = performance.now() + 1300;
    while (performance.now() < until);
    await asked;
    await passes(200);
    assert.deepEqual(said, []);
});

test('what is asked at every frame is said when one is owed for long, and not while they come',
    async()=>{
        /** @type {string[]} */
        const said = [];
        const answers = createDeviceAnswers({ device: {}, say: detail=>said.push(detail),
            after: 60 });
        const ends = answers.counted('the end of a frame');
        // Always one or two owed, and none for long.
        ends.asked();
        for (let frame = 0; frame < 12; frame++)
        {
            ends.asked();
            await passes(15);
            ends.answered();
        }
        assert.deepEqual(said, []);
        await passes(200);
        assert.equal(said.length, 1);
        assert.match(said[0], /owed the end of a frame for .* 0 answers more/);
    });

test('what is asked at every frame by number makes nothing a frame', async()=>{
    const ends = createDeviceAnswers({ device: {} }).counted('the end of a frame');
    const made = await bytesPerCall(()=>{
        ends.asked();
        ends.answered();
    });
    assert.ok(made < 2, `${made} bytes a frame`);
});

test('one asked by number and owed for long is said, and one answered is not', async()=>{
    /** @type {string[]} */
    const said = [];
    const answers = createDeviceAnswers({ device: {}, say: detail=>said.push(detail), after: 40 });
    const idle = answers.counted('an idle one');
    idle.asked();
    idle.answered();
    await passes(100);
    assert.deepEqual(said, []);
    answers.counted('the end of a frame').asked();
    await passes(150);
    assert.equal(said.length, 1);
    assert.match(said[0], /owed the end of a frame for .* 0 answers more/);
});
