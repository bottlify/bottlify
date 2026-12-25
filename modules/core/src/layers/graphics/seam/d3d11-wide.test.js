/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every Direct3D 11 method that takes a pointer, called with ones past 4 GiB as a 64-bit
 * program may hold them, and above 2 GiB as a 32-bit one may: each is taken whole.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D3D10_BIND, DXGI_FORMAT, IID } from '../d3d10/constants.js';
import { objectsOf, privateOf, seamIn } from './d3d10-wide.fixture.js';
import {
    OUT, P, asked, because, holding, made, of, wrongAddresses,
} from './wide.fixture.js';
import { IDXGIRESOURCE1_SLOTS } from './d3d10.js';
import {
    ID3D11CLASSLINKAGE_SLOTS, ID3D11DEVICE1_SLOTS,
    ID3D11DEVICECONTEXT1_SLOTS, ID3D11QUERY_SLOTS, ID3D11RESOURCEDESC_SLOTS, ID3D11STATE1_SLOTS,
    ID3D11VIEWDESC_SLOTS,
} from './d3d11.js';

/** @typedef {import('./wide.fixture.js').WideProcess} WideProcess */
/** @typedef {import('./wide.fixture.js').Argument} Argument */

const DEVICE = ID3D11DEVICE1_SLOTS;
const CONTEXT = ID3D11DEVICECONTEXT1_SLOTS;
/** D3D11_QUERY_EVENT, answered with a BOOL. */
const EVENT = 0;
const RGBA8 = DXGI_FORMAT.R8G8B8A8_UNORM;

/** The devices of a process, the last made with its context. @type {WeakMap<object, number[]>} */
const contexts = new WeakMap();

/** An ID3D11Device. @param {WideProcess} process */
function device(process){
    const { memory, allocate } = process;
    const [deviceAt, contextAt] = [allocate(8), allocate(8)];
    const hr = /** @type {any} */ (seamIn(process).libraries['D3D11.dll']).D3D11CreateDevice
        .handler([0, 1, 0, 0, 0, 0, 7, deviceAt, 0, contextAt]);
    assert.equal(hr, 0);
    const newest = [asked(process, memory.guest.ptr(deviceAt), IID.ID3D11Device1),
        asked(process, memory.guest.ptr(contextAt), IID.ID3D11DeviceContext1)];
    contexts.set(process, newest);
    return newest[0];
}

/** An ID3D11DeviceContext, the immediate one. @param {WideProcess} process */
const context = process=>{
    device(process);
    return /** @type {number[]} */ (contexts.get(process))[1];
};

const object = objectsOf(DEVICE, process=>contexts.get(process)?.[0] ?? device(process));
const SAMPLED = D3D10_BIND.SHADER_RESOURCE | D3D10_BIND.RENDER_TARGET;
const texture = object('CreateTexture2D', [4, 4, 1, 1, RGBA8, 1, 0, 0, SAMPLED, 0, 0], 0, OUT);
/**
 * A shared texture's handle: the plain one, or an NT handle, which only a keyed one has.
 *
 * @param {boolean} nt @returns {(process: WideProcess) => number}
 */
const sharedHandle = nt=>process=>{
    const shared = object('CreateTexture2D', [4, 4, 1, 1, RGBA8, 1, 0, 0, SAMPLED, 0,
        nt ? 0x900 : 2], 0, OUT)(process);
    return nt ? made(process, IDXGIRESOURCE1_SLOTS, asked(process, shared, IID.IDXGIResource1),
        'CreateSharedHandle', 0, 0x80000001, 0, OUT)
        : made(process, IDXGIRESOURCE1_SLOTS, asked(process, shared, IID.IDXGIResource),
            'GetSharedHandle', OUT);
};
const staging = object('CreateBuffer', [64, 3, 0, 0x30000, 0, 0], 0, OUT);
const buffer = object('CreateBuffer', [64, 0, D3D10_BIND.VERTEX_BUFFER, 0, 0, 0], 0, OUT);
const targetView = object('CreateRenderTargetView', texture, 0, OUT);
const query = object('CreateQuery', [EVENT, 0], OUT);

/** A query whose end the context has been given. @type {Argument} */
const ended = (process, pointer)=>{
    const at = query(process);
    process.call(pointer, 3 + CONTEXT.findIndex(([name])=>name === 'End'), [at]);
    return at;
};

