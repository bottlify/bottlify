/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The GL context: the state a program observes, and the draw that reads it.
 *
 * Four conventions run through this file and the files that extend it
 * (`context-*.js`, one per area of the API, each installing its entry points
 * on the same object through the same kernel):
 *
 * - **A call that fails sets an error and does nothing else.** No half-applied
 *   state, no output written. Programs poll `glGetError` in a loop and expect
 *   the state they read afterwards to be the state before the failed call.
 * - **Only one error is remembered.** The second error while one is pending is
 *   dropped, not queued; reading the flag clears it. So a program that polls
 *   after every call sees every error, and one that polls once a frame sees
 *   the first.
 * - **Everything that can be compiled into a display list goes through
 *   `enter`.** That one function decides three things at once: whether the
 *   call is legal between glBegin and glEnd, whether it is being recorded
 *   rather than run, and whether a recording call also runs. Scattering that
 *   decision across the entry points is how the two halves drift apart.
 * - **Objects live in the share group, state lives here.** Which texture is
 *   bound is this context's business; the texture itself is not.
 *
 * What a program passes as a pointer is read through the memory the context
 * was given, at the moment of the call -- never earlier, because a program
 * fills its arrays after setting the pointers, and never later, because a
 * display list keeps what the pointer held when it was compiled.
 */

import { GuestSpan, putBytes } from '../internal/guest-span.js';
import { GL } from './constants.js';
import { EXTENSION_FUNCTIONS } from './extensions.js';
import {
    frustum, identity, multiply, ortho, placeMatrices, pop, push, rotation, scaling, settle,
    translation,
} from './matrix.js';
import { createImmediate } from './immediate.js';
import { GL_BLOCK, GL_BOUND, GL_UNITS, GL_UNIT_WORDS } from '../seam/block.js';
import { createShareGroup } from './objects.js';
import { giveBackGroup, giveBackList } from './deleted-objects.js';
import { TEXTURE_UNITS, createDefaultState, readState, settleDrawableState, stateList }
    from './state.js';
import { Mark } from '../internal/mark.js';
import { StateValues } from './state-values.js';
import {
    DEFAULT_VERSION, shadingLanguageVersion, versionState, versionString,
} from './version.js';
import { INDEXED_CALLS_NOT_COMPILED, installIndexedCalls } from './context-indexed.js';
import { SYNC_CALLS_NOT_COMPILED, installSyncCalls } from './context-sync.js';
import { ES2_CALLS_NOT_COMPILED, installEs2Calls } from './context-es2.js';
import { SPIRV_CALLS_NOT_COMPILED, installSpirvCalls } from './context-spirv.js';
import { installViewportCalls } from './context-viewports.js';
import { LATER_CALLS_NOT_COMPILED, installLaterCalls } from './context-later.js';
import { COMPUTE_CALLS_NOT_COMPILED, installComputeCalls } from './context-compute.js';
import { INTERFACE_CALLS_NOT_COMPILED, installInterfaceCalls } from './context-interface.js';
import { DEBUG_CALLS_NOT_COMPILED, installDebugCalls } from './context-debug.js';
import { GL_CORE_REMOVED } from './registry.js';
import { SAMPLER_CALLS_NOT_COMPILED, installSamplerCalls } from './context-samplers.js';
import { QUERY_CALLS_NOT_COMPILED, installQueryCalls } from './context-queries.js';
import {
    FEEDBACK_CALLS_NOT_COMPILED, installTransformFeedbackCalls,
} from './context-transform-feedback.js';
import { DSA_CALLS_NOT_COMPILED, installDirectStateCalls } from './context-dsa.js';
import { createFramebuffer, fillBox, fillDepth, toByte } from './raster.js';
import { CLIENT_BITS, SERVER_BITS, queriesSavedBy } from './attributes.js';
import { compare } from './pipeline.js';
import { TEXTURE_CALLS_NOT_COMPILED, installTextureCalls } from './context-textures.js';
import { installLightingCalls } from './context-lighting.js';
import { installArrayCalls } from './context-arrays.js';
import { installTessellationCalls } from './context-tessellation.js';
import { installPixelCalls } from './context-pixels.js';
import { installProgramCalls } from './context-programs.js';
import {
    ATTRIB_BINDING_CALLS_NOT_COMPILED, installAttribBindingCalls,
} from './context-attrib-binding.js';
import { SHADER_CALLS_NOT_COMPILED, installShaderCalls } from './context-glsl.js';
import { FRAMEBUFFER_CALLS_NOT_COMPILED, installFramebufferCalls } from './context-framebuffers.js';
import { BLEND_FACTORS, installCoreCalls } from './context-core.js';
import { VERTEX_ARRAY_CALLS_NOT_COMPILED, installVertexArrayCalls } from './context-vao.js';
import {
    UNIFORM_BUFFER_CALLS_NOT_COMPILED, installUniformBufferCalls,
} from './context-uniform-buffers.js';
import { createSceneBuilder } from './context-scene.js';
import {
    LEGACY_CALLS_IN_BEGIN, LEGACY_CALLS_NOT_COMPILED, installLegacyCalls,
} from './context-legacy.js';
import { VIDEO_ADAPTER_NAME } from '../../win32/devices.js';
import { playMarked } from './commands.js';
import { keptLooks } from './kept-ranges.js';

/** The words of `GL_BOUND` by their places among them, the first at 0. */
const BOUND = /** @type {typeof GL_BOUND} */ (Object.freeze(Object.fromEntries(
    Object.entries(GL_BOUND).map(([name, at])=>[name, (at - GL_BOUND.ACTIVE_UNIT) / 4]))));

/**
 * What this implementation answers glGetString with, but for the versions,
 * which are the context's (`version.js`): what its core entry points
 * implement, every one of them through wglGetProcAddress past 1.1; everything
 * past it is reported as an extension.
 */
const STRINGS = Object.freeze({
    [GL.VENDOR]: 'Bottlify Project',
    [GL.RENDERER]: VIDEO_ADAPTER_NAME,
});

/**
 * The calls that stay legal between glBegin and glEnd. Everything else is
 * GL_INVALID_OPERATION there -- and programs do violate this, which is exactly
 * why the rule has to be enforced rather than assumed.
 */
const ALLOWED_IN_BEGIN = new Set([
    'glVertex2f', 'glVertex3f', 'glVertex4f', 'glColor3f', 'glColor4f', 'glColor3ub',
    'glColor4ub', 'glNormal3f', 'glTexCoord2f', 'glTexCoord3f', 'glTexCoord4f', 'glEdgeFlag',
    'glIndexi', 'glMultiTexCoord4fARB', 'glSecondaryColor3fEXT', 'glFogCoordfEXT',
    'glVertexAttrib4fARB', 'vertexAttribI', 'glMaterialfv', 'glMaterialf', 'glCallList',
    'glCallLists', 'glEnd', ...LEGACY_CALLS_IN_BEGIN,
]);

/** The bits glClear takes. Anything else in the mask is GL_INVALID_VALUE. */
const CLEAR_BITS = GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT | GL.STENCIL_BUFFER_BIT
    | GL.ACCUM_BUFFER_BIT;

/**
 * The calls a display list never records. They are executed as they are
 * reached even while a list is open, because their answer is needed now and
 * would be meaningless later.
 */
const NOT_COMPILABLE = new Set([
    'glGetError', 'glGetBooleanv', 'glGetIntegerv', 'glGetFloatv', 'glGetString', 'glGetStringi',
    'glGetPointerv', 'glGetTexParameteriv', 'glGetTexParameterfv', 'glGetTexLevelParameteriv',
    'glGetTexEnviv', 'glGetTexEnvfv', 'glGetTexGenfv', 'glGetTexImage', 'glGetLightfv',
    'glGetMaterialfv', 'glGetClipPlane', 'glIsEnabled', 'glIsTexture', 'glIsList',
    'glGenTextures', 'glGenLists', 'glDeleteTextures', 'glDeleteLists', 'glNewList',
    'glEndList', 'glPixelStorei', 'glFlush', 'glFinish', 'glReadPixels', 'glReadnPixels',
    'glRenderMode',
    'glAreTexturesResident', 'glVertexPointer', 'glNormalPointer', 'glColorPointer',
    'glTexCoordPointer', 'glIndexPointer', 'glEdgeFlagPointer', 'glSecondaryColorPointerEXT',
    'glFogCoordPointerEXT', 'glInterleavedArrays', 'glEnableClientState',
    'glDisableClientState', 'glClientActiveTextureARB', 'glPushClientAttrib',
    'glPopClientAttrib', 'glGenBuffersARB', 'glBindBufferARB', 'glDeleteBuffersARB',
    'glIsBufferARB', 'glBufferDataARB', 'glBufferStorage', 'glBufferSubDataARB',
    'glGetBufferSubDataARB',
    'glMapBufferARB', 'glUnmapBufferARB', 'glGetBufferParameterivARB',
    'glGetBufferPointervARB', 'glLockArraysEXT', 'glUnlockArraysEXT', 'clearBufferData',
    'glGetCompressedTexImageARB',
    'glGenProgramsARB', 'glDeleteProgramsARB', 'glIsProgramARB', 'glBindProgramARB',
    'glProgramStringARB', 'glGetProgramivARB', 'glGetProgramStringARB',
    'glGetProgramEnvParameterfvARB', 'glGetProgramLocalParameterfvARB',
    'glVertexAttribPointerARB', 'glEnableVertexAttribArrayARB',
    'glDisableVertexAttribArrayARB', 'glGetVertexAttribfvARB', 'glGetVertexAttribPointervARB',
    'glVertexAttribIPointer', 'glVertexAttribLPointer', 'getVertexAttribI',
    // Draws whose commands a buffer object holds (4.6 compatibility 21.4).
    'glDrawArraysIndirect', 'glDrawElementsIndirect', 'glMultiDrawArraysIndirect',
    'glMultiDrawElementsIndirect', 'glMultiDrawArraysIndirectCount',
    'glMultiDrawElementsIndirectCount',
    ...SHADER_CALLS_NOT_COMPILED, ...FRAMEBUFFER_CALLS_NOT_COMPILED,
    ...VERTEX_ARRAY_CALLS_NOT_COMPILED, ...ATTRIB_BINDING_CALLS_NOT_COMPILED,
    ...UNIFORM_BUFFER_CALLS_NOT_COMPILED,
    ...INDEXED_CALLS_NOT_COMPILED, ...SYNC_CALLS_NOT_COMPILED, ...SAMPLER_CALLS_NOT_COMPILED,
    ...ES2_CALLS_NOT_COMPILED, ...SPIRV_CALLS_NOT_COMPILED, ...LATER_CALLS_NOT_COMPILED,
    ...DEBUG_CALLS_NOT_COMPILED,
    ...QUERY_CALLS_NOT_COMPILED, ...FEEDBACK_CALLS_NOT_COMPILED, ...TEXTURE_CALLS_NOT_COMPILED,
    ...DSA_CALLS_NOT_COMPILED, ...COMPUTE_CALLS_NOT_COMPILED, ...INTERFACE_CALLS_NOT_COMPILED,
    ...LEGACY_CALLS_NOT_COMPILED,
]);

/**
 * The calls a core profile does not have (3.2 and later, and a
 * forward-compatible context's deprecated ones): the registry's list, under
 * the names the context calls them by, their ARB and EXT spellings too.
 *
 * @type {ReadonlySet<string>}
 */
const CORE_REMOVED = new Set(GL_CORE_REMOVED.split(' ')
    .flatMap(name=>[name, `${name}ARB`, `${name}EXT`]));

/** @type {Set<number>} */
const PRIMITIVE_MODES = new Set([
    GL.POINTS, GL.LINES, GL.LINE_LOOP, GL.LINE_STRIP, GL.TRIANGLES, GL.TRIANGLE_STRIP,
    GL.TRIANGLE_FAN, GL.QUADS, GL.QUAD_STRIP, GL.POLYGON,
]);

/** The matrix mode enumerants, and the stack each one names. */
const MATRIX_STACK_OF = Object.freeze({
    [GL.MODELVIEW]: 'modelview',
    [GL.PROJECTION]: 'projection',
    [GL.TEXTURE]: 'texture',
});

const MATRIX_QUERIES = Object.freeze({
    [GL.MODELVIEW_MATRIX]: 'modelview',
    [GL.PROJECTION_MATRIX]: 'projection',
    [GL.TEXTURE_MATRIX]: 'texture',
});
const STACK_DEPTH_QUERIES = Object.freeze({
    [GL.MODELVIEW_STACK_DEPTH]: 'modelview',
    [GL.PROJECTION_STACK_DEPTH]: 'projection',
    [GL.TEXTURE_STACK_DEPTH]: 'texture',
});

/** @type {Set<number>} */
const COMPARE_FUNCTIONS = new Set([
    GL.NEVER, GL.LESS, GL.EQUAL, GL.LEQUAL, GL.GREATER, GL.NOTEQUAL, GL.GEQUAL, GL.ALWAYS,
]);

/** @type {Set<number>} */
const LOGIC_OPS = new Set([
    GL.CLEAR, GL.AND, GL.AND_REVERSE, GL.COPY, GL.AND_INVERTED, GL.NOOP, GL.XOR, GL.OR, GL.NOR,
    GL.EQUIV, GL.INVERT, GL.OR_REVERSE, GL.COPY_INVERTED, GL.OR_INVERTED, GL.NAND, GL.SET,
]);

