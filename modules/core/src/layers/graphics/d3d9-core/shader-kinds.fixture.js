/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A small shader for each thing the Direct3D 8 and 9 shader specifications allow: every version,
 * instruction, register, modifier and way of flow, one at a time, as their tokens (D3D9's
 * `D3DSIO_*`, `D3DSPR_*`, `D3DSPSM_*`, `D3DSPDM_*`). What a program may create, a translator takes.
 */

const [TEMP, INPUT, CONST, ADDR, RASTOUT, ATTROUT, OUTPUT, CONSTINT, COLOROUT, DEPTHOUT, SAMPLER]
    = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const TEXTURE = 3, [CONST2, CONST3, CONST4, CONSTBOOL, LOOP, , MISC, LABEL, PREDICATE]
    = [11, 12, 13, 14, 15, 16, 17, 18, 19];
const SAME = 0xe4;

/** The register types, by their names in the assembler. */
export const FILE = Object.freeze({ r: TEMP, v: INPUT, c: CONST, t: TEXTURE, a: ADDR, oPos: RASTOUT,
    o: OUTPUT, i: CONSTINT, oC: COLOROUT, s: SAMPLER, b: CONSTBOOL, aL: LOOP, l: LABEL,
    p: PREDICATE });
/** @param {number} type @param {number} index */
const register = (type, index)=>(0x80000000 | (type & 7) << 28 | (type & 0x18) << 8 | index) >>> 0;
/** @param {number} type @param {number} index @param {number} [mask] @param {number} [modifier]
 * @param {number} [shift] */
export const to = (type, index, mask = 15, modifier = 0, shift = 0)=>[
    (register(type, index) | mask << 16 | modifier << 20 | (shift & 15) << 24) >>> 0];
/** @param {number} type @param {number} index @param {number} [swizzle] @param {number} [modifier] */
export const from = (type, index, swizzle = SAME, modifier = 0)=>[
    (register(type, index) | swizzle << 16 | modifier << 24) >>> 0];
/** An operand indexed by another: `c[a0.x + 2]`. @param {number[]} operand @param {number[]} by */
export const indexed = (operand, by)=>[(operand[0] | 1 << 13) >>> 0, ...by];

/** @typedef {{ kind: 'vs' | 'ps', major: number, minor: number, eight?: boolean }} Version */

/** @param {Pick<Version, 'major'>} version */
export function writer({ major }){
    /** @param {number} opcode @param {number[][]} operands @param {number} [control]
     * @param {number[]} [predicate] */
    const op = (opcode, operands, control = 0, predicate)=>{
        const rest = operands.flat();
        const words = predicate ? [rest[0], ...predicate, ...rest.slice(1)] : rest;
        const length = major >= 2 ? words.length << 24 : 0;
        return [(opcode | control << 16 | length | (predicate ? 1 << 28 : 0)) >>> 0, ...words];
    };
    return op;
}
const float = (/** @type {number} */ value)=>new Uint32Array(Float32Array.of(value).buffer)[0];
const ONES = [1, 0.5, 0.25, 2].map(float);
/** Numbers written in a shader that an instruction may have no number for: WGSL refuses a whole
 * shader that divides by a zero, or passes the largest float, where it can work that out itself. */
const EDGES = [0, -1, 1e38, -3e38, Infinity, NaN];

/** What every version has, and from which on: `[name, opcode, sources, versions]`. A matrix takes
 * its rows from constants. @type {[string, number, number, (v: Version) => boolean][]} */
