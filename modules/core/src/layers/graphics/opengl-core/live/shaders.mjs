/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** GL program translation stays beside the existing ARB compiler. No renderer imports. */
import { utf8 } from '../../../../system/text.js';
import { canonicalAttribName, parseProgram } from '../../opengl/arb-program.js';
import { CLIP_REMAP, emitVertex, emitFragment, needsOf, vertexOutStruct } from '../../opengl/arb-wgsl.js';

/** @param {any} bytes */
export function programOf(bytes){
    /** @type {any} */
    const ir = parseProgram(utf8.decode(bytes));
    if (ir.error)
    {
        throw new Error('ARB compilation: ' + ir.error.message);
    }
    /** @type {any} */
    const { needs, error } = needsOf(ir);
    if (error)
    {
        throw new Error(error);
    }
    return { ir, needs };
}

const vary = { texcoords: [0, 1, 2, 3, 4, 5, 6, 7], fogCoord: false };
/** @param {any} inputs @param {any} active */
function fixedVertex(inputs, active){
    const fields = inputs.map((/** @type {any} */ v, /** @type {string} */ i)=>'@location(' + i + ') ' + v.name + ': vec' + v.components
        + 'f,').join('\n');
    /** @param {string} name @param {string} other */
    const read = (name, other)=>{
        const input = inputs.find((/** @type {any} */ i)=>i.name === name);
        if (!input)
        {
            return other;
        }
        const pad = input.components === 2 ? ',0.,1.' : input.components === 3 ? ',1.' : '';
        return 'vec4f(v.' + name + pad + ')';
    };
    return `
struct VertexIn { ${fields} }
${vertexOutStruct(vary, false)}
@vertex fn vertexMain(v: VertexIn) -> VertexOut {
    var out: VertexOut;
    let clip = uniforms.modelViewProjection * ${read('position', 'vec4f(0.,0.,0.,1.)')};
    out.position = ${CLIP_REMAP};
    out.color = ${read('color', 'uniforms.color')};
    ${vary.texcoords.filter(k=>active.has(k)).map(k=>'out.tc' + k + ' = uniforms.transform'
        + k + ' * '
        + read('texCoord' + k, 'vec4f(0.,0.,0.,1.)') + ';').join('\n')}
    return out;
}`;
}

/** @param {any} s @param {any} textures @param {string} test */
function fixedFragment(s, textures, test){
    const declarations = [];
    const stages = [];
    for (const { unit: k, target } of textures)
    {
        const cube = target === 'CUBE';
        const t = 64 + k * 32;
        const kind = cube ? 'cube' : '2d';
        const uv = 'input.tc' + k;
        declarations.push(`@group(0) @binding(${1+2*k}) var t${k}: texture_${kind}<f32>;
@group(0) @binding(${2+2*k}) var sm${k}: sampler;`);
        const coord = cube ? uv + '.xyz' : uv + '.xy / ' + uv + '.w';
        stages.push(`let tex${k} = textureSample(t${k},sm${k},${coord});`);
        if (s[t+3] === 0x2100)
        {
            stages.push('finalColor *= tex' + k + ';');
        }
        else if (s[t+3] === 0x8570)
        {
            /** @param {number} a @param {any} alpha */
            const arg = (a, alpha)=>{
                /** @type {any} */
                const source = s[t+(alpha ? 11 : 8)+a];
                /** @type {any} */
                const operand = s[t+(alpha ? 17 : 14)+a];
                const value = source === 0x1702 ? 'tex' + k : source === 0x8576
                    ? 'uniforms.envColor' + k : source === 0x8577
                        ? 'input.color' : 'finalColor';
                const field = alpha ? '.a' : operand >= 0x302 ? '.aaa' : '.rgb';
                return operand & 1 ? '(1. - ' + value + field + ')' : value + field;
            };
            /** @param {any} alpha */
            const combine = alpha=>{
                /** @type {any} */
                const op = s[t+(alpha ? 5 : 4)];
                const a = arg(0, alpha);
                const b = arg(1, alpha);
                const result = op === 0x1e01 ? a : op === 0x104 ? a + '+' + b : a + '*' + b;
                return '(' + result + ')*' + s[t+(alpha ? 7 : 6)] + '.0';
            };
            stages.push('finalColor = clamp(vec4f(' + combine(false) + ',' + combine(true)
                + '),vec4f(0.),vec4f(1.));');
        }
        else
        {
            throw new Error('unsupported texture environment ' + s[t+3]);
        }
    }
    return declarations.join('\n') + `
@fragment fn fragmentMain(input: VertexOut) -> @location(0) vec4f {
    var finalColor = input.color;
    ${stages.join('\n')}
    ${test}
    return finalColor;
}`;
}

