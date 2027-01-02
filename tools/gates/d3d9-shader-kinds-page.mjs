/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The page of `d3d9-shader-kinds.mjs`. */

import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { FILE, from, indexed, to, writer }
    from '../../modules/core/src/layers/graphics/d3d9-core/shader-kinds.fixture.js';
import { draws } from './d3d9-draws-page.mjs';
import { reads } from './d3d9-reads-page.mjs';
import { record } from './d3d9-record.mjs';

const { r, v, c, t, a, oPos, o, i, oC, s, b, aL, l, p } = FILE;
const word = new DataView(new ArrayBuffer(4));
/** @param {number} value */
const float = value=>{
    word.setFloat32(0, value);
    return word.getUint32(0);
};
/** What every vertex carries beside its place, so that each pixel is given it whole. */
const CARRIED = [1, 0.5, 0.25, 2];
/** c0 to c3 of both stages. */
const CONSTANTS = [[0.5, 0.25, 0.125, 1], [0.25, 0, 0, 0], [0, 0.5, 0, 0], [0, 0, 0.75, 0]];
/** Four texels beside each other, of a red that says which, and a blue and green to be turned. */
const TEXELS = [0xff000080, 0xff400080, 0xff800080, 0xffc00080];
const HALF = 128, FULL = 255;
const XY = 3, ZW = 12;

/** @param {'vs' | 'ps'} kind @param {number} major @param {number} minor
 * @param {(op: ReturnType<typeof writer>) => number[][]} body */
const shader = (kind, major, minor, body)=>Uint32Array.from([
    ((kind === 'vs' ? 0xfffe : 0xffff) << 16 | major << 8 | minor) >>> 0,
    ...body(writer({ major })).flat(), 0xffff]);
/** @param {number} usage @param {number} [index] */
const as = (usage, index = 0)=>[(0x80000000 | usage | index << 16) >>> 0];
const [POSITION, TEXCOORD, COLOR] = [0, 5, 10], MOV = 1, ADD = 2, DCL = 31;
const SAMPLER_2D = [0x90000000];

/** Passes its place and what it carries on, as `outputs` has it: each a declaration and a write. */
const passing = (/** @type {(op: ReturnType<typeof writer>) => number[][]} */ outputs)=>
    shader('vs', 3, 0, op=>[op(DCL, [as(POSITION), to(v, 0)]), op(DCL, [as(TEXCOORD), to(v, 1)]),
        op(DCL, [as(POSITION), to(o, 0)]), ...outputs(op), op(MOV, [to(o, 0), from(v, 0)])]);
const PLAIN = passing(op=>[op(DCL, [as(TEXCOORD), to(o, 1)]), op(MOV, [to(o, 1), from(v, 1)])]);
const OLDER = shader('vs', 2, 0, op=>[op(DCL, [as(POSITION), to(v, 0)]),
    op(DCL, [as(TEXCOORD), to(v, 1)]), op(MOV, [to(oPos, 0), from(v, 0)]),
    op(MOV, [to(o, 0), from(v, 1)]), op(MOV, [to(o, 1), from(v, 1)])]);
/** @param {(op: ReturnType<typeof writer>) => number[][]} body */
const pixel3 = body=>shader('ps', 3, 0, op=>[op(DCL, [as(TEXCOORD), to(v, 0)]), ...body(op)]);
/** @param {(op: ReturnType<typeof writer>) => number[][]} body */
const pixel14 = body=>shader('ps', 1, 4, body);
/** One that is not drawn leaves the colour the target was cleared to. */
const CLEARED = [51, 102, 153, 204];

/**
 * What a kind of shader draws by the specification: `[name, vertex, pixel, rgba]`, by the numbers
 * above. Each is what the core refused, or what its neighbour is.
 *
 * @type {[string, Uint32Array, Uint32Array, number[]][]}
 */
