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
 * them: a 64-bit program's record is the same (`gl-command.js`), and a call of its with a
 * pointer past 4 GiB, which a dword does not hold, is the host's.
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

import { loseToRoom } from '../internal/lost-rooms.js';
import {
    commandSet, commandWord, placedRecords, walkWords, wordBase,
} from '../d3d8/commands.js';
import { lastingSpanWords, SpanWords } from '../internal/span-words.js';
import { COMMAND, GL_RECORD_BYTES } from '../seam/block.js';
import { BytePieces, ByteWindow } from '../internal/guest-span.js';
import { GL_MIRRORS } from '../seam/routines/command.js';
import { GL } from './constants.js';
import { indicesAsTheyLie } from './gpu-layout.js';
import { indexKind } from './kept-ranges.js';
import { OTHER_NAMES, PROOFS, REPEATS } from './proofs.js';

/** @param {number} word */
const asBoolean = word=>((word & 0xff) !== 0 ? 1 : 0);
/** A signed integer a colour parameter is given as, onto 0..1. @param {number} word */
const normaliseInt = word=>(2 * (word | 0) + 1) / 4294967295;

/** The longest string of a debug mark a record takes, with its terminator. */
const MESSAGE_BYTES = 256;

/** Strings read before, by a hash of theirs: a program marks its frames alike. */
const TEXTS = /** @type {string[]} */ (new Array(256).fill(''));
/** A byte of a record's copy. @param {Uint32Array} words @param {number} at */
const letterAt = (words, at)=>(words[at >>> 2] >>> ((at & 3) << 3)) & 0xff;

/**
 * A string a record copied (`CommandShape.text`), as `latin1At` reads it where it lay: the one
 * read before where it is the same.
 *
 * @param {import('../d3d8/commands.js').CommandArgs} c @param {number} length  the argument
 */
const textIn = (c, length)=>{
    const { words } = c;
    const told = c.argInts[length];
    const most = told < 0 ? c.bytes : Math.min(told, c.bytes);
    let end = 0;
    let hash = 0;
    for (; end < most; end++)
    {
        const letter = letterAt(words, end);
        if (told < 0 && letter === 0)
        {
            break;
        }
        hash = Math.imul(hash ^ letter, 0x01000193);
    }
    const place = (hash ^ hash >>> 8 ^ end) & 0xff;
    const known = TEXTS[place];
    let same = known.length === end;
    for (let at = 0; same && at < end; at++)
    {
        same = known.charCodeAt(at) === letterAt(words, at);
    }
    return same ? known : TEXTS[place] = textOf(words, end);
};
/** @param {Uint32Array} words @param {number} end */
const textOf = (words, end)=>{
    let text = '';
    for (let at = 0; at < end; at++)
    {
        text += String.fromCharCode(letterAt(words, at));
    }
    return text;
};

/**
 * A call of integers alone, made of the record's words where they lie. Each is written out: by
 * a letter an argument and a method's name, decoding cost more than most of the calls do.
 * A fraction handed on so is made on the heap (`listed`).
 *
 * @param {number} args
 * @param {(gl: any, words: Int32Array, at: number) => number | void} play
 * @param {NonNullable<import('../d3d8/commands.js').CommandEntry['mirror']>} [mirror]
 * @returns {import('../d3d8/commands.js').CommandEntry}
 */
const direct = (args, play, mirror)=>(mirror ? { args, play, mirror } : { args, play });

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
 * The floats after the enums are the vector itself. A display list keeps
 * its own copy, just as it does for a pointer parameter.
 *
 * @param {number} leading @param {string} method @param {number} [count]
 * @returns {import('../d3d8/commands.js').CommandEntry}
 */
const inlineFloats = (leading, method, count = 1)=>({
    args: leading + count, inline: count,
    make: (context, c)=>leading === 1 ? context[method](c.arg(0), c.first('floats', count))
        : context[method](c.arg(0), c.arg(1), c.first('floats', count)),
});

/**
 * An integer colour is normalised at the entry point, without rounding it to a float.
 * @param {string} method @param {number} [colour]
 * @returns {import('../d3d8/commands.js').CommandEntry}
 */
const integerParameter = (method, colour)=>({
    args: 3, inline: 1,
    make: (context, c)=>{
        const name = c.arg(1);
        if (name === colour)
        {
            const value = c.first('doubles', 1);
            value[0] = normaliseInt(c.ints[0]);
            return context[method](c.arg(0), name, value);
        }
        return context[method](c.arg(0), name, c.first('ints', 1));
    },
});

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

/** The parameters of a light or a face that are four floats. @param {number} more  one beside the
 * three colours @returns {Map<number, number>} */
const fours = more=>new Map([[GL.AMBIENT, 4], [GL.DIFFUSE, 4], [GL.SPECULAR, 4], [more, 4]]);

