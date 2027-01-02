/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Programs of GLSL and of ARB's assembly for `gl-reference-gate.mjs`, whose every pixel has numbers
 * of its own: what the language has, written out (`gl-language.programs.txt`), in every version
 * that has it; each of its functions by all it takes (`glsl-catalog.js`); and assembled ones at
 * random, by a seed.
 */

import { readFileSync } from 'node:fs';
import { GLSL_CATALOG } from '../../modules/core/src/layers/graphics/opengl/glsl-catalog.js';

/** @typedef {import('./gl-program-draw.mjs').Program} Program */

/** Those the written-out ones are drawn in: the first that has it, and these. */
const VERSIONS = [110, 120, 130, 140, 150, 330, 400, 410, 420, 430, 440, 450];
const ALWAYS = [120, 330, 450];
/** What every fragment shader is given, by the names the text has. */
const GIVEN = 'uniform float f; uniform vec2 v2; uniform vec3 v3; uniform vec4 v4; uniform int i;'
    + ' uniform ivec4 iv4; uniform bool b; uniform mat2 m2; uniform mat3 m3; uniform mat4 m4;';

/**
 * @typedef {{ name: string, versions: string, parts: Record<string, string> }} Entry
 */

/** @returns {Entry[]} */
function written(){
    const text = readFileSync(new URL('./gl-language.programs.txt', import.meta.url), 'utf8');
    return text.split('\n## ').slice(1).map(block=>{
        const [head, ...lines] = block.trim().split('\n');
        const at = head.indexOf(' | ');
        const [versions, name] = [head.slice(0, at), head.slice(at + 3)];
        /** @type {Record<string, string>} */
        const parts = {};
        for (const line of lines)
        {
            const end = line.indexOf(': ');
            parts[line.slice(0, end)] = line.slice(end + 2).replace(/\\([nr\\])/g, (_, one)=>
                /** @type {Record<string, string>} */ ({ n: '\n', r: '\r', '\\': '\\' })[one]);
        }
        return { name, versions, parts };
    });
}

/**
 * A fragment shader of its parts, and a vertex shader that gives it what it reads.
 *
 * @param {Record<string, string>} parts @param {number} version @param {string} head
 * @returns {Record<string, string>}
 */