/** @type {Set<number>} */
const STENCIL_OPS = new Set([
    GL.KEEP, GL.ZERO, GL.REPLACE, GL.INCR, GL.DECR, GL.INVERT, GL.INCR_WRAP, GL.DECR_WRAP,
]);

/**
 * GL_EXT_stencil_two_side: the extension defines no `BACK_*` tokens of its
 * own, so an unsuffixed query answers whichever face `glActiveStencilFaceEXT`
 * has selected, and this layer's own `GL_STENCIL_BACK_*` storage is where
 * that answer lives when the selection is `GL_BACK`.
 *
 * @type {Map<number, number>}
 */
const STENCIL_FACE_QUERIES = new Map([
    [GL.STENCIL_FUNC, GL.STENCIL_BACK_FUNC],
    [GL.STENCIL_REF, GL.STENCIL_BACK_REF],
    [GL.STENCIL_VALUE_MASK, GL.STENCIL_BACK_VALUE_MASK],
    [GL.STENCIL_FAIL, GL.STENCIL_BACK_FAIL],
    [GL.STENCIL_PASS_DEPTH_FAIL, GL.STENCIL_BACK_PASS_DEPTH_FAIL],
    [GL.STENCIL_PASS_DEPTH_PASS, GL.STENCIL_BACK_PASS_DEPTH_PASS],
    [GL.STENCIL_WRITEMASK, GL.STENCIL_BACK_WRITEMASK],
]);

/** @type {Set<number>} */
const HINTS = new Set([
    GL.PERSPECTIVE_CORRECTION_HINT, GL.POINT_SMOOTH_HINT, GL.LINE_SMOOTH_HINT,
    GL.POLYGON_SMOOTH_HINT, GL.FOG_HINT, GL.GENERATE_MIPMAP_HINT, GL.TEXTURE_COMPRESSION_HINT,
    GL.FRAGMENT_SHADER_DERIVATIVE_HINT,
]);

/** @type {Set<number>} */
const HINT_MODES = new Set([GL.DONT_CARE, GL.FASTEST, GL.NICEST]);

/** @type {Set<number>} */
const FACES = new Set([GL.FRONT, GL.BACK, GL.FRONT_AND_BACK]);

/** @type {Set<number>} */
const POLYGON_MODES = new Set([GL.POINT, GL.LINE, GL.FILL]);

/** @type {Set<number>} */
const RENDER_MODES = new Set([GL.RENDER, GL.SELECT, GL.FEEDBACK]);

/** @type {Set<number>} */
const BUFFERS = new Set([
    GL.NONE, GL.FRONT_LEFT, GL.FRONT_RIGHT, GL.BACK_LEFT, GL.BACK_RIGHT, GL.FRONT, GL.BACK,
    GL.LEFT, GL.RIGHT, GL.FRONT_AND_BACK, GL.AUX0,
]);

/** @type {Set<number>} */
const PIXEL_STORE_PARAMETERS = new Set([
    GL.UNPACK_ALIGNMENT, GL.UNPACK_ROW_LENGTH, GL.UNPACK_SKIP_ROWS, GL.UNPACK_SKIP_PIXELS,
    GL.UNPACK_SWAP_BYTES, GL.UNPACK_LSB_FIRST, GL.PACK_ALIGNMENT, GL.PACK_ROW_LENGTH,
    GL.PACK_SKIP_ROWS, GL.PACK_SKIP_PIXELS, GL.PACK_SWAP_BYTES, GL.PACK_LSB_FIRST,
    // The image height and skipped images of 3D transfers (OpenGL 1.2).
    0x806b, 0x806c, 0x806d, 0x806e,
]);

/** What else than a row's alignment and length says where a program's pixels lie. */
const UNPACK_OTHERS = [GL.UNPACK_SWAP_BYTES, GL.UNPACK_LSB_FIRST, GL.UNPACK_SKIP_ROWS,
    GL.UNPACK_SKIP_PIXELS, GL.PIXEL_UNPACK_BUFFER_BINDING];

/** How many pushes the attribute stacks take. */
const ATTRIB_STACK_LIMIT = 16;

/** The last of `PASSED.bound`: every kind is written into. */
const ALL_WRITTEN = 3;
/** What `submittedPrimitives` answers for a context that keeps none. */
const NOTHING_KEPT = Object.freeze(/** @type {{ mode: number, vertices: any[] }[]} */ ([]));
const EMPTY_BYTES = new Uint8Array(0);

/**
 * @typedef {Object} Drawable
 * @property {number} width
 * @property {number} height
 * @property {boolean} doubleBuffered
 * @property {number} [depthBits]
 * @property {string} [key]  the window it is: every context made current on it shares
 *           its buffers on a device
 * @property {{ width: number, height: number, key?: string } | null} [read]  the drawable
 *           the default framebuffer is read from, where it is another
 *           (WGL_ARB_make_current_read)
 */

/** @typedef {import('./kernel.js').ContextMemory} ContextMemory */

/**
 * @typedef {Object} GlContextOptions
 * @property {ReturnType<typeof createShareGroup>} [shareGroup]
 * @property {(group: ReturnType<typeof createShareGroup>) => void} [groupGone]  told of a share
 *     group whose last context left it
 * @property {readonly string[]} [extensions]  what glGetString(GL_EXTENSIONS) reports
 * @property {import('./version.js').ContextVersion} [version]  the version, profile and
 *           flags the context was made for; `DEFAULT_VERSION` unless asked
 * @property {ContextMemory} [memory]
 * @property {(detail: string, severity?: 'loss') => void} [divergence]
 *           Told, once per distinct message, when a call was accepted but
 *           its effect is not what the real API would have had.
 * @property {ReturnType<typeof import('./gpu.js').createGpuRenderer>} [gpu]
 *           A renderer that draws on a device. With one, the processor
 *           pipeline is not run and the framebuffer here holds nothing;
 *           without one, every draw lands in `framebuffer`.
 * @property {boolean} [raster]
 *           `false` leaves a primitive drawn on the processor unrasterised:
 *           every call still does its state work and a draw still reads its
 *           scene, but nothing reaches `framebuffer`. A diagnostic for a run
 *           without a device that measures something other than the
 *           rasteriser; a context with a `gpu` never rasterises either way.
 * @property {boolean} [keepTexels]
 *           `false` keeps no texels and no compressed blocks of a texture's
 *           levels, only their shapes: a context whose twin elsewhere draws
 *           has the data sent there with each call and never reads it again.
 *           Such a context reads a level back (glGetTexImage) as black.
 * @property {boolean} [twinCounts]
 *           What a query counts is told by a twin elsewhere (`countTold`).
 * @property {() => void} [occlusionCounted]
 *           Told whenever a query's count is known, for a twin elsewhere (`countsKnown`).
 * @property {import('./processor-levels.js').ProcessorLevels} [levels]
 *           Where the processor path hands the levels no draw samples to the texel
 *           store (`processor-levels.js`), shared by the root's contexts; absent,
 *           nothing moves.
 * @property {typeof import('./mark-run.fixture.js').markRun} [markRun]  a test's (`commands`)
 * @property {import('./kept-ranges.js').NamedDraws} [named]  draws counted by mark
 * @property {import('./kept-ranges.js').Keep} [keep]
 *           The client ranges the side that draws keeps by their range, where its
 *           twin elsewhere draws (`kept-ranges.js`).
 * @property {import('./matrix.js').MatrixRun} [run]
 *           The run's memory, where the context's matrices are placed once one is
 *           needed (else it throws) and given back when it is deleted.
 * @property {(name: string, length: number, whole?: boolean) => import('../../cache/scratch.js').Held} [holds]
 *           Memory held in the run's cache for as long as what keeps it lives: the
 *           RGBA a level's data or blocks make for the processor's rasteriser, which
 *           it samples in place every draw. Required once a level is made (else it throws).
 * @property {boolean} [keepPrimitives]
 *           Every primitive drawn is kept, with its vertices, for
 *           `submittedPrimitives` to answer -- what a test reads back to see
 *           what was assembled. Off unless asked for: nothing else reads it,
 *           and kept, it grows by every draw's vertices for as long as the
 *           program runs, where otherwise they are garbage once drawn.
 */

/** @typedef {import('./kernel.js').ContextKernel} ContextKernel */

/** How many of a context's errors are traced to the call that raised them. */
const CAUSES = 64;
/** The GL call of a stack, its methods' names being the calls'. @param {string} stack */
const callIn = stack=>/\bgl[A-Z]\w*/.exec(stack)?.[0] ?? 'a call';

/**
 * @param {GlContextOptions} [options]
 */
