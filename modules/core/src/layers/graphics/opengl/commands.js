/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The OpenGL calls a context's command ring carries (`../d3d8/commands.js`
 * for the record and the runner), made on the context in the order the
 * program made them.
 *
 * Every call here returns nothing and reads nothing of the program's memory
 * but what is copied into the record -- a vector of fixed size, a buffer's
 * data: state, bindings, the pointers an array is drawn from (kept, not
 * read), immediate-mode vertices, what a buffer object holds.
 * An error one raises is the context's error flag, which `glGetError` -- a
 * call into the host, which plays the ring first -- reads in order, so a
 * deferred call answers exactly what one made at once would. A call that
 * reads the program's memory (a draw from client arrays, an upload) or
 * answers something stays with the host.
 *
 * A record's arguments are the program's own dwords, decoded here as the
 * entry point's handler decodes them: an unsigned or signed integer, a
 * float's bits, a GLboolean's low byte, a double's two words. A pointer is one of
 * them: only a 32-bit program has these routines (`commandCode`), and a 64-bit one's
 * calls are the host's, its pointers whole.
 *
 * OpenGL 2.0's calls a frame makes most -- the program in use and its
 * uniforms, the attribute arrays, the buffer and framebuffer bindings,
 * separate blending and stencil -- ride the ring under their core names.
 * A uniform vector form whose elements are not a power of two bytes wide
 * (`glUniform3fv`, `glUniformMatrix3fv`) is the host's: a record's copy is
 * a count of elements of `1 << shift` bytes.
 *
 * A draw rides the ring while every array it may read is a buffer object's:
 * one of the program's memory would be read when the ring is played, after
 * the program may have written it again. Its indices are copied when no
 * element buffer is bound. The routines of the calls that bind buffers, set
 * pointers and enable arrays keep what the draw's routine checks in the
 * context's block (`GL_MIRRORS`), and the host writes the context's own after
 * each of its entries (`drawSources`).
 */

import { commandSet, commandWord, recordWords, walkWords, wordBase } from '../d3d8/commands.js';
import { SpanWords } from '../internal/span-words.js';
import { COMMAND } from '../seam/block.js';
import { BytePieces, ByteWindow, GuestSpan } from '../internal/guest-span.js';
import { GL_MIRRORS } from '../seam/routines/command.js';
import { GL } from './constants.js';
import { indicesAsTheyLie } from './gpu-layout.js';
import { indexKind } from './kept-ranges.js';

/** @param {number} word */
const asBoolean = word=>((word & 0xff) !== 0 ? 1 : 0);
/** A signed integer a colour parameter is given as, onto 0..1. @param {number} word */
const normaliseInt = word=>(2 * (word | 0) + 1) / 4294967295;

/**
 * How one argument is decoded: `u` an unsigned integer, `i` a signed one, `b` a GLboolean.
 *
 * @type {Record<string, (word: number) => number>}
 */
const DECODERS = {
    u: word=>word >>> 0,
    i: word=>word | 0,
    b: asBoolean,
};

/**
 * A call whose arguments go to the context method of the same name, decoded, one by one:
 * an array and a spread per call cost more than most of the calls do. Integers alone: a
 * fraction handed to a method found by its name is made on the heap (`listed`).
 *
 * @param {string} kinds  a letter an argument, up to six @param {string} method
 * @returns {import('../d3d8/commands.js').CommandEntry}
 */
const same = (kinds, method)=>{
    const args = kinds.length;
    const [a, b, c, d, e, f] = [...kinds].map(kind=>DECODERS[kind]);
    /** @type {((context: any, call: import('../d3d8/commands.js').CommandArgs) => any)[]} */
    const byCount = [
        context=>context[method](),
        (context, call)=>context[method](a(call.arg(0))),
        (context, call)=>context[method](a(call.arg(0)), b(call.arg(1))),
        (context, call)=>context[method](a(call.arg(0)), b(call.arg(1)), c(call.arg(2))),
        (context, call)=>context[method](a(call.arg(0)), b(call.arg(1)), c(call.arg(2)),
            d(call.arg(3))),
        (context, call)=>context[method](a(call.arg(0)), b(call.arg(1)), c(call.arg(2)),
            d(call.arg(3)), e(call.arg(4))),
        (context, call)=>context[method](a(call.arg(0)), b(call.arg(1)), c(call.arg(2)),
            d(call.arg(3)), e(call.arg(4)), f(call.arg(5))),
    ];
    return { args, make: byCount[args] };
};

/**
 * A call of floats alone, made as the context's list form of it (`glRotatefv` of
 * `glRotatef`), which reads them where the run holds the record's arguments.
 *
 * @param {number} count @param {string} method
 * @returns {import('../d3d8/commands.js').CommandEntry}
 */
const listed = (count, method)=>({
    args: count, make: (context, c)=>context[method](c.argFloats),
});

/**
 * The same of doubles, two words each.
 *
 * @param {number} count @param {string} method
 * @returns {import('../d3d8/commands.js').CommandEntry}
 */
const listedDoubles = (count, method)=>({
    args: count * 2, make: (context, c)=>context[method](c.argDoubles),
});

/**
 * One of a typed family - `glColor3f`, `glVertex2f` - made as the four-component list the
 * family comes down to, the missing components its defaults.
 *
 * @param {number} count @param {string} method @param {readonly number[]} defaults
 * @returns {import('../d3d8/commands.js').CommandEntry}
 */
