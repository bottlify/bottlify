/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { writeTextureFrom } from './uploadable.js';

/**
 * Texture upload, by the path that survives a paravirtualised driver chain.
 *
 * A direct write into a texture is spec-correct and raises no validation error,
 * and along a "VM -> translation -> driver" chain the bytes can still fail to
 * arrive: the texture then samples as empty, and nothing anywhere reports it.
 * The path that works is a staging buffer plus a buffer-to-texture copy, with
 * the rows repacked to the pitch alignment that copy demands. That is the
 * default for block-compressed formats, where the failure was observed, and is
 * available for any format.
 *
 * The other half of the same lesson: a "no error" from a graphics call is not a
 * report of success. Only reading pixels back proves anything.
 *
 * Row geometry is counted in blocks, never in pixels. A function that assumes
 * four bytes per pixel gives a confident wrong answer for every compressed
 * format -- the same arithmetic mistake that makes a diagnostic read of a
 * compressed texture report a false zero.
 */

/** `copyBufferToTexture` requires the source pitch to be a multiple of this. */
export const COPY_BYTES_PER_ROW_ALIGNMENT = 256;

/**
 * Block size by BC family (the part of the name before the first dash) or, for
 * the ETC2/EAC set, by the whole format name.
 *
 * @type {Record<string, number>}
 */
const COMPRESSED_BLOCK_BYTES = {
    bc1: 8,
    bc4: 8,
    bc2: 16,
    bc3: 16,
    bc5: 16,
    bc6h: 16,
    bc7: 16,
    'etc2-rgb8unorm': 8,
    'etc2-rgb8unorm-srgb': 8,
    'etc2-rgb8a1unorm': 8,
    'etc2-rgb8a1unorm-srgb': 8,
    'etc2-rgba8unorm': 16,
    'etc2-rgba8unorm-srgb': 16,
    'eac-r11unorm': 8,
    'eac-r11snorm': 8,
    'eac-rg11unorm': 16,
    'eac-rg11snorm': 16,
};

/** @type {Record<string, number>} */
const UNCOMPRESSED_PIXEL_BYTES = {
    r8unorm: 1,
    r8snorm: 1,
    r8uint: 1,
    r8sint: 1,
    r16uint: 2,
    r16sint: 2,
    r16float: 2,
    rg8unorm: 2,
    rg8snorm: 2,
    rg8uint: 2,
    rg8sint: 2,
    r32float: 4,
    r32uint: 4,
    r32sint: 4,
    rg16uint: 4,
    rg16sint: 4,
    rg16float: 4,
    rgba8unorm: 4,
    'rgba8unorm-srgb': 4,
    rgba8snorm: 4,
    rgba8uint: 4,
    rgba8sint: 4,
    bgra8unorm: 4,
    'bgra8unorm-srgb': 4,
    rgb10a2unorm: 4,
    rgb10a2uint: 4,
    rg11b10ufloat: 4,
    rgb9e5ufloat: 4,
    rg32float: 8,
    rg32uint: 8,
    rg32sint: 8,
    rgba16uint: 8,
    rgba16sint: 8,
    rgba16float: 8,
    rgba32float: 16,
    rgba32uint: 16,
    rgba32sint: 16,
    // texture-formats-tier1's sixteen-bit normalised formats.
    r16unorm: 2,
    r16snorm: 2,
    rg16unorm: 4,
    rg16snorm: 4,
    rgba16unorm: 8,
    rgba16snorm: 8,
};

/**
 * The colour formats core WebGPU -- no optional feature asked for -- filters
 * through a sampler, and blends into as a target (the specification's texture
 * format capabilities table). Every compressed format is filtered too, and
 * none is a target. What stands out is what is missing: the 32-bit floats,
 * which are filtered and blended only with `float32-filterable` and
 * `float32-blendable`, and the integer formats, which are neither.
 */
