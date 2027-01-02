/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One level of one layer of a texture, as a pass draws into it or a smaller level is made of it.
 *
 * @param {any} texture @param {number} level @param {number} layer
 */
export const levelView = (texture, level, layer)=>texture.createView({ dimension: '2d',
    baseMipLevel: level, mipLevelCount: 1, baseArrayLayer: layer, arrayLayerCount: 1 });

/**
 * Fills a view with one colour.
 *
 * @param {any} encoder @param {any} view @param {number} argb  as a D3DCOLOR
 */
export const fillView = (encoder, view, argb)=>encoder.beginRenderPass({ colorAttachments: [{ view,
    loadOp: 'clear', storeOp: 'store', clearValue: { r: (argb >> 16 & 255) / 255,
        g: (argb >> 8 & 255) / 255, b: (argb & 255) / 255, a: (argb >>> 24) / 255 } }] }).end();
