/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * OPENGL32.dll: the entry points, and how a guest dword becomes an argument.
 *
 * **Every export is declared, whether or not it does anything.** These are
 * stdcall functions and the callee cleans the stack, so a name we do not
 * declare is bound to a stub that pops nothing and returns the caller's stack
 * pointer several words short. The program does not fail there: it fails much
 * later, somewhere with nothing to say about the cause. A stub that pops the
 * right number of bytes is a call that did nothing; a stub that pops the wrong
 * number is a process that is already lost. That is why `ARGUMENT_WORDS` below
 * lists the whole of OpenGL 1.1, all of WGL and every extension function this
 * implementation answers, and why the number beside each group is the
 * specification rather than a guess.
 *
 * Two things about that count are easy to get wrong and are the reason it is
 * written out per function rather than derived from anything:
 *
 * - **A GLdouble is two words.** `glVertex3d` takes six, not three, and
 *   `glOrtho` takes twelve. Deriving the count from a JavaScript function's
 *   parameter list gets every one of these wrong.
 * - **The argument list is the C one, not ours.** `SetPixelFormat` takes a
 *   descriptor pointer it never reads, and `glGenTextures` takes a count and
 *   an out-pointer where the implementation here answers with an array.
 *
 * Arguments arrive as raw dwords. A GLfloat is the bits of one, a GLdouble the
 * bits of two, and a pointer is an address in guest memory -- so the handlers
 * below decode rather than take what they were handed, and a handler that
 * forgets is a call that reads an integer as a colour. The typed variants of
 * one call (`glColor3ub`, `glColor4iv`, ...) all decode into the one form the
 * context implements, with the integer types mapped onto 0..1 where the
 * specification says a colour or a normal is normalised and left alone where
 * it says a coordinate is not.
 *
 * What is not implemented is answered with zero, and each call is a loss
 * (`divergence(api, detail, 'loss')`): zero reads as failure under every
 * convention a GL entry point uses at once, and the report counts which of
 * them a program actually wanted.
 */

import { glslPrograms } from './context-glsl.js';
import { keptLooks, localKeep } from './kept-ranges.js';
import { PASSED, playRing } from './commands.js';
import { ownBytes } from './objects.js';
import { GL, PFD, WGL, WIN32_ERROR } from './constants.js';
import {
    EXTENSION_WORDS, GL_EXTENSIONS, GL_VERSIONS, PENDING_VERSION_FUNCTIONS,
    UNANNOUNCED_FUNCTIONS, WGL_EXTENSIONS,
} from './extensions.js';
import { laterEntryPoints } from './exports-later.js';
import { legacyEntryPoints } from './exports-legacy.js';
import { SYNC } from './context-sync.js';
import {
    choosePixelFormat, choosePixelFormatsARB, decodePixelFormat, encodePixelFormat,
    formatAttribute, PIXEL_FORMATS, PIXELFORMATDESCRIPTOR, readPixelFormatDescriptor,
} from './pixelformat.js';
import { GL_SIGNATURES } from './registry.js';
import { createWgl } from './wgl.js';
import { createPresentQueue, createRaster, PRESENT_INTERVAL_IMMEDIATE } from '../seam/raster.js';
import { refreshOf } from '../../win32/user32/display.js';
import { createOpenglRoot } from './root.js';
import { debugEntryPoints } from './exports-debug.js';
import { compressedDigest, compressedDigests, imageDigests, imageTimes, keptImages,
    pixelDigests } from './texel-digests.js';
import { imageBytes, unpackImage } from './texture.js';
import { packImage } from './context-pixels.js';
import { ringReads } from '../remote/ring-reads.js';
import { createCommandReader, placeCommandRing, pointThread } from '../seam/shadow.js';
import { COMMAND_SLACK, DEVICE_RING_BYTES, GL_BLOCK, GL_BOUND, GL_DEBUG_CALLBACK, GL_NO_ERROR_KEPT,
    GL_DOUBT, GL_POINTERS, GL_PROOFS, GL_READER, GL_RECORD_BYTES, GL_REPEATS, SHADOW
} from '../seam/block.js';
import { verifyWords } from './block-words.js';
import { keepStore } from '../seam/routines/proof.js';
import { createDrawsLeft, isDraw } from './draws-left.js';
import { createDoubts } from './doubts.js';
import { ASKS, PROOF_BYTES } from './proofs.js';
import { READS_STORES } from './context-arrays.js';
import { labelAt } from '../internal/guest-text.js';
import { toBase64 } from '../../../system/base64.js';
import { sourceAt } from '../internal/guest-span.js';
import { sizedList } from '../internal/sized-list.js';
import { wholeAddress } from '../../../system/address.js';
import { utf8 } from '../../../system/text.js';

/** A page: the block and the ring each take pages of their own. */
const RING_PAGE = 4096;
/**
 * A call's answer once its context's full recording is on the queue. Apart from the handler,
 * as whatever else is of the module here: JavaScriptCore gives a function whose closure catches
 * anything a scope at every call, reached or not.
 *
 * @param {Promise<any>} sent @param {number | Promise<number>} answered
 */
const onceSent = (sent, answered)=>sent.then(()=>answered, ()=>answered);

/** What `storesAsked` answers with no context. @type {number[]} */
const NO_STORES = [];
/** @typedef {ReturnType<typeof createCommandReader>} CommandReader */

/** What a context that does not say its arrays' pointers has in the block: none known. */
const NO_POINTERS = new Int32Array(GL_POINTERS.COUNT * GL_POINTERS.WORDS);
/** A block's words from `GL_BLOCK` to the last of `GL_POINTERS`, for a context to take over. */
const TAKEN = new Int32Array((GL_POINTERS.AT - GL_BLOCK.ARRAY_BUFFER) / 4
    + GL_POINTERS.COUNT * GL_POINTERS.WORDS);
/** `GL_REPEATS.STAMP` as it is written. */
const STAMP = new Int32Array(1);
/** Whether the context's messages are shown to a callback, on its way into a block. */
const HEARD = new Int32Array(1);
const CLEAR = new Int32Array(1);
/** The most of a shader's source string read to its terminator. */
const SOURCE_LIMIT = 4 * 1024 * 1024;
/** How many calls into the host one timed call stands for (`ringMs`, `callMs`). */
const TIMED_EVERY = 16;

/**
 * Every core export of OPENGL32.dll, grouped by how many stack words it
 * takes.
 *
 * Grouping rather than listing `name: count` pairs is deliberate: a
 * transcription slip inside a group is a name in the wrong group, which reads
 * as odd, where a slip in a pair reads as an ordinary number.
 *
 * @type {Readonly<Record<number, readonly string[]>>}
 */
const CORE_WORDS = Object.freeze({
    0: [
        'glEnd', 'glEndList', 'glFinish', 'glFlush', 'glGetError', 'glInitNames',
        'glLoadIdentity', 'glPopAttrib', 'glPopClientAttrib', 'glPopMatrix', 'glPopName',
        'glPushMatrix', 'wglGetCurrentContext', 'wglGetCurrentDC',
    ],
    1: [
        'glArrayElement', 'glBegin', 'glCallList', 'glClear', 'glClearIndex', 'glClearStencil',
        'glColor3bv', 'glColor3dv', 'glColor3fv', 'glColor3iv', 'glColor3sv', 'glColor3ubv',
        'glColor3uiv', 'glColor3usv', 'glColor4bv', 'glColor4dv', 'glColor4fv', 'glColor4iv',
        'glColor4sv', 'glColor4ubv', 'glColor4uiv', 'glColor4usv', 'glCullFace', 'glDepthFunc',
        'glDepthMask', 'glDisable', 'glDisableClientState', 'glDrawBuffer', 'glEdgeFlag',
        'glEdgeFlagv', 'glEnable', 'glEnableClientState', 'glEvalCoord1dv', 'glEvalCoord1f',
        'glEvalCoord1fv', 'glEvalCoord2dv', 'glEvalCoord2fv', 'glEvalPoint1', 'glFrontFace',
        'glGenLists', 'glGetPolygonStipple', 'glGetString', 'glIndexMask', 'glIndexdv',
        'glIndexf', 'glIndexfv', 'glIndexi', 'glIndexiv', 'glIndexs', 'glIndexsv', 'glIndexub',
        'glIndexubv', 'glIsEnabled', 'glIsList', 'glIsTexture', 'glLineWidth', 'glListBase',
        'glLoadMatrixd', 'glLoadMatrixf', 'glLoadName', 'glLogicOp', 'glMatrixMode',
        'glMultMatrixd', 'glMultMatrixf', 'glNormal3bv', 'glNormal3dv', 'glNormal3fv',
        'glNormal3iv', 'glNormal3sv', 'glPassThrough', 'glPointSize', 'glPolygonStipple',
        'glPushAttrib', 'glPushClientAttrib', 'glPushName', 'glRasterPos2dv', 'glRasterPos2fv',
        'glRasterPos2iv', 'glRasterPos2sv', 'glRasterPos3dv', 'glRasterPos3fv', 'glRasterPos3iv',
        'glRasterPos3sv', 'glRasterPos4dv', 'glRasterPos4fv', 'glRasterPos4iv', 'glRasterPos4sv',
        'glReadBuffer', 'glRenderMode', 'glShadeModel', 'glStencilMask', 'glTexCoord1dv',
        'glTexCoord1f', 'glTexCoord1fv', 'glTexCoord1i', 'glTexCoord1iv', 'glTexCoord1s',
        'glTexCoord1sv', 'glTexCoord2dv', 'glTexCoord2fv', 'glTexCoord2iv', 'glTexCoord2sv',
        'glTexCoord3dv', 'glTexCoord3fv', 'glTexCoord3iv', 'glTexCoord3sv', 'glTexCoord4dv',
        'glTexCoord4fv', 'glTexCoord4iv', 'glTexCoord4sv', 'glVertex2dv', 'glVertex2fv',
        'glVertex2iv', 'glVertex2sv', 'glVertex3dv', 'glVertex3fv', 'glVertex3iv', 'glVertex3sv',
        'glVertex4dv', 'glVertex4fv', 'glVertex4iv', 'glVertex4sv', 'wglCreateContext',
        'wglDeleteContext', 'wglGetPixelFormat', 'wglGetProcAddress', 'wglSwapBuffers',
    ],
    2: [
        'glAccum', 'glAlphaFunc', 'glBindTexture', 'glBlendFunc', 'glClearDepth', 'glClipPlane',
        'glColorMaterial', 'glDeleteLists', 'glDeleteTextures', 'glEdgeFlagPointer',
        'glEvalCoord1d', 'glEvalCoord2f', 'glEvalPoint2', 'glFogf', 'glFogfv', 'glFogi',
        'glFogiv', 'glGenTextures', 'glGetBooleanv', 'glGetClipPlane', 'glGetDoublev',
        'glGetFloatv', 'glGetIntegerv', 'glGetPixelMapfv', 'glGetPixelMapuiv',
        'glGetPixelMapusv', 'glGetPointerv', 'glHint', 'glIndexd', 'glLightModelf',
        'glLightModelfv', 'glLightModeli', 'glLightModeliv', 'glLineStipple', 'glNewList',
        'glPixelStoref', 'glPixelStorei', 'glPixelTransferf', 'glPixelTransferi', 'glPixelZoom',
        'glPolygonMode', 'glPolygonOffset', 'glRasterPos2f', 'glRasterPos2i', 'glRasterPos2s',
        'glRectdv', 'glRectfv', 'glRectiv', 'glRectsv', 'glSelectBuffer', 'glTexCoord1d',
        'glTexCoord2f', 'glTexCoord2i', 'glTexCoord2s', 'glVertex2f', 'glVertex2i', 'glVertex2s',
        'wglChoosePixelFormat', 'wglCreateLayerContext', 'wglMakeCurrent', 'wglShareLists',
        'wglSwapLayerBuffers', 'wglSwapMultipleBuffers',
    ],
    3: [
        'glAreTexturesResident', 'glCallLists', 'glColor3b', 'glColor3f', 'glColor3i',
        'glColor3s', 'glColor3ub', 'glColor3ui', 'glColor3us', 'glDrawArrays', 'glEvalMesh1',
        'glFeedbackBuffer', 'glGetLightfv', 'glGetLightiv', 'glGetMapdv', 'glGetMapfv',
        'glGetMapiv', 'glGetMaterialfv', 'glGetMaterialiv', 'glGetTexEnvfv', 'glGetTexEnviv',
        'glGetTexGendv', 'glGetTexGenfv', 'glGetTexGeniv', 'glGetTexParameterfv',
        'glGetTexParameteriv', 'glIndexPointer', 'glInterleavedArrays', 'glLightf', 'glLightfv',
        'glLighti', 'glLightiv', 'glMapGrid1f', 'glMaterialf', 'glMaterialfv', 'glMateriali',
        'glMaterialiv', 'glNormal3b', 'glNormal3f', 'glNormal3i', 'glNormal3s',
        'glNormalPointer', 'glPixelMapfv', 'glPixelMapuiv', 'glPixelMapusv',
        'glPrioritizeTextures', 'glRasterPos3f', 'glRasterPos3i', 'glRasterPos3s', 'glScalef',
        'glStencilFunc', 'glStencilOp', 'glTexCoord3f', 'glTexCoord3i', 'glTexCoord3s',
        'glTexEnvf', 'glTexEnvfv', 'glTexEnvi', 'glTexEnviv', 'glTexGendv', 'glTexGenf',
        'glTexGenfv', 'glTexGeni', 'glTexGeniv', 'glTexParameterf', 'glTexParameterfv',
        'glTexParameteri', 'glTexParameteriv', 'glTranslatef', 'glVertex3f', 'glVertex3i',
        'glVertex3s', 'wglCopyContext', 'wglRealizeLayerPalette', 'wglSetPixelFormat',
    ],
    4: [
        'glClearAccum', 'glClearColor', 'glColor4b', 'glColor4f', 'glColor4i', 'glColor4s',
        'glColor4ub', 'glColor4ui', 'glColor4us', 'glColorMask', 'glColorPointer',
        'glDepthRange', 'glDrawElements', 'glEvalCoord2d', 'glGetTexLevelParameterfv',
        'glGetTexLevelParameteriv', 'glRasterPos2d', 'glRasterPos4f', 'glRasterPos4i',
        'glRasterPos4s', 'glRectf', 'glRecti', 'glRects', 'glRotatef', 'glScissor',
        'glTexCoord2d', 'glTexCoord4f', 'glTexCoord4i', 'glTexCoord4s', 'glTexCoordPointer',
        'glTexGend', 'glVertex2d', 'glVertex4f', 'glVertex4i', 'glVertex4s', 'glVertexPointer',
        'glViewport', 'wglDescribePixelFormat', 'wglUseFontBitmapsA', 'wglUseFontBitmapsW',
    ],
    5: [
        'glCopyPixels', 'glDrawPixels', 'glEvalMesh2', 'glGetTexImage', 'glMapGrid1d',
        'wglDescribeLayerPlane', 'wglGetLayerPaletteEntries', 'wglSetLayerPaletteEntries',
    ],
    6: [
        'glColor3d', 'glCopyTexSubImage1D', 'glMap1f', 'glMapGrid2f', 'glNormal3d',
        'glRasterPos3d', 'glScaled', 'glTexCoord3d', 'glTranslated', 'glVertex3d',
    ],
    7: ['glBitmap', 'glCopyTexImage1D', 'glReadPixels', 'glTexSubImage1D'],
    8: [
        'glColor4d', 'glCopyTexImage2D', 'glCopyTexSubImage2D', 'glMap1d', 'glRasterPos4d',
        'glRectd', 'glRotated', 'glTexCoord4d', 'glTexImage1D', 'glVertex4d',
        'wglUseFontOutlinesA', 'wglUseFontOutlinesW',
    ],
    9: ['glTexImage2D', 'glTexSubImage2D'],
    10: ['glMap2f', 'glMapGrid2d'],
    12: ['glFrustum', 'glOrtho'],
    14: ['glMap2d'],
});

/**
 * The whole export table: the core above and the extension functions, which
 * a program reaches through wglGetProcAddress but which live in the same
 * module because a module is the only thing with addresses.
 *
 * @type {Readonly<Record<number, readonly string[]>>}
 */
export const ARGUMENT_WORDS = Object.freeze(Object.fromEntries(
    [...new Set([...Object.keys(CORE_WORDS), ...Object.keys(EXTENSION_WORDS)])]
        .map(words=>[words, [
            ...(CORE_WORDS[Number(words)] ?? []),
            ...(EXTENSION_WORDS[Number(words)] ?? []),
        ]])));

/**
 * WGL's functions as `registry.js` has OpenGL's, `return:arguments`, a letter each, from
 * wingdi.h's prototypes and the WGL extensions': Khronos' registry of OpenGL has none.
 *
 * @type {Readonly<Record<string, string>>}
 */
const WGL_SIGNATURES = Object.freeze({
    wglBindTexImageARB: 'i:ii',
    wglChoosePixelFormat: 'i:ip',
    wglChoosePixelFormatARB: 'i:ippipp',
    wglCopyContext: 'i:iii',
    wglCreateContext: 'i:i',
    wglCreateContextAttribsARB: 'i:iip',
    wglCreateLayerContext: 'i:ii',
    wglCreatePbufferARB: 'i:iiiip',
    wglDeleteContext: 'i:i',
    wglDescribeLayerPlane: 'i:iiiip',
    wglDescribePixelFormat: 'i:iiip',
    wglDestroyPbufferARB: 'i:i',
    wglGetCurrentContext: 'i:',
    wglGetCurrentDC: 'i:',
    wglGetCurrentReadDCARB: 'i:',
    wglGetExtensionsStringARB: 'p:i',
    wglGetExtensionsStringEXT: 'p:',
    wglGetLayerPaletteEntries: 'i:iiiip',
    wglGetPbufferDCARB: 'i:i',
    wglGetPixelFormat: 'i:i',
    wglGetPixelFormatAttribfvARB: 'i:iiiipp',
    wglGetPixelFormatAttribivARB: 'i:iiiipp',
    wglGetProcAddress: 'p:p',
    wglGetSwapIntervalEXT: 'i:',
    wglMakeContextCurrentARB: 'i:iii',
    wglMakeCurrent: 'i:ii',
    wglQueryPbufferARB: 'i:iip',
    wglRealizeLayerPalette: 'i:iii',
    wglReleasePbufferDCARB: 'i:ii',
    wglReleaseTexImageARB: 'i:ii',
    wglSetLayerPaletteEntries: 'i:iiiip',
    wglSetPbufferAttribARB: 'i:ip',
    wglSetPixelFormat: 'i:iip',
    wglShareLists: 'i:ii',
    wglSwapBuffers: 'i:i',
    wglSwapIntervalEXT: 'i:i',
    wglSwapLayerBuffers: 'i:ii',
    wglSwapMultipleBuffers: 'i:ip',
    wglUseFontBitmapsA: 'i:iiii',
    wglUseFontBitmapsW: 'i:iiii',
    wglUseFontOutlinesA: 'i:iiiiffip',
    wglUseFontOutlinesW: 'i:iiiiffip',
});

