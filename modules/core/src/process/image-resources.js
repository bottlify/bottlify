/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What an image holds that a process reads without running it: its resources
 * (strings, version, manifest) looked up where the image lies or in its file,
 * and the Windows its manifest says it knows (`compatibilityOf`).
 */

import { ByteRange } from '../system/byte-range.js';
import {
    DIR_RESOURCE, RT_STRING, findResource, listResources, loadString, stringInBundle,
    resourceFields, visitResources,
} from '../layers/loader/internal/resources.js';
import { bufferReaching } from '@bottlify/cellar';
import { fileBytes, parsePe, rvaToFileOffset, viewAt } from '../layers/loader/internal/pe.js';
import { wholeAddress } from '../system/address.js';
import { decoderFor } from '../system/text.js';
import { programInPlaceOf } from '../layers/win32/programs/table.js';
import { RT_MANIFEST, WHOLE_READ_BYTES, fillFileRange, walkFile } from './libraries.js';
import { supportedOsOf } from '../layers/win32/kernel32/versions.js';

/** What is read for a module's resources: of a library of ours, the image it is made as, made now
 * where the program named it. @param {any} module @param {boolean} named */
const readFor = (module, named)=>module?.resourceImage?.(named) ?? module;

/**
 * How a program reaches a module's resources by the instance it holds.
 *
 * An HINSTANCE is the base a module was mapped at, and zero means the running
 * program -- which is what a program passes when it asks for its own strings,
 * dialogs and icons, which is nearly always. All three answers are made from
 * one lookup so that they cannot disagree about which module an instance
 * names: a resource found in one module and addressed relative to another's
 * base is a pointer into the wrong image.
 *
 * A library LoadLibraryEx mapped as data is no module, and its handle is its
 * base with a low bit set: one for a view of the file as it lies on disk, two
 * for one laid out as an image. The resource calls take that handle as they
 * take a module's, and in the file's own layout a resource lies at its file
 * offset from the base rather than at its RVA -- so that is the `rva` a data
 * file's lookup answers, since every caller adds it to the base.
 *
 * A mapped module's resources are read where it lies in memory, as Windows
 * reads them: a packed image's file names its string tables at addresses
 * that hold them only once its own code has unpacked them there. A module
 * keeps no copy of its file for them (`viewMemory`); one handed its file
 * (`file`) has its directory read from that.
 *
 * @param {() => any} main       The running program's module, once loaded.
 * @param {{ get: (base: number) => any, values: () => Iterable<any> }} byBase
 *     Every mapped module by its base.
 * @param {Map<number, any>} [dataFiles]  Libraries mapped as data, by handle.
 * @param {(address: number, length: number) =>
 *     import('../layers/loader/internal/resources.js').ResourceRange} [viewMemory]
 *     A synchronous walk through the live module, possibly across frames.
 */
