/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { writeRecords } from '../../../system/records.js';
/**
 * Text between the two kinds of window procedure.
 *
 * A window procedure is ANSI or Unicode, and which one is fixed by how it
 * reached the window: a class registered through RegisterClassW, or a
 * procedure set through SetWindowLongW, is Unicode. A message carries its
 * text in the encoding of whoever sent it -- SendMessageA a byte string,
 * SendMessageW a wide one -- and Windows converts it on the way when the two
 * differ, so a procedure only ever reads text in its own encoding. The
 * messages that carry text are few and each carries it its own way: a pointer
 * to a string in the lParam, a buffer to fill and a count of characters, a
 * structure holding two string pointers, a character code in the wParam.
 * Everything else crosses as it came.
 *
 * The procedures that live on this side -- the default one and the system
 * classes' -- read and write the ANSI page, so a wide message to one of them
 * is converted as it would be for an ANSI procedure of the program's.
 */

import { decodeAnsi, encodeAnsi, encodeAnsiInto } from '../kernel32/locale.js';
import { withGuestBlock } from '../common/kept.js';
import { userLayouts } from './structs.js';
import { addressParams, messageAddress, wholeAddress } from '../common/pointers.js';
import { utf16z } from '../common/utf16.js';

const WM_CREATE = 0x0001;
const WM_SETTEXT = 0x000c;
const WM_GETTEXT = 0x000d;
const WM_NCCREATE = 0x0081;
const WM_CHAR = 0x0102;
const WM_DEADCHAR = 0x0103;
const WM_SYSCHAR = 0x0106;
const WM_SYSDEADCHAR = 0x0107;

// The list box's and the combo box's messages that hand over a string, and
// the two that fill a buffer with an item's: a string only where the control
// keeps strings (`keepsStrings`), its items' data otherwise.
const LB_ADDSTRING = 0x0180;
const LB_INSERTSTRING = 0x0181;
const LB_GETTEXT = 0x0189;
const LB_GETTEXTLEN = 0x018a;
const LB_SELECTSTRING = 0x018c;
const LB_DIR = 0x018d;
const LB_FINDSTRING = 0x018f;
const LB_FINDSTRINGEXACT = 0x01a2;
const CB_ADDSTRING = 0x0143;
const CB_DIR = 0x0145;
const CB_GETLBTEXT = 0x0148;
const CB_GETLBTEXTLEN = 0x0149;
const CB_INSERTSTRING = 0x014a;
const CB_FINDSTRING = 0x014c;
const CB_SELECTSTRING = 0x014d;
const CB_FINDSTRINGEXACT = 0x0158;
/** The messages a list or combo box takes an item's string in, where it keeps strings. */
const ITEM_STRING_IN = new Set([LB_ADDSTRING, LB_INSERTSTRING, LB_SELECTSTRING, LB_FINDSTRING,
    LB_FINDSTRINGEXACT, CB_ADDSTRING, CB_INSERTSTRING, CB_FINDSTRING, CB_SELECTSTRING,
    CB_FINDSTRINGEXACT]);
/** An edit's replacement text, and the line it copies out. */
const EM_REPLACESEL = 0x00c2;
const EM_GETLINE = 0x00c4;
const LB_ADDFILE = 0x0196;
/** The section or device a broadcast names (lParam). */
const WM_WININICHANGE = 0x001a;
const WM_DEVMODECHANGE = 0x001b;
/**
 * The messages whose lParam is a string whatever the window keeps: a path,
 * a file to add, an edit's replacement text, the section or device a
 * broadcast names.
 */
const PATH_IN = new Set([LB_DIR, CB_DIR, LB_ADDFILE, EM_REPLACESEL, WM_WININICHANGE,
    WM_DEVMODECHANGE]);
/** The messages that fill a buffer with an item's string, and the length each is asked. */
const ITEM_STRING_OUT = new Map([[LB_GETTEXT, LB_GETTEXTLEN], [CB_GETLBTEXT, CB_GETLBTEXTLEN]]);
const LBS_OWNERDRAW = 0x0030;
const LBS_HASSTRINGS = 0x0040;
const CBS_OWNERDRAW = 0x0030;
const CBS_HASSTRINGS = 0x0200;

