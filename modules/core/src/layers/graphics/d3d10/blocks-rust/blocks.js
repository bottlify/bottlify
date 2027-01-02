/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../../system/rust-module.js';
import { BLOCKS_32, BLOCKS_64 } from './blocks.bytes.js';

/**
 * @typedef {(format: number, reverse: number, width: number, height: number,
 *     srcLo: number, srcHi: number, srcLength: number, srcPitch: number,
 *     dstLo: number, dstHi: number, dstLength: number, dstPitch: number) => number} Convert
 */

/**
 * @typedef {{ room_bytes: () => number, open: (word: number) => number,
 *     program_texel_bytes: (format: number) => number,
 *     converted_texel_bytes: (format: number) => number,
 *     block_bytes: (format: number) => number,
 *     required: (format: number, sampled: number, width: number, height: number,
 *         pitch: number) => number,
 *     convert: (word: number, ...args: Parameters<Convert>) => number }} Kernel
 */

/**
 * One decoder for this thread. The caller supplies two spans in the run's memory and checks
 * the numeric answer before using the destination. Unsupported conversions throw unless
 * the caller supplies a reporter. See README.md for the call and retry.
 *
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'place' | 'memory' | 'give'>} run
 * @param {(format: number, reverse: number) => void} [onUnsupported]
 */
export function createBlocks(run, onUnsupported){
    const exports = rustModule(run.memory, BLOCKS_32, BLOCKS_64);
    const kernel = /** @type {Kernel} */ (/** @type {unknown} */ (exports));
    const bytes = kernel.room_bytes();
    const at = run.place(bytes, { name: 'blocks' });
    const word = at / 4;
    if (!Number.isInteger(word) || word <= 0 || word > 0xffffffff || kernel.open(word) !== 0)
    {
        if (at)
        {
            run.give(at);
        }
        throw new Error('d3d10: cannot place the block decoder');
    }
    /** @type {Kernel['required']} */
    const required = (format, sampled, width, height, pitch)=>
        kernel.required(format, sampled, width, height, pitch) >>> 0;

    // A successor at the same word has the same layout tag. Guard even a retained convert.
    let released = false;
    /** @type {Convert} */
    const convert = (format, reverse, width, height, srcLo, srcHi, srcLength, srcPitch,
        dstLo, dstHi, dstLength, dstPitch)=>
    {
        if (released)
        {
            return -3;
        }
        const answer = kernel.convert(word, format, reverse, width, height,
            srcLo, srcHi, srcLength, srcPitch, dstLo, dstHi, dstLength, dstPitch);
        if (answer === -1)
        {
            if (!onUnsupported)
            {
                throw new Error(`d3d10: unsupported DXGI conversion ${format}, reverse=${reverse}`);
            }
            onUnsupported(format, reverse);
        }
        return answer;
    };
    return {
        word, bytes,
        programTexelBytes: kernel.program_texel_bytes,
        convertedTexelBytes: kernel.converted_texel_bytes,
        blockBytes: kernel.block_bytes,
        required, convert,
        release(){
            if (!released)
            {
                released = true;
                run.give(at);
            }
        },
    };
}