function framed(parts, version, head){
    const { declares = '', functions: own = '', body = '', gives = '', given = '', out } = parts;
    const late = version >= 130;
    const uniforms = `${GIVEN}${late ? ' uniform uint u;' : ''}\n`;
    const now = (/** @type {string} */ text)=>(version < 420 ? text
        : text.replace(/texture2D\(/g, 'texture('));
    const colour = out === 'data' || !late ? ''
        : `${out ? 'layout(location = 0) ' : ''}out vec4 oc;\n`;
    // A function that takes what is declared comes after it, and a uniform of a structure before.
    const first = /\bS q|sampler2D s\b/.test(declares);
    const all = [now(declares), colour, now(own)];
    return { vertex: `${head}${uniforms}${gives}\n${late ? 'in' : 'attribute'} vec4 p;\n`
        + `void main() { gl_Position = p; ${given} }`,
    fragment: `${head}${uniforms}${(first ? [all[2], all[0], all[1]] : all).join('\n')}\n`
        + `void main() { vec4 r; ${now(body)} ${out === 'data' ? 'gl_FragData[0]' : late ? 'oc'
            : 'gl_FragColor'} = r; }` };
}

/** What the language has, in the versions of the desktop. @returns {Program[]} */
export function language(){
    return written().flatMap(({ name, versions, parts })=>{
        const { body, draw, ...stages } = parts;
        if (!body)
        {
            return versions.split(', ').map(version=>({ name: `${name} ${version}`,
                stages: Object.fromEntries(Object.entries(stages).map(([stage, text])=>
                    [stage, `#version ${version}\n${text}`])),
                .../** @type {any} */ (draw ? { draw: draw.split(' ').map(Number) } : {}) }));
        }
        const [since, until] = versions.split('-').map(Number);
        const has = VERSIONS.filter(version=>version >= since && (!until || version <= until));
        return has.filter((version, k)=>k === 0 || ALWAYS.includes(version)).map(version=>({
            name: `${name} ${version}`,
            stages: framed(parts, version, `#version ${version}\n`) }));
    });
}

/** What is the desktop's alone: `varying` past 1.20, a name in #if that is none, ##, profiles. */
const DESKTOP = /varying|^preprocessor: (#if (of|defined)|##|GL_core)/;

/** The same in the versions of OpenGL ES, what of them has it. @returns {Program[]} */
export function embedded(){
    const precise = 'precision highp float; precision highp int;';
    const later = `${precise} ${['sampler2DArray', 'sampler3D', 'isampler2D', 'usampler2D',
        'sampler2DShadow'].map(one=>`precision highp ${one};`).join(' ')}`;
    const shared = written().filter(one=>one.parts.body && !DESKTOP.test(one.name));
    return shared.flatMap(({ name, versions, parts })=>{
        const [since, until = 0] = versions.split('-').map(Number);
        return /** @type {[string, number][]} */ ([['100', 110], ['300 es', 330], ['310 es', 430],
            ['320 es', 450]]).filter(([version, like])=>since <= (version === '100' ? 120 : like)
            && !(version !== '100' && until && until < 130)).map(([version, like])=>{
            const old = version === '100';
            const as = Math.min(old ? Math.max(110, since) : Math.max(130, since), until || like);
            const stages = framed(parts, as, `#version ${version}\n${old ? precise : later}\n`);
            return { name: `${name} ${version}`, stages: old ? stages
                : Object.fromEntries(Object.entries(stages).map(([stage, text])=>
                    [stage, text.replace(/texture2D\(/g, 'texture(')])) };
        });
    });
}

const [X, Y] = ['gl_FragCoord.x', 'gl_FragCoord.y'];
/** @param {string} type */
const sizeOf = type=>Number(/vec(\d)/.exec(type)?.[1] ?? 1);
/** @param {string} type @returns {[number, number] | null}  its columns and rows */
const matrixOf = type=>{
    const found = /mat(\d)(?:x(\d))?/.exec(type);
    return found && [Number(found[1]), Number(found[2] ?? found[1])];
};
/** The first version that has a type. @param {string} type */
const typeSince = type=>(/^d|CubeArray/.test(type) ? 400 : /Rect|Buffer/.test(type) ? 140
    : 130);
/** And a function, where that is later than its types. @type {[RegExp, number][]} */
const SINCE = [[/^textureQueryLevels$/, 430], [/^(inverse|texelFetchOffset|textureSize)$/, 150],
    [/^(determinant|floatBits|intBits|uintBits)/, 330],
    [/^(textureQuery|textureGather|fma|frexp|ldexp|bitfield|bitCount|find[LM]SB|uaddCarry|usub)/, 400],
    [/^([ui]mulExtended|packDouble|unpackDouble|interpolate)/, 400],
    [/^(un)?pack(Unorm|Snorm|Half)/, 420],
    [/^(anyInvocation|allInvocations)/, 460], [/^dFd[xy](Fine|Coarse)|^fwidth(Fine|Coarse)/, 450]];
/** @param {string} name @param {readonly string[]} types */
const sinceOf = (name, types)=>Math.max(SINCE.find(([of])=>of.test(name))?.[1] ?? 130,
    // mix() that picks whole numbers.
    name === 'mix' && /^[iub]/.test(types[0]) ? 450 : 0, ...types.map(typeSince));

/** What a function takes that is not any number: between nought and one and the like.
 * @type {Record<string, string>} */
const RANGES = { asin: 'unit', acos: 'unit', atanh: 'unit', acosh: 'large', log: 'positive',
    log2: 'positive', sqrt: 'positive', inversesqrt: 'positive', pow: 'positive', mod: 'divisor',
    clamp: 'bounds', smoothstep: 'edges', refract: 'normals', tan: 'small', exp: 'small',
    exp2: 'small', sinh: 'small', cosh: 'small' };

/** A number of a pixel's own, for a component of an argument, far from where a function steps.
 * @param {string} range @param {number} k @param {number} c */
function real(range, k, c){
    const unit = `((${X} * ${[3, 5, 7][(k + c) % 3]}. + ${Y} * ${[11, 13, 17][(k + c) % 3]}.)`
        + ' / 200.)';
    const any = [`((${X} - 4.) * 1.3 + ${Y} * .37 + ${(k * 0.61 + c * 0.83 + 0.007).toFixed(3)})`,
        `((${Y} - 3.) * 1.1 - ${X} * .29 + ${(k * 0.47 - c * 0.71 + 0.007).toFixed(3)})`,
        `(${X} * .9 - ${Y} * .7 + ${(k * 0.3 + c * 0.5 + 0.007).toFixed(3)})`][(k + c) % 3];
    switch (range)
    {
        case 'unit': return `(${unit} * 1.9 - .95)`;
        case 'large': return `(${unit} * 9. + 1.01)`;
        case 'positive': return `(${unit} * 9. + .02)`;
        case 'small': return `(${unit} * 2.6 - 1.3)`;
        case 'divisor': return k === 1 ? `(${unit} * 3. + .3)` : any;
        case 'bounds': return k > 0 ? `(${unit} + ${k === 1 ? '-1.' : '1.'})` : any;
        case 'edges': return k < 2 ? `(${unit} + ${k === 0 ? '-2.' : '2.'})` : any;
        case 'normals': return k === 2 ? unit : any;
        default: return any;
    }
}

/** @param {string} type @param {(c: number) => string} one */
const made = (type, one)=>{
    const size = sizeOf(type);
    const all = Array.from({ length: size }, (_, c)=>one(c));
    return size === 1 && /^(float|double|bool)$/.test(type) ? all[0] : `${type}(${all.join(', ')})`;
};

/** An argument. @param {string} name @param {number} k @param {string} type */
function argument(name, k, type){
    const shape = matrixOf(type);
    if (shape)
    {
        const [columns, rows] = shape;
        return `${type}(${Array.from({ length: columns * rows }, (_, c)=>
            `${real('', k, c)}${c % (rows + 1) === 0 ? ' + 9.' : ''}`).join(', ')})`;
    }
    if (/^b/.test(type))
    {
        return made(type, c=>`(int(${X}) + int(${Y}) * ${c + 1} + ${k}) % ${2 + c % 2} == 0`);
    }
    if (/^(u?int|[iu]vec)/.test(type))
    {
        const bits = /bitfield/.test(name) && k >= (name === 'bitfieldInsert' ? 2 : 1)
            || name === 'ldexp';
        const signed = !type.startsWith('u');
        return made(type, c=>(bits ? `(int(${X}) + ${c + k * 3}) % 9`
            : `(int(${X}) - ${signed ? 4 : 0}) * ${[7, 1234567, 13][(k + c) % 3]}`
                + ` + int(${Y}) * ${[3, signed ? -98765 : 98765, 5][(k + c) % 3]}`));
    }
    const range = RANGES[name] ?? '';
    const given = made(type, c=>real(range, k, c));
    return range === 'normals' && k < 2 ? sizeOf(type) > 1 ? `normalize(${given})` : '1.' : given;
}

/** A value's numbers, one after another. @param {string} type @param {string} name */
function numbersOf(type, name){
    const shape = matrixOf(type);
    return shape ? Array.from({ length: shape[0] * shape[1] }, (_, k)=>
        `float(${name}[${Math.floor(k / shape[1])}][${k % shape[1]}])`)
        : sizeOf(type) > 1 ? [...'xyzw'.slice(0, sizeOf(type))].map(lane=>`float(${name}.${lane})`)
            : [`float(${name})`];
}

/** A fragment shader that leaves four numbers.
 * @param {string} name @param {number} version @param {string} declares @param {string} does
 * @param {readonly string[]} numbers @returns {Program} */
const leaving = (name, version, declares, does, numbers)=>({ name: `${name} ${version}`, stages: {
    vertex: `#version ${version}\nin vec4 p; void main() { gl_Position = p; }`,
    fragment: `#version ${version}\n${declares}out vec4 c; void main() { ${does} c = vec4(${
        [...numbers, '0.', '0.', '0.'].slice(0, 4).join(', ')}); }` } });

/** Each function of numbers, by all it takes. @returns {Program[]} */
export function functions(){
    /** @type {Program[]} */
    const all = [];
    for (const [, name, returns, params, outs] of /** @type {any[]} */ (GLSL_CATALOG))
    {
        if (/sampler|image|atomic|subpass/i.test(params.join()) || /arrier/.test(name)
            || /^(image|Emit|End|noise|interpolate|ftransform|a(ny|ll)Invocation|atomic|Compute)/
                .test(name))
        {
            continue;
        }
        // Of what it gives back through an argument: twice the place, and one more where it takes.
        const gives = (/** @type {number} */ k)=>outs.includes(2 * k) || outs.includes(2 * k + 1);
        const takes = (/** @type {number} */ k)=>!gives(k) || outs.includes(2 * k + 1);
        const does = params.map((/** @type {string} */ type, /** @type {number} */ k)=>(
            `${type} a${k}${takes(k) ? ` = ${argument(name, k, type)}` : ''};`));
        const call = `${name}(${params.map((/** @type {string} */ _, /** @type {number} */ k)=>
            `a${k}`).join(', ')});`;
        does.push(returns === 'void' ? call : `${returns} x = ${call}`);
        const numbers = [...returns === 'void' ? [] : numbersOf(returns, 'x'),
            ...params.flatMap((/** @type {string} */ type, /** @type {number} */ k)=>
                (gives(k) ? numbersOf(type, `a${k}`) : []))];
        for (let at = 0; at < numbers.length; at += 4)
        {
            all.push(leaving(`${name}(${params.join(', ')})${at ? ` from ${at}` : ''}`,
                sinceOf(name, [...params, returns]), '', does.join(' '),
                numbers.slice(at, at + 4)));
        }
    }
    return all;
}

/** Where a lookup looks, a place of a pixel's own within the texture and none at a texel's edge.
 * @param {string} name @param {string} sampler @param {string} type @returns {string} */
function place(name, sampler, type){
    const kind = /** @type {string[]} */ (/(1D|2DRect|2D|3D|Cube|Buffer)/.exec(sampler))[1];
    const [array, shadow] = [/Array/.test(sampler), /Shadow/.test(sampler)];
    const size = { '1D': 1, Buffer: 1, '2D': 2, '2DRect': 2, '3D': 3, Cube: 3 }[kind] ?? 2;
    const count = sizeOf(type);
    if (/Fetch/.test(name))
    {
        const half = /Rect|Buffer/.test(sampler) ? '' : ' / 2';
        const within = /Offset/.test(name) ? ' % 3' : '';
        const deep = kind === '3D' ? `int(${X}) / ${within ? 8 : 4}` : `int(${X}) / 2`;
        const row = array && size === 1 ? `int(${Y}) / 2`
            : `int(${Y})${half}${within}${within ? ' + 1' : ''}`;
        return made(type, c=>[`int(${X})${half}${within}`, row, deep][c]);
    }
    const scale = kind === '2DRect' ? 7.3 : 0.91;
    /** @type {string[]} */
    const all = (kind === 'Cube' ? [`(${X} - 4.1) * .11`, `(${Y} - 3.8) * .12`, '1.']
        : [`${X} * ${(scale / 8).toFixed(4)} + .013`, `${Y} * ${(scale / 8).toFixed(4)} + .017`,
            `(${X} + ${Y}) * .057 + .02`]).slice(0, size);
    array && all.push(kind === 'Cube' ? `${X} * .4 - .4` : `${X} * .5 - .3`);
    const projected = /Proj/.test(name);
    const room = count - Number(projected);
    // A line's reference is the third all the same.
    kind === '1D' && shadow && !array && all.push('0.');
    shadow && all.length < room && all.push(REFERENCE);
    while (all.length < room)
    {
        all.push('.3');
    }
    return made(type, c=>(!projected ? all[c] : c === room ? '1.25' : `(${all[c]}) * 1.25`));
}
const REFERENCE = `(${Y} * .1 + .07)`;

/** Each function of textures, by every sampler. @returns {Program[]} */
export function lookups(){
    /** @type {Program[]} */
    const all = [];
    for (const [, name, returns, params, outs] of /** @type {any[]} */ (GLSL_CATALOG))
    {
        const [sampler, ...rest] = params;
        // 1.10's own names are in the programs written out, and a texel has one sample here.
        if (!/sampler/.test(sampler ?? '') || /MS/.test(sampler) || outs.length > 0
            || /^(texture|shadow)(1D|2D|3D|Cube)/.test(name))
        {
            continue;
        }
        const [moved, fetched] = [/Offset/.test(name), /Fetch/.test(name)];
        const last = rest.length - 1;
        const args = rest.map((/** @type {string} */ type, /** @type {number} */ k)=>{
            const steps = Array.from({ length: sizeOf(type) }, (_, c)=>c);
            if (type === 'ivec2[]')
            {
                return 'ivec2[4](ivec2(0), ivec2(1, 0), ivec2(-1, 2), ivec2(2, -1))';
            }
            if (name === 'textureSize')
            {
                return '1';
            }
            if (k === 0)
            {
                return place(name, sampler, type);
            }
            if (moved && /^i/.test(type) && !(fetched && k !== last))
            {
                return sizeOf(type) > 1 ? `${type}(${steps.map(c=>(c === 1 ? -1 : 1)).join(', ')})`
                    : '1';
            }
            if (/^i/.test(type))
            {
                return /Buffer/.test(sampler) ? '0' : '1';
            }
            if (/Grad/.test(name))
            {
                const far = /Rect/.test(sampler) ? '2.1' : '.27';
                const way = k === last - Number(moved) ? 1 : 0;
                return made(type, c=>(c === way ? far : '.01'));
            }
            return /Lod/.test(name) ? '1.' : /Shadow/.test(sampler) && (k !== last
                || /CubeArray/.test(sampler) || /Gather/.test(name)) ? REFERENCE : '1.2';
        });
        // Those of four by four texels have no level past the first (`KINDS`).
        const q = /^sampler2D(Array)?$/.test(sampler) ? 'mip' : 'q';
        all.push(leaving(`${name}(${params.join(', ')})`, sinceOf(name, params),
            `uniform ${sampler} ${q}; `, `${returns} x = ${name}(${[q, ...args].join(', ')});`,
            numbersOf(returns, 'x')));
    }
    return all;
}

/** By its name: how many it takes, and whether each is one number. @type {[string, number][]} */
const VECTORS = [['ABS', 1], ['ADD', 2], ['DP3', 2], ['DP4', 2], ['DPH', 2], ['DST', 2], ['FLR', 1],
    ['FRC', 1], ['LIT', 1], ['MAD', 3], ['MAX', 2], ['MIN', 2], ['MOV', 1], ['MUL', 2], ['SGE', 2],
    ['SLT', 2], ['SUB', 2], ['XPD', 2]];
/** @type {[string, number][]} */
const SCALARS = [['EX2', 1], ['LG2', 1], ['POW', 2], ['RCP', 1], ['RSQ', 1]];
/** @type {Record<'vertex' | 'fragment', { vectors: [string, number][], scalars: [string, number][],
 *     read: string[] }>} */
const ASSEMBLED = {
    fragment: { vectors: [...VECTORS, ['CMP', 3], ['LRP', 3]],
        scalars: [...SCALARS, ['COS', 1], ['SIN', 1], ['SCS', 1]],
        read: ['fragment.texcoord[0]', 'fragment.texcoord[1]', 'fragment.color',
            'fragment.color.secondary', 'program.env[1]', 'program.local[2]', 'c', 'd'] },
    vertex: { vectors: VECTORS, scalars: [...SCALARS, ['EXP', 1], ['LOG', 1]],
        read: ['vertex.attrib[0]', 'vertex.texcoord[1]', 'vertex.color', 'vertex.normal',
            'program.env[1]', 'program.local[2]', 'c', 'd'] } };

/** @param {number} seed @returns {(below: number) => number} */
function chance(seed){
    let state = seed >>> 0;
    return below=>{
        state = Math.imul(state, 1664525) + 1013904223 >>> 0;
        return Math.floor((state >>> 8) / 0x1000000 * below);
    };
}

/** One of one to four instructions, its operands turned, negated and masked at random.
 * @param {'vertex' | 'fragment'} stage @param {number} seed @returns {Program} */
function assembledBy(stage, seed){
    const pick = chance(seed * 7919 + (stage === 'vertex' ? 5 : 0));
    const { vectors, scalars, read } = ASSEMBLED[stage];
    const lane = ()=>'xyzw'[pick(4)];
    /** @type {string[]} */
    const lines = [];
    /** @type {string[]} */
    const written_ = [];
    let spare = 0;
    /** What an instruction reads, through a register: one may read one parameter alone.
     * @param {boolean} scalar @param {boolean} positive */
    const operand = (scalar, positive)=>{
        let from = written_.length > 0 && pick(2) ? written_[pick(written_.length)]
            : read[pick(read.length)];
        if (!from.startsWith('R'))
        {
            lines.push(`MOV T${spare % 3}, ${from};`);
            from = `T${spare++ % 3}`;
        }
        positive && lines.push(`ABS ${from}, ${from};`, `ADD ${from}, ${from}, {.3, .4, .5, .6};`);
        const turned = pick(4);
        return `${!positive && pick(3) === 0 ? '-' : ''}${from}${scalar || turned === 0
            ? `.${lane()}` : turned === 1 ? `.${lane()}${lane()}${lane()}${lane()}` : ''}`;
    };
    for (let k = 0; k < 1 + seed % 4; k++)
    {
        const scalar = pick(3) === 0;
        const from = scalar ? scalars : vectors;
        const [name, count] = from[pick(from.length)];
        const given = Array.from({ length: count }, (_, at)=>operand(scalar,
            /^(LG2|LOG|RSQ|RCP)$/.test(name) || name === 'POW' && at === 0
                || name === 'LIT'));
        const into = `R${written_.length === 0 ? 0 : pick(2) ? k % 3 : pick(3)}`;
        const some = pick(3) === 0 ? [...'xyzw'].filter(()=>pick(2)).join('') : '';
        const mask = name === 'SCS' ? ['', 'x', 'y', 'xy'][pick(4)]
            : name === 'XPD' ? ['', 'xyz', 'y'][pick(3)] : some;
        const held = stage === 'fragment' && pick(4) === 0 ? '_SAT' : '';
        written_.includes(into) || lines.push(`MOV ${into}, c;`) && written_.push(into);
        lines.push(`${name}${held} ${into}${mask && `.${mask}`}, ${given.join(', ')};`);
        // What these leave open.
        /^(SCS|XPD)$/.test(name) && lines.push(`MOV ${into}.w, c;`);
        name === 'SCS' && lines.push(`MOV ${into}.z, c;`);
    }
    const [one, two] = written_;
    lines.push(two && pick(2) ? `ADD O, ${one}, ${two};` : `MOV O, ${written_.at(-1)};`);
    const body = `TEMP R0, R1, R2, T0, T1, T2;\nPARAM c = {.6, -.35, 1.7, .9};\nPARAM d = .45;\n`;
    const text = `${lines.join('\n')}\nEND`;
    return { name: `an assembled ${stage} program, ${seed}`, stages: stage === 'fragment' ? {
        arbVertex: `!!ARBvp1.0
MOV result.position, vertex.attrib[0];
MOV result.texcoord[0], vertex.attrib[0];
MUL result.texcoord[1], vertex.attrib[0].yxzw, {.5, 2., 1., 1.};
MOV result.color, vertex.color;
MOV result.color.secondary, {.2, .7, .4, 1.};
END`,
        arbFragment: `!!ARBfp1.0\n${body}OUTPUT O = result.color;\n${text}` } : {
        arbVertex: `!!ARBvp1.0\n${body}OUTPUT O = result.texcoord[2];
MOV result.position, vertex.attrib[0];\n${text}`,
        arbFragment: '!!ARBfp1.0\nMOV result.color, fragment.texcoord[2];\nEND' } };
}

/** @param {number} count  of each stage @returns {Program[]} */
export const assembled = (count = 700)=>/** @type {('vertex' | 'fragment')[]} */ (['fragment',
    'vertex']).flatMap(stage=>Array.from({ length: count }, (_, k)=>assembledBy(stage, k + 1)));
