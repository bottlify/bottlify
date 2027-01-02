/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The code of the drawing APIs, in the parts a program brings: it draws through one, and
 * the four together were a third of what a process loaded at its start. Each library names
 * its part here and what plays its devices in the graphics worker (`remote/apis.js`), so
 * bringing a library brings both.
 */

import { createParts } from '../../system/parts.js';

/**
 * What a library needs before it is read: `code`, its part here; `played`, the API whose
 * devices the graphics worker plays, where it draws there.
 *
 * @typedef {{ code: 'direct3d' | 'direct3d10' | 'opengl' | 'vulkan', played?: string }} Drawn
 */

/** In the order a process lays the libraries out. @type {Readonly<Record<string, Drawn>>} */
export const DRAWING_LIBRARIES = Object.freeze({
    'OPENGL32.dll': { code: 'opengl', played: 'opengl' },
    // After OPENGL32, whose exports its code calls.
    'GLU32.dll': { code: 'opengl', played: 'opengl' },
    'D3D8.dll': { code: 'direct3d', played: 'd3d8' },
    'D3D9.dll': { code: 'direct3d', played: 'd3d9' },
    'D3D10.dll': { code: 'direct3d10', played: 'd3d10' },
    'D3D10_1.dll': { code: 'direct3d10', played: 'd3d10' },
    'D3D11.dll': { code: 'direct3d10', played: 'd3d10' },
    'DXGI.dll': { code: 'direct3d10', played: 'd3d10' },
    'D3DCompiler_43.dll': { code: 'direct3d10' },
    'D3DCOMPILER_47.dll': { code: 'direct3d10' },
    'vulkan-1.dll': { code: 'vulkan' },
    'DDRAW.dll': { code: 'direct3d', played: 'd3d7' },
});

const IMPORTS = {
    direct3d: ()=>import('./parts/direct3d.js'),
    direct3d10: ()=>import('./parts/direct3d10.js'),
    // Brought where it is drawn on this thread's device.
    direct3d10Here: ()=>import('./remote/direct3d10-here.js'),
    opengl: ()=>import('./parts/opengl.js'),
    // Brought where the program's OpenGL is answered in Rust too.
    openglModel: ()=>import('./parts/opengl-model.js'),
    // Brought where OpenGL is drawn on this thread's device.
    openglHere: ()=>import('./remote/here.js'),
    openglDrawn: ()=>import('./parts/opengl-drawn.js'),
    // And where Direct3D 7 to 9 are.
    direct3dHere: ()=>import('./remote/direct3d-here.js'),
    vulkan: ()=>import('./parts/vulkan.js'),
    // Brought with a GPU device of this thread's own: a process whose devices draw in the
    // graphics worker never has one.
    webgpu: ()=>import('./parts/webgpu.js'),
};

/**
 * @typedef {{ [K in keyof typeof IMPORTS]: Awaited<ReturnType<typeof IMPORTS[K]>> }} ApiCode
 */

const parts = createParts('drawing API', /** @type {Record<keyof ApiCode, any>} */ (IMPORTS));

/** The parts this thread has, one table however many processes it runs. */
export const apiCode = /** @type {Omit<typeof parts, 'get'>
 *     & { get: <K extends keyof ApiCode>(name: K) => ApiCode[K] }} */ (parts);
