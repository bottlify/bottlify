/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../../system/rust-module.js';
import { RESOURCES_32, RESOURCES_64 } from './resources.bytes.js';

/** @typedef {(word: number, id: number, index: number, boxLo: number, boxHi: number,
 *     boxBytes: number, lo: number, hi: number, bytes: number, pitch: number,
 *     slice: number) => number} Update */
/** @typedef {{
 *     room_bytes: (slots: number) => number,
 *     layout_bytes: () => number, range_bytes: () => number,
 *     desc_bytes: (kind: number, api: number) => number
 * }} KernelSizes */
/** @typedef {{
 *     family: (format: number) => number, unit_bytes: (format: number) => number,
 *     storage: (format: number, bind: number, options: number) => number,
 *     renderable: (code: number, tierOne: number, rg11b10: number) => number,
 *     resolvable: (code: number) => number, copy_compatible: (a: number, b: number) => number,
 *     quality_levels: (format: number, samples: number) => number
 * }} KernelFormats */
/** @typedef {{
 *     open: (word: number, bytes: number, slots: number, api: number, level: number,
 *         options: number, lo: number, hi: number, size: number) => number,
 *     required: (word: number, dim: number, lo: number, hi: number, len: number,
 *         index: number, pitch: number, slice: number) => number,
 *     create: (word: number, dim: number, lo: number, hi: number, len: number,
 *         base: number, capacity: number, initLo: number, initHi: number,
 *         initBytes: number, count: number) => number,
 *     last_id: (word: number) => number
 * }} KernelCreation */
/** @typedef {{
 *     children: (word: number) => number,
 *     held: (word: number, kind: number, field: number) => number,
 *     view: (word: number, id: number, kind: number, lo: number, hi: number,
 *         bytes: number) => number,
 *     describe: (word: number, id: number, what: number, index: number, lo: number,
 *         hi: number, len: number) => number,
 *     reference: (word: number, id: number, op: number) => number,
 *     set_priority: (word: number, id: number, priority: number) => number
 * }} KernelObjects */
/** @typedef {{
 *     update: Update,
 *     update_bytes: (word: number, id: number, index: number, boxLo: number, boxHi: number,
 *         boxBytes: number, pitch: number, slice: number) => number,
 *     copy_resource: (word: number, dst: number, src: number) => number,
 *     copy_region: (word: number, dst: number, to: number, x: number, y: number, z: number,
 *         src: number, from: number, lo: number, hi: number, bytes: number) => number,
 *     generate_mips: (word: number, view: number) => number
 * }} KernelTransfers */
/** @typedef {KernelSizes & KernelFormats & KernelCreation & KernelObjects
 *     & KernelTransfers} Kernel */

/**
 * One engine thread's owner. The caller lends a dedicated pool for the owner's lifetime.
 * Only the table is placed here. All calls after setup take i32 words.
 *
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'place' | 'memory' | 'give'>} run
 * @param {{ slots: number, api: number, level: number, options?: number,
 *     pool: number, size: number, onUnsupported?: (view: number) => void }} setup
 */
