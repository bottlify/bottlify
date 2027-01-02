/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The vertex shader run as compute before a tessellator's or a geometry shader's passes
 * (`linkVertexPatches`), linked once for what it is made of: its text is tens of kilobytes, and
 * a draw of the same state needs only its pipeline and what it binds.
 */

import { SYSTEM_VALUE } from './dxbc.js';
import { STAGE, VERTEX_PATCH_BINDING } from './wgsl.js';

/**
 * What was linked of three objects, kept no longer than any of them lives.
 *
 * @template Made
 */
export class LinkedOf {
    constructor(){
        /** @type {WeakMap<object, WeakMap<object, WeakMap<object, Made[]>>>} */
        this.made = new WeakMap();
    }

    /** All of them made so far, to be added to. @param {object} a @param {object} b @param {object} c @returns {Made[]} */
    of(a, b, c){
        let byB = this.made.get(a);
        if (byB === undefined)
        {
            byB = new WeakMap();
            this.made.set(a, byB);
        }
        let byC = byB.get(b);
        if (byC === undefined)
        {
            byC = new WeakMap();
            byB.set(b, byC);
        }
        let list = byC.get(c);
        if (list === undefined)
        {
            list = [];
            byC.set(c, list);
        }
        return list;
    }
}

/** A draw with no input layout bound. */
const NO_LAYOUT = Object.freeze({});
const NO_BUFFERS = Object.freeze({ buffers: [], slots: [] });

/** @param {number} binding @param {string} type */
const entry = (binding, type)=>({ binding, visibility: STAGE.COMPUTE, buffer: { type } });
const VERTEX_PATCH_ENTRIES = [
    entry(VERTEX_PATCH_BINDING.indices, 'read-only-storage'),
    entry(VERTEX_PATCH_BINDING.out, 'storage'),
    entry(VERTEX_PATCH_BINDING.params, 'uniform'),
];

/**
 * Compute pipelines by key: `computeFor` over several groups, built once for its key, and
 * `computed`, that one where it was built and is still kept.
 *
 * @typedef {{ computeFor: (key: string, code: string, entryPoint: string, groups: any[][],
 *     label: string, unsupported?: string[]) => Promise<{ gpu: any, layouts: any[] }>,
 *     computed: (key: string) => Promise<any> | undefined }} ComputePipelines
 */
/**
 * The renderer's, of the passes before a draw: `diverge` says once what is drawn otherwise than
 * asked, `placeholder` is a storage buffer of zeros for one not bound.
 *
 * @typedef {ComputePipelines & PassReads & { backend: any, BufferUsage: any,
 *     shaders: import('../d3d10-core/shaders.mjs').Shaders,
 *     records: import('./draw-records.js').DrawRecords, lose: (detail: string) => void,
 *     diverge?: (detail: string) => void, idOf: (object: any) => number }} PassServices
 */
/**
 * @typedef {{ translatedFor: (stage: any) => any,
 *     backingOf: (resource: any) => any, placeholder: () => any, bindingsFor: BindingsFor,
 *     vertexLayouts: VertexLayouts }} PassReads
 */
/**
 * @typedef {(stage: any, entries: any[], uavs?: readonly any[],
 *     run?: import('./draw-records.js').BindingRun) => object[]} BindingsFor
 * @typedef {(inputLayout: any, program: any, strides: number[]) =>
 *     ({ buffers: any[], slots: number[] } | string)} VertexLayouts
 */

/**
 * @typedef {Object} VertexPass
 * @property {string} key  its pipeline's (`computed`)
 * @property {any[]} entries  what the shader itself binds
 * @property {{ buffers: any[], slots: number[] }} layout  the streams it reads
 * @property {number} vertices @property {number[]} strides  its slots', which it was linked for
 */
/**
 * The stage that reads what a vertex shader writes, and the vertices it takes a primitive.
 *
 * @typedef {{ shader: any, inputs: any[], registers: number, vertices: number }} Next
 */

/**
 * @param {PassServices} services
 * @param {{ key: string, label: string }} names  what its pipelines are known by
 */
export function createVertexPasses(services, { key: prefix, label }){
    const { computeFor, computed, idOf, translatedFor } = services;
    /** @type {LinkedOf<VertexPass>} */
    const linked = new LinkedOf();
    /**
     * @param {VertexPass[]} passes @param {number} vertices @param {readonly number[]} strides
     */
    const passFor = (passes, vertices, strides)=>{
        for (let index = 0; index < passes.length; index++)
        {
            const pass = passes[index];
            const { slots } = pass.layout;
            let same = pass.vertices === vertices;
            for (let k = 0; same && k < slots.length; k++)
            {
                same = pass.strides[k] === strides[slots[k]];
            }
            if (same)
            {
                return pass;
            }
        }
        return null;
    };
    /**
     * Links the pass and has its pipeline built. Apart from the question, which is asked at each
     * draw and makes nothing.
     *
     * @param {VertexPass[]} passes @param {VertexPass | null} known  it, its pipeline gone from
     *     the cache unused
     * @param {any} vs  its shader's translation @param {any} inputLayout @param {any} strides
     * @param {Next} next
     * @returns {VertexPass | string}
     */
    const link = (passes, known, vs, inputLayout, strides, next)=>{
        const attributes = vs.inputs.filter((/** @type {any} */ element)=>
            element.systemValue === SYSTEM_VALUE.UNDEFINED
            && element.register < vs.inputRegisters)
            .map((/** @type {any} */ element)=>({ location: element.register,
                semantic: element.name, index: element.index }));
        const layout = inputLayout ? services.vertexLayouts(inputLayout, { attributes }, strides)
            : attributes.length > 0 ? 'no input layout is bound' : NO_BUFFERS;
        if (typeof layout === 'string')
        {
            return layout;
        }
        const { code, entries, unsupported } = services.shaders.linkVertexPatches(vs, next.inputs,
            next.registers, layout.buffers);
        const key = `${prefix}:${idOf(vs)}|${idOf(next.shader)}|${next.vertices}|`
            + `${idOf(inputLayout)}|`
            + `${layout.buffers.map(buffer=>`${buffer.stepMode}:${buffer.arrayStride}`)}`;
        computeFor(key, code, 'vertexPatches', [entries, [...VERTEX_PATCH_ENTRIES,
            ...layout.buffers.map((_, k)=>entry(VERTEX_PATCH_BINDING.streams + k,
                'read-only-storage'))]], `${label}#${idOf(vs)}`, unsupported);
        const pass = known ?? { key, entries, layout, vertices: next.vertices,
            strides: layout.slots.map(slot=>strides[slot]) };
        if (known === null)
        {
            passes.push(pass);
        }
        return pass;
    };
    /**
     * The pass a draw needs, its pipeline built or being built; or why there is none.
     *
     * @param {any} stage  the vertex stage: its shader is translated for what is bound to it
     * @param {any} inputLayout @param {any} strides  by slot
     * @param {Next} next
     * @returns {VertexPass | string}
     */
    return (stage, inputLayout, strides, next)=>{
        const vs = translatedFor(stage);
        const passes = linked.of(vs, next.shader, inputLayout ?? NO_LAYOUT);
        const known = passFor(passes, next.vertices, strides);
        return known !== null && computed(known.key) !== undefined ? known
            : link(passes, known, vs, inputLayout, strides, next);
    };
}
