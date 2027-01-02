/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { machine, PARAMETERS, RAM_BASE }
    from '../../modules/core/src/layers/graphics/d3d9/kept-draws.fixture.js';
import { DEFAULT_RENDER_STATES }
    from '../../modules/core/src/layers/graphics/d3d9/renderstates.js';
import { D3DSAMP, D3DTSS9 } from '../../modules/core/src/layers/graphics/d3d9/samplerstates.js';
import { createDirect3D9 } from '../../modules/core/src/layers/graphics/d3d9/device.js';
import { D3DFMT,
    D3DERR_INVALIDCALL } from '../../modules/core/src/layers/graphics/d3d9/constants.js';
import { commandSlot, runCommands } from '../../modules/core/src/layers/graphics/d3d9/commands.js';
import { SECTION, stampOf }
    from '../../modules/core/src/layers/graphics/internal/command-table.js';
import { D3D7_COMMANDS } from '../../modules/core/src/layers/graphics/d3d7/commands.js';
import { D3D8_COMMANDS } from '../../modules/core/src/layers/graphics/d3d8/commands.js';
import { createProbeSync } from '../../modules/core/src/layers/graphics/d3d9-core/adapter.mjs';
import { resources } from '../../modules/core/src/layers/graphics/d3d9-core/live/resources.mjs';
import { imageAdapter } from '../../modules/core/src/layers/graphics/d3d9-core/image-adapter.mjs';
import { rustFactory } from '../../modules/core/src/layers/graphics/d3d9-core/live/root.mjs';
import { eyePosition, viewerDirection }
    from '../../modules/core/src/layers/graphics/d3d8/render.js';
import { samplerScenes } from './d3d9-sampler-scenes.mjs';
import { scenes, edge, record, word } from './d3d9-scenes.mjs';
import { coreAlone } from './d3d9-core-alone.mjs';

const wasm = new WebAssembly.Module(readFileSync(new URL(
    '../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm', import.meta.url)));
/** @param {...any} words */
const bytes = (...words)=>new Uint8Array(Uint32Array.from(words.flat()).buffer);
function probe(){
    /** @type {any[]} */
    const log = [];
    const gpu = Object.fromEntries(['upload', 'clear', 'draw', 'submit',
        'clear_rect', 'stretch', 'make_buffer', 'write_buffer', 'drop_buffer', 'idle_buffer',
        'refused', 'read_buffer'].map(name=>
        [name, (/** @type {any[]} */ ...args)=>log.push([name, ...args])]));
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    assert.equal(core.reset(edge, edge), 0);
    const input = new Uint8Array(core.memory.buffer, core.input(), core.capacity());
    /** @param {any} data */
    const replay = data=>{
        input.set(data);
        return core.replay(data.length);
    };
    return { core, replay, input, log };
}

test('JS device and Wasm accept the same records, at most one upload per run', async()=>{
    const { gpu, services } = machine({});
    /** @type {any} */
    const out = {};
    assert.equal(createDirect3D9(services).CreateDevice({ ...PARAMETERS, backBufferWidth: edge,
        backBufferHeight: edge, backBufferFormat: D3DFMT.A8R8G8B8,
        enableAutoDepthStencil: true, autoDepthStencilFormat: D3DFMT.D24S8 }, out), 0);
    const { replay, log, input } = probe();
    for (const scene of scenes)
    {
        const js = runCommands(out.device, scene.bytes, [], name=>assert.fail(name));
        assert.equal(js, scene.calls);
        assert.equal(out.device.Present(), 0);
        await out.device.idle();
        assert.deepEqual(gpu.errors, []);
        log.length = 0;
        assert.equal(replay(scene.bytes), js, scene.name);
        assert.deepEqual(input.subarray(0, scene.bytes.length), scene.bytes);
        assert.equal(log.at(-1)[0], 'submit');
        const draws = log.filter(call=>call[0] === 'draw');
        const needsUpload = draws.length || log.some(call=>call[0] === 'clear_rect');
        assert.equal(log.filter(call=>call[0] === 'upload').length, needsUpload ? 1 : 0);
        if (scene.name === 'depth-blend')
        {
            assert.equal(draws.length, 3);
            assert.equal(draws[0][7], draws[1][7], 'unchanged uniforms are reused');
        }
        for (const [, , , vertex, , , , uniform] of draws)
        {
            // Beside the uniforms, or the calls after it would be sent along.
            assert.ok(vertex >= scene.bytes.length);
            assert.equal(uniform % 256, 0);
            assert.ok(uniform >= scene.bytes.length);
        }
    }
});

test('split batches retain state, unsupported records roll back and submit nothing', ()=>{
    const { replay, log } = probe();
    const begin = record('BeginScene');
    const end = record('EndScene');
    const clear = record('Clear', 0, 0, 1, 0xff00ffff, 0, 0);
    assert.equal(replay(bytes(begin, clear, [0xffffffff, 8])), -2);
    assert.deepEqual(log, []);
    assert.equal(replay(bytes(begin)), 1);
    assert.equal(replay(bytes(begin)), -1);
    assert.equal(replay(bytes(end)), 1);
    assert.deepEqual(log, []);
});

test('an odd 16-bit index count consumes its padding and fans are triangulated', ()=>{
    const { replay, log, input } = probe();
    /** @param {any} name */
    const testScene = name=>{
        log.length = 0;
        /** @type {any} */
        const scene = scenes.find(item=>item.name === name);
        assert.equal(replay(scene.bytes), scene.calls);
        return log.find(call=>call[0] === 'draw');
    };
    const [, , , vertex, indices, type, count] = testScene('index16-padded');
    assert.deepEqual([vertex - indices, type, count], [8, 1, 3]);
    const [, , , , fan, kind, n] = testScene('indexed-fan');
    assert.equal(kind, 2);
    assert.deepEqual([...new Uint32Array(input.buffer, input.byteOffset + fan, n)],
        [0, 1, 3, 0, 3, 2]);
});

test('rejects short records, invalid indices, overflow and excessive runs before GPU imports', ()=>{
    const { core, replay, log } = probe();
    const begin = commandSlot('BeginScene');
    for (const words of [[begin], [begin, 0], [begin, 9], [begin, 0xfffffffc]])
    {
        assert.equal(replay(bytes(words)), -1);
    }
    assert.equal(core.replay(core.capacity() + 4), -1);
    assert.equal(core.replay(3), -1);
    /** @type {any} */
    const scene = scenes.find(item=>item.name === 'index16-padded');
    for (const offset of [3, 4, 5, 9, 10])
    {
        const damaged = scene.bytes.slice();
        const words = new Uint32Array(damaged.buffer);
        const start = words.indexOf(commandSlot('DrawIndexedPrimitiveUP'));
        assert.ok(start > 0);
        words[start + offset] = 0xffffffff;
        assert.equal(replay(damaged), -1);
    }
    const clear = record('Clear', 0, 0, 1, 0, 0, 0);
    assert.equal(replay(bytes(...Array(4097).fill(clear))), -3);
    assert.deepEqual(log, []);
});

test('storages past 4 GiB are told from one another, two of them 4 GiB apart', ()=>{
    const { core } = probe();
    const [first, second] = [0x140001000, 0x140001000 + 2 ** 32];
    assert.equal(core.create_vertex_buffer(7, 40, 520, 0, 0), 0);
    assert.equal(core.add_storage(7, first, 1), 0);
    assert.equal(core.add_storage(7, second, 0), 0);
    assert.equal(core.add_storage(7, second, 0), -1, 'there already');
    const [one, two] = [first, second].map(address=>core.lock(7, 0, 0, 16, address));
    assert.ok(one > 0 && two > 0 && one !== two);
    assert.equal(core.lock(7, 0, 0, 16, first % 2 ** 32), -1, 'its low half names neither');
    assert.equal(core.unlock(7, first), 0);
    assert.equal(core.unlock(7, second), 0);
    assert.equal(core.unlock(7, second), -1, 'each its own locks');
});

test('nested locks merge dirty ranges and read-only locks never upload', ()=>{
    const { core, log } = probe();
    assert.equal(core.create_vertex_buffer(7, 37, 520, 0, 0), 0);
    assert.deepEqual(log.shift(), ['make_buffer', 1, 40, 0]);
    assert.equal(core.create_vertex_buffer(7, 37, 520, 0, 0), -1);
    assert.equal(core.create_index_buffer(12, 12, 0, 100, 0), -2);
    assert.equal(core.create_index_buffer(12, 12, 0, 101, 3), -1);
    assert.equal(core.lock(7, 36, 2, 0), -1);
    assert.equal(core.lock(7, 37, 0, 0), -1);
    const ptr = core.lock(7, 21, 0, 0x1000);
    assert.ok(ptr > 0);
    assert.equal(core.locked_size(), 16);
    new Uint8Array(core.memory.buffer, ptr, 16).fill(42);
    assert.equal(core.lock(7, 13, 3, 0), ptr - 8);
    assert.equal(core.lock(7, 0, 0, 16), ptr - 21);
    assert.equal(core.release_buffer(7), -1);
    assert.equal(core.unlock(7), 0);
    assert.equal(core.unlock(7), 0);
    assert.deepEqual(log, []);
    assert.equal(core.unlock(7), 0);
    assert.deepEqual(log.shift(), ['write_buffer', 1, 12, ptr - 9, 28, 1, 12, 40]);
    assert.equal(core.unlock(7), -1);
    assert.equal(core.lock(7, 21, 1, 16), ptr);
    assert.equal(new Uint8Array(core.memory.buffer)[ptr], 42);
    assert.equal(core.unlock(7), 0);
    assert.deepEqual(log, []);
    assert.equal(core.release_buffer(7), 0);
    assert.equal(core.create_index_buffer(7, 38, 0, 101, 1), 0);
    assert.equal(core.lock(7, 21, 1, 16), ptr);
    assert.equal(new Uint8Array(core.memory.buffer)[ptr], 0);
    assert.equal(core.unlock(7), 0);
});

/** @param {any} core @param {any} records @param {any} [ids] */
function send(core, records, ids){
    const data = bytes(...records);
    new Uint8Array(core.memory.buffer, core.input(), data.length).set(data);
    if (!ids)
    {
        return core.replay(data.length);
    }
    new Uint32Array(core.memory.buffer, core.objects(), ids.length).set(ids);
    return core.replay_objects(data.length, ids.length);
}

const bind = record('SetStreamSource', 0, 17, 0, 20);
const unbind = record('SetStreamSource', 0, 0, 0, 0);
const draw = record('DrawPrimitive', 4, 0, 1);
const setup = [record('SetFVF', 0x44), record('BeginScene')];

test('a live binding outlasts Release and reusing a token does not change it', ()=>{
    const { core, log } = probe();
    assert.equal(core.create_vertex_buffer(17, 60, 0, 0, 0), 0);
    assert.equal(send(core, [...setup, bind]), 3);
    assert.equal(core.release_buffer(17), 0);
    assert.equal(core.lock(17, 0, 0, 0), -1);
    assert.equal(core.create_vertex_buffer(17, 60, 0, 0, 0), 0);
    assert.equal(send(core, [draw, bind, draw]), 3);
    assert.deepEqual(log.filter(row=>row[0] === 'draw').map(row=>row.at(-4)), [1, 2]);
    assert.deepEqual(log.at(-1), ['drop_buffer', 1]);
    assert.equal(send(core, [unbind]), 1);
    assert.equal(send(core, [draw]), -1);
    assert.equal(core.release_buffer(17), 0);
    assert.deepEqual(log.at(-1), ['drop_buffer', 2]);
});

test('bad object lists, locked draws and malformed ranges do not submit or rebind', ()=>{
    const { core, log } = probe();
    assert.equal(core.create_vertex_buffer(17, 60, 520, 322, 0), 0);
    assert.equal(core.create_index_buffer(18, 8, 520, 101, 0), 0);
    assert.equal(core.add_storage(17, 0x1000, 1), 0);
    assert.equal(core.add_storage(17, 0x2000, 0), 0);
    assert.equal(core.add_storage(17, 0x2000, 0), -1);
    const index = record('SetIndices', 18);
    assert.equal(send(core, [...setup, bind, index]), 4);
    const ptr = core.lock(17, 0, 0, 16);
    assert.ok(ptr > 0);
    assert.equal(send(core, [draw]), -1);
    assert.equal(core.unlock(17), 0);
    const ip = core.lock(18, 0, 0, 0);
    new Uint16Array(core.memory.buffer, ip, 4).set([0xffff, 2, 3, 4]);
    assert.equal(core.unlock(18), 0);
    log.length = 0;
    for (const ids of [[], [123], [17, 18], [18]])
    {
        assert.equal(send(core, [bind], ids), -1);
    }
    assert.equal(send(core, [record('DrawPrimitive', 4, 1, 1)]), -1);
    /** @param {number} base @param {number} start */
    const dip = (base, start)=>record('DrawIndexedPrimitive', 4, base, 2, 3, start, 1);
    for (const bad of [dip(-5, 1), dip(1, 1), dip(-2, 2), dip(0, 0xffffffff)])
    {
        assert.equal(send(core, [bad]), -1);
    }
    const rename = record('Buffer.Rename', 17, 0x2000);
    assert.equal(send(core, [rename, draw, [0xffffffff, 8]]), -2);
    assert.equal(core.lock(17, 0, 0, 16), ptr);
    assert.equal(core.unlock(17), 0);
    assert.deepEqual(log, []);
    assert.equal(send(core, [dip(-2, 1), rename, draw]), 3);
    /** @type {any} */
    const draws = log.filter(row=>row[0] === 'draw');
    assert.deepEqual(draws.map((/** @type {any} */ row)=>row.slice(-4)),
        [[1, 0, 0, 0], [3, 0, 0, 0]]);
    const normalized = new Uint32Array(core.memory.buffer, core.input() + draws[0][4], 3);
    assert.deepEqual([...normalized], [0, 1, 2]);
    assert.notEqual(core.lock(17, 0, 0, 16), ptr);
    assert.equal(core.unlock(17), 0);
});

