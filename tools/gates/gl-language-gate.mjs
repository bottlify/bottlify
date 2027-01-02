/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GLSL drawn by the renderer in Rust held against the one in JavaScript, pixel by pixel, on a
 * real WebGPU device: seeded random programs, every shader of the tests' beside a plain one of
 * the other stage, and a program for each thing of the context's state a shader reads.
 *
 *     node tools/gates/gl-language-gate.mjs [--count 300] [--seed 1] [--corpus 1] [--headed]
 *         [--only NAME] [--text]   those whose name matches NAME, the text of the first that differ
 *
 * Both have the same text of a shader (`shader-language/gate.itest.js`): what this finds is in
 * what stands around it - attributes, uniforms, blocks, textures, varyings, state. A program
 * the Rust says it does not draw for what is bound (`BOUND`) is counted and fails no run. Exits 1
 * on any other difference.
 */

import { SPIRV_FIXTURES, spirvBytes } from
    '../../modules/core/src/layers/graphics/opengl/spirv-fixtures.js';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { onGatePage, sound } from './gate-page.mjs';
import {
    structuresDiffer,
} from '../../modules/core/src/layers/graphics/opengl-core/shader-language/gate.fixture.js';
import {
    randomProgram,
} from '../../modules/core/src/layers/graphics/opengl-core/shader-language/random.fixture.js';
import { isMain } from '../lib/common.mjs';
import { TAKEN } from
    '../../modules/core/src/layers/graphics/opengl/shaders-taken.fixture.js';

const CORPUS = new URL('../../modules/core/src/layers/graphics/opengl-core/shader-language/'
    + 'corpus.json.gz', import.meta.url);
/** A component of eight bits passes within this. */
const TOLERANCE = 2;
/** What hangs on the texture bound, not on the program. */
const BOUND = /a sampler reads a texture of other numbers than its own|its unit has no texture/;
const PLAIN_VERTEX = `#version 120
void main() {
    gl_Position = gl_Vertex;
    gl_FrontColor = gl_Color; gl_BackColor = gl_Color.bgra;
    gl_FrontSecondaryColor = gl_SecondaryColor;
    gl_TexCoord[0] = gl_MultiTexCoord0; gl_TexCoord[1] = gl_MultiTexCoord1;
    gl_FogFragCoord = gl_FogCoord;
}`;
const PLAIN_FRAGMENT = `#version 120
void main() {
    gl_FragColor = vec4(fract(gl_Color.rgb + gl_SecondaryColor.rgb + gl_TexCoord[0].stp
        + vec3(gl_FogFragCoord)), 1.0);
}`;

/** A thing of the state by an expression of it, in either stage. */
const STATE = [
    'gl_ModelViewMatrix * gl_Vertex',
    'gl_ProjectionMatrix * gl_Vertex',
    'gl_ModelViewProjectionMatrix * gl_Vertex',
    'ftransform()',
    'vec4(gl_NormalMatrix * gl_Normal, 1.0)',
    'gl_ModelViewMatrixInverse * gl_Vertex',
    'gl_ModelViewProjectionMatrixInverse * gl_Vertex',
    'gl_ProjectionMatrixTranspose * gl_Vertex',
    'gl_ModelViewMatrixInverseTranspose * gl_Vertex',
    'gl_TextureMatrix[0] * gl_MultiTexCoord0',
    'gl_TextureMatrixInverse[0] * gl_MultiTexCoord0',
    'vec4(gl_DepthRange.near, gl_DepthRange.far, gl_DepthRange.diff, gl_NormalScale)',
    'gl_ClipPlane[1]',
    'vec4(gl_Point.size, gl_Point.sizeMin, gl_Point.sizeMax / 64.0, gl_Point.fadeThresholdSize)',
    'gl_FrontMaterial.diffuse + gl_BackMaterial.emission',
    'vec4(gl_FrontMaterial.shininess / 64.0)',
    'gl_LightSource[0].ambient + gl_LightSource[0].specular',
    'gl_LightSource[0].position / 4.0',
    'gl_LightSource[0].halfVector',
    'vec4(gl_LightSource[0].spotDirection, gl_LightSource[0].spotCosCutoff)',
    'vec4(gl_LightSource[0].spotCutoff / 90.0, gl_LightSource[0].spotExponent,'
        + ' gl_LightSource[0].linearAttenuation, 1.0)',
    'gl_LightSource[2].halfVector',
    'gl_LightModel.ambient',
    'gl_FrontLightModelProduct.sceneColor',
    'gl_FrontLightProduct[0].diffuse + gl_BackLightProduct[0].ambient',
    'gl_TextureEnvColor[0]',
    'gl_EyePlaneS[0] + gl_ObjectPlaneT[0]',
    'vec4(gl_Fog.density, gl_Fog.start, gl_Fog.end, gl_Fog.scale) + gl_Fog.color',
];

const HALF = [0x3400, 0x3c00, 0x4100, 0xb800];
/** A 4x4 texture's bytes, of values over and under what 8 bits hold. */
const BYTES = {
    half: Array.from({ length: 64 }, (_, k)=>HALF[k * 7 % 4] + (k & 31))
        .flatMap(v=>[v & 255, v >> 8]),
    float: (/** @type {number} */ n)=>[...new Uint8Array(Float32Array.from({ length: 16 * n },
        (_, k)=>(k * 5 % 13 - 4) / 7 + 2 ** -12).buffer)],
    byte: Array.from({ length: 64 }, (_, k)=>k * 37 % 256),
    short: Array.from({ length: 128 }, (_, k)=>(k & 1 ? k * 29 : k * 83) % 256),
};
const [SAMPLER_2D, INT_2D, UNSIGNED_2D] = [0x8b5e, 0x8dca, 0x8dd2];
const [RGBA, RED, RGBA_INTEGER] = [0x1908, 0x1903, 0x8d99];

/**
 * A texture of each way a format is kept, read so that one kept in 8 bits would show. Those
 * `awaited` the renderer in Rust does not keep so yet: the gate is red once it does.
 *
 * @returns {Case[]}
 */
function formatCases(){
    const wide = 'fract(texel * 0.25 + 0.3)';
    return /** @type {[string, number[], number[], string, boolean?][]} */ ([
        ['RGBA8', [SAMPLER_2D, 0x8058, RGBA, 0x1401], BYTES.byte, 'texel'],
        ['SRGB8_ALPHA8', [SAMPLER_2D, 0x8c43, RGBA, 0x1401], BYTES.byte, 'texel'],
        // Of eight bits in both, and Rust says so.
        ['RGBA16', [SAMPLER_2D, 0x805b, RGBA, 0x1403], BYTES.short, 'texel', true],
        ['RGBA16F', [SAMPLER_2D, 0x881a, RGBA, 0x140b], BYTES.half, wide],
        ['RGBA32F', [SAMPLER_2D, 0x8814, RGBA, 0x1406], BYTES.float(4), wide],
        ['R32F', [SAMPLER_2D, 0x822e, RED, 0x1406], BYTES.float(1), wide],
        ['RGBA8UI', [UNSIGNED_2D, 0x8d7c, RGBA_INTEGER, 0x1401], BYTES.byte, 'texel / 255.0'],
        ['RGBA8I', [INT_2D, 0x8d8e, RGBA_INTEGER, 0x1400], BYTES.byte,
            'texel / 255.0 + 0.5'],
    ]).map(([name, [sampler, internal, format, type], bytes, value, awaited])=>({
        name: `a texture of ${name}`, seed: 5, vertex: PLAIN_VERTEX, awaited,
        texture: { sampler, internal, format, type, bytes },
        fragment: `#version 130
            uniform ${sampler === SAMPLER_2D ? '' : sampler === INT_2D ? 'i' : 'u'}sampler2D own;
            void main() { vec4 texel = vec4(texture(own, gl_TexCoord[0].xy));
            gl_FragColor = ${value}; }`,
    }));
}

/**
 * Whole numbers written into a target of them, and read back as they are.
 *
 * @returns {Case[]}
 */
function targetCases(){
    return /** @type {[string, number, number, string, string?][]} */ ([
        ['RGBA8UI', 0x8d7c, 0x1401, 'uvec4(gl_FragCoord.xy * 9.0, 200.0, 7.0)'],
        ['RGBA8I', 0x8d8e, 0x1400, 'ivec4(gl_FragCoord.xy * 7.0 - 50.0, -128.0, 127.0)'],
        ['RGBA32UI', 0x8d70, 0x1405, 'uvec4(gl_FragCoord.xy * 90000.0, 4.0e9, 1.0)'],
        ['RGBA16I', 0x8d88, 0x1404, 'ivec4(gl_FragCoord.xy * 900.0 - 7000.0, 5.0, -1.0)'],
        ['RGBA32UI of three numbers', 0x8d70, 0x1405, 'uvec3(gl_FragCoord.xy, 3.0)', 'uvec3'],
        ['RGBA32I of one', 0x8d82, 0x1404, 'int(gl_FragCoord.x) - 8', 'int'],
    ]).map(([name, internal, type, value, given = /^u/.test(value) ? 'uvec4' : 'ivec4'])=>({
        name: `a target of ${name}`, seed: 5, vertex: PLAIN_VERTEX,
        target: { internal, type, signed: !/^u/.test(value) },
        fragment: `#version 130
            out ${given} made; void main() { made = ${value}; }`,
    }));
}

/**
 * A multisample texture, drawn into and then read a sample at a time.
 *
 * @returns {Case[]}
 */
