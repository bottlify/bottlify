/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferReaching } from '@bottlify/cellar';
import { rustModule } from '../../../../system/rust-module.js';
import { TESSELLATOR_32, TESSELLATOR_64 } from './tessellator.bytes.js';

/**
 * @typedef {[domain: number, partition: number, output: number,
 *     srcLo: number, srcHi: number, srcBytes: number]} Patch
 * @typedef {[...Patch, xyLo: number, xyHi: number, xyBytes: number,
 *     indexLo: number, indexHi: number, indexBytes: number]} Write
 * @typedef {{ room_bytes: () => number, counts_offset: () => number,
 *     open: (word: number) => number,
 *     count: (word: number, ...patch: Patch) => number,
 *     tessellate: (word: number, ...args: Write) => number }} Kernel
 */

/**
 * One thread owns the room. A successful call sets counts[0] points and counts[1] indices.
 * For a positive answer supply the span it names and retry. See README.md.
 *
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'place' | 'memory' | 'give'>} run
 * @param {(domain: number, partition: number, output: number) => void} [onUnsupported]
 */
export function createTessellator(run, onUnsupported){
    const exports = rustModule(run.memory, TESSELLATOR_32, TESSELLATOR_64);
    const kernel = /** @type {Kernel} */ (/** @type {unknown} */ (exports));
    const bytes = kernel.room_bytes();
    const at = run.place(bytes, { name: 'tess' });
    const word = at / 4;
    if (!Number.isInteger(word) || word <= 0 || word > 0xffffffff || kernel.open(word) !== 0)
    {
        if (at)
        {
            run.give(at);
        }
        throw new Error('d3d10: cannot place the tessellator');
    }

    /** @param {number} domain @param {number} partition @param {number} output */
    function unsupported(domain, partition, output){
        if (!onUnsupported)
        {
            throw new Error(`d3d10: unsupported tessellation domain=${domain}, `
                + `partition=${partition}, output=${output}`);
        }
        onUnsupported(domain, partition, output);
    }

    // Keep both entries revocable and pass their words without an argument array.
    /** @type {(...args: Patch) => number} */
    const count = (domain, partition, output, srcLo, srcHi, srcBytes)=>{
        const answer = kernel.count(word, domain, partition, output, srcLo, srcHi, srcBytes);
        if (answer === -1)
        {
            unsupported(domain, partition, output);
        }
        return answer;
    };
    /** @type {(...args: Write) => number} */
    const write = (domain, partition, output, srcLo, srcHi, srcBytes,
        xyLo, xyHi, xyBytes, indexLo, indexHi, indexBytes)=>
    {
        const answer = kernel.tessellate(word, domain, partition, output, srcLo, srcHi, srcBytes,
            xyLo, xyHi, xyBytes, indexLo, indexHi, indexBytes);
        if (answer === -1)
        {
            unsupported(domain, partition, output);
        }
        return answer;
    };
    const query = Proxy.revocable(count, {});
    const emit = Proxy.revocable(write, {});
    let released = false;
    return {
        word, bytes,
        counts: new Uint32Array(bufferReaching(run.memory, at + bytes),
            at + kernel.counts_offset(), 2),
        count: query.proxy,
        tessellate: emit.proxy,
        release(){
            if (!released)
            {
                released = true;
                query.revoke();
                emit.revoke();
                run.give(at);
            }
        },
    };
}
