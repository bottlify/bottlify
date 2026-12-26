/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * OpenGL 3.0's mapped buffer ranges and 3.1's buffer copies against the
 * specification (section 2.9.3 and 2.9.5): the errors in the order they are
 * listed, the state a map sets, what an unmap and an explicit flush write
 * back, and the guest memory a map takes and gives back.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GuestSpan } from '../internal/guest-span.js';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { createScratches } from '../../cache/scratch.js';
import { freshSpace, roomy } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { createOpenglRoot } from './root.js';
import { glRun } from './run.fixture.js';

/** @returns {{ gl: any, bytes: Uint8Array, held: Set<number> }} */
function fixture(base = 0){
    const bytes = new Uint8Array(0x10000);
    let next = base + 0x8000;
    /** The addresses a map holds. */
    const held = new Set();
    const guest = portOver(bytes, {}, base ? 8 : 4, base);
    guest.contiguous = ()=>null;
    guest.view = ()=>assert.fail('buffer operations must not join frames');
    const gl = createGlContext({ run: glRun, holds: roomy.api.hold, memory: {
        guest,
        allocate: (/** @type {number} */ size)=>{
            const at = next;
            next += (size + 16) & ~15;
            held.add(at);
            return at;
        },
        free: (/** @type {number} */ at)=>{
            assert.ok(held.delete(at), `${at} was not handed out`);
        },
    } });
    gl.attach({ width: 8, height: 8, doubleBuffered: false, depthBits: 24 });
    return { gl, bytes, held };
}

/** @param {any} gl @param {number} size @returns {number} a bound array buffer of 0..size-1 */
function filled(gl, size){
    const [name] = gl.glGenBuffersARB(1);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, size, Uint8Array.from({ length: size }, (_, i)=>i),
        GL.DYNAMIC_DRAW);
    return name;
}

test('glMapBufferRange refuses what section 2.9.3 lists, in its order', ()=>{
    const { gl } = fixture();
    filled(gl, 64);
    const W = GL.MAP_WRITE_BIT;
    const R = GL.MAP_READ_BIT;
    /** @type {[number, number, number, number][]} offset, length, access, error */
    const cases = [
        [-1, 4, W, GL.INVALID_VALUE], [0, -4, W, GL.INVALID_VALUE], [60, 8, W, GL.INVALID_VALUE],
        [0, 4, W | 0x100, GL.INVALID_VALUE],
        [0, 0, W, GL.INVALID_OPERATION], [0, 4, 0, GL.INVALID_OPERATION],
        [0, 4, R | GL.MAP_INVALIDATE_RANGE_BIT, GL.INVALID_OPERATION],
        [0, 4, R | GL.MAP_INVALIDATE_BUFFER_BIT, GL.INVALID_OPERATION],
        [0, 4, R | GL.MAP_UNSYNCHRONIZED_BIT, GL.INVALID_OPERATION],
        [0, 4, R | GL.MAP_FLUSH_EXPLICIT_BIT, GL.INVALID_OPERATION],
    ];
    for (const [offset, length, access, error] of cases)
    {
        assert.equal(gl.glMapBufferRange(GL.ARRAY_BUFFER, offset, length, access), 0);
        assert.equal(gl.glGetError(), error, `${offset} ${length} ${access.toString(16)}`);
    }
    assert.notEqual(gl.glMapBufferRange(GL.ARRAY_BUFFER, 8, 8, W), 0);
    gl.glMapBufferRange(GL.ARRAY_BUFFER, 0, 4, W);
    assert.equal(gl.glGetError(), GL.INVALID_OPERATION, 'mapped already');
    gl.glBindBufferARB(GL.ARRAY_BUFFER, 0);
    gl.glMapBufferRange(GL.ARRAY_BUFFER, 0, 4, W);
    assert.equal(gl.glGetError(), GL.INVALID_OPERATION, 'no buffer bound');
    gl.glMapBufferRange(0x1234, 0, 4, W);
    assert.equal(gl.glGetError(), GL.INVALID_ENUM, 'no such target');
});