function sampleCases(){
    return /** @type {[string, number, number, number, string, boolean?][]} */ ([
        ['RGBA8', 0x9108, 0x8058, 0, 'texelFetch(own, at, 2)'],
        ['RGBA16F', 0x9108, 0x881a, 0, 'texelFetch(own, at, 0)'],
        ['an array of RGBA8', 0x910b, 0x8058, 2, 'texelFetch(own, ivec3(at, at.x & 1), 1)'],
        ['its size', 0x9108, 0x8058, 0, 'vec4(vec2(textureSize(own)) / 8.0, 0.25, 1.0)'],
        ['a depth', 0x9108, 0x81a6, 0, 'vec4(texelFetch(own, at, 3).r)', true],
    ]).map(([name, sampler, internal, layers, value, depth = false])=>({
        name: `samples of ${name}`, seed: 5, vertex: PLAIN_VERTEX,
        samples: { sampler, internal, layers, depth },
        fragment: `#version 150 compatibility
            uniform sampler2DMS${layers ? 'Array' : ''} own; void main() {
            ivec2 at = ivec2(gl_FragCoord.xy) & 3; gl_FragColor = ${value}; }`,
    }));
}

/**
 * A buffer's texels read by their number, past a row of the texture they are kept in too.
 *
 * @returns {Case[]}
 */
function storeCases(){
    const bytes = (/** @type {number} */ count)=>Array.from({ length: count }, (_, k)=>k * 37 & 255);
    const floats = [...new Uint8Array(Float32Array.from({ length: 96 }, (_, k)=>k / 50 - 0.5)
        .buffer)];
    return /** @type {[string, string, number, number[], string, number?][]} */ ([
        ['RGBA8', '', 0x8058, bytes(1024), 'texelFetch(own, at)'],
        ['R32F from a place past its start', '', 0x822e, floats, 'texelFetch(own, at)', 64],
        ['RGB32F', '', 0x8815, floats, 'texelFetch(own, at & 15)'],
        ['R16', '', 0x822a, bytes(512), 'texelFetch(own, at)'],
        ['RG16I', 'i', 0x8239, bytes(1024), 'vec4(texelFetch(own, at)) / 65536.0 + 0.5'],
        ['RGB32UI', 'u', 0x8d71, bytes(384), 'vec4(texelFetch(own, at & 15) >> 24u) / 255.0'],
        ['RGBA8 of more than a row', '', 0x8058, bytes(40000), 'texelFetch(own, at + 8100)'],
        ['its size', '', 0x8230, bytes(1024), 'vec4(float(textureSize(own)) / 256.0)'],
    ]).map(([name, kind, internal, given, value, offset = 0])=>({
        name: `a buffer of ${name}`, seed: 5, vertex: PLAIN_VERTEX,
        store: { sampler: { '': 0x8dc2, i: 0x8dd0, u: 0x8dd8 }[kind] ?? 0, internal, bytes: given,
            offset },
        fragment: `#version 140
            #extension GL_ARB_compatibility : enable
            uniform ${kind}samplerBuffer own; void main() {
            int at = int(gl_FragCoord.x) + int(gl_FragCoord.y) * 11; gl_FragColor = ${value}; }`,
    }));
}

/** Uniform blocks past what one binding holds: the first where the window is, the last of it
 * read. Held to what they say: the JavaScript binds them all as one. @returns {Case[]} */
function blockCases(){
    const row = 'int(gl_FragCoord.x) + int(gl_FragCoord.y) * 16';
    const shown = (/** @type {number} */ at)=>[0, 1, 2, 3].map(k=>((at * 4 + k) * 7 & 255));
    return [3, 4, 7].map(count=>({ name: `${count} uniform blocks of 16 KB`, seed: 5, blocks: count,
        vertex: `#version 140\n#extension GL_ARB_compatibility : enable
            layout(std140) uniform Own0 { uvec4 v[1024]; } own0; flat out uvec4 first;
            void main() { gl_Position = gl_Vertex; first = own0.v[1023]; }`,
        expected: Array.from({ length: 256 }, (_, k)=>shown(k + 768)
            .map((v, n)=>(n ? v : (v + count - 1) & 255))).flat(),
        fragment: `#version 140\n#extension GL_ARB_compatibility : enable
            flat in uvec4 first; ${Array.from({ length: count }, (_, k)=>
            `layout(std140) uniform Own${k} { uvec4 v[1024]; } own${k};`).join('\n')}
            void main() { int at = 768 + ${row}; uvec4 v = own${count - 1}.v[at];
            if (first != own0.v[1023]) v = uvec4(0u);
            ${Array.from({ length: count }, (_, k)=>`if (own${k}.v[at].x
            != (own0.v[at].x + ${k}u) % 256u) v = uvec4(0u);`).join(' ')}
            gl_FragColor = vec4(v) / 255.0; }` }));
}

/** Programs of SPIR-V (GL_ARB_gl_spirv), by the modules of the tests. @returns {Case[]} */
function spirvCases(){
    const of = (/** @type {string} */ name, /** @type {Record<string, [string, string?]>} */ stages,
        /** @type {any} */ more = {})=>({ name: `SPIR-V: ${name}`, seed: 5,
        arrays: { what: 'mode', mode: 4, count: 9 }, ...more,
        binary: Object.fromEntries(Object.entries(stages).map(([stage, [fixture, entry]])=>
            [stage, { entry: entry ?? 'main', words: [...new Uint32Array(Uint8Array.from(
                spirvBytes(SPIRV_FIXTURES[fixture].binary)).buffer)] }])) });
    /** @type {Record<string, [string, string?]>} */
    const two = { vertex: ['twoEntries', 'vs'], fragment: ['twoEntries', 'fs'] };
    return [
        of('uniforms, a block and a texture', { vertex: ['vertex'], fragment: ['fragment'] }),
        of('specialized', { vertex: ['vertex'], fragment: ['fragment'] },
            { constants: [[3, 0x3f000000], [4, 1], [7, 2]] }),
        of('two entries of a module', two), of('their colour specialized', two,
            { constants: [[9, 0x3e800000]] }),
        ...['textures', 'texturesOptimized'].map(fragment=>of(fragment,
            { vertex: ['texturesVertex'], fragment: [fragment] })),
        of('a geometry shader between', { vertex: ['texturesVertex'], geometry: ['geometry'],
            fragment: ['twoEntries', 'fs'] }),
    ];
}

/** A 1D array's layers and levels. @returns {Case[]} */
function rowCases(){
    return /** @type {[string, number, string, boolean?, boolean?][]} */ ([
        ['RGBA8', 0x8058, 'texture(own, vec2(float(at.x) / 11.0, float(at.y & 3)))'],
        ['sRGB, texel by texel', 0x8c43, 'texelFetch(own, ivec2(at) & ivec2(7, 3), 0)'],
        ['its levels', 0x8058, 'textureLod(own, vec2(float(at.x) / 11.0, 1.0),'
            + ' float(at.y & 3))', true],
        ['levels made of it', 0x8058, 'textureLod(own, vec2(float(at.x) / 11.0,'
            + ' float(at.x & 3)), float(at.y & 3))', true, true],
        ['its size', 0x8058, 'vec4(vec2(textureSize(own, 0)) / 16.0, 0.0, 1.0)'],
    ]).map(([name, internal, value, mips = false, made = false])=>({
        name: `a 1D array of ${name}`, seed: 5, vertex: PLAIN_VERTEX,
        rows: { sampler: 0x8dc0, internal, mips, made },
        fragment: `#version 130
            uniform sampler1DArray own; void main() {
            ivec2 at = ivec2(gl_FragCoord.xy); gl_FragColor = ${value}; }`,
    })).concat([0x8058, 0x881a].map(internal=>({
        name: `a 2D array of 0x${internal.toString(16)}, levels made of it`, seed: 5,
        vertex: PLAIN_VERTEX,
        rows: { sampler: 0x8dc1, internal, mips: true, made: true, tall: 8 },
        fragment: `#version 130
            uniform sampler2DArray own; void main() { ivec2 at = ivec2(gl_FragCoord.xy);
            gl_FragColor = textureLod(own, vec3(vec2(at) / 11.0, float(at.x & 3)),
                float(at.y & 3)); }`,
    })));
}

/**
 * A comparison in a map of depths that is no flat one, or in none. One in an array of cubes has no
 * reference: the JavaScript's text of it is no WGSL, and spoils its frame.
 *
 * @returns {Case[]}
 */
function depthCases(){
    const way = 'vec3(at - 0.5, 0.4)';
    return /** @type {[string, number, number, number, string, string][]} */ ([
        ['a cube', 0x8dc5, 0x8513, 6, 'Cube', `vec4(${way}, at.x)`],
        ['a cube, its other faces', 0x8dc5, 0x8513, 6, 'Cube', `vec4(-${way}.zyx, at.y)`],
        ['a 2D array', 0x8dc4, 0x8c1a, 3, '2DArray', 'vec4(at, floor(at.x * 3.0), at.y)'],
    ]).flatMap(([name, sampler, target, layers, kind, asked])=>[true, false].map(there=>({
        name: `a comparison in ${name}${there ? '' : ' that is not there'}`, seed: 5,
        vertex: PLAIN_VERTEX, ...there && { depths: { sampler, target, layers } },
        fragment: `#version 400 compatibility
            uniform sampler${kind}Shadow own; void main() {
            vec2 at = gl_FragCoord.xy / 16.0;
            gl_FragColor = vec4(texture(own, ${asked}), at, 1.0); }`,
    }))).concat(['whole', 'whole, with stencils', 'by a part', 'by a list'].map(given=>({
        name: `a comparison in a 2D array given ${given}`, seed: 5, vertex: PLAIN_VERTEX,
        depths: { sampler: 0x8dc4, target: 0x8c1a, layers: 3, given },
        fragment: `#version 400 compatibility
            uniform sampler2DArrayShadow own; void main() {
            vec2 at = gl_FragCoord.xy / 16.0;
            gl_FragColor = vec4(texture(own, vec4(at, floor(at.x * 3.0), at.y)), at, 1.0); }`,
    })));
}

