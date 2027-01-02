/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ARB vertex and fragment programs, drawn by the page's GPU: each instruction of the two
 * languages on numbers of its own, with its swizzles, signs, masks and saturation; every state,
 * parameter and array a program may read, by the address register too; each target of a texture;
 * depth. A pixel is held against the value computed here from ARB_vertex_program (2.14.5) and
 * ARB_fragment_program (3.11.5): JavaScript's translator reads no light and no material, and has
 * DST and CMP otherwise.
 *
 *     node tools/gates/gl-assembly-gate.mjs [--headed]
 *
 * Exits 1 on any difference, an error of OpenGL's, one of the GPU's, or anything said.
 */

import { onGatePage, sound } from './gate-page.mjs';
import { isMain } from '../lib/common.mjs';

const SIZE = 8;
/** A component of eight bits passes within this. */
const TOLERANCE = 1;
const [VERTEX, FRAGMENT, ASCII] = [0x8620, 0x8804, 0x8875];
/** @param {number} value */
const f = value=>({ f: value });
/** @param {ArrayLike<number> & { buffer: ArrayBufferLike }} values */
const bytesOf = values=>({ bytes: [...new Uint8Array(values.buffer)] });
/** @param {number[]} values */
const floats = values=>bytesOf(Float32Array.from(values));
/** @param {number} n */
const all = n=>[n, n, n, n];

/** What is shown of a value: an eighth of it, from the middle. @param {number[]} value */
const shown = value=>value.map(one=>Math.max(0, Math.min(1, one / 8 + 0.5)) * 255);
const SHOW = 'MAD result.color, r, 0.125, 0.5;';

const { abs, cos, floor, log2, max, min, sin, sqrt } = Math;
/** @param {number[]} a @param {number[]} b @param {number} n */
const dot = (a, b, n)=>a.slice(0, n).reduce((sum, one, k)=>sum + one * b[k], 0);
/** @param {(...of: number[]) => number} one */
const each = one=>(/** @type {number[][]} */ ...of)=>[0, 1, 2, 3].map(k=>one(...of.map(v=>v[k])));
/** @param {(...of: number[]) => number} one */
const scalar = one=>(/** @type {number[][]} */ ...of)=>all(one(...of.map(v=>v[0])));
/** Each instruction by what it makes of its sources: a null is open.
 * @type {Record<string, [number, (...of: number[][]) => (number | null)[], ('v' | 'f')?]>} */
const MADE = {
    ABS: [1, each(abs)], FLR: [1, each(floor)], FRC: [1, each(a=>a - floor(a))],
    MOV: [1, each(a=>a)],
    LIT: [1, ([x, y, , w])=>[1, max(x, 0), x > 0 ? max(y, 0) ** max(-128, min(128, w)) : 0, 1]],
    EX2: [1, scalar(a=>2 ** a)], LG2: [1, scalar(a=>log2(abs(a)))], RCP: [1, scalar(a=>1 / a)],
    RSQ: [1, scalar(a=>1 / sqrt(abs(a)))], POW: [2, scalar((a, b)=>abs(a) ** b)],
    ADD: [2, each((a, b)=>a + b)], SUB: [2, each((a, b)=>a - b)], MUL: [2, each((a, b)=>a * b)],
    MAX: [2, each(max)], MIN: [2, each(min)], SGE: [2, each((a, b)=>Number(a >= b))],
    SLT: [2, each((a, b)=>Number(a < b))], DP3: [2, (a, b)=>all(dot(a, b, 3))],
    DP4: [2, (a, b)=>all(dot(a, b, 4))], DPH: [2, (a, b)=>all(dot(a, b, 3) + b[3])],
    DST: [2, (a, b)=>[1, a[1] * b[1], a[2], b[3]]],
    XPD: [2, (a, b)=>[a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0], null]],
    MAD: [3, each((a, b, c)=>a * b + c)],
    EXP: [1, ([x])=>[2 ** floor(x), x - floor(x), 2 ** x, 1], 'v'],
    LOG: [1, ([x])=>[floor(log2(abs(x))), abs(x) / 2 ** floor(log2(abs(x))), log2(abs(x)), 1], 'v'],
    COS: [1, scalar(cos), 'f'], SIN: [1, scalar(sin), 'f'],
    SCS: [1, ([x])=>[cos(x), sin(x), null, null], 'f'],
    CMP: [3, each((a, b, c)=>(a < 0 ? b : c)), 'f'],
    LRP: [3, each((a, b, c)=>a * b + (1 - a) * c), 'f'],
};
const SCALAR = new Set(['EX2', 'LG2', 'RCP', 'RSQ', 'POW', 'EXP', 'LOG', 'COS', 'SIN', 'SCS']);
/** What each is given, none an edge of another's. */
const GIVEN = [[0.75, -1.5, 2.25, 0.5], [-1.25, 0.625, 1.5, 2], [0.5, 2.5, -0.75, 1.125]];

