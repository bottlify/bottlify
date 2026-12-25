/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GuestSpan } from '../internal/guest-span.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { GL } from './constants.js';
import {
    ATTRIBUTE_NAMES, CANONICAL_LAYOUT, CANONICAL_STRIDE, clientAddress, clientLength,
    createLayoutPlanner, firstClientVertex,
    expandIndices, expandMode,
    indexBounds, instanceElements, packVertices, planLayout, scanIndices, topologyOf,
    vertexFormatOf, vertexRange,
} from './gpu-layout.js';
import { readElement, readIndex } from './arrays.js';

/** @param {Partial<import('./arrays.js').ArrayPointer>} fields */
const pointer = fields=>({ size: 3, type: GL.FLOAT, stride: 0, pointer: 0, buffer: 0, ...fields });

test('an interleaved vertex in one buffer is one slot with an attribute per array', ()=>{
    // Three floats of position, two of texture coordinates, at a stride of 60
    // in buffer 7 -- the shape a vertex cache hands over.
    const layout = planLayout([
        { name: 'position', pointer: pointer({ stride: 60, pointer: 0x1950, buffer: 7 }),
            normalised: false },
        { name: 'texCoord0', pointer: pointer({ size: 2, stride: 60, pointer: 0x195c, buffer: 7 }),
            normalised: false },
    ]);
    assert.ok(layout);
    assert.deepEqual(layout.slots, [{ buffer: 7, base: 0x1950, stride: 60, divisor: 0 }]);
    assert.deepEqual(layout.attributes.map(a=>[a.name, a.slot, a.offset, a.format]), [
        ['position', 0, 0, 'float32x3'],
        ['texCoord0', 0, 12, 'float32x2'],
    ]);
});

test('a layout planner answers what planLayout makes, and never writes attributes it answered',
    ()=>{
        let seed = 7;
        const random = ()=>{
            seed = (seed * 1103515245 + 12345) >>> 0;
            return seed / 2 ** 32;
        };
        const pick = (/** @type {readonly any[]} */ list)=>list[Math.floor(random() * list.length)];
        const plan = createLayoutPlanner();
        /** @type {[any, string][]} */
        const answered = [];
        let reused = 0;
        /** @type {any[] | null} */
        let arrays = null;
        for (let draw = 0; draw < 4000; draw++)
        {
            // Most draws repeat the arrays before, as a frame's do; some change one field.
            if (!arrays || random() < 0.3)
            {
                arrays = Array.from({ length: 1 + Math.floor(random() * 5) }, (_, k)=>({
                    name: ATTRIBUTE_NAMES[k],
                    pointer: random() < 0.1 ? null : pointer({ size: pick([1, 2, 3, 4]),
                        type: pick([GL.FLOAT, GL.FLOAT, GL.UNSIGNED_BYTE, GL.SHORT, GL.DOUBLE]),
                        stride: pick([0, 12, 16, 60]), pointer: pick([0, 4, 12, 16, 0x1950]),
                        buffer: pick([0, 3, 7]), divisor: pick([0, 0, 0, 1]) }),
                    normalised: random() < 0.5,
                }));
            }
            else if (random() < 0.2)
            {
                const changed = arrays[Math.floor(random() * arrays.length)];
                if (changed.pointer)
                {
                    changed.pointer = { ...changed.pointer, pointer: pick([0, 4, 12, 16]) };
                }
            }
            const made = plan(arrays);
            // A slot written in place keeps `constant: false` where a new one leaves it out.
            const plain = (/** @type {any} */ layout)=>layout && { attributes: layout.attributes,
                slots: layout.slots.map((/** @type {any} */ slot)=>({ ...slot,
                    constant: !!slot.constant })) };
            assert.deepEqual(plain(made), plain(planLayout(arrays)), `draw ${draw}`);
            if (made && answered.length > 0
                && answered[answered.length - 1][0] === made.attributes)
            {
                reused++;
            }
            else if (made)
            {
                answered.push([made.attributes, JSON.stringify(made.attributes)]);
            }
        }
        for (const [attributes, then] of answered)
        {
            assert.equal(JSON.stringify(attributes), then,
                'attributes answered stayed what they were');
        }
        assert.ok(reused > 100 && answered.length > 100,
            `${reused} reused, ${answered.length} made`);
    });

