/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { commandSlot } from '../d3d9/commands.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { createBackend } from '../webgpu/backend.js';
import { testScratch } from '../../cache/testing.fixture.js';
import { spentLine } from './adapter.mjs';
import { createHere } from './live/twin.fixture.mjs';

const POSITION_COLOUR = 0x42;
const BUFFER = 7;
const INDICES = 8;
const MANAGED = 1;
const INDEX16 = 101;
const TRIANGLES = 4;
const TEXTURE = 9;
const A8R8G8B8 = 21;
const record = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
    [commandSlot(name), 8 + args.length * 4, ...args];

test('runs with writes between them to what they read are one submit, after its uploads', ()=>{
    const gpu = createFakeDevice();
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true, batchSubmits: true });
    /** @param {number[]} objects @param {number[][]} calls */
    const play = (objects, ...calls)=>{
        const words = Uint32Array.from(calls.flat());
        probe.input.set(new Uint8Array(words.buffer));
        assert.equal(probe.replay(words.byteLength, objects), calls.length);
    };
    /** @param {number} id @param {number} at @param {number} bytes */
    const write = (id, at, bytes)=>{
        probe.lock(id, at, bytes, 0).fill(1);
        probe.unlock(id);
    };
    probe.createVertexBuffer(BUFFER, 960, 0, POSITION_COLOUR, MANAGED);
    probe.createIndexBuffer(INDICES, 96, 0, INDEX16, MANAGED);
    write(BUFFER, 0, 960);
    write(INDICES, 0, 96);
    play([BUFFER, INDICES], record('SetFVF', POSITION_COLOUR),
        record('SetStreamSource', 0, 0, 0, 16), record('SetIndices', 1));
    probe.flush();
    const from = gpu.calls.length;
    for (let run = 0; run < 12; run++)
    {
        play([], record('DrawIndexedPrimitive', TRIANGLES, 0, 0, 3, 0, 1),
            record('DrawPrimitive', TRIANGLES, 0, 1));
        // Two in a row: the second falls where the first had the rest copied.
        write(INDICES, 0, 4);
        write(INDICES, 8, 4);
        write(BUFFER, 16, 16);
        write(BUFFER, 64, 16);
    }
    probe.flush();
    const ops = gpu.calls.slice(from).map((/** @type {any} */ call)=>call.op);
    /** @param {string} op */
    const count = op=>ops.filter((/** @type {string} */ one)=>one === op).length;
    assert.equal(count('submit'), 1);
    assert.equal(count('beginRenderPass'), 1, 'no write cuts the pass');
    assert.ok(count('writeBuffer') > 0);
    assert.ok(ops.lastIndexOf('writeBuffer') < ops.indexOf('beginRenderPass'));
    assert.ok(ops.lastIndexOf('copyBufferToBuffer') < ops.indexOf('beginRenderPass'));
    assert.deepEqual(gpu.errors, []);
});

test('texels a kept draw\'s texture is written with follow it, past the arena\'s room too', ()=>{
    const gpu = createFakeDevice();
    const EDGE = 1024;
    let filled = 0;
    /** What each copy has to give as it is encoded. @type {number[]} */
    const copied = [];
    const make = gpu.device.createCommandEncoder;
    gpu.device.createCommandEncoder = (/** @type {any} */ given)=>{
        const encoder = make(given);
        const copy = encoder.copyBufferToTexture;
        encoder.copyBufferToTexture = (/** @type {any} */ from, /** @type {any[]} */ ...rest)=>{
            copied.push(from.buffer.bytes[from.offset], from.buffer.bytes.at(-1));
            copy(from, ...rest);
        };
        return encoder;
    };
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true, batchSubmits: true, readTexture: ()=>({
            bytes: new Uint8Array(EDGE * EDGE * 4).fill(++filled), pitch: EDGE * 4 }) });
    const play = (/** @type {number[]} */ objects, /** @type {number[][]} */ ...calls)=>{
        const words = Uint32Array.from(calls.flat());
        probe.input.set(new Uint8Array(words.buffer));
        assert.equal(probe.replay(words.byteLength, objects), calls.length);
    };
    probe.createVertexBuffer(BUFFER, 96, 0, POSITION_COLOUR, MANAGED);
    probe.lock(BUFFER, 0, 96, 0).fill(1);
    probe.unlock(BUFFER);
    probe.createTexture(TEXTURE, EDGE, EDGE, 1, 0, A8R8G8B8, MANAGED);
    play([BUFFER, TEXTURE], record('SetFVF', POSITION_COLOUR),
        record('SetStreamSource', 0, 0, 0, 16), record('SetTexture', 0, 1));
    for (let k = 0; k < 3; k++)
    {
        play([], record('DrawPrimitive', TRIANGLES, 0, 1));
        probe.invalidateTexture(TEXTURE, 0);
    }
    probe.flush();
    const of = (/** @type {string} */ op)=>gpu.calls.filter((/** @type {any} */ one)=>one.op === op);
    assert.equal(of('writeTexture').length, 1, 'the first, which no draw had read');
    assert.deepEqual(copied, [2, 2, 3, 3], 'each in a buffer of its own, filled to its end');
    assert.equal(of('submit').length, 1);
    assert.deepEqual(gpu.errors, []);
});