const QUAD = [['glBegin', 7], ...[[-1, -1], [1, -1], [1, 1], [-1, 1]].flatMap(([x, y])=>[
    ['glTexCoord2f', f((x + 1) / 2), f((y + 1) / 2)], ['glVertex2f', f(x), f(y)]]), ['glEnd']];
/** What every case begins with. */
const CLEAN = [['glColor4f', f(1), f(1), f(1), f(1)], ['glDisable', VERTEX],
    ['glDisable', FRAGMENT], ['glDisable', 0xb71],
    ['glMatrixMode', 0x1702], ['glLoadIdentity'], ['glMatrixMode', 0x1701], ['glLoadIdentity'],
    ['glMatrixMode', 0x1700], ['glLoadIdentity'], ['glClearColor', f(0), f(0), f(0), f(0)],
    ['glClearDepth', { d: 1 }], ['glClear', 0x4100]];
/** @param {number} target @param {string} text */
const loads = (target, text)=>[['glBindProgramARB', target, target === VERTEX ? 1 : 2],
    ['glProgramStringARB', target, ASCII, text.length,
        { bytes: [...new TextEncoder().encode(text)] }],
    ['glEnable', target]];
/** @param {string} body */
const fragment = body=>loads(FRAGMENT, `!!ARBfp1.0\nTEMP r, q;\n${body}\nEND`);
/** A vertex's value goes on in a coordinate, and is shown. @param {string} body */
const vertex = body=>[...loads(VERTEX, `!!ARBvp1.0\nOPTION ARB_position_invariant;\nTEMP r, q;\n${
    body}\nMOV result.texcoord[3], r;\nEND`), ...fragment(`MOV r, fragment.texcoord[3];${SHOW}`)];

/** @typedef {{ name: string, calls: any[][], wanted: (number | null)[] }} Case */

/** @returns {Case[]} */
function instructions(){
    /** @type {Case[]} */
    const cases = [];
    for (const [op, [count, made, only]] of Object.entries(MADE))
    {
        for (const [kind, stage] of /** @type {const} */ ([['v', vertex], ['f', fragment]]))
        {
            if (only && only !== kind)
            {
                continue;
            }
            const end = kind === 'f' ? SHOW : '';
            const sources = GIVEN.slice(0, count);
            /** @param {string} name @param {string[]} of @param {number[][]} values
             * @param {string} [mask] @param {string} [sat] */
            const add = (name, of, values, mask = '', sat = '')=>{
                const kept = made(...values)
                    .map(one=>(one !== null && sat ? max(0, min(1, one)) : one))
                    .map((one, k)=>(mask === '' || mask.includes('xyzw'[k]) ? one : 7));
                cases.push({ name: `${kind}p ${op}${sat}${name}`,
                    calls: stage(`MOV r, 7;${op}${sat} r${mask && `.${mask}`}, ${
                        of.join(', ')};${end}`),
                    wanted: kept.map(one=>(one === null ? null : shown([one])[0])) });
            };
            const text = sources.map(one=>`{${one.join(', ')}}`);
            const one = SCALAR.has(op);
            add('', one ? text.map(t=>`${t}.x`) : text, one ? sources.map(v=>all(v[0])) : sources);
            add(' of other components', text.map(t=>(one ? `${t}.z` : `${t}.wxzy`)),
                sources.map(([x, y, z, w])=>(one ? all(z) : [w, x, z, y])));
            if (!one)
            {
                add(' of less', text.map(t=>`-${t}`), sources.map(v=>v.map(n=>-n)));
            }
            add(' to two', one ? text.map(t=>`${t}.x`) : text,
                one ? sources.map(v=>all(v[0])) : sources, 'xz');
            if (kind === 'f')
            {
                add('', one ? text.map(t=>`${t}.x`) : text,
                    one ? sources.map(v=>all(v[0])) : sources, '', '_SAT');
            }
        }
    }
    return cases;
}

