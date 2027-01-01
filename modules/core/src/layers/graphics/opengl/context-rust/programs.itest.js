/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GL } from '../constants.js';
import { compileShader } from '../context-glsl.js';
import { INTERFACE as I } from '../context-interface.js';
import { linkProgram } from '../glsl-link.js';
import { numbers } from './context.fixture.js';
import { setup } from './objects.fixture.js';
import { metadata } from './programs.fixture.js';

/** @typedef {Awaited<ReturnType<typeof setup>>} Rig */
/** @typedef {ReturnType<Rig['context']>} Side */
/** @typedef {ReturnType<typeof pair>} Pair */
/** @typedef {ReturnType<Pair['actor']>} Actor */
/** @typedef {import('../glsl-link.js').Executable} Executable */
/** @typedef {Parameters<typeof compileShader>[1]} Stage */
/** @typedef {{ values: ArrayLike<number> }} Uniform */

const INPUT = 4099;
const LOG = 20501;
const OUT = 24579;
const ROOM = 40000;
const MARK = 0xb7;
const VERTEX = `#version 330
in vec4 pos;
layout(location = 9) in vec3 dir;
uniform mat2x3 skew[2];
uniform vec4 tint = vec4(1.0, 0.0, 0.0, 1.0);
layout(std140) uniform Frame { mat4 transform; vec4 limits[2]; };
out vec4 col;
void main(){
    gl_Position = transform * pos;
    col = tint + limits[1] + vec4(skew[1] * dir.xy, 0.0);
}`;
const FRAGMENT = `#version 330
in vec4 col;
uniform float gain[3];
uniform bool on;
uniform ivec2 counts;
uniform uint mask;
uniform sampler2D tex;
out vec4 colour;
void main(){
    colour = col * gain[2] + texture(tex, col.xy)
        + vec4(float(counts.x), float(mask), on ? 1.0 : 0.0, 0.0);
}`;
const COMPUTE = `#version 430
layout(local_size_x = 4) in;
layout(std430, binding = 2) buffer Data { vec4 head; mat2 m; float tail[]; } data;
layout(std430) buffer Plain { uint count; };
layout(binding = 0, offset = 4) uniform atomic_uint hits;
layout(rgba8, binding = 1) uniform readonly image2D img;
void main(){
    data.tail[gl_GlobalInvocationID.x] = data.head.x + data.m[0][0] + imageLoad(img, ivec2(0)).r;
    atomicCounterIncrement(hits);
    count = 1u;
}`;

/** @param {string[]} strings */
function packed(strings){
    const data = new Uint8Array(strings.length * 4 + strings.join('').length);
    const view = new DataView(data.buffer);
    strings.forEach((s, k)=>view.setUint32(k * 4, s.length, true));
    data.set(new TextEncoder().encode(strings.join('')), strings.length * 4);
    return data;
}

/** @param {Rig} rig */
function pair(rig){
    const { owner, high, low, actual, expected } = rig;
    const root = owner.programRoot;
    const api = owner.programs;
    const directory = new Uint8Array(actual.buffer, rig.root, owner.directoryBytes);
    assert.equal(root * 4, rig.root);
    const left = rig.context();
    const right = rig.context();
    assert.equal(left.rust('shareLists', right.id), 1);
    right.ref.shareLists(left.ref);
    const output = [low + OUT, high, ROOM];
    const view = new DataView(expected.buffer, OUT);

    /** @param {Uint8Array} data @param {number} [offset] */
    function send(data, offset = INPUT){
        assert.ok(offset + data.length <= OUT - 1);
        expected.set(data, offset);
        actual.set(data, offset);
        return [low + offset, high, data.length];
    }

    /** @param {string} s */
    function text(s){
        return [...send(new TextEncoder().encode(s)), s.length];
    }

    function clear(){
        expected.fill(MARK, OUT - 1);
        actual.fill(MARK, OUT - 1);
    }

    /** @param {Side} side */
    function actor(side){
        const { js, id } = side;
        /** @param {string} method @param {...number} args */
        function rust(method, ...args){
            rig.covered.add(method);
            return api[method](root, id, ...args);
        }

        /** @param {string} method @param {number[]} args @param {number} answer */
        function refuse(method, args, answer){
            const places = [directory, left.state, right.state, actual];
            const before = places.map(v=>v.slice());
            for (let turn = 0; turn < 2; turn++)
            {
                assert.equal(rust(method, ...args), answer, method);
                places.forEach((v, i)=>assert.deepEqual(v, before[i], method));
                rig.compare();
            }
        }

        /** @param {string} method @param {number[]} args @param {string} [other]
         * @param {unknown[]} [values] */
        function call(method, args, other = method, values = args){
            const answer = js[other](...values);
            const value = rust(method, ...args);
            assert.equal(value, answer ?? 0, method);
            side.error(method);
            rig.compare();
            return value;
        }

        /** @param {string} method @param {number[]} args @param {string} [other]
         * @param {unknown[]} [params] */
        function query(method, args, other = method, params = args){
            clear();
            const values = js[other](...params) ?? [];
            assert.ok(Array.isArray(values), method);
            values.forEach((v, i)=>{
                if (method.endsWith('fv') || method.endsWith('fvARB'))
                {
                    view.setFloat32(i * 4, v, true);
                }
                else if (method.endsWith('i64v'))
                {
                    view.setBigInt64(i * 8, BigInt(v), true);
                }
                else
                {
                    view.setInt32(i * 4, v, true);
                }
            });
            assert.equal(rust(method, ...args, ...output), values.length, method);
            side.error(method);
            rig.compare();
            return values;
        }

        /** @param {string} method @param {number[]} args @param {number} [max]
         * @param {string} [other] */
        function string(method, args, max = 2048, other = method){
            clear();
            const value = js[other](...args, max);
            const bytes = typeof value === 'string' ? value.slice(0, Math.max(0, max - 1)) : '';
            if (value != null && max > 0)
            {
                expected.set(new TextEncoder().encode(bytes + '\0'), OUT);
            }
            assert.equal(rust(method, ...args, max, ...output), bytes.length, method);
            side.error(method);
            rig.compare();
        }

        /** @param {string} method @param {number[]} keys @param {string} name
         * @param {string} [other] @param {string[]} [tail] */
        function locate(method, keys, name, other = method, tail = []){
            const value = Number(js[other](...keys, name, ...tail)) | 0;
            assert.equal(rust(method, ...keys, ...text(name)), value + 1, method + ' ' + name);
            side.error(method);
            rig.compare();
            return value;
        }

        /** @param {number} program @param {number} location @param {string} [kind]
         * @param {number} [size] */
        function uniform(program, location, kind = 'f', size = -1){
            clear();
            const limited = size !== -1;
            const method = 'glGet' + (limited ? 'n' : '') + 'Uniform' + kind + 'v';
            const answer = /** @type {Uniform | null} */ (limited
                ? js.getnUniform(program, location, kind === 'd' ? size / 2 : size)
                : js.getUniform(program, location));
            const values = answer?.values ?? [];
            if (kind === 'f' && values instanceof Float32Array)
            {
                expected.set(new Uint8Array(values.buffer, values.byteOffset, values.byteLength),
                    OUT);
            }
            else
            {
                Array.from(values).forEach((v, i)=>{
                    if (kind === 'd')
                    {
                        view.setFloat64(i * 8, v, true);
                    }
                    else if (kind === 'f')
                    {
                        view.setFloat32(i * 4, v, true);
                    }
                    else
                    {
                        view.setInt32(i * 4, v, true);
                    }
                });
            }
            const args = limited ? [size] : [];
            assert.equal(rust(method, program, location, ...args, ...output), values.length);
            side.error(method);
            rig.compare();
        }

        /** @param {number} program @param {Uint8Array} blob */
        function exported(program, blob){
            const live = /** @type {Executable} */ (js.programInUse());
            const data = blob.slice();
            const v = new DataView(data.buffer);
            const n = v.getUint32(20, true);
            const stride = api.programResourceWords();
            const head = api.programHeaderWords();
            const start = 4 * (head + n * stride);
            data.set(live.store.subarray(0, live.linked.storeWords * 4), start);
            let block = 0;
            let storage = 0;
            for (let k = 0; k < n; k++)
            {
                const at = (head + k * stride) * 4;
                const type = v.getUint32(at, true);
                if (type === I.UNIFORM_BLOCK)
                {
                    v.setUint32(at + 52, live.blockBindings[block++], true);
                }
                if (type === I.SHADER_STORAGE_BLOCK)
                {
                    v.setUint32(at + 52, live.storageBindings?.[storage++] ?? 0, true);
                }
            }
            assert.equal(rust('programIdentity', program, 2), live.version);
            clear();
            expected.set(data, OUT);
            assert.equal(rust('programExport', program, ...output), data.length);
            rig.compare();
            return data;
        }

        // cold: one differential harness for each context at test setup.
        return { side, js, rust, refuse, call, query, string, locate, uniform, exported };
    }

    /** @param {ReturnType<typeof actor>} a @param {number} shader @param {Stage} stage
     * @param {string} source @param {boolean} [retry] */
    function compile(a, shader, stage, source, retry = false){
        const cut = source.indexOf('\n') + 1;
        const parts = [source.slice(0, cut), source.slice(cut)];
        const data = packed(parts);
        const input = send(data);
        if (retry)
        {
            a.refuse('glShaderSource', [shader, 2, low + INPUT, high, data.length - 1], -2);
        }
        a.call('glShaderSource', [shader, 2, ...input], 'glShaderSource', [shader, parts]);
        a.string('glGetShaderSource', [shader]);
        const revision = a.rust('programRevision', shader);
        const result = compileShader(parts, stage);
        const log = new TextEncoder().encode(result.log);
        const args = [shader, revision, result.ok ? shader + 100 : 0, ...send(log, LOG)];
        if (retry)
        {
            clear();
            const serial = a.rust('programIdentity', shader, 0);
            const type = a.query('glGetShaderiv', [shader, GL.SHADER_TYPE])[0];
            a.refuse('programInputs', [shader, low + OUT, high, 1], -20 - data.length);
            a.refuse('programInputs', [shader, rig.root, 0, ROOM], -2);
            a.refuse('programInputs', [shader, low + OUT, -1, ROOM], -2);
            clear();
            [serial, revision, type, 2, 0].forEach((v, i)=>view.setUint32(i * 4, v, true));
            expected.set(data, OUT + 20);
            assert.equal(a.rust('programInputs', shader, ...output), data.length + 20);
            rig.compare();
            a.refuse('glCompileShader', [...args, log.length ? log.length - 1 : -1], -2);
            assert.ok(result.ok || log.length > 0);
            if (log.length)
            {
                const peer = a.side === left ? right : left;
                const end = owner.word(peer.id) * 4 + 1;
                for (const [lo, hi] of [[low + LOG, -1], [end - log.length, 0], [-1, -1]])
                {
                    a.refuse('glCompileShader', [shader, revision, args[2], lo, hi,
                        log.length, log.length], -2);
                }
            }
        }
        a.call('glCompileShader', [...args, log.length], 'glCompileShader', [shader]);
        if (retry)
        {
            a.refuse('glCompileShader', [...args, log.length], -17);
        }
        for (const q of [GL.COMPILE_STATUS, GL.INFO_LOG_LENGTH, GL.SHADER_SOURCE_LENGTH])
        {
            a.query('glGetShaderiv', [shader, q]);
        }
        a.string('glGetShaderInfoLog', [shader]);
        return result.unit;
    }

    /** @param {ReturnType<typeof actor>} a @param {number} p
     * @param {Parameters<typeof linkProgram>[0] | null} input
     * @param {boolean} [retry] */
    function link(a, p, input, retry = false){
        const revision = a.rust('programRevision', p);
        const result = input && linkProgram(input);
        const blob = result?.ok ? metadata(api, result.program, revision) : new Uint8Array();
        const log = new TextEncoder().encode(result?.log ?? '');
        const args = [p, revision, ...send(blob), blob.length, ...send(log, LOG), log.length];
        if (retry && blob.length)
        {
            const short = args.slice();
            short[5]--;
            a.refuse('glLinkProgram', short, -2);
            const bad = blob.slice();
            const packet = new DataView(bad.buffer);
            for (const offset of [0, 4, 8, 20, 24, api.programHeaderWords() * 4 + 4])
            {
                bad.set(blob);
                packet.setUint32(offset, 0xffffffff, true);
                send(bad);
                a.refuse('glLinkProgram', args, -2);
            }
            bad.set(blob);
            for (let k = 0; k < packet.getUint32(20, true); k++)
            {
                const row = 4 * (api.programHeaderWords() + k * api.programResourceWords());
                if (packet.getUint32(row, true) === I.PROGRAM_INPUT)
                {
                    const location = packet.getUint32(row + 20, true);
                    for (const semantic of [16, location ^ 1])
                    {
                        bad.set(blob);
                        packet.setUint32(row + 52, semantic, true);
                        send(bad);
                        a.refuse('glLinkProgram', args, -2);
                    }
                    break;
                }
            }
            send(blob);
            const alias = args.slice();
            alias.splice(6, 4, low + INPUT + blob.length - 1, high, 1, 1);
            a.refuse('glLinkProgram', alias, -2);
        }
        a.call('glLinkProgram', args, 'glLinkProgram', [p]);
        if (retry)
        {
            a.refuse('glLinkProgram', args, -17);
            if (blob.length)
            {
                const words = new DataView(directory.buffer, directory.byteOffset,
                    directory.length);
                let at = 0;
                const layout = api.programLayout();
                while (at + blob.length <= directory.length && (words.getUint32(at, true)
                    !== layout || words.getUint32(at + 8, true) !== revision))
                {
                    at += 4;
                }
                assert.deepEqual(directory.slice(at, at + blob.length), blob);
                const rows = words.getUint32(at + 20, true);
                words.setUint32(at + 20, 0xffffffff, true);
                a.refuse('programExport', [p, ...output], -1);
                words.setUint32(at + 20, rows, true);
                a.refuse('programExport', [p, low + OUT, high, blob.length - 1], -2);
                clear();
                expected.set(blob, OUT);
                assert.equal(a.rust('programExport', p, ...output), blob.length);
                rig.compare();
            }
        }
        for (const q of [GL.LINK_STATUS, GL.VALIDATE_STATUS, GL.INFO_LOG_LENGTH])
        {
            a.query('glGetProgramiv', [p, q]);
        }
        a.string('glGetProgramInfoLog', [p]);
        return blob;
    }

    // cold: setup of the two actors and the byte grants for one seeded program.
    return { rig, actor, a: actor(left), b: actor(right), compile, link, clear, text, send,
        output, view, close(){
            left.close();
            right.close();
        } };
}

