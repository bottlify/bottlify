/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Thread-local storage, as an image declares it.
 *
 * Two separate obligations live in this one directory, and a loader that meets
 * only the first leaves a program running on half-initialised state.
 *
 * The first is the template. Every thread gets its own copy of a block that
 * starts as these bytes followed by that many zeroes, and the image finds its
 * copy through a slot number -- which the *loader* chooses and writes into the
 * dword the directory points at. Leaving that dword alone does not fail: it
 * leaves it zero, and every lookup then reads slot zero, which belongs to
 * whichever image was given it. That is a wrong answer rather than a missing
 * one, which is why it is worth saying out loud.
 *
 * The second is the callbacks. The Microsoft runtime registers initialisers
 * here and expects them called with the same three arguments as DllMain, before
 * the image's entry point. An image with callbacks that are never called gets
 * through its own startup and fails later somewhere unrelated.
 *
 * Everything is reported as an RVA. The four addresses are stored as virtual
 * addresses against the image's preferred base -- quadwords in a PE32+ image,
 * dwords in a PE32 one -- the usual defect is reading
 * them as RVAs and landing a whole structure somewhere plausible and wrong --
 * so they are converted once, here, and the caller adds the base it actually
 * mapped at, exactly as it does with every other address in this tree.
 */

import { ByteRange } from '../../../system/byte-range.js';
import { guestFields, paddedBigUnsigned, paddedUnsigned } from '../../../system/port.js';
import { DIR_BASERELOC, fileBytes, rvaToFileOffset } from './pe.js';

const DIR_TLS = 9;

/**
 * No real image has more than a handful. The cap is not defence against a long
 * list but against a missing terminator, which would otherwise be read as
 * callbacks until the walk ran off the end of a section.
 */
const MAX_CALLBACKS = 64;

/**
 * @typedef {Object} TlsDirectory
 * @property {Uint8Array} template    The initialised bytes, zero-padded to templateSize.
 * @property {ByteRange} [owner]      Owns the template until module unload or process teardown.
 * @property {number} templateSize    Bytes copied into each thread's block.
 * @property {number} zeroFillSize    Zeroes that follow the template in that block.
 * @property {number} indexRva        The dword the loader writes its slot number into.
 * @property {number[]} callbackRvas  Initialisers, in the order they must be called.
 * @property {number} characteristics
 */

/**
 * `length` bytes from `rva` as the mapped image holds them: what the file
 * has behind a section, and zeroes past its raw data or past its end.
 *
 * @param {Uint8Array | import('./pe.js').FileBytes} bytes
 * @param {import('./pe.js').PeImage} image @param {number} rva @param {number} length
 */
function mappedBytes(bytes, image, rva, length){
    const file = fileBytes(bytes);
    const out = new Uint8Array(length);
    const section = image.sections.find(each=>rva >= each.virtualAddress
        && rva < each.virtualAddress + Math.max(each.virtualSize, each.rawSize));
    if (!section)
    {
        // The headers, mapped as the file has them.
        out.set(file.at(rva, Math.max(0, Math.min(length, image.sizeOfHeaders - rva))));
        return out;
    }
    const within = rva - section.virtualAddress;
    const backed = section.rawOffset === 0 ? 0 : Math.max(0, section.rawSize - within);
    out.set(file.at(section.rawOffset + within, Math.min(length, backed)));
    return out;
}

/**
 * Reads the TLS directory, or answers null when the image declares none.
 *
 * The template is copied the way Windows copies it: out of the image as it was
 * mapped, its relocations applied. A template holding a pointer -- a thread's
 * variable initialised to the address of a global, as mimalloc's default heap
 * is -- read out of the file keeps the address against the preferred base, and
 * every thread of an image that was moved starts out pointing there. A 64-bit
 * image is always moved (it asks for 0x140000000), so the first such read
 * faulted.
 *
 * @param {Uint8Array | import('./pe.js').FileBytes} bytes  The raw file (not the mapped image).
 * @param {import('./pe.js').PeImage} image
 * @param {(rva: number, length: number) => Uint8Array} [mapped]  The image as
 *     mapped and relocated, by RVA; without it the template is the file's.
 * @returns {TlsDirectory | null}
 */
export function readTls(bytes, image, mapped){
    const directory = image.directories[DIR_TLS];
    if (directory && directory.size !== 0 && directory.address !== 0)
    {
        // A directory no section holds is a malformed image, refused here
        // rather than read as zeroes, which would name the image's first
        // dword as the slot to write.
        rvaToFileOffset(image, directory.address);
    }
    // The directory as the file has it: its addresses against the preferred base.
    return tlsDirectory((rva, length)=>mappedBytes(bytes, image, rva, length), image,
        image.imageBase, mapped);
}

/**
 * A directory crossing the image end cannot supply a valid slot address.
 * @param {import('./pe.js').PeImage} image
 */
function mappedDirectory(image){
    const directory = image.directories[DIR_TLS];
    const length = image.bits === 64 ? 40 : 24;
    return directory?.size && directory.address + length <= image.sizeOfImage
        ? directory.address : 0;
}

/** @param {import('./pe.js').PeImage} image @param {number} base */
const addressBase = (image, base)=>(image.directories[DIR_BASERELOC]?.size ?? 0) > 0
    ? base : image.imageBase;

/**
 * Read the mapped directory and each callback at its guest address.
 * New threads need the original template even if the image has changed.
 * @param {import('../../../system/port.js').Port &
 *     {run?: import('../../../system/byte-range.js').ByteRun}} guest
 * @param {import('./pe.js').PeImage} image @param {number} base
 * @returns {TlsDirectory | null}
 */
