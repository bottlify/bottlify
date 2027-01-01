/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { rustModule } from '../../../../system/rust-module.js';
import { GL } from '../constants.js';
import { GL_CONTEXT_32, GL_CONTEXT_64, SOURCE_SHA256 } from './context.bytes.js';
import { MATCH, MATRIX_INPUTS, OTHER, PROBE_ANGLES } from './context.fixture.js';
import { checked, openGlContexts } from './context.js';

test('both context builds come from this lib.rs and need only the shared memory and bases', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.glContext));
    for (const bytes of [GL_CONTEXT_32, GL_CONTEXT_64])
    {
        const module = new WebAssembly.Module(/** @type {BufferSource} */ (bytes));
        assert.deepEqual(WebAssembly.Module.imports(module).map(entry=>entry.name),
            ['memory', '__memory_base', '__table_base']);
    }
});

const HIGH = 2 ** 32;
for (const reserve of [0, HIGH])
{
    const width = reserve ? 'i64' : 'i32';
    test(`${width} validates the entire span, room, layout and both address words`, async t=>{
        const run = await createMemory({ memory: { hot: 32 << 20, reserve } });
        assert.equal(run.address, width);
        /** @type {number[][]} */
        const losses = [];
        const owner = openGlContexts(run, (op, status)=>losses.push([op, status]));
        const { kernel, bytes, layout } = owner;
        const head = owner.create(4, 6, 2, 0, 0, 0);
        const base = owner.word(head) * 4;
        const out = run.place(128);
        const memory = run.memory;
        const words = new Uint32Array(memory.buffer, base, bytes / 4);
        const guard = new Uint8Array(memory.buffer, out, 128).fill(0xa5);
        const size = reserve ? GL_CONTEXT_64.length : GL_CONTEXT_32.length;
        const calls = Object.keys(kernel).filter(name=>name.startsWith('gl')).length;
        t.diagnostic(`${width} wasm ${size} bytes, context ${bytes} bytes, ${calls} GL entries`);
        assert.equal(words[0], layout);
        assert.equal(layout, 0x474c4303);
        assert.equal(kernel.attach(head, 13, 17, 1, 24), 0);
        const before = words.slice();
        const untouched = guard.slice();
        assert.equal(kernel.init, undefined);
        assert.equal(kernel.release, undefined);
        assert.equal(kernel.attach(head, HIGH, 4, 1, 24), -1);
        assert.equal(kernel.attach(head, 4, 4, 1, -1), -1);
        assert.equal(kernel.attach(head, 4, 4, HIGH, 24), -1);
        assert.equal(kernel.attach(head, -1, 4, 1, 24), -1);
        assert.equal(kernel.glEnable(head + 1, GL.BLEND), -1);
        assert.equal(kernel.glEnable(0, GL.BLEND), -1);
        assert.throws(()=>owner.unsupported(77), /unsupported call/);
        assert.deepEqual(losses, [[77, -3]]);
        assert.throws(()=>checked(-1), /invalid context/);
        const get = kernel.glGetDoublev;
        assert.equal(get(head, GL.VIEWPORT, 0, 0, 0), 0);
        for (const [lo, hi, room] of [[out, 0, 31], [out, 1, 32], [out, -1, 32],
            [out, 0, -1], [out, 0, 0], [out, 0, HIGH + 32], [out + HIGH, 0, 32],
            [out, HIGH, 32], [out + 0.5, 0, 32], [out, 0, NaN],
            [base - 31, 0, 32], [base + bytes - 1, 0, 32], [-8, -1, 32],
            [memory.buffer.byteLength - 31, 0, 32]])
        {
            assert.equal(get(head, GL.VIEWPORT, lo, hi, room), -2);
            assert.deepEqual(words, before);
            assert.deepEqual(guard, untouched);
        }
        for (const [name, stride] of /** @type {[string, number][]} */ ([
            ['glGetBooleanv', 1], ['glGetIntegerv', 4], ['glGetFloatv', 4],
            ['glGetDoublev', 8], ['glGetInteger64v', 8],
        ]))
        {
            const read = kernel[name];
            const need = stride * 16;
            for (let retry = 0; retry < 2; retry++)
            {
                assert.equal(read(head, GL.MODELVIEW_MATRIX, out, 0, need - 1), -2);
                assert.deepEqual(guard, untouched);
                assert.deepEqual(words, before);
            }
            assert.equal(read(head, GL.MODELVIEW_MATRIX, out, 0, need), 16);
            const first = guard.slice();
            guard.fill(0xa5);
            assert.equal(read(head, GL.MODELVIEW_MATRIX, out, 0, need), 16);
            assert.deepEqual(guard, first);
            guard.fill(0xa5);
        }
        words[0] ^= 1;
        assert.equal(get(head, GL.VIEWPORT, out, 0, 32), -1);
        assert.equal(kernel.glEnable(head, GL.DITHER), -1);
        words[0] = layout;
        assert.deepEqual(words, before);
        assert.deepEqual(guard, untouched);
        assert.equal(get(head, GL.VIEWPORT, out, 0, 32), 4);
        assert.deepEqual([...new Float64Array(memory.buffer, out, 4)], [0, 0, 13, 17]);
        assert.deepEqual(words, before);
        if (reserve)
        {
            // Reserve address space only. Charge the page we actually touch. The low
            // word names a different, live output whose bytes must not change.
            const area = run.place(HIGH, { reaching: true });
            const far = HIGH + out;
            assert.ok(far >= area && far + 32 <= area + HIGH);
            run.reach(area, far - area, far - area + 32);
            const high = new Float64Array(memory.buffer, far, 4);
            high.fill(42);
            guard.fill(0xa5);
            assert.equal(get(head, GL.VIEWPORT, out, 1, 32), 4);
            assert.deepEqual([...high], [0, 0, 13, 17]);
            assert.deepEqual(guard, untouched);
            const second = (base + HIGH) / 4;
            run.reach(area, base + HIGH - area, base + HIGH - area + bytes);
            const raw = /** @type {import('./context.js').Kernel} */ (/** @type {unknown} */ (
                rustModule(memory, GL_CONTEXT_32, GL_CONTEXT_64)));
            const directory = run.place(raw.directoryBytes());
            const root = directory / 4;
            assert.equal(raw.start(root, raw.directoryBytes()), 0);
            const id = raw.init(root, second, bytes, 4, 6, 2, 0, 0, 0);
            assert.ok(id > 0);
            assert.equal(raw.glEnable(root, id, GL.BLEND), 0);
            assert.equal(raw.glIsEnabled(root, id, GL.BLEND), 1);
            assert.equal(kernel.glIsEnabled(head, GL.BLEND), 0);
            assert.deepEqual(words, before);
            assert.equal(raw.release(root, id) >>> 0, second);
            assert.equal(raw.finish(root), 0);
            run.give(directory);
            run.give(area);
        }
        run.give(out);
        owner.give(head);
        owner.close();
        run.close();
    });

    test(`${width} each cold sample is required and the directory profile is immutable`,
        async()=>{
            const run = await createMemory({ memory: { hot: 32 << 20, reserve } });
            const raw = /** @type {import('./context.js').Kernel} */ (/** @type {unknown} */ (
                rustModule(run.memory, GL_CONTEXT_32, GL_CONTEXT_64)));
            const bytes = raw.contextBytes();
            const length = raw.directoryBytes();
            const root = run.place(length) / 4;
            const head = run.place(bytes) / 4;
            const out = run.place(128);
            const stored = new Float64Array(run.memory.buffer, out, 16);
            const directory = new Uint8Array(run.memory.buffer, root * 4, length);
            const state = new Uint8Array(run.memory.buffer, head * 4, bytes);
            for (const mismatch of [-1, 0, 1, 2, 3])
            {
                assert.equal(raw.start(root, length), 0);
                if (mismatch !== -1)
                {
                    const samples = MATCH.map((v, i)=>i === mismatch ? OTHER[i] : v);
                    assert.equal(raw.probeRotation(root, ...samples), 0);
                    assert.equal(raw.probeRotation(root, ...MATCH), -1);
                }
                const id = raw.init(root, head, bytes, 4, 6, 2, 0, 0, 0);
                assert.ok(id > 0);
                const opened = directory.slice();
                const before = state.slice();
                assert.equal(raw.probeRotation(root, ...MATCH), -1);
                for (const name of MATRIX_INPUTS)
                {
                    const size = name.endsWith('f') ? 64 : 128;
                    assert.equal(raw[name](root, id, root * 4, 0, size), -2);
                    assert.equal(raw[name](root, id, root * 4 - size + 1, 0, size), -2);
                }
                assert.deepEqual(state, before);
                for (const [i, angle] of PROBE_ANGLES.entries())
                {
                    const status = raw.glRotated(root, id, angle, 0, 0, 1);
                    if (mismatch === 3)
                    {
                        assert.equal(status, 0);
                        assert.equal(raw.glGetDoublev(root, id, GL.MODELVIEW_MATRIX, out, 0, 128),
                            16);
                        assert.equal(stored[i === 2 ? 1 : 0], MATCH[i]);
                        assert.equal(raw.glLoadIdentity(root, id), 0);
                    }
                    else
                    {
                        assert.equal(status, -3);
                        assert.deepEqual(state, before);
                    }
                }
                assert.deepEqual(directory, opened);
                assert.equal(raw.release(root, id), head);
                assert.equal(raw.finish(root), 0);
            }
            run.give(out);
            run.give(head * 4);
            run.give(root * 4);
            run.close();
        });

    test(`${width} invalid placements and capacities cannot initialise a context`, async()=>{
        const run = await createMemory({ memory: { hot: 32 << 20, reserve } });
        const raw = /** @type {import('./context.js').Kernel} */ (/** @type {unknown} */ (
            rustModule(run.memory, GL_CONTEXT_32, GL_CONTEXT_64)));
        const length = raw.directoryBytes();
        const bytes = raw.contextBytes();
        const root = run.place(length) / 4;
        const head = run.place(bytes) / 4;
        const region = new Uint8Array(run.memory.buffer, head * 4, bytes).fill(0xa5);
        const before = region.slice();
        for (const size of [0, -1, length - 1, length + 1])
        {
            assert.equal(raw.start(root, size), -1);
        }
        assert.equal(raw.start(root, length), 0);
        const directory = new Uint8Array(run.memory.buffer, root * 4, length);
        const empty = directory.slice();
        for (const [at, size] of [[0, bytes], [-1, bytes], [root, bytes], [head + 1, bytes],
            [head, 0], [head, -1], [head, bytes - 1], [head, bytes + 1],
            [run.memory.buffer.byteLength / 4, bytes], [head + HIGH / 4, bytes]])
        {
            assert.equal(raw.init(root, at, size, 4, 6, 2, 0, 0, 0), -1);
            assert.deepEqual(region, before);
            assert.deepEqual(directory, empty);
        }
        assert.equal(raw.init(root, head, bytes, 4, 6, 2, 0, 0, 1), -1);
        assert.deepEqual(region, before);
        assert.deepEqual(directory, empty);
        const live = raw.init(root, head, bytes, 4, 6, 2, 0, 0, 0);
        assert.ok(live > 0);
        const placed = directory.slice();
        for (const [at, room] of [[root * 4, 4], [root * 4 - 3, 4], [head * 4, -1]])
        {
            assert.equal(raw.glGetIntegerv(root, live, GL.MAX_TEXTURE_SIZE, at, 0, room), -2);
            assert.deepEqual(directory, placed);
        }
        assert.equal(raw.release(root, live) >>> 0, head);
        assert.equal(raw.finish(root), 0);
        run.give(head * 4);
        run.give(root * 4);
        run.close();
    });

    test(`${width} retiring contexts in different orders preserves the other live numbers`,
        async()=>{
            const run = await createMemory({ memory: { hot: 80 << 20, reserve } });
            const owner = openGlContexts(run);
            const { kernel } = owner;
            const out = run.place(4);
            const ids = Array.from({ length: 193 }, ()=>owner.create(4, 6, 2, 0, 0, 0));
            const value = new Int32Array(run.memory.buffer, out, 1);
            for (const id of ids)
            {
                assert.equal(kernel.glClearStencil(id, id), 0);
            }
            for (let k = 0; k < ids.length; k++)
            {
                const id = ids[k * 71 % ids.length];
                assert.equal(kernel.glGetIntegerv(id, GL.STENCIL_CLEAR_VALUE, out, 0, 4), 1);
                assert.equal(value[0], id);
                owner.give(id);
                assert.equal(kernel.glGetError(id), -1);
            }
            owner.close();
            run.give(out);
            run.close();
        });

    test(`${width} a released number cannot reach a reused place through a retained call`,
        async()=>{
            const run = await createMemory({ memory: { hot: 32 << 20, reserve } });
            const owner = openGlContexts(run);
            const { kernel, bytes } = owner;
            const enable = kernel.glEnable;
            const get = kernel.glGetIntegerv;
            const output = run.place(8);
            const answer = new Uint8Array(run.memory.buffer, output, 8).fill(0xa5);
            const untouched = answer.slice();
            for (const bad of [0, -1, 5, HIGH + 4, 1.5, NaN])
            {
                assert.throws(()=>owner.create(bad, 0, 0, 0, 0, 0), /invalid context/);
            }
            const first = owner.create(4, 6, 2, 0, 0, 0);
            const place = owner.word(first);
            assert.ok(place > 0);
            assert.equal(enable(first, GL.BLEND), 0);
            assert.throws(()=>owner.close(), /invalid context/);
            owner.give(first);
            owner.give(first);
            assert.equal(enable(first, GL.DITHER), -1);
            assert.equal(owner.word(first), 0);
            const second = owner.create(4, 6, 2, 0, 0, 0);
            assert.notEqual(first, second);
            assert.equal(owner.word(second), place, 'the same physical placement was reused');
            assert.equal(kernel.glIsEnabled(second, GL.BLEND), 0);
            const state = new Uint8Array(run.memory.buffer, place * 4, bytes);
            const before = state.slice();
            for (const id of [first, 0, -1, -HIGH + second, HIGH + second, second + 0.5,
                NaN, Infinity, second + 1])
            {
                assert.equal(enable(id, GL.BLEND), -1);
                assert.equal(kernel.attach(id, 4, 4, 1, 24), -1);
                assert.equal(kernel.glGetError(id), -1);
                assert.equal(get(id, GL.MAX_TEXTURE_SIZE, output, 0, 4), -1);
                owner.give(id);
                assert.deepEqual(state, before);
                assert.deepEqual(answer, untouched);
            }
            const other = owner.create(4, 6, 2, 0, 0, 0);
            // The mapping owner grants zero bytes at another context's address.
            assert.equal(get(other, GL.MAX_TEXTURE_SIZE, place * 4, 0, 0), -2);
            assert.equal(get(other, GL.MAX_TEXTURE_SIZE, output, 0, 4), 1);
            assert.deepEqual(state, before);
            assert.equal(kernel.glGetError(second), 0);
            owner.give(second);
            owner.give(other);
            owner.close();
            owner.close();
            const next = openGlContexts(run);
            const live = next.create(4, 6, 2, 0, 0, 0);
            assert.equal(enable(live, GL.BLEND), -1);
            assert.equal(get(live, GL.MAX_TEXTURE_SIZE, output, 0, 4), -1);
            owner.give(live);
            assert.throws(()=>owner.create(4, 6, 2, 0, 0, 0), /invalid context/);
            assert.equal(next.kernel.glIsEnabled(live, GL.BLEND), 0);
            next.give(live);
            next.close();
            run.give(output);
            run.close();
        });
}
