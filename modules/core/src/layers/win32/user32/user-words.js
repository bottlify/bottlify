/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { placeCompiled } from '../../../system/guest-code.js';
import { struct } from '../../../system/layout.js';
import { TEB, TEB64 } from '../kernel32/teb.js';
import { COMPILED } from './inguest.calls.js';
import { threadIdOf } from './messages.js';

/**
 * What user32 keeps in the program's memory for its own guest code to read
 * (`inguest.js`), a dword each, so that no thread reads half of a change: the
 * cursor's position, the input layer's to write; ShowCursor's count, changed by
 * both sides with one exchange; the run's foreground window, written by the
 * run's thread (`manager.js`'s `mirror`). And two a thread, in its block's
 * Win32ClientInfo, where Windows' user32 keeps its own: its queue is empty, and until when.
 */

/** The block: the same at either width, no word of it being a pointer. */
export const USER_WORD = struct([['CURSOR', 'u32'], ['SHOW_COUNT', 'i32'],
    ['FOREGROUND', 'u32']]).at(4);

/** What a thread's first word says: the host is asked, or its queue is empty till it is stirred,
 * or till its timer is due at the moment the second names. */
export const QUEUE_WORD = Object.freeze({ ASK: 0, EMPTY: 1, UNTIL: 2 });

/** The cursor's word where it does not say the position: the host is asked. */
export const CURSOR_UNKNOWN = 0x80008000;

/** A position packed as GetMessagePos packs one, or CURSOR_UNKNOWN past 16 bits. */
export const cursorWord = (/** @type {number} */ x, /** @type {number} */ y)=>(
    Math.abs(x) <= 0x7fff && Math.abs(y) <= 0x7fff
        ? (x & 0xffff | y << 16) >>> 0 : CURSOR_UNKNOWN);

/**
 * The calls answered from a word unless a run says otherwise: a thread of another executor waits
 * for the engine at each one that is not. An empty queue's PeekMessage is asked for by name.
 */
const GIVEN = Object.freeze(['GetCursorPos', 'ShowCursor', 'GetForegroundWindow']);

/**
 * `userWords`: every word, none, or the names of the calls answered by one; `GIVEN` unless said.
 * `whenCursorMoves` tells where the cursor is, now and at every move. `wordsOver`: a word
 * the run's thread can write, or null.
 * @typedef {{ guest: import('../common/guest.js').Guest, pointerSize?: number,
 *     userWords?: boolean | string[], timeStampMhz?: number, allocate?: Bytes,
 *     allocateCode?: Bytes,
 *     compareExchangeU32?: (address: number, expected: number, value: number) => number,
 *     whenCursorMoves?: (listener: (x: number, y: number) => void) => void,
 *     wordsOver?: (address: number, bytes: number) => Int32Array | null }} UserWordsHost
 */
/** @typedef {(bytes: number) => number} Bytes  An address, 0 where there is no room. */

/**
 * @param {UserWordsHost} host
 * @param {(word: Int32Array) => void} [mirrorForeground]  has the run keep its foreground
 *     window in the word
 */
