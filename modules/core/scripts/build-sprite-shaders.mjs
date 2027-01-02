#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Compiles the shaders ID3DX10Sprite draws with, by this project's own compiler, into the
 * library (`win32/d3dx10/sprite-shaders.js`): D3DX carries its shaders compiled, and a program
 * has no compiler loaded for it to ask. `sprite-shaders.test.js` fails when the two differ.
 *
 *     node modules/core/scripts/build-sprite-shaders.mjs
 */

import { writeFileSync } from 'node:fs';
import { compileShader4 } from '../src/layers/graphics/d3dcompiler/compile.js';
import { toBase64 } from '../src/system/base64.js';
import { isMain } from '../../../tools/lib/common.mjs';

const TARGET = new URL('../src/layers/win32/d3dx10/sprite-shaders.js', import.meta.url);

/** The corners come transformed: a sprite's own matrix and the sprite object's two. */
const SOURCE = `
struct Corner { float4 position : SV_Position; float3 place : TEXCOORD0; float4 color : COLOR0; };
Texture2D flat : register(t0);
Texture2DArray layered : register(t0);
SamplerState filtered : register(s0);
Corner corner(float4 position : POSITION, float3 place : TEXCOORD0, float4 color : COLOR0)
{
    Corner made;
    made.position = position;
    made.place = place;
    made.color = color;
    return made;
}
float4 one(Corner at) : SV_Target { return flat.Sample(filtered, at.place.xy) * at.color; }
float4 slice(Corner at) : SV_Target { return layered.Sample(filtered, at.place) * at.color; }
`;

/** Each shader's entry and profile, by its name in the module. */
const SHADERS = Object.freeze({ VERTEX: ['corner', 'vs_4_0'], TEXTURE: ['one', 'ps_4_0'],
    SLICE: ['slice', 'ps_4_0'] });

/** The module's text. */
export async function spriteShaders(){
    const parts = [];
    for (const [name, [entry, profile]] of Object.entries(SHADERS))
    {
        const { bytes, messages } = await compileShader4(SOURCE, { entry, profile });
        if (!bytes)
        {
            throw new Error(`${entry}: ${messages}`);
        }
        const lines = /** @type {string[]} */ (toBase64(bytes).match(/.{1,64}/g));
        const text = lines.map(line=>`'${line}'`).join('\n        + ');
        parts.push(`    ${name}: fromBase64(${text}),`);
    }
    return `/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** ID3DX10Sprite's shaders, compiled. Written by scripts/build-sprite-shaders.mjs. */

import { fromBase64 } from '../../../system/base64.js';

export const SPRITE_SHADERS = Object.freeze({
${parts.join('\n')}
});
`;
}

if (isMain(import.meta.url))
{
    writeFileSync(TARGET, await spriteShaders());
}
