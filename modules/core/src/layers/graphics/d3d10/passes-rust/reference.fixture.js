/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { testScratch } from '../../../cache/testing.fixture.js';
import { deviceRooms } from '../../device-rooms.fixture.js';
import { createBackend } from '../../webgpu/backend.js';
import { createFakeDevice } from '../../webgpu/internal/checked-device.fixture.js';
import { D3D11CreateDevice } from '../device.js';
import { DrawRecords } from '../draw-records.js';
import { parseDxbc, SHADER_KIND } from '../dxbc.js';
import { createGeometry } from '../geometry.js';
import { createPipelineKeys } from '../pipeline-key.js';
import {
    assemble, dclThreadGroup, passThroughVertexShader, quadDomainShader, quadHullShader, ret,
    triangleGeometryShader,
} from '../shader-fixtures.js';
import { createTessellation } from '../tessellation.js';
import * as shaders from '../wgsl.js';

const USAGE = { UNIFORM: 64, STORAGE: 128, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, INDIRECT: 256 };
const ENTRIES = ['', 'computeMain', 'vertexPatches', 'domainPositions', 'geometryMain',
    'scanGeometry', 'listGeometry', 'streamOut', 'streamOutDone', 'setFilled', 'drawAuto',
    'indirectPatches', 'vertexPatches', 'hullMain', 'tessellatePatches', 'scanPatches'];
const GEOMETRY = ['', '', '', 'params', 'args', 'indirect-limit', 'vertices', 'places',
    'starts', 'counts', 'offsets', 'indices', 'unbound-0', 'unbound-1', 'unbound-2', 'unbound-3'];
const TESS = ['params', 'args', 'indirect', 'vertices', 'points', 'constants', 'patches',
    'counts', 'offsets', 'domain', 'indices'];
const LOCAL = 2 ** 31;

/** @param {Uint8Array} bytes */
function shader(bytes){
    const container = parseDxbc(bytes);
    assert.ok(container);
    return { container };
}

/** @param {string} label */
function localName(label){
    const name = label.split(':')[2];
    if (name === 'counters')
    {
        return 2;
    }
    const tess = label.includes('tessellation');
    const index = (tess ? TESS : GEOMETRY).indexOf(name);
    assert.ok(index >= 0, label);
    return index + (tess ? 16 : 0);
}