test('a mapped range holds the store\'s bytes there, and the queries say what was mapped', ()=>{
    const { gl, bytes } = fixture();
    filled(gl, 64);
    const access = GL.MAP_READ_BIT | GL.MAP_WRITE_BIT;
    const at = gl.glMapBufferRange(GL.ARRAY_BUFFER, 16, 8, access);
    assert.deepEqual([...bytes.subarray(at, at + 8)], [16, 17, 18, 19, 20, 21, 22, 23]);
    const query = (/** @type {number} */ pname)=>gl.glGetBufferParameterivARB(GL.ARRAY_BUFFER,
        pname)[0];
    assert.equal(query(GL.BUFFER_MAPPED), 1);
    assert.equal(query(GL.BUFFER_ACCESS_FLAGS), access);
    assert.equal(query(GL.BUFFER_ACCESS), GL.READ_WRITE);
    assert.equal(query(GL.BUFFER_MAP_OFFSET), 16);
    assert.equal(query(GL.BUFFER_MAP_LENGTH), 8);
    assert.deepEqual(gl.glGetBufferPointervARB(GL.ARRAY_BUFFER, GL.BUFFER_MAP_POINTER), [at]);
    bytes[at] = 99;
    assert.equal(gl.glUnmapBufferARB(GL.ARRAY_BUFFER), GL.TRUE);
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 15, 3)], [15, 99, 17]);
    assert.equal(query(GL.BUFFER_ACCESS_FLAGS), 0, 'unmapped, nothing is mapped');
    assert.equal(query(GL.BUFFER_MAP_LENGTH), 0);
    assert.equal(query(GL.BUFFER_MAPPED), 0);
});

test('a read-only map writes nothing back, and an explicit flush only what it flushed', ()=>{
    const { gl, bytes } = fixture();
    filled(gl, 32);
    let at = gl.glMapBufferRange(GL.ARRAY_BUFFER, 0, 8, GL.MAP_READ_BIT);
    bytes[at] = 77;
    gl.glUnmapBufferARB(GL.ARRAY_BUFFER);
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0, 1)], [0]);

    at = gl.glMapBufferRange(GL.ARRAY_BUFFER, 8, 8,
        GL.MAP_WRITE_BIT | GL.MAP_FLUSH_EXPLICIT_BIT);
    bytes.fill(50, at, at + 8);
    gl.glFlushMappedBufferRange(GL.ARRAY_BUFFER, 2, 2);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    gl.glFlushMappedBufferRange(GL.ARRAY_BUFFER, 6, 4);
    assert.equal(gl.glGetError(), GL.INVALID_VALUE, 'past the mapped range');
    gl.glUnmapBufferARB(GL.ARRAY_BUFFER);
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 8, 8)],
        [8, 9, 50, 50, 12, 13, 14, 15], 'the flushed two bytes alone');

    gl.glMapBufferRange(GL.ARRAY_BUFFER, 0, 4, GL.MAP_WRITE_BIT);
    gl.glFlushMappedBufferRange(GL.ARRAY_BUFFER, 0, 4);
    assert.equal(gl.glGetError(), GL.INVALID_OPERATION, 'a map not flushed explicitly');
    gl.glUnmapBufferARB(GL.ARRAY_BUFFER);
});