test('a buffer with storages to spare has the GPU\'s memory for those in use, and each draw reads'
    + ' its own', ()=>{
    const gpu = createFakeDevice();
    const LENGTH = 960, STORAGES = [0x1000, 0x2000, 0x3000];
    let live = 0;
    const make = gpu.device.createBuffer;
    gpu.device.createBuffer = (/** @type {any} */ descriptor)=>{
        const made = make(descriptor);
        const { destroy } = made;
        live += descriptor.size === LENGTH ? 1 : 0;
        made.destroy = ()=>{
            live -= descriptor.size === LENGTH ? 1 : 0;
            destroy.call(made);
        };
        return made;
    };
    /** The first byte each draw's buffer has as its submit goes. @type {number[]} */
    const read = [];
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true, batchSubmits: true });
    const play = (/** @type {number[]} */ objects, /** @type {number[][]} */ ...calls)=>{
        const words = Uint32Array.from(calls.flat());
        probe.input.set(new Uint8Array(words.buffer));
        assert.equal(probe.replay(words.byteLength, objects), calls.length);
    };
    probe.createVertexBuffer(BUFFER, LENGTH, 0x200, POSITION_COLOUR, 0);
    probe.addStorage(BUFFER, STORAGES[0], true);
    probe.addStorage(BUFFER, STORAGES[1]);
    probe.addStorage(BUFFER, STORAGES[2]);
    play([BUFFER], record('SetFVF', POSITION_COLOUR), record('SetStreamSource', 0, 0, 0, 16));
    // Past the frames one nobody asks for is kept.
    for (let frame = 0; frame < 70; frame++)
    {
        const from = gpu.calls.length;
        for (let k = 0; k < 2; k++)
        {
            const storage = STORAGES[(frame * 2 + k + 1) % 3];
            probe.lock(BUFFER, 0, LENGTH, 0x2000, storage).fill(frame * 2 + k + 1);
            probe.unlock(BUFFER, storage);
            play([BUFFER], record('Buffer.Rename', 0, storage),
                record('DrawPrimitive', TRIANGLES, 0, 1));
        }
        probe.flush();
        assert.ok(live <= 3);
        const bound = gpu.calls.slice(from)
            .filter((/** @type {any} */ call)=>call.op === 'setVertexBuffer');
        read.push(...bound.map((/** @type {any} */ call)=>(call.buffer ?? call.args[1]).bytes[0]));
    }
    assert.deepEqual(read, Array.from({ length: 140 }, (_, k)=>k + 1));
    assert.equal(live, 2, 'one a draw of the frame, for three storages');
    assert.deepEqual(gpu.errors, []);
});

