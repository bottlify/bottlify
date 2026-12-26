/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a draw is told of the context's state (`context-scene.js`) is that state now, however
 * little of it is read again: seeded runs of the calls that set it - each value changed and
 * changed back, zeros of either sign and no number at all, attribute stacks, display lists,
 * a drawable of another size, wglCopyContext, two contexts of a sharing group by turns - and
 * every draw's scene against the scene of a new context that made the same calls and no draw.
 * A scene that kept a part a call had changed says another value than the new one's.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { glRun } from './run.fixture.js';

/**
 * A context's call; besides them `['list', mode, calls]`, a display list made and called, and
 * `['copy', mask, calls]`, the state of a context that made those calls laid over this one's.
 *
 * @typedef {[name: string, ...args: any[]]} Call
 */

/** A seeded generator of numbers in [0, 1) (mulberry32). @param {number} seed */
const seeded = seed=>()=>{
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const FUNCS = [GL.NEVER, GL.LESS, GL.EQUAL, GL.LEQUAL, GL.GREATER, GL.NOTEQUAL, GL.GEQUAL,
    GL.ALWAYS];
const FACTORS = [GL.ZERO, GL.ONE, GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.DST_COLOR];
const OPS = [GL.KEEP, GL.ZERO, GL.REPLACE, GL.INCR, GL.DECR, GL.INVERT];
const EQUATIONS = [GL.FUNC_ADD, GL.FUNC_SUBTRACT, GL.MIN];
const FACES = [GL.FRONT, GL.BACK, GL.FRONT_AND_BACK];
const GROUPS = [GL.COLOR_BUFFER_BIT, GL.DEPTH_BUFFER_BIT, GL.STENCIL_BUFFER_BIT, GL.ENABLE_BIT,
    GL.POLYGON_BIT, GL.FOG_BIT, GL.SCISSOR_BIT | GL.VIEWPORT_BIT, GL.CURRENT_BIT,
    GL.LIGHTING_BIT | GL.TRANSFORM_BIT, GL.POINT_BIT | GL.LINE_BIT, GL.ALL_ATTRIB_BITS];

/**
 * What makes a run's calls that set something the scene names, of few values each, so that it
 * comes back to those it had: all of one theme, whose calls show only together with its
 * switches on, and a few of any other.
 *
 * @param {() => number} random @param {number} theme  which one, by turns
 * @returns {{ first: Call[], next: () => Call }}  its switches on, and a call to go on with
 */
function settings(random, theme){
    /** @template T @param {readonly T[]} list @returns {T} */
    const of = list=>list[Math.floor(random() * list.length)];
    const flag = ()=>of([0, 1]);
    const part = ()=>of([0, 0.25, 0.5, 1]);
    /** What a call may be given of a float it keeps as it is. */
    const odd = ()=>of([0, -0, NaN, 1]);
    /** @type {{ caps: number[], calls: (() => Call)[] }[]} */
    const themes = [
        { caps: [GL.STENCIL_TEST, GL.STENCIL_TEST_TWO_SIDE_EXT, GL.CULL_FACE], calls: [
            ()=>['glActiveStencilFaceEXT', of([GL.FRONT, GL.BACK])],
            ()=>['glStencilFunc', of(FUNCS), of([0, 1, 128]), of([255, 15])],
            ()=>['glStencilOp', of(OPS), of(OPS), of(OPS)],
            ()=>['glStencilMask', of([255, 15])],
            ()=>['glStencilFuncSeparate', of(FACES), of(FUNCS), of([0, 1]), of([255, 1])],
            ()=>['glStencilOpSeparate', of(FACES), of(OPS), of(OPS), of(OPS)],
            ()=>['glStencilMaskSeparate', of(FACES), of([255, 3])],
            ()=>['glCullFace', of(FACES)],
        ] },
        { caps: [GL.BLEND, GL.COLOR_LOGIC_OP, GL.ALPHA_TEST], calls: [
            ()=>[of(['glEnablei', 'glDisablei']), GL.BLEND, of([0, 1])],
            ()=>['glBlendFunc', of(FACTORS), of(FACTORS)],
            ()=>['glBlendFuncSeparate', of(FACTORS), of(FACTORS), of(FACTORS), of(FACTORS)],
            ()=>['glBlendEquation', of(EQUATIONS)],
            ()=>['glBlendEquationSeparate', of(EQUATIONS), of(EQUATIONS)],
            ()=>['glBlendColor', part(), part(), part(), part()],
            ()=>['glBlendColor', odd(), odd(), 0, odd()],
            ()=>['glColorMask', flag(), flag(), flag(), flag()],
            ()=>['glColorMaski', of([0, 1]), flag(), flag(), flag(), flag()],
            ()=>['glLogicOp', of([GL.COPY, GL.XOR])],
            ()=>['glAlphaFunc', of(FUNCS), odd()],
        ] },
        { caps: [GL.DEPTH_TEST, GL.DEPTH_CLAMP, GL.POLYGON_OFFSET_FILL, GL.SCISSOR_TEST], calls: [
            ()=>['glDepthFunc', of(FUNCS)],
            ()=>['glDepthMask', flag()],
            ()=>['glDepthRange', of([0, 0.5]), of([1, 0.5])],
            ()=>['glDepthRange', odd(), odd()],
            ()=>['glPolygonOffset', of([0, 1, -1]), of([0, 2])],
            ()=>['glPolygonOffsetClamp', odd(), odd(), of([0, 0.5])],
            ()=>['glScissor', of([0, 2]), of([0, 1]), of([4, 8]), of([4, 8])],
            ()=>['glViewport', of([0, 1]), of([0, 1]), of([4, 8]), of([4, 8])],
            ()=>['glClipControl', of([GL.LOWER_LEFT, GL.UPPER_LEFT]),
                of([GL.NEGATIVE_ONE_TO_ONE, GL.ZERO_TO_ONE])],
            ()=>['resize', of([8, 16]), of([8, 12])],
        ] },
        { caps: [GL.FOG, GL.CLIP_PLANE0, GL.CLIP_PLANE0 + 3], calls: [
            ()=>['glClipPlane', GL.CLIP_PLANE0 + of([0, 3]), [part(), part(), part(), part()]],
            ()=>['glFogf', of([GL.FOG_DENSITY, GL.FOG_START, GL.FOG_END]), part()],
            ()=>['glFogf', of([GL.FOG_START, GL.FOG_END]), odd()],
            ()=>['glFogf', GL.FOG_MODE, of([GL.LINEAR, GL.EXP, GL.EXP2])],
            ()=>['glFogfv', GL.FOG_COLOR, [part(), part(), part(), part()]],
            ()=>['glTranslatef', of([0, 1]), 0, of([0, 1])],
            ()=>['glLoadIdentity'],
        ] },
        { caps: [GL.LIGHTING, GL.LIGHT0, GL.LIGHT1, GL.NORMALIZE, GL.RESCALE_NORMAL,
            GL.COLOR_MATERIAL, GL.COLOR_SUM], calls: [
            ()=>['glLightModelfv', GL.LIGHT_MODEL_AMBIENT, [part(), part(), part(), part()]],
            ()=>['glLightModelf', of([GL.LIGHT_MODEL_LOCAL_VIEWER, GL.LIGHT_MODEL_TWO_SIDE]),
                flag()],
            ()=>['glColor4f', part(), part(), part(), part()],
            ()=>['glNormal3f', part(), part(), 1],
            ()=>['glSecondaryColor3fEXT', part(), part(), part()],
            ()=>['glMatrixMode', of([GL.MODELVIEW, GL.PROJECTION])],
        ] },
        { caps: [GL.POINT_SMOOTH, GL.LINE_SMOOTH, GL.LINE_STIPPLE, GL.POLYGON_SMOOTH,
            GL.VERTEX_PROGRAM_TWO_SIDE_ARB, GL.VERTEX_PROGRAM_POINT_SIZE_ARB, GL.POLYGON_STIPPLE,
            GL.RASTERIZER_DISCARD], calls: [
            ()=>['glFrontFace', of([GL.CW, GL.CCW])],
            ()=>['glShadeModel', of([GL.FLAT, GL.SMOOTH])],
            ()=>['glProvokingVertex', of([GL.FIRST_VERTEX_CONVENTION,
                GL.LAST_VERTEX_CONVENTION])],
            ()=>['glPolygonMode', of(FACES), of([GL.FILL, GL.LINE])],
            ()=>['glPointSize', of([1, 2])],
            ()=>['glLineWidth', of([1, 2])],
        ] },
    ];
    const own = themes[theme % themes.length];
    const every = themes.flatMap(one=>one.calls);
    const calls = [...own.calls, ...Array.from({ length: 4 }, ()=>of(every))];
    const caps = [...own.caps, ...own.caps, of(of(themes).caps), of(of(themes).caps)];
    return { first: own.caps.map(cap=>['glEnable', cap]), next: ()=>{
        const drawn = random();
        return drawn < 0.25 ? [random() < 0.7 ? 'glEnable' : 'glDisable', of(caps)]
            : drawn < 0.31 ? ['glPushAttrib', of(GROUPS)]
                : drawn < 0.38 ? ['glPopAttrib'] : of(calls)();
    } };
}

/** @param {() => number} random @param {() => Call} setting @returns {Call} */
const step = (random, setting)=>(random() < 0.06
    ? ['list', random() < 0.5 ? GL.COMPILE : GL.COMPILE_AND_EXECUTE,
        Array.from({ length: 1 + Math.floor(random() * 4) }, ()=>setting())]
    : setting());

/** What the scene says, of its own: every value in it, its functions by what they say. */
const NOT_VALUES = new Set(['matrices', 'framebuffer', 'boundTextures', 'viewportAt', 'version',
    'boxes']);
/** @param {any} value @param {string} [key] @returns {any} */
function plain(value, key = ''){
    if (NOT_VALUES.has(key))
    {
        return undefined;
    }
    if (typeof value === 'function')
    {
        return 'function';
    }
    if (value === null || typeof value !== 'object')
    {
        return value;
    }
    if (Array.isArray(value) || ArrayBuffer.isView(value))
    {
        return Array.from(/** @type {any} */ (value), one=>plain(one));
    }
    return Object.fromEntries(Object.keys(value).map(name=>[name, plain(value[name], name)]));
}

/** A context whose draws are kept as what their scenes say. @param {any} [shareGroup] */
function watched(shareGroup = undefined){
    /** @type {any[]} */
    const scenes = [];
    const gpu = {
        attach(){}, detach(){}, clear(){}, releaseBuffer(){}, noteAssembled(){},
        /** @param {any} _context @param {() => any} scene */
        drawImmediate(_context, scene){
            const drawn = scene();
            /** @type {string[]} */
            const said = [];
            for (const topology of ['point-list', 'line-list', 'triangle-list'])
            {
                drawn.unrasterised(topology, true, (/** @type {string} */ detail)=>
                    said.push(detail));
            }
            const kept = plain(drawn);
            // Found among those of late by `===`: a zero of either sign is one value there, and
            // one test or one offset to the device.
            for (const pooled of [kept.alphaTest, kept.polygonOffset])
            {
                for (const name of Object.keys(pooled ?? {}))
                {
                    pooled[name] = pooled[name] === 0 ? 0 : pooled[name];
                }
            }
            // The clip planes named are the first so many of the numbers.
            scenes.push({ ...kept, said,
                clipNumbers: drawn.clipPlanes.map((/** @type {any} */ _, /** @type {number} */ k)=>
                    drawn.clipNumbers[k]) });
        },
    };
    const holds = (/** @type {string} */ name, /** @type {number} */ length)=>({
        bytes: new Uint8Array(length), release(){}, until(){} });
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds, shareGroup,
        gpu: /** @type {any} */ (gpu), divergence: ()=>{} }));
    gl.attach({ width: 8, height: 8, doubleBuffered: false, depthBits: 24, stencilBits: 8 });
    return { gl, scenes };
}

