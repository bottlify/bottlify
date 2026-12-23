/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Framebuffer and renderbuffer objects against GL_ARB_framebuffer_object
 * (OpenGL 3.0's section 4.4) and GL_EXT_framebuffer_object: binding,
 * attaching, completeness, the queries, and the state that is the
 * framebuffer's own. What a draw into one gives the device is `gpu-fbo.test.js`'s.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { createGlContext } from './context.js';
import { roomy } from '../../cache/testing.fixture.js';
import { glRun } from './run.fixture.js';

/** @returns {any} */
function fixture(){
    const context = createGlContext({ run: glRun, holds: roomy.api.hold, });
    context.attach({ width: 64, height: 32, doubleBuffered: true, depthBits: 24 });
    return context;
}

/** A texture with a 32x16 level 0 and no data, bound to unit 0. @param {any} gl */
function texture(gl, width = 32, height = 16){
    const [name] = gl.glGenTextures(1);
    gl.glBindTexture(GL.TEXTURE_2D, name);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, width, height, 0, GL.RGBA, GL.UNSIGNED_BYTE, null);
    return name;
}

test('a framebuffer name binds once generated; the EXT spelling makes one on the bind', ()=>{
    const gl = fixture();
    gl.bindFramebuffer(GL.FRAMEBUFFER, 7, false);
    assert.equal(gl.glGetError(), GL.INVALID_OPERATION, 'ARB: not generated');
    gl.bindFramebuffer(GL.FRAMEBUFFER, 7, true);
    assert.equal(gl.glGetError(), GL.NO_ERROR, 'EXT: made on the bind');
    assert.equal(gl.glIsFramebuffer(7), GL.TRUE);
    const [name] = gl.glGenFramebuffers(1);
    assert.equal(gl.glIsFramebuffer(name), GL.FALSE, 'a generated name is not yet one');
    gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, name, false);
    assert.deepEqual(gl.glGetIntegerv(GL.FRAMEBUFFER_BINDING), [name]);
    assert.deepEqual(gl.glGetIntegerv(GL.READ_FRAMEBUFFER_BINDING), [7],
        'the draw binding alone moved');
    gl.bindFramebuffer(0x1234, 0, false);
    assert.equal(gl.glGetError(), GL.INVALID_ENUM);
    gl.glDeleteFramebuffers([name, 7]);
    assert.deepEqual(gl.glGetIntegerv(GL.FRAMEBUFFER_BINDING), [0], 'deleting unbinds');
    assert.deepEqual(gl.glGetIntegerv(GL.READ_FRAMEBUFFER_BINDING), [0]);
});

test('completeness is the specification\'s, and this renderer\'s limits are'
    + ' GL_FRAMEBUFFER_UNSUPPORTED', ()=>{
    const gl = fixture();
    assert.equal(gl.glCheckFramebufferStatus(GL.FRAMEBUFFER), GL.FRAMEBUFFER_COMPLETE,
        'the window is complete');
    const [fbo] = gl.glGenFramebuffers(1);
    gl.bindFramebuffer(GL.FRAMEBUFFER, fbo, false);
    assert.equal(gl.glCheckFramebufferStatus(GL.FRAMEBUFFER),
        GL.FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT);
    const colour = texture(gl);
    gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, colour, 0);
    assert.equal(gl.glCheckFramebufferStatus(GL.FRAMEBUFFER), GL.FRAMEBUFFER_COMPLETE);

    const [rb] = gl.glGenRenderbuffers(1);
    gl.bindRenderbuffer(GL.RENDERBUFFER, rb, false);
    gl.glFramebufferRenderbuffer(GL.FRAMEBUFFER, GL.DEPTH_ATTACHMENT, GL.RENDERBUFFER, rb);
    assert.equal(gl.glCheckFramebufferStatus(GL.FRAMEBUFFER),
        GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT, 'a renderbuffer without storage');
    gl.glRenderbufferStorageMultisample(GL.RENDERBUFFER, 0, GL.DEPTH_COMPONENT24, 32, 16);
    assert.equal(gl.glCheckFramebufferStatus(GL.FRAMEBUFFER), GL.FRAMEBUFFER_COMPLETE);
    gl.glRenderbufferStorageMultisample(GL.RENDERBUFFER, 0, GL.DEPTH_COMPONENT24, 64, 16);
    assert.equal(gl.glCheckFramebufferStatus(GL.FRAMEBUFFER), GL.FRAMEBUFFER_UNSUPPORTED,
        'attachments of different sizes: a WebGPU pass is one size');

    gl.glRenderbufferStorageMultisample(GL.RENDERBUFFER, 0, GL.RGBA8, 32, 16);
    assert.equal(gl.glCheckFramebufferStatus(GL.FRAMEBUFFER),
        GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT, 'colour where depth is wanted');
    gl.glFramebufferRenderbuffer(GL.FRAMEBUFFER, GL.DEPTH_ATTACHMENT, GL.RENDERBUFFER, 0);

    gl.glDrawBuffers([GL.COLOR_ATTACHMENT0, GL.COLOR_ATTACHMENT0 + 1]);
    assert.equal(gl.glCheckFramebufferStatus(GL.FRAMEBUFFER),
        GL.FRAMEBUFFER_INCOMPLETE_DRAW_BUFFER, 'a draw buffer with nothing attached');
    gl.glDrawBuffers([GL.COLOR_ATTACHMENT0]);
    assert.equal(gl.glCheckFramebufferStatus(GL.FRAMEBUFFER), GL.FRAMEBUFFER_COMPLETE);
});

