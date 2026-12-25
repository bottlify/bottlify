/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The calls of Direct3D 10 and 11 that take a run of a pipeline's slots: which arguments say
 * where it starts and how long it is, and how many slots there are of the kind.
 */

import { D3D10_LIMITS, D3D11_KEEP_UNORDERED_ACCESS_VIEWS, D3D11_LIMITS } from './constants.js';

/**
 * A run of slots in a call: the arguments of its start (none: the first slot) and its count, and
 * whether a count of all ones means the slots are kept as they are.
 *
 * @typedef {{ start?: number, count: number, slots: number, keeps?: boolean }} Run
 */

const TARGETS = D3D10_LIMITS.SIMULTANEOUS_RENDER_TARGETS;
const VIEWS = D3D11_LIMITS.UNORDERED_ACCESS_SLOTS_1;

/** Each stage's, by what follows its prefix. @type {Record<string, number>} */
const STAGE_KINDS = {
    ConstantBuffers: D3D10_LIMITS.CONSTANT_BUFFER_SLOTS,
    ConstantBuffers1: D3D10_LIMITS.CONSTANT_BUFFER_SLOTS,
    ShaderResources: D3D10_LIMITS.SHADER_RESOURCE_SLOTS,
    Samplers: D3D10_LIMITS.SAMPLER_SLOTS,
};

/** Direct3D 10.0 has 16 vertex buffers and 10.1 has 32; the device keeps the 32. */
const CALLS = new Map(/** @type {[string, Run[]][]} */ ([
    ...['VS', 'HS', 'DS', 'GS', 'PS', 'CS'].flatMap(stage=>['Set', 'Get'].flatMap(verb=>
        Object.entries(STAGE_KINDS).map(([kind, slots])=>[`${stage}${verb}${kind}`,
            [{ start: 0, count: 1, slots }]]))),
    ...['Set', 'Get'].flatMap(verb=>[
        [`IA${verb}VertexBuffers`, [{ start: 0, count: 1,
            slots: D3D11_LIMITS.VERTEX_INPUT_SLOTS }]],
        [`OM${verb}RenderTargets`, [{ count: 0, slots: TARGETS }]],
        [`OM${verb}RenderTargetsAndUnorderedAccessViews`, [
            { count: 0, slots: TARGETS, keeps: verb === 'Set' },
            { start: 3, count: 4, slots: VIEWS, keeps: verb === 'Set' }]],
        [`CS${verb}UnorderedAccessViews`, [{ start: 0, count: 1, slots: VIEWS }]],
        [`SO${verb}Targets`, [{ count: 0, slots: D3D10_LIMITS.SO_BUFFER_SLOTS }]],
    ]),
    ['RSSetViewports', [{ count: 0, slots: D3D10_LIMITS.VIEWPORT_AND_SCISSOR_SLOTS }]],
    ['RSSetScissorRects', [{ count: 0, slots: D3D10_LIMITS.VIEWPORT_AND_SCISSOR_SLOTS }]],
]));

/** The calls by name, for a test to go through. */
export const SLOT_CALLS = /** @type {ReadonlyMap<string, Run[]>} */ (CALLS);

/** What is said, once, of a call past the slots. @param {string} name */
export const pastSlots = name=>`${name} past the pipeline's slots is ${name.includes('Get')
    ? 'answered for the slots there are' : 'ignored'}`;

/** Whether a run lies past the slots. @param {number} start @param {number} count @param {number} slots */
export const isPast = (start, count, slots)=>count > slots || start > slots - count;

/**
 * A program's call held to the slots before anything is read by its count. One that sets past
 * them does nothing at all. One that gets writes no more places than there are slots, and none
 * for a slot that is not there.
 *
 * @template {(target: any, args: number[]) => any} Handler
 * @param {string} name @param {Handler} handler @param {(detail: string) => void} diverge
 * @returns {Handler}
 */
export function heldToSlots(name, handler, diverge){
    const runs = CALLS.get(name);
    if (!runs)
    {
        return handler;
    }
    const gets = name.includes('Get');
    return /** @type {Handler} */ ((target, args)=>{
        let held = args;
        for (let index = 0; index < runs.length; index++)
        {
            const { start, count, slots, keeps } = runs[index];
            const asked = args[count] >>> 0;
            if (keeps && asked === D3D11_KEEP_UNORDERED_ACCESS_VIEWS
                || !isPast(start === undefined ? 0 : args[start] >>> 0, asked, slots))
            {
                continue;
            }
            diverge(pastSlots(name));
            if (!gets)
            {
                return undefined;
            }
            held = held === args ? [...args] : held;
            held[count] = Math.min(asked, slots);
        }
        return handler(target, held);
    });
}
