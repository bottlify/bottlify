/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Test-only numerical encoding of public compiler data. No context getter builds the input. */

import assert from 'node:assert/strict';
import { utf8 } from '../../../../system/text.js';
import { activeAttributes, activeUniforms, counterBuffersOf, glTypeOf } from '../context-glsl.js';
import { INTERFACE as I } from '../context-interface.js';
import { TESS, tessellationProgramAnswer } from '../context-tessellation.js';
import { GL } from '../constants.js';
import { blockVariables } from '../glsl-layout.js';
import { BUILTIN_ATTRIBUTES } from '../glsl-builtins.js';
import { canonicalAttribName } from '../arb-program.js';

/** @typedef {import('../glsl-link.js').LinkedProgram} Linked */
/** @typedef {import('../glsl-link.js').LinkedStage} Stage */
/** @typedef {import('./context.js').Kernel} Kernel */
/** @typedef {{ name: string, fields: number[] }} Resource */

const STAGES = /** @type {const} */ ([
    'vertex', 'tessControl', 'tessEvaluation', 'geometry', 'fragment', 'compute',
]);

/** @param {Partial<Record<Stage['stage'], boolean>>} stages */
function mask(stages){
    return STAGES.reduce((word, key, k)=>word | (stages[key] ? 1 << k : 0), 0);
}

/** @param {Linked} linked @param {Resource[]} rows */
function uniforms(linked, rows){
    const counters = linked.counters ?? [];
    const own = linked.uniforms.length;
    const blocks = linked.blockUniforms.length;
    for (const [k, u] of activeUniforms(linked).entries())
    {
        const leaf = linked.uniforms[k];
        const used = k < own
            ? STAGES.reduce((m, s, j)=>m | (linked[s]?.uses.has(leaf.root) ? 1 << j : 0), 0)
            : mask(k < own + blocks ? linked.blocks[u.block].stages
                : counters[k - own - blocks].stages);
        rows.push({ name: u.name, fields: [I.UNIFORM, 0, 0, glTypeOf(u.type), u.size,
            leaf?.location ?? -1, used, u.block, u.offset, u.arrayStride,
            u.block < 0 ? -1 : u.matrixStride, Number(u.rowMajor), u.counters, 0,
            leaf?.offset ?? 0] });
    }
    for (const b of linked.blocks)
    {
        rows.push({ name: b.name, fields: [I.UNIFORM_BLOCK, 0, 0, 0, b.size, -1,
            mask(b.stages), -1, 0, 0, 0, 0, -1, b.binding, b.element] });
    }
    for (const binding of counterBuffersOf(linked))
    {
        const held = counters.filter(c=>c.binding === binding);
        const size = Math.max(...held.map(c=>c.offset + 4 * c.count));
        const used = held.reduce((m, c)=>m | mask(c.stages), 0);
        rows.push({ name: '', fields: [I.ATOMIC_COUNTER_BUFFER, 0, 0, 0, size, -1,
            used, -1, 0, 0, 0, 0, -1, binding] });
    }
}

/** @param {Linked} linked @param {Resource[]} rows */
function storage(linked, rows){
    for (const [k, b] of (linked.storageBlocks ?? []).entries())
    {
        const used = mask(b.stages);
        rows.push({ name: b.name, fields: [I.SHADER_STORAGE_BLOCK, 0, 0, 0,
            b.size + b.runtimeStride, -1, used, -1, 0, 0, 0, 0, -1, b.binding, b.element] });
        if (b.element !== 0)
        {
            continue;
        }
        for (const m of b.members)
        {
            const array = m.type.kind === 'array';
            const top = m.type.kind === 'array' ? m.type.length : 1;
            for (const v of blockVariables({ members: [m] }, b.packing))
            {
                const name = b.instance ? b.blockName + '.' + v.name : v.name;
                rows.push({ name, fields: [I.BUFFER_VARIABLE, 0, 0, glTypeOf(v.type),
                    v.arraySize, -1, used, k, v.offset, v.arrayStride, v.matrixStride,
                    Number(v.rowMajor), -1, 0, 0, top, array ? m.arrayStride ?? 0 : 0] });
            }
        }
    }
}

/** @param {Stage | null} stage @param {string} name */
function explicit(stage, name){
    const symbol = stage?.globals.find(s=>s.name === name);
    return Number(typeof symbol?.qualifiers?.layout.location === 'number');
}

/** @param {Stage} stage @param {'in' | 'out'} direction @param {Resource[]} rows */
function variables(stage, direction, rows){
    const input = direction === 'in';
    const legacy = stage.stage === (input ? 'fragment' : 'vertex');
    /** @param {Stage['globals'][number]} s @param {boolean} builtin */
    function add(s, builtin){
        const layout = builtin ? undefined : s.qualifiers?.layout;
        const location = typeof layout?.location === 'number' ? layout.location : -1;
        const component = typeof layout?.component === 'number' ? layout.component : 0;
        const patch = !builtin && !!s.qualifiers?.patch;
        const perVertex = input ? ['geometry', 'tessControl', 'tessEvaluation']
            .includes(stage.stage) : stage.stage === 'tessControl';
        const ty = !patch && perVertex && s.type.kind === 'array' ? s.type.element : s.type;
        const array = ty.kind === 'array' ? ty : null;
        const name = array ? s.name + '[0]' : s.name;
        rows.push({ name, fields: [input ? I.PROGRAM_INPUT : I.PROGRAM_OUTPUT, 0, 0,
            glTypeOf(array?.element ?? ty), array?.length ?? 1, location,
            1 << STAGES.indexOf(stage.stage), -1, 0, 0, 0, 0, -1, -1, 0, 0, 0, 0,
            Number(patch), component] });
    }
    if (input || stage.stage !== 'fragment')
    {
        for (const s of stage.globals)
        {
            if ((s.storage === direction || (legacy && s.storage === 'varying')) && !s.block
                && stage.uses.has(s.name))
            {
                add(s, false);
            }
        }
    }
    for (const [name, symbol] of stage.builtins)
    {
        if (symbol.builtin?.role === direction && stage.uses.has(name))
        {
            add(symbol, true);
        }
    }
}

