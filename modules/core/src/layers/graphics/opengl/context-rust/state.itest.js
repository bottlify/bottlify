/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { utf8 } from '../../../../system/text.js';
import { GL } from '../constants.js';
import { compileShader } from '../context-glsl.js';
import { linkProgram } from '../glsl-link.js';
import { MATCH, OTHER, PROBE_ANGLES, numbers } from './context.fixture.js';
import { HIGH, INPUT, setup } from './objects.fixture.js';
import { OPERATIONS } from './operations.fixture.js';
import { metadata } from './programs.fixture.js';

/** @typedef {Awaited<ReturnType<typeof setup>>} Rig */
/** @typedef {ReturnType<Rig['context']>} Side */
/** @typedef {ReturnType<typeof driver>} Driver */

const OUT = 3075;

/** @param {Rig} rig @param {Side} a */
function inventory(rig, a){
    /** @type {Set<string>} */
    const names = new Set();
    for (const [k, [code, method, entry]] of OPERATIONS.entries())
    {
        assert.equal(code, k + 1);
        assert.equal(names.has(method), false, method);
        names.add(method);
        assert.equal(typeof a.js[method], 'function', method);
        if (typeof entry === 'string')
        {
            assert.equal(typeof rig.owner.state[entry], 'function', method + ' -> ' + entry);
        }
        else
        {
            assert.equal(entry, -3);
            assert.equal(rig.owner.state.unsupported(), entry);
            assert.throws(()=>rig.owner.unsupported(code), /unsupported call/);
        }
    }
    /** @param {string} name */
    const gl = name=>/^gl[A-Z]/.test(name);
    assert.deepEqual([...names].filter(gl).sort(), Object.keys(a.ref).filter(gl).sort());
}

/** @param {Rig} rig @param {Side} a @param {Side} [peer] */
function driver(rig, a, peer){
    const { owner, high, low, actual, expected } = rig;
    const directory = new Uint8Array(actual.buffer, rig.root, owner.directoryBytes);
    /** @param {string} name @param {...number} args */
    const raw = (name, ...args)=>owner.state[name](owner.stateRoot, ...args);
    /** @param {string} name @param {...number} args */
    const run = (name, ...args)=>raw(name, a.id, ...args);
    /** @param {number} at @param {number} n */
    const grant = (at, n)=>[low + at, high, n];
    /** @param {Uint8Array | Int32Array | Float32Array | Float64Array} data @param {number} [at] */
    function send(data, at = INPUT){
        const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        expected.set(bytes, at);
        actual.set(bytes, at);
        return grant(at, bytes.length);
    }
    /** @param {string} name @param {number[]} args @param {number} wanted
     * @param {boolean} [global] */
    function refuse(name, args, wanted, global = false){
        const buffers = [actual, directory, a.state];
        if (peer)
        {
            buffers.push(peer.state);
        }
        const before = buffers.map(data=>data.slice());
        for (let k = 0; k < 2; k++)
        {
            assert.equal((global ? raw : run)(name, ...args), wanted, name);
            buffers.forEach((v, i)=>assert.deepEqual(v, before[i], name));
            rig.compare();
        }
    }
    /** @param {string} name @param {number[]} args @param {unknown[]} [values]
     * @param {string} [method] */
    function call(name, args, values = args, method = name){
        const row = OPERATIONS.find(([, key])=>key === method);
        assert.ok(row && typeof row[2] === 'string', method);
        if (method === name)
        {
            assert.equal(row[2], name, 'operation ' + row[0]);
        }
        const result = a.js[method](...values);
        const status = run(name, ...args);
        assert.equal(status, result ?? 0, name);
        a.error(name);
        rig.compare();
        return status;
    }
    /** @param {string} name @param {number[]} args @param {Uint8Array} data
     * @param {number} [count] */
    function read(name, args, data, count = data.length){
        actual.fill(0xbb, OUT - 3, OUT + 512);
        expected.fill(0xbb, OUT - 3, OUT + 512);
        expected.set(data, OUT);
        assert.equal(run(name, ...args, ...grant(OUT, data.length)), count, name);
        a.error(name);
        rig.compare();
    }
    // cold: one oracle and one wasm context for a differential test.
    return { a, rig, raw, run, grant, send, refuse, call, read };
}

