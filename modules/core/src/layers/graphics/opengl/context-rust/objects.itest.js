/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from '../constants.js';
import { SAMPLER_BINDING } from '../context-samplers.js';
import { QUERY } from '../context-queries.js';
import { SYNC, TIMEOUT_IGNORED } from '../context-sync.js';
import { numbers } from './context.fixture.js';
import { HIGH, INPUT, setup } from './objects.fixture.js';

/** @typedef {Awaited<ReturnType<typeof setup>>} Rig */
/** @typedef {ReturnType<Rig['context']>} Side */

const TEX = GL.TEXTURE_2D;
const BOUND = GL.TEXTURE_BINDING_2D;
const ARRAY = GL.ARRAY_BUFFER;
const ELEMENT = GL.ELEMENT_ARRAY_BUFFER;
const FRAME = GL.FRAMEBUFFER;
const RENDER = GL.RENDERBUFFER;
const COLOR = GL.COLOR_ATTACHMENT0;
const OBJECT = GL.FRAMEBUFFER_ATTACHMENT_OBJECT_NAME;
const SAMPLES = QUERY.SAMPLES_PASSED;
const RESULT = QUERY.QUERY_RESULT;

/** @param {Rig} rig @param {Side} a @param {Side} b */
function share(rig, a, b){
    const offset = rig.owner.groupOffset;
    const source = new DataView(a.state.buffer, a.state.byteOffset, a.state.byteLength);
    const target = new DataView(b.state.buffer, b.state.byteOffset, b.state.byteLength);
    const group = source.getUint32(offset, true);
    assert.ok(group > 0);
    assert.notEqual(target.getUint32(offset, true), group);
    assert.equal(a.rust('shareLists', b.id), 1);
    b.ref.shareLists(a.ref);
    assert.equal(source.getUint32(offset, true), group);
    assert.equal(target.getUint32(offset, true), group);
    assert.equal(a.rust('shareLists', b.id), 1);
    assert.equal(a.rust('shareLists', a.id), 0);
    assert.equal(rig.owner.objects.shareLists(a.id, HIGH + b.id), -1);
}