test('UP unbinds stream zero and unsupported declaration draws fail before GPU work', ()=>{
    const { core, log } = probe();
    assert.equal(core.create_vertex_buffer(17, 60, 0, 0, 0), 0);
    const up = record('DrawPrimitiveUP', 4, 1, 1, 20, ...Array(15).fill(0));
    assert.equal(send(core, [...setup, bind, up]), 4);
    assert.equal(send(core, [draw]), -1);
    const elements = Uint32Array.of(0, 2, 0xc0000, 0xa0004, 1, 0x6000a, 255, 17);
    new Uint32Array(core.memory.buffer, core.decl_input(), elements.length).set(elements);
    assert.equal(core.create_declaration(22, elements.byteLength), 0);
    assert.equal(send(core, [record('SetVertexDeclaration', 22), bind]), 2);
    log.length = 0;
    // A tangent is shader-only, so the fixed path needs no stream one.
    assert.equal(send(core, [draw]), 1);
    assert.equal(log.filter(entry=>entry[0] === 'draw').length, 1);
    // BLENDWEIGHT is a genuine unsupported fixed input. Preserve the
    // transactional rejection test with this declaration instead.
    elements[5] = 0x1000a;
    new Uint32Array(core.memory.buffer, core.decl_input(), elements.length).set(elements);
    assert.equal(core.create_declaration(23, elements.byteLength), 0);
    assert.equal(send(core, [record('SetVertexDeclaration', 23), bind]), 2);
    log.length = 0;
    assert.equal(send(core, [draw]), -2);
    assert.equal(core.release_declaration(23), 0);
    assert.equal(core.release_declaration(22), 0);
    assert.equal(core.release_declaration(22), -1);
    assert.deepEqual(log, []);
});

test('VS and PS have separate register files, shader lifetimes and transactional writes', ()=>{
    const { core, log } = probe();
    assert.equal(core.register_shader(22, 0, 256), 0);
    assert.equal(core.register_shader(22, 1, 224), 0);
    assert.equal(core.register_shader(23, 1, 225), -1);
    const vs = record('SetVertexShader', 22);
    const ps = record('SetPixelShader', 22);
    const pattern = [0x80000000, 0x7fa03456, 0x7fc01234, 0xffffffff];
    const set = record('SetVertexShaderConstantF', 255, 0x1000, 1, ...pattern);
    const pixel = record('SetPixelShaderConstantF', 223, 0x2000, 1, 1, 2, 3, 4);
    assert.equal(send(core, [vs, ps, set, pixel]), 4);
    assert.equal(core.bound_shader(0), 22);
    assert.equal(core.bound_shader(1), 22);
    assert.equal(core.release_shader(22, 1), -1);
    assert.equal(send(core, [record('SetVertexShaderConstantF', 256, 1, 0)]), 1);
    for (const bad of [record('SetPixelShaderConstantF', 224, 1, 1, ...pattern),
        record('SetVertexShaderConstantF', 255, 1, 1, 0), record('SetPixelShader', 55),
        record('SetPixelShaderConstantF', 0xffffffff, 1, 0)])
    {
        assert.equal(send(core, [record('SetVertexShader', 0),
            record('SetVertexShaderConstantF', 255, 1, 1, 0, 0, 0, 0), bad]), -1);
        assert.equal(core.bound_shader(0), 22);
    }
    /** @param {number} stage @param {number} n */
    const file = (stage, n)=>new Uint32Array(core.memory.buffer, core.constant_words(stage), n * 4);
    assert.deepEqual([...file(0, 256).slice(-4)], pattern);
    assert.deepEqual([...file(1, 224).slice(-4)], [1, 2, 3, 4]);
    assert.equal(send(core, [record('SetVertexShader', 0), record('SetPixelShader', 0)]), 2);
    assert.equal(core.release_shader(22, 1), 0);
    assert.equal(core.release_shader(22, 0), 0);
    assert.deepEqual(log, []);
});

test('Wine stream_test accepts multiple INDEXEDDATA streams even with no stream zero', ()=>{
    const { core, log } = probe();
    assert.equal(core.register_shader(7, 0, 0), 0);
    assert.equal(core.register_shader(8, 1, 0), 0);
    for (const [id, size] of [[11, 48], [12, 64], [13, 48]])
    {
        assert.equal(core.create_vertex_buffer(id, size, 0, 0, 0), 0);
    }
    assert.equal(core.create_index_buffer(14, 12, 0, 101, 0), 0);
    const ptr = core.lock(14, 0, 0, 0);
    new Uint16Array(core.memory.buffer, ptr, 6).set([0, 1, 2, 2, 1, 3]);
    assert.equal(core.unlock(14), 0);
    /** @param {number} n @param {number} v */
    const freq = (n, v)=>record('SetStreamSourceFreq', n, v);
    /** @param {number} n @param {number} id @param {number} step */
    const bindAt = (n, id, step)=>record('SetStreamSource', n, id, 0, step);
    for (const [id, pos, color, shift, instances] of [[17, 0, 1, 2, 4], [18, 2, 3, 1, 3]])
    {
        const decl = Uint32Array.of(pos, 2, color, 0xa0003, shift, 0x50002, 255, 17);
        new Uint32Array(core.memory.buffer, core.decl_input(), decl.length).set(decl);
        assert.equal(core.create_declaration(id, decl.byteLength), 0);
        const run = [record('SetVertexShader', 7), record('SetPixelShader', 8),
            record('SetVertexDeclaration', id), record('SetIndices', 14), bindAt(0, 0, 0),
            freq(0, 0x40000000 + instances), bindAt(pos, 11, 12), freq(color, 0x40000004),
            bindAt(color, 12, 16), freq(shift, 0x80000001), bindAt(shift, 13, 12),
            record('DrawPrimitive', 4, 0, 1), record('DrawIndexedPrimitive', 4, 0, 0, 4, 0, 2)];
        if (pos !== 0)
        {
            run.splice(6, 0, freq(pos, 0x40000004));
        }
        log.length = 0;
        assert.equal(send(core, run), run.length);
        const draws = log.filter(call=>call[0] === 'draw');
        assert.equal(draws.length, 2);
        assert.equal(draws[1][2], pos === 0 ? 12 : 0);
    }
});

test('Crysis streamed indexed draws reuse the upload arena after complete validation', ()=>{
    const { core, log } = probe();
    assert.equal(core.register_shader(7, 0, 256), 0);
    assert.equal(core.register_shader(8, 1, 224), 0);
    assert.equal(core.create_vertex_buffer(17, 60, 0, 0, 0), 0);
    assert.equal(core.create_index_buffer(18, 6, 0, 101, 0), 0);
    const ids = [17, 18, 7, 8];
    const records = [...setup, bind, record('SetIndices', 18),
        record('SetVertexShader', 7), record('SetPixelShader', 8)];
    const indexed = record('DrawIndexedPrimitive', 4, 0, 0, 3, 0, 1);
    // Fewer than 4096 draws, but enough constants to fill the 4 MiB upload twice.
    for (let i = 1; i <= 1240; i++)
    {
        records.push(record('SetVertexShaderConstantF', 0, 1, 1, i, 0, 0, 0),
            record('SetPixelShaderConstantF', 0, 1, 1, 0, i, 0, 0), indexed);
    }
    const before = core.memory.buffer.byteLength;
    log.length = 0;
    assert.equal(send(core, [...records, [0xffffffff, 8]], ids), -2);
    assert.equal(core.bound_shader(0), 0);
    assert.equal(send(core, records, [...ids, 0]), -1);
    assert.deepEqual(log, [], 'invalid suffix cannot publish an earlier part');
    assert.equal(send(core, records, ids), records.length);
    assert.equal(core.memory.buffer.byteLength, before);
    assert.equal(core.bound_shader(0), 7);
    assert.equal(core.bound_shader(1), 8);
    assert.equal(log.filter(row=>row[0] === 'draw').length, 1240);
    /** @type {any} */
    const uploads = log.filter(row=>row[0] === 'upload');
    assert.ok(uploads.length >= 3);
    assert.equal(log.filter(row=>row[0] === 'submit').length, uploads.length);
    for (const [, ptr, size, offset] of uploads)
    {
        assert.equal(ptr, core.input() + offset);
        assert.ok(size + offset <= 2 * core.capacity());
    }
    assert.equal(send(core, [indexed], []), 1, 'state survives into the next batch');
});

test('a live packet crossing the command limit preserves order and final COM references', ()=>{
    const { core, log } = probe();
    const changes = core.com_changes();
    /** @param {any} n */
    const clear = n=>record('Clear', 0, 0, 1, n, 0, 0);
    const records = Array.from({ length: 4200 }, (_, i)=>clear(i & 255));
    const set = record('SetStreamSource', 0, 17, 0, 20);
    assert.equal(core.create_vertex_buffer(17, 60, 0, 0, 0), 0);
    log.length = 0;
    assert.equal(send(core, [set, ...records, set], [17, 17]), records.length + 2);
    const outputs = log.filter(row=>row[0] === 'clear');
    assert.equal(outputs.length, records.length);
    assert.ok(outputs.every((row, i)=>Math.round(row[4] * 255) === (i & 255)));
    assert.equal(log.filter(row=>row[0] === 'submit').length, 2);
    const words = new Uint32Array(core.memory.buffer, changes, 6);
    assert.equal(words[0], 1);
    assert.equal(words[2], 1, 'COM names the last reference in the original list');
});

test('draws snapshot only changed stage prefixes, with a viewport tail on VS', ()=>{
    const { core, log } = probe();
    assert.equal(core.register_shader(7, 0, 2), 0);
    assert.equal(core.register_shader(8, 1, 3), 0);
    assert.equal(core.create_vertex_buffer(17, 60, 0, 0, 0), 0);
    assert.equal(send(core, [...setup, bind, record('SetVertexShader', 7)]), 4);
    assert.equal(send(core, [draw]), -2, 'no mixed fixed stage fallback');
    const set = record('SetPixelShaderConstantF', 2, 1, 1, 1, 2, 3, 4);
    const viewport = record('SetViewport', 1, 0, 0, 64, 32, 0, 0x3f800000);
    const run = [record('SetPixelShader', 8), set, draw, set, draw,
        record('SetVertexShaderConstantF', 40, 1, 1, 11, 12, 13, 14), draw,
        record('SetPixelShaderConstantF', 2, 1, 1, 9, 8, 7, 6), draw, viewport, draw];
    assert.equal(send(core, run), run.length);
    const offsets = log.filter(row=>row[0] === 'draw').map(row=>[row[7], row.at(-5)]);
    assert.equal(offsets.length, 5);
    assert.deepEqual(offsets[0], offsets[1]);
    assert.deepEqual(offsets[0], offsets[2]);
    assert.equal(offsets[2][0], offsets[3][0]);
    assert.notEqual(offsets[2][1], offsets[3][1]);
    assert.notEqual(offsets[3][0], offsets[4][0]);
    assert.equal(offsets[3][1], offsets[4][1]);
    /** @param {any} type @param {any} at */
    const vector = (type, at)=>[...new type(core.memory.buffer, core.input() + at + 32, 4)];
    assert.deepEqual(vector(Uint32Array, offsets[0][1]), [1, 2, 3, 4]);
    assert.deepEqual(vector(Uint32Array, offsets[3][1]), [9, 8, 7, 6]);
    assert.deepEqual(vector(Float32Array, offsets[0][0]), [2 / edge, -2 / edge, 0, 0]);
    assert.deepEqual(vector(Float32Array, offsets[4][0]), [2 / 64, -2 / 32, 0, 0]);
});

test('capture audit observes object order without rendering or accepting unknown slots', ()=>{
    const { core, log, input } = probe();
    const counts = new Uint32Array(core.memory.buffer, core.audit_counts(), 266);
    const ids = new Uint32Array(core.memory.buffer, core.objects(), 4);
    ids.set([55, 66, 77, 0]);
    const data = bytes(record('SetTexture', 0, 0), record('SetVertexShader', 0),
        record('SetPixelShader', 0), record('SetVertexShaderConstantF', 4, 1, 1, 1, 2, 3, 4),
        draw, record('SetPixelShader', 0), draw);
    input.set(data);
    assert.equal(core.audit(data.length, 3), -1);
    assert.equal(core.audit(data.length, 4), 7);
    assert.equal(counts[commandSlot('SetTexture')], 1);
    assert.deepEqual([...counts.slice(256)], [1, 2, 1, 0, 1, 0, 5, 0, 1, 2]);
    input.set(bytes(draw, [255, 8]));
    assert.equal(core.audit(draw.length * 4 + 8, 0), -2);
    assert.equal(counts[257], 2);
    assert.equal(core.bound_shader(0), 0);
    assert.deepEqual(log, []);
});

