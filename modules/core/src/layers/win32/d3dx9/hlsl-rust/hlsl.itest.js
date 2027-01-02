/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { findConstantTable, parseConstantTable } from '../constants.js';
import { decode, execute } from '../d3d9-machine.fixture.js';
import { compileShader, withLineMarkers } from '../hlsl-compile.js';
import { generator, runGate, ulps } from '../hlsl-gate.fixture.js';
import { HlslError, tokenize } from '../hlsl-lexer.js';
import { parse } from '../hlsl-parser.js';
import { check } from '../hlsl-check.js';
import { profileOf, versionTokenOf } from '../hlsl-ir.js';
import { lower } from '../hlsl-lower.js';
import { OPCODES } from '../hlsl-encode.js';
import { coalesceMoves, forwardOutputs, fuseMultiplyAdd, numberValues, prune }
    from '../hlsl-backend.js';
import { preprocessTracked } from '../preprocess.js';
import { latin1 } from '../source.js';
import { createHlsl } from './hlsl.js';
import { HLSL_32, HLSL_64, SOURCE_SHA256 } from './hlsl.bytes.js';

const HIGH = 2 ** 32;
const SOURCE = 17;
const PROFILE = 4100;
const ENTRY = PROFILE + 64;
const WORK = ENTRY + 67;
const OUT = WORK + (1 << 20) + 17;
const CAPACITY = 1 << 18;
const SIZE = OUT + CAPACITY + 12;

/** @typedef {Awaited<ReturnType<typeof createMemory>>} Run */
/** @typedef {[number, number, number]} Span */
/** @typedef {import('../hlsl-compile.js').CompileResult} Reference */
/** @typedef {import('../hlsl-compile.js').CompileOptions} Options */
/** @typedef {ReturnType<typeof createHlsl>['layout']} Layout */
/** @typedef {{ source: string, profile: string, entry?: string, flags?: number }} Case */

/** @param {number} at @param {number} n @returns {Span} */
function span(at, n){
    return [at >>> 0, Math.floor(at / HIGH), n];
}

/** @param {string} s */
const bytes = s=>Uint8Array.from([...s], c=>c.charCodeAt(0));

/** @param {Uint8Array} body */
const fields = body=>new DataView(body.buffer, body.byteOffset, body.length);

/** @param {Uint8Array} body @param {Layout} f */
function reply(body, f){
    const data = fields(body);
    /** @param {number} at */
    const get = at=>data.getUint32(at, true);
    /** @param {number} i */
    const text = i=>{
        const t = get(f.TOKENS) + i * f.TOKEN;
        return [get(t + f.START), get(t + f.SIZE)];
    };
    return { body, f, get, data, text };
}

/** @typedef {ReturnType<typeof reply>} Reply */

/** @param {Reply} r @param {string} source */
async function stream({ f, data, get, text }, source){
    const result = await preprocessTracked(source);
    if ('error' in result)
    {
        assert.fail(result.error);
    }
    const input = withLineMarkers(result.text, result.origins);
    let list;
    try
    {
        list = tokenize(input).tokens;
    }
    catch (e){
        assert.ok(e instanceof HlslError);
        assert.equal(get(f.OK), 0);
        return;
    }
    const kinds = [f.EOF, f.IDENT, f.INT, f.FLOAT, f.PUNCT, f.STRING];
    assert.equal(get(f.COUNT), list.length, source);
    for (const [i, token] of list.entries())
    {
        const t = get(f.TOKENS) + i * f.TOKEN;
        const [start, length] = text(i);
        assert.ok(start + length <= source.length);
        const type = ['eof', 'ident', 'int', 'float', 'punct', 'string'];
        assert.deepEqual([get(t + f.KIND), source.slice(start, start + length),
            get(t + f.LINE), get(t + f.COLUMN), data.getFloat64(t + f.VALUE, true),
            get(t + f.SUFFIX)], [kinds[type.indexOf(token.type)], token.text, token.pos.line,
            token.pos.col, token.value, token.suffix.charCodeAt(0) || 0], source);
    }
}

/**
 * Check the typed interface and reflection independently of the instruction stream.
 * @param {Reply} r @param {string} source @param {NonNullable<Reference['info']>} info
 */
function symbols({ get, text, f }, source, info){
    const rows = Array.from({ length: get(f.NAMES) }, (_, i)=>get(f.SYMBOLS) + i * f.SYMBOL);
    /** @param {number} at */
    const name = at=>{
        const [start, length] = text(get(at + f.NAME));
        return (get(at + f.ROLE) === f.PARAM ? '$' : '') + source.slice(start, start + length);
    };
    /** @param {number} at */
    const semantic = at=>[get(at + f.USAGE), get(at + f.INDEX), get(at + f.WIDTH),
        get(at + f.REGISTER), get(at + f.MASK)];
    const inputs = rows.filter(r=>get(r + f.ROLE) === f.INPUT && get(r + f.FILE) !== 0
        && get(r + f.FILE) !== 17);
    assert.deepEqual(inputs.map(r=>[...semantic(r), get(r + f.FILE), get(r + f.CENTROID)]),
        info.inputs.map(i=>[i.usage, i.index, i.width, i.reg, i.used ?? 0,
            i.file === 't' ? 3 : 1, Number(i.centroid ?? false)]), source);
    assert.deepEqual(rows.filter(r=>get(r + f.ROLE) === f.OUTPUT).map(semantic),
        info.outputs.map(o=>[o.usage, o.index, o.width, o.reg, o.written]), source);
    assert.deepEqual(rows.filter(r=>[2, 10].includes(get(r + f.FILE))).map(r=>[name(r),
        get(r + f.REGISTER), get(r + f.CLASS), get(r + f.TYPE), get(r + f.ROWS),
        get(r + f.WIDTH)]), info.constants.map(c=>[c.name, c.index, c.type.cls,
        c.type.type, c.type.rows, c.type.cols]), source);
}