/** @param {Pair} h @param {Actor} actor @param {number} p @param {number} type
 * @param {number} index @param {number[]} props @param {number} [max] */
function properties(h, actor, p, type, index, props, max = 64){
    const src = h.send(new Uint8Array(new Uint32Array(props).buffer));
    const args = [p, type, index, props.length, ...src, max];
    return actor.query('glGetProgramResourceiv', args, 'glGetProgramResourceiv',
        [p, type, index, props, max]);
}

/** @param {Pair} h @param {Actor} actor @param {number} p @param {number} type
 * @param {number} index */
function active(h, actor, p, type, index){
    const method = type === I.UNIFORM ? 'glGetActiveUniform' : 'glGetActiveAttrib';
    const item = /** @type {{name: string, type: number, size: number}} */ (
        actor.js[method](p, index));
    assert.ok(item);
    for (const max of [0, 3, 100])
    {
        h.clear();
        const length = Math.min(max, item.name.length + 1);
        h.view.setUint32(0, Math.max(0, length - 1), true);
        h.view.setUint32(4, item.size, true);
        h.view.setUint32(8, item.type, true);
        if (length)
        {
            const name = item.name.slice(0, length - 1) + '\0';
            h.rig.expected.set(new TextEncoder().encode(name), OUT + 12);
        }
        assert.equal(actor.rust(method, p, index, max, ...h.output), 12 + length);
        h.rig.compare();
    }
    actor.side.error(method);
}

