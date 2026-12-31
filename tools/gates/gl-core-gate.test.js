/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { GL_COMMANDS } from '../../modules/core/src/layers/graphics/opengl/commands.js';
import { GPU, createPlayer } from '../../modules/core/src/layers/graphics/opengl-core/commands.js';

const root = new URL('../../modules/core/src/layers/graphics/opengl-core/', import.meta.url);

test('the compiled OpenGL pair belongs to these sources and ring slots', ()=>{
    execFileSync(process.execPath, ['modules/core/scripts/build-opengl-core.mjs', '--check'],
        { cwd: new URL('../../', import.meta.url) });
});

test('both address widths use only the supplied state and output, even on failure', ()=>{
    const slot = (/** @type {string} */ name)=>GL_COMMANDS.commandSlot(name);
    for (const wide of [false, true])
    {
        const memory = new WebAssembly.Memory(/** @type {any} */ (wide
            ? { address: 'i64', initial: 1n, maximum: 262144n, shared: true }
            : { initial: 1, maximum: 65536, shared: true }));
        const bytes = new Uint8Array(memory.buffer);
        bytes.fill(0xa5);
        const binary = readFileSync(new URL(wide ? 'gl64.wasm' : 'gl.wasm', root));
        const mod = new WebAssembly.Module(binary);
        assert.deepEqual(WebAssembly.Module.imports(mod),
            [{ module: 'env', name: 'memory', kind: 'memory' }]);
        const instance = new WebAssembly.Instance(mod, { env: { memory } });
        assert.ok(bytes.every(x=>x === 0xa5), 'no static data at offset zero');
        const s = new Uint32Array(memory.buffer, 4096, 256);
        s.fill(0);
        s.set([0, 0, 0x201, 0x207, 0, 0x1e00, 0, 0, 64, 64, 64, 64, 0x84c0]);
        const input = new Uint32Array(memory.buffer, 8192, 64);
        const output = new Uint32Array(memory.buffer, 12288, 64);
        const lower = /** @type {Function} */ (instance.exports.lower);
        /** @param {number[]} ops @param {number} [capacity] */
        const run = (ops, capacity = 64)=>{
            input.set(ops);
            const before = bytes.slice();
            const result = lower(wide ? 4096n : 4096, wide ? 8192n : 8192, ops.length,
                wide ? 12288n : 12288, capacity);
            for (const [at, end] of [[0, 4096], [5120, 12288], [12288 + capacity * 4, 65536]])
            {
                assert.deepEqual(bytes.subarray(at, end), before.subarray(at, end));
            }
            return result;
        };
        const frame = [slot('glClear'), 12, 0x4500,
            slot('glDrawArrays'), 28, 4, 0, 3, 0, 0, slot('glDrawArrays'), 28, 4, 0, 3, 0, 0];
        const expected = [GPU.BEGIN, 0, GPU.VERTEX, 0, 1, 0, GPU.GROUP, 0, 2,
            GPU.PIPELINE, 368, GPU.SCISSOR, 0, 0, 64, 64,
            GPU.DRAW, 3, 0, GPU.DRAW, 3, 0, GPU.END, GPU.SUBMIT];
        assert.equal(run(frame), expected.length);
        assert.deepEqual([...output.slice(0, expected.length)], expected);
        output.fill(0xa5);
        assert.equal(run(frame, 2), -2);
        assert.equal(run(frame.slice(0, -1)), -1);
        assert.equal(run([slot('glClear'), 0, 0x4500]), -1);
        assert.equal(run([99999, 8]), -3);
        assert.equal(run([slot('glScissor'), 24, 0, 0, -1, 2,
            slot('glDepthFunc'), 12, 999]), 0);
        assert.equal(s[0], 0x501, 'first error sticks');
        assert.equal(s[8], 64, 'invalid scissor left state alone');
        assert.equal(run([slot('glBindBufferARB'), 16, 0x8892, 21,
            slot('glVertexPointer'), 24, 3, 0x1406, 12, 0x80000000,
            slot('glBindBufferARB'), 16, 0x8892, 22]), 0);
        assert.equal(s[13], 22);
        assert.equal(s[19], 0x80000000);
        assert.equal(s[20], 21);
        assert.equal(run(frame), -3, 'no invented draw after unsupported layout change');
    }
});

test('GPU lists use real upload offsets, release handles and fail on truncated input', ()=>{
    const calls = /** @type {any[]} */ ([]);
    const gpu = { destroy: ()=>calls.push('destroy') };
    const plan = { objects: [null, null], descriptors: [{ size: 16 }], passes: [] };
    const upload = new Uint8Array(64);
    const device = { createBuffer: (/** @type {any} */ d)=>{
        assert.equal(d, plan.descriptors[0]);
        return gpu;
    }, queue: { writeBuffer: (/** @type {any[]} */ ...args)=>calls.push(args) } };
    const play = createPlayer(device, plan, upload);
    const list = new Uint32Array([GPU.BUFFER, 1, 0, GPU.WRITE, 1, 4, 12, 8, GPU.DROP, 1]);
    assert.throws(()=>play(list, 5), /truncated/);
    assert.deepEqual(calls, []);
    play(list, list.length);
    assert.deepEqual(calls, [[gpu, 4, upload, 12, 8], 'destroy']);
    assert.equal(plan.objects[1], null);
    assert.throws(()=>play(new Uint32Array([123]), 1), /unknown/);
});