/** @param {Rig} rig */
function namespaces(rig){
    const a = rig.context();
    const b = rig.context();
    const other = rig.context();
    const core = rig.context(1);
    const { call, check, generate, vector, refuse, rust, query } = a;
    const { low, high, root, owner, input, send, actual, expected } = rig;
    const ptr = low + INPUT;
    b.generate('glGenTextures', 2);
    share(rig, a, b);
    share(rig, a, core);
    for (const [lo, hi, room] of [[ptr, high, 7], [ptr, high, HIGH + 8], [ptr + HIGH, high, 8],
        [ptr, HIGH, 8], [-1, -1, 8], [root - 7, 0, 8], [owner.word(b.id) * 4 - 7, 0, 8],
        [owner.word(a.id) * 4 + owner.bytes - 1, 0, 8]])
    {
        refuse('glGenTextures', [2, lo, hi, room], -2);
        refuse('glDeleteTextures', [2, lo, hi, room], -2);
    }
    refuse('glGenLists', [4096], -13);
    refuse('glGenTextures', [HIGH + 1, ptr, high, 4], -2);
    refuse('glDeleteLists', [1, HIGH + 2], -2);
    a.state[0] ^= 1;
    refuse('glBindTexture', [TEX, 7], -1);
    a.state[0] ^= 1;
    refuse('glGenVertexArrays', [257, ptr, high, 1028], -13);
    const [t, u] = generate('glGenTextures', 2);
    assert.equal(t, 1);
    core.call('glBindTexture', [TEX, 99]);
    core.call('glBindBufferARB', [ARRAY, 99]);
    core.call('glNewList', [1, GL.COMPILE]);
    core.call('glCallList', [1]);
    core.call('glBindTexture', [TEX, t]);
    call('glIsTexture', [t]);
    call('glIsTexture', [u]);
    call('glBindTexture', [GL.TEXTURE_1D, t]);
    call('glBindTexture', [TEX, t]);
    call('glPushAttrib', [GL.TEXTURE_BIT]);
    call('glListBase', [31]);
    call('glActiveTextureARB', [GL.TEXTURE0 + 1]);
    call('glBindTexture', [TEX, t]);
    input.setUint32(0, t, true);
    send();
    refuse('glAreTexturesResident', [1, ptr, high, 4, ptr + 3, high, 1], -2);
    assert.equal(rust('glAreTexturesResident', 1, ptr, high, 4, ptr + 4, high, 1),
        a.js.glAreTexturesResident([t]));
    expected[INPUT + 4] = 1;
    assert.deepEqual(actual, expected);
    vector('glDeleteTextures', [0, t, u, t]);
    check(BOUND);
    call('glPopAttrib', []);
    check(BOUND, GL.LIST_BASE);
    call('glIsTexture', [t]);
    core.check(BOUND);
    assert.equal(other.rust('shareLists', a.id), 0);
    const [one, two] = generate('glCreateTextures', TEX, 2);
    assert.equal(one, t);
    generate('glCreateTextures', 5, 1);
    call('glBindTextureUnit', [0, two]);
    check(BOUND);
    vector('glBindTextures', [one, 99, two], [0]);
    check(BOUND);
    const [sampler] = generate('glGenSamplers', 1);
    generate('glCreateSamplers', 2);
    call('glBindSampler', [0, sampler]);
    b.call('glBindSampler', [0, sampler]);
    vector('glBindSamplers', [2, 99, 1], [0]);
    check(SAMPLER_BINDING);
    b.vector('glDeleteSamplers', [sampler, 2]);
    check(SAMPLER_BINDING);
    b.check(SAMPLER_BINDING);
    call('glIsSampler', [sampler]);
    call('glBindSampler', [16, 0]);
    call('glBindSampler', [1, 99]);
    const [v, w] = generate('glGenVertexArrays', 2);
    b.call('glBindVertexArray', [v]);
    call('glIsVertexArray', [v]);
    call('glBindVertexArray', [v]);
    call('glIsVertexArray', [v]);
    const [buffer, spare] = generate('glGenBuffersARB', 2);
    vector('glDeleteBuffersARB', [spare]);
    const [made] = generate('glCreateBuffers', 1);
    assert.equal(made, 3);
    b.call('glIsBufferARB', [made]);
    call('glBindBufferARB', [ARRAY, buffer]);
    call('glBindBufferARB', [ELEMENT, buffer]);
    call('glVertexPointer', [3, GL.FLOAT, 16, 28, 0], 'glVertexPointer',
        [3, GL.FLOAT, 16, 28]);
    call('glEnableClientState', [GL.VERTEX_ARRAY]);
    refuse('glArrayElement', [0, ptr, high, 32], -3);
    check(GL.VERTEX_ARRAY_BUFFER_BINDING);
    query('glGetVertexAttribivARB', [0, GL.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING],
        'glGetVertexAttribfvARB');
    call('glPushClientAttrib', [GL.CLIENT_VERTEX_ARRAY_BIT]);
    call('glBindVertexArray', [w]);
    check(GL.VERTEX_ARRAY, GL.ARRAY_BUFFER_BINDING, GL.ELEMENT_ARRAY_BUFFER_BINDING);
    vector('glDeleteBuffersARB', [buffer]);
    call('glPopClientAttrib', []);
    check(GL.VERTEX_ARRAY_BINDING, GL.ARRAY_BUFFER_BINDING, GL.ELEMENT_ARRAY_BUFFER_BINDING,
        GL.VERTEX_ARRAY_BUFFER_BINDING);
    const [vao] = generate('glCreateVertexArrays', 1);
    call('glVertexArrayElementBuffer', [vao, made]);
    query('glGetVertexArrayiv', [vao, GL.ELEMENT_ARRAY_BUFFER_BINDING], 'getVertexArray');
    call('glBindVertexArray', [v]);
    check(GL.VERTEX_ARRAY_BUFFER_BINDING, GL.ELEMENT_ARRAY_BUFFER_BINDING);
    vector('glDeleteVertexArrays', [v, w, vao]);
    check(GL.VERTEX_ARRAY_BINDING, GL.VERTEX_ARRAY_BUFFER_BINDING);
    call('glBindBufferBase', [GL.UNIFORM_BUFFER, 1, made]);
    call('glBindBufferRange', [GL.UNIFORM_BUFFER, 1, made, 256, 1, 64, 0],
        'glBindBufferRange', [GL.UNIFORM_BUFFER, 1, made, HIGH + 256, 64]);
    query('glGetInteger64i_v', [GL.UNIFORM_BUFFER_START, 1], 'glGetInteger64i_v', 8);
    query('glGetIntegeri_v', [GL.UNIFORM_BUFFER_BINDING, 1]);
    query('glGetFloati_v', [GL.UNIFORM_BUFFER_SIZE, 1], 'glGetFloati_v', 4, true);
    query('glGetDoublei_v', [GL.UNIFORM_BUFFER_SIZE, 1], 'glGetFloati_v', 8, true);
    query('glGetBooleani_v', [GL.UNIFORM_BUFFER_BINDING, 1], 'glGetBooleani_v', 1);
    input.setUint32(0, made, true);
    input.setBigUint64(4, 512n, true);
    input.setBigUint64(12, 32n, true);
    send();
    call('glBindBuffersBase', [GL.UNIFORM_BUFFER, 2, 1, ptr, high, 4],
        'glBindBuffers', [GL.UNIFORM_BUFFER, 2, 1, [made], null]);
    refuse('glBindBuffersRange', [GL.UNIFORM_BUFFER, 2, 1, ptr, high, 19], -2);
    call('glBindBuffersRange', [GL.UNIFORM_BUFFER, 2, 1, ptr, high, 20],
        'glBindBuffers', [GL.UNIFORM_BUFFER, 2, 1, [made], { offsets: [512], sizes: [32] }]);
    query('glGetIntegeri_v', [GL.UNIFORM_BUFFER_START, 2]);
    b.vector('glDeleteBuffersARB', [made]);
    b.call('glBindBufferARB', [ARRAY, made]);
    query('glGetIntegeri_v', [GL.UNIFORM_BUFFER_BINDING, 2]);
    call('glEnable', [GL.BLEND]);
    call('glVertexAttrib4fARB', [6, 0.25, 0.5, 0.75, 1]);
    call('glColor4ub', [59, 88, 123, 241]);
    const mask = GL.TEXTURE_BIT | GL.LIST_BIT | GL.ENABLE_BIT | GL.CURRENT_BIT;
    assert.equal(rust('copyAttribs', b.id, mask), 1);
    b.ref.pasteAttribs(a.ref, mask);
    b.check(GL.BLEND, GL.LIST_BASE, BOUND);
    b.query('glGetVertexAttribfvARB', [6, GL.CURRENT_VERTEX_ATTRIB_ARB],
        'glGetVertexAttribfvARB', 4, true);
    b.query('glGetFloatv', [GL.CURRENT_COLOR], 'glGetFloatv', 4, true);
    a.close();
    b.call('glIsTexture', [one]);
    b.call('glIsBufferARB', [made]);
    core.close();
    b.close();
    other.close();
    rig.compare();
}

