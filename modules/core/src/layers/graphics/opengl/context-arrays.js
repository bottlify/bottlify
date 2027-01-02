/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Vertex arrays, the draw calls that read them, buffer objects and the
 * compiled-array lock.
 *
 * The pointer records here are the truth; the flat state table mirrors
 * their size, type and stride so that glGet answers, and is rewritten
 * whenever a pointer changes or the client-active texture unit does. A draw
 * call assembles whole vertices from the arrays -- current values standing
 * in for any array that is off -- and hands them to the same path glEnd
 * uses, so a program that draws by array and one that draws by glVertex
 * reach identical pixels.
 */

import { ByteWindow, GuestSpan, checkedSpan, putBytes, sourceAt } from '../../../system/byte-source.js';
import { verifyGuestRange } from '../../../system/port.js';
import { Mark } from '../internal/mark.js';
import { GL } from './constants.js';
import {
    ArrayRecord, INTERLEAVED_LAYOUTS, componentBytes, isPacked, readElement, readIndex,
} from './arrays.js';
import { EMPTY_STORE, NO_NAMES, widenWritten } from './objects.js';
import { SIZED_FORMATS, TEX } from './formats.js';
import { clientBytes, transferError, unpackToStorage } from './texture-transfer.js';
import { TEXTURE_COORDS } from './state.js';
import { GL_ARRAY_BIT, GL_BLOCK, GL_POINTERS } from '../seam/block.js';
import { CLIENT_BITS, queriesSavedBy } from './attributes.js';
import { drawsGeometryInput, expandMode, indicesAsTheyLie } from './gpu-layout.js';
import { TESS, tessellationTakes } from './context-tessellation.js';
import { markRing } from './commands.js';
import { indexKind } from './kept-ranges.js';
import { canonicalAttribName } from './arb-program.js';

/** @typedef {import('../../../system/byte-source.js').ByteSource} ByteSource */

/** The conventional arrays after the position, in the order a draw reads them. */
const CONVENTIONAL = /** @type {const} */ (['color', 'secondary', 'normal', 'fogCoord']);

/** Each unit's coordinate array by name, asked for on every draw. */
const TEX_COORD_NAMES = Array.from({ length: TEXTURE_COORDS }, (_, unit)=>`texCoord${unit}`);

/** A source's bit in `drawSources`' enabled word. @param {number} bit @param {number} on */
const enabledBit = (bit, on)=>(on !== 0 ? 1 << bit : 0);
/** And in its client word. @param {number} bit @param {{ buffer: number }} array */
const clientBit = (bit, array)=>(array.buffer === 0 ? 1 << bit : 0);
/** @type {readonly { enabled: number, buffer: number }[]} */
const NO_GENERIC = Object.freeze([]);

/** The generic attributes a program may read beside the named arrays. */
const GENERIC_INDICES = 16;

/**
 * Every array a draw may read, in the order a renderer takes them: the vertex array, the
 * conventional ones, the units' coordinates, then the generic attributes no name aliases.
 * `conventional` names the named array's pointer (`vertex` for the position), null none;
 * `unit` is a coordinate array's unit, -1 none; `generic` the attribute a program reads
 * under the name, -1 none.
 */
const DRAW_ARRAYS = /** @type {{ name: string, conventional: string | null, unit: number,
    generic: number }[]} */ ([]);
function listDrawArrays(){
    /** @param {string} name */
    const genericOf = name=>{
        for (let index = 0; index < GENERIC_INDICES; index++)
        {
            if (canonicalAttribName(index) === name)
            {
                return index;
            }
        }
        return -1;
    };
    DRAW_ARRAYS.push({ name: 'position', conventional: 'vertex', unit: -1,
        generic: genericOf('position') });
    for (const name of CONVENTIONAL)
    {
        DRAW_ARRAYS.push({ name, conventional: name, unit: -1, generic: genericOf(name) });
    }
    for (let unit = 0; unit < TEXTURE_COORDS; unit++)
    {
        DRAW_ARRAYS.push({ name: TEX_COORD_NAMES[unit], conventional: null, unit,
            generic: genericOf(TEX_COORD_NAMES[unit]) });
    }
    for (let index = 0; index < GENERIC_INDICES; index++)
    {
        const name = canonicalAttribName(index);
        if (!DRAW_ARRAYS.some(entry=>entry.name === name))
        {
            DRAW_ARRAYS.push({ name, conventional: null, unit: -1, generic: index });
        }
    }
}
listDrawArrays();

/** @type {Set<number>} */
const PRIMITIVE_MODES = new Set([
    GL.POINTS, GL.LINES, GL.LINE_LOOP, GL.LINE_STRIP, GL.TRIANGLES, GL.TRIANGLE_STRIP,
    GL.TRIANGLE_FAN, GL.QUADS, GL.QUAD_STRIP, GL.POLYGON, GL.LINES_ADJACENCY,
    GL.LINE_STRIP_ADJACENCY, GL.TRIANGLES_ADJACENCY, GL.TRIANGLE_STRIP_ADJACENCY,
    TESS.PATCHES,
]);

/** The primitives the tessellator makes, as a geometry shader after it takes them. */
const TESSELLATED = Object.freeze({ triangles: GL.TRIANGLES, quads: GL.TRIANGLES,
    isolines: GL.LINES });

/** GL_MIN_MAP_BUFFER_ALIGNMENT: a map starts on a boundary of it, past the range's offset. */
const MAP_ALIGNMENT = 64;

/**
 * What an adjacency mode draws without a geometry shader: its own
 * primitives, the adjacent vertices passed over.
 *
 * @type {Map<number, number>}
 */
const WITHOUT_ADJACENCY = new Map([[GL.LINES_ADJACENCY, GL.LINES],
    [GL.LINE_STRIP_ADJACENCY, GL.LINES], [GL.TRIANGLES_ADJACENCY, GL.TRIANGLES],
    [GL.TRIANGLE_STRIP_ADJACENCY, GL.TRIANGLES]]);

/**
 * The targets a buffer object binds to, and the query each binding answers:
 * vertex arrays and indices, and since OpenGL 2.1 the pixels a pack reads
 * into and an unpack reads from.
 *
 * @type {Map<number, number>}
 */
const BINDING_QUERIES = new Map([
    [GL.ARRAY_BUFFER, GL.ARRAY_BUFFER_BINDING],
    [GL.ELEMENT_ARRAY_BUFFER, GL.ELEMENT_ARRAY_BUFFER_BINDING],
    [GL.PIXEL_PACK_BUFFER, GL.PIXEL_PACK_BUFFER_BINDING],
    [GL.PIXEL_UNPACK_BUFFER, GL.PIXEL_UNPACK_BUFFER_BINDING],
    [GL.COPY_READ_BUFFER, GL.COPY_READ_BUFFER],
    [GL.COPY_WRITE_BUFFER, GL.COPY_WRITE_BUFFER],
    [GL.UNIFORM_BUFFER, GL.UNIFORM_BUFFER_BINDING],
    [GL.DRAW_INDIRECT_BUFFER, GL.DRAW_INDIRECT_BUFFER_BINDING],
    [GL.DISPATCH_INDIRECT_BUFFER, GL.DISPATCH_INDIRECT_BUFFER_BINDING],
    [GL.SHADER_STORAGE_BUFFER, GL.SHADER_STORAGE_BUFFER_BINDING],
    [GL.ATOMIC_COUNTER_BUFFER, GL.ATOMIC_COUNTER_BUFFER_BINDING],
    [GL.PARAMETER_BUFFER, GL.PARAMETER_BUFFER_BINDING],
    [GL.QUERY_BUFFER, GL.QUERY_BUFFER_BINDING],
    [GL.TEXTURE_BUFFER, GL.TEXTURE_BUFFER],
    [GL.TRANSFORM_FEEDBACK_BUFFER, GL.TRANSFORM_FEEDBACK_BUFFER_BINDING],
]);
const BOUND_QUERIES = [...BINDING_QUERIES.values()];

/**
 * The words of one indirect command (OpenGL 4.6 section 10.4): an arrays
 * draw's count, instances, first and base instance; an elements draw's
 * count, instances, first index, base vertex and base instance.
 */
/** The primitives a core profile does not draw (3.2 appendix E.2). */
/** @type {ReadonlySet<number>} */
const CORE_REMOVED_MODES = new Set([GL.QUADS, GL.QUAD_STRIP, GL.POLYGON]);

const ARRAYS_COMMAND_WORDS = 4;
const ELEMENTS_COMMAND_WORDS = 5;

/** The most runs of the program's memory a record has (`drawElementsCopied`): one an array. */
const CARRIED_RUNS = 16;
/** Their table as it is read, each an address and its bytes. */
const RUN_WORDS = new Uint32Array(CARRIED_RUNS * 2);
const RUN_BYTES = new Uint8Array(RUN_WORDS.buffer);

/**
 * The formats a buffer is cleared in (OpenGL 4.6 table 8.22, the buffer
 * textures'), each element as many components as its base names.
 *
 * @type {ReadonlySet<number>}
 */
const CLEAR_FORMATS = new Set([
    TEX.R8, TEX.R16, TEX.R16F, TEX.R32F, TEX.R8I, TEX.R16I, TEX.R32I, TEX.R8UI, TEX.R16UI,
    TEX.R32UI, TEX.RG8, TEX.RG16, TEX.RG16F, TEX.RG32F, TEX.RG8I, TEX.RG16I, TEX.RG32I,
    TEX.RG8UI, TEX.RG16UI, TEX.RG32UI, TEX.RGB32F, TEX.RGB32I, TEX.RGB32UI, GL.RGBA8,
    GL.RGBA16, TEX.RGBA16F, TEX.RGBA32F, TEX.RGBA8I, TEX.RGBA16I, TEX.RGBA32I, TEX.RGBA8UI,
    TEX.RGBA16UI, TEX.RGBA32UI,
]);

/** A clear's one pixel is read as it lies: no pixel store state applies (4.6 section 6.3.2). */
const PLAIN_UNPACK = Object.freeze({ alignment: 1, rowLength: 0, skipRows: 0,
    skipPixels: 0, swapBytes: false });

/** The access bits glMapBufferRange takes (OpenGL 3.0 section 2.9.3). */
const MAP_BITS = GL.MAP_READ_BIT | GL.MAP_WRITE_BIT | GL.MAP_INVALIDATE_RANGE_BIT
    | GL.MAP_INVALIDATE_BUFFER_BIT | GL.MAP_FLUSH_EXPLICIT_BIT | GL.MAP_UNSYNCHRONIZED_BIT
    | GL.MAP_PERSISTENT_BIT | GL.MAP_COHERENT_BIT;

/** The flags glBufferStorage takes (OpenGL 4.4 section 6.2). */
const STORAGE_BITS = GL.MAP_READ_BIT | GL.MAP_WRITE_BIT | GL.MAP_PERSISTENT_BIT
    | GL.MAP_COHERENT_BIT | GL.DYNAMIC_STORAGE_BIT | GL.CLIENT_STORAGE_BIT;

/** What a store glBufferData made may do (4.4 table 6.3). */
const MUTABLE_STORAGE = GL.MAP_READ_BIT | GL.MAP_WRITE_BIT | GL.DYNAMIC_STORAGE_BIT;

/** The bits of a map a store's flags must hold. */
const MAP_NEEDS = GL.MAP_READ_BIT | GL.MAP_WRITE_BIT | GL.MAP_PERSISTENT_BIT
    | GL.MAP_COHERENT_BIT;

/** BUFFER_ACCESS for a map's bits: what glMapBuffer's enum would have said. @param {number} bits */
const accessOfBits = bits=>((bits & GL.MAP_READ_BIT) === 0 ? GL.WRITE_ONLY
    : (bits & GL.MAP_WRITE_BIT) === 0 ? GL.READ_ONLY : GL.READ_WRITE);

/**
 * How many instances a draw makes and the first per-instance element.
 *
 * @typedef {{ instances: number, baseInstance: number }} Instancing
 */

/**
 * The generic attribute index each conventional array is (the aliasing of
 * `conventionalName`); the texture coordinates are 8 on, by unit.
 *
 * @type {Readonly<Record<string, number>>}
 */
const GENERIC_OF = Object.freeze({ vertex: 0, normal: 2, color: 3, secondary: 4, fogCoord: 5 });

/** The conventional arrays a generic attribute aliases, but the vertex array (`drawSources`). */
const SOURCE_ARRAYS = /** @type {const} */ (['normal', 'color', 'secondary', 'fogCoord']);

/** The calls that read a buffer object's bytes on the side that keeps none (`storesAsked`). */
const OF_ONE_BUFFER = /^gl(Map(Named)?Buffer|Get(Named)?BufferSubData)/;
const OF_PIXELS = new RegExp('^gl((Compressed)?(Multi)?Tex(ture)?(Sub)?Image|DrawPixels|Bitmap$'
    + '|PolygonStipple|PixelMap|Color(Sub)?Table|Convolution|Separable'
    + '|GetPolygonStipple|GetPixelMap)');
export const READS_STORES = new RegExp(`${OF_ONE_BUFFER.source}|${OF_PIXELS.source}`
    + '|^glArrayElement$|^gl(Multi)?Draw(Arrays|Elements|Range)');

/**
 * What a call reads stores for, as the core in Rust counts it (`away.rs`).
 *
 * @param {string} name @returns {number}
 */
export const storeReads = name=>(OF_ONE_BUFFER.test(name)
    ? Number(name.startsWith('glMap')) | Number(name.includes('Named')) << 1
        | Number(name.endsWith('Range')) << 2
    : name === 'glArrayElement' ? 8
        : OF_PIXELS.test(name) ? (name.startsWith('glGet') ? 9 : 10)
            : !name.includes('Indirect') ? 11 : name.endsWith('Count') ? 13 : 12);

/** What `storesAsked` answers. @type {number[]} */
const STORES = [];

/** The indices `keepRing` names, filled again by each. */
const RING_KEPT = /** @type {import('./kept-ranges.js').RingIndices} */ ({ at: 0,
    copy: undefined, from: 0 });

/** Zeros, for a map of a store nothing was written into. */
const ZEROS = new Uint8Array(4096);
/**
 * @param {NonNullable<import('./kernel.js').ContextMemory['fillMap']>} write
 * @param {number} address @param {number} length
 */
const fillZeros = (write, address, length)=>{
    for (let at = 0; at < length; at += ZEROS.length)
    {
        write(address + at, ZEROS, 0, Math.min(ZEROS.length, length - at));
    }
};

/** The last shape numbered, of any context's draws (`drawnShape`): 0 is none. */
let shapesDrawn = 0;

/** @type {Instancing} */
const ONE_INSTANCE = Object.freeze({ instances: 1, baseInstance: 0 });

/** @type {Set<number>} */
const INDEX_TYPES = new Set([GL.UNSIGNED_BYTE, GL.UNSIGNED_SHORT, GL.UNSIGNED_INT]);

/**
 * Whether a draw's indices are a ring's draw's, named by their address (a typed
 * array's `at` is a method, not a number).
 *
 * @param {any} given @returns {given is import('./kept-ranges.js').RingIndices}
 */
const isRingIndices = given=>typeof given?.at === 'number';

/**
 * What `ringArrays` says, by the draw's name: made once, as a draw says it at every call.
 * @type {Map<string, string>}
 */
const lateArrays = new Map();

/** @param {string} name */
const lateArraysOf = name=>{
    const said = `${name} the command ring carried read client arrays when the ring was`
        + ' played, not when it was made: the routines kept another state';
    lateArrays.set(name, said);
    return said;
};

/**
 * Indices moved by a base vertex. Apart from the draw, whose every call made a context
 * for a closure over its base vertex.
 *
 * @template {{ map: (each: (index: number) => number) => any }} T
 * @param {T} list @param {number} base @returns {T}
 */
const movedBy = (list, base)=>list.map(index=>index + base);

/** @type {Set<number>} */
const USAGES = new Set([
    GL.STREAM_DRAW, GL.STREAM_READ, GL.STREAM_COPY, GL.STATIC_DRAW, GL.STATIC_READ,
    GL.STATIC_COPY, GL.DYNAMIC_DRAW, GL.DYNAMIC_READ, GL.DYNAMIC_COPY,
]);

/** The packed types (3.3): one word an element, four components in it. */
const PACKED_TYPES = [GL.INT_2_10_10_10_REV, GL.UNSIGNED_INT_2_10_10_10_REV];

/**
 * Which types each array accepts, and the flat queries that mirror it.
 *
 * @type {Record<string, { types: number[], sizes: number[] | null,
 *        enable: number, size: number | null, type: number, stride: number,
 *        binding: number | null, normalised: boolean }>}
 */