/** @param {Driver} h */
function queries(h){
    const { rig, a, refuse, grant, read, call, raw, send } = h;
    const { owner } = rig;
    const name = 'glGetString';
    for (const q of [0x1f00, 0x1f01, 0x1f02, 0x8b8c, 0x1f03])
    {
        const answer = a.js[name](q);
        assert.equal(typeof answer, 'string');
        const text = utf8.encode(String(answer) + '\0');
        refuse(name, [q, ...grant(OUT, text.length - 1)], -2);
        read(name, [q], text);
    }
    const id = owner.create(4, 6, 2, 0, 2, 0);
    const list = utf8.encode('GL_EXT_one GL_ARB_two');
    const input = send(list);
    assert.equal(raw('contextExtensions', id, rig.root, 0, list.length), -2);
    assert.equal(raw('contextExtensions', id, ...input), 0);
    send(new Uint8Array(list.length));
    const text = utf8.encode('GL_ARB_two\0');
    rig.expected.set(text, OUT);
    assert.equal(raw('glGetStringi', id, 0x1f03, 1, ...grant(OUT, text.length)), text.length);
    rig.compare();
    owner.give(id);
    for (const q of [0x8df0, 0x8df2, 0x8df4])
    {
        const method = 'glGetShaderPrecisionFormat';
        const keys = [GL.FRAGMENT_SHADER, q];
        const answer = /** @type {{ range: number[], precision: number } | null} */ (
            a.js[method](...keys));
        assert.ok(answer);
        const data = new Int32Array([...answer.range, answer.precision]);
        read(method, keys, new Uint8Array(data.buffer), 3);
    }
    for (const q of [0x9380, 0x80a9, 0x826f, 0x8270])
    {
        const method = 'glGetInternalformativ';
        const keys = [0x8d41, 0x8058, q];
        const values = a.js[method](...keys);
        assert.ok(Array.isArray(values));
        read(method, keys, new Uint8Array(new Int32Array(values).buffer), values.length);
    }
    const pos = a.js.glGetMultisamplefv(0x8e50, 0);
    assert.ok(Array.isArray(pos));
    read('glGetMultisamplefv', [0x8e50, 0], new Uint8Array(new Float32Array(pos).buffer), 2);
    call('glReleaseShaderCompiler', []);
    call('glGetGraphicsResetStatus', []);
    call('glFlush', []);
    call('glFinish', []);
    call('glMemoryBarrier', [0xffffffff, 1]);
    call('glMemoryBarrier', [1, 1]);
    call('glTextureBarrier', []);
}

/** @param {Driver} h */
function commands(h){
    const { a, call, send, read, refuse, grant } = h;
    const rgba = new Float32Array([0.25, 0, 0.75, 1]);
    const depth = new Float64Array([0.25, 0.75]);
    const plane = new Float32Array([0, 2, 0, 1]);
    const point = [1, 0.5, 0.25];
    a.call('glNewList', [57, GL.COMPILE_AND_EXECUTE]);
    call('glClearColorv', send(rgba), [rgba]);
    call('glBlendColorv', send(rgba), [rgba]);
    call('glClearDepthv', send(depth), [depth]);
    call('glDepthRangev', send(depth), [depth]);
    call('glAlphaFuncv', [0x201, ...send(rgba)], [0x201, rgba]);
    call('glPolygonOffsetv', send(rgba), [rgba]);
    call('glPolygonOffsetClampv', send(rgba), [rgba]);
    call('glPointSizev', send(rgba), [rgba]);
    call('glLineWidthv', send(rgba), [rgba]);
    call('glPointParameterfv', [0x8129, ...send(new Float32Array(point))], [0x8129, point]);
    call('glMapGrid1f', [7, 1, 5]);
    call('glMapGrid2f', [3, 0, 1, 4, -1, 1]);
    call('glPatchParameteri', [0x8e72, 4]);
    call('glPatchParameterfv', [0x8e74, ...send(rgba)], [0x8e74, [...rgba]]);
    call('glTexGeni', [0x2000, 0x2500, 0x2401]);
    const keys = [0x2000, 0x2501];
    refuse('glTexGenfv', [...keys, ...grant(INPUT, 15)], -2);
    call('glTexGenfv', [...keys, ...send(plane)], [...keys, [...plane]]);
    call('glRasterPos4f', [0.25, -0.5, 0.125, 1]);
    a.call('glEndList', []);
    a.call('glDepthRange', [0, 1]);
    send(new Uint8Array(32));
    a.call('glCallList', [57]);
    for (const q of [0xc22, 0x8005, 0xb73, 0xb70, 0xbc2, 0x8129, 0xdd0, 0xdd2,
        0x8e72, 0x8e74, 0xb07, 0xb09])
    {
        a.query('glGetDoublev', [q], 'glGetFloatv', 8, true);
    }
    const coords = a.js.glGetTexGenfv(...keys);
    assert.ok(Array.isArray(coords));
    read('glGetTexGenfv', keys, new Uint8Array(new Float32Array(coords).buffer), 4);
    a.call('glDeleteLists', [57, 1]);
}

