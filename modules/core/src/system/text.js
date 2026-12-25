/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Text: the codecs every layer decodes and encodes with, made once, and
 * Windows' own case rule for names.
 *
 * A TextDecoder made per call is an object and its native state thrown away
 * per call; the ones here live as long as the module. None of them streams,
 * so one instance serves every caller.
 *
 * Windows compares names - files, registry keys and values, environment
 * variables, window classes, modules - by upper-casing each UTF-16 unit
 * through one table (RtlUpcaseUnicodeChar, l_intl.nls), one unit to one unit.
 * JavaScript's case mapping is not that table: it maps 'ß' to "SS" and the
 * Turkish dotted capital to two units, and it maps characters whose mapping
 * does not round-trip (U+0131 to 'I', the Kelvin sign to 'k', U+03C2 to U+03A3, U+01C5 to
 * U+01C4), which Windows' table leaves alone. The table is Unicode's simple case
 * mapping with every mapping that does not come back to where it started
 * removed - the rule Wine's generator writes l_intl.nls by, and what Wine's
 * conformance tests check against Windows (RtlUpcaseUnicodeChar over Latin-1:
 * 'ÿ' to U+0178, 'µ' and 'ß' kept). It is built here from the engine's own
 * Unicode data, a page of 256 units at a time as a page is first met.
 */

import { writeRange } from './port.js';

/** @type {boolean | undefined} */
let acceptsShared;
/** @type {Uint8Array<ArrayBuffer> | undefined} */
let decoderScratch;
const plainBlock = ()=>decoderScratch ??= new Uint8Array(4096);
const SHORT_INPUT = 256;
/** @type {Uint8Array<ArrayBuffer>[]} */
const prefixes = [];

/** @param {number} length */
function plainInput(length){
    return length > SHORT_INPUT ? plainBlock().subarray(0, length)
        : prefixes[length] ??= plainBlock().subarray(0, length);
}

const MORE = Object.freeze({ stream: true });

/**
 * Probe the host once with an empty view, independent of the caller's decoder
 * state and of malformed input. Hosts requiring plain memory share one bounded
 * buffer. The decoder carries unfinished characters and BOM state across chunks.
 *
 * @param {TextDecoder} decoder
 * @param {ArrayBufferView | ArrayBuffer} bytes
 * @param {boolean} [more]
 */
function decode(decoder, bytes, more = false){
    if (typeof SharedArrayBuffer !== 'function' || !('buffer' in bytes)
        || !(bytes.buffer instanceof SharedArrayBuffer))
    {
        return decoder.decode(bytes, more ? MORE : undefined);
    }
    if (acceptsShared === undefined)
    {
        try
        {
            utf8Decoder.decode(new Uint8Array(bytes.buffer, 0, 0));
            acceptsShared = true;
        }
        catch (e){
            if (!(e instanceof TypeError))
            {
                throw e;
            }
            acceptsShared = false;
        }
    }
    if (acceptsShared)
    {
        return decoder.decode(bytes, more ? MORE : undefined);
    }
    const block = plainBlock();
    const input = bytes instanceof Uint8Array ? bytes
        : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let at = 0;
    let text = '';
    try
    {
        while (input.length - at > block.length)
        {
            writeRange(block, 0, input.subarray(at, at + block.length));
            text += decoder.decode(block, MORE);
            at += block.length;
        }
        writeRange(block, 0, at ? input.subarray(at) : input);
        const tail = plainInput(input.length - at);
        return text + decoder.decode(tail, more ? MORE : undefined);
    }
    catch (e){
        // A fatal error inside a streamed block can leave the decoder mid-input.
        // End that stream before the next caller reuses the cached decoder.
        try
        {
            decoder.decode();
        }
        catch {
            // An unfinished trailing unit can fail too. Keep the original error.
        }
        throw e;
    }
}

/**
 * A decoder wrapped so it takes bytes wherever they are.
 *
 * @param {TextDecoder} decoder
 */
