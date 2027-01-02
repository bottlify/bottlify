/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { streamDecoder, utf8, utf8Range } from '../../../system/text.js';
import { bufferPort } from '../../../system/port.js';

/**
 * PE32 and PE32+ parsing: headers, sections, imports, base relocations.
 *
 * Headers are read from a file. Directory readers also accept the image
 * laid out by image.js, reading its fields through the current mapping.
 */

const DOS_MAGIC = 0x5a4d; // "MZ"
const PE_SIGNATURE = 0x00004550; // "PE\0\0"
const MACHINE_I386 = 0x014c;
const MACHINE_AMD64 = 0x8664;
const PE32_MAGIC = 0x010b;
const PE32_PLUS_MAGIC = 0x020b;
/** The COFF characteristic that says an image's relocations were taken out. */
const IMAGE_FILE_RELOCS_STRIPPED = 0x0001;

/** Data directory indices we care about. */
export const DIR_EXPORT = 0;
export const DIR_IMPORT = 1;
export const DIR_EXCEPTION = 3;
export const DIR_BASERELOC = 5;

/** Section characteristics. */
/** The COFF characteristic that marks an image as a library rather than a program. */
const IMAGE_FILE_DLL = 0x2000;
/** The image handles addresses past 2 GiB: given them on a 64-bit Windows. */
const IMAGE_FILE_LARGE_ADDRESS_AWARE = 0x0020;

const SECTION_MEM_EXECUTE = 0x20000000;
/** The page an image is mapped in units of. */
const PAGE_SIZE = 0x1000;
const SECTION_MEM_READ = 0x40000000;
const SECTION_MEM_WRITE = 0x80000000;

/**
 * @typedef {Object} PeSection
 * @property {string} name
 * @property {number} virtualAddress  RVA the section is mapped at.
 * @property {number} virtualSize     Size once mapped; the tail beyond rawSize is zero-filled.
 * @property {number} rawOffset       File offset of its bytes.
 * @property {number} rawSize
 * @property {boolean} readable
 * @property {boolean} writable
 * @property {boolean} executable
 * @property {number} characteristics  The header's IMAGE_SCN_* bits.
 */

/**
 * @typedef {Object} PeImage
 * @property {32 | 64} bits            PE32 (i386) or PE32+ (x86-64).
 * @property {number} peOffset         Where the PE signature is (e_lfanew).
 * @property {number} imageBase        Preferred load address.
 * @property {number} entryPointRva
 * @property {number} timeDateStamp    The linker's build timestamp, from the COFF header.
 * @property {number} sizeOfImage      SizeOfImage rounded up to the page: the span mapped.
 * @property {number} sectionAlignment
 * @property {number} fileAlignment
 * @property {number} optionalHeaderSize  SizeOfOptionalHeader: the fields past it are the
 *                                     file's bytes, read as Windows reads them, but the data
 *                                     directories only count as far as it reaches.
 * @property {number} sizeOfHeaders
 * @property {number} subsystem
 * @property {number} stackReserve     How much stack the program was linked to expect.
 * @property {number} stackCommit
 * @property {boolean} relocatable     Whether it may be placed away from its base: it carries
 *                                     relocations, needs none (x86-64), or holds no address.
 * @property {boolean} [relocsStripped]  IMAGE_FILE_RELOCS_STRIPPED: it may never be moved. An
 *                                     image without relocations and without this flag is
 *                                     moved, nothing fixed up, when its base is taken, as
 *                                     Windows' loader moves one (`placeLibrary`).
 * @property {boolean} [dynamicBase]   Linked for ASLR (DYNAMIC_BASE).
 * @property {boolean} library         A DLL, as against a program: only a DLL's imports
 *                                     are resolved and its entry point run when one is
 *                                     loaded by LoadLibrary.
 * @property {boolean} largeAddressAware  Linked /LARGEADDRESSAWARE: on 64-bit Windows a
 *                                     32-bit process of it is given addresses up to 4 GiB.
 * @property {PeSection[]} sections
 * @property {{ address: number, size: number }[]} directories
 */

/** The signature of a 16-bit "new executable" header, 'NE'. */
const NE_SIGNATURE = 0x454e;
/** NE's target operating system byte, in its header. */
const NE_EXETYPE = 0x36;

/**
 * What kind of file an MZ file's headers say it is, before it is read as a PE:
 * 'not-mz' for none at all, 'unreadable' for a new header that is not in the
 * file or carries no signature it knows, 'ne' (with its target system) for a
 * 16-bit one, 'pe' for a PE image - with `bits` from its optional header's
 * magic, null when the magic is neither, and its Subsystem (null past the
 * file's end). What a section refuses an image with follows from it
 * (kernel32/mapping.js).
 *
 * @param {Uint8Array | FileBytes} bytes
 * @returns {{ kind: 'not-mz' | 'unreadable' } | { kind: 'ne', system: number }
 *     | { kind: 'pe', bits: 32 | 64 | null, machine: number, subsystem: number | null }}
 */