const widened = (count, method, defaults)=>({
    args: count, make: (context, c)=>context[method](completed(c.argFloats, count, defaults)),
});

/**
 * The same of unsigned bytes, each an argument, onto 0..1.
 *
 * @param {number} count @param {string} method @param {readonly number[]} defaults
 * @returns {import('../d3d8/commands.js').CommandEntry}
 */
const widenedBytes = (count, method, defaults)=>({
    args: count,
    make: (context, c)=>{
        for (let i = 0; i < defaults.length; i++)
        {
            NUMBERS[i] = i < count ? (c.argInts[i] & 0xff) / 255 : defaults[i];
        }
        return context[method](NUMBERS);
    },
});

/**
 * The vector form of a typed family: `count` floats copied from the pointer.
 *
 * @param {number} count @param {string} method @param {readonly number[]} defaults
 * @returns {import('../d3d8/commands.js').CommandEntry}
 */
const vectored = (count, method, defaults)=>({
    args: 1, pointer: 0, bytes: count * 4,
    make: (context, c)=>context[method](completed(c.floats, count, defaults)),
});

/**
 * `count` of `floats` from `at`, the rest of the four `defaults`, in `NUMBERS`.
 *
 * @param {Float32Array} floats @param {number} count @param {readonly number[]} defaults
 * @param {number} [at]
 */
const completed = (floats, count, defaults, at = 0)=>{
    for (let i = 0; i < defaults.length; i++)
    {
        NUMBERS[i] = i < count ? floats[at + i] : defaults[i];
    }
    return NUMBERS;
};

/**
 * A parameter call's scalar form, made as the vector form with one value;
 * an integer form normalises a colour parameter, as the entry point does.
 *
 * @param {number} leading  the enums before the value
 * @param {'f' | 'i'} type @param {string} method @param {ReadonlySet<number>} colours
 * @returns {import('../d3d8/commands.js').CommandEntry}
 */
const parameter = (leading, type, method, colours)=>({
    args: leading + 1,
    make: (context, c)=>{
        const name = c.arg(leading - 1) >>> 0;
        const word = c.arg(leading);
        ONE_VALUE[0] = type === 'f' ? c.argFloats[leading]
            : colours.has(name) ? normaliseInt(word) : word | 0;
        return leading === 1 ? context[method](name, ONE_VALUE)
            : context[method](c.arg(0) >>> 0, name, ONE_VALUE);
    },
});

/** The one value a parameter call hands its vector form, read before it returns. */
const ONE_VALUE = [0];

/**
 * A parameter call's float vector form, as many values as its parameter
 * takes: four for the ones named, one for the rest. They go as the record's
 * floats were read: every setter copies what it keeps, and a display list
 * being compiled copies a float vector it records (`enter`).
 *
 * @param {string} method @param {readonly number[]} fours
 * @returns {import('../d3d8/commands.js').CommandEntry}
 */
const parameterVector = (method, fours)=>({
    args: 3, pointer: 2, choose: { arg: 1, cases: fours.map(name=>[name, 16]), otherwise: 4 },
    make: (context, c)=>context[method](c.arg(0) >>> 0, c.arg(1) >>> 0,
        c.first('floats', fours.includes(c.arg(1) >>> 0) ? 4 : 1)),
});

/**
 * A float vector as long as its parameter says -- four for a colour or a
 * position, three for a direction, one for the rest -- after `leading` words:
 * the light or face it is set on, and the parameter.
 *
 * @param {number} leading @param {string} method @param {Map<number, number>} sizes
 * @returns {import('../d3d8/commands.js').CommandEntry}
 */
const sizedVector = (leading, method, sizes)=>({
    args: leading + 1, pointer: leading,
    choose: { arg: leading - 1, cases: [...sizes].map(([name, count])=>[name, count * 4]),
        otherwise: 4 },
    make: (context, c)=>{
        const values = c.first('floats', sizes.get(c.arg(leading - 1) >>> 0) ?? 1);
        return leading === 1 ? context[method](c.arg(0) >>> 0, values)
            : context[method](c.arg(0) >>> 0, c.arg(1) >>> 0, values);
    },
});

const COLOURED = [GL.AMBIENT, GL.DIFFUSE, GL.SPECULAR];

/**
 * The vector and the matrix a call is given, made once: the context copies
 * what it keeps of either, as it must of the program's own memory, and a
 * typed array made per call is an allocation outside the heap.
 */
const VECTOR = new Float32Array(4);
/** Four numbers a list form is given, a byte's 255th among them, which a float would round. */
const NUMBERS = new Float64Array(4);
const MATRIX = new Float32Array(16);

/** @param {Float32Array} to @param {Float32Array} from */
const filled = (to, from)=>{
    for (let i = 0; i < to.length; i++)
    {
        to[i] = from[i];
    }
    return to;
};

/** @param {string} method @returns {import('../d3d8/commands.js').CommandEntry} */
const programParameterVector = method=>({
    args: 3, pointer: 2, bytes: 16,
    make: (context, c)=>context[method](c.arg(0) >>> 0, c.arg(1) >>> 0, filled(VECTOR, c.floats)),
});