/**
 * What the 256 fragments of a whole window write to a buffer of as many words, shown by a draw
 * after theirs: a storage block is its first half, the counters begin with the other. Held to what
 * OpenGL says they are: the JavaScript stops answering in this page once a program has written one.
 *
 * @returns {Case[]}
 */
function writtenCases(){
    const at = 'int(gl_FragCoord.x) + 16 * int(gl_FragCoord.y)';
    const count = 'layout(binding = 0, offset = 8) uniform atomic_uint count;';
    const kept = (/** @type {string} */ members)=>
        `layout(std430, binding = 0) buffer Kept { ${members} };`;
    return /** @type {[string, string, string, (words: Uint32Array) => void][]} */ ([
        ['words each at its place', kept('uint word[];'),
            `if (${at} < 128) word[${at}] = uint(${at}) * 77u;`,
            words=>words.forEach((_, k)=>{ k < 128 && (words[k] = k * 77); })],
        ['a member after the others', kept('vec4 first; uint last[4];'),
            'first.y = 0.5; last[2] = 9u;',
            words=>{ [words[1], words[6]] = [0x3f000000, 9]; }],
        ['a sum of all', kept('uint word[];'), 'atomicAdd(word[3], 5u);',
            words=>{ words[3] += 5 * 256; }],
        ['the most of all', kept('int word[];'), `atomicMax(word[1], ${at} + 2000000000);`,
            words=>{ words[1] = Math.max(words[1] | 0, 2000000255); }],
        ['a length', kept('uvec2 pair[];'), 'pair[1].y = uint(pair.length());',
            words=>{ words[3] = 64; }],
        ['a count', count, 'atomicCounterIncrement(count);', words=>{ words[130] += 256; }],
        ['a count beside words', `${count} ${kept('uint word[];')}`,
            'word[9] = 4u; atomicCounterDecrement(count);',
            words=>{ [words[130], words[9]] = [words[130] - 256, 4]; }],
    ]).map(([name, declared, body, write])=>{
        const bytes = Uint8Array.from({ length: 1024 }, (_, k)=>k * 7 % 251);
        write(new Uint32Array(bytes.buffer));
        return { name: `written: ${name}`, seed: 5, vertex: PLAIN_VERTEX, written: true,
            expected: [...bytes],
            fragment: `#version 430 compatibility
            ${declared}
            void main() { ${body} gl_FragColor = vec4(0.5); }` };
    });
}

/**
 * What the fragments of a whole window store into an image and load of one, the image shown by a
 * draw after theirs. Held to what OpenGL says it is: the JavaScript samples such a texture in the
 * pass that writes it, which WebGPU refuses, and takes a pipeline of another format's for its.
 *
 * @returns {Case[]}
 */
function imageCases(){
    const at = 'ivec2 at = ivec2(gl_FragCoord.xy);';
    const colour = 'vec4(float(at.x) / 16.0, float(at.y) / 16.0, 0.25, 1.0)';
    const stored = (/** @type {string} */ value)=>`imageStore(own, at, ${value});`;
    const all = 'imageStore(own, ivec3(at, 2), vec4(0.75, float(at.x) / 16.0, 0.5, 1.0));';
    /** @typedef {(x: number, y: number) => number[]} Shown  a texel of the window, in bytes */
    /** @type {Shown} */
    const byPlace = (x, y)=>[x * 255 / 16, y * 255 / 16, 63.75, 255];
    /** @type {Shown} */
    const inAll = x=>[191.25, x * 255 / 16, 127.5, 255];
    const row = 'vec4(0.75, float(at.x) / 16.0, 0.5, 1.0)';
    /** @type {Shown} */
    const line = x=>[191.25, x * 255 / 16, 127.5, 255];
    /** What the texture was given. @type {Shown} */
    const given = (x, y)=>[0, 1, 2, 3].map(k=>((y * 16 + x) * 4 + k) * 7 % 120);
    const plain = 'rgba8) writeonly uniform image2D', internal = 0x8058;
    return /** @type {[string, string, string, any, Shown][]} */ ([
        ['written', plain, stored(colour), { internal }, byPlace],
        ['written, of glTexStorage2D', plain, stored(colour), { internal, kept: true }, byPlace],
        ['written in part', plain, `if (at.x > 7) ${stored(colour)}`, { internal },
            (x, y)=>(x > 7 ? byPlace : given)(x, y)],
        ['read', 'rgba8) readonly uniform image2D',
            'gl_FragColor = imageLoad(own, at.yx).bgra;', { internal, hidden: true }, (x, y)=>{
                const [r, g, b, a] = given(y, x);
                return [b, g, r, a];
            }],
        ['a level written', plain, stored(colour), { internal, level: 1 }, byPlace],
        ['halves', 'rgba16f) writeonly uniform image2D', stored(colour), { internal: 0x881a },
            byPlace],
        ['floats', 'rgba32f) writeonly uniform image2D', stored(colour), { internal: 0x8814 },
            byPlace],
        ['signed', 'rgba8_snorm) writeonly uniform image2D', stored(colour),
            { internal: 0x8f97 }, byPlace],
        ['one float read and written', 'r32f) uniform image2D',
            stored('imageLoad(own, at) + vec4(float(at.x) / 32.0)'), { internal: 0x822e },
            (x, y)=>[given(x, y)[0] + x * 255 / 32, 0, 0, 255]],
        ['whole numbers', 'rgba8ui) writeonly uniform uimage2D', stored('uvec4(at, 90, 127)'),
            { internal: 0x8d7c, numbers: 'u' },
            (x, y)=>[x, y, 90, 127].map(v=>v * 255 / 127)],
        ['signed numbers', 'rgba8i) writeonly uniform iimage2D', stored('ivec4(at * 7, 9, 99)'),
            { internal: 0x8d8e, numbers: 'i' },
            (x, y)=>[x * 7, y * 7, 9, 99].map(v=>v * 255 / 127)],
        ['a layer', plain, stored(colour), { internal, depth: 4, layer: 3 }, byPlace],
        ['every layer', 'rgba8) writeonly uniform image2DArray', all,
            { internal, depth: 4, layer: 2, layered: true }, inAll],
        ['a volume', 'rgba8) writeonly uniform image3D', all,
            { internal, depth: 4, solid: true, layer: 2, layered: true }, inAll],
        ['a line', 'rgba8) writeonly uniform image1D', `imageStore(own, at.x, ${row});`,
            { internal, line: true }, line],
        ['a level of a line', 'rgba8) writeonly uniform image1D', `imageStore(own, at.x, ${row});`,
            { internal, line: true, level: 1 }, line],
        ['a line, read', 'rgba8) readonly uniform image1D',
            'gl_FragColor = imageLoad(own, at.x).bgra + vec4(imageSize(own) / 64.0, 0, 0, 0);',
            { internal, line: true, hidden: true }, x=>{
                const [r, g, b, a] = given(x, 0);
                return [b + 63.75, g, r, a];
            }],
        ['every row', 'rgba8) writeonly uniform image1DArray',
            `imageStore(own, ivec2(at.x, 2), ${row});`,
            { internal, line: true, depth: 4, layer: 2, layered: true }, line],
        ['a row of several', 'rgba8) writeonly uniform image1D', `imageStore(own, at.x, ${row});`,
            { internal, line: true, depth: 4, layer: 3 }, line],
        ['its size', plain,
            'gl_FragColor = vec4(vec2(imageSize(own)) / 64.0, at.x / 16, 1.0);',
            { internal, hidden: true }, ()=>[63.75, 63.75, 0, 255]],
    ]).map(([name, declared, body, image, shown])=>({ name: `an image: ${name}`, seed: 5,
        vertex: PLAIN_VERTEX, image,
        expected: Array.from({ length: 256 }, (_, k)=>shown(k & 15, k >> 4)).flat(),
        fragment: `#version 430 compatibility
        layout(binding = 1, ${declared} own;
        void main() { ${at} gl_FragColor = vec4(0.5); ${body} }` }));
}

/**
 * The same written by a compute program's 256 invocations, each in a fragment's place, and what
 * only such a program does or reads besides.
 *
 * @returns {Case[]}
 */
