/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { guestOver } from '../../common/guest.fixture.js';
import { userLayouts } from '../structs.js';
import { createMessages } from './messages.js';

export const FOUR = 2 ** 32;
export const OUT = 65527;
export const FRAME = 0x21000;
export const EVENTS = 0x22000;
export const SPACE = 0x80000;
export const SENTINEL = 0xa7;
const ORACLE = 0x40000;

/** @param {number} n */
export const pair = n=>[n >>> 0, Math.floor(n / FOUR) >>> 0];

/** @param {number} seed */
export const random = seed=>(/** @type {number} */ limit)=>{
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / FOUR * limit);
};

/** @typedef {4 | 8} Width */
/** @typedef {Awaited<ReturnType<typeof setup>>} Fixture */
/** @typedef {Record<string, number | number[]>} Fields */
/** @type {readonly (readonly [Width, Width])[]} */
export const modes = [[4, 4], [4, 8], [8, 8], [8, 4]];

/** @param {Width} width @param {Width} backing @param {boolean} [second] */
export async function setup(width, backing, second = false){
    const reserve = backing === 8 ? FOUR : SPACE * (second ? 4 : 2);
    const run = await createMemory({ memory: { hot: 64 << 20, reserve }, threads: 6 });
    assert.equal(run.address, backing === 8 ? 'i64' : 'i32');
    const entry = createMessages(run, width, 917);
    const { numbers: k, word, epoch, step } = entry;
    const space = run.place(reserve, { name: 'msgio', reaching: true });
    const base = backing === 8 ? FOUR - 65536 : Math.ceil(space / 4096) * 4096;
    const end = base + SPACE + (second ? k.STATE_BYTES : 0);
    run.reach(space, base - space, end - space);
    const buffer = bufferReaching(run.memory, end);
    const bytes = new Uint8Array(buffer, base, SPACE);
    const state = new Uint8Array(buffer, word * 4, k.STATE_BYTES);
    const frame = new Uint32Array(buffer, base + FRAME, k.FRAME_BYTES / 4);
    const events = new Uint32Array(buffer, base + EVENTS, 0x400);
    const oracle = bytes.subarray(ORACLE);
    const guest = guestOver(oracle, width);
    guest.run = run;
    const layouts = userLayouts(width);
    const clock = { now: FOUR - 32, tid: 1 };
    const tokens = new Map([[0, 0]]);
    assert.equal(k.FRAME_BYTES, 256);
    assert.equal(k.RECORD_WORDS, 3);
    assert.equal(layouts.MSG.SIZE, width === 4 ? 28 : 48);
    assert.equal(layouts.PAINTSTRUCT.SIZE, width === 4 ? 64 : 72);
    if (backing === 8)
    {
        assert.ok(base + OUT < FOUR && base + OUT + 16 > FOUR);
        assert.ok(frame.byteOffset > FOUR && events.byteOffset > FOUR);
    }
    /** @param {number} at @param {number} size @param {number} [ready] */
    const span = (at, size, ready = size)=>[...pair(base + at), size, ready];
    /** @param {Fields} [args] @param {number} [size] @param {number} [at] */
    function prepare(args = {}, size = 0, at = OUT){
        frame.fill(0);
        frame.fill(0xcccccccc, k.RESULT);
        frame[k.TID] = clock.tid;
        frame[k.TOKEN] = tokens.get(clock.tid) ?? 0;
        frame.set(pair(clock.now), k.NOW);
        frame.set(span(EVENTS, events.byteLength), k.EVENTS);
        events.fill(0xabababab);
        if (size)
        {
            frame.set(span(at, size), k.DATA);
        }
        for (const [name, value] of Object.entries(args))
        {
            assert.ok(Object.hasOwn(k, name), name);
            frame.set(typeof value === 'number' ? [value] : value, k[name]);
        }
    }
    const [lo, hi] = pair(base + FRAME);
    /** @param {number} op @param {number} [ready] */
    const issue = (op, ready = k.FRAME_BYTES)=>step(word, epoch, op, lo, hi, k.FRAME_BYTES, ready);
    /** @param {number} op */
    function take(op){
        assert.equal(issue(op), 0, 'operation ' + op);
        const eventEnd = frame[k.EVENT_COUNT] * k.RECORD_WORDS;
        assert.equal(events[eventEnd], 0xabababab);
        return frame[k.RESULT];
    }
    /** @param {number} op @param {Fields} [args] @param {number} [size] @param {number} [at] */
    function call(op, args = {}, size = 0, at = OUT){
        prepare(args, size, at);
        return take(op);
    }
    /** @param {number} id */
    function join(id){
        const token = call(k.JOIN, { TID: id, TOKEN: 0 });
        assert.ok(token);
        tokens.set(id, token);
        return token;
    }
    /** @param {() => number} attempt @param {number} result */
    function unchanged(attempt, result){
        const prior = state.slice();
        const io = bytes.slice();
        for (let i = 0; i < 2; i++)
        {
            assert.equal(attempt(), result);
            assert.deepEqual(state, prior);
            assert.deepEqual(bytes, io);
        }
    }
    /** @param {number} op @param {number} desc @param {number} [grant] */
    function withhold(op, desc, grant = 0){
        const at = desc + 3;
        const old = frame[at];
        frame[at] = grant;
        unchanged(()=>issue(op), desc === k.EVENTS ? k.NEED_EVENTS : k.NEED_DATA);
        frame[at] = old;
    }
    /** @param {number} [size] */
    function fill(size = 128){
        bytes.fill(SENTINEL, OUT - 8, OUT + size + 8);
        oracle.fill(SENTINEL, OUT - 8, OUT + size + 8);
    }
    /** @param {number} [size] */
    const compare = (size = 128)=>assert.deepEqual(bytes.subarray(OUT - 8, OUT + size + 8),
        oracle.subarray(OUT - 8, OUT + size + 8));
    const announced = ()=>Array.from(events.subarray(0, frame[k.EVENT_COUNT] * k.RECORD_WORDS));
    join(1);
    join(2);
    // cold: one fixture owns both byte ranges until this test closes the run.
    return {
        run, entry, base, k, layouts, bytes, state, frame, events, oracle, guest, clock,
        prepare, issue, take, call, join, unchanged, withhold, fill, compare, announced, span,
        close(){
            entry.dispose();
            run.give(space);
            run.close();
        },
    };
}
