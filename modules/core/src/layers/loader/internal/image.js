/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferPort } from '../../../system/port.js';
import { DIR_BASERELOC, parsePe, readImports, relocateImage, spaceOf } from './pe.js';
import { laidRanges, laidSource } from '../../../system/laid-image.js';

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
 *     bits?: 32 | 64, place: Place, lies?: import('../../../system/laid-image.js').BodiesPlace }}
 *     options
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
 * @param {import('../../../system/laid-image.js').BodiesPlace} [options.lies]  Where its
 *        file lies in the run's cache (`mapImage`).
 * @returns {LoadedImage}
 */
export function buildImage(file, { resolveImport, base, missing, wide = false, bits, place,
    lies })
{
    const mapped = place ? mapImage(file, base, { wide, bits, place, lies })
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
 * and address it lies at answered. Given `image`, where its file lies in the run's
 * cache, the region may be backed by the file itself (`sourced`): nothing is written.
 *
 * @typedef {(base: number, size: number,
 *     image?: import('../../../system/laid-image.js').MappedFile)
 *     => import('./pe.js').ImageSpace & { sourced?: boolean }} Place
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
 * host's own without one, answered as `bytes`; `lies`: where its file lies in the
 * run's cache, so its frames may be read from there as they are touched. A file that is
 * no image it can lay out throws with code BAD_EXE_FORMAT.
 *
 * @overload
 * @param {Uint8Array} file @param {number} [base]
 * @param {{ wide?: boolean, bits?: 32 | 64 }} [options]
 * @returns {Laid & { bytes: Uint8Array }}
 */
/**
 * @overload
 * @param {Uint8Array} file @param {number | undefined} base
 * @param {{ wide?: boolean, bits?: 32 | 64, place: Place,
 *     lies?: import('../../../system/laid-image.js').BodiesPlace }} options
 * @returns {Laid}
 */
/**
 * @param {Uint8Array} file @param {number} [base]
 * @param {{ wide?: boolean, bits?: 32 | 64, place?: Place,
 *     lies?: import('../../../system/laid-image.js').BodiesPlace }} [options]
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
 * @param {{ wide?: boolean, bits?: 32 | 64, place?: Place,
 *     lies?: import('../../../system/laid-image.js').BodiesPlace }} options
 */
function layOut(file, base, { wide = false, bits, place = hostBytes, lies } = {}){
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
    const { guest, at, sourced = false } = place(loadBase, size, lies === undefined ? undefined
        : { layout: imageLayout(image, loadBase, file.length), place: lies });
    if (!sourced)
    {
        writeImage(file, image, loadBase, guest, at);
    }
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
 * An image laid out by writing it where it is mapped, relocated: where the memory does
 * not back it by its file.
 *
 * @param {Uint8Array} file @param {import('./pe.js').PeImage} image @param {number} loadBase
 * @param {import('../../../system/port.js').Port} guest @param {number} at
 */
function writeImage(file, image, loadBase, guest, at){
    const size = image.sizeOfImage;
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
}

/** @typedef {import('../../../system/laid-image.js').FileReader} FileReader */

/**
 * An image's layout at `base` as plain data (`LaidLayout`), which any thread fills a
 * frame of from the file (`laidRanges`): the runs of file bytes `layOut` writes, its
 * relocations, its ImageBase, its writable sections. Refused as `layOut` refuses.
 *
 * @param {import('./pe.js').PeImage} image @param {number} base @param {number} length
 *     the file's
 * @returns {import('../../../system/laid-image.js').LaidLayout}
 */
export function imageLayout(image, base, length){
    refuseMalformed(image);
    const size = image.sizeOfImage;
    const flat = image.sectionAlignment < PAGE;
    const alignment = image.sectionAlignment || PAGE;
    /** @type {[number, number, number][]} */
    const runs = [[0, 0, Math.min(flat ? size : image.sizeOfHeaders, length)]];
    for (const section of image.sections)
    {
        if (section.rawSize === 0 || section.rawOffset === 0)
        {
            continue;
        }
        const stored = Math.max(0, Math.min(section.rawSize, length - section.rawOffset));
        const extent = align(section.virtualSize || section.rawSize, alignment);
        runs.push([section.virtualAddress, section.rawOffset,
            Math.max(0, Math.min(stored, extent, size - section.virtualAddress))]);
    }
    const delta = base - image.imageBase;
    const directory = image.directories[DIR_BASERELOC];
    if (delta !== 0 && (!directory || directory.size === 0) && !image.relocatable
        && image.relocsStripped !== false)
    {
        throw new Error('image has no relocation directory and cannot be loaded away from its'
            + ' ImageBase');
    }
    // The header's ImageBase, where the optional header lies in the image.
    const optional = image.peOffset + 24;
    return { base, size, runs, delta,
        relocations: directory && directory.size > 0 ? { ...directory } : null,
        imageBaseAt: size >= 0x40 && optional + 32 <= size
            ? optional + (image.bits === 64 ? 24 : 28) : -1,
        width: image.bits === 64 ? 8 : 4,
        writable: flat ? [[0, size]] : image.sections.filter(each=>each.writable)
            .map(each=>[each.virtualAddress,
                each.virtualAddress + align(each.virtualSize || each.rawSize, alignment)]) };
}

/**
 * Any range of an image as `layOut` maps it at `base`, read from its file by offset
 * (`laidRanges` of its `imageLayout`).
 *
 * @param {FileReader} file @param {import('./pe.js').PeImage} image @param {number} base
 * @returns {(rva: number, out: Uint8Array) => boolean}
 */
export const imageRanges = (file, image, base)=>laidRanges(file,
    imageLayout(image, base, file.length));

/**
 * An image at `base` as frames backed by its file (`laidSource` of its `imageLayout`).
 *
 * @param {FileReader} file @param {import('./pe.js').PeImage} image @param {number} base
 */
export const imageSource = (file, image, base)=>laidSource(file,
    imageLayout(image, base, file.length));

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