/**
 * Whether a list or combo box keeps strings, so that its item messages carry
 * one: it draws its items itself, or it is owner-drawn and asked to keep them.
 * The message says which kind of box it is; an unknown style keeps none, and
 * the pointer crosses as it came.
 *
 * @param {number} message @param {number | undefined} style
 */
const keepsStrings = (message, style)=>{
    if (style === undefined)
    {
        return false;
    }
    return message < LB_ADDSTRING
        ? (style & CBS_OWNERDRAW) === 0 || (style & CBS_HASSTRINGS) !== 0
        : (style & LBS_OWNERDRAW) === 0 || (style & LBS_HASSTRINGS) !== 0;
};

const WS_EX_MDICHILD = 0x00000040;

/** A pointer whose high word is zero is an atom, and names no string. */
const LAST_ATOM = 0xffff;

/** The longest text read out of a message, in characters. */
const MAX_TEXT = 0x8000;

/**
 * @typedef {Object} TextMemory
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} [allocate]
 * @property {(address: number) => void} [release]
 * @property {number} [pointerSize]  8 in a 64-bit process, whose CREATESTRUCT
 *     has its pointers eight bytes wide.
 */

/**
 * A string as the guest stores it, terminator included.
 *
 * @param {string} text @param {boolean} unicode
 * @returns {Uint8Array}
 */
export function textBytes(text, unicode){
    if (!unicode)
    {
        const bytes = new Uint8Array(text.length + 1);
        encodeAnsiInto(text, bytes, 0);
        return bytes;
    }
    return utf16z(text);
}

/**
 * Reads a string in either encoding.
 *
 * @param {TextMemory} memory @param {number} address @param {boolean} unicode
 * @param {number} [limit]
 * @returns {string}
 */
export function readText(memory, address, unicode, limit = MAX_TEXT){
    return memory.guest.text(address, unicode, unicode ? limit * 2 : limit);
}

/**
 * Writes a string into a buffer of `room` characters, cut to fit with its
 * terminator, and answers how many characters it wrote before it.
 *
 * @param {TextMemory} memory @param {number} address @param {string} text
 * @param {number} room @param {boolean} unicode
 * @returns {number}
 */
export function writeText(memory, address, text, room, unicode){
    if (room <= 0)
    {
        return 0;
    }
    const at = wholeAddress(address);
    if (unicode)
    {
        return memory.guest.writeWide(at, text, room);
    }
    const clipped = text.slice(0, room - 1);
    const size = clipped.length + 1;
    writeRecords(memory.guest, at, size, bytes=>{
        encodeAnsiInto(clipped, bytes, 0);
        bytes[clipped.length] = 0;
    }, size);
    return clipped.length;
}

/**
 * A character code as the other kind of procedure reads it: the ANSI page's
 * byte for a UTF-16 unit and the other way round. A character the page has no
 * byte for is `?`, as the conversion Windows makes answers it.
 *
 * @param {number} code @param {boolean} toUnicode
 * @returns {number}
 */
export function convertCharacter(code, toUnicode){
    if (toUnicode)
    {
        return decodeAnsi(Uint8Array.of(code & 0xff)).charCodeAt(0);
    }
    const encoded = encodeAnsi(String.fromCharCode(code & 0xffff));
    return encoded.length > 0 ? encoded[0] : 0x3f;
}

/** @param {any} value @param {(answer: any) => any} then */
const andThen = (value, then)=>(typeof value?.then === 'function'
    ? value.then(then)
    : then(value));

/**
 * @typedef {Object} TextMessage
 * @property {number} hwnd
 * @property {number} message
 * @property {number} wParam
 * @property {number} lParam
 * @property {import('../common/pointers.js').WideParams} [wide]
 * @property {boolean} [unicode]  whether its text is wide; ANSI when absent
 */

/**
 * Calls a procedure with a message converted to its encoding, and converts
 * back what it answers through the caller's buffer.
 *
 * The converted text lives in memory the process heap lends for the length of
 * the call. Without a heap there is nowhere to put it: a text to set or fill
 * fails, as a conversion that cannot be made fails on Windows, and a window
 * being created still hears of it, its names unconverted, since a creation
 * refused for want of a copy would be a window that silently never existed.
 *
 * @template {TextMessage} M
 * @param {TextMemory} memory
 * @param {M} message
 * @param {boolean} toUnicode  the encoding of the procedure called
 * @param {(message: M) => number | Promise<number>} call
 * @param {number} [style]  the window's, for whether a list or combo box keeps strings
 * @returns {number | Promise<number>}
 */
