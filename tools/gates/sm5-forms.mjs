/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A shader of each form Direct3D 11.3's specification allows a command of textures or memory (a
 * texture's kind, what its texels are, an offset, a view's kind, the stage), and a pair of stages
 * for each system value one of them reads or writes: none may be refused by the core in Rust, and
 * the browser must take each (`sm5-gate.mjs`).
 */

import * as asm from '../../modules/core/src/layers/graphics/d3d10/shader-fixtures.js';
import { COMPONENT_TYPE, parseDxbc, SHADER_KIND, SYSTEM_VALUE } from
    '../../modules/core/src/layers/graphics/d3d10/dxbc.js';
import { OPCODE, OPERAND, RESOURCE_DIMENSION, RETURN_TYPE } from
    '../../modules/core/src/layers/graphics/d3d10/sm4.js';
import { rustShaders } from
    '../../modules/core/src/layers/graphics/d3d10-core/rust-shaders.fixture.js';

const { assemble, g, l, lu, mov, o, r, ret, s, t, u, v } = asm;
const { PIXEL, COMPUTE, VERTEX } = SHADER_KIND;
/** @typedef {{ name: string, refused: string[], code?: string, entries?: any[], vertex?: string,
 *     groups?: any[][] }} Form */
/** @param {number} opcode @param {any[]} operands @param {any} [more] */
const op = (opcode, operands, more = {})=>({ opcode, operands, ...more });
const TARGET = { name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 };
const POSITION = { name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION };

/** @param {any} shader @param {any} [options] */
const translated = (shader, options = {})=>rustShaders.translateShader(
    /** @type {any} */ (parseDxbc(assemble({ major: 5, ...shader }))), options);

/** A vertex shader that writes those, each out of one it is given.
 * @param {any[]} written @param {any[]} [read]  system values it reads */
function vertexOf(written, read = []){
    return translated({ kind: VERTEX,
        inputs: [{ name: 'POSITION', register: 0 }, ...read.map((systemValue, at)=>({
            name: `SV_${systemValue}`, systemValue, register: at + 1, mask: 1,
            componentType: COMPONENT_TYPE.UINT }))],
        outputs: written.map((one, register)=>({ register, ...one })),
        instructions: [asm.dclInput(v(0)),
            ...read.map((value, at)=>op(OPCODE.DCL_INPUT_SGV, [v(at + 1, 'x')],
                { extra: [value] })),
            ...written.map((one, at)=>(one.systemValue
                ? asm.dclOutputSiv(o(at), one.systemValue) : asm.dclOutput(o(at)))),
            ...written.map((_, at)=>mov(o(at), v(read.length ? 1 : 0))), ret()] });
}
const PLAIN_VERTEX = vertexOf([{ name: 'TEXCOORD' }, POSITION]);

/** @param {string} name @param {any} vertex @param {any} pixel @returns {Form} */
function pairOf(name, vertex, pixel){
    const refused = [...vertex.unsupported, ...pixel.unsupported];
    if (refused.length)
    {
        return { name, refused };
    }
    const linked = rustShaders.linkProgram(vertex, pixel, { clipDistances: true });
    return { name, refused: linked.unsupported, vertex: linked.vertex, code: linked.fragment,
        groups: linked.groups };
}

/** One command in a stage, what it gives in r1. @param {string} name @param {number} kind
 * @param {any[]} declared @param {any} command @param {any} [options] @returns {Form} */
function formOf(name, kind, declared, command, options){
    if (kind === PIXEL)
    {
        return pairOf(`ps ${name}`, PLAIN_VERTEX, translated({ kind, outputs: [TARGET],
            inputs: [{ name: 'TEXCOORD', register: 0 }],
            instructions: [...declared, asm.dclTemps(6), asm.dclInputPs(v(0)),
                asm.dclOutput(o(0)), command, mov(o(0), r(1)), ret()] }, options));
    }
    const shader = translated({ kind, instructions: [...declared, asm.dclUavRaw(1), asm.dclTemps(6),
        asm.dclThreadGroup(4, 1, 1), command, asm.storeRaw(u(1), lu(0), r(1)), ret()] }, options);
    const linked = shader.unsupported.length ? null : rustShaders.linkCompute(shader);
    return { name: `cs ${name}`, refused: shader.unsupported, code: linked?.code,
        entries: linked?.entries };
}