const LIT = { ambient: [0.5, 1, 1.5, 2], diffuse: [-1, 2, 0.25, 1], specular: [3, 0.5, 1, 0.75] };
const MATTE = { ambient: [1, 0.5, 2, 1], diffuse: [0.5, 1.5, 2, 0.25], specular: [0.75, 2, 1, 1],
    emission: [0.25, 0.5, 1, 3] };
/** By columns. */
const TURNED = [2, 0, 0.5, 0, 0, 0.5, 0, 0, -0.25, 0, 1, 0, 0.5, 1, -1, 1];
/** @param {number[]} m */
const across = m=>m.map((_, k)=>m[(k % 4) * 4 + (k >> 2)]);
/** @param {number[]} m  of an affine one, by elimination */
function inverted(m){
    const rows = [0, 1, 2, 3].map(r=>[...[0, 1, 2, 3].map(c=>m[c * 4 + r]),
        ...[0, 1, 2, 3].map(c=>Number(c === r))]);
    for (let k = 0; k < 4; k++)
    {
        const at = rows.findIndex((row, r)=>r >= k && abs(row[k]) > 1e-9);
        [rows[k], rows[at]] = [rows[at], rows[k]];
        rows[k] = rows[k].map(v=>v / rows[k][k] || 0);
        rows.forEach((row, r)=>{
            const by = row[k];
            r !== k && rows[k].forEach((v, c)=>{ row[c] -= v * by; });
        });
    }
    return [0, 1, 2, 3].flatMap(c=>rows.map(row=>row[4 + c]));
}
const NAMES = { ambient: 0x1200, diffuse: 0x1201, specular: 0x1202, position: 0x1203,
    emission: 0x1600 };

/** Each state by its name in a program, the calls that set it and what it is then.
 * @type {[string, any[][], number[]][]} */