/** Four numbers a list form is given, a byte's 255th among them, which a float would round. */
const NUMBERS = new Float64Array(4);
/** The four floats of a program parameter, for the context to copy, and their words. */
const PARAMETER = new Float32Array(4);
const PARAMETER_WORDS = new Int32Array(PARAMETER.buffer);
/**
 * A program parameter's vector, the call a frame makes most: the pointer's place in the
 * arguments, then the floats.
 *
 * @param {(gl: any, target: number, index: number, values: Float32Array) => void} set
 * @returns {import('../d3d8/commands.js').CommandEntry}
 */
const programParameterVector = set=>({
    args: 3, pointer: 2, bytes: 16,
    play: (gl, w, at)=>{
        for (let k = 0; k < 4; k++)
        {
            PARAMETER_WORDS[k] = w[at + 3 + k];
        }
        set(gl, w[at] >>> 0, w[at + 1] >>> 0, PARAMETER);
    },
});

/** The most textures a record names with their priorities, as many words as a run's scratch has:
 * more are the host's to read. */
const PRIORITIES = 512;
/** @typedef {{ names: Uint32Array, priorities: Float32Array, words: Uint32Array }} Prioritized */
/** What a record of so many is read into, by how many: most name one. @type {Prioritized[]} */
const PRIORITIZED = [];
/** @param {number} count @returns {Prioritized} */
const prioritized = count=>{
    const priorities = new Float32Array(count);
    return { names: new Uint32Array(count), priorities, words: new Uint32Array(priorities.buffer) };
};

/** glPrioritizeTextures: the names, then as many priorities. */
const PRIORITIZE = /** @type {import('../d3d8/commands.js').CommandEntry} */ ({
    args: 3, pointer: 1, second: 2, count: { arg: 0, shift: 3, most: PRIORITIES },
    play: (gl, w, at)=>{
        const count = w[at];
        const into = count <= 64 ? PRIORITIZED[count] ??= prioritized(count) : prioritized(count);
        for (let k = 0; k < count; k++)
        {
            into.names[k] = w[at + 3 + k];
            into.words[k] = w[at + 3 + count + k];
        }
        gl.glPrioritizeTextures(into.names, into.priorities);
    },
});

/** @param {string} method @returns {import('../d3d8/commands.js').CommandEntry} */
const matrix = method=>({
    args: 1, pointer: 0, bytes: 64,
    make: (context, c)=>context[method](c.first('floats', 16)),
});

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
 *     handed: boolean, taken: import('./kept-ranges.js').KeptRange | null }}
 */