export function readGuestTls(guest, image, base){
    const directory = mappedDirectory(image);
    if (!directory)
    {
        return null;
    }
    const size = image.bits === 64 ? 8 : 4;
    const fields = guestFields(guest, base + directory, 4 * size + 8);
    const owner = new ByteRange(guest.run);
    /** @param {number} rva @param {number} length */
    const template = (rva, length)=>{
        owner.reserveInRun(length);
        const bytes = owner.bytes;
        const count = Math.max(0, Math.min(length, image.sizeOfImage - rva));
        if (count)
        {
            guest.snapshot(base + rva, count, bytes);
        }
        bytes.fill(0, count);
        owner.used = length;
        return bytes;
    };
    /** @param {number} rva @param {number} index */
    const callbackAt = (rva, index)=>{
        const offset = rva + index * size;
        const room = image.sizeOfImage - offset;
        if (room >= size)
        {
            return size === 8 ? Number(guest.u64(base + offset)) : guest.u32(base + offset);
        }
        if (room <= 0)
        {
            return 0;
        }
        // Match the zero-padded tail without reading a neighbouring region.
        const tail = guestFields(guest, base + offset, room);
        return size === 8 ? Number(paddedBigUnsigned(tail, 0)) : paddedUnsigned(tail, 0, size);
    };
    try
    {
        const tls = unpackTls(fields, size, addressBase(image, base), template, callbackAt);
        if (owner.used)
        {
            tls.owner = owner;
        }
        return tls;
    }
    catch (e){
        owner.dispose();
        throw e;
    }
}

/**
 * The same, read wholly out of the image where it lies mapped -- in guest
 * memory, once its file is gone. Its addresses were relocated there with
 * everything else, so they are taken against the base it was mapped at -- but
 * an image with no relocations at all (a 64-bit one is moved without them,
 * its code addressing its data relative to itself) has them as its file
 * does, against its preferred base.
 *
 * @param {(rva: number, length: number) => Uint8Array} mapped  The image as
 *     mapped and relocated, by RVA.
 * @param {import('./pe.js').PeImage} image
 * @param {number} base  Where it was mapped.
 * @returns {TlsDirectory | null}
 */
export function readMappedTls(mapped, image, base){
    if (!mappedDirectory(image))
    {
        return null;
    }
    // Never past the image: the callback table's read is a bound, not a size.
    /** @param {number} rva @param {number} length */
    const within = (rva, length)=>{
        const out = new Uint8Array(length);
        const room = Math.max(0, Math.min(length, image.sizeOfImage - rva));
        if (room > 0)
        {
            out.set(mapped(rva, room));
        }
        return out;
    };
    return tlsDirectory(within, image, addressBase(image, base));
}

/**
 * @param {(rva: number, length: number) => Uint8Array} read  The directory and
 *     the callback table, by RVA.
 * @param {import('./pe.js').PeImage} image
 * @param {number} base  What the stored addresses are against.
 * @param {(rva: number, length: number) => Uint8Array} [template]  Where the
 *     template is copied from; `read` when absent.
 * @returns {TlsDirectory | null}
 */
function tlsDirectory(read, image, base, template = read){
    const directory = image.directories[DIR_TLS];
    if (!directory || directory.size === 0 || directory.address === 0)
    {
        return null;
    }

    const size = image.bits === 64 ? 8 : 4;
    const fields = read(directory.address, 4 * size + 8);
    const view = new DataView(fields.buffer, fields.byteOffset, fields.byteLength);
    /** @type {DataView | undefined} */
    let entries;
    return unpackTls(view, size, base, template, (rva, index)=>{
        if (!entries)
        {
            const table = read(rva, MAX_CALLBACKS * size);
            entries = new DataView(table.buffer, table.byteOffset, table.byteLength);
        }
        return size === 8 ? Number(entries.getBigUint64(index * 8, true))
            : entries.getUint32(index * 4, true);
    });
}

/**
 * @param {import('../../../system/port.js').GuestFields} view
 * @param {number} size @param {number} base
 * @param {(rva: number, length: number) => Uint8Array} template
 * @param {(rva: number, index: number) => number} callbackAt
 * @returns {TlsDirectory}
 */
function unpackTls(view, size, base, template, callbackAt){
    const toRva = (/** @type {number} */ va)=>va === 0 ? 0 : va - base >>> 0;
    /** @param {number} offset */
    const address = offset=>(size === 8 ? Number(view.getBigUint64(offset, true))
        : view.getUint32(offset, true));

    const startRva = toRva(address(0));
    const endRva = toRva(address(size));
    const indexRva = toRva(address(2 * size));
    const callbacksRva = toRva(address(3 * size));
    const zeroFillSize = view.getUint32(4 * size, true);
    const characteristics = view.getUint32(4 * size + 4, true);

    const templateSize = endRva > startRva ? endRva - startRva : 0;

    // As the mapped image has them, not as the file does past them: a
    // template may lie in the tail of a section that has no bytes behind it --
    // a .tls of no raw data whatever, its file pointer the next section's --
    // and those bytes are zeroes in a mapped image, not the next section's.
    const templateBytes = template(startRva, templateSize);

    /** @type {number[]} */
    const callbackRvas = [];
    if (callbacksRva !== 0)
    {
        for (let index = 0; index < MAX_CALLBACKS; index++)
        {
            const callback = callbackAt(callbacksRva, index);
            if (callback === 0)
            {
                break;
            }
            callbackRvas.push(toRva(callback));
        }
    }

    return { template: templateBytes, templateSize, zeroFillSize, indexRva, callbackRvas,
        characteristics };
}