const STATES = [
    ...Object.entries(LIT).map(([name, value])=>/** @type {[string, any[][], number[]]} */ (
        [`light[3].${name}`, [['glLightfv', 0x4003, NAMES[/** @type {'ambient'} */ (name)],
            floats(value)]], value])),
    ['light[2].position', [['glLightfv', 0x4002, NAMES.position, floats([1, 2, 3, 1])]],
        [1, 2, 3, 1]],
    ['light[2].half', [['glLightfv', 0x4002, NAMES.position, floats([0, 0, 2, 0])]], [0, 0, 1, 1]],
    ['light[1].attenuation', [['glLightf', 0x4001, 0x1207, f(0.5)],
        ['glLightf', 0x4001, 0x1208, f(1.5)],
        ['glLightf', 0x4001, 0x1209, f(2)], ['glLightf', 0x4001, 0x1205, f(3)]], [0.5, 1.5, 2, 3]],
    ['light[1].spot.direction', [['glLightfv', 0x4001, 0x1204, floats([1, -2, 0.5])],
        ['glLightf', 0x4001, 0x1206, f(60)]], [1, -2, 0.5, 0.5]],
    ...Object.entries(MATTE).map(([name, value])=>/** @type {[string, any[][], number[]]} */ (
        [`material.${name}`, [['glMaterialfv', 0x408, NAMES[/** @type {'ambient'} */ (name)],
            floats(value)]], value])),
    ['material.back.diffuse', [['glMaterialfv', 0x405, 0x1201, floats([1, 2, 3, 0.5])]],
        [1, 2, 3, 0.5]],
    ['material.front.shininess', [['glMaterialf', 0x404, 0x1601, f(3)]], [3, 0, 0, 1]],
    ['lightmodel.ambient', [['glLightModelfv', 0xb53, floats([1, 2, 0.5, 1])]], [1, 2, 0.5, 1]],
    ['lightmodel.scenecolor', [['glLightModelfv', 0xb53, floats([1, 2, 0.5, 1])],
        ['glMaterialfv', 0x408, 0x1200, floats(MATTE.ambient)],
        ['glMaterialfv', 0x408, 0x1600, floats(MATTE.emission)],
        ['glMaterialfv', 0x408, 0x1201, floats(MATTE.diffuse)]], [1.25, 1.5, 2, 0.25]],
    ['lightprod[3].diffuse', [['glLightfv', 0x4003, 0x1201, floats(LIT.diffuse)],
        ['glMaterialfv', 0x408, 0x1201, floats(MATTE.diffuse)]],
    LIT.diffuse.map((v, k)=>v * MATTE.diffuse[k])],
    ['texgen[1].object.t', [['glActiveTextureARB', 0x84c1],
        ['glTexGenfv', 0x2001, 0x2501, floats([1, 2, 3, -1])], ['glActiveTextureARB', 0x84c0]],
    [1, 2, 3, -1]],
    ['texenv[1].color', [['glActiveTextureARB', 0x84c1],
        ['glTexEnvfv', 0x2300, 0x2201, floats([0.25, 0.5, 0.75, 1])],
        ['glActiveTextureARB', 0x84c0]],
    [0.25, 0.5, 0.75, 1]],
    ['fog.color', [['glFogfv', 0xb66, floats([0.25, 0.5, 0.75, 1])]], [0.25, 0.5, 0.75, 1]],
    ['fog.params', [['glFogf', 0xb62, f(0.5)], ['glFogf', 0xb63, f(1)], ['glFogf', 0xb64, f(3)]],
        [0.5, 1, 3, 0.5]],
    ['point.size', [['glPointSize', f(2)], ['glPointParameterf', 0x8126, f(1)],
        ['glPointParameterf', 0x8127, f(3)], ['glPointParameterf', 0x8128, f(1.5)]],
    [2, 1, 3, 1.5]],
    ['point.attenuation', [['glPointParameterfv', 0x8129, floats([0.5, 1, 2])]], [0.5, 1, 2, 1]],
    ['depth.range', [['glDepthRange', { d: 0.25 }, { d: 0.75 }]], [0.25, 0.75, 0.5, 1]],
];

