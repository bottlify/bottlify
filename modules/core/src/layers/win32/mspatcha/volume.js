/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** PA19 on a volume. No borrowed piece crosses a suspension or a callback. */

import { PeTables } from '../../loader/internal/pe.js';
import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { writeRange } from '../../../system/port.js';
import { readInOrder } from '../kernel32/vfs.js';
import { createLzxd, LzxError } from '../cabinet/lzx.js';
import { IncompleteHeader, PATCH_ERROR, PATCH_OPTION, PE_FIXES, PatchDigest, PatchError,
    checkPatchCrc, checkSelection, finishDecoded, finishPatch, oldRanges,
    readPatchFields, unmatched } from './pa19.js';

/** @typedef {{ node: any, size: number }} VolumeFile */
/** @typedef {import('./pa19.js').PatchHeader} Header */
/** @typedef {import('./pa19.js').OldFile} OldFile */
/** @typedef {import('./pa19.js').PatchResult} Result */

const ERROR_NOT_ENOUGH_MEMORY = 8;

/**
 * @param {any} files @param {VolumeFile} file @param {number} offset @param {number} size
 * @param {(bytes: Uint8Array) => void} take
 */
export async function pieces(files, file, offset, size, take){
    if (!size)
    {
        return;
    }
    let count = 0;
    if (files.readInto)
    {
        count = await readInOrder(files, file.node, offset, size, take);
    }
    else
    {
        // Standalone hosts with the older read-only adapter.
        while (count < size)
        {
            const length = Math.min(0x10000, size - count);
            const part = await files.read(file.node, offset + count, length);
            if (!part.length)
            {
                break;
            }
            take(part);
            count += part.length;
        }
    }
    if (count !== size)
    {
        throw new PatchError(PATCH_ERROR.CORRUPT, 'a patch input ended early');
    }
}

/**
 * Use an input immediately when contiguous. Only a split range needs joining.
 * @template T
 * @param {any} files @param {VolumeFile} file @param {number} size @param {ByteRange} scratch
 * @param {(bytes: Uint8Array) => T} use @param {number} [start]
 * @returns {Promise<T>}
 */
async function borrow(files, file, size, scratch, use, start = 0){
    let filled = 0;
    /** @type {T | undefined} */
    let result;
    await pieces(files, file, start, size, bytes=>{
        if (bytes.length === size)
        {
            result = use(bytes);
            return;
        }
        scratch.reserve(size);
        writeRange(scratch.bytes, filled, bytes);
        filled += bytes.length;
    });
    return filled || !size ? use(scratch.bytes.subarray(0, filled)) : /** @type {T} */ (result);
}

/** @param {any} files @param {VolumeFile} patch @param {ByteRange} scratch */
async function headerOf(files, patch, scratch){
    let size = Math.min(256, patch.size);
    for (;;)
    {
        try
        {
            return await borrow(files, patch, size, scratch,
                bytes=>readPatchFields(bytes, patch.size));
        }
        catch (e){
            if (!(e instanceof IncompleteHeader) || size === patch.size)
            {
                throw e;
            }
            size = Math.min(size * 2, patch.size);
        }
    }
}

/** @param {any} files @param {VolumeFile} patch @param {ByteRange} scratch */
async function checkedHeader(files, patch, scratch){
    let header;
    try
    {
        header = await headerOf(files, patch, scratch);
    }
    catch (e){
        if (e instanceof PatchError && e.code !== PATCH_ERROR.CORRUPT)
        {
            const digest = new PatchDigest([]);
            await pieces(files, patch, 0, patch.size, part=>digest.update(part));
            checkPatchCrc(digest.crc);
        }
        throw e;
    }
    const digest = new PatchDigest([]);
    await pieces(files, patch, 0, header.end, part=>digest.update(part));
    checkPatchCrc(digest.crc);
    return header;
}

/**
 * Each candidate may exempt different ranges. Digest every candidate of the
 * right size in the same pass, without constructing a zeroed reference.
 * @param {any} files @param {VolumeFile | null} old @param {Header} header
 * @param {ByteRange} scratch
 * @returns {Promise<OldFile | Result>}
 */
async function select(files, old, header, scratch){
    const size = old?.size ?? 0;
    const candidates = header.oldFiles.filter(file=>file.size === size)
        .map(file=>({ file, digest: new PatchDigest(oldRanges(file)) }));
    if (old && candidates.length)
    {
        await pieces(files, old, 0, size, part=>{
            for (const candidate of candidates)
            {
                candidate.digest.update(part);
            }
        });
    }
    const match = candidates.find(({ file, digest })=>file.crc === digest.crc);
    if (match)
    {
        return match.file;
    }
    const pe = !!old && candidates.length > 0 && (header.flags & PE_FIXES) !== PE_FIXES
        && await pe32OnVolume(files, old, scratch);
    return unmatched(header, pe);
}

/**
 * LZXD prefixes each chunk with a two-byte size. Pass contiguous chunks
 * directly and reuse a single Cellar placement for split ones (at most 65535
 * bytes), including splits in the two-byte size.
 * @param {ReturnType<typeof createLzxd>} decoder @param {ByteRange} scratch
 */
