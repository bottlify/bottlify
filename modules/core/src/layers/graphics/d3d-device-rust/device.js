/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../system/rust-module.js';
import { D3D_DEVICE_32, D3D_DEVICE_64 } from './device.bytes.js';

/** @typedef {(...words: number[]) => number} Entry */
/** @typedef {{ bytes: Entry, open: Entry, create_configured: Entry, device_args: Entry,
 *     block_span: Entry, recording: Entry, count_result: Entry, need_bytes: Entry,
 *     resource: Entry, object: Entry, counts: Entry, get_stream: Entry, loss: Entry }} Kernel */

// An implicit ToInt32 can turn an oversized address or object number into a valid one.
/** @param {number} value */
function unsigned(value){
    if (value !== (value >>> 0))
    {
        throw new RangeError('Expected an unsigned Direct3D word');
    }
    return value;
}

/** @param {number} value */
function scalar(value){
    return value === (value | 0) ? value : unsigned(value);
}

/**
 * One engine thread's devices. The caller passes the interface slot and numeric arguments.
 * Argument addresses are byte offsets in the shared memory, low word first.
 * Pass the resident byte count when the argument may be incomplete.
 *
 * @param {import('../../../system/slot-rows.js').Run} run
 * @param {{ devices: number, blocks: number,
 *     divergence?: (api: string, detail: string, severity: 'loss') => void }} options
 */
export function createD3DDevices(run, { devices, blocks, divergence }){
    const kernel = /** @type {Kernel} */ (/** @type {unknown} */ (
        rustModule(run.memory, D3D_DEVICE_32, D3D_DEVICE_64)));
    const bytes = kernel.bytes(unsigned(devices), unsigned(blocks));
    if (!bytes)
    {
        throw new RangeError('Direct3D device or state block capacity out of range');
    }
    const at = run.place(bytes, { name: 'device' });
    let head = at / 4;
    if (head !== (head >>> 0) || kernel.open(head, bytes, devices, blocks) !== 0)
    {
        run.give(at);
        throw new Error('Direct3D device placement refused');
    }

    /** @param {number} result @param {number} object @param {number} slot */
    function checked(result, object, slot){
        const bits = result >>> 0;
        if (bits !== 0x80004001 && result !== -1)
        {
            return bits;
        }
        if (object && kernel.count_result(head, slot))
        {
            return bits;
        }
        if (result === -1)
        {
            throw new Error('Direct3D device arena closed or wrong layout');
        }
        const detail = object === 0 ? `Unsupported Direct3D version ${slot}`
            : `Unsupported Direct3D call (object ${object}, slot ${slot})`;
        divergence?.('Direct3D', detail, 'loss');
        throw new Error(detail);
    }

    // cold: one set of bound entries for the lifetime of the engine thread's placement.
    return {
        get head(){
            return head;
        },
        bytes,
        needBytes: kernel.need_bytes(),
        /** @param {number} version @param {number} depth @param {number} maxPoint
         * @param {number} lo @param {number} [hi] */
        create: (version, depth, maxPoint, lo, hi = 0, width = 640, height = 480,
            planes = 6, ready = 4, flags = 0, ex = 0, extended = 0, vs = 0x300, ps = 0x300)=>
            checked(kernel.create_configured(head, unsigned(version), scalar(depth), maxPoint,
                unsigned(lo), unsigned(hi), unsigned(width), unsigned(height), unsigned(planes),
                unsigned(ready), unsigned(flags), unsigned(ex), unsigned(extended),
                unsigned(vs), unsigned(ps)), 0, version),
        /** @param {number} id @param {number} slot */
        device: (id, slot, a = 0, b = 0, c = 0, lo = 0, hi = 0, ready = 0xffffffff, outReady = 4)=>
            checked(kernel.device_args(head, unsigned(id), unsigned(slot), scalar(a),
                scalar(b), scalar(c), unsigned(lo), unsigned(hi), unsigned(ready),
                unsigned(outReady)), id, slot),
        /** @param {number} id @param {number} kind @param {number} pool @param {number} lo */
        resource: (id, kind, pool, lo, hi = 0, ready = 4)=>
            checked(kernel.resource(head, unsigned(id), unsigned(kind), unsigned(pool),
                unsigned(lo), unsigned(hi), unsigned(ready)), id, 0),
        /** @param {number} id @param {number} number @param {number} slot */
        object: (id, number, slot, lo = 0, hi = 0, ready = 4,
            dataLo = 0, dataHi = 0, dataReady = 0xffffffff)=>
            checked(kernel.object(head, unsigned(id), unsigned(number), unsigned(slot),
                unsigned(lo), unsigned(hi), unsigned(ready), unsigned(dataLo), unsigned(dataHi),
                unsigned(dataReady)), number, slot),
        /** @param {number} id @param {number} number @param {number} lo */
        counts: (id, number, lo, hi = 0, ready = 8)=>
            checked(kernel.counts(head, unsigned(id), unsigned(number), unsigned(lo),
                unsigned(hi), unsigned(ready)), number, 0),
        /** @param {number} id @param {number} index @param {number} lo */
        getStream: (id, index, lo, hi = 0, offLo = 0, offHi = 0,
            strideLo = 0, strideHi = 0, ready = 12)=>
            checked(kernel.get_stream(head, unsigned(id), unsigned(index), unsigned(lo),
                unsigned(hi), unsigned(offLo), unsigned(offHi), unsigned(strideLo),
                unsigned(strideHi), unsigned(ready)), id, 101),
        /** @param {number} id */
        loss: (id, restorable = 0)=>checked(kernel.loss(head, unsigned(id),
            unsigned(restorable)), id, 3),
        /** @param {number} id @param {number} block @param {number} slot */
        block: (id, block, slot, lo = 0, hi = 0, ready = 4)=>
            checked(kernel.block_span(head, unsigned(id), unsigned(block), unsigned(slot),
                unsigned(lo), unsigned(hi), unsigned(ready)), block, slot),
        /** @param {number} id */
        recording: id=>checked(kernel.recording(head, unsigned(id)), id, 0),
        dispose(){
            if (head)
            {
                head = 0;
                run.give(at);
            }
        },
    };
}
