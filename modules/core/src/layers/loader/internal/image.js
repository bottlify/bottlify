/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferPort } from '../../../system/port.js';
import { DIR_BASERELOC, parsePe, readImports, relocateImage, spaceOf } from './pe.js';

/**
 * Turning a parsed PE into a laid-out image, where it is mapped: zeroed,
 * its headers and sections placed, relocated and bound through a port onto
 * the memory it lies in (`place`), the guest's own in a process - never a
 * host copy written over afterwards. Without a place it is laid out in bytes
 * of the host's own, a port over them at 0: a caller that inspects an image
 * with no engine running, or reads a file as one.
 */

/** The section alignment an image that names none is mapped at. */
const PAGE = 0x1000;

/** @param {number} value @param {number} to */
const align = (value, to)=>Math.ceil(value / to) * to;

/**
 * @typedef {Object} LoadedImage
 * @property {number} base          Address the image is loaded at.
 * @property {number} entryPoint    Absolute address of the entry point.
 * @property {Uint8Array} [bytes]   The mapped image, indexed by RVA, where it was
 *                                  laid out in bytes of the host's own (no `place`).
 * @property {import('../../../system/port.js').Port} guest  The port it lies on.
 * @property {number} at            Where its first byte is on that port.
 * @property {number} size          Its length, SizeOfImage.
 * @property {Uint8Array} file      The bytes it was read from; a directory that
 *                                  is read by file offset needs them.
 * @property {import('./pe.js').PeImage} image
 * @property {{ rva: number, value: number }[]} unbound  Each import's IAT
 *                                  slot as the file left it, before binding.
 * @property {string[]} unresolved  Imports nothing claimed, as "dll!name".
 */

/**
 * @overload
 * @param {Uint8Array} file
 * @param {{ resolveImport: Resolver, base?: number, missing?: Resolver, wide?: boolean,
 *     bits?: 32 | 64 }} options
 * @returns {LoadedImage & { bytes: Uint8Array }}
 */
/**
 * @overload
 * @param {Uint8Array} file
 * @param {{ resolveImport: Resolver, base?: number, missing?: Resolver, wide?: boolean,
 *     bits?: 32 | 64, place: Place }} options
 * @returns {LoadedImage}
 */
/** @typedef {(dll: string, name: string | null, ordinal: number | null) => number | null} Resolver */
/**
 * @param {Uint8Array} file  Raw executable bytes.
 * @param {Object} options
 * @param {(dll: string, name: string | null, ordinal: number | null) => number | null}
 *        options.resolveImport
 *   Returns the guest address to write into the IAT, or null if unavailable.
 * @param {number} [options.base]  Load address; defaults to the image's own ImageBase.
 * @param {boolean} [options.wide]  A 64-bit (PE32+) image is taken, not refused.
 * @param {32 | 64} [options.bits]  The process's machine: only an image of it is taken.
 * @param {(dll: string, name: string | null, ordinal: number | null) => number | null}
 *        [options.missing]  Where a call to an import nothing claims should land.
 * @param {Place} [options.place]  Where it is mapped (`mapImage`): without one,
 *        in bytes of the host's own, answered as `bytes`.
 * @returns {LoadedImage}
 */
export function buildImage(file, { resolveImport, base, missing, wide = false, bits, place }){
    const mapped = place ? mapImage(file, base, { wide, bits, place })
        : mapImage(file, base, { wide, bits });
    // Taken before binding writes over them: what the file left in the IAT is
    // in the mapping only until then.
    const unbound = importSlots(mapped);
    return { ...mapped, unbound, unresolved: bindImports(mapped, resolveImport, missing) };
}

/**
 * Each import's IAT slot as the file left it, read from the mapped image
 * before it is bound.
 *
 * @param {Mapped} mapped
 * @returns {{ rva: number, value: number }[]}  the slot's low dword, which the
 *     unbound view of the PEB and IAT restores
 */
export function importSlots(mapped){
    const { file, image } = mapped;
    const { guest, at } = spaceOf(mapped);
    return readImports(file, image).flatMap(({ entries })=>entries.map(({ iatRva })=>
        ({ rva: iatRva, value: guest.u32(at + iatRva) })));
}

