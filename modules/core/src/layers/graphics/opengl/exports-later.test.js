/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The ABI of the entry points past OpenGL 1.1 that marshal more than words:
 * a shader's source strings and their lengths, an info log copied out to the
 * size the caller gave, a name and its size and type, a pointer array a
 * pointer's width apart in a 64-bit process, and a uniform's floats.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GL } from './constants.js';
import { createOpengl } from './exports.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { roomy } from '../../cache/testing.fixture.js';
import { glRun } from './run.fixture.js';

/**
 * A library over guest memory with a context current, the pointers of the
 * process's width, the memory from `base` on: past 4 GiB, an address whose
 * low dword alone names another.
 *
 * @param {4 | 8} [pointerSize] @param {number} [base]
 */
function library(pointerSize = 4, base = 0){
    const bytes = new Uint8Array(0x20000);
    let next = base + 0x100;
    const opengl = createOpengl({
        run: glRun,
        guest: portOver(bytes, {}, pointerSize, base),
        holds: roomy.api.hold,
        screen: ()=>({ width: 4, height: 4 }),
        scratch: { allocate: size=>{
            const at = next;
            next += (size + 16) & ~15;
            return at;
        } },
        exportAddress: ()=>0x7000_0000,
    });
    const table = /** @type {Record<string, { handler: (args: number[]) => number }>} */ (
        opengl.table);
    assert.equal(table.wglSetPixelFormat.handler([0x900d, 1, 0]), 1);
    assert.equal(table.wglMakeCurrent.handler([0x900d, table.wglCreateContext.handler([0x900d])]),
        1);
    /** @param {string} name @param {number[]} args */
    const gl = (name, ...args)=>table[name].handler(args);
    /** @param {Uint8Array | number[]} data @returns {number} */
    const put = data=>{
        const at = next;
        bytes.set(data instanceof Uint8Array ? data : new Uint8Array(new Uint32Array(data).buffer),
            at - base);
        next += (data.length * (data instanceof Uint8Array ? 1 : 4) + 16) & ~15;
        return at;
    };
    /** @param {string} text */
    const string = text=>put(new TextEncoder().encode(`${text}\0`));
    /** @param {number} at @param {number} length */
    const read = (at, length)=>new TextDecoder().decode(bytes.subarray(at - base,
        at - base + length));
    /** @param {number} at */
    const word = at=>new DataView(bytes.buffer).getInt32(at - base, true);
    return { gl, put, string, read, word, bytes };
}

test('a shader\'s strings: to their terminator, or of the lengths given, below zero meaning'
    + ' terminated', ()=>{
    const { gl, put, string, read, word } = library();
    const shader = gl('glCreateShader', GL.FRAGMENT_SHADER);
    const parts = [string('void main() '),
        put(new TextEncoder().encode('{ gl_FragColor = vec4(1.0); } trailing junk')),
        string('// end\n')];
    const lengths = put([-1, 29, -1]);
    gl('glShaderSource', shader, 3, put(parts), lengths);
    gl('glCompileShader', shader);
    const status = put([7]);
    gl('glGetShaderiv', shader, GL.COMPILE_STATUS, status);
    assert.equal(word(status), 1);
    const source = put(new Array(32).fill(0));
    const length = put([0]);
    gl('glGetShaderSource', shader, 128, length, source);
    assert.equal(read(source, word(length)), 'void main() { gl_FragColor = vec4(1.0); }// end\n');
});

test('an info log is copied out to the size the caller gave, terminated, its length beside'
    + ' it', ()=>{
    const { gl, put, string, read, word, bytes } = library();
    const shader = gl('glCreateShader', GL.VERTEX_SHADER);
    gl('glShaderSource', shader, 1, put([string('void main() { nothing; }')]), 0);
    gl('glCompileShader', shader);
    const out = put(new Array(16).fill(0x41414141));
    const length = put([99]);
    gl('glGetShaderInfoLog', shader, 10, length, out);
    assert.equal(word(length), 9);
    assert.equal(read(out, 9), 'ERROR: 0:');
    assert.equal(bytes[out + 9], 0, 'terminated within the size');
    assert.equal(bytes[out + 10], 0x41, 'and nothing past it');
    gl('glGetShaderInfoLog', shader, 0, length, out);
    assert.equal(word(length), 0, 'a size of zero copies nothing');
});

