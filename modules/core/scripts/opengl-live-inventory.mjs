/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */


/** A checklist, not a coverage percentage. The guest ABI can widen several
 * exports to one context method. Ring slots are a separate route and even
 * a command with a handler can still reject individual argument forms. */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { GL_COMMANDS } from '../src/layers/graphics/opengl/commands.js';
import { createOpengl } from '../src/layers/graphics/opengl/exports.js';
import { OTHER_NAMES } from '../src/layers/graphics/opengl/proofs.js';
import { glRun } from '../src/layers/graphics/opengl/run.fixture.js';
import { portOver } from '../src/layers/memory/pointers.fixture.js';
import { roomy } from '../src/layers/cache/testing.fixture.js';

// The differential test iterates this selection and compares the output bytes.
export const attributeForm =
    /^gl(Color|SecondaryColor|Normal|TexCoord|MultiTexCoord)([1-4])(u?[bsifd])(v?)(?:ARB|EXT)?$/;

export function inventory(){
    const library = createOpengl({ run: glRun, holds: roomy.api.hold,
        guest: portOver(new Uint8Array(0x40000)) });
    const base = new URL('../src/layers/graphics/opengl-core/live/', import.meta.url);
    const mentions = new Set();
    for (const file of ['renderer.rs', 'matrix.rs', 'immediate.rs', 'read_state.rs',
        'raster.rs', 'polygon.rs', 'framebuffer.rs', 'texture.rs', 'assembly.rs', 'glsl.rs', 'vao.rs', 'instances.rs', 'client.rs',
        'buffer.rs', 'mapped.rs', 'generation.rs', 'lighting.rs', 'paged.rs',
        'environment.rs', 'fog.rs', 'pixels.rs', 'clear_buffer.rs'])
    {
        const source = readFileSync(new URL(file, base), 'utf8').replace(/\/\/.*$/gm, '');
        for (const match of source.matchAll(/\bgl[A-Z]\w*\b/g))
        {
            mentions.add(match[0]);
        }
    }
    const names = new Set([...library.implemented, ...Object.keys(GL_COMMANDS.COMMANDS)]);
    return [...names].sort().map(name=>({
        name, reference: library.implemented.includes(name),
        contextAlias: OTHER_NAMES[name] ?? null,
        slot: Object.hasOwn(GL_COMMANDS.COMMANDS, name) ? GL_COMMANDS.commandSlot(name) : null,
        rustSymbol: mentions.has(name), attributeQueryCase: attributeForm.test(name),
    }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
{
    console.log(JSON.stringify(inventory(), null, 2));
}