test('drawing into an incomplete framebuffer is GL_INVALID_FRAMEBUFFER_OPERATION', ()=>{
    const gl = fixture();
    const [fbo] = gl.glGenFramebuffers(1);
    gl.bindFramebuffer(GL.FRAMEBUFFER, fbo, false);
    gl.glClear(GL.COLOR_BUFFER_BIT);
    assert.equal(gl.glGetError(), GL.INVALID_FRAMEBUFFER_OPERATION);
    gl.glBegin(GL.TRIANGLES);
    gl.glVertex2f(0, 0);
    gl.glVertex2f(1, 0);
    gl.glVertex2f(0, 1);
    gl.glEnd();
    assert.equal(gl.glGetError(), GL.INVALID_FRAMEBUFFER_OPERATION);
});

test('attachments: a texture of the target named, a level in range, and what they answer',
    ()=>{
        const gl = fixture();
        const [fbo] = gl.glGenFramebuffers(1);
        gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, 1, 0);
        assert.equal(gl.glGetError(), GL.INVALID_OPERATION, 'no framebuffer bound');
        gl.bindFramebuffer(GL.FRAMEBUFFER, fbo, false);
        const colour = texture(gl);
        gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_CUBE_MAP_POSITIVE_X,
            colour, 0);
        assert.equal(gl.glGetError(), GL.INVALID_OPERATION, 'a 2D texture is not a cube face');
        gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, colour, 40);
        assert.equal(gl.glGetError(), GL.INVALID_VALUE);
        gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0 + 9, GL.TEXTURE_2D, colour, 0);
        assert.equal(gl.glGetError(), GL.INVALID_ENUM);
        gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, colour, 0);
        const query = (/** @type {number} */ pname)=>
            gl.glGetFramebufferAttachmentParameteriv(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, pname);
        assert.deepEqual(query(GL.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE), [GL.TEXTURE]);
        assert.deepEqual(query(GL.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME), [colour]);
        assert.deepEqual(query(GL.FRAMEBUFFER_ATTACHMENT_TEXTURE_LEVEL), [0]);
        assert.deepEqual(query(GL.FRAMEBUFFER_ATTACHMENT_RED_SIZE), [8]);
        assert.deepEqual(gl.glGetFramebufferAttachmentParameteriv(GL.FRAMEBUFFER,
            GL.DEPTH_ATTACHMENT, GL.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE), [GL.NONE]);
        // Deleting the texture detaches it from the framebuffer bound.
        gl.glDeleteTextures([colour]);
        assert.deepEqual(query(GL.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE), [GL.NONE]);
    });