/**
 * A four-float call's words 2 to 5 as `VECTOR`, the one the vector forms hand on.
 * @param {import('../d3d8/commands.js').CommandArgs} c
 */
const immediateVector = c=>{
    for (let i = 0; i < 4; i++)
    {
        VECTOR[i] = c.argFloats[2 + i];
    }
    return VECTOR;
};

/** @param {string} method @returns {import('../d3d8/commands.js').CommandEntry} */
const matrix = method=>({
    args: 1, pointer: 0, bytes: 64,
    make: (context, c)=>context[method](filled(MATRIX, c.floats)),
});

/**
 * The most a buffer's data copies into a record; past it the host reads the
 * program's memory itself, as it does without a ring.
 */
const BUFFER_BYTES = 16 * 1024;

/** And the most of a draw's indices: no more than the ring's slack (`COMMAND_SLACK`). */
const ELEMENT_BYTES = 16 * 1024;

/** What a ring's records name of objects: nothing, OpenGL's names being numbers. */
const NO_OBJECTS = /** @type {readonly any[]} */ (Object.freeze([]));

/** What `AT_ADDRESS` holds of the records between draws: nothing. */
const NO_RECORDS = new Uint8Array(0);
const NO_WORDS = new Uint32Array(0);

/** A record's words before its arguments. */
const HEADER = COMMAND.ARGS >>> 2;

/**
 * The record `playRing` makes with its indices named by the program's address
 * (`kept-ranges.js` RingIndices): its arguments, and its copy where it is `handed`.
 *
 * @type {import('../d3d8/commands.js').CommandArgs & {
 *     records: import('../internal/guest-span.js').ByteSource, from: number,
 *     all: import('../d3d8/commands.js').CommandWords, at: number, arguments: number,
 *     handed: boolean }}
 */
const AT_ADDRESS = /** @type {any} */ ({
    records: NO_RECORDS,
    from: 0,
    all: NO_WORDS,
    at: 0,
    arguments: 0,
    bytes: 0,
    handed: false,
    /** @param {number} index */
    arg: index=>commandWord(AT_ADDRESS.all, AT_ADDRESS.at + HEADER + index),
    /** @param {number} bytes */
    view: bytes=>{
        const start = dataOf();
        return AT_ADDRESS.records.subarray(start, start + bytes);
    },
    /** @param {number} bytes */
    window: bytes=>{
        AT_PART.source = AT_ADDRESS.records;
        AT_PART.from = dataOf();
        AT_PART.length = bytes;
        return AT_PART;
    },
});

/** Where the record's copy begins: `at` is its word in `all`, it begins at `from`. */
const dataOf = ()=>AT_ADDRESS.from + (HEADER + AT_ADDRESS.arguments) * 4;

/** What `AT_ADDRESS.window` answers, filled again by each draw. */
const AT_PART = new ByteWindow(NO_RECORDS, 0, 0);

/**
 * An elements draw's indices as the context reads them (`ringIndices`): the
 * copy, when the record holds one, else the offset into the bound buffer; or as
 * `playRing` names them by the program's address (`AT_ADDRESS`).
 *
 * @param {any} context @param {import('../d3d8/commands.js').CommandArgs} c
 * @param {string} name @param {number} count @param {number} type @param {number} indices
 */
const ringed = (context, c, name, count, type, indices)=>{
    if (c !== AT_ADDRESS)
    {
        return context.ringIndices(name, c.arg(count) | 0, c.arg(type) >>> 0, c.bytes)
            ? c.window(c.bytes) : c.arg(indices) >>> 0;
    }
    // Read by the draw it is made for and kept by none (`drawElementsWith`).
    AT_INDICES.at = c.arg(indices) >>> 0;
    AT_INDICES.copy = AT_ADDRESS.handed ? AT_ADDRESS.records : undefined;
    AT_INDICES.from = dataOf();
    return AT_INDICES;
};

/** What `ringed` hands a draw by address, filled again by the next. */
const AT_INDICES = /** @type {import('./kept-ranges.js').RingIndices} */ ({ at: 0,
    copy: undefined, from: 0 });

const NONE = new Set();
const VERTEX = [0, 0, 0, 1];
const COLOUR = [0, 0, 0, 1];