/** @returns {Case[]} */
function bound(){
    /** @type {Case[]} */
    const cases = [];
    for (const [stage, end, kind] of /** @type {const} */ ([[vertex, '', 'vp'],
        [fragment, SHOW, 'fp']]))
    {
        const target = kind === 'vp' ? VERTEX : FRAGMENT;
        /** @param {string} name @param {any[][]} sets @param {string} body
         * @param {number[]} value */
        const add = (name, sets, body, value)=>cases.push({ name: `${kind} ${name}`,
            calls: [...sets, ...stage(body + end)], wanted: shown(value) });
        for (const [name, sets, value] of STATES)
        {
            add(`state.${name}`, sets, `MOV r, state.${name};`, value);
        }
        /** @param {number} unit @param {number} mode @param {number[]} m */
        const kept = (unit, mode, m)=>[['glActiveTextureARB', 0x84c0 + unit],
            ['glMatrixMode', mode],
            ['glLoadMatrixf', floats(m)], ['glActiveTextureARB', 0x84c0]];
        for (const [taken, m] of /** @type {[string, number[]][]} */ ([['', TURNED],
            ['.inverse', inverted(TURNED)], ['.transpose', across(TURNED)],
            ['.invtrans', across(inverted(TURNED))]]))
        {
            for (const row of [0, 1, 2, 3])
            {
                const value = [0, 1, 2, 3].map(c=>m[c * 4 + row]);
                add(`state.matrix.texture[2]${taken}.row[${row}]`, kept(2, 0x1702, TURNED),
                    `MOV r, state.matrix.texture[2]${taken}.row[${row}];`, value);
            }
        }
        add('an array of a matrix', kept(1, 0x1702, TURNED),
            'PARAM m[5] = { {3}, state.matrix.texture[1] };MOV r, m[3];',
            [0, 1, 2, 3].map(c=>TURNED[c * 4 + 2]));
        const sets = [3, 4, 5, 6].map(k=>['glProgramLocalParameter4fARB', target, k, f(k - 4), f(1),
            f(0.5), f(-k / 4)]);
        // After its program is bound, whose own they are.
        cases.push({ name: `${kind} program.local`, calls: [...stage(
            `PARAM m[4] = { program.local[3..6] };ADD r, m[2], program.local[4];${end}`), ...sets],
        wanted: shown([1, 2, 1, -2.25]) });
        add('program.env', [['glProgramEnvParameter4fARB', target, 40, f(1), f(-2), f(3), f(0.5)]],
            'PARAM e = program.env[40];MOV r, e;', [1, -2, 3, 0.5]);
        add('SWZ', [], 'MOV q, {0.5, 1.5, -2, 3};SWZ r, -q, x, -1, -y, 0;', [-0.5, 1, 1.5, -0]);
        add('ALIAS and OUTPUT', [], 'ALIAS s = q;MOV s, {1, 2};MOV r, q;', [1, 2, 0, 1]);
    }
    for (const [offset, at, value] of [[0, 2.75, 2], [3, 1, 4], [-1, 2, 1]])
    {
        cases.push({ name: `vp ARL ${at} and ${offset}`, calls: vertex('ADDRESS a;'
            + 'PARAM m[6] = { {0, 1}, {1, 1}, {2, 1}, {3, 1}, {-1, 1}, {-2, 1} };'
            + `ARL a.x, ${at};MOV r, m[a.x${
                offset < 0 ? ` - ${-offset}` : offset ? ` + ${offset}` : ''}];`),
        wanted: shown([value === 4 ? -1 : value, 1, 0, 1]) });
    }
    return cases;
}

/** Its texels all one, a colour for each target. @returns {Case[]} */
function sampled(){
    const COLOUR = [51, 102, 153, 204];
    const texels = bytesOf(Uint8Array.from({ length: 4 * 4 * 4 * 4 }, (_, k)=>COLOUR[k % 4]));
    /** @param {number} target @param {any[][]} image */
    const given = (target, image)=>[['glBindTexture', target, 5 + (target & 0xff)],
        ['glTexParameteri', target, 0x2801, 0x2600], ['glTexParameteri', target, 0x2800, 0x2600],
        ...image];
    const RGBA = 0x1908;
    const BYTE = 0x1401;
    /** @type {[string, any[][]][]} */
    const targets = [
        ['1D', given(0xde0, [['glTexImage1D', 0xde0, 0, RGBA, 4, 0, RGBA, BYTE, texels]])],
        ['2D', given(0xde1, [['glTexImage2D', 0xde1, 0, RGBA, 4, 4, 0, RGBA, BYTE, texels]])],
        ['3D', given(0x806f, [['glTexImage3D', 0x806f, 0, RGBA, 4, 4, 2, 0, RGBA, BYTE, texels]])],
        ['CUBE', given(0x8513, [0, 1, 2, 3, 4, 5].map(k=>['glTexImage2D', 0x8515 + k, 0, RGBA,
            4, 4, 0, RGBA, BYTE, texels]))],
        ['RECT', given(0x84f5, [['glTexImage2D', 0x84f5, 0, RGBA, 4, 4, 0, RGBA, BYTE, texels]])],
    ];
    return targets.flatMap(([name, image])=>['TEX', 'TXB', 'TXP'].map(op=>({ name: `${op} ${name}`,
        calls: [...image, ...fragment(`MOV q, {1.5, 0.5, 0.5, 1};${op} result.color, q, ${
            ''}texture[0], ${name};`)], wanted: COLOUR })));
}

