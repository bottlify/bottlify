/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What an error of each call the command ring carries hangs on: with the same arguments, over
 * the same few words of the context's block, a call raises what it raised before. Its routine
 * (`seam/routines/proof.js`) keeps what it sees and marks the block doubtful at what it has not
 * seen; a run played with no error proves all it kept, and an error empties the table
 * (`doubts.js`). So with no doubt there is no error, and glGetError needs no ring played.
 */

import { GL } from './constants.js';
import { GL_PROOFS } from '../seam/block.js';
import { PROGRAM_LIMITS } from './arb-program.js';
import { STORE_BYTES, proofBytes } from '../seam/routines/proof.js';
import { REPEATS_BYTES } from '../seam/routines/repeat.js';

/** @typedef {import('../seam/routines/proof.js').Proof} Proof */

/** The key a draw's error hangs on beside its arguments. */
const DRAWN = /** @type {const} */ (['PROGRAM', 'DRAW_FRAMEBUFFER', 'BUFFERS']);

/**
 * @param {Proof['key']} key @param {number} [places]
 * @param {Partial<Proof>} [more] @returns {Proof}
 */
const by = (key, places = 16, more = {})=>({ key, places: key?.length === 0 ? 1 : places, at: 0,
    ...more });
const FREE = by([]);
const VERTEX = by([], 1, { primitive: 'any' });
const UNKNOWN = by(null, 0);

/**
 * A call's other names, by which it is one call: one entry of the ring's table (`commands.js`),
 * one proof and one table of what it proved.
 */
export const OTHER_NAMES = /** @type {Readonly<Record<string, string>>} */ (Object.freeze({
    ...Object.fromEntries(['glActiveTexture', 'glClientActiveTexture', 'glBindBuffer',
        'glBufferData', 'glBufferSubData', 'glVertexAttribPointer', 'glEnableVertexAttribArray',
        'glDisableVertexAttribArray'].map(name=>[name, `${name}ARB`])),
    ...Object.fromEntries(['glBlendColor', 'glBlendEquation', 'glBlendFuncSeparate',
        'glCopyTexSubImage2D', 'glPolygonOffsetClamp'].map(name=>[`${name}EXT`, name])),
    glDrawRangeElements: 'glDrawRangeElementsEXT',
    glUseProgramObjectARB: 'glUseProgram',
    ...Object.fromEntries([1, 2, 3, 4].flatMap(n=>['f', 'i', 'fv', 'iv'].map(form=>
        [`glUniform${n}${form}ARB`, `glUniform${n}${form}`]))),
    ...Object.fromEntries([2, 3, 4].map(size=>[`glUniformMatrix${size}fvARB`,
        `glUniformMatrix${size}fv`])),
}));