const MATH = [
    ['mov', 1, 1, ()=>true], ['add', 2, 2, ()=>true], ['sub', 3, 2, ()=>true],
    ['mad', 4, 3, ()=>true], ['mul', 5, 2, ()=>true],
    ['rcp', 6, 1, v=>v.kind === 'vs' || v.major > 1],
    ['rsq', 7, 1, v=>v.kind === 'vs' || v.major > 1],
    ['dp3', 8, 2, ()=>true], ['dp4', 9, 2, v=>v.kind === 'vs' || v.major > 1 || v.minor > 1],
    ['min', 10, 2, v=>v.kind === 'vs' || v.major > 1],
    ['max', 11, 2, v=>v.kind === 'vs' || v.major > 1],
    ['slt', 12, 2, v=>v.kind === 'vs'], ['sge', 13, 2, v=>v.kind === 'vs'],
    ['exp', 14, 1, v=>v.kind === 'vs' || v.major > 1],
    ['log', 15, 1, v=>v.kind === 'vs' || v.major > 1],
    ['lit', 16, 1, v=>v.kind === 'vs'], ['dst', 17, 2, v=>v.kind === 'vs'],
    ['lrp', 18, 3, v=>v.kind === 'ps' || v.major > 1],
    ['frc', 19, 1, v=>v.kind === 'vs' || v.major > 1],
    ['m4x4', 20, 2, v=>v.kind === 'vs' || v.major > 1],
    ['m4x3', 21, 2, v=>v.kind === 'vs' || v.major > 1],
    ['m3x4', 22, 2, v=>v.kind === 'vs' || v.major > 1],
    ['m3x3', 23, 2, v=>v.kind === 'vs' || v.major > 1],
    ['m3x2', 24, 2, v=>v.kind === 'vs' || v.major > 1],
    ['pow', 32, 2, v=>v.major > 1], ['crs', 33, 2, v=>v.major > 1],
    ['sgn', 34, 3, v=>v.kind === 'vs' && v.major > 1],
    ['abs', 35, 1, v=>v.major > 1], ['nrm', 36, 1, v=>v.major > 1],
    ['expp', 78, 1, v=>v.kind === 'vs'], ['logp', 79, 1, v=>v.kind === 'vs'],
    ['cnd', 80, 3, v=>v.kind === 'ps' && v.major === 1],
    ['cmp', 88, 3, v=>v.kind === 'ps' && (v.major > 1 || v.minor > 1)],
    ['dp2add', 90, 3, v=>v.kind === 'ps' && v.major > 1],
    ['dsx', 91, 1, v=>v.kind === 'ps' && (v.major > 2 || v.minor > 0 && v.major === 2)],
    ['dsy', 92, 1, v=>v.kind === 'ps' && (v.major > 2 || v.minor > 0 && v.major === 2)],
];
/** Every source modifier, by the versions that have it: of a 1.x pixel shader all but the last two
 * and `not`, and the divided ones are `texld`'s alone. */
const MODIFIERS = { neg: 1, bias: 2, biasneg: 3, sign: 4, signneg: 5, comp: 6, x2: 7, x2neg: 8,
    abs: 11, absneg: 12 };

/** The versions, those of software processing among them. @type {[string, Version][]} */
export const VERSIONS = [
    ...[0, 1].map(minor=>/** @type {[string, Version]} */ (
        [`vs_1_${minor}`, { kind: 'vs', major: 1, minor }])),
    ['vs_2_0', { kind: 'vs', major: 2, minor: 0 }], ['vs_2_a', { kind: 'vs', major: 2, minor: 1 }],
    ['vs_2_sw', { kind: 'vs', major: 2, minor: 255 }],
    ['vs_3_0', { kind: 'vs', major: 3, minor: 0 }],
    ['vs_3_sw', { kind: 'vs', major: 3, minor: 255 }],
    ...[0, 1, 2, 3, 4].map(minor=>/** @type {[string, Version]} */ (
        [`ps_1_${minor}`, { kind: 'ps', major: 1, minor }])),
    ['ps_2_0', { kind: 'ps', major: 2, minor: 0 }], ['ps_2_a', { kind: 'ps', major: 2, minor: 1 }],
    ['ps_2_sw', { kind: 'ps', major: 2, minor: 255 }],
    ['ps_3_0', { kind: 'ps', major: 3, minor: 0 }],
    ['ps_3_sw', { kind: 'ps', major: 3, minor: 255 }],
];