/** @param {Driver} h */
function variations(h){
    const { a, rig, call, send, refuse, grant, read } = h;
    const pick = numbers(0x700203);
    const viewport = 'glViewportArrayv';
    const input = send(new Float32Array([1, 2, 3, 4]));
    refuse(viewport, [0, 1, ...grant(INPUT, 15)], -2);
    refuse(viewport, [0, 1, rig.root, 0, 16], -2);
    refuse(viewport, [0, 1, rig.low, -1, 16], -2);
    refuse(viewport, [0, 1, a.state.byteOffset, 0, 16], -2);
    const word = a.state[0];
    a.state[0] ^= 1;
    refuse(viewport, [0, 1, ...input], -1);
    a.state[0] = word;
    call(viewport, [0, 1, ...input], [0, 1, [1, 2, 3, 4]]);
    for (let i = 0; i < 32; i++)
    {
        const face = pick(2) + 0x404;
        const index = pick(4);
        const unit = pick(16);
        const f = 0x200 + pick(9);
        call('glActiveStencilFaceEXT', [face]);
        call('glStencilFunc', [f, pick(200), pick(256)]);
        call('glStencilOpSeparate', [face, 0x1e00, 0x1e01, 0x1e02]);
        call('glStencilMaskSeparate', [face, pick(256)]);
        call('glHint', [0xc52, 0x1100 + pick(4)]);
        call('glClampColor', [0x891c, pick(2)]);
        call('glPrimitiveRestartIndex', [pick(65536)]);
        call('glWindowPos3f', [pick(64), -pick(64), pick(20) / 16]);
        a.check(0xb92, 0xb97, 0xb98, 0x8800, 0x8801, 0x8ca5, 0xc52, 0x891c, 0x8f9e);
        a.query('glGetDoublev', [0xb07], 'glGetFloatv', 8, true);
        call('glColorMaski', [index, 0, 1, pick(2), 1]);
        call('glBlendFuncSeparatei', [index, 0x302, 0x303, 1, 0]);
        call('glBlendEquationSeparatei', [index, 0x8006, 0x800b]);
        call(pick(2) ? 'glEnablei' : 'glDisablei', [GL.BLEND, index]);
        call('glIsEnabledi', [GL.BLEND, index]);
        a.query('glGetBooleani_v', [0xc23, index], 'glGetBooleani_v', 1);
        a.query('glGetIntegeri_v', [0x80c9, index]);
        const v = [pick(24) / 4, pick(12), 24, 55];
        const box = [0, 1, pick(30), 7];
        const range = [pick(20) / 16, pick(20) / 16];
        a.call('glPushAttrib', [0x000fffff]);
        call(viewport, [unit, 1, ...send(new Float32Array(v))], [unit, 1, v]);
        call('glScissorArrayv', [unit, 1, ...send(new Int32Array(box))], [unit, 1, box]);
        call('glDepthRangeArrayv', [unit, 1, ...send(new Float64Array(range))], [unit, 1, range]);
        call('glEnablei', [0xc11, unit]);
        const color = [pick(8) / 8, 1, 0, 0.25];
        const keys = [0x2300, 0x2201];
        call('glTexEnvfv', [...keys, ...send(new Float32Array(color))], [...keys, color]);
        for (const pop of [false, true])
        {
            if (pop)
            {
                a.call('glPopAttrib', []);
            }
            call('glIsEnabledi', [0xc11, unit]);
            for (const q of [0xba2, 0xc10, 0xb70])
            {
                a.query('glGetDoublei_v', [q, unit], 'glGetFloati_v', 8, true);
            }
            const values = a.js.glGetTexEnvfv(...keys);
            assert.ok(Array.isArray(values));
            read('glGetTexEnvfv', keys, new Uint8Array(new Float32Array(values).buffer), 4);
        }
    }
}

