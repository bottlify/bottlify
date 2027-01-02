/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The oracle keeps its own guest bytes and sends real immediate pieces to the capture. */

import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { portOver } from '../../../memory/pointers.fixture.js';
import { testHold } from '../../../cache/testing.fixture.js';
import { createGlContext } from '../context.js';
import { CANONICAL_STRIDE, expandMode, topologyOf } from '../gpu-layout.js';
import { openGlContexts } from './context.js';

export const HIGH = 2 ** 32;
export const INPUT = 259;
export const STREAM = 2049;
const STREAM_BYTES = 8192;
const SIZE = 65536;
const OUT = 3;
const MARK = 0xa5;

/** @typedef {ReturnType<typeof import('../gpu.js').createGpuRenderer>} Renderer */
/** @typedef {Record<string, (...args: unknown[]) => unknown>} Calls */

/** @param {number} high */
export async function setup(high){
    const run = await createMemory({ memory: { hot: 32 << 20, reserve: high * HIGH } });
    assert.equal(run.address, high ? 'i64' : 'i32');
    let root = 0;
    let length = 0;
    const owner = openGlContexts({
        memory: run.memory,
        place(bytes, options){
            const at = run.place(bytes, options);
            if (!root)
            {
                root = at;
                length = bytes;
            }
            return at;
        },
        give: at=>run.give(at),
    });
    const low = run.place(SIZE);
    const area = high ? run.place(HIGH, { reaching: true }) : 0;
    const base = low + high * HIGH;
    if (high)
    {
        assert.ok(area <= base && base + SIZE <= area + HIGH);
        run.reach(area, base - area, base - area + SIZE);
    }
    const guard = new Uint8Array(run.memory.buffer, low, SIZE).fill(0xce);
    const actual = new Uint8Array(run.memory.buffer, base, SIZE).fill(MARK);
    const expected = new Uint8Array(SIZE).fill(MARK);
    const input = new DataView(expected.buffer, INPUT);
    const data = new DataView(expected.buffer);
    const directory = new Uint8Array(run.memory.buffer, root, length);
    /** @type {import('./context.js').Kernel} */
    const entries = { ...owner.kernel, ...owner.immediate, ...owner.objects };
    /** @type {Set<string>} */
    const covered = new Set();
    const streams = [1, 0];
    const used = [0, 0];
    /** @type {number[]} */
    const released = [];

    function compareBytes(){
        assert.deepEqual(actual, expected);
        if (high)
        {
            assert.ok(guard.every(v=>v === 0xce));
        }
        return used[0] + used[1];
    }

    /** @param {number} [profile] @param {boolean} [record] @param {boolean} [twinCounts] */
    function context(profile = 2, record = false, twinCounts = false){
        const lane = record ? (streams.pop() ?? assert.fail('no free capture stream')) : -1;
        const stream = record ? STREAM + lane * STREAM_BYTES : 0;
        if (record)
        {
            used[lane] = 0;
        }
        /** @type {Pick<Renderer, 'attach' | 'detach' | 'drawImmediate' | 'releaseBuffer'>} */
        const capture = {
            attach(){},
            detach(){},
            releaseBuffer(buffer){
                released.push(buffer.name);
            },
            drawImmediate(_context, _scene, mode, pieces, count){
                const cursor = stream + used[lane];
                const order = expandMode(mode, count);
                const topology = topologyOf(mode);
                const list = topology === 'point-list' ? 0 : topology === 'line-list' ? 1 : 4;
                const offset = 32 + count * CANONICAL_STRIDE;
                const indices = order?.length ?? 0;
                const bytes = offset + indices * 4;
                assert.ok(cursor + bytes <= stream + STREAM_BYTES);
                const header = [0x474c4901, bytes, mode, list, count, CANONICAL_STRIDE,
                    offset, indices];
                header.forEach((v, k)=>data.setUint32(cursor + k * 4, v, true));
                let at = 32;
                for (const piece of pieces)
                {
                    const size = Math.min(piece.length, offset - at);
                    expected.set(piece.subarray(0, size), cursor + at);
                    at += size;
                }
                assert.equal(at, offset);
                order?.forEach((v, k)=>data.setUint32(cursor + offset + k * 4, v, true));
                used[lane] += bytes;
            },
        };
        const id = owner.create(4, 6, profile, 0, 0, 0);
        const state = new Uint8Array(run.memory.buffer, owner.word(id) * 4, owner.bytes);
        const ref = createGlContext({
            run, raster: false, holds: testHold, twinCounts,
            version: { major: 4, minor: 6, profile, flags: 0 },
            memory: { guest: portOver(expected, {}, high ? 8 : 4, base) },
            ...(record ? { gpu: /** @type {Renderer} */ (capture) } : {}),
        });
        const js = /** @type {Calls} */ (/** @type {unknown} */ (ref));
        ref.attach({ width: 7, height: 5, doubleBuffered: true, depthBits: 24 });
        assert.equal(owner.kernel.attach(id, 7, 5, 1, 24), 0);
        /** @param {string} name @param {...number} args */
        function rust(name, ...args){
            covered.add(name);
            return entries[name](id, ...args);
        }
        /** @param {string} label */
        function error(label){
            assert.equal(owner.kernel.glGetError(id), ref.glGetError(), label);
        }
        /** @param {string} name @param {number[]} args
         * @param {string} [method] @param {unknown[]} [values] */
        function call(name, args, method = name, values = args){
            const label = `${name}(${args})`;
            const answer = js[method](...values);
            const status = rust(name, ...args);
            assert.equal(status, answer ?? 0, label);
            error(label);
            return status;
        }
        /** @param {string} name @param {number[]} keys @param {string} [method]
         * @param {number} [stride] @param {boolean} [float] @param {unknown[]} [params] */
        function query(name, keys, method = name, stride = 4, float = false, params = keys){
            const values = js[method](...params) ?? [];
            assert.ok(Array.isArray(values), method);
            actual.fill(MARK, 0, INPUT);
            expected.fill(MARK, 0, INPUT);
            values.forEach((v, i)=>{
                const at = OUT + stride * i;
                if (stride === 1)
                {
                    data.setUint8(at, v);
                }
                else if (float && stride === 8)
                {
                    data.setFloat64(at, v, true);
                }
                else if (float)
                {
                    data.setFloat32(at, v, true);
                }
                else if (stride === 8)
                {
                    data.setBigUint64(at, BigInt(v), true);
                }
                else
                {
                    data.setUint32(at, v, true);
                }
            });
            const label = `${name}(${keys})`;
            assert.equal(rust(name, ...keys, low + OUT, high, 128), values.length, label);
            assert.deepEqual(actual.subarray(0, INPUT), expected.subarray(0, INPUT), label);
            error(label);
        }
        /** @param {...number} keys */
        function check(...keys){
            for (const key of keys)
            {
                query('glGetIntegerv', [key]);
            }
        }
        /** @param {string} name @param {...number} args */
        function generate(name, ...args){
            const names = js[name](...args);
            assert.ok(Array.isArray(names));
            actual.fill(MARK, 0, INPUT);
            expected.fill(MARK, 0, INPUT);
            names.forEach((v, i)=>data.setUint32(OUT + 4 * i, v, true));
            assert.equal(rust(name, ...args, low + OUT, high, 128), names.length, name);
            assert.deepEqual(actual.subarray(0, INPUT), expected.subarray(0, INPUT), name);
            error(name);
            return /** @type {number[]} */ (names.slice());
        }
        /** @param {string} name @param {number[]} names @param {number[]} [prefix] */
        function vector(name, names, prefix = []){
            names.forEach((n, k)=>input.setUint32(k * 4, n, true));
            send();
            const values = prefix.length ? [...prefix, names.length, names] : [names];
            call(name, [...prefix, names.length, low + INPUT, high, names.length * 4],
                name, values);
            assert.deepEqual(actual.subarray(INPUT, STREAM), expected.subarray(INPUT, STREAM));
        }
        /** @param {string} name @param {number[]} args @param {number} answer
         * @param {Uint8Array} [peer] */
        function refuse(name, args, answer, peer){
            const before = state.slice();
            const other = peer?.slice();
            const shared = directory.slice();
            const bytes = actual.slice();
            for (let k = 0; k < 2; k++)
            {
                assert.equal(rust(name, ...args), answer, name);
                assert.deepEqual(state, before, name);
                if (peer)
                {
                    assert.deepEqual(peer, other, name);
                }
                assert.deepEqual(directory, shared, name);
                assert.deepEqual(actual, bytes, name);
            }
        }
        /** @param {number} bytes */
        function reserve(bytes){
            assert.ok(record && bytes <= STREAM_BYTES);
            assert.equal(rust('reserveImmediate', low + stream, high, bytes), 0);
        }
        // cold: one pair of contexts for a program in the differential gate.
        return {
            id, ref, js, state, call, query, generate, vector, refuse, error, check, rust, reserve,
            stream,
            clear(){
                assert.ok(record);
                actual.fill(MARK, stream, stream + STREAM_BYTES);
                expected.fill(MARK, stream, stream + STREAM_BYTES);
                used[lane] = 0;
            },
            compare(){
                compareBytes();
                return record ? used[lane] : 0;
            },
            close(){
                ref.destroy();
                owner.give(id);
                if (record)
                {
                    streams.push(lane);
                }
            },
        };
    }

    function send(){
        actual.set(expected.subarray(INPUT, STREAM), INPUT);
    }
    // cold: the Cellar run and the capture belong to one test width.
    return {
        owner, low, high, base, actual, expected, input, context, covered, send, root,
        compare: compareBytes, released,
        clear(){
            actual.fill(MARK, STREAM);
            expected.fill(MARK, STREAM);
            used.fill(0);
        },
        close(){
            owner.close();
            if (area)
            {
                run.give(area);
            }
            run.give(low);
            run.close();
        },
    };
}
