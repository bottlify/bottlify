/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a source file of a module with a character above U+00FF: V8 then keeps the whole
 * file at two bytes a character, in every thread that loads it. A comment takes plain ASCII
 * (" - ", "->", "..."), data an escape (`'\u2026'`). Tests and fixtures are not looked at.
 *
 *     node tools/checks/check-source-characters.mjs
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

/** Files still wide, and why; one that no longer is fails until it is taken out. */
export const KNOWN = new Map([
    ['modules/core/src/layers/graphics/opengl/arb-program.js',
        'an ellipsis in two of its error messages'],
    ['modules/core/src/layers/graphics/opengl/gpu.js', 'arrows in three comments'],
]);

/**
 * The first character of a text past one byte, with the line it is on.
 *
 * @param {string} text
 * @returns {{ index: number, line: number, code: string } | null}
 */
export function wideCharacter(text){
    const match = /[\u0100-\u{10ffff}]/u.exec(text);
    if (!match)
    {
        return null;
    }
    const code = /** @type {number} */ (match[0].codePointAt(0));
    return { index: match.index, line: text.slice(0, match.index).split('\n').length,
        code: `U+${code.toString(16).toUpperCase().padStart(4, '0')}` };
}

/** The scripts under each module's src, tests and fixtures left out. @param {string} root */
function sourcesUnder(root){
    return readdirSync(join(root, 'modules')).flatMap(module=>{
        const src = join(root, 'modules', module, 'src');
        return readdirSync(src, { recursive: true, encoding: 'utf8' })
            .filter(name=>/\.m?js$/.test(name) && !/\.(?:i?test|fixture)\.m?js$/.test(name))
            .map(name=>join(src, name));
    });
}

/**
 * @param {string} root  a checkout
 * @param {ReadonlyMap<string, string>} [known]
 * @returns {{ files: number, faults: string[] }}
 */
export function checkSources(root, known = KNOWN){
    const faults = [];
    const met = new Set();
    const paths = sourcesUnder(root);
    for (const path of paths)
    {
        const wide = wideCharacter(readFileSync(path, 'utf8'));
        if (wide === null)
        {
            continue;
        }
        const file = relative(root, path).split(sep).join('/');
        met.add(file);
        if (!known.has(file))
        {
            faults.push(`${file}:${wide.line}: ${wide.code} makes V8 keep the file at two bytes`
                + ' a character: ASCII in a comment, an escape in data');
        }
    }
    for (const file of known.keys())
    {
        if (!met.has(file))
        {
            faults.push(`${file}: listed in KNOWN and no longer wide: take it out`);
        }
    }
    if (paths.length === 0)
    {
        faults.push('no source file found');
    }
    return { files: paths.length, faults };
}

if (isMain(import.meta.url))
{
    const { files, faults } = checkSources(REPO_ROOT);
    for (const fault of faults)
    {
        console.error(`check-source-characters: ${fault}`);
    }
    console.log(`check-source-characters: ${files} source files, ${KNOWN.size} known to hold`
        + ' a character above U+00FF');
    process.exitCode = faults.length > 0 ? 1 : 0;
}
