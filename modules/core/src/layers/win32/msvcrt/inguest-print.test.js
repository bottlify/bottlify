/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The printf family in the guest: its x86 answers as its JavaScript, input by
 * input, on cork's test machine; and its JavaScript renders what the host's
 * printer (`format.js`) renders, for random formats of every flag, width,
 * precision, modifier and conversion it takes -- the gate -- the text, its
 * length and what %n wrote, byte for byte, in every style a runtime writes
 * numbers in. Its x86-64 answers as its
 * JavaScript run with pointers of eight bytes, the same cases laid out as a
 * 64-bit `va_list` is: slots of eight bytes, an integer's upper half
 * whatever the caller left there.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compiledAt } from '../../../system/guest-code.js';
import { COMPILED } from './inguest-print.calls.js';
import * as sources from './inguest-print.js';
import { MSVCRT_STYLE, formatToString, wideSlots } from './format.js';
import { DATA, DATA_END, equivalence, random }
    from '../../../../scripts/guest-code/equivalence.mjs';

/** `_set_output_format`'s word, which the code is placed with the address of. */
const FORMAT_WORD = DATA + 0x6f0;
const placedOf = (/** @type {32 | 64} */ bits)=>Object.fromEntries(
    Object.entries(COMPILED).flatMap(([name, fn])=>{
        const record = /** @type {any} */ (fn.at(bits));
        return record === undefined ? [] : [[name, record.tables?.OUTPUT_FORMAT === undefined
            ? record : { ...record,
                code: compiledAt(record, 0, 0, { OUTPUT_FORMAT: FORMAT_WORD }) }]];
    }));
sources.OUTPUT_FORMAT[0] = FORMAT_WORD;
// The i386 alone, on 4-byte slots; the x86-64 apart, on its own layout.
const narrow = equivalence(/** @type {any} */ (placedOf(32)), sources, undefined, {});
const wide64 = equivalence(/** @type {any} */ (placedOf(32)), sources, undefined,
    /** @type {any} */ (placedOf(64)));
/** @type {typeof narrow.same} */
const same = (name, input, double)=>narrow.same(name, { teb: BLOCK, ...input }, double);
/** @type {typeof wide64.sameAt64} */
const sameAt64 = (name, input, double)=>wide64.sameAt64(name, { teb: BLOCK, ...input }, double);
/** The host's printer, as a stand-in: an answer of its own, nothing written. */
const HANDED = { host: ()=>0x7ffffff0 };

const FORMAT = DATA;
const LIST = DATA + 0x200;
const STRINGS = DATA + 0x400;
const COUNTS = DATA + 0x600;
const BUFFER = DATA + 0x800;
const SIZE = 0xa00;
/** The room a number's text is made in: the thread's, none of the program's memory. */
const ROOM = DATA + SIZE;
/** A thread's block past what a case compares. */
const BLOCK = DATA_END + 0x1000;
/** The styles, as the code has them and as the host's printer does. */
const STYLES = [[0, MSVCRT_STYLE], [2, { ...MSVCRT_STYLE, exponentDigits: 2 }],
    [1 | 2, { ...MSVCRT_STYLE, exactDigits: true, exponentDigits: 2 }],
    [1 | 4, { ...MSVCRT_STYLE, exactDigits: true, evenTies: true }]];

const TEXTS = ['', 'a', 'Hello', 'path\\to\\file.dds', '\xe9t\xe9', 'x'.repeat(40)];

/** An integer of every size and sign. @param {() => number} next */
const integerOf = next=>[0, 1, 7, 255, 0x7fffffff, 0x80000000, 0xffffffff, 0x10000, 0x8000,
    123456789, next(), -(next() % 1000) >>> 0][next() % 12];

/**
 * A double as a slot of the list: two dwords of a 32-bit one, one quadword of a 64-bit.
 *
 * @typedef {{ low: number, high: number }} DoubleSlot
 * @typedef {number | DoubleSlot} Slot
 */

const DOUBLE = new DataView(new ArrayBuffer(8));
/** @param {number} value @returns {DoubleSlot} */
const slotOf = value=>{
    DOUBLE.setFloat64(0, value, true);
    return { low: DOUBLE.getUint32(0, true), high: DOUBLE.getUint32(4, true) };
};

