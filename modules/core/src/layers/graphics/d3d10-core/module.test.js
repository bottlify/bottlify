/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The modules in the tree are of the sources beside them, and ask their host for no more than they
 * say. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MODULES, SOURCES, sourceDigest } from '../../../../scripts/build-d3d10-core.mjs';

/** What each imports: the shaders nothing, the drawing the table and a word to say, the probe the table. */
const TABLE = ['compile', 'drop', 'make', 'read', 'run', 'show', 'write'].map(one=>`gpu.${one}`);
const IMPORTS = { d3d10: [],
    drawing: [...TABLE, 'gpu.write_image',
        'host.given_read', 'host.guest_read', 'host.guest_store', 'host.guest_writes', 'host.say'],
    probe: TABLE };

for (const [name, built] of Object.entries(MODULES))
{
    const module = new WebAssembly.Module(readFileSync(new URL(`../${built.file}`,
        import.meta.url)));

    test(`${built.file} is built of its sources: node modules/core/scripts/build-d3d10-core.mjs`,
        ()=>{
            const [digest] = WebAssembly.Module.customSections(module, SOURCES);
            assert.equal(new TextDecoder().decode(digest), sourceDigest(built));
        });

    test(`${built.file} asks its host for the table alone, if for anything`, ()=>{
        assert.deepEqual(WebAssembly.Module.imports(module).map(one=>`${one.module}.${one.name}`)
            .sort(), IMPORTS[/** @type {keyof typeof IMPORTS} */ (name)]);
    });
}