test('overlapping float ranges survive multi-run updates like the D3D9 JS device', ()=>{
    const { services } = machine({});
    /** @type {any} */
    const out = {};
    assert.equal(createDirect3D9(services).CreateDevice(PARAMETERS, out), 0);
    const { core, replay, log } = probe();
    for (let pass = 0; pass < 16; pass++)
    {
        const run = [];
        for (let step = 0; step < 29; step++)
        {
            const pixel = (pass + step) % 2;
            const count = 1 + (step * 5 + pass) % 11;
            const start = (pass * 39 + step * 31) % ((pixel ? 224 : 256) - count + 1);
            const payload = Array.from({ length: count * 4 }, (_, n)=>
                (n % 2 ? 0xbf800000 : 0x3f800000) + pass * 4096 + step * 64 + n);
            run.push(record(pixel ? 'SetPixelShaderConstantF' : 'SetVertexShaderConstantF',
                start, 0xdeadbeef, count, ...payload));
        }
        const data = bytes(...run);
        const js = runCommands(out.device, data, [], name=>assert.fail(name));
        assert.equal(replay(data), js);
        for (const [which, total] of [['Vertex', 256], ['Pixel', 224]])
        {
            /** @type {any} */
            const read = {};
            assert.equal(out.device['Get' + which + 'ShaderConstantF'](0, total, read), 0);
            const actual = new Float32Array(core.memory.buffer,
                core.constant_words(Number(which === 'Pixel')), /** @type {any} */ (total) * 4);
            assert.deepEqual(actual, read.values);
        }
    }
    assert.deepEqual(log, []);
});

/** @param {any} core @param {any} words */
function translate(core, words, layout = 0){
    new Uint32Array(core.memory.buffer, core.token_input(), words.length).set(words);
    const length = core.compile_shader(words.length, layout);
    const meta = new Uint32Array(core.memory.buffer, core.wgsl_meta(), 40).slice();
    const text = length > 0 ? new TextDecoder().decode(new Uint8Array(
        core.memory.buffer, core.wgsl(), length)) : '';
    return { length, meta, text };
}