/** @param {Linked} linked @param {Resource[]} rows */
function endpoints(linked, rows){
    const stages = STAGES.map(key=>linked[key]);
    const first = stages.find(s=>!!s);
    if (first && !linked.vertex)
    {
        variables(first, 'in', rows);
    }
    const aliases = /** @type {Readonly<Record<string, string>>} */ (BUILTIN_ATTRIBUTES);
    const semantics = Array.from({ length: 16 }, (_, k)=>canonicalAttribName(k));
    for (const [k, a] of activeAttributes(linked).entries())
    {
        const loc = linked.attributes[k]?.location ?? -1;
        const semantic = loc < 0 ? semantics.indexOf(aliases[a.name]) : loc;
        assert.ok(semantic >= 0);
        rows.push({ name: a.name, fields: [I.PROGRAM_INPUT, 0, 0, glTypeOf(a.type), 1,
            loc, 1, -1, 0, 0, 0, 0, -1, semantic, explicit(linked.vertex, a.name)] });
    }
    for (const o of linked.outputs)
    {
        const array = o.type.kind === 'array' ? o.type : null;
        rows.push({ name: array ? o.name + '[0]' : o.name, fields: [I.PROGRAM_OUTPUT, 0, 0,
            glTypeOf(array?.element ?? o.type), array?.length ?? 1, o.location, 16, -1, 0,
            0, 0, 0, -1, o.index, explicit(linked.fragment, o.name)] });
    }
    const last = stages.reverse().find(s=>!!s);
    if (last && !linked.compute)
    {
        variables(last, 'out', rows);
    }
}

/** @param {Linked} linked @param {Resource[]} rows */
function feedback(linked, rows){
    for (const [k, stride] of (linked.feedback?.strides ?? []).entries())
    {
        rows.push({ name: '', fields: [I.TRANSFORM_FEEDBACK_BUFFER, 0, 0, 0,
            stride * 4, -1, 0, -1, 0, 0, 0, 0, -1, k] });
    }
    for (const v of linked.feedback?.varyings ?? [])
    {
        const ty = v.type?.kind === 'array' ? v.type.element : v.type;
        rows.push({ name: v.name, fields: [I.TRANSFORM_FEEDBACK_VARYING, 0, 0,
            ty ? glTypeOf(ty) : 0, v.size, -1, 0, -1, v.word * 4, 0, 0, 0, -1, v.buffer] });
    }
}

/** @param {Kernel} api @param {Linked} linked @param {number} revision */
export function metadata(api, linked, revision){
    const header = api.programHeaderWords();
    const stride = api.programResourceWords();
    assert.deepEqual([api.programLayout(), header, stride], [0x474c4c01, 18, 20]);
    /** @type {Resource[]} */
    const rows = [];
    uniforms(linked, rows);
    endpoints(linked, rows);
    storage(linked, rows);
    feedback(linked, rows);
    const start = header + stride * rows.length;
    let cursor = (start + linked.storeWords) * 4;
    const bytes = new Uint8Array(cursor + rows.reduce((n, r)=>n + r.name.length, 0));
    const data = new DataView(bytes.buffer);
    const stages = STAGES.reduce((m, s, j)=>m | (linked[s] ? 1 << j : 0), 0);
    const head = [api.programLayout(), bytes.length, revision, revision + 1000, stages,
        rows.length, linked.storeWords, ...(linked.localSize ?? [0, 0, 0])];
    head.forEach((v, k)=>data.setUint32(k * 4, v, true));
    const geometry = linked.geometryLayout;
    if (geometry)
    {
        const modes = { points: GL.POINTS, lines: GL.LINES, lines_adjacency: GL.LINES_ADJACENCY,
            triangles: GL.TRIANGLES, triangles_adjacency: GL.TRIANGLES_ADJACENCY,
            line_strip: GL.LINE_STRIP, triangle_strip: GL.TRIANGLE_STRIP };
        data.setUint32(40, geometry.maxVertices, true);
        data.setUint32(44, modes[geometry.input], true);
        data.setUint32(48, modes[geometry.output], true);
    }
    for (let k = 0; k < 5; k++)
    {
        const field = tessellationProgramAnswer(TESS.TESS_CONTROL_OUTPUT_VERTICES + k, linked);
        const flags = !k && linked.feedback?.mode === 'separate' ? 65536 : 0;
        data.setUint32(52 + k * 4, flags + (Array.isArray(field) ? field[0] : 0), true);
    }
    for (const [i, row] of rows.entries())
    {
        row.fields[1] = cursor;
        row.fields[2] = row.name.length;
        row.fields.forEach((v, k)=>data.setUint32((header + stride * i + k) * 4, v, true));
        bytes.set(utf8.encode(row.name), cursor);
        cursor += row.name.length;
    }
    for (const [kind, pairs] of Object.entries(linked.defaults))
    {
        for (let k = 0; k < pairs.length; k += 2)
        {
            const at = (start + pairs[k]) * 4;
            if (kind === 'floats')
            {
                data.setFloat32(at, pairs[k + 1], true);
            }
            else
            {
                data.setInt32(at, pairs[k + 1], true);
            }
        }
    }
    return bytes;
}