const PICTURES = [
    ['ps_1_4: texcrd r0.xy, t0_dw.xyw', OLDER, pixel14(op=>[op(MOV, [to(r, 0), from(c, 0)]),
        op(64, [to(r, 1, XY), from(t, 0, 0xf4, 10)]), op(0xfffd, []),
        op(MOV, [to(r, 0), from(r, 1)]), op(MOV, [to(r, 0, 12), from(c, 0)])]),
    [HALF, 64, 32, FULL]],
    // c1 has nothing in its third: each of the two is 1.0 there.
    ['ps_1_4: texld r1, r0_dz, over zero', OLDER, pixel14(op=>[op(MOV, [to(r, 0), from(c, 1)]),
        op(0xfffd, []), op(66, [to(r, 1), from(r, 0, 0xa4, 9)]), op(MOV, [to(r, 0), from(r, 1)])]),
    [0, 0, HALF, FULL]],
    ['ps_1_4: texld r1, t0_dw.xyw', OLDER, pixel14(op=>[op(66, [to(r, 1), from(t, 0, 0xf4, 10)]),
        op(MOV, [to(r, 0), from(r, 1)])]), [HALF, 0, HALF, FULL]],
    ['ps_1_4: texld r1, r0_dz', OLDER, pixel14(op=>[op(MOV, [to(r, 0), from(c, 0)]),
        op(MOV, [to(r, 0, 1), from(c, 0, 0xaa)]), op(MOV, [to(r, 0, 4), from(c, 0, 0x55)]),
        op(0xfffd, []), op(66, [to(r, 1), from(r, 0, 0xa4, 9)]), op(MOV, [to(r, 0), from(r, 1)])]),
    [HALF, 0, HALF, FULL]],
    ['ps_1_4: texkill t0, above zero', OLDER, pixel14(op=>[op(65, [to(t, 0)]),
        op(MOV, [to(r, 0), from(c, 0)])]), [HALF, 64, 32, FULL]],
    ['call l0, twice', PLAIN, pixel3(op=>[op(MOV, [to(r, 0), from(c, 0)]), op(25, [from(l, 0)]),
        op(25, [from(l, 0)]), op(MOV, [to(oC, 0), from(r, 0)]), op(28, []), op(30, [from(l, 0)]),
        op(ADD, [to(r, 0), from(r, 0), from(c, 1)]), op(28, [])]), [FULL, 64, 32, FULL]],
    ['callnz by b0, set, and b1, not', PLAIN, pixel3(op=>[op(MOV, [to(r, 0), from(c, 0)]),
        op(26, [from(l, 0), from(b, 0)]), op(26, [from(l, 1), from(b, 1)]),
        op(MOV, [to(oC, 0), from(r, 0)]), op(28, []),
        op(30, [from(l, 0)]), op(ADD, [to(r, 0), from(r, 0), from(c, 2)]), op(28, []),
        op(30, [from(l, 1)]), op(MOV, [to(r, 0), from(c, 3)]), op(28, [])]), [HALF, 191, 32, FULL]],
    ['a call in a call', PLAIN, pixel3(op=>[op(MOV, [to(r, 0), from(c, 0)]), op(25, [from(l, 1)]),
        op(MOV, [to(oC, 0), from(r, 0)]), op(28, []),
        op(30, [from(l, 0)]), op(ADD, [to(r, 0), from(r, 0), from(c, 1)]), op(28, []),
        op(30, [from(l, 1)]), op(25, [from(l, 0)]), op(ADD, [to(r, 0), from(r, 0), from(c, 2)]),
        op(28, [])]), [191, 191, 32, FULL]],
    // b0 is set and b1 is not; i0 goes round twice. Each that is left adds no more after it.
    ['ret in an if', PLAIN, pixel3(op=>[op(MOV, [to(r, 0), from(c, 0)]), op(25, [from(l, 0)]),
        op(25, [from(l, 1)]), op(MOV, [to(oC, 0), from(r, 0)]), op(28, []),
        op(30, [from(l, 0)]), op(40, [from(b, 0)]), op(28, []), op(43, []),
        op(ADD, [to(r, 0), from(r, 0), from(c, 1)]), op(28, []),
        op(30, [from(l, 1)]), op(40, [from(b, 1)]), op(28, []), op(43, []),
        op(ADD, [to(r, 0), from(r, 0), from(c, 2)]), op(28, [])]), [HALF, 191, 32, FULL]],
    ['ret in an if of a rep, past both', PLAIN, pixel3(op=>[op(MOV, [to(r, 0), from(c, 0)]),
        op(25, [from(l, 0)]), op(MOV, [to(oC, 0), from(r, 0)]), op(28, []),
        op(30, [from(l, 0)]), op(38, [from(i, 0)]), op(ADD, [to(r, 0), from(r, 0), from(c, 1)]),
        op(40, [from(b, 0)]), op(28, []), op(43, []), op(39, []),
        op(ADD, [to(r, 0), from(r, 0), from(c, 2)]), op(28, [])]), [191, 64, 32, FULL]],
    ['the program left in an if', PLAIN, pixel3(op=>[op(MOV, [to(oC, 0), from(c, 0)]),
        op(40, [from(b, 0)]), op(28, []), op(43, []), op(MOV, [to(oC, 0), from(c, 3)]),
        op(28, [])]), [HALF, 64, 32, FULL]],
    ['v[aL], the sum of two', passing(op=>[op(DCL, [as(TEXCOORD), to(o, 1)]),
        op(DCL, [as(TEXCOORD, 1), to(o, 2)]), op(MOV, [to(o, 1), from(c, 0)]),
        op(MOV, [to(o, 2), from(c, 1)])]), pixel3(op=>[op(DCL, [as(TEXCOORD, 1), to(v, 1)]),
        op(MOV, [to(r, 0), from(c, 2)]), op(27, [from(aL, 0), from(i, 0)]),
        op(ADD, [to(r, 0), from(r, 0), indexed(from(v, 0), from(aL, 0))]), op(29, []),
        op(MOV, [to(oC, 0), from(r, 0)])]), [191, 191, 32, FULL]],
    ['o[aL], each another constant', passing(op=>[op(DCL, [as(TEXCOORD), to(o, 1)]),
        op(DCL, [as(TEXCOORD, 1), to(o, 2)]), op(27, [from(aL, 0), from(i, 0)]),
        op(MOV, [indexed(to(o, 1), from(aL, 0)), indexed(from(c, 0), from(aL, 0))]), op(29, [])]),
    pixel3(op=>[op(DCL, [as(TEXCOORD, 1), to(v, 1)]),
        op(ADD, [to(oC, 0), from(v, 0), from(v, 1)])]), [191, 64, 32, FULL]],
    ['o[a0.x]', passing(op=>[op(DCL, [as(TEXCOORD), to(o, 1)]),
        op(DCL, [as(TEXCOORD, 1), to(o, 2)]), op(MOV, [to(o, 1), from(c, 3)]),
        op(46, [to(a, 0), from(c, 0, 0xff)]),
        op(MOV, [indexed(to(o, 1), from(a, 0, 0)), from(c, 0)])]),
    pixel3(op=>[op(DCL, [as(TEXCOORD, 1), to(v, 1)]), op(MOV, [to(oC, 0), from(v, 1)])]),
    [HALF, 64, 32, FULL]],
    ['TEXCOORD8, TEXCOORD9 and COLOR2', passing(op=>[op(DCL, [as(TEXCOORD, 8), to(o, 1)]),
        op(DCL, [as(TEXCOORD, 9), to(o, 2)]), op(DCL, [as(COLOR, 2), to(o, 3)]),
        op(MOV, [to(o, 1), from(c, 0)]), op(MOV, [to(o, 2), from(c, 1)]),
        op(MOV, [to(o, 3), from(c, 2)])]),
    shader('ps', 3, 0, op=>[op(DCL, [as(TEXCOORD, 8), to(v, 0)]),
        op(DCL, [as(TEXCOORD, 9), to(v, 1)]), op(DCL, [as(COLOR, 2), to(v, 2)]),
        op(ADD, [to(r, 0), from(v, 0), from(v, 1)]), op(ADD, [to(oC, 0), from(r, 0), from(v, 2)])]),
    [191, 191, 32, FULL]],
    ['two semantics in one output', passing(op=>[op(DCL, [as(TEXCOORD, 1), to(o, 1, XY)]),
        op(DCL, [as(TEXCOORD, 2), to(o, 1, ZW)]), op(MOV, [to(o, 1), from(c, 0)])]),
    shader('ps', 3, 0, op=>[op(DCL, [as(TEXCOORD, 1), to(v, 0, XY)]),
        op(DCL, [as(TEXCOORD, 2), to(v, 1, ZW)]), op(MOV, [to(r, 0, XY), from(v, 0)]),
        op(MOV, [to(r, 0, ZW), from(v, 1)]), op(MOV, [to(oC, 0), from(r, 0)])]),
    [HALF, 64, 32, FULL]],
    ['two semantics in one input', passing(op=>[op(DCL, [as(TEXCOORD, 1), to(o, 1)]),
        op(DCL, [as(TEXCOORD, 2), to(o, 2)]), op(MOV, [to(o, 1), from(c, 0)]),
        op(MOV, [to(o, 2), from(c, 3, 0xa4)]), op(MOV, [to(o, 2, 8), from(c, 0)])]),
    shader('ps', 3, 0, op=>[op(DCL, [as(TEXCOORD, 1), to(v, 0, XY)]),
        op(DCL, [as(TEXCOORD, 2), to(v, 0, ZW)]), op(MOV, [to(oC, 0), from(v, 0)])]),
    [HALF, 64, 191, FULL]],
    ['texld r0, c1, s0.zyxw', PLAIN, pixel3(op=>[op(DCL, [SAMPLER_2D, to(s, 0)]),
        op(66, [to(r, 0), from(c, 1), from(s, 0, 0xc6)]), op(MOV, [to(oC, 0), from(r, 0)])]),
    [HALF, 0, 64, FULL]],
    // The predicate is of c0 > c1: of its first three lanes, and r0 is below zero in them.
    ['(p0) texkill, where it is set', PLAIN, pixel3(op=>[
        op(94, [to(p, 0), from(c, 0), from(c, 1)], 1),
        op(MOV, [to(r, 0), from(c, 0, 0xe4, 1)]), op(65, [to(r, 0)], 0, from(p, 0)),
        op(MOV, [to(oC, 0), from(c, 0)])]), CLEARED],
    ['(!p0) texkill, where it is set', PLAIN, pixel3(op=>[
        op(94, [to(p, 0), from(c, 0), from(c, 1)], 1),
        op(MOV, [to(r, 0), from(c, 0, 0xe4, 1)]), op(65, [to(r, 0)], 0, from(p, 0, 0xe4, 13)),
        op(MOV, [to(oC, 0), from(c, 0)])]), [HALF, 64, 32, FULL]],
    // What an instruction has no number for, of numbers written in the shader: each saturated.
    ...[['rcp', 6, 0, 1], ['rcp', 6, -1, 0], ['rsq', 7, 0, 1], ['rsq', 7, -1, 1],
        ['log', 15, 0, 0], ['log', 15, -1, 0], ['log', 15, 1e38, 1], ['exp', 14, 1e38, 1],
        ['exp', 14, -1e38, 0], ['mul', 5, 1e38, 1], ['add', 2, 3e38, 1]].flatMap(
        ([name, opcode, value, answer])=>[2, 3].map(major=>/** @type {any} */ ([
            `ps_${major}_0: ${name}_sat of def ${value}`, major === 2 ? OLDER : PLAIN,
            shader('ps', major, 0, op=>[
                op(81, [to(c, 9), Array(4).fill(float(Number(value)))]),
                op(Number(opcode), [to(r, 0, 15, 1), ...Array(Number(opcode) < 6 ? 2 : 1)
                    .fill(from(c, 9, Number(opcode) < 6 ? 0xe4 : 0))]),
                op(MOV, [to(oC, 0), from(r, 0)])]), Array(4).fill(Number(answer) * FULL)]))),
    ['rcp of an input no vertex shader writes', PLAIN, shader('ps', 3, 0, op=>[
        op(DCL, [as(TEXCOORD, 5), to(v, 3)]), op(6, [to(r, 1), from(v, 3, 0)]),
        op(MOV, [to(oC, 0), from(c, 0)])]), [HALF, 64, 32, FULL]],
    ['ps_3_sw', PLAIN, shader('ps', 3, 255, op=>[op(MOV, [to(oC, 0), from(c, 0)])]),
        [HALF, 64, 32, FULL]],
];

