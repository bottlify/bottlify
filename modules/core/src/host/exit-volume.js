/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { PIECE_SIZE } from '../layers/filesystem/internal/memory-store.js';

/** @typedef {import('../layers/filesystem/internal/memory-store.js').FileContents} FileContents */

/**
 * An extent groups equal slices of consecutive backings. Holes take no space.
 * @typedef {{path: string, size: number, pieceSize?: number, count: number,
 *     extents: number[]}} Layout
 * @typedef {Map<ArrayBufferLike, number>} Backings
 * @typedef {{ path: string, bytes: Uint8Array, contents?: FileContents,
 *     read?: undefined }} VolumeFile
 * @typedef {{ path: string, size: number, contents?: FileContents,
 *     read: (offset?: number, length?: number) => Promise<Uint8Array> }} StoredFile
 */
const WIDTH = 5;

/**
 * @param {Backings} backings @param {number[]} extents @param {number} index
 * @param {Uint8Array | undefined | null} piece
 */
function record(backings, extents, index, piece){
    if (!piece)
    {
        return;
    }
    const { buffer, byteOffset, byteLength } = piece;
    let backing = backings.get(buffer);
    if (backing === undefined)
    {
        backing = backings.size;
        backings.set(buffer, backing);
    }
    const at = extents.length - WIDTH;
    if (at >= 0 && extents[at] + extents[at + 2] === index
        && extents[at + 1] + extents[at + 2] === backing
        && extents[at + 3] === byteOffset && extents[at + 4] === byteLength)
    {
        extents[at + 2]++;
        return;
    }
    extents.push(index, backing, 1, byteOffset, byteLength);
}

/** @param {Backings} backings @param {VolumeFile} file @returns {Layout} */
function describe(backings, file){
    /** @type {number[]} */
    const extents = [];
    const { contents, path } = file;
    if (!contents || contents.flat)
    {
        const bytes = contents?.flat ?? file.bytes;
        record(backings, extents, 0, bytes);
        return { path, size: contents?.size ?? bytes.length, count: 1, extents };
    }
    const { size, paged } = contents;
    const pieceSize = paged ? contents.pieceSize ?? PIECE_SIZE : contents.pieceSize;
    const count = paged ? paged.pieceCount ?? Math.ceil(size / (pieceSize ?? PIECE_SIZE))
        : contents.pieces.length;
    for (let i = 0; i < count; i++)
    {
        record(backings, extents, i, paged ? paged.piece(i) : contents.pieces[i]);
    }
    return { path, size, pieceSize, count, extents };
}

/**
 * A page-file read yields the export's own storage, which must outlive the run: every
 * snapshot is released, on a failure too, one read at once before the first await. What has
 * `read` (a session's own, or partly the bundle's still) is read last, a piece at a time.
 *
 * @param {(VolumeFile | StoredFile)[]} entries
 */
export async function exitVolume(entries){
    /** @type {Backings} */
    const backings = new Map();
    /** @type {Layout[]} */
    const files = [];
    /** @type {unknown[]} */
    const failures = [];
    try
    {
        for (let i = 0; i < entries.length; i++)
        {
            const file = entries[i];
            if (!file.read)
            {
                files[i] = describe(backings, file);
            }
        }
    }
    catch (e){
        failures.push(e);
    }
    for (const entry of entries)
    {
        try
        {
            if (!entry.read || failures.length)
            {
                entry.contents?.paged?.release();
            }
        }
        catch (e){
            failures.push(e);
        }
    }
    if (failures.length)
    {
        throw failures.length === 1 ? failures[0]
            : new AggregateError(failures, failures.map(e=>e instanceof Error
                ? e.message : String(e)).join(', '));
    }
    try
    {
        for (let i = 0; i < entries.length; i++)
        {
            const file = entries[i];
            if (!file.read)
            {
                continue;
            }
            const { path, size } = file;
            /** @type {number[]} */
            const extents = [];
            const count = Math.ceil(size / PIECE_SIZE);
            for (let index = 0; index < count; index++)
            {
                const at = index * PIECE_SIZE;
                record(backings, extents, index,
                    await file.read(at, Math.min(PIECE_SIZE, size - at)));
            }
            files[i] = { path, size, pieceSize: PIECE_SIZE, count, extents };
        }
    }
    finally
    {
        for (const file of entries)
        {
            if (file.read)
            {
                file.contents?.paged?.release();
            }
        }
    }
    return { files, buffers: [...backings.keys()] };
}

/**
 * @param {Layout[]} files @param {ArrayBufferLike[]} buffers
 * @returns {import('./messages.js').ExitFile[]}
 */
export function receivedVolume(files, buffers){
    return files.map(({ path, size, pieceSize, count, extents })=>{
        /** @type {(Uint8Array | null)[]} */
        const pieces = new Array(count).fill(null);
        for (let at = 0; at < extents.length; at += WIDTH)
        {
            const index = extents[at], backing = extents[at + 1], span = extents[at + 2];
            const offset = extents[at + 3], length = extents[at + 4];
            for (let n = 0; n < span; n++)
            {
                pieces[index + n] = new Uint8Array(buffers[backing + n], offset, length);
            }
        }
        return { path, size, pieceSize, pieces };
    });
}
