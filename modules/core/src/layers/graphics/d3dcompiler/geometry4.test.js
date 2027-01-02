/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Geometry shaders compiled (`compile.js`): random ones down the two paths of the gate
 * (`gate4.fixture.js`), every vertex and every end of a strip the tree interpreter appends beside
 * what the machine does, and each taken by the Rust core that draws them, with the stage its
 * declarations say. What is refused is refused by name.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDxbc } from '../d3d10/dxbc.js';
import { OPCODE, decodeSm4 } from '../d3d10/sm4.js';
// reference: the Rust translator's caller names a pipeline's parts by a list kept beside it.
import { rustShaders } from '../d3d10-core/rust-shaders.fixture.js';
import { compileShader4 } from './compile.js';
import { generator, runGate4 } from './gate4.fixture.js';

const PRIMITIVES = /** @type {[string, number][]} */ ([['point', 1], ['line', 2], ['triangle', 3],
    ['lineadj', 4], ['triangleadj', 6]]);
const STREAMS = /** @type {[string, number][]} */ ([['PointStream', 1], ['LineStream', 2],
    ['TriangleStream', 3]]);

/** A program made of a seed, and what its stage must say. @param {number} seed
 * @param {string} profile */
function program(seed, profile){
    const next = generator(seed * 7561 + 11);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    /** @template T @param {T[]} list @returns {T} */
    const choose = list=>list[pick(list.length)];
    const [primitive, vertices] = choose(PRIMITIVES);
    const [stream, each] = choose(STREAMS);
    const number = ()=>choose(['0.5', '-1.5', '2.0', 'k', 'u.x', 'u.w', 'float(id)', 'float(j)']);
    const vertex = ()=>choose(['0', `${vertices - 1}`, `(id + j) % ${vertices}`, `j % ${vertices}`,
        `n & ${vertices > 3 ? 3 : vertices > 1 ? 1 : 0}`]);
    /** @param {number} depth @returns {string} */
    const value = depth=>(depth === 0 ? choose([`v[${vertex()}].p`, `v[${vertex()}].c`, 'u',
        `${number()}.xxxx`.replace(/^(-?[\d.]+)\.xxxx$/, '($1).xxxx')])
        : choose([()=>`(${value(depth - 1)} ${choose(['+', '-', '*'])} ${value(depth - 1)})`,
            ()=>`max(${value(depth - 1)}, ${value(depth - 1)})`,
            ()=>`(${truth()} ? ${value(depth - 1)} : ${value(depth - 1)})`])());
    const truth = ()=>choose([()=>`v[${vertex()}].p.x > ${number()}`, ()=>'(id & 1) == 0',
        ()=>'j != 1', ()=>`v[${vertex()}].c.w < u.y`, ()=>'k > 0.25'])();
    const append = ()=>choose([()=>`o.p = ${value(2)}; o.c = ${value(1)}; s.Append(o);`,
        ()=>`give(s, o, ${value(1)}, ${number()});`])();
    /** @param {number} depth @returns {string} */
    const statement = depth=>choose(depth === 0 ? [append] : [append, append,
        ()=>`if (${truth()}) { ${statement(depth - 1)} } else { ${statement(depth - 1)} }`,
        ()=>`if (${truth()}) { ${statement(depth - 1)} s.RestartStrip(); }`,
        ()=>'s.RestartStrip();', ()=>`if (${truth()}) return;`,
        ()=>`for (int i${depth} = 0; i${depth} < ${2 + pick(3)}; i${depth}++) { j = i${
            depth}; ${choose(['', `if (${truth()}) continue; `,
            `if (${truth()}) break; `])}${statement(depth - 1)} }`])();
    const five = profile === 'gs_5_0';
    const instances = five ? 1 + pick(4) : 1;
    const most = 20 + pick(20);
    return { most, instances, vertices, each, source: `
struct V { float4 p : SV_Position; float4 c : COLOR0; uint n : TEXCOORD3; };
struct O { float4 p : SV_Position; float4 c : COLOR0; nointerpolation uint4 i : TEXCOORD1;
    uint layer : SV_RenderTargetArrayIndex; uint id : SV_PrimitiveID; };
float4 u; float k;
void give(inout ${stream}<O> s, O o, float4 by, float more){
    o.p = by + more; o.i.y = (uint)abs(by.x); s.Append(o);
}
${instances > 1 ? `[instance(${instances})]` : ''}
[maxvertexcount(${most})]
void main(${primitive} V v[${vertices}], uint id : SV_PrimitiveID${five
    ? ', uint turn : SV_GSInstanceID' : ''}, inout ${stream}<O> s){
    O o; int j = 0; uint n = v[0].n;
    o.p = v[0].p; o.c = v[${vertices - 1}].c; o.i = uint4(n, 1, id, ${five ? 'turn' : '7'});
    o.layer = id & 3; o.id = id;
    ${Array.from({ length: 3 + pick(4) }, ()=>statement(2)).join('\n    ')}
}` };
}

