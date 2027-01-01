/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the engine leaves out of a ring's run it still knows, whatever call follows: every call
 * the table says is known from elsewhere (`knownFrom`) before every call that is made, through
 * the routines, with all the engine's context holds compared after each run against a context
 * that made every call at once (`held-state.fixture.js`). Two faults were found by reading and
 * not by the gate of random programs, which compares what a program asked: a unit chosen by a
 * call left out and set by one made, and a buffer bound where the block keeps none.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { leftBeforeMade } from '../d3d8/left-out.fixture.js';
import { OTHER_NAMES } from './proofs.js';
import { GL_CALLS, GL_COMMANDS } from './commands.js';
import { GL } from './constants.js';
import { DEBUG } from './context-debug.js';
import * as cork from '../../../../../cork/src/index.js';
import { DATA, SIDE, f, random, u32, standOn } from '../../../gl-threads.fixture.js';

const { play } = standOn(cork);

/** @typedef {import('../../../gl-threads.fixture.js').Step} Step */
/** @typedef {[string, ...number[]]} Call */

/** The floats every pointer names, the program's memory being the same throughout. */
const VALUES = Array.from({ length: 64 }, (unused, k)=>(k % 5 === 0 ? 1 : (k % 7) / 8));
const AT = DATA[0] + 0x100;
const NAMES = DATA[0] + 0x300;
const TEXT = DATA[0] + 0x400;
const UNIFORMS = `uniform float f1; uniform vec2 f2; uniform vec3 f3; uniform vec4 f4;
uniform int i1; uniform ivec2 i2; uniform ivec3 i3; uniform ivec4 i4;
uniform mat2 m2; uniform mat4 m4; uniform mat2x4 m24; uniform mat4x2 m42; uniform sampler2D s;
uniform mat3 m3; uniform mat2x3 m23; uniform mat3x2 m32; uniform mat3x4 m34; uniform mat4x3 m43;
void main()
{
    gl_FragColor = vec4(f1) + vec4(f2, f3.xy) + f4 + vec4(float(i1)) + vec4(vec2(i2), vec2(i3.xy))
        + vec4(i4) + vec4(m2[0], m2[1]) + m4[2] + m24[1] + vec4(m42[3], m42[0])
        + texture2D(s, vec2(0.5)) + vec4(m3[2] + m23[1] + m43[3], 1.0) + m34[2]
        + vec4(m32[2], m32[0]);
}
`;
/** The second name of the namespace shaders and programs share. */
const PROGRAM = 2;
const LOCATIONS = { f1: 0, f2: 1, f3: 2, f4: 3, i1: 4, i2: 5, i3: 6, i4: 7, m2: 8, m4: 9,
    m24: 10, m42: 11, s: 12, m3: 13, m23: 14, m32: 15, m34: 16, m43: 17 };

/** A call made each of these ways. @param {string} name @param {number[][]} ways @returns {Call[][]} */
const each = (name, ...ways)=>ways.map(args=>[([name, ...args])]);
/** @param {number[]} values */
const floats = (...values)=>values.map(f);
/** @param {number[]} values  doubles, two words each */
const doubles = (...values)=>[...new Uint32Array(new Float64Array(values).buffer)];
/** A call inside glBegin and glEnd. @param {Call} call @returns {Call[]} */
const between = call=>[['glBegin', GL.TRIANGLES], call, ['glEnd']];