/**
 * Compare the optimized virtual program for shaders without literal packing or port copies.
 * @param {Reply} r @param {string} source @param {Options} options
 */
function instructions({ get, f }, source, options){
    const profile = profileOf(options.profile);
    assert.ok(profile);
    const { module, diagnostics: issues } = check(parse(source), { entry: 'main' });
    assert.deepEqual(issues, []);
    const entry = module.findFunction('main');
    assert.ok(entry);
    const { ir } = lower(module, entry, profile);
    const numbered = prune(numberValues(prune(ir.instrs), profile));
    const list = forwardOutputs(coalesceMoves(fuseMultiplyAdd(numbered, profile)));
    assert.equal(get(f.INSTRUCTIONS), list.length);
    for (const [index, ins] of list.entries())
    {
        const at = get(f.IR) + f.INSTRUCTION * index;
        const opcode = OPCODES[/** @type {keyof typeof OPCODES} */ (ins.op)];
        assert.equal(get(at + f.OP), opcode.code);
        assert.ok(ins.dest.kind === 'reg' || ins.dest.kind === 'out');
        assert.equal(get(at + f.WRITE), ins.dest.mask);
        assert.equal(get(at + f.FLAGS), ins.sat ? 1 << 20 : 0);
        const dest = get(at + f.DEST);
        if (ins.dest.kind === 'reg')
        {
            assert.equal(dest, ins.dest.reg.id);
        }
        else
        {
            assert.equal(dest >>> 31, 1);
            const s = get(f.SYMBOLS) + (dest & 0x7fffffff) * f.SYMBOL;
            assert.equal(get(s + f.ROLE), f.OUTPUT);
        }
        for (const [k, src] of ins.srcs.entries())
        {
            const p = at + f.SOURCES + k * f.OPERAND;
            assert.ok(src.kind === 'input' || src.kind === 'reg' || src.kind === 'const');
            const kind = src.kind === 'reg' ? f.TEMP : src.kind === 'input'
                ? f.ATTRIBUTE : f.UNIFORM;
            assert.equal(get(p + f.ORIGIN), kind);
            const id = get(p + f.ID);
            if (src.kind === 'reg')
            {
                assert.equal(id, src.reg.id);
            }
            else
            {
                const s = get(f.SYMBOLS) + id * f.SYMBOL;
                assert.equal(get(s + f.ROLE), src.kind === 'input' ? f.INPUT : f.GLOBAL);
            }
            assert.equal(get(p + f.LANES), src.swz.length);
            assert.equal(get(p + f.MODIFIER), src.neg ? 1 : 0);
            assert.equal(get(p + f.OFFSET), src.kind === 'const' ? src.offset : 0);
            for (let j = 0; j < 4; j++)
            {
                assert.equal(get(p + f.SELECT) >>> (j * 2) & 3,
                    src.swz[Math.min(j, src.swz.length - 1)]);
            }
        }
    }
}

/** @param {Reply} r @param {Case} item @param {Reference} js */
async function compare(r, item, js){
    const { source, profile } = item;
    const { body, data, get, f } = r;
    assert.equal(js.brokeOff, undefined, js.messages);
    assert.equal(get(f.ABI), f.VERSION);
    assert.equal(get(f.TOTAL), body.length);
    assert.equal(get(f.OK), Number(js.ok), source);
    const start = get(f.MESSAGES);
    assert.equal(start, f.HEADER);
    assert.equal(get(f.LENGTH), js.messages.length);
    assert.deepEqual(body.slice(start, start + get(f.LENGTH) + 1), bytes(js.messages + '\0'));
    assert.equal(latin1(body.subarray(start, start + get(f.LENGTH) + 1)), js.messages + '\0',
        source);
    const target = profileOf(profile);
    assert.equal(get(f.TARGET), target ? versionTokenOf(target) : 0);
    if (target)
    {
        await stream(r, source);
    }
    else
    {
        assert.equal(get(f.COUNT), 0);
    }
    if (!js.ok)
    {
        for (const key of [f.SYMBOLS, f.NAMES, f.IR, f.INSTRUCTIONS, f.SHADER, f.WORDS,
            f.CTAB, f.TABLE_BYTES])
        {
            assert.equal(get(key), 0);
        }
        assert.equal(js.info, null);
        assert.equal(js.constantTable, null);
        assert.equal(js.tokens, null);
        return null;
    }
    assert.ok(js.info && js.tokens && js.constantTable);
    const at = get(f.SHADER);
    const count = get(f.WORDS);
    assert.equal(at + count * 4, body.length);
    const tokens = Uint32Array.from({ length: count }, (_, i)=>get(at + 4 * i));
    assert.deepEqual(tokens, js.tokens, profile + ' ' + source);
    const where = findConstantTable(get, at);
    assert.ok(where);
    assert.deepEqual(where, { at: get(f.CTAB), size: get(f.TABLE_BYTES), version: tokens[0] });
    assert.deepEqual(body.slice(where.at, where.at + where.size), js.constantTable);
    const block = new DataView(data.buffer, data.byteOffset + where.at, where.size);
    const table = parseConstantTable(block, 0);
    assert.deepEqual(table, parseConstantTable(fields(js.constantTable), 0));
    assert.equal(table.version, tokens[0]);
    assert.deepEqual(table.constants.map(c=>[c.name, c.index]),
        js.info.constants.map(c=>[c.name, c.index]));
    symbols(r, source, js.info);
    return tokens;
}

