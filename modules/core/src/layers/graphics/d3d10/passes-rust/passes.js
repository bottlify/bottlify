/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../../system/rust-module.js';
import { TESSELLATOR_32, TESSELLATOR_64 } from '../tessellator-rust/tessellator.bytes.js';
import { PASSES_32, PASSES_64 } from './passes.bytes.js';

/** @typedef {[lo: number, hi: number, bytes: number]} Span */
/** @typedef {(word: number) => number} Owner */
/** @typedef {{ room_bytes: () => number, counts_offset: () => number, open: Owner }} Emitter */
/**
 * @typedef {{ link_bytes: () => number,
 *     attach: (word: number, cpu: number, bytes: number, room: number, offset: number) => number,
 *     cpu_batch: (word: number, generation: number, count: number, phase: number,
 *         ...ranges: [...Span, ...Span, ...Span]) => number,
 *     counter_binding: (word: number, view: number, rev: number, ...out: Span) => number,
 *     record_bound: (word: number, resources: number,
 *         ...ranges: [...Span, ...Span, ...Span]) => number }} Linked
 */
/**
 * @typedef {{ open: (word: number, bytes: number, storage: number, groups: number) => number,
 *     close: Owner, end_frame: Owner, evict: Owner, room_bytes: () => number,
 *     held: (word: number, id: number, revision: number) => number,
 *     request_words: () => number, required: (word: number, ...input: Span) => number,
 *     record: (word: number, ...ranges: [...Span, ...Span, ...Span]) => number,
 *     resolve: (word: number, id: number, op: number, a: number, b: number,
 *         ...ranges: [...Span, ...Span]) => number,
 *     ack: (w: number, i: number, n: number, p: number, k: number, h: number) => number }} Recorder
 */
/** @typedef {Recorder & Linked} Passes */

/**
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'place' | 'memory' | 'give'>} run
 * @param {number} [storage] largest storage binding in bytes
 * @param {number} [groups] largest grid dimension
 */
export function createPasses(run, storage = 1 << 27, groups = 65535){
    if (!Number.isInteger(storage) || storage < 16 || storage > (1 << 27)
        || !Number.isInteger(groups) || groups < 1 || groups > 65535)
    {
        throw new RangeError('d3d10: invalid pass limits');
    }
    const raw = rustModule(run.memory, TESSELLATOR_32, TESSELLATOR_64);
    const emitter = /** @type {Emitter} */ (/** @type {unknown} */ (raw));
    // cold: link the Wasm export itself, over this thread's memory.
    const module = rustModule(run.memory, PASSES_32, PASSES_64, {
        tessellate: /** @type {() => void} */ (raw.tessellate),
    });
    const api = /** @type {Passes} */ (/** @type {unknown} */ (module));
    const bytes = api.room_bytes();
    const at = run.place(bytes, { name: 'passes' });
    const word = at / 4;
    if (!Number.isInteger(word) || word < 1 || word > 0xffffffff
        || api.open(word, bytes, storage, groups) !== 0)
    {
        if (at)
        {
            run.give(at);
        }
        throw new Error('d3d10: cannot place pass state');
    }
    const linkBytes = api.link_bytes();
    let link = 0;
    try
    {
        link = run.place(linkBytes, { name: 'ptess' });
        const cpu = link / 4;
        const counts = emitter.counts_offset();
        if (!cpu || cpu !== (cpu >>> 0) || emitter.room_bytes() > linkBytes
            || emitter.open(cpu) !== 0
            || api.attach(word, cpu, linkBytes, emitter.room_bytes(), counts) !== 0)
        {
            throw new Error('d3d10: cannot attach pass tessellator');
        }
    }
    catch (e){
        if (link)
        {
            run.give(link);
        }
        api.close(word);
        run.give(at);
        throw e;
    }
    let released = false;
    // cold: one owner at setup, with direct wasm exports for every live call.
    return {
        word, bytes, api, cpu: link / 4, linkBytes,
        release(){
            if (!released)
            {
                if (api.close(word) !== 0)
                {
                    throw new Error('d3d10: invalid pass state or outstanding record');
                }
                released = true;
                run.give(link);
                run.give(at);
            }
        },
    };
}