const AT_ADDRESS = /** @type {any} */ ({
    records: NO_RECORDS,
    from: 0,
    all: NO_WORDS,
    at: 0,
    arguments: 0,
    bytes: 0,
    handed: false,
    taken: null,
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
    AT_INDICES.taken = AT_ADDRESS.taken;
    return AT_INDICES;
};

/**
 * Whether an elements draw is a twin's alone (`passedOn`). One that names its indices by
 * address is made on both sides, which keep the same ranges by it.
 *
 * @param {any} context @param {import('../d3d8/commands.js').CommandArgs} c
 * @param {number} count @param {number} type
 */
const elementsPassedOn = (context, c, count, type)=>c !== AT_ADDRESS
    && context.passedOn(c.arg(0) >>> 0, count, type);

/** What `ringed` hands a draw by address, filled again by the next. */
const AT_INDICES = /** @type {import('./kept-ranges.js').RingIndices} */ ({ at: 0,
    copy: undefined, from: 0, taken: null });

const VERTEX = [0, 0, 0, 1];
const COLOUR = [0, 0, 0, 1];

/** @type {Record<string, import('../d3d8/commands.js').CommandEntry>} */
const TABLE = {
    // --- capabilities, bindings, selectors ---
    glEnable: direct(1, (gl, w, at)=>gl.glEnable(w[at] >>> 0)),
    glDisable: direct(1, (gl, w, at)=>gl.glDisable(w[at] >>> 0)),
    glEnableClientState: direct(1, (gl, w, at)=>gl.glEnableClientState(w[at] >>> 0),
        GL_MIRRORS.enableClientState),
    glDisableClientState: direct(1, (gl, w, at)=>gl.glDisableClientState(w[at] >>> 0),
        GL_MIRRORS.disableClientState),
    glBindTexture: direct(2, (gl, w, at)=>gl.glBindTexture(w[at] >>> 0, w[at + 1] >>> 0),
        GL_MIRRORS.texture),
    glActiveTextureARB: direct(1, (gl, w, at)=>gl.glActiveTextureARB(w[at] >>> 0),
        GL_MIRRORS.activeUnit),
    glClientActiveTextureARB: direct(1, (gl, w, at)=>gl.glClientActiveTextureARB(w[at] >>> 0),
        GL_MIRRORS.clientUnit),
    glBindBufferARB: direct(2, (gl, w, at)=>gl.glBindBufferARB(w[at] >>> 0, w[at + 1] >>> 0),
        GL_MIRRORS.bind),
    glBindProgramARB: direct(2, (gl, w, at)=>gl.glBindProgramARB(w[at] >>> 0, w[at + 1] >>> 0),
        GL_MIRRORS.assemblyProgram),
    glMatrixMode: direct(1, (gl, w, at)=>gl.glMatrixMode(w[at] >>> 0), GL_MIRRORS.matrixMode),
    glEnableVertexAttribArrayARB: direct(1, (gl, w, at)=>gl.glEnableVertexAttribArrayARB(
        w[at] >>> 0), GL_MIRRORS.enableAttrib),
    glDisableVertexAttribArrayARB: direct(1, (gl, w, at)=>gl.glDisableVertexAttribArrayARB(
        w[at] >>> 0), GL_MIRRORS.disableAttrib),
    glActiveStencilFaceEXT: direct(1, (gl, w, at)=>gl.glActiveStencilFaceEXT(w[at] >>> 0)),
    // --- fixed state ---
    glCullFace: direct(1, (gl, w, at)=>gl.glCullFace(w[at] >>> 0)),
    glFrontFace: direct(1, (gl, w, at)=>gl.glFrontFace(w[at] >>> 0)),
    glDepthFunc: direct(1, (gl, w, at)=>gl.glDepthFunc(w[at] >>> 0)),
    glDepthMask: direct(1, (gl, w, at)=>gl.glDepthMask(asBoolean(w[at]))),
    glColorMask: direct(4, (gl, w, at)=>gl.glColorMask(asBoolean(w[at]), asBoolean(w[at + 1]),
        asBoolean(w[at + 2]), asBoolean(w[at + 3]))),
    glBlendFunc: direct(2, (gl, w, at)=>gl.glBlendFunc(w[at] >>> 0, w[at + 1] >>> 0)),
    glAlphaFunc: inlineFloats(1, 'glAlphaFuncv'),
    glStencilOp: direct(3, (gl, w, at)=>gl.glStencilOp(w[at] >>> 0, w[at + 1] >>> 0,
        w[at + 2] >>> 0)),
    glStencilFunc: direct(3, (gl, w, at)=>gl.glStencilFunc(w[at] >>> 0, w[at + 1],
        w[at + 2] >>> 0)),
    glStencilMask: direct(1, (gl, w, at)=>gl.glStencilMask(w[at] >>> 0)),
    glClearStencil: direct(1, (gl, w, at)=>gl.glClearStencil(w[at])),
    glClearColor: listed(4, 'glClearColorv'),
    glClearDepth: listedDoubles(1, 'glClearDepthv'),
    glDepthRange: listedDoubles(2, 'glDepthRangev'),
    glPolygonMode: direct(2, (gl, w, at)=>gl.glPolygonMode(w[at] >>> 0, w[at + 1] >>> 0)),
    glPolygonOffset: listed(2, 'glPolygonOffsetv'),
    glPolygonOffsetClamp: listed(3, 'glPolygonOffsetClampv'),
    glShadeModel: direct(1, (gl, w, at)=>gl.glShadeModel(w[at] >>> 0)),
    glScissor: direct(4, (gl, w, at)=>gl.glScissor(w[at], w[at + 1], w[at + 2], w[at + 3])),
    glViewport: direct(4, (gl, w, at)=>gl.glViewport(w[at], w[at + 1], w[at + 2], w[at + 3])),
    glDrawBuffer: direct(1, (gl, w, at)=>gl.glDrawBuffer(w[at] >>> 0), GL_MIRRORS.buffers),
    glReadBuffer: direct(1, (gl, w, at)=>gl.glReadBuffer(w[at] >>> 0), GL_MIRRORS.buffers),
    glLineWidth: listed(1, 'glLineWidthv'),
    glPointSize: listed(1, 'glPointSizev'),
    glClear: direct(1, (gl, w, at)=>gl.glClear(w[at] >>> 0)),
    glCopyTexSubImage2D: direct(8, (gl, w, at)=>gl.glCopyTexSubImage2D(w[at] >>> 0, w[at + 1],
        w[at + 2], w[at + 3], w[at + 4], w[at + 5], w[at + 6], w[at + 7])),
    // --- where arrays are drawn from: the pointer is kept, not read ---
    glVertexPointer: direct(4, (gl, w, at)=>gl.glVertexPointer(w[at], w[at + 1] >>> 0, w[at + 2],
        w[at + 3] >>> 0), GL_MIRRORS.vertexPointer),
    glTexCoordPointer: direct(4, (gl, w, at)=>gl.glTexCoordPointer(w[at], w[at + 1] >>> 0,
        w[at + 2], w[at + 3] >>> 0), GL_MIRRORS.texCoordPointer),
    glColorPointer: direct(4, (gl, w, at)=>gl.glColorPointer(w[at], w[at + 1] >>> 0, w[at + 2],
        w[at + 3] >>> 0), GL_MIRRORS.colorPointer),
    glNormalPointer: direct(3, (gl, w, at)=>gl.glNormalPointer(w[at] >>> 0, w[at + 1],
        w[at + 2] >>> 0), GL_MIRRORS.normalPointer),
    glVertexAttribPointerARB: direct(6, (gl, w, at)=>gl.glVertexAttribPointerARB(w[at] >>> 0,
        w[at + 1], w[at + 2] >>> 0, asBoolean(w[at + 3]), w[at + 4], w[at + 5] >>> 0),
    GL_MIRRORS.attribPointer),
    // --- draws from buffer objects, their indices copied ---
    // And from the program's memory: the run of it that holds the vertices, by its address and
    // its bytes, copied (`seam/gl-inguest.js`).
    glDrawArrays: { args: 5, given: 3, arrays: true, copies: 'arrays',
        make: (context, c)=>{
            if (context.passedOn(c.arg(0) >>> 0, Math.min(c.arg(1) | 0, c.arg(2) | 0)))
            {
                return;
            }
            const bytes = c.arg(4);
            if (bytes === 0)
            {
                context.ringArrays('glDrawArrays');
                context.glDrawArrays(c.arg(0) >>> 0, c.arg(1) | 0, c.arg(2) | 0);
                return;
            }
            context.drawCarried(c.arg(0) >>> 0, c.arg(1) | 0, c.arg(2) | 0, c.arg(3) >>> 0,
                c.window(bytes));
        } },
    glDrawElements: { args: 4, kept: true, copies: 'elements',
        elements: { count: 1, type: 2, indices: 3, most: GL_RECORD_BYTES },
        make: (context, c)=>{
            if (elementsPassedOn(context, c, c.arg(1) | 0, c.arg(2) >>> 0))
            {
                return;
            }
            context.glDrawElements(c.arg(0) >>> 0, c.arg(1) | 0, c.arg(2) >>> 0,
                ringed(context, c, 'glDrawElements', 1, 2, 3));
        } },
    // The same with indices and vertices of the program's memory, all in the record, which
    // glDrawElements' own routine makes (`seam/gl-inguest.js`): no export. Its last argument
    // is the indices' bytes, in whole dwords.
    glDrawElementsCopied: { args: 4, inner: true,
        make: (context, c)=>{
            if (context.passedOn(c.arg(0) >>> 0, c.arg(1) | 0, c.arg(2) >>> 0))
            {
                return;
            }
            const list = c.arg(3) >>> 0;
            context.drawElementsCopied(c.arg(0) >>> 0, c.arg(1) | 0, c.arg(2) >>> 0,
                c.indices(list), c.window(c.bytes - list, list));
        } },
    glDrawRangeElementsEXT: { args: 6, kept: true,
        elements: { count: 3, type: 4, indices: 5, most: GL_RECORD_BYTES },
        make: (context, c)=>{
            if (c.arg(2) >>> 0 >= c.arg(1) >>> 0
                && elementsPassedOn(context, c, c.arg(3) | 0, c.arg(4) >>> 0))
            {
                return;
            }
            context.glDrawRangeElementsEXT(c.arg(0) >>> 0, c.arg(1) >>> 0, c.arg(2) >>> 0,
                c.arg(3) | 0, c.arg(4) >>> 0,
                ringed(context, c, 'glDrawRangeElementsEXT', 3, 4, 5));
        } },
    // --- buffer data: the bytes copied, up to what a record holds ---
    glBufferDataARB: { args: 4, pointer: 2, nullable: 'any', kept: true,
        count: { arg: 1, shift: 0, most: GL_RECORD_BYTES },
        make: (context, c)=>context.glBufferDataARB(c.arg(0) >>> 0, c.arg(1) | 0,
            c.arg(2) === 0 ? null : c.window(c.arg(1)), c.arg(3) >>> 0) },
    glBufferSubDataARB: { args: 4, pointer: 3,
        count: { arg: 2, shift: 0, most: GL_RECORD_BYTES },
        make: (context, c)=>context.glBufferSubDataARB(c.arg(0) >>> 0, c.arg(1) | 0,
            c.arg(2) | 0, c.window(c.arg(2))) },
    // --- the marks a program leaves for a debugger, thousands a frame of one engine's ---
    glPushDebugGroup: { args: 4, pointer: 3, text: { length: 2, most: MESSAGE_BYTES },
        mirror: GL_MIRRORS.unheard,
        make: (context, c)=>void context.glPushDebugGroup(c.arg(0), c.arg(1), textIn(c, 2)) },
    glPopDebugGroup: direct(0, gl=>void gl.glPopDebugGroup(), GL_MIRRORS.unheard),
    glDebugMessageInsert: { args: 6, pointer: 5, text: { length: 4, most: MESSAGE_BYTES },
        mirror: GL_MIRRORS.unheard,
        make: (context, c)=>void context.glDebugMessageInsert(c.arg(0), c.arg(1), c.arg(2),
            c.arg(3), textIn(c, 4)) },
    glObjectLabel: { args: 4, pointer: 3, text: { length: 2, most: MESSAGE_BYTES },
        make: (context, c)=>context.glObjectLabel(c.arg(0), c.arg(1), textIn(c, 2)) },
    // --- how the program's pixels lie, set around each image it gives ---
    glPixelStorei: direct(2, (gl, w, at)=>gl.glPixelStorei(w[at] >>> 0, w[at + 1] | 0),
        GL_MIRRORS.pixelStore),
    // A small image into a level, its bytes in the record: the routine proves the call, and its
    // own guest code (`seam/gl-inguest.js`) makes the record, whose last argument is how many.
    glTexSubImage2D: { args: 9, mirror: GL_MIRRORS.further,
        make: (context, c)=>context.glTexSubImage2D(c.arg(0) >>> 0, c.arg(1) | 0, c.arg(2) | 0,
            c.arg(3) | 0, c.arg(4) | 0, c.arg(5) | 0, c.arg(6) >>> 0, c.arg(7) >>> 0,
            c.window(c.arg(8) >>> 0)) },
    // --- a promise the arrays stay as they are: some four hundred a frame of Warcraft 3 ---
    glLockArraysEXT: direct(2, (gl, w, at)=>gl.glLockArraysEXT(w[at], w[at + 1])),
    glUnlockArraysEXT: direct(0, gl=>gl.glUnlockArraysEXT()),
    // --- matrices ---
    glLoadIdentity: direct(0, gl=>gl.glLoadIdentity()),
    glPushMatrix: direct(0, gl=>gl.glPushMatrix()),
    glPopMatrix: direct(0, gl=>gl.glPopMatrix()),
    glLoadMatrixf: matrix('glLoadMatrixf'),
    glMultMatrixf: matrix('glMultMatrixf'),
    glTranslatef: listed(3, 'glTranslatefv'),
    glRotatef: listed(4, 'glRotatefv'),
    glScalef: listed(3, 'glScalefv'),
    glOrtho: listedDoubles(6, 'glOrthov'),
    glFrustum: listedDoubles(6, 'glFrustumv'),
    // --- program parameters ---
    glPrioritizeTextures: PRIORITIZE,
    glProgramEnvParameter4fvARB: programParameterVector((gl, target, index, values)=>
        gl.glProgramEnvParameter4fARB(target, index, values)),
    glProgramLocalParameter4fvARB: programParameterVector((gl, target, index, values)=>
        gl.glProgramLocalParameter4fARB(target, index, values)),
    glProgramEnvParameter4fARB: inlineFloats(2, 'glProgramEnvParameter4fARB', 4),
    glProgramLocalParameter4fARB: inlineFloats(2, 'glProgramLocalParameter4fARB', 4),
    // --- lights and fog: a frame sets them per object ---
    glLightfv: sizedVector(2, 'glLightfv', fours(GL.POSITION).set(GL.SPOT_DIRECTION, 3)),
    glLightf: inlineFloats(2, 'glLightfv'),
    glFogfv: sizedVector(1, 'glFogfv', new Map([[GL.FOG_COLOR, 4]])),
    glFogf: inlineFloats(1, 'glFogfv'),
    glLightModelfv: sizedVector(1, 'glLightModelfv', new Map([[GL.LIGHT_MODEL_AMBIENT, 4]])),
    glMaterialfv: sizedVector(2, 'glMaterialfv', fours(GL.EMISSION).set(GL.AMBIENT_AND_DIFFUSE, 4)
        .set(GL.COLOR_INDEXES, 3)),
    // --- texture environment, generation and parameters ---
    glTexEnvf: inlineFloats(2, 'glTexEnvfv'),
    glTexEnvi: integerParameter('glTexEnvfv', GL.TEXTURE_ENV_COLOR),
    glTexEnvfv: parameterVector('glTexEnvfv', [GL.TEXTURE_ENV_COLOR]),
    glTexGenf: inlineFloats(2, 'glTexGenfv'),
    glTexGeni: integerParameter('glTexGenfv'),
    glTexParameterf: inlineFloats(2, 'glTexParameterfv'),
    glTexParameteri: integerParameter('glTexParameterfv', GL.TEXTURE_BORDER_COLOR),
    // --- immediate mode: the values themselves, a draw at glEnd ---
    glBegin: direct(1, (gl, w, at)=>gl.glBegin(w[at] >>> 0), GL_MIRRORS.begin),
    glEnd: direct(0, gl=>gl.glEnd(), GL_MIRRORS.end),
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
    glBlendFuncSeparate: direct(4, (gl, w, at)=>gl.glBlendFuncSeparate(w[at] >>> 0, w[at + 1] >>> 0,
        w[at + 2] >>> 0, w[at + 3] >>> 0)),
    glBlendEquation: direct(1, (gl, w, at)=>gl.glBlendEquation(w[at] >>> 0)),
    glBlendEquationSeparate: direct(2, (gl, w, at)=>gl.glBlendEquationSeparate(w[at] >>> 0,
        w[at + 1] >>> 0)),
    glStencilFuncSeparate: direct(4, (gl, w, at)=>gl.glStencilFuncSeparate(w[at] >>> 0,
        w[at + 1] >>> 0, w[at + 2], w[at + 3] >>> 0)),
    glStencilOpSeparate: direct(4, (gl, w, at)=>gl.glStencilOpSeparate(w[at] >>> 0, w[at + 1] >>> 0,
        w[at + 2] >>> 0, w[at + 3] >>> 0)),
    glStencilMaskSeparate: direct(2, (gl, w, at)=>gl.glStencilMaskSeparate(w[at] >>> 0,
        w[at + 1] >>> 0)),
    glUseProgram: direct(1, (gl, w, at)=>gl.glUseProgram(w[at] >>> 0), GL_MIRRORS.program),
});
TABLE.glBlendColor = listed(4, 'glBlendColorv');
TABLE.glBindFramebuffer = { args: 2, mirror: GL_MIRRORS.framebuffer,
    make: (context, c)=>context.bindFramebuffer(c.arg(0) >>> 0, c.arg(1) >>> 0, false) };
