/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../../scripts/build-rust-bytes.mjs';
import { utf8 } from '../../../../../system/text.js';
import { linkProgram } from '../../../opengl/glsl-link.js';
import { tessellatorKind } from '../../../opengl/glsl-link-tess.js';
import { vectorOf } from '../../../opengl/glsl-types.js';
import {
    emitStage, feedbackLeaves, geometryDrawStage, geometryInputRegisters, interfaceStruct,
    registersOf,
} from '../../../opengl/glsl-wgsl.js';
import {
    controlEntry, evaluationComputeEntry, evaluationEntry, tessRegisters,
} from '../../../opengl/glsl-wgsl-tess.js';
import { createGlStages } from './stages.js';
import { GL_STAGES_32, GL_STAGES_64, SOURCE_SHA256 } from './stages.bytes.js';
import { checked, names, Wire } from './wire.fixture.js';

/** @typedef {import('../../../opengl/glsl-link.js').LinkedProgram} Program */
/** @typedef {import('../../../opengl/glsl-types.js').GlslType} Type */
/** @typedef {import('../../../opengl/glsl-wgsl.js').StageOptions} Options */
/** @typedef {import('../../../opengl/gpu-layout.js').DrawAttribute} Attribute */
/** @typedef {import('./wire.fixture.js').Sources} Sources */
/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */
/** @typedef {[number, number, number]} Span */
/** @typedef {{ stage: number, globals?: string, block?: string, functions: string }} Body */
/** @typedef {{ sources: Sources, ok: boolean, attributes?: Attribute[], capture?: boolean,
 *     initial?: string, prologue?: string, bodies?: Body[] }} Case */

const HIGH = 2 ** 32;
const SIZE = 1 << 18;
const SRC = 13;
const WORK = 65539;
const DST = 131079;

/** @param {number} at @param {number} n @returns {Span} */
const span = (at, n)=>[at >>> 0, Math.floor(at / HIGH), n];

/**
 * Extract only the declarations that the stage adds, and its entire entry. The common
 * expression and statement writer has a separate gate.
 * @param {string} code @param {string} first @param {string} last
 */
function declarations(code, first, last){
    const from = code.indexOf(first);
    const end = code.indexOf(last, from);
    const to = code.indexOf('\n\n', end + last.length);
    assert.ok(from >= 0 && end >= from && to > end, code);
    return code.slice(from, to);
}

/** @param {string} code @param {string} entry */
function ending(code, entry){
    const from = code.lastIndexOf(entry);
    assert.ok(from >= 0, code);
    return code.slice(from);
}

/** The reference's complete wire result, including every offset, length and reserved word. */
class Answer {
    bytes = new Uint8Array(SIZE - DST);
    words = new Uint32Array(this.bytes.buffer, 0, Math.floor(this.bytes.length / 4));

    /** @param {Wire} wire */
    constructor(wire){
        this.wire = wire;
        this.f = wire.f;
        this.at = this.f.HEADER * 4;
        this.link = this.f.HEADER;
    }

    /** @param {number} key @param {string} text */
    put(key, text){
        const bytes = utf8.encode(text);
        this.words[key] = this.at;
        this.words[key + 1] = bytes.length;
        this.bytes.set(bytes, this.at);
        this.at += bytes.length;
    }

    /** Resolve the reference's source path back to a checked symbol.
     * @param {number} stage @param {string} path */
    producer(stage, path){
        const { rows, spans, f } = this.wire;
        /** @param {number} id */
        const name = id=>utf8.decode(/** @type {Uint8Array} */ (spans.get(id)));
        const [root, member] = path.slice(2).replace('[]', '').split('.m_');
        const g = rows.findIndex(([tag, unit, id])=>tag === f.GLOBAL && rows[unit][1] === stage
            && name(id) === root);
        const j = member ? rows.findIndex(([tag, owner, id])=>tag === f.MEMBER && owner === g
            && name(id) === member) : g;
        assert.ok(j > 0, path);
        return j;
    }

    /**
     * @param {number} kind @param {number} before @param {number} first
     * @param {string} name @param {Type} type @param {string} from @param {string} path
     * @param {number} [flags]
     */
    record(kind, before, first, name, type, from, path, flags = 0){
        const { words, link, f } = this;
        const id = this.wire.types.get(type);
        assert.ok(id);
        words[link + f.LINK_KIND] = kind;
        words[link + f.LINK_TYPE] = id;
        words[link + f.FIRST] = first;
        words[link + f.REGISTERS] = registersOf(type);
        words[link + f.QUALIFIERS] = flags;
        words[link + f.PRODUCER] = this.producer(before, from);
        this.put(link + f.NAME, name);
        this.put(link + f.FROM_PATH, from);
        this.put(link + f.PATH, path);
        this.link += f.LINK;
        return first + registersOf(type);
    }