test('SM2 relative addressing preserves local DEF values and reserves the VS viewport', ()=>{
    const { core, log } = probe();
    const { text, meta } = translate(core, [0xfffe0200,
        0x0200001f, 0x80000000, 0x900f0000, // dcl_position v0
        0x05000051, 0xa00f0002, 0, 0, 0, 0x3f800000,
        0x0200002e, 0xb0010000, 0x90000000, // mova a0.x, v0.x
        0x03000001, 0xc00f0000, 0xa0e42001, 0xb0000000, // mov oPos, c[a0.x+1]
        0xffff], 0x02);
    assert.deepEqual([...meta.slice(0, 4)], [256, 0, 4, 0]);
    assert.match(text, /if\(n==2\)\{return def2\(\);/);
    assert.match(text, /loadC\(1\+i32\(addr.x\)\)/);
    assert.match(text, /c\[256\]\.xy/);
    assert.deepEqual(log, []);
});

test('SM2 PS sampler bindings, partial precision and projective texture lookup', ()=>{
    const { core } = probe();
    const { text, meta } = translate(core, [0xffff0200,
        0x0200001f, 0x80000000, 0xb02f0000,
        0x0200001f, 0x90000000, 0xa00f0803,
        0x03010042, 0x800f0000, 0xb0e40000, 0xa0e40803,
        0x02000001, 0x800f0800, 0x80e40000, 0xffff]);
    assert.deepEqual([...meta.slice(0, 4)], [0, 1, 4, 1]);
    assert.equal(meta[8], 0x100203);
    assert.match(text, /@group\(2\) @binding\(0\) var tex3:texture_2d/);
    assert.match(text, /textureSample\(tex3,samp3,s0.xy\/s0.w\)/);
});

test('SM2 arithmetic, NOP and matrix register spans', ()=>{
    const { core } = probe();
    for (const [op, rows] of [[20, 4], [21, 3], [22, 4], [23, 3], [24, 2]])
    {
        /** @param {any} n */
        const shader = n=>[0xfffe0200, 0x03000000 | op, 0xc00f0000, 0xa0e40000,
            0xa0e40000 + n, 0xffff];
        const { text, meta } = translate(core, shader(7));
        assert.equal(meta[0], 7+rows);
        assert.equal(text.match(/dot\(/g)?.length, rows);
        assert.equal(text.includes('dot(s0.xyz'), op >= 22);
        assert.ok(translate(core, shader(257-rows)).length < 0);
    }
    const args = [0xa0e40000, 0x80e40001, 0x80e40002];
    for (const [op, count] of [[16, 1], [17, 2], [33, 2], [34, 3], [78, 1], [79, 1]])
    {
        const { length } = translate(core, [0xfffe0200, 0,
            ((count+1) << 24) | op, 0xc00f0000, ...args.slice(0, count), 0xffff]);
        assert.ok(length > 0, 'opcode ' + op);
    }
});

test('SM3 SINCOS single source and explicit TEXLDD gradients', ()=>{
    const { core } = probe();
    const { text } = translate(core, [0xffff0300,
        0x0200001f, 0x90000000, 0xa00f0803,
        0x02000025, 0x80030000, 0xa0000000,
        0x0500005d, 0x800f0800, 0x80e40000, 0xa0e40803, 0xa0e40001, 0xa0e40002, 0xffff]);
    assert.match(text, /cos\(s0.x\),sin\(s0.x\)/);
    assert.match(text, /textureSampleGrad\(tex3,samp3,s0.xy,s2.xy,s3.xy\)/);
});

test('stage projection divides TEX and TEXBEM by w only before ps_1_4', ()=>{
    const { core } = probe();
    for (const minor of [1, 2, 3])
    {
        const { text } = translate(core, [0xffff0100 + minor, 66, 0xb00f0000,
            67, 0xb00f0001, 0xb0e40000, 1, 0x800f0000, 0xb0e40001, 65535]);
        assert.match(text, /stageUV\(arg.t0,0u\)/);
        assert.match(text, /stageUV\(arg.t1,1u\)/);
        assert.match(text, /select\(uv\/uv.w,vec4f\(0.0\),uv.w==0.0\)/);
    }
    const { text } = translate(core, [0xffff0104, 66, 0x800f0000, 0xb0e40000, 65535]);
    assert.match(text, /textureSample/);
    assert.doesNotMatch(text, /stageUV/);
});

test("ps_1_4's _dz and _dw divide x and y, by 1.0's answer over zero, and nowhere else", ()=>{
    const { core } = probe();
    // texld r0, t0_dw.xyw; texcrd r1.rg, t1_dw.xyw; phase; texld r2, r0_dz; mov r0, r2
    const words = [0xffff0104, 66, 0x800f0000, 0xbaf40000, 64, 0x80030001, 0xbaf40001, 0xfffd,
        66, 0x800f0002, 0x89e40000, 1, 0x800f0000, 0x80e40002, 65535];
    const { length, text } = translate(core, words);
    assert.ok(length > 0, String(length));
    for (const [from, over] of [['arg.t0.xyww', 'w'], ['arg.t1.xyww', 'w'], ['r0', 'z']])
    {
        assert.ok(text.includes(`let s0=vec4f(select(${from}.xy/${from}.${over},vec2f(1.0),${
            from}.${over}==0.0),0.0,1.0);`), text);
    }
    assert.equal(translate(core, [0xffff0104, 1, 0x800f0000, 0x89e40000, 65535]).length, -4,
        'mov takes none');
    assert.equal(translate(core, [0xffff0200, 0x0200001f, 0x90000000, 0xa00f0800,
        0x0200001f, 0x80000000, 0xb00f0000, 0x03000042, 0x800f0000, 0xbae40000, 0xa0e40800,
        0x02000001, 0x800f0800, 0x80e40000, 65535]).length, -4, 'nor ps_2_0');
});

test('texture matrices and projection bits are snapshotted across mixed draws', ()=>{
    const { core, log } = probe();
    assert.equal(core.register_shader(8, 1, 0), 0);
    const geometry = record('DrawPrimitiveUP', 4, 1, 1, 20, ...Array(15).fill(0));
    /** @param {any} value */
    const flags = value=>record('SetTextureStageState', 2, 24, value);
    const matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0.25, 0, 2, 0, 0, 0, 0, 1];
    const commands = [record('BeginScene'), record('SetFVF', 0x102),
        record('SetPixelShader', 8), record('SetTextureStageState', 2, 11, 0),
        flags(3), geometry, record('SetTransform', 18, 1, ...matrix.map(word)), geometry,
        flags(0x103), geometry, flags(0x100), geometry, record('EndScene')];
    assert.equal(send(core, commands), commands.length);
    const draws = log.filter(row=>row[0] === 'draw');
    /** @param {any} row @param {number} start @param {number} n */
    const words = (row, start, n)=>new Uint32Array(core.memory.buffer,
        core.input() + row[7] + start*4, n);
    assert.deepEqual(draws.map(row=>new Float32Array(core.memory.buffer,
        core.input()+row.at(-5), 4)[3]), [0, 0, 4, 4]);
    assert.deepEqual([...words(draws[2], 136, 4)], [0, 2, 3, 256]);
    assert.deepEqual([...words(draws[3], 136, 4)], [0, 2, 0, 256]);
    assert.equal(words(draws[0], 192, 16)[10], word(1));
    assert.deepEqual([...words(draws[1], 192, 16)], matrix.map(word));
});

test('SM1 dependent texture reads carry their source, stage and luminance', ()=>{
    const { core } = probe();
    for (const op of [67, 68, 69, 70, 82, 83, 85])
    {
        const { text, meta } = translate(core, [0xffff0103, 66, 0xb00f0000,
            op, 0xb00f0001, 0xb0e40000, 1, 0x800f0000, 0xb0e40001, 65535]);
        assert.equal(meta[1], op === 85 ? 1 : 2);
        if (op === 67 || op === 68)
        {
            assert.match(text, /bank.bump\[2\]/);
            assert.match(text, /let src=r16/);
            assert.equal(text.includes('saturate(src.z'), op === 68);
        }
        else
        {
            assert.doesNotMatch(text, /bank.bump/);
        }
    }
});

test('SM1.4 TEXDEPTH writes the quotient of r5 after a phase boundary', ()=>{
    const { core } = probe();
    const { text, meta } = translate(core, [0xffff0104, 1, 0x800f0005, 0xa0e40000,
        0xfffd, 87, 0x800f0005, 1, 0x800f0000, 0xa0e40001, 65535]);
    assert.equal(meta[3], 65537);
    assert.match(text, /saturate\(r5.x\/r5.y\)/);
    assert.match(text, /@builtin\(frag_depth\)/);
    assert.ok(translate(core, [0xffff0104, 87, 0x800f0000, 65535]).length < 0);
});

test('SM1.4 co-issued CND keeps its comparison where SM1.3 selects source one', ()=>{
    const { core } = probe();
    for (const minor of [3, 4])
    {
        const { text } = translate(core, [0xffff0100 + minor,
            1, 0x80080000, 0xa0ff0000,
            0x40000050, 0x80070000, 0x80e40000, 0xa0e40001, 0xa0e40002, 65535]);
        assert.ok(text);
        assert.equal(text.includes('s0>vec4f(0.5)'), minor === 4);
    }
});

test('malformed shader streams, unsupported operations and control flow fail closed', ()=>{
    const { core, log } = probe();
    const mov = [0x02000001, 0x800f0800, 0xa0e40000];
    for (const words of [
        [0xffff0101, ...mov, 0xffff], [0xffff0200, ...mov], [0xffff0200, ...mov, 0xffff, 0xffff],
        [0xffff0200, ...mov, 0x01000000, 0x80000000, 0xffff],
        [0xffff0200, ...mov, 42, 0xffff],
        [0xffff0200, 0x02010029, 0xa0000000, 0xa0000000, ...mov, 0xffff],
        [0xffff0200, 0x03000042, 0x800f0800, 0xa0e40000, 0xa0e40803, 0xffff],
        [0xffff0200, 0x02000001, 0x800f0800, 0xa0e400e0, 0xffff],
        [0xffff0200, 0x02000001, 0x800f0800, 0xa2e40000, 0xffff],
        [0xfffe0300, 0x02000001, 0x800f0000, 0xa0e40000, 0xffff],
    ])
    {
        assert.ok(translate(core, words).length < 0);
    }
    assert.ok(core.compile_shader(core.token_limit() + 1, 0) < 0);
    assert.deepEqual(log, []);
});

test('a typed VS rejects a conflicting FVF before submitting a draw', ()=>{
    const { core, log } = probe();
    assert.equal(core.register_shader(1, 0, 0, 0x42), 0);
    assert.equal(core.register_shader(2, 1, 0, 0), 0);
    const stream = record('DrawPrimitiveUP', 4, 1, 1, 20, ...Array(15).fill(0));
    const sequence = [...setup, record('SetVertexShader', 1), record('SetPixelShader', 2)];
    assert.equal(send(core, [...sequence, stream]), -2);
    assert.deepEqual(log, []);
});

function recordingDevice(){
    const { gpu } = machine({});
    return { ...gpu.device, queue: gpu.queue };
}

test('texture transform scenes replay on both command paths', async t=>{
    const { gpu, services, ram } = machine({});
    /** @type {any} */
    const out = {};
    assert.equal(createDirect3D9(services).CreateDevice({ ...PARAMETERS, backBufferWidth: edge,
        backBufferHeight: edge, enableAutoDepthStencil: true,
        autoDepthStencilFormat: D3DFMT.D24S8 }, out), 0);
    const rust = createProbeSync({ ...recordingDevice(), createSampler: services.createSampler },
        wasm, edge, edge);
    t.after(()=>rust.destroy());
    for (const scene of samplerScenes(out.device, ram, RAM_BASE, rust))
    {
        if (!scene.name.startsWith('transform-'))
        {
            continue;
        }
        /** @type {any} */ (scene).prepare();
        assert.equal(runCommands(out.device, scene.bytes, scene.objects,
            name=>assert.fail(name)), scene.calls, scene.name);
        assert.equal(out.device.Present(), 0);
        await out.device.idle();
        assert.deepEqual(gpu.errors, []);
        rust.input.set(scene.bytes);
        assert.equal(rust.replay(scene.bytes.length, scene.ids), scene.calls, scene.name);
        rust.flush();
    }
});

test('partial depth and stencil clears with a NULL render target need no colour output', t=>{
    const device = recordingDevice();
    /** @type {any[]} */
    const pipelines = [];
    const rust = createProbeSync({ ...device, createRenderPipeline(/** @type {any} */ desc){
        pipelines.push(desc);
        return device.createRenderPipeline(desc);
    } }, wasm, edge, edge);
    t.after(()=>rust.destroy());
    rust.setDefaultSurfaces(4, 7);
    rust.createRenderTarget(17, edge, edge, D3DFMT.NULL);
    const partial = record('SetViewport', 1, 5, 6, 32, 24, 0, 0x3f800000);
    const clear = record('Clear', 0, 0, 6, 0, 0x3f000000, 73);
    const commands = [
        record('BeginScene'), record('SetRenderTarget', 0, 17),
        record('SetDepthStencilSurface', 7), partial, clear, clear,
        record('SetRenderTarget', 0, 4), partial, clear, record('EndScene'),
    ];
    const data = bytes(...commands);
    rust.input.set(data);
    assert.equal(rust.replay(data.length), commands.length);
    rust.flush();
    const [depth, colour] = pipelines;
    assert.equal(pipelines.length, 2);
    assert.equal(depth.fragment, undefined);
    assert.equal(depth.depthStencil.depthWriteEnabled, true);
    assert.equal(depth.depthStencil.stencilFront.passOp, 'replace');
    assert.equal(colour.fragment.targets[0].writeMask, 0);
});

test('pass descriptors follow sparse targets and changing clear flags without retaining views',
    ()=>{
        const device = recordingDevice();
        /** @type {any[]} */
        const snapshots = [];
        /** @type {any[]} */
        const saved = [];
        const rust = createProbeSync({ ...device, createCommandEncoder(){
            const encoder = device.createCommandEncoder();
            const begin = encoder.beginRenderPass.bind(encoder);
            encoder.beginRenderPass = (/** @type {any} */ d)=>{
                saved.push(d);
                snapshots.push({
                    colors: d.colorAttachments.map(
                        (/** @type {any} */ c)=>c && [!!c.view, c.loadOp, { ...c.clearValue }]),
                    depth: d.depthStencilAttachment && { ...d.depthStencilAttachment },
                });
                return begin(d);
            };
            return encoder;
        } }, wasm, edge, edge);
        rust.setDefaultSurfaces(4, 7);
        rust.createRenderTarget(17, edge, edge, 21);
        const commands = [
            record('BeginScene'), record('SetRenderTarget', 0, 4), record('SetRenderTarget', 2, 17),
            record('SetDepthStencilSurface', 7),
            record('Clear', 0, 0, 7, 0xffff0000, 0x3f000000, 73),
            record('SetRenderTarget', 2, 0), record('Clear', 0, 0, 4, 0, 0, 9),
            record('SetDepthStencilSurface', 0), record('Clear', 0, 0, 1, 0xff00ff00, 0, 0),
            record('EndScene'),
        ];
        const data = bytes(...commands);
        rust.input.set(data);
        assert.equal(rust.replay(data.length), commands.length);
        rust.flush();
        const [first, second, last] = snapshots;
        const red = [true, 'clear', { r: 1, g: 0, b: 0, a: 1 }];
        assert.deepEqual(first.colors, [red, null, red]);
        assert.ok(first.depth.view);
        assert.equal(first.depth.depthClearValue, 0.5);
        assert.equal(first.depth.stencilClearValue, 73);
        assert.equal(second.colors.length, 1);
        assert.equal(second.colors[0][1], 'load');
        assert.equal(second.depth.depthLoadOp, 'load');
        assert.equal(second.depth.depthClearValue, 1);
        assert.equal(second.depth.stencilClearValue, 9);
        assert.deepEqual(last.colors, [[true, 'clear', { r: 0, g: 1, b: 0, a: 1 }]]);
        assert.equal(last.depth, undefined);
        // A submit fills again the descriptors of the last one.
        rust.input.set(data);
        rust.replay(data.length);
        rust.flush();
        assert.equal(saved[3], saved[0]);
        assert.equal(saved[2].colorAttachments[0].view, null);
        rust.destroy();
    });

test('target changes copy back only the widened pass and refresh reused handles', ()=>{
    const device = recordingDevice();
    /** @type {any[]} */
    const views = [];
    /** @type {any[]} */
    const copies = [];
    const rust = createProbeSync({ ...device, createTexture(/** @type {any} */ desc){
        const texture = device.createTexture(desc);
        // The fixture only exposes extent. Use WebGPU's width and height in resize.
        texture.width = desc.size[0];
        texture.height = desc.size[1];
        return texture;
    }, createCommandEncoder(){
        const encoder = device.createCommandEncoder();
        const begin = encoder.beginRenderPass.bind(encoder);
        const copy = encoder.copyTextureToTexture.bind(encoder);
        encoder.beginRenderPass = (/** @type {any} */ d)=>{
            views.push(d.colorAttachments[0].view);
            return begin(d);
        };
        encoder.copyTextureToTexture =
            (/** @type {any} */ a, /** @type {any} */ b, /** @type {any} */ size)=>{
                copies.push([a.texture, b.texture]);
                return copy(a, b, size);
            };
        return encoder;
    } }, wasm, edge, edge);
    rust.setDefaultSurfaces(4, 7);
    function run(){
        const clear = record('Clear', 0, 0, 1, 0xffff0000, 0, 0);
        const commands = [
            record('BeginScene'), record('SetRenderTarget', 0, 17),
            record('SetDepthStencilSurface', 7), clear,
            record('SetDepthStencilSurface', 0), clear,
            record('SetRenderTarget', 0, 4), clear, record('EndScene'),
        ];
        const data = bytes(...commands);
        rust.input.set(data);
        assert.equal(rust.replay(data.length), commands.length);
        rust.flush();
    }
    rust.createRenderTarget(17, edge / 2, edge / 2, 21);
    run();
    rust.releaseSurface(17);
    rust.createRenderTarget(17, edge, edge, 21);
    run();
    assert.equal(views.length, 6);
    assert.equal(copies.length, 1);
    assert.equal(copies[0][0], views[0].texture);
    assert.equal(copies[0][1], views[1].texture);
    assert.notEqual(views[1], views[3]);
    assert.equal(views[3], views[4]);
    assert.equal(views[2], views[5]);
    rust.destroy();
});

test('direct StretchRect uses the Rust copy and blit paths after COM validation', ()=>{
    const { services } = machine({});
    /** @type {any} */
    const out = {};
    const root = createDirect3D9({ ...services, backend: undefined, renderedElsewhere: true });
    assert.equal(root.CreateDevice(PARAMETERS, out), 0);
    const { device } = out;
    const gpu = recordingDevice();
    const rust =
        createProbeSync({ ...gpu, createSampler: (/** @type {any} */ value)=>value }, wasm, edge,
            edge,
            { comBindings: true });
    resources(device, services.guest, rust, {});
    const /** @type {any} */ a = {}, /** @type {any} */ b = {};
    assert.equal(device.CreateRenderTarget(edge, edge, D3DFMT.A8R8G8B8, false, a), 0);
    assert.equal(device.CreateRenderTarget(edge, edge, D3DFMT.A8R8G8B8, false, b), 0);
    const crop = { left: 3, top: 4, right: 35, bottom: 36 };
    assert.notEqual(device.StretchRect(a.surface, null, b.surface, null, 3), 0);
    assert.equal(rust.stats.stretchCopies, 0);
    assert.equal(device.StretchRect(a.surface, null, b.surface, null, 0), 0);
    assert.equal(device.StretchRect(a.surface, crop, b.surface, crop, 1), 0);
    assert.equal(device.StretchRect(a.surface, null, b.surface, crop, 2), 0);
    assert.equal(device.StretchRect(a.surface, crop, b.surface, null, 1), 0);
    rust.flush();
    assert.equal(rust.stats.stretchCopies, 2);
    assert.equal(rust.stats.stretchDraws, 2);
    rust.destroy();
});

test('resolve object IDs into the current Wasm view across real memory growth', ()=>{
    const rust = createProbeSync(recordingDevice(), wasm, edge, edge);
    const packet = bytes(record('SetStreamSource', 0, 0, 0, 20),
        record('SetStreamSource', 1, 0, 0, 24), record('SetStreamSource', 1, 0, 0, 0));
    const input = rust.input;
    input.set(packet);
    /** @type {any[]} */
    const ids = [];
    assert.equal(
        rust.replay(packet.length, [{ id: 11 }, { id: 12 }, null], (/** @type {any} */ obj)=>{
            ids.push(obj.id);
            rust.createVertexBuffer(obj.id, 1024*1024, 0, 0, 0);
            return obj.id;
        }), 3);
    assert.deepEqual(ids, [11, 12]);
    assert.notEqual(input.buffer, rust.input.buffer);
    assert.throws(()=>rust.replay(packet.length, [1], ()=>-1), RangeError);
    assert.throws(()=>rust.replay(packet.length, { length: 65537 }, ()=>1), /D3D9 error -1/);
    rust.input.set(packet);
    assert.equal(rust.replay(packet.length, [11, 12, 0]), 3);
    rust.destroy();
});

test('deferred submits keep the two runs until a flush', ()=>{
    const rust = createProbeSync(recordingDevice(), wasm, edge, edge);
    for (const scene of scenes.filter(s=>['gradient', 'perspective'].includes(s.name)))
    {
        rust.input.set(scene.bytes);
        assert.equal(rust.replay(scene.bytes.length), scene.calls);
    }
    assert.equal(rust.stats.submits, 0);
    assert.equal(rust.stats.uploads, 0);
    rust.flush();
    rust.flush();
    assert.equal(rust.stats.submits, 1);
    assert.equal(rust.stats.uploads, 1);
    assert.equal(rust.stats.draws, 2);
    rust.destroy();
});

test('Crysis A8 surface locks upload the dirty rectangle with the original row stride', ()=>{
    const { core } = probe();
    const device = { ...recordingDevice(), createSampler: (/** @type {any} */ value)=>value };
    const { services } = machine({});
    const root = createDirect3D9({ ...services, backend: undefined, renderedElsewhere: true });
    const /** @type {any} */ out = {}, /** @type {any} */ made = {},
        /** @type {any} */ surface = {};
    assert.equal(root.CreateDevice(PARAMETERS, out), 0);
    /** @type {any[]} */
    const writes = [];
    /** @type {any[]} */
    const reads = [];
    device.queue = { ...device.queue, writeTexture(dest, src, layout, size){
        const offset = (src.byteOffset ?? 0) + (layout.offset ?? 0);
        const data = new Uint8Array(src.buffer ?? src, offset,
            (size[1] - 1) * layout.bytesPerRow + size[0] * 4);
        writes.push([dest.origin, size, data[3], data.at(-1)]);
    } };
    const images = imageAdapter(device, core, {}, {
        /** @param {...any} args */
        readTexture(/** @type {any[]} */ ...args){
            /** @type {any} */
            const data = /** @type {any} */ (store).readTexture(...args);
            reads.push([data.pitch, data.bytes.length]);
            return data;
        },
    }, { createView(){} }, { createView(){} }, (/** @type {any} */ x)=>x,
    (/** @type {any} */ x)=>x, ()=>{}, ()=>{},
    device.queue.writeTexture);
    const store = resources(out.device, services.guest,
        { ...images.api, setDefaultSurfaces(){} }, {});
    assert.equal(out.device.CreateTexture(1024, 1024, 1, 0, D3DFMT.A8, 1, made), 0);
    const texture = made.texture;
    const state = new Uint32Array(45);
    state[5] = store.identify(texture);
    const ps = { reads: [512], signature: '0' };
    const sample = ()=>images.binding(ps, state, 0, {}, {});
    assert.equal(texture.GetSurfaceLevel(0, surface), 0);
    /** @type {any} */
    const lock = {};
    const area = { left: 43, top: 25, right: 54, bottom: 43 };
    const update = ()=>{
        assert.equal(surface.surface.LockRect(lock, area, 0), 0);
        const pixels = services.guest.view(lock.pBits, 17 * lock.Pitch + 11);
        pixels[0] = 50;
        pixels[pixels.length - 1] = 121;
        assert.equal(surface.surface.UnlockRect(), 0);
    };
    update();
    const first = sample();
    assert.deepEqual(reads.splice(0), [[1024, 1048576]]);
    writes.length = 0;
    update();
    assert.equal(sample(), first);
    assert.deepEqual(reads, [[1024, 17 * 1024 + 11]]);
    assert.deepEqual(writes, [[[43, 25, 0], [11, 18, 1], 50, 121]]);
    assert.equal(sample(), first);
    assert.equal(writes.length, 1);
    surface.surface.release();
});

test('dirty mip rectangles merge, scale outwards and yield to a whole invalidation', ()=>{
    const { core } = probe();
    const device = { ...recordingDevice(), createSampler: (/** @type {any} */ value)=>value };
    /** @type {any[]} */
    const reads = [];
    const images = imageAdapter(device, core, {}, {
        /** @param {...any} args */
        readTexture(/** @type {any[]} */ ...args){ reads.push(args); },
    }, { createView(){} }, { createView(){} }, (/** @type {any} */ x)=>x,
    (/** @type {any} */ x)=>x);
    const state = new Uint32Array(45);
    state[5] = 12;
    const sample = ()=>images.binding({ reads: [512], signature: '0' }, state, 0, {}, {});
    images.api.createTexture(12, 32, 32, 4, 0, 21, 1);
    sample();
    reads.length = 0;
    const a = { left: 3, top: 5, right: 7, bottom: 13 };
    const b = { left: 2, top: 3, right: 11, bottom: 14 };
    images.api.invalidateTexture(12, 0, 0, a);
    images.api.invalidateTexture(12, 0, 0, b);
    images.api.invalidateTexture(12, 1, 0, a, true);
    images.api.invalidateTexture(12, 2, 0, a, true);
    images.api.invalidateTexture(12, 2);
    images.api.invalidateTexture(12, 2, 0, a, true);
    images.api.invalidateTexture(12, 3, 0, a, true);
    sample();
    assert.deepEqual(reads, [[12, 0, 0, 2, 3, 9, 11], [12, 1, 0, 1, 2, 3, 5],
        [12, 2, 0], [12, 3, 0]]);
});

test('visible mip levels stay ready until invalidated or exposed by LOD', ()=>{
    const { core } = probe();
    /** @type {any[]} */
    const reads = [];
    const device = { ...recordingDevice(), createSampler: (/** @type {any} */ value)=>value };
    /** @type {any} */
    const stats = {};
    const images = imageAdapter(device, core, stats, {
        /** @param {any} id @param {any} level */
        readTexture(id, level){ reads.push([id, level]); },
    }, { createView(){} }, { createView(){} }, (/** @type {any} */ x)=>x,
    (/** @type {any} */ x)=>x, ()=>{},
    ()=>device.createCommandEncoder());
    const ps = { reads: [512], signature: '0' };
    const state = new Uint32Array(45);
    state[5] = 12;
    const sample = ()=>images.binding(ps, state, 0, {}, {});
    images.api.createTexture(12, 4, 4, 3, 0, 21, 1);
    images.api.setLOD(12, 1);
    const first = sample();
    images.api.setLOD(12, 1);
    images.api.invalidateTexture(12, 0);
    assert.equal(first, sample());
    assert.deepEqual(reads, [[12, 1], [12, 2]]);
    images.api.invalidateTexture(12, 2);
    sample();
    sample();
    images.api.setLOD(12, 0);
    sample();
    sample();
    assert.deepEqual(reads, [[12, 1], [12, 2], [12, 2], [12, 0]]);
    const previous = sample();
    images.api.createTexture(13, 4, 4, 3, 0, 21, 1);
    state[5] = 13;
    const second = sample();
    assert.equal(stats.liveTextureGroups, 2);
    images.api.setLOD(13, 2);
    assert.equal(stats.liveTextureGroups, 1);
    assert.notEqual(sample(), second);
    images.api.releaseTexture(13);
    assert.equal(stats.liveTextureGroups, 1);
    state[5] = 12;
    assert.equal(sample(), previous);
    images.dispose();
    assert.equal(stats.liveTextureGroups, 0);
});

test('texture cache evicts old bindings and removes all references on release', ()=>{
    const { core } = probe();
    const device = { ...recordingDevice(), createSampler: (/** @type {any} */ value)=>value };
    /** @type {any} */
    const stats = {};
    const images = imageAdapter(device, core, stats, {}, { createView(){} }, { createView(){} },
        (/** @type {any} */ x)=>x, (/** @type {any} */ x)=>x);
    const ps = { reads: [512, 513], signature: '0,1' };
    const state = new Uint32Array(45);
    state[5] = 100;
    images.api.createTexture(100, 1, 1, 1, 0, 21, 1);
    for (let i = 0; i < 2049; i++)
    {
        state[6] = 200 + i;
        images.api.createTexture(200 + i, 1, 1, 1, 0, 21, 1);
        images.binding(ps, state, 0, {}, {});
    }
    assert.equal(stats.liveTextureGroups, 2048);
    assert.equal(stats.textureGroupEvictions, 1);
    images.api.releaseTexture(200);
    assert.equal(stats.liveTextureGroups, 2048);
    images.api.releaseTexture(100);
    assert.equal(stats.liveTextureGroups, 0);
    images.dispose();
});

test('compact managed mips grow by GPU copies before exposing an absolute surface', ()=>{
    const device = recordingDevice();
    /** @type {any[]} */
    const textures = [];
    /** @type {any[]} */
    const copies = [];
    /** @type {any[]} */
    const writes = [];
    const gpu = { ...device, features: new Set(['texture-compression-bc']),
        /** @param {any} desc */
        createTexture(desc){
            textures.push(desc);
            return device.createTexture(desc);
        },
        createCommandEncoder(){
            return {
                /** @param {any} a @param {any} b @param {any} size */
                copyTextureToTexture(a, b, size){ copies.push([a.mipLevel, b.mipLevel, size]); },
                finish(){} };
        },
        queue: { writeTexture(/** @type {any} */ dest){ writes.push(dest.mipLevel); },
            submit(){} } };
    const rust = createProbeSync(gpu, wasm, edge, edge);
    textures.length = 0;
    rust.createTexture(13, 16, 16, 5, 0, 0x31545844, 1);
    rust.setLOD(13, 3);
    assert.equal(textures.length, 0);
    rust.uploadTexture(13, 3, new Uint8Array(8));
    // The logical 2x2 level stays at mip 1 of a 4x4 compressed allocation.
    assert.deepEqual(textures[0].size, [4, 4, 1]);
    assert.equal(textures[0].mipLevelCount, 3);
    assert.deepEqual(writes, [1]);
    rust.setLOD(13, 1);
    assert.deepEqual(textures[1].size, [8, 8, 1]);
    rust.flush();
    assert.deepEqual(copies, [[0, 1, [4, 4, 1]], [1, 2, [4, 4, 1]], [2, 3, [4, 4, 1]]]);
    rust.getSurfaceLevel(14, 13, 3);
    assert.deepEqual(textures[2].size, [16, 16, 1]);
    rust.flush();
    assert.equal(copies.length, 7);
    rust.setLOD(13, 0);
    assert.equal(textures.length, 3);
    rust.releaseSurface(14);
    rust.releaseTexture(13);
    rust.createRenderTarget(17, 64, 64, 21);
    assert.deepEqual(textures[3].size, [64, 64, 1]);
    rust.destroy();
});

test('fixed colour overrides select RGBA only for present, non-D3DCOLOR inputs', t=>{
    const device = recordingDevice();
    /** @type {any[]} */
    const constants = [];
    const rust = createProbeSync({ ...device, createRenderPipeline(/** @type {any} */ desc){
        constants.push(desc.vertex.constants);
        return device.createRenderPipeline(desc);
    } }, wasm, edge, edge);
    t.after(()=>rust.destroy());
    rust.setDefaultSurfaces(4, 7);
    rust.createVertexBuffer(18, 80, 520, 0, 0);
    const commands = [record('BeginScene'), record('SetStreamSource', 0, 18, 0, 20)];
    const declarations = [
        [0xc0000, 0x50001], // FLOAT2 texcoords, neither colour is read.
        [0xc0000, 0xa0004], // D3DCOLOR uses the default BGRA swizzle.
        [0xc0000, 0xa0008], // UBYTE4N is already RGBA.
        [0xc0000, 0xa0004, 0x100000, 0x10a0008],
    ];
    for (const [i, attrs] of declarations.entries())
    {
        rust.createVertexDeclaration(486 + i, bytes(0, 2, ...attrs));
        commands.push(record('SetVertexDeclaration', 486 + i), record('DrawPrimitive', 5, 0, 2));
    }
    commands.push(record('EndScene'));
    const data = bytes(...commands);
    rust.input.set(data);
    assert.equal(rust.replay(data.length), commands.length);
    rust.flush();
    assert.deepEqual(constants, [{}, { rgbaDiffuse: false }, { rgbaDiffuse: true },
        { rgbaDiffuse: false, rgbaSpecular: true }]);
});

test('synchronous probe shares shader modules and pipelines across D3D9 handles', ()=>{
    const rust = createProbeSync(recordingDevice(), wasm, edge, edge);
    rust.setDefaultSurfaces(4, 7);
    rust.createVertexBuffer(18, 80, 520, 0, 0);
    rust.createVertexDeclaration(486, bytes(0, 2, 0xc0000, 0x50001));
    const vs = Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
        0x02000001, 0xc00f0000, 0x90e40000, 0xffff);
    const ps = Uint32Array.of(0xffff0200, 0x02000001, 0x800f0800, 0xa0e40000, 0xffff);
    const commands = [
        record('SetRenderState', 22, 1), record('SetRenderState', 25, 5),
        record('SetRenderState', 7, 0), record('SetRenderState', 26, 1),
        record('SetSamplerState', 0, 5, 2), record('SetSamplerState', 0, 6, 2),
        record('SetSamplerState', 0, 7, 2), record('SetTexture', 0, 0), record('BeginScene'),
        record('SetRenderTarget', 0, 4), record('SetDepthStencilSurface', 7),
        record('Clear', 0, 0, 7, 0x80000000, 0x3f800000, 0),
        record('SetStreamSource', 0, 18, 0, 20), record('SetVertexDeclaration', 486),
    ];
    for (const id of [482, 492])
    {
        rust.createVertexShader(id, vs);
        rust.createPixelShader(id + 3, ps);
        commands.push(record('SetVertexShader', id), record('SetPixelShader', id + 3),
            record('DrawPrimitive', 5, 0, 2));
    }
    commands.push(record('SetVertexShader', 0), record('SetPixelShader', 0), record('EndScene'));
    const data = bytes(...commands);
    rust.input.set(data);
    assert.equal(rust.replay(data.length), commands.length);
    assert.equal(rust.flush(), rust.texture);
    assert.equal(rust.stats.shaderCreates, 2);
    assert.equal(rust.stats.shaderHits, 2);
    assert.equal(rust.stats.pipelineCreates, 1);
    assert.equal(rust.stats.pipelineHits, 1);
    // Two strides with the same shader pair and packed pipeline key.
    // Revisit both entries, including the older one behind the new head.
    const reuse = bytes(record('BeginScene'), record('SetVertexShader', 482),
        record('SetPixelShader', 485), ...[24, 20, 24].flatMap(stride=>[
            record('SetStreamSource', 0, 18, 0, stride), record('DrawPrimitive', 5, 0, 1)]),
        record('SetVertexShader', 0), record('SetPixelShader', 0), record('EndScene'));
    rust.input.set(reuse);
    assert.equal(rust.replay(reuse.length), 12);
    rust.flush();
    assert.equal(rust.stats.pipelineCreates, 2);
    assert.equal(rust.stats.pipelineHits, 3);
    for (const id of [482, 492])
    {
        rust.releaseVertexShader(id);
        rust.releasePixelShader(id + 3);
    }
    // Kept for whoever makes them again (`born-once.test.js`).
    assert.equal(rust.stats.liveShaders, 2);
    rust.destroy();
});