const FILTERABLE = new Set([
    'r8unorm', 'r8snorm', 'r16float', 'rg8unorm', 'rg8snorm', 'rg16float', 'rgba8unorm',
    'rgba8unorm-srgb', 'rgba8snorm', 'bgra8unorm', 'bgra8unorm-srgb', 'rgb10a2unorm',
    'rg11b10ufloat', 'rgba16float',
]);
const BLENDABLE = new Set([
    'r8unorm', 'r16float', 'rg8unorm', 'rg16float', 'rgba8unorm', 'rgba8unorm-srgb',
    'bgra8unorm', 'bgra8unorm-srgb', 'rgb10a2unorm', 'rgba16float',
]);

/**
 * @param {string} format  a WebGPU colour format
 * @returns {{ filterable: boolean, blendable: boolean }} what core WebGPU does with it
 */
export function formatTraits(format){
    return {
        filterable: FILTERABLE.has(format) || blockInfo(format).compressed,
        blendable: BLENDABLE.has(format),
    };
}

/**
 * @param {string} format
 * @returns {{ blockWidth: number, blockHeight: number, bytesPerBlock: number,
 *             compressed: boolean }}
 */
export function blockInfo(format){
    let info = blockInfos.get(format);
    if (info === undefined)
    {
        info = Object.freeze(blockInfoOf(format));
        blockInfos.set(format, info);
    }
    return info;
}

/** `blockInfo`'s answers by format, each made once: an upload asks for one. */
const blockInfos = new Map();

/** @param {string} format */
function blockInfoOf(format){
    const astc = /^astc-(\d+)x(\d+)-/.exec(format);
    if (astc)
    {
        // Every ASTC block is 16 bytes; only the footprint changes.
        return {
            blockWidth: Number(astc[1]),
            blockHeight: Number(astc[2]),
            bytesPerBlock: 16,
            compressed: true,
        };
    }
    const bytes = COMPRESSED_BLOCK_BYTES[format.split('-')[0]] || COMPRESSED_BLOCK_BYTES[format];
    if (bytes)
    {
        return { blockWidth: 4, blockHeight: 4, bytesPerBlock: bytes, compressed: true };
    }
    const pixel = UNCOMPRESSED_PIXEL_BYTES[format];
    if (!pixel)
    {
        throw new Error(`Unknown format "${format}": cannot compute its row pitch`);
    }
    return { blockWidth: 1, blockHeight: 1, bytesPerBlock: pixel, compressed: false };
}

/**
 * Write rows into the freshly mapped (zeroed) staging buffer. Nothing
 * else owns the packed image, even while the upload is being prepared.
 *
 * @param {Uint8Array} packed
 * @param {Uint8Array} data
 * @param {{ rows: number, bytesPerRow: number, alignedBytesPerRow: number,
 *           offset?: number }} layout
 */
export function repackRows(packed, data, layout){
    const offset = layout.offset === undefined ? 0 : layout.offset;
    if (layout.bytesPerRow === layout.alignedBytesPerRow)
    {
        const length = layout.rows * layout.bytesPerRow;
        packed.set(offset === 0 && length === data.byteLength ? data
            : data.subarray(offset, offset + length));
        return;
    }
    for (let row = 0; row < layout.rows; row++)
    {
        const from = offset + row * layout.bytesPerRow;
        packed.set(data.subarray(from, from + layout.bytesPerRow), row * layout.alignedBytesPerRow);
    }
}

/**
 * @param {Object} options
 * @param {import('../contract.js').GpuDeviceLike} options.device
 * @param {import('../contract.js').GpuQueueLike} options.queue
 * @param {(source: any, destination: any, size: any)=>void} options.encodeCopy
 * @param {number} [options.stagingUsage]
 * @param {(record: any)=>void} [options.onUpload]  told each upload, its record filled again by
 *     the next
 * @returns {(request: any)=>void}
 */
