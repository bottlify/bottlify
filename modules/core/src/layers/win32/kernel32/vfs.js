/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The volume, in the vocabulary the file surface speaks.
 *
 * Two layers describe a filesystem differently, and both are right for where
 * they sit. The filesystem layer answers in named failures and hands out handle
 * objects that carry their own position, because that is what a filesystem is.
 * The Win32 surface wants something that never throws, tells apart "missing" and
 * "the directory above is missing", and reads at an offset it names itself,
 * because that is what CreateFile and ReadFile are.
 *
 * Translating between those two is the whole job of this file, and it lives on
 * the win32 side because the vocabulary being translated *into* is the guest's.
 * A failure becomes a return value here; which error number the guest is then
 * told is still the surface's decision, not ours.
 */

import { writeRange } from '../../../system/port.js';
import { ByteRange, ROOM_TRIES, roomDenied } from '../../../system/byte-range.js';
import { foldName } from '../../../system/text.js';
import { putAt } from '../../../system/put.js';

/**
 * The volume as it is here: a block not here yet is thrown (`whenHere`).
 *
 * @typedef {{ readInto: (node: any, offset: number, length: number,
 *         put: (bytes: Uint8Array, at: number) => void) => number,
 *     write: (node: any, offset: number, bytes: Uint8Array) => number,
 *     makeRoom: (node: any) => boolean, sayFull: (node: any) => void }} FilesHere
 */

/**
 * The views of files over a volume's tree (`file-views.js`), told of each read and
 * write by a handle.
 *
 * @type {WeakMap<object, {
 *     settle: (node: any, offset: number, length: number) => Promise<void> | null,
 *     writable: (node: any) => boolean,
 *     wrote: (node: any, offset: number, end: number) => void }>}
 */
export const viewsOver = new WeakMap();
/** @param {any} node */
const viewsOf = node=>(node?.tree ? viewsOver.get(node.tree) ?? null : null);

/**
 * Where a read's bytes go in guest memory: an address, or what names one for a part.
 *
 * @typedef {number | { address: (at: number, length: number) => number | null,
 *     copy: (bytes: Uint8Array, at: number) => void }} GuestTarget
 */

/**
 * A file read into guest memory, aimed again at each read. It may borrow one guest range at a
 * time, never across a wait.
 *
 * @param {import('../common/guest.js').Guest} guest
 */
export function guestTarget(guest){
    /** @type {GuestTarget} */
    let target = 0;
    /** @type {ReturnType<NonNullable<typeof guest.writable>>} */
    let loan = null;
    /** @type {import('../../filesystem/internal/memory-store.js').Put} */
    const put = (bytes, at)=>{
        if (typeof target !== 'number')
        {
            target.copy(bytes, at);
        }
        else if (bytes.length)
        {
            to.inGuest = true;
            guest.setBytes(target + at, bytes);
            to.inGuest = false;
        }
    };
    put.part = (bytes, from, length, at)=>{
        if (typeof target !== 'number')
        {
            target.copy(bytes.subarray(from, from + length), at);
        }
        else if (length > 0)
        {
            to.inGuest = true;
            guest.setBytes(target + at, bytes, from, length);
            to.inGuest = false;
        }
    };
    put.into = (at, length)=>{
        to.inGuest = true;
        const start = typeof target === 'number' ? target + at : target.address(at, length);
        loan = start === null ? null : guest.writable?.(start, length) ?? null;
        to.inGuest = false;
        return loan?.bytes ?? null;
    };
    put.adopted = (at, length)=>{
        const taken = loan;
        loan = null;
        to.inGuest = true;
        taken?.close(length > 0);
        to.inGuest = false;
    };
    const to = {
        put,
        /** Whether what was thrown came of the write into the guest, not of the device. */
        inGuest: false,
        /** @param {GuestTarget} next */
        aim(next){
            target = next;
            loan = null;
            to.inGuest = false;
        },
    };
    return to;
}

/**
 * `guestTarget` for one read.
 *
 * @param {import('../common/guest.js').Guest} guest @param {GuestTarget} target
 * @returns {import('../../filesystem/internal/memory-store.js').Put}
 */
export function guestPut(guest, target){
    const to = guestTarget(guest);
    to.aim(target);
    return to.put;
}

/**
 * @typedef {Object} VfsErrorNames
 * @property {string} NOT_FOUND
 * @property {string} PATH_NOT_FOUND
 */

/**
 * The FILE_NOTIFY_CHANGE_ kinds a change to a name is: its name (a file's or
 * a directory's), its attributes, its size and its last write.
 */
/**
 * The most of one read fetched at once: a small share of the smallest place
 * blocks are kept (64 MiB in the heap), with room for the window a miss
 * brings in around it.
 */
export const FETCHED_PIECE_BYTES = 8 << 20;

/** How many times a read or write fetches blocks it fetched before and misses again before it fails (`fetchedAgain`). */
export const MISS_FETCHES = 4;

export const ERROR_DISK_FULL = 112;

/** @param {unknown} error */
export const diskFull = error=>/** @type {{code?: string}} */ (error)?.code === 'DISK_FULL';

/** A device that failed: here, blocks of a bundle that could not be fetched. */
export const ERROR_IO_DEVICE = 1117;

/**
 * A file's length set, as every call that sets one answers it: 0, ERROR_DISK_FULL, or a promise
 * of either while the blocks a copy up needs are fetched. One that fails is a loss, which `lost`
 * says, and ERROR_IO_DEVICE.
 *
 * @param {() => unknown} set @param {(why: string) => void} lost
 * @returns {number | Promise<number>}
 */
export const lengthSet = (set, lost)=>{
    try
    {
        const done = /** @type {any} */ (set());
        return typeof done?.then !== 'function' ? 0
            : done.then(()=>0, (/** @type {any} */ e)=>{
                if (diskFull(e))
                {
                    return ERROR_DISK_FULL;
                }
                lost(String(e?.message ?? e));
                return ERROR_IO_DEVICE;
            });
    }
    catch (e){
        if (diskFull(e))
        {
            return ERROR_DISK_FULL;
        }
        throw e;
    }
};

/**
 * Whether a write refused `asked` times in a row for a full disk is to be made again, room made
 * for it; else the disk is full, and that is said. For whoever writes the program's bytes from
 * where they lie, with them let go of: the room is made of the program's own pages, and others may
 * have it first.
 *
 * @param {{ makeRoom?: (node: any) => boolean, sayFull?: (node: any) => void }} files
 * @param {any} node @param {number} asked
 */
export function roomAgain(files, node, asked){
    if (asked <= ROOM_TRIES && files.makeRoom?.(node) === true)
    {
        return true;
    }
    files.sayFull?.(node);
    return false;
}

/**
 * A synchronous volume write keeps its short count. Refusal by the page
 * file commits no bytes. Other failures belong to the caller, including a
 * bundle miss which may still be retried.
 * @typedef {{write: (node: any, at: number, bytes: Uint8Array) => number}} Writer
 * @param {Writer} files @param {any} node @param {number} at @param {Uint8Array} bytes
 */
export function writeAt(files, node, at, bytes){
    try
    {
        return files.write(node, at, bytes);
    }
    catch (e){
        if (!diskFull(e))
        {
            throw e;
        }
        return 0;
    }
}

/**
 * Write an entire output and give back the open node on every outcome.
 * @param {Writer & {close: (node: any) => void}} files
 * @param {any} node @param {Uint8Array} bytes @param {number} [at]
 */
export function writeAndClose(files, node, bytes, at = 0){
    try
    {
        return writeAt(files, node, at, bytes) === bytes.length;
    }
    finally
    {
        files.close(node);
    }
}

/**
 * Keep the original through a refused growth. A short write is distinct
 * from a refusal: a caller owning the name must discard a partial result,
 * and a caller owning a handle needs the exact count.
 * @param {Writer & {truncate: (node: any, size: number) => void}} files
 * @param {any} node @param {Uint8Array} bytes @param {number} previous
 */