test('a uniform\'s name, size and type; a location of a name not there is -1', ()=>{
    const { gl, put, string, read, word } = library();
    const shader = gl('glCreateShader', GL.FRAGMENT_SHADER);
    gl('glShaderSource', shader, 1, put([string('uniform vec3 tints[4];\n'
        + 'void main() { gl_FragColor = vec4(tints[3], 1.0); }')]), 0);
    gl('glCompileShader', shader);
    const program = gl('glCreateProgram');
    gl('glAttachShader', program, shader);
    gl('glLinkProgram', program);
    const [length, size, type, name] = [put([0]), put([0]), put([0]), put(new Array(8).fill(0))];
    gl('glGetActiveUniform', program, 0, 32, length, size, type, name);
    assert.deepEqual([read(name, word(length)), word(size), word(type)],
        ['tints[0]', 4, GL.FLOAT_VEC3]);
    assert.equal(gl('glGetUniformLocation', program, string('tints[2]')), 2);
    assert.equal(gl('glGetUniformLocation', program, string('absent')), -1);
});

test('a uniform\'s floats arrive as the words a 32-bit caller pushes', ()=>{
    const { gl, put, string, bytes } = library();
    const shader = gl('glCreateShader', GL.FRAGMENT_SHADER);
    gl('glShaderSource', shader, 1, put([string('uniform vec2 at;\n'
        + 'void main() { gl_FragColor = vec4(at, 0.0, 1.0); }')]), 0);
    gl('glCompileShader', shader);
    const program = gl('glCreateProgram');
    gl('glAttachShader', program, shader);
    gl('glLinkProgram', program);
    gl('glUseProgram', program);
    const bits = new DataView(new ArrayBuffer(8));
    bits.setFloat32(0, 0.25, true);
    bits.setFloat32(4, -8, true);
    gl('glUniform2f', 0, bits.getUint32(0, true), bits.getUint32(4, true));
    const out = put([0, 0]);
    gl('glGetUniformfv', program, 0, out);
    const view = new DataView(bytes.buffer);
    assert.deepEqual([view.getFloat32(out, true), view.getFloat32(out + 4, true)], [0.25, -8]);
});

test('in a 64-bit process the strings\' pointers are eight bytes apart', ()=>{
    const { gl, put, string, read, word } = library(8);
    const shader = gl('glCreateShader', GL.FRAGMENT_SHADER);
    const first = string('void main() { gl_FragColor = ');
    const second = string('vec4(0.5); }');
    gl('glShaderSource', shader, 2, put([first, 0, second, 0]), 0);
    gl('glCompileShader', shader);
    const status = put([7]);
    gl('glGetShaderiv', shader, GL.COMPILE_STATUS, status);
    assert.equal(word(status), 1);
    const source = put(new Array(16).fill(0));
    const length = put([0]);
    gl('glGetShaderSource', shader, 64, length, source);
    assert.equal(read(source, word(length)), 'void main() { gl_FragColor = vec4(0.5); }');
});

test('a 64-bit process\'s string pointers past 4 GiB are read whole', ()=>{
    const { gl, put, string, read, word } = library(8, 2 ** 32);
    const shader = gl('glCreateShader', GL.FRAGMENT_SHADER);
    const first = string('void main() { gl_FragColor = ');
    const second = string('vec4(0.25); }');
    // Each pointer's low dword, then its high one.
    const pointers = [first, second].flatMap(at=>[at % 2 ** 32, Math.floor(at / 2 ** 32)]);
    gl('glShaderSource', shader, 2, put(pointers), 0);
    gl('glCompileShader', shader);
    const status = put([7]);
    gl('glGetShaderiv', shader, GL.COMPILE_STATUS, status);
    assert.equal(word(status), 1);
    const source = put(new Array(16).fill(0));
    const length = put([0]);
    gl('glGetShaderSource', shader, 64, length, source);
    assert.equal(read(source, word(length)), 'void main() { gl_FragColor = vec4(0.25); }');
});

test('glPatchParameterfv reads four outer levels or two inner ones', ()=>{
    const { gl, put, bytes } = library();
    /** @param {number[]} values */
    const floats = values=>put(new Uint8Array(Float32Array.from(values).buffer));
    /** @param {number} at @param {number} count */
    const readFloats = (at, count)=>[...new Float32Array(bytes.slice(at, at + count * 4).buffer)];
    gl('glPatchParameteri', 0x8e72, 5);
    gl('glPatchParameterfv', 0x8e74, floats([2, 3, 4, 5]));
    gl('glPatchParameterfv', 0x8e73, floats([6, 7]));
    const out = put(new Array(8).fill(0));
    gl('glGetFloatv', 0x8e74, out);
    assert.deepEqual(readFloats(out, 4), [2, 3, 4, 5]);
    gl('glGetFloatv', 0x8e73, out);
    assert.deepEqual(readFloats(out, 2), [6, 7]);
    gl('glGetIntegerv', 0x8e72, out);
    assert.equal(new DataView(bytes.buffer).getInt32(out, true), 5);
    assert.equal(gl('glGetError'), GL.NO_ERROR);
});