/** A type of the kind each letter of a signature stands for (`registry.js`). */
const LETTER_TYPES = /** @type {Record<string, string>} */ ({ i: 'GLint', f: 'GLfloat',
    d: 'GLdouble', l: 'GLuint64', p: 'void *', z: 'size_t', v: 'void' });

/**
 * An export's declaration, as every other library's is written: the registry says its types by
 * their width alone, so one of 32 bits stands as a GLint whatever its name there.
 *
 * @param {string} name
 */
export function declarationOf(name){
    const signature = GL_SIGNATURES[name] ?? WGL_SIGNATURES[name];
    if (signature === undefined)
    {
        throw new Error(`opengl: ${name} has no signature`);
    }
    const [back, letters] = signature.split(':');
    return `${LETTER_TYPES[back]} ${name}(${
        [...letters].map(letter=>LETTER_TYPES[letter]).join(', ')})`;
}

/** Where the handles this layer hands out start. Nothing else mints these. */
const HANDLE_BASE = 0x0e000000;

/** Scratch for reinterpreting words as the floating-point values they carry. */
const bits = new DataView(new ArrayBuffer(8));

/**
 * A GLboolean argument: one byte on the stack, whatever the caller pushed
 * beside it. A compiler passes the result of a comparison in a byte register
 * and pushes the whole register, so the word above the byte is what happened
 * to be there -- 0x100 arrives for FALSE, and reading the word says TRUE.
 *
 * @param {number} word
 * @returns {number} 0 or 1
 */
function asBoolean(word){
    return (word & 0xff) !== 0 ? 1 : 0;
}

/** @param {number} word @returns {number} */
function asFloat(word){
    bits.setUint32(0, word >>> 0, true);
    return bits.getFloat32(0, true);
}

/** @param {number} low @param {number} high @returns {number} */
function asDouble(low, high){
    bits.setUint32(0, low >>> 0, true);
    bits.setUint32(4, high >>> 0, true);
    return bits.getFloat64(0, true);
}

/**
 * How each GL type's word decodes: to a number `x` as it stands, and to the normalised 0..1
 * form a colour or a normal takes, `(2x + 1) / onto` for a signed type, `x / onto` for one
 * that is not.
 *
 * @type {Record<string, { words: number, bytes: number,
 *        read: (view: DataView, at: number) => number, signed?: boolean, onto: number }>}
 */
const TYPES = {
    f: { words: 1, bytes: 4, read: (v, at)=>v.getFloat32(at, true), onto: 1 },
    d: { words: 2, bytes: 8, read: (v, at)=>v.getFloat64(at, true), onto: 1 },
    b: { words: 1, bytes: 1, read: (v, at)=>v.getInt8(at), signed: true, onto: 255 },
    ub: { words: 1, bytes: 1, read: (v, at)=>v.getUint8(at), onto: 255 },
    s: { words: 1, bytes: 2, read: (v, at)=>v.getInt16(at, true), signed: true, onto: 65535 },
    us: { words: 1, bytes: 2, read: (v, at)=>v.getUint16(at, true), onto: 65535 },
    i: { words: 1, bytes: 4, read: (v, at)=>v.getInt32(at, true), signed: true,
        onto: 4294967295 },
    ui: { words: 1, bytes: 4, read: (v, at)=>v.getUint32(at, true), onto: 4294967295 },
};

/** A value of a type onto 0..1. @param {string} type @param {number} x */
const normalisedOf = (type, x)=>(TYPES[type].signed ? 2 * x + 1 : x) / TYPES[type].onto;

/**
 * The components of the call being made, which the context reads before it returns: a list,
 * as a fraction handed over by itself is made on the heap, four a vertex.
 */
const COMPONENTS = new Float64Array(4);
const WORDS = new Uint32Array(2);
const AS_FLOAT = new Float32Array(WORDS.buffer);
const AS_DOUBLE = new Float64Array(WORDS.buffer);

/**
 * The first `count` of the components, normalised if asked, and the defaults after them.
 *
 * @param {number} count @param {string} type @param {boolean} normalised
 * @param {readonly number[]} defaults
 */
const completed = (count, type, normalised, defaults)=>{
    for (let k = 0; k < 4; k++)
    {
        if (k >= count)
        {
            COMPONENTS[k] = defaults[k];
        }
        else if (normalised && TYPES[type].onto !== 1)
        {
            COMPONENTS[k] = normalisedOf(type, COMPONENTS[k]);
        }
    }
    return COMPONENTS;
};

/** `count` components from a call's words, `from` on. @param {number[]} args @param {number} from @param {number} count @param {string} type */
const takeWords = (args, from, count, type)=>{
    const decode = DECODE[type];
    for (let k = 0; k < count; k++)
    {
        if (type === 'f')
        {
            WORDS[0] = args[from + k];
            COMPONENTS[k] = AS_FLOAT[0];
        }
        else if (type === 'd')
        {
            WORDS[0] = args[from + 2 * k];
            WORDS[1] = args[from + 2 * k + 1];
            COMPONENTS[k] = AS_DOUBLE[0];
        }
        else
        {
            COMPONENTS[k] = decode(args, from + k);
        }
    }
};

/** What a form short of four components leaves out. */
const UNGIVEN = [0, 0, 0, 1];

/** The same from a list. @param {ArrayLike<number>} list @param {number} count */
const takeList = (list, count)=>{
    for (let k = 0; k < count; k++)
    {
        COMPONENTS[k] = list[k];
    }
};

/**
 * Read each complete component directly. Only the word straddling a
 * boundary needs the shared eight-byte conversion scratch.
 *
 * @param {{ spec: (typeof TYPES)[string], values: number[] }} result
 * @param {number} offset @param {Uint8Array} part
 */
function readComponents(result, offset, part){
    const { spec, values } = result;
    const size = spec.bytes;
    let i = 0;
    let index = Math.floor(offset / size);
    if (offset % size)
    {
        let byte = offset % size;
        while (byte < size && i < part.length)
        {
            bits.setUint8(byte++, part[i++]);
        }
        if (byte === size)
        {
            values[index++] = spec.read(bits, 0);
        }
    }
    const view = new DataView(part.buffer, part.byteOffset, part.byteLength);
    while (i + size <= part.length)
    {
        values[index++] = spec.read(view, i);
        i += size;
    }
    for (let byte = 0; i < part.length; i++)
    {
        bits.setUint8(byte++, part[i]);
    }
    return result;
}

/**
 * The value an immediate argument of each type carries, read from the words
 * at `at`. A word argument is reinterpreted as the type's width and
 * signedness; a double is two words. An entry point picks its decoder when it
 * is bound, so a call decodes without asking which type it is.
 *
 * @type {Record<string, (words: number[], at: number) => number>}
 */
const DECODE = {
    f: (words, at)=>asFloat(words[at]),
    d: (words, at)=>asDouble(words[at], words[at + 1]),
    b: (words, at)=>(words[at] << 24) >> 24,
    ub: (words, at)=>words[at] & 0xff,
    s: (words, at)=>(words[at] << 16) >> 16,
    us: (words, at)=>words[at] & 0xffff,
    i: (words, at)=>words[at] | 0,
    ui: (words, at)=>words[at] >>> 0,
};

/**
 * The pixel types glCallLists can index with, and their width.
 *
 * @type {Map<number, string>}
 */
const LIST_TYPES = new Map([
    [GL.BYTE, 'b'], [GL.UNSIGNED_BYTE, 'ub'], [GL.SHORT, 's'], [GL.UNSIGNED_SHORT, 'us'],
    [GL.INT, 'i'], [GL.UNSIGNED_INT, 'ui'], [GL.FLOAT, 'f'],
]);

/**
 * @typedef {Object} OpenglServices
 * @property {import('../../../system/port.js').Port} guest
 * @property {(address: number, length: number) => void} [unpinRun]  lets go of one placed
 * @property {import('../remote/read-back.js').Outside} [outsideFrames]  how a wait for the graphics
 *     worker is made
 * @property {() => WebAssembly.Memory | null} [ringMemory]  the memory the RAM is a part of
 * @property {(address: number, length: number) => number} [placedRun]  where a span
 *     lies whole in the shared RAM, or -1 (the frame table's place)
 * @property {() => Uint8Array | null} [sharedMemory]  the RAM over shared memory, byte 0
 *     at address 0: a context's command ring read where it lies
 * @property {() => { width: number, height: number }} [screen]
 *           How big a drawable is, when nothing better can be asked.
 * @property {(hdc: number) => import('./wgl.js').DrawableInfo | null} [describeDrawable]
 *           What a device context names. Absent in a build with no GDI behind
 *           it, and then every non-null handle is its own drawable the size of
 *           the screen -- which is right for the one window a program of this
 *           era opens and wrong as soon as it opens two.
 * @property {(hdc: number) => import('./wgl-bitmap.js').BitmapSurface | null} [bitmapSurface]
 *           The bitmap a memory DC has selected, which a context made on that DC
 *           draws into (`wgl-bitmap.js`).
 * @property {(width: number, height: number) => number} [createPbufferDc]
 *           A GDI DC for a pbuffer of this size (WGL_ARB_pbuffer), which
 *           `describeDrawable` names; absent, the pbuffers' DCs are WGL's own.
 * @property {(hdc: number) => void} [deleteDc]  a pbuffer's DC gone with it
 * @property {(window: number) => boolean} [windowLives]  whether a window is one still
 * @property {() => void} [presented]  Told of every frame a program swaps.
 * @property {() => number} [currentThread]
 * @property {() => number} [currentTeb]
 * @property {(listener: (thread: { id: number, teb: number }) => void) => void} [onThreadEnd]
 *           `listener` told of each thread that ends, its TEB still there
 * @property {(teb: number) => boolean} [threadStands]  whether the thread of a TEB runs nowhere
 *     now and stands inside no routine of the ring's; not given, any may run
 *           The calling thread's TEB, where the routines of the command ring
 *           find the block of the context current on it. Absent, every call
 *           is a trap.
 * @property {(code: number) => void} [setLastError]
 * @property {{ allocate: (bytes: number) => number, free?: (address: number) => void }} [scratch]
 *           Guest memory, for what must live there: the strings glGetString
 *           answers with, the frame SwapBuffers presents, a mapped buffer.
 * @property {(surface: import('../webgpu/internal/presenter.js').Picture,
 *     window?: number, exclusive?: boolean,
 *     maker?: import('../seam/present-window.js').Maker) => void} [present]
 *     A swap presents guest pixels or the context handle of an already queued frame.
 * @property {(name: string) => number} [exportAddress]
 *           The guest address of one of this library's own exports. It is
 *           what wglGetProcAddress answers with, and without it no extension
 *           is advertised: a name in the extension string whose entry point
 *           cannot be handed out is a crash a program cannot see coming.
 * @property {(api: string, detail: string, severity?: 'loss') => void} [divergence]
 * @property {(call: { entry: number, args: number[] }) => Promise<number>} [callGuest]
 *     a call into the program's code on the calling thread: the debug callback (4.3)
 *           Where a call that was accepted but not honoured is reported.
 * @property {() => any} [backend]
 *           The rendering backend, reached when the first context is made.
 *           With one, every context draws on the device; without, on the
 *           processor -- which is what a headless build does.
 * @property {(descriptor: any) => any} [createSampler]
 * @property {import('./root.js').OpenglRootServices['createRenderer']} [createRenderer]
 *           What the device samples textures with; needed alongside `backend`.
 * @property {import('../webgpu/internal/latency.js').FrameQueued} [frameQueued]
 *           Told of every frame a swap queues on the device; what it answers
 *           is what the swap waits on before it answers the program. Absent,
 *           a swap never waits.
 * @property {boolean} [verifyBlock]
 *           Hold what the routines keep in a context's block against the context at each call
 *           into the host, and say where they differ: for a run under observation.
 * @property {boolean} [dumpDraws]
 *           Describe every draw of the last frame in the diagnostics: a
 *           per-draw account is a thing only the assembling caller decides it
 *           wants, and it costs a line and a uniform print per draw.
 * @property {number} [dumpEvery]  The same for every this-many-th frame (`gpu.js`).
 * @property {number} [maxDraws]
 *           Stop each frame after this many draws, for bisecting which one
 *           painted a region.
 * @property {string | null} [skipTexture]
 *           Comma-separated texture ids whose draws are dropped, so two runs
 *           differ by those draws and nothing else.
 * @property {string | null} [probeTexture]
 *           A texture id whose draws are read around: the colour target
 *           before and after each one, on that draw's dump line.
 * @property {boolean} [digestTexels]
 *           Every upload digested for the diagnostics (`texel-digests.js`).
 * @property {number[]} [keepImages]
 *           Indices of uncompressed uploads whose texels the diagnostics carry.
 * @property {boolean} [compressedTextures]
 * @property {boolean} [astcTextures]
 * @property {import('./root.js').OpenglRootServices['watchWrites']} [watchWrites]  the
 *     engine's write watch: a remote root lends a client range a draw reads again only
 *     once it is written (`kept-ranges.js`)
 * @property {(name: string, length: number) => import('../../cache/scratch.js').Held} [holds]
 *     memory held in the run's cache for an object's life, on a root drawn on this thread
 * @property {import('./matrix.js').MatrixRun} [run]  the run's memory, where the contexts'
 *     matrices are placed (`OpenglRootServices.run`)
 * @property {import('./root.js').OpenglRootServices['keepsVertices']} [keepsVertices]
 * @property {import('./gpu.js').GpuServices['texelCache']} [texelCache]  the names in the
 *     run's cache a root drawn on this thread keeps its texels under
 *           The device has `texture-compression-bc`: an S3TC texture whose
 *           every level kept its blocks uploads them as blocks instead of
 *           the four-to-eight-times-larger texels the context decoded.
 * @property {() => number} [now]
 *           The clock the display's blanks run on: the guest's.
 * @property {(deadline: number, result: any) => any} [waitUntil]
 *           Stops the calling thread until `deadline` on that clock and answers
 *           `result` then; without it a swap answers at once.
 * @property {boolean} [keepDraws]  the renderer's (`GpuServices`)
 * @property {boolean} [raster]
 *           `false` leaves primitives drawn on the processor unrasterised, so a
 *           run without a device measures everything but the rasteriser.
 * @property {(factory: typeof createOpenglRoot,
 *             services: import('./root.js').OpenglRootServices) => any} [remote]
 *           Makes the root elsewhere: its contexts keep their state here and
 *           draw in the graphics worker, whose frames come back to be shown.
 */

/** The D3DPRESENT_INTERVAL_ value (`createPresentQueue`) of a swap interval of one to four blanks. */
const SWAP_TO_PRESENT_INTERVAL = [0, 1, 2, 4, 8];

/** A context handle that names none. */
const ERROR_INVALID_HANDLE = 6;

/**
 * How many bytes a name of glCallLists' GL_2_BYTES, GL_3_BYTES or GL_4_BYTES
 * takes (0x1407 to 0x1409: two to four), or 0 for any other type.
 *
 * @param {number} type
 */
export function byteRunWidth(type){
    return type >= GL.TWO_BYTES && type <= GL.FOUR_BYTES ? type - GL.TWO_BYTES + 2 : 0;
}

/**
 * glCallLists' names given as runs of bytes, each run big-endian: the first
 * byte the highest.
 *
 * @param {Uint8Array} bytes @param {number} width @param {number} count
 * @returns {number[]}
 */
export function byteRunNames(bytes, width, count){
    return appendNames({ width, names: [], value: 0 }, 0,
        bytes.subarray(0, Math.max(0, count) * width)).names;
}

/**
 * A display-list name can have its high bytes on the previous page.
 * @param {{ width: number, names: number[], value: number }} run
 * @param {number} offset @param {Uint8Array} part
 */
function appendNames(run, offset, part){
    for (let i = 0; i < part.length; i++)
    {
        run.value = run.value * 256 + part[i];
        if ((offset + i + 1) % run.width === 0)
        {
            run.names.push(run.value);
            run.value = 0;
        }
    }
    return run;
}

/**
 * What wglGetProcAddress hands out though nothing reported names it, when it
 * is implemented: the later versions' functions and the unreported
 * extensions' (decision A111).
 */
const UNANNOUNCED = new Set([...PENDING_VERSION_FUNCTIONS, ...UNANNOUNCED_FUNCTIONS]);

/**
 * @param {OpenglServices} services
 */