const { BUFFER, TEXTURE1D, TEXTURE2D, TEXTURE3D, TEXTURE1DARRAY, TEXTURE2DARRAY } =
    RESOURCE_DIMENSION;
const TEXTURES = Object.entries(RESOURCE_DIMENSION).filter(([name])=>/^TEXTURE/.test(name));
/** @type {ReadonlySet<number>} */
const FLOATS = new Set([RETURN_TYPE.FLOAT, RETURN_TYPE.UNORM, RETURN_TYPE.SNORM]);
/** @type {ReadonlySet<number>} */
const INTEGERS = new Set([RETURN_TYPE.UINT, RETURN_TYPE.SINT]);
const RETURNS = Object.entries(RETURN_TYPE).filter(([, type])=>FLOATS.has(type)
    || INTEGERS.has(type));

/** The commands that read a texture of a kind and type: with what, in which stages, by a comparing
 * sampler or not. @param {string} kind @param {number} type
 * @returns {[string, any[], any?][]} */
function readsOf(kind, type){
    const float = FLOATS.has(type), [texture, sampler] = [t(0), s(0)];
    const [into, at, x, more] = [r(1), r(2), r(3, 'x'), r(4)];
    const sizes = [0, 1, 2].map(control=>/** @type {[string, any[], any]} */ (
        ['RESINFO', [into, r(2, 'x'), texture], { control }]));
    if (/MS/.test(kind))
    {
        return [...sizes, ['LD_MS', [into, at, texture, x]],
            ['LD_MS', [into, at, texture, x], { offset: [1, -2, 0] }],
            ['SAMPLE_INFO', [into, texture]], ['SAMPLE_INFO', [into, texture], { control: 1 }],
            ['SAMPLE_POS', [into, texture, x]]];
    }
    const cube = /CUBE/.test(kind), volume = /3D/.test(kind), square = /2D|CUBE/.test(kind);
    /** @type {[boolean, string, any[]][]} */
    const all = [[!cube, 'LD', [into, at, texture]],
        [float, 'SAMPLE', [into, at, texture, sampler]],
        [float, 'SAMPLE_B', [into, at, texture, sampler, x]],
        [float, 'SAMPLE_L', [into, at, texture, sampler, x]],
        [float, 'SAMPLE_D', [into, at, texture, sampler, r(3), more]],
        [float && !volume, 'SAMPLE_C', [into, at, texture, sampler, x]],
        [float && !volume, 'SAMPLE_C_LZ', [into, at, texture, sampler, x]],
        [square, 'GATHER4', [into, at, texture, sampler]],
        [square && float, 'GATHER4_C', [into, at, texture, sampler, x]]];
    const own = all.filter(([has])=>has);
    return [...sizes,
        ...(cube ? [{}] : [{}, { offset: [1, -2, 0] }]).flatMap(moved=>own.map(
            ([, name, operands])=>
            /** @type {[string, any[], any]} */ ([name, operands, moved]))),
        ['LOD', [into, at, texture, sampler]],
        .../** @type {[string, any[]][]} */ (square && !cube
            ? [['GATHER4_PO', [into, at, r(3), texture, sampler]],
                ...float ? [['GATHER4_PO_C', [into, at, r(3), texture, sampler, more]]] : []]
            : [])];
}

/** What only a stage with slopes has. */
const SLOPED = new Set(['SAMPLE', 'SAMPLE_B', 'SAMPLE_C', 'LOD']);

