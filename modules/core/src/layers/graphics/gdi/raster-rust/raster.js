/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferReaching } from '@bottlify/cellar';
import { rustModule } from '../../../../system/rust-module.js';
import { RASTER_32, RASTER_64 } from './raster.bytes.js';

/** @typedef {import('../../../../system/slot-rows.js').Run} Run */
/** @typedef {Record<string, (...args: number[]) => number>} Kernel */

/** @param {Run} run @param {number} size */
function place(run, size){
    const at = run.place(size, { name: 'raster' });
    if (!Number.isSafeInteger(at) || at <= 0)
    {
        throw new RangeError('raster placement refused');
    }
    if (at % 4 || at / 4 > 0xffffffff)
    {
        run.give(at);
        throw new RangeError('raster placement outside word address space');
    }
    return at;
}

/** @param {number} bytes */
function checkSize(bytes){
    if (!Number.isInteger(bytes) || bytes < 0 || bytes > 0x7fffffff)
    {
        throw new RangeError('raster scratch size');
    }
}

/**
 * The caller fills one reusable command. Keep the writable view and raw exports private
 * so even a saved method cannot act on a placement returned to the run.
 *
 * @param {Run} run
 * @param {number} [capacity]  bytes of scratch reserved at open
 * @param {(operation: number) => void} [report]  the run's loss reporter
 */
export function createRaster(run, capacity = 0, report){
    return openRaster(run, capacity, report, false);
}

/**
 * Same owner with the region and path bindings after the original command.
 * @param {Run} run
 * @param {number} [capacity]
 * @param {(operation: number) => void} [report]
 */
export function createVectorRaster(run, capacity = 0, report){
    return openRaster(run, capacity, report, true);
}

/** @param {Run} run */
function loadRaster(run){
    const kernel = /** @type {Kernel} */ (rustModule(run.memory, RASTER_32, RASTER_64));
    /** @type {Record<string, number>} */
    const layout = {};
    for (const [name, query] of Object.entries(kernel))
    {
        if (name !== 'draw' && name !== 'room_bytes' && name !== 'output_bytes')
        {
            layout[name] = query(0);
        }
    }
    // Filled name by name it is a dictionary to V8, and every field of a command a search; its copy
    // is an object of a shape.
    // cold: one lookup of the Rust layout for this instance.
    return { kernel, layout: Object.freeze({ ...layout }) };
}

/**
 * Link once per thread. The caller owns the command and scratch places.
 * @param {Run} run
 */
export function createGdiRaster(run){
    const { kernel, layout } = loadRaster(run);
    if (!layout.GDI_VERSION || !layout.GDI_V1_VERSION || !layout.PAT_BLT
        || !layout.pen_tile_masks || !layout.pen_tile_indices || !layout.mask_is_dest)
    {
        throw new Error('GDI raster bytes need regeneration');
    }
    // cold: hand the owner the actual wasm functions for direct linking.
    return { layout, draw: kernel.draw, roomBytes: kernel.room_bytes,
        outputBytes: kernel.output_bytes };
}

/**
 * @param {Run} run
 * @param {number} capacity
 * @param {((operation: number) => void) | undefined} report
 * @param {boolean} vector
 */
function openRaster(run, capacity, report, vector){
    checkSize(capacity);
    const { kernel, layout } = loadRaster(run);
    const size = (vector ? layout.VECTOR_WORDS : layout.WORDS) * 4;
    let at = place(run, size);
    let scratch = 0;
    try
    {
        const buffer = bufferReaching(run.memory, at + size);
        const words = new Uint32Array(buffer, at, size / 4);
        const live = ()=>{
            if (!at)
            {
                throw new Error('raster released');
            }
            return at / 4;
        };
        /** @param {number} index */
        const field = index=>{
            live();
            if (!Number.isInteger(index) || index < 0 || index >= words.length)
            {
                throw new RangeError('raster field');
            }
            return index;
        };
        /** @param {number} result */
        const checked = result=>{
            if (result === layout.UNSUPPORTED)
            {
                const operation = words[layout.operation];
                if (!report)
                {
                    throw new Error(`Unsupported raster command ${operation}`);
                }
                report(operation);
            }
            return result;
        };
        const clear = ()=>{
            live();
            words.fill(0);
            words[layout.version] = vector ? layout.VECTOR_VERSION : layout.VERSION;
        };
        /** Cold, including after NEED_ROOM. @param {number} bytes */
        const reserve = bytes=>{
            live();
            checkSize(bytes);
            if (!scratch || bytes > capacity)
            {
                const before = scratch;
                scratch = bytes ? place(run, bytes) : 0;
                capacity = bytes;
                if (before)
                {
                    run.give(before);
                }
            }
        };
        clear();
        reserve(capacity);
        // cold: one owner and its methods per placement, shared by every draw.
        return {
            layout, clear, reserve,
            get word(){
                return live();
            },
            get room(){
                live();
                return scratch / 4;
            },
            /** @param {number} index */
            get: index=>words[field(index)],
            /** @param {number} index @param {number} value */
            set(index, value){
                field(index);
                if (!Number.isInteger(value) || value < -0x80000000 || value > 0xffffffff)
                {
                    throw new RangeError('raster word');
                }
                words[index] = value;
            },
            roomBytes: ()=>checked(kernel.room_bytes(live())),
            outputBytes: ()=>checked(kernel.output_bytes(live())),
            draw: ()=>checked(kernel.draw(live(), scratch / 4, capacity)),
            dispose(){
                if (at)
                {
                    const command = at;
                    at = 0;
                    if (scratch)
                    {
                        run.give(scratch);
                    }
                    run.give(command);
                }
            },
        };
    }
    catch (e){
        if (scratch)
        {
            run.give(scratch);
        }
        run.give(at);
        throw e;
    }
}