/** What comes with a vertex, and what goes on to a fragment. @returns {Case[]} */
function carried(){
    /** @type {[string, any[], number[]][]} */
    const given = [
        ['normal', ['glNormal3f', f(1), f(-2), f(0.5)], [1, -2, 0.5, 1]],
        ['color', ['glColor4f', f(0.25), f(0.5), f(0.75), f(1)], [0.25, 0.5, 0.75, 1]],
        ['color.secondary', ['glSecondaryColor3fEXT', f(0.5), f(0.25), f(1)], [0.5, 0.25, 1, 1]],
        ['fogcoord', ['glFogCoordfEXT', f(2)], [2, 0, 0, 1]],
        ['texcoord[2]', ['glMultiTexCoord4fARB', 0x84c2, f(1), f(2), f(-1), f(0.5)],
            [1, 2, -1, 0.5]],
        ['weight', ['glVertexAttrib4fARB', 1, f(1), f(2), f(3), f(-1)], [1, 2, 3, -1]],
        ...[1, 2, 5, 6, 7, 9].map(k=>/** @type {[string, any[], number[]]} */ ([`attrib[${k}]`,
            ['glVertexAttrib4fARB', k, f(k / 4), f(-1), f(2), f(0.5)], [k / 4, -1, 2, 0.5]])),
    ];
    const through = '!!ARBvp1.0\nOPTION ARB_position_invariant;\n';
    const fogged = [['glFogfv', 0xb66, floats([0, 0, 1, 1])], ['glFogf', 0xb62, f(0.5)],
        ['glFogf', 0xb63, f(1)], ['glFogf', 0xb64, f(5)]];
    return [
        ...given.map(([name, call, value])=>({ name: `vertex.${name}`,
            calls: [call, ...vertex(`MOV r, vertex.${name};`)], wanted: shown(value) })),
        { name: 'an attribute by a name', calls: [
            ['glVertexAttrib4fARB', 7, f(1), f(2), f(3), f(0)],
            ...vertex('ATTRIB a = vertex.attrib[7];MOV r, a.zyxw;')], wanted: shown([3, 2, 1, 0]) },
        { name: 'fragment.fogcoord', calls: [...loads(VERTEX,
            `${through}MOV result.fogcoord.x, 1.5;END`),
        ...fragment(`MOV r, fragment.fogcoord;${SHOW}`)],
        wanted: shown([1.5, 0, 0, 1]) },
        // The fragment read is the fifth of its row and column.
        { name: 'fragment.position',
            calls: fragment(`MUL r, fragment.position, {0.5, 0.5, 2, 1};${SHOW}`),
            wanted: shown([2.25, 2.25, 1, 1]) },
        { name: 'ATTRIB in a fragment', calls: [['glColor4f', f(1), f(0.2), f(0.4), f(1)],
            ...fragment('ATTRIB c = fragment.color;OUTPUT o = result.color;MOV o, c;')],
        wanted: [255, 51, 102, 255] },
        ...[['linear', 0.75], ['exp', Math.exp(-1)], ['exp2', Math.exp(-1)]].map(([mode, kept])=>({
            name: `ARB_fog_${mode}`, calls: [...fogged,
                ...loads(VERTEX, `${through}MOV result.fogcoord.x, 2;END`),
                ...loads(FRAGMENT, `!!ARBfp1.0\nOPTION ARB_fog_${mode};`
                    + 'OPTION ARB_precision_hint_nicest;MOV result.color, {1, 0, 0, 1};END')],
            wanted: [255 * Number(kept), 0, 255 * (1 - Number(kept)), 255] })),
        { name: 'result.pointsize', calls: [['glEnable', 0x8642], ...loads(VERTEX,
            `${through}MOV result.pointsize.x, 6;MOV result.color, {0, 1, 0, 1};END`),
        ['glBegin', 0], ['glVertex2f', f(0), f(0)], ['glEnd'], ['glDisable', VERTEX],
        ['glDisable', 0x8642], ...fragment('KIL -1;MOV result.color, 0;')],
        wanted: [0, 255, 0, 255] },
    ];
}

