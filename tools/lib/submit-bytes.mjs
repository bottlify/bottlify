/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The bytes a device is handed between two submits, counted on the fake GPU: staging buffers made
 * mapped, queue writes, and what the views given to those writes span, as a browser may copy all
 * of a view. They live until the GPU has done the submit, so a load's peak is what the submits
 * under way carry: said for several numbers of them, as how far a GPU lags is its own.
 */

/** How many submits may be under way together. */
export const UNDER_WAY = Object.freeze([1, 2, 4, 8]);

/** @typedef {{ staging: number, buffers: number, textures: number, spans: number, made: number }} Handed */

/** @returns {Handed} */
const none = ()=>({ staging: 0, buffers: 0, textures: 0, spans: 0, made: 0 });

/** @param {Handed} one @returns {number} what of it the browser or the GPU holds */
const held = one=>one.staging + one.buffers + one.textures;

/**
 * Watches what a fake device is handed from here on.
 *
 * @param {{ device: any, queue: any }} gpu
 * @returns {{ submits: Handed[], left: ()=>Handed }}  every submit's, and what none carried yet
 */
export function watchSubmits({ device, queue }){
    /** @type {Handed[]} */
    const submits = [];
    let now = none();
    const { createBuffer } = device;
    device.createBuffer = (/** @type {any} */ descriptor)=>{
        if (descriptor.mappedAtCreation)
        {
            now.staging += descriptor.size;
            now.made++;
        }
        return createBuffer.call(device, descriptor);
    };
    const { writeBuffer, writeTexture, submit } = queue;
    queue.writeBuffer = (/** @type {any[]} */ ...args)=>{
        const [, , data, from = 0, size] = args;
        const unit = ArrayBuffer.isView(data)
            ? /** @type {any} */ (data).BYTES_PER_ELEMENT ?? 1 : 1;
        now.buffers += size === undefined ? data.byteLength - from * unit : size * unit;
        now.spans += data.byteLength;
        return writeBuffer.apply(queue, args);
    };
    queue.writeTexture = (/** @type {any[]} */ ...args)=>{
        const [, data, layout, size] = args;
        now.textures += layout.bytesPerRow * layout.rowsPerImage
            * (size.depthOrArrayLayers ?? size[2] ?? 1);
        now.spans += data.byteLength;
        return writeTexture.apply(queue, args);
    };
    queue.submit = (/** @type {any[]} */ buffers)=>{
        submits.push(now);
        now = none();
        return submit.call(queue, buffers);
    };
    return { submits, left: ()=>now };
}

/**
 * The most any so many submits in a row were handed, a line for each number.
 *
 * @param {Handed[]} submits @returns {string}
 */
export function submitsLine(submits){
    if (submits.length === 0)
    {
        return 'bytes under way: not measured, nothing was submitted';
    }
    const MB = (/** @type {number} */ bytes)=>(bytes / 1048576).toFixed(1);
    const lines = UNDER_WAY.map(many=>{
        let best = { bytes: -1, last: 0 };
        let bytes = 0;
        submits.forEach((one, k)=>{
            bytes += held(one) - (k >= many ? held(submits[k - many]) : 0);
            best = bytes > best.bytes ? { bytes, last: k } : best;
        });
        const run = submits.slice(Math.max(0, best.last - many + 1), best.last + 1);
        const sum = (/** @type {keyof Handed} */ name)=>
            run.reduce((all, one)=>all + one[name], 0);
        return `  ${many} under way: ${MB(best.bytes)} MB at submit ${best.last} (staging ${
            MB(sum('staging'))} in ${sum('made')} buffers, writeBuffer ${MB(sum('buffers'))}, `
            + `writeTexture ${MB(sum('textures'))}; the views written from span ${
                MB(sum('spans'))})`;
    });
    return [`bytes under way, ${submits.length} submits, ${
        MB(submits.reduce((all, one)=>all + held(one), 0))} MB in all; the most:`,
    ...lines].join('\n');
}
