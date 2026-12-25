/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * From GL's vertex arrays and primitive modes to what a GPU draw takes.
 *
 * A GL draw names its arrays one pointer at a time, each with its own type,
 * size and stride, into client memory or a buffer object; a GPU draw takes
 * vertex buffer slots with a stride each and attributes at fixed offsets in
 * a fixed format. The two meet here, as pure functions of the pointers, so
 * the decision "can these arrays be handed to the GPU as they lie" is one a
 * test can ask without a device:
 *
 * - **An array whose type and size have no vertex format is not handed over.**
 *   A three-component short, a byte normal, a double: WebGPU delivers none of
 *   them, and the vertex is assembled on the processor instead into the one
 *   canonical layout below. Nothing is read as something else.
 * - **Pointers into one buffer at one stride share a slot** when every one of
 *   them fits inside the stride from the slot's base: one interleaved vertex
 *   is one slot with several attributes, which is what the buffer holds.
 * - **A primitive mode WebGPU has no topology for becomes a list.** Quads,
 *   fans, polygons, strips and loops are expanded into triangle- or
 *   line-list indices; a strip is not handed over as a strip because a strip
 *   pipeline is a second pipeline per state for no saving worth having.
 * - **Indices are widened to a format the GPU takes** and scanned for their
 *   range on the way, because a client-memory array is copied by the range
 *   the indices reach and not by whatever the program allocated.
 */

import { GuestSpan } from '../internal/guest-span.js';
import { widenBounds, widenGuestBounds } from '../internal/index-bounds.js';
import { GL } from './constants.js';
import { componentBytes, effectiveStride } from './arrays.js';

/** WebGPU allows this many vertex buffer slots. */
const MAX_SLOTS = 8;

/**
 * The attribute names a draw can carry, in the order the canonical layout
 * packs the named ones, then the generic vertex attributes a program reads
 * that alias to no named array (`attribN`, by their generic index). The
 * aliasing table's coordinate sets run to the seventh, so generic attributes
 * 12 to 15 arrive as texCoord4 to texCoord7 and never as names of their own.
 */
export const ATTRIBUTE_NAMES = Object.freeze([
    'position', 'color', 'secondary', 'normal', 'fogCoord',
    'texCoord0', 'texCoord1', 'texCoord2', 'texCoord3',
    'texCoord4', 'texCoord5', 'texCoord6', 'texCoord7',
    'attrib1', 'attrib6', 'attrib7',
]);

/**
 * @typedef {Object} VertexFormat
 * @property {string} format          the WebGPU vertex format
 * @property {number} components
 * @property {'f32' | 'i32' | 'u32'} scalar   what the shader reads
 * @property {number} bytes
 */

/**
 * @typedef {Object} DrawAttribute
 * @property {string} name        one of ATTRIBUTE_NAMES
 * @property {number} slot
 * @property {number} offset      within the slot's vertex
 * @property {string} format
 * @property {number} components
 * @property {'f32' | 'i32' | 'u32'} scalar
 */

/**
 * @typedef {Object} DrawSlot
 * @property {number} buffer      the buffer object's name, or zero for client memory
 * @property {number} base        address or buffer offset of vertex zero
 * @property {number} stride
 * @property {number} divisor     zero for a vertex's step; n for one element every n
 *           instances (glVertexAttribDivisor)
 * @property {boolean} [constant]  a binding point's stride of zero (4.3): one
 *           element for every vertex and instance, read as a per-instance slot
 *           whose every instance takes element zero
 */

/**
 * The divisor a constant slot carries: past any instance count, so that the
 * slot is read by instance and never steps.
 */
const CONSTANT_DIVISOR = 0xffffffff;

/**
 * @typedef {Object} DrawLayout
 * @property {DrawSlot[]} slots
 * @property {DrawAttribute[]} attributes
 * @property {number} [made]  a planner's: another once it is not the slots alone that moved
 */

/**
 * The vertex format an array's type and size become, or null when WebGPU
 * has none. Normalised integer arrays (colours, normals) become unorm/snorm
 * formats; the rest are read as the integers they are, and the shader
 * converts.
 *
 * @param {number} type
 * @param {number} size
 * @param {boolean} normalised
 * @returns {VertexFormat | null}
 */
export function vertexFormatOf(type, size, normalised){
    // Asked for every array of every draw, and a handful of answers covers
    // every program: each is made once, and never changed by whoever reads it.
    const key = type * 64 + size * 2 + (normalised ? 1 : 0);
    let known = VERTEX_FORMATS.get(key);
    if (known === undefined)
    {
        known = makeVertexFormat(type, size, normalised);
        VERTEX_FORMATS.set(key, known);
    }
    return known;
}

/** @type {Map<number, VertexFormat | null>} */
const VERTEX_FORMATS = new Map();

/**
 * @param {number} type
 * @param {number} size
 * @param {boolean} normalised
 * @returns {VertexFormat | null}
 */