/**
 * A mapped image as binding reads and writes it: its file, its headers, and
 * where it lies - a port and an address, or bytes of the host's own.
 *
 * @typedef {{ file: Uint8Array, image: import('./pe.js').PeImage, bytes?: Uint8Array,
 *     guest?: import('../../../system/port.js').Port, at?: number }} Mapped
 */

/**
 * Where an image of `size` bytes is mapped at `base`, asked once its headers
 * are read and before a byte of it is written: the region made, and the port
 * and address it lies at answered.
 *
 * @typedef {(base: number, size: number) => import('./pe.js').ImageSpace} Place
 */

/**
 * An image laid out: where it is and where it lies.
 *
 * @typedef {{ base: number, entryPoint: number, file: Uint8Array,
 *     image: import('./pe.js').PeImage, guest: import('../../../system/port.js').Port,
 *     at: number, size: number }} Laid
 */

/** Bytes of the host's own, a port over them at 0. @type {Place} */
const hostBytes = (_base, size)=>({ guest: bufferPort(new Uint8Array(size)), at: 0 });

/**
 * Maps an image and relocates it, without binding a single import.
 *
 * Mapping and binding are separate because a set of libraries that import each
 * other cannot be done one at a time: binding A needs B's exports, and B's may
 * need A's. A real loader maps every image first, so every base is settled and
 * every export directory is readable, and only then binds. Doing both in one
 * step works exactly until two libraries refer to each other, which is the
 * ordinary case among the libraries a game ships with.
 *
 * `wide`: a 64-bit (PE32+) image is taken; `bits`: only an image of the
 * process's machine (`parsePe`); `place`: where it is mapped, bytes of the
 * host's own without one, answered as `bytes`. A file that is no image it can
 * lay out throws with code BAD_EXE_FORMAT.
 *
 * @overload
 * @param {Uint8Array} file @param {number} [base]
 * @param {{ wide?: boolean, bits?: 32 | 64 }} [options]
 * @returns {Laid & { bytes: Uint8Array }}
 */
/**
 * @overload
 * @param {Uint8Array} file @param {number | undefined} base
 * @param {{ wide?: boolean, bits?: 32 | 64, place: Place }} options
 * @returns {Laid}
 */
/**
 * @param {Uint8Array} file @param {number} [base]
 * @param {{ wide?: boolean, bits?: 32 | 64, place?: Place }} [options]
 * @returns {Laid & { bytes?: Uint8Array }}
 */
export function mapImage(file, base, options = {}){
    try
    {
        return layOut(file, base, options);
    }
    catch (e){
        // Everything here reads the file's bytes and nothing else: what fails
        // - a section past the image's end, a relocation past it, one of a
        // kind no loader knows - is the file, which Windows refuses as an
        // invalid image, not a fault of the machine.
        const failure = e instanceof Error ? e : new Error(String(e));
        throw /** @type {any} */ (failure).code ? failure
            : Object.assign(failure, { code: 'BAD_EXE_FORMAT' });
    }
}

/**
 * Refuses, as Windows' loader refuses with STATUS_INVALID_IMAGE_FORMAT, an
 * image whose headers cannot describe a mapping: no optional header, no size,
 * a file alignment coarser than the sections it aligns, or a section that ends
 * past the image. One check for every image mapped - LoadLibrary's, a
 * SEC_IMAGE section's, the program's own - so a file one of them refuses no
 * other maps.
 *
 * @param {import('./pe.js').PeImage} image
 */
function refuseMalformed(image){
    const size = image.sizeOfImage;
    const reason = image.optionalHeaderSize === 0 ? 'it has no optional header'
        : image.sizeOfImage === 0 ? 'its SizeOfImage is zero'
            : image.fileAlignment > image.sectionAlignment
                ? 'its file alignment is coarser than its section alignment'
                : image.sections.some(section=>section.virtualAddress
                    + Math.max(section.virtualSize, 0) > size)
                    ? 'a section ends past its SizeOfImage' : null;
    if (reason)
    {
        throw Object.assign(new Error(`not an image Windows maps: ${reason}`),
            { code: 'BAD_EXE_FORMAT' });
    }
}

/**
 * `mapImage`'s work, any failure of it thrown as it came.
 *
 * @param {Uint8Array} file @param {number | undefined} base
 * @param {{ wide?: boolean, bits?: 32 | 64, place?: Place }} options
 */