/** @param {Run} run @param {number} base */
function harness(run, base){
    const { kernel, layout: f } = createHlsl(run);
    const all = new Uint8Array(run.memory.buffer, base, SIZE);
    all.fill(0xbb);
    all.fill(0, WORK, OUT - 17);

    /** @param {Case} item @param {number} [from] */
    function prepare(item, from = base + SOURCE){
        const { source, profile, entry = '', flags = 0 } = item;
        assert.ok(source.length < PROFILE - SOURCE && profile.length < ENTRY - PROFILE);
        assert.ok(entry.length < WORK - ENTRY);
        const work = kernel.work_bytes(source.length);
        assert.ok(work > 0 && work <= OUT - WORK - 17);
        const input = new Uint8Array(all.buffer, from, source.length);
        input.set(bytes(source));
        all.set(bytes(profile), PROFILE);
        all.set(bytes(entry), ENTRY);
        all.fill(0xa6, OUT, OUT + CAPACITY);
        const src = span(from, source.length);
        const room = span(base + WORK, work);
        const output = span(base + OUT, CAPACITY);
        const target = span(base + PROFILE, profile.length);
        const name = span(base + ENTRY, entry.length);
        /**
         * @param {Partial<{ s: Span, t: Span, e: Span, w: Span, o: Span, n: number }>} [options]
         */
        const call = ({ s = src, t = target, e = name, w = room, o = output,
            n = source.length } = {})=>kernel.compile(...s, n, ...t, ...e, flags, ...w, ...o);
        // cold: one fixture with stable grants for retries of the same shader.
        return { work, input, call };
    }

    /** @param {number} why @param {() => number} call */
    function unchanged(why, call){
        const before = all.slice();
        for (let turn = 0; turn < 2; turn++)
        {
            assert.equal(call(), why);
            assert.deepEqual(all, before);
        }
    }

    /** @param {Case} item @param {boolean} [ok] @param {number} [from] */
    async function shader(item, ok = true, from = base + SOURCE){
        const { source, ...options } = item;
        const js = await compileShader(source, options);
        assert.equal(js.ok, ok, source + '\n' + js.messages);
        const { call, work, input } = prepare(item, from);
        const before = all.slice();
        if (input.length)
        {
            assert.equal(call({ s: span(from, input.length - 1) }), f.NEED_INPUT);
            assert.deepEqual(all, before);
        }
        assert.equal(call({ w: span(base + WORK, work - 1) }), f.NEED_WORK);
        assert.deepEqual(all, before);
        const ask = call({ o: [0, 0, 0] });
        assert.ok(ask >= f.HEADER && ask <= CAPACITY,
            options.profile + ' ' + source + ' returned ' + ask);
        assert.deepEqual(all, before);
        assert.equal(call({ o: span(base + OUT, ask - 1) }), ask);
        assert.deepEqual(all, before);
        assert.equal(call({ o: span(base + OUT, ask) }), f.DONE);
        const result = all.slice(OUT, OUT + ask);
        before.set(result, OUT);
        assert.deepEqual(all, before);
        all.fill(0x24, OUT, OUT + ask);
        assert.equal(call(), f.DONE);
        assert.deepEqual(all, before);
        assert.deepEqual(input, bytes(source));
        const r = reply(result, f);
        const tokens = await compare(r, item, js);
        return { r, tokens };
    }

    async function refusals(){
        const item = { source: 'float4 f() : COLOR { return 1; }', profile: 'ps_3_0', entry: 'f' };
        const { call, work } = prepare(item);
        assert.equal(kernel.work_bytes(f.MAX_SOURCE + 1), 0);
        assert.equal(kernel.work_bytes(-1), 0);
        unchanged(f.LIMIT, ()=>call({ n: -1 }));
        unchanged(f.NEED_INPUT, ()=>call({ s: [0, 0, 0] }));
        unchanged(f.NEED_WORK, ()=>call({ w: [0, 0, 0] }));
        unchanged(f.BAD_SPAN, ()=>call({ s: [0, 0, 1] }));
        unchanged(f.BAD_SPAN, ()=>call({ t: [-1, -1, 4] }));
        unchanged(f.BAD_SPAN, ()=>call({ e: [0, 0, 3] }));
        unchanged(f.BAD_SPAN, ()=>call({ w: [-1, -1, work] }));
        unchanged(f.BAD_SPAN, ()=>call({ o: span(all.buffer.byteLength - 7, 8) }));
        unchanged(f.BAD_SPAN, ()=>call({ o: span(base + WORK + work - 1, 1) }));
        unchanged(f.BAD_SPAN, ()=>call({ o: span(base + SOURCE + item.source.length - 1, 4) }));
        unchanged(f.BAD_SPAN, ()=>call({ o: span(base + ENTRY, 256) }));
        unchanged(f.BAD_SPAN, ()=>call({ t: span(base + WORK, 6) }));
        unchanged(f.BAD_SPAN, ()=>call({ s: span(base + SOURCE, WORK - SOURCE + 1) }));
        unchanged(f.BAD_SPAN, ()=>call({ e: span(base + OUT + CAPACITY - 1, 1) }));
        unchanged(f.BAD_SPAN, ()=>call({ w: span(base + PROFILE, work) }));
        unchanged(f.BAD_SPAN, ()=>call({ o: span(base + PROFILE + item.profile.length - 1, 1) }));
        if (f.ADDRESS_BYTES === 4)
        {
            unchanged(f.BAD_SPAN, ()=>call({ s: [base + SOURCE, 1, item.source.length] }));
            unchanged(f.BAD_SPAN, ()=>call({ o: [base + OUT, 1, CAPACITY] }));
        }
        all[WORK + work - 1] = 3;
        unchanged(f.DIRTY, ()=>call());
        all[WORK + work - 1] = 0;
        assert.equal(call(), f.DONE);
        for (const source of ['#include "a"\n', 'float4 f():COLOR { while(true){} return 0; }',
            'float4 f():COLOR { return sin(1); }',
            'float4 f():COLOR { float x = x; return x; }',
            'float g(float x){return g(x);} float4 f():COLOR {return g(1);}',
            'float4 f():COLOR {float4 x=0; x.xx=float2(1,2); return x;}',
            'int n; float4 f():COLOR {float x=0; for(int j=0;j<n;j++){break;} return x;}'])
        {
            const refused = prepare({ ...item, source });
            unchanged(f.UNSUPPORTED, ()=>refused.call());
        }
        const deep = prepare({ ...item, source: 'float4 f():COLOR { return '
            + '('.repeat(80) + '1' + ')'.repeat(80) + '; }' });
        unchanged(f.LIMIT, ()=>deep.call());
        // The reference dereferences an absent physical register on this path.
        // An internal stack trace isn't a shader diagnostic.
        for (const semantic of ['POSITION', 'TEXCOORD8'])
        {
            const source = 'float4 f(float4 p:' + semantic + '):COLOR { return p; }';
            await shader({ ...item, source });
            const legacy = { ...item, source, profile: 'ps_2_0' };
            const js = await compileShader(source, legacy);
            assert.equal(js.brokeOff, true);
            assert.match(js.messages, /^error X0000: internal compiler error/);
            const broken = prepare(legacy);
            unchanged(f.UNSUPPORTED, ()=>broken.call());
        }
    }
    // cold: one test harness per Cellar memory.
    return { f, shader, refusals };
}

