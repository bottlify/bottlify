/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The uploads of one submit: their copies, and the buffers their texels lie in, kept until the
 * device has answered that it took the submit. One it refused is refused whole, whatever was
 * wrong with a single copy, and the textures of all would stay empty for the run: the copies are
 * made again out of the same buffers, each in a submit of its own (`uploads.js`).
 */

/**
 * A copy to make, or with `columns` the pass that makes `blocks` of the texels
 * (`block-encoder.js`) before the copy after it.
 *
 * @typedef {{ columns: number, rows: number, blocks: any,
 *     source: { buffer: any, offset: number, bytesPerRow: number, rowsPerImage: number },
 *     destination: { texture: any, mipLevel: number, aspect: string,
 *         origin: { x: number, y: number, z: number } },
 *     size: { width: number, height: number, depthOrArrayLayers: number } }} Kept
 */

/** @returns {Kept} */
const emptyKept = ()=>({ columns: 0, rows: 0, blocks: null,
    source: { buffer: null, offset: 0, bytesPerRow: 0, rowsPerImage: 0 },
    destination: { texture: null, mipLevel: 0, aspect: 'all', origin: { x: 0, y: 0, z: 0 } },
    size: { width: 0, height: 0, depthOrArrayLayers: 1 } });

/** @typedef {{ buffer: any, bytes: Uint8Array, words: Uint32Array, mapped: boolean }} Staging */

/** One submit's uploads, filled again by a later one's. */
export class UploadBatch {
    /**
     * @param {(batch: UploadBatch, refused: any) => void} answered
     * @param {(buffer: any) => void} giveBack  takes each of `shared`
     */
    constructor(answered, giveBack){
        this.giveBack = giveBack;
        /** The first `kept` are this submit's. @type {Kept[]} */
        this.list = [];
        this.kept = 0;
        /** Written since the last submit, the last one open. @type {Staging[]} */
        this.stagings = [];
        /** Those of small uploads, given back to be written again. @type {any[]} */
        this.shared = [];
        /** Where the texels encoded become blocks, each upload's in turn, and those it outgrew.
         * @type {any[]} */
        this.encoded = [];
        /** Whether its copies are encoded in a frame, in their place among its draws. */
        this.framed = false;
        /** The submit's place among those made. */
        this.serial = 0;
        this.took = (/** @type {any} */ refused)=>answered(this, refused);
        this.unanswered = ()=>answered(this, null);
    }

    /** Whether nothing was uploaded by it. */
    get empty(){
        return this.kept === 0 && this.stagings.length === 0 && this.shared.length === 0;
    }

    /** The next kept one, to be filled. */
    keep(){
        if (this.kept === this.list.length)
        {
            this.list.push(emptyKept());
        }
        return this.list[this.kept++];
    }

    /** What was written is the GPU's to read: before any command that copies from it. */
    seal(){
        for (let k = 0; k < this.stagings.length; k++)
        {
            if (this.stagings[k].mapped)
            {
                this.stagings[k].mapped = false;
                this.stagings[k].buffer.unmap();
            }
        }
    }

    /** None kept, nothing they named held, and the buffers let go of. */
    letGo(){
        for (let k = 0; k < this.kept; k++)
        {
            const one = this.list[k];
            one.source.buffer = one.blocks = one.destination.texture = null;
        }
        this.kept = 0;
        for (let k = 0; k < this.stagings.length; k++)
        {
            this.stagings[k].buffer.destroy();
        }
        this.stagings.length = 0;
        while (this.shared.length > 0)
        {
            this.giveBack(this.shared.pop());
        }
        for (let k = 0; k < this.encoded.length; k++)
        {
            this.encoded[k].destroy();
        }
        this.encoded.length = 0;
        this.framed = false;
    }
}

/** @param {number} a @param {number} length @param {number} b @param {number} other */
const meet = (a, length, b, other)=>a < b + other && b < a + length;
/** @param {number} a @param {number} length @param {number} b @param {number} other */
const holds = (a, length, b, other)=>a <= b && a + length >= b + other;

/**
 * Whether the rectangles of two copies are to each other as `how` says, on each of their axes.
 *
 * @param {typeof meet} how @param {Kept} one @param {Kept} other
 */
const onEachAxis = (how, { destination: { origin: at }, size }, { destination, size: of })=>
    how(at.x, size.width, destination.origin.x, of.width)
    && how(at.y, size.height, destination.origin.y, of.height)
    && how(at.z, size.depthOrArrayLayers, destination.origin.z, of.depthOrArrayLayers);

/**
 * How a copy made later lies to an earlier one: over all of it, over some, or apart from it.
 *
 * @param {Kept} later @param {Kept} earlier
 * @returns {'all' | 'some' | null}
 */
export function liesOver(later, earlier){
    const [to, was] = [later.destination, earlier.destination];
    // A pass names no texture.
    if (to.texture !== was.texture || to.mipLevel !== was.mipLevel)
    {
        return null;
    }
    return onEachAxis(holds, later, earlier) ? 'all' : onEachAxis(meet, later, earlier) ? 'some'
        : null;
}

/** A copy in words, for whoever looks for what was wrong with it. @param {Kept} one */
export const saidOf = ({ source, destination: { texture, mipLevel, origin }, size })=>
    `the copy into "${texture.label ?? ''}" (${texture.format}), level ${mipLevel}, at ${
        origin.x},${origin.y},${origin.z}, of ${size.width}x${size.height}x${
        size.depthOrArrayLayers}, from offset ${source.offset}, ${
        source.bytesPerRow} bytes a row, ${source.rowsPerImage} rows an image, of a buffer of ${
        source.buffer.size} bytes`;