/** @param {Rig} rig */
function attributes(rig){
    const a = rig.context();
    const { call, generate, query, refuse, check } = a;
    const { input, low, high, send } = rig;
    const [v, w] = generate('glCreateVertexArrays', 2);
    const [one, two] = generate('glGenBuffersARB', 2);
    call('glBindVertexArray', [v]);
    call('glBindBufferARB', [ARRAY, one]);
    call('glEnableVertexAttribArrayARB', [3]);
    call('glEnableVertexAttribArrayARB', [6]);
    call('glVertexAttribPointerARB', [3, 4, GL.UNSIGNED_BYTE, 1, 16, 24, 0],
        'glVertexAttribPointerARB', [3, 4, GL.UNSIGNED_BYTE, 1, 16, 24]);
    call('glVertexAttribIPointer', [6, 2, GL.INT, 0, 32, 0], 'glVertexAttribIPointer',
        [6, 2, GL.INT, 0, 32]);
    call('glVertexAttribLPointer', [7, 2, GL.DOUBLE, 0, 64, 0], 'glVertexAttribLPointer',
        [7, 2, GL.DOUBLE, 0, 64]);
    call('glVertexAttribDivisor', [3, 5]);
    call('glLockArraysEXT', [4, 7]);
    call('glLockArraysEXT', [5, 6]);
    function inspect(){
        check(GL.COLOR_ARRAY, GL.COLOR_ARRAY_BUFFER_BINDING);
        check(GL.ARRAY_ELEMENT_LOCK_FIRST, GL.ARRAY_ELEMENT_LOCK_COUNT);
        for (const index of [3, 6, 7])
        {
            for (const key of [0x886a, 0x889f, 0x8622, 0x88fe, 0x88fd, 0x874e, 0x82d4, 0x82d5])
            {
                query('glGetVertexAttribivARB', [index, key], 'glGetVertexAttribfvARB');
            }
        }
        for (const key of [0x82d6, 0x82d7, 0x82d8, 0x8f4f])
        {
            query('glGetInteger64i_v', [key, 3], 'glGetInteger64i_v', 8);
        }
    }
    inspect();
    call('glPushClientAttrib', [GL.CLIENT_VERTEX_ARRAY_BIT]);
    call('glDisableVertexAttribArrayARB', [6]);
    call('glUnlockArraysEXT', []);
    call('glUnlockArraysEXT', []);
    call('glVertexAttribBinding', [6, 3]);
    call('glVertexAttribFormat', [3, 3, GL.FLOAT, 0, 0], 'vertexAttribFormat',
        [3, 3, GL.FLOAT, 0, 0, 'float']);
    call('glVertexAttribIFormat', [6, 4, GL.INT, 12], 'vertexAttribFormat',
        [6, 4, GL.INT, 0, 12, 'int']);
    call('glVertexAttribLFormat', [7, 2, GL.DOUBLE, 24], 'vertexAttribFormat',
        [7, 2, GL.DOUBLE, 0, 24, 'long']);
    call('glVertexBindingDivisor', [3, 19]);
    call('glBindVertexBuffer', [3, two, 5, high, 0], 'glBindVertexBuffer',
        [3, two, HIGH * high + 5, 0]);
    call('glBindVertexBuffer', [3, one, 1, 0, 2049], 'glBindVertexBuffer', [3, one, 1, 2049]);
    inspect();
    call('glBindVertexArray', [w]);
    inspect();
    query('glGetVertexArrayIndexediv', [v, 6, 0x88fe], 'getVertexArrayIndexed', 4, false,
        [v, 6, 0x88fe, false]);
    query('glGetVertexArrayIndexed64iv', [v, 3, 0x82d7], 'getVertexArrayIndexed', 8, false,
        [v, 3, 0x82d7, true]);
    call('glBindVertexArray', [v]);
    inspect();
    input.setUint32(0, one, true);
    input.setBigUint64(4, 51n, true);
    input.setUint32(12, 17, true);
    send();
    refuse('glBindVertexBuffers', [3, 1, low + INPUT, high, 15], -2);
    call('glBindVertexBuffers', [3, 1, low + INPUT, high, 16], 'glBindVertexBuffers',
        [3, 1, [one], [51], [17]]);
    inspect();
    call('glBindVertexBuffers', [3, 1, 0, 0, 0], 'glBindVertexBuffers', [3, 1, null, [], []]);
    inspect();
    call('glPopClientAttrib', []);
    inspect();
    a.close();
    rig.compare();
}