function chunks(decoder, scratch){
    let low = -1;
    let size = -1;
    let filled = 0;
    /** @param {Uint8Array} part */
    return part=>{
        let at = 0;
        while (!decoder.done && at < part.length)
        {
            if (size < 0)
            {
                if (low < 0)
                {
                    low = part[at++];
                }
                if (at === part.length)
                {
                    return;
                }
                size = low | part[at++] << 8;
                low = -1;
            }
            const count = Math.min(size - filled, part.length - at);
            if (count === size)
            {
                decoder.push(part.subarray(at, at + size));
            }
            else
            {
                scratch.reserve(size);
                writeRange(scratch.bytes, filled, part.subarray(at, at + count));
                filled += count;
                if (filled < size)
                {
                    return;
                }
                decoder.push(scratch.bytes.subarray(0, size));
            }
            at += count;
            filled = 0;
            size = -1;
        }
    };
}

/** @param {any} files @param {VolumeFile} input @param {number} start
 * @param {number} size @param {ByteRange} storage */
async function keep(files, input, start, size, storage){
    storage.reserve(size);
    let at = 0;
    await pieces(files, input, start, size, part=>{
        writeRange(storage.bytes, at, part);
        at += part.length;
    });
    return storage.bytes.subarray(0, size);
}

/**
 * @param {any} files @param {VolumeFile} patch @param {VolumeFile | null} old
 * @param {number} flags @param {ByteRange} output @param {boolean} test
 * @param {((done: number, size: number) => Promise<boolean>) | null} notify
 * @returns {Promise<Result>}
 */
export async function applyOnVolume(files, patch, old, flags, output, test, notify){
    const scratch = new ByteRange(output.run);
    const history = new ByteRange(output.run);
    try
    {
        const header = await checkedHeader(files, patch, scratch);
        const file = await select(files, old, header, scratch);
        if ('code' in file)
        {
            return file;
        }
        const { newSize: size, timestamp } = header;
        const error = checkSelection(header, file, flags);
        if (error || test)
        {
            return error ?? { code: 0, size, timestamp };
        }
        const { streamStart, streamSize } = file;
        const present = streamStart + streamSize <= patch.size;
        // A guest callback can replace both inputs. Freeze only the chosen
        // stream and its history across it. Without a callback, a small
        // delta can also be held to borrow a much larger reference in place.
        const hold = notify || (old && streamSize <= 0x10000 && streamSize < old.size);
        const stream = present && hold
            ? await keep(files, patch, streamStart, streamSize, scratch) : null;
        if (!notify && stream && streamSize && old)
        {
            return await borrow(files, old, old.size, history,
                source=>finishPatch({ header, file, source, stream, size, timestamp },
                    flags, output));
        }
        // Only a matching LZXD stream needs a random-access reference.
        // Streamless copies without retained ranges go straight to output.
        const straight = !streamSize && !file.retain.length && file.size === size;
        const source = old && present
            ? await keep(files, old, 0, old.size, straight ? output : history) : history.bytes;
        const cancelled = { code: 1223, size, timestamp };
        if (notify && !(await notify(0, size)))
        {
            return cancelled;
        }
        let result;
        if (present && straight)
        {
            result = finishDecoded(header, file, source, flags, source);
        }
        else if (!present || stream)
        {
            result = finishPatch({ header, file, source, stream, size, timestamp }, flags, output);
        }
        else if (!streamSize)
        {
            result = finishPatch({ header, file, source, stream: scratch.bytes.subarray(0, 0),
                size, timestamp }, flags, output);
        }
        else
        {
            output.reserve(size);
            const decoder = createLzxd(source, size, {
                large: (header.flags & PATCH_OPTION.USE_LZX_LARGE) !== 0,
                clear: oldRanges(file), into: output.bytes.subarray(0, size),
            });
            await pieces(files, patch, streamStart, streamSize, chunks(decoder, scratch));
            result = finishDecoded(header, file, source, flags, decoder.finish());
        }
        if (notify && !result.code && !(await notify(size, size)))
        {
            return cancelled;
        }
        return result;
    }
    catch (e){
        if (roomDenied(e))
        {
            return { code: ERROR_NOT_ENOUGH_MEMORY };
        }
        if (e instanceof PatchError || e instanceof LzxError)
        {
            return { code: e instanceof PatchError ? e.code : PATCH_ERROR.DECODE_FAILURE,
                reason: e.message };
        }
        throw e;
    }
    finally
    {
        history.dispose();
        scratch.dispose();
    }
}

/**
 * Probe PE32 from the DOS header, the COFF header and the table windows.
 * Consume each inside its lease. Propagate volume errors.
 * @param {any} files @param {VolumeFile} file @param {ByteRange} scratch
 */
export async function pe32OnVolume(files, file, scratch){
    if (file.size < 0xf8)
    {
        return false;
    }
    const at = await borrow(files, file, 0x40, scratch, dos=>
        dos[0] === 0x4d && dos[1] === 0x5a
            ? new DataView(dos.buffer, dos.byteOffset, dos.byteLength).getUint32(60, true) : -1);
    if (at < 0 || at + 0xf8 > file.size)
    {
        return false;
    }
    const tables = await borrow(files, file, Math.min(PeTables.prefix, file.size - at),
        scratch, head=>{
            try
            {
                return new PeTables(new DataView(head.buffer, head.byteOffset, head.byteLength),
                    at, false);
            }
            catch {
                return null;
            }
        }, at);
    if (!tables)
    {
        return false;
    }
    while (tables.length)
    {
        if (tables.offset + tables.length > file.size)
        {
            return false;
        }
        await borrow(files, file, tables.length, scratch, bytes=>tables.take(bytes), tables.offset);
    }
    try
    {
        tables.finish();
        return true;
    }
    catch {
        return false;
    }
}
