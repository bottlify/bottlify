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
 * Text is `A` and `W` (`text.js`): one reader and writer at the ANSI page's
 * width, one at UTF-16's, the same calls on both. `text`, `setText`, `cstr`,
 * `wstr`, `writeAnsi` and `writeWide` are those two under the names of callers
 * not yet given a width of their own; their read limits are in bytes.
 * A string read stops at its terminator or at `limit` bytes, whichever comes
 * first: a handler's limit is the most of a string it reads (a fixed char[32]
 * field holds exactly that, terminated or not), so a longer string is cut
 * there rather than refused out of the host. A counted string (a
 * UNICODE_STRING's buffer) is its length whole. Only memory that is not
 * there is a fault, as the processor's would be.
 */

import { createTexts } from './text.js';
import { readGuid, parseGuid } from '../../../system/guid.js';
import { createPort, observed, verifyGuestRange } from '../../../system/port.js';
import { guestException } from './raise.js';
import { STATUS } from '../ntdll/status.js';
import { ByteRange } from '../../../system/byte-range.js';

/**
 * What the view is made over: the memory layer's api, or its accessors.
 *
 * @typedef {import('../../../system/port.js').PortMemory & {
 *     writable?: (address: number, length: number) =>
 *         { bytes: Uint8Array, close: (written: boolean) => void } | null,
 *     assert?: (address: number, length: number, mode: 'read' | 'write') => void,
 * } & import('./text.js').TextMemory} GuestMemory
 */

/**
 * @typedef {Object} GuestText
 * @property {import('./text.js').Text} A  Text in the process's ANSI page.
 * @property {import('./text.js').Text} W  Text in UTF-16.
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

/**
 * @param {GuestMemory} memory
 * @param {4 | 8} [pointerSize]
 * @param {(address: number, length: number) => boolean} [canWriteDirectly]
 * @returns {Guest}
 */
export function createGuest(memory, pointerSize = 4, canWriteDirectly){
    const { writeBytes } = memory;
    const port = createPort(memory, pointerSize);
    const { A, W } = createTexts(memory, port);
    /** A limit in bytes as the text's units: a wide string's odd last byte is none.
     * @param {import('./text.js').Text} at @param {number | undefined} limit */
    const units = (at, limit)=>(at === W && limit !== undefined ? Math.floor(limit / 2) : limit);
    /** @type {GuestText['stringByteLength']} */
    const stringByteLength = (address, wide, limit)=>{
        const at = wide ? W : A;
        return at.span(address, units(at, limit)) * at.unit;
    };
    /** @type {GuestText['text']} */
    const text = (address, wide, limit, counted = false)=>{
        const at = wide ? W : A;
        const most = units(at, limit);
        return at.counted(address, counted ? Math.max(most ?? 0, 0) : at.span(address, most));
    };
    /** @type {Guest} */
    const guest = {
        ...port,
        writable: (address, length)=>canWriteDirectly && !canWriteDirectly(address, length)
            ? null : memory.writable?.(address, length) ?? null,
        assertRange: memory.assert,
        stringByteLength,
        text,
        optionalText: (address, wide, limit)=>(address === 0 ? null : text(address, wide, limit)),
        A,
        W,
        setText: (address, value, wide, room, terminated)=>
            (wide ? W : A).write(address, value, room, terminated),
        cstr: (address, limit)=>text(address, false, limit),
        wstr: (address, limit)=>text(address, true, limit),
        writeAnsi: (address, value, room)=>A.write(address, value, room),
        writeWide: (address, value, room)=>W.write(address, value, room),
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

/** A page, the least a program's access is told apart by. */
const PAGE = 4096;

/**
 * The guest's memory as the program itself may touch it: a page that is not there, or closed to
 * it, is its access violation, where the engine's own reads go through. For a handler that
 * answers a bad pointer rather than fault on it.
 *
 * @param {Guest} guest
 * @param {(address: number, length: number, write: boolean) => number} span  how many of the
 *     bytes from an address the program may read or write
 * @returns {Guest & { begin: () => void }}  `begin` before each call: what was asked in the last
 *     one may have changed since
 */
export function createProgramGuest(guest, span){
    // The last pages found open, for reading and for writing: a string is scanned and then read.
    const open = [{ from: 0, to: 0 }, { from: 0, to: 0 }];
    /** `span`, by whole pages, of those not known. @type {typeof span} */
    const touched = (address, length, write)=>{
        const known = open[write ? 1 : 0];
        if (address < known.from || address + length > known.to)
        {
            const from = address - address % PAGE;
            const end = Math.ceil((address + length) / PAGE) * PAGE;
            known.from = from;
            known.to = from + span(from, end - from, write);
        }
        return Math.min(Math.max(known.to - address, 0), length);
    };
    /** @param {boolean} write */
    const refused = write=>guestException(STATUS.ACCESS_VIOLATION, 0, [write ? 1 : 0]);
    const asked = (/** @type {boolean} */ write)=>
        (/** @type {number} */ address, /** @type {number} */ length)=>{
            if (length > 0 && touched(address, length, write) < length)
            {
                throw refused(write);
            }
        };
    /**
     * A string's units, up to a limit in bytes: asked for a page at a time as the scan comes to
     * it, each stretch twice the last, since most strings end in their first.
     *
     * @param {import('./text.js').Text} text
     */
    const scan = text=>(/** @type {number} */ address, limit = 8192)=>{
        for (let done = 0, size = PAGE - address % PAGE; done < limit; size *= 2)
        {
            const wanted = Math.min(size + size % text.unit, limit - done);
            const room = touched(address + done, wanted, false);
            const units = Math.floor(room / text.unit);
            const length = units === 0 ? 0 : text.span(address + done, units);
            if (length < units)
            {
                return done / text.unit + length;
            }
            if (room < wanted)
            {
                throw refused(false);
            }
            done += units * text.unit;
            if (units === 0)
            {
                break;
            }
        }
        return Math.floor(limit / text.unit);
    };
    const index = scan(guest.A);
    const program = createGuest({ ...observed(guest, { read: asked(false), writing: asked(true) }),
        scanCString: (address, limit)=>({ index: index(address, limit) }),
        scanWideString: scan(guest.W) }, guest.pointerSize);
    return Object.assign(program, { begin(){
        open.forEach(known=>{
            known.to = known.from;
        });
    } });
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