export function imageKind(bytes){
    const dos = viewAt(bytes, 0, 0x40);
    if (dos.byteLength < 2 || dos.getUint16(0, true) !== DOS_MAGIC)
    {
        return { kind: 'not-mz' };
    }
    const at = dos.byteLength >= 0x40 ? dos.getUint32(0x3c, true) : -1;
    if (at < 0 || at + 4 > bytes.length)
    {
        return { kind: 'unreadable' };
    }
    const view = viewAt(bytes, at, 24 + 70);
    if (view.byteLength >= 2 && view.getUint16(0, true) === NE_SIGNATURE)
    {
        return { kind: 'ne', system: NE_EXETYPE < view.byteLength ? view.getUint8(NE_EXETYPE) : 0 };
    }
    if (view.byteLength < 26 || view.getUint32(0, true) !== PE_SIGNATURE)
    {
        return { kind: 'unreadable' };
    }
    const magic = view.getUint16(24, true);
    // The optional header's Subsystem, at one offset in both widths.
    const subsystem = view.byteLength >= 24 + 70 ? view.getUint16(24 + 68, true) : null;
    return { kind: 'pe', machine: view.getUint16(4, true),
        bits: magic === PE32_MAGIC ? 32 : magic === PE32_PLUS_MAGIC ? 64 : null, subsystem };
}

/**
 * A header field where it lies in a supplied image or a bounded file read.
 * @param {Uint8Array | FileBytes} file @param {number} offset @param {number} length
 */
