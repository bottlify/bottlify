#!/usr/bin/env node
/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What does each table of a fixed length in OpenGL's core in Rust do with one thing more than it
 * has places for? There were 512 places for pipelines, and past them draws were dropped with
 * nothing said. So every such table is listed here with its answer, and one that is not listed, or
 * is listed and gone, is an error. Found are the fields and types that are arrays of a named length
 * or of more than 16, and the constants named as a limit is.
 *
 *     node tools/checks/check-core-tables.mjs [--list]
 *
 * `--list` prints them all.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

const CORE = resolve(REPO_ROOT, 'modules/core/src/layers/graphics/opengl-core/live');

/** What OpenGL itself bounds, and says so to the program. */
const SPECIFIED = 'the specification\'s: the program is told the bound, and gets its error past it';
/** Of a length what is kept in it cannot pass. */
const WHOLE = 'as long as what it holds can be';
const TEXTURES = 'GL_OUT_OF_MEMORY and a loss said';

/** @type {Readonly<Record<string, string>>} */
const TABLES = Object.freeze({
    'assembly.rs PLACES': 'a word of the state; the table it tells of grows',
    'buffer.rs MAX_SLACK': 'the bytes kept beside what is used: past them a block is given back',
    'buffer.rs FEEDBACK_LIMIT': 'GL_OUT_OF_MEMORY and a loss said',
    'buffer.rs FeedbackTable': 'GL_OUT_OF_MEMORY and a loss said',
    'buffer.rs FeedbackObject.points': SPECIFIED,
    'buffer.rs Feedback.scratch': WHOLE,
    'encoder.rs MOST': 'the bytes that wait to be sent: past them they are sent',
    'encoder.rs Encoder.images': TEXTURES,
    'encoder.rs Encoder.buffer_reads': 'two names share a bit: a doubt, and a pass sent early',
    'encoder.rs Encoder.elements': 'the draws waiting are sent and the list begun anew',
    'encoder.rs Encoder.indexed_points': SPECIFIED,
    'encoder.rs Encoder.recent': 'a cache: another is written over, and its indices sent again',
    'encoder.rs Encoder.extra': 'a list of 512 draws, sent once full',
    'framebuffer.rs MOST_RENDERS': 'GL_OUT_OF_MEMORY and a loss said',
    'glsl.rs PIPELINE_LIMIT': 'GL_OUT_OF_MEMORY, past a million',
    'glsl_geometry.rs MOST_GROUPS':
        'WebGPU\'s: a draw through a geometry shader or patches of more is not drawn, a loss said',
    'glsl_kept.rs MOST':
        'a shader of more buffers, counters and images it writes is not drawn, a loss said',
    'glsl_uniforms.rs Derived.all': WHOLE,
    'immediate.rs CAPACITY': 'a word of the state; the arena it tells of grows to LIMIT',
    'immediate.rs LIMIT': 'a glBegin of more than some 262 144 vertices is not drawn, a loss said',
    'immediate.rs MAX_ORDER': SPECIFIED,
    'instances.rs CAPACITY': 'a word of the state; what it tells of grows',
    'kept_ranges.rs MOST_BYTES': 'past them the one drawn longest ago goes, taken by its next draw',
    'kept_ranges.rs MOST_FRAMES': 'past them a list goes: its next draw takes it',
    'kept_ranges.rs MOST_WATCHED': 'past them the one asked of longest ago is not known unwritten',
    'kept_ranges.rs MOST_HEADS': 'the heads of chains: past them the chains are longer',
    'kept_ranges.rs MOST_RESTED': 'the bytes that wait: past them a copy goes back to the run',
    'kept_ranges.rs Host.rested': 'a list for each power of two a length can be',
    'named.rs Named.near': 'the names past it lie in a table that grows',
    'named_text.rs PLACES': 'the words a text is made of: one left out fails the gates of names',
    'pipelines.rs MOST': 'all are let go of and made again, said',
    'pipelines.rs More.tables': 'all are let go of and made again, said',
    'pipelines.rs More.layouts': 'those of the other tables lie behind them',
    'pixels.rs MAP_LIMIT': SPECIFIED,
    'pixels.rs PixelMap.entries': SPECIFIED,
    'polygon.rs CAPACITY': 'grows to 32 MiB: a polygon past that is not drawn, a loss said',
    'queries.rs LIMIT': 'GL_OUT_OF_MEMORY, past a million',
    'raster.rs LIMITED': 'a word of the state',
    'reads.rs Watched.names': 'another is watched no more: it is read whole, and a pass sent early',
    'reads.rs Watched.used': 'as its names',
    'reads.rs Watched.spans': 'the last covers what lies between, and a pass is sent early',
    'renderer.rs MAXZ': 'a word of the state',
    'renderer.rs MAX_PATCH_VERTICES': SPECIFIED,
    'renderer.rs MAX_GROUPS': 'the draws waiting are sent, and all are made again as asked for',
    'renderer.rs UNIFORM_CAPACITY': 'a word of the state; what it tells of grows',
    'renderer.rs INDEX_CAPACITY':
        'a draw whose indices are made here, of more than two million, is not drawn, a loss said',
    'renderer.rs LIMIT': SPECIFIED,
    'renderer.rs State': WHOLE,
    'sampler.rs CAPACITY': 'a word of the state; the table it tells of grows',
    'sampler.rs LIMIT': 'GL_OUT_OF_MEMORY, past a million',
    'server.rs LIMIT': SPECIFIED,
    'server.rs Stack.frames': SPECIFIED,
    'server.rs Frame.words': WHOLE,
    'server.rs Frame.textures': SPECIFIED,
    'shader.rs Shader.names': SPECIFIED,
    'texture.rs MAX': TEXTURES,
    'texture.rs MOST_TEXELS': SPECIFIED,
    'texture.rs MAX_SAMPLES': SPECIFIED,
    'texture.rs Shared.names': TEXTURES,
    'texture.rs Shared.revisions': TEXTURES,
    'texture.rs Shared.flags': TEXTURES,
    'texture.rs Shared.pages': TEXTURES,
    'texture.rs Shared.images': TEXTURES,
    'texture.rs Link.missing': SPECIFIED,
    'vao.rs Image.arrays': WHOLE,
});

