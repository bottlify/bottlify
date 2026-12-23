/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a fake device (`webgpu/internal/fake-device.fixture.js`) holds of a GL
 * texture now: its latest copy (`gl-texture:<name>`), with the copy's format,
 * its levels, and the bytes of a level and layer, blocks or texels as the
 * fake keeps them.
 *
 * @param {{ calls: any[] }} fake @param {number} name
 */
export function deviceCopy(fake, name){
    const label = `gl-texture:${name}`;
    /** @type {any} */
    let copy = null;
    for (const call of fake.calls)
    {
        if (call.op === 'createTexture' && call.texture.descriptor.label === label)
        {
            copy = call.texture;
        }
    }
    return {
        /** @type {string | undefined} */
        format: copy?.descriptor.format,
        /** @type {number | undefined} */
        levels: copy?.descriptor.mipLevelCount,
        /**
         * @param {number} level @param {number} layer
         * @returns {Uint8Array | null}
         */
        level: (level, layer)=>(copy?.blocks ?? copy?.levels)?.get(`${level}:${layer}`) ?? null,
    };
}