/** @param {Pair} h @param {Actor} actor @param {number} p */
function reflection(h, actor, p){
    const { query, string, locate, js } = actor;
    const [attributes] = query('glGetProgramiv', [p, GL.ACTIVE_ATTRIBUTES]);
    query('glGetTransformFeedbackVarying', [p, 0, 32]);
    for (const q of [GL.ACTIVE_ATTRIBUTES, GL.ACTIVE_ATTRIBUTE_MAX_LENGTH, GL.ACTIVE_UNIFORMS,
        GL.ACTIVE_UNIFORM_MAX_LENGTH, GL.ACTIVE_UNIFORM_BLOCKS,
        GL.ACTIVE_UNIFORM_BLOCK_MAX_NAME_LENGTH, GL.ACTIVE_ATOMIC_COUNTER_BUFFERS,
        GL.ATTACHED_SHADERS, GL.PROGRAM_BINARY_LENGTH, GL.COMPUTE_WORK_GROUP_SIZE,
        GL.TRANSFORM_FEEDBACK_VARYINGS, GL.TRANSFORM_FEEDBACK_BUFFER_MODE, 0xdead])
    {
        query('glGetProgramiv', [p, q]);
    }
    for (const type of [I.PROGRAM_INPUT, I.PROGRAM_OUTPUT, I.UNIFORM, I.UNIFORM_BLOCK,
        I.SHADER_STORAGE_BLOCK, I.BUFFER_VARIABLE, I.ATOMIC_COUNTER_BUFFER,
        I.TRANSFORM_FEEDBACK_BUFFER, I.TRANSFORM_FEEDBACK_VARYING])
    {
        const [n] = query('glGetProgramInterfaceiv', [p, type, I.ACTIVE_RESOURCES]);
        for (const q of [I.MAX_NAME_LENGTH, I.MAX_NUM_ACTIVE_VARIABLES, 0xdead])
        {
            query('glGetProgramInterfaceiv', [p, type, q]);
        }
        for (let k = 0; k < n; k++)
        {
            const keys = [p, type, k];
            if (type !== I.ATOMIC_COUNTER_BUFFER && type !== I.TRANSFORM_FEEDBACK_BUFFER)
            {
                string('glGetProgramResourceName', keys, 4);
                const name = String(js.glGetProgramResourceName(...keys, 512));
                assert.equal(locate('glGetProgramResourceIndex', [p, type], name), k);
                if (type === I.UNIFORM || type === I.PROGRAM_INPUT || type === I.PROGRAM_OUTPUT)
                {
                    locate('glGetProgramResourceLocation', [p, type], name);
                    if (type === I.PROGRAM_OUTPUT)
                    {
                        locate('glGetProgramResourceLocationIndex', [p, type], name);
                    }
                    else if (type === I.UNIFORM || k < attributes)
                    {
                        active(h, actor, p, type, k);
                    }
                }
            }
            if (type === I.UNIFORM)
            {
                string('glGetActiveUniformName', [p, k]);
            }
            if (type === I.UNIFORM_BLOCK)
            {
                string('glGetActiveUniformBlockName', [p, k]);
                for (const q of [GL.UNIFORM_BLOCK_BINDING, GL.UNIFORM_BLOCK_ACTIVE_UNIFORMS,
                    GL.UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES, GL.UNIFORM_BLOCK_DATA_SIZE,
                    GL.UNIFORM_BLOCK_NAME_LENGTH, GL.UNIFORM_BLOCK_REFERENCED_BY_VERTEX_SHADER,
                    GL.UNIFORM_BLOCK_REFERENCED_BY_FRAGMENT_SHADER, 0xdead])
                {
                    query('glGetActiveUniformBlockiv', [p, k, q]);
                }
            }
            if (type === I.ATOMIC_COUNTER_BUFFER)
            {
                for (const q of [GL.ATOMIC_COUNTER_BUFFER_BINDING,
                    GL.ATOMIC_COUNTER_BUFFER_DATA_SIZE,
                    GL.ATOMIC_COUNTER_BUFFER_ACTIVE_ATOMIC_COUNTERS,
                    GL.ATOMIC_COUNTER_BUFFER_ACTIVE_ATOMIC_COUNTER_INDICES,
                    GL.ATOMIC_COUNTER_BUFFER_REFERENCED_BY_COMPUTE_SHADER])
                {
                    query('glGetActiveAtomicCounterBufferiv', [p, k, q]);
                }
            }
            for (const props of [
                [I.NAME_LENGTH, I.TYPE, I.ARRAY_SIZE],
                [I.BUFFER_BINDING, I.BUFFER_DATA_SIZE, I.NUM_ACTIVE_VARIABLES, I.ACTIVE_VARIABLES],
                [I.OFFSET, I.BLOCK_INDEX, I.ARRAY_STRIDE, I.MATRIX_STRIDE, I.IS_ROW_MAJOR],
                [I.LOCATION], [I.LOCATION_INDEX],
                [I.TOP_LEVEL_ARRAY_SIZE, I.TOP_LEVEL_ARRAY_STRIDE],
                [I.REFERENCED_BY_VERTEX_SHADER, I.REFERENCED_BY_FRAGMENT_SHADER,
                    I.REFERENCED_BY_COMPUTE_SHADER],
                [I.LOCATION_COMPONENT, 0xdead], [],
            ])
            {
                properties(h, actor, p, type, k, props);
            }
            properties(h, actor, p, type, k, [I.ACTIVE_VARIABLES], 1);
        }
    }
    const names = ['tint', 'skew', 'skew[0]', 'skew[1]', 'limits', 'hits', 'none'];
    const input = h.send(packed(names));
    query('glGetUniformIndices', [p, names.length, ...input], 'glGetUniformIndices', [p, names]);
    const [count] = query('glGetProgramiv', [p, GL.ACTIVE_UNIFORMS]);
    const indices = Array.from({ length: count }, (_, i)=>count - i - 1);
    const src = h.send(new Uint8Array(new Uint32Array(indices).buffer));
    for (const q of [GL.UNIFORM_TYPE, GL.UNIFORM_SIZE, GL.UNIFORM_NAME_LENGTH, GL.UNIFORM_OFFSET,
        GL.UNIFORM_BLOCK_INDEX, GL.UNIFORM_ARRAY_STRIDE, GL.UNIFORM_MATRIX_STRIDE,
        GL.UNIFORM_IS_ROW_MAJOR, GL.UNIFORM_ATOMIC_COUNTER_BUFFER_INDEX, 0xdead])
    {
        query('glGetActiveUniformsiv', [p, count, ...src, q], 'glGetActiveUniformsiv',
            [p, indices, q]);
    }
}

/** @param {Pair} h @param {number} p @param {number} vertex @param {number} fragment
 * @param {number} slot */
function checkInputs(h, p, vertex, fragment, slot){
    const { a, rig, view } = h;
    const revision = a.rust('programRevision', p);
    const words = [a.rust('programIdentity', p, 0), revision, 0, 2, 3];
    for (const [s, type] of [[vertex, GL.VERTEX_SHADER], [fragment, GL.FRAGMENT_SHADER]])
    {
        words.push(s, a.rust('programIdentity', s, 0), type,
            a.rust('programIdentity', s, 1), s + 100);
    }
    h.clear();
    words.forEach((v, i)=>view.setUint32(4 * i, v, true));
    let offset = words.length * 4;
    for (const [name, type, location] of /** @type {const} */ ([
        ['pos', I.PROGRAM_INPUT, slot], ['dir', I.PROGRAM_INPUT, 2],
        ['colour', I.PROGRAM_OUTPUT, 1],
    ]))
    {
        for (const v of [type, location, 0, name.length])
        {
            view.setUint32(offset, v, true);
            offset += 4;
        }
        rig.expected.set(new TextEncoder().encode(name), OUT + offset);
        offset += name.length;
    }
    assert.equal(a.rust('programInputs', p, ...h.output), offset);
    rig.compare();
}

/** @param {Pair} h @param {number} seed */
function drawing(h, seed){
    const { a, b, text } = h;
    const p = a.call('glCreateProgram', []);
    const vertex = b.call('glCreateShader', [GL.VERTEX_SHADER]);
    const fragment = a.call('glCreateShader', [GL.FRAGMENT_SHADER]);
    const vs = h.compile(a, vertex, 'vertex', VERTEX, !seed);
    const fs = h.compile(b, fragment, 'fragment', FRAGMENT);
    assert.ok(vs && fs);
    a.call('glAttachShader', [p, vertex]);
    b.call('glAttachShader', [p, fragment]);
    b.call('glAttachShader', [p, vertex]);
    a.call('glAttachShader', [vertex, 777]);
    a.query('glGetAttachedShaders', [p, 5]);
    const slot = 1 + seed % 7;
    for (const [name, index] of /** @type {const} */ ([
        ['pos', 0], ['dir', 2], ['pos', slot], ['gl_Vertex', 0], ['unused', 16],
    ]))
    {
        a.call('glBindAttribLocation', [p, index, ...text(name)], 'glBindAttribLocation',
            [p, index, name]);
    }
    b.call('glBindFragDataLocation', [p, 1, ...text('colour')], 'bindFragData',
        [p, 1, 0, 'colour']);
    b.call('glBindFragDataLocationIndexed', [p, 1, 1, ...text('colour')], 'bindFragData',
        [p, 1, 1, 'colour']);
    const input = { vertex: [vs], fragment: [fs],
        attribBindings: new Map([['pos', slot], ['dir', 2]]),
        fragDataBindings: new Map([['colour', { location: 1, index: 0 }]]) };
    checkInputs(h, p, vertex, fragment, slot);
    const blob = h.link(a, p, input, !seed);
    assert.ok(blob.length, String(a.js.glGetProgramInfoLog(p)));
    b.call('glUseProgram', [p]);
    a.call('glUseProgram', [p]);
    a.side.check(GL.CURRENT_PROGRAM);
    b.side.check(GL.CURRENT_PROGRAM);
    assert.equal(b.locate('glGetAttribLocation', [p], 'pos'), slot);
    assert.equal(a.locate('glGetAttribLocation', [p], 'dir'), 9);
    a.locate('glGetFragDataLocation', [p], 'colour', 'fragData', ['location']);
    a.locate('glGetFragDataIndex', [p], 'colour', 'fragData', ['index']);
    b.locate('glGetUniformBlockIndex', [p], 'Frame');
    a.exported(p, blob);
    if (!seed)
    {
        reflection(h, b, p);
    }
    // cold: the linked fixtures and their public compiler input for a seeded run.
    return { p, vertex, fragment, input, blob, slot };
}

