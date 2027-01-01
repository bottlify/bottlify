/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPageHolds } from '../../memory/internal/page-holds.js';
import { SURFACE_TYPE } from '../d3d9/validity.js';
import { createLockTouches } from './lock-touches.js';

/** Memory whose held pages are met at an access, and a target of 64 rows of 4096 bytes in it. */
function machine(){
    const bytes = new Uint8Array(1 << 20);
    /** @type {Set<number>} */
    const shut = new Set();
    /** @param {number} at @param {number} length @param {(page: number) => void} each */
    const pages = (at, length, each)=>{
        for (let page = at / 4096; page < (at + length) / 4096; page++)
        {
            each(page);
        }
    };
    const holds = createPageHolds({ lost: assert.fail,
        close: (at, length)=>{
            pages(at, length, page=>shut.add(page));
            return true;
        },
        open: (at, length)=>pages(at, length, page=>shut.delete(page)) });
    let clock = 0;
    let faults = 0;
    /** @param {number} at */
    const access = at=>{
        clock++;
        if (shut.has(Math.floor(at / 4096)))
        {
            faults++;
            holds.faulted(at);
            assert.equal(shut.has(Math.floor(at / 4096)), false, 'open once it was met');
        }
        return at;
    };
    const surface = { kind: SURFACE_TYPE.RENDER_TARGET, base: 0x10000, pitch: 4096,
        GetDesc: (/** @type {any} */ out)=>{
            out.desc = { Format: 22, Width: 1024, Height: 64 };
        } };
    /** @type {import('./lock-touches.js').GuestBytes} */
    const guest = { foldBytes: (at, length, take, seed)=>
        take(seed, 0, bytes.subarray(at, at + length)) };
    let ran = 0;
    /** @type {string[]} */
    const calls = [];
    const progress = { instructions: ()=>ran, calls: ()=>calls.length,
        named: (/** @type {number} */ count)=>calls.slice(-count) };
    const touches = createLockTouches({ now: ()=>clock, progress, memory: {
        watchPages: (at, length, reader)=>holds.hold(at, length, reader, true),
        guest } });
    return { surface, touches, shut, faults: ()=>faults,
        come: (/** @type {number} */ instructions, /** @type {string[]} */ made)=>{
            ran += instructions;
            calls.push(...made);
        },
        read: (/** @type {number} */ at)=>bytes[access(at)],
        write: (/** @type {number} */ at, /** @type {number} */ value)=>{
            bytes[access(at)] = value;
        } };
}

test('the pages touched of a locked target are counted once each, and those that changed',
    ()=>{
        const { surface, touches, shut, faults, read, write } = machine();
        touches.locked(surface, null, 0);
        assert.equal(shut.size, 64);
        read(0x10000);
        read(0x10004);
        read(0x13000);
        write(0x15000, 7);
        write(0x15001, 7);
        assert.equal(faults(), 3);
        touches.unlocked(surface);
        assert.equal(shut.size, 0, 'none is left held');
        touches.locked(surface, { top: 8, bottom: 16 }, 0x10);
        assert.equal(shut.size, 8, 'the rows it named');
        touches.unlocked(surface);
        assert.deepEqual(touches.lines(), [
            'format 22 1024x64 flags 0x0: 1 locks, 0 of them not watched, 0 never touched; of 64'
                + ' pages a lock 3.0 touched, 1.0 changed; the first 1.00 ms after the lock, the'
                + ' unlock 5.00; between them 0 instructions of all threads, the most 0 (1 to 500,'
                + ' 0 to 5000, 0 to 50000, 0 to 500000, 0 past it), 0.0 calls of the host',
            'format 22 1024x64 flags 0x10: 1 locks, 0 of them not watched, 1 never touched; of 8'
                + ' pages a lock 0.0 touched, 0.0 changed; the first not measured ms after the'
                + ' lock, the unlock 0.00; between them 0 instructions of all threads, the most 0'
                + ' (1 to 500, 0 to 5000, 0 to 50000, 0 to 500000, 0 past it), 0.0 calls of the'
                + ' host']);
    });

test('a lock not watched is said with why', ()=>{
    const { surface, touches, shut } = machine();
    touches.locked({ ...surface, kind: SURFACE_TYPE.PLAIN }, null, 0);
    assert.equal(shut.size, 0);
    const blind = createLockTouches({ memory: { guest: {
        foldBytes: (_at, _length, _take, seed)=>seed } } });
    blind.after(0, surface, null, 0);
    blind.after(1, surface, null, 0);
    assert.deepEqual([...touches.lines(), ...blind.lines()], [
        'NOT WATCHED: 1 locks of a plain surface, which waits for no pixels',
        'NOT WATCHED: 1 locks of a target, no pages to watch here',
        'NOT WATCHED: 1 locks that were refused']);
});

test('what a program ran and asked of the host between a lock and its unlock is told', ()=>{
    const { surface, touches, come } = machine();
    for (const [instructions, ...calls] of /** @type {[number, ...string[]][]} */ ([[40],
        [4000, 'Sleep', 'timeGetTime', 'Sleep'], [2_000_000, 'Sleep']]))
    {
        touches.locked(surface, null, 0);
        come(instructions, [...calls, 'UnlockRect']);
        touches.unlocked(surface);
    }
    assert.ok(touches.lines()[0].endsWith('; between them 668013 instructions of all threads, the'
        + ' most 2000000 (1 to 500, 1 to 5000, 0 to 50000, 0 to 500000, 1 past it), 1.3 calls of'
        + ' the host: Sleep 3, timeGetTime 1'), touches.lines()[0]);
});