test('arrays in different buffers, or at different strides, take slots of their own', ()=>{
    const layout = planLayout([
        { name: 'position', pointer: pointer({ stride: 12, pointer: 0, buffer: 1 }),
            normalised: false },
        { name: 'color', pointer: pointer({ size: 4, type: GL.UNSIGNED_BYTE, stride: 4,
            pointer: 0, buffer: 2 }), normalised: true },
        { name: 'normal', pointer: pointer({ stride: 0, pointer: 4096, buffer: 0 }),
            normalised: true },
    ]);
    assert.ok(layout);
    assert.equal(layout.slots.length, 3);
    assert.equal(layout.attributes[1].format, 'unorm8x4');
    assert.equal(layout.slots[2].stride, 12, 'a stride of zero is the element\'s own size');
});

test('a plan of the slots alone has the slots of the whole plan, and refuses what it refuses', ()=>{
    const arrays = [
        { name: 'position', pointer: pointer({ stride: 60, pointer: 0x1950, buffer: 7 }),
            normalised: false },
        { name: 'color', pointer: pointer({ size: 4, type: GL.UNSIGNED_BYTE, stride: 60,
            pointer: 0x195c, buffer: 7 }), normalised: true },
        { name: 'normal', pointer: pointer({ stride: 0, pointer: 4096, buffer: 0 }),
            normalised: true },
        { name: 'texCoord0', pointer: pointer({ size: 2, stride: 0, pointer: 0, buffer: 3,
            literalStride: 0 }), normalised: false },
    ];
    const whole = planLayout(arrays);
    const slots = planLayout(arrays, false);
    assert.ok(whole && slots);
    assert.equal(whole.attributes.length, 4);
    assert.deepEqual(slots.slots, whole.slots);
    assert.deepEqual(slots.attributes, []);
    const unplaceable = [...arrays, { name: 'attrib6', pointer: pointer({ type: GL.DOUBLE }),
        normalised: false }];
    assert.equal(planLayout(unplaceable), null);
    assert.equal(planLayout(unplaceable, false), null);
});

test('a draw reads client slots from its first vertex, or from zero beside a buffer object',
    ()=>{
        const client = { buffer: 0, base: 0x1000, stride: 16, divisor: 0 };
        const instanced = { buffer: 0, base: 0x5000, stride: 8, divisor: 1 };
        const buffered = { buffer: 3, base: 0, stride: 12, divisor: 0 };
        const slots = [client, instanced, buffered];
        const from = firstClientVertex(slots, 4, 2);
        assert.equal(from, 4);
        assert.equal(clientAddress(client, from), 0x1000 + 4 * 16);
        assert.equal(clientLength(client, from, 9), 6 * 16);
        const zero = firstClientVertex(slots, 4);
        assert.equal(zero, 0);
        assert.equal(clientAddress(client, zero), 0x1000);
        assert.equal(clientLength(client, zero, 9), 10 * 16);
        assert.equal(firstClientVertex([], 4), 4);
    });

test('a generic attribute array a program reads is laid out like a named one', ()=>{
    // vertex.attrib[6] aliases no conventional array, so it arrives under its
    // own canonical name attrib6 (enabled through glVertexAttribPointerARB).
    // The layout must give it a slot, interleaved with the rest of the vertex.
    assert.ok(ATTRIBUTE_NAMES.includes('attrib6'),
        'the generic attribute name is one the layout recognises');
    const layout = planLayout([
        { name: 'position', pointer: pointer({ stride: 60, pointer: 0, buffer: 3 }),
            normalised: false },
        { name: 'attrib6', pointer: pointer({ size: 4, stride: 60, pointer: 12, buffer: 3 }),
            normalised: false },
    ]);
    assert.ok(layout);
    assert.equal(layout.slots.length, 1, 'an interleaved generic shares the vertex slot');
    const attrib6 = layout.attributes.find(a=>a.name === 'attrib6');
    assert.ok(attrib6, 'a program reading vertex.attrib[6] gets its slot');
    assert.equal(attrib6.slot, 0);
    assert.equal(attrib6.offset, 12);
    assert.equal(attrib6.format, 'float32x4');
});