function textures(){
    return TEXTURES.flatMap(([kind, dimension])=>RETURNS.flatMap(([type, returned])=>
        readsOf(kind, returned).flatMap(([name, operands, more = {}])=>{
            const compares = /_C(_LZ)?$/.test(name) ? 1 : 0;
            return (SLOPED.has(name) ? [PIXEL] : [PIXEL, COMPUTE]).map(stage=>formOf(
                `${name} ${JSON.stringify(more)} ${kind} ${type}`, stage,
                [asm.dclResource(0, dimension, returned), asm.dclSampler(0, compares)],
                op(OPCODE[/** @type {keyof typeof OPCODE} */ (name)], operands, more),
                { multisampled: /MS/.test(kind) ? [0] : [] }));
        })));
}

const ATOMICS = Object.entries(OPCODE).filter(([name])=>/ATOMIC_(?!ALLOC|CONSUME)/.test(name));
/** What a typed view stores as, by the type its shader declares. @type {Record<string, string>} */
const STORED = { UINT: 'r32uint', SINT: 'r32sint', FLOAT: 'r32float', UNORM: 'rgba8unorm',
    SNORM: 'rgba8snorm' };

/** The commands over one memory. @param {any} memory @param {'raw' | 'structured' | 'typed'} kind
 * @param {number} [type] @param {boolean} [texture] @returns {[string, any][]} */
function usesOf(memory, kind, type, texture = false){
    const [into, at, value] = [r(1), r(2), r(3)];
    const atomic = type === undefined || INTEGERS.has(type);
    return /** @type {[string, any][]} */ ([
        ...(atomic ? ATOMICS : []).map(([name, opcode])=>/** @type {[string, any]} */ ([name,
            op(opcode, [...name.startsWith('IMM') ? [into] : [], memory, at,
                ...name.includes('CMP') ? [r(3, 'x')] : [], r(4, 'x')])])),
        .../** @type {[string, any][]} */ (kind === 'raw'
            ? [['STORE_RAW', asm.storeRaw(memory, r(2, 'x'), value)],
                ['LD_RAW', asm.ldRaw(into, r(2, 'x'), memory)]]
            : kind === 'structured'
                ? [['STORE_STRUCTURED', asm.storeStructured(memory, r(2, 'x'), r(2, 'y'), value)],
                    ['LD_STRUCTURED', asm.ldStructured(into, r(2, 'x'), r(2, 'y'), memory)]]
                : [['STORE_UAV_TYPED', asm.storeUavTyped(memory, at, value)],
                    // One channel of 32 bits is what every card loads.
                    ...type === RETURN_TYPE.UNORM || type === RETURN_TYPE.SNORM ? []
                        : [['LD_UAV_TYPED', asm.ldUavTyped(into, at, memory)]]]),
        ...memory.type === OPERAND.UNORDERED_ACCESS_VIEW ? [(texture
            ? ['RESINFO', op(OPCODE.RESINFO, [into, lu(0), memory])]
            : ['BUFINFO', asm.bufinfo(into, memory)])] : [],
    ]);
}

function memories(){
    /** @type {[string, any, any, 'raw' | 'structured' | 'typed', number?, boolean?][]} */
    const all = [['a raw view', asm.dclUavRaw(0), u(0), 'raw'],
        ['a structured view', asm.dclUavStructured(0, 32), u(0), 'structured'],
        ['raw shared memory', asm.dclTgsmRaw(0, 256), g(0), 'raw'],
        ['structured shared memory', op(OPCODE.DCL_TGSM_STRUCTURED, [g(0)], { extra: [32, 8] }),
            g(0), 'structured']];
    for (const dimension of [BUFFER, TEXTURE1D, TEXTURE2D, TEXTURE3D, TEXTURE1DARRAY,
        TEXTURE2DARRAY])
    {
        for (const [type, returned] of RETURNS)
        {
            all.push([`a typed view of dimension ${dimension}, ${type}`,
                asm.dclUavTyped(0, dimension, returned), u(0), 'typed', returned,
                dimension !== BUFFER]);
        }
    }
    return all.flatMap(([said, declared, memory, kind, type, texture])=>
        usesOf(memory, kind, type, texture).flatMap(([name, command])=>
            (memory.type === OPERAND.THREAD_GROUP_SHARED_MEMORY ? [COMPUTE] : [PIXEL, COMPUTE])
                .map(stage=>formOf(`${name} on ${said}`, stage, [declared], command, {
                    uavFormats: { 0: STORED[said.split(', ')[1]] ?? 'r32uint' } }))));
}

