/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails where two views are asked whether they are of one memory by comparing their buffers: a
 * shared memory answers another object each time it grew, so two views of the run's memory made
 * at two moments differ, and what was told from it - "they do not overlap", "nobody reads this" -
 * is wrong. `liesIn` (`system/buffer-now.js`) asks the memory itself. The places listed compare
 * two views made of one, or do no more than their work once again where the answer is a false no.
 *
 *     node tools/checks/check-buffer-identity.mjs
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** Two buffers of views compared, on one line. */
const COMPARED = /[\w)\]]\??\.buffer\s*[!=]==\s*[\w.()[\]$]*[\w)\]]\.buffer\b/;

/** How many places a file may have, one where not said, and why each is right.
 * @type {Record<string, { places: number, why: string }>} */
const ALLOWED = Object.fromEntries(/** @type {[string, string, number?][]} */ ([
    ['modules/core/src/system/port.js',
        'a false no copies the same bytes over themselves'],
    ['modules/core/src/layers/cpu/internal/cork-host.js',
        'a view cut from the other, made again with it'],
    ['modules/core/src/layers/graphics/gdi/blit.js',
        'a set of a row of one type moves it whatever overlaps'],
    ['modules/core/src/layers/graphics/gdi/screen.js',
        'both views are made again to be of one'],
    ['modules/core/src/layers/graphics/opengl/context-arrays.js',
        'a false no copies the same bytes over themselves'],
    ['modules/core/src/layers/graphics/opengl/context-attrib-binding.js',
        'buffer objects of OpenGL, no views'],
    ['modules/core/src/layers/graphics/opengl/gpu-layout.js',
        'buffer objects of OpenGL, no views', 2],
    ['modules/core/src/layers/graphics/opengl/gpu.js',
        'buffers of the GPU, no views'],
    ['modules/core/src/layers/graphics/seam/structs.js',
        'views kept for one buffer, made again for another'],
    ['modules/core/src/layers/win32/crypto/aes.js',
        'a false no copies the same bytes over themselves'],
    ['modules/core/src/layers/win32/d3dx10/functions.js',
        'two views cut from one'],
    ['modules/core/src/layers/win32/d3dx10/load.js',
        'two views cut from one'],
    ['modules/core/src/layers/win32/d3dx9/image-cache.js',
        'two views cut from one'],
    ['modules/core/src/layers/win32/oleaut32/picture.js',
        'two views cut from one'],
    ['modules/core/src/layers/graphics/webgpu/internal/bindings.js',
        'two views cut from one'],
    ['modules/cork/src/testing/frames.js',
        'a view kept for one buffer, made again for another'],
    ['modules/cork/src/wasm/encoder.js',
        'two views cut from one'],
]).map(([file, why, places = 1])=>[file, { places, why }]));

/** The lines of `code` that compare two buffers, from 1. @param {string} code */
export const comparedIn = code=>code.split('\n')
    .flatMap((line, i)=>(COMPARED.test(line) ? [i + 1] : []));

/**
 * What is wrong of the places found: a file with more than it may have, or with fewer, whose
 * entry is then to say so.
 *
 * @param {Record<string, number[]>} found  lines by file
 * @param {typeof ALLOWED} [allowed]
 * @returns {string[]}
 */
export function wrongPlaces(found, allowed = ALLOWED){
    const files = new Set([...Object.keys(found), ...Object.keys(allowed)]);
    return [...files].flatMap(file=>{
        const has = found[file]?.length ?? 0;
        const may = allowed[file]?.places ?? 0;
        return has === may ? [] : [`${file}: ${has} places for the ${may} allowed${
            has > 0 ? `, at line ${found[file].join(', ')}` : ''}`];
    });
}

/** @returns {Record<string, number[]>} */
export function comparedPlaces(){
    /** @type {Record<string, number[]>} */
    const found = {};
    for (const name of ['core', 'cork'])
    {
        const from = join(ROOT, 'modules', name, 'src');
        for (const file of readdirSync(from, { recursive: true, encoding: 'utf8' }))
        {
            const lines = /\.js$/.test(file) && !/\.(?:i?test|fixture)\.js$/.test(file)
                ? comparedIn(readFileSync(join(from, file), 'utf8')) : [];
            if (lines.length > 0)
            {
                found[`modules/${name}/src/${file.replaceAll('\\', '/')}`] = lines;
            }
        }
    }
    return found;
}

if (isMain(import.meta.url))
{
    const found = comparedPlaces();
    const wrong = wrongPlaces(found);
    if (wrong.length > 0)
    {
        console.error('Views of one memory may have different buffers: ask `liesIn`, or list the'
            + ` place with its reason.\n  ${wrong.join('\n  ')}`);
        process.exitCode = 1;
    }
    else
    {
        const places = Object.values(found).reduce((sum, lines)=>sum + lines.length, 0);
        console.log(`check-buffer-identity: ${places} comparisons of two buffers, each listed`);
    }
}
