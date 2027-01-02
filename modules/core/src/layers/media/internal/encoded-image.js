/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferReaching } from '@bottlify/cellar';
import { ByteOwner } from '../../../system/byte-range.js';
import { writeRange } from '../../../system/port.js';

/**
 * One decoder and its clones share the retained ranges. Keep their links
 * in the run too. A probe only validates bytes during the current call.
 */
export class ImageBytes extends ByteOwner {
    /** @param {import('../../../system/byte-range.js').ByteRun} [run]
     * @param {boolean} [probe] */
    constructor(run, probe = false){
        super(run);
        this.probe = probe;
        this.head = -1;
        this.users = 1;
    }

    /** @param {number} length */
    allocate(length){
        const { run } = this;
        if (!run || !length)
        {
            return new Uint8Array(length);
        }
        const at = run.place(length + 8, { name: 'image' });
        try
        {
            const buffer = bufferReaching(run.memory, at + 8 + length);
            const bytes = new Uint8Array(buffer, at + 8, length);
            new DataView(buffer, at, 8).setFloat64(0, this.head, true);
            this.head = at;
            this.attach();
            return bytes;
        }
        catch (e){
            run.give(at);
            throw e;
        }
    }

    retain(){
        this.users++;
    }

    release(){
        if (--this.users === 0)
        {
            this.dispose();
        }
    }

    dispose(){
        this.detach();
        this.rewind(-1);
    }

    /** @param {number} mark  head before decoding a temporary plane */
    rewind(mark){
        if (!this.run)
        {
            return;
        }
        while (this.head !== mark && this.head >= 0)
        {
            const at = this.head;
            const buffer = bufferReaching(this.run.memory, at + 8);
            const next = new DataView(buffer, at, 8).getFloat64(0, true);
            this.run.give(at);
            this.head = next;
        }
    }
}

/** @typedef {Pick<ImageBytes, 'allocate'> & {probe?: boolean, run?: ImageBytes['run']}} ImageSink */

/**
 * The caller may overwrite the source as soon as Initialize returns.
 * Keep just the immutable encoded payload of each distinct adjacent image.
 * @param {Uint8Array} image @param {Uint8Array} [previous]
 * @param {ImageSink} [storage]
 * @returns {Uint8Array}
 */
export function encodedImage(image, previous, storage){
    if (storage?.probe)
    {
        return image;
    }
    if (previous && previous.length === image.length)
    {
        let i = 0;
        while (i < image.length && image[i] === previous[i])
        {
            i++;
        }
        if (i === image.length)
        {
            return previous;
        }
    }
    const kept = storage?.allocate(image.length) ?? new Uint8Array(image.length);
    writeRange(kept, 0, image);
    return kept;
}

/** @typedef {Pick<ImageBytes, 'allocate'> | Uint8Array} PixelTarget */

/** @param {number} size @param {PixelTarget} [target] */
export function pixelBytes(size, target){
    const out = target instanceof Uint8Array ? target
        : target ? target.allocate(size) : new Uint8Array(size);
    if (out.length !== size)
    {
        throw new RangeError('wrong size for a decoded plane');
    }
    return out;
}

/**
 * Decode into the final plane. When expanding, put packed input at its end
 * and consume complete pixels or rows before writing them from the front.
 * For a narrower output the larger native representation is temporary.
 */
export class PixelPlane {
    /** @param {PixelTarget} [target] */
    constructor(target){
        this.target = target;
        /** @type {Uint8Array | undefined} */
        this.output = undefined;
    }

    /** @param {number} native @param {number} [size] */
    input(native, size = native){
        const out = pixelBytes(size, this.target);
        this.output = out;
        return native === size ? out : native < size ? out.subarray(size - native)
            : new Uint8Array(native);
    }

    get pixels(){
        if (!this.output)
        {
            throw new Error('no decoded plane');
        }
        return this.output;
    }
}
