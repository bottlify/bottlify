/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * shlwapi's own IStream: SHCreateStreamOnFile's over a file, and
 * SHCreateMemStream's over a block of memory. Both are one object over a
 * backing -- what it reads and writes, how long it is -- so the two answer
 * every method alike but where their bytes live.
 *
 * A file stream's backing is kernel32's file handle, called as a program
 * would call it: the sharing a mode asks for, the error a path gets and the
 * bytes another handle sees are kernel32's, not a second implementation of
 * them here. The answers that are the stream's own -- S_FALSE for a short
 * read, STG_E_ACCESSDENIED for a write to a stream opened to read,
 * E_NOTIMPL for Revert and Clone, a region locked once and unlocked once --
 * are what Wine's shlwapi:istream records Windows answering.
 */

import { IUNKNOWN_METHODS } from '../ole32/objects.js';
import { createAdapter } from '../oleaut32/objects.js';
import { asCaller } from '../after-wait.js';
import { answered, wholeAddress } from '../common/pointers.js';
import { writeStreamStat } from '../common/statstg.js';
import { signed } from '../../../system/signature.js';

export const IID_ISTREAM = '{0000000C-0000-0000-C000-000000000046}';
export const IID_ISEQUENTIAL_STREAM = '{0C733A30-2A1C-11CE-ADE5-00AA0044773D}';

const S_OK = 0;
const S_FALSE = 1;
const E_NOTIMPL = 0x80004001 | 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
const STG_E_ACCESSDENIED = 0x80030005 | 0;
const STG_E_INVALIDPOINTER = 0x80030009 | 0;
const STG_E_LOCKVIOLATION = 0x80030021 | 0;
const STG_E_INVALIDFUNCTION = 0x80030001 | 0;

const ERROR_PATH_NOT_FOUND = 3;

const STGM_ACCESS = 0x3;
const STGM_READ = 0x0;
const STGM_SHARE_EXCLUSIVE = 0x10;
const STGM_SHARE_DENY_WRITE = 0x20;
const STGM_SHARE_DENY_READ = 0x30;
const STGM_SHARE_MASK = 0x70;
const STGM_CREATE = 0x1000;
const STGM_TRANSACTED = 0x10000;
const STGM_CONVERT = 0x20000;
const STGM_DELETEONRELEASE = 0x4000000;

const STATFLAG_NONAME = 1;

const GENERIC_READ = 0x80000000;
const GENERIC_WRITE = 0x40000000;
const FILE_SHARE_READ = 0x1;
const FILE_SHARE_WRITE = 0x2;
const CREATE_NEW = 1;
const CREATE_ALWAYS = 2;
const OPEN_EXISTING = 3;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const INVALID_HANDLE_VALUE = 0xffffffff;
const FILE_BEGIN = 0;

/** The most CopyTo moves through its buffer at a time. */
const COPY_CHUNK = 0x10000;
const STREAM_PAGE = 0x1000;

/**
 * Where a stream's bytes are. Each may answer at once or later.
 *
 * @typedef {Object} MemoryIO
 * @property {'memory'} kind
 * @property {(offset: number, length: number) => number} available
 * @property {(offset: number) => number} address
 * @property {(offset: number, to: number, count: number) => void} read
 * @property {(offset: number, from: number, count: number) => boolean} write
 *
 * @typedef {Object} FileIO
 * @property {'file'} kind
 * @property {(as: Caller, offset: number, block: number, length: number) => Promise<number>} read
 * @property {(as: Caller, offset: number, block: number, length: number) => Promise<boolean>} write
 *
 * @typedef {Object} StreamOperations
 * @property {(as: Caller) => Promise<number> | number} size
 * @property {(as: Caller, size: number) => Promise<boolean> | boolean} resize
 * @property {(as: Caller) => Promise<void> | void} close
 * @property {string | null} name  What Stat names it, none for memory.
 * @property {boolean} [narrow]
 *           Its position is 32 bits and wraps: SHCreateMemStream's, which a
 *           seek by -sizeof(buffer) -- 0xfffffff6 widened unsigned on i386 --
 *           takes back ten bytes (Wine's test_SHCreateMemStream).
 *
 * @typedef {StreamOperations & (MemoryIO | FileIO)} StreamBacking
 * @typedef {Object} StreamState
 * @property {StreamBacking} backing
 * @property {number} mode
 * @property {number} position
 * @property {{ offset: number, length: number }[]} locks
 *
 * @typedef {ReturnType<typeof asCaller>} Caller  Whose call a step goes on with.
 *
 * @typedef {Object} StreamHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {import('../common/guest.js').Guest} guest
 * @property {(library: string) => Record<string, { handler: (args: number[]) => any }>
 *     | undefined} [library]
 * @property {(object: any, iid: string) => number} [publish]
 * @property {(bytes: number) => number} [allocate]
 * @property {(address: number) => void} [free]
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {4 | 8} [pointerSize]  8 in a 64-bit process: its STATSTG is wider.
 */

