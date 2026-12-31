/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Text at the width of the call it belongs to: all that an A function and its
 * W twin differ in. A function is written once (`paired`) and given one of the
 * guest's two: `guest.A`, the process's ANSI page, or `guest.W`, UTF-16.
 *
 * Limits, counts, rooms and lengths are in the text's own units, as the A or W
 * function's arguments are.
 */

import { readGuestText } from '../../../system/text.js';
import { decodeAnsi, encodeAnsi, encodeAnsiInto } from '../kernel32/locale.js';
import { encodeUtf16Into, utf16, utf16z } from './utf16.js';

/**
 * Reading: `optional` answers null for a NULL pointer, which `read` faults on; `counted`
 * takes a negative count for the string's end. `wide` is for where Windows parts the two.
 *
 * @typedef {{ wide: boolean, unit: 1 | 2, read: (address: number, limit?: number) => string,
 *     optional: (address: number, limit?: number) => string | null,
 *     counted: (address: number, count: number) => string,
 *     span: (address: number, limit?: number) => number } & TextForm} Text
 */

/**
 * The rest: `fit` is the units a room holds; `write` terminates within its room and answers the
 * units before that; `field` is a `TCHAR[count]`.
 *
 * @typedef {{ length: (text: string) => number, fit: (text: string, room: number) => number,
 *     encode: (text: string, terminated?: boolean) => Uint8Array,
 *     decode: (bytes: Uint8Array) => string, char: (code: number) => string,
 *     field: (text: string, count: number) => Uint8Array,
 *     write: Write }} TextForm
 */

/**
 * @typedef {Pick<import('../../../system/port.js').PortMemory,
 *     'assert' | 'writeBytes' | 'readInto'> & {
 *     scanCString: (address: number, limit?: number) => number,
 *     scanWideString: (address: number, limit?: number) => number }} TextMemory
 */
/** @typedef {(address: number, text: string, room?: number,
 *     terminated?: boolean) => number} Write */

/** Units a string is read to where its caller names no limit. */
const DEFAULT_LIMIT = 4096;

/**
 * A limit that reads a string to its terminator, the scan stopping at its
 * region's end, and the room of a text not cut.
 */
const WHOLE_UNITS = 0x3fffffff;

/** The shared conversion block never grows with the caller's string. */
const scratch = new Uint8Array(8192);

/** @param {unknown} e */
const unterminated = e=>/** @type {{ code?: unknown }} */ (e)?.code === 'UNTERMINATED';

/**
 * What the two widths share, over how `one` scans, decodes and stores its units.
 *
 * @param {{ wide: boolean, scan: (address: number, limit: number) => number,
 *     whole: (address: number, count: number) => string } & Omit<TextForm, 'field'>} one
 * @returns {Text}
 */
function textOf({ wide, scan, whole, length, fit, encode, decode, write, char }){
    /** @type {Text['span']} */
    const span = (address, limit = DEFAULT_LIMIT)=>{
        try
        {
            return scan(address, limit);
        }
        catch (e){
            if (!unterminated(e))
            {
                throw e;
            }
            return limit;
        }
    };
    return Object.freeze({
        wide,
        unit: wide ? 2 : 1,
        span,
        read: (address, limit)=>whole(address, span(address, limit)),
        optional: (address, limit)=>(address === 0 ? null
            : whole(address, span(address, limit))),
        counted: (address, count)=>(count === 0 ? ''
            : whole(address, count < 0 ? span(address, WHOLE_UNITS) : count)),
        length, fit, encode, decode, write, char,
        field: (text, count)=>{
            const bytes = new Uint8Array(count * (wide ? 2 : 1));
            const stored = encode(text);
            bytes.set(stored.subarray(0, fit(text, count - 1) * (wide ? 2 : 1)));
            return bytes;
        },
    });
}

/**
 * A text of one unit a character - UTF-16, whose units a JavaScript string's
 * are, or a single-byte page - written through the shared block. Each encoder
 * is called by name: through a parameter the engine inlines neither.
 *
 * @param {TextMemory} memory @param {1 | 2} unit
 * @returns {Pick<TextForm, 'length' | 'fit' | 'write'>}
 */
const unitForUnit = (memory, unit)=>({
    length: text=>text.length,
    fit: (text, room)=>Math.min(text.length, Math.max(room, 0)),
    write: (address, text, room = WHOLE_UNITS, terminated = true)=>{
        if (room <= 0)
        {
            return 0;
        }
        const end = terminated ? 1 : 0;
        const count = Math.min(text.length, room - end);
        const total = count + end;
        const most = scratch.length / unit;
        if (total > most)
        {
            // Validate the same span a single write covered before splitting it.
            memory.assert?.(address, total * unit, 'write');
        }
        for (let at = 0; at < total; at += most)
        {
            const size = Math.min(total - at, most);
            const part = scratch.subarray(0, size * unit);
            const taken = Math.min(size, count - at);
            if (unit === 2)
            {
                encodeUtf16Into(part, 0, text, false, taken, at);
            }
            else
            {
                encodeAnsiInto(text, part, 0, at, taken);
            }
            if (taken < size)
            {
                part[taken * unit] = part[size * unit - 1] = 0;
            }
            memory.writeBytes(address + at * unit, part);
        }
        return count;
    },
});

/**
 * The two texts of a process.
 *
 * @param {TextMemory} memory @param {import('../../../system/port.js').Port} port
 * @returns {{ A: Text, W: Text }}
 */
