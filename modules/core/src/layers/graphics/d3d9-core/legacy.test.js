/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesMadeIn } from '../opengl/allocation-by-file.fixture.js';
import { D3D7_COMMANDS } from '../d3d7/commands.js';
import { D3D8_COMMANDS } from '../d3d8/commands.js';
import { machine, PARAMETERS } from '../d3d9/kept-draws.fixture.js';
import { createDirect3D7 } from '../d3d7/device.js';
import { DEVICE_IDS } from '../d3d7/constants.js';
import { createDirectDraw } from '../ddraw/table.fixture.js';
import { DDSD_CAPS, DDSD_WIDTH, DDSD_HEIGHT, DDSCAPS_3DDEVICE, DDSCL_NORMAL,
    DDSCAPS_OFFSCREENPLAIN } from '../ddraw/constants.js';
import { spentLine } from './adapter.mjs';
import { createHere } from './live/twin.fixture.mjs';
import { rustFactory } from './live/root.mjs';
import { sevenServices } from './live/seven.mjs';
import { eightRoot } from './legacy.mjs';
import { testSpanSets } from '../../../system/byte-spans.fixture.js';

/** @param {any} [onScreen] */
function devices(onScreen){
    const { gpu, services } = machine({});
    const options = { ...services, onScreen,
        gpuDevice: Object.assign(gpu.device, { queue: gpu.queue }),
        watchWrites: ()=>({ sets: testSpanSets, brought: ()=>0 }) };
    /** @type {any} */
    const out = {};
    assert.equal(eightRoot(options, createHere).CreateDevice(PARAMETERS, out), 0);
    const draw = createDirectDraw({ version: 7, screenWidth: 8, screenHeight: 8,
        allocate: services.allocate });
    draw.setCooperativeLevel(0x10044, DDSCL_NORMAL);
    const target = draw.createSurface({ flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT,
        caps: DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN, width: 8, height: 8 });
    const root = createDirect3D7(draw, sevenServices(options, createHere));
    const { device } = root.createDevice(DEVICE_IDS.TNLHAL, target.surface);
    return { gpu, seven: /** @type {any} */ (device), eight: out.device };
}

test('bad tails never issue a partial vector or replay the prefix', ()=>{
    const { seven, eight } = devices();
    const slot = D3D8_COMMANDS.commandSlot;
    for (const tail of [[slot('SetTransform'), 16, 2, 1],
        [slot('DrawPrimitiveUP'), 24, 4, 0xffffffff, 1, 16],
        [slot('SetTexture'), 16, 0, 7], [slot('EndScene'), 9], [0xffffffff, 8]])
    {
        const bytes = new Uint8Array(new Uint32Array([0, slot('BeginScene'), 8, ...tail]).buffer);
        assert.throws(()=>eight.commands(bytes, [], 4), /D3D9/);
        assert.equal(eight.inScene, false);
    }
    seven.release();
    eight.release();
});

test('a shader of version 8 that is refused is a loss that says why', ()=>{
    const { gpu, services } = machine({});
    /** @type {any[]} */
    const said = [];
    /** @type {any} */
    let asked;
    eightRoot({ ...services, divergence: (/** @type {any[]} */ ...args)=>said.push(args),
        gpuDevice: Object.assign(gpu.device, { queue: gpu.queue }),
        watchWrites: ()=>({ sets: testSpanSets, brought: ()=>0 }) },
    (/** @type {any[]} */ ...args)=>{
        asked = args.find(one=>one?.shaderRefused);
        return /** @type {any} */ (createHere)(...args);
    }).CreateDevice(PARAMETERS, {});
    asked.shaderRefused({ id: 9, pixel: true, code: -5, word: 12, opcode: 66 });
    assert.deepEqual(said, [['Direct3D 8',
        'pixel shader 9 was not drawn (compiler error -5 at word 12, opcode 66)', 'loss']]);
});