/** Every way of each call, by its name without what tells one form of it from another. */
const WAYS = /** @type {Record<string, Call[][]>} */ ({
    ...Object.fromEntries(['glEnable', 'glDisable'].map(name=>[name, each(name, [GL.BLEND],
        [GL.TEXTURE_2D], [GL.TEXTURE_GEN_S], [GL.STENCIL_TEST], [GL.VERTEX_PROGRAM_ARB])])),
    ...Object.fromEntries(['glEnableClientState', 'glDisableClientState'].map(name=>[name,
        each(name, [GL.VERTEX_ARRAY], [GL.NORMAL_ARRAY], [GL.COLOR_ARRAY],
            [GL.TEXTURE_COORD_ARRAY], [GL.INDEX_ARRAY], [GL.EDGE_FLAG_ARRAY],
            [GL.SECONDARY_COLOR_ARRAY], [GL.FOG_COORDINATE_ARRAY])])),
    glBindTexture: each('glBindTexture', [GL.TEXTURE_2D, 1], [GL.TEXTURE_2D, 2],
        [GL.TEXTURE_2D, 3], [GL.TEXTURE_CUBE_MAP, 4], [GL.TEXTURE_3D, 5], [GL.TEXTURE_1D, 6],
        [GL.TEXTURE_CUBE_MAP, 0]),
    glActiveTexture: each('glActiveTexture', [GL.TEXTURE0], [GL.TEXTURE0 + 1], [GL.TEXTURE0 + 3]),
    glClientActiveTexture: each('glClientActiveTexture', [GL.TEXTURE0], [GL.TEXTURE0 + 1],
        [GL.TEXTURE0 + 7]),
    glBindBuffer: [GL.ARRAY_BUFFER, GL.PIXEL_UNPACK_BUFFER, GL.ELEMENT_ARRAY_BUFFER,
        GL.PIXEL_PACK_BUFFER, GL.UNIFORM_BUFFER, GL.COPY_READ_BUFFER, GL.COPY_WRITE_BUFFER,
        GL.TEXTURE_BUFFER].flatMap(target=>each('glBindBuffer', [target, 1], [target, 2])),
    glBindProgramARB: each('glBindProgramARB', [GL.VERTEX_PROGRAM_ARB, 1],
        [GL.FRAGMENT_PROGRAM_ARB, 3], [GL.VERTEX_PROGRAM_ARB, 2], [GL.FRAGMENT_PROGRAM_ARB, 4]),
    glMatrixMode: each('glMatrixMode', [GL.MODELVIEW], [GL.TEXTURE], [GL.PROJECTION]),
    glEnableVertexAttribArray: each('glEnableVertexAttribArray', [0], [6], [15]),
    glDisableVertexAttribArray: each('glDisableVertexAttribArray', [6], [0], [15]),
    glActiveStencilFaceEXT: each('glActiveStencilFaceEXT', [GL.BACK], [GL.FRONT]),
    glCullFace: each('glCullFace', [GL.FRONT], [GL.BACK]),
    glFrontFace: each('glFrontFace', [GL.CW], [GL.CCW]),
    glDepthFunc: each('glDepthFunc', [GL.LEQUAL], [GL.GREATER]),
    glDepthMask: each('glDepthMask', [0], [1]),
    glColorMask: each('glColorMask', [1, 0, 1, 0], [1, 1, 1, 1]),
    glBlendFunc: each('glBlendFunc', [GL.ONE, GL.ZERO], [GL.SRC_ALPHA, GL.ONE]),
    glAlphaFunc: each('glAlphaFunc', [GL.GREATER, f(0.5)], [GL.LESS, f(0.25)]),
    glStencilOp: each('glStencilOp', [GL.KEEP, GL.KEEP, GL.REPLACE], [GL.ZERO, GL.KEEP, GL.KEEP]),
    glStencilFunc: each('glStencilFunc', [GL.EQUAL, 1, 0xff], [GL.ALWAYS, 0, 0x0f]),
    glStencilMask: each('glStencilMask', [0x0f], [0xff]),
    glClearStencil: each('glClearStencil', [1], [0]),
    glClearColor: each('glClearColor', floats(1, 0.5, 0.25, 1), floats(0, 0, 0, 1)),
    glClearDepth: each('glClearDepth', doubles(0.5), doubles(1)),
    glDepthRange: each('glDepthRange', doubles(0, 0.5), doubles(0, 1)),
    glPolygonMode: each('glPolygonMode', [GL.FRONT_AND_BACK, GL.LINE],
        [GL.FRONT_AND_BACK, GL.FILL]),
    glPolygonOffset: each('glPolygonOffset', floats(1, 2), floats(0, 0)),
    glPolygonOffsetClamp: each('glPolygonOffsetClamp', floats(1, 2, 0.5), floats(0, 0, 0)),
    glShadeModel: each('glShadeModel', [GL.FLAT], [GL.SMOOTH]),
    glScissor: each('glScissor', [0, 0, 4, 4], [1, 1, 6, 6]),
    glViewport: each('glViewport', [0, 0, 4, 4], [0, 0, SIDE, SIDE]),
    glDrawBuffer: each('glDrawBuffer', [GL.FRONT], [GL.BACK]),
    glReadBuffer: each('glReadBuffer', [GL.FRONT], [GL.BACK]),
    glLineWidth: each('glLineWidth', [f(2)], [f(1)]),
    glPointSize: each('glPointSize', [f(3)], [f(1)]),
    glClear: each('glClear', [GL.COLOR_BUFFER_BIT], [GL.DEPTH_BUFFER_BIT]),
    // Texture 1 alone has a level: a copy into another bound by mistake is an error.
    glTexSubImage2D: [0, 2].map(at=>[['glBindTexture', GL.TEXTURE_2D, 1],
        ['glTexSubImage2D', GL.TEXTURE_2D, 0, at, 0, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE, AT + at]]),
    glCopyTexSubImage2D: [0, 2].map(at=>[['glBindTexture', GL.TEXTURE_2D, 1],
        ['glCopyTexSubImage2D', GL.TEXTURE_2D, 0, at, 0, 0, 0, 4, 4]]),
    glVertexPointer: each('glVertexPointer', [2, GL.FLOAT, 16, 0], [3, GL.SHORT, 32, 8]),
    glTexCoordPointer: each('glTexCoordPointer', [2, GL.FLOAT, 16, 4], [4, GL.SHORT, 32, 12]),
    glColorPointer: each('glColorPointer', [4, GL.UNSIGNED_BYTE, 16, 4], [3, GL.FLOAT, 32, 0]),
    glNormalPointer: each('glNormalPointer', [GL.FLOAT, 16, 4], [GL.BYTE, 32, 8]),
    glVertexAttribPointer: each('glVertexAttribPointer', [6, 4, GL.UNSIGNED_BYTE, 1, 16, 4],
        [0, 2, GL.FLOAT, 0, 32, 8], [6, 2, GL.SHORT, 0, 32, 0]),
    ...Object.fromEntries(['glLockArraysEXT', 'glUnlockArraysEXT'].map(name=>[name, [
        [['glLockArraysEXT', 0, 3], ['glUnlockArraysEXT']],
        [['glLockArraysEXT', 1, 2], ['glLockArraysEXT', 0, 3], ['glUnlockArraysEXT']]]])),
    glDrawArrays: each('glDrawArrays', [GL.TRIANGLES, 0, 0], [GL.LINES, 0, 0]),
    glDrawElements: each('glDrawElements', [GL.TRIANGLES, 0, GL.UNSIGNED_SHORT, 0],
        [GL.LINES, 0, GL.UNSIGNED_INT, 0]),
    glDrawRangeElementsEXT: each('glDrawRangeElementsEXT', [GL.TRIANGLES, 0, 3, 0,
        GL.UNSIGNED_SHORT, 0], [GL.LINES, 0, 3, 0, GL.UNSIGNED_INT, 0]),
    glBufferData: [32, 64].map(size=>[['glBindBuffer', GL.ARRAY_BUFFER, size / 32],
        ['glBufferData', GL.ARRAY_BUFFER, size, AT, GL.STATIC_DRAW]]),
    glBufferSubData: [1, 2].map(name=>[['glBindBuffer', GL.ARRAY_BUFFER, name],
        ['glBufferSubData', GL.ARRAY_BUFFER, 0, 16, AT]]),
    glLoadIdentity: [[['glLoadIdentity']], [['glLoadMatrixf', AT]]],
    ...Object.fromEntries(['glPushDebugGroup', 'glPopDebugGroup'].map(name=>[name, [
        [['glPushDebugGroup', DEBUG.SOURCE_APPLICATION, 7, 4, AT], ['glPopDebugGroup']],
        [['glPushDebugGroup', DEBUG.SOURCE_THIRD_PARTY, 8, 3, AT + 8], ['glPopDebugGroup']]]])),
    glDebugMessageInsert: each('glDebugMessageInsert',
        [DEBUG.SOURCE_APPLICATION, DEBUG.TYPE_MARKER, 1, DEBUG.SEVERITY_HIGH, 4, AT],
        [DEBUG.SOURCE_THIRD_PARTY, DEBUG.TYPE_OTHER, 2, DEBUG.SEVERITY_LOW, 3, AT + 8]),
    glObjectLabel: each('glObjectLabel', [DEBUG.BUFFER, 1, 4, AT], [DEBUG.BUFFER, 2, 3, AT + 8]),
    ...Object.fromEntries(['glPushMatrix', 'glPopMatrix'].map(name=>[name, [
        [['glPushMatrix'], ['glPopMatrix'], ['glTranslatef', ...floats(1, 0, 0)]],
        [['glPushMatrix'], ['glLoadIdentity'], ['glPopMatrix']]]])),
    glLoadMatrixf: each('glLoadMatrixf', [AT], [AT + 16]),
    glMultMatrixf: [AT, AT + 16].map(at=>[['glLoadIdentity'], ['glMultMatrixf', at]]),
    glTranslatef: each('glTranslatef', floats(1, 2, 3), floats(-1, 0, 0)),
    glRotatef: each('glRotatef', floats(30, 0, 0, 1), floats(45, 1, 0, 0)),
    glScalef: each('glScalef', floats(2, 2, 2), floats(0.5, 0.5, 0.5)),
    glOrtho: each('glOrtho', doubles(0, 8, 0, 8, -1, 1), doubles(0, 4, 0, 4, -1, 1)),
    glFrustum: each('glFrustum', doubles(-1, 1, -1, 1, 1, 9), doubles(-2, 2, -2, 2, 1, 9)),
    ...Object.fromEntries(['Env', 'Local'].flatMap(kind=>[
        [`glProgram${kind}Parameter4fvARB`, each(`glProgram${kind}Parameter4fvARB`,
            [GL.VERTEX_PROGRAM_ARB, 1, AT], [GL.FRAGMENT_PROGRAM_ARB, 2, AT + 16])],
        [`glProgram${kind}Parameter4fARB`, each(`glProgram${kind}Parameter4fARB`,
            [GL.VERTEX_PROGRAM_ARB, 1, ...floats(1, 2, 3, 4)],
            [GL.FRAGMENT_PROGRAM_ARB, 2, ...floats(4, 3, 2, 1)])],
    ])),
    glLightfv: each('glLightfv', [GL.LIGHT0, GL.DIFFUSE, AT], [GL.LIGHT0, GL.POSITION, AT + 16]),
    glLightf: each('glLightf', [GL.LIGHT0, GL.SPOT_EXPONENT, f(2)],
        [GL.LIGHT0, GL.SPOT_EXPONENT, f(4)]),
    glFogfv: each('glFogfv', [GL.FOG_COLOR, AT], [GL.FOG_COLOR, AT + 16]),
    glFogf: each('glFogf', [GL.FOG_DENSITY, f(0.5)], [GL.FOG_DENSITY, f(0.25)]),
    glMaterialfv: each('glMaterialfv', [GL.FRONT, GL.DIFFUSE, AT],
        [GL.FRONT_AND_BACK, GL.AMBIENT_AND_DIFFUSE, AT + 16]),
    glPixelStorei: each('glPixelStorei', [GL.UNPACK_ALIGNMENT, 1], [GL.UNPACK_ALIGNMENT, 4]),
    glLightModelfv: each('glLightModelfv', [GL.LIGHT_MODEL_AMBIENT, AT],
        [GL.LIGHT_MODEL_AMBIENT, AT + 16]),
    glTexEnvf: each('glTexEnvf', [GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, f(GL.REPLACE)],
        [GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, f(GL.MODULATE)]),
    glTexEnvi: each('glTexEnvi', [GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, GL.DECAL],
        [GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, GL.ADD]),
    glTexEnvfv: each('glTexEnvfv', [GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, AT],
        [GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, AT + 16]),
    glTexGenf: each('glTexGenf', [GL.S, GL.TEXTURE_GEN_MODE, f(GL.OBJECT_LINEAR)],
        [GL.S, GL.TEXTURE_GEN_MODE, f(GL.EYE_LINEAR)]),
    glTexGeni: each('glTexGeni', [GL.T, GL.TEXTURE_GEN_MODE, GL.OBJECT_LINEAR],
        [GL.T, GL.TEXTURE_GEN_MODE, GL.SPHERE_MAP]),
    glTexGenfv: each('glTexGenfv', [GL.S, GL.OBJECT_PLANE, AT], [GL.S, GL.OBJECT_PLANE, AT + 16]),
    glTexParameterf: each('glTexParameterf', [GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, f(GL.REPEAT)],
        [GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, f(GL.CLAMP)]),
    glTexParameteri: each('glTexParameteri', [GL.TEXTURE_2D, GL.TEXTURE_WRAP_T, GL.REPEAT],
        [GL.TEXTURE_CUBE_MAP, GL.TEXTURE_WRAP_T, GL.CLAMP],
        [GL.TEXTURE_2D, GL.TEXTURE_WRAP_T, GL.CLAMP]),
    glPrioritizeTextures: each('glPrioritizeTextures', [1, NAMES, AT + 4], [2, NAMES, AT + 8]),
    ...Object.fromEntries(['glBegin', 'glEnd'].map(name=>[name,
        [[['glBegin', GL.TRIANGLES], ['glEnd']], [['glBegin', GL.LINES], ['glEnd']]]])),
    ...Object.fromEntries(['glVertex2f', 'glVertex3f'].map(name=>[name, [1, 2].map(value=>
        between(/** @type {Call} */ ([name, ...Array(Number(name[8])).fill(f(value))])))])),
    ...Object.fromEntries(['glVertex2fv', 'glVertex3fv'].map(name=>[name,
        [between([name, AT]), between([name, AT + 16])]])),
    glColor3f: each('glColor3f', floats(1, 0, 0), floats(0, 1, 0)),
    glColor4f: each('glColor4f', floats(1, 0, 0, 1), floats(0, 1, 0, 1)),
    glColor3ub: each('glColor3ub', [1, 2, 3], [4, 5, 6]),
    glColor4ub: each('glColor4ub', [1, 2, 3, 4], [4, 5, 6, 7]),
    ...Object.fromEntries(['glColor4ubv', 'glColor3fv', 'glColor4fv', 'glTexCoord2fv',
        'glNormal3fv'].map(name=>[name, each(name, [AT], [AT + 16])])),
    glTexCoord2f: each('glTexCoord2f', floats(1, 0), floats(0, 1)),
    glNormal3f: each('glNormal3f', floats(1, 0, 0), floats(0, 1, 0)),
    glBlendFuncSeparate: each('glBlendFuncSeparate', [GL.ONE, GL.ZERO, GL.ONE, GL.ONE],
        [GL.ONE, GL.ONE, GL.ONE, GL.ZERO]),
    glBlendEquation: each('glBlendEquation', [GL.FUNC_ADD], [GL.MIN]),
    glBlendEquationSeparate: each('glBlendEquationSeparate', [GL.FUNC_ADD, GL.MAX],
        [GL.MIN, GL.FUNC_ADD]),
    glStencilFuncSeparate: each('glStencilFuncSeparate', [GL.BACK, GL.EQUAL, 1, 0xff],
        [GL.FRONT, GL.ALWAYS, 0, 0x0f]),
    glStencilOpSeparate: each('glStencilOpSeparate', [GL.BACK, GL.KEEP, GL.KEEP, GL.REPLACE],
        [GL.FRONT, GL.ZERO, GL.KEEP, GL.KEEP]),
    glStencilMaskSeparate: each('glStencilMaskSeparate', [GL.BACK, 0x0f], [GL.FRONT, 0xff]),
    // None in use leaves the uniform calls after it nothing to set: it is put back.
    glUseProgram: [[['glUseProgram', PROGRAM]], [['glUseProgram', 0], ['glUseProgram', PROGRAM]]],
    glBlendColor: each('glBlendColor', floats(1, 0, 0, 1), floats(0, 1, 0, 1)),
    ...Object.fromEntries(['glBindFramebuffer', 'glBindFramebufferEXT'].map(name=>[name,
        [[[name, GL.FRAMEBUFFER, 0]], [[name, GL.FRAMEBUFFER, 7], [name, GL.FRAMEBUFFER, 0]]]])),
    ...Object.fromEntries([1, 2, 3, 4].flatMap(n=>['f', 'i'].flatMap(kind=>{
        const at = LOCATIONS[/** @type {keyof typeof LOCATIONS} */ (`${kind}${n}`)];
        const value = (/** @type {number} */ k)=>(kind === 'f' ? f(k) : k);
        return [[`glUniform${n}${kind}`, each(`glUniform${n}${kind}`,
            [at, ...Array(n).fill(value(1))], [at, ...Array(n).fill(value(2))])],
        [`glUniform${n}${kind}v`, each(`glUniform${n}${kind}v`, [at, 1, AT], [at, 1, AT + 16])]];
    }))),
    ...Object.fromEntries([['2', 'm2'], ['4', 'm4'], ['2x4', 'm24'], ['4x2', 'm42'],
        ['3', 'm3'], ['2x3', 'm23'], ['3x2', 'm32'], ['3x4', 'm34'], ['4x3', 'm43']].map(
        ([size, name])=>[`glUniformMatrix${size}fv`, each(`glUniformMatrix${size}fv`,
            ...[AT, AT + 16].map(at=>[LOCATIONS[/** @type {keyof typeof LOCATIONS} */ (name)], 1,
                0, at]))])),
    ...Object.fromEntries([2, 3, 4].flatMap(n=>[[`glMultiTexCoord${n}f`,
        each(`glMultiTexCoord${n}f`, ...[0, 1].map(unit=>[GL.TEXTURE0 + unit,
            ...Array(n).fill(f(unit + 1))]))],
    [`glMultiTexCoord${n}fv`, each(`glMultiTexCoord${n}fv`, [GL.TEXTURE0, AT],
        [GL.TEXTURE1, AT + 16])]])),
});
/** A call by another name of its own is made as the one there are ways of. @param {string} name */
const waysOf = name=>{
    const call = [name, OTHER_NAMES[name], ...Object.keys(OTHER_NAMES).filter(other=>
        OTHER_NAMES[other] === name)].find(one=>one in WAYS) ?? name.replace(/ARB$/, '');
    return WAYS[call]?.map(calls=>calls.map(([made, ...args])=>
        /** @type {Call} */ ([made === call ? name : made, ...args])));
};
const CALLED = Object.fromEntries(GL_CALLS.map(name=>[name, GL_COMMANDS.COMMANDS[name]]));
const ALL = Object.fromEntries(GL_CALLS.map(name=>[name, waysOf(name)]));

