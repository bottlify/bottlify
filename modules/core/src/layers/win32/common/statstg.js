/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * STATSTG as a process of either width lays it out: pwcsName, a pointer;
 * type, a DWORD; cbSize, a ULARGE_INTEGER; three FILETIMEs; grfMode,
 * grfLocksSupported; clsid; grfStateBits; reserved. At 64 bits the name is
 * eight bytes and cbSize is aligned to eight, so everything from the type on
 * moves: type to 8, cbSize to 16, the rest eight further than at 32 bits, and
 * the whole is 80 bytes where it is 72. Read or written at the 32-bit offsets,
 * a 64-bit stream's size was its type and padding.
 */

import { GUID, struct } from '../../../system/layout.js';

/**
 * @typedef {Object} StatstgLayout
 * @property {number} NAME  @property {number} TYPE  @property {number} SIZE
 * @property {number} MTIME  @property {number} CTIME  @property {number} ATIME
 * @property {number} MODE  @property {number} LOCKS  @property {number} CLSID
 * @property {number} STATE_BITS  @property {number} SIZE_OF
 */

/** FILETIME: two DWORDs, aligned as a DWORD. */
const FILETIME = struct([['dwLowDateTime', 'u32'], ['dwHighDateTime', 'u32']]);
const STATSTG = struct([['pwcsName', 'ptr'], ['type', 'u32'], ['cbSize', 'u64'],
    ['mtime', FILETIME], ['ctime', FILETIME], ['atime', FILETIME], ['grfMode', 'u32'],
    ['grfLocksSupported', 'u32'], ['clsid', GUID], ['grfStateBits', 'u32'],
    ['reserved', 'u32']]);

/** @param {4 | 8} pointerSize @returns {StatstgLayout} */
const layoutAt = pointerSize=>{
    const T = STATSTG.at(pointerSize);
    return Object.freeze({ NAME: T.pwcsName, TYPE: T.type, SIZE: T.cbSize, MTIME: T.mtime,
        CTIME: T.ctime, ATIME: T.atime, MODE: T.grfMode, LOCKS: T.grfLocksSupported,
        CLSID: T.clsid, STATE_BITS: T.grfStateBits, SIZE_OF: T.SIZE });
};
const NARROW = layoutAt(4);
const WIDE = layoutAt(8);

/**
 * The STATSTG of a process whose pointers are `pointerSize` bytes.
 *
 * @param {number} [pointerSize]  4 or 8; 4 by default.
 * @returns {Readonly<StatstgLayout>}
 */
export function statstgLayout(pointerSize = 4){
    return pointerSize === 8 ? WIDE : NARROW;
}
