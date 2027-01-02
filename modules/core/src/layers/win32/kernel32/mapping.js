/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { writeRecords } from '../../../system/records.js';
import { ERROR_DISK_FULL, ERROR_IO_DEVICE, guestPut, lengthSet } from './vfs.js';
import { createFileViews } from './file-views.js';
import { writeRange } from '../../../system/port.js';
import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { COM_DESCRIPTOR, sectionBasic, sectionImage, writeImageInformation }
    from './section-information.js';
import { TAKEN, nameToMake } from './named-objects.js';
import { nameToWalk, readObjectAttributes } from './object-attributes.js';
import { STATUS, toDosError } from '../ntdll/status.js';
import { laidRanges } from '../../../system/laid-image.js';
import { imageLayout } from '../../loader/internal/image.js';
import { imageKind, parsePe } from '../../loader/internal/pe.js';
import { allows, grantedAccess, mappedAccess } from './access.js';
import {
    copyOnWrite, sectionRights, viewAllowed, viewNeeds, viewProtection,
} from './view-rights.js';
import { sectionProtection } from './image-protection.js';
import { askChild } from './cross-process.js';
import { PROCESS_VM_OPERATION } from './process-target.js';
import { sizeOf, wholeAddress } from '../common/pointers.js';
import { afterWait } from '../after-wait.js';

/**
 * How far a name a program hands these is read: whole, as Windows reads it, up to
 * the 32 767 characters a path may have. A name cut shorter names another file.
 */
const WHOLE_NAME = 32767;

/**
 * Section handles and their mapped views. Page-file sections can share
 * frames across processes. A view of a file that lies in the run's cache, a bundle's or
 * the pieces of one the program wrote, is frames filled from it as they are touched, as a
 * loaded image's are (`mapFile`); of any other, its bytes are read as it is mapped. What it
 * writes goes back page by page (`file-views.js`).
 */

/** Codes this surface reports. */
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_NOT_ENOUGH_MEMORY = 8;
/** What a read that failed after the caller was parked answers. */
const ERROR_INVALID_ADDRESS = 487;
const ERROR_NOT_SUPPORTED = 50;
/** MapViewOfFile3's allocation types and UnmapViewOfFile2's flags. */
const MEM_RESERVE = 0x2000;
const MEM_REPLACE_PLACEHOLDER = 0x4000;
const MEM_UNMAP_WITH_TRANSIENT_BOOST = 0x1;
const MEM_PRESERVE_PLACEHOLDER = 0x2;
/** Where a view asked for at an address may start: on a 64 KB granule. */
const ALLOCATION_GRANULARITY = 0x10000;
/** What the engine backs memory by: a view at least as long can be frames of its file. */
const FRAME = 0x10000;

/** INVALID_HANDLE_VALUE, which CreateFileMapping takes to mean "no file". */
const INVALID_HANDLE_VALUE = 0xffffffff;

/**
 * The PAGE_* half of flProtect, and the protections of it a view can be
 * written through. Everything else is read-only.
 */
const PAGE_MASK = 0xff;
const WRITABLE_PAGES = [0x04, 0x08, 0x40, 0x80];
/** The protections whose writes reach the file: the copy-on-write ones never do. */
const FILE_WRITING_PAGES = [0x04, 0x40];
const EXECUTABLE_PAGES = [0x20, 0x40, 0x80];
const PAGE_SIZE = 0x1000;
/** What an image's view is mapped with: executed, its writes its own copies. */
const PAGE_EXECUTE_WRITECOPY = 0x80;

/**
 * The SEC_* half: what a section is made as, and the attributes
 * NtQuerySection reports of it.
 */
const SEC_FILE = 0x800000;
const SEC_IMAGE = 0x1000000;
const SEC_RESERVE = 0x4000000;
const SEC_COMMIT = 0x8000000;
const SEC_NOCACHE = 0x10000000;
const SEC_WRITECOMBINE = 0x40000000;
const SEC_LARGE_PAGES = 0x80000000;

/** NtQuerySection's classes, by number, and the size of each answer. */
const SECTION_BASIC_INFORMATION = 0;
const SECTION_IMAGE_INFORMATION = 1;

/** GetCurrentProcess(): the one process a view is mapped into here. */
const CURRENT_PROCESS = 0xffffffff;

/** dwDesiredAccess for MapViewOfFile: a section's own rights, SECTION_* by another name. */
const FILE_MAP_COPY = 0x0001;
const FILE_MAP_WRITE = 0x0002;
const FILE_MAP_READ = 0x0004;
const FILE_MAP_EXECUTE = 0x0020;
/** A section's own rights: to query it, and to map views that read, write and execute. */
const SECTION_QUERY = 0x0001;
const SECTION_RIGHTS = 0x000f;
const STANDARD_RIGHTS_REQUIRED = 0x000f0000;
/** A file handle's rights an executable section asks of it. */
const FILE_READ_DATA = 0x0001;
const FILE_WRITE_DATA = 0x0002;
const FILE_EXECUTE = 0x0020;
const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const GENERIC_EXECUTE = 0x20000000;
const GENERIC_ALL = 0x10000000;

/** The PAGE_* protections a section may be made with. */
const SECTION_PAGES = [0x02, 0x04, 0x08, 0x20, 0x40, 0x80];

/**
 * The access a page protection maps a view with, NtMapViewOfSection's
 * Win32Protect turned into MapViewOfFile's dwDesiredAccess.
 *
 * @param {number} page
 */
const accessFor = page=>{
    const base = page & PAGE_MASK;
    const execute = base >= 0x10 ? FILE_MAP_EXECUTE : 0;
    return execute | ([0x04, 0x40].includes(base) ? FILE_MAP_WRITE | FILE_MAP_READ
        : [0x02, 0x20].includes(base) ? FILE_MAP_READ
            : [0x08, 0x80].includes(base) ? FILE_MAP_COPY : 0);
};

/**
 * A mapping object: the file it is over (null for the page file's), whether a
 * view of it can be written back, its size, and its SEC_* attributes.
 *
 * @typedef {{ node: any, writable: boolean, size: number, attributes: number,
 *     writesFile?: boolean, protect?: number, maximum?: number,
 *     image?: { headers: Uint8Array, size: number, dispose: () => void,
 *         mappedAt?: (base: number) => import('../../../system/laid-image.js').MappedFile,
 *         ranges: (node: any, base: number) => Ranges | Promise<Ranges>,
 *         capture: (node: any) => void | Promise<void>,
 *         read: (rva: number, length: number) => Uint8Array,
 *         image: import('../../loader/internal/pe.js').PeImage } }}
 *     Section
 *     `writesFile`: its views' writes reach the file, as a copy-on-write one's do not.
 *     `maximum`: an image section's size as it was made, which NtQuerySection answers;
 *     its views are the whole image.
 *     `image`: a SEC_IMAGE section's file laid out as its image, and its headers: what
 *     every view shows, moved to where the view is. `mappedAt`: as frames filled from the
 *     file where it lies in the run's cache; its bytes are then read (`capture`) only for
 *     what asks for them, and there for `read` once they are.
 */

/**
 * Why a view of a file is read whole and not frames of it: less than a frame; a part of an
 * image; a file the program wrote where its pieces are not to be had at once or another thread
 * keeps the volume, or no bundle's (`own`); one of a bundle whose blocks this thread
 * cannot wait for (`awaited`); no slot, RAM or commit left for its frames (`refused`).
 *
 * @typedef {'small' | 'part' | 'own' | 'awaited' | 'refused'} WhyCopied
 */

/** @typedef {(rva: number, out: Uint8Array) => boolean} Ranges  An image's bytes, laid out. */

/** @typedef {{ offset: number, bytes: Uint8Array, range: ByteRange }} ImagePart */

/**
 * A file's place from its block `skipped` on, the file under it from the same byte.
 *
 * @template {import('../../../system/laid-image.js').BodiesPlace} P
 * @param {P} place @param {number} skipped @returns {P}
 */
function placeFrom(place, skipped){
    const { firstBlock, blockSize, size, under } = place;
    return { ...place, firstBlock: firstBlock + skipped, size: size - skipped * blockSize,
        ...under ? { under: placeFrom(under, skipped * blockSize / under.blockSize) } : {} };
}

/**
 * Keep only the header and the file ranges in the run, read directly into the places
 * used by imageLayout. Do not retain the node or its volume through a view.
 *
 * @param {ImagePart[]} parts @param {number} size
 * @param {import('../../loader/internal/pe.js').PeImage} image
 * @param {ReturnType<typeof imageLayout>} layout
 * @param {(node: any) => void | Promise<void>} capture  Reads the ranges into `parts`.
 * @param {import('../../../system/laid-image.js').BodiesPlace | null} place
 */
