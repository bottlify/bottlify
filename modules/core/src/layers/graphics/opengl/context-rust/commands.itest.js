/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** Read the renderer requests while the JS context still owns them. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { putBytes } from '../../../../system/byte-source.js';
import { rustModule } from '../../../../system/rust-module.js';
import { testHold } from '../../../cache/testing.fixture.js';
import { portOver } from '../../../memory/pointers.fixture.js';
import { createGlContext } from '../context.js';
import { compileShader } from '../context-glsl.js';
import { linkProgram } from '../glsl-link.js';
import { GL } from '../constants.js';
import { GL_CONTEXT_32, GL_CONTEXT_64 } from './context.bytes.js';
import { numbers } from './context.fixture.js';
import { openGlContexts } from './context.js';
import { OPERATIONS } from './operations.fixture.js';
import { metadata } from './programs.fixture.js';

/** @typedef {ReturnType<typeof import('../gpu.js').createGpuRenderer>} Renderer */
/** @typedef {Record<string, (...args: unknown[]) => unknown>} Calls */
/** @typedef {Awaited<ReturnType<typeof setup>>} Rig */
/** @typedef {Rig['a']} Side */
/** @typedef {import('../gpu.js').DrawRequest} Request */
/** @typedef {{ fields: number[], bytes: Uint8Array, arrays: number[][], offset: number }} Draw */

const HIGH = 2 ** 32;
const SIZE = 262144;
const OUT = 32769;
const NEXT = OUT + 65536;
const END = NEXT + 65536;
const MAP = 35;
const INPUT = 2049;
const NIL = [0, 0, 0];
const T = GL.TEXTURE_2D;
const F = GL.FLOAT;
const U8 = GL.UNSIGNED_BYTE;
const ELEMENT = GL.ELEMENT_ARRAY_BUFFER;
const ARRAY = GL.ARRAY_BUFFER;

/** @param {number} at */
const split = at=>[at >>> 0, Math.floor(at / HIGH)];

/** @param {Request} request @param {Draw[]} draws */
function observe(request, draws){
    const index = request.indices;
    const bytes = new Uint8Array(index?.length ?? 0);
    if (index)
    {
        assert.ok(index.bytes);
        putBytes(bytes, 0, index.bytes, index.from, bytes.length);
    }
    const fields = [request.mode, request.first, request.count, index?.type ?? 0,
        request.instances ?? 1, request.baseVertex ?? 0, request.baseInstance ?? 0,
        request.drawID ?? 0];
    const arrays = request.arrays.flatMap(({ pointer: p, divisor })=>p
        ? [[p.buffer, p.pointer, p.type, p.size, p.stride, divisor ?? p.divisor ?? 0]] : []);
    draws.push({ fields, bytes, arrays, offset: index?.offset ?? 0 });
}

/** @param {number} high @param {4 | 8} width */
async function setup(high, width){
    const run = await createMemory({ memory: { hot: 32 << 20, reserve: high * HIGH } });
    assert.equal(run.address, high ? 'i64' : 'i32');
    const owner = openGlContexts(run, undefined, 1 << 20, width);
    const root = owner.stateRoot;
    const next = /** @type {import('./context.js').Kernel} */ (/** @type {unknown} */ (
        rustModule(run.memory, GL_CONTEXT_32, GL_CONTEXT_64)));
    const low = run.place(SIZE, { name: 'glcmd' });
    const area = high ? run.place(HIGH, { name: 'glwide', reaching: true }) : 0;
    const base = low + high * HIGH;
    if (high)
    {
        assert.ok(base >= area && base + SIZE <= area + HIGH);
        run.reach(area, base - area, base - area + SIZE);
    }
    const memory = run.memory.buffer;
    const guard = new Uint8Array(memory, low, SIZE).fill(0xbd);
    const actual = new Uint8Array(memory, base, SIZE).fill(0xc5);
    const data = new DataView(memory, base, SIZE);
    const source = new Uint8Array(SIZE).fill(0x73);
    const guest = (width === 8 ? 2 : 1) * HIGH - SIZE;
    const directory = new Uint8Array(memory, root * 4, owner.directoryBytes);
    /** @param {string} method @param {...number} args */
    const raw = (method, ...args)=>owner.state[method](root, ...args);
    /** @param {number} at @param {number} i */
    const word = (at, i)=>data.getUint32(at + 4 * i, true);
    /** @param {number} at @param {number} n */
    const grant = (at, n)=>[...split(base + at), n];
    /** @param {Uint8Array} bytes @param {number} [at] */
    function send(bytes, at = INPUT){
        source.set(bytes, at);
        actual.set(bytes, at);
        return grant(at, bytes.length);
    }
    /** @param {number} token */
    function held(token){
        const at = (raw('pixelInfo', token, 1) >>> 0) + HIGH * raw('pixelInfo', token, 2);
        return new Uint8Array(memory, at, raw('pixelInfo', token, 0));
    }
    /** @param {boolean} gpu */
    function context(gpu){
        /** @type {Draw[]} */
        const draws = [];
        /** @type {number[]} */
        const vertices = [];
        /** @type {number[]} */
        const outputs = [];
        /** @type {Pick<Renderer, 'attach' | 'detach' | 'drawArrays' | 'drawImmediate'
         *     | 'beginFeedback' | 'releaseBuffer'>} */
        const capture = {
            attach(){},
            detach(){},
            releaseBuffer(){},
            beginFeedback(_context, session){
                for (const [k, point] of session.buffers.entries())
                {
                    if (point)
                    {
                        outputs.push(point.buffer.name, point.offset, point.size,
                            session.feedback.strides[k] * 4);
                    }
                }
            },
            drawArrays(_context, request){
                observe(request, draws);
                return true;
            },
            drawImmediate(_context, _scene, _mode, pieces, count){
                for (const piece of pieces)
                {
                    vertices.push(...piece.subarray(0, count * 192 - vertices.length));
                }
            },
        };
        const ref = createGlContext({
            run, raster: false, holds: testHold,
            memory: { guest: portOver(source, {}, width, guest) },
            version: { major: 4, minor: 6, profile: 2, flags: 0 },
            ...(gpu ? { gpu: /** @type {Renderer} */ (capture) } : {}),
        });
        const js = /** @type {Calls} */ (/** @type {unknown} */ (ref));
        const id = owner.create(4, 6, 2, 0, 0, 0);
        const state = new Uint8Array(memory, owner.word(id) * 4, owner.bytes);
        /** @param {string} method @param {...number} args */
        const rust = (method, ...args)=>raw(method, id, ...args);
        ref.attach({ width: 7, height: 5, doubleBuffered: true, depthBits: 24 });
        assert.equal(rust('attach', 7, 5, 1, 24), 0);
        /** @param {string} method */
        function error(method){
            const expected = ref.glGetError();
            assert.equal(rust('glGetError'), expected, method);
            return expected;
        }
        /** @param {string} method @param {number[]} args @param {unknown[]} [values]
         * @param {string} [entry] */
        function call(method, args, values = args, entry = method){
            const expected = js[method](...values);
            const n = rust(entry, ...args);
            assert.equal(n, expected ?? 0, method);
            assert.equal(error(method), 0, method);
            return n;
        }
        /** @param {string} method @param {number} [count] */
        function generate(method, count = 1){
            const names = js[method](count);
            assert.ok(Array.isArray(names));
            assert.equal(rust(method, count, ...grant(400, count * 4)), count);
            assert.deepEqual(Array.from({ length: count }, (_, i)=>word(400, i)), names);
            assert.equal(error(method), 0);
            return /** @type {number[]} */ (names);
        }
        // cold: one oracle and one Rust context per test participant.
        return { ref, js, id, state, draws, vertices, outputs, rust, error, call, generate };
    }
    const a = context(true);
    const b = context(false);
    assert.equal(a.rust('shareLists', b.id), 1);
    b.ref.shareLists(a.ref);
    /** @param {string} method @param {number[]} args @param {number} status */
    function refuse(method, args, status){
        const pages = [directory, a.state, b.state, actual];
        const before = pages.map(page=>page.slice());
        for (let k = 0; k < 2; k++)
        {
            assert.equal(raw(method, ...args), status, method);
            pages.forEach((page, i)=>assert.deepEqual(page, before[i], method));
        }
    }
    /** @param {number} sequence */
    function play(sequence){
        assert.equal(next.imagePlayed(root, sequence), 1);
        assert.equal(raw('commandInfo', sequence, 1), sequence);
        assert.equal(raw('commandInfo', sequence, 4), -17);
    }
    /** @param {number} at @param {number} kind @param {{ id: number }} side */
    function check(at, kind, side){
        const seq = word(at, 2);
        assert.equal(seq, raw('commandInfo', 0, 0));
        assert.deepEqual([word(at, 0), word(at, 3), word(at, 4)], [0x474c5401, kind, side.id]);
        assert.deepEqual([2, 3, 4, 5, 6].map(k=>raw('commandInfo', seq, k) >>> 0),
            [...grant(at, word(at, 1)), side.id, kind]);
        return seq;
    }
    // cold: the Cellar placements and two independent contexts belong to this gate.
    return {
        owner, root, high, width, guest, a, b, raw, word, grant, send, held, refuse, play, check,
        actual, source, next,
        close(){
            a.ref.destroy();
            b.ref.destroy();
            owner.give(a.id);
            owner.give(b.id);
            owner.close();
            if (high)
            {
                assert.ok(guard.every(v=>v === 0xbd));
                run.give(area);
            }
            run.give(low);
            run.close();
        },
    };
}

