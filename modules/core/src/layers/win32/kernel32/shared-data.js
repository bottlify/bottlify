/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * KUSER_SHARED_DATA: the page every Windows NT process finds at 0x7FFE0000,
 * read without a call.
 *
 * The system keeps in it what any process may read at no cost: the tick count
 * and the times GetTickCount and GetSystemTimeAsFileTime are made from, the
 * NT version, the product type, the system root, the processor's features. A
 * program reads it directly -- a runtime's inlined tick count, a protection
 * comparing the version GetVersionEx answers with the one the system keeps
 * here, which a compatibility shim changes in the one place and not the other.
 * So the version is the same record every other road reads (`versions.js`),
 * and the clocks are the ones GetTickCount and GetSystemTimeAsFileTime answer
 * with, refreshed wherever guest time moves.
 *
 * Layout as the x86 structure has it from XP to Windows 10; fields this does
 * not fill are zero, as a field the running system leaves unset is.
 */

import { countForward, SYSTEM_MS, UPTIME_MS } from '../../../system/guest-time.js';
import { PROCESSOR_FEATURES } from './processor.js';

export const SHARED_USER_DATA = 0x7ffe0000;

/** The name of the page's own region, where it has one (`ownRegion`). */
export const KUSER_REGION = 'kuser-shared-data';

/**
 * Where in RAM the page is kept: at its own address in a RAM that reaches it;
 * in a smaller one 128 KiB short of RAM's end, which is where the translator
 * finds an address past RAM when it reads without testing (cork's
 * `wrappedAddress` keeps one at its distance from RAM's end), and where the
 * interpreters are told to read it (`readThrough`). The host checks the
 * engine agrees when the page is made.
 *
 * @param {number} memorySize
 */
export function sharedPageAt(memorySize){
    return memorySize > SHARED_USER_DATA ? SHARED_USER_DATA
        : memorySize - (0x80000000 - SHARED_USER_DATA);
}

/** Field offsets, and the page it occupies. */
export const KUSER = Object.freeze({
    TICK_COUNT_LOW: 0x000,
    TICK_COUNT_MULTIPLIER: 0x004,
    INTERRUPT_TIME: 0x008,
    SYSTEM_TIME: 0x014,
    TIME_ZONE_BIAS: 0x020,
    IMAGE_NUMBER_LOW: 0x02c,
    IMAGE_NUMBER_HIGH: 0x02e,
    NT_SYSTEM_ROOT: 0x030,
    NT_PRODUCT_TYPE: 0x264,
    PRODUCT_TYPE_IS_VALID: 0x268,
    NT_MAJOR_VERSION: 0x26c,
    NT_MINOR_VERSION: 0x270,
    PROCESSOR_FEATURES: 0x274,
    SUITE_MASK: 0x2d0,
    NUMBER_OF_PHYSICAL_PAGES: 0x2e8,
    TICK_COUNT: 0x320,
    SIZE: 0x1000,
});

/** IMAGE_FILE_MACHINE_I386, the images this system runs natively. */
const MACHINE_I386 = 0x14c;
/** NtProductWinNt: a workstation. */
const NT_PRODUCT_WIN_NT = 1;
/**
 * The tick count kept in milliseconds, so the multiplier that turns it into
 * GetTickCount's milliseconds is one (in 8.24 fixed point): what a reader
 * computes is what GetTickCount answers.
 */
const MULTIPLIER_ONE = 0x01000000;
/** Milliseconds between 1601 and 1970, FILETIME's epoch and Date's. */
const FILETIME_EPOCH_MS = 11644473600000;
const TWO_16 = 0x10000;
const TWO_32 = 0x100000000;

/**
 * @param {Object} options
 * @param {any} options.memory  The memory layer's API.
 * @param {{ major: number, minor: number, suiteMask?: number }} options.version
 * @param {number} [options.physicalPages]
 * @param {number} [options.at]  where in RAM the page is kept (`sharedPageAt`):
 *     its own address unless given
 * @param {boolean} [options.ownRegion]  false where the page lies inside the heap's
 *     region, whose held block it is: the page is then no region of its own
 * @returns {{ address: number, tickWords: { words: Int32Array, at: number[] } | null,
 *     refresh: (times: import('../../../system/guest-time.js').ClockReading) => void } | null}
 *     null where the page cannot be had: memory too small to hold it, or taken
 */