TABLE.glBindFramebufferEXT = { args: 2, mirror: GL_MIRRORS.framebuffer,
    make: (context, c)=>context.bindFramebuffer(c.arg(0) >>> 0, c.arg(1) >>> 0, true) };

/**
 * The most elements of a uniform vector form a record copies, a thousand
 * words at most, what the run decodes a record's copy through holds; past
 * it the host reads the program's memory itself.
 */
const UNIFORM_ELEMENTS = 256;
/** And of a matrix form. */
const UNIFORM_MATRICES = 64;

/** The second argument counts elements of so many words. @param {number} words @param {number} most */
const countOf = (words, most)=>{
    const times = words % 9 === 0 ? 9 : words % 3 === 0 ? 3 : 1;
    return { arg: 1, times, shift: Math.log2(words / times * 4), most };
};

/** The calls that set a program's uniforms. */
function addUniforms(){
    for (const n of [1, 2, 3, 4])
    {
        for (const kind of /** @type {const} */ (['f', 'i']))
        {
            // The values as the vector form's are given: a view of that many, filled again.
            const values = kind === 'f' ? new Float32Array(n) : new Int32Array(n);
            // Filled by its words, of either kind: a NaN's bits do not outlive a number.
            const words = new Int32Array(values.buffer);
            TABLE[`glUniform${n}${kind}`] = {
                args: 1 + n,
                make: (context, c)=>{
                    for (let k = 0; k < n; k++)
                    {
                        words[k] = c.argInts[1 + k];
                    }
                    return context.uniform(c.arg(0) | 0, 1, values, kind, n);
                },
            };
            TABLE[`glUniform${n}${kind}v`] = {
                args: 3, pointer: 2,
                count: countOf(n, UNIFORM_ELEMENTS),
                make: (context, c)=>context.uniform(c.arg(0) | 0, c.arg(1) | 0,
                    kind === 'f' ? c.first('floats', (c.arg(1) | 0) * n)
                        : c.first('ints', (c.arg(1) | 0) * n), kind, n),
            };
        }
    }
    for (const columns of [2, 3, 4])
    {
        for (const rows of [2, 3, 4])
        {
            const size = columns === rows ? columns : `${columns}x${rows}`;
            TABLE[`glUniformMatrix${size}fv`] = {
                args: 4, pointer: 3, count: countOf(columns * rows, UNIFORM_MATRICES),
                make: (context, c)=>context.uniformMatrix(c.arg(0) | 0, c.arg(1) | 0,
                    c.arg(2) & 0xff, c.first('floats', (c.arg(1) | 0) * columns * rows), columns,
                    rows),
            };
        }
    }
}
addUniforms();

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