/** @param {any} slots @param {any} program @param {number} offset */
function parameters(slots, program, offset){
    if (!program)
    {
        return;
    }
    const params = program.needs.params;
    if (params.length > 32)
    {
        throw new Error('program parameter limit');
    }
    const stage = program.ir.kind === 'vertex' ? 0 : 1024;
    for (let k = 0; k < params.length; k++)
    {
        const p = params[k];
        const at = (offset + k)*5;
        if (p.source === 'constant')
        {
            new Float32Array(slots.buffer, (at+1)*4, 4).set(p.values);
        }
        else if (p.source === 'matrix')
        {
            if (p.modifier && p.modifier !== 'transpose')
            {
                throw new Error('unsupported matrix ' + p.modifier);
            }
            /** @type {Record<string, number>} */
            const places = { modelview: 576, projection: 592, mvp: 608,
                texture: 624 + 16*(p.number || 0) };
            slots[at] = places[p.matrix] + p.row * (p.modifier ? 4 : 1);
            slots[at+1] = p.modifier ? 1 : 4;
        }
        else
        {
            slots[at] = (p.source === 'local' ? 2816 : 768) + stage + 4*p.index;
            slots[at+1] = 1;
        }
    }
}

/** @param {any} s @param {any} programs @param {any} inputs */
export function linkStages(s, programs, inputs){
    const vertex = programs.get(s[60]);
    const fragment = programs.get(s[61]);
    if ((s[60] && !vertex) || (s[61] && !fragment))
    {
        throw new Error('unlinked ARB program ' + s[60] + '/' + s[61]);
    }
    const test = s[10] & 32 ? 'if (!(finalColor.a > uniforms.alpha.x)) { discard; }' : '';
    const textures = fragment ? fragment.needs.textures : [];
    if (!fragment)
    {
        for (let unit = 0; unit < 8; unit++)
        {
            const enabled = s[66+unit*32];
            if (enabled)
            {
                textures.push({ unit, target: enabled & 2 ? 'CUBE' : '2D' });
            }
        }
    }
    const attributes = inputs.map((/** @type {any} */ v)=>({ name: canonicalAttribName(v.slot),
        components: v.size, scalar: 'f32' }));
    /** @type {any} */
    const vs = vertex ? emitVertex(vertex.ir, attributes, vary, 0)
        : { code: fixedVertex(attributes,
            new Set(fragment ? vary.texcoords : textures.map((/** @type {any} */ t)=>t.unit))) };
    /** @type {any} */
    const fs = fragment ? emitFragment(fragment.ir, 0, s[1], [test])
        : { code: fixedFragment(s, textures, test) };
    if (vs.error || fs.error)
    {
        throw new Error(vs.error || fs.error);
    }
    // Build WGSL fields and the matching vec4 gather list together. Omit unused
    // fixed-function state, then align only the stages present in this pipeline.
    const code = vs.code + fs.code;
    const slots = new Uint32Array(128*5);
    /** @type {any[]} */
    const fields = [];
    const used = new Set(Array.from(code.matchAll(/\buniforms\.(\w+)/g), m=>m[1]));
    let count = 0;
    /** @param {string} name @param {number} src */
    function field(name, src, vectors = 1){
        if (!used.has(name))
        {
            return;
        }
        const type = vectors === 4 ? 'mat4x4f' : vectors === 8 ? 'array<vec4f,8>' : 'vec4f';
        fields.push(name + ': ' + type + ',');
        for (let k = 0; k < vectors; k++)
        {
            const at = count++ * 5;
            if (src)
            {
                slots[at] = src + 4*k;
                slots[at+1] = 1;
            }
            else if (name === 'clipControl')
            {
                new Float32Array(slots.buffer, (at+1)*4, 4).set([1, 0.5, 0.5, 0]);
            }
        }
    }
    field('modelViewProjection', 608, 4);
    field('modelView', 576, 4);
    field('color', 28);
    field('clipControl', 0);
    field('secondary', 0);
    field('normal', 0);
    field('fogParams', 0);
    field('fogColor', 0);
    field('texCoord', 0, 8);
    for (let k = 0; k < 8; k++)
    {
        field('transform' + k, 624+16*k, 4);
        field('envColor' + k, 84+32*k);
    }
    field('alpha', 18);
    const blocks = [{ binding: 0, size: count*16, offset: 0 }];
    /** @param {any} program @param {number} binding */
    function stage(program, binding){
        if (!program)
        {
            return;
        }
        count = (count + 15) & ~15;
        const size = Math.max(1, program.needs.params.length)
            + (program.needs.genericFallbacks?.length ?? 0);
        if (size > 32 || count + size > 128)
        {
            throw new Error('program parameter limit');
        }
        blocks.push({ binding, size: size*16, offset: count*16 });
        parameters(slots, program, count);
        count += size;
    }
    stage(vertex, 17);
    stage(fragment, 18);
    const fixed = 'struct Fixed { ' + fields.join(' ') + ' }\n'
        + '@group(0) @binding(0) var<uniform> uniforms: Fixed;\n';
    return { code: 'diagnostic(off, derivative_uniformity);\n' + fixed + code,
        textures, slots, blocks, count };
}
