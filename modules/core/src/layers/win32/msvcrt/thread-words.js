/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where the words are that each C runtime keeps for each thread and its code in the guest reads
 * (`inguest-words.js`): past the thread's own block, zero as the thread begins and gone with it.
 * The host reads and sets the same words: errno is one, whoever it was that failed.
 */

import { blockLayouts } from '../kernel32/teb.js';
import { wholeAddress } from '../common/pointers.js';
import { threadOwned } from './thread-own.js';
import * as inGuest from './inguest-words.js';
import { COMPILED } from './inguest-words.calls.js';
import { guestEntry } from './guest-code.js';

/** The runtimes, each with a part of its own. */
const RUNTIMES = ['msvcrt.dll', 'MSVCR71.dll', 'CRTDLL.dll', 'MSVCR80.dll', 'MSVCR90.dll',
    'MSVCR120.dll', 'ucrtbase.dll'];
const PART = 0x40;
/** After them, for whichever runtime prints: where the text of a number is made. */
const ROOM = RUNTIMES.length * PART;
const ROOM_BYTES = 0x80;

/** From a thread's block to a runtime's part. @param {string | null} library
 * @param {number} pointerBytes */
export const areaOf = (library, pointerBytes)=>{
    const at = library === null ? 0 : RUNTIMES.indexOf(library);
    const { RUNTIME_WORDS, SIZE } = blockLayouts(pointerBytes).teb;
    if (at < 0 || RUNTIME_WORDS + ROOM + ROOM_BYTES > SIZE)
    {
        throw new Error(`thread words: ${library} has no part in a thread's block`);
    }
    return RUNTIME_WORDS + at * PART;
};

/**
 * The table of `inguest-words.js`'s code as it is placed for the runtime a builder says.
 * @param {{ runtime?: string } | undefined} builder @param {32 | 64} bits
 */
export const wordsFor = (builder, bits)=>({ // cold: as a library is placed
    THREAD_WORDS: areaOf(builder?.runtime ?? null, bits === 64 ? 8 : 4) });

/** From a thread's block to the printer's room. @param {number} pointerBytes */
export const roomAt = pointerBytes=>blockLayouts(pointerBytes).teb.RUNTIME_WORDS + ROOM;

/** A builder that places for one runtime, unless one that wraps it said another first.
 * @template T @param {T} builder @param {string} runtime @returns {T} */
export const buildingFor = (builder, runtime)=>{
    const through = Object.create(/** @type {any} */ (builder) ?? null);
    through.runtime = /** @type {any} */ (builder)?.runtime ?? runtime;
    return through;
};

/** Where a runtime's errno is for the thread that calls. @param {Record<string, any>} crt */
export const errnoAt = crt=>Number(crt._errno.handler([]));

/** An export placed for a runtime. cold: as the library is made.
 * @param {any} entry @param {string} library */
const placedFor = (entry, library)=>({ ...entry, // cold: as the library is made
    code: (/** @type {any} */ builder)=>entry.code(buildingFor(builder, library)),
    long: (/** @type {any} */ builder)=>entry.long(buildingFor(builder, library)) });

/** rand and srand of a runtime that is otherwise msvcrt.dll's: its sequence is its own.
 * @param {Record<string, any>} crt @param {string} library */
// cold: as the library is made.
export const sequenceOf = (crt, library)=>({ rand: placedFor(crt.rand, library),
    srand: placedFor(crt.srand, library) });

/**
 * The calling thread's words, for the host.
 *
 * @param {{ guest: import('../common/guest.js').Guest, allocate: (bytes: number) => number,
 *     currentThread?: () => any, runtime: () => string | null }} host
 *     `runtime`: the library whose export the call came through, null for msvcrt.dll's
 */
export function createThreadWords({ guest, allocate, currentThread, runtime }){
    // A thread with no block of its own is a test's, or none at all: the start-up's.
    // cold: once a thread.
    const beside = threadOwned(currentThread)(()=>{
        const { RUNTIME_WORDS, SIZE } = blockLayouts(guest.pointerSize).teb;
        const at = allocate(SIZE - RUNTIME_WORDS);
        at !== 0 && guest.fill(at, 0, SIZE - RUNTIME_WORDS);
        return { at }; // cold: once a thread
    });
    /** Where the words of the runtime called begin; 0 where they are nowhere. */
    const part = ()=>{
        const block = currentThread?.()?.tebAddress ?? 0;
        const at = areaOf(runtime(), guest.pointerSize);
        if (block !== 0)
        {
            return wholeAddress(block) + at;
        }
        const own = beside().at;
        return own === 0 ? 0 : own + at - areaOf(null, guest.pointerSize);
    };
    /** @param {number} offset */
    const get = offset=>{
        const at = part();
        return at === 0 ? 0 : guest.i32(at + offset);
    };
    /** @param {number} offset @param {number} code */
    const set = (offset, code)=>{
        const at = part();
        at !== 0 && guest.set32(at + offset, code);
    };
    return {
        part,
        /** The printer's room, 0 where there is none. */
        room: ()=>{
            const at = part();
            return at === 0 ? 0 : at - areaOf(runtime(), guest.pointerSize)
                + roomAt(guest.pointerSize);
        },
        errno: ()=>get(0),
        /** @param {number} code */
        setErrno: code=>set(0, code),
        doserrno: ()=>get(inGuest.DOSERRNO),
        /** @param {number} code */
        setDoserrno: code=>set(inGuest.DOSERRNO, code),
        /** Where _mbstok goes on, 0 for nowhere. */
        token: ()=>guest.ptr(part() + inGuest.MBSTOK),
        /** @param {number} at */
        setToken: at=>guest.setPtr(part() + inGuest.MBSTOK, at),
    };
}

/** @typedef {ReturnType<typeof createThreadWords>} ThreadWords */

/**
 * The runtime's functions over them, each the guest's own code. rand is the runtime's own
 * generator, number for number: a program that seeds with a constant expects its level again.
 *
 * @param {import('../common/guest.js').Guest} guest @param {ThreadWords} words
 */
export const threadFunctions = (guest, words)=>{
    /** @param {'_errno' | '__doserrno' | 'rand' | 'srand' | 'strtok' | 'wcstok'} name */
    const entry = name=>guestEntry(inGuest[name], COMPILED[name], { guest, teb: words.part },
        { tables: wordsFor });
    // cold: once a process.
    return { _errno: entry('_errno'), __doserrno: entry('__doserrno'), rand: entry('rand'),
        srand: entry('srand'), strtok: entry('strtok'), wcstok: entry('wcstok') };
};
