/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { NoRoom, RoomRefused, bufferReaching } from '@bottlify/cellar';
import { writeRange } from './port.js';

/** How often room that others were first to is made again for one write. */
export const ROOM_TRIES = 16;

/** @param {unknown} error */
export function roomDenied(error){
    return error instanceof NoRoom || error instanceof RoomRefused;
}

/** @typedef {Pick<import('@bottlify/cellar').MemoryHandle, 'place' | 'give'
 *     | 'memory'> & Partial<Pick<import('@bottlify/cellar').MemoryHandle, 'grow'>>
 *     & {scope?: ByteScope}} ByteRun */

/**
 * Several processes can share a Cellar identity. Link live owners themselves,
 * once per owner, so a process can return its ranges before the thread leaves.
 */
class ByteScope {
    /** @type {ByteOwner | null} */
    first = null;
    closed = false;

    close(){
        this.closed = true;
        while (this.first)
        {
            this.first.dispose();
        }
    }
}

/** @param {ByteRun} run */
export function processBytes(run){
    const scope = new ByteScope();
    return {
        memory: run.memory, give: run.give, grow: run.grow, scope,
        /** @param {number} size */
        place(size){
            if (scope.closed)
            {
                throw new NoRoom('ended process', size, 'not-ready');
            }
            return run.place(size);
        },
    };
}

export class ByteOwner {
    /** @param {ByteRun} [run] */
    constructor(run){
        this.run = run;
        /** @type {ByteOwner | null} */
        this.before = null;
        /** @type {ByteOwner | null} */
        this.after = null;
    }

    attach(){
        const scope = this.run?.scope;
        if (scope && !this.before && scope.first !== this)
        {
            this.after = scope.first;
            if (this.after)
            {
                this.after.before = this;
            }
            scope.first = this;
        }
    }

    detach(){
        const scope = this.run?.scope;
        if (this.before)
        {
            this.before.after = this.after;
        }
        else if (scope?.first === this)
        {
            scope.first = this.after;
        }
        if (this.after)
        {
            this.after.before = this.before;
        }
        this.before = this.after = null;
    }

    dispose(){
        this.detach();
    }
}

/** @type {Uint8Array} */
const EMPTY = new Uint8Array(0);

/**
 * An object's contiguous bytes. The view borrows the placement until the
 * next growth or disposal. A missing or refused run
 * allocation must propagate, never spill into a private buffer.
 */
export class ByteRange extends ByteOwner {
    /** @param {ByteRun} [run] */
    constructor(run){
        super(run);
        this.bytes = EMPTY;
        this.used = 0;
        this.at = -1;
    }

    /**
     * A guest-owned range may never fall back to a host allocation. Empty
     * ranges still share the zero-length view and need no placement.
     * @param {number} size
     */
    reserveInRun(size){
        this.reserve(size);
    }

    /** @param {number} size */
    reserve(size){
        if (size <= this.bytes.length)
        {
            return;
        }
        const { run, at } = this;
        if (!run)
        {
            throw new NoRoom('guest bytes', size, 'not-ready');
        }
        if (run.grow && at >= 0 && size <= this.bytes.length * 4)
        {
            try
            {
                run.grow(at, size);
                this.bytes = new Uint8Array(bufferReaching(run.memory, at + size), at, size);
                return;
            }
            catch (e){
                if (!(e instanceof NoRoom))
                {
                    throw e;
                }
            }
        }
        const next = run.place(size);
        try
        {
            const bytes = new Uint8Array(bufferReaching(run.memory, next + size), next, size);
            if (this.used)
            {
                writeRange(bytes, 0, this.result());
            }
            if (at >= 0)
            {
                run.give(at);
            }
            this.bytes = bytes;
            this.at = next;
            this.attach();
        }
        catch (e){
            run.give(next);
            throw e;
        }
    }

    /** @param {Uint8Array} source */
    store(source){
        this.reserve(source.length);
        writeRange(this.bytes, 0, source);
        this.used = source.length;
        return this.result();
    }

    result(){
        return this.used === this.bytes.length ? this.bytes : this.bytes.subarray(0, this.used);
    }

    dispose(){
        this.detach();
        if (this.at >= 0)
        {
            this.run?.give(this.at);
            this.at = -1;
        }
        this.used = 0;
        this.bytes = EMPTY;
    }
}