/** @typedef {ReturnType<typeof harness>} Harness */

const VERTEX = ['vs_1_1', 'vs_2_0', 'vs_2_a', 'vs_3_0'];
const PIXEL = ['ps_2_0', 'ps_2_a', 'ps_2_b', 'ps_3_0'];
const LEGACY = ['ps_1_1', 'ps_1_2', 'ps_1_3', 'ps_1_4'];

/** Examples from hlsl-compile.test.js and hlsl-gate.test.js. @param {Harness} h */
async function corpus(h){
    const modulate = 'sampler2D S : register(s0);\n'
        + 'float4 main(float2 uv : TEXCOORD0, float4 c : COLOR0) : COLOR0 '
        + '{ return tex2D(S, uv) * c; }';
    const blend = 'sampler2D A; sampler2D B; float4 Tint;\n'
        + 'float4 main(float2 t0 : TEXCOORD0, float2 t1 : TEXCOORD1, float4 c : COLOR0) : COLOR0'
        + '{ float4 a = tex2D(A, t0); float4 b = tex2D(B, t1); return lerp(a, b, c.a) * Tint; }';
    for (const profile of [...LEGACY, ...PIXEL])
    {
        for (const source of [modulate, blend])
        {
            const { tokens } = await h.shader({ source, profile });
            const gate = await runGate(source, profile, { trials: 6, seed: 3199, ulp: 4,
                absolute: 2e-6, range: { lo: 0.05, hi: 0.95 } });
            assert.equal(gate.trials, 6);
            assert.deepEqual(tokens, gate.tokens);
        }
    }
    for (const profile of LEGACY)
    {
        await h.shader({ profile, source: 'float4 main(float4 c : COLOR0) : COLOR0'
            + '{ return c * 3.3333333; }' });
        await h.shader({ profile, source: 'float4 main(float4 c : COLOR0) : COLOR0'
            + '{ return c * 0.5; }' });
        const colour = [0.25, 0.5, 0.75, 1];
        const rotated = profile === 'ps_1_4' ? 'c.gbra' : 'float4(c.bbb, 1)';
        for (const expression of ['c.r', 'c.g', 'c.a', rotated])
        {
            const source = 'float4 main(float4 c : COLOR0) : COLOR0 { return '
                + expression + '; }';
            const { tokens } = await h.shader({ profile, source });
            assert.ok(tokens);
            const value = execute(decode(tokens), { inputs: { v: [colour] } });
            const expected = expression === rotated ? (profile === 'ps_1_4'
                ? [0.5, 0.75, 0.25, 1] : [0.75, 0.75, 0.75, 1])
                : Array(4).fill(colour['rgba'.indexOf(expression[2])]);
            assert.deepEqual(value.outputs.oC0, expected);
        }
    }
    const projected = 'sampler sam;\n'
        + 'float4 main(float4 at : TEXCOORD0) : COLOR { return tex2Dproj(sam, at); }';
    const projection = await h.shader({ profile: 'ps_1_4', source: projected });
    assert.ok(projection.tokens);
    const answer = execute(decode(projection.tokens), { inputs: { t: [[0.5, 0.25, 0.75, 2]] },
        sample: (stage, dim, coords)=>[coords[0], coords[1], 0, 1] });
    assert.deepEqual(answer.outputs.oC0, [0.25, 0.125, 0, 1]);
    await h.shader({ profile: 'ps_1_3', source: projected }, false);
    await h.shader({ profile: 'ps_2_0', source: 'float4 Used; float4 Unused;\n'
        + 'float4 main() : COLOR0{ return Used; }' });
    await h.shader({ profile: 'ps_2_0', source: 'sampler2D A; sampler2D B : register(s3); '
        + 'sampler2D C; float4 main(float2 t : TEXCOORD0) : COLOR0 '
        + '{ return tex2D(A, t) + tex2D(B, t) + tex2D(C, t); }' });
    await h.shader({ profile: 'vs_2_0', source: 'float4 A; float4x4 B : register(c10); '
        + 'float C[3]; float4 D; float4 main(float4 p : POSITION) : POSITION '
        + '{ return p * A + mul(p, B) + C[1] + D; }' });
    for (const flags of [0, 8, 16])
    {
        await h.shader({ profile: 'ps_2_0', flags, source: 'float3x4 M;\n'
            + 'float4 main(float3 v : TEXCOORD0) : COLOR0{ return mul(v, M); }' });
    }
    for (const profile of PIXEL)
    {
        const source = 'float4 main(float4 a : TEXCOORD0) : COLOR0 '
            + '{ return saturate(a * 2 - 0.5); }';
        const actual = await h.shader({ source, profile });
        const gate = await runGate(source, profile, { seed: 31, ulp: 0 });
        assert.deepEqual(actual.tokens, gate.tokens);
        const clip = 'float4 main(float4 c : COLOR0) : COLOR0 '
            + '{ clip(c.x - 0.5); return c; }';
        const cut = await h.shader({ source: clip, profile });
        const killed = await runGate(clip, profile, { trials: 32, seed: 137, ulp: 0 });
        assert.ok(killed.killed > 0 && killed.killed < killed.trials);
        assert.deepEqual(cut.tokens, killed.tokens);
        await h.shader({ profile, source: 'struct V { float4 Pos : POSITION; '
            + 'float4 Tex : TEXCOORD0_centroid; };\n'
            + 'float4 main(V In) : COLOR0 { return In.Tex; }' });
    }
    for (const profile of LEGACY)
    {
        const decl = 'sampler2D S;\nstruct V { float4 Pos : POSITION; float2 Tex : TEXCOORD0; };'
            + '\nfloat4 main(V In) : COLOR0 { return ';
        await h.shader({ profile, source: decl + 'tex2D(S, In.Tex); }' });
        await h.shader({ profile, source: decl + 'In.Pos; }' }, false);
    }
    for (const profile of VERTEX)
    {
        await h.shader({ profile, source: 'struct V { float4 Pos : POSITION; '
            + 'float4 Tex : TEXCOORD0_centroid; };\n'
            + 'V main(float4 p : POSITION) { V o; o.Pos = p; o.Tex = p; return o; }' });
        const transform = 'float4x4 g_WorldViewProj : WORLDVIEWPROJECTION;\n'
            + 'struct VS_OUTPUT { float4 Pos : POSITION; float2 Tex : TEXCOORD0; '
            + 'float4 Color : COLOR0; };\n'
            + 'VS_OUTPUT VS(float4 Pos : POSITION, float2 Tex : TEXCOORD0, float4 Color : COLOR0)'
            + '{ VS_OUTPUT Out = (VS_OUTPUT)0; Out.Pos = mul(Pos, g_WorldViewProj); '
            + 'Out.Tex = Tex; Out.Color = Color; return Out; }';
        await h.shader({ profile, source: transform, entry: 'VS' });
        const source = 'float4x4 M; void main(float4 p : POSITION, float4 uv : TEXCOORD0, '
            + 'out float4 pos : POSITION, out float4 o : TEXCOORD0) '
            + '{ pos = mul(p, M); o = uv + pos.xxyy * 0.5; }';
        const actual = await h.shader({ source, profile });
        const gate = await runGate(source, profile, { seed: 55, ulp: 5, absolute: 2e-6 });
        assert.deepEqual(actual.tokens, gate.tokens);
    }
}