export function createOpengl(services){
    const { guest } = services;
    for (const index of services.keepImages ?? [])
    {
        keptImages.at.add(index);
    }
    const screen = services.screen ?? (()=>({ width: 640, height: 480 }));
    const describeDrawable = services.describeDrawable ?? (
        /** @param {number} hdc @returns {import('./wgl.js').DrawableInfo | null} */
        hdc=>((hdc >>> 0) === 0
            ? null
            : { key: `hdc:${hdc >>> 0}`, width: screen().width, height: screen().height }));
    const exportAddress = services.exportAddress ?? null;

    /** @type {import('./root.js').OpenglRootServices} */
    const rootServices = {
        run: services.run,
        guest,
        allocate: services.scratch?.allocate,
        free: services.scratch?.free,
        backend: services.backend,
        createSampler: services.createSampler,
        createRenderer: services.createRenderer,
        frameQueued: services.frameQueued,
        divergence: (detail, severity)=>services.divergence?.('OpenGL', detail, severity),
        raster: services.raster,
        compressedTextures: services.compressedTextures,
        astcTextures: services.astcTextures,
        texelCache: services.texelCache,
        holds: services.holds,
        watchWrites: services.watchWrites,
        // A remote root's sides make their own (`remote/opengl.js`).
        keep: guest && !services.remote ? localKeep(guest, services.watchWrites) : undefined,
        dumpDraws: services.dumpDraws,
        dumpEvery: services.dumpEvery,
        maxDraws: services.maxDraws,
        keepDraws: services.keepDraws,
        keepsVertices: services.keepsVertices,
        skipTexture: services.skipTexture,
        probeTexture: services.probeTexture,
        // An image is kept by its index among those digested.
        digestTexels: services.digestTexels || (services.keepImages ?? []).length > 0,
    };
    // A context draws on a device -- here or in the graphics worker -- when
    // there is one, and on the processor otherwise.
    const onDevice = services.remote !== undefined
        || (services.backend !== undefined && services.createSampler !== undefined);
    const root = services.remote
        ? services.remote(createOpenglRoot, rootServices)
        : createOpenglRoot(rootServices);
    /** Whether a context was made, and with it the renderer. */
    let madeContext = false;

    const wgl = createWgl({
        gdi: { describeDrawable, bitmapSurface: services.bitmapSurface,
            createPbufferDc: services.createPbufferDc, deleteDc: services.deleteDc,
            windowLives: services.windowLives },
        drawableGone: key=>{
            swapIntervals.delete(key);
            if (madeContext)
            {
                root.ForgetDrawable(key);
            }
        },
        currentThread: services.currentThread ?? (()=>0),
        setLastError: services.setLastError,
        memory: {
            guest,
            allocate: services.scratch?.allocate,
            free: services.scratch?.free,
        },
        // No way to hand out an address, no extension: the string and the
        // lookup are one promise, and both are kept or neither is.
        extensions: exportAddress ? { ...GL_EXTENSIONS, ...GL_VERSIONS, ...WGL_EXTENSIONS } : {},
        divergence: (/** @type {string} */ detail, /** @type {'loss' | undefined} */ severity)=>
            services.divergence?.('OpenGL', detail, severity),
        createContext: options=>{
            madeContext = true;
            return root.CreateContext(options);
        },
        unannounced: name=>UNANNOUNCED.has(name) && implemented[name] !== undefined,
    });

    /** @type {Map<number, any>} guest handle -> the context it names */
    const contexts = new Map();
    /** @type {Map<any, number>} and back, so the same context keeps one handle */
    const handles = new Map();
    let nextHandle = HANDLE_BASE;

    /** @type {Map<string, number>} a GL string -> where it was put in guest memory */
    const strings = new Map();
    /** Where a swapped frame is copied to, allocated when one first is. */
    let frameAddress = 0;
    let frameBytes = 0;
    /**
     * Each window's swap interval, by its drawable's key: WGL_EXT_swap_control
     * sets the current DC's window's, which every context on it reads and no
     * other window shares (Wine's opengl32 test_swap_control). One is the
     * default.
     *
     * @type {Map<string, number>}
     */
    const swapIntervals = new Map();
    /** The display's blanks on the guest's clock, which a swap interval counts. */
    const clock = services.now ?? (()=>performance.now());
    const raster = createRaster({ now: clock, refresh: ()=>refreshOf(/** @type {{ refresh?: number }} */ (screen())),
        height: ()=>screen().height });
    const presents = createPresentQueue(raster, services.waitUntil);
    /**
     * A swap's answer once its frame has room among those waiting for their
     * blanks (`createPresentQueue`): an interval of n shows it n blanks after
     * the frame before (WGL_EXT_swap_control; one unless set), so a program
     * drawing faster than the display is held to its rate rather than drawing
     * frames nobody sees - a loading screen drawn as fast as it could be took
     * the process's own executor from the thread loading behind it. Zero shows
     * it at once.
     *
     * @param {import('./wgl.js').DrawableInfo} drawable
     * @param {number | Promise<number>} answer  the swap's @param {number} at  when it was made
     */
    const paced = (drawable, answer, at)=>{
        const interval = swapIntervals.get(drawable.key) ?? 1;
        return presents.held(answer, at, interval <= 0 ? PRESENT_INTERVAL_IMMEDIATE
            : SWAP_TO_PRESENT_INTERVAL[Math.min(interval, 4)]);
    };
    /** @returns {string | null} the current DC's drawable's key */
    const currentDrawableKey = ()=>{
        const hdc = wgl.wglGetCurrentDC();
        return current() && hdc !== 0 ? describeDrawable(hdc)?.key ?? null : null;
    };

    /** @param {any} context @returns {number} */
    const handleFor = context=>{
        const existing = handles.get(context);
        if (existing !== undefined)
        {
            return existing;
        }
        const handle = nextHandle;
        nextHandle += 4;
        handles.set(context, handle);
        contexts.set(handle, context);
        return handle;
    };

    /** The context a call is made in after a wait, whichever thread runs then. */
    let acting = /** @type {any} */ (null);
    // Scoped to the synchronous getter invocation after the worker replied.
    let storeReply = /** @type {{id:number, bytes:Uint8Array} | null} */ (null);
    /** @returns {any | null} the calling thread's context */
    const current = ()=>acting ?? wgl.wglGetCurrentContext();

    /**
     * Each context's command ring (`commands.js`): a block the routines find through the TEB of
     * the thread it is current on, and the host's reader of what they wrote; none without guest
     * memory to make one in. `since` is `keptLooks` when the ring was last read: what the reader
     * finds next was written after it (`playRing`). `parameters` is how many had been written
     * then, and `stamp` what the routines keep them under (`GL_REPEATS`).
     *
     * @type {WeakMap<any, import('./doubts.js').Doubted & { span: number, since: number,
     *     pointers: Int32Array, reader: CommandReader, parameters: number, stamp: number }>}
     */
    const rings = new WeakMap();
    let blockAt = 0;
    /** The context whose own thread is having its ring played, by a call into the host. */
    let settling = /** @type {any} */ (null);
    /**
     * Whether a context's block says what its ring's end does, though no call of its thread's is
     * being made: a thread that runs nowhere and stands inside no routine is between two calls.
     *
     * @param {any} context
     */
    const stands = context=>services.threadStands?.(tebsOf.get(context) ?? 0) === true;
    /** What the routines say of errors, settled here (`doubts.js`). */
    const doubts = createDoubts({ guest, divergence: services.divergence });
    /** Calls the rings carried past the bridge, every context's. */
    let ringCalls = 0;
    /**
     * Of those, the elements draws whose copied indices were found unwritten and named by
     * address, the copy handed or kept, and those found written since (`playRing`).
     */
    const ringIndices = { kept: 0, handed: 0, written: 0 };
    /** Of the ring's calls, those of runs in no doubt: played without what is `PASSED`. */
    let ringLeft = 0;
    /** And of these, the ones of runs whose binds and pointers were left out too. */
    let ringUnbound = 0;
    const drawsLeft = createDrawsLeft(guest);
    /** A block's words where its reader has them by address alone, copied by each. */
    const COPIED = { words: new Int32Array(SHADOW.SIZE >> 2), at: 0 };
    /** @param {number} block */
    const copied = block=>{
        guest.i32s(block, COPIED.words.length, COPIED.words);
        return COPIED;
    };
    /** The calls that wrote a parameter what it held, of rings gone, and how often what the
     * routines kept of them was made unknown (`GL_REPEATS`). */
    let repeatsLeft = 0;
    let repeatsForgotten = 0;
    /** The TEB each context's block was written into, while it is current. @type {Map<any, number>} */
    const tebsOf = new Map();
    /** What `drainRings` asks for and how many it played, for `drainFull`. */
    const turnDrain = { least: 0, played: 0 };
    /** @param {number} _teb @param {any} context */
    const drainFull = (_teb, context)=>{
        if ((rings.get(context)?.reader.waiting() ?? 0) >= turnDrain.least)
        {
            drainFor(context);
            turnDrain.played++;
        }
    };
    /** @param {any} context */
    const ringOf = context=>{
        const made = rings.get(context);
        if (made || !services.scratch || !services.currentTeb)
        {
            return made ?? null;
        }
        // As Direct3D's: the worker is in the round before while the program writes the next.
        const ringBytes = DEVICE_RING_BYTES * (ringReads.place && services.remote ? 2 : 1);
        const span = services.scratch.allocate(
            GL_PROOFS + PROOF_BYTES + ringBytes + 2 * RING_PAGE);
        if (span === 0)
        {
            return null;
        }
        // Pages of their own: the routines write them on every call.
        const block = ((span + RING_PAGE - 1) & ~(RING_PAGE - 1)) >>> 0;
        const ring = block + GL_PROOFS + PROOF_BYTES;
        services.guest.fill(block, 0, GL_PROOFS + PROOF_BYTES);
        placeCommandRing(block, ring, services.guest, ringBytes);
        const reader = createCommandReader({
            block, ring, guest: services.guest, bytes: ringBytes,
            slack: GL_RECORD_BYTES + COMMAND_SLACK,
            shared: services.sharedMemory, placedRun: services.placedRun,
            unpinRun: services.unpinRun, ringMemory: services.ringMemory, marks: GL_READER,
            farRead: ringReads.on && Boolean(services.remote),
            take: records=>{
                // With no doubt no call of the run is an error: those whose effect is known
                // here by other means are the drawing side's alone.
                // The in-thread renderer also enters through services.remote.
                // Its WASM decoder executes every bind and pointer in order.
                const left = !services.remote || 'takeRing' in context || entry.reader.doubted()
                    || context.listOpen ? null
                    : settling === context || stands(context) ? PASSED.bound : PASSED.unread;
                const calls = playRing(context, records, entry.since, ringIndices, left);
                if (left === PASSED.bound)
                {
                    ringUnbound += calls;
                    const words = entry.reader.blockInPlace();
                    if (words)
                    {
                        context.takeBound(words.words, words.at + GL_BLOCK.ARRAY_BUFFER / 4,
                            entry.pointers);
                    }
                    else
                    {
                        guest.i32s(block + GL_BLOCK.ARRAY_BUFFER, TAKEN.length, TAKEN);
                        context.takeBound(TAKEN, 0, entry.pointers);
                    }
                }
                else
                {
                    // The run made its pointer calls: what was taken before is not what is there.
                    entry.pointers.fill(0);
                }
                // Those of the run are what the routines kept.
                entry.parameters = context.parametersWritten;
                ringLeft += left ? calls : 0;
                ringCalls += calls;
                return calls;
            },
            refuse: detail=>services.divergence?.('OpenGL', detail),
        });
        // A direct device may pin individual frames if the whole span is split.
        if ('attachRing' in context)
        {
            context.attachRing(reader, services, ring, ringBytes);
        }
        const entry = { span, block, reader, parameters: 0, stamp: 1, since: 0,
            epoch: 1, proved: false,
            unsure: false, wrong: true, failed: 0,
            pointers: new Int32Array(GL_POINTERS.COUNT * GL_POINTERS.WORDS) };
        guest.set32(block + GL_DOUBT.EPOCH, entry.epoch);
        guest.set32(block + GL_REPEATS.STAMP, GL_REPEATS.NONE);
        rings.set(context, entry);
        blockAt = block;
        return entry;
    };
    /** Those of the contexts' rings there are. */
    const leftNow = ()=>{
        let left = 0;
        for (const context of contexts.values())
        {
            const ring = rings.get(context);
            left += ring ? guest.u32(ring.block + GL_REPEATS.LEFT) : 0;
        }
        return left;
    };
    /**
     * Makes the calls the calling thread's context has waiting in its ring,
     * before any other call reaches it: every entry point that is not a
     * routine, a swap, and whoever draws through the context directly.
     *
     * The rings of the contexts that share its objects and are current on
     * other threads are played first. A change one of those threads made to
     * a texture or a buffer object was made before this call, and a program
     * that hands the objects over by its own means -- an event, a flag --
     * with no glFlush between reads it here as it would have read it made at
     * once. A record another thread has not finished writing is not whole,
     * and its reader stops before it.
     */
    const drain = ()=>{
        const context = current();
        if (context)
        {
            const own = rings.get(context);
            // One a call of the host's left (`publishSources` counts it): the run's is its own.
            own && takeError(own, context);
            const calls = ringCalls;
            settling = context;
            try
            {
                drainFor(context);
            }
            finally
            {
                settling = null;
            }
            if (own)
            {
                doubts.settle(own, takenOff(context), ringCalls !== calls,
                    context.errorCause());
                if (services.verifyBlock && !own.wrong && !context.listOpen)
                {
                    verifyWords(guest, own.block, context,
                        detail=>services.divergence?.('OpenGL', detail, 'loss'));
                }
            }
        }
    };
    /** The error on a context, taken off it; the side that draws is told. @param {any} context */
    const takenOff = context=>{
        const error = context.takeError();
        if (error !== GL.NO_ERROR)
        {
            context.raised?.(error);
        }
        return error;
    };
    /**
     * An error on the context taken over by its ring's doubts, so that a later one is seen.
     *
     * @param {import('./doubts.js').Doubted} ring @param {any} context
     */
    const takeError = (ring, context)=>{
        const error = takenOff(context);
        if (error !== GL.NO_ERROR)
        {
            doubts.failure(ring, error, context.errorCause());
        }
    };
    /**
     * `drain` for a context current on any thread. What the routines doubt is not settled: the
     * thread may stand inside one, its doubt raised and its call not written yet.
     *
     * @param {any} context
     */
    const drainFor = context=>{
        // One context current is every call's case: walking the map makes an iterator a call.
        if (tebsOf.size > (tebsOf.has(context) ? 1 : 0))
        {
            for (const other of tebsOf.keys())
            {
                if (other !== context && other.shareGroup === context.shareGroup)
                {
                    readRing(other);
                }
            }
        }
        readRing(context);
    };
    /**
     * Empties what the routines proved for the calling thread's context and those that share
     * its objects, after a call of the host's (`HARMLESS`).
     *
     * @param {string} why
     */
    const unprove = why=>{
        const context = current();
        const own = context && rings.get(context);
        if (own && doubts.images(why))
        {
            // What hangs on a framebuffer's images or a level's size alone (`IMAGES`).
            const at = own.block + GL_DOUBT.BUFFERS;
            guest.set32(at, (guest.u32(at) + 1) >>> 0);
        }
        else if (own)
        {
            doubts.empty(own, why);
        }
        if (context && tebsOf.size > 1)
        {
            for (const other of tebsOf.keys())
            {
                const ring = rings.get(other);
                if (ring && ring !== own && other.shareGroup === context.shareGroup)
                {
                    // Its thread may be keeping more just now.
                    ring.proved = true;
                    doubts.empty(ring, why);
                }
            }
        }
    };
    /** @param {any} context  whose ring is played, by a call of its thread or of another's */
    const readRing = context=>{
        const ring = rings.get(context);
        if (ring)
        {
            const since = keptLooks();
            ring.reader.take();
            ring.since = since;
            if (context !== settling && context.errorFlag > 0)
            {
                // Taken off at its thread's next call, which another run may come before: the
                // side that draws raised it too, and is told now that it is the program's.
                context.raised?.(context.errorFlag);
            }
        }
    };
    /**
     * Writes a run of a block's words, those that differ: the routines keep most of them as the
     * context has them, and a write through the memory makes a number of its address.
     *
     * @param {{ block: number, reader: CommandReader }} ring
     * @param {number} byte  of the block @param {ArrayLike<number>} values
     */
    const writeChanged = ({ block, reader }, byte, values)=>{
        const words = reader.blockInPlace();
        if (!words)
        {
            guest.set32s(block + byte, values);
            return;
        }
        const from = words.at + (byte >>> 2);
        for (let k = 0; k < values.length; k++)
        {
            if (words.words[from + k] !== (values[k] | 0))
            {
                guest.set32(block + byte + k * 4, values[k]);
            }
        }
    };
    /**
     * Writes what a draw's routine checks (`GL_BLOCK`) into the block of the
     * calling thread's context as the context holds it, after each entry into
     * the host: the routines keep it only for the calls they take.
     */
    const publishSources = (stand = false)=>{
        const context = current();
        const ring = context ? rings.get(context) : undefined;
        if (ring !== undefined)
        {
            writeChanged(ring, GL_BLOCK.ARRAY_BUFFER, context.drawSources);
            if (!stand || ring.wrong)
            {
                writeChanged(ring, GL_BOUND.ACTIVE_UNIT, context.boundWords);
                // Said by the context's own arrays now: what a routine keeps next is new.
                const pointers = context.pointerWords ?? NO_POINTERS;
                writeChanged(ring, GL_POINTERS.AT, pointers);
                ring.pointers.set(pointers);
            }
            HEARD[0] = context.debugHeard ? 1 : 0;
            writeChanged(ring, GL_DEBUG_CALLBACK, HEARD);
            stampRepeats(ring, context);
            ring.wrong = false;
            takeError(ring, context);
            // As `errorUnread` has it: a context whose errors another thread finds says none.
            CLEAR[0] = context.errorFlag === GL.NO_ERROR && ring.failed === GL.NO_ERROR ? 1 : 0;
            writeChanged(ring, GL_NO_ERROR_KEPT, CLEAR);
        }
        else if (context?.errorFlag > 0)
        {
            // With no ring it stays where glGetError asks it. One in Rust here has no flag.
            context.raised?.(context.errorFlag);
        }
    };
    /**
     * Makes unknown what the routines keep of the parameters where one was written since the ring
     * was read, by another road than theirs, or the block may have named a program not bound; and
     * has them keep nothing while a list is open. The ring is played: what it held is settled.
     *
     * @param {{ block: number, parameters: number, stamp: number, wrong: boolean,
     *     reader: CommandReader }} ring
     * @param {any} context
     */
    const stampRepeats = (ring, context)=>{
        const written = context.parametersWritten;
        if (ring.wrong || written !== ring.parameters)
        {
            ring.parameters = written;
            ring.stamp++;
            repeatsForgotten++;
        }
        STAMP[0] = context.listOpen ? GL_REPEATS.NONE : ring.stamp;
        writeChanged(ring, GL_REPEATS.STAMP, STAMP);
    };
    /**
     * Tells the calling thread's routines which block to write: the one of
     * the context now current on it, or none.
     *
     * @param {any} context
     */
    const pointRoutines = context=>{
        const teb = services.currentTeb?.() ?? 0;
        if (teb === 0)
        {
            return;
        }
        for (const [other, at] of tebsOf)
        {
            if (at === teb)
            {
                tebsOf.delete(other);
            }
        }
        const ring = context ? ringOf(context) : null;
        if (!pointThread(guest, teb, ring?.block ?? 0))
        {
            services.divergence?.('OpenGL', 'a context\'s block has no command ring for its'
                + ' thread\'s routines: each of its calls enters the engine');
        }
        if (context && ring)
        {
            tebsOf.set(context, teb);
            ring.wrong = true;
        }
        noteShared();
    };
    /**
     * Tells each context current on a thread whether another with its objects is, whose ring may
     * change what is kept of them. Where that changes, what was kept is proved no more.
     */
    const noteShared = ()=>{
        for (const context of tebsOf.keys())
        {
            const ring = rings.get(context);
            const shared = [...tebsOf.keys()].some(other=>other !== context
                && other.shareGroup === context.shareGroup) ? 1 : 0;
            if (ring && guest.u32(ring.block + GL_DOUBT.SHARED) !== shared)
            {
                // What another wrote of a program both have is not in this one's table.
                guest.set32(ring.block + GL_REPEATS.STAMP, GL_REPEATS.NONE);
                ring.wrong = true;
                guest.set32(ring.block + GL_DOUBT.SHARED, shared);
                ring.proved = true;
                doubts.empty(ring, 'objects shared or not');
            }
        }
    };

    /**
     * `count` values of one type, read from guest memory: a view rather
     * than a copy, because every one of these is consumed before the handler
     * returns, and floats straight into the array through the port's
     * `f32s`. The result is always a fresh array -- a
     * caller that keeps it (`glDeleteBuffersARB(readTyped('ui', ...))`) still gets
     * one nothing else writes.
     *
     * @param {string} type
     * @param {number} address
     * @param {number} count
     * @returns {number[]}
     */
    const readTyped = (type, address, count)=>{
        const base = wholeAddress(address);
        const values = /** @type {number[]} */ (new Array(count));
        if (type === 'f' && count > 0)
        {
            return guest.f32s(base, count, values);
        }
        const spec = TYPES[type];
        guest.foldBytes(base, count * spec.bytes, readComponents, { spec, values });
        return values;
    };

    /**
     * Where an answer's words are encoded before they are copied out. Asking
     * a small typed array for its buffer, as a `DataView` over it does, moves
     * its elements out of V8's heap into a store of their own -- several
     * times what the encoding costs -- so the words are encoded once here and
     * the copy the guest is handed is a plain slice.
     */
    let answerBytes = new Uint8Array(128);
    let answerDataView = new DataView(answerBytes.buffer);
    /** @param {number} length @returns {DataView} a view of at least `length` bytes */
    const answerView = length=>{
        if (length > answerBytes.length)
        {
            answerBytes = new Uint8Array(length);
            answerDataView = new DataView(answerBytes.buffer);
        }
        return answerDataView;
    };

    /** A reused run of floats and the words under them. @param {number} count */
    const floatRoom = count=>{
        const floats = new Float32Array(count);
        return { floats, words: new Int32Array(floats.buffer) };
    };
    const parameterRoom = floatRoom(4);
    const matrixRoom = floatRoom(16);

    /**
     * A fixed-count float vector -- a program parameter (4) or a matrix (16)
     * -- decoded into the scratch it is always asked for, reused on every
     * call: no window, no copy, no per-call array. Read as words, so that a NaN
     * keeps its bits on every engine. The context copies what it needs (`env.set`, the matrix
     * stack's `settle`) before the next call overwrites it; `enter`'s
     * display-list capture snapshots it too, for a call recorded rather than
     * run now.
     *
     * @param {number} address @param {ReturnType<typeof floatRoom>} room
     * @param {number} [count]
     * @returns {Float32Array}
     */
    const readF32Vector = (address, room, count = room.words.length)=>{
        guest.i32s(wholeAddress(address), count, room.words);
        return room.floats;
    };

    /** Where the `*v` forms below decode their one to four components. */
    const vectorRoom = floatRoom(4);
    const vectorValues = new Float64Array(4);
    /** @type {Record<string, (address: number) => number>} */
    const scalar = {
        b: guest.i8, ub: guest.u8, s: guest.i16, us: guest.u16,
        i: guest.i32, ui: guest.u32, d: guest.f64,
    };

    /**
     * The reader of one type's `*v` form -- `glColor4ubv`, `glVertex3fv` --
     * chosen when the entry point is bound: up to four components decoded
     * into a scratch reused on every call, which the caller consumes before
     * it returns, handing the context scalars rather than the scratch. A
     * float vector is read as its words. The rest are read
     * directly by the scalar accessor chosen once for each form.
     *
     * @param {string} type
     * @returns {(address: number, count: number) => ArrayLike<number>}
     */
    const vectorReader = type=>{
        if (type === 'f')
        {
            return (address, count)=>readF32Vector(address, vectorRoom, count);
        }
        const read = scalar[type];
        const stride = TYPES[type].bytes;
        return (address, count)=>{
            const base = wholeAddress(address);
            for (let index = 0; index < count; index++)
            {
                vectorValues[index] = read(base + index * stride);
            }
            return vectorValues;
        };
    };

    /**
     * A name, at most 256 bytes of it, read a window at a time: one at the end
     * of what the program allocated is not read past.
     *
     * @param {number} address @returns {string}
     */
    const readName = address=>labelAt(guest, address, 256);

    /**
     * Writes a typed query's answer where the caller asked for it. A query the
     * context does not know answers null, and then the buffer is left alone --
     * which is what the specification says and what a program that probes for
     * an extension's limit depends on.
     *
     * A pointer the query answers takes eight bytes in a 64-bit process, the
     * high half zero (the port's `pointerSize`).
     *
     * @param {number} address
     * @param {ArrayLike<number> | null} values  a word is the value's ToInt32: a float
     *     truncated toward zero, an unsigned one's bits
     * @param {'byte' | 'word' | 'float' | 'double' | 'pointer'} as
     */
    const writeQuery = (address, values, as)=>{
        if (!values || wholeAddress(address) === 0)
        {
            return;
        }
        const count = values.length;
        if (as === 'byte')
        {
            const bytes = new Uint8Array(count);
            for (let index = 0; index < count; index++)
            {
                bytes[index] = values[index] !== 0 ? 1 : 0;
            }
            guest.setBytes(wholeAddress(address), bytes);
            return;
        }
        if (as === 'float' && values instanceof Float32Array)
        {
            // As the bits they are, a NaN's too.
            guest.setBytes(wholeAddress(address),
                new Uint8Array(values.buffer, values.byteOffset, values.byteLength));
            return;
        }
        const wide = as === 'pointer' && guest.pointerSize === 8;
        const length = count * (as === 'double' || wide ? 8 : 4);
        const view = answerView(length);
        for (let index = 0; index < count; index++)
        {
            if (wide)
            {
                // A pointer-sized answer, whole: its upper half its own.
                const value = values[index];
                view.setBigUint64(index * 8, BigInt(value < 0 ? value >>> 0 : value), true);
            }
            else if (as === 'word' || as === 'pointer')
            {
                view.setInt32(index * 4, values[index] | 0, true);
            }
            else if (as === 'float')
            {
                view.setFloat32(index * 4, values[index], true);
            }
            else
            {
                view.setFloat64(index * 8, values[index], true);
            }
        }
        guest.setBytes(wholeAddress(address), answerBytes.subarray(0, length));
    };

    /**
     * A string that has to stay valid for the life of the context, put into
     * guest memory once and kept.
     *
     * @param {string | null | undefined} value
     * @returns {number}
     */
    const guestString = value=>{
        if (value == null || !services.scratch)
        {
            return 0;
        }
        const existing = strings.get(value);
        if (existing !== undefined)
        {
            return existing;
        }
        const encoded = utf8.encode(`${value}\0`);
        const address = services.scratch.allocate(encoded.length);
        if (address === 0)
        {
            return 0;
        }
        guest.setBytes(address, encoded);
        strings.set(value, address);
        return address;
    };

    /**
     * A device owns the picture it shows. A frame drawn on the processor
     * goes to guest memory where the presenter reads it.
     * ponytail: the processor copies the whole buffer on every swap.
     *
     * @returns {number | Promise<number> | null} the device's answer, if any
     */
    const presentCurrentFrame = (/** @type {import('./wgl.js').DrawableInfo} */ drawable)=>{
        const held = showFrame(drawable);
        // The window's client area is the default framebuffer's size, as a
        // driver keeps it: a window resized since the context was made current
        // on it -- SDL makes it current at the size it was created and then
        // goes full-screen -- draws its next frame at the new size, the
        // viewport the program's to set.
        if ((drawable.window ?? 0) !== 0)
        {
            current()?.resize(drawable.width, drawable.height);
        }
        return held;
    };

    /** Each context as the maker of its pictures, which are gone with it. @type {WeakMap<object,
     *     { destroyed: boolean }>} */
    const makers = new WeakMap();
    /** @param {any} context */
    const makerOf = context=>{
        let maker = makers.get(context);
        if (!maker)
        {
            maker = { destroyed: false };
            makers.set(context, maker);
        }
        return maker;
    };

    /** @returns {number | Promise<number> | null} */
    const showFrame = (/** @type {import('./wgl.js').DrawableInfo} */ drawable)=>{
        services.presented?.();
        const context = current();
        if (!context || !services.present)
        {
            return null;
        }
        // The frame is the picture of the window it was drawn for, and a window
        // that covers the screen -- a full-screen program's, of the screen's
        // size or larger, as one is while its display mode is still to be set --
        // has the screen to itself, as an exclusive Direct3D device has: a paint
        // of a window under it shows its frame again rather than the windows over
        // it, which put the program's own black main window, or the desktop, on
        // the screen between two frames.
        // ponytail: the size alone, not the place; a window of the screen's
        // size moved off it is still taken for one that covers it.
        const window = drawable.window ?? 0;
        const exclusive = window !== 0
            && drawable.width >= screen().width && drawable.height >= screen().height;
        if (onDevice)
        {
            const shown = root.Swap(context);
            const handle = handles.get(context) ?? 0;
            // Counted once its replay is on the queue, whether or not a
            // handle names its picture for the presenter.
            const held = shown ? root.Present() : null;
            if (!shown || handle === 0)
            {
                return held;
            }
            services.present(handle, window, exclusive, makerOf(context));
            return held;
        }
        if (!services.scratch)
        {
            return null;
        }
        const frame = context.framebuffer;
        if (frame.bytes.length === 0)
        {
            return null;
        }
        if (frameBytes < frame.bytes.length)
        {
            frameAddress = services.scratch.allocate(frame.bytes.length);
            frameBytes = frameAddress === 0 ? 0 : frame.bytes.length;
        }
        if (frameAddress === 0)
        {
            return null;
        }
        guest.setBytes(frameAddress, frame.bytes);
        services.present({
            buffer: frameAddress,
            width: frame.width,
            height: frame.height,
            pitch: frame.width * 4,
            bitCount: 32,
            palette: null,
        }, window, exclusive);
        return null;
    };

    /**
     * GDI and WGL return the same BOOL.
     *
     * @param {number} hdc
     * @returns {number | Promise<number>}
     */
    const swap = hdc=>{
        const drawable = wgl.SwapBuffers(hdc >>> 0);
        if (!drawable)
        {
            return 0;
        }
        const at = clock();
        const answer = presentCurrentFrame(drawable);
        return paced(drawable, answer instanceof Promise ? answer : 1, at);
    };

    /**
     * A call that needs a current context. Without one it does nothing and
     * answers zero: GL leaves this undefined, and a program that gets here has
     * already lost track of its own context, so the useful behaviour is the
     * quiet one rather than a fault.
     *
     * @param {(context: any) => any} body
     * @returns {number}
     */
    function call(body){
        const context = current();
        if (!context)
        {
            return 0;
        }
        const result = body(context);
        return typeof result === 'number' ? result : 0;
    }

    /**
     * A context method's answer as the guest takes it: a number, or zero for
     * nothing -- and nothing when there is no current context, whose method
     * is then not called at all (`current()?.`), without a closure made for
     * every call.
     *
     * @param {any} result
     * @returns {number}
     */
    const answer = result=>(typeof result === 'number' ? result : 0);
    /** Names a context generated, into the program's memory where it gave some.
     * @param {number} out @param {number[] | undefined} names */
    const namesInto = (out, names)=>{
        if (names !== undefined && names.length > 0 && wholeAddress(out) !== 0)
        {
            guest.set32s(wholeAddress(out), names);
        }
        return 0;
    };
    /** @type {number[][]} */
    const nameLists = [];
    /**
     * The names a program deletes, in a list filled again by the next such call: who is given
     * it keeps none.
     *
     * @param {number} list @param {number} count
     */
    const namesAt = (list, count)=>{
        const at = wholeAddress(list);
        const names = sizedList(nameLists, count > 0 && at !== 0 ? count : 0);
        for (let k = 0; k < names.length; k++)
        {
            names[k] = guest.u32(at + k * 4);
        }
        return names;
    };
    /**
     * An answer written once it is there: the drawing side's comes later (`ANSWERED`).
     *
     * @param {any} answered @param {(value: any) => void} write
     * @returns {number | Promise<number>}
     */
    const once = (answered, write)=>{
        if (answered instanceof Promise)
        {
            return answered.then(value=>{
                write(value);
                return 0;
            });
        }
        write(answered);
        return 0;
    };
    /** No answer, once what the call waits for has come. @param {any} result @returns {any} */
    const onceDone = result=>(result instanceof Promise ? result.then(()=>0) : 0);

    /** @type {Record<string, (args: number[]) => number | Promise<number>>} */
    const implemented = {};

    /**
     * The typed families: `glVertex3f`, `glVertex3fv`, `glVertex3d`, ... all
     * decode into one call on the context.
     *
     * Everything a form's name decides -- its decoder, its reader, whether it
     * normalises, how many components it has -- is decided here, once, so a
     * call decodes its components straight into the one list the context reads and
     * allocates nothing.
     *
     * @param {string} stem  'glVertex'
     * @param {readonly number[]} counts  the component counts the family comes in
     * @param {readonly string[]} types
     * @param {boolean} normalised  whether the integer forms map onto 0..1
     * @param {readonly number[]} defaults  what a form short of four
     *        components passes for each one it lacks
     * @param {(context: any, v: Float64Array) => void} apply
     * @param {string} [suffix]  an extension suffix, after the type letter
     */
    function family(stem, counts, types, normalised, defaults, apply, suffix = ''){
        for (const count of counts)
        {
            for (const type of types)
            {
                const read = vectorReader(type);
                implemented[`${stem}${count}${type}${suffix}`] = args=>{
                    const context = current();
                    if (context)
                    {
                        takeWords(args, 0, count, type);
                        apply(context, completed(count, type, normalised, defaults));
                    }
                    return 0;
                };
                implemented[`${stem}${count}${type}v${suffix}`] = ([address])=>{
                    const context = current();
                    if (context)
                    {
                        takeList(read(address, count), count);
                        apply(context, completed(count, type, normalised, defaults));
                    }
                    return 0;
                };
            }
        }
    }

    const ALL = ['b', 'd', 'f', 'i', 's', 'ub', 'ui', 'us'];
    const SIGNED = ['d', 'f', 'i', 's'];

    family('glVertex', [2, 3, 4], SIGNED, false, [0, 0, 0, 1],
        (context, v)=>context.glVertex4fv(v));
    family('glColor', [3, 4], ALL, true, [0, 0, 0, 1],
        (context, v)=>context.glColor4fv(v));
    family('glNormal', [3], ['b', 'd', 'f', 'i', 's'], true, [0, 0, 0, 0],
        (context, v)=>context.glNormal3fv(v));
    family('glTexCoord', [1, 2, 3, 4], SIGNED, false, [0, 0, 0, 1],
        (context, v)=>context.glTexCoord4fv(v));
    family('glRasterPos', [2, 3, 4], SIGNED, false, [0, 0, 0, 1],
        (context, v)=>context.glRasterPos4f(v[0], v[1], v[2], v[3]));
    family('glSecondaryColor', [3], ALL, true, [0, 0, 0, 0],
        (context, v)=>context.glSecondaryColor3fEXT(v[0], v[1], v[2]), 'EXT');
    // glIndex has no component count in its name, and glRect takes four
    // scalars or two pointers: neither is the family helper's pattern.
    for (const type of ['d', 'f', 'i', 's', 'ub'])
    {
        const decode = DECODE[type];
        const read = vectorReader(type);
        implemented[`glIndex${type}`] = args=>answer(current()?.glIndexi(decode(args, 0)));
        implemented[`glIndex${type}v`] = ([address])=>answer(current()?.glIndexi(
            read(address, 1)[0]));
    }
    for (const type of SIGNED)
    {
        const decode = DECODE[type];
        const step = TYPES[type].words;
        implemented[`glRect${type}`] = args=>answer(current()?.glRectf(
            decode(args, 0), decode(args, step), decode(args, 2 * step), decode(args, 3 * step)));
        implemented[`glRect${type}v`] = ([a, b])=>answer(current()?.glRectf(
            ...readTyped(type, a, 2), ...readTyped(type, b, 2)));
    }
    /**
     * The forms whose first argument is an index the vector is not part of:
     * a texture unit, a generic attribute. A form short of four components
     * fills the rest with (0, 0, 1).
     *
     * @param {string} name  the entry point, up to its type letter
     * @param {string} type
     * @param {number} count
     * @param {string} suffix
     * @param {(context: any, index: number, v: Float64Array) => void} apply
     */
    const indexedVector = (name, type, count, suffix, apply)=>{
        const read = vectorReader(type);
        implemented[`${name}${type}${suffix}`] = args=>{
            const context = current();
            if (context)
            {
                takeWords(args, 1, count, type);
                apply(context, args[0] >>> 0, completed(count, type, false, UNGIVEN));
            }
            return 0;
        };
        implemented[`${name}${type}v${suffix}`] = ([index, address])=>{
            const context = current();
            if (context)
            {
                takeList(read(address, count), count);
                apply(context, index >>> 0, completed(count, type, false, UNGIVEN));
            }
            return 0;
        };
    };
    // GL_ARB_multitexture: the unit comes first and is not part of the vector.
    for (const count of [1, 2, 3, 4])
    {
        for (const type of SIGNED)
        {
            indexedVector(`glMultiTexCoord${count}`, type, count, 'ARB',
                (context, unit, v)=>context.glMultiTexCoord4fvARB(unit, v));
        }
    }

    // GL_ARB_vertex_program generic attributes: the index comes first, and a
    // form short of four components fills the rest with (0, 0, 1). The N
    // variants map their integers onto 0..1; the plain ones pass them through
    // as the values they are.
    for (const count of [1, 2, 3, 4])
    {
        for (const type of ['s', 'f', 'd'])
        {
            indexedVector(`glVertexAttrib${count}`, type, count, 'ARB',
                (context, index, v)=>context.glVertexAttrib4fARB(index, v[0], v[1], v[2], v[3]));
        }
    }
    /** @type {[string, string, boolean][]} the four-component vector forms */
    const attribVectors = [
        ['4bv', 'b', false], ['4sv', 's', false], ['4iv', 'i', false],
        ['4ubv', 'ub', false], ['4usv', 'us', false], ['4uiv', 'ui', false],
        ['4fv', 'f', false], ['4dv', 'd', false],
        ['4Nbv', 'b', true], ['4Nsv', 's', true], ['4Niv', 'i', true],
        ['4Nubv', 'ub', true], ['4Nusv', 'us', true], ['4Nuiv', 'ui', true],
    ];
    for (const [suffix, type, normalised] of attribVectors)
    {
        const read = vectorReader(type);
        implemented[`glVertexAttrib${suffix}ARB`] = ([index, address])=>call(context=>{
            takeList(read(address, 4), 4);
            const v = completed(4, type, normalised, UNGIVEN);
            context.glVertexAttrib4fARB(index >>> 0, v[0], v[1], v[2], v[3]);
        });
    }

    /**
     * A parameter-setting family: `glLightf`, `glLightfv`, `glLighti`,
     * `glLightiv` and their like, where the integer forms normalise only the
     * parameters that are colours.
     *
     * @param {string} stem
     * @param {number} leading  how many enum arguments precede the value
     * @param {(parameter: number) => number} vectorSize  how many values
     *        the vector form reads for a parameter
     * @param {Set<number>} colours  the parameters whose integer form is normalised
     * @param {(context: any, head: number[], values: number[]) => void} apply
     * @param {string} [suffix]
     */
    function parameterFamily(stem, leading, vectorSize, colours, apply, suffix = ''){
        /** @param {number[]} args @returns {number[]} the enums before the value */
        const headOf = args=>(leading === 1 ? [args[0] >>> 0] : [args[0] >>> 0, args[1] >>> 0]);
        for (const type of ['f', 'i'])
        {
            const decode = DECODE[type];
            const integer = type === 'i';
            implemented[`${stem}${type}${suffix}`] = args=>{
                const context = current();
                if (context)
                {
                    const head = headOf(args);
                    const value = decode(args, leading);
                    apply(context, head, [integer && colours.has(head[leading - 1])
                        ? normalisedOf(type, value) : value]);
                }
                return 0;
            };
            implemented[`${stem}${type}v${suffix}`] = args=>{
                const context = current();
                if (context)
                {
                    const head = headOf(args);
                    const parameter = head[leading - 1];
                    const values = readTyped(type, args[leading], vectorSize(parameter));
                    if (integer && colours.has(parameter))
                    {
                        for (let index = 0; index < values.length; index++)
                        {
                            values[index] = normalisedOf(type, values[index]);
                        }
                    }
                    apply(context, head, values);
                }
                return 0;
            };
        }
    }

    /** @type {Set<number>} */
    const LIGHT_COLOURS = new Set([GL.AMBIENT, GL.DIFFUSE, GL.SPECULAR]);
    /** @param {number} parameter @returns {number} */
    const lightSize = parameter=>(LIGHT_COLOURS.has(parameter) || parameter === GL.POSITION ? 4
        : parameter === GL.SPOT_DIRECTION ? 3 : 1);
    parameterFamily('glLight', 2, lightSize, LIGHT_COLOURS,
        (context, [light, parameter], values)=>context.glLightfv(light, parameter, values));
    parameterFamily('glLightModel', 1, parameter=>(parameter === GL.LIGHT_MODEL_AMBIENT ? 4 : 1),
        new Set([GL.LIGHT_MODEL_AMBIENT]),
        (context, [parameter], values)=>context.glLightModelfv(parameter, values));
    /** @type {Set<number>} */
    const MATERIAL_COLOURS = new Set([
        GL.AMBIENT, GL.DIFFUSE, GL.SPECULAR, GL.EMISSION, GL.AMBIENT_AND_DIFFUSE,
    ]);
    parameterFamily('glMaterial', 2,
        parameter=>(MATERIAL_COLOURS.has(parameter) ? 4 : parameter === GL.COLOR_INDEXES ? 3 : 1),
        MATERIAL_COLOURS,
        (context, [face, parameter], values)=>context.glMaterialfv(face, parameter, values));
    parameterFamily('glFog', 1, parameter=>(parameter === GL.FOG_COLOR ? 4 : 1),
        new Set([GL.FOG_COLOR]),
        (context, [parameter], values)=>context.glFogfv(parameter, values));
    parameterFamily('glTexParameter', 2,
        parameter=>(parameter === GL.TEXTURE_BORDER_COLOR
            || parameter === GL.TEXTURE_SWIZZLE_RGBA ? 4 : 1),
        new Set([GL.TEXTURE_BORDER_COLOR]),
        (context, [target, parameter], values)=>
            context.glTexParameterfv(target, parameter, values));
    parameterFamily('glTexEnv', 2, parameter=>(parameter === GL.TEXTURE_ENV_COLOR ? 4 : 1),
        new Set([GL.TEXTURE_ENV_COLOR]),
        (context, [target, parameter], values)=>context.glTexEnvfv(target, parameter, values));
    parameterFamily('glTexGen', 2, parameter=>(parameter === GL.TEXTURE_GEN_MODE ? 1 : 4),
        new Set(),
        (context, [coord, parameter], values)=>context.glTexGenfv(coord, parameter, values));
    implemented.glTexGend = ([coord, parameter, low, high])=>answer(
        current()?.glTexGenfv(coord >>> 0, parameter >>> 0, [asDouble(low, high)]));
    implemented.glTexGendv = ([coord, parameter, address])=>answer(
        current()?.glTexGenfv(coord >>> 0, parameter >>> 0,
            readTyped('d', address, (parameter >>> 0) === GL.TEXTURE_GEN_MODE ? 1 : 4)));

    /**
     * A typed getter pair: `glGetLightfv` and `glGetLightiv`, where the
     * integer form maps a normalised answer onto the integer range.
     *
     * @param {string} stem
     * @param {number} leading
     * @param {(parameter: number) => boolean} normalised
     * @param {(context: any, head: number[]) => number[] | null} query
     */
    function getterFamily(stem, leading, normalised, query){
        implemented[`${stem}fv`] = args=>call(context=>writeQuery(
            args[leading], query(context, args.slice(0, leading).map(x=>x >>> 0)), 'float'));
        implemented[`${stem}iv`] = args=>call(context=>{
            const head = args.slice(0, leading).map(x=>x >>> 0);
            const values = query(context, head);
            const mapped = values && normalised(head[leading - 1])
                ? values.map(value=>Math.round(Math.min(1, Math.max(0, value)) * 0x7fffffff))
                : values?.map(Math.round) ?? null;
            writeQuery(args[leading], mapped, 'word');
        });
    }

    getterFamily('glGetLight', 2, parameter=>LIGHT_COLOURS.has(parameter),
        (context, [light, parameter])=>context.glGetLightfv(light, parameter));
    getterFamily('glGetMaterial', 2, parameter=>MATERIAL_COLOURS.has(parameter),
        (context, [face, parameter])=>context.glGetMaterialfv(face, parameter));
    getterFamily('glGetTexParameter', 2, parameter=>parameter === GL.TEXTURE_BORDER_COLOR,
        (context, [target, parameter])=>context.glGetTexParameterfv(target, parameter));
    getterFamily('glGetTexEnv', 2, parameter=>parameter === GL.TEXTURE_ENV_COLOR,
        (context, [target, parameter])=>context.glGetTexEnvfv(target, parameter));
    getterFamily('glGetTexGen', 2, ()=>false,
        (context, [coord, parameter])=>context.glGetTexGenfv(coord, parameter));
    getterFamily('glGetTexLevelParameter', 3, ()=>false,
        (context, [target, level, parameter])=>
            context.glGetTexLevelParameteriv(target, level | 0, parameter));
    implemented.glGetTexGendv = ([coord, parameter, out])=>call(context=>
        writeQuery(out, context.glGetTexGenfv(coord >>> 0, parameter >>> 0), 'double'));

    /**
     * @param {any} context
     * @returns {import('./texture.js').UnpackState} the current unpack state
     */
    const unpackState = context=>({
        alignment: context.glGetIntegerv(GL.UNPACK_ALIGNMENT)[0],
        rowLength: context.glGetIntegerv(GL.UNPACK_ROW_LENGTH)[0],
        skipRows: context.glGetIntegerv(GL.UNPACK_SKIP_ROWS)[0],
        skipPixels: context.glGetIntegerv(GL.UNPACK_SKIP_PIXELS)[0],
        swapBytes: context.glGetIntegerv(GL.UNPACK_SWAP_BYTES)[0] !== 0,
    });

    /**
     * Answers a WGL_ARB_pixel_format attribute query, in either type.
     *
     * @param {number[]} args
     * @param {'word' | 'float'} as
     * @returns {number}
     */
    const pixelFormatAttributes = ([hdc, index, plane, count, attributes, out], as)=>{
        if (!describeDrawable(hdc >>> 0) || (plane | 0) !== 0)
        {
            return 0;
        }
        const wanted = readTyped('ui', attributes, count | 0);
        const format = PIXEL_FORMATS[(index | 0) - 1];
        const answers = wanted.map(attribute=>(attribute === WGL.NUMBER_PIXEL_FORMATS_ARB
            ? PIXEL_FORMATS.length
            : format ? formatAttribute(format, attribute) : null));
        if (answers.some(value=>value === null))
        {
            return 0;
        }
        writeQuery(out, /** @type {number[]} */ (answers), as);
        return 1;
    };

    services.onThreadEnd?.(({ id, teb })=>{
        if (!wgl.threadEnded(id))
        {
            return;
        }
        for (const [context, at] of tebsOf)
        {
            if (at === teb)
            {
                pointThread(guest, teb, 0);
                tebsOf.delete(context);
                noteShared();
            }
        }
    });

    /**
     * wglMakeCurrent, and wglMakeContextCurrentARB with a DC to read from.
     *
     * @param {number} draw @param {number} read @param {number} handle
     * @returns {number}
     */
    const makeCurrent = (draw, read, handle)=>{
        const context = handle === 0 ? null : contexts.get(handle);
        if (handle !== 0 && !context)
        {
            services.setLastError?.(ERROR_INVALID_HANDLE);
            return 0;
        }
        context?.prepare();
        if (!wgl.wglMakeCurrent(draw, context ?? null, read))
        {
            return 0;
        }
        pointRoutines(context ?? null);
        return 1;
    };

    /**
     * A WGL attribute list as name and value pairs: it ends at a zero name,
     * and a null list names nothing.
     *
     * @param {number} list @returns {number[]}
     */
    const attributeList = list=>{
        /** @type {number[]} */
        const attributes = [];
        for (let at = wholeAddress(list); at !== 0 && attributes.length < 256; at += 8)
        {
            const name = guest.u32(at);
            if (name === 0)
            {
                break;
            }
            attributes.push(name, guest.i32(at + 4));
        }
        return attributes;
    };

    /**
     * Whether WGL_ARB_render_texture names a buffer the pbuffer has: either
     * front one -- a right one of no stereo format binds an empty image, as
     * the drivers Wine's test measured do -- and a back one where its format
     * has one.
     *
     * @param {import('./wgl.js').Pbuffer} pbuffer @param {number} buffer
     */
    const pbufferHasBuffer = (pbuffer, buffer)=>buffer === WGL.FRONT_LEFT_ARB
        || buffer === WGL.FRONT_RIGHT_ARB
        || ((buffer === WGL.BACK_LEFT_ARB || buffer === WGL.BACK_RIGHT_ARB)
            && (PIXEL_FORMATS[pbuffer.format - 1].dwFlags & PFD.DOUBLEBUFFER) !== 0);

    /**
     * The texture image a pbuffer bound as one is: on the current context's
     * texture of its target, level zero (a cube's face), from `texels`, or
     * empty for none.
     *
     * @param {any} context @param {import('./wgl.js').Pbuffer} pbuffer
     * @param {Uint8Array | null} texels  RGBA, its bottom row first
     */
    const pbufferImage = (context, pbuffer, texels)=>{
        const internal = pbuffer.textureFormat === WGL.TEXTURE_RGBA_ARB ? GL.RGBA : GL.RGB;
        const width = texels ? pbuffer.width : 0;
        const height = texels ? pbuffer.height : 0;
        const pixels = texels ? { stored: texels } : null;
        if (pbuffer.textureTarget === WGL.TEXTURE_1D_ARB)
        {
            context.glTexImage1D(GL.TEXTURE_1D, 0, internal, width, 0, GL.RGBA, GL.UNSIGNED_BYTE,
                pixels);
            return;
        }
        const target = pbuffer.textureTarget === WGL.TEXTURE_CUBE_MAP_ARB
            ? GL.TEXTURE_CUBE_MAP_POSITIVE_X + pbuffer.face - WGL.TEXTURE_CUBE_MAP_POSITIVE_X_ARB
            : GL.TEXTURE_2D;
        context.glTexImage2D(target, 0, internal, width, height, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            pixels);
    };

    /** @type {Record<string, (args: number[]) => number | Promise<number>>} */
    const handlers = {
        // --- WGL_ARB_pbuffer ---

        wglCreatePbufferARB: ([hdc, format, width, height, list])=>wgl.wglCreatePbufferARB(
            hdc >>> 0, format | 0, width | 0, height | 0, attributeList(list)),
        wglGetPbufferDCARB: ([pbuffer])=>wgl.wglGetPbufferDCARB(pbuffer >>> 0),
        wglReleasePbufferDCARB: ([pbuffer, hdc])=>(
            wgl.wglReleasePbufferDCARB(pbuffer >>> 0, hdc >>> 0) ? 1 : 0),
        wglDestroyPbufferARB: ([pbuffer])=>(wgl.wglDestroyPbufferARB(pbuffer >>> 0) ? 1 : 0),
        wglQueryPbufferARB: ([pbuffer, attribute, out])=>{
            const value = wgl.wglQueryPbufferARB(pbuffer >>> 0, attribute >>> 0);
            if (value === null)
            {
                return 0;
            }
            if (out !== 0)
            {
                guest.set32(wholeAddress(out), value);
            }
            return 1;
        },

        // --- WGL_ARB_render_texture ---

        wglSetPbufferAttribARB: ([pbuffer, list])=>(
            wgl.wglSetPbufferAttribARB(pbuffer >>> 0, attributeList(list)) ? 1 : 0),
        wglReleaseTexImageARB: ([handle, buffer])=>{
            const pbuffer = wgl.pbufferOf(handle >>> 0);
            if (!pbuffer)
            {
                wgl.fail(WIN32_ERROR.INVALID_HANDLE);
                return 0;
            }
            if (!pbufferHasBuffer(pbuffer, buffer >>> 0))
            {
                wgl.fail(WIN32_ERROR.INVALID_DATA);
                return 0;
            }
            // Let go of, the texture's image is none, as the drivers measured leave it.
            const context = current();
            if (pbuffer.bound === (buffer >>> 0) && context)
            {
                pbufferImage(context, pbuffer, null);
            }
            if (pbuffer.bound === (buffer >>> 0))
            {
                pbuffer.bound = 0;
            }
            return 1;
        },
        // --- WGL ---

        wglCreateContext: ([hdc])=>{
            const context = wgl.wglCreateContext(hdc >>> 0);
            return context ? handleFor(context) : 0;
        },

        wglCreateContextAttribsARB: ([hdc, share, list])=>{
            const attributes = attributeList(list);
            const shared = (share >>> 0) === 0 ? null : contexts.get(share >>> 0);
            const context = wgl.wglCreateContextAttribsARB(hdc >>> 0, shared, attributes);
            return context ? handleFor(context) : 0;
        },

        wglDeleteContext: ([handle])=>{
            const context = contexts.get(handle >>> 0);
            // A handle already deleted, or never made, is WGL's to refuse, so
            // the program reads ERROR_INVALID_HANDLE rather than nothing.
            if (!wgl.wglDeleteContext(context ?? null))
            {
                return 0;
            }
            const teb = tebsOf.get(context);
            if (teb !== undefined)
            {
                pointThread(guest, teb, 0);
                tebsOf.delete(context);
                noteShared();
            }
            // Its ring was played when it stopped being current, or by this entry; one
            // current on another thread may be written there still, and is left.
            const ring = rings.get(context);
            if (ring && (teb === undefined || teb === services.currentTeb?.()))
            {
                rings.delete(context);
                repeatsLeft += guest.u32(ring.block + GL_REPEATS.LEFT);
                // Left where the worker writes there still, which is said.
                ring.reader.close(services.outsideFrames)
                    && services.scratch?.free?.(ring.span);
            }
            // The handle is not reused: a program that deletes a context and
            // then uses the stale handle must be told it is stale, not handed
            // whatever was made next.
            contexts.delete(handle >>> 0);
            handles.delete(context);
            makerOf(context).destroyed = true;
            return 1;
        },

        wglMakeCurrent: ([hdc, handle])=>makeCurrent(hdc >>> 0, hdc >>> 0, handle >>> 0),

        wglMakeContextCurrentARB: ([draw, read, handle])=>
            makeCurrent(draw >>> 0, read >>> 0, handle >>> 0),

        wglGetCurrentReadDCARB: ()=>wgl.wglGetCurrentReadDCARB(),

        wglGetCurrentContext: ()=>{
            const context = current();
            return context ? handleFor(context) : 0;
        },

        wglGetCurrentDC: ()=>wgl.wglGetCurrentDC(),

        wglShareLists: ([source, destination])=>{
            const from = contexts.get(source >>> 0);
            const to = contexts.get(destination >>> 0);
            if (!from || !to || !wgl.wglShareLists(from, to))
            {
                return 0;
            }
            noteShared();
            return 1;
        },

        wglCopyContext: ([source, destination, mask])=>(wgl.wglCopyContext(
            contexts.get(source >>> 0), contexts.get(destination >>> 0), mask >>> 0) ? 1 : 0),

        /**
         * The address of an extension function, and null for everything
         * else -- a core entry point, a name nobody reported, no context.
         */
        wglGetProcAddress: ([name])=>{
            if (wholeAddress(name) === 0 || !exportAddress)
            {
                return 0;
            }
            const wanted = readName(name);
            return wgl.wglGetProcAddress(wanted) ? exportAddress(wanted) : 0;
        },

        wglChoosePixelFormat: ([hdc, descriptor])=>(wholeAddress(descriptor) === 0
            ? 0
            : wgl.ChoosePixelFormat(hdc >>> 0, readDescriptor(descriptor))),

        wglSetPixelFormat: ([hdc, index])=>(wgl.SetPixelFormat(hdc >>> 0, index | 0) ? 1 : 0),

        wglGetPixelFormat: ([hdc])=>wgl.GetPixelFormat(hdc >>> 0),

        wglDescribePixelFormat: ([hdc, index, bytes, out])=>
            wgl.DescribePixelFormat(hdc >>> 0, index | 0, bytes >>> 0, wholeAddress(out)),

        // --- WGL extensions ---

        wglGetExtensionsStringARB: ([hdc])=>(describeDrawable(hdc >>> 0)
            ? guestString(Object.keys(WGL_EXTENSIONS).join(' '))
            : 0),

        wglGetExtensionsStringEXT: ()=>guestString(Object.keys(WGL_EXTENSIONS).join(' ')),

        wglSwapIntervalEXT: ([interval])=>{
            // Accepted and remembered; the pace a frame is shown at is the
            // presenter's, which paces to the display already.
            if ((interval | 0) < 0)
            {
                // ERROR_INVALID_DATA, as the extension says.
                services.setLastError?.(13);
                return 0;
            }
            const key = currentDrawableKey();
            if (key === null)
            {
                return 0;
            }
            swapIntervals.set(key, interval | 0);
            return 1;
        },

        wglGetSwapIntervalEXT: ()=>{
            const key = currentDrawableKey();
            return key === null ? 1 : swapIntervals.get(key) ?? 1;
        },

        wglGetPixelFormatAttribivARB: args=>pixelFormatAttributes(args, 'word'),

        wglGetPixelFormatAttribfvARB: args=>pixelFormatAttributes(args, 'float'),

        /**
         * The extension's way of choosing: attribute pairs, integer and float
         * lists both, answered with every format that meets them, best first.
         */
        wglChoosePixelFormatARB: args=>{
            const [hdc, intAttributes, floatAttributes, maxFormats, out, outCount] = args;
            if (!describeDrawable(hdc >>> 0) || wholeAddress(out) === 0
                || wholeAddress(outCount) === 0)
            {
                return 0;
            }
            /** @type {Array<[number, number]>} */
            const pairs = [];
            /**
             * @param {number} address
             * @param {(at: number) => number} valueAt
             */
            const readPairs = (address, valueAt)=>{
                for (let at = wholeAddress(address); at !== 0; at += 8)
                {
                    const [attribute] = readTyped('i', at, 1);
                    if (attribute === 0)
                    {
                        break;
                    }
                    pairs.push([attribute, valueAt(at + 4)]);
                }
            };
            readPairs(intAttributes, at=>readTyped('i', at, 1)[0]);
            readPairs(floatAttributes, at=>readTyped('f', at, 1)[0]);
            const { formats, unknown } = choosePixelFormatsARB(pairs);
            if (unknown.length > 0)
            {
                services.divergence?.('OpenGL', `wglChoosePixelFormatARB: attributes ${
                    unknown.map(attribute=>`0x${attribute.toString(16)}`).join(', ')
                } are not known here and match every format`);
            }
            const found = formats.slice(0, maxFormats >>> 0);
            guest.set32s(wholeAddress(out), found);
            guest.set32s(wholeAddress(outCount), [found.length]);
            return 1;
        },

        // --- the error flag and the strings ---

        // With no context current there is nothing to have no error: Windows
        // answers GL_INVALID_OPERATION (Wine's opengl32 test, before its first
        // context).
        glGetError: ()=>{
            const context = current();
            const ring = context && rings.get(context);
            if (!ring)
            {
                return context?.glGetError() ?? GL.INVALID_OPERATION;
            }
            // What is kept came first; the context's own is of a call since.
            const kept = doubts.errorAsked(ring, false);
            const own = context.takeError();
            return kept !== GL.NO_ERROR ? kept : own;
        },

        glGetString: ([name])=>guestString(current()?.glGetString(name >>> 0)),
        glGetStringi: ([name, index])=>guestString(
            current()?.glGetStringi(name >>> 0, index >>> 0)),

        // --- capabilities and queries ---

        glEnable: ([cap])=>answer(current()?.glEnable(cap >>> 0)),
        glDisable: ([cap])=>answer(current()?.glDisable(cap >>> 0)),
        glIsEnabled: ([cap])=>current()?.glIsEnabled(cap >>> 0) ?? GL.FALSE,
        glHint: ([target, mode])=>answer(current()?.glHint(target >>> 0, mode >>> 0)),

        glGetBooleanv: ([query, out])=>
            call(context=>writeQuery(out, context.glGetBooleanv(query >>> 0), 'byte')),
        glGetIntegerv: ([query, out])=>
            call(context=>writeQuery(out, context.glGetIntegerv(query >>> 0), 'word')),
        glGetFloatv: ([query, out])=>
            call(context=>writeQuery(out, context.glGetFloatv(query >>> 0), 'float')),
        glGetDoublev: ([query, out])=>
            call(context=>writeQuery(out, context.glGetFloatv(query >>> 0), 'double')),
        glGetPointerv: ([query, out])=>
            call(context=>writeQuery(out, context.glGetPointerv(query >>> 0), 'pointer')),
        glGetClipPlane: ([plane, out])=>
            call(context=>writeQuery(out, context.glGetClipPlane(plane >>> 0), 'double')),

        // --- the state a program sets before it draws ---

        glClear: ([mask])=>answer(current()?.glClear(mask >>> 0)),
        glClearColor: ([r, g, b, a])=>answer(
            current()?.glClearColor(asFloat(r), asFloat(g), asFloat(b), asFloat(a))),
        glClearAccum: ([r, g, b, a])=>answer(
            current()?.glClearAccum(asFloat(r), asFloat(g), asFloat(b), asFloat(a))),
        glClearDepth: ([low, high])=>answer(current()?.glClearDepth(asDouble(low, high))),
        glClearStencil: ([value])=>answer(current()?.glClearStencil(value | 0)),
        glBlendFunc: ([source, destination])=>
            answer(current()?.glBlendFunc(source >>> 0, destination >>> 0)),
        glDepthFunc: ([func])=>answer(current()?.glDepthFunc(func >>> 0)),
        glDepthMask: ([flag])=>answer(current()?.glDepthMask(asBoolean(flag))),
        glDepthRange: ([nl, nh, fl, fh])=>
            answer(current()?.glDepthRange(asDouble(nl, nh), asDouble(fl, fh))),
        glColorMask: ([r, g, b, a])=>answer(
            current()?.glColorMask(asBoolean(r), asBoolean(g), asBoolean(b), asBoolean(a))),
        glCullFace: ([mode])=>answer(current()?.glCullFace(mode >>> 0)),
        glFrontFace: ([mode])=>answer(current()?.glFrontFace(mode >>> 0)),
        glShadeModel: ([mode])=>answer(current()?.glShadeModel(mode >>> 0)),
        glLogicOp: ([op])=>answer(current()?.glLogicOp(op >>> 0)),
        glAlphaFunc: ([func, ref])=>answer(current()?.glAlphaFunc(func >>> 0, asFloat(ref))),
        glStencilFunc: ([func, ref, mask])=>
            answer(current()?.glStencilFunc(func >>> 0, ref | 0, mask >>> 0)),
        glStencilOp: ([fail, zfail, zpass])=>
            answer(current()?.glStencilOp(fail >>> 0, zfail >>> 0, zpass >>> 0)),
        glStencilMask: ([mask])=>answer(current()?.glStencilMask(mask >>> 0)),

        // --- GL_EXT_stencil_two_side ---
        glActiveStencilFaceEXT: ([face])=>
            answer(current()?.glActiveStencilFaceEXT(face >>> 0)),
        glPolygonMode: ([face, mode])=>
            answer(current()?.glPolygonMode(face >>> 0, mode >>> 0)),
        glPolygonOffset: ([factor, units])=>
            answer(current()?.glPolygonOffset(asFloat(factor), asFloat(units))),
        glLineWidth: ([width])=>answer(current()?.glLineWidth(asFloat(width))),
        glPointSize: ([size])=>answer(current()?.glPointSize(asFloat(size))),
        glLineStipple: ([factor, pattern])=>
            answer(current()?.glLineStipple(factor | 0, pattern & 0xffff)),
        glPixelStorei: ([parameter, value])=>
            answer(current()?.glPixelStorei(parameter >>> 0, value | 0)),
        glPixelStoref: ([parameter, value])=>
            answer(current()?.glPixelStorei(parameter >>> 0, Math.round(asFloat(value)))),
        glPixelZoom: ([x, y])=>answer(current()?.glPixelZoom(asFloat(x), asFloat(y))),
        glViewport: ([x, y, width, height])=>
            answer(current()?.glViewport(x | 0, y | 0, width | 0, height | 0)),
        glScissor: ([x, y, width, height])=>
            answer(current()?.glScissor(x | 0, y | 0, width | 0, height | 0)),
        glDrawBuffer: ([mode])=>answer(current()?.glDrawBuffer(mode >>> 0)),
        glReadBuffer: ([mode])=>answer(current()?.glReadBuffer(mode >>> 0)),
        glRenderMode: ([mode])=>answer(current()?.glRenderMode(mode >>> 0)),
        glAccum: ([op, value])=>answer(current()?.glAccum(op >>> 0, asFloat(value))),
        // On a memory DC the context's buffer meets the bitmap selected now.
        glFlush: ()=>call(context=>{
            context.glFlush();
            wgl.meetBitmap(context);
        }),
        glFinish: ()=>call(context=>{
            context.glFinish();
            wgl.meetBitmap(context);
        }),
        glColorMaterial: ([face, mode])=>
            answer(current()?.glColorMaterial(face >>> 0, mode >>> 0)),
        glClipPlane: ([plane, equation])=>
            answer(current()?.glClipPlane(plane >>> 0, readTyped('d', equation, 4))),

        // --- the matrix stacks ---

        glMatrixMode: ([mode])=>answer(current()?.glMatrixMode(mode >>> 0)),
        glPushMatrix: ()=>answer(current()?.glPushMatrix()),
        glPopMatrix: ()=>answer(current()?.glPopMatrix()),
        glLoadIdentity: ()=>answer(current()?.glLoadIdentity()),
        glLoadMatrixf: ([m])=>answer(
            current()?.glLoadMatrixf(readF32Vector(m, matrixRoom))),
        glLoadMatrixd: ([m])=>answer(current()?.glLoadMatrixf(readTyped('d', m, 16))),
        glMultMatrixf: ([m])=>answer(
            current()?.glMultMatrixf(readF32Vector(m, matrixRoom))),
        glMultMatrixd: ([m])=>answer(current()?.glMultMatrixf(readTyped('d', m, 16))),
        glTranslatef: ([x, y, z])=>
            answer(current()?.glTranslatef(asFloat(x), asFloat(y), asFloat(z))),
        glTranslated: a=>answer(current()?.glTranslatef(
            asDouble(a[0], a[1]), asDouble(a[2], a[3]), asDouble(a[4], a[5]))),
        glScalef: ([x, y, z])=>answer(
            current()?.glScalef(asFloat(x), asFloat(y), asFloat(z))),
        glScaled: a=>answer(current()?.glScalef(
            asDouble(a[0], a[1]), asDouble(a[2], a[3]), asDouble(a[4], a[5]))),
        glRotatef: ([angle, x, y, z])=>answer(
            current()?.glRotatef(asFloat(angle), asFloat(x), asFloat(y), asFloat(z))),
        glRotated: a=>answer(current()?.glRotatef(
            asDouble(a[0], a[1]), asDouble(a[2], a[3]), asDouble(a[4], a[5]),
            asDouble(a[6], a[7]))),
        glOrtho: a=>answer(current()?.glOrtho(
            asDouble(a[0], a[1]), asDouble(a[2], a[3]), asDouble(a[4], a[5]),
            asDouble(a[6], a[7]), asDouble(a[8], a[9]), asDouble(a[10], a[11]))),
        glFrustum: a=>answer(current()?.glFrustum(
            asDouble(a[0], a[1]), asDouble(a[2], a[3]), asDouble(a[4], a[5]),
            asDouble(a[6], a[7]), asDouble(a[8], a[9]), asDouble(a[10], a[11]))),

        // --- texture objects ---

        glGenTextures: ([count, out])=>
            namesInto(out, current()?.glGenTextures(count | 0)),
        glDeleteTextures: ([count, list])=>answer(current()?.glDeleteTextures(
            namesAt(list, count | 0))),
        glBindTexture: ([target, name])=>
            answer(current()?.glBindTexture(target >>> 0, name >>> 0)),
        glIsTexture: ([name])=>current()?.glIsTexture(name >>> 0) ?? GL.FALSE,
        glAreTexturesResident: ([count, list, out])=>call(context=>{
            const names = (count | 0) > 0 ? readTyped('ui', list, count | 0) : [];
            const all = context.glAreTexturesResident(names);
            if (all === GL.TRUE && wholeAddress(out) !== 0)
            {
                guest.fill(wholeAddress(out), 1, names.length);
            }
            return all;
        }),
        glPrioritizeTextures: ([count, list, priorities])=>answer(
            (count | 0) < 0 ? current()?.glPrioritizeTextures(null, null)
                : current()?.glPrioritizeTextures(readTyped('ui', list, count | 0),
                    readTyped('f', priorities, count | 0))),
        glTexImage2D: a=>answer(current()?.glTexImage2D(
            a[0] >>> 0, a[1] | 0, a[2] | 0, a[3] | 0, a[4] | 0, a[5] | 0, a[6] >>> 0, a[7] >>> 0,
            wholeAddress(a[8]))),
        glTexImage1D: a=>answer(current()?.glTexImage1D(
            a[0] >>> 0, a[1] | 0, a[2] | 0, a[3] | 0, a[4] | 0, a[5] >>> 0, a[6] >>> 0,
            wholeAddress(a[7]))),
        glTexSubImage2D: a=>answer(current()?.glTexSubImage2D(
            a[0] >>> 0, a[1] | 0, a[2] | 0, a[3] | 0, a[4] | 0, a[5] | 0, a[6] >>> 0, a[7] >>> 0,
            wholeAddress(a[8]))),
        glTexSubImage1D: a=>answer(current()?.glTexSubImage1D(
            a[0] >>> 0, a[1] | 0, a[2] | 0, a[3] | 0, a[4] >>> 0, a[5] >>> 0, wholeAddress(a[6]))),
        glCopyTexImage2D: a=>answer(current()?.glCopyTexImage2D(
            a[0] >>> 0, a[1] | 0, a[2] | 0, a[3] | 0, a[4] | 0, a[5] | 0, a[6] | 0, a[7] | 0)),
        glCopyTexImage1D: a=>answer(current()?.glCopyTexImage2D(
            a[0] >>> 0, a[1] | 0, a[2] | 0, a[3] | 0, a[4] | 0, a[5] | 0, 1, a[6] | 0)),
        glCopyTexSubImage2D: a=>answer(current()?.glCopyTexSubImage2D(
            a[0] >>> 0, a[1] | 0, a[2] | 0, a[3] | 0, a[4] | 0, a[5] | 0, a[6] | 0, a[7] | 0)),
        glCopyTexSubImage1D: a=>answer(current()?.glCopyTexSubImage2D(
            a[0] >>> 0, a[1] | 0, a[2] | 0, 0, a[3] | 0, a[4] | 0, a[5] | 0, 1)),
        // --- GL_ARB_multitexture and the rest of the texture extensions ---

        glActiveTextureARB: ([unit])=>answer(current()?.glActiveTextureARB(unit >>> 0)),
        glClientActiveTextureARB: ([unit])=>
            answer(current()?.glClientActiveTextureARB(unit >>> 0)),
        glCompressedTexImage2DARB: a=>answer(current()?.glCompressedTexImage2DARB(
            a[0] >>> 0, a[1] | 0, a[2] >>> 0, a[3] | 0, a[4] | 0, a[5] | 0, a[6] | 0,
            wholeAddress(a[7]))),
        glCompressedTexSubImage2DARB: a=>answer(current()?.glCompressedTexSubImage2DARB(
            a[0] >>> 0, a[1] | 0, a[2] | 0, a[3] | 0, a[4] | 0, a[5] | 0, a[6] >>> 0, a[7] | 0,
            wholeAddress(a[8]))),
        glCompressedTexImage1DARB: a=>answer(current()?.glCompressedTexImage1DARB(a[0] >>> 0)),
        glCompressedTexImage3DARB: a=>answer(current()?.glCompressedTexImage3DARB(a[0] >>> 0,
            a[1] | 0, a[2] >>> 0, a[3] | 0, a[4] | 0, a[5] | 0, a[6] | 0, a[7] | 0,
            wholeAddress(a[8]))),
        glCompressedTexSubImage1DARB: a=>
            answer(current()?.glCompressedTexSubImage1DARB(a[0] >>> 0)),
        glCompressedTexSubImage3DARB: a=>answer(current()?.glCompressedTexSubImage3DARB(
            a[0] >>> 0, a[1] | 0, a[2] | 0, a[3] | 0, a[4] | 0, a[5] | 0, a[6] | 0, a[7] | 0,
            a[8] >>> 0, a[9] | 0, wholeAddress(a[10]))),

        // --- display lists ---

        glGenLists: ([count])=>current()?.glGenLists(count | 0) ?? 0,
        glNewList: ([name, mode])=>answer(current()?.glNewList(name >>> 0, mode >>> 0)),
        glEndList: ()=>answer(current()?.glEndList()),
        glCallList: ([name])=>answer(current()?.glCallList(name >>> 0)),
        glCallLists: ([count, type, lists])=>call(context=>{
            const letter = LIST_TYPES.get(type >>> 0);
            if (!letter)
            {
                const width = byteRunWidth(type >>> 0);
                if (width === 0)
                {
                    return;
                }
                const run = guest.foldBytes(wholeAddress(lists), Math.max(0, count | 0) * width,
                    appendNames, { width, names: [], value: 0 });
                context.glCallLists(count | 0, run.names);
                return;
            }
            context.glCallLists(count | 0, readTyped(letter, lists, Math.max(0, count | 0)));
        }),
        glDeleteLists: ([first, count])=>
            answer(current()?.glDeleteLists(first >>> 0, count | 0)),
        glIsList: ([name])=>current()?.glIsList(name >>> 0) ?? GL.FALSE,
        glListBase: ([base])=>answer(current()?.glListBase(base >>> 0)),

        // --- immediate mode ---

        glBegin: ([mode])=>answer(current()?.glBegin(mode >>> 0)),
        glEnd: ()=>answer(current()?.glEnd()),
        glEdgeFlag: ([flag])=>answer(current()?.glEdgeFlag(asBoolean(flag))),
        glEdgeFlagv: ([address])=>
            answer(current()?.glEdgeFlag(guest.u8(wholeAddress(address)))),
        glFogCoordfEXT: ([coord])=>answer(current()?.glFogCoordfEXT(asFloat(coord))),
        glFogCoordfvEXT: ([address])=>
            answer(current()?.glFogCoordfEXT(readTyped('f', address, 1)[0])),
        glFogCoorddEXT: ([low, high])=>answer(current()?.glFogCoordfEXT(asDouble(low, high))),
        glFogCoorddvEXT: ([address])=>
            answer(current()?.glFogCoordfEXT(readTyped('d', address, 1)[0])),

        // --- vertex arrays ---

        glVertexPointer: ([size, type, stride, address])=>answer(
            current()?.glVertexPointer(size | 0, type >>> 0, stride | 0, wholeAddress(address))),
        glNormalPointer: ([type, stride, address])=>answer(
            current()?.glNormalPointer(type >>> 0, stride | 0, wholeAddress(address))),
        glColorPointer: ([size, type, stride, address])=>answer(
            current()?.glColorPointer(size | 0, type >>> 0, stride | 0, wholeAddress(address))),
        glIndexPointer: ([type, stride, address])=>answer(
            current()?.glIndexPointer(type >>> 0, stride | 0, wholeAddress(address))),
        glTexCoordPointer: ([size, type, stride, address])=>answer(
            current()?.glTexCoordPointer(size | 0, type >>> 0, stride | 0, wholeAddress(address))),
        glEdgeFlagPointer: ([stride, address])=>answer(
            current()?.glEdgeFlagPointer(stride | 0, wholeAddress(address))),
        glSecondaryColorPointerEXT: ([size, type, stride, address])=>answer(
            current()?.glSecondaryColorPointerEXT(size | 0, type >>> 0, stride | 0,
                wholeAddress(address))),
        glFogCoordPointerEXT: ([type, stride, address])=>answer(
            current()?.glFogCoordPointerEXT(type >>> 0, stride | 0, wholeAddress(address))),
        glEnableClientState: ([cap])=>answer(current()?.glEnableClientState(cap >>> 0)),
        glDisableClientState: ([cap])=>answer(current()?.glDisableClientState(cap >>> 0)),
        glInterleavedArrays: ([format, stride, address])=>answer(
            current()?.glInterleavedArrays(format >>> 0, stride | 0, wholeAddress(address))),
        glArrayElement: ([index])=>answer(current()?.glArrayElement(index | 0)),
        glDrawArrays: ([mode, first, count])=>
            answer(current()?.glDrawArrays(mode >>> 0, first | 0, count | 0)),
        glDrawElements: ([mode, count, type, indices])=>answer(
            current()?.glDrawElements(mode >>> 0, count | 0, type >>> 0, wholeAddress(indices))),
        glDrawRangeElementsEXT: ([mode, start, end, count, type, indices])=>answer(
            current()?.glDrawRangeElementsEXT(
                mode >>> 0, start >>> 0, end >>> 0, count | 0, type >>> 0, wholeAddress(indices))),
        glLockArraysEXT: ([first, count])=>
            answer(current()?.glLockArraysEXT(first | 0, count | 0)),
        glUnlockArraysEXT: ()=>answer(current()?.glUnlockArraysEXT()),

        // --- GL_ARB_vertex_buffer_object ---

        glGenBuffersARB: ([count, out])=>
            namesInto(out, current()?.glGenBuffersARB(count | 0)),
        glDeleteBuffersARB: ([count, list])=>answer(current()?.glDeleteBuffersARB(
            namesAt(list, count | 0))),
        glBindBufferARB: ([target, name])=>
            answer(current()?.glBindBufferARB(target >>> 0, name >>> 0)),
        glIsBufferARB: ([name])=>current()?.glIsBufferARB(name >>> 0) ?? GL.FALSE,
        glBufferDataARB: ([target, size, data, usage])=>answer(
            current()?.glBufferDataARB(target >>> 0, size | 0, wholeAddress(data) || null,
                usage >>> 0)),
        glBufferSubDataARB: ([target, offset, size, data])=>answer(
            current()?.glBufferSubDataARB(target >>> 0, offset | 0, size | 0, wholeAddress(data))),
        glMapBufferARB: ([target, access])=>
            answer(current()?.glMapBufferARB(target >>> 0, access >>> 0)),
        glUnmapBufferARB: ([target])=>answer(current()?.glUnmapBufferARB(target >>> 0)),
        glGetBufferParameterivARB: ([target, parameter, out])=>call(context=>writeQuery(
            out, context.glGetBufferParameterivARB(target >>> 0, parameter >>> 0), 'word')),
        glGetBufferPointervARB: ([target, parameter, out])=>call(context=>writeQuery(
            out, context.glGetBufferPointervARB(target >>> 0, parameter >>> 0), 'pointer')),

        // --- GL_ARB_vertex_program and GL_ARB_fragment_program ---

        glGenProgramsARB: ([count, out])=>
            namesInto(out, current()?.glGenProgramsARB(count | 0)),
        glDeleteProgramsARB: ([count, list])=>answer(current()?.glDeleteProgramsARB(
            namesAt(list, count | 0))),
        glIsProgramARB: ([name])=>current()?.glIsProgramARB(name >>> 0) ?? GL.FALSE,
        glBindProgramARB: ([target, name])=>
            answer(current()?.glBindProgramARB(target >>> 0, name >>> 0)),
        glProgramStringARB: ([target, format, length, string])=>answer(
            current()?.glProgramStringARB(target >>> 0, format >>> 0, length | 0,
                wholeAddress(string))),

        glProgramEnvParameter4fARB: ([target, index, x, y, z, w])=>answer(
            current()?.glProgramEnvParameter4fARB(target >>> 0, index >>> 0,
                [asFloat(x), asFloat(y), asFloat(z), asFloat(w)])),
        glProgramEnvParameter4fvARB: ([target, index, address])=>answer(
            current()?.glProgramEnvParameter4fARB(target >>> 0, index >>> 0,
                readF32Vector(address, parameterRoom))),
        glProgramEnvParameter4dARB: a=>answer(current()?.glProgramEnvParameter4fARB(
            a[0] >>> 0, a[1] >>> 0,
            [asDouble(a[2], a[3]), asDouble(a[4], a[5]), asDouble(a[6], a[7]),
                asDouble(a[8], a[9])])),
        glProgramEnvParameter4dvARB: ([target, index, address])=>answer(
            current()?.glProgramEnvParameter4fARB(
                target >>> 0, index >>> 0, readTyped('d', address, 4))),
        glProgramLocalParameter4fARB: ([target, index, x, y, z, w])=>answer(
            current()?.glProgramLocalParameter4fARB(target >>> 0, index >>> 0,
                [asFloat(x), asFloat(y), asFloat(z), asFloat(w)])),
        glProgramLocalParameter4fvARB: ([target, index, address])=>answer(
            current()?.glProgramLocalParameter4fARB(target >>> 0, index >>> 0,
                readF32Vector(address, parameterRoom))),
        glProgramLocalParameter4dARB: a=>answer(current()?.glProgramLocalParameter4fARB(
            a[0] >>> 0, a[1] >>> 0,
            [asDouble(a[2], a[3]), asDouble(a[4], a[5]), asDouble(a[6], a[7]),
                asDouble(a[8], a[9])])),
        glProgramLocalParameter4dvARB: ([target, index, address])=>answer(
            current()?.glProgramLocalParameter4fARB(target >>> 0, index >>> 0,
                readTyped('d', address, 4))),

        glGetProgramEnvParameterfvARB: ([target, index, out])=>once(
            current()?.glGetProgramEnvParameterfvARB(target >>> 0, index >>> 0),
            values=>writeQuery(out, values, 'float')),
        glGetProgramEnvParameterdvARB: ([target, index, out])=>once(
            current()?.glGetProgramEnvParameterfvARB(target >>> 0, index >>> 0),
            values=>writeQuery(out, values, 'double')),
        glGetProgramLocalParameterfvARB: ([target, index, out])=>once(
            current()?.glGetProgramLocalParameterfvARB(target >>> 0, index >>> 0),
            values=>writeQuery(out, values, 'float')),
        glGetProgramLocalParameterdvARB: ([target, index, out])=>once(
            current()?.glGetProgramLocalParameterfvARB(target >>> 0, index >>> 0),
            values=>writeQuery(out, values, 'double')),
        glGetProgramivARB: ([target, pname, out])=>call(context=>writeQuery(
            out, context.glGetProgramivARB(target >>> 0, pname >>> 0), 'word')),
        glGetProgramStringARB: ([target, pname, out])=>call(context=>{
            const bytes = context.glGetProgramStringARB(target >>> 0, pname >>> 0);
            if (bytes && wholeAddress(out) !== 0)
            {
                guest.setBytes(wholeAddress(out), bytes);
            }
        }),

        glVertexAttrib4NubARB: ([index, x, y, z, w])=>answer(
            current()?.glVertexAttrib4fARB(index >>> 0, (x & 0xff) / 255, (y & 0xff) / 255,
                (z & 0xff) / 255, (w & 0xff) / 255)),
        glVertexAttribPointerARB: ([index, size, type, normalised, stride, pointer])=>
            answer(current()?.glVertexAttribPointerARB(index >>> 0, size | 0, type >>> 0,
                asBoolean(normalised), stride | 0, wholeAddress(pointer))),
        glEnableVertexAttribArrayARB: ([index])=>
            answer(current()?.glEnableVertexAttribArrayARB(index >>> 0)),
        glDisableVertexAttribArrayARB: ([index])=>
            answer(current()?.glDisableVertexAttribArrayARB(index >>> 0)),
        glGetVertexAttribfvARB: ([index, pname, out])=>call(context=>writeQuery(
            out, context.glGetVertexAttribfvARB(index >>> 0, pname >>> 0), 'float')),
        glGetVertexAttribdvARB: ([index, pname, out])=>call(context=>writeQuery(
            out, context.glGetVertexAttribfvARB(index >>> 0, pname >>> 0), 'double')),
        glGetVertexAttribivARB: ([index, pname, out])=>call(context=>writeQuery(
            out, context.glGetVertexAttribfvARB(index >>> 0, pname >>> 0), 'word')),
        glGetVertexAttribPointervARB: ([index, pname, out])=>call(context=>writeQuery(
            out, context.glGetVertexAttribPointervARB(index >>> 0, pname >>> 0), 'pointer')),

        // --- the attribute stacks ---

        glPushAttrib: ([mask])=>answer(current()?.glPushAttrib(mask >>> 0)),
        glPopAttrib: ()=>answer(current()?.glPopAttrib()),
        glPushClientAttrib: ([mask])=>answer(current()?.glPushClientAttrib(mask >>> 0)),
        glPopClientAttrib: ()=>answer(current()?.glPopClientAttrib()),

        // --- pixels ---

        glDrawPixels: ([width, height, format, type, pixels])=>call(context=>{
            const unpack = unpackState(context);
            const needed = imageBytes(width | 0, height | 0, format >>> 0, type >>> 0, unpack);
            const texels = needed > 0 && wholeAddress(pixels) !== 0
                ? unpackImage(sourceAt(guest, wholeAddress(pixels), needed), width | 0,
                    height | 0, format >>> 0, type >>> 0, unpack)
                : null;
            context.glDrawPixels(width | 0, height | 0, format >>> 0, type >>> 0, texels);
        }),
        glCopyPixels: ([x, y, width, height, type])=>answer(
            current()?.glCopyPixels(x | 0, y | 0, width | 0, height | 0, type >>> 0)),
        glBitmap: a=>answer(current()?.glBitmap(
            a[0] | 0, a[1] | 0, asFloat(a[2]), asFloat(a[3]), asFloat(a[4]), asFloat(a[5]))),
    };
    Object.assign(implemented, handlers);
    Object.assign(implemented, laterEntryPoints({ once,
        current, call, answer, readTyped, writeQuery,
        guest,
        readName,
        readText: address=>labelAt(guest, address, SOURCE_LIMIT, 'latin1'),
    }));
    Object.assign(implemented, legacyEntryPoints({ current, answer, readTyped }));
    const debug = debugEntryPoints({
        current, call, answer, readTyped,
        guest,
        readText: address=>labelAt(guest, address, SOURCE_LIMIT, 'windows-1252'),
        callGuest: services.callGuest,
        allocate: services.scratch?.allocate,
        free: services.scratch?.free,
        divergence: (detail, severity)=>services.divergence?.('OpenGL', detail, severity),
    });
    Object.assign(implemented, debug.plain);
    family('glWindowPos', [2, 3], SIGNED, false, [0, 0, 0, 1],
        (context, v)=>context.glWindowPos3f(v[0], v[1], v[2]));
    // A version's name for what an extension brought, and an extension's
    // spelling of what has a core one, are the same handler.
    for (const name of [...Object.values(GL_VERSIONS).flat(),
        ...Object.values(GL_EXTENSIONS).flat()])
    {
        if (implemented[name])
        {
            continue;
        }
        const same = [`${name}ARB`, `${name}EXT`, name.replace(/(ARB|EXT)$/, '')]
            .find(candidate=>candidate !== name && implemented[candidate]);
        if (same)
        {
            implemented[name] = implemented[same];
        }
    }

    /**
     * glGetQueryObject{iv,uiv,i64v,ui64v}: a result not yet counted is waited
     * for, so these are among the calls that may wait.
     *
     * @returns {Record<string, (args: number[]) => number | Promise<number>>}
     */
    function queryResults(){
        /** @type {Record<string, (args: number[]) => number | Promise<number>>} */
        const forms = {};
        for (const [suffix, wide] of /** @type {[string, boolean][]} */ ([
            ['iv', false], ['uiv', false], ['i64v', true], ['ui64v', true],
        ]))
        {
            forms[`glGetQueryObject${suffix}`] = ([name, pname, out])=>{
                const context = current();
                if (!context)
                {
                    return 0;
                }
                /** @param {number[] | null} values */
                const write = values=>{
                    if (values && wholeAddress(out) !== 0)
                    {
                        if (wide)
                        {
                            const bytes = new Uint8Array(values.length * 8);
                            const view = new DataView(bytes.buffer);
                            values.forEach((value, k)=>view.setBigUint64(k * 8,
                                BigInt.asUintN(64, BigInt(Math.trunc(value))), true));
                            guest.setBytes(wholeAddress(out), bytes);
                        }
                        else
                        {
                            writeQuery(out, values.map(value=>Math.min(value, 0xffffffff)),
                                'word');
                        }
                    }
                    return 0;
                };
                // With a query buffer bound (4.4) the pointer is an offset
                // into it, and the answer is written there.
                if (context.glGetIntegerv(GL.QUERY_BUFFER_BINDING)?.[0])
                {
                    return onceDone(context.queryIntoBuffer(name >>> 0, pname >>> 0,
                        wholeAddress(out), wide, !suffix.startsWith('u'), null));
                }
                const answered = context.glGetQueryObject(name >>> 0, pname >>> 0);
                return answered instanceof Promise ? answered.then(write) : write(answered);
            };
            forms[`glGetQueryBufferObject${suffix}`] = ([name, buffer, pname, offset])=>onceDone(
                current()?.queryIntoBuffer(name >>> 0, pname >>> 0, offset | 0, wide,
                    !suffix.startsWith('u'), buffer >>> 0));
        }
        // GL_ARB_occlusion_query's names for 1.5's, which wait the same way.
        forms.glGetQueryObjectivARB = forms.glGetQueryObjectiv;
        forms.glGetQueryObjectuivARB = forms.glGetQueryObjectuiv;
        return forms;
    }

    /**
     * The calls here that may wait before they answer: a swap on the device
     * waits, once it is enough frames behind, for the oldest to finish, and a
     * read of pixels on the device for them to be drawn and copied back. Kept
     * apart from `implemented` so that `entry` never hands one out -- a
     * caller already on this side of the boundary has no thread to park.
     *
     * @type {Record<string, (args: number[]) => number | Promise<number>>}
     */
    const swaps = {
        /**
         * WGL_ARB_render_texture: the pbuffer's buffer is the image of the
         * current context's texture of its target until it is let go of,
         * read from the device as it is now.
         */
        wglBindTexImageARB: ([handle, buffer])=>{
            const pbuffer = wgl.pbufferOf(handle >>> 0);
            if (!pbuffer)
            {
                wgl.fail(WIN32_ERROR.INVALID_HANDLE);
                return 0;
            }
            const context = current();
            if (!pbufferHasBuffer(pbuffer, buffer >>> 0) || pbuffer.bound !== 0
                || pbuffer.textureFormat === WGL.NO_TEXTURE_ARB || !context)
            {
                wgl.fail(WIN32_ERROR.INVALID_DATA);
                return 0;
            }
            pbuffer.bound = buffer >>> 0;
            const drawable = wgl.pbufferDrawable(pbuffer);
            const right = (buffer >>> 0) === WGL.FRONT_RIGHT_ARB
                || (buffer >>> 0) === WGL.BACK_RIGHT_ARB;
            const blank = ()=>new Uint8Array(pbuffer.width * pbuffer.height * 4);
            const reading = right ? null
                : drawable ? context.readDrawable?.(drawable) ?? null : null;
            if (right)
            {
                // No stereo format here: the right buffer is none.
                pbufferImage(context, pbuffer, null);
                return 1;
            }
            if (!reading)
            {
                pbufferImage(context, pbuffer, blank());
                return 1;
            }
            return reading.then((/** @type {Uint8Array | null} */ texels)=>{
                pbufferImage(context, pbuffer, texels ?? blank());
                return 1;
            });
        },

        ...queryResults(),
        // A wait on a fence the device has not reached waits for it, up to
        // the timeout.
        glClientWaitSync: ([sync, flags, low, high])=>{
            const waited = current()?.glClientWaitSync(wholeAddress(sync), flags >>> 0,
                (high >>> 0) * 0x100000000 + (low >>> 0));
            return waited ?? SYNC.WAIT_FAILED;
        },
        glReadPixels: ([x, y, width, height, format, type, out])=>{
            const context = current();
            if (!context)
            {
                return 0;
            }
            wgl.meetBitmap(context);
            const packed = 'readPixelsTo' in context && typeof context.readPixelsTo === 'function'
                ? context.readPixelsTo(x | 0, y | 0, width | 0, height | 0, format >>> 0,
                    type >>> 0, wholeAddress(out), null)
                : context.glReadPixels(x | 0, y | 0, width | 0, height | 0, format >>> 0,
                    type >>> 0, wholeAddress(out));
            /** @param {Uint8Array | null} bytes */
            const write = bytes=>{
                if (bytes && wholeAddress(out) !== 0)
                {
                    guest.setBytes(wholeAddress(out), bytes);
                }
                return 0;
            };
            return packed instanceof Promise ? packed.then(write) : write(packed);
        },

        // 4.5's robustness: glReadPixels into a buffer of a size.
        glReadnPixels: ([x, y, width, height, format, type, size, out])=>{
            const context = current();
            if (!context)
            {
                return 0;
            }
            wgl.meetBitmap(context);
            const packed = 'readPixelsTo' in context && typeof context.readPixelsTo === 'function'
                ? context.readPixelsTo(x | 0, y | 0, width | 0, height | 0, format >>> 0,
                    type >>> 0, wholeAddress(out), size | 0)
                : context.glReadnPixels(x | 0, y | 0, width | 0, height | 0,
                    format >>> 0, type >>> 0, size | 0, wholeAddress(out));
            /** @param {Uint8Array | null} bytes */
            const write = bytes=>{
                if (bytes && wholeAddress(out) !== 0)
                {
                    guest.setBytes(wholeAddress(out), bytes);
                }
                return 0;
            };
            return packed instanceof Promise ? packed.then(write) : write(packed);
        },

        wglSwapBuffers: ([hdc])=>swap(hdc),

        /** The layer form, where layer bit 0 is the main plane. */
        wglSwapLayerBuffers: ([hdc, planes])=>((planes & 1) === 0 ? 0 : swap(hdc)),
    };

    Object.assign(swaps, debug.waiting);
    // GL_ARB_robustness's name for 4.5's, which waits the same way.
    swaps.glReadnPixelsARB = swaps.glReadnPixels;

    /**
     * What a read-back answers, done with once it is here: at once, or once
     * the device has given it back - a buffer a shader wrote, a level whose
     * texels the device holds alone. Zero to the guest either way.
     *
     * @template T
     * @param {T | Promise<T>} read @param {(value: T) => void} then
     * @returns {number | Promise<number>}
     */
    const whenRead = (read, then)=>{
        if (read instanceof Promise)
        {
            return read.then(value=>{
                then(value);
                return 0;
            });
        }
        then(read);
        return 0;
    };
    /**
     * Bytes a read-back answers, written into guest memory at `out`.
     *
     * @param {number} out @returns {(bytes: Uint8Array | null) => void}
     */
    const writeAt = out=>bytes=>{
        if (bytes && wholeAddress(out) !== 0)
        {
            guest.setBytes(wholeAddress(out), bytes);
        }
    };
    /**
     * @param {number} out @param {Uint8Array | Promise<Uint8Array | null> | null} bytes
     * @returns {number | Promise<number>}
     */
    const deliverRead = (out, bytes)=>whenRead(bytes, writeAt(out));
    /**
     * A read-back made on the current context, delivered: nothing without one.
     *
     * @param {(context: any) => any} read
     * @param {(value: any) => void} then
     * @returns {number | Promise<number>}
     */
    const readBack = (read, then)=>{
        const context = current();
        return context ? whenRead(read(context), then) : 0;
    };
    Object.assign(swaps, {
        glGetBufferSubDataARB: (/** @type {number[]} */ [target, offset, size, out])=>{
            const context = current();
            return context ? deliverRead(out, context.glGetBufferSubDataARB(target >>> 0,
                offset | 0, size | 0, storeReply)) : 0;
        },
        glGetNamedBufferSubData: (/** @type {number[]} */ [buffer, offset, size, out])=>{
            const context = current();
            return context ? deliverRead(out, context.namedBuffer('glGetBufferSubDataARB',
                buffer >>> 0, [offset | 0, size | 0, storeReply])) : 0;
        },
        // A compressed level's blocks: the device answers a level it holds alone.
        glGetCompressedTexImageARB: (/** @type {number[]} */ [target, level, out])=>readBack(
            context=>context.glGetCompressedTexImageARB(target >>> 0, level | 0), writeAt(out)),
        // A level's image: the device answers a level whose texels it holds alone.
        glGetTexImage: (/** @type {number[]} */ [target, level, format, type, out])=>readBack(
            context=>context.glGetTexImage(target >>> 0, level | 0, format >>> 0, type >>> 0,
                wholeAddress(out)),
            texels=>{
                const context = current();
                // A level kept as a sized format comes back packed already.
                if (texels && !(texels instanceof Uint8Array))
                {
                    if (wholeAddress(out) !== 0)
                    {
                        guest.setBytes(wholeAddress(out), texels.packed);
                    }
                    return;
                }
                const shape = texels && context.glGetTexLevelParameteriv(
                    target >>> 0, level | 0, GL.TEXTURE_WIDTH);
                const height = texels && context.glGetTexLevelParameteriv(
                    target >>> 0, level | 0, GL.TEXTURE_HEIGHT);
                if (texels && shape && height && wholeAddress(out) !== 0)
                {
                    const packed = packImage(texels, shape[0], height[0], format >>> 0,
                        type >>> 0, {
                            alignment: context.glGetIntegerv(GL.PACK_ALIGNMENT)[0],
                            rowLength: context.glGetIntegerv(GL.PACK_ROW_LENGTH)[0],
                            skipRows: context.glGetIntegerv(GL.PACK_SKIP_ROWS)[0],
                            skipPixels: context.glGetIntegerv(GL.PACK_SKIP_PIXELS)[0],
                        });
                    if (packed)
                    {
                        guest.setBytes(wholeAddress(out), packed);
                    }
                }
            }),
        glGetnTexImage: (/** @type {number[]} */ [target, level, format, type, size, out])=>
            readBack(context=>context.getnTexImage(false, target >>> 0, level | 0, format >>> 0,
                type >>> 0, size | 0, wholeAddress(out)), writeAt(out)),
        glGetTextureImage: (/** @type {number[]} */ [texture, level, format, type, size, out])=>
            readBack(context=>context.glGetTextureImage(texture >>> 0, level | 0, format >>> 0,
                type >>> 0, size | 0, wholeAddress(out)), writeAt(out)),
        glGetTextureSubImage: (/** @type {number[]} */ a)=>readBack(context=>
            context.glGetTextureSubImage(a[0] >>> 0, a[1] | 0, { x: a[2] | 0, y: a[3] | 0,
                z: a[4] | 0, width: a[5] | 0, height: a[6] | 0, depth: a[7] | 0 }, a[8] >>> 0,
            a[9] >>> 0, a[10] | 0, wholeAddress(a[11])), writeAt(a[11])),
    });
    // A live context can write a pack buffer at the supplied offset.
    // Recorded replies and native block copies may both park the caller.
    if (services.remote)
    {
        delete implemented.glGetCompressedTextureImage;
        delete implemented.glGetCompressedTextureSubImage;
        // cold: here and below, the read waits for the device
        swaps.glGetCompressedTexImageARB = ([target, level, out])=>readBack(context=>
            context.glGetCompressedTexImageARB(target >>> 0, level | 0, wholeAddress(out)),
        writeAt(out));
        // cold: as above
        swaps.glGetCompressedTextureImage = ([texture, level, size, out])=>readBack(context=>
            context.glGetCompressedTextureImage(texture >>> 0, level | 0, size | 0,
                wholeAddress(out)), writeAt(out));
        // cold: as above
        swaps.glGetCompressedTextureSubImage = a=>readBack(context=>
            context.glGetCompressedTextureSubImage(a[0] >>> 0, a[1] | 0,
                { x: a[2] | 0, y: a[3] | 0, z: a[4] | 0, width: a[5] | 0, height: a[6] | 0,
                    depth: a[7] | 0 }, a[8] | 0, wholeAddress(a[9])), writeAt(a[9]));
    }
    swaps.glGetnTexImageARB = swaps.glGetnTexImage;
    swaps.glGetCompressedTexImage = swaps.glGetCompressedTexImageARB;
    swaps.glGetBufferSubData = swaps.glGetBufferSubDataARB;

    /** @param {number} address @returns {import('./pixelformat.js').PixelFormat} */
    function readDescriptor(address){
        return readPixelFormatDescriptor(guest, wholeAddress(address));
    }

    /**
     * @type {Record<string, { handler: (args: number[]) => number | Promise<number> }>}
     */
    const table = {};
    for (const names of Object.values(ARGUMENT_WORDS))
    {
        for (const name of names)
        {
            table[name] = {
                handler: ()=>{
                    services.divergence?.('OpenGL', `${name} is not implemented: answered 0`,
                        'loss');
                    return 0;
                },
            };
        }
    }
    for (const [name, handler] of Object.entries({ ...implemented, ...swaps }))
    {
        if (!table[name])
        {
            // The two lists are the same specification seen twice, and a name
            // in one and not the other means the argument count was never
            // written down -- which is the failure this whole file exists to
            // prevent, so it is loud.
            throw new Error(`opengl: ${name} is implemented but its argument size is not declared`);
        }
        table[name].handler = handler;
    }
    // Every call into the host plays what the ring holds first, so that it
    // meets the context the program left.
    // One call in TIMED_EVERY is timed, its two halves apart: what the ring
    // it plays costs and what the call itself does, each standing for that
    // many calls -- the split the bridge's own sample of a crossing lacks.
    let untilTimed = TIMED_EVERY;
    const timed = { ringMs: 0, callMs: 0 };
    /**
     * Makes a call that reads the bytes of buffer objects once this side has them: at once, or
     * when the side that draws has answered (`storesAsked`).
     *
     * @param {(args: number[]) => number | Promise<number>} make @param {string} name
     * @param {number[]} args
     * @returns {number | Promise<number>}
     */
    const afterStores = (make, name, args)=>{
        drain();
        const context = current();
        const asked = context?.storesAsked(name, args[0],
            // Another call's may be an address, a number made anew where it is handed on.
            name.endsWith('Range') ? args[3] : 0) ?? NO_STORES;
        return asked.length === 0 ? make(args)
            : onceStored(make, name, args, context, [...asked]);
    };
    /**
     * Apart from `afterStores`, which would make a scope for the wait at every call.
     *
     * @param {(args: number[]) => number | Promise<number>} make @param {string} name
     * @param {number[]} args @param {any} context @param {number[]} asked  buffer objects
     * @returns {number | Promise<number>}
     */
    const onceStored = (make, name, args, context, asked)=>{
        storesFor[name] = (storesFor[name] ?? 0) + asked.length;
        const versions = asked.map(buffer=>context.storeVersion(buffer));
        const range = asked.length === 1 && (name === 'glGetBufferSubData'
            || name === 'glGetBufferSubDataARB' || name === 'glGetNamedBufferSubData');
        const coming = asked.map(buffer=>range
            ? context.bufferStore(buffer, args[1] | 0, args[2] | 0)
            : context.bufferStore(buffer));
        const answered = (/** @type {(Uint8Array | null)[]} */ stores)=>{
            stores.forEach((bytes, k)=>context.takeStore(asked[k], bytes, versions[k]));
            const before = acting, previous = storeReply;
            acting = context;
            try
            {
                // Written through another context meanwhile: asked for again.
                if (asked.some((buffer, k)=>context.storeVersion(buffer) !== versions[k]))
                {
                    return afterStores(make, name, args);
                }
                // A shorter reply cannot populate takeStore's complete cache.
                // Keep it for this getter alone, after the normal GL validation.
                storeReply = range && stores[0] && stores[0].length === (args[2] | 0)
                    ? { id: asked[0], bytes: stores[0] } : null;
                return make(args);
            }
            finally
            {
                acting = before;
                storeReply = previous;
            }
        };
        return coming.some(bytes=>bytes instanceof Promise)
            ? Promise.all(coming).then(answered) : answered(coming);
    };
    /** The buffer objects whose bytes were asked of the side that draws, by the call. */
    const storesFor = /** @type {Record<string, number>} */ ({});
    /**
     * Counts a question once it is answered. Apart from the handler, which would make a scope
     * for the closure at every question.
     *
     * @param {Promise<any>} coming @param {string} name @param {number} first
     * @param {number} began
     */
    const askedLater = (coming, name, first, began)=>{
        const said = ()=>doubts.asked(name, first, performance.now() - began);
        coming.then(said, said);
    };
    /**
     * What glGetError answers with the ring left as it is: a run in no doubt raises none. Null
     * where something in it is in doubt.
     *
     * @returns {number | null}
     */
    const errorUnread = ()=>{
        const context = current();
        const ring = context && rings.get(context);
        return ring && !ring.reader.pending() && context.errorFlag === GL.NO_ERROR
            ? doubts.errorAsked(ring, true) : null;
    };
    /** The handlers that answer at once, for a caller on this side that cannot wait.
     * @type {Record<string, (args: number[]) => number | Promise<number>>} */
    const atOnce = {};
    for (const [name, entry] of Object.entries(table))
    {
        const own = entry.handler;
        const asks = ASKS.test(name);
        const stand = doubts.wordsStand(name);
        const gives = /^glBufferData(ARB)?$/.test(name);
        const handler = gives ? (/** @type {number[]} */ args)=>{
            const answered = own(args);
            const context = current();
            const ring = context && rings.get(context);
            const element = args[0] === GL.ELEMENT_ARRAY_BUFFER;
            if (ring && (element || args[0] === GL.ARRAY_BUFFER))
            {
                // One refused is proved no more with the rest (`takeError`).
                ring.proved = true;
                keepStore(guest, ring.block, ring.epoch, context.drawSources[element ? 1 : 0],
                    args[1]);
            }
            return answered;
        } : doubts.harmless(name) ? own : (/** @type {number[]} */ args)=>{
            try
            {
                return own(args);
            }
            finally
            {
                unprove(name);
            }
        };
        const taken = (/** @type {number[]} */ args)=>{
            if (--untilTimed > 0)
            {
                drain();
                try
                {
                    return handler(args);
                }
                finally
                {
                    publishSources(stand);
                }
            }
            untilTimed = TIMED_EVERY;
            const began = performance.now();
            drain();
            const drained = performance.now();
            try
            {
                return handler(args);
            }
            finally
            {
                publishSources(stand);
                timed.ringMs += (drained - began) * TIMED_EVERY;
                timed.callMs += (performance.now() - drained) * TIMED_EVERY;
            }
        };
        const left = isDraw(name) ? drawsLeft.counter(name) : null;
        const told = left ? (/** @type {number[]} */ args)=>{
            const context = current();
            const ring = context && rings.get(context);
            left(args, ring ? ring.reader.blockInPlace() ?? copied(ring.block) : null);
            return taken(args);
        } : taken;
        const stored = services.remote && READS_STORES.test(name)
            ? (/** @type {number[]} */ args)=>afterStores(told, name, args) : told;
        const unread = name === 'glGetError' ? errorUnread : null;
        const made = atOnce[name] = !asks ? stored : args=>{
            const began = performance.now();
            const answered = unread?.() ?? stored(args);
            if (answered instanceof Promise)
            {
                askedLater(answered, name, args[0], began);
            }
            else
            {
                doubts.asked(name, args[0], performance.now() - began);
            }
            return answered;
        };
        // A call that filled its context's recording answers once that is on the queue: the
        // thread waits, where its turn could go on recording.
        entry.handler = services.remote || !onDevice ? made : args=>{
            const answered = made(args);
            const sent = root.filled();
            return sent ? onceSent(sent, answered) : answered;
        };
    }

    return {
        table,

        /** The wgl object itself, for whoever needs it without the marshalling. */
        wgl,

        /** Which entry points do something, for the test that checks the extension promise. */
        implemented: [...Object.keys(implemented), ...Object.keys(swaps)],

        /**
         * Runs `body` with the calling thread's current context, for GLU32,
         * whose quadrics, images and matrices draw through it; null without
         * one.
         *
         * @template T
         * @param {(context: any) => T} body
         * @returns {T | null}
         */
        withContext(body){
            drain();
            const context = current();
            const ring = context && rings.get(context);
            if (ring && ring.failed !== GL.NO_ERROR)
            {
                context.putError(ring.failed);
                ring.failed = GL.NO_ERROR;
            }
            try
            {
                return context ? body(context) : null;
            }
            finally
            {
                unprove('withContext');
                publishSources();
            }
        },

        /**
         * Plays the ring of each context current on a thread that holds `least` bytes or
         * more, between the engine's turns, as a call of that thread's would: how many. The
         * block is left alone, as nothing but the routines' own calls was made.
         *
         * @param {number} least
         */
        drainRings(least){
            turnDrain.least = least;
            turnDrain.played = 0;
            tebsOf.forEach(drainFull);
            return turnDrain.played;
        },

        /**
         * A named entry point for a caller already on this side of the boundary
         * (a bundle's site kernel, through the assembling caller): the same handler
         * the trap table binds, taking the same raw dwords a guest call pushes --
         * a GLfloat as its bits, a GLdouble as two words low first, a pointer as a
         * guest address -- so a kernel that reads a pointer out of guest memory hands
         * it straight through. Null for a name this library does not implement,
         * and for the calls that may wait.
         *
         * @param {string} name
         * @returns {((args: number[]) => number) | null}
         */
        entry: name=>(implemented[name]
            // The calls that may wait are not among these.
            ? /** @type {(args: number[]) => number} */ (atOnce[name])
            : null),

        /**
         * Presenting a frame, for gdi32's spelling of it.
         *
         * `SwapBuffers` lives in GDI32 and `wglSwapBuffers` in OPENGL32, and
         * they are the same operation -- most programs call the GDI one. It has
         * to reach this runtime rather than a second one, or the frame it
         * presents is not the frame the program drew.
         *
         * @param {number} hdc
         * @returns {number | Promise<number>} the caller's BOOL, once it may go on
         */
        swapBuffers(hdc){
            drain();
            publishSources();
            return swap(hdc);
        },

        /**
         * The pixel-format half of GDI, which gdi32 delegates to.
         *
         * These are opengl32's formats and gdi32's entry points: on Windows the
         * two are one negotiation, and a program that chooses through GDI and
         * creates a context through WGL has to be talking about the same list.
         */
        pixelFormat: {
            size: ()=>PIXELFORMATDESCRIPTOR.SIZE,
            count: ()=>PIXEL_FORMATS.length,
            /** @param {import('./pixelformat.js').PixelFormatInput} bytes */
            choose: bytes=>choosePixelFormat(decodePixelFormat(bytes)),
            /** @param {number} index @param {number} bytes */
            describe: (index, bytes)=>{
                if (index < 1 || index > PIXEL_FORMATS.length || bytes <= 0)
                {
                    return null;
                }
                return encodePixelFormat(PIXEL_FORMATS[index - 1])
                    .subarray(0, Math.min(bytes, PIXELFORMATDESCRIPTOR.SIZE));
            },
            // The format a drawable carries is WGL's record: SetPixelFormat
            // through GDI32 and wglCreateContext through OPENGL32 read one
            // entry, so a format set through the first is found by the second.
            /** @param {number} hdc @param {number} index */
            set: (hdc, index)=>wgl.SetPixelFormat(hdc, index),
            /** @param {number} hdc */
            get: hdc=>wgl.GetPixelFormat(hdc),
        },

        diagnostics: ()=>({
            contexts: contexts.size,
            // Where the last context's block lies: past 1 GiB each address in it is an object in
            // Chrome.
            blockAt,
            commandCalls: ringCalls,
            ringIndices: { ...ringIndices },
            ringLeft,
            ringUnbound,
            repeats: { left: repeatsLeft + leftNow(), forgotten: repeatsForgotten },
            doubts: doubts.report(),
            drawsLeft: drawsLeft.report(),
            glslPrograms: glslPrograms.linked,
            storesAsked: { ...storesFor },
            // Estimated from one call in TIMED_EVERY; a call that waits is
            // timed to the moment it hands back its promise.
            ringMs: Math.round(timed.ringMs),
            callMs: Math.round(timed.callMs),
            gpu: onDevice && madeContext ? root.diagnostics() : null,
            held: heldTextureBytes(contexts.values()),
            compressed: `${compressedDigest.count}:${compressedDigest.bytes}:`
                + compressedDigest.hash.toString(16),
            compressedList: compressedDigests.slice(),
            pixelList: pixelDigests.slice(),
            images: imageDigests.slice(),
            imageTimes: imageTimes.slice(),
            kept: keptImages.images.map(image=>({ index: image.index, width: image.width,
                height: image.height, rgba: toBase64(image.texels) })),
        }),
    };
}

/**
 * What the contexts' textures hold in this thread's memory, each share group
 * once: the texels of the levels kept here, and the blocks of the compressed
 * ones (the texels a compressed level decodes when read are not counted).
 *
 * @param {Iterable<{ shareGroup:
 *     ReturnType<typeof import('./objects.js').createShareGroup> }>} contexts
 */
export function heldTextureBytes(contexts){
    const groups = new Set();
    let texels = 0;
    let compressed = 0;
    let levels = 0;
    for (const context of contexts)
    {
        if (groups.has(context.shareGroup))
        {
            continue;
        }
        groups.add(context.shareGroup);
        for (const texture of context.shareGroup.textures.objects.values())
        {
            for (const level of texture?.levels?.values() ?? [])
            {
                levels++;
                // A compressed level decodes its texels when they are first
                // read: counted only once they are, never decoded to be counted.
                texels += ownBytes(level, 'texels')?.byteLength ?? 0;
                compressed += level.compressed?.bytes?.byteLength ?? 0;
            }
        }
    }
    return { levels, texels, compressed };
}
