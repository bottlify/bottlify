/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * mspatcha.dll, the Patch API's applying half: a delta patch (`pa19.js`)
 * applied to an old file by name, by handle or in memory, or only tested
 * against one, and a file's patch signature.
 *
 * Every entry point is stdcall. The calls by name and by handle answer BOOL
 * and leave their result in the last error even when they succeed, as
 * Windows does; the calls on buffers leave the last error alone when they
 * succeed. A progress callback is told the start and the end of a decode,
 * and stops it by answering FALSE.
 */

import { applyOnVolume, pe32OnVolume, pieces } from './volume.js';
import { PatchRegion } from './region.js';
import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { APPLY_OPTION, PATCH_ERROR, PATCH_OPTION, PE_FIXES, SIGNATURE_LENGTH, PatchDigest,
    PatchError, ERROR_INSUFFICIENT_BUFFER, finishPatch, matchPatch, isPe32 } from './pa19.js';
import { ERROR_DISK_FULL, diskFull, replaceContents } from '../kernel32/vfs.js';
import { createMd5 } from '../crypto/digest.js';

/** @param {PatchDigest} digest @param {number} offset @param {Uint8Array} bytes */
function digestPart(digest, offset, bytes){
    digest.update(bytes);
    return digest;
}

const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_HANDLE = 6;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const ERROR_SHARING_VIOLATION = 32;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_CALL_NOT_IMPLEMENTED = 120;
const ERROR_CANCELLED = 1223;

const INVALID_HANDLE_VALUE = 0xffffffff;

/** The longest name read from the program: a `\\?\` path's. */
const MAX_NAME = 32767;

/** PATCH_IGNORE_RANGE's size, and PATCH_RETAIN_RANGE's. */
const IGNORE_RANGE_SIZE = 8;
const RETAIN_RANGE_SIZE = 12;

/** Seconds from 1601, where FILETIME counts from, to 1970. */
const EPOCH_1970 = 11644473600n;

/**
 * @typedef {Object} OpenFile  A kernel32 file handle's object.
 * @property {string} path
 * @property {any} node
 * @property {number} position
 */

/**
 * @typedef {Object} MspatchaHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(code: number) => void} setLastError
 * @property {(thread: any, code: number) => void} [setLastErrorFor]
 *           The last error of the thread a call answers, once it has awaited.
 * @property {any} files  The volume, as `vfs.js` speaks it.
 * @property {{ file: (handle: number) => OpenFile | null }} handles  kernel32's file handles.
 * @property {(bytes: number) => number} virtualAlloc
 *           Memory the program frees with VirtualFree; 0 when there is none.
 * @property {(entry: number, args: number[], thread?: any) => number | Promise<number>} call
 * @property {() => any} callerThread
 * @property {(api: string, detail: string) => void} [divergence]
 */

/**
 * @param {string} path
 */
const parentOf = path=>{
    const cut = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
    return cut <= 0 ? '.' : path.slice(0, cut);
};

/**
 * @param {MspatchaHost} host
 */
