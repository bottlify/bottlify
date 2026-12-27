/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** GL program translation stays beside the existing ARB compiler. No renderer imports. */
import { utf8 } from '../../../../system/text.js';
import { canonicalAttribName, parseProgram } from '../../opengl/arb-program.js';
import { CLIP_REMAP, emitVertex, emitFragment, needsOf, vertexOutStruct } from '../../opengl/arb-wgsl.js';

export function programOf(bytes){
    const ir = parseProgram(utf8.decode(bytes));
    if (ir.error)
    {
        throw new Error('ARB compilation: ' + ir.error.message);
    }
    const { needs, error } = needsOf(ir);
    if (error)
    {
        throw new Error(error);
    }
    return { ir, needs };
}

const fixed = `
struct Fixed {
    modelViewProjection: mat4x4f,
    modelView: mat4x4f,
    color: vec4f,
    clipControl: vec4f,
    secondary: vec4f,
    normal: vec4f,
    fogParams: vec4f,
    fogColor: vec4f,
    texCoord: array<vec4f,8>,
    transform: array<mat4x4f,8>,
    envColor: array<vec4f,8>,
    alpha: vec4f,
}
@group(0) @binding(0) var<uniform> uniforms: Fixed;
`;
const vary = { texcoords: [0, 1, 2, 3, 4, 5, 6, 7], fogCoord: false };
function fixedVertex(inputs){
    const fields = inputs.map((v, i)=>'@location(' + i + ') ' + v.name + ': vec' + v.components
        + 'f,').join('\n');
    const read = (name, other)=>{
        const input = inputs.find(i=>i.name === name);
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
    ${vary.texcoords.map(k=>'out.tc' + k + ' = uniforms.transform[' + k + '] * '
        + read('texCoord' + k, 'vec4f(0.,0.,0.,1.)') + ';').join('\n')}
    return out;
}`;
}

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
            const arg = (a, alpha)=>{
                const source = s[t+(alpha ? 11 : 8)+a];
                const operand = s[t+(alpha ? 17 : 14)+a];
                const value = source === 0x1702 ? 'tex' + k : source === 0x8576
                    ? 'uniforms.envColor[' + k + ']' : source === 0x8577
                        ? 'input.color' : 'finalColor';
                const field = alpha ? '.a' : operand >= 0x302 ? '.aaa' : '.rgb';
                return operand & 1 ? '(1. - ' + value + field + ')' : value + field;
            };
            const combine = alpha=>{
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
            const base = { modelview: 576, projection: 592, mvp: 608,
                texture: 624 + 16*(p.number || 0) }[p.matrix];
            slots[at] = base + p.row * (p.modifier ? 4 : 1);
            slots[at+1] = p.modifier ? 1 : 4;
        }
        else
        {
            slots[at] = (p.source === 'local' ? 2816 : 768) + stage + 4*p.index;
            slots[at+1] = 1;
        }
    }
}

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
    const attributes = inputs.map(v=>({ name: canonicalAttribName(v.slot),
        components: v.size, scalar: 'f32' }));
    const vs = vertex ? emitVertex(vertex.ir, attributes, vary, 0)
        : { code: fixedVertex(attributes) };
    const fs = fragment ? emitFragment(fragment.ir, 0, s[1], [test])
        : { code: fixedFragment(s, textures, test) };
    if (vs.error || fs.error)
    {
        throw new Error(vs.error || fs.error);
    }
    const slots = new Uint32Array(128*5);
    const from = (k, src)=>{
        slots[5*k] = src;
        slots[5*k+1] = 1;
    };
    for (let k = 0; k < 4; k++)
    {
        from(k, 608+4*k);
        from(4+k, 576+4*k);
    }
    from(8, 28);
    new Float32Array(slots.buffer, 4*(5*9+1), 4).set([1, 0.5, 0.5, 0]);
    for (let k = 0; k < 32; k++)
    {
        from(22+k, 624+4*k);
    }
    for (let k = 0; k < 8; k++)
    {
        from(54+k, 84+32*k);
    }
    from(62, 18);
    parameters(slots, vertex, 64);
    parameters(slots, fragment, 96);
    return { code: 'diagnostic(off, derivative_uniformity);\n' + fixed + vs.code + fs.code,
        textures, slots };
}