/** @type {Record<string, Proof>} */
export const PROOFS = {
    glEnable: by([0], 32),
    glDisable: by([0], 32),
    glEnableClientState: by([0]),
    glDisableClientState: by([0]),
    // A level's textures, some hundreds a frame: at 1,024 places five hundred put each other out.
    glBindTexture: by([1, 0], 4096, { spread: 1 }),
    glActiveTextureARB: by([0]),
    glClientActiveTextureARB: by([0]),
    // Another target the block does not keep: always a doubt, so its bind is always played.
    glBindBufferARB: by([1, 0], 1024, { spread: 1,
        only: { arg: 0, values: [GL.ARRAY_BUFFER, GL.ELEMENT_ARRAY_BUFFER] } }),
    glBindProgramARB: by([0, 1], 256, { binds: true }),
    glMatrixMode: by([0]),
    glEnableVertexAttribArrayARB: by([0], 32),
    glDisableVertexAttribArrayARB: by([0], 32),
    glActiveStencilFaceEXT: by([0]),
    glCullFace: by([0]),
    glFrontFace: by([0]),
    glDepthFunc: by([0]),
    glDepthMask: FREE,
    glColorMask: FREE,
    glBlendFunc: by([0, 1], 32),
    glAlphaFunc: by([0]),
    glStencilOp: by([0, 1, 2], 32),
    glStencilFunc: by([0]),
    glStencilMask: FREE,
    glClearStencil: FREE,
    glClearColor: FREE,
    glClearDepth: FREE,
    glDepthRange: FREE,
    glPolygonMode: by([0, 1]),
    glPolygonOffset: FREE,
    glPolygonOffsetClamp: FREE,
    glShadeModel: by([0]),
    glScissor: by([], 1, { signs: [2, 3] }),
    glViewport: by([], 1, { signs: [2, 3] }),
    glDrawBuffer: by([0, 'DRAW_FRAMEBUFFER']),
    glReadBuffer: by([0, 'READ_FRAMEBUFFER']),
    glLineWidth: by([0]),
    glPointSize: by([0]),
    // Each image given makes its keys anew: of few places, the old ones crowd the new.
    glClear: by([0, 'DRAW_FRAMEBUFFER', 'BUFFERS'], 64),
    glVertexPointer: by([0, 1, 2], 32),
    glTexCoordPointer: by([0, 1, 2], 32),
    glColorPointer: by([0, 1, 2], 32),
    glNormalPointer: by([0, 1], 32),
    glVertexAttribPointerARB: by([0, 1, 2, 4], 64),
    glDrawArrays: by([0, ...DRAWN], 64, { signs: [1, 2] }),
    glDrawElements: by([0, 2, ...DRAWN], 64, { spread: 3, signs: [1] }),
    // Judged as the glDrawElements it is.
    glDrawElementsCopied: UNKNOWN,
    glDrawRangeElementsEXT: by([0, 4, ...DRAWN], 64, { signs: [3], ordered: [1, 2] }),
    // Of another target the block does not hold what is bound.
    glBufferDataARB: by([0, 3], 16, { signs: [1], store: 'given',
        only: { arg: 0, values: [GL.ARRAY_BUFFER, GL.ELEMENT_ARRAY_BUFFER] } }),
    glBufferSubDataARB: by([0], 16, { signs: [1, 2], store: 'part',
        only: { arg: 0, values: [GL.ARRAY_BUFFER, GL.ELEMENT_ARRAY_BUFFER] } }),
    // Fewer than none is the host's to refuse.
    glPrioritizeTextures: FREE,
    // A group too many or too few is an error of how many are open.
    glPushDebugGroup: UNKNOWN,
    glPopDebugGroup: UNKNOWN,
    glDebugMessageInsert: UNKNOWN,
    glObjectLabel: UNKNOWN,
    glLoadIdentity: FREE,
    glPushMatrix: by(null, 0, { stack: 1 }),
    glPopMatrix: by(null, 0, { stack: -1 }),
    glLockArraysEXT: by(null, 0, { lock: 1, signs: [0], positive: [1] }),
    glUnlockArraysEXT: by(null, 0, { lock: -1 }),
    glLoadMatrixf: FREE,
    glMultMatrixf: FREE,
    glTranslatef: FREE,
    glRotatef: FREE,
    glScalef: FREE,
    glOrtho: FREE,
    glFrustum: FREE,
    glProgramEnvParameter4fvARB: by([0, 1], 256),
    glProgramLocalParameter4fvARB: by([0, 1], 256),
    glProgramEnvParameter4fARB: by([0, 1], 256),
    glProgramLocalParameter4fARB: by([0, 1], 256),
    // A vector of one value is judged by it, which the key does not hold.
    glLightfv: by([0, 1], 64, { only: { arg: 1,
        values: [GL.AMBIENT, GL.DIFFUSE, GL.SPECULAR, GL.POSITION, GL.SPOT_DIRECTION] } }),
    glLightf: by([0, 1, 2], 64),
    glFogfv: by([0], 16, { only: { arg: 0, values: [GL.FOG_COLOR] } }),
    glFogf: by([0, 1], 32),
    glLightModelfv: by([0], 16, { only: { arg: 0, values: [GL.LIGHT_MODEL_AMBIENT] } }),
    // Between glBegin and glEnd too.
    glMaterialfv: by([0, 1], 16, { primitive: 'any', only: { arg: 1, values: [GL.AMBIENT,
        GL.DIFFUSE, GL.SPECULAR, GL.EMISSION, GL.AMBIENT_AND_DIFFUSE] } }),
    glPixelStorei: by([0, 1], 32),
    glTexEnvf: by([0, 1, 2], 64),
    glTexEnvi: by([0, 1, 2], 64),
    glTexEnvfv: by([0, 1], 16, { only: { arg: 1, values: [GL.TEXTURE_ENV_COLOR] } }),
    glTexGenf: by([0, 1, 2], 32),
    glTexGeni: by([0, 1, 2], 32),
    glTexGenfv: by([0, 1], 32, { only: { arg: 1, values: [GL.OBJECT_PLANE, GL.EYE_PLANE] } }),
    glTexParameterf: by([0, 1, 2], 64),
    glTexParameteri: by([0, 1, 2], 64),
    glBegin: by([0, ...DRAWN], 32),
    glEnd: by(['DRAW_FRAMEBUFFER', 'BUFFERS'], 16, { primitive: 'inside' }),
    glBlendFuncSeparate: by([0, 1, 2, 3], 32),
    glBlendEquation: by([0]),
    glBlendEquationSeparate: by([0, 1]),
    glStencilFuncSeparate: by([0, 1], 32),
    glStencilOpSeparate: by([0, 1, 2, 3], 32),
    glStencilMaskSeparate: by([0]),
    glUseProgram: by([0], 256),
    glBlendColor: FREE,
    glBindFramebuffer: by([0, 1], 64),
    glBindFramebufferEXT: by([0, 1], 64),
    glTexSubImage2D: by([0, 1, 2, 3, 4, 5, 6, 7, 'TEXTURE_2D', 'BUFFERS'], 256,
        { only: { arg: 0, values: [GL.TEXTURE_2D] } }),
    // The level's size is changed by the host's calls alone.
    glCopyTexSubImage2D: by([1, 2, 3, 6, 7, 'TEXTURE_2D', 'READ_FRAMEBUFFER', 'BUFFERS'], 32,
        { only: { arg: 0, values: [GL.TEXTURE_2D] } }),
};
/** The calls of a family, each like the others of it. */
function addFamilies(){
    for (const name of ['glVertex2f', 'glVertex3f', 'glVertex2fv', 'glVertex3fv', 'glColor3f',
        'glColor4f', 'glColor3ub', 'glColor4ub', 'glColor4ubv', 'glColor3fv', 'glColor4fv',
        'glTexCoord2f', 'glTexCoord2fv', 'glNormal3f', 'glNormal3fv'])
    {
        PROOFS[name] = VERTEX;
    }
    for (const count of [2, 3, 4])
    {
        for (const form of ['f', 'fv', 'fARB', 'fvARB'])
        {
            PROOFS[`glMultiTexCoord${count}${form}`] = by([0], 16, { primitive: 'any' });
        }
    }
    for (const n of [1, 2, 3, 4])
    {
        for (const kind of ['f', 'i'])
        {
            // A sampler's value is its unit, and judged.
            const sampler = n === 1 && kind === 'i';
            PROOFS[`glUniform${n}${kind}`] = by(sampler ? [0, 1, 'PROGRAM'] : [0, 'PROGRAM'], 64);
            PROOFS[`glUniform${n}${kind}v`] = sampler ? UNKNOWN : by([0, 1, 'PROGRAM'], 64);
        }
    }
    for (const size of ['2', '3', '4', '2x3', '2x4', '3x2', '3x4', '4x2', '4x3'])
    {
        PROOFS[`glUniformMatrix${size}fv`] = by([0, 1, 'PROGRAM'], 64);
    }
    for (const [name, call] of Object.entries(OTHER_NAMES))
    {
        PROOFS[name] = PROOFS[call];
    }
}
addFamilies();