function layOut(file, base, { wide = false, bits, place = hostBytes } = {}){
    const image = parsePe(file, { wide, bits });
    const loadBase = base ?? image.imageBase;

    // One whose relocations are merely absent is moved as it lies
    // (`applyRelocations`); only one marked stripped must stay at its base.
    if (loadBase !== image.imageBase && !image.relocatable && image.relocsStripped !== false)
    {
        throw new Error(
            `image must load at 0x${image.imageBase.toString(16)}: it carries no relocations`,
        );
    }

    refuseMalformed(image);

    const size = image.sizeOfImage;
    const { guest, at } = place(loadBase, size);
    // Zeroed first: everything not backed by file bytes - BSS tails, gaps
    // between sections, the slack inside the header page - must read as zero,
    // exactly as a fresh mapping would, whatever the memory held before.
    guest.fill(at, 0, size);

    // An image aligned below a page is mapped flat, as Windows maps it: the
    // file as it is, each section at the offset it is stored at.
    const flat = image.sectionAlignment < PAGE;
    guest.setBytes(at, file.subarray(0, Math.min(flat ? size : image.sizeOfHeaders,
        file.length)));

    for (const section of image.sections)
    {
        // A PointerToRawData of zero means the section has no bytes in the file
        // whatever its SizeOfRawData says, and Windows maps it zero-filled: some
        // linkers write the BSS's size there and leave the pointer at zero.
        if (section.rawSize === 0 || section.rawOffset === 0)
        {
            continue; // pure BSS: already zero
        }
        const source = file.subarray(section.rawOffset, section.rawOffset + section.rawSize);
        // A section takes its virtual size in the image, to the next section
        // boundary -- its raw size when the virtual one is zero -- and its raw
        // data past that is not mapped: a self-extractor keeps its archive in
        // the raw data of a resource section a few pages long and reads it
        // from the file.
        const extent = align(section.virtualSize || section.rawSize,
            image.sectionAlignment || PAGE);
        const span = Math.max(0, Math.min(source.length, extent,
            size - section.virtualAddress));
        if (span > 0)
        {
            guest.setBytes(at + section.virtualAddress, source.subarray(0, span));
        }
    }

    relocateImage({ guest, at }, image, loadBase, size);

    return {
        base: loadBase,
        entryPoint: loadBase + image.entryPointRva,
        // Where it is the host's own, its bytes: a caller with no engine reads them.
        ...place === hostBytes ? { bytes: guest.view(at, size) } : {},
        file,
        image,
        guest,
        at,
        size,
    };
}

/**
 * A file read by offset: `read` fills `into` with its bytes at `offset`, zeros past its
 * end, and answers false where they are not here yet (a block of a bundle on its way);
 * `wait`, where there is one, waits a bounded time for what a read answered false for
 * and answers whether there was any.
 *
 * @typedef {{ length: number, read: (offset: number, into: Uint8Array) => boolean,
 *     wait?: () => boolean }} FileReader
 */

/**
 * Any range of an image as `layOut` maps it at `base`, read from its file by offset:
 * a frame backed by the file is filled with it (Cellar's `FrameSource.fill`). The
 * fixups touching the range are applied as Windows does when a page is read in; one
 * cut by its edge reads the rest of its value from the file. The range answers false
 * where the file's bytes are not here yet; the relocation directory is read and checked
 * at once, and throws where it is not here.
 *
 * @param {FileReader} file @param {import('./pe.js').PeImage} image @param {number} base
 * @returns {(rva: number, out: Uint8Array) => boolean}
 */
