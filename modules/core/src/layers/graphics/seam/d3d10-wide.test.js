/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every method of DXGI, Direct3D 10, its effects and the shader reflection that takes a
 * pointer, called with ones past 4 GiB as a 64-bit program may hold them, and above 2 GiB as
 * a 32-bit one may: each is taken whole.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guidBytes } from '../../../system/guid.js';
import { D3D10_BIND, DXGI_FORMAT, IID } from '../d3d10/constants.js';
import { DXGI_SWAP_CHAIN_DESC, writeSwapChainDesc } from '../d3d10/structs.js';
import {
    constantBufferShader, passThroughVertexShader, resourceDefinitions, withChunks,
} from '../d3d10/shader-fixtures.js';
import { VARIABLE_KIND } from '../d3d10/effect-object.js';
import { FX_KIND, effectBinary } from '../d3d10/effect-fixtures.js';
import { objectsOf, privateOf, seamIn } from './d3d10-wide.fixture.js';
import {
    OUT, P, after, asked, because, holding, made, of, processAt, room,
    wrongAddresses,
} from './wide.fixture.js';
import {
    ID3D10BLENDSTATE1_SLOTS, ID3D10BUFFER_SLOTS, ID3D10DEVICE1_SLOTS, ID3D10QUERY_SLOTS,
    ID3D10SHADERREFLECTIONCONSTANTBUFFER_SLOTS, ID3D10SHADERREFLECTIONTYPE_SLOTS,
    ID3D10SHADERREFLECTIONVARIABLE_SLOTS, ID3D10SHADERRESOURCEVIEW1_SLOTS, ID3D10STATE_SLOTS,
    ID3D10TEXTURE_SLOTS, ID3D11SHADERREFLECTION_SLOTS,
    IDXGIADAPTER4_SLOTS, IDXGIDEVICE4_SLOTS, IDXGIFACTORY7_SLOTS, IDXGIKEYEDMUTEX_SLOTS,
    IDXGIOUTPUT6_SLOTS, IDXGIRESOURCE1_SLOTS, IDXGISURFACE1_SLOTS, IDXGISWAPCHAIN4_SLOTS,
} from './d3d10.js';
import {
    EFFECT_VARIABLE_INTERFACES, ID3D10EFFECTPASS_SLOTS, ID3D10EFFECTTECHNIQUE_SLOTS,
    ID3D10EFFECTTYPE_SLOTS, ID3D10EFFECTVARIABLE_SLOTS, ID3D10EFFECT_SLOTS,
} from './d3d10-effect.js';

/** @typedef {import('./wide.fixture.js').WideProcess} WideProcess */
/** @typedef {import('./wide.fixture.js').WideInterface} WideInterface */

const DEVICE = ID3D10DEVICE1_SLOTS;
const RGBA8 = DXGI_FORMAT.R8G8B8A8_UNORM;
const HARDWARE = 0;
/** The low dword of the first adapter's LUID. */
const ADAPTER_LUID = 1;
/** DXGI_SWAP_EFFECT_FLIP_DISCARD, and the flag its latency object needs. */
const FLIP_DISCARD = 4;
const WAITABLE = 0x40;

