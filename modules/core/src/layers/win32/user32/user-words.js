/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { placeCompiled } from '../../../system/guest-code.js';
import { struct } from '../../../system/layout.js';
import { TEB, TEB64 } from '../kernel32/teb.js';
import { COMPILED as WORDS } from './inguest.calls.js';
import { COMPILED as RECTS } from './inguest-rects.calls.js';
import { threadIdOf } from './messages.js';

/**
 * What user32 keeps in the program's memory for its own guest code to read
 * (`inguest.js`), a dword each, so that no thread reads half of a change: the
 * cursor's position, the input layer's to write; ShowCursor's count, changed by
 * both sides with one exchange; the run's foreground window and its focus, written by the
 * run's thread (`manager.js`'s `mirror`); and what the host answered of its windows last, until
 * one of them changes (`moved`). And two a thread, in its block's
 * Win32ClientInfo, where Windows' user32 keeps its own: its queue is empty, and until when.
 */

/** What is answered in the guest: from the words, and the arithmetic that needs none. */
const COMPILED = Object.freeze({ ...WORDS, ...RECTS });

/** A window asked of, kept where it lies until any window changes: its rectangle, and its client
 * area's corner on the screen and size. */
export const PLACE = struct([['HWND', 'u32'], ['LEFT', 'i32'], ['TOP', 'i32'], ['RIGHT', 'i32'],
    ['BOTTOM', 'i32'], ['CLIENT_X', 'i32'], ['CLIENT_Y', 'i32'], ['CLIENT_WIDTH', 'i32'],
    ['CLIENT_HEIGHT', 'i32']]);
/** As many as are kept: a program asks of its one window, seldom of a few. */
export const PLACE_COUNT = 4;

/** The block: the same at either width, no word of it being a pointer. FOREGROUND and FOCUS are
 * the run's own; what lies past TURN is written within an odd one of it: the window that is known
 * to have the focus, and the active one, each with the thread it is answered to, and the places. */
export const USER_WORD = struct([['CURSOR', 'u32'], ['SHOW_COUNT', 'i32'],
    ['FOREGROUND', 'u32'], ['FOCUS', 'u32'], ['TURN', 'u32'], ['FOCUSED', 'u32', 2],
    ['ACTIVE', 'u32', 2], ['PLACES', PLACE, PLACE_COUNT]]).at(4);

const PLACE_SIZE = PLACE.at(4).SIZE;

/** What a thread's first word says: the host is asked, or its queue is empty till it is stirred,
 * or till its timer is due at the moment the second names. */
export const QUEUE_WORD = Object.freeze({ ASK: 0, EMPTY: 1, UNTIL: 2 });

/** The cursor's word where it does not say the position: the host is asked. */
export const CURSOR_UNKNOWN = 0x80008000;

/** A position packed as GetMessagePos packs one, or CURSOR_UNKNOWN past 16 bits. */
export const cursorWord = (/** @type {number} */ x, /** @type {number} */ y)=>(
    Math.abs(x) <= 0x7fff && Math.abs(y) <= 0x7fff
        ? (x & 0xffff | y << 16) >>> 0 : CURSOR_UNKNOWN);

/** @typedef {(bytes: number, faults?: import('../kernel32/code-arena.js').Faults) => number}
 *     CodeBytes */
/**
 * `userWords`: every word, none, or the names of the calls answered by one; every one unless said,
 * as a thread of another executor waits for the engine at each that is not.
 * @typedef {{ guest: import('../common/guest.js').Guest, pointerSize?: number,
 *     userWords?: boolean | string[], timeStampMhz?: number, allocate?: Bytes,
 *     allocateCode?: CodeBytes,
 *     compareExchangeU32?: (address: number, expected: number, value: number) => number,
 *     whenCursorMoves?: (listener: (x: number, y: number) => void) => void,
 *     wordsOver?: (address: number, bytes: number) => Int32Array | null }} UserWordsHost
 */
/** @typedef {(bytes: number) => number} Bytes  An address, 0 where there is no room. */

/**
 * @param {UserWordsHost} host
 * @param {(words: Int32Array) => void} [mirrorForeground]  has the run keep its foreground
 *     window and its focus in the two words
 */