export function createMspatchaFunctions(host){
    const { files, guest } = host;

    /**
     * Records a call's result as its thread's last error and answers the
     * BOOL that goes with it. A call that awaited has let the processor go,
     * so the thread is the one it was made on, not whichever is running.
     *
     * @param {any} thread @param {number} code
     */
    const answer = (thread, code)=>{
        if (host.setLastErrorFor)
        {
            host.setLastErrorFor(thread, code);
        }
        else
        {
            host.setLastError(code);
        }
        return code === ERROR_SUCCESS ? 1 : 0;
    };

    /** Why a name could not be opened, as CreateFile would say it. @param {string} path */
    const missing = path=>{
        const parent = files.stat(parentOf(path));
        return parent?.exists && parent.isDirectory ? ERROR_FILE_NOT_FOUND : ERROR_PATH_NOT_FOUND;
    };

    /**
     * @param {string} path
     * @returns {{ node: any, size: number } | { error: number }}
     */
    const open = path=>{
        const entry = files.stat(path);
        if (!entry?.exists || entry.isDirectory)
        {
            return { error: entry?.isDirectory ? ERROR_ACCESS_DENIED : missing(path) };
        }
        const node = files.open(path, { read: true });
        if (!node)
        {
            return { error: ERROR_ACCESS_DENIED };
        }
        return { node, size: entry.size };
    };

    /** @param {OpenFile} file */
    const fromHandle = file=>({ node: file.node, size: files.stat(file.path)?.size ?? 0 });

    /** @param {number} progress @param {number} context @param {any} thread */
    const progressOf = (progress, context, thread)=>!progress ? null
        : async(/** @type {number} */ done, /** @type {number} */ size)=>
            Boolean(await host.call(progress, [context, done, size], thread));

    /** @param {number} handle */
    const fileOf = handle=>(handle >>> 0 === INVALID_HANDLE_VALUE ? null
        : host.handles.file(handle));

    /**
     * Writes a FILETIME for the new file's time, or zero when the patch
     * carries none.
     *
     * @param {number} address @param {number | null | undefined} timestamp
     */
    const writeFileTime = (address, timestamp)=>{
        const ticks = timestamp == null ? 0n : (BigInt(timestamp) + EPOCH_1970) * 10000000n;
        guest.set64(address, ticks);
    };

    /**
     * Applies or tests a patch with the program's progress callback told the
     * start and the end of the decode.
     *
     * @param {import('./pa19.js').PatchInput | null} old
     * @param {import('./pa19.js').PatchInput} patch @param {number} flags
     * @param {{ headerOnly: boolean, progress?: number, context?: number, thread?: any,
     *     capacity?: number, newSizeAt?: number, output: ByteRange }} how
     * @returns {Promise<import('./pa19.js').PatchResult>}
     */
    const decode = async(old, patch, flags, how)=>{
        const { headerOnly, progress = 0, context = 0, thread, capacity, newSizeAt = 0 } = how;
        const notify = !headerOnly && progress !== 0;
        const match = matchPatch(old, patch, flags, capacity);
        const { size, timestamp } = match;
        if (!('file' in match) || headerOnly)
        {
            if (newSizeAt && size !== undefined)
            {
                guest.set32(newSizeAt, size);
            }
            return 'file' in match ? { code: 0, size, timestamp } : match;
        }
        // The size cell can alias either input. Preserve the selected bytes
        // before writing it only when the program can run before the decode.
        if (notify && match.stream instanceof PatchRegion)
        {
            const stream = match.stream;
            const source = match.source;
            const storage = stream.scratch;
            const span = stream.length + (source instanceof PatchRegion ? source.length : 0);
            storage.reserve(span);
            match.stream = storage.bytes.subarray(0, stream.length);
            guest.snapshot(stream.address, stream.length, match.stream);
            if (source instanceof PatchRegion)
            {
                match.source = storage.bytes.subarray(stream.length, span);
                guest.snapshot(source.address, source.length, match.source);
            }
        }
        if (notify)
        {
            if (newSizeAt)
            {
                guest.set32(newSizeAt, match.size);
            }
            if (!(await host.call(progress, [context, 0, match.size], thread)))
            {
                return { code: ERROR_CANCELLED, size, timestamp };
            }
        }
        const result = finishPatch(match, flags, how.output);
        if (!notify && newSizeAt)
        {
            guest.set32(newSizeAt, match.size);
        }
        if (notify && result.code === 0)
        {
            if (patch instanceof PatchRegion)
            {
                patch.scratch.dispose();
            }
            if (!(await host.call(progress, [context, match.size, match.size], thread)))
            {
                return { code: ERROR_CANCELLED, size, timestamp };
            }
        }
        return result;
    };

    /** @type {typeof decode} */
    const run = async(old, patch, flags, how)=>{
        try
        {
            return await decode(old, patch, flags, how);
        }
        catch (e){
            if (roomDenied(e))
            {
                return { code: ERROR_NOT_ENOUGH_MEMORY };
            }
            throw e;
        }
    };

    /** @param {string} api @param {import('./pa19.js').PatchResult} result */
    const report = (api, result)=>{
        if (result.code === PATCH_ERROR.DECODE_FAILURE)
        {
            host.divergence?.(api, result.reason ?? 'the patch could not be decoded');
        }
    };

    /** @param {string} a @param {string} b */
    const sameFile = (a, b)=>{
        const left = a.replaceAll('/', '\\').toLowerCase();
        const right = b.replaceAll('/', '\\').toLowerCase();
        if (left === right)
        {
            return true;
        }
        const id = files.fileId?.(a);
        return Boolean(id && left.slice(0, 2) === right.slice(0, 2) && files.fileId(b) === id);
    };

    /**
     * The new file's bytes over what `node` has open. One not fetched yet is
     * brought in first, by a write of nothing: its handle stays on the file.
     *
     * @param {any} node @param {Uint8Array} bytes @param {number} previous
     */
    const store = async(node, bytes, previous)=>{
        try
        {
            await files.writeOrFetch?.(node, 0, bytes.subarray(0, 0));
        }
        catch (e){
            if (!diskFull(e))
            {
                throw e;
            }
            return { written: 0, complete: false };
        }
        return replaceContents(files, node, bytes, previous);
    };

    /**
     * The calls by name: open the patch, the old file and the new file as
     * CreateFile would, apply, and leave no new file behind a failure.
     *
     * @param {string} api @param {(address: number) => string} readName
     * @param {number[]} args  The patch, old and new names, the flags, the progress
     *        callback and its context.
     * @param {boolean} test  TestApplyPatchToFile: the header only, and no new file.
     */
    const byName = async(api, readName, args, test)=>{
        const [patchName, oldName, newName, flags, progress, context] = args;
        const thread = host.callerThread();
        const path = readName(patchName);
        const patch = open(path);
        if ('error' in patch)
        {
            return answer(thread, patch.error);
        }
        let old = null;
        let node = null;
        let target = '';
        let discard = false;
        const output = new ByteRange(guest.run);
        try
        {
            const oldPath = oldName !== 0 ? readName(oldName) : null;
            if (oldPath !== null)
            {
                const opened = open(oldPath);
                if ('error' in opened)
                {
                    return answer(thread, opened.error);
                }
                old = opened;
            }
            const writes = !test && (flags & APPLY_OPTION.TEST_ONLY) === 0;
            if (writes)
            {
                target = readName(newName);
                if (sameFile(path, target) || (oldPath !== null && sameFile(oldPath, target)))
                {
                    return answer(thread, ERROR_SHARING_VIOLATION);
                }
                discard = !files.stat(target)?.exists;
                node = files.open(target, { write: true, create: true });
                if (!node)
                {
                    return answer(thread, files.stat(parentOf(target))?.isDirectory
                        ? ERROR_ACCESS_DENIED : ERROR_PATH_NOT_FOUND);
                }
            }
            const result = await applyOnVolume(files, patch, old, flags, output, test,
                progressOf(progress, context, thread));
            report(api, result);
            if (node && result.code === 0 && result.bytes)
            {
                const stored = await store(node, result.bytes,
                    files.stat(target)?.size ?? 0);
                if (!stored.complete)
                {
                    discard ||= stored.written > 0;
                    return answer(thread, ERROR_DISK_FULL);
                }
                files.close(node);
                node = null;
                if (result.timestamp != null)
                {
                    files.setModified?.(target, result.timestamp * 1000);
                }
            }
            return answer(thread, result.code);
        }
        finally
        {
            output.dispose();
            files.close(patch.node);
            if (old)
            {
                files.close(old.node);
            }
            if (node)
            {
                files.close(node);
                if (discard)
                {
                    files.remove(target);
                }
            }
        }
    };

    /**
     * The calls by handle write the verified result from the start, leaving
     * the destination positioned at its end. Inputs keep their positions.
     *
     * @param {string} api
     * @param {number[]} args  The patch, old and new handles, the flags, the
     *        progress callback and its context.
     * @param {boolean} test
     */
    const byHandles = async(api, args, test)=>{
        const [patchHandle, oldHandle, newHandle, flags, progress, context] = args;
        const thread = host.callerThread();
        const writes = !test && (flags & APPLY_OPTION.TEST_ONLY) === 0;
        const target = writes ? fileOf(newHandle) : null;
        if (writes && !target)
        {
            return answer(thread, ERROR_INVALID_HANDLE);
        }
        const patchFile = fileOf(patchHandle);
        const oldFile = oldHandle >>> 0 === INVALID_HANDLE_VALUE ? null : fileOf(oldHandle);
        if (!patchFile || (oldHandle >>> 0 !== INVALID_HANDLE_VALUE && !oldFile))
        {
            return answer(thread, ERROR_INVALID_HANDLE);
        }
        const patch = fromHandle(patchFile);
        const old = oldFile ? fromHandle(oldFile) : null;
        const output = new ByteRange(guest.run);
        try
        {
            const result = await applyOnVolume(files, patch, old, flags, output, test,
                progressOf(progress, context, thread));
            report(api, result);
            if (target && result.code === 0 && result.bytes)
            {
                const stored = await store(target.node, result.bytes,
                    files.stat(target.path)?.size ?? 0);
                if (stored.written || !result.bytes.length)
                {
                    target.position = stored.written;
                }
                if (!stored.complete)
                {
                    return answer(thread, ERROR_DISK_FULL);
                }
                if (result.timestamp != null)
                {
                    files.setModified?.(target.path, result.timestamp * 1000);
                }
            }
            return answer(thread, result.code);
        }
        finally
        {
            output.dispose();
        }
    };

    /**
     * The ranges a signature is taken without, from the program's arrays.
     *
     * @param {number} ignoreCount @param {number} ignoreArray
     * @param {number} retainCount @param {number} retainArray
     */
    const rangesOf = (ignoreCount, ignoreArray, retainCount, retainArray)=>{
        const ignore = [];
        for (let i = 0; i < ignoreCount; i++)
        {
            const at = ignoreArray + i * IGNORE_RANGE_SIZE;
            ignore.push({ offset: guest.u32(at), length: guest.u32(at + 4) });
        }
        const retain = [];
        for (let i = 0; i < retainCount; i++)
        {
            const at = retainArray + i * RETAIN_RANGE_SIZE;
            retain.push({ offset: guest.u32(at), length: guest.u32(at + 4) });
        }
        return { ignore, retain };
    };

    /** @param {number[]} args */
    const digestFor = args=>{
        const [flags, , ignoreCount, ignoreArray, retainCount, retainArray] = args;
        const { ignore, retain } = rangesOf(ignoreCount >>> 0, ignoreArray,
            retainCount >>> 0, retainArray);
        return new PatchDigest(ignore.concat(retain),
            (flags & PATCH_OPTION.SIGNATURE_MD5) !== 0 ? createMd5() : undefined);
    };

    /**
     * @param {string} api @param {string | null} signature
     * @param {number[]} args @param {boolean} wide @param {any} thread
     */
    const sign = (api, signature, args, wide, thread)=>{
        const [flags, , , , , , size, buffer] = args;
        if (signature === null)
        {
            host.divergence?.(api, 'the signature of a normalised 32-bit PE image');
            return answer(thread, ERROR_CALL_NOT_IMPLEMENTED);
        }
        const need = (flags & PATCH_OPTION.SIGNATURE_MD5) !== 0 ? SIGNATURE_LENGTH.md5
            : SIGNATURE_LENGTH.crc;
        if ((size >>> 0) < need)
        {
            return answer(thread, ERROR_INSUFFICIENT_BUFFER);
        }
        guest.setText(buffer, signature, wide);
        return 1;
    };

    /**
     * @param {string} api @param {any} node @param {number} size
     * @param {number[]} args @param {boolean} wide @param {any} thread
     */
    const signFile = async(api, node, size, args, wide, thread)=>{
        const scratch = new ByteRange(guest.run);
        try
        {
            const file = { node, size };
            if ((args[0] & PE_FIXES) !== PE_FIXES && await pe32OnVolume(files, file, scratch))
            {
                return sign(api, null, args, wide, thread);
            }
            const digest = digestFor(args);
            await pieces(files, file, 0, size, bytes=>digest.update(bytes));
            return sign(api, digest.finish(), args, wide, thread);
        }
        catch (e){
            if (roomDenied(e) || e instanceof PatchError)
            {
                return answer(thread, e instanceof PatchError ? e.code : ERROR_NOT_ENOUGH_MEMORY);
            }
            throw e;
        }
        finally
        {
            scratch.dispose();
        }
    };

    /**
     * GetFilePatchSignatureA/W: the same, of a file by name.
     *
     * @param {string} api @param {(address: number) => string} readName
     * @param {number[]} args @param {boolean} wide
     */
    const signByName = async(api, readName, [name, ...rest], wide)=>{
        const thread = host.callerThread();
        const file = open(readName(name));
        if ('error' in file)
        {
            return answer(thread, file.error);
        }
        try
        {
            return await signFile(api, file.node, file.size, rest, wide, thread);
        }
        finally
        {
            files.close(file.node);
        }
    };

    /** @param {number} address */
    const nameA = address=>guest.cstr(address, MAX_NAME);
    /** @param {number} address */
    const nameW = address=>guest.wstr(address, MAX_NAME * 2);

    /**
     * ApplyPatchToFileByBuffers and its test: the patch and the old file in
     * the program's memory, the new file into a buffer it gave or one
     * VirtualAlloc makes for it to free.
     *
     * @param {string} api @param {number[]} args @param {boolean} test
     */
    const byBuffers = async(api, args, test)=>{
        const [patchAt, patchSize, oldAt, oldSize, newBufferAt, newBufferSize, newSizeAt,
            newTimeAt, flags, progress, context] = args;
        const thread = host.callerThread();
        /** @param {number} code */
        const fail = code=>answer(thread, code);
        const writes = !test && (flags & APPLY_OPTION.TEST_ONLY) === 0;
        if (writes && newBufferAt === 0)
        {
            return fail(ERROR_INVALID_PARAMETER);
        }
        const given = newBufferAt === 0 ? 0 : guest.ptr(newBufferAt);
        const capacity = given === 0 ? undefined : newBufferSize >>> 0;
        const storage = new ByteRange(guest.run);
        const output = new ByteRange(guest.run);
        try
        {
            const patch = new PatchRegion(guest, patchAt, patchSize >>> 0, storage);
            const old = oldAt === 0 ? null : new PatchRegion(guest, oldAt, oldSize >>> 0, storage);
            const result = await run(old, patch, flags, {
                headerOnly: test, progress, context, thread, capacity, newSizeAt, output,
            });
            report(api, result);
            if (result.code !== 0)
            {
                return fail(result.code);
            }
            if (writes && result.bytes)
            {
                let into = given;
                if (into === 0)
                {
                    into = host.virtualAlloc(Math.max(1, result.bytes.length));
                    if (into === 0)
                    {
                        return fail(ERROR_NOT_ENOUGH_MEMORY);
                    }
                    guest.setPtr(newBufferAt, into);
                }
                guest.setBytes(into, result.bytes);
            }
            if (newTimeAt !== 0)
            {
                writeFileTime(newTimeAt, result.timestamp);
            }
            return 1;
        }
        catch (e){
            if (roomDenied(e))
            {
                return fail(ERROR_NOT_ENOUGH_MEMORY);
            }
            throw e;
        }
        finally
        {
            storage.dispose();
            output.dispose();
        }
    };

    return {
        ApplyPatchToFileA: {
            sig: 'BOOL ApplyPatchToFileA(LPCSTR, LPCSTR, LPCSTR, ULONG)',
            /** @param {number[]} args */
            handler: args=>byName('ApplyPatchToFileA', nameA, [...args, 0, 0], false),
        },
        ApplyPatchToFileW: {
            sig: 'BOOL ApplyPatchToFileW(LPCWSTR, LPCWSTR, LPCWSTR, ULONG)',
            /** @param {number[]} args */
            handler: args=>byName('ApplyPatchToFileW', nameW, [...args, 0, 0], false),
        },
        ApplyPatchToFileExA: {
            sig: 'BOOL ApplyPatchToFileExA(LPCSTR, LPCSTR, LPCSTR, ULONG, '
                + 'PPATCH_PROGRESS_CALLBACK, PVOID)',
            /** @param {number[]} args */
            handler: args=>byName('ApplyPatchToFileExA', nameA, args, false),
        },
        ApplyPatchToFileExW: {
            sig: 'BOOL ApplyPatchToFileExW(LPCSTR, LPCSTR, LPCSTR, ULONG, '
                + 'PPATCH_PROGRESS_CALLBACK, PVOID)',
            argBytes: 24,
            /** @param {number[]} args */
            handler: args=>byName('ApplyPatchToFileExW', nameW, args, false),
        },
        ApplyPatchToFileByHandles: {
            sig: 'BOOL ApplyPatchToFileByHandles(HANDLE, HANDLE, HANDLE, ULONG)',
            /** @param {number[]} args */
            handler: args=>byHandles('ApplyPatchToFileByHandles', [...args, 0, 0], false),
        },
        ApplyPatchToFileByHandlesEx: {
            sig: 'BOOL ApplyPatchToFileByHandlesEx(HANDLE, HANDLE, HANDLE, ULONG, '
                + 'PPATCH_PROGRESS_CALLBACK, PVOID)',
            /** @param {number[]} args */
            handler: args=>byHandles('ApplyPatchToFileByHandlesEx', args, false),
        },
        ApplyPatchToFileByBuffers: {
            sig: 'BOOL ApplyPatchToFileByBuffers(PBYTE, ULONG, PBYTE, ULONG, PBYTE *, ULONG, '
                + 'ULONG *, FILETIME *, ULONG, PPATCH_PROGRESS_CALLBACK, PVOID)',
            /** @param {number[]} args */
            handler: args=>byBuffers('ApplyPatchToFileByBuffers', args, false),
        },
        TestApplyPatchToFileA: {
            sig: 'BOOL TestApplyPatchToFileA(LPCSTR, LPCSTR, ULONG)',
            /** @param {number[]} args */
            handler: ([patch, old, flags])=>
                byName('TestApplyPatchToFileA', nameA, [patch, old, 0, flags, 0, 0], true),
        },
        TestApplyPatchToFileW: {
            sig: 'BOOL TestApplyPatchToFileW(LPCWSTR, LPCWSTR, ULONG)',
            /** @param {number[]} args */
            handler: ([patch, old, flags])=>
                byName('TestApplyPatchToFileW', nameW, [patch, old, 0, flags, 0, 0], true),
        },
        TestApplyPatchToFileByHandles: {
            sig: 'BOOL TestApplyPatchToFileByHandles(HANDLE, HANDLE, ULONG)',
            /** @param {number[]} args */
            handler: ([patch, old, flags])=>byHandles('TestApplyPatchToFileByHandles',
                [patch, old, INVALID_HANDLE_VALUE, flags, 0, 0], true),
        },
        TestApplyPatchToFileByBuffers: {
            sig: 'BOOL TestApplyPatchToFileByBuffers(PBYTE, ULONG, PBYTE, ULONG, ULONG *, ULONG)',
            /** @param {number[]} args */
            handler: ([patch, patchSize, old, oldSize, newSize, flags])=>
                byBuffers('TestApplyPatchToFileByBuffers',
                    [patch, patchSize, old, oldSize, 0, 0, newSize, 0, flags, 0, 0], true),
        },
        GetFilePatchSignatureA: {
            sig: 'BOOL GetFilePatchSignatureA(LPCSTR, ULONG, PVOID, ULONG, PPATCH_IGNORE_RANGE, '
                + 'ULONG, PPATCH_RETAIN_RANGE, ULONG, LPSTR)',
            /** @param {number[]} args */
            handler: args=>signByName('GetFilePatchSignatureA', nameA, args, false),
        },
        GetFilePatchSignatureW: {
            sig: 'BOOL GetFilePatchSignatureW(LPCWSTR FileName, ULONG OptionFlags, '
                + 'PVOID OptionData, ULONG IgnoreRangeCount, '
                + 'PPATCH_IGNORE_RANGE IgnoreRangeArray, ULONG RetainRangeCount, '
                + 'PPATCH_RETAIN_RANGE RetainRangeArray, ULONG SignatureBufferSize, '
                + 'LPWSTR SignatureBuffer)',
            /** @param {number[]} args */
            handler: args=>signByName('GetFilePatchSignatureW', nameW, args, true),
        },
        GetFilePatchSignatureByHandle: {
            sig: 'BOOL GetFilePatchSignatureByHandle(HANDLE FileHandle, ULONG OptionFlags, '
                + 'PVOID OptionData, ULONG IgnoreRangeCount, '
                + 'PPATCH_IGNORE_RANGE IgnoreRangeArray, ULONG RetainRangeCount, '
                + 'PPATCH_RETAIN_RANGE RetainRangeArray, ULONG SignatureBufferSize, '
                + 'LPSTR SignatureBuffer)',
            /** @param {number[]} args */
            handler: async([handle, ...rest])=>{
                const thread = host.callerThread();
                const file = fileOf(handle);
                if (!file)
                {
                    return answer(thread, ERROR_INVALID_HANDLE);
                }
                return signFile('GetFilePatchSignatureByHandle', file.node,
                    files.stat(file.path)?.size ?? 0, rest, false, thread);
            },
        },
        GetFilePatchSignatureByBuffer: {
            sig: 'BOOL GetFilePatchSignatureByBuffer(PBYTE FileBufferWritable, ULONG FileSize, '
                + 'ULONG OptionFlags, PVOID OptionData, ULONG IgnoreRangeCount, '
                + 'PPATCH_IGNORE_RANGE IgnoreRangeArray, ULONG RetainRangeCount, '
                + 'PPATCH_RETAIN_RANGE RetainRangeArray, ULONG SignatureBufferSize, '
                + 'LPSTR SignatureBuffer)',
            /** @param {number[]} args */
            handler: ([address, size, ...rest])=>{
                const api = 'GetFilePatchSignatureByBuffer';
                const thread = host.callerThread();
                const length = size >>> 0;
                const tables = new ByteRange(guest.run);
                try
                {
                    const input = new PatchRegion(guest, address, length, tables);
                    if ((rest[0] & PE_FIXES) !== PE_FIXES && isPe32(input))
                    {
                        return sign(api, null, rest, false, thread);
                    }
                }
                catch (e){
                    if (roomDenied(e))
                    {
                        return answer(thread, ERROR_NOT_ENOUGH_MEMORY);
                    }
                    throw e;
                }
                finally
                {
                    tables.dispose();
                }
                const digest = digestFor(rest);
                guest.foldBytes(address, length, digestPart, digest);
                return sign(api, digest.finish(), rest, false, thread);
            },
        },
        /**
         * What it answers for each outcome is not known here, so it answers
         * the failure every outcome but success shares.
         */
        NormalizeFileForPatchSignature: {
            sig: 'INT NormalizeFileForPatchSignature(PVOID, ULONG, ULONG, PATCH_OPTION_DATA *, '
                + 'ULONG, ULONG, ULONG, PPATCH_IGNORE_RANGE, ULONG, PPATCH_RETAIN_RANGE)',
            handler: ()=>{
                host.divergence?.('NormalizeFileForPatchSignature', 'not implemented');
                host.setLastError(ERROR_CALL_NOT_IMPLEMENTED);
                return 0;
            },
        },
    };
}