function imageSection(parts, size, image, layout, capture, place){
    /** @type {import('../../../system/laid-image.js').FileReader} */
    const source = { length: size, read(offset, into){
        // Locate the last piece starting at or before this file offset.
        let i = 0;
        let end = parts.length;
        while (i + 1 < end)
        {
            const middle = (i + end) >>> 1;
            if (parts[middle].offset <= offset)
            {
                i = middle;
            }
            else
            {
                end = middle;
            }
        }
        for (let done = 0; done < into.length; i++)
        {
            const part = parts[i];
            const at = offset + done - part.offset;
            if (at < 0 || at >= part.bytes.length)
            {
                throw new Error('section: bytes outside the captured image ranges');
            }
            const chunk = part.bytes.subarray(at, at + into.length - done);
            into.set(chunk, done);
            done += chunk.length;
        }
        return true;
    } };
    /** @param {number} base */
    const laidAt = base=>(base === image.imageBase || !image.relocatable ? layout
        : { ...layout, base, delta: base - image.imageBase });
    return {
        // As parsed: SizeOfHeaders is the file's word and may end inside them.
        image, size, headers: parts[0].bytes,
        dispose: ()=>releaseParts(parts),
        capture,
        /** @param {number} rva @param {number} count */
        read: (rva, count)=>{
            const out = new Uint8Array(count);
            laidRanges(source, layout)(rva, out);
            return out;
        },
        ...place ? { mappedAt: (/** @type {number} */ base)=>({ place,
            layout: { ...laidAt(base), base } }) } : {},
        /** @param {any} node @param {number} base */
        ranges: (node, base)=>settle(capture(node), ()=>laidRanges(source, laidAt(base))),
    };
}

/** @typedef {Section | { status: number }} SectionResult */

/**
 * Read the first page, extending it only for a long DOS stub or section table.
 * A synchronous file must still answer synchronously. Cold reads run in order.
 *
 * @param {MappingHost} host @param {any} node @param {number} size
 * @param {number} asked @param {number} page
 * @returns {SectionResult | Promise<SectionResult>}
 */
function readImageSection(host, node, size, asked, page){
    /** @type {ImagePart[]} */
    const parts = [];
    /** @param {number} offset @param {number} count @param {any} [from]  the file, open */
    const read = (offset, count, from = node)=>{
        const range = new ByteRange(host.run);
        range.reserve(count);
        const bytes = range.bytes;
        parts.push({ offset, range, bytes });
        // The source may already be a window onto the run. Use the same
        // overlap and exact-window semantics as the guest port.
        const got = host.files.readInto(from, offset, count, Object.assign(
            (/** @type {Uint8Array} */ part, /** @type {number} */ at)=>writeRange(bytes, at, part),
            {
                /** @param {number} at @param {number} length */
                into: (at, length)=>bytes.subarray(at, at + length),
                // The header belongs to the run, outside the program's page table.
                adopted: ()=>{},
            }));
        return settle(got, length=>length === count ? bytes : bytes.subarray(0, length));
    };
    /** @param {Uint8Array} head @returns {SectionResult | Promise<SectionResult>} */
    const capture = head=>{
        const refused = imageRefusal(imageKind(head), host.machine64 === true);
        if (refused !== null)
        {
            return { status: refused };
        }
        let image;
        let layout;
        try
        {
            image = parsePe(head, { wide: true });
            layout = imageLayout(image, image.imageBase, size);
        }
        catch {
            return { status: STATUS.INVALID_IMAGE_FORMAT };
        }
        if (asked > image.sizeOfImage)
        {
            return { status: STATUS.SECTION_TOO_BIG };
        }
        // The small signature probe and any superseded first page are temporary.
        for (const part of parts)
        {
            if (part.bytes !== head)
            {
                part.range.dispose();
            }
        }
        const last = parts[parts.length - 1];
        if (last.bytes !== head)
        {
            return { status: STATUS.INVALID_IMAGE_FORMAT };
        }
        parts[0] = last;
        parts.length = 1;
        // Keep RVA order for overlapping sections. Sort only the file reads.
        const runs = [...layout.runs].sort((a, b)=>a[1] - b[1]);
        let index = 0;
        let offset = head.length;
        const short = ()=>Object.assign(new Error('section: an image file cut short'),
            { code: 'SHORT_IMAGE' });
        /** @param {any} from @returns {void | Promise<void>} */
        const more = from=>{
            while (index < runs.length)
            {
                const [, start, length] = runs[index];
                if (!length || offset >= start + length)
                {
                    index++;
                    continue;
                }
                offset = Math.max(start, offset);
                const count = Math.min(1 << 20, start + length - offset);
                const got = read(offset, count, from);
                if (!(got instanceof Uint8Array))
                {
                    return got.then(bytes=>{
                        if (bytes.length !== count)
                        {
                            throw short();
                        }
                        offset += count;
                        return more(from);
                    });
                }
                if (got.length !== count)
                {
                    throw short();
                }
                offset += count;
            }
        };
        /** @type {void | Promise<void>} */
        let reading;
        /** The ranges read once, whoever asks, and again after a failure. @param {any} from */
        const captured = from=>{
            if (index === runs.length)
            {
                return undefined;
            }
            const again = (/** @type {unknown} */ error)=>{
                releaseParts(parts.splice(1));
                [index, offset, reading] = [0, head.length, undefined];
                throw error;
            };
            try
            {
                reading ??= more(from)?.catch(again);
                return reading;
            }
            catch (e){
                return again(e);
            }
        };
        // Where frames can be filled from the file, its ranges are read only for what
        // cannot be had so: the section holds the file from writers.
        const at = host.files.placeOf(node);
        const place = at?.atOnce ? at : null;
        /** @type {Section} */
        const section = { node, writable: false, size: image.sizeOfImage,
            ...asked !== 0 ? { maximum: asked } : {},
            attributes: SEC_FILE | SEC_IMAGE, protect: page,
            image: imageSection(parts, size, image, layout, captured, place) };
        return place ? section : settle(captured(node), ()=>section);
    };
    /** @param {Uint8Array} head @returns {SectionResult | Promise<SectionResult>} */
    const headers = head=>{
        if (head.length < 0x40 || head.length === size)
        {
            return capture(head);
        }
        const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
        const pe = view.getUint32(0x3c, true);
        if (view.getUint16(0, true) !== 0x5a4d || pe + 4 > size)
        {
            return capture(head);
        }
        // A distant PE signature can be checked without reading a large gap
        // in a file that turns out not to be a PE image at all.
        /** @param {Uint8Array} prefix @returns {SectionResult | Promise<SectionResult>} */
        const table = prefix=>{
            const kind = imageKind({ length: size,
                at: (/** @type {number} */ at)=>at === 0 ? head : prefix });
            const refused = imageRefusal(kind, host.machine64 === true);
            if (refused !== null)
            {
                return { status: refused };
            }
            const coff = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength);
            const end = pe + Math.max(0xf8,
                24 + coff.getUint16(20, true) + coff.getUint16(6, true) * 40);
            if (end > size)
            {
                return { status: STATUS.INVALID_IMAGE_FORMAT };
            }
            return end <= head.length ? capture(head)
                : settle(read(0, end), capture);
        };
        return pe + 94 <= head.length ? table(head.subarray(pe))
            : settle(read(pe, Math.min(94, size - pe)), table);
    };
    /** @param {unknown} error */
    const failed = error=>{
        releaseParts(parts);
        if (/** @type {any} */ (error)?.code === 'SHORT_IMAGE')
        {
            return { status: STATUS.INVALID_IMAGE_FORMAT };
        }
        if (!roomDenied(error))
        {
            throw error;
        }
        host.divergence?.('NtCreateSection', 'No room for an image section', 'loss');
        return { status: STATUS.NO_MEMORY };
    };
    /** @param {SectionResult} made */
    const finish = made=>{
        if ('status' in made)
        {
            releaseParts(parts);
        }
        return made;
    };
    try
    {
        const made = settle(read(0, Math.min(PAGE_SIZE, size)), headers);
        return made instanceof Promise ? made.then(finish, failed) : finish(made);
    }
    catch (e){
        return failed(e);
    }
}

/** @param {ImagePart[]} parts */
function releaseParts(parts){
    for (const part of parts)
    {
        part.range.dispose();
    }
    parts.length = 0;
}

/**
 * An image's sections as a view of it holds them, each with the protection
 * its characteristics give it, as a loaded image's (`sectionProtection`).
 *
 * @param {import('../../loader/internal/pe.js').PeImage} image
 * @returns {{ start: number, end: number, protect: number }[]}
 */
export function imageSections(image){
    const alignment = image.sectionAlignment || PAGE_SIZE;
    return image.sections.map(section=>({
        start: section.virtualAddress,
        end: section.virtualAddress + Math.ceil((section.virtualSize || section.rawSize)
            / alignment) * alignment,
        protect: sectionProtection(section.characteristics),
    }));
}

/**
 * Runs `then` on a value now, or on a promise's when it comes.
 *
 * @template T, R
 * @param {T | Promise<T>} value @param {(value: T) => R | Promise<R>} then
 * @returns {R | Promise<R>}
 */
const settle = (value, then)=>(typeof (/** @type {any} */ (value))?.then === 'function'
    ? /** @type {Promise<T>} */ (value).then(then) : then(/** @type {T} */ (value)));

/** A size or an offset in a file, handed in halves. @param {number} low @param {number} high */
const fileOffset = (low, high)=>(high >>> 0) * 2 ** 32 + (low >>> 0);

/** The largest file of an NTFS volume of 4 KiB clusters: 16 TiB less 64 KiB. */
const LARGEST_FILE = 2 ** 44 - 2 ** 16;