/** @param {Pair} h @param {ReturnType<typeof drawing>} made @param {number} seed */
function writes(h, made, seed){
    const { p, blob } = made;
    const { a, b } = h;
    const pick = numbers(49153 + seed);
    const names = ['tint', 'gain', 'gain[01]', 'gain[2]', 'on', 'counts', 'mask', 'tex',
        'skew', 'skew[1]', 'gain[3]', 'gain[-1]', 'tint[0]', 'skew[4294967296]'];
    const locations = names.map(name=>a.locate('glGetUniformLocation', [p], name));
    const [tint, gain, , , on, counts, mask, tex, skew] = locations;
    assert.ok([tint, gain, on, counts, mask, tex, skew].every(v=>v >= 0));
    if (!seed)
    {
        const { high, low, owner } = h.rig;
        const read = 'glGetUniformfv';
        const write = 'glUniform4fv';
        const src = h.send(new Uint8Array(16));
        const peer = owner.word(b.side.id) * 4;
        for (const grant of [[low + INPUT, high, 15], [peer - 15, 0, 16],
            [h.rig.root - 15, 0, 16], [-8, -1, 16], [low + INPUT, high, -1]])
        {
            a.refuse(write, [tint, 1, ...grant], -2);
            a.refuse(read, [p, tint, ...grant], -2);
        }
        a.call(write, [tint, 1, ...src], 'uniform', [tint, 1, new Float32Array(4), 'f', 4]);
        a.uniform(p, tint);
        const props = h.send(new Uint8Array(new Uint32Array([I.TYPE, I.ARRAY_SIZE]).buffer));
        const args = [p, I.UNIFORM, 0, 2, ...props, 2];
        a.refuse('glGetProgramResourceiv', [...args, low + INPUT + 7, high, 8], -2);
        a.refuse('glGetProgramResourceiv', [...args, low + OUT, high, 7], -2);
        properties(h, a, p, I.UNIFORM, 0, [I.TYPE, I.ARRAY_SIZE], 2);
        const words = new Uint32Array([0x80000000, 0x7fc07123, 0x7f800000, 0xff800000]);
        const values = new Float32Array(words.buffer);
        a.call(write, [tint, 1, ...h.send(new Uint8Array(words.buffer))], 'uniform',
            [tint, 1, values, 'f', 4]);
        b.uniform(p, tint);
        b.exported(p, blob);
        a.call('glUniform1i', [tex, 16], 'uniform', [tex, 1, [16], 'i', 1]);
        a.call('glUniform1iv', [tex, -1, 0, 0, 0], 'uniform', [tex, -1, [], 'i', 1]);
        b.uniform(p, tint, 'f', 15);
        b.uniform(p, tint, 'f', 16);
        b.uniform(p, -1);
        b.uniform(p, 0x7fffffff);
        const values2 = Float32Array.of(1, 2, 3, 4, 5, 6);
        const input = h.send(new Uint8Array(values2.buffer));
        a.call('glUniformMatrix2x3fv', [skew + 1, 1, 1, ...input], 'uniformMatrix',
            [skew + 1, 1, 1, values2, 2, 3, 'f']);
        b.uniform(p, skew + 1);
        b.exported(p, blob);
    }
    for (let k = 0; k < 72; k++)
    {
        const actor = pick(2) ? a : b;
        const other = actor === a ? b : a;
        const named = pick(2);
        const prefix = named ? [p] : [];
        const stem = named ? 'glProgramUniform' : 'glUniform';
        const next = pick(10);
        let location = locations[pick(locations.length)];
        if (next < 6)
        {
            const n = [4, 1, 1, 2, 1, 1][next];
            const kind = ['f', 'f', 'i', 'i', 'u', 'i'][next];
            if (pick(4))
            {
                location = [tint, gain, on, counts, mask, tex][next];
            }
            const values = Array.from({ length: n }, ()=>kind === 'f'
                ? Math.fround((pick(128) - 64) / 7)
                : kind === 'u' ? pick(2 ** 32) : pick(19) - 1);
            const method = stem + n + (kind === 'u' ? 'ui' : kind);
            actor.call(method, [...prefix, location, ...values], named ? 'programUniform'
                : 'uniform', [...prefix, location, 1, values, kind, n, null]);
        }
        else
        {
            const matrix = next >= 8;
            const n = matrix ? 6 : 1;
            const count = pick(5);
            const tr = pick(2);
            location = matrix ? skew + pick(2) : gain + pick(3);
            const values = Float32Array.from({ length: count * n }, ()=>pick(412) / 7 - 11);
            const src = h.send(new Uint8Array(values.buffer));
            const method = stem + (matrix ? 'Matrix2x3fv' : '1fv');
            const args = [...prefix, location, count, ...(matrix ? [tr] : []), ...src];
            const shape = matrix ? { cols: 2, rows: 3, transpose: !!tr } : null;
            const ref = named ? 'programUniform' : matrix ? 'uniformMatrix' : 'uniform';
            const params = !named && matrix ? [location, count, tr, values, 2, 3, 'f']
                : [...prefix, location, count, values, 'f', n, shape];
            actor.call(method, args, ref, params);
        }
        other.uniform(p, location, ['f', 'd', 'i', 'ui'][pick(4)]);
        other.exported(p, blob);
    }
}

/** @param {Pair} h @param {ReturnType<typeof drawing>} made @param {number} seed */
function relink(h, made, seed){
    const { a, b } = h;
    const { p, input, vertex, fragment, slot, blob } = made;
    a.call('glValidateProgram', [p]);
    a.query('glGetProgramiv', [p, GL.VALIDATE_STATUS]);
    b.call('glUniformBlockBinding', [p, 0, 17]);
    b.call('glUniformBlockBinding', [p, 0, 24]);
    a.call('glUniformBlockBinding', [p, 1, 0]);
    const old = b.rust('programIdentity', p, 1);
    const location = b.locate('glGetUniformLocation', [p], 'gain');
    const revision = a.rust('programRevision', p);
    b.call('glBindAttribLocation', [p, 8, ...h.text('pos')], 'glBindAttribLocation',
        [p, 8, 'pos']);
    assert.equal(b.locate('glGetAttribLocation', [p], 'pos'), slot);
    if (!seed)
    {
        a.refuse('glLinkProgram', [p, revision, ...h.send(blob), blob.length, 0, 0, 0, 0], -17);
    }
    const error = seed % 2 === 0;
    const broken = error ? 'void main( {' : FRAGMENT.replace('in vec4 col;', 'in vec3 col;')
        .replace('col * gain', 'vec4(col, 1.0) * gain');
    const bad = h.compile(b, fragment, 'fragment', broken, !seed);
    if (error)
    {
        assert.equal(bad, null);
    }
    else
    {
        assert.ok(bad);
    }
    input.attribBindings.set('pos', 8);
    const failed = h.link(a, p, bad ? { ...input, fragment: [bad] } : null);
    assert.equal(failed.length, 0);
    assert.equal(b.rust('programIdentity', p, 1), old);
    b.query('glGetProgramInterfaceiv', [p, I.UNIFORM, I.ACTIVE_RESOURCES]);
    b.query('glGetProgramiv', [p, GL.ACTIVE_UNIFORMS]);
    b.locate('glGetUniformLocation', [p], 'gain');
    b.locate('glGetUniformBlockIndex', [p], 'Frame');
    b.call('glUseProgram', [p]);
    a.call('glProgramUniform1f', [p, location, 9], 'programUniform',
        [p, location, 1, [9], 'f', 1, null]);
    a.call('glUniform1f', [location, 7], 'uniform', [location, 1, [7], 'f', 1]);
    b.uniform(p, location);
    b.exported(p, blob);
    a.call('glValidateProgram', [p]);
    b.string('glGetProgramInfoLog', [p]);
    const restored = h.compile(a, fragment, 'fragment', FRAGMENT);
    assert.ok(restored);
    input.fragment[0] = restored;
    const linked = h.link(b, p, input);
    assert.ok(linked.length);
    assert.ok(b.rust('programIdentity', p, 1) > old);
    assert.equal(a.locate('glGetAttribLocation', [p], 'pos'), 8);
    a.exported(p, linked);
    a.call('glDeleteShader', [vertex]);
    a.call('glDeleteShader', [fragment]);
    b.query('glGetShaderiv', [fragment, GL.DELETE_STATUS]);
    b.call('glDetachShader', [p, fragment]);
    b.call('glDetachShader', [p, fragment]);
    assert.equal(a.call('glIsShader', [fragment]), 0);
    b.call('glDeleteProgram', [p]);
    b.call('glUseProgram', [0]);
    assert.equal(a.call('glIsProgram', [p]), 1);
    a.query('glGetProgramiv', [p, GL.DELETE_STATUS]);
    a.exported(p, linked);
    const serial = a.rust('programIdentity', p, 0);
    a.call('glUseProgram', [0]);
    assert.equal(b.call('glIsProgram', [p]), 0);
    assert.equal(b.call('glIsShader', [vertex]), 0);
    assert.equal(a.call('glCreateProgram', []), p);
    assert.ok(a.rust('programIdentity', p, 0) > serial);
    b.query('glGetProgramiv', [p, GL.LINK_STATUS]);
    b.side.check(GL.CURRENT_PROGRAM);
}

