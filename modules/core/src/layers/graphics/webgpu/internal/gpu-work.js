/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a device was asked to do, counted: render passes, submits, writes. A frame split into many
 * passes costs a tiled GPU the whole target's load and store for each, and nothing else in a
 * report shows it. Each is a number added to; no list is made.
 */

const PASSES = 0, SUBMITS = 1, WRITES = 2, WRITTEN = 3, TEXTURES = 4;
const BEGIN = Symbol('beginRenderPass');

/** Why a frame's commands were sent before its end, by the renderer's words, in this thread.
 * @type {Map<string, number>} */
const early = new Map();

/** A frame's commands go to the queue before its end. @param {string} why */
export function sentEarly(why){
    early.set(why, (early.get(why) ?? 0) + 1);
}

/** Counts a device's work from here on. @param {any} device */
export function countWork(device){
    const sums = new Float64Array(5);
    /** @this {any} @param {any} descriptor */
    function counted(descriptor){
        sums[PASSES]++;
        return this[BEGIN](descriptor);
    }
    const { queue } = device;
    const createCommandEncoder = device.createCommandEncoder?.bind(device);
    if (createCommandEncoder)
    {
        device.createCommandEncoder = (/** @type {any} */ descriptor)=>{
            const encoder = createCommandEncoder(descriptor);
            if (encoder.beginRenderPass !== counted)
            {
                encoder[BEGIN] = encoder.beginRenderPass;
                encoder.beginRenderPass = counted;
            }
            return encoder;
        };
    }
    if (queue)
    {
        const submit = queue.submit.bind(queue);
        const writeBuffer = queue.writeBuffer.bind(queue);
        const writeTexture = queue.writeTexture?.bind(queue);
        queue.submit = (/** @type {any} */ commands)=>{
            sums[SUBMITS]++;
            submit(commands);
        };
        queue.writeBuffer = (/** @type {any} */ buffer, /** @type {number} */ at,
            /** @type {any} */ data, /** @type {number | undefined} */ from,
            /** @type {number | undefined} */ size)=>
        {
            sums[WRITES]++;
            sums[WRITTEN] += (size ?? (data.length ?? data.byteLength) - (from ?? 0))
                * (data.BYTES_PER_ELEMENT ?? 1);
            writeBuffer(buffer, at, data, from, size);
        };
        queue.writeTexture = (/** @type {any} */ to, /** @type {any} */ data,
            /** @type {any} */ layout, /** @type {any} */ size)=>
        {
            sums[TEXTURES]++;
            writeTexture(to, data, layout, size);
        };
    }
    /** On a line, from the start: two reports' difference is what was done between them. */
    const describeWork = ()=>{
        const reasons = [...early].map(([why, times])=>`${why} ${times}`).join(', ') || 'none';
        return `${sums[PASSES]} passes, ${sums[SUBMITS]} submits, ${sums[WRITES]} writeBuffer of ${
            (sums[WRITTEN] / 2 ** 20).toFixed(1)} MB, ${sums[TEXTURES]} writeTexture; sent before a`
            + ` frame's end: ${reasons}`;
    };
    return describeWork;
}
