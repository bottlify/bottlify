/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GRAPHICS_CHOICES, graphicsChoice, shownCard } from './choice.js';
import { VIDEO_CARDS, videoCard } from '../win32/devices.js';

test('a graphics choice is one of six names, none is no choice, and anything else is refused',
    ()=>{
        assert.equal(graphicsChoice(undefined), undefined);
        assert.equal(graphicsChoice(null), undefined);
        for (const name of ['directx7', 'directx8', 'directx9', 'directx10', 'directx11',
            'opengl'])
        {
            assert.equal(graphicsChoice(name), name);
        }
        assert.throws(()=>graphicsChoice('glide'),
            /unknown graphics choice "glide": the choices are directx7, directx8, directx9, directx10, directx11, opengl/);
        assert.throws(()=>graphicsChoice('d3d8'), /unknown graphics choice/,
            'the engine\'s own API names are not choices');
        assert.throws(()=>graphicsChoice('toString'), /unknown graphics choice/,
            'not a name an object inherits');
        assert.throws(()=>graphicsChoice(9), /unknown graphics choice 9/);
    });

test('a DirectX choice has every DirectX up to it, OpenGL has itself alone', ()=>{
    assert.deepEqual(Object.fromEntries(Object.entries(GRAPHICS_CHOICES)
        .map(([name, stack])=>[name, [stack.libraries.join(' '), stack.apis.join(' '),
            stack.directx]])), {
        directx7: ['DDRAW.dll', 'ddraw', '7'],
        directx8: ['DDRAW.dll D3D8.dll', 'ddraw d3d8', '8'],
        directx9: ['DDRAW.dll D3D8.dll D3D9.dll', 'ddraw d3d8 d3d9', '9'],
        directx10: [['DDRAW.dll D3D8.dll D3D9.dll D3D10.dll D3D10_1.dll DXGI.dll',
            'D3DCompiler_43.dll D3DCOMPILER_47.dll'].join(' '), 'ddraw d3d8 d3d9 d3d10', '9'],
        directx11: [['DDRAW.dll D3D8.dll D3D9.dll D3D10.dll D3D10_1.dll D3D11.dll DXGI.dll',
            'D3DCompiler_43.dll D3DCOMPILER_47.dll'].join(' '), 'ddraw d3d8 d3d9 d3d10', '9'],
        opengl: ['OPENGL32.dll GLU32.dll', 'opengl', null],
    });
});

const MB = 1024 * 1024;

test('a bottle shows a card of its graphics\' years, unless it names one or the browser\'s', ()=>{
    const memory = 256 * MB;
    const [sm1, sm3, sm4, sm5] = ['sm1', 'sm3', 'sm4', 'sm5']
        .map(name=>({ ...VIDEO_CARDS[name], memory }));
    const gpu = { vendor: 'intel' };
    const browsers = videoCard({ vendor: 'intel' });
    /** @param {any} options */
    const shown = options=>videoCard(shownCard({ gpu, ...options }, 1024 * MB));
    assert.deepEqual(Object.keys(GRAPHICS_CHOICES).map(graphicsApi=>shown({ graphicsApi })),
        [sm1, sm1, browsers, sm4, sm5, browsers]);
    assert.deepEqual(shown({}), browsers, 'no choice');
    for (const graphicsApi of [undefined, ...Object.keys(GRAPHICS_CHOICES)])
    {
        assert.deepEqual(shown({ graphicsApi, gpuProfile: 'sm3' }), sm3);
        assert.deepEqual(shown({ graphicsApi, gpuProfile: 'host' }), browsers);
    }
    assert.deepEqual(shown({ graphicsApi: 'directx8', graphics: { videoMemory: 64 } }),
        { ...sm1, memory: 64 * MB });
});

test('a card has a quarter of the bottle\'s RAM, whichever it is, unless the bottle says', ()=>{
    /** @param {number} ram @param {any} [options] */
    const megabytes = (ram, options = {})=>
        videoCard(shownCard(options, ram * MB)).memory / MB;
    for (const gpuProfile of [undefined, 'host', ...Object.keys(VIDEO_CARDS)])
    {
        assert.deepEqual([256, 512, 1024, 2048, 3000].map(ram=>megabytes(ram, { gpuProfile })),
            [64, 128, 256, 512, 750], gpuProfile);
    }
    assert.equal(megabytes(512, { graphics: { videoMemory: 256 } }), 256);
    assert.equal(megabytes(16384), 4095, 'no more than 32 bits hold');
});