export function createTextureUploader(options){
    // One of each a queue write is given, filled again by every upload: a queue copies
    // what it is handed before it returns, and a level's load makes thousands.
    const origin = { x: 0, y: 0, z: 0 };
    const destination = { texture: /** @type {any} */ (null), mipLevel: 0, origin,
        aspect: /** @type {const} */ ('all') };
    const size = { width: 0, height: 0, depthOrArrayLayers: 1 };
    const layout = { offset: 0, bytesPerRow: 0, rowsPerImage: 0 };
    /** What `onUpload` is told, filled again by each upload. */
    const record = { staged: false, bytes: 0, format: '' };
    /** @param {boolean} staged @param {number} bytes @param {string} format */
    const said = (staged, bytes, format)=>{
        if (options.onUpload)
        {
            record.staged = staged;
            record.bytes = bytes;
            record.format = format;
            options.onUpload(record);
        }
    };

    return function upload(request){
        const info = blockInfo(request.format);
        const columns = Math.ceil(request.width / info.blockWidth);
        const rows = Math.ceil(request.height / info.blockHeight);
        const bytesPerRow = request.bytesPerRow === undefined
            ? columns * info.bytesPerBlock
            : request.bytesPerRow;
        // A volume's slices, or an array's layers, one image after another.
        const layers = request.depthOrArrayLayers === undefined ? 1 : request.depthOrArrayLayers;
        const needed = rows * bytesPerRow * layers;
        const data = request.data;
        // Where in `data` the texels begin: a caller hands its view and a place in it, not
        // a view of the part made for the upload.
        const offset = request.offset ?? 0;
        if (data.byteLength - offset < needed)
        {
            throw new Error(
                `A ${request.width}x${request.height} ${request.format} upload needs`
                + ` ${needed} bytes, got ${data.byteLength - offset}`);
        }
        if (request.staging === false && info.compressed)
        {
            throw new Error(
                `A compressed upload (${request.format}) must go through a staging buffer:`
                + ' a direct write can be dropped with no error raised');
        }
        origin.x = request.origin ? request.origin.x : 0;
        origin.y = request.origin ? request.origin.y : 0;
        origin.z = request.origin && request.origin.z ? request.origin.z : 0;
        destination.texture = request.texture;
        destination.mipLevel = request.mipLevel === undefined ? 0 : request.mipLevel;
        // The copy's extent, not the level's logical size: WebGPU's texture-copy
        // validation compares against the physical size of a compressed
        // subresource, which is the logical size rounded up to a whole block,
        // and a tail mip smaller than one block is refused otherwise
        // ("copySize.width is not a multiple of ... block width").
        size.width = info.compressed ? columns * info.blockWidth : request.width;
        size.height = info.compressed ? rows * info.blockHeight : request.height;
        size.depthOrArrayLayers = layers;

        const staged = request.staging === undefined ? info.compressed : request.staging;
        if (!staged)
        {
            layout.offset = offset;
            layout.bytesPerRow = bytesPerRow;
            layout.rowsPerImage = rows;
            writeTextureFrom(options.queue, destination, data, layout, size, info);
            said(false, needed, request.format);
            return;
        }

        const alignedBytesPerRow = Math.ceil(bytesPerRow / COPY_BYTES_PER_ROW_ALIGNMENT)
            * COPY_BYTES_PER_ROW_ALIGNMENT;
        const bytes = rows * layers * alignedBytesPerRow;
        const staging = options.device.createBuffer({
            label: `staging:${request.format}`,
            size: bytes,
            usage: options.stagingUsage,
            mappedAtCreation: true,
        });
        try
        {
            const mapped = new Uint8Array(staging.getMappedRange());
            repackRows(mapped, data, { rows: rows * layers, bytesPerRow, alignedBytesPerRow,
                offset });
            staging.unmap();
            // An encoder keeps its copy's descriptors until it is submitted: its own.
            options.encodeCopy(
                { buffer: staging, offset: 0, bytesPerRow: alignedBytesPerRow, rowsPerImage: rows },
                { ...destination, origin: { ...origin } },
                { ...size });
        }
        catch (e){
            // A frame only owns the staging buffer once the copy is queued.
            staging.destroy();
            throw e;
        }
        said(true, bytes, request.format);
    };
}
