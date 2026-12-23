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