test('a renderbuffer\'s storage and its queries; DEPTH_STENCIL attaches to both points', ()=>{
    const gl = fixture();
    const [rb] = gl.glGenRenderbuffers(1);
    gl.glRenderbufferStorageMultisample(GL.RENDERBUFFER, 0, GL.RGBA8, 4, 4);
    assert.equal(gl.glGetError(), GL.INVALID_OPERATION, 'none bound');
    gl.bindRenderbuffer(GL.RENDERBUFFER, 99, false);
    assert.equal(gl.glGetError(), GL.INVALID_OPERATION, 'ARB: not generated');
    gl.bindRenderbuffer(GL.RENDERBUFFER, rb, false);
    gl.glRenderbufferStorageMultisample(GL.RENDERBUFFER, 0, 0x1234, 4, 4);
    assert.equal(gl.glGetError(), GL.INVALID_ENUM);
    gl.glRenderbufferStorageMultisample(GL.RENDERBUFFER, 0, GL.DEPTH24_STENCIL8, 8193, 4);
    assert.equal(gl.glGetError(), GL.INVALID_VALUE, 'past GL_MAX_RENDERBUFFER_SIZE');
    gl.glRenderbufferStorageMultisample(GL.RENDERBUFFER, 0, GL.DEPTH24_STENCIL8, 16, 8);
    const query = (/** @type {number} */ pname)=>
        gl.glGetRenderbufferParameteriv(GL.RENDERBUFFER, pname);
    assert.deepEqual([query(GL.RENDERBUFFER_WIDTH), query(GL.RENDERBUFFER_HEIGHT),
        query(GL.RENDERBUFFER_INTERNAL_FORMAT), query(GL.RENDERBUFFER_DEPTH_SIZE),
        query(GL.RENDERBUFFER_STENCIL_SIZE), query(GL.RENDERBUFFER_RED_SIZE)],
    [[16], [8], [GL.DEPTH24_STENCIL8], [24], [8], [0]]);
    const [fbo] = gl.glGenFramebuffers(1);
    gl.bindFramebuffer(GL.FRAMEBUFFER, fbo, false);
    gl.glFramebufferRenderbuffer(GL.FRAMEBUFFER, GL.DEPTH_STENCIL_ATTACHMENT, GL.RENDERBUFFER, rb);
    for (const point of [GL.DEPTH_ATTACHMENT, GL.STENCIL_ATTACHMENT])
    {
        assert.deepEqual(gl.glGetFramebufferAttachmentParameteriv(GL.FRAMEBUFFER, point,
            GL.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME), [rb]);
    }
    gl.glDeleteRenderbuffers([rb]);
    assert.deepEqual(gl.glGetIntegerv(GL.RENDERBUFFER_BINDING), [0]);
    assert.deepEqual(gl.glGetFramebufferAttachmentParameteriv(GL.FRAMEBUFFER,
        GL.DEPTH_ATTACHMENT, GL.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE), [GL.NONE],
    'deleting detaches it from the framebuffer bound');
});

test('the draw and read buffers are the framebuffer\'s own', ()=>{
    const gl = fixture();
    assert.deepEqual(gl.glGetIntegerv(GL.DRAW_BUFFER0), [GL.BACK]);
    const [fbo] = gl.glGenFramebuffers(1);
    gl.bindFramebuffer(GL.FRAMEBUFFER, fbo, false);
    assert.deepEqual(gl.glGetIntegerv(GL.DRAW_BUFFER0), [GL.COLOR_ATTACHMENT0]);
    assert.deepEqual(gl.glGetIntegerv(GL.READ_BUFFER), [GL.COLOR_ATTACHMENT0]);
    gl.glDrawBuffer(GL.BACK);
    assert.equal(gl.glGetError(), GL.INVALID_OPERATION, 'a framebuffer object has no back buffer');
    gl.glDrawBuffers([GL.COLOR_ATTACHMENT0 + 1, GL.NONE, GL.COLOR_ATTACHMENT0]);
    assert.deepEqual([GL.DRAW_BUFFER0, GL.DRAW_BUFFER1, GL.DRAW_BUFFER2, GL.DRAW_BUFFER3]
        .map(q=>gl.glGetIntegerv(q)[0]),
    [GL.COLOR_ATTACHMENT0 + 1, GL.NONE, GL.COLOR_ATTACHMENT0, GL.NONE]);
    gl.glDrawBuffers([GL.COLOR_ATTACHMENT0, GL.COLOR_ATTACHMENT0]);
    assert.equal(gl.glGetError(), GL.INVALID_OPERATION, 'one attachment twice');
    gl.glReadBuffer(GL.COLOR_ATTACHMENT0 + 2);
    assert.deepEqual(gl.glGetIntegerv(GL.READ_BUFFER), [GL.COLOR_ATTACHMENT0 + 2]);
    gl.bindFramebuffer(GL.FRAMEBUFFER, 0, false);
    assert.deepEqual(gl.glGetIntegerv(GL.DRAW_BUFFER0), [GL.BACK], 'the window\'s are its own');
    assert.deepEqual(gl.glGetIntegerv(GL.READ_BUFFER), [GL.BACK]);
});