export function resourceLookup(main, byBase, dataFiles = new Map(), viewMemory){
    /** @param {number} instance */
    const moduleOf = instance=>{
        if (instance === 0)
        {
            return main();
        }
        return (instance & 3) !== 0
            ? dataFiles.get(wholeAddress(instance)) ?? null
            : readFor(byBase.get(wholeAddress(instance)), true) ?? null;
    };
    /** The handle is the address of the live data entry. A null
     * instance or another loaded image need not own that entry.
     * @param {any} module @param {number} handle */
    const contains = (module, handle)=>module?.image && module.loaded !== false
        && handle >= module.base && handle < module.base + (module.flat
        ? module.fileSize ?? module.file?.length : module.image.sizeOfImage);
    /** @param {number} instance @param {number} handle */
    const ownerOf = (instance, handle)=>{
        const hint = moduleOf(instance);
        if (instance && !hint)
        {
            return null;
        }
        if (contains(hint, handle))
        {
            return hint;
        }
        const program = main();
        if (contains(program, handle))
        {
            return program;
        }
        for (const loaded of byBase.values())
        {
            const module = readFor(loaded, false);
            if (contains(module, handle))
            {
                return module;
            }
        }
        for (const module of dataFiles.values())
        {
            if (contains(module, handle))
            {
                return module;
            }
        }
        return null;
    };
    const empty = new Uint8Array(0);
    /**
     * Where a module's resource directory is read: its file when it kept
     * one, else its memory -- the file's own layout for a data file mapped
     * flat (`fileSize`), the image's for any other -- or nowhere.
     *
     * @param {any} module @param {boolean} [live]
     * @returns {import('../layers/loader/internal/resources.js').ResourceFile
     *     | import('../layers/loader/internal/resources.js').MappedImage | null}
     */
    const sourceOf = (module, live = false)=>{
        if (module?.file && !(live && viewMemory))
        {
            return module.file;
        }
        if (!module?.image || !viewMemory)
        {
            return null;
        }
        const length = module.flat ? module.fileSize ?? module.file?.length
            : module.image.sizeOfImage;
        const file = {
            length,
            /** @param {number} offset @param {number} count */
            at(offset, count){
                if (offset >= length)
                {
                    return empty;
                }
                try
                {
                    return viewMemory(module.base + offset, Math.min(count, length - offset));
                }
                catch {
                    // The module or a page of it is no longer mapped.
                    return empty;
                }
            },
        };
        return module.flat ? file : { mapped: file };
    };
    return {
        /**
         * A resource handle is the address of the data entry in this
         * mapping. No per-lookup object needs to outlive the call.
         * @param {number} instance @param {number | string} type
         * @param {number | string} name @param {number | null} [language]
         */
        resourceHandle(instance, type, name, language = null){
            const module = moduleOf(instance);
            const source = sourceOf(module, true);
            if (!source || !module.image)
            {
                return 0;
            }
            const entry = findResource(source, module.image, type, name, language);
            if (!entry)
            {
                return 0;
            }
            const rva = module.image.directories[DIR_RESOURCE].address;
            const start = module.flat ? rvaToFileOffset(module.image, rva) : rva;
            return module.base + start + entry.entryOffset;
        },

        /**
         * Read just one DWORD while the image is still mapped. The
         * directory is contiguous even in a flat data file. The data
         * entry's payload address is an RVA in both layouts.
         * @param {number} instance @param {number} handle @param {boolean} size
         * @returns {number | null}
         */
        resourceValue(instance, handle, size){
            const module = ownerOf(instance, handle);
            const directory = module?.image?.directories[DIR_RESOURCE];
            if (!directory || !handle)
            {
                return null;
            }
            try
            {
                const { image, base, flat } = module;
                const start = flat ? rvaToFileOffset(image, directory.address) : directory.address;
                const limit = flat ? module.fileSize ?? module.file?.length : image.sizeOfImage;
                const offset = handle - base - start;
                if (offset < 0 || offset + 16 > Math.min(directory.size, limit - start))
                {
                    return null;
                }
                const field = size ? 4 : 0;
                const value = viewMemory
                    ? resourceFields(viewMemory(handle + field, 4)).getUint32(0, true)
                    : viewAt(module.file, rvaToFileOffset(image, directory.address)
                        + offset + field, 4).getUint32(0, true);
                if (size)
                {
                    return value;
                }
                const at = flat ? rvaToFileOffset(image, value) : value;
                return at < limit ? base + at : null;
            }
            catch {
                // A missing page, a short field or an unmapped file RVA.
                return null;
            }
        },

        /** @param {number} instance @param {number} id */
        loadString: (instance, id)=>{
            const module = moduleOf(instance);
            const source = sourceOf(module);
            if (!module?.file || module.flat || !viewMemory)
            {
                return source ? loadString(source, module.image, id) : null;
            }
            const found = findResource(module.file, module.image, RT_STRING,
                ((id >>> 0) >> 4) + 1);
            return found
                ? stringInBundle(viewMemory(module.base + found.rva, found.size), id & 15)
                : null;
        },
        /**
         * Whether a module carries a resource, and where: what a cursor or
         * icon loaded out of the program's own image is checked against
         * before a handle to it is handed out.
         *
         * @param {number} instance @param {number} type @param {number | string} name
         * @param {number | null} [language]  Absent means the first language there is.
         */
        findResource: (instance, type, name, language = null)=>{
            const module = moduleOf(instance);
            const source = sourceOf(module);
            const found = source
                ? findResource(source, module.image, type, name, language)
                : null;
            if (!found || !module.flat)
            {
                return found;
            }
            try
            {
                return { ...found, rva: rvaToFileOffset(module.image, found.rva) };
            }
            catch {
                // Data outside every section: a file that describes a
                // resource it does not hold.
                return null;
            }
        },
        /** @param {number} instance @param {Parameters<typeof visitResources>[2]} each */
        visitResources(instance, each){
            const module = moduleOf(instance);
            const source = sourceOf(module, true);
            if (source)
            {
                visitResources(source, module.image, each);
            }
        },
        /**
         * Everything a module carries, for the enumerations: a program picks
         * its string table by language this way.
         *
         * @param {number} instance
         */
        listResources: instance=>{
            const module = moduleOf(instance);
            const source = sourceOf(module);
            return source ? listResources(source, module.image) : [];
        },
        /**
         * Where a module is mapped: the address a resource's RVA is relative
         * to. An instance that names no module is zero, and a caller adding
         * an RVA to that gets an address nothing is mapped at rather than one
         * inside the wrong module.
         *
         * @param {number} instance
         */
        moduleBase: instance=>moduleOf(instance)?.base ?? 0,
    };
}