    /** @param {Program} p */
    records(p){
        const { words, f } = this;
        const count = (p.controlInputs ?? []).length + (p.evaluationInputs ?? []).length
            + (p.patchInputs ?? []).length + p.geometryInputs.length + p.varyings.length;
        words[f.LINKS] = count;
        this.at += count * f.LINK * 4;
        let reg = 2;
        for (const v of p.controlInputs ?? [])
        {
            reg = this.record(f.CONTROL, f.VERTEX, reg, v.name, v.type, v.fromPath, v.path);
        }
        reg = 2;
        for (const v of p.evaluationInputs ?? [])
        {
            reg = this.record(f.EVALUATION, p.tessControl ? f.CONTROL : f.VERTEX,
                reg, v.name, v.type, v.fromPath, v.path);
        }
        const before = p.tessEvaluation ? f.EVALUATION : f.VERTEX;
        reg = 2;
        for (const v of p.geometryInputs)
        {
            reg = this.record(f.GEOMETRY, before, reg, v.name, v.type, v.vertexPath,
                v.geometryPath);
        }
        reg = 0;
        for (const v of p.varyings)
        {
            const mode = v.interpolation === 'flat' ? f.FLAT
                : v.interpolation === 'smooth' ? f.SMOOTH : f.LINEAR;
            const flags = mode | (v.centroid ? f.CENTROID : 0) | (v.sample ? f.SAMPLE : 0);
            reg = this.record(f.FRAGMENT, p.geometry ? f.GEOMETRY : before, reg,
                v.name, v.type, v.vertexPath, v.fragmentPath, flags);
        }
        reg = 2;
        for (const v of p.patchInputs ?? [])
        {
            reg = this.record(f.PATCH_INPUT, f.CONTROL, reg, v.name, v.type, v.fromPath, v.path);
        }
        assert.equal(this.link, f.HEADER + count * f.LINK);
    }

    /** @param {Program} p @param {Options} options @param {Body[]} bodies */
    program(p, options, bodies){
        const { words, f } = this;
        /** @type {Map<number, string>} */
        const code = new Map();
        words[f.OK] = 1;
        words[f.MASK] = names.reduce((bits, name, i)=>bits | (p[name] ? 1 << i : 0), 0);
        const t = p.tessLayout;
        if (t)
        {
            const kind = tessellatorKind(t);
            words[f.DOMAIN] = kind.domain;
            words[f.PARTITION] = kind.partitioning;
            words[f.PRIMITIVE] = kind.output;
            words[f.CLOCKWISE] = Number(t.order === 'cw');
            words[f.POINT_MODE] = Number(t.pointMode);
            words[f.VERTICES] = t.vertices;
        }
        const g = p.geometryLayout;
        if (g)
        {
            words[f.GS_IN] = g.inputVertices;
            words[f.GS_OUT] = g.outputVertices;
            words[f.MAX_VERTICES] = g.maxVertices;
            words[f.INVOCATIONS] = g.invocations;
        }
        const sizes = tessRegisters(p);
        words[f.VS_REG] = sizes.inputs;
        words[f.POINT_REG] = sizes.pointRegisters;
        words[f.PATCH_REG] = sizes.patchRegisters;
        words[f.GS_REG] = geometryInputRegisters(p);
        this.records(p);
        if (p.vertex && (p.tessEvaluation || p.geometry || p.feedback))
        {
            const vs = emitStage(p, 'vertex', { ...options, compute: true }, null, 'glsl');
            code.set(f.VS_CODE, vs.code);
            this.put(f.VS_DECL, declarations(vs.code, 'struct VsParams', 'fn vsIndex('));
            this.put(f.VS_ENTRY, ending(vs.code, '@compute @workgroup_size'));
        }
        if (p.tessControl)
        {
            const tc = emitStage(p, 'tessControl', { ...options, entry: controlEntry },
                null, 'glsl');
            code.set(f.TC_CODE, tc.code);
            const decl = declarations(tc.code, '\nstruct TessRecord', 'tcParams: TcParams');
            this.put(f.TC_DECL, decl);
            this.put(f.TC_ENTRY, ending(tc.code, '@compute @workgroup_size'));
        }
        /** @type {import('../../../opengl/glsl-wgsl.js').Interface | null} */
        let fields = null;
        if (p.tessEvaluation)
        {
            const entry = p.geometry ? evaluationComputeEntry : evaluationEntry;
            const te = emitStage(p, 'tessEvaluation', { ...options, entry }, null, 'glsl');
            code.set(f.TE_CODE, te.code);
            this.put(f.TE_DECL, declarations(te.code, p.geometry ? '@group(1) @binding(0)'
                : '@group(2) @binding(0)', p.geometry ? 'teLimit:' : 'teParams:'));
            this.put(f.TE_ENTRY, ending(te.code, p.geometry ? '@compute @workgroup_size'
                : '@vertex\nfn vertexMain'));
            fields = te.fields;
        }
        if (p.geometry)
        {
            const gs = emitStage(p, 'geometry', { ...options, limited: !!p.tessEvaluation },
                null, 'glsl');
            code.set(f.GS_CODE, gs.code);
            fields = gs.fields;
            const n = feedbackLeaves(p, false).reduce((sum, v)=>sum + registersOf(v.type), 0);
            words[f.GS_WRITES] = 1 + fields.length + n;
            this.put(f.GS_DECL, declarations(gs.code, 'struct GsParams',
                p.tessEvaluation ? 'gsLimit:' : 'fn ycut()'));
            this.put(f.GS_ENTRY, ending(gs.code, '@compute @workgroup_size'));
            this.put(f.DRAW, geometryDrawStage(fields, words[f.GS_WRITES]));
        }
        if (fields)
        {
            words[f.FIELD_COUNT] = fields.length;
            this.put(f.INTERFACE, interfaceStruct(fields));
        }
        if (p.compute)
        {
            assert.ok(p.localSize);
            words.set(p.localSize, f.LOCAL_X);
            const cs = emitStage(p, 'compute', options, null, 'glsl');
            code.set(f.CS_CODE, cs.code);
            this.put(f.CS_ENTRY, ending(cs.code, '@compute @workgroup_size'));
        }
        for (const body of bodies)
        {
            const slots = [0, f.VS_CODE, f.TC_CODE, f.TE_CODE, f.GS_CODE, 0, f.CS_CODE];
            const key = slots[body.stage];
            const text = code.get(key);
            assert.ok(text);
            this.put(key, text);
        }
    }