/** What a process has made: its seam, its device, its swap chain. */
/** @type {WeakMap<WideProcess, { seam: any, device: number, chain: number }>} */
const worlds = new WeakMap();
/** @param {WideProcess} process */
const world = process=>{
    const known = worlds.get(process);
    if (known)
    {
        return known;
    }
    const { memory, allocate } = process;
    const seam = seamIn(process);
    const descAt = allocate(DXGI_SWAP_CHAIN_DESC.SIZE * 2);
    writeSwapChainDesc(memory.guest, descAt, {
        bufferDesc: { width: 8, height: 8, refreshNumerator: 60, refreshDenominator: 1,
            format: RGBA8, scanlineOrdering: 0, scaling: 0 },
        sampleDesc: { count: 1, quality: 0 }, bufferUsage: 0x20, bufferCount: 2,
        outputWindow: 0x1234, windowed: true, swapEffect: FLIP_DISCARD, flags: WAITABLE,
    });
    const [chainAt, deviceAt] = [allocate(8), allocate(8)];
    assert.equal(/** @type {any} */ (seam.libraries['D3D10.dll']).D3D10CreateDeviceAndSwapChain
        .handler([0, HARDWARE, 0, 0, 29, descAt, chainAt, deviceAt]), 0);
    const found = { seam, device: memory.guest.ptr(deviceAt), chain: memory.guest.ptr(chainAt) };
    worlds.set(process, found);
    return found;
};
const device = (/** @type {WideProcess} */ process)=>
    asked(process, world(process).device, IID.ID3D10Device1);
const object = objectsOf(DEVICE, device);
/** An object as another of its interfaces. */
const as = (/** @type {(process: WideProcess) => number} */ make, /** @type {string} */ id)=>
    (/** @type {WideProcess} */ process)=>asked(process, make(process), id);

const SAMPLED = D3D10_BIND.SHADER_RESOURCE | D3D10_BIND.RENDER_TARGET;
const texture = object('CreateTexture2D', [4, 4, 1, 1, RGBA8, 1, 0, 0, SAMPLED, 0, 0], 0, OUT);
const drawnOn = object('CreateTexture2D', [4, 4, 1, 1, DXGI_FORMAT.B8G8R8A8_UNORM, 1, 0, 0,
    D3D10_BIND.RENDER_TARGET, 0, 0x20], 0, OUT);
const shared = object('CreateTexture2D', [4, 4, 1, 1, RGBA8, 1, 0, 0, SAMPLED, 0, 2], 0, OUT);
const keyed = object('CreateTexture2D', [4, 4, 1, 1, RGBA8, 1, 0, 0, SAMPLED, 0, 0x10], 0, OUT);
const staged = object('CreateTexture2D', [4, 4, 1, 1, RGBA8, 1, 0, 3, 0, 0x30000, 0], 0, OUT);
const buffer = object('CreateBuffer', [64, 3, 0, 0x30000, 0], 0, OUT);
const plainBuffer = object('CreateBuffer', [64, 0, D3D10_BIND.VERTEX_BUFFER, 0, 0], 0, OUT);
const blended = object('CreateBlendState1', [0, 0, ...Array(8).fill([0, 2, 1, 1, 2, 1, 1, 15])
    .flat()], OUT);
/** @param {WideProcess} process */
const factory = process=>{
    const out = process.allocate(8);
    assert.equal(world(process).seam.libraries['DXGI.dll'].CreateDXGIFactory1.handler(
        [guidIn(process, IID.IDXGIFactory1), out]), 0);
    return asked(process, process.memory.guest.ptr(out), IID.IDXGIFactory7);
};
const adapter = (/** @type {WideProcess} */ process)=>made(process, IDXGIDEVICE4_SLOTS,
    asked(process, world(process).device, IID.IDXGIDevice4), 'GetAdapter', OUT);
const output = (/** @type {WideProcess} */ process)=>
    made(process, IDXGIADAPTER4_SLOTS, adapter(process), 'EnumOutputs', 0, OUT);

/** @param {WideProcess} process @param {string} id */
const guidIn = (process, id)=>{
    const at = process.allocate(16);
    process.memory.guest.setBytes(at, guidBytes(id));
    return at;
};
/** @param {WideProcess} process @param {Uint8Array} bytes */
const bytesIn = (process, bytes)=>{
    const at = process.allocate(bytes.length);
    process.memory.guest.setBytes(at, bytes);
    return at;
};

