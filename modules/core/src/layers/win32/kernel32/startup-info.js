/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The STARTUPINFO a parent hands CreateProcess and its child reads back with
 * GetStartupInfo: one layout, read on one side and written on the other, and
 * between them a record of plain values, since the child may be built on
 * another thread from what crossed to it.
 */

import { struct } from '../../../system/layout.js';

/** STARTUPINFOA and STARTUPINFOW, which differ only in their strings' width. */
export const startupInfoLayout = struct([['CB', 'u32'], ['RESERVED', 'ptr'], ['DESKTOP', 'ptr'],
    ['TITLE', 'ptr'], ['X', 'u32'], ['Y', 'u32'], ['X_SIZE', 'u32'], ['Y_SIZE', 'u32'],
    ['X_COUNT_CHARS', 'u32'], ['Y_COUNT_CHARS', 'u32'], ['FILL_ATTRIBUTE', 'u32'],
    ['FLAGS', 'u32'], ['SHOW_WINDOW', 'u16'], ['RESERVED2_SIZE', 'u16'], ['RESERVED2', 'ptr'],
    ['STD_INPUT', 'handle'], ['STD_OUTPUT', 'handle'], ['STD_ERROR', 'handle']]);
/** STARTUPINFOEX: a STARTUPINFO and the attribute list CreateProcess is told it carries. */
export const startupInfoExLayout = struct([['INFO', startupInfoLayout], ['ATTRIBUTES', 'ptr']]);
/** PROCESS_INFORMATION, which CreateProcess answers into. */
export const processInformationLayout = struct([['PROCESS', 'handle'], ['THREAD', 'handle'],
    ['PROCESS_ID', 'u32'], ['THREAD_ID', 'u32']]);

/** The flag that says the three standard handles are the child's. */
export const STARTF_USESTDHANDLES = 0x100;

/**
 * @typedef {Object} StartupFields
 * @property {number} flags @property {number} showWindow
 * @property {number} x @property {number} y @property {number} xSize @property {number} ySize
 * @property {number} xCountChars @property {number} yCountChars @property {number} fillAttribute
 * @property {string | null} desktop  null where the parent named none.
 * @property {string | null} title
 * @property {number} stdInput @property {number} stdOutput @property {number} stdError
 *           Zero unless STARTF_USESTDHANDLES says they are the child's.
 */
/** @typedef {StartupFields & { reserved2: number[] }} StartupRecord  reserved2: the bytes
 *     lpReserved2 named, by which a C runtime tells its child which files are open. */

/** The dwords from dwX on, as the record names them. */
const DWORDS = /** @type {const} */ ([['x', 'X'], ['y', 'Y'], ['xSize', 'X_SIZE'],
    ['ySize', 'Y_SIZE'], ['xCountChars', 'X_COUNT_CHARS'], ['yCountChars', 'Y_COUNT_CHARS'],
    ['fillAttribute', 'FILL_ATTRIBUTE'], ['flags', 'FLAGS']]);

/**
 * @param {import('../../../system/port.js').Port} guest @param {number} at @param {number} size
 */
const bytesAt = (guest, at, size)=>{
    const bytes = []; // cold: once a process is made
    const read = at === 0 ? 0 : size;
    for (let index = 0; index < read; index++)
    {
        bytes.push(guest.u8(at + index));
    }
    return bytes;
};

/**
 * What a parent's STARTUPINFO says, as values. A NULL desktop is the
 * parent's own, which a child inherits; a NULL title stays unnamed.
 *
 * @param {import('../../../system/port.js').Port} guest @param {number} at
 * @param {(address: number) => string} readText  In the call's width.
 * @param {string | null} parentDesktop
 * @returns {StartupRecord}
 */
export function readStartupInfo(guest, at, readText, parentDesktop){
    const S = startupInfoLayout.at(guest.pointerSize);
    /** @param {number} field */
    const text = field=>{
        const address = guest.ptr(at + field);
        return address === 0 ? null : readText(address);
    };
    const handles = (guest.u32(at + S.FLAGS) & STARTF_USESTDHANDLES) !== 0;
    /** @param {number} field */
    const handle = field=>(handles ? guest.u32(at + field) : 0);
    return {
        .../** @type {Record<typeof DWORDS[number][0], number>} */ (Object.fromEntries(
            DWORDS.map(([name, field])=>[name, guest.u32(at + S[field])]))),
        showWindow: guest.u16(at + S.SHOW_WINDOW),
        desktop: text(S.DESKTOP) ?? parentDesktop,
        title: text(S.TITLE),
        stdInput: handle(S.STD_INPUT),
        stdOutput: handle(S.STD_OUTPUT),
        stdError: handle(S.STD_ERROR),
        reserved2: bytesAt(guest, guest.ptr(at + S.RESERVED2),
            guest.u16(at + S.RESERVED2_SIZE)),
    };
}

/**
 * The structure a child's GetStartupInfo fills in from its record, written
 * at `at` up to its standard handles, which the caller answers; its strings
 * at the addresses given.
 *
 * @param {import('../../../system/port.js').Port} guest @param {number} at
 * @param {StartupRecord | null} record  null for a process no parent described.
 * @param {{ desktop: number, title: number, reserved2: number }} strings  Where each string
 *     and the runtime's block are, 0 for none.
 */
export function writeStartupInfo(guest, at, record, strings){
    const S = startupInfoLayout.at(guest.pointerSize);
    guest.fill(at, 0, S.STD_INPUT);
    guest.set32(at + S.CB, S.SIZE);
    if (record === null)
    {
        return;
    }
    for (const [name, field] of DWORDS)
    {
        guest.set32(at + S[field], record[name]);
    }
    guest.set16(at + S.SHOW_WINDOW, record.showWindow);
    guest.setPtr(at + S.DESKTOP, strings.desktop);
    guest.setPtr(at + S.TITLE, strings.title);
    if (strings.reserved2 !== 0)
    {
        guest.set16(at + S.RESERVED2_SIZE, record.reserved2.length);
        guest.setPtr(at + S.RESERVED2, strings.reserved2);
    }
}
