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
 * (`inguest.js`): the cursor's position and ShowCursor's count. Each is one
 * dword, so a thread on another executor never reads half of a change. The
 * position is the host's to write, as the input layer moves the cursor; the
 * count is changed by both sides with one exchange. And one word a thread, in
 * its block's Win32ClientInfo, where Windows' user32 keeps its own: that the
 * thread's queue is empty.
 */

/** The block: the same at either width, no word of it being a pointer. */
export const USER_WORD = struct([['CURSOR', 'u32'], ['SHOW_COUNT', 'i32']]).at(4);

/** The cursor's word where it does not say the position: the host is asked. */
export const CURSOR_UNKNOWN = 0x80008000;

/** A position packed as GetMessagePos packs one, or CURSOR_UNKNOWN past 16 bits. */
export const cursorWord = (/** @type {number} */ x, /** @type {number} */ y)=>(
    Math.abs(x) <= 0x7fff && Math.abs(y) <= 0x7fff
        ? (x & 0xffff | y << 16) >>> 0 : CURSOR_UNKNOWN);

/**
 * `userWords: false` keeps no words, every call the host's. `whenCursorMoves` tells its
 * listener where the cursor is, now and at every move; without it the host answers that.
 *
 * @typedef {{ guest: import('../common/guest.js').Guest, pointerSize?: number,
 *     userWords?: boolean, allocate?: (bytes: number) => number,
 *     allocateCode?: (bytes: number) => number,
 *     compareExchangeU32?: (address: number, expected: number, value: number) => number,
 *     whenCursorMoves?: (listener: (x: number, y: number) => void) => void }} UserWordsHost
 */

/** @param {UserWordsHost} host */
export function createUserWords(host){
    const { guest, allocate, allocateCode, compareExchangeU32 } = host;
    const usable = host.userWords !== false && allocate !== undefined
        && allocateCode !== undefined && compareExchangeU32 !== undefined;
    /** The block's address: 0 before the first bind, and where memory has no room. */
    let block = 0;
    const clientInfo = (host.pointerSize === 8 ? TEB64 : TEB).WIN32_CLIENT_INFO;
    /** The blocks of the threads whose word says their queue is empty, by id. @type {Map<number, number>} */
    const resting = new Map();
    /** @param {number} thread @param {number} teb */
    const wake = (thread, teb)=>{
        guest.set32(teb + clientInfo, 0);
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
            host.whenCursorMoves?.((x, y)=>
                guest.set32(block + USER_WORD.CURSOR, cursorWord(x, y)));
        }
    };

    return {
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
         * `stirred` will change that. @param {any} thread
         */
        queueEmpty(thread){
            const id = threadIdOf(thread);
            const teb = thread?.tebAddress ?? 0;
            if (usable && id !== null && teb !== 0 && !resting.has(id))
            {
                guest.set32(teb + clientInfo, 1);
                resting.set(id, teb);
            }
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
        inGuest: (name, entry, routine = /** @type {keyof typeof COMPILED} */ (name))=>(!usable ? entry : {
            ...entry,
            guestLong: true,
            /** @param {{ register: (name: string, entry: any) => number }} builder */
            guest: builder=>{
                const trap = builder.register(`USER32.dll!${name}`, entry);
                place();
                const compiled = COMPILED[routine].at(host.pointerSize === 8 ? 64 : 32);
                return block === 0 ? trap : placeCompiled(compiled, trap, { allocateCode, guest },
                    compiled?.tables ? { USER_WORDS: block } : {});
            },
        }),
    };
}