for (const left of ['discarded', 'let go of'])
{
    test(`a buffer ${left} with a copy into it still to run is no other's before the submit`, ()=>{
        const gpu = createFakeDevice();
        const LENGTH = 96, STORAGES = [0x1000, 0x2000];
        const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
            { recordedPackets: true, batchSubmits: true });
        const play = (/** @type {number[]} */ objects, /** @type {number[][]} */ ...calls)=>{
            const words = Uint32Array.from(calls.flat());
            probe.input.set(new Uint8Array(words.buffer));
            assert.equal(probe.replay(words.byteLength, objects), calls.length);
        };
        /** Vertices every index names, each `from` further. @param {number} from */
        const whole = from=>Array.from({ length: LENGTH / 2 }, (_, k)=>k % 8 + from);
        /** @param {number[]} values @param {number} storage */
        const indices = (values, storage)=>{
            const bytes = probe.lock(INDICES, 0, values.length * 2, 0x1000, storage);
            new Uint16Array(bytes.buffer, bytes.byteOffset, values.length).set(values);
            probe.unlock(INDICES, storage);
        };
        probe.createVertexBuffer(BUFFER, 960, 0, POSITION_COLOUR, MANAGED);
        probe.lock(BUFFER, 0, 960, 0).fill(1);
        probe.unlock(BUFFER);
        probe.createIndexBuffer(INDICES, LENGTH, 0x200, INDEX16, 0);
        probe.addStorage(INDICES, STORAGES[0], true);
        probe.addStorage(INDICES, STORAGES[1]);
        indices(whole(0), STORAGES[0]);
        const drawn = record('DrawIndexedPrimitive', TRIANGLES, 0, 0, 3, 0, 1);
        play([BUFFER, INDICES], record('SetFVF', POSITION_COLOUR),
            record('SetStreamSource', 0, 0, 0, 16), record('SetIndices', 1), drawn);
        // Written under the draw before, for one left out: none of its vertices is there.
        indices([0xfff0, 0xfff1, 0xfff2], STORAGES[0]);
        play([], drawn, record('DrawPrimitive', TRIANGLES, 0, 1));
        if (left === 'let go of')
        {
            play([0], record('SetIndices', 0));
            probe.releaseBuffer(INDICES);
        }
        else
        {
            // The other storage, then the first again, which takes what is free.
            for (const [k, storage] of [STORAGES[1], STORAGES[0]].entries())
            {
                indices(whole(k + 1), storage);
                play([INDICES], record('Buffer.Rename', 0, storage), drawn);
            }
        }
        probe.flush();
        assert.deepEqual(gpu.errors, []);
        const bound = gpu.calls.filter((/** @type {any} */ call)=>call.op === 'setIndexBuffer')
            .map((/** @type {any} */ call)=>[...new Uint16Array(
                (call.buffer ?? call.args[0]).bytes.buffer, 0, LENGTH / 2)]);
        assert.deepEqual(bound, (left === 'discarded' ? [0, 1, 2] : [0]).map(whole));
    });
}

test('runs of calls into the same targets are one pass, whatever the targets are', ()=>{
    const SIZE = 64, COLOUR = 21, COLOUR_B = 22, DEPTH = 23, PICTURE = 24, LEVEL = 25;
    const D24S8 = 75, AS_TARGET = 1;
    for (const [what, colours, depth] of /** @type {[string, number[], number | null][]} */ ([
        ['the device\'s own', [], null],
        ['a depth surface of the program\'s', [], DEPTH],
        ['a plain target', [COLOUR], null],
        ['a plain target, its own depth', [COLOUR], DEPTH],
        ['a plain target with no depth', [COLOUR], 0],
        ['a texture\'s level, its own depth', [LEVEL], DEPTH],
        ['two targets', [COLOUR, COLOUR_B], DEPTH],
    ]))
    {
        const gpu = createFakeDevice();
        const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), SIZE, SIZE,
            { recordedPackets: true, batchSubmits: true });
        const play = (/** @type {number[]} */ objects, /** @type {number[][]} */ ...calls)=>{
            const words = Uint32Array.from(calls.flat());
            probe.input.set(new Uint8Array(words.buffer));
            assert.equal(probe.replay(words.byteLength, objects), calls.length);
        };
        probe.createVertexBuffer(BUFFER, 96, 0, POSITION_COLOUR, MANAGED);
        probe.lock(BUFFER, 0, 96, 0).fill(1);
        probe.unlock(BUFFER);
        probe.createRenderTarget(COLOUR, SIZE, SIZE, A8R8G8B8);
        probe.createRenderTarget(COLOUR_B, SIZE, SIZE, A8R8G8B8);
        probe.createDepthStencilSurface(DEPTH, SIZE, SIZE, D24S8);
        probe.createTexture(PICTURE, SIZE, SIZE, 1, AS_TARGET, A8R8G8B8, 0);
        probe.getSurfaceLevel(LEVEL, PICTURE, 0);
        colours.forEach((id, slot)=>play([id], record('SetRenderTarget', slot, 0)));
        if (depth !== null)
        {
            play([depth], record('SetDepthStencilSurface', 0));
        }
        play([BUFFER], record('SetFVF', POSITION_COLOUR), record('SetStreamSource', 0, 0, 0, 16));
        for (let run = 0; run < 8; run++)
        {
            play([], record('DrawPrimitive', TRIANGLES, 0, 1));
        }
        probe.flush();
        const passes = gpu.calls.filter((/** @type {any} */ one)=>one.op === 'beginRenderPass');
        assert.equal(passes.length, 1, what);
        assert.deepEqual(gpu.errors, [], what);
    }
});

