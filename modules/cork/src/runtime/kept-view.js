/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * kept-view - a view of a memory a batch reads through, the next batch's too where it asks for
 * the same: a memory's buffer is one object until it grows. Let go of with the workspace, or
 * the memory would live as long as the thread.
 */

import { atWorkspaceEnd } from '../emit/workspace.js';

/** @template {Uint8Array | Int32Array | Uint32Array} View */
export class KeptView {
    /** @type {View | null} */
    #view = null;
    #make;

    /** @param {(buffer: ArrayBufferLike, at: number, length: number) => View} make */
    constructor(make){
        this.#make = make;
        atWorkspaceEnd(()=>{
            this.#view = null;
        });
    }

    /** @param {ArrayBufferLike} buffer @param {number} at @param {number} length  its elements
     * @returns {View} */
    of(buffer, at, length){
        const view = this.#view;
        return view !== null && view.buffer === buffer && view.byteOffset === at
            && view.length === length ? view : this.#view = this.#make(buffer, at, length);
    }
}

/** @param {ArrayBufferLike} buffer @param {number} at @param {number} length */
export const bytesAt = (buffer, at, length)=>new Uint8Array(buffer, at, length);
/** @param {ArrayBufferLike} buffer @param {number} at @param {number} length */
export const wordsAt = (buffer, at, length)=>new Int32Array(buffer, at, length);