/** @typedef {Uint8Array & { users?: number }} LibraryPage */
/** @typedef {import('../system/byte-range.js').ByteRun} ImageRun */
const IMAGE_PAGE = 0x1000;
const zeroPage = new Uint8Array(IMAGE_PAGE);

/**
 * Write into newly allocated storage. Unmapped and cleared pages are
 * already zero there. A complete page needs no temporary view.
 * @param {Uint8Array} out @param {number} at @param {Uint8Array} page
 * @param {number} start @param {number} count
 */
function putPage(out, at, page, start, count){
    if (page !== zeroPage)
    {
        out.set(start === 0 && count === page.length ? page
            : page.subarray(start, start + count), at);
    }
}

/**
 * Capture a page in one pass so a concurrent write cannot change a prefix
 * we already compared. A cleared page needs no private storage.
 *
 * @param {Uint8Array} page @param {number} count @param {LibraryPage} old
 * @param {ImageRun} run @returns {LibraryPage}
 */
function capturePage(page, count, old, run){
    let changed = false;
    let nonzero = false;
    for (let i = 0; i < count; i++)
    {
        const value = page[i] ?? 0;
        changed ||= old[i] !== value;
        if (changed && (nonzero || value))
        {
            const at = run.place(count, { name: 'image' });
            try
            {
                const own = new Uint8Array(bufferReaching(run.memory, at + count), at, count);
                if (nonzero)
                {
                    putPage(own, 0, old, 0, i);
                }
                else
                {
                    own.fill(0, 0, i);
                }
                own[i] = value;
                for (let j = i + 1; j < count; j++)
                {
                    own[j] = page[j] ?? 0;
                }
                return own;
            }
            catch (e){
                run.give(at);
                throw e;
            }
        }
        nonzero ||= value !== 0;
    }
    return nonzero ? old : zeroPage;
}

/**
 * Inspect a live synthetic image synchronously. A normal open still captures
 * a stable generation. Split at the same boundaries and zero missing pages.
 *
 * @param {{ window: (address: number, length: number) => Uint8Array }} memory
 * @param {{ base: number, size: number }} module
 * @returns {(offset: number, length: number,
 *     put: (bytes: Uint8Array, at: number) => void) => number}
 */
export function borrowImage(memory, module){
    return (offset, length, put)=>{
        const count = Math.max(0, Math.min(length, module.size - offset));
        for (let done = 0; done < count;)
        {
            const pos = offset + done;
            const take = Math.min(IMAGE_PAGE - pos % IMAGE_PAGE, count - done);
            let bytes;
            try
            {
                bytes = memory.window(module.base + pos, take);
            }
            catch (e){
                if (/** @type {{ code?: unknown }} */ (e)?.code !== 'GUEST_ACCESS')
                {
                    throw e;
                }
                bytes = zeroPage.subarray(0, take);
            }
            if (bytes.length)
            {
                put(bytes, done);
            }
            if (bytes.length < take)
            {
                put(zeroPage.subarray(0, take - bytes.length), done + bytes.length);
            }
            done += take;
        }
        return count;
    };
}

