/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What an A function and its W twin are compared by: the ANSI pages a process
 * may have, seeded texts, and what a page's text must be, reckoned a character
 * at a time and so apart from the codec under test.
 */

import assert from 'node:assert/strict';
import { roomy } from '../../cache/testing.fixture.js';
import { codePages } from '../kernel32/codepages.js';
import { encodeAnsi } from '../kernel32/locale.js';
import { runTables } from './run-tables.js';
import { createGuest } from './guest.js';
import { accessorsOver } from './guest.fixture.js';

const codePage = codePages(runTables(roomy.api.space('tables', { idle: 'stay' })));

/** The pages compared: the machine's own, Japanese and Simplified Chinese. */
export const PAGES = Object.freeze([1252, 932, 936]);

/** Byte a buffer is filled with, to show what was written past its end. */
export const UNTOUCHED = 0xcd;

/**
 * A process's guest over `bytes`, its ANSI page `page`; `frames` part the
 * memory as physical frames do.
 *
 * @param {Uint8Array} bytes @param {number} page
 * @param {4 | 8} [pointerSize] @param {number[]} [frames]
 */
export const guestOfPage = (bytes, page, pointerSize = 4, frames = [])=>createGuest(
    accessorsOver(bytes, [], 0, 0, frames), pointerSize, undefined,
    page === 1252 ? null : codePage(page));

/** The bytes one UTF-16 unit is in a page. @param {number} page @param {string} unit */
const bytesOf = (page, unit)=>[...page === 1252 ? encodeAnsi(unit)
    : /** @type {import('../kernel32/codepages.js').CodePage} */ (codePage(page))
        .encode(unit, 0, null).bytes];

/**
 * A text's units at a width, whole characters alone, as many as `room` holds.
 *
 * @param {string} text @param {{ page: number, wide: boolean, room?: number }} at
 * @returns {number[]}
 */
export function unitsAt(text, { page, wide, room = Infinity }){
    /** @type {number[]} */
    const units = [];
    for (let at = 0; at < text.length; at++)
    {
        const next = wide ? [text.charCodeAt(at)] : bytesOf(page, text[at]);
        if (units.length + next.length > room)
        {
            break;
        }
        units.push(...next);
    }
    return units;
}

/** A seeded generator of whole numbers below a bound. @param {number} seed */
export function seeded(seed){
    let state = seed | 1;
    return (/** @type {number} */ bound)=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % bound;
    };
}

/** Letters by what a page makes of them: ASCII, in the page, in no page, half a pair. */
const LETTERS = Object.freeze({
    1252: ['é', 'ß', '€', 'ÿ', '¼'],
    932: ['日', '本', 'ｱ', '表', 'ソ', '、'],
    936: ['中', '文', '丂', '国', '。'],
});

/**
 * Seeded texts: the empty one, a lone surrogate at an end and in the middle,
 * and texts of a page's own letters among ASCII and letters it lacks.
 *
 * @param {number} page @param {number} count @param {number} [longest]
 */
export function textsOf(page, count, longest = 40){
    const pick = seeded(page * 7919 + count);
    const own = LETTERS[/** @type {keyof typeof LETTERS} */ (page)];
    const all = ['a', 'Z', '7', '\\', ' ', ...own, ...own, '\u0e01', '\ud83d', '\ude00'];
    return ['', '\ud83d', 'a\ude00b', `${own[0]}`, ...Array.from({ length: count }, ()=>
        Array.from({ length: pick(longest) + 1 }, ()=>all[pick(all.length)]).join(''))];
}

/**
 * One width of a library in a process whose ANSI page is `page`: its functions by base name, a
 * place for texts and buffers, and what a buffer holds told against the page's own units.
 *
 * @template H
 * @param {{ wide: boolean, page: number, size?: number,
 *     make: (guest: import('./guest.js').Guest, bytes: Uint8Array) =>
 *         H & { fns: Record<string, any> } }} options
 */
export function sideOf({ wide, page, size = 0x80000, make }){
    const bytes = new Uint8Array(size);
    const guest = guestOfPage(bytes, page);
    const text = wide ? guest.W : guest.A;
    const made = make(guest, bytes);
    let next = 0x20000;
    /** @param {number} length */
    const place = length=>{
        const at = next;
        next += (length + 0x1f) & ~0xf;
        return at;
    };
    return {
        ...made, bytes, guest, text, wide, page,
        /** @param {string} base @param {...number} args */
        call: (base, ...args)=>made.fns[`${base}${wide ? 'W' : 'A'}`].handler(args),
        /** What this width can hold of a text. @param {string} value */
        kept: value=>(wide ? value : text.decode(text.encode(value))),
        /** @param {string} value @returns {number} its address */
        put: value=>{
            const at = place((text.length(value) + 1) * text.unit);
            text.write(at, value);
            return at;
        },
        /** A structure's dwords. @param {number[]} values */
        dwords: values=>{
            const at = place(values.length * 4);
            guest.set32s(at, values);
            return at;
        },
        /** A buffer of so many units, each byte UNTOUCHED. @param {number} units */
        buffer: units=>{
            const at = place(units * text.unit + 16);
            bytes.fill(UNTOUCHED, at, at + units * text.unit + 16);
            return at;
        },
        /**
         * What a call left in a buffer of `room` units given `value`: its units cut at a whole
         * character, a terminator, and nothing past it. Answers the units before the terminator.
         *
         * @param {number} at @param {string} value @param {number} room
         */
        holds: (at, value, room)=>{
            const units = unitsAt(value, { page, wide, room: Math.max(room - 1, 0) });
            const written = room > 0 ? [...units, 0] : [];
            const all = Array.from(written, (_, i)=>(wide ? guest.u16(at + i * 2)
                : guest.u8(at + i)));
            assert.deepEqual(all, written, `${JSON.stringify(value)} in ${room}`);
            const end = at + written.length * text.unit;
            assert.ok(bytes.subarray(end, at + Math.max(room, 0) * text.unit + 16)
                .every(one=>one === UNTOUCHED), `written past ${JSON.stringify(value)} in ${room}`);
            return units.length;
        },
    };
}

/**
 * Whether the A and the W of each pair answer alike: `body` is run at each width over the same
 * seeded texts, in each page, and what it answers is compared.
 *
 * @template S
 * @param {(options: { wide: boolean, page: number }) => S} side
 * @param {(side: S, text: string, pick: (bound: number) => number) => any} body
 * @param {number} [count]  texts in each page beside the fixed ones
 */
export async function bothWidths(side, body, count = 6){
    for (const page of PAGES)
    {
        for (const raw of textsOf(page, count, 24))
        {
            /** @type {any[]} */
            const answers = [];
            for (const wide of [false, true])
            {
                answers.push(await body(side({ wide, page }), raw, seeded(raw.length + page)));
            }
            const [ansi, own] = answers;
            assert.deepEqual(ansi, own, `page ${page}: ${JSON.stringify(raw)}`);
        }
    }
}
