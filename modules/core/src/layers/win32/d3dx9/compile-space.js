/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where the shader compiles of `compile-cache.js` are kept. Apart from it, as every process
 * names the space and only one that loads D3DX brings the compiler.
 */

/**
 * The run's compiles, kept for the next run too.
 *
 * @param {{ space: (name: string, options: { disk: 'kept' })
 *     => import('../../cache/module.js').CacheSpace }} cache
 */
export const compileSpace = cache=>cache.space('d3dx-compiles', { disk: 'kept' });