test('a program\'s resources: a name to the size given, properties to the buffer, their count',
    ()=>{
        const { gl, put, string, read, word } = library();
        const shader = gl('glCreateShader', GL.FRAGMENT_SHADER);
        gl('glShaderSource', shader, 1, put([string('uniform vec3 tints[4];\n'
            + 'void main() { gl_FragColor = vec4(tints[3], 1.0); }')]), 0);
        gl('glCompileShader', shader);
        const program = gl('glCreateProgram');
        gl('glAttachShader', program, shader);
        gl('glLinkProgram', program);
        const UNIFORM = 0x92e1;
        const [ACTIVE_RESOURCES, TYPE, ARRAY_SIZE, LOCATION] = [0x92f5, 0x92fa, 0x92fb, 0x930e];
        const count = put([0]);
        gl('glGetProgramInterfaceiv', program, UNIFORM, ACTIVE_RESOURCES, count);
        assert.equal(word(count), 1);
        const index = gl('glGetProgramResourceIndex', program, UNIFORM, string('tints'));
        assert.equal(index, 0);
        const [length, name] = [put([0]), put(new Array(8).fill(0))];
        gl('glGetProgramResourceName', program, UNIFORM, index, 6, length, name);
        assert.deepEqual([read(name, word(length)), word(length)], ['tints', 5],
            'cut to the size given, terminated within it');
        const [written, values] = [put([0]), put([9, 9, 9, 9])];
        gl('glGetProgramResourceiv', program, UNIFORM, index, 3, put([TYPE, ARRAY_SIZE, LOCATION]),
            2, written, values);
        assert.deepEqual([word(written), word(values), word(values + 4), word(values + 8)],
            [2, GL.FLOAT_VEC3, 4, 9], 'as many values as the buffer takes, the rest untouched');
        assert.equal(gl('glGetProgramResourceLocation', program, UNIFORM, string('tints[2]')), 2);
        assert.equal(gl('glGetProgramResourceLocationIndex', program, 0x92e4 /* PROGRAM_OUTPUT */,
            string('gl_FragColor')), -1);
    });

test('a colour given is its four values, whatever lies past them in the program\'s memory', ()=>{
    const { gl, put, bytes } = library();
    const floats = (/** @type {number[]} */ ...values)=>
        put(new Uint8Array(new Float32Array(values).buffer));
    const given = floats(0.25, 0.5, 0.75, 1, 7, 8);
    const words = put([1, 2, 3, 4, 7, 8]);
    const out = put(new Array(8).fill(0));
    const texture = [GL.TEXTURE_2D, GL.TEXTURE_BORDER_COLOR];
    gl('glGenSamplers', 1, out);
    const sampler = new DataView(bytes.buffer).getUint32(out, true);
    /** What the getter writes of six. @param {string} name @param {number[]} of */
    const asked = (name, ...of)=>{
        bytes.fill(0, out, out + 24);
        gl(name, ...of, out);
        return [...new Float32Array(bytes.slice(out, out + 24).buffer)];
    };
    const colour = [0.25, 0.5, 0.75, 1, 0, 0];
    gl('glTexParameterfv', ...texture, given);
    assert.deepEqual(asked('glGetTexParameterfv', ...texture), colour);
    gl('glTexEnvfv', GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, given);
    assert.deepEqual(asked('glGetTexEnvfv', GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR), colour);
    gl('glSamplerParameterfv', sampler, GL.TEXTURE_BORDER_COLOR, given);
    assert.deepEqual(asked('glGetSamplerParameterfv', sampler, GL.TEXTURE_BORDER_COLOR), colour);
    for (const form of ['Iiv', 'Iuiv'])
    {
        gl(`glTexParameter${form}`, ...texture, words);
        assert.deepEqual(asked('glGetTexParameterfv', ...texture), [1, 2, 3, 4, 0, 0], form);
        gl(`glSamplerParameter${form}`, sampler, GL.TEXTURE_BORDER_COLOR, words);
        assert.deepEqual(asked('glGetSamplerParameterfv', sampler, GL.TEXTURE_BORDER_COLOR),
            [1, 2, 3, 4, 0, 0], form);
    }
    for (const [name, ...of] of /** @type {[string, ...number[]][]} */ ([
        ['glTexParameteriv', ...texture], ['glSamplerParameteriv', sampler,
            GL.TEXTURE_BORDER_COLOR], ['glTexEnviv', GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR]]))
    {
        gl(name, ...of, words);
    }
    assert.equal(gl('glGetError'), GL.NO_ERROR);
});