test('a pointer off a word boundary opens its slot at the word below it', ()=>{
    const layout = planLayout([
        { name: 'color', pointer: pointer({ size: 2, type: GL.UNSIGNED_BYTE, stride: 8,
            pointer: 2 }), normalised: true },
    ]);
    assert.ok(layout);
    assert.deepEqual(layout.slots, [{ buffer: 0, base: 0, stride: 8, divisor: 0 }]);
    assert.equal(layout.attributes[0].offset, 2);
    assert.equal(layout.attributes[0].format, 'unorm8x2');
    // A four-byte format at that offset breaks the alignment rule and is refused.
    assert.equal(planLayout([
        { name: 'position', pointer: pointer({ size: 2, type: GL.SHORT, stride: 8, pointer: 2 }),
            normalised: false },
    ]), null);
});

test('half floats (3.0, GL_ARB_half_float_vertex) go to the GPU as they lie in pairs and fours,'
    + ' and are read as values where they cannot', ()=>{
    assert.deepEqual(vertexFormatOf(GL.HALF_FLOAT, 4, false),
        { format: 'float16x4', components: 4, scalar: 'f32', bytes: 8 });
    assert.equal(vertexFormatOf(GL.HALF_FLOAT, 2, true)?.format, 'float16x2',
        'a float type is never normalised');
    assert.equal(vertexFormatOf(GL.HALF_FLOAT, 3, false), null);
    const layout = planLayout([
        { name: 'position', pointer: pointer({ type: GL.FLOAT, size: 2, stride: 32, buffer: 4 }),
            normalised: false },
        { name: 'attrib1', pointer: pointer({ type: GL.HALF_FLOAT, size: 4, stride: 32,
            pointer: 8, buffer: 4 }), normalised: false },
    ]);
    assert.deepEqual(layout?.attributes.map(a=>a.format), ['float32x2', 'float16x4']);
    // 1.0, -2.0, 0.5, 65504 and the smallest subnormal, 2^-24.
    const halves = new Uint16Array([0x3c00, 0xc000, 0x3800, 0x7bff, 0x0001]);
    const bytes = new Uint8Array(halves.buffer);
    assert.deepEqual(readElement((at, length)=>bytes.subarray(at, at + length),
        { size: 3, type: GL.HALF_FLOAT, stride: 4, pointer: 0, buffer: 0 }, 1, true),
    [0.5, 65504, 2 ** -24], 'the second element, four bytes on, never normalised');
});

test('an array the GPU has no format for refuses the whole layout', ()=>{
    for (const [type, size] of [[GL.DOUBLE, 3], [GL.SHORT, 3], [GL.BYTE, 3],
        [GL.UNSIGNED_BYTE, 3]])
    {
        assert.equal(vertexFormatOf(type, size, true), null);
        assert.equal(planLayout([
            { name: 'position', pointer: pointer({ type, size }), normalised: false },
        ]), null, `${type} x${size}`);
    }
    assert.equal(planLayout([
        { name: 'position', pointer: pointer({ stride: 14 }), normalised: false },
    ]), null, 'a stride that is not a whole number of words');
});

test('the canonical layout packs every attribute of a processor vertex', ()=>{
    const room = new Float32Array(CANONICAL_STRIDE / 4 + 2).fill(-1);
    const packed = room.subarray(1, -1);
    packVertices([{
        position: [1, 2, 3],
        color: [0.5, 0.25, 1, 0.75],
        secondary: [0, 0, 0, 1],
        normal: [0, 0, 1],
        fogCoord: 7,
        texCoords: [[0.5, 0.5]],
    }], packed);
    assert.equal(room[0], -1);
    assert.equal(room.at(-1), -1);
    const at = (/** @type {string} */ name)=>{
        const attribute = CANONICAL_LAYOUT.attributes.find(a=>a.name === name);
        assert.ok(attribute);
        return attribute.offset / 4;
    };
    assert.deepEqual([...packed.subarray(at('position'), at('position') + 4)], [1, 2, 3, 1],
        'a three-component position is completed with w = 1');
    assert.deepEqual([...packed.subarray(at('color'), at('color') + 4)], [0.5, 0.25, 1, 0.75]);
    assert.equal(packed[at('fogCoord')], 7);
    assert.deepEqual([...packed.subarray(at('texCoord0'), at('texCoord0') + 4)],
        [0.5, 0.5, 0, 1], 'a two-component coordinate is completed with r = 0, q = 1');
    assert.deepEqual([...packed.subarray(at('texCoord1'), at('texCoord1') + 4)], [0, 0, 0, 1],
        'a set the vertex does not carry is the default coordinate');
});