/** @param {Pair} h @param {number} p */
function fullBindings(h, p){
    const { a, b, rig } = h;
    const bind = 'glBindAttribLocation';
    const names = Array.from({ length: 31 }, (_, k)=>'slot' + k);
    for (const [k, name] of names.entries())
    {
        a.call(bind, [p, k % 16, ...h.text(name)], bind, [p, k % 16, name]);
    }
    // The final slot has the same spelling as an input in a different interface.
    const last = names[30];
    for (const location of [1, 3])
    {
        b.call('glBindFragDataLocation', [p, location, ...h.text(last)], 'bindFragData',
            [p, location, 0, last]);
        a.refuse(bind, [p, 5, ...h.text('overflow')], -13);
    }
    a.call(bind, [p, 9, ...h.text(last)], bind, [p, 9, last]);
    h.clear();
    const header = [a.rust('programIdentity', p, 0), b.rust('programRevision', p), 0, 0, 32];
    header.forEach((v, k)=>h.view.setUint32(k * 4, v, true));
    let cursor = 20;
    for (const [k, name] of [...names, last].entries())
    {
        const type = k === 31 ? I.PROGRAM_OUTPUT : I.PROGRAM_INPUT;
        const location = k === 31 ? 3 : k === 30 ? 9 : k % 16;
        for (const word of [type, location, 0, name.length])
        {
            h.view.setUint32(cursor, word, true);
            cursor += 4;
        }
        rig.expected.set(new TextEncoder().encode(name), OUT + cursor);
        cursor += name.length;
    }
    assert.equal(b.rust('programInputs', p, rig.low + OUT, rig.high, cursor), cursor);
    rig.compare();
}

/** @param {Pair} h */
function compilerLifetime(h){
    const { a, b, rig } = h;
    const { low, high, actual, expected } = rig;
    const p = a.call('glCreateProgram', []);
    const s = b.call('glCreateShader', [GL.FRAGMENT_SHADER]);
    const other = b.call('glCreateProgram', []);
    fullBindings(h, other);
    const source = '#version 330\nuniform vec4 tint; out vec4 c; void main(){ c = tint; }';
    const fs = h.compile(a, s, 'fragment', source);
    assert.ok(fs);
    a.call('glAttachShader', [p, s]);
    b.call('glAttachShader', [other, s]);
    const blob = h.link(a, p, { vertex: [], fragment: [fs], attribBindings: new Map() });
    assert.ok(blob.length);
    a.call('glUseProgram', [p]);
    const executable = a.rust('programIdentity', p, 1);
    const tint = b.locate('glGetUniformLocation', [p], 'tint');
    assert.ok(tint >= 0);
    const first = a.rust('programRevision', p);
    const second = b.rust('programRevision', other);
    assert.equal(h.compile(b, s, 'fragment', 'void main( {', true), null);
    assert.ok(a.rust('programRevision', p) > first);
    assert.ok(b.rust('programRevision', other) > second);
    for (const [name, revision] of [[p, first], [other, second]])
    {
        a.refuse('glLinkProgram', [name, revision, 0, 0, 0, 0, 0, 0, 0, 0], -17);
    }

    const compilation = b.rust('programIdentity', s, 1);
    const serial = b.rust('programIdentity', s, 0);
    const request = [a.rust('programIdentity', p, 0), a.rust('programRevision', p),
        0, 1, 0, s, serial, GL.FRAGMENT_SHADER, compilation, 0];
    const length = request.length * 4;
    b.refuse('programInputs', [p, low + OUT, high, length - 1], -length);
    b.refuse('programInputs', [p, low + OUT, -1, length], -2);
    h.clear();
    request.forEach((v, k)=>h.view.setUint32(k * 4, v, true));
    assert.equal(b.rust('programInputs', p, low + OUT, high, length), length);
    rig.compare();

    h.link(b, p, null);
    assert.equal(a.rust('programIdentity', p, 1), executable);
    const values = [2, 3, 5, 7];
    a.call('glUniform4f', [tint, ...values], 'uniform', [tint, 1, values, 'f', 4]);
    const saved = a.exported(p, blob);
    const size = a.rust('programSnapshotBytes', 0, 1, 1);
    assert.ok(size > saved.length && size <= ROOM);
    a.refuse('programSnapshot', [0, 1, 1, low + OUT, -1, size], -2);
    h.clear();
    assert.equal(a.rust('programSnapshot', 0, 1, 1, low + OUT, high, size), size);
    const record = actual.slice(OUT, OUT + size);
    const header = new DataView(record.buffer);
    assert.equal(header.getUint32(12, true), request[0]);
    assert.equal(header.getUint32(16, true), executable);
    const start = header.getUint32(24, true);
    assert.deepEqual(record.slice(start, header.getUint32(28, true)), saved);
    expected.set(record, OUT);
    rig.compare();

    const staleProgram = b.rust('programRevision', p);
    const staleShader = b.rust('programRevision', s);
    b.call('glDeleteShader', [s]);
    b.call('glDeleteProgram', [p]);
    a.call('glUseProgram', [0]);
    assert.equal(b.call('glIsShader', [s]), 1);
    assert.equal(b.call('glCreateProgram', []), p);
    assert.ok(a.rust('programIdentity', p, 0) > request[0]);
    assert.equal(a.rust('programIdentity', p, 1), 0);
    a.refuse('glLinkProgram', [p, staleProgram, 0, 0, 0, 0, 0, 0, 0, 0], -17);
    b.call('glDetachShader', [other, s]);
    assert.equal(a.call('glIsShader', [s]), 0);
    assert.equal(a.call('glCreateShader', [GL.FRAGMENT_SHADER]), s);
    assert.ok(b.rust('programIdentity', s, 0) > serial);
    b.refuse('glCompileShader', [s, staleShader, 99, 0, 0, 0, 0], -17);
    h.close();
    assert.deepEqual(actual.slice(OUT, OUT + size), record);
    rig.compare();
}

/** @param {Pair} h */
function compute(h){
    const { a, b } = h;
    const shader = a.call('glCreateShader', [GL.COMPUTE_SHADER]);
    const p = b.call('glCreateProgram', []);
    const cs = h.compile(a, shader, 'compute', COMPUTE);
    assert.ok(cs);
    b.call('glAttachShader', [p, shader]);
    const blob = h.link(a, p, { vertex: [], fragment: [], compute: [cs],
        attribBindings: new Map() });
    assert.ok(blob.length);
    a.call('glUseProgram', [p]);
    reflection(h, b, p);
    for (const [k, binding] of [[1, 5], [0, -1], [1, 8], [2, 0]])
    {
        b.call('glShaderStorageBlockBinding', [p, k, binding]);
        properties(h, a, p, I.SHADER_STORAGE_BLOCK, 1, [I.BUFFER_BINDING]);
    }
    a.exported(p, blob);
    for (const q of [GL.MAX_COMPUTE_WORK_GROUP_COUNT, GL.MAX_COMPUTE_WORK_GROUP_SIZE])
    {
        for (let k = 0; k < 3; k++)
        {
            a.side.query('glGetIntegeri_v', [q, k]);
        }
    }
    const [buffer] = a.side.generate('glCreateBuffers', 1);
    for (const [target, index] of [[GL.SHADER_STORAGE_BUFFER, 2],
        [GL.SHADER_STORAGE_BUFFER, 5], [GL.ATOMIC_COUNTER_BUFFER, 0]])
    {
        a.side.call('glBindBufferBase', [target, index, buffer]);
    }
    const data = Uint8Array.from({ length: 256 }, (_, k)=>k);
    const dst = GL.SHADER_STORAGE_BUFFER;
    const src = h.send(data);
    a.call('glBufferStorage', [dst, 256, ...src, 0], 'glBufferStorage', [dst, 256, data, 0]);
    a.call('glBufferStorage', [dst, 256, ...src, 0], 'glBufferStorage', [dst, 256, data, 0]);
    for (const q of [GL.BUFFER_SIZE, GL.BUFFER_USAGE, GL.BUFFER_STORAGE_FLAGS,
        GL.BUFFER_IMMUTABLE_STORAGE, GL.BUFFER_ACCESS, GL.BUFFER_MAPPED])
    {
        a.query('glGetBufferParameterivARB', [dst, q]);
        a.query('glGetBufferParameteri64v', [dst, q], 'glGetBufferParameterivARB');
    }
    const status = h.rig.owner.pixels.glBufferSubDataARB(h.rig.owner.pixelRoot,
        a.side.id, dst, 0, 0, 8, ...src);
    a.js.glBufferSubDataARB(dst, 0, 8, data);
    assert.equal(status, 0);
    a.side.error('immutable storage');
    a.refuse('programSnapshotBytes', [0, 0, 0], -18);
    const [image] = a.side.generate('glGenTextures', 1);
    a.side.call('glBindTexture', [GL.TEXTURE_2D, image]);
    const def = [GL.TEXTURE_2D, 0, GL.RGBA8, 8, 8, 0, GL.RGBA, GL.UNSIGNED_BYTE];
    a.js.glTexImage2D(...def, h.rig.base + INPUT);
    const gpu = h.rig.owner.pixels;
    const root = h.rig.owner.pixelRoot;
    assert.equal(gpu.glTexImage2D(root, a.side.id, ...def, ...src), 0);
    a.side.error('image storage');
    a.call('glBindImageTexture', [1, image, 0, 0, 0, GL.READ_ONLY, GL.RGBA8]);
    assert.ok(a.rust('programSnapshotBytes', 0, 0, 0) > 0);
    a.call('glCopyBufferSubData', [dst, dst, 4, 0, 6, 0, 8], 'glCopyBufferSubData',
        [dst, dst, 4, 6, 8]);
    a.call('glCopyBufferSubData', [dst, dst, 4, 0, 32, 0, 8], 'glCopyBufferSubData',
        [dst, dst, 4, 32, 8]);
    const result = a.js.glGetBufferSubDataARB(dst, 0, 256);
    assert.ok(result instanceof Uint8Array);
    h.clear();
    h.rig.expected.set(result, OUT);
    const { owner } = h.rig;
    assert.equal(owner.pixels.glGetBufferSubDataARB(owner.pixelRoot, a.side.id,
        dst, 0, 0, 256, ...h.output), 256);
    h.rig.compare();
    b.side.vector('glDeleteBuffersARB', [buffer]);
    a.refuse('programSnapshotBytes', [0, 0, 0], -18);
    a.side.query('glGetIntegeri_v', [GL.SHADER_STORAGE_BUFFER_BINDING, 2]);
}