export function createUserWords(host, mirrorForeground){
    const { guest, allocate, allocateCode, compareExchangeU32 } = host;
    const { userWords: wanted = true } = host;
    const usable = wanted !== false && allocate !== undefined
        && allocateCode !== undefined && compareExchangeU32 !== undefined;
    const queueTold = usable && (wanted === true || wanted.includes('PeekMessage'));
    /** The block's address: 0 before the first bind, and where memory has no room. */
    let block = 0;
    /** The milliseconds `tscMid` counts one in, 0 where the counter's rate is not said. */
    const perUnit = host.timeStampMhz ? 2 ** 20 / (host.timeStampMhz * 1000) : 0;
    const clientInfo = (host.pointerSize === 8 ? TEB64 : TEB).WIN32_CLIENT_INFO;
    /** The threads whose queue was ever found empty, and the block of each; whether its word says
     * so now, and how many do. A look at a queue comes some hundred times a frame and makes
     * nothing. */
    const threads = /** @type {number[]} */ ([]);
    const blocks = /** @type {number[]} */ ([]);
    const rests = /** @type {boolean[]} */ ([]);
    let resting = 0;
    /** @param {number} at  among those */
    const wake = at=>{
        if (rests[at])
        {
            guest.set32(blocks[at] + clientInfo, QUEUE_WORD.ASK);
            rests[at] = false;
            resting--;
        }
    };
    /** ShowCursor's count while there is no block, and the word it is in after that: read at every
     * turn, where below zero as a dword it is an object. */
    let showCount = 0;
    let shown = /** @type {Int32Array | null} */ (null);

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
            guest.fill(block + USER_WORD.FOREGROUND, 0, USER_WORD.SIZE - USER_WORD.FOREGROUND);
            host.whenCursorMoves?.((x, y)=>
                guest.set32(block + USER_WORD.CURSOR, cursorWord(x, y)));
            shown = host.wordsOver?.(block + USER_WORD.SHOW_COUNT, 4) ?? null;
            const word = host.wordsOver?.(block + USER_WORD.FOREGROUND, 8) ?? null;
            if (word !== null)
            {
                mirrorForeground?.(word);
            }
        }
    };

    /** Whether anything past TURN is kept, and the place the next window goes to. */
    let kept = false;
    let nextPlace = 0;
    /** Begins writing past TURN, and ends it: the exchanges keep the guest's reads, on other
     * executors too, on one side of it. */
    const turned = ()=>{
        const at = block + USER_WORD.TURN;
        const turn = guest.u32(at);
        compareExchangeU32?.(at, turn, turn + 1 >>> 0);
    };
    /** A window and the thread it is answered to. @param {number} at @param {number} hwnd
     * @param {number} thread */
    const answeredTo = (at, hwnd, thread)=>{
        if (block !== 0)
        {
            kept = true;
            turned();
            guest.setWords(block + at, 2, hwnd, thread, 0, 0);
            turned();
        }
    };

    return {
        /**
         * A window changed, came or went, or another is active: what was kept of any is asked of
         * the host again.
         */
        moved(){
            if (kept)
            {
                kept = false;
                turned();
                guest.set32(block + USER_WORD.FOCUSED, 0);
                guest.set32(block + USER_WORD.ACTIVE, 0);
                for (let one = 0; one < PLACE_COUNT; one++)
                {
                    guest.set32(block + USER_WORD.PLACES + one * PLACE_SIZE, 0);
                }
                turned();
            }
        },

        /**
         * Where a window lies, as just answered: the guest's to answer until `moved`.
         *
         * @param {number} hwnd
         * @param {{ left: number, top: number, right: number, bottom: number }} rect
         * @param {{ x: number, y: number }} client  its client area's corner on the screen
         * @param {{ width: number, height: number }} size
         */
        placeKept(hwnd, rect, client, size){
            if (block === 0)
            {
                return;
            }
            kept = true;
            const at = block + USER_WORD.PLACES + nextPlace * PLACE_SIZE;
            nextPlace = (nextPlace + 1) % PLACE_COUNT;
            turned();
            guest.setWords(at, 4, hwnd, rect.left, rect.top, rect.right);
            guest.setWords(at + 16, 4, rect.bottom, client.x, client.y, size.width);
            guest.set32(at + 32, size.height);
            turned();
        },

        /** The run's focus is this window, of this thread. @param {number} hwnd
         * @param {number} thread */
        focusKept: (hwnd, thread)=>answeredTo(USER_WORD.FOCUSED, hwnd, thread),
        /** The program's active window is this one, of this thread. @param {number} hwnd
         * @param {number} thread */
        activeKept: (hwnd, thread)=>answeredTo(USER_WORD.ACTIVE, hwnd, thread),

        /** Whether the guest is told of an empty queue. */
        usable: queueTold,

        /** ShowCursor's count, whichever side changed it last. */
        showCount: ()=>(block === 0 ? showCount
            : shown === null ? guest.i32(block + USER_WORD.SHOW_COUNT) : Atomics.load(shown, 0)),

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
            // The moment first: the thread reads it only past the other word. Rounded down: a look
            // just past it, called too early, left the timer to the look after the next sleep.
            until !== Infinity && guest.set32(teb + clientInfo + 4,
                Math.floor(until / perUnit) % 2 ** 32);
            guest.set32(teb + clientInfo, until === Infinity ? QUEUE_WORD.EMPTY
                : QUEUE_WORD.UNTIL);
            let at = threads.indexOf(id);
            if (at < 0)
            {
                at = threads.push(id) - 1;
                blocks.push(teb);
                rests.push(false);
            }
            blocks[at] = teb;
            resting += rests[at] ? 0 : 1;
            rests[at] = true;
        },

        /** The thread's queue, or every one for null, may have something. @param {number | null} thread */
        stirred: thread=>{
            for (let at = resting === 0 ? 0 : threads.length; at-- > 0;)
            {
                (thread === null || threads[at] === thread) && wake(at);
            }
        },

        /** Its block is given back: written no more. @param {any} thread */
        threadEnded(thread){
            const at = threads.indexOf(threadIdOf(thread) ?? thread);
            if (at >= 0)
            {
                resting -= rests[at] ? 1 : 0;
                for (const list of [threads, blocks, rests])
                {
                    list.splice(at, 1);
                }
            }
        },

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