/** A double of every size, on a tie, beside one, and none. @param {() => number} next */
const doubleOf = next=>{
    const sign = next() % 2 === 0 ? 1 : -1;
    const places = 10 ** (next() % 8);
    const some = next() / 2 ** 32;
    return sign * [0, 1, 0.5, 0.125, 9.995, 99.9999999, 59.94, 2 ** 31, 2 ** 31 - 0.5, 1e300,
        Infinity, NaN, 5e-324, next() / places, some, some * 1e-9, next() % 1000 / 8,
        next() % 100000 / 100, next() + some, 999999.5, 0.00099995, 2 ** 62 * (1 + some),
        next() * places * 1e4, some * 2 ** -44, 1e15 + next() / 8, 2 ** -76, 9.5 * places
    ][next() % 27];
};

/** The list as the host's printer takes it: its dwords, the slots a 64-bit caller's or not.
 * @param {Uint8Array} memory @param {number} slotBytes */
const listOf = (memory, slotBytes)=>{
    const view = new DataView(memory.buffer);
    const dwords = Array.from({ length: 16 * slotBytes }, (_, k)=>
        view.getInt32(LIST - DATA + k * 4, true));
    return slotBytes === 8 ? wideSlots(dwords) : dwords;
};

/**
 * A random format, its pieces each from what msvcrt takes, and the va_list's
 * slots it reads: an integer for '*', a string or null for %s, a count's place
 * or null for %n, an integer for the rest.
 *
 * @param {() => number} next
 * @returns {{ format: string, slots: Slot[] }}
 */
function caseOf(next){
    let format = '';
    /** @type {Slot[]} */
    const slots = [];
    const pieces = 1 + next() % 5;
    for (let p = 0; p < pieces; p++)
    {
        if (next() % 3 === 0)
        {
            format += ['abc', ' ', '=', 'É', '%%'][next() % 5];
            continue;
        }
        format += '%';
        for (let f = next() % 3; f > 0; f--)
        {
            format += '-0+ #'[next() % 5];
        }
        const width = next() % 5;
        if (width === 1 || width === 2)
        {
            slots.push([5, -3, 0, 12, -1, 40][next() % 6] >>> 0);
        }
        format += width === 0 ? '' : width === 1 ? '*' : width === 2 ? '*1'
            : String(next() % 14);
        const precision = next() % 5;
        if (precision === 2)
        {
            slots.push([3, -2, 0, 9][next() % 4] >>> 0);
        }
        format += precision === 0 ? '' : precision === 1 ? '.' : precision === 2 ? '.*'
            : `.${next() % 12}`;
        const modifier = ['', '', 'h', 'l', 'hh', 'I32', 'I', 'z', 't', 'F', 'N', 'hl', 'll',
            'I64', 'w', 'L', 'j'][next() % 17];
        format += modifier;
        let conversion = 'diouxXcspn%diouxXsCSaIyqfffeEgGg'[next() % 32];
        if (['I', 'z', 't'].includes(modifier) && !'diouxX'.includes(conversion))
        {
            // Before anything but an integer the letter is itself the conversion, one msvcrt
            // does not know: what follows it is a letter of the text, never a '%'.
            conversion = 'q';
        }
        format += conversion;
        if (conversion === 'q')
        {
            // No argument.
        }
        else if (['ll', 'I64', 'L', 'j'].includes(modifier) && 'diouxX'.includes(conversion))
        {
            slots.push({ low: integerOf(next), high: [0, 0, -1, 1, next()][next() % 5] >>> 0 });
        }
        else if ('sS'.includes(conversion))
        {
            slots.push(next() % 5 === 0 ? 0 : STRINGS + 64 * (next() % TEXTS.length));
        }
        else if (conversion === 'n')
        {
            slots.push(next() % 5 === 0 ? 0 : COUNTS + 4 * (next() % 8));
        }
        else if ('feEgG'.includes(conversion))
        {
            slots.push(slotOf(doubleOf(next)));
        }
        else if ('diouxXcCp'.includes(conversion))
        {
            slots.push(integerOf(next));
        }
    }
    return { format, slots };
}

/**
 * The memory of a case: the format, the list, the strings. A slot of eight
 * bytes holds a pointer whole and an integer in its lower half, the upper
 * one left as a caller may leave it.
 *
 * @param {string} format @param {Slot[]} slots @param {number} [slotBytes]
 */