export function createGlContext(options = {}){
    let shareGroup = options.shareGroup ?? createShareGroup();
    shareGroup.contexts++;
    const extensions = [...(options.extensions ?? [])];
    const memory = options.memory ?? null;
    const gpu = options.gpu ?? null;
    const drawsElsewhere = /** @type {any} */ (gpu)?.drawsElsewhere === true;
    const raster = options.raster !== false;

    let attached = false;
    const version = options.version ?? DEFAULT_VERSION;
    // A core profile, or a forward-compatible context of 3.0 or 3.1, which
    // has none of what 3.0 deprecated either.
    const core = (version.profile & GL.CONTEXT_CORE_PROFILE_BIT) !== 0
        || (version.flags & GL.CONTEXT_FLAG_FORWARD_COMPATIBLE_BIT) !== 0;
    // GL_ARB_compatibility is what a 3.1 or later context keeps of the
    // deprecated features (3.1 section 1.3.1): a core profile has none of
    // them, and an earlier version has them without the name.
    if (core || version.major < 3 || (version.major === 3 && version.minor < 1))
    {
        const at = extensions.indexOf('GL_ARB_compatibility');
        if (at >= 0)
        {
            extensions.splice(at, 1);
        }
    }
    // Its records are held by those who ask of them at each draw: none is ever another.
    const state = createDefaultState({ width: 0, height: 0, doubleBuffered: false });
    for (const { query, ...entry } of versionState(version, extensions.length))
    {
        state.set(query, entry);
    }
    let framebuffer = createFramebuffer(0, 0);

    /** @type {number} */
    let error = GL.NO_ERROR;
    let destroyed = false;

    /**
     * The matrices, placed in the run's memory when first needed: a context
     * that never draws nor sets one (the one `CORE_FUNCTIONS` is read from)
     * takes no place.
     *
     * @type {import('./matrix.js').Matrices | null}
     */
    let placed = null;
    /** @returns {import('./matrix.js').Matrices} */
    const matricesOf = ()=>{
        if (placed)
        {
            return placed;
        }
        if (destroyed)
        {
            throw new TypeError('a deleted GL context\'s matrices were asked for');
        }
        if (!options.run)
        {
            throw new TypeError('a GL context is handed the run, whose memory its matrices lie in');
        }
        placed = placeMatrices(options.run, TEXTURE_UNITS);
        return placed;
    };
    /**
     * A mode's stack by its name; the texture stack the active unit's.
     *
     * @param {'modelview' | 'projection' | 'texture'} name
     */
    const stackNamed = name=>{
        const matrices = matricesOf();
        return name === 'texture' ? matrices.texture[kernel.side.activeUnit()] : matrices[name];
    };
    /** @type {number} */
    let matrixMode = GL.MODELVIEW;

    /** @type {import('./objects.js').DisplayList | null} */
    let compiling = null;
    /** @type {number} */
    let compileMode = GL.COMPILE;
    let listNesting = 0;

    /** @type {{ mode: number, vertices: any[] } | null} */
    let primitive = null;
    /** @type {{ mode: number, vertices: any[] }[] | null} */
    const kept = options.keepPrimitives ? [] : null;
    /**
     * A renderer takes the vertices of glBegin packed as they come, or only their count
     * where another side draws them; the processor's path, and a run that keeps its
     * primitives, take them as objects.
     */
    const packs = gpu?.drawImmediate !== undefined && kept === null;
    /** @type {ReturnType<typeof createImmediate> | null} */
    let immediate = null;
    let immediateCount = 0;
    /** The one record of a primitive whose vertices are not kept as objects. */
    const packedPrimitive = { mode: 0, vertices: [] };

    /** @type {any[]} */
    const attribStack = [];
    /** @type {any[]} */
    const clientAttribStack = [];

    /** @type {Set<string>} */
    const diverged = new Set();

    /** What raised the error kept, for a report: the first `CAUSES` of a context alone are looked
     * for, as a program may raise one at every draw. */
    let cause = '';
    let causes = 0;
    /** @param {number} code @param {string} [detail]  what of its arguments was refused */
    const setError = (code, detail = '')=>{
        if (error !== GL.NO_ERROR)
        {
            return;
        }
        error = code;
        cause = causes++ < CAUSES ? `${callIn(new Error().stack ?? '')}${detail}` : 'a call';
    };

    /** @param {number} query @returns {import('./state.js').StateRecord} */
    const record = query=>{
        return /** @type {any} */ (state.get(query));
    };

    const stencilFace = record(GL.ACTIVE_STENCIL_FACE_EXT);

    /** What writes the state's values and counts their changes. */
    const states = new StateValues();
    /** @param {number} query @param {number[]} values */
    const setState = (query, values)=>states.list(record(query), values);
    /** `setState` of a one-value query. @param {number} query @param {number} value */
    const setValue = (query, value)=>states.one(record(query), value);
    /**
     * `setState` of a four-value query (a box, a colour mask).
     *
     * @param {number} query @param {number} a @param {number} b @param {number} c
     * @param {number} d
     */
    const setFour = (query, a, b, c, d)=>states.four(record(query), a, b, c, d);

    /** The one value of a call that takes it alone, in the list the next such call fills
     * again. A display list copies it, and keeps the call as its vector form, which is
     * replayed with a list. @param {number} value */
    const scalar = value=>{
        SCALAR[0] = value;
        return SCALAR;
    };
    const SCALAR = /** @type {any[]} */ ([null]);

    /**
     * A query's floats, the context's own list to read or write in (`StateValues.numbers`).
     *
     * @param {number} query @param {number} length @returns {Float64Array}
     */
    const numbersOf = (query, length)=>states.numbers(record(query), length);
    /** `setState` of one float. @param {number} query @param {number} value */
    const setNumber = (query, value)=>states.float(record(query), value);
    /**
     * `setState` of two to four floats.
     *
     * @param {number} query @param {number} length @param {number} a @param {number} b
     * @param {number} [c] @param {number} [d]
     */
    const setNumbers = (query, length, a, b, c, d)=>
        states.floats(record(query), length, a, b, c, d);

    /**
     * The current colour and normal, written in place: a reader that keeps them copies.
     *
     * @param {number} red @param {number} green @param {number} blue @param {number} alpha
     */
    const setColour = (red, green, blue, alpha)=>setNumbers(GL.CURRENT_COLOR, 4, red, green, blue,
        alpha);

    /** @param {number} x @param {number} y @param {number} z */
    const setNormal = (x, y, z)=>setNumbers(GL.CURRENT_NORMAL, 3, x, y, z);

    /** What a ring's run says of a record its routines could not have written. @param {string} name */
    const refusedRun = name=>{
        if (name === 'commands')
        {
            options.divergence?.('a command ring held a record its routines could not have'
                + ' written');
        }
    };

    /** @param {string} detail */
    const diverge = detail=>{
        if (!diverged.has(detail))
        {
            diverged.add(detail);
            options.divergence?.(detail);
        }
    };
    /** @param {string} detail */
    const lose = detail=>options.divergence?.(`lost: ${detail}`, 'loss');

    /** @type {any[]} */
    const NO_ARGS = [];

    /**
     * The one place that decides whether a call runs, is recorded, or is
     * refused outright, the call's arguments given as a list.
     *
     * @param {string} name
     * @param {any[]} args
     * @returns {boolean} whether the caller should do its work
     */
    const enterList = (name, args)=>{
        if (core && CORE_REMOVED.has(name))
        {
            // What a core profile removed is still a function a program can
            // obtain, and calling it is an error (OpenGL 3.2 appendix E.2).
            setError(GL.INVALID_OPERATION);
            return false;
        }
        if (primitive && !ALLOWED_IN_BEGIN.has(name))
        {
            setError(GL.INVALID_OPERATION);
            return false;
        }
        if (compiling && !NOT_COMPILABLE.has(name))
        {
            // A list replays these arguments later, once the call that
            // supplied them has long since moved on to the next one -- a
            // caller that hands over a scratch it reuses on its next call
            // (the fixed-count vector readers do, for a program parameter or
            // a matrix) must not have this call's copy overwritten by that
            // one before the list is ever played back, nor bytes read where
            // the program writes again (an unpack buffer's, guest memory's).
            /** @type {any[]} */
            const saved = [];
            for (const arg of args)
            {
                if (arg instanceof GuestSpan || arg instanceof Uint8Array)
                {
                    if (arg.length === 0)
                    {
                        saved.push(EMPTY_BYTES);
                        continue;
                    }
                    let held;
                    try
                    {
                        held = holdList(arg.length);
                        putBytes(held.bytes, 0, arg);
                        held.until(compiling);
                        compiling.held.push(held);
                        saved.push(held.bytes);
                    }
                    catch (e){
                        held?.release();
                        if (/** @type {any} */ (e)?.name !== 'NoRoom')
                        {
                            throw e;
                        }
                        setError(GL.OUT_OF_MEMORY);
                        lose(name + ' found no room to retain display list data');
                        return false;
                    }
                }
                else
                {
                    // A numeric scratch keeps its scalar width and signedness.
                    saved.push(ArrayBuffer.isView(arg) && !(arg instanceof DataView)
                        ? /** @type {ArrayBufferView & { slice(): ArrayBufferView }} */ (arg)
                            .slice() : Array.isArray(arg) ? arg.slice() : arg);
                }
            }
            compiling.commands.push({ call: name, args: saved });
            return compileMode === GL.COMPILE_AND_EXECUTE;
        }
        return true;
    };

    /**
     * `enterList` with the call's arguments one by one, as most calls have them: the list a
     * display list keeps is made only while one is compiled, not for every call a frame makes.
     * Trailing undefined arguments are left out, as a call that did not pass them.
     *
     * @param {string} name @param {any} [a] @param {any} [b] @param {any} [c] @param {any} [d]
     * @param {any} [e] @param {any} [f] @param {any} [g] @param {any} [h] @param {any} [i]
     * @param {any} [j]
     * @returns {boolean} whether the caller should do its work
     */
    const enter = (name, a, b, c, d, e, f, g, h, i, j)=>{
        if (!compiling)
        {
            return !core && !primitive ? true : enterList(name, NO_ARGS);
        }
        const args = [a, b, c, d, e, f, g, h, i, j];
        let count = args.length;
        while (count > 0 && args[count - 1] === undefined)
        {
            count--;
        }
        args.length = count;
        return enterList(name, args);
    };

    /**
     * Whether a call runs as it is, with nothing to ask `enter`: a list form asks this first,
     * since a fraction handed on as an argument is a number made on the heap.
     */
    const plain = ()=>!compiling && !core && !primitive;

    /** glClear's request, the clear's scissor box and what the device is asked: filled again. */
    const CLEAR_REQUEST = /** @type {Parameters<typeof clearWith>[0]} */ ({ mask: 0,
        colour: [0, 0, 0, 0], depth: 0, stencil: 0, masks: undefined });
    const CLEAR_BOX = { x0: 0, y0: 0, x1: 0, y1: 0 };
    const GPU_CLEAR = /** @type {any} */ ({ target: null, mask: 0, colour: CLEAR_REQUEST.colour,
        depth: 0, stencil: 0, colourMask: null, masks: undefined, depthMask: false,
        stencilMask: 0, scissor: CLEAR_BOX });

    /**
     * Clears what `request.mask` names within the scissor box, under the
     * write masks: the colour draw buffers each under its own (`masks`, red 1
     * to alpha 8, a zero leaving one alone) or, without them, under
     * GL_COLOR_WRITEMASK.
     *
     * @param {{ mask: number, colour: readonly number[], depth: number, stencil: number,
     *     masks?: readonly number[] }} request
     */
    const clearWith = request=>{
        const box = scissorBox(undefined, undefined, CLEAR_BOX);
        const writeMask = record(GL.COLOR_WRITEMASK).values;
        if (gpu && attached)
        {
            // The context's own request, filled again by each clear: the device reads it
            // before it answers.
            const asked = GPU_CLEAR;
            asked.target = kernel.side.drawTarget();
            asked.mask = request.mask;
            asked.colour = request.colour;
            asked.depth = request.depth;
            asked.stencil = request.stencil;
            // Each channel's 0 or 1 as the state holds it, read once.
            asked.colourMask = writeMask;
            asked.masks = request.masks;
            asked.depthMask = record(GL.DEPTH_WRITEMASK).values[0] !== 0;
            asked.stencilMask = record(GL.STENCIL_WRITEMASK).values[0];
            asked.scissor = box;
            gpu.clear(context, asked);
            return;
        }
        if (request.mask & GL.COLOR_BUFFER_BIT)
        {
            const first = request.masks?.[0];
            fillBox(framebuffer, request.colour.map(toByte), box, first === undefined
                ? writeMask.map(value=>value !== 0) : [1, 2, 4, 8].map(bit=>(first & bit) !== 0));
        }
        if ((request.mask & GL.DEPTH_BUFFER_BIT) && record(GL.DEPTH_WRITEMASK).values[0] !== 0)
        {
            fillDepth(framebuffer, request.depth, box);
        }
    };

    /**
     * Memory a context keeps for an object's life, held in the run's cache
     * under `name`; asked only when such an object is made, so a context that
     * makes none needs no holds.
     *
     * @param {string} name
     * @returns {(length: number, whole?: boolean) => import('../../cache/scratch.js').Held}
     */
    const holding = name=>(length, whole)=>{
        if (!options.holds)
        {
            throw new TypeError('a GL context is handed its holds in the run cache');
        }
        return options.holds(name, length, whole);
    };

    const holdList = holding('gl/lists');
    /** @type {ContextKernel} */
    const kernel = {
        core,
        clearWith,
        enter,
        enterList,
        executed: work=>{
            const held = compiling;
            compiling = null;
            try
            {
                work();
            }
            finally
            {
                compiling = held;
            }
        },
        setError,
        record,
        setState,
        setValue,
        setNumbers,
        states,
        scalar,
        taken: ()=>!compiling && !core,
        listing: ()=>compiling !== null,
        plain,
        diverge,
        lose,
        shareGroup: ()=>shareGroup,
        memory: ()=>memory,
        framebuffer: ()=>framebuffer,
        inPrimitive: ()=>primitive !== null,
        scissorBox,
        get matrices(){
            return matricesOf();
        },
        drawVertices,
        // A draw by arrays reaches the device unless it is being compiled
        // into a list -- a list holds vertices, not pointers -- or refused by
        // the renderer for a shape it cannot bind. A lit one too: the
        // device's vertex stage lights it (`wgsl.js` lightingFunction), where
        // assembling and lighting each vertex here held the program's thread
        // on every draw.
        keep: options.keep ?? null,
        takeKept: gpu?.takeKept ?? null,
        drawArrays: gpu
            ? request=>(compiling || !attached
                ? false
                : gpu.drawArrays(context, request, scenes.scene))
            : null,
        generateMipmap: gpu
            ? (texture, face)=>{
                if (attached)
                {
                    gpu.generateMipmap?.(context, texture, face);
                }
            }
            : null,
        blit: gpu
            ? request=>{
                if (attached)
                {
                    gpu.blit?.(context, request, scenes.scene());
                }
            }
            : null,
        copyToTexture: gpu
            ? (texture, level, face, xoffset, yoffset, x, y, width, height)=>
                gpu.copyToTexture(context, texture, level, face, xoffset, yoffset, x, y,
                    width, height, kernel.side.readFramebuffer?.() ?? null)
            : null,
        copyImage: gpu?.copyImage
            ? (from, into, size)=>attached && gpu.copyImage(context, from, into, size)
            : null,
        deviceHolds: gpu?.deviceHolds ? level=>gpu.deviceHolds(level) : null,
        textureGone: gpu?.textureGone ? texture=>gpu.textureGone(texture) : null,
        renderbufferGone: gpu?.renderbufferGone
            ? renderbuffer=>gpu.renderbufferGone(renderbuffer) : null,
        levelsGiven: gpu?.levelsGiven
            ? (texture, alive)=>{
                if (attached)
                {
                    gpu.levelsGiven(context, texture, alive);
                }
            }
            : null,
        readLevel: gpu?.readLevel
            ? (texture, key)=>(attached ? gpu.readLevel(context, texture, key) : null)
            : null,
        readBlocks: gpu?.readBlocks
            ? (texture, key)=>(attached ? gpu.readBlocks(context, texture, key) : null)
            : null,
        readData: gpu?.readData
            ? (texture, key)=>(attached ? gpu.readData(context, texture, key) : null)
            : null,
        fence: gpu?.fence
            ? ()=>(attached ? gpu.fence(context) : null)
            : null,
        feedback: gpu?.beginFeedback
            ? {
                begin: session=>gpu.beginFeedback(context, session),
                count: (target, query)=>gpu.countFeedback(context, target, query),
                ended: query=>gpu.endCount(context, query),
            }
            : null,
        twinCounts: options.twinCounts === true,
        countKnown: options.occlusionCounted ?? null,
        queries: gpu?.beginQuery
            ? {
                begin: query=>gpu.beginQuery(context, query),
                end: query=>gpu.endQuery(context, query),
                replay: query=>gpu.replayQuery(context, query),
                condition: (query, inverted)=>gpu.condition(context, query, inverted),
            }
            : null,
        readBack: gpu?.readPixels
            ? rect=>(attached
                ? gpu.readPixels(context, rect, kernel.side.readFramebuffer?.() ?? null)
                : null)
            : null,
        bufferDeleted: gpu ? buffer=>gpu.releaseBuffer(buffer) : null,
        gpuBacked: ()=>gpu !== null && attached,
        twinDraws: ()=>drawsElsewhere && attached && plain(),
        keepTexels: options.keepTexels !== false,
        storesElsewhere: drawsElsewhere,
        levels: gpu ? null : options.levels ?? null,
        holdTexels: holding('gl/rgba'),
        holdBuffer: holding('gl/buffer'),
        holdBlocks: holding('gl/blocks'),
        holdUniforms: holding('gl/uniforms'),
        currentVertex,
        currentAttributes,
        side: {},
    };

    const bound = new Uint32Array(BOUND.END);
    /** The calls of a run this context leaves to its twin (`PASSED`), null for none. */
    let passed = /** @type {Uint8Array | Uint8Array[] | null} */ (null);
    /** And how that run's lists of indices are looked at (`playRing`). */
    let keptSince = 0;
    const boundWords = ()=>{
        const { matrices, side } = kernel;
        bound[BOUND.ACTIVE_UNIT] = side.activeUnit();
        bound[BOUND.VERTEX_PROGRAM] = side.programs.bindings.get(
            GL.VERTEX_PROGRAM_ARB);
        bound[BOUND.FRAGMENT_PROGRAM] = side.programs.bindings.get(
            GL.FRAGMENT_PROGRAM_ARB);
        bound[BOUND.MATRIX_MODE] = matrixMode;
        bound[BOUND.MODELVIEW_DEPTH] = matrices.modelview.depth;
        bound[BOUND.PROJECTION_DEPTH] = matrices.projection.depth;
        bound[BOUND.LOCKED] = side.arraysLocked() ? 1 : 0;
        bound[BOUND.UNPACK_ALIGNMENT] = record(GL.UNPACK_ALIGNMENT).values[0];
        bound[BOUND.UNPACK_ROW] = record(GL.UNPACK_ROW_LENGTH).values[0];
        bound[BOUND.UNPACK_OTHER] = 0;
        for (let k = 0; k < UNPACK_OTHERS.length; k++)
        {
            if (record(UNPACK_OTHERS[k]).values[0])
            {
                bound[BOUND.UNPACK_OTHER] = 1;
            }
        }
        for (let unit = 0; unit < GL_UNITS; unit++)
        {
            bound[BOUND.TEXTURE_DEPTHS + unit] = matrices.texture[unit]?.depth ?? 0;
            side.unitTextures(unit, bound,
                BOUND.TEXTURES + unit * GL_UNIT_WORDS);
        }
        return bound;
    };
    const context = {
        /**
         * What `GL_BOUND` holds of the context, its words in their order: filled again by the
         * next look. A list being compiled is open with it, or none (`listOpen`).
         */
        get boundWords(){
            return boundWords();
        },
        get listOpen(){
            return compiling !== null;
        },
        /**
         * Which calls the next runs leave to the twin that draws: none here without one.
         *
         * @param {Uint8Array | Uint8Array[] | null} slots  by what a run writes into, if several
         * @param {number} since  as `playRing` has it
         */
        leaves(slots, since){
            passed = drawsElsewhere ? slots : null;
            keptSince = since;
        },
        looks: keptLooks,
        /**
         * Takes over what the block says is bound and where the arrays are: a run was played
         * without those calls. Each object is there, its first bind having been played.
         *
         * @param {Int32Array} words @param {number} first  the block's in them, from
         *     `GL_BLOCK.ARRAY_BUFFER`
         * @param {Int32Array} pointers  `GL_POINTERS` as it was taken last, and is after
         */
        takeBound(words, first, pointers){
            const { side } = kernel;
            const from = first + (GL_BOUND.ACTIVE_UNIT - GL_BLOCK.ARRAY_BUFFER) / 4;
            side.takeArrays(words, first, pointers);
            side.programs.bindings.set(GL.VERTEX_PROGRAM_ARB,
                words[from + BOUND.VERTEX_PROGRAM] >>> 0);
            side.programs.bindings.set(GL.FRAGMENT_PROGRAM_ARB,
                words[from + BOUND.FRAGMENT_PROGRAM] >>> 0);
            for (let unit = 0; unit < GL_UNITS; unit++)
            {
                side.bindUnit(unit, words,
                    from + BOUND.TEXTURES + unit * GL_UNIT_WORDS);
            }
            side.selectUnit(words[from + BOUND.ACTIVE_UNIT]);
        },
        /** The error glGetError would answer, left as it is. */
        get errorFlag(){
            return error;
        },
        get shareGroup(){
            return shareGroup;
        },
        get destroyed(){
            return destroyed;
        },
        /**
         * Every primitive drawn, in order, as glBegin/glEnd or an array draw
         * assembled it -- under `keepPrimitives`; without it, nothing.
         */
        get submittedPrimitives(){
            return kept ?? NOTHING_KEPT;
        },
        get currentPrimitive(){
            return primitive;
        },
        /** The colour buffer as it stands. BGRX, row zero at the top. */
        get framebuffer(){
            return framebuffer;
        },
        /** For the installers' tests: the kernel's side state. */
        get side(){
            return kernel.side;
        },

        /**
         * Binds the context to a drawable. The viewport and scissor box are
         * the drawable's dimensions **at the first attachment** and are not
         * touched by a later one -- a program that makes a context current on
         * a second, differently sized window keeps the viewport it had.
         * Anything else already set stays: wglCopyContext may have filled a
         * context current nowhere yet (Wine's opengl32 test_copy_context).
         *
         * @param {Drawable} drawable
         */
        attach(drawable){
            if (attached)
            {
                if (gpu && drawable.key !== undefined)
                {
                    // Made current on a window: its buffers, whichever they are.
                    gpu.attach(context, drawable);
                    framebuffer = { ...framebuffer, width: drawable.width,
                        height: drawable.height };
                    return;
                }
                context.resize(drawable.width, drawable.height);
                return;
            }
            attached = true;
            settleDrawableState(state, drawable, (entry, values)=>states.list(entry, values));
            if (gpu)
            {
                gpu.attach(context, drawable);
                // The size without the pixels: the scissor and the viewport
                // are measured against it, and the pixels are on the device.
                framebuffer = { ...createFramebuffer(0, 0), width: drawable.width,
                    height: drawable.height };
                return;
            }
            framebuffer = createFramebuffer(drawable.width, drawable.height,
                { depth: (drawable.depthBits ?? 0) > 0 });
        },

        /**
         * The drawable is another size now -- its window was resized, or the
         * context made current on another window: the default framebuffer
         * takes the new size, its contents undefined as a driver leaves them,
         * and the viewport and scissor box stay as the program set them.
         *
         * @param {number} width @param {number} height
         */
        resize(width, height){
            if (!attached || (framebuffer.width === width && framebuffer.height === height))
            {
                return;
            }
            if (gpu)
            {
                gpu.attach(context, { width, height });
                framebuffer = { ...framebuffer, width, height };
                return;
            }
            framebuffer = createFramebuffer(width, height,
                { depth: framebuffer.depth !== null });
        },

        /** @param {ReturnType<typeof createShareGroup>} group */
        adoptShareGroup(group){
            shareGroup.contexts--;
            shareGroup.contexts === 0 && options.groupGone?.(shareGroup);
            shareGroup = group;
            shareGroup.contexts++;
        },

        /**
         * Room for what the context's calls would ask for later, or the refusal: most of
         * them answer nothing, and wglMakeCurrent can say no.
         */
        prepare(){
            matricesOf();
        },

        /**
         * Shares the objects of another context's group from here on: the
         * group is named by the context that holds it, so that a recorded
         * call carries a context rather than the group's every object.
         *
         * @param {{ shareGroup: ReturnType<typeof createShareGroup> }} source
         */
        shareLists(source){
            context.adoptShareGroup(source.shareGroup);
        },

        destroy(){
            destroyed = true;
            gpu?.detach?.(context);
            kernel.side.giveBackDefaults?.();
            kernel.side.giveBackPrograms?.();
            giveBackList(compiling ?? undefined);
            compiling = null;
            shareGroup.contexts--;
            if (shareGroup.contexts === 0)
            {
                giveBackGroup(kernel);
                options.groupGone?.(shareGroup);
            }
            immediate?.release();
            immediate = null;
            placed?.give();
            placed = null;
        },

        /**
         * The calls a run of the command ring carried, made in order (`playMarked`). None answers
         * anything, so only a record the routines could not have written is worth saying.
         *
         * @param {import('../internal/guest-span.js').ByteSource} records
         * @param {import('../internal/guest-span.js').RunMarks | null} marks  for the twin to be
         *     told, or as told of
         * @param {number} [from] @param {number} [to]  where the run lies in them, in bytes
         * @returns {number} how many calls were made
         */
        commands(records, marks, from = 0, to = records.byteLength){
            // What only a test's context finds, for a run that leaves a bind to its twin only if it
            // writes into nothing of the kind.
            const writes = drawsElsewhere && marks && options.markRun
                ? options.markRun(records, keptSince, kernel.keep, marks,
                    /** @type {import('./kept-ranges.js').NamedDraws} */ (options.named))
                : ALL_WRITTEN;
            return playMarked(context, records, marks, refusedRun,
                Array.isArray(passed) ? passed[writes] : passed, from, to);
        },

        // --- the error flag ---

        /** The error as glGetError answers it, for the engine's own keeping (`doubts.js`). */
        takeError(){
            const code = error;
            error = GL.NO_ERROR;
            return code;
        },
        /**
         * An error the program's own call raised, told to the side that draws, which raised it too:
         * one it raises alone is a call it cannot do (`opengl-core/live/bridge.mjs`).
         *
         * @type {(error: number) => void}
         */
        raised(){},
        /** The call that raised the error last taken, for a report. */
        errorCause: ()=>cause,
        /** One taken put back, for a caller that reads the context itself. @param {number} code */
        putError(code){
            error = code;
        },
        glGetError(){
            const code = error;
            error = GL.NO_ERROR;
            return code;
        },

        // --- capabilities ---

        /** @param {number} cap */
        glEnable(cap){
            setEnabled('glEnable', cap, 1);
        },

        /** @param {number} cap */
        glDisable(cap){
            setEnabled('glDisable', cap, 0);
        },

        /** @param {number} cap @returns {number} GL_TRUE or GL_FALSE */
        glIsEnabled(cap){
            if (!enter('glIsEnabled', cap))
            {
                return GL.FALSE;
            }
            const values = kernel.side.unitValue(cap) ?? state.get(cap)?.values;
            if (!values || state.get(cap)?.kind !== 'bool')
            {
                setError(GL.INVALID_ENUM);
                return GL.FALSE;
            }
            return values[0] !== 0 ? GL.TRUE : GL.FALSE;
        },

        // --- typed queries ---

        /** @param {number} query @returns {number[] | null} */
        glGetBooleanv(query){
            return context.getTyped(query, 'bool');
        },

        /** @param {number} query @returns {number[] | null} */
        glGetIntegerv(query){
            return context.getTyped(query, 'int');
        },

        /** @param {number} query @returns {number[] | null} */
        glGetFloatv(query){
            return context.getTyped(query, 'float');
        },

        /**
         * @param {number} query
         * @param {'bool' | 'int' | 'float'} as
         * @returns {number[] | null} null when the query is not one, and then
         *          the caller's buffer stays untouched
         */
        getTyped(query, as){
            if (!enter('glGetIntegerv', query))
            {
                return null;
            }
            const matrix = /** @type {any} */ (MATRIX_QUERIES)[query];
            if (matrix)
            {
                // Copied by index: spreading a typed array walks its iterator,
                // several times the cost of the sixteen loads.
                const current = stackNamed(matrix).current;
                /** @type {number[]} */
                const values = new Array(current.length);
                for (let i = 0; i < current.length; i++)
                {
                    values[i] = current[i];
                }
                return readState({ kind: 'float', values }, as);
            }
            const depth = /** @type {any} */ (STACK_DEPTH_QUERIES)[query];
            if (depth)
            {
                return readState({ kind: 'int', values: [stackNamed(depth).depth + 1] }, as);
            }
            // State an installer answers itself (`kernel.side.queries`).
            const answered = kernel.side.queries?.get(query);
            if (answered)
            {
                return readState(answered(), as);
            }
            const entry = state.get(query);
            if (!entry)
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            const perUnit = kernel.side.unitValue(query);
            if (perUnit)
            {
                return readState({ ...entry, values: perUnit }, as);
            }
            const backQuery = STENCIL_FACE_QUERIES.get(query);
            const active = backQuery && record(GL.ACTIVE_STENCIL_FACE_EXT).values[0] === GL.BACK
                ? { ...entry, ...extStencilBack.get(backQuery) } : entry;
            return readState(active, as);
        },

        /** @param {number} name @returns {string | null} */
        glGetString(name){
            if (!enter('glGetString', name))
            {
                return null;
            }
            if (name === GL.EXTENSIONS)
            {
                if (core)
                {
                    // A core profile reads them one by one (glGetStringi).
                    setError(GL.INVALID_ENUM);
                    return null;
                }
                return extensions.join(' ');
            }
            if (name === GL.PROGRAM_ERROR_STRING_ARB)
            {
                return kernel.side.programErrorString();
            }
            const value = name === GL.VERSION ? versionString(version)
                : name === GL.SHADING_LANGUAGE_VERSION ? shadingLanguageVersion(version)
                    : /** @type {any} */ (STRINGS)[name];
            if (value === undefined)
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            return value;
        },

        /**
         * One extension's name by its index (OpenGL 3.0): a context of an
         * earlier version has no such call to make.
         *
         * @param {number} name @param {number} index
         * @returns {string | null}
         */
        glGetStringi(name, index){
            if (!enter('glGetStringi', name, index))
            {
                return null;
            }
            if (name !== GL.EXTENSIONS && name !== GL.SPIR_V_EXTENSIONS)
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            // No SPIR-V extension is taken, so no index names one.
            const listed = name === GL.EXTENSIONS ? extensions.length : 0;
            if (index < 0 || index >= listed)
            {
                setError(GL.INVALID_VALUE);
                return null;
            }
            return extensions[index];
        },

        /**
         * Another drawable's colour as RGBA, its bottom row first, read on the
         * device: a pbuffer bound as a texture (WGL_ARB_render_texture). Null
         * on the processor or for a context with no drawable.
         *
         * @param {{ width: number, height: number, key?: string }} drawable
         * @returns {Promise<Uint8Array | null> | null}
         */
        readDrawable(drawable){
            return gpu?.readPixels && attached
                ? gpu.readPixels(context, { x: 0, y: 0, width: drawable.width,
                    height: drawable.height }, null, drawable)
                : null;
        },

        /**
         * What was recorded for the device is drawn now: the context is
         * current no longer, or is going (`gpu.js` flushContext).
         */
        flushDevice(){
            if (attached)
            {
                gpu?.flushContext?.(context);
            }
        },

        /** The version, profile and flags the context was made for. */
        get version(){
            return version;
        },

        /** @param {number} target @param {number} mode */
        glHint(target, mode){
            if (!enter('glHint', target, mode))
            {
                return;
            }
            if (!HINTS.has(target) || !HINT_MODES.has(mode))
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            setValue(target, mode);
        },

        // --- the state a program sets before it draws ---

        /**
         * @param {number} red
         * @param {number} green
         * @param {number} blue
         * @param {number} alpha
         */
        glClearColor(red, green, blue, alpha){
            if (enter('glClearColor', red, green, blue, alpha))
            {
                setNumbers(GL.COLOR_CLEAR_VALUE, 4, red, green, blue, alpha);
            }
        },

        /**
         * The list form of a call of floats, which the command ring makes (`commands.js`
         * listed), as every `v` of a call without one in OpenGL is.
         *
         * @param {ArrayLike<number>} v
         */
        glClearColorv(v){
            if (plain() || enter('glClearColor', v[0], v[1], v[2], v[3]))
            {
                setNumbers(GL.COLOR_CLEAR_VALUE, 4, v[0], v[1], v[2], v[3]);
            }
        },

        /** @param {number} depth */
        glClearDepth(depth){
            if (enter('glClearDepth', depth))
            {
                setNumber(GL.DEPTH_CLEAR_VALUE, clamp01(depth));
            }
        },

        /** @param {ArrayLike<number>} v */
        glClearDepthv(v){
            if (plain() || enter('glClearDepth', v[0]))
            {
                setNumber(GL.DEPTH_CLEAR_VALUE, clamp01(v[0]));
            }
        },

        /** @param {number} value */
        glClearStencil(value){
            if (enter('glClearStencil', value))
            {
                setValue(GL.STENCIL_CLEAR_VALUE, value | 0);
            }
        },

        /**
         * @param {number} red
         * @param {number} green
         * @param {number} blue
         * @param {number} alpha
         */
        glClearAccum(red, green, blue, alpha){
            if (enter('glClearAccum', red, green, blue, alpha))
            {
                setState(GL.ACCUM_CLEAR_VALUE, [red, green, blue, alpha].map(clamp01));
            }
        },

        /**
         * The colour and depth buffers are cleared; there is no stencil or
         * accumulation storage, so naming those bits is accepted and does
         * nothing. A bit outside the four is GL_INVALID_VALUE -- not
         * GL_INVALID_ENUM, because the argument is a mask.
         *
         * @param {number} mask
         */
        glClear(mask){
            if (!enter('glClear', mask))
            {
                return;
            }
            if ((mask & ~CLEAR_BITS) !== 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            if (!kernel.side.drawComplete())
            {
                setError(GL.INVALID_FRAMEBUFFER_OPERATION);
                return;
            }
            const request = CLEAR_REQUEST;
            request.mask = mask;
            request.colour = record(GL.COLOR_CLEAR_VALUE).values;
            request.depth = record(GL.DEPTH_CLEAR_VALUE).values[0];
            request.stencil = record(GL.STENCIL_CLEAR_VALUE).values[0];
            request.masks = kernel.side.perBuffer?.()?.masks;
            clearWith(request);
        },

        /**
         * Nothing is deferred here, so both are already true when they are
         * called. They stay entry points because a program calls them to make
         * a frame appear and would otherwise reach a stub.
         */
        glFlush(){
            enter('glFlush');
        },

        glFinish(){
            enter('glFinish');
        },

        /** @param {number} source @param {number} destination */
        glBlendFunc(source, destination){
            if (!enter('glBlendFunc', source, destination))
            {
                return;
            }
            // GL_SRC_ALPHA_SATURATE is a source factor only; as a destination
            // it is not a factor at all, which is an enum error rather than a
            // silently ignored one.
            if (!BLEND_FACTORS.has(source) || !BLEND_FACTORS.has(destination)
                || destination === GL.SRC_ALPHA_SATURATE)
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            setValue(GL.BLEND_SRC, source);
            setValue(GL.BLEND_DST, destination);
            setValue(GL.BLEND_SRC_RGB, source);
            setValue(GL.BLEND_DST_RGB, destination);
            setValue(GL.BLEND_SRC_ALPHA, source);
            setValue(GL.BLEND_DST_ALPHA, destination);
            kernel.side.allBuffers?.(GL.BLEND_SRC_RGB, record(GL.BLEND_SRC_RGB).values);
        },

        /** @param {number} func */
        glDepthFunc(func){
            setEnum('glDepthFunc', GL.DEPTH_FUNC, func, COMPARE_FUNCTIONS.has(func));
        },

        /** @param {number} flag */
        glDepthMask(flag){
            if (enter('glDepthMask', flag))
            {
                setValue(GL.DEPTH_WRITEMASK, flag ? 1 : 0);
            }
        },

        /** @param {number} near @param {number} far */
        glDepthRange(near, far){
            if (enter('glDepthRange', near, far))
            {
                setNumbers(GL.DEPTH_RANGE, 2, clamp01(near), clamp01(far));
                kernel.side.allViewports?.(GL.DEPTH_RANGE);
            }
        },

        /** @param {ArrayLike<number>} v */
        glDepthRangev(v){
            if (plain() || enter('glDepthRange', v[0], v[1]))
            {
                setNumbers(GL.DEPTH_RANGE, 2, clamp01(v[0]), clamp01(v[1]));
                kernel.side.allViewports?.(GL.DEPTH_RANGE);
            }
        },

        /**
         * @param {number} red
         * @param {number} green
         * @param {number} blue
         * @param {number} alpha
         */
        glColorMask(red, green, blue, alpha){
            if (enter('glColorMask', red, green, blue, alpha))
            {
                setFour(GL.COLOR_WRITEMASK, red ? 1 : 0, green ? 1 : 0, blue ? 1 : 0,
                    alpha ? 1 : 0);
                kernel.side.allBuffers?.(GL.COLOR_WRITEMASK, record(GL.COLOR_WRITEMASK).values);
            }
        },

        /** @param {number} mode */
        glCullFace(mode){
            setEnum('glCullFace', GL.CULL_FACE_MODE, mode, FACES.has(mode));
        },

        /** @param {number} mode */
        glFrontFace(mode){
            setEnum('glFrontFace', GL.FRONT_FACE, mode, mode === GL.CW || mode === GL.CCW);
        },

        /** @param {number} mode */
        glShadeModel(mode){
            setEnum('glShadeModel', GL.SHADE_MODEL, mode, mode === GL.FLAT || mode === GL.SMOOTH);
        },

        /** @param {number} mode  glProvokingVertex (3.2, GL_ARB_provoking_vertex) */
        glProvokingVertex(mode){
            setEnum('glProvokingVertex', GL.PROVOKING_VERTEX, mode,
                mode === GL.FIRST_VERTEX_CONVENTION || mode === GL.LAST_VERTEX_CONVENTION);
        },

        /** @param {number} opcode */
        glLogicOp(opcode){
            setEnum('glLogicOp', GL.LOGIC_OP_MODE, opcode, LOGIC_OPS.has(opcode));
        },

        /** @param {number} func @param {ArrayLike<number>} v */
        glAlphaFuncv(func, v){
            if (plain() && COMPARE_FUNCTIONS.has(func))
            {
                setValue(GL.ALPHA_TEST_FUNC, func);
                setNumber(GL.ALPHA_TEST_REF, clamp01(v[0]));
                return;
            }
            context.glAlphaFunc(func, v[0]);
        },

        /** @param {number} func @param {number} ref */
        glAlphaFunc(func, ref){
            if (!enter('glAlphaFunc', func, ref))
            {
                return;
            }
            if (!COMPARE_FUNCTIONS.has(func))
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            setValue(GL.ALPHA_TEST_FUNC, func);
            setNumber(GL.ALPHA_TEST_REF, clamp01(ref));
        },

        /** @param {number} func @param {number} ref @param {number} mask */
        glStencilFunc(func, ref, mask){
            if (!enter('glStencilFunc', func, ref, mask))
            {
                return;
            }
            if (!COMPARE_FUNCTIONS.has(func))
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            setStencilFace(GL.STENCIL_FUNC, GL.STENCIL_BACK_FUNC, func);
            setStencilFace(GL.STENCIL_REF, GL.STENCIL_BACK_REF, ref | 0);
            setStencilFace(GL.STENCIL_VALUE_MASK, GL.STENCIL_BACK_VALUE_MASK, mask >>> 0);
        },

        /** @param {number} fail @param {number} zfail @param {number} zpass */
        glStencilOp(fail, zfail, zpass){
            if (!enter('glStencilOp', fail, zfail, zpass))
            {
                return;
            }
            if (!STENCIL_OPS.has(fail) || !STENCIL_OPS.has(zfail) || !STENCIL_OPS.has(zpass))
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            setStencilFace(GL.STENCIL_FAIL, GL.STENCIL_BACK_FAIL, fail);
            setStencilFace(GL.STENCIL_PASS_DEPTH_FAIL, GL.STENCIL_BACK_PASS_DEPTH_FAIL, zfail);
            setStencilFace(GL.STENCIL_PASS_DEPTH_PASS, GL.STENCIL_BACK_PASS_DEPTH_PASS, zpass);
        },

        /** @param {number} mask */
        glStencilMask(mask){
            if (enter('glStencilMask', mask))
            {
                setStencilFace(GL.STENCIL_WRITEMASK, GL.STENCIL_BACK_WRITEMASK, mask >>> 0);
            }
        },

        /**
         * GL_EXT_stencil_two_side: which face `glStencilFunc`/`glStencilOp`/
         * `glStencilMask` write to while GL_STENCIL_TEST_TWO_SIDE_EXT is on.
         *
         * @param {number} face
         */
        glActiveStencilFaceEXT(face){
            if (!enter('glActiveStencilFaceEXT', face))
            {
                return;
            }
            if (face !== GL.FRONT && face !== GL.BACK)
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            setValue(GL.ACTIVE_STENCIL_FACE_EXT, face);
        },

        /** @param {number} face @param {number} mode */
        glPolygonMode(face, mode){
            if (!enter('glPolygonMode', face, mode))
            {
                return;
            }
            if (!FACES.has(face) || !POLYGON_MODES.has(mode))
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            const { values } = record(GL.POLYGON_MODE);
            setNumbers(GL.POLYGON_MODE, 2, face === GL.BACK ? values[0] : mode,
                face === GL.FRONT ? values[1] : mode);
        },

        /** @param {number} factor @param {number} units */
        glPolygonOffset(factor, units){
            if (enter('glPolygonOffset', factor, units))
            {
                setNumber(GL.POLYGON_OFFSET_FACTOR, factor);
                setNumber(GL.POLYGON_OFFSET_UNITS, units);
            }
        },

        /** @param {ArrayLike<number>} v */
        glPolygonOffsetv(v){
            if (plain() || enter('glPolygonOffset', v[0], v[1]))
            {
                setNumber(GL.POLYGON_OFFSET_FACTOR, v[0]);
                setNumber(GL.POLYGON_OFFSET_UNITS, v[1]);
            }
        },

        /** @param {ArrayLike<number>} v */
        glPolygonOffsetClampv(v){
            if (plain() || enter('glPolygonOffsetClamp', v[0], v[1], v[2]))
            {
                setNumber(GL.POLYGON_OFFSET_FACTOR, v[0]);
                setNumber(GL.POLYGON_OFFSET_UNITS, v[1]);
                setNumber(GL.POLYGON_OFFSET_CLAMP, v[2]);
            }
        },

        /**
         * glPolygonOffsetClamp (4.6): the offset, no greater in magnitude
         * than `clamp` when that is not zero.
         *
         * @param {number} factor @param {number} units @param {number} clamp
         */
        glPolygonOffsetClamp(factor, units, clamp){
            if (enter('glPolygonOffsetClamp', factor, units, clamp))
            {
                setNumber(GL.POLYGON_OFFSET_FACTOR, factor);
                setNumber(GL.POLYGON_OFFSET_UNITS, units);
                setNumber(GL.POLYGON_OFFSET_CLAMP, clamp);
            }
        },

        /**
         * glClipControl (4.5): where window y starts, and clip z's range.
         *
         * @param {number} origin @param {number} depth
         */
        glClipControl(origin, depth){
            if (!enter('glClipControl', origin, depth))
            {
                return;
            }
            if ((origin !== GL.LOWER_LEFT && origin !== GL.UPPER_LEFT)
                || (depth !== GL.NEGATIVE_ONE_TO_ONE && depth !== GL.ZERO_TO_ONE))
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            setValue(GL.CLIP_ORIGIN, origin);
            setValue(GL.CLIP_DEPTH_MODE, depth);
        },

        /** @param {number} width */
        glLineWidth(width){
            setPositive('glLineWidth', GL.LINE_WIDTH, width);
        },

        /** @param {number} size */
        glPointSize(size){
            setPositive('glPointSize', GL.POINT_SIZE, size);
        },

        /** @param {ArrayLike<number>} v */
        glLineWidthv(v){
            setPositiveIn('glLineWidth', GL.LINE_WIDTH, v);
        },

        /** @param {ArrayLike<number>} v */
        glPointSizev(v){
            setPositiveIn('glPointSize', GL.POINT_SIZE, v);
        },

        /** @param {number} factor @param {number} pattern */
        glLineStipple(factor, pattern){
            if (enter('glLineStipple', factor, pattern))
            {
                setValue(GL.LINE_STIPPLE_REPEAT, Math.min(256, Math.max(1, factor | 0)));
                setValue(GL.LINE_STIPPLE_PATTERN, pattern & 0xffff);
            }
        },

        /** @param {number} parameter @param {number} value */
        glPixelStorei(parameter, value){
            if (!enter('glPixelStorei', parameter, value))
            {
                return;
            }
            const entry = state.get(parameter);
            if (!entry || !PIXEL_STORE_PARAMETERS.has(parameter))
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            if (parameter === GL.UNPACK_ALIGNMENT || parameter === GL.PACK_ALIGNMENT)
            {
                if (![1, 2, 4, 8].includes(value))
                {
                    setError(GL.INVALID_VALUE);
                    return;
                }
            }
            else if (entry.kind === 'int' && value < 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            states.one(entry, entry.kind === 'bool' ? (value ? 1 : 0) : value);
        },

        /**
         * @param {number} x
         * @param {number} y
         * @param {number} width
         * @param {number} height
         */
        glViewport(x, y, width, height){
            if (setBox('glViewport', GL.VIEWPORT, x, y, width, height))
            {
                kernel.side.allViewports?.(GL.VIEWPORT);
            }
        },

        /**
         * @param {number} x
         * @param {number} y
         * @param {number} width
         * @param {number} height
         */
        glScissor(x, y, width, height){
            if (setBox('glScissor', GL.SCISSOR_BOX, x, y, width, height))
            {
                kernel.side.allViewports?.(GL.SCISSOR_BOX);
            }
        },

        /** @param {number} mode */
        glDrawBuffer(mode){
            if (kernel.side.drawTarget())
            {
                if (enter('glDrawBuffer', mode))
                {
                    kernel.side.setDrawBuffers(mode);
                }
                return;
            }
            if (setBuffer('glDrawBuffer', GL.DRAW_BUFFER, mode))
            {
                kernel.side.setDrawBuffers(mode);
            }
        },

        /** @param {number} mode */
        glReadBuffer(mode){
            if (kernel.side.readFramebuffer())
            {
                if (enter('glReadBuffer', mode))
                {
                    kernel.side.setReadBuffer(mode);
                }
                return;
            }
            setBuffer('glReadBuffer', GL.READ_BUFFER, mode);
        },

        /**
         * Selection and feedback are accepted as state and never entered:
         * neither has a buffer here to write into.
         *
         * @param {number} mode
         * @returns {number}
         */
        glRenderMode(mode){
            if (!enter('glRenderMode', mode))
            {
                return 0;
            }
            if (!RENDER_MODES.has(mode))
            {
                setError(GL.INVALID_ENUM);
                return 0;
            }
            if (mode !== GL.RENDER)
            {
                diverge('selection and feedback modes are accepted and record nothing:'
                    + ' a program that picks objects with them finds no hits');
            }
            setValue(GL.RENDER_MODE, mode);
            return 0;
        },

        // --- the matrix stacks ---

        /** @param {number} mode */
        glMatrixMode(mode){
            if (!enter('glMatrixMode', mode))
            {
                return;
            }
            if (!(/** @type {any} */ (MATRIX_STACK_OF)[mode]))
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            matrixMode = mode;
            setValue(GL.MATRIX_MODE, mode);
        },

        glPushMatrix(){
            if (enter('glPushMatrix') && !push(currentStack()))
            {
                setError(GL.STACK_OVERFLOW);
            }
        },

        glPopMatrix(){
            if (enter('glPopMatrix') && !pop(matricesOf(), currentStack()))
            {
                setError(GL.STACK_UNDERFLOW);
            }
        },

        glLoadIdentity(){
            if (enter('glLoadIdentity'))
            {
                const matrices = matricesOf();
                settle(matrices, currentStack(), identity(matrices.product));
            }
        },

        /** @param {ArrayLike<number>} m 16 elements, column major */
        glLoadMatrixf(m){
            if (enter('glLoadMatrixf', m))
            {
                settle(matricesOf(), currentStack(), m);
            }
        },

        /** @param {ArrayLike<number>} m */
        glMultMatrixf(m){
            if (enter('glMultMatrixf', m))
            {
                multiplyIn(m);
            }
        },

        /** @param {number} x @param {number} y @param {number} z */
        glTranslatef(x, y, z){
            if (enter('glTranslatef', x, y, z))
            {
                multiplyIn(translation(matricesOf().operand, x, y, z));
            }
        },

        /** @param {ArrayLike<number>} v */
        glTranslatefv(v){
            if (plain() || enter('glTranslatef', v[0], v[1], v[2]))
            {
                multiplyIn(translation(matricesOf().operand, v[0], v[1], v[2]));
            }
        },

        /**
         * @param {number} angle
         * @param {number} x
         * @param {number} y
         * @param {number} z
         */
        glRotatef(angle, x, y, z){
            if (enter('glRotatef', angle, x, y, z))
            {
                multiplyIn(rotation(matricesOf().operand, [angle, x, y, z]));
            }
        },

        /** @param {ArrayLike<number>} v */
        glRotatefv(v){
            if (plain() || enter('glRotatef', v[0], v[1], v[2], v[3]))
            {
                multiplyIn(rotation(matricesOf().operand, v));
            }
        },

        /** @param {number} x @param {number} y @param {number} z */
        glScalef(x, y, z){
            if (enter('glScalef', x, y, z))
            {
                multiplyIn(scaling(matricesOf().operand, x, y, z));
            }
        },

        /** @param {ArrayLike<number>} v */
        glScalefv(v){
            if (plain() || enter('glScalef', v[0], v[1], v[2]))
            {
                multiplyIn(scaling(matricesOf().operand, v[0], v[1], v[2]));
            }
        },

        /**
         * @param {number} left
         * @param {number} right
         * @param {number} bottom
         * @param {number} top
         * @param {number} near
         * @param {number} far
         */
        glOrtho(left, right, bottom, top, near, far){
            if (enter('glOrtho', left, right, bottom, top, near, far))
            {
                const operand = matricesOf().operand;
                multiplyMade(ortho(operand, left, right, bottom, top, near, far), operand);
            }
        },

        /** @param {ArrayLike<number>} v */
        glOrthov(v){
            if (plain() || enter('glOrtho', v[0], v[1], v[2], v[3], v[4], v[5]))
            {
                const operand = matricesOf().operand;
                multiplyMade(ortho(operand, v[0], v[1], v[2], v[3], v[4], v[5]), operand);
            }
        },

        /**
         * @param {number} left
         * @param {number} right
         * @param {number} bottom
         * @param {number} top
         * @param {number} near
         * @param {number} far
         */
        glFrustum(left, right, bottom, top, near, far){
            if (enter('glFrustum', left, right, bottom, top, near, far))
            {
                const operand = matricesOf().operand;
                multiplyMade(frustum(operand, left, right, bottom, top, near, far), operand);
            }
        },

        /** @param {ArrayLike<number>} v */
        glFrustumv(v){
            if (plain() || enter('glFrustum', v[0], v[1], v[2], v[3], v[4], v[5]))
            {
                const operand = matricesOf().operand;
                multiplyMade(frustum(operand, v[0], v[1], v[2], v[3], v[4], v[5]), operand);
            }
        },

        // --- display lists ---

        /** @param {number} count @returns {number} the first name, or zero */
        glGenLists(count){
            if (!enter('glGenLists', count))
            {
                return 0;
            }
            if (count < 0)
            {
                setError(GL.INVALID_VALUE);
                return 0;
            }
            if (count === 0)
            {
                return 0;
            }
            const first = shareGroup.lists.reserveRange(count);
            for (let i = 0; i < count; i++)
            {
                shareGroup.lists.define(first + i, { name: first + i, commands: [], held: [] });
            }
            shareGroup.used = true;
            return first;
        },

        /** @param {number} name @param {number} mode */
        glNewList(name, mode){
            if (!enter('glNewList', name, mode))
            {
                return;
            }
            if (compiling)
            {
                setError(GL.INVALID_OPERATION);
                return;
            }
            if (name === 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            if (mode !== GL.COMPILE && mode !== GL.COMPILE_AND_EXECUTE)
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            compiling = { name, commands: [], held: [] };
            compileMode = mode;
            shareGroup.used = true;
            setValue(GL.LIST_INDEX, name);
            setValue(GL.LIST_MODE, mode);
        },

        glEndList(){
            if (!enter('glEndList'))
            {
                return;
            }
            if (!compiling)
            {
                setError(GL.INVALID_OPERATION);
                return;
            }
            giveBackList(shareGroup.lists.objects.get(compiling.name));
            shareGroup.lists.define(compiling.name, compiling);
            compiling = null;
            setValue(GL.LIST_INDEX, 0);
            setValue(GL.LIST_MODE, 0);
        },

        /** @param {number} name */
        glCallList(name){
            if (enter('glCallList', name))
            {
                callList(name);
            }
        },

        /**
         * @param {number} count
         * @param {readonly number[]} offsets  already read as the type given
         */
        glCallLists(count, offsets){
            if (!enter('glCallLists', count, offsets))
            {
                return;
            }
            if (count < 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            const base = record(GL.LIST_BASE).values[0];
            for (const offset of offsets)
            {
                callList(base + offset);
            }
        },

        /** @param {number} first @param {number} count */
        glDeleteLists(first, count){
            if (!enter('glDeleteLists', first, count))
            {
                return;
            }
            if (count < 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            for (let i = 0; i < count; i++)
            {
                giveBackList(shareGroup.lists.objects.get(first + i));
                shareGroup.lists.remove(first + i);
            }
        },

        /** @param {number} name @returns {number} */
        glIsList(name){
            if (!enter('glIsList', name))
            {
                return GL.FALSE;
            }
            return shareGroup.lists.objects.has(name) ? GL.TRUE : GL.FALSE;
        },

        /** @param {number} base */
        glListBase(base){
            if (enter('glListBase', base))
            {
                setValue(GL.LIST_BASE, base);
            }
        },

        // --- immediate mode ---

        /** @param {number} mode */
        glBegin(mode){
            // Checked before `enter`, which would refuse the call outright:
            // glBegin is the one entry point whose illegality between a
            // glBegin and a glEnd has to be reported by glBegin itself.
            if (primitive)
            {
                setError(GL.INVALID_OPERATION);
                return;
            }
            if (!enter('glBegin', mode))
            {
                return;
            }
            if (!PRIMITIVE_MODES.has(mode))
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            // As a draw by arrays (3.0 section 2.6.1, 3.2 section 2.12.1).
            if (kernel.side.takesMode?.(mode) === false)
            {
                setError(GL.INVALID_OPERATION);
                return;
            }
            if (!kernel.side.drawComplete())
            {
                setError(GL.INVALID_FRAMEBUFFER_OPERATION);
                return;
            }
            if (packs)
            {
                packedPrimitive.mode = mode;
                primitive = packedPrimitive;
                immediateCount = 0;
                immediate?.begin();
                return;
            }
            primitive = { mode, vertices: [] };
        },

        glEnd(){
            if (!enter('glEnd'))
            {
                return;
            }
            if (!primitive)
            {
                setError(GL.INVALID_OPERATION);
                return;
            }
            const finished = primitive;
            primitive = null;
            if (packs)
            {
                drawImmediate(finished.mode);
                return;
            }
            kept?.push(finished);
            draw(finished.mode, finished.vertices);
        },

        /** @param {number} x @param {number} y */
        glVertex2f(x, y){
            context.glVertex4f(x, y, 0, 1);
        },

        /** @param {number} x @param {number} y @param {number} z */
        glVertex3f(x, y, z){
            context.glVertex4f(x, y, z, 1);
        },

        /**
         * @param {number} x
         * @param {number} y
         * @param {number} z
         * @param {number} w
         */
        glVertex4f(x, y, z, w){
            if (enter('glVertex4f', x, y, z, w))
            {
                POSITION[0] = x;
                POSITION[1] = y;
                POSITION[2] = z;
                POSITION[3] = w;
                addVertex(POSITION);
            }
        },

        /**
         * @param {number} red
         * @param {number} green
         * @param {number} blue
         * @param {number} alpha
         */
        glColor4f(red, green, blue, alpha){
            if (enter('glColor4f', red, green, blue, alpha))
            {
                setColour(red, green, blue, alpha);
            }
        },

        /** @param {number} red @param {number} green @param {number} blue */
        glColor3f(red, green, blue){
            if (enter('glColor3f', red, green, blue))
            {
                setColour(red, green, blue, 1);
            }
        },

        /**
         * The byte-valued colour entry points, which take 0..255 where the
         * float ones take 0..1. The state is kept normalised, so the mapping
         * happens here rather than at every reader of GL_CURRENT_COLOR.
         *
         * @param {number} red @param {number} green @param {number} blue
         */
        glColor3ub(red, green, blue){
            context.glColor4ub(red, green, blue, 255);
        },

        /**
         * @param {number} red
         * @param {number} green
         * @param {number} blue
         * @param {number} alpha
         */
        glColor4ub(red, green, blue, alpha){
            if (enter('glColor4ub', red, green, blue, alpha))
            {
                const colour = numbersOf(GL.CURRENT_COLOR, 4);
                colour[0] = red / 255;
                colour[1] = green / 255;
                colour[2] = blue / 255;
                colour[3] = alpha / 255;
            }
        },

        /** @param {number} index */
        glIndexi(index){
            if (enter('glIndexi', index))
            {
                setValue(GL.CURRENT_INDEX, index);
            }
        },

        /** The list forms the command ring makes (`glClearColorv`). @param {ArrayLike<number>} v */
        glVertex4fv(v){
            if ((!compiling && !core) || enter('glVertex4f', v[0], v[1], v[2], v[3]))
            {
                addVertex(v);
            }
        },
        /** @param {ArrayLike<number>} v */
        glColor4fv(v){
            if ((!compiling && !core) || enter('glColor4f', v[0], v[1], v[2], v[3]))
            {
                states.taken(record(GL.CURRENT_COLOR), 4, v);
            }
        },
        /** @param {ArrayLike<number>} v */
        glTexCoord4fv(v){
            if ((!compiling && !core) || enter('glTexCoord4f', v[0], v[1], v[2], v[3]))
            {
                kernel.side.setTexCoord(0, v);
            }
        },
        /** @param {ArrayLike<number>} v */
        glNormal3fv(v){
            if ((!compiling && !core) || enter('glNormal3f', v[0], v[1], v[2]))
            {
                states.taken(record(GL.CURRENT_NORMAL), 3, v);
            }
        },

        /** @param {number} x @param {number} y @param {number} z */
        glNormal3f(x, y, z){
            if (enter('glNormal3f', x, y, z))
            {
                setNormal(x, y, z);
            }
        },

        /** @param {number} s @param {number} t */
        glTexCoord2f(s, t){
            context.glTexCoord4f(s, t, 0, 1);
        },

        /** @param {number} s @param {number} t @param {number} r */
        glTexCoord3f(s, t, r){
            context.glTexCoord4f(s, t, r, 1);
        },

        /**
         * @param {number} s
         * @param {number} t
         * @param {number} r
         * @param {number} q
         */
        glTexCoord4f(s, t, r, q){
            if (enter('glTexCoord4f', s, t, r, q))
            {
                COORDINATES[0] = s;
                COORDINATES[1] = t;
                COORDINATES[2] = r;
                COORDINATES[3] = q;
                kernel.side.setTexCoord(0, COORDINATES);
            }
        },

        /**
         * Recorded and otherwise ignored: an edge flag decides which edges of
         * a polygon are drawn in GL_LINE polygon mode, and this pipeline draws
         * them all.
         *
         * @param {number} flag
         */
        glEdgeFlag(flag){
            enter('glEdgeFlag', flag);
        },

        /**
         * @param {number} x1
         * @param {number} y1
         * @param {number} x2
         * @param {number} y2
         */
        glRectf(x1, y1, x2, y2){
            if (!enter('glRectf', x1, y1, x2, y2))
            {
                return;
            }
            context.glBegin(GL.POLYGON);
            context.glVertex2f(x1, y1);
            context.glVertex2f(x2, y1);
            context.glVertex2f(x2, y2);
            context.glVertex2f(x1, y2);
            context.glEnd();
        },

        // --- the attribute stacks ---

        /** @param {number} mask */
        glPushAttrib(mask){
            if (!enter('glPushAttrib', mask))
            {
                return;
            }
            if (attribStack.length >= ATTRIB_STACK_LIMIT)
            {
                setError(GL.STACK_OVERFLOW);
                return;
            }
            attribStack.push({
                mask,
                values: snapshot(queriesSavedBy(SERVER_BITS, mask)),
                textures: kernel.side.saveServerTextures(mask),
                coordinates: kernel.side.saveCoordinates(mask),
                lighting: kernel.side.saveServerLighting(mask),
                programs: kernel.side.saveServerPrograms(mask),
                // State an installer keeps past the records: indexed state.
                others: (kernel.side.attribSavers ?? []).map(
                    (/** @type {{ save: (mask: number) => any }} */ saver)=>saver.save(mask)),
            });
            setValue(GL.ATTRIB_STACK_DEPTH, attribStack.length);
        },

        glPopAttrib(){
            if (!enter('glPopAttrib'))
            {
                return;
            }
            const saved = attribStack.pop();
            if (!saved)
            {
                setError(GL.STACK_UNDERFLOW);
                return;
            }
            restore(saved.values);
            kernel.side.restoreServerTextures(saved.mask, saved.textures);
            kernel.side.restoreCoordinates(saved.coordinates);
            kernel.side.restoreServerLighting(saved.lighting);
            kernel.side.restoreServerPrograms(saved.programs);
            (kernel.side.attribSavers ?? []).forEach(
                (/** @type {{ restore: (kept: any) => void }} */ saver, /** @type {number} */ k)=>
                    saver.restore(saved.others[k]));
            setValue(GL.ATTRIB_STACK_DEPTH, attribStack.length);
        },

        /**
         * wglCopyContext's first half: the server attribute groups of `mask`
         * as glPushAttrib saves them, for `pasteAttribs` of another context.
         *
         * @param {number} mask
         */
        copyAttribs(mask){
            return {
                mask,
                values: snapshot(queriesSavedBy(SERVER_BITS, mask)),
                textures: kernel.side.saveServerTextures(mask),
                coordinates: kernel.side.saveCoordinates(mask),
                lighting: kernel.side.saveServerLighting(mask),
                programs: kernel.side.saveServerPrograms(mask),
            };
        },

        /**
         * And its second: what `copyAttribs` took, laid onto this context
         * as glPopAttrib restores it.
         *
         * @param {{ mask: number, values: any, textures: any, lighting: any,
         *     programs: any, coordinates: any } | { copyAttribs: (mask: number) => any }} from
         * @param {number} [mask]  when copying directly from another context
         */
        pasteAttribs(from, mask){
            const saved = 'copyAttribs' in from ? from.copyAttribs(mask ?? 0) : from;
            restore(saved.values);
            kernel.side.restoreServerTextures(saved.mask, saved.textures);
            kernel.side.restoreCoordinates(saved.coordinates);
            kernel.side.restoreServerLighting(saved.lighting);
            kernel.side.restoreServerPrograms(saved.programs);
        },

        /** @param {number} mask */
        glPushClientAttrib(mask){
            if (!enter('glPushClientAttrib', mask))
            {
                return;
            }
            if (clientAttribStack.length >= ATTRIB_STACK_LIMIT)
            {
                setError(GL.STACK_OVERFLOW);
                return;
            }
            clientAttribStack.push({
                mask,
                values: snapshot(queriesSavedBy(CLIENT_BITS, mask)),
                arrays: kernel.side.saveClient(mask),
                programs: kernel.side.saveClientPrograms(mask),
            });
            setValue(GL.CLIENT_ATTRIB_STACK_DEPTH, clientAttribStack.length);
        },

        glPopClientAttrib(){
            if (!enter('glPopClientAttrib'))
            {
                return;
            }
            const saved = clientAttribStack.pop();
            if (!saved)
            {
                setError(GL.STACK_UNDERFLOW);
                return;
            }
            restore(saved.values);
            kernel.side.restoreClient(saved.mask, saved.arrays);
            kernel.side.restoreClientPrograms(saved.programs);
            setValue(GL.CLIENT_ATTRIB_STACK_DEPTH, clientAttribStack.length);
        },

        // Exposed for the drawing tests, which set up a scene and want to
        // know what the depth test and the compare functions decided.
        compare,

        /** The matrices where they lie in the run's memory, for a test that reads them there. */
        get matrices(){
            return matricesOf();
        },
    };

    installTextureCalls(context, kernel);
    installLightingCalls(context, kernel);
    installArrayCalls(context, kernel);
    installPixelCalls(context, kernel, gpu
        // cold: one a context
        ? (scene, vertices)=>gpu.draw(context, ()=>scene, GL.TRIANGLE_FAN, vertices)
        : null);
    installLegacyCalls(context, kernel);
    installProgramCalls(context, kernel);
    // Before the vertex array objects: a new one's state holds the bindings too.
    installAttribBindingCalls(context, kernel);
    installShaderCalls(context, kernel);
    installFramebufferCalls(context, kernel);
    installCoreCalls(context, kernel);
    installUniformBufferCalls(context, kernel);
    // Last: a new vertex array object starts from the arrays as the others left them.
    installVertexArrayCalls(context, kernel);
    installIndexedCalls(context, kernel);
    installViewportCalls(context, kernel);
    installLaterCalls(context, kernel);
    installTessellationCalls(context, kernel);
    installComputeCalls(context, kernel, gpu);
    installInterfaceCalls(context, kernel);
    installDebugCalls(context, kernel);
    // A context made for debugging starts with its debug output on (4.3
    // section 20.2).
    if ((version.flags & GL.CONTEXT_FLAG_DEBUG_BIT) !== 0)
    {
        setValue(GL.DEBUG_OUTPUT, 1);
    }
    installSyncCalls(context, kernel);
    installEs2Calls(context, kernel);
    installSpirvCalls(context, kernel);
    installSamplerCalls(context, kernel);
    installQueryCalls(context, kernel);
    installTransformFeedbackCalls(context, kernel);
    // After every other: its calls drive their work.
    installDirectStateCalls(context, kernel);
    const scenes = createSceneBuilder(kernel);
    kernel.side.scene = ()=>scenes.scene();

    /** @param {number} value @returns {number} */
    function clamp01(value){
        return value < 0 ? 0 : value > 1 ? 1 : value;
    }

    /**
     * @param {string} name
     * @param {number} cap
     * @param {number} value
     */
    function setEnabled(name, cap, value){
        if (!enter(name, cap))
        {
            return;
        }
        if (kernel.side.setUnitEnable(cap, value))
        {
            return;
        }
        const entry = state.get(cap);
        // A client array is a client state and is not this call's to set;
        // the specification makes that an enum error, and programs rely on
        // glEnable(GL_VERTEX_ARRAY) failing loudly rather than working.
        if (!entry || entry.kind !== 'bool' || CLIENT_BITS.has(cap))
        {
            setError(GL.INVALID_ENUM);
            return;
        }
        // On the device path every drawable's depth attachment carries a real
        // stencil plane (`gpu.js` `DEPTH_FORMAT`, `depth24plus-stencil8`) and
        // stencil ops are translated to it (`wgsl.js`); only the processor
        // rasteriser has no stencil buffer to test against.
        if (value && cap === GL.STENCIL_TEST && !gpu)
        {
            diverge('the stencil test was enabled and there is no stencil buffer: every'
                + ' fragment passes it, and a program that masks with stencil draws unmasked');
        }
        setValue(cap, value);
        kernel.side.allBuffers?.(cap, entry.values);
    }

    /**
     * @param {string} name
     * @param {number} query
     * @param {number} value
     * @param {boolean} allowed
     */
    function setEnum(name, query, value, allowed){
        if (!enter(name, value))
        {
            return;
        }
        if (!allowed)
        {
            setError(GL.INVALID_ENUM);
            return;
        }
        setValue(query, value);
    }

    /**
     * GL_EXT_stencil_two_side's back face, a record apart from OpenGL 2.0's
     * (`GL_STENCIL_BACK_*`), as a driver with both keeps them: the selector's
     * calls write it alone, and a draw reads it only while two-sided testing
     * is on, OpenGL 2.0's back face otherwise. By `GL_STENCIL_BACK_*` query.
     * ponytail: not saved by glPushAttrib, add when a program pushes it.
     *
     * @type {Map<number, import('./state.js').StateRecord>}
     */
    const extStencilBack = new Map([...STENCIL_FACE_QUERIES.values()].map(query=>
        [query, { ...record(query), values: stateList(record(query).values), counted: null }]));
    kernel.side.extStencilBack = extStencilBack;

    /**
     * `glStencilFunc`/`glStencilOp`/`glStencilMask` write only the active
     * face's record. `glActiveStencilFaceEXT` is a selector, like
     * `glActiveTextureARB`, with no dependence on whether two-sided testing
     * is enabled -- the enable only decides which set the stencil *test*
     * consults. The active face defaults to `GL_FRONT`, so a title that
     * never calls the selector keeps writing the single record it always
     * had.
     *
     * @param {number} frontQuery
     * @param {number} backQuery
     * @param {number} value
     */
    function setStencilFace(frontQuery, backQuery, value){
        if (stencilFace.values[0] === GL.BACK)
        {
            states.one(/** @type {import('./state.js').StateRecord} */ (
                extStencilBack.get(backQuery)), value);
            return;
        }
        // OpenGL 2.0: the one-face calls set both of its faces. The
        // extension's back face is not one of them: a program that set it
        // through the selector and then the front, with two-sided testing
        // still off, keeps the back it set.
        setValue(frontQuery, value);
        setValue(backQuery, value);
    }

    /** @param {string} name @param {number} query @param {number} value */
    function setPositive(name, query, value){
        if (!enter(name, value))
        {
            return;
        }
        if (!(value > 0))
        {
            setError(GL.INVALID_VALUE);
            return;
        }
        setNumber(query, value);
    }

    /**
     * `setPositive` of a list form's one float (`glClearColorv`).
     *
     * @param {string} name @param {number} query @param {ArrayLike<number>} v
     */
    function setPositiveIn(name, query, v){
        if (plain() && v[0] > 0)
        {
            setNumber(query, v[0]);
            return;
        }
        setPositive(name, query, v[0]);
    }

    /**
     * @param {string} name
     * @param {number} query
     * @param {number} x
     * @param {number} y
     * @param {number} width
     * @param {number} height
     * @returns {boolean} whether the box was taken
     */
    function setBox(name, query, x, y, width, height){
        if (!enter(name, x, y, width, height))
        {
            return false;
        }
        if (width < 0 || height < 0)
        {
            setError(GL.INVALID_VALUE, ` of ${width} by ${height}`);
            return false;
        }
        setFour(query, x, y, width, height);
        return true;
    }

    /**
     * @param {string} name @param {number} query @param {number} mode
     * @returns {boolean} whether the mode was taken
     */
    function setBuffer(name, query, mode){
        if (!enter(name, mode))
        {
            return false;
        }
        if (!BUFFERS.has(mode))
        {
            setError(GL.INVALID_ENUM);
            return false;
        }
        const doubleBuffered = record(GL.DOUBLEBUFFER).values[0] !== 0;
        if ((mode === GL.BACK || mode === GL.BACK_LEFT) && !doubleBuffered
            || mode === GL.AUX0 || mode === GL.FRONT_RIGHT || mode === GL.BACK_RIGHT
            || mode === GL.RIGHT)
        {
            // Naming a buffer the format does not have is an operation error.
            setError(GL.INVALID_OPERATION);
            return false;
        }
        setValue(query, mode);
        return true;
    }

    /**
     * The current matrix multiplied by `m` on the right, where it lies.
     *
     * @param {ArrayLike<number>} m
     */
    function multiplyIn(m){
        const matrices = matricesOf();
        const stack = currentStack();
        settle(matrices, stack, multiply(stack.current, m, matrices.product));
    }

    /**
     * A projection `made` multiplied in, or an invalid value where its
     * arguments describe none.
     *
     * @param {boolean} made @param {Float64Array} m
     */
    function multiplyMade(made, m){
        if (made)
        {
            multiplyIn(m);
        }
        else
        {
            setError(GL.INVALID_VALUE);
        }
    }

    /** @param {number} name */
    function callList(name){
        const list = shareGroup.lists.objects.get(name);
        if (!list || listNesting >= 64)
        {
            // Calling a name that is not a list is defined to be ignored, not
            // to fail: programs call a range they only partly built. A list
            // that calls itself is cut at the nesting limit.
            return;
        }
        listNesting++;
        for (const command of list.commands)
        {
            // Applied: a spread makes the list again in Safari's engine.
            /** @type {any} */ (context)[command.call].apply(context, command.args);
        }
        listNesting--;
    }

    /** @returns {readonly number[]} the unindexed scissor box */
    function scissorRecord(){
        return record(GL.SCISSOR_BOX).values;
    }

    /**
     * @param {number} [test]  the scissor test, the unindexed one's unless given
     * @param {readonly number[]} [box]  the box, likewise
     * @param {import('./raster.js').Box} [into]  filled and answered: a scene's own box
     * @returns {import('./raster.js').Box} what the scissor test leaves
     */
    function scissorBox(test = record(GL.SCISSOR_TEST).values[0], box = scissorRecord(),
        into = { x0: 0, y0: 0, x1: 0, y1: 0 })
    {
        const target = kernel.side.drawTarget?.();
        if (test === 0)
        {
            into.x0 = 0;
            into.y0 = 0;
            into.x1 = target ? target.width : framebuffer.width;
            into.y1 = target ? target.height : framebuffer.height;
            return into;
        }
        // A framebuffer object's rows run up from its first, as GL's window coordinates
        // do: the box is taken as it stands. GL measures the box from the bottom-left
        // corner of the drawable and the framebuffer's row zero is its top one, so for the
        // window the two y bounds swap as well as move.
        into.x0 = box[0];
        into.x1 = box[0] + box[2];
        into.y0 = target ? box[1] : framebuffer.height - (box[1] + box[3]);
        into.y1 = target ? box[1] + box[3] : framebuffer.height - box[1];
        return into;
    }

    /** @returns {any} the current attributes, as a vertex with no position */
    function currentVertex(){
        const side = kernel.side;
        return {
            position: [0, 0, 0, 1],
            color: [...record(GL.CURRENT_COLOR).values],
            secondary: [...record(GL.CURRENT_SECONDARY_COLOR).values],
            normal: [...record(GL.CURRENT_NORMAL).values],
            texCoord: [...side.texCoords[0]],
            texCoords: side.texCoords.map((/** @type {number[]} */ coords)=>[...coords]),
            fogCoord: record(GL.CURRENT_FOG_COORDINATE).values[0],
        };
    }

    /** glVertex's and glTexCoord's own lists of what they were given one by one. */
    const POSITION = new Float64Array(4);
    const COORDINATES = new Float64Array(4);
    /**
     * A vertex of the primitive being given, with the current attributes. Outside a
     * primitive the call has no effect and is not an error, which is what lets a program
     * guard its own loop badly and still run.
     *
     * @param {ArrayLike<number>} position  read before this returns
     */
    const addVertex = position=>{
        if (!primitive)
        {
            return;
        }
        if (!packs)
        {
            const vertex = currentVertex();
            vertex.position = [position[0], position[1], position[2], position[3]];
            primitive.vertices.push(vertex);
            return;
        }
        immediateCount++;
        if (gpu?.drawImmediate !== null)
        {
            immediate ??= createImmediate(holding('gl/immediate'));
            immediate.vertex(position, record(GL.CURRENT_COLOR).values,
                record(GL.CURRENT_SECONDARY_COLOR).values, record(GL.CURRENT_NORMAL).values,
                record(GL.CURRENT_FOG_COORDINATE).values, kernel.side.texCoords);
        }
    };

    /** A list of floats none of which is a value yet. @param {number} length */
    const notYet = length=>new Float64Array(length).fill(NaN);
    /**
     * What `currentAttributes` hands out, the context's own, and its texture coordinates'
     * count of changes when it copied them.
     *
     * @type {{ color: Float64Array, secondary: Float64Array, normal: Float64Array,
     *     texCoords: Float64Array[], fogCoord: Float64Array, version: number }}
     */
    const keptCurrent = { color: notYet(4), secondary: notYet(4), normal: notYet(3),
        texCoords: [], fogCoord: notYet(1), version: 0 };
    let keptTexCoordsVersion = -1;
    /** Raised by each write of the others, and what it was when they were copied. */
    const currentMoved = new Mark();
    let keptMoved = -1;
    /**
     * In a typed list from the start: read from lists of two kinds, a float is a number made.
     *
     * @param {number} query @param {number} length
     */
    const currentRecord = (query, length)=>{
        const counted = states.counted(record(query), currentMoved);
        states.typedOf(counted, length);
        return counted;
    };
    const currents = { color: currentRecord(GL.CURRENT_COLOR, 4),
        secondary: currentRecord(GL.CURRENT_SECONDARY_COLOR, 4),
        normal: currentRecord(GL.CURRENT_NORMAL, 3),
        fogCoord: currentRecord(GL.CURRENT_FOG_COORDINATE, 1) };

    /** @param {Float64Array} own @param {ArrayLike<number>} values @returns {number} 1 where they differed */
    const copyChanged = (own, values)=>{
        let changed = 0;
        for (let k = 0; k < values.length; k++)
        {
            const value = values[k];
            if (own[k] !== value)
            {
                own[k] = value;
                changed = 1;
            }
        }
        return changed;
    };

    /**
     * The current attributes for a draw's state: a record and lists of the context's own,
     * written over where a value moved and its `version` raised, which a reader compares.
     *
     * @returns {Readonly<typeof keptCurrent>}
     */
    function currentAttributes(){
        const now = keptCurrent;
        const { texCoords, texCoordsVersion } = kernel.side;
        if (keptMoved === currentMoved.version && keptTexCoordsVersion === texCoordsVersion)
        {
            return now;
        }
        keptMoved = currentMoved.version;
        let changed = copyChanged(now.color, currents.color.values)
            | copyChanged(now.secondary, currents.secondary.values)
            | copyChanged(now.normal, currents.normal.values);
        if (keptTexCoordsVersion !== texCoordsVersion)
        {
            keptTexCoordsVersion = texCoordsVersion;
            for (let unit = 0; unit < texCoords.length; unit++)
            {
                changed |= copyChanged(now.texCoords[unit] ??= notYet(4), texCoords[unit]);
            }
        }
        changed |= copyChanged(now.fogCoord, currents.fogCoord.values);
        if (changed !== 0)
        {
            now.version++;
        }
        return now;
    }

    /**
     * A primitive assembled by a draw call rather than glBegin. Recorded
     * into a list with its vertices already dereferenced, which is what the
     * specification says a compiled glDrawArrays holds.
     *
     * @param {number} mode
     * @param {any[]} vertices
     */
    /**
     * @param {number} mode @param {any[]} vertices
     * @param {string} [assembled]  why the vertices were assembled here rather
     *     than handed over as arrays: what the renderer counts
     *     (`noteAssembled`), so a program whose draws all take this road shows
     */
    function drawVertices(mode, vertices, assembled = 'immediate'){
        if (enter('drawVertices', mode, vertices))
        {
            kept?.push({ mode, vertices });
            draw(mode, vertices, assembled);
        }
    }

    /** What glEnd draws where the vertices were packed as they came. @param {number} mode */
    function drawImmediate(mode){
        if (!kernel.side.drawComplete())
        {
            setError(GL.INVALID_FRAMEBUFFER_OPERATION);
            return;
        }
        if (immediateCount === 0)
        {
            return;
        }
        if (attached)
        {
            gpu?.noteAssembled?.('immediate', immediateCount);
            if (immediate)
            {
                gpu?.drawImmediate(context, scenes.scene, mode, immediate.pieces, immediate.count);
            }
        }
        immediate?.end();
    }

    /**
     * A draw of vertices assembled here. On a device they go as they are, with
     * their own colours and normals: the device's vertex stage lights them, as
     * it lights a draw by arrays (`wgsl.js` lightingFunction).
     *
     * @param {number} mode
     * @param {any[]} vertices
     * @param {string} [assembled]  why they were assembled here (`drawVertices`)
     */
    function draw(mode, vertices, assembled = 'immediate'){
        if (!kernel.side.drawComplete())
        {
            setError(GL.INVALID_FRAMEBUFFER_OPERATION);
            return;
        }
        if (vertices.length === 0)
        {
            return;
        }
        if (gpu)
        {
            if (attached)
            {
                gpu.noteAssembled?.(assembled, vertices.length);
                gpu.draw(context, scenes.scene, mode, vertices);
            }
            return;
        }
        if (framebuffer.width === 0)
        {
            return;
        }
        if (kernel.side.drawTarget())
        {
            diverge('a draw into a framebuffer object went to the window: the processor'
                + ' path draws only there');
        }
        if (programActive())
        {
            // The processor rasteriser is the fixed pipeline; a program stage
            // exists only as a shader, so there is nothing here to run it.
            lose('a program was enabled and bound, and the processor path draws nothing'
                + ' under it: the program stages run only on a device');
            return;
        }
        if (!raster)
        {
            // The scene is what a device draw reads too, so a run without the
            // rasteriser still pays for the state a draw depends on.
            scenes.scene();
            return;
        }
        scenes.draw(mode, vertices);
    }

    /**
     * Whether a loaded program is enabled and bound, which is when a draw
     * belongs to the program pipeline rather than the fixed one.
     */
    function programActive(){
        if (kernel.side.glslExecutable())
        {
            return true;
        }
        const programs = kernel.side.programs;
        if (!programs)
        {
            return false;
        }
        const active = (/** @type {number} */ target)=>
            record(target).values[0] !== 0 && programs.boundProgram(target)?.parsed != null;
        return active(GL.VERTEX_PROGRAM_ARB) || active(GL.FRAGMENT_PROGRAM_ARB);
    }

    /** @returns {import('./matrix.js').MatrixStack} */
    function currentStack(){
        const matrices = matricesOf();
        // The two a program selects nearly always, without a lookup by name.
        if (matrixMode === GL.MODELVIEW)
        {
            return matrices.modelview;
        }
        if (matrixMode === GL.PROJECTION)
        {
            return matrices.projection;
        }
        return matrices.texture[kernel.side.activeUnit()];
    }

    /**
     * @param {number[]} queries
     * @returns {Map<number, number[]>}
     */
    function snapshot(queries){
        return new Map(queries.map(query=>[query, [...record(query).values]]));
    }

    /** @param {Map<number, number[]>} values */
    function restore(values){
        for (const [query, saved] of values)
        {
            states.list(record(query), stateList(saved));
        }
        matrixMode = record(GL.MATRIX_MODE).values[0];
    }

    // A list replays a drawVertices as a call on the context.
    /** @type {any} */ (context).drawVertices = drawVertices;

    return context;
}

/**
 * The GL entry points this implementation exports directly: everything on
 * the context that a program links against rather than obtains through
 * wglGetProcAddress.
 *
 * Derived from the context rather than written out beside it, because the two
 * would drift and the consequence of drift is silent: wglGetProcAddress must
 * return null for every one of these, and a name that leaked out of this set
 * would be answered with a pointer that programs then use to decide an
 * extension is present.
 */
export const CORE_FUNCTIONS = Object.freeze(new Set(
    Object.keys(createGlContext())
        .filter(name=>name.startsWith('gl') && !EXTENSION_FUNCTIONS.has(name))));