/** @type {import('./wide.fixture.js').WideInterface[]} */
const INTERFACES = [
    { name: 'ID3D11Device1', slots: DEVICE, make: device, given: {
        OpenSharedResource: [[sharedHandle(false), P, P]],
        OpenSharedResource1: [[sharedHandle(true), P, P]],
    }, before: {
        ...privateOf(DEVICE),
        CreateTexture1D: holding([0, [4, 1, 1, RGBA8, 0, D3D10_BIND.SHADER_RESOURCE, 0, 0]]),
        CreateTexture2D: holding([0, [4, 4, 1, 1, RGBA8, 1, 0, 0, SAMPLED, 0, 0]]),
    } },
    { name: 'ID3D11DeviceContext1', slots: CONTEXT, make: context, given: {
        Map: [[staging, 0, 1, 0, P], [P, 0, 1, 0, P]],
        GetData: [[ended, P, 4, 0], [P, P, 4, 0]],
        UpdateSubresource: [[buffer, 0, P, P, 64, 64], [buffer, 0, 0, P, 64, 64],
            [P, 0, 0, 0, 0, 0]],
        UpdateSubresource1: [[buffer, 0, P, P, 64, 64, 0], [buffer, 0, 0, P, 64, 64, 0],
            [P, 0, 0, 0, 0, 0, 0]],
        ClearView: [[targetView, P, P, 1], [targetView, P, 0, 0], [P, 0, 0, 0]],
    }, before: {
        ...privateOf(CONTEXT),
    } },
    { name: 'ID3D11Texture2D', slots: ID3D11RESOURCEDESC_SLOTS, make: texture,
        before: privateOf(ID3D11RESOURCEDESC_SLOTS) },
    { name: 'ID3D11Buffer', slots: ID3D11RESOURCEDESC_SLOTS, make: buffer, only: ['GetDesc'] },
    { name: 'ID3D11RenderTargetView', slots: ID3D11VIEWDESC_SLOTS, make: targetView,
        before: privateOf(ID3D11VIEWDESC_SLOTS) },
    { name: 'ID3D11Query', slots: ID3D11QUERY_SLOTS, make: query,
        before: privateOf(ID3D11QUERY_SLOTS) },
    { name: 'ID3D11BlendState1', slots: ID3D11STATE1_SLOTS,
        make: object('CreateBlendState1', [0, 0, ...Array(8).fill([0, 0, 2, 1, 1, 2, 1, 1, 4, 15])
            .flat()], OUT), before: privateOf(ID3D11STATE1_SLOTS) },
    { name: 'ID3D11ClassLinkage', slots: ID3D11CLASSLINKAGE_SLOTS,
        make: object('CreateClassLinkage', OUT), before: privateOf(ID3D11CLASSLINKAGE_SLOTS) },
];

/** The arguments nothing reads, by why. */
const UNREAD = {
    ...because('no counter is there to check', ...of('ID3D11Device1.CheckCounter', 'desc', 'type',
        'active', 'name', 'nameLength', 'units', 'unitsLength', 'description',
        'descriptionLength'), 'ID3D11Device1.CreateCounter desc'),
    ...because('a shader links no classes', ...['Vertex', 'Geometry', 'Pixel', 'Hull', 'Domain',
        'Compute'].map(stage=>`ID3D11Device1.Create${stage}Shader linkage`),
    'ID3D11Device1.CreateGeometryShaderWithStreamOutput linkage',
    ...['VS', 'HS', 'DS', 'GS', 'PS', 'CS'].flatMap(stage=>['Get', 'Set'].map(verb=>
        `ID3D11DeviceContext1.${stage}${verb}Shader instances`)),
    'ID3D11ClassLinkage.GetClassInstance name', 'ID3D11ClassLinkage.CreateClassInstance name'),
    ...because('a discard is a hint', 'ID3D11DeviceContext1.DiscardResource resource',
        'ID3D11DeviceContext1.DiscardView view', ...of('ID3D11DeviceContext1.DiscardView1',
            'view', 'rects')),
    ...because('a buffer is bound whole', ...['VS', 'HS', 'DS', 'GS', 'PS', 'CS'].map(stage=>
        `ID3D11DeviceContext1.${stage}SetConstantBuffers1 constants`)),
    ...because('ClearView makes no rectangles, and says so',
        'ID3D11DeviceContext1.ClearView rects'),
};

test('no Direct3D 11 method cuts an address past 4 GiB, or takes one for null', async()=>{
    const { wrong, reached } = await wrongAddresses(INTERFACES, UNREAD, 8, 2 ** 32 + 0x20000000);
    assert.deepEqual(wrong, []);
    assert.ok(reached > 200, `${reached} arguments`);
});

test('a 32-bit program\'s addresses above 2 GiB, negative dwords on its stack, are its own',
    async()=>{
        const { wrong } = await wrongAddresses(INTERFACES, UNREAD, 4, 0x90000000);
        assert.deepEqual(wrong, []);
    });