const decoding = decoder=>Object.freeze({
    /** @param {ArrayBufferView | ArrayBuffer} bytes @returns {string} */
    decode: bytes=>decode(decoder, bytes),
});

const encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

/**
 * UTF-8. Decoding replaces what is malformed with U+FFFD and drops a leading
 * byte order mark, as TextDecoder does by default.
 */
export const utf8 = Object.freeze({
    ...decoding(utf8Decoder),
    /** @param {string} text @returns {Uint8Array<ArrayBuffer>} */
    encode: text=>encoder.encode(text),
    /**
     * Into a destination given, without a buffer of its own; `read` is the
     * units of `text` used, `written` the bytes.
     *
     * @param {string} text @param {Uint8Array} into
     */
    encodeInto: (text, into)=>encoder.encodeInto(text, into),
});

/** UTF-16, low byte first: a wide string's bytes. A leading byte order mark is dropped. */
export const utf16le = decoding(new TextDecoder('utf-16le'));

/** UTF-16, high byte first. A leading byte order mark is dropped. */
export const utf16be = decoding(new TextDecoder('utf-16be'));

/**
 * Windows-1252: what the Encoding Standard means by 'latin1' and 'ascii' -
 * Latin-1, but for 0x80-0x9F, where 1252 has its own characters.
 */
export const windows1252 = decoding(new TextDecoder('windows-1252'));

/**
 * Windows-1252 from 0x80 to 0x9F, where it parts from Latin-1: the character
 * each byte stands for, 0 where the page defines none and the byte reads as
 * its own code point.
 */
const CP1252_C1 = [
    0x20ac, 0x0000, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021,
    0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x0000, 0x017d, 0x0000,
    0x0000, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
    0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x0000, 0x017e, 0x0178,
];
const LATIN1 = windows1252;
const C1 = /[\u0080-\u009f]/;
const C1_ALL = /[\u0080-\u009f]/g;

/** Units given to `String.fromCharCode` at once: well under any engine's argument limit. */
const TEXT_CHUNK = 0x2000;

/** Units made of bytes that are not them already, a chunk at a time. */
const unitScratch = new Uint16Array(TEXT_CHUNK);

/** Whether this host lays a 16-bit unit out low byte first, as the guest does. */
const LITTLE_ENDIAN = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;

/**
 * Bytes of the ANSI page as text. The encoding standard makes 'latin1' a
 * label of windows-1252, and Chrome decodes it so; Node 22 decodes it -- and
 * 'windows-1252' itself -- as ISO-8859-1, reading 0x80 to 0x9F as C1
 * controls, so what those come back as is mapped here and both hosts agree.
 *
 * @param {Uint8Array} bytes
 */
export const decodeAnsiBytes = bytes=>{
    const text = LATIN1.decode(bytes);
    return C1.test(text)
        ? text.replace(C1_ALL, c=>String.fromCharCode(CP1252_C1[c.charCodeAt(0) - 0x80]
            || c.charCodeAt(0)))
        : text;
};

/**
 * UTF-16 units as a string, unit for unit. A Windows string is a sequence of
 * units, not of characters: half a surrogate pair is a legal unit in a file
 * name or a message, and a decoder would replace it with U+FFFD.
 *
 * @param {Uint8Array} bytes  little-endian, an even count
 * @returns {string}
 */
function unitsText(bytes){
    const count = bytes.length >> 1;
    // The units themselves where they lie on a unit's boundary and the host
    // reads them as the guest wrote them; made a chunk at a time otherwise.
    const units = LITTLE_ENDIAN && (bytes.byteOffset & 1) === 0
        ? new Uint16Array(bytes.buffer, bytes.byteOffset, count) : null;
    let text = '';
    for (let at = 0; at < count; at += TEXT_CHUNK)
    {
        const end = Math.min(count, at + TEXT_CHUNK);
        if (units)
        {
            text += String.fromCharCode.apply(null, /** @type {any} */ (units.subarray(at, end)));
            continue;
        }
        for (let i = at; i < end; i++)
        {
            unitScratch[i - at] = bytes[i * 2] | bytes[i * 2 + 1] << 8;
        }
        text += String.fromCharCode.apply(null,
            /** @type {any} */ (unitScratch.subarray(0, end - at)));
    }
    return text;
}