export function createTexts(memory, port){
    /** @param {number} address @param {number} limit */
    const { scanCString: scan } = memory;
    return {
        A: textOf({
            wide: false,
            scan,
            whole: (address, count)=>
                readGuestText(port.foldRuns, address, count, false, memory.readInto),
            encode: (text, terminated = false)=>encodeAnsi(terminated ? `${text}\0` : text),
            decode: decodeAnsi,
            char: code=>decodeAnsi(Uint8Array.of(code & 0xff)),
            ...unitForUnit(memory, 1),
        }),
        W: textOf({
            wide: true,
            scan: (address, limit)=>memory.scanWideString(address, limit * 2),
            whole: (address, count)=>
                readGuestText(port.foldRuns, address, count * 2, true, memory.readInto),
            encode: (text, terminated = false)=>(terminated ? utf16z(text) : utf16(text)),
            decode: bytes=>readGuestText((_at, _length, take, seed)=>take(seed, 0, bytes),
                0, bytes.length, true),
            char: code=>String.fromCharCode(code & 0xffff),
            ...unitForUnit(memory, 2),
        }),
    };
}

/** A signature's text type, `T` where the two widths part: LPTSTR, LPCTSTR, PTSTR, TCHAR. */
const TEXT_TYPE = /\b((?:LP|P|NP)C?)T(STR|CH)\b|\bT(CHAR)\b/g;
/** A type or a structure of both widths, as a comment names it: `DEVMODEA/W`. */
const BOTH_TYPE = /\b(\w+)A\/W\b/g;

/**
 * A signature written once, at one width.
 *
 * @param {string} sig  `RET Name(params)`, the name with no letter
 * @param {'A' | 'W'} letter
 */
export function signatureAt(sig, letter){
    return typesAt(sig.replace(/(\w+)(\s*\()/, `$1${letter}$2`), letter);
}

/**
 * The same with its name as it is: a COM method has one name in both its interfaces.
 *
 * @param {string} sig @param {'A' | 'W'} letter
 */
export function typesAt(sig, letter){
    const w = letter === 'W' ? 'W' : '';
    return sig.replace(TEXT_TYPE, (_all, pointer, kind, char)=>(char ? `${w}${char}`
        : `${pointer}${w}${kind}`))
        .replace(BOTH_TYPE, `$1${letter}`);
}

/** @typedef {(args: number[] & { high?: number[] }, text: Text,
 *     frame?: any) => any} PairedHandler */
/** @typedef {{ why: string, handler?: PairedHandler, [field: string]: any }} Difference */
/** @typedef {{ sig: string, handler: (args: any, frame?: any) => any,
 *     [field: string]: any }} WidthSpec */

/**
 * A table's entry that is a pair. `A` or `W` is how that width parts from it; `bare`, where
 * Windows exports the base name too, whose function it is.
 *
 * @typedef {{ text: true, bare?: 'A' | 'W', sig: string, handler: PairedHandler, A?: Difference,
 *     W?: Difference, [field: string]: any }} PairedSpec
 */

/** What an entry says of the pair itself, which neither export's spec has. */
const FORM_FIELDS = ['text', 'bare', 'A', 'W', 'why'];
/** What an entry or a difference says of an export, into its spec.
 * @param {Record<string, any>} spec @param {Record<string, any>} said */
function saysInto(spec, said){
    for (const field in said)
    {
        if (!FORM_FIELDS.includes(field))
        {
            spec[field] = said[field];
        }
    }
    // A mark is a field too, under a symbol (`VARIADIC`).
    for (const mark of Object.getOwnPropertySymbols(said))
    {
        spec[/** @type {any} */ (mark)] = said[/** @type {any} */ (mark)];
    }
}

/**
 * A library's table with each entry marked `text` made its A and its W, the handler given the
 * text of its width after the arguments.
 *
 * @template {Record<string, PairedSpec | { text?: undefined, [field: string]: any }>} T
 * @param {{ A: Text, W: Text }} texts @param {T} table
 * @returns {{ [K in keyof T as T[K] extends { text: true } ? `${K & string}A` | `${K & string}W`
 *     | (T[K] extends { bare: string } ? K : never) : K]: T[K] extends { text: true }
 *         ? WidthSpec : T[K] }}
 */
export function paired(texts, table){
    /** @type {Record<string, any>} */
    const all = {};
    for (const name in table)
    {
        /** @type {any} */
        const entry = table[name];
        if (entry?.text !== true)
        {
            all[name] = entry;
            continue;
        }
        for (const letter of /** @type {const} */ (['A', 'W']))
        {
            const difference = entry[letter];
            if (difference && !difference.why)
            {
                throw new TypeError(`${name}${letter} parts from its twin and does not say why`);
            }
            const text = texts[letter];
            const handler = difference?.handler ?? entry.handler;
            /** @type {Record<string, any>} */
            const spec = {};
            saysInto(spec, entry);
            difference && saysInto(spec, difference);
            spec.sig = signatureAt(spec.sig, letter);
            spec.handler = (/** @type {any} */ args, /** @type {any} */ frame)=>
                handler(args, text, frame);
            all[`${name}${letter}`] = spec;
        }
        if (entry.bare)
        {
            all[name] = all[`${name}${entry.bare}`];
        }
    }
    // What the library hands another of ours beside its exports.
    for (const beside of Object.getOwnPropertySymbols(table))
    {
        /** @type {any} */ (all)[beside] = /** @type {any} */ (table)[beside];
    }
    return /** @type {any} */ (all);
}
