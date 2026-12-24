#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a value of an OpenGL context's state written anywhere but by its writer
 * (`opengl/state-values.js`). A draw keeps what it read of the state while the writer's
 * version stands, so a value written past it is a draw under a state the program has left:
 * a blend that stays on, a stencil test of the pass before.
 *
 * Found by the text: an assignment to a record's `values` or to one of them, a method that
 * writes a list called on them, and the same through a name given `record(...).values` in the
 * block it is given in. What a class keeps under `this.values` is its own.
 *
 *     node tools/checks/check-gl-state-writes.mjs
 */

import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';

const OPENGL = fileURLToPath(new URL('../../modules/core/src/layers/graphics/opengl/',
    import.meta.url));
const WRITER = 'state-values.js';

/** What writes a place: `=`, `+=`, `++`, but no comparison and no arrow. */
const WRITTEN = String.raw`\s*(?:(?:[-+*/|&^]|<<|>>>?|\?\?|\|\||&&)?=(?![=>])|\+\+|--)`;
const METHODS = String.raw`\.(?:set|fill|copyWithin|push|pop|splice|sort|reverse|shift|unshift)\(`;
const DIRECT = new RegExp(String.raw`(?<!\bthis)\.values(?:\[[^\]]*\])?${WRITTEN}`
    + String.raw`|(?<!\bthis)\.values${METHODS}`, 'g');
const NAMED = /\b(?:const|let)\s+(\w+)\s*=\s*[^;]*?\b(?:record|state\.get)\([^;]*?\)\)?\.values;/g;

/** Where the block around `at` ends. @param {string} text @param {number} at */
function blockEnd(text, at){
    let depth = 0;
    for (let i = at; i < text.length; i++)
    {
        depth += text[i] === '{' ? 1 : text[i] === '}' ? -1 : 0;
        if (depth < 0)
        {
            return i;
        }
    }
    return text.length;
}

/**
 * The lines of a source that write a state's value, numbered.
 *
 * @param {string} source @returns {string[]}
 */
export function stateWrites(source){
    // Comments are not code; their lines stay, for the numbers.
    const text = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, said=>said.replace(/[^\n]/g, ' '));
    const found = [...text.matchAll(DIRECT)].map(({ index })=>index);
    for (const given of text.matchAll(NAMED))
    {
        const from = given.index + given[0].length;
        const written = new RegExp(String.raw`(?<![\w.])${given[1]}(?:\[[^\]]*\]${WRITTEN}|${
            METHODS})`, 'g');
        found.push(...[...text.slice(from, blockEnd(text, from)).matchAll(written)]
            .map(({ index })=>from + index));
    }
    const lines = source.split('\n');
    return [...new Set(found.map(at=>text.slice(0, at).split('\n').length))]
        .sort((a, b)=>a - b).map(line=>`${line}: ${lines[line - 1].trim()}`);
}

if (isMain(import.meta.url))
{
    const files = readdirSync(OPENGL).filter(name=>name.endsWith('.js') && name !== WRITER
        && !/(?:\.(?:i?test|fixture)|-fixtures)\.js$/.test(name));
    const found = files.flatMap(name=>stateWrites(readFileSync(`${OPENGL}${name}`, 'utf8'))
        .map(line=>`${name}:${line}`));
    if (found.length > 0)
    {
        console.error(`check-gl-state-writes: a state's value written past ${WRITER}, whose`
            + ` version a draw's scene goes by:\n  ${found.join('\n  ')}`);
        process.exit(1);
    }
    console.log(`check-gl-state-writes: ${files.length} files, every state value written by`
        + ` ${WRITER}`);
}