test('an invalidating map does not copy the store out, and every map gives its memory back', ()=>{
    const { gl, bytes, held } = fixture();
    filled(gl, 16);
    const probe = gl.glMapBufferRange(GL.ARRAY_BUFFER, 0, 16, GL.MAP_WRITE_BIT);
    gl.glUnmapBufferARB(GL.ARRAY_BUFFER);
    assert.equal(held.size, 0, 'the unmap gave the range back');
    // The fixture hands out memory past the last block: what lies there
    // before the map is what an invalidating map leaves.
    bytes.fill(0xee, probe, probe + 0x400);
    const at = gl.glMapBufferRange(GL.ARRAY_BUFFER, 0, 16,
        GL.MAP_WRITE_BIT | GL.MAP_INVALIDATE_BUFFER_BIT);
    assert.ok(at > probe && at < probe + 0x400 - 16);
    assert.equal(bytes[at + 3], 0xee, 'nothing of the store was copied over it');
    gl.glUnmapBufferARB(GL.ARRAY_BUFFER);
    gl.glMapBufferARB(GL.ARRAY_BUFFER, GL.READ_ONLY);
    assert.equal(gl.glGetBufferParameterivARB(GL.ARRAY_BUFFER, GL.BUFFER_ACCESS_FLAGS)[0],
        GL.MAP_READ_BIT, 'glMapBuffer\'s access as bits');
    gl.glUnmapBufferARB(GL.ARRAY_BUFFER);
    assert.equal(held.size, 0);
});

test('glCopyBufferSubData copies between its two targets and refuses an overlap', ()=>{
    const { gl } = fixture();
    const source = filled(gl, 16);
    const [target] = gl.glGenBuffersARB(1);
    gl.glBindBufferARB(GL.COPY_READ_BUFFER, source);
    gl.glBindBufferARB(GL.COPY_WRITE_BUFFER, target);
    gl.glBufferDataARB(GL.COPY_WRITE_BUFFER, 8, null, GL.STATIC_DRAW);
    assert.deepEqual(gl.glGetIntegerv(GL.COPY_READ_BUFFER), [source]);
    gl.glCopyBufferSubData(GL.COPY_READ_BUFFER, GL.COPY_WRITE_BUFFER, 4, 2, 4);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.COPY_WRITE_BUFFER, 0, 8)],
        [0, 0, 4, 5, 6, 7, 0, 0]);
    gl.glCopyBufferSubData(GL.COPY_READ_BUFFER, GL.COPY_WRITE_BUFFER, 0, 6, 4);
    assert.equal(gl.glGetError(), GL.INVALID_VALUE, 'past the destination\'s end');
    gl.glCopyBufferSubData(GL.COPY_READ_BUFFER, GL.COPY_READ_BUFFER, 0, 2, 4);
    assert.equal(gl.glGetError(), GL.INVALID_VALUE, 'overlapping in one buffer');
    gl.glCopyBufferSubData(GL.COPY_READ_BUFFER, GL.COPY_READ_BUFFER, 0, 8, 4);
    assert.equal(gl.glGetError(), GL.NO_ERROR, 'apart in one buffer');
    gl.glMapBufferRange(GL.COPY_WRITE_BUFFER, 0, 4, GL.MAP_WRITE_BIT);
    gl.glCopyBufferSubData(GL.COPY_READ_BUFFER, GL.COPY_WRITE_BUFFER, 0, 0, 4);
    assert.equal(gl.glGetError(), GL.INVALID_OPERATION, 'a mapped destination');
});

test('a map starts on a 64-byte boundary past its range\'s offset, and gives its block back', ()=>{
    const { gl, bytes, held } = fixture();
    filled(gl, 200);
    // The fixture's blocks are 16 bytes apart in step: most are off a
    // 64-byte boundary, and the map moves itself onto one.
    for (const offset of [0, 3, 66, 130, 17])
    {
        const at = gl.glMapBufferRange(GL.ARRAY_BUFFER, offset, 10, GL.MAP_READ_BIT);
        assert.equal(at % 64, offset % 64, `from ${offset}`);
        assert.equal(bytes[at], offset);
        assert.equal(gl.glUnmapBufferARB(GL.ARRAY_BUFFER), GL.TRUE);
        assert.equal(held.size, 0, 'the block went back, not the map\'s address');
    }
    const whole = gl.glMapBufferARB(GL.ARRAY_BUFFER, GL.READ_ONLY);
    assert.equal(whole % 64, 0);
    assert.equal(bytes[whole + 7], 7);
});

