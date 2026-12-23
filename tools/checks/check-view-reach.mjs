#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a view made at a place of a WebAssembly memory over `memory.buffer` as it is:
 * another thread may have grown the memory for that place, and this one be handed the
 * shorter buffer it saw last. The view throws then, or is cut, and what is written past its
 * end goes nowhere. Cellar's `bufferReaching(memory, end)` asks the memory again.
 *
 * Seen by its form alone, `new Uint8Array(run.memory.buffer, at, length)`, and over a
 * `const buffer = run.memory.buffer;` of the same block: a buffer kept in a field or handed
 * to a function, or a view cut from the whole memory's, is not found.
 *
 *     node tools/checks/check-view-reach.mjs
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const ROOTS = ['modules/core/src', 'modules/cork/src'];
const PLACED = 'the thread that makes the view placed it: a place is cleared there, so'
    + ' its buffer reaches';
const LAID_OUT = 'the state and the tables of the runtime, whose memory reached them as it'
    + ' was made';

/**
 * How many a file may have, and why.
 *
 * @type {Record<string, [number, string]>}
 */
export const ALLOWED = {
    'modules/core/src/app.js': [1, PLACED],
    'modules/core/src/layers/filesystem/internal/shared-sharing.js': [1, PLACED],
    'modules/core/src/layers/graphics/opengl/matrix.js': [1, PLACED],
    'modules/core/src/layers/graphics/remote/ring.js': [1, PLACED],
    'modules/core/src/layers/win32/msi/remote.js': [1, PLACED],
    'modules/core/src/layers/cpu/internal/cork-host.js': [3, LAID_OUT],
    'modules/core/src/layers/graphics/remote/channel.js': [1, PLACED],
    'modules/core/src/system/slot-rows.js': [1, PLACED],
    'modules/core/src/layers/media/internal/decoder.js': [3,
        'the decoder\'s own memory, one thread\'s'],
    'modules/cork/src/interp-wasm.js': [2, LAID_OUT],
    'modules/core/src/layers/graphics/seam/structs.js': [3, PLACED],
    'modules/cork/src/interp.js': [6, LAID_OUT],
    'modules/cork/src/runtime/pages.js': [2, LAID_OUT],
    'modules/cork/src/interp64.js': [2, LAID_OUT],
    'modules/cork/src/runtime/layout.js': [4, LAID_OUT],
    'modules/cork/src/runtime/relink.js': [1, 'asked for the page (`reaches`) before'],
    'modules/cork/src/runtime/shared-code.js': [5, LAID_OUT],
    'modules/cork/src/runtime/translators.js': [1, PLACED],
    'modules/cork/src/runtime/write-trace.js': [4, LAID_OUT],
};

/** `memory.buffer` as it is, where an expression begins. */
const BUFFER = '[\\s(]*(?:[\\w$]+\\)+\\.|[\\w$.]*\\.)?(?:\\w*[mM]emory|ramOf)\\)*\\.buffer';
const VIEW = /new\s+(?:Ui|I)nt(?:8|16|32)(?:Clamped)?Array\s*\(|new\s+Float(?:32|64)Array\s*\(|new\s+Big(?:Ui|I)nt64Array\s*\(|new\s+DataView\s*\(/g;

/**
 * The lines of a file's text that make such a view.
 *
 * @param {string} text
 */
export function sites(text){
    const code = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
        match=>match.replace(/[^\n]/g, ' '));
    /** The names given such a buffer, each to its block's end. @type {[string, number, number][]} */
    const named = [];
    for (const match of code.matchAll(
        new RegExp(`\\b(?:const|let)\\s+(\\w+)\\s*=${BUFFER}\\s*;`, 'g')))
    {
        let end = match.index;
        for (let depth = 0; end < code.length && depth >= 0; end++)
        {
            depth += code[end] === '{' ? 1 : code[end] === '}' ? -1 : 0;
        }
        named.push([match[1], match.index, end]);
    }
    /** @type {number[]} */
    const lines = [];
    for (const match of code.matchAll(VIEW))
    {
        const names = named.filter(([, from, to])=>match.index > from && match.index < to)
            .map(([name])=>`|${name}`).join('');
        const [, place] = new RegExp(`^(?:${BUFFER}${names})\\s*,\\s*([^,)]+)`)
            .exec(code.slice(match.index + match[0].length)) ?? [];
        // From its start the whole buffer is wanted, however long, and what is read there is
        // checked where it is read; a view's own offset lies in its own buffer.
        if (place !== undefined && place.trim() !== '0' && !place.trim().endsWith('.byteOffset'))
        {
            lines.push(code.slice(0, match.index).split('\n').length);
        }
    }
    return lines;
}

/** @param {string} root @returns {string[]} */
const filesOf = root=>readdirSync(join(ROOT, root), { recursive: true, withFileTypes: true })
    .filter(entry=>entry.isFile() && /\.js$/.test(entry.name)
        && !/\.(?:test|itest|fixture|bytes|x86)\.js$/.test(entry.name))
    .map(entry=>relative(ROOT, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .filter(path=>!path.includes('/testing/'));

if (isMain(import.meta.url))
{
    const files = ROOTS.flatMap(filesOf);
    /** @type {string[]} */
    const wrong = [];
    let allowed = 0;
    for (const path of files)
    {
        const lines = sites(readFileSync(join(ROOT, path), 'utf8'));
        const [most, why] = ALLOWED[path] ?? [0, ''];
        allowed += Math.min(lines.length, most);
        if (lines.length > most)
        {
            wrong.push(...lines.map(line=>`  ${path}:${line}`
                + (most ? ` (${most} allowed: ${why})` : '')));
        }
        else if (lines.length < most)
        {
            wrong.push(`  ${path}: ${lines.length} of the ${most} allowed, make it fewer here`);
        }
    }
    if (wrong.length > 0)
    {
        console.error('check-view-reach: a view at a place over memory.buffer as it is; take the'
            + ` buffer by bufferReaching(memory, end):\n${wrong.join('\n')}`);
        process.exit(1);
    }
    console.log(`check-view-reach: ${files.length} files, ${allowed} views over a buffer known to`
        + ' reach');
}