export function viewAt(file, offset, length){
    if (file instanceof Uint8Array)
    {
        const at = Math.min(file.length, offset);
        return new DataView(file.buffer, file.byteOffset + at, Math.min(file.length - at, length));
    }
    const bytes = file.at(offset, length);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Parses the headers of a PE image: a 32-bit one, or with `wide` a 64-bit
 * (PE32+, x86-64) one too. Without it a 64-bit image is refused as before, so
 * nothing that loads into a 32-bit process takes one.
 *
 * `bits` is the machine of the process the image is for, and only that one is
 * taken: an image of the other is refused with `code` 'BAD_EXE_FORMAT', which
 * is what LoadLibrary answers for it on Windows (ERROR_BAD_EXE_FORMAT). Every
 * image mapped into a process is parsed this way; `wide` is for reading one
 * that is not mapped (its resources, its version, its imports).
 *
 * @param {Uint8Array | FileBytes} bytes
 * @param {{ wide?: boolean, bits?: 32 | 64 }} [options]
 * @returns {PeImage}
 */
export function parsePe(bytes, { wide = false, bits: processBits } = {}){
    const image = parseHeaders(bytes, wide || processBits !== undefined,
        wide && processBits === undefined);
    if (processBits !== undefined && image.bits !== processBits)
    {
        throw Object.assign(new Error(`${image.bits === 64 ? 'an x86-64' : 'an i386'} image`
            + ` does not load into a ${processBits}-bit process`), { code: 'BAD_EXE_FORMAT' });
    }
    return image;
}

/**
 * A file read by offset where it lies: `at` answers `length` bytes from `offset`, fewer
 * past its end; `length` is its size. Bytes of the host's own are one (`fileBytes`); a
 * file of the volume read in place another, with no host array the size of the file.
 * `readInto` fills a caller's range, zeros past its end; `withTable` lends a reader for
 * one synchronous scan of a table, its bytes good until the next read.
 * @typedef {{ length: number, at: (offset: number, length: number) => Uint8Array,
 *     readInto?: (offset: number, into: Uint8Array) => void,
 *     withTable?: <T>(read: (table: FileBytes) => T) => T }} FileBytes
 */

/**
 * A file as `FileBytes`, bytes of the host's own read where they are.
 *
 * @param {Uint8Array | FileBytes} file @returns {FileBytes}
 */
export const fileBytes = file=>(file instanceof Uint8Array ? { length: file.length,
    at: (offset, length)=>file.subarray(offset, offset + length) } : file);

/**
 * A program's file while it is loaded, let go of by `end` wherever it is held. The options it
 * comes in are copied on the way to a process, and JavaScriptCore keeps what an async function
 * held over an `await` for as long as anything made in it: clearing one copy frees nothing there.
 */
export class LentFile {
    /** @param {Uint8Array} bytes */
    constructor(bytes){
        /** The file itself, null once it was let go of. @type {Uint8Array | null} */
        this.bytes = bytes;
        this.length = bytes.length;
        // Functions of its own, as a `FileBytes` has them: a reader takes them off the file.
        /** @param {number} offset @param {number} length */
        this.at = (offset, length)=>{
            if (this.bytes === null)
            {
                throw new Error('the program\'s file was let go of: its image lies in memory');
            }
            return this.bytes.subarray(offset, offset + length);
        };
        this.end = ()=>{
            this.bytes = null;
        };
    }
}

/**
 * Options with their program's own bytes lent (`LentFile`); a file read in place stays as it is.
 *
 * @template {{ executable?: any }} T
 * @param {T} options @returns {T}
 */
export const lendingFile = options=>(options.executable instanceof Uint8Array
    ? { ...options, executable: new LentFile(options.executable) } : options);

/** Budget for prefetch retries and contiguous header readers. */
export const HEADERS_MOST = 0x10000;

/**
 * Read the DOS record and seek directly to the PE signature. A file reader
 * may reuse the same storage on every call, so consume the fixed fields
 * before fetching any additional directories or sections.
 *
 * @param {Uint8Array | FileBytes} file @param {boolean} wide
 * @param {boolean} [reading]  an image only read may say another machine than its header's form
 * @returns {PeImage}
 */
function parseHeaders(file, wide, reading = false){
    const dos = viewAt(file, 0, 0x40);
    if (dos.byteLength < 0x40 || dos.getUint16(0, true) !== DOS_MAGIC)
    {
        throw new Error('not a PE image: missing MZ signature');
    }
    const peOffset = dos.getUint32(0x3c, true);
    if (peOffset + 0xf8 > file.length)
    {
        throw new Error('not a PE image: missing PE signature');
    }
    const view = viewAt(file, peOffset, Math.min(PeTables.prefix, file.length - peOffset));
    const tables = new PeTables(view, peOffset, wide, reading);
    while (tables.length)
    {
        const { offset, length } = tables;
        const bytes = file instanceof Uint8Array ? file.subarray(offset, offset + length)
            : file.at(offset, length);
        tables.take(bytes);
    }
    return tables.finish();
}

/**
 * A synchronous file and an asynchronous volume share the same PE table walk.
 * Keep only parsed fields between reads. No borrowed view survives a callback.
 */
export class PeTables {
    /** PE signature, COFF header and the usual PE32+ optional header. */
    static prefix = 0x108;

    /**
     * @param {DataView} view  at the PE signature
     * @param {number} peOffset @param {boolean} wide
     * @param {boolean} [reading]  `parseHeaders`'s
     */
    constructor(view, peOffset, wide, reading = false){
        if (view.byteLength < 0xf8 || view.getUint32(0, true) !== PE_SIGNATURE)
        {
            throw new Error('not a PE image: missing PE signature');
        }

        const coff = 4;
        const machine = view.getUint16(coff, true);
        if (machine !== MACHINE_I386 && !(wide && machine === MACHINE_AMD64))
        {
            throw Object.assign(new Error(`unsupported machine 0x${machine.toString(16)}: only i386`
                + `${wide ? ' and x86-64 are' : ' is'} supported`), { code: 'BAD_EXE_FORMAT' });
        }
        const sectionCount = view.getUint16(coff + 2, true);
        const optionalSize = view.getUint16(coff + 16, true);

        const optional = coff + 20;
        const magic = view.getUint16(optional, true);
        const bits = (reading ? magic === PE32_PLUS_MAGIC : machine === MACHINE_AMD64) ? 64 : 32;
        if (magic !== (bits === 64 ? PE32_PLUS_MAGIC : PE32_MAGIC))
        {
            throw new Error(`unsupported image: a ${bits === 64 ? 'x86-64 one must be PE32+'
                : 'i386 one must be PE32'}`);
        }
        // PE32+ drops BaseOfData and widens ImageBase and the four stack and heap
        // sizes to eight bytes, which moves everything from the stack reserve on.
        /** @param {number} at a field PE32 has four bytes wide and PE32+ eight */
        const wideField = at=>(bits === 64 ? Number(view.getBigUint64(at, true))
            : view.getUint32(at, true));
        const tail = bits === 64 ? 16 : 0;

        // The directories end with the optional header the file says it has: one
        // cut short (SizeOfOptionalHeader below the full size) has no directory past
        // its end, whatever NumberOfRvaAndSizes and the bytes after it hold.
        const directoryCount = Math.max(0, Math.min(view.getUint32(optional + 92 + tail, true),
            Math.floor((optionalSize - 96 - tail) / 8)));
        const characteristics = view.getUint16(coff + 18, true);
        /** @type {PeImage} */
        const image = {
            bits,
            peOffset,
            imageBase: bits === 64 ? wideField(optional + 24) : view.getUint32(optional + 28, true),
            entryPointRva: view.getUint32(optional + 16, true),
            // Fourth COFF field, right after the two the machine check already
            // read: machine (2 bytes), section count (2), then this.
            timeDateStamp: view.getUint32(coff + 4, true),
            // Whole pages: the span the image occupies, which is what every reader
            // of it places, reserves and reads - one whose SizeOfImage ends inside
            // a page still holds that page, as Windows maps it.
            sizeOfImage: Math.ceil(view.getUint32(optional + 56, true) / PAGE_SIZE) * PAGE_SIZE,
            sectionAlignment: view.getUint32(optional + 32, true),
            fileAlignment: view.getUint32(optional + 36, true),
            optionalHeaderSize: optionalSize,
            sizeOfHeaders: view.getUint32(optional + 60, true),
            subsystem: view.getUint16(optional + 68, true),
            // What the linker reserved for the first thread. Not advice: a program
            // built against a megabyte will use a megabyte, and giving it less
            // fails as a read below the mapped stack rather than as a stack
            // overflow, somewhere unrelated to the code that asked for the space.
            stackReserve: wideField(optional + 72),
            stackCommit: wideField(optional + 72 + (bits === 64 ? 8 : 4)),
            relocatable: false,
            relocsStripped: (characteristics & IMAGE_FILE_RELOCS_STRIPPED) !== 0,
            library: (characteristics & IMAGE_FILE_DLL) !== 0,
            largeAddressAware: (characteristics & IMAGE_FILE_LARGE_ADDRESS_AWARE) !== 0,
            // IMAGE_DLLCHARACTERISTICS_DYNAMIC_BASE: linked to be placed anywhere (ASLR), which
            // Windows does with a program as with a library.
            dynamicBase: (view.getUint16(optional + 70, true) & 0x40) !== 0,
            sections: [],
            directories: [],
        };
        this.image = image;
        this.characteristics = characteristics;
        this.directoryCount = directoryCount;
        this.sectionCount = sectionCount;
        this.offset = peOffset + optional + 96 + tail;
        this.length = 0;
        const first = this.offset - peOffset;
        const count = Math.min(directoryCount, Math.floor((view.byteLength - first) / 8));
        this.directories(view, first, count);
        this.advance();
    }

    /** @param {DataView} view @param {number} start @param {number} count */
    directories(view, start, count){
        for (let i = 0; i < count; i++, start += 8)
        {
            this.image.directories.push({ address: view.getUint32(start, true),
                size: view.getUint32(start + 4, true) });
        }
        this.offset += count * 8;
    }

    advance(){
        const { directories, sections, peOffset, optionalHeaderSize } = this.image;
        if (directories.length < this.directoryCount)
        {
            this.length = Math.min(PAGE_SIZE, (this.directoryCount - directories.length) * 8);
            return;
        }
        this.offset = peOffset + 24 + optionalHeaderSize + sections.length * 40;
        const remaining = this.sectionCount - sections.length;
        this.length = Math.min(remaining, Math.floor(PAGE_SIZE / 40)) * 40;
    }

    /** @param {Uint8Array} bytes */
    take(bytes){
        if (bytes.length !== this.length)
        {
            throw new RangeError('short PE table');
        }
        const part = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (this.image.directories.length < this.directoryCount)
        {
            this.directories(part, 0, bytes.length / 8);
        }
        else
        {
            for (let at = 0; at < bytes.length; at += 40)
            {
                const flags = part.getUint32(at + 36, true);
                this.image.sections.push({
                    name: utf8.decode(bytes.subarray(at, at + 8)).replace(/\0+$/, ''),
                    virtualSize: part.getUint32(at + 8, true),
                    virtualAddress: part.getUint32(at + 12, true),
                    rawSize: part.getUint32(at + 16, true),
                    rawOffset: part.getUint32(at + 20, true),
                    readable: (flags & SECTION_MEM_READ) !== 0,
                    writable: (flags & SECTION_MEM_WRITE) !== 0,
                    executable: (flags & SECTION_MEM_EXECUTE) !== 0,
                    characteristics: flags,
                });
            }
        }
        this.advance();
    }

    finish(){
        if (this.length)
        {
            throw new RangeError('incomplete PE tables');
        }
        const { image, characteristics } = this;
        const reloc = image.directories[DIR_BASERELOC];
        // x86-64 code can use RIP-relative addressing without any fixups.
        image.relocatable = (reloc !== undefined && reloc.size > 0)
            || (image.bits === 64 && !image.relocsStripped)
            || holdsNoAddress(characteristics, image.entryPointRva, image.sections,
                image.directories);
        return image;
    }
}

/** The directories that hold virtual addresses rather than RVAs, or code's: import, TLS, load
 * config, the import address table, delay import. */
const ADDRESS_DIRECTORIES = [1, 9, 10, 12, 13];

/**
 * Whether a library holds no absolute address at all: no code (no entry point, no section that
 * executes) and none of the directories that store addresses - a library of resources, which a
 * program reaches by RVA. With nothing to fix up it runs at any base, so it is movable though it
 * carries no relocation directory: placed at its preferred base, a resource library linked for
 * 0x10000000 grew every process that loaded one - the .NET Framework 4 setup's
 * SetupResources.dll, five pages - from 256 MiB of memory to 512, the memory being as large as
 * the highest address it holds.
 *
 * @param {number} characteristics @param {number} entryPointRva
 * @param {{ executable: boolean }[]} sections
 * @param {{ address: number, size: number }[]} directories
 */
function holdsNoAddress(characteristics, entryPointRva, sections, directories){
    return (characteristics & IMAGE_FILE_DLL) !== 0 && entryPointRva === 0
        && !sections.some(section=>section.executable)
        && ADDRESS_DIRECTORIES.every(index=>!directories[index] || directories[index].size === 0);
}

/**
 * @typedef {Object} ImportEntry
 * @property {string | null} name  Null when imported by ordinal.
 * @property {number | null} ordinal
 * @property {number} iatRva       Where the resolved address must be written.
 */

/**
 * @typedef {Object} ImportedDll
 * @property {string} dll
 * @property {ImportEntry[]} entries
 */

/**
 * Start with the byte limit (Infinity when a terminator is required). A
 * string is a completed name. Only a split name needs a streaming decoder.
 * No borrowed view survives a call.
 *
 * @typedef {string | number | { text: string, decoder: ReturnType<typeof streamDecoder> }} NamePart
 */

/**
 * @param {NamePart} state @param {number} offset @param {Uint8Array} bytes
 * @param {number} [from] @param {number} [count]
 * @returns {NamePart}
 */
function namePart(state, offset, bytes, from = 0, count = bytes.length - from){
    if (typeof state === 'string')
    {
        return state;
    }
    // A run can span the shared RAM. Scan only this fragment.
    const past = from + count;
    let end = from;
    while (end < past && bytes[end] !== 0)
    {
        end++;
    }
    if (typeof state === 'number' && (end < past || count === state))
    {
        return utf8Range(bytes, from, end - from);
    }
    const part = typeof state === 'number' ? { text: '', decoder: streamDecoder() } : state;
    part.text += part.decoder.decode(bytes.subarray(from, end));
    return end < past ? part.text + part.decoder.end() : part;
}

/**
 * A directory name can end on the next page, even in the middle of a
 * multi-byte character. Borrow each fragment only for the decoder call.
 *
 * @param {import('../../../system/port.js').Port} guest @param {number} address
 * @param {number} length @param {boolean} terminated
 */
function guestName(guest, address, length, terminated){
    /** @type {NamePart} */
    let part = terminated ? Infinity : length;
    for (let offset = 0, step = 64; offset < length; step *= 4)
    {
        const at = address + offset;
        const span = Math.min(step, length - offset, PAGE_SIZE - at % PAGE_SIZE);
        part = guest.foldRuns(at, span, namePart, part);
        if (typeof part === 'string')
        {
            return part;
        }
        offset += span;
    }
    return terminated ? null : typeof part === 'number' ? '' : part.text + part.decoder.end();
}

/**
 * Directory fields in a mapped image. Never truncate a 64-bit load address
 * to the width of an RVA. The name limit excludes any neighbouring mapping.
 *
 * @param {import('../../../system/port.js').Port} guest
 * @param {PeImage} image @param {number} base
 */
export function guestDirectory(guest, image, base){
    const size = image.sizeOfImage;
    /** @param {number} rva @param {number} length */
    const fits = (rva, length)=>rva >= 0 && rva + length <= size;
    /** @param {number} rva @param {number} [width] */
    const field = (rva, width = 4)=>{
        if (!fits(rva, width))
        {
            return 0;
        }
        return width === 2 ? guest.u16(base + rva) : guest.u32(base + rva);
    };
    /** @param {number} rva @param {number} [limit] */
    const name = (rva, limit = NAME_MOST)=>rva < 0 || rva >= size ? ''
        : guestName(guest, base + rva, Math.min(size - rva, limit), false) ?? '';
    return { fits, field, name };
}

/**
 * Reads the import directory.
 *
 * The lookup table (ILT) describes what is imported; the address table (IAT) is
 * where the loader writes the resolved addresses. They start out identical, so
 * an image whose ILT is absent - some linkers omit it - is read through its IAT
 * instead, before anything has overwritten it.
 *
 * @param {Uint8Array | FileBytes} bytes  The raw file (not the mapped image).
 * @param {PeImage} image
 * @returns {ImportedDll[]}
 */
export function readImports(bytes, image){
    return !(bytes instanceof Uint8Array) && bytes.withTable
        ? bytes.withTable(table=>scanImports(table, image)) : scanImports(bytes, image);
}

/**
 * @param {Uint8Array | FileBytes} bytes @param {PeImage} image
 * @returns {ImportedDll[]}
 */
function scanImports(bytes, image){
    const file = fileBytes(bytes);
    return parseImports(image, rva=>rvaToFileOffset(image, rva), at=>u32At(bytes, at),
        at=>nameAt(file, at));
}

/**
 * Read before binding. When OriginalFirstThunk is zero the IAT itself
 * still contains the original name and ordinal references.
 * @param {import('../../../system/port.js').Port} guest
 * @param {PeImage} image @param {number} base
 */
export function readGuestImports(guest, image, base){
    const { field, name } = guestDirectory(guest, image, base);
    return parseImports(image, rva=>rva, field, name);
}

/**
 * @param {PeImage} image @param {(rva: number) => number} offset
 * @param {(at: number) => number} u32 @param {(at: number) => string} name
 * @returns {ImportedDll[]}
 */
function parseImports(image, offset, u32, name){
    const directory = image.directories[DIR_IMPORT];
    if (!directory || directory.size === 0)
    {
        return [];
    }

    // A thunk is a pointer: eight bytes in PE32+, its ordinal flag the top bit.
    const width = image.bits === 64 ? 8 : 4;
    /** @param {number} at @returns {{ zero: boolean, ordinal: boolean, low: number }} */
    const thunkAt = at=>{
        const low = u32(at);
        const high = width === 8 ? u32(at + 4) : 0;
        return width === 8
            ? { zero: low === 0 && high === 0, ordinal: (high & 0x80000000) !== 0, low }
            : { zero: low === 0, ordinal: (low & 0x80000000) !== 0, low };
    };
    /** @type {ImportedDll[]} */
    const result = [];
    for (let descriptor = offset(directory.address); ; descriptor += 20)
    {
        const iltRva = u32(descriptor);
        const nameRva = u32(descriptor + 12);
        const iatRva = u32(descriptor + 16);
        if (iltRva === 0 && nameRva === 0 && iatRva === 0)
        {
            break;
        }

        /** @type {ImportEntry[]} */
        const entries = [];
        const thunkRva = iltRva !== 0 ? iltRva : iatRva;
        for (let i = 0; ; i++)
        {
            const thunk = thunkAt(offset(thunkRva + i * width));
            if (thunk.zero)
            {
                break;
            }
            if (thunk.ordinal)
            {
                entries.push({ name: null, ordinal: thunk.low & 0xffff,
                    iatRva: iatRva + i * width });
            }
            else
            {
                // IMAGE_IMPORT_BY_NAME: a hint word followed by a zero-terminated name.
                entries.push({
                    name: name(offset(thunk.low & 0x7fffffff) + 2),
                    ordinal: null,
                    iatRva: iatRva + i * width,
                });
            }
        }
        result.push({ dll: name(offset(nameRva)), entries });
    }
    return result;
}

/**
 * What a library says it provides.
 *
 * @typedef {Object} ExportedName
 * @property {string | null} name    Null for an export with an ordinal only.
 * @property {number} ordinal        Absolute, with the directory's base applied.
 * @property {number} rva            Where the function is, relative to the image.
 * @property {string | null} forwards
 *           "OTHERDLL.Name" when this export is not code here at all but a
 *           redirection to another library, and null otherwise.
 */

/**
 * The longest export name read: a name is code's identifier, and one without
 * its terminator in this much is a table that is not one.
 */
const EXPORT_NAME_MOST = 4096;

/**
 * Reads an export directory through `read`, the file or the mapped image by
 * RVA: what an image provides, by name and by ordinal.
 *
 * Both are needed and neither substitutes for the other. An import descriptor
 * may name a function or give only an ordinal, and a program that resolves at
 * runtime may ask either way -- the two are separate tables here because they
 * are separate tables in the file, joined only by an index.
 *
 * A forwarder is the case that is easy to miss and expensive to miss: an export
 * whose address falls *inside the export directory itself* is not a function but
 * a string naming another library's export. Treating that string's address as
 * code puts the guest on ASCII, which is a fault a long way from its cause.
 *
 * A directory whose counts, tables or names fall outside the image is refused,
 * with the reason, and never thrown over: Windows reads an image's exports only
 * when something asks for one, from the mapping, and an executable may carry
 * its table encoded until its own code has written it out in place.
 *
 * @param {(rva: number, length: number) => Uint8Array | null} read  null outside the image
 * @param {{ address: number, size: number } | undefined} directory
 * @returns {{ name: string | null, exports: ExportedName[], refused: string | null }}
 */
export function parseExportDirectory(read, directory){
    /** @param {number} rva @returns {string | null} */
    const cString = rva=>{
        for (let length = 64; length <= EXPORT_NAME_MOST; length *= 4)
        {
            let bytes = read(rva, length);
            if (bytes === null)
            {
                // Some readers require an exact length. A complete name may
                // still fit at the end of the image, in a shorter prefix.
                let lo = 0;
                let hi = length;
                while (lo + 1 < hi)
                {
                    const mid = (lo + hi) >>> 1;
                    if (read(rva, mid) === null)
                    {
                        hi = mid;
                    }
                    else
                    {
                        lo = mid;
                    }
                }
                bytes = lo ? read(rva, lo) : null;
                if (bytes === null)
                {
                    return null;
                }
            }
            const end = bytes.indexOf(0);
            if (end >= 0)
            {
                return utf8.decode(bytes.subarray(0, end));
            }
            if (bytes.length < length)
            {
                return null;
            }
        }
        return null;
    };

    // File readers can reuse a single scratch block. Consume each scalar
    // before the next request, including while joining names to slots.
    /** @param {number} rva @param {number} width */
    const field = (rva, width)=>{
        const part = read(rva, width);
        if (!part || part.length < width)
        {
            return null;
        }
        const low = part[0] | part[1] << 8;
        return width === 2 ? low : (low | part[2] << 16 | part[3] << 24) >>> 0;
    };
    /** @param {number} rva @param {number} length */
    const fits = (rva, length)=>rva + length <= 0x100000000
        && (length === 0 || field(rva + length - 2, 2) !== null);
    return exportRecords(directory, fits, field, cString);
}

/**
 * Export tables in the current mapping. A table can span non-adjacent
 * physical frames and no borrowed window can survive the next read.
 * @param {import('../../../system/port.js').Port} guest
 * @param {PeImage} image @param {number} base
 */
export function readGuestExports(guest, image, base){
    const { fits, field } = guestDirectory(guest, image, base);
    /** @param {number} rva @param {number} width */
    const availableField = (rva, width)=>{
        try
        {
            return fits(rva, width) ? field(rva, width) : null;
        }
        catch (e){
            return unavailable(e);
        }
    };
    /** @param {number} rva */
    const cString = rva=>{
        if (!fits(rva, 1))
        {
            return null;
        }
        try
        {
            return guestName(guest, base + rva, Math.min(EXPORT_NAME_MOST,
                image.sizeOfImage - rva), true);
        }
        catch (e){
            return unavailable(e);
        }
    };
    return exportRecords(image.directories[DIR_EXPORT], fits, availableField, cString);
}

/** @param {unknown} e */
function unavailable(e){
    if (e instanceof RangeError || /** @type {{ code?: string }} */ (e)?.code === 'GUEST_ACCESS')
    {
        return null;
    }
    throw e;
}

/**
 * Validate spans before following any count, and keep each table in its
 * original storage. A missing name leaves the address usable by ordinal.
 * @param {{ address: number, size: number } | undefined} directory
 * @param {(rva: number, length: number) => boolean} fits
 * @param {(rva: number, width: number) => number | null} field
 * @param {(rva: number) => string | null} cString
 * @returns {{ name: string | null, exports: ExportedName[], refused: string | null }}
 */
function exportRecords(directory, fits, field, cString){
    if (!directory || directory.size === 0)
    {
        return { name: null, exports: [], refused: null };
    }
    /** @param {string} why */
    const refuse = why=>({ name: null, exports: [], refused: why });
    const head = directory.address;
    const outside = 'the directory lies outside the image';
    if (!fits(head, 40))
    {
        return refuse(outside);
    }
    const nameRva = field(head + 12, 4);
    const ordinalBase = field(head + 16, 4);
    const functionCount = field(head + 20, 4);
    const nameCount = field(head + 24, 4);
    const functions = field(head + 28, 4);
    const names = field(head + 32, 4);
    const ordinals = field(head + 36, 4);
    if (nameRva === null || ordinalBase === null || functionCount === null || nameCount === null
        || functions === null || names === null || ordinals === null)
    {
        return refuse(outside);
    }
    const badFunctions = `its address table (${functionCount} functions) lies outside the image`;
    if (functionCount && !fits(functions, functionCount * 4))
    {
        return refuse(badFunctions);
    }
    const end = head + directory.size;
    /** @type {ExportedName[]} */
    const exports = [];
    let used = 0;
    for (let slot = 0; slot < functionCount; slot++)
    {
        const rva = field(functions + slot * 4, 4);
        if (rva === null)
        {
            return refuse(badFunctions);
        }
        if (rva !== 0)
        {
            const forwards = rva >= head && rva < end ? cString(rva) : null;
            exports[slot] = { name: null, ordinal: ordinalBase + slot, rva, forwards };
            used++;
        }
    }
    // Join names directly to the result slots, before removing ordinal holes.
    if (used && nameCount && fits(names, nameCount * 4) && fits(ordinals, nameCount * 2))
    {
        for (let index = 0; index < nameCount; index++)
        {
            const slot = field(ordinals + index * 2, 2);
            const entry = slot === null ? null : exports[slot];
            if (entry)
            {
                const at = field(names + index * 4, 4);
                if (at !== null)
                {
                    entry.name = cString(at) ?? entry.name;
                }
            }
        }
    }
    if (used < exports.length)
    {
        let next = 0;
        for (const entry of exports)
        {
            if (entry)
            {
                exports[next++] = entry;
            }
        }
        exports.length = next;
    }
    return { name: nameRva === 0 ? null : cString(nameRva), exports, refused: null };
}

/**
 * Reads the export directory out of the raw file (`parseExportDirectory`).
 *
 * @param {Uint8Array | FileBytes} bytes  The raw file (not the mapped image).
 * @param {PeImage} image
 * @returns {{ name: string | null, exports: ExportedName[], refused: string | null }}
 */
export function readExports(bytes, image){
    return !(bytes instanceof Uint8Array) && bytes.withTable
        ? bytes.withTable(table=>scanExports(table, image)) : scanExports(bytes, image);
}

/**
 * @param {Uint8Array | FileBytes} bytes @param {PeImage} image
 * @returns {{ name: string | null, exports: ExportedName[], refused: string | null }}
 */
function scanExports(bytes, image){
    const file = fileBytes(bytes);
    return parseExportDirectory((rva, length)=>{
        let at;
        try
        {
            at = rvaToFileOffset(image, rva);
        }
        catch {
            return null;
        }
        // A read may end past the section's bytes in the file but not past the file.
        return at < file.length ? file.at(at, length) : null;
    }, image.directories[DIR_EXPORT]);
}

/**
 * Where a mapped image lies: a port and the address of its first byte. An
 * image laid out in guest memory is its port at its base; bytes of the host's
 * own (a test, a file read as an image) are a port over them at 0.
 *
 * @typedef {{ guest: import('../../../system/port.js').Port, at: number }} ImageSpace
 */

/**
 * @param {Uint8Array | { bytes?: Uint8Array, guest?: import('../../../system/port.js').Port,
 *     at?: number }} mapped
 * @returns {ImageSpace}
 */
export function spaceOf(mapped){
    if (mapped instanceof Uint8Array)
    {
        return { guest: bufferPort(mapped), at: 0 };
    }
    return mapped.guest ? { guest: mapped.guest, at: mapped.at ?? 0 }
        : { guest: bufferPort(/** @type {Uint8Array} */ (mapped.bytes)), at: 0 };
}

/**
 * Applies base relocations to an already-mapped image.
 *
 * Must run after the sections are in memory and before imports are bound: the
 * IAT addresses written by import resolution are final and must not be shifted
 * by a later relocation pass.
 *
 * @param {Uint8Array | ImageSpace} mapped  The mapped image, indexed by RVA.
 * @param {PeImage} image
 * @param {number} delta        actualBase - image.imageBase
 * @returns {number} how many fixups were applied
 */
export function applyRelocations(mapped, image, delta){
    if (delta === 0)
    {
        return 0;
    }
    const directory = image.directories[DIR_BASERELOC];
    // Movable with no directory: an x86-64 image that needs no fixup, one
    // that holds no absolute address at all (`holdsNoAddress`), or one whose
    // relocations are not marked stripped, which Windows' loader moves as it
    // lies.
    if ((!directory || directory.size === 0)
        && (image.relocatable || image.relocsStripped === false))
    {
        return 0;
    }
    if (!directory || directory.size === 0)
    {
        throw new Error(
            'image has no relocation directory and cannot be loaded away from its ImageBase');
    }

    const { guest, at: origin } = spaceOf(mapped);
    let applied = 0;
    let block = directory.address;
    const end = directory.address + directory.size;

    while (block < end)
    {
        const pageRva = guest.u32(origin + block);
        const blockSize = guest.u32(origin + block + 4);
        if (blockSize === 0)
        {
            break;
        }

        for (let at = block + 8; at < block + blockSize; at += 2)
        {
            const entry = guest.u16(origin + at);
            const type = entry >> 12;
            const offset = entry & 0x0fff;
            if (type === 0)
            {
                continue; // IMAGE_REL_BASED_ABSOLUTE: padding, skip
            }
            const target = origin + pageRva + offset;
            if (type === 3)
            {
                // IMAGE_REL_BASED_HIGHLOW: a 32-bit address.
                guest.set32(target, guest.u32(target) + delta >>> 0);
            }
            else if (type === 10)
            {
                // IMAGE_REL_BASED_DIR64: a 64-bit one.
                guest.set64(target, BigInt.asUintN(64, guest.u64(target) + BigInt(delta)));
            }
            else
            {
                throw new Error(`unsupported relocation type ${type}`);
            }
            applied++;
        }
        block += blockSize;
    }
    return applied;
}

/**
 * An image moved to `base`: its fixups applied, and the ImageBase of its
 * mapped header made `base`, as Windows leaves a moved image - code that
 * reads its own header's ImageBase (the CLR, to tell how far an image was
 * moved) finds where it is.
 *
 * @param {Uint8Array | ImageSpace} mapped  The mapped image, indexed by RVA.
 * @param {PeImage} image
 * @param {number} base
 * @param {number} [length]  The mapping's length: the array's where it is one.
 * @returns {number} how many fixups were applied
 */
export function relocateImage(mapped, image, base, length){
    length ??= mapped instanceof Uint8Array ? mapped.length : image.sizeOfImage;
    const applied = applyRelocations(mapped, image, base - image.imageBase);
    if (base !== image.imageBase && length >= 0x40)
    {
        const { guest, at } = spaceOf(mapped);
        // ImageBase: a dword at 28 into PE32's optional header, a quadword at 24
        // into PE32+'s.
        const optional = guest.u32(at + 0x3c) + 24;
        if (image.bits === 64 && optional + 32 <= length)
        {
            guest.set64(at + optional + 24, BigInt(base));
        }
        else if (image.bits !== 64 && optional + 32 <= length)
        {
            guest.set32(at + optional + 28, base >>> 0);
        }
    }
    return applied;
}

/**
 * `length` bytes at an RVA as the image maps them, read from the raw file:
 * a section's tail past its file data is zero, as the loader fills it. A
 * packer's section is mostly that tail, and a directory pointing into it
 * holds what the unpacker writes there at run time; read through the file
 * offset, it was the next section's bytes or past the end of the file.
 *
 * @param {Uint8Array | FileBytes} bytes  The raw file.
 * @param {PeImage} image @param {number} rva @param {number} length
 * @returns {Uint8Array}
 */
export function readMapped(bytes, image, rva, length){
    const file = fileBytes(bytes);
    const out = new Uint8Array(length);
    const section = image.sections.find(each=>rva >= each.virtualAddress
        && rva < each.virtualAddress + Math.max(each.virtualSize, each.rawSize));
    const at = rvaToFileOffset(image, rva);
    const end = Math.min(file.length,
        section ? section.rawOffset + section.rawSize : file.length);
    if (length && at < end)
    {
        const count = Math.min(end - at, length);
        if (file.readInto)
        {
            file.readInto(at, count === length ? out : out.subarray(0, count));
        }
        else
        {
            out.set(file.at(at, count));
        }
    }
    return out;
}

/**
 * Translates an RVA to an offset in the raw file.
 *
 * @param {PeImage} image
 * @param {number} rva
 * @returns {number}
 */
export function rvaToFileOffset(image, rva){
    for (let i = 0; i < image.sections.length; i++)
    {
        const section = image.sections[i];
        // A section occupies the larger of its two sizes: the tail past rawSize is
        // valid mapped memory (zero-filled), even though no bytes back it in the file.
        const span = Math.max(section.virtualSize, section.rawSize);
        if (rva >= section.virtualAddress && rva < section.virtualAddress + span)
        {
            return section.rawOffset + (rva - section.virtualAddress);
        }
    }
    if (rva < image.sizeOfHeaders)
    {
        return rva; // headers are mapped one-to-one
    }
    throw new Error(`RVA 0x${rva.toString(16)} is outside every section`);
}

/** The longest import name read. */
const NAME_MOST = 4096;

/**
 * The zero-terminated name at `offset`, read a piece at a time.
 *
 * @param {FileBytes} file @param {number} offset @returns {string}
 */
function nameAt(file, offset){
    for (let length = 64; ; length *= 4)
    {
        const text = file.at(offset, length);
        const end = text.indexOf(0);
        if (end >= 0 || text.length < length || length >= NAME_MOST)
        {
            return utf8.decode(text.subarray(0, end < 0 ? text.length : end));
        }
    }
}

/**
 * A truncated dword ends the table. A contiguous file already holds the
 * whole thunk array, so it needs no view per word.
 * @param {Uint8Array | FileBytes} file @param {number} offset
 */
const u32At = (file, offset)=>{
    const bytes = file instanceof Uint8Array ? file : file.at(offset, 4);
    const at = file instanceof Uint8Array ? offset : 0;
    return at + 4 > bytes.length ? 0 : (bytes[at] | bytes[at + 1] << 8
        | bytes[at + 2] << 16 | bytes[at + 3] << 24) >>> 0;
};