export function translated(memory, message, toUnicode, call, style = undefined){
    const fromUnicode = message.unicode === true;
    if (fromUnicode === toUnicode)
    {
        return call(message);
    }
    /** @type {M} */
    const converted = { ...message, unicode: toUnicode };
    const source = messageAddress(message);
    switch (message.message >>> 0){
        case WM_CHAR:
        case WM_DEADCHAR:
        case WM_SYSCHAR:
        case WM_SYSDEADCHAR:
            return call({ ...converted, wParam: convertCharacter(message.wParam, toUnicode) });
        case WM_SETTEXT:
        {
            if (source === 0)
            {
                return call(converted);
            }
            if (!memory.allocate)
            {
                return 0;
            }
            const text = readText(memory, source, fromUnicode);
            const size = (text.length + 1) * (toUnicode ? 2 : 1);
            return lending(memory, size, at=>memory.guest.setText(at, text, toUnicode),
                at=>call(withAddress(memory, converted, at)));
        }
        case WM_GETTEXT:
        {
            const room = message.wParam | 0;
            if (source === 0 || room <= 0)
            {
                return call(converted);
            }
            if (!memory.allocate)
            {
                return 0;
            }
            // Room for the characters in the procedure's encoding; a character
            // of the ANSI page is never more than two bytes. As many
            // characters as the procedure answers it wrote are read back, up
            // to a terminator - a procedure that answers 0 has written
            // nothing, whatever the buffer holds (dialog.c
            // test_aw_conversion_dlgproc) - and the answer is the count of
            // characters the caller's buffer took.
            const size = room * 2 + 2;
            return lending(memory, size, at=>memory.guest.fill(at, 0, size),
                into=>andThen(call(withAddress(memory, converted, into)), answer=>{
                    const count = Math.max(0, Math.min(answer | 0, toUnicode ? room : room * 2));
                    const text = count === 0 ? '' : readText(memory, into, toUnicode, count);
                    return writeText(memory, source, text, room, fromUnicode);
                }));
        }
        case EM_GETLINE:
        {
            if (source === 0 || !memory.allocate)
            {
                return call(converted);
            }
            // The buffer's first word is its room, in the caller's characters.
            // The line is fetched in the procedure's encoding, into room for as
            // many of its characters, and copied over unterminated, as
            // EM_GETLINE leaves it; the answer counts what the caller's
            // buffer took.
            const room = memory.guest.u16(source);
            const size = room * 2 + 2;
            return lending(memory, size, at=>{
                memory.guest.fill(at, 0, size);
                memory.guest.set16(at, toUnicode ? room : room * 2);
            }, into=>andThen(call(withAddress(memory, converted, into)), count=>{
                const got = Math.max(0, count | 0);
                const text = memory.guest.text(into, toUnicode, toUnicode ? got * 2 : got, true);
                return memory.guest.setText(source, text, fromUnicode,
                    room, false);
            }));
        }
        case LB_GETTEXT:
        case CB_GETLBTEXT:
        {
            if (source === 0 || !keepsStrings(message.message >>> 0, style))
            {
                return call(converted);
            }
            if (!memory.allocate)
            {
                return -1;
            }
            // The caller's buffer is as long as the item, as the length message
            // told it in its own encoding: the item is fetched in the
            // procedure's into one as long as that one says, and copied over.
            const length = /** @type {number} */ (ITEM_STRING_OUT.get(message.message >>> 0));
            return andThen(call(withAddress(memory, converted, 0, length)), count=>{
                if ((count | 0) < 0)
                {
                    return count;
                }
                const size = ((count | 0) + 1) * 2;
                return lending(memory, size, at=>memory.guest.fill(at, 0, size),
                    into=>andThen(call(withAddress(memory, converted, into)),
                        answer=>((answer | 0) < 0 ? answer
                            : writeText(memory, source, readText(memory, into, toUnicode),
                                MAX_TEXT, fromUnicode))));
            });
        }
        case WM_NCCREATE:
        case WM_CREATE:
        {
            if (source === 0 || !memory.allocate)
            {
                return call(converted);
            }
            const copy = createStruct(memory, source, fromUnicode, toUnicode);
            return lending(memory, copy.size, copy.write,
                address=>call(withAddress(memory, converted, address)));
        }
        default:
        {
            const kind = message.message >>> 0;
            if (source !== 0
                && (PATH_IN.has(kind) || ITEM_STRING_IN.has(kind) && keepsStrings(kind, style)))
            {
                if (!memory.allocate)
                {
                    return -1;
                }
                const text = readText(memory, source, fromUnicode);
                const size = (text.length + 1) * (toUnicode ? 2 : 1);
                return lending(memory, size, at=>memory.guest.setText(at, text, toUnicode),
                    at=>call(withAddress(memory, converted, at)));
            }
            return call(converted);
        }
    }
}