function memoryOf(format, slots, slotBytes = 4){
    const bytes = new Uint8Array(SIZE + 0x80);
    const view = new DataView(bytes.buffer);
    [...format, '\0'].forEach((c, i)=>{
        bytes[FORMAT - DATA + i] = c.charCodeAt(0);
    });
    view.setUint32(FORMAT_WORD - DATA, slots.length & 1, true);
    let at = LIST - DATA;
    slots.forEach((slot, i)=>{
        if (typeof slot !== 'number')
        {
            view.setUint32(at, slot.low, true);
            view.setUint32(at + 4, slot.high, true);
            at += 8;
            return;
        }
        view.setUint32(at, slot >>> 0, true);
        const pointer = slot === 0 || slot >= DATA && slot < DATA + SIZE;
        if (slotBytes === 8 && !pointer)
        {
            view.setUint32(at + 4, Math.imul(slot, 0x9e3779b1) + i, true);
        }
        at += slotBytes;
    });
    TEXTS.forEach((text, k)=>[...text, '\0'].forEach((c, i)=>{
        bytes[STRINGS - DATA + 64 * k + i] = c.charCodeAt(0);
    }));
    return bytes;
}

test('the printers in the guest answer, write and count as their JavaScript', ()=>{
    const next = random(41);
    for (let round = 0; round < 300; round++)
    {
        const { format, slots } = caseOf(next);
        const memory = /** @type {[number, Uint8Array][]} */ ([[DATA, memoryOf(format, slots)]]);
        const count = [0, 1, 5, 16, 200][next() % 5];
        same('vsprintf', { stack: [BUFFER, FORMAT, LIST], memory }, HANDED);
        same('_vsnprintf', { stack: [BUFFER, count, FORMAT, LIST], memory }, HANDED);
        same('_vscprintf', { stack: [FORMAT, LIST], memory }, HANDED);
        const size = [1, 8, 64, 300][next() % 4];
        const limit = [0xffffffff, 0, 7, 100][next() % 4];
        same('_vsnprintf_s', { stack: [BUFFER, size, limit, FORMAT, LIST], memory }, HANDED);
        const wide = /** @type {[number, Uint8Array][]} */ ([[DATA, memoryOf(format, slots, 8)]]);
        sameAt64('vsprintf', { stack: [BUFFER, FORMAT, LIST], memory: wide }, HANDED);
        sameAt64('_vsnprintf', { stack: [BUFFER, count, FORMAT, LIST], memory: wide }, HANDED);
        sameAt64('_vscprintf', { stack: [FORMAT, LIST], memory: wide }, HANDED);
        sameAt64('_vsnprintf_s', { stack: [BUFFER, size, limit, FORMAT, LIST], memory: wide },
            HANDED);
        same('vsprintf_s', { stack: [BUFFER, size, FORMAT, LIST], memory }, HANDED);
        sameAt64('vsprintf_s', { stack: [BUFFER, size, FORMAT, LIST], memory: wide }, HANDED);
    }
});

test('the UCRT\'s printers take their options quadword as two slots at 32 bits and one register'
    + ' at 64, and answer as their JavaScript under every behaviour the options pick', ()=>{
    const next = random(44);
    for (let round = 0; round < 300; round++)
    {
        const { format, slots } = caseOf(next);
        const memory = /** @type {[number, Uint8Array][]} */ ([[DATA, memoryOf(format, slots)]]);
        const wide = /** @type {[number, Uint8Array][]} */ ([[DATA, memoryOf(format, slots, 8)]]);
        // The upper half of the options, and a locale, are whatever the caller left.
        // And whether a tie goes to the even digit, and an exponent has three.
        const options = [0, 1, 2, 3][next() % 4] | [0, 0x10, 0x20, 0x30][next() % 4];
        const high = next();
        const buffer = next() % 6 === 0 ? 0 : BUFFER;
        const count = [0, 1, 5, 16, 200, 0xffffffff][next() % 6];
        const format_ = next() % 30 === 0 ? 0 : FORMAT;
        for (const name of ['__stdio_common_vsprintf', '__stdio_common_vsprintf_s'])
        {
            same(name, { stack: [options, high, buffer, count, format_, 0x5eed, LIST], memory },
                HANDED);
            sameAt64(name, { stack: [options, high, buffer, count, format_, 0x5eed, LIST],
                memory: wide }, HANDED);
        }
    }
});