/** @param {Rig} r */
function inventory(r){
    /** @type {Record<string, number[]>} */
    const entries = {
        recordDraw: [140, 143, 150, 153, 154, 155, 156, 157, 158, 159, 160],
        recordMulti: [161],
        recordIndirect: [162, 163, 164, 165, 166, 167],
        pipelineNames: [292], pipelineDelete: [293], pipelineIs: [294], pipelineBind: [295],
        pipelineStages: [296, 297], pipelineGet: [299],
        feedbackVaryings: [317],
        recordFeedback: [527, 528, 529, 530], feedbackNames: [531, 535], feedbackDelete: [532],
        feedbackIs: [533], feedbackBind: [534], feedbackBuffer: [536], feedbackGet: [537, 538],
    };
    for (const [entry, ids] of Object.entries(entries))
    {
        assert.equal(typeof r.owner.commands[entry], 'function', entry);
        for (const id of ids)
        {
            const [number, method, previous] = OPERATIONS[id - 1];
            assert.equal(number, id);
            assert.equal(previous, -3, method);
            assert.equal(typeof r.a.js[method], 'function', method);
        }
    }
    const extra = ['feedbackInputs', 'recordProgram', 'recordImmediate', 'recordQuery',
        'recordFence', 'recordWait', 'recordBarrier', 'commandInfo', 'commandHolds',
        'commandPending'];
    assert.deepEqual(Object.keys(r.owner.commands).sort(), [...Object.keys(entries), ...extra]
        .sort());
}

/** @param {Rig} r @param {number} [length] */
function mapping(r, length = 2048){
    const row = new Uint32Array([...split(r.guest + INPUT), ...r.grant(INPUT, length)]);
    return r.send(new Uint8Array(row.buffer), MAP);
}

/** @param {Rig} r @param {number} at @param {number[]} args */
function submit(r, at, args){
    const { a, grant, word } = r;
    const size = a.rust('recordDraw', ...args, ...NIL);
    assert.ok(size > 0 && size < 65536, 'recordDraw size ' + size);
    const before = r.actual[at - 1];
    const after = r.actual[at + size];
    assert.equal(r.next.recordDraw(r.root, a.id, ...args, ...grant(at, size)), size);
    assert.equal(word(at, 1), size);
    assert.equal(r.actual[at - 1], before);
    assert.equal(r.actual[at + size], after);
    assert.equal(a.error('draw'), 0);
    return r.check(at, 7, a);
}