function makeVertexFormat(type, size, normalised){
    const bytes = componentBytes(type) * size;
    switch (type)
    {
        // The one packed format WebGPU reads: unsigned and normalised, all four.
        case GL.UNSIGNED_INT_2_10_10_10_REV:
            return normalised && size === 4
                ? { format: 'unorm10-10-10-2', components: 4, scalar: 'f32', bytes: 4 }
                : null;
        case GL.FLOAT:
            return { format: size === 1 ? 'float32' : `float32x${size}`,
                components: size, scalar: 'f32', bytes };
        case GL.HALF_FLOAT:
            return size === 2 || size === 4
                ? { format: `float16x${size}`, components: size, scalar: 'f32', bytes }
                : null;
        case GL.INT:
            return { format: size === 1 ? 'sint32' : `sint32x${size}`,
                components: size, scalar: 'i32', bytes };
        case GL.UNSIGNED_INT:
            return { format: size === 1 ? 'uint32' : `uint32x${size}`,
                components: size, scalar: 'u32', bytes };
        case GL.SHORT:
            return size === 2 || size === 4
                ? { format: `${normalised ? 'snorm' : 'sint'}16x${size}`,
                    components: size, scalar: normalised ? 'f32' : 'i32', bytes }
                : null;
        case GL.UNSIGNED_SHORT:
            return size === 2 || size === 4
                ? { format: `${normalised ? 'unorm' : 'uint'}16x${size}`,
                    components: size, scalar: normalised ? 'f32' : 'u32', bytes }
                : null;
        case GL.UNSIGNED_BYTE:
            return size === 2 || size === 4
                ? { format: `${normalised ? 'unorm' : 'uint'}8x${size}`,
                    components: size, scalar: normalised ? 'f32' : 'u32', bytes }
                : null;
        case GL.BYTE:
            return size === 2 || size === 4
                ? { format: `${normalised ? 'snorm' : 'sint'}8x${size}`,
                    components: size, scalar: normalised ? 'f32' : 'i32', bytes }
                : null;
        default:
            return null;
    }
}

/**
 * Three byte or short components -- a normal of GL_BYTE or GL_SHORT, a colour
 * of three GL_UNSIGNED_BYTE -- which no vertex format holds, read as the four
 * of the next format up with the shader taking the first three. Only from
 * client memory, which is copied a whole stride a vertex, so the fourth
 * component read is inside what was copied; the layout's own check that the
 * format fits the stride holds the rest. A buffer object's size is not known
 * here, and its last vertex could end before the fourth component.
 *
 * @param {import('./arrays.js').ArrayPointer} pointer
 * @param {boolean} normalised
 * @returns {VertexFormat | null}
 */
function widenedTriple(pointer, normalised){
    if (pointer.size !== 3 || pointer.buffer !== 0)
    {
        return null;
    }
    const four = vertexFormatOf(pointer.type, 4, normalised);
    return four && four.bytes <= 8 ? { ...four, components: 3 } : null;
}

/**
 * @typedef {Object} ArrayRequest
 * @property {string} name
 * @property {import('./arrays.js').ArrayPointer | null} pointer  null: the array is off
 * @property {boolean} normalised
 * @property {number} [divisor]  glVertexAttribDivisor's, zero or absent per vertex
 */

/** What a plan of the slots alone carries as its attributes. @type {DrawAttribute[]} */
const NO_ATTRIBUTES = /** @type {any} */ (Object.freeze([]));

/**
 * The slots and attributes a set of enabled arrays becomes, as they lie, or
 * null when one of them cannot be handed to the GPU in place. Without
 * `attributes` the slots alone are made (`attributes` empty).
 *
 * @param {readonly ArrayRequest[]} arrays
 * @param {boolean} [attributes]
 * @returns {DrawLayout | null}
 */
export function planLayout(arrays, attributes = true){
    /** @type {DrawSlot[]} */
    const slots = [];
    /** @type {DrawAttribute[]} */
    const placed = attributes ? [] : NO_ATTRIBUTES;
    return layOut(arrays, slots, attributes ? placed : null) < 0 ? null
        : { slots, attributes: placed };
}

/**
 * `planLayout` for a renderer that lays out a draw at a time. Its answer is its own, filled again
 * by the next draw, but for the attributes: while they lie the same they are the last ones,
 * never written again, for whatever keeps them. Arrays of the same `shape` as the draw before,
 * as most are, only move the slots.
 *
 * @param {{ kept: number, made: number }} [counts]
 * @returns {(arrays: readonly ArrayRequest[], shape?: number) => DrawLayout | null}
 */
export function createLayoutPlanner(counts = { kept: 0, made: 0 }){
    /** @type {DrawSlot[]} */
    const slots = [];
    /** The first so many of `slots`, by count: a slot once made is only written in place. */
    /** @type {DrawSlot[][]} */
    const slotLists = [];
    /** @type {DrawAttribute[]} */
    const placed = [];
    /** @type {DrawAttribute[]} */
    const made = [];
    /** @type {DrawLayout & { made: number }} */
    const layout = { slots: [], attributes: NO_ATTRIBUTES, made: 0 };
    /**
     * The attribute lists handed out last, the newest first: a frame's draws take turns
     * between a few (a light's passes and a shadow's), each taken again rather than made.
     * @type {DrawAttribute[][]}
     */
    const lately = [];
    /** The shape `layout` was made of, none before the first. */
    let kept = 0;
    /** Where in the arrays each of its attributes is, `placed`'s own, and its bytes. */
    const from = new Int32Array(ATTRIBUTE_NAMES.length);
    const sizes = new Int32Array(ATTRIBUTE_NAMES.length);
    return (arrays, shape = 0)=>{
        if (shape !== 0 && shape === kept && moveSlots(arrays, slots, placed, from, sizes))
        {
            counts.kept++;
            return layout;
        }
        counts.made++;
        kept = 0;
        const count = layOut(arrays, slots, placed, made, from, sizes);
        if (count < 0)
        {
            return null;
        }
        let found = 0;
        while (found < lately.length && !sameAttributes(lately[found], placed))
        {
            found++;
        }
        const attributes = found < lately.length ? lately[found]
            : placed.map(attribute=>({ ...attribute }));
        // To the front, the ones before it one down; a new one lets the oldest go.
        for (let k = Math.min(found, LATELY - 1); k > 0; k--)
        {
            lately[k] = lately[k - 1];
        }
        lately[0] = attributes;
        layout.slots = slotLists[count] ??= /** @type {any} */ (Object.freeze(
            slots.slice(0, count)));
        layout.attributes = attributes;
        layout.made = layout.made + 1 | 0;
        kept = shape;
        return layout;
    };
}