test('modes without a topology of their own become lists, wound as the specification says', ()=>{
    assert.equal(expandMode(GL.TRIANGLES, 6), null);
    assert.deepEqual([...expandMode(GL.QUADS, 8) ?? []], [0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
    assert.deepEqual([...expandMode(GL.TRIANGLE_STRIP, 4) ?? []], [0, 1, 2, 2, 1, 3],
        'every second triangle of a strip is turned to keep one facing');
    assert.deepEqual([...expandMode(GL.TRIANGLE_FAN, 4) ?? []], [0, 1, 2, 0, 2, 3]);
    assert.deepEqual([...expandMode(GL.QUAD_STRIP, 4) ?? []], [0, 1, 3, 0, 3, 2]);
    assert.deepEqual([...expandMode(GL.LINE_LOOP, 3) ?? []], [0, 1, 1, 2, 2, 0]);
    assert.equal(topologyOf(GL.LINE_LOOP), 'line-list');
    assert.equal(topologyOf(GL.QUADS), 'triangle-list');
    assert.equal(topologyOf(GL.POINTS), 'point-list');
});

test('an expanded mode goes through the program\'s own indices', ()=>{
    const expanded = expandIndices(GL.QUADS, Uint16Array.of(10, 11, 12, 13), 4);
    assert.deepEqual([...expanded ?? []], [10, 11, 12, 10, 12, 13]);
});

test('indices are scanned for their range and widened to a GPU format', ()=>{
    const bytes = Uint8Array.of(5, 200, 7);
    const scanned = scanIndices(bytes, GL.UNSIGNED_BYTE, 3);
    assert.equal(scanned.format, 'uint16');
    assert.deepEqual([...scanned.indices], [5, 200, 7]);
    assert.deepEqual([scanned.min, scanned.max], [5, 200]);

    const words = new Uint8Array(new Uint32Array([70000, 3]).buffer);
    const wide = scanIndices(words, GL.UNSIGNED_INT, 2);
    assert.equal(wide.format, 'uint32');
    assert.deepEqual([wide.min, wide.max], [3, 70000]);

    const shorts = new Uint8Array(new Uint16Array([9, 4]).buffer);
    const half = scanIndices(shorts, GL.UNSIGNED_SHORT, 2);
    assert.deepEqual([...half.indices], [9, 4]);
});

test('a 4-aligned uint32 index list is scanned with a typed view, not a DataView per index', ()=>{
    const words = new Uint8Array(new Uint32Array([5, 2, 9, 3]).buffer);
    assert.equal(words.byteOffset % 4, 0, 'the fixture is 4-aligned, the case this cut covers');
    const RealDataView = globalThis.DataView;
    let calls = 0;
    globalThis.DataView = /** @type {any} */ (class extends RealDataView {
        constructor(/** @type {any[]} */ ...args){
            calls++;
            super(.../** @type {[ArrayBufferLike, number?, number?]} */ (args));
        }
    });
    /** @type {ReturnType<typeof scanIndices>} */
    let scanned;
    try
    {
        scanned = scanIndices(words, GL.UNSIGNED_INT, 4);
    }
    finally
    {
        globalThis.DataView = RealDataView;
    }
    assert.equal(calls, 0, 'an aligned uint32 span is read through a typed view, no DataView');
    assert.deepEqual([...scanned.indices], [5, 2, 9, 3]);
    assert.deepEqual([scanned.min, scanned.max], [2, 9]);
});

test('aligned 16- and 32-bit index lists come back as views of their own bytes, not copies, an '
    + 'unaligned 16-bit one as a copy', ()=>{
    const words = new Uint8Array(new Uint32Array([5, 2, 9, 3]).buffer);
    const wide = scanIndices(words, GL.UNSIGNED_INT, 4);
    assert.equal(wide.indices.buffer, words.buffer, 'a view of the program\'s bytes');
    assert.deepEqual([wide.min, wide.max], [2, 9]);
    const shorts = new Uint8Array(new Uint16Array([7, 1, 30]).buffer);
    const half = scanIndices(shorts, GL.UNSIGNED_SHORT, 3);
    assert.equal(half.indices.buffer, shorts.buffer);
    assert.deepEqual([[...half.indices], half.min, half.max], [[7, 1, 30], 1, 30]);
    const odd = new Uint8Array(7);
    new DataView(odd.buffer).setUint16(1, 7, true);
    new DataView(odd.buffer).setUint16(3, 1, true);
    new DataView(odd.buffer).setUint16(5, 30, true);
    const shifted = scanIndices(odd.subarray(1), GL.UNSIGNED_SHORT, 3);
    assert.notEqual(shifted.indices.buffer, odd.buffer, 'one byte off: a copy');
    assert.deepEqual([[...shifted.indices], shifted.min, shifted.max], [[7, 1, 30], 1, 30]);
});

test('an unaligned uint32 index list still scans correctly, through the byte-exact fallback',
    ()=>{
        // One pad byte, then four indices: a span one byte off the word
        // boundary, which the DataView fallback must still read correctly.
        const buffer = new ArrayBuffer(17);
        const view = new DataView(buffer);
        const values = [5, 2, 9, 3];
        values.forEach((value, i)=>view.setUint32(1 + i * 4, value, true));
        const words = new Uint8Array(buffer, 1, 16);
        assert.equal(words.byteOffset % 4, 1);
        const scanned = scanIndices(words, GL.UNSIGNED_INT, 4);
        assert.deepEqual([...scanned.indices], values);
        assert.deepEqual([scanned.min, scanned.max], [2, 9]);
    });

test('coordinate sets to the seventh are named and packed canonically', ()=>{
    for (const name of ['texCoord4', 'texCoord5', 'texCoord6', 'texCoord7'])
    {
        assert.ok(ATTRIBUTE_NAMES.includes(name), `${name} is a name the layout recognises`);
        assert.ok(CANONICAL_LAYOUT.attributes.some(a=>a.name === name),
            `${name} has a place in the canonical vertex`);
    }
    assert.ok(!ATTRIBUTE_NAMES.includes('attrib12'),
        'generic attribute 12 is coordinate set 4 by the aliasing table, not a name of its own');
    const room = new Float32Array(CANONICAL_STRIDE / 4 + 2).fill(-1);
    const packed = room.subarray(1, -1);
    packVertices([{
        position: [0, 0, 0],
        color: [1, 1, 1, 1],
        secondary: [0, 0, 0, 1],
        normal: [0, 0, 1],
        fogCoord: 0,
        texCoords: [[0, 0, 0, 1], [0, 0, 0, 1], [0, 0, 0, 1], [0, 0, 0, 1],
            [0.25, 0.75, 0, 1]],
    }], packed);
    const attribute = CANONICAL_LAYOUT.attributes.find(a=>a.name === 'texCoord4');
    assert.ok(attribute);
    const at = attribute.offset / 4;
    assert.deepEqual([...packed.subarray(at, at + 4)], [0.25, 0.75, 0, 1],
        'the fifth set travels in the packed vertex');
});

test('three bytes or shorts in client memory are read as four, the shader taking three', ()=>{
    // A normal of GL_BYTE or GL_SHORT has no vertex format of three; refused,
    // every draw it was in was assembled vertex by vertex on the processor.
    const layout = planLayout([
        { name: 'position', pointer: pointer({ type: GL.FLOAT, size: 3, stride: 16 }),
            normalised: false },
        { name: 'normal', pointer: pointer({ type: GL.BYTE, size: 3, stride: 16, pointer: 12 }),
            normalised: true },
    ]);
    assert.ok(layout);
    assert.deepEqual(layout.attributes[1], { name: 'normal', slot: 0, offset: 12,
        format: 'snorm8x4', components: 3, scalar: 'f32' });
    assert.equal(planLayout([
        { name: 'normal', pointer: pointer({ type: GL.SHORT, size: 3, stride: 16, buffer: 7 }),
            normalised: true },
    ]), null, 'a buffer object\'s last vertex may end before the fourth');
    assert.equal(planLayout([
        { name: 'normal', pointer: pointer({ type: GL.SHORT, size: 3, stride: 12, pointer: 6 }),
            normalised: true },
    ]), null, 'nor off the four-byte boundary the wider format needs');
});

test('a divided array opens a slot of its own, and the vertex range follows the base vertex',
    ()=>{
        const layout = /** @type {NonNullable<ReturnType<typeof planLayout>>} */ (planLayout([
            { name: 'position', pointer: pointer({ stride: 16, pointer: 0, buffer: 5 }),
                normalised: false },
            { name: 'color', pointer: pointer({ size: 4, type: GL.UNSIGNED_BYTE, stride: 16,
                pointer: 12, buffer: 5, divisor: 1 }), normalised: true },
        ]));
        assert.deepEqual(layout.slots.map(slot=>slot.divisor), [0, 1],
            'the same buffer and stride, but read by instance');
        assert.deepEqual(vertexRange({ first: 0, count: 3, baseVertex: 4 }, { min: 1, max: 2 }),
            { min: 5, max: 6 });
        assert.deepEqual(vertexRange({ first: 2, count: 3, baseVertex: 4 }, null),
            { min: 2, max: 4 }, 'a range draw takes no base vertex');
        assert.deepEqual(instanceElements({ buffer: 0, base: 8, stride: 4, divisor: 3 }, 4, 1),
            [4, 4, 4, 8], 'element floor(i / 3) after the base instance');
    });

test('the model and kept draws scan guest indices without materializing a list', ()=>{
    const memory = new Uint8Array(0x6000).map((_, i)=>i * 13 + 19);
    const guest = portOver(memory);
    guest.view = guest.snapshot = ()=>assert.fail('expected a frame walk');
    const at = 4093;
    for (const [type, width] of [[GL.UNSIGNED_BYTE, 1], [GL.UNSIGNED_SHORT, 2],
        [GL.UNSIGNED_INT, 4]])
    {
        const count = 4139;
        const source = new GuestSpan(guest, at, count * width);
        const { min, max, format } = scanIndices(memory.subarray(at), type, count);
        assert.deepEqual(indexBounds(source, type, count, 0,
            { min: 0, max: 0, format: 'uint16' }), { min, max, format });
    }
});

test('CPU array reads accept a split double and a split index without a joined window', ()=>{
    const memory = new Uint8Array(0x4000);
    const raw = new DataView(memory.buffer);
    raw.setFloat64(4093, -23.125, true);
    raw.setFloat64(4101, 0.125, true);
    raw.setUint32(8191, 0xfedcba98, true);
    const guest = portOver(memory);
    guest.contiguous = ()=>null;
    guest.view = ()=>assert.fail('an element must not join frames');
    /** @param {number} at @param {number} length */
    const read = (at, length)=>new GuestSpan(guest, at, length);
    const array = pointer({ size: 2, type: GL.DOUBLE, pointer: 4093 });
    assert.deepEqual(readElement(read, array, 0, false), [-23.125, 0.125]);
    assert.equal(readIndex(read, 8187, GL.UNSIGNED_INT, 1), 0xfedcba98);
});

test('a scan names the indices\' own bytes from where they begin, and makes a list only when'
    + ' asked', ()=>{
    const store = new Uint8Array(24);
    new DataView(store.buffer).setUint32(4, 7, true);
    new DataView(store.buffer).setUint32(8, 2, true);
    new DataView(store.buffer).setUint16(13, 9, true);
    new DataView(store.buffer).setUint16(15, 4, true);
    const into = scanIndices(new Uint8Array(4), GL.UNSIGNED_INT, 1);
    const Real = { Uint32Array, Uint16Array, DataView };
    let views = 0;
    for (const name of /** @type {const} */ (['Uint32Array', 'Uint16Array', 'DataView']))
    {
        globalThis[name] = /** @type {any} */ (class extends /** @type {any} */ (Real[name]) {
            constructor(/** @type {any[]} */ ...args){
                views++;
                super(...args);
            }
        });
    }
    /** @type {import('./gpu-layout.js').ScannedIndices} */
    let scanned;
    /** @type {import('./gpu-layout.js').ScannedIndices} */
    let odd;
    try
    {
        scanned = scanIndices(store, GL.UNSIGNED_INT, 2, into, 4);
        odd = scanIndices(store, GL.UNSIGNED_SHORT, 2, undefined, 13);
    }
    finally
    {
        Object.assign(globalThis, Real);
    }
    assert.equal(views, 0, 'the range is read off the bytes, no view made for it');
    assert.equal(scanned, into, 'the record given, filled again');
    assert.equal(scanned.bytes, store, 'the source itself, not a view of the part');
    assert.deepEqual([scanned.from, scanned.count], [4, 2]);
    assert.deepEqual([scanned.min, scanned.max, scanned.format], [2, 7, 'uint32']);
    assert.deepEqual([...scanned.indices], [7, 2], 'the list, made when asked');
    assert.equal(scanned.indices.buffer, store.buffer, 'on its own alignment, a view');
    assert.deepEqual([odd.bytes, odd.from, odd.min, odd.max], [store, 13, 4, 9],
        'unaligned, still the bytes as they are: the ring copies bytes');
    assert.deepEqual([...odd.indices], [9, 4]);
    assert.notEqual(odd.indices.buffer, store.buffer, 'one byte off, the list is a copy');
    const widened = scanIndices(store, GL.UNSIGNED_BYTE, 2, undefined, 4);
    assert.equal(widened.bytes, null, 'widened bytes are their own');
    assert.deepEqual([...widened.indices], [7, 0]);
    assert.throws(()=>scanIndices(store, GL.UNSIGNED_INT, 6, undefined, 4), RangeError,
        'past the bytes is refused, not read as zeros');
});

test('the bounds of indices in guest memory are scanned into the caller\'s record, a word'
    + ' split by a page\'s edge among them', ()=>{
    const bytes = new Uint8Array(0x3000);
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < 600; i++)
    {
        view.setUint32(0xfff + i * 4, (i * 37) % 500 + 3, true);
    }
    const span = new GuestSpan(portOver(bytes), 0xfff, 2400);
    const into = { min: 0, max: 0, format: /** @type {'uint16' | 'uint32'} */ ('uint16') };
    assert.equal(indexBounds(span, GL.UNSIGNED_INT, 600, 0, into), into);
    assert.deepEqual(into, { min: 3, max: 502, format: 'uint32' });
    // As the same bytes read where they lie in one piece.
    const whole = bytes.subarray(0xfff, 0xfff + 2400);
    assert.equal(indexBounds(span, GL.UNSIGNED_SHORT, 1100, 2, into), into);
    assert.deepEqual({ ...into }, indexBounds(whole, GL.UNSIGNED_SHORT, 1100, 2,
        { min: 0, max: 0, format: 'uint32' }));
});

test('indices kept with their buffer object are read where its store lies now: a list of a view is'
    + ' made at each asking, one widened once', ()=>{
    const buffer = { data: Uint8Array.from([1, 0, 2, 0, 3, 0]) };
    const wide = scanIndices(buffer.data, GL.UNSIGNED_SHORT, 3).of(buffer);
    const narrow = scanIndices(buffer.data, GL.UNSIGNED_BYTE, 3).of(buffer);
    assert.deepEqual([...wide.indices], [1, 2, 3]);
    const widened = narrow.indices;
    assert.deepEqual([...widened], [1, 0, 2]);
    buffer.data = buffer.data.slice();
    assert.equal(wide.indices.buffer, buffer.data.buffer);
    assert.equal(wide.bytes, buffer.data);
    assert.equal(narrow.indices, widened);
});