test('a shader of every version 8 has is compiled, its inputs those of its declaration', ()=>{
    const { eight } = devices();
    const made = { handle: 0 };
    const position = [0x20000000, 0x40020000, 0xffffffff];
    const coloured = [0x20000000, 0x40020000, 0x40040005, 0x40010007, 0xffffffff];
    const coords = [1, 0xe00f0000, 0x90e40007];
    for (const version of [0xfffe0100, 0xfffe0101])
    {
        // mov oPos, v0; and with mov oD0, v5 and mov oT0, v7 after it.
        const place = [version, 1, 0xc00f0000, 0x90e40000];
        assert.equal(eight.CreateVertexShader(position, [...place, 0xffff], made), 0);
        assert.equal(eight.CreateVertexShader(coloured,
            [...place, 1, 0xd00f0000, 0x90e40005, ...coords, 0xffff], made), 0);
        // A declaration of the function's own says nothing: v0 is called a normal here.
        assert.equal(eight.CreateVertexShader(position,
            [version, 31, 0x80000003, 0x900f0000, ...place.slice(1), 0xffff], made), 0);
    }
    for (let minor = 0; minor <= 4; minor++)
    {
        // mov r0, v0
        assert.equal(eight.CreatePixelShader(
            [0xffff0100 + minor, 1, 0x800f0000, 0x90e40000, 0xffff], made), 0);
    }
    const { lastShaderError, unavailableShaders } = eight.diagnostics().rustD3D8;
    assert.deepEqual([lastShaderError, unavailableShaders], [undefined, undefined]);
    eight.release();
});

test('idle Rust devices create no buffers, textures or JS garbage', async()=>{
    const { seven, eight, gpu } = devices();
    const empty = new Uint8Array(0);
    /** @type {readonly never[]} */
    const none = Object.freeze([]);
    const rest = ()=>{
        for (let i = 0; i < 10000; i++)
        {
            seven.commands(empty, none);
            eight.commands(empty, none);
        }
    };
    gpu.reset();
    rest();
    assert.equal(await bytesMadeIn(['d3d9-core/legacy.mjs'], rest, { windows: 6 }), 0);
    assert.deepEqual(gpu.calls, []);
    assert.equal(seven.diagnostics().rustD3D7.batches, 0);
    assert.equal(eight.diagnostics().rustD3D8.batches, 0);
    seven.release();
    eight.release();
});

test('version 8 handles select a native declaration and shader independently of FVF', ()=>{
    const { seven, eight } = devices();
    /** @type {any} */
    const vs = {};
    /** @type {any} */
    const ps = {};
    /** @type {any} */
    const current = {};
    assert.equal(eight.CreateVertexShader([0x20000000, 0x40030000, 0xffffffff],
        [0xfffe0101, 1, 0xc00f0000, 0x90e40000, 0xffff], vs), 0);
    assert.equal(eight.CreatePixelShader([0xffff0101, 1, 0x800f0000, 0xa0e40000, 0xffff], ps), 0);
    const slot = D3D8_COMMANDS.commandSlot;
    const records = Uint32Array.of(slot('SetVertexShader'), 12, vs.handle,
        slot('SetPixelShader'), 12, ps.handle, slot('SetPixelShaderConstant'), 36,
        1, 0, 1, 0, 0x3f800000, 0, 0);
    assert.equal(eight.commands(new Uint8Array(records.buffer)), 3);
    const probe = eight.countedBy;
    assert.equal(probe.boundDeclaration(), vs.handle);
    assert.equal(probe.boundShader(false), vs.handle);
    assert.equal(probe.boundShader(true), ps.handle);
    assert.equal(eight.GetPixelShaderConstant(1, 1, current), 0);
    assert.deepEqual([...current.values], [0, 1, 0, 0]);
    assert.equal(eight.SetVertexShader(0x44), 0);
    assert.equal(probe.boundDeclaration(), 0);
    assert.equal(probe.boundShader(false), 0);
    assert.equal(probe.boundShader(true), ps.handle);
    assert.equal(eight.DeletePixelShader(ps.handle), 0);
    assert.equal(probe.boundShader(true), 0);
    assert.equal(eight.DeleteVertexShader(vs.handle), 0);
    seven.release();
    eight.release();
});

