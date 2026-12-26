/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a texture's level is apart from its bytes, each kind kept once: a program's thousands of
 * levels are of some hundreds of kinds, and a level nobody works with is the number of its kind
 * and a few flags (`objects.js` `TextureLevels`).
 */

/** Past so many kinds a level of another stays an object of its own. */
const MOST = 1 << 16;

/** @typedef {import('./objects.js').TextureLevel} TextureLevel */

/** One kind, its fields a level's of the same names. */
export class LevelShape {
    /** @param {TextureLevel} level */
    constructor(level){
        this.width = level.width;
        this.height = level.height;
        this.depth = level.depth;
        this.internalFormat = level.internalFormat;
        this.border = level.border;
        this.baseFormat = level.baseFormat;
        this.sized = level.sized;
        this.compressedFormat = level.compressedFormat;
        this.compressedBytes = level.compressedBytes;
        /** The next kind of the same hash, -1 for none. */
        this.next = -1;
    }

    /** @param {TextureLevel} level */
    is(level){
        return this.width === level.width && this.height === level.height
            && this.internalFormat === level.internalFormat && this.depth === level.depth
            && this.border === level.border && this.baseFormat === level.baseFormat
            && this.sized === level.sized && this.compressedFormat === level.compressedFormat
            && this.compressedBytes === level.compressedBytes;
    }
}

/** @type {LevelShape[]} */
const shapes = [];
/** The last kind of each hash. */
const heads = new Int32Array(1 << 10).fill(-1);

/** @param {number} index @returns {LevelShape} */
export const shapeAt = index=>shapes[index];

/**
 * The number of a level's kind; -1 where there are too many to keep one more.
 *
 * @param {TextureLevel} level
 */
export function shapeIndexOf(level){
    let hash = Math.imul(level.width, 31) + level.height | 0;
    hash = Math.imul(hash, 31) + level.internalFormat | 0;
    hash = Math.imul(hash ^ hash >>> 15, 0x9e3779b1) >>> 22;
    for (let index = heads[hash]; index >= 0; index = shapes[index].next)
    {
        if (shapes[index].is(level))
        {
            return index;
        }
    }
    if (shapes.length === MOST)
    {
        return -1;
    }
    const shape = new LevelShape(level);
    shape.next = heads[hash];
    heads[hash] = shapes.length;
    shapes.push(shape);
    return heads[hash];
}
