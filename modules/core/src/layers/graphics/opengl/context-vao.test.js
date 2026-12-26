/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Vertex array objects against OpenGL 3.0 section 2.10 and table 6.6/6.7:
 * what an object holds, what stays the context's, and the object model.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ARRAY_SHAPES } from './attributes.js';
import { GL } from './constants.js';
import { createGlContext } from './context.js';
import { roomy } from '../../cache/testing.fixture.js';
import { glRun } from './run.fixture.js';

/** @returns {any} */
function fixture(){
    const context = createGlContext({ run: glRun, holds: roomy.api.hold, });
    context.attach({ width: 16, height: 16, doubleBuffered: true, depthBits: 24 });
    return context;
}

test('a vertex array object is a name until it is bound, and only a generated name binds', ()=>{
    const gl = fixture();
    const [a, b] = gl.glGenVertexArrays(2);
    assert.deepEqual([a, b], [1, 2]);
    assert.equal(gl.glIsVertexArray(a), GL.FALSE, 'generated, not yet an object');
    gl.glBindVertexArray(a);
    assert.equal(gl.glIsVertexArray(a), GL.TRUE);
    assert.deepEqual(gl.glGetIntegerv(GL.VERTEX_ARRAY_BINDING), [a]);
    gl.glBindVertexArray(7);
    assert.equal(gl.glGetError(), GL.INVALID_OPERATION, 'a name never generated');
    assert.deepEqual(gl.glGetIntegerv(GL.VERTEX_ARRAY_BINDING), [a]);
    assert.equal(gl.glIsVertexArray(0), GL.FALSE);
    assert.deepEqual(gl.glGenVertexArrays(1), [3], 'a generated name is not handed out again');
});

test('the arrays, their enables and the element array binding are the object\'s; the array'
    + ' buffer binding and the client-active unit are the context\'s', ()=>{
    const gl = fixture();
    const [vao] = gl.glGenVertexArrays(1);
    const [elements, vertices] = gl.glGenBuffersARB(2);
    gl.glBindVertexArray(vao);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, vertices);
    gl.glVertexPointer(3, GL.FLOAT, 12, 0x40);
    gl.glEnableClientState(GL.VERTEX_ARRAY);
    gl.glBindBufferARB(GL.ELEMENT_ARRAY_BUFFER, elements);
    gl.glVertexAttribPointerARB(6, 2, GL.FLOAT, 0, 8, 0x80);
    gl.glEnableVertexAttribArrayARB(6);
    gl.glClientActiveTextureARB(GL.TEXTURE1);

    gl.glBindVertexArray(0);
    assert.deepEqual(gl.glGetIntegerv(GL.VERTEX_ARRAY), [0], 'the default object\'s enable');
    assert.deepEqual(gl.glGetIntegerv(GL.VERTEX_ARRAY_SIZE), [4]);
    assert.deepEqual(gl.glGetIntegerv(GL.ELEMENT_ARRAY_BUFFER_BINDING), [0]);
    assert.deepEqual(gl.glGetVertexAttribfvARB(6, GL.VERTEX_ATTRIB_ARRAY_ENABLED_ARB), [0]);
    assert.deepEqual(gl.glGetIntegerv(GL.ARRAY_BUFFER_BINDING), [vertices],
        'the array buffer binding stays');
    assert.deepEqual(gl.glGetIntegerv(GL.CLIENT_ACTIVE_TEXTURE), [GL.TEXTURE1]);

    gl.glBindVertexArray(vao);
    assert.deepEqual(gl.glGetIntegerv(GL.VERTEX_ARRAY), [1], 'the object kept its own');
    assert.deepEqual(gl.glGetIntegerv(GL.VERTEX_ARRAY_SIZE), [3]);
    assert.deepEqual(gl.glGetIntegerv(GL.VERTEX_ARRAY_STRIDE), [12]);
    assert.deepEqual(gl.glGetPointerv(GL.VERTEX_ARRAY_POINTER), [0x40]);
    assert.deepEqual(gl.glGetIntegerv(GL.VERTEX_ARRAY_BUFFER_BINDING), [vertices]);
    assert.deepEqual(gl.glGetIntegerv(GL.ELEMENT_ARRAY_BUFFER_BINDING), [elements]);
    assert.deepEqual(gl.glGetVertexAttribfvARB(6, GL.VERTEX_ATTRIB_ARRAY_ENABLED_ARB), [1]);
    assert.deepEqual(gl.glGetVertexAttribfvARB(6, GL.VERTEX_ATTRIB_ARRAY_SIZE_ARB), [2]);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
});

test('a new object starts from the initial state, not the one bound before', ()=>{
    const gl = fixture();
    gl.glEnableClientState(GL.COLOR_ARRAY);
    gl.glColorPointer(3, GL.UNSIGNED_BYTE, 0, 0x10);
    const [vao] = gl.glGenVertexArrays(1);
    gl.glBindVertexArray(vao);
    assert.deepEqual(gl.glGetIntegerv(GL.COLOR_ARRAY), [0]);
    assert.deepEqual(gl.glGetIntegerv(GL.COLOR_ARRAY_SIZE), [4]);
    gl.glBindVertexArray(0);
    assert.deepEqual(gl.glGetIntegerv(GL.COLOR_ARRAY), [1], 'the default object kept its own');
    assert.deepEqual(gl.glGetIntegerv(GL.COLOR_ARRAY_SIZE), [3]);
});

