/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What GLSL computes, by the numbers of its specification: a program for each rule that the two
 * renderers of ours had wrong alike, so that holding one against the other said nothing. Each is
 * drawn by the renderer in Rust into a target of floats and a pixel of it compared with the value
 * written here.
 *
 *     node tools/gates/gl-values-gate.mjs [--headed]
 *
 * Exits 1 on any other number, a program refused, an error of the GPU's, or anything said.
 */

import { onGatePage } from './gate-page.mjs';
import { SIDE } from './gl-program-draw.mjs';
import { isMain } from '../lib/common.mjs';

const TOLERANCE = 1e-5;
/** The pixel read, from the lower left: of neither middle nor diagonal. */
const [X, Y] = [3, 5];
/** What the uniforms are given (`gl-values-draw.mjs`). */
const GIVEN = 'uniform float f; uniform vec2 v2; uniform vec3 v3; uniform vec4 v4; uniform int i;'
    + ' uniform ivec4 iv4; ';

/** @typedef {[number, string, string, string]} Shown */

/** @param {number} version @param {string} body  leaves a colour in r @param {string} [declared]
 * @param {string} [vertex]  what the vertex shader does besides its place
 * @returns {Shown} */
const of = (version, body, declared = '', vertex = '')=>[version, body, declared, vertex];

/** By name: a version, what main does and what is declared; and the pixel. v4 is .75 .25 .5 1.5,
 * iv4 1 2 3 0, and the pixel the fourth of its row and the sixth from the bottom, of eight.
 * @type {[string, Shown, number[]][]} */
const CASES = [
    // 5.5: the right side is a value, whatever the left one overwrites of it.
    ['v.xy = v.yx', of(110, 'r = v4; r.xy = r.yx;'), [0.25, 0.75, 0.5, 1.5]],
    ['v.xyz = v.zxy', of(330, 'r = v4; r.xyz = r.zxy;'), [0.5, 0.75, 0.25, 1.5]],
    ['a member turned', of(120, 's.a = v4; s.a.wzyx = s.a; r = s.a;', 'struct S { vec4 a; } s;'),
        [1.5, 0.5, 0.25, 0.75]],
    ['an element of an array turned', of(110, 'vec2 a[2]; a[1] = v2; a[1].xy = a[1].yx;'
        + 'r = a[1].xyxy;'), [0.25, 0.75, 0.25, 0.75]],
    ['a swizzle of a swizzle', of(110, 'r = v4; r.wzyx.xy = vec2(7., 8.);'), [0.75, 0.25, 8, 7]],
    ['an element of a swizzle', of(130, 'r = v4; r.zyx[i] = 7.; r.xyz[0] = 9.;'), [9, 7, 0.5, 1.5]],
    // 5.9: a vector is shifted by a scalar, of either sign.
    ['ivec4 >> int', of(130, 'r = vec4((iv4 * 8) >> i);'), [4, 8, 12, 0]],
    ['ivec4 << uint', of(130, 'r = vec4(iv4 << 2u);'), [4, 8, 12, 0]],
    ['uvec4 <<= int', of(130, 'uvec4 a = uvec4(iv4); a <<= i + 1; r = vec4(a);'), [4, 8, 12, 0]],
    // 7.1: a depth written where nothing keeps one.
    ['gl_FragDepth with no depth', of(110, 'r = v4; gl_FragDepth = .5;'), [0.75, 0.25, 0.5, 1.5]],
    // 4.4.1.3.
    ['gl_FragCoord', of(150, 'r = vec4(gl_FragCoord.xy, 0., 1.);'), [3.5, 5.5, 0, 1]],
    ['gl_FragCoord from the top', of(150, 'r = vec4(gl_FragCoord.xy, 0., 1.);',
        'layout(origin_upper_left) in vec4 gl_FragCoord;'), [3.5, 2.5, 0, 1]],
    ['gl_FragCoord of whole pixels', of(150, 'r = vec4(gl_FragCoord.xy, 0., 1.);',
        'layout(origin_upper_left, pixel_center_integer) in vec4 gl_FragCoord;'), [3, 2, 0, 1]],
    // 4.1.7 and 4.1.9.
    ['a sampler in a structure', of(110, 'r = texture2D(q.t, vec2(.1)) * q.a;',
        'struct S { sampler2D t; vec4 a; }; uniform S q;'), [15 / 255, 2.5 / 255, 2.5 / 255, 1.5]],
    ['samplers in an array of structures', of(330, 'r = texture(q[1].t, vec2(.1)) * q[i].a;',
        'struct S { sampler2D t; vec4 a; }; uniform S q[2];'), [15 / 255, 2.5 / 255, 2.5 / 255, 1.5]],
    ['an array of arrays', of(430, 'r = q[1][i] + q[0][2];', 'uniform vec4 q[2][3];'),
        [1.5, 0.5, 1, 3]],
    // 4.3.5: the value a uniform has before it is set is its initializer's.
    ['first values of an array', of(120, 'r = vec4(kept[0], kept[1], kept[i], 1.);',
        'uniform float kept[3] = float[3](4., 5., 6.);'), [4, 5, 5, 1]],
    ['first values of a structure', of(330, 'r = kept.b.xyxy + kept.a;',
        'struct S { float a; vec2 b; }; uniform S kept = S(1., vec2(2., 3.));'), [3, 4, 3, 4]],
    // 4.3.7: an array of blocks by what is the same for the draw.
    ['a block of an array', of(420, 'r = b[i].a + b[i + 1].c[i].wzyx;',
        'layout(std140, binding = 0) uniform B { vec4 a; vec4 c[3]; } b[3];'), [41, 41, 41, 41]],
    ['a block picked by a block', of(420, 'r = b[int(b[i - 1].a.y)].c[int(b[i - 1].a.y)];',
        'layout(std140, binding = 0) uniform B { vec4 a; vec4 c[3]; } b[3];'), [18, 19, 20, 21]],
    // 7.1: what the vertex shader gave, and the samples of a pixel.
    ['gl_ClipDistance read', of(130, 'r = vec4(gl_ClipDistance[0], gl_ClipDistance[1], 0., 1.);',
        '', 'gl_ClipDistance[0] = p.x; gl_ClipDistance[1] = p.y * 4.;'), [-0.125, 1.5, 0, 1]],
    ['gl_NumSamples', of(450, 'r = vec4(gl_NumSamples);'), [1, 1, 1, 1]],
    // 8.9: a layer is the nearest whole one.
    ['a layer between two', of(130, 'r = texture(q, vec3(.5, .5, v4.w + .4));',
        'uniform sampler2DArray q;'), [0.2, 0, 0, 1]],
    ['a layer past the last', of(130, 'r = textureLod(q, vec3(.5, .5, 9.), 0.);',
        'uniform sampler2DArray q;'), [0.3, 0, 0, 1]],
    // 8.14: a texture of whole numbers, 8 by 8 and its levels (`KINDS`), goes on past its edges and
    // has levels as any other.
    ['whole numbers repeated', of(130, 'r = vec4(texture(q, vec2(1.15, -.95)));',
        'uniform isampler2D q;'), [4, 5, 6, 7]],
    ['whole numbers past an edge by an offset', of(130,
        'r = vec4(textureOffset(q, vec2(.01), ivec2(-1, 0)));', 'uniform usampler2D q;'),
    [28, 29, 30, 31]],
    ['a level of whole numbers', of(130, 'r = vec4(textureLod(q, vec2(.3, .1), 1.2));',
        'uniform isampler2D q;'), [704, 705, 706, 707]],
    ['a level of whole numbers by gradients', of(130,
        'r = vec4(textureGrad(q, vec2(.3, .1), vec2(.25, 0.), vec2(0.)));',
        'uniform isampler2D q;'), [704, 705, 706, 707]],
    ['whole numbers gathered', of(400, 'r = vec4(textureGather(q, vec2(.25)));',
        'uniform isampler2D q;'), [68, 72, 40, 36]],
    ['a cube of whole numbers', of(130, 'r = vec4(textureLod(q, vec3(1., .1, .1), 0.));',
        'uniform isamplerCube q;'), [108, 109, 110, 111]],
    // 8.23.1: a depth of .539 in the second level.
    ['a level of depths compared', of(130, 'r = vec4(textureLod(q, vec3(.3, .1, .5), 1.),'
        + ' textureLod(q, vec3(.3, .1, .6), 1.), textureGrad(q, vec3(.3, .1, .5), vec2(.25, 0.),'
        + ' vec2(0.)), 1.);', 'uniform sampler2DShadow q;'), [1, 0, 1, 1]],
    ['a shader\'s own built-in', of(120, 'r = vec4(max(f, 1.));',
        'float max(float a, float b) { return a + b; }'), [1.75, 1.75, 1.75, 1.75]],
];

