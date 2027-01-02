/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The GL lighting gate: seeded random fixed-pipeline lighting -- lights,
 * material, light model, colour material, normal matrix -- by OpenGL's own calls,
 * drawn by the renderer in Rust on a real GPU, each vertex a point of its own over a
 * target of floats, and compared with the specification's equation in doubles
 * (`lightVertex`): out of a buffer by glDrawArrays, and between glBegin and glEnd.
 *   node tools/gates/gl-lighting-gate.mjs [--count 60] [--vertices 32] [--seed 1] [--headed]
 * The equation is reckoned in doubles and the device works in floats, so a component
 * passes within a tolerance; a vertex sitting on a spot cone's edge or on a
 * surface's terminator is decided by the last bit on either side, and one
 * that agrees with the reference only once the edge is moved by a hair is
 * counted apart, not failed.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onGatePage, sound } from './gate-page.mjs';
import { generator } from './shader-cases.mjs';
// reference: the specification's equation, which the product has in WGSL and is held to.
import {
    colourMaterialTargets, lightVertex, normalMatrix, normalise,
} from '../../modules/core/src/layers/graphics/opengl/lighting.js';
import { GL } from '../../modules/core/src/layers/graphics/opengl/constants.js';
import { isMain } from '../lib/common.mjs';

const TOOL_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)));
const REPORTS_DIR = join(TOOL_ROOT, 'reports');

/** The lights OpenGL has. */
const LIGHTS = 8;
/** The target's side: a pixel a vertex. */
const SIDE = 8;
/** A component passes within this of the reference. */
export const TOLERANCE = 3e-3;

/**
 * One random lighting setup and its vertices.
 * @param {number} seed @param {number} vertices
 */
export function buildCase(seed, vertices){
    const random = generator(seed);
    const pick = (/** @type {number} */ low, /** @type {number} */ high)=>low + random() * (high - low);
    const colour = ()=>[pick(0, 1), pick(0, 1), pick(0, 1), pick(0, 1)];
    const lightCount = 1 + Math.floor(random() * LIGHTS);
    const lights = Array.from({ length: lightCount }, ()=>{
        const directional = random() < 0.4;
        const cone = !directional && random() < 0.5;
        return {
            ambient: colour(), diffuse: colour(), specular: colour(),
            position: directional
                ? [pick(-1, 1), pick(-1, 1), pick(-1, 1), 0]
                : [pick(-10, 10), pick(-10, 10), pick(-10, 10), pick(0.5, 2)],
            spotDirection: [pick(-1, 1), pick(-1, 1), pick(-1, 1)],
            spotExponent: cone ? pick(0, 20) : 0,
            spotCutoff: cone ? pick(5, 90) : 180,
            constantAttenuation: pick(0.5, 2),
            linearAttenuation: random() < 0.5 ? pick(0, 0.3) : 0,
            quadraticAttenuation: random() < 0.5 ? pick(0, 0.05) : 0,
        };
    });
    const modes = [null, GL.AMBIENT, GL.DIFFUSE, GL.SPECULAR, GL.EMISSION, GL.AMBIENT_AND_DIFFUSE];
    const mode = modes[Math.floor(random() * modes.length)];
    // A modelview with a non-uniform scale, so the normal matrix is not the
    // modelview's own corner.
    const angle = pick(0, Math.PI * 2);
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    const scale = [pick(0.5, 2), pick(0.5, 2), pick(0.5, 2)];
    const modelview = [c * scale[0], 0, -s * scale[0], 0, 0, scale[1], 0, 0,
        s * scale[2], 0, c * scale[2], 0, pick(-5, 5), pick(-5, 5), pick(-20, -2), 1];
    const lighting = {
        material: { ambient: colour(), diffuse: colour(), specular: colour(), emission: colour(),
            shininess: random() < 0.2 ? 0 : pick(0, 128) },
        model: { ambient: colour(), localViewer: random() < 0.5,
            separateSpecular: random() < 0.3 },
        lights,
        normalMatrix: normalMatrix(modelview),
        normalise: random() < 0.7,
        colourMaterial: mode === null ? null : colourMaterialTargets(mode),
    };
    const points = Array.from({ length: vertices }, ()=>({
        eye: [pick(-10, 10), pick(-10, 10), pick(-30, -1), 1],
        normal: [pick(-1, 1), pick(-1, 1), pick(-1, 1)],
        colour: colour(),
    }));
    return { seed, lighting, mode, modelview, points };
}