/** @param {Driver} h */
function maps(h){
    const { a, rig, call, run, send, grant, refuse } = h;
    const curve = [0xd97, 2, 4, 3, 3];
    const surface = [0xdb3, 0, 1, 2, 2, 0, 1, 1, 2];
    const values = [0, 0, 0, 1, 2.5, 0, 2, -1.5, 0];
    const control = [1, 2, 0.125, -1];
    const pixel = [0xc76, 4];
    a.call('glNewList', [43, GL.COMPILE]);
    refuse('glMap1f', [...curve, ...grant(INPUT, 35)], -2);
    call('glMap1f', [...curve, ...send(new Float32Array(values))], [...curve, values]);
    call('glMap2d', [...surface, ...send(new Float64Array(control))], [...surface, control],
        'glMap2f');
    call('glPixelMapfv', [...pixel, ...send(new Float32Array(control))],
        [...pixel, rig.base + INPUT]);
    a.call('glEndList', []);
    send(new Uint8Array(64));
    values.fill(0);
    control.fill(0);
    a.call('glCallList', [43]);
    const address = rig.base + OUT;
    const get = 'glGetMapfv';
    refuse('glGetMapdv', [curve[0], 0xa00, ...grant(OUT, 71)], -2);
    call('glGetnMapdv', [curve[0], 0xa00, 71, ...grant(OUT, 72)],
        [curve[0], 0xa00, 'd', address, 71], get);
    for (const [target, coeff, dim] of [[curve[0], 9, 1], [surface[0], 4, 2]])
    {
        for (const [q, n] of [[0xa00, coeff], [0xa01, dim], [0xa02, dim * 2]])
        {
            for (const type of ['f', 'd', 'i'])
            {
                a.js[get](target, q, type, address, null);
                const size = n * (type === 'd' ? 8 : 4);
                assert.equal(run('glGetMap' + type + 'v', target, q, ...grant(OUT, size)), n);
                a.error(get);
                rig.compare();
            }
        }
    }
    a.js.glGetPixelMapfv(pixel[0], address, 'f', null);
    assert.equal(run('glGetPixelMapfv', pixel[0], ...grant(OUT, 16)), 16);
    a.error('glGetPixelMapfv');
    rig.compare();
    for (const present of [false, true])
    {
        const bad = [0xdead, 0, 1, 1, 1];
        const src = present ? grant(INPUT, 0) : [0, 0, 0];
        a.call('glNewList', [43, GL.COMPILE]);
        call('glMap1f', [...bad, ...src], [...bad, present ? [] : null]);
        a.call('glEndList', []);
        a.call('glCallList', [43]);
    }
    a.call('glDeleteLists', [43, 1]);
}

/** @param {Driver} h */
function stipple(h){
    const { a, rig, send, grant, call, run, refuse } = h;
    const pick = numbers(712);
    a.call('glPixelStorei', [0xcf1, 1]);
    a.call('glPixelStorei', [0xcf4, 3]);
    a.call('glPixelStorei', [0xd02, 48]);
    a.call('glPixelStorei', [0xd04, 5]);
    const src = send(Uint8Array.from({ length: 129 }, ()=>pick(256)));
    a.call('glNewList', [41, GL.COMPILE]);
    refuse('glPolygonStipple', grant(INPUT, 128), -2);
    call('glPolygonStipple', src, [rig.base + INPUT]);
    a.call('glEndList', []);
    send(new Uint8Array(129));
    a.call('glPushAttrib', [0x10]);
    a.call('glCallList', [41]);
    const address = rig.base + OUT;
    const size = 8 * 31 + 5;
    refuse('glGetPolygonStipple', grant(OUT, size - 1), -2);
    call('glGetnPolygonStipple', [size - 1, ...grant(OUT, size)], [address, size - 1],
        'glGetPolygonStipple');
    for (const pop of [false, true])
    {
        if (pop)
        {
            a.call('glPopAttrib', []);
        }
        a.js.glGetPolygonStipple(address, null);
        assert.equal(run('glGetPolygonStipple', ...grant(OUT, size)), size);
        a.error('glGetPolygonStipple');
        rig.compare();
    }
    a.call('glDeleteLists', [41, 1]);
}