test('D3D9 images validate aliases, mip dimensions, target switches and sampler state', ()=>{
    const { core, log } = probe();
    assert.equal(core.default_surfaces(4, 7), 0);
    const ptr = core.create_image(8, 32, 16, 1, 0, 2, 1, 21, 0, 0);
    const shape = new Uint32Array(core.memory.buffer, ptr, 14);
    assert.deepEqual([...shape.slice(0, 6)], [8, 32, 16, 1, 6, 2]);
    assert.ok(core.surface_level(9, 8, 0, 0) > 0);
    assert.ok(core.surface_level(10, 8, 6, 0) < 0);
    assert.ok(core.surface_level(10, 8, 0, 1) < 0);
    /** @param {string} name @param {...number} args */
    const call = (name, ...args)=>send(core, [record(name, ...args)]);
    assert.equal(call('SetRenderTarget', 0, 9), 1);
    assert.equal(call('SetDepthStencilSurface', 0), 1);
    assert.equal(call('SetViewport', 1, 0, 0, 33, 16, 0, 0x3f800000), 1);
    assert.equal(call('SetRenderTarget', 0, 4), 1);
    assert.equal(call('SetDepthStencilSurface', 7), 1);
    assert.equal(call('SetTexture', 0, 8), 1);
    assert.equal(call('SetTexture', 0, 999), -1);
    assert.equal(call('SetSamplerState', 0, 7, 0), 1);
    assert.equal(call('SetSamplerState', 0, 7, 3), 1);
    assert.equal(core.numeric_state(1, 0, 7), 3);
    assert.equal(call('SetSamplerState', 0, 14, 3), -1);
    assert.equal(call('SetTexture', 0, 0), 1);
    assert.equal(core.release_image(8), 0);
    assert.equal(core.release_image(9), 0);
    assert.deepEqual(log, []);
});

test('DXT1 decodes blocks without BC support and L8 rows respect pitch', ()=>{
    const { core } = probe();
    const src = new Uint8Array(core.memory.buffer, core.texels(), 32);
    src.set([0, 248, 0, 0, 0, 0, 0, 0]);
    const texture = core.create_image(12, 4, 4, 1, 1, 2, 0, 827611204, 1, 0);
    const meta = new Uint32Array(core.memory.buffer, texture, 14);
    assert.equal(meta[12], 7);
    const red = core.convert_texels(meta[12], 1, 1, 8);
    assert.deepEqual([...new Uint32Array(core.memory.buffer, red, 16)], Array(16).fill(0xff0000ff));
    src.set([10, 20, 0, 0, 30, 40]);
    const gray = core.convert_texels(3, 2, 2, 4);
    assert.deepEqual([...new Uint32Array(core.memory.buffer, gray, 4)],
        [0xff0a0a0a, 0xff141414, 0xff1e1e1e, 0xff282828]);
    assert.equal(core.convert_texels(3, 2, 2, 1), -1);
});