    finish(){
        this.words[this.f.TOTAL] = this.at;
        return this.bytes.slice(0, this.at);
    }
}

/** @param {Case} item @param {Wire} wire */
function expected(item, wire){
    const units = checked(item.sources);
    for (const stage of names)
    {
        units[stage].forEach(unit=>wire.unit(unit));
    }
    const { f } = wire;
    for (const body of item.bodies ?? [])
    {
        wire.row(f.BODY, body.stage, 0, wire.text(body.block), wire.text(body.globals),
            wire.text(body.functions));
    }
    const attributes = item.attributes ?? [];
    attributes.forEach(attribute=>wire.attribute(attribute));
    if (item.capture)
    {
        wire.row(f.CAPTURE, 0, wire.text('g_colour'), wire.type(vectorOf('float', 3)));
    }
    if (item.initial)
    {
        wire.row(f.INITIAL, f.COMPUTE, wire.text(item.initial));
    }
    if (item.prologue)
    {
        wire.row(f.PROLOGUE, f.VERTEX, wire.text(item.prologue));
    }
    const input = wire.finish(item.capture ? f.FEEDBACK : 0);
    const result = linkProgram({ ...units,
        feedback: item.capture ? { names: ['colour'], mode: 'interleaved' } : undefined });
    assert.equal(result.ok, item.ok, result.log || JSON.stringify(item.sources));
    const reply = new Answer(wire);
    if (result.ok)
    {
        reply.program(result.program, { attributes, flat: false, twoSide: false,
            alphaFunc: null, targets: 1, compare: ()=>'true' }, item.bodies ?? []);
    }
    else
    {
        assert.match(result.log, /^ERROR: /);
        reply.put(f.LOG, result.log);
    }
    return { input, output: reply.finish() };
}

class Gate {
    /** @param {Run} run @param {number} at */
    constructor(run, at){
        const { layout, kernel } = createGlStages(run);
        this.f = layout;
        this.kernel = kernel;
        this.at = at;
        this.data = new Uint8Array(run.memory.buffer, at, SIZE);
    }

