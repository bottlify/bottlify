/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the shaders in Rust: programs of every stage and every opcode made at random from a
 * seed, translated and linked by `d3d10/wgsl.js` and by the core, and both answers held equal to
 * the character - the modules' text, what they bind, and what is said of what is not translated.
 * The same text is the same pixels, whatever draws it.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SHADER_KIND, parseDxbc } from '../d3d10/dxbc.js';
import { VERTEX_FORMAT } from '../d3d10/gpuformats.js';
import {
    assemble, dclTemps, l, lt, mad, mov, o, r, ret, solidPixelShader,
} from '../d3d10/shader-fixtures.js';
import { OPCODE } from '../d3d10/sm4.js';
import * as reference from '../d3d10/wgsl.js';
import { diceOf, randomShader } from './random-shaders.fixture.js';
import { freshShaders, rustShaders as rust } from './rust-shaders.fixture.js';
import { same } from './same.fixture.js';

/** @typedef {import('./random-shaders.fixture.js').Dice} Dice */
/** @typedef {Parameters<typeof reference.translateShader>} Asked */
/** Either translator's answer to one shader. @typedef {{ js: any, rust: any,
 *     parsed: Asked[0] }} Twin */

const STAGES = Object.entries(SHADER_KIND);
const ROUNDS = 260;
const FORMATS = [...Object.values(reference.STORAGE_TEXTURE_FORMAT),
    ...Object.keys(reference.PACKED_TEXELS)];
const FETCHED = [...Object.values(VERTEX_FORMAT), 'unorm8x4-bgra', 'rg11b10ufloat',
    'unorm10-10-10-2', 'float32x9', 'none'];
/** @param {Dice} dice @returns {Asked[1]} */
function options({ roll, once, pick }){
    const slots = (/** @type {number} */ most)=>Array.from({ length: most }, (_, slot)=>slot)
        .filter(()=>once(3));
    return {
        multisampled: slots(10), depth: slots(10), stencil: slots(4),
        samplerBias: Object.fromEntries(slots(4).map(slot=>[slot, pick([0, 0.5, -1.25, 3])])),
        constantSizes: Object.fromEntries(slots(3).map(slot=>[slot, roll(64)])),
        uavFormats: Object.fromEntries(Array.from({ length: 8 }, (_, slot)=>slot)
            .filter(()=>!once(8)).map(slot=>[slot, pick(FORMATS)])),
        ...once(3) ? {} : { interfaces: [0, 1, 2].map(()=>(once(3) ? null
            : { table: roll(3), data: [roll(9), roll(9), roll(9), roll(9)] })) },
    };
}

/** @param {Dice} dice @param {Twin} vs @returns {Parameters<typeof reference.linkProgram>[2]} */
function linking({ roll, once, pick }, vs){
    const attributes = vs.parsed.inputs.filter(({ systemValue })=>systemValue === 0 && !once(4))
        .map(({ name, index })=>({ semantic: name.toLowerCase(), index, stream: roll(2),
            offset: roll(9), format: pick(FETCHED) }));
    const pass = { index: roll(3), count: 3 };
    return {
        ...once(2) ? { targets: [0, 1, 2].filter(()=>!once(3)) } : {},
        ...once(2) ? { targetScalars: { 0: pick(['f32', 'u32', 'i32']), 2: 'u32' } } : {},
        ...once(3) ? { depthBias: { units: pick([0.25, -1e-5]), slope: pick([0, 2]),
            clamp: pick([0, 0.5, -0.5]) } } : {},
        ...once(3) ? { vertexPull: { attributes, vertexBase: once(2), streams: pick([[], [
            { stepMode: /** @type {const} */ ('vertex'), rate: 1 },
            { stepMode: /** @type {const} */ ('instance'), rate: roll(3) }]]) } } : {},
        ...once(3) ? { layerPass: pass } : {}, ...once(3) ? { viewportPass: pass } : {},
        ...once(4) ? { earlyDepth: { compare: pick(['<', '>=', '==']), multisampled: once(2) } }
            : {},
        alphaCoverage: once(3), sampleCount: pick([1, 4]), dualSource: once(4),
        clipDistances: once(2), primitiveIndex: once(2),
    };
}