test('deferred reads merge adjacent writes to one physical buffer, reset keeps it alive', ()=>{
    /** @type {any} */
    const ranges = [];
    /** @type {any[]} */
    const reads = [];
    /** @type {any} */
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm)
        .map(({ name })=>[name, ()=>{}]));
    gpu.read_buffer =
        (/** @type {any} */ id, /** @type {any} */ address, /** @type {number} */ offset,
            /** @type {any} */ size, /** @type {any} */ ptr, /** @type {any} */ length,
            /** @type {number} */ out)=>
        {
            reads.push([id, address, offset, size, length]);
            const span = new Uint32Array(core.memory.buffer, out, 2);
            span.set([offset, offset + size]);
            return 1;
        };
    gpu.write_buffer =
        (/** @type {any} */ slot, /** @type {any} */ offset, /** @type {any} */ ptr,
            /** @type {any} */ length)=>ranges.push([slot, offset, length]);
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    core.reset(edge, edge);
    core.lazy_buffers(1);
    assert.equal(core.create_vertex_buffer(17, 120, 0, 0, 1), 0);
    assert.equal(core.add_storage(17, 32, 1), 0);
    assert.equal(core.reset_state(edge, edge), 0);
    assert.equal(send(core, [...setup, bind, draw, record('DrawPrimitive', 4, 3, 1)]), 5);
    assert.deepEqual(reads, [[17, 32, 0, 60, 120], [17, 32, 60, 60, 120]]);
    assert.deepEqual(ranges, [[1, 0, 120]]);
});

test('single-sample centroid inputs match center-sampled vertex outputs', ()=>{
    const { core } = probe();
    const { text } = translate(core, [0xffff0300,
        0x0200001f, 0x80010005, 0x904f0000, // dcl_texcoord1_centroid v0
        0x02000001, 0x800f0800, 0x90e40000, 0xffff]);
    assert.match(text, /@location\(3\) v0:vec4f/);
    assert.doesNotMatch(text, /centroid/);
});

test('VS defaults satisfy PS inputs absent from the vertex bytecode', ()=>{
    const { core } = probe();
    translate(core, [0xffff0300, 0x0200001f, 0x80010005, 0x900f0000,
        0x02000001, 0x800f0800, 0x90e40000, 0xffff]);
    const needs = new Uint32Array(core.memory.buffer, core.wgsl_meta(), 41)[40];
    assert.equal(needs, 8);
    const elements = Uint32Array.of(0, 2, 255, 17);
    new Uint32Array(core.memory.buffer, core.decl_input(), elements.length).set(elements);
    assert.equal(core.create_declaration(22, elements.byteLength), 0);
    const vs = Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
        0x02000001, 0xc00f0000, 0x90e40000, 0xffff);
    new Uint32Array(core.memory.buffer, core.token_input(), vs.length).set(vs);
    const length = core.compile_vertex(vs.length, 22, 0, needs | 1);
    const code = new TextDecoder().decode(new Uint8Array(core.memory.buffer, core.wgsl(), length));
    assert.match(code, /@location\(3\) o31_3:vec4f/);
    assert.match(code, /var o31_0:vec4f=vec4f\(1.0\)/);
    assert.match(code, /var o31_3:vec4f;/);
});

test('POSITIONT bypasses a bound VS and passes color and UV through unchanged', ()=>{
    const { core } = probe();
    const elements = Uint32Array.of(0, 0x90003, 0x100000, 0xa0004, 0x140000, 0x50001, 255, 17);
    new Uint32Array(core.memory.buffer, core.decl_input(), elements.length).set(elements);
    assert.equal(core.create_declaration(22, elements.byteLength), 0);
    const vs = Uint32Array.of(0xfffe0200, 0x0200001f, 0x80000000, 0x900f0000,
        0x02000001, 0xc00f0000, 0xa0e40004, 0xffff);
    new Uint32Array(core.memory.buffer, core.token_input(), vs.length).set(vs);
    const length = core.compile_vertex(vs.length, 22, 0, 5);
    const code = new TextDecoder().decode(new Uint8Array(core.memory.buffer, core.wgsl(), length));
    assert.match(code, /let screen = \(v0\.xy\+bank\.c\[5\]\.zw\)\*bank\.c\[5\]\.xy/);
    assert.match(code, /o31_0=v1;/);
    assert.match(code, /o31_2=v3;/);
    assert.doesNotMatch(code, /c\[4\]/);
});

test('deferred unlocks survive a rejected run and upload once at the first successful draw', ()=>{
    /** @type {any} */
    const ranges = [];
    /** @type {any} */
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm)
        .map(({ name })=>[name, ()=>0]));
    gpu.write_buffer =
        (/** @type {any} */ slot, /** @type {any} */ offset, /** @type {any} */ ptr,
            /** @type {any} */ length)=>ranges.push([slot, offset, length]);
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    core.reset(edge, edge);
    core.lazy_buffers(1);
    assert.equal(core.create_vertex_buffer(17, 120, 0, 0, 1), 0);
    for (const at of [0, 20, 40])
    {
        assert.ok(core.lock(17, at, 20, 0) > 0);
        assert.equal(core.unlock(17), 0);
    }
    assert.equal(send(core, [...setup, bind, draw, record('DrawPrimitive', 4, 12, 1)]), -1);
    assert.deepEqual(ranges, []);
    assert.equal(send(core, [...setup, bind, draw, draw]), 5);
    assert.deepEqual(ranges, [[1, 0, 60]]);
    assert.equal(send(core, [draw]), 1);
    assert.equal(ranges.length, 1);
});

test('matching StretchRect formats copy without uploading a uniform', ()=>{
    const { core, log } = probe();
    assert.equal(core.default_surfaces(4, 7), 0);
    assert.ok(core.create_image(8, edge, edge, 1, 1, 2, 1, 21, 0, 0) > 0);
    assert.ok(core.surface_level(9, 8, 0, 0) > 0);
    assert.ok(core.surface_level(10, 8, 0, 0) > 0);
    const copy = record('StretchRect', 4, 0, 9, 0, 0);
    assert.equal(send(core, [copy]), 1);
    assert.deepEqual(log.map(c=>c[0]), ['stretch', 'submit']);
    assert.deepEqual(log[0].slice(-2), [3, 0]);
    log.length = 0;
    // One level by two handles: onto itself is nothing to do, elsewhere in it goes by a copy.
    assert.equal(send(core, [record('StretchRect', 9, 0, 10, 0, 0)]), 1);
    assert.deepEqual(log, []);
    assert.equal(send(core, [record('StretchRect', 9, 1, 10, 1, 0, 0, 0, 4, 4, 4, 4, 8, 8)]), 1);
    assert.deepEqual(log.map(c=>c[0]), ['stretch', 'submit']);
    assert.deepEqual(/** @type {any[]} */ (log)[0].slice(-2), [7, 0]);
    log.length = 0;
    const scale = record('StretchRect', 9, 1, 4, 1, 2, 0, 0, edge, edge, 0, 0, edge/2, edge/2);
    assert.equal(send(core, [scale]), 1);
    assert.deepEqual(log.map(c=>c[0]), ['upload', 'stretch', 'submit']);
});

test('indexed ranges include each SIMD lane and scalar tail, excluding neighbours', ()=>{
    const { core, log } = probe();
    assert.equal(core.create_vertex_buffer(17, 60, 520, 322, 0), 0);
    for (const [id, format, Type] of [[18, 101, Uint16Array], [19, 102, Uint32Array]])
    {
        const length = 20 * /** @type {any} */ (Type).BYTES_PER_ELEMENT;
        assert.equal(core.create_index_buffer(id, length, 520, format, 0), 0);
        const start = record('SetIndices', id);
        assert.equal(send(core, id === 18 ? [...setup, bind, start] : [start]), id === 18 ? 4 : 1);
        const indexed = record('DrawIndexedPrimitive', 4, -2, 2, 3, 1, 6);
        /** @param {number} at @param {number} value @param {number} [others] */
        function update(at, value, others = 3){
            const ptr = core.lock(id, 0, 0, 0);
            assert.ok(ptr > 0);
            const view = new /** @type {any} */ (Type)(core.memory.buffer, ptr, 20);
            view.fill(others);
            view[0] = view[19] = 3;
            view[at] = value;
            assert.equal(core.unlock(id), 0);
            log.length = 0;
        }
        /** How many indices the draw has. */
        const drawn = ()=>{
            assert.equal(send(core, [indexed]), 1);
            return /** @type {any[]} */ (log).find(c=>c[0] === 'draw')[6];
        };
        // Before the first vertex, and past the last: its triangle is left out, wherever it is.
        for (const outside of [1, 5])
        {
            for (let i = 1; i <= 18; i++)
            {
                update(i, outside);
                assert.equal(drawn(), 15, `index ${i} of ${outside}`);
            }
            for (const beside of [0, 19])
            {
                update(beside, outside);
                assert.equal(drawn(), 18, `index ${beside}, which is not read`);
            }
        }
        update(2, 2);
        assert.equal(send(core, [indexed]), 1);
    }
});

test('shader index preserves colliding handles across deletion, slot reuse and reset', ()=>{
    const { core } = probe();
    // Alternate pixel and vertex handles that land in the same bucket.
    /** @type {number[][]} */
    const handles = [];
    for (let id = 1; handles.length < 4; id++)
    {
        const stage = handles.length & 1;
        if ((Math.imul(id ^ stage, 0x9e3779b9) >>> 18) === 42)
        {
            handles.push([id, stage]);
            assert.equal(core.register_shader(id, stage, 17), 0);
        }
    }
    for (const index of [1, 3, 0, 2])
    {
        const [id, stage] = handles[index];
        assert.equal(core.register_shader(id, stage, 17), -1);
        assert.equal(core.release_shader(id, stage), 0);
        assert.equal(core.release_shader(id, stage), -1);
        assert.equal(core.register_shader(id, stage, 21), 0);
        const set = stage ? 'SetPixelShader' : 'SetVertexShader';
        assert.equal(send(core, [record(set, id), record(set, 0)]), 2);
    }
    assert.equal(core.reset(edge, edge), 0);
    for (const [id, stage] of handles)
    {
        assert.equal(core.release_shader(id, stage), -1);
    }
    for (let i = 1; i <= 16384; i++)
    {
        assert.equal(core.register_shader(i * 16, 0, 256, 0x142), 0);
    }
    assert.equal(core.register_shader(16, 0, 256), -1);
    assert.equal(core.register_shader(16, 1, 224), -3);
    assert.equal(core.release_shader(262144, 0), 0);
    assert.equal(core.register_shader(16, 1, 224), 0);
    assert.equal(core.release_shader(16, 0), 0);
    assert.equal(core.release_shader(16, 1), 0);
});

test('texture cache refreshes dirty aliases and rejects stale views after id reuse', ()=>{
    const { core } = probe();
    const device = { ...recordingDevice(), createSampler: (/** @type {any} */ value)=>value };
    /** @type {any[]} */
    const seen = [];
    const images = imageAdapter(device, core, {}, {
        /** @param {any} id */
        readTexture(id){ seen.push(id); },
    }, { createView(){} }, { createView(){} }, (/** @type {any} */ x)=>x,
    (/** @type {any} */ x)=>x);
    const ps = { reads: [512, 513, 514], signature: '512,513,514' };
    const state = new Uint32Array(45);
    state.set([12, 13, 13], 5);
    const sample = ()=>images.binding(ps, state, 0, {}, {});
    /** @param {any} id */
    const create = id=>images.api.createTexture(id, 4, 4, 1, 0, 21, 1);
    create(12);
    create(13);
    const first = sample();
    images.api.invalidateTexture(13, 0);
    assert.equal(sample(), first);
    assert.equal(sample(), first);
    assert.deepEqual(seen, [12, 13, 13]);
    images.api.releaseTexture(13);
    assert.throws(sample, /texture/);
    create(13);
    assert.notEqual(sample(), first);
    assert.deepEqual(seen, [12, 13, 13, 13]);
    images.dispose();
});

test('a complete mirror only suppresses repeat checks of the same physical slot in one run', ()=>{
    /** @type {any[]} */
    const checks = [];
    let complete = true, dirty = true;
    const rust = createProbeSync(recordingDevice(), wasm, edge, edge, {
        /**
         * @param {any} id @param {any} address @param {any} offset @param {any} size
         * @param {any} memory @param {number} base @param {number} length @param {any} status
         */
        readBuffer(id, address, offset, size, memory, base, length, status){
            assert.equal(status.complete, false);
            checks.push(address);
            status.complete = complete;
            if (!dirty)
            {
                return null;
            }
            new Uint8Array(memory, base, length).fill(0);
            return { start: 0, end: length };
        },
    });
    rust.createVertexBuffer(17, 120, 520, 0, 0);
    rust.addStorage(17, 4096, true);
    rust.addStorage(17, 8192);
    /** @param {...any} records */
    const run = (...records)=>{
        const data = bytes(...records);
        rust.input.set(data);
        return rust.replay(data.length);
    };
    const next = record('DrawPrimitive', 4, 3, 1);
    /** @param {any} address */
    const rename = address=>record('Buffer.Rename', 17, address);
    assert.equal(run(...setup, bind, draw, next, rename(8192), draw, next,
        rename(4096), draw), 10);
    assert.deepEqual(checks.splice(0), [4096, 8192]);
    rust.flush();
    assert.equal(rust.stats.bufferWrites, 2);
    dirty = false;
    assert.equal(run(next, draw), 2);
    assert.deepEqual(checks.splice(0), [4096]);
    complete = false;
    assert.equal(run(next, draw), 2);
    assert.deepEqual(checks.splice(0), [4096, 4096]);
    dirty = complete = true;
    assert.throws(()=>run(draw, record('DrawPrimitive', 4, 4, 1)), /D3D9/);
    assert.equal(rust.stats.bufferWrites, 2);
    dirty = false;
    assert.equal(run(next, draw), 2);
    assert.deepEqual(checks, [4096, 4096]);
    assert.equal(rust.stats.bufferWrites, 3);
    rust.destroy();
});