/** @param {Rig} r */
function clients(r){
    inventory(r);
    const { a, guest, word, actual, grant, refuse } = r;
    const position = guest + INPUT;
    const color = position + 512;
    const index = color + 512;
    a.call('glVertexPointer', [2, F, 12, ...split(position)], [2, F, 12, position]);
    a.call('glColorPointer', [4, U8, 4, ...split(color)], [4, U8, 4, color]);
    a.call('glEnableClientState', [GL.VERTEX_ARRAY]);
    a.call('glEnableClientState', [GL.COLOR_ARRAY]);
    const arrays = [0, 4, 3, 5, 0, 0, 0, 3, 0, 2, 0, 0, 0];
    const table = mapping(r);
    const command = 'recordDraw';
    const args = [...arrays, ...table];
    const size = a.rust(command, ...args, ...NIL);
    assert.ok(size > 0);
    refuse(command, [0, ...args, ...grant(OUT, size)], -1);
    a.state[0] ^= 1;
    try
    {
        refuse(command, [a.id, ...args, ...grant(OUT, size)], -1);
    }
    finally
    {
        a.state[0] ^= 1;
    }
    refuse(command, [a.id, ...args, -1, -1, size], -2);
    refuse(command, [a.id, ...args, ...grant(OUT, size - 1)], -2);
    refuse(command, [a.id, ...args, ...grant(MAP, size)], -2);
    refuse(command, [a.id, ...args, ...grant(INPUT + 20, size)], -2);
    refuse(command, [a.id, ...args, ...split(r.b.state.byteOffset - size + 1), size], -2);
    refuse(command, [a.id, ...arrays, ...grant(MAP, 19), ...grant(OUT, size)], -2);
    refuse(command, [a.id, ...arrays, ...mapping(r, 64), ...grant(OUT, size)], -2);
    mapping(r);
    a.call('resize', [0, 0]);
    refuse(command, [a.id, ...args, ...grant(OUT, size)], -18);
    a.call('resize', [7, 5]);
    a.js.glDrawArraysInstancedBaseInstance(4, 3, 5, 3, 2);
    const seq = submit(r, OUT, args);
    assert.equal(a.draws.length, 1);
    assert.deepEqual(Array.from({ length: 8 }, (_, k)=>word(OUT, 15 + k)), a.draws[0].fields);
    assert.equal(word(OUT, 23), 3);
    assert.equal(word(OUT, 24), 7);
    r.play(seq);
    for (const [mode, first, count] of [[15, 0, 1], [4, -1, 2], [4, 0, -1]])
    {
        a.js.glDrawArrays(mode, first, count);
        const invalid = [0, mode, first, count, 0, 0, 0, 1, 0, 0, 0, 0, 0];
        assert.equal(a.rust(command, ...invalid, ...table, ...NIL), 0);
        assert.ok(a.error('glDrawArrays') > 0);
    }
    const pick = numbers(0x6302);
    a.call('glEnable', [0x8f9d]);
    for (let k = 0; k < 30; k++)
    {
        const divisor = 1 + pick(4);
        const instances = 1 + pick(9);
        const base = 1 + pick(4);
        const bias = pick(5) - 2;
        const type = [U8, GL.UNSIGNED_SHORT, GL.UNSIGNED_INT][k % 3];
        const width = 1 << (k % 3);
        const stop = k % 2 ? 2 ** (width * 8) - 1 : 71;
        const values = [stop, 3, 4, 5, stop, stop, 5, 3, 6, 8, stop];
        const n = values.length;
        const bytes = Uint8Array.from({ length: 2048 }, ()=>pick(256));
        const data = new DataView(bytes.buffer);
        values.forEach((v, j)=>{
            const at = 1024 + j * width;
            if (width === 1)
            {
                data.setUint8(at, v);
            }
            else if (width === 2)
            {
                data.setUint16(at, v, true);
            }
            else
            {
                data.setUint32(at, v, true);
            }
        });
        r.send(bytes);
        a.call('glVertexAttribDivisor', [3, divisor]);
        a.call('glPrimitiveRestartIndex', [71]);
        a.call(k % 2 ? 'glEnable' : 'glDisable', [0x8d69]);
        const mode = pick(7);
        const draw = [1, mode, 0, n, type, ...split(index), instances, bias, base, 0, 0, 0];
        if (!k)
        {
            refuse(command, [a.id, ...draw, ...mapping(r, 1024 + n - 1), ...NIL], -2);
            mapping(r);
            const bad = draw.slice();
            bad[6] = -1;
            refuse(command, [a.id, ...bad, ...table, ...NIL], -2);
        }
        a.draws.length = 0;
        a.js.glDrawElementsInstancedBaseVertexBaseInstance(mode, n, type, index, instances,
            bias, base);
        const sequence = submit(r, OUT, [...draw, ...table]);
        assert.equal(a.draws.length, 2);
        assert.equal(word(OUT, 25), a.draws.length);
        const runs = OUT + word(OUT, 30);
        const indices = OUT + word(OUT, 29);
        const payload = OUT + word(indices, 5);
        assert.equal(word(OUT, 26), 9);
        assert.equal(word(indices, 6), width * n);
        assert.equal(word(indices, 12), k % 2 + 1);
        assert.equal(word(indices, 13), stop);
        assert.deepEqual(actual.slice(payload, payload + n * width),
            bytes.slice(1024, 1024 + n * width));
        for (const [i, request] of a.draws.entries())
        {
            const start = word(runs, 2 * i);
            const count = word(runs, 2 * i + 1);
            const fields = Array.from({ length: 8 }, (_, j)=>word(OUT, 15 + j));
            fields[2] = count;
            fields[5] |= 0;
            assert.deepEqual(fields, request.fields);
            assert.equal(index + start * width, request.offset);
            const from = payload + start * width;
            assert.deepEqual(actual.slice(from, from + count * width), request.bytes);
        }
        const end = OUT + word(OUT, 1);
        const saved = actual.slice(OUT, end);
        actual.fill(0x42, INPUT, INPUT + bytes.length);
        let row = OUT + word(OUT, 31);
        for (const [i, expected] of a.draws[0].arrays.entries())
        {
            const address = word(row, 16) + HIGH * word(row, 17);
            assert.deepEqual([word(row, 2), address, word(row, 9), word(row, 10),
                word(row, 11), word(row, 13)], expected);
            const from = i ? base : 3 + bias;
            const span = i ? 4 * (1 + Math.floor((instances - 1) / divisor)) : 5 * 12 + 8;
            assert.equal(word(row, 14), from);
            assert.equal(word(row, 6), span);
            const offset = (i ? 512 : 0) + from * word(row, 11);
            const start = OUT + word(row, 5);
            assert.deepEqual(actual.slice(start, start + span),
                bytes.slice(offset, offset + span));
            row += word(row, 0);
        }
        assert.equal(row, end);
        assert.deepEqual(actual.slice(OUT, end), saved);
        r.play(sequence);
    }
}

/** @param {Rig} r @param {number} target @param {Uint8Array} data */
function buffer(r, target, data){
    const [name] = r.a.generate('glGenBuffersARB');
    r.a.call('glBindBufferARB', [target, name]);
    r.a.call('glBufferDataARB', [target, data.length, ...r.send(data), GL.STATIC_DRAW],
        [target, data.length, data, GL.STATIC_DRAW]);
    return name;
}