/** Record the real service calls and the actual bytes at DynamicBuffer.unlock. */
export function reference(){
    const gpu = createFakeDevice({ empty: true });
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    /** @type {Map<object, number>} */
    const names = new Map();
    /** @type {Map<number, Uint32Array>} */
    const uploads = new Map();
    /** @type {Map<string, Promise<string>>} */
    const pipelines = new Map();
    /** @type {Map<Promise<string>, number>} */
    const programs = new Map();
    /** @type {number[][]} */
    const sizes = [];
    /** @type {string[]} */
    const lost = [];
    const { idOf } = createPipelineKeys();
    /** @param {number} id */
    function external(id){
        const buffer = backend.createDynamicBuffer({ label: 'input', size: 256,
            usage: 0x18c, gpuOnly: true, keep: false });
        names.set(buffer.gpu, id);
        return { gpu: buffer, desc: { ByteWidth: 256 }, bytes: new Uint8Array(256),
            counted: new Map() };
    }
    const zeros = external(LOCAL + 1);
    const target = external(101);
    const args = external(102);
    const vertex = external(103);
    const index = external(104);
    /** A pass is found by its shader's translation: one for each. */
    const translated = new WeakMap();
    const services = {
        backend: {
            createDynamicBuffer(/** @type {any} */ desc){
                const buffer = backend.createDynamicBuffer(desc);
                const id = LOCAL + localName(desc.label);
                sizes.push([id, desc.size, desc.usage]);
                names.set(buffer.gpu, id);
                const unlock = buffer.unlock.bind(buffer);
                buffer.unlock = (/** @type {any} */ lock)=>{
                    const data = new Uint8Array(lock.data).slice();
                    uploads.set(id, new Uint32Array(data.buffer));
                    unlock(lock);
                    names.set(buffer.gpu, id);
                };
                return buffer;
            },
            releaseDynamicBuffer: (/** @type {any} */ b)=>backend.releaseDynamicBuffer(b),
        },
        BufferUsage: USAGE, idOf, shaders, records: new DrawRecords(),
        lose: (/** @type {string} */ reason)=>void lost.push(reason),
        translatedFor(/** @type {any} */ { shader: of }){
            const made = translated.get(of) ?? shaders.translateShader(of.container);
            translated.set(of, made);
            return made;
        },
        backingOf: (/** @type {any} */ b)=>b,
        placeholder: ()=>zeros.gpu,
        bindingsFor: ()=>[],
        vertexLayouts: (/** @type {any} */ layout, /** @type {any} */ _,
            /** @type {number[]} */ strides)=>({ slots: [0], buffers: [{
            arrayStride: strides[0], stepMode: 'vertex',
            attributes: [{ shaderLocation: 0, offset: layout.offset, format: 'float32x4' }],
        }] }),
        computed: (/** @type {string} */ key)=>pipelines.get(key),
        computeFor(/** @type {string} */ key, /** @type {string} */ code,
            /** @type {string} */ entry)
        {
            assert.ok(code.includes(`fn ${entry}`));
            const program = key.startsWith('tess-vs:') ? 12 : ENTRIES.indexOf(entry);
            assert.ok(program > 0);
            const made = pipelines.get(key) ?? Promise.resolve(key);
            pipelines.set(key, made);
            programs.set(made, program);
            return made;
        },
    };
    const reads = /** @type {import('../linked-passes.js').PassServices} */ (
        /** @type {unknown} */ (services));
    const geometry = createGeometry(reads);
    const tess = createTessellation(reads);
    const vs = shader(passThroughVertexShader());
    const gs = shader(triangleGeometryShader());
    const so = { ...gs, streamOutput: { strides: [24], entries: [{ Stream: 0,
        SemanticName: 'SV_POSITION', SemanticIndex: 0, StartComponent: 0, ComponentCount: 4,
        OutputSlot: 0 }] } };
    const hs = shader(quadHullShader({ factor: 3 }));
    const ds = shader(quadDomainShader());
    const hull = shaders.linkHull(hs.container).stage;
    const layout = { offset: 0 };

    /** @param {any[]} commands */
    function trace(commands){
        return commands.map(c=>{
            if (c.kind === 'copyBuffer')
            {
                return [2, names.get(c.source), c.sourceOffset, names.get(c.destination),
                    c.destinationOffset, c.size];
            }
            const grid = Array.isArray(c.grid) ? c.grid
                : [names.get(c.grid.buffer), c.grid.offset];
            return [20, programs.get(c.pipeline), grid,
                c.groups.map((/** @type {any[]} */ group)=>group.map(({ binding, resource })=>
                    [binding, names.get(resource.buffer), resource.offset, resource.size]))];
        });
    }

    /** @param {Uint32Array} q @param {Uint32Array} source @param {number} mode */
    function draw(q, source, mode){
        const patches = (mode & 1) !== 0;
        const through = (mode & 2) !== 0;
        const output = (mode & 4) !== 0;
        const indirect = (mode & 8) !== 0;
        const indexed = (q[1] & 1) !== 0;
        const stage = output ? so : gs;
        const pipeline = {
            stages: { vs: { shader: vs }, gs: { shader: through ? stage : null },
                hs: { shader: patches ? hs : null }, ds: { shader: patches ? ds : null } },
            topology: q[2], inputLayout: layout, indexFormat: q[19], indexOffset: q[20],
            vertexStrides: [q[83]], vertexOffsets: [q[84]], vertexBuffers: [vertex],
            indexBuffer: index, streamOutput: [target],
        };
        q[8] = idOf(vs);
        q[9] = through ? idOf(stage) : 0;
        q[13] = idOf(layout);
        if (patches)
        {
            q.set([idOf(hs), idOf(ds)], 10);
            q.set([hull.inputPoints, hull.outputPoints, hull.inputRegisters,
                hull.outputRegisters, hull.constantRegisters, 2, hull.partitioning], 39);
            q[56] = hull.output;
        }
        if (indirect)
        {
            args.counted.set(q[24], q[26]);
            new Uint32Array(args.bytes.buffer, q[24], 5).set(source);
        }
        const direct = { instanceCount: q[4], startInstance: q[7],
            vertexCount: indexed ? 0 : q[3], startVertex: indexed ? 0 : q[5],
            ...(indexed ? { indexCount: q[3], startIndex: q[5], baseVertex: q[6] | 0 } : {}),
            ...(indirect ? { indirect: { buffer: args, offset: q[24] } } : {}) };
        const before = pipelines.size;
        sizes.length = 0;
        uploads.clear();
        const t = patches ? tess.prepare(pipeline, direct) : null;
        const g = through ? geometry.prepare(pipeline, direct, t) : null;
        assert.deepEqual(lost, []);
        assert.equal(!!g, through);
        assert.equal(!!t, patches);
        const result = trace([...(t?.commands ?? []), ...(g?.commands.slice(0, g.count) ?? [])]);
        return { result, uploads, sizes, misses: pipelines.size - before,
            positions: t?.positions, argsAt: g?.drawn?.argsAt };
    }
    return { draw, pipelines, uploads,
        bind: (/** @type {number} */ offset)=>trace([geometry.bind([target], [offset])]),
        auto: ()=>trace([geometry.autoArgs(target, 16, 8)?.command]),
        end(){
            geometry.endFrame();
            return tess.endFrame();
        },
    };
}

/** The renderer and immediate context choose between the three grid words and GPU arguments. */
export async function dispatches(){
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    /** @type {import('../device.js').DeviceRequest11} */
    const out = { wantDevice: true, wantContext: true };
    assert.equal(D3D11CreateDevice(null, 1, null, 0, [0xb000], out,
        { ...deviceRooms(), backend }), 0);
    const device = out.device;
    const context = out.context;
    /** @type {{ shader?: any, resource?: any }} */
    const made = {};
    assert.equal(device.CreateComputeShader(assemble({ kind: SHADER_KIND.COMPUTE, major: 5,
        instructions: [dclThreadGroup(4, 1, 1), ret()] }), made), 0);
    context.CSSetShader(made.shader, null, 0);
    assert.equal(device.CreateBuffer({ ByteWidth: 64, Usage: 0, BindFlags: 128, CPUAccessFlags: 0,
        MiscFlags: 0, MiscFlags11: 16, StructureByteStride: 0 }, null, made), 0);
    for (let i = 0; i < 12; i++)
    {
        context.Dispatch(i, 2, 1);
        context.DispatchIndirect(made.resource, 4 * i);
    }
    context.Flush();
    await device.idle();
    assert.deepEqual(gpu.errors, []);
    return gpu.of('dispatchWorkgroups').map((/** @type {any} */ call)=>
        call.indirect ? [call.indirect.offset] : call.grid);
}