/** @param {Driver} h */
function program(h){
    const { a, call, run, send, rig } = h;
    const source = '#version 330\nuniform vec4 tint; out vec4 c; void main(){ c = tint; }';
    const parts = [source];
    const compiled = compileShader(parts, 'fragment');
    assert.ok(compiled.unit, compiled.log);
    const link = linkProgram({ vertex: [], fragment: [compiled.unit], attribBindings: new Map() });
    assert.ok(link.ok, link.log);
    const ticket = run('programTicket');
    const blob = metadata(rig.owner.programs, link.program, ticket);
    const log = utf8.encode(compiled.log + link.log);
    const strings = new Uint8Array(4 + source.length);
    new DataView(strings.buffer).setUint32(0, source.length, true);
    strings.set(utf8.encode(source), 4);
    const stage = GL.FRAGMENT_SHADER;
    const args = [stage, 1, ...send(strings), ticket, ...send(blob, 8195), blob.length,
        ...send(log, 45059), log.length];
    const p = call('glCreateShaderProgramv', args, [stage, parts]);
    assert.ok(p > 0);
    const loc = Number(a.js.glGetUniformLocation(p, 'tint'));
    assert.ok(loc >= 0);
    assert.equal(run('glGetUniformLocation', p, ...send(utf8.encode('tint')), 4), loc + 1);
    a.error('glGetUniformLocation');
    // cold: the reference compiler chose the location for this gate's one link.
    return { p, loc };
}

/** @param {Driver} h @param {number} p @param {number} loc */
function checkUniform(h, p, loc){
    const value = /** @type {{ values: ArrayLike<number> }} */ (h.a.js.getUniform(p, loc));
    const lanes = Float32Array.from(value.values);
    assert.equal(lanes.length, 4);
    h.read('glGetUniformfv', [p, loc], new Uint8Array(lanes.buffer), 4);
}

/** @param {Rig} rig */
function lists(rig){
    const a = rig.context();
    const b = rig.context();
    assert.equal(a.rust('shareLists', b.id), 1);
    b.ref.shareLists(a.ref);
    const h = driver(rig, a, b);
    const { p, loc } = program(h);
    const { send, call, refuse, grant } = h;
    const pick = numbers(0x7205);
    const target = GL.TEXTURE_2D;
    const format = [GL.RGBA, GL.UNSIGNED_BYTE];
    const image = [target, 0, GL.RGBA, 2, 2, 0, ...format];
    const get = [target, 0, ...format];
    const address = rig.base + INPUT;
    const tint = new Float32Array([1, 0.125, 0.25, 0.75]);
    const data = Uint8Array.from({ length: 16 }, ()=>pick(256));
    a.call('glBindTexture', [target, 31]);
    a.call('glNewList', [51, GL.COMPILE]);
    call('glUseProgram', [p]);
    refuse('glUniform4fv', [loc, 1, ...grant(INPUT, 15)], -2);
    call('glUniform4fv', [loc, 1, ...send(tint)], [loc, 1, tint, 'f', 4], 'uniform');
    refuse('glTexImage2D', [...image, ...grant(INPUT, 15)], -2);
    call('glTexImage2D', [...image, ...send(data)], [...image, address]);
    const priorities = new Uint8Array(8);
    const view = new DataView(priorities.buffer);
    view.setUint32(0, 31, true);
    view.setFloat32(4, 0.375, true);
    call('glPrioritizeTextures', [1, ...send(priorities)], [[31], [0.375]]);
    a.call('glEndList', []);
    checkUniform(h, p, loc);
    a.close();
    const k = driver(rig, b);
    send(new Uint8Array(64));
    tint.fill(0);
    b.call('glBindTexture', [target, 31]);
    b.call('glCallList', [51]);
    checkUniform(k, p, loc);
    const value = b.js.glGetTexParameterfv(target, 0x8066);
    assert.ok(Array.isArray(value));
    const priority = new Float32Array(value);
    k.read('glGetTexParameterfv', [target, 0x8066], new Uint8Array(priority.buffer), 1);
    const bytes = b.js.glGetTexImage(...get);
    assert.ok(bytes instanceof Uint8Array);
    k.read('glGetTexImage', get, bytes);
    b.call('glNewList', [52, GL.COMPILE]);
    k.call('glUniform4fv', [loc, 1, ...send(tint)], [loc, 1, tint, 'f', 4], 'uniform');
    const patch = [target, 0, 1, 0, 1, 1, ...format];
    k.call('glTexSubImage2D', [...patch, ...send(data)], [...patch, address]);
    b.call('glEndList', []);
    send(new Uint8Array(64));
    const token = k.raw('pixelDevice', k.run('pixelToken', target, 0));
    assert.ok(token > 0);
    k.refuse('glCallList', [52], -16);
    checkUniform(k, p, loc);
    k.refuse('pixelSupply', [token, ...grant(INPUT, 15)], -2, true);
    assert.equal(k.raw('pixelSupply', token, ...send(bytes)), 1);
    b.call('glCallList', [52]);
    checkUniform(k, p, loc);
    const after = b.js.glGetTexImage(...get);
    assert.ok(after instanceof Uint8Array);
    k.read('glGetTexImage', get, after);
    b.call('glDeleteLists', [51, 2]);
    k.call('glDeleteProgram', [p]);
    k.call('glUseProgram', [0]);
    b.close();
}

