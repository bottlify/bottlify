/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The passes before a draw through a geometry shader or the tessellator are linked once for
 * what they are made of: a draw of the state of one before writes no shader's text, and one
 * whose state differs in what a text or a pipeline is of does. A text is seen written as its
 * shader's body is read, which only a linker does, or as a pipeline is asked for.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testScratch } from '../../cache/testing.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { parseDxbc } from './dxbc.js';
import { DrawRecords } from './draw-records.js';
import { createGeometry } from './geometry.js';
import {
    passThroughVertexShader, quadDomainShader, quadHullShader, triangleGeometryShader,
} from './shader-fixtures.js';
import { createTessellation } from './tessellation.js';
import * as inJavaScript from './wgsl.js';
import { translateShader } from './wgsl.js';

/** @param {Uint8Array} bytes @param {object} [more] */
const shaderOf = (bytes, more = {})=>({ container: /** @type {any} */ (parseDxbc(bytes)), ...more });

function rig(){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    /** @type {Map<string, Promise<any>>} */
    const pipelines = new Map();
    /** @type {WeakMap<object, any>} */
    const translations = new WeakMap();
    /** @type {WeakMap<object, number>} */
    const ids = new WeakMap();
    let numbered = 0;
    const seen = { texts: 0, asked: 0 };
    /** @type {string[]} */
    const lost = [];
    const services = {
        backend, BufferUsage: { UNIFORM: 0x40, STORAGE: 0x80, COPY_SRC: 4, COPY_DST: 8,
            INDEX: 0x10, INDIRECT: 0x100 },
        lose: (/** @type {string} */ detail)=>void lost.push(detail),
        idOf: (/** @type {any} */ object)=>{
            if (object === null)
            {
                return 0;
            }
            if (!ids.has(object))
            {
                ids.set(object, ++numbered);
            }
            return ids.get(object) ?? 0;
        },
        translatedFor: (/** @type {any} */ { shader })=>{
            if (!translations.has(shader))
            {
                const { body, ...rest } = translateShader(shader.container);
                translations.set(shader, { ...rest, get body(){
                    seen.texts++;
                    return body;
                } });
            }
            return translations.get(shader);
        },
        computeFor: (/** @type {string} */ key)=>{
            seen.asked++;
            const made = pipelines.get(key) ?? Promise.resolve({ key });
            pipelines.set(key, made);
            return made;
        },
        computed: (/** @type {string} */ key)=>pipelines.get(key),
        vertexLayouts: (/** @type {any} */ layout, /** @type {any} */ _,
            /** @type {number[]} */ strides)=>({ slots: [layout.slot], buffers: [{
            arrayStride: strides[layout.slot], stepMode: 'vertex',
            attributes: [{ shaderLocation: 0, offset: layout.offset, format: 'float32x4' }] }] }),
        bindingsFor: ()=>[],
        shaders: inJavaScript,
        records: new DrawRecords(),
        backingOf: ()=>null,
        placeholder: ()=>({ gpu: {} }),
    };
    return { services, pipelines, lost, seen, geometry: createGeometry(/** @type {any} */ (services)),
        tessellation: createTessellation(/** @type {any} */ (services)) };
}

const layoutA = { slot: 0, offset: 0 };
const state = ()=>({
    stages: { vs: { shader: shaderOf(passThroughVertexShader()) },
        gs: { shader: shaderOf(triangleGeometryShader()) },
        hs: { shader: /** @type {any} */ (null) }, ds: { shader: /** @type {any} */ (null) } },
    topology: 4, inputLayout: /** @type {any} */ (layoutA), vertexStrides: [16, 16],
    vertexOffsets: [0, 0], vertexBuffers: [null, null], indexBuffer: null });
const DRAW = { vertexCount: 6, startVertex: 0 };

/** @typedef {ReturnType<typeof state>} State */
/** @typedef {ReturnType<typeof rig>} Rig */

/**
 * Draws a state, every pass of it with a pipeline; whether it wrote or asked for any program.
 *
 * @param {Rig} r @param {State} given @param {any} draw
 */