test('a whole map and a partial map take only the store bytes in a larger room', ()=>{
    const bytes = new Uint8Array(8192);
    const guest = portOver(bytes);
    /** @type {Uint8Array[]} */
    const sources = [];
    /** @type {import('./kernel.js').ContextMemory} */
    const memory = {
        guest, allocate: ()=>64, free: ()=>{},
        fillMap(at, source, from = 0, length = source.length){
            sources.push(source);
            for (let i = 0; i < length; i++)
            {
                bytes[at + i] = source[from + i];
            }
        },
    };
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds: roomy.api.hold, memory }));
    filled(gl, 4000);
    const data = Uint8Array.from({ length: 3000 }, (_, i)=>i + 1);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, data.length, data, GL.DYNAMIC_DRAW);
    for (const [from, size] of [[0, 3000], [0, 3000], [9, 2500]])
    {
        bytes.fill(73);
        const at = from ? gl.glMapBufferRange(GL.ARRAY_BUFFER, from, size, GL.MAP_READ_BIT)
            : gl.glMapBufferARB(GL.ARRAY_BUFFER, GL.READ_ONLY);
        assert.equal(bytes[at - 1], 73);
        assert.deepEqual(bytes.slice(at, at + size), data.slice(from, from + size));
        assert.equal(bytes[at + size], 73);
        assert.equal(gl.glUnmapBufferARB(GL.ARRAY_BUFFER), GL.TRUE);
    }
    assert.ok(sources[0].length > data.length, 'the room was handed on whole');
    assert.equal(new Set(sources).size, 1, 'no view per map');
});

test('a store defined again holds what it is given, zeros where it is given nothing or less', ()=>{
    /** What each room asked was asked for: whether its caller writes all of it. @type {boolean[]} */
    const wholes = [];
    const bytes = new Uint8Array(0x10000).fill(5);
    let next = 0x8000;
    /** @param {string} name @param {number} length @param {boolean} [whole] @returns {any} */
    const holds = (name, length, whole)=>{
        const held = /** @type {any} */ (roomy.api).hold(name, length, whole);
        /** @param {number} size @param {number} was @param {boolean} all */
        const again = (size, was, all)=>{
            wholes.push(all);
            return held.again(size, was, all);
        };
        return { bytes: held.bytes, release: held.release, until(){}, again };
    };
    const allocate = (/** @type {number} */ size)=>{
        next += size + 16 & ~15;
        return next;
    };
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds,
        memory: { guest: portOver(bytes, {}, 4, 0), free(){}, allocate } }));
    filled(gl, 4000);
    const stored = ()=>{
        const at = gl.glMapBufferARB(GL.ARRAY_BUFFER, GL.READ_ONLY);
        const read = bytes.slice(at, at + 3000);
        gl.glUnmapBufferARB(GL.ARRAY_BUFFER);
        return read;
    };
    const full = Uint8Array.from({ length: 3000 }, (_, i)=>i + 1);
    for (const [data, expected, whole] of /** @type {[any, Uint8Array, boolean][]} */ ([
        [full, full, true], [null, new Uint8Array(3000), false],
        [0x100, bytes.slice(0, 3000), true], [0, new Uint8Array(3000), false]]))
    {
        gl.glBufferDataARB(GL.ARRAY_BUFFER, 3000, data, GL.DYNAMIC_DRAW);
        assert.deepEqual(stored(), expected);
        assert.equal(wholes.at(-1), whole);
    }
    assert.equal(wholes.length, 4, 'its own room each time');
});