/**
 * @typedef {string | { text: string, low: number }} WidePart
 * @param {WidePart} state @param {number} offset @param {Uint8Array} bytes
 * @returns {WidePart}
 */
function appendWide(state, offset, bytes){
    let text;
    if (typeof state === 'string')
    {
        text = state;
    }
    else
    {
        text = state.text + String.fromCharCode(state.low | bytes[0] << 8);
        bytes = bytes.subarray(1);
    }
    text += unitsText(bytes);
    return (bytes.length & 1) ? { text, low: bytes[bytes.length - 1] } : text;
}

/** The longest string, in bytes, that is looked for among those read before. */
const KEPT_BYTES = 256;
/**
 * How many strings of each width are kept, a power of two. In all at most 800 KB a thread: a string
 * is its units, one byte each or two, and 16 more (`keptTextRoom`). JavaScript's strings lie in no
 * memory of ours, which is why these are outside the guest's.
 */
const KEPT = 1024;
const STRING_HEAD = 16;
const keptNarrow = new Array(KEPT).fill('');
const keptWide = new Array(KEPT).fill('');
/** The bytes looked for: never handed out, as nothing runs between the copy and the answer. */
const wanted = new Uint8Array(KEPT_BYTES);
/** The code each byte of the ANSI page reads as. */
const ansiCodes = Uint16Array.from({ length: 256 }, (_, byte)=>(byte >= 0x80 && byte < 0xa0
    ? CP1252_C1[byte - 0x80] || byte : byte));
/** The first units of `unitScratch`, by how many. @type {Uint16Array[]} */
const firstUnits = [];

/**
 * A short string of the guest's, the one read before where its units are the same: a program
 * names the same files, keys and classes over and over, and a string and its views were made at
 * each. Nothing is made for one that is kept.
 *
 * @param {number} length  bytes, in `wanted` @param {boolean} wide
 */
function keptText(length, wide){
    const unit = wide ? 2 : 1;
    const count = length / unit;
    // Of some sixteen bytes across it, kept within what every engine holds without an object.
    let hash = count;
    const step = (length >> 5) * 2 + 1;
    for (let i = length - 1; i >= 0; i -= step)
    {
        hash = hash * 31 + wanted[i] & 0xffffff;
    }
    const kept = wide ? keptWide : keptNarrow;
    const slot = (hash ^ hash >> 12) & KEPT - 1;
    const text = kept[slot];
    if (text.length === count)
    {
        let same = 0;
        while (same < count && text.charCodeAt(same) === (wide
            ? wanted[same * 2] | wanted[same * 2 + 1] << 8 : ansiCodes[wanted[same]]))
        {
            same++;
        }
        if (same === count)
        {
            return text;
        }
    }
    for (let i = 0; i < count; i++)
    {
        unitScratch[i] = wide ? wanted[i * 2] | wanted[i * 2 + 1] << 8 : ansiCodes[wanted[i]];
    }
    return kept[slot] = String.fromCharCode.apply(null,
        /** @type {any} */ (firstUnits[count] ??= unitScratch.subarray(0, count)));
}

/** What the strings kept on this thread take, and the most they may, for a report. */
export function keptTextRoom(){
    let strings = 0;
    let bytes = 0;
    for (const kept of [keptNarrow, keptWide])
    {
        for (const text of kept)
        {
            strings += text === '' ? 0 : 1;
            // V8 has a byte a unit where every one of them is Latin-1.
            bytes += text === '' ? 0
                : STRING_HEAD + text.length * (/[^\0-\xff]/.test(text) ? 2 : 1);
        }
    }
    return { strings, bytes,
        most: KEPT * (STRING_HEAD + KEPT_BYTES * 2) + KEPT * (STRING_HEAD + KEPT_BYTES) };
}