export function replaceContents(files, node, bytes, previous){
    const written = writeAt(files, node, 0, bytes);
    const complete = written === bytes.length
        && (written >= previous || truncateTo(files, node, written));
    return { written, complete };
}

/** @param {{truncate: (node: any, size: number) => void}} files
 * @param {any} node @param {number} size */
export function truncateTo(files, node, size){
    try
    {
        files.truncate(node, size);
        return true;
    }
    catch (e){
        if (!diskFull(e))
        {
            throw e;
        }
        return false;
    }
}
const CHANGE_FILE_NAME = 0x001;
const CHANGE_DIR_NAME = 0x002;
const CHANGE_ATTRIBUTES = 0x004;
const CHANGE_SIZE = 0x008;
const CHANGE_LAST_WRITE = 0x010;

/**
 * The FILE_ACTION_ a change to one name is, as ReadDirectoryChangesW reports
 * it. A rename is its old name and its new one; seen from a watch that holds
 * only one of the two, it is a name removed or a name added.
 */
const FILE_ACTION_ADDED = 1;
const FILE_ACTION_REMOVED = 2;
const FILE_ACTION_MODIFIED = 3;
const FILE_ACTION_RENAMED_OLD_NAME = 4;
const FILE_ACTION_RENAMED_NEW_NAME = 5;

/**
 * One change as a watch is told it: what happened, and to which name, from
 * the watched directory down, as the volume spells it.
 *
 * @typedef {{ action: number, name: string }} ChangeRecord
 */

/**
 * `then` on a value that may be a promise: a read that had its blocks
 * answers at once, one that fetches answers later.
 *
 * @template T, U
 * @param {T | Promise<T>} value @param {(arrived: T) => U} then
 * @returns {U | Promise<U>}
 */
const settled = (value, then)=>(typeof (/** @type {any} */ (value))?.then === 'function'
    ? /** @type {Promise<T>} */ (value).then(then)
    : then(/** @type {T} */ (value)));

/**
 * `readInto` for a volume that keeps nothing of its own: its `read`, the
 * bytes handed on whole.
 *
 * @param {(node: any, offset: number, length: number) => Uint8Array | Promise<Uint8Array>} read
 * @returns {(node: any, offset: number, length: number,
 *     put: (bytes: Uint8Array, at: number) => void) => number | Promise<number>}
 */
export const readIntoBy = read=>(node, offset, length, put)=>
    settled(read(node, offset, length), bytes=>{
        put(bytes, 0);
        return bytes.length;
    });

/**
 * The program's heap and memory, where a file Windows reads into the process
 * to parse or keep is put.
 *
 * @typedef {{ heap: { allocate: (bytes: number) => number, free: (address: number) => void },
 *     guest: Pick<import('../common/guest.js').Guest, 'contiguous' | 'setBytes' | 'run'>
 * }} ProgramMemory
 */

/** @typedef {{ bytes: Uint8Array, dispose: () => void }} FileRange */

/**
 * One owned contiguous placement for a codec that requires a byte array.
 * A standalone port without a run can borrow a direct, live heap allocation.
 * Never join disjoint guest pages into another image.
 * @param {ProgramMemory} memory @param {number} size @returns {FileRange | null}
 */
export function fileRange({ guest, heap }, size){
    if (guest.run)
    {
        const range = new ByteRange(guest.run);
        try
        {
            range.reserve(size);
            return range;
        }
        catch (e){
            range.dispose();
            if (roomDenied(e))
            {
                return null;
            }
            throw e;
        }
    }
    const at = heap.allocate(Math.max(size, 1));
    if (!at)
    {
        return null;
    }
    let bytes;
    try
    {
        bytes = guest.contiguous(at, size);
        return bytes && { bytes, dispose: ()=>heap.free(at) };
    }
    finally
    {
        if (!bytes)
        {
            heap.free(at);
        }
    }
}

/**
 * @typedef {{ readInto: (node: any, offset: number, length: number,
 *     put: (bytes: Uint8Array, at: number) => void) => number | Promise<number> }} ReadsInto
 */

/** The answer of a read into the heap that found no room: the API fails as Windows' does. */
export const NO_ROOM = Symbol('no room in the program heap');

/**
 * `use`'s answer, which it gives at once: the bytes it is handed are the
 * volume's or a heap block's only while it runs, and nothing can hold a
 * volume's piece past that, so an answer that waits is refused.
 *
 * @template T
 * @param {(bytes: Uint8Array) => T} use @param {Uint8Array} bytes
 * @returns {T}
 */
const usedAtOnce = (use, bytes)=>{
    const value = use(bytes);
    if (typeof (/** @type {any} */ (value))?.then === 'function')
    {
        throw new Error('withBytes: the use answered later, past the bytes it was handed;'
            + ' a reader that waits reads its ranges with readInOrder');
    }
    return value;
};

/**
 * Each byte of a range handed to `take` once and in order, where the volume
 * holds it: what a reader that streams a file (a digest) needs, though a
 * read that missed blocks hands its first pieces again once they are here.
 * The count the range had, or a promise of it.
 *
 * @param {ReadsInto} files @param {any} node @param {number} offset @param {number} length
 * @param {(bytes: Uint8Array) => void} take
 * @returns {number | Promise<number>}
 */
export function readInOrder(files, node, offset, length, take){
    let done = 0;
    return files.readInto(node, offset, length, (bytes, at)=>{
        const end = at + bytes.length;
        if (end <= done)
        {
            return;
        }
        if (at > done)
        {
            throw new Error(`readInOrder: ${at} handed before ${done}`);
        }
        take(done === at ? bytes : bytes.subarray(done - at));
        done = end;
    });
}

/**
 * A range of a volume's file handed whole to `use`, for a reader that parses
 * it at once and keeps nothing of it, as Windows parses a file it reads into
 * the process: where the volume holds it in one piece (a file of a mebibyte
 * or less), in place; else read directly into one Cellar placement, freed
 * once `use` is done. The bytes are valid only while `use` runs, and `use`
 * answers at once (`usedAtOnce`). Its answer, a promise of it where blocks
 * had to be fetched, or NO_ROOM.
 *
 * @template T
 * @param {ReadsInto} files @param {ProgramMemory} memory
 * @param {any} node @param {number} offset @param {number} length
 * @param {(bytes: Uint8Array) => T} use
 * @returns {T | typeof NO_ROOM | Promise<T | typeof NO_ROOM>}
 */
export function withBytes(files, memory, node, offset, length, use){
    /** @type {{ value: T } | null} */
    let used = null;
    /** Undefined until a piece arrives, null if denied. @type {FileRange | null | undefined} */
    let block;
    /** @param {Uint8Array} bytes @param {number} at */
    const put = (bytes, at)=>{
        if (at === 0 && bytes.length === length && block === undefined)
        {
            used = { value: usedAtOnce(use, bytes) };
            return;
        }
        if (block === undefined)
        {
            block = fileRange(memory, length);
        }
        if (block)
        {
            writeRange(block.bytes, at, bytes);
        }
    };
    /** @param {number} count @returns {T | typeof NO_ROOM} */
    const parsed = count=>{
        if (used)
        {
            return used.value;
        }
        if (block === null)
        {
            return NO_ROOM;
        }
        try
        {
            return usedAtOnce(use, block ? block.bytes.subarray(0, count) : new Uint8Array(0));
        }
        finally
        {
            block?.dispose();
        }
    };
    /** @param {unknown} e @returns {never} */
    const failed = e=>{
        block?.dispose();
        throw e;
    };
    let read;
    try
    {
        read = files.readInto(node, offset, length, put);
    }
    catch (e){
        failed(e);
    }
    return typeof read === 'number' ? parsed(read) : read.then(parsed, failed);
}

