/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The guest's C++ mutexes and signals (`inguest-threads.js`) answer and write
 * as their JavaScript, input by input, through the i386 and the x86-64, with
 * one stand-in for kernel32's exports of one argument. What sleeps, starts or
 * joins a thread needs a real one: `vc2013.itest.js` runs those.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compiledAt } from '../../../system/guest-code.js';
import { COMPILED } from './inguest-threads.calls.js';
import * as sources from './inguest-threads.js';
import { CALLBACK, DATA, equivalence, random } from '../../../../scripts/guest-code/equivalence.mjs';

const { MUTEX_PLAIN, MUTEX_RECURSIVE } = sources;
/** The tables that hold an export of one argument, all the stand-in's address here. */
const EXPORTS = /** @type {const} */ (['ACQUIRE', 'TRY_ACQUIRE', 'RELEASE', 'WAKE', 'WAKE_ALL',
    'ENTER', 'LEAVE']);
const TABLES = Object.fromEntries(EXPORTS.map(name=>[name, CALLBACK]));
EXPORTS.forEach(name=>{ sources[name][0] = CALLBACK; });

const placedOf = (/** @type {32 | 64} */ bits)=>Object.fromEntries(
    Object.entries(COMPILED).map(([name, fn])=>{
        const record = /** @type {any} */ (fn.at(bits));
        return [name, record && { ...record, code: compiledAt(record, 0, 0,
            Object.fromEntries(Object.keys(record.tables ?? {})
                .map(table=>[table, TABLES[table] ?? 0]))) }];
    }).filter(([, record])=>record));
const { same } = equivalence(/** @type {any} */ (placedOf(32)), sources, undefined,
    /** @type {any} */ (placedOf(64)));

/** Answers the word its argument points at, and counts the call in the word after. */
const EXPORT = {
    // mov edx, [esp+4]; mov eax, [edx]; inc dword [edx+4]; ret 4
    callback: [0x8b, 0x54, 0x24, 0x04, 0x8b, 0x02, 0xff, 0x42, 0x04, 0xc2, 0x04, 0x00],
    // mov eax, [rcx]; inc dword [rcx+4]; ret
    callback64: [0x8b, 0x01, 0xff, 0x41, 0x04, 0xc3],
    call: (/** @type {Uint8Array} */ memory, /** @type {number} */ fn,
        /** @type {number[]} */ [at])=>
    {
        assert.equal(fn, CALLBACK);
        const view = new DataView(memory.buffer, memory.byteOffset);
        view.setUint32(at + 4, view.getUint32(at + 4, true) + 1, true);
        return view.getUint32(at, true);
    },
};

const HANDLE = DATA;
const PAD = DATA + 0x20;
const BLOCK = DATA + 0x100;
const THREAD = DATA + 0x400;
const [ME, OTHER, NOBODY] = [0x2c, 0x30, 0xffffffff];
/** Where a 32-bit block has its owner and count, and a 64-bit one. */
const OWNERS = [36, 64];

/**
 * One call over a mutex laid out for both widths: its answer, and at 32 bits the
 * owner, the count and how often an export was called with the lock.
 *
 * @param {string} name @param {{ flags?: number, owner?: number, count?: number,
 *     lock?: number }} state @param {number} [at]
 */
const calls = (name, { flags = MUTEX_PLAIN, owner = NOBODY, count = 0, lock = 0 },
    at = HANDLE)=>
{
    const bytes = new Uint8Array(0x500);
    const view = new DataView(bytes.buffer);
    const word = (/** @type {number} */ where, /** @type {number} */ value)=>
        view.setUint32(where - DATA, value >>> 0, true);
    word(HANDLE, BLOCK);
    // A pad's condition and mutex: at 4 and 8, or at 8 and 16.
    [4, 8, 16].forEach(offset=>word(PAD + offset, BLOCK));
    word(BLOCK, flags);
    word(BLOCK + 4, lock);
    word(BLOCK + 8, lock);
    OWNERS.forEach(offset=>{
        word(BLOCK + offset, owner);
        word(BLOCK + offset + 4, count);
    });
    [0x24, 0x48].forEach(offset=>word(THREAD + offset, ME));
    const { eax, data } = same(name, { stack: [at], teb: THREAD, memory: [[DATA, bytes]] },
        EXPORT);
    const after = new DataView(data.buffer, data.byteOffset);
    const left = (/** @type {number} */ offset)=>after.getUint32(BLOCK - DATA + offset, true);
    return { answer: eax, owner: left(36), count: left(40), called: left(8) - lock };
};
const [SUCCESS, BUSY] = [0, 3];