/** @param {Driver} h @param {number} buffer */
function namedTextures(h, buffer){
    const { a, call, read, send, grant, refuse } = h;
    const [bound, plain] = a.generate('glCreateTextures', GL.TEXTURE_2D, 2);
    const [texel] = a.generate('glCreateTextures', 0x8c2a, 1);
    a.call('glBindTexture', [GL.TEXTURE_2D, bound]);
    call('textureStorage', [2, plain, 2, 0x8229, 2, 2, 1]);
    call('textureStorage', [2, plain, 2, 0x8229, 2, 2, 1]);
    const param = [plain, 0x2801, 0x1404];
    refuse('textureParameter', [...param, ...grant(INPUT, 3)], -2);
    call('textureParameter', [...param, ...send(new Int32Array([0x2600]))],
        [plain, 0x2801, [0x2600]]);
    call('glGenerateTextureMipmap', [plain]);
    call('glGenerateTextureMipmap', [0]);
    call('glTextureBuffer', [plain, 0x8058, buffer, 0, 0, 0, 0, 0],
        [plain, 0x8058, buffer, null]);
    call('glTextureBuffer', [texel, 0x8058, buffer, 1, 4, 0, 8, 0],
        [texel, 0x8058, buffer, { offset: 4, size: 8 }]);
    a.check(0x8069);
    for (const keys of [[plain, 0x2801], [plain, 0x82df], [bound, 0x2801],
        [plain, 1, 0x1000], [texel, 0, 0x919d], [texel, 0, 0x919e]])
    {
        const level = keys.length === 3;
        const method = level ? 'glGetTextureLevelParameter' : 'getTextureParameter';
        const stem = level ? method : 'glGetTextureParameter';
        const values = a.js[method](...keys);
        assert.ok(Array.isArray(values));
        refuse(stem + 'iv', [...keys, ...grant(OUT, 3)], -2);
        read(stem + 'iv', keys, new Uint8Array(new Int32Array(values).buffer), 1);
        read(stem + 'fv', keys, new Uint8Array(new Float32Array(values).buffer), 1);
    }
}