/** A shader with a resource, a parameter in and one out. */
const bound = ()=>withChunks(passThroughVertexShader(), [{ name: 'RDEF',
    bytes: resourceDefinitions({ target: 0xfffe0400, flags: 0, buffers: [], bindings: [
        { name: 'tex', type: 2, returnType: 5, dimension: 4, samples: 0xffffffff, bindPoint: 3,
            flags: 12 }] }) }]);
/** The bytes of a name. @param {number} word @param {string} text */
const named = (word, text)=>(/** @type {WideProcess} */ process, /** @type {number} */ _,
    /** @type {(word: number) => number} */ part)=>
    process.memory.guest.setBytes(part(word), new TextEncoder().encode(text));

/**
 * A shader's reflection.
 *
 * @param {() => Uint8Array} shader @returns {(process: WideProcess) => number}
 */
const reflection10 = shader=>process=>{
    const bytes = shader();
    const out = process.allocate(8);
    assert.equal(world(process).seam.libraries['D3D10.dll'].D3D10ReflectShader.handler(
        [bytesIn(process, bytes), bytes.length, out]), 0);
    return process.memory.guest.ptr(out);
};
/** @param {WideProcess} process */
const reflection11 = process=>{
    const bytes = bound();
    const out = process.allocate(8);
    assert.equal(world(process).seam.libraries['D3DCOMPILER_47.dll'].D3DReflect.handler(
        [bytesIn(process, bytes), bytes.length, guidIn(process, IID.ID3D11ShaderReflection), out]),
    0);
    return process.memory.guest.ptr(out);
};
/** What a method answers with a pointer: of an interface whose first slot is `first`. */
const answered = (/** @type {WideInterface['slots']} */ slots, /** @type {number} */ first,
    /** @type {(process: WideProcess) => number} */ make, /** @type {string} */ name,
    /** @type {number[]} */ ...args)=>(/** @type {WideProcess} */ process)=>
    process.call(make(process), first + slots.findIndex(([one])=>one === name), args);
const reflectedBuffer = answered(ID3D11SHADERREFLECTION_SLOTS, 3,
    reflection10(constantBufferShader),
    'GetConstantBufferByIndex', 1);
const reflectedVariable = answered(ID3D10SHADERREFLECTIONCONSTANTBUFFER_SLOTS, 0, reflectedBuffer,
    'GetVariableByIndex', 3);

/** One variable of each kind an effect has, by the kind's own name. */
const FLOAT = /** @type {const} */ ({ name: 'float',
    numeric: { layout: 'scalar', base: 'float' } });
const EFFECT = {
    buffers: [{ name: 'cb', size: 96, variables: [
        { name: 'scalar', offset: 0, type: FLOAT },
        { name: 'vector', offset: 16, type: { name: 'float4',
            numeric: { layout: 'vector', base: 'float', columns: 4 } } },
        { name: 'matrix', offset: 32, type: { name: 'float4x4',
            numeric: { layout: 'matrix', base: 'float', rows: 4, columns: 4 } } },
    ] }, { name: 'tb', size: 16, textureBuffer: true, variables: [
        { name: 'f', offset: 0, type: FLOAT }] }],
    objects: [{ name: 'shader-resource', type: { name: 'Texture2D', object: FX_KIND.TEXTURE2D } }],
    techniques: [{ name: 'Render', passes: [{ name: 'P0', assignments: [
        { state: 6, shader: passThroughVertexShader() }] }] }],
};
/** @param {WideProcess} process */
const effect = process=>{
    const bytes = effectBinary(/** @type {any} */ (EFFECT));
    const out = process.allocate(8);
    assert.equal(world(process).seam.effects.fromMemory([bytesIn(process, bytes), bytes.length, 0,
        world(process).device, 0, out]), 0);
    return process.memory.guest.ptr(out);
};
const inEffect = (/** @type {string} */ name, /** @type {number} */ index)=>
    answered(ID3D10EFFECT_SLOTS, 3, effect, name, index);