/** How many attribute lists a layout planner keeps to hand out again. */
const LATELY = 8;

/** @param {readonly DrawAttribute[]} kept @param {readonly DrawAttribute[]} placed */
function sameAttributes(kept, placed){
    if (kept.length !== placed.length)
    {
        return false;
    }
    for (let k = 0; k < placed.length; k++)
    {
        const a = kept[k];
        const b = placed[k];
        if (a.name !== b.name || a.slot !== b.slot || a.offset !== b.offset
            || a.format !== b.format || a.components !== b.components || a.scalar !== b.scalar)
        {
            return false;
        }
    }
    return true;
}

/**
 * The slots alone, as `planLayout` makes them, written in place into the first `count` of
 * a plan's slots: a side that only checks the slots asks this for every draw, and makes
 * nothing for it.
 *
 * @typedef {{ slots: DrawSlot[], count: number }} SlotPlan
 */

/** @returns {SlotPlan} a plan `planSlots` fills */
export const createSlotPlan = ()=>({ count: 0, slots: Array.from({ length: MAX_SLOTS },
    ()=>({ buffer: 0, base: 0, stride: 0, divisor: 0, constant: false })) });

/**
 * @param {readonly ArrayRequest[]} arrays @param {SlotPlan} plan
 * @returns {boolean} whether the arrays can be handed over as they lie (`planLayout`)
 */
export function planSlots(arrays, plan){
    plan.count = layOut(arrays, plan.slots, null);
    return plan.count >= 0;
}

/**
 * Whether an attribute lies within a vertex of a slot there is, and is read from it.
 *
 * @param {DrawSlot} slot @param {import('./arrays.js').ArrayPointer} pointer
 * @param {number} stride @param {number} divisor @param {number} bytes  the attribute's
 */
function sharesSlot(slot, pointer, stride, divisor, bytes){
    const offset = pointer.pointer - slot.base;
    return !slot.constant && slot.buffer === pointer.buffer && slot.stride === stride
        && slot.divisor === divisor && offset >= 0 && offset + bytes <= stride
        && offset % Math.min(4, bytes) === 0;
}

/**
 * A layout's slots over the same arrays elsewhere, all but where they lie being as it was:
 * what `layOut` would make of them, or false where they lie to each other in another way.
 * Walked in its order, as an attribute goes to the first slot that has it.
 *
 * @param {readonly ArrayRequest[]} arrays @param {DrawSlot[]} slots
 * @param {readonly DrawAttribute[]} placed @param {Int32Array} from @param {Int32Array} sizes
 */
function moveSlots(arrays, slots, placed, from, sizes){
    let opened = 0;
    for (let k = 0; k < placed.length; k++)
    {
        const pointer = /** @type {import('./arrays.js').ArrayPointer} */ (
            arrays[from[k]].pointer);
        const { slot: index, offset } = placed[k];
        const slot = slots[index];
        for (let before = 0; before < index; before++)
        {
            if (!slot.constant
                && sharesSlot(slots[before], pointer, slot.stride, slot.divisor, sizes[k]))
            {
                return false;
            }
        }
        if (index === opened)
        {
            // The attribute that opened the slot: its base is the pointer rounded down.
            if (pointer.pointer % 4 !== offset)
            {
                return false;
            }
            slot.buffer = pointer.buffer;
            slot.base = pointer.pointer - offset;
            opened++;
        }
        else if (pointer.buffer !== slot.buffer || pointer.pointer - slot.base !== offset)
        {
            return false;
        }
    }
    return true;
}

/**
 * `planLayout`'s work: slots and attributes written over those `slots` and `placed` hold, the
 * attributes from the records of `made`, never cut. `from` and `sizes` are filled with each
 * attribute's place in `arrays` and its bytes. Answers how many slots, -1 for none possible.
 *
 * @param {readonly ArrayRequest[]} arrays @param {DrawSlot[]} slots
 * @param {DrawAttribute[] | null} placed @param {DrawAttribute[] | null} [made]
 * @param {Int32Array | null} [from] @param {Int32Array | null} [sizes]
 */