const ARRAYS = {
    vertex: {
        types: [GL.SHORT, GL.INT, GL.FLOAT, GL.DOUBLE, GL.HALF_FLOAT, ...PACKED_TYPES],
        sizes: [2, 3, 4],
        enable: GL.VERTEX_ARRAY, size: GL.VERTEX_ARRAY_SIZE, type: GL.VERTEX_ARRAY_TYPE,
        stride: GL.VERTEX_ARRAY_STRIDE, binding: GL.VERTEX_ARRAY_BUFFER_BINDING,
        normalised: false,
    },
    normal: {
        types: [GL.BYTE, GL.SHORT, GL.INT, GL.FLOAT, GL.DOUBLE, GL.HALF_FLOAT, ...PACKED_TYPES],
        sizes: null,
        enable: GL.NORMAL_ARRAY, size: null, type: GL.NORMAL_ARRAY_TYPE,
        stride: GL.NORMAL_ARRAY_STRIDE, binding: GL.NORMAL_ARRAY_BUFFER_BINDING,
        normalised: true,
    },
    color: {
        types: [GL.BYTE, GL.UNSIGNED_BYTE, GL.SHORT, GL.UNSIGNED_SHORT, GL.INT,
            GL.UNSIGNED_INT, GL.FLOAT, GL.DOUBLE, GL.HALF_FLOAT, ...PACKED_TYPES],
        sizes: [3, 4],
        enable: GL.COLOR_ARRAY, size: GL.COLOR_ARRAY_SIZE, type: GL.COLOR_ARRAY_TYPE,
        stride: GL.COLOR_ARRAY_STRIDE, binding: GL.COLOR_ARRAY_BUFFER_BINDING,
        normalised: true,
    },
    index: {
        types: [GL.UNSIGNED_BYTE, GL.SHORT, GL.INT, GL.FLOAT, GL.DOUBLE], sizes: null,
        enable: GL.INDEX_ARRAY, size: null, type: GL.INDEX_ARRAY_TYPE,
        stride: GL.INDEX_ARRAY_STRIDE, binding: GL.INDEX_ARRAY_BUFFER_BINDING,
        normalised: false,
    },
    texCoord: {
        types: [GL.SHORT, GL.INT, GL.FLOAT, GL.DOUBLE, GL.HALF_FLOAT, ...PACKED_TYPES],
        sizes: [1, 2, 3, 4],
        enable: GL.TEXTURE_COORD_ARRAY, size: GL.TEXTURE_COORD_ARRAY_SIZE,
        type: GL.TEXTURE_COORD_ARRAY_TYPE, stride: GL.TEXTURE_COORD_ARRAY_STRIDE,
        binding: GL.TEXTURE_COORD_ARRAY_BUFFER_BINDING, normalised: false,
    },
    edgeFlag: {
        types: [GL.UNSIGNED_BYTE], sizes: null,
        enable: GL.EDGE_FLAG_ARRAY, size: null, type: GL.UNSIGNED_BYTE,
        stride: GL.EDGE_FLAG_ARRAY_STRIDE, binding: null, normalised: false,
    },
    secondary: {
        types: [GL.BYTE, GL.UNSIGNED_BYTE, GL.SHORT, GL.UNSIGNED_SHORT, GL.INT,
            GL.UNSIGNED_INT, GL.FLOAT, GL.DOUBLE, GL.HALF_FLOAT],
        sizes: [3],
        enable: GL.SECONDARY_COLOR_ARRAY, size: GL.SECONDARY_COLOR_ARRAY_SIZE,
        type: GL.SECONDARY_COLOR_ARRAY_TYPE, stride: GL.SECONDARY_COLOR_ARRAY_STRIDE,
        binding: null, normalised: true,
    },
    fogCoord: {
        types: [GL.FLOAT, GL.DOUBLE, GL.HALF_FLOAT], sizes: null,
        enable: GL.FOG_COORDINATE_ARRAY, size: null, type: GL.FOG_COORDINATE_ARRAY_TYPE,
        stride: GL.FOG_COORDINATE_ARRAY_STRIDE, binding: null, normalised: false,
    },
};

/**
 * The flat queries a vertex array object holds (OpenGL 3.0, table 6.6 and
 * 6.7): the client vertex array group but for the array buffer binding, the
 * client-active texture unit and the compiled-array lock, which are the
 * context's.
 */
const VERTEX_ARRAY_OBJECT_QUERIES = Object.freeze(queriesSavedBy(CLIENT_BITS,
    GL.CLIENT_VERTEX_ARRAY_BIT).filter(query=>query !== GL.ARRAY_BUFFER_BINDING
    && query !== GL.CLIENT_ACTIVE_TEXTURE && query !== GL.ARRAY_ELEMENT_LOCK_FIRST
    && query !== GL.ARRAY_ELEMENT_LOCK_COUNT));

/** The glGetPointerv name of each array. */
const POINTER_QUERIES = Object.freeze({
    [GL.VERTEX_ARRAY_POINTER]: 'vertex',
    [GL.NORMAL_ARRAY_POINTER]: 'normal',
    [GL.COLOR_ARRAY_POINTER]: 'color',
    [GL.INDEX_ARRAY_POINTER]: 'index',
    [GL.TEXTURE_COORD_ARRAY_POINTER]: 'texCoord',
    [GL.EDGE_FLAG_ARRAY_POINTER]: 'edgeFlag',
    [GL.SECONDARY_COLOR_ARRAY_POINTER]: 'secondary',
    [GL.FOG_COORDINATE_ARRAY_POINTER]: 'fogCoord',
});

/**
 * The entry point that sets each array's pointer, the name a display list and
 * the glBegin rule know the call by.
 *
 * @type {Readonly<Record<string, string>>}
 */
const POINTER_CALLS = Object.freeze(Object.fromEntries(Object.keys(ARRAYS).map(name=>[name,
    `gl${name === 'texCoord' ? 'TexCoord' : name === 'edgeFlag' ? 'EdgeFlag'
        : name === 'secondary' ? 'SecondaryColor' : name === 'fogCoord' ? 'FogCoord'
            : name[0].toUpperCase() + name.slice(1)}Pointer${
        name === 'secondary' || name === 'fogCoord' ? 'EXT' : ''}`])));

/**
 * The array each client-state enumerant names, the first in `ARRAYS` whose
 * `enable` it is.
 *
 * @type {ReadonlyMap<number, string>}
 */
const ARRAY_OF_CAP = new Map(Object.entries(ARRAYS).reverse()
    .map(([name, spec])=>[spec.enable, name]));

/**
 * @param {any} context
 * @param {import('./kernel.js').ContextKernel} kernel
 */