test('printInto renders what the host\'s printer renders: the text, its length and %n, on'
    + ' slots of four bytes and of eight', ()=>{
    for (const slotBytes of [4, 8])
    {
        const next = random(43);
        let rendered = 0;
        for (let round = 0; round < 6000; round++)
        {
            const { format, slots } = caseOf(next);
            const guestMemory = memoryOf(format, slots, slotBytes);
            const [style, written] = /** @type {[number, any]} */ (STYLES[round % 4]);
            const hostMemory = guestMemory.slice();
            const view = new DataView(guestMemory.buffer);
            const at = (/** @type {number} */ address)=>address - DATA;
            const helpers = {
                u8: (/** @type {number} */ a)=>guestMemory[at(a)],
                u16: (/** @type {number} */ a)=>view.getUint16(at(a), true),
                u32: (/** @type {number} */ a)=>view.getUint32(at(a), true),
                ptr: (/** @type {number} */ a)=>view.getUint32(at(a), true)
                    + (slotBytes === 8 ? view.getUint32(at(a) + 4, true) * 2 ** 32 : 0),
                setU8: (/** @type {number} */ a, /** @type {number} */ v)=>{
                    guestMemory[at(a)] = v;
                },
                setU32: (/** @type {number} */ a, /** @type {number} */ v)=>
                    view.setUint32(at(a), v >>> 0, true),
                pointerBytes: slotBytes,
            };
            if (sources.formatInGuest(helpers, FORMAT, LIST, style) === 0)
            {
                continue;
            }
            rendered++;
            const total = sources.printInto(helpers, BUFFER, 0x180, FORMAT, LIST, 1,
                ROOM, style);
            const hostView = new DataView(hostMemory.buffer);
            const text = formatToString(format, listOf(hostMemory, slotBytes), pointer=>{
                let end = at(pointer);
                while (hostMemory[end] !== 0)
                {
                    end++;
                }
                return String.fromCharCode(...hostMemory.subarray(at(pointer), end));
            }, {
                cLocale: true,
                style: written,
                readWideString: pointer=>{
                    let read = '';
                    for (let a = at(pointer); hostView.getUint16(a, true) !== 0; a += 2)
                    {
                        read += String.fromCharCode(hostView.getUint16(a, true));
                    }
                    return read;
                },
                writeCount: (pointer, value)=>{
                    if (pointer !== 0)
                    {
                        hostView.setInt32(at(pointer), value, true);
                    }
                },
            });
            const label = `${slotBytes}-byte slots, round ${round}: ${JSON.stringify(format)}`;
            assert.equal(total, text.length, `${label}: the length`);
            assert.equal(String.fromCharCode(...guestMemory.subarray(at(BUFFER),
                at(BUFFER) + Math.min(total, 0x180))), text.slice(0, 0x180), `${label}: the text`);
            assert.deepEqual([...guestMemory.subarray(at(COUNTS), at(COUNTS) + 32)],
                [...hostMemory.subarray(at(COUNTS), at(COUNTS) + 32)], `${label}: what %n wrote`);
        }
        assert.ok(rendered > 2000, `${slotBytes}: ${rendered} formats rendered in the guest`);
    }
});

/**
 * The memory of a wide case: the format and the strings in units, the list as
 * `memoryOf` lays it.
 *
 * @param {string} format @param {Slot[]} slots @param {number} [slotBytes]
 */
function wideMemoryOf(format, slots, slotBytes = 4){
    const bytes = memoryOf('', slots, slotBytes);
    const view = new DataView(bytes.buffer);
    [...format, '\0'].forEach((c, i)=>view.setUint16(FORMAT - DATA + 2 * i, c.charCodeAt(0), true));
    bytes.fill(0, STRINGS - DATA, COUNTS - DATA);
    TEXTS.forEach((text, k)=>[...text, '\0'].forEach((c, i)=>{
        view.setUint16(STRINGS - DATA + 64 * k + 2 * i, c.charCodeAt(0), true);
    }));
    return bytes;
}