/** @param {Harness} h */
async function diagnostics(h){
    const returnOne = 'float4 main() : COLOR0 { return 1; }';
    for (const profile of ['', 'vs_4_0', 'ps_1_0', 'xx_2_0', 'ps_3_7', 'cs_5_0'])
    {
        await h.shader({ source: returnOne, profile }, false);
    }
    await h.shader({ source: returnOne, profile: 'ps_2_0', entry: 'absent' }, false);
    for (const source of ['', 'float4 main() : COLOR0 { return float4(1, 2, 3); }',
        'float4 main() : COLOR0 { float x = y; return 0; }',
        'float4 main(float3 v : TEXCOORD0) : COLOR0 { return mul(v, v, v); }',
        'float4 main() { return 0; }', 'float4 main() : COLOR { return 1 }',
        'float4 main() : COLOR { return 1;', 'void main(){ return 1; }',
        'float4 main() : COLOR { return; }', 'float4 main() : COLOR { }',
        'float4 main() : POSITION { return 1; }', 'float4 main() : WEIRD4 { return 1; }',
        'float4 main(float2 v : TEXCOORD0) : COLOR { return v.z; }',
        'float4 main() : COLOR { return 1.0xyz; }',
        'float4 main() : COLOR { return "missing; }', 'float4 main( : COLOR0 {}',
        '/*\xe9\xf6*/\r\nfloat4 main() : COLOR {\n\t/*\xf8*/ return missing; }',
        'float4 main() : COLOR {\r\n\treturn \xe9; }',
        'float4 main() : COLOR { "\xe5\x91" \x80 }',
        '// \xf1\r\nfloat4 main():COLOR{ return @; }',
        'float4 main(float4 c:COLOR):COLOR { return ddx(c); }',
        'float4 A : register(c2); float4 B : register(c2); '
            + 'float4 main():COLOR { return A + B; }',
        'float4 main(float2 at:VPOS):COLOR { return at.x; }'])
    {
        await h.shader({ source, profile: 'ps_2_0' }, false);
    }
    for (const source of [
        'float4 main(float4 c : COLOR0) : COLOR0 { return sqrt(c); }',
        'float4 main(float4 c : COLOR0) : COLOR0 { return abs(c); }',
        'float4 main(float4 c : COLOR0) : COLOR0 { return c.yzwx; }',
        'float4 main(float4 c : COLOR0) : COLOR0 { clip(c.x - 0.5); return c; }',
        'float4 main(float4 p : POSITION) : COLOR0 { return p; }',
        'float4 main() : COLOR1 { return 1; }',
        'sampler2D S;\nfloat4 main(float2 uv : TEXCOORD0) : COLOR0 '
            + '{ return tex2D(S, uv * 2); }'])
    {
        await h.shader({ source, profile: 'ps_1_1' }, false);
    }
    await h.shader({ profile: 'vs_2_0', source: 'sampler2D S; float4 main(float2 uv:TEXCOORD)'
        + ':POSITION { return tex2D(S, uv); }' }, false);
    await h.shader({ profile: 'vs_1_1', source: 'float4 main():NORMAL { return 1; }' }, false);
    await h.shader({ profile: 'ps_2_0', source: 'float4 main(float4 c:COLOR):COLOR { '
        + 'float x = c; float y = c; return x + y; }' });
    await h.shader({ profile: 'ps_3_0', source: 'float4 Tint = float4(0.25, 0.5, 0.75, 1); '
        + 'float4 main(float4 c:COLOR, uniform float gain):COLOR { return c * Tint * gain; }' });
    await h.shader({ profile: 'ps_2_0', source: 'bool On; int Count;\n'
        + 'float4 main(float4 c : COLOR0) : COLOR0 { return On ? c * Count : c; }' });
    await h.shader({ profile: 'ps_2_0', source: 'float4 Top : register(c35);\n'
        + 'float4 main(float4 c : COLOR0) : COLOR0 { return c + Top; }' });
    const body = Array.from({ length: 70 }, (_, i)=>'r = r * c + ' + i + '.5;').join(' ');
    for (const profile of ['ps_2_0', 'ps_2_b'])
    {
        await h.shader({ profile, source: 'float4 main(float4 c : COLOR0, float4 d : TEXCOORD0)'
            + ' : COLOR0 { float4 r = d; ' + body + ' return r; }' });
    }
}