/** Constants past c2047, which software processing alone has (8,192 of them), and nothing here
 * keeps yet: such a shader is a loss, said. */
export const NOT_TAKEN = new Set(['vs_2_sw', 'vs_3_sw'].flatMap(version=>
    ['c2048', 'c4096', 'c8191'].map(name=>`${version} ${name}`)));

/**
 * The shaders of a version, each by what is in it.
 *
 * @param {Version} version @returns {[string, Uint32Array][]}
 */
export function shadersOf(version){
    const { kind, major, minor } = version;
    const vertex = kind === 'vs', old = !vertex && major === 1, three = major === 3;
    const extended = three || major === 2 && minor > 0;
    const op = writer(version);
    const dcl = (/** @type {number} */ usage, /** @type {number[]} */ dest, index = 0)=>
        op(31, [[(0x80000000 | usage | index << 16) >>> 0], dest]);
    const sampler = (/** @type {number} */ n, texture = 2)=>
        op(31, [[(0x80000000 | texture << 27) >>> 0], to(SAMPLER, n)]);
    /** @type {[string, Uint32Array][]} */
    const all = [];
    const output = vertex ? to(three ? OUTPUT : RASTOUT, 0) : old ? to(TEMP, 0) : to(COLOROUT, 0);
    const input = old ? from(INPUT, 0) : vertex || three ? from(INPUT, 0) : from(TEXTURE, 0);
    const head = [
        ...vertex ? [dcl(0, to(INPUT, 0)), dcl(5, to(INPUT, 1))] : [],
        ...vertex && three ? [dcl(0, to(OUTPUT, 0)), dcl(5, to(OUTPUT, 1))] : [],
        ...!vertex && three ? [dcl(5, to(INPUT, 0)), dcl(10, to(INPUT, 1))] : [],
        ...!vertex && major === 2 ? [dcl(0, to(TEXTURE, 0)), dcl(0, to(INPUT, 0))] : [],
    ];
    /** @param {string} name @param {number[][]} body @param {{ first?: number[][], last?: number[][] }} [with_] */
    const add = (name, body, { first = [], last } = {})=>{
        const token = ((vertex ? 0xfffe : 0xffff) << 16 | major << 8 | minor) >>> 0;
        const end = last ?? (old ? [op(1, [to(TEMP, 0), from(TEMP, 0)])]
            : [op(1, [output, from(TEMP, 0)])]);
        all.push([name, Uint32Array.from([token, ...[...head, ...first, op(1, [to(TEMP, 0), input]),
            ...body, ...end].flat(), 0xffff])]);
    };
    const r0 = from(TEMP, 0), r1 = to(TEMP, 1), c0 = from(CONST, 0), c4 = from(CONST, 4);
    for (const [name, opcode, sources, has] of MATH)
    {
        if (!has(version))
        {
            continue;
        }
        const scalar = [6, 7, 14, 15, 32, 78, 79].includes(opcode);
        const given = [scalar ? from(TEMP, 0, 0xff) : r0,
            opcode >= 20 && opcode <= 24 ? c4 : opcode === 32 ? from(CONST, 0, 0) : c0, c4];
        const mask = { 21: 7, 23: 7, 24: 3, 33: 7 }[opcode] ?? 15;
        const args = opcode === 34 ? [r0, from(TEMP, 2), from(TEMP, 3)] : given.slice(0, sources);
        add(name, [op(opcode, [to(TEMP, 1, mask), ...args])]);
        add(`${name}_sat`, [op(opcode, [to(TEMP, 1, mask, 1), ...args])]);
        if (!vertex)
        {
            add(`${name}_pp`, major > 1 ? [op(opcode, [to(TEMP, 1, mask, 2), ...args])] : []);
        }
        for (const edge of opcode >= 20 && opcode <= 24 ? [] : EDGES)
        {
            // `sgn` has two registers of its own to work in.
            const c1 = from(CONST, 1);
            add(`${name} of def ${edge}`, [op(opcode, [to(TEMP, 1, mask), ...opcode === 34
                ? [c1, ...args.slice(1)] : args.map(()=>scalar ? from(CONST, 1, 0xff) : c1)])],
            { first: [op(81, [to(CONST, 1), Array(4).fill(float(edge))])] });
        }
        if (extended)
        {
            add(`(p0) ${name}`, [op(94, [to(PREDICATE, 0), r0, c0], 1),
                op(opcode, [to(TEMP, 1, mask), ...args], 0, from(PREDICATE, 0))]);
        }
    }
    add('nop', [op(0, [])]);
    add('def', [op(1, [r1, from(CONST, 1)])], { first: [op(81, [to(CONST, 1), ONES])] });
    for (const mask of [1, 2, 4, 8, 7, 8 | 1, 12].filter(one=>!old || [7, 8, 15].includes(one)
        || minor === 4))
    {
        add(`mov r1, mask ${mask}`, [op(1, [to(TEMP, 1, mask), r0])]);
    }
    for (const swizzle of [0x00, 0x55, 0xaa, 0xff, 0x1b, 0xc9].filter(one=>!old
        || one === 0xff || one === 0xaa || minor === 4 && [0, 0x55].includes(one)))
    {
        add(`mov r1, swizzle ${swizzle}`, [op(1, [r1, from(TEMP, 0, swizzle)])]);
    }
    for (const [name, modifier] of Object.entries(MODIFIERS))
    {
        // 1.x pixel shaders scale and shift a source; abs came with model 3, x2 with 1.4.
        const has = modifier === 1
            || (modifier >= 11 ? three : old && (modifier < 7 || minor === 4));
        has && add(`mov r1, r0_${name}`, [op(1, [r1, from(TEMP, 0, SAME, modifier)])]);
    }
    vertex ? vertexOnes() : pixelOnes();
    major > 1 && flow();
    return all;

    function vertexOnes(){
        const a0 = major === 1 ? [] : from(ADDR, 0, 0);
        add('mova', [op(major === 1 ? 1 : 46, [to(ADDR, 0, 1), c0]),
            op(1, [r1, indexed(from(CONST, 2), a0)])]);
        add('m4x4 by c[a0.x]', [op(major === 1 ? 1 : 46, [to(ADDR, 0, 1), c0]),
            op(20, [r1, r0, indexed(from(CONST, 4), a0)])]);
        add('c95', [op(1, [r1, from(CONST, 95)])]);
        major > 1 && add('c255', [op(1, [r1, from(CONST, 255)])]);
        major > 1 && add('a0.w', [op(46, [to(ADDR, 0), c0]),
            op(1, [r1, indexed(from(CONST, 2), from(ADDR, 0, 0xff))])]);
        if (minor === 255)
        {
            add('c2047', [op(1, [r1, from(CONST, 2047)])]);
            add('c2048', [op(1, [r1, from(CONST2, 0)])]);
            add('c4096', [op(1, [r1, from(CONST3, 0)])]);
            add('c8191', [op(1, [r1, from(CONST4, 2047)])]);
        }
        if (!three)
        {
            add('oD0, oD1, oT0 to oT7, oFog, oPts', [
                ...[0, 1].map(n=>op(1, [to(ATTROUT, n), r0])),
                ...[0, 1, 2, 3, 4, 5, 6, 7].map(n=>op(1, [to(OUTPUT, n), r0])),
                op(1, [to(RASTOUT, 1, major > 1 ? 1 : 15), from(TEMP, 0, 0)]),
                op(1, [to(RASTOUT, 2, major > 1 ? 1 : 15), from(TEMP, 0, 0)])]);
            return;
        }
        for (const [usage, name, most] of /** @type {[number, string, number][]} */ ([
            [5, 'texcoord', 15], [10, 'color', 15], [11, 'fog', 0], [4, 'psize', 0],
            [3, 'normal', 15], [6, 'tangent', 3], [7, 'binormal', 3], [1, 'blendweight', 3],
            [2, 'blendindices', 3], [13, 'sample', 3], [12, 'depth', 0], [8, 'tessfactor', 0]]))
        {
            for (const index of new Set([0, Math.min(1, most), most]))
            {
                add(`dcl_${name}${index} o2`, [op(1, [to(OUTPUT, 2, usage === 4 ? 1 : 15),
                    usage === 4 ? from(TEMP, 0, 0) : r0])],
                { first: [dcl(usage, to(OUTPUT, 2, usage === 4 ? 1 : 15), index)] });
            }
        }
        add('two semantics in one output', [op(1, [to(OUTPUT, 2), r0])],
            { first: [dcl(5, to(OUTPUT, 2, 3), 1), dcl(5, to(OUTPUT, 2, 12), 2)] });
        add('o11', [op(1, [to(OUTPUT, 11), r0])], { first: [dcl(5, to(OUTPUT, 11), 1)] });
        for (const [texture, name] of [[2, '2d'], [3, 'cube'], [4, 'volume']])
        {
            add(`texldl s0, ${name}`, [op(95, [r1, r0, from(SAMPLER, 0)])],
                { first: [sampler(0, +texture)] });
        }
        add('texldl s3, swizzled', [op(95, [r1, r0, from(SAMPLER, 3, 0x1b)])],
            { first: [sampler(3)] });
        const i0 = from(CONSTINT, 0), aL = from(LOOP, 0);
        add('o[aL]', [op(27, [aL, i0]), op(1, [indexed(to(OUTPUT, 1), aL), r0]), op(29, [])],
            { first: [dcl(5, to(OUTPUT, 2), 1)] });
        add('o[a0.x]', [op(46, [to(ADDR, 0, 1), c0]),
            op(1, [indexed(to(OUTPUT, 1), from(ADDR, 0, 0)), r0])],
        { first: [dcl(5, to(OUTPUT, 2), 1)] });
        add('v[aL]', [op(27, [aL, i0]), op(1, [r1, indexed(from(INPUT, 0), aL)]), op(29, [])]);
        add('v[a0.x]', [op(46, [to(ADDR, 0, 1), c0]),
            op(1, [r1, indexed(from(INPUT, 0), from(ADDR, 0, 0))])]);
    }

    function pixelOnes(){
        if (old)
        {
            return oldPixels();
        }
        const s0 = from(SAMPLER, 0);
        for (const [texture, name] of [[2, '2d'], [3, 'cube'], [4, 'volume']])
        {
            const first = [sampler(0, +texture)];
            add(`texld ${name}`, [op(66, [r1, input, s0])], { first });
            add(`texldp ${name}`, [op(66, [r1, input, s0], 1)], { first });
            add(`texldb ${name}`, [op(66, [r1, input, s0], 2)], { first });
            extended && add(`texldd ${name}`, [op(93, [r1, input, s0, r0, r0])], { first });
            three && add(`texldl ${name}`, [op(95, [r1, input, s0])], { first });
        }
        add('texld s15', [op(66, [r1, input, from(SAMPLER, 15)])], { first: [sampler(15)] });
        extended && add('texld swizzled',
            [op(66, [r1, from(TEMP, 0, 0x1b), from(SAMPLER, 0, 0x1b)])],
            { first: [sampler(0)] });
        extended && add('(p0) texld', [op(94, [to(PREDICATE, 0), r0, c0], 1),
            op(66, [r1, input, s0], 0, from(PREDICATE, 0))], { first: [sampler(0)] });
        add('texkill r0', [op(65, [to(TEMP, 0)])]);
        add('texkill r0.xy', [op(65, [to(TEMP, 0, 3)])]);
        three || add('texkill t0', [op(65, [to(TEXTURE, 0)])]);
        extended && add('(p0) texkill', [op(94, [to(PREDICATE, 0), r0, c0], 1),
            op(65, [to(TEMP, 0)], 0, from(PREDICATE, 0))]);
        add('oDepth', [op(1, [to(DEPTHOUT, 0, three ? 1 : 15), from(TEMP, 0, 0)])]);
        add('oC0 to oC3', [1, 2, 3].map(n=>op(1, [to(COLOROUT, n), r0])));
        add('c31', [op(1, [r1, from(CONST, 31)])]);
        if (!three)
        {
            add('v1, t7', [op(2, [r1, from(INPUT, 1), from(TEXTURE, 7)])],
                { first: [dcl(0, to(INPUT, 1)), dcl(0, to(TEXTURE, 7))] });
            add('t0_centroid', [], { first: [dcl(0, to(TEXTURE, 6, 15, 4))] });
            return;
        }
        add('c223', [op(1, [r1, from(CONST, 223)])]);
        add('vFace', [op(1, [r1, from(MISC, 1, 0)])], { first: [dcl(0, to(MISC, 1))] });
        add('vPos', [op(1, [r1, from(MISC, 0)])], { first: [dcl(0, to(MISC, 0, 3))] });
        const i0 = from(CONSTINT, 0), aL = from(LOOP, 0);
        add('v[aL]', [op(27, [aL, i0]), op(1, [r1, indexed(from(INPUT, 0), aL)]), op(29, [])]);
        for (const [usage, name, index] of /** @type {[number, string, number][]} */ ([
            [5, 'texcoord', 7], [5, 'texcoord', 15], [10, 'color', 1], [10, 'color', 3],
            [11, 'fog', 0], [3, 'normal', 0], [6, 'tangent', 0], [7, 'binormal', 0],
            [1, 'blendweight', 0], [2, 'blendindices', 0], [13, 'sample', 0], [12, 'depth', 0]]))
        {
            add(`dcl_${name}${index} v9`, [op(1, [r1, from(INPUT, 9)])],
                { first: [dcl(usage, to(INPUT, 9), index)] });
        }
        add('two semantics in one input', [op(1, [r1, from(INPUT, 9)])],
            { first: [dcl(5, to(INPUT, 9, 3), 1), dcl(5, to(INPUT, 9, 12), 2)] });
        add('dcl_texcoord_centroid', [op(1, [r1, from(INPUT, 9)])],
            { first: [dcl(5, to(INPUT, 9, 15, 4), 1)] });
    }

    function oldPixels(){
        for (const shift of minor === 4 ? [1, 2, 3, -1, -2, -3] : [1, 2, -1])
        {
            add(`mov, shifted ${shift}`, [op(1, [to(TEMP, 1, 15, 0, shift), r0])]);
            add(`mov_sat, shifted ${shift}`, [op(1, [to(TEMP, 1, 15, 1, shift), r0])]);
        }
        add('v1', [op(1, [r1, from(INPUT, 1)])]);
        add('c7', [op(1, [r1, from(CONST, 7)])]);
        const together = op(1, [to(TEMP, 1, 8), c0]);
        together[0] = (together[0] | 1 << 30) >>> 0;
        add('mov + mov', [op(1, [to(TEMP, 1, 7), r0]), together]);
        if (minor === 4)
        {
            const t0 = from(TEXTURE, 0);
            add('texcrd', [op(64, [to(TEMP, 1, 7), t0])]);
            add('texld r0, t0', [op(66, [to(TEMP, 1), t0])]);
            add('texld r1, t0.xyw', [op(66, [to(TEMP, 1), from(TEXTURE, 0, 0xf4)])]);
            add('texld r1, t0_dw', [op(66, [to(TEMP, 1), from(TEXTURE, 0, 0xf4, 10)])]);
            add('texcrd r1.xy, t0_dw', [op(64, [to(TEMP, 1, 3), from(TEXTURE, 0, 0xf4, 10)])]);
            add('phase', [op(0xfffd, [])], { last: [op(66, [to(TEMP, 1), t0]),
                op(1, [to(TEMP, 0), from(TEMP, 1)])] });
            add('phase, texld r1, r0_dz', [op(64, [to(TEMP, 0, 7), t0]), op(0xfffd, [])],
                { last: [op(66, [to(TEMP, 1), from(TEMP, 0, 0xa4, 9)]),
                    op(1, [to(TEMP, 0), from(TEMP, 1)])] });
            add('texdepth', [op(64, [to(TEMP, 5, 7), t0]), op(0xfffd, [])],
                { last: [op(87, [to(TEMP, 5)]), op(1, [to(TEMP, 0), c0])] });
            add('bem', [op(64, [to(TEMP, 2, 7), t0]), op(89, [to(TEMP, 1, 3), c0, from(TEMP, 2)])]);
            add('texkill', [op(65, [to(TEXTURE, 0)])]);
            return;
        }
        const t = (/** @type {number} */ n)=>to(TEXTURE, n), T = (/** @type {number} */ n, m = 0)=>
            from(TEXTURE, n, SAME, m);
        const read = { last: [op(1, [to(TEMP, 0), T(1)])] };
        add('tex', [op(66, [t(1)])], read);
        add('texcoord', [op(64, [t(1)])], read);
        add('texkill', [op(65, [t(0)])]);
        for (const [name, opcode, from1] of /** @type {[string, number, number][]} */ ([
            ['texbem', 67, 0], ['texbeml', 68, 0], ['texreg2ar', 69, 0], ['texreg2gb', 70, 0],
            ['texreg2rgb', 82, 2], ['texdp3tex', 83, 2], ['texdp3', 85, 2]]))
        {
            minor >= from1 && add(name, [op(66, [t(0)]), op(opcode, [t(1), T(0)])], read);
            minor >= from1 && add(`${name}, t0_bx2`, [op(66, [t(0)]), op(opcode, [t(1), T(0, 4)])],
                read);
        }
        for (const [name, rows, last, from1] of /** @type {[string, number, number[][], number][]} */ ([
            ['texm3x2tex', 1, [op(72, [t(2), T(0)])], 0],
            ['texm3x3tex', 2, [op(74, [t(3), T(0)])], 0],
            ['texm3x3', 2, [op(86, [t(3), T(0)])], 2],
            ['texm3x3spec', 2, [op(76, [t(3), T(0), c0])], 0],
            ['texm3x3vspec', 2, [op(77, [t(3), T(0)])], 0],
            ['texm3x2depth', 1, [op(84, [t(2), T(0)])], 3]]))
        {
            const pad = rows === 1 ? 71 : 73;
            minor >= from1 && add(name, [op(66, [t(0)]), op(pad, [t(1), T(0)]),
                ...rows === 2 ? [op(pad, [t(2), T(0)])] : [], ...last],
            { last: [op(1, [to(TEMP, 0), name === 'texm3x2depth' ? T(0) : T(rows + 1)])] });
        }
    }

    function flow(){
        const i0 = from(CONSTINT, 0), b0 = from(CONSTBOOL, 0), aL = from(LOOP, 0);
        const step = op(2, [r1, from(TEMP, 1), r0]);
        // Static flow is vertex shader 2.0's, and pixel shaders' with caps bits from 2.x on.
        if (!vertex && !extended)
        {
            return;
        }
        const clear = op(1, [r1, c0]);
        add('if b0', [clear, op(40, [b0]), step, op(43, [])]);
        add('if b0, else', [clear, op(40, [b0]), step, op(42, []), clear, op(43, [])]);
        add('if !b0', [clear, op(40, [from(CONSTBOOL, 0, SAME, 13)]), step, op(43, [])]);
        add('if b15', [clear, op(40, [from(CONSTBOOL, 15)]), step, op(43, [])]);
        add('defb', [clear, op(40, [b0]), step, op(43, [])],
            { first: [op(47, [to(CONSTBOOL, 0), [1]])] });
        add('rep i0', [clear, op(38, [i0]), step, op(39, [])]);
        add('defi', [clear, op(38, [i0]), step, op(39, [])],
            { first: [op(48, [to(CONSTINT, 0), [3, 0, 1, 0]])] });
        (vertex || three) && add('loop aL, i0', [clear, op(27, [aL, i0]), step, op(29, [])]);
        vertex && add('c[aL]', [clear, op(27, [aL, i0]),
            op(2, [r1, from(TEMP, 1), indexed(from(CONST, 4), aL)]), op(29, [])]);
        const label = from(LABEL, 0), ended = { last: [op(1, [output, from(TEMP, 0)]), op(28, []),
            op(30, [label]), step, op(28, [])] };
        add('call l0', [clear, op(25, [label])], ended);
        add('callnz l0, b0', [clear, op(26, [label, b0])], ended);
        add('callnz l0, !b0', [clear, op(26, [label, from(CONSTBOOL, 0, SAME, 13)])], ended);
        add('ret in an if', [clear, op(25, [label])], {
            last: [op(1, [output, from(TEMP, 0)]), op(28, []),
                op(30, [label]), op(40, [b0]), step, op(28, []), op(43, []), step, op(28, [])] });
        add('ret in an if of a rep', [clear, op(25, [label])], {
            last: [op(1, [output, from(TEMP, 0)]),
                op(28, []), op(30, [label]), op(38, [i0]), op(40, [b0]), op(28, []),
                op(43, []), step,
                op(39, []), step, op(28, [])] });
        add('the program left in an if', [clear, op(1, [output, from(TEMP, 0)]), op(40, [b0]),
            op(28, []), op(43, [])], { last: [op(1, [output, from(TEMP, 1)]), op(28, [])] });
        add('ret at the end', [clear], { last: [op(1, [output, from(TEMP, 0)]), op(28, [])] });
        if (!extended)
        {
            return;
        }
        for (let compare = 1; compare <= 6; compare++)
        {
            const two = [from(TEMP, 0, 0), from(CONST, 0, 0x55)];
            add(`if_${compare}`, [clear, op(41, two, compare), step, op(43, [])]);
            add(`break_${compare}`, [clear, op(38, [i0]), step, op(45, two, compare), op(39, [])]);
            add(`setp_${compare}`, [op(94, [to(PREDICATE, 0), r0, c0], compare),
                op(1, [r1, r0], 0, from(PREDICATE, 0))]);
        }
        const set = op(94, [to(PREDICATE, 0), r0, c0], 1);
        add('break', [clear, op(38, [i0]), step, op(44, []), op(39, [])]);
        add('if p0.x', [clear, set, op(40, [from(PREDICATE, 0, 0)]), step, op(43, [])]);
        add('if !p0.y', [clear, set, op(40, [from(PREDICATE, 0, 0x55, 13)]), step, op(43, [])]);
        add('breakp p0.x', [clear, set, op(38, [i0]), step, op(96, [from(PREDICATE, 0, 0)]),
            op(39, [])]);
        add('callnz l0, p0.x', [clear, set, op(26, [label, from(PREDICATE, 0, 0)])], ended);
        add('(!p0.x) mov', [set, op(1, [r1, r0], 0, from(PREDICATE, 0, 0, 13))]);
        add('break in an if', [clear, op(38, [i0]), op(40, [b0]), op(44, []), op(43, []), step,
            op(39, [])]);
        add('a loop four deep', [clear, ...Array(4).fill(op(38, [i0])), step,
            ...Array(4).fill(op(39, []))]);
        add('sincos', [op(37, [to(TEMP, 1, 3), from(TEMP, 0, 0xff), ...three ? [] : [c0, c4]])]);
    }
}
