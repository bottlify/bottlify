/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The images D3DX's texture loaders decoded, kept in the run's cache (the
 * `cache` layer's space handed in) rather than in this heap: a program that
 * makes a texture of the same file again - a level reloaded, a material
 * shared by many meshes, another process of the run - is given the levels
 * decoded the first time, read in place, and the file is not decoded again.
 * Cellar keeps a hit stable until the upload promise settles, even if
 * the name is dropped or replaced during a device call.
 *
 * A decode is named by a digest of the file's bytes and by what the loader
 * was asked (the size, levels, format, colour key and kind), and the body
 * carries both whole: the file's bytes, compared in place, tell two files
 * whose digests meet apart, and the later one is a miss. The header's
 * fixed-width words and level offsets are read on loan from Cellar.
 *
 * Only a decode is kept: levels the file holds as they go up (a DDS in the
 * format asked) are views of its bytes, which the next create reads again.
 */

import { contentName, fnv1aWord, guestContentName } from '../../../system/hash.js';
import { guestBytesEqual } from '../../../system/port.js';
import { struct } from '../../../system/layout.js';

export const D3DRTYPE_TEXTURE = 3;
export const D3DRTYPE_CUBETEXTURE = 5;
export const D3DRTYPE_VOLUMETEXTURE = 4;

/** @typedef {import('../../cache/module.js').CacheSpace} CacheSpace */
/** @typedef {Uint8Array | { fold: import('../../../system/port.js').FoldBytes,
 *     address: number, length: number }} Lookup */

/**
 * The levels a loader writes into the texture it makes, in the texture's
 * format: plain, or read in place where the run's cache keeps them.
 *
 * @typedef {Object} Decoded
 * @property {number[] | DataView} info  D3DXIMAGE_INFO's seven words for the file
 * @property {number} w @property {number} h
 * @property {number} depth  0 but for a volume
 * @property {number} count  levels
 * @property {number} target  the texture's D3DFORMAT
 * @property {boolean} cube
 * @property {(face: number, level: number) => Uint8Array} level
 *     bytes valid until the loader's upload promise settles
 */

/**
 * @typedef {Object} Plain
 * @property {number[]} info @property {number} w @property {number} h
 * @property {number} depth @property {number} count @property {number} target
 * @property {boolean} cube
 * @property {Uint8Array[][]} faces  each face's levels
 */

/**
 * Whether the bytes of `body` from `at` are `bytes`, compared in place.
 *
 * @param {Uint8Array} body @param {number} at @param {Lookup} bytes
 */
function holds(body, at, bytes){
    if (at + bytes.length > body.length)
    {
        return false;
    }
    if (!(bytes instanceof Uint8Array))
    {
        return guestBytesEqual(bytes.fold, bytes.address, body.subarray(at, at + bytes.length));
    }
    for (let i = 0; i < bytes.length; i++)
    {
        if (body[at + i] !== bytes[i])
        {
            return false;
        }
    }
    return true;
}

/** @param {Uint8Array} file @param {Uint8Array} level */
export function inFile(file, level){
    return level.buffer === file.buffer && level.byteOffset >= file.byteOffset
        && level.byteOffset + level.byteLength <= file.byteOffset + file.byteLength;
}

/**
 * Whether a plain decode holds anything but views of the file's bytes: what
 * is worth keeping.
 *
 * @param {Plain} plain @param {Uint8Array} file
 */
export function decodedFrom(plain, file){
    return plain.faces.some(levels=>levels.some(level=>!inFile(file, level)));
}

/** @typedef {{width: number, height: number, depth?: number, mips: number,
 *     format: number, colorKey: number, filter?: number, mipFilter?: number}} Request */
const FIELDS = /** @type {const} */ (['width', 'height', 'depth', 'mips', 'format', 'colorKey',
    'filter', 'mipFilter']);
export const INFO_WORDS = 7;
const VERSION = 0x32435844;
const HEADER = struct([
    ['info', 'u32', INFO_WORDS], ['version', 'u32'], ['file', 'u32'], ['kind', 'u32'],
    ['request', 'u32', FIELDS.length], ['width', 'u32'], ['height', 'u32'], ['depth', 'u32'],
    ['count', 'u32'], ['target', 'u32'],
]).at(4);
const ENTRY = 8;

/**
 * CacheSpace names are strings. Only the numeric digest is formatted. All
 * request words and the original file are compared on a hit.
 * @param {number} kind @param {Request} ask @param {Lookup} file @param {boolean} dib
 */
function keyOf(kind, ask, file, dib){
    const name = file instanceof Uint8Array ? contentName(file)
        : guestContentName(file.fold, file.address, file.length);
    let hash = fnv1aWord(kind);
    for (const field of FIELDS)
    {
        hash = fnv1aWord(ask[field] ?? 0, hash);
    }
    return `${dib ? 'dib/' : ''}${name}/${hash}`;
}

/**
 * The image's seven information words come first. The format version,
 * original size, request and result shape precede an offset/length pair
 * per level, then the original file and only the generated levels.
 * @param {CacheSpace} space
 */
export function createImageCache(space){
    /**
     * @param {number} kind @param {Request} ask @param {Uint8Array} file @param {Plain} plain
     * @param {boolean} [dib]
     */
    const keep = (kind, ask, file, plain, dib = false)=>{
        if (plain.info.length !== INFO_WORDS || plain.faces.length !== (plain.cube ? 6 : 1)
            || plain.cube !== (kind === D3DRTYPE_CUBETEXTURE) || !plain.count)
        {
            return false;
        }
        const start = HEADER.SIZE + ENTRY * plain.count * plain.faces.length;
        let size = start + file.length;
        for (const face of plain.faces)
        {
            if (face.length !== plain.count)
            {
                return false;
            }
            for (const level of face)
            {
                if (!inFile(file, level))
                {
                    size += level.length;
                }
            }
        }
        if (size > 0xffffffff)
        {
            return false;
        }
        return space.fill(keyOf(kind, ask, file, dib), size, body=>{
            const view = new DataView(body.buffer, body.byteOffset, start);
            for (let i = 0; i < INFO_WORDS; i++)
            {
                view.setUint32(HEADER.info + i * 4, plain.info[i], true);
            }
            view.setUint32(HEADER.version, VERSION, true);
            view.setUint32(HEADER.file, file.length, true);
            view.setUint32(HEADER.kind, kind, true);
            for (let i = 0; i < FIELDS.length; i++)
            {
                view.setUint32(HEADER.request + i * 4, ask[FIELDS[i]] ?? 0, true);
            }
            view.setUint32(HEADER.width, plain.w, true);
            view.setUint32(HEADER.height, plain.h, true);
            view.setUint32(HEADER.depth, plain.depth, true);
            view.setUint32(HEADER.count, plain.count, true);
            view.setUint32(HEADER.target, plain.target, true);
            body.set(file, start);
            let at = start + file.length;
            let index = HEADER.SIZE;
            for (const face of plain.faces)
            {
                for (const level of face)
                {
                    if (inFile(file, level))
                    {
                        view.setUint32(index, start + level.byteOffset - file.byteOffset, true);
                    }
                    else
                    {
                        view.setUint32(index, at, true);
                        body.set(level, at);
                        at += level.length;
                    }
                    view.setUint32(index + 4, level.length, true);
                    index += ENTRY;
                }
            }
        });
    };

    return {
        /**
         * A validated body on loan until the complete upload settles.
         * @param {number} kind @param {Request} ask @param {Lookup} file
         * @param {(plan: Decoded) => Promise<number>} upload
         * @param {boolean} [dib]
         */
        use(kind, ask, file, upload, dib = false){
            return space.with(keyOf(kind, ask, file, dib), body=>{
                if (body.length < HEADER.SIZE)
                {
                    return undefined;
                }
                const view = new DataView(body.buffer, body.byteOffset, body.length);
                if (view.getUint32(HEADER.version, true) !== VERSION
                    || view.getUint32(HEADER.file, true) !== file.length
                    || view.getUint32(HEADER.kind, true) !== kind)
                {
                    return undefined;
                }
                for (let i = 0; i < FIELDS.length; i++)
                {
                    const value = view.getUint32(HEADER.request + i * 4, true);
                    if (value !== ((ask[FIELDS[i]] ?? 0) >>> 0))
                    {
                        return undefined;
                    }
                }
                const count = view.getUint32(HEADER.count, true);
                const cube = kind === D3DRTYPE_CUBETEXTURE;
                const start = HEADER.SIZE + ENTRY * count * (cube ? 6 : 1);
                if (!count || !holds(body, start, file))
                {
                    return undefined;
                }
                const end = start + file.length;
                let next = end;
                for (let pos = HEADER.SIZE; pos < start; pos += ENTRY)
                {
                    const offset = view.getUint32(pos, true);
                    const size = view.getUint32(pos + 4, true);
                    if (offset >= start && offset + size <= end)
                    {
                        continue;
                    }
                    if (offset !== next || offset + size > body.length)
                    {
                        return undefined;
                    }
                    next += size;
                }
                if (next !== body.length)
                {
                    return undefined;
                }
                return upload({
                    info: view,
                    w: view.getUint32(HEADER.width, true), h: view.getUint32(HEADER.height, true),
                    depth: view.getUint32(HEADER.depth, true), count, cube,
                    target: view.getUint32(HEADER.target, true),
                    level: (face, level)=>{
                        const index = HEADER.SIZE + ENTRY * (face * count + level);
                        const offset = view.getUint32(index, true);
                        return body.subarray(offset, offset + view.getUint32(index + 4, true));
                    },
                });
            });
        },
        keep,
    };
}

/**
 * A plain decode as a loader reads it.
 *
 * @param {Plain} plain @returns {Decoded}
 */
export function plainDecoded(plain){
    const { faces, ...shape } = plain;
    return { ...shape, level: (face, level)=>faces[face][level] };
}