function layOut(arrays, slots, placed, made = placed, from = null, sizes = null){
    let count = 0;
    let attributes = 0;
    for (let k = 0; k < arrays.length; k++)
    {
        const array = arrays[k];
        const pointer = array.pointer;
        if (!pointer)
        {
            continue;
        }
        const format = vertexFormatOf(pointer.type, pointer.size, array.normalised)
            ?? widenedTriple(pointer, array.normalised);
        if (!format)
        {
            return -1;
        }
        // A stride of zero (a binding point's, 4.3) is one element for every
        // vertex: its slot is a per-instance one wide enough for the element,
        // whose every instance reads element zero (`instanceElements`).
        const constant = effectiveStride(pointer) === 0;
        const stride = constant ? Math.ceil(((pointer.pointer % 4) + format.bytes) / 4) * 4
            : effectiveStride(pointer);
        const divisor = constant ? CONSTANT_DIVISOR : array.divisor ?? pointer.divisor ?? 0;
        if (stride % 4 !== 0 || stride > 2048)
        {
            return -1;
        }
        // An attribute's offset must be a multiple of the smaller of four and
        // its own size, and a slot's base a multiple of four; a slot is
        // opened at the pointer rounded down so that the attribute's own
        // offset takes up the remainder.
        const align = Math.min(4, format.bytes);
        let slot = -1;
        for (let index = 0; index < count; index++)
        {
            if (!constant && sharesSlot(slots[index], pointer, stride, divisor, format.bytes))
            {
                slot = index;
                break;
            }
        }
        if (slot < 0)
        {
            if (count === MAX_SLOTS)
            {
                return -1;
            }
            const base = pointer.pointer - (pointer.pointer % 4);
            if (pointer.pointer - base + format.bytes > stride
                || (pointer.pointer - base) % align !== 0)
            {
                return -1;
            }
            slot = count++;
            if (slot < slots.length)
            {
                const kept = slots[slot];
                kept.buffer = pointer.buffer;
                kept.base = base;
                kept.stride = stride;
                kept.divisor = divisor;
                kept.constant = constant;
            }
            else
            {
                slots.push(constant ? { buffer: pointer.buffer, base, stride, divisor, constant }
                    : { buffer: pointer.buffer, base, stride, divisor });
            }
        }
        if (placed === null)
        {
            continue;
        }
        const offset = pointer.pointer - slots[slot].base;
        const records = made ?? placed;
        const kept = records[attributes];
        if (kept === undefined)
        {
            placed[attributes] = records[attributes] = { name: array.name, slot, offset,
                format: format.format, components: format.components, scalar: format.scalar };
        }
        else
        {
            placed[attributes] = kept;
            kept.name = array.name;
            kept.slot = slot;
            kept.offset = offset;
            kept.format = format.format;
            kept.components = format.components;
            kept.scalar = format.scalar;
        }
        if (from !== null && sizes !== null)
        {
            from[attributes] = k;
            sizes[attributes] = format.bytes;
        }
        attributes++;
    }
    if (placed !== null)
    {
        placed.length = attributes;
    }
    return count;
}

/**
 * One vertex of the canonical layout: what a vertex assembled on the
 * processor is packed as. Every attribute is present, in floats.
 */
export const CANONICAL_STRIDE = 4 * (4 + 4 + 4 + 3 + 1 + 4 * 8);

export const CANONICAL_LAYOUT = Object.freeze(/** @type {DrawLayout} */ ({
    slots: [{ buffer: 0, base: 0, stride: CANONICAL_STRIDE, divisor: 0 }],
    attributes: [
        { name: 'position', slot: 0, offset: 0, format: 'float32x4', components: 4, scalar: 'f32' },
        { name: 'color', slot: 0, offset: 16, format: 'float32x4', components: 4, scalar: 'f32' },
        { name: 'secondary', slot: 0, offset: 32, format: 'float32x4', components: 4,
            scalar: 'f32' },
        { name: 'normal', slot: 0, offset: 48, format: 'float32x3', components: 3, scalar: 'f32' },
        { name: 'fogCoord', slot: 0, offset: 60, format: 'float32', components: 1, scalar: 'f32' },
        { name: 'texCoord0', slot: 0, offset: 64, format: 'float32x4', components: 4,
            scalar: 'f32' },
        { name: 'texCoord1', slot: 0, offset: 80, format: 'float32x4', components: 4,
            scalar: 'f32' },
        { name: 'texCoord2', slot: 0, offset: 96, format: 'float32x4', components: 4,
            scalar: 'f32' },
        { name: 'texCoord3', slot: 0, offset: 112, format: 'float32x4', components: 4,
            scalar: 'f32' },
        { name: 'texCoord4', slot: 0, offset: 128, format: 'float32x4', components: 4,
            scalar: 'f32' },
        { name: 'texCoord5', slot: 0, offset: 144, format: 'float32x4', components: 4,
            scalar: 'f32' },
        { name: 'texCoord6', slot: 0, offset: 160, format: 'float32x4', components: 4,
            scalar: 'f32' },
        { name: 'texCoord7', slot: 0, offset: 176, format: 'float32x4', components: 4,
            scalar: 'f32' },
    ],
}));

/**
 * @param {readonly import('./pipeline.js').PipelineVertex[]} vertices
 * @param {Float32Array} out  the locked vertex range
 */
export function packVertices(vertices, out){
    const floats = CANONICAL_STRIDE / 4;
    let at = 0;
    for (const vertex of vertices)
    {
        const p = vertex.position;
        out[at] = p[0];
        out[at + 1] = p[1];
        out[at + 2] = p[2] ?? 0;
        out[at + 3] = p[3] ?? 1;
        const c = vertex.color;
        out[at + 4] = c[0];
        out[at + 5] = c[1];
        out[at + 6] = c[2];
        out[at + 7] = c[3] ?? 1;
        const s = vertex.secondary;
        out[at + 8] = s[0];
        out[at + 9] = s[1];
        out[at + 10] = s[2];
        out[at + 11] = s[3] ?? 1;
        const n = vertex.normal;
        out[at + 12] = n[0];
        out[at + 13] = n[1];
        out[at + 14] = n[2];
        out[at + 15] = vertex.fogCoord;
        for (let unit = 0; unit < 8; unit++)
        {
            const t = vertex.texCoords[unit] ?? [0, 0, 0, 1];
            out[at + 16 + unit * 4] = t[0];
            out[at + 17 + unit * 4] = t[1] ?? 0;
            out[at + 18 + unit * 4] = t[2] ?? 0;
            out[at + 19 + unit * 4] = t[3] ?? 1;
        }
        at += floats;
    }
}