test('direct scene and draw calls return the JS HRESULT, a batched one refused is a loss', t=>{
    /** @type {any} */
    const notices = [];
    const { services } = machine({});
    const gpuDevice = recordingDevice();
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
            /** @type {any} */ settings)=>createProbeSync(device, wasm, w, h, settings), ()=>{});
    t.after(factory.closeAll);
    const root = factory.make({ ...services, gpuDevice,
        divergence: (/** @type {any[]} */ ...said)=>void notices.push(said) });
    const /** @type {any} */ ref = {}, out = {};
    assert.equal(createDirect3D9(services).CreateDevice({ ...PARAMETERS }, ref), 0);
    assert.equal(root.CreateDevice({ ...PARAMETERS }, out), 0);
    const { device } = /** @type {any} */ (out);
    for (const name of ['EndScene', 'BeginScene', 'BeginScene', 'EndScene', 'EndScene'])
    {
        assert.equal(device[name](), ref.device[name]());
        assert.equal(device.inScene, ref.device.inScene);
    }
    assert.equal(device.diagnostics().rustD3D9.direct, 2);
    assert.equal(device.commands(bytes(record('BeginScene')), []), 1);
    assert.equal(device.BeginScene(), D3DERR_INVALIDCALL);
    assert.equal(device.EndScene(), 0);
    assert.equal(device.EndScene(), D3DERR_INVALIDCALL);
    assert.equal(device.inScene, false);
    assert.equal(device.SetVertexDeclaration(null), 0);
    assert.equal(device.DrawPrimitive(4, 0, 2), D3DERR_INVALIDCALL);
    assert.equal(device.DrawIndexedPrimitive(4, 0, 0, 4, 0, 2), D3DERR_INVALIDCALL);
    assert.deepEqual(notices, []);
    assert.equal(device.commands(bytes(record('DrawPrimitive', 4, 0, 2)), []), 1);
    assert.deepEqual(notices, [['Direct3D',
        'DrawPrimitive was not carried out: invalid record, resource or state', 'loss']]);
});

test('direct and batched state getters match the JS DWORDs, including unused enums', t=>{
    const { services } = machine({});
    const gpuDevice = recordingDevice();
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
            /** @type {any} */ settings)=>createProbeSync(device, wasm, w, h, settings), ()=>{});
    t.after(factory.closeAll);
    const /** @type {any} */ ref = {}, /** @type {any} */ out = {};
    assert.equal(createDirect3D9(services).CreateDevice({ ...PARAMETERS }, ref), 0);
    const root = factory.make({ ...services, gpuDevice });
    assert.equal(root.CreateDevice({ ...PARAMETERS }, out), 0);
    /** @param {string} name @param {...number} args */
    function verify(name, ...args){
        const get = 'Get'+name, set = 'Set'+name;
        const check = ()=>{
            const a = {}, b = {};
            assert.equal(out.device[get](...args, a), ref.device[get](...args, b));
            assert.deepEqual(a, b, name+' '+args);
        };
        check();
        const value = 0xff800123;
        const hr = ref.device[set](...args, value);
        assert.equal(out.device[set](...args, value), hr);
        check();
        if (hr === 0)
        {
            assert.equal(ref.device[set](...args, 0xffffffff), 0);
            assert.equal(out.device.commands(bytes(record(set, ...args, 0xffffffff)), []), 1);
            check();
        }
    }
    for (const { state } of DEFAULT_RENDER_STATES)
    {
        verify('RenderState', state);
    }
    verify('RenderState', 10);
    for (const type of Object.values(D3DSAMP))
    {
        for (const stage of [0, 15, 16, 256, 257, 260])
        {
            verify('SamplerState', stage, type);
        }
    }
    for (const type of [...Object.values(D3DTSS9), 99])
    {
        for (const stage of [0, 7, 8])
        {
            verify('TextureStageState', stage, type);
        }
    }
});

test('a malformed run leaves render and sampler state unchanged', ()=>{
    const { core, replay } = probe();
    assert.equal(replay(bytes(record('SetRenderState', 8, 2),
        record('SetSamplerState', 0, 4, 0xffffffff), record('SetRenderState', 10, 0))), -1);
    assert.equal(core.numeric_state(0, 0, 8), 3);
    assert.equal(core.numeric_state(1, 0, 4), 0);
    assert.equal(replay(bytes(record('SetRenderState', 8, 2))), 1);
    assert.equal(core.numeric_state(0, 0, 8), 2);
    assert.equal(core.reset_state(edge, edge), 0);
    assert.equal(core.numeric_state(0, 0, 8), 3);
});

test('fixed state survives split D3D9 calls and is readable as on the JS device', t=>{
    const { services } = machine({});
    const gpuDevice = recordingDevice();
    const factory = rustFactory(services,
        (/** @type {any} */ device, /** @type {number} */ w, /** @type {number} */ h,
            /** @type {any} */ settings)=>createProbeSync(device, wasm, w, h, settings), ()=>{});
    t.after(factory.closeAll);
    const /** @type {any} */ ref = {}, /** @type {any} */ out = {};
    assert.equal(createDirect3D9(services).CreateDevice({ ...PARAMETERS }, ref), 0);
    const root = factory.make({ ...services, gpuDevice });
    assert.equal(root.CreateDevice({ ...PARAMETERS }, out), 0);
    /** @param {any} name @param {...any} args */
    const set = (name, ...args)=>assert.equal(out.device[name](...args),
        ref.device[name](...args), name);
    /** @param {any} name @param {...any} args */
    const get = (name, ...args)=>{
        const a = {}, b = {};
        assert.equal(out.device[name](...args, a), ref.device[name](...args, b), name);
        assert.deepEqual(a, b, name);
        return a;
    };
    get('GetTransform', 16);
    const transform = Float32Array.from({ length: 16 }, (_, i)=>i / 4);
    set('SetTransform', 16, transform);
    get('GetTransform', 16);
    set('SetTransform', 256, transform);
    get('GetTransform', 256);
    set('SetTransform', 2, null);
    set('SetClipPlane', 8, new Float32Array([0, 0, 1, -8]));
    get('GetClipPlane', 5);
    const { material } = /** @type {any} */ (get('GetMaterial'));
    material.Power = 8;
    material.Emissive.a = 0.5;
    set('SetMaterial', material);
    get('GetMaterial');
    get('GetLight', 123456);
    set('LightEnable', 123456, false);
    const { light } = /** @type {any} */ (get('GetLight', 123456));
    get('GetLightEnable', 123456);
    light.Position.x = 2;
    light.Ambient.r = 0.25;
    light.Phi = 0.5;
    set('SetLight', 123456, light);
    set('LightEnable', 123456, true);
    get('GetLight', 123456);
    get('GetLightEnable', 123456);
    for (const fvf of [2, 4, 0x112, 0x242, 0, 0x902])
    {
        set('SetFVF', fvf);
        get('GetFVF');
    }
    // The one refused is left out, and the one before it stands.
    const invalid = bytes(record('LightEnable', 123456, 0), record('SetRenderState', 10, 0));
    assert.equal(out.device.commands(invalid, []), 2);
    assert.equal(ref.device.LightEnable(123456, false), 0);
    get('GetLightEnable', 123456);
});

test('VS 1.1 supports implicit token lengths, declared inputs and masked position writes', ()=>{
    const { core } = probe();
    const words = [0xfffe0101, 31, 0x80000000, 0x900f0000];
    for (let lane = 0; lane < 4; lane++)
    {
        words.push(9, 0xc0000000 | 1 << (16 + lane), 0x90e40000, 0xa0e40000 + lane);
    }
    const { text, meta } = translate(core, [...words, 65535], 2);
    assert.deepEqual([...meta.slice(0, 4)], [4, 0, 5, 0]);
    assert.match(text, /result.pos=/);
    assert.equal(text.match(/dot\(s0,s1\)/g)?.length, 4);
    assert.ok(translate(core, [...words, 65535, 65535], 2).length < 0);
});

test('the second of a co-issued pair reads what the first writes as it was', ()=>{
    const { core } = probe();
    const { text, length } = translate(core, [0xffff0101,
        1, 0x800f0000, 0x90e40000, // mov r0, v0
        5, 0x80070000, 0x80e40000, 0x90e40000, // mul r0.rgb, r0, v0
        0x40000001, 0x80080000, 0x80aa0000, // +mov r0.a, r0.b
        65535]);
    assert.ok(length > 0, 'compile_shader returned ' + length);
    assert.match(text, /let held4=r0;[^]*let s0=held4\.zzzz;/);
});

test('PS 1.1 mul_x2 r0.rgb, t0, r0 preserves the previous alpha', ()=>{
    const { core } = probe();
    const { length, text } = translate(core, [0xffff0101,
        66, 0xb00f0000, // tex t0
        1, 0x800f0000, 0x90e40000, // mov r0, v0
        5, 0x81070000, 0xb0e40000, 0x80e40000, 65535]);
    assert.ok(length > 0, 'compile_shader returned ' + length);
    assert.ok(
        text.includes('let val=(s0*s1)*2.0; r0=select(r0,val,vec4<bool>(true,true,true,false))'));
    assert.match(text, /o8_0=r0;/);
});

test('PS 1.1 dp3_x2_sat r0.rgb, t0_bx2, t1_bx2 reads both sampled textures', ()=>{
    const { core } = probe();
    const { length, text, meta } = translate(core, [0xffff0101,
        66, 0xb00f0000, 66, 0xb00f0001,
        8, 0x81170000, 0xb4e40000, 0xb4e40001, 65535]);
    assert.ok(length > 0, 'compile_shader returned ' + length);
    assert.deepEqual([...meta.slice(0, 4)], [0, 2, 3, 1]);
    assert.ok(text.includes('let s0=(r16*2.0-vec4f(1.0)); let s1=(r17*2.0-vec4f(1.0));'));
    assert.ok(text.includes('let val=saturate((vec4f(dot(s0.xyz,s1.xyz)))*2.0); ' +
        'r0=select(r0,val,vec4<bool>(true,true,true,false))'));
});

test('PS 1.1 TEXM3x2 samples the signed row product at the final stage only', ()=>{
    const { core } = probe();
    const { length, text, meta } = translate(core, [0xffff0101,
        66, 0xb00f0000,
        71, 0xb00f0001, 0xb4e40000,
        72, 0xb00f0002, 0xb4e40000,
        1, 0x800f0000, 0xb0e40002, 65535]);
    assert.ok(length > 0, 'compile_shader returned ' + length);
    assert.deepEqual([...meta.slice(8, 8 + meta[1])], [0x180200, 0x180202]);
    assert.equal(new Uint32Array(core.memory.buffer, core.wgsl_meta(), 41)[40], 0b11100);
    assert.match(text, /@location\(3\) t1:vec4f/);
    assert.match(text, /@location\(4\) t2:vec4f/);
    assert.doesNotMatch(text, /var (tex1|samp1|r17):/);
    assert.ok(text.includes('let row3=dot(arg.t1.xyz,(r16*2.0-vec4f(1.0)).xyz);'));
    assert.ok(text.includes('let src=(r16*2.0-vec4f(1.0)); let last=dot(arg.t2.xyz,src.xyz);'));
    assert.ok(text.includes('let s0=vec4f(row3,last,0.0,0.0);'));
    assert.ok(text.includes('let val=textureSample(tex2,samp2,s0.xy); r18=val;'));
    assert.ok(text.includes('let s0=r18;'));
});

test('PS 1.x TEXM3x3 emits the product, sample or reflected sample with the correct eye', ()=>{
    const { core } = probe();
    for (const op of [74, 76, 77, 86])
    {
        const { text, meta } = translate(core, [0xffff0102, 66, 0xb00f0000,
            73, 0xb00f0002, 0xb0e40000,
            73, 0xb00f0001, 0xb0e40000,
            op, 0xb00f0003, 0xb0e40000, ...op === 76 ? [0xa0e40002] : [],
            1, 0x800f0000, 0xb0e40003, 65535]);
        assert.deepEqual([...meta.slice(8, 8 + meta[1])], op === 86 ? [0x180200]
            : [0x180200, 0x180203]);
        assert.ok(text.includes('let row3=dot(arg.t2.xyz,r16.xyz);'));
        assert.ok(text.includes('let row6=dot(arg.t1.xyz,r16.xyz);'));
        assert.ok(
            text.includes('let last=dot(arg.t3.xyz,src.xyz); let product=vec3f(row3,row6,last);'));
        if (op === 86)
        {
            assert.ok(text.includes('let val=vec4f(product,1.0); r19=val;'));
            continue;
        }
        assert.ok(text.includes('textureSample(tex3,samp3,s0.xy)'));
        if (op === 74)
        {
            assert.ok(text.includes('let s0=vec4f(product,0.0);'));
            continue;
        }
        assert.ok(text.includes(op === 76 ? 'let eye=clamp(bank.c[2],vec4f(-1),vec4f(1)).xyz;'
            : 'let eye=vec3f(arg.t2.w,arg.t1.w,arg.t3.w);'));
        assert.ok(text.includes('2.0*dot(product,eye)/dot(product,product)*product-eye'));
    }
});

test('PS texture matrices reject missing, excess and unfinished rows and ps_1_4', ()=>{
    const { core } = probe();
    const pad = [71, 0xb00f0001, 0xb0e40000];
    const sample = [72, 0xb00f0002, 0xb0e40000];
    for (const words of [[0xffff0101, ...sample], [0xffff0101, ...pad],
        [0xffff0101, ...pad, ...pad, ...sample], [0xffff0104, ...pad, ...sample]])
    {
        assert.ok(translate(core, [...words, 1, 0x800f0000, 0x90e40000, 65535]).length < 0);
    }
});