/** @type {Record<string, import('../d3d8/commands.js').CommandEntry>} */
const TABLE = {
    // --- capabilities, bindings, selectors ---
    glEnable: same('u', 'glEnable'),
    glDisable: same('u', 'glDisable'),
    glEnableClientState: { ...same('u', 'glEnableClientState'),
        mirror: GL_MIRRORS.enableClientState },
    glDisableClientState: { ...same('u', 'glDisableClientState'),
        mirror: GL_MIRRORS.disableClientState },
    glBindTexture: same('uu', 'glBindTexture'),
    glActiveTextureARB: same('u', 'glActiveTextureARB'),
    glClientActiveTextureARB: { ...same('u', 'glClientActiveTextureARB'),
        mirror: GL_MIRRORS.clientUnit },
    glBindBufferARB: { ...same('uu', 'glBindBufferARB'), mirror: GL_MIRRORS.bind },
    glBindProgramARB: same('uu', 'glBindProgramARB'),
    glMatrixMode: same('u', 'glMatrixMode'),
    glEnableVertexAttribArrayARB: { ...same('u', 'glEnableVertexAttribArrayARB'),
        mirror: GL_MIRRORS.enableAttrib },
    glDisableVertexAttribArrayARB: { ...same('u', 'glDisableVertexAttribArrayARB'),
        mirror: GL_MIRRORS.disableAttrib },
    glActiveStencilFaceEXT: same('u', 'glActiveStencilFaceEXT'),
    // --- fixed state ---
    glCullFace: same('u', 'glCullFace'),
    glFrontFace: same('u', 'glFrontFace'),
    glDepthFunc: same('u', 'glDepthFunc'),
    glDepthMask: same('b', 'glDepthMask'),
    glColorMask: same('bbbb', 'glColorMask'),
    glBlendFunc: same('uu', 'glBlendFunc'),
    glAlphaFunc: { args: 2,
        make: (context, c)=>{
            ONE_VALUE[0] = c.argFloats[1];
            return context.glAlphaFuncv(c.arg(0) >>> 0, ONE_VALUE);
        } },
    glStencilOp: same('uuu', 'glStencilOp'),
    glStencilFunc: same('uiu', 'glStencilFunc'),
    glStencilMask: same('u', 'glStencilMask'),
    glClearStencil: same('i', 'glClearStencil'),
    glClearColor: listed(4, 'glClearColorv'),
    glClearDepth: listedDoubles(1, 'glClearDepthv'),
    glDepthRange: listedDoubles(2, 'glDepthRangev'),
    glPolygonMode: same('uu', 'glPolygonMode'),
    glPolygonOffset: listed(2, 'glPolygonOffsetv'),
    glPolygonOffsetClamp: listed(3, 'glPolygonOffsetClampv'),
    glShadeModel: same('u', 'glShadeModel'),
    glScissor: same('iiii', 'glScissor'),
    glViewport: same('iiii', 'glViewport'),
    glDrawBuffer: same('u', 'glDrawBuffer'),
    glReadBuffer: same('u', 'glReadBuffer'),
    glLineWidth: listed(1, 'glLineWidthv'),
    glPointSize: listed(1, 'glPointSizev'),
    glClear: same('u', 'glClear'),
    // --- where arrays are drawn from: the pointer is kept, not read ---
    glVertexPointer: { ...same('iuiu', 'glVertexPointer'), mirror: GL_MIRRORS.vertexPointer },
    glTexCoordPointer: { ...same('iuiu', 'glTexCoordPointer'),
        mirror: GL_MIRRORS.texCoordPointer },
    glColorPointer: { ...same('iuiu', 'glColorPointer'), mirror: GL_MIRRORS.colorPointer },
    glNormalPointer: { ...same('uiu', 'glNormalPointer'), mirror: GL_MIRRORS.normalPointer },
    glVertexAttribPointerARB: { ...same('uiubiu', 'glVertexAttribPointerARB'),
        mirror: GL_MIRRORS.attribPointer },
    // --- draws from buffer objects, their indices copied ---
    glDrawArrays: { args: 3, arrays: true,
        make: (context, c)=>{
            context.ringArrays('glDrawArrays');
            return context.glDrawArrays(c.arg(0) >>> 0, c.arg(1) | 0, c.arg(2) | 0);
        } },
    glDrawElements: { args: 4, kept: true,
        elements: { count: 1, type: 2, indices: 3, most: ELEMENT_BYTES },
        make: (context, c)=>context.glDrawElements(c.arg(0) >>> 0, c.arg(1) | 0, c.arg(2) >>> 0,
            ringed(context, c, 'glDrawElements', 1, 2, 3)) },
    glDrawRangeElementsEXT: { args: 6, kept: true,
        elements: { count: 3, type: 4, indices: 5, most: ELEMENT_BYTES },
        make: (context, c)=>context.glDrawRangeElementsEXT(c.arg(0) >>> 0, c.arg(1) >>> 0,
            c.arg(2) >>> 0, c.arg(3) | 0, c.arg(4) >>> 0,
            ringed(context, c, 'glDrawRangeElementsEXT', 3, 4, 5)) },
    // --- buffer data: the bytes copied, up to what a record holds ---
    glBufferDataARB: { args: 4, pointer: 2, nullable: 'any', kept: true,
        count: { arg: 1, shift: 0, most: BUFFER_BYTES },
        make: (context, c)=>context.glBufferDataARB(c.arg(0) >>> 0, c.arg(1) | 0,
            c.arg(2) === 0 ? null : c.window(c.arg(1)), c.arg(3) >>> 0) },
    glBufferSubDataARB: { args: 4, pointer: 3,
        count: { arg: 2, shift: 0, most: BUFFER_BYTES },
        make: (context, c)=>context.glBufferSubDataARB(c.arg(0) >>> 0, c.arg(1) | 0,
            c.arg(2) | 0, c.window(c.arg(2))) },
    // --- matrices ---
    glLoadIdentity: same('', 'glLoadIdentity'),
    glPushMatrix: same('', 'glPushMatrix'),
    glPopMatrix: same('', 'glPopMatrix'),
    glLoadMatrixf: matrix('glLoadMatrixf'),
    glMultMatrixf: matrix('glMultMatrixf'),
    glTranslatef: listed(3, 'glTranslatefv'),
    glRotatef: listed(4, 'glRotatefv'),
    glScalef: listed(3, 'glScalefv'),
    glOrtho: listedDoubles(6, 'glOrthov'),
    glFrustum: listedDoubles(6, 'glFrustumv'),
    // --- program parameters ---
    glProgramEnvParameter4fvARB: programParameterVector('glProgramEnvParameter4fARB'),
    glProgramLocalParameter4fvARB: programParameterVector('glProgramLocalParameter4fARB'),
    glProgramEnvParameter4fARB: { args: 6,
        make: (context, c)=>context.glProgramEnvParameter4fARB(c.arg(0) >>> 0, c.arg(1) >>> 0,
            immediateVector(c)) },
    glProgramLocalParameter4fARB: { args: 6,
        make: (context, c)=>context.glProgramLocalParameter4fARB(c.arg(0) >>> 0, c.arg(1) >>> 0,
            immediateVector(c)) },
    // --- lights and fog: a frame sets them per object ---
    glLightfv: sizedVector(2, 'glLightfv', new Map([...COLOURED, GL.POSITION]
        .map(name=>/** @type {[number, number]} */ ([name, 4])).concat([[GL.SPOT_DIRECTION, 3]]))),
    glLightf: parameter(2, 'f', 'glLightfv', NONE),
    glFogfv: sizedVector(1, 'glFogfv', new Map([[GL.FOG_COLOR, 4]])),
    glFogf: parameter(1, 'f', 'glFogfv', NONE),
    glLightModelfv: sizedVector(1, 'glLightModelfv', new Map([[GL.LIGHT_MODEL_AMBIENT, 4]])),
    // --- texture environment, generation and parameters ---
    glTexEnvf: parameter(2, 'f', 'glTexEnvfv', new Set([GL.TEXTURE_ENV_COLOR])),
    glTexEnvi: parameter(2, 'i', 'glTexEnvfv', new Set([GL.TEXTURE_ENV_COLOR])),
    glTexEnvfv: parameterVector('glTexEnvfv', [GL.TEXTURE_ENV_COLOR]),
    glTexGenf: parameter(2, 'f', 'glTexGenfv', NONE),
    glTexGeni: parameter(2, 'i', 'glTexGenfv', NONE),
    glTexParameterf: parameter(2, 'f', 'glTexParameterfv', new Set([GL.TEXTURE_BORDER_COLOR])),
    glTexParameteri: parameter(2, 'i', 'glTexParameterfv', new Set([GL.TEXTURE_BORDER_COLOR])),
    // --- immediate mode: the values themselves, a draw at glEnd ---
    glBegin: same('u', 'glBegin'),
    glEnd: same('', 'glEnd'),
    glVertex2f: widened(2, 'glVertex4fv', VERTEX),
    glVertex3f: widened(3, 'glVertex4fv', VERTEX),
    glVertex2fv: vectored(2, 'glVertex4fv', VERTEX),
    glVertex3fv: vectored(3, 'glVertex4fv', VERTEX),
    glColor3f: widened(3, 'glColor4fv', COLOUR),
    glColor4f: widened(4, 'glColor4fv', COLOUR),
    glColor3ub: widenedBytes(3, 'glColor4fv', COLOUR),
    glColor4ub: widenedBytes(4, 'glColor4fv', COLOUR),
    glColor4ubv: { args: 1, pointer: 0, bytes: 4,
        make: (context, c)=>{
            for (let i = 0; i < 4; i++)
            {
                NUMBERS[i] = (c.words[0] >>> i * 8 & 0xff) / 255;
            }
            return context.glColor4fv(NUMBERS);
        } },
    glColor3fv: vectored(3, 'glColor4fv', COLOUR),
    glColor4fv: vectored(4, 'glColor4fv', COLOUR),
    glTexCoord2f: widened(2, 'glTexCoord4fv', VERTEX),
    glTexCoord2fv: vectored(2, 'glTexCoord4fv', VERTEX),
    glNormal3f: listed(3, 'glNormal3fv'),
    glNormal3fv: vectored(3, 'glNormal3fv', [0, 0, 0]),
};