/**
 * The WebGPU topology a mode is drawn as once expanded: points and lines stay
 * what they are, everything else is triangles.
 *
 * @param {number} mode
 * @returns {'point-list' | 'line-list' | 'triangle-list'}
 */
export function topologyOf(mode){
    if (mode === GL.POINTS)
    {
        return 'point-list';
    }
    if (mode === GL.LINES || mode === GL.LINE_STRIP || mode === GL.LINE_LOOP
        || mode === GL.LINES_ADJACENCY || mode === GL.LINE_STRIP_ADJACENCY)
    {
        return 'line-list';
    }
    return 'triangle-list';
}

/**
 * Whether a mode's vertices can be drawn in the order they come, without an
 * index list of their own.
 *
 * @param {number} mode
 */
export function isList(mode){
    return mode === GL.POINTS || mode === GL.LINES || mode === GL.TRIANGLES;
}

/**
 * Whether a draw's indices go to the device as they lie, so a copy kept of them can be
 * bound (`kept-ranges.js`): a list, no flat value turning a primitive round, no
 * geometry or tessellation stage, 16- or 32-bit indices on their own alignment.
 *
 * @param {number} mode @param {number} type @param {number} address @param {boolean} flat
 * @param {boolean} lastProvokes @param {{ geometryLayout?: unknown, tessEvaluation?: unknown,
 *     varyings: { interpolation?: string }[] } | null | undefined} linked
 */
export function indicesAsTheyLie(mode, type, address, flat, lastProvokes, linked){
    const size = type === GL.UNSIGNED_INT ? 4 : type === GL.UNSIGNED_SHORT ? 2 : 0;
    return size > 0 && address % size === 0 && isList(mode) && !linked?.geometryLayout
        && !linked?.tessEvaluation && !(lastProvokes && (flat
            || !!linked?.varyings.some(varying=>varying.interpolation === 'flat')));
}

/**
 * The list indices a mode makes of `count` vertices numbered from zero: the
 * triangles of a strip, fan, quad, quad strip or polygon, or the segments of a
 * line strip or loop. A list mode is returned as null, its vertices being in
 * order already.
 *
 * @param {number} mode
 * @param {number} count
 * @returns {Uint32Array | null}
 */
export function expandMode(mode, count){
    if (isList(mode))
    {
        return null;
    }
    // The same mode and count give the same order, and a frame draws the
    // same few hundred times over: each is built once. The answer is shared,
    // so no caller writes into it.
    const key = mode * 0x100000 + count;
    const known = EXPANDED.get(key);
    if (known !== undefined)
    {
        return known;
    }
    if (EXPANDED.size >= EXPANDED_KEPT)
    {
        EXPANDED.clear();
    }
    const order = buildOrder(mode, count);
    EXPANDED.set(key, order);
    return order;
}

/** The orders `expandMode` has built, by mode and count. @type {Map<number, Uint32Array>} */
const EXPANDED = new Map();
/** How many it keeps before starting over: a bound, not a working set. */
const EXPANDED_KEPT = 1024;

/**
 * @param {number} mode @param {number} count
 * @returns {Uint32Array}
 */
function buildOrder(mode, count){
    /** @type {number[]} */
    const out = [];
    switch (mode)
    {
        case GL.TRIANGLE_STRIP:
            for (let i = 0; i + 2 < count; i++)
            {
                // Every second triangle of a strip is wound the other way, and
                // is turned back so culling sees one facing.
                out.push(...(i % 2 === 0 ? [i, i + 1, i + 2] : [i + 1, i, i + 2]));
            }
            break;
        case GL.TRIANGLE_FAN:
        case GL.POLYGON:
            for (let i = 1; i + 1 < count; i++)
            {
                out.push(0, i, i + 1);
            }
            break;
        case GL.QUADS:
            for (let i = 0; i + 3 < count; i += 4)
            {
                out.push(i, i + 1, i + 2, i, i + 2, i + 3);
            }
            break;
        case GL.QUAD_STRIP:
            for (let i = 0; i + 3 < count; i += 2)
            {
                out.push(i, i + 1, i + 3, i, i + 3, i + 2);
            }
            break;
        case GL.LINE_STRIP:
        case GL.LINE_LOOP:
            for (let i = 0; i + 1 < count; i++)
            {
                out.push(i, i + 1);
            }
            if (mode === GL.LINE_LOOP && count >= 2)
            {
                out.push(count - 1, 0);
            }
            break;
        // Without a geometry shader the adjacent vertices are passed over
        // (OpenGL 3.2 section 2.6.1).
        case GL.LINES_ADJACENCY:
            for (let i = 0; i + 3 < count; i += 4)
            {
                out.push(i + 1, i + 2);
            }
            break;
        case GL.LINE_STRIP_ADJACENCY:
            for (let i = 1; i + 2 < count; i++)
            {
                out.push(i, i + 1);
            }
            break;
        case GL.TRIANGLES_ADJACENCY:
            for (let i = 0; i + 5 < count; i += 6)
            {
                out.push(i, i + 2, i + 4);
            }
            break;
        case GL.TRIANGLE_STRIP_ADJACENCY: {
            const strip = stripWithAdjacency(count);
            for (let k = 0; k < strip.length; k += 6)
            {
                out.push(strip[k], strip[k + 2], strip[k + 4]);
            }
            break;
        }
        default:
            break;
    }
    return Uint32Array.from(out);
}

