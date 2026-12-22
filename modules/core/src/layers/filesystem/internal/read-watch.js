/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The arrays a volume's `read` answers, by who asked: what a run under
 * observation (`AppOptions.watchFileReads`) still takes out of the volume
 * rather than reading where it lies. A volume not watched is not wrapped.
 */

/** The frames a caller is named by, nearest first. */
const FRAMES = 3;

/** A frame of the reading itself, where the build keeps files apart. */
const READING = /read-watch\.js|kernel32\/vfs\.js|filesystem\/module\.js/;

/** Who asks, as `reader (file:line) < its caller`; null where only the reading is left on the stack. */
function callerNow(){
    const frames = String(new Error().stack ?? '').split('\n').map(line=>line.trim())
        .filter(line=>/:\d+/.test(line) && !READING.test(line));
    return frames.length === 0 ? null : frames.slice(0, FRAMES)
        .map(line=>line.replace(/^at /, '').replace(/(?:file|https?):\/\/\S*?\/src\//, ''))
        .join(' < ');
}

/**
 * @param {(handle: any, length: number) => Uint8Array} read
 */
export function watchReads(read){
    /** @type {Map<string, { reads: number, bytes: number, largest: number }>} */
    const callers = new Map();
    /** Who missed a block on a handle: the read made again answers them. @type {WeakMap<object, string>} */
    const missed = new WeakMap();
    return {
        /** @param {any} handle @param {number} length */
        read(handle, length){
            const caller = missed.get(handle) ?? callerNow() ?? 'not known';
            missed.delete(handle);
            let bytes;
            try
            {
                bytes = read(handle, length);
            }
            catch (e){
                missed.set(handle, caller);
                throw e;
            }
            const seen = callers.get(caller) ?? { reads: 0, bytes: 0, largest: 0 };
            seen.reads++;
            seen.bytes += bytes.length;
            seen.largest = Math.max(seen.largest, bytes.length);
            callers.set(caller, seen);
            return bytes;
        },
        /** The callers, the most bytes first, and what they come to. */
        diagnostics(){
            const list = [...callers].map(([caller, seen])=>({ caller, ...seen }))
                .sort((left, right)=>right.bytes - left.bytes);
            return { reads: list.reduce((sum, one)=>sum + one.reads, 0),
                bytes: list.reduce((sum, one)=>sum + one.bytes, 0), callers: list };
        },
    };
}