/** @returns {Case[]} */
function others(){
    const white = all(255);
    return [
        { name: 'KIL', calls: fragment('KIL {1, 1, -1, 1};MOV result.color, 1;'), wanted: all(0) },
        { name: 'KIL of none', calls: fragment('KIL {1, 0, 1, 1};MOV result.color, 1;'),
            wanted: white },
        { name: 'depth', calls: [['glEnable', 0xb71], ['glDepthFunc', 0x201],
            ...fragment('MOV result.depth.z, 0.25;MOV result.color, {1, 0, 0, 1};'), ...QUAD,
            ...fragment('MOV result.depth.z, 0.5;MOV result.color, {0, 1, 0, 1};')],
        wanted: [255, 0, 0, 255] },
        { name: 'a position of its own', calls: [...loads(VERTEX, '!!ARBvp1.0\n# with no option\n'
            + 'PARAM m[4] = { state.matrix.mvp };\nATTRIB at = vertex.position;\n'
            + 'OUTPUT to = result.position;\n'
            + 'DP4 to.x, m[0], at;DP4 to.y, m[1], at;DP4 to.z, m[2], at;DP4 to.w, m[3], at;\n'
            + 'MOV result.color, {0, 1, 1, 1};\nEND')], wanted: [0, 255, 255, 255] },
        { name: 'the secondary colour', calls: [...loads(VERTEX,
            `!!ARBvp1.0\nOPTION ARB_position_invariant;\nMOV result.color.front.secondary, ${
                ''}{0.2, 0.4, 0.6, 1};END`),
        ...fragment('MOV result.color, fragment.color.secondary;')], wanted: [51, 102, 153, 255] },
        { name: 'the back of it', calls: [['glEnable', 0x8643], ['glFrontFace', 0x900],
            ...loads(VERTEX, '!!ARBvp1.0\nOPTION ARB_position_invariant;\n'
                + 'MOV result.color, {1, 0, 0, 1};MOV result.color.back, {0, 0, 1, 1};END')],
        wanted: [0, 0, 255, 255] },
    ];
}

function pageRunner(){
    const page = /** @type {any} */ (globalThis);
    /** @param {any[][][]} lists @param {number} size */
    page.assemblyRun = async(lists, size)=>{
        const { openGl } = await import('/sandbox/gl-depth-draw.mjs');
        const adapter = await /** @type {any} */ (navigator).gpu.requestAdapter();
        const device = await adapter.requestDevice();
        const results = [];
        for (const calls of lists)
        {
            const draw = await openGl(device, size, true);
            device.pushErrorScope('validation');
            const drawn = await draw(calls).catch((/** @type {any} */ e)=>(
                { pixels: [], error: String(e).slice(0, 300), said: [] }));
            const refused = await device.popErrorScope();
            results.push({ ...drawn, refused: refused?.message ?? null });
        }
        return { results, named: page.named.named };
    };
}

/** Every case. */
export const casesOf = ()=>[...instructions(), ...bound(), ...sampled(), ...carried(), ...others()];

async function main(){
    const cases = casesOf();
    let failed = 0;
    let made = 0;
    await onGatePage([pageRunner], async call=>{
        for (let first = 0; first < cases.length; first += 40)
        {
            const some = cases.slice(first, first + 40);
            const { results, named } = sound(await call('assemblyRun',
                some.map(one=>[...CLEAN, ...one.calls, ...QUAD]), SIZE));
            made += named;
            some.forEach((one, k)=>{
                const { pixels, error, said, refused } = results[k];
                const at = (SIZE * (SIZE / 2) + SIZE / 2) * 4;
                const got = pixels.slice(at, at + 4);
                const wrong = got.length < 4 || one.wanted.some((v, n)=>v !== null
                    && !(abs(v - got[n]) <= TOLERANCE + 0.5));
                if (wrong || error || refused || said.length)
                {
                    failed++;
                    console.log(`${one.name}: ${got} for ${one.wanted.map(v=>(
                        v === null ? '-' : Math.round(v)))} ${
                        JSON.stringify({ error, refused, said })}`);
                }
            });
        }
    });
    console.log(`ARB programs: ${cases.length - failed} of ${cases.length} as the extensions have`
        + ` them; ${made} shaders made again of their names`);
    process.exitCode = failed === 0 && made > 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    await main();
}