/**
 * Each product rounds before the sum. Supply raw register values independently of runGate.
 * @param {Uint32Array} tokens @param {string} profile @param {number} factor
 * @param {number} bias @param {() => number} next
 */
function precision(tokens, profile, factor, bias, next){
    const program = decode(tokens);
    for (let trial = 0; trial < 8; trial++)
    {
        const input = Array.from({ length: 4 }, ()=>Math.fround(next() * 4 - 2));
        const result = execute(program, { inputs: { v: [input] } });
        const key = profile.startsWith('ps') ? 'oC0' : profile === 'vs_3_0' ? 'o0' : 'oPos';
        assert.equal(result.killed, false);
        assert.equal(result.written[key], 15);
        for (let j = 0; j < 4; j++)
        {
            const expected = Math.fround(Math.fround(input[j] * factor) + bias);
            assert.equal(ulps(result.outputs[key][j], expected), 0);
        }
    }
}

/** @param {Harness} h @param {number} seed */
async function seeded(h, seed){
    const next = generator(seed);
    for (const profile of [...VERTEX, ...PIXEL])
    {
        const vs = profile.startsWith('vs');
        const sem = vs ? 'POSITION' : 'COLOR0';
        const start = 'float4 main(float4 a:' + sem + '):' + sem + '{ return ';
        for (let trial = 0; trial < 5; trial++)
        {
            const factor = (3 + Math.floor(next() * 11)) / 16;
            const bias = (1 + Math.floor(next() * 5)) / 8;
            const source = start + 'a * ' + factor + ' + ' + bias + '; }';
            const { tokens } = await h.shader({ source, profile });
            assert.ok(tokens);
            precision(tokens, profile, factor, bias, next);
        }
        const variants = ['a.wzyx', 'float4(a.xy, .75h, 1e-1f)', 'a * K + a.zxyw',
            'saturate(a * K + a)', 'min(max(a, K), 1.0)', 'abs(a.yzwx)',
            'float4(a.x + a.y, a.z - a.w, a.xy)', 'frac(a)', 'dot(a, K).xxxx',
            'a.x > 0.5 ? a : K', 'a.x == a.y ? K : a', 'a.x != 0 && a.y < 1 ? a : K'];
        for (let j = 0; j < variants.length; j++)
        {
            const source = 'float4 K : register(c3); ' + start + variants[j] + '; }';
            const { tokens } = await h.shader({ source, profile });
            const gate = await runGate(source, profile, { trials: 4, seed: seed + j, ulp: 3,
                absolute: 2e-6 });
            assert.deepEqual(tokens, gate.tokens);
        }
        for (const expression of ['a * K + a.wzyx', 'min(a, K) * a', 'a + K.wzyx'])
        {
            const source = 'float4 K; ' + start + expression + '; }';
            const item = { source, profile };
            const { r } = await h.shader(item);
            instructions(r, source, item);
        }
        const matrix = 'float4x4 M; ' + start + 'mul(a, M); }';
        for (const flags of [0, 8])
        {
            const { tokens } = await h.shader({ profile, source: matrix, flags });
            const gate = await runGate(matrix, profile, { rowMajor: !!flags, trials: 4,
                seed, ulp: 4, absolute: 2e-6 });
            assert.deepEqual(tokens, gate.tokens);
        }
        const bad = 'unknown' + Math.floor(next() * 10000);
        await h.shader({ profile, source: start + bad + '; }' }, false);
    }
    for (const profile of LEGACY)
    {
        for (let j = 0; j < 4; j++)
        {
            const scale = (1 + Math.floor(next() * 7)) / 8;
            const source = 'float4 main(float4 c:COLOR0):COLOR0 { return c * ' + scale + '; }';
            const { tokens } = await h.shader({ source, profile });
            const gate = await runGate(source, profile, { seed: seed + j, trials: 4,
                range: { lo: 0.05, hi: 0.95 }, ulp: 4, absolute: 2e-6 });
            assert.deepEqual(tokens, gate.tokens);
        }
    }
}