test('a report says what ended each pass, and what images a device holds and still reads', ()=>{
    const gpu = createFakeDevice();
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true, batchSubmits: true });
    const play = (/** @type {number[]} */ objects, /** @type {number[][]} */ ...calls)=>{
        const words = Uint32Array.from(calls.flat());
        probe.input.set(new Uint8Array(words.buffer));
        assert.equal(probe.replay(words.byteLength, objects), calls.length);
    };
    const cleared = ()=>Number(/ Clear (\d+)/.exec(spentLine())?.[1] ?? 0);
    const before = cleared();
    probe.createVertexBuffer(BUFFER, 96, 0, POSITION_COLOUR, MANAGED);
    probe.lock(BUFFER, 0, 96, 0).fill(1);
    probe.unlock(BUFFER);
    probe.createRenderTarget(TEXTURE, 32, 16, A8R8G8B8);
    probe.createRenderTarget(INDICES, 8, 8, A8R8G8B8);
    play([BUFFER], record('SetFVF', POSITION_COLOUR), record('SetStreamSource', 0, 0, 0, 16),
        record('DrawPrimitive', TRIANGLES, 0, 1), record('Clear', 0, 0, 1, 0, 0, 0));
    probe.flush();
    assert.equal(cleared() - before, 1);
    const kind = new RegExp('bgra8unorm 32x16m1 of D3DFORMAT 21, pool 0, usage 1: 1 0.0 MB,'
        + ' read lately (\\d), the last (\\d+) submits ago');
    play([TEXTURE, 0], record('SetRenderTarget', 0, 0), record('SetDepthStencilSurface', 0),
        record('DrawPrimitive', TRIANGLES, 0, 1));
    assert.deepEqual(kind.exec(spentLine())?.slice(1), ['1', '0']);
    play([INDICES], record('SetRenderTarget', 0, 0));
    for (let k = 0; k < 62; k++)
    {
        play([], record('Clear', 0, 0, 1, k, 0, 0));
        probe.flush();
    }
    const [, lately, idle] = kind.exec(spentLine()) ?? [];
    assert.deepEqual([lately, Number(idle) > 60], ['0', true], 'held, and read by nothing');
    // A few large ones are what is looked for: many small ones do not hide them.
    const LARGE = 100, L8 = 50;
    probe.createTexture(LARGE, 1280, 720, 1, 0, L8, 0);
    for (let k = 1; k <= 20; k++)
    {
        for (let one = 0; one < 2; one++)
        {
            probe.createTexture(LARGE + k * 2 + one, 4 * k, 4, 1, 0, A8R8G8B8, 0);
        }
    }
    assert.match(spentLine(),
        /a device holds rgba8unorm 1280x720m1 of D3DFORMAT 50, pool 0, usage 0: 1 3\.5 MB,/);
    probe.destroy();
    assert.doesNotMatch(spentLine(), kind);
});