/** @param {Rig} rig */
function completions(rig){
    const a = rig.context(2, false, true);
    const h = driver(rig, a);
    const { call, run, read, grant, send, refuse } = h;
    const sync = call('glFenceSync', [0x9117, 0]);
    const q = 0x9114;
    const length = grant(OUT, 4);
    const output = grant(OUT + 7, 4);
    refuse('syncAnswer', [sync, q, 1, ...length, ...grant(OUT + 2, 4)], -2);
    refuse('syncAnswer', [sync, q, 1, ...length, ...grant(OUT + 7, 3)], -2);
    const result = a.js.glGetSynciv(sync, q);
    assert.ok(Array.isArray(result));
    const view = new DataView(rig.expected.buffer, OUT);
    view.setUint32(0, result.length, true);
    view.setUint32(7, result[0], true);
    assert.equal(run('syncAnswer', sync, q, 1, ...length, ...output), 1);
    a.error('syncAnswer');
    rig.compare();
    call('glDeleteSync', [sync]);
    assert.equal(run('deviceQueries'), 0);
    for (const [i, entry] of ['glFlush', 'glFinish', 'glMemoryBarrier', 'glMemoryBarrier',
        'glTextureBarrier'].entries())
    {
        const flags = entry === 'glMemoryBarrier' ? 8 : 0;
        const args = flags ? [flags, Number(i === 3)] : [];
        const ticket = run('submissionTicket');
        assert.equal(ticket, i + 1);
        refuse(entry, args, -15);
        refuse('completeSubmission', [ticket - 1, i + 1, flags], 0);
        assert.equal(run('completeSubmission', ticket, i + 1, flags), 1);
        refuse(entry === 'glFlush' ? 'glFinish' : 'glFlush', [], -17);
        call(entry, args);
        refuse('completeSubmission', [ticket, i + 1, flags], 0);
    }
    const buffer = a.generate('glGenBuffersARB', 1)[0];
    const target = 0x8892;
    a.call('glBindBufferARB', [target, buffer]);
    const bytes = send(new Uint8Array(32).fill(0x99));
    call('glBufferDataARB', [target, 32, ...bytes, 0x88e4],
        [target, 32, rig.base + INPUT, 0x88e4]);
    namedTextures(h, buffer);
    call('glInvalidateBufferData', [buffer, 1, 31, 0, 2, 0], [buffer, 31, 2]);
    call('glInvalidateBufferData', [buffer, 1, 31, 0, 1, 0], [buffer, 31, 1]);
    a.call('glBeginQuery', [0x8914, 9]);
    a.call('glEndQuery', [0x8914]);
    const issue = run('queryIssue');
    assert.ok(a.js.countWaited(9));
    assert.equal(run('countWaited', 9), issue);
    const method = 'glGetQueryBufferObjectui64v';
    const args = [9, buffer, 0x8866, 3, 0];
    refuse(method, args, -15);
    a.js.countTold(issue, HIGH + 17);
    assert.equal(run('completeQuery', issue, 17, 1), 1);
    assert.equal(run('countWaited', 9), 0);
    call(method, args, [9, 0x8866, 3, true, false, buffer], 'queryIntoBuffer');
    call('glGetQueryBufferObjectiv', [9, buffer, 0x8866, 13, 0],
        [9, 0x8866, 13, false, true, buffer], 'queryIntoBuffer');
    call(method, [9, buffer, 0x8866, 3, 1],
        [9, 0x8866, HIGH + 3, true, false, buffer], 'queryIntoBuffer');
    const data = a.js.glGetBufferSubDataARB(target, 0, 32);
    assert.ok(data instanceof Uint8Array);
    read('glGetBufferSubDataARB', [target, 0, 0, 32], data);
    const fence = run('glFenceSync', 0x9117, 0);
    assert.ok(fence > 0);
    assert.equal(run('waitStart', fence, 1, 7, 0, -3, 0), 0);
    refuse('waitResume', [3, 1, 0], -15);
    assert.equal(run('waitResume', 4, 1, 0), 0x911b);
    assert.equal(run('waitStart', fence, 0, -1, -1, 4, 1), 0);
    assert.equal(run('glDeleteSync', fence), 0);
    assert.equal(run('glIsSync', fence), 0);
    refuse('waitResume', [7, 2, 0], -15);
    assert.equal(run('signalSync', fence), 1);
    assert.equal(run('waitResume', 8, 2, 0), 0x911c);
    refuse('waitResume', [8, 2, 0], -1);
    refuse('signalSync', [fence], 0);
    a.close();
}