/**
 * Feed the Rust words to the independent machine after the full reference comparison.
 * @param {Harness} h @param {string} source @param {string} [entry]
 */
async function pixelProgram(h, source, entry = 'main'){
    const { tokens } = await h.shader({ source, entry, profile: 'ps_3_0' });
    assert.ok(tokens);
    const program = decode(tokens);
    /** @param {number[]} [input] @param {number[]} [values] */
    return (input = [], values = [])=>{
        const answer = execute(program, { inputs: { v: [input] }, constants: { f: values } });
        assert.equal(answer.killed, false);
        assert.equal(answer.written.oC0, 15);
        return answer.outputs.oC0;
    };
}

/** @param {Harness} h */
async function arithmetic(h){
    const main = 'float4 main():COLOR0 {return ';
    const literals = await pixelProgram(h, main + 'float4(7/2,-7/2,7/2.0,-7/2.0);}');
    assert.deepEqual(literals(), [3, -3, 3.5, -3.5]);
    const mixed = await pixelProgram(h, main
        + 'float4((3*4-5)/2,(-3-4)/2,(float)(7/2),float(7)/2);}');
    assert.deepEqual(mixed(), [3, -3, 3, 3.5]);
    const uniform = await pixelProgram(h, 'int n; ' + main + '(n*2+1)/2;}');
    const cast = await pixelProgram(h, 'float4 main(float4 c:COLOR0):COLOR0 {'
        + 'int j = (int)c.x; j += 1; return j/2; }');
    const real = await pixelProgram(h, 'float4 main(float4 c:COLOR0):COLOR0 {'
        + 'float j = int(c.x); return j/2; }');
    const next = generator(0x7d1f);
    for (let k = 0; k < 18; k++)
    {
        const n = Math.floor(next() * 63) - 31;
        const x = n + (n < 0 ? -0.75 : 0.75);
        const expected = Math.trunc((n * 2 + 1) / 2);
        assert.deepEqual(uniform([], [n, 0, 0, 0]), Array(4).fill(expected));
        assert.deepEqual(cast([x, 0, 0, 0]), Array(4).fill(Math.trunc((n + 1) / 2)));
        assert.deepEqual(real([x, 0, 0, 0]), Array(4).fill(n / 2));
    }
}

