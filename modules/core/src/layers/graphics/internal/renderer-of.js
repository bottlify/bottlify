/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * renderer-of - what a Direct3D 7 to 9 device with a backend draws by: handed to it, so that a
 * device whose drawing is another's, as every one of a program's is, brings no renderer.
 *
 * @template T
 * @param {{ direct3dRenderer?: T }} services @returns {T}
 */
export function rendererOf({ direct3dRenderer }){
    if (!direct3dRenderer)
    {
        throw new Error('a device with a backend is given the renderer that draws through it');
    }
    return direct3dRenderer;
}
