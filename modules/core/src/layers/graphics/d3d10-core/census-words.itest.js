/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every word the core stops with, by a program of Direct3D 11 that leads to it: the core drawing
 * alone stops with that word, and the census beside the JavaScript (`census.mjs`) tells it. The
 * words are read from the sources: one with no program here fails, and a program of a word that
 * is gone.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { deviceRooms, testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import {
    D3D10_BIND, D3D10_USAGE, D3D_FEATURE_LEVEL, DXGI_FORMAT, S_OK,
} from '../d3d10/constants.js';
import { D3D11CreateDevice } from '../d3d10/device.js';
import {
    add, assemble, cb, colouredVertexShader, dclConstantBuffer, dclInput, dclOutput,
    dclOutputSiv, dclUavTyped, lu, mov, o, ret, solidPixelShader, storeUavTyped,
    triangleGeometryShader, v,
} from '../d3d10/shader-fixtures.js';
import { SHADER_KIND, SYSTEM_VALUE } from '../d3d10/dxbc.js';
import { RESOURCE_DIMENSION, RETURN_TYPE } from '../d3d10/sm4.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { rustCensus, rustLive } from './rust-shaders.fixture.js';

const HERE = new URL('./', import.meta.url);
const { VERTEX_BUFFER, CONSTANT_BUFFER, SHADER_RESOURCE, RENDER_TARGET,
    DEPTH_STENCIL } = D3D10_BIND;
const { STAGING } = D3D10_USAGE;
const UNORDERED = 0x80, INDIRECT = 0x10, READ = 0x20000, SHARED = 2;
const { R8G8B8A8_UNORM, R32_UINT, R32_FLOAT, R32_TYPELESS, R16_FLOAT, R16_UNORM, D32_FLOAT,
    BC1_UNORM, R32G32B32A32_FLOAT } = DXGI_FORMAT;
const ELEMENTS = ['POSITION', 'COLOR'].map((SemanticName, at)=>({ SemanticName, SemanticIndex: 0,
    Format: R32G32B32A32_FLOAT, InputSlot: 0, AlignedByteOffset: at * 16, InputSlotClass: 0,
    InstanceDataStepRate: 0 }));
const BOX = { left: 0, top: 0, front: 0, right: 4, bottom: 4, back: 1 };

/** Reads a constant where a vertex buffer may be bound. */
const constantVertexShader = ()=>assemble({ kind: SHADER_KIND.VERTEX,
    inputs: [{ name: 'POSITION', register: 0 }, { name: 'COLOR', register: 1 }],
    outputs: [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 },
        { name: 'COLOR', register: 1 }],
    instructions: [dclConstantBuffer(0, 1), dclInput(v(0)), dclInput(v(1)),
        dclOutputSiv(o(0), SYSTEM_VALUE.POSITION), dclOutput(o(1)), add(o(0), v(0), cb(0, 0)),
        add(o(1), v(1), cb(0, 0)), ret()] });
/** Writes a texel through a view. */
const writingPixelShader = ()=>assemble({ kind: SHADER_KIND.PIXEL,
    inputs: [{ name: 'SV_POSITION', systemValue: SYSTEM_VALUE.POSITION, register: 0 }],
    outputs: [{ name: 'SV_TARGET', systemValue: SYSTEM_VALUE.TARGET, register: 0 }],
    instructions: [dclUavTyped(1, RESOURCE_DIMENSION.TEXTURE2D, RETURN_TYPE.UINT),
        dclOutput(o(0)), storeUavTyped({ type: 30, indices: [1] }, lu(0, 0, 0, 0),
            lu(1, 1, 1, 1)), mov(o(0), lu(0, 0, 0, 0)), ret()] });

/** A device of Direct3D 11 drawn by the core, or by the JavaScript under a census.
 * @param {any} extra @param {string[]} features */