/** @param {Rig} rig */
function attachments(rig){
    const a = rig.context();
    const b = rig.context();
    share(rig, a, b);
    const { call, generate, vector, check, query } = a;
    const [frame] = generate('glGenFramebuffers', 1);
    const [rb] = generate('glGenRenderbuffers', 1);
    query('glGetFramebufferAttachmentParameteriv', [FRAME, GL.FRONT_LEFT,
        GL.FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE]);
    query('glGetFramebufferAttachmentParameteriv', [FRAME, GL.DEPTH,
        GL.FRAMEBUFFER_ATTACHMENT_DEPTH_SIZE]);
    call('glIsFramebuffer', [frame]);
    call('glIsRenderbuffer', [rb]);
    call('glBindFramebuffer', [FRAME, 55], 'bindFramebuffer', [FRAME, 55, false]);
    call('glBindRenderbuffer', [RENDER, 55], 'bindRenderbuffer', [RENDER, 55, false]);
    call('glBindFramebufferEXT', [GL.READ_FRAMEBUFFER, 55], 'bindFramebuffer',
        [GL.READ_FRAMEBUFFER, 55, true]);
    call('glBindRenderbufferEXT', [RENDER, 55], 'bindRenderbuffer', [RENDER, 55, true]);
    check(GL.READ_FRAMEBUFFER_BINDING, GL.FRAMEBUFFER_BINDING, GL.RENDERBUFFER_BINDING);
    call('glBindFramebuffer', [FRAME, frame], 'bindFramebuffer', [FRAME, frame, false]);
    call('glBindRenderbuffer', [RENDER, rb], 'bindRenderbuffer', [RENDER, rb, false]);
    call('glCheckFramebufferStatus', [FRAME]);
    const object = a.js.framebufferBoundTo(FRAME);
    const width = GL.FRAMEBUFFER_DEFAULT_WIDTH;
    const height = GL.FRAMEBUFFER_DEFAULT_HEIGHT;
    call('glFramebufferParameteri', [FRAME, width, 8193], 'framebufferParameter',
        ['glFramebufferParameteri', object, width, 8193]);
    call('glFramebufferParameteri', [FRAME, width, 8], 'framebufferParameter',
        ['glFramebufferParameteri', object, width, 8]);
    call('glNamedFramebufferParameteri', [frame, height, 9], 'framebufferParameter',
        ['glNamedFramebufferParameteri', a.js.framebufferNamed(frame), height, 9]);
    query('glGetFramebufferParameteriv', [FRAME, height], 'getFramebufferParameter', 4, false,
        ['glGetFramebufferParameteriv', object, height]);
    query('glGetNamedFramebufferParameteriv', [frame, width], 'getFramebufferParameter', 4,
        false, ['glGetNamedFramebufferParameteriv', object, width]);
    call('glCheckFramebufferStatus', [FRAME]);
    call('glFramebufferParameteri', [FRAME, width, 0], 'framebufferParameter',
        ['glFramebufferParameteri', object, width, 0]);
    call('glBegin', [GL.TRIANGLES]);
    call('glFramebufferRenderbuffer', [FRAME, COLOR, RENDER, rb]);
    call('glCheckFramebufferStatus', [FRAME]);
    call('glRenderbufferStorage', [RENDER, GL.RGBA8, 8, 9], 'glRenderbufferStorageMultisample',
        [RENDER, 0, GL.RGBA8, 8, 9]);
    call('glRenderbufferStorageMultisample', [RENDER, 2, GL.RGBA8, 8, 9]);
    for (const key of [GL.RENDERBUFFER_WIDTH, GL.RENDERBUFFER_INTERNAL_FORMAT,
        GL.RENDERBUFFER_SAMPLES])
    {
        query('glGetRenderbufferParameteriv', [RENDER, key]);
    }
    call('glCheckNamedFramebufferStatus', [frame, FRAME]);
    call('glBegin', [GL.POINTS]);
    b.call('glBindRenderbuffer', [RENDER, rb], 'bindRenderbuffer', [RENDER, rb, false]);
    b.call('glRenderbufferStorageMultisample', [RENDER, 0, GL.RGBA8, 0, 0]);
    call('glEnd', []);
    b.call('glRenderbufferStorageMultisample', [RENDER, 2, GL.RGBA8, 8, 9]);
    vector('glDrawBuffers', [COLOR, COLOR]);
    vector('glDrawBuffers', [GL.NONE, COLOR + 1, COLOR]);
    check(GL.DRAW_BUFFER, GL.DRAW_BUFFER0, GL.DRAW_BUFFER1, GL.DRAW_BUFFER2);
    call('glCheckFramebufferStatus', [FRAME]);
    call('glPushAttrib', [GL.COLOR_BUFFER_BIT]);
    call('glDrawBuffer', [GL.NONE]);
    call('glPopAttrib', []);
    check(GL.DRAW_BUFFER1, GL.DRAW_BUFFER2);
    call('glDrawBuffer', [GL.NONE]);
    call('glReadBuffer', [GL.NONE]);
    check(GL.DRAW_BUFFER, GL.READ_BUFFER);
    b.call('glIsFramebuffer', [frame]);
    b.call('glIsRenderbuffer', [rb]);
    b.vector('glDeleteRenderbuffers', [rb]);
    b.generate('glCreateRenderbuffers', 1);
    query('glGetFramebufferAttachmentParameteriv', [FRAME, COLOR, OBJECT]);
    call('glCheckFramebufferStatus', [FRAME]);
    const [tex] = generate('glCreateTextures', TEX, 1);
    call('glFramebufferTexture2D', [FRAME, COLOR, TEX, tex, 2], 'framebufferTexture');
    call('glFramebufferTexture1D', [FRAME, COLOR, GL.TEXTURE_1D, tex, 0], 'framebufferTexture');
    call('glFramebufferTexture3D', [FRAME, COLOR, GL.TEXTURE_3D, tex, 0, 1],
        'framebufferTexture', [FRAME, COLOR, GL.TEXTURE_3D, tex, 0]);
    query('glGetFramebufferAttachmentParameteriv', [FRAME, COLOR,
        GL.FRAMEBUFFER_ATTACHMENT_TEXTURE_LEVEL]);
    call('glFramebufferTexture', [FRAME, COLOR, tex, 1]);
    const [array] = generate('glCreateTextures', 0x8c1a, 1);
    call('glNewList', [1, GL.COMPILE]);
    call('glFramebufferTextureLayer', [FRAME, COLOR, array, 0, 3]);
    call('glEndList', []);
    query('glGetFramebufferAttachmentParameteriv', [FRAME, COLOR, OBJECT]);
    call('glCallList', [1]);
    query('glGetFramebufferAttachmentParameteriv', [FRAME, COLOR, OBJECT]);
    query('glGetFramebufferAttachmentParameteriv', [FRAME, COLOR,
        GL.FRAMEBUFFER_ATTACHMENT_TEXTURE_LAYER]);
    vector('glDeleteTextures', [array]);
    query('glGetFramebufferAttachmentParameteriv', [FRAME, COLOR, OBJECT]);
    b.vector('glDeleteFramebuffers', [frame]);
    b.generate('glCreateFramebuffers', 1);
    check(GL.FRAMEBUFFER_BINDING, GL.READ_FRAMEBUFFER_BINDING);
    vector('glDeleteFramebuffers', [frame, 55]);
    check(GL.FRAMEBUFFER_BINDING, GL.READ_FRAMEBUFFER_BINDING);
    a.close();
    b.close();
    rig.compare();
}