test('a mutex is taken, counted, refused and let go of', ()=>{
    for (const name of ['_Mtx_lock', '_Mtx_trylock'])
    {
        assert.deepEqual(calls(name, { lock: 1 }),
            { answer: SUCCESS, owner: ME, count: 1, called: 1 }, `${name}, free`);
        for (const flags of [MUTEX_PLAIN, MUTEX_RECURSIVE, MUTEX_RECURSIVE | 2])
        {
            assert.deepEqual(calls(name, { flags, owner: ME, count: 1 }),
                { answer: SUCCESS, owner: ME, count: 2, called: 0 }, `${name}, its own`);
        }
        assert.deepEqual(calls(name, { flags: 2, owner: ME, count: 1 }),
            { answer: BUSY, owner: ME, count: 1, called: 0 }, `${name}, not twice`);
    }
    // A BOOLEAN's upper bytes say nothing.
    assert.deepEqual(calls('_Mtx_trylock', { owner: OTHER, count: 1, lock: 0x100 }),
        { answer: BUSY, owner: OTHER, count: 1, called: 1 });
    assert.deepEqual(calls('_Mtx_unlock', { owner: ME, count: 2 }),
        { answer: SUCCESS, owner: ME, count: 1, called: 0 });
    assert.deepEqual(calls('_Mtx_unlock', { owner: ME, count: 1 }),
        { answer: SUCCESS, owner: NOBODY, count: 0, called: 1 });
    assert.equal(calls('_Mtx_current_owns', { owner: ME, count: 1 }).answer, 1);
    assert.equal(calls('_Mtx_current_owns', { owner: ME, count: 0 }).answer, 0);
    assert.equal(calls('_Mtx_current_owns', { owner: OTHER, count: 1 }).answer, 0);
});

test('every one-argument call answers and writes as its JavaScript, whatever it finds', ()=>{
    const next = random(11);
    for (let round = 0; round < 200; round++)
    {
        const state = { flags: [1, 2, 0x100, 0x101, 0x102, next()][next() % 6],
            owner: [ME, ME, OTHER, NOBODY][next() % 4], count: [0, 1, 2, NOBODY][next() % 4],
            lock: [0, 1, 0x100, 0x1ff][next() % 4] };
        for (const name of ['_Mtx_lock', '_Mtx_trylock', '_Mtx_unlock', '_Mtx_current_owns',
            '_Cnd_signal', '_Cnd_broadcast'])
        {
            calls(name, state);
        }
        calls('enterSection', state, BLOCK);
        calls('leaveSection', state, BLOCK);
        calls('releasePad', state, PAD);
    }
});

test('one in the program\'s own object answers and writes as the one behind a pointer', ()=>{
    const next = random(12);
    for (let round = 0; round < 200; round++)
    {
        const [flags, owner, count, lock] = [[1, 2, 0x100, 0x102, next()][next() % 5],
            [ME, ME, OTHER, NOBODY][next() % 4], [0, 1, 2, NOBODY][next() % 4],
            [0, 1, 0x100, 0x1ff][next() % 4]];
        for (const [inPlace, behind] of [['lockInPlace', '_Mtx_lock'],
            ['tryInPlace', '_Mtx_trylock'], ['unlockInPlace', '_Mtx_unlock'],
            ['ownsInPlace', '_Mtx_current_owns'], ['signalInPlace', '_Cnd_signal'],
            ['broadcastInPlace', '_Cnd_broadcast']])
        {
            for (const pointer of /** @type {const} */ ([4, 8]))
            {
                // Its flags a pointer before what the other's block has them in.
                const own = new Uint8Array(0x500);
                const view = new DataView(own.buffer);
                const block = BLOCK - DATA;
                view.setUint32(block - pointer, flags, true);
                view.setUint32(block + pointer, lock, true);
                view.setUint32(block + pointer * 7 + 8, owner, true);
                view.setUint32(block + pointer * 7 + 12, count, true);
                view.setUint32(THREAD - DATA + pointer * 9, ME, true);
                const made = /** @type {any} */ (same)(inPlace, { stack: [BLOCK - pointer],
                    teb: THREAD, memory: [[DATA, own]] }, EXPORT);
                if (pointer === 4 && !inPlace.endsWith('castInPlace')
                    && inPlace !== 'signalInPlace')
                {
                    const other = calls(behind, { flags, owner, count, lock });
                    const after = new DataView(made.data.buffer, made.data.byteOffset);
                    assert.deepEqual([made.eax, after.getUint32(block + 36, true),
                        after.getUint32(block + 40, true)],
                    [other.answer, other.owner, other.count], `${inPlace}, ${flags}`);
                }
            }
        }
    }
});

test('a std::thread whose start was refused comes back to its creator, a thread that is none', ()=>{
    for (const pointerBytes of [4, 8])
    {
        const [START, CANNOT] = [0x1000, 0x2000];
        [sources.START_PAD[0], sources.CANNOT_START[0]] = [START, CANNOT];
        /** @type {number[]} */
        const called = [];
        const bytes = new DataView(new ArrayBuffer(0x100));
        bytes.setUint32(0x40 + pointerBytes, 77, true);
        const no = ()=>assert.fail('it slept');
        sources.launchPad(/** @type {any} */ ({ pointerBytes, callStd: no, teb: no,
            ptr: ()=>0x80, u8: ()=>(called.length > 8 ? no() : 0),
            u32: (/** @type {number} */ at)=>bytes.getUint32(at, true),
            setU32: (/** @type {number} */ at, /** @type {number} */ x)=>
                bytes.setUint32(at, x, true),
            call: (/** @type {number} */ fn)=>(called.push(fn), fn === START ? 4 : 0) }), 0x10, 0x40);
        assert.deepEqual(called, [START, CANNOT], 'std::thread\'s error');
        assert.equal(bytes.getUint32(0x40 + pointerBytes, true), 0, 'and nothing to join');
    }
});

test('a call_once already done calls nothing', ()=>{
    same('_Call_onceEx', { stack: [HANDLE, CALLBACK, BLOCK],
        memory: [[HANDLE, [1, 0, 0, 0]]] }, EXPORT);
});
