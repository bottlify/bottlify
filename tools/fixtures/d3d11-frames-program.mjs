/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Direct3D 11 program shaped like a game's frame, of either width: each frame its targets
 * set and cleared, `draws` draws, `queries` occlusion queries each polled until it answers, and
 * a present. A draw maps a constant buffer with DISCARD, updates another whole
 * (UpdateSubresource), binds both, a texture, a sampler, a vertex and an index buffer and calls
 * DrawIndexed. `saves` is what a layer drawn over a game does, and an engine that keeps no state
 * of its own: the pipeline read back by the getters, each reference given back. With `makes` a
 * draw is of a vertex buffer and a texture with its view made for it, let go of bound.
 * `frames` frames, then ExitProcess(0), or a step's number where a call was refused.
 *
 * What a real title calls is its own count (`live.mjs phases`): this one says what each of these
 * calls costs a frame, and that a routine carries it.
 *
 *     node tools/fixtures/d3d11-frames-program.mjs OUT.exe [FRAMES] [DRAWS] [QUERIES] [SAVES] [64]
 */

import { writeFileSync } from 'node:fs';
import { IID } from '../../modules/core/src/layers/graphics/d3d10/constants.js';
import {
    colouredPixelShader, colouredVertexShader, solidPixelShader, triangleGeometryShader,
} from '../../modules/core/src/layers/graphics/d3d10/shader-fixtures.js';
import { IDXGISWAPCHAIN_SLOTS } from '../../modules/core/src/layers/graphics/seam/d3d10.js';
import {
    ID3D11DEVICECONTEXT_SLOTS, ID3D11DEVICE_SLOTS,
} from '../../modules/core/src/layers/graphics/seam/d3d11.js';
import { guidBytes } from '../../modules/core/src/system/guid.js';
import { isMain } from '../lib/common.mjs';
import { at, held, u32, widthProgram } from './width-program.mjs';

/** @param {readonly [string, number, string?][]} slots @param {string} name */
const slotIn = (slots, name)=>{
    const index = slots.findIndex(([entry])=>entry === name);
    if (index < 0)
    {
        throw new Error(`no method ${name}`);
    }
    return 3 + index;
};
/** IUnknown::Release. */
const RELEASE = 2;

/** What the first draw's constants begin with; each after it one more. */
const DRAWN = 0x5eed0000;

/** @param {number} value */
const floatBits = value=>new Uint32Array(Float32Array.of(value).buffer)[0];
/** @param {number[]} words */
const dwords = (...words)=>words.flatMap(u32);

const [RGBA8, D24S8, RGBA32F, R16] = [28, 45, 2, 57];
const [DEFAULT, DYNAMIC] = [0, 2];
const [VERTEX, INDEX, CONSTANT, RESOURCE, DEPTH] = [1, 2, 4, 8, 0x40];
const CPU_WRITE = 0x10000;
const WRITE_DISCARD = 4;
const TRIANGLES = 4;
const PATCHES_OF_THREE = 35;
const [WIDTH, HEIGHT, STRIDE] = [64, 32, 32];
/** D3D11_QUERY_OCCLUSION. */
const OCCLUSION = 1;

/** Two triangles of a position and a colour, a float4 each. */
const VERTICES = [[-1, 1], [1, 1], [-1, -1], [1, -1]]
    .flatMap(([x, y])=>[x, y, 0.5, 1, 0, 1, 0, 1]).map(floatBits);

/**
 * What the getters read back, by the objects each hands out: the context's method, its
 * arguments, and the entries a reference comes back in.
 *
 * @type {[string, (string | number)[], string[]][]}
 */
const SAVES = [
    ['RSGetViewports', ['count', 'viewport'], []],
    ['RSGetScissorRects', ['count', 'scissor'], []],
    ['RSGetState', ['got'], ['got']],
    ['OMGetBlendState', ['got', 'factor', 'mask'], ['got']],
    ['OMGetDepthStencilState', ['got', 'mask'], ['got']],
    ['OMGetRenderTargets', [1, 'got', 'got2'], ['got', 'got2']],
    ['PSGetShaderResources', [0, 1, 'got'], ['got']],
    ['PSGetSamplers', [0, 1, 'got'], ['got']],
    ['PSGetShader', ['got', 0, 0], ['got']],
    ['PSGetConstantBuffers', [0, 1, 'got'], ['got']],
    ['VSGetShader', ['got', 0, 0], ['got']],
    ['VSGetConstantBuffers', [0, 1, 'got'], ['got']],
    ['IAGetPrimitiveTopology', ['mask'], []],
    ['IAGetInputLayout', ['got'], ['got']],
    ['IAGetIndexBuffer', ['got', 'mask', 'count'], ['got']],
    ['IAGetVertexBuffers', [0, 1, 'got', 'mask', 'count'], ['got']],
];