/** Every text there can be, as the GPU takes it. @param {[string, string][]} texts */
export async function compiled(texts){
    const gpu = await (await /** @type {any} */ (navigator).gpu.requestAdapter()).requestDevice();
    /** @type {string[]} */
    const failures = [];
    for (const [name, code] of texts)
    {
        gpu.pushErrorScope('validation');
        const { messages } = await gpu.createShaderModule({ code }).getCompilationInfo();
        const error = await gpu.popErrorScope();
        const why = messages.find((/** @type {any} */ one)=>one.type === 'error') ?? error;
        why && failures.push(`${name}: ${why.message}`);
    }
    return failures;
}

const [LAYOUT, BUFFER, TEXTURE] = [901, 902, 903];
/** Draws each picture, and a texel of each format and a vertex of each type. */
export async function run(){
    const adapter = await /** @type {any} */ (navigator).gpu.requestAdapter();
    const gpu = await adapter.requestDevice({ requiredLimits: {
        maxInterStageShaderVariables: adapter.limits.maxInterStageShaderVariables } });
    const module = await WebAssembly.compile(await (await fetch('/d3d9.wasm')).arrayBuffer());
    const all = drawing(gpu, module);
    const carrying = [[-1, -1], [-1, 3], [3, -1]].map(([x, y])=>
        [...new Uint8Array(Float32Array.of(x, y, 0.5, 1, ...CARRIED).buffer)]);
    for (const [name, vertex, pixel, want] of PICTURES)
    {
        await all.shown(name, { vertex, vertices: carrying, want, make: probe=>{
            probe.createPixelShader(2, pixel);
            probe.createTexture(TEXTURE, 4, 1, 1, 0, 21, 1);
            probe.uploadTexture(TEXTURE, 0, new Uint8Array(Uint32Array.from(TEXELS).buffer), 16, 0);
            return [record('SetPixelShader', 2),
                // ps_1_4 reads the stage of the register it writes.
                record('SetTexture', 0, TEXTURE), record('SetTexture', 1, TEXTURE),
                ...['Vertex', 'Pixel'].flatMap(stage=>[
                    record(`Set${stage}ShaderConstantF`, 0, 0, 4, ...CONSTANTS.flat().map(float)),
                    record(`Set${stage}ShaderConstantI`, 0, 0, 1, 2, 0, 1, 0),
                    record(`Set${stage}ShaderConstantB`, 0, 0, 2, 1, 0)])];
        } });
    }
    await reads(all.shown);
    await draws(all.shown);
    return all.figures;
}

