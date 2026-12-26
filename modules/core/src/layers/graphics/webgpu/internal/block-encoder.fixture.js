/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The block encoder's pass as a fake device runs it (`programs`): the reference encoder over the
 * buffers it was bound, which `tools/gates/block-encoder-gate.mjs` holds the shader to.
 */

import { ALPHA_AS, HEAD } from './block-encoder.js';
import { compressedBytes, encodeS3tc } from '../../../media/internal/s3tc.js';

/** @type {Record<string, (bound: any) => void>} */
export const encodesBlocks = {
    'block-encoder': ({ group, offsets })=>{
        const [source, , out] = group.descriptor.entries.map(
            (/** @type {any} */ entry)=>entry.resource.buffer.bytes);
        const words = new Uint32Array(source.buffer, source.byteOffset, source.byteLength >> 2);
        const head = words.subarray(offsets[0] / 4);
        const [width, height] = [head[HEAD.WIDTH], head[HEAD.HEIGHT]];
        const kind = /** @type {import('../../../media/internal/s3tc.js').S3tcKind} */ (
            Object.keys(ALPHA_AS).find(name=>ALPHA_AS[name] === head[HEAD.ALPHA]));
        const texels = new Uint8Array(width * height * 4);
        for (let row = 0; row < height; row++)
        {
            const at = (head[HEAD.TEXELS] + row * head[HEAD.PITCH]) * 4;
            texels.set(source.subarray(at, at + width * 4), row * width * 4);
        }
        const blocks = new Uint8Array(compressedBytes(kind, width, height));
        encodeS3tc(texels, kind, width, height, blocks);
        const pitch = blocks.length / head[HEAD.ROWS];
        for (let row = 0; row < head[HEAD.ROWS]; row++)
        {
            out.set(blocks.subarray(row * pitch, (row + 1) * pitch),
                row * head[HEAD.OUT_PITCH] * 4);
        }
    },
};