/**
 * Where the engine's own context knows each call's effect from that it need not make. Uniforms
 * but a sampler's unit are the worker's, which answers their getters; a bind the block does not
 * keep is always in doubt (`proofs.js`). The unit chosen is made before a call that may be
 * about a unit.
 *
 * @type {[RegExp, Partial<import('../d3d8/commands.js').CommandEntry>][]}
 */
const KNOWN = [
    [/^glTexSubImage2D$|^glClear$|^glDraw(Arrays|Elements|RangeElementsEXT)$/, { knownFrom: 'twin' }],
    [/^glProgram(Env|Local)Parameter|^glUniform(?!1iv?$)/, { knownFrom: 'twin' }],
    [/^glBindBuffer(ARB)?$/, { knownFrom: 'block', binds: 'buffer' }],
    [/^glBindTexture$/, { knownFrom: 'block', binds: 'texture' }],
    [/^glBindProgramARB$|^glClientActiveTexture|Pointer(ARB)?$/, { knownFrom: 'block' }],
    [/^gl(En|Dis)able(ClientState|VertexAttribArray(ARB)?)$/, { knownFrom: 'block' }],
    [/^glActiveTexture/, { knownFrom: 'next' }],
    [/^glBuffer(Sub)?Data/, { writes: 'buffer' }],
    [/^glTexParameter|^glCopyTexSubImage2D$/, { writes: 'texture' }],
];