/** @param {string} text @param {number} offset @param {Uint8Array} bytes */
function appendAnsi(text, offset, bytes){
    return text + decodeAnsiBytes(bytes);
}

/**
 * Windows-1252 or raw UTF-16 units. The only state besides the answer
 * is one low byte where a frame ends in the middle of a unit.
 * @param {import('./port.js').FoldBytes} fold
 * @param {number} address @param {number} length @param {boolean} wide
 * @param {import('./port.js').PortMemory['readInto']} [readInto]
 */
export function readGuestText(fold, address, length, wide, readInto){
    if (readInto && length > 0 && length <= KEPT_BYTES && !(wide && length & 1))
    {
        return readInto(address, length, wanted, 0) ? keptText(length, wide) : '';
    }
    if (!wide)
    {
        return fold(address, length, appendAnsi, '');
    }
    const result = fold(address, length, appendWide, '');
    return typeof result === 'string' ? result : result.text;
}

/** @type {Map<string, Readonly<{ decode: (bytes: ArrayBufferView | ArrayBuffer) => string }>>} */
const byLabel = new Map();

/**
 * A decoder for any Encoding Standard label (a code page's), made the first
 * time it is asked for. `fatal` throws on malformed bytes instead of
 * replacing them. An unknown label throws, as TextDecoder does.
 *
 * @param {string} label @param {{ fatal?: boolean }} [options]
 */
export function decoderFor(label, { fatal = false } = {}){
    const key = `${fatal ? '!' : ''}${label}`;
    let found = byLabel.get(key);
    if (!found)
    {
        found = decoding(new TextDecoder(label, { fatal }));
        byLabel.set(key, found);
    }
    return found;
}

/**
 * A decoder of one stream whose pieces may split a character: `decode` gives
 * the text complete so far, `end` the rest. Made per stream, as it holds the
 * stream's unfinished character.
 *
 * @param {string} [label]
 */
export function streamDecoder(label = 'utf-8'){
    const decoder = new TextDecoder(label);
    return {
        /** @param {ArrayBufferView | ArrayBuffer} bytes @returns {string} */
        decode: bytes=>decode(decoder, bytes, true),
        /** @returns {string} */
        end: ()=>decoder.decode(),
    };
}

/** Each 256-unit page of the upper-case table, made as it is first used. */
const upperPages = /** @type {(Uint16Array | undefined)[]} */ (new Array(256));
/** And of the lower-case one. */
const lowerPages = /** @type {(Uint16Array | undefined)[]} */ (new Array(256));

/** @type {Map<number, number> | null} */
let titlecaseOf = null;

/**
 * Unicode's simple upper case of a unit, or the unit. Where the engine's
 * (full) mapping is longer than one unit the simple one is either none (ß,
 * the ligatures) or, for a small letter with ypogegrammeni, its titlecase
 * letter: the one titlecase letter whose lower case it is.
 *
 * @param {number} unit @returns {number}
 */
function simpleUpper(unit){
    const upper = String.fromCharCode(unit).toUpperCase();
    if (upper.length === 1)
    {
        return upper.charCodeAt(0);
    }
    if (!titlecaseOf)
    {
        titlecaseOf = new Map();
        const titlecase = /\p{Lt}/u;
        for (let at = 0; at < 0x10000; at++)
        {
            const one = String.fromCharCode(at);
            const lower = titlecase.test(one) ? one.toLowerCase() : '';
            if (lower.length === 1)
            {
                titlecaseOf.set(lower.charCodeAt(0), at);
            }
        }
    }
    return titlecaseOf.get(unit) ?? unit;
}

/** @param {number} unit @returns {number} */
function simpleLower(unit){
    const lower = String.fromCharCode(unit).toLowerCase();
    return lower.length === 1 ? lower.charCodeAt(0) : unit;
}