export function installArrayCalls(context, kernel){
    const { enter, setError, record, setState, setValue, lose } = kernel;

    /** Raised by every change of an array but of where it lies (`ArrayRecord`). */
    const shapes = kernel.side.arrayShapes ??= new Mark();
    /** @type {Record<string, ArrayRecord>} */
    const pointers = {
        vertex: new ArrayRecord(shapes, 4, GL.FLOAT),
        normal: new ArrayRecord(shapes, 3, GL.FLOAT),
        color: new ArrayRecord(shapes, 4, GL.FLOAT),
        index: new ArrayRecord(shapes, 1, GL.FLOAT),
        edgeFlag: new ArrayRecord(shapes, 1, GL.UNSIGNED_BYTE),
        secondary: new ArrayRecord(shapes, 3, GL.FLOAT),
        fogCoord: new ArrayRecord(shapes, 1, GL.FLOAT),
    };
    /** The coordinate arrays, each with its unit's enable. */
    const texCoordPointers = Array.from({ length: TEXTURE_COORDS },
        ()=>new ArrayRecord(shapes, 4, GL.FLOAT));
    /** Every one of them, for a buffer deleted under it. */
    const everyArray = [...Object.values(pointers), ...texCoordPointers];
    /** What each of `BOUND_QUERIES` has bound. */
    const bindings = BOUND_QUERIES.map(record);
    // The other named arrays' enables are the context's state, and count the same.
    for (const name of ['vertex', ...SOURCE_ARRAYS, 'edgeFlag', 'index'])
    {
        kernel.states.counted(record(ARRAYS[name].enable), shapes);
    }
    // Asked at every draw or pointer: each is the context's one record of its query.
    const arrayBuffer = record(GL.ARRAY_BUFFER_BINDING);
    const elementBuffer = record(GL.ELEMENT_ARRAY_BUFFER_BINDING);
    const vertexArray = record(GL.VERTEX_ARRAY);
    const restartFixed = record(GL.PRIMITIVE_RESTART_FIXED_INDEX);
    const restartOn = record(GL.PRIMITIVE_RESTART);
    // The kinds whose conventional pointer normalises what it reads; a generic
    // write through the aliasing table overwrites the flag either way.
    pointers.normal.normalised = 1;
    pointers.color.normalised = 1;
    pointers.secondary.normalised = 1;
    let clientActive = 0;
    /** What `drawSources` answers, made once: a draw the ring carries reads it. */
    const sources = new Uint32Array(9);
    /** @type {{ first: number, count: number, epoch: number } | null} */
    let locked = null;
    /** The one range there can be, filled again by each lock: a saved one is a copy. */
    const LOCK = { first: 0, count: 0, epoch: 0 };
    /** How many locks the arrays have had: the epoch the next one is. */
    let lockEpoch = 0;

    /** @param {string} name @returns {ArrayRecord} */
    const pointerOf = name=>(name === 'texCoord' ? texCoordPointers[clientActive] : pointers[name]);

    /**
     * What answers a query of an array's shape: the array itself, the active unit's of the
     * coordinates.
     *
     * @param {string} name @param {(array: ArrayRecord) => number} field
     */
    const shapeOf = (name, field)=>()=>({ kind: /** @type {const} */ ('int'),
        values: [field(pointerOf(name))] });
    const queries = kernel.side.queries ??= new Map();
    for (const [name, spec] of Object.entries(ARRAYS))
    {
        queries.set(spec.stride, shapeOf(name, array=>array.stride));
        spec.size !== null && queries.set(spec.size, shapeOf(name, array=>array.size));
        spec.binding !== null && queries.set(spec.binding, shapeOf(name, array=>array.buffer));
        // An edge flag's type is no state.
        name !== 'edgeFlag' && queries.set(spec.type, shapeOf(name, array=>array.type));
    }

    /** The flat enable of the coordinates is the client-active unit's. */
    const coordinatesEnabled = ()=>setValue(GL.TEXTURE_COORD_ARRAY,
        texCoordPointers[clientActive].enabled);

    /**
     * Where an array's bytes come from: a buffer object's store when one was
     * bound as the pointer was set, guest memory otherwise.
     *
     * @param {import('./arrays.js').ArrayPointer} pointer
     * @returns {((address: number, length: number) => ByteSource) | null}
     */
    const readerFor = pointer=>{
        if (pointer.buffer !== 0)
        {
            const buffer = kernel.shareGroup().buffers.objects.get(pointer.buffer);
            if (!buffer)
            {
                return null;
            }
            return (at, length)=>bufferRange(buffer, at, length);
        }
        const memory = kernel.memory();
        return memory ? (at, length)=>inRecord(at, length)
            ?? sourceAt(memory.guest, at, length) : null;
    };

    /**
     * The run of the program's memory the record of the draw being made carries
     * (`drawCarried`): the program may have written there since.
     */
    const carried = { source: /** @type {ByteSource | null} */ (null), runs: 0,
        /** Each run: its address, its bytes, and where in `source` it is. */
        table: new Float64Array(3 * CARRIED_RUNS) };
    /** Where bytes of the program's memory lie in the record, -1 where they do not.
     * @param {number} at @param {number} length */
    const placeInRecord = (at, length)=>{
        const { table, runs } = carried;
        for (let k = 0; k < 3 * runs; k += 3)
        {
            const start = at - table[k];
            if (start >= 0 && start + length <= table[k + 1])
            {
                return table[k + 2] + start;
            }
        }
        return -1;
    };
    /** @param {number} at @param {number} length @returns {ByteSource | null} */
    const inRecord = (at, length)=>{
        const place = carried.source === null ? -1 : placeInRecord(at, length);
        // cold: a vertex gathered here is numbers and objects of its own already.
        return place < 0 ? null : carried.source?.subarray(place, place + length) ?? null;
    };
    /** A draw's array in the record, read before the next is asked for: filled again by each. */
    const PART = new GuestSpan(/** @type {any} */ (null), 0, 0);
    /** `inRecord` for a whole draw. @param {number} at @param {number} length */
    const partOfRecord = (at, length)=>{
        const { source } = carried;
        if (!(source instanceof Uint8Array))
        {
            return inRecord(at, length);
        }
        const place = placeInRecord(at, length);
        if (place < 0)
        {
            return null;
        }
        PART.within = source;
        PART.place = place;
        PART.length = length;
        return PART;
    };

    /**
     * A call's data into a store at `at`, `size` bytes: the bytes given, or the part of a
     * ring's records it names.
     *
     * @param {Uint8Array} into @param {number} at @param {ByteSource | ByteWindow} data
     * @param {number} size
     */
    const putData = (into, at, data, size)=>{
        if (into === EMPTY_STORE)
        {
            return;
        }
        const part = data instanceof ByteWindow ? data : null;
        putBytes(into, at, part ? part.source : /** @type {ByteSource} */ (data),
            part ? part.from : 0, part ? Math.min(size, part.length) : size);
    };

    /**
     * A buffer object's bytes from `at`, as `readerFor` reads them.
     *
     * @param {any} buffer @param {number} at @param {number} length
     */
    const bufferRange = (buffer, at, length)=>{
        const bytes = buffer.data.subarray(at, Math.min(at + length, buffer.size));
        if (bytes.length === length)
        {
            return bytes;
        }
        // Past the store's end GL leaves what a draw reads undefined:
        // zeros, rather than a call that throws out of the program's.
        const whole = new Uint8Array(length);
        whole.set(bytes);
        return whole;
    };

    /**
     * Whether `readerFor` has a reader for an array of the buffer object `buffer`, zero for
     * guest memory: asked for every draw, so it makes none.
     *
     * @param {number} buffer
     */
    const readable = buffer=>(buffer !== 0 ? kernel.shareGroup().buffers.objects.has(buffer)
        : !!kernel.memory());

    /**
     * @param {string} name
     * @param {number} size
     * @param {number} type
     * @param {number} stride
     * @param {number} address
     * @param {boolean} [sized]  whether the entry point takes a size at all
     */
    function setArrayPointer(name, size, type, stride, address, sized = true){
        if (!enter(POINTER_CALLS[name], size, type, stride, address))
        {
            return;
        }
        const spec = ARRAYS[name];
        if (!spec.types.includes(type))
        {
            setError(GL.INVALID_ENUM);
            return;
        }
        if (stride < 0 || (sized && spec.sizes && !spec.sizes.includes(size)))
        {
            setError(GL.INVALID_VALUE);
            return;
        }
        // A packed word holds four components, all of which a sized array takes.
        if (sized && isPacked(type) && size !== 4)
        {
            setError(GL.INVALID_OPERATION);
            return;
        }
        keepPointer(name, clientActive, size, type, stride, address,
            arrayBuffer.values[0]);
    }

    /**
     * An array's pointer as it is, with nothing refused.
     *
     * @param {string} name @param {number} unit  a coordinate array's @param {number} size
     * @param {number} type @param {number} stride @param {number} address
     * @param {number} buffer  the buffer object it is an offset into, 0 for none
     */
    function keepPointer(name, unit, size, type, stride, address, buffer){
        const spec = ARRAYS[name];
        const pointer = name === 'texCoord' ? texCoordPointers[unit] : pointers[name];
        pointer.size = spec.sizes ? size : pointer.size;
        pointer.type = type;
        pointer.stride = stride;
        pointer.pointer = address;
        pointer.buffer = buffer;
        pointer.normalised = spec.normalised ? 1 : 0;
        // The generic attribute this array is: its binding point follows (4.3).
        const generic = GENERIC_OF[name] ?? (name === 'texCoord' ? 8 + unit : null);
        if (generic !== null)
        {
            kernel.side.attribBinding?.fromPointer(generic);
        }
    }

    /**
     * @param {number} cap
     * @returns {string | null} the array a client-state enum names
     */
    function arrayOfCap(cap){
        return ARRAY_OF_CAP.get(cap) ?? null;
    }

    /**
     * @param {string} name
     * @param {number} cap
     * @param {number} value
     */
    function setClientState(name, cap, value){
        if (!enter(name, cap))
        {
            return;
        }
        const array = arrayOfCap(cap);
        if (!array)
        {
            setError(GL.INVALID_ENUM);
            return;
        }
        if (array === 'texCoord')
        {
            texCoordPointers[clientActive].enabled = value;
        }
        setValue(cap, value);
    }

    /**
     * One whole vertex out of the arrays, current values standing in for
     * arrays that are off.
     *
     * @param {number} index
     * @param {number} [instance]  the instance it is drawn for
     * @param {number} [baseInstance]
     * @returns {any | null} null when the vertex array itself cannot be read
     */
    function gather(index, instance = 0, baseInstance = 0){
        const vertex = kernel.currentVertex();
        const enabled = (/** @type {string} */ name)=>record(ARRAYS[name].enable).values[0] !== 0;
        const fetch = (/** @type {string} */ name, /** @type {number} */ unit)=>{
            const pointer = name === 'texCoord' ? texCoordPointers[unit] : pointers[name];
            const read = readerFor(pointer);
            // A divided array reads by instance (glVertexAttribDivisor).
            const element = pointer.divisor
                ? Math.floor(instance / pointer.divisor) + baseInstance : index;
            return read ? readElement(read, pointer, element, pointer.normalised !== 0) : null;
        };
        if (enabled('vertex'))
        {
            const p = fetch('vertex', 0);
            if (!p)
            {
                return null;
            }
            vertex.position = [p[0], p[1], p[2] ?? 0, p[3] ?? 1];
        }
        if (enabled('color'))
        {
            const c = fetch('color', 0);
            if (c)
            {
                vertex.color = [c[0], c[1], c[2], c[3] ?? 1];
            }
        }
        if (enabled('normal'))
        {
            const n = fetch('normal', 0);
            if (n)
            {
                vertex.normal = n;
            }
        }
        if (enabled('secondary'))
        {
            const s = fetch('secondary', 0);
            if (s)
            {
                vertex.secondary = [s[0], s[1], s[2], 1];
            }
        }
        if (enabled('fogCoord'))
        {
            const f = fetch('fogCoord', 0);
            if (f)
            {
                vertex.fogCoord = f[0];
            }
        }
        for (let unit = 0; unit < TEXTURE_COORDS; unit++)
        {
            if (texCoordPointers[unit].enabled === 0)
            {
                continue;
            }
            const t = fetch('texCoord', unit);
            if (t)
            {
                vertex.texCoords[unit] = [t[0], t[1] ?? 0, t[2] ?? 0, t[3] ?? 1];
            }
        }
        vertex.texCoord = vertex.texCoords[0];
        return vertex;
    }

    /**
     * The arrays the draw being made reads, the context's one list filled again by each
     * draw (`enabledArrays`): a renderer reads it before the draw returns and keeps none of
     * it. An entry with no pointer is off.
     *
     * @type {import('./gpu-layout.js').ArrayRequest[]}
     */
    const drawn = DRAW_ARRAYS.map(({ name })=>({ name, pointer: null, normalised: false }));
    /** The arrays' version `drawn` was filled at, and whether under a program. */
    let drawnAt = -1;
    let drawnProgrammed = false;
    /** The number of what it holds, no other list's (`DrawRequest`'s `shape`). */
    let drawnShape = 0;
    const vertexProgram = record(GL.VERTEX_PROGRAM_ARB);

    /**
     * The enabled arrays as a renderer takes them, the vertex array first.
     * Under a vertex program or a GLSL program the generic attribute arrays
     * join them: an index whose canonical name a conventional array already
     * feeds stays out, because the conventional array is the one the
     * aliasing table resolves, and the rest arrive under their `attribN`
     * names.
     *
     * @returns {import('./gpu-layout.js').ArrayRequest[]}  `drawn`, the vertex array's on
     */
    function enabledArrays(){
        const programs = vertexProgram.values[0] !== 0 || kernel.side.glslExecutable?.()
            ? kernel.side.programs ?? null : null;
        if (drawnAt === shapes.version && drawnProgrammed === (programs !== null))
        {
            return drawn;
        }
        drawnAt = shapes.version;
        drawnProgrammed = programs !== null;
        drawnShape = shapesDrawn = shapesDrawn + 1 | 0 || 1;
        for (let k = 0; k < DRAW_ARRAYS.length; k++)
        {
            const { conventional, unit, generic } = DRAW_ARRAYS[k];
            const entry = drawn[k];
            const pointer = conventional !== null ? pointers[conventional]
                : unit >= 0 ? texCoordPointers[unit] : null;
            const enabled = conventional !== null
                ? record(ARRAYS[conventional].enable).values[0] !== 0
                : unit >= 0 && texCoordPointers[unit].enabled !== 0;
            const named = programs && generic >= 0 ? programs.genericArray(generic) : null;
            // The vertex array is read when it is on or no generic one takes its place.
            if (pointer && (enabled || (k === 0 && !named)))
            {
                entry.pointer = pointer;
                // The vertex array is never normalised.
                entry.normalised = k !== 0 && pointer.normalised !== 0;
            }
            else
            {
                entry.pointer = named;
                entry.normalised = !!named && named.normalised !== 0;
            }
        }
        return drawn;
    }

    /**
     * Whether a draw has a position to read: the conventional vertex array,
     * or the generic attribute zero array under a vertex program, which the
     * aliasing table makes the same attribute.
     */
    function hasVertexSource(){
        // Attribute 0's enable is the vertex array's enable: the aliasing
        // table's pairs are one array, whichever entry point enabled it.
        return vertexArray.values[0] !== 0;
    }

    /**
     * Hands a draw to the renderer as arrays, when there is one and it takes
     * them; otherwise the vertices are assembled here.
     *
     * @param {number} mode
     * @param {number} first
     * @param {number} count
     * @param {{ type: number, indices: number | ByteSource, from?: number,
     *     baseVertex?: number, ring?: import('./kept-ranges.js').RingIndices | null }
     *     | null} indexed  `from`: where in the bytes they begin; `ring`: client indices a
     *     command ring's draw names by their address
     * @param {Instancing} [instancing]
     * @param {import('./context-transform-feedback.js').Captured} [captured]  a draw of
     *     what transform feedback captured, `count` the most it may draw
     * @returns {boolean}
     */
    function drawFromArrays(mode, first, count, indexed, instancing = ONE_INSTANCE, captured){
        if (!kernel.drawArrays)
        {
            refusal = 'no device';
            return false;
        }
        const arrays = enabledArrays();
        // The position array, conventional or generic, is the one a draw
        // cannot be read without.
        if (!readable(/** @type {import('./arrays.js').ArrayPointer} */ (arrays[0].pointer).buffer))
        {
            refusal = 'unreadable';
            return false;
        }
        refusal = 'refused';
        /** @type {import('./gpu.js').DrawRequest['indices']} */
        let indices = null;
        const request = drawRequest;
        if (indexed)
        {
            const length = count * componentBytes(indexed.type);
            const bound = elementBuffer.values[0];
            const supplied = indexed.indices;
            if (typeof supplied === 'number' && !readable(bound))
            {
                refusal = 'unreadable';
                return false;
            }
            const base = typeof supplied === 'number' ? supplied : 0;
            const ring = indexed.ring ?? null;
            const offset = ring ? ring.at : base;
            // The scan cache in gpu.js needs the object itself, not just its
            // bytes, to tell "still what it scanned" from "redefined since":
            // present only for an index list that actually lives in a bound
            // ELEMENT_ARRAY_BUFFER, never for one already dereferenced into
            // its own scratch bytes or read from client memory.
            const bufferObject = typeof supplied === 'number' && bound !== 0
                ? kernel.shareGroup().buffers.objects.get(bound) ?? null
                : null;
            // Client indices the renderer keeps by their range (`keep`): it takes them
            // where they lie once it has taken the draw.
            const kept = kernel.keep !== null && bound === 0 && length > 0
                && (typeof supplied === 'number' || ring !== null)
                && indicesAsTheyLie(mode, indexed.type, offset,
                    record(GL.SHADE_MODEL).values[0] === GL.FLAT,
                    record(GL.PROVOKING_VERTEX).values[0] === GL.LAST_VERTEX_CONVENTION,
                    kernel.side.glslExecutable?.()?.linked);
            // A bound buffer's indices are read where they lie in its store.
            const inStore = bufferObject !== null && base + length <= bufferObject.size;
            indices = drawIndices;
            indices.bytes = kept ? null : typeof supplied !== 'number' ? supplied
                : bound === 0 ? readGuest(base, length) : inStore ? bufferObject.data
                    : bufferRange(/** @type {any} */ (bufferObject), base, length);
            indices.from = typeof supplied !== 'number' ? indexed.from ?? 0 : inStore ? base : 0;
            indices.type = indexed.type;
            indices.buffer = bufferObject;
            indices.offset = offset;
            indices.length = length;
            indices.ring = kept ? ring : null;
        }
        request.mode = mode;
        request.first = first;
        request.count = count;
        request.indices = indices;
        request.arrays = arrays;
        request.shape = drawnShape;
        request.baseVertex = indexed?.baseVertex ?? 0;
        request.instances = instancing.instances;
        request.baseInstance = instancing.baseInstance;
        request.drawID = drawID;
        request.captured = captured;
        // What the record carries is this draw's alone.
        request.lock = carried.source ? null : locked;
        request.keep = carried.source ? null : kernel.keep;
        try
        {
            return kernel.drawArrays(request);
        }
        finally
        {
            // Nothing of the draw is held past it.
            request.indices = null;
            drawIndices.bytes = null;
            drawIndices.buffer = null;
            drawIndices.ring = null;
            request.captured = undefined;
        }
    }

    // A draw's readers, made once rather than a draw: the guest's memory and
    // the share group's buffers as they are when the draw reads them.
    /** @param {number} at @param {number} n @returns {ByteSource} */
    const readGuest = (at, n)=>{
        const given = partOfRecord(at, n);
        if (given)
        {
            return given;
        }
        const guest = kernel.memory()?.guest;
        if (!guest)
        {
            // A draw from client arrays is refused before it is handed over
            // when there is no guest memory (`readerFor`): nothing to read here
            // is an engine fault, not an empty array.
            throw new Error(`a draw read ${n} bytes of client arrays at 0x${(at >>> 0)
                .toString(16)} with no guest memory`);
        }
        // A model records the read even when only its remote twin consumes
        // the bytes. Keep the address across device ring reservations.
        return checkedSpan(guest, at, n);
    };
    /** @param {number} name */
    const bufferObject = name=>kernel.shareGroup().buffers.objects.get(name);

    /**
     * The draw being made, the context's one request filled again by each draw
     * (`drawFromArrays`): a renderer reads it before the draw returns and keeps none of it.
     *
     * @type {import('./gpu.js').DrawRequest & { indices: any }}
     */
    const drawRequest = { mode: 0, first: 0, count: 0, indices: null, arrays: drawn, shape: 0,
        baseVertex: 0, instances: 1, baseInstance: 0, drawID: 0, captured: undefined,
        lock: null, read: readGuest, keep: null, bufferObject };
    /**
     * An elements draw's indices as `drawElementsWith` hands them to `drawFromArrays`, filled
     * again by each.
     */
    const elementsDrawn = { type: 0, indices: /** @type {number | ByteSource} */ (0), from: 0,
        baseVertex: 0, ring: /** @type {import('./kept-ranges.js').RingIndices | null} */ (null) };
    /** Its indices, where it has them. */
    const drawIndices = { bytes: /** @type {ByteSource | null} */ (null), from: 0, type: 0,
        buffer: /** @type {import('./objects.js').BufferObject | null} */ (null), offset: 0,
        length: 0, ring: /** @type {import('./kept-ranges.js').RingIndices | null} */ (null) };

    /**
     * Why the last draw by arrays was not handed over as arrays: the device's
     * renderer said no (`refused`: a layout it cannot bind, a list being
     * compiled), there is none, or an array cannot be read.
     */
    let refusal = 'refused';

    /**
     * @param {string} name
     * @param {number} mode
     * @param {number[]} indices
     * @param {string} [why]  the refusal that sent the draw here
     * @param {Instancing} [instancing]
     */
    function drawIndexed(name, mode, indices, why = 'refused', instancing = ONE_INSTANCE){
        if (kernel.inPrimitive())
        {
            setError(GL.INVALID_OPERATION);
            return;
        }
        if (!PRIMITIVE_MODES.has(mode))
        {
            setError(GL.INVALID_ENUM);
            return;
        }
        if (geometryLayout())
        {
            lose(`${name} ran a geometry shader where the draw could not reach the device,`
                + ' and drew nothing');
            return;
        }
        if (mode === TESS.PATCHES)
        {
            lose(`${name} drew patches where the draw could not reach the device, and drew`
                + ' nothing');
            return;
        }
        const plain = WITHOUT_ADJACENCY.get(mode);
        /** The draw's vertices in order: through the adjacency's expansion where it has one. */
        const order = plain === undefined ? null
            : /** @type {Uint32Array} */ (expandMode(mode, indices.length));
        if (plain !== undefined)
        {
            mode = plain;
        }
        if (record(GL.VERTEX_ARRAY).values[0] === 0)
        {
            return;
        }
        if (!readerFor(pointers.vertex))
        {
            lose(`${name} was called with no way to read the vertex array, and drew nothing`);
            return;
        }
        // Each instance a draw of its own, in order, as the GPU draws them.
        for (let instance = 0; instance < instancing.instances; instance++)
        {
            const vertices = [];
            const count = order ? order.length : indices.length;
            for (let k = 0; k < count; k++)
            {
                const index = indices[order ? order[k] : k];
                const vertex = gather(index, instance, instancing.baseInstance);
                if (vertex)
                {
                    vertices.push(vertex);
                }
            }
            kernel.drawVertices(mode, vertices, why);
        }
    }

    /**
     * @param {number} count
     * @param {number} type
     * @param {number | ByteSource} indices @param {number} [from]  where in the bytes
     * @returns {number[] | null}
     */
    function readIndices(count, type, indices, from = 0){
        const bound = elementBuffer.values[0];
        const base = typeof indices === 'number' ? indices : from;
        const read = typeof indices !== 'number'
            ? (/** @type {number} */ at, /** @type {number} */ length)=>
                indices.subarray(at, at + length)
            : readerFor({ size: 1, type, stride: 0, pointer: 0, buffer: bound });
        if (!read)
        {
            return null;
        }
        const out = [];
        for (let i = 0; i < count; i++)
        {
            out.push(readIndex(read, base, type, i));
        }
        return out;
    }

    /** @param {number} target @returns {import('./objects.js').BufferObject | null} */
    function boundBuffer(target){
        const query = BINDING_QUERIES.get(target) ?? null;
        if (query === null)
        {
            setError(GL.INVALID_ENUM);
            return null;
        }
        const name = record(query).values[0];
        const buffer = name === 0 ? null : kernel.shareGroup().buffers.objects.get(name);
        if (!buffer)
        {
            setError(GL.INVALID_OPERATION);
            return null;
        }
        return buffer;
    }

    /**
     * The conventional array name a generic attribute index aliases, or null
     * for the indices the aliasing table leaves generic of their own.
     *
     * @param {number} index
     * @returns {string | null}
     */
    const conventionalName = index=>index === 0 ? 'vertex'
        : index === 2 ? 'normal'
            : index === 3 ? 'color'
                : index === 4 ? 'secondary'
                    : index === 5 ? 'fogCoord'
                        : null;

    /**
     * The conventional pointer record a generic attribute index aliases: the
     * pair is one array, so a generic pointer or enable write lands here and
     * a conventional write lands where the generic queries read.
     *
     * @param {number} index
     * @returns {ArrayRecord | null}
     */
    const aliasRecord = index=>{
        if (index >= 8 && index < 8 + TEXTURE_COORDS)
        {
            return texCoordPointers[index - 8];
        }
        const name = conventionalName(index);
        return name === null ? null : pointers[name];
    };

    /** @param {number} index @param {number} value */
    const aliasSetEnable = (index, value)=>{
        if (index >= 8 && index < 8 + TEXTURE_COORDS)
        {
            const unit = index - 8;
            texCoordPointers[unit].enabled = value;
            if (unit === clientActive)
            {
                setValue(GL.TEXTURE_COORD_ARRAY, value);
            }
            return;
        }
        setValue(ARRAYS[/** @type {string} */ (conventionalName(index))].enable, value);
    };

    /** @param {number} index @returns {number} */
    const aliasEnabled = index=>index >= 8 && index < 8 + TEXTURE_COORDS
        ? texCoordPointers[index - 8].enabled
        : record(ARRAYS[/** @type {string} */ (conventionalName(index))].enable).values[0];

    /**
     * Bytes of the store the program changed, for the copies kept elsewhere.
     *
     * @param {import('./objects.js').BufferObject} buffer @param {number} offset
     * @param {number} size
     */
    const noteWritten = (buffer, offset, size)=>{
        buffer.blank = false;
        widenWritten(buffer, offset, offset + size);
        buffer.version++;
    };

    /**
     * Whether a map keeps GL from the store: one made persistent (4.4)
     * does not.
     *
     * @param {import('./objects.js').BufferObject} buffer
     */
    const mappedApart = buffer=>buffer.mapped !== 0
        && (buffer.accessFlags & GL.MAP_PERSISTENT_BIT) === 0;

    /** @returns {Set<import('./objects.js').BufferObject>} the share group's persistent maps */
    const persistentMaps = ()=>{
        const group = /** @type {any} */ (kernel.shareGroup());
        return group.persistentMaps ??= new Set();
    };

    /**
     * What the program wrote through its persistent maps, into the stores,
     * before GL reads them: the map is a copy in guest memory, which every
     * draw and buffer read looks at first, coherent or not -- a write seen
     * early is one the program may not count on missing.
     */
    const refreshMapped = ()=>{
        const held = persistentMaps();
        const memory = kernel.memory();
        if (held.size === 0 || !memory)
        {
            return;
        }
        for (const buffer of held)
        {
            if ((buffer.accessFlags & GL.MAP_WRITE_BIT) === 0)
            {
                continue;
            }
            // A guest page may be followed by an unrelated frame. Consume
            // each byte once, including when a writer changes it mid-scan.
            const store = buffer.data;
            let first = buffer.mapLength;
            let end = 0;
            memory.guest.foldBytes(buffer.mapped, buffer.mapLength, (_, done, page)=>{
                const base = buffer.mapOffset + done;
                for (let i = 0; i < page.length; i++)
                {
                    const value = page[i];
                    if (value !== store[base + i])
                    {
                        store[base + i] = value;
                        first = Math.min(first, done + i);
                        end = done + i + 1;
                    }
                }
                return undefined;
            }, undefined);
            if (end > first)
            {
                noteWritten(buffer, buffer.mapOffset + first, end - first);
            }
        }
    };

    /**
     * What GL wrote into a store, into the program's persistent map of it.
     *
     * @param {import('./objects.js').BufferObject} buffer @param {number} offset
     * @param {number} size
     */
    const mirrorToMap = (buffer, offset, size)=>{
        if (buffer.mapped === 0 || (buffer.accessFlags & GL.MAP_PERSISTENT_BIT) === 0)
        {
            return;
        }
        const start = Math.max(offset, buffer.mapOffset);
        const end = Math.min(offset + size, buffer.mapOffset + buffer.mapLength);
        if (end > start)
        {
            // Written into guest memory before the call returns: the store's
            // own bytes are handed, not a copy of them.
            kernel.memory()?.guest.setBytes(buffer.mapped + start - buffer.mapOffset,
                buffer.data, start, end - start);
        }
    };

    /**
     * Bytes GL itself writes into a store (a getter packing into the bound
     * pixel pack buffer), noted as the program's writes are.
     *
     * @param {import('./objects.js').BufferObject} buffer @param {number} offset
     * @param {Uint8Array} bytes
     */
    function storeIntoBuffer(buffer, offset, bytes){
        // Bytes a packer wrote where they lie in the store are there already.
        if (!buffer.away && (bytes.buffer !== buffer.data.buffer
            || bytes.byteOffset !== buffer.data.byteOffset + offset))
        {
            buffer.data.set(bytes, offset);
        }
        noteWritten(buffer, offset, bytes.length);
        mirrorToMap(buffer, offset, bytes.length);
    }
    kernel.side.storeIntoBuffer = storeIntoBuffer;

    /**
     * The array pointers as they are now, for a vertex array object or the
     * client attribute stack to keep.
     *
     * @param {Record<string, ArrayRecord>} from
     */
    const pointersNow = from=>Object.fromEntries(
        Object.entries(from).map(([name, pointer])=>[name, pointer.saved()]));

    /**
     * Whether a map of `bits` is refused for the store's flags (4.4): what
     * it reads, writes, keeps or keeps coherent must be the store's to give.
     *
     * @param {import('./objects.js').BufferObject} buffer @param {number} bits
     */
    const mapRefused = (buffer, bits)=>(bits & MAP_NEEDS
        & ~(buffer.immutable ? buffer.storageFlags : MUTABLE_STORAGE)) !== 0;

    /**
     * Maps part of a store into guest memory: a copy of the bytes there, as
     * the range's own allocation, unless the map discards them anyway.
     *
     * @param {import('./objects.js').BufferObject} buffer @param {number} offset
     * @param {number} length @param {number} bits  MAP_*_BIT @param {string} call
     * @returns {number}
     */
    const mapRange = (buffer, offset, length, bits, call)=>{
        const memory = kernel.memory();
        // A map starts where the store's byte would on a boundary of
        // GL_MIN_MAP_BUFFER_ALIGNMENT: a range from byte 3 is at 3 past one
        // (Wine's opengl32 test_memory_map), and SSE copies into a whole map
        // find it aligned.
        const skew = offset % MAP_ALIGNMENT;
        const block = memory?.allocate
            ? memory.allocate(Math.max(1, length) + skew + MAP_ALIGNMENT - 1) : 0;
        const address = block === 0 ? 0
            : Math.ceil(block / MAP_ALIGNMENT) * MAP_ALIGNMENT + skew;
        if (address === 0)
        {
            lose(`${call} could not map a buffer into guest memory: a program that`
                + ' fills its buffers by mapping gets null and draws nothing from them');
            setError(GL.OUT_OF_MEMORY);
            return 0;
        }
        const discards = (bits
            & (GL.MAP_INVALIDATE_RANGE_BIT | GL.MAP_INVALIDATE_BUFFER_BIT)) !== 0;
        if (!discards && length > 0 && memory)
        {
            // Even a map of buffer.size may cover only part of the room.
            const write = memory.fillMap ?? memory.guest.setBytes;
            if (buffer.away && !(buffer.blank && !buffer.captured && !buffer.device))
            {
                lose(`${call} mapped a buffer whose bytes are the worker's before they were`
                    + ' asked for: the program reads zeros');
            }
            if (buffer.away)
            {
                fillZeros(write, address, length);
            }
            else
            {
                write(address, buffer.data, offset, length);
            }
        }
        buffer.mapped = address;
        buffer.mapBlock = block;
        buffer.access = accessOfBits(bits);
        buffer.accessFlags = bits;
        buffer.mapOffset = offset;
        buffer.mapLength = length;
        if ((bits & GL.MAP_PERSISTENT_BIT) !== 0)
        {
            persistentMaps().add(buffer);
        }
        return address;
    };

    /**
     * Copies what the program wrote in a mapped range back into the store.
     *
     * @param {import('./objects.js').BufferObject} buffer @param {number} offset
     * @param {number} length  in the store
     */
    const writeBack = (buffer, offset, length)=>{
        const memory = kernel.memory();
        if (!memory || length <= 0)
        {
            return;
        }
        takeIn(buffer, buffer.mapped + offset - buffer.mapOffset, length, offset);
        noteWritten(buffer, offset, length);
    };

    /**
     * A store of `size` bytes for `buffer`, held in the run's cache, in place of the one it
     * had: zeros, unless the `data` its caller writes into it next fills all of it. False
     * where the cache has no room (GL_OUT_OF_MEMORY, said as a loss), the buffer as it was.
     *
     * @param {import('./objects.js').BufferObject} buffer @param {number} size
     * @param {string} call @param {number | ByteSource | ByteWindow | null} data
     */
    const storeFor = (buffer, size, call, data)=>{
        const whole = typeof data === 'number' ? data !== 0 && Boolean(kernel.memory())
            : (data?.length ?? 0) >= size;
        // A program may orphan a store between uploads. Give back an
        // oversized room when both definitions fit in less than half of it.
        if (kernel.storesElsewhere && !buffer.asked)
        {
            letGoOfStore(buffer);
            buffer.away = true;
            return true;
        }
        buffer.away = false;
        const again = buffer.held?.again?.(size, buffer.size, whole);
        if (again)
        {
            buffer.data = again;
            return true;
        }
        if (size === 0)
        {
            letGoOfStore(buffer);
            return true;
        }
        /** @type {import('../../cache/scratch.js').Held} */
        let held;
        try
        {
            const other = buffer.held?.refit?.(size, whole);
            if (other)
            {
                buffer.data = other;
                return true;
            }
            held = kernel.holdBuffer(size, whole);
        }
        catch (e){
            // The cache's refusal (`cache/scratch.js` NoRoom), known by its name: this
            // layer does not import the cache's code.
            if (/** @type {any} */ (e)?.name !== 'NoRoom')
            {
                throw e;
            }
            lose(`${call} found no room in the run's cache for a store of ${size} bytes: the`
                + ' buffer keeps the store it had');
            setError(GL.OUT_OF_MEMORY);
            return false;
        }
        letGoOfStore(buffer);
        buffer.data = held.bytes;
        buffer.held = held;
        held.until(buffer);
        return true;
    };

    /**
     * The program's bytes into a store; where the store is the worker's (`away`), only read,
     * which lends them to it.
     *
     * @param {import('./objects.js').BufferObject} buffer @param {number} address
     * @param {number} length @param {number} at  in the store
     */
    const takeIn = (buffer, address, length, at)=>{
        const guest = kernel.memory()?.guest;
        if (guest && buffer.away)
        {
            verifyGuestRange(guest, address, length);
        }
        else
        {
            guest?.snapshot(address, length, buffer.data, at);
        }
    };

    /** @param {import('./objects.js').BufferObject} buffer */
    const letGoOfStore = buffer=>{
        if (buffer.held)
        {
            buffer.held.release();
            buffer.held = null;
        }
        buffer.data = EMPTY_STORE;
    };

    /**
     * What a buffer object nothing refers to holds: its map, its copy on the device, its store.
     *
     * @param {import('./objects.js').BufferObject} buffer
     */
    const giveBackBuffer = buffer=>{
        if (buffer.mapped !== 0)
        {
            unmap(buffer);
        }
        kernel.bufferDeleted?.(buffer);
        letGoOfStore(buffer);
    };
    kernel.side.giveBackBuffer = giveBackBuffer;
    kernel.side.takesMode = takesMode;

    /** The map ended: its memory given back and its state the unmapped one. */
    /** @param {import('./objects.js').BufferObject} buffer */
    const unmap = buffer=>{
        persistentMaps().delete(buffer);
        kernel.memory()?.free?.(buffer.mapBlock);
        buffer.mapped = 0;
        buffer.mapBlock = 0;
        buffer.accessFlags = 0;
        buffer.mapOffset = 0;
        buffer.mapLength = 0;
    };

    Object.assign(kernel.side, {
        pointers,
        texCoordPointers,
        arrayAlias: {
            record: aliasRecord, setEnable: aliasSetEnable, enabled: aliasEnabled,
        },
        clientActiveUnit: ()=>clientActive,

        /**
         * What a vertex array object holds, taken from the context as it is:
         * every array's pointer and enable, the generic ones', and the
         * element array buffer binding.
         *
         * @returns {any}
         */
        vertexArrayState(){
            return {
                values: new Map(VERTEX_ARRAY_OBJECT_QUERIES.map(query=>
                    [query, [...record(query).values]])),
                pointers: pointersNow(pointers),
                texCoordPointers: texCoordPointers.map(pointer=>pointer.saved()),
                programs: kernel.side.saveClientPrograms(GL.CLIENT_VERTEX_ARRAY_BIT),
            };
        },

        /**
         * Makes a vertex array object's state the context's (glBindVertexArray);
         * the client-active unit and the lock stay as they are.
         *
         * @param {any} state  as `vertexArrayState` gave it
         */
        useVertexArrayState(state){
            for (const [query, values] of state.values)
            {
                setState(query, [...values]);
            }
            for (const name of Object.keys(pointers))
            {
                Object.assign(pointers[name], state.pointers[name]);
            }
            texCoordPointers.forEach((pointer, i)=>{
                Object.assign(pointer, state.texCoordPointers[i]);
            });
            coordinatesEnabled();
            kernel.side.restoreClientPrograms(state.programs);
        },

        /** @param {number} mask @returns {any} */
        saveClient(mask){
            if ((mask & GL.CLIENT_VERTEX_ARRAY_BIT) === 0)
            {
                return null;
            }
            return {
                pointers: pointersNow(pointers),
                texCoordPointers: texCoordPointers.map(pointer=>pointer.saved()),
                clientActive,
                // cold: a push of the client's state.
                locked: locked && { ...locked },
            };
        },

        /** @param {number} mask @param {any} saved */
        restoreClient(mask, saved){
            if (!saved)
            {
                return;
            }
            for (const name of Object.keys(pointers))
            {
                Object.assign(pointers[name], saved.pointers[name]);
            }
            texCoordPointers.forEach((pointer, i)=>{
                Object.assign(pointer, saved.texCoordPointers[i]);
            });
            clientActive = saved.clientActive;
            locked = saved.locked && Object.assign(LOCK, saved.locked);
            coordinatesEnabled();
        },
    });

    /**
     * What transform feedback wrote is on the device, and a read here is of
     * the program's own bytes: said, as what it reads is not what was captured.
     *
     * @param {string} name @param {import('./objects.js').BufferObject} buffer
     */
    function readsCaptured(name, buffer){
        if (buffer.captured)
        {
            lose(`${name} read a buffer transform feedback wrote on the device: it read what`
                + ' the program last stored there, not what was captured');
        }
    }

    /** The geometry shader of the program in use, if it has one. */
    function geometryLayout(){
        return kernel.side.glslExecutable?.()?.linked.geometryLayout ?? null;
    }

    /**
     * Whether the program in use draws a mode: one with a geometry shader
     * only the modes of its input primitive (OpenGL 3.2 section 2.12.1),
     * and while transform feedback captures only the modes of its primitive.
     *
     * @param {number} mode
     */
    function takesMode(mode){
        const layout = geometryLayout();
        const linked = /** @type {import('./glsl-link.js').LinkedProgram | undefined} */ (
            kernel.side.glslExecutable?.()?.linked);
        if (!tessellationTakes(mode, linked))
        {
            return false;
        }
        // After tessellation a geometry shader takes the tessellator's
        // primitives (OpenGL 4.0 section 2.13.1).
        const tessellated = linked?.tessLayout ? linked.tessLayout.pointMode ? GL.POINTS
            : TESSELLATED[linked.tessLayout.mode] : mode;
        return (!layout || drawsGeometryInput(tessellated, layout.input))
            && (kernel.side.feedbackTakes?.(tessellated, layout) ?? true);
    }

    /**
     * Whether a core profile lets a draw be made: it draws only from a
     * vertex array object, and no quads or polygons (3.2 appendix E.2).
     *
     * @param {number} mode @returns {boolean}
     */
    function coreAllows(mode){
        if (!kernel.core)
        {
            return true;
        }
        if (CORE_REMOVED_MODES.has(mode))
        {
            setError(GL.INVALID_ENUM);
            return false;
        }
        if (record(GL.VERTEX_ARRAY_BINDING).values[0] === 0)
        {
            setError(GL.INVALID_OPERATION);
            return false;
        }
        return true;
    }

    /**
     * The indices of a range. Apart from `drawArraysWith`: a callback there that reads its
     * arguments has every draw make a scope for them, the ones that never get here too.
     *
     * @param {number} first @param {number} count
     */
    const numbersFrom = (first, count)=>Array.from({ length: count }, (_, i)=>first + i);

    /**
     * A draw by a range of the arrays, as many times as there are instances.
     *
     * @param {string} name @param {number} mode @param {number} first @param {number} count
     * @param {Instancing} instancing
     */
    function drawArraysWith(name, mode, first, count, instancing){
        refreshMapped();
        if (!coreAllows(mode))
        {
            return;
        }
        if (count < 0 || first < 0 || instancing.instances < 0)
        {
            setError(GL.INVALID_VALUE);
            return;
        }
        if (!PRIMITIVE_MODES.has(mode))
        {
            setError(GL.INVALID_ENUM);
            return;
        }
        if (kernel.inPrimitive() || !takesMode(mode))
        {
            setError(GL.INVALID_OPERATION);
            return;
        }
        if (!kernel.side.drawComplete())
        {
            setError(GL.INVALID_FRAMEBUFFER_OPERATION);
            return;
        }
        if (!hasVertexSource() || drawFromArrays(mode, first, count, null, instancing))
        {
            return;
        }
        drawIndexed(name, mode, numbersFrom(first, count), refusal, instancing);
    }

    /**
     * A draw of what a transform feedback object's last capture wrote
     * (OpenGL 4.0 and 4.2 glDrawTransformFeedback and its forms): as many
     * vertices as it wrote into its first buffer, counted by the device.
     *
     * @param {string} name @param {number} mode @param {number} object
     * @param {number} stream @param {number} instances
     */
    function drawCaptured(name, mode, object, stream, instances){
        refreshMapped();
        if (!coreAllows(mode))
        {
            return;
        }
        if (!PRIMITIVE_MODES.has(mode))
        {
            setError(GL.INVALID_ENUM);
            return;
        }
        const found = kernel.side.feedbackCaptured?.(object, stream)
            ?? { error: GL.INVALID_VALUE };
        if ('error' in found)
        {
            setError(found.error);
            return;
        }
        if (instances < 0)
        {
            setError(GL.INVALID_VALUE);
            return;
        }
        if (kernel.inPrimitive() || !takesMode(mode))
        {
            setError(GL.INVALID_OPERATION);
            return;
        }
        if (!kernel.side.drawComplete())
        {
            setError(GL.INVALID_FRAMEBUFFER_OPERATION);
            return;
        }
        const captured = found.captured;
        if (!captured || captured.most === 0 || instances === 0 || !hasVertexSource()
            || drawFromArrays(mode, 0, captured.most, null, { instances, baseInstance: 0 },
                captured))
        {
            return;
        }
        lose(`${name} drew nothing: how many vertices it draws is counted on the device,`
            + ` and the draw could not be made there (${refusal})`);
    }

    /**
     * A draw by an index list, each index moved by the base vertex (OpenGL 3.2)
     * before the arrays are read, as many times as there are instances.
     *
     * @param {string} name @param {number} mode @param {number} count @param {number} type
     * @param {number | ByteSource | ByteWindow | import('./kept-ranges.js').RingIndices} given
     *        an address, an offset into the element buffer, the bytes or a part of them, or
     *        client indices a ring's draw names by their address (`playRing`)
     * @param {number} baseVertex @param {Instancing} instancing
     */
    function drawElementsWith(name, mode, count, type, given, baseVertex, instancing){
        refreshMapped();
        // A ring's draw that names its indices by address: what it has of them is read
        // here, the copy it hands or, without one, the program's memory, found unwritten.
        const ring = isRingIndices(given) ? given : null;
        const part = given instanceof ByteWindow ? given : null;
        const indices = part ? part.source : ring ? ring.copy ?? ring.at
            : /** @type {number | ByteSource} */ (given);
        const from = part ? part.from : ring?.copy ? ring.from : 0;
        if (!coreAllows(mode))
        {
            return;
        }
        if (count < 0 || instancing.instances < 0)
        {
            setError(GL.INVALID_VALUE);
            return;
        }
        if (!INDEX_TYPES.has(type) || !PRIMITIVE_MODES.has(mode))
        {
            setError(GL.INVALID_ENUM);
            return;
        }
        if (kernel.inPrimitive() || !takesMode(mode))
        {
            setError(GL.INVALID_OPERATION);
            return;
        }
        if (!kernel.side.drawComplete())
        {
            setError(GL.INVALID_FRAMEBUFFER_OPERATION);
            return;
        }
        if (restarting(name, mode, count, type, indices, from, baseVertex, instancing))
        {
            return;
        }
        const indexed = elementsDrawn;
        indexed.type = type;
        indexed.indices = indices;
        indexed.from = from;
        indexed.baseVertex = baseVertex;
        indexed.ring = ring;
        const made = !hasVertexSource() || drawFromArrays(mode, 0, count, indexed, instancing);
        indexed.indices = 0;
        indexed.ring = null;
        if (made)
        {
            return;
        }
        const list = readIndices(count, type, indices, from);
        if (!list)
        {
            lose(`${name} was called with no way to read its indices, and drew nothing`);
            return;
        }
        drawIndexed(name, mode, baseVertex === 0 ? list : movedBy(list, baseVertex),
            refusal, instancing);
    }

    /**
     * Primitive restart (OpenGL 3.1 section 2.8.1, 4.3's fixed index): with it
     * on, an index equal to the restart index ends the primitive and starts
     * the next, so the draw is made as the draws of the runs between them,
     * each its own strip, fan, loop or list, as the specification describes
     * it. False when it is off or no index is the restart index, for the
     * draw to go on as one.
     *
     * @param {string} name @param {number} mode @param {number} count @param {number} type
     * @param {number | ByteSource} indices @param {number} from  where in them they begin
     * @param {number} baseVertex @param {Instancing} instancing
     * @returns {boolean} whether the draw was made here
     */
    function restarting(name, mode, count, type, indices, from, baseVertex, instancing){
        const fixed = restartFixed.values[0] !== 0;
        if (!fixed && restartOn.values[0] === 0)
        {
            return false;
        }
        const size = componentBytes(type);
        const restart = fixed ? 2 ** (size * 8) - 1
            : record(GL.PRIMITIVE_RESTART_INDEX).values[0] >>> 0;
        const list = readIndices(count, type, indices, from);
        if (!list || !list.includes(restart))
        {
            return false;
        }
        let start = 0;
        for (let at = 0; at <= list.length; at++)
        {
            if (at === list.length || list[at] === restart)
            {
                if (at > start)
                {
                    const run = typeof indices === 'number' ? indices + start * size
                        : new ByteWindow(indices, from + start * size, (at - start) * size);
                    // A run holds no restart index, and draws as one.
                    drawElementsWith(name, mode, at - start, type, run, baseVertex,
                        instancing);
                }
                start = at + 1;
            }
        }
        return true;
    }

    /**
     * The words of indirect commands (4.0, 4.3): `count` commands of `words`
     * each, `stride` bytes apart, from the bound DRAW_INDIRECT_BUFFER or,
     * with none bound, from the program's memory, which the compatibility
     * profile allows. Null, and the error raised, when they cannot be read.
     *
     * @param {number} offset @param {number} count @param {number} stride
     * @param {number} words
     * @returns {number[][] | null}
     */
    function indirectCommands(offset, count, stride, words){
        if (offset % 4 !== 0 || stride % 4 !== 0 || count < 0)
        {
            setError(GL.INVALID_VALUE);
            return null;
        }
        const step = stride || words * 4;
        const bound = record(GL.DRAW_INDIRECT_BUFFER_BINDING).values[0];
        const buffer = bound === 0 ? null : kernel.shareGroup().buffers.objects.get(bound);
        refreshMapped();
        if (buffer && (mappedApart(buffer) || (count > 0
            && offset + (count - 1) * step + words * 4 > buffer.size)))
        {
            // A command past the store's end, or one mapped, is refused.
            setError(GL.INVALID_OPERATION);
            return null;
        }
        const read = readerFor({ size: 1, type: GL.UNSIGNED_INT, stride: 0, pointer: 0,
            buffer: bound });
        if (!read)
        {
            lose('an indirect draw read its commands from memory there is no way to read,'
                + ' and drew nothing');
            return null;
        }
        return Array.from({ length: count }, (unused, k)=>Array.from({ length: words },
            (none, w)=>readIndex(read, offset + k * step, GL.UNSIGNED_INT, w)));
    }

    /**
     * How many indirect draws a counted call (4.6) makes: the word at
     * `offset` of the bound PARAMETER_BUFFER, no more than `most`. Null, and
     * the error raised, when there is none to read.
     *
     * @param {number} offset @param {number} most
     * @returns {number | null}
     */
    function drawCountAt(offset, most){
        if (offset % 4 !== 0 || most < 0)
        {
            setError(GL.INVALID_VALUE);
            return null;
        }
        const bound = record(GL.PARAMETER_BUFFER_BINDING).values[0];
        const buffer = bound === 0 ? null : kernel.shareGroup().buffers.objects.get(bound);
        refreshMapped();
        if (!buffer || mappedApart(buffer) || offset + 4 > buffer.size)
        {
            setError(GL.INVALID_OPERATION);
            return null;
        }
        const read = /** @type {NonNullable<ReturnType<typeof readerFor>>} */ (readerFor(
            { size: 1, type: GL.UNSIGNED_INT, stride: 0, pointer: 0, buffer: bound }));
        return Math.min(most, readIndex(read, offset, GL.UNSIGNED_INT, 0));
    }

    /**
     * Which draw of a multi-draw the draw being made is (gl_DrawID, 4.6
     * section 11.1.3.9): 0 for a draw of its own.
     */
    let drawID = 0;

    /**
     * Makes `draw` the `index`-th draw of a multi-draw.
     *
     * @param {number} index @param {() => void} draw
     */
    function numbered(index, draw){
        drawID = index;
        try
        {
            draw();
        }
        finally
        {
            drawID = 0;
        }
    }

    /**
     * Arrays draws by indirect commands, made now even while a list is
     * compiled: a list does not hold them (4.6 compatibility section 21.4).
     *
     * @param {string} name @param {number} mode @param {number[][] | null} commands
     */
    function drawArraysIndirectly(name, mode, commands){
        kernel.executed(()=>{
            (commands ?? []).forEach(([count, instances, first, baseInstance], k)=>{
                numbered(k, ()=>drawArraysWith(name, mode, first, count,
                    { instances, baseInstance }));
            });
        });
    }

    /**
     * Elements draws by indirect commands, which read their indices from the
     * bound element buffer, never from the program's memory.
     *
     * @param {string} name @param {number} mode @param {number} type
     * @param {() => number[][] | null} commands
     */
    function drawElementsIndirectly(name, mode, type, commands){
        if (!INDEX_TYPES.has(type))
        {
            setError(GL.INVALID_ENUM);
            return;
        }
        if (elementBuffer.values[0] === 0)
        {
            setError(GL.INVALID_OPERATION);
            return;
        }
        const size = componentBytes(type);
        kernel.executed(()=>{
            (commands() ?? []).forEach((command, k)=>{
                const [count, instances, firstIndex, baseVertex, baseInstance] = command;
                numbered(k, ()=>drawElementsWith(name, mode, count, type, firstIndex * size,
                    baseVertex | 0, { instances, baseInstance }));
            });
        });
    }

    /**
     * The buffer objects whose bytes this side does not keep and a call made now would read:
     * those its caller asks the worker for first. A call that reads one not named here says so
     * (`lose`).
     *
     * @param {string} name @param {number} first  the call's first argument, a target or a name
     * @param {number} access  its fourth, a range map's bits
     * @returns {readonly number[]}  filled again by the next call
     */
    function storesAsked(name, first, access){
        STORES.length = 0;
        // Unlike a draw, glArrayElement also updates the current attributes
        // on the recording side. Ask only for enabled arrays that gather()
        // reads. askStore deduplicates interleaved buffers and skips local data.
        if (name === 'glArrayElement')
        {
            if ((first | 0) < 0)
            {
                return STORES;
            }
            if (vertexArray.values[0])
            {
                askStore(pointers.vertex.buffer);
            }
            for (let k = 0; k < SOURCE_ARRAYS.length; k++)
            {
                const key = SOURCE_ARRAYS[k];
                if (record(ARRAYS[key].enable).values[0])
                {
                    askStore(pointers[key].buffer);
                }
            }
            for (let unit = 0; unit < TEXTURE_COORDS; unit++)
            {
                const pointer = texCoordPointers[unit];
                if (pointer.enabled)
                {
                    askStore(pointer.buffer);
                }
            }
            return STORES;
        }
        if (OF_ONE_BUFFER.test(name))
        {
            const target = BINDING_QUERIES.get(first >>> 0);
            const buffer = name.includes('Named') ? first >>> 0
                : target === undefined ? 0 : record(target).values[0];
            const object = kernel.shareGroup().buffers.objects.get(buffer);
            const discards = name.endsWith('Range') && (access & (GL.MAP_INVALIDATE_RANGE_BIT
                | GL.MAP_INVALIDATE_BUFFER_BIT)) !== 0;
            if (!name.startsWith('glMap') || !(discards || (object?.blank && !object.captured
                && !object.device)))
            {
                askStore(buffer);
            }
            return STORES;
        }
        if (OF_PIXELS.test(name))
        {
            askStore(record(name.startsWith('glGet') ? GL.PIXEL_PACK_BUFFER_BINDING
                : GL.PIXEL_UNPACK_BUFFER_BINDING).values[0]);
            return STORES;
        }
        // Which of the program's vertices the indices reach, whose bytes are lent. What a list
        // or a primitive takes out of stores is taken where it is drawn.
        const words = drawSources();
        if ((words[3] & words[4]) !== 0)
        {
            askStore(words[1]);
        }
        if (name.includes('Indirect'))
        {
            askStore(record(GL.DRAW_INDIRECT_BUFFER_BINDING).values[0]);
            askStore(name.endsWith('Count') ? record(GL.PARAMETER_BUFFER_BINDING).values[0] : 0);
        }
        return STORES;
    }

    /** Lists a buffer object in `STORES` where its bytes are not here. @param {number} name */
    function askStore(name){
        const object = name === 0 ? undefined : kernel.shareGroup().buffers.objects.get(name);
        // What the device may have written is asked for each time.
        if (object && (object.away || (kernel.storesElsewhere
            && (object.captured || object.device))) && !STORES.includes(object.name))
        {
            STORES.push(object.name);
        }
    }

    /**
     * What a draw's routine checks in the context's block (`GL_BLOCK`): the array
     * and element buffer bindings, the client-active unit, and by `GL_ARRAY_BIT` the
     * arrays enabled and those whose pointer is the program's memory; the program in use,
     * the framebuffers bound, and whether a primitive is open. The words are
     * the context's own, rewritten on each call; the exports read them as the
     * context's `drawSources`, a property, which a recorded context does not send.
     *
     * @returns {Uint32Array}
     */
    function drawSources(){
        readSources();
        sources[0] = arrayBuffer.values[0];
        sources[1] = elementBuffer.values[0];
        sources[2] = clientActive;
        sources[5] = currentProgram.values[0];
        sources[6] = drawFramebuffer.values[0];
        sources[7] = readFramebuffer.values[0];
        sources[8] = kernel.inPrimitive() ? 1 : 0;
        return sources;
    }
    Object.defineProperty(context, 'drawSources', { get: drawSources });
    Object.defineProperty(context, 'pointerWords', { get: ()=>pointerWords() });
    const currentProgram = record(GL.CURRENT_PROGRAM);
    const drawFramebuffer = record(GL.FRAMEBUFFER_BINDING);
    const readFramebuffer = record(GL.READ_FRAMEBUFFER_BINDING);
    /** The arrays' version its words of them were read at. */
    let sourcesAt = -1;

    /** Its words of the arrays, enabled and client, read again only once one changed. */
    function readSources(){
        if (sourcesAt === shapes.version)
        {
            return;
        }
        sourcesAt = shapes.version;
        let enabled = enabledBit(GENERIC_OF.vertex, record(GL.VERTEX_ARRAY).values[0]);
        let client = clientBit(GENERIC_OF.vertex, pointers.vertex);
        for (let k = 0; k < SOURCE_ARRAYS.length; k++)
        {
            const name = SOURCE_ARRAYS[k];
            enabled |= enabledBit(GENERIC_OF[name], record(ARRAYS[name].enable).values[0]);
            client |= clientBit(GENERIC_OF[name], pointers[name]);
        }
        for (let unit = 0; unit < TEXTURE_COORDS; unit++)
        {
            enabled |= enabledBit(GL_ARRAY_BIT.TEXTURE + unit, texCoordPointers[unit].enabled);
            client |= clientBit(GL_ARRAY_BIT.TEXTURE + unit, texCoordPointers[unit]);
        }
        const generic = kernel.side.programs?.attribArrays ?? NO_GENERIC;
        for (let index = 0; index < generic.length; index++)
        {
            if (!aliasRecord(index))
            {
                enabled |= enabledBit(index, generic[index].enabled);
                client |= clientBit(index, generic[index]);
            }
        }
        enabled |= enabledBit(GL_ARRAY_BIT.EDGE_FLAG, record(GL.EDGE_FLAG_ARRAY).values[0]);
        client |= clientBit(GL_ARRAY_BIT.EDGE_FLAG, pointers.edgeFlag);
        enabled |= enabledBit(GL_ARRAY_BIT.INDEX, record(GL.INDEX_ARRAY).values[0]);
        client |= clientBit(GL_ARRAY_BIT.INDEX, pointers.index);
        // An element for so many instances is read apart from the vertices a draw names.
        for (let bit = 0; bit < GL_ARRAY_BIT.GENERICS; bit++)
        {
            if ((aliasRecord(bit) ?? generic[bit])?.divisor)
            {
                enabled |= 1 << GL_ARRAY_BIT.HOST;
                client |= 1 << GL_ARRAY_BIT.HOST;
            }
        }
        sources[3] = enabled;
        sources[4] = client;
    }

    /** What `pointerWords` answers, and the version of the arrays it was made of. */
    const pointed = new Int32Array(GL_POINTERS.COUNT * GL_POINTERS.WORDS);
    let pointedAt = -1;
    /**
     * Each enabled array of the program's memory as the call that would set it so leaves the
     * block's words of it (`GL_POINTERS`); zeroes for the rest, and for one no such call sets.
     */
    const pointerWords = ()=>{
        readSources();
        if (pointedAt === shapes.version)
        {
            return pointed;
        }
        pointedAt = shapes.version;
        pointed.fill(0);
        const read = sources[3] & sources[4];
        for (let bit = 0; bit < GL_ARRAY_BIT.GENERICS; bit++)
        {
            const alias = (read >>> bit & 1) === 0 ? null : aliasRecord(bit);
            const array = alias ?? kernel.side.programs?.attribArrays[bit];
            if ((read >>> bit & 1) === 0 || !array || array.pointer >= 2 ** 32 || array.integer
                || array.literalStride !== undefined)
            {
                continue;
            }
            const at = bit * GL_POINTERS.WORDS;
            // Word by word: a list for them would be made at each change.
            if (!alias)
            {
                pointed[at] = GL_POINTERS.KIND.GENERIC;
                pointed[at + 1] = bit;
                pointed[at + 2] = array.size;
                pointed[at + 3] = array.type;
                pointed[at + 4] = array.normalised ?? 0;
                pointed[at + 5] = array.stride;
                pointed[at + 6] = array.pointer;
                continue;
            }
            const kind = bit >= GL_ARRAY_BIT.TEXTURE ? GL_POINTERS.KIND.TEXTURE : KIND_OF.get(bit);
            const spec = kind && ARRAYS[POINTER_NAMES[kind]];
            if (spec && spec.types.includes(array.type) && (array.normalised ?? 0)
                === (spec.normalised ? 1 : 0) && (!spec.sizes || spec.sizes.includes(array.size)))
            {
                let word = at + GL_POINTERS.ARGUMENTS;
                pointed[at] = kind;
                if (spec.sizes)
                {
                    pointed[word++] = array.size;
                }
                pointed[word++] = array.type;
                pointed[word++] = array.stride;
                pointed[word] = array.pointer;
            }
        }
        return pointed;
    };

    /** The conventional array of a pointer call's kind. */
    const POINTER_NAMES = /** @type {Record<number, string>} */ ({
        [GL_POINTERS.KIND.VERTEX]: 'vertex', [GL_POINTERS.KIND.NORMAL]: 'normal',
        [GL_POINTERS.KIND.COLOR]: 'color', [GL_POINTERS.KIND.TEXTURE]: 'texCoord' });
    /** And a conventional array's kind by its bit, but a unit's coordinates. */
    const KIND_OF = new Map([[GENERIC_OF.vertex, GL_POINTERS.KIND.VERTEX],
        [GENERIC_OF.normal, GL_POINTERS.KIND.NORMAL], [GENERIC_OF.color, GL_POINTERS.KIND.COLOR]]);
    /** @param {number} bit  of `GL_ARRAY_BIT` @param {number} on */
    const enableArray = (bit, on)=>{
        if (bit >= GL_ARRAY_BIT.GENERICS)
        {
            setValue(bit === GL_ARRAY_BIT.INDEX ? GL.INDEX_ARRAY : GL.EDGE_FLAG_ARRAY, on);
        }
        else if (aliasRecord(bit))
        {
            aliasSetEnable(bit, on);
        }
        else
        {
            kernel.side.programs.attribArrays[bit].enabled = on;
        }
    };
    kernel.side.arraysLocked = ()=>locked !== null;
    /**
     * The buffer bindings, the client unit and the arrays as a block has them (`takeBound`).
     *
     * @param {Int32Array} words @param {number} first  that of `GL_BLOCK.ARRAY_BUFFER`
     * @param {Int32Array} taken
     */
    kernel.side.takeArrays = (words, first, taken)=>{
        const enabledNow = drawSources()[3];
        const differ = enabledNow ^ words[first + 3];
        setValue(GL.ARRAY_BUFFER_BINDING, words[first] >>> 0);
        setValue(GL.ELEMENT_ARRAY_BUFFER_BINDING, words[first + 1] >>> 0);
        if (clientActive !== words[first + 2])
        {
            clientActive = words[first + 2];
            setValue(GL.CLIENT_ACTIVE_TEXTURE, GL.TEXTURE0 + clientActive);
            coordinatesEnabled();
        }
        const from = first + (GL_POINTERS.AT - GL_BLOCK.ARRAY_BUFFER) / 4;
        for (let bit = 0; bit < GL_POINTERS.COUNT; bit++)
        {
            if (((differ >>> bit) & 1) !== 0)
            {
                enableArray(bit, (words[first + 3] >>> bit) & 1);
            }
            const at = from + bit * GL_POINTERS.WORDS;
            let same = true;
            for (let k = 0; k < GL_POINTERS.WORDS; k++)
            {
                const word = words[at + k];
                same &&= taken[bit * GL_POINTERS.WORDS + k] === word;
                taken[bit * GL_POINTERS.WORDS + k] = word;
            }
            if (!same && words[at] !== 0)
            {
                takePointer(bit, words, at);
            }
        }
    };
    /** @param {number} bit @param {Int32Array} words @param {number} at  its words */
    const takePointer = (bit, words, at)=>{
        const kind = words[at];
        const args = at + GL_POINTERS.ARGUMENTS;
        const buffer = words[at + GL_POINTERS.BUFFER] >>> 0;
        if (kind === GL_POINTERS.KIND.GENERIC)
        {
            kernel.side.programs.putAttribPointer(bit, words[args + 1], words[args + 2] >>> 0,
                (words[args + 3] & 0xff) !== 0 ? 1 : 0, words[args + 4], words[args + 5] >>> 0,
                buffer);
            return;
        }
        // glNormalPointer alone takes no size.
        const sized = kind === GL_POINTERS.KIND.NORMAL ? 0 : 1;
        keepPointer(POINTER_NAMES[kind], bit - GL_ARRAY_BIT.TEXTURE, sized ? words[args] : 3,
            words[args + sized] >>> 0, words[args + sized + 1], words[args + sized + 2] >>> 0,
            buffer);
    };

    Object.assign(context, {
        storesAsked,

        /**
         * A buffer object's bytes, for the side that keeps none: answered by the one that draws.
         *
         * @param {number} name @returns {Uint8Array | Promise<Uint8Array> | null}
         */
        bufferStore(name){
            const buffer = kernel.shareGroup().buffers.objects.get(name);
            const device = buffer?.captured ? kernel.side.readDeviceBuffer?.(buffer) : null;
            const own = ()=>buffer?.data.subarray(0, buffer.size) ?? null;
            return device ? device.then((/** @type {Uint8Array | null} */ bytes)=>bytes ?? own())
                : own();
        },

        /**
         * Which writes a buffer object has had: `takeStore`'s, asked as its bytes are.
         *
         * @param {number} name
         */
        storeVersion: name=>kernel.shareGroup().buffers.objects.get(name)?.version ?? 0,

        /**
         * The answer to `bufferStore`, kept from here on: the program asks of this buffer.
         * Written meanwhile through another context, it is asked for again.
         *
         * @param {number} name @param {Uint8Array | null} bytes @param {number} version
         */
        takeStore(name, bytes, version){
            const buffer = kernel.shareGroup().buffers.objects.get(name);
            if (!buffer || !bytes || buffer.version !== version || bytes.length !== buffer.size)
            {
                return;
            }
            buffer.asked = true;
            buffer.captured = false;
            if (storeFor(buffer, buffer.size, 'a question of a buffer', bytes))
            {
                putData(buffer.data, 0, bytes, buffer.size);
            }
            else
            {
                buffer.away = true;
            }
        },
    });

    Object.assign(context, {
        /**
         * glPrimitiveRestartIndex (3.1): the index that restarts while
         * GL_PRIMITIVE_RESTART is on.
         *
         * @param {number} index
         */
        glPrimitiveRestartIndex(index){
            if (enter('glPrimitiveRestartIndex', index))
            {
                setValue(GL.PRIMITIVE_RESTART_INDEX, index >>> 0);
            }
        },

        /**
         * @param {number} size
         * @param {number} type
         * @param {number} stride
         * @param {number} address
         */
        glVertexPointer(size, type, stride, address){
            setArrayPointer('vertex', size, type, stride, address);
        },

        /** @param {number} type @param {number} stride @param {number} address */
        glNormalPointer(type, stride, address){
            setArrayPointer('normal', 3, type, stride, address, false);
        },

        /**
         * @param {number} size
         * @param {number} type
         * @param {number} stride
         * @param {number} address
         */
        glColorPointer(size, type, stride, address){
            setArrayPointer('color', size, type, stride, address);
        },

        /** @param {number} type @param {number} stride @param {number} address */
        glIndexPointer(type, stride, address){
            setArrayPointer('index', 1, type, stride, address, false);
        },

        /**
         * @param {number} size
         * @param {number} type
         * @param {number} stride
         * @param {number} address
         */
        glTexCoordPointer(size, type, stride, address){
            setArrayPointer('texCoord', size, type, stride, address);
        },

        /** @param {number} stride @param {number} address */
        glEdgeFlagPointer(stride, address){
            setArrayPointer('edgeFlag', 1, GL.UNSIGNED_BYTE, stride, address, false);
        },

        /**
         * @param {number} size
         * @param {number} type
         * @param {number} stride
         * @param {number} address
         */
        glSecondaryColorPointerEXT(size, type, stride, address){
            setArrayPointer('secondary', size, type, stride, address);
        },

        /** @param {number} type @param {number} stride @param {number} address */
        glFogCoordPointerEXT(type, stride, address){
            setArrayPointer('fogCoord', 1, type, stride, address, false);
        },

        /** @param {number} cap */
        glEnableClientState(cap){
            setClientState('glEnableClientState', cap, 1);
        },

        /** @param {number} cap */
        glDisableClientState(cap){
            setClientState('glDisableClientState', cap, 0);
        },

        /** @param {number} unit */
        glClientActiveTextureARB(unit){
            if (!enter('glClientActiveTextureARB', unit))
            {
                return;
            }
            if (unit < GL.TEXTURE0 || unit >= GL.TEXTURE0 + TEXTURE_COORDS)
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            clientActive = unit - GL.TEXTURE0;
            setValue(GL.CLIENT_ACTIVE_TEXTURE, unit);
            coordinatesEnabled();
        },

        /**
         * @param {number} query
         * @returns {number[] | null} the pointer, as an address
         */
        glGetPointerv(query){
            if (!enter('glGetPointerv', query))
            {
                return null;
            }
            const name = /** @type {any} */ (POINTER_QUERIES)[query];
            // Another installer's pointers (the debug callback, 4.3).
            const other = kernel.side.pointerQueries?.get(query);
            if (other)
            {
                return [other()];
            }
            if (!name)
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            return [pointerOf(name).pointer];
        },

        /**
         * @param {number} format
         * @param {number} stride
         * @param {number} address
         */
        glInterleavedArrays(format, stride, address){
            if (!enter('glInterleavedArrays', format, stride, address))
            {
                return;
            }
            const layout = INTERLEAVED_LAYOUTS.get(format);
            if (!layout)
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            if (stride < 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            const step = stride === 0 ? layout.stride : stride;
            for (const cap of [GL.EDGE_FLAG_ARRAY, GL.INDEX_ARRAY, GL.SECONDARY_COLOR_ARRAY,
                GL.FOG_COORDINATE_ARRAY])
            {
                setValue(cap, 0);
            }
            const set = (/** @type {number} */ cap, /** @type {boolean} */ on)=>{
                if (cap === GL.TEXTURE_COORD_ARRAY)
                {
                    texCoordPointers[clientActive].enabled = on ? 1 : 0;
                }
                setValue(cap, on ? 1 : 0);
            };
            set(GL.TEXTURE_COORD_ARRAY, layout.texCoord !== null);
            if (layout.texCoord)
            {
                setArrayPointer('texCoord', layout.texCoord.size, GL.FLOAT, step,
                    address + layout.texCoord.offset);
            }
            set(GL.COLOR_ARRAY, layout.color !== null);
            if (layout.color)
            {
                setArrayPointer('color', layout.color.size, layout.color.type, step,
                    address + layout.color.offset);
            }
            set(GL.NORMAL_ARRAY, layout.normal !== null);
            if (layout.normal)
            {
                setArrayPointer('normal', 3, GL.FLOAT, step, address + layout.normal.offset, false);
            }
            set(GL.VERTEX_ARRAY, true);
            setArrayPointer('vertex', layout.vertex.size, GL.FLOAT, step,
                address + layout.vertex.offset);
        },

        /** @param {number} index */
        glArrayElement(index){
            if (index < 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            if (!readerFor(pointers.vertex))
            {
                return;
            }
            const vertex = gather(index);
            if (!vertex)
            {
                return;
            }
            // As the specification defines it: the sequence of current-value
            // calls the arrays imply, then the vertex. Each one records into a
            // list on its own and leaves the current values changed.
            if (record(GL.COLOR_ARRAY).values[0] !== 0)
            {
                context.glColor4f(...vertex.color);
            }
            if (record(GL.NORMAL_ARRAY).values[0] !== 0)
            {
                context.glNormal3f(...vertex.normal);
            }
            if (record(GL.SECONDARY_COLOR_ARRAY).values[0] !== 0)
            {
                context.glSecondaryColor3fEXT(...vertex.secondary.slice(0, 3));
            }
            if (record(GL.FOG_COORDINATE_ARRAY).values[0] !== 0)
            {
                context.glFogCoordfEXT(vertex.fogCoord);
            }
            texCoordPointers.forEach(({ enabled }, unit)=>{
                if (enabled)
                {
                    context.glMultiTexCoord4fARB(GL.TEXTURE0 + unit, ...vertex.texCoords[unit]);
                }
            });
            if (record(GL.VERTEX_ARRAY).values[0] !== 0)
            {
                context.glVertex4f(...vertex.position);
            }
        },

        /** @param {number} mode @param {number} first @param {number} count */
        glDrawArrays(mode, first, count){
            drawArraysWith('glDrawArrays', mode, first, count, ONE_INSTANCE);
        },

        /**
         * glDrawArrays from the program's memory as it was when the command ring took it.
         *
         * @param {number} mode @param {number} first @param {number} count
         * @param {number} at  the address of the run the record carries
         * @param {ByteWindow} bytes  the run, in the records
         */
        drawCarried(mode, first, count, at, bytes){
            carried.table[0] = at;
            carried.table[1] = bytes.length;
            carried.table[2] = bytes.from;
            carried.runs = 1;
            carried.source = bytes.source;
            try
            {
                context.glDrawArrays(mode, first, count);
            }
            finally
            {
                carried.source = PART.within = null;
            }
        },

        /**
         * glDrawElements of indices and vertices of the program's memory, both as they were
         * when the command ring took it (`seam/gl-inguest.js`).
         *
         * @param {number} mode @param {number} count @param {number} type
         * @param {ByteWindow} indices  in the records
         * @param {ByteWindow} bytes  how many runs of memory, each's address and length, and
         *     the runs one after another, each whole dwords
         */
        drawElementsCopied(mode, count, type, indices, bytes){
            const { source, from } = bytes;
            putBytes(RUN_BYTES, 0, source, from, 4);
            const runs = Math.min(RUN_WORDS[0], CARRIED_RUNS);
            putBytes(RUN_BYTES, 0, source, from + 4, runs * 8);
            let place = from + 4 + runs * 8;
            for (let k = 0; k < runs; k++)
            {
                const length = RUN_WORDS[k * 2 + 1];
                carried.table[k * 3] = RUN_WORDS[k * 2];
                carried.table[k * 3 + 1] = length;
                carried.table[k * 3 + 2] = place;
                place += length + 3 & ~3;
            }
            carried.runs = runs;
            carried.source = source;
            try
            {
                context.glDrawElements(mode, count, type, /** @type {any} */ (indices));
            }
            finally
            {
                carried.source = PART.within = null;
            }
        },

        /**
         * @param {number} mode
         * @param {number} count
         * @param {number} type
         * @param {number | ByteSource} indices  an address, an offset into the
         *        bound element buffer, or the bytes themselves
         */
        glDrawElements(mode, count, type, indices){
            drawElementsWith('glDrawElements', mode, count, type, indices, 0, ONE_INSTANCE);
        },

        /**
         * Whether a draw the command ring carried is a twin's alone. Its routine took it as
         * reading no array of the program's memory, and its indices lie in the record or a
         * bound buffer, so on a side that draws nothing it leaves only an error. One that
         * may, or that finds a buffer the program writes through its map, is made here too.
         *
         * @param {number} mode @param {number} count
         * @param {number} [type]  its indices', where it has them
         */
        passedOn(mode, count, type = GL.UNSIGNED_SHORT){
            return kernel.twinDraws() && count >= 0 && PRIMITIVE_MODES.has(mode)
                && INDEX_TYPES.has(type) && persistentMaps().size === 0 && takesMode(mode)
                && kernel.side.drawComplete();
        },

        /**
         * A draw the command ring carried: its routine took it as reading no array
         * of the program's memory, by what the routines kept of the state. One that
         * reads one here is said: it reads the memory now, not when it was made.
         *
         * @param {string} name
         */
        ringArrays(name){
            readSources();
            if ((sources[3] & sources[4]) !== 0)
            {
                kernel.diverge(lateArrays.get(name) ?? lateArraysOf(name));
            }
        },

        /**
         * Whether an elements draw the command ring carried takes its indices from the
         * routine's copy (made when no element buffer was bound), else from the offset into
         * the bound one; a routine that kept another binding is said, and the draw follows
         * the context's binding. Only the answer, not the bytes: a remote context sends each
         * call made, and the copy goes once, with the draw.
         * @param {string} name @param {number} count @param {number} type
         * @param {number} copied  the bytes the record copied, 0 for none
         * @returns {boolean}
         */
        ringIndices(name, count, type, copied){
            context.ringArrays(name);
            const bound = elementBuffer.values[0] !== 0;
            const bytes = INDEX_TYPES.has(type) && count > 0 ? count * componentBytes(type) : 0;
            if (bound ? copied <= 0 : copied > 0 && copied >= bytes)
            {
                return !bound;
            }
            kernel.diverge(`${name} the command ring carried found ${bound ? '' : 'no '}element`
                + ' buffer bound when it was played: the routines kept another binding');
            return false;
        },

        /**
         * The draws of a ring's run whose copied indices are still the bytes at the
         * program's address, by this side's write watch since `since` (`markRing`): made
         * on this side alone (a pure getter), before the run is.
         *
         * @param {import('../internal/guest-span.js').ByteSource} records
         * @param {number} since  a count of looks (`keptLooks`) taken before the routines
         *     made the copies
         */
        ringMarks(records, since){
            return markRing(records, since, kernel.keep);
        },

        /**
         * Takes the indices of a ring's draw into the kept ranges, on both sides at the record's
         * turn: a draw may be left before it reaches its renderer, or be the twin's alone.
         *
         * @param {number} count @param {number} type @param {number} address
         * @param {ByteSource | undefined} copy  the run, where the draw hands its copy, and
         *     where in it @param {number} from
         * @returns {import('./kept-ranges.js').KeptRange | null}
         */
        keepRing(count, type, address, copy, from){
            if (!kernel.keep || !kernel.gpuBacked())
            {
                return null;
            }
            RING_KEPT.at = address;
            RING_KEPT.copy = copy;
            RING_KEPT.from = from;
            const range = kernel.keep(indexKind(type), address, count * componentBytes(type),
                RING_KEPT);
            RING_KEPT.copy = undefined;
            kernel.takeKept?.(range, type, count);
            return range;
        },

        /**
         * Whether a ring's elements draw marked by `markRing` names its indices by the
         * program's address at its turn in the run: it reads no client array, no element
         * buffer is bound, and its indices go to the device as they lie under this state.
         *
         * @param {number} mode @param {number} type @param {number} address
         */
        ringByAddress(mode, type, address){
            // What its routine took it for: no client array, no element buffer. A list with
            // restarts is drawn in parts.
            return record(GL.PRIMITIVE_RESTART).values[0] === 0
                && record(GL.PRIMITIVE_RESTART_FIXED_INDEX).values[0] === 0
                && indicesAsTheyLie(mode, type, address,
                    record(GL.SHADE_MODEL).values[0] === GL.FLAT,
                    record(GL.PROVOKING_VERTEX).values[0] === GL.LAST_VERTEX_CONVENTION,
                    kernel.side.glslExecutable?.()?.linked);
        },

        /**
         * @param {number} mode
         * @param {number} start
         * @param {number} end
         * @param {number} count
         * @param {number} type
         * @param {number | ByteSource} indices
         */
        glDrawRangeElementsEXT(mode, start, end, count, type, indices){
            if (end < start)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            context.glDrawElements(mode, count, type, indices);
        },

        // --- instances and base vertices (OpenGL 3.1, 3.2, 4.2) ---

        /**
         * The draws from here on are the `index`-th of a multi-draw, 0 for one of its own
         * (glMultiDrawArrays and glMultiDrawElements, `exports-later.js`): a call of its own, as
         * the recording of a context for another thread carries no function.
         *
         * @param {number} index
         */
        drawNumber(index){
            drawID = index;
        },

        /**
         * glDrawTransformFeedback, its stream form (4.0) and their instanced
         * forms (4.2).
         *
         * @param {number} mode @param {number} object @param {number} stream
         * @param {number} instances
         */
        drawTransformFeedback(mode, object, stream, instances){
            if (!enter('drawTransformFeedback', mode, object, stream, instances))
            {
                return;
            }
            drawCaptured('glDrawTransformFeedback', mode, object, stream, instances);
        },

        /**
         * @param {number} mode @param {number} first @param {number} count
         * @param {number} instances
         */
        glDrawArraysInstanced(mode, first, count, instances){
            drawArraysWith('glDrawArraysInstanced', mode, first, count,
                { instances, baseInstance: 0 });
        },

        /**
         * @param {number} mode @param {number} first @param {number} count
         * @param {number} instances @param {number} baseInstance
         */
        glDrawArraysInstancedBaseInstance(mode, first, count, instances, baseInstance){
            drawArraysWith('glDrawArraysInstancedBaseInstance', mode, first, count,
                { instances, baseInstance: baseInstance >>> 0 });
        },

        /**
         * @param {number} mode @param {number} count @param {number} type
         * @param {number | ByteSource} indices @param {number} instances
         */
        glDrawElementsInstanced(mode, count, type, indices, instances){
            drawElementsWith('glDrawElementsInstanced', mode, count, type, indices, 0,
                { instances, baseInstance: 0 });
        },

        /**
         * @param {number} mode @param {number} count @param {number} type
         * @param {number | ByteSource} indices @param {number} baseVertex
         */
        glDrawElementsBaseVertex(mode, count, type, indices, baseVertex){
            drawElementsWith('glDrawElementsBaseVertex', mode, count, type, indices, baseVertex,
                ONE_INSTANCE);
        },

        /**
         * The range is the program's promise of what the indices reach; it
         * is checked and not otherwise used, as glDrawRangeElements' is.
         *
         * @param {number} mode @param {number} start @param {number} end
         * @param {number} count @param {number} type @param {number | ByteSource} indices
         * @param {number} baseVertex
         */
        glDrawRangeElementsBaseVertex(mode, start, end, count, type, indices, baseVertex){
            if (end < start)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            drawElementsWith('glDrawRangeElementsBaseVertex', mode, count, type, indices,
                baseVertex, ONE_INSTANCE);
        },

        /**
         * @param {number} mode @param {number} count @param {number} type
         * @param {number | ByteSource} indices @param {number} instances
         * @param {number} baseVertex
         */
        glDrawElementsInstancedBaseVertex(mode, count, type, indices, instances, baseVertex){
            drawElementsWith('glDrawElementsInstancedBaseVertex', mode, count, type, indices,
                baseVertex, { instances, baseInstance: 0 });
        },

        /**
         * @param {number} mode @param {number} count @param {number} type
         * @param {number | ByteSource} indices @param {number} instances
         * @param {number} baseInstance
         */
        glDrawElementsInstancedBaseInstance(mode, count, type, indices, instances, baseInstance){
            drawElementsWith('glDrawElementsInstancedBaseInstance', mode, count, type, indices, 0,
                { instances, baseInstance: baseInstance >>> 0 });
        },

        /**
         * @param {number} mode @param {number} count @param {number} type
         * @param {number | ByteSource} indices @param {number} instances
         * @param {number} baseVertex @param {number} baseInstance
         */
        glDrawElementsInstancedBaseVertexBaseInstance(mode, count, type, indices, instances,
            baseVertex, baseInstance)
        {
            drawElementsWith('glDrawElementsInstancedBaseVertexBaseInstance', mode, count, type,
                indices, baseVertex, { instances, baseInstance: baseInstance >>> 0 });
        },

        /**
         * One draw per list, each with its own count, indices and base vertex.
         *
         * @param {number} mode @param {number[]} counts @param {number} type
         * @param {(number | ByteSource)[]} indices @param {number} drawcount
         * @param {number[]} baseVertices
         */
        glMultiDrawElementsBaseVertex(mode, counts, type, indices, drawcount, baseVertices){
            if (drawcount < 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            counts.forEach((count, k)=>{
                numbered(k, ()=>drawElementsWith('glMultiDrawElementsBaseVertex', mode, count,
                    type, indices[k], baseVertices[k] ?? 0, ONE_INSTANCE));
            });
        },

        // --- indirect draws (4.0, 4.3, 4.6) ---

        /** @param {number} mode @param {number} indirect */
        glDrawArraysIndirect(mode, indirect){
            if (enter('glDrawArraysIndirect', mode, indirect))
            {
                drawArraysIndirectly('glDrawArraysIndirect', mode,
                    indirectCommands(indirect, 1, 0, ARRAYS_COMMAND_WORDS));
            }
        },

        /** @param {number} mode @param {number} type @param {number} indirect */
        glDrawElementsIndirect(mode, type, indirect){
            if (enter('glDrawElementsIndirect', mode, type, indirect))
            {
                drawElementsIndirectly('glDrawElementsIndirect', mode, type,
                    ()=>indirectCommands(indirect, 1, 0, ELEMENTS_COMMAND_WORDS));
            }
        },

        /**
         * @param {number} mode @param {number} indirect @param {number} drawcount
         * @param {number} stride
         */
        glMultiDrawArraysIndirect(mode, indirect, drawcount, stride){
            if (enter('glMultiDrawArraysIndirect', mode, indirect, drawcount, stride))
            {
                drawArraysIndirectly('glMultiDrawArraysIndirect', mode,
                    indirectCommands(indirect, drawcount, stride, ARRAYS_COMMAND_WORDS));
            }
        },

        /**
         * @param {number} mode @param {number} type @param {number} indirect
         * @param {number} drawcount @param {number} stride
         */
        glMultiDrawElementsIndirect(mode, type, indirect, drawcount, stride){
            if (enter('glMultiDrawElementsIndirect', mode, type, indirect, drawcount, stride))
            {
                drawElementsIndirectly('glMultiDrawElementsIndirect', mode, type,
                    ()=>indirectCommands(indirect, drawcount, stride, ELEMENTS_COMMAND_WORDS));
            }
        },

        /**
         * @param {number} mode @param {number} indirect @param {number} drawcount  the
         *     count's offset in the parameter buffer
         * @param {number} most @param {number} stride
         */
        glMultiDrawArraysIndirectCount(mode, indirect, drawcount, most, stride){
            if (!enter('glMultiDrawArraysIndirectCount', mode, indirect, drawcount, most,
                stride))
            {
                return;
            }
            const count = drawCountAt(drawcount, most);
            if (count !== null)
            {
                drawArraysIndirectly('glMultiDrawArraysIndirectCount', mode,
                    indirectCommands(indirect, count, stride, ARRAYS_COMMAND_WORDS));
            }
        },

        /**
         * @param {number} mode @param {number} type @param {number} indirect
         * @param {number} drawcount  the count's offset in the parameter buffer
         * @param {number} most @param {number} stride
         */
        glMultiDrawElementsIndirectCount(mode, type, indirect, drawcount, most, stride){
            if (!enter('glMultiDrawElementsIndirectCount', mode, type, indirect, drawcount,
                most, stride))
            {
                return;
            }
            drawElementsIndirectly('glMultiDrawElementsIndirectCount', mode, type, ()=>{
                const count = drawCountAt(drawcount, most);
                return count === null ? null
                    : indirectCommands(indirect, count, stride, ELEMENTS_COMMAND_WORDS);
            });
        },

        // --- GL_EXT_compiled_vertex_array ---

        /** @param {number} first @param {number} count */
        glLockArraysEXT(first, count){
            if (!enter('glLockArraysEXT', first, count))
            {
                return;
            }
            if (first < 0 || count <= 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            if (locked)
            {
                setError(GL.INVALID_OPERATION);
                return;
            }
            // The program's promise that the arrays in the range do not
            // change until the unlock: each lock is a new epoch, and a
            // renderer copies the range once an epoch rather than at every
            // pass of a multi-pass surface drawn from it.
            LOCK.first = first;
            LOCK.count = count;
            LOCK.epoch = ++lockEpoch;
            locked = LOCK;
            setValue(GL.ARRAY_ELEMENT_LOCK_FIRST, first);
            setValue(GL.ARRAY_ELEMENT_LOCK_COUNT, count);
        },

        glUnlockArraysEXT(){
            if (!enter('glUnlockArraysEXT'))
            {
                return;
            }
            if (!locked)
            {
                setError(GL.INVALID_OPERATION);
                return;
            }
            locked = null;
            setValue(GL.ARRAY_ELEMENT_LOCK_FIRST, 0);
            setValue(GL.ARRAY_ELEMENT_LOCK_COUNT, 0);
        },

        // --- GL_ARB_vertex_buffer_object ---

        /** @param {number} count @returns {number[]}  `reserve`'s */
        glGenBuffersARB(count){
            if (!enter('glGenBuffersARB', count))
            {
                return NO_NAMES;
            }
            if (count < 0)
            {
                setError(GL.INVALID_VALUE);
                return NO_NAMES;
            }
            return kernel.shareGroup().buffers.reserve(count);
        },

        /** @param {number} target @param {number} name */
        glBindBufferARB(target, name){
            if (!enter('glBindBufferARB', target, name))
            {
                return;
            }
            const query = BINDING_QUERIES.get(target) ?? null;
            if (query === null)
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            const group = kernel.shareGroup();
            if (name !== 0 && !group.buffers.objects.has(name))
            {
                if (kernel.core && !group.buffers.reserved.has(name))
                {
                    // A core profile makes no object of a name glGenBuffers
                    // did not give (3.1 appendix E.2.2).
                    setError(GL.INVALID_OPERATION);
                    return;
                }
                group.buffers.make(name);
                group.used = true;
            }
            if (target === GL.QUERY_BUFFER && name !== 0)
            {
                // Made to be read by the program: its answers are written on both sides.
                group.buffers.objects.get(name).asked = true;
            }
            setValue(query, name);
        },

        /** @param {number[]} names */
        glDeleteBuffersARB(names){
            if (!enter('glDeleteBuffersARB', names))
            {
                return;
            }
            const group = kernel.shareGroup();
            for (let k = 0; k < names.length; k++)
            {
                const name = names[k];
                const object = name === 0 ? undefined : group.buffers.objects.get(name);
                if (!object)
                {
                    continue;
                }
                giveBackBuffer(object);
                group.buffers.remove(name);
                kernel.side.detachIndexedBuffer?.(name);
                for (let at = 0; at < bindings.length; at++)
                {
                    if (bindings[at].values[0] === name)
                    {
                        setValue(BOUND_QUERIES[at], 0);
                    }
                }
                for (let at = 0; at < everyArray.length; at++)
                {
                    if (everyArray[at].buffer === name)
                    {
                        everyArray[at].buffer = 0;
                    }
                }
                // Another context may be in a call with it.
                group.contexts <= 1 && group.buffers.letGo(object);
            }
        },

        /** @param {number} name @returns {number} */
        glIsBufferARB(name){
            if (!enter('glIsBufferARB', name))
            {
                return GL.FALSE;
            }
            return kernel.shareGroup().buffers.objects.has(name) ? GL.TRUE : GL.FALSE;
        },

        /**
         * @param {number} target
         * @param {number} size
         * @param {number | ByteSource | ByteWindow | null} data  an address, or the bytes or a
         *     part of them
         * @param {number} usage
         */
        glBufferDataARB(target, size, data, usage){
            if (!enter('glBufferDataARB', target, size, data, usage))
            {
                return;
            }
            if (!USAGES.has(usage))
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            if (size < 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            const buffer = boundBuffer(target);
            if (!buffer)
            {
                return;
            }
            if (buffer.mapped !== 0 || buffer.immutable)
            {
                setError(GL.INVALID_OPERATION);
                return;
            }
            if (!storeFor(buffer, size, 'glBufferDataARB', data))
            {
                return;
            }
            buffer.storageFlags = MUTABLE_STORAGE;
            buffer.size = size;
            buffer.captured = false;
            buffer.blank = data === null || data === 0;
            buffer.usage = usage;
            if (size > 0)
            {
                widenWritten(buffer, 0, size, true);
            }
            else
            {
                buffer.written = null;
            }
            buffer.version++;
            if (data !== null && typeof data !== 'number')
            {
                putData(buffer.data, 0, data, size);
            }
            else if (data)
            {
                const memory = kernel.memory();
                if (memory)
                {
                    takeIn(buffer, data, size, 0);
                }
            }
        },

        /**
         * glBufferStorage (4.4): a store of `size` bytes that is never
         * redefined, holding `flags`: what it may be mapped for, whether
         * glBufferSubData may write it.
         *
         * @param {number} target @param {number} size
         * @param {number | ByteSource | null} data @param {number} flags
         */
        glBufferStorage(target, size, data, flags){
            if (!enter('glBufferStorage', target, size, data, flags))
            {
                return;
            }
            if (size <= 0 || (flags & ~STORAGE_BITS) !== 0
                || ((flags & GL.MAP_PERSISTENT_BIT) !== 0
                    && (flags & (GL.MAP_READ_BIT | GL.MAP_WRITE_BIT)) === 0)
                || ((flags & GL.MAP_COHERENT_BIT) !== 0
                    && (flags & GL.MAP_PERSISTENT_BIT) === 0))
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            const buffer = boundBuffer(target);
            if (!buffer)
            {
                return;
            }
            if (buffer.immutable || buffer.mapped !== 0)
            {
                setError(GL.INVALID_OPERATION);
                return;
            }
            // Looked at by each draw, against what this side holds (`refreshMapped`).
            buffer.asked ||= (flags & GL.MAP_PERSISTENT_BIT) !== 0;
            if (!storeFor(buffer, size, 'glBufferStorage', data))
            {
                return;
            }
            buffer.immutable = true;
            buffer.storageFlags = flags;
            buffer.size = size;
            buffer.captured = false;
            buffer.blank = data === null || data === 0;
            buffer.usage = GL.DYNAMIC_DRAW;
            widenWritten(buffer, 0, size, true);
            buffer.version++;
            const memory = kernel.memory();
            if (data !== null && typeof data !== 'number')
            {
                putData(buffer.data, 0, data, size);
            }
            else if (data && memory)
            {
                takeIn(buffer, data, size, 0);
            }
        },

        /**
         * @param {number} target
         * @param {number} offset
         * @param {number} size
         * @param {number | ByteSource | ByteWindow} data  an address, or the bytes or a part
         */
        glBufferSubDataARB(target, offset, size, data){
            if (!enter('glBufferSubDataARB', target, offset, size, data))
            {
                return;
            }
            const buffer = boundBuffer(target);
            if (!buffer)
            {
                return;
            }
            if (offset < 0 || size < 0 || offset + size > buffer.size)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            if (mappedApart(buffer)
                || (buffer.immutable && (buffer.storageFlags & GL.DYNAMIC_STORAGE_BIT) === 0))
            {
                setError(GL.INVALID_OPERATION);
                return;
            }
            refreshMapped();
            const guest = kernel.memory()?.guest;
            if (size > 0 && (typeof data !== 'number' || guest))
            {
                if (typeof data !== 'number')
                {
                    putData(buffer.data, offset, data, size);
                }
                else
                {
                    takeIn(buffer, data, size, offset);
                }
                noteWritten(buffer, offset, size);
                mirrorToMap(buffer, offset, size);
            }
        },

        /**
         * glClearBufferData and glClearBufferSubData (4.3): one element in
         * `internal`, made of a pixel as glTexImage reads one, repeated over
         * the range; zeros when the program gives none.
         *
         * @param {string} name @param {number} target @param {number} internal
         * @param {number | null} offset  null for the whole store
         * @param {number} size @param {number} format @param {number} type
         * @param {number | ByteSource} data  an address, zero for none, or the bytes
         */
        clearBufferData(name, target, internal, offset, size, format, type, data){
            if (!enter(name, target, internal, offset, size, format, type, data))
            {
                return;
            }
            const buffer = boundBuffer(target);
            if (!buffer)
            {
                return;
            }
            const sized = CLEAR_FORMATS.has(internal) ? SIZED_FORMATS.get(internal) : undefined;
            if (!sized)
            {
                setError(GL.INVALID_ENUM);
                return;
            }
            const components = { [GL.RED]: 1, [TEX.RG]: 2, [GL.RGB]: 3 }[sized.base] ?? 4;
            const element = components * sized.bits[0] / 8;
            const start = offset ?? 0;
            const length = offset === null ? buffer.size : size;
            if (start < 0 || length < 0 || start + length > buffer.size
                || start % element !== 0 || length % element !== 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            if (mappedApart(buffer))
            {
                setError(GL.INVALID_OPERATION);
                return;
            }
            const transfer = transferError(sized, format, type);
            if (transfer)
            {
                // ARB_clear_buffer_object answers a format or type it does
                // not know with INVALID_VALUE, where glTexImage's is INVALID_ENUM.
                setError(transfer === GL.INVALID_ENUM ? GL.INVALID_VALUE : transfer);
                return;
            }
            const pixel = clientBytes(1, 1, 1, format, type, PLAIN_UNPACK);
            const memory = kernel.memory();
            const given = typeof data !== 'number' ? data.subarray(0, pixel)
                : data === 0 ? null : memory ? sourceAt(memory.guest, data, pixel) : null;
            const value = given
                ? unpackToStorage(given, 1, 1, 1, format, type, PLAIN_UNPACK, sized)
                    ?.subarray(0, element) ?? null
                : new Uint8Array(element);
            if (!value)
            {
                lose(`${name} could not read the value it clears with, and cleared nothing`);
                return;
            }
            refreshMapped();
            for (let at = start; at < start + length && !buffer.away; at += element)
            {
                buffer.data.set(value, at);
            }
            buffer.blank = false;
            mirrorToMap(buffer, start, length);
            if (length > 0)
            {
                widenWritten(buffer, start, start + length);
                buffer.version++;
            }
        },

        /**
         * The bound forms, for the named ones to reach (4.5).
         *
         * @param {number} target @param {number} internal @param {number} format
         * @param {number} type @param {number | ByteSource} data
         */
        glClearBufferData(target, internal, format, type, data){
            context.clearBufferData('glClearBufferData', target, internal, null, 0, format, type,
                data);
        },

        /**
         * @param {number} target @param {number} internal @param {number} offset
         * @param {number} size @param {number} format @param {number} type
         * @param {number | ByteSource} data
         */
        glClearBufferSubData(target, internal, offset, size, format, type, data){
            context.clearBufferData('glClearBufferSubData', target, internal, offset, size,
                format, type, data);
        },

        /**
         * @param {number} target
         * @param {number} offset
         * @param {number} size
         * @param {{id:number, bytes:Uint8Array} | null} [reply] a worker read, never cached here
         * @returns {Uint8Array | null} the bytes, for the caller to write out
         */
        glGetBufferSubDataARB(target, offset, size, reply){
            if (!enter('glGetBufferSubDataARB', target, offset, size))
            {
                return null;
            }
            const buffer = boundBuffer(target);
            if (!buffer)
            {
                return null;
            }
            if (offset < 0 || size < 0 || offset + size > buffer.size)
            {
                setError(GL.INVALID_VALUE);
                return null;
            }
            if (mappedApart(buffer))
            {
                setError(GL.INVALID_OPERATION);
                return null;
            }
            refreshMapped();
            if (reply && reply.id === buffer.name && reply.bytes.length === size)
            {
                return reply.bytes;
            }
            // What a shader or transform feedback wrote is the device's: read
            // back, every command before this one done first (4.3 section 7.13).
            const device = buffer.captured ? kernel.side.readDeviceBuffer?.(buffer) : null;
            if (device)
            {
                return device.then((/** @type {Uint8Array | null} */ bytes)=>{
                    if (bytes)
                    {
                        buffer.data.set(bytes.subarray(0, buffer.size));
                        buffer.captured = false;
                    }
                    else
                    {
                        readsCaptured('glGetBufferSubDataARB', buffer);
                    }
                    return buffer.data.subarray(offset, offset + size);
                });
            }
            readsCaptured('glGetBufferSubDataARB', buffer);
            if (buffer.away)
            {
                lose('glGetBufferSubData read a buffer whose bytes are the worker\'s before they'
                    + ' were asked for: the program reads zeros');
                return new Uint8Array(size);
            }
            // The store's bytes themselves: the caller writes them into guest
            // memory as soon as it has them, and keeps nothing.
            return buffer.data.subarray(offset, offset + size);
        },

        /**
         * @param {number} target
         * @param {number} access
         * @returns {number} the guest address the store is mapped at, or zero
         */
        glMapBufferARB(target, access){
            if (!enter('glMapBufferARB', target, access))
            {
                return 0;
            }
            if (access !== GL.READ_ONLY && access !== GL.WRITE_ONLY && access !== GL.READ_WRITE)
            {
                setError(GL.INVALID_ENUM);
                return 0;
            }
            const buffer = boundBuffer(target);
            if (!buffer)
            {
                return 0;
            }
            readsCaptured('glMapBufferARB', buffer);
            if (buffer.mapped !== 0 || mapRefused(buffer, access === GL.READ_ONLY
                ? GL.MAP_READ_BIT : access === GL.WRITE_ONLY ? GL.MAP_WRITE_BIT
                    : GL.MAP_READ_BIT | GL.MAP_WRITE_BIT))
            {
                setError(GL.INVALID_OPERATION);
                return 0;
            }
            const bits = access === GL.READ_ONLY ? GL.MAP_READ_BIT
                : access === GL.WRITE_ONLY ? GL.MAP_WRITE_BIT : GL.MAP_READ_BIT | GL.MAP_WRITE_BIT;
            return mapRange(buffer, 0, buffer.size, bits, 'glMapBuffer');
        },

        /**
         * glMapBufferRange (OpenGL 3.0 section 2.9.3): part of the store, with
         * the access the bits say. Its errors are checked in the order the
         * specification lists them.
         *
         * @param {number} target @param {number} offset @param {number} length
         * @param {number} access  MAP_*_BIT
         * @returns {number} the guest address of the range, or zero
         */
        glMapBufferRange(target, offset, length, access){
            if (!enter('glMapBufferRange', target, offset, length, access))
            {
                return 0;
            }
            const buffer = boundBuffer(target);
            if (!buffer)
            {
                return 0;
            }
            readsCaptured('glMapBufferRange', buffer);
            if (offset < 0 || length < 0 || offset + length > buffer.size
                || (access & ~MAP_BITS) !== 0)
            {
                setError(GL.INVALID_VALUE);
                return 0;
            }
            const reads = (access & GL.MAP_READ_BIT) !== 0;
            const writes = (access & GL.MAP_WRITE_BIT) !== 0;
            if (length === 0 || buffer.mapped !== 0 || (!reads && !writes)
                || (reads && (access & (GL.MAP_INVALIDATE_RANGE_BIT
                    | GL.MAP_INVALIDATE_BUFFER_BIT | GL.MAP_UNSYNCHRONIZED_BIT)) !== 0)
                || ((access & GL.MAP_FLUSH_EXPLICIT_BIT) !== 0 && !writes)
                || mapRefused(buffer, access))
            {
                setError(GL.INVALID_OPERATION);
                return 0;
            }
            return mapRange(buffer, offset, length, access, 'glMapBufferRange');
        },

        /**
         * Writes back part of an explicitly flushed map, relative to the range
         * mapped; what is not flushed by the unmap is not written back.
         *
         * @param {number} target @param {number} offset @param {number} length
         */
        glFlushMappedBufferRange(target, offset, length){
            if (!enter('glFlushMappedBufferRange', target, offset, length))
            {
                return;
            }
            const buffer = boundBuffer(target);
            if (!buffer)
            {
                return;
            }
            if (offset < 0 || length < 0 || offset + length > buffer.mapLength)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            if (buffer.mapped === 0 || (buffer.accessFlags & GL.MAP_FLUSH_EXPLICIT_BIT) === 0)
            {
                setError(GL.INVALID_OPERATION);
                return;
            }
            writeBack(buffer, buffer.mapOffset + offset, length);
        },

        /** @param {number} target @returns {number} GL_TRUE when the data survived */
        glUnmapBufferARB(target){
            if (!enter('glUnmapBufferARB', target))
            {
                return GL.FALSE;
            }
            const buffer = boundBuffer(target);
            if (!buffer)
            {
                return GL.FALSE;
            }
            if (buffer.mapped === 0)
            {
                setError(GL.INVALID_OPERATION);
                return GL.FALSE;
            }
            if ((buffer.accessFlags & GL.MAP_WRITE_BIT) !== 0
                && (buffer.accessFlags & GL.MAP_FLUSH_EXPLICIT_BIT) === 0)
            {
                writeBack(buffer, buffer.mapOffset, buffer.mapLength);
            }
            unmap(buffer);
            return GL.TRUE;
        },

        /**
         * glCopyBufferSubData (OpenGL 3.1, GL_ARB_copy_buffer): bytes of one
         * bound buffer into another, or within one where the ranges do not
         * overlap.
         *
         * @param {number} readTarget @param {number} writeTarget
         * @param {number} readOffset @param {number} writeOffset @param {number} size
         */
        glCopyBufferSubData(readTarget, writeTarget, readOffset, writeOffset, size){
            if (!enter('glCopyBufferSubData',
                readTarget, writeTarget, readOffset, writeOffset, size))
            {
                return;
            }
            const source = boundBuffer(readTarget);
            const destination = source ? boundBuffer(writeTarget) : null;
            if (!source || !destination)
            {
                return;
            }
            if (readOffset < 0 || writeOffset < 0 || size < 0
                || readOffset + size > source.size || writeOffset + size > destination.size
                || (source === destination && readOffset < writeOffset + size
                    && writeOffset < readOffset + size))
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            if (mappedApart(source) || mappedApart(destination))
            {
                setError(GL.INVALID_OPERATION);
                return;
            }
            refreshMapped();
            if (size > 0)
            {
                if (source.away || destination.away)
                {
                    // The worker's has both; what this side held of the one is no longer it.
                    letGoOfStore(destination);
                    destination.away = true;
                }
                else
                {
                    destination.data.set(source.data.subarray(readOffset, readOffset + size),
                        writeOffset);
                }
                noteWritten(destination, writeOffset, size);
                mirrorToMap(destination, writeOffset, size);
            }
        },

        /**
         * @param {number} target
         * @param {number} parameter
         * @returns {number[] | null}
         */
        glGetBufferParameterivARB(target, parameter){
            if (!enter('glGetBufferParameterivARB', target, parameter))
            {
                return null;
            }
            const buffer = boundBuffer(target);
            if (!buffer)
            {
                return null;
            }
            switch (parameter)
            {
                case GL.BUFFER_SIZE:
                    return [buffer.size];
                case GL.BUFFER_USAGE:
                    return [buffer.usage];
                case GL.BUFFER_ACCESS:
                    return [buffer.access];
                case GL.BUFFER_MAPPED:
                    return [buffer.mapped !== 0 ? 1 : 0];
                case GL.BUFFER_ACCESS_FLAGS:
                    return [buffer.accessFlags];
                case GL.BUFFER_MAP_OFFSET:
                    return [buffer.mapOffset];
                case GL.BUFFER_MAP_LENGTH:
                    return [buffer.mapLength];
                case GL.BUFFER_IMMUTABLE_STORAGE:
                    return [buffer.immutable ? 1 : 0];
                case GL.BUFFER_STORAGE_FLAGS:
                    return [buffer.storageFlags];
                default:
                    setError(GL.INVALID_ENUM);
                    return null;
            }
        },

        /**
         * @param {number} target
         * @param {number} parameter
         * @returns {number[] | null}
         */
        glGetBufferPointervARB(target, parameter){
            if (!enter('glGetBufferPointervARB', target, parameter))
            {
                return null;
            }
            const buffer = boundBuffer(target);
            if (!buffer)
            {
                return null;
            }
            if (parameter !== GL.BUFFER_MAP_POINTER)
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            return [buffer.mapped];
        },
    });

    /** @param {number} type @returns {number} */
    Object.assign(kernel.side, { indexBytes: componentBytes });
}