/** What an error of each hangs on, for its routine (`proofs.js`), and what is known of it. */
function addProofs(){
    for (const [name, call] of Object.entries(OTHER_NAMES))
    {
        TABLE[name] = TABLE[call];
    }
    for (const [name, entry] of Object.entries(TABLE))
    {
        const call = OTHER_NAMES[name] ?? name;
        // A name of its own though the entry is another's: the proofs are by name.
        TABLE[name] = Object.assign({ ...entry, proof: PROOFS[name], repeats: REPEATS[name] },
            ...KNOWN.filter(([names])=>names.test(call)).map(([, known])=>known));
    }
}
addProofs();

/** The calls, numbered as the ring records them: their order here. */
const NAMES = /** @type {[string, number][]} */ (Object.keys(TABLE).map(name=>[name, 0]));

export const GL_COMMANDS = commandSet(NAMES, TABLE);

/** The ring's calls that are a program's own: not those another's routine makes (`inner`). */
export const GL_CALLS = Object.keys(GL_COMMANDS.COMMANDS).filter(name=>
    !GL_COMMANDS.COMMANDS[name].inner);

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

/** What a run may write into of what is bound, a bit a kind, and the bits of each call by slot. */
const WRITES = Object.freeze({ buffer: 1, texture: 2 });
const WRITING = Uint8Array.from({ length: NAMES.length + 3 });
function markWriting(){
    for (const [name, { writes }] of Object.entries(TABLE))
    {
        WRITING[GL_COMMANDS.commandSlot(name)] = writes === undefined ? 0
            : WRITES[/** @type {keyof typeof WRITES} */ (writes)];
    }
}
markWriting();