/** Gives each its places. @returns {number} the bytes they all take */
function placeProofs(){
    // The stores' table lies first (`storeCode`), then the parameters' (`REPEATS`).
    let bytes = STORE_BYTES + REPEATS_BYTES;
    for (const proof of new Set(Object.values(PROOFS)))
    {
        if (proof.key)
        {
            proof.at = bytes;
            bytes += proofBytes(proof.key.length, proof.places);
        }
    }
    return bytes;
}

/** The calls that write a program's parameter, one table for all (`routines/repeat.js`). */
const REPEATS_AT = GL_PROOFS + STORE_BYTES;
/** One limit for both kinds of program: past the lower a parameter is only never kept.
 * @param {'envParameters' | 'localParameters'} of */
const limitOf = of=>Math.min(PROGRAM_LIMITS.vertex[of], PROGRAM_LIMITS.fragment[of]);
const ENVIRONMENT = { values: 2, limit: limitOf('envParameters'), at: REPEATS_AT };
const LOCAL = { values: 2, limit: limitOf('localParameters'), at: REPEATS_AT, own: true };
/** @type {Record<string, import('../seam/routines/repeat.js').Repeat>} */
export const REPEATS = {
    glProgramEnvParameter4fvARB: { ...ENVIRONMENT, pointer: true },
    glProgramEnvParameter4fARB: ENVIRONMENT,
    glProgramLocalParameter4fvARB: { ...LOCAL, pointer: true },
    glProgramLocalParameter4fARB: LOCAL,
};

/** The bytes of a context's proved arguments, whole pages. */
export const PROOF_BYTES = (placeProofs() + 4095) & ~4095;

/**
 * The host's calls that change nothing an error of the ring's calls hangs on: the ring's own,
 * when a routine leaves them, and these. Any other empties the table.
 */
export const HARMLESS = new Set([...Object.keys(PROOFS),
    'glGetError', 'glFlush', 'glFinish', 'glCompressedTexSubImage2DARB',
    'glCompressedTexSubImage2D', 'glReadPixels', 'glMultiDrawArraysEXT', 'glMultiDrawElementsEXT',
    'glMultiDrawArrays', 'glMultiDrawElements', 'glArrayElement', 'glTexParameterfv',
    'glTexParameteriv', 'glMaterialf', 'glHint', 'glGenTextures', 'glGenBuffers',
    'glGenBuffersARB', 'glGenProgramsARB', 'glGenQueries', 'glGenQueriesARB', 'glGenFramebuffers',
    'glGenFramebuffersEXT', 'glGenRenderbuffers', 'glGenRenderbuffersEXT', 'glGenLists',
    'wglGetCurrentContext', 'wglGetCurrentDC', 'wglGetProcAddress', 'wglSwapBuffers',
    'SwapBuffers']);

/**
 * The host's calls that give a texture's level an image: whether a framebuffer is complete may
 * change, and a level's size, which only keys with `BUFFERS` among them hang on.
 */
export const IMAGES = /^gl(Compressed|Copy)?TexImage[123]D(ARB)?$/;

/** A call that asks the context something, and whether its first argument says what. */
export const ASKS = /^gl(Get(?!Error)|Is|Are|Check)|^glGetError$/;
export const ASKS_BY_ENUM =
    /^glGet(Booleanv|Doublev|Floatv|Integerv|Integer64v|String)$|^glIsEnabled$/;