/** @param {string} host @param {(number | string)[]} args @returns {Step} */
const atHost = (host, ...args)=>({ on: 0, host, args });
const text = [...new TextEncoder().encode(`${UNIFORMS}\0`)];
/** The memory every pointer names, a program of uniforms in use and a level to copy into. */
const SETUP = /** @type {Step[]} */ ([
    { on: 0, write: AT, data: new Uint8Array(new Float32Array(VALUES).buffer) },
    { on: 0, write: NAMES, data: new Uint8Array(new Uint32Array([1, 2]).buffer) },
    { on: 0, write: TEXT, data: Uint8Array.from([...u32(TEXT + 4), ...text]) },
    { ...atHost('glCreateShader', GL.FRAGMENT_SHADER), keep: 'shader' },
    atHost('glShaderSource', 'shader', 1, TEXT, 0),
    atHost('glCompileShader', 'shader'),
    { ...atHost('glCreateProgram'), keep: 'program' },
    atHost('glAttachShader', 'program', 'shader'),
    atHost('glLinkProgram', 'program'),
    atHost('glUseProgram', 'program'),
    // Its name is no glGen*'s: only the extension's call makes it one.
    atHost('glBindFramebufferEXT', GL.FRAMEBUFFER, 7),
    atHost('glBindFramebufferEXT', GL.FRAMEBUFFER, 0),
    atHost('glBindTexture', GL.TEXTURE_2D, 1),
    atHost('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, SIDE, SIDE, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0),
    ...[1, 2].flatMap(name=>[atHost('glBindBuffer', GL.ARRAY_BUFFER, name),
        atHost('glBufferData', GL.ARRAY_BUFFER, 64, AT, GL.STATIC_DRAW)]),
    atHost('glGetError'),
]);

test('every call of the ring has ways it is made, and only those', ()=>{
    assert.deepEqual(Object.entries(ALL).filter(([, ways])=>!ways || ways.length < 2)
        .map(([name])=>name), []);
});

/** Tests the calls left out are divided between, for a run stopped by its time to say where. */
const PARTS = 8;
for (let part = 0; part < PARTS; part++)
{
    test(`the engine holds what a context that made every call does, each left out before each`
        + ` made (${part + 1} of ${PARTS})`, { timeout: 600000 }, async()=>{
        /** @type {string[]} */
        const wrong = [];
        let left = 0;
        let pairs = 0;
        let turned = 0;
        const turns = random(part);
        const known = Object.keys(ALL).filter(name=>GL_COMMANDS.COMMANDS[name].knownFrom);
        const mine = known.filter((name, k)=>k % PARTS === part);
        const every = [...leftBeforeMade(CALLED, ALL)];
        for (const name of mine)
        {
            const all = every.filter(pair=>pair.left === name);
            /** @type {Step[]} */
            const steps = [...SETUP];
            /** Where each pair begins. @type {[number, string][]} */
            const starts = [];
            for (const { made, rounds } of all)
            {
                starts.push([steps.length, made]);
                for (const round of rounds)
                {
                    steps.push(...round.map(([ring, ...args])=>({ on: 0, ring, args })),
                        // Played, then compared (`held`).
                        atHost('glFlush'), atHost('glGetError'));
                }
            }
            // One round in three is played in two, a turn of the engine's within it.
            const outcome = await play(steps, false, 'worker', at=>(turns.below(9) === 0
                && at > SETUP.length ? 1 : 0), { held: true });
            pairs += all.length;
            left += outcome.left;
            turned += outcome.turned;
            wrong.push(...outcome.wrong.slice(0, 3).map(line=>{
                const at = Number(/^step (\d+)/.exec(line)?.[1] ?? 0);
                return `${name} before ${starts.filter(([from])=>from <= at).at(-1)?.[1]}: ${line}`;
            }));
        }
        assert.deepEqual(wrong, []);
        assert.ok(left > pairs, `${left} calls in runs of no doubt, ${pairs} pairs`);
        assert.ok(turned > pairs, `${turned} runs played between turns, ${pairs} pairs`);
    });
}