/** @param {Pair} h */
function errors(h){
    const { a, b, rig } = h;
    const p = a.call('glCreateProgram', []);
    const s = a.call('glCreateShader', [GL.FRAGMENT_SHADER]);
    a.call('glCreateShader', [0]);
    b.call('glUseProgram', [s]);
    b.call('glUseProgram', [666]);
    b.call('glUseProgram', [p]);
    b.call('glUniform1f', [-1, 0], 'uniform', [-1, 1, [0], 'f', 1]);
    a.query('glGetProgramiv', [s, 123]);
    a.query('glGetShaderiv', [p, 123]);
    a.query('glGetShaderiv', [s, GL.SPIR_V_BINARY]);
    a.call('glBindAttribLocation', [s, 33, ...h.text('bad')], 'glBindAttribLocation',
        [s, 33, 'bad']);
    a.call('glBindFragDataLocationIndexed', [s, 33, 2, ...h.text('bad')], 'bindFragData',
        [s, 33, 2, 'bad']);
    for (const [q, v] of [[GL.PROGRAM_SEPARABLE, 1], [GL.PROGRAM_BINARY_RETRIEVABLE_HINT, 1],
        [GL.PROGRAM_SEPARABLE, 2], [0xdead, 1]])
    {
        a.call('glProgramParameteri', [p, q, v]);
        b.query('glGetProgramiv', [p, q]);
    }
    a.call('glGetProgramBinary', [p]);
    a.call('glProgramBinary', [p, 0]);
    a.call('glGetHandleARB', [0x8b40], 'getHandleARB');
    a.call('glGetHandleARB', [0x8b48], 'getHandleARB');
    for (const id of [s, p, 0])
    {
        a.query('glGetObjectParameterivARB', [id, 0x8b4e], 'getObjectParameterARB');
        b.query('glGetObjectParameterfvARB', [id, 0x8b4f], 'getObjectParameterARB');
    }
    a.js.glCreateShader(123);
    a.js.glDeleteShader(p);
    assert.equal(a.rust('glCreateShader', 123), 0);
    assert.equal(a.rust('glDeleteShader', p), 0);
    b.call('glDeleteProgram', [s]);
    a.side.error('the first pending error survives, independently of the other context');
    a.side.call('glBegin', [GL.POINTS]);
    a.call('glUseProgram', [999]);
    a.call('glCreateShader', [999]);
    a.query('glGetShaderiv', [s, GL.COMPILE_STATUS]);
    a.side.call('glEnd', []);
    const third = rig.context();
    const isolated = h.actor(third);
    assert.equal(isolated.call('glIsProgram', [p]), 0);
    assert.equal(isolated.call('glCreateProgram', []), p);
    assert.equal(a.side.rust('shareLists', third.id), 0);
    third.close();
    const source = 'uniform sampler2D a; uniform samplerCube b;\n'
        + 'void main(){ gl_FragColor = texture2D(a, vec2(0.0)) + textureCube(b, vec3(1.0)); }';
    const fs = h.compile(b, s, 'fragment', source);
    assert.ok(fs);
    a.call('glAttachShader', [p, s]);
    const blob = h.link(a, p, { vertex: [], fragment: [fs], attribBindings: new Map() });
    assert.ok(blob.length);
    a.call('glUseProgram', [p]);
    b.call('glValidateProgram', [p]);
    a.query('glGetProgramiv', [p, GL.VALIDATE_STATUS]);
    a.string('glGetInfoLogARB', [p], 150, 'getInfoLogARB');
    a.refuse('programSnapshotBytes', [0, 1, 1], -18);
    const loc = b.locate('glGetUniformLocation', [p], 'b');
    a.call('glUniform1i', [loc, 1], 'uniform', [loc, 1, [1], 'i', 1]);
    b.call('glValidateProgram', [p]);
    a.query('glGetProgramiv', [p, GL.VALIDATE_STATUS]);
    b.call('glDeleteObjectARB', [s], 'deleteObjectARB');
    b.call('glDeleteObjectARB', [p], 'deleteObjectARB');
    assert.equal(b.call('glIsProgram', [p]), 1);
    a.side.close();
    assert.equal(b.call('glIsProgram', [p]), 0);
    assert.equal(b.call('glIsShader', [s]), 0);
    b.side.close();
}

/** @param {Pair} h @param {number} p */
function signatures(h, p){
    const { a } = h;
    const loc = a.locate('glGetUniformLocation', [p], 'tint');
    for (const direct of [true, false])
    {
        const stem = direct ? 'glProgramUniform' : 'glUniform';
        const prefix = direct ? [p, loc] : [loc];
        const ref = direct ? 'programUniform' : 'uniform';
        for (const suffix of ['f', 'd', 'i', 'ui'])
        {
            const kind = suffix[0];
            const width = kind === 'd' ? 8 : 4;
            const data = new Uint8Array(width * 16);
            const view = new DataView(data.buffer);
            const values = Array.from({ length: 16 }, (_, k)=>k + 1);
            for (const [k, value] of values.entries())
            {
                if (kind === 'd')
                {
                    view.setFloat64(k * width, value, true);
                }
                else if (kind === 'f')
                {
                    view.setFloat32(k * width, value, true);
                }
                else
                {
                    view.setUint32(k * width, value, true);
                }
            }
            const src = h.send(data);
            for (let n = 1; n <= 4; n++)
            {
                const args = [...prefix, 1, values.slice(0, n), kind, n, null];
                a.call(stem + n + suffix, [...prefix, ...values.slice(0, n)], ref, args);
                a.call(stem + n + suffix + 'v', [...prefix, 1, ...src], ref, args);
            }
            a.uniform(p, loc, suffix);
            a.uniform(p, loc, suffix, width * 4);
            if (kind !== 'f' && kind !== 'd')
            {
                continue;
            }
            for (let cols = 2; cols <= 4; cols++)
            {
                for (let rows = 2; rows <= 4; rows++)
                {
                    const dims = cols === rows ? String(cols) : cols + 'x' + rows;
                    const matrix = { cols, rows, transpose: true };
                    const args = direct ? [...prefix, 1, values, kind, cols * rows, matrix]
                        : [loc, 1, 1, values, cols, rows, kind];
                    a.call(stem + 'Matrix' + dims + kind + 'v', [...prefix, 1, 1, ...src],
                        direct ? ref : 'uniformMatrix', args);
                }
            }
        }
    }
}

/** @param {Pair} h @param {number} name */
function samplers(h, name){
    const { a, b } = h;
    for (const [q, value] of [[GL.TEXTURE_WRAP_S, GL.CLAMP_TO_EDGE],
        [GL.TEXTURE_MIN_FILTER, GL.LINEAR], [GL.TEXTURE_MAG_FILTER, -1]])
    {
        a.call('glSamplerParameteri', [name, q, value], 'samplerParameter', [name, q, [value]]);
        b.query('glGetSamplerParameteriv', [name, q], 'getSamplerParameter');
    }
    const lod = GL.TEXTURE_MIN_LOD;
    b.call('glSamplerParameterf', [name, lod, 1.5], 'samplerParameter', [name, lod, [1.5]]);
    a.query('glGetSamplerParameterfv', [name, lod], 'getSamplerParameter');
    for (const suffix of ['iv', 'fv', 'Iiv', 'Iuiv'])
    {
        const q = GL.TEXTURE_BORDER_COLOR;
        const values = [1, 2, 3, 4];
        const src = suffix === 'fv' ? Float32Array.from(values) : Int32Array.from(values);
        const input = h.send(new Uint8Array(src.buffer));
        const ref = suffix === 'iv' ? values.map(v=>v / 0x7fffffff) : values;
        a.call('glSamplerParameter' + suffix, [name, q, ...input], 'samplerParameter',
            [name, q, ref]);
        if (suffix === 'iv')
        {
            h.clear();
            values.forEach((v, k)=>h.view.setInt32(k * 4, v, true));
            assert.equal(b.rust('glGetSamplerParameteriv', name, q, ...h.output), 4);
            h.rig.compare();
        }
        else
        {
            b.query('glGetSamplerParameter' + suffix, [name, q], 'getSamplerParameter');
        }
    }
}