    /** @param {Case} item @param {boolean | 'fields'} [corrupt] */
    compare(item, corrupt = false){
        const { data, kernel, f, at } = this;
        const wire = new Wire(f);
        const { input, output } = expected(item, wire);
        const room = kernel.work_bytes(wire.rows.length);
        const size = output.length;
        assert.ok(room > 0 && WORK + room < DST && SRC + input.length < WORK);
        assert.ok(DST + size + 8 < SIZE);
        data.fill(0x9b);
        data.set(input, SRC);
        data.fill(0, WORK, WORK + room);
        const clean = data.slice();
        const source = span(at + SRC, input.length);
        const work = span(at + WORK, room);
        const dest = span(at + DST, size);
        /** @param {number} status @param {Span} a @param {Span} b @param {Span} c */
        const refuse = (status, a, b, c)=>{
            const before = data.slice();
            assert.equal(kernel.stages(...a, ...b, ...c), status);
            assert.deepEqual(data.slice(), before);
        };
        refuse(f.NEED_WORK, source, span(at + WORK, room - 1), dest);
        refuse(size, source, work, [0, 0, 0]);
        refuse(size, source, work, span(at + DST, size - 1));
        refuse(size, source, work, span(at + DST, size - 1));
        if (corrupt)
        {
            refuse(f.BAD_SPAN, source, work, span(at + WORK + room - 1, size));
            refuse(f.BAD_SPAN, source, work, span(at + SRC + input.length - 1, size));
            refuse(f.BAD_SPAN, source, span(at + SRC - 1, room), dest);
            refuse(f.BAD_SPAN, source, work, [0xffffffff, 0xffffffff, 95]);
            if (f.ADDRESS_BYTES === 4)
            {
                refuse(f.BAD_SPAN, [source[0], 1, source[2]], work, dest);
                refuse(f.BAD_SPAN, source, [work[0], 1, room], dest);
                refuse(f.BAD_SPAN, source, work, [dest[0], 1, size]);
            }
            refuse(f.BAD_SPAN, [0, 0, input.length], work, dest);
            refuse(f.BAD_SPAN, source, [0, 0, room], dest);
            refuse(f.BAD_SPAN, source, work, [0, 0, size]);
            refuse(f.BAD_UNIT, span(at + SRC, input.length - 1), work, dest);
            refuse(f.BAD_UNIT, span(at + SRC, 31), work, dest);
            data[WORK + room - 1] = 1;
            refuse(f.DIRTY, source, work, dest);
            data.set(clean);
            /** @param {number} index @param {number} value */
            const bad = (index, value)=>{
                assert.ok(index >= 0);
                const view = new DataView(data.buffer, at + SRC, input.length);
                view.setUint32(index * 4, value, true);
                refuse(f.BAD_UNIT, source, work, dest);
                data.set(clean);
            };
            bad(0, f.VERSION + 1);
            bad(1, 0xffffffff);
            bad(3, 8);
            bad(4, 17);
            const text = wire.rows.findIndex((row, i)=>i > 0 && row[0] === f.TEXT);
            bad(text * f.ROW + 2, input.length);
            bad(wire.rows.findIndex(row=>row[0] === f.GLOBAL) * f.ROW + 3, 0);
            bad(wire.rows.findIndex(row=>row[0] === f.USE) * f.ROW + 1, 0xffffffff);
            const array = wire.rows.findIndex(row=>row[0] === f.TYPE && row[1] === f.ARRAY);
            assert.ok(array > 0);
            bad(array * f.ROW + 3, array);
            const capture = wire.rows.findIndex(row=>row[0] === f.CAPTURE);
            assert.ok(capture > 0);
            assert.equal(capture, wire.rows.length - 1);
            // Only the last row fails, in the first and second validation passes respectively.
            bad(capture * f.ROW + 7, 1);
            bad(3, 0);
            if (corrupt === 'fields')
            {
                const record = wire.rows.findIndex(r=>r[0] === f.TYPE && r[1] === f.RECORD);
                assert.ok(record > 0);
                const [, , , first, count] = wire.rows[record];
                assert.equal(count, 2);
                assert.equal(first + count, record);
                bad(record * f.ROW + 3, 0);
                bad(record * f.ROW + 3, record);
                bad(record * f.ROW + 4, 0);
                bad(record * f.ROW + 4, count + 1);
                bad(record * f.ROW + 4, 0xffffffff);
                // CAPTURE accepts the same payload. Only the record's field scan can reject it.
                bad(first * f.ROW, f.CAPTURE);
                bad((first + count - 1) * f.ROW, f.CAPTURE);
            }
            const words = new DataView(data.buffer, at + SRC, input.length);
            words.setUint32((capture * f.ROW + 3) * 4, array, true);
            words.setUint32((array * f.ROW + 4) * 4, 0xffffffff, true);
            refuse(f.LIMIT, source, work, dest);
            data.set(clean);
        }
        assert.equal(kernel.stages(...source, ...work, ...dest), 0);
        const actual = data.slice(DST, DST + size);
        if (!actual.every((value, k)=>value === output[k]))
        {
            const index = actual.findIndex((value, k)=>value !== output[k]);
            const from = Math.max(0, index - 48);
            assert.fail(`byte ${index} in ${JSON.stringify(item.sources)}\n`
                + `expected ${output[index]}: ${utf8.decode(output.slice(from, index + 90))}\n`
                + `received ${actual[index]}: ${utf8.decode(actual.slice(from, index + 90))}`);
        }
        clean.set(output, DST);
        assert.deepEqual(data.slice(), clean);
        refuse(size, source, work, span(at + DST, size - 1));
        assert.equal(kernel.stages(...source, ...work, ...span(at + DST, size + 7)), 0);
        assert.deepEqual(data.slice(), clean);
    }
}