/** A pixel shader that gives what its first input is. @param {any[]} read */
const pixelOf = read=>translated({ kind: PIXEL, outputs: [TARGET],
    inputs: read.map((one, register)=>({ register, ...one })),
    instructions: [...read.map((one, at)=>(one.systemValue
        ? asm.dclInputPsSgv(v(at), one.systemValue) : asm.dclInputPs(v(at)))), asm.dclOutput(o(0)),
    mov(o(0), read.length ? v(0) : l(1, 1, 1, 1)), ret()] });

/** The system values each stage reads and writes. */
function systemValues(){
    const { CLIP_DISTANCE, CULL_DISTANCE, RENDER_TARGET_ARRAY_INDEX, VIEWPORT_ARRAY_INDEX,
        VERTEX_ID, INSTANCE_ID, IS_FRONT_FACE, SAMPLE_INDEX } = SYSTEM_VALUE;
    /** @type {ReadonlySet<number>} */
    const FLOAT = new Set([CLIP_DISTANCE, CULL_DISTANCE]);
    const one = (/** @type {number} */ systemValue)=>({ name: `SV_${systemValue}`, systemValue,
        componentType: FLOAT.has(systemValue) ? COMPONENT_TYPE.FLOAT : COMPONENT_TYPE.UINT });
    const given = [CLIP_DISTANCE, CULL_DISTANCE, RENDER_TARGET_ARRAY_INDEX, VIEWPORT_ARRAY_INDEX,
        VERTEX_ID, INSTANCE_ID];
    const ends = /** @type {[string, number][]} */ ([['depth', OPERAND.OUTPUT_DEPTH],
        ['greater depth', OPERAND.OUTPUT_DEPTH_GREATER_EQUAL],
        ['less depth', OPERAND.OUTPUT_DEPTH_LESS_EQUAL],
        ['coverage', OPERAND.OUTPUT_COVERAGE_MASK]]);
    return [
        ...[VERTEX_ID, INSTANCE_ID].map(value=>pairOf(`a vertex shader reads ${value}`,
            vertexOf([POSITION], [value]), pixelOf([]))),
        ...given.flatMap(value=>[pairOf(`a vertex shader writes ${value}`,
            vertexOf([POSITION, one(value)]), pixelOf([])),
        pairOf(`a pixel shader reads the ${value} written`, vertexOf([POSITION, one(value)]),
            pixelOf([one(value)])),
        pairOf(`a pixel shader reads a ${value} not written`, vertexOf([POSITION]),
            pixelOf([one(value)]))]),
        ...[POSITION.systemValue, IS_FRONT_FACE, SAMPLE_INDEX].map(value=>pairOf(
            `a pixel shader reads ${value}`, vertexOf([POSITION]), pixelOf([one(value)]))),
        pairOf('a pixel shader reads what nothing writes', vertexOf([POSITION]),
            pixelOf([{ name: 'TEXCOORD' }])),
        ...ends.map(([said, type])=>{
            const end = { type, indices: [] };
            return pairOf(`a pixel shader writes its ${said}`, vertexOf([POSITION]), translated({
                kind: PIXEL, outputs: [TARGET], instructions: [op(OPCODE.DCL_OUTPUT, [end]),
                    asm.dclOutput(o(0)), mov(end, l(1, 1, 1, 1)), mov(o(0), l(1, 1, 1, 1)),
                    ret()] }));
        }),
    ];
}

/** @returns {Form[]} */
export const forms = ()=>[...textures(), ...memories(), ...systemValues()];