/**
 * A triangle strip with adjacency as the six vertices of each of its
 * triangles in the order a geometry shader reads them: the triangle's first
 * vertex, the one adjacent to its first edge, its second, the one adjacent
 * to its second edge, its third, the one adjacent to its third
 * (GL_ARB_geometry_shader4, table 2.X1, numbered here from 0). n triangles
 * take 2(n + 2) vertices, and an odd one past them is passed over.
 *
 * @param {number} count @returns {number[]}
 */
export function stripWithAdjacency(count){
    const n = Math.max(0, Math.floor((count - 4) / 2));
    /** @type {number[]} */
    const out = [];
    for (let i = 0; i < n; i++)
    {
        const odd = (i & 1) === 1;
        const [first, second] = i > 0 && odd ? [2 * i + 2, 2 * i] : [2 * i, 2 * i + 2];
        const third = 2 * i + 4;
        /** @type {[number, number, number]} */
        let adjacent;
        if (n === 1)
        {
            adjacent = [1, 5, 3];
        }
        else if (i === 0)
        {
            adjacent = [1, 6, 3];
        }
        else if (i === n - 1)
        {
            adjacent = odd ? [2 * i - 2, 2 * i + 3, 2 * i + 5] : [2 * i - 2, 2 * i + 5, 2 * i + 3];
        }
        else
        {
            adjacent = odd ? [2 * i - 2, 2 * i + 3, 2 * i + 6] : [2 * i - 2, 2 * i + 6, 2 * i + 3];
        }
        out.push(first, adjacent[0], second, adjacent[1], third, adjacent[2]);
    }
    return out;
}

/**
 * A draw's vertices in an order that puts each primitive's provoking vertex
 * first, which is the one WebGPU takes a flat value from, where GL takes the
 * last (OpenGL 3.2 section 2.18, table 2.12, GL_LAST_VERTEX_CONVENTION): each
 * primitive of the mode's list turned round by one, which keeps a
 * triangle's winding. A quad's is its fourth vertex, which its two
 * triangles take only when the diagonal runs to it; a polygon's is its
 * first, where it is already. Null for a mode with nothing to turn.
 *
 * @param {number} mode @param {number} count
 * @returns {Uint32Array | null}
 */
export function lastProvoking(mode, count){
    if (mode === GL.POINTS || mode === GL.POLYGON)
    {
        return null;
    }
    /** @type {number[]} */
    let order = [];
    let size = topologyOf(mode) === 'line-list' ? 2 : 3;
    if (mode === GL.QUADS)
    {
        for (let i = 0; i + 3 < count; i += 4)
        {
            order.push(i, i + 1, i + 3, i + 1, i + 2, i + 3);
        }
    }
    else if (mode === GL.QUAD_STRIP)
    {
        for (let i = 0; i + 3 < count; i += 2)
        {
            order.push(i, i + 1, i + 3, i + 2, i, i + 3);
        }
    }
    else if (isList(mode))
    {
        order = Array.from({ length: count - count % size }, (_, k)=>k);
    }
    else
    {
        order = [...expandMode(mode, count) ?? []];
    }
    size = Math.max(1, size);
    const out = new Uint32Array(order.length - order.length % size);
    for (let k = 0; k < out.length; k += size)
    {
        out[k] = order[k + size - 1];
        for (let j = 1; j < size; j++)
        {
            out[k + j] = order[k + j - 1];
        }
    }
    return out;
}

/** The vertices a geometry shader reads a primitive, by the primitive it takes. */
export const GEOMETRY_INPUT_VERTICES = Object.freeze(/** @type {Record<string, number>} */ ({
    points: 1, lines: 2, lines_adjacency: 4, triangles: 3, triangles_adjacency: 6,
}));

/**
 * The modes a geometry shader's input primitive draws (OpenGL 3.2 section
 * 2.12.1): any other is GL_INVALID_OPERATION.
 */
const GEOMETRY_MODES = Object.freeze(/** @type {Record<string, number[]>} */ ({
    points: [GL.POINTS],
    lines: [GL.LINES, GL.LINE_STRIP, GL.LINE_LOOP],
    lines_adjacency: [GL.LINES_ADJACENCY, GL.LINE_STRIP_ADJACENCY],
    triangles: [GL.TRIANGLES, GL.TRIANGLE_STRIP, GL.TRIANGLE_FAN],
    triangles_adjacency: [GL.TRIANGLES_ADJACENCY, GL.TRIANGLE_STRIP_ADJACENCY],
}));

/** @param {number} mode @param {string} input  a geometry shader's input primitive */
export const drawsGeometryInput = (mode, input)=>GEOMETRY_MODES[input]?.includes(mode) ?? false;

/**
 * The positions of a draw a geometry shader reads, a primitive's vertices
 * after another's in the order it reads them: a strip's or a fan's
 * primitives as the lists they make (`buildOrder`'s, a strip's triangles
 * keeping its winding), an adjacency strip's by its table; null for a list,
 * read in order.
 *
 * @param {number} mode @param {number} count
 * @returns {Uint32Array | null}
 */