/** @param {Rig} rig */
function lifecycle(rig){
    const a = rig.context();
    const b = rig.context();
    const { raw, run, refuse, call, send, read } = driver(rig, a, b);
    const method = 'contextSwitch';
    assert.equal(run('contextFormat', 7), 0);
    assert.equal(raw('contextFormat', b.id, 7), 0);
    const attrs = [7, 7, 7, 5, 1, 24];
    assert.equal(raw(method, 8, a.id, 3, 4, ...attrs), 0);
    refuse(method, [9, a.id, 3, 4, ...attrs], 170, true);
    refuse(method, [8, b.id, 5, 6, 7, 2, 7, 5, 1, 24], 2000, true);
    refuse('contextDelete', [9, a.id], 170, true);
    assert.deepEqual([0, 1, 2].map(i=>raw('contextCurrent', 8, i)), [a.id, 3, 4]);
    call('resize', [33, 25]);
    a.call('glClearStencil', [77]);
    assert.equal(run('contextCopy', b.id, 0x400), 0);
    b.js.pasteAttribs(a.ref, 0x400);
    b.check(0xb91);
    assert.equal(raw(method, 8, b.id, 5, 6, ...attrs), 0);
    assert.equal(raw('threadEnded', 8), 1);
    assert.equal(raw('contextCurrent', 8, 0), 0);
    const attachments = [0x1800, 0x1801];
    const data = send(new Int32Array(attachments));
    call('glInvalidateFramebuffer', [0x8d40, 2, ...data, 0, 0, 0],
        [0x8d40, 2, attachments, null]);
    call('glInvalidateNamedFramebuffer', [0, 2, ...data, 1, -1, 0],
        [0, 2, attachments, { width: -1, height: 0 }]);
    const name = 'glGetFramebufferParameterivEXT';
    const answer = a.js[name](0, 0xc01);
    assert.ok(Array.isArray(answer));
    read(name, [0, 0xc01], new Uint8Array(new Int32Array(answer).buffer), 1);
    a.close();
    b.close();
}

/** @param {Rig} rig */
function profiles(rig){
    // Retire each empty directory before testing the other recorded probe.
    const { owner, high, low, actual } = rig;
    const api = owner.state;
    const root = owner.stateRoot;
    const matrix = new Float64Array(actual.buffer, actual.byteOffset + 4096, 16);
    const head = api.directoryBytes();
    for (const triple of [MATCH, OTHER])
    {
        assert.equal(api.finish(root), 0);
        assert.equal(api.startPixels(root, head, owner.directoryBytes - head), 0);
        assert.equal(api.probeRotation(root, ...triple), 0);
        const id = owner.create(4, 6, 2, 0, 0, 0);
        for (const [i, angle] of PROBE_ANGLES.entries())
        {
            assert.equal(api.glLoadIdentity(root, id), 0);
            assert.equal(api.glRotated(root, id, angle, 0, 0, 1), 0);
            assert.equal(api.glGetDoublev(root, id, GL.MODELVIEW_MATRIX, low + 4096, high, 128),
                16);
            assert.equal(matrix[i === 2 ? 1 : 0], triple[i]);
        }
        if (triple === OTHER)
        {
            // The final multiply-adds alone miss the low bit at this input.
            assert.equal(api.glLoadIdentity(root, id), 0);
            assert.equal(api.glRotated(root, id, 49.22717683017254, 0, 0, 1), 0);
            assert.equal(api.glGetDoublev(root, id, GL.MODELVIEW_MATRIX, low + 4096, high, 128),
                16);
            assert.equal(matrix[1], 0.7573049043210669);
        }
        const word = owner.word(id);
        assert.equal(api.contextFormat(root, id, 7), 0);
        assert.equal(api.contextSwitch(root, 8, id, 3, 4, 7, 7, 7, 5, 1, 24), 0);
        assert.equal(api.contextDelete(root, 8, id), 0);
        assert.equal(api.contextCurrent(root, 8, 0), 0);
        assert.equal(owner.word(id), 0);
        assert.equal(api.glGetError(root, id), -1);
        // Reuse the same Cellar placement and give it back through its original owner.
        const again = api.init(root, word, owner.bytes, 4, 6, 2, 0, 0, 0);
        assert.ok(again > id);
        owner.give(again);
        actual.set(rig.expected.subarray(4096, 4224), 4096);
        rig.compare();
    }
}

for (const high of [0, 1])
{
    test('engine state, reference inventory and list ownership, memory' + (high ? 64 : 32),
        async()=>{
            const rig = await setup(high);
            const a = rig.context();
            const h = driver(rig, a);
            inventory(rig, a);
            queries(h);
            commands(h);
            variations(h);
            maps(h);
            stipple(h);
            a.close();
            lists(rig);
            completions(rig);
            lifecycle(rig);
            profiles(rig);
            rig.compare();
            rig.close();
        });
}