function deviceWith(extra, features){
    const gpu = createFakeDevice({ features });
    const gpuDevice = /** @type {any} */ (gpu.device);
    gpuDevice.features ??= new Set();
    const memory = new Uint8Array(1 << 20);
    let next = 0x10000;
    /** @type {any} */
    const out = { wantDevice: true };
    assert.equal(D3D11CreateDevice(null, 1, null, 0, [D3D_FEATURE_LEVEL.LEVEL_11_0], out, {
        ...deviceRooms(), gpuDevice, compressedTextures: true,
        backend: createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
            presentTo: ()=>{}, now: ()=>0 }),
        guest: { allocate: (/** @type {number} */ bytes)=>{
            const at = next;
            next += bytes + 0xfff & ~0xfff;
            return at;
        }, free: ()=>{}, memory: portOver(memory) },
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        divergence: ()=>{}, ...extra }), S_OK);
    const { device } = out;
    /** @param {string} method @param {any[]} args */
    const made = (method, ...args)=>{
        const held = /** @type {any} */ ({});
        assert.equal(device[method](...args, held), S_OK, method);
        return held.resource ?? held.view ?? held.shader ?? held.layout ?? held.state
            ?? held.query ?? held.predicate;
    };
    return { device, made,
        /** @param {number} ByteWidth @param {number} BindFlags @param {any} [more] */
        buffer: (ByteWidth, BindFlags, more)=>made('CreateBuffer', { ByteWidth, Usage: 0, BindFlags,
            CPUAccessFlags: 0, MiscFlags: 0, ...more }, null),
        /** @param {number} Format @param {number} BindFlags @param {any} [more] */
        texture: (Format, BindFlags, more)=>made(more?.Depth ? 'CreateTexture3D'
            : 'CreateTexture2D', { Width: 8, Height: 8, MipLevels: 1,
            ...more?.Depth ? {} : { ArraySize: 1, SampleDesc: { Count: 1, Quality: 0 } }, Format,
            Usage: 0, BindFlags, CPUAccessFlags: 0, MiscFlags: 0, ...more }, null) };
}
/** @typedef {ReturnType<typeof deviceWith>} World */
const STAGED = { Usage: STAGING, CPUAccessFlags: READ };

/** All a triangle takes bound, but what a case binds in its place. @param {World} world
 * @param {{ vertex?: Uint8Array, pixel?: Uint8Array }} [with_] */
function bound(world, with_ = {}){
    const { device, made, buffer, texture } = world;
    const { vertex = colouredVertexShader(), pixel = solidPixelShader([1, 0, 0, 1]) } = with_;
    device.VSSetShader(made('CreateVertexShader', vertex));
    device.PSSetShader(made('CreatePixelShader', pixel));
    device.IASetInputLayout(made('CreateInputLayout', ELEMENTS, vertex));
    device.IASetVertexBuffers(0, [buffer(96, VERTEX_BUFFER)], [32], [0]);
    device.IASetPrimitiveTopology(4);
    device.OMSetRenderTargets([made('CreateRenderTargetView',
        texture(R8G8B8A8_UNORM, RENDER_TARGET), null)], null);
    device.RSSetViewports([{ TopLeftX: 0, TopLeftY: 0, Width: 8, Height: 8, MinDepth: 0,
        MaxDepth: 1 }]);
}
/** A staged resource the GPU is still writing into. @param {World} world @param {any} staged
 * @param {any} from */
const landing = ({ device }, staged, from)=>{
    device.CopyResource(staged, from);
    return staged;
};
/** @param {World} world @param {any} resource @param {number} Format */
const writtenView = ({ made }, resource, Format)=>made('CreateUnorderedAccessView', resource,
    { Format, ViewDimension: 4, MipSlice: 0 });

/** What the GPU has for a program, which stops for the lack of it or only past it.
 * @type {Record<string, string[]>} */
const GPU_HAS = { 'a volume of compressed blocks': ['texture-compression-bc'] };

/** What stops the core, by its word, and a program that meets it.
 * @type {Record<string, (world: World) => void>} */