/**
 * @template {TextMessage} M
 * @param {TextMemory} memory @param {M} message
 * @param {number} address @param {number} [kind] @returns {M}
 */
function withAddress(memory, message, address, kind = message.message){
    const changed = { ...message, message: kind, lParam: address };
    const wide = addressParams(memory.guest.pointerSize, address, message.wide);
    if (wide)
    {
        changed.wide = wide;
    }
    return changed;
}

/**
 * A copy of a CREATESTRUCT with its two strings in the other encoding, laid
 * out behind it in one block. An atom where the class name would be stays an
 * atom, and a null name stays null. An MDI child's creation parameter is an
 * MDICREATESTRUCT, copied into the block the same way with its two names.
 *
 * @param {TextMemory} memory @param {number} address
 * @param {boolean} fromUnicode @param {boolean} toUnicode
 * @returns {{ size: number, write: (base: number) => void }}
 */
function createStruct(memory, address, fromUnicode, toUnicode){
    const { guest } = memory;
    const { CREATESTRUCTA: header, MDICREATESTRUCT: child, pointerSize } =
        userLayouts(guest.pointerSize);
    const name = guest.ptr(address + header.lpszName);
    const cls = guest.ptr(address + header.lpszClass);
    const title = name === 0 ? null : readText(memory, name, fromUnicode);
    const className = cls <= LAST_ATOM ? null : readText(memory, cls, fromUnicode);
    const mdi = (guest.u32(address + header.dwExStyle) & WS_EX_MDICHILD) !== 0
        ? guest.ptr(address + header.lpCreateParams) : 0;
    const mdiClass = mdi ? guest.ptr(mdi + child.szClass) : 0;
    const mdiTitle = mdi ? guest.ptr(mdi + child.szTitle) : 0;
    const childClass = mdiClass <= LAST_ATOM ? null : readText(memory, mdiClass, fromUnicode);
    const childTitle = mdiTitle === 0 ? null : readText(memory, mdiTitle, fromUnicode);
    /** @param {string | null} text */
    const length = text=>text === null ? 0 : (text.length + 1) * (toUnicode ? 2 : 1);
    const names = header.SIZE + length(title) + length(className);
    const childAt = Math.ceil(names / pointerSize) * pointerSize;
    const size = mdi ? childAt + child.SIZE + length(childClass) + length(childTitle) : names;
    return {
        size,
        write: base=>{
            guest.copy(base, address, header.SIZE);
            let at = base + header.SIZE;
            /** @param {string | null} text @param {number} field */
            const place = (text, field)=>{
                if (text !== null)
                {
                    guest.setPtr(field, at);
                    guest.setText(at, text, toUnicode);
                    at += length(text);
                }
            };
            place(title, base + header.lpszName);
            place(className, base + header.lpszClass);
            if (mdi)
            {
                const target = base + childAt;
                guest.copy(target, mdi, child.SIZE);
                guest.setPtr(base + header.lpCreateParams, target);
                at = target + child.SIZE;
                place(childClass, target + child.szClass);
                place(childTitle, target + child.szTitle);
            }
        },
    };
}

/**
 * Lends `size` bytes of guest memory, filled by `initialise` once their address is
 * known, to `use`, and takes them back when the call it makes has answered.
 *
 * @param {TextMemory} memory @param {number} size
 * @param {(address: number) => void} initialise
 * @param {(address: number) => number | Promise<number>} use
 * @returns {number | Promise<number>}
 */
function lending(memory, size, initialise, use){
    const address = /** @type {(bytes: number) => number} */ (memory.allocate)(size);
    if (address === 0)
    {
        return 0;
    }
    return withGuestBlock(memory, address, ()=>{
        initialise(address);
        return use(address);
    });
}
