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
import { HANDED } from '../internal/handed.js';
import { createHere } from './live/twin.fixture.mjs';

const POSITION_COLOUR = 0x42;
const BUFFER = 7;
const INDICES = 8;
const MANAGED = 1;
const INDEX16 = 101;
const TRIANGLES = 4;
const TEXTURE = 9;
/** The buffer `reading` is about. */
const WRITTEN = 77;
const A8R8G8B8 = 21;
const record = (/** @type {string} */ name, /** @type {number[]} */ ...args)=>
    [commandSlot(name), 8 + args.length * 4, ...args];

test('runs with writes between them to what they read are one submit, after its uploads', ()=>{
    const gpu = createFakeDevice();
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        { recordedPackets: true });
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
        { recordedPackets: true, readTexture: ()=>({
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
        { recordedPackets: true });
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
            { recordedPackets: true });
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
            { recordedPackets: true });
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
        { recordedPackets: true });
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
        { recordedPackets: true });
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
        { recordedPackets: true });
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
        { recordedPackets: true });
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
            { recordedPackets: true });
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

/** A device whose every draw says the bytes it reads of the buffer bound, once it is `sent`: the
 * copies ahead of the draws have run then. Of its vertices, or `indexed` of its indices.
 *
 * @param {boolean} indexed @param {number} length  the buffer's
 */
const reading = (indexed, length)=>{
    const gpu = createFakeDevice();
    const unit = indexed ? 2 : 16;
    /** @type {string[]} */
    const read = [];
    const { push } = gpu.calls;
    /** @type {(() => void)[]} */
    const drawn = [];
    /** @type {any} */
    let bound;
    gpu.calls.push = (/** @type {any} */ call)=>{
        bound = call.op === (indexed ? 'setIndexBuffer' : 'setVertexBuffer') ? call : bound;
        if (call.op === (indexed ? 'drawIndexed' : 'draw'))
        {
            const buffer = bound.buffer ?? bound.args[0];
            const at = call.args[2] * unit;
            drawn.push(()=>read.push(`${buffer.bytes.slice(at, at + call.args[0] * unit)}`));
        }
        return push.call(gpu.calls, call);
    };
    const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
        // With a reader, as a played device has: a batch then uploads what its draws read.
        { recordedPackets: true, readBuffer: ()=>null });
    // Every index of a byte up to 15 twice names a vertex of it.
    probe.createVertexBuffer(BUFFER, 1 << 16, 0, POSITION_COLOUR, MANAGED);
    probe.lock(BUFFER, 0, 1 << 16, 0).fill(1);
    probe.unlock(BUFFER);
    const play = (/** @type {number[]} */ objects, /** @type {number[][]} */ ...calls)=>{
        const words = Uint32Array.from(calls.flat());
        probe.input.set(new Uint8Array(words.buffer));
        assert.equal(probe.replay(words.byteLength, objects), calls.length);
    };
    const made = (/** @type {number} */ id, /** @type {number} */ bytes)=>(indexed
        ? probe.createIndexBuffer(id, bytes, 0x200, INDEX16, 0)
        : probe.createVertexBuffer(id, bytes, 0x200, POSITION_COLOUR, 0));
    made(WRITTEN, length);
    play(indexed ? [BUFFER, WRITTEN] : [WRITTEN], record('SetFVF', POSITION_COLOUR),
        record('SetStreamSource', 0, 0, 0, 16), ...indexed ? [record('SetIndices', 1)] : []);
    /** A triangle from the vertex or the index given. @param {number} first */
    const draw = first=>play([], indexed
        ? record('DrawIndexedPrimitive', TRIANGLES, 0, 0, 1, first, 1)
        : record('DrawPrimitive', TRIANGLES, first, 1));
    const sent = ()=>{
        probe.flush();
        drawn.splice(0).forEach(look=>look());
    };
    return { gpu, probe, draw, read, sent, unit };
};

