/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One word of a device's block has one owner. Direct3D's devices and OpenGL's contexts lay their
 * blocks out each its own way past the few words the command ring's reader needs of both
 * (`seam/block.js`), so a place written by that reader for one is another thing's in the other:
 * it once counted Direct3D's plays over OpenGL's table of proved stores, and every frame was in
 * doubt. Here is every place, whose it is and how long; a name in the tables and not here fails,
 * as do two that overlap, and a word of one API's in code that all of them run.
 *
 *     node tools/checks/check-block-words.mjs
 *
 * Code written once for both (`routines/`) takes its words by argument, and is not read here.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';
import * as BLOCK from '../../modules/core/src/layers/graphics/seam/block.js';
import { PROOF_BYTES } from '../../modules/core/src/layers/graphics/opengl/proofs.js';

const GRAPHICS = fileURLToPath(new URL('../../modules/core/src/layers/graphics/', import.meta.url));
const { AREAS10, BOUND, GL_BOUND, GL_POINTERS, GL_UNITS, GL_UNIT_WORDS, SHADOW } = BLOCK;
const WORD = 4;

/** @typedef {{ name: string, at: number, bytes: number }} Place */
/** How long each place of a table is, a word where it is not said; `null` is a count, no place.
 * @typedef {Record<string, number | null>} Lengths */

/** What every block has, whatever draws with it. */
export const COMMON = ['FLAGS', 'COMMANDS', 'COMMAND_BYTES', 'COMMAND_HEAD', 'DRAWS_PENDING'];

/** What Direct3D 10's block has of Direct3D's: its ring, the lock, and whose turn it was. */
const OF_TEN = [...COMMON, 'HELD', 'HELD_WAITED', 'LEFT_HELD', 'LEFT_HOST', 'READER'];

/** @type {Lengths} */
const DIRECT3D = {
    ...Object.fromEntries(['FLAGS', 'COMMANDS', 'COMMAND_BYTES', 'COMMAND_HEAD', 'DRAWS_PENDING',
        'LOCK_CALLS', 'UNLOCK_CALLS', 'RING_HEAD', 'DRAWABLE', 'TARGET_WIDTH', 'TARGET_HEIGHT',
        'CLIP_PLANES', 'COOPERATIVE', 'ELSEWHERE', 'HELD', 'SHADERS_VALID', 'TARGETS_VALID',
        'LEFT_HELD', 'LEFT_FULL', 'LEFT_CHECKS', 'SOFTWARE', 'BASE_VERTEX', 'VERTEX_FORMAT',
        'PLAYS', 'LEFT_HOST', 'HELD_WAITED'].map(name=>[name, WORD])),
    ...Object.fromEntries(['RING_CAPACITY', 'RENDER_STATE_COUNT', 'TRANSFORM_SLOTS', 'STAGE_COUNT',
        'STAGE_STATE_STRIDE', 'SAMPLER_COUNT', 'SAMPLER_STATE_STRIDE', 'VALIDATED_TABLES',
        'VALIDATED_SLOTS', 'LOCK_RING_CAPACITY', 'FVF_STRIDE_PAIRS', 'STATE_BLOCK_TOKENS',
        'SIZE'].map(name=>[name, null])),
    RING: SHADOW.RING_CAPACITY * WORD,
    RENDER_STATES: SHADOW.RENDER_STATE_COUNT * WORD,
    RENDER_STATE_VALID: SHADOW.RENDER_STATE_COUNT / 8,
    TRANSFORMS: SHADOW.TRANSFORM_SLOTS * 16 * WORD,
    STAGE_STATES: SHADOW.STAGE_COUNT * SHADOW.STAGE_STATE_STRIDE * WORD,
    VIEWPORT: 6 * WORD,
    SAMPLER_STATES: SHADOW.SAMPLER_COUNT * SHADOW.SAMPLER_STATE_STRIDE * WORD,
    VALIDATED: SHADOW.VALIDATED_TABLES * SHADOW.VALIDATED_SLOTS * WORD,
    LOCK_RING: SHADOW.LOCK_RING_CAPACITY * WORD,
    FVF_STRIDES: SHADOW.FVF_STRIDE_PAIRS * 2 * WORD,
    STATE_BLOCKS: SHADOW.STATE_BLOCK_TOKENS / 8,
    STATE_BLOCK_DRAWS: SHADOW.STATE_BLOCK_TOKENS / 8,
    SHADERS: 2 * WORD,
    TARGETS: 4 * WORD,
    MOVE_COPIED: 2 * WORD,
    CREATION: 4 * WORD,
    SCISSOR: 4 * WORD,
    BOUND: BOUND.COUNT * WORD,
    STREAM_PLACES: BOUND.STREAM_COUNT * 2 * WORD,
    // A byte each, and the vertex format's.
    BOUND_VALID: BOUND.COUNT + 1,
    MODE: 4 * WORD,
    READER: 4 * WORD,
};

/**
 * A table's places: every name of it must be said.
 *
 * @param {string} table @param {Record<string, any>} names @param {Lengths} lengths
 * @returns {Place[]}
 */
export function placesOf(table, names, lengths){
    const unsaid = Object.keys(names).filter(name=>!(name in lengths));
    if (unsaid.length > 0)
    {
        throw new Error(`${table}.${unsaid.join(', ')}: a place this list does not have - say how`
            + ' long it is, and whose');
    }
    return Object.entries(lengths).flatMap(([name, bytes])=>(bytes === null ? []
        : [{ name: `${table}.${name}`, at: names[name], bytes }]));
}
/** @param {Record<string, any>} names @param {Lengths} [but] @returns {Lengths} words, but these */
const words = (names, but = {})=>({ ...Object.fromEntries(Object.keys(names)
    .map(name=>[name, WORD])), ...but });