test('random geometry shaders append what the program says, and the Rust core takes them',
    async()=>{
        const made = { vertices: 0, strips: 0 };
        for (let seed = 1; seed <= Number(process.env.GS_SEEDS ?? 150); seed++)
        {
            const profile = ['gs_4_0', 'gs_4_1', 'gs_5_0'][seed % 3];
            const { source, most, instances, vertices, each } = program(seed, profile);
            try
            {
                const gate = await runGate4(source, profile, { trials: 6, seed });
                made.vertices += gate.vertices;
                made.strips += gate.strips;
                const container = /** @type {any} */ (parseDxbc(gate.bytes));
                const taken = rustShaders.translateShader(container);
                assert.deepEqual(taken.unsupported, []);
                const stage = rustShaders.geometryStage(container, taken);
                assert.deepEqual([stage.inputVertices, stage.outputVertices, stage.maxOut,
                    stage.instances, stage.streams], [vertices, each, most, instances, [0]]);
                assert.ok(rustShaders.linkGeometry(taken, stage, {}));
            }
            catch (e){
                throw new Error(`${profile} #${seed}: ${/** @type {Error} */ (e).message}\n${
                    source}`, { cause: e });
            }
        }
        assert.ok(made.vertices > 1000 && made.strips > 100, JSON.stringify(made));
    });

/** @param {string} source @param {string} [profile] @param {number} [flags] @param {string} [entry] */
const compiled = (source, profile = 'gs_4_0', flags = 0, entry = 'main')=>
    compileShader4(source, { profile, flags, entry });
const HEAD = 'struct V { float4 p : SV_Position; }; ';
/** @param {string} params @param {string} [attribute] */
const shell = (params, attribute = '[maxvertexcount(3)]')=>
    `${HEAD}${attribute} void main(${params}){ s.Append(v[0]); }`;

test('a geometry shader that cannot be made is refused with what it lacks', async()=>{
    for (const [source, said] of /** @type {const} */ ([
        [shell('point V v[1], inout PointStream<V> s', ''), /maxvertexcount/],
        [shell('triangle V v[2], inout PointStream<V> s'), /'triangle' is an array of 3/],
        [shell('V v[1], inout PointStream<V> s'), /takes one primitive/],
        [shell('point V v[1], inout PointStream<V> s', '[maxvertexcount(1000)]'), /1024/],
        [shell('point V v[1], inout PointStream<V> s, inout PointStream<V> t'), /2 streams/],
        [`${HEAD}[maxvertexcount(1)] void main(point V v[1], float4 q : TEXCOORD0,
            inout PointStream<V> s){ V o; o.p = q; s.Append(o); }`, /its primitive's vertices/],
        [`${HEAD}[maxvertexcount(1)] void main(point V v[1], inout PointStream<V> s){
            s.Emit(v[0]); }`, /X3018/],
        [`${HEAD}[maxvertexcount(1)] void main(point V v[1], inout PointStream<V> s){
            s.Append(v[0], v[0]); }`, /X3013/],
    ]))
    {
        const { ok, messages } = await compiled(source);
        assert.equal(ok, false, source);
        assert.match(messages, said);
    }
});

test('a file with a geometry shader gives its other stages', async()=>{
    const source = `${shell('point V v[1], inout TriangleStream<V> s')}
        V vs(float4 p : POSITION){ V o; o.p = p; return o; }`;
    assert.equal((await compiled(source, 'vs_4_0', 0, 'vs')).messages, '');
});

test('the names Direct3D 9 had for system values are taken where compatibility is asked for',
    async()=>{
        const COMPATIBLE = 1 << 12;
        const pixel = 'void main(float4 p : POSITION, out float4 c : COLOR0, out float4 d : COLOR2,'
            + ' out float z : DEPTH){ c = p; d = p.wzyx; z = p.z; }';
        const { ok, messages } = await compiled(pixel, 'ps_4_0', 0x8800);
        assert.equal(ok, false);
        assert.match(messages, /X4503.*'COLOR0' \(flags 0x8800, without D3DCOMPILE_ENABLE_BACK/);
        const { bytes } = await compiled(pixel, 'ps_4_0', COMPATIBLE);
        const container = /** @type {any} */ (parseDxbc(/** @type {Uint8Array} */ (bytes)));
        assert.deepEqual(container.outputs.map((/** @type {any} */ one)=>[one.name, one.index,
            one.register]), [['SV_Target', 0, 0], ['SV_Target', 2, 2],
            ['SV_Depth', 0, 0xffffffff]]);
        assert.deepEqual(container.inputs.map((/** @type {any} */ one)=>[one.name,
            one.systemValue]), [['SV_Position', 1]]);
        const vertex = await compiled('float4 main(float4 p : POSITION) : POSITION { return p; }',
            'vs_4_0', COMPATIBLE);
        const made = /** @type {any} */ (parseDxbc(/** @type {Uint8Array} */ (vertex.bytes)));
        assert.deepEqual([made.inputs[0].name, made.outputs[0].name], ['POSITION', 'SV_Position']);
        assert.ok(decodeSm4(made.shader.tokens).some(({ opcode })=>
            opcode === OPCODE.DCL_OUTPUT_SIV));
    });