/**
 * The volume as a file read for parsing sees it: by name, opened, read.
 *
 * @typedef {ReadsInto & {
 *     stat: (path: string) => { exists?: boolean, isDirectory: boolean, size: number } | null,
 *     open: (path: string, mode: { read: boolean }) => any,
 *     close: (node: any) => void }} NamedFiles
 */

/**
 * The file `path` names opened for reading, or null where there is none to
 * read (none, a directory, one that would not open).
 *
 * @param {NamedFiles} files @param {string} path
 */
const openNamed = (files, path)=>{
    const entry = files.stat(path);
    const node = entry && entry.exists !== false && !entry.isDirectory
        ? files.open(path, { read: true }) : null;
    return entry && node ? { node, size: entry.size } : null;
};

/**
 * `read` on the file `path` names, closed once its answer settles; null where there
 * is no file to read. A reader that seeks by ranges (a cabinet's) reads through this.
 *
 * @template T
 * @param {NamedFiles} files @param {string} path
 * @param {(node: any, size: number) => T | Promise<T>} read
 * @returns {T | Promise<T> | null}
 */
export const readNamed = (files, path, read)=>{
    const opened = openNamed(files, path);
    if (!opened)
    {
        return null;
    }
    let answer;
    try
    {
        answer = read(opened.node, opened.size);
    }
    catch (e){
        files.close(opened.node);
        throw e;
    }
    if (!(answer instanceof Promise))
    {
        files.close(opened.node);
        return answer;
    }
    return answer.finally(()=>files.close(opened.node));
};

/**
 * `withBytes` over a file named by `path`, or its first `length` bytes; null where
 * there is no file to read (none, a directory, one that would not open).
 *
 * @template T
 * @param {NamedFiles} files @param {ProgramMemory} memory @param {string} path
 * @param {(bytes: Uint8Array) => T} use @param {number} [length]
 * @returns {T | typeof NO_ROOM | null | Promise<T | typeof NO_ROOM>}
 */
export function withFile(files, memory, path, use, length = Infinity){
    return readNamed(files, path, (node, size)=>withBytes(files, memory, node, 0,
        Math.min(length, size), use));
}

/**
 * `readInOrder` over the whole of a file named by `path`, as Windows reads a
 * file it copies, digests or decodes as it goes: no copy of the file
 * anywhere. Its size, a promise of it, or null where there is no file there
 * to read.
 *
 * @param {NamedFiles} files @param {string} path @param {(bytes: Uint8Array) => void} take
 * @returns {number | Promise<number> | null}
 */
export function streamFile(files, path, take){
    return readNamed(files, path, (node, size)=>readInOrder(files, node, 0, size, take));
}

/**
 * A file named by `path` read whole into a block of the program's heap the
 * caller then owns and frees, as Windows keeps a file an object holds for as
 * long as it lives (a colour profile, a font file): the block's address and
 * the count read, NO_ROOM, or null where there is no file there to read.
 *
 * @param {NamedFiles} files @param {ProgramMemory} memory @param {string} path
 * @returns {Promise<{ at: number, size: number } | typeof NO_ROOM | null>}
 */
export async function readIntoHeap(files, memory, path){
    const { heap, guest } = memory;
    return readNamed(files, path, async(node, size)=>{
        const at = heap.allocate(Math.max(1, size));
        if (at === 0)
        {
            return NO_ROOM;
        }
        try
        {
            return { at, size: await files.readInto(node, 0, size,
                (bytes, offset)=>guest.setBytes(at + offset, bytes)) };
        }
        catch (e){
            heap.free(at);
            throw e;
        }
    });
}

/**
 * A file named by `path` read whole into one contiguous placement and
 * handed to `use`, which may wait: the block is the file's until what `use`
 * answers settles, then freed, as a D3DX loader frees the file it read once
 * the texture is made. `use`'s answer, NO_ROOM, or null where there is no
 * file there to read.
 *
 * @template T
 * @param {NamedFiles} files @param {ProgramMemory} memory @param {string} path
 * @param {(bytes: Uint8Array) => T | Promise<T>} use
 * @returns {Promise<T | typeof NO_ROOM | null>}
 */
export async function withHeldFile(files, memory, path, use){
    const file = openNamed(files, path);
    if (!file)
    {
        return null;
    }
    const { node, size } = file;
    let block;
    try
    {
        let count;
        try
        {
            const range = fileRange(memory, size);
            if (!range)
            {
                return NO_ROOM;
            }
            block = range;
            count = await files.readInto(node, 0, size, (part, at)=>
                writeRange(range.bytes, at, part));
        }
        finally
        {
            files.close(node);
        }
        return await use(block.bytes.subarray(0, count));
    }
    finally
    {
        block?.dispose();
    }
}

/** Whether bytes lie in the run's shared memory, where they may be lent. @param {Uint8Array} bytes */
const inRun = bytes=>typeof SharedArrayBuffer !== 'undefined'
    && bytes.buffer instanceof SharedArrayBuffer;

/**
 * @param {any} fs  The filesystem layer's API.
 * @param {((blocks: any[]) => Promise<void>) | null} fetchBlocks
 *        Brings absent bundle blocks in. Absent itself when nothing is mounted
 *        from a bundle, in which case a miss is a fault rather than a wait.
 * @param {<T>(work: () => T) => T} [outside]
 *        Work done with no guest memory borrowed (the memory layer's `outsideFrames`).
 * @param {(length: number, count: number) => boolean} [runs]
 *        Its `makeRuns`, for a volume another thread keeps.
 */