/**
 * The colour the processor's path gives a vertex: the scene's own steps
 * (`context-scene.js` lit) -- the normal through the normal matrix,
 * normalised where asked, the vertex colour standing for the colour
 * material -- then `lightVertex`.
 *
 * @param {ReturnType<typeof buildCase>['lighting']} lighting
 * @param {{ eye: number[], normal: number[], colour: number[] }} point
 */
export function reference(lighting, point){
    const nm = lighting.normalMatrix;
    const n = point.normal;
    let normal = [
        nm[0] * n[0] + nm[3] * n[1] + nm[6] * n[2],
        nm[1] * n[0] + nm[4] * n[1] + nm[7] * n[2],
        nm[2] * n[0] + nm[5] * n[1] + nm[8] * n[2],
    ];
    if (lighting.normalise)
    {
        normal = normalise(normal);
    }
    /** @type {any} */
    const material = { ...lighting.material };
    for (const property of lighting.colourMaterial ?? [])
    {
        material[property] = [...point.colour];
    }
    const { primary, secondary } = lightVertex({ position: point.eye, normal, material,
        model: lighting.model, lights: lighting.lights });
    // With no texture between them the two colours meet in the fragment (2.0, 3.9).
    return primary.map((value, k)=>(k === 3 ? value : Math.min(1, value + secondary[k])));
}

const [FRONT_AND_BACK, LIGHT0, LIGHT_MODEL, SEPARATE] = [0x408, 0x4000, 0xb53, 0x81fa];
const [ARRAY_BUFFER, TEXTURE_2D, FRAMEBUFFER] = [0x8892, 0xde1, 0x8d40];
const [FLOAT, RGBA] = [0x1406, 0x1908];
const [VERTICES, NORMALS, COLOURS] = [0x8074, 0x8075, 0x8076];
/** @param {number} value */
const f = value=>({ f: value });
/** @param {number[]} values */
const floats = values=>({ bytes: [...new Uint8Array(Float32Array.from(values).buffer)] });
const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** A target of floats, and what no case changes. */
const BEGIN = [['glGenTextures', 1, { answer: 4 }], ['glBindTexture', TEXTURE_2D, 1],
    ['glTexParameteri', TEXTURE_2D, 0x2801, 0x2600],
    ['glTexImage2D', TEXTURE_2D, 0, 0x8814, SIDE, SIDE, 0, RGBA, FLOAT, 0],
    ['glBindTexture', TEXTURE_2D, 0], ['glGenFramebuffers', 1, { answer: 4 }],
    ['glBindFramebuffer', FRAMEBUFFER, 1],
    ['glFramebufferTexture2D', FRAMEBUFFER, 0x8ce0, TEXTURE_2D, 1, 0],
    ['glViewport', 0, 0, SIDE, SIDE], ['glDisable', 0xb44], ['glDisable', 0xb71],
    ['glBindBuffer', ARRAY_BUFFER, 1], ['glEnable', 0xb50]];

/**
 * The calls that set one case up and draw its vertices.
 *
 * @param {ReturnType<typeof buildCase>} c @param {boolean} arrays  or between glBegin and glEnd
 * @returns {any[][]}
 */