/** @param {Rig} r */
function buffers(r){
    const { a, b, raw, refuse, grant, word } = r;
    const bytes = Uint8Array.from({ length: 64 }, (_, k)=>k);
    const indices = Uint8Array.of(71, 0, 1, 2, 1);
    const vbo = buffer(r, ARRAY, bytes);
    a.call('glVertexPointer', [2, F, 8, 0, 0], [2, F, 8, 0]);
    a.call('glEnableClientState', [GL.VERTEX_ARRAY]);
    const ebo = buffer(r, ELEMENT, indices);
    const index = a.rust('pixelToken', ELEMENT, 0);
    const vertex = raw('pixelDevice', a.rust('pixelToken', ARRAY, 0));
    assert.ok(vertex > 0 && index > 0);
    const args = [1, 4, 0, 3, U8, 1, 0, 4, 1, 2, 0, 0, 0, ...NIL];
    refuse('recordDraw', [a.id, ...args, ...grant(OUT, 65536)], -16);
    refuse('commandPending', [a.id, 7, 1, 0, 0], vertex);
    refuse('pixelSupply', [vertex, ...grant(INPUT, bytes.length - 1)], -2);
    assert.equal(raw('pixelSupply', vertex, ...r.send(bytes)), 1);
    assert.equal(a.rust('commandPending', 7, 1, 0, 0), 0);
    const tooMany = args.slice();
    tooMany[3] = 5;
    refuse('recordDraw', [a.id, ...tooMany, ...NIL], -18);
    a.js.glDrawElementsInstancedBaseVertexBaseInstance(4, 3, U8, 1, 4, 1, 2);
    const seq = submit(r, OUT, args);
    assert.equal(a.draws.length, 1);
    assert.deepEqual(Array.from({ length: 8 }, (_, k)=>word(OUT, 15 + k)), a.draws[0].fields);
    assert.deepEqual(a.draws[0].bytes, indices.slice(1, 4));
    assert.equal(word(OUT, 7), 2);
    for (const [field, name, token] of [[29, ebo, index], [31, vbo, vertex]])
    {
        const row = OUT + word(OUT, field);
        assert.equal(word(row, 2), name);
        assert.ok(word(row, 3) > 0);
        assert.equal(word(row, 4), token);
        assert.equal(raw('pixelRelease', token), 0);
        assert.equal(raw('pixelInfo', token, 4), 1);
    }
    const saved = r.actual.slice(OUT, OUT + word(OUT, 1));
    b.call('glBindBufferARB', [ARRAY, vbo]);
    const change = new Uint8Array(64).fill(0xff);
    b.call('glBufferSubDataARB', [ARRAY, 0, 0, 64, ...r.send(change)], [ARRAY, 0, 64, change]);
    assert.notEqual(b.rust('pixelToken', ARRAY, 0), vertex);
    const removed = new Uint32Array([vbo, ebo]);
    b.call('glDeleteBuffersARB', [2, ...r.send(new Uint8Array(removed.buffer))], [[vbo, ebo]]);
    assert.deepEqual(r.held(vertex), bytes);
    assert.deepEqual(r.held(index), indices);
    assert.deepEqual(r.actual.slice(OUT, OUT + saved.length), saved);
    r.play(seq);
    assert.equal(raw('pixelInfo', vertex, 0), -1);
    assert.equal(raw('pixelInfo', index, 0), -1);
}

const FRAGMENT = `#version 430
uniform sampler2D blockTex;
uniform samplerCube cubeTex;
uniform sampler2DMS multiTex;
uniform sampler2D sliceTex;
uniform float gain;
out vec4 c;
void main(){
    c = texture(blockTex, vec2(0.5)) + texture(cubeTex, vec3(1.0))
        + texelFetch(multiTex, ivec2(0), 0) + gain * texture(sliceTex, vec2(0.5));
}`;
const VERTEX = `#version 330
layout(location = 0) in vec4 pos;
out vec3 normal;
void main(){ normal = pos.xyz; gl_Position = pos; }`;

/** @param {string} source */
function packed(source){
    const text = new TextEncoder().encode(source);
    const data = new Uint8Array(text.length + 4);
    new DataView(data.buffer).setUint32(0, text.length, true);
    data.set(text, 4);
    return data;
}

/** @param {Rig} r @param {boolean} withFeedback */
function install(r, withFeedback){
    const { a, send, owner } = r;
    const p = a.call('glCreateProgram', []);
    const stage = withFeedback ? GL.VERTEX_SHADER : GL.FRAGMENT_SHADER;
    const shader = a.call('glCreateShader', [stage]);
    const source = withFeedback ? VERTEX : FRAGMENT;
    a.call('glShaderSource', [shader, 1, ...send(packed(source))], [shader, [source]]);
    const compiled = compileShader([source], withFeedback ? 'vertex' : 'fragment');
    const unit = compiled.unit;
    assert.ok(unit, compiled.log);
    const log = new TextEncoder().encode(compiled.log);
    const revision = a.rust('programRevision', shader);
    a.call('glCompileShader', [shader, revision, 170, ...send(log), log.length], [shader]);
    a.call('glAttachShader', [p, shader]);
    if (withFeedback)
    {
        const request = packed('normal');
        const args = [p, 0x8c8c, 1, ...send(request)];
        r.refuse('feedbackVaryings', [a.id, p, 0x8c8c, 1, ...r.grant(INPUT, 9)], -2);
        a.call('glTransformFeedbackVaryings', args, [p, ['normal'], 0x8c8c], 'feedbackVaryings');
        r.actual.fill(0x5c, INPUT, INPUT + request.length);
        const bytes = 12 + request.length;
        r.refuse('feedbackInputs', [a.id, p, ...r.grant(1001, bytes - 1)], -bytes);
        assert.equal(a.rust('feedbackInputs', p, ...r.grant(1001, bytes)), bytes);
        assert.deepEqual([0, 1, 2].map(k=>r.word(1001, k)),
            [a.rust('programRevision', p), 0x8c8c, 1]);
        assert.deepEqual(r.actual.slice(1013, 1001 + bytes), request);
    }
    const varyings = { names: ['normal'], mode: /** @type {const} */ ('interleaved') };
    const link = linkProgram({
        vertex: withFeedback ? [unit] : [],
        fragment: withFeedback ? [] : [unit],
        attribBindings: new Map(),
        ...(withFeedback ? { feedback: varyings } : {}),
    });
    assert.ok(link.ok, link.log);
    const linked = link.program;
    function relink(){
        const ticket = a.rust('programRevision', p);
        const blob = metadata(owner.programs, linked, ticket);
        const message = new TextEncoder().encode(link.log);
        a.call('glLinkProgram', [p, ticket, ...send(blob), blob.length,
            ...send(message, 18200), message.length], [p]);
        assert.deepEqual(a.js.glGetProgramiv(p, GL.LINK_STATUS), [1]);
        return blob;
    }
    const blob = relink();
    a.call('glUseProgram', [p]);
    // cold: compiler output kept for byte comparison across a replacement link.
    return { p, shader, blob, relink };
}