/** The programs of one seed: one a stage, translated both ways. @param {number} seed */
function made(seed){
    const thrown = diceOf(seed);
    /** @type {Record<string, Twin>} */
    const twins = {};
    for (const [name, kind] of STAGES)
    {
        const { parsed, used } = randomShader(thrown, kind);
        // A hull shader is translated a phase at a time, by its link.
        const asked = kind === SHADER_KIND.HULL ? {} : options(thrown);
        const twin = kind === SHADER_KIND.HULL ? { js: null, rust: null, parsed }
            : { js: reference.translateShader(parsed, asked),
                rust: rust.translateShader(parsed, asked), parsed };
        same(`seed ${seed}: ${name}`, twin.js, twin.rust);
        twins[name] = twin;
        used.forEach(opcode=>met.add(opcode));
    }
    return { dice: thrown, twins };
}
/** Every opcode met. @type {Set<number>} */
const met = new Set();
const seeds = Array.from({ length: ROUNDS }, (_, seed)=>made(seed + 1));

test('every opcode is in a program the two translate alike', ()=>{
    const missing = Object.entries(OPCODE).filter(([, opcode])=>!met.has(opcode))
        .map(([name])=>name);
    assert.deepEqual(missing, [], 'opcodes no random program has');
});

test('most of the programs are translated: what is compared is modules, not refusals', ()=>{
    const whole = seeds.flatMap(({ twins })=>Object.values(twins)).filter(({ js })=>
        js?.unsupported.length === 0).length;
    assert.ok(whole > ROUNDS * 2.4, `${whole} of ${ROUNDS * 5} shaders translated whole`);
});

test('a vertex and a pixel shader are linked alike, whatever the draw asks of the pair', ()=>{
    seeds.forEach(({ dice: thrown, twins: { VERTEX: vs, PIXEL: ps } }, seed)=>{
        for (const asked of [{}, linking(thrown, vs), linking(thrown, vs)])
        {
            same(`pair ${seed + 1}`, reference.linkProgram(vs.js, ps.js, asked),
                rust.linkProgram(vs.rust, ps.rust, asked));
        }
        const none = reference.NO_PIXEL_SHADER;
        const asked = linking(thrown, vs);
        same(`depth alone ${seed + 1}`, reference.linkProgram(vs.js, none, asked),
            rust.linkProgram(vs.rust, none, asked));
    });
});

test('each stage run as compute is alike, and what it alone binds', ()=>{
    seeds.forEach(({ twins }, seed)=>{
        for (const { js, rust: core } of Object.values(twins).filter(twin=>twin.js))
        {
            same(`compute ${seed + 1}`, reference.linkCompute(js), rust.linkCompute(core));
            same(`entries ${seed + 1}`, reference.ownEntries(js, 2), rust.ownEntries(core, 2));
        }
    });
});

test('a geometry shader is alike as a stage, over vertices and drawn', ()=>{
    seeds.forEach(({ dice: thrown, twins: { VERTEX: vs, GEOMETRY: gs, PIXEL: ps } }, seed)=>{
        const stage = reference.geometryStage(gs.parsed, gs.js);
        same(`facts ${seed + 1}`, stage, rust.geometryStage(gs.parsed, gs.rust));
        const passed = /** @type {const} */ ([reference.passThroughGeometry(vs.js, 1 + seed % 3),
            rust.passThroughGeometry(vs.rust, 1 + seed % 3)]);
        same(`handed on ${seed + 1}`, ...passed);
        const asked = linking(thrown, vs);
        for (const limits of [{}, { limited: true }, { limited: true, instanced: true }])
        {
            same(`geometry ${seed + 1}`, reference.linkGeometry(gs.js, stage, limits),
                rust.linkGeometry(gs.rust, stage, limits));
            same(`its vertices handed on ${seed + 1}`, reference.linkGeometry(passed[0].shader,
                passed[0].stage, limits), rust.linkGeometry(passed[1].shader, passed[1].stage,
                limits));
        }
        for (const stream of stage.streams)
        {
            same(`drawn ${seed + 1}`, reference.linkGeometryDraw(gs.js, stage, stream, ps.js,
                asked), rust.linkGeometryDraw(gs.rust, stage, stream, ps.rust, asked));
        }
        const streams = [0, 1].slice(0, thrown.roll(3)).map(k=>({
            stepMode: thrown.pick(['vertex', 'instance']),
            attributes: vs.parsed.inputs.filter((_, at)=>at % 2 === k).map(({ register })=>({
                shaderLocation: register, offset: thrown.roll(9), format: thrown.pick(FETCHED) })),
        }));
        same(`vertices ${seed + 1}`, reference.linkVertexPatches(vs.js, gs.parsed.inputs,
            stage.inputRegisters, streams), rust.linkVertexPatches(vs.rust, gs.parsed.inputs,
            stage.inputRegisters, streams));
    });
});

