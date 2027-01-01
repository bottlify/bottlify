#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Writes `graphics/opengl-core/shader-language/corpus.json.gz`: every different shader the
 * OpenGL layer's unit tests compile, those a compiler refuses too, for the gate that holds the
 * shading language in Rust to the one in JavaScript. Run when a test brings a shader.
 *
 *     node tools/generators/glsl-corpus.mjs
 *
 * The tests run with the front end's one call told to write down what it is asked.
 */

import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { isMain } from '../lib/common.mjs';

const CORE = fileURLToPath(new URL('../../modules/core/', import.meta.url));
const OUT = join(CORE, 'src/layers/graphics/opengl-core/shader-language/corpus.json.gz');
/** Where a test's process writes what it compiled. */
const RECORD = 'BOTTLIFY_GLSL_CORPUS';

/** In a test's process: `compileFront` writes down what it is given. @param {string} file */
function record(file){
    const kept = /** @type {any} */ (globalThis);
    kept.glslCompiled = (/** @type {readonly string[]} */ sources, /** @type {string} */ stage)=>
        appendFileSync(file, `${JSON.stringify([stage, sources])}\n`);
    registerHooks({ load: (url, context, next)=>{
        const loaded = next(url, context);
        return url.endsWith('/opengl/glsl-front.js') ? { ...loaded, source: String(loaded.source)
            .replace(/(export function compileFront\([^)]*\)\{)/,
                '$1\n    globalThis.glslCompiled(sources, stage);') } : loaded;
    } });
}

function main(){
    const dir = mkdtempSync(join(tmpdir(), 'glsl-corpus-'));
    try
    {
        const file = join(dir, 'compiled');
        writeFileSync(file, '');
        const { status } = spawnSync(process.execPath, ['--import',
            '../cork/src/testing/workspace.preload.js', '--import', import.meta.filename,
            '--test', '--test-concurrency=3', 'src/layers/graphics/opengl/**/*.test.js'],
        { cwd: CORE, stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env,
            [RECORD]: file } });
        if (status !== 0)
        {
            throw new Error('the OpenGL tests fail, so what they compile is not all there');
        }
        const shaders = [...new Set(readFileSync(file, 'utf8').trim().split('\n'))].sort();
        writeFileSync(OUT, gzipSync(`[\n${shaders.join(',\n')}\n]\n`, { level: 9 }));
        console.log(`${shaders.length} shaders -> ${OUT}`);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

if (process.env[RECORD])
{
    record(process.env[RECORD]);
}
else if (isMain(import.meta.url))
{
    main();
}