test('both native devices capture state at the instruction and roll back bad batches', ()=>{
    const { seven, eight } = devices();
    for (const device of [seven, eight])
    {
        /** @type {any} */
        const out = {};
        const slot = (device === seven ? D3D7_COMMANDS : D3D8_COMMANDS).commandSlot;
        const cull = slot('SetRenderState');
        const apply = slot('ApplyStateBlock');
        const capture = slot('CaptureStateBlock');
        const send = (/** @type {number[]} */ ...words)=>
            device.commands(new Uint8Array(Uint32Array.from(words).buffer));
        assert.equal(device.SetRenderState(22, 2), 0);
        assert.equal(device.BeginStateBlock(), 0);
        assert.equal(device.SetRenderState(22, 3), 0);
        assert.equal(device.EndStateBlock(out), 0);
        const id = out.handle;
        assert.equal(device.GetRenderState(22, out), 0);
        assert.equal(out.value, 2);
        assert.equal(device.ApplyStateBlock(id), 0);
        assert.equal(device.GetRenderState(22, out), 0);
        assert.equal(out.value, 3);
        assert.equal(send(cull, 16, 22, 1, capture, 12, id, cull, 16, 22, 2, apply, 12, id), 4);
        assert.equal(device.GetRenderState(22, out), 0);
        assert.equal(out.value, 1);
        assert.throws(()=>send(cull, 16, 22, 2, capture, 12, id, cull, 7), /D3D9/);
        assert.equal(device.ApplyStateBlock(id), 0);
        assert.equal(device.GetRenderState(22, out), 0);
        assert.equal(out.value, 1);
        assert.equal(device.DeleteStateBlock(id), 0);
        assert.equal(device.CreateStateBlock(1, out), 0);
        assert.equal(device.SetRenderState(22, 2), 0);
        assert.equal(device.ApplyStateBlock(out.handle), 0);
        assert.equal(device.GetRenderState(22, out), 0);
        assert.equal(out.value, 1);
        device.release();
    }
});

test('captured resources outlive their input reference array', ()=>{
    const { seven, eight } = devices();
    /** @type {any} */
    const out = {};
    assert.equal(eight.CreateVertexBuffer(60, 0, 0x44, 1, out), 0);
    const vb = out.buffer;
    assert.equal(eight.CreateStateBlock(1, out), 0);
    const slot = D3D8_COMMANDS.commandSlot;
    const words = Uint32Array.of(slot('SetStreamSource'), 20, 0, 1, 20,
        slot('CaptureStateBlock'), 12, out.handle, slot('SetStreamSource'), 20, 0, 0, 0);
    assert.equal(eight.commands(new Uint8Array(words.buffer), [vb, null]), 3);
    assert.equal(eight.ApplyStateBlock(out.handle), 0);
    /** @type {any} */
    const stream = {};
    assert.equal(eight.GetStreamSource(0, stream), 0);
    assert.equal(stream.buffer === vb, true);
    assert.equal(stream.stride, 20);
    assert.equal(eight.DeleteStateBlock(out.handle), 0);
    eight.SetStreamSource(0, null, 0);
    stream.buffer.release();
    vb.release();
    seven.release();
    eight.release();
});

test('legacy getters observe Rust transforms and translated sampler values', ()=>{
    const { seven, eight } = devices();
    for (const device of [seven, eight])
    {
        /** @type {any} */
        const out = {};
        const world = device === seven ? 1 : 256;
        const matrix = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1);
        assert.equal(device.SetTransform(world, matrix), 0);
        assert.equal(device.MultiplyTransform(world, matrix), 0);
        assert.equal(device.GetTransform(world, out), 0);
        assert.equal(out.matrix[12], 4);
        for (const [type, value] of [[13, 3], [16, 5], [18, 2], [1, 2]])
        {
            assert.equal(device.SetTextureStageState(0, type, value), 0);
            assert.equal(device.GetTextureStageState(0, type, out), 0);
            assert.equal(out.value, value);
        }
        device.release();
    }
});