/**
 * The texture generation parameters whose vector form takes one value; every
 * other takes four.
 */
TABLE.glTexGenfv = {
    args: 3, pointer: 2, choose: { arg: 1, cases: [[GL.TEXTURE_GEN_MODE, 4]], otherwise: 16 },
    make: (context, c)=>context.glTexGenfv(c.arg(0) >>> 0, c.arg(1) >>> 0,
        c.first('floats', (c.arg(1) >>> 0) === GL.TEXTURE_GEN_MODE ? 1 : 4)),
};

// --- OpenGL 1.3 to 2.0 under their core names, and the GLSL program's ---
Object.assign(TABLE, {
    glActiveTexture: same('u', 'glActiveTextureARB'),
    glClientActiveTexture: TABLE.glClientActiveTextureARB,
    glBindBuffer: TABLE.glBindBufferARB,
    glBufferData: TABLE.glBufferDataARB,
    glBufferSubData: TABLE.glBufferSubDataARB,
    glVertexAttribPointer: TABLE.glVertexAttribPointerARB,
    glEnableVertexAttribArray: TABLE.glEnableVertexAttribArrayARB,
    glDisableVertexAttribArray: TABLE.glDisableVertexAttribArrayARB,
    glBlendFuncSeparate: same('uuuu', 'glBlendFuncSeparate'),
    glBlendEquation: same('u', 'glBlendEquation'),
    glBlendEquationSeparate: same('uu', 'glBlendEquationSeparate'),
    glStencilFuncSeparate: same('uuiu', 'glStencilFuncSeparate'),
    glStencilOpSeparate: same('uuuu', 'glStencilOpSeparate'),
    glStencilMaskSeparate: same('uu', 'glStencilMaskSeparate'),
    glUseProgram: same('u', 'glUseProgram'),
});
TABLE.glBlendColor = listed(4, 'glBlendColorv');
TABLE.glBindFramebuffer = { args: 2,
    make: (context, c)=>context.bindFramebuffer(c.arg(0) >>> 0, c.arg(1) >>> 0, false) };