test('printIntoWide renders what the host\'s wide printer renders: the text in units, its'
    + ' length and %n, on slots of four bytes and of eight; a narrow string the host\'s', ()=>{
    for (const slotBytes of [4, 8])
    {
        const next = random(45);
        let rendered = 0;
        for (let round = 0; round < 6000; round++)
        {
            const { format, slots } = caseOf(next);
            const guestMemory = wideMemoryOf(format, slots, slotBytes);
            const [style, written] = /** @type {[number, any]} */ (STYLES[round % 4]);
            const hostMemory = guestMemory.slice();
            const view = new DataView(guestMemory.buffer);
            const at = (/** @type {number} */ address)=>address - DATA;
            const helpers = {
                u8: (/** @type {number} */ a)=>guestMemory[at(a)],
                u16: (/** @type {number} */ a)=>view.getUint16(at(a), true),
                u32: (/** @type {number} */ a)=>view.getUint32(at(a), true),
                ptr: (/** @type {number} */ a)=>view.getUint32(at(a), true)
                    + (slotBytes === 8 ? view.getUint32(at(a) + 4, true) * 2 ** 32 : 0),
                setU8: (/** @type {number} */ a, /** @type {number} */ v)=>{
                    guestMemory[at(a)] = v;
                },
                setU16: (/** @type {number} */ a, /** @type {number} */ v)=>
                    view.setUint16(at(a), v, true),
                setU32: (/** @type {number} */ a, /** @type {number} */ v)=>
                    view.setUint32(at(a), v >>> 0, true),
                pointerBytes: slotBytes,
            };
            if (sources.formatInGuestWide(helpers, FORMAT, LIST, style) === 0)
            {
                continue;
            }
            rendered++;
            const total = sources.printIntoWide(helpers, BUFFER, 0x100, FORMAT, LIST, 1,
                ROOM, style);
            const hostView = new DataView(hostMemory.buffer);
            const readWide = (/** @type {number} */ pointer)=>{
                let text = '';
                for (let a = at(pointer); hostView.getUint16(a, true) !== 0; a += 2)
                {
                    text += String.fromCharCode(hostView.getUint16(a, true));
                }
                return text;
            };
            const text = formatToString(format, listOf(hostMemory, slotBytes), pointer=>{
                const from = at(pointer);
                return String.fromCharCode(...hostMemory.subarray(from,
                    hostMemory.indexOf(0, from)));
            }, {
                cLocale: true,
                wide: true,
                style: written,
                readWideString: readWide,
                writeCount: (pointer, value)=>{
                    if (pointer !== 0)
                    {
                        hostView.setInt32(at(pointer), value, true);
                    }
                },
            });
            const label = `${slotBytes}-byte slots, round ${round}: ${JSON.stringify(format)}`;
            assert.equal(total, text.length, `${label}: the length`);
            const units = [];
            for (let i = 0; i < Math.min(total, 0x100); i++)
            {
                units.push(view.getUint16(at(BUFFER) + 2 * i, true));
            }
            assert.equal(String.fromCharCode(...units), text.slice(0, 0x100), `${label}: the text`);
            assert.deepEqual([...guestMemory.subarray(at(COUNTS), at(COUNTS) + 32)],
                [...hostMemory.subarray(at(COUNTS), at(COUNTS) + 32)], `${label}: what %n wrote`);
        }
        assert.ok(rendered > 1500, `${slotBytes}: ${rendered} formats rendered in the guest`);
    }
});

test('the wide printers in the guest answer, write and count as their JavaScript, the UCRT\'s'
    + ' options two slots at 32 bits and one register at 64', ()=>{
    const next = random(46);
    for (let round = 0; round < 300; round++)
    {
        const { format, slots } = caseOf(next);
        const memory = /** @type {[number, Uint8Array][]} */ ([[DATA, wideMemoryOf(format,
            slots)]]);
        const wide = /** @type {[number, Uint8Array][]} */ ([[DATA, wideMemoryOf(format, slots,
            8)]]);
        const buffer = next() % 6 === 0 ? 0 : BUFFER;
        const count = [0, 1, 5, 16, 200, 0xffffffff][next() % 6];
        const size = [1, 8, 64, 200][next() % 4];
        // And whether a tie goes to the even digit, and an exponent has three.
        const options = [0, 1, 2, 3][next() % 4] | [0, 0x10, 0x20, 0x30][next() % 4];
        const high = next();
        const format_ = next() % 30 === 0 ? 0 : FORMAT;
        same('_vsnwprintf', { stack: [buffer, count, format_, LIST], memory }, HANDED);
        sameAt64('_vsnwprintf', { stack: [buffer, count, format_, LIST], memory: wide }, HANDED);
        same('vswprintf', { stack: [buffer, format_, LIST], memory }, HANDED);
        sameAt64('vswprintf', { stack: [buffer, format_, LIST], memory: wide }, HANDED);
        same('_vscwprintf', { stack: [format_, LIST], memory }, HANDED);
        sameAt64('_vscwprintf', { stack: [format_, LIST], memory: wide }, HANDED);
        same('vswprintf_s', { stack: [buffer, size, format_, LIST], memory }, HANDED);
        sameAt64('vswprintf_s', { stack: [buffer, size, format_, LIST], memory: wide }, HANDED);
        for (const name of ['__stdio_common_vswprintf', '__stdio_common_vswprintf_s'])
        {
            same(name, { stack: [options, high, buffer, count, format_, 0x5eed, LIST], memory },
                HANDED);
            sameAt64(name, { stack: [options, high, buffer, count, format_, 0x5eed, LIST],
                memory: wide }, HANDED);
        }
    }
});