const LIMITS = /^\s*(?:pub(?:\(\w+\))? )?const (\w*(?:LIMIT|MOST|CAPACITY|MAX|PLACES)\w*): (?:usize|u32|i32) =/gm;
const TYPES = /^(?:pub(?:\(\w+\))? )?(?:struct (\w+)(?:<[^>]*>)? \{([\s\S]*?)^\}|type (\w+) = (\[.*\]);)/gm;
const FIELDS = /^\s*(?:pub(?:\(\w+\))? )?(\w+): (\[+.*;.*\]),?/gm;
/** Whether an array's type has a length that is named, or more than 16. @param {string} type */
const long = type=>[...type.matchAll(/; *([^\][]+)\]/g)].some(([, length])=>
    !/^\d+$/.test(length.trim()) || Number(length) > 16);

/** The tables of a file by their names. @param {string} source @returns {string[]} */
export function tablesOf(source){
    const found = [...source.matchAll(LIMITS)].map(([, name])=>name);
    for (const [, struct, body, type, array] of source.matchAll(TYPES))
    {
        if (type !== undefined)
        {
            long(array) && found.push(type);
            continue;
        }
        for (const [, field, of] of body.matchAll(FIELDS))
        {
            long(of) && found.push(`${struct}.${field}`);
        }
    }
    return found;
}

/**
 * What is found and not listed, and listed and not found.
 *
 * @param {readonly string[]} found @param {Readonly<Record<string, string>>} listed
 */
export const compare = (found, listed)=>({
    unlisted: found.filter(name=>!(name in listed)),
    gone: Object.keys(listed).filter(name=>!found.includes(name)),
});

if (isMain(import.meta.url))
{
    const found = readdirSync(CORE).filter(file=>file.endsWith('.rs')).sort().flatMap(file=>
        tablesOf(readFileSync(resolve(CORE, file), 'utf8')).map(name=>`${file} ${name}`));
    const { unlisted, gone } = compare(found, TABLES);
    if (process.argv.includes('--list'))
    {
        console.log(found.map(name=>`${name}: ${TABLES[name] ?? 'not listed'}`).join('\n'));
    }
    if (unlisted.length + gone.length > 0)
    {
        console.error('check-core-tables: a table of a fixed length in OpenGL\'s core: let it grow,'
            + ' or list here what it does with one thing more, which is never nothing:');
        unlisted.forEach(name=>console.error(`  ${name}: not listed`));
        gone.forEach(name=>console.error(`  ${name}: listed, and gone`));
        process.exit(1);
    }
    console.log(`check-core-tables: ${found.length} tables and limits of a fixed length, each with`
        + ' what is past it');
}
