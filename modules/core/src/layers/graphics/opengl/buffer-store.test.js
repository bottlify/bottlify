/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A buffer object's store is memory held in the run's cache, as the driver's
 * memory is the machine's: made by glBufferData and glBufferStorage, let go of
 * when it is made again or the buffer is deleted, and GL_OUT_OF_MEMORY where
 * the cache has no room for it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { roomy } from '../../cache/testing.fixture.js';
import { NoRoom } from '../../cache/scratch.js';
import { portOver } from '../../memory/pointers.fixture.js';

/**
 * A context whose holds are counted, refused while `full` is set.
 *
 * @returns {{ gl: any, live: Map<number, { name: string, length: number }>, losses: string[],
 *     full: { on: boolean } }}
 */
function fixture(){
    /** The holds not let go of yet, by number. */
    const live = new Map();
    let next = 0;
    const full = { on: false };
    /** @type {string[]} */
    const losses = [];
    const gl = createGlContext({
        memory: { guest: portOver(new Uint8Array(0x10000)) },
        divergence: (detail, severity)=>{
            if (severity === 'loss')
            {
                losses.push(detail);
            }
        },
        holds: (name, length)=>{
            if (full.on)
            {
                throw new NoRoom(name, length);
            }
            const held = roomy.api.hold(name, length);
            const number = ++next;
            live.set(number, { name, length });
            return { bytes: held.bytes, release: ()=>{
                assert.ok(live.delete(number), 'let go of once');
                held.release();
            } };
        },
    });
    gl.attach({ width: 8, height: 8, doubleBuffered: false, depthBits: 24 });
    return { gl, live, losses, full };
}

/** @param {any} gl @param {number} target */
const sizeOf = (gl, target)=>gl.glGetBufferParameterivARB(target, GL.BUFFER_SIZE)[0];

test('a buffer\'s store is held in the run\'s cache, made again by glBufferData and let go of '
    + 'when the buffer is deleted', ()=>{
    const { gl, live } = fixture();
    const [name, other] = gl.glGenBuffersARB(2);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 64, Uint8Array.from({ length: 64 }, (_, i)=>i),
        GL.STATIC_DRAW);
    assert.deepEqual([...live.values()], [{ name: 'gl/buffer', length: 64 }]);
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 60, 4)], [60, 61, 62, 63]);
    gl.glBufferSubDataARB(GL.ARRAY_BUFFER, 0, 2, Uint8Array.of(9, 8));
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0, 3)], [9, 8, 2]);
    // Made again: the old store goes, the new one is zeroes where nothing was given.
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 4096, null, GL.DYNAMIC_DRAW);
    assert.deepEqual([...live.values()], [{ name: 'gl/buffer', length: 4096 }]);
    assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 0, 4)], [0, 0, 0, 0]);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, other);
    gl.glBufferStorage(GL.ARRAY_BUFFER, 128, null, GL.DYNAMIC_STORAGE_BIT);
    assert.equal(live.size, 2, 'glBufferStorage holds its store as well');
    gl.glDeleteBuffersARB([name, other]);
    assert.equal(live.size, 0, 'deleted, nothing held');
    assert.equal(gl.glGetError(), GL.NO_ERROR);
});

test('a store the cache has no room for is GL_OUT_OF_MEMORY, said as a loss, the buffer as it '
    + 'was', ()=>{
    const { gl, live, losses, full } = fixture();
    const [name] = gl.glGenBuffersARB(1);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, name);
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 16, Uint8Array.from({ length: 16 }, (_, i)=>i + 1),
        GL.STATIC_DRAW);
    full.on = true;
    for (const call of [
        ()=>gl.glBufferDataARB(GL.ARRAY_BUFFER, 1 << 20, null, GL.STATIC_DRAW),
        ()=>gl.glBufferStorage(GL.ARRAY_BUFFER, 1 << 20, null, 0),
    ])
    {
        call();
        assert.equal(gl.glGetError(), GL.OUT_OF_MEMORY);
        assert.equal(sizeOf(gl, GL.ARRAY_BUFFER), 16);
        assert.deepEqual([...gl.glGetBufferSubDataARB(GL.ARRAY_BUFFER, 14, 2)], [15, 16]);
    }
    assert.equal(losses.length, 2);
    assert.match(losses[0], /glBufferDataARB found no room/);
    assert.match(losses[1], /glBufferStorage found no room/);
    assert.equal(live.size, 1, 'the store it had is still held');
});