test('a text that fits is rendered once, narrow and wide', ()=>{
    for (const [name, unit] of /** @type {const} */ ([['_vsnprintf', 1], ['_vsnwprintf', 2]]))
    {
        const bytes = new Uint8Array(0x400);
        const view = new DataView(bytes.buffer);
        const [PATTERN, TEXT, PLACES, OUT] = [0x100, 0x140, 0x180, 0x200];
        const put = (/** @type {number} */ at, /** @type {string} */ text)=>[...text].forEach(
            (c, i)=>{ bytes[at + i * unit] = c.charCodeAt(0); });
        put(PATTERN, '%s=%d');
        put(TEXT, 'health');
        view.setUint32(PLACES, TEXT, true);
        view.setUint32(PLACES + 4, 42, true);
        const read = { format: 0, text: 0, written: 0 };
        const counted = (/** @type {number} */ at)=>{
            read.format += Number(at >= PATTERN && at < TEXT);
            read.text += Number(at >= TEXT && at < PLACES);
        };
        const stored = (/** @type {number} */ at)=>{ read.written += Number(at >= OUT); };
        const answer = /** @type {any} */ (sources)[name]({ pointerBytes: 4,
            teb: ()=>0x300,
            u32: (/** @type {number} */ at)=>(at === FORMAT_WORD ? 0 : view.getUint32(at, true)),
            u8: (/** @type {number} */ at)=>(counted(at), bytes[at]),
            u16: (/** @type {number} */ at)=>(counted(at), view.getUint16(at, true)),
            ptr: (/** @type {number} */ at)=>view.getUint32(at, true),
            setU8: (/** @type {number} */ at, /** @type {number} */ x)=>{
                stored(at);
                bytes[at] = x;
            },
            setU16: (/** @type {number} */ at, /** @type {number} */ x)=>{
                stored(at);
                view.setUint16(at, x, true);
            },
            setU32: (/** @type {number} */ at, /** @type {number} */ x)=>
                view.setUint32(at, x, true),
            host: ()=>assert.fail('handed over') }, OUT, 32, PATTERN, PLACES);
        assert.equal(answer, 9);
        assert.equal(read.written, 10, `${name}: nine characters and the terminator, once`);
        assert.equal(read.text, 13, `${name}: the string's length, then its characters`);
    }
});

test('every double the guest takes is written as the host writes it, whatever the precision', ()=>{
    const room = new Uint8Array(0x80);
    const view = new DataView(new ArrayBuffer(8));
    const helpers = { u8: (/** @type {number} */ at)=>room[at],
        setU8: (/** @type {number} */ at, /** @type {number} */ value)=>{ room[at] = value; },
        u32: (/** @type {number} */ at)=>view.getUint32(at, true) };
    const next = random(47);
    let here = 0;
    const rounds = 60_000;
    for (let round = 0; round < rounds; round++)
    {
        const value = Math.abs(doubleOf(next));
        const places = [-1, next() % 10, next() % 33][next() % 3];
        const conversion = 'fegEG'[next() % 5];
        const alt = next() % 4 === 0 ? 1 : 0;
        view.setFloat64(0, value, true);
        const { low, high } = slotOf(value);
        if (sources.realInGuest(helpers, 0, places) === 0)
        {
            assert.ok(!Number.isFinite(value) || value >= 2 ** 63 || value < 2 ** -76, `${value}`);
            continue;
        }
        here++;
        for (const [style, written] of /** @type {[number, any][]} */ (STYLES))
        {
            const length = sources.realText(helpers, 0, low, high, conversion.charCodeAt(0),
                places, alt, style);
            const format = `%${alt ? '#' : ''}${places < 0 ? '' : `.${places}`}${conversion}`;
            assert.equal(String.fromCharCode(...room.subarray(0, length)), formatToString(format,
                [low | 0, high | 0], ()=>'', { style: written }),
            `${format} of ${value}, ${style}`);
        }
    }
    assert.ok(here > rounds / 2, `${here} of ${rounds} here`);
});