/**
 * What the engine's own context leaves to the one that draws of a run its routines had no
 * doubt of (`proofs.js`, `leftOut`). `unread`: played between turns, when the block may be ahead
 * of the ring. `bound`: played for its thread's own call, by the kinds the run writes into.
 */
export const PASSED = {
    unread: GL_COMMANDS.leftOut(['twin']),
    bound: Array.from({ length: 4 }, (unused, bits)=>GL_COMMANDS.leftOut(
        ['twin', 'block', 'next'],
        kind=>(bits & WRITES[/** @type {keyof typeof WRITES} */ (kind)]) !== 0)),
};

/** How a ring's elements draw names its indices by the program's address (`markRing`). */
export const RING_KEPT = 1;
export const RING_HANDED = 2;

/**
 * The words of the shortest record whose indices are kept and named by address: of bytes, so
 * lists of 16-bit indices reach it at twice the count that 32-bit ones do. A shorter list goes
 * with its record already, and to look for it, watch its pages and cut the run around it costs
 * the engine's thread more than the bytes do: Doom 3's play is 4 to 6 % faster without
 * (roadmap/trade-offs.md). A list of 16 KB is dearer for the worker to take than to bind.
 */
const KEPT_RECORD_WORDS = 512;

/** Where `markRing`'s run lies. */
const PLACED = { words: new Int32Array(0), at: 0 };
const NO_INTS = new Int32Array(0);

/**
 * The long elements draws of a ring's run whose copied indices are still the bytes at the
 * program's address, unwritten since `since` (`kept-ranges.js` stillAt), as pairs: word
 * offset, then `RING_KEPT` (both sides keep the range) or `RING_HANDED` (the copy goes with
 * the address). Only draws that may go as they lie are asked; the play decides by state.
 * @param {import('../internal/guest-span.js').ByteSource} records  whole records
 * @param {number} since @param {import('./kept-ranges.js').Keep | null | undefined} keep
 * @returns {{ draws: number[], count: number, written: number, writes: number }} the first
 *     `count` of `draws`; `written`: those written since; `writes`: `WRITES`; filled again
 */
