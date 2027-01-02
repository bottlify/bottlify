/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * shlwapi's data block lists -- the extra data a shell link and a folder's
 * view state carry -- and the IStream helpers they are read and written
 * with.
 *
 * A list is one block of LocalAlloc's: DATABLOCK_HEADERs end to end, each its
 * cbSize long, then a DWORD of zero. A block whose size is no multiple of
 * four is kept inside a container of its own -- a header of signature ~0
 * sized to the next multiple, then the block -- so every header in the list
 * stays aligned; SHFindDataBlock answers the block, never the container
 * (Wine's shlwapi:clist).
 *
 * The streams are the program's own objects, so their methods are called
 * as the guest calls them, one step at a time.
 */

import { dwordBytes } from './text.js';
import { pointerWidth, wholeAddress } from '../common/pointers.js';
import { statstgLayout } from '../common/statstg.js';
import { signed } from '../../../system/signature.js';

/** Each is [ordinal, name]. @type {readonly (readonly [number, string])[]} */
export const DATABLOCK_ORDINALS = Object.freeze([
    [17, 'SHWriteDataBlockList'], [18, 'SHReadDataBlockList'], [19, 'SHFreeDataBlockList'],
    [20, 'SHAddDataBlock'], [21, 'SHRemoveDataBlock'], [22, 'SHFindDataBlock'],
    [23, 'SHStringFromGUIDA'], [24, 'SHStringFromGUIDW'], [166, 'SHIsEmptyStream'],
    [184, 'IStream_Read'], [212, 'IStream_Write'], [213, 'IStream_Reset'], [214, 'IStream_Size'],
]);

const S_OK = 0;
const E_FAIL = 0x80004005 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const STG_E_MEDIUMFULL = 0x80030070 | 0;

/** A container's signature. */
const CONTAINER = 0xffffffff;
const HEADER = 8;
/** The largest block SHReadDataBlockList takes in; a larger one is passed over. */
const MOST_BLOCK = 0xffff;
const LMEM_ZEROINIT = 0x40;

/** IStream's slots, IUnknown's three first. */
const READ = 3;
const WRITE = 4;
const SEEK = 5;
const STAT = 12;
const STATFLAG_NONAME = 1;
const STREAM_SEEK_SET = 0;
const STREAM_SEEK_CUR = 1;

/**
 * @typedef {Object} DataBlockHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} [allocate]
 * @property {(address: number) => void} [free]
 * @property {(library: string) => Record<string, { handler: (args: number[]) => any }>
 *     | undefined} [library]
 * @property {(steps: Generator<{ entry: number,
 *     args: (number | bigint)[] }, any, number>) => any} [drive]
 * @property {4 | 8} [pointerSize]  8 in a 64-bit process: the STATSTG it is given is wider.
 */

/** @param {Uint8Array} bytes @param {number} [at] */
const u32Of = (bytes, at = 0)=>new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    .getUint32(at, true);

/**
 * A block's bytes as the list stores it: itself, or inside a container when
 * its size is no multiple of four.
 *
 * @param {Uint8Array} block
 */
export function stored(block){
    if (block.length % 4 === 0)
    {
        return block;
    }
    const size = HEADER + ((block.length + 3) & ~3);
    const container = new Uint8Array(size);
    container.set(dwordBytes(size), 0);
    container.set(dwordBytes(CONTAINER), 4);
    container.set(block, HEADER);
    return container;
}

/**
 * The blocks of a list's bytes, each as it was added: a container's inside.
 *
 * @param {Uint8Array} bytes  The list, its terminator included.
 * @returns {{ at: number, block: Uint8Array, entry: number, size: number }[]}
 *     where each stored entry starts, its size, and the block in it
 */
export function blocksOf(bytes){
    const out = [];
    for (let at = 0; at + 4 <= bytes.length;)
    {
        const size = u32Of(bytes, at);
        if (size < HEADER || at + size > bytes.length)
        {
            break;
        }
        const inner = u32Of(bytes, at + 4) === CONTAINER
            ? at + HEADER : at;
        const blockSize = inner === at ? size : u32Of(bytes, inner);
        out.push({ at: inner, block: bytes.subarray(inner, inner + blockSize), entry: at, size });
        at += size;
    }
    return out;
}

/**
 * @param {DataBlockHost} host
 */
export function createDataBlockFunctions(host){
    const { guest } = host;
    const STATSTG = statstgLayout(guest.pointerSize);
    /**
     * kernel32's own call, made at once: the heap's are not ones that wait.
     *
     * @param {string} name @param {number[]} args
     */
    const kernel32 = (name, args)=>{
        const answer = host.library?.('KERNEL32.dll')?.[name]?.handler(args);
        return typeof answer === 'number' ? answer >>> 0 : 0;
    };

    /** Length before the zero terminator. @param {number} list */
    const listSize = list=>{
        let at = wholeAddress(list);
        for (let size = guest.u32(at); size >= HEADER; size = guest.u32(at))
        {
            at += size;
        }
        return at - wholeAddress(list);
    };

    /** @param {number} list @param {number} signature */
    const findEntry = (list, signature)=>{
        for (let at = list; at;)
        {
            const size = guest.u32(at);
            if (size < HEADER)
            {
                break;
            }
            const block = guest.u32(at + 4) === CONTAINER ? at + HEADER : at;
            if (guest.u32(block + 4) === (signature >>> 0))
            {
                return { at, block, size };
            }
            at += size;
        }
        return null;
    };

    /**
     * Keep addresses through LocalAlloc, which can move the guest memory.
     * An appended block may itself belong to the old list.
     * @param {number} slot @param {number} item @param {number} size
     * @param {{at: number, size: number} | null} [remove]
     */
    const replaceList = (slot, item, size, remove = null)=>{
        const old = guest.ptr(slot);
        const length = old ? listSize(old) : 0;
        const kept = length - (remove?.size ?? 0);
        const added = size % 4 === 0 ? size : HEADER + Math.ceil(size / 4) * 4;
        if (kept + added === 0)
        {
            if (old)
            {
                kernel32('LocalFree', [old]);
            }
            guest.setPtr(slot, 0);
            return true;
        }
        const made = kernel32('LocalAlloc', [LMEM_ZEROINIT, kept + added + 4]);
        if (!made)
        {
            return false;
        }
        try
        {
            const before = remove ? remove.at - old : length;
            if (before)
            {
                guest.copy(made, old, before);
            }
            if (remove && before < kept)
            {
                guest.copy(made + before, remove.at + remove.size, kept - before);
            }
            if (added !== size)
            {
                guest.set32(made + kept, added);
                guest.set32(made + kept + 4, CONTAINER);
            }
            if (size)
            {
                guest.copy(made + kept + (added === size ? 0 : HEADER), item, size);
            }
            guest.set32(made + kept + added, 0);
            guest.setPtr(slot, made);
        }
        catch (e){
            kernel32('LocalFree', [made]);
            throw e;
        }
        if (old)
        {
            kernel32('LocalFree', [old]);
        }
        return true;
    };

    /**
     * A method of the program's stream.
     *
     * @param {number} stream @param {number} slot @param {...(number | bigint)} args
     * @returns {Generator<{ entry: number, args: (number | bigint)[] }, number, number>}
     */
    function* method(stream, slot, ...args){
        return yield { entry: guest.method(stream, slot), args: [stream, ...args] };
    }

    /**
     * Its Seek, the offset a LARGE_INTEGER by value.
     *
     * @param {number} stream @param {number} offset @param {number} origin
     * @param {number} position  where the new one goes, or null
     */
    const seek = (stream, offset, origin, position)=>method(stream, SEEK,
        ...pointerWidth(guest.pointerSize).quadword(offset), origin, position);

    /**
     * Steps over scratch memory, freed when they end; without a way to call
     * the program's stream, E_NOTIMPL.
     *
     * @param {number} size @param {(at: number) => Generator<any, number, number>} body
     */
    const withScratch = (size, body)=>{
        if (!host.drive || !host.allocate)
        {
            return 0x80004001 | 0;
        }
        const at = host.allocate(size);
        if (!at)
        {
            return E_OUTOFMEMORY;
        }
        function* steps(){
            try
            {
                guest.fill(at, 0, size);
                return yield* body(at);
            }
            finally
            {
                host.free?.(at);
            }
        }
        return host.drive(steps());
    };

    /**
     * A read of exactly `size` bytes into `buffer`: E_FAIL when fewer came.
     *
     * @param {number} stream @param {number} buffer @param {number} size @param {number} count
     */
    function* readExactly(stream, buffer, size, count){
        const status = yield* method(stream, READ, buffer, size, count);
        if (status < 0)
        {
            return status;
        }
        return guest.u32(count) === size ? S_OK : E_FAIL;
    }

    /** @param {boolean} wide */
    const stringFromGuid = wide=>({
        /** @param {number[]} args */
        handler: ([guid, buffer, room])=>{
            if ((guid >>> 0) === 0 || (buffer >>> 0) === 0 || (room | 0) < 39)
            {
                return E_FAIL;
            }
            guest.setText(buffer, guest.guid(guid), wide);
            return S_OK;
        },
    });

    return {
        /**
         * A copy of the block added at the end; a block smaller than its
         * header, or one claiming to be a container, is refused.
         */
        SHAddDataBlock: {
            sig: 'BOOL SHAddDataBlock(LPDBLIST *lppList, const DATABLOCK_HEADER *lpNewItem)',
            /** @param {number[]} args */
            handler: ([slot, item])=>{
                if (wholeAddress(slot) === 0 || wholeAddress(item) === 0)
                {
                    return 0;
                }
                const size = guest.u32(item);
                if (size < HEADER || guest.u32(item + 4) === CONTAINER)
                {
                    return 0;
                }
                return replaceList(slot, wholeAddress(item), size) ? 1 : 0;
            },
        },

        SHRemoveDataBlock: {
            sig: 'BOOL SHRemoveDataBlock(LPDBLIST *lppList, DWORD dwSignature)',
            /** @param {number[]} args */
            handler: ([slot, signature])=>{
                if (wholeAddress(slot) === 0)
                {
                    return 0;
                }
                const found = findEntry(guest.ptr(slot), signature);
                return found && replaceList(slot, 0, 0, found) ? 1 : 0;
            },
        },

        /**
         * Where in the list the block is -- inside its container when it has
         * one -- or NULL.
         */
        SHFindDataBlock: {
            sig: 'DATABLOCK_HEADER *SHFindDataBlock(LPDBLIST lpList, DWORD dwSignature)',
            /** @param {number[]} args */
            handler: ([list, signature])=>{
                if (wholeAddress(list) === 0)
                {
                    return 0;
                }
                return findEntry(wholeAddress(list), signature)?.block ?? 0;
            },
        },

        SHFreeDataBlockList: {
            sig: 'void SHFreeDataBlockList(LPDBLIST lpList)',
            /** @param {number[]} args */
            handler: ([list])=>{
                if (wholeAddress(list) !== 0)
                {
                    kernel32('LocalFree', [list]);
                }
                return 0;
            },
        },

        /**
         * One Write of each block as it is stored, then one of the zero that
         * ends the list; a Write that fails is the answer, one that wrote
         * short STG_E_MEDIUMFULL.
         */
        SHWriteDataBlockList: {
            sig: 'HRESULT SHWriteDataBlockList(IStream *lpStream, LPDBLIST lpList)',
            /** @param {number[]} args */
            handler: ([stream, list])=>{
                if (wholeAddress(stream) === 0)
                {
                    return E_INVALIDARG;
                }
                // Write can call back into the program. Keep the original boundaries
                // without retaining views or materialising each block in JavaScript.
                const base = wholeAddress(list);
                /** @type {number[]} */
                const sizes = [];
                for (let at = base; at;)
                {
                    const size = guest.u32(at);
                    if (size < HEADER)
                    {
                        break;
                    }
                    sizes.push(size);
                    at += size;
                }
                return withScratch(8, function* (count){
                    let cursor = base;
                    for (let i = 0; i <= sizes.length; i++)
                    {
                        const at = i === sizes.length ? count + 4 : cursor;
                        const size = sizes[i] ?? 4;
                        cursor += size;
                        const status = yield* method(stream, WRITE, at, size, count);
                        if (status < 0)
                        {
                            return status;
                        }
                        if (guest.u32(count) !== size)
                        {
                            return STG_E_MEDIUMFULL;
                        }
                    }
                    return S_OK;
                });
            },
        },

        /**
         * Each block's size, then the rest of it, to the zero that ends the
         * list. A block larger than any list holds is passed over with two
         * seeks -- where the stream is, then past it -- and ends the reading.
         */
        SHReadDataBlockList: {
            sig: 'HRESULT SHReadDataBlockList(IStream *lpStream, LPDBLIST *lppList)',
            /** @param {number[]} args */
            handler: ([stream, slot])=>{
                if (wholeAddress(stream) === 0 || wholeAddress(slot) === 0)
                {
                    return E_INVALIDARG;
                }
                return withScratch(16 + MOST_BLOCK, function* (scratch){
                    const count = scratch;
                    const position = scratch + 4;
                    const block = scratch + 16;
                    // The list is built as it is read, each block put straight into
                    // it from the scratch it was read into, guest to guest.
                    guest.setPtr(slot, 0);
                    for (;;)
                    {
                        let status = yield* readExactly(stream, block, 4, count);
                        if (status < 0)
                        {
                            return status;
                        }
                        const size = guest.u32(block);
                        if (size === 0)
                        {
                            break;
                        }
                        if (size > MOST_BLOCK || size < HEADER)
                        {
                            status = yield* seek(stream, 0, STREAM_SEEK_CUR, position);
                            if (status >= 0)
                            {
                                const next = guest.u32(position) + size - 4;
                                yield* seek(stream, next >>> 0, STREAM_SEEK_SET, 0);
                            }
                            break;
                        }
                        status = yield* readExactly(stream, block + 4, size - 4, count);
                        if (status < 0)
                        {
                            return status;
                        }
                        if (!replaceList(slot, block, size))
                        {
                            return E_OUTOFMEMORY;
                        }
                    }
                    return S_OK;
                });
            },
        },

        SHStringFromGUIDA: signed(
            'INT SHStringFromGUIDA(REFGUID guid, LPSTR lpszDest, '
                + 'INT cchMax)',
            stringFromGuid(false)),
        SHStringFromGUIDW: signed(
            'INT SHStringFromGUIDW(REFGUID guid, LPSTR lpszDest, '
                + 'INT cchMax)',
            stringFromGuid(true)),

        /**
         * Whether its Stat says it is empty; when Stat cannot say, whether a
         * DWORD cannot be read from it -- one that can is put back with a
         * seek to the start (Wine's test_SHIsEmptyStream).
         */
        SHIsEmptyStream: {
            sig: 'BOOL SHIsEmptyStream(IStream *lpStream)',
            /** @param {number[]} args */
            handler: ([stream])=>{
                if (wholeAddress(stream) === 0)
                {
                    return 0;
                }
                return withScratch(STATSTG.SIZE_OF + 8, function* (at){
                    if ((yield* method(stream, STAT, at, STATFLAG_NONAME)) >= 0)
                    {
                        return guest.u32(at + STATSTG.SIZE) === 0
                            && guest.u32(at + STATSTG.SIZE + 4) === 0 ? 1 : 0;
                    }
                    const count = at + STATSTG.SIZE_OF;
                    if ((yield* method(stream, READ, count + 4, 4, count)) < 0)
                    {
                        return 1;
                    }
                    yield* seek(stream, 0, STREAM_SEEK_SET, 0);
                    return 0;
                });
            },
        },

        /** E_FAIL when short. */
        IStream_Read: {
            sig: 'HRESULT IStream_Read(IStream *pstm, void *pv, ULONG cb)',
            /** @param {number[]} args */
            handler: ([stream, buffer, size])=>withScratch(4, function* (count){
                return yield* readExactly(stream, buffer, size >>> 0, count);
            }),
        },

        /** E_FAIL when short. */
        IStream_Write: {
            sig: 'HRESULT IStream_Write(IStream *pstm, const void *pv, ULONG cb)',
            /** @param {number[]} args */
            handler: ([stream, buffer, size])=>withScratch(4, function* (count){
                const status = yield* method(stream, WRITE, buffer, size, count);
                return status < 0 ? status : guest.u32(count) === (size >>> 0) ? S_OK : E_FAIL;
            }),
        },

        /** Back to the start. */
        IStream_Reset: {
            sig: 'HRESULT IStream_Reset(IStream *pstm)',
            /** @param {number[]} args */
            handler: ([stream])=>withScratch(4, function* (){
                return yield* seek(stream, 0, STREAM_SEEK_SET, 0);
            }),
        },

        /** Stat's size. */
        IStream_Size: {
            sig: 'HRESULT IStream_Size(IStream *pstm, ULARGE_INTEGER *pui)',
            /** @param {number[]} args */
            handler: ([stream, out])=>withScratch(STATSTG.SIZE_OF, function* (at){
                const status = yield* method(stream, STAT, at, STATFLAG_NONAME);
                if (status >= 0 && wholeAddress(out) !== 0)
                {
                    guest.copy(out, at + STATSTG.SIZE, 8);
                }
                return status;
            }),
        },
    };
}
