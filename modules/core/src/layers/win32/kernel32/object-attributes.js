/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { verifyGuestRange } from '../../../system/port.js';
import { wholeAddress } from '../common/pointers.js';
import { struct } from '../../../system/layout.js';

/**
 * What a native call's OBJECT_ATTRIBUTES says, and the Win32 name it gives.
 *
 * A native create or open names its object by a path in the object manager's
 * namespace (`object-namespace.js` walks it); Win32's names are the same
 * objects one directory down, in \BaseNamedObjects (or a session's). One
 * reading of the structure serves every native call that names a kernel
 * object, so a section and an event opened by the same path find the same name.
 *
 * OBJECT_ATTRIBUTES: Length, RootDirectory, ObjectName (a UNICODE_STRING),
 * Attributes, SecurityDescriptor, SecurityQualityOfService - each pointer the
 * process's width, Length padded to it.
 */

export const OBJECT_ATTRIBUTES = struct([['Length', 'u32'], ['RootDirectory', 'ptr'],
    ['ObjectName', 'ptr'], ['Attributes', 'u32'], ['SecurityDescriptor', 'ptr'],
    ['SecurityQualityOfService', 'ptr']]);

/** Attributes the native creates read. */
export const OBJ_INHERIT = 0x2;
export const OBJ_CASE_INSENSITIVE = 0x40;
export const OBJ_OPENIF = 0x80;
/** A link last in a path is the object opened, not its target. */
export const OBJ_OPENLINK = 0x100;

/** What a malformed OBJECT_ATTRIBUTES is refused with. */
const STATUS_INVALID_PARAMETER = 0xc000000d;
const STATUS_OBJECT_NAME_INVALID = 0xc0000033;
const STATUS_DATATYPE_MISALIGNMENT = 0x80000002;
const STATUS_OBJECT_PATH_SYNTAX_BAD = 0xc000003b;
/** The longest name a UNICODE_STRING carries, in bytes: an even count below 0xffff. */
const LONGEST_NAME = 0xfffc;

/**
 * @typedef {Object} ObjectAttributes
 * @property {number} root  RootDirectory: a handle the name is relative to, or 0
 * @property {string | null} name  the ObjectName, null where there is none
 * @property {number} attributes
 * @property {number} security  the SecurityDescriptor pointer, or 0
 * @property {number} invalid  the status a malformed structure is refused with,
 *     before anything it names is looked at; 0 for one that is well formed
 */

/**
 * The counted name a native call keeps, or the status of an invalid name.
 * A zero length never reads through the buffer pointer.
 *
 * @param {import('../common/guest.js').Guest} port
 * @param {number} string
 * @returns {string | number}
 */
export function readObjectName(port, string){
    const width = port.pointerSize;
    verifyGuestRange(port, string, 2 * width);
    const length = port.u16(string);
    if ((length & 1) !== 0 || length > LONGEST_NAME)
    {
        return STATUS_OBJECT_NAME_INVALID;
    }
    if (!length)
    {
        return '';
    }
    const at = port.ptr(string + width);
    if ((at & 1) !== 0)
    {
        return STATUS_DATATYPE_MISALIGNMENT;
    }
    verifyGuestRange(port, at, length);
    return port.text(at, true, length, true);
}

/**
 * Reads an OBJECT_ATTRIBUTES, laid out at the width of the guest's process; null for a
 * null pointer.
 *
 * The kernel checks the structure before it walks the name: a Length that is
 * not the structure's size is STATUS_INVALID_PARAMETER, a name of an odd
 * number of bytes or longer than a UNICODE_STRING can carry is
 * STATUS_OBJECT_NAME_INVALID, and a name whose characters do not start on a
 * character's boundary is STATUS_DATATYPE_MISALIGNMENT. A pointer it cannot
 * reach faults, which a native call answers as STATUS_ACCESS_VIOLATION.
 *
 * Addresses retain both words in a 64-bit structure. Handles use the low word.
 *
 * @param {import('../common/guest.js').Guest} port
 * @param {number} pointer
 * @returns {ObjectAttributes | null}
 */
export function readObjectAttributes(port, pointer){
    if (wholeAddress(pointer) === 0)
    {
        return null;
    }
    const base = wholeAddress(pointer);
    const p = port.pointerSize;
    const size = 6 * p;
    // The structure is checked whole before a field is taken, as the kernel probes it.
    verifyGuestRange(port, base, size);
    const read = {
        root: port.u32(base + p),
        name: /** @type {string | null} */ (null),
        attributes: port.u32(base + p * 3),
        security: port.ptr(base + p * 4),
        invalid: 0,
    };
    if (port.u32(base) !== size)
    {
        read.invalid = STATUS_INVALID_PARAMETER;
        return read;
    }
    const string = port.ptr(base + p * 2);
    if (string !== 0)
    {
        const name = readObjectName(port, string);
        if (typeof name === 'number')
        {
            read.invalid = name;
        }
        else
        {
            read.name = name;
        }
    }
    return read;
}

/**
 * The native path a Win32 name stands for, the path the namespace walks to it: names
 * with the Global\ prefix live in \BaseNamedObjects, every other name in the
 * interactive session's own (Local\ or no prefix alike).
 *
 * @param {string} name
 * @param {number} session
 * @returns {string}
 */
export function nativeNameOf(name, session){
    const shared = /^global\\(.*)$/is.exec(name);
    if (shared)
    {
        return `\\BaseNamedObjects\\${shared[1]}`;
    }
    const local = /^local\\(.*)$/is.exec(name)?.[1] ?? name;
    return `\\Sessions\\${session}\\BaseNamedObjects\\${local}`;
}

/**
 * What a native create or open has to walk, by the rules every one of them
 * shares: an open needs attributes (STATUS_INVALID_PARAMETER) and a name, and
 * with no directory handle that name is a path (STATUS_OBJECT_PATH_SYNTAX_BAD);
 * a create with no name makes an unnamed object (null), and so does one with
 * an empty name under a directory handle, where an open finds the directory
 * itself. A name absent beside a directory handle is
 * STATUS_OBJECT_NAME_INVALID for both.
 *
 * @param {ObjectAttributes | null} given
 * @param {boolean} opening
 * @returns {{ status: number } | { name: string | null }}
 */
export function nameToWalk(given, opening){
    if (given === null)
    {
        return opening ? { status: STATUS_INVALID_PARAMETER } : { name: null };
    }
    if (given.invalid !== 0)
    {
        return { status: given.invalid };
    }
    if (given.name === null)
    {
        return given.root !== 0 ? { status: STATUS_OBJECT_NAME_INVALID }
            : opening ? { status: STATUS_OBJECT_PATH_SYNTAX_BAD } : { name: null };
    }
    if (given.name === '')
    {
        return given.root !== 0 ? { name: opening ? '' : null }
            : opening ? { status: STATUS_OBJECT_PATH_SYNTAX_BAD } : { name: null };
    }
    return { name: given.name };
}