/** @param {Rig} rig */
function counters(rig){
    const a = rig.context();
    const b = rig.context();
    share(rig, a, b);
    const { call, rust, generate, vector, refuse, query } = a;
    const { low, high, actual } = rig;
    const [q, p, clock] = generate('glGenQueries', 3);
    const [elapsed] = generate('glCreateQueries', QUERY.TIME_ELAPSED, 1);
    call('glIsQuery', [q]);
    call('glBeginQuery', [SAMPLES, q]);
    call('glIsQuery', [q]);
    b.call('glIsQuery', [q]);
    call('glBeginQuery', [SAMPLES, p]);
    call('glBeginQuery', [QUERY.TIME_ELAPSED, q]);
    query('glGetQueryiv', [SAMPLES, QUERY.CURRENT_QUERY]);
    query('glGetQueryiv', [QUERY.TIMESTAMP, QUERY.QUERY_COUNTER_BITS]);
    query('glGetQueryObjectiv', [q, RESULT], 'glGetQueryObject');
    call('glEndQuery', [SAMPLES]);
    query('glGetQueryObjectiv', [q, QUERY.QUERY_RESULT_AVAILABLE], 'glGetQueryObject');
    for (const suffix of ['iv', 'uiv', 'i64v', 'ui64v'])
    {
        query('glGetQueryObject' + suffix, [q, RESULT], 'glGetQueryObject',
            suffix.includes('64') ? 8 : 4);
    }
    call('glBeginConditionalRender', [q, QUERY.QUERY_WAIT]);
    call('glBeginConditionalRender', [q, QUERY.QUERY_WAIT]);
    call('glEndConditionalRender', []);
    call('glEndConditionalRender', []);
    const primitive = QUERY.PRIMITIVES_GENERATED;
    call('glBeginQueryIndexed', [primitive, 3, p]);
    query('glGetQueryIndexediv', [primitive, 3, QUERY.CURRENT_QUERY]);
    call('glEndQueryIndexed', [primitive, 3]);
    call('glBeginQueryIndexed', [primitive, 4, p]);
    call('glBeginQuery', [QUERY.ANY_SAMPLES_PASSED, q]);
    const ended = rust('queryIssue');
    vector('glDeleteQueries', [q]);
    assert.equal(rust('queryIssue'), ended + 1);
    call('glEndQuery', [QUERY.ANY_SAMPLES_PASSED]);
    refuse('glBeginQuery', [QUERY.TIME_ELAPSED, elapsed], -14);
    assert.equal(rust('queryClock', 0xfffffff0, 0), 0);
    call('glBeginQuery', [QUERY.TIME_ELAPSED, elapsed]);
    refuse('glEndQuery', [QUERY.TIME_ELAPSED], -14);
    assert.equal(rust('queryClock', 16, 1), 0);
    call('glEndQuery', [QUERY.TIME_ELAPSED]);
    assert.equal(rust('glGetQueryObjectui64v', elapsed, RESULT, low + 3, high, 8), 1);
    new DataView(rig.expected.buffer).setBigUint64(3, 32n, true);
    rig.compare();
    refuse('glQueryCounter', [clock, QUERY.TIMESTAMP], -14);
    assert.equal(rust('queryClock', 23, 1), 0);
    call('glQueryCounter', [clock, QUERY.TIMESTAMP]);
    assert.equal(rust('glGetQueryObjectui64v', clock, RESULT, low + 3, high, 8), 1);
    const output = new DataView(actual.buffer, actual.byteOffset, actual.length);
    assert.equal(output.getBigUint64(3, true), BigInt(HIGH + 23));
    new DataView(rig.expected.buffer).setBigUint64(3, BigInt(HIGH + 23), true);
    rig.compare();
    const sync = call('glFenceSync', [SYNC.SYNC_GPU_COMMANDS_COMPLETE, 0]);
    b.call('glIsSync', [sync]);
    b.query('glGetSynciv', [sync, SYNC.SYNC_STATUS]);
    b.call('glClientWaitSync', [sync, 0, 0, 0], 'glClientWaitSync', [sync, 0, 0]);
    call('glWaitSync', [sync, 0, -1, -1], 'glWaitSync', [sync, 0, TIMEOUT_IGNORED]);
    call('glWaitSync', [sync, 0, 0, 0], 'glWaitSync', [sync, 0, 0]);
    call('glDeleteSync', [sync]);
    b.call('glIsSync', [sync]);
    b.call('glDeleteSync', [sync]);
    b.call('glClientWaitSync', [sync, 1, 0, 0], 'glClientWaitSync', [sync, 1, 0]);
    call('glFenceSync', [SYNC.SYNC_GPU_COMMANDS_COMPLETE, 0]);
    a.close();
    b.close();
    rig.compare();

    const device = rig.context(2, false, true);
    const d = device.rust;
    assert.equal(d('deviceQueries'), 0);
    device.call('glBeginQuery', [SAMPLES, 9]);
    device.call('glEndQuery', [SAMPLES]);
    const first = d('queryIssue');
    assert.equal(first, 1);
    const out = [low + 3, high, 8];
    device.query('glGetQueryObjectiv', [9, QUERY.QUERY_RESULT_AVAILABLE], 'glGetQueryObject');
    device.refuse('glGetQueryObjectui64v', [9, RESULT, low + 3, high, 7], -2);
    device.refuse('glGetQueryObjectui64v', [9, RESULT, ...out], -15);
    device.refuse('glGetQueryObjectui64v', [9, QUERY.QUERY_RESULT_NO_WAIT, ...out], 0);
    device.call('glBeginQuery', [SAMPLES, 9]);
    device.call('glEndQuery', [SAMPLES]);
    device.js.countTold(first, 7);
    device.refuse('completeQuery', [first, 7, 0], 0);
    device.refuse('completeQuery', [HIGH + 2, 13, 1], -2);
    device.js.countTold(2, HIGH + 13);
    assert.equal(d('completeQuery', d('queryIssue'), 13, 1), 1);
    device.query('glGetQueryObjectui64v', [9, RESULT], 'glGetQueryObject', 8);
    assert.equal(output.getBigUint64(3, true), BigInt(HIGH + 13));
    const fence = d('glFenceSync', SYNC.SYNC_GPU_COMMANDS_COMPLETE, 0);
    assert.equal(d('glClientWaitSync', fence, 0, 0, 0), SYNC.TIMEOUT_EXPIRED);
    device.refuse('glClientWaitSync', [fence, 1, 1, 0], -15);
    assert.equal(d('signalSync', fence), 1);
    assert.equal(d('glClientWaitSync', fence, 0, 0, 0), SYNC.ALREADY_SIGNALED);
    assert.equal(d('glDeleteSync', fence), 0);
    device.refuse('signalSync', [fence], 0);
    device.close();
    rig.compare();
}