test('glGenerateMipmap makes the levels the base level\'s size calls for', ()=>{
    const gl = fixture();
    const name = texture(gl, 8, 4);
    gl.glGenerateMipmap(GL.TEXTURE_2D);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    const sizes = [0, 1, 2, 3].map(level=>[
        gl.glGetTexLevelParameteriv(GL.TEXTURE_2D, level, GL.TEXTURE_WIDTH)[0],
        gl.glGetTexLevelParameteriv(GL.TEXTURE_2D, level, GL.TEXTURE_HEIGHT)[0]]);
    assert.deepEqual(sizes, [[8, 4], [4, 2], [2, 1], [1, 1]]);
    assert.ok(name > 0);
    // 3.0 section 3.8.8 takes 1D, 2D, 3D, the arrays and cube maps; a
    // rectangle has no mipmaps.
    gl.glGenerateMipmap(GL.TEXTURE_1D);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    gl.glGenerateMipmap(GL.TEXTURE_RECTANGLE);
    assert.equal(gl.glGetError(), GL.INVALID_ENUM);
});

test('glBlitFramebuffer\'s arguments are checked before anything moves', ()=>{
    const gl = fixture();
    gl.glBlitFramebuffer(0, 0, 1, 1, 0, 0, 1, 1, 0x80000000, GL.NEAREST);
    assert.equal(gl.glGetError(), GL.INVALID_VALUE);
    gl.glBlitFramebuffer(0, 0, 1, 1, 0, 0, 1, 1, GL.COLOR_BUFFER_BIT, 0x1234);
    assert.equal(gl.glGetError(), GL.INVALID_ENUM);
    gl.glBlitFramebuffer(0, 0, 1, 1, 0, 0, 1, 1, GL.DEPTH_BUFFER_BIT, GL.LINEAR);
    assert.equal(gl.glGetError(), GL.INVALID_OPERATION, 'depth is not filtered');
    const [fbo] = gl.glGenFramebuffers(1);
    gl.bindFramebuffer(GL.READ_FRAMEBUFFER, fbo, false);
    gl.glBlitFramebuffer(0, 0, 1, 1, 0, 0, 1, 1, GL.COLOR_BUFFER_BIT, GL.NEAREST);
    assert.equal(gl.glGetError(), GL.INVALID_FRAMEBUFFER_OPERATION, 'an incomplete read');
});

test('framebuffers are the share group\'s, under either spelling (Wine\'s opengl32'
    + ' test_sharelists)', ()=>{
    const first = fixture();
    const second = fixture();
    const third = fixture();
    first.bindFramebuffer(GL.DRAW_FRAMEBUFFER, 1, true);
    assert.equal(first.glGetError(), GL.NO_ERROR, 'the EXT spelling binds the draw target too');
    assert.equal(first.glIsFramebuffer(1), GL.TRUE);
    assert.equal(first.shareGroup.used, true, 'and the group has held an object');
    second.shareLists(first);
    assert.equal(second.glIsFramebuffer(1), GL.TRUE, 'seen where the group is shared');
    assert.equal(third.glIsFramebuffer(1), GL.FALSE, 'and nowhere else');
    second.glDeleteFramebuffers([1]);
    assert.equal(first.glIsFramebuffer(1), GL.FALSE, 'deleted for every context of it');
});

test('a framebuffer object without attachments is complete once it has a default size', ()=>{
    const gl = fixture();
    const [fbo] = gl.glCreateFramebuffers(1);
    assert.equal(gl.glIsFramebuffer(fbo), GL.TRUE, 'created, an object before any bind');
    gl.bindFramebuffer(GL.FRAMEBUFFER, fbo, false);
    assert.equal(gl.glCheckFramebufferStatus(GL.FRAMEBUFFER),
        GL.FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT);
    const bound = gl.framebufferBoundTo(GL.FRAMEBUFFER);
    gl.framebufferParameter('glFramebufferParameteri', bound, GL.FRAMEBUFFER_DEFAULT_WIDTH, 64);
    assert.equal(gl.glCheckFramebufferStatus(GL.FRAMEBUFFER),
        GL.FRAMEBUFFER_INCOMPLETE_MISSING_ATTACHMENT, 'a width alone is not a size');
    gl.framebufferParameter('glFramebufferParameteri', bound, GL.FRAMEBUFFER_DEFAULT_HEIGHT, 32);
    assert.equal(gl.glCheckFramebufferStatus(GL.FRAMEBUFFER), GL.FRAMEBUFFER_COMPLETE);
    assert.deepEqual(gl.side.drawTarget(), { fbo: bound, width: 64, height: 32 });
    assert.deepEqual(gl.getFramebufferParameter('glGetFramebufferParameteriv', bound,
        GL.FRAMEBUFFER_DEFAULT_HEIGHT), [32]);
    gl.framebufferParameter('glFramebufferParameteri', bound,
        GL.FRAMEBUFFER_DEFAULT_FIXED_SAMPLE_LOCATIONS, 7);
    assert.deepEqual(gl.getFramebufferParameter('glGetFramebufferParameteriv', bound,
        GL.FRAMEBUFFER_DEFAULT_FIXED_SAMPLE_LOCATIONS), [GL.TRUE]);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
});

