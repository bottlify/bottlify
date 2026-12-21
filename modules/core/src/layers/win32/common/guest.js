/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The guest's memory as every win32 handler reads and writes it: the memory
 * layer's port at the process's width (`system/port.js`), and the process's
 * text beside it, which the port does not know (the ANSI page is kernel32's).
 * Built once per process and handed to each library (`host.guest`), and to
 * the layers beside it through its api.
 *
 * Text is one reader and one writer with the width a modifier (`text`,
 * `setText`: ANSI or UTF-16), and every A/W pair's guest text goes through
 * them; `cstr`, `wstr`, `writeAnsi` and `writeWide` are the two widths named.
 * A string read stops at its terminator or at `limit` bytes, whichever comes
 * first: a handler's limit is the most of a string it reads (a fixed char[32]
 * field holds exactly that, terminated or not), so a longer string is cut
 * there rather than refused out of the host. A counted string (a
 * UNICODE_STRING's buffer) is its length whole. Only memory that is not
 * there is a fault, as the processor's would be.
 */

import { readGuestText } from '../../../system/text.js';
import { encodeAnsiInto } from '../kernel32/locale.js';
import { readGuid, parseGuid } from '../../../system/guid.js';
import { encodeUtf16Into } from './utf16.js';
import { createPort, verifyGuestRange } from '../../../system/port.js';
import { ByteRange } from '../../../system/byte-range.js';

/**
 * What the view is made over: the memory layer's api, or its accessors.
 *
 * @typedef {import('../../../system/port.js').PortMemory & {
 *     writable?: (address: number, length: number) =>
 *         { bytes: Uint8Array, close: (written: boolean) => void } | null,
 *     assert?: (address: number, length: number, mode: 'read' | 'write') => void,
 *     scanCString: (address: number, limit?: number) => { index: number },
 *     scanWideString: (address: number, limit?: number) => number }} GuestMemory
 */

/**
 * @typedef {Object} GuestText
 * @property {import('../../../system/byte-range.js').ByteRun} [run]  The owning process run.
 * @property {GuestMemory['writable']} [writable]  A synchronous write into guest RAM.
 * @property {GuestMemory['assert']} [assertRange]  The main memory port checks a whole span
 *     before a split write. Raw read/write adapters cannot preflight access.
 * @property {(address: number, wide: boolean, limit?: number) => number} stringByteLength
 *     Bytes before the terminator or up to the field limit, without reopening the range.
 * @property {(address: number, wide: boolean, limit?: number, counted?: boolean) => string} text
 *     A string in the ANSI page or, `wide`, in UTF-16: up to its terminator
 *     or `limit` bytes (not units), whichever comes first; `counted`, the
 *     `limit` bytes whole, as a counted string's length says, a terminator
 *     in them included, none read for a length of 0.
 * @property {(address: number, wide: boolean, limit?: number) => string | null} optionalText
 *     `text` for a string a call may be passed as NULL: null for a NULL
 *     pointer, which a caller tells from an empty string.
 * @property {(address: number, text: string, wide: boolean, room?: number,
 *     terminated?: boolean) => number} setText
 *     The text in the ANSI page or, `wide`, in UTF-16, and a terminator of
 *     its width, cut to `room` with the terminator (bytes, or units `wide`,
 *     as an A or W function's count is); answers the bytes or units written
 *     before the terminator. Nothing is written for no room. Not `terminated`,
 *     the text alone, cut to `room`: what a call copies that counts its output.
 * @property {(address: number, limit?: number) => string} cstr  `text` in ANSI
 * @property {(address: number, limit?: number) => string} wstr  `text` in UTF-16
 * @property {(address: number, text: string, room?: number) => number} writeAnsi
 *     `setText` in ANSI
 * @property {(address: number, text: string, room?: number) => number} writeWide
 *     `setText` in UTF-16
 * @property {(address: number) => string} guid  the GUID there, in its canonical form
 * @property {(address: number, guid: string) => boolean} setGuid
 *     The GUID's sixteen bytes; nothing is written for a string that is no GUID.
 * @property {(object: number, slot: number) => number} method
 *     A COM object's method: the entry at `slot` of the vtable its first
 *     pointer names, pointers of the process's width; what every call a
 *     handler makes into a program's object starts from.
 */

/** @typedef {import('../../../system/port.js').Port & GuestText} Guest */

/**
 * A string's limit that reads it to its terminator however long it is: the
 * scan stops at its region's end, and a string running past it is a fault.
 */
export const WHOLE = 0x7ffffffe;

/** The shared conversion block never grows with the caller's string. */
const textScratch = new Uint8Array(8192);

/** @param {unknown} e */
const unterminated = e=>/** @type {{ code?: unknown }} */ (e)?.code === 'UNTERMINATED';

/**
 * @param {GuestMemory} memory
 * @param {4 | 8} [pointerSize]
 * @param {(address: number, length: number) => boolean} [canWriteDirectly]
 * @returns {Guest}
 */
export function createGuest(memory, pointerSize = 4, canWriteDirectly){
    const { writeU8, writeBytes } = memory;
    /** @type {GuestText['stringByteLength']} */
    const stringByteLength = (address, wide, limit = wide ? 8192 : 4096)=>{
        // A whole number of units: a wide string's odd last byte is no unit.
        const most = wide ? Math.floor((limit ?? 0) / 2) * 2 : (limit ?? 0);
        let length = most;
        try
        {
            length = wide ? memory.scanWideString(address, limit) * 2
                : memory.scanCString(address, limit).index;
        }
        catch (e){
            if (!unterminated(e))
            {
                throw e;
            }
        }
        return length;
    };
    /** @type {GuestText['text']} */
    const text = (address, wide, limit, counted = false)=>{
        const span = counted ? (wide ? Math.floor((limit ?? 0) / 2) * 2 : (limit ?? 0))
            : stringByteLength(address, wide, limit);
        return counted && span <= 0 ? ''
            : readGuestText(port.foldBytes, address, span, wide, memory.readInto);
    };
    /** @type {GuestText['setText']} */
    const setText = (address, value, wide, room = Infinity, terminated = true)=>{
        if (room <= 0)
        {
            return 0;
        }
        const end = terminated ? 1 : 0;
        const count = Math.min(value.length, room - end);
        const length = wide ? (count + end) * 2 : count;
        if (length > textScratch.length)
        {
            // Validate the same span a single write covered before splitting it.
            memory.assert?.(address, length, 'write');
        }
        let at = 0;
        do {
            const size = Math.min(length - at, textScratch.length);
            const bytes = textScratch.subarray(0, size);
            if (wide)
            {
                const last = terminated && at + size === length;
                encodeUtf16Into(bytes, 0, value, last, size / 2 - (last ? 1 : 0), at / 2);
            }
            else
            {
                encodeAnsiInto(value, bytes, 0, at, size);
            }
            writeBytes(address + at, bytes);
            at += size;
        }
        while (at < length);
        if (!wide && terminated)
        {
            writeU8(address + count, 0);
        }
        return count;
    };
    const port = createPort(memory, pointerSize);
    /** @type {Guest} */
    const guest = {
        ...port,
        writable: (address, length)=>canWriteDirectly && !canWriteDirectly(address, length)
            ? null : memory.writable?.(address, length) ?? null,
        assertRange: memory.assert,
        stringByteLength,
        text,
        optionalText: (address, wide, limit)=>(address === 0 ? null : text(address, wide, limit)),
        setText,
        cstr: (address, limit)=>text(address, false, limit),
        wstr: (address, limit)=>text(address, true, limit),
        writeAnsi: (address, value, room)=>setText(address, value, false, room),
        writeWide: (address, value, room)=>setText(address, value, true, room),
        // Formatted where it lies: nothing runs between the read and the text.
        guid: address=>readGuid(port, address),
        method: (object, slot)=>port.ptr(port.ptr(object) + slot * pointerSize),
        setGuid: (address, guid)=>{
            const bytes = parseGuid(guid);
            if (bytes !== null)
            {
                writeBytes(address, bytes);
            }
            return bytes !== null;
        },
    };
    return guest;
}

/**
 * A synchronous codec requiring one Uint8Array. Its result must not retain
 * any input or cross a guest call. Only a disjoint input needs a temporary
 * Cellar placement. Use foldBytes instead for sequential consumers.
 * @template T
 * @param {Guest} guest @param {number} address @param {number} length
 * @param {(bytes: Uint8Array) => T} read
 * @returns {T}
 */
export function withGuestBytes(guest, address, length, read){
    const direct = guest.contiguous(address, length);
    if (direct)
    {
        return read(direct);
    }
    verifyGuestRange(guest, address, length);
    const block = new ByteRange(guest.run);
    try
    {
        block.reserve(length);
        guest.snapshot(address, length, block.bytes);
        return read(block.bytes);
    }
    finally
    {
        block.dispose();
    }
}