/** @param {Rig} rig */
function reservations(rig){
    const a = rig.context(2, true);
    const b = rig.context(2, true);
    share(rig, a, b);
    const { low, high, owner } = rig;
    const bytes = owner.immediateBytes(GL.POINTS, 1);
    const at = low + a.stream;
    const empty = a.call('glGenLists', [1]);
    a.clear();
    b.clear();
    a.reserve(bytes);
    a.call('glCallList', [empty]);
    assert.equal(a.rust('listBytes'), 0);
    assert.equal(a.compare(), 0);

    // An empty list leaves the grant live. Even a one-byte intersection is refused.
    for (const address of [at, at - bytes + 1, at + bytes - 1])
    {
        b.refuse('reserveImmediate', [address, high, bytes], -2, a.state);
    }
    b.reserve(bytes);
    b.call('glBegin', [GL.POINTS]);
    b.call('glVertex2f', [7, 9]);
    a.refuse('reserveImmediate', [low + b.stream, high, bytes], -2, b.state);
    a.call('glBegin', [GL.POINTS]);
    a.call('glVertex2f', [-2, 5]);
    a.call('glEnd', []);
    b.call('glEnd', []);
    assert.equal(a.compare(), bytes);
    assert.equal(b.compare(), bytes);

    // Retry the identical grant after both records have been consumed.
    assert.equal(b.rust('reserveImmediate', at, high, bytes), 0);
    b.call('glBegin', [GL.POINTS]);
    b.call('glEnd', []);
    assert.equal(b.compare(), bytes);
    a.close();
    b.close();
}