/** @param {number} bytes */
const pageRound = bytes=>Math.ceil(bytes / PAGE_SIZE) * PAGE_SIZE;

/**
 * @typedef {Object} MappingHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {() => 'missing' | 'held' | 'enabled'} [globalPrivilege]
 *           How the calling thread's token has SeCreateGlobalPrivilege.
 * @property {import('../../../system/byte-range.js').ByteRun} [run]
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {ReturnType<typeof import('./named-objects.js').createNamedObjects>} namedObjects
 *           The table a named mapping shares with a named mutex, event,
 *           semaphore and timer -- Windows keeps one namespace across every
 *           kind of kernel object, not one per kind.
 * @property {(thread: any, code: number) => void} [setLastErrorFor]
 *           The error of a thread that is not the one running: a map that
 *           waited for its bytes answers on somebody else's turn.
 * @property {() => any} [currentThread]
 * @property {(handle: number, right: number) =>
 *     import('./process-target.js').ProcessTarget} [processTarget]
 *           The process a handle names, if it carries the right (`process-target.js`).
 * @property {import('./cross-process.js').AskHost['askChild']} [askChild]
 * @property {() => { take: (start: number, bytes: number) => number,
 *     restore: (start: number, span: number) => unknown }} [placeholders]
 *           VirtualAlloc2's placeholders, which a view may replace (`PLACEHOLDERS`)
 *           A call made in a child, where it runs.
 * @property {(api: string, detail: string, kind?: 'loss') => void} [divergence]
 * @property {{ shared: ReturnType<typeof import('./shared-views.js').createSharedViews>,
 *     process: number, share?: import('./shared-views.js').Share,
 *     take?: import('./shared-views.js').Take }} [sharedViews]
 *           The run's agreement between views of one page-file section, and
 *           this process's name in it (`shared-views.js`).
 * @property {import('../../../system/walked.js').Walked<import('./heap.js').ViewRegion>}
 *     [viewRegions]  Every view of this process, for VirtualQuery and VirtualProtect.
 * @property {import('./file-rows.js').FileRows} [fileRows]  the opens the guest reads by itself
 * @property {(address: number, length: number) =>
 *     ({ take: (address: number, length: number) => number[] } | null)} [watchWrites]
 *           The engine's watch over a range's writes (the memory layer's): a view
 *           with copy-on-write pages is watched from its mapping, so their first
 *           write is seen (`copies` in heap.js's ViewRegion).
 * @property {(handle: number) => number | null} [handleAccess]  The rights a handle
 *           was granted (a section's, FILE_MAP_*), which a view asks within.
 * @property {{ views: number, waited: number, failed: number,
 *     copied?: Partial<Record<WhyCopied, number>> }} [metrics]
 *           Counted in place: views mapped, views that waited for their bytes, views whose
 *           bytes never came, and views of a file read whole, by why.
 * @property {(bytes: number, options?: { alignment?: number, reserving?: boolean }) =>
 *     number} allocate  Guest
 *     memory, or 0.
 * @property {(ms: number, tick: () => void) => () => void} [every]
 *           Calls `tick` every `ms` of the guest's clock until the answer is
 *           called: how a service watching its section's views looks at them.
 * @property {(address: number, bytes: number) => void} [zero]  Zeroes a span the view
 *     was given, which recycled memory may not be: what a view holds past what its
 *     section delivers reads zero, as a page-file section's does on Windows.
 * @property {(address: number, bytes: number, options?: { reserving?: boolean }) => boolean}
 *           [allocateAt]  Guest memory at exactly that address, when all of it is free.
 * @property {(from: number, to: number,
 *     image: import('../../../system/laid-image.js').MappedFile) => boolean} mapFile
 *           Backs address space reserved alone (`reserving`) by a file where it lies in
 *           the run's cache (the memory layer's), and `back` by nothing, where it cannot.
 * @property {(from: number, to: number) => boolean} back
 * @property {(from: number, to: number) => boolean | void} own
 *           Makes pages so backed the process's own, kept whatever their file holds:
 *           false where there is no commit for them.
 * @property {(address: number) => void} release
 * @property {boolean} [machine64]  The machine runs x86-64 images: an image section
 *           of one is taken, where a 32-bit Windows refuses it.
 * @property {4 | 8} [pointerSize]  The process's width, which a watched section's
 *           owner reads its fields by.
 * @property {{ open: (type: string, object: any, access?: number | null) => number,
 *              resolve: (handle: number, type?: string) => any,
 *              close: (handle: number) => any }} handles
 * @property {{ read: (node: any, offset: number, length: number) =>
 *                  Uint8Array | Promise<Uint8Array>,
 *              readInto: (node: any, offset: number, length: number,
 *                  put: (bytes: Uint8Array, at: number) => void) => number | Promise<number>,
 *              write: (node: any, offset: number, bytes: Uint8Array) => number,
 *              whenHere: <T>(action: (files: import('./vfs.js').FilesHere) => T) =>
 *                  T | Promise<T>,
 *              placeOf: (node: any) =>
 *                  import('../../filesystem/internal/memory-store.js').FilePlace | null,
 *              placeNow: (node: any) => { release: () => void,
 *                  place: import('../../filesystem/internal/memory-store.js').FilePlace } | null,
 *              size?: (node: any) => number,
 *              grow?: (node: any, size: number) => void | Promise<void>,
 *              retain: (node: any) => void,
 *              close: (node: any) => void,
 *              section?: (node: any, kind: 'readonly' | 'readwrite' | 'image') => any }} files
 *           A promise when the bytes are not resident yet; the map then
 *           answers when they are, the caller parked meanwhile, as a read is.
 *           The size is what a mapping made without one is as large as.
 *           Every mapping handle and every view holds the file's node with
 *           `retain` and gives it back with `close`, which closes the node
 *           once nothing -- the file's own handle included -- holds it. A
 *           section over a file holds a node of its own where `section` gives
 *           one: the file held on the section's terms, not its handle's.
 */

/** The image machines a section takes, by the width of the image. */
const IMAGE_MACHINES = { 32: 0x014c, 64: 0x8664 };

/**
 * What NtCreateSection(SEC_IMAGE) refuses a file with, by what its headers say
 * it is (`imageKind`), as Windows answers each kind; null for a PE image of a
 * machine this one runs, which the loader then lays out.
 *
 * @param {ReturnType<typeof imageKind>} kind
 * @param {boolean} machine64  the machine runs x86-64 images
 * @returns {number | null}
 */
export function imageRefusal(kind, machine64){
    switch (kind.kind)
    {
        case 'not-mz':
            return STATUS.INVALID_IMAGE_NOT_MZ;
        case 'unreadable':
            return STATUS.INVALID_IMAGE_PROTECT;
        case 'ne':
            // The NE header's target system: Windows 16-bit, and "Windows 386"
            // (a VxD), are told apart from the rest.
            return kind.system === 2 ? STATUS.INVALID_IMAGE_WIN_16
                : kind.system === 5 ? STATUS.INVALID_IMAGE_PROTECT : STATUS.INVALID_IMAGE_NE_FORMAT;
        default:
            // A PE32+ one on a 32-bit Windows is refused for its width before
            // its machine is read.
            if (kind.bits === 64 && !machine64)
            {
                return STATUS.INVALID_IMAGE_WIN_64;
            }
            return kind.bits === null || kind.machine !== IMAGE_MACHINES[kind.bits]
                ? STATUS.INVALID_IMAGE_FORMAT : null;
    }
}

/**
 * @param {MappingHost} host
 */