export function markRing(records, since, keep){
    const draws = MARKED.draws;
    MARKED.count = 0;
    MARKED.written = 0;
    // Not looked at: any of them.
    MARKED.writes = keep ? 0 : WRITES.buffer | WRITES.texture;
    if (!keep)
    {
        return MARKED;
    }
    const near = placedRecords(records, records.byteLength, PLACED) ? null
        : WALKED.of(/** @type {import('../internal/guest-span.js').GuestSpan} */ (records));
    const placed = PLACED.words;
    const all = near ?? placed;
    const base = near ? 0 : PLACED.at;
    const words = Math.floor(records.byteLength / 4);
    for (let at = 0; at < words;)
    {
        // In their order: the words are copied from the one asked for on (`SpanWords`).
        const slot = near ? near.at(at) : placed[base + at];
        const length = (near ? near.at(at + 1) : placed[base + at + 1]) >>> 2;
        if (length === 0 || at + length > words)
        {
            break;
        }
        MARKED.writes |= WRITING[slot];
        const entry = length < KEPT_RECORD_WORDS ? undefined : ELEMENTS[slot];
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
    PLACED.words = NO_INTS;
    return MARKED;
}

/** The words of `markRing`'s walk and then `ringRun`'s, and those `playPieces` reads. */
const WALKED = lastingSpanWords();
const PIECES = lastingSpanWords();

/** `markRing`'s answer, its own. */
const MARKED = { draws: /** @type {number[]} */ ([]), count: 0, written: 0,
    writes: 0 };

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
 * @param {any} context @param {import('../internal/guest-span.js').ByteSource} records  whole
 * @param {number} since  `keptLooks` before the ring was last read: every record is newer
 * @param {{ kept: number, handed: number, written: number }} named  draws counted by mark
 * @param {Uint8Array | Uint8Array[] | null} [passed]  one of `PASSED`, for the twin alone
 * @returns {number}  the calls made
 */
export function playRing(context, records, since, named, passed = null){
    // A direct WASM context consumes the complete, ordered copy. It has
    // neither a recording twin nor any need for address-only wire cuts.
    if ('takeRing' in context)
    {
        return context.takeRing(records);
    }
    RUN.playing++;
    try
    {
        return ringRun(context, records, since, named, passed);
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
 * @param {Uint8Array | Uint8Array[] | null} passed
 */
function ringRun(context, records, since, named, passed){
    const marked = context.ringMarks(records, since);
    context.leaves(Array.isArray(passed) ? passed[marked.writes] : passed);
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
        cuts[1] = records.byteLength;
        kinds[0] = 0;
        pieces.count = 1;
        return context.commands(pieces, null);
    }
    const all = walkWords(records, WALKED);
    const base = wordBase(records);
    const words = records.byteLength >>> 2;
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
        cuts[count * 2 + 1] = records.byteLength;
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
 * @param {Uint8Array | null} [passed]  by slot, the calls this side leaves to its twin
 * @returns {number} how many calls were made
 */
export function playPieces(context, pieces, copies, refused, passed = null){
    let made = 0;
    const { records, cuts, marks, base, cutsAt, marksAt } = pieces;
    // The words and where the first lies in them are asked together: a span read by its place
    // begins past the first of its memory's. A walker of its own where a run is made inside
    // another, which walks its words on after it.
    const all = walkWords(records, RUN.playing > 1 ? new SpanWords() : PIECES);
    const first = wordBase(records);
    for (let piece = 0; piece < pieces.count; piece++)
    {
        const from = base + cuts[cutsAt + piece * 2];
        const to = base + cuts[cutsAt + piece * 2 + 1];
        const how = marks[marksAt + piece];
        if (how !== RING_KEPT && how !== RING_HANDED)
        {
            made += GL_COMMANDS.runCommands(context, records, NO_OBJECTS, refused, from, to,
                passed);
            continue;
        }
        const at = first + (from >>> 2);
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
        try
        {
            // The list of kept ranges is both sides': what is handed is taken here, whatever
            // becomes of the draw, which the engine leaves to its twin.
            AT_ADDRESS.taken = context.keepRing(
                commandWord(all, at + HEADER + elements.count) | 0,
                commandWord(all, at + HEADER + elements.type) >>> 0,
                commandWord(all, at + HEADER + elements.indices) >>> 0,
                AT_ADDRESS.handed ? records : undefined, dataOf());
            if (passed === null)
            {
                /** @type {Function} */ (entry.make)(context, AT_ADDRESS);
            }
        }
        catch (e){
            loseToRoom(e);
        }
        AT_ADDRESS.taken = AT_INDICES.taken = null;
        AT_ADDRESS.records = NO_RECORDS;
        AT_ADDRESS.all = NO_WORDS;
        AT_INDICES.copy = undefined;
        AT_PART.source = NO_RECORDS;
        made++;
    }
    return made;
}