test('bytes of a buffer let go of before anything was drawn from it go nowhere', ()=>{
    const gpu = createFakeDevice();
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true, batchSubmits: true });
    for (const [length, value] of [[960, 1], [96, 2]])
    {
        probe.createVertexBuffer(BUFFER, length, 0, POSITION_COLOUR, MANAGED);
        probe.lock(BUFFER, 0, length, 0).fill(value);
        probe.unlock(BUFFER);
        if (length === 960)
        {
            probe.releaseBuffer(BUFFER);
        }
    }
    const words = Uint32Array.from([record('SetFVF', POSITION_COLOUR),
        record('SetStreamSource', 0, 0, 0, 16), record('DrawPrimitive', TRIANGLES, 0, 1)].flat());
    probe.input.set(new Uint8Array(words.buffer));
    assert.equal(probe.replay(words.byteLength, [BUFFER]), 3);
    probe.flush();
    const [bound] = gpu.calls.filter((/** @type {any} */ call)=>call.op === 'setVertexBuffer');
    assert.deepEqual([...new Set((bound.buffer ?? bound.args[1]).bytes)], [2]);
    assert.deepEqual(gpu.errors, []);
});

test('a target read back goes in one submit with what was drawn into it', async()=>{
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true, batchSubmits: true });
    for (const colour of [0xff102030, 0xff405060])
    {
        const words = Uint32Array.from(record('Clear', 0, 0, 1, colour, 0, 0));
        probe.input.set(new Uint8Array(words.buffer));
        assert.equal(probe.replay(words.byteLength, []), 1);
        const from = gpu.calls.length;
        const { data } = await probe.readTarget(0, backend, 64, 64, null);
        assert.deepEqual([...data.subarray(0, 4)],
            [colour & 255, colour >>> 8 & 255, colour >>> 16 & 255, 255]);
        assert.equal(gpu.calls.slice(from)
            .filter((/** @type {any} */ call)=>call.op === 'submit').length, 1);
    }
    assert.deepEqual(gpu.errors, []);
});

test('draws with more vertices and constants than one arena holds are one submit and one pass, each'
    + ' reading its own', ()=>{
    const gpu = createFakeDevice();
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true, batchSubmits: true });
    const STRIDE = 16, VERTICES = 960, DRAWS = 330;
    const play = (/** @type {number[][]} */ ...calls)=>{
        const words = Uint32Array.from(calls.flat());
        probe.input.set(new Uint8Array(words.buffer));
        assert.equal(probe.replay(words.byteLength, []), calls.length);
    };
    const arenas = ()=>gpu.calls.filter((/** @type {any} */ one)=>one.op === 'createBuffer'
        && one.descriptor.label === 'uploads').length;
    const marked = (/** @type {number} */ k)=>0x5a000000 + k;
    const moved = (/** @type {number} */ k)=>new Uint32Array(Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0,
        0, 0, 1, 0, 1000 + k, 0, 0, 1).buffer);
    play(record('SetFVF', POSITION_COLOUR));
    const from = gpu.calls.length;
    for (let k = 0; k < DRAWS; k++)
    {
        // The world moved by as much as no other draw's, for its constants.
        play(record('SetTransform', 256, 1, ...moved(k)), record('DrawPrimitiveUP', TRIANGLES,
            VERTICES / 3, 1, STRIDE, ...new Array(VERTICES * STRIDE / 4).fill(marked(k))));
    }
    probe.flush();
    const calls = gpu.calls.slice(from);
    const count = (/** @type {string} */ op)=>calls.filter(
        (/** @type {any} */ one)=>one.op === op).length;
    assert.deepEqual([count('submit'), count('beginRenderPass')], [1, 1]);
    assert.equal(arenas(), Math.ceil(DRAWS * VERTICES * STRIDE / (2 << 20)));
    /** @type {any} */
    let vertices;
    /** @type {any} */
    let uniform;
    let drawn = 0;
    const word = (/** @type {any} */ buffer, /** @type {number} */ at)=>
        new DataView(buffer.bytes.buffer, buffer.bytes.byteOffset).getUint32(at, true);
    for (const call of calls)
    {
        if (call.op === 'setVertexBuffer' && call.slot === 0)
        {
            vertices = call;
        }
        else if (call.op === 'setBindGroup' && call.index === 0)
        {
            uniform = call;
        }
        else if (call.op === 'draw')
        {
            const [, , first] = call.args;
            const at = vertices.offset + first * STRIDE;
            assert.deepEqual([word(vertices.buffer, at),
                word(vertices.buffer, at + (VERTICES - 1) * STRIDE)],
            [marked(drawn), marked(drawn)], `draw ${drawn}: its vertices`);
            const { buffer, size } = uniform.group.descriptor.entries[0].resource;
            const constants = new Float32Array(buffer.bytes.slice(uniform.offsets[0],
                uniform.offsets[0] + size).buffer);
            assert.ok(constants.includes(1000 + drawn), `draw ${drawn}: its constants`);
            drawn++;
        }
    }
    assert.equal(drawn, DRAWS);
    // What a heavy frame asked for is given back once frames do without it.
    const alive = ()=>gpu.calls.filter((/** @type {any} */ one)=>one.op === 'createBuffer'
        && one.descriptor.label === 'uploads' && !one.createBuffer.destroyed).length;
    for (let k = 0; k < 400; k++)
    {
        play(record('Clear', 0, 0, 1, k, 0, 0));
        probe.flush();
    }
    assert.ok(alive() < arenas(), `${alive()} of ${arenas()}`);
    assert.deepEqual(gpu.errors, []);
    probe.destroy();
    assert.equal(alive(), 0);
});