/** @param {Rig} r */
function textures(r){
    const { a, b, word, raw, check, grant, refuse, actual } = r;
    const [blocks, cube, ms, parent, view] = a.generate('glGenTextures', 5);
    const tile = new Uint8Array(8).fill(33);
    /** @param {number} unit @param {number} target @param {number} name */
    function bind(unit, target, name){
        a.call('glActiveTextureARB', [GL.TEXTURE0 + unit]);
        a.call('glBindTexture', [target, name]);
    }
    /** @param {Side} side @param {number} target @param {Uint8Array} bytes */
    function upload(side, target, bytes){
        const args = [target, 0, 0x83f1, 4, 4, 0, 8];
        side.call('glCompressedTexImage2DARB', [...args, ...r.send(bytes)], [...args, bytes]);
    }
    bind(0, T, blocks);
    upload(a, T, tile);
    bind(1, 0x8513, cube);
    for (let i = 0; i < 6; i++)
    {
        upload(a, 0x8515 + i, new Uint8Array(8).fill(i + 1));
    }
    bind(2, 0x9100, ms);
    a.call('glTexStorageMultisample', [0x9100, 4, GL.RGBA8, 4, 4, 1, 1]);
    bind(3, T, parent);
    a.call('glTexStorage2D', [T, 2, GL.RGBA8, 4, 4]);
    a.call('glTextureView', [view, T, parent, GL.RGBA8, 1, 1, 0, 1]);
    bind(3, T, view);
    const { p, shader, blob } = install(r, false);
    const samplers = ['blockTex', 'cubeTex', 'multiTex', 'sliceTex'];
    for (const [unit, name] of samplers.entries())
    {
        const location = Number(a.js.glGetUniformLocation(p, name));
        assert.ok(location >= 0);
        a.call('uniform', [location, unit], [location, 1, [unit], 'i', 1], 'glUniform1i');
    }
    const loc = Number(a.js.glGetUniformLocation(p, 'gain'));
    assert.ok(loc >= 0);
    a.call('uniform', [loc, 2.5], [loc, 1, [2.5], 'f', 1], 'glUniform1f');
    const live = /** @type {import('../glsl-link.js').Executable} */ (a.js.programInUse());
    const words = live.linked.storeWords;
    const start = 4 * (18 + 20 * new DataView(blob.buffer).getUint32(20, true));
    blob.set(live.store.subarray(0, words * 4), start);
    const exe = a.rust('programIdentity', p, 1);
    const serial = a.rust('programIdentity', shader, 0);
    const compiled = a.rust('programIdentity', shader, 1);
    a.call('glDetachShader', [p, shader]);
    a.call('glDeleteShader', [shader]);
    assert.equal(b.call('glCreateShader', [GL.FRAGMENT_SHADER]), shader);
    assert.ok(b.rust('programIdentity', shader, 0) > serial);
    const pending = raw('pixelDevice', a.rust('pixelNamedToken', blocks, 0, 0));
    assert.ok(pending > 0);
    refuse('recordProgram', [a.id, ...grant(OUT, 65536)], -16);
    refuse('commandPending', [a.id, 9, 0, 0, 0], pending);
    assert.equal(raw('pixelSupply', pending, ...r.send(tile)), 1);
    const bytes = a.rust('recordProgram', ...NIL);
    assert.ok(bytes > 0 && bytes < 65536);
    refuse('recordProgram', [a.id, ...grant(OUT, bytes - 1)], -2);
    assert.equal(a.rust('recordProgram', ...grant(OUT, bytes)), bytes);
    const first = check(OUT, 9, a);
    assert.equal(word(OUT, 7), 9);
    const ctrl = OUT + word(OUT, 14);
    const link = OUT + word(ctrl, 6);
    assert.equal(word(link, 2), p);
    assert.equal(word(link, 3), a.rust('programIdentity', p, 0));
    assert.equal(word(link, 4), exe);
    assert.equal(word(link, 5), a.rust('programIdentity', p, 2));
    assert.equal(word(link, 9), 1);
    assert.deepEqual([12, 13, 14, 15, 16].map(i=>word(link, i)),
        [shader, serial, GL.FRAGMENT_SHADER, compiled, 170]);
    const data = link + word(link, 6);
    assert.deepEqual(actual.slice(data, data + word(link, 7)), blob);
    assert.equal(word(link, 8), 4);
    let at = data + blob.length;
    /** @type {number[]} */
    const tokens = [];
    /** @type {Uint8Array[]} */
    const saved = [];
    for (let k = 0; k < 4; k++)
    {
        const unit = word(at, 3);
        const name = [blocks, cube, ms, view][unit];
        assert.equal(word(at, 4), name);
        assert.ok(word(at, 5) > 0);
        const count = word(at, 9);
        assert.equal(count, unit === 1 ? 6 : 1);
        for (let i = 0; i < count; i++)
        {
            const row = at + 80 + word(at, 8) + i * 80;
            const face = Math.floor(word(row, 2) / 32);
            const token = word(row, 0);
            assert.ok(token > 0);
            assert.equal(token, a.rust('pixelNamedToken', name, 0, face));
            assert.equal(word(row, 13), unit === 2 ? 4 : 0);
            assert.equal(word(row, 12), unit < 2 ? 8 : 0);
            if (unit === 3)
            {
                assert.equal(word(row, 2), 1);
                assert.notEqual(word(row, 9), word(at, 5));
                assert.equal(word(row, 16), GL.RGBA8);
            }
            if (unit < 2)
            {
                const expected = unit === 0 ? tile : new Uint8Array(8).fill(face + 1);
                assert.deepEqual(r.held(token), expected);
            }
            tokens.push(token);
            saved.push(r.held(token).slice());
        }
        at += word(at, 0);
    }
    assert.equal(at, OUT + bytes);
    const immutable = actual.slice(OUT, at);
    const position = r.guest + INPUT;
    a.call('glVertexPointer', [2, F, 8, ...split(position)], [2, F, 8, position]);
    a.call('glEnableClientState', [GL.VERTEX_ARRAY]);
    a.js.glDrawArrays(4, 0, 3);
    const seq = submit(r, NEXT, [0, 4, 0, 3, 0, 0, 0, 1, 0, 0, 0, 0, 0, ...mapping(r)]);
    assert.equal(raw('commandHolds', exe), 2);
    assert.equal(word(NEXT, 7), 9);
    b.call('glBindTexture', [T, blocks]);
    upload(b, T, new Uint8Array(8).fill(92));
    b.call('glBindTexture', [T, parent]);
    bind(0, T, parent);
    a.call('glDeleteProgram', [p]);
    a.call('glUseProgram', [0]);
    assert.equal(a.call('glIsProgram', [p]), 0);
    assert.equal(b.call('glCreateProgram', []), p);
    assert.ok(b.rust('programIdentity', p, 0) > word(link, 3));
    assert.equal(b.rust('programIdentity', p, 1), 0);
    const removed = new Uint32Array([blocks]);
    b.call('glDeleteTextures', [1, ...r.send(new Uint8Array(removed.buffer))], [[blocks]]);
    b.call('glBindTexture', [T, blocks]);
    upload(b, T, new Uint8Array(8).fill(54));
    assert.notEqual(b.rust('pixelNamedToken', blocks, 0, 0), pending);
    assert.deepEqual(actual.slice(OUT, at), immutable);
    refuse('imagePlayed', [seq], -17);
    for (const [i, token] of tokens.entries())
    {
        assert.equal(raw('pixelInfo', token, 4), 2);
        assert.deepEqual(r.held(token), saved[i]);
    }
    r.play(first);
    r.owner.give(a.id);
    r.owner.give(b.id);
    for (const [i, token] of tokens.entries())
    {
        assert.equal(raw('pixelInfo', token, 4), 1);
        assert.deepEqual(r.held(token), saved[i]);
    }
    assert.equal(raw('commandHolds', exe), 1);
    r.play(seq);
    assert.equal(raw('commandHolds', exe), 0);
    for (const token of tokens)
    {
        assert.equal(raw('pixelInfo', token, 0), -1);
    }
}

