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
 * function's arguments are: a length is asked for (`length`), never taken from
 * the string, for a double-byte page's character may take two.
 */

import { readGuestText } from '../../../system/text.js';
import { guestInput } from '../kernel32/byte-input.js';
import { ANSI_PAGE, decodeAnsi, encodeAnsi, encodeAnsiInto } from '../kernel32/locale.js';
import { encodeUtf16Into, utf16, utf16z } from './utf16.js';

/**
 * `optional` answers null for a NULL pointer, which `read` faults on; `counted`
 * takes a negative count for the string's end; `write` terminates within its
 * room and answers the units before that. `wide` is for where Windows itself
 * parts the two.
 *
 * @typedef {{ wide: boolean, unit: 1 | 2,
 *     read: (address: number, limit?: number) => string,
 *     optional: (address: number, limit?: number) => string | null,
 *     counted: (address: number, count: number) => string,
 *     span: (address: number, limit?: number) => number } & TextForm} Text
 */

/**
 * @typedef {Object} TextForm
 * @property {(text: string) => number} length
 * @property {(text: string, room: number) => number} fit  Units of it that `room` holds.
 * @property {(text: string, terminated?: boolean) => Uint8Array} encode
 * @property {(bytes: Uint8Array) => string} decode
 * @property {(address: number, text: string, room?: number, terminated?: boolean) => number} write
 * @property {(code: number) => string} char  The character a call passes by value.
 * @property {(unit: number) => boolean} lead  Whether the unit begins a character of two.
 * @property {(text: string, count: number) => Uint8Array} field  A structure's `TCHAR[count]`
 *     whole: the text cut to it with its terminator, zeros after.
 */

/**
 * @typedef {Pick<import('../../../system/port.js').PortMemory,
 *     'assert' | 'writeBytes' | 'readInto'> & {
 *     scanCString: (address: number, limit?: number) => { index: number },
 *     scanWideString: (address: number, limit?: number) => number }} TextMemory
 */