export function createUserWords(host, mirrorForeground){
    const { guest, allocate, allocateCode, compareExchangeU32 } = host;
    const { userWords: wanted = GIVEN } = host;
    const usable = wanted !== false && allocate !== undefined
        && allocateCode !== undefined && compareExchangeU32 !== undefined;
    const queueTold = usable && (wanted === true || wanted.includes('PeekMessage'));
    /** The block's address: 0 before the first bind, and where memory has no room. */
    let block = 0;
    /** The milliseconds `tscMid` counts one in, 0 where the counter's rate is not said. */
    const perUnit = host.timeStampMhz ? 2 ** 20 / (host.timeStampMhz * 1000) : 0;
    const clientInfo = (host.pointerSize === 8 ? TEB64 : TEB).WIN32_CLIENT_INFO;
    /** The blocks of the threads whose word says their queue is empty, by id. @type {Map<number, number>} */
    const resting = new Map();
    /** @param {number} thread @param {number} teb */
    const wake = (thread, teb)=>{
        guest.set32(teb + clientInfo, QUEUE_WORD.ASK);
        resting.delete(thread);
    };
    /** ShowCursor's count while there is no block. */
    let showCount = 0;

    const place = ()=>{
        if (block !== 0 || !usable)
        {
            return;
        }
        block = allocate(USER_WORD.SIZE);
        if (block !== 0)
        {
            guest.set32(block + USER_WORD.CURSOR, CURSOR_UNKNOWN);
            guest.set32(block + USER_WORD.SHOW_COUNT, showCount);
            guest.set32(block + USER_WORD.FOREGROUND, 0);
            host.whenCursorMoves?.((x, y)=>
                guest.set32(block + USER_WORD.CURSOR, cursorWord(x, y)));
            const word = host.wordsOver?.(block + USER_WORD.FOREGROUND, 4) ?? null;
            if (word !== null)
            {
                mirrorForeground?.(word);
            }
        }
    };

    return {
        /** Whether any call is the guest's to answer. */
        usable,

        /** ShowCursor's count, whichever side changed it last. */
        showCount: ()=>(block === 0 ? showCount : guest.i32(block + USER_WORD.SHOW_COUNT)),

        /** ShowCursor on the host. @param {number} step @returns {number} the count after it */
        addToShowCount(step){
            if (block === 0 || compareExchangeU32 === undefined)
            {
                showCount += step;
                return showCount;
            }
            const at = block + USER_WORD.SHOW_COUNT;
            for (;;)
            {
                const count = guest.i32(at);
                if ((compareExchangeU32(at, count, count + step) | 0) === count)
                {
                    return count + step | 0;
                }
            }
        },

        /**
         * A look at everything in a thread's queue found nothing, and only
         * `stirred` will change that, or a timer. @param {any} thread
         * @param {number} until  when that is due, in guest time; Infinity for none
         */
        queueEmpty(thread, until){
            const id = threadIdOf(thread);
            const teb = thread?.tebAddress ?? 0;
            if (!queueTold || id === null || teb === 0 || until !== Infinity && perUnit === 0)
            {
                return;
            }
            // The moment first: the thread reads it only past the other word. Rounded up, or the
            // last looks before it would all be the host's.
            until !== Infinity && guest.set32(teb + clientInfo + 4,
                Math.ceil(until / perUnit) % 2 ** 32);
            guest.set32(teb + clientInfo, until === Infinity ? QUEUE_WORD.EMPTY
                : QUEUE_WORD.UNTIL);
            resting.set(id, teb);
        },

        /** The thread's queue, or every one for null, may have something. @param {number | null} thread */
        stirred: thread=>{
            if (resting.size === 0)
            {
                return;
            }
            if (thread === null)
            {
                resting.forEach((teb, id)=>wake(id, teb));
                return;
            }
            const teb = resting.get(thread);
            if (teb !== undefined)
            {
                wake(thread, teb);
            }
        },

        /** Its block is given back: written no more. @param {any} thread */
        threadEnded: thread=>void resting.delete(threadIdOf(thread) ?? thread),

        /**
         * An export with its guest code, `entry` answering what the words do not say.
         *
         * @template T
         * @param {string} name @param {T} entry
         * @param {keyof typeof COMPILED} [routine]  the export's own name unless given
         * @returns {T}
         */
        inGuest(name, entry, routine = /** @type {keyof typeof COMPILED} */ (name)){
            if (!usable || wanted !== true && !wanted.includes(routine))
            {
                return entry;
            }
            return {
                ...entry,
                guestLong: true,
                /** @param {{ register: (name: string, entry: any) => number }} builder */
                guest: builder=>{
                    const trap = builder.register(`USER32.dll!${name}`, entry);
                    place();
                    const compiled = COMPILED[routine].at(host.pointerSize === 8 ? 64 : 32);
                    return block === 0 ? trap : placeCompiled(compiled, trap,
                        { allocateCode, guest }, compiled?.tables ? { USER_WORDS: block } : {});
                },
            };
        },
    };
}