export function geometryOrder(mode, count){
    switch (mode)
    {
        case GL.POINTS:
        case GL.LINES:
        case GL.TRIANGLES:
        case GL.LINES_ADJACENCY:
        case GL.TRIANGLES_ADJACENCY:
            return null;
        case GL.LINE_STRIP_ADJACENCY: {
            const out = [];
            for (let i = 0; i + 3 < count; i++)
            {
                out.push(i, i + 1, i + 2, i + 3);
            }
            return Uint32Array.from(out);
        }
        case GL.TRIANGLE_STRIP_ADJACENCY:
            return Uint32Array.from(stripWithAdjacency(count));
        default:
            return expandMode(mode, count);
    }
}

/**
 * A recorded draw and a kept index buffer need only the bounds. Read whole
 * runs of indices in place, carrying a split word across a page boundary.
 * @param {import('../internal/guest-span.js').ByteSource} bytes
 * @param {number} type @param {number} count @param {number} from  where they begin
 * @param {{ min: number, max: number, format: 'uint16' | 'uint32' }} into  the draw or range
 * @param {boolean} [look]  false: the indices are not read, and the bounds are zero
 * @returns {{ min: number, max: number, format: 'uint16' | 'uint32' }}
 */
export function indexBounds(bytes, type, count, from, into, look = true){
    const size = componentBytes(type);
    const length = count * size;
    if (!size || from + length > bytes.length)
    {
        throw new RangeError('The draw needs more indices than it was given');
    }
    const bounds = into;
    bounds.min = -1;
    bounds.max = 0;
    bounds.format = size === 4 ? 'uint32' : 'uint16';
    if (!look)
    {
        bounds.min = 0;
        return bounds;
    }
    if (bytes instanceof GuestSpan)
    {
        widenGuestBounds(bytes.guest, bytes.address + from, size, count, bounds);
    }
    else
    {
        widenBounds(bytes, from, size, count, bounds);
    }
    bounds.min = bounds.min < 0 ? 0 : bounds.min;
    return bounds;
}

/**
 * An index list scanned for the range of vertices it reaches, in a format the GPU takes:
 * `bytes` from `from` where it takes them as they are (16- and 32-bit indices, aligned or
 * not, for a ring that copies bytes), and `indices`, made only when a caller asks for
 * them (a list put in another order, or unsigned bytes, widened to sixteen bits): a view
 * of the bytes on their own alignment, else a copy. A caller that keeps it past the call
 * keeps it only as long as the bytes stay as they are.
 */
export class ScannedIndices {
    constructor(){
        this.from = 0;
        this.count = 0;
        /** @type {'uint16' | 'uint32'} */
        this.format = 'uint16';
        this.min = 0;
        this.max = 0;
        // What `indices` reads, from `from`: the buffer object they were scanned out of, where its
        // store lies now, or the bytes given; and how wide each index is.
        /** @type {{ data: Uint8Array } | null} */
        this.buffer = null;
        /** @type {Uint8Array} */
        this.given = EMPTY_BYTES;
        this.size = 2;
        /** @type {Uint16Array | Uint32Array | null} */
        this.made = null;
    }

    /** @returns {Uint8Array} */
    get source(){
        return this.buffer?.data ?? this.given;
    }

    /** The bytes as the device takes them; null for indices of a byte, which it does not.
     * @returns {Uint8Array | null} */
    get bytes(){
        return this.size > 1 ? this.source : null;
    }

    /** Kept with its buffer object, whose store may move. @param {{ data: Uint8Array }} buffer */
    of(buffer){
        if (this.given === buffer.data)
        {
            this.buffer = buffer;
            this.given = EMPTY_BYTES;
        }
        return this;
    }

    /** @returns {Uint16Array | Uint32Array} */
    get indices(){
        if (this.made !== null)
        {
            return this.made;
        }
        const { source } = this;
        const list = listOf(source, this.from, this.size, this.count);
        // Kept with its buffer object, a copy is kept too, and a view of the store (indices
        // wide enough and on their alignment) is not.
        if (this.buffer === null || this.size === 1
            || (source.byteOffset + this.from) % this.size !== 0)
        {
            this.made = list;
        }
        return list;
    }
}

const EMPTY_BYTES = new Uint8Array(0);

/**
 * `count` indices `size` bytes wide from `from` as the GPU takes them: a view of the bytes
 * on their own alignment, else a copy, unsigned bytes widened to sixteen bits.
 *
 * @param {Uint8Array} bytes @param {number} from @param {number} size @param {number} count
 * @returns {Uint16Array | Uint32Array}
 */
const listOf = (bytes, from, size, count)=>{
    const offset = bytes.byteOffset + from;
    if (size > 1 && offset % size === 0)
    {
        return size === 4 ? new Uint32Array(bytes.buffer, offset, count)
            : new Uint16Array(bytes.buffer, offset, count);
    }
    const list = size === 4 ? new Uint32Array(count) : new Uint16Array(count);
    for (let k = 0, at = from; k < count; k++, at += size)
    {
        list[k] = size === 4
            ? (bytes[at] | bytes[at + 1] << 8 | bytes[at + 2] << 16 | bytes[at + 3] << 24) >>> 0
            : size === 2 ? bytes[at] | bytes[at + 1] << 8 : bytes[at];
    }
    return list;
};

/**
 * Scans `count` indices of `type` from `from` in `bytes` (`ScannedIndices`).
 *
 * @param {Uint8Array} bytes
 * @param {number} type   GL_UNSIGNED_BYTE, GL_UNSIGNED_SHORT or GL_UNSIGNED_INT
 * @param {number} count
 * @param {ScannedIndices} [into]  filled and answered, for a caller that keeps no answer
 * @param {number} [from]
 * @returns {ScannedIndices}
 */