/** @typedef {import('../kernel32/codepages.js').CodePage} CodePage */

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
function textOf({ wide, scan, whole, length, fit, encode, decode, write, char, lead }){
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
        length, fit, encode, decode, write, char, lead,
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
 * A double-byte page's text, encoded whole: which units are half a character
 * is known only from the first one on.
 *
 * @param {TextMemory} memory @param {CodePage} page
 * @returns {Omit<TextForm, 'field'>}
 */
function pageText(memory, page){
    /** @type {TextForm['encode']} */
    const encode = (text, terminated = false)=>page.encode(terminated ? `${text}\0` : text, 0,
        null).bytes;
    return {
        encode,
        length: text=>encode(text).length,
        fit: (text, room)=>{
            const { bytes, fit } = page.encode(text, 0, null);
            return bytes.length <= room ? bytes.length : fit(Math.max(room, 0));
        },
        decode: bytes=>/** @type {string} */ (page.decode(bytes, false)),
        // A character of two bytes comes with its lead in the low one, as it lies in memory.
        char: code=>/** @type {string} */ (page.decode(page.isLead(code & 0xff)
            ? Uint8Array.of(code & 0xff, code >>> 8 & 0xff) : Uint8Array.of(code & 0xff), false)),
        lead: byte=>page.isLead(byte),
        write: (address, text, room = WHOLE_UNITS, terminated = true)=>{
            if (room <= 0)
            {
                return 0;
            }
            const end = terminated ? 1 : 0;
            const { bytes, fit } = page.encode(terminated ? `${text}\0` : text, 0, null);
            const count = bytes.length <= room ? bytes.length - end : fit(room - end);
            bytes.fill(0, count, count + end);
            memory.writeBytes(address, bytes.subarray(0, count + end));
            return count;
        },
    };
}

/**
 * The two texts of a process.
 *
 * @param {TextMemory} memory @param {import('../../../system/port.js').Port} port
 * @param {CodePage | null} [page]  The process's ANSI page where it is not
 *     the machine's own (`ANSI_PAGE`), which is carried without a table.
 * @returns {{ A: Text, W: Text }}
 */
export function createTexts(memory, port, page = null){
    /** @param {number} address @param {number} limit */
    const scan = (address, limit)=>memory.scanCString(address, limit).index;
    const own = page === null || page.id === ANSI_PAGE;
    return {
        A: textOf(own ? {
            wide: false,
            scan,
            whole: (address, count)=>
                readGuestText(port.foldBytes, address, count, false, memory.readInto),
            encode: (text, terminated = false)=>encodeAnsi(terminated ? `${text}\0` : text),
            decode: decodeAnsi,
            char: code=>decodeAnsi(Uint8Array.of(code & 0xff)),
            lead: ()=>false,
            ...unitForUnit(memory, 1),
        } : {
            wide: false,
            scan,
            whole: (address, count)=>/** @type {string} */ (
                page.decode(guestInput(port, address, count), false)),
            ...pageText(memory, page),
        }),
        W: textOf({
            wide: true,
            scan: (address, limit)=>memory.scanWideString(address, limit * 2),
            whole: (address, count)=>
                readGuestText(port.foldBytes, address, count * 2, true, memory.readInto),
            encode: (text, terminated = false)=>(terminated ? utf16z(text) : utf16(text)),
            decode: bytes=>readGuestText((_at, _length, take, seed)=>take(seed, 0, bytes),
                0, bytes.length, true),
            char: code=>String.fromCharCode(code & 0xffff),
            lead: ()=>false,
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
    const w = letter === 'W' ? 'W' : '';
    return sig.replace(/(\w+)(\s*\()/, `$1${letter}$2`)
        .replace(TEXT_TYPE, (_all, pointer, kind, char)=>(char ? `${w}${char}`
            : `${pointer}${w}${kind}`))
        .replace(BOTH_TYPE, `$1${letter}`);
}

/**
 * A table's entry that is a pair: `A` or `W` is how that width parts from it.
 *
 * @typedef {(args: number[] & { high?: number[] }, text: Text, frame?: any) => any} PairedHandler
 * @typedef {{ why: string, handler?: PairedHandler, [field: string]: any }} Difference
 * `bare`: Windows exports the base name too, which is the A function.
 *
 * @typedef {{ text: true, bare?: true, sig: string, handler: PairedHandler, A?: Difference,
 *     W?: Difference, [field: string]: any }} PairedSpec
 * @typedef {{ sig: string, handler: (args: any, frame?: any) => any,
 *     [field: string]: any }} WidthSpec
 */

/** What an entry says of the pair itself, which neither export's spec has. */
const FORM_FIELDS = ['text', 'bare', 'A', 'W', 'why'];

/**
 * A library's table with each entry marked `text`, named by its base name, made
 * its A and its W: the handler takes the text of its width after the arguments.
 *
 * @template {Record<string, PairedSpec | { text?: undefined, [field: string]: any }>} T
 * @param {{ A: Text, W: Text }} texts  the process's guest
 * @param {T} table
 * @returns {{ [K in keyof T as T[K] extends { text: true } ? `${K & string}A` | `${K & string}W`
 *     | (T[K] extends { bare: true } ? K : never) : K]:
 *     T[K] extends { text: true } ? WidthSpec : T[K] }}
 */
export function paired(texts, table){
    /** @type {Record<string, any>} */
    const all = {};
    for (const [name, entry] of Object.entries(table))
    {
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
            const spec = { ...entry, ...difference };
            const { handler } = spec;
            FORM_FIELDS.forEach(field=>delete spec[field]);
            all[`${name}${letter}`] = { ...spec, sig: signatureAt(spec.sig, letter),
                handler: (/** @type {any} */ args, /** @type {any} */ frame)=>
                    handler(args, text, frame) };
        }
        if (entry.bare)
        {
            all[name] = all[`${name}A`];
        }
    }
    return /** @type {any} */ (all);
}