test('an occlusion query counts the draws between its begin and its end, whatever else is open, '
    + 'cleared or sent between them', async()=>{
    for (let seed = 1; seed <= 40; seed++)
    {
        let state = seed * 7919;
        const next = (/** @type {number} */ below)=>{
            state = Math.imul(state, 1103515245) + 12345 >>> 0;
            return (state >>> 8) % below;
        };
        /** What a slot saw: the draws since the last time it was opened. @param {number} slot */
        const samples = slot=>{
            const calls = gpu.calls;
            let at = calls.length - 1;
            while (calls[at].op !== 'beginOcclusionQuery' || calls[at].index !== slot)
            {
                at--;
            }
            let draws = 0;
            while (calls[++at].op !== 'endOcclusionQuery')
            {
                draws += calls[at].op === 'draw' ? 1 : 0;
            }
            return draws;
        };
        const gpu = createFakeDevice({ occlusionSamples: samples });
        const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
            { recordedPackets: true, batchSubmits: true });
        const play = (/** @type {number[]} */ objects, /** @type {number[][]} */ ...calls)=>{
            const words = Uint32Array.from(calls.flat());
            probe.input.set(new Uint8Array(words.buffer));
            assert.equal(probe.replay(words.byteLength, objects), calls.length);
        };
        probe.createVertexBuffer(BUFFER, 96, 0, POSITION_COLOUR, MANAGED);
        probe.lock(BUFFER, 0, 96, 0).fill(1);
        probe.unlock(BUFFER);
        play([BUFFER], record('SetFVF', POSITION_COLOUR), record('SetStreamSource', 0, 0, 0, 16));
        const queries = Array.from({ length: 4 }, ()=>({ query: probe.createOcclusionQuery(),
            open: false, draws: 0 }));
        /** @type {Promise<void>[]} */
        const checked = [];
        for (let step = 0; step < 200; step++)
        {
            const one = queries[next(4)];
            const roll = next(10);
            if (roll < 4)
            {
                play([], record('DrawPrimitive', TRIANGLES, 0, 1));
                queries.forEach(each=>{ each.draws += each.open ? 1 : 0; });
            }
            else if (roll < 7)
            {
                one.open ? probe.endOcclusion(one.query) : probe.beginOcclusion(one.query);
                const { draws } = one;
                if (one.open)
                {
                    const { settled } = probe.occlusionResult(one.query, next(6) === 0);
                    checked.push(settled.then((/** @type {number} */ value)=>
                        assert.equal(value, draws, `seed ${seed}, step ${step}`)));
                }
                one.open = !one.open;
                one.draws = 0;
            }
            else if (roll < 9)
            {
                play([], record('Clear', 0, 0, 1, step, 0, 0));
            }
            else
            {
                probe.flush();
            }
        }
        probe.flush();
        await Promise.all(checked);
        assert.ok(checked.length > 10);
        assert.deepEqual(gpu.errors, []);
        probe.destroy();
    }
});
