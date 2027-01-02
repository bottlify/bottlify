/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The draws a recording GPU was given, each by what it is made with, whoever asked: for a test of
 * what a program's draw has, and not of how a renderer came to it.
 *
 * @typedef {Object} DrawSeen
 * @property {any} pipeline  its descriptor
 * @property {any[]} targets  the textures of its pass
 * @property {any[]} textures  those of its bind groups, a target of its own pass not among them
 * @property {any[]} samplers  their descriptors
 * @property {any[]} streams  the vertex buffers bound, each `{ buffer, offset }`
 * @property {{ buffer: any, offset: number, format: string } | null} indices
 * @property {number[]} args  the draw's own
 * @property {boolean} indexed
 */

/** @param {any} gpu  a fake device that keeps its log @returns {DrawSeen[]} */
export function drawsSeen(gpu){
    const made = new Map(gpu.calls.filter((/** @type {any} */ call)=>
        /^createRenderPipeline/.test(call.op)).map((/** @type {any} */ call)=>
        [call[call.op], call.descriptor]));
    /** @type {Map<any, any>} */
    const passes = new Map();
    /** @type {DrawSeen[]} */
    const seen = [];
    for (const call of gpu.calls)
    {
        const on = passes.get(call.pass);
        switch (call.op)
        {
            case 'beginRenderPass':
                passes.set(call.pass, { pipeline: null, groups: [], streams: [], indices: null,
                    targets: call.descriptor.colorAttachments.map((/** @type {any} */ one)=>
                        one?.view.texture) });
                break;
            case 'setPipeline':
                on && (on.pipeline = call.pipeline);
                break;
            case 'setBindGroup':
                on && (on.groups[call.index] = call.group);
                break;
            case 'setVertexBuffer':
                on.streams[call.slot] = { buffer: call.buffer, offset: call.offset };
                break;
            case 'setIndexBuffer':
                on.indices = { buffer: call.buffer, offset: call.offset, format: call.format };
                break;
            case 'draw':
            case 'drawIndexed':
            {
                const bound = on.groups.flatMap((/** @type {any} */ group)=>
                    (group?.entries ?? []).map((/** @type {any} */ one)=>one.resource));
                seen.push({ pipeline: made.get(on.pipeline), targets: on.targets,
                    textures: bound.map((/** @type {any} */ one)=>one?.texture).filter(Boolean),
                    samplers: bound.filter((/** @type {any} */ one)=>one?.kind === 'sampler')
                        .map((/** @type {any} */ one)=>one.descriptor),
                    streams: [...on.streams], indices: on.indices, args: call.args,
                    indexed: call.op === 'drawIndexed' });
                break;
            }
            default:
        }
    }
    return seen;
}