export function imageRanges(file, image, base){
    refuseMalformed(image);
    const size = image.sizeOfImage;
    const flat = image.sectionAlignment < PAGE;
    /** [rva, file offset, length] of each run of file bytes, in the order `layOut` writes them. */
    const runs = [[0, 0, Math.min(flat ? size : image.sizeOfHeaders, file.length)]];
    for (const section of image.sections)
    {
        if (section.rawSize === 0 || section.rawOffset === 0)
        {
            continue;
        }
        const stored = Math.max(0, Math.min(section.rawSize, file.length - section.rawOffset));
        const extent = align(section.virtualSize || section.rawSize,
            image.sectionAlignment || PAGE);
        runs.push([section.virtualAddress, section.rawOffset,
            Math.max(0, Math.min(stored, extent, size - section.virtualAddress))]);
    }
    /** @param {number} rva @param {Uint8Array} out */
    const unrelocated = (rva, out)=>{
        out.fill(0);
        let here = true;
        for (const [at, offset, length] of runs)
        {
            const from = Math.max(rva, at);
            const to = Math.min(rva + out.length, at + length, size);
            if (from < to)
            {
                here = file.read(offset + from - at, out.subarray(from - rva, to - rva)) && here;
            }
        }
        return here;
    };
    const delta = base - image.imageBase;
    const blocks = delta === 0 ? [] : relocationBlocks(image, (rva, out)=>{
        if (!unrelocated(rva, out))
        {
            throw Object.assign(new Error('the relocations of the image are not here yet'),
                { code: 'LATER' });
        }
    });
    return (rva, out)=>{
        if (!unrelocated(rva, out))
        {
            return false;
        }
        if (delta === 0)
        {
            return true;
        }
        const end = rva + out.length;
        let here = true;
        /** @param {number} at @param {number} width @param {(value: bigint) => bigint} change */
        const fix = (at, width, change)=>{
            if (at >= end || at + width <= rva)
            {
                return;
            }
            const value = new Uint8Array(8);
            here = unrelocated(at, value.subarray(0, width)) && here;
            for (let k = Math.max(at, rva); k < Math.min(at + width, end); k++)
            {
                value[k - at] = out[k - rva];
            }
            const view = new DataView(value.buffer);
            view.setBigUint64(0, change(view.getBigUint64(0, true)), true);
            for (let k = Math.max(at, rva); k < Math.min(at + width, end); k++)
            {
                out[k - rva] = value[k - at];
            }
        };
        const step = BigInt(delta);
        for (const [pageRva, entries] of blocks)
        {
            if (pageRva >= end || pageRva + PAGE + 8 <= rva)
            {
                continue;
            }
            const read = new Uint8Array(entries[1]);
            here = unrelocated(entries[0], read) && here;
            for (let k = 0; k + 1 < read.length; k += 2)
            {
                const entry = read[k] | read[k + 1] << 8;
                const type = entry >> 12;
                const at = pageRva + (entry & 0x0fff);
                if (type === 3)
                {
                    fix(at, 4, value=>BigInt.asUintN(32, value + step));
                }
                else if (type === 10)
                {
                    fix(at, 8, value=>BigInt.asUintN(64, value + step));
                }
            }
        }
        // The header's ImageBase made `base`, as `relocateImage` leaves a moved image.
        const head = new Uint8Array(4);
        here = unrelocated(0x3c, head) && here;
        const optional = new DataView(head.buffer).getUint32(0, true) + 24;
        if (size >= 0x40 && optional + 32 <= size)
        {
            fix(optional + (image.bits === 64 ? 24 : 28), image.bits === 64 ? 8 : 4,
                ()=>BigInt(base));
        }
        return here;
    };
}

/**
 * An image mapped at `base` as a range of frames backed by its file (the cpu layer's
 * `RangeSource`): each frame filled as `layOut` lays it out (`imageRanges`), 'later'
 * where the file's bytes are not here yet. A frame the program may write - one with a
 * page of a writable section, of a flat image, or past the image's end, which another
 * region may hold - is its own from its first fill; the rest are clean, filled again
 * when they come back. `read` writes the image's bytes at a guest address into a frame
 * held already.
 *
 * @param {FileReader} file @param {import('./pe.js').PeImage} image @param {number} base
 */
export function imageSource(file, image, base){
    const range = imageRanges(file, image, base);
    const end = base + image.sizeOfImage;
    const alignment = image.sectionAlignment || PAGE;
    /** @type {Set<number>} */
    const writable = new Set();
    for (let frame = Math.floor(base / 0x10000); frame < Math.ceil(end / 0x10000); frame++)
    {
        if (image.sectionAlignment < PAGE || (frame + 1) * 0x10000 > end)
        {
            writable.add(frame);
        }
    }
    for (const section of image.sections.filter(each=>each.writable))
    {
        const from = base + section.virtualAddress;
        const to = from + align(section.virtualSize || section.rawSize, alignment);
        for (let frame = Math.floor(from / 0x10000); frame < Math.ceil(to / 0x10000); frame++)
        {
            writable.add(frame);
        }
    }
    return {
        /** @param {number} frame @param {Uint8Array} bytes */
        fill: (frame, bytes)=>(range(frame * 0x10000 - base, bytes) ? true
            : /** @type {const} */ ('later')),
        /** @param {number} frame */
        writable: frame=>writable.has(frame),
        /** @param {number} address @param {Uint8Array} out */
        read: (address, out)=>range(address - base, out),
        wait: ()=>file.wait?.() === true,
    };
}