export function createSharedUserData(options){
    const { memory, version, physicalPages = 0x40000, at: place = SHARED_USER_DATA,
        ownRegion = true } = options;
    /** @param {string} access */
    const region = access=>ownRegion && memory.register({
        name: KUSER_REGION,
        base: place,
        size: KUSER.SIZE,
        kind: memory.RegionKind.THUNK_DATA,
        access,
    });
    // Written while it may be, and read-only from then on, as the program
    // finds it on Windows; the clocks move through the RAM's own words.
    try
    {
        region(memory.Access.READ_WRITE);
    } catch {
        return null;
    }
    const page = new Uint8Array(KUSER.SIZE);
    const view = new DataView(page.buffer);
    view.setUint32(KUSER.TICK_COUNT_MULTIPLIER, MULTIPLIER_ONE, true);
    view.setUint16(KUSER.IMAGE_NUMBER_LOW, MACHINE_I386, true);
    view.setUint16(KUSER.IMAGE_NUMBER_HIGH, MACHINE_I386, true);
    [...'C:\\WINDOWS'].forEach((character, at)=>
        view.setUint16(KUSER.NT_SYSTEM_ROOT + at * 2, character.charCodeAt(0), true));
    view.setUint32(KUSER.NT_PRODUCT_TYPE, NT_PRODUCT_WIN_NT, true);
    page[KUSER.PRODUCT_TYPE_IS_VALID] = 1;
    view.setUint32(KUSER.NT_MAJOR_VERSION, version.major, true);
    view.setUint32(KUSER.NT_MINOR_VERSION, version.minor, true);
    for (const [feature, present] of PROCESSOR_FEATURES)
    {
        page[KUSER.PROCESSOR_FEATURES + feature] = present ? 1 : 0;
    }
    view.setUint32(KUSER.SUITE_MASK, version.suiteMask ?? 0, true);
    view.setUint32(KUSER.NUMBER_OF_PHYSICAL_PAGES, physicalPages, true);
    try
    {
        memory.writeBytes(place, page);
    } catch {
        // A machine given less memory than reaches the address has no page.
        if (ownRegion)
        {
            memory.unregister(KUSER_REGION);
        }
        return null;
    }
    // A space backs an independent page on registration. Pin its final
    // backing only after the initial write succeeds, then change permissions
    // without replacing the mapping under the retained clock words.
    const words = memory.wordsOver(place, KUSER.SIZE);
    if (words && ownRegion)
    {
        memory.protect(KUSER_REGION, memory.Access.READ);
    }

    // The guest and system milliseconds are the page's last publication.
    // Split them here so a FILETIME's millisecond count never has to pass as an argument.
    const written = new Float64Array([NaN, NaN]);

    /**
     * A KSYSTEM_TIME the way the kernel writes one: the second high word,
     * the low word, then the first high word, so a reader that finds the two
     * high words equal has a whole value.
     *
     * Split the milliseconds before multiplying by 10000 so the count of
     * 100-nanosecond units stays exact without a BigInt per field.
     *
     * The high word changes once in seven minutes. While it stands the low word alone is written,
     * and by a plain store, whole as any aligned word is: what an atomic one answers is an object
     * in Chrome where it is past 2^30, as most low words are.
     *
     * @param {number} at @param {number} which  its place in `highs`
     */
    const writeTime = (at, which)=>{
        const whole = at === KUSER.INTERRUPT_TIME ? written[0] : written[1] + FILETIME_EPOCH_MS;
        const upper = Math.floor(whole / TWO_16) * 10_000;
        const lower = whole % TWO_16 * 10_000;
        const sum = upper % TWO_16 * TWO_16 + lower;
        const high = Math.floor(upper / TWO_16) + Math.floor(sum / TWO_32);
        if (words && highs[which] === high)
        {
            words[at >> 2] = sum | 0;
            return;
        }
        highs[which] = high;
        put(at + 8, high);
        put(at, sum | 0);
        put(at + 4, high);
    };
    /** The high words written last, of the interrupt time and of the system time. */
    const highs = new Float64Array([NaN, NaN]);
    /**
     * A word of the page: through the RAM's words where the memory layer has
     * them, every store an atomic one for a reader on another executor; the
     * checked path, which the page left writable for, where it has not.
     *
     * @param {number} at @param {number} value
     */
    const put = (at, value)=>{
        if (words)
        {
            Atomics.store(words, at >> 2, value | 0);
        }
        else
        {
            memory.writeU32(place + at, value >>> 0);
        }
    };

    /**
     * The tick count's low dword, which a thread that reads the time moves on too
     * (`tickWords`): forward only.
     *
     * @param {number} at @param {number} ticks
     */
    const count = (at, ticks)=>{
        if (words)
        {
            countForward(words, at >> 2, ticks % TWO_32);
        }
        else
        {
            put(at, ticks % TWO_32);
        }
    };

    return {
        address: SHARED_USER_DATA,
        /** Where the page counts milliseconds, for the time-stamp counter to move on. */
        tickWords: words
            ? { words, at: [KUSER.TICK_COUNT_LOW >> 2, KUSER.TICK_COUNT >> 2] } : null,
        // ponytail: TimeZoneBias stays zero; fill it from GetTimeZoneInformation's
        // zone when a program is seen reading local time from here.
        refresh(times){
            const ticks = Math.floor(times[UPTIME_MS]);
            const system = Math.floor(times[SYSTEM_MS]);
            // The page counts whole milliseconds and is brought up to date many times in
            // each: its words are written once a change.
            if (ticks === written[0] && system === written[1])
            {
                return;
            }
            written[0] = ticks;
            written[1] = system;
            count(KUSER.TICK_COUNT_LOW, ticks);
            // The tick count in milliseconds (the multiplier is one), its high
            // word in both high slots.
            const tickHigh = Math.floor(ticks / TWO_32);
            put(KUSER.TICK_COUNT + 8, tickHigh);
            count(KUSER.TICK_COUNT, ticks);
            put(KUSER.TICK_COUNT + 4, tickHigh);
            writeTime(KUSER.INTERRUPT_TIME, 0);
            writeTime(KUSER.SYSTEM_TIME, 1);
        },
    };
}
