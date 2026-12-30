/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GL_COMMANDS } from '../src/layers/graphics/opengl/commands.js';

const url = new URL('../src/layers/graphics/opengl-core/live/renderer.wasm', import.meta.url);
const module = new WebAssembly.Module(readFileSync(url));
const record = (name, ...args)=>[typeof name === 'string' ? GL_COMMANDS.commandSlot(name) : name,
    (args.length + 2)*4, ...args];
const triangle = record('glDrawElements', 4, 3, 0x1405, 0, 0, 1, 2);

function context(){
    const memory = new WebAssembly.Memory({ initial: 384, maximum: 32768, shared: true });
    const base = 131072;
    const state = base + 65536;
    const data = state + 1048576;
    const layout = data + 65536;
    const params = layout + 65536;
    const indices = params + 8388608;
    const input = new Uint32Array(memory.buffer, data, 16384);
    const events = [];
    const draws = [];
    const wasm = new WebAssembly.Instance(module, { env: {
        memory, __memory_base: base, __table_base: 0,
        __stack_pointer: new WebAssembly.Global({ value: 'i32', mutable: true }, state),
        emit(op, address, count){
            events.push(op);
            if (op === 5)
            {
                for (let i = 0; i < count; i++)
                {
                    draws.push([...new Uint32Array(memory.buffer, address + i*48*4, 48)]);
                }
            }
            return op === 13 ? layout : 0;
        },
    } }).exports;
    wasm.__wasm_apply_data_relocs();
    wasm.init(state, 640, 480);
    wasm.targets(state, params, indices);
    const play = (...commands)=>{
        const words = commands.flat();
        input.set(words);
        return wasm.play(state, data, words.length, 0);
    };
    return { wasm, memory, play, events, draws, layout,
        indices: new Uint32Array(memory.buffer, indices, 16),
        state: new Uint32Array(memory.buffer, state, 8192) };
}

test('two draws share one list, shader layout and bindings, with independent offsets', ()=>{
    const c = context();
    assert.equal(c.play(record('glEnable', 0xc11), record('glScissor', 3, 4, 5, 6),
        triangle, triangle, record(1005)), 5);
    assert.deepEqual(c.events, [13, 14, 5, 11]);
    assert.deepEqual(c.draws[0].slice(8, 16), [0, 0, 640, 480, 3, 470, 5, 6]);
    assert.deepEqual(c.draws[1].slice(2, 5), [2048, 3, 3]);
    assert.deepEqual([...c.indices.slice(0, 6)], [0, 1, 2, 0, 1, 2]);
    assert.equal(c.play(triangle), 1);
    assert.deepEqual(c.draws[2].slice(2, 5), [0, 0, 3]);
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
    new Uint32Array(c.memory.buffer, c.layout + 640*4, 8)[0] = 1;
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
    wasm.rgba(src, dst, 1, 2, 0x80e0, 0x8051);
    assert.deepEqual([...pixels], [10, 20, 30, 255, 40, 50, 60, 255]);
    bytes.set([0, 0, 255, 255, 7, 0, 0, 0]);
    wasm.unpack(src, dst, 2, 1, 0x83f1);
    assert.deepEqual([...pixels], [0, 0, 0, 0, 255, 255, 255, 255]);
});
