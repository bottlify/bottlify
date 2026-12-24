/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The fixed stages beside a program: every pair of a vertex stage (the fixed one, an ARB
 * program, a position-invariant one, a GLSL shader) and a fragment stage, under seeded state
 * of what still acts beside them - flat shading, the clamp of colours, two-sided colours, the
 * user clip planes, the colour sum, fog and the alpha test. The engine's own context draws a
 * triangle on the page's GPU (`gl-stages-draw.mjs`), and each pixel is held against the answer
 * computed here from the text of OpenGL 2.1 (2.12, 2.14.1, 2.14.6, 2.14.7, 3.9, 3.10, 4.1.4),
 * ARB_vertex_program (2.11, 2.14.3.7, 3.9, 3.10) and ARB_fragment_program (3.11.4.5.1).
 *
 *     node tools/gates/gl-stages-gate.mjs [--count 400] [--seed 1] [--headed]
 *
 * A pixel on an edge, a plane or the alpha reference is decided by the last bit and not
 * compared. Exits 1 on any difference.
 */

import { onGatePage, sound } from './gate-page.mjs';
import { generator } from './shader-cases.mjs';
import { isMain } from '../lib/common.mjs';

const SIZE = 16;
/** A component of eight bits passes within this. */
const TOLERANCE = 3 / 255;
/** What is this near an edge, a plane or a reference is not compared. */
const HAIR = 0.02;
const VERTEX_STAGES = ['fixed', 'program', 'invariant', 'shader'];
const FRAGMENT_STAGES = ['fixed', 'program', 'shader'];
/** What a fragment program or shader makes its colour of. */
const READS = ['colour', 'secondary', 'fog'];

/** @param {string} stage @returns {string | null} an ARB vertex program */
const vertexProgram = stage=>(stage !== 'program' && stage !== 'invariant' ? null
    : `!!ARBvp1.0
${stage === 'invariant' ? 'OPTION ARB_position_invariant;'
        : 'MOV result.position, vertex.position;'}
MOV result.color.front.primary, vertex.color;
MOV result.color.back.primary, vertex.texcoord[0];
MOV result.color.front.secondary, vertex.color.secondary;
MOV result.color.back.secondary, vertex.color.secondary;
MOV result.fogcoord.x, vertex.fogcoord;
END
`);

/** What a fragment program reads its colour of, by `reads`. @type {Record<string, string>} */
const PROGRAM_READS = { colour: 'fragment.color', secondary: 'fragment.color.secondary',
    fog: 'fragment.fogcoord' };
/** @param {{ fragment: string, reads: string, option: string | null }} c */
const fragmentProgram = c=>(c.fragment !== 'program' ? null : `!!ARBfp1.0
${c.option ? `OPTION ARB_fog_${c.option};\n` : ''}MOV result.color.xyz, ${PROGRAM_READS[c.reads]};
MOV result.color.w, fragment.color.w;
END
`);

const VERTEX_SHADER = `#version 120
void main() {
    gl_Position = gl_Vertex;
    gl_ClipVertex = gl_ModelViewMatrix * gl_Vertex;
    gl_FrontColor = gl_Color;
    gl_BackColor = gl_MultiTexCoord0;
    gl_FrontSecondaryColor = gl_SecondaryColor;
    gl_BackSecondaryColor = gl_SecondaryColor;
    gl_FogFragCoord = gl_FogCoord;
}`;
/** @param {string} reads */
const fragmentShader = reads=>`#version 120
void main() {
    gl_FragColor = vec4(${{ colour: 'gl_Color.rgb', secondary: 'gl_SecondaryColor.rgb',
        fog: 'gl_FogFragCoord, 0.0, 0.0' }[reads]}, gl_Color.a);
}`;

/** One random triangle and its state. @param {number} seed */
export function buildCase(seed){
    const random = generator(seed);
    const pick = (/** @type {number} */ low, /** @type {number} */ high)=>low + random() * (high - low);
    const one = (/** @type {readonly any[]} */ list)=>list[Math.floor(random() * list.length)];
    const often = (/** @type {number} */ share)=>random() < share;
    // Shaders and assembly programs are not mixed: a shader takes the place of both.
    const vertex = one(VERTEX_STAGES);
    const fragment = one(FRAGMENT_STAGES.filter(stage=>stage === 'fixed'
        || (vertex === 'fixed') || (stage === 'shader') === (vertex === 'shader')));
    // Past the range on both sides, for the clamp to show.
    const colour = ()=>[pick(-0.5, 1.5), pick(-0.5, 1.5), pick(-0.5, 1.5), pick(0, 1.2)];
    const corners = [[pick(-1, -0.5), pick(-1, -0.5)], [pick(0.5, 1), pick(-1, 0)],
        [pick(-0.5, 0.5), pick(0.5, 1)]];
    // Counter-clockwise is the front, as glFrontFace begins.
    const points = (often(0.5) ? corners : corners.reverse()).map(([x, y])=>({
        position: [x, y, pick(-0.9, 0.9), 1], front: colour(),
        secondary: colour().slice(0, 3), coordinate: pick(0, 1), back: colour() }));
    return { seed, vertex, fragment, points, reads: one(READS),
        option: fragment === 'program' && often(0.5) ? one(['linear', 'exp', 'exp2']) : null,
        flat: often(0.3), twoSide: often(0.5), sum: often(0.4), fog: often(0.5),
        linear: often(0.5), density: pick(0.5, 3), start: pick(0, 0.3), end: pick(0.6, 1.2),
        fogColour: [pick(0, 1), pick(0, 1), pick(0, 1), 1], coordinate: often(0.5),
        alpha: often(0.4) ? pick(0.1, 0.8) : null, clear: [0, 0.5, 1, 0.25],
        planes: [1, 4].filter(()=>often(0.35)).map(number=>({ number,
            equation: [pick(-1, 1), pick(-1, 1), pick(-0.5, 0.5), pick(-0.2, 0.6)] })) };
}
/** @typedef {ReturnType<typeof buildCase>} Case */