test('a range past 4 GiB keeps the upper address through alignment and write-back', ()=>{
    const base = 2 ** 33;
    const { gl, bytes, held } = fixture(base);
    filled(gl, 32);
    const at = gl.glMapBufferRange(GL.ARRAY_BUFFER, 3, 5, GL.MAP_WRITE_BIT);
    assert.equal(at, base + 0x8003);
    assert.equal(bytes[at - base], 3);
    bytes[at - base] = 201;
    assert.equal(gl.glUnmapBufferARB(GL.ARRAY_BUFFER), GL.TRUE);
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 3, 2)], [201, 4]);
    assert.equal(held.size, 0);
});

test('glClearBufferData repeats one element made from a pixel, a range or the whole store', ()=>{
    const { gl, bytes } = fixture();
    filled(gl, 32);
    const view = new DataView(bytes.buffer);
    // A float RGBA pixel cleared into RGBA8: normalised and rounded.
    [0, 1, 0.5, 1].forEach((v, i)=>view.setFloat32(0x100 + i * 4, v, true));
    gl.clearBufferData('glClearBufferData', GL.ARRAY_BUFFER, GL.RGBA8, null, 0, GL.RGBA,
        GL.FLOAT, 0x100);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0, 32)],
        Array.from({ length: 8 }, ()=>[0, 255, 128, 255]).flat());

    // Two RG16UI elements from the middle, from an integer pixel.
    view.setUint16(0x200, 0x1234, true);
    view.setUint16(0x202, 7, true);
    gl.clearBufferData('glClearBufferSubData', GL.ARRAY_BUFFER, 0x823a /* RG16UI */, 8, 8,
        0x8228 /* RG_INTEGER */, GL.UNSIGNED_SHORT, 0x200);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 4, 16)],
        [0, 255, 128, 255, 0x34, 0x12, 7, 0, 0x34, 0x12, 7, 0, 0, 255, 128, 255]);

    // RGB32F's element is three floats, not the four a texture keeps.
    gl.clearBufferData('glClearBufferSubData', GL.ARRAY_BUFFER, 0x8815 /* RGB32F */, 0, 12,
        GL.RGB, GL.FLOAT, 0x100);
    const floats = gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0, 16);
    const read = new DataView(floats.buffer, floats.byteOffset);
    assert.deepEqual([0, 4, 8].map(at=>read.getFloat32(at, true)), [0, 1, 0.5]);
    assert.deepEqual([...floats.subarray(12)], [0x34, 0x12, 7, 0], 'the next left alone');

    // Address zero is no data, whatever lies there.
    view.setFloat32(0, 9, true);
    gl.clearBufferData('glClearBufferData', GL.ARRAY_BUFFER, 0x822e /* R32F */, null, 0, GL.RED,
        GL.FLOAT, 0);
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0, 32)], new Array(32).fill(0),
        'no data is zeros');
});

test('glClearBufferData\'s errors', ()=>{
    const { gl } = fixture();
    filled(gl, 32);
    /** @param {number} internal @param {number | null} offset @param {number} size
     *  @param {number} format @param {number} type @param {number} error */
    const refused = (internal, offset, size, format, type, error)=>{
        gl.clearBufferData('glClearBufferSubData', GL.ARRAY_BUFFER, internal, offset, size,
            format, type, 0);
        assert.equal(gl.glGetError(), error, `0x${internal.toString(16)} ${offset} ${size}`);
    };
    refused(GL.RGB8, 0, 4, GL.RGB, GL.UNSIGNED_BYTE, GL.INVALID_ENUM);
    refused(GL.RGBA8, 2, 4, GL.RGBA, GL.UNSIGNED_BYTE, GL.INVALID_VALUE);
    refused(GL.RGBA8, 0, 6, GL.RGBA, GL.UNSIGNED_BYTE, GL.INVALID_VALUE);
    refused(GL.RGBA8, 28, 8, GL.RGBA, GL.UNSIGNED_BYTE, GL.INVALID_VALUE);
    refused(GL.RGBA8, -4, 4, GL.RGBA, GL.UNSIGNED_BYTE, GL.INVALID_VALUE);
    refused(GL.RGBA8, 0, 4, GL.RGBA, 0x1234, GL.INVALID_VALUE);
    refused(GL.RGBA8, 0, 4, 0x8d99 /* RGBA_INTEGER */, GL.UNSIGNED_BYTE, GL.INVALID_OPERATION);
    gl.glMapBufferARB(GL.ARRAY_BUFFER, GL.WRITE_ONLY);
    refused(GL.RGBA8, 0, 4, GL.RGBA, GL.UNSIGNED_BYTE, GL.INVALID_OPERATION);
    gl.glUnmapBufferARB(GL.ARRAY_BUFFER);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, 0);
    refused(GL.RGBA8, 0, 4, GL.RGBA, GL.UNSIGNED_BYTE, GL.INVALID_OPERATION);
});

