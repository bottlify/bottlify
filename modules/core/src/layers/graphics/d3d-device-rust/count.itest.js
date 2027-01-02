/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One count of references, in a word the program's AddRef and Release move: the crate's answers are
 * those of a count of its own, and it loses none that another thread takes or gives back meanwhile.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { world } from './memory.fixture.js';

const MANAGED = 1;
const TEXTURE = 3;
const SET_TEXTURE = 65;
const GET_TEXTURE = 64;

/** What the guest's routines do to a count above zero, as often as asked. */
const ROUTINES = `
    const { workerData, parentPort } = require('node:worker_threads');
    const { memory, at, turn, times } = workerData;
    const words = new Int32Array(memory.buffer);
    const move = by=>{
        for (;;)
        {
            const was = Atomics.load(words, at);
            if (by > 0 ? was === 0 : was < 2) return false;
            if (Atomics.compareExchange(words, at, was, was + by) === was) return true;
        }
    };
    Atomics.store(words, turn, 1);
    Atomics.notify(words, turn);
    let taken = 0;
    for (let k = 0; k < times; k++)
    {
        if (taken < 3 && (k & 1) === 0) taken += move(1) ? 1 : 0;
        else if (taken > 0) taken -= move(-1) ? 1 : 0;
    }
    // One that was lost leaves no more to give back: said, not waited for.
    while (taken > 0 && move(-1)) taken--;
    Atomics.store(words, turn, 2);
    Atomics.notify(words, turn);
    parentPort.postMessage(taken);
`;

for (const wide of [false, true])
{
    const bits = wide ? 64 : 32;
    /** @param {import('node:test').TestContext} t */
    const stand = async t=>{
        const env = await world(wide, { devices: 2, blocks: 4 }, 4096);
        t.after(env.close);
        const { engine, frame } = env;
        const view = new DataView(frame.buffer, frame.byteOffset, frame.length);
        /** @param {number} offset @returns {[number, number]} */
        const place = offset=>[(frame.byteOffset + offset) >>> 0,
            Math.floor((frame.byteOffset + offset) / 2 ** 32)];
        const word = (/** @type {number} */ offset)=>view.getUint32(offset, true);
        const device = (/** @type {number} */ at)=>{
            assert.equal(engine.create(9, 0, 64, ...place(at)), 0);
            return word(at);
        };
        const texture = (/** @type {number} */ id)=>{
            assert.equal(engine.resource(id, TEXTURE, MANAGED, ...place(16)), 0);
            return word(16);
        };
        /** @param {number} id @param {number} number @param {number | null} offset */
        const keep = (id, number, offset)=>{
            const [lo, hi] = offset === null ? [0, 0] : place(offset);
            return engine.countAt(id, number, lo, hi);
        };
        return { ...env, place, word, view, device, texture, keep };
    };

    test(`${bits} bits: a count in the program's word answers as one of the crate's own`,
        async t=>{
            const on = await stand(t);
            const { engine, word, keep } = on;
            const [apart, own] = [on.device(0), on.device(0)];
            let [there, here] = [0, 0];
            const begin = ()=>{
                [there, here] = [on.texture(apart), on.texture(own)];
                assert.equal(keep(apart, there, 256), 0);
            };
            begin();
            assert.equal(keep(apart, 0, 260), 0);
            const rng = random(bits);
            let zeros = 0;
            let ends = 0;
            for (let turn = 0; turn < 4000; turn++)
            {
                const pick = Math.floor(rng() * 8) - 3;
                const both = (/** @type {(id: number, number: number) => number} */ call)=>{
                    const answers = [call(apart, there), call(own, here)];
                    assert.equal(answers[0], answers[1], `turn ${turn}, ${pick}`);
                    return answers[0];
                };
                // A getter takes one each time it has something to answer.
                if (pick < 2)
                {
                    // No program calls AddRef on what it let go of.
                    const slot = pick === 0 && word(256) > 0 ? 1 : 2;
                    word(256) > 0 && both((id, number)=>engine.object(id, number, slot));
                }
                else if (pick < 4)
                {
                    both((id, number)=>engine.device(id, SET_TEXTURE, 0, pick === 2 ? number : 0));
                }
                else
                {
                    const [a, b] = [apart, own].map(id=>{
                        assert.equal(engine.device(id, GET_TEXTURE, 0, 0, 0, ...on.place(20)), 0);
                        return word(20);
                    });
                    assert.equal(a === 0, b === 0);
                }
                const lives = engine.counts(own, here, ...on.place(32)) === 0;
                assert.equal(engine.counts(apart, there, ...on.place(40)) === 0, lives,
                    `turn ${turn}: both live or neither`);
                if (!lives)
                {
                    ends++;
                    begin();
                    continue;
                }
                assert.deepEqual([word(40), word(44)], [word(32), word(36)], `turn ${turn}`);
                assert.equal(word(256), word(32), `turn ${turn}`);
                zeros += word(256) === 0 ? 1 : 0;
            }
            // And the devices', which a first reference and a last one move.
            assert.equal(engine.device(own, 1), engine.device(apart, 1));
            assert.ok(zeros > 100 && ends > 100, `let go of and bound ${zeros}, ended ${ends}`);
        });

    test(`${bits} bits: another thread's references are none of them lost`, async t=>{
        const on = await stand(t);
        const { engine, word, keep, run, frame } = on;
        const id = on.device(0);
        const number = on.texture(id);
        assert.equal(keep(id, number, 256), 0);
        assert.equal(keep(id, 0, 260), 0);
        const held = word(260);
        const at = (frame.byteOffset + 256) / 4;
        const turn = (frame.byteOffset + 512) / 4;
        const words = new Int32Array(run.memory.buffer);
        const worker = new Worker(ROUTINES, { eval: true,
            workerData: { memory: run.memory, at, turn, times: 5_000_000 } });
        const ended = new Promise(resolve=>worker.once('message', resolve));
        await /** @type {any} */ (Atomics).waitAsync(words, turn, 0).value;
        let moved = 0;
        while (Atomics.load(words, turn) !== 2)
        {
            engine.object(id, number, 1);
            engine.device(id, SET_TEXTURE, 0, moved & 1 ? number : 0);
            engine.object(id, number, 2);
            moved++;
        }
        assert.equal(await ended, 0, 'references the other thread could not give back');
        await worker.terminate();
        assert.equal(word(256), 1, `after ${moved} turns beside it`);
        assert.equal(word(260), held, 'the device has as many');
        assert.ok(moved > 50_000, `${moved} turns beside it`);
        t.diagnostic(`${moved} turns beside it`);
    });

    test(`${bits} bits: a count goes back to the crate, and a place of none is refused`, async t=>{
        const on = await stand(t);
        const { engine, word, keep } = on;
        const id = on.device(0);
        const number = on.texture(id);
        assert.notEqual(keep(id, number, 257), 0, 'no whole word');
        assert.notEqual(engine.native.count_at(engine.head, id, number, engine.head * 4 + 64, 0)
            >>> 0, 0, 'the crate\'s own memory');
        assert.equal(keep(id, number, 256), 0);
        engine.object(id, number, 1);
        assert.equal(word(256), 2);
        assert.equal(keep(id, number, null), 0);
        assert.equal(engine.object(id, number, 1), 3);
        assert.equal(word(256), 2, 'no word of its any more');
    });
}