test('the framebuffer parameters\' errors, as 4.5 section 9.2.1 lists them', ()=>{
    const gl = fixture();
    /** @param {number} expected @param {string} why */
    const error = (expected, why)=>assert.equal(gl.glGetError(), expected, why);
    const defaultOne = gl.framebufferBoundTo(GL.FRAMEBUFFER);
    assert.equal(defaultOne, null);
    gl.framebufferParameter('glFramebufferParameteri', undefined, GL.FRAMEBUFFER_DEFAULT_WIDTH, 1);
    error(GL.INVALID_ENUM, 'no such target');
    gl.framebufferParameter('glNamedFramebufferParameteri', undefined,
        GL.FRAMEBUFFER_DEFAULT_WIDTH, 1);
    error(GL.INVALID_OPERATION, 'no such object');
    gl.framebufferParameter('glFramebufferParameteri', null, GL.FRAMEBUFFER_DEFAULT_WIDTH, 1);
    error(GL.INVALID_OPERATION, 'the default framebuffer has no defaults');
    const [fbo] = gl.glCreateFramebuffers(1);
    const made = gl.framebufferNamed(fbo);
    gl.framebufferParameter('glNamedFramebufferParameteri', made, GL.DRAW_BUFFER, 1);
    error(GL.INVALID_ENUM, 'not a parameter');
    gl.framebufferParameter('glNamedFramebufferParameteri', made, GL.FRAMEBUFFER_DEFAULT_WIDTH,
        8193);
    error(GL.INVALID_VALUE, 'past the largest');
    gl.framebufferParameter('glNamedFramebufferParameteri', made, GL.FRAMEBUFFER_DEFAULT_SAMPLES,
        -1);
    error(GL.INVALID_VALUE, 'negative');
    assert.equal(gl.getFramebufferParameter('glGetFramebufferParameteriv', defaultOne,
        GL.FRAMEBUFFER_DEFAULT_WIDTH), null);
    error(GL.INVALID_OPERATION, 'the default framebuffer\'s defaults');
    assert.equal(gl.getFramebufferParameter('glGetFramebufferParameteriv', defaultOne,
        GL.DRAW_BUFFER), null);
    error(GL.INVALID_ENUM, 'only the EXT_direct_state_access query reads draw buffers');
    assert.equal(gl.getFramebufferParameter('glGetNamedFramebufferParameteriv', undefined,
        GL.STEREO), null);
    error(GL.INVALID_OPERATION, 'no such object, by name');
    assert.equal(gl.getFramebufferParameter('glGetFramebufferParameteriv', undefined,
        GL.STEREO), null);
    error(GL.INVALID_ENUM, 'no such target');
});