/** @param {Rig} r */
function feedback(r){
    const { a, grant, word, raw, refuse, check } = r;
    const { p, relink } = install(r, true);
    const target = 0x8c8e;
    const name = buffer(r, ARRAY, new Uint8Array(256));
    const objects = a.js.glCreateTransformFeedbacks(1);
    assert.equal(a.rust('feedbackNames', 1, 1, ...grant(400, 4)), 1);
    const object = word(400, 0);
    assert.deepEqual([object], objects);
    a.call('glIsTransformFeedback', [object], [object], 'feedbackIs');
    a.call('transformFeedbackBuffer', [object, 0, name, 1, 4, 0, 120, 0],
        [object, 0, name, 4, 120], 'feedbackBuffer');
    a.call('glBindTransformFeedback', [0x8e22, object], [0x8e22, object], 'feedbackBind');
    assert.equal(a.rust('feedbackGet', object, 0x8c8f, 0, ...grant(500, 4)), 1);
    assert.deepEqual([word(500, 0)], a.js.transformFeedbackIndexed(object, 0x8c8f, 0, false));
    const token = a.rust('pixelToken', ARRAY, 0);
    const exe = a.rust('programIdentity', p, 1);
    const method = 'recordFeedback';
    refuse(method, [a.id, 0, 4, ...grant(OUT, 287)], -2);
    a.js.glBeginTransformFeedback(4);
    assert.equal(a.rust(method, 0, 4, ...grant(OUT, 288)), 288);
    assert.equal(a.error(method), 0);
    const begin = check(OUT, 16, a);
    assert.equal(word(OUT, 11), object);
    assert.deepEqual([4, 6, 7, 10].map(i=>word(OUT + 128, i)), a.outputs);
    assert.equal(word(OUT + 128, 6), 4);
    assert.equal(word(OUT + 128, 7), 120);
    assert.equal(word(OUT + 128, 10), 12);
    assert.equal(word(OUT + 208, 0), token);
    a.js.glUseProgram(0);
    assert.equal(a.rust('glUseProgram', 0), 0);
    assert.equal(a.error('glUseProgram'), 0x502);
    a.js.glBindBufferBase(target, 0, 0);
    assert.equal(a.rust('glBindBufferBase', target, 0, 0), 0);
    assert.equal(a.error('glBindBufferBase'), 0x502);
    a.call('glVertexPointer', [2, F, 8, 0, 0], [2, F, 8, 0]);
    a.call('glEnableClientState', [GL.VERTEX_ARRAY]);
    a.js.glDrawArrays(4, 0, 3);
    const seq = submit(r, NEXT, [0, 4, 0, 3, 0, 0, 0, 1, 0, 0, 0, 0, 0, ...NIL]);
    assert.equal(word(NEXT + word(NEXT, 14), 26), begin);
    assert.equal(word(NEXT, 7), 2);
    const copy = r.actual.slice(NEXT, NEXT + word(NEXT, 1));
    const actions = ['glPauseTransformFeedback', 'glResumeTransformFeedback',
        'glEndTransformFeedback'];
    for (const [k, action] of actions.entries())
    {
        const at = END + k * 512;
        a.js[action]();
        assert.equal(a.rust(method, k + 1, 0, ...grant(at, 512)), k === 1 ? 288 : 128);
        assert.equal(a.error(action), 0);
        check(at, 17 + k, a);
        assert.equal(word(at, 9), begin);
        if (k === 0)
        {
            a.call('glBindBufferRange', [target, 0, name, 64, 0, 60, 0],
                [target, 0, name, 64, 60]);
        }
        if (k === 1)
        {
            assert.equal(word(at + 128, 6), 4);
            assert.equal(word(at + 128, 7), 120);
        }
        for (const q of [0x8e23, 0x8e24])
        {
            assert.equal(a.rust('glGetIntegerv', q, ...grant(400, 4)), 1);
            assert.deepEqual([word(400, 0)], a.js.glGetIntegerv(q));
        }
    }
    // The last ACTIVE query wrote zero into the original name grant.
    assert.equal(word(400, 0), 0);
    const names = new Uint32Array([object]);
    r.send(new Uint8Array(names.buffer), 400);
    assert.deepEqual([word(400, 0)], objects);
    a.call('glDeleteTransformFeedbacks', [1, ...grant(400, 4)], [[object]], 'feedbackDelete');
    assert.equal(a.call('glIsTransformFeedback', [object], [object], 'feedbackIs'), 0);
    assert.equal(a.rust('glGetIntegerv', 0x8e25, ...grant(500, 4)), 1);
    assert.deepEqual([word(500, 0)], a.js.glGetIntegerv(0x8e25));
    assert.equal(a.error('glGetIntegerv'), 0);
    assert.equal(raw('commandHolds', exe), 5);
    assert.equal(raw('pixelInfo', token, 4), 4);
    relink();
    assert.notEqual(a.rust('programIdentity', p, 1), exe);
    assert.equal(raw('commandHolds', exe), 5);
    assert.equal(raw('pixelInfo', token, 4), 4);
    assert.deepEqual(r.actual.slice(NEXT, NEXT + copy.length), copy);
    refuse('imagePlayed', [seq], -17);
    const remaining = [3, 1, 1, 0, 0];
    for (let k = 0; k < 5; k++)
    {
        r.play(begin + k);
        assert.equal(raw('commandHolds', exe), 4 - k);
        assert.equal(raw('pixelInfo', token, 4), remaining[k]);
    }
    assert.equal(raw('pixelInfo', token, 4), 0);
}