/**
 * The relocation blocks of an image to be moved, each [page RVA, [entries' RVA,
 * their length]], checked whole as `applyRelocations` checks them.
 *
 * @param {import('./pe.js').PeImage} image
 * @param {(rva: number, out: Uint8Array) => void} read  the image unrelocated
 * @returns {[number, [number, number]][]}
 */
function relocationBlocks(image, read){
    const directory = image.directories[DIR_BASERELOC];
    if (!directory || directory.size === 0)
    {
        if (image.relocatable || image.relocsStripped === false)
        {
            return [];
        }
        throw new Error('image has no relocation directory and cannot be loaded away from its'
            + ' ImageBase');
    }
    /** @type {[number, [number, number]][]} */
    const blocks = [];
    const head = new Uint8Array(8);
    const view = new DataView(head.buffer);
    for (let block = directory.address; block < directory.address + directory.size;)
    {
        read(block, head);
        const [pageRva, blockSize] = [view.getUint32(0, true), view.getUint32(4, true)];
        if (blockSize === 0)
        {
            break;
        }
        const entries = new Uint8Array(Math.max(0, blockSize - 8));
        read(block + 8, entries);
        for (let k = 0; k + 1 < entries.length; k += 2)
        {
            const type = entries[k + 1] >> 4;
            if (type !== 0 && type !== 3 && type !== 10)
            {
                throw new Error(`unsupported relocation type ${type}`);
            }
        }
        blocks.push([pageRva, [block + 8, entries.length]]);
        block += blockSize;
    }
    return blocks;
}

/**
 * Writes resolved addresses into an already-mapped image's IAT.
 *
 * An import nothing claims is recorded rather than refused: a program that
 * never calls it runs, and one that does fails where it called, which is a far
 * better place to find out than here.
 *
 * "Where it called" only holds if the slot leads somewhere that says so. Left
 * as the file wrote it, the slot holds the relative address of the name block,
 * so a call through it jumps into whatever happens to sit at that offset from
 * zero and dies as an invalid opcode with nothing naming the import. `missing`
 * is the chance to put a stub there instead; the entry is recorded either way.
 *
 * @param {Mapped} mapped
 * @param {(dll: string, name: string | null, ordinal: number | null) => number | null}
 *        resolveImport
 * @param {(dll: string, name: string | null, ordinal: number | null) => number | null}
 *        [missing]  Where a call to an import nothing claims should land.
 * @returns {string[]} what nothing claimed, as "dll!name"
 */
export function bindImports(mapped, resolveImport, missing){
    const { file, image } = mapped;
    const { guest, at: origin } = spaceOf(mapped);
    /** @type {string[]} */
    const unresolved = [];
    // A PE32+ slot is a pointer eight bytes wide, the address
    // whole: an entry past 4 GiB (an image in a space) keeps its upper half, and
    // a dword some bitwise operator made negative is the address it names.
    /** @param {number} at @param {number} address */
    const setSlot = (at, address)=>(image.bits === 64
        ? guest.set64(origin + at, BigInt(address < 0 ? address >>> 0 : address))
        : guest.set32(origin + at, address >>> 0));

    for (const { dll, entries } of readImports(file, image))
    {
        for (const entry of entries)
        {
            const address = resolveImport(dll, entry.name, entry.ordinal);
            if (address === null)
            {
                unresolved.push(`${dll}!${entry.name ?? `#${entry.ordinal}`}`);
                const stub = missing?.(dll, entry.name, entry.ordinal) ?? null;
                if (stub !== null)
                {
                    setSlot(entry.iatRva, stub);
                }
                continue;
            }
            setSlot(entry.iatRva, address);
        }
    }
    return unresolved;
}