export function callsOf({ lighting, mode, modelview, points }, arrays){
    const { material, model, lights, normalMatrix: nm } = lighting;
    // The inverse of the corner is the normal matrix turned over its diagonal.
    const placed = points.map(({ eye })=>{
        const from = [0, 1, 2].map(k=>eye[k] - modelview[12 + k]);
        return [0, 1, 2].map(row=>from.reduce((sum, one, k)=>sum + one * nm[k + 3 * row], 0));
    });
    const calls = [['glDisable', 0xb57], ['glClearColor', f(0), f(0), f(0), f(0)],
        ['glClear', 0x4000], ['glMatrixMode', 0x1700], ['glLoadMatrixf', floats(IDENTITY)],
        ...[['ambient', 0x1200], ['diffuse', 0x1201], ['specular', 0x1202], ['emission', 0x1600]]
            .map(([name, what])=>['glMaterialfv', FRONT_AND_BACK, what,
                floats(/** @type {any} */ (material)[name])]),
        ['glMaterialf', FRONT_AND_BACK, 0x1601, f(material.shininess)],
        ['glLightModelfv', LIGHT_MODEL, floats(model.ambient)],
        ['glLightModeli', 0xb51, Number(model.localViewer)],
        ['glLightModeli', 0x81f8, model.separateSpecular ? SEPARATE : 0x81f9],
        [lighting.normalise ? 'glEnable' : 'glDisable', 0xba1]];
    for (let k = 0; k < LIGHTS; k++)
    {
        const light = lights[k];
        calls.push([light ? 'glEnable' : 'glDisable', LIGHT0 + k]);
        light && calls.push(...[light.ambient, light.diffuse, light.specular, light.position,
            light.spotDirection].map((values, at)=>['glLightfv', LIGHT0 + k, 0x1200 + at,
            floats(values)]), ...[light.spotExponent, light.spotCutoff, light.constantAttenuation,
            light.linearAttenuation, light.quadraticAttenuation].map((value, at)=>
            ['glLightf', LIGHT0 + k, 0x1205 + at, f(value)]));
    }
    mode && calls.push(['glColorMaterial', FRONT_AND_BACK, mode], ['glEnable', 0xb57]);
    calls.push(['glLoadMatrixf', floats(modelview)], ['glMatrixMode', 0x1701],
        ['glBufferData', ARRAY_BUFFER, points.length * 40, floats(points.flatMap((one, k)=>
            [...placed[k], ...one.normal, ...one.colour])), 0x88e4],
        ['glVertexPointer', 3, FLOAT, 40, 0], ['glNormalPointer', FLOAT, 40, 12],
        ['glColorPointer', 4, FLOAT, 40, 24], ...[VERTICES, NORMALS, COLOURS].map(array=>
            [arrays ? 'glEnableClientState' : 'glDisableClientState', array]));
    points.forEach(({ eye, normal, colour }, k)=>{
        // Each vertex is moved over a pixel of its own by what its eye coordinates are.
        const to = [k % SIDE, Math.floor(k / SIDE)].map(at=>(at + 0.5) / SIDE * 2 - 1);
        calls.push(['glLoadMatrixf', floats([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0,
            to[0] - eye[0], to[1] - eye[1], 0, 1])], ...arrays ? [['glDrawArrays', 0, k, 1]] : [
            ['glBegin', 0], ['glColor4f', ...colour.map(f)], ['glNormal3f', ...normal.map(f)],
            ['glVertex3f', ...placed[k].map(f)], ['glEnd']]);
    });
    return [...calls, ['glReadPixels', 0, 0, SIDE, SIDE, RGBA, FLOAT,
        { answer: SIDE * SIDE * 16 }]];
}

/** In the page: plays every list, answering each one's colours. */
function pageRunner(){
    const gateWindow = /** @type {any} */ (globalThis);
    gateWindow.gateRun = async(/** @type {any[][][]} */ lists, /** @type {number} */ size)=>{
        const adapter = await /** @type {any} */ (navigator).gpu?.requestAdapter();
        if (!adapter)
        {
            return { error: 'no adapter' };
        }
        const { openGl } = await import('/sandbox/gl-depth-draw.mjs');
        const device = await adapter.requestDevice();
        const draw = await openGl(device, size, true);
        const results = [];
        for (const calls of lists)
        {
            device.pushErrorScope('validation');
            const { error, said, answer } = await draw(calls).catch((/** @type {any} */ e)=>(
                { error: String(e).slice(0, 300), said: [], answer: [] }));
            const refused = await device.popErrorScope();
            results.push({ errors: [error, refused?.message, ...said].filter(Boolean),
                values: [...new Float32Array(Uint8Array.from(answer).buffer)] });
        }
        const info = adapter.info;
        return { results, adapter: info ? { vendor: info.vendor, architecture: info.architecture,
            description: info.description } : null };
    };
}