const PROGRAMS = {
    'a draw through a geometry shader': world=>{
        bound(world);
        world.device.GSSetShader(world.made('CreateGeometryShader', triangleGeometryShader()));
        world.device.Draw(3, 0);
    },
    'a draw through the tessellator': world=>{
        bound(world);
        world.device.IASetPrimitiveTopology(35);
        world.device.Draw(3, 0);
    },
    'a shader that writes through views': world=>{
        bound(world, { pixel: writingPixelShader() });
        world.device.Draw(3, 0);
    },
    'a buffer bound as constants and made for something else': world=>{
        bound(world, { vertex: constantVertexShader() });
        world.device.VSSetConstantBuffers(0, [world.buffer(64, VERTEX_BUFFER)]);
        world.device.Draw(3, 0);
    },
    'a view as DXGI format': world=>{
        // Of many samples, which a GPU carries into no texture of a second format.
        const texture = world.texture(R32_TYPELESS, SHADER_RESOURCE | RENDER_TARGET,
            { SampleDesc: { Count: 4, Quality: 0 } });
        [R32_FLOAT, R32_UINT].forEach(Format=>world.made('CreateShaderResourceView', texture,
            { Format, ViewDimension: 6 }));
    },
    'a texture of format': world=>{
        world.texture(BC1_UNORM, SHADER_RESOURCE);
    },
    'a volume of compressed blocks': world=>{
        world.texture(BC1_UNORM, SHADER_RESOURCE, { Depth: 4 });
    },
    'a write into a buffer that begins inside a word': world=>world.device.UpdateSubresource(
        world.buffer(64, VERTEX_BUFFER), 0, { ...BOX, left: 2, right: 6, bottom: 1 },
        new Uint8Array(4), 0, 0),
    'a write into a buffer that ends inside a word': world=>world.device.UpdateSubresource(
        world.buffer(64, VERTEX_BUFFER), 0, { ...BOX, right: 3, bottom: 1 }, new Uint8Array(3), 0,
        0),
    'a copy between buffers that begins or ends inside a word': world=>
        world.device.CopySubresourceRegion(world.buffer(64, VERTEX_BUFFER), 0, 2, 0, 0,
            world.buffer(64, VERTEX_BUFFER), 0, { ...BOX, bottom: 1 }),
    'constants copied from what only the GPU has': world=>world.device.CopyResource(
        world.buffer(64, CONSTANT_BUFFER), world.buffer(64, VERTEX_BUFFER)),
    'constants copied from what is on its way back from the GPU': world=>
        world.device.CopyResource(world.buffer(64, CONSTANT_BUFFER), landing(world,
            world.buffer(64, 0, STAGED), world.buffer(64, VERTEX_BUFFER))),
    'bytes on their way back written into a depth texture of': world=>world.device.CopyResource(
        world.texture(D32_FLOAT, DEPTH_STENCIL), landing(world, world.texture(D32_FLOAT, 0, STAGED),
            world.texture(D32_FLOAT, DEPTH_STENCIL))),
    'a copy between textures whose texels are kept in other ways': world=>
        world.device.CopySubresourceRegion(world.texture(R16_UNORM, SHADER_RESOURCE), 0, 0, 0, 0,
            world.texture(R16_FLOAT, SHADER_RESOURCE), 0, null),
    'a copy between textures of other samples': world=>world.device.CopyResource(
        world.texture(R8G8B8A8_UNORM, SHADER_RESOURCE), world.texture(R8G8B8A8_UNORM,
            RENDER_TARGET, { SampleDesc: { Count: 4, Quality: 0 } })),
    'a copy between a depth texture and another': world=>world.device.CopyResource(
        world.texture(R32_TYPELESS, SHADER_RESOURCE), world.texture(R32_TYPELESS, DEPTH_STENCIL)),
    'a texture shared between devices': world=>{
        world.texture(R8G8B8A8_UNORM, RENDER_TARGET, { MiscFlags: SHARED });
    },
    'a draw whose counts a buffer has': world=>{
        bound(world);
        world.device.DrawInstancedIndirect(world.buffer(16, 0, { MiscFlags11: INDIRECT }), 0);
    },
    'a clear of a view written through': world=>world.device.ClearUnorderedAccessViewUint(
        writtenView(world, world.texture(R32_UINT, UNORDERED), R32_UINT), [1, 2, 3, 4]),
    'the count of a view written through': world=>world.device.CopyStructureCount(
        world.buffer(16, VERTEX_BUFFER), 0, world.made('CreateUnorderedAccessView', world.buffer(64,
            UNORDERED, { MiscFlags11: 0x40, StructureByteStride: 16 }), { Format: 0,
            ViewDimension: 1, FirstElement: 0, NumElements: 4, Flags: 2 })),
    'a device context opened over a texture': world=>world.texture(DXGI_FORMAT.B8G8R8A8_UNORM,
        RENDER_TARGET, { MiscFlags: 0x20 }).OpenDC(false),
    'a compute shader': world=>world.device.Dispatch(1, 1, 1),
    'a draw of what was streamed out': world=>{
        bound(world);
        world.device.DrawAuto();
    },
    'vertices streamed out': world=>world.device.SOSetTargets(
        [world.buffer(64, D3D10_BIND.STREAM_OUTPUT)], [0]),
    'a draw that hangs on a predicate': world=>{
        bound(world);
        world.device.SetPredication(world.made('CreatePredicate', { Query: 5, MiscFlags: 0 }),
            true);
        world.device.Draw(3, 0);
    },
};
/** What the census does not tell yet, and why. One it learns to tell leaves this list. */
const UNTOLD = {
    'a buffer bound as constants and made for something else': 'the JavaScript stops at the draw'
        + ' before the core is given it',
};
/** What the words of a copy between textures begin with. */
const COPY = 'a copy between ';
/** Stops no program of Direct3D leads to: the core's own mistakes. */
const OF_ITS_OWN = ['more words than there was room for', 'a call before `begin`',
    'a landing in no memory', 'a mistake of its own at'];
