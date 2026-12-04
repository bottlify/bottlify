/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const MiB = 1 << 20;
/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/**
 * A library of `megabytes` mapped: a small image whose last section is that
 * large in memory, as a big DLL's data is, and nothing on disk; relocatable,
 * so it is placed wherever the library space has room.
 *
 * @param {number} megabytes
 */
export function bigLibrary(megabytes){
    const bytes = buildExe({ dll: true, imageBase: 0x10000000, dynamicBase: true,
        data: { self: u32(0x10000000) }, relocations: { self: [0] },
        imports: { 'KERNEL32.dll': ['GetCurrentThreadId'] },
        code: ()=>[0xb8, ...u32(1), 0xc2, 0x0c, 0x00] }).slice();
    const view = new DataView(bytes.buffer);
    const coff = view.getUint32(0x3c, true) + 4;
    const sections = view.getUint16(coff + 2, true);
    const optional = coff + 20;
    const table = optional + view.getUint16(coff + 16, true);
    const last = table + (sections - 1) * 40;
    const alignment = view.getUint32(optional + 32, true);
    const size = megabytes * MiB;
    view.setUint32(last + 8, size, true);
    const end = view.getUint32(last + 12, true) + size;
    view.setUint32(optional + 56, Math.ceil(end / alignment) * alignment, true);
    return bytes;
}