/** A file generation. Unchanged opens share the immutable page table too. */
export class LibraryImage {
    /**
     * @param {{ window: (address: number, length: number) => Uint8Array }} memory
     * @param {{ base: number, size: number }} module
     * @param {ImageRun} run @param {LibraryImage} [previous]
     */
    constructor(memory, module, run, previous){
        this.length = module.size;
        this.run = run;
        const prior = previous?.run === run && previous.length === module.size
            ? previous.pages : null;
        const length = Math.ceil(module.size / IMAGE_PAGE);
        /** @type {LibraryPage[]} */
        this.pages = prior ?? new Array(length);
        this.held = 0;
        for (let index = 0; index < length; index++)
        {
            const at = index * IMAGE_PAGE;
            const count = Math.min(IMAGE_PAGE, module.size - at);
            const old = prior?.[index] ?? zeroPage;
            let page = /** @type {LibraryPage} */ (zeroPage);
            try
            {
                page = capturePage(memory.window(module.base + at, count), count, old, run);
            }
            catch (e){
                if (/** @type {{ code?: unknown }} */ (e)?.code !== 'GUEST_ACCESS')
                {
                    this.dispose();
                    throw e;
                }
            }
            if (page !== zeroPage)
            {
                page.users = (page.users ?? 0) + 1;
            }
            this.held++;
            if (prior && this.pages === prior)
            {
                if (page === old)
                {
                    continue;
                }
                // Copy only references, and only up to the first change.
                this.pages = new Array(length);
                for (let i = 0; i < index; i++)
                {
                    this.pages[i] = prior[i];
                }
            }
            this.pages[index] = page;
        }
    }

    dispose(){
        while (this.held > 0)
        {
            const page = this.pages[--this.held];
            if (page.users && --page.users === 0)
            {
                this.run.give(page.byteOffset);
            }
        }
        this.length = 0;
    }

    /**
     * @param {number} offset @param {number} length
     * @param {(bytes: Uint8Array, at: number) => void} put
     */
    readInto(offset, length, put){
        const count = Math.max(0, Math.min(length, this.length - offset));
        for (let done = 0; done < count;)
        {
            const pos = offset + done;
            const start = pos % IMAGE_PAGE;
            const take = Math.min(IMAGE_PAGE - start, count - done);
            put(this.pages[Math.floor(pos / IMAGE_PAGE)].subarray(start, start + take), done);
            done += take;
        }
        return count;
    }

    /** @param {number} start @param {number} end */
    slice(start, end){
        const bytes = new Uint8Array(Math.max(0, Math.min(this.length, end) - start));
        for (let done = 0; done < bytes.length;)
        {
            const pos = start + done;
            const offset = pos % IMAGE_PAGE;
            const take = Math.min(IMAGE_PAGE - offset, bytes.length - done);
            putPage(bytes, done, this.pages[Math.floor(pos / IMAGE_PAGE)], offset, take);
            done += take;
        }
        return bytes;
    }
}

/**
 * The version resource of a file on the volume, or null: for a file that is
 * not there, is not an image or carries none. A file of a bundle whose bytes
 * have not arrived answers with a promise: the blocks the read missed are
 * fetched and the walk made again, as ReadFile waits for its own, so the guest
 * call is parked until they are here. Without `blocks` such a file is null.
 *
 * Only the headers, the resource directory and the block itself are read: an
 * installer asks after every file it puts down, a gigabyte archive among them.
 *
 * @param {any} filesystem
 * @param {string} path
 * @param {{ fetch: (blocks: any) => Promise<unknown> } | null} [blocks]
 * @param {number} [tries]  Retries left when no new range was reached.
 * @param {number} [reached]  Furthest read completed on earlier walks.
 * @returns {Uint8Array | null | Promise<Uint8Array | null>}
 */
export function versionResourceOf(filesystem, path, blocks = null, tries = 4, reached = 0){
    let done = 0;
    const RT_VERSION = 16;
    let handle;
    try
    {
        handle = filesystem.open(path, { create: false });
    }
    catch {
        return null;
    }
    try
    {
        const size = filesystem.size(handle);
        /** @param {number} offset @param {number} length */
        const readAt = (offset, length)=>{
            filesystem.seek(handle, offset);
            const bytes = filesystem.read(handle, Math.max(0, Math.min(length, size - offset)));
            done++;
            return bytes;
        };
        const file = { length: size, at: readAt };
        const image = parsePe(file, { wide: true });
        const found = findResource(file, image, RT_VERSION, 1);
        if (!found)
        {
            return null;
        }
        const block = readAt(rvaToFileOffset(image, found.rva), found.size);
        return block.length === found.size ? block : null;
    }
    catch (e){
        const miss = /** @type {any} */ (e);
        if (miss?.code === 'BLOCK_MISS' && blocks && tries > 0)
        {
            const left = done > reached ? tries : tries - 1;
            return blocks.fetch(miss.blocks).then(()=>versionResourceOf(filesystem, path,
                blocks, left, Math.max(done, reached)), ()=>null);
        }
        return null;
    }
    finally
    {
        filesystem.close(handle);
    }
}