/** The constants a draw maps, by its number from the program's first: no two draws' are alike.
 * @param {number} draw */
export const constantsOf = draw=>new Uint8Array(Uint32Array.from({ length: 16 }, (_, word)=>
    (word === 0 ? DRAWN + draw : floatBits(word))).buffer);

/**
 * @param {{ frames?: number, draws?: number, queries?: number, saves?: number,
 *     bits?: 32 | 64, clipsDepth?: boolean, geometry?: boolean,
 *     makes?: boolean, patches?: boolean, another?: boolean,
 *     reads?: boolean }} [shape]  `clipsDepth`, its
 *     DepthClipEnable; `geometry`, every draw through a geometry shader that passes it on; `makes`,
 *     of a buffer and a texture of its own; `patches`, of patches of three, with no stage that
 *     takes them; `another`, beside a device made after its own and let go of;
 *     `reads`, its vertex shader reads what each draw maps
 * @returns {Uint8Array}
 */
export function d3d11FramesProgram({ frames = 600, draws = 300, queries = 1, saves = 1,
    bits = 32, clipsDepth = true, geometry = false, makes = false,
    patches = false, another = false, reads = false } = {})
{
    const width = bits / 8;
    const vertexCode = colouredVertexShader(reads ? 4 : 0);
    const pixelCode = geometry ? solidPixelShader([1, 0, 0, 1]) : colouredPixelShader();
    const geometryCode = triangleGeometryShader();
    /** Structures with a pointer in them, filled as the program starts: their dwords at 32 bits. */
    const element = bits === 64 ? 32 : 28;
    const swapWindow = bits === 64 ? 48 : 44;
    const imports = { 'USER32.dll': ['CreateWindowExA'], 'KERNEL32.dll': ['ExitProcess'],
        'D3D11.dll': ['D3D11CreateDeviceAndSwapChain', ...another ? ['D3D11CreateDevice'] : []] };
    const pointers = ['window', 'chain', 'device', 'context', 'back', 'target', 'depthTexture',
        'depthView', 'vertices', 'indices', 'mappedConstants', 'constants', 'texture', 'view',
        'sampler', 'raster', 'blend', 'depthState', 'vs', 'gs', 'ps', 'layout', 'query', 'got',
        'got2', 'madeBuffer', 'madeTexture', 'madeView', 'other'];
    return widthProgram(bits, {
        imports,
        text: { staticClass: 'STATIC', position: 'POSITION', color: 'COLOR' },
        data: {
            ...Object.fromEntries(pointers.map(name=>[name, width])),
            swap: [...dwords(WIDTH, HEIGHT, 60, 1, RGBA8, 0, 0, 1, 0, 0x20, 1),
                ...new Array(swapWindow - 44 + width).fill(0), ...dwords(1, 0, 0, 0)],
            iidTexture: [...guidBytes(IID.ID3D11Texture2D)],
            depthDesc: dwords(WIDTH, HEIGHT, 1, 1, D24S8, 1, 0, DEFAULT, DEPTH, 0, 0),
            textureDesc: dwords(4, 4, 1, 1, RGBA8, 1, 0, DEFAULT, RESOURCE, 0, 0),
            vertexDesc: dwords(4 * STRIDE, DEFAULT, VERTEX, 0, 0, 0),
            indexDesc: dwords(12, DEFAULT, INDEX, 0, 0, 0),
            mappedDesc: dwords(64, DYNAMIC, CONSTANT, CPU_WRITE, 0, 0),
            constantsDesc: dwords(64, DEFAULT, CONSTANT, 0, 0, 0),
            samplerDesc: dwords(0x15, 1, 1, 1, 0, 1, 8, 0, 0, 0, 0, 0, floatBits(1000)),
            rasterDesc: dwords(3, 1, 0, 0, 0, 0, Number(clipsDepth), 0, 0, 0),
            depthStateDesc: dwords(0, 1, 2, 0, 0xffff, ...new Array(8).fill(1)),
            blendDesc: dwords(0, 0, ...Array.from({ length: 8 },
                ()=>[0, 2, 1, 1, 2, 1, 1, 0x0f]).flat()),
            queryDesc: dwords(OCCLUSION, 0),
            elements: 2 * element,
            initial: width + 8,
            vertexData: dwords(...VERTICES),
            indexData: [0, 1, 2, 2, 1, 3].flatMap(index=>[index, 0]),
            vertexCode: [...vertexCode],
            pixelCode: [...pixelCode],
            ...geometry ? { geometryCode: [...geometryCode] } : {},
            viewport: dwords(0, 0, floatBits(WIDTH), floatBits(HEIGHT), 0, floatBits(1)),
            // Apart: a rectangle never set is answered with zeros, and a viewport of them
            // draws nothing.
            scissor: 16,
            colour: dwords(...[0, 0, 0.5, 1].map(floatBits)),
            matrix: dwords(...new Array(16).fill(floatBits(1))),
            mapped: width + 8,
            drawn: dwords(DRAWN),
            factor: 16,
            samples: 8,
            stride: dwords(STRIDE),
            zero: 4, count: 4, mask: 4,
            frames: dwords(frames), draws: 4, queries: 4,
        },
    }, w=>{
        let step = 0;
        /** Ends with a step's number where EAX is a failure. */
        const checked = ()=>{
            step++;
            w.test();
            w.jump('jz', `ok${step}`);
            w.call('ExitProcess', [step]);
            w.label(`ok${step}`);
        };
        /** @param {string} name @param {import('./width-program.mjs').Argument[]} args */
        const device = (name, ...args)=>{
            w.method('device', slotIn(ID3D11DEVICE_SLOTS, name), args);
            checked();
        };
        /** @param {string} name @param {import('./width-program.mjs').Argument[]} args */
        const context = (name, ...args)=>
            w.method('context', slotIn(ID3D11DEVICECONTEXT_SLOTS, name), args);
        /** A counter's body so many times.
         * @param {string} name @param {number} count @param {() => void} body */
        const times = (name, count, body)=>{
            if (count === 0)
            {
                return;
            }
            w.store(name, 0, count);
            w.label(name);
            body();
            w.add(name, -1);
            w.jump('jnz', name);
        };

        w.call('CreateWindowExA', [0, at('staticClass'), 0, 0x90000000, 0, 0, WIDTH, HEIGHT, 0, 0,
            0, 0]);
        w.keep('swap', swapWindow);
        w.call('D3D11CreateDeviceAndSwapChain', [0, 1, 0, 0, 0, 0, 7, at('swap'), at('chain'),
            at('device'), 0, at('context')]);
        checked();
        if (another)
        {
            w.call('D3D11CreateDevice', [0, 1, 0, 0, 0, 0, 7, at('other'), 0, 0]);
            checked();
            w.method('other', RELEASE);
        }
        w.method('chain', slotIn(IDXGISWAPCHAIN_SLOTS, 'GetBuffer'), [0, at('iidTexture'),
            at('back')]);
        checked();
        device('CreateRenderTargetView', held('back'), 0, at('target'));
        device('CreateTexture2D', at('depthDesc'), 0, at('depthTexture'));
        device('CreateDepthStencilView', held('depthTexture'), 0, at('depthView'));
        device('CreateTexture2D', at('textureDesc'), 0, at('texture'));
        device('CreateShaderResourceView', held('texture'), 0, at('view'));
        for (const [desc, data, out] of [['vertexDesc', 'vertexData', 'vertices'],
            ['indexDesc', 'indexData', 'indices']])
        {
            w.address(data);
            w.keep('initial');
            device('CreateBuffer', at(desc), at('initial'), at(out));
        }
        device('CreateBuffer', at('mappedDesc'), 0, at('mappedConstants'));
        device('CreateBuffer', at('constantsDesc'), 0, at('constants'));
        device('CreateSamplerState', at('samplerDesc'), at('sampler'));
        device('CreateRasterizerState', at('rasterDesc'), at('raster'));
        device('CreateBlendState', at('blendDesc'), at('blend'));
        device('CreateDepthStencilState', at('depthStateDesc'), at('depthState'));
        device('CreateVertexShader', at('vertexCode'), vertexCode.length, 0, at('vs'));
        device('CreatePixelShader', at('pixelCode'), pixelCode.length, 0, at('ps'));
        if (geometry)
        {
            device('CreateGeometryShader', at('geometryCode'), geometryCode.length, 0, at('gs'));
        }
        [['position', 0], ['color', 16]].forEach(([name, offset], i)=>{
            w.address(/** @type {string} */ (name));
            w.keep('elements', i * element);
            w.store('elements', i * element + width + 4, RGBA32F);
            w.store('elements', i * element + width + 12, /** @type {number} */ (offset));
        });
        device('CreateInputLayout', at('elements'), 2, at('vertexCode'), vertexCode.length,
            at('layout'));
        device('CreateQuery', at('queryDesc'), at('query'));

        if (makes)
        {
            w.address('vertexData');
            w.keep('initial');
        }
        w.label('frame');
        context('OMSetRenderTargets', 1, at('target'), held('depthView'));
        context('ClearRenderTargetView', held('target'), at('colour'));
        context('ClearDepthStencilView', held('depthView'), 1, { float: floatBits(1) }, 0);
        context('RSSetViewports', 1, at('viewport'));
        context('RSSetState', held('raster'));
        context('OMSetBlendState', held('blend'), 0, -1);
        context('OMSetDepthStencilState', held('depthState'), 0);
        context('IASetInputLayout', held('layout'));
        context('IASetPrimitiveTopology', patches ? PATCHES_OF_THREE : TRIANGLES);
        context('VSSetShader', held('vs'), 0, 0);
        context('PSSetShader', held('ps'), 0, 0);
        if (geometry)
        {
            context('GSSetShader', held('gs'), 0, 0);
        }
        times('draws', draws, ()=>{
            context('Map', held('mappedConstants'), 0, WRITE_DISCARD, 0, at('mapped'));
            w.copyThrough('mapped', 0, 'drawn');
            w.add('drawn', 1);
            for (let word = 1; word < 16; word++)
            {
                w.storeThrough('mapped', word * 4, floatBits(word));
            }
            context('Unmap', held('mappedConstants'), 0);
            context('UpdateSubresource', held('constants'), 0, 0, at('matrix'), 0, 0);
            context('VSSetConstantBuffers', 0, 1, at('mappedConstants'));
            context('PSSetConstantBuffers', 0, 1, at('constants'));
            if (makes)
            {
                device('CreateBuffer', at('vertexDesc'), at('initial'), at('madeBuffer'));
                device('CreateTexture2D', at('textureDesc'), 0, at('madeTexture'));
                device('CreateShaderResourceView', held('madeTexture'), 0, at('madeView'));
                w.method('madeTexture', RELEASE);
            }
            context('PSSetShaderResources', 0, 1, at(makes ? 'madeView' : 'view'));
            context('PSSetSamplers', 0, 1, at('sampler'));
            context('IASetVertexBuffers', 0, 1, at(makes ? 'madeBuffer' : 'vertices'),
                at('stride'), at('zero'));
            context('IASetIndexBuffer', held('indices'), R16, 0);
            context('DrawIndexed', 6, 0, 0);
            if (makes)
            {
                w.method('madeView', RELEASE);
                w.method('madeBuffer', RELEASE);
            }
        });
        for (let save = 0; save < saves; save++)
        {
            for (const [name, args, references] of SAVES)
            {
                w.store('count', 0, 1);
                context(name, ...args.map(arg=>(typeof arg === 'string' ? at(arg) : arg)));
                references.forEach(got=>w.method(got, RELEASE));
            }
        }
        times('queries', queries, ()=>{
            context('Begin', held('query'));
            context('DrawIndexed', 6, 0, 0);
            context('End', held('query'));
            w.label('poll');
            context('GetData', held('query'), at('samples'), 8, 0);
            w.test();
            w.jump('jnz', 'poll');
        });
        w.method('chain', slotIn(IDXGISWAPCHAIN_SLOTS, 'Present'), [0, 0]);
        w.add('frames', -1);
        w.jump('jnz', 'frame');
        w.call('ExitProcess', [0]);
    });
}

if (isMain(import.meta.url))
{
    const [out, frames = '600', draws = '300', queries = '1', saves = '1', bits = '32'] =
        process.argv.slice(2);
    if (!out)
    {
        console.error('usage: node tools/fixtures/d3d11-frames-program.mjs OUT.exe [FRAMES]'
            + ' [DRAWS] [QUERIES] [SAVES] [64]');
        process.exit(2);
    }
    writeFileSync(out, d3d11FramesProgram({ frames: Number(frames), draws: Number(draws),
        queries: Number(queries), saves: Number(saves), bits: bits === '64' ? 64 : 32 }));
}