const technique = inEffect('GetTechniqueByIndex', 0);
/** The variables by the kind they are, in the order the effect lists them. */
const VARIABLES = /** @type {const} */ ([[VARIABLE_KIND.SCALAR, 0], [VARIABLE_KIND.VECTOR, 1],
    [VARIABLE_KIND.MATRIX, 2], [VARIABLE_KIND.SHADER_RESOURCE, 4]]);

/** The first of each thing a reflection describes. */
const REFLECTED = {
    GetResourceBindingDesc: [[0, P]], GetInputParameterDesc: [[0, P]],
    GetOutputParameterDesc: [[0, P]],
};
const deviceAt = (/** @type {WideProcess} */ process)=>world(process).device;
/** DXGI_SWAP_CHAIN_DESC1 of two buffers of 8 by 8. */
const CHAIN1 = [8, 8, RGBA8, 0, 1, 0, 0x20, 2, 0, FLIP_DISCARD, 0, 0];

/** @type {WideInterface[]} */
const INTERFACES = [
    { name: 'IDXGIFactory7', slots: IDXGIFACTORY7_SLOTS, make: factory, given: {
        CreateSwapChain: [[deviceAt, P, P], [P, 0, 0]],
        CreateSwapChainForHwnd: [[deviceAt, 0x1234, P, P, P, P], [P, 0x1234, P, 0, 0, P]],
        EnumAdapterByLuid: [[ADAPTER_LUID, P, P]],
        CheckFeatureSupport: [[0, P, 4]],
    }, before: { ...privateOf(IDXGIFACTORY7_SLOTS),
        CreateSwapChainForHwnd: holding([2, CHAIN1]) } },
    { name: 'IDXGIAdapter4', slots: IDXGIADAPTER4_SLOTS, make: adapter,
        before: { ...privateOf(IDXGIADAPTER4_SLOTS), CheckInterfaceSupport: (process, _, part)=>
            process.memory.guest.setBytes(part(0), guidBytes(IID.ID3D10Device)) } },
    { name: 'IDXGIOutput6', slots: IDXGIOUTPUT6_SLOTS, make: output, given: {
        GetDisplayModeList: [[RGBA8, 0, P, P]], GetDisplayModeList1: [[RGBA8, 0, P, P]],
    }, before: { ...privateOf(IDXGIOUTPUT6_SLOTS), GetDisplayModeList: room(2),
        GetDisplayModeList1: room(2) } },
    { name: 'IDXGISwapChain4', slots: IDXGISWAPCHAIN4_SLOTS, make: process=>
        asked(process, world(process).chain, IID.IDXGISwapChain4),
    before: privateOf(IDXGISWAPCHAIN4_SLOTS) },
    { name: 'IDXGIDevice4', slots: IDXGIDEVICE4_SLOTS, make: process=>
        asked(process, world(process).device, IID.IDXGIDevice4),
    before: privateOf(IDXGIDEVICE4_SLOTS) },
    { name: 'IDXGIResource1', slots: IDXGIRESOURCE1_SLOTS, make: as(keyed, IID.IDXGIResource1),
        before: privateOf(IDXGIRESOURCE1_SLOTS) },
    { name: 'IDXGIKeyedMutex', slots: IDXGIKEYEDMUTEX_SLOTS,
        make: as(keyed, IID.IDXGIKeyedMutex), before: privateOf(IDXGIKEYEDMUTEX_SLOTS) },
    { name: 'IDXGISurface1', slots: IDXGISURFACE1_SLOTS, make: as(drawnOn, IID.IDXGISurface1),
        before: privateOf(IDXGISURFACE1_SLOTS), only: IDXGISURFACE1_SLOTS.map(([name])=>name)
            .filter(name=>name !== 'Map') },
    { name: 'a staging IDXGISurface1', slots: IDXGISURFACE1_SLOTS, only: ['Map'],
        make: as(staged, IID.IDXGISurface1) },
    { name: 'ID3D10Device1', slots: DEVICE, make: device, given: {
        OpenSharedResource: [[process=>made(process, IDXGIRESOURCE1_SLOTS,
            asked(process, shared(process), IID.IDXGIResource), 'GetSharedHandle', OUT), P, P]],
        UpdateSubresource: [[plainBuffer, 0, P, P, 64, 64], [plainBuffer, 0, 0, P, 64, 64],
            [P, 0, 0, 0, 0, 0]],
    }, before: {
        ...privateOf(DEVICE),
        CreateTexture1D: holding([0, [4, 1, 1, RGBA8, 0, D3D10_BIND.SHADER_RESOURCE, 0, 0]]),
        CreateTexture2D: holding([0, [4, 4, 1, 1, RGBA8, 1, 0, 0, SAMPLED, 0, 0]]),
    } },
    { name: 'ID3D10Buffer', slots: ID3D10BUFFER_SLOTS, make: buffer,
        before: privateOf(ID3D10BUFFER_SLOTS) },
    { name: 'ID3D10Texture2D', slots: ID3D10TEXTURE_SLOTS, make: staged,
        given: { Map: [[0, 1, 0, P]] }, before: privateOf(ID3D10TEXTURE_SLOTS) },
    { name: 'ID3D10ShaderResourceView1', slots: ID3D10SHADERRESOURCEVIEW1_SLOTS,
        make: object('CreateShaderResourceView1', texture, 0, OUT),
        before: privateOf(ID3D10SHADERRESOURCEVIEW1_SLOTS) },
    { name: 'ID3D10BlendState1', slots: ID3D10BLENDSTATE1_SLOTS, make: blended,
        before: privateOf(ID3D10BLENDSTATE1_SLOTS) },
    { name: 'ID3D10SamplerState', slots: ID3D10STATE_SLOTS, make: object('CreateSamplerState',
        [0x15, 1, 1, 1, 0, 0, 8, 0, 0, 0, 0, 0, 0x7f7fffff], OUT), only: ['GetDesc'] },
    { name: 'ID3D10Query', slots: ID3D10QUERY_SLOTS, make: object('CreateQuery', [0, 0], OUT),
        given: { GetData: [[P, 4, 0]] }, before: { ...privateOf(ID3D10QUERY_SLOTS),
            GetData: after(ID3D10QUERY_SLOTS, 'End', ()=>[]) } },
    { name: 'ID3D11ShaderReflection', slots: ID3D11SHADERREFLECTION_SLOTS, make: reflection11,
        given: { ...REFLECTED, GetResourceBindingDescByName: [[P, P]] },
        before: { GetResourceBindingDescByName: named(0, 'tex') } },
    { name: 'ID3D10ShaderReflection', slots: ID3D11SHADERREFLECTION_SLOTS.slice(0, 6),
        make: reflection10(bound), given: REFLECTED },
    { name: 'ID3D10ShaderReflectionConstantBuffer', first: 0, make: reflectedBuffer,
        slots: ID3D10SHADERREFLECTIONCONSTANTBUFFER_SLOTS },
    { name: 'ID3D10ShaderReflectionVariable', first: 0, make: reflectedVariable,
        slots: ID3D10SHADERREFLECTIONVARIABLE_SLOTS },
    { name: 'ID3D10ShaderReflectionType', first: 0, slots: ID3D10SHADERREFLECTIONTYPE_SLOTS,
        make: answered(ID3D10SHADERREFLECTIONVARIABLE_SLOTS, 0, reflectedVariable, 'GetType') },
    { name: 'ID3D10Effect', slots: ID3D10EFFECT_SLOTS, make: effect },
    { name: 'ID3D10EffectTechnique', first: 0, slots: ID3D10EFFECTTECHNIQUE_SLOTS,
        make: technique },
    { name: 'ID3D10EffectPass', first: 0, slots: ID3D10EFFECTPASS_SLOTS,
        make: answered(ID3D10EFFECTTECHNIQUE_SLOTS, 0, technique, 'GetPassByIndex', 0) },
    { name: 'ID3D10EffectType', first: 0, slots: ID3D10EFFECTTYPE_SLOTS,
        make: answered(ID3D10EFFECTVARIABLE_SLOTS, 0, inEffect('GetVariableByIndex', 0),
            'GetType') },
    { name: 'ID3D10EffectConstantBuffer', first: 0, make: inEffect('GetConstantBufferByIndex', 0),
        slots: [...ID3D10EFFECTVARIABLE_SLOTS,
            ...EFFECT_VARIABLE_INTERFACES[VARIABLE_KIND.CONSTANT_BUFFER].slots] },
    { name: 'an effect\'s texture buffer', first: 0, make: inEffect('GetConstantBufferByIndex', 1),
        only: ['GetTextureBuffer'], slots: [...ID3D10EFFECTVARIABLE_SLOTS,
            ...EFFECT_VARIABLE_INTERFACES[VARIABLE_KIND.CONSTANT_BUFFER].slots] },
    ...VARIABLES.map(([kind, index])=>({ name: `an effect's ${kind}`, first: 0,
        make: inEffect('GetVariableByIndex', index),
        slots: [...ID3D10EFFECTVARIABLE_SLOTS, ...EFFECT_VARIABLE_INTERFACES[kind].slots] })),
];