for (const indexed of [false, true])
{
    const what = indexed ? 'indices' : 'vertices';
    test(`${what} written whole for each draw that reads a part of them are copied from nowhere`,
        ()=>{
            const LENGTH = 1600, DRAWS = 15;
            const { gpu, probe, draw, read, sent, unit } = reading(indexed, LENGTH);
            for (let k = 0; k < DRAWS; k++)
            {
                probe.lock(WRITTEN, 0, LENGTH, 0x2000).fill(k + 1);
                probe.unlock(WRITTEN);
                draw(30);
            }
            // The last one's other bytes, which waited for a draw that reads them.
            draw(90);
            draw(0);
            sent();
            assert.deepEqual(read, [...Array.from({ length: DRAWS }, (_, k)=>k + 1), DRAWS, DRAWS]
                .map(value=>`${new Uint8Array(3 * unit).fill(value)}`));
            const copied = gpu.calls.filter((/** @type {any} */ one)=>
                one.op === 'copyBufferToBuffer').reduce((/** @type {number} */ sum,
                /** @type {any} */ one)=>sum + one.size, 0);
            assert.ok(copied <= LENGTH, `${copied} bytes`);
            assert.deepEqual(gpu.errors, []);
        });

    test(`each draw reads the ${what} written by then, whatever parts the program wrote`, ()=>{
        for (let seed = 1; seed <= 60; seed++)
        {
            let state = seed * 7919;
            const next = (/** @type {number} */ below)=>{
                state = Math.imul(state, 1103515245) + 12345 >>> 0;
                return (state >>> 8) % below;
            };
            const COUNT = indexed ? 240 : 60;
            const LENGTH = COUNT * (indexed ? 2 : 16);
            const { gpu, probe, draw, read, sent, unit } = reading(indexed, LENGTH);
            const mirror = new Uint8Array(LENGTH);
            /** @type {string[]} */
            const expected = [];
            for (let step = 0; step < 150; step++)
            {
                const roll = next(20);
                if (roll < 9)
                {
                    const whole = roll < 3;
                    const from = whole ? 0 : 4 * next(LENGTH / 4);
                    const bytes = whole ? LENGTH : 4 * (1 + next((LENGTH - from) / 4));
                    const value = 1 + next(15);
                    mirror.fill(value, from, from + bytes);
                    probe.lock(WRITTEN, from, bytes, whole ? 0x2000 : 0).fill(value);
                    probe.unlock(WRITTEN);
                }
                else if (roll < 19)
                {
                    const first = next(COUNT - 2);
                    expected.push(`${mirror.slice(first * unit, (first + 3) * unit)}`);
                    draw(first);
                }
                else
                {
                    sent();
                }
            }
            sent();
            assert.equal(read.length, expected.length);
            const wrong = read.findIndex((one, k)=>one !== expected[k]);
            assert.equal(wrong, -1, `seed ${seed}, draw ${wrong}`);
            assert.deepEqual(gpu.errors, []);
            probe.destroy();
        }
    });
}

test('of a texture just the texels handed over go to the GPU, in as few writes as their rows allow',
    ()=>{
        const EDGE = 16, BASE = 0x1000;
        for (let seed = 1; seed <= 80; seed++)
        {
            let state = seed * 7919;
            const next = (/** @type {number} */ below)=>{
                state = Math.imul(state, 1103515245) + 12345 >>> 0;
                return (state >>> 8) % below;
            };
            const given = new Uint8Array(EDGE * EDGE);
            for (let k = 0; k < 1 + next(3); k++)
            {
                const [x, y, w, h] = [next(EDGE), next(EDGE), 1 + next(8), 1 + next(8)];
                for (let row = y; row < Math.min(EDGE, y + h); row++)
                {
                    given.fill(1, row * EDGE + x, row * EDGE + Math.min(EDGE, x + w));
                }
            }
            const bytes = Uint8Array.from({ length: EDGE * EDGE * 4 }, (_, k)=>1 + (k >> 2) % 255);
            /** @param {number} at @param {number} length @param {Uint8Array} into
             * @param {number} from */
            const snapshot = (at, length, into, from)=>{
                for (let k = at - BASE; k < at - BASE + length; k++)
                {
                    assert.ok(given[k >> 2], 'nothing else is read');
                }
                into.set(bytes.subarray(at - BASE, at - BASE + length), from);
            };
            const guest = { snapshot, view: (/** @type {number} */ at, /** @type {number} */ length)=>
                bytes.subarray(at - BASE, at - BASE + length) };
            const handed = (/** @type {number} */ at, /** @type {number} */ length)=>{
                const part = given.subarray((at - BASE) / 4, (at - BASE + length) / 4);
                return part.every(one=>one) ? HANDED.ALL : part.some(one=>one) ? HANDED.PART
                    : HANDED.NONE;
            };
            const gpu = createFakeDevice();
            const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
                { recordedPackets: true, readTexture: ()=>({ base: BASE,
                    pitch: EDGE * 4, slicePitch: EDGE * EDGE * 4, loans: { handed, guest },
                    reuse: (/** @type {number} */ length)=>new Uint8Array(length) }) });
            probe.createVertexBuffer(BUFFER, 96, 0, POSITION_COLOUR, MANAGED);
            probe.lock(BUFFER, 0, 96, 0).fill(1);
            probe.unlock(BUFFER);
            probe.createTexture(TEXTURE, EDGE, EDGE, 1, 0, A8R8G8B8, MANAGED);
            const words = Uint32Array.from([record('SetFVF', POSITION_COLOUR),
                record('SetStreamSource', 0, 0, 0, 16), record('SetTexture', 0, 1),
                record('DrawPrimitive', TRIANGLES, 0, 1)].flat());
            probe.input.set(new Uint8Array(words.buffer));
            assert.equal(probe.replay(words.byteLength, [BUFFER, TEXTURE]), 4);
            probe.flush();
            const { texture } = gpu.calls.find((/** @type {any} */ one)=>
                one.op === 'createTexture' && one.texture.width === EDGE);
            assert.deepEqual([...texture.bytes], [...bytes].map((byte, k)=>
                (given[k >> 2] ? byte : 0)), `seed ${seed}`);
            /** Rows whose stretches are not the ones of the row above begin a write each. */
            let least = 0;
            const stretches = (/** @type {number} */ y)=>(y < 0 ? [] : [...given.subarray(y * EDGE,
                (y + 1) * EDGE).join('').matchAll(/1+/g)].map(one=>`${one.index}+${one[0].length}`));
            for (let y = 0; y < EDGE; y++)
            {
                const above = stretches(y - 1);
                least += stretches(y).filter(one=>!above.includes(one)).length;
            }
            assert.ok(gpu.calls.filter((/** @type {any} */ one)=>one.op === 'writeTexture').length
                <= least, `seed ${seed}: ${least} writes`);
            assert.deepEqual(gpu.errors, []);
            probe.destroy();
        }
    });