/** @param {number} low @param {number} high */
const quad = (low, high)=>(high | 0) * 0x100000000 + (low >>> 0);

/**
 * The flags of SHCreateStreamOnFile as CreateFile's: a stream to write can
 * read too, a share mode denies what it names, STGM_CREATE replaces the file
 * and the rest opens one that is there -- or, through the Ex form's fCreate,
 * makes one that is not.
 *
 * @param {number} mode @param {boolean} create
 */
export function createFileArguments(mode, create){
    const access = (mode & STGM_ACCESS) === STGM_READ ? GENERIC_READ
        : (GENERIC_READ | GENERIC_WRITE) >>> 0;
    const share = mode & STGM_SHARE_MASK;
    const sharing = share === STGM_SHARE_EXCLUSIVE ? 0
        : share === STGM_SHARE_DENY_READ ? FILE_SHARE_WRITE
            : share === STGM_SHARE_DENY_WRITE ? FILE_SHARE_READ
                : FILE_SHARE_READ | FILE_SHARE_WRITE;
    const disposition = (mode & STGM_CREATE) !== 0 ? CREATE_ALWAYS
        : create ? CREATE_NEW : OPEN_EXISTING;
    return { access, sharing, disposition };
}

/**
 * @param {StreamHost} host
 */
export function createStreams(host){
    const { guest } = host;
    /** A DWORD answered through an out-parameter the caller may leave NULL. @param {number} address @param {number} value */
    const answerOut = (address, value)=>{
        if (address !== 0)
        {
            guest.set32(address, value);
        }
    };
    /** An address or a handle, the same way. @param {number} address @param {number} value */
    const answerPtr = (address, value)=>{
        if (address !== 0)
        {
            guest.setPtr(address, value);
        }
    };
    /** A QWORD answered through an out-parameter the caller may leave NULL. @param {number} address @param {number} value */
    const answerOutQuad = (address, value)=>{
        if ((address >>> 0) !== 0)
        {
            guest.set64(address, value);
        }
    };
    /**
     * Another library's function, as the caller's own call of it.
     *
     * @param {Caller} as @param {string} library @param {string} name @param {number[]} args
     * @returns {Promise<number>}
     */
    const call = async(as, library, name, args)=>{
        const target = host.library?.(library)?.[name];
        if (!target)
        {
            throw new Error(`shlwapi: ${library}!${name} is not there to build on`);
        }
        return answered(/** @type {number} */ (await as(()=>target.handler(args))));
    };
    /** @param {Caller} as @param {string} name @param {number[]} args */
    const kernel32 = (as, name, args)=>call(as, 'KERNEL32.dll', name, args);

    /**
     * A block of guest memory for the length of `body`.
     *
     * @template T
     * @param {number} size @param {(address: number) => Promise<T>} body
     */
    const scratch = async(size, body)=>{
        const at = host.allocate?.(Math.max(size, 8)) ?? 0;
        if (!at)
        {
            throw new Error('shlwapi: no memory for a stream\'s scratch');
        }
        try
        {
            return await body(at);
        }
        finally
        {
            host.free?.(at);
        }
    };

    /**
     * kernel32's file handle as a backing; the handle is closed with the
     * stream.
     *
     * @param {number} handle @param {string} name
     * @returns {StreamBacking}
     */
    const fileBacking = (handle, name)=>{
        // The high offset and the transfer count use the same slot. A file
        // transfer owns its guest block until the last kernel call returns.
        /** @param {Caller} as @param {number} offset @param {number} high */
        const seek = (as, offset, high)=>{
            guest.set32(high, Math.floor(offset / 0x100000000));
            return kernel32(as, 'SetFilePointer', [handle, offset >>> 0, high, FILE_BEGIN]);
        };
        return {
            kind: 'file',
            name,
            read: async(as, offset, block, length)=>{
                await seek(as, offset, block);
                const ok = await kernel32(as, 'ReadFile', [handle, block + 4, length, block, 0]);
                return ok ? guest.u32(block) : 0;
            },
            write: async(as, offset, block, length)=>{
                await seek(as, offset, block);
                const ok = await kernel32(as, 'WriteFile', [handle, block + 4, length, block, 0]);
                return ok !== 0 && guest.u32(block) === length;
            },
            size: as=>scratch(4, async high=>{
                const low = (await kernel32(as, 'GetFileSize', [handle, high])) >>> 0;
                return quad(low, guest.u32(high));
            }),
            resize: async(as, size)=>{
                await scratch(4, high=>seek(as, size, high));
                return (await kernel32(as, 'SetEndOfFile', [handle])) !== 0;
            },
            close: async as=>{
                await kernel32(as, 'CloseHandle', [handle]);
            },
        };
    };

    /**
     * Private guest pages. Only their addresses live here. Grow without
     * moving the prefix, give whole pages back on shrink, and clear gaps
     * before they become readable even when the heap reuses a dirty page.
     *
     * @returns {StreamOperations & MemoryIO}
     */
    const memoryBacking = ()=>{
        /** @type {number[]} */
        const pages = [];
        let length = 0;
        /** @param {number} offset */
        const address = offset=>pages[Math.floor(offset / STREAM_PAGE)] + offset % STREAM_PAGE;
        /** @param {number} keep */
        const trim = keep=>{
            while (pages.length > keep)
            {
                host.free?.(/** @type {number} */ (pages.pop()));
            }
        };
        /** @param {number} end */
        const room = end=>{
            if (end > 0xffffffff || end < 0)
            {
                return false;
            }
            const before = pages.length;
            while (pages.length * STREAM_PAGE < end)
            {
                const at = host.allocate?.(STREAM_PAGE) ?? 0;
                if (!at)
                {
                    trim(before);
                    return false;
                }
                pages.push(at);
            }
            return true;
        };
        /** @param {number} end */
        const clearTo = end=>{
            for (let at = length; at < end;)
            {
                const count = Math.min(STREAM_PAGE - at % STREAM_PAGE, end - at);
                guest.fill(address(at), 0, count);
                at += count;
            }
        };
        return {
            kind: 'memory',
            name: null,
            narrow: true,
            address,
            available: (offset, count)=>Math.max(0, Math.min(count, length - offset)),
            read: (offset, to, count)=>{
                for (let done = 0; done < count;)
                {
                    const size = Math.min(STREAM_PAGE - (offset + done) % STREAM_PAGE,
                        count - done);
                    guest.copy(to + done, address(offset + done), size);
                    done += size;
                }
            },
            write: (offset, from, count)=>{
                const end = offset + count;
                if (!room(end))
                {
                    return false;
                }
                clearTo(offset);
                for (let done = 0; done < count;)
                {
                    const size = Math.min(STREAM_PAGE - (offset + done) % STREAM_PAGE,
                        count - done);
                    guest.copy(address(offset + done), from + done, size);
                    done += size;
                }
                length = Math.max(length, end);
                return true;
            },
            size: ()=>length,
            resize: (_as, size)=>{
                if (!room(size))
                {
                    return false;
                }
                trim(Math.ceil(size / STREAM_PAGE));
                clearTo(size);
                length = size;
                return true;
            },
            close: ()=>trim(0),
        };
    };

    /**
     * A method's state, typed.
     *
     * @param {any} object
     * @returns {StreamState}
     */
    const stateOf = object=>object.state;

    /**
     * The streams of ours a program holds, by the pointer it was handed:
     * CopyTo writes into one of them directly.
     *
     * @type {Map<number, StreamState>}
     */
    const published = new Map();

    /** @type {readonly { name: string, argBytes?: number, sig?: string, builtin?: string,
     *     quadwords?: number[],
     *     invoke?: (object: any, args: number[]) => number | Promise<number> }[]} */
    const methods = Object.freeze([
        ...IUNKNOWN_METHODS,
        /** S_FALSE when short. */
        { sig: 'HRESULT Read(void *pv, ULONG cb, ULONG *pcbRead)',
            name: 'Read', invoke: async(object, [buffer, wanted, countOut])=>{
                const as = asCaller(host);
                const state = stateOf(object);
                answerOut(countOut, 0);
                if (buffer === 0 && (wanted >>> 0) !== 0)
                {
                    return STG_E_INVALIDPOINTER;
                }
                const { backing, position } = state;
                let count = 0;
                if (backing.kind === 'memory')
                {
                    count = backing.available(position, wanted >>> 0);
                    backing.read(position, buffer, count);
                }
                else if (wanted >>> 0)
                {
                    count = await scratch((wanted >>> 0) + 4, async block=>{
                        const got = await backing.read(as, position, block, wanted >>> 0);
                        // Preserve the caller's bytes if ReadFile reports failure.
                        if (got)
                        {
                            guest.copy(buffer, block + 4, got);
                        }
                        return got;
                    });
                }
                state.position += count;
                answerOut(countOut, count);
                return count < (wanted >>> 0) ? S_FALSE : S_OK;
            } },
        /** A stream opened to read refuses with the count untouched. */
        { sig: 'HRESULT Write(const void *pv, ULONG cb, ULONG *pcbWritten)',
            name: 'Write', invoke: async(object, [buffer, count, countOut])=>{
                const as = asCaller(host);
                const state = stateOf(object);
                if ((state.mode & STGM_ACCESS) === STGM_READ)
                {
                    return STG_E_ACCESSDENIED;
                }
                if ((count >>> 0) === 0)
                {
                    answerOut(countOut, 0);
                    return S_OK;
                }
                if (buffer === 0)
                {
                    return STG_E_INVALIDPOINTER;
                }
                const { backing, position } = state;
                const length = count >>> 0;
                const ok = backing.kind === 'memory'
                    ? backing.write(position, buffer, length)
                    : await scratch(length + 4, async block=>{
                        // Take ownership before the seek can suspend this call.
                        guest.copy(block + 4, buffer, length);
                        return backing.write(as, position, block, length);
                    });
                if (!ok)
                {
                    return backing.kind === 'memory' ? E_OUTOFMEMORY : STG_E_ACCESSDENIED;
                }
                state.position += count >>> 0;
                answerOut(countOut, count >>> 0);
                return S_OK;
            } },
        { sig: 'HRESULT Seek(LARGE_INTEGER dlibMove, DWORD dwOrigin, '
              + 'ULARGE_INTEGER *plibNewPosition)',
        name: 'Seek', invoke: async(object, [low, high, origin, positionOut])=>{
            const as = asCaller(host);
            const state = stateOf(object);
            if ((origin >>> 0) > 2)
            {
                return E_INVALIDARG;
            }
            const base = origin === 0 ? 0 : origin === 1 ? state.position
                : await state.backing.size(as);
            const next = state.backing.narrow ? (base + (low >>> 0)) % 0x100000000
                : base + quad(low, high);
            if (next < 0)
            {
                return STG_E_INVALIDFUNCTION;
            }
            state.position = next;
            answerOutQuad(positionOut, next);
            return S_OK;
        } },
        { sig: 'HRESULT SetSize(ULARGE_INTEGER libNewSize)',
            name: 'SetSize', invoke: async(object, [low, high])=>{
                const state = stateOf(object);
                if ((state.mode & STGM_ACCESS) === STGM_READ)
                {
                    return STG_E_ACCESSDENIED;
                }
                return await state.backing.resize(asCaller(host), quad(low, high >>> 0)) ? S_OK
                    : state.backing.kind === 'memory' ? E_OUTOFMEMORY : STG_E_ACCESSDENIED;
            } },
        /**
         * As many bytes as there are, up to cb; no destination, or nothing
         * to copy, copies nothing and succeeds (Wine's
         * test_IStream_invalid_operations).
         */
        { sig: 'HRESULT CopyTo(IStream *pstm, ULARGE_INTEGER cb, ULARGE_INTEGER *pcbRead, '
              + 'ULARGE_INTEGER *pcbWritten)',
        name: 'CopyTo', invoke: async(object, words)=>{
            const as = asCaller(host);
            const [destination, low, high, readOut, writtenOut] = words;
            const state = stateOf(object);
            let left = quad(low, high >>> 0);
            let read = 0;
            let written = 0;
            let status = S_OK;
            const target = published.get(destination >>> 0);
            if ((destination >>> 0) === 0)
            {
                left = 0;
            }
            /** @param {number} block  Only file transfers need a guest block. */
            const transfer = async block=>{
                while (left > 0)
                {
                    const wanted = Math.min(left, COPY_CHUNK);
                    const source = state.backing;
                    const position = state.position;
                    const count = source.kind === 'file'
                        ? await source.read(as, position, block, wanted)
                        : source.available(position, target?.backing.kind === 'memory'
                            ? Math.min(wanted, STREAM_PAGE - position % STREAM_PAGE) : wanted);
                    if (!count)
                    {
                        break;
                    }
                    state.position += count;
                    read += count;
                    left -= count;
                    if (!target)
                    {
                        host.divergence?.('IStream::CopyTo', 'a destination stream of the '
                            + 'program\'s own is not written: E_NOTIMPL');
                        status = E_NOTIMPL;
                        break;
                    }
                    const output = target.backing;
                    if ((target.mode & STGM_ACCESS) === STGM_READ)
                    {
                        status = STG_E_ACCESSDENIED;
                        break;
                    }
                    if (output.kind === 'file')
                    {
                        if (source.kind === 'memory')
                        {
                            source.read(position, block + 4, count);
                        }
                        if (!await output.write(as, target.position, block, count))
                        {
                            status = STG_E_ACCESSDENIED;
                            break;
                        }
                    }
                    else
                    {
                        const input = source.kind === 'memory'
                            ? source.address(position) : block + 4;
                        if (!output.write(target.position, input, count))
                        {
                            status = E_OUTOFMEMORY;
                            break;
                        }
                    }
                    target.position += count;
                    written += count;
                }
            };
            if (left > 0 && (state.backing.kind === 'file' || target?.backing.kind === 'file'))
            {
                await scratch(Math.min(left, COPY_CHUNK) + 4, transfer);
            }
            else
            {
                await transfer(0);
            }
            answerOutQuad(readOut, read);
            answerOutQuad(writtenOut, written);
            return status;
        } },
        /** The bytes are the file's already. */
        { sig: 'HRESULT Commit(DWORD grfCommitFlags)', name: 'Commit', invoke: ()=>S_OK },
        { sig: 'HRESULT Revert(void)', name: 'Revert', invoke: ()=>E_NOTIMPL },
        /**
         * Kept as a record the unlock is checked against: one unlock for
         * each lock, the next one STG_E_LOCKVIOLATION.
         */
        { sig: 'HRESULT LockRegion(ULARGE_INTEGER libOffset, ULARGE_INTEGER cb, DWORD dwLockType)',
            name: 'LockRegion', invoke: (object, words)=>{
                const [offsetLow, offsetHigh, lengthLow, lengthHigh] = words;
                stateOf(object).locks.push({ offset: quad(offsetLow, offsetHigh >>> 0),
                    length: quad(lengthLow, lengthHigh >>> 0) });
                return S_OK;
            } },
        { sig: 'HRESULT UnlockRegion(ULARGE_INTEGER libOffset, ULARGE_INTEGER cb, DWORD '
                + 'dwLockType)',
        name: 'UnlockRegion', invoke: (object, words)=>{
            const [offsetLow, offsetHigh, lengthLow, lengthHigh] = words;
            const { locks } = stateOf(object);
            const offset = quad(offsetLow, offsetHigh >>> 0);
            const length = quad(lengthLow, lengthHigh >>> 0);
            const at = locks.findIndex(lock=>lock.offset === offset && lock.length === length);
            if (at < 0)
            {
                return STG_E_LOCKVIOLATION;
            }
            locks.splice(at, 1);
            return S_OK;
        } },
        /** The name in task memory the caller frees, unless it asks for none. */
        { sig: 'HRESULT Stat(STATSTG *pstatstg, DWORD grfStatFlag)',
            name: 'Stat', invoke: async(object, [out, flags])=>{
                const as = asCaller(host);
                const state = stateOf(object);
                if (out === 0)
                {
                    return STG_E_INVALIDPOINTER;
                }
                let nameAt = 0;
                const name = state.backing.name;
                if ((flags & STATFLAG_NONAME) === 0 && name !== null)
                {
                    const allocate = host.library?.('ole32.dll')?.CoTaskMemAlloc;
                    const at = allocate ? (/** @type {number} */ (await allocate.handler(
                        [(name.length + 1) * 2])) >>> 0) : 0;
                    if (!at)
                    {
                        return E_OUTOFMEMORY;
                    }
                    nameAt = at;
                }
                try
                {
                    if (nameAt && name !== null)
                    {
                        guest.writeWide(nameAt, name);
                    }
                    writeStreamStat(guest, out, await state.backing.size(as), state.mode, nameAt);
                    return S_OK;
                }
                catch (e){
                    // The caller owns the name only after the record reaches it.
                    if (nameAt)
                    {
                        await as(()=>host.library?.('ole32.dll')?.CoTaskMemFree?.handler([nameAt]));
                    }
                    throw e;
                }
            } },
        /** Not made, the out pointer untouched. */
        { sig: 'HRESULT Clone(IStream **ppstm)', name: 'Clone', invoke: ()=>E_NOTIMPL },
    ]);
    const interfaces = Object.freeze({ [IID_ISTREAM]: methods, [IID_ISEQUENTIAL_STREAM]: methods });

    /**
     * A stream over a backing, as the pointer the program is handed; 0 when
     * none can be published.
     *
     * @param {StreamBacking} backing @param {number} mode
     */
    const publishStream = (backing, mode)=>{
        if (!host.publish)
        {
            return 0;
        }
        /** @type {StreamState} */
        const state = { backing, mode, position: 0, locks: [] };
        let pointer = 0;
        const adapter = createAdapter(state, interfaces, ()=>{
            published.delete(pointer);
            void backing.close(asCaller(host));
        });
        pointer = host.publish(adapter, IID_ISTREAM);
        if (pointer)
        {
            published.set(pointer, state);
        }
        return pointer;
    };

    /**
     * SHCreateStreamOnFileEx's work for either spelling of the path.
     *
     * @param {'A' | 'W'} width @param {number} path @param {number} mode
     * @param {number} attributes @param {boolean} create @param {number} out
     */
    const openFile = async(width, path, mode, attributes, create, out)=>{
        const as = asCaller(host);
        if ((out >>> 0) === 0)
        {
            return E_INVALIDARG;
        }
        answerPtr(out, 0);
        if ((path >>> 0) === 0)
        {
            return (0x80070000 | ERROR_PATH_NOT_FOUND) | 0;
        }
        if (!host.publish)
        {
            return E_NOTIMPL;
        }
        const { access, sharing, disposition } = createFileArguments(mode, create);
        const handle = (await kernel32(as, `CreateFile${width}`, [path, access, sharing, 0,
            disposition, attributes || FILE_ATTRIBUTE_NORMAL, 0])) >>> 0;
        if (handle === INVALID_HANDLE_VALUE || handle === 0)
        {
            const error = (await kernel32(as, 'GetLastError', [])) >>> 0;
            return error === 0 ? STG_E_ACCESSDENIED : ((error & 0xffff) | 0x80070000) | 0;
        }
        // Read to its terminator: the caller's buffer may end at the top of its stack.
        const name = (width === 'W' ? guest.wstr(path >>> 0, 0x8000)
            : guest.cstr(path, 0x8000)) ?? '';
        const stream = publishStream(fileBacking(handle, name), mode);
        if (!stream)
        {
            await kernel32(as, 'CloseHandle', [handle]);
            return E_OUTOFMEMORY;
        }
        answerPtr(out, stream);
        return S_OK;
    };
    /**
     * SHCreateStreamOnFile for either spelling: a mode that asks for a
     * conversion, a transaction or a delete on release is refused, as the
     * short form does (Wine's test_SHCreateStreamOnFileA).
     *
     * @param {'A' | 'W'} width
     */
    const shCreateStreamOnFile = width=>({
        /** @param {number[]} args */
        handler: ([path, mode, out])=>{
            if (((mode >>> 0) & (STGM_CONVERT | STGM_DELETEONRELEASE | STGM_TRANSACTED)) !== 0)
            {
                answerPtr(out, 0);
                return E_INVALIDARG;
            }
            return openFile(width, path, mode >>> 0, 0, false, out);
        },
    });

    return {
        SHCreateStreamOnFileA: signed(
            'HRESULT SHCreateStreamOnFileA(LPCSTR pszFile, '
                + 'DWORD grfMode, IStream **ppstm)',
            shCreateStreamOnFile('A')),
        SHCreateStreamOnFileW: signed(
            'HRESULT SHCreateStreamOnFileW(LPCSTR pszFile, '
                + 'DWORD grfMode, IStream **ppstm)',
            shCreateStreamOnFile('W')),

        /** A transacted stream to read is refused, as Vista on does. */
        SHCreateStreamOnFileEx: {
            sig: 'HRESULT SHCreateStreamOnFileEx(LPCWSTR pszFile, DWORD grfMode, '
                + 'DWORD dwAttributes, BOOL fCreate, IStream *pstmTemplate, IStream **ppstm)',
            /** @param {number[]} args */
            handler: ([path, mode, attributes, create, , out])=>{
                if (((mode >>> 0) & STGM_TRANSACTED) !== 0 && (mode & STGM_ACCESS) === STGM_READ)
                {
                    answerPtr(out, 0);
                    return E_INVALIDARG;
                }
                return openFile('W', path, mode >>> 0, attributes >>> 0, create !== 0, out);
            },
        },

        /** A stream over a copy of the bytes, open to read and write. */
        SHCreateMemStream: {
            sig: 'IStream *SHCreateMemStream(const BYTE *pInit, UINT cbInit)',
            // A copy: the stream's memory is its own past the call.
            /** @param {number[]} args */
            handler: ([initial, size])=>{
                const backing = memoryBacking();
                let stream = 0;
                try
                {
                    const from = wholeAddress(initial);
                    if (from && !backing.write(0, from, size >>> 0))
                    {
                        return 0;
                    }
                    stream = publishStream(backing, 0x2);
                    return stream;
                }
                finally
                {
                    if (!stream)
                    {
                        void backing.close(asCaller(host));
                    }
                }
            },
        },
    };
}