/**
 * What a program's own image says about the Windows it was written for: the
 * supportedOS elements of its manifest (RT_MANIFEST 1, the one CreateProcess
 * reads) and the operating system version its PE header names. Windows 10
 * answers the program's version calls from these.
 *
 * @param {Uint8Array | import('../layers/loader/internal/pe.js').FileBytes} executable
 * @returns {import('../layers/win32/kernel32/versions.js').ProgramCompatibility}
 */
export function compatibilityOf(executable){
    const image = parsePe(executable, { wide: true });
    // MajorOperatingSystemVersion and its minor follow the signature, COFF
    // header and forty bytes of the optional header.
    const version = viewAt(executable, image.peOffset + 24 + 40, 4);
    const imageVersion = { major: version.getUint16(0, true), minor: version.getUint16(2, true) };
    const found = findResource(executable, image, RT_MANIFEST, 1);
    if (!found)
    {
        return { supportedOS: [], imageVersion };
    }
    const at = rvaToFileOffset(image, found.rva);
    const bytes = fileBytes(executable).at(at, found.size);
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : 'utf-8';
    return { supportedOS: supportedOsOf(decoderFor(encoding).decode(bytes)), imageVersion };
}

/**
 * A mutable file can disappear or be replaced while its child starts.
 * Read it once into the run that owns the startup, and return the range as
 * soon as the loader finishes. Standalone readers without a run return bytes.
 */
export class CapturedProgram extends ByteRange {
    /** @param {number} count */
    finish(count){
        this.used = count;
        const file = this.result();
        const replacement = count === this.bytes.length && programInPlaceOf(file);
        if (replacement)
        {
            this.dispose();
            return replacement;
        }
        return this.run ? this : file;
    }
}

/**
 * The handle opened before a cache miss is still the program asked for.
 * A retried piece writes at the same offset, directly in the same range.
 * @param {any} filesystem @param {any} blocks @param {any} handle
 * @param {import('../system/byte-range.js').ByteRun} [run]
 */
export async function readCapturedProgram(filesystem, blocks, handle, run){
    const capture = new CapturedProgram(run);
    try
    {
        // Claim the destination before a read holds a volume page. Making
        // room can itself require eviction from the same memory.
        capture.reserve(filesystem.size(handle));
        const count = await walkFile(filesystem, blocks, { handle }, WHOLE_READ_BYTES,
            (piece, at)=>capture.bytes.set(piece, at));
        return capture.finish(count ?? 0);
    }
    catch (e){
        capture.dispose();
        throw e;
    }
}

/**
 * Capture a mutable image at CreateProcess, before a delete-on-close
 * file can disappear. A bundled image can start by location. If a block
 * is missing, the caller waits for it when the child starts.
 *
 * @param {any} filesystem @param {string} path
 * @param {boolean} [byPlace] the child can use a stable bundle location in this turn
 * @param {import('../system/byte-range.js').ByteRun} [run]
 * @returns {Uint8Array | CapturedProgram | null}
 */
export function readImageNow(filesystem, path, byPlace = false, run = undefined){
    let handle;
    try
    {
        handle = filesystem.open(path, { create: false });
    }
    catch {
        return null;
    }
    /** @type {CapturedProgram | undefined} */
    let capture;
    try
    {
        if (byPlace && filesystem.placeOf?.(path, false))
        {
            return null;
        }
        capture = new CapturedProgram(run);
        capture.reserve(filesystem.size(handle));
        return capture.finish(fillFileRange(filesystem, handle, capture.bytes));
    }
    catch {
        capture?.dispose();
        return null;
    }
    finally
    {
        filesystem.close(handle);
    }
}