/** @param {number} page @returns {Uint16Array} */
function upperPage(page){
    const table = new Uint16Array(256);
    for (let at = 0; at < 256; at++)
    {
        const unit = page << 8 | at;
        const upper = simpleUpper(unit);
        table[at] = upper !== unit && simpleLower(upper) === unit ? upper : unit;
    }
    upperPages[page] = table;
    return table;
}

/** @param {number} page @returns {Uint16Array} */
function lowerPage(page){
    const table = new Uint16Array(256);
    for (let at = 0; at < 256; at++)
    {
        const unit = page << 8 | at;
        const lower = simpleLower(unit);
        table[at] = lower !== unit && upcaseUnit(lower) === unit ? lower : unit;
    }
    lowerPages[page] = table;
    return table;
}

/**
 * A UTF-16 unit in upper case by Windows' table (RtlUpcaseUnicodeChar). A
 * surrogate is a unit like any other and has no case.
 *
 * @param {number} unit @returns {number}
 */
export function upcaseUnit(unit){
    if (unit < 0x80)
    {
        return unit >= 0x61 && unit <= 0x7a ? unit - 0x20 : unit;
    }
    return (upperPages[unit >>> 8] ?? upperPage(unit >>> 8))[unit & 0xff];
}

/**
 * A UTF-16 unit in lower case by the same table (RtlDowncaseUnicodeChar):
 * only where upper-casing the result gives the unit back.
 *
 * @param {number} unit @returns {number}
 */
export function downcaseUnit(unit){
    if (unit < 0x80)
    {
        return unit >= 0x41 && unit <= 0x5a ? unit + 0x20 : unit;
    }
    return (lowerPages[unit >>> 8] ?? lowerPage(unit >>> 8))[unit & 0xff];
}

const NON_ASCII = /[^\0-\x7f]/;

/** Units given to String.fromCharCode at once: well under any engine's argument limit. */
const CHUNK = 0x2000;
const scratch = new Uint16Array(CHUNK);

/**
 * Text with each unit mapped, `map` a unit's case by the table.
 *
 * @param {string} text @param {(unit: number) => number} map
 */
function mapUnits(text, map){
    let out = '';
    for (let start = 0; start < text.length; start += CHUNK)
    {
        const end = Math.min(text.length, start + CHUNK);
        for (let at = start; at < end; at++)
        {
            scratch[at - start] = map(text.charCodeAt(at));
        }
        out += String.fromCharCode.apply(null, /** @type {any} */ (scratch.subarray(0, end - start)));
    }
    return out;
}

/**
 * A name as Windows compares it without regard to case: every unit upper-cased
 * by its table, the length never changed. Two names are the same name when
 * their folds are equal; ordering folds as strings orders them as
 * CompareStringOrdinal and NTFS's index do.
 *
 * @param {string} text @returns {string}
 */
export function foldName(text){
    return NON_ASCII.test(text) ? mapUnits(text, upcaseUnit) : text.toUpperCase();
}

/**
 * The lower-case counterpart, for what Windows writes in lower case
 * (RtlDowncaseUnicodeString, CharLower on a wide string).
 *
 * @param {string} text @returns {string}
 */
export function downcaseName(text){
    return NON_ASCII.test(text) ? mapUnits(text, downcaseUnit) : text.toLowerCase();
}

/**
 * Whether two names are one name to Windows.
 *
 * @param {string} a @param {string} b @returns {boolean}
 */
export const sameName = (a, b)=>a.length === b.length && (a === b || foldName(a) === foldName(b));

/**
 * UTF-16 units upper-cased in place, from `start` to `end`.
 *
 * @param {Uint16Array | number[]} units @param {number} [start] @param {number} [end]
 */
export function foldUnits(units, start = 0, end = units.length){
    for (let at = start; at < end; at++)
    {
        units[at] = upcaseUnit(units[at]);
    }
    return units;
}