/** @param {[string, Shown, number[]]} one */
function programOf([name, [version, body, declared, given]]){
    const late = version >= 130;
    return { name, stages: { vertex: `#version ${version}\n${late ? 'in' : 'attribute'} vec4 p;
        void main() { gl_Position = p; ${given} }`,
    fragment: `#version ${version}\n${GIVEN}${declared}\n${late ? 'out vec4 colour;' : ''}
        void main() { vec4 r; ${body} ${late ? 'colour' : 'gl_FragColor'} = r; }` } };
}

function pageRunner(){
    const page = /** @type {any} */ (globalThis);
    page.drawValues = async(/** @type {any[]} */ programs)=>{
        const { values } = await import('/sandbox/gl-values-draw.mjs');
        return values(programs);
    };
}

async function main(){
    let wrong = 0;
    await onGatePage([pageRunner], async call=>{
        const all = await call('drawValues', CASES.map(programOf));
        CASES.forEach(([name, , wanted], k)=>{
            const { numbers, refused, error, said } = all[k];
            const from = (Y * SIDE + X) * 4;
            const pixel = numbers.slice(from, from + 4);
            const same = !refused && !error && wanted.every((value, at)=>Math.abs(value - pixel[at])
                <= TOLERANCE * Math.max(1, Math.abs(value)));
            if (!same || said.length > 0)
            {
                wrong++;
                console.log(`${name}: ${refused ?? `${pixel} for ${wanted}`} ${said.join('; ')}`);
            }
        });
    });
    console.log(`values of GLSL in Rust: ${CASES.length - wrong} of ${CASES.length} as the`
        + ' specification has them');
    process.exitCode = wrong === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    await main();
}