/** @param {Rig} r */
function pipelines(r){
    const { a, raw, grant, send, word } = r;
    const source = '#version 330\nuniform vec4 tint; out vec4 c; '
        + 'void main(){ c = tint; }';
    const compiled = compileShader([source], 'fragment');
    assert.ok(compiled.unit, compiled.log);
    const link = linkProgram({ vertex: [], fragment: [compiled.unit], attribBindings: new Map() });
    assert.ok(link.ok, link.log);
    const ticket = a.rust('programTicket');
    const blob = metadata(r.owner.programs, link.program, ticket);
    const log = new TextEncoder().encode(compiled.log + link.log);
    const stage = GL.FRAGMENT_SHADER;
    const p = a.call('glCreateShaderProgramv', [stage, 1, ...send(packed(source)), ticket,
        ...send(blob, 9000), blob.length, ...send(log, 18000), log.length], [stage, [source]]);
    const names = a.js.genProgramPipelines(1, false);
    assert.equal(a.rust('pipelineNames', 1, 0, ...grant(401, 4)), 1);
    const name = word(401, 0);
    assert.deepEqual([name], names);
    a.call('glIsProgramPipeline', [name], [name], 'pipelineIs');
    a.call('glBindProgramPipeline', [name], [name], 'pipelineBind');
    a.call('glIsProgramPipeline', [name], [name], 'pipelineIs');
    a.call('glUseProgramStages', [name, 2, p, 0], [name, 2, p], 'pipelineStages');
    a.call('glActiveShaderProgram', [name, 0, p, 1], [name, p], 'pipelineStages');
    assert.equal(a.rust('pipelineGet', name, stage, ...grant(500, 4)), 1);
    assert.deepEqual([word(500, 0)], a.js.glGetProgramPipelineiv(name, stage));
    a.call('uniform', [0, 3, 2, 1, 4], [0, 1, [3, 2, 1, 4], 'f', 4], 'glUniform4f');
    const exe = a.rust('programIdentity', p, 1);
    const size = a.rust('recordProgram', ...grant(OUT, 65536));
    assert.ok(size > 0);
    const seq = r.check(OUT, 9, a);
    const ctrl = OUT + word(OUT, 14);
    const row = OUT + word(ctrl, 6);
    assert.equal(word(ctrl, 7), name);
    assert.equal(word(row, 1), 16);
    const at = row + word(row, 6);
    const values = at + 72 + word(at, 5) * 80;
    const view = new DataView(r.actual.buffer, r.actual.byteOffset + values, 16);
    const record = Array.from({ length: 4 }, (_, i)=>view.getFloat32(i * 4, true));
    const live = /** @type {import('../glsl-link.js').Executable} */ (a.js.programInUse());
    assert.deepEqual(record, Array.from(live.floats.subarray(0, 4)));
    a.call('glDeleteProgram', [p]);
    assert.equal(a.call('glIsProgram', [p]), 0);
    // Reuse the temporary shader and program names while the old stages are still bound.
    r.b.call('glCreateShader', [stage]);
    assert.equal(r.b.call('glCreateProgram', []), p);
    assert.ok(a.rust('programIdentity', p, 0) > word(row, 3));
    assert.equal(a.rust('programIdentity', p, 1), 0);
    assert.equal(a.rust('pipelineGet', name, stage, ...grant(500, 4)), 1);
    assert.deepEqual([word(500, 0)], a.js.glGetProgramPipelineiv(name, stage));
    assert.equal(a.error('glGetProgramPipelineiv'), 0);
    assert.equal(a.rust('recordProgram', ...grant(NEXT, 65536)), size);
    const second = r.check(NEXT, 9, a);
    const retained = NEXT + word(NEXT + word(NEXT, 14), 6);
    assert.equal(word(retained, 3), word(row, 3));
    assert.equal(word(retained, 4), exe);
    assert.equal(raw('commandHolds', exe), 2);
    a.call('glDeleteProgramPipelines', [1, ...grant(401, 4)], [[name]], 'pipelineDelete');
    assert.equal(a.rust('recordProgram', ...NIL), 0);
    assert.equal(raw('commandHolds', exe), 2);
    r.play(seq);
    assert.equal(raw('commandHolds', exe), 1);
    r.play(second);
    assert.equal(raw('commandHolds', exe), 0);
}

/** @param {Rig} r */
function order(r){
    const { a, b, raw, grant, word, check, refuse, actual } = r;
    const query = GL.SAMPLES_PASSED;
    const [name] = b.generate('glGenQueries');
    assert.equal(b.rust('deviceQueries'), 0);
    refuse('recordQuery', [b.id, 0, query, 0, name, ...grant(OUT, 127)], -2);
    b.js.glBeginQuery(query, name);
    assert.equal(b.rust('recordQuery', 0, query, 0, name, ...grant(OUT, 128)), 128);
    assert.equal(b.error('glBeginQuery'), 0);
    assert.equal(check(OUT, 10, b), 1);
    assert.equal(word(OUT, 10), name);
    b.js.glClear(0x4000);
    const image = b.rust('imageClear', 0x4000, ...grant(NEXT, 65536));
    assert.ok(image > 0);
    assert.equal(b.error('glClear'), 0);
    assert.equal(check(NEXT, 5, b), 2);
    assert.deepEqual([10, 11, 15].map(i=>word(NEXT, i)), [7, 5, 0x4000]);
    assert.equal(a.rust('reserveImmediate', ...grant(INPUT, 4096)), 0);
    a.call('glBegin', [4]);
    for (let k = 0; k < 3; k++)
    {
        a.call('glVertex2f', [k, k + 1]);
    }
    const size = a.rust('recordImmediate', ...NIL);
    assert.ok(size > 0 && size < 65536);
    refuse('recordImmediate', [a.id, ...grant(END, size - 1)], -2);
    refuse('recordImmediate', [a.id, ...grant(INPUT, size)], -2);
    a.js.glEnd();
    assert.equal(a.rust('recordImmediate', ...grant(END, size)), size);
    assert.equal(a.error('glEnd'), 0);
    assert.equal(check(END, 8, a), 3);
    const start = END + word(END, 29);
    actual.fill(0, INPUT, INPUT + 4096);
    assert.equal(word(start, 0), 0x474c4901);
    assert.equal(a.vertices.length, 576);
    assert.deepEqual(actual.slice(start + 32, start + 608), Uint8Array.from(a.vertices));
    b.js.glEndQuery(query);
    const end = OUT + 128;
    assert.equal(b.rust('recordQuery', 1, query, 0, 0, ...grant(end, 128)), 128);
    assert.equal(b.error('glEndQuery'), 0);
    assert.equal(check(end, 11, b), 4);
    assert.equal(word(end, 11), word(OUT, 11));
    const issue = word(end, 12);
    assert.equal(issue, b.rust('queryIssue'));
    const fence = end + 128;
    refuse('recordFence', [b.id, 0x9117, 0, ...grant(fence, 127)], -2);
    const sync = b.call('glFenceSync', [0x9117, 0, ...grant(fence, 128)],
        [0x9117, 0], 'recordFence');
    assert.equal(check(fence, 13, b), 5);
    assert.equal(word(fence, 8), sync);
    const wait = fence + 128;
    a.js.glWaitSync(sync, 0, Number.MAX_SAFE_INTEGER);
    assert.equal(a.rust('recordWait', sync, 0, -1, -1, ...grant(wait, 128)), 128);
    assert.equal(a.error('glWaitSync'), 0);
    assert.equal(check(wait, 14, a), 6);
    assert.equal(word(wait, 9), word(fence, 9));
    refuse('imagePlayed', [0], -17);
    refuse('imagePlayed', [7], -17);
    refuse('imagePlayed', [2], -17);
    refuse('completeQuery', [b.id, issue, 52, 0], 0);
    refuse('signalSync', [a.id, sync], 0);
    refuse('recordBarrier', [b.id, 1, 0, ...grant(wait, 128)], -2);
    const result = 0x8866;
    refuse('glGetQueryObjectuiv', [b.id, name, result, ...grant(500, 4)], -15);
    const { p } = install(r, true);
    const exe = a.rust('programIdentity', p, 1);
    const program = END + 65536;
    assert.ok(a.rust('recordProgram', ...grant(program, SIZE - program)) > 0);
    assert.equal(check(program, 9, a), 7);
    for (let k = 8; k <= 32; k++)
    {
        const at = wait + 128 * (k - 6);
        a.js.glMemoryBarrier(1, false);
        assert.equal(a.rust('recordBarrier', 3, 1, ...grant(at, 128)), 128);
        assert.equal(a.error('glMemoryBarrier'), 0);
        assert.deepEqual([word(at, 8), word(at, 9)], [3, 1]);
        assert.equal(check(at, 15, a), k);
    }
    refuse('recordBarrier', [a.id, 2, 0, ...grant(INPUT, 128)], -13);
    r.play(1);
    refuse('imagePlayed', [1], -17);
    assert.equal(a.rust('recordBarrier', 2, 0, ...grant(INPUT, 128)), 128);
    assert.equal(check(INPUT, 15, a), 33);
    r.play(2);
    r.play(3);
    r.play(4);
    const answer = b.js.glGetQueryObject(name, result);
    assert.ok(Array.isArray(answer));
    assert.equal(b.rust('completeQuery', issue, answer[0], 0), 1);
    assert.equal(b.rust('completeQuery', issue, answer[0], 0), 0);
    assert.equal(b.rust('glGetQueryObjectuiv', name, result, ...grant(500, 4)), 1);
    assert.deepEqual([word(500, 0)], answer);
    r.play(5);
    assert.equal(a.rust('signalSync', sync), 1);
    assert.equal(a.rust('signalSync', sync), 0);
    r.owner.give(a.id);
    r.owner.give(b.id);
    assert.equal(r.owner.word(a.id), 0);
    assert.equal(r.owner.word(b.id), 0);
    for (let k = 6; k <= 33; k++)
    {
        r.play(k);
        assert.equal(raw('commandHolds', exe), Number(k < 7));
    }
}