export function createResources(run, setup){
    const { slots, api, level, options = 0, pool, size, onUnsupported } = setup;
    const kernel = /** @type {Kernel} */ (/** @type {unknown} */ (
        rustModule(run.memory, RESOURCES_32, RESOURCES_64)));
    const bytes = kernel.room_bytes(slots);
    if (!bytes || slots !== (slots >>> 0) || size !== (size >>> 0) || !size
        || api !== (api >>> 0) || level !== (level >>> 0) || options !== (options >>> 0)
        || !Number.isSafeInteger(pool) || pool <= 0)
    {
        throw new RangeError('Invalid Direct3D resource setup');
    }
    const at = run.place(bytes, { name: 'dxres' });
    let word = at / 4;
    if (!word || word !== (word >>> 0) || kernel.open(word, bytes, slots, api, level,
        options, pool >>> 0, Math.floor(pool / 2 ** 32), size) !== 0)
    {
        if (at)
        {
            run.give(at);
        }
        throw new Error('Direct3D resource placement refused');
    }
    // cold: one interface per owner at setup. Saved entries pass word zero after disposal.
    return {
        get word(){
            return word;
        },
        bytes,
        layoutBytes: kernel.layout_bytes(),
        rangeBytes: kernel.range_bytes(),
        family: kernel.family,
        unitBytes: kernel.unit_bytes,
        storage: kernel.storage,
        renderable: kernel.renderable,
        resolvable: kernel.resolvable,
        copyCompatible: kernel.copy_compatible,
        qualityLevels: kernel.quality_levels,
        /** @param {number} kind */
        descBytes: kind=>kernel.desc_bytes(kind, api),
        /** @param {number} dim @param {number} lo @param {number} hi @param {number} len */
        required: (dim, lo, hi, len, index = -1, pitch = 0, slice = 0)=>
            kernel.required(word, dim, lo, hi, len, index, pitch, slice) >>> 0,
        /** @param {number} dim @param {number} lo @param {number} hi @param {number} len
         * @param {number} base @param {number} capacity */
        create: (dim, lo, hi, len, base, capacity, initLo = 0, initHi = 0, initBytes = 0,
            count = 0)=>
            kernel.create(word, dim, lo, hi, len, base, capacity, initLo, initHi, initBytes, count),
        lastId: ()=>kernel.last_id(word),
        children: ()=>kernel.children(word),
        /** @param {number} kind @param {number} field */
        held: (kind, field)=>kernel.held(word, kind, field) >>> 0,
        /** @param {number} id @param {number} kind */
        view: (id, kind, lo = 0, hi = 0, len = 0)=>kernel.view(word, id, kind, lo, hi, len),
        /** @param {number} id @param {number} what @param {number} index
         * @param {number} lo @param {number} hi @param {number} len */
        describe: (id, what, index, lo, hi, len)=>
            kernel.describe(word, id, what, index, lo, hi, len),
        /** @param {number} id @param {number} op */
        reference: (id, op)=>kernel.reference(word, id, op),
        /** @param {number} id @param {number} priority */
        setPriority: (id, priority)=>kernel.set_priority(word, id, priority),
        /** @param {number} id @param {number} index @param {number} boxLo
         * @param {number} boxHi @param {number} boxBytes @param {number} lo
         * @param {number} hi @param {number} len @param {number} pitch @param {number} slice */
        update: (id, index, boxLo, boxHi, boxBytes, lo, hi, len, pitch, slice)=>
            kernel.update(word, id, index, boxLo, boxHi, boxBytes, lo, hi, len, pitch, slice),
        /** @param {number} id @param {number} index @param {number} boxLo
         * @param {number} boxHi @param {number} boxBytes @param {number} pitch
         * @param {number} slice */
        updateBytes: (id, index, boxLo, boxHi, boxBytes, pitch, slice)=>
            kernel.update_bytes(word, id, index, boxLo, boxHi, boxBytes, pitch, slice) >>> 0,
        /** @param {number} dst @param {number} src */
        copyResource: (dst, src)=>kernel.copy_resource(word, dst, src),
        /** @param {number} dst @param {number} to @param {number} x @param {number} y
         * @param {number} z @param {number} src @param {number} from */
        copyRegion: (dst, to, x, y, z, src, from, lo = 0, hi = 0, len = 0)=>
            kernel.copy_region(word, dst, to, x, y, z, src, from, lo, hi, len),
        /** @param {number} view */
        generateMips(view){
            const result = kernel.generate_mips(word, view);
            if (result === -1)
            {
                if (!onUnsupported)
                {
                    throw new Error(`Unsupported Direct3D mip generation for view ${view}`);
                }
                onUnsupported(view);
            }
            return result;
        },
        dispose(){
            if (word)
            {
                word = 0;
                run.give(at);
            }
        },
    };
}