/** @param {Rig} rig */
function lists(rig){
    const a = rig.context(2, true);
    const b = rig.context(2, true);
    share(rig, a, b);
    const { call, query, check, refuse, reserve, rust, clear, compare } = a;
    const { low, high, base, send, input, owner, released } = rig;
    const before = released.length;
    const ptr = low + INPUT;
    call('glEndList', []);
    call('glNewList', [0, GL.COMPILE]);
    call('glNewList', [1, 0]);
    call('glGenLists', [-1]);
    const list = call('glGenLists', [3]);
    assert.equal(list, 1);
    call('glDeleteLists', [2, 1]);
    assert.equal(call('glGenLists', [2]), 4);
    call('glNewList', [2, GL.COMPILE]);
    refuse('glCallLists', [8193, GL.UNSIGNED_BYTE, ptr, high, 8193], -13);
    call('glNewList', [3, GL.COMPILE]);
    call('glIsList', [2]);
    check(GL.LIST_INDEX, GL.LIST_MODE);
    const matrix = Array.from({ length: 16 }, (_, i)=>i % 5 === 0 ? 1 : i / 16);
    matrix.forEach((v, k)=>input.setFloat32(k * 4, v, true));
    send();
    refuse('glLoadMatrixf', [ptr, high, 63], -64);
    call('glLoadMatrixf', [ptr, high, 64], 'glLoadMatrixf', [matrix]);
    const rgba = [0.125, 0.25, 0.5, 1];
    rgba.forEach((v, k)=>input.setFloat32(k * 4, v, true));
    send();
    call('glFogfv', [GL.FOG_COLOR, ptr, high, 16], 'glFogfv', [GL.FOG_COLOR, rgba]);
    call('glBindBufferARB', [ARRAY, 41]);
    call('glBindTexture', [TEX, 7]);
    call('glListBase', [99]);
    call('glVertexAttrib4fARB', [6, 10, 20, 30, 40]);
    call('glColor4fv', [ptr, high, 16], 'glColor4f', rgba);
    call('glEndList', []);
    check(GL.LIST_INDEX, GL.LIST_MODE, GL.ARRAY_BUFFER_BINDING, BOUND);
    call('glIsList', [2]);
    call('glBindBufferARB', [ARRAY, 0]);
    call('glNewList', [3, GL.COMPILE]);
    call('glPushAttrib', [GL.CURRENT_BIT | GL.LIST_BIT | GL.TEXTURE_BIT]);
    call('glListBase', [1]);
    input.setUint32(0, 0x00010001, false);
    send();
    refuse('glCallLists', [2, GL.TWO_BYTES, ptr, high, 3], -2);
    call('glCallLists', [2, GL.TWO_BYTES, ptr, high, 4], 'glCallLists', [2, [1, 1]]);
    call('glBegin', [GL.QUADS]);
    for (let k = 0; k < 4; k++)
    {
        call('glVertex3f', [k, 2 * k, -k]);
    }
    call('glEnd', []);
    call('glPopAttrib', []);
    call('glBegin', [GL.POINTS]);
    call('glVertexPointer', [3, GL.FLOAT, 0, ptr, high], 'glVertexPointer',
        [3, GL.FLOAT, 0, base + INPUT]);
    call('glEnableClientState', [GL.VERTEX_ARRAY]);
    for (const [k, value] of [3, -4, 5].entries())
    {
        input.setFloat32(4 * k, value, true);
    }
    send();
    refuse('glArrayElement', [0, ptr, high, 11], -5);
    call('glArrayElement', [0, ptr, high, 12], 'glArrayElement', [0]);
    call('glEnd', []);
    call('glEndList', []);
    input.setUint32(0, 0xffffffff, true);
    send();
    const bytes = owner.immediateBytes(GL.QUADS, 4) + owner.immediateBytes(GL.POINTS, 1);
    clear();
    refuse('glCallList', [3], -bytes);
    reserve(bytes - 1);
    refuse('glCallList', [3], -bytes);
    refuse('glGenBuffersARB', [1, low + a.stream - 3, high, 4], -2);
    reserve(bytes);
    call('glCallList', [3]);
    assert.equal(rust('listBytes'), bytes);
    assert.equal(compare(), bytes);
    check(GL.LIST_BASE, BOUND, GL.ARRAY_BUFFER_BINDING);
    query('glGetFloatv', [GL.MODELVIEW_MATRIX], 'glGetFloatv', 4, true);
    query('glGetFloatv', [GL.FOG_COLOR], 'glGetFloatv', 4, true);
    query('glGetFloatv', [GL.CURRENT_COLOR], 'glGetFloatv', 4, true);
    query('glGetVertexAttribfvARB', [6, GL.CURRENT_VERTEX_ATTRIB_ARB],
        'glGetVertexAttribfvARB', 4, true);
    call('glNewList', [4, GL.COMPILE_AND_EXECUTE]);
    call('glCallList', [2]);
    call('glTranslatef', [1, 2, 3]);
    call('glEndList', []);
    call('glDeleteLists', [2, 1]);
    call('glLoadIdentity', []);
    call('glCallList', [4]);
    query('glGetVertexAttribfvARB', [6, GL.CURRENT_VERTEX_ATTRIB_ARB],
        'glGetVertexAttribfvARB', 4, true);
    query('glGetFloatv', [GL.MODELVIEW_MATRIX], 'glGetFloatv', 4, true);
    call('glNewList', [5, GL.COMPILE]);
    call('glTranslatef', [1, 0, 0]);
    call('glCallList', [5]);
    call('glEndList', []);
    call('glCallList', [5]);
    query('glGetFloatv', [GL.MODELVIEW_MATRIX], 'glGetFloatv', 4, true);
    call('glNewList', [10, GL.COMPILE]);
    a.vector('glDrawBuffers', [GL.FRONT_LEFT, GL.BACK_LEFT]);
    call('glVertexAttribDivisor', [6, 17]);
    call('glTranslatef', [1, 0, 0]);
    call('glEndList', []);
    call('glListBase', [9]);
    for (let kind = 0x1400; kind <= 0x1409; kind++)
    {
        const width = kind < 0x1402 ? 1 : kind < 0x1404 ? 2 : kind <= 0x1406 ? 4 : kind - 0x1405;
        input.setUint32(0, 0, true);
        if (kind === GL.FLOAT)
        {
            input.setFloat32(0, 1, true);
        }
        else
        {
            input.setUint8(kind < GL.FLOAT ? 0 : width - 1, 1);
        }
        send();
        refuse('glCallLists', [1, kind, ptr, high, width - 1], -2);
        call('glCallLists', [1, kind, ptr, high, width], 'glCallLists', [1, [1]]);
        query('glGetFloatv', [GL.MODELVIEW_MATRIX], 'glGetFloatv', 4, true);
    }
    check(GL.DRAW_BUFFER0, GL.DRAW_BUFFER1);
    query('glGetVertexAttribivARB', [6, 0x88fe], 'glGetVertexAttribfvARB');
    call('glNewList', [29, GL.COMPILE]);
    call('glBegin', [GL.POINTS]);
    call('glVertex2f', [7, 8]);
    call('glEnd', []);
    call('glEndList', []);
    clear();
    call('glNewList', [30, GL.COMPILE_AND_EXECUTE]);
    reserve(223);
    refuse('glCallList', [29], -224);
    reserve(224);
    call('glCallList', [29]);
    assert.equal(compare(), 224);
    call('glEndList', []);
    clear();
    reserve(448);
    call('glCallList', [30]);
    assert.equal(rust('listBytes'), 448);
    assert.equal(compare(), 448);
    call('glNewList', [5, GL.COMPILE]);
    call('glVertex2f', [11, 12]);
    b.call('glCallList', [5]);
    b.query('glGetFloatv', [GL.MODELVIEW_MATRIX], 'glGetFloatv', 4, true);
    call('glEndList', []);
    call('glNewList', [8, GL.COMPILE]);
    call('glBindTexture', [TEX, 31]);
    a.close();
    assert.equal(released.length, before);
    assert.equal(rust('glCallList', 3), -1);
    b.call('glIsList', [8]);
    b.call('glIsList', [5]);
    b.clear();
    b.reserve(224);
    b.call('glBegin', [GL.POINTS]);
    b.call('glCallList', [5]);
    assert.equal(b.rust('listBytes'), 0);
    b.call('glEnd', []);
    assert.equal(b.compare(), 224);
    b.close();
    assert.deepEqual(released.slice(before), [41]);
}