export function createMappingFunctions(host){
    const andThen = afterWait(host);
    const { guest } = host;
    // Without one of these every view would be read whole and nothing would say so.
    for (const [name, given] of Object.entries({ mapFile: host.mapFile, back: host.back,
        own: host.own, 'files.placeOf': host.files.placeOf,
        'files.whenHere': host.files.whenHere }))
    {
        if (typeof given !== 'function')
        {
            throw new TypeError(`createMappingFunctions: no ${name}`);
        }
    }
    /** The views of files, which agree with them: the run's, where it has them. */
    const fileViews = host.sharedViews?.shared.files ?? createFileViews();
    /** @type {import('./file-views.js').FileView['whenHere']} */
    const whenHere = action=>host.files.whenHere(action);
    /**
     * `then` on a view's writes once they are in its file, now or when its blocks came:
     * whether they are, and how an error is told to the thread that asked.
     *
     * @param {View} view @param {number | undefined} from @param {number | undefined} to
     * @param {(done: boolean, tell: (code: number) => void) => number} then
     * @returns {number | Promise<number>}
     */
    const written = (view, from, to, then)=>{
        const answer = view.file ? fileViews.flush(view.file, from, to) : true;
        if (typeof answer === 'boolean')
        {
            return then(answer, host.setLastError);
        }
        const owner = host.currentThread?.() ?? null;
        return answer.then(done=>then(done, code=>host.setLastErrorFor?.(owner, code)));
    };
    const basic = sectionBasic.at(guest.pointerSize);
    const imageSize = sectionImage.sizeOf(guest.pointerSize);
    /**
     * The watch a view's copy-on-write pages are written under (heap.js's
     * `ViewRegion.copies`): begun at the mapping when the view has such pages,
     * after its bytes are in, so only the program's writes are seen; else at
     * the first VirtualProtect that gives one.
     *
     * @param {number} address @param {number} length @param {boolean} now
     * @returns {import('./heap.js').ViewCopies}
     */
    const watchCopies = (address, length, now)=>({
        watch: now ? host.watchWrites?.(address, length) ?? null : undefined,
    });
    /**
     * Views handed out by MapViewOfFile, by the address the guest holds.
     *
     * Keyed by address because that is all UnmapViewOfFile is given -- it takes
     * no handle and no length, so everything needed to write the bytes back and
     * release the memory has to be findable from the pointer alone.
     *
     * @typedef {{ mapping: any, offset: number, length: number, writable: boolean, node?: any,
     *     file?: import('./file-views.js').FileView,
     *     shared?: import('./shared-views.js').SharedView,
     *     unwatch?: (() => void) | null, letGo?: () => void,
     *     region?: import('./heap.js').ViewRegion }} View
     * @type {Map<number, View>}
     */
    const views = new Map();

    /**
     * The base of the view that holds an address, null for none: a native
     * unmap names a view by any address inside it.
     *
     * @param {number} address
     * @returns {number | null}
     */
    const viewHolding = address=>{
        if (views.has(address))
        {
            return address;
        }
        for (const [base, view] of views)
        {
            if (address > base && address < base + view.length)
            {
                return base;
            }
        }
        return null;
    };

    /**
     * The process a native call on a view names, by the handle it was given:
     * this one (the pseudo-handle, or a handle opened for its own id) or a
     * child; a handle naming no process, or one without PROCESS_VM_OPERATION,
     * answered as the status Windows gives.
     *
     * @param {number} process
     * @returns {number | { here: true } | { child: any }}
     */
    const processNamed = process=>{
        /** @type {import('./process-target.js').ProcessTarget} */
        const target = host.processTarget ? host.processTarget(process, PROCESS_VM_OPERATION)
            : (process >>> 0) === CURRENT_PROCESS ? { here: true } : { error: 6 };
        if ('error' in target)
        {
            return target.error === 5 ? STATUS.ACCESS_DENIED : STATUS.INVALID_HANDLE;
        }
        return target;
    };

    /** @param {number} handle @param {string} [type] */
    const object = (handle, type)=>{
        try
        {
            return host.handles.resolve(handle >>> 0, type);
        }
        catch (e){
            void e;
            return null;
        }
    };

    /** @param {number} code @param {number} [result] */
    const fail = (code, result = 0)=>{
        host.setLastError(code);
        return result;
    };

    /** @param {number} pointer @param {boolean} wide @returns {string | null} */
    const nameOf = (pointer, wide)=>{
        if ((pointer >>> 0) === 0)
        {
            return null;
        }
        return (wide ? guest.wstr(wholeAddress(pointer), WHOLE_NAME * 2)
            : guest.cstr(wholeAddress(pointer), WHOLE_NAME)) || null;
    };

    /**
     * Whether a file's handle was opened for what a section of `page` asks of it: reading,
     * writing for a read-write one, executing for an executable one. A directory is not.
     *
     * @param {number} handle @param {any} opened @param {number} page
     */
    const opensSection = (handle, opened, page)=>{
        if (!SECTION_PAGES.includes(page))
        {
            // Refused as a protection.
            return true;
        }
        const rights = host.handleAccess?.(handle) ?? GENERIC_ALL;
        const granted = (/** @type {number} */ those)=>(rights & (those | GENERIC_ALL)) !== 0;
        return !opened.directory && granted(FILE_READ_DATA | GENERIC_READ)
            && (!FILE_WRITING_PAGES.includes(page) || granted(FILE_WRITE_DATA | GENERIC_WRITE))
            && (!EXECUTABLE_PAGES.includes(page) || granted(FILE_EXECUTE | GENERIC_EXECUTE));
    };

    /**
     * A new section, or the status it is refused with: the checks
     * CreateFileMapping and NtCreateSection share. A section over a file is
     * SEC_FILE whatever was asked, keeping only its caching; the page file's
     * keeps what was asked, and is whole pages.
     *
     * @param {any} node  the file's, or null for the page file's
     * @param {number} page  the PAGE_* protection
     * @param {number} flags  the SEC_* attributes asked for
     * @param {number} sizeHigh @param {number} sizeLow  zero for the file's own size
     * @returns {Section | { status: number } | Promise<Section | { status: number }>}
     */
    const makeSection = (node, page, flags, sizeHigh, sizeLow)=>{
        const caching = flags & (SEC_NOCACHE | SEC_WRITECOMBINE);
        const committing = flags & (SEC_RESERVE | SEC_COMMIT);
        if ((flags & (SEC_FILE | SEC_LARGE_PAGES)) !== 0
            || committing === (SEC_RESERVE | SEC_COMMIT)
            || ((flags & SEC_IMAGE) !== 0
                ? committing !== 0 || (flags & SEC_WRITECOMBINE) !== 0
                : caching !== 0 && committing === 0))
        {
            return { status: STATUS.INVALID_PARAMETER };
        }
        if (!SECTION_PAGES.includes(page))
        {
            return { status: STATUS.INVALID_PAGE_PROTECTION };
        }
        const writable = WRITABLE_PAGES.includes(page);
        const asked = fileOffset(sizeLow, sizeHigh);
        if (!node)
        {
            if (sizeHigh !== 0)
            {
                // One of the page file's is memory, and the machine has less than that.
                return { status: STATUS.SECTION_TOO_BIG };
            }
            // A mapping with no file must be told how big it is; there is
            // nothing else to derive a size from.
            return (flags & SEC_IMAGE) !== 0 ? { status: STATUS.INVALID_FILE_FOR_SECTION }
                : asked === 0 ? { status: STATUS.INVALID_PARAMETER }
                    : { node, writable, size: pageRound(asked),
                        attributes: (committing || SEC_COMMIT) | caching, protect: page };
        }
        const length = host.files.size?.(node) ?? 0;
        if ((flags & SEC_IMAGE) !== 0)
        {
            if (length < 2)
            {
                return { status: STATUS.INVALID_FILE_FOR_SECTION };
            }
            return readImageSection(host, node, length, asked, page);
        }
        if (asked === 0 && length === 0)
        {
            return { status: STATUS.MAPPED_FILE_SIZE_ZERO };
        }
        if (asked > LARGEST_FILE || (asked > length && !writable && host.files.size))
        {
            // Only a section that may be written grows its file to its size, and no file past
            // the largest.
            return { status: STATUS.SECTION_TOO_BIG };
        }
        const writesFile = FILE_WRITING_PAGES.includes(page);
        // A size of zero over a file means the file's own size, which is
        // how a program maps a file whole without asking first.
        const made = { node, writable, size: asked || length, attributes: SEC_FILE | caching,
            writesFile, protect: page };
        return writesFile && asked > length ? grownFor(made) : made;
    };

    /**
     * A section larger than the file it writes makes the file as large as itself, there and
     * then (CreateFileMapping's documentation).
     *
     * @param {Section} made @returns {SectionResult | Promise<SectionResult>}
     */
    const grownFor = made=>{
        /** @param {number} error @returns {SectionResult} */
        const answer = error=>(error === 0 ? made : { status: error === ERROR_DISK_FULL
            ? STATUS.DISK_FULL : STATUS.IO_DEVICE_ERROR });
        const grown = lengthSet(()=>host.files.grow?.(made.node, made.size),
            why=>host.divergence?.('NtCreateSection',
                `a file not made ${made.size} bytes long: ${why}`, 'loss'));
        return andThen(grown, answer);
    };

    /**
     * This process's hold on a section's file, on the section's terms: a node of its own,
     * whichever process made the section, or the section's, shared, where the volume
     * gives none.
     *
     * @param {Section} section
     */
    const holdFile = section=>{
        const own = host.files.section?.(section.node,
            (section.attributes & SEC_IMAGE) !== 0 ? 'image'
                : section.writesFile ? 'readwrite' : 'readonly') ?? null;
        if (own)
        {
            return own;
        }
        host.files.retain(section.node);
        return section.node;
    };

    /**
     * The part of a section a view asks for: `asked` bytes from `offset`, the rest where
     * none are named. On a granule of the section and within it, else why not.
     *
     * @param {Section} section @param {number} offset @param {number} asked
     * @param {number} [granule]
     */
    const windowOf = (section, offset, asked, granule = ALLOCATION_GRANULARITY)=>{
        const length = asked || section.size - offset;
        return { length, status: offset % granule !== 0 ? STATUS.MAPPED_ALIGNMENT
            : length <= 0 || offset + length > section.size ? STATUS.INVALID_VIEW_SIZE
                : STATUS.SUCCESS };
    };

    /**
     * What a handle is granted by CreateFileMapping: to query the section, and what its
     * protection lets a view be (Wine's security.c test_filemap_security).
     *
     * @param {number} page
     */
    const madeRights = page=>STANDARD_RIGHTS_REQUIRED | SECTION_QUERY
        | sectionRights(page) & SECTION_RIGHTS;

    /**
     * Whether a view of a protection is within its section's and its handle's rights.
     *
     * @param {number} handle @param {Section} section @param {number} page
     */
    const mayView = (handle, section, page)=>{
        const needs = viewNeeds(page);
        return viewAllowed(sectionRights(section.protect ?? 0x04), needs)
            && viewAllowed(host.handleAccess?.(handle) ?? null, needs);
    };

    /** @param {Section} section @param {number | null} rights  the handle's */
    const openSection = (section, rights)=>{
        if (section.node)
        {
            section.node = holdFile(section);
        }
        return host.handles.open('mapping', section, rights);
    };

    /**
     * Nothing is read here for a fresh mapping. A mapping is a description of
     * what a later view would hold; the bytes move when MapViewOfFile is
     * called, which is also when Windows first touches them.
     *
     * A named mapping already made by this process is found rather than
     * remade, the same as a named mutex or event: the protection and size a
     * second create passes are ignored, and the handle is a second one onto
     * the object the first create made, with ERROR_ALREADY_EXISTS to say so.
     *
     * @param {boolean} wide
     */
    const createFileMapping = wide=>({
        sig: 'HANDLE CreateFileMapping(HANDLE hFile, LPSECURITY_ATTRIBUTES, DWORD flProtect, '
            + 'DWORD dwMaximumSizeHigh, DWORD dwMaximumSizeLow, LPCSTR/LPCWSTR lpName)',
        /** @param {number[]} args */
        handler: ([file, , protect, sizeHigh, sizeLow, namePointer])=>{
            const name = nameOf(namePointer, wide);
            const found = host.namedObjects.existing(name, 'mapping');
            if (found === TAKEN)
            {
                return fail(ERROR_INVALID_HANDLE);
            }
            if (!found && name !== null && /^global\\/i.test(name)
                && host.globalPrivilege?.() !== 'enabled')
            {
                // Making a section in the global namespace takes
                // SeCreateGlobalPrivilege enabled; opening one is allowed without.
                return fail(ERROR_ACCESS_DENIED);
            }
            if (found)
            {
                host.namedObjects.remember(name, 'mapping', found, true, host.setLastError);
                if (found.node)
                {
                    host.files.retain(found.node);
                }
                return host.handles.open('mapping', found, madeRights(protect));
            }
            const anonymous = (file >>> 0) === INVALID_HANDLE_VALUE || file === 0;
            const opened = anonymous ? null : object(file, 'file');
            if (!anonymous && !opened)
            {
                return fail(ERROR_INVALID_HANDLE);
            }
            if (opened && !opensSection(file, opened, protect & PAGE_MASK))
            {
                return fail(ERROR_ACCESS_DENIED);
            }
            // What a file handle resolves to is the open-file record -- path,
            // position, access -- and the volume's node is a field of it. The
            // mapping keeps the node, because the record's position is the
            // handle's and a view has its own offset.
            // An image's header is read to check it, and may not be here yet:
            // the answer is then the asking thread's, on somebody else's turn.
            const owner = host.currentThread?.() ?? null;
            let waited = false;
            const answer = settle(makeSection(opened ? opened.node : null,
                protect & PAGE_MASK, (protect & ~PAGE_MASK) || SEC_COMMIT, sizeHigh, sizeLow),
            made=>{
                /** @param {number} code */
                const setError = code=>(waited && host.setLastErrorFor
                    ? host.setLastErrorFor(owner, code) : host.setLastError(code));
                if ('status' in made)
                {
                    setError(toDosError(made.status));
                    return 0;
                }
                host.namedObjects.remember(name, 'mapping', made, false, setError);
                return openSection(made, madeRights(protect));
            });
            waited = true;
            return /** @type {any} */ (answer);
        },
    });

    /**
     * A second handle onto a mapping made by name, as a second create would
     * give but without making one: no name is a bad parameter, a name nothing
     * holds is "no such thing", and a name another kind holds is a bad handle.
     *
     * @param {boolean} wide
     */
    const openFileMapping = wide=>({
        sig: 'HANDLE OpenFileMapping(DWORD dwDesiredAccess, BOOL bInheritHandle, '
            + 'LPCSTR/LPCWSTR lpName)',
        /** @param {number[]} args */
        handler: ([access, , namePointer])=>{
            const name = nameOf(namePointer, wide);
            if (name === null)
            {
                return fail(ERROR_INVALID_PARAMETER);
            }
            const found = host.namedObjects.existing(name, 'mapping');
            if (found === TAKEN)
            {
                return fail(ERROR_INVALID_HANDLE);
            }
            if (!found)
            {
                return fail(ERROR_FILE_NOT_FOUND);
            }
            // FILE_MAP_COPY alone is asked for as FILE_MAP_READ: its bit is a section's to query.
            const granted = grantedAccess('mapping',
                (access >>> 0) === FILE_MAP_COPY ? FILE_MAP_READ : access);
            return 'error' in granted ? fail(granted.error) : openNamed(found, granted.granted);
        },
    });

    /**
     * A handle of its own onto a section found by its name, which holds the
     * name and the file as long as it is open.
     *
     * @param {Section} found @param {number | null} rights  the handle's
     */
    const openNamed = (found, rights)=>{
        host.namedObjects.reference(found);
        if (found.node)
        {
            host.files.retain(found.node);
        }
        return host.handles.open('mapping', found, rights);
    };

    /**
     * @param {number} handle
     * @returns {Section | number} the section, or the status a handle that
     *          names none is answered with
     */
    const sectionOf = handle=>object(handle, 'mapping')
        ?? (object(handle) ? STATUS.OBJECT_TYPE_MISMATCH : STATUS.INVALID_HANDLE);

    /**
     * How a view of a file is backed by it where it lies in the run's cache, once it has
     * an address, or why its bytes have to be read into it.
     *
     * @param {Section} mapping @param {number} offset @param {number} length
     * @returns {{ lies: (address: number, owned: boolean) =>
     *     import('../../../system/laid-image.js').MappedFile, release?: () => void } | WhyCopied}
     */
    const framesOf = (mapping, offset, length)=>{
        if (length < FRAME)
        {
            return 'small';
        }
        if (mapping.image && (offset !== 0 || length !== mapping.size))
        {
            return 'part';
        }
        // What other views wrote is the file's first, and then it is the program's own.
        const settling = mapping.image ? null : fileViews.settle(mapping.node, offset, length);
        const there = settling === null ? host.files.placeOf(mapping.node) : null;
        const now = settling !== null || there || mapping.image ? null
            : host.files.placeNow(mapping.node);
        const place = there ?? now?.place;
        if (!place?.atOnce)
        {
            return place ? 'awaited' : 'own';
        }
        if (mapping.image)
        {
            return mapping.image.mappedAt ? { lies: mapping.image.mappedAt } : 'own';
        }
        // Counted from the block the view begins in, so a run's offset stays small.
        const skipped = Math.floor(offset / place.blockSize);
        const size = Math.ceil(length / FRAME) * FRAME;
        const held = Math.max(0, Math.min(length, mapping.size - offset, place.size - offset));
        return { release: now?.release, lies: (base, owned)=>({
            layout: { base, size, runs: [[0, offset % place.blockSize, held]], delta: 0,
                relocations: null, imageBaseAt: -1, width: 4, writable: owned ? [[0, size]] : [] },
            place: placeFrom(place, skipped) }) };
    };

    /** The bytes of the placeholder each view replaced, by its base. @type {Map<number, number>} */
    const replacing = new Map();

    /**
     * MapViewOfFile in place of the placeholder of the view's address and size, which a page is
     * alignment enough for; it is put back where nothing is mapped.
     *
     * @param {number[]} view  MapViewOfFile's arguments, and the address.
     */
    const mapReplacing = view=>{
        const [, , , low, size, at] = view;
        if (at % PAGE_SIZE !== 0 || low % PAGE_SIZE !== 0)
        {
            return fail(toDosError(STATUS.MAPPED_ALIGNMENT));
        }
        const span = host.placeholders?.().take(at, sizeOf(size)) ?? 0;
        if (span === 0)
        {
            return fail(ERROR_INVALID_ADDRESS);
        }
        replacing.set(at, span);
        return mapTaken(view, at, span);
    };

    /** @param {number[]} view @param {number} at @param {number} span  The placeholder taken. */
    const mapTaken = (view, at, span)=>settle(table.MapViewOfFile.handler(view), mapped=>{
        if (mapped === 0)
        {
            replacing.delete(at);
            host.placeholders?.().restore(at, span);
        }
        return mapped;
    });

    /** UnmapViewOfFile, and the placeholder back in the view's place. @param {number} at */
    const unmapRestoring = at=>{
        const span = replacing.get(at) ?? 0;
        return settle(table.UnmapViewOfFile.handler([at]), done=>{
            if (done !== 0)
            {
                host.placeholders?.().restore(at, span);
            }
            return done;
        });
    };

    /**
     * Only release a view after its writes and any shared pages are safe.
     * Return an NTSTATUS so the native call does not touch last error.
     * @param {number} base
     * @returns {number | Promise<number>}
     */
    const unmap = base=>{
        const view = views.get(base);
        return view ? written(view, undefined, undefined, done=>unmapped(base, view, done))
            : STATUS.NOT_MAPPED_VIEW;
    };

    /** @param {number} base @param {View} view @param {boolean} flushed */
    const unmapped = (base, view, flushed)=>{
        if (views.get(base) !== view)
        {
            // Another thread unmapped it while this one waited for the file's blocks.
            return STATUS.NOT_MAPPED_VIEW;
        }
        if (!flushed)
        {
            host.divergence?.('UnmapViewOfFile',
                'Disk full during write-back, view still mapped for retry', 'loss');
            return STATUS.DISK_FULL;
        }
        if (view.shared)
        {
            try
            {
                host.sharedViews?.shared.detach(view.shared);
            }
            catch (e){
                if (roomDenied(e))
                {
                    host.divergence?.('UnmapViewOfFile',
                        'No room to retain section pages, view still mapped', 'loss');
                    return STATUS.NO_MEMORY;
                }
                throw e;
            }
        }
        if (view.file)
        {
            fileViews.detach(view.file);
        }
        else if (view.node)
        {
            host.files.close(view.node);
        }
        view.unwatch?.();
        views.delete(base);
        replacing.delete(base);
        if (view.region)
        {
            host.viewRegions?.delete(view.region);
        }
        host.release(base);
        // Its frames gone: nothing is filled from the file's pieces as it was mapped.
        view.letGo?.();
        return STATUS.SUCCESS;
    };

    /** A native call sets no last error. */
    const leftAlone = ()=>{};
    /**
     * The native calls over the same sections, which ntdll publishes. The
     * table keeps no access rights with a handle, so one opened without
     * SECTION_QUERY is answered as one with it.
     */
    const natives = {
        NtCreateSection: {
            sig: 'NTSTATUS NtCreateSection(PHANDLE, ACCESS_MASK, POBJECT_ATTRIBUTES, '
                + 'PLARGE_INTEGER MaximumSize, ULONG SectionPageProtection, '
                + 'ULONG AllocationAttributes, HANDLE FileHandle)',
            /** @param {number[]} args */
            handler: ([out, access, attributes, maximum, page, flags, file])=>{
                const [outAt, maximumAt] = [wholeAddress(out), wholeAddress(maximum)];
                if (outAt === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                const opened = (file >>> 0) === 0 ? null : object(file, 'file');
                if ((file >>> 0) !== 0 && !opened)
                {
                    return STATUS.INVALID_HANDLE;
                }
                if (opened && !opensSection(file, opened, page & PAGE_MASK))
                {
                    return STATUS.ACCESS_DENIED;
                }
                const named = nameToMake(host.namedObjects,
                    readObjectAttributes(guest, attributes), 'mapping');
                if ('status' in named)
                {
                    return named.status;
                }
                const rights = mappedAccess('mapping', access);
                const found = named.openIf ? host.namedObjects.existing(named.name, 'mapping')
                    : null;
                if (found === TAKEN)
                {
                    return STATUS.OBJECT_TYPE_MISMATCH;
                }
                if (found)
                {
                    guest.setPtr(outAt, openNamed(found, rights));
                    return STATUS.OBJECT_NAME_EXISTS;
                }
                const size = maximumAt === 0 ? [0, 0]
                    : [guest.u32(maximumAt + 4), guest.u32(maximumAt)];
                return settle(makeSection(opened ? opened.node : null, page & PAGE_MASK,
                    flags || SEC_COMMIT, size[0], size[1]), made=>{
                    if ('status' in made)
                    {
                        return made.status;
                    }
                    host.namedObjects.remember(named.name, 'mapping', made, false, leftAlone);
                    guest.setPtr(outAt, openSection(made, rights));
                    return STATUS.SUCCESS;
                });
            },
        },

        /**
         * A section made by name, as OpenFileMapping finds one: the name is
         * walked through the object namespace (`object-namespace.js`), and a
         * Win32 name found looked up as a Win32 call may have spelt it, bare
         * or after Global\ or Local\. \Device\PhysicalMemory, which a hardware
         * survey (Futuremark's SystemInfo) opens for the BIOS's tables, is
         * refused, as Windows has refused it to user mode since Server 2003
         * Service Pack 1.
         */
        NtOpenSection: {
            sig: 'NTSTATUS NtOpenSection(PHANDLE SectionHandle, ACCESS_MASK, '
                + 'POBJECT_ATTRIBUTES ObjectAttributes)',
            /** @param {number[]} args */
            handler: ([out, access, attributes])=>{
                if (wholeAddress(out) === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                const given = readObjectAttributes(guest, attributes);
                const walked = nameToWalk(given, true);
                if ('status' in walked || given === null || walked.name === null)
                {
                    return 'status' in walked ? walked.status : STATUS.INVALID_PARAMETER;
                }
                if (/^\\device\\physicalmemory$/i.test(walked.name))
                {
                    return STATUS.ACCESS_DENIED;
                }
                const name = host.namedObjects.keyOf(given, 'mapping');
                if (typeof name === 'number')
                {
                    return name;
                }
                for (const spelt of [name, `Global\\${name}`, `Local\\${name}`])
                {
                    const found = host.namedObjects.existing(spelt, 'mapping');
                    if (found === TAKEN)
                    {
                        return STATUS.OBJECT_TYPE_MISMATCH;
                    }
                    if (found)
                    {
                        guest.setPtr(wholeAddress(out),
                            openNamed(found, mappedAccess('mapping', access)));
                        return STATUS.SUCCESS;
                    }
                }
                return STATUS.OBJECT_NAME_NOT_FOUND;
            },
        },

        /** The section's attributes and size, or its image information. */
        NtQuerySection: {
            sig: 'NTSTATUS NtQuerySection(HANDLE, SECTION_INFORMATION_CLASS, PVOID, '
                + 'SIZE_T Length, PSIZE_T ResultLength)',
            /** @param {number[]} args */
            handler: ([handle, kind, buffer, length, returned])=>{
                const section = sectionOf(handle);
                if (typeof section === 'number')
                {
                    return section;
                }
                if (kind !== SECTION_BASIC_INFORMATION && kind !== SECTION_IMAGE_INFORMATION)
                {
                    return STATUS.INVALID_INFO_CLASS;
                }
                if (!allows(host.handleAccess?.(handle) ?? null, SECTION_QUERY))
                {
                    return STATUS.ACCESS_DENIED;
                }
                const size = kind === SECTION_BASIC_INFORMATION ? basic.SIZE : imageSize;
                if (wholeAddress(length) < size)
                {
                    return STATUS.INFO_LENGTH_MISMATCH;
                }
                const image = kind === SECTION_IMAGE_INFORMATION && (section.attributes & SEC_IMAGE)
                    ? section.image : null;
                if (kind === SECTION_IMAGE_INFORMATION && !image)
                {
                    return STATUS.SECTION_NOT_IMAGE;
                }
                const at = wholeAddress(buffer);
                const result = wholeAddress(returned);
                if (at === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                guest.assertRange?.(at, size, 'write');
                if (result)
                {
                    guest.assertRange?.(result, guest.pointerSize, 'write');
                }
                // A managed image's header lies in a section of it.
                const managed = image && (image.image.directories[COM_DESCRIPTOR]?.size ?? 0) > 0;
                return settle(managed ? image.capture(section.node) : undefined, ()=>{
                    if (image)
                    {
                        writeImageInformation(guest, at, image);
                    }
                    else
                    {
                        guest.setPtr(at + basic.base, 0);
                        // The upper dword is padding in the 64-bit layout.
                        guest.setPtr(at + basic.attributes, section.attributes >>> 0);
                        guest.set64(at + basic.maximum, section.maximum ?? section.size);
                    }
                    if (result)
                    {
                        guest.setPtr(result, size);
                    }
                    return STATUS.SUCCESS;
                });
            },
        },

        /**
         * MapViewOfFile's view, in this process; one that would reach past
         * the section's end is refused rather than cut short.
         */
        NtMapViewOfSection: {
            sig: 'NTSTATUS NtMapViewOfSection(HANDLE SectionHandle, HANDLE ProcessHandle, '
                + 'PVOID *BaseAddress, ULONG_PTR ZeroBits, SIZE_T CommitSize, '
                + 'PLARGE_INTEGER SectionOffset, PSIZE_T ViewSize, SECTION_INHERIT, '
                + 'ULONG AllocationType, ULONG Win32Protect)',
            /** @param {number[]} args */
            handler: ([handle, process, base, , , offsetAt, sizeAt, , , page])=>{
                const [baseOut, sizeOut] = [wholeAddress(base), wholeAddress(sizeAt)];
                const section = sectionOf(handle);
                if (typeof section === 'number')
                {
                    return section;
                }
                const target = processNamed(process);
                if (typeof target === 'number')
                {
                    return target;
                }
                if (!('here' in target))
                {
                    host.divergence?.('NtMapViewOfSection',
                        'a view maps into this process only, not a child\'s');
                    return STATUS.NOT_SUPPORTED;
                }
                if (baseOut === 0 || sizeOut === 0)
                {
                    return STATUS.ACCESS_VIOLATION;
                }
                if (guest.ptr(baseOut) !== 0)
                {
                    host.divergence?.('NtMapViewOfSection',
                        'a view goes where there is room, not at the address asked for');
                }
                const from = wholeAddress(offsetAt);
                const [low, high] = from === 0 ? [0, 0] : [guest.u32(from), guest.u32(from + 4)];
                const { status, length } = windowOf(section, fileOffset(low, high),
                    guest.ptr(sizeOut));
                if (status !== STATUS.SUCCESS)
                {
                    return status;
                }
                if (!mayView(handle, section, viewProtection(accessFor(page))))
                {
                    return STATUS.ACCESS_DENIED;
                }
                return settle(table.MapViewOfFile.handler([handle, accessFor(page), high, low,
                    length]),
                /** @param {number} address */
                address=>{
                    if (address === 0)
                    {
                        return STATUS.NO_MEMORY;
                    }
                    guest.setPtr(baseOut, address);
                    guest.setPtr(sizeOut, pageRound(length));
                    return section.image && address !== section.image.image.imageBase
                        ? STATUS.IMAGE_NOT_AT_BASE : STATUS.SUCCESS;
                });
            },
        },

        /**
         * Any address inside a view names it, not only its base. In a child
         * the call is made there, over its own views (`cross-process.js`).
         */
        NtUnmapViewOfSection: {
            sig: 'NTSTATUS NtUnmapViewOfSection(HANDLE ProcessHandle, PVOID BaseAddress)',
            /** @param {number[]} args */
            handler: ([process, address])=>{
                const target = processNamed(process);
                if (typeof target === 'number')
                {
                    return target;
                }
                if (!('here' in target))
                {
                    const asked = askChild({ askChild: host.askChild, guest,
                        currentThread: host.currentThread ?? (()=>null),
                        setLastErrorFor: host.setLastErrorFor ?? (()=>{}) },
                    target.child, { call: 'NtUnmapViewOfSection',
                        args: [CURRENT_PROCESS, wholeAddress(address)] }, []);
                    if (asked === null)
                    {
                        host.divergence?.('NtUnmapViewOfSection', 'a child the run cannot reach');
                        return STATUS.NOT_SUPPORTED;
                    }
                    return asked;
                }
                const base = viewHolding(wholeAddress(address));
                if (base === null)
                {
                    return STATUS.NOT_MAPPED_VIEW;
                }
                return unmap(base);
            },
        },
    };

    const table = {
        CreateFileMappingA: createFileMapping(false),
        CreateFileMappingW: {
            ...createFileMapping(true), natives,
        },
        OpenFileMappingA: openFileMapping(false),
        OpenFileMappingW: openFileMapping(true),

        /**
         * A length of zero means "to the end of the mapping", which for an
         * anonymous mapping is the size it was created with and for a file is
         * whatever is left of it.
         */
        MapViewOfFile: {
            wholeSizes: true,
            sig: 'LPVOID MapViewOfFile(HANDLE hFileMappingObject, DWORD dwDesiredAccess, '
                + 'DWORD dwFileOffsetHigh, DWORD dwFileOffsetLow, SIZE_T dwNumberOfBytesToMap)',
            /** @param {number[]} args */
            handler: ([handle, access, offsetHigh, offsetLow, length, base = 0])=>{
                const placed = wholeAddress(base);
                // In a placeholder's place a page is enough (MapViewOfFile3).
                const granule = replacing.has(placed) ? PAGE_SIZE : ALLOCATION_GRANULARITY;
                if (placed % granule !== 0)
                {
                    return fail(toDosError(STATUS.MAPPED_ALIGNMENT));
                }
                const mapping = object(handle, 'mapping');
                if (!mapping)
                {
                    return fail(ERROR_INVALID_HANDLE);
                }
                if (!mayView(handle, mapping, viewProtection(access >>> 0)))
                {
                    return fail(ERROR_ACCESS_DENIED);
                }
                const offset = fileOffset(offsetLow, offsetHigh);
                const { status, length: wanted } = windowOf(mapping, offset, sizeOf(length),
                    granule);
                if (status !== STATUS.SUCCESS)
                {
                    return fail(toDosError(status));
                }

                // At the address asked for, when one is and all of the view
                // fits there; anywhere on a granule, when none is -- Windows puts
                // every view on one, and a program that keeps its own windows over
                // a file unmaps at the granule it computed from the view's address
                // (a video encoder reading its input through views stopped after
                // two frames when its view began mid-granule).
                // An image's view goes to the image's own base when that is
                // free, as Windows places one - but for an image linked for
                // ASLR (DYNAMIC_BASE), which Windows moves wherever it likes:
                // the CLR maps an assembly so, then reserves the same base
                // for the native image it compiles of it.
                const found = mapping.node ? framesOf(mapping, offset, wanted) : null;
                const lies = typeof found === 'object' ? found?.lies ?? null : null;
                const letGo = typeof found === 'object' ? found?.release : undefined;
                const room = lies ? Math.ceil(wanted / FRAME) * FRAME : wanted;
                const reserving = lies !== null;
                const preferred = placed === 0 && offset === 0 && !mapping.image?.image.dynamicBase
                    ? mapping.image?.image.imageBase ?? 0 : 0;
                const address = preferred !== 0 && host.allocateAt?.(preferred, room, { reserving })
                    ? preferred
                    : placed === 0
                        ? host.allocate(room, { alignment: ALLOCATION_GRANULARITY, reserving })
                        : host.allocateAt?.(placed, room, { reserving }) ? placed : 0;
                if (address === 0)
                {
                    letGo?.();
                    return fail(placed === 0 ? ERROR_NOT_ENOUGH_MEMORY : ERROR_INVALID_ADDRESS);
                }

                // A copy-on-write section's view is written in memory alone:
                // its pages are the process's own copies, never the file's.
                const writable = (mapping.node ? mapping.writesFile === true : mapping.writable)
                    && ((access >>> 0) & FILE_MAP_WRITE) !== 0;
                const protection = viewProtection(access >>> 0);
                const sourced = lies !== null && host.mapFile(address, address + room,
                    lies(address, writable || copyOnWrite(protection))) === true;
                if (!sourced)
                {
                    letGo?.();
                }
                if (lies && !sourced && !host.back(address, address + room))
                {
                    host.release(address);
                    return fail(ERROR_NOT_ENOUGH_MEMORY);
                }
                if (mapping.node && !sourced && host.metrics)
                {
                    const copied = host.metrics.copied ??= {};
                    const why = typeof found === 'string' ? found : 'refused';
                    copied[why] = (copied[why] ?? 0) + 1;
                }
                // The view holds the file from here to its unmap, so closing the
                // mapping and the file handle first leaves it a file to be
                // written back to.
                const node = mapping.node ? holdFile(mapping) : null;
                const metrics = host.metrics;
                const put = guestPut(guest, address);
                /** @param {number} filled @param {any} [owner] Parked caller of a file read. */
                const deliver = (filled, owner)=>{
                    /** @type {any} */
                    const view = { mapping, offset, length: wanted, writable, node,
                        letGo: sourced ? letGo : undefined };
                    try
                    {
                        if (!mapping.node && mapping.contents)
                        {
                            const bytes = mapping.contents().subarray(offset, offset + wanted);
                            put(bytes, 0);
                            filled = bytes.length;
                        }
                        // A reused address may still hold the previous mapping's bytes.
                        if (filled < wanted)
                        {
                            if (host.zero)
                            {
                                host.zero(address + filled, wanted - filled);
                            }
                            else
                            {
                                guest.fill(address + filled, 0, wanted - filled);
                            }
                        }
                        // A section a service of the run owns (the Steam client's)
                        // is watched by it while the view stands.
                        view.unwatch = mapping.watch?.({
                            read: (/** @type {number} */ at, /** @type {number} */ count)=>
                                guest.snapshot(address + at, count),
                            write: (/** @type {number} */ at, /** @type {Uint8Array} */ data)=>
                                guest.setBytes(address + at, data),
                            event: (/** @type {number} */ held)=>object(held, 'event'),
                            every: (/** @type {number} */ ms, /** @type {() => void} */ tick)=>
                                host.every?.(ms, tick) ?? (()=>{}),
                            pointerSize: host.pointerSize ?? 4,
                        }) ?? null;
                        // An image's view is mapped PAGE_EXECUTE_WRITECOPY whatever
                        // was asked, each section with its own protection within it.
                        const image = mapping.image && offset === 0;
                        const protect = image ? PAGE_EXECUTE_WRITECOPY : protection;
                        const sections = image ? imageSections(mapping.image.image) : undefined;
                        /** @type {import('./heap.js').ViewRegion} */
                        const region = { base: address, length: wanted, writable, protect,
                            anonymous: !mapping.node, pages: new Map(),
                            ...sections ? { sections } : {} };
                        region.copies = watchCopies(address, wanted,
                            sections ? sections.some(each=>copyOnWrite(each.protect))
                                : copyOnWrite(protect));
                        if (!mapping.node && host.sharedViews)
                        {
                            const { process, shared, share, take } = host.sharedViews;
                            const external = mapping.contents || mapping.watch;
                            const window = { process, address, offset, length: wanted,
                                foldRuns: guest.foldRuns, write: guest.setBytes, region,
                                zero: (/** @type {number} */ at, /** @type {number} */ n)=>
                                    guest.fill(at, 0, n),
                                share: external ? undefined : share,
                                take: external ? undefined : take, external: !!external,
                                cow: copyOnWrite(protect) };
                            shared.attach(mapping, mapping.size, window);
                            view.shared = window;
                            region.prepareCopy = (from, to)=>shared.prepareCopy(window, from, to);
                        }
                        if (sourced)
                        {
                            // A page given copy-on-write later is written, so kept.
                            region.prepareCopy = (from, to)=>host.own(from, to) !== false;
                        }
                        if (mapping.node && !mapping.image)
                        {
                            view.file = { node, offset, address, guest, whenHere,
                                region, process: host.sharedViews?.process ?? 0,
                                length: Math.min(wanted, mapping.size - offset),
                                writes: writable ? host.watchWrites?.(address, wanted) ?? null
                                    : undefined,
                                release: ()=>host.files.close(node), letGo: view.letGo,
                                lost: (/** @type {string} */ detail)=>
                                    host.divergence?.('MapViewOfFile', detail, 'loss') };
                            fileViews.attach(view.file);
                            // Written with no call from here on: no window of the file holds.
                            writable && host.fileRows?.viewed(node);
                        }
                        view.region = region;
                        host.viewRegions?.add(region);
                        views.set(address, view);
                    }
                    catch (e){
                        try
                        {
                            view.unwatch?.();
                        }
                        finally
                        {
                            if (node)
                            {
                                host.files.close(node);
                            }
                            host.release(address);
                            view.letGo?.();
                        }
                        if (!roomDenied(e))
                        {
                            throw e;
                        }
                        host.divergence?.('MapViewOfFile', 'No room for the view', 'loss');
                        if (metrics)
                        {
                            metrics.failed++;
                        }
                        if (owner !== undefined && host.setLastErrorFor)
                        {
                            host.setLastErrorFor(owner, ERROR_NOT_ENOUGH_MEMORY);
                            return 0;
                        }
                        return fail(ERROR_NOT_ENOUGH_MEMORY);
                    }
                    if (metrics)
                    {
                        metrics.views++;
                    }
                    return address;
                };

                if (!mapping.node)
                {
                    return deliver(0);
                }
                if (sourced)
                {
                    return deliver(wanted);
                }
                const count = Math.max(0, Math.min(wanted, mapping.size - offset));
                let reading;
                try
                {
                    // Into the view where the bytes lie: a range the run's
                    // cache keeps is copied once, from the cache.
                    reading = mapping.image
                        ? settle(mapping.image.ranges(node, address - offset),
                            (/** @type {Ranges} */ fill)=>{
                                writeRecords(guest, address, count, (chunk, at)=>
                                    fill(offset + at, chunk));
                                return count;
                            })
                        : host.files.readInto(node, offset, wanted, put);
                }
                catch (e){
                    host.files.close(node);
                    host.release(address);
                    throw e;
                }
                if (typeof (/** @type {any} */ (reading))?.then !== 'function')
                {
                    return deliver(/** @type {number} */ (reading));
                }
                // The bytes are not here yet. The caller is parked until they
                // are, the way a read parks it: a program that maps an archive
                // it has just opened is not told it has run out of memory
                // because the archive had not finished arriving.
                const owner = host.currentThread?.() ?? null;
                if (metrics)
                {
                    metrics.waited++;
                }
                const arriving = /** @type {Promise<number>} */ (reading);
                return andThen(arriving, n=>deliver(n, owner), reason=>{
                    const why = /** @type {any} */ (reason)?.message ?? String(reason);
                    host.divergence?.('MapViewOfFile',
                        `${wanted} bytes at ${offset} of the file did not arrive: ${why}`, 'loss');
                    host.files.close(node);
                    host.release(address);
                    host.setLastErrorFor?.(owner, ERROR_IO_DEVICE);
                    if (metrics)
                    {
                        metrics.failed++;
                    }
                    return 0;
                });
            },
        },

        /**
         * MapViewOfFile with the address the view is to start at: on an
         * allocation granule, else ERROR_MAPPED_ALIGNMENT, and refused with
         * ERROR_INVALID_ADDRESS when any of the range is taken. A null address
         * is anywhere.
         */
        MapViewOfFileEx: {
            wholeSizes: true,
            sig: 'LPVOID MapViewOfFileEx(HANDLE, DWORD dwDesiredAccess, DWORD dwFileOffsetHigh, '
                + 'DWORD dwFileOffsetLow, SIZE_T dwNumberOfBytesToMap, LPVOID lpBaseAddress)',
            /** @param {number[]} args */
            handler: args=>table.MapViewOfFile.handler(args),
        },

        /**
         * MapViewOfFile by a page protection, in place of a placeholder of exactly the view's
         * size where MEM_REPLACE_PLACEHOLDER asks. A list of parameters is refused and said: a
         * view goes on any granule here. NULL is this process.
         */
        MapViewOfFile3: {
            wholeSizes: true,
            sig: 'PVOID MapViewOfFile3(HANDLE FileMapping, HANDLE Process, PVOID BaseAddress, '
                + 'ULONG64 Offset, SIZE_T ViewSize, ULONG AllocationType, ULONG PageProtection, '
                + 'MEM_EXTENDED_PARAMETER *ExtendedParameters, ULONG ParameterCount)',
            /** @param {number[]} args */
            handler: ([handle, process, base, low, high, size, type, protect, , count])=>{
                const access = accessFor(protect);
                const target = process === 0 ? { here: true } : processNamed(process);
                if (typeof target === 'number')
                {
                    return fail(toDosError(target));
                }
                if (!('here' in target))
                {
                    host.divergence?.('MapViewOfFile3',
                        'a view maps into this process only, not a child\'s');
                    return fail(ERROR_NOT_SUPPORTED);
                }
                if (count !== 0)
                {
                    host.divergence?.('MapViewOfFile3', 'extended parameters are not taken');
                }
                if (access === 0 || count !== 0
                    || (type & ~(MEM_RESERVE | MEM_REPLACE_PLACEHOLDER)) !== 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const view = [handle, access, high, low, size, wholeAddress(base)];
                return (type & MEM_REPLACE_PLACEHOLDER) === 0 ? table.MapViewOfFile.handler(view)
                    : mapReplacing(view);
            },
        },

        /**
         * UnmapViewOfFile, the placeholder the view replaced left in its place where
         * MEM_PRESERVE_PLACEHOLDER asks. MEM_UNMAP_WITH_TRANSIENT_BOOST has nothing to boost.
         */
        UnmapViewOfFile2: {
            sig: 'BOOL UnmapViewOfFile2(HANDLE Process, PVOID BaseAddress, ULONG UnmapFlags)',
            /** @param {number[]} args */
            handler: ([process, base, flags])=>{
                const at = wholeAddress(base);
                const keeps = (flags & MEM_PRESERVE_PLACEHOLDER) !== 0;
                const target = processNamed(process);
                if (typeof target === 'number')
                {
                    return fail(toDosError(target));
                }
                if (!('here' in target))
                {
                    host.divergence?.('UnmapViewOfFile2', 'a child\'s view is not unmapped here');
                    return fail(ERROR_NOT_SUPPORTED);
                }
                if ((flags & ~(MEM_UNMAP_WITH_TRANSIENT_BOOST | MEM_PRESERVE_PLACEHOLDER)) !== 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                if (!views.has(at) || keeps && !replacing.has(at))
                {
                    return fail(ERROR_INVALID_ADDRESS);
                }
                return keeps ? unmapRestoring(at) : table.UnmapViewOfFile.handler([at]);
            },
        },

        UnmapViewOfFile: {
            sig: 'BOOL UnmapViewOfFile(LPCVOID lpBaseAddress)',
            /** @param {number[]} args */
            handler: ([address])=>{
                const owner = host.currentThread?.() ?? null;
                let waited = false;
                const answer = settle(unmap(wholeAddress(address)), status=>{
                    if (status === STATUS.SUCCESS)
                    {
                        return 1;
                    }
                    const code = status === STATUS.NOT_MAPPED_VIEW ? ERROR_INVALID_ADDRESS
                        : toDosError(status);
                    return waited ? (host.setLastErrorFor?.(owner, code), 0) : fail(code);
                });
                waited = true;
                return /** @type {any} */ (answer);
            },
        },

        /**
         * What UnmapViewOfFile writes back, written back now and the view left
         * in place: from the address to as many bytes on, or to the view's end
         * for none. An address in no view is refused (ERROR_INVALID_PARAMETER,
         * as Wine's kernelbase answers it); a view of no file, or one that
         * cannot be written through, has nothing to write and succeeds.
         */
        FlushViewOfFile: {
            wholeSizes: true,
            sig: 'BOOL FlushViewOfFile(LPCVOID lpBaseAddress, SIZE_T dwNumberOfBytesToFlush)',
            /** @param {number[]} args */
            handler: ([address, given])=>{
                const at = wholeAddress(address);
                const count = sizeOf(given);
                for (const [base, view] of views)
                {
                    if (at < base || at >= base + view.length)
                    {
                        continue;
                    }
                    const end = count === 0 ? base + view.length
                        : Math.min(base + view.length, at + count);
                    return written(view, at, end, (done, tell)=>{
                        if (!done)
                        {
                            tell(ERROR_DISK_FULL);
                        }
                        return done ? 1 : 0;
                    });
                }
                return fail(ERROR_INVALID_PARAMETER);
            },
        },
    };
    return table;
}
