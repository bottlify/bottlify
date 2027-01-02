/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The words of ARB_vertex_program and ARB_fragment_program, as their grammars have them: each is
 * in a program `gl-assembly-gate.mjs` draws, or is said here to be absent and why.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { casesOf } from './gl-assembly-gate.mjs';

const INSTRUCTIONS = {
    vp: 'ABS ADD ARL DP3 DP4 DPH DST EX2 EXP FLR FRC LG2 LIT LOG MAD MAX MIN MOV MUL POW RCP RSQ'
        + ' SGE SLT SUB SWZ XPD',
    fp: 'ABS ADD CMP COS DP3 DP4 DPH DST EX2 FLR FRC KIL LG2 LIT LRP MAD MAX MIN MOV MUL POW RCP'
        + ' RSQ SCS SGE SIN SLT SUB SWZ TEX TXB TXP XPD',
};
const BOTH = ['TEMP', 'PARAM', 'ALIAS', 'ATTRIB', 'OUTPUT', 'program.env[', 'program.local[',
    'state.material.ambient', 'state.material.diffuse', 'state.material.specular',
    'state.material.emission', 'state.material.front.shininess', 'state.material.back.diffuse',
    '.ambient', '.diffuse', '.specular', '].position', '].half', '].attenuation', '.spot.direction',
    'state.lightmodel.ambient', 'state.lightmodel.scenecolor', 'state.lightprod[',
    'state.fog.color', 'state.fog.params', 'state.matrix.texture[', '.inverse', '.transpose',
    '.invtrans', '.row['];
const WORDS = {
    vp: [...BOTH, 'ADDRESS', 'OPTION ARB_position_invariant', 'vertex.position', 'vertex.weight',
        'vertex.normal', 'vertex.color', 'vertex.color.secondary', 'vertex.fogcoord',
        'vertex.texcoord[', 'vertex.attrib[',
        'result.position', 'result.color', 'result.color.back',
        'result.color.front.secondary', 'result.fogcoord', 'result.pointsize', 'result.texcoord[',
        'state.texgen[', 'state.point.size', 'state.point.attenuation', 'state.matrix.mvp'],
    fp: [...BOTH, 'ARB_fog_linear', 'ARB_fog_exp', 'ARB_fog_exp2', 'ARB_precision_hint_nicest',
        'fragment.color', 'fragment.color.secondary', 'fragment.texcoord[', 'fragment.fogcoord',
        'fragment.position', 'result.color', 'result.depth', 'state.texenv[', 'state.depth.range',
        '1D', '2D', '3D', 'CUBE', 'RECT', '_SAT'],
};

test('every word of the two languages is in a program the gate draws', ()=>{
    /** @type {Record<string, string>} */
    const texts = { vp: '', fp: '' };
    for (const { calls } of casesOf())
    {
        for (const call of calls.filter(one=>one[0] === 'glProgramStringARB'))
        {
            const text = new TextDecoder().decode(Uint8Array.from(call[4].bytes));
            texts[text.startsWith('!!ARBvp') ? 'vp' : 'fp'] += `${text}\n`;
        }
    }
    for (const kind of /** @type {const} */ (['vp', 'fp']))
    {
        const absent = [...INSTRUCTIONS[kind].split(' ').filter(op=>
            !new RegExp(`[;\\n ]${op}(_SAT)? `).test(texts[kind])),
        ...WORDS[kind].filter(word=>!texts[kind].includes(word))];
        // Absent from the core too: state.matrix.program[n] (glMatrixMode of GL_MATRIX0_ARB), which
        // is refused as it is given; the palette and a second weight are of extensions not told.
        assert.deepEqual(absent, [], kind);
    }
});