/** @param {Rig} r */
function multi(r){
    const { a, guest, width, grant, send, word, refuse } = r;
    const at = guest + INPUT;
    a.call('glVertexPointer', [2, F, 8, ...split(at)], [2, F, 8, at]);
    a.call('glEnableClientState', [GL.VERTEX_ARRAY]);
    send(Uint8Array.of(4, 3, 2, 1, 0, 1), INPUT + 512);
    const list = [at + 512, at + 515];
    const counts = [3, 3];
    const biases = [-1, 4];
    const table = mapping(r);
    const addresses = list.flatMap(ptr=>split(ptr).slice(0, width / 4));
    const args = [4, U8, 2, ...send(new Uint8Array(new Uint32Array(counts).buffer), 201),
        ...send(new Uint8Array(new Uint32Array(addresses).buffer), 237),
        ...send(new Uint8Array(new Int32Array(biases).buffer), 267), ...table];
    const method = 'recordMulti';
    const size = a.rust(method, ...args, ...NIL);
    assert.ok(size > 0 && size < 65536);
    const short = args.slice();
    short[8]--;
    refuse(method, [a.id, ...short, ...grant(OUT, size)], -2);
    refuse(method, [a.id, ...args, ...grant(OUT, size - 1)], -2);
    refuse(method, [a.id, ...args, ...grant(267, size)], -2);
    mapping(r, 517);
    refuse(method, [a.id, ...args, ...grant(OUT, size)], -2);
    mapping(r);
    for (let k = 0; k < 31; k++)
    {
        assert.equal(a.rust('recordBarrier', 5, 0, ...grant(END + 128 * k, 128)), 128);
    }
    refuse(method, [a.id, ...args, ...grant(OUT, size)], -13);
    r.play(1);
    a.js.glMultiDrawElementsBaseVertex(4, counts, U8, list, 2, biases);
    assert.equal(a.rust(method, ...args, ...grant(OUT, size)), size);
    assert.equal(a.error(method), 0);
    assert.equal(a.draws.length, 2);
    let cursor = OUT;
    for (const [k, draw] of a.draws.entries())
    {
        assert.equal(word(cursor, 2), 32 + k);
        const fields = Array.from({ length: 8 }, (_, i)=>word(cursor, 15 + i));
        fields[5] |= 0;
        assert.deepEqual(fields, draw.fields);
        const row = cursor + word(cursor, 29);
        assert.deepEqual([word(row, 7), word(row, 8)], split(draw.offset));
        const start = cursor + word(row, 5);
        assert.deepEqual(r.actual.slice(start, start + 3), draw.bytes);
        cursor += word(cursor, 1);
    }
    assert.equal(cursor, OUT + size);
    for (let k = 2; k <= 33; k++)
    {
        r.play(k);
    }
}

/** @param {Rig} r */
function indirect(r){
    const { a, word, grant, refuse, raw } = r;
    buffer(r, ARRAY, new Uint8Array(128));
    a.call('glVertexPointer', [2, F, 8, 0, 0], [2, F, 8, 0]);
    a.call('glEnableClientState', [GL.VERTEX_ARRAY]);
    buffer(r, ELEMENT, Uint8Array.of(0, 1, 2, 1, 3, 5));
    const commands = Uint32Array.of(3, 2, 0, 1, 7, 3, 1, 3, 2, 5);
    buffer(r, 0x8f3f, new Uint8Array(commands.buffer));
    buffer(r, 0x80ee, Uint8Array.of(2, 0, 0, 0));
    const args = [4, 1, U8, 0, 0, 5, 0, 1, 0, 0, ...NIL];
    const n = a.rust('recordIndirect', ...args, ...NIL);
    assert.ok(n > 0 && n < 65536);
    refuse('recordIndirect', [a.id, ...args, ...grant(OUT, n - 1)], -2);
    a.js.glMultiDrawElementsIndirectCount(4, U8, 0, 0, 5, 0);
    assert.equal(a.rust('recordIndirect', ...args, ...grant(OUT, n)), n);
    assert.equal(a.error('glMultiDrawElementsIndirectCount'), 0);
    assert.equal(a.draws.length, 2);
    assert.equal(raw('commandInfo', 0, 0), 2);
    let at = OUT;
    for (const [k, draw] of a.draws.entries())
    {
        assert.equal(word(at, 2), k + 1);
        assert.deepEqual(Array.from({ length: 8 }, (_, i)=>word(at, 15 + i)), draw.fields);
        const index = at + word(at, 29);
        assert.equal(word(index, 7), draw.offset);
        at += word(at, 1);
        r.play(k + 1);
    }
    assert.equal(at, OUT + n);
}

for (const high of [0, 1])
{
    for (const width of /** @type {const} */ ([4, 8]))
    {
        if (!high && width === 8)
        {
            continue;
        }
        const programs = [clients, buffers, textures, pipelines, feedback, order, multi, indirect];
        for (const program of programs)
        {
            const label = 'GL commands ' + program.name + ' x' + width * 8;
            test(label + ' memory' + (high ? 64 : 32), async t=>{
                const r = await setup(high, width);
                let done = false;
                try
                {
                    for (const [name, entry] of Object.entries(r.owner.commands))
                    {
                        assert.equal(entry, r.owner.state[name], name);
                    }
                    program(r);
                    done = true;
                }
                finally
                {
                    if (done)
                    {
                        r.close();
                    }
                    else
                    {
                        try
                        {
                            const issued = r.raw('commandInfo', 0, 0);
                            for (let k = r.raw('commandInfo', 0, 1) + 1; k <= issued; k++)
                            {
                                r.play(k);
                            }
                        }
                        catch (e){
                            t.diagnostic('GL command drain after failure ' + String(e));
                        }
                        try
                        {
                            r.close();
                        }
                        catch (e){
                            t.diagnostic('GL command cleanup after failure ' + String(e));
                        }
                    }
                }
            });
        }
    }
}