/**
 * @typedef {{ vertex: Uint32Array, vertices: number[][], want: number[], type?: number,
 *     near?: number, first?: number[],
 *     make: (probe: any) => number[][], draw?: number[] }} Picture  `vertices`: three of the same
 *     length, their place in the first 16 bytes and a TEXCOORD0 of `type` after it; `make`: makes
 *     what the draw reads and answers the records that bind it; `draw`: in place of the triangle's,
 *     and `first` in place of the frame's Clear;
 *     `want`: rgba in bytes, and how `near`
 */
/** A target drawn into a picture at a time, by the core. @param {any} gpu @param {any} module */
function drawing(gpu, module){
    const figures = { failures: /** @type {string[]} */ ([]), drawn: 0 };
    const WIDTH = 4;
    const { failures } = figures;
    /** @param {string} name @param {Picture} picture */
    const shown = async(name, { vertex, vertices, want, type = 3, near = 1, make,
        first = record('Clear', 0, 0, 1, 0xcc336699, float(1), 0),
        draw = record('DrawPrimitive', 4, 0, 1) })=>
    {
        gpu.pushErrorScope('validation');
        const probe = createProbeSync(gpu, module, WIDTH, WIDTH, {});
        try
        {
            probe.createVertexShader(1, vertex);
            probe.createVertexDeclaration(LAYOUT, new Uint8Array(Uint32Array.from(type < 0
                ? [0, 3] : [0, 3, 16 << 16, type | 5 << 16]).buffer));
            const stride = vertices[0].length;
            probe.createVertexBuffer(BUFFER, 3 * stride, 8, 0, 0);
            probe.lock(BUFFER).set(vertices.flat());
            probe.unlock(BUFFER);
            const made = make(probe);
            const calls = [record('BeginScene'), first,
                record('SetRenderState', 22, 1), record('SetRenderState', 7, 0),
                record('SetVertexDeclaration', LAYOUT),
                record('SetStreamSource', 0, BUFFER, 0, stride), record('SetVertexShader', 1),
                ...made, draw, record('EndScene')];
            const words = Uint32Array.from(calls.flat());
            probe.input.set(new Uint8Array(words.buffer));
            probe.replay(words.byteLength);
            const picture = probe.flush();
            const back = gpu.createBuffer({ size: 256 * WIDTH, usage: 9 });
            const encoder = gpu.createCommandEncoder();
            encoder.copyTextureToBuffer({ texture: picture }, { buffer: back, bytesPerRow: 256 },
                [WIDTH, WIDTH]);
            gpu.queue.submit([encoder.finish()]);
            await back.mapAsync(1);
            const [blue, green, red, alpha] = new Uint8Array(back.getMappedRange(), 256 + 4, 4);
            const got = picture.format.startsWith('bgra') ? [red, green, blue, alpha]
                : [blue, green, red, alpha];
            got.some((n, k)=>Math.abs(n - want[k]) > near)
                && failures.push(`${name}: drew ${got}, and by the specification ${want}`);
            figures.drawn++;
        }
        catch (e){
            failures.push(`${name}: ${/** @type {Error} */ (e).message}`);
        }
        probe.destroy();
        const error = await gpu.popErrorScope();
        error && failures.push(`${name}: ${error.message}`);
    };
    return { figures, shown };
}