/** What the page is handed: the state, the stages' texts and the vertices' words. @param {Case} c */
export const pagePlan = c=>({ ...c, vertexProgram: vertexProgram(c.vertex),
    fragmentProgram: fragmentProgram(c),
    vertexShader: c.vertex === 'shader' ? VERTEX_SHADER : null,
    fragmentShader: c.fragment === 'shader' ? fragmentShader(c.reads) : null,
    vertices: c.points.flatMap(p=>[...p.position, ...p.front, ...p.secondary, p.coordinate,
        ...p.back]) });

const clamp = (/** @type {number} */ v)=>Math.min(1, Math.max(0, v));
/** @param {number[]} a @param {number[]} b */
const dot = (a, b)=>a.reduce((sum, v, k)=>sum + v * b[k], 0);

/** The fog factor of a distance (3.10). @param {Case} c @param {string} mode @param {number} at */
const fogFactor = (c, mode, at)=>clamp(mode === 'linear' ? (c.end - at) / (c.end - c.start)
    : Math.exp(-((c.density * at) ** (mode === 'exp2' ? 2 : 1))));

/**
 * The colours a pixel may have, or null where it is not compared: two where fog may be computed
 * at each vertex or at each fragment, as 3.10 leaves it.
 *
 * @param {Case} c @param {number} px @param {number} py  from the bottom
 * @returns {number[][] | null}
 */
export function expected(c, px, py){
    const at = [(px + 0.5) / SIZE * 2 - 1, (py + 0.5) / SIZE * 2 - 1];
    const [p, q, r] = c.points.map(point=>point.position);
    const cross = (/** @type {number[]} */ a, /** @type {number[]} */ b, /** @type {number[]} */ d)=>
        (b[0] - a[0]) * (d[1] - a[1]) - (b[1] - a[1]) * (d[0] - a[0]);
    const area = cross(p, q, r);
    const weights = [cross(q, r, at) / area, cross(r, p, at) / area, cross(p, q, at) / area];
    const least = Math.min(...weights);
    if (Math.abs(least) < HAIR)
    {
        return null;
    }
    const clear = [c.clear];
    if (least < 0)
    {
        return clear;
    }
    const mixed = (/** @type {number[]} */ values)=>dot(weights, values);
    // 2.12, and ARB_vertex_program's 2.11: a program is clipped where it is invariant.
    for (const { equation } of c.vertex === 'program' ? [] : c.planes)
    {
        const distance = mixed(c.points.map(point=>dot(equation, point.position)));
        if (Math.abs(distance) < HAIR)
        {
            return null;
        }
        if (distance < 0)
        {
            return clear;
        }
    }
    // 2.14.1 and 2.14.3.7: the back's colours are a program's or a shader's, where it is asked.
    const back = area < 0 && c.twoSide && c.vertex !== 'fixed';
    const vertexColours = c.points.map(point=>({
        primary: (back ? point.back : point.front).map(clamp),
        secondary: point.secondary.map(clamp) }));
    // 2.14.7: the last vertex of a triangle.
    const given = c.flat ? [vertexColours[2], vertexColours[2], vertexColours[2]] : vertexColours;
    const primary = [0, 1, 2, 3].map(k=>mixed(given.map(one=>one.primary[k])));
    const secondary = [0, 1, 2].map(k=>mixed(given.map(one=>one.secondary[k])));
    // 3.10: a program's own coordinate, or by the source; the distance may be |z|.
    const coordinates = c.points.map(point=>(c.vertex !== 'fixed' || c.coordinate
        ? point.coordinate : Math.abs(point.position[2])));
    const coordinate = mixed(coordinates);
    /** @type {number[]} */
    let colour;
    /** @type {number[]} */
    let factors;
    if (c.fragment === 'fixed')
    {
        // 3.9: the sum, clamped, before the fog.
        colour = primary.slice(0, 3).map((v, k)=>clamp(c.sum ? v + secondary[k] : v));
        const mode = c.linear ? 'linear' : 'exp';
        factors = c.fog ? [fogFactor(c, mode, coordinate),
            mixed(coordinates.map(one=>fogFactor(c, mode, one)))] : [];
    }
    else
    {
        colour = (c.reads === 'colour' ? primary.slice(0, 3)
            : c.reads === 'secondary' ? secondary : [coordinate, 0, 0]).map(clamp);
        factors = c.option ? [fogFactor(c, c.option, coordinate)] : [];
    }
    // 4.1.4: the alpha test, after whichever stage.
    if (c.alpha !== null)
    {
        if (Math.abs(primary[3] - c.alpha) < HAIR)
        {
            return null;
        }
        if (primary[3] < c.alpha)
        {
            return clear;
        }
    }
    const fogged = factors.map(f=>colour.map((v, k)=>f * v + (1 - f) * c.fogColour[k]));
    return (fogged.length > 0 ? fogged : [colour]).map(rgb=>[...rgb, primary[3]]);
}

