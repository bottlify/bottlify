/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The fake device with WebGPU's rule on destroyed objects: a submit whose commands
 * name a destroyed texture or buffer is refused whole, which loses the frame, another
 * process's as well. A test file that made such a submit fails at its end, since a
 * renderer goes on after a lost frame and the test may look elsewhere.
 */

import assert from 'node:assert/strict';
import { after } from 'node:test';
import { createFakeDevice as createUnchecked } from './fake-device.fixture.js';

/** What was refused in this file, for its end. @type {string[]} */
const refusals = [];
after(()=>assert.deepEqual(refusals, [], 'submits that named a destroyed object'));

/** The refusals so far, taken: for the test of the rule itself. */
export const takeRefusals = ()=>refusals.splice(0);

/**
 * As `createFakeDevice`; a `quiet` device, which a measurement runs on, is left as it is.
 *
 * @param {Parameters<typeof createUnchecked>[0]} [options]
 * @returns {ReturnType<typeof createUnchecked>}
 */
export function createFakeDevice(options){
    const gpu = createUnchecked(options);
    if (options?.quiet)
    {
        return gpu;
    }
    const { device, queue } = gpu;
    /** What each command buffer names. @type {WeakMap<object, Set<any>>} */
    const named = new WeakMap();
    const createCommandEncoder = device.createCommandEncoder;
    device.createCommandEncoder = (/** @type {any} */ descriptor)=>{
        const encoder = createCommandEncoder(descriptor);
        /** @type {Set<any>} */
        const uses = new Set();
        /** A view, a buffer binding, a copy's side, or the object itself. @param {any} one */
        const use = one=>{
            const object = one?.texture ?? one?.buffer ?? one;
            if (object)
            {
                uses.add(object);
            }
        };
        /**
         * @param {any} on @param {string} method
         * @param {(...args: any[]) => void} note
         */
        const noted = (on, method, note)=>{
            const plain = on[method];
            if (plain)
            {
                on[method] = (/** @type {any[]} */ ...args)=>{
                    note(...args);
                    return plain.apply(on, args);
                };
            }
        };
        /** @param {any} pass */
        const notedPass = pass=>{
            noted(pass, 'setBindGroup', (_index, group)=>
                group?.entries?.forEach((/** @type {any} */ entry)=>use(entry.resource)));
            noted(pass, 'setVertexBuffer', (_slot, buffer)=>use(buffer));
            for (const method of ['setIndexBuffer', 'drawIndirect', 'drawIndexedIndirect',
                'dispatchWorkgroupsIndirect'])
            {
                noted(pass, method, use);
            }
            return pass;
        };
        const { beginRenderPass, beginComputePass, finish } = encoder;
        encoder.beginRenderPass = (/** @type {any} */ pass)=>{
            for (const attachment of [...pass.colorAttachments ?? [], pass.depthStencilAttachment])
            {
                use(attachment?.view);
                use(attachment?.resolveTarget);
            }
            return notedPass(beginRenderPass(pass));
        };
        encoder.beginComputePass = (/** @type {any} */ pass)=>notedPass(beginComputePass(pass));
        for (const method of ['copyBufferToTexture', 'copyTextureToBuffer', 'copyTextureToTexture'])
        {
            noted(encoder, method, (source, destination)=>{
                use(source);
                use(destination);
            });
        }
        noted(encoder, 'copyBufferToBuffer', (source, _at, destination)=>{
            use(source);
            use(destination);
        });
        noted(encoder, 'resolveQuerySet', (_set, _first, _count, destination)=>use(destination));
        encoder.finish = ()=>{
            const buffer = finish();
            named.set(buffer, uses);
            return buffer;
        };
        return encoder;
    };
    const submit = queue.submit;
    queue.submit = (/** @type {any[]} */ buffers)=>{
        for (const buffer of buffers)
        {
            for (const one of named.get(buffer) ?? [])
            {
                if (one.destroyed)
                {
                    const said = `submit: "${one.descriptor?.label ?? one.id}" is destroyed`;
                    refusals.push(said);
                    gpu.errors.push(said);
                    return;
                }
            }
        }
        submit(buffers);
    };
    return gpu;
}