test('the named clear (4.5) clears its buffer and leaves the bindings as they were', ()=>{
    const { gl, bytes } = fixture();
    const name = filled(gl, 8);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, 0);
    new DataView(bytes.buffer).setUint32(0x100, 0x04030201, true);
    gl.namedBuffer('glClearBufferSubData', name, [GL.RGBA8, 4, 4, GL.RGBA, GL.UNSIGNED_BYTE,
        0x100]);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.deepEqual(gl.glGetIntegerv(GL.COPY_WRITE_BUFFER), [0]);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0, 8)],
        [0, 1, 2, 3, 1, 2, 3, 4]);
    gl.namedBuffer('glClearBufferData', name, [GL.RGBA8, GL.RGBA, GL.UNSIGNED_BYTE, 0]);
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0, 8)], new Array(8).fill(0));
});

test('buffer uploads own their split ring bytes when the next command replaces them', ()=>{
    const { gl, bytes } = fixture();
    filled(gl, 32);
    const guest = portOver(bytes);
    guest.contiguous = ()=>null;
    guest.view = ()=>assert.fail('an upload must not join ring frames');
    const data = new GuestSpan(guest, 4093, 24);
    const values = Uint8Array.from({ length: 24 }, (_, i)=>i + 1);
    bytes.set(values, data.address);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 24, data, GL.STATIC_DRAW);
    gl.glBufferSubDataARB(GL.ARRAY_BUFFER, 4, 8, data.subarray(16));
    bytes.fill(0);
    values.copyWithin(4, 16);
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0, 24)], [...values]);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
});

test('the store can change size within one cache grain without another hold', ()=>{
    const bytes = new Uint8Array(512);
    let asked = 0;
    const context = /** @type {any} */ (createGlContext({ run: glRun,
        memory: { guest: portOver(bytes) }, holds: (name, length)=>{
            asked++;
            return roomy.api.hold(name, length);
        } }));
    const target = GL.DRAW_INDIRECT_BUFFER;
    context.glBindBufferARB(target, 1);
    bytes.fill(9, 0x100, 0x200);
    for (const size of [72, 0, 96, 36, 12])
    {
        context.glBufferDataARB(target, size, 0x100, GL.DYNAMIC_DRAW);
        assert.equal(context.glGetBufferParameterivARB(target, GL.BUFFER_SIZE)[0], size);
        assert.equal(context.glGetError(), GL.NO_ERROR);
    }
    context.glBufferSubDataARB(target, 10, 3, 0x100);
    assert.equal(context.glGetError(), GL.INVALID_VALUE);
    context.glDrawArraysIndirect(GL.TRIANGLES, 0);
    assert.equal(context.glGetError(), GL.INVALID_OPERATION, 'no command in the spare bytes');
    context.glBufferDataARB(target, 72, null, GL.DYNAMIC_DRAW);
    context.glBufferSubDataARB(target, 70, 2, 0x100);
    assert.deepEqual([...context.glGetBufferSubDataARB(target, 68, 4)], [0, 0, 9, 9]);
    assert.equal(asked, 1);
    context.glDeleteBuffersARB([1]);
});