/** @param {Pair} h */
function snapshot(h){
    const { a, b, rig } = h;
    const { owner, high, low, actual, expected } = rig;
    const { p, slot, blob } = drawing(h, 2);
    signatures(h, p);
    const target = GL.UNIFORM_BUFFER;
    const [buffer] = a.side.generate('glCreateBuffers', 1);
    a.side.call('glBindBufferBase', [target, 0, buffer]);
    const data = Uint8Array.from({ length: 512 }, (_, k)=>k * 17);
    const src = h.send(data);
    const flags = GL.DYNAMIC_STORAGE_BIT;
    a.call('glBufferStorage', [target, 512, ...src, flags], 'glBufferStorage',
        [target, 512, data, flags]);
    a.side.call('glBindBufferRange', [target, 0, buffer, 256, 0, 128, 0],
        'glBindBufferRange', [target, 0, buffer, 256, 128]);
    a.side.call('glBindVertexBuffer', [3, buffer, 4, 0, 16], 'glBindVertexBuffer',
        [3, buffer, 4, 16]);
    a.side.call('glVertexAttribFormat', [slot, 4, GL.FLOAT, 0, 4], 'vertexAttribFormat',
        [slot, 4, GL.FLOAT, 0, 4, 'float']);
    a.side.call('glVertexAttribBinding', [slot, 3]);
    a.side.call('glEnableVertexAttribArrayARB', [slot]);
    const [texture] = a.side.generate('glGenTextures', 1);
    a.side.call('glBindTexture', [GL.TEXTURE_2D, texture]);
    const image = [GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE];
    const px = owner.pixels;
    const root = owner.pixelRoot;
    const id = a.side.id;
    a.js.glTexImage2D(...image, rig.base + INPUT);
    assert.equal(px.glTexImage2D(root, id, ...image, ...src), 0);
    a.side.error('image');
    for (const suffix of ['Iiv', 'Iuiv'])
    {
        const q = GL.TEXTURE_BORDER_COLOR;
        const values = [suffix === 'Iiv' ? -9 : 0xffffffff, 7, 42, 17];
        const bytes = new Uint8Array(new Uint32Array(values).buffer);
        const set = 'glTexParameter' + suffix;
        a.refuse(set, [GL.TEXTURE_2D, q, low + INPUT, high, 15], -2);
        a.call(set, [GL.TEXTURE_2D, q, ...h.send(bytes)], 'texParameterI',
            [GL.TEXTURE_2D, q, values]);
        a.query('glGetTexParameter' + suffix, [GL.TEXTURE_2D, q], 'glGetTexParameteriv');
    }
    const [sampler] = b.side.generate('glGenSamplers', 1);
    samplers(h, sampler);
    const wrap = b.js.getSamplerParameter(sampler, GL.TEXTURE_WRAP_S);
    const border = a.js.glGetTexParameteriv(GL.TEXTURE_2D, GL.TEXTURE_BORDER_COLOR);
    assert.ok(Array.isArray(wrap) && Array.isArray(border));
    a.side.call('glBindSampler', [0, sampler]);
    b.side.vector('glDeleteSamplers', [sampler]);
    const format = GL.RGBA8;
    for (const [unit, access] of [[2, GL.READ_WRITE], [8, 0], [1, 0]])
    {
        a.call('glBindImageTexture', [unit, texture, 1, 1, 3, access, format],
            'glBindImageTexture', [unit, texture, 1, true, 3, access, format]);
    }
    for (const q of [GL.IMAGE_BINDING_NAME, GL.IMAGE_BINDING_ACCESS, GL.IMAGE_BINDING_LEVEL,
        GL.IMAGE_BINDING_FORMAT, GL.IMAGE_BINDING_LAYER, GL.IMAGE_BINDING_LAYERED])
    {
        a.side.query('glGetIntegeri_v', [q, 2]);
    }
    const request = [0, 4, 1];
    a.refuse('programSnapshotBytes', [32, 1, 1], -18);
    const old = px.pixelToken(root, id, target, 0);
    const pending = px.pixelDevice(root, old);
    assert.ok(pending > old);
    assert.equal(a.rust('programPending', ...request), pending);
    a.refuse('programSnapshot', [...request, ...h.output], -16);
    assert.equal(px.pixelSupply(root, pending, ...h.send(data)), 1);
    assert.equal(a.rust('programPending', ...request), 0);
    const bytes = a.rust('programSnapshotBytes', ...request);
    assert.ok(bytes > blob.length && bytes < ROOM);
    a.refuse('programSnapshot', [...request, low + OUT, high, bytes - 1], -2);
    a.refuse('programSnapshot', [...request, rig.root - bytes + 1, 0, bytes], -2);
    const exported = a.exported(p, blob);
    h.clear();
    assert.equal(a.rust('programSnapshot', ...request, ...h.output), bytes);
    const record = actual.slice(OUT, OUT + bytes);
    const view = new DataView(record.buffer);
    /** @param {number} k @param {number} [start] */
    const word = (k, start = 0)=>view.getUint32(start + k * 4, true);
    assert.equal(word(0), owner.programs.programSnapshotLayout());
    assert.equal(word(1), bytes);
    assert.equal(word(2), p);
    assert.equal(word(3), a.rust('programIdentity', p, 0));
    assert.equal(word(4), a.rust('programIdentity', p, 1));
    assert.equal(word(5), a.rust('programIdentity', p, 2));
    assert.deepEqual([word(12), word(13), word(14)], request);
    assert.deepEqual(record.slice(word(6), word(7)), exported);
    assert.equal(word(11), 4);
    let at = word(10);
    const held = [];
    let vertex = false;
    let block = false;
    let sampled = false;
    for (let k = 0; k < word(11); k++)
    {
        const row = word(6) + 4 * (owner.programs.programHeaderWords()
            + word(1, at) * owner.programs.programResourceWords());
        const type = word(0, row);
        if (type === I.PROGRAM_INPUT && word(3, at) === slot)
        {
            vertex = true;
            assert.equal(word(6, at), 8);
            assert.equal(word(13, at), 16);
            assert.equal(word(16, at), 3);
            assert.equal(word(17, at), 4);
            assert.equal(word(18, at), 2);
        }
        if (type === I.UNIFORM_BLOCK)
        {
            block = true;
            assert.equal(word(6, at), 256);
            assert.equal(word(7, at), 128);
        }
        if (type === I.UNIFORM)
        {
            sampled = true;
            assert.equal(word(4, at), texture);
            assert.ok(word(16, at));
            assert.equal(word(9, at), 1);
            const settings = at + 80;
            const samplerAt = settings + word(8, at) / 2;
            assert.equal(view.getFloat64(samplerAt + 16 + 2 * 8, true), wrap[0]);
            for (let lane = 0; lane < 4; lane++)
            {
                const value = view.getFloat64(settings + 16 + (20 + lane) * 8, true);
                assert.equal(value, border[lane]);
            }
        }
        for (let j = 0; j < word(9, at); j++)
        {
            const level = at + 80 + word(8, at) + j * word(15);
            const token = word(0, level);
            const place = (px.pixelInfo(root, token, 1) >>> 0) + px.pixelInfo(root, token, 2)
                * 2 ** 32;
            const size = word(1, level);
            const memory = new Uint8Array(actual.buffer, place, size);
            assert.deepEqual(memory, data.slice(0, size));
            held.push({ token, memory, before: memory.slice() });
        }
        at += word(0, at);
    }
    assert.ok(vertex && block && sampled);
    assert.equal(at, bytes);
    assert.equal(held.length, 3);
    assert.equal(px.pixelInfo(root, pending, 4), 2);
    expected.set(record, OUT);
    rig.compare();
    const update = h.send(data.slice().fill(42));
    assert.equal(px.glBufferSubDataARB(root, id, target, 0, 0, 512, ...update), 0);
    a.js.glBufferSubDataARB(target, 0, 512, rig.base + INPUT);
    a.side.error('subdata');
    assert.notEqual(px.pixelToken(root, id, target, 0), pending);
    assert.equal(px.glTexImage2D(root, id, ...image, ...update), 0);
    a.js.glTexImage2D(...image, rig.base + INPUT);
    a.side.error('replace texture');
    b.call('glUniformBlockBinding', [p, 0, 1]);
    a.side.vector('glDeleteTextures', [texture]);
    a.side.vector('glDeleteBuffersARB', [buffer]);
    a.side.query('glGetIntegeri_v', [GL.IMAGE_BINDING_NAME, 2]);
    assert.equal(a.side.generate('glCreateBuffers', 1)[0], buffer);
    assert.equal(a.side.generate('glGenTextures', 1)[0], texture);
    h.close();
    for (const { memory, before, token } of held)
    {
        assert.deepEqual(memory, before);
        assert.equal(px.pixelRelease(root, token), 1);
    }
    assert.equal(px.pixelInfo(root, pending, 0), -1);
    assert.deepEqual(actual.slice(OUT, OUT + bytes), record);
    rig.compare();
}