const VS = `#version 430
out vec3 tint;
void main() { tint = vec3(float(gl_VertexID)); gl_Position = vec4(tint, 1.0); }`;
const GS = `#version 430
layout(triangles, invocations = 3) in;
layout(triangle_strip, max_vertices = 4) out;
in vec3 tint[]; out vec3 colour;
void main() {
    gl_Position = gl_in[1].gl_Position;
    colour = tint[0] + float(gl_InvocationID);
    gl_PrimitiveID = gl_PrimitiveIDIn; gl_ViewportIndex = 0; gl_Layer = 1;
    EmitVertex(); EndPrimitive();
}`;
const FS = `#version 430
in vec3 colour; out vec4 result;
void main() { result = vec4(colour, float(gl_PrimitiveID)); }`;
const TC = `#version 430
layout(vertices = 4) out;
in vec3 tint[]; out vec3 weight[]; patch out float scale;
void main() {
    gl_out[gl_InvocationID].gl_Position = gl_in[gl_InvocationID].gl_Position;
    weight[gl_InvocationID] = tint[gl_InvocationID];
    barrier();
    scale = float(gl_PatchVerticesIn + gl_PrimitiveID);
    gl_TessLevelOuter[0] = 1.0; gl_TessLevelInner[0] = 2.0;
}`;
const TE = `#version 430
layout(triangles, fractional_even_spacing, cw) in;
in vec3 weight[]; patch in float scale; out vec3 tint;
void main() {
    tint = weight[2] * scale * gl_TessCoord.z;
    gl_Position = gl_in[0].gl_Position * float(gl_PatchVerticesIn + gl_PrimitiveID)
        + gl_TessLevelOuter[0] + gl_TessLevelInner[0];
    gl_PointSize = 2.0;
}`;
const CS = `#version 430
layout(local_size_x = 8, local_size_y = 2) in;
void main() {
    uvec3 ids = gl_GlobalInvocationID + gl_LocalInvocationID + gl_WorkGroupID + gl_NumWorkGroups;
    uint n = gl_LocalInvocationIndex + ids.x;
}`;
const EMPTY = '#version 430\nvoid main() {}';
const QUAD = '#version 430\nlayout(quads) in; void main() {}';