TABLE.glBindFramebufferEXT = { args: 2,
    make: (context, c)=>context.bindFramebuffer(c.arg(0) >>> 0, c.arg(1) >>> 0, true) };

/**
 * The most elements of a uniform vector form a record copies, a thousand
 * words at most, what the run decodes a record's copy through holds; past
 * it the host reads the program's memory itself.
 */
const UNIFORM_ELEMENTS = 256;
/** And of a matrix form. */
const UNIFORM_MATRICES = 64;

/** The calls that set a program's uniforms. */
function addUniforms(){
    for (const n of [1, 2, 3, 4])
    {
        for (const kind of /** @type {const} */ (['f', 'i']))
        {
            // The values as the vector form's are given: a view of that many, filled again.
            const values = kind === 'f' ? new Float32Array(n) : new Int32Array(n);
            TABLE[`glUniform${n}${kind}`] = {
                args: 1 + n,
                make: (context, c)=>{
                    const given = kind === 'f' ? c.argFloats : c.argInts;
                    for (let k = 0; k < n; k++)
                    {
                        values[k] = given[1 + k];
                    }
                    return context.uniform(c.arg(0) | 0, 1, values, kind, n);
                },
            };
            if (n === 3)
            {
                continue;
            }
            TABLE[`glUniform${n}${kind}v`] = {
                args: 3, pointer: 2,
                count: { arg: 1, shift: Math.log2(n * 4), most: UNIFORM_ELEMENTS },
                make: (context, c)=>context.uniform(c.arg(0) | 0, c.arg(1) | 0,
                    kind === 'f' ? c.first('floats', (c.arg(1) | 0) * n)
                        : c.first('ints', (c.arg(1) | 0) * n), kind, n),
            };
        }
    }
    for (const size of [2, 4])
    {
        TABLE[`glUniformMatrix${size}fv`] = {
            args: 4, pointer: 3,
            count: { arg: 1, shift: Math.log2(size * size * 4), most: UNIFORM_MATRICES },
            make: (context, c)=>context.uniformMatrix(c.arg(0) | 0, c.arg(1) | 0, c.arg(2) & 0xff,
                c.first('floats', (c.arg(1) | 0) * size * size), size, size),
        };
    }
}
addUniforms();
TABLE.glUniformMatrix2x4fv = {
    args: 4, pointer: 3,
    count: { arg: 1, shift: 5, most: UNIFORM_MATRICES },
    make: (context, c)=>context.uniformMatrix(c.arg(0) | 0, c.arg(1) | 0, c.arg(2) & 0xff,
        c.first('floats', (c.arg(1) | 0) * 8), 2, 4),
};
TABLE.glUniformMatrix4x2fv = {
    args: 4, pointer: 3,
    count: { arg: 1, shift: 5, most: UNIFORM_MATRICES },
    make: (context, c)=>context.uniformMatrix(c.arg(0) | 0, c.arg(1) | 0, c.arg(2) & 0xff,
        c.first('floats', (c.arg(1) | 0) * 8), 4, 2),
};

// A unit's texture coordinates in immediate mode, under the extension's names
// and the core's: a multitextured program makes one a vertex for each unit (a
// lightmap's beside the surface's), as many as its glVertex calls. Components
// not given are r 0 and q 1.
function addCoordinates(){
    for (const count of [2, 3, 4])
    {
        /** @param {any} context @param {number} unit @param {Float32Array} from @param {number} at */
        const coordinates = (context, unit, from, at)=>
            context.glMultiTexCoord4fvARB(unit, completed(from, count, VERTEX, at));
        /** @type {import('../d3d8/commands.js').CommandEntry} */
        const given = { args: 1 + count,
            make: (context, c)=>coordinates(context, c.arg(0) >>> 0, c.argFloats, 1) };
        /** @type {import('../d3d8/commands.js').CommandEntry} */
        const pointed = { args: 2, pointer: 1, bytes: count * 4,
            make: (context, c)=>coordinates(context, c.arg(0) >>> 0, c.floats, 0) };
        for (const suffix of ['ARB', ''])
        {
            TABLE[`glMultiTexCoord${count}f${suffix}`] = given;
            TABLE[`glMultiTexCoord${count}fv${suffix}`] = pointed;
        }
    }
}
addCoordinates();

/** The calls, numbered as the ring records them: their order here. */
const NAMES = /** @type {[string, number][]} */ (Object.keys(TABLE).map(name=>[name, 0]));

export const GL_COMMANDS = commandSet(NAMES, TABLE);