/** @param {Harness} h */
async function language(h){
    const main = 'float4 main(float4 c:COLOR0):COLOR0 {';
    const sample = [1, 2, 3, 4];
    const bank = await pixelProgram(h, 'float4 bank[3] : register(c4); '
        + 'float2 bias = float2(0.25, -0.5); float4 unused; '
        + 'float4 shade(float4 v:COLOR0, uniform float gain):COLOR0 '
        + '{ return bank[1].wzyx + v * gain + bias.xyxy; }', 'shade');
    const constants = Array(28).fill(0);
    constants[0] = 2;
    constants[4] = 0.25;
    constants[5] = -0.5;
    constants.splice(20, 4, 10, 20, 30, 40);
    assert.deepEqual(bank(sample, constants), [42.25, 33.5, 26.25, 17.5]);
    const material = await pixelProgram(h, 'struct Material { float4 base; float weight; }; '
        + 'Material M; ' + main + 'return M.base * M.weight + c;}');
    assert.deepEqual(material(sample, [2, 4, 6, 8, 0.5, 0, 0, 0]), [2, 4, 6, 8]);
    const swap = await pixelProgram(h, main + 'float4 r=c; r.xz=r.zx; return r;}');
    assert.deepEqual(swap(sample), [3, 2, 1, 4]);
    const flip = await pixelProgram(h, 'float2 flip(float2 p){return p.yx;} '
        + main + 'return float4(flip(c.xy),flip(c.zw));}');
    assert.deepEqual(flip(sample), [2, 1, 4, 3]);
    const branch = await pixelProgram(h, main + 'float4 v=c; if (c.x>0) v=c.wzyx; return v;}');
    assert.deepEqual(branch(sample), [4, 3, 2, 1]);
    assert.deepEqual(branch([-1, 2, 3, 4]), [-1, 2, 3, 4]);
    const smooth = await pixelProgram(h, main + 'return smoothstep(0.0,1.0,c);}');
    assert.deepEqual(smooth([-1, 0.25, 0.75, 2]), [0, 0.15625, 0.84375, 1]);
    const loop = 'float4 acc=0; int i; for(i=0;i<Limit;i++){ acc=acc*2+c; } return acc;}';
    const repeated = await pixelProgram(h, 'int Limit; ' + main + loop);
    for (const n of [0, 1, 3, 5])
    {
        assert.deepEqual(repeated(sample, [n, 0, 0, 0]), sample.map(x=>x * (2 ** n - 1)));
    }
    const unrolled = await pixelProgram(h, main
        + 'float4 r=0; for(int j=0;j<3;++j) { r+=c; } return r;}');
    assert.deepEqual(unrolled(sample), [3, 6, 9, 12]);
    const packing = /** @type {const} */ ([['row_major', 16], ['column_major', 8]]);
    for (const [mode, flags] of packing)
    {
        const source = '#pragma pack_matrix(' + mode + ')\nfloat4x4 M; '
            + 'float4 main(float4 p:POSITION):POSITION { return mul(p,M); }';
        await h.shader({ profile: 'vs_3_0', source, flags });
    }
    for (const profile of LEGACY)
    {
        await h.shader({ profile, source: main + 'return sqrt(c);}' }, false);
    }
}

for (const wide of [false, true])
{
    test(`D3DX9 HLSL compiler on Cellar memory${wide ? 64 : 32}`, async()=>{
        assert.equal(SOURCE_SHA256, sourceDigest(PARTS.hlsl));
        const build = /** @type {BufferSource} */ (wide ? HLSL_64 : HLSL_32);
        const module = new WebAssembly.Module(build);
        assert.deepEqual(WebAssembly.Module.imports(module).map(i=>i.name),
            ['memory', '__memory_base', '__table_base']);
        const run = await createMemory({ memory: { hot: 128 << 20, reserve: wide ? HIGH : 0 },
            threads: 2, small: 1 << 16 });
        const low = run.place(SIZE + 65536, { name: 'hlsl' });
        const high = wide ? run.place(HIGH, { name: 'hlsl', reaching: true }) : 0;
        try
        {
            assert.equal(run.address, wide ? 'i64' : 'i32');
            const base = (wide ? HIGH : 0) + low;
            if (wide)
            {
                assert.ok(high > 0 && high <= HIGH - 32 && base + SIZE <= high + HIGH);
                run.reach(high, HIGH - high - 32, HIGH - high + 256);
                run.reach(high, base - high, base - high + SIZE);
            }
            const guard = new Uint8Array(run.memory.buffer, low, SIZE).fill(0x71);
            const h = harness(run, base);
            assert.equal(h.f.ADDRESS_BYTES, wide ? 8 : 4);
            assert.equal(h.f.VERSION, 1);
            await h.refusals();
            await diagnostics(h);
            await corpus(h);
            await seeded(h, 0x4c494748);
            await arithmetic(h);
            await language(h);
            for (const profile of ['ps_2_sw', 'PS_3_sw', 'PS_2_X', 'vs_1_0', 'vs_2_x',
                'vs_2_sw', 'vs_3_sw'])
            {
                await h.shader({ profile, entry: 'shade',
                    source: 'float4 shade():COLOR0 { return float4(0x10u, 3lu, -0.0, .25f); }' });
            }
            if (wide)
            {
                const item = { profile: 'ps_2_0', source: 'float4 main():COLOR { return 1; }' };
                await h.shader(item, true, HIGH - 7);
                await h.shader(item, true, HIGH);
                assert.ok(guard.every(value=>value === 0x71));
            }
        }
        finally
        {
            run.give(low);
            if (wide)
            {
                run.give(high);
            }
            run.close();
        }
    });
}