/** @param {Pair} h */
function separable(h){
    const { a, b, rig } = h;
    const create = 'glCreateShaderProgramv';
    const stage = GL.FRAGMENT_SHADER;
    a.call(create, [stage, -1], create, [stage, null]);
    b.call(create, [123, 0], create, [123, []]);
    for (const source of ['void main( {',
        '#version 330\nuniform vec4 tint; out vec4 c; void main(){ c = tint; }'])
    {
        const parts = [source];
        const compiled = compileShader(parts, 'fragment');
        const linked = compiled.unit && linkProgram({ vertex: [], fragment: [compiled.unit],
            attribBindings: new Map() });
        const ticket = a.rust('programTicket');
        const blob = linked?.ok ? metadata(rig.owner.programs, linked.program, ticket)
            : new Uint8Array();
        const log = new TextEncoder().encode(compiled.log + (linked?.log ?? ''));
        const args = [stage, 1, ...h.send(packed(parts)), ticket,
            ...h.send(blob, INPUT + 1024), blob.length, ...h.send(log, LOG), log.length];
        const short = args.slice();
        short[4]--;
        a.refuse(create, short, -2);
        const p = b.call(create, args, create, [stage, parts]);
        a.refuse(create, args, -17);
        for (const q of [GL.PROGRAM_SEPARABLE, GL.LINK_STATUS, GL.ATTACHED_SHADERS])
        {
            a.query('glGetProgramiv', [p, q]);
        }
        a.string('glGetProgramInfoLog', [p]);
        a.call('glUseProgram', [p]);
        if (blob.length)
        {
            a.exported(p, blob);
        }
        b.call('glDeleteProgram', [p]);
    }
    h.close();
}

/** @param {Pair} h */
function conventional(h){
    const { a, b, rig } = h;
    const vertex = a.call('glCreateShader', [GL.VERTEX_SHADER]);
    const p = b.call('glCreateProgram', []);
    const vs = h.compile(a, vertex, 'vertex', `#version 120
void main(){
    gl_Position = gl_Vertex + gl_Color + gl_SecondaryColor + gl_MultiTexCoord5
        + vec4(gl_Normal, gl_FogCoord);
}`);
    assert.ok(vs);
    a.call('glAttachShader', [p, vertex]);
    const blob = h.link(a, p, { vertex: [vs], fragment: [], attribBindings: new Map() });
    assert.ok(blob.length);
    a.call('glUseProgram', [p]);
    b.locate('glGetAttribLocation', [p], 'gl_Color');
    const [buffer] = a.side.generate('glCreateBuffers', 1);
    a.side.call('glBindBufferARB', [GL.ARRAY_BUFFER, buffer]);
    const values = Float32Array.of(1, 0, 0, 1, 0.25, 0.5, 0.75, 1);
    const data = new Uint8Array(values.buffer);
    a.call('glBufferStorage', [GL.ARRAY_BUFFER, 32, ...h.send(data), 0],
        'glBufferStorage', [GL.ARRAY_BUFFER, 32, data, 0]);
    a.side.call('glColorPointer', [4, GL.FLOAT, 16, 0, 0], 'glColorPointer',
        [4, GL.FLOAT, 16, 0]);
    a.side.call('glEnableClientState', [GL.COLOR_ARRAY]);
    a.side.refuse('glArrayElement', [2, 0, 0, 0], -2, b.side.state);
    a.side.call('glArrayElement', [1, 0, 0, 0], 'glArrayElement', [1]);
    a.side.query('glGetFloatv', [GL.CURRENT_COLOR], 'glGetFloatv', 4, true);
    assert.ok(a.rust('programSnapshotBytes', 1, 1, 1) > 0);
    a.refuse('programSnapshotBytes', [1, 2, 1], -18);
    rig.compare();
    h.close();
}

/** @param {Pair} h */
function bufferTexture(h){
    const { a, b, rig } = h;
    const s = a.call('glCreateShader', [GL.FRAGMENT_SHADER]);
    const p = b.call('glCreateProgram', []);
    const fs = h.compile(a, s, 'fragment', `#version 400
uniform samplerBuffer table;
uniform dmat2 coeff;
uniform uvec3 factors;
out vec4 c;
void main(){
    c = texelFetch(table, 1) + vec4(float(coeff[1][1]) + float(factors.y));
}`);
    assert.ok(fs);
    b.call('glAttachShader', [p, s]);
    const blob = h.link(b, p, { vertex: [], fragment: [fs], attribBindings: new Map() });
    assert.ok(blob.length);
    a.call('glUseProgram', [p]);
    const loc = b.locate('glGetUniformLocation', [p], 'coeff');
    const matrix = Float64Array.of(1 / 3, 5, 7, 9);
    const input = h.send(new Uint8Array(matrix.buffer));
    b.call('glProgramUniformMatrix2dv', [p, loc, 1, 1, ...input], 'programUniform',
        [p, loc, 1, matrix, 'd', 4, { cols: 2, rows: 2, transpose: true }]);
    a.uniform(p, loc, 'd');
    const where = a.locate('glGetUniformLocation', [p], 'factors');
    const vector = [0xffffffff, 7, 9];
    a.call('glUniform3ui', [where, ...vector], 'uniform', [where, 1, vector, 'u', 3]);
    b.uniform(p, where, 'ui');
    a.exported(p, blob);
    const [texture] = a.side.generate('glGenTextures', 1);
    const [buffer] = a.side.generate('glCreateBuffers', 1);
    const target = GL.TEXTURE_BUFFER;
    a.side.call('glBindTexture', [target, texture]);
    const { pixels, pixelRoot } = rig.owner;
    a.refuse('programSnapshotBytes', [0, 1, 1], -18);
    const data = Uint8Array.from({ length: 64 }, (_, k)=>k);
    /** @param {number} fill */
    function replace(fill){
        a.side.call('glBindBufferARB', [GL.ARRAY_BUFFER, buffer]);
        data.fill(fill);
        a.call('glBufferStorage', [GL.ARRAY_BUFFER, 64, ...h.send(data), 0],
            'glBufferStorage', [GL.ARRAY_BUFFER, 64, data, 0]);
    }
    replace(37);
    const id = a.side.id;
    const args = [target, GL.RGBA8, buffer];
    a.js.glTexBufferRange(...args, 8, 32);
    assert.equal(pixels.glTexBufferRange(pixelRoot, id, ...args, 8, 0, 32, 0), 0);
    a.side.error('texture range');
    h.clear();
    const size = a.rust('programSnapshot', 0, 1, 1, ...h.output);
    assert.ok(size > blob.length);
    const record = rig.actual.slice(OUT, OUT + size);
    rig.expected.set(record, OUT);
    const view = new DataView(record.buffer);
    const row = view.getUint32(40, true);
    assert.equal(view.getUint32(row + 24, true), 8);
    assert.equal(view.getUint32(row + 28, true), 32);
    const first = row + 80 + view.getUint32(row + 32, true);
    const token = view.getUint32(first, true);
    assert.equal(pixels.pixelToken(pixelRoot, id, target, 0), token);
    const at = (pixels.pixelInfo(pixelRoot, token, 1) >>> 0)
        + pixels.pixelInfo(pixelRoot, token, 2) * 2 ** 32;
    const bytes = new Uint8Array(rig.actual.buffer, at, 64);
    const saved = data.slice();
    b.side.vector('glDeleteBuffersARB', [buffer]);
    a.refuse('programSnapshotBytes', [0, 1, 1], -18);
    assert.equal(b.side.generate('glCreateBuffers', 1)[0], buffer);
    replace(89);
    assert.ok(pixels.pixelToken(pixelRoot, id, target, 0) > token);
    assert.ok(a.rust('programSnapshotBytes', 0, 1, 1) > 0);
    assert.deepEqual(bytes, saved);
    assert.equal(pixels.pixelRelease(pixelRoot, token), 1);
    rig.compare();
    h.close();
}

for (const high of [0, 1])
{
    test(`memory${high ? 64 : 32} shared programs and compiler records`, async()=>{
        const rig = await setup(high);
        for (let seed = 0; seed < 8; seed++)
        {
            const h = pair(rig);
            const made = drawing(h, seed);
            writes(h, made, seed);
            relink(h, made, seed);
            h.close();
        }
        compilerLifetime(pair(rig));
        const work = pair(rig);
        compute(work);
        work.close();
        errors(pair(rig));
        snapshot(pair(rig));
        separable(pair(rig));
        conventional(pair(rig));
        bufferTexture(pair(rig));
        const layout = new Set(['programLayout', 'programHeaderWords',
            'programResourceWords', 'programSnapshotLayout']);
        const missed = Object.keys(rig.owner.programs).filter(name=>!layout.has(name)
            && !rig.covered.has(name));
        assert.deepEqual(missed, []);
        rig.close();
    });
}