export function scanIndices(bytes, type, count, into = new ScannedIndices(), from = 0,
    look = true)
{
    const size = type === GL.UNSIGNED_INT ? 4 : type === GL.UNSIGNED_SHORT ? 2 : 1;
    if (from + count * size > bytes.length)
    {
        throw new RangeError('The draw needs more indices than it was given');
    }
    into.min = -1;
    into.max = 0;
    if (look)
    {
        widenBounds(bytes, from, size, count, into);
    }
    into.min = into.min < 0 ? 0 : into.min;
    into.from = from;
    into.count = count;
    into.format = size === 4 ? 'uint32' : 'uint16';
    into.buffer = null;
    into.given = bytes;
    into.size = size;
    into.made = null;
    return into;
}

/**
 * The vertices a draw reaches: its range, or the range its indices reach moved by the base
 * vertex (glDrawElementsBaseVertex adds it to every index), written into `into`.
 *
 * @param {{ first: number, count: number, baseVertex?: number }} request
 * @param {{ min: number, max: number } | null} scanned  the indices' own range
 * @param {{ min: number, max: number }} [into] @returns {{ min: number, max: number }}
 */
export function vertexRange(request, scanned, into = { min: 0, max: 0 }){
    const base = scanned ? request.baseVertex ?? 0 : 0;
    into.min = scanned ? scanned.min + base : request.first;
    into.max = scanned ? scanned.max + base : request.first + request.count - 1;
    return into;
}

/**
 * Where each instance's element of a per-instance slot is (glVertexAttribDivisor):
 * instance i reads element floor(i / divisor) after the base instance, which
 * GL adds after the division. Contiguous when the divisor is one.
 *
 * @param {DrawSlot} slot @param {number} instances @param {number} baseInstance
 * @returns {{ at: number, length: number } | number[]}  one run, or each
 *     instance's element offset from the slot's base
 */
export function instanceElements(slot, instances, baseInstance){
    if (slot.constant)
    {
        return new Array(instances).fill(0);
    }
    if (slot.divisor === 1)
    {
        return { at: slot.base + baseInstance * slot.stride,
            length: instances * slot.stride };
    }
    return Array.from({ length: instances }, (_, i)=>
        (Math.floor(i / slot.divisor) + baseInstance) * slot.stride);
}

/**
 * The first vertex of each client array to send. A buffer binding fixes vertex
 * zero for every slot so all the slots use the same indices.
 *
 * @param {readonly DrawSlot[]} slots @param {number} min
 * @param {number} [count]  how many slots the plan uses
 */
export function firstClientVertex(slots, min, count = slots.length){
    for (let index = 0; index < count; index++)
    {
        if (slots[index].buffer !== 0 && !slots[index].divisor)
        {
            return 0;
        }
    }
    return min;
}

/** @param {DrawSlot} slot @param {number} first */
export const clientAddress = (slot, first)=>slot.base + first * slot.stride;

/** @param {DrawSlot} slot @param {number} first @param {number} last */
export const clientLength = (slot, first, last)=>(last + 1 - first) * slot.stride;

/**
 * What a frame read of its locked ranges (`lockedFor`), once a lock per slot: by the slot's
 * base and stride under the lock's epoch. A context's epochs only grow, so a new one forgets
 * the last's, and a lookup makes nothing.
 *
 * @template T
 */
export class LockedReads {
    constructor(){
        this.epoch = -1;
        /** @type {Map<number, number>} */
        this.strides = new Map();
        /** @type {Map<number, T>} */
        this.values = new Map();
    }

    /** @param {number} epoch @param {number} base @param {number} stride @returns {T | undefined} */
    get(epoch, base, stride){
        if (epoch !== this.epoch)
        {
            this.clear();
            this.epoch = epoch;
            return undefined;
        }
        return this.strides.get(base) === stride ? this.values.get(base) : undefined;
    }

    /** @param {number} base @param {number} stride @param {T} value */
    set(base, stride, value){
        this.strides.set(base, stride);
        this.values.set(base, value);
    }

    clear(){
        this.epoch = -1;
        // An empty map cleared makes a table for it all the same.
        if (this.strides.size > 0)
        {
            this.strides.clear();
            this.values.clear();
        }
    }
}

/**
 * The locked range a draw reads inside, or null: GL_EXT_compiled_vertex_array
 * promises its arrays do not change while locked, so a renderer may read the
 * whole range once and draw every pass from that. A draw reaching outside it
 * is read as any other.
 *
 * @param {{ lock?: { first: number, count: number, epoch: number } | null }} request
 * @param {number} min @param {number} max  the vertices the draw reaches
 */
export function lockedFor(request, min, max){
    const lock = request.lock;
    return lock && min >= lock.first && max < lock.first + lock.count ? lock : null;
}

/**
 * The list indices of a draw whose vertices are numbered `first` onward,
 * through an index list when it has one: what a non-list mode is drawn with.
 *
 * @param {number} mode
 * @param {Uint16Array | Uint32Array | null} indices   the program's, or null for a range
 * @param {number} count
 * @returns {Uint32Array | null}   null when the mode is a list already
 */
export function expandIndices(mode, indices, count){
    const order = expandMode(mode, count);
    if (order === null || indices === null)
    {
        return order;
    }
    const out = new Uint32Array(order.length);
    for (let i = 0; i < order.length; i++)
    {
        out[i] = indices[order[i]];
    }
    return out;
}