test('a store made anew at about its size keeps its room, holds what was given or zero, and a '
    + 'larger one asks the cache', ()=>{
    let asked = 0;
    const rooms = createScratches((key, length)=>{
        asked++;
        return roomy.api.hold(key, length);
    });
    const gl = /** @type {any} */ (createGlContext({ run: glRun, holds: rooms.hold }));
    gl.attach({ width: 8, height: 8, doubleBuffered: false, depthBits: 24 });
    const [name] = gl.glGenBuffersARB(1);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 4000, new Uint8Array(4000).fill(9), GL.STATIC_DRAW);
    const read = (/** @type {number} */ size)=>Uint8Array.from(
        gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0, size));
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 3000, Uint8Array.from({ length: 3000 }, (_, i)=>i),
        GL.STATIC_DRAW);
    assert.equal(asked, 1, 'the same room');
    assert.deepEqual(read(3000), Uint8Array.from({ length: 3000 }, (_, i)=>i));
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 2500, null, GL.STATIC_DRAW);
    assert.equal(asked, 1);
    assert.ok(read(2500).every(byte=>byte === 0), 'a store given no data is zero, as before');
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 8000, null, GL.STATIC_DRAW);
    const small = new Uint8Array(100).fill(7);
    for (let turn = 0; turn < 8; turn++)
    {
        gl.glBufferDataARB(GL.ARRAY_BUFFER, 100, small, GL.STATIC_DRAW);
        assert.deepEqual(read(100), small);
        gl.glBufferDataARB(GL.ARRAY_BUFFER, 8000, null, GL.STATIC_DRAW);
        assert.ok(read(8000).every(byte=>byte === 0));
        gl.glBufferDataARB(GL.ARRAY_BUFFER, 0, null, GL.STATIC_DRAW);
        assert.equal(gl.glGetBufferParameterivARB(GL.ARRAY_BUFFER, GL.BUFFER_SIZE)[0], 0);
        gl.glBufferDataARB(GL.ARRAY_BUFFER, 8000, null, GL.STATIC_DRAW);
    }
    assert.equal(asked, 2, 'one growth covers alternating sizes');
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 100, null, GL.STATIC_DRAW);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 50, null, GL.STATIC_DRAW);
    assert.equal(asked, 3, 'two small stores give back the large room');
    gl.glDeleteBuffersARB([name]);
    rooms.releaseAll();
});

test('a stream defined small between its large stores asks the cache for no room after its first'
    + ' frame', ()=>{
    const rooms = createScratches(freshSpace('scratch').hold);
    const root = createOpenglRoot({ run: glRun, holds: rooms.hold });
    const gl = /** @type {any} */ (root.CreateContext({}));
    gl.attach({ width: 8, height: 8, doubleBuffered: true, depthBits: 24 });
    const target = GL.ARRAY_BUFFER;
    gl.glBindBufferARB(target, 1);
    let first = 0;
    for (let frame = 0; frame < 5; frame++)
    {
        root.Swap(gl);
        for (const size of [8192, 0, 32, 16, 4])
        {
            gl.glBufferDataARB(target, size, null, GL.DYNAMIC_DRAW);
            assert.equal(gl.glGetBufferParameterivARB(target, GL.BUFFER_SIZE)[0], size);
            assert.deepEqual([...gl.glGetBufferSubDataARB(target, 0, Math.min(size, 4))],
                new Array(Math.min(size, 4)).fill(0), 'what the store before held is not seen');
            size > 0 && gl.glBufferSubDataARB(target, 0, 4, Uint8Array.of(1, 2, 3, 4));
        }
        const { taken } = rooms.figures().spare;
        const all = Object.values(taken).reduce((sum, count)=>sum + count, 0);
        first ||= all;
        assert.equal(all, first);
    }
    assert.ok(first > 0);
    gl.glDeleteBuffersARB([1]);
    root.close();
    rooms.releaseAll();
});