/** vs_2_0: a0.x = v0.x; oPos = c[a0.x]. */
const INDEXING = Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
    0x0200002e, 0xb0010000, 0x90000000, 0x03000001, 0x800f0000, 0xa0e42000, 0xb0000000,
    0x02000001, 0xc00f0000, 0x80e40000, 0xffff);

for (const [kind, flags] of /** @type {[string, number][]} */ ([['hardware', 0x40],
    ['software', 0x20], ['mixed', 0x80]]))
{
    test(`an indexed constant is what the program wrote, whichever it is, on a ${kind} device, and`
        + ' no more of them go up than it can read', ()=>{
        const LIMIT = flags === 0x40 ? 256 : 2048, SHADER = 31;
        for (let seed = 1; seed <= 12; seed++)
        {
            let state = seed * 7919;
            const next = (/** @type {number} */ below)=>{
                state = Math.imul(state, 1103515245) + 12345 >>> 0;
                return (state >>> 8) % below;
            };
            const gpu = createFakeDevice();
            const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
                { recordedPackets: true, vertexProcessing: flags });
            const play = (/** @type {number[]} */ objects, /** @type {number[][]} */ ...calls)=>{
                const words = Uint32Array.from(calls.flat());
                probe.input.set(new Uint8Array(words.buffer));
                assert.equal(probe.replay(words.byteLength, objects), calls.length);
            };
            probe.createVertexBuffer(BUFFER, 96, 0, POSITION_COLOUR, MANAGED);
            probe.lock(BUFFER, 0, 96, 0).fill(0);
            probe.unlock(BUFFER);
            probe.createVertexShader(SHADER, INDEXING);
            play([BUFFER, SHADER], record('SetFVF', POSITION_COLOUR),
                record('SetStreamSource', 0, 0, 0, 16), record('SetVertexShader', 1));
            const written = new Float32Array(LIMIT * 4);
            let software = flags === 0x20, most = 0, last = 0, drewHigh = false;
            for (let step = 0; step < 60; step++)
            {
                const roll = next(8);
                if (roll < 5)
                {
                    const reach = [LIMIT, 300, 256, 40][next(4)];
                    const first = next(Math.min(reach, LIMIT));
                    const count = Math.min(1 + next(roll < 2 ? 80 : 4), LIMIT - first);
                    const values = Float32Array.from({ length: count * 4 }, ()=>++last);
                    written.set(values, first * 4);
                    most = Math.max(most, first + count);
                    play([], record('SetVertexShaderConstantF', first, 1, count,
                        ...new Uint32Array(values.buffer)));
                }
                else if (roll === 5 && flags === 0x80)
                {
                    software = !software;
                    play([], record('SetSoftwareVertexProcessing', Number(software)));
                }
                else
                {
                    const from = gpu.calls.length;
                    play([], record('DrawPrimitive', TRIANGLES, 0, 1));
                    drewHigh ||= software && most > 256;
                    probe.flush();
                    const calls = gpu.calls.slice(from);
                    const { group, offsets } = calls.filter((/** @type {any} */ one)=>
                        one.op === 'setBindGroup' && one.index === 0).at(-1);
                    const { entries } = group.descriptor;
                    const [bank, high] = [0, LIMIT === 256 ? 0 : 1].map(k=>new Float32Array(
                        entries[k].resource.buffer.bytes.slice(offsets[k],
                            offsets[k] + entries[k].resource.size).buffer));
                    // As `loadC` and `highC` read them, up to the bound told past the 256.
                    const bound = LIMIT === 256 ? 0 : bank[257 * 4 + 3];
                    for (let k = 0; k < 2048; k++)
                    {
                        const read = k < 256 ? bank[k * 4] : k < bound ? high[(k - 256) * 4] : 0;
                        const want = k < (software ? LIMIT : 256) ? written[k * 4] : 0;
                        assert.equal(read, want, `seed ${seed}, step ${step}, c${k}`);
                    }
                    assert.ok(entries[0].resource.size < 5000, 'a draw\'s own block is small');
                    const sent = calls.filter((/** @type {any} */ one)=>one.op === 'writeBuffer')
                        .reduce((/** @type {number} */ sum, /** @type {any} */ one)=>
                            sum + one.bytes.length, 0);
                    assert.ok(sent <= 1280 + 16 * (258 + (software ? Math.max(0, most - 256) : 0)),
                        `${sent} bytes`);
                }
            }
            const said = /vertex shaders: (\d+) draws, (\d+) in software, (\d+) B of constants each and (\d+) past c255, written up to c(\d+)/
                .exec(spentLine())?.slice(1).map(Number) ?? [];
            assert.ok(said[0] > 0 && said[1] <= said[0] && said[2] < 5000, `${said}`);
            assert.deepEqual([said[4], said[3] > 0], [Math.max(255, most - 1),
                most > 256 && drewHigh], `${said}`);
            assert.deepEqual(gpu.errors, []);
            probe.destroy();
        }
    });
}

