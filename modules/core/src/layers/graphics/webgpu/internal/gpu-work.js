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

const PASSES = 0, SUBMITS = 1, WRITES = 2, WRITTEN = 3, TEXTURES = 4, COPIES = 5, COPIED = 6,
    SHADERS = 7, PIPELINES = 8;
const BEGIN = Symbol('beginRenderPass'), COPY = Symbol('copyBufferToTexture');

/** Why a frame's commands were sent before its end, by the renderer's words, in this thread.
 * @type {Map<string, number>} */
const early = new Map();

/** A frame's commands go to the queue before its end. @param {string} why */
export function sentEarly(why){
    early.set(why, (early.get(why) ?? 0) + 1);
}

/** What a render pass of the OpenGL in Rust was ended by, in this thread: a pass more than a frame
 * needs is found by its reason. @type {Map<string, number>} */
const ended = new Map();

/** An open pass ends. @param {string} why */
export function passEnded(why){
    ended.set(why, (ended.get(why) ?? 0) + 1);
}

/** Draws with an index past the end of the vertices bound, by the API's name, in this thread. Every
 * other device reads zeros there; Safari 26 leaves out each draw after it in the pass, with no
 * word (`tools/run/webkit-probe/index-order.html`, row d). @type {Map<string, number>} */
const past = new Map();

/** One such draw. @param {string} api @param {(detail: string) => void} say  tells it once */
export function drewPast(api, say){
    past.set(api, (past.get(api) ?? 0) + 1);
    say('a draw had an index past the end of its vertices: in Safari the draws after it in the pass'
        + ' are lost');
}

/** Calls and shaders a renderer in Rust could not do that are right, by what it said, in this
 * thread. @type {Map<string, number>} */
const refused = new Map();

/** One such. @param {string} what @returns {boolean} whether it is the first of its kind */
export function refusedInRust(what){
    const before = refused.get(what) ?? 0;
    refused.set(what, before + 1);
    return before === 0;
}

/** For a report's line. @param {Map<string, number>} counts */
const describeCounts = counts=>
    [...counts].map(([what, times])=>`${what} ${times}`).join(', ') || 'none';

/** What a device compiles: one made while a scene goes on is a frame that stands. */
const COMPILED = Object.freeze({ createShaderModule: SHADERS, createRenderPipeline: PIPELINES,
    createRenderPipelineAsync: PIPELINES, createComputePipeline: PIPELINES,
    createComputePipelineAsync: PIPELINES });

/** Counts a device's work from here on. @param {any} device */
export function countWork(device){
    const sums = new Float64Array(9);
    /** @this {any} @param {any} descriptor */
    function counted(descriptor){
        sums[PASSES]++;
        return this[BEGIN](descriptor);
    }
    /** Texels that go up between draws: by a buffer, which the core in Rust writes with the rest
     * of a frame's and the renderer in JavaScript maps, so only here are both counted alike.
     *
     * @this {any} @param {any} from @param {any} to @param {any} size
     */
    function copied(from, to, size){
        sums[COPIES]++;
        sums[COPIED] += from.bytesPerRow * (from.rowsPerImage ?? size[1] ?? size.height ?? 1)
            * (size[2] ?? size.depthOrArrayLayers ?? 1);
        return this[COPY](from, to, size);
    }
    for (const [name, which] of Object.entries(COMPILED))
    {
        const make = device[name]?.bind(device);
        if (make)
        {
            device[name] = (/** @type {any} */ descriptor)=>{
                sums[which]++;
                return make(descriptor);
            };
        }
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
                encoder[COPY] = encoder.copyBufferToTexture;
                encoder.copyBufferToTexture = copied;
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
        const megabytes = (/** @type {number} */ which)=>(sums[which] / 2 ** 20).toFixed(1);
        return `${sums[PASSES]} passes, ${sums[SUBMITS]} submits, ${sums[WRITES]} writeBuffer of ${
            megabytes(WRITTEN)} MB, ${sums[TEXTURES]} writeTexture, ${sums[COPIES]} texel copies of`
            + ` ${megabytes(COPIED)} MB, ${sums[SHADERS]} shader modules and ${
                sums[PIPELINES]} pipelines; sent before a frame's end: ${describeCounts(early)}${
                ended.size === 0 ? '' : `; passes ended by: ${describeCounts(ended)}`}; draws with`
            + ` an index past their vertices: ${describeCounts(past)}`
            + `; right and refused in Rust: ${describeCounts(refused)}`;
    };
    return describeWork;
}