/** The elements draws by their record's slot: an array, read for every record played. */
const ELEMENTS = /** @type {(import('../d3d8/commands.js').CommandEntry | undefined)[]} */ ([]);
function indexElements(){
    for (const [name, entry] of Object.entries(TABLE))
    {
        if (entry.elements)
        {
            ELEMENTS[GL_COMMANDS.commandSlot(name)] = entry;
        }
    }
}
indexElements();

/** How a ring's elements draw names its indices by the program's address (`markRing`). */
export const RING_KEPT = 1;
export const RING_HANDED = 2;

/**
 * The elements draws of a ring's run whose copied indices are still the bytes at the
 * program's address, unwritten since `since` (`kept-ranges.js` stillAt), as pairs: word
 * offset, then `RING_KEPT` (both sides keep the range) or `RING_HANDED` (the copy goes with
 * the address). Only draws that may go as they lie are asked; the play decides by state.
 * @param {import('../internal/guest-span.js').ByteSource} records  whole records
 * @param {number} since @param {import('./kept-ranges.js').Keep | null | undefined} keep
 * @returns {{ draws: number[], count: number, written: number }} the first `count` of
 *     `draws`; `written`: draws written since the copy; filled again by the next call
 */
export function markRing(records, since, keep){
    const draws = MARKED.draws;
    MARKED.count = 0;
    MARKED.written = 0;
    if (!keep)
    {
        return MARKED;
    }
    const all = walkWords(records, WALKED);
    const base = wordBase(records);
    const words = records.length >>> 2;
    for (let at = 0; at < words;)
    {
        const length = commandWord(all, base + at + 1) >>> 2;
        if (length === 0 || at + length > words)
        {
            break;
        }
        const entry = ELEMENTS[commandWord(all, base + at)];
        const elements = entry?.elements;
        if (entry && elements)
        {
            const args = base + at + HEADER;
            const count = commandWord(all, args + elements.count) | 0;
            const type = commandWord(all, args + elements.type) >>> 0;
            const address = commandWord(all, args + elements.indices) >>> 0;
            // 16- or 32-bit indices, by `indicesAsTheyLie`.
            const bytes = count > 0 ? count * (type === GL.UNSIGNED_INT ? 4 : 2) : 0;
            const how = indicesAsTheyLie(commandWord(all, args) >>> 0, type, address, false,
                false, null) && bytes > 0 && (length - HEADER - entry.args) * 4 >= bytes
                ? keep.stillAt(indexKind(type), address, bytes, since) : null;
            if (how === 'written')
            {
                MARKED.written++;
            }
            else if (how)
            {
                // Written over rather than emptied: an emptied list gives back its room.
                draws[MARKED.count++] = at;
                draws[MARKED.count++] = how === 'kept' ? RING_KEPT : RING_HANDED;
            }
        }
        at += length;
    }
    return MARKED;
}

/** The words of `markRing`'s walk and then `ringRun`'s, and those `playPieces` reads. */
const WALKED = new SpanWords();
const PIECES = new SpanWords();

/** `markRing`'s answer, its own. */
const MARKED = { draws: /** @type {number[]} */ ([]), count: 0, written: 0 };

/**
 * `playRing`'s own run, filled again by each: its pieces, and each kept draw's whole record
 * by its piece (offset, end, in words). The run's call takes the pieces' bytes as it is made -
 * the wire copies them, a context here reads them - and keeps none of them.
 */
const RUN = {
    pieces: new BytePieces(NO_RECORDS, new Uint32Array(64), new Uint8Array(32), 0),
    /** @type {number[]} */
    whole: [],
    /** @type {import('../internal/guest-span.js').ByteSource} */
    records: NO_RECORDS,
    playing: 0,
    /** A kept draw's whole record, for a play that makes it from its copy. */
    copies: {
        /** @param {number} piece */
        record: piece=>RUN.records.subarray(RUN.whole[piece * 2] * 4,
            RUN.whole[piece * 2 + 1] * 4),
    },
};

/**
 * Plays a run of a context's ring as one `commands` call, which a remote context sends whole.
 * A draw still at the program's address (`markRing`) is a marked piece named by address, its
 * copy left out where both sides keep it; one `ringByAddress` refuses is made from its record.
 * @param {any} context
 * @param {import('../internal/guest-span.js').ByteSource} records  whole records
 * @param {number} since  `keptLooks` before the ring was last read: every record is newer
 * @param {{ kept: number, handed: number, written: number }} named  draws counted by mark
 * @returns {number} how many calls were made
 */
export function playRing(context, records, since, named){
    RUN.playing++;
    try
    {
        return ringRun(context, records, since, named);
    }
    finally
    {
        RUN.playing--;
        // Nothing of the run is held past it.
        if (RUN.playing === 0)
        {
            RUN.pieces.records = NO_RECORDS;
            RUN.records = NO_RECORDS;
        }
    }
}

/**
 * `RUN.copies` of a nested run. Apart from `ringRun`: the closure there had every run make a
 * scope for it.
 *
 * @param {import('../internal/guest-span.js').ByteSource} records
 * @param {number[]} whole  as `RUN`'s
 */
const copiesOf = (records, whole)=>({
    /** @param {number} piece */
    record: piece=>records.subarray(whole[piece * 2] * 4, whole[piece * 2 + 1] * 4),
});

/**
 * `playRing`'s run.
 *
 * @param {any} context @param {import('../internal/guest-span.js').ByteSource} records
 * @param {number} since @param {{ kept: number, handed: number, written: number }} named
 */