test('a write over c255 and c256 is seen by the next draw of the run in either mode', ()=>{
    for (const software of [0, 1])
    {
        const gpu = createFakeDevice();
        const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
            { recordedPackets: true, vertexProcessing: 0x80 });
        probe.createVertexBuffer(BUFFER, 96, 0, POSITION_COLOUR, MANAGED);
        probe.lock(BUFFER, 0, 96, 0).fill(0);
        probe.unlock(BUFFER);
        probe.createVertexShader(31, INDEXING);
        const write = (/** @type {number} */ value)=>record('SetVertexShaderConstantF', 255, 1, 2,
            ...new Uint32Array(new Float32Array(8).fill(value).buffer));
        const draw = record('DrawPrimitive', TRIANGLES, 0, 1);
        const words = Uint32Array.from([record('SetFVF', POSITION_COLOUR),
            record('SetStreamSource', 0, 0, 0, 16), record('SetVertexShader', 1),
            record('SetSoftwareVertexProcessing', software), write(1), draw, write(2), draw]
            .flat());
        probe.input.set(new Uint8Array(words.buffer));
        assert.equal(probe.replay(words.byteLength, [BUFFER, 31]), 8);
        probe.flush();
        /** @type {number[][]} */
        const seen = [];
        /** @type {any} */
        let bound;
        for (const call of gpu.calls)
        {
            bound = call.op === 'setBindGroup' && call.index === 0 ? call : bound;
            if (call.op === 'draw')
            {
                const word = (/** @type {number} */ k, /** @type {number} */ at)=>new DataView(
                    bound.group.descriptor.entries[k].resource.buffer.bytes.buffer)
                    .getFloat32(bound.offsets[k] + 4 * at, true);
                seen.push([word(0, 255 * 4), word(0, 257 * 4 + 3) > 256 ? word(1, 0) : 0]);
            }
        }
        assert.deepEqual(seen, [[1, software], [2, 2 * software]]);
        probe.destroy();
    }
});

/** ps_2_0: oC0 = c0. */
const PLAIN_PIXEL = Uint32Array.of(0xffff0200, 0x02000001, 0x800f0800, 0xa0e40000, 0xffff);

