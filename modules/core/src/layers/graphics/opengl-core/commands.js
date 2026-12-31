/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Numeric commands shared with the Rust build. Handles index tables, never JS addresses. */
export const GPU = Object.freeze({
    BEGIN: 1, PIPELINE: 2, GROUP: 3, VERTEX: 4, SCISSOR: 5, STENCIL: 6, DRAW: 7,
    END: 8, SUBMIT: 9, BUFFER: 10, TEXTURE: 11, BIND: 12, COMPILE: 13, DROP: 14,
    WRITE: 15, TEXELS: 16, COPY: 17, INDEX: 18, INDEXED: 19, READ: 20,
});

/** Number of words including the opcode. */
export const WIDTH = Object.freeze([0, 2, 2, 3, 4, 5, 2, 3, 1, 1, 3, 3, 3, 3, 2, 5, 4, 6, 4, 4, 4]);

/**
 * One player per device. Descriptors, copy layouts and the submit array are reused.
 * The caller resolves shader modules, texture views and pass attachments before use.
 * Pipeline creation may return a promise. The caller awaits preparation before playback.
 * @param {any} device @param {any} plan @param {Uint8Array} upload
 */
export function createPlayer(device, plan, upload){
    const { queue } = device;
    const { objects, descriptors, passes } = plan;
    const done = [null];
    let encoder = /** @type {any} */ (null);
    let pass = /** @type {any} */ (null);
    /** @param {Uint32Array} list @param {number} count */
    return function play(list, count){
        if (!Number.isInteger(count) || count < 0 || count > list.length)
        {
            throw new RangeError('bad GPU list size');
        }
        let i = 0;
        while (i < count)
        {
            const op = list[i++];
            if (i - 1 + WIDTH[op] > count)
            {
                throw new Error('truncated GPU command ' + op);
            }
            switch (op)
            {
                case GPU.BUFFER:
                    objects[list[i++]] = device.createBuffer(descriptors[list[i++]]);
                    break;
                case GPU.TEXTURE:
                    objects[list[i++]] = device.createTexture(descriptors[list[i++]]);
                    break;
                case GPU.BIND:
                    objects[list[i++]] = device.createBindGroup(descriptors[list[i++]]);
                    break;
                case GPU.COMPILE:
                    objects[list[i++]] = device.createRenderPipelineAsync(descriptors[list[i++]]);
                    break;
                case GPU.DROP: {
                    const id = list[i++];
                    objects[id].destroy?.();
                    objects[id] = null;
                    break;
                }
                case GPU.WRITE:
                    queue.writeBuffer(objects[list[i++]], list[i++], upload, list[i++], list[i++]);
                    break;
                case GPU.TEXELS:
                    queue.writeTexture(plan.targets[list[i++]], upload, plan.layouts[list[i++]],
                        plan.sizes[list[i++]]);
                    break;
                case GPU.BEGIN:
                    encoder = device.createCommandEncoder();
                    pass = encoder.beginRenderPass(passes[list[i++]]);
                    break;
                case GPU.PIPELINE:
                    pass.setPipeline(objects[list[i++]]);
                    break;
                case GPU.GROUP:
                    pass.setBindGroup(list[i++], objects[list[i++]]);
                    break;
                case GPU.VERTEX:
                    pass.setVertexBuffer(list[i++], objects[list[i++]], list[i++]);
                    break;
                case GPU.INDEX:
                    pass.setIndexBuffer(objects[list[i++]], plan.formats[list[i++]], list[i++]);
                    break;
                case GPU.SCISSOR:
                    pass.setScissorRect(list[i++], list[i++], list[i++], list[i++]);
                    break;
                case GPU.STENCIL:
                    pass.setStencilReference(list[i++]);
                    break;
                case GPU.DRAW:
                    pass.draw(list[i++], 1, list[i++], 0);
                    break;
                case GPU.INDEXED:
                    pass.drawIndexed(list[i++], 1, list[i++], list[i++] | 0, 0);
                    break;
                case GPU.END:
                    pass.end();
                    pass = null;
                    break;
                case GPU.COPY:
                    encoder.copyBufferToBuffer(objects[list[i++]], list[i++],
                        objects[list[i++]], list[i++], list[i++]);
                    break;
                case GPU.READ:
                    encoder.copyTextureToBuffer(plan.targets[list[i++]],
                        plan.readbacks[list[i++]], plan.sizes[list[i++]]);
                    break;
                case GPU.SUBMIT:
                    done[0] = encoder.finish();
                    queue.submit(done);
                    done[0] = null;
                    encoder = null;
                    break;
                default:
                    throw new Error('unknown GPU opcode ' + op);
            }
        }
        if (i !== count || pass || encoder)
        {
            throw new Error('incomplete GPU list');
        }
    };
}