test('PS 1.x applies legacy source modifiers to swizzled operands', ()=>{
    const { core } = probe();
    for (const [modifier, expression] of [
        [2, '(v0.wwww-vec4f(0.5))'], [3, '(vec4f(0.5)-v0.wwww)'],
        [4, '(v0.wwww*2.0-vec4f(1.0))'], [5, '(vec4f(1.0)-v0.wwww*2.0)'],
        [6, '(vec4f(1.0)-v0.wwww)'], [7, '(v0.wwww*2.0)'], [8, '(v0.wwww*(-2.0))'],
    ])
    {
        const { text } = translate(core, [0xffff0104,
            1, 0x800f0000, 0x90ff0000 + /** @type {any} */ (modifier) * 0x1000000, 65535]);
        assert.ok(text.includes('let s0=' + expression + ';'), /** @type {any} */ (expression));
    }
});

test('legacy pixel source modifiers stay invalid on VS and newer PS, reserved modes fail', ()=>{
    const { core } = probe();
    for (const words of [
        [0xfffe0101, 1, 0xc00f0000, 0xa4e40000],
        [0xffff0200, 0x02000001, 0x800f0800, 0xa4e40000],
        ...[9, 10, 13, 14, 15].map(m=>[0xffff0101, 1, 0x800f0000, 0x90e40000 + m * 0x1000000]),
    ])
    {
        assert.equal(translate(core, [...words, 65535]).length, -4);
    }
});

test('PS 1.x scales the whole result before saturation and rejects reserved shifts', ()=>{
    const { core } = probe();
    /** @type {any} */
    const scales = { 1: '2.0', 2: '4.0', 3: '8.0', 13: '0.125', 14: '0.25', 15: '0.5' };
    for (const minor of [1, 2, 3, 4])
    {
        for (let shift = 0; shift < 16; shift++)
        {
            const dest = 0x801f0000 + shift * 0x1000000;
            const { length, text } = translate(core, [0xffff0100 + minor,
                2, dest, 0x90e40000, 0xa0e40000, 65535]);
            const scale = scales[shift];
            if (shift && (!scale || (minor < 4 && [3, 13, 14].includes(shift))))
            {
                assert.equal(length, -4);
                continue;
            }
            const result = shift ? '(s0+s1)*' + scale : 's0+s1';
            assert.ok(text.includes('let val=saturate(' + result + '); r0=val;'));
        }
    }
});

test('destination shifts stay invalid for VS, later PS and texture instructions', ()=>{
    const { core } = probe();
    for (const words of [
        [0xfffe0101, 1, 0xc10f0000, 0x90e40000],
        [0xffff0200, 0x02000001, 0x810f0800, 0xa0e40000],
        [0xffff0104, 66, 0x810f0000, 0xb0e40000],
    ])
    {
        assert.equal(translate(core, [...words, 65535]).length, -4);
    }
});

test('PS 1.1 and 1.4 lower implicit samplers, readbacks and output r0', ()=>{
    const { core } = probe();
    for (const [version, ...op] of [
        [0xffff0101, 66, 0xb00f0000, 5, 0x800f0000, 0xb0e40000, 0x90e40000],
        [0xffff0104, 66, 0x800f0000, 0xb0e40000, 5, 0x800f0000, 0x80e40000, 0x90e40000],
    ])
    {
        const { text, meta } = translate(core, [version, ...op, 65535]);
        assert.deepEqual([...meta.slice(0, 4)], [0, 1, 2, 1]);
        assert.equal(meta[8], 0x180200);
        assert.match(text, /textureSample\(tex0,samp0,s0.xy\)/);
        assert.match(text, /o8_0=r0;/);
    }
});

test('D3D9Ex Reset preserves the scene, Z range and FVF used by the next Wine strip', ()=>{
    const { core, log } = probe();
    assert.equal(send(core, [record('SetRenderState', 137, 0), record('SetFVF', 66),
        record('SetViewport', 1, 8, 8, 32, 32, 0x3e800000, 0x3f400000), record('BeginScene')]), 4);
    assert.equal(core.reset_state(320, 240, 1), 0);
    assert.equal(send(core, [record('BeginScene')]), -1);
    const verts = [-1, 1].flatMap(x=>[-1, 1].flatMap(y=>
        [...new Uint32Array(Float32Array.of(x, y, 0.1).buffer), 0xff00ff00]));
    const strip = record('DrawPrimitiveUP', 5, 2, 1, 16, ...verts);
    assert.equal(send(core, [strip, record('EndScene'), strip]), 3);
    const rows = log.filter(([op])=>op === 'draw');
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0].slice(8, 14), [0, 0, 320, 240, 0.25, 0.75]);
    assert.equal(core.reset_state(320, 240, 0), 0);
    assert.equal(send(core, [strip]), -1);
});

test('Wine visual Clear ignores inverted rectangles and shares one uniform per list', ()=>{
    const { core, log } = probe();
    assert.equal(core.reset(640, 480), 0);
    const list = record('Clear', 3, 1, 1, 0xffff0000, 0, 0,
        0, 480, 320, 240, 0, 0, 320, 240, 320, 240, 900, 600);
    assert.equal(send(core, [list]), 1);
    const partials = log.filter(([op])=>op === 'clear_rect');
    assert.deepEqual(partials.map(row=>row.slice(3, 7)), [[0, 0, 320, 240], [320, 240, 320, 240]]);
    assert.equal(partials[0][7], partials[1][7]);
    log.length = 0;
    assert.equal(send(core, [record('Clear', 0, 1, 1, 0, 0, 0)]), 1);
    assert.equal(send(core, [record('Clear', 2, 1, 1, 0, 0, 0, 0, 0, 4, 4)]), -1);
    assert.deepEqual(log, []);
});

test('alternating shader layouts and a mismatched sampler keep stable bindings', ()=>{
    const { core } = probe();
    let made = 0;
    const device = { ...recordingDevice(), createSampler: (/** @type {any} */ value)=>value,
        createBindGroup: ()=>({ id: ++made }) };
    const stats = { textureGroupHits: 0 };
    const images = imageAdapter(device, core, stats, {}, { createView(){} }, { createView(){} },
        (/** @type {any} */ x)=>x, (/** @type {any} */ x)=>x);
    const state = new Uint32Array(45);
    state[5] = 100;
    images.api.createTexture(100, 1, 1, 1, 0, 21, 1);
    const implicit = { reads: [512], signature: '512/0' };
    const explicit = { reads: [512], explicit: 1, signature: '512/1' };
    const cube = { reads: [768], signature: '768/0' };
    /** @param {any} ps */
    const bindTexture = ps=>images.binding(ps, state, 0, {}, {});
    const first = bindTexture(implicit);
    const second = bindTexture(explicit);
    const blank = bindTexture(cube);
    assert.equal(blank.refs[0].id, 0);
    assert.equal(bindTexture(cube) === blank, true);
    assert.equal(bindTexture(implicit) === first, true);
    assert.equal(bindTexture(explicit) === second, true);
    assert.equal(made, 3);
    assert.equal(stats.textureGroupHits, 3);
    images.api.releaseTexture(100);
    assert.throws(()=>bindTexture(cube), /Bad D3D9/);
    images.api.createCubeTexture(100, 1, 1, 0, 21, 1);
    assert.equal(bindTexture(cube).refs[0].id, 100);
    images.api.releaseTexture(100);
    images.dispose();
});

test('fixed highlights use the JS eye and viewer direction for transformed views', ()=>{
    const { replay, log, input } = probe();
    for (const matrix of [
        [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, -2, 1, 1],
        [0, 1, 0, 0, 0, 0, -1, 0, 1, 0, 0, 0, 2, 0, -1, 1],
        [2, -2, 1, 0, 2, 2, 1, 0, 1, -3, 5, 0, 0, 3, 2, 1],
        Array(16).fill(0),
    ])
    {
        assert.equal(replay(bytes(record('SetTransform', 2, 1, ...matrix.map(word)))), 1);
        for (const [name, eyeOf] of [['specular-local', eyePosition],
            ['specular-material', viewerDirection]])
        {
            log.length = 0;
            /** @type {any} */
            const scene = scenes.find(item=>item.name === name);
            assert.equal(replay(scene.bytes), scene.calls);
            const at = log.find(call=>call[0] === 'draw')[7];
            const uniforms = new Float32Array(input.buffer, input.byteOffset + at, 128);
            assert.deepEqual(uniforms.slice(120, 124), Float32Array.of(0.35, 0.75, 0.85, 0));
            assert.deepEqual(uniforms.slice(124, 128),
                Float32Array.of(.../** @type {any} */ (eyeOf)(matrix), 4));
        }
    }
});

test('unbound samplers preserve independent colour and alpha expressions', ()=>{
    const { replay, log, input } = probe();
    /** @param {string} name */
    function globals(name){
        /** @type {any} */
        const scene = scenes.find(item=>item.name === 'unbound-'+name);
        log.length = 0;
        assert.equal(replay(scene.bytes), scene.calls);
        const offset = log.find(call=>call[0] === 'draw')[7];
        return new Uint32Array(input.buffer, input.byteOffset+offset, 112);
    }
    const factor = globals('tfactor');
    assert.equal(factor[20] & 8, 8);
    assert.equal(factor[81] & 0xffff, 0x302);
    assert.equal(factor[82], 0x102);
    assert.equal(factor[83], 0x7f905530);
    const alpha = globals('alpha');
    assert.equal(alpha[81], 0x102);
    assert.equal(alpha[82] & 0xffff, 0x602);
    const implicit = globals('implicit-texture');
    assert.equal(implicit[81], 0x102);
    assert.equal(implicit[82] & 0xffff, 0x302);
    const temp = globals('temp');
    assert.equal(temp[20] & 24, 24);
    assert.equal(temp[91], 5);
    assert.equal(temp[100] & 0xffffff, 0x30507);
});

test('nonfinite DEF constants are bitcast at runtime', ()=>{
    const { core } = probe();
    const tokens = Uint32Array.of(0xfffe0200,
        0x05000051, 0xa00f0000, 0x7fc00000, 0xff800000, 0x7f800000, 0,
        0x02000001, 0xc00f0000, 0xa0e40000, 0xffff);
    new Uint32Array(core.memory.buffer, core.token_input(), tokens.length).set(tokens);
    const length = core.compile_shader(tokens.length, 0);
    assert.ok(length > 0);
    const code = new TextDecoder().decode(new Uint8Array(core.memory.buffer, core.wgsl(), length));
    assert.match(code, /let bits=vec4u\(2143289344u,4286578688u,2139095040u,0u\);/);
    assert.match(code, /return bitcast<vec4f>\(bits\);/);
});

test('masked SETP, predicated writes, IF p0 and BREAKP use per-component booleans', ()=>{
    const { core } = probe();
    /** @param {...number} ops */
    function compile(...ops){
        const tokens = Uint32Array.of(0xffff0300,
            0x0301005e, 0xb0051000, 0xa0e40000, 0xa0e40001,
            ...ops, 0x02000001, 0x800f0800, 0x80e40000, 0xffff);
        new Uint32Array(core.memory.buffer, core.token_input(), tokens.length).set(tokens);
        const length = core.compile_shader(tokens.length, 0);
        return length < 0 ? length
            : new TextDecoder().decode(new Uint8Array(core.memory.buffer, core.wgsl(), length));
    }
    const code = compile(0x01000026, 0xf0e40000,
        0x13000001, 0x800f0000, 0xb0e41000, 0xa0e40002,
        0x01000028, 0xbd551000,
        0x14000002, 0x80010000, 0xbdaa1000, 0xa0e40002, 0xa0e40003,
        43, 0x01000060, 0xb0ff1000, 39);
    assert.match(code, /p0=select\(p0,val,vec4<bool>\(true,false,true,false\)\)/);
    assert.match(code, /select\(r0,s0,p0.xyzw\)/);
    assert.match(code, /select\(r0,s0\+s1,!p0.zzzz\)/);
    assert.match(code, /if\(!p0.y\)/);
    assert.match(code, /if\(p0.w\)\{break;\}/);
    assert.ok(compile(0x01000060, 0xb0ff1000) < 0);
    assert.ok(compile(0x13000001, 0x800f0000, 0xb0e41001, 0xa0e40002) < 0);
});

test('both older rings reach GPU draw without a host command interpreter', ()=>{
    assert.deepEqual(WebAssembly.Module.imports(wasm).map(m=>m.name).sort(), [
        'clear', 'clear_rect', 'draw', 'drop_buffer', 'idle_buffer', 'make_buffer', 'read_buffer',
        'refused', 'stretch', 'submit', 'upload', 'write_buffer',
    ]);
    const vertices = new Array(15).fill(0);
    for (const api of [7, 8])
    {
        const { core, input, log } = probe();
        const slot = (api === 7 ? D3D7_COMMANDS : D3D8_COMMANDS).commandSlot;
        const program = bytes([slot('BeginScene'), 8, slot('SetRenderState'), 16, 137, 0],
            api === 7 ? [slot('DrawPrimitive'), 88, 4, 0x44, 1, 3, 0]
                : [slot('SetVertexShader'), 12, 0x44, slot('DrawPrimitiveUP'), 84, 4, 1, 1, 20],
            vertices, [slot('EndScene'), 8]);
        input.set(program);
        assert.equal(core.replay_legacy(api, program.length, 0), api === 7 ? 4 : 5);
        assert.equal(log.filter(entry=>entry[0] === 'draw').length, 1);
    }
});

test('both older command tables can be checked before the first device', ()=>{
    const sections = WebAssembly.Module.customSections(wasm, SECTION);
    assert.deepEqual(sections.slice(1).map(part=>new TextDecoder().decode(part)),
        [stampOf(D3D7_COMMANDS), stampOf(D3D8_COMMANDS)]);
});