test('what a framebuffer says of itself: the window double-buffered, an object not, neither in '
    + 'stereo, and the draw and read buffers through EXT_direct_state_access', ()=>{
    const gl = fixture();
    /** @param {any} fbo @param {number} pname */
    const ask = (fbo, pname)=>gl.getFramebufferParameter('glGetFramebufferParameteriv', fbo,
        pname)?.[0];
    assert.equal(ask(null, GL.DOUBLEBUFFER), GL.TRUE);
    assert.equal(ask(null, GL.STEREO), GL.FALSE);
    assert.equal(ask(null, GL.SAMPLES), 0);
    assert.equal(ask(null, GL.IMPLEMENTATION_COLOR_READ_FORMAT), GL.RGBA);
    assert.deepEqual(gl.glGetFramebufferParameterivEXT(0, GL.DRAW_BUFFER), [GL.BACK]);
    assert.deepEqual(gl.glGetFramebufferParameterivEXT(0, GL.READ_BUFFER), [GL.BACK]);
    const [fbo] = gl.glCreateFramebuffers(1);
    gl.bindFramebuffer(GL.FRAMEBUFFER, fbo, false);
    assert.equal(ask(gl.framebufferBoundTo(GL.FRAMEBUFFER), GL.DOUBLEBUFFER), GL.FALSE);
    assert.deepEqual(gl.glGetFramebufferParameterivEXT(fbo, GL.DRAW_BUFFER),
        [GL.COLOR_ATTACHMENT0]);
    assert.deepEqual(gl.glGetFramebufferParameterivEXT(fbo, GL.READ_BUFFER),
        [GL.COLOR_ATTACHMENT0]);
    // The window's, while an object is bound.
    assert.deepEqual(gl.glGetFramebufferParameterivEXT(0, GL.READ_BUFFER), [GL.BACK]);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.equal(gl.glGetFramebufferParameterivEXT(0, GL.STEREO), null);
    assert.equal(gl.glGetError(), GL.INVALID_ENUM);
    assert.equal(gl.glGetFramebufferParameterivEXT(99, GL.DRAW_BUFFER), null);
    assert.equal(gl.glGetError(), GL.INVALID_OPERATION);
    const [a, b] = gl.glCreateRenderbuffers(2);
    assert.equal(gl.glIsRenderbuffer(a), GL.TRUE);
    assert.equal(gl.glIsRenderbuffer(b), GL.TRUE);
});

test('the default framebuffer\'s buffers answer as the pixel format has them', ()=>{
    // SDL reads its window's sizes back so -- GL_BACK_LEFT's red size on the
    // default framebuffer -- and took the error for a format without colour.
    const gl = fixture();
    /** @param {number} attachment @param {number} pname */
    const query = (attachment, pname)=>
        gl.glGetFramebufferAttachmentParameteriv(GL.FRAMEBUFFER, attachment, pname);
    assert.deepEqual(query(GL.BACK_LEFT, GL.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE),
        [GL.FRAMEBUFFER_DEFAULT]);
    assert.deepEqual([GL.FRAMEBUFFER_ATTACHMENT_RED_SIZE, GL.FRAMEBUFFER_ATTACHMENT_GREEN_SIZE,
        GL.FRAMEBUFFER_ATTACHMENT_BLUE_SIZE, GL.FRAMEBUFFER_ATTACHMENT_ALPHA_SIZE]
        .map(pname=>query(GL.BACK_LEFT, pname)[0]), [8, 8, 8, 8]);
    assert.deepEqual(query(GL.DEPTH, GL.FRAMEBUFFER_ATTACHMENT_DEPTH_SIZE), [24]);
    assert.deepEqual(query(GL.FRONT_LEFT, GL.FRAMEBUFFER_ATTACHMENT_COMPONENT_TYPE),
        [GL.UNSIGNED_NORMALIZED]);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.deepEqual(query(GL.STENCIL, GL.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE), [GL.NONE],
        'a format without stencil');
    assert.equal(query(GL.STENCIL, GL.FRAMEBUFFER_ATTACHMENT_STENCIL_SIZE), null);
    assert.equal(gl.glGetError(), GL.INVALID_OPERATION, 'nothing there to size');
    assert.equal(query(GL.COLOR_ATTACHMENT0, GL.FRAMEBUFFER_ATTACHMENT_RED_SIZE), null);
    assert.equal(gl.glGetError(), GL.INVALID_ENUM, 'an object\'s attachment point is not one');
});

test('a change of draw buffer and polygon state writes the context in place', async()=>{
    const gl = fixture();
    const made = await bytesPerCall(()=>{
        gl.glDrawBuffer(GL.BACK);
        gl.glPolygonMode(GL.FRONT, GL.LINE);
        gl.glPolygonMode(GL.BACK, GL.FILL);
        gl.glShadeModel(GL.SMOOTH);
        gl.glFrontFace(GL.CCW);
    });
    assert.deepEqual(gl.glGetIntegerv(GL.POLYGON_MODE), [GL.LINE, GL.FILL]);
    assert.deepEqual(gl.glGetIntegerv(GL.DRAW_BUFFER0), [GL.BACK]);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.ok(made < 16, `${made} bytes a state change`);
});