/** @param {Gate} gate */
function edges(gate){
    const vertex = VS;
    const geometry = GS;
    const fragment = FS;
    const tessControl = TC;
    const tessEvaluation = TE;
    const compute = CS;
    const f = gate.f;
    // Independent common-writer fragments including position defaults, a barrier and a cut.
    gate.compare({
        ok: true,
        sources: { vertex: EMPTY, tessEvaluation: QUAD,
            tessControl: '#version 430\nlayout(vertices = 2) out; void main() { barrier(); }',
            geometry: '#version 430\nlayout(points) in; layout(points, max_vertices = 1) out;'
                + ' void main() { EmitVertex(); EndPrimitive(); }' },
        bodies: [
            { stage: f.VERTEX, globals: 'var<private> vgl_Position: vec4f;',
                functions: 'fn vmain() {\n\n}' },
            { stage: f.CONTROL, functions: 'fn cmain() {\n    workgroupBarrier();\n}' },
            { stage: f.EVALUATION, globals: 'var<private> egl_Position: vec4f;',
                functions: 'fn emain() {\n\n}' },
            { stage: f.GEOMETRY, functions: 'fn ymain() {\n    yemit();\n    ycut();\n}' },
        ],
    });
    const emptyCs = '#version 430\nlayout(local_size_x = 1) in; void main() {}';
    gate.compare({ ok: true, sources: { compute: emptyCs },
        bodies: [{ stage: f.COMPUTE, functions: 'fn cmain() {\n\n}' }] });
    gate.compare({ ok: true, sources: { vertex, geometry, fragment }, capture: true }, true);
    gate.compare({ ok: true, sources: {
        vertex, tessControl, tessEvaluation, geometry, fragment,
    } });
    gate.compare({ ok: true, sources: { compute } });
    const initial = '#version 430\nlayout(local_size_z = 1) in; int seed = 4; void main() {}';
    gate.compare({ ok: true, sources: { compute: initial }, initial: '    cg_seed = 4i;' });
    const position = `#version 430
in vec4 pos; out vec3 tint; void main() { tint = pos.xyz; gl_Position = pos; }`;
    gate.compare({ ok: true, sources: { vertex: position, geometry },
        prologue: '    vg_pos = vu.a_0;' });
    gate.compare({ ok: true, sources: { vertex, tessControl: `#version 430
layout(vertices = 1) out; void main() {}`, tessEvaluation: QUAD } });
    const structure = '#version 430\nstruct Data { mat2x3 frame[2]; vec4 col; };\n';
    gate.compare({ ok: true, capture: true,
        sources: { vertex: [vertex, structure, structure], geometry, fragment } }, 'fields');
    const output = 'out Data d; void main() { d.col = vec4(0.0); }';
    const input = 'in Data d[]; void main() { gl_Position = d[0].col; EmitVertex(); }';
    const points = 'layout(points) in; layout(points, max_vertices = 1) out;\n';
    gate.compare({ ok: true, sources: { vertex: structure + output,
        geometry: structure + points + input } });
    gate.compare({ ok: true, sources: {
        vertex: '#version 150\nout Value { vec2 uv; }; void main() { uv = vec2(0.0); }',
        geometry: '#version 150\n' + points + 'in Value { vec2 uv; } p[];'
            + ' void main() { gl_Position = vec4(p[0].uv, 0.0, 1.0); EmitVertex(); }',
    } });
    gate.compare({ ok: true, sources: {
        vertex: 'varying float value; void main() { value = 1.0; }',
        fragment: 'varying float value; void main() { gl_FragColor = vec4(value); }',
    } });
    gate.compare({ ok: true, sources: { vertex, geometry: `#version 430
layout(points) in; layout(points, max_vertices = 1) out; void main() { EmitVertex(); }` } });
    gate.compare({ ok: true, sources: { vertex: `#version 430
out Payload { mat2 frame; vec3 p; } v;
void main() { v.p = vec3(1.0); gl_Position = vec4(v.p, 1.0); }`, tessControl: `#version 430
layout(vertices = 2) out; in Payload { mat2 frame; vec3 p; } a[];
out Middle { mat2 frame; vec3 p; } b[]; patch out vec2 extra[2];
void main() {
    b[gl_InvocationID].p = a[0].p;
    extra[0] = vec2(0.0);
}`, tessEvaluation: `#version 430
layout(isolines, point_mode) in; in Middle { mat2 frame; vec3 p; } s[];
patch in vec2 extra[2]; out Final { vec3 p; } o;
void main() {
    o.p = s[0].p;
    gl_Position = vec4(extra[1], 0.0, 1.0);
}`, fragment: `#version 430
in Final { vec3 p; } a; out vec4 colour; void main() { colour = vec4(a.p, 1.0); }` } });
    gate.compare({ ok: true, sources: { vertex: `#version 430
out Frame { mat2 axes; vec3 rgb; } v;
void main() { v.rgb = vec3(1.0); }`, geometry: `#version 430
layout(lines_adjacency) in; layout(line_strip, max_vertices = 2) out;
in Frame { mat2 axes; vec3 rgb; } a[]; out vec3 colour;
void main() { colour = a[0].rgb; EmitVertex(); }`, fragment } });
    gate.compare({ ok: true, sources: { vertex, geometry: [`#version 430
layout(points) in; in vec3 tint[]; vec3 getTint() { return tint[0]; }`, `#version 430
layout(points, max_vertices = 1) out; out vec3 colour;
vec3 getTint(); void main() { colour = getTint(); EmitVertex(); }`], fragment } });
    const stream = GS.replace('EmitVertex()', 'EmitStreamVertex(1)');
    gate.compare({ ok: false, sources: { vertex, geometry: stream }, capture: true });
    /** @type {Sources[]} */
    const refused = [
        {}, { geometry }, { tessControl }, { tessEvaluation }, { vertex, tessControl },
        { vertex, geometry: EMPTY }, { vertex, geometry: GS.replace(' = 3', ' = 33') },
        { vertex, geometry: [GS, '#version 430\nlayout(lines, invocations = 2) in;'] },
        { vertex, geometry: [GS.replace('invocations = 3', 'invocations'),
            '#version 430\nlayout(invocations = 0) in;'] },
        { vertex, tessControl: EMPTY, tessEvaluation: EMPTY },
        { vertex, tessControl: TC.replace(' = 4', ' = 33'), tessEvaluation: QUAD },
        { vertex, tessEvaluation: [TE, '#version 430\nlayout(quads, equal_spacing, ccw) in;'] },
        { vertex, tessControl: [TC, '#version 430\nlayout(vertices = 2) out;'], tessEvaluation },
        { vertex, tessControl: TC.replaceAll('scale', 'factor'), tessEvaluation },
        { vertex, tessControl, tessEvaluation: TE.replace('float scale', 'vec3 scale') },
        { vertex: EMPTY, tessControl, tessEvaluation },
        { vertex, tessEvaluation: TE.replaceAll('weight', 'tintIn') },
        { vertex, tessControl, tessEvaluation, geometry: GS.replaceAll('tint', 'other') },
        { vertex, geometry, fragment: FS.replaceAll('colour', 'other') },
        { vertex, geometry: GS.replace('430', '410'), fragment: FS.replace('in vec3',
            'flat in vec3') },
        { vertex, compute }, { compute: EMPTY }, { compute: CS.replace(' = 8', ' = 256') },
        { compute: [CS, '#version 430\nlayout(local_size_y = 4) in;'] },
        { vertex, geometry: [GS, GS] },
        { vertex, geometry: '#version 430\nfloat v() { return 1.0; }' },
        { vertex, geometry: GS.replace('void main()', 'void missing(); void main()')
            .replace('EmitVertex();', 'missing();') },
        { vertex, geometry: [GS, '#version 430\nout vec2 colour;'] },
        { vertex, geometry: '#version 430\n' + points
            + 'void again(); void again() { again(); } void main() { again(); }' },
        { vertex: '#version 430\nout Value { vec2 uv; } p[2]; void main() {}',
            geometry: '#version 430\n' + points + 'void main() {}' },
        { vertex: [structure + output, '#version 430\nstruct Data { vec4 col; };'] },
        { vertex: [structure + output, structure.replace('vec4 col', 'vec3 col')] },
        { vertex: [structure + output, structure.replace('vec4 col', 'vec4 rgb')] },
        { vertex: 'void main() {}',
            fragment: 'varying vec4 lost; void main() { gl_FragColor = lost; }' },
    ];
    refused.forEach(sources=>gate.compare({ sources, ok: false }));
}