test('deleting the bound object leaves the default one bound', ()=>{
    const gl = fixture();
    gl.glEnableClientState(GL.NORMAL_ARRAY);
    const [vao] = gl.glGenVertexArrays(1);
    gl.glBindVertexArray(vao);
    gl.glDeleteVertexArrays([vao, 0, 55]);
    assert.equal(gl.glGetError(), GL.NO_ERROR, 'zero and unknown names are ignored');
    assert.deepEqual(gl.glGetIntegerv(GL.VERTEX_ARRAY_BINDING), [0]);
    assert.deepEqual(gl.glGetIntegerv(GL.NORMAL_ARRAY), [1], 'the default object\'s state');
    assert.equal(gl.glIsVertexArray(vao), GL.FALSE);
    gl.glBindVertexArray(vao);
    assert.equal(gl.glGetError(), GL.INVALID_OPERATION, 'a deleted name no longer binds');
});

test('half float arrays (3.0, GL_ARB_half_float_vertex) are taken by the pointer calls that'
    + ' name them, an object of the vertex array they are set in', ()=>{
    const gl = fixture();
    const [vertices] = gl.glGenBuffersARB(1);
    const [vao] = gl.glGenVertexArrays(1);
    gl.glBindVertexArray(vao);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, vertices);
    gl.glVertexAttribPointerARB(1, 4, GL.HALF_FLOAT, 0, 32, 8);
    gl.glVertexPointer(2, GL.HALF_FLOAT, 0, 0x10);
    gl.glTexCoordPointer(2, GL.HALF_FLOAT, 0, 0x20);
    gl.glNormalPointer(GL.HALF_FLOAT, 0, 0x30);
    gl.glColorPointer(4, GL.HALF_FLOAT, 0, 0x40);
    gl.glFogCoordPointerEXT(GL.HALF_FLOAT, 0, 0x50);
    gl.glSecondaryColorPointerEXT(3, GL.HALF_FLOAT, 0, 0x60);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    gl.glBindVertexArray(0);
    gl.glBindVertexArray(vao);
    assert.deepEqual(gl.glGetVertexAttribfvARB(1, GL.VERTEX_ATTRIB_ARRAY_TYPE_ARB),
        [GL.HALF_FLOAT]);
    assert.deepEqual(gl.glGetIntegerv(GL.VERTEX_ARRAY_TYPE), [GL.HALF_FLOAT]);
    assert.deepEqual(gl.glGetIntegerv(GL.TEXTURE_COORD_ARRAY_TYPE), [GL.HALF_FLOAT]);
    gl.glVertexAttribIPointer(2, 4, GL.HALF_FLOAT, 0, 0);
    assert.equal(gl.glGetError(), GL.INVALID_ENUM, 'not an integer type');
});

test('each array\'s size, type, stride and buffer come back with a client pop and with the vertex'
    + ' array object they were set in', ()=>{
    const gl = fixture();
    const shapes = ()=>ARRAY_SHAPES.map(query=>[query, ...gl.glGetIntegerv(query)]);
    /** @param {number} buffer @param {number} type @param {number} stride @param {number} more */
    const point = (buffer, type, stride, more)=>{
        gl.glBindBufferARB(GL.ARRAY_BUFFER, buffer);
        gl.glVertexPointer(2 + more, type, stride, 0);
        gl.glNormalPointer(type, stride, 0);
        gl.glColorPointer(3 + more, type, stride, 0);
        gl.glIndexPointer(type, stride, 0);
        gl.glTexCoordPointer(1 + more, type, stride, 0);
        gl.glEdgeFlagPointer(stride, 0);
        gl.glSecondaryColorPointerEXT(3, type, stride, 0);
        gl.glFogCoordPointerEXT(more ? GL.FLOAT : GL.DOUBLE, stride, 0);
    };
    const plain = shapes();
    point(1, GL.DOUBLE, 40, 0);
    const first = shapes();
    first.forEach(([query, value], k)=>assert.ok(value !== plain[k][1]
        || query === GL.SECONDARY_COLOR_ARRAY_SIZE || query === GL.COLOR_ARRAY_SIZE,
    `0x${query.toString(16)} is set`));
    gl.glPushClientAttrib(GL.CLIENT_VERTEX_ARRAY_BIT);
    point(2, GL.FLOAT, 24, 1);
    const second = shapes();
    assert.notDeepEqual(second, first);
    gl.glPopClientAttrib();
    assert.deepEqual(shapes(), first);
    const [object] = gl.glGenVertexArrays(1);
    gl.glBindVertexArray(object);
    point(2, GL.FLOAT, 24, 1);
    gl.glBindVertexArray(0);
    assert.deepEqual(shapes(), first);
    gl.glBindVertexArray(object);
    assert.deepEqual(shapes(), second);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
});
