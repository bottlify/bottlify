/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A renderer with nothing behind it, for a context whose drawing is done by
 * a twin elsewhere (`remote/opengl.js`): it answers every question a context
 * puts to its renderer as `gpu.js` would, and draws nothing.
 *
 * The one answer that is not state alone is whether a draw by arrays is
 * taken as the arrays lie: a context assembles the vertices itself when it is
 * not, so both sides must say the same, and they ask the same layout plan.
 * A draw that is taken reads the program's memory where `gpu.js` reads it --
 * the client arrays' ranges -- so that whoever watches this side's reads
 * knows the bytes the twin's renderer will.
 */

import {
    clientAddress, clientLength, firstClientVertex,
    createSlotPlan, indexBounds, instanceElements, lockedFor, LockedReads, planSlots,
    vertexRange,
} from './gpu-layout.js';
import { indexKind } from './kept-ranges.js';

/**
 * What a per-instance slot in client memory reads, as `gpu.js` reads it: apart from the draw,
 * whose slot loop a closure over the slot gave a context at every slot.
 *
 * @param {import('./gpu.js').DrawRequest} request @param {any} slot
 */
const readInstances = (request, slot)=>{
    const elements = instanceElements(slot, request.instances ?? 1, request.baseInstance ?? 0);
    if (!Array.isArray(elements))
    {
        request.read(elements.at, elements.length);
        return;
    }
    for (let k = 0; k < elements.length; k++)
    {
        request.read(slot.base + elements[k], slot.stride);
    }
};

/** @param {() => boolean} [keepsVertices]  whether the twin keeps the client vertices it was lent */
export function createModelRenderer(keepsVertices = ()=>true){
    const drawables = new WeakSet();
    let frames = 0;
    /**
     * The locked ranges read this frame, as `gpu.js` keeps their copies: a
     * pass drawn from one reads nothing more, and nothing more is sent.
     * @type {LockedReads<boolean>}
     */
    const lockedRead = new LockedReads();
    /** Draws assembled vertex by vertex, as `gpu.js` counts them. */
    const assembled = { draws: 0, vertices: 0, byReason: /** @type {Record<string, number>} */ ({}) };
    /** The draw's slots, planned again by each draw (`planSlots`). */
    const plan = createSlotPlan();
    /** A draw's index bounds and vertex range, written over by the next. */
    const boundsNow = { min: 0, max: 0, format: /** @type {'uint16' | 'uint32'} */ ('uint16') };
    const rangeNow = { min: 0, max: 0 };

    return {
        /** A twin draws what is drawn on its contexts (`passedOn`). */
        drawsElsewhere: true,

        /** @param {object} context */
        attach(context){
            drawables.add(context);
        },

        /** @param {object} context */
        attached: (/** @type {object} */ context)=>drawables.has(context),

        clear(){},

        /**
         * @param {object} context
         * @param {import('./gpu.js').DrawRequest} request
         * @returns {boolean}
         */
        drawArrays(context, request){
            if (!drawables.has(context))
            {
                return false;
            }
            // Kept indices are taken before any refusal, where `gpu.js` takes them: the same
            // ranges in the same order on both sides (`kept-ranges.js`).
            const indices = request.indices;
            const entry = indices && !indices.bytes
                ? indices.ring?.taken ?? /** @type {NonNullable<typeof request.keep>} */ (
                    request.keep)(indexKind(indices.type), indices.offset, indices.length ?? 0,
                    indices.ring) : null;
            // The slots alone: what the twin reads is theirs, and this runs every draw.
            if (!planSlots(request.arrays, plan))
            {
                return false;
            }
            if (request.count === 0)
            {
                return true;
            }
            let client = false;
            for (let index = 0; index < plan.count; index++)
            {
                const buffer = plan.slots[index].buffer;
                if (buffer !== 0 && !request.bufferObject(buffer))
                {
                    return false;
                }
                client ||= buffer === 0;
            }
            const bytes = indices && (indices.bytes ?? entry?.bytes);
            const start = entry ? entry.at : indices?.from ?? 0;
            if (!client || (request.instances ?? 1) === 0)
            {
                return true;
            }
            // The plan's slots and the scan's records, written over by the next draw.
            const slots = plan.slots;
            const scanned = indices && bytes
                ? indexBounds(bytes, indices.type, request.count, start, boundsNow) : null;
            const { min, max } = vertexRange(request, scanned, rangeNow);
            // What a per-instance slot in client memory reads, as `gpu.js` reads it.
            for (let index = 0; index < plan.count; index++)
            {
                const slot = slots[index];
                if (slot.divisor === 0 || slot.buffer !== 0)
                {
                    continue;
                }
                readInstances(request, slot);
            }
            const keeps = keepsVertices();
            const lock = keeps ? lockedFor(request, min, max) : null;
            const from = firstClientVertex(slots, lock?.first ?? min, plan.count);
            const last = lock ? lock.first + lock.count - 1 : max;
            for (let index = 0; index < plan.count; index++)
            {
                const slot = slots[index];
                if (slot.buffer !== 0 || slot.divisor > 0)
                {
                    continue;
                }
                const at = clientAddress(slot, from);
                const length = clientLength(slot, from, last);
                if (lock)
                {
                    if (!lockedRead.get(lock.epoch, slot.base, slot.stride))
                    {
                        lockedRead.set(slot.base, slot.stride, true);
                        request.read(at, length);
                    }
                }
                else if (request.keep && keeps)
                {
                    request.keep('v', at, length);
                }
                else
                {
                    request.read(at, length);
                }
            }
            return true;
        },

        draw(){},
        /** Its twin draws the vertices: here they are only counted. */
        drawImmediate: null,

        /** @param {string} why @param {number} vertices */
        noteAssembled(why, vertices){
            assembled.draws++;
            assembled.vertices += vertices;
            assembled.byReason[why] = (assembled.byReason[why] ?? 0) + 1;
        },
        copyToTexture(){},
        /** The twin's renderer copies between images; nothing here holds them. */
        copyImage: ()=>true,
        blit(){},
        generateMipmap(){},
        releaseBuffer(){},

        /**
         * @param {object} context
         * @returns {boolean} whether a drawable received the frame
         */
        present(context){
            if (!drawables.has(context))
            {
                return false;
            }
            frames++;
            lockedRead.clear();
            return true;
        },

        settled: ()=>null,

        diagnostics: ()=>({ frames, assembled }),
    };
}