/** @param {any} gl @param {Call} call */
function make(gl, [name, ...args]){
    if (name === 'copy')
    {
        const source = after(args[1]).gl;
        gl.pasteAttribs(source.copyAttribs(args[0]));
        source.destroy();
        return;
    }
    if (name !== 'list')
    {
        assert.equal(typeof gl[name], 'function', name);
        gl[name](...args);
        return;
    }
    gl.glNewList(1, args[0]);
    args[1].forEach((/** @type {Call} */ call)=>make(gl, call));
    gl.glEndList();
    gl.glCallList(1);
}

/** @param {any} gl */
function draw(gl){
    gl.glBegin(GL.TRIANGLES);
    [[0, 0], [1, 0], [0, 1]].forEach(([x, y])=>gl.glVertex2f(x, y));
    gl.glEnd();
}

/** A new context that made these calls. @param {Call[]} calls */
function after(calls){
    const side = watched();
    calls.forEach(call=>make(side.gl, call));
    return side;
}

/** The scene of a new context's first draw after these calls. @param {Call[]} calls */
function afresh(calls){
    const { gl, scenes } = after(calls);
    draw(gl);
    gl.destroy();
    return scenes[0];
}

test('every draw\'s scene is the state as it stands, whatever was drawn before', ()=>{
    /** How many draws saw a value of each name differ from the draw before. @type {Map<string, number>} */
    const moved = new Map();
    for (let seed = 1; seed <= 60; seed++)
    {
        const random = seeded(seed);
        const { first, next } = settings(random, seed);
        const one = watched();
        const sides = [one, watched(one.gl.shareGroup)].map(side=>({ ...side,
            calls: [...first] }));
        sides.forEach(({ gl })=>first.forEach(call=>make(gl, call)));
        for (let n = 0; n < 40; n++)
        {
            const at = random() < 0.6 ? 0 : 1;
            const side = sides[at];
            if (random() < 0.04)
            {
                const other = sides[1 - at];
                const mask = random() < 0.5 ? GL.ALL_ATTRIB_BITS : GL.DEPTH_BUFFER_BIT;
                side.gl.pasteAttribs(other.gl.copyAttribs(mask));
                side.calls.push(['copy', mask, [...other.calls]]);
            }
            // Often nothing between two draws, or one call; now and then many.
            const count = Math.floor(random() ** 3 * 9);
            for (let k = 0; k < count; k++)
            {
                const call = step(random, next);
                make(side.gl, call);
                side.calls.push(call);
            }
            draw(side.gl);
            const drawn = side.scenes[side.scenes.length - 1];
            assert.deepEqual(drawn, afresh(side.calls),
                `seed ${seed}, draw ${n}, after ${JSON.stringify(side.calls.slice(-count))}`);
            const before = side.scenes[side.scenes.length - 2];
            for (const name of before ? Object.keys(drawn) : [])
            {
                if (JSON.stringify(before[name]) !== JSON.stringify(drawn[name]))
                {
                    moved.set(name, (moved.get(name) ?? 0) + 1);
                }
            }
        }
        sides.forEach(({ gl })=>gl.destroy());
    }
    // What the scene names of the fixed state and no call of the run ever moved is not held.
    for (const name of ['blend', 'blendColor', 'perBuffer', 'stencil', 'stencilBack', 'cull',
        'polygonOffset', 'alphaTest', 'operations', 'scissor', 'viewport', 'depthRange',
        'clipControl', 'clipPlanes', 'fog', 'fogState', 'lighting', 'flat', 'lastProvokes',
        'polygonMode', 'frontIsCcw', 'colourSum', 'pointSize', 'twoSide', 'discard', 'current',
        'modelview', 'said'])
    {
        assert.ok((moved.get(name) ?? 0) > 3, `${name} moved ${moved.get(name) ?? 0} times`);
    }
});