test('a direct indexed version 7 draw uses one native transaction', ()=>{
    const { seven, eight } = devices();
    const vertices = new Uint8Array(60);
    const indices = new Uint8Array(Uint16Array.of(0, 1, 2).buffer);
    assert.equal(seven.BeginScene(), 0);
    const count = seven.diagnostics().rustD3D7.records;
    assert.equal(seven.DrawIndexedPrimitive(4, 0x44, vertices, 3, indices, 3), 0);
    assert.equal(seven.diagnostics().rustD3D7.records, count + 1);
    assert.equal(seven.diagnostics().rustD3D7.draws, 1);
    assert.equal(seven.EndScene(), 0);
    seven.release();
    eight.release();
});

test('Reset and Release return a lent screen before destroying its texture', ()=>{
    /** @type {any} */
    let lent;
    let kept = 0;
    const { seven, eight } = devices({
        overwriting(/** @type {any} */ texture){
            if (texture === lent)
            {
                assert.ok(!texture.destroyed);
                kept++;
                lent = null;
            }
        },
        submitting(){},
        wrote(){},
    });
    for (const width of [8, 12])
    {
        assert.equal(eight.Present(), 0);
        lent = eight.countedBy.texture;
        const shown = lent;
        if (width === 8)
        {
            assert.equal(eight.Reset({ ...PARAMETERS, backBufferWidth: 12 }), 0);
        }
        else
        {
            eight.release();
        }
        assert.ok(shown.destroyed);
        assert.equal(lent, null);
    }
    assert.equal(kept, 2);
    seven.release();
});

test('a device the program never released ends with its root, whichever version made it', ()=>{
    const held = ()=>(spentLine().match(/a device holds/g) ?? []).length;
    const before = held();
    for (const version of [7, 8, 9])
    {
        const { gpu, services } = machine({});
        let live = 0;
        const make = gpu.device.createTexture;
        gpu.device.createTexture = (/** @type {any} */ descriptor)=>{
            const made = make(descriptor), destroy = made.destroy;
            live++;
            made.destroy = ()=>{
                live--;
                destroy.call(made);
            };
            return made;
        };
        const options = { ...services, gpuDevice: Object.assign(gpu.device, { queue: gpu.queue }),
            watchWrites: ()=>({ sets: testSpanSets, brought: ()=>0 }) };
        /** @type {() => void} */
        let close;
        if (version === 7)
        {
            const draw = createDirectDraw({ version: 7, screenWidth: 8, screenHeight: 8,
                allocate: services.allocate });
            draw.setCooperativeLevel(0x10044, DDSCL_NORMAL);
            const target = draw.createSurface({ flags: DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT,
                caps: DDSCAPS_3DDEVICE | DDSCAPS_OFFSCREENPLAIN, width: 8, height: 8 });
            const own = sevenServices(options, createHere);
            createDirect3D7(draw, own).createDevice(DEVICE_IDS.TNLHAL, target.surface);
            close = own.close;
        }
        else
        {
            const factory = version === 9 ? rustFactory(services, createHere, assert.fail, true)
                : null;
            /** @type {any} */
            const root = factory ? factory.make(options) : eightRoot(options, createHere);
            assert.equal(root.CreateDevice(PARAMETERS, {}), 0);
            close = factory?.closeAll ?? root.close;
        }
        assert.ok(live > 0 && held() === before + 1, `version ${version} made its own`);
        close();
        assert.deepEqual([live, held()], [0, before], `version ${version} left nothing`);
        close();
    }
});
