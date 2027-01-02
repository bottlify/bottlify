/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { attributeForm, inventory } from './opengl-live-inventory.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMemory as createRun } from '@bottlify/cellar';
import { sharedGuest } from '../src/layers/graphics/remote/lending.fixture.js';
import { playedAtOnce } from '../src/layers/graphics/remote/direct3d.js';
import { playedOpengl, recordedOpengl } from '../src/layers/graphics/remote/opengl.js';
import { STATE_AT, createRustRoot, rustPlayer } from '../src/layers/graphics/opengl-core/live/bridge.mjs';
import { createMemory, ofMemory } from '../src/layers/graphics/opengl-core/live/memory.mjs';
import { createDevice } from '../src/layers/graphics/opengl-core/live/device.mjs';
import { linkStages } from '../src/layers/graphics/opengl-core/live/shaders.mjs';
import { createFakeDevice } from '../src/layers/graphics/webgpu/internal/fake-device.fixture.js';
import { KEPT_FRAMES, playedKeep } from '../src/layers/graphics/opengl/kept-ranges.js';
import { GL_COMMANDS } from '../src/layers/graphics/opengl/commands.js';
import { copiedDraws, copiedImages } from '../src/layers/graphics/opengl/copied-elements.fixture.js';
import { utf8 } from '../src/system/text.js';

import { INDEXED_BUFFER_TARGETS } from '../src/layers/graphics/opengl/context-uniform-buffers.js';
import { packImage } from '../src/layers/graphics/opengl/context-pixels.js';
import { unpackImage } from '../src/layers/graphics/opengl/texture.js';
import { TEX, SIZED_FORMATS } from '../src/layers/graphics/opengl/formats.js';
import { GL } from '../src/layers/graphics/opengl/constants.js';
import { spirvFixture } from '../src/layers/graphics/opengl/spirv-fixtures.js';
import { LEGACY, TRANSFER_STATE } from '../src/layers/graphics/opengl/legacy-state.js';
import { INTERFACE as I } from '../src/layers/graphics/opengl/context-interface.js';
import { DEBUG as D } from '../src/layers/graphics/opengl/context-debug.js';
import { expandMode, lastProvoking } from '../src/layers/graphics/opengl/gpu-layout.js';
import { QUERY as Q } from '../src/layers/graphics/opengl/context-queries.js';
import { SYNC, TIMEOUT_IGNORED } from '../src/layers/graphics/opengl/context-sync.js';
import { createGpuRenderer } from '../src/layers/graphics/opengl/gpu.js';
import { UNIFORM } from '../src/layers/graphics/opengl/wgsl.js';
import { createBackend } from '../src/layers/graphics/webgpu/backend.js';
import { createGlContext } from '../src/layers/graphics/opengl/context.js';
import { createOpengl } from '../src/layers/graphics/opengl/exports.js';
import { portOver } from '../src/layers/memory/pointers.fixture.js';
import { glRun } from '../src/layers/graphics/opengl/run.fixture.js';
import { roomy } from '../src/layers/cache/testing.fixture.js';

/** Of a pipeline's table: where its textures, and the count of its vec4s, lie (shader.rs). */
const [TEXTURES_AT, COUNT_AT, VECTORS_AT, SLOT_WORDS] = [0, 16, 37, 2597];
const url = new URL('../src/layers/graphics/opengl-core/live/renderer.wasm', import.meta.url);
const module = new WebAssembly.Module(readFileSync(url));
/** How many commands were played, negative where one of them was left out. */
const madeOf = (wasm, state, ...rest)=>{
    const calls = wasm.play(state, ...rest);
    return wasm.take_left_out(state) ? -1 : calls;
};
const record = (name, ...args)=>[typeof name === 'string' ? GL_COMMANDS.commandSlot(name) : name,
    (args.length + 2)*4, ...args];
/** Words of the state: the current colour, and where the uniforms' arena is (`renderer.rs`). */
const COLOUR = 28;
const PARAMS = 5052;
const triangle = record('glDrawElements', 4, 3, 0x1405, 0, 0, 1, 2);

/** The text `link` made, whose place is after the slots in its scratch. */
/** The text of two ARB programs' pipeline, null where one is refused; `slots` gets its layout. */
function linkArb({ state, wasm, memory }, slots, vertex, fragment){
    let at = slots + 4 * SLOT_WORDS;
    [vertex, fragment].forEach((text, stage)=>{
        const bytes = new TextEncoder().encode(text);
        new Uint8Array(memory.buffer, at, bytes.length).set(bytes);
        state.set([at, bytes.length], 5840 + 2*stage);
        at += bytes.length;
    });
    const size = wasm.link(state.byteOffset, slots);
    return size > 0 ? linkedText(memory, slots, size) : null;
}
const linkedText = (memory, slots, size)=>{
    const text = new Uint32Array(memory.buffer, slots, SLOT_WORDS)[COUNT_AT + 2];
    return utf8.decode(new Uint8Array(memory.buffer, text, size).slice());
};

/** The module alone. @param {boolean} [heap]  whether it may take memory, as a text is made in */
/** @param {boolean} [heap]  the core has memory to ask for
 * @param {boolean} [objects]  and keeps buffers and textures, as with a device */
function context(heap = false, objects = false){
    const memory = new WebAssembly.Memory({ initial: 384, maximum: 32768, shared: true });
    const base = 131072;
    const state = base + STATE_AT;
    const events = [];
    const writes = [];
    const draws = [];
    let free = 21 << 20;
    const wasm = new WebAssembly.Instance(module, { env: {
        memory, __indirect_function_table: new WebAssembly.Table(
            { initial: 128, element: 'anyfunc' }),
        __memory_base: base, __table_base: 0,
        __stack_pointer: new WebAssembly.Global({ value: 'i32', mutable: true }, state),
        emit(op, address, count, size){
            events.push(op);
            if (op === 27)
            {
                writes.push([count, size]);
            }
            if (op === 5)
            {
                for (let i = 0; i < count; i++)
                {
                    draws.push([...new Uint32Array(memory.buffer, address + i*48*4, 48)]);
                }
            }
            if (op === 38 && heap)
            {
                free += (count + 15) & ~15;
                return free - ((count + 15) & ~15);
            }
            return op === 13 ? layout : 0;
        },
    } }).exports;
    wasm.__wasm_apply_data_relocs();
    const data = state + wasm.context_words() * 4;
    const layout = data + 65536;
    const params = layout + 65536;
    const indices = params + 8388608;
    const input = new Uint32Array(memory.buffer, data, 16384);
    const vectors = new Uint32Array(memory.buffer, layout + COUNT_AT*4, 1);
    vectors[0] = 9;
    wasm.init(state, 640, 480);
    wasm.targets(state, params, indices);
    if (objects)
    {
        wasm.encoder_init(free, false);
        wasm.attach_buffers(state, free);
        free += (wasm.encoder_size() + 15) & ~15;
    }
    const play = (...commands)=>{
        const words = commands.flat();
        input.set(words);
        return madeOf(wasm, state, data, words.length, 0);
    };
    return { wasm, memory, play, events, writes, draws, layout, vectors,
        indices: new Uint32Array(memory.buffer, indices, 16),
        state: new Uint32Array(memory.buffer, state, 8192) };
}

test('two draws share one list, shader layout, bindings and equal uniforms', ()=>{
    const c = context();
    assert.equal(c.play(record('glEnable', 0xc11), record('glScissor', 3, 4, 5, 6),
        triangle, triangle, record(1005)), 5);
    assert.deepEqual(c.events, [13, 14, 5, 11]);
    assert.deepEqual(c.draws[0].slice(8, 16), [0, 0, 640, 480, 3, 470, 5, 6]);
    assert.deepEqual(c.draws[1].slice(2, 5), [0, 3, 3], 'the same uniforms are one block');
    assert.deepEqual([...c.indices.slice(0, 6)], [0, 1, 2, 0, 1, 2]);
    assert.equal(c.play(triangle), 1);
    assert.deepEqual(c.draws[2].slice(2, 5), [0, 6, 3]);
});

test('a draw\'s uniforms are written anew only where a bit of them differs', ()=>{
    const c = context();
    // The first vector is the current colour, the others constants.
    new Uint32Array(c.memory.buffer, c.layout + VECTORS_AT*4, 2).set([COLOUR, 1]);
    const params = new Uint32Array(c.memory.buffer, c.state[PARAMS], 512);
    const colour = (...rgba)=>record('glColor4f',
        ...new Uint32Array(Float32Array.from(rgba).buffer));
    assert.equal(c.play(colour(1, 0, 0, 1), triangle, triangle, colour(0, 1, 0, 1), triangle,
        colour(1, 0, 0, 1), triangle, triangle, record(1005)), 9);
    assert.deepEqual(c.draws.map(draw=>draw[2]), [0, 0, 256, 512, 512]);
    assert.deepEqual([0, 64, 128].map(at=>[...new Float32Array(params.buffer,
        params.byteOffset + at * 4, 4)]), [[1, 0, 0, 1], [0, 1, 0, 1], [1, 0, 0, 1]]);
    // A new frame's first block is compared with nothing of the last one's.
    c.play(colour(1, 0, 0, 1), triangle);
    assert.equal(c.draws[5][2], 0);
});

test('EXT back face selected before enabling two-sided stencil survives the switch', ()=>{
    const c = context();
    assert.equal(c.play(record('glActiveStencilFaceEXT', 0x405),
        record('glStencilOp', 0x1e00, 0x1e03, 0x1e00),
        record('glActiveStencilFaceEXT', 0x404), record('glEnable', 0xb90),
        record('glEnable', 0x8910), triangle), 6);
    assert.equal(c.state[5024+8+5], 0x1e00);
    assert.equal(c.state[5024+16+5], 0x1e03);
});

test('a new sampler changes a binding while the vertex layout is reused', ()=>{
    const c = context();
    new Uint32Array(c.memory.buffer, c.layout + TEXTURES_AT*4, 8)[0] = 1;
    assert.equal(c.play(record('glBindTexture', 0xde1, 13), triangle,
        record('glTexParameteri', 0xde1, 0x2802, 0x812f), triangle), 4);
    assert.equal(c.draws[0][0], c.draws[1][0]);
    assert.notEqual(c.draws[0][1], c.draws[1][1]);
    assert.deepEqual(c.events, [13, 14, 14, 5]);
});

test('unsupported operations and truncated records fail without drawing', ()=>{
    const c = context();
    assert.ok(c.play(record(2000)) < 0);
    assert.ok(c.play(record('glLoadMatrixf', 0, 1, 2)) < 0);
    assert.ok(c.play(record('glDrawElements', 4, 300, 0x1405, 0)) < 0);
    assert.ok(c.play([5, 500]) < 0);
    assert.deepEqual(c.events, []);
});

test('BGR row padding and the BC1 transparent entry are decoded in wasm', ()=>{
    const { memory, wasm } = context();
    const src = 4096;
    const dst = 8192;
    const bytes = new Uint8Array(memory.buffer, src, 8);
    const pixels = new Uint8Array(memory.buffer, dst, 8);
    bytes.set([30, 20, 10, 0, 60, 50, 40, 0]);
    wasm.unpack_colour(src, dst, 1, 2, 0x80e0, 0x8051, 0x1401, 4, false);
    assert.deepEqual([...pixels], [10, 20, 30, 255, 40, 50, 60, 255]);
    bytes.set([0, 0, 255, 255, 7, 0, 0, 0]);
    wasm.unpack(src, dst, 2, 1, 0x83f1);
    assert.deepEqual([...pixels], [0, 0, 0, 0, 255, 255, 255, 255]);
});

test('interleaved attributes share one stream and separate VBOs need a distinct layout', ()=>{
    const c = context();
    const bind = id=>record('glBindBufferARB', 0x8892, id);
    const color = record('glColorPointer', 4, 0x1401, 16, 12);
    assert.equal(c.play(bind(9), record('glVertexPointer', 3, 0x1406, 16, 0),
        record('glEnableClientState', 0x8074), record('glEnableClientState', 0x8076),
        color, triangle, bind(10), color, triangle), 9);
    assert.deepEqual(c.draws[0].slice(16, 20), [9, 0, 0, 0]);
    assert.deepEqual(c.draws[1].slice(16, 20), [9, 0, 10, 12]);
    assert.notEqual(c.draws[0][0], c.draws[1][0]);
});

test('the fixed shader packs only live fields and respects dynamic offset alignment', ()=>{
    const c = context();
    const linked = linkStages(c.state, new Map(), [{ slot: 0, size: 3 }]);
    assert.equal(linked.count, 6);
    assert.deepEqual(linked.blocks, [{ binding: 0, size: 96, offset: 0 }]);
    assert.doesNotMatch(linked.code, /uniforms\.transform/);
    c.vectors[0] = 17;
    new Uint32Array(c.memory.buffer, c.layout + VECTORS_AT*4, 2).set([COLOUR, 1]);
    assert.equal(c.play(triangle, record('glColor4f', ...floats(1, 0, 0, 1)), triangle), 3);
    assert.equal(c.draws[1][2], 512);
    c.vectors[0] = 513;
    assert.ok(c.play(triangle) < 0);
});

function recordingBackend(fake){
    const { device } = fake;
    let open;
    return {
        beginFrame(){
            const encoder = open = device.createCommandEncoder();
            // The recording fixture only knows the three-argument overload.
            const begin = encoder.beginRenderPass.bind(encoder);
            encoder.beginRenderPass = descriptor=>{
                const pass = begin(descriptor);
                const bind = pass.setBindGroup.bind(pass);
                pass.setBindGroup = (i, group, offsets, start, count)=>bind(i, group,
                    count === undefined ? offsets : offsets.subarray(start, start+count));
                return pass;
            };
            return { betweenPasses: ()=>encoder, present(){},
                end(){ fake.queue.submit([encoder.finish()]); } };
        },
        createSurface({ width, height, format }){
            const texture = device.createTexture({ format, size: [width, height], usage: 21 });
            return { texture, view: texture.createView() };
        },
        destroyTexture(t){ t.destroy(); },
        // Texels copied among the frame's commands, as `staging` asks.
        uploadTexture({ texture, mipLevel, origin, data, bytesPerRow, width, height }){
            const pitch = Math.ceil(bytesPerRow/256)*256;
            const buffer = device.createBuffer({ size: pitch*height, usage: 12 });
            for (let y = 0; y < height; y++)
            {
                device.queue.writeBuffer(buffer, y*pitch, data.slice(y*bytesPerRow,
                    (y+1)*bytesPerRow));
            }
            open.copyBufferToTexture({ buffer, bytesPerRow: pitch }, { texture, mipLevel, origin },
                [width, height, 1]);
        },
    };
}

function sink(guest, live = false, inThread = false, scratch = {}, width = 640, height = 480){
    const fake = createFakeDevice();
    const { device } = fake;
    device.queue = fake.queue;
    device.removeEventListener = ()=>{};
    device.createSampler = descriptor=>({ descriptor });
    const memory = new WebAssembly.Memory({ initial: 384, maximum: 32768, shared: true });
    let cursor = 2 << 20;
    const run = { memory, place(size){
        const address = cursor;
        cursor += (size+15)&~15;
        const lacks = cursor - memory.buffer.byteLength;
        if (lacks > 0)
        {
            memory.grow(Math.ceil(lacks / 65536));
        }
        return address;
    }, give(){} };
    const backend = recordingBackend(fake);
    let indices;
    const keep = playedKeep({}, ()=>false);
    const packets = new Uint32Array(memory.buffer);
    /** What was lost, as the journal says it. */
    const said = [];
    const wasm = new WebAssembly.Instance(module, { env: {
        memory, __indirect_function_table: new WebAssembly.Table(
            { initial: 128, element: 'anyfunc' }),
        __memory_base: 0, __table_base: 0,
        __stack_pointer: new WebAssembly.Global({ value: 'i32', mutable: true }, STATE_AT),
        emit(op, address, length, mode){
            if (op === 96)
            {
                said.push(utf8.decode(new Uint8Array(memory.buffer, address,
                    length).slice()));
                return 0;
            }
            return (ofMemory(op) ? asked : target).issue(op, packets, address >>> 2, length, mode);
        },
    } }).exports;
    wasm.__wasm_apply_data_relocs();
    const state = new Uint32Array(memory.buffer, STATE_AT, wasm.context_words());
    state.set([width, height]);
    state[23] = 7;
    if (live)
    {
        wasm.init(state.byteOffset, width, height);
    }
    const asked = createMemory({ guest, run, ...scratch }, state, {});
    const target = createDevice({ gpuDevice: device, guest, run, inThread, ...scratch,
        backend: ()=>backend, keep,
        retainIndices(range){
            range.buffer = { address: run.place(range.length) };
            return range.buffer;
        } },
    state, new Float32Array(memory.buffer, state.byteOffset, state.length), wasm);
    indices = new Uint32Array(memory.buffer, state[5053], 20);
    const data = new Uint32Array(memory.buffer, 1280 << 10, 32);
    const issue = (op, words, mode = 0, length = words.length)=>{
        data.set(words);
        // What a program gives an object the core takes itself.
        return [3, 4, 8, 9, 19, 49].includes(op)
            ? wasm.given(state.byteOffset, op, data.byteOffset, length)
            : target.issue(op, data, 0, length, mode);
    };
    const play = (mode, ...commands)=>{
        const words = commands.flat();
        packets.set(words, data.byteOffset/4);
        return madeOf(wasm, state.byteOffset, data.byteOffset, words.length, mode);
    };
    return { fake, target, issue, indices, state, play, wasm, run, said };
}

test('adjacent sub-data uploads coalesce without writing a gap', ()=>{
    const { fake, issue, target } = sink();
    issue(3, [0x8892, 20, 0, 0]);
    issue(4, [0x8892, 0, 4, 64, 1]);
    issue(4, [0x8892, 4, 4, 68, 2]);
    issue(4, [0x8892, 16, 4, 72, 3]);
    target.flush();
    const writes = fake.of('writeBuffer');
    assert.deepEqual(writes.map(x=>[x.bufferOffset, x.size]), [[0, 8], [16, 4]]);
    assert.deepEqual([...new Uint32Array(writes[0].bytes.buffer, 0, 2)], [1, 2]);
    target.close();
});

test('only submitted buffers can be recycled for a complete overwrite', ()=>{
    const { fake, issue, target, state } = sink();
    const write = ()=>issue(3, [0x8892, 4, 64, 0, 42]);
    write();
    issue(3, [0x8892, 4, 0, 0]);
    state[23]++;
    write();
    const first = fake.of('writeBuffer')[0].buffer;
    assert.notEqual(fake.of('writeBuffer')[1].buffer, first);
    target.flush();
    state[23]++;
    issue(3, [0x8892, 4, 0, 0]);
    state[23]++;
    write();
    assert.equal(fake.of('writeBuffer')[2].buffer, first);
    target.close();
    assert.deepEqual(fake.errors, []);
});

test('stencil draw lists restore state across a long pass split', ()=>{
    const { fake, issue, target, state } = sink();
    state.set([15, 0x207], 5024);
    issue(13, [], 1);
    issue(14, [], 1, 1);
    for (let k = 0; k < 480; k++)
    {
        state.set([1, 1, 0, 0, 0, 9, 0, 0x3f800000, 0, 0, 640, 480, 0, 0, 640, 480],
            229376+k*48);
    }
    issue(5, [], 0, 480);
    assert.equal(fake.count('beginRenderPass'), 1);
    issue(5, [], 0, 1);
    issue(11, []);
    assert.equal(fake.count('beginRenderPass'), 2);
    assert.equal(fake.count('setStencilReference'), 2);
    assert.equal(fake.count('drawIndexed'), 481);
    assert.equal(fake.count('submit'), 1);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('a clear of a part among the draws leaves a long pass as long as it was', ()=>{
    const { play, target, fake } = sink(undefined, true);
    play(0, record('glBindBuffer', GL.ARRAY_BUFFER, 1),
        record('glBufferData', GL.ARRAY_BUFFER, 36, 0, GL.STATIC_DRAW),
        record('glVertexPointer', 3, GL.FLOAT, 0, 0),
        record('glEnableClientState', GL.VERTEX_ARRAY), record('glEnable', GL.STENCIL_TEST),
        record('glStencilFunc', GL.GEQUAL, 128, 255), record('glEnable', GL.SCISSOR_TEST));
    // As Doom 3's lights: each clears the stencil where it reaches, and draws.
    for (let light = 0; light < 30; light++)
    {
        play(0, record('glScissor', light, light, 400, 300),
            record('glClear', GL.STENCIL_BUFFER_BIT), ...Array(20).fill(triangle));
    }
    play(0, record(1005));
    assert.equal(fake.count('drawIndexed'), 600);
    // Safari loses the reference from a pass's 511th draw on, which the fake device refuses.
    assert.deepEqual(fake.errors, []);
    assert.deepEqual([fake.count('beginRenderPass'), fake.count('submit')], [2, 1]);
    target.close();
});

function uploadedArenas(fake, usage){
    return fake.of('createBuffer').filter(c=>c.descriptor.usage === usage).map(c=>c.createBuffer);
}

test('GPU arenas stay unallocated until a draw needs each one', ()=>{
    const { play, target, fake } = sink(undefined, true);
    assert.deepEqual(uploadedArenas(fake, 72), []);
    assert.deepEqual(uploadedArenas(fake, 24), []);
    assert.equal(play(0, record('glClear', GL.COLOR_BUFFER_BIT), record(1005)), 2);
    assert.deepEqual(uploadedArenas(fake, 72), []);
    assert.deepEqual(uploadedArenas(fake, 24), []);
    assert.equal(play(0, record('glDrawArrays', GL.TRIANGLES, 0, 3), record(1005)), 2);
    assert.deepEqual(uploadedArenas(fake, 72).map(b=>b.size), [128 << 10]);
    assert.deepEqual(uploadedArenas(fake, 24), []);
    assert.equal(play(0, triangle, record(1005)), 2);
    assert.deepEqual(uploadedArenas(fake, 24).map(b=>b.size), [16 << 10]);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('GPU arenas retain the first bind groups until submit and grow across 512 draws', ()=>{
    const { play, target, fake } = sink(undefined, true);
    // Each draw in a colour of its own: equal uniforms take one block.
    const calls = Array.from({ length: 513 }, (_, k)=>[
        record('glColor4f', ...floats(k / 513, 0, 0, 1)),
        record('glDrawArrays', GL.TRIANGLES, 0, 3)]).flat();
    assert.equal(play(0, ...calls, record(1005)), calls.length + 1);
    const draws = fake.of('draw');
    assert.equal(draws.length, 513);
    const buffers = uploadedArenas(fake, 72);
    assert.deepEqual(buffers.map(b=>b.size), [128 << 10, 256 << 10]);
    const old = buffers[0];
    const destroyed = fake.of('destroy').find(c=>c.buffer === old);
    const first = fake.of('submit')[0];
    assert.ok(fake.calls.indexOf(draws[511]) < fake.calls.indexOf(first));
    assert.ok(fake.calls.indexOf(first) < fake.calls.indexOf(destroyed));
    assert.ok(fake.calls.indexOf(destroyed) < fake.calls.indexOf(draws[512]));
    const writes = fake.of('writeBuffer').filter(c=>buffers.includes(c.buffer));
    assert.equal(writes.length, 2);
    assert.equal(writes[0].buffer, old);
    assert.equal(writes[1].buffer, buffers[1]);
    assert.equal(writes[1].bufferOffset, 128 << 10);
    assert.equal(play(0, ...calls, record(1005)), calls.length + 1);
    assert.equal(uploadedArenas(fake, 72).length, 2);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('GPU arenas replay retained index bytes after growth and reuse storage on wrap', ()=>{
    const { play, target, fake, issue, state } = sink(undefined, true);
    const many = Array.from({ length: 4098 }, (_, k)=>k%3);
    const packed = record('glDrawElements', GL.TRIANGLES, many.length, GL.UNSIGNED_INT, 0, ...many);
    assert.equal(play(0, triangle), 1);
    const retained = [GL.TRIANGLES, 3, GL.UNSIGNED_INT, 4000];
    assert.equal(issue(17, retained, 2, 0), 0);
    assert.equal(play(0, packed, record(1005)), 2);
    const buffers = uploadedArenas(fake, 24);
    assert.deepEqual(buffers.map(b=>b.size), [16 << 10, 32 << 10]);
    const first = fake.of('submit')[0];
    const destroyed = fake.of('destroy').find(c=>c.buffer === buffers[0]);
    assert.ok(fake.calls.indexOf(first) < fake.calls.indexOf(destroyed));
    const writes = fake.of('writeBuffer').filter(c=>buffers.includes(c.buffer));
    assert.equal(writes[0].buffer, buffers[0]);
    assert.equal(writes[1].buffer, buffers[1]);
    assert.equal(writes[1].bufferOffset, 0);
    const words = new Uint32Array(writes[1].bytes.buffer, writes[1].bytes.byteOffset,
        writes[1].bytes.length/4);
    assert.deepEqual([...words], [0, 1, 2, ...many]);
    assert.equal(issue(17, retained, 1, 4101), 0);
    state[5051] = 2097151;
    assert.equal(play(0, triangle, record(1005)), 2);
    assert.equal(uploadedArenas(fake, 24).length, 2);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('GPU arenas reclaim a private u16 suffix after submit and overwrite stale draws', ()=>{
    for (const inThread of [false, true])
    {
        const { play, target, fake, state } = sink(undefined, true, inThread);
        const count = 24576;
        const pack = offset=>{
            const values = new Uint16Array(count);
            for (let i = 0;i<values.length;i++)values[i] = (i+offset)%3;
            return record('glDrawElements', GL.TRIANGLES, count, GL.UNSIGNED_SHORT, 0,
                ...new Uint32Array(values.buffer));
        };
        const passes = [0, 1, 2].map(pack);
        for (let i = 0;i<24;i++)assert.equal(play(0, passes[i%3], record(1005)), 2);
        const buffers = uploadedArenas(fake, 24);
        assert.deepEqual(buffers.map(b=>b.size), [128 << 10]);
        assert.equal(state[5051], 0);
        const writes = fake.of('writeBuffer').filter(c=>c.buffer === buffers[0]);
        assert.equal(writes.length, 24);
        assert.equal(fake.count('submit'), 24);
        for (let i = 0;i<writes.length;i++)
        {
            const item = writes[i];
            assert.equal(item.bufferOffset, 0);
            assert.equal(item.size, count*4);
            const ids = new Uint32Array(item.bytes.buffer, item.bytes.byteOffset, 3);
            assert.deepEqual([...ids], [i%3, (i+1)%3, (i+2)%3]);
        }
        assert.deepEqual(fake.errors, []);
        target.close();
    }
});

test('GPU arenas preserve a retained prefix when recycling private index data', ()=>{
    const { play, target, fake, state } = sink(undefined, true, true);
    const kept = record('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_INT, 4000, 0, 1, 2);
    const hit = record('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_INT, 4000);
    const many = Array.from({ length: 2049 }, (_, i)=>((2*i)%3)|((2*i+1)%3)<<16);
    const stream = record('glDrawElements', GL.TRIANGLES, 4098, GL.UNSIGNED_SHORT, 0, ...many);
    assert.equal(play(2, kept), 1);
    assert.equal(play(0, stream, record(1005)), 2);
    assert.equal(state[5051], 3);
    assert.equal(play(1, hit), 1);
    assert.equal(play(0, stream, record(1005)), 2);
    assert.equal(state[5051], 3);
    const buffers = uploadedArenas(fake, 24);
    const writes = fake.of('writeBuffer').filter(c=>buffers.includes(c.buffer));
    // The first growth sends the retained prefix to the replacement buffer.
    // Once that buffer is stable only the next private suffix is uploaded.
    assert.deepEqual(writes.map(c=>[c.bufferOffset, c.size]), [[0, 12], [0, 4101*4], [12, 4098*4]]);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('GPU arenas reload evicted worker indices and keep hot references resident', ()=>{
    const { play, target, fake, state, indices } = sink(undefined, true);
    const count = 4098;
    const many = Array.from({ length: count }, (_, i)=>i%3);
    const kept = address=>record('glDrawElements', GL.TRIANGLES, count, GL.UNSIGNED_INT,
        address, ...many);
    const hit = address=>record('glDrawElements', GL.TRIANGLES, count, GL.UNSIGNED_INT, address);
    const end = record(1005);
    assert.equal(play(2, kept(4000)), 1);
    assert.equal(play(0, end), 1);
    assert.equal(state[5051], count);
    assert.equal(play(1, hit(4000)), 1);
    assert.equal(play(2, kept(24000)), 1);
    assert.equal(play(0, end), 1);
    assert.equal(state[5051], count*2);
    assert.equal(play(2, kept(46000)), 1);
    assert.equal(play(0, end), 1);
    assert.equal(state[5051], 0);
    indices.fill(99);
    assert.equal(play(1, hit(4000)), 1);
    assert.equal(play(0, end), 1);
    assert.equal(state[5051], count);
    assert.deepEqual([...indices.slice(0, 3)], [0, 1, 2]);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('retained indices stay resident until arena rollover and updates replace the range', ()=>{
    const { issue, target, indices } = sink();
    const range = [4, 3, 0x1405, 4000];
    indices.set([0, 1, 2]);
    assert.equal(issue(17, range, 2, 0), 0);
    assert.equal(issue(17, range, 1, 3), 0);
    indices.set([1, 2, 0], 3);
    assert.equal(issue(17, range, 2, 3), 3);
    assert.equal(issue(17, range, 1, 6), 3);
    issue(16, []);
    indices.fill(0);
    assert.equal(issue(17, range, 1, 0), 0);
    assert.deepEqual([...indices.slice(0, 3)], [1, 2, 0]);
    target.close();
});

test('cinematic subimages keep their storage, origin and mip bounds', ()=>{
    const rgba = [0x1908, 0x1401, 128];
    const { issue, fake, target } = sink({ view(at, bytes){
        assert.equal(at, 128);
        return new Uint8Array(bytes).fill(93);
    } });
    issue(8, [0xde1, 0, 0x8058, 8, 8, 0, ...rgba]);
    issue(19, [0xde1, 0, 2, 3, 5, 4, ...rgba]);
    issue(19, [0xde1, 1, 2, 1, 2, 3, ...rgba]);
    issue(19, [0xde1, 0, 0, 0, 0, 4, ...rgba]);
    const [full, a, b] = fake.of('writeTexture');
    assert.equal(fake.count('writeTexture'), 3);
    assert.equal(a.destination.texture, full.destination.texture);
    assert.equal(b.destination.texture, full.destination.texture);
    assert.deepEqual(Object.values(a.destination.origin), [2, 3, 0]);
    assert.deepEqual(a.size, { width: 5, height: 4, depthOrArrayLayers: 1 });
    assert.equal(a.bytes.length, 80);
    assert.equal(b.destination.mipLevel, 1);
    assert.equal(b.layout.bytesPerRow, 8);
    assert.ok(!issue(19, [0xde1, 1, 2, 2, 2, 3, ...rgba]));
    assert.ok(!issue(19, [0xde1, 0, -1, 0, 1, 1, ...rgba]));
    assert.equal(fake.count('writeTexture'), 3);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('texture subimage dispatch drains pending draws and rejects truncated input', ()=>{
    const c = context(true, true);
    const update = record(1008, 0xde1, 0, 0, 0, 4, 4, 0x1908, 0x1401, 128);
    const made = record(1000, 0xde1, 0, 0x8058, 4, 4, 0, 0x1908, 0x1401, 0);
    assert.equal(c.play(record('glBindTexture', 0xde1, 13), made, triangle, update), 4);
    assert.equal(c.state[23], 13);
    assert.deepEqual(c.events.filter(op=>op === 5 || op === 41), [5, 41]);
    assert.ok(c.play(record(1008, 0xde1, 0, 0, 0, 4, 4, 0x1908, 0x1401)) < 0);
});

test('worker resize drains the draw list only for changed dimensions', ()=>{
    const c = context();
    assert.equal(c.play(triangle, record(1007, 640, 480), triangle,
        record(1007, 800, 480), record(1007, 800, 600)), 5);
    assert.deepEqual(c.events, [13, 14, 5, 58, 58]);
    assert.ok(c.play(record(1007, 800)) < 0);
});

test('worker resize submits pending draws before replacing default attachments', ()=>{
    const { fake, play, target } = sink(undefined, true, false, {}, 800, 600);
    const resize = record(1007, 1600, 1200);
    assert.equal(play(0, triangle, record(1007, 800, 600), resize, triangle,
        resize, record('glViewport', 0, 0, 1600, 1200), triangle, record(1005)), 8);
    const textures = fake.of('createTexture').map(c=>c.texture);
    assert.equal(textures.length, 4);
    const submits = fake.of('submit');
    assert.equal(submits.length, 2);
    const draws = fake.of('drawIndexed');
    assert.equal(draws.length, 3);
    assert.ok(fake.calls.indexOf(draws[0]) < fake.calls.indexOf(submits[0]));
    assert.ok(fake.calls.indexOf(submits[0]) < fake.calls.indexOf(draws[1]));
    const retired = fake.of('destroyTexture');
    assert.equal(retired.length, 2);
    for (const call of retired)
    {
        assert.ok(fake.calls.indexOf(submits[0]) < fake.calls.indexOf(call));
        assert.ok(textures.slice(0, 2).includes(call.texture));
    }
    const scissors = fake.of('setScissorRect');
    assert.deepEqual(scissors.map(c=>c.rect), [[0, 0, 800, 600], [0, 0, 1600, 1200]]);
    for (const { pass, rect: [x, y, w, h] } of scissors)
    {
        const { colorAttachments, depthStencilAttachment } = pass.descriptor;
        for (const attachment of [colorAttachments[0], depthStencilAttachment])
        {
            const [width, height] = attachment.view.texture.descriptor.size;
            assert.ok(x+w <= width && y+h <= height);
            assert.deepEqual([width, height], [w, h]);
        }
    }
    assert.deepEqual(fake.of('setViewport').map(c=>c.rect.slice(0, 4)),
        [[0, 0, 800, 600], [0, 600, 800, 600], [0, 0, 1600, 1200]]);
    assert.deepEqual(fake.errors, []);
    target.close();
    for (const texture of textures)
    {
        assert.equal(fake.of('destroyTexture').filter(c=>c.texture === texture).length, 1);
    }
});

test('worker resize keeps the bound framebuffer until unbind', ()=>{
    const { fake, wasm, state, play, target } = sink(undefined, true, false, {}, 800, 600);
    const at = state.byteOffset;
    wasm.bind_target(at, false, GL.FRAMEBUFFER, 1, true);
    wasm.bind_target(at, true, GL.RENDERBUFFER, 2, true);
    wasm.render_storage(at, GL.RENDERBUFFER, 0, GL.RGBA8, 64, 32);
    wasm.attach_image(at, GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.RENDERBUFFER, 2, 0, true);
    assert.equal(wasm.framebuffer_status(at, GL.FRAMEBUFFER), GL.FRAMEBUFFER_COMPLETE);
    const clear = record('glClear', GL.COLOR_BUFFER_BIT);
    assert.equal(play(0, clear, record(1007, 1600, 1200), clear,
        record('glBindFramebuffer', GL.FRAMEBUFFER, 0), clear, record(1005)), 6);
    const passes = fake.of('beginRenderPass').map(c=>c.descriptor);
    const colors = passes.map(p=>p.colorAttachments[0].view.texture);
    assert.equal(colors[0], colors[1]);
    assert.ok(!colors[0].destroyed);
    assert.deepEqual(colors[0].descriptor.size.slice(0, 2), [64, 32]);
    assert.deepEqual(colors[2].descriptor.size, [1600, 1200]);
    assert.deepEqual(passes[2].depthStencilAttachment.view.texture.descriptor.size, [1600, 1200]);
    assert.deepEqual(fake.errors, []);
    target.close();
    assert.ok(colors[0].destroyed);
});

test('worker resize refreshes the surface sampled by framebuffer copies', ()=>{
    const { fake, play, target } = sink(undefined, true);
    const copy = record('glCopyTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, 0, 0, 8, 8);
    assert.equal(play(0, record('glBindTexture', GL.TEXTURE_2D, 7),
        record(1000, GL.TEXTURE_2D, 0, GL.RGBA8, 8, 8, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0),
        copy, record(1007, 1600, 1200), copy, record(1005)), 6);
    const sources = fake.of('createBindGroup').map(c=>c.descriptor.entries[0].resource.texture);
    assert.deepEqual(sources.map(t=>t.descriptor.size), [[640, 480], [1600, 1200]]);
    assert.ok(sources[0].destroyed && !sources[1].destroyed);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('frame and edge copies read the surface in one pass without row copies', ()=>{
    const { fake, play, target, wasm, state } = sink(undefined, true);
    // The Rust encoder clips the source before issuing the final GPU command.
    const copy = (...args)=>record('glCopyTexSubImage2D', GL.TEXTURE_2D, 0, ...args);
    assert.equal(play(0, record('glBindTexture', GL.TEXTURE_2D, 7),
        record(1000, 0xde1, 0, 0x8058, 1024, 512, 0, 0x1908, 0x1401, 0),
        copy(0, 0, 0, 0, 640, 480), copy(640, 0, 639, 0, 1, 480),
        copy(0, 480, 0, 479, 640, 1)), 5);
    assert.equal(wasm.error(state.byteOffset, 0, 1), 0);
    assert.deepEqual(fake.of('setScissorRect').map(item=>item.rect), [
        [0, 0, 640, 480], [640, 0, 1, 480], [0, 480, 640, 1],
    ]);
    target.flush();
    assert.equal(fake.count('beginRenderPass'), 1);
    assert.equal(fake.count('copyTextureToTexture'), 0);
    assert.equal(fake.count('draw'), 3);
    assert.equal(fake.count('writeBuffer'), 0);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('a run goes on after a call that stops the core, wherever in the run that is', ()=>{
    const text = new TextEncoder().encode('!!ARBvp1.0\n' + 'TEMP a;\nMOV a, 1;\n'.repeat(3000)
        + 'END').subarray(0, 48000);
    const words = new Uint32Array(text.length / 4);
    new Uint8Array(words.buffer).set(text);
    const stops = record(1002, 0x8620, 0x8875, text.length, ...words);
    const clears = record('glClear', 0x4000);
    // The first, the last, the only one, and two together.
    for (const order of ['xcc', 'cxc', 'ccx', 'x', 'xxc', 'cxxc'])
    {
        const memory = new WebAssembly.Memory({ initial: 512, maximum: 32768, shared: true });
        let [cursor, most] = [131072, Infinity];
        let asked = 0;
        const run = { memory, place(size){
            // The text has its block, and what it is read into has none.
            if (most === 0 && asked++ % 2 === 1)
            {
                return 0;
            }
            const address = cursor;
            cursor += (size+15)&~15;
            return address;
        }, give(){} };
        let cleared = 0;
        const said = [];
        const { root } = rustPlayer({ run, borrower: {}, writeBack(){},
            divergence: detail=>said.push(detail) }, module, ()=>({
            issue(op){ cleared += op === 1; },
            close(){},
        }));
        const drawable = root.CreateContext();
        drawable.attach({ width: 640, height: 480 });
        const play = list=>{
            const bytes = new Uint8Array(Uint32Array.from(list.flat()).buffer);
            drawable.commands({ records: bytes, cuts: [0, bytes.length], base: 0, cutsAt: 0,
                marks: [0], marksAt: 0, count: 1 });
        };
        play([clears]);
        assert.equal(cleared, 1);
        most = 0;
        play([...order].map(one=>(one === 'x' ? stops : clears)));
        const stopped = order.split('x').length - 1;
        assert.equal(said.length, stopped, `${order}: ${said}`);
        assert.ok(said.every(one=>one.startsWith('a call stopped the core')), said.join());
        assert.equal(cleared, 1 + order.length - stopped, order);
        most = Infinity;
        play([clears]);
        assert.equal(cleared, 2 + order.length - stopped, order);
        root.close();
    }
});

test('a report says since which swap a window has two pictures', async t=>{
    const { gl } = await glslPair(t);
    gl.attach({ width: 64, height: 32, depthBits: 24, doubleBuffered: true });
    const frame = clears=>{
        gl.takeRing(new Uint8Array(Uint32Array.from([...clears ? record('glClear', 0x4000) : [],
            ...record('glRectf', ...[-1, -1, 1, 1].map(value=>floats(value)[0]))]).buffer));
        gl.swap();
    };
    frame(true);
    frame(true);
    assert.equal(gl.stats().secondPictureAt, 0);
    frame(false);
    frame(true);
    assert.equal(gl.stats().secondPictureAt, 2);
});

test('a run that is whole leaves no place to go on from', ()=>{
    const { play, wasm } = sink({ mapping: null }, true);
    play(0, record('glClear', 0x4000), record('glClear', 0x4000));
    assert.equal(wasm.played(), 0);
});

test('a copy of an index list let go of is the next one\'s, and given back once on close', ()=>{
    const memory = new WebAssembly.Memory({ initial: 64, maximum: 32768, shared: true });
    const released = [];
    let cursor = 131072;
    const run = { memory, place(size){
        const address = cursor;
        cursor += (size+15)&~15;
        return address;
    }, give(address){ released.push(address); } };
    let services;
    const { root } = rustPlayer({ run, borrower: {}, writeBack(){} }, module, given=>{
        services = given;
        return { issue(){}, close(){} };
    });
    const drawable = root.CreateContext();
    drawable.attach({ width: 640, height: 480 });
    const retain = address=>{
        const range = services.keep('i5125', address, 12, { copy: new Uint32Array(3), from: 0 });
        return services.retainIndices(range).address;
    };
    const first = retain(128);
    for (let i = 1; i < KEPT_FRAMES; i++)
    {
        root.Swap(drawable);
    }
    assert.deepEqual(released, []);
    const second = retain(512);
    assert.notEqual(second, first);
    root.Swap(drawable);
    assert.ok(!released.includes(first), 'aged, and kept for the next');
    assert.equal(retain(1024), first);
    drawable.destroy();
    assert.ok(!released.includes(first) && !released.includes(second));
    root.close();
    assert.deepEqual(released.filter(x=>x === first || x === second).sort((a, b)=>a - b),
        [first, second]);
});

test('a report after a context is deleted asks the one left, and with none left nothing', ()=>{
    const memory = new WebAssembly.Memory({ initial: 64, maximum: 32768, shared: true });
    let cursor = 131072;
    const run = { memory, give(){}, place: size=>(cursor += size) - size };
    const { root } = rustPlayer({ run, borrower: {}, writeBack(){} }, module,
        ()=>({ issue(){}, close(){} }));
    const [first, second] = [root.CreateContext(), root.CreateContext()];
    [first, second].forEach(one=>one.attach({ width: 64, height: 64 }));
    second.destroy();
    const told = [];
    first.stats = ()=>told.push('first');
    second.stats = ()=>assert.fail('its memory is given back');
    root.diagnostics();
    assert.deepEqual(told, ['first']);
    first.destroy();
    first.stats = second.stats;
    assert.equal(root.diagnostics().rust, undefined);
});

test('a shared ring is read in place after growth, and unrelated batches from scratch', async()=>{
    const run = await createRun({ memory: { hot: 32 << 20, reserve: 64 << 20 } });
    const { memory } = run;
    const clear = record('glClear', 0x4000);
    const at = run.place(clear.length * 4);
    const ring = memory.buffer;
    new Uint32Array(ring, at, clear.length).set(clear);
    run.place(64 << 20, { reaching: true });
    assert.notEqual(memory.buffer, ring, 'it grew');
    const seen = [];
    const { root } = rustPlayer({ run, borrower: {}, writeBack(){} }, module, ()=>({
        issue(op, data, i){ seen.push([op, i*4, data[i]]); },
        close(){},
    }));
    const drawable = root.CreateContext();
    drawable.attach({ width: 640, height: 480 });
    const play = records=>drawable.commands({ records, cuts: [0, records.length],
        base: 0, cutsAt: 0, marks: [0], marksAt: 0, count: 1 });
    const bytes = new Uint8Array(ring, at, clear.length*4);
    assert.equal(play(bytes), 1);
    assert.deepEqual(seen[0], [1, at+8, 0x4000]);
    const external = bytes.slice();
    new Uint32Array(external.buffer)[2] = 0x100;
    assert.equal(play(external), 1);
    assert.equal(seen[1][2], 0x100);
    assert.notEqual(seen[1][1], at+8);
    root.close();
});

test('Rust publishes the guest mirror, allocates GL names and clears a query error once', ()=>{
    const { state, wasm, play } = context();
    const at = state.byteOffset;
    assert.equal(wasm.names(at, 0, 3), 1);
    assert.equal(wasm.names(at, 0, 1), 4);
    assert.equal(wasm.names(at, 1, 1), 1);
    assert.equal(wasm.query(at, 0x84e2), 4);
    assert.equal(wasm.query(at, 123), -2147483648);
    assert.equal(wasm.error(at, 0, 1), 0x500);
    assert.equal(wasm.error(at, 0, 1), 0);
    play(record('glActiveTextureARB', 0x84c2), record('glBindTexture', 0xde1, 27),
        record('glBindBufferARB', 0x8892, 9), record('glVertexPointer', 3, 0x1406, 12, 0),
        record('glEnableClientState', 0x8074));
    wasm.mirror(at);
    assert.equal(state[5504], 9);
    assert.equal(state[5507] & 1, 1);
    assert.equal(state[5508] & 1, 0);
    assert.equal(state[5513], 2);
    assert.equal(state[5513+26+32], 27);
    assert.deepEqual([...state.subarray(5513+7, 5513+10)], [4, 0, 0], 'pixels as they begin');
});

test('direct draws reuse only byte-identical indices and reset on wrap', ()=>{
    const { state, wasm, play, memory, draws, indices } = context();
    const at = 20 << 20;
    wasm.encoder_init(at);
    wasm.direct_encoder(state.byteOffset, at);
    const changed = record('glDrawElements', 4, 3, 0x1405, 0, 2, 0, 1);
    assert.equal(play(triangle, triangle, changed), 3);
    assert.deepEqual(draws.map(d=>d[3]), [0, 0, 3]);
    assert.deepEqual([...indices.slice(0, 6)], [0, 1, 2, 2, 0, 1]);
    assert.equal(wasm.hit_count(at), 1);
    wasm.submit(at, true);
    play(changed);
    assert.equal(draws[3][3], 6);
    assert.equal(wasm.hit_count(at), 1);
    assert.ok(memory.buffer.byteLength > at+wasm.encoder_size());
});

test('Rust links fixed and ARB stages and rejects an unknown instruction', ()=>{
    const c = context(true);
    const { memory, play } = c;
    const at = 20 << 20;
    const slots = new Uint32Array(memory.buffer, at, SLOT_WORDS);
    play(record('glBindBuffer', 0x8892, 1), record('glVertexPointer', 3, 0x1406, 12, 0),
        record('glEnableClientState', 0x8074), triangle);
    assert.ok(linkArb(c, at, '', ''));
    assert.equal(slots[COUNT_AT], 6);
    const text = linkArb(c, at, '!!ARBvp1.0\nOPTION ARB_position_invariant; MOV result.color,'
        + ' vertex.color; END',
    '!!ARBfp1.0\nTEMP a; TEX a, fragment.texcoord[0], texture[1], 2D;'
        + ' MUL result.color, a, program.env[0]; END');
    assert.equal(slots[TEXTURES_AT + 1], 1);
    assert.match(text, /textureSample/);
    assert.equal(linkArb(c, at, '', '!!ARBfp1.0\nBOGUS result.color, fragment.color; END'), null);
});

test('readback drops GPU padding and matches JS for ten formats and four scalar types', ()=>{
    const { memory, wasm, indices, state, play } = context();
    const src = indices.byteOffset;
    const plan = src-2*1024*1024;
    assert.ok(plan+wasm.encoder_size() <= src);
    wasm.encoder_init(plan);
    wasm.attach_buffers(state.byteOffset, plan);
    const dst = src+512;
    new Uint8Array(memory.buffer, src, 8).set([1, 2, 3, 4, 5, 6, 7, 8]);
    new Uint8Array(memory.buffer, src+256, 8).set([9, 10, 11, 12, 13, 14, 15, 16]);
    const texels = new Uint8Array([9, 10, 11, 12, 13, 14, 15, 16, 1, 2, 3, 4, 5, 6, 7, 8]);
    for (const alignment of [1, 4, 8])
    {
        const pack = { rowLength: 3, skipRows: 1, skipPixels: 1, alignment };
        wasm.pixel_store(state.byteOffset, GL.PACK_ALIGNMENT, alignment);
        wasm.pixel_store(state.byteOffset, GL.PACK_ROW_LENGTH, pack.rowLength);
        wasm.pixel_store(state.byteOffset, GL.PACK_SKIP_ROWS, pack.skipRows);
        wasm.pixel_store(state.byteOffset, GL.PACK_SKIP_PIXELS, pack.skipPixels);
        for (const type of [GL.UNSIGNED_BYTE, GL.UNSIGNED_SHORT, GL.UNSIGNED_INT, GL.FLOAT])
        {
            for (const fmt of [GL.RGB, GL.RGBA, GL.BGR, GL.BGRA, GL.RED, GL.GREEN, GL.BLUE,
                GL.ALPHA, GL.LUMINANCE, GL.LUMINANCE_ALPHA])
            {
                const expected = packImage(texels, 2, 2, fmt, type, pack);
                const reply = new Uint8Array(memory.buffer, dst, expected.length+1);
                reply.fill(0xbb);
                assert.equal(play(record(1006, 0, 0, 2, 2, fmt, type)), 1);
                assert.ok(wasm.finish_pixels(state.byteOffset, src, 512+expected.length));
                assert.equal(reply.at(-1), 0xbb);
                assert.deepEqual(reply.slice(0, -1), expected);
            }
        }
    }
});

test('legacy colour uploads agree with JS for signed, float, packed and swapped pixels', ()=>{
    const { memory, wasm, indices } = context();
    const src = indices.byteOffset+1;
    const dst = src+1023;
    const input = new Uint8Array(memory.buffer, src, 512);
    for (let k = 0; k < input.length; k++)
    {
        input[k] = (k*139+77)&255;
    }
    const compare = (format, type, bytes)=>{
        for (const swapBytes of [false, true])
        {
            const unpack = { rowLength: 5, skipRows: 0, skipPixels: 0, alignment: 8, swapBytes };
            const expected = unpackImage(input, 3, 3, format, type, unpack);
            const pitch = Math.ceil(5*bytes/8)*8;
            wasm.unpack_colour(src, dst, 3, 3, format, GL.RGBA8, type, pitch, swapBytes);
            assert.deepEqual(new Uint8Array(memory.buffer, dst, 36), expected,
                [format, type, swapBytes].join('/'));
        }
    };
    for (const [type, width] of [[GL.UNSIGNED_BYTE, 1], [GL.BYTE, 1], [GL.SHORT, 2],
        [GL.UNSIGNED_SHORT, 2], [GL.UNSIGNED_INT, 4], [GL.INT, 4], [GL.FLOAT, 4]])
    {
        for (const [format, n] of [[GL.RGB, 3], [GL.RGBA, 4], [GL.BGR, 3], [GL.BGRA, 4],
            [GL.RED, 1], [GL.GREEN, 1], [GL.BLUE, 1], [GL.ALPHA, 1], [GL.LUMINANCE, 1],
            [GL.LUMINANCE_ALPHA, 2], [GL.INTENSITY, 1]])
        {
            compare(format, type, width*n);
        }
    }
    compare(GL.RGB, GL.UNSIGNED_BYTE_3_3_2, 1);
    compare(GL.RGB, GL.UNSIGNED_SHORT_5_6_5, 2);
    compare(GL.RGB, GL.UNSIGNED_SHORT_5_6_5_REV, 2);
    for (const format of [GL.RGBA, GL.BGRA])
    {
        for (const type of [GL.UNSIGNED_SHORT_4_4_4_4, GL.UNSIGNED_SHORT_4_4_4_4_REV,
            GL.UNSIGNED_SHORT_5_5_5_1, GL.UNSIGNED_SHORT_1_5_5_5_REV])
        {
            compare(format, type, 2);
        }
        for (const type of [GL.UNSIGNED_INT_8_8_8_8, GL.UNSIGNED_INT_8_8_8_8_REV,
            GL.UNSIGNED_INT_10_10_10_2, GL.UNSIGNED_INT_2_10_10_10_REV])
        {
            compare(format, type, 4);
        }
    }
});


test('three-component colour vectors skip the address and restore opaque alpha', ()=>{
    const c = context();
    const rgb = [0x3e800000, 0x3f000000, 0x3f400000];
    assert.equal(c.play(record('glColor4f', 0, 0, 0, 0),
        record('glColor3fv', 4096, ...rgb)), 2);
    assert.deepEqual([...c.state.slice(28, 32)], [...rgb, 0x3f800000]);
    assert.ok(c.play(record('glColor3fv', 4096, 0, 0)) < 0);
});

test('object texgen uses planes per unit and changes the pipeline only for enables', ()=>{
    const c = context(true);
    const { state, wasm, memory, play } = c;
    const one = 0x3f800000;
    const setPlane = x=>record('glTexGenfv', 0x2000, 0x2501, 123, x, 0, 0, one);
    const unit = 0x84c1;
    play(record('glBindBuffer', 0x8892, 1));
    assert.equal(play(record('glVertexPointer', 3, 0x1406, 12, 0),
        record('glEnableClientState', 0x8074), record('glTexCoord2f', one, one),
        record('glActiveTextureARB', unit), record('glEnable', 0xde1),
        record('glTexGeni', 0x2000, 0x2500, 0x2401), triangle,
        record('glEnable', 0xc60), setPlane(one), triangle, setPlane(0), triangle), 12);
    assert.deepEqual([...state.slice(6036, 6040)], [one, one, 0, one]);
    assert.deepEqual([...state.slice(5920, 5924)], [0, 0, 0, one]);
    assert.equal(state[5904], one);
    assert.notEqual(c.draws[0][0], c.draws[1][0]);
    assert.equal(c.draws[1][0], c.draws[2][0]);
    const at = 20 << 20;
    const size = wasm.link(state.byteOffset, at);
    assert.ok(size > 0);
    const code = linkedText(memory, at, size);
    assert.match(code, /uv1\[0\]=dot\(vec4f\(v.a0,1\.\),u\[/);
    assert.equal(play(record('glDisable', 0xc60), triangle), 2);
    assert.equal(c.draws[3][0], c.draws[0][0]);
    assert.ok(play(record('glTexGenfv', 0x2000, 0x2501, 0, one)) < 0);
});

const floats = (...values)=>[...new Uint32Array(new Float32Array(values).buffer)];
const doubles = (...values)=>[...new Uint32Array(new Float64Array(values).buffer)];

function compareState(t){
    const c = context(true);
    const ref = createGlContext({ run: glRun, holds: roomy.api.hold });
    ref.attach({ width: 640, height: 480, doubleBuffered: false, depthBits: 24 });
    t.after(()=>ref.destroy());
    const address = c.state.byteOffset;
    function send(name, ...args){
        const cmd = record(name, ...args);
        const bytes = new Uint8Array(new Uint32Array(cmd).buffer);
        assert.equal(GL_COMMANDS.runCommands(ref, bytes, [], ()=>{}), 1, name);
        assert.equal(c.play(cmd), 1, name);
        assert.equal(c.wasm.error(address, 0, 1), ref.glGetError(), name);
    }
    function check(key, kinds = [0, 1, 2]){
        for (const kind of kinds)
        {
            const n = c.wasm.read_state(address, key, kind);
            const expected = ref[['glGetBooleanv', 'glGetIntegerv', 'glGetFloatv'][kind]](key);
            assert.equal(n, expected.length, key.toString(16));
            const actual = new Float64Array(c.memory.buffer, address + 6104*4, n);
            for (let i = 0; i < n; i++)
            {
                const tolerance = kind === 2 ? 1e-7*Math.max(1, Math.abs(expected[i])) : 0;
                assert.ok(Math.abs(actual[i]-expected[i]) <= tolerance,
                    [key.toString(16), kind, i, actual[i], expected[i]].join(' '));
            }
        }
    }
    return { c, send, check };
}

test('current attributes agree with the JS context for scalar, packed and vector records', t=>{
    const { c, send, check } = compareState(t);
    check(GL.CURRENT_NORMAL);
    check(GL.CURRENT_COLOR);
    send('glColor4ub', 0x1ff, 0, 255, 0);
    check(GL.CURRENT_COLOR);
    send('glColor3ub', 33, 99, 123);
    check(GL.CURRENT_COLOR);
    send('glColor4ubv', 0xfeed, 0x0080ff42);
    check(GL.CURRENT_COLOR);
    send('glNormal3f', ...floats(-1, 0.125, 0.75));
    check(GL.CURRENT_NORMAL);
    send('glNormal3fv', 88, ...floats(0.5, 0, -0.5));
    check(GL.CURRENT_NORMAL);
    const target = GL.TEXTURE0 + 1;
    send('glActiveTexture', target);
    send('glClientActiveTexture', target + 1);
    check(GL.ACTIVE_TEXTURE);
    check(GL.CLIENT_ACTIVE_TEXTURE);
    for (const suffix of ['', 'ARB'])
    {
        for (const count of [4, 3, 2])
        {
            for (const vector of ['', 'v'])
            {
                const data = floats(vector ? -2 : 1, 0.75, 0.5, 0.125).slice(0, count);
                send('glMultiTexCoord' + count + 'f' + vector + suffix, target,
                    ...vector ? [88] : [], ...data);
                check(GL.CURRENT_TEXTURE_COORDS);
            }
        }
    }
    send('glTexCoord2f', ...floats(0.125, 0.25));
    check(GL.CURRENT_TEXTURE_COORDS);
    send('glMultiTexCoord3fARB', GL.TEXTURE0 + 16, ...floats(1, 2, 3));
    check(GL.CURRENT_TEXTURE_COORDS);
    send('glActiveTextureARB', GL.TEXTURE0);
    check(GL.CURRENT_TEXTURE_COORDS);
    assert.ok(c.play(record('glMultiTexCoord2fv', target, 0, 1)) < 0);
    assert.ok(c.play(record('glNormal3fv', 0, 1, 2)) < 0);
    assert.ok(c.play(record('glColor4ubv', 0)) < 0);
});

test('matrix arithmetic, stack limits and typed queries follow the JS command stream', t=>{
    const { c, send, check } = compareState(t);
    const vector = floats(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 0, 0, 0, 1);
    for (const [mode, matrix, depth, limit] of [
        [GL.MODELVIEW, GL.MODELVIEW_MATRIX, GL.MODELVIEW_STACK_DEPTH, GL.MAX_MODELVIEW_STACK_DEPTH],
        [GL.PROJECTION, GL.PROJECTION_MATRIX, GL.PROJECTION_STACK_DEPTH,
            GL.MAX_PROJECTION_STACK_DEPTH],
        [GL.TEXTURE, GL.TEXTURE_MATRIX, GL.TEXTURE_STACK_DEPTH, GL.MAX_TEXTURE_STACK_DEPTH],
    ])
    {
        send('glMatrixMode', mode);
        check(GL.MATRIX_MODE);
        check(limit);
        check(matrix);
        send('glLoadMatrixf', 256, ...vector);
        send('glTranslatef', ...floats(-1.25, 0.5, 3));
        send('glScalef', ...floats(2, 3, -1));
        check(matrix);
        const n = mode === GL.MODELVIEW ? 32 : 2;
        for (let i = 0; i < n; i++)
        {
            send('glPushMatrix');
            check(depth);
        }
        send('glMultMatrixf', 256, ...vector);
        for (const angle of [0, 37, -130, 270, 735, -721])
        {
            send('glRotatef', ...floats(angle, 1, 2, 3));
            check(matrix, [2]);
        }
        send('glRotatef', ...floats(45, 0, 0, 0));
        check(matrix, [2]);
        for (let i = 0; i < n; i++)
        {
            send('glPopMatrix');
            check(depth);
            check(matrix);
        }
        send('glLoadIdentity');
        send('glFrustum', ...doubles(-1, 2, -3, 4, 1, 128));
        check(matrix);
        send('glOrtho', ...doubles(0, 640, 480, 0, -1, 1));
        check(matrix);
        send('glFrustum', ...doubles(-1, 2, -3, 4, 0, 128));
        send('glOrtho', ...doubles(0, 0, 480, 0, -1, 1));
        check(matrix);
    }
    send('glActiveTextureARB', GL.TEXTURE0 + 2);
    check(GL.TEXTURE_MATRIX);
    send('glMatrixMode', 0);
    check(GL.MATRIX_MODE);
    assert.ok(c.play(record('glMultMatrixf', 256, 1)) < 0);
    assert.ok(c.play(record('glOrtho', 1)) < 0);
    assert.ok(c.play(record('glRotatef', 1)) < 0);
});


test('host matrices and typed vector arguments preserve double precision', ()=>{
    const memory = new WebAssembly.Memory({ initial: 64, maximum: 32768, shared: true });
    let local;
    const run = { memory, place: ()=>131072, give(){} };
    const root = createRustRoot({ run }, module, ()=>({ close(){} }),
        (_c, _o, hooks)=>{ local = hooks; });
    const gl = root.CreateContext({});
    gl.attach({ width: 640, height: 480 });
    const { state, wasm } = local;
    function values(key){
        const n = wasm.read_state(state, key, 2);
        return [...new Float64Array(memory.buffer, state + 6104*4, n)];
    }
    const a = 1 + 2**-31;
    const m = values(GL.MODELVIEW_MATRIX);
    m[0] = a;
    gl.glLoadMatrixf(m);
    gl.glMultMatrixf(new Float64Array(m));
    gl.glTranslatef(1, 0, 0);
    assert.equal(values(GL.MODELVIEW_MATRIX)[12], a*a);
    gl.glLoadIdentity();
    gl.glOrtho(-1, 1, -2, 2, -3, 3);
    assert.equal(values(GL.MODELVIEW_MATRIX)[10], -1/3);
    gl.glNormal3fv([a, -a, 0, 0]);
    assert.deepEqual(values(GL.CURRENT_NORMAL), [a, -a, 0]);
    gl.glColor4fv([1/255, 0, 0, 1]);
    assert.equal(values(GL.CURRENT_COLOR)[0], 1/255);
    gl.glTexCoord4fv([1, 0, 0, 1]);
    gl.glMultiTexCoord4fvARB(GL.TEXTURE0 + 1, [a, 2, 3, 4]);
    assert.deepEqual(values(GL.CURRENT_TEXTURE_COORDS), [1, 0, 0, 1]);
    gl.glActiveTexture(GL.TEXTURE0 + 1);
    assert.deepEqual(values(GL.CURRENT_TEXTURE_COORDS), [a, 2, 3, 4]);
    assert.equal(wasm.error(state, 0, 1), 0);
    root.close();
});

/** With the core as the engine's context too, where a test does not say (`model` beside this). */
const MODELS = process.env.BOTTLIFY_GL_MODELS === '1' ? ()=>{} : false;
/** A model draws nothing. */
const noDevice = ()=>assert.fail('a model made a device');
function library(t, directRoot, free, shared, attributes, deviceOptions, callGuest){
    const { screen, recordDraws, onPlayedContext, onContext, rustModel = MODELS, divergence,
        onPlace, contextCount = 1, teb = 0, ...options } =
        deviceOptions ?? {};
    function observe(root, receive){
        if (receive)
        {
            const create = root.CreateContext;
            root.CreateContext = given=>{
                const played = create(given);
                receive(played);
                return played;
            };
        }
        return root;
    }
    const bytes = shared?.ram ?? new Uint8Array(teb ? 0x400000 : 0x40000);
    const guest = shared?.guest ?? portOver(bytes);
    let next = 0x8000;
    let fake;
    let settled;
    let root;
    const gl = createOpengl({
        present(){},
        run: glRun, guest, callGuest, divergence, holds: roomy.api.hold,
        currentTeb: teb ? ()=>teb : undefined,
        exportAddress: attributes ? ()=>0x1234 : undefined,
        screen: ()=>screen ?? { width: 640, height: 480 },
        scratch: { free, allocate: size=>{
            const at = next;
            next += size + 16 & ~15;
            return at;
        } },
        remote(factory, services){
            if (!directRoot)
            {
                root = observe(factory(services), onContext);
                return root;
            }
            const memory = new WebAssembly.Memory({
                initial: 512 * contextCount, maximum: 32768, shared: true,
            });
            let cursor = 131072;
            const run = { memory, place(size){
                const address = cursor;
                cursor += (size+15)&~15;
                assert.ok(cursor <= memory.buffer.byteLength);
                onPlace?.(memory, address, size);
                return address;
            }, give(){} };
            fake = createFakeDevice(options);
            const { device, queue } = fake;
            device.queue = queue;
            device.createSampler = descriptor=>({ descriptor });
            device.removeEventListener = ()=>{};
            const backend = ()=>recordingBackend(fake);
            if (recordDraws && directRoot === playedOpengl)
            {
                // Opt in only for draw comparisons. Readback tests need JS model storage.
                services = { ...services, createRenderer: createGpuRenderer,
                    createSampler: device.createSampler,
                    backend: ()=>createBackend({ device, queue, presentTo(){},
                        scratches: name=>roomy.api.scratch(name) }),
                    frameQueued(frame){ settled = frame; },
                };
            }
            if (shared)
            {
                const link = { borrower: shared.borrower, writeBack: shared.raw.setBytes };
                const played = directRoot === playedOpengl
                    ? playedOpengl(factory, { ...services, ...link })
                    : rustPlayer({ ...services, run, backend, gpuDevice: device, ...link },
                        module, createDevice);
                observe(played.root, onPlayedContext ?? onContext);
                const sender = playedAtOnce(played, shared);
                const model = rustModel ? given=>observe(createRustRoot({
                    ...given, run,
                }, module, noDevice), rustModel) : factory;
                root = recordedOpengl(model, services, sender, shared.holdPages);
                return root;
            }
            root = observe(directRoot({ ...services, run, backend }, device), onContext);
            return root;
        },
    });
    const hdc = 0x900d;
    const call = (name, ...args)=>gl.table[name].handler(args);
    assert.equal(call('wglSetPixelFormat', hdc, 1, 0), 1);
    if (attributes)
    {
        new Int32Array(bytes.buffer, bytes.byteOffset+2048, attributes.length).set(attributes);
    }
    const handle = attributes?.length
        ? call('wglCreateContextAttribsARB', hdc, 0, 2048) : call('wglCreateContext', hdc);
    assert.ok(handle);
    assert.equal(call('wglMakeCurrent', hdc, handle), 1);
    t.after(()=>{
        call('wglMakeCurrent', 0, 0);
        call('wglDeleteContext', handle);
        root.close?.();
    });
    return { call, bytes, names: gl.implemented, fake, settled: ()=>settled,
        worker: !!shared && !!directRoot };
}

test('a context that only answers holds no room to draw in, and gives back what it has', ()=>{
    const memory = new WebAssembly.Memory({ initial: 512, maximum: 32768, shared: true });
    const held = new Map();
    let next = 131072;
    const root = createRustRoot({ model: true, run: { memory,
        place(size){
            const at = next;
            next += (size + 15) & ~15;
            held.set(at, size);
            return at;
        },
        give(at){ assert.ok(held.delete(at), 'given back once'); } } }, module, noDevice);
    const bytes = ()=>[...held.values()].reduce((sum, size)=>sum + size, 0);
    const gl = root.CreateContext({});
    gl.attach({ width: 640, height: 480, key: 1 });
    const empty = bytes();
    // Arenas of a device alone are sixteen megabytes.
    assert.ok(empty < 2 << 20, `${empty} bytes`);
    gl.glBindTexture(GL.TEXTURE_2D, 1);
    gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 2048, 2048, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    gl.glNewList(1, GL.COMPILE_AND_EXECUTE);
    for (let n = 0; n < 1000; n++)
    {
        gl.glBegin(GL.TRIANGLES);
        gl.glVertex3f(0, 0, 0);
        gl.glVertex3f(1, 0, 0);
        gl.glVertex3f(0, 1, 0);
        gl.glEnd();
    }
    gl.glEndList();
    gl.glDeleteLists(1, 1);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.ok(bytes() < empty + (256 << 10), `${bytes() - empty} bytes more, and nothing drawn`);
    gl.destroy();
    root.close();
    assert.deepEqual([...held.keys()].slice(1), [], 'but the root its own');
});

test('wglCopyContext applies groups without touching either stack, in JS, Rust and replay',
    async t=>{
        const played = [];
        const clients = await libraries(t, undefined, [], { contextCount: 2,
            onPlayedContext(contextHere){ played.push(contextHere); } });
        const hdc = 0x900d;
        for (const { call, bytes, worker } of clients)
        {
            const source = call('wglGetCurrentContext');
            const target = call('wglCreateContext', hdc);
            const make = handle=>assert.equal(call('wglMakeCurrent', handle ? hdc : 0, handle), 1);
            const copy = mask=>assert.equal(call('wglCopyContext', source, target, mask), 1);
            const get = (key, n = 1)=>{
                call('glGetIntegerv', key, 512);
                return [...new Int32Array(bytes.buffer, bytes.byteOffset+512, n)];
            };
            assert.ok(source && target && target !== source);
            assert.equal(call('wglCopyContext', 0, target, GL.ALL_ATTRIB_BITS), 0);
            assert.equal(call('wglCopyContext', source, 0, GL.ALL_ATTRIB_BITS), 0);
            assert.equal(call('wglCopyContext', target, source, GL.ALL_ATTRIB_BITS), 0);
            assert.equal(call('wglCopyContext', source, source, 0), 0);

            // Wine opengl32 test_copy_context. No drawable is attached to target yet.
            call('glPushAttrib', GL.ENABLE_BIT);
            call('glEnable', GL.DEPTH_TEST);
            call('glDepthFunc', GL.GREATER);
            call('glViewport', 7, 9, 100, 120);
            call('glScissor', 3, 5, 23, 45);
            call('glVertexAttrib4s', 6, 12, 34, 56, 78);
            copy(GL.ENABLE_BIT | GL.CURRENT_BIT | GL.VIEWPORT_BIT | GL.SCISSOR_BIT);
            assert.deepEqual(get(GL.ATTRIB_STACK_DEPTH), [1]);
            call('glVertexAttrib4s', 6, 0, 0, 0, 1);
            call('glPopAttrib');
            make(target);
            assert.equal(call('glIsEnabled', GL.DEPTH_TEST), 1);
            assert.deepEqual(get(GL.DEPTH_FUNC), [GL.LESS]);
            assert.deepEqual(get(GL.VIEWPORT, 4), [0, 0, 640, 480]);
            assert.deepEqual(get(GL.SCISSOR_BOX, 4), [0, 0, 640, 480]);
            assert.deepEqual(get(GL.ATTRIB_STACK_DEPTH), [0]);
            call('glGetVertexAttribiv', 6, 0x8626, 512);
            assert.deepEqual([...new Int32Array(bytes.buffer, bytes.byteOffset+512, 4)],
                [12, 34, 56, 78]);
            assert.equal(call('glGetError'), GL.NO_ERROR);

            call('glPixelStorei', GL.UNPACK_ALIGNMENT, 1);
            call('glPushAttrib', GL.DEPTH_BUFFER_BIT);
            call('glDepthFunc', GL.EQUAL);
            call('glScissorIndexed', 2, 1, 2, 3, 4);
            call('glEnablei', GL.SCISSOR_TEST, 2);
            // Same names in two independent namespaces. Copy the binding, not
            // the source's object or a renderer-private slot index.
            const tex = GL.TEXTURE_2D;
            const vp = GL.VERTEX_PROGRAM_ARB;
            call('glBindTexture', tex, 7);
            call('glTexParameteri', tex, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
            call('glBindTexture', tex, 0);
            call('glBindProgramARB', vp, 23);
            call('glBindProgramARB', vp, 0);
            make(source);
            copy(0);
            make(target);
            assert.deepEqual(get(GL.DEPTH_FUNC), [GL.EQUAL]);
            make(source);
            call('glActiveTexture', GL.TEXTURE0 + 1);
            call('glEnable', GL.TEXTURE_2D);
            call('glBindTexture', tex, 7);
            call('glTexParameteri', tex, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
            call('glBindProgramARB', vp, 23);
            call('glEnable', GL.LIGHTING);
            call('glEnable', GL.BLEND);
            call('glMatrixMode', GL.PROJECTION);
            call('glEnable', 0xdead);
            make(0);
            copy(GL.ALL_ATTRIB_BITS);
            make(target);
            assert.deepEqual(get(GL.DEPTH_FUNC), [GL.GREATER]);
            assert.equal(call('glIsEnabled', GL.DEPTH_TEST), 0);
            assert.deepEqual(get(GL.MATRIX_MODE), [GL.PROJECTION]);
            assert.deepEqual(get(GL.ACTIVE_TEXTURE), [GL.TEXTURE0 + 1]);
            assert.deepEqual(get(GL.TEXTURE_BINDING_2D), [7]);
            const out = new Int32Array(bytes.buffer, bytes.byteOffset+512, 1);
            call('glGetTexParameteriv', tex, GL.TEXTURE_MIN_FILTER, 512);
            assert.equal(out[0], GL.NEAREST);
            call('glGetProgramivARB', vp, GL.PROGRAM_BINDING_ARB, 512);
            assert.equal(out[0], 23);
            for (const key of [GL.TEXTURE_2D, GL.LIGHTING, GL.BLEND])
            {
                assert.equal(call('glIsEnabled', key), 1);
            }
            assert.deepEqual(get(GL.VIEWPORT, 4), [7, 9, 100, 120]);
            assert.deepEqual(get(GL.SCISSOR_BOX, 4), [3, 5, 23, 45]);
            // Unlike glPopAttrib, WGL only changes the base record. Slots
            // explicitly assigned by the destination remain independent.
            for (const [index, box, enabled] of [[2, [1, 2, 3, 4], 1], [3, [3, 5, 23, 45], 0]])
            {
                call('glGetIntegeri_v', GL.SCISSOR_BOX, index, 512);
                assert.deepEqual([...new Int32Array(bytes.buffer, bytes.byteOffset+512, 4)], box);
                assert.equal(call('glIsEnabledi', GL.SCISSOR_TEST, index), enabled);
            }
            assert.deepEqual(get(GL.UNPACK_ALIGNMENT), [1]);
            assert.deepEqual(get(GL.ATTRIB_STACK_DEPTH), [1]);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            if (worker)
            {
            // The guest got model answers. Also check the played Rust objects.
                await call('wglSwapBuffers', hdc);
                assert.equal(played.length, 2);
                const [a, b] = played;
                assert.equal(b.glGetIntegerv(GL.DEPTH_FUNC)[0], GL.GREATER);
                assert.deepEqual([...b.glGetIntegerv(GL.SCISSOR_BOX)], [3, 5, 23, 45]);
                assert.deepEqual([...b.glGetIntegeri_v(GL.SCISSOR_BOX, 2)], [1, 2, 3, 4]);
                assert.equal(b.glGetIntegerv(GL.ACTIVE_TEXTURE)[0], GL.TEXTURE0 + 1);
                assert.equal(b.glIsEnabled(GL.TEXTURE_2D), 1);
                assert.equal(b.glGetIntegerv(GL.TEXTURE_BINDING_2D)[0], 7);
                assert.equal(b.glGetTexParameteriv(tex, GL.TEXTURE_MIN_FILTER)[0], GL.NEAREST);
                assert.equal(a.glGetTexParameteriv(tex, GL.TEXTURE_MIN_FILTER)[0], GL.LINEAR);
                assert.equal(b.glIsEnabled(GL.LIGHTING), 1);
                assert.equal(b.glGetIntegerv(GL.ATTRIB_STACK_DEPTH)[0], 1);
                assert.equal(a.glGetIntegerv(GL.ATTRIB_STACK_DEPTH)[0], 0);
                assert.equal(b.glGetError(), GL.NO_ERROR);
            }
            call('glPopAttrib');
            assert.deepEqual(get(GL.DEPTH_FUNC), [GL.LESS]);
            make(source);
            assert.equal(call('glGetError'), GL.INVALID_ENUM);
            assert.deepEqual(get(GL.DEPTH_FUNC), [GL.GREATER]);
            assert.equal(call('wglDeleteContext', target), 1);
            assert.equal(call('wglCopyContext', source, target, GL.ALL_ATTRIB_BITS), 0);
        }
    });

test('wglCopyContext snapshots outlive scratch and unattached contexts return CPU storage', ()=>{
    const memory = new WebAssembly.Memory({ initial: 512, maximum: 32768, shared: true });
    const blocks = new Set();
    let at = 131072;
    const run = { memory, place(size){
        const address = at;
        at += (size+15)&~15;
        assert.ok(at <= memory.buffer.byteLength);
        blocks.add(address);
        return address;
    }, give(address){ assert.ok(blocks.delete(address)); } };
    const fake = createFakeDevice();
    fake.device.queue = fake.queue;
    fake.device.removeEventListener = ()=>{};
    const root = createRustRoot({ run, gpuDevice: fake.device,
        backend: ()=>recordingBackend(fake) }, module, createDevice);
    for (const create of [()=>createGlContext(), ()=>root.CreateContext({})])
    {
        const a = create();
        a.attach({ width: 100, height: 80, doubleBuffered: true });
        a.glEnable(GL.DEPTH_TEST);
        a.glDepthFunc(GL.GREATER);
        a.glVertexAttrib4fARB(7, 0.25, 0.5, 0.75, 1);
        const snapshot = a.copyAttribs(GL.ALL_ATTRIB_BITS);
        a.glDepthFunc(GL.NEVER);
        a.copyAttribs(GL.DEPTH_BUFFER_BIT);
        const held = new Set(blocks);
        const b = create();
        b.pasteAttribs(snapshot);
        assert.equal(b.glGetIntegerv(GL.DEPTH_FUNC)[0], GL.GREATER);
        assert.deepEqual([...b.glGetVertexAttribfvARB(7, 0x8626)], [0.25, 0.5, 0.75, 1]);
        assert.equal(b.glGetIntegerv(GL.READ_BUFFER)[0], GL.BACK);
        assert.equal(b.glGetError(), GL.NO_ERROR);
        const c = create();
        c.pasteAttribs(b.copyAttribs(GL.DEPTH_BUFFER_BIT));
        assert.equal(c.glGetIntegerv(GL.DEPTH_FUNC)[0], GL.GREATER);
        b.destroy();
        c.destroy();
        assert.deepEqual(blocks, held);
        a.destroy();
    }
    root.close();
    assert.equal(blocks.size, 0);
});

test('wglCopyContext preserves names without creating missing textures or ARB programs', async t=>{
    const played = [];
    const clients = await libraries(t, undefined, [], { contextCount: 2,
        onPlayedContext(contextHere){ played.push(contextHere); } });
    for (const { call, bytes, worker } of clients)
    {
        const hdc = 0x900d;
        const source = call('wglGetCurrentContext');
        const target = call('wglCreateContext', hdc);
        const tex = GL.TEXTURE_2D;
        const vp = GL.VERTEX_PROGRAM_ARB;
        const out = new Int32Array(bytes.buffer, bytes.byteOffset+512, 1);
        call('glBindTexture', tex, 101);
        call('glBindProgramARB', vp, 203);
        assert.equal(call('wglCopyContext', source, target, GL.TEXTURE_BIT | GL.TRANSFORM_BIT), 1);
        assert.equal(call('wglMakeCurrent', hdc, target), 1);
        call('glGetIntegerv', GL.TEXTURE_BINDING_2D, 512);
        assert.equal(out[0], 101);
        assert.equal(call('glIsTexture', 101), 0);
        call('glGetProgramivARB', vp, GL.PROGRAM_BINDING_ARB, 512);
        assert.equal(out[0], 203);
        assert.equal(call('glIsProgramARB', 203), 0);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        if (worker)
        {
            await call('wglSwapBuffers', hdc);
            assert.equal(played[1].glGetIntegerv(GL.TEXTURE_BINDING_2D)[0], 101);
            assert.equal(played[1].glIsTexture(101), 0);
        }
        call('glGetTexParameteriv', tex, GL.TEXTURE_MIN_FILTER, 512);
        assert.equal(call('glGetError'), GL.INVALID_ENUM);
        call('glTexParameteri', tex, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        assert.equal(call('glGetError'), GL.INVALID_ENUM);
        call('glTexImage2D', tex, 0, GL.RGBA, 2, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, 1024);
        assert.equal(call('glGetError'), GL.INVALID_ENUM);
        call('glBindTexture', tex, 0);
        call('glGetIntegerv', GL.TEXTURE_BINDING_2D, 512);
        assert.equal(out[0], 0);
        call('glGetTexLevelParameteriv', tex, 0, GL.TEXTURE_WIDTH, 512);
        assert.equal(out[0], 0);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.equal(call('wglMakeCurrent', hdc, source), 1);
        assert.equal(call('wglDeleteContext', target), 1);
    }
});

test('wglShareLists gives textures one namespace and independent bindings across contexts',
    async t=>{
        const played = [];
        const clients = await libraries(t, undefined, [], { contextCount: 2,
            onPlayedContext(contextHere){ played.push(contextHere); } });
        for (const { call, bytes, worker } of clients)
        {
            const hdc = 0x900d;
            const source = call('wglGetCurrentContext');
            const target = call('wglCreateContext', hdc);
            const tex = GL.TEXTURE_2D;
            const out = new Int32Array(bytes.buffer, bytes.byteOffset+512, 1);
            const make = handle=>assert.equal(call('wglMakeCurrent', hdc, handle), 1);
            const get = (name, ...args)=>{
                out[0] = -1;
                call(name, ...args, 512);
                assert.equal(call('glGetError'), GL.NO_ERROR, name);
                return out[0];
            };
            const filter = ()=>get('glGetTexParameteriv', tex, GL.TEXTURE_MIN_FILTER);
            const width = ()=>get('glGetTexLevelParameteriv', tex, 0, GL.TEXTURE_WIDTH);
            const name = get('glGenTextures', 1);
            call('glBindTexture', tex, name);
            call('glTexParameteri', tex, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
            call('glTexParameteri', tex, GL.TEXTURE_MAX_LEVEL, 4);
            call('glTexImage2D', tex, 0, GL.RGBA, 4, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, 1024);
            assert.equal(width(), 4);
            assert.equal(call('wglShareLists', source, source), 0);
            assert.equal(call('wglShareLists', 0, target), 0);
            assert.equal(call('wglShareLists', source, target), 1);
            assert.equal(call('wglShareLists', target, source), 1);
            make(target);
            assert.equal(call('glIsTexture', name), 1);
            assert.equal(get('glGetIntegerv', GL.TEXTURE_BINDING_2D), 0);
            call('glBindTexture', tex, name);
            assert.equal(filter(), GL.NEAREST);
            assert.equal(get('glGetTexParameteriv', tex, GL.TEXTURE_MAX_LEVEL), 4);
            assert.equal(width(), 4);
            assert.notEqual(get('glGenTextures', 1), name);
            call('glTexParameteri', tex, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
            call('glTexImage2D', tex, 0, GL.RGBA, 2, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, 1024);
            make(source);
            assert.equal(filter(), GL.LINEAR);
            assert.equal(width(), 2);
            if (worker)
            {
                await call('wglSwapBuffers', hdc);
                assert.equal(played.length, 2);
                for (const contextHere of played)
                {
                    assert.equal(contextHere.glIsTexture(name), 1);
                    assert.equal(contextHere.glGetTexParameteriv(tex, GL.TEXTURE_MIN_FILTER)[0],
                        GL.LINEAR);
                    assert.equal(contextHere.glGetTexLevelParameteriv(tex, 0, GL.TEXTURE_WIDTH)[0],
                        2);
                }
            }
            // The helper owns the initial context. Delete the peer that last
            // defined the image and verify its data still belongs to the group.
            assert.equal(call('wglDeleteContext', target), 1);
            assert.equal(call('glIsTexture', name), 1);
            assert.equal(width(), 2);
            out[0] = name;
            call('glDeleteTextures', 1, 512);
            assert.equal(call('glIsTexture', name), 0);
            const empty = call('wglCreateContext', hdc);
            assert.equal(call('wglShareLists', empty, source), 0);
            assert.equal(call('wglDeleteContext', empty), 1);
        }
    });

test('wglShareLists keeps texture pages alive until the last unattached member leaves', ()=>{
    const memory = new WebAssembly.Memory({ initial: 512, maximum: 32768, shared: true });
    const blocks = new Set();
    let at = 131072;
    const run = { memory, place(size){
        const address = at;
        at += (size+15)&~15;
        assert.ok(at <= memory.buffer.byteLength);
        blocks.add(address);
        return address;
    }, give(address){ assert.ok(blocks.delete(address)); } };
    const fake = createFakeDevice();
    fake.device.queue = fake.queue;
    fake.device.removeEventListener = ()=>{};
    const root = createRustRoot({ run, gpuDevice: fake.device,
        backend: ()=>recordingBackend(fake) }, module, createDevice);
    const a = root.CreateContext({});
    const b = root.CreateContext({});
    const c = root.CreateContext({});
    a.attach({ width: 32, height: 32 });
    a.glBindTexture(GL.TEXTURE_2D, 301);
    a.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAX_LEVEL, 2);
    b.shareLists(a);
    c.shareLists(b);
    b.shareLists(c);
    assert.equal(a.shareGroup, c.shareGroup);
    a.destroy();
    assert.equal(c.glIsTexture(301), 1);
    b.destroy();
    assert.equal(c.glIsTexture(301), 1);
    c.destroy();
    root.close();
    assert.equal(blocks.size, 0);
});

test('wglShareLists publishes display lists at glEndList and retains them past creator deletion',
    async t=>{
        const played = [];
        const clients = await libraries(t, undefined, [], { contextCount: 2,
            onPlayedContext(contextHere){ played.push(contextHere); } });
        for (const { call, bytes, worker } of clients)
        {
            const hdc = 0x900d;
            const target = call('wglGetCurrentContext');
            const source = call('wglCreateContext', hdc);
            const make = handle=>assert.equal(call('wglMakeCurrent', hdc, handle), 1);
            const get = key=>{
                call('glGetIntegerv', key, 512);
                return new Int32Array(bytes.buffer, bytes.byteOffset+512, 1)[0];
            };
            call('glListBase', 37);
            make(source);
            call('glListBase', 42);
            const id = call('glGenLists', 2);
            assert.ok(id);
            call('glNewList', id, GL.COMPILE);
            call('glDepthFunc', GL.GREATER);
            call('glEndList');
            call('glNewList', id+1, GL.COMPILE);
            call('glCallList', id);
            call('glEndList');
            assert.equal(get(GL.DEPTH_FUNC), GL.LESS);
            assert.equal(call('wglShareLists', source, target), 1);
            make(target);
            assert.equal(call('glIsList', id), 1);
            assert.equal(call('glIsList', id+1), 1);
            assert.equal(get(GL.LIST_BASE), 37);
            call('glCallList', id+1);
            assert.equal(get(GL.DEPTH_FUNC), GL.GREATER);

            // A compiling list is private until it replaces the previous body.
            call('glNewList', id, GL.COMPILE);
            call('glDepthFunc', GL.EQUAL);
            make(source);
            assert.equal(get(GL.LIST_INDEX), 0);
            assert.equal(get(GL.LIST_BASE), 42);
            call('glCallList', id+1);
            assert.equal(get(GL.DEPTH_FUNC), GL.GREATER);
            make(target);
            assert.equal(get(GL.LIST_INDEX), id);
            call('glEndList');
            const reserved = call('glGenLists', 20);
            assert.ok(reserved > id+1);
            make(source);
            assert.equal(call('glIsList', reserved+19), 1);
            call('glCallList', id+1);
            assert.equal(get(GL.DEPTH_FUNC), GL.EQUAL);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            make(target);
            assert.equal(call('wglDeleteContext', source), 1);
            assert.equal(call('glIsList', id+1), 1);
            call('glCallList', id+1);
            assert.equal(get(GL.DEPTH_FUNC), GL.EQUAL);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            if (worker)
            {
                await call('wglSwapBuffers', hdc);
                assert.equal(played[0].glGetIntegerv(GL.DEPTH_FUNC)[0], GL.EQUAL);
                assert.equal(played[0].glGetIntegerv(GL.LIST_BASE)[0], 37);
                assert.ok(played[0].glIsList(id+1));
            }
            call('glDeleteLists', id, 2);
            call('glDeleteLists', reserved, 20);
            assert.equal(call('glIsList', id), 0);
            const unused = call('wglCreateContext', hdc);
            assert.equal(call('wglShareLists', unused, target), 0, 'previously held lists');
            assert.equal(call('wglDeleteContext', unused), 1);
        }
    });

test('wglShareLists releases published list packets with the last unbound context', ()=>{
    const memory = new WebAssembly.Memory({ initial: 512, maximum: 32768, shared: true });
    const blocks = new Set();
    let at = 131072;
    const run = { memory, place(size){
        const address = at;
        at += (size+15)&~15;
        assert.ok(at <= memory.buffer.byteLength);
        blocks.add(address);
        return address;
    }, give(address){ assert.ok(blocks.delete(address)); } };
    const fake = createFakeDevice();
    fake.device.queue = fake.queue;
    fake.device.removeEventListener = ()=>{};
    const root = createRustRoot({ run, gpuDevice: fake.device,
        backend: ()=>recordingBackend(fake) }, module, createDevice);
    const a = root.CreateContext({});
    const b = root.CreateContext({});
    b.shareLists(a);
    a.attach({ width: 32, height: 32 });
    const id = a.glGenLists(2);
    a.glNewList(id, GL.COMPILE);
    a.glDepthFunc(GL.ALWAYS);
    a.glEndList();
    a.glNewList(id+1, GL.COMPILE);
    a.glDepthFunc(GL.EQUAL);
    // Deleting a context with an unfinished body drops that body only.
    a.destroy();
    assert.ok(b.glIsList(id));
    b.glCallList(id);
    assert.equal(b.glGetIntegerv(GL.DEPTH_FUNC)[0], GL.ALWAYS);
    b.glCallList(id+1);
    assert.equal(b.glGetIntegerv(GL.DEPTH_FUNC)[0], GL.ALWAYS);
    b.destroy();
    root.close();
    assert.equal(blocks.size, 0);
});

test('wglShareLists buffers share bytes and names, not bindings, through owner deletion', async t=>{
    const played = [];
    const clients = await libraries(t, undefined, [], { contextCount: 2,
        onPlayedContext(contextHere){ played.push(contextHere); } });
    for (const { call, bytes, worker } of clients)
    {
        const hdc = 0x900d;
        const ab = GL.ARRAY_BUFFER;
        const target = call('wglGetCurrentContext');
        const source = call('wglCreateContext', hdc);
        const make = id=>assert.equal(call('wglMakeCurrent', hdc, id), 1);
        const names = new Uint32Array(bytes.buffer, bytes.byteOffset+0x2000, 4);
        const data = 0x3000;
        const out = 0x3100;
        const read = wanted=>{
            bytes.fill(0, out, out+wanted.length);
            call('glGetBufferSubData', ab, 0, wanted.length, out);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            assert.deepEqual([...bytes.slice(out, out+wanted.length)], wanted);
        };
        const initial = [101, 102, 103, 104];
        const changed = [101, 202, 203, 104];
        const replaced = [1, 2, 3, 4, 5, 6, 7];
        make(source);
        call('glGenBuffers', 2, 0x2000);
        const [id, reserved] = names;
        assert.deepEqual([id, reserved], [1, 2]);
        call('glBindBuffer', ab, id);
        bytes.set(initial, data);
        call('glBufferData', ab, initial.length, data, GL.STATIC_DRAW);
        assert.equal(call('wglShareLists', source, target), 1);
        make(target);
        assert.equal(call('glIsBuffer', id), 1);
        assert.equal(call('glIsBuffer', reserved), 0);
        call('glGetIntegerv', GL.ARRAY_BUFFER_BINDING, out);
        assert.equal(new Uint32Array(bytes.buffer, bytes.byteOffset+out, 1)[0], 0);
        call('glGenBuffers', 1, 0x2008);
        assert.equal(names[2], 3);
        call('glBindBuffer', ab, id);
        read(initial);
        bytes.set(changed, data);
        call('glBufferSubData', ab, 1, 2, data+1);
        make(source);
        read(changed);
        if (worker)
        {
            await call('wglSwapBuffers', hdc);
            assert.deepEqual([...played[1].bufferStore(id)], changed);
        }
        bytes.set(replaced, data);
        call('glBufferData', ab, replaced.length, data, GL.STREAM_DRAW);
        make(target);
        assert.equal(call('wglDeleteContext', source), 1);
        read(replaced);
        if (worker)
        {
            await call('wglSwapBuffers', hdc);
            assert.deepEqual([...played[0].bufferStore(id)], replaced);
        }
        call('glDeleteBuffers', 1, 0x2000);
        assert.equal(call('glIsBuffer', id), 0);
        call('glGenBuffers', 1, 0x200c);
        assert.equal(names[3], id);
        call('glBindBuffer', ab, id);
        call('glGetBufferParameteriv', ab, GL.BUFFER_SIZE, out);
        assert.equal(new Uint32Array(bytes.buffer, bytes.byteOffset+out, 1)[0], 0);
        assert.equal(call('glGetError'), GL.NO_ERROR);
    }
});

test('wglShareLists buffers respect reserved names and remember a used destination', async t=>{
    const clients = await libraries(t, undefined, [], { contextCount: 2 });
    for (const { call, bytes } of clients)
    {
        const hdc = 0x900d;
        const target = call('wglGetCurrentContext');
        const source = call('wglCreateContext', hdc);
        const names = new Uint32Array(bytes.buffer, bytes.byteOffset+0x2000, 4);
        call('glGenBuffers', 1, 0x2000);
        call('glDeleteBuffers', 1, 0x2000);
        call('glGenBuffers', 1, 0x2004);
        assert.deepEqual([...names.slice(0, 2)], [1, 2]);
        call('glBindBuffer', GL.ARRAY_BUFFER, names[1]);
        assert.equal(call('wglShareLists', source, target), 0);
        call('glDeleteBuffers', 1, 0x2004);
        assert.equal(call('glIsBuffer', names[1]), 0);
        assert.equal(call('wglShareLists', source, target), 0);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.equal(call('wglDeleteContext', source), 1);
    }
});

test('wglShareLists buffers inherit a fresh namespace before source attachment', async t=>{
    const clients = await libraries(t, undefined, [], { contextCount: 2 });
    for (const { call, bytes } of clients)
    {
        const hdc = 0x900d;
        const target = call('wglGetCurrentContext');
        const source = call('wglCreateContext', hdc);
        const names = new Uint32Array(bytes.buffer, bytes.byteOffset+0x2000, 2);
        call('glGenBuffers', 2, 0x2000);
        assert.equal(call('wglShareLists', source, target), 1);
        call('glCreateBuffers', 1, 0x2004);
        assert.equal(names[1], 1);
        assert.equal(call('wglMakeCurrent', hdc, source), 1);
        assert.equal(call('glIsBuffer', 1), 1);
        call('glDeleteBuffers', 1, 0x2004);
        assert.equal(call('wglMakeCurrent', hdc, target), 1);
        assert.equal(call('glIsBuffer', 1), 0);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.equal(call('wglDeleteContext', source), 1);
    }
});


test('wglShareLists buffers leave a peer binding unresolved until name reuse', async t=>{
    const clients = await libraries(t, undefined, [], { contextCount: 2 });
    for (const { call, bytes } of clients)
    {
        const hdc = 0x900d;
        const ab = GL.ARRAY_BUFFER;
        const target = call('wglGetCurrentContext');
        const source = call('wglCreateContext', hdc);
        const names = new Uint32Array(bytes.buffer, bytes.byteOffset+0x2000, 3);
        assert.equal(call('wglMakeCurrent', hdc, source), 1);
        call('glCreateBuffers', 1, 0x2000);
        const id = names[0];
        call('glBindBuffer', ab, id);
        call('glBufferData', ab, 12, 0, GL.STATIC_DRAW);
        assert.equal(call('wglShareLists', source, target), 1);
        assert.equal(call('wglMakeCurrent', hdc, target), 1);
        call('glBindBuffer', ab, id);
        assert.equal(call('wglMakeCurrent', hdc, source), 1);
        call('glDeleteBuffers', 1, 0x2000);
        assert.equal(call('wglMakeCurrent', hdc, target), 1);
        assert.equal(call('glIsBuffer', id), 0);
        call('glGetIntegerv', GL.ARRAY_BUFFER_BINDING, 0x2004);
        assert.equal(names[1], id);
        call('glGetBufferParameteriv', ab, GL.BUFFER_SIZE, 0x2008);
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        call('glBufferData', ab, 8, 0, GL.STATIC_DRAW);
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        assert.equal(call('wglMakeCurrent', hdc, source), 1);
        call('glGenBuffers', 1, 0x2008);
        assert.equal(names[2], id);
        call('glBindBuffer', ab, id);
        call('glBufferData', ab, 28, 0, GL.STATIC_DRAW);
        assert.equal(call('wglMakeCurrent', hdc, target), 1);
        call('glGetBufferParameteriv', ab, GL.BUFFER_SIZE, 0x2008);
        assert.equal(names[2], 28);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.equal(call('wglDeleteContext', source), 1);
    }
});

test('wglShareLists buffers preserve a mapping after deleting its owner', async t=>{
    const releases = [[], [], []];
    const clients = await libraries(t, undefined, releases.map(row=>at=>row.push(at)),
        { contextCount: 2 });
    for (const [index, { call, bytes }] of clients.entries())
    {
        const hdc = 0x900d;
        const ab = GL.ARRAY_BUFFER;
        const target = call('wglGetCurrentContext');
        const source = call('wglCreateContext', hdc);
        assert.equal(call('wglMakeCurrent', hdc, source), 1);
        call('glBindBuffer', ab, 72);
        bytes.set([19, 20, 21, 22], 0x2000);
        call('glBufferData', ab, 4, 0x2000, GL.DYNAMIC_DRAW);
        const at = call('glMapBufferARB', ab, GL.READ_WRITE);
        assert.ok(at > 0);
        assert.equal(call('wglShareLists', source, target), 1);
        assert.equal(call('wglMakeCurrent', hdc, target), 1);
        call('glBindBuffer', ab, 72);
        assert.equal(call('wglDeleteContext', source), 1);
        assert.equal(releases[index].length, 0);
        call('glGetBufferPointervARB', ab, GL.BUFFER_MAP_POINTER, 0x2000);
        assert.equal(new Uint32Array(bytes.buffer, bytes.byteOffset+0x2000, 1)[0], at);
        bytes.set([91, 92], at+1);
        assert.equal(call('glUnmapBufferARB', ab), 1);
        assert.equal(releases[index].length, 1);
        call('glGetBufferSubData', ab, 0, 4, 0x3000);
        assert.deepEqual([...bytes.slice(0x3000, 0x3004)], [19, 91, 92, 22]);
        assert.equal(call('glGetError'), GL.NO_ERROR);
    }
});


// Run the optional Rust recording model as well as JS, direct Rust and
// the normal JS model paired with the Rust worker.
async function sharedBufferClients(t){
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const clients = await libraries(t, undefined, [], { contextCount: 2 });
    clients.push(library(t, rustPlayer, undefined, shared, undefined, {
        contextCount: 2, rustModel(){},
    }));
    return clients;
}

test('wglShareLists buffers carry wide query results without changing peer bindings', async t=>{
    for (const { call, bytes } of await sharedBufferClients(t))
    {
        const hdc = 0x900d;
        const id = 71;
        const out = 0x3000;
        const view = new DataView(bytes.buffer, bytes.byteOffset);
        const dst = call('wglGetCurrentContext');
        const src = call('wglCreateContext', hdc);
        const make = ctx=>assert.equal(call('wglMakeCurrent', hdc, ctx), 1);
        make(src);
        call('glBindBuffer', GL.ARRAY_BUFFER, id);
        bytes.fill(0xcc, out, out+32);
        call('glBufferData', GL.ARRAY_BUFFER, 32, out, GL.DYNAMIC_READ);
        assert.equal(call('wglShareLists', src, dst), 1);
        make(dst);
        call('glGenQueries', 1, out);
        call('glQueryCounter', 1, Q.TIMESTAMP);
        await call('glGetQueryObjectui64v', 1, Q.QUERY_RESULT, out);
        const value = view.getBigUint64(out, true);
        assert.ok(value > 0n);
        call('glBindBuffer', GL.QUERY_BUFFER, id);
        await call('glGetQueryObjectui64v', 1, Q.QUERY_RESULT, 1);
        await call('glGetQueryBufferObjectui64v', 1, id, Q.QUERY_RESULT_AVAILABLE, 16);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        make(src);
        call('glGetIntegerv', GL.QUERY_BUFFER_BINDING, out);
        assert.equal(view.getUint32(out, true), 0);
        await call('glGetBufferSubData', GL.ARRAY_BUFFER, 0, 32, out);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.equal(view.getUint8(out), 0xcc);
        assert.equal(view.getBigUint64(out+1, true), value);
        assert.equal(view.getUint8(out+9), 0xcc);
        assert.equal(view.getBigUint64(out+16, true), 1n);
        assert.equal(view.getUint8(out+24), 0xcc);
        make(dst);
        assert.equal(call('wglDeleteContext', src), 1);
    }
});

test('wglShareLists buffers keep transform feedback and vertex binding state local', async t=>{
    for (const { call, bytes } of await sharedBufferClients(t))
    {
        const hdc = 0x900d;
        const target = GL.TRANSFORM_FEEDBACK_BUFFER;
        const id = 71;
        const out = 0x3000;
        const view = new DataView(bytes.buffer, bytes.byteOffset);
        const dst = call('wglGetCurrentContext');
        const src = call('wglCreateContext', hdc);
        const make = ctx=>assert.equal(call('wglMakeCurrent', hdc, ctx), 1);
        const active = ()=>{
            call('glGetIntegerv', GL.TRANSFORM_FEEDBACK_ACTIVE, out);
            return view.getUint32(out, true);
        };
        const read = (key, k)=>{
            call('glGetIntegeri_v', key, k, out);
            return view.getUint32(out, true);
        };
        make(src);
        call('glBindBuffer', GL.ARRAY_BUFFER, id);
        call('glBufferData', GL.ARRAY_BUFFER, 256, 0, GL.STREAM_DRAW);
        assert.equal(call('wglShareLists', src, dst), 1);
        const program = call('glCreateProgram');
        const vs = call('glCreateShader', GL.VERTEX_SHADER);
        new Uint32Array(bytes.buffer, bytes.byteOffset+4096, 2).set([4200, 4500]);
        const put = (at, text)=>bytes.set(new TextEncoder().encode(text+'\0'), at);
        put(4200, '#version 330\nin vec4 pos; out float x; void main(){gl_Position=pos;x=pos.x;}');
        put(4500, 'x');
        call('glShaderSource', vs, 1, 4096, 0);
        call('glCompileShader', vs);
        call('glAttachShader', program, vs);
        call('glTransformFeedbackVaryings', program, 1, 4100, GL.SEPARATE_ATTRIBS);
        call('glLinkProgram', program);
        call('glGetProgramiv', program, GL.LINK_STATUS, out);
        assert.equal(view.getUint32(out, true), 1);
        call('glUseProgram', program);
        call('glBindBufferBase', target, 0, id);
        call('glBeginTransformFeedback', GL.POINTS);
        assert.equal(active(), 1);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        make(dst);
        assert.equal(active(), 0);
        assert.equal(read(GL.TRANSFORM_FEEDBACK_BUFFER_BINDING, 0), 0);
        call('glBindBufferBase', target, 1, id);
        assert.equal(read(GL.TRANSFORM_FEEDBACK_BUFFER_BINDING, 1), id);
        new Uint32Array(bytes.buffer, bytes.byteOffset+512, 3).set([id, 4, 16]);
        call('glBindVertexBuffers', 2, 1, 512, 516, 520);
        assert.equal(read(0x8f4f, 2), id);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        make(src);
        assert.equal(active(), 1);
        assert.equal(read(GL.TRANSFORM_FEEDBACK_BUFFER_BINDING, 0), id);
        assert.equal(read(GL.TRANSFORM_FEEDBACK_BUFFER_BINDING, 1), 0);
        assert.equal(read(0x8f4f, 2), 0);
        call('glBindBufferBase', target, 0, 0);
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        call('glEndTransformFeedback');
        assert.equal(active(), 0);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        make(dst);
        assert.equal(call('wglDeleteContext', src), 1);
        assert.equal(read(GL.TRANSFORM_FEEDBACK_BUFFER_BINDING, 1), id);
        assert.equal(read(0x8f4f, 2), id);
        assert.equal(call('glGetError'), GL.NO_ERROR);
    }
});

function sharedShaderFixture({ call, bytes }){
    const hdc = 0x900d;
    const target = call('wglGetCurrentContext');
    const source = call('wglCreateContext', hdc);
    const make = ctx=>assert.equal(call('wglMakeCurrent', hdc, ctx), 1);
    const join = ()=>assert.equal(call('wglShareLists', source, target), 1);
    const out = 0x3100;
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset+out, 4);
    const string = text=>{
        bytes.set(new TextEncoder().encode(text+'\0'), 4200);
        return 4200;
    };
    const get = (name, ...args)=>{
        words[0] = 0xdeadbeef;
        call(name, ...args, out);
        assert.equal(call('glGetError'), GL.NO_ERROR, name);
        return words[0];
    };
    const compile = (id, body, expected = 1)=>{
        new Uint32Array(bytes.buffer, bytes.byteOffset+4096, 1)[0] = string(body);
        call('glShaderSource', id, 1, 4096, 0);
        call('glCompileShader', id);
        assert.equal(get('glGetShaderiv', id, GL.COMPILE_STATUS), expected);
    };
    const link = (program, expected = 1)=>{
        call('glLinkProgram', program);
        assert.equal(get('glGetProgramiv', program, GL.LINK_STATUS), expected);
    };
    const create = (separable = false)=>{
        const program = call('glCreateProgram');
        const vertex = call('glCreateShader', GL.VERTEX_SHADER);
        const fragment = call('glCreateShader', GL.FRAGMENT_SHADER);
        compile(vertex, 'void main(){gl_Position=gl_Vertex;}');
        compile(fragment, 'uniform vec4 tint;void main(){gl_FragColor=tint;}');
        call('glAttachShader', program, vertex);
        call('glAttachShader', program, fragment);
        if (separable)
        {
            call('glProgramParameteri', program, 0x8258, 1);
        }
        link(program);
        return { program, vertex, fragment };
    };
    make(source);
    return { hdc, source, target, make, join, out, words, string, get, compile, link, create };
}

test('wglShareLists shared GLSL retains deleted shaders while another context uses the program',
    async t=>{
        for (const client of await sharedBufferClients(t))
        {
            const { call } = client;
            const { source, target, make, join, create, get, words, string } =
            sharedShaderFixture(client);
            const { program, vertex, fragment } = create();
            call('glUseProgram', program);
            const tint = call('glGetUniformLocation', program, string('tint'));
            call('glUniform4f', tint, 0x3f800000, 0, 0, 0x3f800000);
            call('glDeleteShader', vertex);
            join();
            make(target);
            assert.equal(call('glIsProgram', program), 1);
            assert.equal(call('glIsShader', vertex), 1);
            assert.equal(get('glGetShaderiv', vertex, GL.DELETE_STATUS), 1);
            assert.equal(get('glGetProgramiv', program, GL.ATTACHED_SHADERS), 2);
            assert.equal(get('glGetIntegerv', GL.CURRENT_PROGRAM), 0);
            assert.equal(call('glGetUniformLocation', program, string('tint')), tint);
            get('glGetUniformfv', program, tint);
            assert.deepEqual([...words], [0x3f800000, 0, 0, 0x3f800000]);
            call('glUseProgram', program);
            call('glUniform4f', tint, 0, 0x3f800000, 0, 0x3f800000);
            call('glDeleteShader', fragment);
            call('glDeleteProgram', program);
            call('glUseProgram', 0);
            assert.equal(call('glIsProgram', program), 1);
            assert.equal(get('glGetProgramiv', program, GL.DELETE_STATUS), 1);
            make(source);
            get('glGetUniformfv', program, tint);
            assert.deepEqual([...words], [0, 0x3f800000, 0, 0x3f800000]);
            make(target);
            assert.equal(call('wglDeleteContext', source), 1);
            assert.equal(call('glIsProgram', program), 0);
            assert.equal(call('glIsShader', vertex), 0);
            assert.equal(call('glIsShader', fragment), 0);
            assert.equal(call('glCreateProgram'), program);
            assert.equal(call('glGetError'), GL.NO_ERROR);
        }
    });

test('wglShareLists shared GLSL recompiles in a peer and survives owner deletion', async t=>{
    for (const client of await sharedBufferClients(t))
    {
        const { call } = client;
        const { source, target, make, join, create, compile, link, get, string } =
            sharedShaderFixture(client);
        join();
        const { program, fragment } = create();
        make(target);
        call('glUseProgram', program);
        assert.equal(get('glGetIntegerv', GL.CURRENT_PROGRAM), program);
        make(source);
        compile(fragment, 'void main(){', 0);
        link(program, 0);
        make(target);
        assert.equal(get('glGetProgramiv', program, GL.LINK_STATUS), 0);
        assert.equal(get('glGetIntegerv', GL.CURRENT_PROGRAM), program);
        make(source);
        compile(fragment, 'uniform float alpha;void main(){gl_FragColor=vec4(0.,1.,0.,alpha);}');
        link(program);
        make(target);
        assert.equal(call('wglDeleteContext', source), 1);
        const at = call('glGetUniformLocation', program, string('alpha'));
        assert.ok(at >= 0);
        call('glUniform1f', at, 0x3f000000);
        assert.equal(get('glGetUniformfv', program, at), 0x3f000000);
        call('glUseProgram', 0);
        call('glDeleteProgram', program);
        assert.equal(call('glIsProgram', program), 0);
    }
});

test('wglShareLists shared GLSL creation marks a destination used even after deletion', async t=>{
    for (const client of await sharedBufferClients(t))
    {
        const { call } = client;
        const { source, target, make } = sharedShaderFixture(client);
        make(target);
        const shader = call('glCreateShader', GL.VERTEX_SHADER);
        assert.equal(call('wglShareLists', source, target), 0);
        call('glDeleteShader', shader);
        assert.equal(call('wglShareLists', source, target), 0);
        assert.equal(call('wglDeleteContext', source), 1);
        assert.equal(call('glGetError'), GL.NO_ERROR);
    }
});


test('wglShareLists shared GLSL pipeline stages retain a deleted executable across name reuse',
    async t=>{
        for (const client of await sharedBufferClients(t))
        {
            const { call } = client;
            const { source, target, make, join, create, get, out, link, compile } =
            sharedShaderFixture(client);
            const { program, vertex, fragment } = create(true);
            call('glDeleteShader', vertex);
            join();
            make(target);
            call('glCreateProgramPipelines', 1, out);
            call('glBindProgramPipeline', 1);
            call('glUseProgramStages', 1, 3, program);
            call('glActiveShaderProgram', 1, program);
            const stage = key=>get('glGetProgramPipelineiv', 1, key);
            assert.equal(stage(GL.VERTEX_SHADER), program);
            assert.equal(stage(GL.FRAGMENT_SHADER), program);
            assert.equal(stage(GL.ACTIVE_PROGRAM), program);
            make(source);
            assert.equal(call('glIsProgramPipeline', 1), 0);
            compile(fragment, 'void main(){gl_FragColor=vec4(0.,1.,0.,1.);}');
            link(program);
            call('glDeleteShader', fragment);
            call('glDeleteProgram', program);
            assert.equal(call('glIsProgram', program), 0);
            assert.equal(call('glIsShader', vertex), 0);
            assert.equal(call('glIsShader', fragment), 0);
            assert.equal(call('glCreateProgram'), program);
            make(target);
            assert.equal(call('wglDeleteContext', source), 1);
            assert.equal(stage(GL.VERTEX_SHADER), program);
            assert.equal(stage(GL.FRAGMENT_SHADER), program);
            assert.equal(stage(GL.ACTIVE_PROGRAM), program);
            assert.equal(get('glGetProgramiv', program, GL.LINK_STATUS), 0);
            call('glUseProgramStages', 1, 3, 0);
            call('glActiveShaderProgram', 1, 0);
            assert.equal(stage(GL.VERTEX_SHADER), 0);
            assert.equal(stage(GL.FRAGMENT_SHADER), 0);
            assert.equal(stage(GL.ACTIVE_PROGRAM), 0);
            call('glDeleteProgram', program);
            assert.equal(call('glGetError'), GL.NO_ERROR);
        }
    });

test('wglShareLists shared GLSL detaches a shader only after both programs let go', async t=>{
    for (const client of await sharedBufferClients(t))
    {
        const { call } = client;
        const { source, target, make, join, create, get } = sharedShaderFixture(client);
        const { program, fragment } = create();
        join();
        make(target);
        const second = call('glCreateProgram');
        assert.notEqual(program, second);
        call('glAttachShader', second, fragment);
        call('glDeleteShader', fragment);
        make(source);
        call('glDeleteProgram', program);
        assert.equal(call('glIsShader', fragment), 1);
        assert.equal(get('glGetShaderiv', fragment, GL.DELETE_STATUS), 1);
        call('glAttachShader', second, fragment);
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        make(target);
        assert.equal(call('wglDeleteContext', source), 1);
        call('glDetachShader', second, fragment);
        assert.equal(call('glIsShader', fragment), 0);
        assert.equal(get('glGetProgramiv', second, GL.ATTACHED_SHADERS), 0);
    }
});


test('guest attribute overloads write the same queried bytes as the independent JS path', async t=>{
    const route = t.mock.method(globalThis, 'fetch', async request=>{
        assert.equal(request.href, url.href);
        return new Response(readFileSync(url), { headers: { 'Content-Type': 'application/wasm' } });
    });
    const { directRoot } = await import('../src/layers/graphics/opengl-core/live/direct.mjs');
    route.mock.restore();
    const js = library(t);
    const rust = library(t, directRoot);
    const at = 4093;
    const out = 0x3000;
    const kinds = { b: Int8Array, ub: Uint8Array, s: Int16Array, us: Uint16Array,
        i: Int32Array, ui: Uint32Array, f: Float32Array, d: Float64Array };
    const queries = { Color: GL.CURRENT_COLOR, Normal: GL.CURRENT_NORMAL,
        SecondaryColor: GL.CURRENT_SECONDARY_COLOR,
        TexCoord: GL.CURRENT_TEXTURE_COORDS, MultiTexCoord: GL.CURRENT_TEXTURE_COORDS };
    let tested = 0;
    for (const name of js.names)
    {
        const match = attributeForm.exec(name);
        if (!match)
        {
            continue;
        }
        const [, family, n, type, vector] = match;
        const unit = GL.TEXTURE0 + (family === 'MultiTexCoord' ? 1 : 0);
        for (const sequence of [[-71, 23, 41, 5], [2, -49, -77, 102]])
        {
            const src = sequence.slice(0, +n).map(v=>type === 'f' || type === 'd' ? v/123 : v);
            const data = new kinds[type](src);
            const raw = new Uint8Array(data.buffer);
            const scalars = type === 'f' || type === 'd' ? new Uint32Array(data.buffer) : data;
            const args = [...unit === GL.TEXTURE0 ? [] : [unit], ...vector ? [at] : scalars];
            for (const lib of [js, rust])
            {
                lib.call('glActiveTextureARB', unit);
                lib.bytes.set(raw, at);
                lib.call(name, ...args);
                assert.equal(lib.call('glGetError'), 0, name);
            }
            for (const getter of ['glGetBooleanv', 'glGetIntegerv', 'glGetFloatv', 'glGetDoublev'])
            {
                for (const lib of [js, rust])
                {
                    lib.bytes.fill(0xcc, out, out+40);
                    lib.call(getter, queries[family], out);
                    assert.equal(lib.call('glGetError'), 0, getter);
                }
                assert.deepEqual(rust.bytes.slice(out, out+40), js.bytes.slice(out, out+40),
                    name + ' ' + getter);
            }
        }
        tested++;
    }
    t.diagnostic(tested + ' guest entry points, two inputs and four getters each');
    assert.equal(tested, inventory().filter(row=>row.attributeQueryCase).length);
    assert.ok(tested >= 170);
});

test('native array and element draws alternate without rewriting streamed indices', ()=>{
    const { play, target, fake, indices } = sink(undefined, true);
    const binds = 'glBindBuffer';
    const array = GL.ARRAY_BUFFER;
    const element = GL.ELEMENT_ARRAY_BUFFER;
    const tri = GL.TRIANGLES;
    const data = (to, ...words)=>record('glBufferData', to, words.length*4, 4096,
        GL.STATIC_DRAW, ...words);
    assert.equal(play(0, record(binds, array, 1),
        data(array, ...floats(0, 0, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0)),
        record('glVertexPointer', 3, GL.FLOAT, 0, 0),
        record('glEnableClientState', GL.VERTEX_ARRAY),
        record(binds, element, 2), data(element, 0, 0x00020001, 3),
        record('glDrawArrays', tri, 1, 3),
        record('glDrawRangeElements', tri, 0, 3, 3, GL.UNSIGNED_SHORT, 2),
        record('glDrawRangeElementsEXT', tri, 0, 3, 3, GL.UNSIGNED_SHORT, 2),
        record('glDrawElements', tri, 3, GL.UNSIGNED_INT, 0),
        record(binds, element, 0), triangle, record(1005)), 13);
    assert.deepEqual(fake.of('draw').map(d=>d.args), [[3, 1, 1]]);
    assert.deepEqual(fake.of('drawIndexed').map(d=>d.args),
        [[3, 1, 1], [3, 1, 1], [3, 1, 0], [3, 1, 0]]);
    const sets = fake.of('setIndexBuffer');
    assert.deepEqual(sets.map(d=>d.format), ['uint16', 'uint32', 'uint32']);
    assert.equal(sets[0].buffer, sets[1].buffer);
    assert.notEqual(sets[0].buffer, sets[2].buffer);
    assert.deepEqual([...indices.slice(0, 3)], [0, 1, 2]);
    assert.equal(fake.of('writeBuffer').filter(w=>w.buffer === sets[2].buffer).length, 1);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('draws widen packed indices in order and fetch only the requested guest bytes', ()=>{
    const bytes = new Uint8Array(0x4000);
    const copied = [];
    const { play, target, indices } = sink({ snapshot(address, length, into, at){
        copied.push([address, length]);
        into.set(bytes.subarray(address, address+length), at);
    } }, true, true);
    const tri = GL.TRIANGLES;
    const u8 = GL.UNSIGNED_BYTE;
    const u16 = GL.UNSIGNED_SHORT;
    assert.equal(play(0, record('glDrawRangeElements', tri, 0, 255, 3, u8, 1, 0x55ff8000),
        record('glDrawElements', tri, 3, u16, 2, 0x1234ffff, 0x01238000)), 2);
    bytes.set([42, 3, 255, 0, 1, 254], 301);
    assert.equal(play(4, record('glDrawRangeElementsEXT', tri, 0, 65535, 3, u16, 301)), 1);
    assert.equal(play(4, record('glDrawElements', tri, 3, u8, 301)), 1);
    assert.deepEqual(copied, [[301, 6], [301, 3]]);
    assert.deepEqual([...indices.slice(0, 12)],
        [0, 128, 255, 65535, 0x1234, 32768, 0x032a, 255, 0xfe01, 42, 3, 255]);
    assert.ok(play(0, record('glDrawElements', tri, 3, u16, 31, 0)) < 0);
    target.close();
});

test('draw errors leave the stream intact and line/point pipelines are independent', ()=>{
    const { play, state, wasm, draws, events } = context();
    const glError = ()=>wasm.error(state.byteOffset, 0, 1);
    assert.equal(play(record('glDrawRangeElements', 4, 9, 3, 1, GL.UNSIGNED_INT, 0)), 1);
    assert.equal(glError(), GL.INVALID_VALUE);
    assert.equal(play(record('glDrawArrays', 4, -1, 3)), 1);
    assert.equal(glError(), GL.INVALID_VALUE);
    assert.equal(play(record('glDrawElements', 4, 3, GL.FLOAT, 0)), 1);
    assert.equal(glError(), GL.INVALID_ENUM);
    assert.equal(play(record('glDrawArrays', 4, 0, 0)), 1);
    assert.deepEqual(events, []);
    assert.equal(play(record('glDrawArrays', 0, 15, 1), record('glDrawArrays', 1, 4, 2),
        record('glDrawArrays', 4, 0, 3), triangle), 4);
    assert.equal(new Set(draws.map(d=>d[0] & 65535)).size, 3);
    assert.equal(draws[3][3], 0);
    assert.equal(glError(), GL.NO_ERROR);
});

test('batched streaming indices upload only the consumed suffix and survive pass changes', ()=>{
    const { wasm, memory, events, writes } = context();
    const plan = 20 << 20;
    const packet = new Uint32Array(memory.buffer, 19 << 20, 48);
    wasm.encoder_init(plan, true);
    wasm.layout(plan, 1, 0, 64);
    packet[0] = 1;
    const draw = (first, count, fresh = false)=>{
        packet[3] = first;
        packet[4] = count;
        return wasm.encode(plan, packet.byteOffset, 1, fresh);
    };
    assert.equal(wasm.stage_indices(plan, 3), 1);
    assert.equal(draw(0, 3, true), 1);
    assert.equal(wasm.stage_indices(plan, 12), 1);
    assert.equal(draw(6, 3, true), 1);
    assert.equal(draw(0, 3), 1);
    assert.equal(events.filter(op=>op === 26).length, 3);
    assert.deepEqual(writes, []);
    wasm.submit(plan, false);
    assert.deepEqual(writes, [[0, 36]]);
    assert.equal(draw(3, 3), 1);
    wasm.submit(plan, false);
    assert.deepEqual(writes, [[0, 36]]);
    assert.equal(draw(9, 3), 1);
    wasm.submit(plan, true);
    assert.deepEqual(writes, [[0, 36], [36, 12]]);
    assert.equal(wasm.stage_indices(plan, 3), 1);
    assert.equal(draw(0, 3), 1);
    wasm.submit(plan, false);
    assert.deepEqual(writes, [[0, 36], [36, 12], [0, 12]]);
    assert.equal(wasm.stage_indices(plan, 2097153), 0);
    assert.equal(draw(2097151, 3), 0);
    assert.equal(draw(0xffffffff, 3), 0);
    wasm.submit(plan, true);
    assert.equal(writes.length, 3);
});

test('indices new since a draw are appended past what it reads, before their own is encoded', ()=>{
    const { wasm, memory, events, writes } = context();
    const plan = 20 << 20;
    const packet = new Uint32Array(memory.buffer, 19 << 20, 48);
    wasm.encoder_init(plan, false);
    wasm.layout(plan, 1, 0, 64);
    packet[0] = 1;
    for (const [first, all] of [[0, 3], [3, 6], [6, 9]])
    {
        assert.equal(wasm.stage_indices(plan, all), 1);
        [packet[3], packet[4]] = [first, 3];
        assert.equal(wasm.encode(plan, packet.byteOffset, 1, first === 0), 1);
    }
    assert.deepEqual(writes, [[0, 12], [12, 12], [24, 12]]);
    const order = events.filter((/** @type {number} */ op)=>op === 26 || op === 27);
    assert.deepEqual(order, [27, 26, 27, 26, 27, 26], 'each before its own draw, in one pass');
});

test('Safari index validation sees data before encoding, even for later lists', ()=>{
    const { play, target, fake, state, indices } = sink(undefined, true);
    const ptr = record('glVertexPointer', 3, GL.FLOAT, 0, 0);
    const on = record('glEnableClientState', GL.VERTEX_ARRAY);
    const verts = record('glBufferData', GL.ARRAY_BUFFER, 36, 0, GL.STATIC_DRAW);
    assert.equal(play(0, record('glBindBuffer', GL.ARRAY_BUFFER, 1), verts, ptr, on,
        triangle), 5);
    assert.equal(play(0, triangle), 1);
    assert.equal(play(0, record(1005)), 1);
    assert.deepEqual([...indices.slice(0, 6)], [0, 1, 2, 0, 1, 2]);
    assert.equal(fake.count('submit'), 1);
    const order = fake.calls.filter(({ op, buffer })=>op === 'drawIndexed'
        || op === 'writeBuffer' && buffer.descriptor.usage & 0x10);
    assert.deepEqual(order.map(({ op })=>op), ['writeBuffer', 'drawIndexed', 'writeBuffer',
        'drawIndexed']);
    assert.equal(fake.count('drawIndexed'), 2);
    assert.equal(state[5051], 6);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('a store is made on the GPU at its first use, and one written in part shows nothing old', ()=>{
    const { play, target, fake } = sink(undefined, true);
    const to = GL.ARRAY_BUFFER;
    const sized = size=>record('glBufferData', to, size, 0, GL.STREAM_DRAW);
    const given = (size, value)=>record('glBufferData', to, size, 0x1000, GL.STREAM_DRAW,
        ...Array(size / 4).fill(value));
    const part = (at, size, value)=>record('glBufferSubData', to, at, size, 0x1000,
        ...Array(size / 4).fill(value));
    const made = ()=>fake.calls.filter(call=>(call.createBuffer?.descriptor ?? call.descriptor)
        ?.usage === 60).length;
    play(0, record('glBindBuffer', to, 1), record('glVertexPointer', 3, GL.FLOAT, 0, 0),
        record('glEnableClientState', GL.VERTEX_ARRAY));
    play(0, ...[64, 8192, 0, 36, 4096, 36].map(sized));
    assert.equal(made(), 0, 'sizes alone make none');
    /** What the draw reads, as the queue has it. */
    const drawn = ()=>{
        play(0, triangle, record(1005));
        const { buffer } = fake.of('setVertexBuffer').at(-1);
        return [...new Uint32Array(buffer.bytes.buffer, buffer.bytes.byteOffset, 9)];
    };
    play(0, part(0, 36, 7));
    assert.deepEqual([drawn(), made()], [Array(9).fill(7), 1]);
    // Let go of and sent, it is the spare of the next that is written whole at once.
    play(0, sized(36), part(0, 36, 8));
    assert.deepEqual(drawn(), Array(9).fill(8));
    const before = made();
    for (let k = 9; k < 20; k++)
    {
        play(0, sized(36), part(0, 36, k));
        assert.deepEqual(drawn(), Array(9).fill(k));
    }
    assert.equal(made(), before, 'the spares do');
    // Written in part, or drawn with nothing in it, it is a new one.
    play(0, sized(36), part(12, 12, 5));
    assert.deepEqual(drawn(), [0, 0, 0, 5, 5, 5, 0, 0, 0]);
    play(0, sized(36));
    assert.deepEqual(drawn(), Array(9).fill(0));
    play(0, given(36, 3));
    assert.deepEqual(drawn(), Array(9).fill(3));
    assert.deepEqual(fake.errors, []);
    target.close();
});

/**
 * What each draw of a run reads of its buffer as its submit comes, beside what was there at its
 * call: `expect` is told of a draw as it is made, `check` compares those sent since.
 */
function readingDraws(fake){
    const due = [];
    let seen = 0;
    const counts = { submits: 0, draws: 0 };
    const check = ()=>{
        let vertices = null;
        let elements = null;
        let format = '';
        for (; seen < fake.calls.length; seen++)
        {
            const call = fake.calls[seen];
            if (call.op === 'beginRenderPass')
            {
                vertices = elements = null;
            }
            else if (call.op === 'setVertexBuffer' && call.slot === 0)
            {
                vertices = call;
            }
            else if (call.op === 'setIndexBuffer')
            {
                ({ buffer: elements, format } = call);
            }
            else if (call.op === 'draw' || call.op === 'drawIndexed')
            {
                const { stride, points, what } = due.shift();
                const [count, , first] = call.args;
                const { bytes } = vertices.buffer;
                const words = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
                const list = call.op === 'draw' ? null : new (format === 'uint16' ? Uint16Array
                    : Uint32Array)(elements.bytes.buffer, elements.bytes.byteOffset);
                assert.equal(count, points.length, what);
                points.forEach((point, k)=>{
                    const at = vertices.offset + stride * (list ? list[first + k] : first + k);
                    point.forEach((value, c)=>value === null
                        || assert.equal(words.getUint8(at + c), value, `${what}, vertex ${k}`));
                });
                counts.draws++;
            }
        }
    };
    const { submit } = fake.queue;
    fake.queue.submit = lists=>{
        counts.submits++;
        check();
        return submit(lists);
    };
    return { expect: draw=>due.push(draw), counts, left: ()=>due.length };
}

test('a draw reads a buffer as it was at its call, whatever is written between the draws', ()=>{
    let kept = 0;
    for (let seed = 1; seed <= 60; seed++)
    {
        let state = seed * 2654435761 >>> 0;
        const random = n=>{
            state = Math.imul(state ^ state >>> 15, 2246822519) + 0x9e3779b9 >>> 0;
            return (state >>> 8) % n;
        };
        const { play, target, fake } = sink(undefined, true);
        const draws = readingDraws(fake);
        const SIZE = 2048;
        /** The program's buffers: a byte, or null for one it never gave. */
        const held = new Map([[1, Array(SIZE).fill(null)], [2, Array(SIZE).fill(null)],
            [3, Array(256).fill(0)]]);
        const targetOf = id=>(id === 3 ? GL.ELEMENT_ARRAY_BUFFER : GL.ARRAY_BUFFER);
        const give = (id, at, size, value)=>{
            const bytes = Uint8Array.from({ length: size + 3 & ~3 }, (_, k)=>value(k));
            held.get(id).splice(at, size, ...bytes.subarray(0, size));
            return record('glBufferSubData', targetOf(id), at, size, 0x1000,
                ...new Uint32Array(bytes.buffer));
        };
        const sized = id=>{
            held.get(id).fill(null);
            return record('glBufferData', targetOf(id), SIZE, 0, GL.STREAM_DRAW);
        };
        play(0, record('glBindBuffer', GL.ELEMENT_ARRAY_BUFFER, 3),
            record('glBufferData', GL.ELEMENT_ARRAY_BUFFER, 256, 0, GL.STREAM_DRAW),
            give(3, 0, 256, k=>(k & 1 ? 0 : (k >> 1) % 23)),
            ...[1, 2].flatMap(id=>[record('glBindBuffer', GL.ARRAY_BUFFER, id), sized(id)]),
            record('glEnableClientState', GL.VERTEX_ARRAY));
        let cursor = 0;
        let writes = 0;
        for (let step = 0; step < 90; step++)
        {
            const id = 1 + random(2);
            const calls = [record('glBindBuffer', GL.ARRAY_BUFFER, id)];
            const kind = random(20);
            if (kind < 1)
            {
                calls.push(sized(id));
            }
            else if (kind < 3)
            {
                calls.push(give(3, 2 * random(100), 2 * (1 + random(20)),
                    k=>(k & 1 ? 0 : random(23))));
                writes++;
            }
            else if (kind < 10)
            {
                // Most at rising places, as a vertex cache of a frame has them; some anywhere.
                const size = 1 + random(160);
                const at = random(4) ? cursor : random(SIZE - size);
                cursor = at + size > SIZE - 200 ? 0 : at + size + random(9);
                calls.push(give(id, at, size, ()=>random(256)));
                writes++;
            }
            else if (kind < 11)
            {
                calls.push(record(1005));
            }
            else
            {
                const stride = [12, 16, 20][random(3)];
                const offset = 4 * random(60);
                const how = random(3);
                const count = 3 * (1 + random(4));
                const first = random(how ? 40 : 20);
                const ring = Array.from({ length: count }, ()=>random(40));
                const list = how === 0 ? null : how === 1 ? ring
                    : Array.from({ length: count }, (_, k)=>held.get(3)[2 * (first + k)]);
                calls.push(record('glVertexPointer', 3, GL.FLOAT, stride, offset),
                    record('glBindBuffer', GL.ELEMENT_ARRAY_BUFFER, how === 1 ? 0 : 3),
                    how === 0 ? record('glDrawArrays', GL.TRIANGLES, first, count)
                        : how === 1 ? record('glDrawElements', GL.TRIANGLES, count,
                            GL.UNSIGNED_INT, 0, ...ring)
                            : record('glDrawElements', GL.TRIANGLES, count, GL.UNSIGNED_SHORT,
                                2 * first),
                    record('glBindBuffer', GL.ELEMENT_ARRAY_BUFFER, 3));
                draws.expect({ stride, what: `seed ${seed}, step ${step}, way ${how}`,
                    points: Array.from({ length: count }, (_, k)=>{
                        const at = offset + stride * (list ? list[k] : first + k);
                        return held.get(id).slice(at, at + 12);
                    }) });
            }
            assert.ok(play(0, ...calls) > 0);
        }
        play(0, record(1005));
        assert.equal(draws.left(), 0);
        assert.deepEqual(fake.errors, []);
        kept += writes - draws.counts.submits;
        target.close();
    }
    assert.ok(kept > 1000, `${kept} writes sent nothing`);
});

test('a buffer filled at rising places between its draws sends the frame once', ()=>{
    const { play, target, fake } = sink(undefined, true);
    const to = GL.ARRAY_BUFFER;
    play(0, record('glBindBuffer', to, 1), record('glBufferData', to, 65536, 0, GL.STREAM_DRAW),
        record('glEnableClientState', GL.VERTEX_ARRAY));
    /** The submits and the passes of a frame of so many writes, each drawn from. */
    const frame = ()=>{
        const before = ['submit', 'beginRenderPass'].map(op=>fake.count(op));
        for (let k = 0; k < 100; k++)
        {
            play(0, record('glBufferSubData', to, k * 36, 36, 0x1000, ...Array(9).fill(k)),
                record('glVertexPointer', 3, GL.FLOAT, 0, k * 36), triangle);
        }
        play(0, record(1005));
        return ['submit', 'beginRenderPass'].map((op, k)=>fake.count(op) - before[k]);
    };
    // The first write under a draw has the buffer looked at by its bytes from then on.
    assert.deepEqual(frame(), [2, 2]);
    assert.deepEqual([frame(), frame()], [[1, 1], [1, 1]]);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('native element updates cannot overtake draws and padded bytes stay out of bounds', ()=>{
    const { play, target, fake } = sink(undefined, true);
    const to = GL.ELEMENT_ARRAY_BUFFER;
    const draw = record('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 0);
    assert.equal(play(0, record('glBindBuffer', GL.ARRAY_BUFFER, 1),
        record('glBufferData', GL.ARRAY_BUFFER, 36, 0, GL.STATIC_DRAW),
        record('glVertexPointer', 3, GL.FLOAT, 12, 0),
        record('glEnableClientState', GL.VERTEX_ARRAY),
        record('glBindBufferARB', to, 2),
        record('glBufferDataARB', to, 6, 42, GL.DYNAMIC_DRAW, 0x10000, 2),
        draw, record('glBufferSubData', to, 0, 4, 42, 0x0001), draw, record(1005)), 10);
    assert.equal(fake.count('submit'), 2);
    assert.equal(fake.count('drawIndexed'), 2);
    assert.deepEqual(fake.errors, []);
    assert.throws(()=>play(0, record('glDrawElements', GL.TRIANGLES, 3,
        GL.UNSIGNED_SHORT, 2)), /invalid Rust draw list/);
    target.close();
});

test('direct lists batch across guest calls, but stop before a referenced buffer is replaced', ()=>{
    const c = context(true, true);
    const at = c.state.byteOffset;
    c.wasm.defer_draws(at, true);
    assert.equal(c.play(record('glBindBuffer', GL.ARRAY_BUFFER, 1),
        record('glVertexPointer', 3, GL.FLOAT, 0, 0),
        record('glEnableClientState', GL.VERTEX_ARRAY), triangle), 4);
    assert.equal(c.play(triangle), 1);
    assert.deepEqual(c.draws, []);
    const write = record('glBufferData', GL.ARRAY_BUFFER, 36, 0, GL.STATIC_DRAW);
    assert.equal(c.play(record('glBindBuffer', GL.ARRAY_BUFFER, 2), write), 2);
    assert.deepEqual(c.draws, []);
    assert.equal(c.play(record('glBindBuffer', GL.ARRAY_BUFFER, 1), write), 2);
    assert.equal(c.draws.length, 2);
    // The other buffer made, what was drawn, and only then the one it read.
    assert.deepEqual(c.events.filter(op=>op === 5 || op === 30), [30, 5, 30]);
    assert.equal(c.play(triangle), 1);
    c.wasm.finish_list(at);
    assert.equal(c.draws.length, 3);
    assert.equal(c.play(triangle, record(1005)), 2);
    assert.equal(c.draws.length, 4);
    assert.deepEqual(c.events.slice(-2), [5, 11]);
});

test('array strips, loops, fans and quads agree exactly with the JS primitive order', ()=>{
    const c = context();
    for (const mode of [GL.LINE_LOOP, GL.LINE_STRIP, GL.TRIANGLE_STRIP, GL.TRIANGLE_FAN,
        GL.QUADS, GL.QUAD_STRIP, GL.POLYGON])
    {
        for (let count = 0; count <= 13; count++)
        {
            const first = 27;
            const expected = [...expandMode(mode, count)].map(x=>first+x);
            const before = c.draws.length;
            assert.equal(c.play(record('glDrawArrays', mode, first, count)), 1);
            if (!expected.length)
            {
                assert.equal(c.draws.length, before);
                continue;
            }
            const draw = c.draws.at(-1);
            assert.equal(draw[4], expected.length);
            const start = c.indices.byteOffset + 4*draw[3];
            assert.deepEqual([...new Uint32Array(c.memory.buffer, start, draw[4])], expected);
        }
    }
});

test('immediate vertices keep the colour, normal and coordinates current at their own call', ()=>{
    const { play, state, target, fake, indices } = sink(undefined, true);
    assert.equal(play(0, record('glBegin', GL.QUADS), record('glColor3ub', 255, 0, 0),
        record('glNormal3f', ...floats(0.5, 0, -0.5)),
        record('glMultiTexCoord2f', GL.TEXTURE0+3, ...floats(0.5, 0.25)),
        record('glVertex2fv', 52, ...floats(-1, -1))), 5);
    assert.equal(fake.count('drawIndexed'), 0);
    assert.equal(play(0, record('glColor3ub', 0, 255, 0), record('glVertex3f', ...floats(1, -1, 0)),
        record('glVertex3fv', 100, ...floats(1, 1, 0)), record('glVertex2f', ...floats(-1, 1)),
        record('glEnd'), record(1005)), 6);
    assert.equal(fake.count('drawIndexed'), 1);
    assert.equal(fake.count('setVertexBuffer'), 1);
    assert.deepEqual([...indices.slice(0, 6)], [0, 1, 2, 0, 2, 3]);
    const vbo = fake.of('setVertexBuffer')[0].buffer;
    const writes = fake.of('writeBuffer').filter(w=>w.buffer === vbo);
    assert.equal(writes.length, 1);
    const v = new Float32Array(writes[0].bytes.buffer, writes[0].bytes.byteOffset, 44*4);
    assert.deepEqual([...v.slice(0, 12)], [-1, -1, 0, 1, 0.5, 0, -0.5, 1, 1, 0, 0, 1]);
    assert.deepEqual([...v.slice(24, 28)], [0.5, 0.25, 0, 1]);
    assert.deepEqual([...v.slice(52, 56)], [0, 1, 0, 1]);
    assert.equal(state[58], 0);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('scalar texture coordinates update unit zero and reset Q like JS', async t=>{
    const { gl, js } = await glslPair(t);
    const precise = 1 + 2**-31;
    for (const ctx of [js, gl])
    {
        ctx.glActiveTextureARB(GL.TEXTURE0 + 1);
        ctx.glTexCoord4f(precise, -2, 3, 0);
        assert.deepEqual([...ctx.glGetFloatv(GL.CURRENT_TEXTURE_COORDS)], [0, 0, 0, 1]);
        ctx.glActiveTextureARB(GL.TEXTURE0);
        assert.deepEqual([...ctx.glGetFloatv(GL.CURRENT_TEXTURE_COORDS)], [precise, -2, 3, 0]);
        ctx.glTexCoord3f(2, 3, precise);
        assert.deepEqual([...ctx.glGetFloatv(GL.CURRENT_TEXTURE_COORDS)], [2, 3, precise, 1]);
        assert.equal(ctx.glGetError(), GL.NO_ERROR);
    }
});

test('scalar immediate draws preserve homogeneous positions and texture coordinates', async t=>{
    const { gl, fake } = await glslPair(t);
    const vertices = emit=>{
        emit('glTexCoord4f', 1, -2, 3, 0.5);
        emit('glVertex4f', -1, -1, 0.25, 2);
        emit('glTexCoord3f', -3, 4, 5);
        emit('glVertex4f', 1, -1, -0.5, 0);
        emit('glTexCoord4f', 7, 8, -9, 0);
        emit('glVertex4f', 0, 1, 0, 1.5);
    };
    // JS packs 48 floats per vertex. Rust omits secondary colour and fog here.
    const uploaded = (device, stride, uv)=>{
        assert.deepEqual(device.errors, []);
        const buffer = device.of('setVertexBuffer')[0].buffer;
        const { bytes } = device.of('writeBuffer').find(w=>w.buffer === buffer);
        const v = new Float32Array(bytes.buffer, bytes.byteOffset, stride*3);
        return [0, stride, 2*stride].map(i=>[...v.slice(i, i+4), ...v.slice(i+uv, i+uv+4)]);
    };
    gl.glVertex4f(9, 8, 7, 6);
    gl.glBegin(GL.TRIANGLES);
    vertices((name, ...args)=>gl[name](...args));
    gl.glEnd();
    gl.swap();
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const js = library(t, playedOpengl, undefined, shared, undefined, { recordDraws: true });
    const [, direct, worker] = await libraries(t);
    for (const lib of [js, direct, worker])
    {
        const { call } = lib;
        call('glBindTexture', GL.TEXTURE_2D, 1);
        call('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA8, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, 4096);
        call('glEnable', GL.TEXTURE_2D);
        call('glBegin', GL.TRIANGLES);
        vertices((name, ...args)=>call(name, ...floats(...args)));
        call('glEnd');
        if (lib === direct)
        {
            call('glFlush');
        }
        else
        {
            assert.equal(await call('wglSwapBuffers', 0x900d), 1);
            await lib.settled();
        }
        assert.equal(call('glGetError'), GL.NO_ERROR);
    }
    const expected = uploaded(js.fake, 48, 16);
    assert.deepEqual(uploaded(fake, 44, 12), expected);
    for (const lib of [direct, worker])
    {
        assert.deepEqual(uploaded(lib.fake, 44, 12), expected);
        const code = lib.fake.of('createShaderModule')[0].descriptor.code;
        assert.match(code, /o\.position=.*\*v\.a0;/);
        assert.match(code, /o\.t0=.*\*v\.a8;/);
        assert.match(code, /v\.t0\.xy\/v\.t0\.w/);
    }
});

test('immediate storage grows during the primitive and reuses the allocation on swap', ()=>{
    const { play, target, fake } = sink(undefined, true);
    const vertices = Array.from({ length: 600 }, (_, i)=>record('glVertex2f', ...floats(i, 2)));
    for (let i = 0; i < 2; i++)
    {
        assert.equal(play(0, record('glBegin', GL.TRIANGLES), ...vertices,
            record('glEnd'), record(1005)), 603);
    }
    const buffers = fake.of('setVertexBuffer');
    assert.equal(buffers.length, 2);
    assert.equal(buffers[0].buffer, buffers[1].buffer);
    const writes = fake.of('writeBuffer').filter(w=>w.buffer === buffers[0].buffer);
    assert.equal(writes.length, 2);
    for (const write of writes)
    {
        const data = new Float32Array(write.bytes.buffer, write.bytes.byteOffset, 44*600);
        for (let i = 0; i < 600; i++)
        {
            assert.equal(data[i*44], i);
        }
    }
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('glBegin, glEnd and the primitive mirror survive separate command batches', ()=>{
    const { wasm, state, play } = context();
    const at = state.byteOffset;
    const check = (inside, error)=>{
        wasm.mirror(at);
        assert.equal(state[5512], +inside);
        assert.equal(wasm.error(at, 0, 1), error);
    };
    assert.equal(play(record('glEnd')), 1);
    check(false, GL.INVALID_OPERATION);
    assert.equal(play(record('glBegin', GL.TRIANGLES)), 1);
    check(true, GL.NO_ERROR);
    assert.equal(play(record('glBegin', GL.POINTS)), 1);
    check(true, GL.INVALID_OPERATION);
    assert.equal(play(record('glLoadIdentity')), 1);
    check(true, GL.INVALID_OPERATION);
    assert.equal(wasm.read_state(at, GL.CURRENT_COLOR, 2), 0);
    check(true, GL.INVALID_OPERATION);
    assert.equal(play(record('glEnd')), 1);
    check(false, GL.NO_ERROR);
});

test('intermediate submits upload only the next uniform interval', ()=>{
    const { play, target, fake } = sink(undefined, true);
    assert.equal(play(0, record('glBindBuffer', GL.ARRAY_BUFFER, 1),
        record('glBufferData', GL.ARRAY_BUFFER, 36, 0, GL.STATIC_DRAW),
        record('glVertexPointer', 3, GL.FLOAT, 0, 0),
        record('glEnableClientState', GL.VERTEX_ARRAY), triangle), 5);
    target.flush();
    assert.equal(play(0, record('glColor4f', ...floats(1, 0, 0, 1)), triangle, record(1005)), 3);
    assert.equal(fake.count('submit'), 2);
    const uploads = fake.of('writeBuffer').filter(w=>w.buffer.descriptor.usage === 72);
    assert.equal(uploads.length, 2);
    assert.deepEqual(uploads.map(w=>w.bufferOffset), [0, 256]);
    assert.equal(uploads[0].size, uploads[1].size);
    assert.ok(uploads[0].size <= 256);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('stale sizes cannot permanently fill the submitted buffer pool', ()=>{
    const { issue, fake, state, target } = sink();
    for (let id = 1; id <= 128; id++)
    {
        state[23] = id;
        issue(3, [GL.ARRAY_BUFFER, 4, 0, GL.STATIC_DRAW]);
        issue(3, [GL.ARRAY_BUFFER, 4, 0, GL.STATIC_DRAW]);
    }
    target.flush();
    const put = ()=>issue(3, [GL.ARRAY_BUFFER, 8, 24, GL.STATIC_DRAW, 8, 9]);
    state[23] = 192;
    put();
    const source = fake.of('writeBuffer')[0].buffer;
    issue(3, [GL.ARRAY_BUFFER, 16, 0, GL.STATIC_DRAW]);
    target.flush();
    state[23]++;
    put();
    assert.equal(fake.of('writeBuffer')[1].buffer, source);
    target.close();
    assert.deepEqual(fake.errors, []);
});

test('blend state, winding and low-byte masks agree with the reference through core and EXT', t=>{
    const { send, check } = compareState(t);
    const fields = [GL.BLEND_SRC, GL.BLEND_DST, GL.BLEND_SRC_RGB, GL.BLEND_DST_RGB,
        GL.BLEND_SRC_ALPHA, GL.BLEND_DST_ALPHA, GL.BLEND_EQUATION_RGB, GL.BLEND_EQUATION_ALPHA];
    for (const field of fields)
    {
        check(field);
    }
    send('glBlendFuncSeparateEXT', GL.CONSTANT_ALPHA, GL.ONE_MINUS_CONSTANT_ALPHA,
        GL.ONE, GL.ZERO);
    send('glBlendEquationSeparate', GL.FUNC_REVERSE_SUBTRACT, GL.MAX);
    for (const field of fields)
    {
        check(field);
    }
    send('glBlendFuncSeparate', GL.ONE, GL.SRC_ALPHA_SATURATE, GL.ONE, GL.ZERO);
    send('glBlendEquation', 0x1234);
    for (const field of fields)
    {
        check(field);
    }
    send('glBlendEquationEXT', GL.MIN);
    send('glBlendFunc', GL.ZERO, GL.ZERO);
    for (const field of fields)
    {
        check(field);
    }
    send('glBlendColorEXT', ...floats(0.25, 1.5, 0.125, -1));
    check(GL.BLEND_COLOR);
    send('glFrontFace', GL.CW);
    send('glFrontFace', 0);
    check(GL.FRONT_FACE);
    send('glColorMask', 0x100, 2, 255, 0x200);
    check(GL.COLOR_WRITEMASK);
    send('glDepthMask', 2);
    check(GL.DEPTH_WRITEMASK);
});

test('a draw by its record gives the GPU what the same draw of the program\'s memory does', ()=>{
    let memory = new Uint8Array(0);
    for (let seed = 1; seed <= 4; seed++)
    {
        const whole = sink({ snapshot: (at, length, into, to)=>
            into.set(memory.subarray(at, at + length), to) }, true, true);
        const copied = sink({ snapshot: ()=>assert.fail('the program\'s memory is read') }, true,
            true);
        for (const [k, draw] of copiedDraws(seed, 60).entries())
        {
            memory = draw.memory;
            const calls = draw.calls.map(call=>record(call.name, ...call.args));
            const played = [[whole, 4, record('glDrawElements', ...draw.args)],
                [copied, 0, [...draw.record]]].map(([to, mode, packet])=>{
                assert.equal(to.play(0, ...calls), calls.length);
                to.fake.calls.length = 0;
                assert.equal(to.play(mode, packet), 1);
                assert.equal(to.play(0, record(1005)), 1);
                // Where a list of indices lies is each one's own affair: one may find it kept.
                const order = to.fake.of('setIndexBuffer').at(-1)?.buffer;
                return [...to.fake.of('writeBuffer').filter(call=>call.buffer !== order)
                    .map(call=>['written', call.bytes]),
                ...to.fake.calls.filter(call=>/^draw/.test(call.op)).map(({ op, args })=>
                    (op === 'draw' ? [op, args] : [op, [...new Uint32Array(order.bytes.buffer,
                        order.bytes.byteOffset + 4 * args[2], args[0])], args[3] ?? 0]))];
            });
            assert.ok(played[0].some(([op])=>/^draw/.test(op)), `${seed}, ${k} is drawn`);
            assert.deepEqual(played[1], played[0], `seed ${seed}, draw ${k}: ${draw.args}`);
        }
        whole.target.close();
        copied.target.close();
    }
});

test('a small image by its record gives the GPU what one of the program\'s memory does', ()=>{
    let memory = new Uint8Array(0);
    const whole = sink({ snapshot: (at, length, into, to)=>
        into.set(memory.subarray(at, at + length), to),
    view: (at, length)=>memory.subarray(at, at + length) }, true, true);
    const none = ()=>assert.fail('the program\'s memory is read');
    const copied = sink({ snapshot: none, view: none }, true, true);
    for (const { play } of [whole, copied])
    {
        assert.equal(play(0, record('glBindTexture', GL.TEXTURE_2D, 1),
            record(1000, GL.TEXTURE_2D, 0, GL.RGBA, 32, 32, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0)), 2);
    }
    for (const [k, image] of copiedImages(7, 120).entries())
    {
        memory = image.memory;
        const calls = image.calls.map(call=>record(call.name, ...call.args));
        const given = [[whole, 4, record(1008, ...image.args)], [copied, 0, [...image.record]]]
            .map(([to, mode, packet])=>{
                assert.equal(to.play(0, ...calls), calls.length);
                to.fake.calls.length = 0;
                assert.equal(to.play(mode, packet), 1);
                assert.equal(to.wasm.error(to.state.byteOffset, 0, 1), 0);
                return to.fake.of('writeTexture').map(({ bytes, layout, size, destination })=>
                    [[...bytes], layout, size, Object.values(destination.origin)]);
            });
        assert.equal(given[0].length, 1, `image ${k} is given`);
        assert.deepEqual(given[1], given[0], `image ${k}: ${image.args}`);
    }
    whole.target.close();
    copied.target.close();
});

test('blend constants update within a pipeline and zero factors still enable blending', ()=>{
    const { play, target, fake } = sink(undefined, true);
    const draw = record('glDrawArrays', GL.TRIANGLES, 0, 3);
    const call = (name, ...args)=>record(name, ...args);
    assert.equal(play(0, call('glBindBuffer', GL.ARRAY_BUFFER, 1),
        call('glBufferData', GL.ARRAY_BUFFER, 36, 0, GL.STATIC_DRAW),
        call('glVertexPointer', 3, GL.FLOAT, 12, 0),
        call('glEnableClientState', GL.VERTEX_ARRAY),
        call('glEnable', GL.BLEND),
        call('glBlendFunc', GL.CONSTANT_ALPHA, GL.ONE_MINUS_CONSTANT_ALPHA),
        call('glBlendColor', ...floats(0, 0.5, 1, 0.25)), draw,
        call('glBlendColor', ...floats(0.125, 0, 0.25, 1)), draw,
        call('glBlendFunc', GL.CONSTANT_COLOR, GL.ONE_MINUS_CONSTANT_COLOR), draw,
        call('glBlendFunc', GL.ZERO, GL.ZERO), draw, call('glDisable', GL.BLEND), draw,
        call('glFrontFace', GL.CW), draw, record(1005)), 19);
    assert.equal(fake.count('draw'), 6);
    assert.equal(target.stats().pipelines, 5);
    assert.deepEqual(fake.of('setBlendConstant').map(e=>e.color),
        [{ r: 0.25, g: 0.25, b: 0.25, a: 0.25 }, { r: 1, g: 1, b: 1, a: 1 },
            { r: 0.125, g: 0, b: 0.25, a: 1 }]);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('core and EXT stencil selectors keep distinct records, including raw masks', t=>{
    const { send, check, c } = compareState(t);
    const fields = [GL.STENCIL_FUNC, GL.STENCIL_REF, GL.STENCIL_VALUE_MASK,
        GL.STENCIL_FAIL, GL.STENCIL_PASS_DEPTH_FAIL, GL.STENCIL_PASS_DEPTH_PASS,
        GL.STENCIL_WRITEMASK, GL.STENCIL_BACK_FUNC, GL.STENCIL_BACK_REF,
        GL.STENCIL_BACK_VALUE_MASK, GL.STENCIL_BACK_FAIL, GL.STENCIL_BACK_PASS_DEPTH_FAIL,
        GL.STENCIL_BACK_PASS_DEPTH_PASS, GL.STENCIL_BACK_WRITEMASK,
        GL.ACTIVE_STENCIL_FACE_EXT, GL.STENCIL_TEST, GL.STENCIL_TEST_TWO_SIDE_EXT,
        GL.STENCIL_CLEAR_VALUE];
    const verify = ()=>{
        for (const field of fields)
        {
            check(field);
        }
    };
    verify();
    send('glEnable', GL.STENCIL_TEST);
    send('glStencilFunc', GL.LEQUAL, -13, 0x80000007);
    send('glStencilOp', GL.KEEP, GL.INCR, GL.INVERT);
    send('glStencilMask', 0xabcdefff);
    send('glClearStencil', -33);
    verify();
    send('glActiveStencilFaceEXT', GL.BACK);
    verify();
    send('glStencilFuncSeparate', GL.BACK, GL.GREATER, 257, 0xffff0000);
    send('glStencilOpSeparate', GL.FRONT, GL.INCR_WRAP, GL.INVERT, GL.REPLACE);
    send('glStencilMaskSeparate', GL.FRONT_AND_BACK, 0x77777777);
    verify();
    send('glStencilFunc', GL.NEVER, 42, 0xff);
    send('glStencilMask', 0x33);
    send('glStencilOp', GL.ZERO, GL.REPLACE, GL.DECR);
    send('glEnable', GL.STENCIL_TEST_TWO_SIDE_EXT);
    verify();
    send('glActiveStencilFaceEXT', GL.FRONT_AND_BACK);
    send('glStencilFuncSeparate', GL.BACK, 0x999, 44, 1);
    send('glStencilMaskSeparate', GL.LEFT, 9);
    send('glStencilOpSeparate', GL.FRONT_AND_BACK, 1, GL.KEEP, GL.ZERO);
    send('glStencilOp', GL.ZERO, GL.GEQUAL, GL.INVERT);
    send('glStencilFunc', GL.KEEP, 5, 6);
    verify();
    send('glActiveStencilFaceEXT', GL.FRONT);
    verify();
    send('glDisable', GL.STENCIL_TEST_TWO_SIDE_EXT);
    verify();
    const at = c.state.byteOffset;
    assert.equal(c.wasm.enabled(at, GL.STENCIL_TEST), 1);
    assert.equal(c.wasm.enabled(at, GL.STENCIL_TEST_TWO_SIDE_EXT), 0);
    assert.equal(c.wasm.enabled(at, GL.STENCIL_FUNC), 0);
    assert.equal(c.wasm.error(at, 0, 1), GL.INVALID_ENUM);
    assert.ok(c.play(record('glStencilOpSeparate', GL.FRONT, GL.KEEP, GL.ZERO)) < 0);
    verify();
});

test('raster state validates enums, clamps clear values and keeps offset clamp', t=>{
    const { send, check } = compareState(t);
    send('glPolygonOffsetClampEXT', ...floats(0.125, -1.5, 0.25));
    const verify = ()=>{
        for (const field of [GL.POLYGON_OFFSET_FACTOR, GL.POLYGON_OFFSET_UNITS,
            GL.POLYGON_OFFSET_CLAMP, GL.POLYGON_OFFSET_FILL, GL.CULL_FACE,
            GL.CULL_FACE_MODE, GL.DEPTH_FUNC, GL.DEPTH_TEST, GL.ALPHA_TEST,
            GL.ALPHA_TEST_FUNC, GL.ALPHA_TEST_REF, GL.COLOR_CLEAR_VALUE])
        {
            check(field);
        }
    };
    verify();
    send('glPolygonOffset', ...floats(1.75, 4));
    send('glEnable', GL.POLYGON_OFFSET_FILL);
    send('glCullFace', GL.FRONT_AND_BACK);
    send('glEnable', GL.CULL_FACE);
    send('glDepthFunc', GL.LEQUAL);
    send('glEnable', GL.DEPTH_TEST);
    send('glAlphaFunc', GL.NEVER, ...floats(1.5));
    send('glEnable', GL.ALPHA_TEST);
    send('glClearColor', ...floats(-1, 0.25, 1.5, 1));
    verify();
    send('glDepthFunc', GL.FRONT);
    send('glCullFace', GL.LESS);
    send('glAlphaFunc', GL.REPLACE, ...floats(0.25));
    send('glClear', 8);
    verify();
    send('glPolygonOffsetClamp', ...floats(1, -0.5, -0.25));
    verify();
});

test('stencil reference splitting preserves primitive order across a full command list', ()=>{
    const c = context();
    const draw = record('glDrawArrays', GL.TRIANGLES, 6, 3*260+2);
    assert.equal(c.play(record('glEnable', GL.STENCIL_TEST),
        record('glStencilFunc', GL.EQUAL, -1, 255),
        record('glStencilFuncSeparate', GL.BACK, GL.LESS, 512, 255), draw), 4);
    assert.equal(c.draws.length, 520);
    assert.equal(c.events.filter(e=>e === 5).length, 2);
    for (let i = 0; i < c.draws.length; i++)
    {
        const d = c.draws[i];
        assert.deepEqual(d.slice(2, 6), [0, 6+3*(i>>1), 3, i%2 ? 255 : 0]);
        assert.equal(d[0], c.draws[i%2][0]);
    }
    assert.notEqual(c.draws[0][0], c.draws[1][0]);
    assert.equal(c.play(record('glEnable', GL.CULL_FACE), record('glCullFace', GL.FRONT),
        draw, record('glCullFace', GL.BACK), draw, record('glCullFace', GL.FRONT_AND_BACK),
        draw, record('glDrawArrays', GL.LINES, 0, 2)), 8);
    assert.deepEqual(c.draws.slice(520).map(d=>[d[4], d[5]]), [[782, 255], [782, 0], [2, 0]]);
    assert.equal(c.play(record('glDisable', GL.CULL_FACE),
        record('glStencilFunc', GL.ALWAYS, 1, 255),
        record('glStencilFuncSeparate', GL.BACK, GL.NEVER, 2, 255), draw), 4);
    assert.equal(c.draws.length, 524);
});

test('partial clears and clamped polygon offset reach WebGPU, masked channels survive', ()=>{
    const { play, target, fake } = sink(undefined, true);
    const all = GL.COLOR_BUFFER_BIT | GL.STENCIL_BUFFER_BIT | GL.DEPTH_BUFFER_BIT;
    const steps = [record('glClear', all), record('glStencilMask', 0xf0f),
        record('glColorMask', 1, 0, 0, 1), record('glDepthMask', 0),
        record('glClearStencil', -1), record('glClear', all),
        record('glStencilMask', 0xf0), record('glClear', all),
        record('glColorMask', 0, 0, 0, 0), record('glStencilMask', 0), record('glClear', all),
        record('glBindBuffer', GL.ARRAY_BUFFER, 1),
        record('glBufferData', GL.ARRAY_BUFFER, 36, 0, GL.STATIC_DRAW),
        record('glVertexPointer', 3, GL.FLOAT, 12, 0),
        record('glEnableClientState', GL.VERTEX_ARRAY),
        record('glEnable', GL.POLYGON_OFFSET_FILL),
        record('glPolygonOffsetClamp', ...floats(1.5, -1.5, 0.25)),
        record('glEnable', GL.STENCIL_TEST),
        record('glStencilOpSeparate', GL.BACK, GL.KEEP, GL.INVERT, GL.INCR_WRAP),
        record('glDrawArrays', GL.TRIANGLES, 0, 3),
        record('glDrawArrays', GL.POINTS, 0, 1), record(1005)];
    assert.equal(play(0, ...steps), steps.length);
    const pipelines = fake.of('createRenderPipeline').map(e=>e.descriptor);
    assert.equal(pipelines.length, 4);
    for (const [i, mask] of [15, 240].entries())
    {
        assert.equal(pipelines[i].fragment.targets[0].writeMask, 9);
        assert.equal(pipelines[i].depthStencil.stencilWriteMask, mask);
        assert.equal(pipelines[i].depthStencil.depthWriteEnabled, false);
    }
    const { depthStencil: tris } = pipelines[2];
    assert.equal(tris.depthBias, -1);
    assert.equal(tris.depthBiasSlopeScale, 1.5);
    assert.equal(tris.depthBiasClamp, 0.25);
    assert.equal(tris.stencilBack.depthFailOp, 'invert');
    assert.equal(tris.stencilFront.depthFailOp, 'keep');
    assert.equal(pipelines[3].depthStencil.depthBiasClamp, 0);
    assert.equal(fake.count('draw'), 4);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('guest ARB names, binding lifetime, local and environment files agree with JS', async t=>{
    const contexts = await libraries(t);
    const vp = GL.VERTEX_PROGRAM_ARB;
    const fp = GL.FRAGMENT_PROGRAM_ARB;
    const out = 0x3000;
    const data = 0x4000;
    const bytes = values=>{
        for (const lib of contexts)
        {
            lib.bytes.set(values, data);
        }
    };
    const call = compareGuests(contexts, out);
    const get = target=>call('glGetProgramivARB', target, GL.PROGRAM_BINDING_ARB, out);
    assert.equal(call('glGenProgramsARB', 2, out), 1);
    call('glIsProgramARB', 1);
    call('glBindProgramARB', vp, 1);
    call('glIsProgramARB', 1);
    call('glBindProgramARB', fp, 1);
    assert.equal(get(fp), 0);
    call('glBindProgramARB', fp, 2);
    assert.equal(get(fp), 2);
    for (const kind of ['Local', 'Env'])
    {
        const last = kind === 'Env' ? 95 : 255;
        const id = 'glProgram'+kind+'Parameter4';
        for (const form of ['f', 'd', 'fv', 'dv'])
        {
            const Typed = form.startsWith('f') ? Float32Array : Float64Array;
            const values = new Typed([1.25, -0, -0.75, 4.5]);
            bytes(new Uint8Array(values.buffer));
            call(id+form+'ARB', vp, last, ...form.endsWith('v') ? [data]
                : new Uint32Array(values.buffer));
            for (const read of ['fv', 'dv'])
            {
                const query = 'glGetProgram'+kind+'Parameter'+read+'ARB';
                call(query, vp, last, out);
                call(query, fp, last, out);
                call(query, vp, last+1, out);
                call(query, 0x9abc, last, out);
            }
        }
        call(id+'fARB', vp, last+1, ...floats(0, 0, 0, 0));
        call(id+'fARB', 0x9abc, 2, ...floats(0, 0, 0, 0));
    }
    call('glBindProgramARB', vp, 511);
    assert.equal(call('glGetProgramLocalParameterfvARB', vp, 255, out), 0);
    assert.equal(call('glGetProgramEnvParameterfvARB', vp, 95, out), floats(1.25)[0]);
    call('glBindProgramARB', vp, 1);
    assert.equal(call('glGetProgramLocalParameterfvARB', vp, 255, out), floats(1.25)[0]);
    const src = new TextEncoder().encode('!!ARBvp1.0\nMOV result.position, vertex.position; END');
    bytes(src);
    call('glProgramStringARB', vp, GL.PROGRAM_FORMAT_ASCII_ARB, src.length, data);
    call('glProgramStringARB', fp, GL.PROGRAM_FORMAT_ASCII_ARB, src.length, data);
    bytes(new Uint8Array(src.length));
    for (const field of [GL.PROGRAM_LENGTH_ARB, GL.PROGRAM_FORMAT_ARB,
        GL.MAX_PROGRAM_ENV_PARAMETERS_ARB, GL.MAX_PROGRAM_LOCAL_PARAMETERS_ARB])
    {
        call('glGetProgramivARB', vp, field, out);
    }
    call('glGetProgramStringARB', vp, GL.PROGRAM_STRING_ARB, out);
    bytes(new Uint8Array(new Uint32Array([1, 0, 99]).buffer));
    call('glDeleteProgramsARB', 3, data);
    call('glIsProgramARB', 1);
    call('glIsProgramARB', 511);
    assert.equal(get(vp), 0);
    assert.equal(call('glGenProgramsARB', 3, out), 1);
    call('glBindProgramARB', vp, 1);
    assert.equal(call('glGetProgramLocalParameterfvARB', vp, 255, out), 0);
});

test('inline and pointer ARB registers gather the bound file directly, including zeroes', ()=>{
    const { state, play, target, wasm } = sink(undefined, true);
    const at = state.byteOffset;
    const fp = GL.FRAGMENT_PROGRAM_ARB;
    const vp = GL.VERTEX_PROGRAM_ARB;
    const load = (id, name, ...values)=>record(name, fp, id, ...values);
    const bind = name=>record('glBindProgramARB', fp, name);
    const read = index=>{
        assert.equal(wasm.get_parameter(at, fp, index, 1), 4);
        return [...state.subarray(6104, 6108)];
    };
    assert.equal(play(0, bind(1), load(7, 'glProgramLocalParameter4fARB',
        ...floats(1, 2, 3, 4)), load(8, 'glProgramLocalParameter4fvARB',
        0x111, ...floats(-1, -2, -3, -4))), 3);
    assert.deepEqual(read(7), [...floats(1, 2, 3, 4)]);
    assert.deepEqual(read(8), [...floats(-1, -2, -3, -4)]);
    assert.equal(play(0, bind(511)), 1);
    assert.deepEqual(read(7), [0, 0, 0, 0]);
    assert.equal(play(0, bind(1)), 1);
    assert.deepEqual(read(7), [...floats(1, 2, 3, 4)]);
    assert.equal(play(0, record('glBindProgramARB', vp, 1)), 1);
    assert.equal(wasm.error(at, 0, 1), GL.INVALID_OPERATION);
    assert.equal(play(0, load(96, 'glProgramEnvParameter4fARB', ...floats(0, 0, 0, 0))), 1);
    assert.equal(wasm.error(at, 0, 1), GL.INVALID_VALUE);
    assert.ok(play(0, load(8, 'glProgramLocalParameter4fvARB', 1, 0, 0, 0)) < 0);
    assert.equal(state[5803], 2);
    target.close();
});

test('guest arrays snapshot at draw time and reuse one upload with immediate mode', ()=>{
    const data = new Uint8Array(1024);
    const copied = [];
    const { play, target, fake } = sink({ snapshot(from, bytes, out, to){
        copied.push([from, bytes]);
        out.set(data.subarray(from, from+bytes), to);
    } }, true);
    const vertices = new Float32Array(data.buffer, 128, 9);
    vertices.set([-1, -1, 0, 1, -1, 0, 0, 1, 0]);
    const draw = record('glDrawArrays', 4, 2, 3);
    assert.equal(play(0, record('glVertexPointer', 3, GL.FLOAT, 0, 104),
        record('glEnableClientState', GL.VERTEX_ARRAY), draw), 3);
    vertices[0] = 0.25;
    assert.equal(play(0, draw, record('glBegin', 0), record('glVertex2f', ...floats(0.5, 1)),
        record('glEnd'), record(1005)), 5);
    assert.deepEqual(copied, [[128, 36], [128, 36]]);
    const sets = fake.of('setVertexBuffer');
    const writes = fake.of('writeBuffer').filter(w=>w.buffer === sets[0].buffer);
    assert.equal(writes.length, 1);
    const { bytes } = writes[0];
    const v = new Float32Array(bytes.buffer, bytes.byteOffset, 18+44);
    assert.deepEqual([v[0], v[9], v[18]], [-1, 0.25, 0.5]);
    assert.deepEqual(sets.map(d=>d.offset), [0, 36, 72]);
    assert.deepEqual(fake.of('draw').map(d=>d.args), [[3, 1, 0], [3, 1, 0], [1, 1, 0]]);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('indexed arrays pack unaligned shorts and normalized colours only over the used span', ()=>{
    const data = new Uint8Array(2048);
    const copied = [];
    const { play, target, fake, indices } = sink({ snapshot(from, bytes, out, to){
        copied.push([from, bytes]);
        out.set(data.subarray(from, from+bytes), to);
    } }, true, true);
    const view = new DataView(data.buffer);
    for (let i = 0; i < 4; i++)
    {
        view.setInt16(101+i*7, -i-1, true);
        view.setInt16(103+i*7, i+1, true);
        data.set([255, 0, 128], 105+i*7);
    }
    data.set([6, 8, 7, 9], 300);
    assert.equal(play(4, record('glVertexPointer', 2, GL.SHORT, 7, 59),
        record('glEnableClientState', GL.VERTEX_ARRAY),
        record('glColorPointer', 3, GL.UNSIGNED_BYTE, 7, 63),
        record('glEnableClientState', GL.COLOR_ARRAY),
        record('glDrawElements', GL.TRIANGLE_STRIP, 4, GL.UNSIGNED_BYTE, 300),
        record(1005)), 6);
    assert.deepEqual(copied, [[300, 4], [101, 25], [105, 24]]);
    assert.deepEqual([...indices.slice(0, 16)], [6, 8, 7, 9, 6, 8, 7, 7, 8, 9, 0, 2, 1, 1, 2, 3]);
    assert.deepEqual(fake.of('drawIndexed')[0].args, [6, 1, 10]);
    const vbo = fake.of('setVertexBuffer')[0].buffer;
    const { bytes } = fake.of('writeBuffer').find(w=>w.buffer === vbo);
    const v = new Float32Array(bytes.buffer, bytes.byteOffset, 32);
    assert.deepEqual([...v.slice(0, 8)], [-1, 1, 0, 1, 1, 0, Math.fround(128/255), 1]);
    assert.deepEqual([...v.slice(24, 28)], [-4, 4, 0, 1]);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('explicit index lists match JS primitive order and ignore incomplete tails', ()=>{
    const c = context();
    const values = [8, 2, 9, 7, 6, 3, 0, 1, 0, 3, 4, 5, 6];
    for (const mode of [2, 3, 5, 6, 7, 8, 9])
    {
        for (let n = 0; n <= values.length; n++)
        {
            const expected = [...expandMode(mode, n)].map(x=>values[x]);
            const before = c.draws.length;
            assert.equal(c.play(record('glDrawElements', mode, n, GL.UNSIGNED_INT, 0,
                ...values.slice(0, n))), 1);
            if (!expected.length)
            {
                assert.equal(c.draws.length, before);
                continue;
            }
            const d = c.draws.at(-1);
            const at = c.indices.byteOffset+4*d[3];
            assert.deepEqual([...new Uint32Array(c.memory.buffer, at, d[4])], expected);
        }
    }
});

test('unsupported guest reads fail before submission, empty draws never touch guest memory', ()=>{
    const { play, target, fake } = sink({ snapshot(){ assert.fail('unexpected read'); } }, true);
    const pointer = addr=>record('glVertexPointer', 3, GL.FLOAT, 0, addr);
    assert.equal(play(0, pointer(0), record('glEnableClientState', GL.VERTEX_ARRAY),
        record('glDrawArrays', 4, 0, 0)), 3);
    assert.ok(play(0, triangle) < 0);
    assert.ok(play(0, pointer(0xfffffff0), triangle) < 0);
    assert.ok(play(0, pointer(50), record('glBindBuffer', GL.ELEMENT_ARRAY_BUFFER, 1),
        record('glDrawElements', 4, 3, GL.UNSIGNED_SHORT, 0)) < 0);
    assert.equal(fake.count('drawIndexed'), 0);
    target.close();
});


test('unaligned doubles and normalized normals stream through a bounded scratch window', ()=>{
    const count = 4100;
    const data = new Uint8Array(100000);
    const guest = new DataView(data.buffer);
    const chunks = [];
    const { play, target, fake } = sink({ snapshot(from, bytes, out, to){
        assert.ok(bytes <= 65536 && from+bytes <= data.length);
        chunks.push([from, bytes]);
        out.set(data.subarray(from, from+bytes), to);
    } }, true);
    for (let i = 0; i < count; i++)
    {
        guest.setFloat64(33+16*i, i+0.125, true);
        guest.setFloat64(41+16*i, i-0.25, true);
        data.set([128, 0, 127], 70001+3*i);
    }
    assert.equal(play(0, record('glVertexPointer', 2, GL.DOUBLE, 0, 33),
        record('glEnableClientState', GL.VERTEX_ARRAY),
        record('glNormalPointer', GL.BYTE, 0, 70001),
        record('glEnableClientState', GL.NORMAL_ARRAY),
        record('glDrawArrays', 0, 0, count), record(1005)), 6);
    assert.deepEqual(chunks, [[33, 65536], [65569, 64], [70001, count*3]]);
    const vbo = fake.of('setVertexBuffer')[0].buffer;
    const { bytes } = fake.of('writeBuffer').find(w=>w.buffer === vbo);
    assert.equal(bytes.byteLength, count*32);
    const v = new Float32Array(bytes.buffer, bytes.byteOffset, count*8);
    for (const i of [0, 4095, 4096, count-1])
    {
        assert.deepEqual([...v.slice(i*8, i*8+8)], [i+0.125, i-0.25, 0, 1, -1, 0, 1, 1]);
    }
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('indexed mixed streams preserve original indices while shifting the VBO offset', ()=>{
    const spans = [];
    const { play, target, fake, indices } = sink({ snapshot(from, bytes, out, to){
        spans.push([from, bytes]);
        out.fill(255, to, to+bytes);
    } }, true, true);
    const draw = record('glDrawElements', 4, 3, GL.UNSIGNED_INT, 256, 3, 5, 4);
    assert.equal(play(0, record('glBindBuffer', GL.ARRAY_BUFFER, 1),
        record('glBufferData', GL.ARRAY_BUFFER, 120, 0, GL.STATIC_DRAW),
        record('glVertexPointer', 3, GL.FLOAT, 16, 4),
        record('glEnableClientState', GL.VERTEX_ARRAY),
        record('glBindBuffer', GL.ARRAY_BUFFER, 0),
        record('glColorPointer', 4, GL.UNSIGNED_BYTE, 0, 101),
        record('glEnableClientState', GL.COLOR_ARRAY), draw, draw, record(1005)), 10);
    assert.deepEqual(spans, [[113, 12], [113, 12]]);
    assert.deepEqual([...indices.slice(0, 9)], [3, 5, 4, 0, 2, 1, 0, 2, 1]);
    assert.deepEqual(fake.of('drawIndexed').map(d=>d.args), [[3, 1, 3], [3, 1, 6]]);
    assert.equal(fake.of('setVertexBuffer')[0].offset, 52);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('guest mutable buffer lifetime, byte updates and queries agree with JS', async t=>{
    const contexts = await libraries(t);
    const ab = GL.ARRAY_BUFFER;
    const eb = GL.ELEMENT_ARRAY_BUFFER;
    const out = 0x3000;
    const src = 0x3801;
    const check = compareGuests(contexts, out);
    const queries = target=>{
        for (const key of [GL.BUFFER_SIZE, GL.BUFFER_USAGE, GL.BUFFER_ACCESS,
            GL.BUFFER_MAPPED, GL.BUFFER_ACCESS_FLAGS, GL.BUFFER_MAP_OFFSET,
            GL.BUFFER_MAP_LENGTH, GL.BUFFER_IMMUTABLE_STORAGE, GL.BUFFER_STORAGE_FLAGS])
        {
            check('glGetBufferParameteriv', target, key, out);
        }
        check('glGetBufferPointervARB', target, GL.BUFFER_MAP_POINTER, out);
    };
    assert.equal(check('glGenBuffers', 2, out), 1);
    check('glIsBuffer', 1);
    check('glBindBufferARB', ab, 1);
    check('glIsBufferARB', 1);
    queries(ab);
    for (const lib of contexts)
    {
        lib.bytes.set([17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27], src);
    }
    check('glBufferData', ab, 9, src, GL.STREAM_DRAW);
    check('glBindBuffer', eb, 1);
    queries(eb);
    check('glBufferSubDataARB', eb, 3, 5, src+6);
    check('glGetBufferSubData', ab, 0, 9, out);
    check('glGetBufferSubDataARB', eb, 1, 7, out);
    check('glBufferSubData', ab, 8, 2, src);
    check('glBufferData', ab, -1, src, GL.STATIC_DRAW);
    check('glBufferData', ab, 9, src, 0xffffffff);
    check('glGetBufferSubDataARB', eb, 0, 9, out);
    check('glGetBufferSubData', eb, 3, 8, out);
    check('glBindBuffer', GL.COPY_READ_BUFFER, 1);
    assert.equal(check('glGetIntegerv', GL.COPY_READ_BUFFER, out), 1);
    for (const lib of contexts)
    {
        new DataView(lib.bytes.buffer, lib.bytes.byteOffset).setUint32(src, 1, true);
    }
    check('glDeleteBuffers', 1, src);
    check('glIsBuffer', 1);
    assert.equal(check('glGetIntegerv', GL.ARRAY_BUFFER_BINDING, out), 0);
    assert.equal(check('glGetIntegerv', GL.ELEMENT_ARRAY_BUFFER_BINDING, out), 0);
    assert.equal(check('glGetIntegerv', GL.COPY_READ_BUFFER, out), 0);
    check('glGetBufferParameterivARB', ab, GL.BUFFER_SIZE, out);
    check('glBindBuffer', ab, 1);
    queries(ab);
});

test('typed and unaligned element ranges expand in Rust after rebinding a vertex store', ()=>{
    const c = sink(undefined, true, true);
    const { play, target, fake, state } = c;
    const ab = GL.ARRAY_BUFFER;
    const eb = GL.ELEMENT_ARRAY_BUFFER;
    const order = [4, 1, 3, 0, 2, 1, 3, 2];
    const words = new Uint32Array(10);
    const data = new DataView(words.buffer);
    for (const [width, type] of [[1, GL.UNSIGNED_BYTE], [2, GL.UNSIGNED_SHORT],
        [4, GL.UNSIGNED_INT]])
    {
        for (let k = 0; k < order.length; k++)
        {
            data['setUint'+width*8](1+k*width, order[k], true);
        }
        assert.equal(play(0, record('glBindBuffer', ab, 1),
            record('glBufferData', ab, 1+width*order.length, 256, GL.STATIC_DRAW, ...words),
            record('glBindBuffer', eb, 1)), 3);
        for (const mode of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])
        {
            const expected = [0, 1, 4].includes(mode) ? order
                : [...expandMode(mode, order.length)].map(k=>order[k]);
            assert.equal(play(0, record('glDrawElements', mode, order.length, type, 1)), 1);
            const first = fake.of('drawIndexed').at(-1).args[2];
            const actual = new Uint32Array(state.buffer, state[5053]+4*first, expected.length);
            assert.deepEqual([...actual], expected);
        }
    }
    target.close();
    assert.deepEqual(fake.errors, []);
});

test('sub-word updates preserve neighbouring bytes and orphaned buffers start clean', ()=>{
    const { play, target, fake, state, wasm } = sink(undefined, true, true);
    const eb = GL.ELEMENT_ARRAY_BUFFER;
    const data = addr=>record('glBufferData', eb, 7, addr, GL.DYNAMIC_DRAW,
        0x04030201, 0xff070605);
    const update = (offset, size, bytes)=>record('glBufferSubData', eb, offset, size, 1, bytes);
    const read = ()=>[...new Uint8Array(state.buffer,
        wasm.read_buffer(state.byteOffset, eb, 0, 7), 7)];
    assert.equal(play(0, record('glBindBuffer', eb, 5), data(0)), 2);
    assert.equal(target.stats().bufferBytes, 0);
    assert.equal(play(0, data(256), update(1, 1, 0x98), update(2, 3, 0x444342)), 3);
    assert.equal(target.stats().bufferBytes, 8);
    assert.deepEqual(read(), [1, 152, 66, 67, 68, 6, 7]);
    target.flush();
    const writes = fake.of('writeBuffer');
    assert.equal(writes.length, 2);
    assert.deepEqual([...writes[1].bytes], [1, 152, 66, 67, 68, 6, 7, 0]);
    assert.equal(play(0, data(0), update(5, 1, 0x52)), 2);
    assert.deepEqual(read(), [0, 0, 0, 0, 0, 82, 0]);
    wasm.delete_buffer(state.byteOffset, 5);
    assert.equal(target.stats().bufferBytes, 0);
    target.close();
    assert.deepEqual(fake.errors, []);
});

test('pending indexed draws keep their original native objects across deletion and reuse', ()=>{
    const { play, target, fake, state, wasm } = sink(undefined, true, true);
    wasm.defer_draws(state.byteOffset, true);
    const eb = GL.ELEMENT_ARRAY_BUFFER;
    const draw = record('glDrawElements', 4, 3, GL.UNSIGNED_SHORT, 0);
    const bind = record('glBindBuffer', eb, 6);
    const store = record('glBufferData', eb, 6, 42, GL.STATIC_DRAW, 0x10000, 2);
    assert.equal(play(0, bind, store, draw), 3);
    assert.equal(fake.count('drawIndexed'), 0);
    wasm.delete_buffer(state.byteOffset, 6);
    assert.equal(fake.count('drawIndexed'), 1);
    assert.equal(play(0, bind, store, draw, record(1005)), 4);
    const sets = fake.of('setIndexBuffer');
    assert.equal(sets.length, 2);
    assert.notEqual(sets[0].buffer, sets[1].buffer);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('guest named buffers and copies preserve bindings and match the JS byte store', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const source = 0x4103;
    const check = compareGuests(contexts, out);
    for (const lib of contexts)
    {
        lib.bytes.set(Array.from({ length: 64 }, (_, k)=>k+1), source);
    }
    assert.equal(check('glCreateBuffers', 3, out), 1);
    check('glIsBuffer', 2);
    check('glBindBuffer', GL.COPY_WRITE_BUFFER, 3);
    check('glBindBuffer', GL.COPY_READ_BUFFER, 1);
    check('glNamedBufferData', 1, 21, source, GL.DYNAMIC_DRAW);
    check('glNamedBufferData', 2, 17, source+24, GL.STATIC_DRAW);
    check('glNamedBufferData', 3, 32, source, GL.STREAM_DRAW);
    check('glNamedBufferSubData', 1, 4, 7, source+19);
    check('glCopyNamedBufferSubData', 1, 2, 3, 2, 9);
    check('glCopyNamedBufferSubData', 2, 2, 0, 12, 5);
    check('glCopyNamedBufferSubData', 2, 2, 0, 2, 4);
    check('glCopyNamedBufferSubData', 0, 1, 0, 2, 1);
    check('glCopyNamedBufferSubData', 1, 2, 8, 16, 2);
    check('glCopyNamedBufferSubData', 1, 2, 21, 17, 0);
    check('glGetNamedBufferSubData', 2, 0, 17, out);
    const expected = contexts[0].bytes;
    assert.deepEqual([...expected.slice(out+12, out+17)], [...expected.slice(out, out+5)]);
    check('glGetNamedBufferParameteriv', 2, GL.BUFFER_SIZE, out);
    check('glGetNamedBufferParameteri64v', 1, GL.BUFFER_SIZE, out);
    check('glGetNamedBufferPointerv', 2, GL.BUFFER_MAP_POINTER, out);
    check('glNamedBufferSubData', 2, 0, 18, source);
    check('glGetNamedBufferSubData', 9, 0, 1, out);
    assert.equal(check('glGetIntegerv', GL.COPY_WRITE_BUFFER, out), 3);
    assert.equal(check('glGetIntegerv', GL.COPY_READ_BUFFER, out), 1);
    check('glCopyBufferSubData', GL.COPY_READ_BUFFER, GL.COPY_WRITE_BUFFER, 5, 11, 9);
    check('glGetBufferSubData', GL.COPY_WRITE_BUFFER, 0, 32, out);
    check('glGetBufferParameteri64v', GL.COPY_READ_BUFFER, GL.BUFFER_SIZE, out);
    check('glCopyBufferSubData', GL.COPY_READ_BUFFER, GL.COPY_WRITE_BUFFER, -1, 0, 2);
    check('glCopyBufferSubData', GL.COPY_WRITE_BUFFER, GL.COPY_WRITE_BUFFER, 7, 4, 6);
});

test('a GPU-visible copy waits for prior index users and preserves the partial word', ()=>{
    const { play, target, fake, wasm, state } = sink(undefined, true, true);
    const read = GL.COPY_READ_BUFFER;
    const eb = GL.ELEMENT_ARRAY_BUFFER;
    wasm.defer_draws(state.byteOffset, true);
    const draw = record('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 0);
    assert.equal(play(0, record('glBindBuffer', eb, 1),
        record('glBufferData', eb, 6, 8, GL.STATIC_DRAW, 0x10000, 2),
        record('glBindBuffer', read, 2),
        record('glBufferData', read, 4, 8, GL.STATIC_DRAW, 0x00000201), draw), 5);
    assert.equal(fake.count('submit'), 0);
    wasm.copy_buffer(state.byteOffset, read, eb, 1, 2, 1, false);
    assert.equal(fake.count('submit'), 1);
    assert.equal(play(0, draw, record(1005)), 2);
    const buffer = fake.of('setIndexBuffer')[0].buffer;
    const writes = fake.of('writeBuffer').filter(v=>v.buffer === buffer);
    assert.deepEqual(writes.map(v=>[...v.bytes]), [[0, 0, 1, 0, 2, 0, 0, 0], [0, 0, 2, 0]]);
    assert.equal(fake.count('drawIndexed'), 2);
    assert.deepEqual(fake.errors, []);
    target.close();
});

async function compareMaps(t){
    const released = [[], [], []];
    const contexts = await libraries(t, undefined, released.map(list=>address=>list.push(address)));
    const [js, rust] = contexts;
    const out = 0x3000;
    const source = 0x4103;
    const write = (address, values)=>{
        for (const lib of contexts)
        {
            lib.bytes.set(values, address);
        }
    };
    write(source, Array.from({ length: 64 }, (_, k)=>k+1));
    const run = compareGuests(contexts, out, true);
    const check = (name, ...args)=>{
        const result = run(name, ...args);
        assert.deepEqual(released[1], released[0]);
        assert.deepEqual(released[2], released[0]);
        return result;
    };
    const queries = target=>{
        for (const key of [GL.BUFFER_SIZE, GL.BUFFER_USAGE, GL.BUFFER_ACCESS,
            GL.BUFFER_MAPPED, GL.BUFFER_ACCESS_FLAGS, GL.BUFFER_MAP_OFFSET,
            GL.BUFFER_MAP_LENGTH, GL.BUFFER_IMMUTABLE_STORAGE, GL.BUFFER_STORAGE_FLAGS])
        {
            check('glGetBufferParameteriv', target, key, out);
        }
        check('glGetBufferPointervARB', target, GL.BUFFER_MAP_POINTER, out);
        return new DataView(rust.bytes.buffer).getUint32(out, true);
    };
    return { check, write, queries, out, source, js, rust, freed: released[1] };
}

test('whole and range guest mappings match JS alignment, partial flush and access errors',
    async t=>{
        const { check, write, queries, out, source, rust, freed } = await compareMaps(t);
        const ab = GL.ARRAY_BUFFER;
        check('glBindBuffer', ab, 1);
        check('glBufferData', ab, 17, source, GL.DYNAMIC_DRAW);
        for (const [offset, length, bits] of [[-1, 1, 1], [1, -1, 1], [0, 0, 1], [5, 13, 1],
            [0, 9, 0], [1, 1, 256], [0, 1, 5], [0, 1, 9], [0, 1, 17], [0, 1, 33], [0, 1, 66]])
        {
            assert.equal(check('glMapBufferRange', ab, offset, length, bits), 0);
        }
        check('glMapBufferARB', ab, 0xffff);
        const at = check('glMapBufferRange', ab, 3, 10, GL.MAP_WRITE_BIT|GL.MAP_FLUSH_EXPLICIT_BIT);
        assert.ok(at > 0);
        assert.equal(at%64, 3);
        assert.equal(queries(ab), at);
        assert.deepEqual([...rust.bytes.slice(at, at+10)], [4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
        assert.equal(check('glMapBuffer', ab, GL.READ_WRITE), 0);
        check('glGetBufferSubDataARB', ab, 0, 1, out);
        check('glBufferSubDataARB', ab, 1, 2, source);
        check('glBufferDataARB', ab, 8, source, GL.STATIC_DRAW);
        write(at, [55, 54, 53, 52, 51, 50, 49, 48, 47, 46]);
        check('glFlushMappedBufferRange', ab, 7, 4);
        check('glFlushMappedBufferRange', ab, 2, 4);
        check('glFlushMappedBufferRange', ab, 10, 0);
        assert.equal(check('glUnmapBufferARB', ab), 1);
        assert.equal(freed.length, 1);
        assert.equal(queries(ab), 0);
        check('glGetBufferSubData', ab, 0, 17, out);
        assert.deepEqual([...rust.bytes.slice(out, out+17)],
            [1, 2, 3, 4, 5, 53, 52, 51, 50, 10, 11, 12, 13, 14, 15, 16, 17]);
        check('glUnmapBuffer', ab);
        const full = check('glMapBufferARB', ab, GL.READ_WRITE);
        assert.equal(full%64, 0);
        assert.equal(queries(ab), full);
        check('glFlushMappedBufferRange', ab, 0, 2);
        write(full+16, [72]);
        assert.equal(check('glUnmapBuffer', ab), 1);
        check('glGetBufferSubData', ab, 16, 1, out);
        assert.equal(rust.bytes[out], 72);
        assert.equal(freed.length, 2);
    });

test('immutable storage permissions and named persistent maps match the JS guest', async t=>{
    const { check, write, queries, out, source, rust, js, freed } = await compareMaps(t);
    const ab = GL.ARRAY_BUFFER;
    check('glCreateBuffers', 3, out);
    check('glBindBuffer', ab, 1);
    for (const flags of [0x400, GL.MAP_PERSISTENT_BIT, GL.MAP_COHERENT_BIT|GL.MAP_WRITE_BIT])
    {
        check('glBufferStorage', ab, 16, source, flags);
    }
    check('glBufferStorage', ab, 0, 0, 0);
    check('glBufferStorage', ab, 16, source, GL.MAP_READ_BIT);
    queries(ab);
    check('glBufferStorage', ab, 4, 0, 0);
    check('glBufferData', ab, 16, source, GL.DYNAMIC_DRAW);
    check('glBufferSubData', ab, 0, 8, source);
    check('glMapBufferRange', ab, 0, 8, GL.MAP_WRITE_BIT);
    check('glMapBuffer', ab, GL.READ_WRITE);
    const read = check('glMapBuffer', ab, GL.READ_ONLY);
    assert.ok(read);
    assert.equal(queries(ab), read);
    assert.equal(check('glUnmapBuffer', ab), 1);
    const flags = GL.MAP_READ_BIT|GL.MAP_WRITE_BIT|GL.MAP_PERSISTENT_BIT|GL.MAP_COHERENT_BIT;
    check('glNamedBufferStorage', 2, 33000, 0, flags|GL.DYNAMIC_STORAGE_BIT);
    check('glBindBuffer', ab, 2);
    const map = check('glMapNamedBufferRange', 2, 13, 32800, flags|GL.MAP_FLUSH_EXPLICIT_BIT);
    assert.equal(map%64, 13);
    assert.equal(queries(ab), map);
    write(map+16382, [31, 32, 33, 34]);
    write(map+32799, [98]);
    check('glGetNamedBufferSubData', 2, 13+16382, 4, out);
    assert.deepEqual([...rust.bytes.slice(out, out+4)], [31, 32, 33, 34]);
    check('glGetBufferSubData', ab, 13+32799, 1, out);
    assert.equal(rust.bytes[out], 98);
    check('glNamedBufferSubData', 2, 11, 5, source);
    assert.deepEqual([...rust.bytes.slice(map, map+3)], [3, 4, 5]);
    check('glCopyNamedBufferSubData', 1, 2, 6, 13+32798, 4);
    assert.deepEqual([...rust.bytes.slice(map+32798, map+32800)], [7, 8]);
    assert.deepEqual(js.bytes.slice(map, map+32800), rust.bytes.slice(map, map+32800));
    write(map+10, [19, 20, 21]);
    check('glFlushMappedNamedBufferRange', 2, 10, 3);
    check('glUnmapNamedBuffer', 2);
    check('glGetBufferSubData', ab, 23, 3, out);
    assert.deepEqual([...rust.bytes.slice(out, out+3)], [19, 20, 21]);
    assert.equal(queries(ab), 0);
    const again = check('glMapNamedBuffer', 2, GL.WRITE_ONLY);
    assert.ok(again);
    write(source, [2, 0, 0, 0]);
    check('glDeleteBuffersARB', 1, source);
    assert.equal(freed.length, 3);
    check('glIsBuffer', 2);
});


test('JS, direct and worker refresh unrelated persistent writes before buffer operations',
    async t=>{
        const { check, write, out, source, rust } = await compareMaps(t);
        const bits = GL.MAP_WRITE_BIT | GL.MAP_PERSISTENT_BIT;
        const access = bits | GL.MAP_FLUSH_EXPLICIT_BIT;
        check('glCreateBuffers', 4, out);
        for (const id of [1, 2, 3])
        {
            check('glNamedBufferStorage', id, 16, source, bits);
        }
        check('glNamedBufferData', 4, 16, source, GL.DYNAMIC_DRAW);
        const map = id=>check('glMapNamedBufferRange', id, 3, 8, access);
        const a = map(1), b = map(2), c = map(3);
        assert.ok(a && b && c);
        write(a, [41]);
        write(b, [42]);
        write(c, [43]);
        check('glGetNamedBufferSubData', 4, 0, 1, out);
        // Explicit unmap discards writes after the last refresh.
        const finish = (id, address, expected)=>{
            write(address, [99]);
            assert.equal(check('glUnmapNamedBuffer', id), 1);
            check('glGetNamedBufferSubData', id, 2, 3, out);
            assert.deepEqual([...rust.bytes.slice(out, out+3)], [3, expected, 5]);
        };
        finish(2, b, 42);
        write(a, [51]);
        check('glNamedBufferSubData', 4, 0, 1, source);
        finish(1, a, 51);
        write(c, [53]);
        check('glCopyNamedBufferSubData', 4, 4, 0, 8, 1);
        finish(3, c, 53);
        const again = map(2);
        write(again, [62]);
        check('glClearNamedBufferData', 4, TEX.R8, GL.RED, GL.UNSIGNED_BYTE, 0);
        finish(2, again, 62);
    });

test('draws refresh persistent maps after deletion and skip ordinary explicit writes', async t=>{
    const { check, write, out, source, rust } = await compareMaps(t);
    const bits = GL.MAP_WRITE_BIT | GL.MAP_PERSISTENT_BIT;
    check('glCreateBuffers', 3, out);
    const maps = [];
    for (const id of [1, 2, 3])
    {
        check('glNamedBufferStorage', id, 8, source, bits);
        const access = (id === 2 ? GL.MAP_WRITE_BIT : bits) | GL.MAP_FLUSH_EXPLICIT_BIT;
        maps[id] = check('glMapNamedBufferRange', id, 0, 8, access);
        assert.ok(maps[id]);
    }
    write(source, [3, 0, 0, 0]);
    check('glDeleteBuffers', 1, source);
    write(maps[1], [70]);
    write(maps[2], [80]);
    check('glDrawArrays', GL.TRIANGLES, 0, 0);
    write(maps[1], [71]);
    check('glUnmapNamedBuffer', 1);
    check('glUnmapNamedBuffer', 2);
    check('glGetNamedBufferSubData', 1, 0, 1, out);
    assert.equal(rust.bytes[out], 70);
    check('glGetNamedBufferSubData', 2, 0, 1, out);
    assert.equal(rust.bytes[out], 1);
});

test('unchanged persistent vertices cause no queue write and changed words retain order', ()=>{
    const data = new Uint8Array(100000);
    const freed = [];
    const snapshots = [];
    const guest = {
        setBytes(at, src, start, n){ data.set(src.subarray(start, start+n), at); },
        snapshot(at, n, dst, start){
            snapshots.push([at, n]);
            dst.set(data.subarray(at, at+n), start);
        },
    };
    const { target, fake, play, wasm, state } = sink(guest, true, true,
        { allocate: ()=>4099, free: x=>freed.push(x) });
    const ab = GL.ARRAY_BUFFER;
    const at = state.byteOffset;
    wasm.defer_draws(at, true);
    assert.equal(play(0, record('glBindBuffer', ab, 12)), 1);
    const flags = GL.MAP_WRITE_BIT|GL.MAP_PERSISTENT_BIT;
    wasm.buffer_storage(at, ab, 33000, 0, flags);
    const addr = wasm.map_buffer(at, ab, 0, 33000, flags, false);
    assert.equal(addr, 4160);
    data[addr+16385] = 9;
    const draw = record('glDrawArrays', 4, 0, 3);
    assert.equal(play(0, record('glVertexPointer', 3, GL.FLOAT, 16, 0),
        record('glColorPointer', 4, GL.UNSIGNED_BYTE, 16, 12),
        record('glEnableClientState', GL.VERTEX_ARRAY),
        record('glEnableClientState', GL.COLOR_ARRAY), draw, draw), 6);
    assert.equal(snapshots.length, 6);
    assert.equal(fake.count('submit'), 0);
    data[addr+16386] = 11;
    assert.equal(play(0, draw, draw, record(1005)), 3);
    const vbo = fake.of('setVertexBuffer')[0].buffer;
    const uploads = ()=>fake.of('writeBuffer').filter(w=>w.buffer === vbo);
    assert.deepEqual(uploads().map(w=>[w.bufferOffset, ...w.bytes]),
        [[16384, 0, 9, 0, 0], [16384, 0, 9, 11, 0]]);
    assert.equal(play(0, draw, record(1005)), 2);
    assert.equal(uploads().length, 2);
    assert.equal(fake.count('draw'), 5);
    assert.equal(wasm.error(at, 0, 1), GL.NO_ERROR);
    assert.deepEqual(freed, []);
    target.close();
    assert.deepEqual(freed, [4099]);
    assert.deepEqual(fake.errors, []);
});

test('failed guest allocation leaves no map, exclusive maps reject draws until release', ()=>{
    let room = false;
    const freed = [];
    const { target, fake, play, wasm, state, said } = sink(portOver(new Uint8Array(65536)), true,
        true, { allocate: ()=>room ? 8192 : 0, free: block=>freed.push(block) });
    const ab = GL.ARRAY_BUFFER;
    const at = state.byteOffset;
    assert.equal(play(0, record('glBindBuffer', ab, 1),
        record('glBufferData', ab, 36, 0, GL.STATIC_DRAW),
        record('glVertexPointer', 3, GL.FLOAT, 0, 0),
        record('glEnableClientState', GL.VERTEX_ARRAY)), 4);
    const map = ()=>wasm.map_buffer(at, ab, 0, 0, GL.WRITE_ONLY, true);
    assert.equal(map(), 0);
    assert.equal(wasm.error(at, 0, 1), GL.OUT_OF_MEMORY);
    assert.ok(wasm.buffer_info(at, ab, GL.BUFFER_MAPPED, false));
    assert.equal(state[6104], 0);
    room = true;
    assert.equal(map(), 8192);
    assert.equal(play(0, triangle, record('glDrawArrays', 4, 0, 3)), 2);
    assert.ok(said.length > 0 && said.every(one=>/^a draw from a buffer that is mapped/.test(one)));
    assert.equal(wasm.error(at, 0, 1), GL.INVALID_OPERATION);
    assert.equal(fake.count('drawIndexed')+fake.count('draw'), 0);
    assert.equal(wasm.unmap_buffer(at, ab), 1);
    assert.deepEqual(freed, [8192]);
    assert.equal(play(0, triangle, record(1005)), 2);
    assert.equal(fake.count('drawIndexed'), 1);
    target.close();
    assert.deepEqual(freed, [8192]);
    assert.deepEqual(fake.errors, []);
});

test('all 33 buffer clear formats match guest JS bytes for scalar and packed pixels', async t=>{
    const { check, write, out, source, rust } = await compareMaps(t);
    const ab = GL.ARRAY_BUFFER;
    check('glBindBuffer', ab, 1);
    check('glBufferData', ab, 48, 0, GL.DYNAMIC_DRAW);
    const colours = [TEX.R8, TEX.R16, TEX.RG8, TEX.RG16, GL.RGBA8, GL.RGBA16, TEX.R16F,
        TEX.R32F, TEX.RG16F, TEX.RG32F, TEX.RGB32F, TEX.RGBA16F, TEX.RGBA32F];
    const integers = [TEX.R8I, TEX.R16I, TEX.R32I, TEX.R8UI, TEX.R16UI, TEX.R32UI,
        TEX.RG8I, TEX.RG16I, TEX.RG32I, TEX.RG8UI, TEX.RG16UI, TEX.RG32UI,
        TEX.RGB32I, TEX.RGB32UI, TEX.RGBA8I, TEX.RGBA16I, TEX.RGBA32I,
        TEX.RGBA8UI, TEX.RGBA16UI, TEX.RGBA32UI];
    const compare = (internal, format, type)=>{
        check('glClearBufferData', ab, internal, format, type, source);
        check('glGetBufferSubData', ab, 0, 48, out);
    };
    write(source, [0x55, 0x82, 0x11, 0x39, 0xe7, 0x7b, 0, 0xc0, 0, 0, 0, 0x3f, 1, 0, 0, 0x40]);
    for (const internal of [...colours, ...integers])
    {
        const integral = integers.includes(internal);
        const rgba = integral ? TEX.RGBA_INTEGER : GL.RGBA;
        const rgb = integral ? TEX.RGB_INTEGER : GL.RGB;
        for (const type of [GL.BYTE, GL.UNSIGNED_BYTE, GL.SHORT, GL.UNSIGNED_SHORT, GL.INT,
            GL.UNSIGNED_INT, GL.UNSIGNED_SHORT_4_4_4_4, GL.UNSIGNED_SHORT_4_4_4_4_REV,
            GL.UNSIGNED_SHORT_5_5_5_1, GL.UNSIGNED_SHORT_1_5_5_5_REV,
            GL.UNSIGNED_INT_8_8_8_8, GL.UNSIGNED_INT_8_8_8_8_REV,
            GL.UNSIGNED_INT_10_10_10_2, GL.UNSIGNED_INT_2_10_10_10_REV])
        {
            compare(internal, rgba, type);
        }
        for (const type of [GL.UNSIGNED_BYTE_3_3_2, TEX.UNSIGNED_BYTE_2_3_3_REV,
            GL.UNSIGNED_SHORT_5_6_5, GL.UNSIGNED_SHORT_5_6_5_REV])
        {
            compare(internal, rgb, type);
        }
        if (!integral)
        {
            compare(internal, rgb, TEX.UNSIGNED_INT_10F_11F_11F_REV);
            compare(internal, rgb, TEX.UNSIGNED_INT_5_9_9_9_REV);
            compare(internal, GL.BGRA, TEX.HALF_FLOAT);
            compare(internal, rgba, GL.FLOAT);
            for (const format of [GL.RED, GL.GREEN, GL.BLUE, GL.ALPHA, GL.LUMINANCE,
                GL.LUMINANCE_ALPHA, TEX.RG, GL.BGR, GL.BGRA])
            {
                compare(internal, format, GL.UNSIGNED_BYTE);
            }
        }
        else
        {
            compare(internal, TEX.BGRA_INTEGER, GL.UNSIGNED_INT);
            compare(internal, TEX.RG_INTEGER, GL.BYTE);
        }
    }
    compare(GL.RGBA8, GL.BGRA, GL.UNSIGNED_BYTE);
    assert.deepEqual([...rust.bytes.slice(out, out+4)], [0x11, 0x82, 0x55, 0x39]);
});

test('named clears preserve neighbours and persistent mappings, including null values', async t=>{
    const { check, source, rust, js, out } = await compareMaps(t);
    const ab = GL.ARRAY_BUFFER;
    check('glBindBuffer', ab, 1);
    const bits = GL.MAP_READ_BIT|GL.MAP_PERSISTENT_BIT;
    check('glBufferStorage', ab, 49, source, bits);
    const at = check('glMapBufferRange', ab, 1, 48, bits);
    assert.ok(at);
    check('glBindBuffer', ab, 2);
    check('glClearNamedBufferSubData', 1, TEX.R8, 3, 5, GL.RED, GL.UNSIGNED_BYTE, source);
    check('glClearNamedBufferSubData', 1, TEX.R8, 4, 3, GL.RED, GL.UNSIGNED_BYTE, 0);
    assert.deepEqual([...rust.bytes.slice(at, at+8)], [2, 3, 1, 0, 0, 0, 1, 9]);
    check('glClearNamedBufferData', 1, TEX.R8, GL.RED, GL.UNSIGNED_BYTE, source+2);
    assert.deepEqual(rust.bytes.slice(at, at+48), js.bytes.slice(at, at+48));
    assert.ok(rust.bytes.slice(at, at+48).every(v=>v === 3));
    check('glUnmapNamedBuffer', 1);
    check('glBufferData', ab, 49, source, GL.DYNAMIC_DRAW);
    check('glClearBufferData', ab, GL.RGBA8, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    for (const args of [[0, 0, 1], [TEX.R16, -2, 2], [TEX.R16, 1, 2], [TEX.R16, 0, 3],
        [TEX.R16, 48, 2], [TEX.R8, 49, 0], [TEX.R8, 0, -1]])
    {
        check('glClearBufferSubData', ab, ...args, GL.RED, GL.BYTE, source);
    }
    for (const args of [[0, GL.BYTE], [GL.RGB, 0], [TEX.RED_INTEGER, GL.FLOAT],
        [GL.RED, GL.UNSIGNED_SHORT_5_6_5], [GL.DEPTH_COMPONENT, GL.FLOAT],
        [GL.STENCIL_INDEX, GL.UNSIGNED_BYTE], [TEX.RED_INTEGER, GL.BYTE]])
    {
        check('glClearBufferData', ab, TEX.R8, ...args, 0);
    }
    check('glMapBuffer', ab, GL.READ_WRITE);
    check('glClearBufferData', ab, TEX.R8, GL.RED, GL.UNSIGNED_BYTE, 0);
    check('glUnmapBuffer', ab);
    check('glGetBufferSubData', ab, 0, 49, out);
    assert.deepEqual(rust.bytes.slice(out, out+49), rust.bytes.slice(source, source+49));
});

test('global and regional barriers match the reference masks and primitive rules', async t=>{
    const { check } = await compareMaps(t);
    for (const name of ['glMemoryBarrier', 'glMemoryBarrierByRegion'])
    {
        for (const bits of [0, 1, 4, 0x2c2c, 0xffff, 0x10000, 0xffffffff])
        {
            check(name, bits);
        }
        check('glBegin', GL.TRIANGLES);
        check(name, 4);
        check('glEnd');
    }
});

test('reusing a deleted uniform buffer name does not restore its indexed bindings', async t=>{
    const contexts = await libraries(t);
    const target = GL.UNIFORM_BUFFER;
    const out = 0x3000;
    const names = 0x3800;
    const check = compareGuests(contexts, out);
    const point = index=>[GL.UNIFORM_BUFFER_BINDING, GL.UNIFORM_BUFFER_START,
        GL.UNIFORM_BUFFER_SIZE].map(key=>check('glGetIntegeri_v', key, index, out));
    assert.equal(check('glGetIntegerv', GL.MAX_UNIFORM_BUFFER_BINDINGS, out), 24);
    assert.equal(check('glGetIntegerv', GL.UNIFORM_BUFFER_OFFSET_ALIGNMENT, out), 256);
    check('glGenBuffers', 2, names);
    check('glBindBufferBase', target, 0, 2);
    check('glBindBufferBase', target, 2, 1);
    check('glBindBufferRange', target, 23, 1, 256, 64);
    check('glBufferData', target, 320, 0, GL.STATIC_DRAW);
    assert.deepEqual(point(23), [1, 256, 64]);
    assert.deepEqual(point(2), [1, 0, 0]);
    // No intervening indexed query to discard the deleted object before reuse.
    check('glDeleteBuffers', 1, names);
    check('glBindBuffer', target, 1);
    assert.equal(check('glGetIntegerv', GL.UNIFORM_BUFFER_BINDING, out), 1);
    assert.equal(check('glGetBufferParameteriv', target, GL.BUFFER_SIZE, out), 0);
    assert.deepEqual(point(2), [0, 0, 0]);
    assert.deepEqual(point(23), [0, 0, 0]);
    assert.deepEqual(point(0), [2, 0, 0]);
    check('glBindBufferBase', target, 23, 1);
    assert.deepEqual(point(23), [1, 0, 0]);
});

test('indexed buffer ranges, general bindings and deletion agree across targets', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const names = 0x3800;
    const check = compareGuests(contexts, out);
    const point = (row, index)=>[row.binding, row.start, row.size]
        .map(key=>check('glGetIntegeri_v', key, index, out));
    assert.deepEqual([...INDEXED_BUFFER_TARGETS].map(([target, row])=>
        [target, row.points, row.alignment]), [
        [GL.UNIFORM_BUFFER, 24, 256], [GL.TRANSFORM_FEEDBACK_BUFFER, 4, 4],
        [GL.SHADER_STORAGE_BUFFER, 8, 256], [GL.ATOMIC_COUNTER_BUFFER, 1, 4],
    ]);
    check('glGenBuffers', 2, names);
    for (const [target, row] of INDEXED_BUFFER_TARGETS)
    {
        const last = row.points - 1;
        const size = target === GL.TRANSFORM_FEEDBACK_BUFFER ? 12 : 7;
        assert.equal(check('glGetIntegerv', row.limit, out), row.points);
        if (row.alignmentQuery)
        {
            assert.equal(check('glGetIntegerv', row.alignmentQuery, out), row.alignment);
        }
        assert.deepEqual(point(row, last), [0, 0, 0]);
        check('glBindBufferRange', target, last, 2, row.alignment, size);
        assert.equal(check('glGetIntegerv', row.binding, out), 2);
        assert.deepEqual(point(row, last), [2, row.alignment, size]);
        for (const getter of ['glGetInteger64i_v', 'glGetFloati_v', 'glGetDoublei_v',
            'glGetBooleani_v'])
        {
            for (const key of [row.binding, row.start, row.size])
            {
                check(getter, key, last, out);
            }
        }
        check('glBindBufferBase', target, last, 1);
        assert.deepEqual(point(row, last), [1, 0, 0]);
        assert.equal(check('glGetIntegerv', row.binding, out), 1);
        check('glBindBufferRange', target, last, 0, -1, -4);
        assert.deepEqual(point(row, last), [0, 0, 0]);
        assert.equal(check('glGetIntegerv', row.binding, out), 0);
        check('glBindBufferRange', target, last, 1, row.alignment, size);
        if (last)
        {
            check('glBindBufferRange', target, 0, 2, 0, row.points * 4);
            check('glBindBuffer', target, 1);
        }
    }
    check('glDeleteBuffers', 1, names);
    check('glBindBuffer', GL.ARRAY_BUFFER, 1);
    for (const row of INDEXED_BUFFER_TARGETS.values())
    {
        assert.equal(check('glGetIntegerv', row.binding, out), 0);
        assert.deepEqual(point(row, row.points - 1), [0, 0, 0]);
        if (row.points > 1)
        {
            assert.deepEqual(point(row, 0), [2, 0, row.points * 4]);
        }
    }
});

test('guest buffer multibind updates valid entries only and preserves general bindings', async t=>{
    const names = 0x3800, offsets = 0x3900, sizes = 0x3a00, out = 0x3000;
    const exercise = ({ call, bytes })=>{
        const write = (at, values)=>new Int32Array(bytes.buffer, bytes.byteOffset+at,
            values.length).set(values);
        const expect = (error, name, ...args)=>{
            const result = call(name, ...args);
            assert.equal(call('glGetError'), error, name + ' ' + args.join(','));
            return result;
        };
        const ok = (...args)=>expect(GL.NO_ERROR, ...args);
        const get = (name, ...args)=>{
            bytes.fill(0xcc, out, out+4);
            ok(name, ...args, out);
            return new DataView(bytes.buffer, bytes.byteOffset).getUint32(out, true);
        };
        ok('glCreateBuffers', 3, names);
        ok('glGenBuffers', 1, names+12);
        const base = 'glBindBuffersBase', range = 'glBindBuffersRange';
        expect(GL.INVALID_ENUM, base, GL.ARRAY_BUFFER, 0, 1, names);
        for (const [target, row] of INDEXED_BUFFER_TARGETS)
        {
            const last = row.points - 1;
            const point = index=>[row.binding, row.start, row.size]
                .map(key=>get('glGetIntegeri_v', key, index));
            const general = ()=>assert.equal(get('glGetIntegerv', row.binding), 3);
            const a = row.alignment;
            ok('glBindBuffer', target, 3);
            write(names, [1, 2, 1]);
            write(offsets, [a, 0, 2*a]);
            write(sizes, [12, 4, 8]);
            ok(range, target, last, 1, names, offsets, sizes);
            assert.deepEqual(point(last), [1, a, 12]);
            general();
            ok(base, target, row.points, 0, names);
            for (const [first, count] of [[last, 2], [-1, 1], [0, -1], [0, 0x7fffffff]])
            {
                expect(GL.INVALID_OPERATION, range, target, first, count, names, offsets, sizes);
            }
            ok('glBegin', GL.TRIANGLES);
            expect(GL.INVALID_OPERATION, base, target, last, 1, 0);
            ok('glEnd');
            assert.deepEqual(point(last), [1, a, 12]);
            if (last >= 2)
            {
                ok('glBindBufferRange', target, last-1, 3, a, 16);
                write(names, [2, 4, 2]);
                expect(GL.INVALID_OPERATION, base, target, last-2, 3, names);
                assert.equal(ok('glIsBuffer', 4), GL.FALSE);
                assert.deepEqual(point(last-2), [2, 0, 0]);
                assert.deepEqual(point(last-1), [3, a, 16]);
                assert.deepEqual(point(last), [2, 0, 0]);
                general();
                write(names, [1, 2, 1]);
                for (const [offset, size] of [[-a, 4], [a-1, 4], [0, -4], [0, 0],
                    ...(row.sizeAlignment ? [[0, 5]] : [])])
                {
                    write(offsets, [a, offset, 2*a]);
                    write(sizes, [12, size, 8]);
                    expect(GL.INVALID_VALUE, range, target, last-2, 3, names, offsets, sizes);
                    assert.deepEqual(point(last-2), [1, a, 12]);
                    assert.deepEqual(point(last-1), [3, a, 16]);
                    assert.deepEqual(point(last), [1, 2*a, 8]);
                }
                // An invalid name after a bad range must not replace its error.
                write(names, [1, -1, 2]);
                write(offsets, [-a, 0, a]);
                write(sizes, [4, 4, 8]);
                expect(GL.INVALID_VALUE, range, target, last-2, 3, names, offsets, sizes);
                assert.deepEqual(point(last-2), [1, a, 12]);
                assert.deepEqual(point(last-1), [3, a, 16]);
                assert.deepEqual(point(last), [2, a, 8]);
                write(names, [0, -1, 2]);
                write(offsets, [-1, -1, a]);
                write(sizes, [5, -4, 8]);
                expect(GL.INVALID_OPERATION, range, target, last-2, 3, names, offsets, sizes);
                assert.deepEqual(point(last-2), [0, 0, 0]);
                assert.deepEqual(point(last-1), [3, a, 16]);
                assert.deepEqual(point(last), [2, a, 8]);
                write(names, [1, 2]);
                ok(base, target, last-2, 2, names);
                ok(base, target, last-2, 2, 0);
                assert.deepEqual(point(last-2), [0, 0, 0]);
                assert.deepEqual(point(last-1), [0, 0, 0]);
                assert.deepEqual(point(last), [2, a, 8]);
            }
            ok(range, target, last, 1, 0, 0, 0);
            assert.deepEqual(point(last), [0, 0, 0]);
            general();
            write(names, [1]);
            ok(base, target, last, 1, names);
            assert.deepEqual(point(last), [1, 0, 0]);
        }
        ok('glDeleteBuffers', 1, names);
        ok('glBindBuffer', GL.ARRAY_BUFFER, 1);
        for (const row of INDEXED_BUFFER_TARGETS.values())
        {
            assert.equal(get('glGetIntegeri_v', row.binding, row.points-1), 0);
            assert.equal(get('glGetIntegerv', row.binding), 3);
        }
    };
    const [js, direct, worker] = await libraries(t);
    await t.test('JS reference', ()=>exercise(js));
    await t.test('direct Rust', ()=>exercise(direct));
    await t.test('recorded worker', ()=>exercise(worker));
});

test('invalid indexed buffer calls preserve bindings and query destinations', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const check = compareGuests(contexts, out);
    const invalid = (error, name, ...args)=>{
        for (const { call, bytes } of contexts)
        {
            bytes.fill(0xcc, out, out+8);
            call(name, ...args);
            assert.equal(call('glGetError'), error, name + ' ' + args.join(','));
            assert.ok(bytes.subarray(out, out+8).every(byte=>byte === 0xcc));
        }
    };
    invalid(GL.INVALID_ENUM, 'glBindBufferBase', GL.ARRAY_BUFFER, 0, 7);
    invalid(GL.INVALID_ENUM, 'glBindBufferRange', GL.ARRAY_BUFFER, 0, 7, 0, 4);
    invalid(GL.INVALID_ENUM, 'glGetIntegeri_v', GL.ARRAY_BUFFER_BINDING, 24, out);
    for (const [target, row] of INDEXED_BUFFER_TARGETS)
    {
        check('glBindBufferRange', target, 0, 1, row.alignment, 8);
        for (const index of [-1, row.points])
        {
            invalid(GL.INVALID_VALUE, 'glBindBufferBase', target, index, 7);
            invalid(GL.INVALID_VALUE, 'glBindBufferRange', target, index, 7, 0, 4);
            for (const key of [row.binding, row.start, row.size])
            {
                invalid(GL.INVALID_VALUE, 'glGetInteger64i_v', key, index, out);
            }
        }
        for (const [offset, size] of [[-row.alignment, 4], [row.alignment - 1, 4],
            [0, 0], [0, -4]])
        {
            invalid(GL.INVALID_VALUE, 'glBindBufferRange', target, 0, 7, offset, size);
        }
        if (target === GL.TRANSFORM_FEEDBACK_BUFFER)
        {
            invalid(GL.INVALID_VALUE, 'glBindBufferRange', target, 0, 7, 0, 5);
            invalid(GL.INVALID_VALUE, 'glBindBufferRange', target, 0, 0, 0, 5);
        }
        check('glBegin', GL.TRIANGLES);
        invalid(GL.INVALID_OPERATION, 'glBindBufferBase', target, 0, 7);
        invalid(GL.INVALID_OPERATION, 'glBindBufferRange', target, 0, 7, 0, 4);
        invalid(GL.INVALID_OPERATION, 'glGetIntegeri_v', row.binding, 0, out);
        check('glEnd');
        assert.equal(check('glGetIntegerv', row.binding, out), 1);
        assert.deepEqual([row.binding, row.start, row.size]
            .map(key=>check('glGetIntegeri_v', key, 0, out)), [1, row.alignment, 8]);
        check('glBindBufferBase', target, 0, 0);
        assert.equal(check('glGetIntegeri_v', row.binding, 0, out), 0);
    }
    assert.equal(compareGuests(contexts, out, true)('glIsBuffer', 7), GL.FALSE);
});

test('generic buffer bindings are independent and deletion resets every alias', async t=>{
    const { check, write, source, out, rust } = await compareMaps(t);
    const targets = [[GL.ARRAY_BUFFER, GL.ARRAY_BUFFER_BINDING],
        [GL.ELEMENT_ARRAY_BUFFER, GL.ELEMENT_ARRAY_BUFFER_BINDING],
        [GL.COPY_READ_BUFFER, GL.COPY_READ_BUFFER], [GL.COPY_WRITE_BUFFER, GL.COPY_WRITE_BUFFER],
        [GL.UNIFORM_BUFFER, GL.UNIFORM_BUFFER_BINDING],
        [GL.DRAW_INDIRECT_BUFFER, GL.DRAW_INDIRECT_BUFFER_BINDING],
        [GL.DISPATCH_INDIRECT_BUFFER, GL.DISPATCH_INDIRECT_BUFFER_BINDING],
        [GL.SHADER_STORAGE_BUFFER, GL.SHADER_STORAGE_BUFFER_BINDING],
        [GL.ATOMIC_COUNTER_BUFFER, GL.ATOMIC_COUNTER_BUFFER_BINDING],
        [GL.PARAMETER_BUFFER, GL.PARAMETER_BUFFER_BINDING],
        [GL.PIXEL_PACK_BUFFER, GL.PIXEL_PACK_BUFFER_BINDING],
        [GL.PIXEL_UNPACK_BUFFER, GL.PIXEL_UNPACK_BUFFER_BINDING],
        [GL.QUERY_BUFFER, GL.QUERY_BUFFER_BINDING], [GL.TEXTURE_BUFFER, GL.TEXTURE_BUFFER],
        [GL.TRANSFORM_FEEDBACK_BUFFER, GL.TRANSFORM_FEEDBACK_BUFFER_BINDING]];
    for (const [k, [target, key]] of targets.entries())
    {
        check('glGetIntegerv', key, out);
        assert.equal(new DataView(rust.bytes.buffer).getUint32(out, true), 0);
        check('glBindBuffer', target, k+1);
        check('glBufferData', target, 8, source+k, GL.STATIC_DRAW);
    }
    for (const [k, [target, key]] of targets.entries())
    {
        check('glGetIntegerv', key, out);
        assert.equal(new DataView(rust.bytes.buffer).getUint32(out, true), k+1);
        check('glGetBufferSubData', target, 0, 8, out);
        assert.equal(rust.bytes[out], k+1);
        check('glCopyBufferSubData', target, GL.COPY_WRITE_BUFFER, 0, 4, 4);
        check('glGetNamedBufferSubData', 4, 4, 4, out);
        assert.equal(rust.bytes[out], k+1);
    }
    for (const [target] of targets)
    {
        check('glBindBuffer', target, 1);
    }
    write(source, [1, 0, 0, 0]);
    check('glDeleteBuffers', 1, source);
    for (const [, key] of targets)
    {
        check('glGetIntegerv', key, out);
        assert.equal(new DataView(rust.bytes.buffer).getUint32(out, true), 0);
    }
});

test('guest pixel store settings, defaults and rejected changes agree with JS', async t=>{
    const { check, out } = await compareMaps(t);
    for (const key of [GL.PACK_ALIGNMENT, GL.PACK_LSB_FIRST, GL.PACK_SWAP_BYTES,
        GL.PACK_ROW_LENGTH, GL.PACK_SKIP_ROWS, GL.PACK_SKIP_PIXELS,
        GL.UNPACK_ALIGNMENT, GL.UNPACK_LSB_FIRST, GL.UNPACK_SWAP_BYTES,
        GL.UNPACK_ROW_LENGTH, GL.UNPACK_SKIP_ROWS, GL.UNPACK_SKIP_PIXELS,
        TEX.PACK_SKIP_IMAGES, TEX.PACK_IMAGE_HEIGHT, TEX.UNPACK_SKIP_IMAGES,
        TEX.UNPACK_IMAGE_HEIGHT])
    {
        check('glGetIntegerv', key, out);
        for (const n of [1, 2, 4, 8, 0, 7, -1])
        {
            check('glPixelStorei', key, n);
            check('glGetIntegerv', key, out);
        }
        check('glPixelStoref', key, 0x3fc00000);
        check('glGetFloatv', key, out);
    }
    check('glPixelStorei', 0xdead, 1);
    check('glBegin', GL.TRIANGLES);
    check('glPixelStorei', GL.UNPACK_ALIGNMENT, 1);
    check('glEnd');
});

test('zero unpack offset, subimages, row skips and packed pixels stay in the GL store', ()=>{
    const { play, state, wasm, fake, target } = sink(undefined, true, true);
    const pbo = GL.PIXEL_UNPACK_BUFFER;
    const words = [0x04030201, 0x08070605, 0x0c0b0a09, 0x100f0e0d,
        0x14131211, 0x18171615, 0x1c1b1a19, 0x201f1e1d];
    const store = (k, n)=>wasm.pixel_store(state.byteOffset, k, n);
    const error = ()=>wasm.error(state.byteOffset, 0, 1);
    assert.equal(play(0, record('glBindBuffer', pbo, 2),
        record('glBufferData', pbo, 32, 1, GL.STATIC_DRAW, ...words),
        record('glBindTexture', GL.TEXTURE_2D, 5),
        record(1000, GL.TEXTURE_2D, 0, GL.RGBA8, 2, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0)), 4);
    assert.equal(error(), 0);
    const first = fake.of('writeTexture')[0];
    assert.deepEqual([...first.bytes], Array.from({ length: 16 }, (_, i)=>i+1));
    const sub = (fmt, type, at)=>play(0, record(1008, GL.TEXTURE_2D, 0, 0, 0, 1, 2,
        fmt, type, at));
    store(GL.UNPACK_SKIP_ROWS, 1);
    store(GL.UNPACK_SKIP_PIXELS, 1);
    store(GL.UNPACK_ROW_LENGTH, 2);
    sub(GL.RGBA, GL.UNSIGNED_BYTE, 0);
    const next = fake.of('writeTexture')[1];
    assert.equal(next.layout.bytesPerRow, 8);
    assert.deepEqual([...next.bytes.subarray(0, 12)], Array.from({ length: 12 }, (_, i)=>i+13));
    sub(GL.BGR, GL.UNSIGNED_BYTE, 1);
    assert.deepEqual([...fake.of('writeTexture')[2].bytes], [15, 14, 13, 255, 23, 22, 21, 255]);
    assert.equal(error(), 0);
    sub(GL.RGBA, GL.UNSIGNED_BYTE, 9);
    assert.equal(error(), GL.INVALID_OPERATION);
    sub(GL.RGB, GL.UNSIGNED_SHORT_5_6_5, 1);
    assert.equal(error(), GL.INVALID_OPERATION);
    store(GL.UNPACK_ROW_LENGTH, 0x7fffffff);
    sub(GL.RGBA, GL.UNSIGNED_BYTE, 0);
    assert.equal(error(), GL.INVALID_OPERATION);
    assert.equal(fake.count('writeTexture'), 3);
    store(GL.UNPACK_SKIP_ROWS, 0);
    store(GL.UNPACK_SKIP_PIXELS, 0);
    store(GL.UNPACK_ROW_LENGTH, 0);
    store(GL.UNPACK_SWAP_BYTES, 1);
    store(GL.UNPACK_ALIGNMENT, 2);
    play(0, record('glBufferSubData', pbo, 0, 4, 1, 0xe00700f8));
    sub(GL.RGB, GL.UNSIGNED_SHORT_5_6_5, 0);
    assert.deepEqual([...fake.of('writeTexture')[3].bytes], [255, 0, 0, 255, 0, 255, 0, 255]);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('BC1 blocks at offset zero decode from a PBO even with ordinary client skips set', ()=>{
    const { play, state, wasm, fake, target } = sink(undefined, true, true);
    const pbo = GL.PIXEL_UNPACK_BUFFER;
    wasm.pixel_store(state.byteOffset, GL.UNPACK_SKIP_ROWS, 100);
    play(0, record('glBindBuffer', pbo, 3),
        record('glBufferData', pbo, 8, 1, GL.STATIC_DRAW, 0xf800, 0),
        record('glBindTexture', GL.TEXTURE_2D, 17),
        record(1001, GL.TEXTURE_2D, 0, 0x83f1, 4, 4, 0, 8, 0));
    const [image] = fake.of('writeTexture');
    assert.equal(image.bytes.length, 64);
    assert.deepEqual([...image.bytes.slice(0, 4)], [255, 0, 0, 255]);
    play(0, record(1001, GL.TEXTURE_2D, 0, 0x83f1, 4, 4, 0, 8, 1));
    assert.equal(wasm.error(state.byteOffset, 0, 1), GL.INVALID_OPERATION);
    assert.equal(fake.count('writeTexture'), 1);
    target.close();
});

test('JS, direct and worker GL check packed read sizes before rejecting the type', async t=>{
    const out = 0x3000;
    const cases = [
        [GL.RGB, GL.UNSIGNED_BYTE_3_3_2, 1],
        [GL.RGB, GL.UNSIGNED_SHORT_5_6_5, 2],
        [GL.BGR, GL.UNSIGNED_SHORT_5_6_5_REV, 2],
        [GL.RGBA, GL.UNSIGNED_SHORT_4_4_4_4, 2],
        [GL.BGRA, GL.UNSIGNED_SHORT_4_4_4_4_REV, 2],
        [GL.RGBA, GL.UNSIGNED_SHORT_5_5_5_1, 2],
        [GL.BGRA, GL.UNSIGNED_SHORT_1_5_5_5_REV, 2],
        [GL.RGBA, GL.UNSIGNED_INT_8_8_8_8, 4],
        [GL.BGRA, GL.UNSIGNED_INT_8_8_8_8_REV, 4],
        [GL.RGBA, GL.UNSIGNED_INT_10_10_10_2, 4],
        [GL.BGRA, GL.UNSIGNED_INT_2_10_10_10_REV, 4],
    ];
    for (const { call, bytes } of await libraries(t))
    {
        bytes.fill(0xa5, out, out+64);
        call('glPixelStorei', GL.PACK_ALIGNMENT, 8);
        call('glPixelStorei', GL.PACK_ROW_LENGTH, 3);
        call('glPixelStorei', GL.PACK_SKIP_ROWS, 1);
        call('glPixelStorei', GL.PACK_SKIP_PIXELS, 1);
        for (const [format, type, unit] of cases)
        {
            const args = [0, 0, 2, 2, format, type];
            const size = 2 * Math.ceil(3 * unit / 8) * 8 + 3 * unit;
            await call('glReadPixels', ...args, out);
            assert.equal(call('glGetError'), GL.INVALID_ENUM);
            await call('glReadnPixels', ...args, size-1, out);
            assert.equal(call('glGetError'), GL.INVALID_OPERATION);
            await call('glReadnPixels', ...args, size, out);
            assert.equal(call('glGetError'), GL.INVALID_ENUM);
        }
        // A mismatched component count has no measurable layout.
        await call('glReadnPixels', 0, 0, 2, 2, GL.RGBA, GL.UNSIGNED_SHORT_5_6_5, 0, out);
        assert.equal(call('glGetError'), GL.INVALID_ENUM);
        // The legacy row layout excludes reversed 2/3/3.
        await call('glReadnPixels', 0, 0, 2, 2, GL.RGB, 0x8362, 0, out);
        assert.equal(call('glGetError'), GL.INVALID_ENUM);
        const large = [0, 0, 1, 2, GL.RGBA, GL.UNSIGNED_INT_8_8_8_8];
        call('glPixelStorei', GL.PACK_ROW_LENGTH, 0x7fffffff);
        await call('glReadPixels', ...large, out);
        assert.equal(call('glGetError'), GL.INVALID_ENUM);
        await call('glReadnPixels', ...large, 0x7fffffff, out);
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        call('glPixelStorei', GL.PACK_SKIP_ROWS, 0);
        await call('glReadnPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_INT_8_8_8_8, 8, out);
        assert.equal(call('glGetError'), GL.INVALID_ENUM);
        await call('glReadPixels', 0, 0, 1, 1, GL.DEPTH_COMPONENT, GL.UNSIGNED_SHORT_5_6_5, out);
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        assert.ok(bytes.slice(out, out+64).every(v=>v === 0xa5));
    }
});

test('guest readbacks honour PBO offset, skipped bytes and the robust size limit', async t=>{
    const { rust, source, out } = await compareMaps(t);
    const { call, bytes } = rust;
    const pbo = GL.PIXEL_PACK_BUFFER;
    call('glBindBuffer', pbo, 1);
    call('glBufferData', pbo, 32, source, GL.DYNAMIC_DRAW);
    call('glPixelStorei', GL.PACK_SKIP_PIXELS, 1);
    call('glPixelStorei', GL.PACK_ROW_LENGTH, 2);
    call('glPixelStorei', GL.PACK_SKIP_ROWS, 1);
    const pixels = [0, 0, 1, 2, GL.RGB, GL.UNSIGNED_BYTE];
    bytes.fill(0x71, 0, 32);
    await call('glReadnPixels', ...pixels, 21, 1);
    assert.equal(call('glGetError'), GL.INVALID_OPERATION);
    await call('glReadPixels', ...pixels, 11);
    assert.equal(call('glGetError'), GL.INVALID_OPERATION);
    await call('glReadnPixels', ...pixels, 22, 1);
    assert.equal(call('glGetError'), 0);
    call('glGetBufferSubData', pbo, 0, 32, out);
    const expected = bytes.slice(source, source+32);
    expected.fill(0, 12, 15);
    expected.fill(0, 20, 23);
    assert.deepEqual(bytes.slice(out, out+32), expected);
    assert.ok(bytes.slice(0, 32).every(v=>v === 0x71));
    call('glPixelStorei', GL.PACK_SKIP_ROWS, 0);
    call('glPixelStorei', GL.PACK_SKIP_PIXELS, 0);
    call('glPixelStorei', GL.PACK_ROW_LENGTH, 0);
    await call('glReadPixels', ...pixels, 0);
    call('glGetBufferSubData', pbo, 0, 8, out);
    assert.deepEqual([...bytes.slice(out, out+8)], [0, 0, 0, 4, 0, 0, 0, 8]);
    call('glBindBuffer', pbo, 0);
    bytes.fill(0x94, out, out+8);
    await call('glReadPixels', ...pixels, out);
    assert.deepEqual([...bytes.slice(out, out+8)], [0, 0, 0, 0, 0, 0, 0, 0x94]);
    assert.equal(call('glGetError'), 0);
});

test('exclusive maps reject transfers, persistent pack writes mirror to the guest', async t=>{
    const { rust, source } = await compareMaps(t);
    const { call, bytes } = rust;
    const pack = GL.PIXEL_PACK_BUFFER;
    const unpack = GL.PIXEL_UNPACK_BUFFER;
    call('glBindBuffer', pack, 1);
    call('glBindBuffer', unpack, 1);
    call('glBindTexture', GL.TEXTURE_2D, 1);
    call('glBufferData', pack, 16, source, GL.STATIC_DRAW);
    const at = call('glMapBuffer', pack, GL.READ_WRITE);
    assert.ok(at);
    call('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA8, 2, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    assert.equal(call('glGetError'), GL.INVALID_OPERATION);
    await call('glReadPixels', 0, 0, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    assert.equal(call('glGetError'), GL.INVALID_OPERATION);
    call('glUnmapBuffer', pack);
    call('glBindBuffer', pack, 2);
    const bits = GL.MAP_PERSISTENT_BIT|GL.MAP_READ_BIT;
    call('glBufferStorage', pack, 16, source, bits);
    const dest = call('glMapBufferRange', pack, 0, 16, bits);
    assert.ok(dest);
    const reading = call('glReadPixels', -1, 0, 2, 1, GL.RGBA, GL.UNSIGNED_BYTE, 1);
    call('glBindBuffer', pack, 1);
    call('glPixelStorei', GL.PACK_SKIP_PIXELS, 2);
    await reading;
    assert.equal(call('glGetError'), 0);
    assert.deepEqual([...bytes.slice(dest, dest+10)], [1, 0, 0, 0, 0, 0, 0, 0, 0, 10]);
});


test('compressed PBO updates target a block without reallocating the level', ()=>{
    const { play, state, wasm, fake, target } = sink(undefined, true, true);
    const pbo = GL.PIXEL_UNPACK_BUFFER;
    const err = ()=>wasm.error(state.byteOffset, 0, 1);
    play(0, record('glBindBuffer', pbo, 3),
        record('glBufferData', pbo, 16, 1, GL.STATIC_DRAW, 0xf800, 0, 0x7e0, 0),
        record('glBindTexture', GL.TEXTURE_2D, 17),
        record(1001, GL.TEXTURE_2D, 0, 0x83f1, 8, 4, 0, 16, 0));
    const sub = (x, format, size, offset)=>play(0,
        record(1021, GL.TEXTURE_2D, 0, x, 0, 4, 4, format, size, offset));
    sub(4, 0x83f1, 8, 0);
    assert.equal(err(), 0);
    sub(0, 0x83f1, 8, 8);
    const [image, right, left] = fake.of('writeTexture');
    assert.equal(image.destination.texture, right.destination.texture);
    assert.equal(image.destination.texture, left.destination.texture);
    assert.deepEqual(Object.values(right.destination.origin), [4, 0, 0]);
    assert.deepEqual([...right.bytes.slice(0, 4)], [255, 0, 0, 255]);
    assert.deepEqual([...left.bytes.slice(0, 4)], [0, 255, 0, 255]);
    for (const [x, format, size, offset, code] of [[2, 0x83f1, 8, 0, GL.INVALID_VALUE],
        [8, 0x83f1, 8, 0, GL.INVALID_VALUE], [0, 0x83f1, 9, 0, GL.INVALID_VALUE],
        [0, 0x83f2, 16, 0, GL.INVALID_OPERATION], [0, 0x83f1, 8, 9, GL.INVALID_OPERATION],
        [0, GL.RGBA, 8, 0, GL.INVALID_ENUM]])
    {
        sub(x, format, size, offset);
        assert.equal(err(), code);
    }
    assert.equal(fake.count('writeTexture'), 3);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('pending readback cannot overwrite an orphaned pack store or a reused name', async t=>{
    const { rust, source, out } = await compareMaps(t);
    const { call, bytes } = rust;
    const target = GL.PIXEL_PACK_BUFFER;
    const read = ()=>call('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    call('glBindBuffer', target, 1);
    call('glBufferData', target, 12, source, GL.DYNAMIC_DRAW);
    for (const deleted of [false, true])
    {
        const ready = read();
        if (deleted)
        {
            new DataView(bytes.buffer).setUint32(out, 1, true);
            call('glDeleteBuffers', 1, out);
            call('glBindBuffer', target, 1);
        }
        call('glBufferData', target, 12, source+4, GL.DYNAMIC_DRAW);
        await ready;
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        call('glGetBufferSubData', target, 0, 12, out);
        assert.deepEqual(bytes.slice(out, out+12), bytes.slice(source+4, source+16));
    }
    await read();
    assert.equal(call('glGetError'), 0);
    call('glGetBufferSubData', target, 0, 6, out);
    assert.deepEqual([...bytes.slice(out, out+6)], [0, 0, 0, 0, 9, 10]);
});

test('readback validates offsets before dispatch and reverses the requested float bytes', ()=>{
    const { memory, wasm, indices, state, play } = context();
    const src = indices.byteOffset;
    const plan = src-2*1024*1024;
    wasm.encoder_init(plan);
    wasm.attach_buffers(state.byteOffset, plan);
    const error = ()=>wasm.error(state.byteOffset, 0, 1);
    const call = (w, h, format, type, ...extra)=>
        play(record(1006, 0, 0, w, h, format, type, ...extra));
    call(-1, 1, GL.RGBA, GL.UNSIGNED_BYTE);
    assert.equal(error(), GL.INVALID_VALUE);
    call(1, 1, GL.STENCIL_INDEX, GL.UNSIGNED_BYTE);
    assert.equal(error(), GL.INVALID_OPERATION);
    call(1, 1, GL.RGBA, GL.BYTE);
    assert.equal(error(), GL.INVALID_ENUM);
    call(1, 1, GL.RGBA, GL.FLOAT, 0xfffffff8, 16, 1);
    assert.equal(error(), GL.INVALID_OPERATION);
    call(1, 1, GL.RGBA, GL.FLOAT, 0, 15);
    assert.equal(error(), GL.INVALID_OPERATION);
    wasm.pixel_store(state.byteOffset, GL.PACK_SWAP_BYTES, 1);
    new Uint8Array(memory.buffer, src, 4).set([0, 0, 0, 255]);
    call(1, 1, GL.ALPHA, GL.FLOAT);
    assert.ok(wasm.finish_pixels(state.byteOffset, src, 260));
    assert.deepEqual([...new Uint8Array(memory.buffer, src+256, 4)], [0x3f, 0x80, 0, 0]);
});

test('fog vectors, coordinates and hints match JS through the guest ABI', async t=>{
    const { check, write, source, out } = await compareMaps(t);
    const query = key=>{
        for (const n of ['glGetIntegerv', 'glGetFloatv', 'glGetDoublev', 'glGetBooleanv'])
        {
            check(n, key, out);
        }
    };
    const state = ()=>{
        for (const key of [GL.FOG, GL.FOG_MODE, GL.FOG_DENSITY, GL.FOG_START, GL.FOG_END,
            GL.FOG_INDEX, GL.FOG_COLOR, GL.FOG_COORDINATE_SOURCE, GL.CURRENT_FOG_COORDINATE])
        {
            query(key);
        }
    };
    state();
    check('glEnable', GL.FOG);
    check('glIsEnabled', GL.FOG);
    check('glFogi', GL.FOG_MODE, GL.EXP2);
    check('glFogf', GL.FOG_DENSITY, ...floats(0.75));
    check('glFogi', GL.FOG_START, -13);
    check('glFogi', GL.FOG_END, 16777217);
    check('glFogf', GL.FOG_INDEX, ...floats(-0.25));
    check('glFogCoorddEXT', ...doubles(0.123456789));
    check('glFogi', GL.FOG_COORDINATE_SOURCE, GL.FOG_COORDINATE);
    write(source, new Uint8Array(new Int32Array([-1, 123456789, 0x7fffffff, 0]).buffer));
    check('glFogiv', GL.FOG_COLOR, source);
    state();
    write(source, new Uint8Array(new Float32Array([1.5, 0.125, -1, 0.75]).buffer));
    check('glFogfv', GL.FOG_COLOR, source);
    check('glFogCoordfvEXT', source);
    check('glFogf', GL.FOG_COLOR, ...floats(1));
    check('glFogf', GL.FOG_DENSITY, ...floats(-1));
    check('glFogf', GL.FOG_MODE, ...floats(GL.EXP + 0.5));
    check('glFogi', GL.FOG_COORDINATE_SOURCE, GL.FOG);
    check('glDisable', GL.FOG);
    state();
    for (const hint of [GL.FOG_HINT, GL.POINT_SMOOTH_HINT, GL.LINE_SMOOTH_HINT,
        GL.POLYGON_SMOOTH_HINT, GL.PERSPECTIVE_CORRECTION_HINT, GL.GENERATE_MIPMAP_HINT,
        GL.TEXTURE_COMPRESSION_HINT, GL.FRAGMENT_SHADER_DERIVATIVE_HINT])
    {
        query(hint);
        check('glHint', hint, GL.NICEST);
        check('glHint', hint, 0);
        query(hint);
    }
    check('glHint', GL.FOG, GL.FASTEST);
    check('glBegin', GL.TRIANGLES);
    check('glFogCoordfEXT', ...floats(-2));
    check('glFogi', GL.FOG_MODE, GL.LINEAR);
    check('glHint', GL.FOG_HINT, GL.FASTEST);
    check('glEnd');
    state();
});

test('fog and alpha pipeline keys separate equations and reuse changed uniforms', ()=>{
    const c = context();
    const f = (key, n)=>record('glFogf', key, ...floats(n));
    const a = (func, n)=>record('glAlphaFunc', func, ...floats(n));
    const commands = [triangle, record('glEnable', GL.FOG), triangle,
        f(GL.FOG_DENSITY, 2), record('glFogfv', GL.FOG_COLOR, 0, ...floats(1, 0, 0, 1)),
        triangle, f(GL.FOG_MODE, GL.LINEAR), triangle,
        f(GL.FOG_COORDINATE_SOURCE, GL.FOG_COORDINATE), triangle,
        record('glDisable', GL.FOG), triangle, record('glEnable', GL.ALPHA_TEST)];
    for (let func = GL.NEVER; func <= GL.ALWAYS; func++)
    {
        commands.push(a(func, 0.5), triangle, a(func, 0.25), triangle);
    }
    assert.equal(c.play(...commands), commands.length);
    const ids = c.draws.map(d=>d[0]);
    assert.equal(ids[0], ids[5]);
    assert.equal(ids[1], ids[2]);
    assert.equal(new Set(ids.slice(0, 6)).size, 4);
    assert.equal(new Set(ids.slice(6)).size, 8);
    for (let i = 6; i < ids.length; i += 2)
    {
        assert.equal(ids[i], ids[i+1]);
    }
});


test('guest fog arrays keep the pointer and declared stride across rebinds', async t=>{
    const { check, out, source } = await compareMaps(t);
    const query = ()=>{
        for (const key of [GL.FOG_COORDINATE_ARRAY, GL.FOG_COORDINATE_ARRAY_TYPE,
            GL.FOG_COORDINATE_ARRAY_STRIDE])
        {
            check('glGetIntegerv', key, out);
        }
        check('glGetPointerv', GL.FOG_COORDINATE_ARRAY_POINTER, out);
        check('glIsEnabled', GL.FOG_COORDINATE_ARRAY);
    };
    query();
    check('glEnableClientState', GL.FOG_COORDINATE_ARRAY);
    for (const type of [GL.FLOAT, GL.DOUBLE, GL.HALF_FLOAT])
    {
        check('glFogCoordPointerEXT', type, 0, source);
        query();
        check('glFogCoordPointerEXT', type, 12, source+4);
        query();
    }
    check('glFogCoordPointerEXT', GL.FLOAT, -1, 0);
    check('glFogCoordPointerEXT', GL.INT, 0, 0);
    check('glDisableClientState', GL.FOG_COORDINATE_ARRAY);
    query();
    check('glVertexPointer', 3, GL.FLOAT, 12, source);
    check('glNormalPointer', GL.FLOAT, 12, source+4);
    check('glColorPointer', 4, GL.UNSIGNED_BYTE, 4, source+8);
    check('glTexCoordPointer', 2, GL.FLOAT, 8, source+12);
    for (const key of [GL.VERTEX_ARRAY_POINTER, GL.NORMAL_ARRAY_POINTER,
        GL.COLOR_ARRAY_POINTER, GL.TEXTURE_COORD_ARRAY_POINTER])
    {
        check('glGetPointerv', key, out);
    }
});

test('texture environment defaults, unit selection and errors match JS', async t=>{
    const { check, write, out, source } = await compareMaps(t);
    const target = GL.TEXTURE_ENV;
    const params = [GL.TEXTURE_ENV_MODE, GL.TEXTURE_ENV_COLOR, GL.COMBINE_RGB,
        GL.COMBINE_ALPHA, GL.RGB_SCALE, GL.ALPHA_SCALE, GL.SOURCE0_RGB,
        GL.SOURCE1_RGB, GL.SOURCE2_RGB, GL.SOURCE0_ALPHA, GL.SOURCE1_ALPHA,
        GL.SOURCE2_ALPHA, GL.OPERAND0_RGB, GL.OPERAND1_RGB, GL.OPERAND2_RGB,
        GL.OPERAND0_ALPHA, GL.OPERAND1_ALPHA, GL.OPERAND2_ALPHA];
    const query = (key, kind = target)=>{
        check('glGetTexEnvfv', kind, key, out);
        check('glGetTexEnviv', kind, key, out);
    };
    const all = ()=>{
        for (const key of params)
        {
            query(key);
        }
        query(GL.TEXTURE_LOD_BIAS, GL.TEXTURE_FILTER_CONTROL);
        query(GL.COORD_REPLACE, GL.POINT_SPRITE);
    };
    all();
    for (const mode of [GL.REPLACE, GL.BLEND, GL.DECAL, GL.MODULATE, GL.ADD, GL.COMBINE])
    {
        check('glTexEnvf', target, GL.TEXTURE_ENV_MODE, ...floats(mode));
        query(GL.TEXTURE_ENV_MODE);
    }
    write(source, new Uint8Array(new Int32Array([0x7fffffff, -1, 0x12345678, 1234]).buffer));
    check('glTexEnviv', target, GL.TEXTURE_ENV_COLOR, source);
    query(GL.TEXTURE_ENV_COLOR);
    write(source, new Uint8Array(new Float32Array([1.5, 0.125, -1, 0.75]).buffer));
    check('glTexEnvfv', target, GL.TEXTURE_ENV_COLOR, source);
    check('glTexEnvf', GL.TEXTURE_FILTER_CONTROL, GL.TEXTURE_LOD_BIAS, ...floats(-0.25));
    check('glTexEnvi', GL.POINT_SPRITE, GL.COORD_REPLACE, 1);
    for (const [key, value] of [[GL.COMBINE_RGB, GL.DOT3_RGBA], [GL.COMBINE_ALPHA, GL.ADD_SIGNED],
        [GL.OPERAND1_RGB, GL.ONE_MINUS_SRC_ALPHA], [GL.SOURCE0_RGB, GL.TEXTURE0+3],
        [GL.RGB_SCALE, 4], [GL.ALPHA_SCALE, 2], [GL.SOURCE2_ALPHA, GL.PRIMARY_COLOR],
        [GL.OPERAND0_ALPHA, GL.ONE_MINUS_SRC_ALPHA], [GL.RGB_SCALE, 3],
        [GL.COMBINE_ALPHA, GL.DOT3_RGB], [GL.TEXTURE_ENV_COLOR, 0],
        [GL.OPERAND2_ALPHA, GL.SRC_COLOR], [GL.SOURCE1_RGB, GL.TEXTURE0+4]])
    {
        check('glTexEnvi', target, key, value);
        query(key);
    }
    check('glTexEnvf', target, GL.ALPHA_SCALE, ...floats(1.5));
    check('glTexEnvi', GL.TEXTURE_2D, GL.RGB_SCALE, 4);
    query(GL.FOG);
    check('glActiveTexture', GL.TEXTURE0+1);
    all();
    check('glActiveTexture', GL.TEXTURE0);
    all();
});

test('texture environment ring accepts variable vectors and rejects short payloads', ()=>{
    const c = context();
    const env = GL.TEXTURE_ENV;
    const mode = GL.TEXTURE_ENV_MODE;
    assert.equal(c.play(record('glTexEnvf', env, mode, ...floats(GL.ADD))), 1);
    assert.equal(c.state[67], GL.ADD);
    assert.equal(c.play(record('glTexEnvfv', env, mode, 0, ...floats(GL.DECAL))), 1);
    assert.equal(c.state[67], GL.DECAL);
    assert.equal(c.play(record('glTexEnvi', env, mode, GL.REPLACE)), 1);
    assert.equal(c.state[67], GL.REPLACE);
    assert.ok(c.play(record('glTexEnvfv', env, mode, 0)) < 0);
});

async function ringFixture(t, locations, skip = 0){
    const fetch = t.mock.method(globalThis, 'fetch', async()=>new Response(readFileSync(url),
        { headers: { 'Content-Type': 'application/wasm' } }));
    const { directRoot } = await import('../src/layers/graphics/opengl-core/live/direct.mjs');
    fetch.mock.restore();
    const memory = new WebAssembly.Memory({ initial: 128, maximum: 32768, shared: true });
    const frame = 65536;
    const ring = 0x810000 + skip;
    const pins = [];
    const releases = [];
    const reads = [];
    const guest = { pointerSize: 4, snapshot(address, length, dst){
        reads.push([address, length]);
        dst.set(new Uint8Array(source.buffer, address-ring, length));
    } };
    let cursor = 65536;
    const run = { memory, place(size){
        const at = cursor;
        cursor += size;
        return at;
    }, give(){} };
    const source = new Uint32Array((locations.length*frame-skip)/4);
    const root = directRoot({ run, guest }, {});
    t.after(()=>root.close());
    const gl = root.CreateContext({});
    const reader = { close(){} };
    const access = {
        placedRun(at, length){
            pins.push([at, length]);
            const loc = locations[Math.floor((at-ring+skip)/frame)];
            return loc < 0 ? -1 : loc + at%frame;
        },
        unpinRun(at, length){ releases.push([at, length]); },
        sharedMemory: ()=>new Uint8Array(memory.buffer),
    };
    gl.attachRing(reader, access, ring, source.byteLength);
    const send = (offset, ...commands)=>{
        const list = commands.flat();
        source.set(list, offset/4);
        for (let k = 0; k < list.length; k++)
        {
            const pos = skip+offset+4*k;
            const start = locations[Math.floor(pos/frame)];
            if (start >= 0)
            {
                new Uint32Array(memory.buffer, start+pos%frame, 1)[0] = list[k];
            }
        }
        return gl.takeRing({ address: ring+offset, length: 4*list.length, place: offset });
    };
    return { gl, memory, reader, access, send, pins, releases, reads };
}

test('split rings gather only a command crossing the gap, even with its header split', async t=>{
    const f = 65536;
    const fixture = await ringFixture(t, [48*f, 54*f, 55*f], 4096);
    const { gl, memory, reader, send, pins, releases, reads } = fixture;
    const on = record('glEnable', GL.FOG);
    const off = record('glDisable', GL.FOG);
    const density = record('glFogf', GL.FOG_DENSITY, ...floats(0.75));
    const gap = f-4096;
    assert.equal(send(gap-16, on, density, off), 3);
    assert.equal(gl.glIsEnabled(GL.FOG), 0);
    assert.equal(gl.glGetFloatv(GL.FOG_DENSITY)[0], 0.75);
    assert.equal(gl.stats().stagedBytes, 16);
    assert.equal(gl.stats().pagedBytes, 24);
    assert.equal(gl.stats().splitBatches, 1);
    assert.equal(send(gap-12, on, off), 2);
    assert.equal(gl.stats().stagedBytes, 16);
    assert.equal(gl.stats().splitBatches, 2);
    memory.grow(1);
    assert.equal(send(gap+f-4, on), 1);
    assert.equal(gl.glIsEnabled(GL.FOG), 1);
    assert.equal(gl.stats().stagedBytes, 16);
    assert.equal(gl.stats().directBytes, 60);
    assert.equal(gl.stats().splitBatches, 2);
    assert.equal(pins.length, 3);
    assert.deepEqual(reads, []);
    reader.close();
    reader.close();
    assert.deepEqual(releases, pins);
});

test('split ring preserves a multi-frame payload and the following record', async t=>{
    const f = 65536;
    const { gl, send, reader, pins, releases } = await ringFixture(t, [70*f, 42*f, 45*f]);
    const big = record('glEnable', GL.FOG);
    big.length = f/4+5;
    big.fill(0, 3);
    big[1] = big.length*4;
    assert.equal(send(f-8, big, record('glEnable', GL.ALPHA_TEST)), 2);
    assert.equal(gl.stats().stagedBytes, big.length*4);
    assert.equal(gl.stats().directBytes, 12);
    assert.equal(gl.glIsEnabled(GL.ALPHA_TEST), 1);
    assert.equal(gl.glIsEnabled(GL.FOG), 1);
    reader.close();
    assert.deepEqual(releases, pins);
});

test('missing pins retry and foreign views are unpinned without reading them', async t=>{
    const f = 65536;
    const positions = [42*f, -1];
    const { gl, access, reader, send, reads, pins, releases } = await ringFixture(t, positions);
    const on = record('glEnable', GL.FOG);
    const off = record('glDisable', GL.FOG);
    assert.equal(send(f-4, on), 1);
    assert.equal(gl.glIsEnabled(GL.FOG), 1);
    positions[1] = 43*f;
    const shared = access.sharedMemory;
    access.sharedMemory = ()=>new Uint8Array(new SharedArrayBuffer(44*f));
    assert.equal(send(f, off), 1);
    assert.equal(gl.glIsEnabled(GL.FOG), 0);
    assert.deepEqual(releases, [pins[2]]);
    access.sharedMemory = shared;
    assert.equal(send(f, on), 1);
    assert.equal(gl.glIsEnabled(GL.FOG), 1);
    assert.equal(gl.stats().directBytes, 12);
    assert.equal(gl.stats().stagedBytes, 24);
    assert.equal(gl.stats().pageMisses, 2);
    assert.equal(reads.length, 2);
    reader.close();
    assert.deepEqual(releases, [pins[2], pins[0], pins[3]]);
});

test('a malformed record at a physical gap stops before the next command', async t=>{
    const f = 65536;
    const { gl, send, reader, pins, releases } = await ringFixture(t, [49*f, 47*f]);
    const message = t.mock.method(console, 'error', ()=>{});
    const first = record('glEnable', GL.FOG);
    first[1] = 0xfffffffc;
    assert.throws(()=>send(f-4, first, record('glEnable', GL.ALPHA_TEST)), /not whole/);
    assert.equal(message.mock.callCount(), 1);
    assert.equal(gl.glIsEnabled(GL.ALPHA_TEST), 0);
    reader.close();
    assert.deepEqual(releases, pins);
});

test('context teardown releases page pins even if the command reader closes later', async t=>{
    const f = 65536;
    const { gl, send, reader, pins, releases } = await ringFixture(t, [40*f, 48*f]);
    assert.equal(send(f-4, record('glEnable', GL.FOG)), 1);
    gl.destroy();
    assert.equal(releases.length, 2);
    reader.close();
    assert.deepEqual(releases, pins);
});

test('shade model and errors match the reference, including inside begin/end', t=>{
    const { send, check } = compareState(t);
    check(GL.SHADE_MODEL);
    send('glShadeModel', GL.FLAT);
    send('glShadeModel', 0xdead);
    check(GL.SHADE_MODEL);
    send('glBegin', GL.POINTS);
    send('glShadeModel', GL.SMOOTH);
    send('glEnd');
    check(GL.SHADE_MODEL);
    send('glShadeModel', GL.SMOOTH);
    check(GL.SHADE_MODEL);
});

test('flat arrays and indices match GL provoking vertices for every legacy topology', ()=>{
    const c = context();
    const order = [8, 2, 9, 7, 6, 3, 0, 1, 0, 3, 4, 5, 6];
    assert.equal(c.play(record('glShadeModel', GL.FLAT)), 1);
    for (let mode = 1; mode <= 9; mode++)
    {
        for (let n = 0; n <= order.length; n++)
        {
            const sequence = lastProvoking(mode, n) ?? expandMode(mode, n);
            for (const indexed of [true, false])
            {
                const expected = [...sequence].map(k=>indexed ? order[k] : 27+k);
                const before = c.draws.length;
                const command = indexed ? record('glDrawElements', mode, n, GL.UNSIGNED_INT,
                    0, ...order.slice(0, n)) : record('glDrawArrays', mode, 27, n);
                assert.equal(c.play(command), 1);
                if (!expected.length)
                {
                    assert.equal(c.draws.length, before);
                    continue;
                }
                const d = c.draws.at(-1);
                const at = c.indices.byteOffset+4*d[3];
                assert.deepEqual([...new Uint32Array(c.memory.buffer, at, d[4])], expected,
                    JSON.stringify({ mode, n, indexed }));
            }
        }
    }
});

test('changing shade model separates the pipeline and preserves smooth native element draws', ()=>{
    const { play, target, fake, indices } = sink(undefined, true);
    assert.equal(play(0, record('glBindBuffer', GL.ELEMENT_ARRAY_BUFFER, 1),
        record('glBufferData', GL.ELEMENT_ARRAY_BUFFER, 8, 256, GL.STATIC_DRAW, 0x10002, 0),
        record('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 0),
        record('glShadeModel', GL.FLAT),
        record('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 0),
        record('glShadeModel', GL.SMOOTH),
        record('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 0), record(1005)), 8);
    assert.deepEqual([...indices.slice(0, 6)], [2, 1, 0, 0, 2, 1]);
    assert.deepEqual(fake.of('drawIndexed').map(d=>d.args[2]), [0, 3, 0]);
    assert.equal(fake.of('createRenderPipeline').length, 2);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('core profiles reject light model changes before parameter validation', async t=>{
    let played;
    const contexts = await libraries(t, [0x2091, 4, 0x2092, 6, 0x9126, 1, 0], [],
        { onPlayedContext(gl){ played = gl; } });
    const out = 0x3000;
    const check = compareGuests(contexts, out);
    for (const [name, key, value] of [
        ['glLightModelf', GL.LIGHT_MODEL_LOCAL_VIEWER, ...floats(-0.5)],
        ['glLightModeli', GL.LIGHT_MODEL_TWO_SIDE, -1],
        ['glLightModeli', GL.LIGHT_MODEL_COLOR_CONTROL, GL.SEPARATE_SPECULAR_COLOR],
        ['glLightModelf', GL.LIGHT_MODEL_AMBIENT, ...floats(1)],
        ['glLightModeli', GL.LIGHT_MODEL_COLOR_CONTROL, 0],
        ['glLightModelfv', GL.LIGHT_MODEL_AMBIENT, 0x4000],
        ['glLightModeliv', GL.LIGHT_MODEL_AMBIENT, 0x4000],
    ])
    {
        for (const { call } of contexts)
        {
            call(name, key, value);
            assert.equal(call('glGetError'), GL.INVALID_OPERATION, name);
        }
        check('glGetFloatv', key, out);
    }
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.equal(played.glGetIntegerv(GL.LIGHT_MODEL_LOCAL_VIEWER)[0], 0);
    assert.equal(played.glGetIntegerv(GL.LIGHT_MODEL_TWO_SIDE)[0], 0);
    assert.equal(played.glGetIntegerv(GL.LIGHT_MODEL_COLOR_CONTROL)[0], GL.SINGLE_COLOR);
});

test('a material and how pixels lie, by their records, are what the JavaScript context has',
    async t=>{
        const { both, send } = await glslPair(t);
        const held = ()=>both.map(gl=>[
            ...[GL.FRONT, GL.BACK].flatMap(face=>[GL.AMBIENT, GL.DIFFUSE, GL.SPECULAR, GL.EMISSION,
                GL.SHININESS].map(key=>[...gl.glGetMaterialfv(face, key)])),
            ...[GL.UNPACK_ALIGNMENT, GL.UNPACK_ROW_LENGTH, GL.PACK_ALIGNMENT].map(key=>
                [...gl.glGetIntegerv(key)]), gl.glGetError()]);
        for (const [name, ...args] of [
            ['glMaterialfv', GL.FRONT, GL.DIFFUSE, 0, ...floats(0.25, -0.5, 2, 1)],
            ['glMaterialfv', GL.FRONT_AND_BACK, GL.AMBIENT_AND_DIFFUSE, 0,
                ...floats(0.125, 0.5, 0.75, 0)],
            ['glMaterialfv', GL.BACK, GL.EMISSION, 0, ...floats(1, 0, 0.5, 1)],
            ['glMaterialfv', GL.FRONT, GL.SHININESS, 0, ...floats(20)],
            ['glMaterialfv', GL.FRONT, GL.SHININESS, 0, ...floats(129)],
            ['glMaterialfv', GL.FRONT, GL.COLOR_INDEXES, 0, ...floats(1, 2, 3)],
            ['glMaterialfv', 0xbad, GL.DIFFUSE, 0, ...floats(1, 1, 1, 1)],
            ['glMaterialfv', GL.FRONT, 0xbad, 0, ...floats(1)],
            ['glPixelStorei', GL.UNPACK_ALIGNMENT, 1], ['glPixelStorei', GL.UNPACK_ROW_LENGTH, 7],
            ['glPixelStorei', GL.PACK_ALIGNMENT, 3], ['glPixelStorei', GL.UNPACK_ROW_LENGTH, -1],
            ['glPixelStorei', 0xbad, 1]])
        {
            send(name, ...args);
            const [js, rust] = held();
            assert.deepEqual(rust, js, `${name} ${args}`);
        }
        // Between glBegin and glEnd a material is set, and the other is an error.
        send('glBegin', GL.TRIANGLES);
        send('glMaterialfv', GL.FRONT, GL.DIFFUSE, 0, ...floats(0, 1, 0, 1));
        assert.equal(send('glPixelStorei', GL.UNPACK_ALIGNMENT, 2), GL.INVALID_OPERATION);
        send('glEnd');
        const inside = held();
        assert.deepEqual(inside[1], inside[0]);
        assert.deepEqual(inside[1][1], [0, 1, 0, 1]);
        // A list keeps a material, and how pixels lie is made at once.
        both.forEach(gl=>gl.glNewList(1, GL.COMPILE));
        send('glMaterialfv', GL.FRONT, GL.SPECULAR, 0, ...floats(1, 1, 0, 1));
        send('glPixelStorei', GL.UNPACK_ALIGNMENT, 8);
        both.forEach(gl=>gl.glEndList());
        const before = held();
        assert.deepEqual(before[1], before[0]);
        assert.deepEqual(before[1].at(-4), [8]);
        both.forEach(gl=>gl.glCallList(1));
        const after = held();
        assert.deepEqual(after[1], after[0]);
        assert.notDeepEqual(after[1], before[1]);
    });

test('a command that cannot be done is left out and said, and those after it are made', async t=>{
    const { gl, lost, play } = await glslPair(t);
    // A matrix of two numbers, twice, and a colour between them.
    const short = record('glLoadMatrixf', 0, 1, 2);
    play(short, record('glColor4f', ...floats(0.25, 0.5, 0.75, 1)), short);
    assert.deepEqual([...gl.glGetFloatv(GL.CURRENT_COLOR)], [0.25, 0.5, 0.75, 1]);
    assert.deepEqual(lost, ['the OpenGL in Rust left out glLoadMatrixf: what it was for is not'
        + ' drawn'], 'said once');
});

test('one primitive of more vertices than there is room for is an error, the next is drawn', ()=>{
    const { play, wasm, state, fake, target } = sink(undefined, true);
    const vertices = Array.from({ length: 4096 }, ()=>record('glVertex2f', ...floats(0, 0))).flat();
    play(0, record('glBegin', GL.TRIANGLES));
    for (let k = 0; k < 64; k++)
    {
        assert.equal(play(0, vertices), 4096);
    }
    assert.equal(wasm.error(state.byteOffset, 0, 1), 0);
    assert.ok(play(0, vertices) < 0, 'left out');
    play(0, record('glEnd'));
    assert.equal(wasm.error(state.byteOffset, 0, 1), GL.OUT_OF_MEMORY);
    fake.calls.length = 0;
    assert.equal(play(0, record('glBegin', GL.TRIANGLES), ...[0, 1, 2].map(x=>
        record('glVertex2f', ...floats(x, x & 1))), record('glEnd'), record(1005)), 6);
    assert.equal(fake.count('draw'), 1);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('vertices of the calls take no more room than a few draws need, and a draw with no room for it'
    + ' is left out alone', ()=>{
    const { play, fake, target, run } = sink(undefined, true);
    const { place } = run;
    /** The rooms taken for them, and the largest to be had. */
    const rooms = [];
    let most = Infinity;
    run.place = (size, ...rest)=>{
        if (size > most)
        {
            throw new Error('no room');
        }
        rooms.push(size);
        return place(size, ...rest);
    };
    const begin = record('glBegin', GL.TRIANGLES);
    const end = record('glEnd');
    const vertices = Array.from({ length: 3072 }, (_, k)=>
        record('glVertex2f', ...floats(k, k & 1))).flat();
    // Half a megabyte each, and no frame shown.
    for (let k = 0; k < 200; k++)
    {
        assert.equal(play(0, begin, vertices, end), 3074);
    }
    target.flush();
    assert.equal(fake.count('draw'), 200);
    most = Math.max(...rooms);
    assert.ok(most <= 16 << 20, `${most} bytes`);

    assert.equal(play(0, begin), 1);
    for (let k = 0; k < 40; k++)
    {
        play(0, vertices);
    }
    play(0, end, begin, vertices, end);
    target.flush();
    assert.equal(fake.count('draw'), 202);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('light model ring commands respect the context profile', ()=>{
    const { wasm, state, play } = context();
    const at = state.byteOffset;
    const command = record('glLightModelfv', GL.LIGHT_MODEL_TWO_SIDE, 0, ...floats(1));
    for (const core of [true, false])
    {
        wasm.context_version(at, 4, 6, 0, 0, core ? 1 : 2);
        assert.equal(play(command), 1);
        assert.equal(wasm.error(at, 0, 1), core ? GL.INVALID_OPERATION : GL.NO_ERROR);
    }
});

test('scalar light model changes replay from display lists on both live paths', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const model = ()=>[GL.LIGHT_MODEL_LOCAL_VIEWER, GL.LIGHT_MODEL_TWO_SIDE,
        GL.LIGHT_MODEL_COLOR_CONTROL].map(key=>call('glGetIntegerv', key, out));
    call('glNewList', 1, GL.COMPILE);
    call('glLightModelf', GL.LIGHT_MODEL_LOCAL_VIEWER, ...floats(-0.5));
    call('glLightModeli', GL.LIGHT_MODEL_TWO_SIDE, -1);
    call('glLightModelf', GL.LIGHT_MODEL_COLOR_CONTROL, ...floats(GL.SEPARATE_SPECULAR_COLOR));
    call('glEndList');
    assert.deepEqual(model(), [0, 0, GL.SINGLE_COLOR]);
    call('glCallList', 1);
    assert.deepEqual(model(), [1, 1, GL.SEPARATE_SPECULAR_COLOR]);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.equal(played.glGetIntegerv(GL.LIGHT_MODEL_LOCAL_VIEWER)[0], 1);
    assert.equal(played.glGetIntegerv(GL.LIGHT_MODEL_TWO_SIDE)[0], 1);
    assert.equal(played.glGetIntegerv(GL.LIGHT_MODEL_COLOR_CONTROL)[0], GL.SEPARATE_SPECULAR_COLOR);
});

test('all eight lights and material faces round trip through guest GL calls', async t=>{
    const { check, write, source, out } = await compareMaps(t);
    const get = (family, id, key)=>{
        for (const suffix of ['fv', 'iv'])
        {
            check('glGet'+family+suffix, id, key, out);
        }
    };
    const queries = ()=>{
        for (const key of [GL.MAX_LIGHTS, GL.LIGHTING, GL.NORMALIZE, GL.RESCALE_NORMAL,
            GL.COLOR_MATERIAL, GL.COLOR_MATERIAL_FACE, GL.COLOR_MATERIAL_PARAMETER,
            GL.LIGHT_MODEL_LOCAL_VIEWER, GL.LIGHT_MODEL_TWO_SIDE, GL.LIGHT_MODEL_AMBIENT,
            GL.LIGHT_MODEL_COLOR_CONTROL, GL.LIGHT2])
        {
            for (const type of ['Integerv', 'Floatv', 'Doublev', 'Booleanv'])
            {
                check('glGet'+type, key, out);
            }
        }
    };
    queries();
    for (const key of [GL.LIGHTING, GL.NORMALIZE, GL.RESCALE_NORMAL, GL.COLOR_MATERIAL,
        GL.LIGHT0, GL.LIGHT2, GL.LIGHT7])
    {
        check('glEnable', key);
        check('glIsEnabled', key);
    }
    const ints = [-357913941, 0x7fffffff, 154378933, 0];
    const colours = new Uint8Array(new Int32Array(ints).buffer);
    write(source, colours);
    check('glLightModeliv', GL.LIGHT_MODEL_AMBIENT, source);
    check('glLightModeli', GL.LIGHT_MODEL_COLOR_CONTROL, GL.SEPARATE_SPECULAR_COLOR);
    check('glLightModelf', GL.LIGHT_MODEL_LOCAL_VIEWER, ...floats(0.5));
    check('glLightModeli', GL.LIGHT_MODEL_TWO_SIDE, 1);
    check('glColorMaterial', GL.BACK, GL.SPECULAR);
    queries();
    for (let light = GL.LIGHT0; light <= GL.LIGHT7; light++)
    {
        for (let key = GL.AMBIENT; key <= GL.QUADRATIC_ATTENUATION; key++)
        {
            get('Light', light, key);
        }
        check('glLightiv', light, GL.DIFFUSE, source);
        get('Light', light, GL.DIFFUSE);
        check('glLightf', light, GL.CONSTANT_ATTENUATION, ...floats(0.25));
        check('glLighti', light, GL.LINEAR_ATTENUATION, 3);
        check('glLighti', light, GL.SPOT_CUTOFF, 37);
        check('glLightf', light, GL.SPOT_EXPONENT, ...floats(2.5));
        for (let key = GL.SPOT_EXPONENT; key <= GL.QUADRATIC_ATTENUATION; key++)
        {
            get('Light', light, key);
        }
    }
    const readMaterials = ()=>{
        for (const face of [GL.FRONT, GL.BACK])
        {
            for (const key of [GL.AMBIENT, GL.DIFFUSE, GL.SPECULAR, GL.EMISSION, GL.SHININESS,
                GL.COLOR_INDEXES])
            {
                get('Material', face, key);
            }
        }
    };
    readMaterials();
    check('glMaterialiv', GL.FRONT_AND_BACK, GL.AMBIENT_AND_DIFFUSE, source);
    check('glMateriali', GL.BACK, GL.SHININESS, 127);
    check('glMaterialf', GL.FRONT, GL.SHININESS, ...floats(0.125));
    write(source, new Uint8Array(new Float32Array([0.75, -0.5, 0.25, 0.5]).buffer));
    check('glMaterialfv', GL.FRONT, GL.EMISSION, source);
    check('glMaterialfv', GL.BACK, GL.SPECULAR, source);
    readMaterials();
    check('glTranslatef', ...floats(2, 5, -3));
    check('glScalef', ...floats(-1, 0.125, 3));
    check('glLightfv', GL.LIGHT2, GL.POSITION, source);
    check('glLightfv', GL.LIGHT2, GL.SPOT_DIRECTION, source);
    check('glLoadIdentity');
    get('Light', GL.LIGHT2, GL.POSITION);
    get('Light', GL.LIGHT2, GL.SPOT_DIRECTION);
});

test('integer lighting getters clamp colour channels and round other values like JS', async t=>{
    const { check, write, source, out, rust } = await compareMaps(t);
    const read = ()=>Array.from(new Int32Array(rust.bytes.buffer, rust.bytes.byteOffset+out, 4));
    write(source, new Uint8Array(new Float32Array([-1.5, 0.5, 1.5, -0.5]).buffer));
    check('glMaterialfv', GL.FRONT, GL.DIFFUSE, source);
    check('glGetMaterialiv', GL.FRONT, GL.DIFFUSE, out);
    assert.deepEqual(read(), [0, 0x40000000, 0x7fffffff, 0]);
    check('glLightfv', GL.LIGHT0, GL.POSITION, source);
    check('glGetLightiv', GL.LIGHT0, GL.POSITION, out);
    assert.deepEqual(read(), [-1, 1, 2, 0]);
    check('glMaterialf', GL.BACK, GL.SHININESS, ...floats(62.5));
    check('glGetMaterialiv', GL.BACK, GL.SHININESS, out);
    assert.equal(read()[0], 63);
    check('glGetMaterialiv', GL.FRONT_AND_BACK, GL.SHININESS, out);
    assert.ok(read().every(v=>v === (0xcccccccc|0)));
});

test('lighting errors leave the last accepted parameters unchanged', async t=>{
    const { check, out } = await compareMaps(t);
    for (const [k, v] of [[GL.SPOT_EXPONENT, -1], [GL.SPOT_EXPONENT, 129],
        [GL.SPOT_CUTOFF, 91], [GL.SPOT_CUTOFF, 179], [GL.CONSTANT_ATTENUATION, -1],
        [GL.QUADRATIC_ATTENUATION, -2], [GL.LINEAR_ATTENUATION, -1], [GL.POSITION, 1],
        [GL.SPOT_DIRECTION, 1], [GL.AMBIENT, 0], [0, 0]])
    {
        check('glLightf', GL.LIGHT3, k, ...floats(v));
        check('glGetLightfv', GL.LIGHT3, k, out);
    }
    check('glLighti', GL.LIGHT7+1, GL.SPOT_EXPONENT, 80);
    check('glGetLightiv', GL.LIGHT7+1, GL.DIFFUSE, out);
    check('glMateriali', GL.FRONT_AND_BACK, GL.SHININESS, 129);
    check('glMateriali', GL.FRONT, GL.AMBIENT_AND_DIFFUSE, 1);
    check('glMateriali', 0, GL.SHININESS, 0);
    check('glGetMaterialfv', GL.FRONT_AND_BACK, GL.AMBIENT, out);
    check('glGetMaterialfv', GL.FRONT, GL.AMBIENT_AND_DIFFUSE, out);
    check('glGetMaterialfv', GL.FRONT, GL.SHININESS, out);
    check('glColorMaterial', GL.FRONT, GL.SHININESS);
    check('glColorMaterial', 0, GL.EMISSION);
    check('glLightModeli', GL.LIGHT_MODEL_AMBIENT, 1);
    check('glLightModeli', GL.LIGHT_MODEL_COLOR_CONTROL, 0);
    check('glLightModelf', 0, ...floats(1));
    check('glGetFloatv', GL.LIGHT_MODEL_AMBIENT, out);
    check('glGetIntegerv', GL.COLOR_MATERIAL_PARAMETER, out);
});

test('lighting ring consumes variable vectors and caches independently of their values', ()=>{
    const c = context();
    const send = (...cmd)=>assert.equal(c.play(...cmd), cmd.length);
    send(record('glEnable', GL.LIGHTING), record('glEnable', GL.LIGHT0),
        record('glLightModelfv', GL.LIGHT_MODEL_AMBIENT, 10, ...floats(0.25, 0.5, 0.75, 1)),
        record('glLightfv', GL.LIGHT0, GL.SPOT_DIRECTION, 11, ...floats(1, 2, 3)),
        record('glLightf', GL.LIGHT0, GL.SPOT_EXPONENT, ...floats(4)), triangle);
    const addr = c.state.byteOffset;
    assert.equal(c.wasm.get_lighting(addr, 0, GL.LIGHT0, GL.SPOT_DIRECTION), 3);
    assert.deepEqual([...new Float64Array(c.memory.buffer, addr+6104*4, 3)], [1, 2, 3]);
    send(record('glLightfv', GL.LIGHT0, GL.AMBIENT, 0, ...floats(1, 0, 0, 1)), triangle);
    const pipelines = ()=>c.events.filter(n=>n === 13).length;
    assert.equal(pipelines(), 1);
    send(record('glEnable', GL.LIGHT2), triangle, record('glEnable', GL.NORMALIZE), triangle);
    assert.equal(pipelines(), 3);
    send(record('glDisable', GL.LIGHTING), triangle, record('glDisable', GL.LIGHT0), triangle);
    assert.equal(pipelines(), 4);
    assert.ok(c.play(record('glLightfv', GL.LIGHT2, GL.DIFFUSE, 0, ...floats(1, 0))) < 0);
    assert.ok(c.play(record('glLightModelfv', GL.LIGHT_MODEL_AMBIENT, 0)) < 0);
});

test('secondary colour array validation, aliases and queries agree with JS', async t=>{
    const { check, out } = await compareMaps(t);
    const query = ()=>{
        for (const key of [GL.COLOR_SUM, GL.CURRENT_SECONDARY_COLOR, GL.SECONDARY_COLOR_ARRAY,
            GL.SECONDARY_COLOR_ARRAY_SIZE, GL.SECONDARY_COLOR_ARRAY_TYPE,
            GL.SECONDARY_COLOR_ARRAY_STRIDE])
        {
            check('glGetIntegerv', key, out);
            check('glGetDoublev', key, out);
        }
        check('glGetPointerv', GL.SECONDARY_COLOR_ARRAY_POINTER, out);
    };
    query();
    check('glEnable', GL.COLOR_SUM);
    check('glEnableClientState', GL.SECONDARY_COLOR_ARRAY);
    check('glIsEnabled', GL.COLOR_SUM);
    check('glIsEnabled', GL.SECONDARY_COLOR_ARRAY);
    for (const type of [GL.BYTE, GL.UNSIGNED_BYTE, GL.SHORT, GL.UNSIGNED_SHORT, GL.INT,
        GL.UNSIGNED_INT, GL.FLOAT, GL.DOUBLE, GL.HALF_FLOAT])
    {
        check('glSecondaryColorPointerEXT', 3, type, 29, 0x3008);
        query();
    }
    check('glSecondaryColorPointer', 3, GL.FLOAT, 0, 0x4000);
    check('glSecondaryColorPointerEXT', 4, GL.FLOAT, 0, 0);
    check('glSecondaryColorPointerEXT', 3, GL.FLOAT, -1, 0);
    check('glSecondaryColorPointerEXT', 3, GL.RGBA, 4, 0);
    query();
    check('glDisableClientState', GL.SECONDARY_COLOR_ARRAY);
    check('glDisable', GL.COLOR_SUM);
    query();
});

test('three-byte secondary colours read the GL buffer and preserve adjacent bytes', ()=>{
    const { play, target, fake } = sink({ snapshot(){
        assert.fail('buffer offset is not a guest pointer');
    } }, true, true);
    const ab = GL.ARRAY_BUFFER;
    const bytes = new Uint8Array([99, 255, 0, 0, 0, 255, 0, 0, 0, 255, 99, 99]);
    assert.equal(play(0, record('glBindBuffer', ab, 1),
        record('glBufferData', ab, 10, 128, GL.STATIC_DRAW, ...new Uint32Array(bytes.buffer)),
        record(1032, 3, GL.UNSIGNED_BYTE, 0, 1), record('glBindBuffer', ab, 0),
        record('glEnableClientState', GL.SECONDARY_COLOR_ARRAY), record('glEnable', GL.COLOR_SUM),
        record('glDrawArrays', GL.TRIANGLES, 0, 3), record(1005)), 8);
    const vbo = fake.of('setVertexBuffer')[0].buffer;
    const staged = fake.of('writeBuffer').find(w=>w.buffer === vbo).bytes;
    assert.deepEqual([...new Float32Array(staged.buffer, staged.byteOffset, 12)],
        [1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1]);
    target.close();
    assert.deepEqual(fake.errors, []);
});

test('texture generation matches GL queries, validation and eye-space transforms', async t=>{
    const { check, write, source, out } = await compareMaps(t);
    const query = axis=>{
        for (const key of [GL.TEXTURE_GEN_MODE, GL.OBJECT_PLANE, GL.EYE_PLANE])
        {
            for (const suffix of ['fv', 'dv', 'iv'])
            {
                check('glGetTexGen'+suffix, axis, key, out);
            }
        }
    };
    for (const unit of [0, 7, 4])
    {
        check('glActiveTexture', GL.TEXTURE0 + unit);
        for (let axis = GL.S; axis <= GL.Q; axis++)
        {
            query(axis);
            for (const mode of [GL.OBJECT_LINEAR, GL.SPHERE_MAP, GL.NORMAL_MAP,
                GL.REFLECTION_MAP, GL.EYE_LINEAR, 0xdead])
            {
                check('glTexGeni', axis, GL.TEXTURE_GEN_MODE, mode);
                check('glGetTexGeniv', axis, GL.TEXTURE_GEN_MODE, out);
            }
            check('glLoadIdentity');
            check('glTranslated', ...doubles(2, 4, -16));
            check('glScaled', ...doubles(2, 0.5, 0.25));
            write(source, new Uint8Array(new Float64Array([1+2**-38, 2, -3, 0.5]).buffer));
            check('glTexGendv', axis, GL.EYE_PLANE, source);
            check('glTexGendv', axis, GL.OBJECT_PLANE, source);
            check('glLoadIdentity');
            query(axis);
            check('glScalef', ...floats(0, 2, 3));
            write(source, new Uint8Array(new Float32Array([0.25, 2, 3, 4]).buffer));
            check('glTexGenfv', axis, GL.EYE_PLANE, source);
            check('glTexGend', axis, GL.TEXTURE_GEN_MODE, ...doubles(GL.OBJECT_LINEAR));
            query(axis);
        }
    }
    check('glTexGenf', GL.S, GL.EYE_PLANE, ...floats(1));
    check('glGetTexGenfv', GL.S, 0xdead, out);
    check('glGetTexGenfv', 0xdead, GL.OBJECT_PLANE, out);
});

test('texgen mode bits separate all axes even at maximum pipeline key length', ()=>{
    const c = context();
    const { play, draws } = c;
    play(record('glBindBuffer', 0x8892, 1),
        record('glVertexPointer', 3, 0x1406, 12, 0), record('glEnableClientState', 0x8074));
    for (let i = 0; i < 8; i++)
    {
        play(record('glActiveTexture', 0x84c0+i), record('glEnable', 0xde1));
    }
    for (const mode of [0x2400, 0x2401, 0x2402, 0x8511, 0x8512, 0x2400])
    {
        assert.equal(play(record('glTexGeni', 0x2000, 0x2500, mode),
            record('glEnable', 0xc60), triangle), 3);
    }
    assert.equal(new Set(draws.map(d=>d[0])).size, 5);
    assert.equal(draws[0][0], draws[5][0]);
});

test('six user planes store the inverse transpose at call time and keep f64 replies', async t=>{
    const { check, write, source, out } = await compareMaps(t);
    check('glGetIntegerv', GL.MAX_CLIP_PLANES, out);
    check('glTranslated', ...doubles(8, 2, 1));
    check('glScaled', ...doubles(0.5, 0.25, 2));
    write(source, new Uint8Array(new Float64Array([1+2**-38, 2, -3, 0.5]).buffer));
    for (let id = 0x3000; id <= 0x3005; id++)
    {
        check('glGetClipPlane', id, out);
        check('glClipPlane', id, source);
        check('glEnable', id);
        check('glIsEnabled', id);
        check('glGetBooleanv', id, out);
        check('glGetClipPlane', id, out);
    }
    check('glLoadIdentity');
    check('glGetClipPlane', 0x3005, out);
    check('glDisable', 0x3005);
    check('glIsEnabled', 0x3005);
    check('glClipPlane', 0x3006, source);
    check('glGetClipPlane', 0x2fff, out);
});

test('ARB texts are taken and refused alike, right ones and ones with a word wrong', async t=>{
    /** @type {any[]} */
    let clients = [];
    const random = (seed=>n=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / 2 ** 32 * n);
    })(20270102);
    const one = list=>list[random(list.length)];
    const masks = ['', '', '.x', '.xyz', '.yw', '.w'];
    /** By how many sources each takes, and those of scalars. */
    const shapes = (names, count, scalar)=>names.split(' ').map(op=>[op, count, scalar]);
    const both = [...shapes('ABS FLR FRC LIT MOV', 1), ...shapes('ADD DP3 DP4 DPH DST MAX MIN', 2),
        ...shapes('MUL SGE SLT SUB XPD', 2), ['MAD', 3], ...shapes('EX2 LG2 RCP RSQ', 1, true),
        ['POW', 2, true]];
    const ofVertex = [...both, ...shapes('EXP LOG', 1, true)];
    const ofFragment = [...both, ...shapes('CMP LRP', 3), ...shapes('COS SIN SCS', 1, true)];
    const state = ['light[1].position', 'light[0].diffuse', 'material.ambient',
        'material.back.specular', 'matrix.mvp.row[2]', 'matrix.modelview.inverse.row[1]',
        'matrix.texture[3].transpose.row[0]', 'fog.color', 'fog.params', 'lightmodel.ambient',
        'lightprod[2].front.diffuse', 'clip[1].plane', 'texenv[1].color', 'texgen[0].eye.s',
        'point.size', 'depth.range', 'light[2].spot.direction'];
    /** A program as the grammar has it, by words. */
    const made = vertex=>{
        const lines = [];
        if (random(4) === 0)
        {
            lines.push(vertex ? 'OPTION ARB_position_invariant' : one(['OPTION ARB_fog_exp',
                'OPTION ARB_precision_hint_fastest']));
        }
        lines.push('TEMP r0 , r1', 'PARAM c = { 1 , - 0.5 , .25 }', 'PARAM p = program.local[ 3 ]',
            'PARAM m[4] = { state.matrix.projection }',
            'PARAM n[] = { program.env[2..4] , { 1 } , 2.5 }',
            `ATTRIB in0 = ${vertex ? 'vertex.texcoord[2]' : 'fragment.texcoord[2]'}`,
            `OUTPUT out0 = ${vertex ? 'result.texcoord[1]' : 'result.color'}`, 'ALIAS s = r1');
        vertex && lines.push('ADDRESS a0', 'ARL a0.x , c.y');
        const source = scalar=>{
            const from = one(['r0', 's', 'c', 'p', 'm[2]', 'n[1]', 'in0', '{ 1 , 2 }',
                'program.env[7]', `state.${one(state)}`, ...vertex
                    ? ['m[a0.x + 1]', 'vertex.normal'] : ['fragment.color', 'fragment.position']]);
            return `${one(['', '', '- ', '+ '])}${from}${scalar ? one(['.x', '.w', '.y'])
                : one(['', '', '.x', '.wzyx', '.xxyy'])}`;
        };
        const to = ()=>one(['r0', 's', 'out0', vertex ? 'result.color' : 'r1']) + one(masks);
        for (let n = 1 + random(8); n > 0; n--)
        {
            const [op, count, scalar] = one(vertex ? ofVertex : ofFragment);
            lines.push(`${op}${!vertex && random(4) === 0 ? '_SAT' : ''} ${to()} , ${
                Array.from({ length: count }, ()=>source(scalar)).join(' , ')}`);
        }
        lines.push(`SWZ ${to()} , ${one(['r0', 'c', 'in0'])} , x , - 1 , - y , 0`);
        vertex || lines.push(`${one(['TEX', 'TXP', 'TXB'])} ${to()} , ${source()} , texture[${
            random(8)}] , ${one(['2D', 'CUBE', '3D', 'RECT', '1D'])}`, `KIL ${source()}`);
        return `${vertex ? '!!ARBvp1.0' : '!!ARBfp1.0'}\n${lines.join(' ;\n')} ;\nEND`;
    };
    const words = ['r0', ',', ';', '.x', '5', 'c', '{', '}', '-', 'MOV', 'result.color',
        'TEMP', 'END', 'a0.x', 'fragment.color', 'vertex.position', '2D', '0.5', '[', ']', '.xy',
        '#', 'OPTION'];
    let [taken, refused] = [0, 0];
    for (let k = 0; k < 1200; k++)
    {
        // Nothing is given back of a fixture's memory.
        clients = k % 60 ? clients : await libraries(t);
        const vertex = random(2) === 0;
        let text = made(vertex);
        if (k % 2)
        {
            const parts = text.split(' ');
            const at = 1 + random(parts.length - 1);
            parts.splice(at, random(2), ...random(3) ? [one(words)] : []);
            text = parts.join(' ');
        }
        const target = vertex ? 0x8620 : 0x8804;
        const answers = clients.slice(0, 2).map(({ call, bytes })=>{
            bytes.set(new TextEncoder().encode(text), 0x3000);
            call('glProgramStringARB', target, 0x8875, text.length, 0x3000);
            return call('glGetError');
        });
        assert.equal(answers[1], answers[0], text);
        k % 2 || assert.equal(answers[1], 0, text);
        answers[0] ? refused++ : taken++;
    }
    assert.ok(taken > 600 && refused > 300, `${taken} taken and ${refused} refused`);
});

test('ARB fog links the raw coordinate separately from fixed fog visibility', ()=>{
    const c = context(true);
    const { play } = c;
    play(record('glBindBuffer', 0x8892, 1), record('glVertexPointer', 3, 0x1406, 12, 0),
        record('glEnableClientState', 0x8074), record('glEnable', 0xb60), triangle);
    function link(vs, fs){
        const text = linkArb(c, 20 << 20, vs, fs);
        assert.ok(text);
        return text;
    }
    const position = '!!ARBvp1.0\nOPTION ARB_position_invariant; ';
    const program = position + 'MOV result.fogcoord.x, vertex.fogcoord.x; END';
    const fragment = '!!ARBfp1.0\nMOV result.color, fragment.fogcoord; END';
    assert.match(link(position + 'END', ''), /o.fog=1\.;/);
    const fixed = link(program, '');
    assert.match(fixed, /cFog=fogResult.x/);
    assert.match(fixed, /o.fog=clamp/);
    const raw = link(program, fragment);
    assert.match(raw, /o.fog=cFog/);
    assert.doesNotMatch(raw, /o.fog=clamp/);
    assert.match(raw, /vec4f\(v.fog,0\.,0\.,1\.\)/);
    assert.match(link('', fragment), /let eyeFog=/);
    assert.match(link(position + 'END', fragment), /let cFog=pFog.w/);
});

test('ARB fragment fog options evaluate one curve after clamping, before alpha testing', ()=>{
    const c = context(true);
    const { play } = c;
    play(record('glBindBuffer', 0x8892, 1), record('glVertexPointer', 3, 0x1406, 12, 0),
        record('glEnableClientState', 0x8074), record('glEnable', 0xbc0),
        record('glAlphaFunc', 0x204, ...floats(0.5)), triangle);
    function link(body, vertex = false){
        const text = (vertex ? '!!ARBvp1.0\n' : '!!ARBfp1.0\n') + body + ' END';
        return linkArb(c, 20 << 20, vertex ? text : '', vertex ? '' : text);
    }
    const mov = 'MOV result.color, fragment.color;';
    for (const [mode, expression] of [
        ['linear', '(pFog.z-cFog)/max(pFog.z-pFog.y,1e-6)'],
        ['exp', 'exp(-pFog.x*cFog)'],
        ['exp2', 'exp(-(pFog.x*cFog)*(pFog.x*cFog))'],
    ])
    {
        const option = 'OPTION ARB_fog_' + mode + ';';
        const code = link('OPTION ARB_precision_hint_nicest;' + option + mov);
        assert.ok(code.includes('o.fog=cFog;'));
        assert.ok(code.includes('let fogF=clamp(' + expression + ',0.,1.)'));
        assert.ok(code.indexOf('col=clamp(') < code.indexOf('let cFog=v.fog;'));
        assert.ok(code.indexOf('col.rgb,fogF),col.a)') < code.indexOf('if(!(col.a'));
        assert.equal(link(option + option + mov), null);
        assert.equal(link(option + 'OPTION ARB_fog_exp;' + mov), null);
        assert.equal(link(mov + option), null);
        assert.equal(link(option, true), null);
    }
});

test('glArrayElement updates current attributes on the guest and in VBOs', async t=>{
    const { check, out, write, source } = await compareMaps(t);
    const pos = source+150;
    write(source, [0, 0, 0, 11, 64, 129, 240, 22]);
    write(pos, new Uint8Array(Float64Array.of(7, 9, 0.1, 0.9).buffer));
    check('glColorPointer', 3, GL.UNSIGNED_BYTE, 4, source);
    check('glNormalPointer', GL.BYTE, 4, source);
    check('glSecondaryColorPointerEXT', 3, GL.UNSIGNED_BYTE, 4, source);
    check('glFogCoordPointerEXT', GL.DOUBLE, 16, pos);
    check('glClientActiveTexture', GL.TEXTURE2);
    check('glTexCoordPointer', 2, GL.DOUBLE, 0, pos);
    for (const array of [GL.COLOR_ARRAY, GL.NORMAL_ARRAY, GL.SECONDARY_COLOR_ARRAY,
        GL.FOG_COORDINATE_ARRAY, GL.TEXTURE_COORD_ARRAY])
    {
        check('glEnableClientState', array);
    }
    check('glArrayElement', -1);
    check('glArrayElement', 1);
    check('glActiveTexture', GL.TEXTURE2);
    for (const key of [GL.CURRENT_COLOR, GL.CURRENT_NORMAL, GL.CURRENT_SECONDARY_COLOR,
        GL.CURRENT_FOG_COORDINATE, GL.CURRENT_TEXTURE_COORDS])
    {
        check('glGetDoublev', key, out);
        check('glGetFloatv', key, out);
    }
    check('glBindBuffer', GL.ARRAY_BUFFER, 1);
    check('glBufferData', GL.ARRAY_BUFFER, 8, source, GL.STATIC_DRAW);
    check('glColorPointer', 4, GL.UNSIGNED_BYTE, 0, 0);
    check('glBindBuffer', GL.ARRAY_BUFFER, 0);
    write(source, [255, 255, 255, 0]);
    check('glArrayElement', 0);
    check('glGetDoublev', GL.CURRENT_COLOR, out);
    check('glGetDoublev', GL.CURRENT_NORMAL, out);
});

test('all interleaved layouts select the same fields, strides and buffers as JS', async t=>{
    const { check, out, source } = await compareMaps(t);
    const query = ()=>{
        for (const key of [GL.VERTEX_ARRAY, GL.NORMAL_ARRAY, GL.COLOR_ARRAY,
            GL.TEXTURE_COORD_ARRAY, GL.SECONDARY_COLOR_ARRAY, GL.FOG_COORDINATE_ARRAY])
        {
            check('glIsEnabled', key);
            check('glGetIntegerv', key, out);
        }
        for (const key of [GL.VERTEX_ARRAY_SIZE, GL.VERTEX_ARRAY_TYPE, GL.VERTEX_ARRAY_STRIDE,
            GL.COLOR_ARRAY_SIZE, GL.COLOR_ARRAY_TYPE, GL.COLOR_ARRAY_STRIDE,
            GL.NORMAL_ARRAY_TYPE, GL.NORMAL_ARRAY_STRIDE, GL.TEXTURE_COORD_ARRAY_SIZE,
            GL.TEXTURE_COORD_ARRAY_TYPE, GL.TEXTURE_COORD_ARRAY_STRIDE,
            GL.VERTEX_ARRAY_BUFFER_BINDING, GL.NORMAL_ARRAY_BUFFER_BINDING,
            GL.COLOR_ARRAY_BUFFER_BINDING, GL.TEXTURE_COORD_ARRAY_BUFFER_BINDING])
        {
            check('glGetIntegerv', key, out);
        }
        for (const key of [GL.VERTEX_ARRAY_POINTER, GL.NORMAL_ARRAY_POINTER,
            GL.COLOR_ARRAY_POINTER, GL.TEXTURE_COORD_ARRAY_POINTER])
        {
            check('glGetPointerv', key, out);
        }
    };
    query();
    for (const buffer of [0, 7])
    {
        check('glBindBuffer', GL.ARRAY_BUFFER, buffer);
        check('glClientActiveTexture', GL.TEXTURE0+buffer);
        for (let format = GL.V2F; format <= GL.T4F_C4F_N3F_V4F; format++)
        {
            check('glEnableClientState', GL.FOG_COORDINATE_ARRAY);
            check('glEnableClientState', GL.SECONDARY_COLOR_ARRAY);
            check('glInterleavedArrays', format, buffer ? 80 : 0, buffer ? 32 : source);
            query();
        }
    }
    check('glInterleavedArrays', GL.V3F, -1, 0);
    check('glInterleavedArrays', 0x2a2e, 0, 0);
    query();
    check('glClientActiveTexture', GL.TEXTURE0);
    query();
});

test('packed array pointers use one word per vertex and keep state on errors', async t=>{
    const { check, out, write, source } = await compareMaps(t);
    write(source, new Uint8Array(Uint32Array.of(0, 0xaff80400, 0xc01807ff).buffer));
    for (const ty of [GL.INT_2_10_10_10_REV, GL.UNSIGNED_INT_2_10_10_10_REV])
    {
        check('glNormalPointer', ty, 0, source);
        check('glColorPointer', 4, ty, 0, source);
        check('glTexCoordPointer', 4, ty, 0, source);
        for (const cap of [GL.NORMAL_ARRAY, GL.COLOR_ARRAY, GL.TEXTURE_COORD_ARRAY])
        {
            check('glEnableClientState', cap);
        }
        check('glTexCoordPointer', 3, ty, 0, source+4);
        check('glVertexPointer', 3, ty, 0, source+4);
        check('glNormalPointer', GL.UNSIGNED_BYTE, 0, source+4);
        check('glVertexPointer', 1, GL.FLOAT, 0, source+4);
        check('glColorPointer', 3, GL.FLOAT, -1, source+4);
        for (const i of [1, 2])
        {
            check('glArrayElement', i);
            check('glGetDoublev', GL.CURRENT_NORMAL, out);
            check('glGetDoublev', GL.CURRENT_COLOR, out);
            check('glGetDoublev', GL.CURRENT_TEXTURE_COORDS, out);
        }
    }
});

test('immediate elements snapshot every vertex and retain the current colour', ()=>{
    const data = new Uint8Array(128);
    const pos = new Float32Array(data.buffer, 36, 3);
    const { play, target, fake } = sink({ snapshot(from, bytes, dst, at){
        dst.set(data.subarray(from, from+bytes), at);
    } }, true);
    assert.equal(play(0, record(1036, GL.C4UB_V3F, 0, 32), record('glBegin', GL.TRIANGLES)), 2);
    for (let k = 0; k < 3; k++)
    {
        data[32+k] = 255;
        data[35] = 255;
        pos[0] = k;
        assert.equal(play(0, record(1035, 0)), 1);
    }
    data.fill(0);
    assert.equal(play(0, record('glEnd'), record(1005)), 2);
    const vbo = fake.of('setVertexBuffer')[0].buffer;
    const upload = fake.of('writeBuffer').find(w=>w.buffer === vbo).bytes;
    const values = new Float32Array(upload.buffer, upload.byteOffset, 3*44);
    assert.deepEqual([values[0], values[44], values[88]], [0, 1, 2]);
    assert.deepEqual([...values.slice(8, 12)], [1, 0, 0, 1]);
    assert.deepEqual([...values.slice(52, 56)], [1, 1, 0, 1]);
    assert.deepEqual([...values.slice(96, 100)], [1, 1, 1, 1]);
    target.close();
    assert.deepEqual(fake.errors, []);
});

test('glArrayElement reads VBO data inside Begin while explicit readback is forbidden', ()=>{
    const { play, target, fake, wasm, state } = sink({ snapshot(){
        assert.fail('VBO read from guest');
    } }, true, true);
    const ab = GL.ARRAY_BUFFER;
    const pos = floats(-1, -1, 1, -1, 0, 1);
    assert.equal(play(0, record('glBindBuffer', ab, 1),
        record('glBufferData', ab, 24, 128, GL.STATIC_DRAW, ...pos),
        record(1036, GL.V2F, 0, 0), record('glBegin', GL.TRIANGLES),
        record(1035, 0), record(1035, 1), record(1035, 2)), 7);
    assert.equal(wasm.read_buffer(state.byteOffset, ab, 0, 4), 0);
    assert.equal(play(0, record('glEnd'), record(1005)), 2);
    assert.equal(wasm.error(state.byteOffset, 0, 1), GL.INVALID_OPERATION);
    const vbo = fake.of('setVertexBuffer')[0].buffer;
    const bytes = fake.of('writeBuffer').find(w=>w.buffer === vbo).bytes;
    const values = new Float32Array(bytes.buffer, bytes.byteOffset, 3*44);
    assert.deepEqual([values[0], values[44], values[89]], [-1, 1, 1]);
    target.close();
    assert.deepEqual(fake.errors, []);
});

test('texture reservations, lifetimes and typed parameter replies agree with JS', async t=>{
    const route = t.mock.method(globalThis, 'fetch', async()=>
        new Response(readFileSync(url), { headers: { 'Content-Type': 'application/wasm' } }));
    const { directRoot } = await import('../src/layers/graphics/opengl-core/live/direct.mjs');
    route.mock.restore();
    const js = library(t);
    const rust = library(t, directRoot);
    const call = (name, ...args)=>{
        const expected = js.call(name, ...args);
        const actual = rust.call(name, ...args);
        const label = name + ' ' + args;
        assert.equal(actual, expected, label);
        assert.equal(rust.call('glGetError'), js.call('glGetError'), label);
        assert.deepEqual(rust.bytes.slice(512, 640), js.bytes.slice(512, 640), label);
        return actual;
    };
    const write = (type, at, values)=>{
        for (const { bytes } of [js, rust])
        {
            new type(bytes.buffer, at, values.length).set(values);
        }
    };
    const tex = GL.TEXTURE_2D;
    const cube = 0x8513;
    call('glBindTexture', tex, 2);
    call('glGenTextures', 3, 512);
    assert.deepEqual([...new Uint32Array(rust.bytes.buffer, 512, 3)], [1, 3, 4]);
    assert.equal(call('glIsTexture', 1), 0);
    assert.equal(call('glAreTexturesResident', 3, 512, 576), 0);
    call('glBindTexture', tex, 1);
    call('glBindTexture', cube, 3);
    call('glBindTexture', cube, 1);
    call('glBindTexture', 0xdead, 1);
    call('glBindTexture', tex, 4);
    assert.equal(call('glIsTexture', 1), 1);
    assert.equal(call('glAreTexturesResident', 3, 512, 576), 1);
    call('glGetIntegerv', 0x8514, 584);
    call('glGetIntegerv', 0x8069, 584);
    write(Float32Array, 704, [-1, 0.25, 2]);
    call('glPrioritizeTextures', 3, 512, 704);
    call('glPrioritizeTextures', -1, 512, 704);
    const read = (key, target = tex)=>{
        call('glGetTexParameterfv', target, key, 592);
        call('glGetTexParameteriv', target, key, 608);
    };
    read(0x8066, cube);
    read(0x8066);
    call('glBindTexture', tex, 1);
    read(0x8066);
    for (const [key, vals] of [[0x2800, [0x2600, 0x2601, 0x2700, 0x2600 + 0.5]],
        [0x2801, [0x2700, 0x2701, 0x2702, 0x2703, 0x2600, 0x2601, 4]],
        ...[0x2802, 0x2803, 0x8072].map(wrap=>[wrap, [0x2900, 0x812d, 0x812f, 0x8370, 0]]),
        [0x84fe, [0, 2, 8, 2.5]], [0x8066, [0.25, 1.5]]])
    {
        read(key);
        for (const value of vals)
        {
            call('glTexParameterf', tex, key, value);
            read(key);
        }
    }
    write(Float32Array, 704, [-1, 0.25, 0.5, 2]);
    call('glTexParameterfv', tex, 0x1004, 704);
    read(0x1004);
    read(0x8067);
    call('glActiveTextureARB', 0x84c3);
    call('glBindTexture', tex, 1);
    call('glDeleteTextures', 1, 512);
    call('glGetIntegerv', 0x8069, 584);
    call('glActiveTexture', 0x84c0);
    call('glGetIntegerv', 0x8069, 584);
    call('glGenTextures', 1, 512);
    assert.equal(call('glIsTexture', 1), 0);
    call('glBindTexture', tex, 1);
    for (const key of [0x1004, 0x8066, 0x2802, 0x84fe]) read(key);
    for (const name of [8192, 0xffffffff, 0x80000000])
    {
        call('glBindTexture', tex, name);
        assert.equal(call('glIsTexture', name), 1);
        call('glGetIntegerv', 0x8069, 584);
    }
    write(Uint32Array, 704, [0, 1, 1, 2, 999, 8192]);
    call('glDeleteTextures', 6, 704);
    assert.equal(call('glIsTexture', 8192), 0);
    assert.equal(call('glIsTexture', 0xffffffff), 1);
    call('glGenTextures', -1, 512);
});

test('texture slots survive collisions, exhaustion, deleted reservations and bad records', ()=>{
    const { wasm, state, play, memory } = context();
    const at = state.byteOffset;
    const out = at + wasm.context_words() * 4;
    const ids = new Uint32Array(memory.buffer, out, 8191);
    wasm.texture_profile(at, true);
    play(record('glBindTexture', 0xde1, 5));
    assert.equal(wasm.error(at, 0, 1), 0x502);
    assert.equal(wasm.reserve_textures(at, 8191, out), 1);
    assert.equal(ids[8190], 8191);
    assert.equal(state[5801], 8191);
    assert.equal(wasm.reserve_textures(at, 1, out), 0);
    assert.equal(wasm.error(at, 0, 1), 0x505);
    wasm.delete_textures(at, out, 8191);
    assert.equal(state[5801], 0);
    assert.equal(wasm.reserve_textures(at, 1, out), 1);
    wasm.texture_profile(at, false);
    for (const n of [1, 8192, 16383]) play(record('glBindTexture', 0xde1, n));
    ids[0] = 8192;
    wasm.delete_textures(at, out, 1);
    assert.equal(wasm.is_texture(at, 16383), 1);
    assert.equal(state[5801], 2);
    assert.equal(wasm.is_texture(at, 8192), 0);
    assert.ok(play(record('glPrioritizeTextures', 2, 0, 0, 1, 2, 0)) < 0);
    assert.ok(play(record('glBindTexture', 0xde1)) < 0);
    assert.equal(play(record('glPrioritizeTextures', 1, 0, 0, 1, 0)), 1);
    assert.equal(wasm.error(at, 0, 1), 0x505);
    play(record('glBegin', 4));
    assert.equal(wasm.is_texture(at, 1), 0);
    assert.equal(wasm.error(at, 0, 1), 0x502);
});

test('framebuffer and renderbuffer guest calls return the same bytes and errors as JS', async t=>{
    const route = t.mock.method(globalThis, 'fetch', async()=>
        new Response(readFileSync(url), { headers: { 'Content-Type': 'application/wasm' } }));
    const { directRoot } = await import('../src/layers/graphics/opengl-core/live/direct.mjs');
    route.mock.restore();
    const js = library(t);
    const rust = library(t, directRoot);
    const fb = 0x8d40;
    const rb = 0x8d41;
    const tex = GL.TEXTURE_2D;
    const color = 0x8ce0;
    const depth = 0x8d00;
    const call = (name, ...args)=>{
        const label = name + ' ' + args;
        const expected = js.call(name, ...args);
        const actual = rust.call(name, ...args);
        assert.equal(actual, expected, label);
        assert.equal(rust.call('glGetError'), js.call('glGetError'), label);
        assert.deepEqual(rust.bytes.slice(512, 640), js.bytes.slice(512, 640), label);
        return actual;
    };
    const write = (...values)=>{
        for (const { bytes } of [js, rust])
        {
            new Uint32Array(bytes.buffer, 704, values.length)
                .set(values);
        }
    };
    const ask = key=>call('glGetIntegerv', key, 616);
    const status = expected=>assert.equal(call('glCheckFramebufferStatus', fb), expected);
    const inspect = point=>{
        for (const key of [0x8cd0, 0x8cd1, 0x8cd2, 0x8cd3, 0x8cd4, 0x8da7,
            0x8212, 0x8213, 0x8214, 0x8215, 0x8216, 0x8217, 0x8211, 0x8210])
        {
            call('glGetFramebufferAttachmentParameteriv', fb, point, key, 608);
        }
    };
    for (const key of [0x8ca6, 0x8caa, 0x8ca7, 0x8824, 0x8cdf, 0x84e8, 0x8d57,
        0x9315, 0x9316, 0x9317, 0x9318, 0x8825, 0xc01, 0xc02]) ask(key);
    status(0x8cd5);
    call('glBindFramebuffer', fb, 50);
    call('glBindFramebuffer', 99, 0);
    call('glGenFramebuffers', -1, 512);
    call('glGenFramebuffers', 2, 512);
    call('glGenRenderbuffers', 2, 528);
    call('glGenTextures', 2, 544);
    assert.equal(call('glIsFramebuffer', 1), 0);
    assert.equal(call('glIsRenderbuffer', 1), 0);
    call('glBindFramebuffer', 0x8ca9, 1);
    ask(0x8ca6);
    ask(0x8caa);
    assert.equal(call('glIsFramebuffer', 1), 1);
    status(0x8cd7);
    call('glBindFramebuffer', fb, 1);
    call('glFramebufferTexture2D', fb, color, tex, 1, 0);
    call('glBindTexture', tex, 1);
    call('glFramebufferTexture2D', fb, color, tex, 1, -1);
    call('glFramebufferTexture2D', fb, color, 0x8515, 1, 0);
    call('glFramebufferTexture2D', fb, color, tex, 1, 0);
    status(0x8cd6);
    call('glTexImage2D', tex, 0, 0x8058, 32, 16, 0, 0x1908, 0x1401, 0);
    status(0x8cd5);
    inspect(color);
    call('glBindRenderbuffer', rb, 1);
    assert.equal(call('glIsRenderbuffer', 1), 1);
    ask(0x8ca7);
    call('glRenderbufferStorage', rb, 0x88f0, 32, -1);
    call('glRenderbufferStorageMultisample', rb, 5, 0x88f0, 32, 16);
    call('glRenderbufferStorage', rb, 0x88f0, 32, 32);
    call('glFramebufferRenderbuffer', fb, 0x821a, rb, 1);
    status(0x8cdd);
    call('glRenderbufferStorage', rb, 0x88f0, 32, 16);
    status(0x8cd5);
    for (const key of [0x8d42, 0x8d43, 0x8d44, 0x8cab, 0x8d50, 0x8d51, 0x8d52, 0x8d53,
        0x8d54, 0x8d55]) call('glGetRenderbufferParameteriv', rb, key, 612);
    inspect(depth);
    call('glDrawBuffer', 0x405);
    call('glReadBuffer', color+1);
    status(0x8cdc);
    call('glReadBuffer', color);
    write(color+1, 0, color);
    call('glDrawBuffers', 3, 704);
    for (const key of [0xc01, 0xc02, 0x8825, 0x8826, 0x8827, 0x8828]) ask(key);
    status(0x8cdb);
    write(color, color);
    call('glDrawBuffers', 2, 704);
    call('glDrawBuffer', color);
    status(0x8cd5);
    call('glBindFramebuffer', fb, 0);
    call('glDeleteTextures', 1, 544);
    call('glDeleteRenderbuffers', 1, 528);
    call('glGenTextures', 1, 544);
    call('glBindTexture', tex, 1);
    call('glBindFramebuffer', fb, 1);
    status(0x8cd5);
    inspect(color);
    call('glFramebufferRenderbuffer', fb, 0x821a, rb, 0);
    call('glFramebufferTexture2D', fb, color, tex, 1, 0);
    status(0x8cd6);
    call('glDeleteTextures', 1, 544);
    status(0x8cd7);
    call('glFramebufferParameteri', fb, 0x9310, 24);
    call('glFramebufferParameteri', fb, 0x9311, 32);
    status(0x8cd5);
    call('glNamedFramebufferParameteri', 1, 0x9314, 3);
    for (const key of [0x9310, 0x9311, 0x9312, 0x9313, 0x9314, 0xc32, 0xc33, 0x80a8,
        0x80a9, 0x8b9b, 0x8b9a]) call('glGetNamedFramebufferParameteriv', 1, key, 620);
    call('glDeleteFramebuffers', 2, 512);
    ask(0x8ca6);
    ask(0x8caa);
    call('glCreateFramebuffers', 1, 512);
    call('glCreateRenderbuffers', 1, 528);
    assert.equal(call('glIsFramebuffer', 1), 1);
    assert.equal(call('glIsRenderbuffer', 1), 1);
    for (const point of [0x400, 0x401, 0x402, 0x1801, 0x1802]) inspect(point);
    call('glNamedRenderbufferStorage', 1, 0x8058, 24, 16);
    call('glGetNamedRenderbufferParameteriv', 1, 0x8d42, 620);
    call('glNamedFramebufferRenderbuffer', 1, color, rb, 1);
    assert.equal(call('glCheckNamedFramebufferStatus', 1, 0x8ca8), 0x8cd5);
    call('glGetNamedFramebufferAttachmentParameteriv', 1, color, 0x8cd0, 620);
    call('glNamedFramebufferDrawBuffer', 1, color+1);
    call('glNamedFramebufferReadBuffer', 1, color+1);
    assert.equal(call('glCheckNamedFramebufferStatus', 1, fb), 0x8cdb);
    call('glNamedFramebufferDrawBuffer', 1, color);
    assert.equal(call('glCheckNamedFramebufferStatus', 1, fb), 0x8cdc);
    call('glNamedFramebufferReadBuffer', 1, color);
    call('glNamedFramebufferRenderbuffer', 999, color, rb, 1);
    call('glNamedRenderbufferStorage', 999, 0x8058, 24, 16);
    call('glCheckNamedFramebufferStatus', 999, fb);
    call('glCheckNamedFramebufferStatus', 1, 0xdead);
    write(color, depth);
    call('glInvalidateNamedFramebufferData', 1, 2, 704);
    call('glInvalidateFramebuffer', fb, 2, 704);
    call('glInvalidateFramebuffer', 99, 2, 704);
    call('glInvalidateSubFramebuffer', fb, 2, 704, 0, 0, 1, -1);
    call('glBindFramebuffer', 0x8ca8, 1);
    call('glInvalidateFramebuffer', 0x8ca8, 2, 704);
    call('glBindFramebuffer', 0x8ca8, 0);
    call('glInvalidateNamedFramebufferSubData', 1, 2, 704, 0, 0, -1, 1);
    for (const key of [0x8ca6, 0x8ca7, 0x8caa]) ask(key);
    call('glBindTexture', tex, 2);
    call('glTexImage2D', tex, 0, 0x8058, 16, 8, 0, 0x1908, 0x1401, 0);
    call('glNamedFramebufferTexture', 1, color, 2, 0);
    call('glNamedFramebufferTextureLayer', 1, color, 2, 0, 0);
    call('glGetNamedFramebufferAttachmentParameteriv', 1, color, 0x8cd1, 620);
    call('glBindFramebuffer', fb, 1);
    call('glFramebufferTexture', fb, color, 2, 0);
    status(0x8cd5);
    call('glFramebufferTexture2D', fb, color, tex, 2, 1);
    status(0x8cd6);
    call('glGenerateMipmap', tex);
    status(0x8cd5);
    call('glTexImage2D', tex, 1, 0x8058, 0, 0, 0, 0x1908, 0x1401, 0);
    status(0x8cd6);
    call('glGenerateTextureMipmap', 2);
    status(0x8cd5);
    for (const [mask, filter] of [[0x80000000, 0x2600], [0x4000, 0x1234], [0x100, 0x2601]])
    {
        call('glBlitFramebuffer', 0, 0, 1, 1, 0, 0, 1, 1, mask, filter);
    }
    call('glBlitNamedFramebuffer', 999, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0x4000, 0x2601);
    call('glClearBufferfi', 0x1800, 0, 1, 0);
    call('glClearNamedFramebufferfv', 1, 0x1800, 4, 704);
    call('glClearBufferfv', 0x1802, 0, 704);
    call('glGetIntegerv', 0x8ca6, 620);
});

test('framebuffer ring validates an EXT name, keeps read separate and releases storage', ()=>{
    const memory = new WebAssembly.Memory({ initial: 64, maximum: 32768, shared: true });
    const blocks = new Set();
    let next = 131072;
    const run = { memory, place(size){
        const address = next;
        next += (size+15)&~15;
        blocks.add(address);
        return address;
    }, give(address){ assert.ok(blocks.delete(address)); } };
    let api;
    const root = createRustRoot({ run }, module, (given, words, floatView, wasm)=>{
        api = wasm;
        return { issue(op, data, at, size){
            if (op === 38)
            {
                return run.place(size);
            }
            if (op === 39)
            {
                run.give(size);
            }
            return 0;
        }, close(){ wasm.release_framebuffers(words.byteOffset); } };
    });
    const gl = root.CreateContext();
    gl.attach({ width: 50, height: 40, doubleBuffered: true });
    const state = 131072 + STATE_AT;
    const get = key=>{
        assert.equal(api.read_state(state, key, 1), 1);
        return new Float64Array(memory.buffer, state+6104*4, 1)[0];
    };
    assert.equal(get(0xc02), GL.BACK);
    // The context's, and the state of the heap the contexts share.
    assert.equal(blocks.size, 2);
    const id = 0x80000000;
    gl.glBindFramebufferEXT(0x8ca8, id);
    assert.equal(blocks.size, 3);
    assert.equal(gl.glIsFramebuffer(id), 1);
    assert.equal(get(0x8ca6), 0);
    assert.equal(get(0x8caa), id);
    gl.glBindFramebuffer(0x8ca9, id);
    gl.glDrawBuffer(GL.NONE);
    gl.glReadBuffer(GL.NONE);
    assert.equal(get(0x8ca6), id);
    assert.equal(get(0xc02), 0);
    assert.equal(gl.glCheckFramebufferStatus(0x8d40), 0x8cd7);
    gl.glClear(GL.COLOR_BUFFER_BIT);
    assert.equal(api.error(state, 0, 1), 0x506);
    gl.glDeleteFramebuffers([id]);
    assert.equal(get(0xc02), GL.BACK);
    assert.equal(get(0x8ca6), 0);
    gl.glBindFramebuffer(0x8d40, id);
    assert.equal(api.error(state, 0, 1), 0x502);
    const all = gl.glGenFramebuffers(3000);
    assert.equal(new Set(all).size, 3000);
    assert.equal(gl.glGenFramebuffers(1)[0], 3001);
    const held = blocks.size;
    gl.glDeleteFramebuffers(all);
    assert.equal(gl.glCreateFramebuffers(1)[0], 1);
    assert.ok(blocks.size <= held);
    root.close();
    assert.equal(blocks.size, 0);
});

test('point and line records follow JS for ranges, sizes, enables and invalid calls', t=>{
    const { c, send, check } = compareState(t);
    for (const key of [GL.POINT_SIZE, GL.POINT_SIZE_RANGE, GL.POINT_SIZE_GRANULARITY,
        GL.ALIASED_POINT_SIZE_RANGE, GL.LINE_WIDTH, GL.LINE_WIDTH_RANGE,
        GL.LINE_WIDTH_GRANULARITY, GL.ALIASED_LINE_WIDTH_RANGE])
    {
        check(key);
    }
    for (const [command, key] of [['glPointSize', GL.POINT_SIZE], ['glLineWidth', GL.LINE_WIDTH]])
    {
        for (const value of [2.5, 0, -1.5, 100.25, 0.125, NaN, 1])
        {
            send(command, ...floats(value));
            check(key);
        }
        send('glBegin', GL.POINTS);
        send(command, ...floats(8));
        send('glEnd');
        check(key);
        assert.ok(c.play(record(command)) < 0);
    }
    for (const cap of [GL.LINE_SMOOTH, GL.POINT_SMOOTH, GL.POLYGON_SMOOTH, GL.LINE_STIPPLE,
        GL.POLYGON_OFFSET_LINE, GL.POLYGON_OFFSET_POINT, GL.POINT_SPRITE, GL.PROGRAM_POINT_SIZE,
        GL.MULTISAMPLE, GL.SAMPLE_ALPHA_TO_COVERAGE, GL.SAMPLE_ALPHA_TO_ONE, GL.SAMPLE_COVERAGE,
        GL.SAMPLE_MASK, GL.SAMPLE_SHADING])
    {
        check(cap);
        send('glEnable', cap);
        check(cap);
        send('glDisable', cap);
        check(cap);
    }
});

test('sample, point and provoking vertex guest replies agree with JS', async t=>{
    const route = t.mock.method(globalThis, 'fetch', async()=>
        new Response(readFileSync(url), { headers: { 'Content-Type': 'application/wasm' } }));
    const { directRoot } = await import('../src/layers/graphics/opengl-core/live/direct.mjs');
    route.mock.restore();
    const js = library(t);
    const rust = library(t, directRoot);
    const call = (name, ...args)=>{
        const label = name + ' ' + args;
        const expected = js.call(name, ...args);
        assert.equal(rust.call(name, ...args), expected, label);
        assert.equal(rust.call('glGetError'), js.call('glGetError'), label);
        assert.deepEqual(rust.bytes.slice(512, 544), js.bytes.slice(512, 544), label);
    };
    const get = (...keys)=>{
        for (const key of keys)
        {
            for (const kind of ['Boolean', 'Integer', 'Float', 'Double', 'Integer64'])
            {
                for (const { bytes } of [js, rust]) bytes.fill(0xcc, 512, 544);
                call('glGet' + kind + 'v', key, 512);
            }
        }
    };
    const write = (...values)=>{
        for (const { bytes } of [js, rust])
        {
            new Uint32Array(bytes.buffer, 704, values.length).set(values);
        }
    };
    const samples = [GL.SAMPLE_BUFFERS, GL.SAMPLES, GL.SAMPLE_COVERAGE_VALUE,
        GL.SAMPLE_COVERAGE_INVERT, GL.MIN_SAMPLE_SHADING_VALUE, GL.SAMPLE_MASK_VALUE,
        GL.MAX_SAMPLE_MASK_WORDS];
    const params = [GL.POINT_SIZE_MIN, GL.POINT_SIZE_MAX, GL.POINT_FADE_THRESHOLD_SIZE,
        GL.POINT_DISTANCE_ATTENUATION, GL.POINT_SPRITE_COORD_ORIGIN];
    get(...samples, ...params, GL.PROVOKING_VERTEX, GL.QUADS_FOLLOW_PROVOKING_VERTEX_CONVENTION,
        GL.LINE_STIPPLE_PATTERN, GL.LINE_STIPPLE_REPEAT);
    call('glGetInteger64v', 0x9111, 512);
    for (const factor of [-20, 7, 300])
    {
        call('glLineStipple', factor, factor*0x1234);
        get(GL.LINE_STIPPLE_PATTERN, GL.LINE_STIPPLE_REPEAT);
    }
    call('glPointSize', ...floats(8.5));
    call('glLineWidth', ...floats(2.125));
    get(GL.POINT_SIZE, GL.LINE_WIDTH);
    for (const key of params.slice(0, 3))
    {
        call('glPointParameterf', key, ...floats(0.625));
        call('glPointParameterf', key, ...floats(-1));
        get(key);
        call('glPointParameteri', key, 16777217);
        get(key);
    }
    write(...floats(0.75, 0.125, 0.5));
    call('glPointParameterfv', GL.POINT_DISTANCE_ATTENUATION, 704);
    get(...params);
    write(16777217, -100, 1);
    call('glPointParameteriv', GL.POINT_DISTANCE_ATTENUATION, 704);
    call('glPointParameteri', GL.POINT_SPRITE_COORD_ORIGIN, GL.LOWER_LEFT);
    call('glPointParameteri', GL.POINT_SPRITE_COORD_ORIGIN, -1);
    call('glPointParameteri', 0xdead, 1);
    get(...params);
    for (const mode of [GL.FIRST_VERTEX_CONVENTION, 0xbeef, GL.LAST_VERTEX_CONVENTION])
    {
        call('glProvokingVertex', mode);
        get(GL.PROVOKING_VERTEX);
    }
    for (const sample of [0.125, 1.5, -1])
    {
        call('glSampleCoverage', ...floats(sample), sample < 0 ? 0 : 1);
        call('glMinSampleShading', ...floats(sample));
        get(...samples);
    }
    call('glSampleMaski', 0, 0x80000001);
    call('glSampleMaski', 1, 0xff);
    get(GL.SAMPLE_MASK_VALUE);
    call('glGetMultisamplefv', GL.SAMPLE_POSITION, 0, 512);
    call('glGetMultisamplefv', GL.SAMPLE_POSITION, 1, 512);
    call('glGetMultisamplefv', GL.POINT_SIZE, 0, 512);
    call('glBegin', GL.LINES);
    call('glSampleMaski', 0, 3);
    call('glPointParameteri', GL.POINT_SIZE_MAX, 8);
    call('glProvokingVertex', GL.FIRST_VERTEX_CONVENTION);
    call('glGetMultisamplefv', GL.SAMPLE_POSITION, 0, 512);
    call('glEnd');
    get(...params, GL.PROVOKING_VERTEX, GL.SAMPLE_MASK_VALUE);
});

test('scalar point attenuation replaces all three coefficients on direct and worker GL', async t=>{
    let played;
    const guests = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const call = compareGuests(guests, 512);
    const key = GL.POINT_DISTANCE_ATTENUATION;
    for (const { bytes } of guests)
    {
        new Float32Array(bytes.buffer, bytes.byteOffset+704, 3).set([1, 0.5, 0.25]);
    }
    call('glPointParameterfv', key, 704);
    call('glPushAttrib', GL.POINT_BIT);
    call('glPointParameterf', key, ...floats(0.625));
    call('glGetBooleanv', key, 512);
    call('glGetIntegerv', key, 512);
    // Conversion of undefined to NaN can produce a different payload on ARM64.
    // Compare all three typed values and check that the trailing bytes are intact.
    function scalarValues(value){
        for (const [getter, Type] of [['glGetFloatv', Float32Array],
            ['glGetDoublev', Float64Array]])
        {
            for (const guest of guests)
            {
                const { bytes } = guest;
                bytes.fill(0xcc, 512, 640);
                guest.call(getter, key, 512);
                assert.equal(guest.call('glGetError'), GL.NO_ERROR);
                const result = new Type(bytes.buffer, bytes.byteOffset + 512, 3);
                assert.deepEqual([...result], [value, NaN, NaN], getter);
                assert.ok(bytes.subarray(512 + result.byteLength, 640).every(b=>b === 0xcc));
            }
        }
    }
    scalarValues(0.625);
    const { bytes } = guests[0];
    const result = new Float64Array(bytes.buffer, bytes.byteOffset+512, 3);
    await guests[2].call('wglSwapBuffers', 0x900d);
    assert.deepEqual([...played.glGetFloatv(key)], [...result]);
    call('glPopAttrib');
    call('glGetDoublev', key, 512);
    assert.deepEqual([...result], [1, 0.5, 0.25]);
    call('glPointParameteri', key, -3);
    scalarValues(-3);
});

test('listed glPointSize uses the first float and preserves size on errors', async t=>{
    const contexts = [];
    await libraries(t, undefined, [], { onContext(gl){ contexts.push(gl); } });
    assert.equal(contexts.length, 3);
    for (const gl of contexts)
    {
        for (const size of [5.5, 0, -1, NaN])
        {
            const words = new Uint32Array(record('glPointSize', ...floats(size)));
            const stream = new Uint8Array(words.buffer);
            assert.equal(GL_COMMANDS.runCommands(gl, stream, [], assert.fail), 1);
            assert.equal(gl.glGetError(), size > 0 ? GL.NO_ERROR : GL.INVALID_VALUE);
            assert.deepEqual([...gl.glGetFloatv(GL.POINT_SIZE)], [5.5]);
        }
    }
});

test('glClearAccum matches JS queries and the accumulation attribute group', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const call = compareGuests(contexts, 512);
    const accum = ()=>{
        for (const kind of ['Boolean', 'Integer', 'Integer64', 'Double', 'Float'])
        {
            call('glGet' + kind + 'v', GL.ACCUM_CLEAR_VALUE, 512);
        }
        const { bytes } = contexts[0];
        return [...new Float32Array(bytes.buffer, bytes.byteOffset+512, 4)];
    };
    assert.deepEqual(accum(), [0, 0, 0, 0]);
    call('glClearColor', ...floats(1, 0, 1, 0));
    call('glClearAccum', ...floats(-2, 0.25, 0.5, 3));
    const saved = [0, 0.25, 0.5, 1];
    assert.deepEqual(accum(), saved);
    call('glPushAttrib', GL.ACCUM_BUFFER_BIT);
    call('glPushAttrib', GL.COLOR_BUFFER_BIT);
    call('glClearAccum', ...floats(1, 1, 0, 0));
    call('glPopAttrib');
    assert.deepEqual(accum(), [1, 1, 0, 0]);
    call('glPopAttrib');
    call('glClear', GL.ACCUM_BUFFER_BIT);
    for (const { call: ask } of contexts)
    {
        ask('glBegin', GL.TRIANGLES);
        ask('glClearAccum', ...floats(0, 0, 0, 0));
        ask('glEnd');
        assert.equal(ask('glGetError'), GL.INVALID_OPERATION);
    }
    assert.deepEqual(accum(), saved);
    call('glGetFloatv', GL.COLOR_CLEAR_VALUE, 512);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.deepEqual([...played.glGetFloatv(GL.ACCUM_CLEAR_VALUE)], saved);
    assert.ok(context().play(record(1078, ...floats(1, 1, 1))) < 0);
});

test('glAccum matches JS errors and reports empty storage once on execution', async t=>{
    const messages = [];
    const options = { recordDraws: true, divergence(api, detail){
        if (detail.includes('glAccum'))
        {
            messages.push(detail);
        }
    } };
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const js = library(t, playedOpengl, undefined, shared, undefined, options);
    const [, direct, worker] = await libraries(t, undefined, [], options);
    for (const lib of [js, direct, worker])
    {
        const { call, bytes } = lib;
        messages.length = 0;
        const flush = async()=>{
            if (lib === direct)
            {
                call('glFlush');
            }
            else
            {
                assert.equal(await call('wglSwapBuffers', 0x900d), 1);
                await lib.settled();
            }
        };
        call('glBegin', GL.POINTS);
        call('glAccum', 0x0100, ...floats(1));
        call('glEnd');
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        call('glClearAccum', ...floats(0.25, 0.5, 0.75, 1));
        call('glNewList', 1, GL.COMPILE);
        call('glAccum', 0x0100, ...floats(-0.5));
        call('glEndList');
        await flush();
        assert.deepEqual(messages, []);
        call('glCallList', 1);
        await flush();
        assert.deepEqual(messages,
            ['the accumulation buffer is accepted and empty: glAccum has no effect']);
        // JS does not validate the operation enum against an absent buffer.
        call('glAccum', 0xdead, ...floats(2));
        call('glAccum', 0x0102, ...floats(1));
        call('glGetFloatv', GL.ACCUM_CLEAR_VALUE, 512);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual([...new Float32Array(bytes.buffer, bytes.byteOffset+512, 4)],
            [0.25, 0.5, 0.75, 1]);
        await flush();
        assert.equal(messages.length, 1);
        assert.deepEqual(lib.fake.errors, []);
    }
    assert.ok(context().play(record(1085, 0x0100)) < 0);
});

test('core profiles reject glAccum in JS, direct and worker GL', async t=>{
    for (const { call } of await libraries(t, [0x2091, 4, 0x2092, 6, 0x9126, 1, 0]))
    {
        call('glAccum', 0x0100, ...floats(1));
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
    }
});

test('integer buffer clears preserve signedness, stencil and stored clear state', async t=>{
    const contexts = await libraries(t);
    const [js, ...live] = contexts;
    const call = compareGuests(contexts, 512);
    const colours = [];
    call('glClearColor', ...floats(0.25, 0.5, 0.75, 1));
    call('glClearStencil', 17);
    for (const { bytes } of contexts)
    {
        new Int32Array(bytes.buffer, bytes.byteOffset+704, 4).set([-2, 0, 1, -2147483648]);
    }
    for (const name of ['glClearBufferiv', 'glClearBufferuiv'])
    {
        call(name, GL.COLOR, 0, 704);
        await js.call('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, 800);
        colours.push([...js.bytes.slice(800, 804)]);
        call(name, GL.COLOR, -1, 704);
        call(name, GL.COLOR, 4, 704);
        call(name, GL.DEPTH, 0, 704);
    }
    assert.deepEqual(colours, [[0, 0, 255, 0], [255, 0, 255, 255]]);
    call('glClearBufferuiv', GL.STENCIL, 0, 704);
    call('glClearBufferiv', GL.STENCIL, 1, 704);
    call('glClearBufferiv', GL.STENCIL, 0, 704);
    call('glGetFloatv', GL.COLOR_CLEAR_VALUE, 512);
    call('glGetIntegerv', GL.STENCIL_CLEAR_VALUE, 512);
    for (const { call: ask, fake, worker } of live)
    {
        if (worker)
        {
            await ask('wglSwapBuffers', 0x900d);
        }
        else
        {
            ask('glFlush');
        }
        const passes = fake.of('beginRenderPass').map(p=>p.descriptor);
        // The first is the pass's own, and the one in it a draw of the colour.
        assert.deepEqual([...passes.map(p=>p.colorAttachments[0]).filter(a=>a?.loadOp === 'clear')
            .map(a=>a.clearValue.map((/** @type {number} */ v)=>v*255)),
        ...fake.of('draw').filter(({ args })=>args[3])
            .map(({ args })=>[...new Uint8Array(Uint32Array.of(args[3]).buffer)])], colours);
        assert.deepEqual([...passes.map(p=>p.depthStencilAttachment)
            .filter(a=>a?.stencilLoadOp === 'clear').map(a=>a.stencilClearValue),
        ...fake.of('setStencilReference').map(set=>set.reference).filter(Boolean)], [254]);
    }
});

test('a texture lies in what holds its format, and packed floats in halves where none draws into'
    + ' them', async t=>{
    const wanted = [[0x8058, 'rgba8unorm'], [0x8229, 'r8unorm'], [0x8f97, 'rgba8snorm'],
        [0x881a, 'rgba16float'], [0x822e, 'r32float'], [0x8c3d, 'rgb9e5ufloat'],
        [0x8c43, 'rgba8unorm-srgb'], [TEX.RGBA8UI, 'rgba8uint'], [0x8c3a, 'rgba16float']];
    for (const { call, fake } of (await libraries(t)).slice(1))
    {
        for (const [k, [internal]] of wanted.entries())
        {
            call('glBindTexture', GL.TEXTURE_2D, k + 1);
            call('glTexStorage2D', GL.TEXTURE_2D, 1, internal, 4, 4);
            assert.equal(call('glGetError'), GL.NO_ERROR);
        }
        await call('glFinish');
        assert.deepEqual(fake.of('createTexture').map(({ descriptor })=>descriptor)
            .filter(({ size })=>size[0] === 4).map(({ format })=>format),
        wanted.map(([, format])=>format));
    }
});

test('glRenderMode keeps custom restart draws and reports zero hits like JS', async t=>{
    let played;
    const messages = [];
    const options = { recordDraws: true, onPlayedContext(gl){ played = gl; },
        divergence(api, detail){
            if (detail.includes('selection and feedback'))
            {
                messages.push(detail);
            }
        } };
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const js = library(t, playedOpengl, undefined, shared, undefined, options);
    const [, direct, worker] = await libraries(t, undefined, [], options);
    for (const lib of [js, direct, worker])
    {
        messages.length = 0;
        const { call, bytes, fake } = lib;
        const mode = ()=>{
            call('glGetIntegerv', GL.RENDER_MODE, 512);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            return new DataView(bytes.buffer, bytes.byteOffset).getUint32(512, true);
        };
        assert.equal(mode(), GL.RENDER);
        new Float32Array(bytes.buffer, bytes.byteOffset+1024, 8).set([-1, -1, 1, -1, 1, 1, -1, 1]);
        bytes.set([0, 1, 2, 7, 0, 2, 3], 2048);
        call('glVertexPointer', 2, GL.FLOAT, 0, 1024);
        call('glEnableClientState', GL.VERTEX_ARRAY);
        call('glEnable', GL.PRIMITIVE_RESTART);
        call('glPrimitiveRestartIndex', 7);
        for (const next of [GL.SELECT, GL.FEEDBACK, GL.RENDER])
        {
            assert.equal(call('glRenderMode', next), 0);
            assert.equal(mode(), next);
            call('glDrawElements', GL.TRIANGLES, 7, GL.UNSIGNED_BYTE, 2048);
            assert.equal(call('glGetError'), GL.NO_ERROR);
        }
        call('glPushAttrib', GL.ALL_ATTRIB_BITS);
        call('glRenderMode', GL.SELECT);
        call('glPopAttrib');
        assert.equal(mode(), GL.SELECT);
        assert.equal(call('glRenderMode', GL.RENDER_MODE), 0);
        assert.equal(call('glGetError'), GL.INVALID_ENUM);
        call('glBegin', GL.TRIANGLES);
        assert.equal(call('glRenderMode', GL.RENDER), 0);
        call('glEnd');
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        assert.equal(mode(), GL.SELECT);
        if (lib === direct)
        {
            call('glFlush');
        }
        else
        {
            assert.equal(await call('wglSwapBuffers', 0x900d), 1);
            await lib.settled();
        }
        assert.equal(messages.length, 1);
        assert.deepEqual(fake.errors, []);
        assert.deepEqual(fake.of('drawIndexed').map(d=>d.args[0]), [3, 3, 3, 3, 3, 3]);
    }
    assert.equal(played.glGetIntegerv(GL.RENDER_MODE)[0], GL.SELECT);
});

test('glLogicOp matches JS modes, errors and colour attribute restoration', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const call = compareGuests(contexts, 512);
    const mode = ()=>call('glGetIntegerv', GL.LOGIC_OP_MODE, 512);
    assert.equal(mode(), GL.COPY);
    for (let op = GL.CLEAR; op <= GL.SET; op++)
    {
        call('glLogicOp', op);
        assert.equal(mode(), op);
    }
    for (const op of [GL.CLEAR-1, GL.SET+1, 0xffffffff])
    {
        call('glLogicOp', op);
        assert.equal(mode(), GL.SET);
    }
    call('glEnable', GL.INDEX_LOGIC_OP);
    call('glLogicOp', GL.XOR);
    call('glPushAttrib', GL.COLOR_BUFFER_BIT);
    call('glDisable', GL.INDEX_LOGIC_OP);
    call('glEnable', GL.COLOR_LOGIC_OP);
    call('glLogicOp', GL.NOOP);
    call('glPushAttrib', GL.ENABLE_BIT);
    call('glLogicOp', GL.AND);
    call('glPopAttrib');
    assert.equal(mode(), GL.AND);
    call('glPopAttrib');
    assert.equal(mode(), GL.XOR);
    call('glIsEnabled', GL.INDEX_LOGIC_OP);
    call('glIsEnabled', GL.COLOR_LOGIC_OP);
    for (const { call: ask } of contexts)
    {
        ask('glBegin', GL.TRIANGLES);
        ask('glLogicOp', GL.COPY);
        ask('glEnd');
        assert.equal(ask('glGetError'), GL.INVALID_OPERATION);
    }
    for (const kind of ['Boolean', 'Float', 'Double', 'Integer64'])
    {
        call('glGet' + kind + 'v', GL.LOGIC_OP_MODE, 512);
    }
    assert.equal(mode(), GL.XOR);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.equal(played.glGetIntegerv(GL.LOGIC_OP_MODE)[0], GL.XOR);
    assert.equal(played.glIsEnabled(GL.INDEX_LOGIC_OP), GL.TRUE);
    assert.equal(played.glIsEnabled(GL.COLOR_LOGIC_OP), GL.FALSE);
    assert.ok(context().play(record(1077)) < 0);
});

test('WebGPU reports colour logic operations once on draw and keeps flat draws intact', async t=>{
    const messages = [];
    const options = { recordDraws: true, divergence(api, detail){
        if (/colour logic operation/.test(detail))
        {
            messages.push(detail);
        }
    } };
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const js = library(t, playedOpengl, undefined, shared, undefined, options);
    const [, direct, worker] = await libraries(t, undefined, [], options);
    const submit = async lib=>{
        messages.length = 0;
        const { call, fake } = lib;
        const flush = async()=>{
            if (lib === direct)
            {
                call('glFlush');
            }
            else
            {
                assert.equal(await call('wglSwapBuffers', 0x900d), 1);
                await lib.settled();
            }
        };
        const draw = ()=>{
            call('glBegin', GL.TRIANGLES);
            for (const [x, y] of [[0, 0], [1, 0], [0, 1], [0, 1], [1, 0], [1, 1]])
            {
                call('glVertex2f', ...floats(x, y));
            }
            call('glEnd');
        };
        call('glShadeModel', GL.FLAT);
        call('glLogicOp', GL.NOOP);
        call('glEnable', GL.INDEX_LOGIC_OP);
        draw();
        call('glEnable', GL.COLOR_LOGIC_OP);
        await flush();
        assert.deepEqual(messages, []);
        draw();
        call('glLogicOp', GL.XOR);
        draw();
        await flush();
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual(fake.errors, []);
        const draws = [...fake.of('draw').filter(d=>d.args[0] !== 3), ...fake.of('drawIndexed')];
        return { vertices: draws.reduce((n, d)=>n+d.args[0], 0), messages: [...messages] };
    };
    const expected = await submit(js);
    assert.equal(expected.vertices, 18);
    assert.equal(expected.messages.length, 1);
    assert.deepEqual(await submit(direct), expected);
    assert.deepEqual(await submit(worker), expected);
});

test('colour clamps and sample masks match JS queries, errors and attribute groups', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const call = compareGuests(contexts, 512);
    const targets = [GL.CLAMP_VERTEX_COLOR, GL.CLAMP_FRAGMENT_COLOR, GL.CLAMP_READ_COLOR];
    const check = ()=>{
        for (const key of [...targets, GL.SAMPLE_MASK, GL.SAMPLE_MASK_VALUE])
        {
            for (const kind of ['Boolean', 'Integer', 'Float', 'Double', 'Integer64'])
            {
                call('glGet' + kind + 'v', key, 512);
            }
        }
    };
    check();
    for (const mode of [GL.FALSE, GL.TRUE, GL.FIXED_ONLY])
    {
        for (const target of targets) call('glClampColor', target, mode);
        check();
    }
    call('glPushAttrib', GL.LIGHTING_BIT | GL.MULTISAMPLE_BIT);
    call('glClampColor', GL.CLAMP_VERTEX_COLOR, GL.FALSE);
    call('glEnable', GL.SAMPLE_MASK);
    call('glSampleMaski', 0, 0x80000000);
    call('glPushAttrib', GL.COLOR_BUFFER_BIT);
    for (const target of targets) call('glClampColor', target, GL.TRUE);
    call('glSampleMaski', 0, 2);
    call('glPopAttrib');
    check();
    call('glPopAttrib');
    check();
    call('glClampColor', GL.CLAMP_FRAGMENT_COLOR, GL.FALSE);
    call('glClampColor', GL.CLAMP_READ_COLOR, GL.TRUE);
    call('glClampColor', GL.SAMPLE_MASK, GL.TRUE);
    call('glClampColor', GL.CLAMP_FRAGMENT_COLOR, 2);
    call('glSampleMaski', 1, 0);
    for (const { call: ask } of contexts)
    {
        ask('glBegin', GL.TRIANGLES);
        ask('glClampColor', GL.CLAMP_READ_COLOR, GL.FALSE);
        ask('glEnd');
        assert.equal(ask('glGetError'), GL.INVALID_OPERATION);
    }
    check();
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.deepEqual(targets.map(key=>played.glGetIntegerv(key)[0]), [GL.FIXED_ONLY, 0, 1]);
    assert.equal(played.glGetIntegerv(GL.SAMPLE_MASK_VALUE)[0], -1);
    assert.equal(played.glIsEnabled(GL.SAMPLE_MASK), GL.FALSE);
    assert.ok(context().play(record(1074, GL.CLAMP_VERTEX_COLOR)) < 0);
});

test('sample masks leave single-sample draws intact and report limitations once like JS', async t=>{
    const messages = [];
    let played;
    const options = { recordDraws: true, onPlayedContext(gl){ played = gl; },
        divergence(api, detail){
            if (/glSampleMaski|glClampColor/.test(detail))
            {
                messages.push(detail);
            }
        } };
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const js = library(t, playedOpengl, undefined, shared, undefined, options);
    const [, direct, worker] = await libraries(t, undefined, [], options);
    const submit = async lib=>{
        messages.length = 0;
        const { call, fake } = lib;
        call('glSampleMaski', 1, 0);
        assert.equal(call('glGetError'), GL.INVALID_VALUE);
        call('glEnable', GL.SAMPLE_MASK);
        for (const mask of [1, 0, 2, 0x80000001, 0x80000000])
        {
            call('glSampleMaski', 0, mask);
            call('glClampColor', GL.CLAMP_FRAGMENT_COLOR, mask & 1);
            call('glBegin', GL.TRIANGLES);
            call('glVertex2f', ...floats(0, 0));
            call('glVertex2f', ...floats(1, 0));
            call('glVertex2f', ...floats(0, 1));
            call('glVertex2f', ...floats(0, 1));
            call('glVertex2f', ...floats(1, 0));
            call('glVertex2f', ...floats(1, 1));
            call('glEnd');
        }
        if (lib === direct)
        {
            call('glFlush');
        }
        else
        {
            assert.equal(await call('wglSwapBuffers', 0x900d), 1);
            await lib.settled();
        }
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual(fake.errors, []);
        for (const { descriptor } of fake.of('createRenderPipeline'))
        {
            assert.equal(descriptor.multisample?.count ?? 1, 1);
            assert.equal((descriptor.multisample?.mask ?? 0xffffffff) & 1, 1);
        }
        // Exclude the full-screen presentation triangle.
        const draws = fake.of('draw').filter(d=>d.args[0] !== 3);
        return { vertices: draws.reduce((n, d)=>n+d.args[0], 0), messages: [...messages] };
    };
    const expected = await submit(js);
    assert.equal(expected.vertices, 30);
    assert.equal(expected.messages.length, 3);
    assert.deepEqual(await submit(direct), expected);
    assert.deepEqual(await submit(worker), expected);
    assert.equal(played.glIsEnabled(GL.SAMPLE_MASK), GL.TRUE);
    assert.equal(played.glGetIntegerv(GL.SAMPLE_MASK_VALUE)[0], -2147483648);
});

test('scalar point parameters clear distance scaling until a full vector is supplied', ()=>{
    const c = context();
    const points = record('glDrawArrays', GL.POINTS, 0, 3);
    const attenuation = (...values)=>record(1038, GL.POINT_DISTANCE_ATTENUATION,
        ...doubles(...values));
    const draw = (...commands)=>{
        assert.equal(c.play(...commands, points), commands.length+1);
        return c.state[5024+7] & (8 | 32); // expanded points and distance attenuation
    };
    assert.equal(draw(), 0);
    assert.equal(draw(attenuation(1, 0.5, 0.25)), 8 | 32);
    assert.equal(draw(attenuation(0.625)), 0);
    assert.equal(draw(attenuation(1, 0, 0.125)), 8 | 32);
});

test('point size changes keep one instance pipeline and leave triangles and lines native', ()=>{
    const c = context();
    const points = record('glDrawArrays', GL.POINTS, 5, 7);
    // The size is among the uniforms: found by its bits, as this stand-in's layout names none.
    c.play(record('glPointSize', ...floats(7)));
    const at = new Uint32Array(c.memory.buffer, c.state.byteOffset, c.wasm.context_words())
        .indexOf(floats(7)[0]);
    assert.ok(at > 0);
    new Uint32Array(c.memory.buffer, c.layout + VECTORS_AT*4, 2).set([at, 1]);
    c.play(record('glPointSize', ...floats(1)));
    assert.equal(c.play(points, record('glPointSize', ...floats(3)), points,
        record('glPointSize', ...floats(42)), points,
        record('glLineWidth', ...floats(3)), record('glDrawArrays', GL.LINES, 0, 4),
        record('glPointSize', ...floats(1)), points, triangle), 10);
    const [small, a, b, line, next, tri] = c.draws;
    assert.equal(c.draws.length, 6);
    assert.equal(a[0], b[0]);
    assert.notEqual(a[0], small[0]);
    assert.notEqual(a[2], b[2]);
    assert.equal(small[0], next[0]);
    assert.deepEqual(b.slice(3, 5), [5, 7]);
    assert.equal(new Set([a, small, line, tri].map(d=>d[0] & 65535)).size, 4);
    assert.equal(c.wasm.limited_raster_draws(c.state.byteOffset), 1);
});

test('first provoking convention follows the JS expansion for all legacy strips and fans', ()=>{
    const c = context();
    assert.equal(c.play(record('glShadeModel', GL.FLAT),
        record(1042, GL.FIRST_VERTEX_CONVENTION)), 2);
    const order = [8, 2, 9, 7, 6, 3, 0, 1, 0, 3, 4];
    for (let mode = 1; mode <= 9; mode++)
    {
        const expected = [...expandMode(mode, order.length) ?? order.keys()].map(k=>order[k]);
        assert.equal(c.play(record('glDrawElements', mode, order.length, GL.UNSIGNED_INT,
            0, ...order)), 1);
        const d = c.draws.at(-1);
        const at = c.indices.byteOffset+4*d[3];
        assert.deepEqual([...new Uint32Array(c.memory.buffer, at, d[4])], expected, String(mode));
    }
});

test('ring preserves colour and coordinate pointer payloads, depth bounds and viewport', t=>{
    const { c, send, check } = compareState(t);
    send('glColor3f', ...floats(0.125, 0.25, 0.75));
    check(GL.CURRENT_COLOR);
    send('glColor4fv', 0x1234, ...floats(0.25, 0.5, 1, 0.875));
    check(GL.CURRENT_COLOR);
    send('glTexCoord2fv', 0x4321, ...floats(-1.25, 0.75));
    check(GL.CURRENT_TEXTURE_COORDS);
    send('glClearDepth', ...doubles(0.75));
    check(GL.DEPTH_CLEAR_VALUE);
    send('glDepthRange', ...doubles(0.875, 0.125));
    check(GL.DEPTH_RANGE);
    send('glViewport', 2, 4, 321, 27);
    check(GL.VIEWPORT);
    send('glTexGenf', GL.S, GL.TEXTURE_GEN_MODE, ...floats(GL.OBJECT_LINEAR));
    const at = c.state.byteOffset;
    assert.equal(c.wasm.get_tex_gen(at, GL.S, GL.TEXTURE_GEN_MODE), 1);
    assert.equal(new Float64Array(c.memory.buffer, at+6104*4, 1)[0], GL.OBJECT_LINEAR);
    assert.ok(c.play(record('glDepthRange', ...doubles(1))) < 0);
    check(GL.DEPTH_RANGE);
});

test('generic vertex arrays use the same draw stream through core and ARB slots', ()=>{
    const c = context();
    const at = c.state.byteOffset;
    assert.equal(c.play(record('glBindBuffer', GL.ARRAY_BUFFER, 9),
        record('glEnable', GL.VERTEX_PROGRAM_ARB)), 2);
    for (const suffix of ['', 'ARB'])
    {
        const offset = suffix ? 64 : 32;
        assert.equal(c.play(record('glVertexAttribPointer'+suffix, 3, 4, GL.UNSIGNED_BYTE,
            1, 12, offset), record('glEnableVertexAttribArray'+suffix, 3), triangle), 3);
        assert.deepEqual(c.draws.at(-1).slice(16, 18), [9, offset]);
        assert.deepEqual([...c.state.slice(4880+24, 4880+30)],
            [9, offset, 12, 4, GL.UNSIGNED_BYTE, 1]);
        c.wasm.mirror(at);
        assert.equal(c.state[5507], 8);
        assert.equal(c.play(record('glDisableVertexAttribArray'+suffix, 3), triangle), 2);
        c.wasm.mirror(at);
        assert.equal(c.state[5507], 0);
        assert.notEqual(c.draws.at(-1)[0], c.draws.at(-2)[0]);
    }
    assert.equal(c.wasm.error(at, 0, 1), GL.NO_ERROR);
});

test('core and EXT subimage slots copy to the same texture and respect GL_NONE', ()=>{
    const { fake, play, target, wasm, state } = sink(undefined, true);
    assert.equal(play(0, record('glBindTexture', GL.TEXTURE_2D, 13),
        record(1000, GL.TEXTURE_2D, 0, GL.RGBA8, 8, 8, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0)), 2);
    const copy = suffix=>record('glCopyTexSubImage2D'+suffix, GL.TEXTURE_2D, 0,
        suffix ? 4 : 0, 0, 12, 30, 4, 4);
    assert.equal(play(0, copy(''), copy('EXT')), 2);
    assert.equal(wasm.error(state.byteOffset, 0, 1), GL.NO_ERROR);
    assert.equal(play(0, record('glReadBuffer', GL.NONE), copy('EXT')), 2);
    assert.equal(wasm.error(state.byteOffset, 0, 1), GL.INVALID_OPERATION);
    target.flush();
    assert.equal(fake.count('draw'), 2);
    assert.equal(fake.count('beginRenderPass'), 1);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('polygon faces, stipple and errors match the reference command ring', t=>{
    const { c, send, check } = compareState(t);
    check(GL.POLYGON_MODE);
    for (const [face, mode] of [[GL.FRONT, GL.LINE], [GL.BACK, GL.POINT],
        [0, GL.FILL], [GL.FRONT, 0], [GL.FRONT_AND_BACK, GL.FILL]])
    {
        send('glPolygonMode', face, mode);
        check(GL.POLYGON_MODE);
    }
    send('glBegin', GL.QUADS);
    send('glPolygonMode', GL.FRONT, GL.POINT);
    send('glEnd');
    check(GL.POLYGON_MODE);
    check(GL.POLYGON_STIPPLE);
    send('glEnable', GL.POLYGON_STIPPLE);
    check(GL.POLYGON_STIPPLE);
    send('glDisable', GL.POLYGON_STIPPLE);
    check(GL.POLYGON_STIPPLE);
    assert.ok(c.play(record('glPolygonMode', GL.FRONT)) < 0);
});

test('polygon stipple preserves partial bytes, PBO offsets and guest error order', async t=>{
    const route = t.mock.method(globalThis, 'fetch', async()=>
        new Response(readFileSync(url), { headers: { 'Content-Type': 'application/wasm' } }));
    const { directRoot } = await import('../src/layers/graphics/opengl-core/live/direct.mjs');
    route.mock.restore();
    const js = library(t);
    const rust = library(t, directRoot);
    for (const { bytes } of [js, rust])
    {
        bytes.fill(0x56, 512, 1024);
        for (let i = 0; i < 512; i++) bytes[1024+i] = (i*37+21)&255;
    }
    const compare = (name, ...args)=>{
        const label = name + ' ' + args;
        const expected = js.call(name, ...args);
        const actual = rust.call(name, ...args);
        assert.equal(actual, expected, label);
        const error = js.call('glGetError');
        assert.equal(rust.call('glGetError'), error, label);
        assert.deepEqual(rust.bytes.slice(512, 1024), js.bytes.slice(512, 1024), label);
        return error;
    };
    compare('glGetPolygonStipple', 512);
    assert.ok(rust.bytes.subarray(512, 640).every(b=>b === 255));
    compare('glPolygonStipple', 1024);
    compare('glPolygonStipple', 0);
    compare('glGetPolygonStipple', 512);
    assert.deepEqual(rust.bytes.slice(512, 640), rust.bytes.slice(1024, 1152));
    const set = (key, value)=>compare('glPixelStorei', key, value);
    set(GL.UNPACK_SKIP_PIXELS, 11);
    set(GL.UNPACK_SKIP_ROWS, 1);
    set(GL.UNPACK_ROW_LENGTH, 51);
    set(GL.UNPACK_ALIGNMENT, 8);
    set(GL.UNPACK_LSB_FIRST, 1);
    compare('glPolygonStipple', 1024);
    set(GL.PACK_SKIP_PIXELS, 5);
    set(GL.PACK_SKIP_ROWS, 2);
    set(GL.PACK_ALIGNMENT, 8);
    assert.equal(compare('glGetnPolygonStipple', 268, 512), GL.INVALID_OPERATION);
    assert.equal(compare('glGetnPolygonStipple', -1, 512), GL.INVALID_OPERATION);
    assert.equal(compare('glGetnPolygonStipple', 269, 512), 0);
    set(GL.PACK_LSB_FIRST, 1);
    compare('glGetPolygonStipple', 513);
    const pack = GL.PIXEL_PACK_BUFFER;
    const unpack = GL.PIXEL_UNPACK_BUFFER;
    compare('glBindBuffer', unpack, 7);
    compare('glBufferData', unpack, 512, 1024, GL.STATIC_DRAW);
    compare('glPolygonStipple', 0);
    compare('glGetPolygonStipple', 512);
    compare('glPolygonStipple', 11);
    assert.equal(compare('glPolygonStipple', 260), GL.INVALID_OPERATION);
    compare('glBindBuffer', pack, 7);
    assert.equal(compare('glGetPolygonStipple', 244), GL.INVALID_OPERATION);
    assert.equal(compare('glGetPolygonStipple', 243), 0);
    compare('glGetBufferSubData', pack, 0, 512, 512);
    compare('glGetPolygonStipple', 0);
    compare('glGetBufferSubData', pack, 0, 512, 512);
    compare('glBindBuffer', pack, 0);
    compare('glBindBuffer', unpack, 0);
    compare('glBegin', GL.TRIANGLES);
    assert.equal(compare('glGetPolygonStipple', 512), GL.INVALID_OPERATION);
    assert.equal(compare('glPolygonStipple', 1024), GL.INVALID_OPERATION);
    compare('glEnd');
});

test('polygon boundaries group like faces and skip incomplete or degenerate input', ()=>{
    const { play, target, fake } = sink(undefined, true);
    const vertex = (x, y)=>record('glVertex2f', ...floats(x, y));
    const a = vertex(-1, -1);
    const b = vertex(1, -1);
    const c = vertex(1, 1);
    const d = vertex(-1, 1);
    const draw = (mode, ...corners)=>{
        const list = [record('glBegin', mode), ...corners, record('glEnd')];
        assert.equal(play(0, ...list), list.length);
    };
    assert.equal(play(0, record('glPolygonMode', GL.FRONT, GL.LINE),
        record('glPolygonMode', GL.BACK, GL.POINT)), 2);
    draw(GL.TRIANGLES, a, b);
    draw(GL.QUADS, a, a, a, a);
    draw(GL.QUADS, a, b, c, d, a, b, c, d, d, c, b, a, a);
    draw(GL.TRIANGLE_STRIP, a, b, d, c);
    draw(GL.TRIANGLE_FAN, a, b, c, d);
    draw(GL.TRIANGLES, a, b, vertex(0, 3));
    draw(GL.POLYGON, a, b, c, d);
    assert.equal(play(0, record(1005)), 1);
    assert.deepEqual(fake.of('draw').map(call=>call.args[0]), [16, 4, 12, 12, 8, 8]);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('different stipple bitmaps share a pipeline and leave native fill unchanged', ()=>{
    const { play, target, fake, state, wasm } = sink(undefined, true);
    const words = new Uint32Array(state.buffer, 1500 << 10, 32);
    assert.equal(play(0, triangle, record('glEnable', GL.POLYGON_STIPPLE)), 2);
    for (const mask of [0xffffffff, 0x7fffffff, 0xaaaaaaaa, 0])
    {
        words.fill(mask);
        wasm.stipple_words(state.byteOffset, words.byteOffset);
        assert.equal(play(0, triangle), 1);
    }
    assert.equal(play(0, record('glDisable', GL.POLYGON_STIPPLE), triangle, record(1005)), 3);
    assert.equal(fake.count('drawIndexed'), 6);
    assert.equal(target.stats().pipelines, 2);
    assert.equal(wasm.limited_raster_draws(state.byteOffset), 0);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('resizing a GL store reuses CPU capacity without exposing the previous tail', ()=>{
    const { state, wasm, play, fake, target } = sink(undefined, true);
    const ab = GL.ARRAY_BUFFER;
    const at = state.byteOffset;
    const bind = record('glBindBuffer', ab, 1);
    const data = (n, ...words)=>record('glBufferData', ab, n, words.length ? 1 : 0,
        GL.DYNAMIC_DRAW, ...words);
    const read = n=>wasm.read_buffer(at, ab, 0, n);
    assert.equal(play(0, bind, data(12, 1, 2, 3)), 2);
    const first = read(12);
    assert.ok(first);
    assert.equal(play(0, data(5, 4, 0x11223305)), 1);
    assert.equal(read(5), first);
    assert.deepEqual([...new Uint8Array(state.buffer, first, 8)], [4, 0, 0, 0, 5, 0, 0, 0]);
    assert.equal(read(6), 0);
    assert.equal(wasm.error(at, 0, 1), GL.INVALID_VALUE);
    assert.equal(target.stats().bufferBytes, 12);
    assert.equal(fake.of('writeBuffer').at(-1).buffer.size, 8);
    assert.equal(play(0, data(12, 8, 9, 10)), 1);
    assert.equal(read(12), first);
    assert.deepEqual([...new Uint32Array(state.buffer, first, 3)], [8, 9, 10]);
    assert.equal(play(0, data(4)), 1);
    assert.equal(target.stats().bufferBytes, 12, 'kept for its next bytes');
    assert.deepEqual([...new Uint32Array(state.buffer, read(4), 1)], [0]);
    wasm.delete_buffer(at, 1);
    assert.equal(target.stats().bufferBytes, 0);
    target.close();
    assert.deepEqual(fake.errors, []);
});

test('unused GL store capacity has a context-wide bound and is returned on deletion', ()=>{
    const { state, wasm, play, target, fake } = sink({
        snapshot(address, length, into, offset){ into.fill(12, offset, offset + length); },
    }, true);
    const ab = GL.ARRAY_BUFFER;
    const bind = name=>record('glBindBuffer', ab, name);
    const data = n=>record('glBufferData', ab, n, 128, GL.DYNAMIC_DRAW);
    const limit = 256*1024;
    assert.equal(play(0, bind(1), data(limit+4), data(4)), 3);
    assert.equal(target.stats().bufferBytes, limit+4);
    assert.equal(play(0, bind(2), data(16), data(4)), 3);
    assert.equal(target.stats().bufferBytes, limit+8);
    wasm.delete_buffer(state.byteOffset, 1);
    assert.equal(target.stats().bufferBytes, 4);
    assert.equal(play(0, data(16), data(4)), 2);
    assert.equal(target.stats().bufferBytes, 16);
    wasm.delete_buffer(state.byteOffset, 2);
    assert.equal(target.stats().bufferBytes, 0);
    target.close();
    assert.deepEqual(fake.errors, []);
});

test('GL command decoder accepts list vectors on JS, direct Rust and played Rust', async t=>{
    const { gl, js } = await glslPair(t);
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(ctx){ played = ctx; } });
    compareGuests(contexts, 512)('glGetError');
    const all = [js, gl, played];
    const command = (name, args, ...keys)=>{
        const bytes = new Uint8Array(new Uint32Array(record(name, ...args)).buffer);
        const results = all.map(ctx=>{
            assert.equal(GL_COMMANDS.runCommands(ctx, bytes, [], ()=>{}), 1, name);
            const error = ctx.glGetError();
            const values = keys.map(key=>{
                assert.equal(typeof key, 'number', name);
                return Array.from(ctx.glGetFloatv(key), x=>0 + Math.round(x*1e5)/1e5);
            });
            assert.equal(ctx.glGetError(), 0, name+' query');
            return { error, values };
        });
        assert.deepEqual(results[1], results[0], name+' direct');
        assert.deepEqual(results[2], results[0], name+' worker');
        return results[0].error;
    };
    assert.equal(command('glClearColor', floats(.2, .3, .4, .5), GL.COLOR_CLEAR_VALUE), 0);
    assert.equal(command('glClearDepth', doubles(.75), GL.DEPTH_CLEAR_VALUE), 0);
    assert.equal(command('glDepthRange', doubles(.2, .9), GL.DEPTH_RANGE), 0);
    assert.equal(
        command('glAlphaFunc', [GL.LESS, ...floats(.25)], GL.ALPHA_TEST_FUNC, GL.ALPHA_TEST_REF),
        0);
    assert.equal(command('glLineWidth', floats(2), GL.LINE_WIDTH), 0);
    assert.equal(command('glPointSize', floats(3), GL.POINT_SIZE), 0);
    assert.equal(
        command('glPolygonOffset', floats(2, -3), GL.POLYGON_OFFSET_FACTOR,
            GL.POLYGON_OFFSET_UNITS), 0);
    assert.equal(command('glPolygonOffsetClamp', floats(-2, 3, .125), GL.POLYGON_OFFSET_CLAMP), 0);
    assert.equal(command('glBlendColor', floats(.5, .75, .875, 1), GL.BLEND_COLOR), 0);
    assert.equal(command('glTranslatef', floats(3, -2, 1), GL.MODELVIEW_MATRIX), 0);
    assert.equal(command('glScalef', floats(2, .5, 1), GL.MODELVIEW_MATRIX), 0);
    assert.equal(command('glRotatef', floats(90, 0, 1, 0), GL.MODELVIEW_MATRIX), 0);
    assert.equal(command('glFrustum', doubles(-1, 1, -1, 1, 1, 9), GL.MODELVIEW_MATRIX), 0);
    assert.equal(command('glOrtho', doubles(-4, 4, -3, 3, 1, 9), GL.MODELVIEW_MATRIX), 0);
    assert.equal(command('glPointSize', floats(0), GL.POINT_SIZE), GL.INVALID_VALUE);
    assert.equal(command('glAlphaFunc', [0, ...floats(.875)], GL.ALPHA_TEST_REF), GL.INVALID_ENUM);
    assert.equal(command('glOrtho', doubles(1, 1, -1, 1, 1, 2), GL.MODELVIEW_MATRIX),
        GL.INVALID_VALUE);
});

async function glslPair(t, deviceOptions, twinCounts = false){
    const fetch = t.mock.method(globalThis, 'fetch', async()=>new Response(readFileSync(url),
        { headers: { 'Content-Type': 'application/wasm' } }));
    const { directRoot } = await import('../src/layers/graphics/opengl-core/live/direct.mjs');
    fetch.mock.restore();
    const memory = new WebAssembly.Memory({ initial: 512, maximum: 32768, shared: true });
    const owned = new Map();
    /** What was given back, by its size. @type {Map<number, number[]>} */
    const spare = new Map();
    let next = 65536;
    const run = { memory, place(size){
        const address = spare.get(size)?.pop() ?? next;
        address === next && (next += (size+15)&~15);
        assert.ok(next <= memory.buffer.byteLength);
        owned.set(address, size);
        return address;
    }, give(address){
        const size = owned.get(address);
        assert.ok(owned.delete(address), 'unknown allocation '+address);
        spare.has(size) || spare.set(size, []);
        spare.get(size).push(address);
    } };
    const fake = createFakeDevice(deviceOptions);
    const { device, queue } = fake;
    device.queue = queue;
    device.removeEventListener = ()=>{};
    const backend = ()=>recordingBackend(fake);
    /** What was said, of a loss. */
    const lost = [];
    const root = directRoot({ run, guest: { pointerSize: 4 }, backend, model: twinCounts,
        divergence: (detail, kind)=>void (kind === 'loss' && lost.push(detail)) }, device);
    const gl = root.CreateContext({});
    const js = createGlContext({ run: glRun, holds: roomy.api.hold, twinCounts });
    const both = [js, gl];
    for (const ctx of both) ctx.attach({ width: 64, height: 32, depthBits: 24 });
    t.after(()=>{
        js.destroy();
        root.close();
        assert.equal(owned.size, 0, 'all source, unit and executable allocations returned');
    });
    const send = (name, ...args)=>{
        const packet = record(name, ...args);
        const within = new Uint8Array(memory.buffer, 0, packet.length*4);
        new Uint32Array(memory.buffer, 0, packet.length).set(packet);
        assert.equal(GL_COMMANDS.runCommands(js, within, [], ()=>{}), 1, name);
        assert.equal(gl.takeRing({ within, length: within.length, place: 0 }), 1, name);
        const error = gl.glGetError();
        assert.equal(error, js.glGetError(), name);
        return error;
    };
    const play = (...commands)=>{
        const packet = commands.flatMap(words=>Array.from(words));
        const within = new Uint8Array(memory.buffer, 0, packet.length*4);
        new Uint32Array(memory.buffer, 0, packet.length).set(packet);
        assert.equal(gl.takeRing({ within, length: within.length, place: 0 }), commands.length);
        assert.equal(gl.glGetError(), 0);
    };
    /** The memory grows, and what is asked for from now on lies in what it grew by. */
    const grow = ()=>{
        next = memory.buffer.byteLength;
        memory.grow(1024);
    };
    /** The bytes that are taken. */
    const held = ()=>[...owned.values()].reduce((all, size)=>all + size, 0);
    return { lost, gl, js, send, both, owned, held, fake, play, grow, allocated: ()=>next };
}

function glslProgram(gl, vs, fs){
    const id = gl.glCreateProgram();
    for (const [type, source] of [[GL.VERTEX_SHADER, vs], [GL.FRAGMENT_SHADER, fs]])
    {
        const shader = gl.glCreateShader(type);
        gl.glShaderSource(shader, [source.slice(0, 5), source.slice(5)]);
        gl.glCompileShader(shader);
        assert.equal(gl.glGetShaderiv(shader, GL.COMPILE_STATUS)[0], 1,
            gl.glGetShaderInfoLog(shader));
        gl.glAttachShader(id, shader);
    }
    gl.glLinkProgram(id);
    assert.equal(gl.glGetProgramiv(id, GL.LINK_STATUS)[0], 1, gl.glGetProgramInfoLog(id));
    assert.equal(gl.glGetError(), 0);
    return id;
}

test('a shader stores into an image its unit has, and what WebGPU does not show so is a loss',
    async t=>{
        const { gl, lost, fake } = await glslPair(t);
        fake.device.createSampler ??= descriptor=>({ descriptor });
        const [RGBA8, R32F] = [0x8058, 0x822e];
        const draws = ()=>{
            lost.length = 0;
            gl.glRectf(-1, -1, 1, 1);
            gl.glFinish();
            assert.equal(gl.glGetError(), 0);
            return lost.slice();
        };
        const textures = gl.glGenTextures(2);
        for (const name of textures)
        {
            gl.glBindTexture(GL.TEXTURE_2D, name);
            gl.glTexStorage2D(GL.TEXTURE_2D, 2, RGBA8, 8, 8);
        }
        const use = (/** @type {string} */ body, format = 'rgba8')=>gl.glUseProgram(glslProgram(gl,
            'void main(){gl_Position=gl_Vertex;}', `#version 430
            layout(${format}, binding = 2) uniform image2D own; uniform sampler2D of;
            out vec4 c; void main(){ c = vec4(1.0); ${body} }`));
        const bind = (/** @type {number} */ name, level = 0, format = RGBA8)=>
            gl.glBindImageTexture(2, name, level, false, 0, GL.READ_WRITE, format);
        const store = 'imageStore(own, ivec2(0), c);';
        use(store);
        assert.match(draws().join(), /its unit has no texture/);
        // Its storage is made for sampling: made anew for a store, once.
        bind(textures[1], 1);
        const made = ()=>fake.of('createTexture').length;
        const before = made();
        assert.deepEqual(draws(), []);
        assert.equal(made(), before + 1);
        assert.ok(fake.of('createTexture').at(-1).descriptor.usage & 8);
        assert.equal(fake.of('copyTextureToTexture').length, 2, 'every level is carried');
        assert.deepEqual(draws(), []);
        assert.equal(made(), before + 1);
        bind(textures[1], 5);
        assert.match(draws().join(), /lacks that level/);
        bind(textures[1], 0, R32F);
        assert.match(draws().join(), /kept in another format/);
        bind(textures[1]);
        use(`${store} c = texture(of, vec2(0.5));`);
        gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        assert.match(draws().join(), /drawn into or sampled by the same draw/);
        bind(textures[0]);
        assert.deepEqual(draws(), []);
        use('imageStore(own, ivec2(0), imageLoad(own, ivec2(1)));');
        assert.match(draws().join(), /rgba8 is both read and written/);
    });

test('a storage block only read is bound to be read, so that two of one buffer may be', async t=>{
    const { gl, lost, fake } = await glslPair(t);
    const [buffer] = gl.glGenBuffersARB(1);
    gl.glBindBufferARB(0x90d2, buffer);
    gl.glBufferDataARB(0x90d2, 1024, null, GL.STATIC_DRAW);
    gl.glBindBufferBase(0x90d2, 0, buffer);
    gl.glBindBufferBase(0x90d2, 1, buffer);
    const draws = (/** @type {string} */ body)=>{
        lost.length = 0;
        gl.glUseProgram(glslProgram(gl, 'void main(){ gl_Position = gl_Vertex; }', `#version 430
            layout(std430, binding = 0) buffer Kept { vec4 word[]; };
            layout(std430, binding = 1) buffer Made { vec4 made[]; }; out vec4 c;
            void main(){ c = made[1] + word[2]; ${body} }`));
        gl.glRectf(-1, -1, 1, 1);
        gl.glFinish();
        assert.equal(gl.glGetError(), 0);
        return fake.of('createBindGroupLayout').at(-1).descriptor.entries
            .sort((a, b)=>a.binding - b.binding).map(one=>one.buffer.type);
    };
    assert.deepEqual(draws(''), ['read-only-storage', 'read-only-storage']);
    assert.deepEqual(lost, []);
    assert.deepEqual(draws('made[0] = c;'), ['read-only-storage', 'storage']);
    assert.match(lost.join(), /the same part of a buffer or an image through two bindings/);
});

test('a sampler has the unit of its layout till it is given another, each of an array the next',
    async t=>{
        const { js, gl } = await glslPair(t);
        for (const ctx of [js, gl])
        {
            const id = glslProgram(ctx, 'void main(){gl_Position=gl_Vertex;}', `#version 420
                layout(binding = 3) uniform sampler2D own[2]; uniform sampler2D plain;
                out vec4 c; void main(){ c = texture(own[0], vec2(0.5)) + texture(own[1],
                vec2(0.5)) + texture(plain, vec2(0.5)); }`);
            const unit = (/** @type {string} */ name)=>
                ctx.getUniform(id, ctx.glGetUniformLocation(id, name)).values[0];
            assert.deepEqual(['own[0]', 'own[1]', 'plain'].map(unit), [3, 4, 0]);
            ctx.glUseProgram(id);
            ctx.uniform(ctx.glGetUniformLocation(id, 'own[1]'), 1, [6], 'i', 1);
            assert.deepEqual(['own[0]', 'own[1]', 'plain'].map(unit), [3, 6, 0]);
            assert.equal(ctx.glGetError(), 0);
        }
    });

test('a dispatch reads the texture of its sampler, the one drawn into before it too', async t=>{
    const { gl, lost, fake } = await glslPair(t);
    fake.device.createSampler ??= descriptor=>({ descriptor });
    const [name] = gl.glGenTextures(1);
    gl.glActiveTextureARB(GL.TEXTURE0 + 3);
    gl.glBindTexture(GL.TEXTURE_2D, name);
    gl.glTexParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl.glTexStorage2D(GL.TEXTURE_2D, 1, 0x8058, 8, 8);
    const kept = fake.of('createTexture').at(-1).texture;
    const [buffer] = gl.glGenBuffersARB(1);
    gl.glBindBufferARB(0x90d2, buffer);
    gl.glBufferDataARB(0x90d2, 64, null, GL.STATIC_DRAW);
    gl.glBindBufferBase(0x90d2, 0, buffer);
    gl.glUseProgram(gl.glCreateShaderProgramv(GL.COMPUTE_SHADER, [`#version 430
        layout(local_size_x = 1) in; layout(std430, binding = 0) buffer Kept { vec4 word[]; };
        layout(binding = 3) uniform sampler2D own; uniform vec4 tint;
        void main(){ word[0] = texelFetch(own, ivec2(1), 0) * tint; }`]));
    const read = ()=>{
        gl.glDispatchCompute(1, 1, 1);
        assert.equal(gl.glGetError(), 0);
        const { groups } = fake.of('dispatchWorkgroups').at(-1);
        const views = groups[0].descriptor.entries.filter(one=>one.resource.texture);
        assert.equal(views.length, 1);
        assert.equal(groups[1].descriptor.entries.length, 1);
        return views[0].resource.texture;
    };
    assert.equal(read(), kept);
    const [into] = gl.glGenFramebuffers(1);
    gl.bindFramebuffer(GL.FRAMEBUFFER, into, false);
    gl.framebufferTexture(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, name, 0);
    gl.glClear(GL.COLOR_BUFFER_BIT);
    assert.equal(read(), kept);
    assert.deepEqual(lost, []);
});

test('a uniform block declared and not read is the program\'s to ask about and to bind', async t=>{
    const { js, gl, lost } = await glslPair(t);
    const told = [js, gl].map(ctx=>{
        const id = glslProgram(ctx, 'void main(){gl_Position=gl_Vertex;}', `#version 140
            layout(std140) uniform Idle { vec4 a; } idle; layout(std140) uniform Read { vec4 r; };
            out vec4 c; void main(){ c = r; }`);
        const index = ctx.glGetUniformBlockIndex(id, 'Idle');
        ctx.glUniformBlockBinding(id, index, 5);
        ctx.glUseProgram(id);
        ctx.glRectf(-1, -1, 1, 1);
        return [index, ctx.glGetUniformBlockIndex(id, 'Read'), ctx.glGetError(),
            ...ctx.glGetProgramiv(id, 0x8a36)];
    });
    assert.deepEqual(told, [[1, 0, 0, 2], [1, 0, 0, 2]]);
    assert.deepEqual(lost, []);
});

test('patches are drawn by a tessellator alone, and its room is what the device says was asked',
    async t=>{
        const { js, gl, lost, fake } = await glslPair(t);
        const PATCHES = 0x000e;
        const made = (/** @type {any} */ ctx, /** @type {[number, string][]} */ shaders)=>{
            const id = ctx.glCreateProgram();
            for (const [type, source] of shaders)
            {
                const shader = ctx.glCreateShader(type);
                ctx.glShaderSource(shader, [source]);
                ctx.glCompileShader(shader);
                ctx.glAttachShader(id, shader);
            }
            ctx.glLinkProgram(id);
            assert.equal(ctx.glGetProgramiv(id, GL.LINK_STATUS)[0], 1,
                ctx.glGetProgramInfoLog(id));
            return id;
        };
        /** @type {[number, string][]} */
        const plain = [[GL.VERTEX_SHADER, 'void main(){gl_Position=gl_Vertex;}'],
            [GL.FRAGMENT_SHADER, 'void main(){gl_FragColor=vec4(1.0);}']];
        /** @type {[number, string]} */
        const evaluation = [0x8e87, `#version 400 compatibility
            layout(quads) in; void main(){ gl_Position = gl_in[0].gl_Position; }`];
        /** @type {number[]} */
        const begun = [];
        for (const ctx of [js, gl])
        {
            const [without, through] = [made(ctx, plain), made(ctx, [...plain, evaluation])];
            const draws = (/** @type {number} */ program, /** @type {number} */ mode)=>{
                ctx.glUseProgram(program);
                ctx.glDrawArrays(mode, 0, 4);
                return ctx.glGetError();
            };
            assert.equal(draws(without, PATCHES), GL.INVALID_OPERATION);
            assert.equal(draws(through, GL.TRIANGLES), GL.INVALID_OPERATION);
            ctx.glBegin(PATCHES);
            begun.push(ctx.glGetError());
            begun.at(-1) || ctx.glEnd();
            ctx.glGetError();
            ctx.glPatchParameteri?.(0x8e72, 4);
            ctx === gl || assert.equal(draws(through, PATCHES), 0);
        }
        assert.equal(begun[1], begun[0], 'glBegin');
        // What is read back is what the patches asked for: more than there is room for.
        const create = fake.device.createBuffer;
        fake.device.createBuffer = (/** @type {any} */ asked)=>{
            const buffer = create.call(fake.device, asked);
            if (asked.size === 8 && asked.usage === 9)
            {
                buffer.mapAsync = async()=>{};
                buffer.getMappedRange = ()=>Uint32Array.of(300000, 3000000).buffer;
            }
            return buffer;
        };
        const largest = ()=>Math.max(...fake.of('createBuffer').map(({ descriptor })=>
            descriptor.size));
        gl.glDrawArrays(PATCHES, 0, 800);
        gl.glFinish();
        assert.equal(gl.glGetError(), 0);
        assert.equal(fake.count('drawIndirect'), 1);
        assert.ok(largest() < 2 ** 24);
        for (let k = 0; k < 5; k++) await new Promise(done=>setTimeout(done, 1));
        assert.match(lost.join(), /past the room the tessellator had/);
        gl.glDrawArrays(PATCHES, 0, 800);
        gl.glFinish();
        assert.equal(largest(), 2 ** 24, 'room for three million indices');
    });

test('a draw through a geometry shader is four passes and a draw by what they counted', async t=>{
    const { js, gl, lost, fake } = await glslPair(t);
    const program = (/** @type {any} */ ctx, /** @type {string} */ more = '')=>{
        const id = ctx.glCreateProgram();
        for (const [type, source] of [
            [GL.VERTEX_SHADER, 'void main(){gl_Position=gl_Vertex;}'],
            [GL.GEOMETRY_SHADER, `#version 150 compatibility
                layout(lines) in; layout(points, max_vertices = 2) out; void main(){
                gl_Position = gl_in[1].gl_Position; ${more} EmitVertex(); }`],
            [GL.FRAGMENT_SHADER, 'void main(){gl_FragColor=vec4(1.0);}']])
        {
            const shader = ctx.glCreateShader(type);
            ctx.glShaderSource(shader, [source]);
            ctx.glCompileShader(shader);
            ctx.glAttachShader(id, shader);
        }
        ctx.glLinkProgram(id);
        assert.equal(ctx.glGetProgramiv(id, GL.LINK_STATUS)[0], 1, ctx.glGetProgramInfoLog(id));
        ctx.glUseProgram(id);
    };
    const draws = (/** @type {any} */ ctx, /** @type {number} */ mode, count = 4)=>{
        ctx.glBegin(mode);
        for (let k = 0; k < count; k++) ctx.glVertex2f(k / 4, k / 4);
        const begun = ctx.glGetError();
        begun || ctx.glEnd();
        return begun;
    };
    for (const ctx of [js, gl])
    {
        program(ctx);
        // It takes lines: a mode of another primitive is refused.
        assert.equal(draws(ctx, GL.TRIANGLES), GL.INVALID_OPERATION);
        assert.equal(draws(ctx, GL.POINTS), GL.INVALID_OPERATION);
    }
    const before = fake.count('dispatchWorkgroups');
    for (const [mode, count] of [[GL.LINES, 4], [GL.LINE_STRIP, 4], [GL.LINE_LOOP, 3]])
    {
        assert.equal(draws(gl, mode, count), 0);
    }
    gl.glFinish();
    assert.equal(fake.count('dispatchWorkgroups'), before + 3 * 4);
    assert.equal(fake.count('drawIndexedIndirect'), 3);
    // One vertex makes no line, and nothing is run for it.
    draws(gl, GL.LINES, 1);
    gl.glFinish();
    assert.equal(fake.count('dispatchWorkgroups'), before + 3 * 4);
    assert.deepEqual(lost, []);
    program(gl, 'gl_Layer = 1;');
    draws(gl, GL.LINES);
    gl.glFinish();
    assert.deepEqual(lost, []);
    assert.equal(fake.count('drawIndexedIndirect'), 4, 'a window has no layers to choose from');
});

test('pixels are copied as with no program where the one in use has uniforms and writes a buffer',
    async t=>{
        /** What its pipelines bind: each group's places, and the bytes of uniforms. */
        const copied = async(/** @type {string} */ fragment)=>{
            const { gl, lost, fake } = await glslPair(t);
            if (fragment)
            {
                gl.glUseProgram(glslProgram(gl, 'void main(){gl_Position=gl_Vertex;}', fragment));
                gl.glRectf(-1, -1, 1, 1);
                gl.glFinish();
            }
            const before = fake.of('createPipelineLayout').length;
            gl.glRasterPos2f(0, 0);
            gl.glCopyPixels(0, 0, 2, 2, GL.COLOR);
            gl.glFinish();
            assert.equal(gl.glGetError(), 0);
            assert.deepEqual(lost, []);
            return fake.of('createPipelineLayout').slice(before).map(({ descriptor })=>
                descriptor.bindGroupLayouts.map(one=>one.descriptor.entries.map(entry=>
                    [entry.binding, entry.buffer?.minBindingSize ?? 0])));
        };
        const alone = await copied('');
        assert.equal(alone.length, 1);
        assert.deepEqual(await copied(`#version 430
            uniform vec4 tint[9]; layout(std430, binding = 0) buffer Kept { uint word[]; };
            out vec4 c; void main(){ word[0] = 1u; c = tint[int(gl_FragCoord.x)]; }`), alone);
    });

test('a shader nested as deep as one compiles is drawn, in a pipeline too, and computes', async t=>{
    const { gl, lost, fake } = await glslPair(t);
    const nested = (/** @type {string} */ of)=>`${'sin('.repeat(190)}${of}${')'.repeat(190)}`;
    const vertex = 'void main(){gl_Position=gl_Vertex;}';
    const fragment = `void main(){gl_FragColor=vec4(${nested('gl_FragCoord.x')});}`;
    const written = ()=>{
        assert.equal(gl.glGetError(), 0);
        const { code } = fake.of('createShaderModule').at(-1).descriptor;
        assert.equal(code.split('sin(').length, 190 + 1);
    };
    const draws = ()=>{
        gl.glBegin(GL.TRIANGLES);
        for (const [x, y] of [[0, 0], [1, 0], [0, 1]]) gl.glVertex2f(x, y);
        gl.glEnd();
        gl.glFinish();
        written();
    };
    gl.glUseProgram(glslProgram(gl, vertex, fragment));
    draws();
    gl.glUseProgram(0);
    const [pipeline] = gl.genProgramPipelines(1, false);
    gl.glBindProgramPipeline(pipeline);
    gl.glUseProgramStages(pipeline, 1, gl.glCreateShaderProgramv(GL.VERTEX_SHADER, [vertex]));
    gl.glUseProgramStages(pipeline, 2,
        gl.glCreateShaderProgramv(GL.FRAGMENT_SHADER, [fragment.replace('.x', '.y')]));
    draws();
    gl.glUseProgram(gl.glCreateShaderProgramv(GL.COMPUTE_SHADER, [`#version 430
        layout(local_size_x = 1) in; layout(std430) buffer Kept { float one; };
        void main(){ one = ${nested('float(gl_WorkGroupID.x)')}; }`]));
    gl.glDispatchCompute(1, 1, 1);
    written();
    assert.deepEqual(lost, []);
});

test('an assembled colour is held from nought to one where every target has it so', async t=>{
    const [, { call, bytes, fake }] = await libraries(t);
    const text = '!!ARBfp1.0\nMUL result.color, fragment.color, {4., -2., 1., 1.};\nEND';
    bytes.set(new TextEncoder().encode(text), 0x2000);
    call('glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, 1);
    call('glProgramStringARB', GL.FRAGMENT_PROGRAM_ARB, GL.PROGRAM_FORMAT_ASCII_ARB, text.length,
        0x2000);
    call('glEnable', GL.FRAGMENT_PROGRAM_ARB);
    call('glGenFramebuffers', 1, 512);
    call('glBindFramebuffer', GL.FRAMEBUFFER, 1);
    // Sixteen bits are kept as halves, and hold no more than one for all that.
    for (const [format, held] of [[GL.RGBA8, true], [0x805b, true], [0x8814, false],
        [0x881a, false], [0x8c3a, false]])
    {
        call('glBindTexture', GL.TEXTURE_2D, 1);
        call('glTexImage2D', GL.TEXTURE_2D, 0, format, 4, 4, 0, GL.RGBA, GL.FLOAT, 0);
        call('glFramebufferTexture2D', GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, 1, 0);
        call('glRectf', ...floats(-1, -1, 1, 1));
        call('glFlush');
        assert.equal(call('glGetError'), 0);
        const { code } = fake.of('createRenderPipeline').at(-1).descriptor.fragment.module
            .descriptor;
        assert.equal(code.includes('col=clamp('), held, `0x${format.toString(16)}`);
    }
});

test('the stack of a context has its room past the constants of the core', ()=>{
    // `dylink.0` begins with how many bytes of data the module has (type 1 and a length first).
    const [section] = WebAssembly.Module.customSections(new WebAssembly.Module(readFileSync(url)),
        'dylink.0');
    const bytes = new Uint8Array(section);
    const size = (bytes[2] & 127) + (bytes[3] & 127) * 2 ** 7 + (bytes[4] & 127) * 2 ** 14;
    assert.ok(bytes[0] === 1 && size > 65536, `${size} bytes of constants`);
    assert.ok(STATE_AT - size >= 16 * 1024, `${STATE_AT - size} bytes of stack`);
});

test('a program that is deleted leaves no pipeline behind, and the others keep theirs', async t=>{
    const { gl, lost, fake, held } = await glslPair(t);
    const vertex = 'void main(){gl_Position=gl_Vertex;}';
    const made = k=>{
        const id = glslProgram(gl, vertex, `void main(){gl_FragColor=vec4(${k}.0);}`);
        gl.glGetAttachedShaders(id).forEach(shader=>gl.glDeleteShader(shader));
        return id;
    };
    const draws = id=>{
        gl.glUseProgram(id);
        gl.glRectf(-1, -1, 1, 1);
    };
    const kept = [made(1), made(2), made(3)];
    const pipelines = ()=>fake.count('createRenderPipeline');
    kept.forEach(draws);
    gl.glFinish();
    let next = 10;
    const gone = count=>{
        for (let k = 0; k < count; k++)
        {
            const id = made(next++);
            draws(id);
            // One that is in use goes with the next that is, and a draw that waits is drawn.
            gl.glDeleteProgram(id);
            k % 50 === 49 && gl.swap();
        }
    };
    // The last 128 that went are kept for one made anew of the same.
    gone(400);
    const before = held();
    gone(1200);
    assert.equal(fake.count('draw') + fake.count('drawIndexed'), 3 + 1600);
    assert.ok(held() - before < 65536, `${held() - before} bytes more`);
    assert.equal(pipelines(), 3 + 1600);
    kept.forEach(draws);
    gl.glFinish();
    assert.equal(pipelines(), 3 + 1600, 'those of the programs that are there are there');
    next -= 100;
    gone(100);
    assert.equal(pipelines(), 3 + 1600, 'nor is one made for those that are made again');
    next -= 600;
    gone(1);
    assert.equal(pipelines(), 3 + 1601, 'but for one long gone');
    assert.deepEqual(lost, []);
});

test('an attribute that is an array has a location each element, and is listed as one', async t=>{
    const { gl, lost } = await glslPair(t);
    const program = glslProgram(gl, `#version 330
        in mat2 m[2]; uniform int i;
        void main(){ gl_Position = vec4(m[0][i], m[1][i]); }`, `#version 330
        out vec4 c; void main(){ c = vec4(1.0); }`);
    const first = gl.glGetAttribLocation(program, 'm');
    assert.ok(first >= 0);
    assert.deepEqual(['m[0]', 'm[1]', 'm[2]', 'm[1][0]'].map(name=>
        gl.glGetAttribLocation(program, name)), [first, first + 2, -1, -1]);
    const { name, size, type } = gl.glGetActiveAttrib(program, 0);
    assert.deepEqual([name, size, type], ['m[0]', 2, 0x8b5a]);
    gl.glUseProgram(program);
    gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    gl.glFinish();
    assert.deepEqual(lost, []);
});

test('a line of whole numbers is an image as a plane of them is', async t=>{
    const { gl } = await glslPair(t);
    for (const [inside, format, type, code] of [[0x8d82, 0x8d99, GL.INT, 0],
        [0x8236, 0x8d94, GL.UNSIGNED_INT, 0], [0x8236, GL.RED, GL.UNSIGNED_INT, 0x502],
        [0x8d82, 0x1234, GL.INT, 0x500]])
    {
        gl.glTexImage1D(GL.TEXTURE_1D, 0, inside, 4, 0, format, type, null);
        assert.equal(gl.glGetError(), code, `0x${format.toString(16)}`);
    }
});

test('what the core says from memory grown since the last call is heard', async t=>{
    const { gl, lost, fake, grow } = await glslPair(t);
    const program = glslProgram(gl, 'void main(){gl_Position=gl_Vertex;}', `#version 430
        layout(std430, binding = 0) buffer Kept { uint word[]; }; out vec4 c;
        void main(){ word[0] = 1u; c = vec4(1.0); }`);
    gl.glBindBufferBase(GL.SHADER_STORAGE_BUFFER, 0, 5);
    gl.glBufferData(GL.SHADER_STORAGE_BUFFER, 64, null, GL.DYNAMIC_DRAW);
    gl.glUseProgram(program);
    grow();
    // Until what the core has left is full, and its lists lie in what the memory grew by.
    for (let k = 0; k < 300; k++)
    {
        glslProgram(gl, 'void main(){gl_Position=gl_Vertex;}',
            `void main(){gl_FragColor=vec4(${k}.0);}`);
        gl.glRectf(-1, -1, 1, 1);
    }
    gl.glFinish();
    assert.equal(gl.glGetError(), 0);
    assert.deepEqual(lost, []);
    assert.equal(fake.count('draw') + fake.count('drawIndexed'), 300);
});

test('gl_PrimitiveID is the device\'s count, two triangles a quad, and is a loss elsewhere',
    async t=>{
        const counts = `#version 150 compatibility
            out vec4 c; void main(){ c = vec4(gl_PrimitiveID); }`;
        for (const has of [true, false])
        {
            const { gl, lost, fake } = await glslPair(t,
                has ? { features: ['primitive-index'] } : {});
            /** @param {number} mode @param {string} text */
            const codeOf = (mode, text)=>{
                gl.glUseProgram(glslProgram(gl, 'void main(){gl_Position=gl_Vertex;}', text));
                gl.glBegin(mode);
                for (const [x, y] of [[0, 0], [1, 0], [1, 1], [0, 1]]) gl.glVertex2f(x, y);
                gl.glEnd();
                gl.glFinish();
                assert.equal(gl.glGetError(), 0);
                return fake.of('createRenderPipeline').at(-1).descriptor.fragment.module
                    .descriptor.code;
            };
            for (const [mode, number] of has ? /** @type {[number, string][]} */ ([
                [GL.TRIANGLE_STRIP, 'i32(counted)'], [GL.LINES, 'i32(counted)'],
                [GL.QUADS, 'i32(counted/2u)'], [GL.POLYGON, '0i']]) : [])
            {
                const code = codeOf(mode, counts);
                assert.ok(code.startsWith('enable primitive_index;'));
                assert.match(code, /@builtin\(primitive_index\) counted:u32/);
                assert.ok(code.includes(`fgl_PrimitiveID=${number};`), `${mode}: ${number}`);
            }
            if (!has)
            {
                assert.doesNotMatch(codeOf(GL.TRIANGLE_STRIP, counts), /primitive_index|counted/);
            }
            assert.deepEqual(lost.map(one=>/gl_PrimitiveID is 0/.test(one)), has ? [] : [true]);
            // No other shader is another for it.
            assert.doesNotMatch(codeOf(GL.QUADS, 'void main(){ gl_FragColor = vec4(1.0); }'),
                /primitive_index/);
        }
    });

test('what is no number is unequal to itself, by the operator and by notEqual', async t=>{
    // A browser on Vulkan compares as ordered: its `!=` of such a one is false.
    const { gl, fake } = await glslPair(t);
    gl.glUseProgram(glslProgram(gl, 'void main(){gl_Position=gl_Vertex;}', `#version 130
        uniform vec4 v; out vec4 c;
        void main(){ c = vec4(v.x != v.x, notEqual(v.xy, v.yx), v != v.wzyx); }`));
    gl.glRectf(-1, -1, 1, 1);
    gl.glFinish();
    const { code } = fake.of('createShaderModule').at(-1).descriptor;
    const main = code.slice(code.indexOf('fn fmain'), code.indexOf('@fragment'));
    assert.equal(main.split('==').length - 1, 3, main);
    assert.doesNotMatch(main, /!=/);
});

test('a blend takes the shader\'s second output on a device that has it, and is a loss elsewhere',
    async t=>{
        const factors = [[GL.SRC1_COLOR, 'src1'], [GL.ONE_MINUS_SRC1_COLOR, 'one-minus-src1'],
            [GL.SRC1_ALPHA, 'src1-alpha'], [GL.ONE_MINUS_SRC1_ALPHA, 'one-minus-src1-alpha'],
            [GL.ONE, 'one']];
        for (const has of [true, false])
        {
            const { gl, lost, fake } = await glslPair(t,
                has ? { features: ['dual-source-blending'] } : {});
            const dual = glslProgram(gl, 'void main(){gl_Position=gl_Vertex;}', `#version 330
                layout(location = 0, index = 0) out vec4 colour;
                layout(location = 0, index = 1) out vec3 weight;
                void main(){ colour = vec4(1.0, 0.5, 0.25, 1.0); weight = vec3(0.5); }`);
            const drawn = ()=>{
                gl.glRectf(-1, -1, 1, 1);
                gl.glFinish();
                assert.equal(gl.glGetError(), 0);
                return fake.of('createRenderPipeline').at(-1)?.descriptor.fragment;
            };
            gl.glEnable(GL.BLEND);
            gl.glUseProgram(dual);
            for (const [from, source] of has ? factors : [])
            {
                for (const [to, target] of factors)
                {
                    gl.glBlendFuncSeparate(from, to, to, from);
                    const { targets, module: made } = drawn();
                    assert.equal(targets.length, 1);
                    assert.deepEqual([targets[0].blend.color, targets[0].blend.alpha].map(one=>
                        [one.srcFactor, one.dstFactor]), [[source, target], [target, source]]);
                    const { code } = made.descriptor;
                    const second = from !== GL.ONE || to !== GL.ONE;
                    assert.equal(code.startsWith('enable dual_source_blending;'), second);
                    assert.equal(/@blend_src\(1\) c0s:vec4f/.test(code), second);
                    second && assert.match(code, /return Colors\(col,vec4f\(\(fg_weight\),1\.\)\)/);
                }
            }
            assert.deepEqual(lost, []);
            gl.glBlendFunc(GL.ONE, GL.SRC1_COLOR);
            has && gl.glUseProgram(0);
            const before = fake.count('draw') + fake.count('drawIndexed');
            drawn();
            assert.equal(fake.count('draw') + fake.count('drawIndexed'), before, 'nothing drawn');
            assert.match(lost.join(), /second output \(GL_SRC1_\*\)/);
        }
    });

test('a query has what transform feedback had room for, and what it was given', async t=>{
    const { gl, lost, fake } = await glslPair(t);
    const program = gl.glCreateProgram();
    const shader = gl.glCreateShader(GL.VERTEX_SHADER);
    gl.glShaderSource(shader, ['void main(){gl_Position=vec4(1.0);}']);
    gl.glCompileShader(shader);
    gl.glAttachShader(program, shader);
    gl.glTransformFeedbackVaryings(program, ['gl_Position'], GL.INTERLEAVED_ATTRIBS);
    gl.glLinkProgram(program);
    gl.glUseProgram(program);
    const [into] = gl.glGenBuffersARB(1);
    gl.glBindBufferARB(GL.ARRAY_BUFFER, into);
    // Of two triangles and a half.
    gl.glBufferDataARB(GL.ARRAY_BUFFER, 120, 0, GL.STATIC_DRAW);
    gl.glBindBufferBase(GL.TRANSFORM_FEEDBACK_BUFFER, 0, into);
    const asked = [0x8c87, 0x8c88];
    const queries = [...gl.glGenQueries(2)];
    asked.forEach((target, k)=>gl.glBeginQuery(target, queries[k]));
    gl.glBeginTransformFeedback(GL.TRIANGLES);
    gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    gl.glDrawArrays(GL.TRIANGLE_STRIP, 0, 5);
    gl.glPauseTransformFeedback();
    gl.glDrawArrays(GL.TRIANGLES, 0, 3);
    gl.glResumeTransformFeedback();
    gl.glEndTransformFeedback();
    asked.forEach(target=>gl.glEndQuery(target));
    gl.glFinish();
    assert.equal(gl.glGetError(), 0);
    assert.deepEqual(await Promise.all(queries.map(async one=>
        Number(await gl.glGetQueryObject(one, 0x8866)))), [5, 2]);
    assert.deepEqual(lost, []);
    // Each of the two draws there was room in ran once, into the one buffer of its second group.
    const passes = fake.of('createComputePipeline').map(({ descriptor })=>
        descriptor.compute.module.descriptor.code).filter(code=>/vmain/.test(code));
    assert.equal(passes.length, 1);
    assert.match(passes[0], /var<storage,read_write> words/);
    assert.equal(fake.of('dispatchWorkgroups').filter(({ pipeline })=>
        /vmain/.test(pipeline.descriptor.compute.module.descriptor.code)).length, 2);
    assert.deepEqual(fake.errors, []);
});

test('a shader reads a 1D texture with its smaller levels, and from another base', async t=>{
    const { gl, lost, fake } = await glslPair(t);
    fake.device.createSampler = descriptor=>({ descriptor });
    const program = glslProgram(gl, 'void main(){gl_Position=gl_Vertex;}',
        'uniform sampler1D line;void main(){gl_FragColor=texture1D(line,0.5);}');
    gl.glUseProgram(program);
    gl.glBindTexture(GL.TEXTURE_1D, gl.glGenTextures(1)[0]);
    const level = (n, width)=>gl.glTexImage1D(GL.TEXTURE_1D, n, GL.RGBA, width, 0, GL.RGBA,
        GL.UNSIGNED_BYTE, 0);
    /** What a draw binds of its texture: how wide. */
    const bound = ()=>{
        gl.glBegin(GL.TRIANGLES);
        for (const [x, y] of [[0, 0], [1, 0], [0, 1]]) gl.glVertex2f(x, y);
        gl.glEnd();
        gl.glFinish();
        assert.equal(gl.glGetError(), 0);
        return fake.of('createBindGroup').at(-1).descriptor.entries[1].resource
            .texture.descriptor.size[0];
    };
    level(0, 8);
    assert.equal(bound(), 1, 'its filter wants the levels it has not: black');
    assert.deepEqual(lost, []);
    for (const [n, width] of [[1, 4], [2, 2], [3, 1]]) level(n, width);
    assert.equal(bound(), 8);
    assert.equal(fake.of('createTexture').at(-1).descriptor.mipLevelCount, 4);
    gl.glTexParameteri(GL.TEXTURE_1D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    assert.equal(bound(), 8);
    gl.glTexParameteri(GL.TEXTURE_1D, 0x813c, 1);
    assert.equal(bound(), 8);
    assert.equal(fake.of('createBindGroup').at(-1).descriptor.entries[1].resource
        .viewDescriptor.baseMipLevel, 1);
    assert.deepEqual(lost, []);
});

const positionVS = 'attribute vec4 pos; void main(){ gl_Position=pos; }';

test('GLSL 120 selects a modulated varying before conditional alpha discard', async t=>{
    const { gl, play, fake } = await glslPair(t);
    fake.device.createSampler = descriptor=>({ descriptor });
    const id = glslProgram(gl, `#version 120
        attribute vec3 point;
        attribute vec4 pigment;
        attribute vec2 coords;
        uniform mat4 lens, view;
        varying vec4 shade;
        varying vec2 st;
        void main(){
            gl_Position = lens * view * vec4(point, 1.0);
            shade = pigment;
            st = coords;
        }`, `#version 120
        uniform sampler2D surface;
        uniform bool clipAlpha;
        uniform bool useMap;
        varying vec4 shade;
        varying vec2 st;
        void main(){
            vec4 result = shade;
            if (useMap) { result *= texture2D(surface, st); }
            if (clipAlpha && result.a < (1.0 / 255.0)) { discard; }
            gl_FragColor = result;
        }`);
    gl.glUseProgram(id);
    const at = name=>{
        const loc = gl.glGetUniformLocation(id, name);
        assert.ok(loc >= 0, name);
        return loc;
    };
    const identity = floats(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
    play(record('glUniformMatrix4fv', at('lens'), 1, 0, 4112, ...identity),
        record('glUniformMatrix4fv', at('view'), 1, 0, 4112, ...identity),
        record('glUniform1i', at('surface'), 2),
        record('glActiveTextureARB', GL.TEXTURE0+2),
        record('glBindTexture', GL.TEXTURE_2D, 1),
        record('glBindBuffer', GL.PIXEL_UNPACK_BUFFER, 2),
        record('glBufferData', GL.PIXEL_UNPACK_BUFFER, 4, 1, GL.STATIC_DRAW, 0x00804020),
        record(1000, GL.TEXTURE_2D, 0, GL.RGBA8, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0),
        record('glBindBuffer', GL.ARRAY_BUFFER, 1),
        record('glBufferData', GL.ARRAY_BUFFER, 108, 1, GL.STATIC_DRAW,
            ...floats(-1, -1, 0, 1, 1, 1, 1, 0, 0, 1, -1, 0, 1, 1, 1, 1, 1, 0, 0, 1, 0, 1, 1, 1, 1,
                0.5, 1)));
    for (const [name, size, offset] of [['point', 3, 0], ['pigment', 4, 12], ['coords', 2, 28]])
    {
        const index = gl.glGetAttribLocation(id, name);
        play(record('glVertexAttribPointerARB', index, size, GL.FLOAT, 0, 36, offset),
            record('glEnableVertexAttribArrayARB', index));
    }
    for (const [map, clip] of [[0, 1], [1, 0], [1, 1]])
    {
        play(record('glUniform1i', at('useMap'), map), record('glUniform1i', at('clipAlpha'), clip),
            record('glDrawArrays', GL.TRIANGLES, 0, 3), record(1005));
        assert.equal(gl.getUniform(id, at('useMap')).values[0], map);
        assert.equal(gl.getUniform(id, at('clipAlpha')).values[0], clip);
    }
    assert.deepEqual(fake.errors, []);
    assert.equal(fake.count('draw'), 3);
    assert.deepEqual([...fake.of('writeTexture')[0].bytes], [32, 64, 128, 0]);
    const code = fake.of('createShaderModule')[0].descriptor.code;
    const fragment = code.split('@fragment')[1];
    // Two matrices of the vertex stage, then the fragment stage's two switches, a vec4 each.
    assert.match(code, /struct Draw\{v:VertexBlock,f:FragmentBlock,a:array<vec4f,1>\}/);
    const uploads = fake.of('writeBuffer').filter(w=>w.size >= 11*16);
    assert.deepEqual(uploads.map(({ bytes })=>{
        const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length/4);
        return [words[4*8], words[4*9]];
    }), [[1, 0], [0, 1], [1, 1]]);
    assert.match(fragment, /fg_shade=v\.i0;fg_st=v\.i1;fmain\(\);\s*col=fgl_FragColor;return col;/);
    assert.match(code, /if \(\(u\.f\.u_useMap\.x != 0i\)\) \{/);
    assert.match(code, /l6_result = \(l6_result \* textureSample\(glt0, gls0, fg_st\)\);/);
    assert.match(code, /@binding\(1\) var glt0:texture_2d<f32>/);
});

test('all core and ARB program/uniform ring slots write linked storage like JS', async t=>{
    const { gl, js, both, send } = await glslPair(t);
    const tested = new Set();
    let writes = 0;
    for (const name of Object.keys(GL_COMMANDS.COMMANDS))
    {
        if (!name.startsWith('glUniform'))
        {
            continue;
        }
        const matrix = /^glUniformMatrix([234])(?:x([234]))?fv/.exec(name);
        const vector = /^glUniform([1-4])([fi])(v?)/.exec(name);
        const cols = matrix ? +matrix[1] : 1;
        const rows = matrix ? +(matrix[2] ?? matrix[1]) : +vector[1];
        const integer = vector?.[2] === 'i';
        const pointer = !!(matrix || vector[3]);
        const type = matrix ? 'mat'+cols+(cols === rows ? '' : 'x'+rows)
            : rows === 1 ? integer ? 'int' : 'float' : (integer ? 'i' : '')+'vec'+rows;
        const expr = 'a[1]'+(matrix ? '[0]' : '')+(rows > 1 ? '.x' : '');
        const fs = 'uniform '+type+' a[2]; void main(){gl_FragColor=vec4(float('+expr+'));}';
        const [program, id] = both.map(ctx=>glslProgram(ctx, positionVS, fs));
        assert.equal(program, id);
        const use = name.endsWith('ARB') ? 'glUseProgramObjectARB' : 'glUseProgram';
        assert.equal(send(use, id), 0);
        tested.add(use);
        const at = gl.glGetUniformLocation(id, 'a[1]');
        assert.equal(at, 1);
        assert.equal(js.glGetUniformLocation(id, 'a[1]'), at);
        for (const transpose of matrix ? [0, 1] : [0])
        {
            const values = Array.from({ length: cols*rows }, (_, k)=>integer ? -k-9 : k+1.25);
            const payload = integer ? values : floats(...values);
            const header = matrix ? [at, 1, transpose, 4112] : pointer ? [at, 1, 4112] : [at];
            assert.equal(send(name, ...header, ...payload), 0);
            tested.add(name);
            const expected = js.getUniform(id, at);
            const actual = gl.getUniform(id, at);
            assert.deepEqual(actual, expected, name);
            assert.equal(actual.values[0], values[0]);
            assert.ok(gl.getUniform(id, 0).values.every(x=>x === 0));
            writes++;
        }
        assert.equal(send(use, 0), 0);
        for (const ctx of both)
        {
            for (const shader of ctx.glGetAttachedShaders(id)) ctx.glDeleteShader(shader);
            ctx.glDeleteProgram(id);
        }
    }
    assert.equal(tested.size, 46);
    assert.equal(writes, 56);
});

test('uniform block draws follow base and range bindings without recompiling', async t=>{
    const { gl, play, fake } = await glslPair(t);
    const id = glslProgram(gl, positionVS, `#version 140
        uniform Tint { float unused; vec4 colors[2]; };
        out vec4 c;
        void main(){ c=colors[1]; }`);
    gl.glUseProgram(id);
    const target = GL.UNIFORM_BUFFER;
    const data = new Float32Array(80);
    data.set([1, 2, 3, 4], 8);
    data.set([5, 6, 7, 8], 72);
    play(record('glBindBuffer', target, 1),
        record('glBufferData', target, data.byteLength, 256, GL.STATIC_DRAW, ...floats(...data)));
    gl.glBindBufferBase(target, 0, 1);
    gl.glBindBufferRange(target, 5, 1, 256, 48);
    for (const binding of [0, 5, 7])
    {
        gl.glUniformBlockBinding(id, 0, binding);
        play(record('glDrawArrays', GL.TRIANGLES, 0, 3), record(1005));
    }
    assert.deepEqual(fake.errors, []);
    assert.equal(fake.count('draw'), 3);
    assert.equal(fake.count('createShaderModule'), 1);
    const { code } = fake.of('createShaderModule')[0].descriptor;
    assert.match(code, /struct Draw\{b0:array<vec4u,3>,/);
    assert.match(code, /fg_c = bitcast<vec4f>\(u\.b0\[2\]\.xyzw\);/);
    const uploads = fake.of('writeBuffer').slice(-3);
    assert.deepEqual(uploads.map(({ bytes })=>
        [...new Float32Array(bytes.buffer, bytes.byteOffset+16*2, 4)]),
    [[1, 2, 3, 4], [5, 6, 7, 8], [0, 0, 0, 0]]);
});

test('active uniform queries distinguish the last executable from link status', async t=>{
    const { both } = await glslPair(t);
    for (const ctx of both)
    {
        const id = glslProgram(ctx, positionVS, 'uniform vec4 weights[3]; uniform float scale;'
            +'void main(){gl_FragColor=weights[2]*scale;}');
        const names = ['weights', 'weights[0]', 'weights[1]', 'scale', 'scale[0]', 'missing'];
        assert.deepEqual(ctx.glGetUniformIndices(id, names),
            [0, 0, GL.INVALID_INDEX, 1, GL.INVALID_INDEX, GL.INVALID_INDEX]);
        assert.deepEqual(ctx.glGetActiveUniformsiv(id, [1, 0, 1], GL.UNIFORM_SIZE), [1, 3, 1]);
        assert.deepEqual(ctx.glGetActiveUniformsiv(id, [0, 1], GL.UNIFORM_OFFSET), [-1, -1]);
        assert.deepEqual(ctx.glGetUniformIndices(id, []), []);
        assert.deepEqual(ctx.glGetActiveUniformsiv(id, [], GL.UNIFORM_TYPE), []);
        assert.equal(ctx.glGetError(), 0);
        const shader = ctx.glCreateShader(GL.FRAGMENT_SHADER);
        assert.equal(ctx.glGetUniformIndices(shader, []), null);
        assert.equal(ctx.glGetError(), GL.INVALID_OPERATION);
        assert.equal(ctx.glGetActiveUniformsiv(id, [0, GL.INVALID_INDEX], 0), null);
        assert.equal(ctx.glGetError(), GL.INVALID_VALUE);
        assert.equal(ctx.glGetActiveUniformsiv(id, [], 0), null);
        assert.equal(ctx.glGetError(), GL.INVALID_ENUM);
        ctx.glAttachShader(id, shader);
        ctx.glLinkProgram(id);
        assert.equal(ctx.glGetProgramiv(id, GL.LINK_STATUS)[0], 0);
        assert.deepEqual(ctx.glGetUniformIndices(id, ['weights']), [GL.INVALID_INDEX]);
        assert.equal(ctx.glGetActiveUniformName(id, 0), 'weights[0]');
        assert.deepEqual(ctx.glGetActiveUniformsiv(id, [0], GL.UNIFORM_NAME_LENGTH), [11]);
        ctx.glDetachShader(id, shader);
        ctx.glLinkProgram(id);
        assert.deepEqual(ctx.glGetUniformIndices(id, ['weights']), [0]);
        assert.equal(ctx.glGetError(), 0);
    }
});

test('active attributes follow the last executable and exclude fragment-only inputs', async t=>{
    const { both } = await glslPair(t);
    for (const ctx of both)
    {
        const p = glslProgram(ctx, 'void main(){gl_Position=ftransform();gl_FrontColor=vec4(1.0);}',
            'void main(){gl_FragColor=gl_Color;}');
        const [vs] = ctx.glGetAttachedShaders(p);
        const info = key=>ctx.glGetProgramiv(p, key)[0];
        const vertex = { name: 'gl_Vertex', size: 1, type: GL.FLOAT_VEC4 };
        assert.deepEqual(ctx.glGetActiveAttrib(p, 0), vertex);
        ctx.glShaderSource(vs, ['void main(){']);
        ctx.glCompileShader(vs);
        ctx.glLinkProgram(p);
        assert.equal(info(GL.LINK_STATUS), 0);
        assert.equal(info(GL.ACTIVE_ATTRIBUTES), 1);
        assert.equal(info(GL.ACTIVE_ATTRIBUTE_MAX_LENGTH), vertex.name.length+1);
        assert.deepEqual(ctx.glGetActiveAttrib(p, 0), vertex);
        ctx.glDetachShader(p, vs);
        ctx.glLinkProgram(p);
        assert.equal(info(GL.LINK_STATUS), 1);
        assert.equal(info(GL.ACTIVE_ATTRIBUTES), 0);
        assert.equal(info(GL.ACTIVE_ATTRIBUTE_MAX_LENGTH), 0);
        assert.equal(ctx.glGetError(), GL.NO_ERROR);
        assert.equal(ctx.glGetActiveAttrib(p, 0), null);
        assert.equal(ctx.glGetError(), GL.INVALID_VALUE);
    }
});

test('GLSL type checks, reflection, matrices, sampler and lifetime match the JS context', async t=>{
    const { gl, js, both, send } = await glslPair(t);
    const vs = 'attribute vec4 position; uniform mat4 mvp; void'
        + ' main(){gl_Position=mvp*position;}';
    const fs = 'uniform vec4 tint; uniform float weights[3]; uniform bool on; uniform ivec2'
        + ' counts;'
        +'uniform sampler2D image; uniform mat2x3 skew; void main(){'
        +'gl_FragColor=tint*weights[2]*float(counts.y)+texture2D(image,vec2(0.5))'
        +'+vec4(skew*vec2(1.0),on?1.0:0.0);}';
    const [id, actual] = both.map(ctx=>glslProgram(ctx, vs, fs));
    assert.equal(actual, id);
    for (const key of [GL.ACTIVE_UNIFORMS, GL.ACTIVE_ATTRIBUTES, GL.ACTIVE_UNIFORM_MAX_LENGTH,
        GL.ACTIVE_ATTRIBUTE_MAX_LENGTH, GL.ATTACHED_SHADERS, GL.LINK_STATUS])
    {
        assert.equal(gl.glGetProgramiv(id, key)[0], js.glGetProgramiv(id, key)[0]);
    }
    for (let k = 0; k < 7; k++)
    {
        assert.deepEqual(gl.glGetActiveUniform(id, k), js.glGetActiveUniform(id, k));
    }
    assert.deepEqual(gl.glGetActiveAttrib(id, 0), js.glGetActiveAttrib(id, 0));
    for (const name of ['tint[0]', 'missing', 'weights', 'weights[0]', 'weights[2]', 'weights[3]'])
    {
        assert.equal(gl.glGetUniformLocation(id, name), js.glGetUniformLocation(id, name));
    }
    const at = name=>gl.glGetUniformLocation(id, name);
    assert.equal(send('glUniform1f', -1, 0), GL.INVALID_OPERATION);
    assert.equal(send('glUseProgram', id), 0);
    assert.equal(send('glUniform1f', -1, 0), 0);
    assert.equal(send('glUniform4i', at('tint'), 1, 2, 3, 4), GL.INVALID_OPERATION);
    assert.equal(send('glUniform1i', at('image'), 16), GL.INVALID_VALUE);
    assert.equal(send('glUniform1i', at('image'), 5), 0);
    assert.equal(send('glUniform1fv', at('weights[1]'), 4, 0, ...floats(1, 2, 3, 4)), 0);
    assert.equal(send('glUniform1f', at('on'), ...floats(-0.2)), 0);
    assert.equal(send('glUniformMatrix3x2fv', at('skew'), 1, 0, 0, 1, 2, 3, 4, 5, 6),
        GL.INVALID_OPERATION);
    for (const ctx of both)
    {
        ctx.uniformMatrix(at('skew'), 1, 1, [1, 2, 3, 4, 5, 6], 2, 3);
        ctx.uniform(at('tint'), 1, [1, 2, 3, 4], 'f', 4);
        ctx.uniform(at('tint'), -1, [], 'f', 4);
        assert.equal(ctx.glGetError(), GL.INVALID_VALUE);
    }
    for (const name of ['weights[1]', 'weights[2]', 'image', 'on', 'skew', 'tint'])
    {
        const loc = at(name);
        assert.deepEqual(gl.getUniform(id, loc), js.getUniform(id, loc), name);
    }
    for (const ctx of both)
    {
        ctx.glBindAttribLocation(id, 5, 'position');
        assert.equal(ctx.glGetAttribLocation(id, 'position'), 0);
        ctx.glLinkProgram(id);
        assert.equal(ctx.glGetAttribLocation(id, 'position'), 5);
        assert.deepEqual([...ctx.getUniform(id, ctx.glGetUniformLocation(id, 'tint')).values],
            [0, 0, 0, 0]);
        const [v, f] = ctx.glGetAttachedShaders(id);
        assert.equal(ctx.glGetShaderSource(f), fs);
        ctx.glDeleteShader(v);
        ctx.glDeleteShader(f);
        ctx.glDeleteProgram(id);
        assert.equal(ctx.glIsShader(v), 1);
        assert.equal(ctx.glGetProgramiv(id, GL.DELETE_STATUS)[0], 1);
        assert.equal(ctx.glGetIntegerv(GL.CURRENT_PROGRAM)[0], id);
        ctx.glUseProgram(0);
        assert.equal(ctx.glIsProgram(id), 0);
        assert.equal(ctx.glIsShader(v), 0);
        assert.equal(ctx.glGetError(), 0);
    }
});

test('GLSL rejects invalid source and mismatched stage types, leaving the installed program'
    + ' usable', async t=>{
    const { both, send } = await glslPair(t);
    const vs = 'varying vec3 rgb; void main(){gl_Position=gl_Vertex;rgb=vec3(1.0);}';
    const fs = 'varying vec3 rgb; uniform float a; void main(){gl_FragColor=vec4(rgb,a);}';
    for (const ctx of both)
    {
        const id = glslProgram(ctx, vs, fs);
        ctx.glUseProgram(id);
        const [, f] = ctx.glGetAttachedShaders(id);
        ctx.glShaderSource(f, ['void main(){gl_FragColor=unknown;}']);
        ctx.glCompileShader(f);
        assert.equal(ctx.glGetShaderiv(f, GL.COMPILE_STATUS)[0], 0);
        const log = ctx.glGetShaderInfoLog(f);
        assert.ok(log.length > 0);
        assert.equal(ctx.glGetShaderiv(f, GL.INFO_LOG_LENGTH)[0], log.length+1);
        ctx.glLinkProgram(id);
        assert.equal(ctx.glGetProgramiv(id, GL.LINK_STATUS)[0], 0);
        ctx.glUseProgram(id);
        assert.equal(ctx.glGetError(), GL.INVALID_OPERATION);
        ctx.glShaderSource(f, ['varying vec4 rgb; void main(){gl_FragColor=rgb;}']);
        ctx.glCompileShader(f);
        assert.equal(ctx.glGetShaderiv(f, GL.COMPILE_STATUS)[0], 1);
        ctx.glLinkProgram(id);
        assert.equal(ctx.glGetProgramiv(id, GL.LINK_STATUS)[0], 0);
        assert.ok(ctx.glGetProgramInfoLog(id).length > 0);
    }
    assert.equal(send('glUniform1f', 0, ...floats(0.7)), 0);
});

test('guest GLSL and ARB handles, multiple source strings, reflection and uniform replies'
    + ' match JS', async t=>{
    const route = t.mock.method(globalThis, 'fetch', async()=>
        new Response(readFileSync(url), { headers: { 'Content-Type': 'application/wasm' } }));
    const { directRoot } = await import('../src/layers/graphics/opengl-core/live/direct.mjs');
    route.mock.restore();
    const js = library(t);
    const rust = library(t, directRoot);
    function call(name, ...args){
        const result = js.call(name, ...args);
        assert.equal(rust.call(name, ...args), result, name);
        const err = js.call('glGetError');
        assert.equal(rust.call('glGetError'), err, name);
        assert.equal(err, 0, name);
        assert.deepEqual(rust.bytes.slice(512, 980), js.bytes.slice(512, 980), name);
        return result;
    }
    function string(at, text){
        for (const ctx of [js, rust]) ctx.bytes.set(new TextEncoder().encode(text+'\0'), at);
        return at;
    }
    function write(at, words){
        for (const ctx of [js,
            rust]) new Uint32Array(ctx.bytes.buffer, at, words.length).set(words);
    }
    const p = call('glCreateProgramObjectARB');
    for (const [type, body] of [[GL.VERTEX_SHADER, positionVS],
        [GL.FRAGMENT_SHADER, 'uniform vec4 tint;void main(){gl_FragColor=tint;}']])
    {
        const shader = call('glCreateShaderObjectARB', type);
        write(4096, [string(4200, '/* joined */unused'), string(4312, body)]);
        write(4112, [12, -1]);
        call('glShaderSource', shader, 2, 4096, 4112);
        call('glCompileShader', shader);
        call('glGetObjectParameterivARB', shader, GL.COMPILE_STATUS, 512);
        assert.equal(js.bytes[512], 1);
        call('glGetShaderSource', shader, 128, 516, 520);
        call('glAttachObjectARB', p, shader);
        call('glDeleteObjectARB', shader);
    }
    call('glBindAttribLocation', p, 2, string(4320, 'pos'));
    call('glLinkProgram', p);
    call('glGetProgramiv', p, GL.LINK_STATUS, 512);
    assert.equal(js.bytes[512], 1);
    call('glGetActiveAttrib', p, 0, 40, 656, 660, 664, 668);
    call('glGetActiveUniform', p, 0, 40, 720, 724, 728, 732);
    call('glGetAttachedObjectsARB', p, 3, 780, 784);
    call('glUseProgramObjectARB', p);
    assert.equal(call('glGetHandleARB', 0x8b40), p);
    const location = call('glGetUniformLocation', p, string(4320, 'tint'));
    assert.equal(location, 0);
    call('glUniform4fARB', location, ...floats(0.25, 0.5, 0.75, 1));
    call('glGetUniformfv', p, location, 804);
    write(4400, floats(1, 0, 1, 1));
    call('glProgramUniform4fv', p, location, 1, 4400);
    call('glGetUniformiv', p, location, 820);
    assert.deepEqual([...new Int32Array(rust.bytes.buffer, 820, 4)], [1, 0, 1, 1]);
    call('glDeleteProgram', p);
    call('glUseProgram', 0);
    assert.equal(call('glIsProgram', p), 0);
});

test('GLSL single stage, validation of conflicting sampler types, object errors and name reuse',
    async t=>{
        const { both } = await glslPair(t);
        for (const gl of both)
        {
            const fs = gl.glCreateShader(GL.FRAGMENT_SHADER);
            const p = gl.glCreateProgram();
            assert.equal(gl.glCreateShader(1234), 0);
            assert.equal(gl.glGetError(), GL.INVALID_ENUM);
            gl.glCompileShader(p);
            assert.equal(gl.glGetError(), GL.INVALID_OPERATION);
            gl.glLinkProgram(99);
            assert.equal(gl.glGetError(), GL.INVALID_VALUE);
            gl.glShaderSource(fs, ['uniform sampler2D a; uniform samplerCube b; void main(){'
            +'gl_FragColor=texture2D(a,vec2(0.0))+textureCube(b,vec3(1.0));}']);
            gl.glCompileShader(fs);
            gl.glAttachShader(p, fs);
            gl.glAttachShader(p, fs);
            assert.equal(gl.glGetError(), GL.INVALID_OPERATION);
            gl.glLinkProgram(p);
            assert.equal(gl.glGetProgramiv(p, GL.LINK_STATUS)[0], 1);
            gl.glValidateProgram(p);
            assert.equal(gl.glGetProgramiv(p, GL.VALIDATE_STATUS)[0], 0);
            gl.glUseProgram(p);
            gl.uniform(gl.glGetUniformLocation(p, 'b'), 1, [1], 'i', 1);
            gl.glValidateProgram(p);
            assert.equal(gl.glGetProgramiv(p, GL.VALIDATE_STATUS)[0], 1);
            gl.glDeleteShader(fs);
            gl.glDetachShader(p, fs);
            assert.equal(gl.glIsShader(fs), 0);
            assert.equal(gl.glCreateShader(GL.VERTEX_SHADER), fs);
            assert.equal(gl.glGetError(), 0);
        }
    });

test('GLSL limits and invalid expressions give a compile error without changing the last'
    + ' executable', async t=>{
    const { gl } = await glslPair(t);
    const id = glslProgram(gl, positionVS, 'void main(){gl_FragColor=vec4(0.5);}');
    gl.glUseProgram(id);
    const [, shader] = gl.glGetAttachedShaders(id);
    const bad = ['/*', 'void main(){while(1){}}', 'void main(){gl_FragColor=vec4(0.).bad;}',
        'void main(){gl_FragColor=vec4('+'('.repeat(256)+'1.'+')'.repeat(256)+');}',
        'void main(){gl_FragColor=vec4(1.'+'+0.0'.repeat(600)+');}',
        'uniform vec4 a[2]; void main(){gl_FragColor=a[100];}',
        'void main(){if(1.0){discard;} gl_FragColor=vec4(1.);}',
        'void main(){if(true && 1.0){discard;} gl_FragColor=vec4(1.);}',
        'void main(){vec4 c=vec4(1.); if(true){c*=vec2(0.);} gl_FragColor=c;}',
        'void main(){if(true){vec4 c=vec4(1.);} gl_FragColor=c;}',
        'void main(){'+'if(true){'.repeat(256)+'discard;'+'}'.repeat(256)+'gl_FragColor=vec4(1.);}',
        'void main(){gl_FragColor=texture2D(vec4(1.),vec2(0.));}'];
    for (const source of bad)
    {
        gl.glShaderSource(shader, [source]);
        gl.glCompileShader(shader);
        assert.equal(gl.glGetShaderiv(shader, GL.COMPILE_STATUS)[0], 0, source.slice(0, 80));
        gl.glLinkProgram(id);
        assert.equal(gl.glGetProgramiv(id, GL.LINK_STATUS)[0], 0);
        assert.equal(gl.glGetIntegerv(GL.CURRENT_PROGRAM)[0], id);
        assert.equal(gl.glGetError(), 0);
    }
    const c = context();
    assert.ok(c.play(record('glUseProgram')) < 0);
    assert.ok(c.play(record('glUniformMatrix4fv', 0, 1, 0, 4, 1, 2)) < 0);
    assert.ok(c.play(record('glUniform3fvARB', 0, 0x7fffffff, 4, 1)) < 0);
});

test('GLSL initial values survive staging and return on relink, and the host mirror follows'
    + ' selection', async t=>{
    const { both, gl } = await glslPair(t);
    const fs = '#version 120\nuniform vec2 scale=vec2(0.5,-2.0); uniform int steps=7;'
        +'void main(){gl_FragColor=vec4(scale,float(steps),1.0);}';
    for (const ctx of both)
    {
        const p = glslProgram(ctx, positionVS, fs);
        ctx.glUseProgram(p);
        const scale = ctx.glGetUniformLocation(p, 'scale');
        const steps = ctx.glGetUniformLocation(p, 'steps');
        assert.deepEqual([...ctx.getUniform(p, scale).values], [0.5, -2]);
        assert.deepEqual([...ctx.getUniform(p, steps).values], [7]);
        ctx.uniform(steps, 1, [9], 'i', 1);
        assert.equal(ctx.getUniform(p, steps).values[0], 9);
        ctx.glLinkProgram(p);
        assert.equal(ctx.getUniform(p, steps).values[0], 7);
        assert.equal(ctx.drawSources[5], p);
        ctx.glUseProgram(0);
        assert.equal(ctx.drawSources[5], 0);
    }
    const empty = gl.glCreateProgram();
    gl.glLinkProgram(empty);
    assert.equal(gl.glGetProgramiv(empty, GL.LINK_STATUS)[0], 0);
});

function vertexPair(both){
    return (method, ...args)=>{
        const result = both.map(ctx=>{
            const v = ctx[method](...args);
            return [ArrayBuffer.isView(v) ? Array.from(v) : v, ctx.glGetError()];
        });
        assert.deepEqual(result[1], result[0], method+'('+args.join(',')+')');
        return result[0];
    };
}

test('VAO switching, deletion, reservation and named calls preserve the bound state', async t=>{
    const { both, gl, send, owned, allocated } = await glslPair(t);
    const call = vertexPair(both);
    assert.deepEqual(call('glGenVertexArrays', -1), [[], GL.INVALID_VALUE]);
    assert.deepEqual(call('glGenVertexArrays', 2), [[1, 2], 0]);
    call('glIsVertexArray', 1);
    call('glBindVertexArray', 57);
    call('glBindVertexArray', 1);
    call('glIsVertexArray', 1);
    call('glGenBuffersARB', 3);
    send('glBindBuffer', GL.ARRAY_BUFFER, 1);
    send('glBindBuffer', GL.ELEMENT_ARRAY_BUFFER, 2);
    send('glClientActiveTextureARB', GL.TEXTURE1);
    send('glVertexPointer', 3, GL.FLOAT, 12, 64);
    send('glEnableClientState', GL.VERTEX_ARRAY);
    send('glVertexAttribPointerARB', 6, 2, GL.FLOAT, 0, 8, 128);
    send('glEnableVertexAttribArrayARB', 6);
    call('glCreateVertexArrays', 1);
    call('glIsVertexArray', 3);
    call('glVertexArrayElementBuffer', 3, 1);
    call('glVertexArrayElementBuffer', 3, 3);
    call('glVertexArrayElementBuffer', 2, 1);
    call('getVertexArray', 3, GL.ELEMENT_ARRAY_BUFFER_BINDING);
    call('getVertexArray', 3, GL.ARRAY_BUFFER_BINDING);
    for (const id of [3, 0, 1])
    {
        call('glBindVertexArray', id);
        for (const key of [0x85b5, 0x8074, 0x807a, 0x807c, 0x8896, 0x8894, 0x8895, 0x84e1])
            call('glGetIntegerv', key);
        call('glGetPointerv', GL.VERTEX_ARRAY_POINTER);
        call('glGetVertexAttribfvARB', 6, 0x8622);
        call('glGetVertexAttribPointervARB', 6, 0x8645);
    }
    const before = [...owned];
    const cursor = allocated();
    for (let k = 0; k<1000; k++) gl.glBindVertexArray(k%2 ? 1 : 3);
    assert.equal(allocated(), cursor);
    assert.deepEqual([...owned], before);
    // What is no call is that one's loss, and the context goes on.
    assert.equal(gl.namedVertexArray('notACall', 3, []), 0);
    assert.deepEqual(call('glGetIntegerv', 0x85b5), [[1], 0]);
    call('glDeleteVertexArrays', [1, 0, 7, 1]);
    call('glIsVertexArray', 1);
    call('glGetIntegerv', 0x85b5);
    call('glBindVertexArray', 1);
    call('glGenVertexArrays', 2);
});

test('generic and fixed arrays share the latest pointer, format and enable', async t=>{
    const { both, send } = await glslPair(t);
    const call = vertexPair(both);
    const check = i=>{
        for (const key of [0x8622, 0x8623, 0x8624, 0x8625, 0x886a, 0x889f, 0x88fe, 0x88fd,
            0x874e, 0x82d4, 0x82d5, 0x8626]) call('glGetVertexAttribfvARB', i, key);
        call('glGetVertexAttribPointervARB', i, 0x8645);
        for (const key of [0x8f4f, 0x82d7, 0x82d8, 0x82d6]) call('glGetIntegeri_v', key, i);
    };
    for (let i = 0; i<16; i++) check(i);
    send('glColorPointer', 3, GL.UNSIGNED_BYTE, 0, 80);
    send('glEnableClientState', GL.COLOR_ARRAY);
    check(3);
    send('glVertexAttribPointer', 3, 4, GL.FLOAT, 0, 24, 32);
    send('glDisableVertexAttribArray', 3);
    for (const key of [0x8076, 0x8081, 0x8082, 0x8083]) call('glGetIntegerv', key);
    call('glGetPointerv', 0x8090);
    check(3);
    send('glNormalPointer', GL.SHORT, 6, 18);
    send('glEnableVertexAttribArray', 2);
    check(2);
    send('glClientActiveTextureARB', GL.TEXTURE1);
    send('glTexCoordPointer', 2, GL.FLOAT, 0, 52);
    send('glEnableClientState', GL.TEXTURE_COORD_ARRAY);
    check(9);
    send('glVertexAttribPointerARB', 16, 1, GL.FLOAT, 0, 0, 0);
    send('glVertexAttribPointerARB', 3, 3, 0x8368, 0, 0, 0);
    send('glVertexAttribPointerARB', 3, 1, 0xdead, 0, 0, 0);
    send('glEnableVertexAttribArray', 16);
    call('glGetVertexAttribfvARB', 16, 0x8623);
    call('glGetVertexAttribPointervARB', 0, 0);
    check(3);
});

test('separated formats share binding updates and keep per-VAO divisors and offsets', async t=>{
    const { both, send } = await glslPair(t);
    const call = vertexPair(both);
    call('glCreateVertexArrays', 2);
    call('glGenBuffersARB', 3);
    call('glBindVertexArray', 1);
    call('glBindVertexBuffers', 2, 3, [1, 200, 3], [40, 0, 16], [20, 4, 0]);
    for (const i of [2, 3, 4])
    {
        for (const key of [0x8f4f, 0x82d7, 0x82d8, 0x82d6]) call('glGetIntegeri_v', key, i);
        call('glGetBooleani_v', 0x82d8, i);
    }
    call('glVertexAttribBinding', 5, 2);
    call('glVertexAttribBinding', 6, 2);
    call('vertexAttribFormat', 5, 2, GL.FLOAT, 0, 4, 'float');
    call('vertexAttribFormat', 6, 2, GL.SHORT, 0, 12, 'int');
    call('glVertexBindingDivisor', 2, 4);
    call('namedVertexArray', 'glBindVertexBuffer', 2, [1, 1, 16, 24]);
    call('namedVertexArray', 'vertexAttribFormat', 2, [6, 2, GL.DOUBLE, 0, 8, 'long']);
    call('namedVertexArray', 'glVertexAttribBinding', 2, [6, 1]);
    call('namedVertexArray', 'glEnableVertexAttribArrayARB', 2, [6]);
    call('getVertexArrayIndexed', 2, 1, 0x82d7, true);
    for (const id of [1, 2])
    {
        for (const key of [0x8622, 0x8623, 0x8624, 0x8625, 0x886a, 0x88fe, 0x88fd,
            0x874e, 0x82d5, 0x889f]) call('getVertexArrayIndexed', id, 6, key, false);
    }
    const check = ()=>{
        for (const i of [2, 5, 6])
        {
            call('glGetVertexAttribPointervARB', i, 0x8645);
            for (const key of [0x88fe, 0x889f, 0x82d4, 0x82d5, 0x88fd, 0x874e])
                call('glGetVertexAttribfvARB', i, key);
        }
    };
    check();
    send('glVertexAttribPointerARB', 2, 3, GL.FLOAT, 0, 16, 48);
    check();
    call('glVertexAttribDivisor', 5, 3);
    call('glBindVertexBuffers', 2, 2, null, [], []);
    check();
    call('glBindVertexArray', 2);
    check();
    call('glVertexAttribLPointer', 6, 3, GL.DOUBLE, 0, 24);
    check();
    call('glVertexAttribIPointer', 6, 2, GL.INT, 0, 20);
    check();
    call('glBindVertexBuffer', 16, 0, 0, 0);
    call('glBindVertexBuffer', 1, 0, 0, 2049);
    call('glBindVertexBuffers', 15, 2, null, [], []);
    call('glVertexAttribIPointer', 6, 2, GL.FLOAT, 0, 0);
    call('vertexAttribFormat', 1, 1, GL.FLOAT, 0, 2048, 'float');
    call('vertexAttribFormat', 1, 1, GL.FLOAT, 0, 8, 'long');
    call('glGetIntegeri_v', 0x8f4f, 16);
});

test('current values survive VAO switches and signed and unsigned reads', async t=>{
    const { both } = await glslPair(t);
    const call = vertexPair(both);
    call('glCreateVertexArrays', 1);
    for (const change of [['glVertexAttrib4fARB', 6, -2.25, 1/3, 65537, 1],
        ['vertexAttribI', 6, 'uint', -1, 2, 0x80000000, 9],
        ['vertexAttribI', 6, 'int', 0xffffffff, 2, -200, 1]])
    {
        call(...change);
        call('glBindVertexArray', 1);
        call('glGetVertexAttribfvARB', 6, 0x8626);
        call('getVertexAttribI', 6, 0x8626, 'uint');
        call('getVertexAttribI', 6, 0x8626, 'int');
        call('glBindVertexArray', 0);
    }
});

test('edge flag packets require one operand and allocate list storage only while compiling', ()=>{
    const { wasm, state, play, events } = context();
    const at = state.byteOffset;
    assert.ok(play(record(1087)) < 0);
    assert.ok(play(record(1087, 1, 0)) < 0);
    assert.equal(play(record(1087, 0)), 1);
    assert.deepEqual(events, []);
    // The packet fixture refuses heap allocations. A recorded flag must
    // take the same out-of-memory path as other display list commands.
    wasm.new_list(at, 1, GL.COMPILE);
    assert.equal(play(record(1087, 1)), 1);
    assert.deepEqual(events, [38]);
    assert.equal(wasm.error(at, 0, 1), GL.OUT_OF_MEMORY);
});

test('JS, direct and worker GL accept edge flags inside primitives and display lists', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    for (const { call, bytes } of contexts)
    {
        call('glEdgeFlagPointer', 8, 32);
        call('glEnableClientState', GL.EDGE_FLAG_ARRAY);
        bytes[512] = 1;
        call('glNewList', 1, GL.COMPILE);
        call('glEdgeFlagv', 512);
        call('glEdgeFlag', 0);
        call('glEndList');
        bytes[512] = 0;
        assert.equal(call('glIsList', 1), 1);
        call('glBegin', GL.POINTS);
        call('glEdgeFlag', 1);
        call('glEdgeFlagv', 512);
        call('glCallList', 1);
        call('glEnd');
        assert.equal(call('glGetError'), GL.NO_ERROR);
        call('glBegin', GL.POINTS);
        call('glEdgeFlagPointer', 4, 64);
        call('glEnd');
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
    }
    const get = compareGuests(contexts, out);
    assert.equal(get('glGetPointerv', GL.EDGE_FLAG_ARRAY_POINTER, out), 32);
    assert.equal(get('glGetIntegerv', GL.EDGE_FLAG_ARRAY_STRIDE, out), 8);
    assert.equal(get('glGetIntegerv', GL.EDGE_FLAG_ARRAY, out), 1);
});

test('core profiles reject edge flags and legacy array state before argument validation', async t=>{
    const contexts = await libraries(t, [0x2091, 4, 0x2092, 6, 0x9126, 1, 0]);
    for (const { call } of contexts)
    {
        for (const [name, ...args] of [['glEdgeFlag', 0], ['glEdgeFlagv', 512],
            ['glEdgeFlagPointer', -1, 64], ['glIndexPointer', 0, -1, 64],
            ['glEnableClientState', GL.EDGE_FLAG_ARRAY], ['glDisableClientState', 0]])
        {
            call(name, ...args);
            assert.equal(call('glGetError'), GL.INVALID_OPERATION, name);
        }
    }
});

test('client stack selectively restores pointers, enables, lock range and transfer state',
    async t=>{
        const { both, send } = await glslPair(t);
        const call = vertexPair(both);
        call('glPopClientAttrib');
        call('glEdgeFlagPointer', 8, 32);
        call('glIndexPointer', GL.SHORT, 8, 34);
        call('glLockArraysEXT', 5, 12);
        call('glLockArraysEXT', 1, 2);
        send('glEnableClientState', GL.EDGE_FLAG_ARRAY);
        send('glEnableClientState', GL.INDEX_ARRAY);
        call('glPushClientAttrib', 2);
        call('glEdgeFlagPointer', 10, 64);
        call('glIndexPointer', GL.INT, 12, 48);
        send('glDisableClientState', GL.INDEX_ARRAY);
        call('glPixelStorei', 0xcf5, 1);
        call('glPopClientAttrib');
        for (const key of [0x8079, 0x8077, 0x808c, 0x8085, 0x8086, 0x81a8, 0x81a9, 0xcf5])
            call('glGetIntegerv', key);
        call('glGetPointerv', 0x8093);
        call('glGetPointerv', 0x8091);
        call('glUnlockArraysEXT');
        call('glUnlockArraysEXT');
        call('glPushClientAttrib', 1);
        call('glPixelStorei', 0xcf5, 8);
        call('glEdgeFlagPointer', 16, 80);
        call('glPopClientAttrib');
        call('glGetIntegerv', 0xcf5);
        call('glGetPointerv', 0x8093);
        for (let i = 0; i<17; i++) call('glPushClientAttrib', 2);
        call('glGetIntegerv', 0xbb1);
        for (let i = 0; i<17; i++) call('glPopClientAttrib');
    });


test('guest VAO entry points write matching names, offsets, flags and current values', async t=>{
    const route = t.mock.method(globalThis, 'fetch', async()=>
        new Response(readFileSync(url), { headers: { 'Content-Type': 'application/wasm' } }));
    const { directRoot } = await import('../src/layers/graphics/opengl-core/live/direct.mjs');
    route.mock.restore();
    const js = library(t);
    const rust = library(t, directRoot);
    function call(name, ...args){
        const result = js.call(name, ...args);
        assert.equal(rust.call(name, ...args), result, name);
        assert.equal(js.call('glGetError'), 0, name);
        assert.equal(rust.call('glGetError'), 0, name);
        assert.deepEqual(rust.bytes.slice(512, 980), js.bytes.slice(512, 980), name);
    }
    call('glGenVertexArrays', 1, 512);
    call('glCreateVertexArrays', 1, 516);
    call('glBindVertexArray', 1);
    call('glIsVertexArray', 1);
    call('glGenBuffers', 2, 520);
    for (const ctx of [js, rust]) new Uint32Array(ctx.bytes.buffer, 528, 4).set([64, 40, 20, 16]);
    call('glVertexArrayVertexBuffers', 2, 0, 2, 520, 528, 536);
    call('glVertexArrayAttribFormat', 2, 6, 4, GL.UNSIGNED_BYTE, 1, 4);
    call('glVertexArrayAttribBinding', 2, 6, 1);
    call('glVertexArrayBindingDivisor', 2, 1, 7);
    call('glEnableVertexArrayAttrib', 2, 6);
    call('glVertexArrayElementBuffer', 2, 1);
    call('glGetVertexArrayiv', 2, 0x8895, 544);
    call('glGetVertexArrayIndexediv', 2, 6, 0x8622, 548);
    call('glGetVertexArrayIndexed64iv', 2, 1, 0x82d7, 552);
    call('glGetIntegerv', 0x85b5, 560);
    call('glBindVertexArray', 2);
    call('glGetVertexAttribPointerv', 6, 0x8645, 564);
    call('glGetVertexAttribiv', 6, 0x88fe, 568);
    call('glGetIntegeri_v', 0x8f4f, 1, 572);
    call('glVertexAttribI4ui', 6, 0xffffffff, 2, 3, 0x80000000);
    call('glGetVertexAttribIuiv', 6, 0x8626, 576);
    call('glGetVertexAttribIiv', 6, 0x8626, 592);
    call('glGetVertexAttribLdv', 6, 0x8626, 608);
    assert.deepEqual([...new Uint32Array(rust.bytes.buffer, 544, 12)],
        [1, 1, 40, 0, 1, 44, 7, 2, 0xffffffff, 2, 3, 0x80000000]);
    call('glDeleteVertexArrays', 2, 512);
    call('glGetIntegerv', 0x85b5, 640);
    assert.equal(new Uint32Array(rust.bytes.buffer, 640, 1)[0], 0);
});

test('all 38 packed guest attribute calls use the same signed and unsigned conversion as JS',
    async t=>{
        const route = t.mock.method(globalThis, 'fetch', async()=>
            new Response(readFileSync(url), { headers: { 'Content-Type': 'application/wasm' } }));
        const { directRoot } = await import('../src/layers/graphics/opengl-core/live/direct.mjs');
        route.mock.restore();
        const js = library(t);
        const rust = library(t, directRoot);
        const word = 0xa07803fe;
        for (const ctx of [js, rust]) new Uint32Array(ctx.bytes.buffer, 512, 1)[0] = word;
        function same(name, ...args){
            const result = js.call(name, ...args);
            assert.equal(rust.call(name, ...args), result, name);
            assert.equal(js.call('glGetError'), 0, name);
            assert.equal(rust.call('glGetError'), 0, name);
            assert.deepEqual(rust.bytes.slice(544, 576), js.bytes.slice(544, 576), name);
        }
        const forms = new Set();
        for (const type of [0x8368, 0x8d9f])
        {
            for (const suffix of ['ui', 'uiv'])
            {
                const packed = (name, ...args)=>{
                    forms.add(name+suffix);
                    same(name+suffix, ...args, suffix==='ui' ? word : 512);
                };
                for (let n = 1; n<=4; n++)
                {
                    packed('glVertexAttribP'+n, 6, type, 1);
                    same('glGetVertexAttribdv', 6, 0x8626, 544);
                    packed('glTexCoordP'+n, type);
                    same('glGetDoublev', 0xb03, 544);
                    packed('glMultiTexCoordP'+n, GL.TEXTURE0, type);
                    same('glGetDoublev', 0xb03, 544);
                    if (n>1)
                    {
                        packed('glVertexP'+n, type);
                    }
                }
                for (const [name, key] of [['glNormalP3', 0xb02], ['glColorP3', 0xb00],
                    ['glColorP4', 0xb00], ['glSecondaryColorP3', 0x8459]])
                {
                    packed(name, type);
                    same('glGetDoublev', key, 544);
                }
            }
        }
        assert.equal(forms.size, 38);
    });

test('VAO storage is lazy, grows by one image per visited object and detaches recycled names',
    async t=>{
        const { gl, allocated } = await glslPair(t);
        const [a, b] = gl.glGenVertexArrays(2);
        // Their names are the heap's; what is kept of each has a block of its own.
        const start = allocated();
        gl.glGenVertexArrays(100);
        assert.equal(allocated()-start, 0);
        gl.glBindVertexArray(a);
        assert.equal(allocated()-start, 2*1088);
        gl.glBindVertexArray(b);
        assert.equal(allocated()-start, 3*1088);
        gl.glBindVertexArray(0);
        const [buffer] = gl.glGenBuffersARB(1);
        gl.glBindVertexArray(a);
        gl.glBindVertexBuffer(0, buffer, 32, 16);
        gl.glVertexArrayElementBuffer(a, buffer);
        gl.glPushClientAttrib(2);
        gl.glBindVertexArray(b);
        gl.glDeleteBuffersARB([buffer]);
        assert.deepEqual([...gl.glGenBuffersARB(1)], [buffer]);
        gl.glBindBufferARB(GL.ARRAY_BUFFER, buffer);
        gl.glBindVertexArray(a);
        for (let k = 0; k<2; k++)
        {
            if (k)
            {
                gl.glPopClientAttrib();
            }
            assert.equal(gl.glGetIntegerv(0x8895)[0], 0);
            assert.equal(gl.glGetIntegeri_v(0x8f4f, 0)[0], 0);
            assert.equal(gl.glGetVertexAttribfvARB(0, 0x889f)[0], 0);
            assert.equal(gl.glGetVertexAttribPointervARB(0, 0x8645)[0], 0);
        }
        assert.equal(gl.glGetError(), 0);
    });

test('guest generic attribute aliases and separated formats agree with JS', async t=>{
    const route = t.mock.method(globalThis, 'fetch', async()=>
        new Response(readFileSync(url), { headers: { 'Content-Type': 'application/wasm' } }));
    const { directRoot } = await import('../src/layers/graphics/opengl-core/live/direct.mjs');
    route.mock.restore();
    const js = library(t);
    const rust = library(t, directRoot);
    const kinds = { b: Int8Array, ub: Uint8Array, s: Int16Array, us: Uint16Array,
        i: Int32Array, ui: Uint32Array, f: Float32Array, d: Float64Array };
    function same(name, ...args){
        for (const ctx of [js, rust]) ctx.bytes.fill(0xcc, 544, 588);
        const result = js.call(name, ...args);
        assert.equal(rust.call(name, ...args), result, name);
        assert.equal(js.call('glGetError'), 0, name);
        assert.equal(rust.call('glGetError'), 0, name);
        assert.deepEqual(rust.bytes.slice(512, 588), js.bytes.slice(512, 588), name);
    }
    const names = js.names.filter(name=>/^glVertexAttrib[IL]?[1-4]/.test(name));
    for (const name of names)
    {
        const [, n, type, vector] =
            /^glVertexAttrib[IL]?([1-4])N?(u?[bsifd])(v?)(?:ARB)?$/.exec(name);
        const src = [-71, 23, 41, 5].slice(0, +n).map(v=>type==='f'||type==='d' ? v/123 : v);
        const data = new kinds[type](src);
        const scalars = type==='f'||type==='d' ? new Uint32Array(data.buffer) : data;
        for (const ctx of [js, rust]) ctx.bytes.set(new Uint8Array(data.buffer), 4093);
        same(name, 6, ...vector ? [4093] : scalars);
        for (const getter of ['dv', 'dvARB', 'fv', 'fvARB', 'iv', 'ivARB', 'Iiv', 'Iuiv', 'Ldv'])
            same('glGetVertexAttrib'+getter, 6, 0x8626, 544);
    }
    t.diagnostic(names.length+' generic attribute setters, nine current-value queries each');
    same('glCreateVertexArrays', 1, 512);
    same('glBindVertexArray', 1);
    same('glGenBuffers', 1, 516);
    same('glBindBuffer', GL.ARRAY_BUFFER, 1);
    for (const ctx of [js, rust]) new Uint32Array(ctx.bytes.buffer, 520, 2).set([12, 32]);
    same('glPushClientAttrib', 2);
    const check = ()=>{
        same('glGetVertexAttribPointervARB', 6, 0x8645, 544);
        for (const key of [0x8622, 0x8623, 0x8624, 0x8625, 0x886a, 0x88fe, 0x88fd, 0x874e, 0x82d4,
            0x82d5])
            same('glGetVertexAttribiv', 6, key, 544);
    };
    for (const suffix of ['', 'ARB'])
    {
        same('glVertexAttribPointer'+suffix, 6, 3, GL.FLOAT, 1, 16, 8);
        same('glEnableVertexAttribArray'+suffix, 6);
        same('glVertexAttribDivisor'+suffix, 6, 3);
        check();
        same('glDisableVertexAttribArray'+suffix, 6);
        check();
    }
    same('glVertexAttribIPointer', 6, 3, GL.INT, 20, 32);
    check();
    same('glVertexAttribLPointer', 6, 2, GL.DOUBLE, 24, 16);
    check();
    same('glBindVertexBuffer', 2, 1, 32, 24);
    same('glVertexAttribBinding', 6, 2);
    same('glVertexAttribFormat', 6, 2, GL.FLOAT, 0, 4);
    check();
    same('glBindVertexBuffers', 2, 1, 516, 520, 524);
    same('glVertexBindingDivisor', 2, 9);
    same('glVertexAttribIFormat', 6, 3, GL.SHORT, 2);
    check();
    same('glVertexAttribLFormat', 6, 2, GL.DOUBLE, 8);
    check();
    same('glVertexArrayVertexBuffer', 1, 2, 1, 128, 24);
    same('glVertexArrayAttribIFormat', 1, 6, 2, GL.INT, 8);
    same('glEnableVertexArrayAttrib', 1, 6);
    check();
    same('glVertexArrayAttribLFormat', 1, 6, 2, GL.DOUBLE, 4);
    same('glDisableVertexArrayAttrib', 1, 6);
    check();
    same('glPopClientAttrib');
    check();
});

test('guest instanced, base vertex and indirect entry points match JS returns and errors',
    async t=>{
        const route = t.mock.method(globalThis, 'fetch', async()=>
            new Response(readFileSync(url), { headers: { 'Content-Type': 'application/wasm' } }));
        const { directRoot } = await import('../src/layers/graphics/opengl-core/live/direct.mjs');
        route.mock.restore();
        const js = library(t), rust = library(t, directRoot);
        const ui = GL.UNSIGNED_INT;
        const indirect = 0x8f3f, parameter = 0x80ee;
        function write(at, words){
            for (const ctx of [js,
                rust]) new Uint32Array(ctx.bytes.buffer, at, words.length).set(words);
        }
        const seen = new Set();
        function check(name, ...args){
            const result = js.call(name, ...args);
            assert.equal(rust.call(name, ...args), result, name);
            const err = js.call('glGetError');
            assert.equal(rust.call('glGetError'), err, name+' '+args);
            assert.deepEqual(rust.bytes.slice(512, 584), js.bytes.slice(512, 584), name);
            if (!err)
            {
                seen.add(name);
            }
            return err;
        }
        function ok(name, ...args){ assert.equal(check(name, ...args), 0, name); }
        write(1024, floats(-1, -1, 1, -1, 0, 1, -1, 1, 1, 1, 0, -1));
        write(2048, [0, 1, 2, 3, 4, 5]);
        write(3072, [3, 3, 0, 3, 2048, 2060, 0, 3, 0, 0]);
        write(4096, [3, 2, 0, 0, 3, 1, 3, 1]);
        write(4160, [3, 2, 0, 3, 0, 77, 3, 1, 3, -3, 1]);
        write(4224, [2, 0]);
        ok('glVertexPointer', 2, GL.FLOAT, 0, 1024);
        ok('glEnableClientState', GL.VERTEX_ARRAY);
        ok('glMultiDrawArrays', 4, 3080, 3072, 2);
        ok('glMultiDrawElements', 4, 3072, ui, 3088, 2);
        ok('glMultiDrawElementsBaseVertex', 4, 3072, ui, 3088, 2, 3104);
        for (const suffix of ['', 'ARB'])
        {
            ok('glDrawArraysInstanced'+suffix, 4, 0, 3, 2);
            ok('glDrawElementsInstanced'+suffix, 4, 3, ui, 2048, 2);
        }
        ok('glDrawArraysInstancedBaseInstance', 4, 0, 3, 2, 1);
        ok('glDrawElementsBaseVertex', 4, 3, ui, 2060, -3);
        ok('glDrawRangeElementsBaseVertex', 4, 0, 2, 3, ui, 2048, 3);
        ok('glDrawElementsInstancedBaseVertex', 4, 3, ui, 2048, 2, 3);
        ok('glDrawElementsInstancedBaseInstance', 4, 3, ui, 2048, 2, 1);
        ok('glDrawElementsInstancedBaseVertexBaseInstance', 4, 3, ui, 2060, 2, -3, 1);
        ok('glDrawArraysIndirect', 4, 4096);
        ok('glMultiDrawArraysIndirect', 4, 4096, 2, 0);
        assert.equal(check('glDrawArraysInstanced', 4, -1, 3, 2), GL.INVALID_VALUE);
        assert.equal(check('glDrawElementsInstanced', 4, 3, ui, 2048, -1), GL.INVALID_VALUE);
        assert.equal(check('glDrawElementsInstanced', 4, 3, GL.FLOAT, 2048, 0), GL.INVALID_ENUM);
        assert.equal(check('glMultiDrawElementsBaseVertex', 4, 3072, ui, 3088, -1, 3104),
            GL.INVALID_VALUE);
        assert.equal(check('glDrawRangeElementsBaseVertex', 4, 3, 2, 3, ui, 2048, 0),
            GL.INVALID_VALUE);
        assert.equal(check('glDrawElementsIndirect', 4, ui, 4160), GL.INVALID_OPERATION);
        assert.equal(check('glMultiDrawArraysIndirectCount', 4, 4096, 0, 2, 0),
            GL.INVALID_OPERATION);
        ok('glGenBuffers', 3, 512);
        ok('glBindBuffer', GL.ELEMENT_ARRAY_BUFFER, 1);
        ok('glBufferData', GL.ELEMENT_ARRAY_BUFFER, 24, 2048, GL.STATIC_DRAW);
        ok('glBindBuffer', parameter, 2);
        ok('glBufferData', parameter, 8, 4224, GL.STATIC_DRAW);
        for (const suffix of ['', 'ARB'])
            ok('glMultiDrawArraysIndirectCount'+suffix, 4, 4096, 0, 2, 0);
        ok('glBindBuffer', indirect, 3);
        ok('glBufferData', indirect, 44, 4160, GL.STATIC_DRAW);
        ok('glDrawElementsIndirect', 4, ui, 24);
        ok('glMultiDrawElementsIndirect', 4, ui, 0, 2, 24);
        for (const suffix of ['', 'ARB'])
            ok('glMultiDrawElementsIndirectCount'+suffix, 4, ui, 0, 0, 2, 24);
        assert.equal(check('glMultiDrawElementsIndirect', 4, ui, 0, 2, 6), GL.INVALID_VALUE);
        assert.equal(check('glMultiDrawElementsIndirect', 4, ui, 0, -1, 0), GL.INVALID_VALUE);
        assert.equal(check('glMultiDrawElementsIndirect', 4, ui, 0, 3, 24), GL.INVALID_OPERATION);
        assert.equal(check('glMultiDrawElementsIndirectCount', 4, ui, 0, 2, 1, 0),
            GL.INVALID_VALUE);
        assert.equal(check('glMultiDrawElementsIndirectCount', 4, ui, 0, 8, 1, 0),
            GL.INVALID_OPERATION);
        assert.equal(check('glDrawArraysIndirect', 4, 2), GL.INVALID_VALUE);
        assert.equal(check('glDrawArraysIndirect', 4, 32), GL.INVALID_OPERATION);
        ok('glPrimitiveRestartIndex', 3);
        ok('glGetIntegerv', 0x8f9e, 544);
        ok('glEnable', 0x8f9d);
        ok('glIsEnabled', 0x8f9d);
        ok('glDrawElements', 5, 6, ui, 0);
        ok('glDisable', 0x8f9d);
        const group = js.names.filter(n=>/^gl(Multi)?Draw(Arrays|Elements|RangeElements)/.test(n));
        for (const n of ['glDrawArrays', 'glDrawRangeElements', 'glDrawRangeElementsEXT'])
        {
            if (n==='glDrawArrays')
            {
                ok(n, 4, 0, 3);
            }
            else
            {
                ok(n, 4, 0, 2, 3, ui, 0);
            }
        }
        assert.deepEqual(group.filter(n=>!seen.has(n)), []);
        t.diagnostic(group.length+' array and element draw entry points');
    });

// The normal worker asks its JS model first and serialises the same call for
// the played context. Run that transport in-process so a missing method on
// either side, or a stale query from the model, cannot hide behind a frame.
async function libraries(t, attributes, free = [], deviceOptions){
    const fetch = t.mock.method(globalThis, 'fetch', async request=>{
        assert.equal(request.href, url.href);
        return new Response(readFileSync(url), { headers: { 'Content-Type': 'application/wasm' } });
    });
    const { directRoot } = await import('../src/layers/graphics/opengl-core/live/direct.mjs');
    fetch.mock.restore();
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    return [library(t, undefined, free[0], undefined, attributes,
        { onContext: deviceOptions?.onContext }),
    library(t, directRoot, free[1], undefined, attributes, deviceOptions),
    library(t, rustPlayer, free[2], shared, attributes, deviceOptions)];
}

test('JS, direct and worker GL answer context version, extension names and reset status', async t=>{
    const contexts = await libraries(t, []);
    const replies = contexts.map(({ call, bytes })=>{
        const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength/4);
        const integer = key=>{
            words[128] = 0xdeadbeef;
            call('glGetIntegerv', key, 512);
            return [words[128], call('glGetError')];
        };
        const string = (name, ...args)=>{
            const addr = call(name, ...args);
            return [addr ? utf8.decode(bytes.subarray(addr, bytes.indexOf(0, addr)))
                : null, call('glGetError')];
        };
        const count = integer(GL.NUM_EXTENSIONS);
        return [integer(GL.MAJOR_VERSION), integer(GL.MINOR_VERSION), count,
            integer(GL.CONTEXT_FLAGS), integer(GL.CONTEXT_PROFILE_MASK),
            string('glGetString', GL.SHADING_LANGUAGE_VERSION),
            string('glGetStringi', GL.EXTENSIONS, 0),
            string('glGetStringi', GL.EXTENSIONS, count[0]-1),
            string('glGetStringi', GL.EXTENSIONS, count[0]), string('glGetStringi', GL.VENDOR, 0),
            string('glGetStringi', GL.SPIR_V_EXTENSIONS, 0), call('glGetGraphicsResetStatus'),
            call('glGetGraphicsResetStatusARB'), call('glGetError')];
    });
    assert.ok(replies[0][2][0] > 1 && replies[0][2][0] < 1024);
    assert.deepEqual(replies[1], replies[0], 'direct');
    assert.deepEqual(replies[2], replies[0], 'worker');
});

test('JS, direct and worker GL drain pending operations without swapping', async t=>{
    for (const { call } of await libraries(t))
    {
        call('glClear', GL.COLOR_BUFFER_BIT);
        call('glFlush');
        call('glFinish');
        assert.equal(call('glGetError'), GL.NO_ERROR);
        for (const name of ['glFlush', 'glFinish', 'glGetGraphicsResetStatus'])
        {
            call('glBegin', GL.TRIANGLES);
            call(name);
            call('glEnd');
            assert.equal(call('glGetError'), GL.INVALID_OPERATION, name);
        }
    }
});

test('JS, direct and worker GL agree on transposed matrix operands and typed aliases', async t=>{
    const contexts = await libraries(t);
    for (const type of ['f', 'd', 'fARB', 'dARB'])
    {
        const replies = contexts.map(({ call, bytes })=>{
            const Type = type.startsWith('f') ? Float32Array : Float64Array;
            const source = new Type(bytes.buffer, bytes.byteOffset+1024, 16);
            const target = new Float32Array(bytes.buffer, bytes.byteOffset+2048, 16);
            source.set([1, 0, 0, 3.125, 0, 1, 0, 2, 0, 0, 1, -3, 0, 0, 0, 1]);
            call('glLoadTransposeMatrix'+type, 1024);
            source.set([2, 0, 0, 1, 0, 2, 0, 3, 0, 0, 1, 5, 0, 0, 0, 1]);
            call('glMultTransposeMatrix'+type, 1024);
            call('glGetFloatv', GL.MODELVIEW_MATRIX, 2048);
            return [[...target], call('glGetError')];
        });
        assert.deepEqual(replies[0][0].slice(12), [4.125, 5, 2, 1]);
        assert.deepEqual(replies[1], replies[0], type+' direct');
        assert.deepEqual(replies[2], replies[0], type+' worker');
    }
});

test('JS, direct and worker GL query every known capability', async t=>{
    const contexts = await libraries(t);
    const keys = [...new Set(Object.values(GL))];
    const replies = contexts.map(({ call })=>Object.fromEntries(keys.map(key=>
        [key, [call('glIsEnabled', key), call('glGetError')]])));
    assert.deepEqual(replies[1], replies[0], 'direct');
    assert.deepEqual(replies[2], replies[0], 'worker');
});

test('JS, direct and worker GL tolerate enable probes and isolate texture units', async t=>{
    const contexts = await libraries(t);
    const replies = contexts.map(({ call, bytes })=>{
        const values = [];
        const read = key=>{
            bytes[4096] = 123;
            call('glGetBooleanv', key, 4096);
            values.push([key, bytes[4096], call('glGetError'), call('glIsEnabled', key),
                call('glGetError')]);
        };
        for (const key of [GL.DITHER, GL.AUTO_NORMAL, GL.COLOR_LOGIC_OP, GL.INDEX_LOGIC_OP,
            GL.DEBUG_OUTPUT, GL.DEBUG_OUTPUT_SYNCHRONOUS, GL.VERTEX_PROGRAM_TWO_SIDE_ARB,
            GL.DEPTH_CLAMP, GL.RASTERIZER_DISCARD, GL.TEXTURE_CUBE_MAP_SEAMLESS,
            GL.TEXTURE_1D, GL.TEXTURE_3D, GL.TEXTURE_RECTANGLE, GL.TEXTURE_2D, GL.TEXTURE_CUBE_MAP])
        {
            read(key);
            call('glEnable', key);
            read(key);
            call('glActiveTexture', GL.TEXTURE0+1);
            read(key);
            call('glActiveTexture', GL.TEXTURE0);
            call('glDisable', key);
            read(key);
        }
        for (const key of [GL.VERTEX_ARRAY, GL.PACK_LSB_FIRST, 0xdead])
        {
            call('glEnable', key);
            values.push(call('glGetError'));
            call('glDisable', key);
            values.push(call('glGetError'));
        }
        return values;
    });
    assert.deepEqual(replies[0].slice(-6), Array(6).fill(GL.INVALID_ENUM));
    assert.deepEqual(replies[1], replies[0], 'direct');
    assert.deepEqual(replies[2], replies[0], 'worker');
});

test('JS, direct and worker GL accept rectangle aliases and keep immediate scope', async t=>{
    for (const { call, bytes } of await libraries(t))
    {
        for (const [type, Type] of Object.entries({ f: Float32Array, d: Float64Array,
            i: Int32Array, s: Int16Array }))
        {
            const xy = new Type(bytes.buffer, bytes.byteOffset+2048, 4);
            xy.set([-1, -1, 1, 1]);
            call('glRect'+type+'v', 2048, 2048+2*Type.BYTES_PER_ELEMENT);
            call('glFlush');
            assert.equal(call('glGetError'), GL.NO_ERROR, type);
            call('glBegin', GL.TRIANGLES);
            call('glRect'+type, 0, 0, 0, 0);
            call('glEnd');
            assert.equal(call('glGetError'), GL.INVALID_OPERATION, type);
            assert.equal(call('glGetError'), GL.NO_ERROR, type);
        }
    }
});

test('JS, direct and worker GL filter compatibility extensions for debug core profiles', async t=>{
    const contexts = await libraries(t, [0x2091, 4, 0x2092, 6, 0x9126, 1, 0x2094, 1, 0]);
    const replies = contexts.map(({ call, bytes })=>{
        const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength/4);
        const integer = key=>{
            call('glGetIntegerv', key, 512);
            return words[128];
        };
        const count = integer(GL.NUM_EXTENSIONS);
        const names = [];
        for (let i = 0; i < count; i++)
        {
            const addr = call('glGetStringi', GL.EXTENSIONS, i);
            names.push(utf8.decode(bytes.subarray(addr, bytes.indexOf(0, addr))));
        }
        assert.ok(count && !names.includes('GL_ARB_compatibility'));
        return [integer(GL.CONTEXT_PROFILE_MASK), integer(GL.CONTEXT_FLAGS),
            call('glIsEnabled', GL.DEBUG_OUTPUT), call('glGetError'),
            call('glGetString', GL.EXTENSIONS), call('glGetError'), names];
    });
    assert.deepEqual(replies[0].slice(0, 6), [1, 2, 1, 0, 0, GL.INVALID_ENUM]);
    assert.deepEqual(replies[1], replies[0], 'direct');
    assert.deepEqual(replies[2], replies[0], 'worker');
});


function compareGuests(contexts, out, returnResult = false){
    const [js, ...paths] = contexts;
    return (name, ...args)=>{
        for (const lib of contexts)
        {
            lib.bytes.fill(0xcc, out, out+128);
        }
        const result = js.call(name, ...args);
        const error = js.call('glGetError');
        for (const lib of paths)
        {
            const where = name + (lib.worker ? ' worker ' : ' direct ') + args.join(',');
            assert.equal(lib.call(name, ...args), result, where);
            assert.deepEqual(lib.bytes.slice(out, out+128), js.bytes.slice(out, out+128), where);
            assert.equal(lib.call('glGetError'), error, where);
        }
        return returnResult ? result
            : new DataView(js.bytes.buffer, js.bytes.byteOffset).getUint32(out, true);
    };
}

test('JS, direct and worker GL specialize shared SPIR-V entries and draw', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    const vs = call('glCreateShader', GL.VERTEX_SHADER);
    const fs = call('glCreateShader', GL.FRAGMENT_SHADER);
    const p = call('glCreateProgram');
    const compiled = id=>query('glGetShaderiv', id, GL.COMPILE_STATUS, out);
    const upload = (ids, data, swap = false)=>{
        for (const { bytes } of contexts)
        {
            const view = new DataView(bytes.buffer, bytes.byteOffset);
            ids.forEach((id, i)=>view.setUint32(4096+4*i, id, true));
            const input = new DataView(data.buffer, data.byteOffset);
            for (let i = 0; i < data.length; i += 4)
            {
                view.setUint32(8193+i, input.getUint32(i, true), !swap);
            }
        }
        call('glShaderBinary', ids.length, 4096, GL.SHADER_BINARY_FORMAT_SPIR_V, 8193, data.length);
    };
    for (const { bytes } of contexts)
    {
        bytes.set(new TextEncoder().encode('vs\0fs\0main\0_l3\0'), 4200);
        new Uint32Array(bytes.buffer, bytes.byteOffset+4300, 5).set([10, 9, 9, ...floats(.5, .75)]);
    }
    const specialize = (id, name, count = 0, at = 4304, method = 'glSpecializeShader')=>
        call(method, id, name, count, at, 4312);
    specialize(99, 4200);
    specialize(p, 4200);
    specialize(vs, 4200);
    upload([vs, fs], spirvFixture('twoEntries'), true);
    specialize(vs, 4206);
    specialize(vs, 4203);
    specialize(vs, 4200, 1, 4300);
    assert.equal(compiled(vs), 0);
    specialize(vs, 4200);
    specialize(vs, 4200);
    specialize(fs, 4203, 2, 4304, 'glSpecializeShaderARB');
    for (const id of [vs, fs])
    {
        assert.equal(compiled(id), 1);
        assert.equal(query('glGetShaderiv', id, GL.SHADER_SOURCE_LENGTH, out), 0);
        call('glAttachShader', p, id);
    }
    const link = ()=>{
        call('glLinkProgram', p);
        assert.equal(query('glGetProgramiv', p, GL.LINK_STATUS, out), 1);
    };
    link();
    call('glUseProgram', p);
    call('glDrawArrays', GL.TRIANGLES, 0, 3);
    call('glFinish');
    for (const { fake } of contexts.slice(1))
    {
        assert.equal(fake.count('draw'), 1);
        assert.ok(fake.of('createShaderModule')[0].descriptor.code
            .includes('0.75f'));
    }
    upload([fs], spirvFixture('refuse_push'));
    for (let i = 0; i < 2; i++)
    {
        specialize(fs, 4206);
        assert.equal(compiled(fs), 0);
        call('glGetShaderInfoLog', fs, 100, out, out+4);
    }
    // Fragment output at location zero receives a vec4 default uniform at location 3.
    const words = new Uint32Array([0x07230203, 0x10000, 0, 12, 0,
        0x20011, 1, 0x3000e, 0, 1, 0x6000f, 4, 9, 0x6e69616d, 0, 8, 0x30010, 9, 8,
        0x40047, 7, 30, 3, 0x40047, 8, 30, 0,
        0x20013, 1, 0x30021, 2, 1, 0x30016, 3, 32, 0x40017, 4, 3, 4,
        0x40020, 5, 0, 4, 0x40020, 6, 3, 4, 0x4003b, 5, 7, 0, 0x4003b, 6, 8, 3,
        0x50036, 1, 9, 0, 2, 0x200f8, 10, 0x4003d, 4, 11, 7, 0x3003e, 8, 11, 0x100fd, 0x10038]);
    upload([fs], new Uint8Array(words.buffer));
    specialize(fs, 4206);
    assert.equal(compiled(fs), 1);
    link();
    call('glUseProgram', 0);
    const location = call('glGetUniformLocation', p, 4211);
    assert.ok(location >= 0);
    for (const { bytes } of contexts)
    {
        new Float32Array(bytes.buffer, bytes.byteOffset+4400, 4).set([.125, .25, .5, 1]);
    }
    call('glProgramUniform4fv', p, location, 1, 4400);
    call('glGetUniformfv', p, location, out);
    for (const { bytes } of contexts)
    {
        assert.deepEqual([...new Float32Array(bytes.buffer, bytes.byteOffset+out, 4)],
            [.125, .25, .5, 1]);
    }
});

test('JS, direct and worker GL associate SPIR-V atomically and restore source shaders', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    const a = call('glCreateShader', GL.VERTEX_SHADER);
    const b = call('glCreateShader', GL.FRAGMENT_SHADER);
    const program = call('glCreateProgram');
    const status = (id, key)=>query('glGetShaderiv', id, key, out);
    const source = 'void main(){gl_Position=vec4(0.0);}';
    for (const { bytes } of contexts)
    {
        new DataView(bytes.buffer, bytes.byteOffset).setUint32(4096, 4200, true);
        bytes.set(new TextEncoder().encode(source+'\0'), 4200);
    }
    call('glShaderSource', a, 1, 4096, 0);
    call('glCompileShader', a);
    call('glAttachShader', program, a);
    call('glAttachShader', program, b);
    assert.equal(status(a, GL.COMPILE_STATUS), 1);
    assert.equal(status(a, GL.SPIR_V_BINARY), 0);
    assert.equal(query('glGetIntegerv', GL.NUM_SHADER_BINARY_FORMATS, out), 1);
    const format = GL.SHADER_BINARY_FORMAT_SPIR_V;
    assert.equal(query('glGetIntegerv', GL.SHADER_BINARY_FORMATS, out), format);
    const header = [0x07230203, 0x10000, 0, 5, 0];
    const body = [0x50036, 1, 2, 0, 3, 0x200f8, 4, 0x100fd, 0x10038];
    const upload = (ids, ops, little = true)=>{
        for (const { bytes } of contexts)
        {
            const data = new DataView(bytes.buffer, bytes.byteOffset);
            ids.forEach((id, i)=>data.setUint32(0x1800+i*4, id, true));
            [...header, ...ops].forEach((word, i)=>data.setUint32(0x1ffb+i*4, word, little));
        }
        call('glShaderBinary', ids.length, 0x1800, format, 0x1ffb, 4*(header.length+ops.length));
    };
    call('glCompileShader', b);
    upload([a, program], body);
    upload([a, 99], body);
    for (const ops of [[0], [0x20001], [0x10036], [0x10037], [0x10038], [0x100f8],
        [0x10036, 0x10036, 0x10038], [0x10036, 0x100fd, 0x10038]])
    {
        upload([a], ops);
    }
    call('glShaderBinary', 1, 0x1800, format, 0x1fff, 20); // Wrong magic.
    call('glShaderBinary', 1, 0x1800, format, 0, 20);
    call('glShaderBinary', 1, 0x1800, format, 0x1ffb, 21);
    call('glShaderBinary', 1, 0x1800, 0xdead, 0, 20);
    call('glShaderBinary', 1, 0x1800, format, 0, -1);
    assert.equal(status(a, GL.COMPILE_STATUS), 1);
    assert.equal(status(a, GL.SHADER_SOURCE_LENGTH), source.length+1);
    upload([a, b, a], body, false);
    for (const id of [a, b])
    {
        assert.equal(status(id, GL.SPIR_V_BINARY), 1);
        assert.equal(status(id, GL.COMPILE_STATUS), 0);
        assert.equal(status(id, GL.SHADER_SOURCE_LENGTH), 0);
        assert.equal(status(id, GL.INFO_LOG_LENGTH), 0);
        call('glGetShaderSource', id, 100, out, out+4);
        call('glCompileShader', id);
    }
    call('glLinkProgram', program);
    call('glGetProgramInfoLog', program, 100, out, out+4);
    upload([b], body);
    upload([b], [0]);
    call('glShaderSource', a, 1, 4096, 0);
    assert.equal(status(a, GL.SPIR_V_BINARY), 0);
    assert.equal(status(b, GL.SPIR_V_BINARY), 1);
    call('glCompileShader', a);
    assert.equal(status(a, GL.COMPILE_STATUS), 1);
    call('glLinkProgram', program);
    call('glGetProgramInfoLog', program, 100, out, out+4);
    call('glDeleteShader', b);
    assert.equal(status(b, GL.SPIR_V_BINARY), 1);
    call('glDeleteProgram', program);
    call('glDeleteShader', a);
});

test('uniform block members and binding points match JS in direct and worker GL', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    const p = call('glCreateProgram');
    const info = key=>query('glGetProgramiv', p, key, out);
    const ask = (index, key)=>query('glGetActiveUniformBlockiv', p, index, key, out);
    const string = text=>{
        for (const { bytes } of contexts) bytes.set(new TextEncoder().encode(text+'\0'), 4200);
        return 4200;
    };
    const index = name=>call('glGetUniformBlockIndex', p, string(name));
    assert.equal(info(GL.ACTIVE_UNIFORM_BLOCKS), 0);
    assert.equal(ask(0, GL.UNIFORM_BLOCK_BINDING), 0xcccccccc);
    const common =
        'layout(std140, binding=3) uniform Lights { vec4 colors[2]; int count; } lamps[2];';
    for (const [type, source] of [
        [GL.VERTEX_SHADER, `#version 420
            ${common}
            layout(std140) uniform Frame { mat4 view; vec3 eye; float time; } frame;
            layout(packed) uniform Ignored { float unused; };
            in vec4 pos;
            void main(){ gl_Position=frame.view*pos*frame.time+lamps[1].colors[0]; }`],
        [GL.FRAGMENT_SHADER, `#version 420
            ${common}
            uniform float factor;
            out vec4 c;
            void main(){ c=lamps[0].colors[1]*factor; }`],
    ])
    {
        const shader = call('glCreateShader', type);
        for (const { bytes } of contexts)
        {
            new DataView(bytes.buffer, bytes.byteOffset).setUint32(4096, 4200, true);
        }
        string(source);
        call('glShaderSource', shader, 1, 4096, 0);
        call('glCompileShader', shader);
        assert.equal(query('glGetShaderiv', shader, GL.COMPILE_STATUS, out), 1);
        call('glAttachShader', p, shader);
    }
    call('glLinkProgram', p);
    assert.equal(info(GL.LINK_STATUS), 1);
    assert.equal(info(GL.ACTIVE_UNIFORM_BLOCKS), 3);
    assert.equal(info(GL.ACTIVE_UNIFORM_BLOCK_MAX_NAME_LENGTH), 10);
    assert.equal(info(GL.ACTIVE_UNIFORMS), 6);
    const lights = index('Lights');
    const frame = index('Frame');
    assert.equal(index('Lights[0]'), lights);
    assert.equal(index('Lights[1]'), lights+1);
    assert.equal(index('lamps'), index('Ignored'));
    for (const k of [frame, lights, lights+1])
    {
        query('glGetActiveUniformBlockName', p, k, 32, out, out+4);
        query('glGetActiveUniformBlockName', p, k, 4, out, out+4);
        for (const key of [GL.UNIFORM_BLOCK_NAME_LENGTH, GL.UNIFORM_BLOCK_ACTIVE_UNIFORMS,
            GL.UNIFORM_BLOCK_ACTIVE_UNIFORM_INDICES, GL.UNIFORM_BLOCK_REFERENCED_BY_VERTEX_SHADER,
            GL.UNIFORM_BLOCK_REFERENCED_BY_FRAGMENT_SHADER,
            GL.UNIFORM_BLOCK_REFERENCED_BY_GEOMETRY_SHADER,
            GL.UNIFORM_BLOCK_REFERENCED_BY_COMPUTE_SHADER, 0x84f0, 0x84f1])
        {
            ask(k, key);
        }
    }
    assert.equal(ask(frame, GL.UNIFORM_BLOCK_DATA_SIZE), 80);
    assert.equal(ask(lights, GL.UNIFORM_BLOCK_DATA_SIZE), 48);
    assert.equal(ask(lights+1, GL.UNIFORM_BLOCK_BINDING), 4);
    call('glUniformBlockBinding', p, lights+1, 23);
    call('glUniformBlockBinding', p, lights+1, 24);
    call('glUniformBlockBinding', p, 3, 0);
    assert.equal(ask(lights+1, GL.UNIFORM_BLOCK_BINDING), 23);
    assert.equal(ask(lights, GL.UNIFORM_BLOCK_BINDING), 3);
    assert.equal(ask(frame, GL.UNIFORM_BLOCK_INDEX), 0xcccccccc);
    assert.equal(ask(3, 0), 0xcccccccc);
    for (let i = 0; i<6; i++) query('glGetActiveUniform', p, i, 48, out, out+4, out+8, out+12);
    for (const { bytes } of contexts)
    {
        new Uint32Array(bytes.buffer, bytes.byteOffset+4096, 6).set([0, 1, 2, 3, 4, 5]);
    }
    for (const key of [GL.UNIFORM_BLOCK_INDEX, GL.UNIFORM_OFFSET, GL.UNIFORM_ARRAY_STRIDE,
        GL.UNIFORM_MATRIX_STRIDE, GL.UNIFORM_IS_ROW_MAJOR])
    {
        query('glGetActiveUniformsiv', p, 6, 4096, key, out);
    }
    call('glGetUniformLocation', p, string('Frame.view'));
    const bad = call('glCreateShader', GL.VERTEX_SHADER);
    call('glAttachShader', p, bad);
    call('glLinkProgram', p);
    assert.equal(info(GL.LINK_STATUS), 0);
    assert.equal(index('Frame') >>> 0, GL.INVALID_INDEX);
    assert.equal(ask(lights+1, GL.UNIFORM_BLOCK_BINDING), 23);
    call('glDetachShader', p, bad);
    call('glLinkProgram', p);
    assert.equal(ask(lights+1, GL.UNIFORM_BLOCK_BINDING), 4);
});

test('active attributes include conventional vertex inputs in JS, direct and worker GL', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 0x3000;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    const p = call('glCreateProgram');
    const shader = call('glCreateShader', GL.VERTEX_SHADER);
    const info = key=>query('glGetProgramiv', p, key, out);
    const active =
        (index, size)=>query('glGetActiveAttrib', p, index, size, out, out+4, out+8, out+12);
    assert.equal(info(GL.ACTIVE_ATTRIBUTES), 0);
    assert.equal(info(GL.ACTIVE_ATTRIBUTE_MAX_LENGTH), 0);
    assert.equal(active(0, 32), 0xcccccccc);
    for (const { bytes } of contexts)
    {
        new DataView(bytes.buffer, bytes.byteOffset).setUint32(4096, 4200, true);
        bytes.set(new TextEncoder().encode('attribute vec4 offset, unused; attribute float'
            + ' scale;'
            +'void main(){gl_Position=gl_MultiTexCoord7+offset+gl_Color*scale+gl_Vertex'
            +'+gl_MultiTexCoord0+gl_Color;}\0'), 4200);
        bytes.set(new TextEncoder().encode('scale\0'), 4500);
        bytes.set(new TextEncoder().encode('gl_Vertex\0'), 4600);
    }
    call('glShaderSource', shader, 1, 4096, 0);
    call('glCompileShader', shader);
    call('glAttachShader', p, shader);
    call('glBindAttribLocation', p, 5, 4500);
    call('glLinkProgram', p);
    assert.equal(info(GL.LINK_STATUS), 1);
    const names =
        ['scale', 'offset', 'gl_Vertex', 'gl_Color', 'gl_MultiTexCoord0', 'gl_MultiTexCoord7'];
    assert.equal(info(GL.ACTIVE_ATTRIBUTES), names.length);
    assert.equal(info(GL.ACTIVE_ATTRIBUTE_MAX_LENGTH), names.at(-1).length+1);
    for (const [k, name] of names.entries()) assert.equal(active(k, 32), name.length);
    for (const size of [0, 1, 5]) active(5, size);
    assert.equal(active(names.length, 32), 0xcccccccc);
    assert.equal(call('glGetAttribLocation', p, 4600), -1);
    call('glGetActiveAttribARB', p, 3, 32, 0, 0, 0, out);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.equal(played.glGetProgramiv(p, GL.ACTIVE_ATTRIBUTES)[0], names.length);
    for (const [k, name] of names.entries())
    {
        assert.deepEqual(played.glGetActiveAttrib(p, k),
            { name, size: 1, type: k === 0 ? GL.FLOAT : GL.FLOAT_VEC4 });
    }
    assert.equal(played.glGetError(), GL.NO_ERROR);
});

test('glCreateShaderProgramv compiles source strings and releases its shader in JS, direct'
    + ' and worker GL', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 0x3000;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    const create = (type, count)=>call('glCreateShaderProgramv', type, count, 4096);
    const info = (id, key)=>query('glGetProgramiv', id, key, out);
    for (const { bytes } of contexts)
    {
        const view = new DataView(bytes.buffer, bytes.byteOffset);
        view.setUint32(4096, 4200, true);
        view.setUint32(4100, 4300, true);
        view.setUint32(4104, 4400, true);
        bytes.set(new TextEncoder().encode('uniform vec4 tint; void ma\0'), 4200);
        bytes.set(new TextEncoder().encode('in(){gl_FragColor=tint;}\0'), 4300);
        bytes.set(new TextEncoder().encode('void main(){gl_Position=gl_Vertex;}\0'), 4400);
        bytes.set(new TextEncoder().encode('tint\0'), 4500);
    }
    assert.equal(create(GL.FRAGMENT_SHADER, -1), 0);
    assert.equal(create(GL.FLOAT, 1), 0);
    const fragment = create(GL.FRAGMENT_SHADER, 2);
    assert.equal(fragment, 2);
    assert.equal(call('glIsShader', 1), 0);
    assert.equal(info(fragment, GL.PROGRAM_SEPARABLE), 1);
    assert.equal(info(fragment, GL.LINK_STATUS), 1);
    assert.equal(info(fragment, GL.ATTACHED_SHADERS), 0);
    assert.equal(info(fragment, GL.INFO_LOG_LENGTH), 0);
    assert.equal(call('glGetUniformLocation', fragment, 4500), 0);
    const vertex = call('glCreateShaderProgramv', GL.VERTEX_SHADER, 1, 4104);
    assert.equal(info(vertex, GL.LINK_STATUS), 1);
    assert.equal(query('glGetAttachedShaders', vertex, 1, out, out+4), 0);
    const empty = create(GL.VERTEX_SHADER, 0);
    assert.equal(info(empty, GL.LINK_STATUS), 0);
    const broken = create(GL.FRAGMENT_SHADER, 1);
    assert.equal(info(broken, GL.PROGRAM_SEPARABLE), 1);
    assert.equal(info(broken, GL.LINK_STATUS), 0);
    assert.equal(info(broken, GL.ATTACHED_SHADERS), 0);
    assert.equal(query('glGetProgramInfoLog', broken, 6, out, out+4), 5);
    const reused = call('glCreateShader', GL.FRAGMENT_SHADER);
    assert.equal(reused, 1);
    assert.equal(query('glGetShaderiv', reused, GL.SHADER_SOURCE_LENGTH, out), 0);
    call('glShaderSource', reused, 1, 4096, 0);
    call('glCompileShader', reused);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    // Diagnostic wording varies by compiler. Each program must retain its full shader log.
    for (const { call: ask, bytes } of contexts)
    {
        const log = (name, id)=>{
            ask(name, id, 512, out, out+4);
            const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(out, true);
            assert.ok(size > 5 && size < 511);
            return bytes.slice(out+4, out+5+size);
        };
        assert.deepEqual(log('glGetProgramInfoLog', broken), log('glGetShaderInfoLog', reused));
    }
    assert.equal(played.glGetProgramiv(fragment, GL.LINK_STATUS)[0], 1);
    assert.deepEqual(played.glGetAttachedShaders(vertex), []);
    assert.match(played.glGetProgramInfoLog(broken), /^ERROR/);
    assert.equal(played.glGetError(), GL.NO_ERROR);
});

test('program pipeline names, binding and reuse match JS in direct and worker GL', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 0x3000;
    const list = 0x3800;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    const binding = ()=>query('glGetIntegerv', GL.PROGRAM_PIPELINE_BINDING, out);
    const is = id=>call('glIsProgramPipeline', id);
    assert.equal(binding(), 0);
    call('glBindProgramPipeline', 0);
    call('glBindProgramPipeline', 1);
    query('glGenProgramPipelines', -1, out);
    query('glCreateProgramPipelines', -1, out);
    query('glGenProgramPipelines', 0, out);
    assert.equal(query('glGenProgramPipelines', 2, out), 1);
    assert.equal(query('glCreateProgramPipelines', 2, out), 3);
    assert.equal(call('glCreateProgram'), 1);
    assert.deepEqual([0, 1, 2, 3, 4, 5].map(is), [0, 0, 0, 1, 1, 0]);
    call('glBindProgramPipeline', 2);
    assert.equal(is(2), 1);
    call('glBindProgramPipeline', 0xffffffff);
    assert.equal(binding(), 2);
    assert.equal(query('glGetIntegerv', GL.CURRENT_PROGRAM, out), 0);
    call('glBindProgramPipeline', 0);
    assert.equal(binding(), 0);
    assert.equal(is(2), 1);
    call('glBindProgramPipeline', 3);
    for (const { bytes } of contexts)
    {
        new Uint32Array(bytes.buffer, bytes.byteOffset+list, 5).set([0, 1, 3, 3, 0xffffffff]);
    }
    call('glDeleteProgramPipelines', 5, list);
    assert.equal(binding(), 0);
    assert.deepEqual([1, 2, 3, 4].map(is), [0, 1, 0, 1]);
    call('glBindProgramPipeline', 3);
    assert.equal(query('glGenProgramPipelines', 2, out), 1);
    call('glBindProgramPipeline', 3);
    assert.equal(binding(), 3);
    call('glBegin', GL.TRIANGLES);
    call('glBindProgramPipeline', 0);
    call('glDeleteProgramPipelines', 5, list);
    call('glCreateProgramPipelines', 1, out);
    is(3);
    call('glEnd');
    assert.equal(binding(), 3);
    assert.equal(query('glGenProgramPipelines', 1, out), 5);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.deepEqual([1, 2, 3, 4].map(id=>played.glIsProgramPipeline(id)), [0, 1, 1, 1]);
    assert.equal(played.glGetIntegerv(GL.PROGRAM_PIPELINE_BINDING)[0], 3);
    assert.equal(played.genProgramPipelines(1, false)[0], 6);
});

test('JS, direct and worker GL validate named pipelines and return their info logs', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 0x3000;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    const info = key=>query('glGetProgramPipelineiv', 1, key, out);
    const log = (id, size = 120)=>query('glGetProgramPipelineInfoLog', id, size, out, out+4);
    const validate = id=>call('glValidateProgramPipeline', id);
    for (const { bytes } of contexts)
    {
        new Uint32Array(bytes.buffer, bytes.byteOffset+4096, 3).set([4200, 4400, 1]);
        bytes.set(new TextEncoder().encode(
            'uniform float tint; void main(){gl_Position=vec4(tint);}\0'), 4200);
        bytes.set(new TextEncoder().encode(
            'uniform vec4 tint; void main(){gl_FragColor=tint;}\0'), 4400);
    }
    const v = call('glCreateShaderProgramv', GL.VERTEX_SHADER, 1, 4096);
    const f = call('glCreateShaderProgramv', GL.FRAGMENT_SHADER, 1, 4100);
    assert.equal(query('glGenProgramPipelines', 2, out), 1);
    call('glBindProgramPipeline', 2);
    validate(0);
    log(999);
    call('glBegin', GL.TRIANGLES);
    validate(1);
    log(1);
    call('glEnd');
    assert.equal(call('glIsProgramPipeline', 1), 0);
    assert.equal(log(1), 0);
    assert.equal(call('glIsProgramPipeline', 1), 1);
    validate(1);
    assert.equal(info(GL.VALIDATE_STATUS), 0);
    assert.equal(info(GL.INFO_LOG_LENGTH), 'ERROR: the pipeline has no stage\n'.length+1);
    for (const size of [0, 1, 9, 120]) log(1, size);
    call('glUseProgramStages', 1, 1, v);
    assert.ok(log(1) > 0);
    validate(1);
    assert.equal(info(GL.VALIDATE_STATUS), 1);
    assert.equal(info(GL.INFO_LOG_LENGTH), 0);
    assert.equal(log(1), 0);
    call('glUseProgramStages', 1, 1, v);
    assert.equal(info(GL.VALIDATE_STATUS), 0);
    validate(1);
    assert.equal(info(GL.VALIDATE_STATUS), 1);
    call('glUseProgramStages', 1, 2, f);
    validate(1);
    assert.equal(info(GL.VALIDATE_STATUS), 0);
    const message = "ERROR: uniform 'tint' has a different type in the two shaders\n";
    assert.equal(info(GL.INFO_LOG_LENGTH), message.length+1);
    assert.equal(log(1), message.length);
    assert.equal(query('glGetIntegerv', GL.PROGRAM_PIPELINE_BINDING, out), 2);
    assert.equal(log(2), 0);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.equal(played.glGetProgramPipelineInfoLog(1), message);
    call('glDeleteProgramPipelines', 1, 4104);
    assert.equal(query('glGenProgramPipelines', 1, out), 1);
    assert.equal(log(1), 0);
    assert.equal(info(GL.VALIDATE_STATUS), 0);
});

test('glUseProgramStages selects separable stages for JS, direct and worker draws', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 0x3000;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    const use = (mask, program, id = 1)=>call('glUseProgramStages', id, mask, program);
    const stage = key=>query('glGetProgramPipelineiv', 1, key, out);
    for (const { bytes } of contexts)
    {
        new Uint32Array(bytes.buffer, bytes.byteOffset+4096, 3).set([4200, 4400, 1]);
        bytes.set(new TextEncoder().encode(
            'attribute vec4 pos; uniform float scale; void main(){gl_Position=pos*scale;}\0'),
        4200);
        bytes.set(new TextEncoder().encode(
            'uniform float tint; void main(){gl_FragColor=vec4(tint);}\0'), 4400);
        new Float32Array(bytes.buffer, bytes.byteOffset+9000, 12).set([
            -1, -1, 0, 1, 1, -1, 0, 1, 0, 1, 0, 1]);
    }
    const v = call('glCreateShaderProgramv', GL.VERTEX_SHADER, 1, 4096);
    const f = call('glCreateShaderProgramv', GL.FRAGMENT_SHADER, 1, 4100);
    const shader = call('glCreateShader', GL.VERTEX_SHADER);
    const ordinary = call('glCreateProgram');
    assert.equal(query('glGenProgramPipelines', 2, out), 1);
    use(1, ordinary);
    use(1, shader);
    use(1, 999);
    use(0x40, v);
    use(1, v, 0);
    call('glShaderSource', shader, 1, 4096, 0);
    call('glCompileShader', shader);
    call('glAttachShader', ordinary, shader);
    call('glLinkProgram', ordinary);
    use(1, ordinary);
    assert.equal(call('glIsProgramPipeline', 1), 0);
    use(0, v, 2);
    assert.equal(call('glIsProgramPipeline', 2), 1);
    use(0x3f, v);
    assert.equal(stage(GL.VERTEX_SHADER), v);
    assert.equal(stage(GL.FRAGMENT_SHADER), 0);
    use(0xffffffff, f);
    assert.equal(stage(GL.VERTEX_SHADER), 0);
    assert.equal(stage(GL.FRAGMENT_SHADER), f);
    use(2, 0);
    assert.equal(stage(GL.FRAGMENT_SHADER), 0);
    use(1, v);
    use(2, f);
    use(0x41, 0);
    assert.equal(stage(GL.VERTEX_SHADER), v);
    assert.equal(stage(GL.ACTIVE_PROGRAM), 0);
    call('glBindProgramPipeline', 1);
    assert.equal(query('glGetIntegerv', GL.CURRENT_PROGRAM, out), 0);
    call('glBindBuffer', GL.ARRAY_BUFFER, 1);
    call('glBufferData', GL.ARRAY_BUFFER, 48, 9000, GL.STATIC_DRAW);
    call('glVertexAttribPointer', 0, 4, GL.FLOAT, 0, 16, 0);
    call('glEnableVertexAttribArray', 0);
    call('glActiveShaderProgram', 1, v);
    call('glUniform1f', 0, ...floats(0.625));
    call('glActiveShaderProgram', 1, f);
    for (const tint of [0.375, 0.875])
    {
        call('glUniform1f', 0, ...floats(tint));
        call('glDrawArrays', GL.TRIANGLES, 0, 3);
    }
    call('glDeleteProgram', v);
    assert.equal(stage(GL.VERTEX_SHADER), v);
    t.mock.method(globalThis, 'fetch', async path=>{
        assert.equal(path, '/rust-status');
        return new Response();
    });
    for (const { call: ask, fake } of contexts.slice(1))
    {
        await ask('wglSwapBuffers', 0x900d);
        assert.deepEqual(fake.errors, []);
        assert.equal(fake.count('draw'), 2);
        const uploads = fake.of('writeBuffer').map(({ bytes })=>
            new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength/4));
        for (const tint of [0.375, 0.875])
        {
            assert.ok(uploads.some(data=>data.includes(0.625) && data.includes(tint)));
        }
    }
    assert.deepEqual(played.glGetProgramPipelineiv(1, GL.VERTEX_SHADER), [v]);
    assert.deepEqual(played.glGetProgramPipelineiv(1, GL.FRAGMENT_SHADER), [f]);
    call('glDeleteProgramPipelines', 1, 4104);
    assert.equal(query('glGenProgramPipelines', 1, out), 1);
    assert.equal(stage(GL.VERTEX_SHADER), 0);
    assert.equal(stage(GL.FRAGMENT_SHADER), 0);
});

test('active pipeline programs route uniform writes in JS, direct and worker GL', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 0x3000;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    const active = (id, key = GL.ACTIVE_PROGRAM)=>query('glGetProgramPipelineiv', id, key, out);
    const select = (id, program)=>call('glActiveShaderProgram', id, program);
    const shader = call('glCreateShader', GL.VERTEX_SHADER);
    const a = call('glCreateProgram');
    const b = call('glCreateProgram');
    for (const { bytes } of contexts)
    {
        const view = new DataView(bytes.buffer, bytes.byteOffset);
        view.setUint32(4096, 4200, true);
        view.setUint32(4100, 1, true);
        bytes.set(new TextEncoder().encode(
            'uniform float scale; void main(){gl_Position=gl_Vertex*scale;}\0'), 4200);
        bytes.set(new TextEncoder().encode('scale\0'), 4400);
    }
    assert.equal(query('glGenProgramPipelines', 3, out), 1);
    select(1, a); // Unlinked programs do not instantiate a reserved pipeline.
    select(1, shader);
    select(1, 999);
    assert.equal(call('glIsProgramPipeline', 1), 0);
    assert.equal(active(0), 0xcccccccc);
    assert.equal(active(3, GL.FLOAT), 0xcccccccc);
    assert.equal(call('glIsProgramPipeline', 3), 1);
    for (const key of [GL.VERTEX_SHADER, GL.GEOMETRY_SHADER, GL.FRAGMENT_SHADER,
        GL.VALIDATE_STATUS, GL.INFO_LOG_LENGTH, GL.ACTIVE_PROGRAM])
    {
        assert.equal(active(3, key), 0);
    }
    call('glShaderSource', shader, 1, 4096, 0);
    call('glCompileShader', shader);
    for (const program of [a, b])
    {
        call('glAttachShader', program, shader);
        call('glLinkProgram', program);
        assert.equal(query('glGetProgramiv', program, GL.LINK_STATUS, out), 1);
    }
    const loc = call('glGetUniformLocation', a, 4400);
    assert.ok(loc >= 0);
    const set = value=>call('glUniform1f', loc, ...floats(value));
    const check = (program, value)=>
        assert.equal(query('glGetUniformfv', program, loc, out), floats(value)[0]);
    select(0, a);
    select(1, a);
    select(2, a);
    assert.equal(active(1), a);
    assert.equal(query('glGetIntegerv', GL.PROGRAM_PIPELINE_BINDING, out), 0);
    set(1);
    check(a, 0);
    call('glBindProgramPipeline', 1);
    assert.equal(query('glGetIntegerv', GL.CURRENT_PROGRAM, out), 0);
    set(2);
    check(a, 2);
    call('glLinkProgram', a);
    check(a, 0);
    call('glBindProgramPipeline', 2);
    set(3);
    check(a, 3);
    call('glUseProgram', b);
    set(4);
    check(b, 4);
    call('glUseProgram', 0);
    call('glProgramUniform1f', b, loc, ...floats(5));
    check(b, 5);
    check(a, 3);
    call('glBegin', GL.POINTS);
    select(2, b);
    assert.equal(active(2), 0xcccccccc);
    call('glEnd');
    assert.equal(active(2), a);
    call('glDeleteProgram', a);
    assert.equal(call('glIsProgram', a), 0);
    assert.equal(active(2), a);
    // Reusing the name must not redirect either pipeline to the new store.
    assert.equal(call('glCreateProgram'), a);
    call('glAttachShader', a, shader);
    call('glLinkProgram', a);
    set(6);
    check(a, 0);
    select(2, a);
    set(7);
    check(a, 7);
    select(2, 0);
    set(0);
    check(a, 7);
    call('glDeleteProgramPipelines', 1, 4100);
    assert.equal(query('glGenProgramPipelines', 1, out), 1);
    assert.equal(active(1), 0);
    select(2, b);
    set(8);
    check(b, 8);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.deepEqual(played.glGetProgramPipelineiv(2, GL.ACTIVE_PROGRAM), [b]);
    assert.equal(played.getUniform(b, loc).values[0], 8);
    played.uniform(loc, 1, [9], 'f', 1);
    assert.equal(played.getUniform(b, loc).values[0], 9);
    assert.equal(played.glGetError(), GL.NO_ERROR);
});

test('pipeline names are given again, and go on past those in use', async t=>{
    const { gl } = await glslPair(t);
    const names = gl.genProgramPipelines(4095, false);
    assert.equal(names.at(-1), 4095);
    gl.glBindProgramPipeline(4095);
    gl.glDeleteProgramPipelines([1, 4094]);
    assert.deepEqual([...gl.genProgramPipelines(3, true)], [1, 4094, 4096]);
    assert.equal(gl.glGetIntegerv(GL.PROGRAM_PIPELINE_BINDING)[0], 4095);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
});

test('guest uniform indices, properties and truncated names match JS in direct and worker GL',
    async t=>{
        let played;
        const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
        const out = 0x3000;
        const call = compareGuests(contexts, out, true);
        const query = compareGuests(contexts, out);
        const program = call('glCreateProgram');
        const shader = call('glCreateShader', GL.FRAGMENT_SHADER);
        const names = ['tint', 'a', 'a[0]', 'a[2]', 'unknown', 'tint[0]'];
        for (const { bytes } of contexts)
        {
            const put = (at, text)=>{
                bytes.set(new TextEncoder().encode(text+'\0'), at);
                return at;
            };
            const words = new Uint32Array(bytes.buffer, bytes.byteOffset, 2048);
            words[4096/4] = put(4200, 'uniform float a[3]; uniform vec4 tint;'
            +'void main(){gl_FragColor=tint*a[2];}');
            words.set(names.map((name, i)=>put(4600+i*32, name)), 4400/4);
            words.set([1, 0, 1, GL.INVALID_INDEX], 4500/4);
        }
        assert.equal(query('glGetUniformIndices', program, names.length, 4400, out),
            GL.INVALID_INDEX);
        call('glGetActiveUniformName', program, 0, 16, out, out+4);
        call('glShaderSource', shader, 1, 4096, 0);
        call('glCompileShader', shader);
        call('glAttachShader', program, shader);
        call('glLinkProgram', program);
        assert.equal(query('glGetProgramiv', program, GL.LINK_STATUS, out), 1);
        assert.equal(query('glGetUniformIndices', program, names.length, 4400, out), 1);
        // Recorded queries can be answered by the JS model. Check the Rust player too.
        await contexts[2].call('wglSwapBuffers', 0x900d);
        assert.deepEqual(played.glGetUniformIndices(program, names),
            [1, 0, 0, GL.INVALID_INDEX, GL.INVALID_INDEX, GL.INVALID_INDEX]);
        assert.deepEqual(played.glGetActiveUniformsiv(program, [1, 0, 1], GL.UNIFORM_SIZE),
            [1, 3, 1]);
        assert.equal(played.glGetActiveUniformName(program, 0), 'a[0]');
        assert.equal(played.glGetError(), GL.NO_ERROR);
        for (const key of [GL.UNIFORM_TYPE, GL.UNIFORM_SIZE, GL.UNIFORM_NAME_LENGTH,
            GL.UNIFORM_BLOCK_INDEX, GL.UNIFORM_OFFSET, GL.UNIFORM_ARRAY_STRIDE,
            GL.UNIFORM_MATRIX_STRIDE, GL.UNIFORM_IS_ROW_MAJOR,
            GL.UNIFORM_ATOMIC_COUNTER_BUFFER_INDEX])
        {
            call('glGetActiveUniformsiv', program, 3, 4500, key, out);
        }
        for (const size of [0, 3, 32]) call('glGetActiveUniformName', program, 0, size, out, out+4);
        call('glGetActiveUniformName', program, 2, 32, out, out+4);
        call('glGetUniformIndices', 0, 1, 4400, out);
        call('glGetActiveUniformsiv', program, 3, 4500, 0, out);
        assert.equal(query('glGetActiveUniformsiv', program, 4, 4500, GL.UNIFORM_TYPE, out),
            0xcccccccc);
    });

function texturedProgram(contexts, tint = false){
    const out = 0x3000;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    const compile = (id, source, expected)=>{
        for (const { bytes } of contexts)
        {
            new DataView(bytes.buffer, bytes.byteOffset).setBigUint64(4096, 4200n, true);
            bytes.set(new TextEncoder().encode(source+'\0'), 4200);
        }
        call('glShaderSource', id, 1, 4096, 0);
        call('glCompileShader', id);
        assert.equal(query('glGetShaderiv', id, GL.COMPILE_STATUS, out), expected, source);
    };
    const vs = call('glCreateShader', GL.VERTEX_SHADER);
    const fs = call('glCreateShader', GL.FRAGMENT_SHADER);
    const program = call('glCreateProgram');
    compile(vs, 'attribute vec4 vertex; uniform mat4 mvp; varying vec2 uv; void main(){'
        +'uv=vertex.pq; gl_Position=mvp*vec4(vertex.xy,0.0,1.0);}', 1);
    const fragment = mask=>'uniform sampler2D tex; varying vec2 uv; '
        +(tint ? 'uniform vec4 tint; ' : '')+'void main(){gl_FragColor='
        +(tint ? 'tint*' : '')+'texture2D(tex,uv.'+mask+');}';
    for (const mask of ['sx', 'sp', 'tr']) compile(fs, fragment(mask), 0);
    compile(fs, fragment('st'), 1);
    call('glAttachShader', program, vs);
    call('glAttachShader', program, fs);
    call('glLinkProgram', program);
    assert.equal(query('glGetProgramiv', program, GL.LINK_STATUS, out), 1);
    call('glUseProgram', program);
    return { call, program, out };
}

test('Win64 GLSL texture swizzles compile like JS and reach a textured worker draw', async t=>{
    const guest = ()=>sharedGuest({ ramBytes: 0x40000, pointerSize: 8 });
    const js = library(t, undefined, undefined, await guest());
    const worker = library(t, rustPlayer, undefined, await guest());
    const contexts = [js, worker];
    const { call, program, out } = texturedProgram(contexts);
    const matrix = [0.5, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0.25, 0, 0, 1];
    for (const { bytes } of contexts)
    {
        bytes.set(new TextEncoder().encode('mvp\0'), 4200);
        new Float32Array(bytes.buffer, bytes.byteOffset+8192, 16).set(matrix);
        new Float32Array(bytes.buffer, bytes.byteOffset+9000, 12).set([
            -1, -1, 0, 0, 1, -1, 1, 0, 0, 1, 0.5, 1]);
        bytes.fill(255, 9100, 9104);
    }
    const loc = call('glGetUniformLocation', program, 4200);
    assert.ok(loc >= 0);
    call('glUniformMatrix4fv', loc, 1, 0, 8192);
    call('glGetUniformfv', program, loc, out);
    call('glBindTexture', GL.TEXTURE_2D, 1);
    call('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, 9100);
    call('glBindBuffer', GL.ARRAY_BUFFER, 1);
    call('glBufferData', GL.ARRAY_BUFFER, 48, 9000, GL.STATIC_DRAW);
    call('glVertexAttribPointer', 0, 4, GL.FLOAT, 0, 16, 0);
    call('glEnableVertexAttribArray', 0);
    call('glDrawArrays', GL.TRIANGLES, 0, 3);
    const { fake } = worker;
    assert.equal(await worker.call('wglSwapBuffers', 0x900d), 1);
    assert.deepEqual(fake.errors, []);
    assert.equal(fake.count('draw'), 1);
    assert.equal(fake.count('submit'), 1);
    const upload = fake.of('writeBuffer').find(write=>write.size >= 64);
    assert.deepEqual([...new Float32Array(upload.bytes.buffer, upload.bytes.byteOffset, 16)],
        matrix);
    const code = fake.of('createShaderModule')[0].descriptor.code;
    assert.match(code, /vg_uv = vg_vertex\.zw;/);
    assert.match(code, /textureSample\(glt0, gls0, fg_uv\.xy\)/);
});

test('JS and Rust workers preserve the mip chain when refreshing a textured quad', async t=>{
    const guest = ()=>sharedGuest({ ramBytes: 0x40000, pointerSize: 8 });
    const options = { screen: { width: 800, height: 600 }, recordDraws: true };
    const js = library(t, playedOpengl, undefined, await guest(), undefined, options);
    const worker = library(t, rustPlayer, undefined, await guest(), undefined, options);
    const contexts = [js, worker];
    const { call, program } = texturedProgram(contexts, true);
    const matrix = Float32Array.of(2/800, 0, 0, 0, 0, -2/600, 0, 0, 0, 0, 1, 0, -1, 1, 0, 1);
    const tint = [1, 0.5, 1, 0.75];
    for (const { bytes } of contexts)
    {
        bytes.set(new TextEncoder().encode('mvp\0tint\0'), 4200);
        new Float32Array(bytes.buffer, bytes.byteOffset+8192, 16).set(matrix);
        new Float32Array(bytes.buffer, bytes.byteOffset+9000, 16).set([
            0, 0, 0, 0, 800, 0, 1, 0, 800, 600, 1, 1, 0, 600, 0, 1]);
        bytes.fill(255, 9100, 9116);
        bytes.set([255, 64, 32, 255, 0, 128, 255, 255, 32, 64, 128, 255, 255, 255, 0, 255], 9120);
    }
    call('glUniformMatrix4fv', call('glGetUniformLocation', program, 4200), 1, 0, 8192);
    call('glUniform4f', call('glGetUniformLocation', program, 4204), ...floats(...tint));
    call('glBindBuffer', GL.ARRAY_BUFFER, 1);
    call('glBufferData', GL.ARRAY_BUFFER, 64, 9000, GL.STATIC_DRAW);
    call('glVertexAttribPointer', 0, 4, GL.FLOAT, 0, 16, 0);
    call('glEnableVertexAttribArray', 0);
    call('glEnable', GL.BLEND);
    call('glBlendFunc', GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA);
    call('glBindTexture', GL.TEXTURE_2D, 1);
    const image = (level, size, ptr)=>call('glTexImage2D', GL.TEXTURE_2D, level, GL.RGBA,
        size, size, 0, GL.RGBA, GL.UNSIGNED_BYTE, ptr);
    image(0, 2, 9100);
    image(1, 1, 9100);
    call('glDrawArrays', GL.QUADS, 0, 4);
    image(0, 2, 9120);
    call('glDrawArrays', GL.QUADS, 0, 4);
    for (const lib of contexts)
    {
        assert.equal(await lib.call('wglSwapBuffers', 0x900d), 1);
        await lib.settled();
        const { fake } = lib;
        assert.deepEqual(fake.errors, []);
        assert.deepEqual(fake.of('drawIndexed').map(d=>d.args[0]), [6, 6]);
        const pipeline = fake.of('createRenderPipeline')[0].descriptor;
        assert.deepEqual(pipeline.fragment.targets[0].blend.color,
            { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' });
        assert.equal(pipeline.depthStencil.depthWriteEnabled, false);
        assert.equal(pipeline.depthStencil.depthCompare, 'always');
        assert.equal(pipeline.depthStencil.stencilWriteMask, 0);
        const groups = fake.of('createBindGroup').map(g=>g.descriptor.entries)
            .filter(entries=>entries.length >= 3 && entries[0].binding === 0);
        const entries = groups.at(-1);
        const texture = entries.find(e=>e.binding === 1).resource.texture;
        const sampler = entries.find(e=>e.binding === 2).resource.descriptor;
        assert.equal(texture.descriptor.size.width ?? texture.descriptor.size[0], 2,
            lib === js ? 'JS texture' : 'Rust texture');
        assert.equal(sampler.minFilter, 'nearest');
        assert.equal(sampler.mipmapFilter, 'linear');
        assert.equal(sampler.magFilter, 'linear');
    }
    const { fake } = worker;
    const writes = fake.of('writeTexture');
    assert.equal(fake.count('submit'), 2);
    assert.deepEqual([...writes[2].bytes], [...worker.bytes.slice(9120, 9136)]);
    assert.equal(writes[1].destination.texture, writes[2].destination.texture);
    assert.ok(fake.calls.indexOf(fake.of('submit')[0]) < fake.calls.indexOf(writes[2]));
    // The vertex stage's, the fragment stage's, and the clip control of the renderer's own.
    const upload = fake.of('writeBuffer').find(w=>w.size === 96);
    const params = new Float32Array(upload.bytes.buffer, upload.bytes.byteOffset, 24);
    assert.deepEqual(params.slice(0, 16), matrix);
    assert.deepEqual([...params.slice(16, 20)], tint);
});

test('JS and Rust workers fetch VBO colors and coordinates for glArrayElement', async t=>{
    const contexts = await libraries(t);
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    contexts.push(library(t, playedOpengl, undefined, shared));
    const replies = contexts.map(({ call, bytes })=>{
        const target = GL.ARRAY_BUFFER;
        const out = 0x1000;
        const src = 0x2000;
        const rgba = [51, 102, 153, 204, 255, 0, 0, 255];
        bytes.set(rgba, src);
        new Float32Array(bytes.buffer, bytes.byteOffset+src+16, 4).set([1, 2, 3, 4]);
        call('glBindBuffer', target, 1);
        call('glBufferData', target, 8, src, GL.STATIC_DRAW);
        call('glColorPointer', 4, GL.UNSIGNED_BYTE, 0, 0);
        call('glEnableClientState', GL.COLOR_ARRAY);
        call('glBindBuffer', target, 2);
        call('glBufferData', target, 16, src+16, GL.STATIC_DRAW);
        call('glClientActiveTexture', GL.TEXTURE2);
        call('glTexCoordPointer', 2, GL.FLOAT, 0, 0);
        call('glEnableClientState', GL.TEXTURE_COORD_ARRAY);
        call('glBindBuffer', target, 0);
        call('glActiveTexture', GL.TEXTURE2);
        const result = [];
        for (const index of [1, 0])
        {
            call('glBegin', GL.TRIANGLES);
            call('glArrayElement', index);
            call('glEnd');
            call('glGetFloatv', GL.CURRENT_COLOR, out);
            call('glGetFloatv', GL.CURRENT_TEXTURE_COORDS, out+16);
            result.push([...new Float32Array(bytes.buffer, bytes.byteOffset+out, 8)],
                call('glGetError'));
        }
        return result;
    });
    assert.deepEqual(replies[0][0], [1, 0, 0, 1, 3, 4, 0, 1]);
    assert.deepEqual(replies[1], replies[0], 'Rust direct');
    assert.deepEqual(replies[3], replies[0], 'JS worker');
    assert.deepEqual(replies[2], replies[0], 'Rust worker');
});

test('JS, direct and worker GL query image levels and named textures without rebinding', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const target = GL.TEXTURE_2D;
    const cube = GL.TEXTURE_CUBE_MAP;
    const face = GL.TEXTURE_CUBE_MAP_POSITIVE_X;
    const keys = [GL.TEXTURE_WIDTH, GL.TEXTURE_HEIGHT, 0x8071, GL.TEXTURE_INTERNAL_FORMAT,
        GL.TEXTURE_BORDER, GL.TEXTURE_RED_SIZE, GL.TEXTURE_GREEN_SIZE, GL.TEXTURE_BLUE_SIZE,
        GL.TEXTURE_ALPHA_SIZE, 0x8060, 0x8061, 0x884a, 0x88f1, 0x8c3f,
        0x8c10, 0x8c11, 0x8c12, 0x8c13, 0x8c14, 0x8c15, 0x8c16,
        GL.TEXTURE_SAMPLES, GL.TEXTURE_FIXED_SAMPLE_LOCATIONS,
        GL.TEXTURE_COMPRESSED, GL.TEXTURE_COMPRESSED_IMAGE_SIZE, 0xbeef];
    const query = (id, level, named = false)=>{
        for (const key of keys)
        {
            call(named ? 'glGetTextureLevelParameteriv' : 'glGetTexLevelParameteriv',
                id, level, key, out);
        }
    };
    for (const proxy of [GL.PROXY_TEXTURE_2D, GL.PROXY_TEXTURE_CUBE_MAP])
    {
        const image = (w, level, format)=>call('glTexImage2D', proxy, level, format,
            w, 16, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
        image(16, 0, GL.RGBA8);
        query(proxy, 0);
        image(16, -1, GL.RGBA8);
        image(8, 0, 0x1234);
        assert.equal(call('glGetTexLevelParameteriv', proxy, 0, GL.TEXTURE_WIDTH, out), 16);
        image(65536, 0, GL.RGBA8);
        assert.equal(call('glGetTexLevelParameteriv', proxy, 0, GL.TEXTURE_WIDTH, out), 0);
        call('glCompressedTexImage2DARB', proxy, 0, 0x83f1, 8, 8, 0, 32, 0);
        query(proxy, 0);
    }
    for (const [id, level, width] of [[target, -1, 1], [target, 0, 8193], [0xbad, 0, 1]])
    {
        call('glTexImage2D', id, level, GL.RGBA, width, 16, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    }
    query(target, 0);
    call('glBindTexture', target, 74);
    call('glTexParameteri', target, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
    call('glTexImage2D', target, 0, GL.RGBA8, 8, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    call('glTexImage2D', target, 1, GL.RGBA8, 4, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    assert.equal(call('glGetTexLevelParameteriv', target, 1, GL.TEXTURE_WIDTH, out), 4);
    for (const level of [0, 1, 2])
    {
        query(target, level);
    }
    call('glBindTexture', target, 72);
    query(74, 1, true);
    for (const key of [GL.TEXTURE_MAG_FILTER, GL.TEXTURE_MIN_FILTER, GL.TEXTURE_WRAP_S])
    {
        call('glGetTextureParameteriv', 74, key, out);
        call('glGetTextureParameterfv', 74, key, out);
    }
    call('glGetTextureLevelParameterfv', 74, 1, GL.TEXTURE_WIDTH, out);
    assert.equal(call('glGetIntegerv', GL.TEXTURE_BINDING_2D, out), 72);
    for (const internal of [0x83f0, 0x83f1, 0x83f2, 0x83f3])
    {
        call('glCompressedTexImage2DARB', target, 0, internal, 8, 8, 0,
            internal < 0x83f2 ? 32 : 64, 0x4000);
        assert.equal(call('glGetTexLevelParameteriv', target, 0, GL.TEXTURE_COMPRESSED, out), 1);
        query(target, 0);
    }
    for (const internal of [1, 2, 3, 4, GL.ALPHA, GL.LUMINANCE, GL.LUMINANCE_ALPHA, GL.INTENSITY,
        0x8056, 0x8057, 0x8059, 0x805b, 0x881a, 0x8814, 0x8229, 0x822b])
    {
        call('glTexImage2D', target, 0, internal, 8, 8, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
        query(target, 0);
    }
    call('glBindTexture', cube, 81);
    call('glTexImage2D', face, 0, GL.RGB, 8, 8, 0, GL.RGB, GL.UNSIGNED_BYTE, 0);
    query(face, 0);
    query(face+1, 0);
    query(81, 0, true);
    for (const id of [0, 12345])
    {
        call('glGetTextureLevelParameteriv', id, 0, GL.TEXTURE_WIDTH, out);
        call('glGetTextureParameteriv', id, GL.TEXTURE_WRAP_S, out);
    }
    for (const level of [-1, 13, 14])
    {
        call('glGetTexLevelParameterfv', target, level, GL.TEXTURE_WIDTH, out);
    }
    call('glGetTexLevelParameteriv', 0xdead, 0, GL.TEXTURE_WIDTH, out);
    call('glBegin', GL.TRIANGLES);
    call('glGetTexLevelParameteriv', face, 0, GL.TEXTURE_WIDTH, out);
    call('glEnd');
});

test('JS, direct and worker contexts agree on bound texture completeness', async t=>{
    const contexts = [];
    const guests = await libraries(t, undefined, [], { onContext(gl){ contexts.push(gl); } });
    const call = compareGuests(guests, 0x3000);
    const check = (target, expected)=>{
        const results = contexts.map(gl=>gl.isTextureComplete(target));
        assert.deepEqual(results, [expected, expected, expected], 'JS, direct, worker for '+target);
        for (const guest of guests) assert.equal(guest.call('glGetError'), GL.NO_ERROR);
    };
    const tex = GL.TEXTURE_2D;
    const face = GL.TEXTURE_CUBE_MAP_POSITIVE_X;
    const image = (target, level, w, fmt = GL.RGBA8)=>call('glTexImage2D', target, level,
        fmt, w, w, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    check(tex, false);
    check(0xdead, false);
    call('glBindTexture', tex, 1);
    image(tex, 0, 4);
    image(tex, 2, 1);
    check(tex, false);
    call('glTexParameteri', tex, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    check(tex, true);
    call('glTexParameteri', tex, GL.TEXTURE_MIN_FILTER, GL.LINEAR_MIPMAP_LINEAR);
    check(tex, false);
    image(tex, 1, 2);
    check(tex, true);
    call('glActiveTexture', GL.TEXTURE0+3);
    check(tex, false);
    call('glBindTexture', tex, 1);
    check(tex, true);
    call('glTexParameteri', tex, GL.TEXTURE_BASE_LEVEL, 2);
    call('glTexParameteri', tex, GL.TEXTURE_MAX_LEVEL, 1);
    check(tex, false);
    call('glTexParameteri', tex, GL.TEXTURE_MAX_LEVEL, 2);
    check(tex, true);
    call('glBindTexture', GL.TEXTURE_CUBE_MAP, 2);
    for (let i = 0; i < 6; i++)
    {
        image(face+i, 0, 1);
        check(GL.TEXTURE_CUBE_MAP, i === 5);
    }
    check(face, false);
    image(face+3, 0, 1, GL.LUMINANCE);
    check(GL.TEXTURE_CUBE_MAP, false);
    call('glGetTexLevelParameterfv', face+3, 0, GL.TEXTURE_INTERNAL_FORMAT, 0x3000);
    assert.equal(new DataView(guests[0].bytes.buffer, guests[0].bytes.byteOffset)
        .getFloat32(0x3000, true), GL.LUMINANCE);
    image(face+3, 0, 1);
    check(GL.TEXTURE_CUBE_MAP, true);
    image(tex, 1, 2, GL.RGB);
    check(tex, true);
    call('glTexParameteri', tex, GL.TEXTURE_BASE_LEVEL, 0);
    check(tex, false);
    call('glGenerateMipmap', tex);
    check(tex, true);

    const line = GL.TEXTURE_1D;
    call('glBindTexture', line, 3);
    const mip = (level, width, border, fmt = GL.RGBA)=>call('glTexImage1D', line, level,
        fmt, width, border, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    mip(0, 6, 1);
    mip(1, 4, 1);
    check(line, false);
    call('glTexParameteri', line, GL.TEXTURE_MAX_LEVEL, 1);
    check(line, true);
    mip(1, 2, 0);
    check(line, false);
    mip(1, 4, 1, GL.RGB);
    check(line, false);
    mip(1, 4, 1);
    check(line, true);

    for (const [target, id] of [[GL.TEXTURE_3D, 4], [TEX.TEXTURE_2D_ARRAY, 5]])
    {
        call('glBindTexture', target, id);
        const volume = (level, w, depth)=>call('glTexImage3D', target, level, GL.RGBA8,
            w, 1, depth, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
        volume(0, 2, 4);
        volume(1, 1, 4);
        check(target, target === TEX.TEXTURE_2D_ARRAY);
        volume(1, 1, 2);
        check(target, false);
        volume(2, 1, 1);
        check(target, target === GL.TEXTURE_3D);
    }
    const ms = GL.TEXTURE_2D_MULTISAMPLE;
    call('glBindTexture', ms, 6);
    call('glTexImage2DMultisample', ms, 4, GL.RGBA8, 8, 4, 0);
    check(ms, true);
});

test('JS, direct and worker GL nest server attributes and report stack errors', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const depth = ()=>call('glGetIntegerv', GL.ATTRIB_STACK_DEPTH, out);
    assert.equal(call('glGetIntegerv', GL.MAX_ATTRIB_STACK_DEPTH, out), 16);
    call('glPopAttrib');
    assert.equal(depth(), 0);
    for (let i = 0; i < 17; i++)
    {
        call('glPushAttrib', i % 2 ? GL.ALL_ATTRIB_BITS : 0);
        assert.equal(depth(), Math.min(16, i+1));
    }
    call('glBegin', GL.TRIANGLES);
    call('glPopAttrib');
    call('glPushAttrib', GL.ENABLE_BIT);
    call('glEnd');
    for (let i = 16; i > 0; i--)
    {
        assert.equal(depth(), i);
        call('glPopAttrib');
    }
    assert.equal(depth(), 0);
});

test('JS, direct and worker GL restore selected attribute groups and leave client state', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const check = compareGuests(contexts, out);
    const read = ()=>{
        for (const key of [GL.DEPTH_TEST, GL.ALPHA_TEST, GL.CULL_FACE, GL.SCISSOR_TEST,
            GL.FOG, GL.DITHER, GL.NORMALIZE, GL.LIGHTING, GL.LIGHT0, GL.BLEND,
            GL.TEXTURE_2D, GL.COLOR_ARRAY])
        {
            check('glIsEnabled', key);
        }
        for (const key of [GL.MATRIX_MODE, GL.DEPTH_FUNC, GL.DEPTH_WRITEMASK, GL.VIEWPORT,
            GL.SCISSOR_BOX, GL.ACTIVE_TEXTURE, GL.TEXTURE_BINDING_2D, GL.COLOR_WRITEMASK,
            GL.BLEND_SRC, GL.BLEND_DST, GL.FOG_HINT, GL.CULL_FACE_MODE, GL.FRONT_FACE])
        {
            check('glGetIntegerv', key, out);
        }
        for (const key of [GL.CURRENT_COLOR, GL.CURRENT_NORMAL, GL.CURRENT_TEXTURE_COORDS,
            GL.COLOR_CLEAR_VALUE, GL.DEPTH_CLEAR_VALUE, GL.LINE_WIDTH, GL.POINT_SIZE,
            GL.FOG_DENSITY])
        {
            check('glGetFloatv', key, out);
        }
    };
    check('glPushAttrib', GL.ALL_ATTRIB_BITS);
    check('glEnable', GL.DEPTH_TEST);
    check('glDepthMask', 0);
    check('glEnable', GL.LIGHTING);
    check('glBindTexture', GL.TEXTURE_2D, 57);
    check('glColor4f', ...floats(0.5, 0.75, 0.25, 1));
    check('glPushAttrib', GL.ENABLE_BIT | GL.CURRENT_BIT | GL.VIEWPORT_BIT);
    check('glDisable', GL.DEPTH_TEST);
    check('glDisable', GL.DITHER);
    check('glDepthFunc', GL.LEQUAL);
    check('glDepthMask', 1);
    check('glEnable', GL.BLEND);
    check('glEnable', GL.LIGHT0);
    check('glColor4f', ...floats(1, 0.5, 0, 0));
    check('glNormal3f', ...floats(0.5, 0, 1));
    check('glTexCoord2f', ...floats(0.25, 0.75));
    check('glViewport', 1, 2, 64, 32);
    check('glBindTexture', GL.TEXTURE_2D, 73);
    check('glEnable', GL.TEXTURE_2D);
    check('glEnableClientState', GL.COLOR_ARRAY);
    read();
    check('glPopAttrib');
    read();
    check('glPushAttrib', GL.TEXTURE_BIT | GL.COLOR_BUFFER_BIT | GL.POINT_BIT |
        GL.DEPTH_BUFFER_BIT | GL.LINE_BIT | GL.POLYGON_BIT | GL.SCISSOR_BIT);
    check('glActiveTexture', GL.TEXTURE1);
    check('glBindTexture', GL.TEXTURE_2D, 89);
    check('glEnable', GL.TEXTURE_2D);
    check('glEnable', GL.CULL_FACE);
    check('glCullFace', GL.FRONT);
    check('glFrontFace', GL.CW);
    check('glScissor', 3, 5, 32, 24);
    check('glEnable', GL.SCISSOR_TEST);
    check('glDepthMask', 0);
    check('glBlendFunc', GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA);
    check('glEnable', GL.ALPHA_TEST);
    check('glColorMask', 1, 0, 1, 0);
    check('glClearColor', ...floats(0, 0.5, 1, 0));
    check('glLineWidth', ...floats(2));
    check('glPointSize', ...floats(3));
    check('glMatrixMode', GL.PROJECTION);
    check('glEnable', GL.NORMALIZE);
    check('glEnable', GL.FOG);
    check('glFogf', GL.FOG_DENSITY, ...floats(0.5));
    check('glHint', GL.FOG_HINT, GL.FASTEST);
    read();
    check('glPopAttrib');
    read();
    check('glPopAttrib');
    read();
    assert.equal(check('glGetIntegerv', GL.ATTRIB_STACK_DEPTH, out), 0);
});

test('JS, direct and worker GL preserve all scalar and vector colour indices', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const input = 0x2000;
    const call = compareGuests(contexts, out);
    const current = expected=>{
        call('glGetDoublev', GL.CURRENT_INDEX, out);
        assert.equal(new DataView(contexts[0].bytes.buffer, contexts[0].bytes.byteOffset)
            .getFloat64(out, true), expected);
        for (const get of ['glGetBooleanv', 'glGetIntegerv', 'glGetInteger64v', 'glGetFloatv'])
        {
            call(get, GL.CURRENT_INDEX, out);
        }
    };
    current(1);
    for (const [type, words, expected] of [
        ['i', [0x80000001], -2147483647], ['s', [0x1234fffe], -2], ['ub', [0x1ff], 255],
        ['f', floats(-2.5), -2.5], ['d', doubles(1 + 2**-40), 1 + 2**-40],
    ])
    {
        call('glIndex'+type, ...words);
        current(expected);
        call('glIndexi', 0);
        current(0);
        for (const { bytes } of contexts)
        {
            bytes.set(new Uint8Array(new Uint32Array(words).buffer), input);
        }
        call('glIndex'+type+'v', input);
        current(expected);
    }
    call('glVertexAttribI4i', 6, -1, 0x80000001, 3, 4);
    call('glPushAttrib', GL.CURRENT_BIT);
    call('glPushAttrib', GL.ENABLE_BIT);
    call('glBegin', GL.POINTS);
    call('glIndexi', -123);
    call('glEnd');
    call('glPopAttrib');
    current(-123);
    call('glGetVertexAttribIiv', 6, GL.CURRENT_VERTEX_ATTRIB_ARB, out);
    assert.deepEqual(
        [...new Int32Array(contexts[0].bytes.buffer, contexts[0].bytes.byteOffset + out, 4)],
        [-1, -2147483647, 3, 4]);
    call('glPopAttrib');
    current(1 + 2**-40);
    call('glNewList', 1, GL.COMPILE);
    call('glIndexd', ...doubles(-7.125));
    call('glEndList');
    current(1 + 2**-40);
    call('glCallList', 1);
    current(-7.125);
});

test('core profiles reject colour indices in JS, direct and worker GL', async t=>{
    const contexts = await libraries(t, [0x2091, 4, 0x2092, 6, 0x9126, 1, 0]);
    for (const { call } of contexts)
    {
        call('glIndexi', 23);
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
    }
    compareGuests(contexts, 0x3000)('glGetIntegerv', GL.CURRENT_INDEX, 0x3000);
});

test('JS, direct and worker GL restore generic attributes and ARB bindings by group', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const vp = GL.VERTEX_PROGRAM_ARB;
    call('glGenProgramsARB', 1, out);
    call('glBindProgramARB', vp, 1);
    call('glVertexAttrib4fARB', 1, ...floats(1, 2, 3, 4));
    call('glPushAttrib', GL.CURRENT_BIT | GL.TRANSFORM_BIT | GL.ENABLE_BIT);
    call('glEnable', vp);
    call('glVertexAttrib4fARB', 1, ...floats(9, 8, 7, 6));
    call('glBindProgramARB', vp, 0);
    call('glPopAttrib');
    call('glGetVertexAttribfvARB', 1, GL.CURRENT_VERTEX_ATTRIB_ARB, out);
    call('glIsEnabled', vp);
    assert.equal(call('glGetProgramivARB', vp, GL.PROGRAM_BINDING_ARB, out), 1);
});

test('server frames reuse Cellar storage and release it with a nonempty stack', ()=>{
    const { run, wasm, state, target } = sink(undefined, true, true);
    const at = state.byteOffset;
    const place = run.place;
    const live = new Set();
    let made = 0;
    run.place = (...args)=>{
        const id = place(...args);
        live.add(id);
        made++;
        return id;
    };
    run.give = id=>live.delete(id);
    const push = ()=>wasm.server_stack(at, GL.ALL_ATTRIB_BITS | GL.MULTISAMPLE_BIT, false);
    const pop = ()=>wasm.server_stack(at, 0, true);
    push();
    push();
    pop();
    pop();
    const warmed = made;
    assert.ok(warmed > 0);
    for (let i = 0; i < 64; i++)
    {
        push();
        push();
        pop();
        pop();
    }
    assert.equal(made, warmed);
    push();
    target.close();
    assert.equal(live.size, 0);
});

test('server pop restores color and depth masks in WebGPU pipelines', ()=>{
    const { wasm, state, target, fake, play } = sink(undefined, true);
    const at = state.byteOffset;
    assert.equal(play(0, record('glBindBuffer', GL.ARRAY_BUFFER, 1),
        record('glBufferData', GL.ARRAY_BUFFER, 36, 0, GL.STATIC_DRAW),
        record('glVertexPointer', 3, GL.FLOAT, 12, 0),
        record('glEnableClientState', GL.VERTEX_ARRAY),
        record('glEnable', GL.DEPTH_TEST)), 5);
    const draw = record('glDrawArrays', GL.TRIANGLES, 0, 3);
    wasm.server_stack(at, GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT, false);
    assert.equal(play(0, record('glColorMask', 1, 0, 0, 1), record('glDepthMask', 0), draw), 3);
    wasm.server_stack(at, 0, true);
    assert.equal(play(0, draw, record(1005)), 2);
    const pipelines = fake.of('createRenderPipeline').map(entry=>entry.descriptor);
    assert.deepEqual(pipelines.map(p=>p.fragment.targets[0].writeMask), [9, 15]);
    assert.deepEqual(pipelines.map(p=>p.depthStencil.depthWriteEnabled), [false, true]);
    assert.equal(fake.count('draw'), 2);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('JS, direct and worker GL bind image textures and query independent image units', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 0x3000;
    const list = 0x2000;
    const call = compareGuests(contexts, out);
    const keys = [GL.IMAGE_BINDING_NAME, GL.IMAGE_BINDING_LEVEL, GL.IMAGE_BINDING_LAYERED,
        GL.IMAGE_BINDING_LAYER, GL.IMAGE_BINDING_ACCESS, GL.IMAGE_BINDING_FORMAT];
    const read = unit=>keys.map(key=>call('glGetIntegeri_v', key, unit, out));
    const empty = [0, 0, 0, 0, GL.READ_ONLY, 0x8229];
    const single = [1, 2, 1, 3, GL.WRITE_ONLY, 0x8236];
    const whole = [4, 0, 1, 0, GL.READ_WRITE, TEX.R8];
    assert.equal(call('glGetIntegerv', GL.MAX_IMAGE_UNITS, out), 8);
    for (const key of [GL.MAX_IMAGE_SAMPLES, GL.MAX_VERTEX_IMAGE_UNIFORMS,
        GL.MAX_TESS_CONTROL_IMAGE_UNIFORMS, GL.MAX_TESS_EVALUATION_IMAGE_UNIFORMS,
        GL.MAX_GEOMETRY_IMAGE_UNIFORMS, GL.MAX_FRAGMENT_IMAGE_UNIFORMS,
        GL.MAX_COMPUTE_IMAGE_UNIFORMS, GL.MAX_COMBINED_IMAGE_UNIFORMS])
    {
        call('glGetIntegerv', key, out);
    }
    assert.deepEqual(read(7), empty);
    assert.equal(call('glCreateTextures', GL.TEXTURE_2D, 4, out), 1);
    call('glTextureStorage2D', 1, 1, GL.RGBA8, 4, 4);
    call('glTextureStorage2D', 2, 1, 0x8051, 4, 4); // RGB8 is not an image format.
    call('glBindTexture', GL.TEXTURE_2D, 3);
    call('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA8, 0, 0, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    call('glTextureStorage2D', 4, 1, TEX.R8, 4, 4);
    call('glBindImageTexture', 7, ...single);
    call('glBindImageTexture', 3, ...single);
    call('glBindImageTexture', 6, ...single);
    assert.deepEqual(read(7), single);
    for (const getter of ['glGetBooleani_v', 'glGetInteger64i_v', 'glGetFloati_v',
        'glGetDoublei_v'])
    {
        for (const key of keys) call(getter, key, 7, out);
    }
    for (const { bytes } of contexts)
    {
        new Uint32Array(bytes.buffer, bytes.byteOffset+list, 6).set([1, 2, 3, 999, 0, 4]);
    }
    call('glBindImageTextures', 2, 6, list);
    assert.deepEqual(read(2), [1, 0, 1, 0, GL.READ_WRITE, GL.RGBA8]);
    assert.deepEqual(read(3), single);
    assert.deepEqual(read(4), empty);
    assert.deepEqual(read(5), empty);
    assert.deepEqual(read(6), empty);
    assert.deepEqual(read(7), whole);
    // Inspect Rust playback independently of the worker's guest query model.
    await contexts[2].call('wglSwapBuffers', 0x900d);
    const playback = unit=>keys.map(key=>played.glGetIntegeri_v(key, unit)[0]);
    assert.deepEqual(playback(3), single);
    assert.deepEqual(playback(6), empty);
    assert.deepEqual(playback(7), whole);
    call('glBindImageTextures', 7, 2, 0);
    call('glBindImageTextures', 7, -1, 0);
    call('glBindImageTextures', 0xffffffff, 1, 0);
    assert.deepEqual(read(7), whole);
    call('glBindImageTextures', 6, 2, 0);
    assert.deepEqual(read(7), empty);
    call('glDeleteTextures', 1, list);
    assert.deepEqual(read(3), [0, ...single.slice(1)]);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.deepEqual(playback(3), [0, ...single.slice(1)]);
    assert.deepEqual(playback(7), empty);
});

test('JS, direct and worker GL validate image bindings before updating any fields', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    call('glGenTextures', 1, out);
    const bind = (unit, name, level, layer, access, format)=>
        call('glBindImageTexture', unit, name, level, 1, layer, access, format);
    bind(0, 1, 0, 0, GL.READ_ONLY, GL.RGBA8); // Reserved name.
    call('glBindTexture', GL.TEXTURE_2D, 1);
    const { IMAGE_UNIT_FORMATS } = await import('../src/layers/graphics/opengl/glsl-storage.js');
    for (const format of IMAGE_UNIT_FORMATS)
    {
        bind(0, 1, 0, 0, GL.READ_ONLY, format);
        assert.equal(call('glGetIntegeri_v', GL.IMAGE_BINDING_FORMAT, 0, out), format);
    }
    call('glBindImageTexture', 0, 0, 5, 256, 7, GL.WRITE_ONLY, GL.RGBA8);
    bind(8, 1, 0, 0, GL.READ_ONLY, GL.RGBA8);
    bind(0, 999, 0, 0, GL.READ_ONLY, GL.RGBA8);
    bind(0, 1, -1, 0, GL.READ_ONLY, GL.RGBA8);
    bind(0, 1, 0, -1, GL.READ_ONLY, GL.RGBA8);
    bind(0, 1, 0, 0, GL.READ_ONLY, GL.RGBA);
    bind(0, 1, 0, 0, 0, GL.RGBA8);
    bind(0, 1, 0, 0, 0, GL.RGBA);
    call('glGetIntegeri_v', GL.IMAGE_BINDING_NAME, 8, out);
    call('glGetBooleani_v', GL.IMAGE_BINDING_FORMAT, -1, out);
    call('glBegin', GL.POINTS);
    bind(0, 1, 0, 0, GL.READ_ONLY, GL.RGBA8);
    call('glBindImageTextures', 0, 1, 0);
    call('glEnd');
    assert.deepEqual([GL.IMAGE_BINDING_NAME, GL.IMAGE_BINDING_LEVEL, GL.IMAGE_BINDING_LAYERED,
        GL.IMAGE_BINDING_LAYER, GL.IMAGE_BINDING_ACCESS, GL.IMAGE_BINDING_FORMAT]
        .map(key=>call('glGetIntegeri_v', key, 0, out)), [0, 5, 0, 7, GL.WRITE_ONLY, GL.RGBA8]);
});

test('JS, direct and worker GL keep multisample images on their own texture units', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const flat = GL.TEXTURE_2D_MULTISAMPLE;
    const array = GL.TEXTURE_2D_MULTISAMPLE_ARRAY;
    const binding = key=>call('glGetIntegerv', key, out);
    const bindings = ()=>[GL.TEXTURE_BINDING_2D_MULTISAMPLE,
        GL.TEXTURE_BINDING_2D_MULTISAMPLE_ARRAY, GL.TEXTURE_BINDING_2D, 0x8919].map(binding);
    const describe = (target, level = 0, named = false)=>[GL.TEXTURE_WIDTH, GL.TEXTURE_HEIGHT,
        TEX.TEXTURE_DEPTH, GL.TEXTURE_INTERNAL_FORMAT, GL.TEXTURE_SAMPLES,
        GL.TEXTURE_FIXED_SAMPLE_LOCATIONS].map(key=>call(named ? 'glGetTextureLevelParameteriv'
        : 'glGetTexLevelParameteriv', target, level, key, out));
    assert.deepEqual([GL.MAX_COLOR_TEXTURE_SAMPLES, GL.MAX_DEPTH_TEXTURE_SAMPLES,
        GL.MAX_INTEGER_SAMPLES, TEX.MAX_ARRAY_TEXTURE_LAYERS].map(binding), [4, 4, 4, 256]);
    call('glGenTextures', 1, out);
    call('glActiveTexture', GL.TEXTURE0+15);
    call('glBindTexture', flat, 1);
    call('glBindTexture', array, 1);
    call('glTexImage2DMultisample', flat, 4, GL.RGBA8, 8, 4, 0);
    assert.deepEqual(describe(flat), [8, 4, 1, GL.RGBA8, 4, 0]);
    assert.deepEqual(describe(flat, 1), [0, 0, 0, 1, 0, 0]);
    call('glTexParameteri', flat, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    assert.equal(call('glGetTexParameteriv', flat, GL.TEXTURE_MIN_FILTER, out), GL.NEAREST);
    call('glCreateTextures', array, 1, out);
    call('glTextureStorage3DMultisample', 2, 2, TEX.RGBA32I, 3, 5, 7, 1);
    assert.deepEqual(describe(2, 0, true), [3, 5, 7, TEX.RGBA32I, 2, 1]);
    assert.deepEqual(bindings(), [1, 0, 0, 0]);
    call('glGenSamplers', 1, out);
    for (const { bytes } of contexts)
    {
        new Uint32Array(bytes.buffer, bytes.byteOffset+0x2000, 3).set([1, 1, 2]);
    }
    call('glBindSamplers', 14, 2, 0x2000);
    call('glBindTextures', 14, 2, 0x2004);
    call('glBindTexture', GL.TEXTURE_2D, 3);
    assert.deepEqual(bindings(), [1, 2, 3, 1]);
    call('glBindImageTextures', 0, 2, 0x2004);
    assert.equal(call('glGetIntegeri_v', GL.IMAGE_BINDING_NAME, 1, out), 2);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.equal(played.glGetIntegerv(GL.TEXTURE_BINDING_2D_MULTISAMPLE)[0], 1);
    assert.equal(played.glGetIntegerv(GL.TEXTURE_BINDING_2D_MULTISAMPLE_ARRAY)[0], 2);
    assert.equal(played.glGetIntegerv(0x8919)[0], 1);
    assert.equal(played.glGetTexLevelParameteriv(flat, 0, GL.TEXTURE_SAMPLES)[0], 4);
    assert.equal(played.glGetTexLevelParameteriv(array, 0, TEX.TEXTURE_DEPTH)[0], 7);
    assert.equal(played.glGetIntegeri_v(GL.IMAGE_BINDING_NAME, 1)[0], 2);
    call('glTexImage3DMultisample', array, 1, GL.RGBA8, 4, 4, 1, 0);
    assert.deepEqual(describe(array), [3, 5, 7, TEX.RGBA32I, 2, 1]);
    assert.equal(call('glGetTexParameteriv', array, 0x82df, out), 1);
    call('glActiveTexture', GL.TEXTURE0+14);
    assert.deepEqual(bindings(), [1, 0, 0, 1]);
    call('glTexStorage2DMultisample', flat, 3, GL.RGBA8, 5, 2, 1);
    call('glBindTextureUnit', 14, 0);
    assert.deepEqual(bindings(), [0, 0, 0, 1]);
    call('glActiveTexture', GL.TEXTURE0+15);
    assert.deepEqual(describe(flat), [5, 2, 1, GL.RGBA8, 3, 1]);
    call('glDeleteTextures', 2, 0x2004);
    assert.deepEqual(bindings(), [0, 0, 3, 1]);
});

test('JS, direct and worker GL validate multisample definitions before replacing levels', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const flat = GL.TEXTURE_2D_MULTISAMPLE;
    const array = GL.TEXTURE_2D_MULTISAMPLE_ARRAY;
    const proxy = GL.PROXY_TEXTURE_2D_MULTISAMPLE;
    call('glBindTexture', array, 1);
    call('glTexImage3DMultisample', array, 2, GL.RGBA8, 3, 4, 5, 0);
    for (const [samples, format, w, h, d] of [[0, GL.RGBA8, 1, 1, 1], [5, GL.RGBA8, 1, 1, 1],
        [1, 0x83f1, 1, 1, 1], [1, 0xffff, 1, 1, 1], [1, GL.RGBA8, -1, 1, 1],
        [1, GL.RGBA8, 1, 8193, 1], [1, GL.RGBA8, 1, 1, 257]])
    {
        call('glTexImage3DMultisample', array, samples, format, w, h, d, 1);
    }
    assert.equal(call('glGetTexLevelParameteriv', array, 0, TEX.TEXTURE_DEPTH, out), 5);
    call('glTexStorage3DMultisample', array, 4, GL.RGBA8, 4, 4, 2, 0);
    call('glTexStorage3DMultisample', array, 2, GL.RGBA8, 1, 1, 1, 1);
    assert.equal(call('glGetTexLevelParameteriv', array, 0, GL.TEXTURE_SAMPLES, out), 4);
    call('glTexImage2DMultisample', proxy, 2, GL.RGBA8, 8, 4, 1);
    assert.equal(call('glGetTexLevelParameteriv', proxy, 0, GL.TEXTURE_WIDTH, out), 0);
    call('glTexStorage2DMultisample', proxy, 2, GL.RGBA8, 8, 4, 1);
    call('glTexImage2DMultisample', GL.TEXTURE_2D, 2, GL.RGBA8, 8, 4, 1);
    call('glTexImage3DMultisample', flat, 2, GL.RGBA8, 8, 4, 2, 1);
    call('glCreateTextures', flat, 1, out);
    call('glTextureStorage2DMultisample', 2, 2, GL.RGBA8, 6, 3, 0);
    call('glTextureStorage2DMultisample', 99, 2, GL.RGBA8, 6, 3, 0);
    call('glTextureStorage2DMultisample', 2, 1, GL.RGBA8, 1, 1, 1);
    assert.equal(call('glGetTextureLevelParameteriv', 2, 0, GL.TEXTURE_WIDTH, out), 6);
});

test('JS, direct and worker GL buffer textures track full stores and explicit ranges', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const target = GL.TEXTURE_BUFFER;
    const level = key=>call('glGetTexLevelParameteriv', target, 0, key, out);
    const named = key=>call('glGetTextureLevelParameteriv', 2, 0, key, out);
    const describe = get=>[GL.TEXTURE_BUFFER_DATA_STORE_BINDING, GL.TEXTURE_INTERNAL_FORMAT,
        GL.TEXTURE_BUFFER_OFFSET, GL.TEXTURE_BUFFER_SIZE, GL.TEXTURE_WIDTH,
        GL.TEXTURE_HEIGHT, TEX.TEXTURE_DEPTH].map(get);
    const empty = [0, GL.RGBA8, 0, 0, 0, 0, 0];
    assert.equal(call('glGetIntegerv', GL.MAX_TEXTURE_BUFFER_SIZE, out), 1<<23);
    assert.equal(call('glGetIntegerv', GL.TEXTURE_BUFFER_OFFSET_ALIGNMENT, out), 4);
    assert.deepEqual(describe(level), empty);
    level(GL.TEXTURE_RED_SIZE);
    call('glBindBuffer', target, 7);
    call('glBufferData', target, 65, 0, GL.STATIC_DRAW);
    call('glTexBufferARB', target, TEX.RGB32F, 7);
    assert.equal(level(GL.TEXTURE_WIDTH), 5);
    call('glGenTextures', 1, out);
    call('glBindTexture', target, 1);
    call('glBindTexture', GL.TEXTURE_2D, 1);
    call('glTexBuffer', target, TEX.RGBA32F, 7);
    assert.deepEqual(describe(level), [7, TEX.RGBA32F, 0, 65, 4, 1, 1]);
    call('glBufferData', target, 96, 0, GL.STATIC_DRAW);
    assert.equal(level(GL.TEXTURE_WIDTH), 6);
    call('glCreateTextures', target, 1, out);
    call('glTextureBuffer', 2, GL.RGBA16, 7);
    assert.deepEqual(describe(named), [7, GL.RGBA16, 0, 96, 12, 1, 1]);
    call('glTextureBufferRange', 2, TEX.R32UI, 7, 8, 13);
    assert.deepEqual(describe(named), [7, TEX.R32UI, 8, 13, 3, 1, 1]);
    assert.equal(call('glGetIntegerv', GL.TEXTURE_BINDING_BUFFER, out), 1);
    assert.equal(call('glGetIntegerv', target, out), 7);
    call('glBindTextureUnit', 15, 2);
    call('glActiveTexture', GL.TEXTURE0+15);
    call('glBindBuffer', target, 0);
    call('glTexBufferRange', target, TEX.RG16, 7, 4, 16);
    for (const [offset, size] of [[-4, 4], [2, 4], [0, 0], [8, -1], [92, 5], [0x7ffffffc, 8]])
    {
        call('glTexBufferRange', target, TEX.R8, 7, offset, size);
    }
    call('glTexBuffer', target, GL.RGB8, 7);
    call('glTexBuffer', GL.TEXTURE_2D, TEX.R8, 7);
    call('glTexBuffer', target, TEX.R8, 99);
    call('glTextureBuffer', 99, TEX.R8, 7);
    call('glBindTexture', GL.TEXTURE_2D, 3);
    call('glTextureBuffer', 3, TEX.R8, 7);
    call('glTextureStorage2D', 2, 1, GL.RGBA8, 4, 4);
    call('glPushAttrib', GL.TEXTURE_BIT);
    call('glBindTexture', target, 1);
    call('glPopAttrib');
    assert.equal(call('glGetIntegerv', GL.TEXTURE_BINDING_BUFFER, out), 2);
    call('glTexParameteri', target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    call('glTextureParameteri', 2, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    call('glGetTexParameteriv', target, GL.TEXTURE_MIN_FILTER, out);
    call('glGetTexLevelParameteriv', target, 1, GL.TEXTURE_WIDTH, out);
    level(GL.TEXTURE_BORDER);
    assert.deepEqual(describe(level), [7, TEX.RG16, 4, 16, 4, 1, 1]);
    call('glTexBufferRange', target, TEX.R8, 0, -1, 0);
    assert.deepEqual(describe(level), empty);
    call('glBindTextureUnit', 15, 0);
    assert.deepEqual(describe(level), [7, TEX.RGB32F, 0, 96, 8, 1, 1]);
    for (const { bytes } of contexts)
    {
        new Uint32Array(bytes.buffer, bytes.byteOffset+0x2000, 2).set([7, 1]);
    }
    call('glDeleteBuffers', 1, 0x2000);
    assert.deepEqual(describe(level), [7, TEX.RGB32F, 0, 0, 0, 1, 1]);
    call('glBindBuffer', target, 7);
    call('glBufferData', target, 36, 0, GL.STATIC_DRAW);
    assert.equal(level(GL.TEXTURE_WIDTH), 3);
    call('glActiveTexture', GL.TEXTURE0);
    call('glDeleteTextures', 1, 0x2004);
    assert.equal(call('glGetIntegerv', GL.TEXTURE_BINDING_BUFFER, out), 0);
    call('glBindTexture', target, 1);
    assert.deepEqual(describe(level), empty);
});

test('JS, direct and worker GL buffer textures expose component types and texel widths', async t=>{
    const out = 0x3000;
    const call = compareGuests(await libraries(t), out);
    const target = GL.TEXTURE_BUFFER;
    call('glBindBuffer', GL.ARRAY_BUFFER, 1);
    call('glBufferData', GL.ARRAY_BUFFER, 97, 0, GL.STATIC_DRAW);
    call('glBindTexture', target, 5);
    for (const format of [TEX.R8, TEX.R16, TEX.R16F, TEX.R32F, TEX.R8I, TEX.R16I, TEX.R32I,
        TEX.R8UI, TEX.R16UI, TEX.R32UI, TEX.RG8, TEX.RG16, TEX.RG16F, TEX.RG32F, TEX.RG8I,
        TEX.RG16I, TEX.RG32I, TEX.RG8UI, TEX.RG16UI, TEX.RG32UI, TEX.RGB32F, TEX.RGB32I,
        TEX.RGB32UI, GL.RGBA8, GL.RGBA16, TEX.RGBA16F, TEX.RGBA32F, TEX.RGBA8I, TEX.RGBA16I,
        TEX.RGBA32I, TEX.RGBA8UI, TEX.RGBA16UI, TEX.RGBA32UI])
    {
        call('glTexBufferEXT', target, format, 1);
        assert.equal(call('glGetTexLevelParameteriv', target, 0, GL.TEXTURE_INTERNAL_FORMAT, out),
            format);
        for (const key of [GL.TEXTURE_WIDTH, GL.TEXTURE_RED_SIZE, GL.TEXTURE_ALPHA_SIZE,
            TEX.TEXTURE_RED_TYPE, TEX.TEXTURE_BLUE_TYPE, GL.TEXTURE_COMPRESSED])
        {
            call('glGetTexLevelParameteriv', target, 0, key, out);
        }
        call('glGetTexLevelParameterfv', target, 0, GL.TEXTURE_WIDTH, out);
    }
});

test('JS, direct and worker GL create and bind named textures on all 16 image units', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const tex = GL.TEXTURE_2D;
    const cube = GL.TEXTURE_CUBE_MAP;
    assert.equal(call('glGetIntegerv', GL.MAX_COMBINED_TEXTURE_IMAGE_UNITS, out), 16);
    call('glCreateTextures', 0xdead, 1, out);
    call('glCreateTextures', tex, -1, out);
    assert.equal(call('glCreateTextures', tex, 3, out), 1);
    assert.equal(call('glCreateTextures', cube, 2, out), 4);
    call('glIsTexture', 4);
    call('glTextureParameteri', 2, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
    call('glTextureParameterf', 4, GL.TEXTURE_WRAP_S, ...floats(GL.CLAMP_TO_EDGE));
    assert.equal(call('glGetTextureParameteriv', 2, GL.TEXTURE_MAG_FILTER, out), GL.NEAREST);
    assert.equal(call('glGetTextureParameteriv', 4, GL.TEXTURE_WRAP_S, out), GL.CLAMP_TO_EDGE);
    call('glTextureParameterf', 2, GL.TEXTURE_LOD_BIAS, ...floats(-0.75));
    call('glGetTextureParameterfv', 2, GL.TEXTURE_LOD_BIAS, out);
    call('glTextureParameteri', 0, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    call('glBindTextureUnit', 15, 1);
    call('glBindTextureUnit', 15, 4);
    call('glBindTextureUnit', 16, 1);
    call('glBindTextureUnit', 2, 99);
    for (const { bytes } of contexts)
    {
        new Uint32Array(bytes.buffer, bytes.byteOffset+0x2000, 4).set([1, 999, 2, 5]);
    }
    call('glBindTextures', 12, 4, 0x2000);
    call('glBindTextures', 15, 2, 0);
    const read = unit=>{
        call('glActiveTexture', GL.TEXTURE0+unit);
        const flat = call('glGetIntegerv', GL.TEXTURE_BINDING_2D, out);
        const cubemap = call('glGetIntegerv', GL.TEXTURE_BINDING_CUBE_MAP, out);
        assert.equal(call('glGetIntegerv', GL.ACTIVE_TEXTURE, out), GL.TEXTURE0+unit);
        return [flat, cubemap];
    };
    assert.deepEqual(read(0), [0, 0]);
    assert.deepEqual(read(12), [1, 0]);
    assert.deepEqual(read(13), [0, 0]);
    assert.deepEqual(read(14), [2, 0]);
    assert.deepEqual(read(15), [1, 5]);
    call('glPushAttrib', GL.TEXTURE_BIT);
    call('glBindTextures', 12, 4, 0);
    assert.deepEqual(read(15), [0, 0]);
    call('glPopAttrib');
    assert.deepEqual(read(15), [1, 5]);
    call('glBindTextureUnit', 15, 0);
    assert.deepEqual(read(15), [0, 0]);
    call('glDeleteTextures', 1, 0x2000);
    assert.deepEqual(read(12), [0, 0]);
    call('glActiveTexture', GL.TEXTURE0+16);
    call('glClientActiveTexture', GL.TEXTURE0+8);
    call('glGetIntegerv', GL.CLIENT_ACTIVE_TEXTURE, out);
});

test('matrix list methods apply only the requested components on each texture stack', async t=>{
    const contexts = [];
    const guests = await libraries(t, undefined, [], { onContext(gl){ contexts.push(gl); } });
    const guest = compareGuests(guests, 0x3000);
    guest('glMatrixMode', GL.TEXTURE);
    for (let unit = 0; unit < 16; unit++)
    {
        guest('glActiveTexture', GL.TEXTURE0+unit);
        guest('glTranslatef', ...floats(unit, -1, 2));
        guest('glPushMatrix');
    }
    // Drain the worker before inspecting its Rust context instead of its JS model.
    await guests[2].call('wglSwapBuffers', 0x900d);
    assert.equal(contexts.length, 3);
    const [js, ...live] = contexts;
    const call = (name, ...args)=>{
        for (const gl of contexts) gl[name](...args);
        const error = js.glGetError();
        for (const gl of live) assert.equal(gl.glGetError(), error, name);
    };
    const check = ()=>{
        const expected = js.glGetFloatv(GL.TEXTURE_MATRIX);
        const depth = js.glGetIntegerv(GL.TEXTURE_STACK_DEPTH)[0];
        for (const gl of live)
        {
            assert.equal(gl.glGetIntegerv(GL.MATRIX_MODE)[0], GL.TEXTURE);
            assert.equal(gl.glGetIntegerv(GL.TEXTURE_STACK_DEPTH)[0], depth);
            const actual = gl.glGetFloatv(GL.TEXTURE_MATRIX);
            for (let i = 0; i < 16; i++)
            {
                assert.ok(Math.abs(actual[i]-expected[i]) < 1e-12,
                    `matrix[${i}] ${actual[i]} vs ${expected[i]}`);
            }
        }
    };
    const stream = new Uint8Array(new Uint32Array([
        ...record('glTranslatef', ...floats(0.5, 1, 2)),
        ...record('glScalef', ...floats(2, 3, 4)),
        ...record('glRotatef', ...floats(37, 1, 2, 3)),
        ...record('glOrtho', ...doubles(-2, 2, -1, 1, 0, 4)),
        ...record('glFrustum', ...doubles(-1, 1, -2, 2, 1, 8)),
    ]).buffer);
    for (let unit = 0; unit < 16; unit++)
    {
        call('glActiveTextureARB', GL.TEXTURE0+unit);
        check();
        call('glTranslatefv', new Float64Array([1+2**-31, 0, 0, NaN]));
        for (const gl of contexts)
        {
            assert.equal(GL_COMMANDS.runCommands(gl, stream, [], assert.fail), 5);
            assert.equal(gl.glGetError(), GL.NO_ERROR);
        }
    }
    call('glMatrixMode', 0);
    call('glPushMatrix');
    call('glOrthov', [0, 0, -1, 1, 0, 4]);
    call('glFrustumv', [-1, 1, -2, 2, 0, 8]);
    for (let unit = 15; unit >= 0; unit--)
    {
        call('glActiveTextureARB', GL.TEXTURE0+unit);
        check();
        call('glPopMatrix');
        check();
    }
    call('glPopMatrix');
    call('glRotatefv', [90, 1e-200, 0, 0]);
    check();
    call('glRotatefv', [45, 0, 1e200, 0]);
    check();
});

test('JS, direct and worker GL isolate upper-unit matrices and generated coordinates', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    call('glActiveTexture', GL.TEXTURE0+14);
    call('glMatrixMode', GL.TEXTURE);
    call('glPushMatrix');
    call('glTranslatef', ...floats(1, 2, 3));
    call('glEnable', GL.TEXTURE_GEN_S);
    call('glEnable', GL.TEXTURE_2D);
    call('glEnable', GL.TEXTURE_3D);
    for (const { bytes } of contexts)
    {
        new Float32Array(bytes.buffer, bytes.byteOffset+0x2000, 4).set([0.25, 0.5, 0.75, 1]);
    }
    call('glTexGenfv', GL.S, GL.OBJECT_PLANE, 0x2000);
    call('glTexEnvfv', GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, 0x2000);
    call('glTexGeni', GL.S, GL.TEXTURE_GEN_MODE, GL.OBJECT_LINEAR);
    call('glTexEnvi', GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, GL.REPLACE);
    for (const unit of [0, 6, 14])
    {
        call('glActiveTexture', GL.TEXTURE0+unit);
        call('glIsEnabled', GL.TEXTURE_GEN_S);
        call('glIsEnabled', GL.TEXTURE_2D);
        call('glIsEnabled', GL.TEXTURE_3D);
        call('glGetTexGeniv', GL.S, GL.TEXTURE_GEN_MODE, out);
        call('glGetTexGendv', GL.S, GL.OBJECT_PLANE, out);
        call('glGetTexEnviv', GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, out);
        call('glGetTexEnvfv', GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, out);
        call('glGetFloatv', GL.TEXTURE_MATRIX, out);
        call('glGetIntegerv', GL.TEXTURE_STACK_DEPTH, out);
    }
    call('glPopMatrix');
    call('glGetFloatv', GL.TEXTURE_MATRIX, out);
});

test('GLSL validates and draws using upper image units without shadowing lower bindings', async t=>{
    const { both, gl, fake, play } = await glslPair(t);
    fake.device.createSampler = descriptor=>({ descriptor });
    const fs = 'uniform sampler2D a; uniform samplerCube b; void main(){'
        +'gl_FragColor=texture2D(a,vec2(0.0))+textureCube(b,vec3(1.0))+textureCube(b,vec3(0.0));}';
    for (const ctx of both)
    {
        const p = glslProgram(ctx, positionVS, fs);
        ctx.glUseProgram(p);
        const set = (name, value)=>
            ctx.uniform(ctx.glGetUniformLocation(p, name), 1, [value], 'i', 1);
        for (const [a, b, valid] of [[15, 15, 0], [8, 15, 1], [0, 15, 1]])
        {
            set('a', a);
            set('b', b);
            ctx.glValidateProgram(p);
            assert.equal(ctx.glGetProgramiv(p, GL.VALIDATE_STATUS)[0], valid);
            assert.equal(ctx.glGetError(), 0);
        }
    }

    const image = face=>record(1000, face, 0, GL.RGBA8, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    const draw = record('glDrawArrays', GL.TRIANGLES, 0, 3);
    play(record('glBindBuffer', GL.ARRAY_BUFFER, 1),
        record('glBufferData', GL.ARRAY_BUFFER, 36, 0, GL.STATIC_DRAW),
        record('glVertexAttribPointerARB', 0, 3, GL.FLOAT, 0, 12, 0),
        record('glEnableVertexAttribArrayARB', 0),
        record('glBindTexture', GL.TEXTURE_2D, 1),
        record('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST),
        image(GL.TEXTURE_2D),
        record('glActiveTextureARB', GL.TEXTURE0+15),
        record('glBindTexture', GL.TEXTURE_CUBE_MAP, 2),
        record('glTexParameteri', GL.TEXTURE_CUBE_MAP, GL.TEXTURE_MIN_FILTER, GL.NEAREST),
        ...Array.from({ length: 6 }, (_, index)=>image(GL.TEXTURE_CUBE_MAP_POSITIVE_X+index)),
        draw, record(1005));
    const id = gl.glGetIntegerv(GL.CURRENT_PROGRAM)[0];
    const loc = gl.glGetUniformLocation(id, 'a');
    gl.uniform(loc, 1, [8], 'i', 1);
    play(record('glActiveTextureARB', GL.TEXTURE0+8),
        record('glBindTexture', GL.TEXTURE_2D, 3),
        record('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST),
        image(GL.TEXTURE_2D), draw, record(1005));
    gl.uniform(loc, 1, [0], 'i', 1);
    play(draw, record(1005));
    assert.deepEqual(fake.errors, []);
    assert.equal(fake.count('draw'), 3);
    assert.equal(fake.count('createRenderPipeline'), 2);
    const groups = fake.of('createBindGroup').map(call=>call.descriptor.entries);
    assert.equal(groups.length, 2);
    const view = (i, binding)=>groups[i].find(entry=>entry.binding === binding).resource;
    assert.notEqual(view(0, 1), view(1, 1));
    assert.equal(view(0, 3), view(1, 3));
    const code = fake.of('createShaderModule').map(call=>call.descriptor.code).join(' ');
    assert.match(code, /textureSample\(glt0, gls0/);
    assert.match(code, /textureSample\(glt1, gls1/);
    assert.match(code, /texture_cube/);
});

test('JS, direct and worker GL allocate, bind, change and retire sampler objects', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const binding = unit=>{
        call('glActiveTexture', GL.TEXTURE0+unit);
        return call('glGetIntegerv', 0x8919, out);
    };
    assert.equal(binding(0), 0);
    call('glGenSamplers', -1, out);
    assert.equal(call('glGenSamplers', 2, out), 1);
    assert.equal(call('glCreateSamplers', 2, out), 3);
    call('glIsSampler', 4);
    call('glIsSampler', 77);
    call('glBindSampler', 16, 1);
    call('glBindSampler', 5, 77);
    call('glBindSampler', 15, 2);
    call('glBindSampler', 13, 3);
    for (const { bytes } of contexts)
    {
        new Uint32Array(bytes.buffer, bytes.byteOffset+0x2000, 4).set([1, 999, 2, 1]);
    }
    call('glBindSamplers', 12, 4, 0x2000);
    call('glBindSamplers', 15, 2, 0);
    assert.deepEqual([12, 13, 14, 15].map(binding), [1, 3, 2, 1]);
    call('glDeleteSamplers', 2, 0x2000);
    assert.deepEqual([12, 13, 14, 15].map(binding), [0, 3, 2, 0]);
    call('glBindSamplers', 13, 2, 0);
    assert.deepEqual([13, 14].map(binding), [0, 0]);
    assert.equal(call('glGenSamplers', 2, out), 1);
    call('glIsSampler', 5);
    call('glBegin', GL.TRIANGLES);
    call('glGenSamplers', 1, out);
    call('glBindSampler', 0, 1);
    call('glEnd');
});

test('JS, direct and worker GL validate sampler filters, wraps, LOD and colours', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    call('glGenSamplers', 1, out);
    const border = GL.TEXTURE_BORDER_COLOR;
    for (const [key, value] of [[GL.TEXTURE_MIN_FILTER, GL.LINEAR_MIPMAP_NEAREST],
        [GL.TEXTURE_MAG_FILTER, GL.NEAREST], [GL.TEXTURE_WRAP_S, GL.CLAMP_TO_EDGE],
        [GL.TEXTURE_WRAP_T, GL.CLAMP_TO_BORDER], [0x8072, GL.MIRRORED_REPEAT],
        [0x884c, 0x884e], [0x884d, GL.GEQUAL], [0x84fe, 2], [0x813a, -2], [0x813b, 7]])
    {
        call('glGetSamplerParameteriv', 1, key, out);
        call('glSamplerParameteri', 1, key, value);
        assert.equal(call('glGetSamplerParameteriv', 1, key, out), value >>> 0);
    }
    for (const { bytes } of contexts)
    {
        new Float32Array(bytes.buffer, bytes.byteOffset+0x2000, 4).set([0.5, 0.25, 0, 1]);
        new Int32Array(bytes.buffer, bytes.byteOffset+0x2100, 4).set([-12, 0, 7, 23]);
    }
    call('glSamplerParameterfv', 1, border, 0x2000);
    call('glGetSamplerParameterfv', 1, border, out);
    call('glGetSamplerParameteriv', 1, border, out);
    call('glSamplerParameterIiv', 1, border, 0x2100);
    call('glGetSamplerParameterIiv', 1, border, out);
    call('glSamplerParameterIuiv', 1, border, 0x2100);
    call('glGetSamplerParameterIuiv', 1, border, out);
    call('glSamplerParameteriv', 1, border, 0x2100);
    call('glGetSamplerParameteriv', 1, border, out);
    call('glSamplerParameterf', 1, 0x813a, ...floats(0.75));
    call('glGetSamplerParameterfv', 1, 0x813a, out);
    call('glSamplerParameteri', 1, GL.TEXTURE_MAG_FILTER, GL.LINEAR_MIPMAP_LINEAR);
    call('glSamplerParameteri', 1, GL.TEXTURE_BASE_LEVEL, 0);
    call('glSamplerParameteri', 1, 0x84fe, 0);
    call('glSamplerParameteri', 1, border, 1);
    call('glSamplerParameteri', 1, 0x884d, GL.TEXTURE_2D);
    call('glSamplerParameteri', 77, GL.TEXTURE_WRAP_S, GL.REPEAT);
    call('glGetSamplerParameteriv', 77, GL.TEXTURE_WRAP_S, out);
    call('glGetSamplerParameteriv', 1, GL.TEXTURE_BASE_LEVEL, out);
});

test('sampler storage grows, keeps bindings and reuses Cellar space for new objects', async t=>{
    const { gl, allocated, owned } = await glslPair(t);
    const count = owned.size;
    assert.equal(gl.glGenSamplers(1)[0], 1);
    gl.samplerParameter(1, GL.TEXTURE_WRAP_S, [GL.CLAMP_TO_EDGE]);
    gl.glBindSampler(15, 1);
    gl.glActiveTexture(GL.TEXTURE0+15);
    const many = gl.glCreateSamplers(127);
    assert.equal(many.at(-1), 128);
    assert.equal(owned.size, count+1);
    assert.equal(gl.glGetIntegerv(0x8919)[0], 1);
    assert.equal(gl.getSamplerParameter(1, GL.TEXTURE_WRAP_S)[0], GL.CLAMP_TO_EDGE);
    const before = allocated();
    for (let i = 0; i<128; i++)
    {
        gl.glDeleteSamplers([1]);
        assert.equal(gl.glGetIntegerv(0x8919)[0], 0);
        assert.equal(gl.glGenSamplers(1)[0], 1);
        assert.equal(gl.getSamplerParameter(1, GL.TEXTURE_WRAP_S)[0], GL.REPEAT);
        gl.glBindSampler(15, 1);
    }
    assert.equal(gl.glGenSamplers((1 << 20) + 1).length, 0);
    assert.equal(gl.glGetError(), GL.OUT_OF_MEMORY);
    assert.equal(allocated(), before);
    assert.equal(owned.size, count+1);
});

test('integer texture queries read command stream state on the active unit', async t=>{
    const { gl, js, send } = await glslPair(t);
    const tex = GL.TEXTURE_2D;
    const env = GL.TEXTURE_ENV;
    const mode = GL.TEXTURE_ENV_MODE;
    const check = ()=>{
        assert.deepEqual([...gl.glGetTexEnviv(env, mode)], js.glGetTexEnviv(env, mode));
        for (const key of [TEX.TEXTURE_COMPARE_FUNC, GL.TEXTURE_SWIZZLE_RGBA, GL.GENERATE_MIPMAP])
        {
            assert.deepEqual([...gl.glGetTexParameteriv(tex, key)],
                js.glGetTexParameteriv(tex, key));
        }
        assert.equal(gl.glGetError(), GL.NO_ERROR);
    };
    send('glBindTexture', tex, 1);
    send('glTexEnvi', env, mode, GL.REPLACE);
    send('glTexParameteri', tex, TEX.TEXTURE_COMPARE_FUNC, GL.GREATER);
    send('glTexParameteri', tex, GL.TEXTURE_SWIZZLE_R, GL.ONE);
    send('glTexParameteri', tex, GL.GENERATE_MIPMAP, 0x1234567);
    check();
    send('glActiveTexture', GL.TEXTURE0+1);
    check();
    send('glBindTexture', tex, 1);
    check();
});

test('JS, direct and worker GL agree on integer texture object state and errors', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const tex = GL.TEXTURE_2D;
    const read = key=>call('glGetTexParameteriv', tex, key, out);
    call('glCreateTextures', tex, 1, out);
    call('glBindTexture', tex, 1);
    for (const [key, initial, value] of [
        [TEX.DEPTH_TEXTURE_MODE, GL.LUMINANCE, GL.INTENSITY],
        [TEX.TEXTURE_COMPARE_MODE, GL.NONE, TEX.COMPARE_REF_TO_TEXTURE],
        [TEX.TEXTURE_COMPARE_FUNC, GL.LEQUAL, GL.NEVER],
        [GL.GENERATE_MIPMAP, 0, 7],
        [GL.TEXTURE_SWIZZLE_A, GL.ALPHA, GL.ZERO],
        [GL.TEXTURE_MAX_LEVEL, 1000, 0x1234567],
    ])
    {
        assert.equal(read(key), initial);
        call('glTexParameteri', tex, key, value);
        assert.equal(call('glGetTextureParameteriv', 1, key, out), value);
        call('glTextureParameteri', 1, key, -1);
        assert.equal(read(key), key === GL.GENERATE_MIPMAP ? 0xffffffff : value);
        call('glGetTexParameterfv', tex, key, out);
    }
    call('glGetTexParameteriv', GL.TEXTURE_CUBE_MAP, TEX.TEXTURE_COMPARE_FUNC, out);
    call('glGetTexParameteriv', GL.TEXTURE_CUBE_MAP_POSITIVE_X, GL.TEXTURE_SWIZZLE_R, out);
    call('glGetTexParameteriv', tex, 0xdead, out);
    for (const { bytes } of contexts)
    {
        new DataView(bytes.buffer, bytes.byteOffset).setUint32(0x2000, 1, true);
    }
    call('glDeleteTextures', 1, 0x2000);
    assert.equal(read(TEX.TEXTURE_COMPARE_FUNC), GL.LEQUAL);
    call('glBindTexture', tex, 1);
    assert.equal(read(GL.TEXTURE_SWIZZLE_A), GL.ALPHA);
});

test('JS, direct and worker GL preserve integer colours and update swizzles atomically', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const src = 0x2000;
    const call = compareGuests(contexts, out);
    const tex = GL.TEXTURE_2D;
    const rgba = GL.TEXTURE_SWIZZLE_RGBA;
    const write = values=>{
        for (const { bytes } of contexts)
        {
            new Int32Array(bytes.buffer, bytes.byteOffset+src, 4).set(values);
        }
    };
    call('glBindTexture', tex, 1);
    call('glGetTexParameteriv', tex, rgba, out);
    write([GL.BLUE, GL.ONE, GL.ZERO, GL.RED]);
    call('glTexParameteriv', tex, rgba, src);
    for (const key of [GL.TEXTURE_SWIZZLE_R, GL.TEXTURE_SWIZZLE_G,
        GL.TEXTURE_SWIZZLE_B, GL.TEXTURE_SWIZZLE_A, rgba])
    {
        call('glGetTextureParameteriv', 1, key, out);
    }
    write([GL.RED, GL.BLUE, GL.GREEN, 0xdead]);
    call('glTextureParameteriv', 1, rgba, src);
    call('glTexParameteri', tex, rgba, GL.RED);
    call('glGetTexParameteriv', tex, rgba, out);
    write([GL.ONE, GL.GREEN, GL.RED, GL.ALPHA]);
    call('glTextureParameteriv', 1, rgba, src);
    call('glTexParameteri', tex, GL.TEXTURE_SWIZZLE_B, GL.ZERO);
    call('glGetTexParameteriv', tex, rgba, out);
    write([-1, 0x12345678, 0x7ffffffe, 0x7fffffff]);
    call('glTexParameteriv', tex, GL.TEXTURE_BORDER_COLOR, src);
    call('glTexParameteri', tex, GL.TEXTURE_BORDER_COLOR, 0);
    const border = GL.TEXTURE_BORDER_COLOR;
    call('glGetTexParameteriv', tex, border, out);
    call('glTexParameterIiv', tex, border, src);
    call('glGetTextureParameterIiv', 1, border, out);
    call('glGetTexParameteriv', tex, border, out);
    call('glTextureParameterIuiv', 1, border, src);
    assert.equal(call('glGetTexParameterIuiv', tex, border, out), 0xffffffff);
    call('glGetTexParameterfv', tex, border, out);
    call('glTexEnviv', GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, src);
    call('glGetTexEnviv', GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, out);
});

test('JS, direct and worker GL keep texture LOD and level ranges for named and bound calls',
    async t=>{
        const call = compareGuests(await libraries(t), 0x3000);
        const tex = GL.TEXTURE_2D;
        call('glCreateTextures', tex, 1, 0x3000);
        call('glBindTexture', tex, 1);
        for (const [key, value] of [[GL.TEXTURE_BASE_LEVEL, 2], [GL.TEXTURE_MAX_LEVEL, 5],
            [GL.TEXTURE_MIN_LOD, -2.25], [GL.TEXTURE_MAX_LOD, 4.5]])
        {
            call('glGetTexParameterfv', tex, key, 0x3000);
            call('glTextureParameterf', 1, key, ...floats(value));
            call('glGetTexParameterfv', tex, key, 0x3000);
            call('glTexParameteri', tex, key, 1);
            assert.equal(call('glGetTextureParameteriv', 1, key, 0x3000), 1);
        }
        call('glTexParameteri', tex, GL.TEXTURE_BASE_LEVEL, -1);
        call('glTextureParameteri', 1, GL.TEXTURE_MAX_LEVEL, -1);
        call('glGetTexParameteriv', tex, GL.TEXTURE_MAX_LEVEL, 0x3000);
    });

function mipmapSources(fake){
    return fake.of('createBindGroup').map(c=>c.descriptor.entries[0].resource)
        .filter(r=>r.viewDescriptor);
}

test('JS, direct and worker GL generate only the selected mip range', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const tex = GL.TEXTURE_2D;
    const width = level=>call('glGetTextureLevelParameteriv', 1, level, GL.TEXTURE_WIDTH, out);
    call('glCreateTextures', tex, 2, out);
    call('glBindTexture', tex, 1);
    for (const { bytes } of contexts) bytes.fill(123, 0x2000, 0x2000+9*5*4);
    call('glTexImage2D', tex, 2, GL.RGBA8, 9, 5, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0x2000);
    call('glTexParameteri', tex, GL.TEXTURE_MAX_LEVEL, 4);
    call('glBindTexture', tex, 2);
    call('glGenerateTextureMipmap', 0);
    call('glGenerateTextureMipmap', 99);
    for (const base of [0, 1, 13, 32, 2])
    {
        call('glTextureParameteri', 1, GL.TEXTURE_BASE_LEVEL, base);
        call('glGenerateTextureMipmap', 1);
        assert.equal(width(3), base === 2 ? 4 : 0);
    }
    assert.equal(call('glGetIntegerv', GL.TEXTURE_BINDING_2D, out), 2);
    assert.deepEqual([0, 1, 2, 3, 4, 5].map(width), [0, 0, 9, 4, 2, 0]);
    call('glBindTexture', tex, 1);
    call('glTexParameteri', tex, GL.TEXTURE_MAX_LEVEL, 1);
    call('glGenerateMipmap', tex);
    assert.equal(width(4), 2);
    call('glTexParameteri', tex, GL.TEXTURE_BASE_LEVEL, 4);
    call('glTexParameteri', tex, GL.TEXTURE_MAX_LEVEL, 1000);
    call('glGenerateMipmap', tex);
    assert.equal(width(5), 1);
    call('glCreateTextures', GL.TEXTURE_2D_MULTISAMPLE, 1, out);
    call('glGenerateTextureMipmap', 3);
    call('glFinish');
    for (const { fake } of contexts.slice(1))
    {
        const sources = mipmapSources(fake);
        const [upload] = fake.of('writeTexture');
        assert.equal(upload.destination.mipLevel, 2);
        assert.equal(upload.destination.texture, sources[0].texture);
        assert.deepEqual(sources.map(r=>r.viewDescriptor.baseMipLevel), [2, 3, 4]);
        assert.deepEqual(fake.of('beginRenderPass').map(c=>
            c.descriptor.colorAttachments[0].view.viewDescriptor.baseMipLevel), [3, 4, 5]);
        assert.deepEqual(fake.of('setScissorRect').map(c=>c.rect),
            [[0, 0, 4, 2], [0, 0, 2, 1], [0, 0, 1, 1]]);
        assert.deepEqual(fake.errors, []);
    }
});

test('bound mip generation reads the default 2D texture and preserves a missing base', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const tex = GL.TEXTURE_2D;
    const width = level=>call('glGetTexLevelParameteriv', tex, level, GL.TEXTURE_WIDTH, out);
    call('glTexImage2D', tex, 0, GL.RGBA8, 8, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0x2000);
    call('glTexParameteri', tex, GL.TEXTURE_BASE_LEVEL, 1);
    call('glGenerateMipmap', tex);
    assert.deepEqual([0, 1, 2, 3].map(width), [8, 0, 0, 0]);
    call('glTexParameteri', tex, GL.TEXTURE_BASE_LEVEL, 0);
    call('glTexParameteri', tex, GL.TEXTURE_MAX_LEVEL, 1);
    call('glGenerateMipmap', tex);
    assert.deepEqual([0, 1, 2, 3].map(width), [8, 4, 0, 0]);
    call('glFinish');
    for (const { fake } of contexts.slice(1))
    {
        const [source] = mipmapSources(fake);
        assert.equal(source.texture, fake.of('writeTexture')[0].destination.texture);
        assert.equal(fake.count('beginRenderPass'), 1);
        assert.deepEqual(fake.errors, []);
    }
});

test('JS, direct and worker GL generate from a separate 1D mip base', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const tex = GL.TEXTURE_1D;
    const width = level=>call('glGetTextureLevelParameteriv', 5, level, GL.TEXTURE_WIDTH, out);
    call('glBindTexture', tex, 5);
    for (const [level, size] of [[0, 3], [2, 8], [3, 7], [5, 6]])
        call('glTexImage1D', tex, level, GL.RGBA8, size, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0x2000);
    call('glTexParameteri', tex, GL.TEXTURE_BASE_LEVEL, 2);
    call('glTexParameteri', tex, GL.TEXTURE_MAX_LEVEL, 4);
    call('glBindTexture', tex, 0);
    call('glGenerateTextureMipmap', 5);
    assert.deepEqual([0, 1, 2, 3, 4, 5].map(width), [3, 0, 8, 4, 2, 6]);
    call('glBindTexture', tex, 5);
    call('glTexParameteri', tex, GL.TEXTURE_BASE_LEVEL, 4);
    call('glTexParameteri', tex, GL.TEXTURE_MAX_LEVEL, 10);
    call('glGenerateMipmap', tex);
    assert.equal(width(5), 1);
    call('glFinish');
    for (const { fake } of contexts.slice(1))
    {
        const sources = mipmapSources(fake);
        const targets = fake.of('beginRenderPass').map(c=>
            c.descriptor.colorAttachments[0].view.texture);
        assert.equal(sources[0].texture, fake.of('writeTexture')[1].destination.texture);
        assert.equal(sources[1].texture, targets[0]);
        assert.equal(sources[2].texture, targets[1]);
        assert.deepEqual(targets.map(r=>r.descriptor.size), [[4, 1, 1], [2, 1, 1], [1, 1, 1]]);
        assert.deepEqual(fake.errors, []);
    }
});

test('JS, direct and worker GL validate cube faces at the selected mip base', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const cube = GL.TEXTURE_CUBE_MAP;
    const face = GL.TEXTURE_CUBE_MAP_POSITIVE_X;
    const image = i=>call('glTexImage2D', face+i, 1, GL.RGBA8, 4, 4, 0,
        GL.RGBA, GL.UNSIGNED_BYTE, 0);
    call('glBindTexture', cube, 1);
    call('glTexParameteri', cube, GL.TEXTURE_BASE_LEVEL, 1);
    call('glTexParameteri', cube, GL.TEXTURE_MAX_LEVEL, 2);
    image(1);
    call('glGenerateTextureMipmap', 1);
    image(0);
    call('glGenerateMipmap', cube);
    for (let i = 2; i < 6; i++) image(i);
    call('glGenerateTextureMipmap', 1);
    for (let i = 0; i < 6; i++)
    {
        assert.equal(call('glGetTexLevelParameteriv', face+i, 2, GL.TEXTURE_WIDTH, out), 2);
        assert.equal(call('glGetTexLevelParameteriv', face+i, 3, GL.TEXTURE_WIDTH, out), 0);
    }
    call('glFinish');
    for (const { fake } of contexts.slice(1))
    {
        const faces = fake.of('beginRenderPass').map(c=>
            c.descriptor.colorAttachments[0].view.viewDescriptor.baseArrayLayer);
        assert.deepEqual(faces, [0, 1, 2, 3, 4, 5]);
        assert.deepEqual(fake.errors, []);
    }
});

test('sample channel maps specialize GLSL for the referenced high unit, not other bindings',
    async t=>{
        const { gl, fake, play } = await glslPair(t);
        fake.device.createSampler = descriptor=>({ descriptor });
        const target = GL.TEXTURE_2D;
        const id = glslProgram(gl, positionVS,
            'uniform sampler2D a; void main(){gl_FragColor=texture2D(a,vec2(0.5));}');
        gl.glUseProgram(id);
        gl.uniform(gl.glGetUniformLocation(id, 'a'), 1, [12], 'i', 1);
        const draw = record('glDrawArrays', GL.TRIANGLES, 0, 3);
        const swap = record(1005);
        const red = source=>record('glTexParameteri', target, GL.TEXTURE_SWIZZLE_R, source);
        play(record('glBindBuffer', GL.ARRAY_BUFFER, 1),
            record('glBufferData', GL.ARRAY_BUFFER, 36, 0, GL.STATIC_DRAW),
            record('glVertexAttribPointerARB', 0, 3, GL.FLOAT, 0, 12, 0),
            record('glEnableVertexAttribArrayARB', 0),
            record('glActiveTexture', GL.TEXTURE0+12),
            record('glBindTexture', target, 1),
            record(1000, target, 0, GL.RGBA8, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0), draw, swap);
        const modules = ()=>fake.of('createShaderModule').map(call=>call.descriptor.code);
        assert.equal(modules().length, 1);
        play(red(GL.ALPHA), draw, swap);
        assert.equal(modules().length, 2);
        assert.match(modules()[1],
            /let (t\d): vec4<f32> = textureSample\(glt0, .*\s*.* = vec4<f32>\(\1\.a, \1\.g, \1\.b, \1\.a\);/);
        play(record('glActiveTexture', GL.TEXTURE0),
            record('glBindTexture', target, 2), red(GL.ONE), draw, swap,
            record('glActiveTexture', GL.TEXTURE0+12), red(GL.RED), draw, swap,
            red(GL.ALPHA), draw, swap);
        assert.equal(modules().length, 2);
        assert.equal(fake.count('draw'), 5);
        assert.deepEqual(fake.errors, []);
    });

test('sample channel maps restore RGB DXT1 alpha before swizzling on direct and worker GL',
    async t=>{
        const contexts =
            await libraries(t, undefined, [], { features: ['texture-compression-bc'] });
        const target = GL.TEXTURE_2D;
        for (const { call, bytes, fake } of contexts.slice(1))
        {
            const draw = ()=>{
                call('glBegin', GL.TRIANGLES);
                for (const [x, y] of [[-1, -1], [1, -1], [0, 1]])
                {
                    call('glVertex2f', ...floats(x, y));
                }
                call('glEnd');
                call('glFlush');
                assert.equal(call('glGetError'), GL.NO_ERROR);
            };
            call('glBindTexture', target, 1);
            call('glEnable', target);
            call('glTexParameteri', target, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
            bytes.set([0, 0, 255, 255, 255, 255, 255, 255], 4096);
            call('glCompressedTexImage2DARB', target, 0, 0x83f0, 4, 4, 0, 8, 4096);
            draw();
            call('glTexParameteri', target, GL.TEXTURE_SWIZZLE_R, GL.ALPHA);
            draw();
            call('glCompressedTexImage2DARB', target, 0, 0x83f1, 4, 4, 0, 8, 4096);
            draw();
            const code = fake.of('createShaderModule').map(c=>c.descriptor.code);
            assert.equal(code.length, 3);
            assert.match(code[0], /vec4f\(c\.r,c\.g,c\.b,1\.\)/);
            assert.match(code[1], /vec4f\(1\.,c\.g,c\.b,1\.\)/);
            assert.match(code[2], /vec4f\(c\.a,c\.g,c\.b,c\.a\)/);
            assert.deepEqual(fake.errors, []);
        }
    });

test('GLSL uses opaque black for missing images and fixed draws skip incomplete units', async t=>{
    const { gl, fake, play } = await glslPair(t);
    const sampled = [];
    fake.device.createSampler = descriptor=>{
        sampled.push(descriptor);
        return { descriptor };
    };
    const tex = GL.TEXTURE_2D;
    const draw = record('glDrawArrays', GL.TRIANGLES, 0, 3);
    const swap = record(1005);
    const image = (level, size)=>record(1000, tex, level, GL.RGBA8, size, size, 0,
        GL.RGBA, GL.UNSIGNED_BYTE, 0);
    play(record('glBindBuffer', GL.ARRAY_BUFFER, 1),
        record('glBufferData', GL.ARRAY_BUFFER, 36, 0, GL.STATIC_DRAW),
        record('glVertexPointer', 3, GL.FLOAT, 12, 0),
        record('glEnableClientState', GL.VERTEX_ARRAY),
        record('glEnable', tex), draw, swap);
    assert.equal(sampled.length, 0);
    assert.equal(gl.glIsEnabled(tex), 1);
    const id = glslProgram(gl, positionVS,
        'uniform sampler2D a; void main(){gl_FragColor=texture2D(a,vec2(0.5));}');
    gl.glUseProgram(id);
    play(draw, swap);
    assert.equal(fake.count('writeTexture'), 1);
    assert.deepEqual([...fake.of('writeTexture')[0].bytes], [0, 0, 0, 255]);
    play(record('glBindTexture', tex, 1), image(0, 2), draw, swap);
    assert.equal(fake.count('writeTexture'), 1);
    const groups = ()=>fake.of('createBindGroup').map(call=>call.descriptor.entries)
        .filter(group=>group.length === 3);
    assert.equal(groups().length, 1);
    play(image(1, 1), draw, swap);
    assert.equal(groups().length, 2);
    play(record('glTexParameteri', tex, GL.TEXTURE_BASE_LEVEL, 1), draw, swap);
    assert.equal(groups().length, 3);
    assert.notEqual(groups()[1][1].resource, groups()[2][1].resource);
    play(record('glTexParameteri', tex, GL.TEXTURE_BASE_LEVEL, 0),
        record('glTexParameteri', tex, GL.TEXTURE_MIN_LOD, 1), draw, swap);
    assert.equal(sampled.at(-1).lodMinClamp, 1);
    const [sampler] = gl.glGenSamplers(1);
    gl.glBindSampler(0, sampler);
    gl.samplerParameter(sampler, GL.TEXTURE_MIN_LOD, [0.25]);
    gl.samplerParameter(sampler, GL.TEXTURE_MAX_LOD, [0.75]);
    play(draw, swap);
    assert.equal(sampled.at(-1).lodMinClamp, 0.25);
    assert.equal(sampled.at(-1).lodMaxClamp, 0.75);
    assert.deepEqual(fake.errors, []);
});

test('cube sampling stays black until all faces exist, then follows the maximum level', async t=>{
    const { gl, fake, play } = await glslPair(t);
    fake.device.createSampler = descriptor=>({ descriptor });
    const target = GL.TEXTURE_CUBE_MAP;
    const id = glslProgram(gl, positionVS,
        'uniform samplerCube a; void main(){gl_FragColor=textureCube(a,vec3(1.0));}');
    gl.glUseProgram(id);
    const draw = record('glDrawArrays', GL.TRIANGLES, 0, 3);
    const swap = record(1005);
    const face = i=>record(1000, GL.TEXTURE_CUBE_MAP_POSITIVE_X+i, 0, GL.RGBA8, 2, 2, 0,
        GL.RGBA, GL.UNSIGNED_BYTE, 0);
    play(record('glBindBuffer', GL.ARRAY_BUFFER, 1),
        record('glBufferData', GL.ARRAY_BUFFER, 36, 0, GL.STATIC_DRAW),
        record('glVertexAttribPointerARB', 0, 3, GL.FLOAT, 0, 12, 0),
        record('glEnableVertexAttribArrayARB', 0),
        record('glBindTexture', target, 1),
        face(0), face(1), face(2), face(3), face(4), draw, swap);
    const [write] = fake.of('writeTexture');
    assert.deepEqual(write.size, [1, 1, 6]);
    assert.deepEqual([...write.bytes], Array(6).fill([0, 0, 0, 255]).flat());
    const groups = ()=>fake.of('createBindGroup').map(call=>call.descriptor.entries)
        .filter(group=>group.length === 3);
    play(record('glTexParameteri', target, GL.TEXTURE_MAX_LEVEL, 0), draw, swap);
    assert.equal(groups().length, 1);
    play(face(5), draw, swap);
    assert.equal(groups().length, 2);
    assert.notEqual(groups()[0][1].resource, groups()[1][1].resource);
    play(record('glTexParameteri', target, GL.TEXTURE_MAX_LEVEL, 1), draw, swap);
    assert.equal(groups().length, 2);
    assert.equal(fake.count('writeTexture'), 1);
    assert.deepEqual(fake.errors, []);
});

test('JS, direct and worker GL reject compressed 1D uploads before reading pixels', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 0x3000, tex = GL.TEXTURE_1D;
    const call = compareGuests(contexts, out);
    // The recorder can validate locally, so also exercise the worker itself.
    played.glCompressedTexImage1DARB(tex);
    assert.equal(played.glGetError(), GL.INVALID_ENUM);
    played.glBegin(GL.POINTS);
    played.glCompressedTexSubImage1DARB(tex);
    played.glEnd();
    assert.equal(played.glGetError(), GL.INVALID_OPERATION);
    call('glBindTexture', tex, 7);
    call('glTexImage1D', tex, 0, GL.RGBA8, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    for (const suffix of ['', 'ARB'])
    {
        const image = 'glCompressedTexImage1D'+suffix;
        const sub = 'glCompressedTexSubImage1D'+suffix;
        for (const target of [tex, GL.PROXY_TEXTURE_1D, GL.TEXTURE_2D])
        {
            call(image, target, 0, 0x83f1, 8, 0, 16, 0xffffffff);
            call(sub, target, 0, 0, 4, 0x83f1, 8, 0xffffffff);
        }
        for (const lib of contexts)
        {
            lib.call(image, tex, -1, 0, -1, 1, -1, 0);
            assert.equal(lib.call('glGetError'), GL.INVALID_ENUM);
            lib.call('glBegin', GL.POINTS);
            lib.call(sub, tex, 0, 0, 4, 0x83f1, 8, 0);
            lib.call('glEnd');
            assert.equal(lib.call('glGetError'), GL.INVALID_OPERATION);
            assert.equal(lib.call('glGetError'), GL.NO_ERROR);
            for (const mode of [GL.COMPILE, GL.COMPILE_AND_EXECUTE])
            {
                lib.call('glNewList', 1, mode);
                lib.call(image, tex, 0, 0x83f1, 8, 0, 16, 0xffffffff);
                lib.call('glEndList');
                assert.equal(lib.call('glGetError'), GL.INVALID_ENUM);
                lib.call('glCallList', 1);
                assert.equal(lib.call('glGetError'), GL.INVALID_ENUM);
            }
        }
    }
    assert.equal(call('glGetTexLevelParameteriv', tex, 0, GL.TEXTURE_WIDTH, out), 4);
    assert.equal(call('glGetTexLevelParameteriv', tex, 0, GL.TEXTURE_COMPRESSED, out), 0);
});

test('JS, direct and worker GL keep 1D image uploads and bindings independent', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000, input = 0x2000;
    const call = compareGuests(contexts, out);
    const tex = GL.TEXTURE_1D;
    const bytes = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
    for (const lib of contexts) lib.bytes.set(bytes, input);
    const image = (target, width, address)=>call('glTexImage1D', target, 0, GL.RGBA8, width,
        0, GL.RGBA, GL.UNSIGNED_BYTE, address);
    const width = target=>call('glGetTexLevelParameteriv', target, 0, GL.TEXTURE_WIDTH, out);
    image(tex, 7, 0);
    call('glBindTexture', GL.TEXTURE_2D, 9);
    call('glBindTexture', tex, 9);
    call('glBindTexture', tex, 7);
    assert.equal(call('glGetIntegerv', GL.TEXTURE_BINDING_1D, out), 7);
    assert.equal(call('glGetIntegerv', GL.TEXTURE_BINDING_2D, out), 9);
    image(tex, 4, input);
    image(GL.TEXTURE_2D, 2, input);
    assert.equal(width(tex), 4);
    assert.equal(width(GL.TEXTURE_2D), 0);
    assert.equal(call('glGetTexLevelParameteriv', tex, 0, GL.TEXTURE_HEIGHT, out), 1);
    for (const [target, level, x, w] of [[tex, 0, 1, 2], [tex, 0, -1, 1], [tex, 0, 4, 1],
        [tex, 1, 0, 1],
        [tex, 0, 4, 0], [GL.PROXY_TEXTURE_1D, 0, 0, 1], [GL.TEXTURE_2D, 0, 0, 1]])
        call('glTexSubImage1D', target, level, x, w, GL.BGRA, GL.UNSIGNED_BYTE, input+4);
    call('glActiveTexture', GL.TEXTURE0+12);
    assert.equal(width(tex), 7);
    call('glBindTextureUnit', 12, 7);
    assert.equal(width(tex), 4);
    for (const { fake, bytes: data } of contexts.slice(1))
    {
        const [full, patch] = fake.of('writeTexture');
        assert.equal(fake.count('writeTexture'), 2);
        assert.deepEqual([...full.bytes], [...data.slice(input, input+16)]);
        assert.deepEqual([...patch.bytes], [7, 6, 5, 8, 11, 10, 9, 12]);
        assert.equal(full.destination.texture, patch.destination.texture);
        assert.deepEqual(Object.values(patch.destination.origin), [1, 0, 0]);
        assert.deepEqual(fake.errors, []);
    }
    for (const lib of contexts) lib.bytes.set([7, 0, 0, 0], input);
    call('glDeleteTextures', 1, input);
    assert.equal(width(tex), 7);
    call('glActiveTexture', GL.TEXTURE0);
    assert.equal(call('glGetIntegerv', GL.TEXTURE_BINDING_1D, out), 0);
});

test('JS, direct and worker GL retain independent mutable 1D levels', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000, input = 0x2000;
    const call = compareGuests(contexts, out);
    const tex = GL.TEXTURE_1D;
    const image = (level, width, border, fmt = GL.RGBA)=>call('glTexImage1D', tex, level,
        fmt, width, border, GL.RGBA, GL.UNSIGNED_BYTE, input);
    const get = key=>call('glGetTexLevelParameteriv', tex, 3, key, out);
    call('glBindTexture', tex, 5);
    for (const lib of contexts) lib.bytes.set([11, 22, 33, 44, 55, 66, 77, 88], input);
    call('glPixelStorei', GL.UNPACK_SKIP_PIXELS, 1);
    image(3, 3, 1);
    image(0, 4, 0, GL.RGBA8);
    for (const args of [[3, -1, 0], [3, 8193, 0], [3, 1, 2], [3, 1, 0, 0xdead], [14, 1, 0],
        [-1, 1, 0]])
        image(...args);
    assert.equal(get(GL.TEXTURE_WIDTH), 3);
    assert.equal(get(GL.TEXTURE_BORDER), 1);
    assert.equal(get(GL.TEXTURE_INTERNAL_FORMAT), GL.RGBA);
    call('glTexSubImage1D', tex, 3, 2, 1, GL.RGBA, GL.UNSIGNED_BYTE, input);
    for (const { fake } of contexts.slice(1))
    {
        const [mip, base, patch] = fake.of('writeTexture');
        assert.equal(fake.count('writeTexture'), 3);
        assert.notEqual(mip.destination.texture, base.destination.texture);
        assert.equal(mip.destination.texture, patch.destination.texture);
        assert.deepEqual([...patch.bytes], [55, 66, 77, 88]);
        assert.deepEqual(Object.values(patch.destination.origin), [2, 0, 0]);
        assert.deepEqual(fake.errors, []);
    }
    image(3, 0, 0);
    assert.equal(get(GL.TEXTURE_WIDTH), 0);
    assert.equal(get(GL.TEXTURE_HEIGHT), 1);
    call('glTexStorage1D', tex, 2, GL.RGBA8, 8);
    assert.equal(get(GL.TEXTURE_HEIGHT), 0);
});

test('JS, direct and worker GL upload 1D images from unpack buffer offsets', async t=>{
    const contexts = await libraries(t);
    const call = compareGuests(contexts, 0x3000);
    const tex = GL.TEXTURE_1D, unpack = GL.PIXEL_UNPACK_BUFFER;
    const bytes = [15, 25, 35, 45, 50, 60, 70, 80];
    for (const lib of contexts) lib.bytes.set(bytes, 0x2004);
    call('glBindBuffer', unpack, 1);
    call('glBufferData', unpack, 12, 0x2000, GL.STATIC_DRAW);
    call('glBindTexture', tex, 1);
    call('glTexImage1D', tex, 0, GL.RGBA, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, 4);
    for (const offset of [0, 8, 9])
        call('glTexSubImage1D', tex, 0, 0, 1, GL.RGBA, GL.UNSIGNED_BYTE, offset);
    for (const { fake } of contexts.slice(1))
    {
        assert.deepEqual(fake.of('writeTexture').map(write=>[...write.bytes]),
            [bytes, bytes.slice(4)]);
        assert.deepEqual(fake.errors, []);
    }
});

test('JS, direct and worker GL validate immutable 1D chains and independent proxies', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const tex = GL.TEXTURE_1D, proxy = GL.PROXY_TEXTURE_1D;
    const width = (target, level)=>call('glGetTexLevelParameteriv', target, level,
        GL.TEXTURE_WIDTH, out);
    call('glTexStorage1D', tex, 1, GL.RGBA8, 8);
    call('glCreateTextures', tex, 1, out);
    call('glBindTexture', tex, 1);
    for (const [target, levels, fmt, w] of [[GL.TEXTURE_2D, 1, GL.RGBA8, 4], [tex, 1, GL.RGBA, 4],
        [tex, 0, GL.RGBA8, 4], [tex, 4, GL.RGBA8, 4], [tex, 1, GL.RGBA8, 0],
        [tex, 1, GL.RGBA8, 8193]])
        call('glTexStorage1D', target, levels, fmt, w);
    call('glTexStorage1D', tex, 3, GL.RGBA8, 7);
    assert.equal(call('glGetTexParameteriv', tex, 0x912f, out), 1);
    assert.equal(call('glGetTextureParameteriv', 1, 0x82df, out), 3);
    assert.deepEqual([0, 1, 2, 3].map(level=>width(tex, level)), [7, 3, 1, 0]);
    call('glTexStorage1D', tex, 1, GL.RGBA8, 2);
    call('glTexImage1D', tex, 0, GL.RGBA, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    call('glTexSubImage1D', tex, 1, 2, 1, GL.RGBA, GL.UNSIGNED_BYTE, 0x2000);
    call('glTexImage1D', proxy, 2, GL.RGBA, 5, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0xffffffff);
    assert.equal(width(proxy, 2), 5);
    assert.equal(width(GL.PROXY_TEXTURE_2D, 2), 0);
    call('glTexStorage1D', proxy, 2, GL.RGBA8, 8);
    assert.equal(width(proxy, 2), 0);
    assert.equal(width(proxy, 1), 4);
    call('glTexStorage1D', proxy, 1, GL.RGBA8, 1<<20);
    assert.equal(width(proxy, 1), 0);
    assert.equal(width(tex, 0), 7);
    for (const { fake } of contexts.slice(1))
    {
        assert.equal(fake.count('writeTexture'), 1);
        const [patch] = fake.of('writeTexture');
        assert.equal(patch.destination.mipLevel, 1);
        assert.deepEqual(Object.values(patch.destination.origin), [2, 0, 0]);
        assert.deepEqual(fake.errors, []);
    }
});

test('JS, direct and worker GL allocate immutable mip chains and reject redefinitions', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const tex = GL.TEXTURE_2D;
    const cube = GL.TEXTURE_CUBE_MAP;
    call('glTexStorage2D', tex, 1, GL.RGBA8, 8, 2);
    call('glCreateTextures', tex, 2, out);
    call('glCreateTextures', cube, 1, out);
    call('glBindTexture', tex, 1);
    call('glBindTexture', cube, 3);
    for (const [target, levels, fmt, w, h] of [
        [GL.TEXTURE_3D, 1, GL.RGBA8, 8, 2], [tex, 1, GL.RGBA, 8, 2],
        [tex, 1, TEX.COMPRESSED_RED, 8, 2], [tex, 0, GL.RGBA8, 8, 2],
        [tex, 5, GL.RGBA8, 8, 2], [tex, 1, GL.RGBA8, 8, 0],
        [tex, 1, GL.RGBA8, 1<<20, 2], [cube, 1, TEX.R8, 8, 2],
    ])
    {
        call('glTexStorage2D', target, levels, fmt, w, h);
    }
    call('glTextureStorage2D', 0xdead, 1, GL.RGBA8, 1, 1);
    assert.equal(call('glGetTexParameteriv', tex, 0x912f, out), 0);
    call('glTexStorage2D', tex, 3, TEX.RGBA16F, 8, 2);
    assert.equal(call('glGetTexParameteriv', tex, 0x912f, out), 1);
    assert.equal(call('glGetTextureParameteriv', 1, 0x82df, out), 3);
    for (const level of [0, 1, 2, 3])
    {
        for (const key of [GL.TEXTURE_WIDTH, GL.TEXTURE_HEIGHT, GL.TEXTURE_INTERNAL_FORMAT])
            call('glGetTexLevelParameteriv', tex, level, key, out);
    }
    call('glTexStorage2D', tex, 1, GL.RGBA8, 1, 1);
    call('glTexImage2D', tex, 0, GL.RGBA8, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    call('glTexSubImage2D', tex, 2, 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, 0x2000);
    for (const [level, x, width] of [[2, 1, 2], [3, 0, 1], [1, -1, 1], [0, 0, 0]])
    {
        call('glTexSubImage2D', tex, level, x, 0, width, 1, GL.RGBA, GL.UNSIGNED_BYTE, 0x2000);
    }
    call('glTextureStorage2D', 2, 2, GL.RGBA8, 4, 2);
    call('glTextureStorage2D', 3, 2, TEX.R8, 4, 4);
    assert.equal(call('glGetIntegerv', GL.TEXTURE_BINDING_2D, out), 1);
    assert.equal(call('glGetTextureLevelParameteriv', 2, 1, GL.TEXTURE_WIDTH, out), 2);
    for (let face = 0; face<6; face++)
    {
        assert.equal(call('glGetTexLevelParameteriv', GL.TEXTURE_CUBE_MAP_POSITIVE_X+face,
            1, GL.TEXTURE_WIDTH, out), 2);
    }
    call('glBegin', GL.TRIANGLES);
    call('glTexStorage2D', tex, 1, GL.RGBA8, 1, 1);
    call('glEnd');
});

test('JS, direct and worker GL proxy storage clears stale levels on a smaller request', async t=>{
    const out = 0x3000;
    const call = compareGuests(await libraries(t), out);
    for (const proxy of [0x8064, 0x851b])
    {
        for (const [levels, size] of [[4, 16], [1, 4], [1, 1<<20]])
        {
            call('glTexStorage2D', proxy, levels, GL.RGBA8, size, size);
            for (const level of [0, 1, 2, 3])
                call('glGetTexLevelParameteriv', proxy, level, GL.TEXTURE_WIDTH, out);
        }
    }
});

test('JS, direct and worker GL accept named texture updates without changing the active binding',
    async t=>{
        const out = 0x3000;
        const contexts = await libraries(t);
        const call = compareGuests(contexts, out);
        const tex = GL.TEXTURE_2D;
        call('glCreateTextures', tex, 3, out);
        call('glCreateTextures', GL.TEXTURE_CUBE_MAP, 1, out);
        call('glBindTexture', tex, 1);
        call('glTextureStorage2D', 2, 3, GL.RGBA8, 4, 4);
        call('glTextureStorage2D', 3, 1, 0x83f1, 4, 4);
        call('glTextureStorage2D', 4, 1, GL.RGBA8, 2, 2);
        for (const { bytes } of contexts) bytes.fill(31, 0x2000, 0x2080);
        const update = (id, level, x)=>call('glTextureSubImage2D', id, level, x, 0,
            1, 1, GL.RGBA, GL.UNSIGNED_BYTE, 0x2000);
        update(2, 1, 1);
        update(2, 1, 2);
        update(2, 4, 0);
        update(4, 0, 0);
        update(77, 0, 0);
        call('glTextureSubImage3D', 4, 0, 0, 0, 1, 2, 2, 3, GL.RGBA,
            GL.UNSIGNED_BYTE, 0x2000);
        call('glCompressedTextureSubImage2D', 3, 0, 0, 0, 4, 4, 0x83f1, 8, 0x2000);
        assert.equal(call('glGetIntegerv', GL.TEXTURE_BINDING_2D, out), 1);
    });

test('named block uploads preserve face offsets, row alignment and mip destinations', ()=>{
    const memory = new Uint8Array(4096);
    const { state, wasm, play, fake, target } = sink({
        view: (at, n)=>memory.subarray(at, at+n),
    }, true);
    const at = state.byteOffset;
    assert.equal(play(0, record('glBindTexture', GL.TEXTURE_2D, 1),
        record('glBindTexture', GL.TEXTURE_CUBE_MAP, 2)), 2);
    wasm.storage_2d(at, 2, 1, 3, GL.RGBA8, 4, 4, false);
    wasm.storage_2d(at, 2, 2, 2, GL.RGBA8, 4, 4, false);
    assert.equal(fake.count('writeTexture'), 0);
    memory.set([3, 5, 6, 8], 128);
    wasm.named_sub_image(at, 2, 1, 1, 1, 0, 0, 1, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, 128, false);
    wasm.pixel_store(at, GL.UNPACK_ALIGNMENT, 8);
    wasm.pixel_store(at, 0x806e, 3);
    for (let i = 0; i<3; i++) memory.fill(i+10, 256+24*i, 260+24*i);
    wasm.named_sub_image(at, 3, 2, 0, 0, 1, 2, 1, 1, 3, GL.RGBA, GL.UNSIGNED_BYTE, 256, false);
    const [image, ...faces] = fake.of('writeTexture');
    assert.equal(image.destination.mipLevel, 1);
    assert.deepEqual(Object.values(image.destination.origin), [1, 0, 0]);
    assert.deepEqual([...image.bytes], [3, 5, 6, 8]);
    assert.equal(faces.length, 3);
    for (const [k, face] of faces.entries())
    {
        assert.deepEqual(Object.values(face.destination.origin), [0, 1, 2+k]);
        assert.deepEqual([...face.bytes], Array(4).fill(10+k));
        assert.notEqual(face.destination.texture, image.destination.texture);
    }
    assert.equal(wasm.error(at, 0, 1), 0);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('JS, direct and worker GL validate sync objects, status and wait timeouts', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const fence = SYNC.SYNC_GPU_COMMANDS_COMPLETE;
    call('glFenceSync', 0x1234, 0);
    call('glFenceSync', fence, 1);
    const names = contexts.map(ctx=>ctx.call('glFenceSync', fence, 0));
    assert.deepEqual(names, [1, 1, 1]);
    await Promise.resolve();
    const [name] = names;
    call('glIsSync', name);
    call('glIsSync', 0);
    for (const key of [SYNC.OBJECT_TYPE, SYNC.SYNC_CONDITION, SYNC.SYNC_FLAGS,
        SYNC.SYNC_STATUS, GL.DEPTH_FUNC])
    {
        call('glGetSynciv', name, key, 1, out+4, out);
    }
    call('glGetSynciv', name, SYNC.SYNC_FLAGS, 0, out+4, out);
    call('glClientWaitSync', name, 0, 0, 0);
    call('glClientWaitSync', name, 2, 0, 0);
    call('glWaitSync', name, 0, 1, 0);
    call('glWaitSync', name, 1, -1, -1);
    call('glWaitSync', name, 0, -1, -1);
    call('glDeleteSync', 0);
    call('glDeleteSync', name);
    call('glDeleteSync', name);
    call('glClientWaitSync', name, 0, 0, 0);
    call('glGetSynciv', name, SYNC.SYNC_STATUS, 1, out+4, out);
    call('glBegin', GL.TRIANGLES);
    call('glFenceSync', fence, 0);
    call('glEnd');
});

test('direct GL and JS fences follow command replay on poll, wait, flush and swap', async t=>{
    const { gl, play, fake } = await glslPair(t);
    const reference = createFakeDevice();
    const renderer = createGpuRenderer({
        backend: createBackend({ device: reference.device, queue: reference.queue,
            scratches: name=>roomy.api.scratch(name), presentTo(){} }),
        createSampler: descriptor=>({ descriptor }),
    });
    const js = createGlContext({ run: glRun, gpu: renderer });
    js.attach({ width: 64, height: 32, depthBits: 24 });
    t.after(()=>js.destroy());
    let hardwareWaits = 0;
    fake.queue.onSubmittedWorkDone = ()=>{ hardwareWaits++; return Promise.resolve(); };
    for (const ctx of [js, gl])
    {
        const clear = ()=>ctx === js ? js.glClear(GL.COLOR_BUFFER_BIT)
            : play(record('glClear', GL.COLOR_BUFFER_BIT));
        const fence = ()=>ctx.glFenceSync(SYNC.SYNC_GPU_COMMANDS_COMPLETE, 0);
        const status = sync=>ctx.glGetSynciv(sync, SYNC.SYNC_STATUS)[0];
        clear();
        const first = fence();
        clear();
        assert.equal(status(first), SYNC.UNSIGNALED);
        assert.equal(ctx.glClientWaitSync(first, 0, 0), SYNC.TIMEOUT_EXPIRED);
        await Promise.resolve();
        assert.equal(status(first), SYNC.UNSIGNALED);
        const wait = ctx.glClientWaitSync(first, 0, 1e9);
        assert.ok(wait instanceof Promise);
        assert.equal(await wait, SYNC.CONDITION_SATISFIED);
        assert.equal(status(first), SYNC.SIGNALED);
        assert.equal(ctx.glClientWaitSync(first, 0, 0), SYNC.ALREADY_SIGNALED);
        const second = fence();
        clear();
        const third = fence();
        assert.equal(ctx.glClientWaitSync(second, 1, 0), SYNC.TIMEOUT_EXPIRED);
        assert.equal(status(third), SYNC.UNSIGNALED, ctx === js ? 'JS' : 'Rust');
        await renderer.settled();
        assert.equal(status(second), SYNC.SIGNALED);
        assert.equal(status(third), SYNC.SIGNALED);
        clear();
        const fourth = fence();
        if (ctx === js)
        {
            renderer.present(js);
        }
        else
        {
            play(record(1005));
        }
        await renderer.settled();
        assert.equal(status(fourth), SYNC.SIGNALED);
        clear();
        const fifth = fence();
        const pending = ctx.glClientWaitSync(fifth, 1, TIMEOUT_IGNORED);
        ctx.glDeleteSync(fifth);
        assert.equal(await pending, SYNC.CONDITION_SATISFIED);
        assert.equal(ctx.glIsSync(fifth), 0);
        assert.equal(ctx.glGetError(), 0);
    }
    assert.equal(hardwareWaits, 0);
});

test('sync storage releases deleted names, never aliases a pending wait and reuses Cellar',
    async t=>{
        const { gl, allocated, owned, play } = await glslPair(t);
        const initial = owned.size;
        const make = ()=>gl.glFenceSync(SYNC.SYNC_GPU_COMMANDS_COMPLETE, 0);
        const ids = Array.from({ length: 256 }, make);
        assert.equal(owned.size, initial+1);
        for (const id of ids)
        {
            if (id%2)
            {
                gl.glDeleteSync(id);
            }
        }
        const cursor = allocated();
        for (const id of ids) assert.equal(gl.glIsSync(id), 1-id%2);
        for (let k = 0; k<128; k++) assert.equal(make(), 257+k);
        assert.equal(allocated(), cursor);
        await Promise.resolve();
        assert.equal(gl.glClientWaitSync(384, 0, 0), SYNC.ALREADY_SIGNALED);
        play(record('glClear', GL.COLOR_BUFFER_BIT));
        const first = make();
        const wait = gl.glClientWaitSync(first, 1, 1000000);
        gl.glDeleteSync(first);
        play(record('glClear', GL.COLOR_BUFFER_BIT));
        const next = make();
        assert.notEqual(first, next);
        assert.equal(await wait, SYNC.CONDITION_SATISFIED);
        assert.equal(gl.glClientWaitSync(next, 0, 0), SYNC.TIMEOUT_EXPIRED);
        gl.glFlush();
        await Promise.resolve();
        assert.equal(gl.glClientWaitSync(next, 0, 0), SYNC.ALREADY_SIGNALED);
    });

test('glGetTexImage packs colour words like JS in direct and worker GL', async t=>{
    const contexts = await libraries(t);
    const input = 0x2000, out = 0x3000, end = out+256;
    const tex = GL.TEXTURE_2D, array = TEX.TEXTURE_2D_ARRAY;
    const source = [0, 0, 0, 255, 255, 17, 128, 0, 1, 2, 3, 127,
        127, 254, 63, 128, 37, 168, 230, 42, 220, 91, 4, 201];
    for (const { call, bytes } of contexts)
    {
        bytes.set(source, input);
        call('glBindTexture', tex, 1);
        call('glTexImage2D', tex, 0, GL.RGBA8, 3, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, input);
        call('glBindTexture', array, 2);
        call('glTexImage3D', array, 0, GL.RGBA8, 3, 1, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, input);
        call('glPixelStorei', GL.PACK_ALIGNMENT, 8);
        call('glPixelStorei', GL.PACK_ROW_LENGTH, 5);
        call('glPixelStorei', GL.PACK_SKIP_ROWS, 1);
        call('glPixelStorei', GL.PACK_SKIP_PIXELS, 1);
        call('glPixelStorei', GL.PACK_SWAP_BYTES, 1);
        call('glPixelStorei', TEX.PACK_IMAGE_HEIGHT, 3);
        call('glPixelStorei', TEX.PACK_SKIP_IMAGES, 1);
        assert.equal(call('glGetError'), GL.NO_ERROR);
    }
    const read = async(target, format, type, error = GL.NO_ERROR)=>{
        let expected;
        for (const { call, bytes } of contexts)
        {
            bytes.fill(0xcc, out, end);
            await call('glGetTexImage', target, 0, format, type, out);
            const label = [target, format, type].map(n=>n.toString(16)).join('/');
            assert.equal(call('glGetError'), error, label);
            const result = bytes.slice(out, end);
            if (expected)
            {
                assert.deepEqual(result, expected, label);
            }
            else
            {
                expected = result;
            }
        }
        assert.equal(expected[0], error ? 0xcc : 0);
        assert.equal(expected.at(-1), 0xcc);
        if (error)
        {
            assert.ok(expected.every(n=>n === 0xcc));
        }
        return expected;
    };
    for (const target of [tex, array])
    {
        for (const type of [GL.UNSIGNED_BYTE_3_3_2, TEX.UNSIGNED_BYTE_2_3_3_REV,
            GL.UNSIGNED_SHORT_5_6_5, GL.UNSIGNED_SHORT_5_6_5_REV,
            TEX.UNSIGNED_INT_10F_11F_11F_REV, TEX.UNSIGNED_INT_5_9_9_9_REV])
            await read(target, GL.RGB, type);
        for (const type of [GL.UNSIGNED_SHORT_4_4_4_4, GL.UNSIGNED_SHORT_4_4_4_4_REV,
            GL.UNSIGNED_SHORT_5_5_5_1, GL.UNSIGNED_SHORT_1_5_5_5_REV,
            GL.UNSIGNED_INT_8_8_8_8, GL.UNSIGNED_INT_8_8_8_8_REV,
            GL.UNSIGNED_INT_10_10_10_2, GL.UNSIGNED_INT_2_10_10_10_REV])
        {
            await read(target, GL.RGBA, type);
            await read(target, GL.BGRA, type);
        }
        for (const format of [GL.RGBA, GL.BGR, TEX.RGB_INTEGER])
            await read(target, format, GL.UNSIGNED_SHORT_5_6_5, GL.INVALID_OPERATION);
        await read(target, GL.RGB, GL.UNSIGNED_SHORT_4_4_4_4, GL.INVALID_OPERATION);
        await read(target, GL.RGBA, GL.UNSIGNED_INT_24_8, GL.INVALID_OPERATION);
        await read(target, GL.RGB, TEX.FLOAT_32_UNSIGNED_INT_24_8_REV, GL.INVALID_OPERATION);
        await read(target, 0xffff, GL.UNSIGNED_SHORT_4_4_4_4, GL.INVALID_ENUM);
    }
    for (const { call } of contexts)
    {
        call('glGenTextures', 2, 512);
        call('glBindTexture', array, 3);
        call('glTexStorage3D', array, 1, GL.RGBA8, 3, 1, 2);
        call('glTexSubImage3D', array, 0, 0, 0, 0, 3, 1, 2, GL.RGBA, GL.UNSIGNED_BYTE, input);
        call('glTextureView', 4, array, 3, TEX.RGBA8UI, 0, 1, 0, 2);
        call('glBindTexture', array, 4);
        assert.equal(call('glGetError'), GL.NO_ERROR);
    }
    await read(array, TEX.RGB_INTEGER, GL.UNSIGNED_SHORT_5_6_5);
    await read(array, TEX.BGRA_INTEGER, GL.UNSIGNED_INT_2_10_10_10_REV);
    await read(array, GL.RGBA, GL.UNSIGNED_SHORT_4_4_4_4, GL.INVALID_OPERATION);
    await read(array, TEX.RGB_INTEGER, TEX.UNSIGNED_INT_5_9_9_9_REV, GL.INVALID_OPERATION);
    for (const { call } of contexts)
        call('glPixelTransferf', LEGACY.RED_BIAS, ...floats(0.5));
    const result = await read(tex, GL.RGBA, GL.UNSIGNED_INT_8_8_8_8_REV);
    assert.deepEqual([...result.slice(28, 32)], [128, 0, 0, 255]);
});

test('bounded packed texture reads obey byte limits, swaps and image skips on an unsized level',
    async t=>{
        const target = GL.TEXTURE_2D;
        const input = 0x2000, out = 0x3001, guard = 17;
        const source = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255,
            255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 255, 255];
        for (const { call, bytes } of await libraries(t))
        {
            bytes.set(source, input);
            call('glBindTexture', target, 1);
            call('glTexImage2D', target, 0, GL.RGBA, 3, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, input);
            call('glPixelStorei', GL.PACK_ALIGNMENT, 8);
            call('glPixelStorei', GL.PACK_ROW_LENGTH, 5);
            call('glPixelStorei', GL.PACK_SKIP_ROWS, 1);
            call('glPixelStorei', GL.PACK_SKIP_PIXELS, 1);
            call('glPixelStorei', GL.PACK_SWAP_BYTES, 1);
            call('glPixelStorei', TEX.PACK_IMAGE_HEIGHT, 3);
            call('glPixelStorei', TEX.PACK_SKIP_IMAGES, 1);
            // The named and robust forms read storage without legacy pixel transfer.
            call('glPixelTransferf', LEGACY.RED_BIAS, ...floats(0.5));
            assert.equal(call('glGetError'), GL.NO_ERROR);
            const check = async(name, args, image)=>{
                for (const size of [-1, 0, image.length-1, image.length, image.length+8])
                {
                    const ok = size >= image.length;
                    const expected = new Uint8Array(guard*2+image.length).fill(0xcc);
                    if (ok)
                    {
                        expected.set(image, guard);
                    }
                    const start = out-guard;
                    bytes.fill(0xcc, start, start+expected.length);
                    await call(name, ...args, GL.RGB, GL.UNSIGNED_SHORT_5_6_5, size, out);
                    const label = name+' size='+size;
                    assert.equal(call('glGetError'), ok ? GL.NO_ERROR : GL.INVALID_OPERATION,
                        label);
                    assert.deepEqual(bytes.slice(start, start+expected.length), expected, label);
                }
            };
            // 16-byte row, three rows per image, one image + one row + one pixel skipped.
            // No trailing padding follows the last row. The second row ends at byte 88.
            const expected = new Uint8Array(88);
            expected.set([248, 0, 7, 224, 0, 31], 66);
            expected.set([255, 255, 0, 0, 248, 31], 82);
            await check('glGetnTexImage', [target, 0], expected);
            await check('glGetnTexImageARB', [target, 0], expected);
            call('glBindTexture', target, 2);
            await check('glGetTextureImage', [1, 0], expected);
            const part = new Uint8Array(86);
            part.set([7, 224, 0, 31], 66);
            part.set([0, 0, 248, 31], 82);
            await check('glGetTextureSubImage', [1, 0, 1, 0, 0, 2, 2, 1], part);
            const invalid = async(format, type, error)=>{
                bytes.fill(0xcc, out-guard, out+128);
                await call('glGetTextureImage', 1, 0, format, type, 128, out);
                assert.equal(call('glGetError'), error);
                assert.ok(bytes.subarray(out-guard, out+128).every(b=>b === 0xcc));
            };
            await invalid(GL.RGBA, GL.UNSIGNED_SHORT_5_6_5, GL.INVALID_OPERATION);
            await invalid(GL.RGB, GL.UNSIGNED_INT_24_8, GL.INVALID_OPERATION);
            await invalid(0xffff, GL.UNSIGNED_SHORT_5_6_5, GL.INVALID_ENUM);
            call('glPixelStorei', GL.PACK_ROW_LENGTH, 0x7fffffff);
            await invalid(GL.RGB, GL.UNSIGNED_SHORT_5_6_5, GL.INVALID_OPERATION);
        }
    });

test('bounded packed colour words in array layers agree across JS, direct and worker GL',
    async t=>{
        const contexts = await libraries(t);
        const input = 0x2000, out = 0x3001;
        const target = TEX.TEXTURE_2D_ARRAY;
        const source = [0, 0, 0, 255, 255, 17, 128, 0, 1, 2, 3, 127,
            127, 254, 63, 128, 37, 168, 230, 42, 220, 91, 4, 201];
        for (const { call, bytes } of contexts)
        {
            bytes.set(source, input);
            call('glBindTexture', target, 1);
            call('glTexImage3D', target, 0, GL.RGBA8, 3, 1, 2, 0, GL.RGBA,
                GL.UNSIGNED_BYTE, input);
            call('glPixelStorei', GL.PACK_ALIGNMENT, 8);
            call('glPixelStorei', GL.PACK_ROW_LENGTH, 5);
            call('glPixelStorei', GL.PACK_SKIP_ROWS, 1);
            call('glPixelStorei', GL.PACK_SKIP_PIXELS, 1);
            call('glPixelStorei', GL.PACK_SWAP_BYTES, 1);
            call('glPixelStorei', TEX.PACK_IMAGE_HEIGHT, 3);
            call('glPixelStorei', TEX.PACK_SKIP_IMAGES, 1);
            assert.equal(call('glGetError'), GL.NO_ERROR);
        }
        const check = async(format, type, unit)=>{
            const stride = Math.ceil(5*unit/8)*8;
            const size = 7*stride+4*unit;
            let reference;
            for (const { call, bytes } of contexts)
            {
                for (const [name, object] of [['glGetTextureImage', 1],
                    ['glGetnTexImage', target]])
                {
                    bytes.fill(0xcc, out-1, out+size+1);
                    await call(name, object, 0, format, type, size-1, out);
                    assert.equal(call('glGetError'), GL.INVALID_OPERATION);
                    assert.ok(bytes.subarray(out-1, out+size+1).every(b=>b === 0xcc));
                    await call(name, object, 0, format, type, size, out);
                    assert.equal(call('glGetError'), GL.NO_ERROR);
                    assert.equal(bytes[out-1], 0xcc);
                    assert.equal(bytes[out+size], 0xcc);
                    const result = bytes.slice(out, out+size);
                    if (reference)
                    {
                        assert.deepEqual(result, reference, name+' '+type);
                    }
                    else
                    {
                        reference = result;
                    }
                    assert.ok(result.subarray(0, 4*stride+unit).every(x=>x === 0));
                    assert.ok(result.subarray(7*stride+unit).some(x=>x !== 0));
                }
            }
        };
        for (const type of [GL.UNSIGNED_BYTE_3_3_2, TEX.UNSIGNED_BYTE_2_3_3_REV])
            await check(GL.RGB, type, 1);
        for (const type of [GL.UNSIGNED_SHORT_5_6_5, GL.UNSIGNED_SHORT_5_6_5_REV])
            await check(GL.RGB, type, 2);
        for (const type of [TEX.UNSIGNED_INT_10F_11F_11F_REV, TEX.UNSIGNED_INT_5_9_9_9_REV])
            await check(GL.RGB, type, 4);
        for (const format of [GL.RGBA, GL.BGRA])
        {
            for (const type of [GL.UNSIGNED_SHORT_4_4_4_4, GL.UNSIGNED_SHORT_4_4_4_4_REV,
                GL.UNSIGNED_SHORT_5_5_5_1, GL.UNSIGNED_SHORT_1_5_5_5_REV])
                await check(format, type, 2);
            for (const type of [GL.UNSIGNED_INT_8_8_8_8, GL.UNSIGNED_INT_8_8_8_8_REV,
                GL.UNSIGNED_INT_10_10_10_2, GL.UNSIGNED_INT_2_10_10_10_REV])
                await check(format, type, 4);
        }
    });

test('JS, direct and worker GL read texture rectangles, levels and cube faces back to the guest',
    async t=>{
        const contexts = await libraries(t);
        const out = 0x3000;
        const input = 0x2000;
        const tex = GL.TEXTURE_2D;
        const cube = GL.TEXTURE_CUBE_MAP;
        const fmt = GL.RGBA;
        const ty = GL.UNSIGNED_BYTE;
        const expected = Uint8Array.from({ length: 96 }, (_, k)=>k+1);
        for (const { call, bytes } of contexts)
        {
            bytes.set(expected, input);
            call('glCreateTextures', tex, 1, out);
            call('glCreateTextures', cube, 1, out);
            call('glBindTexture', tex, 1);
            call('glBindTexture', cube, 2);
            call('glTextureStorage2D', 1, 2, GL.RGBA8, 2, 2);
            call('glTextureStorage2D', 2, 1, GL.RGBA8, 2, 2);
            call('glTextureSubImage2D', 1, 0, 0, 0, 2, 2, fmt, ty, input);
            call('glTextureSubImage2D', 1, 1, 0, 0, 1, 1, fmt, ty, input+24);
            call('glTextureSubImage3D', 2, 0, 0, 0, 0, 2, 2, 6, fmt, ty, input);
            assert.equal(call('glGetError'), 0);
        }
        const read = async(name, ...args)=>{
            const values = [];
            for (const { call, bytes } of contexts)
            {
                bytes.fill(0xcc, out, out+128);
                await call(name, ...args, out);
                values.push([call('glGetError'), bytes.slice(out, out+128)]);
            }
            assert.deepEqual(values[1], values[0], name+' direct '+args);
            assert.deepEqual(values[2], values[0], name+' worker '+args);
            return values[0];
        };
        const [error, pixels] = await read('glGetTexImage', tex, 0, fmt, ty);
        assert.equal(error, 0);
        assert.deepEqual(pixels.slice(0, 16), expected.slice(0, 16));
        await read('glGetnTexImage', tex, 0, fmt, ty, 15);
        await read('glGetnTexImageARB', tex, 0, fmt, ty, 16);
        await read('glGetTextureImage', 1, 1, fmt, ty, 4);
        await read('glGetTextureImage', 1, 0, fmt, GL.UNSIGNED_SHORT, 32);
        await read('glGetTextureImage', 1, 0, fmt, GL.FLOAT, 64);
        await read('glGetTextureImage', 1, 0, GL.RGB, ty, 16);
        await read('glGetTextureImage', 1, 1, fmt, ty, 3);
        await read('glGetTextureSubImage', 1, 0, 1, 0, 0, 1, 2, 1, GL.BGRA, ty, 8);
        await read('glGetTextureSubImage', 1, 0, 1, 0, 0, 2, 2, 1, fmt, ty, 32);
        await read('glGetTextureImage', 999, 0, fmt, ty, 64);
        await read('glGetTexImage', GL.TEXTURE_CUBE_MAP_POSITIVE_X+3, 0, fmt, ty);
        const [status, faces] = await read('glGetTextureImage', 2, 0, fmt, ty, 96);
        assert.equal(status, 0);
        assert.deepEqual(faces.slice(0, 96), expected);
        await read('glGetTextureSubImage', 2, 0, 0, 1, 1, 1, 1, 3, fmt, ty, 12);
        for (const { call } of contexts)
        {
            call('glPixelStorei', GL.PACK_SKIP_PIXELS, 1);
            call('glPixelStorei', GL.PACK_ROW_LENGTH, 4);
        }
        await read('glGetTextureImage', 1, 0, fmt, ty, 32);
        await read('glGetTextureImage', 1, 0, fmt, ty, 27);
        for (const { call } of contexts)
        {
            call('glPixelStorei', 0x806c, 3);
            call('glPixelStorei', 0x806b, 1);
        }
        await read('glGetTextureSubImage', 2, 0, 0, 0, 0, 1, 1, 2, fmt, ty, 128);
    });

test('GLSL program binary hints and unsupported formats preserve guest state', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const create = compareGuests(contexts, out, true);
    assert.equal(call('glGetIntegerv', GL.NUM_PROGRAM_BINARY_FORMATS, out), 0);
    assert.equal(call('glGetIntegerv', GL.PROGRAM_BINARY_FORMATS, out), 0xcccccccc);
    const id = create('glCreateProgram');
    const shader = create('glCreateShader', GL.VERTEX_SHADER);
    for (const key of [GL.PROGRAM_BINARY_RETRIEVABLE_HINT, GL.PROGRAM_SEPARABLE])
    {
        assert.equal(call('glGetProgramiv', id, key, out), 0);
        call('glProgramParameteri', id, key, 1);
        assert.equal(call('glGetProgramiv', id, key, out), 1);
        call('glProgramParameteri', id, key, -1);
        call('glProgramParameteri', id, key, 2);
        call('glProgramParameteri', shader, key, 1);
        call('glProgramParameteri', 0, key, 1);
        assert.equal(call('glGetProgramiv', id, key, out), 1);
    }
    call('glProgramParameteri', id, GL.LINK_STATUS, 0);
    for (const name of [id, shader, 0])
    {
        call('glGetProgramiv', name, GL.PROGRAM_BINARY_LENGTH, out);
        assert.equal(call('glGetProgramBinary', name, 32, out, out+4, out+8), 0xcccccccc);
        call('glProgramBinary', name, 0x4321, out+8, 32);
    }
    assert.equal(call('glGetProgramiv', id, GL.PROGRAM_BINARY_LENGTH, out), 0);
    assert.equal(call('glGetProgramiv', id, GL.PROGRAM_BINARY_RETRIEVABLE_HINT, out), 1);
    call('glProgramParameteri', id, GL.PROGRAM_BINARY_RETRIEVABLE_HINT, 0);
    assert.equal(call('glGetProgramiv', id, GL.PROGRAM_BINARY_RETRIEVABLE_HINT, out), 0);
    assert.equal(call('glGetProgramiv', id, GL.PROGRAM_SEPARABLE, out), 1);
    call('glDeleteShader', shader);
    call('glDeleteProgram', id);
});

test('GLSL precision qualifiers return exact guest ranges and reject bad enums', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const result = new Uint32Array(contexts[0].bytes.buffer, contexts[0].bytes.byteOffset+out, 3);
    call('glReleaseShaderCompiler');
    assert.equal(call('glGetIntegerv', GL.SHADER_COMPILER, out), 1);
    for (const stage of [GL.VERTEX_SHADER, GL.FRAGMENT_SHADER])
    {
        for (const key of [GL.LOW_FLOAT, GL.MEDIUM_FLOAT, GL.HIGH_FLOAT,
            GL.LOW_INT, GL.MEDIUM_INT, GL.HIGH_INT])
        {
            call('glGetShaderPrecisionFormat', stage, key, out, out+8);
            assert.deepEqual([...result], key < GL.LOW_INT ? [127, 127, 23] : [31, 30, 0]);
        }
        assert.equal(call('glGetShaderPrecisionFormat', stage, 0, out, out+8), 0xcccccccc);
    }
    assert.equal(call('glGetShaderPrecisionFormat', 0, GL.HIGH_INT, out, out+8), 0xcccccccc);
});

test('GLSL binary calls preserve the last linked program and its hints', async t=>{
    const { both } = await glslPair(t);
    for (const gl of both)
    {
        const id = glslProgram(gl, positionVS, 'void main(){gl_FragColor=vec4(1.0);}');
        gl.glProgramParameteri(id, GL.PROGRAM_BINARY_RETRIEVABLE_HINT, 1);
        gl.glLinkProgram(id);
        assert.equal(gl.glGetError(), 0);
        const pos = gl.glGetAttribLocation(id, 'pos');
        assert.ok(pos >= 0);
        gl.glGetProgramBinary(id);
        assert.equal(gl.glGetError(), GL.INVALID_OPERATION);
        gl.glProgramBinary(id, 0x1234);
        assert.equal(gl.glGetError(), GL.INVALID_ENUM);
        assert.equal(gl.glGetProgramiv(id, GL.LINK_STATUS)[0], 1);
        assert.equal(gl.glGetProgramiv(id, GL.PROGRAM_BINARY_RETRIEVABLE_HINT)[0], 1);
        assert.equal(gl.glGetAttribLocation(id, 'pos'), pos);
        assert.equal(gl.glGetError(), 0);
        gl.glDeleteProgram(id);
    }
});

test('JS, direct and worker GL clear named texture levels and validate boxes', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    call('glCreateTextures', GL.TEXTURE_2D, 3, out);
    call('glCreateTextures', GL.TEXTURE_CUBE_MAP, 1, out);
    call('glBindTexture', GL.TEXTURE_2D, 1);
    call('glTextureStorage2D', 2, 2, GL.RGBA8, 4, 4);
    call('glTextureStorage2D', 3, 1, 0x83f1, 4, 4);
    call('glTextureStorage2D', 4, 1, GL.RGBA8, 2, 2);
    for (const { bytes } of contexts) bytes.set([12, 34, 56, 78], 0x2000);
    for (const [id, level] of [[2, 0], [2, 1], [4, 0], [0, 0], [1, 0], [3, 0], [2, 4],
        [2, -1], [2, 32], [85, 0]])
    {
        call('glClearTexImage', id, level, GL.RGBA, GL.UNSIGNED_BYTE, 0x2000);
    }
    call('glClearTexImage', 2, 0, GL.RGBA, GL.FLOAT, 0);
    call('glClearTexImage', 2, 0, 0x8d99, GL.INT, 0);
    call('glClearTexImage', 2, 0, 0, GL.FLOAT, 0);
    call('glClearTexImage', 2, 0, GL.RGBA, 0, 0);
    for (const [id, x, z, width, depth] of [[2, 1, 0, 2, 1], [2, 3, 0, 2, 1], [2, -1, 0, 2, 1],
        [2, 0, 0, -1, 1], [2, 0, 0, 0, 1], [4, 1, 2, 1, 3], [4, 0, 4, 1, 3], [2, 0, 1, 1, 1]])
    {
        call('glClearTexSubImage', id, 0, x, 0, z, width, 1, depth, GL.BGRA,
            GL.UNSIGNED_BYTE, 0x2000);
    }
    assert.equal(call('glGetIntegerv', GL.TEXTURE_BINDING_2D, out), 1);
});

test('texture clears ignore unpack state and replace only selected pixels and faces', async t=>{
    const contexts = await libraries(t);
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    contexts.push(library(t, playedOpengl, undefined, shared));
    const input = 0x2000;
    const out = 0x3000;
    const fmt = GL.RGBA;
    const ty = GL.UNSIGNED_BYTE;
    const color = [99, 77, 55, 33];
    const filled = [128, 255, 0, 255];
    const zero = [0, 0, 0, 0];
    for (const { call, bytes } of contexts)
    {
        bytes.set([55, 77, 99, 33], input);
        new Float32Array(bytes.buffer, bytes.byteOffset+input+16, 4).set([0.5, 1, 0, 1]);
        call('glCreateTextures', GL.TEXTURE_2D, 1, out);
        call('glCreateTextures', GL.TEXTURE_CUBE_MAP, 1, out);
        call('glTextureStorage2D', 1, 2, GL.RGBA8, 2, 2);
        call('glTextureStorage2D', 2, 1, GL.RGBA8, 1, 1);
        call('glPixelStorei', GL.UNPACK_SKIP_PIXELS, 7);
        call('glPixelStorei', GL.UNPACK_SKIP_ROWS, 3);
        call('glPixelStorei', GL.UNPACK_ROW_LENGTH, 16);
        call('glBindBuffer', GL.PIXEL_UNPACK_BUFFER, 1);
        call('glClearTexImage', 1, 0, fmt, GL.FLOAT, input+16);
        call('glClearTexImage', 1, 1, GL.BGRA, ty, input);
        call('glClearTexSubImage', 1, 0, 1, 0, 0, 1, 1, 1, GL.BGRA, ty, input);
        call('glClearTexSubImage', 1, 0, 0, 1, 0, 1, 1, 1, GL.RGB, ty, 0);
        call('glClearTexImage', 2, 0, GL.BGRA, ty, input);
        call('glClearTexSubImage', 2, 0, 0, 0, 2, 1, 1, 3, fmt, GL.FLOAT, input+16);
        assert.equal(call('glGetError'), 0);
        bytes.fill(0, input, input+32);
        const verify = async(id, level, pixels)=>{
            bytes.fill(0xcc, out, out+32);
            await call('glGetTextureImage', id, level, fmt, ty, pixels.length, out);
            assert.equal(call('glGetError'), 0);
            assert.deepEqual([...bytes.slice(out, out+pixels.length)], pixels);
            assert.equal(bytes[out+pixels.length], 0xcc);
        };
        await verify(1, 0, [...filled, ...color, ...zero, ...filled]);
        await verify(1, 1, color);
        await verify(2, 0, [...color, ...color, ...filled, ...filled, ...filled, ...color]);
    }
});

test('JS, direct and worker GL copy to named texture levels with checked destinations', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    call('glCreateTextures', GL.TEXTURE_2D, 2, out);
    call('glCreateTextures', GL.TEXTURE_CUBE_MAP, 1, out);
    call('glBindTexture', GL.TEXTURE_2D, 1);
    call('glTextureStorage2D', 2, 2, GL.RGBA8, 4, 4);
    call('glTextureStorage2D', 3, 1, GL.RGBA8, 2, 2);
    call('glClear', GL.COLOR_BUFFER_BIT);
    for (const [id, level] of [[2, 0], [2, 1], [3, 0], [0, 0], [1, 0],
        [2, 4], [2, -1], [2, 32], [85, 0]])
    {
        call('glCopyTextureSubImage2D', id, level, 0, 0, 0, 0, 1, 1);
    }
    for (const [x, y, w, h] of [[1, 1, 2, 2], [3, 3, 2, 2], [1, 1, -1, 1], [2, 0, 0, 1],
        [2, -1, 2, 1], [0, 1, 1, 5]])
    {
        call('glCopyTextureSubImage2D', 2, 0, x, y, -1, -1, w, h);
    }
    for (const face of [0, 3, 5, 6, -1])
    {
        call('glCopyTextureSubImage3D', 3, 0, 0, 0, face, 0, 0, 2, 2);
    }
    call('glCopyTextureSubImage3D', 2, 0, 0, 0, 0, 0, 0, 1, 1);
    call('glCopyTextureSubImage1D', 2, 0, 0, 0, 0, 1);
    assert.equal(call('glGetIntegerv', GL.TEXTURE_BINDING_2D, out), 1);
});

test('Rust named copy reads an attached image into one cube layer and a nonzero mip', async t=>{
    // The JS renderer blits by drawing a shader, which this fake device
    // cannot execute. Rust emits a texture copy whose bytes can be checked.
    const [, direct, worker] = await libraries(t);
    const input = 0x2000;
    const out = 0x3000;
    const fb = 0x8d40;
    const fmt = GL.RGBA;
    const ty = GL.UNSIGNED_BYTE;
    const pattern = [11, 12, 13, 14, 21, 22, 23, 24, 31, 32, 33, 34, 41, 42, 43, 44];
    for (const { call, bytes } of [direct, worker])
    {
        bytes.set(pattern, input);
        call('glCreateTextures', GL.TEXTURE_2D, 2, out);
        call('glCreateTextures', GL.TEXTURE_CUBE_MAP, 1, out);
        call('glTextureStorage2D', 1, 1, GL.RGBA8, 2, 2);
        call('glTextureStorage2D', 2, 2, GL.RGBA8, 4, 4);
        call('glTextureStorage2D', 3, 1, GL.RGBA8, 2, 2);
        call('glTextureSubImage2D', 1, 0, 0, 0, 2, 2, fmt, ty, input);
        call('glGenFramebuffers', 1, out);
        call('glBindFramebuffer', fb, 1);
        call('glFramebufferTexture2D', fb, 0x8ce0, GL.TEXTURE_2D, 1, 0);
        assert.equal(call('glCheckFramebufferStatus', fb), 0x8cd5);
        call('glCopyTextureSubImage2D', 2, 1, 0, 0, 0, 0, 2, 2);
        call('glCopyTextureSubImage3D', 3, 0, 0, 0, 4, 0, 0, 2, 2);
        assert.equal(call('glGetError'), 0);
        bytes.fill(0xcc, out, out+32);
        await call('glGetTextureImage', 2, 1, fmt, ty, 16, out);
        await call('glGetTextureSubImage', 3, 0, 0, 0, 4, 2, 2, 1, fmt, ty, 16, out+16);
        assert.equal(call('glGetError'), 0);
        assert.deepEqual([...bytes.slice(out, out+32)], [...pattern, ...pattern]);
    }
});

test('bound copies check invalid levels and route a cube face independently of texture 2D',
    async t=>{
        const contexts = await libraries(t);
        const out = 0x3000;
        const call = compareGuests(contexts, out);
        const tex = GL.TEXTURE_2D;
        call('glCreateTextures', tex, 1, out);
        call('glCreateTextures', GL.TEXTURE_CUBE_MAP, 1, out);
        call('glBindTexture', tex, 1);
        call('glBindTexture', GL.TEXTURE_CUBE_MAP, 2);
        call('glTextureStorage2D', 1, 1, GL.RGBA8, 1, 1);
        call('glTextureStorage2D', 2, 2, GL.RGBA8, 4, 4);
        for (const suffix of ['', 'EXT'])
        {
            const copy = 'glCopyTexSubImage2D'+suffix;
            const face = GL.TEXTURE_CUBE_MAP_POSITIVE_X+4;
            for (const [target, level, width] of [[face, 1, 2], [tex, 1, 2], [tex, 0, 2],
                [face, 0, 4], [face, 2, 1], [0, 0, 1], [tex, 0, -1]])
            {
                call(copy, target, level, 0, 0, 0, 0, width, 1);
            }
        }
        assert.equal(call('glGetIntegerv', GL.TEXTURE_BINDING_2D, out), 1);
    });

test('framebuffer copy defines 2D and cube mip levels without using unpack buffers', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const tex = GL.TEXTURE_2D;
    const cube = GL.TEXTURE_CUBE_MAP;
    call('glBindTexture', tex, 1);
    call('glBindTexture', cube, 2);
    call('glBindBuffer', GL.PIXEL_UNPACK_BUFFER, 1);
    for (const target of [tex, GL.TEXTURE_CUBE_MAP_POSITIVE_X, GL.TEXTURE_CUBE_MAP_POSITIVE_X+4])
    {
        for (const level of [0, 1, 2])
        {
            const width = 4>>level;
            call('glCopyTexImage2D', target, level, GL.RGBA8, 0, 0, width, width, 0);
            assert.equal(call('glGetTexLevelParameteriv', target, level, GL.TEXTURE_WIDTH, out),
                width);
        }
    }
    for (const [target, level, format, width, border] of [[cube, 0, GL.RGBA8, 1, 0],
        [tex, -1, GL.RGBA8, 1, 0], [tex, 14, GL.RGBA8, 1, 0], [tex, 0, 0xffff, 1, 0],
        [tex, 0, GL.RGBA8, -1, 0], [tex, 0, GL.RGBA8, 1, 1], [tex, 0, GL.RGBA8, 0, 0],
        [tex, 0, 0x8d7c, 1, 0]])
    {
        call('glCopyTexImage2D', target, level, format, 0, 0, width, width, border);
    }
});

test('framebuffer copy clips the source before issuing one GPU draw', ()=>{
    const { fake, play, target, wasm, state } = sink(undefined, true);
    const copy = (x, y)=>record('glCopyTexSubImage2D', GL.TEXTURE_2D, 0,
        3, 5, x, y, 10, 4);
    assert.equal(play(0, record('glBindTexture', GL.TEXTURE_2D, 8),
        record(1000, GL.TEXTURE_2D, 0, GL.RGBA8, 16, 16, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0),
        copy(-2, -1), copy(640, 480), copy(-20, -8)), 5);
    assert.equal(wasm.error(state.byteOffset, 0, 1), 0);
    target.flush();
    assert.deepEqual(fake.of('setScissorRect').map(item=>item.rect), [[5, 6, 8, 3]]);
    assert.equal(fake.count('draw'), 1);
    assert.equal(fake.count('writeBuffer'), 0);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('JS, direct and worker GL copy image boxes and refuse invalid targets', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const tex = GL.TEXTURE_2D;
    const cube = GL.TEXTURE_CUBE_MAP;
    call('glCreateTextures', tex, 3, out);
    call('glCreateTextures', cube, 1, out);
    call('glTextureStorage2D', 1, 2, GL.RGBA8, 4, 4);
    call('glTextureStorage2D', 2, 1, 0x822b, 4, 4);
    call('glBindTexture', tex, 3);
    for (const level of [0, 1])
    {
        const size = 4>>level;
        call('glTexImage2D', tex, level, GL.RGBA8, size, size, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    }
    call('glTextureStorage2D', 4, 1, GL.RGBA8, 4, 4);
    for (const [source, target, level, x, z, width, depth] of [
        [1, tex, 0, 0, 0, 2, 1], [1, tex, 0, 3, 0, 2, 1], [1, tex, 0, 0, 1, 2, 1],
        [1, tex, 0, 0, 0, -1, 1], [1, tex, 0, 0, 0, 1, 0], [1, tex, -1, 0, 0, 2, 1],
        [1, tex, 3, 0, 0, 2, 1], [1, 0x8515, 0, 0, 0, 2, 1], [1, 0x8064, 0, 0, 0, 2, 1],
        [1, 0x84f5, 0, 0, 0, 2, 1], [1, cube, 0, 0, 0, 1, 1], [2, tex, 0, 0, 0, 1, 1],
        [3, tex, 1, 0, 0, 2, 1], [3, tex, 0, 0, 0, 2, 1], [4, cube, 0, 0, 2, 1, 1],
        [4, cube, 0, 0, 6, 1, 1], [4, cube, 0, 0, 3, 1, 2], [95, tex, 0, 0, 0, 2, 1],
    ])
    {
        call('glCopyImageSubData', source, target, level, x, 0, z, 1, tex, 1, 0, 0, 0,
            width, 1, depth);
    }
    assert.equal(call('glGetIntegerv', GL.TEXTURE_BINDING_2D, out), 3);
});

test('GL copies raw image bits across mips, cube layers and disjoint boxes', async t=>{
    const contexts = await libraries(t);
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    contexts.push(library(t, playedOpengl, undefined, shared));
    const input = 0x2000;
    const out = 0x3000;
    const tex = GL.TEXTURE_2D;
    const cube = GL.TEXTURE_CUBE_MAP;
    const fmt = GL.RGBA;
    const ty = GL.UNSIGNED_BYTE;
    const pattern = Array.from({ length: 96 }, (_, i)=>i+1);
    for (const [mode, { bytes, call }] of contexts.entries())
    {
        bytes.set(pattern, input);
        call('glCreateTextures', tex, 1, out);
        call('glCreateTextures', cube, 2, out);
        call('glTextureStorage2D', 1, 2, GL.RGBA8, 4, 4);
        call('glTextureStorage2D', 2, 1, GL.RGBA8, 2, 2);
        call('glTextureStorage2D', 3, 1, GL.RGBA8, 2, 2);
        call('glTextureSubImage2D', 1, 0, 0, 0, 4, 4, fmt, ty, input);
        call('glTextureSubImage3D', 2, 0, 0, 0, 0, 2, 2, 6, fmt, ty, input);
        call('glCopyImageSubData', 1, tex, 0, 1, 1, 0, 1, tex, 1, 0, 0, 0, 2, 2, 1);
        call('glCopyImageSubData', 1, tex, 0, 0, 0, 0, 1, tex, 0, 2, 2, 0, 2, 2, 1);
        call('glCopyImageSubData', 2, cube, 0, 0, 0, 2, 3, cube, 0, 0, 0, 1, 2, 2, 3);
        call('glCopyImageSubData', 1, tex, 1, 0, 0, 0, 3, cube, 0, 0, 0, 4, 2, 2, 1);
        assert.equal(call('glGetError'), 0);
        const mip = [...pattern.slice(20, 28), ...pattern.slice(36, 44)];
        const verify = async(id, level, x, y, z, depth, expected)=>{
            bytes.fill(0xcc, out, out+128);
            await call('glGetTextureSubImage', id, level, x, y, z, 2, 2, depth, fmt, ty,
                expected.length, out);
            assert.equal(call('glGetError'), 0);
            assert.deepEqual([...bytes.slice(out, out+expected.length)], expected,
                'mode '+mode+', image '+id+', level '+level);
            assert.equal(bytes[out+expected.length], 0xcc);
        };
        await verify(1, 1, 0, 0, 0, 1, mip);
        await verify(1, 0, 2, 2, 0, 1, [...pattern.slice(0, 8), ...pattern.slice(16, 24)]);
        await verify(3, 0, 0, 0, 1, 4, [...pattern.slice(32, 80), ...mip]);
    }
});

test('Rust copies raw image bits through renderbuffers with matching sample counts', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const input = 0x2000;
    const call = compareGuests(contexts, out);
    const tex = GL.TEXTURE_2D;
    const rb = 0x8d41;
    const expected = Uint8Array.from({ length: 16 }, (_, i)=>20+i);
    for (const { bytes } of contexts) bytes.set(expected, input);
    call('glCreateTextures', tex, 2, out);
    call('glTextureStorage2D', 1, 1, GL.RGBA8, 2, 2);
    call('glTextureStorage2D', 2, 1, GL.RGBA8, 2, 2);
    call('glTextureSubImage2D', 1, 0, 0, 0, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE, input);
    call('glGenRenderbuffers', 2, out);
    call('glBindRenderbuffer', rb, 1);
    call('glRenderbufferStorage', rb, GL.RGBA8, 2, 2);
    call('glBindRenderbuffer', rb, 2);
    call('glRenderbufferStorageMultisample', rb, 4, GL.RGBA8, 2, 2);
    for (const [id, level] of [[85, 0], [1, 1], [2, 0], [1, 0]])
    {
        call('glCopyImageSubData', 1, tex, 0, 0, 0, 0, id, rb, level, 0, 0, 0, 2, 2, 1);
    }
    call('glCopyImageSubData', 1, rb, 0, 0, 0, 0, 2, tex, 0, 0, 0, 0, 2, 2, 1);
    // Renderbuffer texels only exist with a device.
    for (const lib of contexts.slice(1))
    {
        await lib.call('glGetTextureImage', 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, 16, out);
        assert.equal(lib.call('glGetError'), 0);
        assert.deepEqual(lib.bytes.slice(out, out+16), expected);
    }
});

test('image copies reuse one temporary only for equal or smaller same-layer boxes', ()=>{
    const { state, wasm, play, fake, target } = sink(undefined, true);
    const at = state.byteOffset;
    const tex = GL.TEXTURE_2D;
    assert.equal(play(0, record('glBindTexture', tex, 1), record('glBindTexture', tex, 2)), 2);
    for (const id of [1, 2]) wasm.storage_2d(at, 2, id, 2, GL.RGBA8, 8, 8, false);
    const before = fake.count('createTexture');
    const copy = (dest, level, x, size)=>wasm.copy_image(at, 1, tex, 0, 0, 0, 0,
        dest, tex, level, x, 0, 0, size, size, 1);
    copy(1, 0, 0, 4);
    assert.equal(fake.count('copyTextureToTexture'), 0);
    copy(2, 0, 0, 4);
    copy(1, 1, 0, 4);
    assert.equal(fake.count('createTexture'), before);
    assert.equal(fake.count('copyTextureToTexture'), 2);
    copy(1, 0, 4, 4);
    copy(1, 0, 5, 2);
    assert.equal(fake.count('createTexture'), before+1);
    assert.equal(fake.count('copyTextureToTexture'), 6);
    const temporary = fake.of('copyTextureToTexture')[2].destination.texture;
    assert.equal(fake.of('copyTextureToTexture')[4].destination.texture, temporary);
    target.flush();
    assert.ok(!temporary.bytes);
    assert.equal(wasm.error(at, 0, 1), 0);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('image copies preserve complete S3TC blocks and round the last mip', ()=>{
    const blocks = Uint8Array.from({ length: 64 }, (_, k)=>k+1);
    const { state, wasm, play, fake, target } = sink({
        view: (address, n)=>blocks.subarray(address, address+n),
    }, true);
    const at = state.byteOffset;
    const tex = GL.TEXTURE_2D;
    assert.equal(play(0, record('glBindTexture', tex, 1), record('glBindTexture', tex, 2)), 2);
    for (const id of [1, 2]) wasm.storage_2d(at, 2, id, 3, 0x83f1, 8, 8, true);
    assert.equal(wasm.error(at, 0, 1), 0);
    wasm.named_sub_image(at, 2, 1, 0, 0, 0, 0, 8, 8, 1, 0x83f1, 32, 8, true);
    wasm.named_sub_image(at, 2, 1, 2, 0, 0, 0, 2, 2, 1, 0x83f1, 8, 40, true);
    assert.equal(wasm.error(at, 0, 1), 0);
    const copy = (level, x, size)=>wasm.copy_image(at, 1, tex, level, x, 0, 0,
        2, tex, level, 0, 0, 0, size, size, 1);
    copy(0, 1, 4);
    assert.equal(wasm.error(at, 0, 1), GL.INVALID_VALUE);
    copy(0, 0, 3);
    assert.equal(wasm.error(at, 0, 1), GL.INVALID_VALUE);
    copy(0, 4, 4);
    copy(2, 0, 2);
    assert.equal(wasm.error(at, 0, 1), 0);
    target.flush();
    const copies = fake.of('copyTextureToTexture');
    assert.equal(copies.length, 2);
    assert.deepEqual(copies[1].size, [4, 4, 1]);
    assert.equal(copies[1].source.mipLevel, 2);
    assert.equal(copies[1].destination.mipLevel, 2);
    const kept = copies[0].destination.texture.blocks;
    assert.deepEqual(kept.get('0:0').slice(0, 8), blocks.slice(16, 24));
    assert.deepEqual(kept.get('2:0'), blocks.slice(40, 48));
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('guest GL invalidation hints check names, signs and begin/end without discarding data',
    async t=>{
        const contexts = await libraries(t);
        const out = 0x3000;
        const input = 0x2000;
        const call = compareGuests(contexts, out);
        const tex = GL.TEXTURE_2D;
        call('glGenTextures', 1, out);
        call('glInvalidateTexImage', 1, 0);
        call('glBindTexture', tex, 1);
        for (const [id, level] of [[1, 0], [1, -1], [1, 30], [1, 31], [0, 0], [7, 0]])
        {
            call('glInvalidateTexImage', id, level);
        }
        for (const { bytes } of contexts) bytes.set([21, 32, 54, 76], input);
        call('glTexImage2D', tex, 0, GL.RGBA8, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, input);
        call('glInvalidateTexImage', 1, 0);
        for (let i = -1; i<6; i++)
        {
            // The reference checks negative arguments, not upper image bounds.
            const args = [2, 2, 2, 3, 3, 3];
            if (i >= 0)
            {
                args[i] = -1;
            }
            call('glInvalidateTexSubImage', 1, 0, ...args);
        }
        call('glTextureBarrier');
        call('glBegin', GL.TRIANGLES);
        call('glTextureBarrier');
        call('glInvalidateTexImage', 1, 0);
        call('glEnd');
        for (const lib of contexts)
        {
            await lib.call('glGetTextureImage', 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, 4, out);
            assert.equal(lib.call('glGetError'), 0);
            assert.deepEqual([...lib.bytes.slice(out, out+4)], [21, 32, 54, 76]);
        }
    });

test('JS, direct and worker GL invalidate buffers with persistent and ordinary mappings', async t=>{
    const { check, source, out } = await compareMaps(t);
    const target = GL.ARRAY_BUFFER;
    check('glGenBuffers', 1, out);
    check('glInvalidateBufferData', 1);
    check('glBindBuffer', target, 1);
    check('glBufferData', target, 16, source, GL.DYNAMIC_DRAW);
    for (const id of [1, 0, 7, 0xffffffff]) check('glInvalidateBufferData', id);
    for (const [start, length] of [[0, 16], [16, 0], [15, 2], [0, -1], [-1, 0],
        [0x7fffffff, 0x7fffffff]])
    {
        check('glInvalidateBufferSubData', 1, start, length);
    }
    check('glGetBufferSubData', target, 0, 16, out);
    check('glMapBuffer', target, GL.READ_ONLY);
    check('glInvalidateBufferData', 1);
    check('glInvalidateBufferSubData', 1, 0, 20);
    check('glUnmapBuffer', target);
    check('glBindBuffer', target, 2);
    const bits = GL.MAP_WRITE_BIT | GL.MAP_PERSISTENT_BIT;
    check('glBufferStorage', target, 16, source, bits);
    check('glMapBufferRange', target, 0, 16, bits);
    check('glInvalidateBufferData', 2);
    check('glInvalidateBufferSubData', 2, 0, 16);
    check('glUnmapBuffer', target);
});

test('guest GL 32-bit and 64-bit queries inspect internal formats and sample counts', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const rb = GL.RENDERBUFFER;
    const samples = 0x80a9;
    const count = 0x9380;
    const supported = 0x826f;
    const preferred = 0x8270;
    const targets = [GL.TEXTURE_1D, GL.TEXTURE_2D, GL.TEXTURE_3D, GL.TEXTURE_CUBE_MAP,
        0x8c18, 0x8c1a, 0x9009, 0x84f5, 0x8c2a, rb, 0x9100, 0x9102, 0, 0x8515];
    for (const name of ['glGetInternalformativ', 'glGetInternalformati64v'])
    {
        for (const target of targets)
        {
            for (const key of [samples, count, preferred, supported, 0])
            {
                call(name, target, GL.RGBA8, key, 3, out);
            }
        }
        for (const format of [...SIZED_FORMATS.keys(), GL.RGB, GL.RGBA, GL.RED, 0x8227,
            GL.ALPHA, GL.LUMINANCE, GL.LUMINANCE_ALPHA, GL.DEPTH_COMPONENT, GL.DEPTH_STENCIL,
            GL.STENCIL_INDEX, 0, 0x83f1, 0xdead])
        {
            call(name, rb, format, supported, 1, out);
            call(name, rb, format, preferred, 1, out);
            call(name, rb, format, count, 1, out);
            call(name, rb, format, samples, 2, out);
        }
        for (const size of [-1, 0, 1, 2, 3]) call(name, rb, GL.RGBA8, samples, size, out);
        assert.equal(call(name, rb, GL.RGBA8, count, 1, out), 2);
        assert.equal(call(name, rb, GL.RGBA8, samples, 2, out), 4);
        const offset = name.endsWith('64v') ? 8 : 4;
        const view = new DataView(contexts[0].bytes.buffer, contexts[0].bytes.byteOffset);
        assert.equal(view.getUint32(out+offset, true), 2);
        call('glBegin', GL.TRIANGLES);
        call(name, rb, GL.RGBA8, preferred, 1, out);
        call('glEnd');
    }
});

test('JS, direct and worker GL query names, targets, streams and error destinations', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const target = Q.PRIMITIVES_GENERATED;
    assert.equal(call('glGetIntegerv', GL.MAX_VERTEX_STREAMS, out), 4);
    call('glGenQueries', -1, out);
    call('glCreateQueries', 0, 1, out);
    call('glCreateQueries', Q.TIMESTAMP, -1, out);
    assert.equal(call('glGenQueriesARB', 3, out), 1);
    call('glIsQueryARB', 1);
    call('glGetQueryObjectivARB', 1, Q.QUERY_RESULT, out);
    assert.equal(call('glCreateQueries', Q.SAMPLES_PASSED, 2, out), 4);
    call('glIsQuery', 4);
    for (const key of [Q.QUERY_RESULT, Q.QUERY_RESULT_AVAILABLE, Q.QUERY_RESULT_NO_WAIT, 0])
    {
        call('glGetQueryObjectui64v', 4, key, out);
    }
    for (const type of [target, Q.TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN, Q.SAMPLES_PASSED,
        Q.ANY_SAMPLES_PASSED, Q.ANY_SAMPLES_PASSED_CONSERVATIVE, Q.TIMESTAMP, Q.TIME_ELAPSED, 0])
    {
        call('glGetQueryivARB', type, Q.QUERY_COUNTER_BITS, out);
        call('glGetQueryiv', type, Q.CURRENT_QUERY, out);
        call('glGetQueryIndexediv', type, 1, Q.QUERY_COUNTER_BITS, out);
    }
    call('glBeginQuery', Q.TIMESTAMP, 1);
    call('glBeginQuery', target, 0);
    call('glBeginQueryARB', target, 1);
    call('glBeginQuery', target, 2);
    call('glBeginQuery', Q.TIME_ELAPSED, 1);
    call('glQueryCounter', 1, Q.TIMESTAMP);
    call('glGetQueryObjectuiv', 1, Q.QUERY_RESULT, out);
    call('glBeginQueryIndexed', target, 4, 2);
    call('glBeginQueryIndexed', target, 3, 1);
    call('glBeginQueryIndexed', target, 3, 2);
    assert.equal(call('glGetQueryIndexediv', target, 3, Q.CURRENT_QUERY, out), 2);
    assert.equal(call('glGetQueryObjectiv', 2, Q.QUERY_RESULT_AVAILABLE, out), 0);
    call('glGetQueryObjectuiv', 2, Q.QUERY_RESULT_NO_WAIT, out);
    assert.equal(call('glGetQueryIndexediv', target, 0, Q.CURRENT_QUERY, out), 1);
    call('glEndQueryIndexed', target, 3);
    assert.equal(call('glGetQueryObjectiv', 2, Q.QUERY_RESULT, out), 0);
    call('glEndQueryIndexed', target, 3);
    call('glEndQueryARB', target);
    call('glBeginQuery', Q.SAMPLES_PASSED, 1);
    call('glBeginQuery', Q.ANY_SAMPLES_PASSED, 4);
    call('glBeginConditionalRender', 4, Q.QUERY_WAIT);
    call('glEndQuery', Q.ANY_SAMPLES_PASSED);
    call('glBeginConditionalRender', 1, Q.QUERY_WAIT);
    call('glBeginConditionalRender', 4, 0);
    call('glBeginConditionalRender', 4, Q.QUERY_WAIT_INVERTED);
    call('glBeginConditionalRender', 5, Q.QUERY_WAIT);
    call('glEndConditionalRender');
    call('glEndConditionalRender');
    call('glBegin', GL.TRIANGLES);
    call('glGenQueries', 1, out);
    call('glIsQuery', 4);
    call('glBeginQuery', target, 1);
    call('glEnd');
    call('glBeginQueryIndexed', target, 1, 2);
    call('glBeginQuery', target, 1);
    for (const { bytes } of contexts)
    {
        new Uint32Array(bytes.buffer, bytes.byteOffset+1024, 5).set([0, 2, 1, 1, 999]);
    }
    call('glDeleteQueriesARB', 5, 1024);
    call('glEndQuery', target);
    call('glEndQueryIndexed', target, 1);
    assert.equal(call('glGenQueries', 2, out), 1);
});

test('JS, direct and worker GL reject unreserved core query names', async t=>{
    const contexts = await libraries(t, [0x2091, 4, 0x2092, 6, 0x9126, 1, 0]);
    const call = compareGuests(contexts, 1024);
    call('glBeginQuery', Q.TIME_ELAPSED, 78);
    call('glQueryCounter', 78, Q.TIMESTAMP);
    call('glQueryCounter', 78, Q.TIME_ELAPSED);
    call('glIsQuery', 78);
});

test('JS, direct and worker GL report timer results and write bound and named buffers', async t=>{
    for (const { call, bytes } of await libraries(t))
    {
        const out = 0x3000;
        const view = new DataView(bytes.buffer, bytes.byteOffset);
        call('glGenQueries', 3, out);
        call('glQueryCounter', 1, Q.TIMESTAMP);
        call('glBeginQuery', Q.TIME_ELAPSED, 2);
        call('glEndQuery', Q.TIME_ELAPSED);
        call('glQueryCounter', 3, Q.TIMESTAMP);
        const read = async id=>{
            view.setBigUint64(out, 0xffffffffffffffffn, true);
            await call('glGetQueryObjectui64v', id, Q.QUERY_RESULT, out);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            return view.getBigUint64(out, true);
        };
        const before = await read(1);
        const elapsed = await read(2);
        const after = await read(3);
        assert.ok(before > 0n && after >= before && elapsed <= after-before);
        call('glGenBuffers', 1, out);
        const buffer = view.getUint32(out, true);
        call('glBindBuffer', GL.QUERY_BUFFER, buffer);
        bytes.fill(0xcc, out, out+32);
        call('glBufferData', GL.QUERY_BUFFER, 32, out, GL.DYNAMIC_READ);
        await call('glGetQueryObjectui64v', 1, Q.QUERY_RESULT_NO_WAIT, 1);
        await call('glGetQueryObjectuivARB', 3, Q.QUERY_RESULT_AVAILABLE, 12);
        call('glBindBuffer', GL.QUERY_BUFFER, 0);
        await call('glGetQueryBufferObjectiv', 1, buffer, Q.QUERY_RESULT, 16);
        await call('glGetQueryBufferObjectuiv', 1, buffer, Q.QUERY_RESULT, 20);
        await call('glGetQueryBufferObjecti64v', 3, buffer, Q.QUERY_RESULT, 24);
        await call('glGetNamedBufferSubData', buffer, 0, 32, out);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.equal(view.getUint8(out), 0xcc);
        assert.equal(view.getBigUint64(out+1, true), before);
        assert.equal(view.getUint8(out+9), 0xcc);
        assert.equal(view.getUint32(out+12, true), 1);
        assert.equal(view.getUint32(out+16, true), Math.min(Number(before), 0x7fffffff));
        assert.equal(view.getUint32(out+20, true), Math.min(Number(before), 0xffffffff));
        assert.equal(view.getBigUint64(out+24, true), after);
        for (const [id, dst, key, at, error] of [
            [1, buffer, 0, 0, GL.INVALID_ENUM],
            [1, buffer, Q.QUERY_RESULT, -1, GL.INVALID_VALUE],
            [1, buffer, Q.QUERY_RESULT, 25, GL.INVALID_OPERATION],
            [1, 0, Q.QUERY_RESULT, 0, GL.INVALID_OPERATION],
            [99, buffer, Q.QUERY_RESULT, 0, GL.INVALID_OPERATION],
        ])
        {
            await call('glGetQueryBufferObjectui64v', id, dst, key, at);
            assert.equal(call('glGetError'), error);
        }
    }
});

function queryReference(t, options){
    const fake = createFakeDevice(options);
    const gpu = createGpuRenderer({
        backend: createBackend({ device: fake.device, queue: fake.queue,
            scratches: name=>roomy.api.scratch(name), presentTo(){} }),
        createSampler: descriptor=>({ descriptor }),
    });
    const js = createGlContext({ run: glRun, holds: roomy.api.hold, gpu });
    js.attach({ width: 64, height: 32, depthBits: 24 });
    t.after(()=>js.destroy());
    return js;
}

async function measureTriangle(ctx, type){
    const [id] = ctx.glGenQueries(1);
    ctx.glBeginQuery(type, id);
    ctx.glBegin(GL.TRIANGLES);
    ctx.glVertex2f(0, 0);
    ctx.glVertex2f(1, 0);
    ctx.glVertex2f(0, 1);
    ctx.glEnd();
    ctx.glEndQuery(type);
    if (type !== Q.PRIMITIVES_GENERATED)
    {
        assert.deepEqual(ctx.glGetQueryObject(id, Q.QUERY_RESULT_AVAILABLE), [0]);
        assert.equal(ctx.glGetQueryObject(id, Q.QUERY_RESULT_NO_WAIT), null);
    }
    const result = await ctx.glGetQueryObject(id, Q.QUERY_RESULT);
    assert.deepEqual(ctx.glGetQueryObject(id, Q.QUERY_RESULT_AVAILABLE), [1]);
    assert.equal(ctx.glGetError(), GL.NO_ERROR);
    return result;
}

test('device query counts agree with the JS renderer for triangles and occlusion', async t=>{
    const options = { occlusionSamples: ()=>7 };
    const js = queryReference(t, options);
    const { gl, fake } = await glslPair(t, options);
    for (const [target, expected] of [[Q.PRIMITIVES_GENERATED, 1], [Q.SAMPLES_PASSED, 7],
        [Q.ANY_SAMPLES_PASSED, 1], [Q.ANY_SAMPLES_PASSED_CONSERVATIVE, 1]])
    {
        const reference = await measureTriangle(js, target);
        assert.deepEqual(reference, [expected]);
        assert.deepEqual(await measureTriangle(gl, target), reference);
    }
    assert.equal(fake.count('resolveQuerySet'), 3);
    assert.deepEqual(fake.errors, []);
});

test('direct GL ignores retired measurements and gates draws and clears on known results',
    async t=>{
        const { gl, fake } = await glslPair(t, { occlusionSamples: ()=>9 });
        const [id] = gl.glGenQueries(1);
        gl.glBeginQuery(Q.SAMPLES_PASSED, id);
        gl.glBegin(GL.POINTS);
        gl.glVertex2f(0, 0);
        gl.glEnd();
        gl.glEndQuery(Q.SAMPLES_PASSED);
        const pending = gl.glGetQueryObject(id, Q.QUERY_RESULT);
        gl.glDeleteQueries([id]);
        assert.equal(gl.glCreateQueries(Q.SAMPLES_PASSED, 1)[0], id);
        assert.deepEqual(await pending, [9]);
        assert.deepEqual(gl.glGetQueryObject(id, Q.QUERY_RESULT), [0]);
        for (const mode of [Q.QUERY_WAIT, Q.QUERY_BY_REGION_NO_WAIT_INVERTED])
        {
            const n = fake.count('beginRenderPass');
            gl.glBeginConditionalRender(id, mode);
            gl.glClear(GL.COLOR_BUFFER_BIT);
            gl.glBegin(GL.POINTS);
            gl.glVertex2f(0, 0);
            gl.glEnd();
            gl.glEndConditionalRender();
            gl.glFlush();
            assert.equal(fake.count('beginRenderPass') > n,
                mode === Q.QUERY_BY_REGION_NO_WAIT_INVERTED);
        }
    });

test('JS and live twin queries wait by measurement across reuse and deletion', async t=>{
    const { both, js, gl, play } = await glslPair(t, {}, true);
    const data = new Uint32Array([0xabababab, 0xcdcdcdcd]);
    js.glBindBufferARB(GL.QUERY_BUFFER, 1);
    js.glBufferDataARB(GL.QUERY_BUFFER, 8, new Uint8Array(data.buffer), GL.DYNAMIC_DRAW);
    play(record('glBindBuffer', GL.QUERY_BUFFER, 1),
        record('glBufferData', GL.QUERY_BUFFER, 8, 42, GL.DYNAMIC_DRAW, ...data));
    for (const ctx of both)
    {
        const [timer, samples, stream] = ctx.glGenQueries(3);
        assert.equal(ctx.countWaited(timer), null);
        ctx.glBeginQueryIndexed(Q.PRIMITIVES_GENERATED, 2, stream);
        ctx.glEndQueryIndexed(Q.PRIMITIVES_GENERATED, 2);
        assert.equal(ctx.countWaited(stream), null);
        ctx.glQueryCounter(timer, Q.TIMESTAMP);
        const first = ctx.countWaited(timer);
        assert.equal(first.ended, 1);
        assert.equal(first.target, Q.TIMESTAMP);
        assert.equal(first, ctx.countWaited(timer));
        assert.deepEqual(ctx.glGetQueryObject(timer, Q.QUERY_RESULT_AVAILABLE), [0]);
        assert.equal(ctx.glGetQueryObject(timer, Q.QUERY_RESULT_NO_WAIT), null);
        if (ctx === gl)
        {
            // Its bytes are the other side's until they are asked for, as a getter does.
            assert.deepEqual(ctx.storesAsked('glGetBufferSubData', GL.QUERY_BUFFER, 0), [1]);
            ctx.takeStore(1, new Uint8Array(data.buffer), ctx.storeVersion(1));
        }
        const read = ()=>new DataView(ctx.bufferStore(1).slice().buffer).getBigUint64(0, true);
        ctx.queryIntoBuffer(timer, Q.QUERY_RESULT_NO_WAIT, 0, true, false, null);
        assert.equal(read(), 0xcdcdcdcdababababn);
        const stored = ctx.queryIntoBuffer(timer, Q.QUERY_RESULT, 0, true, false, null);
        const old = ctx.glGetQueryObject(timer, Q.QUERY_RESULT);
        ctx.glQueryCounter(timer, Q.TIMESTAMP);
        assert.equal(ctx.countWaited(timer).ended, 2);
        ctx.countTold(2, 42);
        ctx.countTold(2, 99);
        assert.equal(ctx.countWaited(timer), null);
        assert.equal(first.available, false);
        ctx.countTold(1, 0x100000002);
        await stored;
        await first.done;
        assert.equal(read(), 0x100000002n);
        assert.deepEqual(await old, [0x100000002]);
        assert.deepEqual(ctx.glGetQueryObject(timer, Q.QUERY_RESULT), [42]);

        ctx.glBeginQuery(Q.ANY_SAMPLES_PASSED, samples);
        assert.equal(ctx.countWaited(samples), null);
        ctx.glEndQuery(Q.ANY_SAMPLES_PASSED);
        const pending = ctx.glGetQueryObject(samples, Q.QUERY_RESULT);
        ctx.glDeleteQueries([samples]);
        assert.equal(ctx.countWaited(samples), null);
        ctx.countTold(3, 17);
        assert.deepEqual(await pending, [1]);
        ctx.glQueryCounter(timer, Q.TIMESTAMP);
        ctx.countTold(4, 123);
        assert.deepEqual(ctx.glGetQueryObject(timer, Q.QUERY_RESULT), [123]);
        assert.equal(ctx.glGetError(), GL.NO_ERROR);
    }
    const [id] = gl.glGenQueries(1);
    gl.glQueryCounter(id, Q.TIMESTAMP);
    const read = gl.glGetQueryObject(id, Q.QUERY_RESULT);
    gl.destroy();
    gl.countTold(5, 789);
    assert.equal(gl.countWaited(id), null);
    assert.equal(await read, null);
});

test('worker delivers wide query results to a Rust recording context', async t=>{
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    let model;
    const { call, bytes } = library(t, rustPlayer, undefined, shared, undefined, {
        rustModel: ctx=>{ model = ctx; }, occlusionSamples: ()=>0x100000002,
    });
    const out = 0x3100;
    call('glGenQueries', 1, out);
    call('glBeginQuery', Q.SAMPLES_PASSED, 1);
    call('glBegin', GL.TRIANGLES);
    call('glVertex2f', 0, 0);
    call('glVertex2f', 1, 0);
    call('glVertex2f', 0, 1);
    call('glEnd');
    call('glEndQuery', Q.SAMPLES_PASSED);
    assert.equal(model.countWaited(1).ended, 1);
    await call('glGetQueryObjectui64v', 1, Q.QUERY_RESULT, out);
    assert.equal(new DataView(bytes.buffer, bytes.byteOffset).getBigUint64(out, true),
        0x100000002n);
    assert.equal(model.countWaited(1), null);
    assert.deepEqual(model.glGetQueryObject(1, Q.QUERY_RESULT), [0x100000002]);
    assert.equal(call('glGetError'), GL.NO_ERROR);
});

test('worker returns played device counts across query reuse and deletion', async t=>{
    const options = { occlusionSamples: ()=>11 };
    const js = queryReference(t, options);
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const { call, bytes } = library(t, rustPlayer, undefined, shared, undefined, options);
    const out = 0x3100;
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    call('glGenQueries', 2, out);
    call('glBeginQuery', Q.TIME_ELAPSED, 2);
    call('glDeleteQueries', 1, out+4);
    for (const target of [Q.PRIMITIVES_GENERATED, Q.SAMPLES_PASSED, Q.ANY_SAMPLES_PASSED])
    {
        const [expected] = await measureTriangle(js, target);
        call('glGenQueries', 1, out);
        const id = view.getUint32(out, true);
        call('glBeginQuery', target, id);
        call('glBegin', GL.TRIANGLES);
        call('glVertex2f', 0, 0);
        call('glVertex2f', 1, 0);
        call('glVertex2f', 0, 1);
        call('glEnd');
        call('glEndQuery', target);
        await call('glGetQueryObjectui64v', id, Q.QUERY_RESULT, out+8);
        assert.equal(view.getBigUint64(out+8, true), BigInt(expected));
        view.setUint32(out+16, 0xdeadbeef, true);
        await call('glGetQueryObjectuiv', id, Q.QUERY_RESULT_NO_WAIT, out+16);
        assert.equal(view.getUint32(out+16, true), expected);
        call('glDeleteQueries', 1, out);
        assert.equal(call('glGetError'), GL.NO_ERROR);
    }
});

test('direct GL accumulates submitted lists and preserves pending no-wait buffer bytes', async t=>{
    const { gl, play, fake } = await glslPair(t, { occlusionSamples: ()=>0x100000002 });
    const target = GL.QUERY_BUFFER;
    play(record('glBindBuffer', target, 1),
        record('glBufferData', target, 8, 42, GL.DYNAMIC_DRAW, 0xabababab, 0xcdcdcdcd));
    const [samples, primitives] = gl.glGenQueries(2);
    gl.glBeginQuery(Q.SAMPLES_PASSED, samples);
    gl.glBeginQueryIndexed(Q.PRIMITIVES_GENERATED, 0, primitives);
    for (let k = 0; k < 2; k++)
    {
        gl.glBegin(GL.TRIANGLE_STRIP);
        gl.glVertex2f(0, 0);
        gl.glVertex2f(1, 0);
        gl.glVertex2f(0, 1);
        gl.glVertex2f(1, 1);
        gl.glEnd();
        gl.glFlush();
    }
    gl.glEndQueryIndexed(Q.PRIMITIVES_GENERATED, 0);
    gl.glEndQuery(Q.SAMPLES_PASSED);
    assert.deepEqual(gl.glGetQueryObject(primitives, Q.QUERY_RESULT), [4]);
    const read = ()=>new DataView(gl.bufferStore(1).slice().buffer).getBigUint64(0, true);
    gl.queryIntoBuffer(samples, Q.QUERY_RESULT_NO_WAIT, 0, true, false, null);
    assert.equal(read(), 0xcdcdcdcdababababn);
    const pending = gl.queryIntoBuffer(samples, Q.QUERY_RESULT, 0, true, false, null);
    play(record('glBindBuffer', target, 0));
    await pending;
    assert.equal(read(), 0x200000004n);
    assert.equal(gl.glGetError(), GL.NO_ERROR);
    assert.deepEqual(fake.errors, []);
});

test('compressed reads match JS through direct and recorded GL for BC levels and boxes', async t=>{
    const contexts = await libraries(t, undefined, [], { features: ['texture-compression-bc'] });
    const target = GL.TEXTURE_2D;
    const input = 0x2000;
    const out = 0x3000;
    const data = Uint8Array.from({ length: 256 }, (_, k)=>k+1);
    const read = async(name, ...args)=>{
        const results = [];
        for (const { call, bytes } of contexts)
        {
            bytes.fill(0xcc, out, out+208);
            await call(name, ...args, out);
            results.push([call('glGetError'), bytes.slice(out, out+208)]);
        }
        assert.deepEqual(results[1], results[0], 'direct '+name+' '+args);
        assert.deepEqual(results[2], results[0], 'worker '+name+' '+args);
        return results[0];
    };
    for (const format of [0x83f0, 0x83f1, 0x83f2, 0x83f3])
    {
        const block = format < 0x83f2 ? 8 : 16;
        for (const { call, bytes } of contexts)
        {
            bytes.set(data, input);
            call('glBindTexture', target, 1);
            call('glCompressedTexImage2DARB', target, 0, format, 12, 12, 0, 9*block, input);
            call('glCompressedTexImage2DARB', target, 1, format, 6, 6, 0, 4*block, input);
            call('glPixelStorei', GL.PACK_SKIP_PIXELS, 7);
            assert.equal(call('glGetError'), 0);
        }
        const [error, all] = await read('glGetCompressedTexImageARB', target, 0);
        assert.equal(error, 0);
        assert.deepEqual(all.slice(0, 9*block), data.slice(0, 9*block));
        await read('glGetCompressedTexImage', target, 1);
        await read('glGetCompressedTextureImage', 1, 0, 9*block);
        const [status, box] = await read('glGetCompressedTextureSubImage', 1, 0,
            4, 4, 0, 4, 8, 1, 2*block);
        assert.equal(status, 0);
        assert.deepEqual([...box.slice(0, 2*block)], [...data.slice(4*block, 5*block),
            ...data.slice(7*block, 8*block)]);
        await read('glGetCompressedTextureSubImage', 1, 1, 4, 4, 0, 2, 2, 1, block);
    }
    for (const { call, bytes } of contexts)
    {
        call('glBindTexture', GL.TEXTURE_CUBE_MAP, 2);
        for (let face = 0; face < 6; face++)
        {
            call('glCompressedTexImage2DARB', GL.TEXTURE_CUBE_MAP_POSITIVE_X+face, 0,
                0x83f1, 8, 8, 0, 32, input+face*32);
        }
        // The processor reference decodes subimage updates. Give it the
        // resulting face as a full upload to keep its original blocks.
        if (call === contexts[0].call)
        {
            bytes.set(data.slice(224, 232), input+72);
            call('glCompressedTexImage2DARB', GL.TEXTURE_CUBE_MAP_POSITIVE_X+2, 0,
                0x83f1, 8, 8, 0, 32, input+64);
        }
        else
        {
            call('glCompressedTexSubImage2DARB', GL.TEXTURE_CUBE_MAP_POSITIVE_X+2, 0,
                4, 0, 4, 4, 0x83f1, 8, input+224);
        }
        assert.equal(call('glGetError'), 0);
    }
    await read('glGetCompressedTexImageARB', GL.TEXTURE_CUBE_MAP_POSITIVE_X+2, 0);
    await read('glGetCompressedTextureImage', 2, 0, 192);
    const [cubeError, faces] = await read('glGetCompressedTextureSubImage', 2, 0,
        4, 0, 1, 4, 4, 3, 24);
    assert.equal(cubeError, 0);
    assert.deepEqual([...faces.slice(0, 24)], [...data.slice(40, 48), ...data.slice(224, 232),
        ...data.slice(104, 112)]);
    await read('glGetCompressedTextureImage', 1, 0, 143);
    await read('glGetCompressedTextureImage', 1, 0, -1);
    await read('glGetCompressedTextureSubImage', 1, 0, 0, 0, 0, 0, 4, 1, 0);
    await read('glGetCompressedTextureImage', 999, 0, 144);
    await read('glGetCompressedTextureImage', 1, -1, 144);
    await read('glGetCompressedTextureImage', 1, 2, 144);
    await read('glGetCompressedTexImageARB', GL.TEXTURE_CUBE_MAP, 0);
    for (const args of [[999, 0, 0, 0, 4, 4, 1, 16], [1, 1, 0, 0, 4, 4, 1, 16],
        [1, 0, 0, 0, 3, 4, 1, 16], [1, 0, 0, 1, 4, 4, 1, 16], [1, 0, 0, 0, 4, 4, 1, 15]])
    {
        await read('glGetCompressedTextureSubImage', args[0], 0, ...args.slice(1));
    }
});

test('compressed reads preserve pack buffer guards, offsets and cached worker stores', async t=>{
    const contexts = await libraries(t, undefined, [],
        { features: ['texture-compression-bc'] });
    for (const { call, bytes } of contexts.slice(1))
    {
        const target = GL.TEXTURE_2D;
        const pack = GL.PIXEL_PACK_BUFFER;
        const input = 0x2000;
        const out = 0x3000;
        const data = Uint8Array.from({ length: 32 }, (_, k)=>k+1);
        bytes.set(data, input);
        call('glBindTexture', target, 1);
        call('glCompressedTexImage2DARB', target, 0, 0x83f1, 8, 8, 0, 32, input);
        call('glGenBuffers', 1, out);
        call('glBindBuffer', pack, 1);
        bytes.fill(0xcc, out, out+40);
        call('glBufferData', pack, 40, out, GL.STATIC_DRAW);
        assert.equal(call('glGetError'), 0);
        const expected = new Uint8Array(40).fill(0xcc);
        const check = async()=>{
            bytes.fill(0, out, out+40);
            await call('glGetBufferSubData', pack, 0, 40, out);
            assert.equal(call('glGetError'), 0);
            assert.deepEqual(bytes.slice(out, out+40), expected);
        };
        await check();
        await call('glGetCompressedTexImageARB', target, 0, 3);
        expected.set(data, 3);
        await check();
        await call('glGetCompressedTextureImage', 1, 0, 32, 0);
        expected.set(data, 0);
        await check();
        await call('glGetCompressedTextureSubImage', 1, 0, 4, 4, 0, 4, 4, 1, 8, 32);
        expected.set(data.slice(24), 32);
        await check();
        await call('glGetCompressedTextureImage', 1, 0, 32, 9);
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        await check();
    }
});

test('compressed reads after decoding follow the JS device with released blocks', async t=>{
    const contexts = await libraries(t);
    for (const { call, bytes } of contexts.slice(1))
    {
        const input = 0x2000;
        const out = 0x3000;
        bytes.fill(0x67, input, input+32);
        call('glBindTexture', GL.TEXTURE_2D, 1);
        call('glCompressedTexImage2DARB', GL.TEXTURE_2D, 0, 0x83f1, 8, 8, 0, 32, input);
        assert.equal(call('glGetError'), 0);
        bytes.fill(0xcc, out, out+40);
        await call('glGetCompressedTexImageARB', GL.TEXTURE_2D, 0, out);
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        assert.deepEqual(bytes.slice(out, out+40), new Uint8Array(40).fill(0xcc));
        await call('glGetCompressedTextureImage', 1, 0, 32, out);
        assert.equal(call('glGetError'), 0);
        assert.deepEqual(bytes.slice(out, out+32), new Uint8Array(32));
        assert.equal(bytes[out+32], 0xcc);
        call('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA8, 8, 8, 0, GL.RGBA, GL.UNSIGNED_BYTE, input);
        await call('glGetCompressedTextureImage', 1, 0, 32, out);
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
    }
});

test('JS, direct and worker GL track debug groups with output off', async t=>{
    const contexts = await libraries(t);
    const call = compareGuests(contexts, 0x3000);
    const depth = ()=>call('glGetIntegerv', 0x826d, 0x3000);
    for (const { bytes } of contexts) bytes.set([71, 111, 111, 0], 1024);
    assert.equal(depth(), 1);
    call('glPopDebugGroup');
    call('glPushDebugGroup', 0x8246, 9, -1, 1024);
    call('glPushDebugGroup', 0x824a, 9, -1, 1024);
    assert.equal(depth(), 2);
    call('glPopDebugGroup');
    assert.equal(depth(), 1);
});

test('debug marks that ride the ring leave the Rust context what they leave the JS one', async t=>{
    const contexts = [];
    await libraries(t, undefined, [], { onContext(gl){ contexts.push(gl); } });
    const [js, ...live] = contexts;
    /** Letters and a terminator, a letter past it. */
    const said = text=>{
        const bytes = new Uint8Array(Math.ceil((text.length + 2) / 4) * 4);
        bytes.set([...text].map(letter=>letter.charCodeAt(0)));
        bytes[text.length + 1] = 90;
        return new Uint32Array(bytes.buffer);
    };
    const app = D.SOURCE_APPLICATION;
    const play = (gl, records)=>{
        gl.glEnable(D.DEBUG_OUTPUT);
        gl.glBindBufferARB(GL.ARRAY_BUFFER, 1);
        const at = [];
        for (const one of records)
        {
            const bytes = new Uint8Array(new Uint32Array(record(...one)).buffer);
            assert.equal(gl === js ? GL_COMMANDS.runCommands(gl, bytes, [], ()=>{})
                : gl.commands({ records: bytes, base: 0, cuts: [0, bytes.length], cutsAt: 0,
                    marks: [], marksAt: 0, count: 1 }), 1, one[0]);
            at.push([one[0], gl.glGetError(), gl.glGetIntegerv(D.DEBUG_GROUP_STACK_DEPTH)[0]]);
        }
        return { at, label: gl.glGetObjectLabel(D.BUFFER, 1),
            log: gl.glGetDebugMessageLog(64, null).map(({ source, type, id, severity, text })=>
                [source, type, id, severity, text]) };
    };
    const records = [
        ['glPopDebugGroup'],
        ['glPushDebugGroup', app, 7, -1, 1024, ...said('opaque\xe9')],
        ['glPushDebugGroup', D.SOURCE_THIRD_PARTY, 8, 3, 1024, ...said('shadows')],
        ['glPushDebugGroup', app, 9, 0, 1024],
        ['glPushDebugGroup', D.SOURCE_API, 9, -1, 1024, ...said('x')],
        ['glDebugMessageInsert', app, D.TYPE_MARKER, 5, D.SEVERITY_HIGH, -1, 1024,
            ...said('here'.repeat(60))],
        ['glDebugMessageInsert', app, 0, 5, D.SEVERITY_HIGH, 2, 1024, ...said('here')],
        ['glObjectLabel', D.BUFFER, 1, -1, 1024, ...said('quad')],
        ['glObjectLabel', D.BUFFER, 77, 4, 1024, ...said('quad')],
        ['glObjectLabel', 5, 1, -1, 1024, ...said('quad')],
        ['glPopDebugGroup'], ['glPopDebugGroup'], ['glPopDebugGroup'], ['glPopDebugGroup'],
    ];
    const expected = play(js, records);
    assert.ok(expected.log.length > 6 && expected.label === 'quad');
    for (const gl of live)
    {
        assert.deepEqual(play(gl, records), expected);
    }
});

test('debug rules, nested groups and bounded log agree across JS, direct and worker GL', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const result = compareGuests(contexts, out, true);
    const app = D.SOURCE_APPLICATION;
    const any = D.DONT_CARE;
    const insert = (id, severity = D.SEVERITY_HIGH)=>call('glDebugMessageInsert',
        app, D.TYPE_OTHER, id, severity, 3, 1024);
    const count = ()=>call('glGetIntegerv', D.DEBUG_LOGGED_MESSAGES, out);
    for (const { bytes } of contexts) bytes.set([255, 0, 65, 0, 5, 0, 0, 0], 1024);
    for (const key of [D.MAX_DEBUG_GROUP_STACK_DEPTH, D.MAX_DEBUG_LOGGED_MESSAGES,
        D.MAX_DEBUG_MESSAGE_LENGTH, D.MAX_LABEL_LENGTH]) call('glGetIntegerv', key, out);
    insert(0);
    for (const key of [D.DEBUG_OUTPUT, D.DEBUG_OUTPUT_SYNCHRONOUS])
    {
        call('glEnable', key);
        assert.equal(result('glIsEnabled', key), 1);
        call('glGetBooleanv', key, out);
    }
    insert(1, D.SEVERITY_LOW);
    assert.equal(count(), 0);
    call('glDebugMessageControlARB', any, any, D.SEVERITY_LOW, 0, 0, 1);
    insert(2, D.SEVERITY_LOW);
    call('glDebugMessageControl', any, D.TYPE_OTHER, any, 1, 1028, 0);
    call('glDebugMessageControl', app, D.TYPE_OTHER, any, 1, 1028, 0);
    insert(5);
    call('glPushDebugGroup', app, 8, 3, 1024);
    call('glDebugMessageControl', any, any, any, 0, 0, 0);
    call('glPushDebugGroup', app, 9, 3, 1024);
    insert(3);
    call('glPopDebugGroup');
    call('glPopDebugGroup');
    insert(4);
    assert.equal(count(), 4);
    assert.equal(call('glGetIntegerv', D.DEBUG_NEXT_LOGGED_MESSAGE_LENGTH, out), 4);
    const read = room=>result('glGetDebugMessageLog', 4, room, out, out+16, out+32,
        out+48, out+64, out+80);
    assert.equal(read(-1), 0);
    assert.equal(read(7), 1);
    assert.equal(read(12), 3);
    assert.equal(count(), 0);
    call('glDebugMessageInsert', app, 0, 0, D.SEVERITY_HIGH, 3, 1024);
    call('glDebugMessageInsert', app, D.TYPE_OTHER, 0, D.SEVERITY_HIGH, 1024, 1024);
    for (let i = 0; i < 66; i++) insert(i+10);
    assert.equal(count(), 64);
    assert.equal(result('glGetDebugMessageLogARB', 70, -1, 0, 0, 0, 0, 0, 0), 64);
    assert.equal(count(), 0);
});

test('debug callbacks deliver guest text and pointers through JS and rustPlayer', async t=>{
    for (const worker of [false, true])
    {
        const shared = worker ? await sharedGuest({ ramBytes: 0x40000 }) : undefined;
        const shown = [];
        const { call, bytes } = library(t, worker ? rustPlayer : undefined, undefined, shared,
            undefined, undefined, async({ entry, args })=>{
                const [source, type, id, severity, length, address, parameter] = args;
                shown.push([entry, source, type, id, severity, parameter,
                    ...bytes.slice(address, address+length+1)]);
                return 0;
            });
        bytes.set([65, 255, 0], 1024);
        call('glEnable', D.DEBUG_OUTPUT);
        call('glDebugMessageCallbackARB', 0x7777, 0x55);
        const pointer = key=>{
            call('glGetPointerv', key, 512);
            return new DataView(bytes.buffer, bytes.byteOffset).getUint32(512, true);
        };
        assert.equal(pointer(D.DEBUG_CALLBACK_FUNCTION), 0x7777);
        assert.equal(pointer(D.DEBUG_CALLBACK_USER_PARAM), 0x55);
        const app = D.SOURCE_APPLICATION;
        await call('glDebugMessageInsertARB', app, D.TYPE_MARKER, 1, D.SEVERITY_HIGH, 2, 1024);
        await call('glPushDebugGroup', app, 2, 2, 1024);
        bytes[1024] = 66;
        await call('glPopDebugGroup');
        assert.deepEqual(shown, [
            [0x7777, app, D.TYPE_MARKER, 1, D.SEVERITY_HIGH, 0x55, 65, 255, 0],
            [0x7777, app, D.TYPE_PUSH_GROUP, 2, D.SEVERITY_NOTIFICATION, 0x55, 65, 255, 0],
            [0x7777, app, D.TYPE_POP_GROUP, 2, D.SEVERITY_NOTIFICATION, 0x55, 65, 255, 0],
        ]);
        call('glDebugMessageCallback', 0, 0);
        assert.equal(call('glGetDebugMessageLog', 3, 0, 0, 0, 0, 0, 0, 0), 0);
        assert.equal(call('glGetError'), 0);
    }
});

test('debug labels follow live objects, name reuse and sync pointers', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const result = compareGuests(contexts, out, true);
    for (const { bytes } of contexts) bytes.set([71, 111, 111, 0], 1024);
    for (const [kind, bind, target, del] of [
        [D.BUFFER, 'glBindBufferARB', GL.ARRAY_BUFFER, 'glDeleteBuffersARB'],
        [GL.TEXTURE, 'glBindTexture', GL.TEXTURE_2D, 'glDeleteTextures'],
        [GL.FRAMEBUFFER, 'glBindFramebuffer', GL.FRAMEBUFFER, 'glDeleteFramebuffers'],
    ])
    {
        const name = kind === GL.FRAMEBUFFER ? call('glGenFramebuffers', 1, out) : 7;
        call(bind, target, name);
        call('glObjectLabel', kind, name, -1, 1024);
        const read = size=>call('glGetObjectLabel', kind, name, size, out, out+4);
        assert.equal(read(3), 2, bind);
        call('glObjectLabel', kind, name, 256, 1024);
        assert.equal(read(8), 3);
        for (const { bytes } of contexts) bytes.set([name, 0, 0, 0], 1032);
        call(del, 1, 1032);
        if (kind === GL.FRAMEBUFFER)
        {
            assert.equal(call('glGenFramebuffers', 1, out), name);
        }
        call(bind, target, name);
        assert.equal(read(8), 0);
    }
    call('glObjectLabel', 0x1234, 7, -1, 1024);
    call('glObjectLabel', D.BUFFER, 123, -1, 1024);
    const program = result('glCreateProgram');
    call('glObjectLabel', D.PROGRAM, program, 3, 1024);
    assert.equal(call('glGetObjectLabel', D.PROGRAM, program, 0, out, 0), 3);
    call('glObjectLabel', D.PROGRAM, program, 0, 0);
    assert.equal(call('glGetObjectLabel', D.PROGRAM, program, 8, out, out+4), 0);
    const sync = result('glFenceSync', SYNC.SYNC_GPU_COMMANDS_COMPLETE, 0);
    call('glObjectPtrLabel', sync, 3, 1024);
    assert.equal(call('glGetObjectPtrLabel', sync, 8, out, out+4), 3);
});

test('debug stack limit and large messages survive output changes and storage growth', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const result = compareGuests(contexts, out, true);
    for (const { bytes } of contexts) bytes.fill(0xe9, 1024, 2048);
    const push = (id, length)=>call('glPushDebugGroup', D.SOURCE_THIRD_PARTY, id, length, 1024);
    push(0, 1024);
    for (let i = 1; i <= 64; i++) push(i, 1023);
    assert.equal(call('glGetIntegerv', D.DEBUG_GROUP_STACK_DEPTH, out), 64);
    call('glEnable', D.DEBUG_OUTPUT);
    for (let i = 0; i < 63; i++) call('glPopDebugGroup');
    assert.equal(call('glGetIntegerv', D.DEBUG_GROUP_STACK_DEPTH, out), 1);
    assert.equal(call('glGetIntegerv', D.DEBUG_NEXT_LOGGED_MESSAGE_LENGTH, out), 1024);
    push(64, 1023);
    assert.equal(result('glGetDebugMessageLog', 64, 65536, 0, 0, out, 0, 0, out+256), 64);
    const [js, ...rust] = contexts;
    for (const lib of rust)
    {
        assert.deepEqual(lib.bytes.slice(out, out+65792), js.bytes.slice(out, out+65792));
    }
    call('glPopDebugGroup');
    assert.equal(call('glGetIntegerv', D.DEBUG_LOGGED_MESSAGES, out), 1);
});

test('ordinary debug groups reuse context storage without allocation or device calls', ()=>{
    const { wasm, state, events, play } = context();
    const at = state.byteOffset;
    const scratch = at + wasm.context_words() * 4;
    events.length = 0;
    for (let i = 0; i < 100; i++)
    {
        wasm.push_debug_group(at, D.SOURCE_APPLICATION, i, 32, scratch);
        assert.equal(wasm.query(at, D.DEBUG_GROUP_STACK_DEPTH), 2);
        wasm.pop_debug_group(at, scratch);
    }
    assert.deepEqual(events, []);
    assert.equal(wasm.error(at, 0, 1), 0);
    play(record('glBegin', GL.TRIANGLES));
    wasm.push_debug_group(at, D.SOURCE_APPLICATION, 1, 0, scratch);
    play(record('glEnd'));
    assert.equal(wasm.error(at, 0, 1), GL.INVALID_OPERATION);
    assert.equal(wasm.query(at, D.DEBUG_GROUP_STACK_DEPTH), 1);
});

test('indexed enables and color masks match JS queries, broadcasts and errors', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out, true);
    const mask = GL.COLOR_WRITEMASK;
    call('glGetIntegerv', GL.MAX_VIEWPORTS, out);
    for (const [cap, limit] of [[GL.BLEND, 4], [GL.SCISSOR_TEST, 16]])
    {
        const last = limit-1;
        assert.equal(call('glIsEnabledi', cap, last), 0);
        call('glEnable', cap);
        call('glDisablei', cap, 0);
        assert.equal(call('glIsEnabled', cap), 0);
        assert.equal(call('glIsEnabledi', cap, last), 1);
        call('glGetIntegeri_v', cap, last, out);
        call('glDisable', cap);
        assert.equal(call('glIsEnabledi', cap, last), 0);
        call('glEnablei', cap, last);
        call('glEnablei', cap, 0);
        call('glGetBooleani_v', cap, 1, out);
        assert.equal(call('glIsEnabled', cap), 1);
        call('glPushAttrib', GL.ENABLE_BIT);
        call('glDisable', cap);
        call('glPopAttrib');
        call('glIsEnabledi', cap, last);
        call('glIsEnabledi', cap, 0);
        call('glEnablei', cap, limit);
        call('glDisablei', cap, -1);
        call('glIsEnabledi', cap, limit);
        call('glGetBooleani_v', cap, limit, out);
    }
    call('glEnablei', GL.DEPTH_TEST, 0);
    call('glIsEnabledi', mask, 0);
    call('glColorMask', 1, 0, 0, 1);
    call('glColorMaski', 3, 256, 2, 255, 512);
    call('glColorMaski', 0, 0, 1, 0, 1);
    call('glColorMaski', 4, 1, 1, 1, 1);
    call('glGetIntegerv', mask, out);
    for (const getter of ['glGetBooleani_v', 'glGetIntegeri_v', 'glGetInteger64i_v',
        'glGetFloati_v', 'glGetDoublei_v'])
    {
        for (const i of [0, 1, 3, 4]) call(getter, mask, i, out);
    }
    call('glPushAttrib', GL.COLOR_BUFFER_BIT);
    call('glColorMask', 1, 1, 1, 1);
    call('glPopAttrib');
    call('glGetBooleani_v', mask, 0, out);
    call('glGetBooleani_v', mask, 3, out);
    call('glBegin', GL.TRIANGLES);
    call('glColorMaski', 0, 0, 0, 0, 0);
    call('glDisablei', GL.BLEND, 0);
    call('glIsEnabledi', GL.BLEND, 0);
    call('glEnd');
    call('glGetBooleani_v', mask, 0, out);
    call('glIsEnabled', GL.BLEND);
});

test('indexed blend factors match JS queries, broadcasts, stack and validation', async t=>{
    const out = 0x3000;
    const call = compareGuests(await libraries(t), out);
    const inspect = ()=>{
        for (const key of [GL.BLEND_SRC_RGB, GL.BLEND_DST_RGB, GL.BLEND_SRC_ALPHA,
            GL.BLEND_DST_ALPHA])
        {
            call('glGetIntegerv', key, out);
            for (let i = 0; i < 4; i++) call('glGetIntegeri_v', key, i, out);
        }
        call('glGetIntegerv', GL.BLEND_SRC, out);
        call('glGetIntegerv', GL.BLEND_DST, out);
    };
    inspect();
    call('glBlendFuncSeparate', GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ZERO);
    call('glBlendFunciARB', 2, GL.ZERO, GL.ZERO);
    call('glBlendFuncSeparatei', 0, GL.DST_COLOR, GL.ONE, GL.SRC_ALPHA_SATURATE, GL.DST_ALPHA);
    assert.equal(call('glGetIntegeri_v', GL.BLEND_SRC_RGB, 1, out), GL.SRC_ALPHA);
    assert.equal(call('glGetIntegeri_v', GL.BLEND_SRC_ALPHA, 2, out), GL.ZERO);
    call('glBlendFuncSeparateiARB', 3, GL.CONSTANT_COLOR, GL.ONE_MINUS_CONSTANT_COLOR,
        GL.SRC1_ALPHA, GL.ONE_MINUS_SRC1_ALPHA);
    inspect();
    for (const getter of ['glGetBooleani_v', 'glGetInteger64i_v', 'glGetFloati_v',
        'glGetDoublei_v'])
    {
        call(getter, GL.BLEND_SRC_ALPHA, 3, out);
        call(getter, GL.BLEND_DST_RGB, 4, out);
    }
    call('glBlendFunci', 4, GL.INVALID_ENUM, GL.ZERO);
    call('glBlendFunci', -1, GL.ONE, GL.ZERO);
    call('glBlendFunci', 2, GL.ONE, GL.SRC_ALPHA_SATURATE);
    call('glBlendFuncSeparatei', 0, GL.ONE, GL.ONE, GL.ZERO, GL.SRC_ALPHA_SATURATE);
    call('glBlendFuncSeparatei', 1, GL.ONE, GL.ZERO, GL.FUNC_ADD, GL.ZERO);
    call('glBegin', GL.TRIANGLES);
    call('glBlendFunci', 3, GL.ZERO, GL.ONE);
    call('glEnd');
    inspect();
    call('glPushAttrib', GL.COLOR_BUFFER_BIT);
    call('glBlendFunci', 0, GL.ONE, GL.ONE);
    call('glBlendFunci', 3, GL.ZERO, GL.ONE);
    call('glPopAttrib');
    inspect();
    call('glBlendFunc', GL.ONE, GL.ZERO);
    inspect();
    call('glBlendFunci', 0, GL.ZERO, GL.ONE);
    call('glBlendFuncSeparate', GL.ZERO, GL.ONE, GL.ONE, GL.ZERO);
    inspect();
});

test('indexed blend factors follow draw slots and distinguish cached pipelines', async t=>{
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const js = library(t, playedOpengl, undefined, shared, undefined, { recordDraws: true });
    const [, direct, worker] = await libraries(t);
    for (const lib of [js, direct, worker])
    {
        const { call, bytes, fake } = lib;
        const color = GL.COLOR_ATTACHMENT0;
        call('glGenFramebuffers', 1, 512);
        call('glBindFramebuffer', GL.FRAMEBUFFER, 1);
        call('glGenTextures', 4, 544);
        for (let i = 0; i < 4; i++)
        {
            call('glBindTexture', GL.TEXTURE_2D, i+1);
            call('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA8, 8, 8, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
            call('glFramebufferTexture2D', GL.FRAMEBUFFER, color+i, GL.TEXTURE_2D, i+1, 0);
        }
        const slots = new Uint32Array(bytes.buffer, bytes.byteOffset+704, 4);
        slots.set([color, color+1, color+2, color+3]);
        call('glDrawBuffers', 4, 704);
        call('glViewport', 0, 0, 8, 8);
        new Float32Array(bytes.buffer, bytes.byteOffset+1024, 6).set([-1, -1, 1, -1, 0, 1]);
        new Uint32Array(bytes.buffer, bytes.byteOffset+4096, 4).set([3, 1, 0, 0]);
        call('glVertexPointer', 2, GL.FLOAT, 0, 1024);
        call('glEnableClientState', GL.VERTEX_ARRAY);
        const draw = ()=>call('glDrawArraysIndirect', GL.TRIANGLES, 4096);
        call('glEnable', GL.BLEND);
        call('glBlendFunci', 1, GL.ZERO, GL.ZERO);
        call('glBlendFuncSeparatei', 2, GL.DST_COLOR, GL.SRC_COLOR, GL.ZERO, GL.ONE);
        call('glBlendFuncSeparateiARB', 3, GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA,
            GL.DST_ALPHA, GL.ONE_MINUS_DST_ALPHA);
        call('glBlendEquationSeparatei', 2, GL.MAX, GL.FUNC_ADD);
        draw();
        call('glBlendFunciARB', 3, GL.ONE, GL.ZERO);
        draw();
        call('glBlendFuncSeparatei', 3, GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA,
            GL.DST_ALPHA, GL.ONE_MINUS_DST_ALPHA);
        draw();
        slots.set([color+1, 0, 0, color]);
        call('glDrawBuffers', 4, 704);
        draw();
        if (lib === direct)
        {
            call('glFlush');
        }
        else
        {
            assert.equal(await call('wglSwapBuffers', 0x900d), 1);
            await lib.settled();
        }
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual(fake.errors, []);
        const pipelines = fake.of('createRenderPipeline').map(e=>
            e.descriptor.fragment.targets.filter(target=>target?.blend).map(({ blend })=>[
                blend.color.srcFactor, blend.color.dstFactor, blend.alpha.srcFactor,
                blend.alpha.dstFactor])).filter(list=>list.length);
        const first = ['one', 'zero', 'one', 'zero'];
        const second = ['zero', 'zero', 'zero', 'zero'];
        const third = ['one', 'one', 'zero', 'one'];
        const last = ['src-alpha', 'one-minus-src-alpha', 'dst-alpha', 'one-minus-dst-alpha'];
        assert.deepEqual(pipelines, [[first, second, third, last], [first, second, third, first],
            [first, last]]);
    }
});

test('indexed blend equations match JS broadcasts, slot zero, queries and errors', async t=>{
    const out = 0x3000;
    const call = compareGuests(await libraries(t), out);
    const rgb = GL.BLEND_EQUATION_RGB;
    const alpha = GL.BLEND_EQUATION_ALPHA;
    const inspect = ()=>{
        for (const key of [rgb, alpha])
        {
            call('glGetIntegerv', key, out);
            for (let i = 0; i < 4; i++) call('glGetIntegeri_v', key, i, out);
        }
    };
    inspect();
    call('glBlendEquationSeparate', GL.FUNC_SUBTRACT, GL.MAX);
    call('glBlendEquationi', 3, GL.MIN);
    call('glBlendEquationSeparatei', 0, GL.MAX, GL.FUNC_REVERSE_SUBTRACT);
    assert.equal(call('glGetIntegeri_v', rgb, 1, out), GL.FUNC_SUBTRACT);
    inspect();
    call('glBlendEquationiARB', 1, GL.FUNC_ADD);
    call('glBlendEquationSeparateiARB', 2, GL.MIN, GL.MAX);
    assert.equal(call('glGetIntegeri_v', rgb, 0, out), GL.MAX);
    assert.equal(call('glGetIntegeri_v', rgb, 1, out), GL.FUNC_ADD);
    assert.equal(call('glGetIntegeri_v', rgb, 2, out), GL.MIN);
    assert.equal(call('glGetIntegeri_v', alpha, 3, out), GL.MIN);
    assert.equal(call('glGetIntegeri_v', rgb, 4, out), 0xcccccccc);
    for (const getter of ['glGetBooleani_v', 'glGetInteger64i_v', 'glGetFloati_v',
        'glGetDoublei_v'])
    {
        call(getter, rgb, 1, out);
        call(getter, alpha, 2, out);
        call(getter, rgb, 4, out);
    }
    call('glBlendEquationSeparatei', 4, GL.ONE, GL.ZERO);
    call('glBlendEquationi', -1, GL.MIN);
    call('glBlendEquationSeparatei', 1, GL.ONE, GL.MAX);
    call('glBlendEquationSeparatei', 0, GL.MIN, GL.ZERO);
    call('glBegin', GL.TRIANGLES);
    call('glBlendEquationi', 3, GL.FUNC_ADD);
    call('glEnd');
    inspect();
    call('glPushAttrib', GL.COLOR_BUFFER_BIT);
    call('glBlendEquationi', 0, GL.MIN);
    call('glBlendEquationi', 3, GL.MAX);
    call('glPopAttrib');
    inspect();
    call('glBlendEquation', GL.FUNC_ADD);
    inspect();
    call('glBlendEquationi', 0, GL.MIN);
    call('glBlendEquationSeparate', GL.FUNC_REVERSE_SUBTRACT, GL.FUNC_SUBTRACT);
    inspect();
});

test('indexed equations follow compacted framebuffer slots and pipeline reuse', async t=>{
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const js = library(t, playedOpengl, undefined, shared, undefined, { recordDraws: true });
    const [, direct, worker] = await libraries(t);
    for (const lib of [js, direct, worker])
    {
        const { call, bytes, fake } = lib;
        const color = GL.COLOR_ATTACHMENT0;
        call('glGenFramebuffers', 1, 512);
        call('glBindFramebuffer', GL.FRAMEBUFFER, 1);
        call('glGenTextures', 2, 544);
        for (const id of [1, 2])
        {
            call('glBindTexture', GL.TEXTURE_2D, id);
            call('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA8, 8, 8, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
            call('glFramebufferTexture2D', GL.FRAMEBUFFER, color+id-1, GL.TEXTURE_2D, id, 0);
        }
        new Uint32Array(bytes.buffer, bytes.byteOffset+704, 4).set([color+1, 0, 0, color]);
        call('glDrawBuffers', 4, 704);
        call('glViewport', 0, 0, 8, 8);
        const draw = ()=>{
            call('glBegin', GL.TRIANGLES);
            call('glVertex2f', ...floats(-1, -1));
            call('glVertex2f', ...floats(1, -1));
            call('glVertex2f', ...floats(0, 1));
            call('glEnd');
        };
        call('glEnable', GL.BLEND);
        call('glBlendFunc', GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA);
        call('glBlendEquationSeparatei', 0, GL.FUNC_SUBTRACT, GL.MAX);
        call('glBlendEquationSeparatei', 3, GL.MIN, GL.FUNC_REVERSE_SUBTRACT);
        draw();
        call('glBlendEquationi', 3, GL.FUNC_ADD);
        draw();
        call('glBlendEquationSeparatei', 3, GL.MIN, GL.FUNC_REVERSE_SUBTRACT);
        draw();
        if (lib === direct)
        {
            call('glFlush');
        }
        else
        {
            assert.equal(await call('wglSwapBuffers', 0x900d), 1);
            await lib.settled();
        }
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual(fake.errors, []);
        const pipelines = fake.of('createRenderPipeline').map(e=>
            e.descriptor.fragment.targets.filter(target=>target?.blend).map(({ blend })=>[
                blend.color.operation, blend.color.srcFactor, blend.alpha.operation,
                blend.alpha.dstFactor])).filter(list=>list.length);
        const first = ['subtract', 'src-alpha', 'max', 'one'];
        assert.deepEqual(pipelines, [
            [first, ['min', 'one', 'reverse-subtract', 'one-minus-src-alpha']],
            [first, ['add', 'src-alpha', 'add', 'one-minus-src-alpha']],
        ]);
    }
});

test('indexed draw-buffer state reaches cached pipelines and masked clears on both paths',
    async t=>{
        const shared = await sharedGuest({ ramBytes: 0x40000 });
        const js = library(t, playedOpengl, undefined, shared, undefined, { recordDraws: true });
        const [, direct, worker] = await libraries(t);
        for (const lib of [js, direct, worker])
        {
            const { call, bytes, fake } = lib;
            const fb = GL.FRAMEBUFFER;
            const tex = GL.TEXTURE_2D;
            const color = GL.COLOR_ATTACHMENT0;
            call('glGenFramebuffers', 1, 512);
            call('glBindFramebuffer', fb, 1);
            call('glGenTextures', 2, 544);
            for (const id of [1, 2])
            {
                call('glBindTexture', tex, id);
                call('glTexImage2D', tex, 0, GL.RGBA8, 8, 8, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
                call('glFramebufferTexture2D', fb, color+id-1, tex, id, 0);
            }
            new Uint32Array(bytes.buffer, bytes.byteOffset+704, 2).set([color+1, color]);
            call('glDrawBuffers', 2, 704);
            call('glViewport', 0, 0, 8, 8);
            const draw = ()=>{
                call('glBegin', GL.TRIANGLES);
                call('glVertex2f', ...floats(-1, -1));
                call('glVertex2f', ...floats(1, -1));
                call('glVertex2f', ...floats(0, 1));
                call('glEnd');
            };
            call('glBlendFunc', GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA);
            call('glEnablei', GL.BLEND, 1);
            call('glColorMaski', 0, 0, 0, 0, 0);
            call('glColorMaski', 1, 1, 0, 0, 1);
            call('glClear', GL.COLOR_BUFFER_BIT);
            call('glColorMaski', 0, 1, 1, 1, 1);
            call('glColorMaski', 1, 0, 1, 1, 0);
            call('glClearBufferfv', GL.COLOR, 1, 800);
            call('glScissor', 1, 2, 3, 4);
            call('glEnablei', GL.SCISSOR_TEST, 0);
            draw();
            call('glDisablei', GL.SCISSOR_TEST, 0);
            call('glEnablei', GL.BLEND, 0);
            call('glDisablei', GL.BLEND, 1);
            draw();
            call('glColorMaski', 1, 1, 0, 0, 0);
            draw();
            call('glColorMaski', 1, 0, 1, 1, 0);
            draw();
            // The live pass compacts missing attachments. State still belongs to slot 3.
            new Uint32Array(bytes.buffer, bytes.byteOffset+720, 4).set([0, 0, 0, color]);
            call('glDrawBuffers', 4, 720);
            call('glColorMaski', 3, 0, 1, 0, 1);
            call('glEnablei', GL.BLEND, 3);
            call('glClear', GL.COLOR_BUFFER_BIT);
            draw();
            if (lib === direct)
            {
                call('glFlush');
            }
            else
            {
                assert.equal(await call('wglSwapBuffers', 0x900d), 1);
                await lib.settled();
            }
            assert.equal(call('glGetError'), GL.NO_ERROR);
            assert.deepEqual(fake.errors, []);
            const scissors = fake.of('setScissorRect').map(e=>e.rect).filter(rect=>rect[0] === 1);
            assert.deepEqual(scissors, [[1, 2, 3, 4]]);
            const targets = fake.of('createRenderPipeline')
                .map(e=>e.descriptor.fragment.targets.filter(Boolean));
            const cleared = target=>target.blend?.color.srcFactor === 'constant';
            const draws = targets.filter(list=>!list.some(cleared)
                && list.some(target=>target.blend));
            assert.deepEqual(draws.map(list=>list.map(target=>
                [target.writeMask, target.blend?.color.srcFactor])), [
                [[15, undefined], [6, 'src-alpha']],
                [[15, 'src-alpha'], [6, undefined]],
                [[15, 'src-alpha'], [1, undefined]],
                [[10, 'src-alpha']],
            ]);
            const clears = targets.filter(list=>list.some(cleared)
                || (!list.some(target=>target.blend)
                    && list.some(target=>target.writeMask !== 15)));
            assert.deepEqual(clears.map(list=>list.map(target=>target.writeMask).filter(Boolean)),
                [[9], [6], [10]]);
        }
    });

test('JS, direct and worker GL snapshot raster attributes and clip only on W and Z', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 4096;
    const call = compareGuests(contexts, out);
    const query = (key, n)=>{
        for (const getter of ['glGetBooleanv', 'glGetIntegerv', 'glGetFloatv', 'glGetDoublev'])
        {
            call(getter, key, out);
        }
        const { bytes } = contexts[0];
        return [...new Float64Array(bytes.buffer, bytes.byteOffset+out, n)];
    };
    const snapshot = ()=>({
        position: query(GL.CURRENT_RASTER_POSITION, 4),
        valid: query(GL.CURRENT_RASTER_POSITION_VALID, 1)[0],
        color: query(GL.CURRENT_RASTER_COLOR, 4),
        coords: query(GL.CURRENT_RASTER_TEXTURE_COORDS, 4),
        distance: query(GL.CURRENT_RASTER_DISTANCE, 1)[0],
        index: query(GL.CURRENT_RASTER_INDEX, 1)[0],
    });
    // Guest queries on the recorded path can be answered by its JS model.
    // Drain playback and inspect the Rust snapshot independently as well.
    const checkPlayed = async expected=>{
        await contexts[2].call('wglSwapBuffers', 0x900d);
        assert.deepEqual([...played.glGetFloatv(GL.CURRENT_RASTER_POSITION)], expected.position);
        assert.deepEqual([...played.glGetFloatv(GL.CURRENT_RASTER_COLOR)], expected.color);
        assert.deepEqual([...played.glGetFloatv(GL.CURRENT_RASTER_TEXTURE_COORDS)],
            expected.coords);
        assert.equal(played.glGetFloatv(GL.CURRENT_RASTER_DISTANCE)[0], expected.distance);
        assert.equal(played.glIsEnabled(GL.CURRENT_RASTER_POSITION_VALID), expected.valid);
        assert.equal(played.glGetError(), GL.NO_ERROR);
    };
    const initial = snapshot();
    assert.deepEqual(initial, { position: [0, 0, 0, 1], valid: 1, color: [1, 1, 1, 1],
        coords: [0, 0, 0, 1], distance: 0, index: 1 });
    call('glViewport', -10, 5, 120, 80);
    call('glDepthRange', ...doubles(0.9, 0.1));
    call('glPushAttrib', GL.VIEWPORT_BIT);
    call('glDepthRange', ...doubles(-1, 2));
    call('glPopAttrib');
    assert.deepEqual(query(GL.DEPTH_RANGE, 2), [0.9, 0.1]);
    call('glRasterPos2f', ...floats(-2, 3));
    assert.deepEqual(snapshot(), { ...initial, position: [-70, 165, 0.5, 1] });
    call('glColor4f', ...floats(0.25, 0.5, 0.75, 0.125));
    call('glTexCoord4f', ...floats(2, 3, 4, 5));
    call('glActiveTexture', GL.TEXTURE1);
    call('glTranslatef', ...floats(0.25, -0.5, -0.25));
    call('glMatrixMode', GL.PROJECTION);
    call('glScalef', ...floats(2, 1, 2));
    call('glRasterPos4f', ...floats(0.5, 1, 1.5, 2));
    const saved = snapshot();
    assert.deepEqual(saved, { position: [110, 45, 0.5-0.4, 2], valid: 1,
        color: [0.25, 0.5, 0.75, 0.125], coords: [2, 3, 4, 5], distance: 0.5, index: 1 });
    call('glPushAttrib', GL.CURRENT_BIT);
    call('glColor3f', ...floats(1, 0, 0));
    call('glTexCoord2f', ...floats(-1, -2));
    call('glFogCoordf', ...floats(-3.5));
    for (const [z, w] of [[2, 1], [-1, 1], [0, 0], [0, -1]])
    {
        call('glRasterPos4f', ...floats(0, 0, z, w));
        assert.deepEqual(snapshot(), { ...saved, valid: 0 });
    }
    await checkPlayed({ ...saved, valid: 0 });
    call('glPushAttrib', GL.CURRENT_BIT);
    for (const z of [-1, 0.25, 2])
    {
        call('glWindowPos3f', ...floats(-25.5, 800, z));
        assert.deepEqual(snapshot(),
            { position: [-25.5, 800, 0.9-0.8*Math.min(1, Math.max(0, z)), 1],
                valid: 1, color: [1, 0, 0, 1], coords: [-1, -2, 0, 1], distance: -3.5, index: 1 });
    }
    await checkPlayed(snapshot());
    call('glPopAttrib');
    assert.deepEqual(snapshot(), { ...saved, valid: 0 });
    call('glPopAttrib');
    assert.deepEqual(snapshot(), saved);
    call('glRasterPos3f', ...floats(-0.25, 0.5, -0.25));
    assert.deepEqual(snapshot(), { ...saved, position: [50, 45, 0.9, 1] });
    call('glEnable', GL.LIGHTING);
    call('glEnable', GL.LIGHT0);
    call('glRasterPos2f', ...floats(0, 0));
    const lit = 0.2 * 0.2 + 0.8;
    assert.deepEqual(snapshot().color, [lit, lit, lit, 1]);
    await checkPlayed(snapshot());
    call('glEnable', GL.COLOR_MATERIAL);
    call('glEnable', GL.NORMALIZE);
    call('glNormal3f', ...floats(1, 0, 1));
    for (const { bytes } of contexts)
    {
        new Float32Array(bytes.buffer, bytes.byteOffset+2048, 8).set([
            0.5, 0, 1, 1, 0.5, 0.25, 0.125, 1,
        ]);
    }
    call('glLightfv', GL.LIGHT0, GL.POSITION, 2048);
    call('glLightf', GL.LIGHT0, GL.LINEAR_ATTENUATION, ...floats(0.5));
    call('glMaterialfv', GL.FRONT, GL.SPECULAR, 2064);
    call('glMaterialf', GL.FRONT, GL.SHININESS, ...floats(2.5));
    call('glRasterPos3f', ...floats(0, 0, 0.25));
    call('glGetFloatv', GL.CURRENT_RASTER_COLOR, out);
    const shaded = new Float32Array(contexts[0].bytes.buffer, contexts[0].bytes.byteOffset+out, 4);
    assert.ok(shaded[0] > 0.25 && shaded[0] < 1);
    assert.equal(shaded[3], 0.125);
    call('glWindowPos3f', ...floats(1, 2, 0.5));
    assert.deepEqual(snapshot().color, saved.color);
    call('glFlush');
});

test('raster and window positions reject immediate mode and core contexts', async t=>{
    for (const core of [false, true])
    {
        const contexts =
            await libraries(t, core ? [0x2091, 4, 0x2092, 6, 0x9126, 1, 0] : undefined);
        for (const { call, bytes } of contexts)
        {
            for (const name of ['glRasterPos2f', 'glRasterPos3f', 'glRasterPos4f', 'glWindowPos3f'])
            {
                if (!core)
                {
                    call('glBegin', GL.POINTS);
                }
                call(name, ...floats(1, 2, 3, 4).slice(0, Number(name.at(-2))));
                if (!core)
                {
                    call('glEnd');
                }
                assert.equal(call('glGetError'), GL.INVALID_OPERATION, name);
                call('glGetFloatv', GL.CURRENT_RASTER_POSITION, 1024);
                assert.deepEqual([...new Float32Array(bytes.buffer, bytes.byteOffset+1024, 4)],
                    [0, 0, 0, 1]);
                assert.equal(call('glGetError'), GL.NO_ERROR);
            }
        }
    }
});

test('pixel zoom and transfer state match JS getters, attribute restores and replay', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 4096;
    const call = compareGuests(contexts, out);
    const keys = [GL.ZOOM_X, GL.ZOOM_Y, ...TRANSFER_STATE.map(entry=>entry.query)];
    const check = async()=>{
        const values = keys.map(key=>{
            for (const getter of ['glGetBooleanv', 'glGetIntegerv', 'glGetFloatv', 'glGetDoublev'])
            {
                call(getter, key, out);
            }
            const { bytes } = contexts[0];
            return new DataView(bytes.buffer, bytes.byteOffset).getFloat64(out, true);
        });
        await contexts[2].call('wglSwapBuffers', 0x900d);
        assert.deepEqual(keys.map(key=>played.glGetFloatv(key)[0]), values);
        assert.equal(played.glGetError(), GL.NO_ERROR);
    };
    await check();
    call('glPushAttrib', GL.PIXEL_MODE_BIT);
    call('glPixelZoom', ...floats(-1.5, 0));
    for (const { query } of TRANSFER_STATE)
    {
        call('glPixelTransferf', query, ...floats(-2.75));
    }
    call('glPixelTransferi', LEGACY.INDEX_OFFSET, 16777217);
    call('glIsEnabled', LEGACY.MAP_COLOR);
    call('glPixelTransferf', GL.ZOOM_X, ...floats(1));
    call('glPixelTransferf', 0x80d2, ...floats(1));
    await check();
    call('glPopAttrib');
    await check();
});

test('stencil and index transfers report the same limitations once per context as JS', async t=>{
    const messages = [];
    const options = { divergence(api, detail){
        if (/pixel transfer of indices|glDrawPixels|glCopyPixels/.test(detail))
        {
            messages.push(detail);
        }
    } };
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const js = library(t, playedOpengl, undefined, shared, undefined, options);
    const [, direct, worker] = await libraries(t, undefined, [], options);
    for (const { call, bytes, fake, worker: remote } of [js, direct, worker])
    {
        messages.length = 0;
        const flush = async()=>{
            if (remote)
            {
                await call('wglSwapBuffers', 0x900d);
            }
            else
            {
                call('glFlush');
            }
        };
        call('glBegin', GL.POINTS);
        call('glPixelTransferi', LEGACY.MAP_STENCIL, 1);
        call('glEnd');
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        call('glPixelTransferf', LEGACY.INDEX_SHIFT, ...floats(-0.75));
        call('glPixelTransferi', LEGACY.INDEX_OFFSET, 0);
        call('glPixelTransferi', LEGACY.MAP_STENCIL, 0);
        call('glPixelTransferi', LEGACY.DEPTH_SCALE, 1);
        call('glPixelTransferi', LEGACY.DEPTH_BIAS, 0);
        call('glPixelTransferi', LEGACY.RED_SCALE, 2);
        await flush();
        assert.deepEqual(messages, []);

        call('glPushAttrib', GL.PIXEL_MODE_BIT);
        call('glPixelTransferi', LEGACY.MAP_STENCIL, -1);
        call('glGetIntegerv', LEGACY.MAP_STENCIL, 4096);
        assert.equal(new DataView(bytes.buffer, bytes.byteOffset).getInt32(4096, true), 1);
        await flush();
        assert.equal(messages.length, 1);
        assert.match(messages[0], /pixel transfer of indices, stencil or depth/);
        call('glPopAttrib');
        call('glPixelTransferf', LEGACY.INDEX_SHIFT, ...floats(-2.75));
        call('glPixelTransferi', LEGACY.INDEX_OFFSET, 7);
        call('glPixelTransferi', LEGACY.DEPTH_SCALE, 0);
        for (const kind of [GL.STENCIL, GL.DEPTH])
        {
            call('glDrawPixels', 1, 1, GL.STENCIL_INDEX, GL.UNSIGNED_BYTE, 1024);
            call('glDrawPixels', 1, 1, GL.COLOR_INDEX, GL.UNSIGNED_BYTE, 1024);
            call('glCopyPixels', 0, 0, 1, 1, kind);
            await flush();
        }
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual(messages.slice(1), [
            `glDrawPixels with format ${GL.STENCIL_INDEX} was accepted and drew nothing`,
            `glDrawPixels with format ${GL.COLOR_INDEX} was accepted and drew nothing`,
            'glCopyPixels of depth or stencil was accepted and copied nothing',
        ]);
        bytes.fill(0xa5, 4096, 4100);
        await call('glReadPixels', 0, 0, 1, 1, GL.STENCIL_INDEX, GL.UNSIGNED_BYTE, 4096);
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        assert.deepEqual([...bytes.slice(4096, 4100)], [0xa5, 0xa5, 0xa5, 0xa5]);
        assert.equal(fake.count('draw'), 0);
        assert.equal(fake.count('copyTextureToTexture'), 0);
    }
});

test('pixel transfers scale and bias actual uploads, subimages and reads on both paths', async t=>{
    for (const { call, bytes } of await libraries(t))
    {
        const input = 8192;
        const out = 4096;
        const tex = GL.TEXTURE_2D;
        const set = (key, value)=>call('glPixelTransferf', key, ...floats(value));
        const source = [201, 60, 200, 30, 80, 200, 20, 200];
        bytes.set(source, input);
        call('glBindTexture', tex, 1);
        call('glPixelZoom', ...floats(-2, 0));
        call('glPushAttrib', GL.PIXEL_MODE_BIT);
        set(LEGACY.RED_SCALE, 0.5);
        set(LEGACY.GREEN_BIAS, -0.25);
        set(LEGACY.BLUE_SCALE, 2);
        set(LEGACY.ALPHA_BIAS, 0.5);
        call('glTexImage2D', tex, 0, GL.RGBA8, 2, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, input);
        call('glTexSubImage2D', tex, 0, 1, 0, 1, 1, GL.BGRA, GL.UNSIGNED_BYTE, input+4);
        call('glPopAttrib');
        assert.equal(call('glGetError'), GL.NO_ERROR);
        const read = async expected=>{
            bytes.fill(0xcc, out, out+8);
            await call('glGetTexImage', tex, 0, GL.RGBA, GL.UNSIGNED_BYTE, out);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            assert.deepEqual([...bytes.slice(out, out+8)], expected);
        };
        const stored = [101, 0, 255, 158, 10, 136, 160, 255];
        await read(stored);
        set(LEGACY.RED_BIAS, 0.5);
        // The JS double calculation for 101 / 255 + 0.5 lands just below 228.5
        // after scaling back to bytes. Named and robust getters skip the transfer.
        await read([228, 0, 255, 158, 138, 136, 160, 255]);
        for (const [name, object] of [['glGetTextureImage', 1], ['glGetnTexImage', tex]])
        {
            bytes.fill(0xcc, out, out+8);
            await call(name, object, 0, GL.RGBA, GL.UNSIGNED_BYTE, 8, out);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            assert.deepEqual([...bytes.slice(out, out+8)], stored, name);
        }
        set(LEGACY.MAP_COLOR, 1);
        await read(Array(8).fill(0));
        set(LEGACY.MAP_COLOR, 0);
        set(LEGACY.RED_BIAS, 0);
        await read(stored);
        assert.deepEqual([...bytes.slice(input, input+8)], source);
        set(LEGACY.BLUE_BIAS, 0.5);
        call('glPixelStorei', GL.PACK_SKIP_PIXELS, 1);
        await call('glReadPixels', -1, 0, 2, 1, GL.BGRA, GL.UNSIGNED_SHORT, out);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual([...new Uint16Array(bytes.buffer, bytes.byteOffset+out+8, 8)],
            [32896, 0, 0, 0, 32896, 0, 0, 0]);
    }
});

test('pixel mode setters reject immediate mode and core contexts', async t=>{
    for (const core of [false, true])
    {
        const contexts =
            await libraries(t, core ? [0x2091, 4, 0x2092, 6, 0x9126, 1, 0] : undefined);
        for (const { call } of contexts)
        {
            for (const [name, ...args] of [['glPixelZoom', ...floats(3, -1)],
                ['glPixelTransferf', LEGACY.BLUE_SCALE, ...floats(0.5)],
                ['glPixelMapfv', LEGACY.PIXEL_MAP_R_TO_R, 1, 4096],
                ['glGetPixelMapfv', LEGACY.PIXEL_MAP_R_TO_R, 4096]])
            {
                if (!core)
                {
                    call('glBegin', GL.POINTS);
                }
                call(name, ...args);
                if (!core)
                {
                    call('glEnd');
                }
                assert.equal(call('glGetError'), GL.INVALID_OPERATION, name+' core='+core);
            }
        }
    }
});

test('pixel transfers leave unpack buffers intact and snapshot pending pack writes', async t=>{
    const { rust, source, out } = await compareMaps(t);
    const { call, bytes } = rust;
    const pack = GL.PIXEL_PACK_BUFFER;
    const unpack = GL.PIXEL_UNPACK_BUFFER;
    const set = value=>call('glPixelTransferf', LEGACY.RED_BIAS, ...floats(value));
    call('glBindBuffer', unpack, 1);
    call('glBufferData', unpack, 16, source, GL.STATIC_DRAW);
    call('glBindTexture', GL.TEXTURE_2D, 1);
    set(1);
    call('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA8, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    set(0);
    await call('glGetTexImage', GL.TEXTURE_2D, 0, GL.RGBA, GL.UNSIGNED_BYTE, out);
    assert.deepEqual([...bytes.slice(out, out+4)], [255, 2, 3, 4]);
    call('glGetBufferSubData', unpack, 0, 4, out);
    assert.deepEqual([...bytes.slice(out, out+4)], [1, 2, 3, 4]);
    call('glBindBuffer', pack, 1);
    set(0.5);
    const pending = call('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, 1);
    set(0);
    await pending;
    call('glGetBufferSubData', pack, 0, 6, out);
    assert.deepEqual([...bytes.slice(out, out+6)], [1, 128, 0, 0, 0, 6]);
    assert.equal(call('glGetError'), GL.NO_ERROR);
});

test('clip control validates both enums and belongs to the transform attribute group', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const call = compareGuests(contexts, 4096);
    const check = (origin, depth)=>{
        for (const [key, value] of [[GL.CLIP_ORIGIN, origin], [GL.CLIP_DEPTH_MODE, depth]])
        {
            assert.equal(call('glGetIntegerv', key, 4096), value);
            for (const name of ['glGetBooleanv', 'glGetFloatv', 'glGetDoublev'])
            {
                call(name, key, 4096);
            }
        }
    };
    check(GL.LOWER_LEFT, GL.NEGATIVE_ONE_TO_ONE);
    call('glClipControl', GL.UPPER_LEFT, GL.ZERO_TO_ONE);
    call('glClipControl', 0, GL.NEGATIVE_ONE_TO_ONE);
    call('glClipControl', GL.LOWER_LEFT, 0);
    check(GL.UPPER_LEFT, GL.ZERO_TO_ONE);
    call('glPushAttrib', GL.TRANSFORM_BIT);
    call('glClipControl', GL.LOWER_LEFT, GL.NEGATIVE_ONE_TO_ONE);
    call('glDepthRange', ...doubles(0.75, 0.25));
    call('glPopAttrib');
    check(GL.UPPER_LEFT, GL.ZERO_TO_ONE);
    call('glPushAttrib', GL.VIEWPORT_BIT);
    call('glClipControl', GL.LOWER_LEFT, GL.ZERO_TO_ONE);
    call('glPopAttrib');
    for (const { call: ask } of contexts)
    {
        ask('glBegin', GL.TRIANGLES);
        ask('glClipControl', GL.UPPER_LEFT, GL.NEGATIVE_ONE_TO_ONE);
        ask('glEnd');
        assert.equal(ask('glGetError'), GL.INVALID_OPERATION);
    }
    check(GL.LOWER_LEFT, GL.ZERO_TO_ONE);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.deepEqual([...played.glGetIntegerv(GL.CLIP_ORIGIN)], [GL.LOWER_LEFT]);
    assert.deepEqual([...played.glGetIntegerv(GL.CLIP_DEPTH_MODE)], [GL.ZERO_TO_ONE]);
    assert.deepEqual([...played.glGetFloatv(GL.DEPTH_RANGE)], [0.75, 0.25]);
    assert.ok(context().play(record(1056, GL.UPPER_LEFT)) < 0);
});

test('clip conversion matches JS uniforms and ordered WebGPU viewports on both paths', async t=>{
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const js = library(t, playedOpengl, undefined, shared, undefined, { recordDraws: true });
    const [, direct, worker] = await libraries(t);
    const results = [];
    for (const lib of [js, direct, worker])
    {
        const { call, fake } = lib;
        const draw = ()=>{
            call('glBegin', GL.TRIANGLES);
            call('glVertex2f', ...floats(-1, -1));
            call('glVertex2f', ...floats(1, -1));
            call('glVertex2f', ...floats(0, 1));
            call('glEnd');
        };
        call('glViewport', -2, 1, 7, 4);
        draw();
        call('glClipControl', GL.UPPER_LEFT, GL.ZERO_TO_ONE);
        draw();
        call('glDepthRange', ...doubles(0.875, 0.125));
        draw();
        call('glClipControl', GL.UPPER_LEFT, GL.NEGATIVE_ONE_TO_ONE);
        draw();
        call('glClipControl', GL.LOWER_LEFT, GL.NEGATIVE_ONE_TO_ONE);
        draw();
        call('glGenFramebuffers', 1, 512);
        call('glGenTextures', 1, 544);
        call('glBindFramebuffer', GL.FRAMEBUFFER, 1);
        call('glBindTexture', GL.TEXTURE_2D, 1);
        call('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA8, 8, 8, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
        call('glFramebufferTexture2D', GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, 1, 0);
        draw();
        call('glClipControl', GL.UPPER_LEFT, GL.ZERO_TO_ONE);
        call('glDepthRange', ...doubles(-1, 2));
        draw();
        // The viewport rounds these to equal bounds, but clip direction still changes.
        call('glDepthRange', ...doubles(0.5 + Number.EPSILON, 0.5));
        draw();
        call('glDepthRange', ...doubles(0.5, 0.5));
        draw();
        if (lib === direct)
        {
            call('glFlush');
        }
        else
        {
            assert.equal(await call('wglSwapBuffers', 0x900d), 1);
            await lib.settled();
        }
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual(fake.errors, []);
        const index = lib === js ? UNIFORM.clipControl
            : 4 * Number(
                fake.of('createShaderModule')[0].descriptor.code.match(/let ctl=u\[(\d+)\]/)[1]);
        const factors = fake.of('setBindGroup').flatMap(c=>c.resolved)
            .filter(b=>b.binding === 0 && (b.buffer.descriptor.usage & 64))
            .map(({ range })=>[...new Float32Array(range.buffer, range.byteOffset+index*4, 3)]);
        // Exclude the backend's full-target setup and presentation passes.
        // Live elides repeated bounds after WebGPU's f32 conversion.
        const views = fake.of('setViewport').filter(c=>c.rect[2] === 5)
            .map(c=>c.rect.map(Math.fround))
            .filter((rect, i, all)=>!i || rect.some((v, k)=>v !== all[i-1][k]));
        results.push({ factors, views });
    }
    assert.deepEqual(results[0].factors, [[1, 0.5, 0.5], [-1, 1, 0], [-1, -1, 1],
        [-1, -0.5, 0.5], [1, -0.5, 0.5], [-1, -0.5, 0.5], [1, 1, 0], [1, -1, 1], [1, 1, 0]]);
    assert.ok(results[0].views.some(v=>v[4] === 0.125 && v[5] === 0.875));
    assert.deepEqual(results[1], results[0], 'direct');
    assert.deepEqual(results[2], results[0], 'worker');
});

test('clip control applies before polygon boundary extraction and point expansion', ()=>{
    const { play, target, fake } = sink(undefined, true);
    const vertex = (x, y, z)=>record('glVertex3f', ...floats(x, y, z));
    const face = [record('glBegin', GL.TRIANGLES), vertex(-1, -1, -0.5),
        vertex(1, -1, 0.5), vertex(0, 1, 0.5), record('glEnd')];
    const commands = [record('glPolygonMode', GL.FRONT, GL.LINE),
        record('glPolygonMode', GL.BACK, GL.POINT), ...face,
        record(1056, GL.LOWER_LEFT, GL.ZERO_TO_ONE), ...face,
        record(1056, GL.UPPER_LEFT, GL.ZERO_TO_ONE), ...face,
        record('glPointSize', ...floats(4)), record('glBegin', GL.POINTS),
        vertex(0, 0, -0.25), record('glEnd'), record(1005)];
    assert.equal(play(0, ...commands), commands.length);
    // Cutting the negative-Z corner makes four edges, then a Y flip selects back points.
    assert.deepEqual(fake.of('draw').slice(0, 3).map(c=>c.args[0]), [6, 8, 4]);
    const code = fake.of('createShaderModule').at(-1).descriptor.code;
    assert.match(code, /o\.position\.z<0\.\|\|o\.position\.z>clip\.w/);
    assert.deepEqual(fake.errors, []);
    target.close();
});

test('fragment output bindings and reflection follow the last link on JS, direct and worker',
    async t=>{
        const contexts = await libraries(t);
        const out = 0x3000;
        const call = compareGuests(contexts, out, true);
        const query = compareGuests(contexts, out);
        const string = text=>{
            for (const { bytes } of contexts) bytes.set(new TextEncoder().encode(text+'\0'), 4200);
            return 4200;
        };
        const p = call('glCreateProgram');
        const bind = (location, name)=>call('glBindFragDataLocation', p, location, string(name));
        const get = name=>call('glGetFragDataLocation', p, string(name));
        const link = expected=>{
            call('glLinkProgram', p);
            assert.equal(query('glGetProgramiv', p, GL.LINK_STATUS, out), expected);
        };
        assert.equal(get('pair'), -1);
        for (const { bytes } of contexts)
        {
            new DataView(bytes.buffer, bytes.byteOffset).setUint32(
                4096,
                4200, true);
        }
        for (const [type, source] of [
            [GL.VERTEX_SHADER, '#version 330\nin vec4 pos; void main(){gl_Position=pos;}'],
            [GL.FRAGMENT_SHADER, '#version 330\nout vec4 pair[2]; out vec2 base; out vec4'
                + ' unused;'
            +'layout(location=1) out vec4 fixedColor; void main(){pair[0]=vec4(0.25);'
            +'pair[1]=vec4(0.75);base=pair[1].xy;}'],
        ])
        {
            const shader = call('glCreateShader', type);
            string(source);
            call('glShaderSource', shader, 1, 4096, 0);
            call('glCompileShader', shader);
            assert.equal(query('glGetShaderiv', shader, GL.COMPILE_STATUS, out), 1);
            call('glAttachShader', p, shader);
            assert.equal(call('glGetFragDataLocation', shader, string('base')), -1);
        }
        bind(0, 'unused');
        bind(0, 'fixedColor');
        bind(0, 'base');
        bind(4, 'base');
        bind(0, 'gl_FragColor');
        link(1);
        const names = ['base', 'fixedColor', 'pair', 'pair[0]', 'pair[1]', 'pair[2]', 'pair[-1]',
            'base[0]', 'unused', 'missing', 'gl_FragColor'];
        assert.deepEqual(names.map(get), [0, 1, 2, 2, 3, -1, -1, -1, -1, -1, -1]);
        bind(1, 'base');
        assert.equal(get('base'), 0);
        link(0);
        assert.equal(get('base'), -1);
        bind(0, 'base');
        bind(3, 'pair');
        link(0);
        bind(2, 'pair');
        link(1);
        assert.equal(get('pair[1]'), 3);
    });

test('linked fragment colors reach compacted draw buffers and pipeline keys on direct and worker',
    async t=>{
        const [, direct, worker] = await libraries(t);
        for (const lib of [direct, worker])
        {
            const { call, bytes, fake } = lib;
            const p = call('glCreateProgram');
            const words = new Uint32Array(bytes.buffer, bytes.byteOffset, 2048);
            words[1024] = 4200;
            const string = text=>{
                bytes.set(new TextEncoder().encode(text+'\0'), 4200);
                return 4200;
            };
            for (const [type, source] of [[GL.VERTEX_SHADER, positionVS],
                [GL.FRAGMENT_SHADER, '#version 330\nout vec4 pair[2];out vec2 base;'
                +'void main(){pair[0]=vec4(0.25);pair[1]=vec4(0.75);base=pair[1].xy;}']])
            {
                const shader = call('glCreateShader', type);
                string(source);
                call('glShaderSource', shader, 1, 4096, 0);
                call('glCompileShader', shader);
                call('glAttachShader', p, shader);
            }
            call('glBindFragDataLocation', p, 2, string('pair'));
            call('glLinkProgram', p);
            call('glUseProgram', p);
            call('glGenFramebuffers', 1, 512);
            call('glBindFramebuffer', GL.FRAMEBUFFER, 1);
            const color = GL.COLOR_ATTACHMENT0;
            call('glGenTextures', 2, 544);
            for (const id of [1, 2])
            {
                call('glBindTexture', GL.TEXTURE_2D, id);
                call('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA8, 8, 8, 0, GL.RGBA,
                    GL.UNSIGNED_BYTE, 0);
                call('glFramebufferTexture2D', GL.FRAMEBUFFER, color+id-1, GL.TEXTURE_2D, id, 0);
            }
            call('glViewport', 0, 0, 8, 8);
            call('glBindBuffer', GL.ARRAY_BUFFER, 1);
            words.set(floats(-1, -1, 0, 1, 1, -1, 0, 1, 0, 1, 0, 1), 1500);
            call('glBufferData', GL.ARRAY_BUFFER, 48, 6000, GL.STATIC_DRAW);
            call('glVertexAttribPointer', 0, 4, GL.FLOAT, 0, 16, 0);
            call('glEnableVertexAttribArray', 0);
            const draw = slots=>{
                words.set(slots, 176);
                call('glDrawBuffers', slots.length, 704);
                call('glDrawArrays', GL.TRIANGLES, 0, 3);
            };
            draw([color+1, 0, 0, color]);
            draw([0, color+1, color]);
            draw([0, 0, 0, color]);
            call('glBindFragDataLocation', p, 0, string('pair'));
            call('glLinkProgram', p);
            draw([color, color+1]);
            if (lib === direct)
            {
                call('glFlush');
            }
            else
            {
                assert.equal(await call('wglSwapBuffers', 0x900d), 1);
                await lib.settled();
            }
            assert.equal(call('glGetError'), GL.NO_ERROR);
            assert.deepEqual(fake.errors, []);
            assert.equal(fake.count('draw'), 4);
            const fragments =
            fake.of('createShaderModule').map(e=>e.descriptor.code.split('@fragment')[1]);
            const base = 'vec4f((fg_base),0.,1.)';
            const pair = (/** @type {number} */ k)=>`(fg_pair[${k}])`;
            assert.ok(fragments[0].includes(`col=${base};return Colors(col,${pair(1)});`));
            assert.ok(fragments[1].includes(`return Colors(vec4f(0.),${pair(0)});`));
            assert.ok(fragments[2].includes(`return ${pair(1)};`));
            assert.ok(fragments[3].includes(`col=${pair(0)};return Colors(col,${pair(1)});`));
        }
    });

test('unused fragment outputs leave no color expression and fixed output ranges reserve slots',
    async t=>{
        const { both, play, fake } = await glslPair(t);
        const vs = '#version 330\nin vec4 pos;void main(){gl_Position=pos;}';
        for (const gl of both)
        {
            const p =
            glslProgram(gl, vs, '#version 330\nout vec4 pair[2];layout(location=1) out vec4 one;'
            +'out vec4 extra;void main(){pair[0]=vec4(0.5);extra=pair[0];}');
            assert.equal(gl.fragData(p, 'pair', 'location'), 2);
            assert.equal(gl.fragData(p, 'extra', 'location'), 0);
            gl.bindFragData(p, 0, 1, 'extra');
            gl.glLinkProgram(p);
            assert.equal(gl.fragData(p, 'extra', 'index'), 1);
            assert.equal(gl.fragData(p, 'pair[1]', 'location'), 3);
            gl.bindFragData(p, 1, 1, 'extra');
            assert.equal(gl.glGetError(), GL.INVALID_VALUE);
            const empty = glslProgram(gl, vs, '#version 330\nout vec4 unused;void main(){}');
            assert.equal(gl.fragData(empty, 'unused', 'location'), -1);
            gl.glUseProgram(empty);
            assert.equal(gl.glGetError(), 0);
        }
        play(record('glBindBuffer', GL.ARRAY_BUFFER, 1),
            record('glBufferData', GL.ARRAY_BUFFER, 36, 0, GL.STATIC_DRAW),
            record('glVertexAttribPointerARB', 0, 3, GL.FLOAT, 0, 12, 0),
            record('glEnableVertexAttribArrayARB', 0),
            record('glDrawArrays', GL.TRIANGLES, 0, 3));
        const code = fake.of('createShaderModule')[0].descriptor.code;
        // JavaScript writes gl_FragColor there too, which nothing wrote: zeros.
        assert.match(code, /fn fmain\(\) \{\s*\}/);
        assert.match(code, /col=fgl_FragColor;return col;/);
    });

test('pixel maps match JS sizes, typed conversion, bounds and pixel buffers', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const input = 8192;
    const out = 4096;
    const call = compareGuests(contexts, out);
    const red = LEGACY.PIXEL_MAP_R_TO_R;
    const index = LEGACY.PIXEL_MAP_I_TO_I;
    const size = map=>call('glGetIntegerv', map + LEGACY.PIXEL_MAP_SIZE, out);
    for (const { bytes } of contexts)
    {
        const view = new DataView(bytes.buffer, bytes.byteOffset);
        [-2.5, 0.5, 1.75, 80000].forEach((v, i)=>view.setFloat32(input+1+i*4, v, true));
        view.setUint32(input+32, 0x87654321, true);
        view.setUint32(input+36, 0xffffffff, true);
    }
    assert.equal(call('glGetIntegerv', GL.MAX_PIXEL_MAP_TABLE, out), 256);
    for (let map = index; map <= LEGACY.PIXEL_MAP_A_TO_A; map++)
    {
        assert.equal(size(map), 1);
        assert.equal(call('glGetPixelMapfv', map, out), 0);
        call('glPixelMapfv', map, 3, input+1);
        assert.equal(size(map), map < red ? 1 : 3);
        call('glPixelMapfv', map, 4, input+1);
        for (const type of ['f', 'us', 'ui']) call('glGetPixelMap'+type+'v', map, out+1);
    }
    call('glPixelMapfv', index, 256, input);
    assert.equal(size(index), 256);
    call('glPixelMapfv', GL.ZOOM_X, 1, input);
    call('glGetPixelMapfv', GL.ZOOM_X, out);
    for (const count of [-1, 0, 257]) call('glPixelMapfv', red, count, input);
    call('glPixelMapfv', red, 2, 0);
    assert.equal(size(red), 4);
    for (const limit of [-1, 15, 16]) call('glGetnPixelMapfv', red, limit, out);
    call('glPushAttrib', GL.PIXEL_MODE_BIT);
    call('glPixelMapuiv', red, 2, input+32);
    call('glPopAttrib');
    assert.equal(size(red), 2);
    assert.equal(call('glGetnPixelMapuiv', red, 8, out), 0x87654321);
    const pack = GL.PIXEL_PACK_BUFFER;
    const unpack = GL.PIXEL_UNPACK_BUFFER;
    call('glBindBuffer', unpack, 7);
    call('glBufferData', unpack, 40, input, GL.STATIC_DRAW);
    call('glPixelMapfv', index, 4, 1);
    call('glPixelMapfv', index, 4, 25);
    call('glGetPixelMapfv', index, out);
    call('glPixelMapusv', red, 3, 0);
    call('glGetnPixelMapusv', red, 6, out);
    call('glBindBuffer', pack, 7);
    call('glGetPixelMapfv', red, 29);
    call('glGetPixelMapfv', red, 1);
    call('glGetPixelMapusv', index, 0);
    call('glGetBufferSubData', pack, 0, 40, out);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.equal(played.glGetIntegerv(red + LEGACY.PIXEL_MAP_SIZE)[0], 3);
});

test('RGBA pixel maps round after scale and bias on upload and readback', async t=>{
    for (const { call, bytes } of await libraries(t))
    {
        const input = 8192;
        const out = 4096;
        const tex = GL.TEXTURE_2D;
        const set = (key, value)=>call('glPixelTransferf', key, ...floats(value));
        new Float32Array(bytes.buffer, bytes.byteOffset+input, 4).set([0.25, 0.5, 0.75, 1]);
        call('glPixelMapfv', LEGACY.PIXEL_MAP_R_TO_R, 4, input);
        call('glPixelMapfv', LEGACY.PIXEL_MAP_G_TO_G, 3, input);
        call('glPixelMapfv', LEGACY.PIXEL_MAP_A_TO_A, 1, input+12);
        bytes.set([255, 0, 12, 0], input);
        call('glBindTexture', tex, 1);
        set(LEGACY.RED_SCALE, 0.5);
        set(LEGACY.GREEN_BIAS, 0.25);
        set(LEGACY.MAP_COLOR, 1);
        call('glTexImage2D', tex, 0, GL.RGBA8, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, input);
        const read = async expected=>{
            await call('glGetTexImage', tex, 0, GL.RGBA, GL.UNSIGNED_BYTE, out);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            assert.deepEqual([...bytes.slice(out, out+4)], expected);
        };
        set(LEGACY.MAP_COLOR, 0);
        set(LEGACY.RED_SCALE, 1);
        set(LEGACY.GREEN_BIAS, 0);
        await read([191, 128, 0, 255]);
        set(LEGACY.MAP_COLOR, 1);
        set(LEGACY.RED_SCALE, 0.5);
        set(LEGACY.GREEN_BIAS, 1);
        await read([128, 191, 0, 255]);
        await call('glReadPixels', -1, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, out);
        assert.deepEqual([...bytes.slice(out, out+4)], [64, 191, 0, 255]);
    }
});

test('pending pixel reads retain the original lookup tables', async t=>{
    const { rust, source, out } = await compareMaps(t);
    const { call, bytes } = rust;
    const red = LEGACY.PIXEL_MAP_R_TO_R;
    bytes.set(new Uint8Array(new Float32Array([0.75, 0.25]).buffer), source);
    call('glPixelMapfv', red, 1, source);
    call('glPixelTransferi', LEGACY.MAP_COLOR, 1);
    const pending = call('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, out);
    call('glPixelMapfv', red, 1, source+4);
    await pending;
    assert.deepEqual([...bytes.slice(out, out+4)], [191, 0, 0, 0]);
    await call('glReadPixels', 0, 0, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, out);
    assert.deepEqual([...bytes.slice(out, out+4)], [64, 0, 0, 0]);
    assert.equal(call('glGetError'), GL.NO_ERROR);
});

test('indexed work group limits match JS for each axis and query type', async t=>{
    const out = 0x3000;
    const call = compareGuests(await libraries(t), out);
    for (const [key, limits] of [
        [GL.MAX_COMPUTE_WORK_GROUP_COUNT, [65535, 65535, 65535]],
        [GL.MAX_COMPUTE_WORK_GROUP_SIZE, [256, 256, 64]],
    ])
    {
        for (const axis of [0, 1, 2, 3, -1])
        {
            assert.equal(call('glGetIntegeri_v', key, axis, out), limits[axis] ?? 0xcccccccc);
            for (const getter of ['glGetBooleani_v', 'glGetInteger64i_v', 'glGetFloati_v',
                'glGetDoublei_v'])
            {
                call(getter, key, axis, out);
            }
        }
        // These targets have no unindexed form.
        assert.equal(call('glGetIntegerv', key, out), 0xcccccccc);
    }
});

test('viewport arrays match JS validation, indexed queries, broadcasts and attribute groups',
    async t=>{
        const contexts = await libraries(t);
        const out = 0x3000;
        const input = 0x2000;
        const call = compareGuests(contexts, out);
        const put = words=>{
            for (const { bytes } of contexts)
            {
                new Uint32Array(bytes.buffer, bytes.byteOffset+input, words.length).set(words);
            }
            return input;
        };
        const queries = ()=>{
            for (const key of [GL.VIEWPORT, GL.SCISSOR_BOX, GL.DEPTH_RANGE])
            {
                call('glGetDoublev', key, out);
                for (const i of [0, 1, 2, 15, 16, -1])
                {
                    for (const name of ['glGetIntegeri_v', 'glGetFloati_v', 'glGetDoublei_v',
                        'glGetBooleani_v', 'glGetInteger64i_v'])
                    {
                        call(name, key, i, out);
                    }
                }
            }
        };
        for (const key of [GL.MAX_VIEWPORTS, GL.MAX_VIEWPORT_DIMS, GL.VIEWPORT_BOUNDS_RANGE,
            GL.VIEWPORT_SUBPIXEL_BITS]) call('glGetIntegerv', key, out);
        queries();
        call('glPushAttrib', GL.VIEWPORT_BIT | GL.SCISSOR_BIT);
        const all = Array.from({ length: 16 }, (_, i)=>i);
        call('glViewportArrayv', 0, 16, put(floats(...all.flatMap(i=>[i, -i, i+1, 2]))));
        call('glScissorArrayv', 0, 16, put(all.flatMap(i=>[-i, i, 3, 4])));
        call('glDepthRangeArrayv', 0, 16, put(doubles(...all.flatMap(i=>[-i/16, i/16]))));
        queries();
        call('glPopAttrib');
        call('glViewportArrayv', 0, 2, put(floats(-2.5, 1.5, 9.5, 4, -1e6, 1e6, 1e6, 1)));
        call('glScissorArrayv', 0, 2, put([-5, 1, 5, 4, 16777217, -2, 3, 0]));
        call('glDepthRangeArrayv', 0, 2, put(doubles(0.75, 0.125, -1, 2)));
        call('glViewportIndexedf', 15, ...floats(1.5, -0.5, 2, 3));
        call('glScissorIndexed', 15, 1, -3, 3, 4);
        call('glDepthRangeIndexed', 15, ...doubles(0.5+Number.EPSILON, 0.5));
        queries();
        call('glViewportArrayv', 0, 2, put(floats(1, 2, 3, 4, 5, 6, -0.1, 8)));
        call('glScissorArrayv', 0, 2, put([1, 2, 3, 4, 5, 6, 7, -1]));
        for (const name of ['glViewportArrayv', 'glScissorArrayv', 'glDepthRangeArrayv'])
        {
            call(name, 16, 0, input);
            call(name, 17, 0, input);
            call(name, 15, 2, input);
            call(name, -1, 1, input);
            call(name, 1, -1, input);
            call('glBegin', GL.POINTS);
            call(name, 0, 1, input);
            call('glEnd');
        }
        call('glViewport', 1, 1, -1, 1);
        call('glScissor', 1, 1, 1, -1);
        queries();
        call('glPushAttrib', GL.VIEWPORT_BIT);
        call('glPushAttrib', GL.SCISSOR_BIT);
        call('glViewport', 2, 3, 4, 5);
        call('glScissor', 6, 7, 8, 9);
        call('glDepthRange', ...doubles(0, 0.25));
        call('glViewportIndexedfv', 0, put(floats(1, 2, 3, 4)));
        call('glScissorIndexedv', 0, put([2, 3, 6, 7]));
        call('glDepthRangeIndexed', 0, ...doubles(1, 0));
        queries();
        call('glPopAttrib');
        queries();
        call('glPopAttrib');
        queries();
        call('glRasterPos3f', ...floats(0, 0, 0.5));
        call('glGetDoublev', GL.CURRENT_RASTER_POSITION, out);
        assert.ok(context().play(record(1059, 0, 2, ...floats(0, 1, 2, 3))) < 0);
    });

test('viewport arrays apply slot zero to draws and scissored clears on both paths', async t=>{
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const js = library(t, playedOpengl, undefined, shared, undefined, { recordDraws: true });
    const [, direct, worker] = await libraries(t);
    const results = [];
    for (const lib of [js, direct, worker])
    {
        const { call, bytes, fake } = lib;
        const array = (name, data)=>{
            new Uint32Array(bytes.buffer, bytes.byteOffset+512, data.length).set(data);
            call(name, 0, 2, 512);
        };
        const draw = ()=>{
            call('glBegin', GL.TRIANGLES);
            call('glVertex2f', ...floats(-1, -1));
            call('glVertex2f', ...floats(1, -1));
            call('glVertex2f', ...floats(0, 1));
            call('glEnd');
        };
        array('glViewportArrayv', floats(-2.5, 1.5, 7, 4, 0, 0, 1, 1));
        array('glDepthRangeArrayv', doubles(0.875, 0.125, 0, 1));
        array('glScissorArrayv', [1, 2, 3, 4, 0, 0, 1, 1]);
        call('glEnablei', GL.SCISSOR_TEST, 0);
        call('glClear', GL.COLOR_BUFFER_BIT);
        draw();
        call('glViewportIndexedf', 1, ...floats(1, 1, 2, 2));
        call('glScissorIndexed', 1, 1, 1, 2, 2);
        call('glDepthRangeIndexed', 1, ...doubles(0.25, 0.5));
        draw();
        call('glViewportIndexedf', 0, ...floats(1, 1, 6, 3));
        call('glDepthRangeIndexed', 0, ...doubles(0.25, 0.75));
        call('glScissorIndexed', 0, 2, 1, 4, 2);
        draw();
        if (lib === direct)
        {
            call('glFlush');
        }
        else
        {
            assert.equal(await call('wglSwapBuffers', 0x900d), 1);
            await lib.settled();
        }
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual(fake.errors, []);
        // Compare the state in force at each draw. JS sets a temporary
        // viewport-sized scissor and live can coalesce identical draws.
        const draws = new Set([...fake.of('draw'), ...fake.of('drawIndexed')]);
        const applied = name=>{
            const settings = new Set(fake.of(name));
            const rects = [];
            let rect;
            for (const event of fake.calls)
            {
                if (settings.has(event))
                {
                    rect = event.rect;
                }
                if (draws.has(event) && rect && rect[2] <= 6)
                {
                    rects.push(rect);
                }
            }
            return rects;
        };
        const views = applied('setViewport');
        const scissors = applied('setScissorRect');
        results.push([views, scissors]);
    }
    assert.deepEqual(results[0][0].map(r=>r.slice(2)), [[5, 4, 0.125, 0.875],
        [5, 4, 0.125, 0.875], [6, 3, 0.25, 0.75]]);
    assert.deepEqual(results[0][1].map(r=>r.slice(2)), [[3, 4], [3, 4], [3, 4], [4, 2]]);
    assert.deepEqual(results[1], results[0], 'direct');
    assert.deepEqual(results[2], results[0], 'worker');
});

test('JS, direct and worker GL preserve layered image bytes across box and mip updates', async t=>{
    const contexts = await libraries(t);
    const input = 0x2000, out = 0x3000;
    const call = compareGuests(contexts, out);
    const source = Uint8Array.from({ length: 256 }, (_, i)=>i);
    for (const { bytes } of contexts) bytes.set(source, input);
    const target = GL.TEXTURE_3D;
    const image = (level, w, h, d, p)=>call('glTexImage3D', target, level, GL.RGBA8,
        w, h, d, 0, GL.RGBA, GL.UNSIGNED_BYTE, p);
    call('glBindTexture', target, 11);
    assert.equal(call('glGetIntegerv', 0x806a, out), 11);
    image(0, 3, 2, 3, input);
    image(1, 1, 1, 1, input+100);
    const expected = source.slice(0, 72);
    for (const [key, value] of [[0xcf2, 3], [0xcf3, 1], [0xcf4, 1], [0x806e, 3], [0x806d, 1]])
        call('glPixelStorei', key, value);
    call('glTexSubImage3D', target, 0, 1, 1, 1, 2, 1, 2, GL.BGRA, GL.UNSIGNED_BYTE, input);
    for (const key of [0xcf2, 0xcf3, 0xcf4, 0x806e, 0x806d]) call('glPixelStorei', key, 0);
    for (const layer of [1, 2])
    {
        const p = 36*layer+16;
        expected.set([p+2, p+1, p, p+3, p+6, p+5, p+4, p+7], layer*24+16);
    }
    call('glTexSubImage3D', target, 0, 0, 0, 2, 1, 1, 2, GL.RGBA, GL.UNSIGNED_BYTE, input);
    for (const { call: ask, bytes, worker } of contexts)
    {
        bytes.fill(0, input, input+256);
        for (const [level, data] of [[0, expected], [1, source.slice(100, 104)]])
        {
            await ask('glGetTexImage', target, level, GL.RGBA, GL.UNSIGNED_BYTE, out);
            assert.equal(ask('glGetError'), GL.NO_ERROR);
            assert.deepEqual(bytes.slice(out, out+data.length), data, 'worker='+worker);
        }
        await ask('glGetTextureSubImage', 11, 0, 1, 1, 1, 2, 1, 2, GL.RGBA,
            GL.UNSIGNED_BYTE, 16, out);
        assert.equal(ask('glGetError'), GL.NO_ERROR);
        assert.deepEqual([...bytes.slice(out, out+16)], [...expected.slice(40, 48),
            ...expected.slice(64, 72)]);
    }
});

test('JS, direct and worker GL check bound copy levels, layer bounds and formats', async t=>{
    const contexts = await libraries(t);
    const call = compareGuests(contexts, 0x3000);
    const array = TEX.TEXTURE_2D_ARRAY;
    const copy = (target, level, dx, dy, z, w, h)=>
        call('glCopyTexSubImage3D', target, level, dx, dy, z, 0, 0, w, h);
    for (const target of [GL.TEXTURE_2D, GL.TEXTURE_CUBE_MAP, 0x8070, 0x8c1b, 0x900b, array])
        copy(target, 0, 0, 0, 0, 1, 1);
    call('glBindTexture', array, 1);
    call('glTexStorage3D', array, 2, GL.RGBA8, 8, 4, 3);
    for (const level of [-1, 2, 32]) copy(array, level, 0, 0, 0, 1, 1);
    for (const box of [[0, 0, 2, 4, 2], [-1, 0, 0, 1, 1], [0, -1, 0, 1, 1],
        [0, 0, -1, 1, 1], [0, 0, 3, 0, 0], [1, 0, 0, 4, 2], [0, 1, 0, 4, 2],
        [0, 0, 0, -1, 1], [0, 0, 0, 1, -1], [4, 2, 0, 0, 0], [0x7fffffff, 0, 0, 1, 1]])
        copy(array, 1, ...box);
    for (const [id, format] of [[2, 0x8232], [3, 0x8231], [4, 0x81a6]])
    {
        call('glBindTexture', array, id);
        call('glTexStorage3D', array, 1, format, 2, 2, 1);
        copy(array, 0, 0, 0, 0, 1, 1);
        copy(array, 0, 0, 0, 1, 1, 1);
    }
    call('glFinish');
    for (const { fake } of contexts.slice(1)) assert.equal(fake.count('draw'), 1);
});

test('layer copies in display lists resolve the bound array at replay', async t=>{
    const contexts = await libraries(t);
    const call = compareGuests(contexts, 0x3000);
    const target = TEX.TEXTURE_2D_ARRAY;
    call('glBindTexture', target, 1);
    call('glTexStorage3D', target, 1, GL.RGBA8, 4, 4, 3);
    call('glNewList', 1, GL.COMPILE);
    call('glCopyTexSubImage3DEXT', target, 0, 0, 0, 2, 0, 0, 1, 1);
    call('glEndList');
    call('glBindTexture', target, 2);
    call('glTexStorage3D', target, 1, GL.RGBA8, 2, 2, 3);
    call('glCallList', 1);
    call('glFinish');
    for (const { fake } of contexts.slice(1))
    {
        const passes = fake.of('beginRenderPass');
        assert.equal(passes.length, 1);
        const { view } = passes[0].descriptor.colorAttachments[0];
        assert.deepEqual(view.texture.descriptor.size, [2, 2, 3]);
        assert.equal(view.viewDescriptor.baseArrayLayer, 2);
    }
});

test('JS, direct and worker GL validate framebuffer texture layers and whole levels', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000, fb = GL.FRAMEBUFFER, color = GL.COLOR_ATTACHMENT0;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    const ask = key=>query('glGetFramebufferAttachmentParameteriv', fb, color, key, out);
    const attach = (id, level, layer)=>call('glFramebufferTextureLayer', fb, color,
        id, level, layer);
    const status = ()=>call('glCheckFramebufferStatus', fb);
    const array = TEX.TEXTURE_2D_ARRAY, cubes = TEX.TEXTURE_CUBE_MAP_ARRAY;
    call('glBindTexture', array, 1);
    call('glBindTexture', cubes, 2);
    call('glTexStorage3D', cubes, 2, GL.RGBA8, 4, 4, 12);
    call('glBindTexture', GL.TEXTURE_CUBE_MAP, 3);
    call('glBindTexture', GL.TEXTURE_2D, 4);
    call('glBindTexture', GL.TEXTURE_3D, 5);
    attach(1, 0, 0);
    call('glGenFramebuffers', 2, out);
    call('glBindFramebuffer', fb, 1);
    attach(1, 1, 2);
    assert.equal(status(), 0x8cd6);
    call('glTexStorage3D', array, 2, GL.RGBA8, 4, 4, 3);
    assert.equal(status(), GL.FRAMEBUFFER_COMPLETE);
    assert.equal(ask(0x8cd4), 2);
    attach(2, 1, 9);
    for (const [key, value] of [[0x8cd1, 2], [0x8cd2, 1], [0x8cd3, 0], [0x8cd4, 9],
        [0x8da7, 0]]) assert.equal(ask(key), value);
    for (const id of [3, 4, 5, 999]) attach(id, 0, 0);
    for (const [level, layer] of [[-1, 1], [14, 1], [1, -1], [1, 256]])
        attach(1, level, layer);
    call('glFramebufferTextureLayer', 0xdead, color, 1, 0, 0);
    call('glFramebufferTextureLayer', fb, 0xdead, 1, 0, 0);
    assert.equal(ask(0x8cd4), 9);
    attach(1, 1, 255);
    assert.equal(ask(0x8cd4), 255);
    call('glClear', GL.COLOR_BUFFER_BIT);
    assert.equal(status(), GL.FRAMEBUFFER_COMPLETE);
    call('glNamedFramebufferTextureLayer', 1, color, 3, 0, 4);
    assert.equal(ask(0x8cd3), 0x8519);
    assert.equal(ask(0x8cd4), 0);
    call('glNamedFramebufferTextureLayer', 1, color, 3, 0, 6);
    call('glFramebufferTexture', fb, color, 1, 1);
    assert.equal(ask(0x8da7), 1);
    assert.equal(ask(0x8cd4), 0);
    call('glFramebufferTextureLayer', fb, color+1, 2, 1, 7);
    assert.equal(status(), 0x8da8);
    call('glNamedFramebufferTexture', 1, color+1, 2, 1);
    assert.equal(status(), GL.FRAMEBUFFER_COMPLETE);
    call('glBindFramebuffer', fb, 2);
    call('glBindFramebuffer', fb, 1);
    call('glNamedFramebufferTextureLayer', 2, color, 2, 1, 11);
    assert.equal(ask(0x8da7), 1);
    call('glBindFramebuffer', fb, 2);
    assert.equal(ask(0x8cd4), 11);
    attach(0, -1, -1);
    assert.equal(status(), 0x8cd7);
});

test('texels given to an image are copied among a frame that has it and written before any other',
    async t=>{
        const [, direct, worker] = await libraries(t);
        for (const { call, bytes, fake } of [direct, worker])
        {
            const from = 0x2000, name = 0x3000, two = GL.TEXTURE_2D, fb = GL.FRAMEBUFFER;
            bytes.fill(9, from, from+64);
            for (const id of [1, 2, 3, 4, 5])
            {
                call('glBindTexture', two, id);
                call('glTexParameteri', two, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
                call('glTexImage2D', two, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, from);
            }
            call('glEnable', two);
            call('glGenFramebuffers', 1, name);
            const draw = id=>{
                call('glBindTexture', two, id);
                call('glBegin', GL.TRIANGLES);
                for (const xy of [[-1, -1], [1, -1], [0, 1]]) call('glVertex2f', ...floats(...xy));
                call('glEnd');
            };
            const patch = id=>{
                call('glBindTexture', two, id);
                call('glTexSubImage2D', two, 0, 0, 0, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE, from);
            };
            await call('glFinish');
            for (let frame = 0; frame < 2; frame++)
            {
                const since = fake.calls.length;
                /** How each patch went, by what the frame had of its image. */
                const how = work=>{
                    const before = fake.calls.length;
                    work();
                    const [one, ...more] = fake.calls.slice(before).map(({ op })=>op)
                        .filter(op=>op === 'writeTexture' || op === 'copyBufferToTexture');
                    assert.deepEqual(more, []);
                    return one;
                };
                patch(1);
                draw(1);
                assert.equal(how(()=>patch(2)), 'writeTexture', 'not in the frame yet');
                draw(2);
                assert.equal(how(()=>patch(1)), 'copyBufferToTexture', 'sampled');
                assert.equal(how(()=>patch(1)), 'copyBufferToTexture', 'and after a copy');
                call('glBindTexture', two, 3);
                call('glCopyTexSubImage2D', two, 0, 0, 0, 0, 0, 2, 2);
                assert.equal(how(()=>patch(3)), 'copyBufferToTexture', 'copied into');
                call('glBindFramebuffer', fb, 1);
                call('glFramebufferTexture2D', fb, GL.COLOR_ATTACHMENT0, two, 4, 0);
                call('glClear', GL.COLOR_BUFFER_BIT);
                assert.equal(how(()=>patch(4)), 'copyBufferToTexture', 'drawn into');
                call('glBindFramebuffer', fb, 0);
                assert.equal(how(()=>patch(5)), 'writeTexture');
                await call('glFinish');
                assert.equal(how(()=>patch(1)), 'writeTexture', 'its frame is gone');
                assert.ok(fake.calls.slice(since).some(({ op })=>op === 'submit'));
            }
            assert.equal(call('glGetError'), GL.NO_ERROR);
            assert.deepEqual(fake.errors, []);
        }
    });

test('a depth texture is attached, sampled by its mode and held read-only by who reads its own',
    async t=>{
        const said = [];
        const options = { divergence(api, detail){
            said.push(detail);
        } };
        const [, direct, worker] = await libraries(t, undefined, [], options);
        for (const { call, bytes, fake } of [direct, worker])
        {
            said.length = 0;
            const two = GL.TEXTURE_2D, fb = GL.FRAMEBUFFER, name = 0x3000;
            const draw = ()=>{
                call('glBegin', GL.TRIANGLES);
                for (const xy of [[-1, -1], [1, -1], [0, 1]]) call('glVertex2f', ...floats(...xy));
                call('glEnd');
            };
            const passes = ()=>fake.of('beginRenderPass')
                .map(({ descriptor })=>descriptor.depthStencilAttachment);
            call('glGenFramebuffers', 1, name);
            call('glBindFramebuffer', fb, 1);
            for (const [id, internal, format, type] of [
                [1, GL.RGBA, GL.RGBA, GL.UNSIGNED_BYTE],
                [2, 0x88f0, 0x84f9, 0x84fa], [3, 0x81a6, GL.DEPTH_COMPONENT, GL.UNSIGNED_INT],
                [4, 0x8cac, GL.DEPTH_COMPONENT, GL.FLOAT]])
            {
                call('glBindTexture', two, id);
                call('glTexParameteri', two, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
                call('glTexImage2D', two, 0, internal, 32, 32, 0, format, type, 0);
                assert.equal(call('glGetError'), GL.NO_ERROR, `0x${internal.toString(16)}`);
                call('glFramebufferTexture2D', fb, id === 1 ? GL.COLOR_ATTACHMENT0
                    : id === 2 ? 0x821a : 0x8d00, two, id, 0);
                id > 2 && call('glFramebufferTexture2D', fb, 0x8d20, two, 0, 0);
                id > 1 && assert.equal(call('glCheckFramebufferStatus', fb), 0x8cd5);
            }
            // The third's own depth, written, is not read; written no more, it is.
            call('glEnable', GL.DEPTH_TEST);
            call('glEnable', two);
            draw();
            await call('glFinish');
            assert.ok(said.some(detail=>/its framebuffer draws/.test(detail)), said.join());
            assert.equal(passes().at(-1).depthReadOnly, false);
            call('glDepthMask', 0);
            draw();
            await call('glFinish');
            assert.equal(passes().at(-1).depthReadOnly, true);
            assert.equal(passes().at(-1).depthLoadOp, undefined);
            call('glDepthMask', 1);
            call('glClear', GL.DEPTH_BUFFER_BIT);
            await call('glFinish');
            assert.equal(passes().at(-1).depthReadOnly, false);
            assert.equal(passes().at(-1).depthLoadOp, 'clear');
            // In the window, by its mode.
            call('glBindFramebuffer', fb, 0);
            for (const [mode, channels] of [[0x1909, 'c.r,c.r,c.r,1.'], [0x8049, 'c.r,c.r,c.r,c.r'],
                [0x1906, '0.,0.,0.,c.r'], [0x1903, 'c.r,0.,0.,1.']])
            {
                call('glTexParameteri', two, 0x884b, mode);
                draw();
                await call('glFinish');
                const code = fake.of('createShaderModule').at(-1).descriptor.code;
                assert.ok(code.includes(`vec4f(${channels})`), channels);
            }
            const layout = fake.of('createBindGroupLayout').at(-1).descriptor.entries;
            assert.equal(layout.find(({ texture })=>texture).texture.sampleType,
                'unfilterable-float');
            // Compared as it is read, by the sampler's function, and no more once it is not asked.
            said.length = 0;
            for (const [func, compare] of [[GL.LEQUAL, 'less-equal'], [GL.GREATER, 'greater']])
            {
                call('glTexParameteri', two, 0x884c, 0x884e);
                call('glTexParameteri', two, 0x884d, func);
                draw();
                await call('glFinish');
                const entries = fake.of('createBindGroup').at(-1).descriptor.entries;
                assert.equal(entries.find(({ resource })=>resource.descriptor?.compare)
                    ?.resource.descriptor.compare, compare);
                assert.match(fake.of('createShaderModule').at(-1).descriptor.code,
                    /textureSampleCompare[^]*texture_depth_2d/);
            }
            call('glTexParameteri', two, 0x884c, 0);
            draw();
            await call('glFinish');
            assert.ok(!fake.of('setBindGroup').at(-1).group.entries
                .some(({ resource })=>resource.descriptor?.compare));
            assert.deepEqual(said, []);
            // Its bytes are drawn into it, a stencil written beside them only of a whole level.
            call('glBindTexture', two, 2);
            call('glTexImage2D', two, 0, 0x88f0, 32, 32, 0, 0x84f9, 0x84fa, 0x2000);
            call('glTexSubImage2D', two, 0, 1, 1, 2, 2, 0x84f9, 0x84fa, 0x2000);
            // This window has no depth to copy; the framebuffer object has.
            call('glBindFramebuffer', fb, 1);
            call('glCopyTexSubImage2D', two, 0, 0, 0, 0, 0, 4, 4);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            await call('glFinish');
            assert.equal(said.length, 1);
            call('glBindFramebuffer', fb, 0);
            assert.match(said[0], /the stencil there is left/);
            call('glBindTexture', two, 3);
            // Formats that are not a depth's are refused.
            bytes.fill(1, 0x2000, 0x2100);
            call('glTexImage2D', two, 0, 0x81a6, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
            assert.equal(call('glGetError'), GL.INVALID_OPERATION);
            assert.deepEqual(fake.errors, []);
        }
    });

test('a texture finer than eight bits is said to be kept in them, once, and no other', async t=>{
    t.mock.method(globalThis, 'fetch', async()=>new Response(''));
    const said = [];
    const [, direct, worker] = await libraries(t, undefined, [], { contextCount: 5,
        divergence: (_, detail)=>said.push(detail) });
    for (const { call } of [direct, worker])
    {
        for (const [fine, coarse] of [[0x805b, 0x881a], [0x8059, 0x822e], [0x8054, 0x8c43]])
        {
            said.length = 0;
            call('wglMakeCurrent', 0x900d, call('wglCreateContext', 0x900d));
            const give = internal=>call('glTexImage2D', GL.TEXTURE_2D, 0, internal, 4, 4, 0,
                GL.RGBA, GL.UNSIGNED_BYTE, 0);
            call('glBindTexture', GL.TEXTURE_2D, 1);
            give(coarse);
            await call('glFinish');
            assert.deepEqual(said, []);
            give(fine);
            give(fine);
            await call('glFinish');
            assert.equal(call('glGetError'), GL.NO_ERROR);
            assert.equal(said.length, 1, `0x${fine.toString(16)}: ${said}`);
            assert.match(said[0], new RegExp(`internal format 0x${fine.toString(16)} `));
        }
    }
});

test('between frames an image is cut to its levels, and is whole again as more come', async t=>{
    // Direct GL tells its page of a frame.
    t.mock.method(globalThis, 'fetch', async()=>new Response(''));
    const [, direct, worker] = await libraries(t);
    for (const { call, bytes, fake } of [direct, worker])
    {
        const two = GL.TEXTURE_2D, from = 0x2000;
        bytes.fill(7, from, from+1024);
        const define = (id, level, size)=>{
            call('glBindTexture', two, id);
            call('glTexImage2D', two, level, GL.RGBA, size, size, 0, GL.RGBA, GL.UNSIGNED_BYTE,
                from);
        };
        const mine = ()=>fake.of('createTexture').filter(({ descriptor })=>
            descriptor.label === 'gl-texture:1').map(({ descriptor })=>descriptor.mipLevelCount);
        const draw = ()=>{
            call('glBindTexture', two, 1);
            call('glEnable', two);
            call('glBegin', GL.TRIANGLES);
            for (const xy of [[-1, -1], [1, -1], [0, 1]]) call('glVertex2f', ...floats(...xy));
            call('glEnd');
        };
        define(1, 0, 16);
        call('glTexParameteri', two, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
        // One with its levels all there is left as it is.
        for (let level = 0; level < 5; level++)
        {
            define(2, level, 16 >> level);
        }
        draw();
        assert.deepEqual(mine(), [5]);
        await call('wglSwapBuffers', 0x900d);
        assert.deepEqual(mine(), [5, 1]);
        const copies = ()=>fake.of('copyTextureToTexture').length;
        const before = copies();
        draw();
        await call('wglSwapBuffers', 0x900d);
        assert.deepEqual([mine(), copies()], [[5, 1], before], 'once');
        define(1, 1, 8);
        assert.deepEqual(mine(), [5, 1, 5]);
        draw();
        await call('wglSwapBuffers', 0x900d);
        assert.deepEqual(mine(), [5, 1, 5], 'and not cut again');
        assert.equal(fake.of('createTexture').filter(({ descriptor })=>
            descriptor.label === 'gl-texture:2').length, 1);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual(fake.errors, []);
    }
});

test('what the worker in Rust alone refuses is a loss, and what the program did wrong is not',
    async t=>{
        const said = [];
        const options = { divergence(api, detail, severity){
            severity === 'loss' && said.push(detail);
        } };
        const [, , worker] = await libraries(t, undefined, [], options);
        const { call, bytes } = worker;
        const out = 0x3000, text = 0x4000;
        // Two of the program's own, one right after the other, and what they left.
        call('glEnable', 0xffff);
        call('glTexImage2D', 0xffff, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
        assert.equal(call('glGetError'), GL.INVALID_ENUM);
        await call('glFinish');
        assert.deepEqual(said, []);
        // An image whose unit has no texture: what is stored is kept nowhere.
        const source = '#version 420\nlayout(rgba8) uniform writeonly image1D kept;'
            + 'void main(){ imageStore(kept, 0, vec4(0.5)); }\0';
        bytes.set(new TextEncoder().encode(source), text);
        bytes.set([text & 255, text >> 8, 0, 0], out);
        const shader = call('glCreateShader', GL.FRAGMENT_SHADER);
        call('glShaderSource', shader, 1, out, 0);
        call('glCompileShader', shader);
        const program = call('glCreateProgram');
        call('glAttachShader', program, shader);
        call('glLinkProgram', program);
        call('glUseProgram', program);
        call('glDrawArrays', GL.TRIANGLES, 0, 3);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        await call('glFinish');
        assert.equal(said.length, 1, said.join('\n'));
        assert.match(said[0], /a shader's image: its unit has no texture/);
    });

test('direct and worker GL read an attached mip slice and clear selected or all layers', async t=>{
    const [, direct, worker] = await libraries(t);
    const input = 0x2000, out = 0x3000, fb = GL.FRAMEBUFFER, color = GL.COLOR_ATTACHMENT0;
    const array = TEX.TEXTURE_2D_ARRAY;
    for (const { call, bytes, fake } of [direct, worker])
    {
        const define = depth=>call('glTexImage3D', array, 1, GL.RGBA8, 2, 2, depth, 0,
            GL.RGBA, GL.UNSIGNED_BYTE, input);
        bytes.set(Uint8Array.from({ length: 48 }, (_, i)=>i+1), input);
        call('glBindTexture', array, 1);
        define(3);
        call('glGenFramebuffers', 1, out);
        call('glBindFramebuffer', fb, 1);
        call('glFramebufferTextureLayer', fb, color, 1, 1, 2);
        await call('glReadPixels', 0, 0, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE, out);
        assert.deepEqual(bytes.slice(out, out+16), bytes.slice(input+32, input+48));
        call('glClearColor', ...floats(1, 0, 0, 1));
        call('glClear', GL.COLOR_BUFFER_BIT);
        define(2);
        // The attached slice no longer exists. No pass may use the old view.
        call('glClear', GL.COLOR_BUFFER_BIT);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        call('glFramebufferTexture', fb, color, 1, 1);
        call('glClear', GL.COLOR_BUFFER_BIT);
        const draw = ()=>{
            call('glBegin', GL.TRIANGLES);
            for (const xy of [[-1, -1], [1, -1], [0, 1]]) call('glVertex2f', ...floats(...xy));
            call('glEnd');
        };
        draw();
        call('glBindTexture', TEX.TEXTURE_CUBE_MAP_ARRAY, 2);
        call('glTexStorage3D', TEX.TEXTURE_CUBE_MAP_ARRAY, 2, GL.RGBA8, 4, 4, 12);
        call('glNamedFramebufferTextureLayer', 1, color, 2, 1, 9);
        draw();
        call('glFinish');
        assert.equal(call('glGetError'), GL.NO_ERROR);
        const colors = fake.of('beginRenderPass').map(p=>p.descriptor.colorAttachments[0]);
        assert.deepEqual(colors.filter(c=>c?.loadOp === 'load')
            .map(c=>c.view.viewDescriptor.baseArrayLayer), [0, 9]);
        const views = colors.filter(c=>c?.loadOp === 'clear').map(c=>c.view);
        assert.deepEqual(views.map(v=>v.viewDescriptor.baseArrayLayer), [2, 0, 1]);
        assert.deepEqual(views.map(v=>v.texture.descriptor.size[2]), [3, 2, 2]);
        assert.ok(views.every(v=>v.viewDescriptor.baseMipLevel === 0));
        assert.deepEqual(fake.errors, []);
    }
});

test('a rectangle is a texture of one level of its own target, in JS, direct and worker GL',
    async t=>{
        t.mock.method(globalThis, 'fetch', async()=>new Response(''));
        const answers = [];
        for (const { call, bytes, fake } of await libraries(t))
        {
            const [rectangle, flat, from, to] = [0x84f5, GL.TEXTURE_2D, 0x2000, 0x3000];
            const said = [];
            const say = (...what)=>said.push([...what, call('glGetError')]);
            const word = (name, ...args)=>{
                call(name, ...args, 512);
                return new Int32Array(bytes.buffer, bytes.byteOffset + 512, 1)[0];
            };
            bytes.set([3, 0, 0, 0], from);
            call('glBindTexture', rectangle, 5);
            call('glBindTexture', flat, 6);
            say('bound', word('glGetIntegerv', 0x84f6), word('glGetIntegerv', 0x8069));
            call('glBindTexture', flat, 5);
            say('bound to another target');
            for (const key of [GL.TEXTURE_MIN_FILTER, GL.TEXTURE_MAG_FILTER, GL.TEXTURE_WRAP_S])
            {
                say(key, word('glGetTexParameteriv', rectangle, key));
            }
            for (const [key, value] of [[GL.TEXTURE_MIN_FILTER, GL.LINEAR_MIPMAP_LINEAR],
                [GL.TEXTURE_WRAP_T, GL.REPEAT], [GL.TEXTURE_MIN_FILTER, GL.NEAREST],
                [0x813c, 1], [0x813c, 0]])
            {
                call('glTexParameteri', rectangle, key, value);
                say('set', key, value);
            }
            bytes.fill(7, from, from + 7 * 5 * 4);
            const give = (level, side)=>call('glTexImage2D', rectangle, level, GL.RGBA, side, 5,
                0, GL.RGBA, GL.UNSIGNED_BYTE, from);
            give(0, 7);
            say('given');
            give(1, 3);
            say('a second level');
            bytes.fill(9, from, from + 2 * 2 * 4);
            call('glTexSubImage2D', rectangle, 0, 1, 1, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE, from);
            say('in part');
            say('size', word('glGetTexLevelParameteriv', rectangle, 0, 0x1000),
                word('glGetTexLevelParameteriv', rectangle, 0, 0x1001),
                word('glGetTexLevelParameteriv', flat, 0, 0x1000));
            call('glGenFramebuffers', 1, 0x40);
            call('glBindFramebuffer', GL.FRAMEBUFFER, 1);
            call('glFramebufferTexture2D', GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, flat, 5, 0);
            say('attached as another');
            call('glFramebufferTexture2D', GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, rectangle, 5, 0);
            say('attached', call('glCheckFramebufferStatus', GL.FRAMEBUFFER));
            call('glBindFramebuffer', GL.FRAMEBUFFER, 0);
            if (!fake || fake.of('writeTexture').length)
            {
                await call('glGetTexImage', rectangle, 0, GL.RGBA, GL.UNSIGNED_BYTE, to);
                say('held', ...bytes.subarray(to + 28, to + 40));
            }
            answers.push(said);
            fake && assert.deepEqual(fake.errors, []);
            // And one level of it on the device.
            fake && assert.equal(fake.of('createTexture').find(({ descriptor })=>
                descriptor.size[0] === 7).descriptor.mipLevelCount, 1);
        }
        assert.deepEqual(answers[1], answers[0], 'direct');
        assert.deepEqual(answers[2], answers[0], 'worker');
    });

test('a 1D array is given by calls of two dimensions, its height its layers, in JS, direct and'
    + ' worker GL', async t=>{
    const rows = TEX.TEXTURE_1D_ARRAY, from = 0x2000, to = 0x3000, out = 0x3800;
    const answers = [];
    for (const { call, bytes, fake } of await libraries(t))
    {
        const said = [];
        const say = (/** @type {string} */ what, /** @type {any[]} */ ...more)=>
            said.push([what, call('glGetError'), ...more]);
        const word = (/** @type {string} */ name, /** @type {any[]} */ ...args)=>{
            bytes.fill(0xcc, out, out + 4);
            call(name, ...args, out);
            return new Int32Array(bytes.buffer, bytes.byteOffset + out, 1)[0];
        };
        bytes.set(Array.from({ length: 256 }, (_, k)=>k), from);
        call('glBindTexture', rows, 5);
        say('bound', word('glGetIntegerv', TEX.TEXTURE_BINDING_1D_ARRAY));
        call('glPixelStorei', GL.UNPACK_ROW_LENGTH, 9);
        call('glPixelStorei', GL.UNPACK_SKIP_ROWS, 1);
        // Of volumes and 2D arrays alone (OpenGL 4.6, 8.4.4 and 8.11): the JavaScript skips by them
        // whatever the texture.
        for (const [key, value] of fake ? [[TEX.UNPACK_SKIP_IMAGES, 3],
            [TEX.UNPACK_IMAGE_HEIGHT, 7], [TEX.PACK_SKIP_IMAGES, 2],
            [TEX.PACK_IMAGE_HEIGHT, 9]] : [])
        {
            call('glPixelStorei', key, value);
        }
        call('glTexImage2D', rows, 0, GL.RGBA8, 7, 3, 0, GL.RGBA, GL.UNSIGNED_BYTE, from);
        say('given', ...[GL.TEXTURE_WIDTH, GL.TEXTURE_HEIGHT, TEX.TEXTURE_DEPTH].map(key=>
            word('glGetTexLevelParameteriv', rows, 0, key)));
        call('glTexImage3D', rows, 0, GL.RGBA8, 7, 1, 3, 0, GL.RGBA, GL.UNSIGNED_BYTE, from);
        say('given by three');
        call('glTexImage2D', rows, 0, GL.RGBA8, 7, 3000, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
        say('too many layers');
        call('glPixelStorei', GL.UNPACK_ROW_LENGTH, 0);
        call('glPixelStorei', GL.UNPACK_SKIP_ROWS, 0);
        call('glTexSubImage2D', rows, 0, 2, 1, 3, 2, GL.RGBA, GL.UNSIGNED_BYTE, from);
        say('a part');
        call('glTexSubImage2D', rows, 0, 2, 2, 3, 2, GL.RGBA, GL.UNSIGNED_BYTE, from);
        say('past the last');
        call('glPixelStorei', GL.PACK_ROW_LENGTH, 8);
        if (!fake || fake.of('writeTexture').length)
        {
            bytes.fill(0xcc, to, to + 128);
            await call('glGetTexImage', rows, 0, GL.RGBA, GL.UNSIGNED_BYTE, to);
            say('held', ...bytes.subarray(to, to + 96));
        }
        call('glPixelStorei', GL.PACK_ROW_LENGTH, 0);
        call('glBindTexture', rows, 6);
        call('glTexStorage3D', rows, 2, GL.RGBA8, 8, 1, 4);
        say('kept by three');
        call('glTexStorage2D', rows, 4, GL.RGBA8, 8, 4);
        say('kept', ...[0, 3].flatMap(level=>[GL.TEXTURE_WIDTH, GL.TEXTURE_HEIGHT].map(key=>
            word('glGetTexLevelParameteriv', rows, level, key))));
        call('glTexStorage2D', TEX.PROXY_TEXTURE_1D_ARRAY, 2, GL.RGBA8, 8, 5);
        say('asked', word('glGetTexLevelParameteriv', TEX.PROXY_TEXTURE_1D_ARRAY, 1,
            GL.TEXTURE_HEIGHT));
        call('glBindTexture', GL.TEXTURE_2D, 5);
        say('bound as another');
        answers.push(said);
        fake && assert.deepEqual(fake.errors, []);
    }
    assert.deepEqual(answers[1], answers[0], 'direct');
    assert.deepEqual(answers[2], answers[0], 'worker');
});

test('a list keeps the images of 1D arrays and volumes with their texels, and blocks', async t=>{
    const from = 0x2000, to = 0x3000;
    const rows = TEX.TEXTURE_1D_ARRAY, solid = GL.TEXTURE_3D;
    const answers = [];
    const lost = [];
    const clients = await libraries(t, undefined, [], {
        divergence: (_, detail)=>lost.push(detail) });
    for (const { call, bytes, fake } of clients)
    {
        const said = [];
        const say = (/** @type {string} */ what, /** @type {any[]} */ ...more)=>
            said.push([what, call('glGetError'), ...more]);
        const held = async(/** @type {string} */ what, /** @type {number} */ target)=>{
            bytes.fill(0xcc, to, to + 128);
            await call('glGetTexImage', target, 0, GL.RGBA, GL.UNSIGNED_BYTE, to);
            say(what, ...bytes.subarray(to, to + 100));
        };
        call('glBindTexture', rows, 5);
        call('glBindTexture', solid, 6);
        // There already, as the JavaScript looks at what a part is given to as the list is made.
        call('glTexImage2D', rows, 0, GL.RGBA8, 3, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
        call('glTexImage3D', solid, 0, GL.RGBA8, 3, 2, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
        for (const [name, mode] of [[7, GL.COMPILE], [8, GL.COMPILE_AND_EXECUTE]])
        {
            bytes.set(Array.from({ length: 256 }, (_, k)=>k * name & 255), from);
            call('glPixelStorei', GL.UNPACK_ROW_LENGTH, 4);
            call('glPixelStorei', GL.UNPACK_SKIP_ROWS, 1);
            call('glNewList', name, mode);
            call('glTexImage2D', rows, 0, GL.RGBA8, 3, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, from);
            call('glTexSubImage2D', rows, 0, 1, 1, 2, 1, GL.RGBA, GL.UNSIGNED_BYTE, from + 7);
            call('glTexImage3D', solid, 0, GL.RGBA8, 3, 2, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, from);
            call('glTexSubImage3D', solid, 0, 1, 0, 1, 2, 2, 1, GL.RGB, GL.UNSIGNED_BYTE, from);
            call('glEndList');
            say(`list ${name}`);
            // What the list has is its own: neither the memory's nor how it was read.
            bytes.fill(0x55, from, from + 256);
            call('glPixelStorei', GL.UNPACK_ROW_LENGTH, 0);
            call('glPixelStorei', GL.UNPACK_SKIP_ROWS, 0);
            if (mode === GL.COMPILE)
            {
                call('glCallList', name);
                say('called');
            }
            await held('rows', rows);
            await held('solid', solid);
        }
        call('glTexImage3D', solid, 0, GL.RGBA8, 1, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, from);
        call('glCallList', 8);
        say('called again');
        await held('solid', solid);
        const array = TEX.TEXTURE_2D_ARRAY;
        const blocks = async(/** @type {string} */ what)=>{
            bytes.fill(0xcc, to, to + 32);
            await call('glGetCompressedTexImage', array, 0, to);
            say(what, ...bytes.subarray(to, to + 32));
            assert.equal(bytes[to + 9], 153, 'the part over the whole');
        };
        call('glBindTexture', array, 7);
        call('glCompressedTexImage3D', array, 0, 0x8dbb, 4, 4, 2, 0, 16, 0);
        bytes.set(Array.from({ length: 24 }, (_, k)=>k * 9 & 255), from);
        call('glNewList', 9, GL.COMPILE);
        call('glCompressedTexImage3D', array, 0, 0x8dbb, 4, 4, 2, 0, 16, from);
        call('glCompressedTexSubImage3D', array, 0, 0, 0, 1, 4, 4, 1, 0x8dbb, 8, from + 16);
        call('glEndList');
        say('blocks kept');
        bytes.fill(0x55, from, from + 24);
        call('glCallList', 9);
        say('blocks given');
        await blocks('blocks');
        answers.push(said);
        fake && assert.deepEqual(fake.errors, []);
        assert.deepEqual(lost, []);
    }
    assert.deepEqual(answers[1], answers[0], 'direct');
    assert.deepEqual(answers[2], answers[0], 'worker');
});

for (const [what, target, deep] of [['a volume', GL.TEXTURE_3D, true],
    ['a line', GL.TEXTURE_1D, false]])
{
    test(`${what}'s levels are one storage once a draw samples them, and hold what each was given`,
        async t=>{
            t.mock.method(globalThis, 'fetch', async()=>new Response(''));
            const contexts = [];
            const [, { call, bytes, fake }] = await libraries(t, undefined, [], {
                onContext(gl){ contexts.push(gl); } });
            const [from, to] = [0x2000, 0x8000];
            const texels = side=>(deep ? side ** 3 : side) * 4;
            const sides = side=>(deep ? [side, side, side] : [side]);
            const give = (level, side, value)=>{
                bytes.fill(value, from, from + texels(side));
                call(deep ? 'glTexImage3D' : 'glTexImage1D', target, level, GL.RGBA8,
                    ...sides(side),
                    0, GL.RGBA, GL.UNSIGNED_BYTE, from);
            };
            const levels = async()=>{
                const held = [];
                for (const [level, side] of [8, 4, 2, 1].entries())
                {
                    await call('glGetTexImage', target, level, GL.RGBA, GL.UNSIGNED_BYTE, to);
                    held.push([...new Set(bytes.subarray(to, to + texels(side)))]);
                }
                return held;
            };
            const whole = ()=>contexts[1].wholeTexture(target);
            const made = ()=>fake.of('createTexture').filter(({ descriptor })=>
                descriptor.mipLevelCount === 4 && descriptor.size[0] === 8);
            call('glBindTexture', target, 7);
            give(0, 8, 1);
            give(1, 4, 2);
            // Without mips the one level is enough, and with them the chain is not whole yet.
            call('glTexParameteri', target, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
            const alone = whole();
            assert.notEqual(alone, 0xffffffff);
            call('glTexParameteri', target, GL.TEXTURE_MIN_FILTER, GL.LINEAR_MIPMAP_LINEAR);
            assert.equal(whole(), 0xffffffff);
            give(2, 2, 3);
            give(3, 1, 4);
            const first = whole();
            assert.notEqual(first, alone);
            assert.equal(whole(), first, 'once');
            assert.equal(made().length, 1);
            assert.deepEqual(await levels(), [[1], [2], [3], [4]]);
            // Written in part it stays; one given anew, they are gathered again.
            bytes.fill(9, from, from + texels(2));
            call(deep ? 'glTexSubImage3D' : 'glTexSubImage1D', target, 2, ...sides(2).map(()=>0),
                ...sides(2), GL.RGBA, GL.UNSIGNED_BYTE, from);
            assert.equal(whole(), first);
            give(1, 4, 5);
            assert.deepEqual(await levels(), [[1], [5], [9], [4]]);
            assert.notEqual(whole(), first);
            assert.deepEqual(await levels(), [[1], [5], [9], [4]]);
            // From the second on, the first may be of any size.
            give(0, 7, 6);
            assert.equal(whole(), 0xffffffff);
            call('glTexParameteri', target, 0x813c, 1);
            assert.notEqual(whole(), 0xffffffff);
            bytes.set([7, 0, 0, 0], from);
            call('glDeleteTextures', 1, from);
            call('glFinish');
            assert.ok(made().length >= 2 && made().every(({ texture })=>texture.destroyed));
            assert.equal(call('glGetError'), GL.NO_ERROR);
            assert.deepEqual(fake.errors, []);
        });
}

test('JS, direct and worker GL clip window copies into distinct volume slices', async t=>{
    for (const { call, fake, bytes } of await libraries(t))
    {
        call('glClearColor', ...floats(1, 0, 0, 1));
        call('glClear', GL.COLOR_BUFFER_BIT);
        const solid = GL.TEXTURE_3D, cube = TEX.TEXTURE_CUBE_MAP_ARRAY;
        call('glBindTexture', solid, 1);
        call('glTexStorage3D', solid, 2, GL.RGBA8, 8, 8, 8);
        for (const z of [1, 3])
            call('glCopyTexSubImage3D', solid, 1, 1, 0, z, -1, -2, 3, 4);
        call('glBindTexture', cube, 2);
        call('glTexStorage3D', cube, 2, GL.RGBA8, 8, 8, 12);
        call('glCopyTexSubImage3D', cube, 1, 0, 1, 9, 639, 479, 4, 3);
        call('glCopyTexSubImage3D', cube, 1, 0, 1, 9, 640, 480, 4, 3);
        call('glFinish');
        assert.equal(call('glGetError'), GL.NO_ERROR);
        // The fake records draws without running the shader. Check the same
        // destination rectangles against the software renderer's texels.
        if (!fake)
        {
            await call('glGetTexImage', solid, 1, GL.RGBA, GL.UNSIGNED_BYTE, 8192);
            const expected = new Uint8Array(4*4*4*4);
            for (const z of [1, 3])
            {
                for (const y of [2, 3])
                    expected.set([255, 0, 0, 255, 255, 0, 0, 255], z*64+y*16+8);
            }
            assert.deepEqual(bytes.slice(8192, 8192+expected.length), expected);
            continue;
        }
        const colors = fake.of('beginRenderPass').map(p=>p.descriptor.colorAttachments[0])
            .filter(c=>c.loadOp === 'load');
        assert.deepEqual(colors.map(c=>c.depthSlice), [1, 3, undefined]);
        assert.equal(colors[0].view.viewDescriptor.dimension, '3d');
        // The second level of eight a side: the levels of a storage made at once are one texture.
        assert.deepEqual(colors[0].view.texture.descriptor.size, [8, 8, 8]);
        assert.equal(colors[0].view.viewDescriptor.baseMipLevel, 1);
        assert.equal(colors[2].view.viewDescriptor.baseArrayLayer, 9);
        assert.equal(colors[2].view.viewDescriptor.baseMipLevel, 1);
        assert.deepEqual(fake.of('setScissorRect').map(c=>c.rect),
            [[2, 2, 2, 2], [2, 2, 2, 2], [0, 1, 1, 1]]);
        assert.deepEqual(fake.errors, []);
    }
});

test('direct and worker GL copy read framebuffer texels into one bound layer', async t=>{
    const [, direct, worker] = await libraries(t);
    const input = 0x2000, out = 0x3000;
    const format = GL.RGBA, type = GL.UNSIGNED_BYTE;
    const pattern = Uint8Array.from({ length: 24 }, (_, i)=>i+1);
    for (const { call, bytes, fake } of [direct, worker])
    {
        bytes.set(pattern, input);
        call('glBindTexture', GL.TEXTURE_2D, 1);
        call('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA8, 3, 2, 0, format, type, input);
        call('glGenFramebuffers', 1, out);
        call('glBindFramebuffer', GL.READ_FRAMEBUFFER, 1);
        call('glFramebufferTexture2D', GL.READ_FRAMEBUFFER, GL.COLOR_ATTACHMENT0,
            GL.TEXTURE_2D, 1, 0);
        assert.equal(call('glCheckFramebufferStatus', GL.READ_FRAMEBUFFER),
            GL.FRAMEBUFFER_COMPLETE);
        for (const [target, id] of [[GL.TEXTURE_3D, 2], [TEX.TEXTURE_2D_ARRAY, 3]])
        {
            call('glBindTexture', target, id);
            bytes.fill(77, input, input+108);
            call('glTexImage3D', target, 1, GL.RGBA8, 3, 3, 3, 0, format, type, input);
            call('glCopyTexSubImage3D', target, 1, 1, 1, 1, 1, 0, 2, 2);
            await call('glGetTexImage', target, 1, format, type, out);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            const expected = new Uint8Array(108).fill(77);
            expected.set(pattern.slice(4, 12), 52);
            expected.set(pattern.slice(16, 24), 64);
            assert.deepEqual(bytes.slice(out, out+108), expected);
        }
        assert.deepEqual(fake.errors, []);
    }
});

test('JS, direct and worker GL allocate named 3D storage without changing unit bindings', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const array = TEX.TEXTURE_2D_ARRAY;
    const storage = (id, depth, format = GL.RGBA8)=>
        call('glTextureStorage3D', id, 3, format, 4, 4, depth);
    for (const target of [GL.TEXTURE_3D, array, TEX.TEXTURE_CUBE_MAP_ARRAY,
        GL.TEXTURE_2D, GL.TEXTURE_CUBE_MAP])
        call('glCreateTextures', target, 1, out);
    call('glGenTextures', 1, out);
    call('glActiveTexture', GL.TEXTURE0+3);
    call('glBindTexture', array, 7);
    call('glBindTextureUnit', 12, 2);
    for (const id of [0, 4, 5, 6, 99]) storage(id, 6);
    storage(1, 8, GL.RGBA);
    storage(2, 0);
    storage(3, 7);
    for (const [id, depth] of [[1, 8], [2, 5], [3, 12]])
    {
        storage(id, depth);
        storage(id, 6);
        assert.equal(call('glGetTextureParameteriv', id, 0x82df, out), 3);
        assert.equal(call('glGetTextureLevelParameteriv', id, 2, TEX.TEXTURE_DEPTH, out),
            id === 1 ? 2 : depth);
    }
    assert.equal(call('glGetIntegerv', GL.ACTIVE_TEXTURE, out), GL.TEXTURE0+3);
    assert.equal(call('glGetIntegerv', 0x8c1d, out), 7);
    call('glActiveTexture', GL.TEXTURE0+12);
    assert.equal(call('glGetIntegerv', 0x8c1d, out), 2);
    for (const { call: ask, bytes } of contexts)
    {
        bytes.set([21, 43, 65, 87], 8192);
        ask('glTexSubImage3D', array, 2, 0, 0, 4, 1, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, 8192);
        await ask('glGetTextureImage', 2, 2, GL.RGBA, GL.UNSIGNED_BYTE, 20, out);
        assert.equal(ask('glGetError'), GL.NO_ERROR);
        assert.deepEqual(bytes.slice(out+16, out+20), bytes.slice(8192, 8196));
    }
});

test('JS, direct and worker GL validate layered storage, proxies and immutable depths', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const call = compareGuests(contexts, out);
    const array = TEX.TEXTURE_2D_ARRAY;
    const cube = TEX.TEXTURE_CUBE_MAP_ARRAY;
    const storage = (target, levels, d)=>call('glTexStorage3D', target, levels, GL.RGBA8, 4, 4, d);
    const depth = (target, level)=>call('glGetTexLevelParameteriv', target, level, 0x8071, out);
    storage(array, 1, 3);
    storage(GL.TEXTURE_2D, 1, 1);
    for (const [target, id, d] of [[GL.TEXTURE_3D, 1, 8], [array, 2, 5], [cube, 3, 12]])
    {
        call('glBindTexture', target, id);
        storage(target, 6, d);
        storage(target, 1, 0);
        if (target === cube)
        {
            storage(target, 1, 7);
        }
        storage(target, 3, d);
        assert.equal(call('glGetTexParameteriv', target, 0x82df, out), 3);
        storage(target, 1, d);
        call('glTexImage3D', target, 1, GL.RGBA8, 2, 2, d, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
        for (const level of [0, 1, 2])
            assert.equal(depth(target, level), target === GL.TEXTURE_3D ? d >> level : d);
    }
    storage(0x8070, 2, 8);
    assert.equal(depth(0x8070, 1), 4);
    storage(0x8070, 2, 2049);
    assert.equal(depth(0x8070, 1), 0);
    for (const { call: ask, bytes } of contexts)
    {
        bytes.set([40, 50, 60, 70], 8192);
        ask('glTexSubImage3D', array, 2, 0, 0, 4, 1, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, 8192);
        await ask('glGetTextureImage', 2, 2, GL.RGBA, GL.UNSIGNED_BYTE, 20, out);
        assert.equal(ask('glGetError'), GL.NO_ERROR);
        assert.deepEqual([...bytes.slice(out, out+20)], [...Array(16).fill(0), 40, 50, 60, 70]);
    }
});

test('layered PBO uploads, name reuse and default bindings match JS on both paths', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000, input = 0x2000;
    const call = compareGuests(contexts, out);
    const target = TEX.TEXTURE_2D_ARRAY;
    const source = Uint8Array.from({ length: 28 }, (_, i)=>i+10);
    for (const { bytes } of contexts) bytes.set(source, input);
    call('glBindBuffer', GL.PIXEL_UNPACK_BUFFER, 1);
    call('glBufferData', GL.PIXEL_UNPACK_BUFFER, source.length, input, GL.STATIC_DRAW);
    call('glBindTexture', target, 8);
    call('glTexImage3D', target, 0, GL.RGBA8, 2, 1, 3, 0, GL.RGBA, GL.UNSIGNED_BYTE, 4);
    call('glTexSubImage3D', target, 0, 0, 0, 0, 1, 1, 3, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    call('glTexSubImage3D', target, 0, 1, 0, 1, 1, 1, 2, GL.RGBA, GL.UNSIGNED_BYTE, 4);
    call('glBindBuffer', GL.PIXEL_UNPACK_BUFFER, 0);
    const expected = source.slice(4);
    expected.set(source.slice(4, 8), 12);
    expected.set(source.slice(8, 12), 20);
    for (const { call: ask, bytes, fake } of contexts)
    {
        await ask('glGetTexImage', target, 0, GL.RGBA, GL.UNSIGNED_BYTE, out);
        assert.equal(ask('glGetError'), GL.NO_ERROR);
        assert.deepEqual(bytes.slice(out, out+24), expected);
        if (fake)
        {
            assert.deepEqual(fake.errors, []);
        }
        new DataView(bytes.buffer, bytes.byteOffset).setUint32(input, 8, true);
    }
    call('glDeleteTextures', 1, input);
    assert.equal(call('glGetIntegerv', 0x8c1d, out), 0);
    call('glBindTexture', target, 8);
    assert.equal(call('glGetTexLevelParameteriv', target, 0, 0x8071, out), 0);
});

test('glBitmap moves only valid raster positions and glDrawPixels leaves them intact', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const call = compareGuests(contexts, 4096);
    const position = expected=>{
        call('glGetDoublev', GL.CURRENT_RASTER_POSITION, 4096);
        assert.deepEqual([...new Float64Array(contexts[0].bytes.buffer, 4096, 4)], expected);
        assert.deepEqual([...played.glGetFloatv(GL.CURRENT_RASTER_POSITION)], expected);
    };
    call('glWindowPos3f', ...floats(1.5, 3, 0.75));
    call('glBitmap', 2, 1, ...floats(10, -6, 2.25, -1), 1024);
    position([3.75, 2, 0.75, 1]);
    call('glBitmap', 0, 0, ...floats(0, 0, -0.5, 1), 0);
    position([3.25, 3, 0.75, 1]);
    call('glRasterPos3f', ...floats(0, 0, 2));
    call('glBitmap', 3, 1, ...floats(0, 0, 8, 8), 0);
    call('glDrawPixels', 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, 1024);
    position([3.25, 3, 0.75, 1]);
    call('glWindowPos3f', ...floats(0, 1, 0));
    call('glDrawPixels', 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    call('glDrawPixels', 1, 1, GL.DEPTH_COMPONENT, GL.UNSIGNED_BYTE, 1024);
    call('glPixelZoom', ...floats(0, 2));
    call('glDrawPixels', 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, 1024);
    position([0, 1, 0, 1]);
    for (const { call: ask, fake, worker } of contexts.slice(1))
    {
        if (worker)
        {
            await ask('wglSwapBuffers', 0x900d);
        }
        else
        {
            ask('glFlush');
        }
        assert.equal(fake.count('draw'), 0);
    }
});

test('depth glDrawPixels validates dimensions and reports skipped images even when clipped',
    async t=>{
        const messages = [];
        const options = { divergence(api, detail){
            if (detail.includes('glDrawPixels'))
            {
                messages.push(detail);
            }
        } };
        const shared = await sharedGuest({ ramBytes: 0x40000 });
        const js = library(t, playedOpengl, undefined, shared, undefined, options);
        const [, direct, worker] = await libraries(t, undefined, [], options);
        for (const { call, fake, worker: remote } of [js, direct, worker])
        {
            messages.length = 0;
            call('glRasterPos3f', ...floats(0, 0, 2));
            call('glDrawPixels', -1, 1, GL.DEPTH_COMPONENT, GL.FLOAT, 0);
            assert.equal(call('glGetError'), GL.INVALID_VALUE);
            assert.deepEqual(messages, []);
            call('glDrawPixels', 1, 1, GL.DEPTH_COMPONENT, GL.FLOAT, 1024);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            if (remote)
            {
                await call('wglSwapBuffers', 0x900d);
            }
            else
            {
                call('glFlush');
            }
            assert.deepEqual(messages, [
                `glDrawPixels with format ${GL.DEPTH_COMPONENT} was accepted and drew nothing`,
            ]);
            assert.equal(fake.count('draw'), 0);
        }
    });

test('bounded imaging getters reject unavailable targets without writing guest memory', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    // The recorder can answer getters locally. Exercise the worker context itself too.
    played.glGetImagingTable();
    assert.equal(played.glGetError(), GL.INVALID_ENUM);
    played.glBegin(GL.POINTS);
    played.glGetImagingTable();
    played.glEnd();
    assert.equal(played.glGetError(), GL.INVALID_OPERATION);

    const out = 4096;
    for (const { call, bytes } of contexts)
    {
        bytes.fill(0xcc, out, out+48);
        for (const suffix of ['', 'ARB'])
        {
            for (const [name, ...args] of [
                ['ColorTable', 0x80d0, GL.RGBA, GL.UNSIGNED_BYTE, 16, out],
                ['ConvolutionFilter', 0x8011, GL.RGBA, GL.UNSIGNED_BYTE, 16, out],
                ['SeparableFilter', 0x8012, GL.RGBA, GL.UNSIGNED_BYTE, 16, out, 16, out+16, out+32],
                ['Histogram', 0x8024, 1, GL.RGBA, GL.UNSIGNED_BYTE, 16, out],
                ['Minmax', 0x802e, 1, GL.RGBA, GL.UNSIGNED_BYTE, 16, out],
            ])
            {
                call('glGetn'+name+suffix, ...args);
                assert.equal(call('glGetError'), GL.INVALID_ENUM, name+suffix);
            }
        }
        assert.ok(bytes.subarray(out, out+48).every(v=>v === 0xcc));
        call('glBegin', GL.POINTS);
        call('glGetnColorTable', 0x80d0, GL.RGBA, GL.UNSIGNED_BYTE, 16, out);
        call('glEnd');
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        call('glNewList', 1, GL.COMPILE);
        call('glGetnHistogram', 0x8024, 0, GL.RGBA, GL.UNSIGNED_BYTE, 16, out);
        call('glEndList');
        assert.equal(call('glGetError'), GL.INVALID_ENUM);
        call('glCallList', 1);
        assert.equal(call('glGetError'), GL.NO_ERROR);
    }
});

test('glDrawPixels submits zoomed, transferred RGBA at raster depth in direct and worker GL',
    async t=>{
        const contexts = await libraries(t, undefined, [], { screen: { width: 8, height: 8 } });
        const call = compareGuests(contexts, 4096);
        for (const { bytes } of contexts)
        {
            bytes.set(
                [0, 0, 0, 0, 30, 20, 10, 128, 60, 50, 40, 255, 0, 0, 0, 0, 90, 80, 70, 0, 120, 110,
                    100, 255], 1024);
        }
        call('glViewport', 0, 0, 1, 1);
        call('glWindowPos3f', ...floats(4.5, 2.25, 0.375));
        call('glBitmap', 0, 0, ...floats(0, 0, 1, 0), 0);
        call('glPixelZoom', ...floats(-1.5, 2));
        call('glPixelStorei', GL.UNPACK_ROW_LENGTH, 3);
        call('glPixelStorei', GL.UNPACK_SKIP_PIXELS, 1);
        call('glPixelTransferf', LEGACY.RED_SCALE, ...floats(2));
        call('glEnable', GL.ALPHA_TEST);
        call('glAlphaFunc', GL.GREATER, ...floats(0.25));
        call('glEnable', GL.SCISSOR_TEST);
        call('glScissor', 1, 1, 6, 5);
        call('glDrawPixels', 2, 2, GL.BGRA, GL.UNSIGNED_BYTE, 1024);
        call('glGetFloatv', GL.CURRENT_RASTER_POSITION, 4096);
        call('glPixelTransferf', LEGACY.RED_SCALE, ...floats(1));
        const [js, ...paths] = contexts;
        await js.call('glReadPixels', 0, 0, 8, 8, GL.RGBA, GL.UNSIGNED_BYTE, 8192);
        const pixel = (x, y)=>[...js.bytes.slice(8192+(y*8+x)*4, 8196+(y*8+x)*4)];
        assert.deepEqual(pixel(4, 2), [20, 20, 30, 128]);
        assert.deepEqual(pixel(3, 3), [80, 50, 60, 255]);
        assert.deepEqual(pixel(4, 4), [0, 0, 0, 0]);
        assert.deepEqual(pixel(2, 5), [200, 110, 120, 255]);
        for (const { call: ask, fake, worker } of paths)
        {
            if (worker)
            {
                await ask('wglSwapBuffers', 0x900d);
            }
            else
            {
                ask('glFlush');
            }
            assert.deepEqual(fake.errors, []);
            assert.deepEqual(fake.of('draw').map(d=>d.args), [[6, 3, 0, 0]]);
            assert.deepEqual(fake.of('setViewport')[0].rect, [0, 0, 8, 8, 0, 1]);
            assert.deepEqual(fake.of('setScissorRect')[0].rect, [1, 2, 6, 5]);
            const upload = fake.of('writeBuffer').find(w=>w.size === 60).bytes;
            const rect = i=>[...new Float32Array(upload.buffer, upload.byteOffset+20*i, 4)]
                .map(v=>(v+1)*4);
            assert.deepEqual(rect(0), [5, 2, 4, 4]);
            assert.deepEqual(rect(1), [4, 2, 2, 4]);
            assert.deepEqual(rect(2), [4, 4, 2, 6]);
            for (const [i, x, y] of [[0, 4, 2], [1, 3, 3], [2, 2, 5]])
            {
                assert.deepEqual([...upload.slice(i*20+16, i*20+20)], pixel(x, y));
            }
            const params = fake.of('writeBuffer').find(w=>w.size === 16).bytes;
            assert.equal(new DataView(params.buffer, params.byteOffset).getFloat32(0, true), 0.375);
        }
    });

test('glBitmap and glDrawPixels validate dimensions and legacy call restrictions', async t=>{
    for (const core of [false, true])
    {
        let played;
        const contexts = await libraries(t, core ? [0x2091, 4, 0x2092, 6, 0x9126, 1, 0] : undefined,
            [], { onPlayedContext(gl){ played = gl; } });
        if (!core)
        {
            played.glBegin(GL.POINTS);
            played.glDrawPixels(1, 1, GL.RGBA, GL.UNSIGNED_BYTE, new Uint8Array(4));
            played.glEnd();
            assert.equal(played.glGetError(), GL.INVALID_OPERATION);
        }
        for (const { call } of contexts)
        {
            for (const [name, ...args] of [
                ['glBitmap', ...floats(0, 0, 2, 3), 0],
                ['glDrawPixels', GL.RGBA, GL.UNSIGNED_BYTE, 1024],
            ])
            {
                if (!core)
                {
                    call('glRasterPos3f', ...floats(0, 0, 3));
                    call(name, -1, 2, ...args);
                    assert.equal(call('glGetError'), GL.INVALID_VALUE, name);
                    // The JS guest adapter dereferences a null unpack query inside glBegin.
                    if (name === 'glDrawPixels')
                    {
                        continue;
                    }
                    call('glBegin', GL.POINTS);
                }
                call(name, 1, 1, ...args);
                if (!core)
                {
                    call('glEnd');
                }
                assert.equal(call('glGetError'), GL.INVALID_OPERATION, name);
            }
        }
    }
});

test('glDrawPixels uses saved fog distance and leaves the next primitive viewport intact',
    async t=>{
        const contexts = await libraries(t, undefined, [], { screen: { width: 8, height: 8 } });
        for (const { call, fake, worker, bytes } of contexts.slice(1))
        {
            bytes.fill(255, 1024, 1028);
            call('glViewport', 1, 2, 4, 4);
            call('glEnable', GL.FOG);
            call('glEnable', GL.DEPTH_TEST);
            call('glEnable', GL.CULL_FACE);
            call('glCullFace', GL.FRONT_AND_BACK);
            call('glFogCoordf', ...floats(0.75));
            call('glWindowPos3f', ...floats(2, 2, 0.25));
            call('glFogCoordf', ...floats(1));
            call('glDrawPixels', 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, 1024);
            call('glBegin', GL.POINTS);
            call('glVertex2f', ...floats(0, 0));
            call('glEnd');
            if (worker)
            {
                await call('wglSwapBuffers', 0x900d);
            }
            else
            {
                call('glFlush');
            }
            assert.equal(call('glGetError'), GL.NO_ERROR);
            assert.deepEqual(fake.errors, []);
            const pipeline = fake.of('createRenderPipeline')[0].descriptor;
            assert.equal(pipeline.primitive.cullMode, 'none');
            assert.equal(pipeline.depthStencil.depthCompare, 'less');
            assert.equal(pipeline.depthStencil.depthWriteEnabled, true);
            assert.match(fake.of('createShaderModule')[0].descriptor.code, /let cFog=u\[0\]\.y/);
            const params = fake.of('writeBuffer').find(w=>w.size >= 256).bytes;
            assert.deepEqual([...new Float32Array(params.buffer, params.byteOffset, 2)],
                [0.25, 0.75]);
            assert.deepEqual(fake.of('setViewport').map(e=>e.rect.slice(0, 4)),
                [[0, 0, 8, 8], [1, 2, 4, 4]]);
        }
    });

/** The calls the JavaScript puts in a display list and Rust does at once, on purpose: what each
 * changes is an object or how arrays lie, which the specification leaves out of lists (5.4). */
const DONE_AT_ONCE = {
    'of a buffer': ['glMapBufferRange', 'glMapNamedBufferRange', 'glClearBufferData',
        'glClearBufferSubData', 'glCopyBufferSubData', 'glCopyNamedBufferSubData',
        'glFlushMappedBufferRange', 'glFlushMappedNamedBufferRange'],
    'of a framebuffer, a texture or a program': ['glFramebufferTextureLayer', 'glTextureView',
        'glUniformBlockBinding'],
    'of how arrays are read, which a kept draw has with it': ['glVertexAttribDivisor',
        'glVertexAttribDivisorARB'],
};

test('every call the JavaScript keeps in a display list is kept in Rust', async t=>{
    /** Of the first of the two in Rust, the direct one. @type {Uint32Array | undefined} */
    let words;
    let model;
    const [js, rust] = await libraries(t, undefined, [], {
        onPlace: (memory, at, size)=>{ words ??= new Uint32Array(memory.buffer, at, size >> 2); },
        onContext: gl=>{ model ??= gl; } });
    // Draws have a gate of their own (`cdp:language`): what they keep hangs on the arrays.
    const names = [...js.names].filter(name=>/^gl[A-Z]/.test(name)
        && !/List|^gl(Finish|Flush)$|Draw(Arrays|Elements|Range|Trans)/.test(name));
    const image = [GL.TEXTURE_2D, 0, GL.RGBA8, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0];
    // What is wrong with a call may be said as the list is made: of these some way is right.
    const ways = name=>[0, 1, 2, 64].map(one=>Array(20).fill(one)).concat(
        /^glTexParameter/.test(name) ? [[GL.TEXTURE_2D, GL.TEXTURE_WRAP_S,
            name.endsWith('v') ? 512 : GL.REPEAT]]
            : /^glPixelMap/.test(name) ? [[0xc76, 2, 512]]
                : name === 'glTexImage2D' ? [image] : []);
    rust.call('glNewList', 1, GL.COMPILE);
    const before = words.slice();
    rust.call('glShadeModel', GL.FLAT);
    // Where the words of the list being made are counted: a call's three and one of its own.
    const length = words.findIndex((value, k)=>value === 4 && before[k] === 0 && words[k - 1]
        && !before[k - 1] && words[k + 1] > 4);
    rust.call('glEndList');
    assert.ok(length > 0);
    // A call may have no answer for such words: what it kept by then is the question.
    const tried = (/** @type {() => void} */ made)=>{
        try
        {
            made();
        }
        catch {} // eslint-disable-line no-empty
    };
    const inRust = (/** @type {string} */ name, /** @type {number[]} */ args)=>{
        rust.call('glNewList', 1, GL.COMPILE);
        tried(()=>rust.call(name, ...args));
        const kept = words[length] > 0;
        rust.call('glEndList');
        return kept;
    };
    /** A list is played back by the context's own methods, here one that only says so. */
    const inJavaScript = (/** @type {string} */ name, /** @type {number[]} */ args)=>{
        js.call('glNewList', 1, GL.COMPILE);
        tried(()=>js.call(name, ...args));
        js.call('glEndList');
        let kept = false;
        const own = Object.entries(model).filter(([key, value])=>typeof value === 'function'
            && key !== 'glCallList' && key !== 'raised' && Object.getOwnPropertyDescriptor(model,
            key)?.writable);
        own.forEach(([key])=>{ model[key] = ()=>{ kept = true; }; });
        tried(()=>js.call('glCallList', 1));
        own.forEach(([key, value])=>{ model[key] = value; });
        return kept;
    };
    const kept = names.filter(name=>ways(name).some(args=>inJavaScript(name, args)));
    assert.ok(kept.length > 650, `${kept.length} kept`);
    assert.ok(!inJavaScript('glGetError', []) && !inRust('glGetError', []));
    assert.deepEqual(kept.filter(name=>!ways(name).some(args=>inRust(name, args))).sort(),
        Object.values(DONE_AT_ONCE).flat().sort());
});

test('display list definitions, ranges, errors and queries match JS on both paths', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const call = compareGuests(contexts, 4096, true);
    const get = key=>compareGuests(contexts, 4096)('glGetIntegerv', key, 4096);
    assert.equal(get(GL.MAX_LIST_NESTING), 64);
    assert.equal(call('glGenLists', -1), 0);
    assert.equal(call('glGenLists', 0), 0);
    call('glEndList');
    call('glNewList', 0, GL.COMPILE);
    call('glNewList', 2, 0);
    assert.equal(get(GL.LIST_INDEX), 0);
    call('glNewList', 2, GL.COMPILE);
    call('glNewList', 3, GL.COMPILE_AND_EXECUTE);
    assert.equal(get(GL.LIST_INDEX), 2);
    assert.equal(get(GL.LIST_MODE), GL.COMPILE);
    assert.equal(call('glIsList', 2), 0);
    call('glListBase', 11);
    assert.equal(get(GL.LIST_BASE), 0);
    call('glEndList');
    assert.equal(get(GL.LIST_INDEX), 0);
    assert.equal(get(GL.LIST_MODE), 0);
    assert.equal(call('glGenLists', 20), 3);
    assert.equal(call('glGenLists', 1), 1);
    assert.equal(call('glIsList', 22), 1);
    call('glDeleteLists', 1, -1);
    call('glDeleteLists', 1, 0);
    assert.equal(call('glIsList', 1), 1);
    call('glDeleteLists', 3, 19);
    assert.equal(call('glIsList', 21), 0);
    assert.equal(call('glIsList', 22), 1);
    call('glNewList', 2, GL.COMPILE_AND_EXECUTE);
    call('glCallList', 2);
    assert.equal(get(GL.LIST_BASE), 11);
    call('glListBase', 33);
    assert.equal(get(GL.LIST_BASE), 33);
    call('glEndList');
    call('glDeleteLists', 2, 1);
    call('glCallList', 2);
    assert.equal(get(GL.LIST_BASE), 33);
    assert.equal(call('glGenLists', 2), 2);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.equal(played.glIsList(22), 1);
    assert.equal(played.glIsList(21), 0);
    assert.equal(played.glIsList(3), 1);
    assert.equal(played.glGetIntegerv(GL.LIST_BASE)[0], 33);
    assert.equal(played.listOpen, false);
});

test('a display list keeps the calls that are no records, each done as it is called', async t=>{
    const contexts = await libraries(t);
    const from = 512;
    const out = 4096;
    const call = compareGuests(contexts, out);
    const write = (/** @type {number[]} */ words)=>contexts.forEach(({ bytes })=>
        new Uint32Array(bytes.buffer, bytes.byteOffset + from, words.length).set(words));
    const float = key=>()=>call('glGetFloatv', key, out);
    const map = ()=>call('glGetPixelMapfv', 0xc76, out);
    const pattern = ()=>call('glGetPolygonStipple', out);
    /** @type {[string, any[], number[], () => number][]} */
    const kept = [
        ['glVertexAttrib4f', [3, ...floats(0.25, 0.5, 0.75, 1)], [],
            ()=>call('glGetVertexAttribfv', 3, 0x8626, out)],
        ['glVertexAttribI4ui', [9, 7, 8, 9, 10], [],
            ()=>call('glGetVertexAttribIuiv', 9, 0x8626, out)],
        ['glColorP4ui', [GL.UNSIGNED_INT_2_10_10_10_REV, 512], [], float(GL.CURRENT_COLOR)],
        ['glPixelZoom', floats(2, 3), [], float(GL.ZOOM_X)],
        ['glPixelTransferf', [0xd14, ...floats(0.5)], [], float(0xd14)],
        ['glPixelMapfv', [0xc76, 2, from], floats(0.25, 0.75), map],
        ['glPolygonStipple', [from], Array(32).fill(0x0f3355aa), pattern],
        ['glTexParameteri', [GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, GL.CLAMP], [],
            ()=>call('glGetTexParameteriv', GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, out)],
        ['glTexParameterfv', [GL.TEXTURE_2D, 0x1004, from], floats(0.5, 0.25, 1, 1),
            ()=>call('glGetTexParameterfv', GL.TEXTURE_2D, 0x1004, out)],
        ['glDrawBuffers', [1, from], [GL.NONE], ()=>call('glGetIntegerv', GL.DRAW_BUFFER, out)],
        ['glPrimitiveRestartIndex', [77], [],
            ()=>call('glGetIntegerv', GL.PRIMITIVE_RESTART_INDEX, out)],
    ];
    for (const [name, args, words, asked] of kept)
    {
        const before = asked();
        write(words);
        call('glNewList', 3, GL.COMPILE);
        call(name, ...args);
        call('glEndList');
        // What it was given lies there no more.
        write(words.map(()=>9));
        assert.notEqual(before, 0xcccccccc, `${name} is asked about`);
        assert.equal(asked(), before, `${name} is not done as it is kept`);
        call('glCallList', 3);
        assert.notEqual(asked(), before, `${name} is done by the list`);
    }
});

test('a list made as it is done keeps each call once, and a draw by a buffer of draws not at all',
    async t=>{
        for (const { call, bytes, fake, worker } of (await libraries(t)).slice(1))
        {
            const words = new Uint32Array(bytes.buffer, bytes.byteOffset, 1024);
            const drawn = async()=>{
                worker ? await call('glFinish') : call('glFlush');
                const now = fake.count('draw') + fake.count('drawIndexed');
                const made = now - seen;
                seen = now;
                return made;
            };
            let seen = 0;
            words.set(floats(-1, -1, 1, -1, 0, 1), 128);
            words.set([3, 2, 0, 0], 160);
            call('glVertexPointer', 2, GL.FLOAT, 0, 512);
            call('glEnableClientState', GL.VERTEX_ARRAY);
            call('glNewList', 1, GL.COMPILE_AND_EXECUTE);
            call('glDrawArraysInstanced', GL.TRIANGLES, 0, 3, 2);
            call('glEndList');
            assert.equal(await drawn(), 1, 'at once');
            words.fill(0, 128, 134);
            call('glCallList', 1);
            assert.equal(await drawn(), 1, 'by the list');
            call('glNewList', 2, GL.COMPILE);
            call('glDrawArraysIndirect', GL.TRIANGLES, 640);
            call('glEndList');
            assert.equal(await drawn(), 1, 'whose words a buffer may hold');
            call('glCallList', 2);
            assert.equal(await drawn(), 0);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            assert.deepEqual(fake.errors, []);
        }
    });

test('display lists copy operands, resolve nested names at replay and limit recursion', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 4096;
    const call = compareGuests(contexts, out, true);
    const matrix = ()=>{
        call('glGetFloatv', GL.MODELVIEW_MATRIX, out);
        const { bytes } = contexts[0];
        return [...new Float32Array(bytes.buffer, bytes.byteOffset+out, 16)];
    };
    for (const { bytes } of contexts) bytes.set([1, 2, 3], 512);
    call('glNewList', 8, GL.COMPILE);
    call('glCallLists', 3, GL.UNSIGNED_BYTE, 512);
    call('glEndList');
    for (const { bytes } of contexts) bytes.fill(0, 512, 515);
    call('glNewList', 11, GL.COMPILE);
    for (let i = 0; i < 10; i++) call('glTranslatef', ...floats(1, 0, 0));
    call('glEndList');
    call('glNewList', 13, GL.COMPILE);
    call('glTranslatef', ...floats(0, 1, 0));
    call('glCallList', 13);
    call('glEndList');
    assert.deepEqual(matrix().slice(12), [0, 0, 0, 1]);
    call('glListBase', 10);
    call('glCallList', 8);
    assert.deepEqual(matrix().slice(12), [10, 63, 0, 1]);
    call('glDeleteLists', 13, 1);
    call('glNewList', 11, GL.COMPILE_AND_EXECUTE);
    call('glTranslatef', ...floats(0, 0, 2));
    call('glEndList');
    call('glCallList', 8);
    const expected = matrix();
    assert.deepEqual(expected.slice(12), [10, 63, 4, 1]);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.deepEqual([...played.glGetFloatv(GL.MODELVIEW_MATRIX)], expected);
    assert.equal(played.glGetError(), GL.NO_ERROR);
});

test('display list vertices draw only at execution and can run inside glBegin', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    for (const { call, worker, fake } of contexts)
    {
        call('glNewList', 1, GL.COMPILE);
        call('glColor3f', ...floats(1, 0, 0));
        call('glVertex2f', ...floats(-1, -1));
        call('glVertex2f', ...floats(1, -1));
        call('glVertex2f', ...floats(0, 1));
        call('glEndList');
        call('glNewList', 2, GL.COMPILE);
        call('glBegin', GL.TRIANGLES);
        call('glCallList', 1);
        call('glEnd');
        call('glEndList');
        call('glFlush');
        assert.equal(call('glGetError'), GL.NO_ERROR);
        if (fake)
        {
            assert.equal(fake.count('draw') + fake.count('drawIndexed'), 0);
        }
        call('glCallList', 2);
        call('glDeleteLists', 1, 2);
        if (worker)
        {
            await call('wglSwapBuffers', 0x900d);
        }
        else
        {
            call('glFlush');
        }
        assert.equal(call('glGetError'), GL.NO_ERROR);
        if (fake)
        {
            assert.deepEqual(fake.errors, []);
            assert.equal(fake.count('draw') + fake.count('drawIndexed'), 1);
        }
    }
    assert.deepEqual([...played.glGetFloatv(GL.CURRENT_COLOR)], [1, 0, 0, 1]);
    assert.equal(played.glGetError(), GL.NO_ERROR);
});

test('display list calls reject core contexts and invalid primitive nesting', async t=>{
    for (const core of [false, true])
    {
        const contexts =
            await libraries(t, core ? [0x2091, 4, 0x2092, 6, 0x9126, 1, 0] : undefined);
        for (const { call } of contexts)
        {
            for (const [name, ...args] of [
                ['glGenLists', 1], ['glIsList', 1], ['glNewList', 1, GL.COMPILE],
                ['glEndList'], ['glListBase', 1], ['glDeleteLists', 1, 1],
            ])
            {
                if (!core)
                {
                    call('glBegin', GL.POINTS);
                }
                call(name, ...args);
                if (!core)
                {
                    call('glEnd');
                }
                assert.equal(call('glGetError'), GL.INVALID_OPERATION, name);
            }
        }
    }
});

test('evaluator pointer outputs match JS defaults, strides, precision and byte limits', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const input = 8192;
    const out = 4096;
    const call = compareGuests(contexts, out);
    const curve = LEGACY.MAP1_VERTEX_3;
    const surface = LEGACY.MAP2_VERTEX_3;
    const { COEFF, ORDER, DOMAIN } = LEGACY;
    const exact = 1 + 2**-40;
    const values = [exact, -2.5, 3.5, 99, 4, 5, 6, 99, 7, 8, 9, 99, 10, 11, 12];
    for (const { bytes } of contexts)
    {
        new Float64Array(bytes.buffer, bytes.byteOffset+input, values.length).set(values);
    }
    for (let target = LEGACY.MAP1_COLOR_4; target <= LEGACY.MAP1_VERTEX_4; target++)
    {
        for (const id of [target, target + LEGACY.MAP2])
        {
            call('glGetMapfv', id, COEFF, out+1);
            call('glGetMapiv', id, ORDER, out);
            call('glGetMapdv', id, DOMAIN, out);
        }
    }
    call('glMap1d', curve, ...doubles(exact, 2), 4, 2, input);
    call('glNewList', 7, GL.COMPILE);
    call('glMap2d', surface, ...doubles(4, exact), 4, 2, ...doubles(-1, 3), 8, 2, input);
    call('glEndList');
    assert.equal(call('glGetMapiv', surface, ORDER, out), 1);
    for (const { bytes } of contexts) bytes.fill(0, input, input + 120);
    call('glCallList', 7);
    call('glBindBuffer', GL.PIXEL_PACK_BUFFER, 7);
    for (const [id, count] of [[curve, 6], [surface, 12]])
    {
        assert.equal(call('glGetMapiv', id, ORDER, out), 2);
        for (const type of ['f', 'd', 'i'])
        {
            const size = count * (type === 'd' ? 8 : 4);
            call('glGetMap'+type+'v', id, DOMAIN, out+1);
            call('glGetMap'+type+'v', id, COEFF, out+1);
            for (const limit of [-1, size-1, size])
            {
                call('glGetnMap'+type+'v', id, COEFF, limit, out+1);
            }
        }
    }
    call('glMap2f', surface, ...floats(0, 1), 3, 2, ...floats(0, 1), 2, 2, input);
    call('glMap2f', surface, ...floats(0, 1), 3, 2, ...floats(0, 1), 3, 2, 0);
    call('glGetMapdv', curve, COEFF, 0);
    call('glGetMapfv', GL.ZOOM_X, COEFF, out);
    call('glGetMapfv', surface, GL.ZOOM_X, out);
    call('glBegin', GL.POINTS);
    call('glGetMapfv', curve, COEFF, out);
    call('glEnd');
    await contexts[2].call('wglSwapBuffers', 0x900d);
    const { bytes } = contexts[2];
    bytes.fill(0xcc, out, out+96);
    played.glGetMapfv(surface, COEFF, 'd', out, 96);
    assert.deepEqual([...new Float64Array(bytes.buffer, bytes.byteOffset+out, 12)],
        [exact, -2.5, 3.5, 7, 8, 9, 4, 5, 6, 10, 11, 12]);
});

test('maximum evaluator surface readback checks the entire double output before writing', async t=>{
    const input = 8192;
    const out = 4096;
    const target = LEGACY.MAP1_VERTEX_4 + LEGACY.MAP2;
    const points = Array.from({ length: 256 }, (_, i)=>i / 8 - 7);
    for (const { call, bytes } of await libraries(t))
    {
        new Float32Array(bytes.buffer, bytes.byteOffset+input, 256).set(points);
        call('glMap2f', target, ...floats(0, 1), 32, 8, ...floats(1, 0), 4, 8, input);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        bytes.fill(0xcc, out-1, out+2049);
        call('glGetnMapdv', target, LEGACY.COEFF, 2047, out);
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        assert.ok(bytes.subarray(out-1, out+2049).every(b=>b === 0xcc));
        call('glGetnMapdv', target, LEGACY.COEFF, 2048, out);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual([...new Float64Array(bytes.buffer, bytes.byteOffset+out, 256)], points);
        assert.equal(bytes[out-1], 0xcc);
        assert.equal(bytes[out+2048], 0xcc);
    }
});

test('Map1 validation, grid and enable state agree with JS across attribute pushes', async t=>{
    const contexts = await libraries(t);
    const target = LEGACY.MAP1_VERTEX_3;
    const exercise = ({ call, bytes })=>{
        const state = ()=>{
            call('glGetFloatv', LEGACY.MAP1_GRID_DOMAIN, 512);
            call('glGetIntegerv', LEGACY.MAP1_GRID_SEGMENTS, 520);
            call('glGetIntegerv', GL.MAX_EVAL_ORDER, 524);
            call('glGetBooleanv', target, 528);
            return [...new Float32Array(bytes.buffer, bytes.byteOffset+512, 2),
                ...new Int32Array(bytes.buffer, bytes.byteOffset+520, 2), bytes[528],
                call('glIsEnabled', target), call('glGetError')];
        };
        const before = state();
        call('glEnable', target);
        call('glMapGrid1f', 7, ...floats(4.5, -2));
        const errors = [];
        const map = (id = target, stride = 3, order = 1, ptr = 4096, end = 1)=>{
            call('glMap1f', id, ...floats(0, end), stride, order, ptr);
            errors.push(call('glGetError'));
        };
        map(LEGACY.MAP2_VERTEX_3);
        map(0xdead);
        map(target, 2);
        map(target, -1);
        map(target, 3, 0);
        map(target, 3, 9);
        map(target, 3, 1, 0);
        map(target, 3, 1, 4096, 0);
        call('glMapGrid1f', 0, ...floats(1, 2));
        errors.push(call('glGetError'));
        call('glActiveTexture', GL.TEXTURE0 + 1);
        map();
        call('glActiveTexture', GL.TEXTURE0);
        call('glBegin', GL.POINTS);
        call('glMapGrid1f', 1, ...floats(3, 0));
        call('glEnd');
        errors.push(call('glGetError'));
        call('glPushAttrib', GL.EVAL_BIT);
        call('glDisable', target);
        call('glMapGrid1f', 3, ...floats(2, 2));
        const pushed = state();
        call('glPopAttrib');
        return { before, errors, pushed, after: state() };
    };
    const [js, direct, worker] = contexts.map(exercise);
    assert.deepEqual(js.before, [0, 1, 1, 8, 0, 0, 0]);
    assert.deepEqual(js.errors, [GL.INVALID_ENUM, GL.INVALID_ENUM,
        ...Array(7).fill(GL.INVALID_VALUE), GL.INVALID_OPERATION, GL.INVALID_OPERATION]);
    assert.deepEqual(js.pushed, [2, 2, 3, 8, 0, 0, 0]);
    assert.deepEqual(js.after, [4.5, -2, 7, 8, 1, 1, 0]);
    assert.deepEqual(direct, js);
    assert.deepEqual(worker, js);
});

async function evaluatorVertices(t, draw, { secondary = false, count = 6, checkDraws } = {}){
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const js = library(t, playedOpengl, undefined, shared, undefined, { recordDraws: true });
    const [, direct, worker] = await libraries(t);
    const submitted = async lib=>{
        const { call, bytes, fake } = lib;
        draw(call, bytes);
        if (lib === direct)
        {
            call('glFlush');
        }
        else
        {
            assert.equal(await call('wglSwapBuffers', 0x900d), 1);
            await lib.settled();
        }
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual(fake.errors, []);
        checkDraws?.(fake);
        const buffer = fake.of('setVertexBuffer')[0].buffer;
        const upload = fake.of('writeBuffer').find(w=>w.buffer === buffer).bytes;
        const stride = lib === js || secondary ? 48 : 44;
        const v = new Float32Array(upload.buffer, upload.byteOffset, stride*count);
        const [color, normal, uv] = lib === js ? [4, 12, 16] : [8, 4, 12];
        return Array.from({ length: count }, (_, index)=>{
            const at = index*stride;
            const attr = (offset, n = 4)=>[...v.slice(at+offset, at+offset+n)];
            const vertex = [attr(0), attr(color), attr(normal, 3), attr(uv)];
            if (secondary)
            {
                vertex.push(attr(lib === js ? 8 : 44));
            }
            return vertex;
        });
    };
    const expected = await submitted(js);
    assert.deepEqual(await submitted(direct), expected);
    assert.deepEqual(await submitted(worker), expected);
    return expected;
}

test('surface grids and current secondary colour match JS through lists and attribute saves',
    async t=>{
        const contexts = await libraries(t);
        const out = 0x3000;
        const call = compareGuests(contexts, out);
        const query = ()=>{
            for (const key of [LEGACY.MAP2_GRID_DOMAIN, LEGACY.MAP2_GRID_SEGMENTS,
                GL.CURRENT_SECONDARY_COLOR])
            {
                for (const getter of ['glGetBooleanv', 'glGetIntegerv', 'glGetInteger64v',
                    'glGetFloatv', 'glGetDoublev'])
                {
                    call(getter, key, out);
                }
            }
        };
        query();
        call('glNewList', 7, GL.COMPILE);
        call('glMapGrid2d', 3, ...doubles(2 + 2 ** -30, -1), 5, ...doubles(-0.25, 4));
        call('glSecondaryColor3f', ...floats(-0.25, 0.5, 1.25));
        call('glEndList');
        query();
        call('glCallList', 7);
        query();
        call('glPushAttrib', GL.EVAL_BIT | GL.CURRENT_BIT);
        call('glMapGrid2f', 8, ...floats(3, 3), 9, ...floats(1, -2));
        call('glSecondaryColor3fEXT', ...floats(1, 0, 0));
        query();
        call('glPopAttrib');
        query();
        for (const [u, v] of [[0, 4], [2, -1]])
        {
            call('glMapGrid2f', u, ...floats(0, 1), v, ...floats(0, 1));
            query();
        }
        call('glEnable', LEGACY.MAP2_VERTEX_3);
        call('glEvalPoint2', 0, 0);
        call('glBegin', GL.POINTS);
        call('glMapGrid2f', 1, ...floats(0, 1), 1, ...floats(0, 1));
        call('glEnd');
        query();
    });

test('EvalPoint2 samples both grid axes and snapshots secondary colour like JS', async t=>{
    const expected = await evaluatorVertices(t, (call, bytes)=>{
        new Float32Array(bytes.buffer, bytes.byteOffset+4096, 12)
            .set([0, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0]);
        call('glMap2f', LEGACY.MAP2_VERTEX_3, ...floats(2, 4), 6, 2, ...floats(0, 1), 3, 2, 4096);
        call('glEnable', LEGACY.MAP2_VERTEX_3);
        call('glEnable', GL.COLOR_SUM);
        call('glNewList', 5, GL.COMPILE);
        call('glEvalPoint2', 1, 3);
        call('glEndList');
        call('glMapGrid2d', 2, ...doubles(2 + 2 ** -30, 4), 4, ...doubles(1, 0));
        call('glSecondaryColor3f', ...floats(0.25, 0.5, 1));
        call('glBegin', GL.TRIANGLES);
        call('glEvalPoint2', 0, 0);
        call('glCallList', 5);
        call('glEvalPoint2', 2, 4);
        call('glSecondaryColor3fEXT', ...floats(1, 0, 0));
        call('glEvalPoint2', -1, 6);
        call('glEvalPoint2', 3, -1);
        call('glEvalPoint2', 0, 4);
        call('glEnd');
    }, { secondary: true });
    assert.deepEqual(expected.map(v=>v[0].slice(0, 2)), [
        [2 ** -31, 1], [0.5, 0.25], [1, 0], [-0.5, -0.5], [1.5, 1.25], [2 ** -31, 0]]);
    assert.deepEqual(expected[1][4], [0.25, 0.5, 1, 1]);
    assert.deepEqual(expected[3][4], [1, 0, 0, 1]);
});

async function curveVertices(t, homogeneous){
    const expected = await evaluatorVertices(t, (call, bytes)=>{
        const data = new Float32Array(bytes.buffer, bytes.byteOffset+4096, 32);
        const map = (target, stride, order, points)=>{
            data.set(points);
            call('glMap1f', target, ...floats(2, 4), stride, order, 4096);
            data.fill(99);
            call('glEnable', target);
        };
        call('glColor4f', ...floats(0, 1, 0, 1));
        call('glNormal3f', ...floats(0, 1, 0));
        call('glTexCoord2f', ...floats(1, 2));
        map(LEGACY.MAP1_COLOR_4, 4, 2, [1, 0, 0, 1, 0, 0, 1, 1]);
        map(LEGACY.MAP1_NORMAL, 3, 1, [1, 0, -1]);
        map(LEGACY.MAP1_TEXTURE_COORD_1, 1, 1, [0.5]);
        map(LEGACY.MAP1_TEXTURE_COORD_3, 3, 1, [0.25, 0.75, 1]);
        call('glBegin', GL.POINTS);
        call('glEvalCoord1f', ...floats(2));
        call('glEnd');
        call('glNewList', 7, GL.COMPILE);
        map(LEGACY.MAP1_VERTEX_3, 5, 3, [0, 0, 0, 8, 9, 1, 2, 0, 8, 9, 2, 0, 0]);
        if (homogeneous)
        {
            // Both enabled. The four-component, maximum-order curve takes precedence.
            map(LEGACY.MAP1_VERTEX_4, 4, 8,
                Array.from({ length: 8 }, (_, i)=>[i, 1, -i, 2]).flat());
        }
        call('glMapGrid1f', 4, ...floats(4, 2));
        call('glEndList');
        call('glCallList', 7);
        call('glBegin', GL.TRIANGLES);
        call('glEvalCoord1f', ...floats(3));
        call('glEvalPoint1', 1);
        call('glEvalPoint1', 4);
        call('glEvalPoint1', 0);
        call('glEvalPoint1', -1);
        call('glVertex3f', ...floats(2, 3, 4));
        call('glEnd');
    });
    const position = homogeneous ? [3.5, 1, -3.5, 2] : [1, 1, 0, 1];
    assert.deepEqual(expected[0], [position, [0.5, 0, 0.5, 1], [1, 0, -1], [0.25, 0.75, 1, 1]]);
    assert.deepEqual(expected[5], [[2, 3, 4, 1], [0, 1, 0, 1], [0, 1, 0], [1, 2, 0, 1]]);
}

test('EvalCoord1f and EvalPoint1 submit JS curve vertices with per-vertex attributes',
    t=>curveVertices(t, false));
test('EvalPoint1 prefers the enabled four-component curve and supports order eight',
    t=>curveVertices(t, true));

for (const auto of [false, true])
{
    test(`EvalCoord2 scalar and vector forms match JS surface uploads (auto normal ${auto})`,
        async t=>{
            const exact = 2 + 2 ** -30;
            const expected = await evaluatorVertices(t, (call, bytes)=>{
                const map = (target, width, points)=>{
                    new Float32Array(bytes.buffer, bytes.byteOffset+4096, points.length).set(
                        points);
                    call('glMap2f', target, ...floats(2, 4), 2*width, 2, ...floats(1, -1), width, 2,
                        4096);
                    call('glEnable', target);
                    assert.equal(call('glIsEnabled', target), 1);
                };
                call('glMultiTexCoord4d', GL.TEXTURE0, ...doubles(8, 7, 6, 5));
                call('glEnable', LEGACY.MAP1_VERTEX_3);
                call('glBegin', GL.POINTS);
                call('glEvalCoord2f', ...floats(3, 0)); // No surface position enabled yet.
                call('glEnd');
                map(LEGACY.MAP2_VERTEX_3, 3, [0, 0, 0, 0, 1, 1, 1, 0, 2, 2, 2, 0]);
                if (auto)
                {
                    map(LEGACY.MAP2_VERTEX_4, 4, [0, 0, 0, 1, 0, 1, 1, 2, 1, 0, 2, 1, 2, 2, 0, 3]);
                    call('glEnable', GL.AUTO_NORMAL);
                }
                map(LEGACY.MAP2_NORMAL, 3, [1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 1, 0]);
                map(LEGACY.MAP2_COLOR_4, 4, [1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1, 1, 1, 0, 1]);
                call('glEnable', LEGACY.MAP2_TEXTURE_COORD_1);
                map(LEGACY.MAP2_TEXTURE_COORD_2, 2, [0, 0, 0, 2, 4, 0, 4, 2]);
                bytes.set(new Uint8Array(new Float64Array([exact, 1]).buffer), 4093);
                call('glNewList', 9, GL.COMPILE);
                call('glEvalCoord2dv', 4093);
                call('glEndList');
                bytes.set(new Uint8Array(new Float32Array([5, -2]).buffer), 4093);
                call('glBegin', GL.TRIANGLES);
                call('glEvalCoord2f', ...floats(3, 0));
                call('glEvalCoord2d', ...doubles(exact, 1));
                call('glCallList', 9);
                call('glEvalCoord2fv', 4093);
                call('glEvalCoord2f', ...floats(4, -1));
                call('glVertex3f', ...floats(1, 2, 3));
                call('glEnd');
            });
            assert.deepEqual(expected[0][0], [0.75, 0.75, 0.75, auto ? 1.75 : 1]);
            if (!auto)
            {
                assert.deepEqual(expected[0][2], [0.5, 0.5, 0.25]);
            }
            assert.deepEqual(expected[0][3], [2, 1, 0, 1]);
            assert.equal(expected[1][0][0], 2 ** -31);
            assert.deepEqual(expected[2], expected[1]);
            assert.deepEqual(expected[3][3], [6, 3, 0, 1]);
            assert.deepEqual(expected[5][3], [8, 7, 6, 5]);
        });
}

test('EvalMesh2 rejects short packets and oversized grids before emitting strips', ()=>{
    const c = context();
    const mesh = 1086;
    assert.ok(c.play(record(mesh, GL.FILL, 0, 1, 0)) < 0);
    assert.equal(c.play(record('glEnable', LEGACY.MAP2_VERTEX_3)), 1);
    for (const mode of [GL.POINT, GL.LINE, GL.FILL])
    {
        const axis = [-2147483648, 2147483647];
        assert.ok(c.play(record(mesh, mode, ...axis, ...axis)) < 0);
        assert.equal(c.play(record('glBegin', GL.POINTS), record('glEnd')), 2);
    }
    assert.ok(!c.events.includes(35));
    assert.deepEqual(c.draws, []);
});

test('EvalMesh2 validates the mode and rejects calls inside begin/end like JS', async t=>{
    const { check } = await compareMaps(t);
    check('glEvalMesh2', GL.POINTS, 2, 1, 0, 1);
    check('glBegin', GL.POINTS);
    check('glEvalMesh2', GL.FILL, 0, 1, 0, 1);
    check('glEnd');
});

for (const [mode, description, count, draws] of [
    [GL.POINT, 'points', 12, [12]],
    [GL.LINE, 'row and column strips', 24, [6, 6, 6, 4, 4, 4, 4]],
    [GL.FILL, 'quad strips', 16, [18, 18]],
])
{
    test(`EvalMesh2 submits JS ${description} with the grid current at list replay`, async t=>{
        const vertices = await evaluatorVertices(t, (call, bytes)=>{
            call('glEvalMesh2', mode, 0, 1, 0, 1); // No enabled vertex surface.
            call('glNewList', 7, GL.COMPILE);
            call('glEvalMesh2', mode, -1, 2, 0, 2);
            call('glEndList');
            new Float32Array(bytes.buffer, bytes.byteOffset+4096, 12)
                .set([0, 0, 0, 0, 1, 0, 1, 0, 0, 1, 1, 0]);
            call('glMap2f', LEGACY.MAP2_VERTEX_3, ...floats(0, 1), 6, 2, ...floats(0, 1), 3, 2,
                4096);
            call('glEnable', LEGACY.MAP2_VERTEX_3);
            call('glEnable', GL.AUTO_NORMAL);
            call('glMapGrid2d', 2, ...doubles(0, 1), 2, ...doubles(1, 0));
            call('glEvalMesh2', mode, 1, 0, 0, 2);
            call('glEvalMesh2', mode, 0, 2, 1, 0);
            call('glCallList', 7);
        }, { count, checkDraws(fake){
            // Exclude the full-screen presentation triangle.
            const calls = mode === GL.POINT ? fake.of('draw').filter(d=>d.args[0] !== 3)
                : fake.of('drawIndexed');
            assert.deepEqual(calls.map(d=>d.args[0]), draws);
        } });
        assert.deepEqual(vertices[0][0], [-0.5, 1, 0, 1]);
        assert.deepEqual(vertices.at(-1)[0], [1, 0, 0, 1]);
        assert.deepEqual(vertices[0][2], [0, 0, 1]);
    });
}

test('EvalMesh1 checks mode and begin/end restrictions like JS', async t=>{
    const { check } = await compareMaps(t);
    check('glEvalMesh1', GL.FILL, 1, 0);
    check('glBegin', GL.POINTS);
    check('glEvalMesh1', GL.LINE, 0, 1);
    check('glEnd');
});

for (const [mode, source, description] of [
    [GL.POINT, GL.FOG_COORDINATE, 'points with explicit fog'],
    [GL.POINT, GL.FRAGMENT_DEPTH, 'points with eye depth'],
    [GL.LINE, GL.FOG_COORDINATE, 'lines with explicit fog'],
    [GL.LINE, GL.FRAGMENT_DEPTH, 'lines with eye depth'],
])
{
    test(`EvalMesh1 submits JS ${description}`, async t=>{
        const shared = await sharedGuest({ ramBytes: 0x40000 });
        const js = library(t, playedOpengl, undefined, shared, undefined, { recordDraws: true });
        const [, direct, worker] = await libraries(t);
        const submitted = async lib=>{
            const { call, bytes, fake } = lib;
            call('glEvalMesh1', mode, 0, 2); // No enabled vertex curve.
            new Float32Array(bytes.buffer, bytes.byteOffset+4096, 8).set([
                -0.5, 0, -0.25, 1, 0.5, 0, -1.25, 2]);
            call('glMap1f', LEGACY.MAP1_VERTEX_4, ...floats(0, 1), 4, 2, 4096);
            call('glEnable', LEGACY.MAP1_VERTEX_4);
            call('glEvalMesh1', mode, 2, 1);
            call('glNewList', 9, GL.COMPILE);
            call('glEvalMesh1', mode, -1, 2);
            call('glEndList');
            call('glMapGrid1f', 2, ...floats(0, 1));
            call('glEnable', GL.FOG);
            call('glFogi', GL.FOG_COORDINATE_SOURCE, source);
            call('glFogCoordf', ...floats(0.375));
            call('glCallList', 9);
            if (lib === direct)
            {
                call('glFlush');
            }
            else
            {
                assert.equal(await call('wglSwapBuffers', 0x900d), 1);
                await lib.settled();
            }
            assert.equal(call('glGetError'), GL.NO_ERROR);
            assert.deepEqual(fake.errors, []);
            const explicit = source === GL.FOG_COORDINATE;
            const code = fake.of('createShaderModule').map(e=>e.descriptor.code).join('\n');
            const uploaded = binding=>{
                const buffer = fake.of(binding)[0].buffer;
                return fake.of('writeBuffer').find(w=>w.buffer === buffer).bytes;
            };
            if (explicit)
            {
                assert.match(code, lib === js ? /let c = vertex\.fogCoord;/ : /let cFog=v\.a5\.x;/);
            }
            else
            {
                assert.match(code, lib === js
                    ? /abs\(eyePosition\.z \/ select\(eyePosition\.w, 1\.0, eyePosition\.w == 0\.0\)\)/
                    : /abs\(eyeFog\.z\/select\(eyeFog\.w,1\.,eyeFog\.w==0\.\)\)/);
            }
            if (mode === GL.POINT)
            {
                assert.equal(fake.of('draw')[0].args[0], 4);
            }
            else
            {
                assert.deepEqual(fake.of('drawIndexed').map(d=>d.args[0]), [6]);
                const indices = uploaded('setIndexBuffer');
                assert.deepEqual([...new Uint32Array(indices.buffer, indices.byteOffset, 6)],
                    [0, 1, 1, 2, 2, 3]);
            }
            const upload = uploaded('setVertexBuffer');
            const stride = lib === js ? 48 : explicit ? 46 : 44;
            assert.equal(upload.byteLength, stride*4*4);
            const v = new Float32Array(upload.buffer, upload.byteOffset, stride*4);
            return Array.from({ length: 4 }, (_, i)=>{
                const at = i*stride;
                const position = [...v.slice(at, at+4)];
                if (explicit)
                {
                    position.push(v[at+(lib === js ? 15 : 44)]);
                }
                return position;
            });
        };
        const expected = await submitted(js);
        assert.deepEqual(expected.map(v=>v.slice(0, 4)), [
            [-1, 0, 0.25, 0.5], [-0.5, 0, -0.25, 1], [0, 0, -0.75, 1.5], [0.5, 0, -1.25, 2]]);
        if (source === GL.FOG_COORDINATE)
        {
            assert.ok(expected.every(v=>v[4] === 0.375));
        }
        assert.deepEqual(await submitted(direct), expected);
        assert.deepEqual(await submitted(worker), expected);
    });
}

test('core profiles reject evaluator calls and retain JS capability behavior', async t=>{
    const contexts = await libraries(t, [0x2091, 4, 0x2092, 6, 0x9126, 1, 0]);
    const target = LEGACY.MAP1_VERTEX_4;
    const exercise = ({ call })=>{
        const errors = [];
        for (const [name, ...args] of [
            ['glMap1f', target, ...floats(0, 1), 4, 1, 4096],
            ['glMapGrid1f', 2, ...floats(0, 1)],
            ['glEvalCoord1f', ...floats(0.5)],
            ['glEvalCoord2d', ...doubles(0.5, 0.25)],
            ['glEvalPoint1', 1],
            ['glEvalMesh1', GL.POINT, 0, 1],
            ['glMap2f', LEGACY.MAP2_VERTEX_3, ...floats(0, 1), 3, 1, ...floats(0, 1), 3, 1, 4096],
            ['glGetMapfv', target, LEGACY.ORDER, 4096],
            ['glGetnMapiv', target, LEGACY.DOMAIN, 8, 4096],
            ['glMapGrid2f', 2, ...floats(0, 1), 3, ...floats(1, 0)],
            ['glEvalPoint2', 1, 2],
            ['glEvalMesh2', GL.FILL, 0, 1, 0, 1],
            ['glEnable', target],
        ])
        {
            call(name, ...args);
            errors.push(call('glGetError'));
        }
        return [...errors, call('glIsEnabled', target), call('glGetError')];
    };
    const [js, direct, worker] = contexts.map(exercise);
    assert.deepEqual(js.slice(0, 8), Array(8).fill(GL.INVALID_OPERATION));
    assert.equal(js[8], GL.NO_ERROR, 'JS accepts the bounded getter in core');
    assert.deepEqual(js.slice(9, 12), Array(3).fill(GL.INVALID_OPERATION));
    assert.deepEqual(direct, js);
    assert.deepEqual(worker, js);
});

test('program interfaces reflect linked stages, built-ins and failed relinks like JS', async t=>{
    const { both } = await glslPair(t);
    const results = both.map(ctx=>{
        const id = ctx.glCreateProgram();
        const attach = (type, source)=>{
            const shader = ctx.glCreateShader(type);
            ctx.glShaderSource(shader, [source]);
            ctx.glCompileShader(shader);
            assert.equal(ctx.glGetShaderiv(shader, GL.COMPILE_STATUS)[0], 1,
                ctx.glGetShaderInfoLog(shader));
            ctx.glAttachShader(id, shader);
            return shader;
        };
        const link = ()=>{
            ctx.glLinkProgram(id);
            assert.equal(ctx.glGetProgramiv(id, GL.LINK_STATUS)[0], 1, ctx.glGetProgramInfoLog(id));
        };
        const reflect = iface=>{
            const [count] = ctx.glGetProgramInterfaceiv(id, iface, I.ACTIVE_RESOURCES);
            const properties = [I.NAME_LENGTH, I.TYPE, I.ARRAY_SIZE, I.LOCATION,
                I.REFERENCED_BY_VERTEX_SHADER, I.REFERENCED_BY_FRAGMENT_SHADER,
                I.REFERENCED_BY_GEOMETRY_SHADER, I.REFERENCED_BY_COMPUTE_SHADER,
                ...iface === I.UNIFORM ? [I.BLOCK_INDEX, I.OFFSET, I.ARRAY_STRIDE,
                    I.MATRIX_STRIDE, I.IS_ROW_MAJOR, I.ATOMIC_COUNTER_BUFFER_INDEX]
                    : [I.LOCATION_COMPONENT, I.IS_PER_PATCH],
                ...iface === I.PROGRAM_OUTPUT ? [I.LOCATION_INDEX] : []];
            const rows = Array.from({ length: count }, (_, k)=>{
                const name = ctx.glGetProgramResourceName(id, iface, k, 0);
                assert.equal(ctx.glGetProgramResourceIndex(id, iface, name), k);
                const values = ctx.glGetProgramResourceiv(id, iface, k, properties, 32);
                assert.equal(values[3], ctx.glGetProgramResourceLocation(id, iface, name));
                return [name, values];
            });
            assert.equal(ctx.glGetError(), 0);
            return [ctx.glGetProgramInterfaceiv(id, iface, I.MAX_NAME_LENGTH), rows];
        };
        const vs = attach(GL.VERTEX_SHADER, 'uniform vec4 sharedTint; varying vec4 v;'
            +'void main(){v=sharedTint;gl_FrontColor=gl_Color;gl_Position=gl_Vertex;'
            +'gl_TexCoord[1]=gl_MultiTexCoord1;}');
        link();
        const vertex = [reflect(I.PROGRAM_INPUT), reflect(I.PROGRAM_OUTPUT)];
        attach(GL.FRAGMENT_SHADER, 'uniform vec4 sharedTint; uniform float weights[3];'
            +'void main(){gl_FragColor=sharedTint*weights[2]+gl_TexCoord[1]+gl_Color;}');
        link();
        const pair = [reflect(I.UNIFORM), reflect(I.PROGRAM_OUTPUT)];
        ctx.glDetachShader(id, vs);
        link();
        const fragment = [reflect(I.PROGRAM_INPUT), reflect(I.UNIFORM)];
        ctx.glAttachShader(id, ctx.glCreateShader(GL.VERTEX_SHADER));
        ctx.glLinkProgram(id);
        assert.equal(ctx.glGetProgramiv(id, GL.LINK_STATUS)[0], 0);
        assert.deepEqual(reflect(I.UNIFORM), [[0], []]);
        assert.equal(ctx.glGetProgramResourceIndex(id, I.UNIFORM, 'weights'), GL.INVALID_INDEX);
        assert.equal(ctx.glGetProgramResourceLocation(id, I.UNIFORM, 'weights'), -1);
        assert.equal(ctx.glGetError(), GL.INVALID_OPERATION);
        return { vertex, pair, fragment };
    });
    assert.deepEqual(results[1], results[0]);
});

test('program resource guest queries and worker playback match JS', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 0x3000;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    const string = text=>{
        for (const { bytes } of contexts) bytes.set(new TextEncoder().encode(text+'\0'), 4200);
        return 4200;
    };
    const p = call('glCreateProgram');
    const info = (iface, key)=>query('glGetProgramInterfaceiv', p, iface, key, out);
    assert.equal(info(I.UNIFORM, I.ACTIVE_RESOURCES), 0);
    for (const { bytes } of contexts)
    {
        new DataView(bytes.buffer, bytes.byteOffset).setUint32(4096,
            4200, true);
    }
    for (const [type, source] of [
        [GL.VERTEX_SHADER, '#version 330\nin vec4 pos;layout(location=3) in vec4 offset;'
            +'void main(){gl_Position=pos+offset;}'],
        [GL.FRAGMENT_SHADER, '#version 330\nuniform vec4 tint[2];out vec4 pair[2];'
            +'layout(location=0,index=1) out vec4 secondary;'
            +'void main(){pair[0]=tint[0];pair[1]=tint[1];secondary=tint[0];}'],
    ])
    {
        const shader = call('glCreateShader', type);
        string(source);
        call('glShaderSource', shader, 1, 4096, 0);
        call('glCompileShader', shader);
        assert.equal(query('glGetShaderiv', shader, GL.COMPILE_STATUS, out), 1);
        call('glAttachShader', p, shader);
        call('glGetProgramInterfaceiv', shader, 0, 0, out);
    }
    call('glLinkProgram', p);
    assert.equal(query('glGetProgramiv', p, GL.LINK_STATUS, out), 1);
    const properties = (iface, index, props, size)=>{
        for (const { bytes } of contexts)
        {
            new Uint32Array(bytes.buffer, bytes.byteOffset+4600,
                props.length).set(props);
        }
        return query('glGetProgramResourceiv', p, iface, index, props.length, 4600, size, out,
            out+4);
    };
    for (const [iface, names] of [[I.UNIFORM, ['tint', 'tint[0]', 'tint[1]', 'tint[2]']],
        [I.PROGRAM_INPUT, ['pos', 'offset']], [I.PROGRAM_OUTPUT, ['secondary', 'pair', 'pair[1]']]])
    {
        const count = info(iface, I.ACTIVE_RESOURCES);
        info(iface, I.MAX_NAME_LENGTH);
        for (let k = 0; k < count; k++)
        {
            for (const size of [0, 1, 4,
                64]) call('glGetProgramResourceName', p, iface, k, size, out, out+4);
            for (const size of [0, 2, 8])
            {
                assert.equal(properties(iface, k,
                    [I.LOCATION, I.TYPE, I.ARRAY_SIZE, I.LOCATION], size), Math.min(4, size));
            }
        }
        for (const name of names)
        {
            call('glGetProgramResourceIndex', p, iface, string(name));
            call('glGetProgramResourceLocation', p, iface, string(name));
            call('glGetProgramResourceLocationIndex', p, iface, string(name));
        }
    }
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.deepEqual(played.glGetProgramInterfaceiv(p, I.PROGRAM_OUTPUT, I.ACTIVE_RESOURCES), [2]);
    assert.equal(played.glGetProgramResourceName(p, I.PROGRAM_INPUT, 0, 1), 'offset');
    assert.equal(played.glGetProgramResourceIndex(p, I.UNIFORM, 'tint'), 0);
    assert.equal(played.glGetProgramResourceLocation(p, I.UNIFORM, 'tint[1]'), 1);
    assert.equal(played.glGetProgramResourceLocationIndex(p, I.PROGRAM_OUTPUT, 'secondary'), 1);
    assert.deepEqual(played.glGetProgramResourceiv(p, I.PROGRAM_OUTPUT, 1,
        [I.LOCATION_INDEX, I.ARRAY_SIZE], 2), [0, 2]);
    assert.equal(played.glGetError(), 0);
    for (const iface of [0, I.UNIFORM_BLOCK, I.ATOMIC_COUNTER_BUFFER, I.TRANSFORM_FEEDBACK_BUFFER,
        I.SHADER_STORAGE_BLOCK, I.VERTEX_SUBROUTINE_UNIFORM, I.UNIFORM])
    {
        for (const key of [0, I.ACTIVE_RESOURCES, I.MAX_NAME_LENGTH, I.MAX_NUM_ACTIVE_VARIABLES,
            I.MAX_NUM_COMPATIBLE_SUBROUTINES]) info(iface, key);
        call('glGetProgramResourceName', p, iface, 0, -1, out, out+4);
        call('glGetProgramResourceIndex', p, iface, string('missing'));
        call('glGetProgramResourceLocation', p, iface, string('missing'));
    }
    for (const props of [[], [I.LOCATION, I.LOCATION_INDEX], [I.BUFFER_BINDING, 0]])
        assert.equal(properties(I.UNIFORM, 0, props, 1), 0xcccccccc);
    properties(I.UNIFORM, 1, [0], 1);
    properties(I.UNIFORM, 0, [I.TYPE], -1);
});

test('JS, direct and worker GL validate texture views and compose clamped ranges', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000, array = TEX.TEXTURE_2D_ARRAY, flat = GL.TEXTURE_2D;
    const call = compareGuests(contexts, out);
    call('glGenTextures', 9, 512);
    call('glBindTexture', array, 1);
    call('glTexStorage3D', array, 4, GL.RGBA8, 8, 8, 12);
    call('glTexParameteri', array, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    call('glBindTexture', flat, 2);
    call('glBindTexture', array, 3);
    call('glTexStorage3D', array, 1, GL.RGBA8, 8, 4, 6);
    const cube = GL.TEXTURE_CUBE_MAP, cubes = TEX.TEXTURE_CUBE_MAP_ARRAY;
    const view = (id, target, from, internal = GL.RGBA8, level = 0, levels = 1,
        layer = 0, layers = 1)=>
        call('glTextureView', id, target, from, internal, level, levels, layer, layers);
    for (const id of [0, 77, 2]) view(id, flat, 1);
    for (const from of [0, 77, 2, 5]) view(4, flat, from);
    for (const target of [GL.TEXTURE_3D, 0, GL.TEXTURE_1D]) view(4, target, 1);
    view(4, flat, 1, TEX.RGBA16F);
    for (const [target, level, layer, layers] of [[flat, 4, 0, 1], [flat, 0, 12, 1],
        [flat, -1, 0, 1], [flat, 0, 0, 2], [cube, 0, 0, 5], [cubes, 0, 0, 9]])
        view(4, target, 1, GL.RGBA8, level, 1, layer, layers);
    view(4, cube, 3, GL.RGBA8, 0, 1, 0, 6);
    view(4, cubes, 1, GL.RGBA8, 1, 99, 0, 99);
    view(4, flat, 1);
    view(5, cube, 4, GL.RGBA8, 1, 1, 6, 6);
    view(6, flat, 5, TEX.RGBA8UI, 0, 7, 5, 1);
    const param = (id, key)=>call('glGetTextureParameteriv', id, key, out);
    const range = id=>[0x82db, 0x82dc, 0x82dd, 0x82de, 0x82df, 0x912f].map(k=>param(id, k));
    assert.deepEqual(range(1), [0, 0, 0, 0, 4, 1]);
    assert.deepEqual(range(4), [1, 3, 0, 12, 4, 1]);
    assert.deepEqual(range(5), [2, 1, 6, 6, 4, 1]);
    assert.deepEqual(range(6), [2, 1, 11, 1, 4, 1]);
    call('glBindTexture', flat, 6);
    assert.equal(call('glGetTexLevelParameteriv', flat, 0, GL.TEXTURE_WIDTH, out), 2);
    assert.equal(call('glGetTexLevelParameteriv', flat, 0, GL.TEXTURE_INTERNAL_FORMAT, out),
        TEX.RGBA8UI);
    assert.equal(param(6, GL.TEXTURE_MIN_FILTER), GL.NEAREST);
    call('glTexParameteri', flat, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    assert.equal(param(6, GL.TEXTURE_MIN_FILTER), GL.LINEAR);
    assert.equal(param(5, GL.TEXTURE_MIN_FILTER), GL.NEAREST);
    call('glTexStorage2D', flat, 1, GL.RGBA8, 1, 1);
    view(7, flat, 6, GL.RGBA8, 1);
    view(7, flat, 6, GL.RGBA8, 0, 0);
    assert.equal(param(7, 0x82dc), 0);
    view(8, flat, 7);
});

test('texture views share array slices and mips after deletion and name reuse', async t=>{
    const array = TEX.TEXTURE_2D_ARRAY, flat = GL.TEXTURE_2D;
    const input = 0x2000, out = 0x3000, fmt = GL.RGBA, ty = GL.UNSIGNED_BYTE;
    for (const { call, bytes, fake } of await libraries(t))
    {
        const read = async(id, level, z, expected)=>{
            bytes.fill(0xcc, out, out+4);
            await call('glGetTextureSubImage', id, level, 0, 0, z, 1, 1, 1, fmt, ty, 4, out);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            assert.deepEqual([...bytes.slice(out, out+4)], expected);
        };
        call('glGenTextures', 5, 512);
        call('glBindTexture', array, 1);
        call('glTexStorage3D', array, 3, GL.RGBA8, 4, 4, 4);
        call('glTextureView', 2, array, 1, GL.RGBA8, 1, 2, 1, 3);
        call('glTextureView', 3, flat, 2, GL.RGBA8, 1, 1, 1, 1);
        const first = [17, 26, 35, 44], next = [255, 0, 128, 99];
        bytes.set(first, input);
        call('glTexSubImage3D', array, 2, 0, 0, 2, 1, 1, 1, fmt, ty, input);
        await read(3, 0, 0, first);
        bytes.set(next, input);
        call('glTextureSubImage2D', 3, 0, 0, 0, 1, 1, fmt, ty, input);
        await read(1, 2, 2, next);
        await read(1, 2, 1, [0, 0, 0, 0]);
        await read(2, 1, 1, next);
        call('glTextureView', 5, array, 1, TEX.RGBA8UI, 2, 1, 2, 1);
        call('glBindTexture', array, 5);
        bytes.fill(0xcc, out, out+4);
        await call('glGetTexImage', array, 0, TEX.RGBA_INTEGER, ty, out);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual([...bytes.slice(out, out+4)], next);
        bytes.set(first, input);
        call('glTexSubImage3D', array, 0, 0, 0, 0, 1, 1, 1, TEX.RGBA_INTEGER, ty, input);
        await read(3, 0, 0, first);
        call('glDeleteTextures', 1, 528);
        call('glDeleteTextures', 2, 512);
        call('glGenTextures', 1, 512);
        assert.equal(new DataView(bytes.buffer, bytes.byteOffset).getUint32(512, true), 1);
        call('glBindTexture', flat, 1);
        call('glTexStorage2D', flat, 2, GL.RGBA8, 2, 2);
        call('glTextureView', 4, flat, 1, GL.RGBA8, 1, 1, 0, 1);
        await read(3, 0, 0, first);
        await read(4, 0, 0, [0, 0, 0, 0]);
        bytes.set(first, input);
        call('glTextureSubImage2D', 4, 0, 0, 0, 1, 1, fmt, ty, input);
        await read(1, 1, 0, first);
        call('glDeleteTextures', 2, 520);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        if (fake)
        {
            assert.deepEqual(fake.errors, []);
        }
    }
});

test('texture views map cube faces to array layers in both directions', async t=>{
    const array = TEX.TEXTURE_2D_ARRAY, cube = GL.TEXTURE_CUBE_MAP;
    const input = 0x2000, out = 0x3000, fmt = GL.RGBA, ty = GL.UNSIGNED_BYTE;
    for (const { call, bytes, fake } of await libraries(t))
    {
        call('glGenTextures', 3, 512);
        call('glBindTexture', array, 1);
        call('glTexStorage3D', array, 2, GL.RGBA8, 2, 2, 12);
        call('glTextureView', 2, cube, 1, GL.RGBA8, 1, 1, 6, 6);
        call('glBindTexture', cube, 2);
        const texel = [9, 8, 7, 6];
        bytes.set(texel, input);
        call('glTexSubImage2D', 0x8515+4, 0, 0, 0, 1, 1, fmt, ty, input);
        await call('glGetTexImage', array, 1, fmt, ty, out);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual([...bytes.slice(out, out+48)],
            [...Array(40).fill(0), ...texel, 0, 0, 0, 0]);
        call('glTextureView', 3, GL.TEXTURE_2D, 2, GL.RGBA8, 0, 1, 4, 1);
        bytes.set([21, 22, 23, 24], input);
        call('glTexSubImage3D', array, 1, 0, 0, 10, 1, 1, 1, fmt, ty, input);
        await call('glGetTextureImage', 3, 0, fmt, ty, 4, out);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual([...bytes.slice(out, out+4)], [21, 22, 23, 24]);
        if (fake)
        {
            assert.deepEqual(fake.errors, []);
        }
    }
});

test('gl_FragData has four fixed slots and excludes other fragment outputs like JS', async t=>{
    const { both } = await glslPair(t);
    for (const gl of both)
    {
        const p = glslProgram(gl, positionVS, 'void main(){gl_FragData[3]=vec4(0.5);'
            +'gl_FragData[0]=gl_FragData[3];gl_FragData[3]*=0.5;}');
        assert.equal(gl.fragData(p, 'gl_FragData[3]', 'location'), -1);
        for (const prefix of ['', '#version 120\n'])
        {
            const shader = gl.glCreateShader(GL.FRAGMENT_SHADER);
            gl.glShaderSource(shader,
                [prefix+'void main(){gl_FragColor=vec4(1.0);gl_FragData[0]=vec4(0.0);}']);
            gl.glCompileShader(shader);
            assert.equal(gl.glGetShaderiv(shader, GL.COMPILE_STATUS)[0], 1);
            const mixed = gl.glCreateProgram();
            gl.glAttachShader(mixed, shader);
            gl.glLinkProgram(mixed);
            assert.equal(gl.glGetProgramiv(mixed, GL.LINK_STATUS)[0], 0);
            assert.match(gl.glGetProgramInfoLog(mixed), /both gl_FragColor and gl_FragData/);
        }
        for (const source of [
            'void main(){gl_FragData[4]=vec4(0.0);}',
            'void main(){gl_FragData[0]=1.0;}',
            '#version 130\nvoid main(){gl_FragColor=vec4(1.0);gl_FragData[0]=vec4(0.0);}',
            '#version 130\nout vec4 other;void main(){gl_FragData[1]=vec4(1.0);}',
        ])
        {
            const shader = gl.glCreateShader(GL.FRAGMENT_SHADER);
            gl.glShaderSource(shader, [source]);
            gl.glCompileShader(shader);
            assert.equal(gl.glGetShaderiv(shader, GL.COMPILE_STATUS)[0], 0, source);
        }
        assert.equal(gl.glGetError(), GL.NO_ERROR);
    }
});

test('glDrawBuffers routes gl_FragData by GL slot on JS, direct and worker', async t=>{
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const js = library(t, playedOpengl, undefined, shared, undefined, { recordDraws: true });
    const [, direct, worker] = await libraries(t);
    for (const lib of [js, direct, worker])
    {
        const { call, bytes, fake } = lib;
        const words = new Uint32Array(bytes.buffer, bytes.byteOffset, 2048);
        const p = call('glCreateProgram');
        const shader = call('glCreateShader', GL.FRAGMENT_SHADER);
        words[1024] = 4200;
        bytes.set(new TextEncoder().encode('void main(){gl_FragData[0]=vec4(0.25);'
            +'gl_FragData[3]=vec4(0.75);gl_FragData[1]=gl_FragData[3];}\0'), 4200);
        call('glShaderSource', shader, 1, 4096, 0);
        call('glCompileShader', shader);
        call('glAttachShader', p, shader);
        call('glLinkProgram', p);
        call('glUseProgram', p);
        const color = GL.COLOR_ATTACHMENT0;
        call('glGenFramebuffers', 1, 512);
        call('glBindFramebuffer', GL.FRAMEBUFFER, 1);
        call('glGenTextures', 2, 544);
        for (const id of [1, 2])
        {
            call('glBindTexture', GL.TEXTURE_2D, id);
            call('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA8, 8, 8, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
            call('glFramebufferTexture2D', GL.FRAMEBUFFER, color+id-1, GL.TEXTURE_2D, id, 0);
        }
        call('glViewport', 0, 0, 8, 8);
        for (const slots of [[color+1, color], [0, 0, color, color+1], [0, 0, 0, color]])
        {
            words.set(slots, 176);
            call('glDrawBuffers', slots.length, 704);
            call('glBegin', GL.TRIANGLES);
            call('glVertex2f', ...floats(-1, -1));
            call('glVertex2f', ...floats(1, -1));
            call('glVertex2f', ...floats(0, 1));
            call('glEnd');
        }
        if (lib === direct)
        {
            call('glFlush');
        }
        else
        {
            assert.equal(await call('wglSwapBuffers', 0x900d), 1);
            await lib.settled();
        }
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual(fake.errors, []);
        const fragments = fake.of('createRenderPipeline')
            .map(e=>e.descriptor.fragment.module.descriptor.code);
        if (lib === js)
        {
            // JS retains null targets and adds a presentation draw.
            assert.equal(fake.count('draw'), 4);
            assert.match(fragments[0], /out\.c0 = fgl_FragData\[0\];/);
            assert.match(fragments[0], /out\.c1 = fgl_FragData\[1\];/);
            assert.match(fragments[1], /out\.c3 = fgl_FragData\[3\];/);
            assert.match(fragments[2], /out\.c3 = fgl_FragData\[3\];/);
        }
        else
        {
            assert.equal(fake.count('draw'), 3);
            assert.match(fragments[0], /col=fgl_FragData\[0\];return Colors\(col,fgl_FragData\[1\]\);/);
            assert.match(fragments[1], /return Colors\(fgl_FragData\[2\],fgl_FragData\[3\]\);/);
            assert.match(fragments[2], /return fgl_FragData\[3\];/);
        }
    }
});

test('patch parameters and unlinked patch draws match JS in direct and worker GL', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const call = compareGuests(contexts, 512);
    const patches = 14, vertices = 0x8e72, inner = 0x8e73, outer = 0x8e74, limit = 0x8e7d;
    const read = ()=>{
        for (const key of [vertices, inner, outer, limit])
        {
            for (const kind of ['Boolean', 'Integer', 'Float', 'Double', 'Integer64'])
            {
                call('glGet' + kind + 'v', key, 512);
            }
        }
    };
    for (const { bytes } of contexts)
    {
        new Float32Array(bytes.buffer, bytes.byteOffset + 1024, 6).set([0, -2.25, 1.75, 4, 5, 6]);
    }
    read();
    call('glPatchParameteri', vertices, 1);
    call('glPatchParameterfv', outer, 0);
    read();
    call('glNewList', 1, GL.COMPILE);
    call('glPatchParameteri', vertices, 32);
    call('glPatchParameterfv', inner, 1024);
    call('glPatchParameterfv', outer, 1032);
    call('glEndList');
    read();
    for (const { bytes } of contexts) bytes.fill(0, 1024, 1048);
    call('glPushAttrib', GL.ALL_ATTRIB_BITS);
    call('glCallList', 1);
    call('glPopAttrib');
    read();
    for (const n of [-1, 0, 33]) call('glPatchParameteri', vertices, n);
    call('glPatchParameteri', inner, 3);
    call('glPatchParameterfv', vertices, 1024);
    call('glBegin', GL.LINES);
    call('glPatchParameteri', vertices, 5);
    call('glPatchParameterfv', outer, 1024);
    call('glEnd');
    read();
    call('glBegin', patches);
    call('glDrawArrays', patches, 0, 0);
    call('glDrawElements', patches, 3, GL.UNSIGNED_SHORT, 1024);
    call('glDrawRangeElements', patches, 0, 2, 0, GL.UNSIGNED_SHORT, 1024);
    call('glDrawElementsBaseVertex', patches, 3, GL.UNSIGNED_SHORT, 1024, -1);
    call('glDrawRangeElementsBaseVertex', patches, 0, 2, 3, GL.UNSIGNED_SHORT, 1024, 1);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.equal(played.glGetIntegerv(vertices)[0], 32);
    assert.deepEqual([...played.glGetFloatv(inner)], [0, -2.25]);
    assert.deepEqual([...played.glGetFloatv(outer)], [1.75, 4, 5, 6]);
    assert.ok(context().play(record(1075, vertices)) < 0);
    assert.ok(context().play(record(1076, outer, 0, ...floats(1, 2))) < 0);
});

test('transform feedback sessions guard indexed buffers and follow paused objects', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 0x3000;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    const target = GL.TRANSFORM_FEEDBACK_BUFFER;
    const active = GL.TRANSFORM_FEEDBACK_ACTIVE;
    const paused = GL.TRANSFORM_FEEDBACK_PAUSED;
    const state = (id, a, p)=>{
        for (const [key, value] of [[active, a], [paused, p]])
        {
            assert.equal(query('glGetIntegerv', key, out), value);
            assert.equal(query('glGetTransformFeedbackiv', id, key, out), value);
        }
    };
    const bind = id=>call('glBindTransformFeedback', GL.TRANSFORM_FEEDBACK, id);
    const begin = mode=>call('glBeginTransformFeedback', mode);
    const pause = ()=>call('glPauseTransformFeedback');
    const resume = ()=>call('glResumeTransformFeedback');
    const end = ()=>call('glEndTransformFeedback');
    begin(GL.QUADS);
    begin(GL.POINTS);
    pause();
    resume();
    end();
    state(0, 0, 0);

    const program = call('glCreateProgram');
    const vs = call('glCreateShader', GL.VERTEX_SHADER);
    for (const { bytes } of contexts)
    {
        new Uint32Array(bytes.buffer, bytes.byteOffset+4096, 3).set([4200, 4500, 4600]);
        const put = (at, text)=>bytes.set(new TextEncoder().encode(text+'\0'), at);
        put(4200, '#version 330\nin vec4 pos; out float x; void main(){gl_Position=pos;x=pos.x;}');
        put(4500, 'gl_Position');
        put(4600, 'x');
    }
    call('glShaderSource', vs, 1, 4096, 0);
    call('glCompileShader', vs);
    call('glAttachShader', program, vs);
    call('glTransformFeedbackVaryings', program, 2, 4100, GL.SEPARATE_ATTRIBS);
    call('glLinkProgram', program);
    assert.equal(query('glGetProgramiv', program, GL.LINK_STATUS, out), 1);
    call('glUseProgram', program);
    // Object zero works before the first named object is allocated.
    call('glBindBufferBase', target, 0, 1);
    call('glBindBufferBase', target, 1, 2);
    begin(GL.POINTS);
    state(0, 1, 0);
    call('glBegin', GL.LINES);
    call('glBegin', GL.POINTS);
    pause();
    call('glEnd');
    state(0, 1, 0);
    end();
    call('glCreateTransformFeedbacks', 2, 5000);
    bind(2);
    call('glBindBufferBase', target, 0, 1);
    begin(GL.LINES);
    state(2, 0, 0);
    call('glBindBufferRange', target, 1, 2, 0, 64);
    begin(GL.LINES);
    state(2, 1, 0);
    begin(GL.TRIANGLES);
    resume();
    bind(0);
    call('glUseProgram', 0);
    call('glLinkProgram', program);
    call('glBindProgramPipeline', 0);
    call('glBindBufferBase', target, 0, 0);
    call('glBindBuffersBase', target, 0, 2, 0);
    call('glTransformFeedbackBufferBase', 2, 1, 0);
    assert.equal(query('glGetIntegerv', GL.CURRENT_PROGRAM, out), program);
    for (const index of [0, 1])
    {
        assert.equal(query('glGetIntegeri_v', GL.TRANSFORM_FEEDBACK_BUFFER_BINDING, index, out),
            index+1);
    }
    call('glDrawArrays', GL.LINE_STRIP, 0, 0);
    call('glDrawArrays', GL.TRIANGLES, 0, 0);
    call('glDrawElementsInstanced', GL.POINTS, 0, GL.UNSIGNED_BYTE, 0, 1);
    pause();
    pause();
    state(2, 1, 1);
    bind(0);
    state(0, 0, 0);
    call('glDeleteTransformFeedbacks', 2, 5000);
    assert.equal(call('glIsTransformFeedback', 1), 1);
    call('glTransformFeedbackBufferBase', 2, 0, 0);
    assert.equal(query('glGetTransformFeedbacki_v', 2, GL.TRANSFORM_FEEDBACK_BUFFER_BINDING,
        0, out), 1);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.deepEqual(played.glGetTransformFeedbackiv(2, active), [1]);
    assert.deepEqual(played.glGetTransformFeedbackiv(2, paused), [1]);
    assert.equal(played.glGetIntegerv(active)[0], 0);
    bind(2);
    state(2, 1, 1);
    resume();
    state(2, 1, 0);
    pause();
    end();
    state(2, 0, 0);
    call('glDeleteTransformFeedbacks', 2, 5000);
    assert.equal(call('glIsTransformFeedback', 2), 0);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.equal(played.glIsTransformFeedback(2), 0);
});

test('feedback draws validate the last ended object, stream and instance count like JS', async t=>{
    const contexts = await libraries(t);
    const call = compareGuests(contexts, 0x3000, true);
    const draw = 'glDrawTransformFeedbackStreamInstanced';
    call(draw, 0xffff, 99, 4, -1);
    call(draw, GL.POINTS, 0, 0, 1);
    call('glGenTransformFeedbacks', 1, 512);
    call(draw, GL.POINTS, 1, 0, 1);
    call('glBindTransformFeedback', GL.TRANSFORM_FEEDBACK, 1);
    call(draw, GL.TRIANGLES, 1, 4, 1);
    call(draw, GL.TRIANGLES, 1, 0, -1);
    call(draw, GL.TRIANGLES, 1, 0, 0);
});

test('feedback draws reuse completed range counts on JS, direct and worker devices', async t=>{
    const shared = await sharedGuest({ ramBytes: 0x40000 });
    const js = library(t, playedOpengl, undefined, shared, undefined, { recordDraws: true });
    const [, direct, worker] = await libraries(t);
    for (const lib of [js, direct, worker])
    {
        const { call, bytes, fake } = lib;
        const words = new Uint32Array(bytes.buffer, bytes.byteOffset, 2048);
        const program = call('glCreateProgram');
        const vs = call('glCreateShader', GL.VERTEX_SHADER);
        words.set([4200, 4500], 1024);
        bytes.set(new TextEncoder().encode(
            '#version 330\nin vec4 pos; void main(){gl_Position=pos;}\0'), 4200);
        bytes.set(new TextEncoder().encode('gl_Position\0'), 4500);
        call('glShaderSource', vs, 1, 4096, 0);
        call('glCompileShader', vs);
        call('glAttachShader', program, vs);
        call('glTransformFeedbackVaryings', program, 1, 4100, GL.INTERLEAVED_ATTRIBS);
        call('glLinkProgram', program);
        call('glUseProgram', program);
        call('glCreateTransformFeedbacks', 1, 512);
        call('glBindTransformFeedback', GL.TRANSFORM_FEEDBACK, 1);
        call('glBindBuffer', GL.ARRAY_BUFFER, 1);
        call('glBufferData', GL.ARRAY_BUFFER, 512, 0, GL.STATIC_DRAW);
        // Space for seven vec4s, hence just two complete triangles.
        words.set([1, 16, 112], 256);
        call('glBindBuffersRange', GL.TRANSFORM_FEEDBACK_BUFFER, 0, 1, 1024, 1028, 1032);
        call('glBindBuffer', GL.ARRAY_BUFFER, 2);
        call('glBufferData', GL.ARRAY_BUFFER, 512, 0, GL.STATIC_DRAW);
        call('glVertexAttribPointer', 0, 4, GL.FLOAT, 0, 16, 0);
        call('glEnableVertexAttribArray', 0);
        call('glEnable', GL.RASTERIZER_DISCARD);
        call('glBeginTransformFeedback', GL.TRIANGLES);
        call('glDrawArraysInstanced', GL.TRIANGLES, 0, 4, 3);
        call('glEndTransformFeedback');
        call('glDisable', GL.RASTERIZER_DISCARD);
        call('glBindTransformFeedback', GL.TRANSFORM_FEEDBACK, 0);
        call('glProvokingVertex', GL.FIRST_VERTEX_CONVENTION);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        call('glDrawTransformFeedbackInstanced', GL.TRIANGLES, 1, -1);
        assert.equal(call('glGetError'), GL.INVALID_VALUE);
        call('glDrawTransformFeedbackStream', GL.TRIANGLES, 1, 2);
        call('glDrawTransformFeedbackInstanced', GL.TRIANGLES, 1, 0);
        call('glDrawTransformFeedback', GL.TRIANGLES, 1);
        call('glDrawTransformFeedbackStreamInstanced', GL.TRIANGLES, 1, 0, 2);
        // Ending an empty session replaces the previous count. Paused draws
        // still run through the vertex stage but contribute no vertices.
        call('glBindTransformFeedback', GL.TRANSFORM_FEEDBACK, 1);
        call('glEnable', GL.RASTERIZER_DISCARD);
        call('glBeginTransformFeedback', GL.TRIANGLES);
        call('glPauseTransformFeedback');
        call('glDrawArrays', GL.TRIANGLES, 0, 3);
        call('glEndTransformFeedback');
        call('glDisable', GL.RASTERIZER_DISCARD);
        call('glDrawTransformFeedback', GL.TRIANGLES, 1);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        call('glDeleteTransformFeedbacks', 1, 512);
        call('glCreateTransformFeedbacks', 1, 512);
        call('glDrawTransformFeedback', GL.TRIANGLES, 1);
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        if (lib === direct)
        {
            call('glFlush');
        }
        else
        {
            assert.equal(await call('wglSwapBuffers', 0x900d), 1);
            await lib.settled();
        }
        assert.deepEqual(fake.errors, []);
        if (lib === js)
        {
            assert.equal(fake.of('drawIndirect').length, 2);
            const passes = fake.of('dispatchWorkgroups').filter(d=>
                d.pipeline.descriptor.label === 'gl:draw-captured');
            assert.deepEqual(passes.map(pass=>{
                const { buffer, offset } = pass.group.entries.find(e=>e.binding === 1).resource;
                const params = new Uint32Array(buffer.bytes.slice(offset, offset+48).buffer);
                // Stride, start, instances and upper bound before triangle assembly.
                return [params[1], params[2], params[4], params[11]];
            }), [[16, 16, 1, 7], [16, 16, 2, 7]]);
        }
        else
        {
            assert.deepEqual(fake.of('draw').map(d=>d.args.slice(0, 3)), [[6, 1, 0], [6, 2, 0]]);
        }
    }
});

test('transform feedback objects retain indexed ranges across binds and name reuse', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const names = 0x3800;
    const buffers = 0x3900;
    const check = compareGuests(contexts, out);
    const call = compareGuests(contexts, out, true);
    const target = GL.TRANSFORM_FEEDBACK;
    const buffer = GL.TRANSFORM_FEEDBACK_BUFFER;
    const binding = GL.TRANSFORM_FEEDBACK_BUFFER_BINDING;
    const start = GL.TRANSFORM_FEEDBACK_BUFFER_START;
    const size = GL.TRANSFORM_FEEDBACK_BUFFER_SIZE;
    const point = id=>[check('glGetTransformFeedbacki_v', id, binding, 3, out),
        check('glGetTransformFeedbacki64_v', id, start, 3, out),
        check('glGetTransformFeedbacki64_v', id, size, 3, out)];
    const current = ()=>[binding, start, size].map(key=>check('glGetIntegeri_v', key, 3, out));
    const bind = id=>check('glBindTransformFeedback', target, id);
    const is = id=>call('glIsTransformFeedback', id);
    check('glGenTransformFeedbacks', 2, names);
    check('glCreateTransformFeedbacks', 1, names+8);
    assert.deepEqual([is(0), is(1), is(2), is(3)], [0, 0, 0, 1]);
    check('glGenBuffers', 2, buffers);
    check('glBindBufferRange', buffer, 3, 1, 4, 12);
    bind(1);
    assert.equal(is(1), 1);
    assert.equal(check('glGetIntegerv', GL.TRANSFORM_FEEDBACK_BINDING, out), 1);
    assert.deepEqual(current(), [0, 0, 0]);
    check('glBindBufferBase', buffer, 3, 2);
    check('glTransformFeedbackBufferRange', 3, 3, 1, 16, 20);
    assert.deepEqual(point(0), [1, 4, 12]);
    assert.deepEqual(point(1), [2, 0, 0]);
    assert.deepEqual(point(3), [1, 16, 20]);
    bind(3);
    assert.deepEqual(current(), [1, 16, 20]);
    assert.equal(check('glGetIntegerv', binding, out), 2);
    check('glBindBuffersBase', buffer, 3, 1, buffers+4);
    assert.deepEqual(point(3), [2, 0, 0]);
    check('glTransformFeedbackBufferRange', 3, 3, 2, 32, 8);
    assert.deepEqual(current(), [2, 32, 8]);
    check('glTransformFeedbackBufferBase', 1, 3, 1);
    check('glDeleteBuffers', 1, buffers);
    check('glBindBuffer', buffer, 1);
    assert.deepEqual(point(1), [0, 0, 0]);
    assert.deepEqual(point(0), [0, 0, 0]);
    check('glTransformFeedbackBufferBase', 0, 3, 1);
    check('glDeleteTransformFeedbacks', 2, names+4);
    assert.equal(check('glGetIntegerv', GL.TRANSFORM_FEEDBACK_BINDING, out), 0);
    assert.deepEqual(current(), [1, 0, 0]);
    assert.equal(is(3), 0);
    assert.equal(check('glCreateTransformFeedbacks', 2, out), 2);
    assert.deepEqual(point(3), [0, 0, 0]);
});

test('transform feedback validates object, range and query type before mutation', async t=>{
    const contexts = await libraries(t);
    const out = 0x3000;
    const check = compareGuests(contexts, out);
    const binding = GL.TRANSFORM_FEEDBACK_BUFFER_BINDING;
    const target = GL.TRANSFORM_FEEDBACK;
    check('glGenTransformFeedbacks', -1, out);
    check('glCreateTransformFeedbacks', -1, out);
    assert.equal(check('glGenTransformFeedbacks', 1, out), 1);
    check('glBindTransformFeedback', 0, 1);
    check('glBindTransformFeedback', target, 99);
    for (const { bytes } of contexts) bytes.set([84, 70, 0], 1024);
    check('glObjectLabel', target, 1, -1, 1024);
    check('glTransformFeedbackBufferBase', 1, 0, 0);
    check('glGetTransformFeedbackiv', 1, GL.TRANSFORM_FEEDBACK_ACTIVE, out);
    check('glGetTransformFeedbacki_v', 1, binding, 0, out);
    check('glBindTransformFeedback', target, 1);
    check('glObjectLabel', target, 1, -1, 1024);
    assert.equal(check('glGetObjectLabel', target, 1, 8, out, out+4), 2);
    for (const key of [GL.TRANSFORM_FEEDBACK_ACTIVE, GL.TRANSFORM_FEEDBACK_PAUSED])
    {
        assert.equal(check('glGetTransformFeedbackiv', 1, key, out), 0);
        assert.equal(check('glGetIntegerv', key, out), 0);
    }
    check('glGetTransformFeedbackiv', 1, binding, out);
    check('glGetTransformFeedbacki_v', 1, GL.TRANSFORM_FEEDBACK_BUFFER_SIZE, 0, out);
    check('glGetTransformFeedbacki64_v', 1, binding, 0, out);
    check('glGetTransformFeedbacki_v', 1, binding, 4, out);
    check('glGenBuffers', 2, out);
    check('glBindBuffer', GL.ARRAY_BUFFER, 1);
    check('glTransformFeedbackBufferRange', 1, 0, 1, 8, 12);
    check('glTransformFeedbackBufferBase', 1, 0, 2);
    check('glTransformFeedbackBufferBase', 1, 4, 1);
    for (const [id, offset, bytes] of [[1, -4, 4], [1, 2, 4], [1, 0, 0], [0, 0, 3]])
        check('glTransformFeedbackBufferRange', 1, 0, id, offset, bytes);
    assert.equal(check('glGetTransformFeedbacki_v', 1, binding, 0, out), 1);
    check('glTransformFeedbackBufferRange', 1, 0, 0, -1, 0);
    assert.equal(check('glGetTransformFeedbacki_v', 1, binding, 0, out), 0);
});

test('transform feedback varying layouts for instanced shaders match JS, direct and worker',
    async t=>{
        let played;
        const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
        const out = 0x3000;
        const call = compareGuests(contexts, out, true);
        const query = compareGuests(contexts, out);
        const p = call('glCreateProgram');
        const vs = call('glCreateShader', GL.VERTEX_SHADER);
        const strings = names=>{
            for (const { bytes } of contexts)
            {
                const pointers = new Uint32Array(bytes.buffer, bytes.byteOffset+4096, names.length);
                let pos = 4400;
                for (const [k, name] of names.entries())
                {
                    pointers[k] = pos;
                    const text = new TextEncoder().encode(name+'\0');
                    bytes.set(text, pos);
                    pos += text.length;
                }
            }
            return 4096;
        };
        const set = (names, mode = GL.INTERLEAVED_ATTRIBS, program = p)=>
            call('glTransformFeedbackVaryings', program, names.length, strings(names), mode);
        const info = key=>query('glGetProgramiv', p, key, out);
        const varying = (i, n = 64)=>query('glGetTransformFeedbackVarying', p, i, n,
            out, out+4, out+8, out+12);
        const link = status=>{
            call('glLinkProgram', p);
            assert.equal(info(GL.LINK_STATUS), status);
        };
        const v = I.TRANSFORM_FEEDBACK_VARYING;
        const b = I.TRANSFORM_FEEDBACK_BUFFER;
        const properties = (iface, index, props, size = 16)=>{
            for (const { bytes } of contexts)
                new Uint32Array(bytes.buffer, bytes.byteOffset+4096, props.length).set(props);
            return query('glGetProgramResourceiv', p, iface, index, props.length, 4096, size, out,
                out+4);
        };
        assert.equal(info(GL.TRANSFORM_FEEDBACK_BUFFER_MODE), GL.INTERLEAVED_ATTRIBS);
        varying(0);
        strings(['#version 330\nin vec4 pos; out vec4 pair; out float instance;'
        +'void main(){gl_Position=pos;pair=pos;instance=float(gl_InstanceID);}']);
        call('glShaderSource', vs, 1, 4096, 0);
        call('glCompileShader', vs);
        assert.equal(query('glGetShaderiv', vs, GL.COMPILE_STATUS, out), 1);
        call('glAttachShader', p, vs);
        const names = ['instance', 'gl_SkipComponents2', 'pair', 'gl_NextBuffer', 'gl_Position'];
        set(names);
        set(['missing'], 0);
        set(names, GL.SEPARATE_ATTRIBS);
        set([], GL.INTERLEAVED_ATTRIBS, vs);
        set([], 0, 999);
        assert.equal(info(GL.TRANSFORM_FEEDBACK_VARYINGS), 0);
        link(1);
        assert.equal(info(GL.TRANSFORM_FEEDBACK_VARYINGS), names.length);
        assert.equal(info(GL.TRANSFORM_FEEDBACK_VARYING_MAX_LENGTH), names[1].length+1);
        for (const [k, name] of names.entries())
        {
            strings([name]);
            assert.equal(call('glGetProgramResourceIndex', p, v, 4400), k);
            assert.equal(varying(k), name.length);
            varying(k, 4);
            call('glGetProgramResourceName', p, v, k, 32, out, out+4);
            assert.equal(properties(v, k, [I.TYPE, I.ARRAY_SIZE, I.NAME_LENGTH,
                I.OFFSET, I.TRANSFORM_FEEDBACK_BUFFER_INDEX]), 5);
        }
        varying(names.length);
        assert.equal(query('glGetProgramInterfaceiv', p, b, I.ACTIVE_RESOURCES, out), 2);
        assert.equal(query('glGetProgramInterfaceiv', p, b, I.MAX_NUM_ACTIVE_VARIABLES, out), 2);
        const props = [I.BUFFER_BINDING, I.NUM_ACTIVE_VARIABLES, I.ACTIVE_VARIABLES,
            I.TRANSFORM_FEEDBACK_BUFFER_STRIDE];
        assert.equal(properties(b, 0, props), 5);
        properties(b, 0, props, 3);
        properties(b, 1, props);
        properties(b, 0, [I.NAME_LENGTH]);
        properties(v, 0, [I.LOCATION]);
        await contexts[2].call('wglSwapBuffers', 0x900d);
        assert.deepEqual(played.glGetTransformFeedbackVarying(p, 0),
            { name: 'instance', size: 1, type: GL.FLOAT });
        assert.deepEqual(played.glGetProgramResourceiv(p, b, 0, props, 8), [0, 2, 0, 2, 28]);
        assert.equal(played.glGetError(), 0);
        for (const invalid of [['instance', 'instance'], ['missing'], ['pair[2]'],
            Array(4).fill('gl_NextBuffer'), Array(17).fill('gl_SkipComponents4')])
        {
            set(invalid);
            link(0);
            varying(0);
            assert.equal(query('glGetProgramInterfaceiv', p, v, I.ACTIVE_RESOURCES, out), 0);
        }
        set(['gl_SkipComponents1'], GL.SEPARATE_ATTRIBS);
        link(0);
        set(Array(16).fill('gl_SkipComponents4'));
        link(1);
        assert.equal(properties(b, 0, props), 3);
        set(['gl_PointSize']);
        link(0);
        set(['pair', 'instance', 'gl_Position'], GL.SEPARATE_ATTRIBS);
        assert.equal(info(GL.TRANSFORM_FEEDBACK_BUFFER_MODE), GL.INTERLEAVED_ATTRIBS);
        link(1);
        assert.equal(info(GL.TRANSFORM_FEEDBACK_BUFFER_MODE), GL.SEPARATE_ATTRIBS);
        varying(0);
        properties(b, 1, props);
        varying(2);
        set(['pos']);
        link(0);
        assert.equal(info(GL.TRANSFORM_FEEDBACK_VARYINGS), 3);
        assert.equal(info(GL.TRANSFORM_FEEDBACK_BUFFER_MODE), GL.SEPARATE_ATTRIBS);
        varying(2);
        set([]);
        link(1);
        assert.equal(info(GL.TRANSFORM_FEEDBACK_VARYINGS), 0);
        varying(0);
        call('glDeleteProgram', p);
        call('glDeleteShader', vs);
    });

test('shader-declared transform feedback overrides API names in JS, direct and worker GL',
    async t=>{
        let played;
        const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
        const out = 0x3000;
        const call = compareGuests(contexts, out, true);
        const query = compareGuests(contexts, out);
        const p = call('glCreateProgram');
        const vs = call('glCreateShader', GL.VERTEX_SHADER);
        call('glAttachShader', p, vs);
        call('glProgramParameteri', p, GL.PROGRAM_SEPARABLE, 1);
        const string = text=>{
            for (const { bytes } of contexts)
            {
                new Uint32Array(bytes.buffer, bytes.byteOffset+4096, 1)[0] = 4200;
                bytes.set(new TextEncoder().encode(text+'\0'), 4200);
            }
            return 4096;
        };
        const info = key=>query('glGetProgramiv', p, key, out);
        const link = (layout, status, version = 440, compiled = 1)=>{
            call('glShaderSource', vs, 1, string('#version '+version+'\nin vec4 pos; '+layout
            +' out float other; void main(){gl_Position=pos; other=pos.z;'
            +' colour=pos; weight=pos.x; uv=pos.xy;}'), 0);
            call('glCompileShader', vs);
            assert.equal(query('glGetShaderiv', vs, GL.COMPILE_STATUS, out), compiled);
            call('glLinkProgram', p);
            assert.equal(info(GL.LINK_STATUS), status);
        };
        const varying = (i, n = 64)=>query('glGetTransformFeedbackVarying', p, i, n,
            out, out+4, out+8, out+12);
        const v = I.TRANSFORM_FEEDBACK_VARYING;
        const b = I.TRANSFORM_FEEDBACK_BUFFER;
        const properties = (iface, index, props)=>{
            for (const { bytes } of contexts)
                new Uint32Array(bytes.buffer, bytes.byteOffset+4096, props.length).set(props);
            return query('glGetProgramResourceiv', p, iface, index, props.length, 4096, 16, out,
                out+4);
        };
        call('glTransformFeedbackVaryings', p, 1, string('other'), GL.SEPARATE_ATTRIBS);
        const layout = 'layout(xfb_buffer=2, xfb_stride=32) out;'
        +'layout(xfb_offset=12) out float weight;'
        +'layout(xfb_buffer=0, xfb_offset=16) out vec4 colour;'
        +'layout(xfb_offset=0) out vec2 uv;';
        link(layout, 1);
        assert.equal(info(GL.TRANSFORM_FEEDBACK_BUFFER_MODE), GL.INTERLEAVED_ATTRIBS);
        assert.equal(info(GL.TRANSFORM_FEEDBACK_VARYINGS), 3);
        for (const [k, name] of ['colour', 'uv', 'weight'].entries())
        {
            string(name);
            assert.equal(call('glGetProgramResourceIndex', p, v, 4200), k);
            assert.equal(varying(k), name.length);
            varying(k, 3);
            assert.equal(properties(v, k, [I.TYPE, I.ARRAY_SIZE, I.OFFSET,
                I.TRANSFORM_FEEDBACK_BUFFER_INDEX]), 4);
        }
        assert.equal(query('glGetProgramInterfaceiv', p, b, I.ACTIVE_RESOURCES, out), 3);
        for (const k of [0, 1, 2])
        {
            properties(b, k, [I.BUFFER_BINDING, I.TRANSFORM_FEEDBACK_BUFFER_STRIDE,
                I.NUM_ACTIVE_VARIABLES, I.ACTIVE_VARIABLES]);
        }
        await contexts[2].call('wglSwapBuffers', 0x900d);
        assert.deepEqual(played.glGetTransformFeedbackVarying(p, 1),
            { name: 'uv', size: 1, type: GL.FLOAT_VEC2 });
        assert.deepEqual(played.glGetProgramResourceiv(p, b, 2,
            [I.TRANSFORM_FEEDBACK_BUFFER_STRIDE, I.ACTIVE_VARIABLES], 4), [32, 1, 2]);

        call('glUseProgram', p);
        call('glGenBuffers', 2, out);
        for (const slot of [0, 2])
        {
            const name = slot === 0 ? 1 : 2;
            call('glBindBuffer', GL.ARRAY_BUFFER, name);
            call('glBufferData', GL.ARRAY_BUFFER, 128, 0, GL.STATIC_DRAW);
            call('glBindBufferBase', GL.TRANSFORM_FEEDBACK_BUFFER, slot, name);
            call('glBeginTransformFeedback', GL.POINTS);
            assert.equal(query('glGetIntegerv', GL.TRANSFORM_FEEDBACK_ACTIVE, out),
                slot === 2 ? 1 : 0);
        }
        call('glEndTransformFeedback');
        call('glUseProgram', 0);
        assert.equal(query('glGenProgramPipelines', 1, out), 1);
        call('glBindProgramPipeline', 1);
        call('glUseProgramStages', 1, 1, p);
        call('glBeginTransformFeedback', GL.POINTS);
        assert.equal(query('glGetIntegerv', GL.TRANSFORM_FEEDBACK_ACTIVE, out), 1);
        call('glEndTransformFeedback');
        call('glBindProgramPipeline', 0);
        call('glUseProgramStages', 1, 1, 0);

        for (const invalid of [layout.replace('offset=12', 'offset=4'),
            layout.replace('offset=12', 'offset=10'), layout.replace('buffer=2', 'buffer=4'),
            layout.replace('stride=32', 'stride=12'), layout.replace('stride=32', 'stride=19')])
        {
            link(invalid, 0);
            assert.equal(varying(1), 2);
        }
        link(layout, 0, 430, 0);
        link('layout(xfb_buffer=1) out;'+layout, 0, 440, 0);
        link(layout.replace('offset=12', 'offset=12, xfb_stride=48'), 1);
        properties(b, 2, [I.TRANSFORM_FEEDBACK_BUFFER_STRIDE]);
        link('layout(xfb_buffer=1, xfb_stride=32) out vec4 colour; out float weight; out'
            + ' vec2 uv;',
        1);
        assert.equal(info(GL.TRANSFORM_FEEDBACK_BUFFER_MODE), GL.SEPARATE_ATTRIBS);
        assert.equal(info(GL.TRANSFORM_FEEDBACK_VARYINGS), 1);
        assert.equal(varying(0), 'other'.length);
    });

test('compressed array definitions and edge block updates match JS in direct and worker GL',
    async t=>{
        const contexts =
            await libraries(t, undefined, [], { features: ['texture-compression-bc'] });
        const target = TEX.TEXTURE_2D_ARRAY, input = 0x2000, out = 0x3000;
        const call = compareGuests(contexts, out);
        const data = Uint8Array.from({ length: 256 }, (_, k)=>k+1);
        for (const { bytes } of contexts) bytes.set(data, input);
        const read = async(name, ...args)=>{
            const results = [];
            for (const { call: ask, bytes } of contexts)
            {
                bytes.fill(0xcc, out, out+208);
                await ask(name, ...args, out);
                results.push([ask('glGetError'), bytes.slice(out, out+208)]);
            }
            assert.deepEqual(results[1], results[0], 'direct '+name+' '+args);
            assert.deepEqual(results[2], results[0], 'worker '+name+' '+args);
            return results[0];
        };
        call('glBindTexture', target, 1);
        for (const [fmt, block] of [[0x8dbb, 8], [0x8dbe, 16], [0x8c4c, 8], [0x8e8c, 16]])
        {
            const size = block*12;
            call('glCompressedTexImage3DARB', target, 1, fmt, 7, 5, 3, 0, size, input);
            assert.equal(call('glGetTexLevelParameteriv', target, 1, GL.TEXTURE_COMPRESSED, out),
                1);
            assert.equal(call('glGetTextureLevelParameteriv', 1, 1, TEX.TEXTURE_DEPTH, out), 3);
            const update = (x, y, z, w, h, d, format, bytes)=>
                call('glCompressedTexSubImage3D', target, 1, x, y, z, w, h, d, format, bytes,
                    input+192);
            update(4, 4, 1, 3, 1, 2, fmt, 2*block);
            update(1, 0, 0, 4, 4, 1, fmt, block);
            update(0, 0, 0, 3, 4, 1, fmt, block);
            update(0, 0, 3, 4, 4, 1, fmt, block);
            update(0, 0, 0, 4, 4, 1, fmt, block-1);
            update(0, 0, 0, 4, 4, 1, GL.RGBA, block);
            call('glClearTexImage', 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, input);
            const expected = data.slice(0, size);
            expected.set(data.slice(192, 192+block), 7*block);
            expected.set(data.slice(192+block, 192+2*block), 11*block);
            const [error, all] = await read('glGetCompressedTexImageARB', target, 1);
            assert.equal(error, GL.NO_ERROR);
            assert.deepEqual(all.slice(0, size), expected);
            const [, box] = await read('glGetCompressedTextureSubImage', 1, 1, 4, 4, 1,
                3, 1, 2, 2*block);
            assert.deepEqual(box.slice(0, 2*block), data.slice(192, 192+2*block));
            for (const { fake } of contexts.slice(1))
            {
                const last = fake.of('writeTexture').at(-1);
                assert.deepEqual(Object.values(last.destination.origin), [4, 4, 2]);
                assert.deepEqual([...last.bytes], [...data.slice(192+block, 192+2*block)]);
            }
            await read('glGetCompressedTextureImage', 1, 1, size-1);
        }
        for (const [tgt, fmt, size] of [[GL.TEXTURE_3D, 0x8dbb, 8], [GL.TEXTURE_2D, 0x8dbb, 8],
            [target, 0x83f1, 8], [target, 0x8dbb, 9]])
            call('glCompressedTexImage3D', tgt, 1, fmt, 4, 4, 1, 0, size, input);
        for (const { bytes } of contexts) bytes.set([1, 0, 0, 0], input);
        call('glDeleteTextures', 1, input);
    });

test('compressed cube arrays retain blank layers and unpack buffer updates without native BC',
    async t=>{
        const contexts = await libraries(t);
        const target = TEX.TEXTURE_CUBE_MAP_ARRAY, fmt = 0x8dbb;
        const input = 0x2000, out = 0x3000;
        const call = compareGuests(contexts, out);
        const data = Uint8Array.from({ length: 32 }, (_, i)=>i+1);
        for (const { bytes } of contexts) bytes.set(data, input);
        call('glBindTexture', target, 1);
        call('glCompressedTexImage3D', target, 0, fmt, 4, 4, 6, 0, 48, 0);
        call('glGenBuffers', 1, out);
        call('glBindBuffer', GL.PIXEL_UNPACK_BUFFER, 1);
        call('glBufferData', GL.PIXEL_UNPACK_BUFFER, data.length, input, GL.STATIC_DRAW);
        call('glCompressedTexSubImage3DARB', target, 0, 0, 0, 2, 4, 4, 2, fmt, 16, 5);
        call('glBindBuffer', GL.PIXEL_UNPACK_BUFFER, 0);
        const expected = new Uint8Array(48);
        expected.set(data.slice(5, 21), 16);
        for (const { call: callHere, bytes } of contexts)
        {
            bytes.fill(0xcc, out, out+48);
            await callHere('glGetCompressedTextureImage', 1, 0, 48, out);
            assert.equal(callHere('glGetError'), GL.NO_ERROR);
            assert.deepEqual(bytes.slice(out, out+48), expected);
        }
        call('glTexStorage3D', target, 1, fmt, 4, 4, 6);
        call('glCompressedTexImage3D', target, 0, fmt, 4, 4, 6, 0, 48, input);
        call('glCompressedTexSubImage3DARB', target, 0, 0, 0, 5, 4, 4, 1, fmt, 8, input);
        for (const { call: ask, bytes } of contexts)
        {
            await ask('glGetCompressedTextureSubImage', 1, 0, 0, 0, 5, 4, 4, 1, 8, out);
            assert.equal(ask('glGetError'), GL.NO_ERROR);
            assert.deepEqual(bytes.slice(out, out+8), data.slice(0, 8));
        }
    });

test('glCopyPixels snapshots overlapping colour and maps clipped, zoomed rows in both paths',
    async t=>{
        const contexts = await libraries(t, undefined, [], { screen: { width: 8, height: 8 } });
        const call = compareGuests(contexts, 4096);
        for (const { bytes } of contexts)
        {
            bytes.set([10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 128],
                1024);
        }
        call('glWindowPos3f', ...floats(0, 0, 0));
        call('glDrawPixels', 2, 2, GL.RGBA, GL.UNSIGNED_BYTE, 1024);
        call('glWindowPos3f', ...floats(4, 1, 0.375));
        call('glPixelZoom', ...floats(-1, 1));
        call('glPixelTransferf', LEGACY.RED_SCALE, ...floats(2));
        call('glEnable', GL.ALPHA_TEST);
        call('glAlphaFunc', GL.GREATER, ...floats(0.25));
        call('glCopyPixels', -1, 0, 3, 2, GL.COLOR);
        call('glGetFloatv', GL.CURRENT_RASTER_POSITION, 4096);
        call('glPixelTransferf', LEGACY.RED_SCALE, ...floats(1));
        const [js, ...paths] = contexts;
        await js.call('glReadPixels', 0, 0, 8, 8, GL.RGBA, GL.UNSIGNED_BYTE, 8192);
        const pixel = (x, y)=>[...js.bytes.slice(8192+(y*8+x)*4, 8196+(y*8+x)*4)];
        assert.deepEqual(pixel(1, 1), [80, 50, 60, 255]);
        assert.deepEqual(pixel(1, 2), [200, 110, 120, 128]);
        for (const { call: ask, fake, worker } of paths)
        {
            if (worker)
            {
                await ask('wglSwapBuffers', 0x900d);
            }
            else
            {
                ask('glFlush');
            }
            assert.deepEqual(fake.errors, []);
            const copies = fake.of('copyTextureToTexture');
            assert.equal(copies.length, 1);
            assert.deepEqual(copies[0].size, [2, 2, 1]);
            assert.deepEqual(Object.values(copies[0].source.origin), [0, 6, 0]);
            assert.notEqual(copies[0].source.texture, copies[0].destination.texture);
            assert.deepEqual(fake.of('draw').map(d=>d.args), [[6, 4, 0, 0], [6, 1, 0, 0]]);
            assert.equal(fake.of('setBindGroup').filter(c=>c.index === 1).length, 1);
            const upload = fake.of('writeBuffer').find(w=>w.size === 1032*4).bytes;
            const table = new Uint32Array(upload.buffer, upload.byteOffset, 1032);
            assert.deepEqual([...table.slice(0, 3)], [1, 5, 3]);
            assert.deepEqual([...table.slice(1027)], [1, 0, 0xffffffff, 0, 1]);
            assert.equal(table[3+40], pixel(1, 1)[0]);
            assert.equal(table[3+100], pixel(1, 2)[0]);
            assert.equal(table[771], 256);
            assert.equal(table[771+128], pixel(1, 2)[3]);
            const code =
                fake.of('createShaderModule').find(c=>c.descriptor.code.includes('snapshot'));
            assert.match(code.descriptor.code, /textureLoad\(snapshot/);
        }
    });

test('glCopyPixels validates before raster validity and skips empty or non-colour copies',
    async t=>{
        for (const core of [false, true])
        {
            const contexts =
            await libraries(t, core ? [0x2091, 4, 0x2092, 6, 0x9126, 1, 0] : undefined);
            for (const { call, fake, worker } of contexts)
            {
                const copy = (w, h, kind, error = GL.NO_ERROR)=>{
                    call('glCopyPixels', 0, 0, w, h, kind);
                    assert.equal(call('glGetError'), error);
                };
                if (core)
                {
                    copy(1, 1, GL.COLOR, GL.INVALID_OPERATION);
                    continue;
                }
                call('glBegin', GL.POINTS);
                call('glCopyPixels', 0, 0, 1, 1, GL.COLOR);
                call('glEnd');
                assert.equal(call('glGetError'), GL.INVALID_OPERATION);
                copy(0, 1, GL.COLOR);
                copy(1, 1, GL.DEPTH);
                copy(1, 1, GL.STENCIL);
                call('glRasterPos3f', ...floats(0, 0, 3));
                copy(-1, 1, 0, GL.INVALID_VALUE);
                copy(1, -1, GL.COLOR, GL.INVALID_VALUE);
                copy(1, 1, GL.RGBA, GL.INVALID_ENUM);
                copy(1, 1, GL.COLOR);
                if (worker)
                {
                    await call('wglSwapBuffers', 0x900d);
                }
                if (fake)
                {
                    assert.equal(fake.count('copyTextureToTexture'), 0);
                    assert.equal(fake.count('draw'), 0);
                }
            }
        }
    });

test('successive glCopyPixels draws keep separate snapshots and fractional zoom mappings',
    async t=>{
        const contexts = await libraries(t, undefined, [], { screen: { width: 8, height: 8 } });
        const call = compareGuests(contexts, 4096);
        call('glWindowPos3f', ...floats(2.25, 6.25, 0));
        call('glPixelZoom', ...floats(0.5, -1.5));
        call('glCopyPixels', 0, 0, 4, 2, GL.COLOR);
        call('glPixelTransferf', LEGACY.RED_BIAS, ...floats(1));
        call('glCopyPixels', 2, 3, 4, 2, GL.COLOR);
        for (const { call: ask, fake, worker } of contexts.slice(1))
        {
            if (worker)
            {
                await ask('wglSwapBuffers', 0x900d);
            }
            else
            {
                ask('glFlush');
            }
            assert.deepEqual(fake.errors, []);
            const copies = fake.of('copyTextureToTexture');
            assert.equal(copies.length, 2);
            assert.notEqual(copies[0].destination.texture, copies[1].destination.texture);
            assert.deepEqual(copies.map(c=>Object.values(c.source.origin)), [[0, 6, 0], [2, 3, 0]]);
            const tables = fake.of('writeBuffer').filter(w=>w.size === 1032*4)
                .map(({ bytes })=>new Uint32Array(bytes.buffer, bytes.byteOffset, 1032));
            assert.deepEqual(tables.map(table=>table[3]), [0, 255]);
            assert.deepEqual([...tables[0].slice(0, 3)], [2, 2, 2]);
            assert.deepEqual([...tables[0].slice(1027)], [1, 3, 1, 1, 0]);
            assert.equal(fake.count('draw'), 2);
        }
    });

test('atomic counter buffer queries match JS on direct and worker paths', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 0x3000;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    const p = call('glCreateProgram');
    const shader = call('glCreateShader', GL.FRAGMENT_SHADER);
    const counter = (key, index = 0, id = p)=>
        query('glGetActiveAtomicCounterBufferiv', id, index, key, out);
    const link = (decl, body)=>{
        const source = '#version 430\nuniform vec4 tint;out vec4 color;' + decl
            + 'void main(){' + body + '}\0';
        for (const { bytes } of contexts)
        {
            new DataView(bytes.buffer, bytes.byteOffset).setUint32(4096, 4200, true);
            bytes.set(new TextEncoder().encode(source), 4200);
        }
        call('glShaderSource', shader, 1, 4096, 0);
        call('glCompileShader', shader);
        assert.equal(query('glGetShaderiv', shader, GL.COMPILE_STATUS, out), 1);
        call('glLinkProgram', p);
        return query('glGetProgramiv', p, GL.LINK_STATUS, out);
    };
    call('glAttachShader', p, shader);
    const size = GL.ATOMIC_COUNTER_BUFFER_DATA_SIZE;
    for (const id of [0, shader, p]) assert.equal(counter(size, 0, id), 0xcccccccc);
    assert.equal(link('layout(binding=0,offset=4) uniform atomic_uint unused;'
        + 'layout(binding=0) uniform atomic_uint hits;'
        + 'layout(binding=0) uniform atomic_uint more[2];',
    'atomicCounterIncrement(hits);color=tint*float(atomicCounter(more[1]));'), 1);
    assert.equal(query('glGetProgramiv', p, GL.ACTIVE_ATOMIC_COUNTER_BUFFERS, out), 1);
    assert.equal(counter(size), 20);
    assert.equal(counter(GL.ATOMIC_COUNTER_BUFFER_BINDING), 0);
    assert.equal(counter(GL.ATOMIC_COUNTER_BUFFER_ACTIVE_ATOMIC_COUNTERS), 2);
    assert.equal(counter(GL.ATOMIC_COUNTER_BUFFER_ACTIVE_ATOMIC_COUNTER_INDICES), 1);
    for (const stage of ['VERTEX', 'TESS_CONTROL', 'TESS_EVALUATION', 'GEOMETRY', 'FRAGMENT',
        'COMPUTE'])
    {
        assert.equal(counter(GL['ATOMIC_COUNTER_BUFFER_REFERENCED_BY_'+stage+'_SHADER']),
            Number(stage === 'FRAGMENT'));
    }
    assert.equal(counter(size, 1), 0xcccccccc);
    assert.equal(counter(GL.BUFFER_SIZE), 0xcccccccc);
    const iface = I.ATOMIC_COUNTER_BUFFER;
    assert.equal(query('glGetProgramInterfaceiv', p, iface, I.ACTIVE_RESOURCES, out), 1);
    assert.equal(query('glGetProgramInterfaceiv', p, iface, I.MAX_NUM_ACTIVE_VARIABLES, out), 2);
    for (const { bytes } of contexts)
    {
        new Uint32Array(bytes.buffer, bytes.byteOffset+4600, 5).set([I.BUFFER_BINDING,
            I.BUFFER_DATA_SIZE, I.NUM_ACTIVE_VARIABLES, I.ACTIVE_VARIABLES,
            I.REFERENCED_BY_FRAGMENT_SHADER]);
        new Uint32Array(bytes.buffer, bytes.byteOffset+4700, 3).set([0, 1, 2]);
        bytes.set(new TextEncoder().encode('hits\0'), 4800);
    }
    for (const n of [4, 8])
    {
        assert.equal(query('glGetProgramResourceiv', p, iface, 0,
            5, 4600, n, out, out+4), Math.min(n, 6));
    }
    for (const key of [GL.UNIFORM_OFFSET, GL.UNIFORM_ARRAY_STRIDE, GL.UNIFORM_TYPE,
        GL.UNIFORM_BLOCK_INDEX, GL.UNIFORM_ATOMIC_COUNTER_BUFFER_INDEX])
    {
        query('glGetActiveUniformsiv', p, 3, 4700, key, out);
    }
    call('glGetUniformLocation', p, 4800);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.deepEqual(played.glGetActiveAtomicCounterBufferiv(p, 0,
        GL.ATOMIC_COUNTER_BUFFER_ACTIVE_ATOMIC_COUNTER_INDICES), [1, 2]);
    assert.equal(link('layout(binding=0,offset=4) uniform atomic_uint a;'
        + 'layout(binding=0,offset=4) uniform atomic_uint b;',
    'atomicCounterDecrement(a);color=tint*float(atomicCounter(b));'), 0);
    assert.equal(counter(size), 0xcccccccc);
    assert.equal(query('glGetProgramInterfaceiv', p, iface, I.ACTIVE_RESOURCES, out), 0);
    assert.equal(query('glGetProgramiv', p, GL.ACTIVE_ATOMIC_COUNTER_BUFFERS, out), 1);
    assert.equal(link('layout(binding=1) uniform atomic_uint bad;',
        'color=tint*float(atomicCounter(bad));'), 0);
    assert.equal(counter(size), 0xcccccccc);
    assert.equal(link('', 'color=tint;'), 1);
    assert.equal(query('glGetProgramiv', p, GL.ACTIVE_ATOMIC_COUNTER_BUFFERS, out), 0);
    assert.equal(counter(size), 0xcccccccc);
});

test('glGetProgramStageiv reflects linked subroutines on direct and worker paths', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const out = 0x3000;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    const p = call('glCreateProgram');
    const f = GL.FRAGMENT_SHADER;
    const shader = call('glCreateShader', f);
    const keys = [0x8de5, 0x8de6, 0x8e47, 0x8e48, 0x8e49];
    const get = (key, stage = f, id = p)=>query('glGetProgramStageiv', id, stage, key, out);
    const empty = [0, 0, 0, 0, 0];
    assert.deepEqual(keys.map(k=>get(k)), empty);
    for (const [id, stage, key] of [[0, f, keys[0]], [shader, f, keys[0]], [p, 0, keys[0]],
        [0, 0, keys[0]], [p, f, GL.LINK_STATUS]])
    {
        assert.equal(get(key, stage, id), 0xcccccccc);
    }
    call('glBegin', GL.POINTS);
    assert.equal(get(keys[0]), 0xcccccccc);
    call('glEnd');
    call('glAttachShader', p, shader);
    const compile = source=>{
        for (const { bytes } of contexts)
        {
            new DataView(bytes.buffer, bytes.byteOffset).setUint32(4096, 4200, true);
            bytes.set(new TextEncoder().encode('#version 430\nout vec4 c;\n'+source+'\0'), 4200);
        }
        call('glShaderSource', shader, 1, 4096, 0);
        call('glCompileShader', shader);
        assert.equal(query('glGetShaderiv', shader, GL.COMPILE_STATUS, out), 1);
    };
    const link = ()=>{
        call('glLinkProgram', p);
        return query('glGetProgramiv', p, GL.LINK_STATUS, out);
    };
    const source = `
        subroutine vec4 Shade(vec4 x);
        subroutine float Scale();
        subroutine(Shade) vec4 red(vec4 x) { return vec4(x.r, 0.0, 0.0, 1.0); }
        layout(index=5) subroutine(Shade) vec4 unused(vec4 x) { return x; }
        subroutine(Scale) float halfValue() { return 0.5; }
        subroutine uniform Shade shade;
        layout(location=3) subroutine uniform Scale scale;
        subroutine uniform Shade inactiveUniform;
        void main() { c = shade(vec4(1.0)) * scale(); }`;
    compile(source);
    assert.equal(link(), 1);
    const expected = [3, 2, 4, 10, 6];
    assert.deepEqual(keys.map(k=>get(k)), expected);
    for (const stage of [GL.VERTEX_SHADER, GL.GEOMETRY_SHADER, 0x8e87, 0x8e88, GL.COMPUTE_SHADER])
    {
        assert.deepEqual(keys.map(k=>get(k, stage)), empty);
    }
    for (const { call: ask, worker, fake } of contexts.slice(1))
    {
        ask('glUseProgram', p);
        ask('glBegin', GL.TRIANGLES);
        ask('glVertex2f', ...floats(-1, -1));
        ask('glVertex2f', ...floats(1, -1));
        ask('glVertex2f', ...floats(0, 1));
        ask('glEnd');
        ask('glUseProgram', 0);
        if (worker)
        {
            await ask('wglSwapBuffers', 0x900d);
        }
        else
        {
            ask('glFlush');
        }
        assert.equal(ask('glGetError'), GL.NO_ERROR);
        assert.deepEqual(fake.errors, []);
        assert.equal(fake.count('draw'), 1);
        const { code } = fake.of('createShaderModule')[0].descriptor;
        assert.match(code, /fg_c = \(.*ff?\d+_\w+\(.*\) \* .*ff?\d+_halfValue\(\)\);/);
    }
    assert.deepEqual(keys.map(k=>played.glGetProgramStageiv(p, f, k)[0]), expected);
    compile(source.replace('subroutine uniform Shade shade',
        'layout(location=3) subroutine uniform Shade shade'));
    assert.deepEqual(keys.map(k=>get(k)), expected);
    assert.equal(link(), 0);
    assert.deepEqual(keys.map(k=>get(k)), empty);
    compile('void main(){c=vec4(0.0);}');
    assert.equal(link(), 1);
    assert.deepEqual(keys.map(k=>get(k)), empty);
});

test('glGetSubroutineIndex resolves linked functions per stage on direct and worker paths',
    async t=>{
        let played;
        const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
        const out = 0x3000;
        const call = compareGuests(contexts, out, true);
        const query = compareGuests(contexts, out);
        const p = call('glCreateProgram');
        const v = GL.VERTEX_SHADER, f = GL.FRAGMENT_SHADER;
        const vs = call('glCreateShader', v), fs = call('glCreateShader', f);
        const index = (name, stage = f, id = p)=>{
            for (const { bytes } of contexts) bytes.set(new TextEncoder().encode(name+'\0'), 512);
            return call('glGetSubroutineIndex', id, stage, 512) >>> 0;
        };
        for (const [id, stage] of [[p, f], [0, f], [fs, f], [p, 0], [0, 0]])
        {
            assert.equal(index('first', stage, id), GL.INVALID_INDEX);
        }
        const compile = (shader, slot)=>{
            const source = `#version 430
            subroutine float Scale();
            subroutine(Scale) float first() { return 1.0; }
            layout(index=${slot}) subroutine(Scale) float reservedFn() { return 0.5; }
            subroutine(Scale) float lastFn() { return 0.0; }
            subroutine uniform Scale scale;
            ${shader === fs ? 'out vec4 c;' : ''}
            void main(){ ${shader === fs ? 'c' : 'gl_Position'} = vec4(scale()); }`;
            for (const { bytes } of contexts)
            {
                new DataView(bytes.buffer, bytes.byteOffset).setUint32(4096, 4200, true);
                bytes.set(new TextEncoder().encode(source+'\0'), 4200);
            }
            call('glShaderSource', shader, 1, 4096, 0);
            call('glCompileShader', shader);
            assert.equal(query('glGetShaderiv', shader, GL.COMPILE_STATUS, out), 1);
        };
        const link = ()=>{
            call('glLinkProgram', p);
            return query('glGetProgramiv', p, GL.LINK_STATUS, out);
        };
        compile(fs, 0);
        call('glAttachShader', p, fs);
        assert.equal(link(), 1);
        assert.equal(index('first', v), GL.INVALID_INDEX);
        compile(vs, 255);
        call('glAttachShader', p, vs);
        assert.equal(link(), 1);
        const names = ['first', 'reservedFn', 'lastFn'];
        assert.deepEqual(names.map(name=>index(name)), [1, 0, 2]);
        assert.deepEqual(names.map(name=>index(name, v)), [0, 255, 1]);
        for (const name of ['', 'First', 'first[0]', 'Scale', 'scale', 'main'])
        {
            assert.equal(index(name), GL.INVALID_INDEX);
        }
        assert.equal(index('first', GL.COMPUTE_SHADER), GL.INVALID_INDEX);
        call('glBegin', GL.POINTS);
        assert.equal(index('first'), GL.INVALID_INDEX);
        call('glEnd');
        for (const lib of contexts.filter(
            one=>one.worker)) await lib.call('wglSwapBuffers', 0x900d);
        assert.deepEqual(names.map(name=>played.glGetSubroutineIndex(p, f, name)), [1, 0, 2]);
        compile(fs, 1);
        assert.equal(index('first'), 1);
        assert.equal(link(), 1);
        assert.equal(index('first'), 0);
        compile(fs, 256);
        assert.equal(link(), 0);
        assert.equal(index('first'), GL.INVALID_INDEX);
    });

test('active subroutine names use function indices and uniform order on direct and worker paths',
    async t=>{
        let played;
        const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
        const out = 0x3000;
        const call = compareGuests(contexts, out, true);
        const query = compareGuests(contexts, out);
        const p = call('glCreateProgram');
        const f = GL.FRAGMENT_SHADER;
        const fs = call('glCreateShader', f);
        const fn = 'glGetActiveSubroutineName', uniform = 'glGetActiveSubroutineUniformName';
        const read = (method, index, size = 64, stage = f, id = p)=>{
            const n = query(method, id, stage, index, size, out, out+4);
            const bytes = contexts[0].bytes;
            if (n === 0xcccccccc)
            {
                return null;
            }
            assert.equal(bytes[out+4+n], size > 0 ? 0 : 0xcc);
            return utf8.decode(bytes.subarray(out+4, out+4+n));
        };
        for (const method of [fn, uniform])
        {
            for (const [stage, id] of [[f, p], [f, fs], [f, 0], [0, p], [0, 0]])
            {
                assert.equal(read(method, 0, 64, stage, id), null);
            }
        }
        const compile = slot=>{
            const source = `#version 430
            subroutine float Scale();
            layout(index=${slot}) subroutine(Scale) float fixedFn() { return 1.0; }
            subroutine(Scale) float autoFn() { return 0.5; }
            layout(location=7) subroutine uniform Scale first;
            subroutine uniform Scale inactiveSlot;
            subroutine uniform Scale second;
            out vec4 c;
            void main(){ c = vec4(first(), second(), 0.0, 1.0); }`;
            for (const { bytes } of contexts)
            {
                new DataView(bytes.buffer, bytes.byteOffset).setUint32(4096, 4200, true);
                bytes.set(new TextEncoder().encode(source+'\0'), 4200);
            }
            call('glShaderSource', fs, 1, 4096, 0);
            call('glCompileShader', fs);
            assert.equal(query('glGetShaderiv', fs, GL.COMPILE_STATUS, out), 1);
        };
        compile(5);
        call('glAttachShader', p, fs);
        call('glLinkProgram', p);
        assert.equal(query('glGetProgramiv', p, GL.LINK_STATUS, out), 1);
        assert.deepEqual([0, 1, 5].map(i=>read(fn, i)), ['autoFn', null, 'fixedFn']);
        assert.deepEqual([0, 1, 2, 7].map(i=>read(uniform, i)), ['first', 'second', null, null]);
        for (const method of [fn, uniform])
        {
            assert.equal(read(method, -1), null);
            assert.equal(read(method, 0, 64, GL.VERTEX_SHADER), null);
            assert.equal(read(method, 0, 64, GL.COMPUTE_SHADER), null);
            assert.equal(read(method, 0, 0), '');
            assert.equal(read(method, 0, 1), '');
            assert.equal(read(method, 0, 4), method === fn ? 'aut' : 'fir');
            call('glBegin', GL.POINTS);
            assert.equal(read(method, 0), null);
            call('glEnd');
        }
        for (const lib of contexts.filter(
            one=>one.worker)) await lib.call('wglSwapBuffers', 0x900d);
        assert.equal(played.glGetActiveSubroutineName(p, f, 5), 'fixedFn');
        assert.equal(played.glGetActiveSubroutineUniformName(p, f, 1), 'second');
        compile(0);
        assert.equal(read(fn, 5), 'fixedFn');
        call('glLinkProgram', p);
        assert.equal(read(fn, 0), 'fixedFn');
        assert.equal(read(fn, 5), null);
        compile(256);
        call('glLinkProgram', p);
        assert.equal(query('glGetProgramiv', p, GL.LINK_STATUS, out), 0);
        assert.equal(read(fn, 0), null);
        assert.equal(read(uniform, 0), null);
    });

test('glGetActiveSubroutineUniformiv reports compatible indices on direct and worker paths',
    async t=>{
        let played;
        const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
        const out = 0x3000;
        const call = compareGuests(contexts, out, true);
        const query = compareGuests(contexts, out);
        const p = call('glCreateProgram');
        const f = GL.FRAGMENT_SHADER;
        const fs = call('glCreateShader', f);
        const count = 0x8e4a, indices = 0x8e4b, size = 0x8a38, length = 0x8a39;
        const read = (index, key, stage = f, id = p)=>
            query('glGetActiveSubroutineUniformiv', id, stage, index, key, out);
        const untouched = 0xcccccccc;
        for (const [stage, id] of [[f, p], [f, fs], [f, 0], [0, p], [0, 0]])
        {
            assert.equal(read(0, count, stage, id), untouched);
        }
        call('glAttachShader', p, fs);
        const compile = slot=>{
            const source = `#version 430
            subroutine float Scale();
            subroutine float Bias();
            layout(index=${slot}) subroutine(Scale) float fixedFn() { return 1.0; }
            subroutine(Bias) float otherFn() { return 0.25; }
            subroutine(Scale) float autoFn() { return 0.5; }
            layout(location=7) subroutine uniform Scale factor;
            subroutine uniform Scale inactiveSlot;
            subroutine uniform Bias bias;
            out vec4 c;
            void main(){ c = vec4(factor(), bias(), 0.0, 1.0); }`;
            for (const { bytes } of contexts)
            {
                new DataView(bytes.buffer, bytes.byteOffset).setUint32(4096, 4200, true);
                bytes.set(new TextEncoder().encode(source+'\0'), 4200);
            }
            call('glShaderSource', fs, 1, 4096, 0);
            call('glCompileShader', fs);
            assert.equal(query('glGetShaderiv', fs, GL.COMPILE_STATUS, out), 1);
        };
        compile(5);
        call('glLinkProgram', p);
        assert.equal(query('glGetProgramiv', p, GL.LINK_STATUS, out), 1);
        assert.deepEqual([count, size, length, indices].map(k=>read(0, k)), [2, 1, 7, 5]);
        const { bytes } = contexts[0];
        const words = new DataView(bytes.buffer, bytes.byteOffset + out);
        assert.equal(words.getUint32(4, true), 1);
        assert.equal(words.getUint32(8, true), untouched);
        assert.deepEqual([count, size, length, indices].map(k=>read(1, k)), [1, 1, 5, 0]);
        for (const i of [2, 7, -1]) assert.equal(read(i, count), untouched);
        assert.equal(read(0, 0), untouched);
        assert.equal(read(2, 0), untouched);
        assert.equal(read(0, size, GL.VERTEX_SHADER), untouched);
        assert.equal(read(0, size, GL.COMPUTE_SHADER), untouched);
        call('glBegin', GL.POINTS);
        assert.equal(read(0, count), untouched);
        call('glEnd');
        for (const lib of contexts.filter(
            one=>one.worker)) await lib.call('wglSwapBuffers', 0x900d);
        assert.deepEqual(played.glGetActiveSubroutineUniformiv(p, f, 0, indices), [5, 1]);
        compile(0);
        assert.equal(read(0, indices), 5);
        call('glLinkProgram', p);
        assert.equal(read(0, indices), 0);
        assert.equal(read(1, indices), 1);
        compile(256);
        call('glLinkProgram', p);
        assert.equal(query('glGetProgramiv', p, GL.LINK_STATUS, out), 0);
        assert.equal(read(0, indices), untouched);
    });

test('glGetSubroutineUniformLocation resolves active linked uniforms on direct and worker paths',
    async t=>{
        let played;
        const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
        const out = 0x3000;
        const call = compareGuests(contexts, out, true);
        const query = compareGuests(contexts, out);
        const p = call('glCreateProgram');
        const v = GL.VERTEX_SHADER, f = GL.FRAGMENT_SHADER;
        const vs = call('glCreateShader', v), fs = call('glCreateShader', f);
        const location = (name, stage = f, id = p)=>{
            for (const { bytes } of contexts) bytes.set(new TextEncoder().encode(name+'\0'), 512);
            return call('glGetSubroutineUniformLocation', id, stage, 512);
        };
        for (const [id, stage] of [[p, f], [0, f], [fs, f], [p, 0], [0, 0]])
        {
            assert.equal(location('first', stage, id), -1);
        }
        const compile = (shader, slot)=>{
            const source = `#version 430
            subroutine float Scale();
            subroutine(Scale) float scaleFn() { return 1.0; }
            subroutine uniform Scale first;
            layout(location=1) subroutine uniform Scale unused;
            layout(location=${slot}) subroutine uniform Scale fixedSlot;
            subroutine uniform Scale lastSlot;
            ${shader === fs ? 'out vec4 c;' : ''}
            void main(){ ${shader === fs ? 'c' : 'gl_Position'} =
                vec4(first(), fixedSlot(), lastSlot(), 1.0); }`;
            for (const { bytes } of contexts)
            {
                new DataView(bytes.buffer, bytes.byteOffset).setUint32(4096, 4200, true);
                bytes.set(new TextEncoder().encode(source+'\0'), 4200);
            }
            call('glShaderSource', shader, 1, 4096, 0);
            call('glCompileShader', shader);
            assert.equal(query('glGetShaderiv', shader, GL.COMPILE_STATUS, out), 1);
        };
        const link = ()=>{
            call('glLinkProgram', p);
            return query('glGetProgramiv', p, GL.LINK_STATUS, out);
        };
        compile(fs, 0);
        call('glAttachShader', p, fs);
        assert.equal(link(), 1);
        assert.equal(location('first', v), -1);
        compile(vs, 1023);
        call('glAttachShader', p, vs);
        assert.equal(link(), 1);
        const names = ['first', 'fixedSlot', 'lastSlot'];
        assert.deepEqual(names.map(name=>location(name)), [1, 0, 2]);
        assert.deepEqual(names.map(name=>location(name, v)), [0, 1023, 1]);
        for (const name of ['', 'First', 'first[0]', 'unused', 'Scale', 'scaleFn', 'main'])
        {
            assert.equal(location(name), -1);
        }
        assert.equal(location('first', GL.COMPUTE_SHADER), -1);
        call('glBegin', GL.POINTS);
        assert.equal(location('first'), -1);
        call('glEnd');
        for (const lib of contexts.filter(
            one=>one.worker)) await lib.call('wglSwapBuffers', 0x900d);
        assert.deepEqual(names.map(name=>played.glGetSubroutineUniformLocation(p, v, name)),
            [0, 1023, 1]);
        compile(fs, 1);
        assert.equal(location('first'), 1);
        assert.equal(link(), 1);
        assert.equal(location('first'), 0);
        compile(fs, 1024);
        assert.equal(link(), 0);
        assert.equal(location('first'), -1);
    });

test('clear list methods preserve colour and double depth across named clears on both paths',
    async t=>{
        const contexts = [];
        const guests = await libraries(t, undefined, [], { onContext(gl){ contexts.push(gl); } });
        const depth = 0.5 + 2**-35;
        for (const { call, bytes } of guests)
        {
            call('glClearColor', ...floats(0.125, 0.25, 0.5, 1));
            call('glClearDepth', ...doubles(depth));
            call('glGetDoublev', GL.DEPTH_CLEAR_VALUE, 512);
            assert.equal(new DataView(bytes.buffer, bytes.byteOffset).getFloat64(512, true), depth);
            call('glCreateFramebuffers', 1, 544);
            call('glBindFramebuffer', GL.DRAW_FRAMEBUFFER, 1);
            new Float32Array(bytes.buffer, bytes.byteOffset+704, 4).set([0.75, 0, 1, 1]);
            call('glClearNamedFramebufferfv', 0, GL.DEPTH, 0, 704);
            call('glClearNamedFramebufferfv', 0, GL.COLOR, 0, 704);
            assert.equal(call('glGetError'), GL.NO_ERROR);
        }
        await guests[2].call('wglSwapBuffers', 0x900d);
        assert.equal(contexts.length, 3);
        const listedDepth = 0.25 + 2**-38;
        const stream = new Uint8Array(new Uint32Array([
            ...record('glClearColor', ...floats(-1, 0.25, 2, 0.5)),
            ...record('glClearDepth', ...doubles(listedDepth)),
        ]).buffer);
        for (const gl of contexts)
        {
            const check = (colour, z)=>{
                assert.deepEqual([...gl.glGetFloatv(GL.COLOR_CLEAR_VALUE)], colour);
                assert.equal(gl.glGetFloatv(GL.DEPTH_CLEAR_VALUE)[0], z);
                assert.equal(gl.glGetIntegerv(GL.FRAMEBUFFER_BINDING)[0], 1);
                assert.equal(gl.glGetError(), GL.NO_ERROR);
            };
            check([0.125, 0.25, 0.5, 1], depth);
            assert.equal(GL_COMMANDS.runCommands(gl, stream, [], assert.fail), 2);
            check([-1, 0.25, 2, 0.5], listedDepth);
            gl.glPushAttrib(GL.DEPTH_BUFFER_BIT | GL.COLOR_BUFFER_BIT);
            gl.glClearColorv(new Float32Array([1, 0, 0, 1, 99]));
            gl.glClearDepthv(new Float64Array([-2, 99]));
            check([1, 0, 0, 1], 0);
            gl.glPopAttrib();
            check([-1, 0.25, 2, 0.5], listedDepth);
        }
    });

test('glUniformSubroutinesuiv selects functions for mat2x3 draws on direct and worker paths',
    async t=>{
        let played;
        const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
        const out = 0x3000, f = GL.FRAGMENT_SHADER, untouched = 0xcccccccc;
        const call = compareGuests(contexts, out, true);
        const query = compareGuests(contexts, out);
        const read =
            (location, stage = f)=>query('glGetUniformSubroutineuiv', stage, location, out);
        const choose = (indices, stage = f)=>{
            for (const { bytes } of contexts)
            {
                new Uint32Array(bytes.buffer, bytes.byteOffset+6000, indices.length).set(indices);
            }
            call('glUniformSubroutinesuiv', stage, indices.length, 6000);
        };
        const source = `#version 430
        uniform mat2x3 skew;
        out vec4 c;
        subroutine vec3 Shade(vec3 x);
        subroutine float Scale();
        layout(index=5) subroutine(Shade) vec3 plain(vec3 x) { return x; }
        subroutine(Shade) vec3 reverseColor(vec3 x) { return x.zyx; }
        subroutine(Scale) float halfValue() { return 0.5; }
        subroutine uniform Shade shade;
        layout(location=3) subroutine uniform Scale scale;
        void main(){ c = vec4(shade(skew * vec2(1.0)) * scale(), 1.0); }`;
        for (const { bytes } of contexts)
        {
            new DataView(bytes.buffer, bytes.byteOffset).setUint32(4096, 4200, true);
            bytes.set(new TextEncoder().encode(source+'\0'), 4200);
            bytes.set(new TextEncoder().encode('skew\0'), 5100);
            new Float32Array(bytes.buffer, bytes.byteOffset+5200, 6).set([1, 2, 3, 4, 5, 6]);
        }
        const p = call('glCreateShaderProgramv', f, 1, 4096);
        assert.equal(query('glGetProgramiv', p, GL.LINK_STATUS, out), 1);
        choose([]);
        assert.equal(read(0), untouched);
        call('glUseProgram', p);
        const loc = call('glGetUniformLocation', p, 5100);
        call('glUniformMatrix2x3fv', loc, 1, 1, 5200);
        query('glGetUniformfv', p, loc, out);
        const { bytes } = contexts[0];
        assert.deepEqual([...new Float32Array(bytes.buffer, bytes.byteOffset+out, 6)],
            [1, 3, 5, 2, 4, 6]);
        const choices = ()=>[0, 1, 2, 3].map(i=>read(i));
        assert.deepEqual(choices(), [5, 0, 0, 1]);
        for (const stage of [0, GL.VERTEX_SHADER, GL.COMPUTE_SHADER])
        {
            choose([], stage);
            assert.equal(read(0, stage), untouched);
        }
        for (const i of [-1, 4]) assert.equal(read(i), untouched);
        const draw = ()=>{
            for (const { call: ask } of contexts.slice(1))
            {
                ask('glBegin', GL.TRIANGLES);
                ask('glVertex2f', ...floats(-1, -1));
                ask('glVertex2f', ...floats(1, -1));
                ask('glVertex2f', ...floats(0, 1));
                ask('glEnd');
                assert.equal(ask('glGetError'), GL.NO_ERROR);
            }
        };
        draw();
        choose([0, 5, 0, 1]);
        for (const invalid of [[5, 0, 0], [5, 256, 0, 1], [1, 0, 0, 1], [5, 0, 0, 0]])
        {
            choose(invalid);
            assert.deepEqual(choices(), [0, 5, 0, 1]);
        }
        call('glBegin', GL.POINTS);
        choose([5, 0, 0, 1]);
        assert.equal(read(0), untouched);
        call('glEnd');
        draw();
        // Revisit both shaders, including a different choice in an unused location.
        choose([5, 5, 0, 1]);
        draw();
        choose([0, 5, 0, 1]);
        draw();
        for (const { call: ask, worker, fake } of contexts.slice(1))
        {
            if (worker)
            {
                await ask('wglSwapBuffers', 0x900d);
            }
            else
            {
                ask('glFlush');
            }
            assert.deepEqual(fake.errors, []);
            assert.equal(fake.count('draw'), 4);
            // What each calls of its two functions, both of which it has.
            const codes = fake.of('createShaderModule').map(e=>e.descriptor.code);
            const called = codes.map(code=>/fn fmain\(\) \{[^}]*/.exec(code)?.[0] ?? '');
            assert.equal(called.length, 2);
            assert.match(called[0], /ff\d+_plain\(/);
            assert.match(called[1], /ff\d+_reverseColor\(/);
            assert.match(codes[1], /u_skew: mat2x3f/);
        }
        assert.deepEqual(played.glGetUniformSubroutineuiv(f, 1), [5]);
        call('glUseProgram', p);
        assert.deepEqual(choices(), [5, 0, 0, 1]);
        call('glUseProgram', 0);
        const pipeline = query('glGenProgramPipelines', 1, out);
        call('glUseProgramStages', pipeline, 2, p);
        call('glBindProgramPipeline', pipeline);
        choose([0, 5, 0, 1]);
        assert.deepEqual(choices(), [0, 5, 0, 1]);
        call('glBindProgramPipeline', pipeline);
        assert.deepEqual(choices(), [5, 0, 0, 1]);
    });

function scalarUniformProgram(contexts, source){
    const out = 0x3000;
    const call = compareGuests(contexts, out, true);
    const query = compareGuests(contexts, out);
    for (const { bytes } of contexts)
    {
        new DataView(bytes.buffer, bytes.byteOffset).setUint32(4096, 4200, true);
        bytes.set(new TextEncoder().encode('#version 430\n'+source+'\0'), 4200);
    }
    const p = call('glCreateShaderProgramv', GL.FRAGMENT_SHADER, 1, 4096);
    assert.equal(query('glGetProgramiv', p, GL.LINK_STATUS, out), 1);
    const location = name=>{
        for (const { bytes } of contexts) bytes.set(new TextEncoder().encode(name+'\0'), 5100);
        const loc = call('glGetUniformLocation', p, 5100);
        assert.ok(loc >= 0);
        return loc;
    };
    return { p, call, query, location, out };
}

test('typed vertex and fragment uniform limits match JS on direct and worker GL', async t=>{
    const contexts = [];
    const guests = await libraries(t, undefined, [], { onContext(gl){ contexts.push(gl); } });
    const out = 0x3000;
    const query = compareGuests(guests, out);
    const limits = [
        [GL.MAX_VERTEX_UNIFORM_COMPONENTS, 1024], [GL.MAX_FRAGMENT_UNIFORM_COMPONENTS, 1024],
        [GL.MAX_VERTEX_UNIFORM_VECTORS, 256], [GL.MAX_FRAGMENT_UNIFORM_VECTORS, 256],
        [GL.MAX_VERTEX_UNIFORM_BLOCKS, 10], [GL.MAX_FRAGMENT_UNIFORM_BLOCKS, 10],
        [GL.MAX_COMBINED_UNIFORM_BLOCKS, 20], [GL.MAX_UNIFORM_BLOCK_SIZE, 16384],
        [GL.MAX_COMBINED_VERTEX_UNIFORM_COMPONENTS, 41984],
        [GL.MAX_COMBINED_FRAGMENT_UNIFORM_COMPONENTS, 41984],
    ];
    for (const [key, value] of limits)
    {
        assert.equal(query('glGetIntegerv', key, out), value);
        assert.equal(query('glGetFloatv', key, out), floats(value)[0]);
        assert.equal(query('glGetBooleanv', key, out), 0xcccccc01);
    }
    await guests[2].call('wglSwapBuffers', 0x900d);
    assert.equal(contexts.length, 3);
    for (const gl of contexts)
    {
        const saved = gl.getTyped(GL.MAX_VERTEX_UNIFORM_COMPONENTS, 'int');
        assert.deepEqual(gl.getTyped(GL.MAX_VERTEX_UNIFORM_VECTORS, 'float'), [256]);
        assert.deepEqual(gl.getTyped(GL.MAX_FRAGMENT_UNIFORM_BLOCKS, 'bool'), [1]);
        assert.deepEqual(gl.getTyped(GL.PROGRAM_BINARY_FORMATS, 'int'), []);
        assert.equal(gl.glGetError(), GL.NO_ERROR);
        assert.equal(gl.getTyped(0xdead, 'int'), null);
        assert.equal(gl.glGetError(), GL.INVALID_ENUM);
        assert.deepEqual(saved, [1024], 'later queries must not overwrite an earlier answer');
    }
});

test('glUniform1ui preserves unsigned words and converts bool on direct and worker paths',
    async t=>{
        const contexts = await libraries(t);
        const { p, call, query, location, out } = scalarUniformProgram(contexts, `
        uniform uint key;
        uniform bool enabled;
        out vec4 c;
        void main(){ c = enabled ? vec4(float(key)) : vec4(0.0); }`);
        const key = location('key'), enabled = location('enabled');
        const read = loc=>query('glGetUniformuiv', p, loc, out);
        call('glUniform1ui', key, 7);
        assert.equal(read(key), 0);
        call('glUseProgram', p);
        for (const word of [0x80000001, 0xffffffff, 0])
        {
            call('glUniform1ui', key, word);
            call('glUniform1ui', enabled, word);
            call('glUniform1i', key, -2);
            call('glUniform1ui', -1, 42);
            assert.equal(read(key), word);
            assert.equal(read(enabled), Number(word !== 0));
            query('glGetUniformfv', p, key, out);
        }
    });

test('glUniform1d keeps scalar double reflection and JS precision through direct and worker'
    + ' draws',
async t=>{
    const contexts = await libraries(t);
    const { p, call, query, location, out } = scalarUniformProgram(contexts, `
        uniform double scale[2];
        uniform uint key;
        out vec4 c;
        void main(){ c = vec4(float(scale[0]), float(scale[1]), float(key), 1.0); }`);
    const a = location('scale'), b = location('scale[1]'), key = location('key');
    const { bytes } = contexts[0];
    const data = new DataView(bytes.buffer, bytes.byteOffset);
    const read = loc=>{
        query('glGetUniformdv', p, loc, out);
        return data.getFloat64(out, true);
    };
    query('glGetActiveUniform', p, 0, 32, out, out+4, out+8, out+12);
    assert.equal(data.getUint32(out+8, true), GL.DOUBLE);
    call('glProgramUniform1d', p, a, ...doubles(1/3));
    assert.equal(read(a), Math.fround(1/3));
    call('glUseProgram', p);
    call('glUniform1ui', key, 0xfedcba98);
    call('glUniform1d', key, ...doubles(2));
    assert.equal(query('glGetUniformuiv', p, key, out), 0xfedcba98);
    call('glUniform1d', b, ...doubles(-1/7));
    call('glUniform1ui', b, 5);
    call('glUniform1f', b, ...floats(9));
    call('glUniform1d', -1, ...doubles(10));
    assert.equal(read(b), Math.fround(-1/7));
    assert.equal(query('glGetnUniformdv', p, b, 7, out), 0xcccccccc);
    for (const { bytes: bytesHere } of contexts)
    {
        new Float64Array(bytesHere.buffer, bytesHere.byteOffset+5200, 2).set([0.625, -0.375]);
    }
    call('glProgramUniform1dv', p, a, 2, 5200);
    assert.equal(read(a), 0.625);
    assert.equal(read(b), -0.375);
    call('glUniform1dv', b, 2, 5200);
    assert.equal(read(b), 0.625);
    call('glUniform1d', b, ...doubles(-0.375));
    assert.equal(read(b), -0.375);
    for (const { call: ask, worker, fake } of contexts.slice(1))
    {
        ask('glBegin', GL.TRIANGLES);
        ask('glVertex2f', ...floats(-1, -1));
        ask('glVertex2f', ...floats(1, -1));
        ask('glVertex2f', ...floats(0, 1));
        ask('glEnd');
        if (worker)
        {
            await ask('wglSwapBuffers', 0x900d);
        }
        else
        {
            ask('glFlush');
        }
        assert.equal(ask('glGetError'), GL.NO_ERROR);
        assert.deepEqual(fake.errors, []);
        assert.equal(fake.count('draw'), 1);
        assert.match(fake.of('createShaderModule')[0].descriptor.code, /u_key: vec4u/);
        const words = fake.of('writeBuffer').flatMap(({ bytes: dataHere })=>
            [...new Uint32Array(dataHere.buffer, dataHere.byteOffset, dataHere.byteLength/4)]);
        for (const word of [...floats(0.625, -0.375),
            0xfedcba98]) assert.ok(words.includes(word));
    }
});

test('shader storage block bindings and variables match JS on direct and worker GL', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    const { p, call, query, out } = scalarUniformProgram(contexts, `
        layout(std430, binding=2) readonly buffer Tint { float weights[2]; vec4 color; } src[2];
        layout(std140) buffer Extra { vec4 bias; };
        out vec4 c;
        void main(){ c=src[1].color*src[0].weights[1]+bias; }`);
    const blocks = I.SHADER_STORAGE_BLOCK, vars = I.BUFFER_VARIABLE;
    const info = (iface, key)=>query('glGetProgramInterfaceiv', p, iface, key, out);
    assert.equal(info(blocks, I.ACTIVE_RESOURCES), 3);
    assert.equal(info(blocks, I.MAX_NUM_ACTIVE_VARIABLES), 2);
    assert.equal(info(vars, I.ACTIVE_RESOURCES), 3);
    assert.equal(info(I.UNIFORM, I.ACTIVE_RESOURCES), 0);
    const properties = (iface, index, props)=>{
        for (const { bytes } of contexts)
            new Uint32Array(bytes.buffer, bytes.byteOffset+4600, props.length).set(props);
        return query('glGetProgramResourceiv', p, iface, index, props.length, 4600, 16, 0, out);
    };
    for (const [iface, names] of [[blocks, ['Tint[0]', 'Tint[1]', 'Extra']],
        [vars, ['Tint.weights', 'Tint.color', 'bias']]])
    {
        for (const [index, name] of names.entries())
        {
            for (const { bytes } of contexts) bytes.set(new TextEncoder().encode(name+'\0'), 5100);
            assert.equal(call('glGetProgramResourceIndex', p, iface, 5100), index);
            query('glGetProgramResourceName', p, iface, index, 64, out, out+4);
            properties(iface, index, iface === blocks
                ? [I.BUFFER_BINDING, I.BUFFER_DATA_SIZE, I.NUM_ACTIVE_VARIABLES, I.ACTIVE_VARIABLES]
                : [I.TYPE, I.ARRAY_SIZE, I.BLOCK_INDEX, I.OFFSET, I.ARRAY_STRIDE,
                    I.TOP_LEVEL_ARRAY_SIZE, I.TOP_LEVEL_ARRAY_STRIDE,
                    I.REFERENCED_BY_FRAGMENT_SHADER]);
        }
    }
    const binding = i=>properties(blocks, i, [I.BUFFER_BINDING]);
    assert.equal(binding(1), 3);
    call('glShaderStorageBlockBinding', p, 1, 7);
    call('glShaderStorageBlockBinding', p, 1, 8);
    call('glShaderStorageBlockBinding', p, 3, 0);
    call('glShaderStorageBlockBinding', 0, 0, 1);
    call('glShaderStorageBlockBinding', call('glCreateProgram'), 0, 1);
    call('glShaderStorageBlockBinding', call('glCreateShader', GL.VERTEX_SHADER), 0, 1);
    assert.equal(binding(1), 7);
    assert.equal(binding(0), 2);
    await contexts[2].call('wglSwapBuffers', 0x900d);
    assert.deepEqual(played.glGetProgramResourceiv(p, blocks, 1, [I.BUFFER_BINDING], 1), [7]);
});

test('shader storage block rebinding changes indirect draw inputs without recompiling', async t=>{
    const contexts = await libraries(t);
    const { p } = scalarUniformProgram(contexts, `
        layout(std430) readonly buffer Colors { vec4 colors[2]; };
        out vec4 c;
        void main(){ c=colors[1]; }`);
    for (const { call, bytes, fake, worker } of contexts.slice(1))
    {
        const target = GL.SHADER_STORAGE_BUFFER;
        const data = new Float32Array(bytes.buffer, bytes.byteOffset+1024, 72);
        data.set([1, 2, 3, 4], 4);
        data.set([5, 6, 7, 8], 68);
        new Uint32Array(bytes.buffer, bytes.byteOffset+2048, 4).set([3, 1, 0, 0]);
        call('glUseProgram', p);
        call('glBindBuffer', target, 1);
        call('glBufferData', target, data.byteLength, 1024, GL.STATIC_DRAW);
        call('glBindBufferBase', target, 0, 1);
        call('glBindBufferRange', target, 5, 1, 256, 32);
        call('glBindBufferRange', target, 6, 1, 256, 16);
        const colors = [];
        for (const point of [0, 5, 6, 7])
        {
            call('glShaderStorageBlockBinding', p, 0, point);
            call('glMultiDrawArraysIndirect', GL.TRIANGLES, 2048, 1, 0);
            if (worker)
            {
                await call('wglSwapBuffers', 0x900d);
            }
            else
            {
                call('glFlush');
            }
            assert.equal(call('glGetError'), GL.NO_ERROR);
            assert.equal(fake.count('draw'), colors.length+1);
            const { code } = fake.of('createShaderModule')[0].descriptor;
            assert.match(code, /struct Draw\{s0:array<vec4u,2>,/);
            const upload = fake.of('writeBuffer').at(-1).bytes;
            colors.push([...new Float32Array(upload.buffer, upload.byteOffset+16, 4)]);
        }
        assert.deepEqual(fake.errors, []);
        assert.equal(fake.count('createShaderModule'), 1);
        assert.deepEqual(colors, [[1, 2, 3, 4], [5, 6, 7, 8], [0, 0, 0, 0], [0, 0, 0, 0]]);
    }
});

test('named 3D uploads update a different two-layer array without rebinding',
    async t=>{
        const target = 0x8c1a, input = 0x2000, out = 0x3000;
        for (const { call, bytes } of await libraries(t))
        {
            call('glCreateTextures', target, 2, 512);
            const view = new DataView(bytes.buffer, bytes.byteOffset);
            const a = view.getUint32(512, true), b = view.getUint32(516, true);
            assert.ok(a && b && a !== b);
            call('glBindTexture', target, b);
            for (const id of [a, b])
                call('glTextureStorage3D', id, 1, GL.RGBA8, 3, 1, 2);
            const src = Uint8Array.from({ length: 24 }, (_, i)=>13+i);
            const other = new Uint8Array(24).fill(91);
            bytes.set(other, input);
            call('glTexSubImage3D', target, 0, 0, 0, 0, 3, 1, 2, GL.RGBA, GL.UNSIGNED_BYTE, input);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            bytes.set(src, input);
            call('glTextureSubImage3D', a, 0, 0, 0, 0, 3, 1, 2, GL.RGBA, GL.UNSIGNED_BYTE, input);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            for (const [name, id, expected] of [['glGetTextureImage', a, src],
                ['glGetnTexImage', target, other]])
            {
                bytes.fill(0xcc, out-1, out+25);
                await call(name, id, 0, GL.RGBA, GL.UNSIGNED_BYTE, 24, out);
                assert.equal(call('glGetError'), GL.NO_ERROR);
                assert.deepEqual([...bytes.slice(out-1, out+25)], [0xcc, ...expected, 0xcc]);
            }
        }
    });

function computeHandles({ call, bytes }){
    const words = new Int32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength/4);
    const query = (name, id, key, count = 1)=>{
        words.fill(-1, 768, 768+count);
        call(name, id, key, 3072);
        return [...words.slice(768, 768+count)];
    };
    const source = (shader, text)=>{
        words[1024] = 8192;
        bytes.set(new TextEncoder().encode(text+'\0'), 8192);
        call('glShaderSource', shader, 1, 4096, 0);
        call('glCompileShader', shader);
    };
    const compile = (text, type = GL.COMPUTE_SHADER)=>{
        const id = call('glCreateShader', type);
        assert.ok(id);
        source(id, text);
        return id;
    };
    const link = (...shaders)=>{
        const id = call('glCreateProgram');
        for (const shader of shaders) call('glAttachShader', id, shader);
        call('glLinkProgram', id);
        return id;
    };
    return { words, query, compile, link, source };
}
const computeGLSL = '#version 430\nlayout(local_size_x=8,local_size_y=2) in;\n'
    +'shared float cache[16]; uniform float scale;\n'
    +'void main(){cache[gl_LocalInvocationIndex]=scale*float(gl_GlobalInvocationID.x);'
    +'barrier(); memoryBarrierShared();}';

test('compute dispatch links a real stage and follows JS validation before launch', async t=>{
    for (const client of await libraries(t))
    {
        const { call } = client;
        const { query, compile, link, source } = computeHandles(client);
        const err = code=>assert.equal(call('glGetError'), code);
        const status = id=>query('glGetProgramiv', id, GL.LINK_STATUS)[0];
        const cs = compile(computeGLSL);
        assert.deepEqual(query('glGetShaderiv', cs, GL.COMPILE_STATUS), [1]);
        const p = link(cs);
        assert.equal(status(p), 1);
        assert.deepEqual(query('glGetProgramiv', p, GL.COMPUTE_WORK_GROUP_SIZE, 3), [8, 2, 1]);
        assert.equal(status(link(cs, compile('#version 430\nvoid main(){}', GL.VERTEX_SHADER))), 0);
        assert.equal(status(link(compile('#version 430\nvoid main(){}'))), 0);
        assert.equal(
            status(link(
                compile('#version 430\nlayout(local_size_x=64,local_size_y=8) in; void'
                    + ' main(){}'))), 0);
        source(cs, '#version 430\nlayout(local_size_z=65) in; void main(){}');
        assert.deepEqual(query('glGetShaderiv', cs, GL.COMPILE_STATUS), [0]);
        err(0);
        call('glDispatchCompute', 1, 1, 1);err(GL.INVALID_OPERATION);
        call('glDispatchComputeIndirect', -4);err(GL.INVALID_VALUE);
        call('glUseProgram', p);
        call('glDispatchCompute', 0, 1, 1);err(0);
        call('glDispatchCompute', 0, 1, 65536);err(GL.INVALID_VALUE);
        call('glDispatchComputeIndirect', 0);err(GL.INVALID_OPERATION);
        call('glDispatchComputeIndirect', 2);err(GL.INVALID_VALUE);
        call('glDeleteShader', cs);
        call('glDeleteProgram', p);
        call('glUseProgram', 0);err(0);
    }
});

test('compute dispatch preserves byte boundaries without downloading a newer SSBO', async t=>{
    const clients = await libraries(t);
    t.mock.method(globalThis, 'fetch', async path=>{
        assert.equal(path, '/rust-status');
        return new Response();
    });
    for (const client of clients.slice(1))
    {
        const { words, query, compile, link } = computeHandles(client);
        const { call, bytes, fake } = client;
        const cs = compile('#version 430\nlayout(local_size_x=4) in;\n'
            +'layout(std430,binding=1) buffer Data { uint ids[]; } d;\n'
            +'void main(){uint i=gl_GlobalInvocationID.x;d.ids[i]=i+1u;}');
        const p = link(cs);
        assert.deepEqual(query('glGetProgramiv', p, GL.LINK_STATUS), [1]);
        call('glUseProgram', p);
        const S = GL.SHADER_STORAGE_BUFFER, out = GL.COPY_WRITE_BUFFER;
        call('glGenBuffers', 2, 4096);
        call('glBindBuffer', S, words[1024]);
        call('glBufferData', S, 64, 0, GL.DYNAMIC_DRAW);
        call('glBindBufferBase', S, 1, words[1024]);
        call('glBindBuffer', out, words[1025]);
        call('glBufferData', out, 64, 0, GL.DYNAMIC_DRAW);
        bytes.fill(0x75, 8192, 8256);
        call('glDispatchCompute', 2, 1, 1);
        call('glMemoryBarrier', 0x200);
        call('glCopyBufferSubData', S, S, 2, 7, 10);
        assert.equal(call('glGetError'), GL.INVALID_VALUE);
        call('glCopyBufferSubData', S, out, 4, 0, 16); // native aligned copy
        call('glBufferSubData', out, 7, 2, 8192); // GPU copy made out newer
        call('glBufferSubData', S, 3, 7, 8192);
        call('glCopyBufferSubData', S, S, 3, 21, 6);
        call('glBufferSubData', S, 0, 64, 8192); // complete overwrite restores CPU authority
        call('glBufferSubData', S, 3, 1, 8192);
        await call('wglSwapBuffers', 0x900d);
        assert.equal(call('glGetError'), 0);
        const dispatched = fake.of('dispatchWorkgroups');
        assert.equal(dispatched.length, 4);
        assert.deepEqual(dispatched[0].grid, [2, 1, 1]);
        assert.equal(fake.of('createComputePipeline').length, 2);
        assert.deepEqual(fake.errors, []);
    }
});

test('compute dispatch submits both grids and preserves SSBO and indirect data', async t=>{
    const contexts = await libraries(t);
    t.mock.method(globalThis, 'fetch', async path=>{
        assert.equal(path, '/rust-status');
        return new Response();
    });
    for (const client of contexts.slice(1))
    {
        const { words, query, compile, link } = computeHandles(client);
        const { call, bytes, fake } = client;
        const cs = compile('#version 430\nlayout(local_size_x=4) in;\n'
            +'layout(std430,binding=1) buffer Data { uint ids[]; } d; uniform uint factor;\n'
            +'void main(){uint i=gl_GlobalInvocationID.x;d.ids[i]=factor*(i+1u);}');
        const p = link(cs);
        assert.deepEqual(query('glGetProgramiv', p, GL.LINK_STATUS), [1]);
        call('glUseProgram', p);
        bytes.set(new TextEncoder().encode('factor\0'), 5120);
        call('glUniform1ui', call('glGetUniformLocation', p, 5120), 7);
        const S = GL.SHADER_STORAGE_BUFFER, V = GL.DISPATCH_INDIRECT_BUFFER;
        call('glGenBuffers', 2, 4096);
        call('glBindBuffer', S, words[1024]);
        call('glBufferData', S, 64, 0, GL.DYNAMIC_DRAW);
        call('glBindBufferBase', S, 1, words[1024]);
        call('glBindBuffer', V, words[1025]);
        words.set([99, 4, 1, 1], 2048);
        call('glBufferData', V, 16, 8192, GL.STATIC_DRAW);
        call('glDispatchComputeIndirect', 8);
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        call('glDispatchCompute', 2, 1, 1);
        call('glDispatchComputeIndirect', 4);
        await call('wglSwapBuffers', 0x900d);
        assert.equal(call('glGetError'), 0);
        const dispatched = fake.of('dispatchWorkgroups');
        assert.equal(dispatched.length, 2);
        assert.deepEqual(dispatched[0].grid, [2, 1, 1]);
        assert.equal(dispatched[1].indirect.offset, 4);
        assert.equal(fake.of('createComputePipeline').length, 1);
        assert.deepEqual(fake.errors, []);
    }
});


test('compute dispatch reflects compute SSBO usage and validates mapped grids', async t=>{
    const clients = await libraries(t);
    for (const client of clients)
    {
        const { call, bytes } = client;
        const { words, query, compile, link } = computeHandles(client);
        const cs = compile('#version 430\nlayout(local_size_x=4) in;\n'
            +'layout(std430,binding=1) buffer Data {float scale; uint count; vec4 v[];} d;\n'
            +'void main(){uint'
                + ' i=gl_GlobalInvocationID.x;if(int(i)<d.v.length()){d.v[i]*=d.scale;}'
            +'atomicAdd(d.count,1u);}');
        const p = link(cs);
        assert.deepEqual(query('glGetShaderiv', cs, GL.COMPILE_STATUS), [1]);
        assert.deepEqual(query('glGetProgramiv', p, GL.LINK_STATUS), [1]);
        call('glUseProgram', p);
        bytes.set(new TextEncoder().encode('Data\0'), 5120);
        const k = call('glGetProgramResourceIndex', p, GL.SHADER_STORAGE_BLOCK, 5120);
        assert.equal(k, 0);
        words.set([0x930b, 0x930a], 2048); // REFERENCED_BY_COMPUTE and FRAGMENT
        call('glGetProgramResourceiv', p, GL.SHADER_STORAGE_BLOCK, k, 2, 8192, 2, 0, 4096);
        assert.deepEqual([...words.slice(1024, 1026)], [1, 0]);
        call('glDeleteShader', cs);
        call('glDeleteProgram', p);
        const V = GL.DISPATCH_INDIRECT_BUFFER;
        call('glGenBuffers', 1, 4096);
        call('glBindBuffer', V, words[1024]);
        words.set([1, 1, 1], 2048);
        call('glBufferData', V, 12, 8192, GL.DYNAMIC_DRAW);
        assert.ok(call('glMapBufferRange', V, 0, 12, GL.MAP_WRITE_BIT));
        assert.equal(call('glGetError'), 0);
        call('glDispatchComputeIndirect', 0);
        assert.equal(call('glGetError'), GL.INVALID_OPERATION);
        call('glUnmapBuffer', V);
        assert.equal(call('glGetError'), 0);
        call('glUseProgram', 0);
    }
});

test('compute dispatch asks the worker once for each exact SSBO read and retries CPU writes',
    async t=>{
        const contexts = await libraries(t);
        const client = contexts[2];
        const { words, query, compile, link } = computeHandles(client);
        const { call, bytes, fake } = client;
        const cs = compile('#version 430\nlayout(local_size_x=4) in;\n'
        +'layout(std430,binding=1) buffer Data { uint ids[]; } d;\n'
        +'void main(){uint i=gl_GlobalInvocationID.x;d.ids[i]=i+1u;}');
        const p = link(cs);
        assert.deepEqual(query('glGetProgramiv', p, GL.LINK_STATUS), [1]);
        call('glUseProgram', p);
        const S = GL.SHADER_STORAGE_BUFFER;
        call('glGenBuffers', 1, 4096);
        const id = words[1024];
        call('glBindBuffer', S, id);
        call('glBufferData', S, 160000, 0, GL.DYNAMIC_DRAW);
        call('glBindBufferBase', S, 1, id);
        call('glDispatchCompute', 2, 1, 1);
        call('glMemoryBarrier', 0x200);
        const sizes = ()=>fake.of('createBuffer').filter(c=>c.descriptor.usage===9)
            .map(c=>c.descriptor.size);
        await call('glGetBufferSubData', S, 3, 32, 8192);
        assert.deepEqual(sizes(), [36]);
        await call('glGetNamedBufferSubData', id, 159997, 3, 8192);
        assert.deepEqual(sizes(), [36, 4]);
        await call('glGetBufferSubDataARB', S, 160000, 0, 8192);
        assert.equal(call('glGetError'), 0);
        await call('glGetBufferSubData', S, 159999, 2, 8192);
        assert.equal(call('glGetError'), GL.INVALID_VALUE);
        assert.deepEqual(sizes(), [36, 4]);
        const pending = call('glGetBufferSubDataARB', S, 7, 5, 8192);
        bytes.fill(0x74, 4096, 4100);
        call('glBufferSubData', S, 8, 4, 4096);
        await pending;
        assert.equal(call('glGetError'), 0);
        assert.deepEqual(sizes(), [36, 4, 8, 8]);
        assert.deepEqual(fake.errors, []);
    });

// Wine opengl32 test_pbuffers. A WGL image is private RGBA, not an unpack
// pointer, and the pbuffer outlives the context that drew its contents.
test('WGL pbuffer textures survive a context switch and release the bound level', async t=>{
    const { WGL } = await import('../src/layers/graphics/opengl/constants.js');
    const clients = await libraries(t, undefined, [], { contextCount: 2 });
    const hdc = 0x900d;
    for (const { call, bytes, fake } of clients.slice(1))
    {
        const words = new Int32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength/4);
        const first = call('wglGetCurrentContext');
        words.set([WGL.TEXTURE_FORMAT_ARB, WGL.TEXTURE_RGBA_ARB, WGL.TEXTURE_TARGET_ARB,
            WGL.TEXTURE_2D_ARB, 0], 1024);
        const pb = call('wglCreatePbufferARB', hdc, 1, 16, 8, 4096);
        const dc = call('wglGetPbufferDCARB', pb);
        assert.ok(pb && dc);
        const peer = call('wglCreateContext', dc);
        assert.equal(call('wglMakeCurrent', dc, peer), 1);
        call('glClear', GL.COLOR_BUFFER_BIT);
        assert.equal(call('wglMakeCurrent', hdc, first), 1);
        assert.equal(call('wglDeleteContext', peer), 1);
        call('glGenTextures', 1, 5120);
        call('glBindTexture', GL.TEXTURE_2D, words[1280]);
        const level = ()=>{
            call('glGetTexLevelParameteriv', GL.TEXTURE_2D, 0, GL.TEXTURE_WIDTH, 6144);
            call('glGetTexLevelParameteriv', GL.TEXTURE_2D, 0, GL.TEXTURE_HEIGHT, 6148);
            return [...words.subarray(1536, 1538)];
        };
        call('glPixelStorei', GL.UNPACK_SKIP_PIXELS, 7);
        const front = WGL.FRONT_LEFT_ARB;
        assert.equal(await call('wglBindTexImageARB', pb, front), 1);
        assert.deepEqual(level(), [16, 8]);
        assert.equal(await call('wglBindTexImageARB', pb, front), 0);
        assert.equal(call('wglReleaseTexImageARB', pb, front), 1);
        assert.deepEqual(level(), [0, 0]);
        assert.equal(call('glGetError'), 0);
        assert.equal(call('wglReleasePbufferDCARB', pb, dc), 1);
        assert.equal(call('wglDestroyPbufferARB', pb), 1);
        assert.equal(fake.of('createBuffer').filter(c=>c.descriptor.usage===9).length, 1);
        assert.deepEqual(fake.errors, []);
    }
});

test('WGL read DC selects source image and Y origin without reallocating on each bind', async t=>{
    const clients = await libraries(t, undefined, [], { contextCount: 2 });
    const hdc = 0x900d;
    for (const { call, fake } of clients.slice(1))
    {
        const first = call('wglGetCurrentContext');
        const pb = call('wglCreatePbufferARB', hdc, 1, 16, 8, 0);
        const dc = call('wglGetPbufferDCARB', pb);
        assert.ok(pb && dc);
        const peer = call('wglCreateContext', dc);
        assert.ok(peer);
        const read = async()=>{
            await call('glReadPixels', 1, 2, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, 8192);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            return fake.of('copyTextureToBuffer').at(-1).source;
        };
        const window = await read();
        const count = fake.count('createTexture');
        assert.equal(call('wglMakeContextCurrentARB', hdc, dc, first), 1);
        const source = await read();
        assert.notEqual(source.texture, window.texture);
        assert.deepEqual([source.origin.x, source.origin.y], [1, 5]);
        assert.equal(fake.count('createTexture'), count + 1, 'read-only DC needs no depth');
        assert.equal(call('wglMakeCurrent', dc, peer), 1);
        call('glClear', GL.COLOR_BUFFER_BIT);
        assert.equal((await read()).texture, source.texture);
        assert.equal(call('wglMakeContextCurrentARB', hdc, dc, first), 1);
        assert.equal(call('wglDeleteContext', peer), 1);
        assert.equal((await read()).texture, source.texture);
        const allocated = fake.count('createTexture');
        for (let i = 0; i < 8; i++)
        {
            assert.equal(call('wglMakeContextCurrentARB', hdc, i % 2 ? dc : hdc, first), 1);
            assert.equal((await read()).texture, i % 2 ? source.texture : window.texture);
        }
        assert.equal(fake.count('createTexture'), allocated);
        assert.equal(call('wglMakeCurrent', hdc, first), 1);
        assert.equal(call('wglReleasePbufferDCARB', pb, dc), 1);
        assert.equal(source.texture.destroyed, undefined);
        assert.equal(call('wglDestroyPbufferARB', pb), 1);
        assert.equal((await read()).texture, window.texture);
        assert.equal(fake.of('destroyTexture').filter(c=>c.texture === source.texture).length, 1);
        assert.deepEqual(fake.errors, []);
    }
});

test('scalar texture reads use the right pack state and bound for each entry point', async t=>{
    const contexts = await libraries(t);
    const input = 0x2000, out = 0x3001, guard = 7, capacity = 320;
    const target = GL.TEXTURE_2D;
    for (const { call, bytes } of contexts)
    {
        bytes.set([0, 1, 2, 255, 17, 127, 128, 254, 129, 63, 99, 240, 33, 75, 181, 6], input);
        call('glBindTexture', target, 1);
        call('glTexImage2D', target, 0, GL.RGBA, 2, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE, input);
        call('glPixelStorei', GL.PACK_ALIGNMENT, 8);
        call('glPixelStorei', GL.PACK_ROW_LENGTH, 3);
        call('glPixelStorei', GL.PACK_SKIP_ROWS, 1);
        call('glPixelStorei', GL.PACK_SKIP_PIXELS, 1);
        call('glPixelStorei', GL.PACK_SWAP_BYTES, 1);
        call('glPixelStorei', TEX.PACK_IMAGE_HEIGHT, 3);
        call('glPixelStorei', TEX.PACK_SKIP_IMAGES, 1);
        assert.equal(call('glGetError'), GL.NO_ERROR);
    }
    const compare = async(name, args, size, error)=>{
        let reference;
        for (const { call, bytes } of contexts)
        {
            const range = bytes.subarray(out-guard, out+capacity);
            range.fill(0x99);
            await call(name, ...args, out);
            const label = name+' '+args.join('/');
            assert.equal(call('glGetError'), error, label);
            if (reference)
            {
                assert.deepEqual(range, reference, label);
            }
            else
            {
                reference = range.slice();
            }
        }
        assert.ok(reference.subarray(0, guard).every(b=>b === 0x99));
        assert.ok(reference.subarray(guard+size).every(b=>b === 0x99));
        if (size)
        {
            assert.equal(reference[guard], 0);
        }
    };
    for (const [type, unit] of [[GL.BYTE, 1], [GL.SHORT, 2], [GL.INT, 4], [TEX.HALF_FLOAT, 2],
        [GL.UNSIGNED_BYTE, 1], [GL.UNSIGNED_SHORT, 2], [GL.UNSIGNED_INT, 4], [GL.FLOAT, 4]])
    {
        const row = Math.ceil(3*4*unit/8)*8;
        const full = 5*row + 3*4*unit;
        const legacy = type === TEX.HALF_FLOAT ? full : full - 3*row;
        await compare('glGetTexImage', [target, 0, GL.RGBA, type], legacy, GL.NO_ERROR);
        for (const [name, args, size] of [
            ['glGetnTexImage', [target, 0], full],
            ['glGetTextureImage', [1, 0], full],
            ['glGetTextureSubImage', [1, 0, 1, 1, 0, 1, 1, 1], 4*row + 2*4*unit],
        ])
        {
            await compare(name, [...args, GL.BGRA, type, size-1], 0, GL.INVALID_OPERATION);
            await compare(name, [...args, GL.BGRA, type, size], size, GL.NO_ERROR);
        }
    }
});

test('integer texture reads clamp signed bytes and reject invalid layouts before GPU work',
    async t=>{
        const clients = await libraries(t);
        const target = GL.TEXTURE_2D;
        const input = 0x2000, out = 0x3001;
        for (const { call, bytes, fake } of clients)
        {
            bytes.set([33, 99, 128, 255], input);
            call('glBindTexture', target, 1);
            call('glTexImage2D', target, 0, TEX.RGBA8UI, 1, 1, 0, TEX.RGBA_INTEGER,
                GL.UNSIGNED_BYTE, input);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            const read = async(format, type, expected)=>{
                const copies = fake?.count('copyTextureToBuffer');
                bytes.fill(0x99, out-1, out+17);
                await call('glGetTextureImage', 1, 0, format, type, 16, out);
                assert.equal(call('glGetError'), expected ? GL.NO_ERROR : GL.INVALID_OPERATION);
                const image = new Uint8Array(18).fill(0x99);
                if (expected)
                {
                    image.set(expected, 1);
                }
                else
                {
                    assert.equal(fake?.count('copyTextureToBuffer'), copies);
                }
                assert.deepEqual(bytes.slice(out-1, out+17), image);
            };
            await read(TEX.RGBA_INTEGER, GL.BYTE, [33, 99, 127, 127]);
            call('glPixelStorei', GL.PACK_SWAP_BYTES, 1);
            await read(TEX.RGBA_INTEGER, GL.SHORT, [0, 33, 0, 99, 0, 128, 0, 255]);
            await read(TEX.RGBA_INTEGER, TEX.HALF_FLOAT, null);
            await read(GL.RGBA, GL.BYTE, null);
            call('glPixelStorei', TEX.PACK_SKIP_IMAGES, 1);
            call('glPixelStorei', TEX.PACK_IMAGE_HEIGHT, 0x7fffffff);
            await read(TEX.RGBA_INTEGER, GL.INT, null);
        }
    });

test('half float texture uploads convert each component after row and image skips', async t=>{
    const contexts = await libraries(t);
    const input = 0x2001, out = 0x4000, target = GL.TEXTURE_2D;
    for (const { call, bytes } of contexts)
    {
        const words = new DataView(bytes.buffer, bytes.byteOffset+input, 512);
        const setup = [[GL.UNPACK_ALIGNMENT, 8], [GL.UNPACK_ROW_LENGTH, 3],
            [GL.UNPACK_SKIP_PIXELS, 1], [GL.UNPACK_SKIP_ROWS, 1],
            [TEX.UNPACK_IMAGE_HEIGHT, 3], [TEX.UNPACK_SKIP_IMAGES, 1]];
        for (const [p, v] of setup) call('glPixelStorei', p, v);
        call('glBindTexture', target, 1);
        for (const swap of [0, 1])
        {
            call('glPixelStorei', GL.UNPACK_SWAP_BYTES, swap);
            bytes.fill(0, input, input+512);
            const first = 4*24 + 8;
            const source = [0x3800, 0x3c00, 0x3400, 0xbc00, 0x4000, 0x3000, 0x3c00, 0,
                0x3a00, 0x3800, 0, 0x3c00, 0x3c00, 0, 0x3800, 0x3400];
            source.forEach((v, i)=>words.setUint16(first+(i>>3)*24+(i&7)*2, v, !swap));
            call('glTexImage2D', target, 0, GL.RGBA, 2, 2, 0, GL.RGBA, TEX.HALF_FLOAT, input);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            const check = async expected=>{
                bytes.fill(0x99, out-1, out+17);
                await call('glGetTextureImage', 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, 16, out);
                assert.equal(call('glGetError'), GL.NO_ERROR);
                assert.deepEqual([...bytes.subarray(out-1, out+17)], [0x99, ...expected, 0x99]);
            };
            const expected = [128, 255, 64, 0, 255, 32, 255, 0, 191, 128, 0, 255, 255, 0, 128, 64];
            await check(expected);
            call('glTexSubImage2D', target, 0, 1, 1, 1, 1, GL.RGBA, TEX.HALF_FLOAT, input);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            expected.splice(12, 4, 128, 255, 64, 0);
            await check(expected);
        }
    }
});

test('packed float texture uploads decode independent and shared exponents', async t=>{
    const contexts = await libraries(t);
    const input = 0x2001, out = 0x4000, target = GL.TEXTURE_2D;
    const small = (r, g, b)=>r | g<<11 | b<<22;
    const shared = (r, g, b, e)=>r | g<<9 | b<<18 | e<<27;
    const layouts = [
        [0x8c3b, [small(0x380, 0x3c0, 0x1a0), small(0x7c0, 0x300, 0x3f0),
            small(0x3a0, 0x380, 0), small(0x400, 1, 0x1c0)]],
        [0x8c3e, [shared(128, 256, 64, 16), shared(511, 16, 0, 17),
            shared(384, 256, 0, 15), shared(256, 0, 128, 16)]],
    ];
    for (const { call, bytes } of contexts)
    {
        const words = new DataView(bytes.buffer, bytes.byteOffset+input, 512);
        const setup = [[GL.UNPACK_ALIGNMENT, 8], [GL.UNPACK_ROW_LENGTH, 3],
            [GL.UNPACK_SKIP_PIXELS, 1], [GL.UNPACK_SKIP_ROWS, 1],
            [TEX.UNPACK_IMAGE_HEIGHT, 3], [TEX.UNPACK_SKIP_IMAGES, 1]];
        for (const [p, v] of setup) call('glPixelStorei', p, v);
        call('glBindTexture', target, 1);
        for (const [type, source] of layouts)
        {
            for (const swap of [0, 1])
            {
                call('glPixelStorei', GL.UNPACK_SWAP_BYTES, swap);
                bytes.fill(0, input, input+512);
                const first = 4*16 + 4;
                source.forEach((v, i)=>words.setUint32(first+(i>>1)*16+(i&1)*4, v, !swap));
                call('glTexImage2D', target, 0, GL.RGBA, 2, 2, 0, GL.RGB, type, input);
                assert.equal(call('glGetError'), GL.NO_ERROR);
                const check = async expected=>{
                    bytes.fill(0x99, out-1, out+17);
                    await call('glGetTextureImage', 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, 16, out);
                    assert.equal(call('glGetError'), GL.NO_ERROR);
                    assert.deepEqual([...bytes.subarray(out-1, out+17)], [0x99, ...expected, 0x99]);
                };
                const expected =
                [128, 255, 64, 255, 255, 32, 0, 255, 191, 128, 0, 255, 255, 0, 128, 255];
                await check(expected);
                call('glTexSubImage2D', target, 0, 1, 1, 1, 1, GL.RGB, type, input);
                assert.equal(call('glGetError'), GL.NO_ERROR);
                expected.splice(12, 4, ...expected.slice(0, 4));
                await check(expected);
            }
        }
    }
});

test('guest GL command rings drain through a real TEB before host reads', async t=>{
    const { SHADOW } = await import('../src/layers/graphics/seam/block.js');
    const { TEB_GL_CONTEXT } = await import('../src/layers/graphics/seam/routines/assemble.js');
    const { playRing } = await import('../src/layers/graphics/opengl/commands.js');
    const fetch = t.mock.method(globalThis, 'fetch', async()=>new Response(readFileSync(url),
        { headers: { 'Content-Type': 'application/wasm' } }));
    const { directRoot } = await import('../src/layers/graphics/opengl-core/live/direct.mjs');
    fetch.mock.restore();
    const teb = 0x1000;
    let ctx;
    const { bytes, call } = library(t, directRoot, undefined, undefined, undefined, {
        teb, onContext(value){ ctx = value; },
    });
    const ram = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength/4);
    const block = ram[(teb + TEB_GL_CONTEXT) >> 2];
    const ring = ram[(block + SHADOW.COMMANDS) >> 2];
    assert.ok(block && ring);
    const commands = [...record('glViewport', 2, 3, 5, 6), ...record('glClearStencil', 17)];
    const read = ()=>{
        call('glGetIntegerv', GL.VIEWPORT, 256);
        call('glGetIntegerv', GL.STENCIL_CLEAR_VALUE, 272);
        assert.equal(call('glGetError'), GL.NO_ERROR);
        return [...ram.subarray(64, 69)];
    };
    ram.set(commands, ring>>2);
    ram[(block+SHADOW.COMMAND_HEAD)>>2] = 4*commands.length;
    assert.deepEqual(read(), [2, 3, 5, 6, 17]);
    assert.equal(ctx.stats().calls, 2);
    assert.deepEqual(read(), [2, 3, 5, 6, 17]);
    assert.equal(ctx.stats().calls, 2);
    const raw = Uint32Array.from(record('glViewport', 7, 8, 9, 10));
    assert.equal(playRing(ctx, new Uint8Array(raw.buffer), 0,
        { kept: 0, handed: 0, written: 0 }), 1);
    assert.deepEqual(read(), [7, 8, 9, 10, 17]);
    assert.equal(ctx.stats().stagedBytes, 4*commands.length+raw.byteLength);
});

test('guest GL command rings publish texture slots and stack depths in GL_BOUND order', async t=>{
    const { GL_BOUND, GL_UNIT_WORDS } = await import('../src/layers/graphics/seam/block.js');
    const { TEB_GL_CONTEXT } = await import('../src/layers/graphics/seam/routines/assemble.js');
    const fetch = t.mock.method(globalThis, 'fetch', async()=>new Response(readFileSync(url),
        { headers: { 'Content-Type': 'application/wasm' } }));
    const { directRoot } = await import('../src/layers/graphics/opengl-core/live/direct.mjs');
    fetch.mock.restore();
    const teb = 0x1000;
    const { bytes, call } = library(t, directRoot, undefined, undefined, undefined, { teb });
    const ram = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength/4);
    const block = ram[(teb + TEB_GL_CONTEXT) >> 2];
    assert.ok(block);
    const get = offset=>ram[(block+offset)>>2];
    const slots = [[0, 0xde1], [1, 0x8513], [2, 0x806f], [3, 0xde0], [5, 0x8c1a],
        [7, 0x9009], [8, 0x8c2a], [9, 0x9100], [10, 0x9102]];
    const unit = 15;
    call('glPushMatrix');
    call('glPushMatrix');
    call('glMatrixMode', GL.PROJECTION);
    call('glPushMatrix');
    call('glActiveTexture', GL.TEXTURE0+unit);
    call('glMatrixMode', GL.TEXTURE);
    call('glPushMatrix');
    assert.equal(call('glGetError'), GL.NO_ERROR);
    assert.equal(get(GL_BOUND.MODELVIEW_DEPTH), 2);
    assert.equal(get(GL_BOUND.PROJECTION_DEPTH), 1);
    assert.equal(get(GL_BOUND.TEXTURE_DEPTHS+unit*4), 1);
    assert.equal(get(GL_BOUND.LOCKED), 0);
    call('glLockArraysEXT', 0, 3);
    assert.equal(get(GL_BOUND.LOCKED), 1);
    call('glUnlockArraysEXT');
    assert.equal(get(GL_BOUND.LOCKED), 0);
    call('glGenTextures', slots.length, 256);
    slots.forEach(([, target], i)=>call('glBindTexture', target, ram[64+i]));
    assert.equal(call('glGetError'), GL.NO_ERROR);
    const location = k=>get(GL_BOUND.TEXTURES+4*(GL_UNIT_WORDS*unit+k));
    slots.forEach(([k], i)=>assert.equal(location(k), ram[64+i]));
    call('glDeleteTextures', slots.length, 256);
    slots.forEach(([k])=>assert.equal(location(k), 0));
    call('glPopMatrix');
    assert.equal(get(GL_BOUND.TEXTURE_DEPTHS+unit*4), 0);
});

test('list snapshots retain array draws after guest and GL buffers change', async t=>{
    const contexts = await libraries(t);
    for (const { call, bytes, worker, fake } of contexts)
    {
        const vertex = new Float32Array(bytes.buffer, bytes.byteOffset+0x1000, 6);
        vertex.set([-1, -1, 1, -1, 0, 1]);
        bytes.set([0, 1, 2], 0x2000);
        call('glVertexPointer', 2, GL.FLOAT, 0, 0x1000);
        call('glEnableClientState', GL.VERTEX_ARRAY);
        call('glNewList', 1, GL.COMPILE);
        call('glDrawArrays', GL.TRIANGLES, 0, 3);
        call('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_BYTE, 0x2000);
        call('glEndList');
        assert.equal(call('glGetError'), GL.NO_ERROR);
        call('glBindBuffer', GL.ARRAY_BUFFER, 1);
        call('glBufferData', GL.ARRAY_BUFFER, vertex.byteLength, 0x1000, GL.STATIC_DRAW);
        call('glVertexPointer', 2, GL.FLOAT, 0, 0);
        call('glBindBuffer', GL.ELEMENT_ARRAY_BUFFER, 2);
        call('glBufferData', GL.ELEMENT_ARRAY_BUFFER, 3, 0x2000, GL.STATIC_DRAW);
        call('glNewList', 2, GL.COMPILE);
        call('glDrawRangeElements', GL.TRIANGLES, 0, 2, 3, GL.UNSIGNED_BYTE, 0);
        call('glEndList');
        assert.equal(call('glGetError'), GL.NO_ERROR);
        call('glDisableClientState', GL.VERTEX_ARRAY);
        new Uint32Array(bytes.buffer, bytes.byteOffset+0x3000, 2).set([1, 2]);
        call('glDeleteBuffers', 2, 0x3000);
        vertex.fill(0);
        bytes.fill(0, 0x2000, 0x2003);
        call('glFlush');
        if (fake)
        {
            assert.equal(fake.count('draw')+fake.count('drawIndexed'), 0);
        }
        call('glCallList', 1);
        call('glCallList', 2);
        call('glDeleteLists', 1, 2);
        if (worker)
        {
            await call('wglSwapBuffers', 0x900d);
        }
        else
        {
            call('glFlush');
        }
        assert.equal(call('glGetError'), GL.NO_ERROR);
        if (fake)
        {
            assert.deepEqual(fake.errors, []);
            assert.equal(fake.count('draw')+fake.count('drawIndexed'), 3);
        }
    }
});

test('list snapshots keep glArrayElement values and apply current colour at replay', async t=>{
    let played;
    const contexts = await libraries(t, undefined, [], { onPlayedContext(gl){ played = gl; } });
    for (const { call, bytes } of contexts)
    {
        bytes.set([255, 0, 0, 255, 0, 255, 0, 255], 0x2000);
        call('glColorPointer', 4, GL.UNSIGNED_BYTE, 0, 0x2000);
        call('glEnableClientState', GL.COLOR_ARRAY);
        call('glNewList', 1, GL.COMPILE);
        call('glArrayElement', 1);
        call('glEndList');
        call('glDisableClientState', GL.COLOR_ARRAY);
        bytes.fill(0, 0x2000, 0x2008);
        const colour = ()=>{
            call('glGetFloatv', GL.CURRENT_COLOR, 0x3000);
            return [...new Float32Array(bytes.buffer, bytes.byteOffset+0x3000, 4)];
        };
        assert.equal(call('glGetError'), GL.NO_ERROR);
        assert.deepEqual(colour(), [1, 1, 1, 1]);
        call('glCallList', 1);
        assert.deepEqual(colour(), [0, 1, 0, 1]);
        call('glDeleteLists', 1, 1);
        assert.equal(call('glGetError'), GL.NO_ERROR);
    }
    assert.deepEqual([...played.glGetFloatv(GL.CURRENT_COLOR)], [0, 1, 0, 1]);
});
test('texture list snapshots retain packed rows while the texture binding stays live', async t=>{
    const input = 0x2001, out = 0x4000, target = GL.TEXTURE_2D;
    const pattern = [11, 42, 0, 255, 0, 39, 61, 255, 77, 11, 234, 17, 83, 91, 11, 255];
    const expected = [...pattern.slice(0, 12), ...pattern.slice(0, 4)];
    const original = pattern.map(v=>255-v);
    for (const { call, bytes } of await libraries(t))
    {
        const image = ()=>call('glTexImage2D', target, 0, GL.RGBA, 2, 2, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, input);
        const read = async(id, pixels)=>{
            bytes.fill(0x99, out-1, out+17);
            await call('glGetTextureImage', id, 0, GL.RGBA, GL.UNSIGNED_BYTE, 16, out);
            assert.equal(call('glGetError'), GL.NO_ERROR);
            assert.deepEqual([...bytes.subarray(out-1, out+17)], [0x99, ...pixels, 0x99]);
        };
        for (const how of [GL.COMPILE, GL.COMPILE_AND_EXECUTE])
        {
            bytes.set(original, input);
            for (const id of [2, 1])
            {
                call('glBindTexture', target, id);
                image();
            }
            assert.equal(call('glGetError'), GL.NO_ERROR);
            call('glPixelStorei', GL.UNPACK_ALIGNMENT, 8);
            call('glPixelStorei', GL.UNPACK_ROW_LENGTH, 3);
            call('glPixelStorei', GL.UNPACK_SKIP_PIXELS, 1);
            call('glPixelStorei', GL.UNPACK_SKIP_ROWS, 1);
            bytes.set(pattern.slice(0, 8), input+20);
            bytes.set(pattern.slice(8), input+36);
            call('glNewList', 42, how);
            image();
            call('glTexSubImage2D', target, 0, 1, 1, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, input);
            // Grow the list after capture to exercise its relocation.
            for (let n = 0; n < 24; n++) call('glColor3f', 1, 1, 1);
            call('glEndList');
            assert.equal(call('glGetError'), GL.NO_ERROR);
            call('glPixelStorei', GL.UNPACK_ALIGNMENT, 4);
            call('glPixelStorei', GL.UNPACK_ROW_LENGTH, 0);
            call('glPixelStorei', GL.UNPACK_SKIP_PIXELS, 0);
            call('glPixelStorei', GL.UNPACK_SKIP_ROWS, 0);
            bytes.fill(0, input, input+64);
            await read(1, how === GL.COMPILE ? original : expected);
            call('glBindTexture', target, 2);
            call('glCallList', 42);
            await read(2, expected);
            call('glDeleteLists', 42, 1);
            await read(1, how === GL.COMPILE ? original : expected);
        }
    }
});