/** Stops the device's rules keep every program from, and by what. */
const KEPT_FROM = {
    'levels made of a texture that is no target': 'GENERATE_MIPS is refused without RENDER_TARGET',
    'a copy between texels of other sizes': 'a copy is between formats of one group',
};

/** A word as far as it is the same for everything it is said of. @param {string} text */
const plain = text=>(/^[^{;:,]*/.exec(text)?.[0].trimEnd() ?? '').replace(/ format \d.*$/, ' format')
    .replace(/ of DXGI format$/, ' of');

/** Every word the sources stop with. */
function words(){
    /** @type {Set<string>} */
    const all = new Set();
    for (const file of readdirSync(HERE).filter(name=>/\.rs$|^live\.mjs$/.test(name)))
    {
        const text = readFileSync(new URL(file, HERE), 'utf8');
        // What hands a word on has none of its own.
        const calls = [...text.matchAll(
            /\b(?:cannot|lacks|return refused)\((?!what|detail)/g)].length;
        const found = [...text.matchAll(
            /\b(cannot|lacks|return refused)\(\s*(?:&(?:alloc::)?format!\(\s*)?(["'])([^]*?)\2/g)];
        assert.equal(found.length, calls, `${file}: a word this reader does not see`);
        found.forEach(([, by, , word])=>
            all.add(plain(by === 'return refused' ? COPY + word : word)));
    }
    assert.ok(all.delete(COPY.trimEnd()), 'the words of a copy are said by `refused`');
    return all;
}

test('every word the core stops with has a program here, and every program a word', ()=>{
    const known = [...Object.keys(PROGRAMS), ...OF_ITS_OWN, ...Object.keys(KEPT_FROM)];
    assert.deepEqual([...words()].sort(), known.sort());
});

/** What the core drawing alone stops with. @param {string} word */
const stopOf = word=>{
    const world = deviceWith({ live: rustLive }, GPU_HAS[word] ?? []);
    try
    {
        PROGRAMS[word](world);
    }
    catch (e){
        return plain(/** @type {Error} */ (e).message.replace(/^.*cannot draw this yet: /, ''));
    }
    return 'nothing';
};
/** The words a census tells of a device's calls, sorted. @param {World} world */
const toldBy = ({ device })=>device.diagnostics().coreLacks.map((/** @type {string} */ line)=>
    plain(line.replace(/^.*? s: /, ''))).sort();

for (const word of Object.keys(PROGRAMS))
{
    test(`the census tells what stops the core: ${word}`, ()=>{
        assert.equal(stopOf(word), word);
        const world = deviceWith({ live: rustCensus }, GPU_HAS[word] ?? []);
        try
        {
            PROGRAMS[word](world);
        }
        catch (e){
            // The JavaScript's own stop, at a buffer of vertices read as constants.
            assert.match(String(e), /is handed no room in the run cache/);
        }
        // A draw left out is lost as well.
        assert.deepEqual(toldBy(world).filter((/** @type {string} */ one)=>one !== 'lost'),
            Object.hasOwn(UNTOLD, word) ? [] : [word]);
    });
}
