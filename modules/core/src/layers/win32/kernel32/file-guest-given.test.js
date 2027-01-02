/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A file's row given to another open at the worst moment, between a call's look at its handle's
 * word and its look at the row: the call is the host's, and the other's pointer stays where it was.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    BASE, CHANGE_AT, CHANGE_WAS, FILE, GENERATION, GetFileSize, GetFileSizeEx, GetFileType,
    HANDLE_WORDS, LENGTH, LIES, NUMBER, OWNER, PIECES, PLACE, ReadFile, SetFilePointer,
    SetFilePointerEx, SIZE_HIGH, SIZE_LOW, placesOf,
} from './file-guest.js';

const [TABLE, ROW, HELD, BUFFER, OUT, TEB, HOLDS] = [0x100, 0x400, 0x800, 0x1000, 0x1800, 0x1c00,
    0x3000];
const HANDLE = 8;
const HOSTED = -1;

/** A row of a file of `size` bytes, its pointer at `place`, and the guest over it. */
function machine(){
    const memory = new DataView(new ArrayBuffer(0x4000));
    const u32 = (/** @type {number} */ at)=>memory.getUint32(at, true);
    const setU32 = (/** @type {number} */ at, /** @type {number} */ value)=>
        memory.setUint32(at, value, true);
    /** @param {number} size @param {number} place @param {number} file  its number */
    const holds = (size, place, file)=>{
        [[PLACE, place], [BASE, 0], [FILE, file], [PIECES, HOLDS],
            [SIZE_LOW, size], [SIZE_HIGH, 0], [CHANGE_AT, ROW + CHANGE_WAS], [CHANGE_WAS, 0]]
            .forEach(([field, value])=>setU32(ROW + field, value));
        const piece = HOLDS + placesOf(file, 0);
        [[OWNER, file], [NUMBER, 0], [LENGTH, 512], [LIES, HELD]]
            .forEach(([field, value])=>setU32(piece + field, value));
        setU32(ROW + GENERATION, u32(ROW + GENERATION) + 2);
    };
    HANDLE_WORDS[0] = TABLE;
    setU32(TABLE + HANDLE, ROW);
    holds(1000, 16, 1);
    /** What happens as the row's generation is first looked at. */
    let then = ()=>{};
    const guest = /** @type {any} */ ({
        u8: (/** @type {number} */ at)=>memory.getUint8(at), u32, setU32,
        setU8: (/** @type {number} */ at, /** @type {number} */ value)=>memory.setUint8(at, value),
        copyUp: (/** @type {number} */ to, /** @type {number} */ from, /** @type {number} */ n)=>
            void new Uint8Array(memory.buffer).copyWithin(to, from, from + n),
        /** @param {number} at @param {number} was @param {number} value */
        compareExchange(at, was, value){
            const first = then;
            then = ()=>{};
            first();
            const old = u32(at);
            old === was && setU32(at, value);
            return old;
        },
        /** @param {number} at @param {number} one @param {number} other @param {number} to
         * @param {number} too */
        exchangePair(at, one, other, to, too){
            if (u32(at) !== one || u32(at + 4) !== other)
            {
                return 0;
            }
            setU32(at, to);
            setU32(at + 4, too);
            return 1;
        },
        low64: (/** @type {bigint} */ value)=>Number(BigInt.asUintN(32, value)),
        high64: (/** @type {bigint} */ value)=>Number(BigInt.asUintN(32, value >> 32n)),
        teb: ()=>TEB, pointerBytes: 4, host: ()=>HOSTED });
    return { guest, u32, given(){
        then = ()=>{
            setU32(TABLE + HANDLE, 0);
            holds(77, 40, 2);
        };
    } };
}

const CALLS = /** @type {const} */ ({
    ReadFile: (/** @type {any} */ guest)=>ReadFile(guest, HANDLE, BUFFER, 8, OUT, 0),
    SetFilePointer: (/** @type {any} */ guest)=>SetFilePointer(guest, HANDLE, 100, 0, 0),
    SetFilePointerEx: (/** @type {any} */ guest)=>
        SetFilePointerEx(guest, HANDLE, /** @type {any} */ (100n), OUT, 0),
    GetFileSize: (/** @type {any} */ guest)=>GetFileSize(guest, HANDLE, 0),
    GetFileSizeEx: (/** @type {any} */ guest)=>GetFileSizeEx(guest, HANDLE, OUT),
    GetFileType: (/** @type {any} */ guest)=>GetFileType(guest, HANDLE),
});

for (const [name, call] of Object.entries(CALLS))
{
    test(`${name} is the host's where the row went to another file as it was looked at`, ()=>{
        const own = machine();
        assert.notEqual(call(own.guest), HOSTED, 'its own row it answers from');
        const { guest, u32, given } = machine();
        given();
        assert.equal(call(guest), HOSTED);
        assert.equal(u32(ROW + PLACE), 40, 'the other\'s pointer is where it was');
        assert.deepEqual([u32(OUT), u32(OUT + 4), u32(BUFFER)], [0, 0, 0], 'nothing written');
    });
}