/** The arguments nothing reads, by why. */
const UNREAD = {
    ...because('no counter is there to check', ...of('ID3D10Device1.CheckCounter', 'desc', 'type',
        'active', 'name', 'nameLength', 'units', 'unitsLength', 'description',
        'descriptionLength'), 'ID3D10Device1.CreateCounter desc'),
    ...because('a constant buffer has no texture buffer, and a texture buffer no view yet',
        'ID3D10EffectConstantBuffer.GetTextureBuffer view',
        'ID3D10EffectConstantBuffer.SetTextureBuffer view'),
    ...because('an object has no raw value',
        ...['Get', 'Set'].map(verb=>
            `an effect's ${VARIABLE_KIND.SHADER_RESOURCE}.${verb}RawValue data`)),
    ...because('a vertex shader has no patch constants',
        'ID3D11ShaderReflection.GetPatchConstantParameterDesc desc'),
    ...because('nothing is evicted, so none is asked about', ...['OfferResources',
        'OfferResources1', 'ReclaimResources', 'ReclaimResources1', 'QueryResourceResidency',
    ].map(method=>`IDXGIDevice4.${method} resources`)),
    ...because('a surface is made its own, not shared', 'IDXGIDevice4.CreateSurface shared'),
    ...because('a module makes no software adapter', 'IDXGIFactory7.CreateSoftwareAdapter module'),
    ...because('no composition and no core window to present to', ...['Composition', 'CoreWindow']
        .flatMap(where=>of(`IDXGIFactory7.CreateSwapChainFor${where}`, 'device', 'desc', 'output')),
    'IDXGIFactory7.CreateSwapChainForCoreWindow window', 'IDXGISwapChain4.GetCoreWindow riid',
    ...of('IDXGISwapChain4.GetMatrixTransform', 'matrix'),
    ...of('IDXGISwapChain4.SetMatrixTransform', 'matrix')),
    ...because('no adapter is another\'s', 'IDXGIFactory7.GetSharedResourceAdapterLuid luid'),
    ...because('no swap chain has the output, and no device a copy of it',
        'IDXGIOutput6.TakeOwnership device',
        'IDXGIOutput6.GetGammaControlCapabilities capabilities',
        ...['Get', 'Set'].map(verb=>`IDXGIOutput6.${verb}GammaControl gamma`),
        'IDXGIOutput6.SetDisplaySurface surface', 'IDXGIOutput6.GetDisplaySurfaceData surface',
        'IDXGIOutput6.GetDisplaySurfaceData1 resource',
        'IDXGIOutput6.GetFrameStatistics statistics',
        'IDXGIOutput6.DuplicateOutput device',
        ...of('IDXGIOutput6.DuplicateOutput1', 'device',
            'formats'), 'IDXGISwapChain4.GetFrameStatistics statistics'),
    ...because('one device: only whether one is given is asked', ...['CheckOverlaySupport',
        'CheckOverlayColorSpaceSupport', 'FindClosestMatchingMode', 'FindClosestMatchingMode1',
    ].map(method=>`IDXGIOutput6.${method} device`), ...of('IDXGISwapChain4.ResizeBuffers1', 'nodes',
        'queues')),
    ...because('a shared handle has no name and no rights, and says so',
        ...of('IDXGIResource1.CreateSharedHandle', 'attributes', 'name')),
    ...because('the whole picture is shown, and taken back', 'IDXGISwapChain4.Present1 parameters',
        'IDXGISurface1.ReleaseDC dirty'),
    ...because('no display here takes it', 'IDXGISwapChain4.SetHDRMetaData metadata'),
};