export function createVolume(fs, fetchBlocks, outside = work=>work(), runs = ()=>false){
    const { ErrorCode, Disposition, SeekFrom } = fs;

    /**
     * Runs an operation that may fail, and answers with a value instead.
     *
     * Every failure this layer reports is one the guest has a code for, so
     * swallowing them here is not losing information -- it is moving where the
     * information is expressed. What is not caught is a bug in us, and that
     * should still be a thrown error rather than a file that quietly is not
     * there.
     *
     * @template T
     * @param {() => T} operation
     * @param {T} fallback
     * @returns {T}
     */
    const attempt = (operation, fallback)=>{
        try
        {
            return operation();
        }
        catch (e){
            return refusedAs(e, fallback);
        }
    };
    /** What stands for a refusal of the volume's; any other error is thrown on.
     * @template T @param {any} error @param {T} fallback */
    const refusedAs = (error, fallback)=>{
        if (!error?.code || !(error.code in ErrorCode))
        {
            throw error;
        }
        return fallback;
    };
    /** `fs.size` of an open, undefined where it refuses: as `statAt`. @param {any} node */
    const sizeAt = node=>{
        try
        {
            return fs.size(node);
        }
        catch (e){
            return refusedAs(e, undefined);
        }
    };
    /** `fs.stat`, null where it refuses: with no function made for a look at a name.
     * @param {string} path */
    const statAt = path=>{
        try
        {
            return fs.stat(path);
        }
        catch (e){
            return refusedAs(e, null);
        }
    };

    /** What the volume last said of a name, read before it is asked again. @type {any} */
    const answered = { name: '', path: '', directory: false, size: 0, modified: 0, hidden: false,
        readOnly: false, links: 1, identity: '', junction: null, reparseTag: 0, attributes: null };
    /** `statAt` in one record. @param {string} path */
    const lookAt = path=>{
        try
        {
            return fs.stat(path, answered);
        }
        catch (e){
            return refusedAs(e, null);
        }
    };
    /** `look`'s answer. */
    // cold: once a volume
    const seenEmpty = ()=>({ exists: true, isDirectory: false, size: 0, modified: 0,
        links: /** @type {number | undefined} */ (undefined),
        identity: /** @type {string | undefined} */ (undefined),
        readOnly: /** @type {boolean | undefined} */ (undefined),
        hidden: /** @type {boolean | undefined} */ (undefined),
        junction: /** @type {string | undefined} */ (undefined),
        reparseTag: /** @type {number | undefined} */ (undefined),
        attributes: /** @type {number | undefined} */ (undefined) });
    const seen = seenEmpty();

    /**
     * The operation, its refusal's code kept as `refused` on the way out.
     *
     * @template T @param {() => T} operation @returns {T}
     */
    const refusing = operation=>{
        try
        {
            return operation();
        }
        catch (e){
            refused = /** @type {any} */ (e)?.code ?? null;
            throw e;
        }
    };

    /** What the volume is asked, read as it opens: one for every open. */
    const asked = { read: false, write: false, shareRead: false, shareWrite: false,
        delete: false, shareDelete: false, disposition: '', inherited: false,
        asksWhetherThere: true };
    /**
     * The file the volume opens, or null and why as `refused`.
     *
     * @param {string} path @param {any} request @returns {any}
     */
    const opened = (path, request)=>{
        try
        {
            const file = fs.open(path, request);
            if (file === undefined)
            {
                refused = 'NOT_FOUND';
                return null;
            }
            return file;
        }
        catch (e){
            refused = /** @type {any} */ (e)?.code ?? null;
            return refusedAs(e, null);
        }
    };

    /**
     * An operation done again after its miss: the blocks the miss named
     * fetched, then the operation again, and again fetched while it misses
     * blocks it never fetched, or up to `MISS_FETCHES` fetches of blocks it
     * had. A block fetched can be gone before the
     * operation comes back for it: a cache in the heap keeps 64 MiB and
     * another thread's reads landing between the fetch and the retry push the
     * oldest blocks out, and a read that waited on another read's request
     * finds nothing when that request failed. Each fetch makes the blocks the
     * newest the cache holds, so a second rarely misses; one that misses
     * every time is a fetch that does not deliver, and the operation fails
     * saying so.
     *
     * @template T
     * @param {() => T} operation
     * @param {{ blocks: any[] }} miss
     * @param {string} what  For the failure: what was not done.
     * @returns {Promise<T>}
     */
    const fetchedAgain = async(operation, miss, what)=>{
        const fetch = /** @type {(blocks: any[]) => Promise<void>} */ (fetchBlocks);
        /** @param {any} block */
        const keyOf = block=>`${block.layer ?? 0}:${block.index}`;
        /** Every block this operation has fetched. */
        const fetched = new Set();
        // Counted only when the operation asks again for nothing but blocks
        // it had fetched: one that misses blocks it never asked for has gone
        // further - a session's file brought in stops at each piece it lacks (`tree.js`) and
        // goes on from there - and would otherwise fail at its fifth piece.
        for (let fetches = 1; ;)
        {
            for (const block of miss.blocks)
            {
                fetched.add(keyOf(block));
            }
            await fetch(miss.blocks);
            try
            {
                return operation();
            }
            catch (e){
                const again = /** @type {any} */ (e);
                if (again?.code !== 'BLOCK_MISS')
                {
                    throw again;
                }
                if (again.blocks.every((/** @type {any} */ block)=>fetched.has(keyOf(block))))
                {
                    if (fetches >= MISS_FETCHES)
                    {
                        throw new Error(`${what}: ${again.blocks.length} blocks still absent`
                            + ` after ${fetches} fetches`, { cause: e });
                    }
                    fetches++;
                }
                miss = again;
            }
        }
    };

    /**
     * @param {any} node @param {number} offset @param {number} length
     * @param {{ blocks: any[] }} miss
     * @returns {Promise<Uint8Array>}
     */
    const fetchedRead = (node, offset, length, miss)=>fetchedAgain(()=>{
        fs.seek(node, offset, SeekFrom.BEGIN);
        return fs.read(node, length);
    }, miss, `${length} bytes at ${offset} not read`);

    /**
     * readInto that missed, a piece at a time as `readInPieces` reads, each
     * piece's blocks fetched and the piece handed to `put` where the volume
     * holds it: no array of the range is made.
     *
     * @param {any} node @param {number} offset @param {number} length
     * @param {import('../../filesystem/internal/memory-store.js').Put} put
     * @returns {Promise<number>}
     */
    const readIntoInPieces = async(node, offset, length, put)=>{
        let total = 0;
        let away = 0;
        while (total < length)
        {
            const from = total;
            const wanted = Math.min(FETCHED_PIECE_BYTES, length - from);
            const piece = ()=>{
                fs.seek(node, offset + from, SeekFrom.BEGIN);
                return fs.readInto(node, wanted, putAt(put, from));
            };
            let count;
            try
            {
                count = piece();
            }
            catch (e){
                const miss = /** @type {any} */ (e);
                if (miss?.code === 'PIECE_AWAY' && away++ < ROOM_TRIES)
                {
                    // Asked again once the call that reads is over: its room may be made then.
                    await null;
                    continue;
                }
                if (miss?.code !== 'BLOCK_MISS')
                {
                    miss?.say?.();
                    throw miss;
                }
                count = await fetchedAgain(piece, miss,
                    `${wanted} bytes at ${offset + from} not read`);
            }
            total += count;
            if (count < wanted)
            {
                break;
            }
        }
        return total;
    };

    /**
     * A read too large to fetch whole, fetched and copied a piece at a time.
     *
     * The blocks a read needs must all be resident when it copies them, and
     * where they are kept in the heap (no origin store) that keeps 64 MiB: a
     * program mapping a 241 MiB archive whole fetched every block, found the
     * first ones evicted by the last and was told the map failed. A piece
     * holds a fraction of that bound, so its fetch cannot evict itself; each
     * piece is fetched as a read is (`fetchedRead`).
     *
     * @param {any} node @param {number} offset @param {number} length
     * @returns {Promise<Uint8Array>}
     */
    const readInPieces = async(node, offset, length)=>{
        /** @type {Uint8Array[]} */
        const pieces = [];
        let total = 0;
        while (total < length)
        {
            const wanted = Math.min(FETCHED_PIECE_BYTES, length - total);
            fs.seek(node, offset + total, SeekFrom.BEGIN);
            let piece;
            try
            {
                piece = fs.read(node, wanted);
            }
            catch (e){
                const miss = /** @type {any} */ (e);
                if (miss?.code !== 'BLOCK_MISS')
                {
                    throw miss;
                }
                piece = await fetchedRead(node, offset + total, wanted, miss);
            }
            pieces.push(piece);
            total += piece.length;
            if (piece.length < wanted)
            {
                break;
            }
        }
        if (pieces.length === 1)
        {
            return pieces[0];
        }
        const bytes = new Uint8Array(total);
        let at = 0;
        for (const piece of pieces)
        {
            bytes.set(piece, at);
            at += piece.length;
        }
        return bytes;
    };

    /**
     * How many holders an open file has beyond the handle that opened it.
     *
     * On Windows a file mapping holds the file it maps and a view holds its
     * mapping, so a program may close the three in any order. Here each of
     * them shares the one open node, and `close` gives back one hold rather
     * than closing it outright: the node is closed when the last holder lets
     * go, whichever that is.
     *
     * @type {WeakMap<any, number>}
     */
    const holds = new WeakMap();

    /**
     * The disposition names the two layers use for the same five behaviours.
     *
     * @param {any} mode
     */
    const dispositionOf = mode=>{
        if (mode.failIfExists)
        {
            return Disposition.CREATE_NEW;
        }
        if (mode.create && mode.truncate)
        {
            return Disposition.CREATE_ALWAYS;
        }
        if (mode.create)
        {
            return Disposition.OPEN_ALWAYS;
        }
        return mode.truncate ? Disposition.TRUNCATE_EXISTING : Disposition.OPEN_EXISTING;
    };

    /**
     * What the surface is told of a file or a folder, made of the volume's own word of it. Said
     * only where it is so: that it is on read-only media, that the media records it as hidden,
     * where a reparse point leads and its tag, how many names it has and what it is known by
     * where more than its own, and the attributes a program set, which every name of it has.
     *
     * @param {any} entry @param {any} told  the object it is told in
     */
    const tell = (entry, told)=>{
        told.isDirectory = Boolean(entry.directory);
        told.size = entry.size;
        told.modified = entry.modified ?? 0;
        if (entry.links > 1)
        {
            told.links = entry.links;
            told.identity = entry.identity;
        }
        if (entry.readOnly)
        {
            told.readOnly = true;
        }
        if (entry.hidden)
        {
            told.hidden = true;
        }
        if (entry.junction)
        {
            told.junction = entry.junction;
        }
        if (entry.reparseTag)
        {
            told.reparseTag = entry.reparseTag;
        }
        if (typeof entry.attributes === 'number')
        {
            told.attributes = entry.attributes;
        }
        return told;
    };

    /**
     * The watches FindFirstChangeNotification set, each a directory, whether
     * the names below its own children count, the FILE_NOTIFY_CHANGE_ kinds
     * it asked for, what to tell, and whether anyone still holds it.
     *
     * @type {Set<{ directory: string, subtree: boolean, filter: number,
     *     changed: (records: ChangeRecord[]) => void, alive: () => boolean }>}
     */
    const watches = new Set();

    /**
     * Why the last open, directory made or rename was refused - the
     * filesystem's code - for the surface to answer with: `refusal`.
     */
    /** @type {string | null} */
    let refused = null;

    /**
     * Where each open file is, so a write through it can be told to the
     * directory watching it. Kept only while something watches.
     *
     * @type {WeakMap<any, string>}
     */
    const openedAt = new WeakMap();

    /** @param {string} path  The volume's own spelling, no trailing separator. */
    const spelled = path=>attempt(()=>fs.resolve(path).path, path).replace(/\\+$/, '');
    /** @param {string} path  The volume's own spelling, folded, no trailing separator. */
    const canonical = path=>foldName(spelled(path));

    /**
     * A change to one name, told to every watch over the directory it is in
     * -- or over any directory above it, for a watch of the subtree -- whose
     * filter asks about it. Removing the watched directory itself is told
     * too, as Windows tells it. Nothing is worked out while nothing watches.
     *
     * One operation is one telling, whatever names it touches: a rename is
     * told once to a watch that sees both its names, as the records of
     * both. The watched directory's own removal is told with no record;
     * its rename is not told.
     *
     * @param {string | string[]} paths @param {number} kind  FILE_NOTIFY_CHANGE_ flags.
     * @param {number | number[]} actions  FILE_ACTION_ of each path.
     */
    const changed = (paths, kind, actions)=>{
        if (watches.size === 0)
        {
            return;
        }
        const given = Array.isArray(paths) ? paths : [paths];
        const names = given.map(spelled);
        const acts = Array.isArray(actions) ? actions : given.map(()=>actions);
        for (const watch of [...watches])
        {
            if (!watch.alive())
            {
                watches.delete(watch);
                continue;
            }
            if ((watch.filter & kind) === 0)
            {
                continue;
            }
            // Its removal is told; its move is not, as Windows does neither
            // more nor less.
            const self = names.some((name, index)=>foldName(name) === watch.directory
                && kind === CHANGE_DIR_NAME && acts[index] === FILE_ACTION_REMOVED);
            /** @type {ChangeRecord[]} */
            const records = [];
            names.forEach((name, index)=>{
                const folded = foldName(name);
                const parent = folded.slice(0, Math.max(folded.lastIndexOf('\\'), 0));
                if (parent === watch.directory
                    || (watch.subtree && parent.startsWith(`${watch.directory}\\`)))
                {
                    records.push({ action: acts[index],
                        name: name.slice(watch.directory.length + 1) });
                }
            });
            if (records.length === 1 && acts.length === 2)
            {
                // Half a rename: the name left the watch, or came into it.
                records[0].action = records[0].action === FILE_ACTION_RENAMED_OLD_NAME
                    ? FILE_ACTION_REMOVED : FILE_ACTION_ADDED;
            }
            if (records.length > 0 || self)
            {
                watch.changed(records);
            }
        }
    };

    /**
     * What follows a name moved: the watches are told. Its attributes are the
     * volume's, and go with it there.
     *
     * @param {string} from @param {string} to
     */
    const moved = (from, to)=>{
        if (watches.size > 0)
        {
            const kind = statAt(to)?.directory
                ? CHANGE_DIR_NAME : CHANGE_FILE_NAME;
            changed([from, to], kind,
                [FILE_ACTION_RENAMED_OLD_NAME, FILE_ACTION_RENAMED_NEW_NAME]);
        }
    };

    /** The volume with no wait: a block not here yet is thrown. */
    const here = {
        /**
         * @param {any} node @param {number} offset @param {number} length
         * @param {(bytes: Uint8Array, at: number) => void} put
         * @returns {number}
         */
        readInto(node, offset, length, put){
            fs.seek(node, offset, SeekFrom.BEGIN);
            return fs.readInto(node, length, put);
        },
    };

    return {
        /**
         * @param {string} path
         * @returns {{ exists: boolean, isDirectory: boolean, size: number,
         *             modified: number, readOnly?: boolean, hidden?: boolean,
         *             attributes?: number, links?: number, identity?: string,
         *             junction?: string, reparseTag?: number } | null}
         */
        stat(path){
            const entry = lookAt(path);
            // With the fields every entry has: one added to an object made without it is kept
            // in a store of its own.
            return entry ? tell(entry, { exists: true, isDirectory: false, size: 0,
                modified: 0 }) : null;
        },

        /**
         * `stat` in one record kept for every look: what it says is read before the next look.
         *
         * @param {string} path @returns {ReturnType<typeof seenEmpty> | null}
         */
        look(path){
            const entry = lookAt(path);
            if (!entry)
            {
                return null;
            }
            seen.links = seen.identity = seen.readOnly = seen.hidden = seen.junction
                = seen.reparseTag = seen.attributes = undefined;
            return tell(entry, seen);
        },

        /**
         * An open file's size now, by its node: no name is looked up.
         *
         * @param {any} node @returns {number | undefined}
         */
        sizeOf: sizeAt,

        /** Which change word of the volume's an open file has. @param {any} node */
        changeKind: node=>fs.changeKind(node),
        /** What tells an open's file from another of its name. @param {any} node */
        versionOf: node=>fs.versionOf(node),

        /** Whether the program may write a file through a view of it, with no call. */
        hasWritableView: (/** @type {any} */ node)=>viewsOf(node)?.writable(node) ?? false,

        /**
         * Records the attributes a program set on a name, or forgets them
         * with `null`, which leaves the name as the volume reports it.
         *
         * @param {string} path @param {number | null} attributes
         * @returns {boolean} whether the name is there to carry them
         */
        setAttributes(path, attributes){
            if (!statAt(path))
            {
                return false;
            }
            changed(path, CHANGE_ATTRIBUTES, FILE_ACTION_MODIFIED);
            // The attributes are the file's: every name it has shows them.
            try
            {
                fs.setAttributes(path, attributes === null ? null : attributes >>> 0);
                return true;
            }
            catch (e){
                return refusedAs(e, false);
            }
        },

        /**
         * Sets a reparse point on the file or directory at `path`, or with
         * null takes it off: null when it did, or the volume's code for why
         * not. `target`, the place a mount point or a symbolic link names,
         * makes it stand for that place on its drive; `away` is set when that
         * place is on another drive, and the point stands for nothing here.
         *
         * @param {string} path
         * @param {{ tag: number, data: Uint8Array | null, target: string | null } | null} point
         * @returns {string | null | { away: true }}
         */
        setReparse(path, point){
            try
            {
                return fs.setReparse(path, point) === false ? { away: true } : null;
            }
            catch (e){
                const error = /** @type {any} */ (e);
                if (!error?.code || !(error.code in ErrorCode))
                {
                    throw error;
                }
                return error.code;
            }
        },

        /**
         * The reparse point at `path` as it was set, null for none.
         *
         * @param {string} path
         * @returns {{ tag: number, data: Uint8Array | null } | null}
         */
        reparseOf(path){
            return attempt(()=>fs.reparseOf?.(path) ?? null, null);
        },

        /**
         * Holds the directory at `path` open on `access` and `share`: its
         * number, or the volume's code for why not - SHARING_VIOLATION when
         * the opens already there do not allow it.
         *
         * @param {string} path
         * @param {{ read?: boolean, write?: boolean, delete?: boolean }} access
         * @param {{ read?: boolean, write?: boolean, delete?: boolean }} share
         * @returns {{ token: number } | { error: string }}
         */
        holdDirectory(path, access, share){
            try
            {
                return { token: fs.holdDirectory(path, access, share) };
            }
            catch (e){
                const error = /** @type {any} */ (e);
                if (!error?.code || !(error.code in ErrorCode))
                {
                    throw error;
                }
                return { error: error.code };
            }
        },

        /** @param {number} token */
        releaseDirectory(token){
            fs.releaseDirectory(token);
        },

        /**
         * The number of the file at `path` on its volume, the same under
         * every name and across renames: 0 for a path that names nothing.
         *
         * @param {string} path @returns {number}
         */
        fileId(path){
            return attempt(()=>fs.fileId(path), 0);
        },

        /**
         * The path `path` reaches as its volume spells it, every junction on
         * the way taken: itself where it names nothing.
         *
         * @param {string} path @returns {string}
         */
        finalPath(path){
            return attempt(()=>fs.finalPath(path), path);
        },

        /**
         * Where the file numbered `id` is on the volume `path` is on: null
         * for a number no file there has.
         *
         * @param {string} path @param {number} id @returns {string | null}
         */
        pathOfFileId(path, id){
            return attempt(()=>fs.pathOfFileId(path, id), null);
        },

        /**
         * Gives the file at `existing` the further name `path`: null when it
         * did, or the volume's code for why not -- NOT_SAME_DEVICE across
         * drives, ACCESS_DENIED for a directory, ALREADY_EXISTS for a name
         * taken, NOT_FOUND or PATH_NOT_FOUND for what is not there. The new
         * name shows the attributes the file was given.
         *
         * @param {string} path @param {string} existing
         * @returns {string | null}
         */
        link(path, existing){
            try
            {
                fs.link(path, existing);
            }
            catch (e){
                const error = /** @type {any} */ (e);
                if (!error?.code || !(error.code in ErrorCode))
                {
                    throw error;
                }
                return error.code;
            }
            changed(path, CHANGE_FILE_NAME, FILE_ACTION_ADDED);
            return null;
        },

        /**
         * @param {string} path
         * @param {number} modified  Milliseconds since the epoch.
         * @returns {boolean}
         */
        setModified(path, modified){
            return attempt(()=>{
                fs.setModified(path, modified);
                changed(path, CHANGE_LAST_WRITE, FILE_ACTION_MODIFIED);
                return true;
            }, false);
        },

        /**
         * Why the last `open`, `mkdir` or rename was refused: the volume's code
         * -- NOT_FOUND, SHARING_VIOLATION, INVALID_PATH and the rest -- or null
         * when it was made.
         *
         * @returns {string | null}
         */
        refusal: ()=>refused,

        /**
         * @param {string} path
         * @param {any} mode
         * @returns {any} an open file, or null
         */
        open(path, mode){
            const existed = watches.size > 0 && (mode.create || mode.truncate)
                ? statAt(path) !== null : null;
            refused = null;
            asked.read = mode.read !== false;
            asked.write = Boolean(mode.write);
            asked.shareRead = mode.shareRead !== false;
            asked.shareWrite = mode.shareWrite === true;
            asked.delete = mode.delete === true;
            // Only CreateFile says how it shares deletion; a layer's own
            // reader (an installer's database, a library a DLL loads) does
            // not stand in the way of the program deleting the file.
            asked.shareDelete = mode.shareDelete !== false;
            asked.disposition = dispositionOf(mode);
            asked.inherited = mode.inherited === true;
            const node = opened(path, asked);
            if (node && watches.size > 0)
            {
                openedAt.set(node, path);
                if (existed === false)
                {
                    changed(path, CHANGE_FILE_NAME, FILE_ACTION_ADDED);
                }
                else if (existed && mode.truncate)
                {
                    changed(path, CHANGE_SIZE | CHANGE_LAST_WRITE, FILE_ACTION_MODIFIED);
                }
            }
            return node;
        },

        /**
         * The surface names the offset on every read, because a Win32 handle's
         * position is the surface's to move. Seeking first is how that maps
         * onto a handle that keeps its own.
         *
         * The answer is bytes when the data is here and a promise when it is
         * not. That is the whole of how an asynchronous fetch lives underneath
         * a synchronous guest call: the volume reports which blocks are absent
         * rather than awaiting anything, whoever is assembling the process
         * fetches them, and the guest thread is parked in the meantime by the
         * same machinery that parks it on any other call that cannot answer yet.
         *
         * The bytes are the caller's own: whoever reads may write into them or
         * keep them. A caller that only copies them on, into guest memory
         * above all, reads with `readInto` and is handed them where they lie.
         *
         * @param {any} node @param {number} offset @param {number} length
         * @returns {Uint8Array | Promise<Uint8Array>}
         */
        read(node, offset, length){
            const settling = viewsOf(node)?.settle(node, offset, length);
            if (settling)
            {
                return settling.then(()=>this.read(node, offset, length));
            }
            fs.seek(node, offset, SeekFrom.BEGIN);
            try
            {
                return fs.read(node, length);
            }
            catch (e){
                const miss = /** @type {any} */ (e);
                if (miss?.code !== 'BLOCK_MISS' || !fetchBlocks)
                {
                    throw miss;
                }
                if (length <= FETCHED_PIECE_BYTES)
                {
                    return fetchedRead(node, offset, length, miss);
                }
                return readInPieces(node, offset, length);
            }
        },

        /**
         * read, the bytes handed to `put` (with where in the range they go)
         * rather than answered, where the volume holds them (the run's cache)
         * and valid only inside `put`, so its one copy is the caller's own
         * (into guest memory). Answers how many bytes the range had.
         *
         * @param {any} node @param {number} offset @param {number} length
         * @param {(bytes: Uint8Array, at: number) => void} put
         * @returns {number | Promise<number>}
         */
        readInto(node, offset, length, put){
            const settling = viewsOf(node)?.settle(node, offset, length);
            if (settling)
            {
                return this.readSettled(settling, node, offset, length, put);
            }
            try
            {
                return here.readInto(node, offset, length, put);
            }
            catch (e){
                const code = /** @type {any} */ (e)?.code;
                if (code !== 'PIECE_AWAY' && (code !== 'BLOCK_MISS' || !fetchBlocks))
                {
                    throw e;
                }
                // What was handed before the miss is handed again once the
                // blocks, or a piece the program wrote, are here.
            }
            return readIntoInPieces(node, offset, length, put);
        },

        /**
         * An open file's bytes made another's by the volume, none of them by way of this process:
         * false where they are to be read and written instead.
         *
         * @param {any} from @param {any} to @param {number} size  how long the first is
         */
        copyWithin(from, to, size){
            if (viewsOf(from)?.settle(from, 0, size) || !fs.copyWithin(from, to))
            {
                return false;
            }
            const path = watches.size > 0 ? openedAt.get(to) : undefined;
            if (path !== undefined)
            {
                changed(path, CHANGE_SIZE | CHANGE_LAST_WRITE, FILE_ACTION_MODIFIED);
            }
            return true;
        },

        /**
         * `readInto` once the file's views are in it. A function of its own, as every rare road
         * here that needs a closure: one written in `readInto` has JavaScriptCore make a scope
         * at each of its calls.
         *
         * @param {Promise<any>} settling @param {any} node @param {number} offset
         * @param {number} length @param {(bytes: Uint8Array, at: number) => void} put
         * @returns {Promise<number>}
         */
        readSettled(settling, node, offset, length, put){
            return settling.then(()=>this.readInto(node, offset, length, put));
        },

        /**
         * `bytes` written at `offset`. Refused as a full disk, it is asked again with room made
         * of the program's frames, unless they lie in the run's memory: they may be a frame
         * lent for the write, given away under it then. With `lent` its caller lets go of
         * them, makes the room and says a refusal for good.
         *
         * @param {any} node @param {number} offset @param {Uint8Array} bytes
         * @param {boolean} [lent]
         * @returns {number}
         */
        write(node, offset, bytes, lent = false){
            try
            {
                return this.writeOnce(node, offset, bytes);
            }
            catch (e){
                if (lent || !diskFull(e))
                {
                    throw e;
                }
                if (inRun(bytes))
                {
                    this.sayFull(node);
                    throw e;
                }
                return this.writeWithRoom(node, offset, bytes);
            }
        },

        /** `write` again after a full disk, room made first. @param {any} node
         * @param {number} offset @param {Uint8Array} bytes @returns {number} */
        writeWithRoom(node, offset, bytes){
            // Holds none of the program's memory: `write` sends no bytes that lie in it here.
            return outside(()=>{
                // A volume another thread keeps has it made for all of the write; one here, for
                // what the write was refused for last.
                const make = ()=>(node.tree?.roomAhead ? node.tree.roomAhead(runs, bytes.length)
                    : node.tree?.makeRoom?.(runs)) === true;
                for (let tries = 0; tries < ROOM_TRIES && make(); tries++)
                {
                    try
                    {
                        return this.writeOnce(node, offset, bytes);
                    }
                    catch (e){
                        if (!diskFull(e))
                        {
                            throw e;
                        }
                    }
                }
                return this.writeOnce(node, offset, bytes, true);
            });
        },

        /**
         * @param {any} node @param {number} offset @param {Uint8Array} bytes
         * @param {boolean} [urgent]  as the filesystem's `write`
         */
        writeOnce(node, offset, bytes, urgent = false){
            fs.seek(node, offset, SeekFrom.BEGIN);
            const written = fs.write(node, bytes, urgent);
            viewsOf(node)?.wrote(node, offset, offset + written);
            const path = watches.size > 0 ? openedAt.get(node) : undefined;
            if (path !== undefined && bytes.length > 0)
            {
                changed(path, CHANGE_SIZE | CHANGE_LAST_WRITE, FILE_ACTION_MODIFIED);
            }
            return written;
        },

        /**
         * Whether room was made on the drive of `node` after a write it refused as full.
         *
         * @param {any} node
         */
        // Holds none: its callers write by address, and lend the bytes anew after it.
        makeRoom: node=>outside(()=>node.tree?.makeRoom?.(runs) === true),

        /** After a piece of a write to `node`, the program's bytes let go of. @param {any} node */
        putOwed: node=>{
            // Holds none: called between the pieces a writer lends, which it knows by address.
            node.tree?.owes?.() === true && outside(node.tree.putOwed);
        },

        /** A write to `node` refused for good as a full disk, said. @param {any} node */
        sayFull: node=>node.tree?.sayFull?.(),

        /**
         * `action` over the volume as it is here, asked again once the blocks it missed
         * are fetched: its answer, or a promise of it.
         *
         * @template T
         * @param {(files: FilesHere) => T} action
         * @returns {T | Promise<T>}
         */
        whenHere(action){
            const files = { readInto: here.readInto, makeRoom: this.makeRoom,
                sayFull: this.sayFull,
                write: (/** @type {any} */ node, /** @type {number} */ offset,
                    /** @type {Uint8Array} */ bytes)=>writeAt({ write: (n, at, part)=>
                    this.write(n, at, part, true) }, node, offset, bytes) };
            try
            {
                return action(files);
            }
            catch (e){
                const miss = /** @type {any} */ (e);
                if (miss?.code !== 'BLOCK_MISS' || !fetchBlocks)
                {
                    throw miss;
                }
                return fetchedAgain(()=>action(files), miss, 'a view not written back');
            }
        },

        /**
         * Where the file `node` has open lies in the run's cache, for frames filled from
         * it as they are touched where its blocks come at once (`atOnce`, A297); null for
         * a file the program wrote or one kept elsewhere.
         *
         * @param {any} node
         * @returns {import('../../filesystem/internal/memory-store.js').FilePlace | null}
         */
        placeOf(node){
            return attempt(()=>node.tree?.placeOf?.(node.components, false), null) ?? null;
        },

        /**
         * placeOf for a view of a file the program wrote: its pieces as they are now, which
         * no write after changes, kept until `release`. Null for any other, for a volume
         * another thread keeps, and where they are not to be had at once.
         *
         * @param {any} node
         * @returns {{ place: import('../../filesystem/internal/memory-store.js').FilePlace,
         *     release: () => void } | null}
         */
        placeNow(node){
            const paged = attempt(()=>node.tree?.contentsOf?.(node.components), null)?.paged;
            const place = paged?.place?.() ?? null;
            if (place === null)
            {
                paged?.release();
                return null;
            }
            return { place, release: ()=>paged.release() };
        },

        /**
         * write for a caller that can park: a write into a file the bundle
         * holds copies the file up first, and the copy needs the blocks under
         * it, so absent ones are fetched and the answer is a promise -- as read
         * answers.
         *
         * @param {any} node @param {number} offset @param {Uint8Array} bytes
         * @param {boolean} [lent]  as `write`'s
         * @returns {number | Promise<number>}
         */
        writeOrFetch(node, offset, bytes, lent = false){
            try
            {
                return this.write(node, offset, bytes, lent);
            }
            catch (e){
                const miss = /** @type {any} */ (e);
                if (miss?.code !== 'BLOCK_MISS' || !fetchBlocks)
                {
                    throw miss;
                }
                // The guest's buffer may change while it is parked; what it
                // asked to write is what it passed at the call.
                return this.writeFetched(node, offset, bytes.slice(), miss);
            }
        },

        /** `writeOrFetch` with the blocks under it missing: once they came.
         * @param {any} node @param {number} offset @param {Uint8Array} held @param {any} miss
         * @returns {Promise<number>} */
        writeFetched(node, offset, held, miss){
            return fetchedAgain(()=>this.write(node, offset, held), miss,
                `${held.length} bytes at ${offset} not written`);
        },

        /**
         * truncate for a caller that can park: a file the bundle holds is
         * laid over it first, as for a write, and absent blocks under it are
         * fetched; the answer is then a promise.
         *
         * @param {any} node @param {number} size
         * @returns {void | Promise<void>}
         */
        truncateOrFetch(node, size){
            try
            {
                return this.truncate(node, size);
            }
            catch (e){
                const miss = /** @type {any} */ (e);
                if (miss?.code !== 'BLOCK_MISS' || !fetchBlocks)
                {
                    throw miss;
                }
                return fetchedAgain(()=>this.truncate(node, size), miss,
                    `the end at ${size} not set`);
            }
        },

        /** @param {any} node @param {number} size */
        truncate(node, size){
            fs.seek(node, size, SeekFrom.BEGIN);
            fs.setEndOfFile(node);
            const path = watches.size > 0 ? openedAt.get(node) : undefined;
            if (path !== undefined)
            {
                changed(path, CHANGE_SIZE | CHANGE_LAST_WRITE, FILE_ACTION_MODIFIED);
            }
        },

        /**
         * One more holder of an open node, given back by a `close` of its own.
         *
         * @param {any} node
         */
        retain(node){
            holds.set(node, (holds.get(node) ?? 0) + 1);
        },

        /**
         * Gives back one hold, and closes the node when it was the last.
         *
         * @param {any} node
         */
        close(node){
            const extra = holds.get(node) ?? 0;
            if (extra > 0)
            {
                holds.set(node, extra - 1);
                return;
            }
            fs.close(node);
        },

        /**
         * Removes a file or an empty directory; the surface above already knows
         * which of the two it asked for and reports accordingly.
         *
         * @param {string} path
         * @returns {boolean}
         */
        remove(path){
            const entry = statAt(path);
            if (!entry)
            {
                return false;
            }
            try
            {
                if (entry.directory)
                {
                    fs.removeDirectory(path);
                }
                else
                {
                    fs.deleteFile(path);
                }
                changed(path, entry.directory ? CHANGE_DIR_NAME : CHANGE_FILE_NAME,
                    FILE_ACTION_REMOVED);
                return true;
            }
            catch (e){
                return refusedAs(e, false);
            }
        },

        /**
         * Why the file at `path` may not be renamed or deleted as its opens
         * stand -- SHARING_VIOLATION, an open that does not share deletion --
         * or null when it may.
         *
         * @param {string} path
         * @returns {string | null}
         */
        removalRefused(path){
            try
            {
                fs.mayRemove?.(path);
                return null;
            }
            catch (e){
                const error = /** @type {any} */ (e);
                if (!error?.code || !(error.code in ErrorCode))
                {
                    throw error;
                }
                return error.code;
            }
        },

        /** @param {string} path @returns {boolean} whether any process holds the file open */
        isOpen: path=>attempt(()=>fs.isOpen?.(path) ?? false, false),

        /**
         * The device a path names wherever it is -- `nul`, `C:\\dir\\NUL.txt` --
         * in upper case, or null.
         *
         * @param {string} path @returns {string | null}
         */
        deviceOf(path){
            try
            {
                return fs.deviceOf ? fs.deviceOf(path) : fs.resolve?.(path)?.device ?? null;
            }
            catch (e){
                return refusedAs(e, null);
            }
        },

        /**
         * How a section maps the file, or null.
         *
         * @param {string} path @returns {'readonly' | 'readwrite' | 'image' | null}
         */
        mappedAs: path=>attempt(()=>fs.mappedAs?.(path) ?? null, null),

        /**
         * A section's own hold on the file `node` has open, on the section's
         * terms: what the section keeps once the file's handle is closed.
         * Null where the volume cannot give one.
         *
         * @param {any} node @param {'readonly' | 'readwrite' | 'image'} kind
         */
        section: (node, kind)=>attempt(()=>fs.reopenSection?.(node, kind) ?? null, null),

        /** @param {string} path @returns {boolean} */
        mkdir: path=>{
            refused = null;
            const made = attempt(()=>refusing(()=>fs.createDirectory(path)), false);
            if (made !== false)
            {
                changed(path, CHANGE_DIR_NAME, FILE_ACTION_ADDED);
            }
            return made;
        },

        /**
         * rename for a caller that can park: a move from the bundle to the
         * overlay copies the file, and the copy needs every block under it.
         * When one is absent the copy stops at it, so what was copied is
         * removed, the blocks are fetched and the move is done again -- as
         * many times as it meets blocks not here yet, each time with more of
         * them here. A directory's move stopped part way goes on from there:
         * what it moved is under its new name, which is not there to move to
         * again.
         *
         * @param {string} from @param {string} to
         * @param {{ held?: boolean }} [options]  `held`: through a handle that
         *     holds the file for deletion (the file system's `rename`)
         * @returns {boolean | Promise<boolean>}
         */
        renameOrFetch(from, to, options = {}){
            const existed = statAt(to) !== null;
            try
            {
                return this.rename(from, to, options);
            }
            catch (e){
                const miss = /** @type {any} */ (e);
                if (miss?.code !== 'BLOCK_MISS' || !fetchBlocks)
                {
                    throw miss;
                }
                return this.renameFetched(from, to, options, existed,
                    fetchBlocks(miss.blocks));
            }
        },

        /**
         * `renameOrFetch` once the move met blocks not here yet.
         *
         * @param {string} from @param {string} to @param {{ held?: boolean }} options
         * @param {boolean} existed  whether `to` was there before it
         * @param {Promise<any>} fetched
         * @returns {Promise<boolean>}
         */
        async renameFetched(from, to, options, existed, fetched){
            if (!existed && statAt(to)?.directory)
            {
                await fetched;
                const done = await this.moveRest(from, to);
                if (done)
                {
                    moved(from, to);
                }
                return done;
            }
            if (!existed)
            {
                attempt(()=>fs.deleteFile(to), null);
            }
            await fetched;
            return this.renameOrFetch(from, to, options);
        },

        /**
         * What is left of a directory's move a miss stopped, moved into the
         * directory it was going to: everything under `to` is the move's own,
         * so a file at both names is a copy the miss cut short.
         *
         * @param {string} from @param {string} to
         * @returns {Promise<boolean>}
         */
        async moveRest(from, to){
            for (const child of attempt(()=>fs.list(from), []))
            {
                const leaving = `${from}\\${child.name}`;
                const arriving = `${to}\\${child.name}`;
                const there = statAt(arriving);
                if (child.directory && there?.directory)
                {
                    if (!await this.moveRest(leaving, arriving))
                    {
                        return false;
                    }
                    continue;
                }
                if (there)
                {
                    attempt(()=>fs.deleteFile(arriving), null);
                }
                if (!await this.renameOrFetch(leaving, arriving))
                {
                    return false;
                }
            }
            return attempt(()=>{
                fs.removeDirectory(from);
                return true;
            }, false);
        },

        /**
         * @param {string} from @param {string} to
         * @param {{ held?: boolean }} [options]  as `renameOrFetch`'s
         * @returns {boolean}
         */
        rename: (from, to, options = {})=>{
            refused = null;
            return attempt(()=>{
                refusing(()=>fs.rename(from, to, options));
                moved(from, to);
                return true;
            }, false);
        },

        /**
         * Tells `notify` when a name under a directory changes in a way
         * `filter` asks about, until the watch is closed or `alive` says
         * nobody holds it any more.
         *
         * @param {string} path @param {boolean} subtree @param {number} filter
         * @param {(records: ChangeRecord[]) => void} notify @param {() => boolean} alive
         * @returns {{ close: () => void }}
         */
        watch(path, subtree, filter, notify, alive){
            const watch = { directory: canonical(path), subtree, filter, changed: notify, alive };
            watches.add(watch);
            return { close: ()=>void watches.delete(watch) };
        },

        /**
         * @param {string} path @param {string} [pattern]
         * @returns {{ name: string, isDirectory: boolean, size: number }[]}
         */
        list: (path, pattern)=>attempt(
            ()=>fs.list(path, pattern).map((/** @type {any} */ entry)=>tell(entry,
                { name: entry.name })), []),

        /**
         * Whether a path is on read-only media. Asked by the surface before a
         * change, so it can answer with the code a disc answers with; a path
         * on no drive at all is not, and fails however it fails.
         *
         * @param {string} path
         * @returns {boolean}
         */
        writeProtected: path=>attempt(
            ()=>fs.volume?.(fs.resolve(path).drive)?.readOnly === true, false),

        currentDirectory: ()=>fs.currentDirectory(),
        /** The folder a drive was left in. @param {string} letter */
        directoryOf: letter=>fs.resolve(`${letter}:`).path,
        /** @param {string} path */
        setCurrentDirectory: path=>attempt(()=>{
            fs.setCurrentDirectory(path);
            return true;
        }, false),
    };
}
