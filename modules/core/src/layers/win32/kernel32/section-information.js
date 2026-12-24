/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { struct } from '../../../system/layout.js';
import { guestFields } from '../../../system/port.js';

/** The caller's ABI determines the record width, even for an image of another kind. */
export const sectionBasic = struct([['base', 'ptr'], ['attributes', 'u32'], ['maximum', 'u64']]);
export const sectionImage = struct([
    ['entry', 'ptr'], ['zeroBits', 'u32'], ['reserve', 'ptr'], ['commit', 'ptr'],
    ['subsystem', 'u32'], ['subsystemVersion', 'u32'], ['osVersion', 'u32'],
    ['characteristics', 'u32'], ['machineAndFlags', 'u32'], ['loaderFlags', 'u32'],
    ['fileSize', 'u32'], ['checksum', 'u32'],
]);

const PAGE_SIZE = 0x1000;

/** SECTION_IMAGE_INFORMATION's ImageFlags. */
const IMAGE_FLAGS = { comPlusNativeReady: 0x1, comPlusIlOnly: 0x2, dynamicallyRelocated: 0x4,
    mappedFlat: 0x8, comPlusPrefer32bit: 0x20 };
/** The .NET header's flags this reads. */
const COMIMAGE_FLAGS = { ilOnly: 0x1, required32: 0x2, preferred32: 0x20000 };
/** The COM descriptor's data directory: a .NET image's header. */
export const COM_DESCRIPTOR = 14;

/**
 * A section can exist before any view is mapped. A process, by contrast,
 * reads the live image at its load address. Both keep the original file size.
 * @typedef {{size: number, image: import('../../loader/internal/pe.js').PeImage}
 *     & ({mappedAt: number} | {headers: Uint8Array,
 *     read: (rva: number, length: number) => Uint8Array})} ImageSource
 */

/**
 * NtQuerySection and ProcessImageInformation share one record in the caller's
 * memory. The caller has checked its output and optional length field.
 * @param {import('../common/guest.js').Guest} guest @param {number} base
 * @param {ImageSource} laid
 */
export function writeImageInformation(guest, base, laid){
    const { size: fileSize, image } = laid;
    const header = 'mappedAt' in laid
        ? guestFields(guest, laid.mappedAt,
            Math.min(Math.max(image.sizeOfHeaders, PAGE_SIZE), image.sizeOfImage))
        : new DataView(laid.headers.buffer, laid.headers.byteOffset, laid.headers.byteLength);
    const coff = image.peOffset + 4;
    const optional = coff + 20;
    const fileU16 = (/** @type {number} */ at)=>at + 2 <= header.byteLength
        ? header.getUint16(at, true) : 0;
    const fileU32 = (/** @type {number} */ at)=>at + 4 <= header.byteLength
        ? header.getUint32(at, true) : 0;
    const wide = image.bits === 64;
    const sizeOfCode = fileU32(optional + 4);
    const flat = image.sectionAlignment % PAGE_SIZE !== 0;
    const dllCharacteristics = fileU16(optional + 70);
    // Truncated short of its directories, an optional header has no .NET one.
    const com = image.directories[COM_DESCRIPTOR];
    const cor = com && com.address !== 0 && com.size !== 0 ? com : null;
    let corView = null;
    if (cor && cor.size >= 72 && cor.address + 72 <= image.sizeOfImage)
    {
        if ('mappedAt' in laid)
        {
            corView = guestFields(guest, laid.mappedAt + cor.address, 20);
        }
        else
        {
            const bytes = laid.read(cor.address, 72);
            corView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        }
    }
    const corFlags = corView ? corView.getUint32(16, true) : 0;
    const runtime = corView
        ? corView.getUint16(4, true) * 0x10000 + corView.getUint16(6, true) : 0;
    const ilOnly = (corFlags & COMIMAGE_FLAGS.ilOnly) !== 0 && runtime >= 0x20005;
    const code = sizeOfCode !== 0 || image.entryPointRva !== 0 || flat
        || (image.sections.length === 1 && image.sections[0].executable);
    const flags = (ilOnly && !wide && (corFlags & COMIMAGE_FLAGS.required32) === 0
        ? IMAGE_FLAGS.comPlusNativeReady : 0)
        | (ilOnly ? IMAGE_FLAGS.comPlusIlOnly : 0)
        | (ilOnly && !wide && (corFlags & COMIMAGE_FLAGS.preferred32) !== 0
            ? IMAGE_FLAGS.comPlusPrefer32bit : 0)
        | ((dllCharacteristics & 0x40) !== 0 && code && !flat && !cor
            ? IMAGE_FLAGS.dynamicallyRelocated : 0)
        | (flat ? IMAGE_FLAGS.mappedFlat : 0);
    // Read the last header fields before storing anything. The caller's
    // output can overlap the mapped headers.
    const subsystem = fileU16(optional + 50) | fileU16(optional + 48) << 16;
    const os = fileU16(optional + 40) | fileU16(optional + 42) << 16;
    const characteristics = fileU16(coff + 18) | dllCharacteristics << 16;
    const machine = fileU16(coff) | Number(code) << 16 | flags << 24;
    const checksum = fileU32(optional + 64);
    const layout = sectionImage.at(guest.pointerSize);
    guest.setPtr(base + layout.entry, image.imageBase + image.entryPointRva);
    // ZeroBits and the alignment bytes before MaximumStackSize.
    guest.setPtr(base + layout.zeroBits, 0);
    guest.setPtr(base + layout.reserve, image.stackReserve);
    guest.setPtr(base + layout.commit, image.stackCommit);
    guest.set32(base + layout.subsystem, image.subsystem);
    guest.set32(base + layout.subsystemVersion, subsystem);
    guest.set32(base + layout.osVersion, os);
    guest.set32(base + layout.characteristics, characteristics);
    guest.set32(base + layout.machineAndFlags, machine);
    guest.set32(base + layout.loaderFlags, cor ? 1 : 0);
    guest.set32(base + layout.fileSize, fileSize);
    guest.set32(base + layout.checksum, checksum);
}