function ringRun(context, records, since, named){
    const marked = context.ringMarks(records, since);
    named.written += marked.written;
    const draws = marked.draws;
    const marks = marked.count;
    // At most a piece before each draw, the draw's, and one after the last.
    const most = marks + 1;
    // Its own while it is the only run: a run made inside another (a call that drains a ring)
    // has lists of its own.
    const nested = RUN.playing > 1;
    const pieces = nested ? new BytePieces(records, new Uint32Array(most * 2),
        new Uint8Array(most), 0) : RUN.pieces;
    if (pieces.marks.length < most)
    {
        pieces.cuts = new Uint32Array(most * 4);
        pieces.marks = new Uint8Array(most * 2);
    }
    pieces.records = records;
    const cuts = pieces.cuts;
    const kinds = pieces.marks;
    if (marks === 0)
    {
        cuts[0] = 0;
        cuts[1] = records.length;
        kinds[0] = 0;
        pieces.count = 1;
        return context.commands(pieces, null);
    }
    const all = walkWords(records, WALKED);
    const base = wordBase(records);
    const words = records.length >>> 2;
    /** @type {number[]} */
    const whole = nested ? [] : RUN.whole;
    let count = 0;
    let from = 0;
    for (let i = 0; i < marks; i += 2)
    {
        const at = draws[i];
        const how = draws[i + 1];
        const end = at + (commandWord(all, base + at + 1) >>> 2);
        if (at > from)
        {
            kinds[count] = 0;
            cuts[count * 2] = from * 4;
            cuts[count * 2 + 1] = at * 4;
            count++;
        }
        kinds[count] = how;
        cuts[count * 2] = at * 4;
        if (how === RING_KEPT)
        {
            named.kept++;
            const entry = /** @type {import('../d3d8/commands.js').CommandEntry} */ (
                ELEMENTS[commandWord(all, base + at)]);
            whole[count * 2] = at;
            whole[count * 2 + 1] = end;
            cuts[count * 2 + 1] = (at + HEADER + entry.args) * 4;
        }
        else
        {
            named.handed++;
            cuts[count * 2 + 1] = end * 4;
        }
        count++;
        from = end;
    }
    if (from < words)
    {
        kinds[count] = 0;
        cuts[count * 2] = from * 4;
        cuts[count * 2 + 1] = records.length;
        count++;
    }
    pieces.count = count;
    if (nested)
    {
        return context.commands(pieces, copiesOf(records, whole));
    }
    RUN.records = records;
    return context.commands(pieces, RUN.copies);
}

/**
 * Makes a ring's run as `playRing` gives it, the same on either side.
 * @param {any} context
 * @param {BytePieces} pieces  each marked 0, `RING_KEPT` or `RING_HANDED`
 * @param {{ record: (piece: number) => import('../internal/guest-span.js').ByteSource } | null}
 *     copies  a kept draw's whole record
 * @param {(name: string, hr: number) => void} refused
 * @returns {number} how many calls were made
 */
export function playPieces(context, pieces, copies, refused){
    let made = 0;
    const { records, cuts, marks, base, cutsAt, marksAt } = pieces;
    // Its own where a run is made inside another, which walks its words on after it.
    const near = records instanceof GuestSpan
        ? (RUN.playing > 1 ? new SpanWords() : PIECES).of(records) : null;
    for (let piece = 0; piece < pieces.count; piece++)
    {
        const from = base + cuts[cutsAt + piece * 2];
        const to = base + cuts[cutsAt + piece * 2 + 1];
        const how = marks[marksAt + piece];
        if (how !== RING_KEPT && how !== RING_HANDED)
        {
            made += GL_COMMANDS.runCommands(context, records, NO_OBJECTS, refused, from, to);
            continue;
        }
        const all = near ?? recordWords(records);
        const at = wordBase(records) + (from >>> 2);
        const entry = ELEMENTS[commandWord(all, at)];
        const elements = entry?.elements;
        if (!entry || !elements || ((to - from) >>> 2) < HEADER + entry.args)
        {
            refused('commands', 0);
            break;
        }
        if (!context.ringByAddress(commandWord(all, at + HEADER) >>> 0,
            commandWord(all, at + HEADER + elements.type) >>> 0,
            commandWord(all, at + HEADER + elements.indices) >>> 0))
        {
            made += how === RING_HANDED
                ? GL_COMMANDS.runCommands(context, records, NO_OBJECTS, refused, from, to)
                : GL_COMMANDS.runCommands(context,
                    /** @type {NonNullable<typeof copies>} */ (copies).record(piece), NO_OBJECTS,
                    refused);
            continue;
        }
        AT_ADDRESS.records = records;
        AT_ADDRESS.from = from;
        AT_ADDRESS.all = all;
        AT_ADDRESS.at = at;
        AT_ADDRESS.bytes = how === RING_HANDED ? to - from - (HEADER + entry.args) * 4 : 0;
        AT_ADDRESS.arguments = entry.args;
        AT_ADDRESS.handed = how === RING_HANDED;
        entry.make(context, /** @type {any} */ (AT_ADDRESS));
        AT_ADDRESS.records = NO_RECORDS;
        AT_ADDRESS.all = NO_WORDS;
        AT_INDICES.copy = undefined;
        AT_PART.source = NO_RECORDS;
        made++;
    }
    return made;
}