function linkedBy(r, given, draw){
    const before = { ...r.seen };
    const tessellated = given.stages.hs.shader ? r.tessellation.prepare(given, draw) : null;
    const through = given.stages.gs.shader ? r.geometry.prepare(given, draw, tessellated) : null;
    const passes = [...tessellated?.commands ?? [],
        ...through?.commands.slice(0, through.count) ?? []];
    assert.deepEqual(r.lost, []);
    assert.ok(passes.length >= 4);
    passes.filter(pass=>pass.kind === 'dispatch').forEach(pass=>
        assert.ok(pass.pipeline instanceof Promise, pass.what));
    return r.seen.texts !== before.texts || r.seen.asked !== before.asked;
}

const patches = (/** @type {State} */ s)=>{
    s.topology = 33;
    s.stages.hs.shader = shaderOf(quadHullShader({ factor: 3 }));
    s.stages.ds.shader = shaderOf(quadDomainShader());
};
const STREAMED = { streamOutput: { entries: [{ Stream: 0, SemanticName: 'SV_POSITION',
    SemanticIndex: 0, StartComponent: 0, ComponentCount: 4, OutputSlot: 0 }], strides: null } };

/** @type {Record<string, { from?: (s: State) => void, change: (s: State) => void }>} */
const CHANGES = {
    'the stride of a stream it reads': { change: s=>s.vertexStrides = [32, 16] },
    'the input layout': { change: s=>s.inputLayout = { slot: 1, offset: 0 } },
    'the vertex shader': { change: s=>s.stages.vs.shader = shaderOf(passThroughVertexShader()) },
    'the geometry shader': {
        change: s=>s.stages.gs.shader = shaderOf(triangleGeometryShader()) },
    'what is streamed out': {
        change: s=>s.stages.gs.shader = shaderOf(triangleGeometryShader(), STREAMED) },
    'the primitive a vertex shader is passed on by': {
        from: s=>s.stages.gs.shader = shaderOf(passThroughVertexShader(),
            { passThrough: true, ...STREAMED }), change: s=>s.topology = 1 },
    'the tessellator before the geometry shader': { change: patches },
    'the hull shader': { from: patches,
        change: s=>s.stages.hs.shader = shaderOf(quadHullShader({ factor: 3 })) },
    'the domain shader': { from: patches,
        change: s=>s.stages.ds.shader = shaderOf(quadDomainShader()) },
    'the stride, before the tessellator alone': { from: s=>{
        patches(s);
        s.stages.gs.shader = /** @type {any} */ (null);
    }, change: s=>s.vertexStrides = [32, 16] },
};

for (const [what, { from = ()=>{}, change }] of Object.entries(CHANGES))
{
    test(`draws of one state link nothing; ${what} changed does, once`, ()=>{
        const r = rig();
        const given = state();
        from(given);
        const changed = { ...given, stages: { vs: { ...given.stages.vs },
            gs: { ...given.stages.gs }, hs: { ...given.stages.hs }, ds: { ...given.stages.ds } } };
        change(changed);
        assert.equal(linkedBy(r, given, DRAW), true, 'the first');
        assert.equal(linkedBy(r, given, { vertexCount: 12, startVertex: 3 }), false,
            'one like it, of other vertices');
        assert.equal(linkedBy(r, changed, DRAW), true, 'the first changed');
        assert.equal(linkedBy(r, changed, DRAW), false);
        assert.equal(linkedBy(r, given, DRAW), false, 'back, both are kept');
        // The cache of pipelines let them go, as no draw had asked for long.
        r.pipelines.clear();
        assert.equal(linkedBy(r, given, DRAW), true, 'its pipelines gone');
        assert.equal(linkedBy(r, given, DRAW), false);
    });
}

test('a stream no input reads may change its stride and nothing is linked', ()=>{
    const r = rig();
    const given = state();
    linkedBy(r, given, DRAW);
    given.vertexStrides = [16, 48];
    assert.equal(linkedBy(r, given, DRAW), false);
});
