/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { ERROR_DISK_FULL, writeAt } from '../kernel32/vfs.js';

/** What a write that took part of its bytes answers. */
const ERROR_WRITE_FAULT = 29;

/** Unwinds a read whose output the volume took no more of. */
const REFUSED = Symbol('refused');

/** @typedef {import('../kernel32/vfs.js').Writer} Writer */
/** @typedef {Writer & { close: (node: any) => void, remove: (path: string) => unknown }} PourVolume */

/**
 * Bytes written at an offset, and Windows' code for how it went: 0, the disk
 * full, or a write fault where some of them were taken.
 *
 * @param {Writer} files @param {any} node @param {number} at @param {Uint8Array} bytes
 */
export function storeAt(files, node, at, bytes){
    const taken = writeAt(files, node, at, bytes);
    return taken === bytes.length ? 0 : taken === 0 ? ERROR_DISK_FULL : ERROR_WRITE_FAULT;
}

/**
 * How a pour went: the bytes written, the code of the write that stopped it (0
 * for none), and what `pour` answered, null where it was stopped.
 *
 * @template T
 * @typedef {{ written: number, error: number, read: T | null }} Poured
 */

/**
 * An open file written from its start with the pieces `pour` hands on, none
 * kept, then closed; the first write not taken whole stops it. Stopped, or its
 * read failed, the file `discard` names goes. Answers at once where `pour` does.
 *
 * @template T @param {PourVolume} files @param {any} node
 * @param {(take: (bytes: Uint8Array) => void) => T | Promise<T>} pour
 * @param {string} [discard] @returns {Poured<T> | Promise<Poured<T>>}
 */
export function pourFile(files, node, pour, discard){
    let written = 0;
    let error = 0;
    let whole = false;
    let waits = false;
    /** @param {Uint8Array} bytes */
    const take = bytes=>{
        error = storeAt(files, node, written, bytes);
        if (error !== 0)
        {
            throw REFUSED;
        }
        written += bytes.length;
    };
    /** @param {T} read @returns {Poured<T>} */
    const poured = read=>{
        whole = true;
        return { written, error, read };
    };
    /** @param {unknown} e @returns {Poured<T>} */
    const stopped = e=>{
        if (e !== REFUSED)
        {
            throw e;
        }
        return { written, error, read: null };
    };
    const finish = ()=>{
        files.close(node);
        if (!whole && discard !== undefined)
        {
            files.remove(discard);
        }
    };
    try
    {
        const read = pour(take);
        if (read instanceof Promise)
        {
            waits = true;
            return read.then(poured).catch(stopped).finally(finish);
        }
        return poured(read);
    }
    catch (e){
        return stopped(e);
    }
    finally
    {
        if (!waits)
        {
            finish();
        }
    }
}