test('a draw has a shader that discards only while the alpha test is on and can fail', ()=>{
    const [ENABLE, FUNC, REFERENCE] = [15, 25, 24];
    const [ALWAYS, GREATER] = [8, 5];
    for (const shaded of [false, true])
    {
        const gpu = createFakeDevice();
        const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
            { recordedPackets: true });
        probe.createVertexBuffer(BUFFER, 96, 0, POSITION_COLOUR, MANAGED);
        probe.lock(BUFFER, 0, 96, 0).fill(0);
        probe.unlock(BUFFER);
        probe.createPixelShader(32, PLAIN_PIXEL);
        const state = (/** @type {number} */ which, /** @type {number} */ value)=>
            record('SetRenderState', which, value);
        const draw = record('DrawPrimitive', TRIANGLES, 0, 1);
        const calls = [record('SetFVF', POSITION_COLOUR), record('SetStreamSource', 0, 0, 0, 16),
            ...shaded ? [record('SetPixelShader', 1)] : [], draw,
            state(FUNC, GREATER), state(REFERENCE, 8), draw, state(ENABLE, 1), draw,
            state(FUNC, ALWAYS), draw, state(FUNC, GREATER), draw, state(ENABLE, 0), draw];
        const words = Uint32Array.from(calls.flat());
        probe.input.set(new Uint8Array(words.buffer));
        assert.equal(probe.replay(words.byteLength, shaded ? [BUFFER, 32] : [BUFFER]),
            calls.length);
        probe.flush();
        /** What of the text is not a comment: the lines left out are in one. @param {any} module */
        const discards = module=>/\bdiscard\b/.test(
            module.descriptor.code.replaceAll(/\/\*.*?\*\//gs, ''));
        /** @type {boolean[]} */
        const seen = [];
        let bound = false;
        for (const call of gpu.calls)
        {
            bound = call.op === 'setPipeline' ? discards((call.pipeline ?? call.args[0])
                .descriptor.fragment.module) : bound;
            call.op === 'draw' && seen.push(bound);
        }
        assert.deepEqual(seen, [false, false, true, false, true, false]);
        const stage = shaded ? 'ps_main' : 'shade';
        assert.ok(spentLine().includes(`{"${stage}":[4],"${stage} discard":[2]}`),
            spentLine());
        assert.deepEqual(gpu.errors, []);
        probe.destroy();
    }
});

test('a depth bias is the pipeline\'s, a step at least, and no shader writes depth for it', ()=>{
    const [ZENABLE, SLOPE, BIAS] = [7, 175, 195];
    const bits = (/** @type {number} */ value)=>new Uint32Array(Float32Array.of(value).buffer)[0];
    /** The constant part, its slope, the steps of each format. @type {number[][]} */
    const cases = [[0, 0, 0, 0], [-0.001, 0, -16777, -66], [-0.001, -1.5, -16777, -66],
        [0.000005, 2, 84, 1], [0, 1, 0, 0]];
    for (const [format, column] of [[75, 2], [80, 3]])
    {
        for (const shaded of [false, true])
        {
            const gpu = createFakeDevice();
            const probe = createHere(Object.assign(gpu.device, { queue: gpu.queue }), 64, 64,
                { recordedPackets: true });
            probe.createVertexBuffer(BUFFER, 96, 0, POSITION_COLOUR, MANAGED);
            probe.lock(BUFFER, 0, 96, 0).fill(0);
            probe.unlock(BUFFER);
            probe.createPixelShader(32, PLAIN_PIXEL);
            probe.createDepthStencilSurface(33, 64, 64, format);
            const calls = [record('SetDepthStencilSurface', 2), record('SetFVF', POSITION_COLOUR),
                record('SetStreamSource', 0, 0, 0, 16), record('SetRenderState', ZENABLE, 1),
                ...shaded ? [record('SetPixelShader', 1)] : [],
                ...cases.flatMap(([bias, slope])=>[record('SetRenderState', BIAS, bits(bias)),
                    record('SetRenderState', SLOPE, bits(slope)),
                    record('DrawPrimitive', TRIANGLES, 0, 1)])];
            const words = Uint32Array.from(calls.flat());
            probe.input.set(new Uint8Array(words.buffer));
            assert.equal(probe.replay(words.byteLength, [33, BUFFER, ...shaded ? [32] : []]),
                calls.length);
            probe.flush();
            const made = gpu.calls.filter(one=>one.op === 'setPipeline')
                .map(one=>(one.pipeline ?? one.args[0]).descriptor)
                // Not those that ask whether the device clamps a bias.
                .filter(one=>one.fragment.entryPoint !== 'pixel');
            assert.deepEqual(made.map(one=>[one.depthStencil.depthBias,
                one.depthStencil.depthBiasSlopeScale]), cases.map(one=>[one[column], one[1]]));
            assert.ok(made.every(one=>!one.fragment.module.descriptor.code.includes('frag_depth')));
            assert.ok(spentLine().includes(`pixel stages: {"${
                shaded ? 'ps_main' : 'shade'}":[${cases.length}]}`), spentLine());
            assert.deepEqual(gpu.errors, []);
            probe.destroy();
        }
    }
});