/** Every block's places by what it belongs to. @type {Record<string, () => Place[]>} */
export const LAYOUTS = {
    Direct3D: ()=>placesOf('SHADOW', SHADOW, DIRECT3D),
    // Direct3D 10 and 11 keep no states there: what they have of it, and their viewports.
    'Direct3D 10': ()=>[
        ...placesOf('SHADOW', Object.fromEntries(OF_TEN.map(name=>[name, /** @type {any} */ (
            SHADOW)[name]])), Object.fromEntries(OF_TEN.map(name=>[name, DIRECT3D[name]]))),
        ...placesOf('AREAS10', AREAS10, words(AREAS10, { AREAS: AREAS10.MOST * 6 * WORD,
            WHOLE: null, FLOATS: null, MOST: null })),
    ],
    OpenGL: ()=>[
        ...placesOf('SHADOW', Object.fromEntries(COMMON.map(name=>[name, /** @type {any} */ (
            SHADOW)[name]])), words(Object.fromEntries(COMMON.map(name=>[name, 0])))),
        ...placesOf('GL_BLOCK', BLOCK.GL_BLOCK, words(BLOCK.GL_BLOCK)),
        // `CALL` is the word the reader lowers as it takes the ring, by OpenGL's name.
        ...placesOf('GL_DOUBT', BLOCK.GL_DOUBT, words(BLOCK.GL_DOUBT, { CALL: null })),
        ...placesOf('GL_REPEATS', BLOCK.GL_REPEATS, words(BLOCK.GL_REPEATS, { NONE: null })),
        { name: 'GL_NO_ERROR_KEPT', at: BLOCK.GL_NO_ERROR_KEPT, bytes: WORD },
        { name: 'GL_READER', at: BLOCK.GL_READER, bytes: 4 * WORD },
        { name: 'GL_DEBUG_CALLBACK', at: BLOCK.GL_DEBUG_CALLBACK, bytes: WORD },
        ...placesOf('GL_BOUND', GL_BOUND, words(GL_BOUND, { END: null,
            TEXTURE_DEPTHS: GL_UNITS * WORD, TEXTURES: GL_UNITS * GL_UNIT_WORDS * WORD })),
        { name: 'GL_POINTERS', at: GL_POINTERS.AT,
            bytes: GL_POINTERS.COUNT * GL_POINTERS.WORDS * WORD },
        { name: 'GL_PROOFS', at: BLOCK.GL_PROOFS, bytes: PROOF_BYTES },
    ],
};

/** Two places with a word between them, as they are to be said. @param {Place[]} places */
export function overlaps(places){
    const sorted = [...places].sort((a, b)=>a.at - b.at);
    /** @type {string[]} */
    const found = [];
    let last = sorted[0];
    for (const place of sorted.slice(1))
    {
        if (place.at < last.at + last.bytes)
        {
            found.push(`${place.name} at ${place.at} is within ${last.name},`
                + ` ${last.at} to ${last.at + last.bytes}`);
        }
        last = place.at + place.bytes > last.at + last.bytes ? place : last;
    }
    return found;
}

/** The functions of `seam/shadow.js` an OpenGL context's ring is read and placed by too. */
const SHARED = ['createCommandReader', 'placeCommandRing', 'pointThread'];
/** A function of a module's own, to the brace that ends it. @param {string} text @param {string} name */
export function functionText(text, name){
    const found = new RegExp(`^export function ${name}\\([\\s\\S]*?^}`, 'm').exec(text);
    if (!found)
    {
        throw new Error(`no function ${name} in seam/shadow.js: what all APIs run is not read`);
    }
    return found[0];
}
/** The words of Direct3D's alone that code names. @param {string} text */
export const ownedByDirect3D = text=>[...new Set([...text.replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, '')
    .matchAll(/\bSHADOW\.([A-Z_]+)/g)].map(([, name])=>name))]
    .filter(name=>!COMMON.includes(name) && DIRECT3D[name] !== null);

if (isMain(import.meta.url))
{
    const shadow = readFileSync(join(GRAPHICS, 'seam/shadow.js'), 'utf8');
    const code = [...SHARED.map(name=>[`seam/shadow.js ${name}`, functionText(shadow, name)]),
        ...['opengl', 'seam'].flatMap(folder=>readdirSync(join(GRAPHICS, folder))
            .filter(file=>(folder === 'opengl' ? /\.js$/ : /^(?:gl-inguest|opengl-).*\.js$/)
                .test(file) && !/\.(?:i?test|fixture)\.js$/.test(file))
            .map(file=>[`${folder}/${file}`,
                readFileSync(join(GRAPHICS, folder, file), 'utf8')]))];
    const layouts = Object.entries(LAYOUTS).map(([api, places])=>({ api, places: places() }));
    const found = [
        ...layouts.flatMap(({ api, places })=>overlaps(places).map(one=>`${api}: ${one}`)),
        ...code.flatMap(([where, text])=>ownedByDirect3D(text).map(name=>
            `${where}: SHADOW.${name} is Direct3D's, and OpenGL's block has another thing there`)),
    ];
    if (found.length > 0)
    {
        console.error(`check-block-words: a word of a block has one owner:\n  ${
            found.join('\n  ')}`);
        process.exitCode = 1;
    }
    else
    {
        console.log(`check-block-words: ${layouts.map(({ api, places })=>
            `${api} ${places.length} places`).join(', ')}, none over another; ${code.length}`
            + ' pieces of code OpenGL runs, each with its own words');
    }
}