test('no Direct3D 10 or DXGI method cuts an address past 4 GiB, or takes one for null', async()=>{
    const { wrong, reached } = await wrongAddresses(INTERFACES, UNREAD, 8, 2 ** 32 + 0x20000000);
    assert.deepEqual(wrong, []);
    assert.ok(reached > 200, `${reached} arguments`);
});

test('a 32-bit program\'s addresses above 2 GiB, negative dwords on its stack, are its own',
    async()=>{
        const { wrong } = await wrongAddresses(INTERFACES, UNREAD, 4, 0x90000000);
        assert.deepEqual(wrong, []);
    });

test('a reflection\'s structures lie at the process\'s width, their names whole pointers', ()=>{
    const process = processAt(8, 2 ** 32 + 0x20000000);
    const { guest } = process.memory;
    /** @param {number} at */
    const text = at=>new TextDecoder('latin1').decode(guest.snapshot(at, 16)).split('\0')[0];
    const out = process.base + 0x100;
    /** @param {WideInterface['slots']} slots @param {number} first @param {number} pointer
     *  @param {string} name @param {number[]} args */
    const call = (slots, first, pointer, name, ...args)=>process.call(pointer,
        first + slots.findIndex(([one])=>one === name), args);
    const reflection = reflection11(process);
    assert.equal(call(ID3D11SHADERREFLECTION_SLOTS, 3, reflection, 'GetResourceBindingDesc', 0,
        out), 0);
    // D3D11_SHADER_INPUT_BIND_DESC: the name, the type, the bind point, how many.
    assert.deepEqual([text(guest.ptr(out)), ...[8, 12, 16].map(at=>guest.u32(out + at))],
        ['tex', 2, 3, 1]);
    assert.equal(call(ID3D11SHADERREFLECTION_SLOTS, 3, reflection, 'GetOutputParameterDesc', 0,
        out), 0);
    assert.deepEqual([text(guest.ptr(out)), guest.u32(out + 16)], ['SV_POSITION', 1]);
    guest.set32(out + 156, 0xfeedface);
    assert.equal(call(ID3D11SHADERREFLECTION_SLOTS, 3, reflection, 'GetDesc', out), 0);
    // D3D11_SHADER_DESC: the version, the creator on a pointer's boundary, the flags.
    assert.deepEqual([guest.u32(out), guest.u32(out + 28)], [0x10040, 1],
        'the version and one bound resource');
    const reflected = reflectedBuffer(process);
    assert.equal(call(ID3D10SHADERREFLECTIONCONSTANTBUFFER_SLOTS, 0, reflected, 'GetDesc', out), 0);
    assert.deepEqual([text(guest.ptr(out)), ...[12, 16].map(at=>guest.u32(out + at))],
        ['c1', 4, 64], 'its name, its variables and its size');
});