/** @param {Rig} rig @param {number} seed */
function program(rig, seed){
    const pick = numbers(seed);
    const a = rig.context(2, true);
    const b = rig.context(2, true);
    share(rig, a, b);
    const sides = [a, b];
    const { call } = a;
    call('glGenLists', [8]);
    a.generate('glGenSamplers', 5);
    a.generate('glGenVertexArrays', 5);
    b.generate('glGenVertexArrays', 5);
    for (let k = 0; k < 100; k++)
    {
        const side = sides[pick(2)];
        const name = 1 + pick(8);
        const unit = pick(4);
        const value = pick(17);
        const go = side.call;
        switch (pick(12))
        {
            case 0:
                go('glBindTexture', [pick(2) ? TEX : GL.TEXTURE_1D, name]);
                break;
            case 1:
                side.vector('glDeleteTextures', [name, value]);
                break;
            case 2:
                side.vector('glDeleteBuffersARB', [name]);
                break;
            case 3:
                go('glBindVertexArray', [name]);
                go('glBindBufferARB', [pick(2) ? ARRAY : ELEMENT, value]);
                break;
            case 4:
                go('glActiveTextureARB', [GL.TEXTURE0 + unit]);
                go('glBindSampler', [unit, name]);
                break;
            case 5:
                go('glPushAttrib', [GL.CURRENT_BIT | GL.LIST_BIT | GL.TEXTURE_BIT]);
                break;
            case 6:
                go('glPopAttrib', []);
                break;
            case 7:
                side.generate('glGenTextures', pick(3));
                side.generate('glGenBuffersARB', pick(3));
                break;
            case 8:
                go('glDeleteLists', [name, 1]);
                break;
            case 9:
            case 10: {
                const mode = pick(10);
                const count = 1 + pick(11);
                const execute = pick(2);
                side.clear();
                if (execute)
                {
                    side.reserve(4096);
                }
                go('glNewList', [name, execute ? GL.COMPILE_AND_EXECUTE : GL.COMPILE]);
                go('glListBase', [value]);
                go('glBindTexture', [TEX, value]);
                go('glBegin', [mode]);
                for (let j = 0; j < count; j++)
                {
                    go('glColor4ub', [pick(256), pick(256), pick(256), pick(256)]);
                    go('glNormal3f', [j, -1, 1]);
                    go('glMultiTexCoord4fARB', [GL.TEXTURE0 + unit, value, j, k, 1]);
                    go('glVertex3f', [pick(128), j, value]);
                }
                go('glEnd', []);
                go('glEndList', []);
                assert.equal(side.compare(), execute ? rig.owner.immediateBytes(mode, count) : 0);
                break;
            }
            default:
                side.clear();
                side.reserve(4096);
                go('glCallList', [name]);
                assert.equal(side.rust('listBytes'), side.compare());
                if (!side.rust('listBytes'))
                {
                    go('glBegin', [GL.POINTS]);
                    go('glEnd', []);
                }
        }
        go('glIsList', [name]);
        go('glIsBufferARB', [name]);
        go('glIsTexture', [name]);
        for (const ctx of sides)
        {
            ctx.check(BOUND, GL.TEXTURE_BINDING_1D, GL.LIST_BASE, SAMPLER_BINDING,
                GL.ARRAY_BUFFER_BINDING, GL.ELEMENT_ARRAY_BUFFER_BINDING, GL.VERTEX_ARRAY_BINDING);
            ctx.query('glGetFloatv', [GL.CURRENT_COLOR], 'glGetFloatv', 4, true);
        }
    }
    a.close();
    b.close();
}

for (const high of [0, 1])
{
    test(`memory${high ? 64 : 32} shared GL lifetimes, list playback and stream bytes`, async()=>{
        const rig = await setup(high);
        namespaces(rig);
        attributes(rig);
        attachments(rig);
        counters(rig);
        reservations(rig);
        lists(rig);
        for (let seed = 1; seed <= 12; seed++)
        {
            program(rig, seed);
        }
        assert.deepEqual(Object.keys(rig.owner.objects).filter(k=>!rig.covered.has(k)), []);
        rig.close();
    });
}