function computeCases(){
    const head = '#version 430 compatibility\nlayout(local_size_x = 4, local_size_y = 4) in;\n';
    const at = 'vec2 place = vec2(gl_GlobalInvocationID.xy);';
    const same = [...writtenCases(), ...imageCases()].filter(one=>!one.image?.hidden)
        .map(one=>({ ...one, vertex: null, fragment: null, name: `computed, ${one.name}`,
            compute: head + `${one.fragment}`.replace(/#version.*\n/, '').replaceAll('gl_FragCoord', 'place')
                .replace('gl_FragColor = vec4(0.5);', '').replace('main() {', `main() { ${at}`) }));
    const given = Uint8Array.from({ length: 1024 }, (_, k)=>k * 7 % 251);
    const own = (/** @type {number} */ k)=>k * 7 % 120;
    const kept = 'layout(std430, binding = 0) buffer Kept { uint word[]; };';
    const k = 'uint k = gl_GlobalInvocationID.x + 16u * gl_GlobalInvocationID.y;';
    const bytesTo = (/** @type {number} */ end)=>(/** @type {Uint32Array} */ words)=>{
        const bytes = new Uint8Array(words.buffer);
        for (let n = 0; n < end; n++)
        {
            bytes[n] = own(n);
        }
    };
    return same.concat(/** @type {[string, string, string, (words: Uint32Array) => void][]} */ ([
        ['a texture read', 'layout(binding = 3) uniform sampler2D own;',
            'if (k < 128u) word[k] = packUnorm4x8(texelFetch(own, ivec2(k & 15u, k >> 4u), 0));',
            bytesTo(512)],
        ['a texture read between texels', 'layout(binding = 3) uniform sampler2D own;',
            'if (k < 16u) word[k] = packUnorm4x8(texture(own, vec2(float(k) + 0.5, 0.5) / 16.0));',
            bytesTo(64)],
        ['a block of uniforms', 'layout(std140, binding = 5) uniform Block { uvec4 of[32]; };',
            'if (k < 128u) word[k] = of[k >> 2u][k & 3u];',
            words=>words.copyWithin(0, 128)],
        ['what a group shares', 'shared uint total;',
            `if (gl_LocalInvocationIndex == 0u) total = 0u; barrier();
                atomicAdd(total, gl_LocalInvocationIndex); barrier();
                if (gl_LocalInvocationIndex == 3u)
                    word[gl_WorkGroupID.x + 4u * gl_WorkGroupID.y] = total + gl_NumWorkGroups.x;`,
            words=>words.fill(124, 0, 16)],
    ]).map(([name, declared, body, write])=>{
        const bytes = given.slice();
        write(new Uint32Array(bytes.buffer));
        return { name: `computed: ${name}`, seed: 5, vertex: null, fragment: null, written: true,
            image: { internal: 0x8058 },
            expected: [...bytes],
            compute: `${head}${kept}\n${declared}\nvoid main() { ${k} ${body} }` };
    }));
}

/** @typedef {{ name: string, seed: number, vertex: string | null, fragment: string | null,
 *     twoSide?: boolean, flat?: boolean, points?: boolean, clipped?: boolean, fog?: boolean,
 *     awaited?: boolean, texture?: { sampler: number, internal: number, format: number,
 *     type: number, bytes: number[] }, target?: { internal: number, type: number,
 *     signed: boolean }, samples?: { sampler: number, internal: number, layers: number,
 *     depth: boolean }, store?: { sampler: number, internal: number, bytes: number[],
 *     offset: number }, rows?: { sampler: number, internal: number, mips: boolean,
 *     made?: boolean, tall?: number },
 *     control?: string, evaluation?: string,
 *     patches?: { takes: number, culled?: boolean,
 *         outer?: number[], inner?: number[] },
 *     viewports?: { boxes?: boolean, ranges?: boolean }, layers?: 'array' | 'cube',
 *     blocks?: number, binary?: Record<string, { entry: string, words: number[] }>,
 *     constants?: [number, number][], direct?: string, primitives?: string | null,
 *     compute?: string, geometry?: string, byList?: boolean,
 *     written?: boolean, expected?: number[], listed?: boolean, alone?: boolean,
 *     arrays?: { what: string, divided?: number, restarts?: boolean, mode?: number,
 *         count?: number, last?: boolean },
 *     image?: import('./gl-language-draw.mjs').ImageCase,
 *     depths?: { sampler: number, target: number, layers: number } }} Case */

/** @returns {Case[]} */
function stateCases(){
    const shown = 'varying vec4 shown; void main() { gl_FragColor = fract(shown * 0.5); }';
    const passing = 'varying vec4 place;'
        + ' void main() { place = gl_Vertex; gl_Position = gl_Vertex; }';
    const attribute = /gl_(Vertex|Normal|MultiTexCoord)|ftransform/;
    const one = (/** @type {string} */ name, /** @type {string | null} */ vertex,
        /** @type {string | null} */ fragment, more = {})=>({ name, seed: 5, vertex, fragment,
        ...more });
    return [
        ...STATE.map(value=>one(`${value} in the vertex stage`, 'varying vec4 shown; void main() {'
            + ` gl_Position = gl_Vertex; shown = ${value}; }`, shown)),
        ...STATE.filter(value=>!attribute.test(value)).map(value=>one(
            `${value} in the fragment stage`, PLAIN_VERTEX,
            `void main() { gl_FragColor = fract((${value}) * 0.5); }`)),
        one('where a fragment is', passing, `varying vec4 place; void main() {
            gl_FragColor = vec4(gl_FragCoord.xy / 16.0, gl_FragCoord.z, 1.0); }`),
        one('which way it faces', passing, `varying vec4 place; void main() {
            gl_FragColor = gl_FrontFacing ? vec4(1.0, place.xy, 1.0)
                : vec4(0.0, place.yx, 1.0); }`),
        one('a depth of its own', passing, `varying vec4 place; void main() {
            gl_FragDepth = place.x > 0.0 ? 0.2 : 2.0; gl_FragColor = vec4(1.0); }`),
        one('derivatives', passing, `varying vec4 place; void main() {
            gl_FragColor = vec4(dFdx(place.x) * 4.0, dFdy(place.y) * 4.0, fwidth(place.x),
                1.0); }`),
        one('colours of two sides', PLAIN_VERTEX, 'void main() { gl_FragColor = gl_Color; }',
            { twoSide: true }),
        one('colours of two sides, flat', PLAIN_VERTEX, 'void main() { gl_FragColor = gl_Color; }',
            { twoSide: true, flat: true }),
        one('flat colours', PLAIN_VERTEX, 'void main() { gl_FragColor = gl_Color; }',
            { flat: true }),
        one('a point\'s size', `void main() { gl_Position = gl_Vertex; gl_FrontColor = gl_Color;
            gl_PointSize = 2.0 + 4.0 * gl_Color.r; }`, 'void main() { gl_FragColor = gl_Color; }',
        { points: true }),
        one('points alone', null, 'void main() { gl_FragColor = gl_Color; }', { points: true }),
        one('a plane by gl_ClipVertex', 'void main() { gl_Position = gl_Vertex; gl_FrontColor ='
            + ' gl_Color; gl_ClipVertex = gl_ModelViewMatrix * gl_Vertex; }',
        'void main() { gl_FragColor = gl_Color; }', { clipped: true }),
        one('a plane by gl_ClipDistance', `#version 130
            void main() { gl_Position = gl_Vertex; gl_FrontColor = gl_Color;
            gl_ClipDistance[1] = gl_Vertex.x; }`, 'void main() { gl_FragColor = gl_Color; }',
        { clipped: true }),
        one('a matrix and an attribute of the program\'s', `#version 130
            uniform mat4 mvp; in vec4 position; void main() { gl_Position = mvp * position; }`,
        'void main() { gl_FragColor = vec4(1.0, 0.5, 0.0, 1.0); }'),
        one('an attribute of the program\'s beside the position', `#version 130
            in vec4 position; in vec2 corner; out vec2 at; void main() { gl_Position = position;
            at = corner; }`, `#version 130
            in vec2 at; out vec4 colour; void main() { colour = vec4(at, 0.0, 1.0); }`),
        one('a uniform of each kind', PLAIN_VERTEX, `#version 130
            uniform vec4 tint; uniform float one[3]; uniform mat2 two; uniform mat3 three[2];
            uniform ivec2 whole; uniform uint more; uniform bvec3 truth; uniform bool yes;
            out vec4 colour; void main() { colour = fract(tint * 0.5 + vec4(one[2], two[1],
            three[1][2].y) * 0.25 + vec4(whole, more, yes) * 0.125 + vec4(truth, 0.0) * 0.5); }`),
        ...['texture(layers, vec3(at, 1.0))', 'texture(layers, vec3(at * 4.0, at.x * 3.0))',
            'textureLod(layers, vec3(at, 2.0), 1.0)', 'texelFetch(layers, ivec3(at * 4.0, 1), 0)',
            'texelFetch(solid, ivec3(at * 2.0, 1), 1)', 'textureLod(line, at.y, 1.0)',
            'textureLod(solid, vec3(at, at.y), 1.0)', 'textureLod(plane, at, 0.0)',
        ].map(value=>one(`${value} of 1.30`, PLAIN_VERTEX, `#version 130
            uniform sampler3D solid; uniform sampler2DArray layers; uniform sampler1D line;
            uniform sampler2D plane;
            void main() { vec2 at = gl_TexCoord[0].xy; gl_FragColor = ${value}; }`)),
        one('a texture in the vertex stage', `varying vec4 seen; uniform sampler2D early;
            void main() { gl_Position = gl_Vertex;
            seen = texture2DLod(early, gl_Vertex.xy, 0.0); }`,
        'varying vec4 seen; void main() { gl_FragColor = seen; }'),
        ...['texture2D(plane, at)', 'texture2D(plane, at, 0.5)',
            'texture2DProj(plane, vec3(at, 2.0))',
            'textureCube(cube, vec3(at, 0.5))',
            'texture2D(plane, at) + textureCube(cube, vec3(0.5, at))',
            'texture1D(line, at.x)', 'texture1D(line, at.x * 8.0)',
            'texture3D(solid, vec3(at, 0.3))', 'texture3D(solid, vec3(at * 4.0, at.x))',
            'texture2DRect(wide, at * vec2(5.0, 3.0))',
            'texture1DProj(line, vec2(at.y, 2.0))',
            'shadow2D(depth, vec3(at, 0.5))', 'shadow2D(depth, vec3(at, at.x))',
            'shadow2DProj(depth, vec4(at, 0.6, 2.0)) * texture2D(plane, at)',
        ].map(value=>one(value, PLAIN_VERTEX, `#extension GL_ARB_texture_rectangle : enable
            uniform sampler3D solid; uniform sampler2DRect wide;
            uniform sampler2D plane; uniform samplerCube cube;
            uniform sampler2DShadow depth; uniform sampler1D line;
            void main() { vec2 at = gl_TexCoord[0].xy; gl_FragColor = ${value}; }`)),
        one('the fixed vertices', null, `void main() { gl_FragColor = vec4(fract(gl_Color.rgb
            + gl_TexCoord[0].stp + gl_TexCoord[1].stp), 1.0); }`),
        one('the fixed fragments', PLAIN_VERTEX, null),
        one('the fixed fragments in fog', PLAIN_VERTEX, null, { fog: true }),
    ];
}

/** @param {number} count @param {number} first @returns {Case[]} */
const randomCases = (count, first)=>Array.from({ length: count }, (_, k)=>{
    const seed = first * 1000 + k;
    const { vertex, fragment } = randomProgram(seed);
    // Its last lines throw most of it off the screen and past one: what they add is kept small,
    // and every value seen.
    const last = /gl_Position = mvp \* position \+ (.*);\n/;
    const colour = /((?:colour|gl_FragColor) = )tint \* (.*);\n/;
    return { name: `random ${seed}`, seed,
        vertex: vertex.replace(last, (_line, value)=>`vec4 moved = ${value};\n`
            + '    gl_Position = mvp * position + vec4(moved.x > 0.0 ? 0.1 : 0.0, moved.y > 0.5 ?'
            + ' 0.1 : 0.0, 0.0, 0.0);\n'),
        fragment: fragment.replace(colour, (_line, into, value)=>`vec4 made = ${value};\n`
            + `    ${into}vec4(made.x > 0.3 ? 0.8 : 0.1, clamp(made.y, 0.0, 1.0), fract(made.z),`
            + ' 1.0) * 0.5 + clamp(tint, 0.0, 1.0) * 0.5;\n') };
}).filter(one=>!structuresDiffer([one.vertex, one.fragment]));

/** @returns {Case[]} */
function corpusCases(){
    /** @type {[string, string[]][]} */
    const all = JSON.parse(gunzipSync(readFileSync(CORPUS)).toString());
    return all.flatMap(([stage, sources], k)=>{
        const source = sources.join('');
        // By how many levels a texture has room for, which is each renderer's own.
        if (/textureQuery(LOD|Lod|Levels)/.test(source))
        {
            return [];
        }
        const name = `the tests' shader ${k}`;
        // What 1.30 deprecated is in the core profile to 4.10, and the JavaScript refuses it there.
        const alone = /#version (1[56]0|330|4[01]0)(?! comp)/.test(source)
            && /\b(attribute|varying|gl_Frag(Color|Data)|texture[123]D|textureCube)\b/.test(source);
        return stage === 'vertex'
            ? [{ name, seed: k, vertex: source, fragment: PLAIN_FRAGMENT, alone }]
            : stage === 'fragment' ? [{ name, seed: k, vertex: PLAIN_VERTEX,
                fragment: source, alone },
            { name: `${name} alone`, seed: k, vertex: null, fragment: source, alone }] : [];
    });
}

/**
 * What a display list keeps of a program's draws and the calls between them: Rust draws by a list
 * called when the arrays hold something else, the JavaScript at once. @returns {Case[]}
 */
function listCases(){
    const own = (/** @type {string} */ what, /** @type {string} */ value, more = {})=>({
        name: `a list of ${what}${Object.keys(more).map(one=>`, ${one}`).join('')}`, seed: 5,
        arrays: { what, ...more },
        vertex: `#version 330 compatibility
            layout(location = 0) in vec2 place; layout(location = 1) in vec4 tinted;
            layout(location = 6) in ivec2 whole; uniform uvec2 counted; flat out vec4 seen;
            void main() { gl_Position = vec4(place * (1.0 - float(gl_InstanceID) * 0.15)
                + vec2(whole) * 0.1, 0.0, 1.0); seen = ${value}; }`,
        fragment: `#version 330 compatibility
            flat in vec4 seen; void main() { gl_FragColor = seen; }` });
    const numbers = 'vec4(float(gl_VertexID & 7) / 7.0, float(gl_InstanceID) / 4.0,'
        + ' float(counted.x) / 4.0, 1.0)';
    return [own('range', 'tinted'), own('range', numbers), own('instances', numbers),
        own('instances', 'tinted', { divided: 1 }), own('instances', 'tinted', { divided: 2 }),
        own('based instances', 'tinted', { divided: 1 }), own('indices', 'tinted'),
        own('indices', numbers, { restarts: true }), own('moved indices', numbers),
        own('instances of indices', 'tinted', { divided: 1, restarts: true }),
        own('instances of indices', numbers, { restarts: true }),
        { name: 'a list of corners given between', seed: 5, listed: true,
            vertex: `attribute vec4 corner; varying vec4 seen;
                void main() { gl_Position = gl_Vertex; seen = corner; }`,
            fragment: 'varying vec4 seen; void main() { gl_FragColor = seen; }' }];
}

/**
 * Draws through a geometry shader: what it takes, what it makes and what it reads; and values flat
 * by the last vertex without one.
 *
 * @returns {Case[]}
 */
function geometryCases(){
    const head = '#version 400 compatibility\n';
    const fan = `for (int k = 0; k < gl_in.length(); k++) { vec4 at = gl_in[k].gl_Position;
        seen = tint[k]; gl_Position = at; EmitVertex();
        gl_Position = at + vec4(0.3, 0.05 * float(k + 1), 0.0, 0.0); EmitVertex();
        gl_Position = at + vec4(0.1, 0.35, 0.0, 0.0); EmitVertex(); EndPrimitive(); }`;
    const own = (/** @type {string} */ name, /** @type {any} */ arrays,
        { input = 'triangles', output = 'triangle_strip, max_vertices = 18', body = fan,
            declared = '', flat = '', runs = '', fragment = 'gl_FragColor = seen;' } = {})=>({
        name: `through geometry: ${name}`, seed: 5, arrays: { what: 'mode', ...arrays },
        vertex: `${head}layout(location = 0) in vec2 place; layout(location = 1) in vec4 tinted;
            out vec4 tint; void main() { gl_Position = vec4(place * 0.8 + vec2(
            float(gl_InstanceID) * 0.2, 0.0), 0.0, 1.0); tint = tinted; }`,
        geometry: `${head}layout(${input}${runs}) in; layout(${output}) out; in vec4 tint[];
            ${flat} out vec4 seen; ${declared} void main() { ${body} }`,
        fragment: `${head}${flat} in vec4 seen; ${declared.includes('uniform') ? declared : ''}
            void main() { ${fragment} }` });
    const whole = (/** @type {number} */ n)=>`for (int k = 0; k < ${n}; k++) { seen = tint[k];
        gl_Position = gl_in[k].gl_Position; EmitVertex(); }`;
    // Each vertex beside a primitive, as a triangle of its own in its place.
    const beside = `for (int k = 0; k < gl_in.length(); k++) { vec4 at = gl_in[k].gl_Position;
        seen = vec4(float(k) / 6.0, tint[k].gb, 1.0);
        gl_Position = at; EmitVertex(); gl_Position = at + vec4(0.25, 0.0, 0.0, 0.0);
        EmitVertex(); gl_Position = at + vec4(0.0, 0.25, 0.0, 0.0); EmitVertex();
        EndPrimitive(); }`;
    // The same with no geometry shader between: values flat by the last vertex, as GL has it.
    const plain = (/** @type {number} */ mode, /** @type {number} */ count)=>({
        name: `flat values of the last vertex of mode ${mode}`, seed: 5,
        arrays: { what: 'mode', mode, count, last: true },
        vertex: `${head}layout(location = 0) in vec2 place; layout(location = 1) in vec4 tinted;
            flat out vec4 seen; void main() { gl_Position = vec4(place, 0.0, 1.0);
            seen = tinted; }`,
        fragment: `${head}flat in vec4 seen; void main() { gl_FragColor = seen; }` });
    const lines = { input: 'lines' }, points = { input: 'points' };
    const newer = (/** @type {any} */ one)=>({ ...one, ...Object.fromEntries(['vertex',
        'geometry', 'fragment'].map(stage=>[stage, one[stage].replace('400', '430')])) });
    // Three of each triangle, each where `goes` says: there is a viewport for every sixteen.
    const sent = (/** @type {string} */ name, /** @type {string} */ goes, /** @type {any} */ more,
        fragment = 'gl_FragColor = seen;', arrays = {})=>newer({
        ...own(name, arrays, { output: 'triangle_strip, max_vertices = 9', fragment,
            body: `for (int n = 0; n < 3; n++) { for (int k = 0; k < 3; k++) {
                seen = tint[k].gbra; gl_Position = gl_in[k].gl_Position * vec4(1.4, 1.4, 1.0, 1.0)
                    + vec4(0.1 * float(n), 0.0, 0.3 * float(n), 0.0);
                ${goes} EmitVertex(); } EndPrimitive(); }` }), ...more });
    const view = 'gl_ViewportIndex = (n * 5 + gl_PrimitiveIDIn) & 15;';
    const layer = 'gl_Layer = (n + gl_PrimitiveIDIn) & 3;';
    // To the renderer's own fragments, as from a vertex shader with none after it.
    const alone = (/** @type {string} */ name, /** @type {string} */ body)=>({
        ...own(name, {}, { body: fan.replaceAll('seen = tint[k];', body) }), fragment: null,
        // The JavaScript draws none such: it is given the fragment shader that would do the same.
        direct: `${head}void main() { gl_FragColor = gl_Color; }` });
    return [
        alone('with no fragment shader', 'gl_FrontColor = tint[k].brga;'),
        alone('with no fragment shader, textured', `gl_FrontColor = vec4(tint[k].rgb, 1.0);
            gl_FrontSecondaryColor = vec4(0.5); gl_FogFragCoord = tint[k].x;
            for (int n = 0; n < 8; n++) { gl_TexCoord[n] = vec4(tint[k].gr, 0.0, 1.0); }`),
        sent('by viewports', view, { viewports: {} }),
        sent('by viewports, each with its scissor', view, { viewports: { boxes: true } }),
        sent('by viewports, each with its depth range', view, { viewports: { ranges: true } }),
        sent('by viewports, as they are at first', view, {}),
        sent('by viewports, told the fragments', view, { viewports: {} },
            'gl_FragColor = vec4(float(gl_ViewportIndex) / 15.0, seen.gb, 1.0);'),
        sent('by layers', layer, { layers: 'array' }), sent('by faces', layer, { layers: 'cube' }),
        sent('by layers of instances', layer, { layers: 'array' }, undefined,
            { what: 'instances of a mode', count: 6 }),
        sent('by layers and viewports', `${view} ${layer}`,
            { layers: 'array', viewports: { boxes: true } }),
        sent('by layers, told the fragments', layer, { layers: 'array' },
            'gl_FragColor = vec4(float(gl_Layer) / 3.0, seen.gb, 1.0);'),
        sent('by layers of a target of none', layer, {}),
        sent('into layers, none chosen', '', { layers: 'array' }),
        plain(4, 9), plain(5, 6), plain(6, 6), plain(1, 8), plain(3, 6),
        own('triangles', {}),
        ...['mode', 'a mode by indices', 'instances of a mode'].map(what=>({
            ...own(`a list of ${what}`, { what, mode: 5, count: 4 }), byList: true })),
        own('triangles as they are', {}, { output: 'triangle_strip, max_vertices = 3',
            body: whole(3) }),
        own('a strip', { mode: 5, count: 7 }), own('a fan', { mode: 6, count: 7 }),
        own('lines', { mode: 1, count: 8 }, lines), own('a line strip', { mode: 3 }, lines),
        own('a line loop', { mode: 2, count: 5 }, lines), own('points', { mode: 0 }, points),
        own('lines with adjacency', { mode: 10, count: 9 },
            { input: 'lines_adjacency', body: beside }),
        own('a line strip with adjacency', { mode: 11, count: 7 },
            { input: 'lines_adjacency', body: beside }),
        own('triangles with adjacency', { mode: 12, count: 13 },
            { input: 'triangles_adjacency', body: beside }),
        ...[6, 8, 10, 13].map(count=>own(`a strip of ${count} with adjacency`, { mode: 13, count },
            { input: 'triangles_adjacency', body: beside })),
        own('indices', { what: 'a mode by indices', mode: 5, count: 4 }),
        own('indices restarted', { what: 'a mode by indices', mode: 5, count: 10,
            restarts: true }),
        own('instances', { what: 'instances of a mode', count: 6 }),
        own('lines made', {}, { output: 'line_strip, max_vertices = 4',
            body: `${whole(3)} seen = tint[0]; gl_Position = gl_in[0].gl_Position;
                EmitVertex();` }),
        own('points made', {}, { output: 'points, max_vertices = 3', body: whole(3) }),
        own('a long strip', { mode: 0, count: 2 }, { ...points,
            output: 'triangle_strip, max_vertices = 40',
            body: `for (int k = 0; k < 40; k++) { seen = vec4(float(k) / 40.0, tint[0].g,
                float(k & 1), 1.0); gl_Position = vec4(float(k) / 20.0 - 1.0,
                float(k & 1) * 0.5 - 0.5 + float(gl_PrimitiveIDIn) * 0.6, 0.0, 1.0);
                EmitVertex(); }` }),
        ...[false, true].map(last=>own(`flat values of the ${last ? 'last' : 'first'} vertex`,
            { last }, { flat: 'flat', output: 'triangle_strip, max_vertices = 4',
                body: `${whole(3)} seen = vec4(0.0, 1.0, 1.0, 1.0);
                    gl_Position = vec4(0.9, 0.9, 0.0, 1.0); EmitVertex();` })),
        own('some primitives dropped', { count: 18 }, { body: `if ((gl_PrimitiveIDIn & 1) == 0)
            { ${fan} }` }),
        own('more emitted than may be', {}, { output: 'triangle_strip, max_vertices = 5' }),
        own('run more than once', {}, { runs: ', invocations = 3',
            body: `for (int k = 0; k < 3; k++) { seen = tint[k] * (1.0 - float(gl_InvocationID)
                * 0.3); gl_Position = gl_in[k].gl_Position + vec4(float(gl_InvocationID) * 0.2,
                0.0, 0.0, 0.0); EmitVertex(); }` }),
        own('its number given on', { count: 12 }, { body: `gl_PrimitiveID = gl_PrimitiveIDIn * 3;
            ${fan.replaceAll('EmitVertex', 'gl_PrimitiveID = gl_PrimitiveIDIn * 3; EmitVertex')}`,
        fragment: 'gl_FragColor = vec4(float(gl_PrimitiveID) / 12.0, seen.gb, 1.0);' }),
        own('uniforms of both', {}, { declared: 'uniform vec4 shift; uniform float by[3];',
            body: fan.replace('vec4 at = ', 'vec4 at = shift * 0.2 * by[k] + '),
            fragment: 'gl_FragColor = seen + shift * 0.25;' }),
        own('a texture of both', {}, { declared: 'uniform sampler2D own;',
            body: fan.replace('tint[k]', 'textureLod(own, at.xy, 0.0)'),
            fragment: 'gl_FragColor = seen * texture(own, gl_FragCoord.xy / 16.0);' }),
        { name: 'through geometry: glBegin with what GL gives', seed: 5,
            vertex: `${head}out vec3 n; void main() { gl_Position = gl_ModelViewProjectionMatrix
                * gl_Vertex; gl_FrontColor = gl_Color; gl_TexCoord[0] = gl_MultiTexCoord0;
                n = gl_Normal; }`,
            geometry: `${head}layout(triangles) in; layout(triangle_strip, max_vertices = 3) out;
                in vec3 n[]; void main() { for (int k = 0; k < 3; k++) {
                gl_Position = gl_in[k].gl_Position; gl_FrontColor = gl_in[k].gl_FrontColor;
                gl_TexCoord[0] = gl_in[k].gl_TexCoord[0] + vec4(n[k], 0.0); EmitVertex(); } }`,
            fragment: `${head}void main() { gl_FragColor = gl_Color * 0.5
                + fract(gl_TexCoord[0]) * 0.5; }` },
    ];
}

/** Draws of patches: each mode, spacing and order, what the control shader makes, what the
 * evaluation shader reads, and a geometry shader after. @returns {Case[]} */
function patchCases(){
    const head = '#version 400 compatibility\n';
    const levels = (/** @type {number[]} */ outer, /** @type {number[]} */ inner)=>outer.map((v, k)=>
        `gl_TessLevelOuter[${k}] = ${v.toFixed(2)};`).concat(inner.map((v, k)=>
        `gl_TessLevelInner[${k}] = ${v.toFixed(2)};`)).join(' ');
    const corners = { quads: 'mix(mix(p(0), p(1), at.x), mix(p(3), p(2), at.x), at.y)',
        triangles: 'p(0) * at.x + p(1) * at.y + p(2) * at.z',
        isolines: 'mix(mix(p(0), p(1), at.x), mix(p(3), p(2), at.x), at.y + 0.1)' };
    const own = (/** @type {string} */ name, { mode = 'quads', layout = '', takes = 4,
        count = 0, outer = [3, 5, 4, 2], inner = [4, 3], control = true, makes = 0,
        declared = '', made = '', seen = 'vec4(at, 1.0)', read = '', geometry = '', flat = '',
        arrays = {}, patches = {}, fragment = 'gl_FragColor = seen;',
        counts = 0 } = {})=>({
        name: `patches: ${name}`, seed: 5, primitives: counts ? `${counts},0` : null,
        patches: { takes, ...patches },
        arrays: { what: 'mode', mode: 14, count: count || takes, ...arrays },
        vertex: `${head}layout(location = 0) in vec2 place; layout(location = 1) in vec4 tinted;
            out vec4 tint; void main() { gl_Position = vec4(place * 1.3 + vec2(
            float(gl_InstanceID) * 0.2, 0.0), 0.0, 1.0); tint = tinted; }`,
        ...control ? { control: `${head}layout(vertices = ${makes || takes}) out; in vec4 tint[];
            out vec4 kept[]; ${declared} void main() {
            gl_out[gl_InvocationID].gl_Position = gl_in[gl_InvocationID].gl_Position;
            kept[gl_InvocationID] = tint[gl_InvocationID];
            ${levels(outer, inner)} ${made} }` } : {},
        evaluation: `${head}layout(${mode}${layout}) in; in vec4 ${control ? 'kept' : 'tint'}[];
            ${read} ${flat} out vec4 ${geometry ? 'passed' : 'seen'};
            vec4 p(int k) { return gl_in[k].gl_Position; } void main() { vec3 at = gl_TessCoord;
            gl_Position = ${corners[/** @type {keyof typeof corners} */ (mode)]};
            ${geometry ? 'passed' : 'seen'} = ${seen}; }`,
        ...geometry ? { geometry: `${head}${geometry}` } : {},
        fragment: `${head}${flat} in vec4 seen; void main() { ${fragment} }` });
    const shrunk = `layout(triangles) in; layout(triangle_strip, max_vertices = 3) out;
        in vec4 passed[]; out vec4 seen; void main() { vec4 middle = (gl_in[0].gl_Position
        + gl_in[1].gl_Position + gl_in[2].gl_Position) / 3.0; for (int k = 0; k < 3; k++) {
        gl_Position = mix(gl_in[k].gl_Position, middle, 0.25); seen = passed[k];
        EmitVertex(); } }`;
    return [
        ...['quads', 'triangles', 'isolines'].flatMap(mode=>['', ', fractional_even_spacing',
            ', fractional_odd_spacing'].map(layout=>own(`${mode}${layout}`, { mode, layout,
            takes: mode === 'triangles' ? 3 : 4, outer: [3.4, 5.2, 4.7, 2.3],
            counts: layout ? 0 : { quads: 28, triangles: 27, isolines: 24 }[mode] ?? 0 }))),
        own('points', { layout: ', point_mode', counts: 20 }),
        own('clockwise', { layout: ', cw' }), own('the other way, culled', { layout: ', cw',
            patches: { culled: true } }),
        own('culled', { patches: { culled: true } }),
        own('none of a level 0', { outer: [0, 3, 3, 3] }),
        own('the most there is', { outer: [64, 64, 64, 64], inner: [64, 64] }),
        own('with no control shader', { control: false }),
        own('with no control shader, by levels set', { control: false, mode: 'triangles', takes: 3,
            patches: { outer: [5, 2, 3, 1], inner: [6, 1] } }),
        own('several', { mode: 'triangles', takes: 3, count: 12, seen: 'kept[1]' }),
        own('with a tail', { mode: 'triangles', takes: 3, count: 11, seen: 'kept[2]' }),
        own('instances', { arrays: { what: 'instances of a mode' } }),
        own('numbers of a patch of instances', { mode: 'triangles', takes: 3, count: 6,
            arrays: { what: 'instances of a mode' },
            seen: 'vec4(float(gl_PrimitiveID) / 4.0, 0.5, float(gl_PatchVerticesIn) / 8.0, 1.0)' }),
        own('by indices', { arrays: { what: 'a mode by indices' } }),
        { ...own('by a list', { mode: 'triangles', takes: 3, count: 6 }), byList: true },
        own('fewer points made than taken', { mode: 'triangles', takes: 5, makes: 3 }),
        own('numbers of a patch', { mode: 'triangles', takes: 3, count: 12,
            seen: 'vec4(float(gl_PrimitiveID) / 4.0, float(gl_PatchVerticesIn) / 8.0,'
                + ' gl_TessLevelOuter[0] / 8.0, gl_TessLevelInner[0] / 8.0)' }),
        own('levels by the patch', { mode: 'triangles', takes: 3, count: 12,
            made: 'gl_TessLevelInner[0] = float(gl_PrimitiveID * 2 + 1);', seen: 'fract(vec4('
                + 'at * 3.0, 1.0))' }),
        own('values of the patch', { declared: 'patch out vec4 whole; patch out float part[3];',
            made: `barrier(); whole = kept[0] + kept[(gl_InvocationID + 1) & 3] * 0.5;
                part[gl_InvocationID % 3] = 0.75;`.replace('kept[(gl_InvocationID + 1) & 3]',
                    'kept[2]'),
            read: 'patch in vec4 whole; patch in float part[3];',
            seen: 'vec4(whole.rgb * part[1], part[0] + part[2])' }),
        own('uniforms', { declared: 'uniform float finer;', made: `gl_TessLevelInner[0]
            = 4.0 + finer;`, read: 'uniform vec4 shift; uniform sampler2D own;',
        seen: 'textureLod(own, at.xy, 0.0) + shift * 0.2' }),
        { ...own('with no fragment shader', { mode: 'triangles', takes: 3, count: 6,
            seen: 'kept[0]; gl_FrontColor = vec4(at, 1.0)' }), fragment: null,
        direct: `${head}void main() { gl_FragColor = gl_Color; }` },
        own('through geometry', { mode: 'triangles', takes: 3, count: 6, geometry: shrunk }),
        own('through geometry, with no control shader', { mode: 'triangles', takes: 3,
            control: false, patches: { outer: [3, 4, 5, 1], inner: [3, 1] }, geometry: shrunk }),
    ];
}

/** What transform feedback keeps of a program's vertices, drawn from where it was kept.
 * @returns {Case[]} */
function capturedCases(){
    const own = (/** @type {string} */ name, more = {})=>({ name: `captured of ${name}`, seed: 5,
        captured: { names: ['gl_Position', 'tint'], stride: 28, mode: 4, count: 9, ...more },
        vertex: `#version 330 compatibility
            layout(location = 0) in vec2 place; layout(location = 3) in float age;
            uniform vec4 moved; out vec3 tint;
            flat out ivec2 whole;
            void main() { gl_Position = vec4(place * (1.0 - float(gl_InstanceID) * 0.3), 0.0, 1.0)
                + moved * 0.01;
                whole = ivec2(gl_VertexID, 7);
                tint = vec3(float(gl_VertexID & 7) / 7.0, float(gl_InstanceID) / 3.0,
                    abs(place.x) + age * 0.5); }`,
        fragment: '#version 330\nout vec4 c; void main() { c = vec4(1.0); }' });
    // What a geometry or an evaluation shader makes, in place of a vertex shader's.
    const by = (/** @type {string} */ name, /** @type {any} */ more, /** @type {any} */ stages)=>{
        const one = own(name, { stride: 28, ...more });
        return { ...one, vertex: one.vertex.replace('330', '400')
            .replace('out vec3 tint', 'out vec3 given').replace('tint =', 'given ='), ...stages };
    };
    const head = '#version 400 compatibility\n';
    const grown = (/** @type {string} */ input, /** @type {string} */ output, n = 4)=>({
        geometry: `${head}layout(${input}) in; layout(${output}, max_vertices = ${n}) out;
            in vec3 given[]; flat out ivec2 whole; out vec3 tint; void main() {
            for (int k = 0; k < ${n}; k++) { int i = k % gl_in.length(); tint = given[i].bgr;
                whole = ivec2(k, gl_PrimitiveIDIn); gl_PointSize = 1.0;
                gl_Position = gl_in[i].gl_Position + vec4(float(k & 1) * 0.3, float(k >> 1) * 0.4,
                    0.0, 0.0); EmitVertex(); } }` });
    const strips = grown('triangles', 'triangle_strip');
    const patched = (/** @type {string} */ mode)=>({ patches: { takes: 3, outer: [2, 3, 2, 1],
        inner: [2, 1] },
    evaluation: `${head}layout(${mode}) in; in vec3 given[]; out vec3 tint; void main() {
        vec3 at = gl_TessCoord; tint = given[0] * at.x + given[1] * at.y + given[2] * at.z;
        gl_Position = gl_in[0].gl_Position * at.x + gl_in[1].gl_Position * at.y
            + gl_in[2].gl_Position * at.z; }` });
    const made = [
        by('geometry', { made: 4 }, strips), by('geometry, seen', { made: 4, seen: true }, strips),
        by('geometry by points', { mode: 0, made: 4 }, grown('points', 'triangle_strip')),
        by('points of geometry', { made: 0 }, grown('triangles', 'points', 3)),
        by('lines of geometry', { made: 1 }, grown('triangles', 'line_strip', 3)),
        by('geometry flat by its last', { made: 4, last: true }, strips),
        by('geometry of instances', { made: 4, times: 3, count: 6 }, strips),
        by('geometry, more than there is room for', { made: 4, room: 28 * 16 }, strips),
        by('geometry, words skipped', { made: 4, stride: 36,
            names: ['gl_Position', 'gl_SkipComponents2', 'tint'] }, strips),
        by('geometry, whole numbers', { made: 4, stride: 36,
            names: ['gl_Position', 'whole', 'tint'] }, strips),
        by('geometry, buffers apart', { made: 4, apart: true, stride: 16 }, strips),
        by('patches', { made: 4, mode: 14, count: 3 }, patched('triangles')),
        by('patches, seen', { made: 4, mode: 14, count: 3, seen: true }, patched('triangles')),
        by('points of patches', { made: 0, mode: 14 }, patched('triangles, point_mode')),
        by('patches through geometry', { made: 4, mode: 14 }, { ...patched('triangles'), ...strips,
            evaluation: patched('triangles').evaluation.replace('vec3 tint', 'vec3 given2')
                .replace('tint =', 'given2 ='),
            geometry: strips.geometry.replaceAll('given', 'given2') }),
    ];
    const counted = [[4, 4], [0, 0], [5, 0], [6, 0], [1, 1], [3, 0]].map(([mode, kind])=>
        by(`geometry, drawn by its count as mode ${mode}`, { made: kind, recalled: mode },
            kind === 4 ? strips : grown('triangles', kind ? 'line_strip' : 'points', 3)));
    return [...made, ...counted, ...[1, 3].map(times=>by(
        `geometry, drawn through it again by ${times}`,
        { made: 4, recalled: 4, again: true, times, count: 6, has: times * 12 + 12 }, strips)),
    // The JavaScript captures no patches: it draws them as what was captured is shown.
    ...made.filter(one=>one.evaluation && !one.geometry).map(one=>({ ...one,
        name: `${one.name}, held to them drawn`, direct: one.fragment.replace(
            'out vec4 c; void main() { c = vec4(1.0); }',
            'in vec3 tint; out vec4 c; void main() { c = vec4(tint, 1.0); }') })),
    own('triangles'), own('points', { mode: 0 }), own('lines', { mode: 1, count: 8 }),
    own('a line loop', { mode: 2, count: 5 }), own('a line strip', { mode: 3, count: 5 }),
    own('a strip', { mode: 5, count: 7 }), own('a fan', { mode: 6, count: 7 }),
    own('a strip flat by its last', { mode: 5, count: 7, last: true }),
    own('triangles flat by their last', { last: true }),
    own('a strip by indices', { mode: 5, count: 4, indexed: true }),
    own('instances', { times: 3, count: 6 }),
    own('words skipped', { names: ['gl_Position', 'gl_SkipComponents2', 'tint'], stride: 36 }),
    own('whole numbers beside them', { names: ['gl_Position', 'whole', 'tint'], stride: 36 }),
    own('buffers apart', { apart: true, stride: 16 }),
    own('more than there is room for', { room: 28 * 7 }),
    own('what was captured', { again: true }),
    { ...own('a texture and the scene'), vertex: `#version 130
            in vec2 place; uniform sampler2D seen; out vec3 tint;
            void main() { gl_Position = gl_ModelViewProjectionMatrix * vec4(place, 0.0, 1.0);
                tint = texture(seen, place + 0.5).rgb; }` }];
}

/* c8 ignore start -- the page's. */
function pageRunner(){
    /** @type {any} */ (globalThis).languageRun = async(/** @type {any[]} */ cases)=>{
        const adapter = await navigator.gpu?.requestAdapter();
        const device = await adapter?.requestDevice();
        if (!device)
        {
            return { error: 'no WebGPU device' };
        }
        const { drawBoth } = await import('/sandbox/gl-language-draw.mjs');
        return drawBoth(device, cases);
    };
}
/* c8 ignore stop */

/** What the two did differently, null for nothing. @param {any} js @param {any} rust */
function difference(js, rust){
    for (const key of ['linked', 'error', 'primitives'])
    {
        if (js[key] !== rust[key])
        {
            return `${key}: ${js[key]} in JavaScript, ${rust[key]} in Rust`;
        }
    }
    if (rust.refused)
    {
        return `refused by the device: ${rust.refused}`;
    }
    if (!js.pixels)
    {
        return null;
    }
    const off = js.pixels.map((/** @type {number} */ v, /** @type {number} */ k)=>
        Math.abs(v - rust.pixels[k]));
    const most = Math.max(...off);
    const at = off.indexOf(most);
    const count = off.filter((/** @type {number} */ v)=>v > TOLERANCE).length;
    const pixel = (/** @type {any} */ side)=>side.pixels.slice(at & ~3, (at & ~3) + 4);
    return count === 0 ? null : `${count} components, the most at pixel ${(at >> 2) % 16},`
        + `${at >> 6}: ${pixel(js)} in JavaScript, ${pixel(rust)} in Rust`;
}

/** @returns {Case[]} */
const takenCases = ()=>TAKEN.map(([name, fragment,
    vertex = 'void main(){ gl_Position = gl_Vertex; }'])=>(
    { name, fragment, vertex, seed: 5, alone: true }));

async function main(){
    const flag = (/** @type {string} */ name, /** @type {number} */ fallback)=>{
        const at = process.argv.indexOf(name);
        return at < 0 ? fallback : Number(process.argv[at + 1]);
    };
    const sets = { state: stateCases(),
        formats: [...formatCases(), ...targetCases(), ...sampleCases(),
            ...storeCases(), ...depthCases(), ...rowCases(), ...blockCases(), ...spirvCases(),
            ...imageCases(),
            // Last: a case may read what the window holds, and the JavaScript draws none of these.
            ...writtenCases(), ...computeCases()],
        lists: listCases(), captured: capturedCases(), geometry: geometryCases(),
        patches: patchCases(),
        taken: takenCases(),
        random: randomCases(flag('--count', 300), flag('--seed', 1)),
        corpus: flag('--corpus', 1) ? corpusCases() : [] };
    const only = process.argv.indexOf('--only');
    if (only > 0)
    {
        for (const set of /** @type {(keyof typeof sets)[]} */ (Object.keys(sets)))
        {
            sets[set] = sets[set].filter(one=>new RegExp(process.argv[only + 1]).test(one.name));
        }
    }
    let failed = 0;
    /** Shaders made again of their names (`named-text.fixture.js`), and those with none. */
    const made = { named: 0, unnamed: 0, longest: 0 };
    await onGatePage([pageRunner], async call=>{
        for (const [set, cases] of Object.entries(sets))
        {
            const counts = { same: 0, blank: 0, unlinked: 0, left: 0, unsure: 0, wrong: 0,
                awaited: 0 };
            /** @type {Map<string, number>} */
            const reasons = new Map();
            for (let first = 0; first < cases.length; first += 50)
            {
                const some = cases.slice(first, first + 50);
                const { results, named } = sound(await call('languageRun', some));
                made.named += named.named;
                made.unnamed += named.unnamed;
                made.longest = Math.max(made.longest, named.longest);
                some.forEach((c, k)=>{
                    // Of a shader the JavaScript does not take the device has to take the text.
                    const [js, rust] = c.alone ? [{ linked: true, said: [], refused: null, error: 0,
                        pixels: results[k][1].pixels, primitives: results[k][1].primitives },
                    results[k][1]] : c.expected ? [{ linked: true, pixels: c.expected,
                        said: [], refused: null, error: 0 }, ...results[k].slice(1)] : results[k];
                    // The JavaScript counts nothing of patches: a count is worked out by hand.
                    if (c.expected || c.evaluation)
                    {
                        js.primitives = c.primitives ?? rust.primitives;
                    }
                    if (c.awaited)
                    {
                        const sure = js ? !js.refused && js.linked && js.said.length === 0 : true;
                        const now = js && difference(js, rust);
                        counts.awaited++;
                        // One that is drawn right is no longer awaited, and is held from then on.
                        if (!sure || js && !now)
                        {
                            failed++;
                            console.log(`${c.name}: ${sure ? 'drawn alike, take its mark off'
                                : `no reference: ${js.refused ?? js.said[0] ?? 'does not link'}`}`);
                        }
                        else if (process.argv.includes('--awaited'))
                        {
                            console.log(`${c.name}: ${now ?? rust.said[0]}`);
                        }
                        return;
                    }
                    const why = rust.said.find((/** @type {string} */ one)=>BOUND.test(one));
                    if (why)
                    {
                        counts.left++;
                        const kind = why.replace(/'[^']*' is/, 'one is');
                        reasons.set(kind, (reasons.get(kind) ?? 0) + 1);
                        return;
                    }
                    if (!js)
                    {
                        counts.wrong++;
                        console.log(`${c.name}: said: ${rust.said.join('; ')}`);
                        return;
                    }
                    if (js.refused || js.said.length > 0)
                    {
                        // What the JavaScript does not draw right is no reference.
                        counts.unsure++;
                        return;
                    }
                    const differs = difference(js, rust);
                    if (differs)
                    {
                        counts.wrong++;
                        counts.wrong <= 12 && console.log(`${c.name}: ${differs}`);
                        process.argv.includes('--text') && counts.wrong <= 3
                            && console.log(c.vertex, '\n~~~\n', c.fragment);
                        return;
                    }
                    const blank = js.pixels?.every((/** @type {number} */ v,
                        /** @type {number} */ at)=>v === js.pixels[at & 3]);
                    // A case written here that does not link shows nothing.
                    if (!js.linked && (set === 'state' || set === 'formats'))
                    {
                        failed++;
                        console.log(`${c.name}: does not link`);
                    }
                    counts[!js.linked ? 'unlinked' : blank ? 'blank' : 'same']++;
                });
            }
            failed += counts.wrong;
            console.log(`${set}: ${counts.same} of ${cases.length} programs drawn alike,`
                + ` ${counts.wrong} not; ${counts.blank} alike and of one colour,`
                + ` ${counts.unlinked} linked by neither,`
                + ` ${counts.left} Rust says it does not draw,`
                + ` ${counts.unsure} JavaScript does not`
                + (counts.awaited ? `, ${counts.awaited} known to differ` : ''));
            for (const [why, n] of reasons)
            {
                console.log(`    ${n}: ${why}`);
            }
        }
    });
    console.log(`${made.named} shaders made again of their names, the longest of ${made.longest}`
        + ` characters; ${made.unnamed} with no name`);
    process.exitCode = failed === 0 && made.named > 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    await main();
}