/** @param {Gate} gate @param {number} seed */
function seeded(gate, seed){
    /** @param {number} n */
    const pick = n=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed * n / HIGH);
    };
    const inputs = ['lines', 'triangles', 'points', 'triangles_adjacency', 'lines_adjacency'];
    const outputs = ['points', 'line_strip', 'triangle_strip'];
    const modes = ['isolines', 'triangles', 'quads'];
    const spaces = ['equal_spacing', 'fractional_even_spacing', 'fractional_odd_spacing'];
    const formats = ['float32x3', 'float16x2', 'sint8x4', 'uint16x2', 'unorm8x4-bgra',
        'snorm8x2', 'rg11b10ufloat', 'unorm10-10-10-2', 'unorm16x4', 'snorm16x2'];
    for (let k = 0; k < 60; k++)
    {
        const name = `shade${k}_${pick(100000)}`;
        const type = ['vec3', 'float', 'vec2', 'vec4', 'mat2x3', 'ivec2'][pick(6)];
        const vs = `#version 430
out ${type} ${name};
void main() { gl_Position = vec4(float(gl_InstanceID)); gl_PointSize = 3.0; }`;
        const missing = k % 7 === 1;
        const mismatch = k % 7 === 2;
        const read = missing ? `${name}b` : name;
        const want = mismatch ? 'mat3' : type;
        const lay = `layout(${modes[pick(3)]}, ${spaces[pick(3)]}, ${pick(2) ? 'cw' : 'ccw'}`
            + `${pick(4) ? '' : ', point_mode'}) in;`;
        const control = k % 3 === 0;
        const tess = k % 3 !== 2;
        const geometry = !tess || pick(2) === 0;
        const v = 1 + pick(32);
        const load = `in ${want} ${read}[]; in float idle[];
float unused() { return idle[0]; }
${want} sampleValue() { return ${read}[0]; }`;
        /** @type {Sources} */
        const sources = { vertex: vs };
        if (control)
        {
            sources.tessControl = `#version 430
layout(vertices = ${v}) out;
${load}
out ${want} passed[]; patch out mat2 matrixValue;
void main() { passed[gl_InvocationID] = sampleValue(); matrixValue = mat2(1.0); }`;
        }
        if (tess)
        {
            const values = control ? `in ${want} passed[]; patch in mat2 matrixValue;` : load;
            const source = control ? 'passed[0]' : 'sampleValue()';
            const point = control ? 'matrixValue[0].x' : '1.0';
            sources.tessEvaluation = `#version 430
${lay}
${values}
out vec3 colour;
void main() {
    ${want} got = ${source};
    gl_Position = gl_in[0].gl_Position;
    colour = gl_TessCoord * ${point};
}`;
        }
        if (geometry)
        {
            const input = tess ? 'in vec3 colour[];' : load;
            const value = tess ? 'vec3 got = colour[0];' : `${want} got = sampleValue();`;
            sources.geometry = `#version 430
layout(${inputs[k % 5]}, invocations = ${1 + pick(32)}) in;
layout(${outputs[pick(3)]}, max_vertices = ${1 + pick(256)}) out;
${input}
out vec3 result;
void main() {
    ${value}
    gl_Position = gl_in[0].gl_Position;
    result = vec3(float(gl_PrimitiveIDIn));
    EmitVertex(); EndPrimitive();
}`;
        }
        const field = geometry ? 'result' : 'colour';
        const qualifier = ['flat', 'centroid', 'sample', 'noperspective', 'smooth'][pick(5)];
        sources.fragment = `#version 430
${qualifier} in vec3 ${field}; out vec4 pixel;
void main() { pixel = vec4(${field}, 1.0); }`;
        const format = formats[k % formats.length];
        gate.compare({ sources, ok: !missing && !mismatch, attributes: [
            { name: 'position', format, components: 1 + pick(4), offset: pick(16), slot: pick(3),
                scalar: format.startsWith('sint') ? 'i32' : format.startsWith('uint')
                    ? 'u32' : 'f32' },
            { name: 'secondary', format: 'uint32', components: 1, scalar: 'u32',
                offset: pick(16), slot: pick(3) },
        ] });
        if (k % 4 === 0)
        {
            const x = 1 + pick(64);
            const y = 1 + pick(8);
            const z = 1 + pick(4);
            const first = pick(2) ? 'gl_WorkGroupID' : 'gl_GlobalInvocationID';
            const second = pick(2) ? 'gl_NumWorkGroups' : 'gl_LocalInvocationID';
            gate.compare({ ok: x * y * z <= 256, sources: { compute: `#version 430
layout(local_size_x = ${x}, local_size_y = ${y}, local_size_z = ${z}) in;
void main() { uvec3 ids = ${first} + ${second}; }` } });
        }
    }
}

