/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What an A function and its W twin are compared by: seeded texts, and what
 * each width's text must be, reckoned a character at a time and so apart from
 * the codec under test.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeAnsi } from '../kernel32/locale.js';
import { write } from '../../../system/layout.js';
import { createGuest } from './guest.js';
import { accessorsOver } from './guest.fixture.js';

/** Where a 64-bit process's memory lies whose low dwords are no address of it. */
const FAR = 0x140000000;

/** Byte a buffer is filled with, to show what was written past its end. */
export const UNTOUCHED = 0xcd;

/**
 * A text's units at a width, whole characters alone, as many as `room` holds.
 *
 * @param {string} text @param {{ wide: boolean, room?: number }} at
 * @returns {number[]}
 */
export function unitsAt(text, { wide, room = Infinity }){
    /** @type {number[]} */
    const units = [];
    for (let at = 0; at < text.length; at++)
    {
        const next = wide ? [text.charCodeAt(at)] : [...encodeAnsi(text[at])];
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

/** Letters of the ANSI page past ASCII. */
const OWN = Object.freeze(['é', 'ß', '€', 'ÿ', '¼']);
/** What a text is made of: ASCII, the page's own, one it lacks, half a pair. */
const LETTERS = Object.freeze(['a', 'Z', '7', '\\', ' ', ...OWN, ...OWN, '\u0e01', '\ud83d',
    '\ude00']);

/**
 * Seeded texts: the empty one, a lone surrogate at an end and in the middle,
 * and texts of the page's own letters among ASCII and letters it lacks.
 *
 * @param {number} count @param {number} [longest]
 */
export function textsOf(count, longest = 40){
    const pick = seeded(7919 + count);
    return ['', '\ud83d', 'a\ude00b', OWN[0], ...Array.from({ length: count }, ()=>
        Array.from({ length: pick(longest) + 1 }, ()=>LETTERS[pick(LETTERS.length)]).join(''))];
}

/**
 * One width of a library in a process: its functions by base name, a place for texts and
 * buffers, and what a buffer holds told against the width's own units. A program's
 * memory begins at `base`; its bytes lie from 0 too, where the engine's own blocks are, which a
 * program's address cut to its low dword does not reach.
 *
 * @template H
 * @param {{ wide: boolean, size?: number, pointerSize?: 4 | 8, base?: number,
 *     make: (guest: import('./guest.js').Guest, bytes: Uint8Array) =>
 *         H & { fns: Record<string, any> } }} options
 */
export function sideOf({ wide, size = 0x80000, pointerSize = 4, base = 0, make }){
    const bytes = new Uint8Array(size);
    const guest = createGuest(accessorsOver(bytes, [], base, base, [], base > 0), pointerSize);
    const text = wide ? guest.W : guest.A;
    const made = make(guest, bytes);
    let next = base + 0x20000;
    /** @param {number} length */
    const place = length=>{
        const at = next;
        next += (length + 0x1f) & ~0xf;
        return at;
    };
    return {
        ...made, bytes, guest, text, wide,
        /** @param {string} name @param {...number} args */
        call: (name, ...args)=>made.fns[`${name}${wide ? 'W' : 'A'}`].handler(base === 0 ? args
            : Object.assign(args, { high: args.map(one=>Math.floor(one / 2 ** 32)) })),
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
            // A pointer in a 32-bit field is the same byte's low address.
            guest.set32s(at, values.map(value=>(value >= 2 ** 32 ? value - base : value)));
            return at;
        },
        /** A list of pointer-sized values, as a `va_list` is. @param {number[]} values */
        pointers: values=>{
            const at = place(values.length * pointerSize);
            values.forEach((value, index)=>guest.setPtr(at + index * pointerSize, value));
            return at;
        },
        /**
         * A structure at the process's width, the fields not named zero.
         *
         * @param {import('../../../system/layout.js').Table} table
         * @param {Record<string, number>} values
         */
        record: (table, values)=>{
            const at = place(table.SIZE);
            guest.fill(at, 0, table.SIZE);
            Object.entries(values).forEach(([name, value])=>write(guest, at, table, name, value));
            return at;
        },
        /** A buffer of so many units, each byte UNTOUCHED. @param {number} units */
        buffer: units=>{
            const at = place(units * text.unit + 16);
            bytes.fill(UNTOUCHED, at - base, at - base + units * text.unit + 16);
            return at;
        },
        /**
         * What a call left in a buffer of `room` units given `value`: its units cut at a whole
         * character, a terminator, and nothing past it. Answers the units before the terminator.
         *
         * @param {number} at @param {string} value @param {number} room
         */
        holds: (at, value, room)=>{
            const units = unitsAt(value, { wide, room: Math.max(room - 1, 0) });
            const written = room > 0 ? [...units, 0] : [];
            const all = Array.from(written, (_, i)=>(wide ? guest.u16(at + i * 2)
                : guest.u8(at + i)));
            assert.deepEqual(all, written, `${JSON.stringify(value)} in ${room}`);
            const from = at - base;
            assert.ok(bytes.subarray(from + written.length * text.unit,
                from + Math.max(room, 0) * text.unit + 16)
                .every(one=>one === UNTOUCHED), `written past ${JSON.stringify(value)} in ${room}`);
            return units.length;
        },
    };
}

/**
 * Whether the A and the W of each pair answer alike: `body` is run at each width over the same
 * seeded texts, and what it answers is compared.
 *
 * @template S
 * @param {(options: { wide: boolean }) => S} side
 * @param {(side: S, text: string, pick: (bound: number) => number) => any} body
 * @param {number} [count]  texts beside the fixed ones
 */
export async function bothWidths(side, body, count = 18){
    for (const raw of textsOf(count, 24))
    {
        /** @type {any[]} */
        const answers = [];
        for (const wide of [false, true])
        {
            answers.push(await body(side({ wide }), raw, seeded(raw.length + 1)));
        }
        const [ansi, own] = answers;
        assert.deepEqual(ansi, own, JSON.stringify(raw));
    }
}

/**
 * A library's gate: each pair whose signature carries text has a case, run at both widths over
 * the seeded texts, once more in a 64-bit process whose memory lies past 4 GiB, and every pair
 * answers null arguments alike.
 *
 * @template {{ fns: Record<string, any>, errors: number[], bytes: Uint8Array,
 *     call: (base: string, ...args: number[]) => any }} S
 * @param {(options: { wide: boolean, base?: number, pointerSize?: 4 | 8 }) => S} side
 * @param {Record<string, (side: S, text: string, pick: (bound: number) => number) => any>} cases
 * @param {number} least  the pairs the library has at least
 * @param {Record<string, string>} [cut]  the pairs known to cut an address to its low dword, and
 *     why: one that no longer does fails until it is taken off
 */
export function gatePairs(side, cases, least, cut = {}){
    const { fns } = side({ wide: false });
    /** @param {string} name */
    const written = name=>fns[name].sig.replace(name, '');
    const pairs = Object.keys(fns)
        .filter(name=>name.endsWith('A') && fns[`${name.slice(0, -1)}W`]?.sig)
        .map(name=>name.slice(0, -1));
    test('every pair whose signature carries text has a case, and every case a pair', ()=>{
        assert.ok(pairs.length >= least, `${pairs.length} pairs`);
        assert.deepEqual(pairs.filter(base=>written(`${base}A`) !== written(`${base}W`)
            && !cases[base]), []);
        assert.deepEqual(Object.keys(cases).filter(base=>!pairs.includes(base)), []);
    });
    for (const [base, body] of Object.entries(cases))
    {
        test(`${base}: A and W alike over seeded texts`, ()=>bothWidths(side, body));
        const far = ()=>bothWidths(at=>side({ ...at, base: FAR, pointerSize: 8 }), body, 3);
        test(`${base}: its addresses past 4 GiB are whole`, ()=>(cut[base] ? assert.rejects(far,
            /Unmapped/, `${base} cuts no address now: take it off the list`) : far()));
    }
    test('every pair answers null arguments alike', ()=>{
        for (const base of pairs)
        {
            const answers = [false, true].map(wide=>{
                const s = side({ wide });
                const count = (s.fns[`${base}A`].sig.match(/,/g)?.length ?? 0) + 1;
                const before = s.bytes.slice();
                let answer;
                try
                {
                    answer = s.call(base, ...new Array(count).fill(0));
                    answer = typeof answer?.then === 'function' || answer?.parked ? 'waits'
                        : answer;
                }
                catch (e){
                    // The width of the access that faulted is its own.
                    answer = String(/** @type {Error} */ (e).message).replace(/\(\d+ bytes.*/, '');
                }
                return [answer, s.errors, Buffer.compare(before, s.bytes)];
            });
            assert.deepEqual(answers[0], answers[1], base);
        }
    });
}