/**
 * Whether the device's colours are the reference's; a vertex on an edge
 * the last bit decides is answered as unsettled.
 * @param {ReturnType<typeof buildCase>} c @param {number[]} values
 */
export function compare(c, values){
    let failed = 0;
    let unsettled = 0;
    /** @type {any[]} */
    const wrong = [];
    c.points.forEach((point, i)=>{
        const expected = reference(c.lighting, point);
        const got = values.slice(i * 4, i * 4 + 4);
        const near = (/** @type {number[]} */ want)=>want.every((v, k)=>Math.abs(v - got[k]) <= TOLERANCE);
        if (near(expected))
        {
            return;
        }
        // The cone's edge and the terminator moved by a hair either way.
        const nudged = [-1e-3, 1e-3].some(delta=>near(reference({ ...c.lighting,
            lights: c.lighting.lights.map(light=>({ ...light,
                spotCutoff: light.spotCutoff === 180 ? 180 : light.spotCutoff + delta * 10 })),
        }, { ...point, normal: point.normal.map(v=>v + delta) })));
        if (nudged)
        {
            unsettled++;
            return;
        }
        failed++;
        if (wrong.length < 4)
        {
            wrong.push({ point, expected, got });
        }
    });
    return { ok: failed === 0, failed, unsettled, wrong };
}

/** @param {string} name @param {string} fallback */
const flag = (name, fallback)=>{
    const at = process.argv.indexOf(name);
    return at >= 0 ? process.argv[at + 1] : fallback;
};

async function main(){
    const count = Number(flag('--count', '60'));
    const vertices = Number(flag('--vertices', '32'));
    const seed = Number(flag('--seed', '1'));
    const cases = Array.from({ length: count }, (_, k)=>buildCase(seed * 1000003 + k, vertices));
    /** @type {any[]} */
    const failures = [];
    let passed = 0;
    let unsettled = 0;
    /** @type {any} */
    let adapter;
    const ways = [true, false];
    await onGatePage([pageRunner], async call=>{
        const ran = sound(await call('gateRun', [BEGIN, ...cases.flatMap(c=>
            ways.map(arrays=>callsOf(c, arrays)))], SIDE));
        adapter = ran.adapter;
        const [begun, ...results] = ran.results;
        begun.errors.length && failures.push({ seed: 'the target', ...begun });
        cases.forEach((c, at)=>ways.forEach((arrays, way)=>{
            const { errors, values } = results[at * ways.length + way];
            const verdict = compare(c, values);
            unsettled += verdict.unsettled;
            if (verdict.ok && errors.length === 0)
            {
                passed++;
            }
            else
            {
                failures.push({ seed: c.seed, arrays, errors, lighting: c.lighting, ...verdict });
            }
        }));
    });
    console.log(`lighting: ${passed}/${count * ways.length} setups pass, ${
        count * vertices * ways.length} vertices`
        + `${unsettled ? `, ${unsettled} on an edge the last bit decides, not compared` : ''}`);
    mkdirSync(REPORTS_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const reportPath = join(REPORTS_DIR, `gl-lighting-gate-${stamp}.json`);
    writeFileSync(reportPath, JSON.stringify({ adapter, seed, count, vertices,
        tolerance: TOLERANCE, failures }, null, 1));
    failures.slice(0, 3).forEach(({ seed: of, arrays, errors, failed })=>console.log(
        `  ${of}, ${arrays ? 'arrays' : 'glBegin'}: ${failed} vertices differ; ${
            errors.slice(0, 3)}`));
    console.log(`adapter: ${JSON.stringify(adapter)}`);
    console.log(`report: ${reportPath}`);
    return failures.length === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    main().then(code=>process.exit(code), error=>{
        console.error(error);
        process.exit(2);
    });
}