for (const wide of [false, true])
{
    test(`GLSL checked units and stage WGSL on Cellar memory${wide ? 64 : 32}`, async()=>{
        assert.equal(SOURCE_SHA256, sourceDigest(PARTS.glStages));
        const build = /** @type {BufferSource} */ (wide ? GL_STAGES_64 : GL_STAGES_32);
        const module = new WebAssembly.Module(build);
        assert.deepEqual(WebAssembly.Module.imports(module).map(i=>i.name),
            ['memory', '__memory_base', '__table_base']);
        const run = await createMemory({ memory: { hot: 64 << 20, reserve: wide ? HIGH : 0 },
            threads: 2, small: 1 << 16 });
        const low = run.place(SIZE + 65536, { name: 'stages' });
        const high = wide ? run.place(HIGH, { name: 'stages', reaching: true }) : 0;
        try
        {
            assert.equal(run.address, wide ? 'i64' : 'i32');
            const at = low + (wide ? HIGH : 0);
            if (wide)
            {
                assert.ok(high > 0 && high <= HIGH - SIZE && at + SIZE <= high + HIGH);
                run.reach(high, at - high, at - high + SIZE);
                run.reach(high, HIGH - SIZE - high, HIGH - high + SIZE);
            }
            const guard = new Uint8Array(run.memory.buffer, low, SIZE).fill(0xa6);
            const gate = new Gate(run, at);
            const { f, kernel } = gate;
            assert.equal(f.ADDRESS_BYTES, wide ? 8 : 4);
            assert.deepEqual([f.VERSION, f.ROW, f.HEADER, f.LINK], [1, 8, 58, 12]);
            assert.deepEqual([f.VERTEX, f.CONTROL, f.EVALUATION, f.GEOMETRY, f.FRAGMENT,
                f.COMPUTE, f.PATCH_INPUT], [1, 2, 3, 4, 5, 6, 7]);
            assert.deepEqual([f.BAD_SPAN, f.BAD_UNIT, f.NEED_WORK, f.DIRTY, f.LIMIT],
                [-1, -2, -3, -4, -5]);
            assert.equal(kernel.work_bytes(0), 0);
            assert.equal(kernel.work_bytes(f.MAX_ROWS + 1), 0);
            edges(gate);
            seeded(gate, 0x7d51252b);
            if (wide)
            {
                for (const boundary of [SRC, WORK, DST])
                {
                    new Gate(run, HIGH - boundary - 17).compare({ ok: true, sources: {
                        vertex: VS, tessControl: TC, tessEvaluation: TE, geometry: GS, fragment: FS,
                    } });
                }
                assert.ok(guard.every(value=>value === 0xa6));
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