/**
 * How many pixels were compared, and the first that differs.
 *
 * @param {Case} c @param {number[]} pixels
 */
export function compare(c, pixels){
    let compared = 0;
    for (let py = 0; py < SIZE; py++)
    {
        for (let px = 0; px < SIZE; px++)
        {
            const wanted = expected(c, px, py);
            if (!wanted)
            {
                continue;
            }
            compared++;
            const from = (py * SIZE + px) * 4;
            const got = pixels.slice(from, from + 4).map(v=>v / 255);
            // Each component between the ways it may be computed.
            const fine = got.every((v, k)=>v >= Math.min(...wanted.map(one=>one[k])) - TOLERANCE
                && v <= Math.max(...wanted.map(one=>one[k])) + TOLERANCE);
            if (!fine)
            {
                return { compared, wrong: { px, py, got, wanted } };
            }
        }
    }
    return { compared, wrong: null };
}

/** What runs in the page: the triangles, one after another on one context. */
function pageRunner(){
    const page = /** @type {any} */ (globalThis);
    /** @param {any[]} plans @param {number} size */
    page.stagesRun = async(plans, size)=>{
        // An adapter makes one device.
        const adapterOf = ()=>/** @type {any} */ (navigator).gpu?.requestAdapter();
        const adapter = await adapterOf();
        if (!adapter)
        {
            return { error: 'no adapter' };
        }
        /** @type {any[]} */
        const runs = [];
        const own = adapter.features.has('clip-distances') ? [['clip-distances'], []] : [[]];
        const { openStages } = await import('/sandbox/gl-stages-draw.mjs');
        for (const requiredFeatures of own)
        {
            const device = await (await adapterOf()).requestDevice({ requiredFeatures });
            const { draw } = openStages(device, size);
            const results = [];
            for (const plan of plans)
            {
                device.pushErrorScope('validation');
                const drawn = await draw(plan);
                const refused = await device.popErrorScope();
                results.push({ ...drawn, refused: refused?.message ?? null });
            }
            runs.push({ features: requiredFeatures, results });
        }
        return { runs };
    };
}

async function main(){
    const flag = (/** @type {string} */ name, /** @type {number} */ fallback)=>{
        const at = process.argv.indexOf(name);
        return at < 0 ? fallback : Number(process.argv[at + 1]);
    };
    const seed = flag('--seed', 1);
    const cases = Array.from({ length: flag('--count', 400) }, (_, k)=>
        buildCase(seed * 1000003 + k));
    let failed = 0;
    await onGatePage([pageRunner], async call=>{
        const { runs } = sound(await call('stagesRun', cases.map(pagePlan), SIZE));
        for (const { features, results } of runs)
        {
            let pixels = 0;
            let wrong = 0;
            /** @type {Set<string>} */
            const pairs = new Set();
            cases.forEach((c, k)=>{
                const { pixels: got, error, said, refused } = results[k];
                const verdict = compare(c, got);
                pixels += verdict.compared;
                pairs.add(`${c.vertex}+${c.fragment}`);
                if (verdict.wrong || error !== 0 || refused || said.length > 0)
                {
                    if (wrong++ < 5)
                    {
                        console.log(`seed ${c.seed}: ${JSON.stringify({ ...verdict.wrong, error,
                            refused, said, state: { ...c, points: undefined } })}`);
                    }
                }
            });
            console.log(`${features.includes('clip-distances') ? 'the device\'s clip distances'
                : 'planes by discarding'}: ${cases.length - wrong} of ${cases.length} triangles as`
                + ` the text has them, ${pairs.size} pairs of stages, ${pixels} pixels compared`);
            failed += wrong;
        }
    });
    process.exitCode = failed === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    await main();
}