test('a hull shader is alike, and a domain shader over what it made', ()=>{
    seeds.forEach(({ dice: thrown, twins }, seed)=>{
        const { VERTEX: vs, HULL: hull, DOMAIN: ds, PIXEL: ps, GEOMETRY: gs } = twins;
        const linked = reference.linkHull(hull.parsed);
        same(`hull ${seed + 1}`, linked, rust.linkHull(hull.parsed));
        const asked = { ...linking(thrown, vs), vertexPull: undefined };
        same(`domain ${seed + 1}`, reference.linkDomain(ds.js, ds.parsed, ps.js, hull.parsed,
            linked.stage, asked), rust.linkDomain(ds.rust, ds.parsed, ps.rust, hull.parsed,
            linked.stage, asked));
        same(`positions ${seed + 1}`, reference.linkDomainPositions(ds.js, ds.parsed, hull.parsed,
            linked.stage, gs.parsed.inputs, 9), rust.linkDomainPositions(ds.rust, ds.parsed,
            hull.parsed, linked.stage, gs.parsed.inputs, 9));
    });
});

test('what one long shader took is not kept', ()=>{
    /** @type {any[]} */
    const instances = [];
    const { Instance } = WebAssembly;
    WebAssembly.Instance = /** @type {any} */ (function(/** @type {any[]} */ ...how){
        const one = new Instance(.../** @type {[WebAssembly.Module]} */ (how));
        instances.push(one.exports);
        return one;
    });
    try
    {
        const shaders = freshShaders();
        const long = /** @type {Asked[0]} */ (parseDxbc(assemble({ kind: SHADER_KIND.COMPUTE,
            instructions: [dclTemps(8), ...Array.from({ length: 4000 }, (_, at)=>
                mad(r(at % 8), r((at + 1) % 8), r((at + 2) % 8), r((at + 3) % 8))), ret()] })));
        same('long', reference.linkCompute(reference.translateShader(long)),
            shaders.linkCompute(shaders.translateShader(long)));
        assert.ok(instances[0].memory.buffer.byteLength > 4 << 20, 'it took more than is kept');
        assert.ok(instances.at(-1).memory.buffer.byteLength < 2 << 20, 'and the next begins anew');
    }
    finally
    {
        WebAssembly.Instance = Instance;
    }
});

test('a constant that is infinity or no number is no float of its own to WGSL', ()=>{
    // `abs(x) < 1.#INF` is how a shader asks whether a number is finite; WGSL refuses a module
    // whose constant is none, and a value held by a name is no constant.
    for (const [odd, held] of /** @type {const} */ ([[Infinity, true], [-Infinity, true],
        [NaN, true], [1, false]]))
    {
        const bytes = assemble({ kind: SHADER_KIND.PIXEL, inputs: [], outputs: [{ name: 'SV_TARGET',
            systemValue: 64, register: 0 }], instructions: [dclTemps(1),
            lt(r(0), r(0), l(odd, 1, 1, 1)), mov(o(0), r(0)), ret()] });
        const { body } = rust.translateShader(/** @type {Asked[0]} */ (parseDxbc(bytes)));
        assert.equal(/bitcast<vec4<f32>>\(vec4<u32>\(/.test(body), !held, body);
        assert.equal(/let held\d+ = vec4<u32>\(/.test(body), held, body);
    }
});

test('a program cut short is refused, and the next one is translated', ()=>{
    const bytes = solidPixelShader([0, 0.5, 1, 1]);
    const parsed = /** @type {Asked[0]} */ (parseDxbc(bytes));
    const cut = bytes.slice();
    // The stream's length, three dwords less: it ends among the constants of its last move.
    const at = new TextDecoder('latin1').decode(bytes).indexOf('SHDR') + 12;
    const view = new DataView(cut.buffer);
    view.setUint32(at, view.getUint32(at, true) - 3, true);
    assert.throws(()=>rust.translateShader({ ...parsed, bytes: cut }), /damaged/);
    assert.throws(()=>rust.translateShader({ ...parsed, bytes: bytes.slice(0, 40) }), /damaged/);
    same('after it', reference.translateShader(parsed), rust.translateShader(parsed));
});
