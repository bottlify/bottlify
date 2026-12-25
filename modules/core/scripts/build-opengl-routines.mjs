#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The machine code of OpenGL's calls that write a command into the ring (`routines/command.js`
 * over `opengl/commands.js`), laid out once here and not in every process: nothing in it hangs
 * on the process but its last jump, which the placing fills in.
 *
 *   node scripts/build-opengl-routines.mjs   writes src/layers/graphics/seam/opengl-routines.js
 *
 * The module is committed; `npm run build` writes it again, and `opengl-routines.test.js`
 * fails when it is stale.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { GL_COMMANDS } from '../src/layers/graphics/opengl/commands.js';
import { commandCode } from '../src/layers/graphics/seam/routines/command.js';
import { toBase64 } from '../src/system/base64.js';
import { isMain } from '../../../tools/lib/common.mjs';

const TARGET = new URL('../src/layers/graphics/seam/opengl-routines.js', import.meta.url);
/** Characters of base64 a line. */
const LINE = 88;

/** @returns {[string, Uint8Array][]} each call's routine, its last jump still to be filled in */
export const openglRoutines = ()=>Object.entries(GL_COMMANDS.COMMANDS).map(([name, shape])=>
    [name, commandCode(0, 0, { ...shape, slot: GL_COMMANDS.commandSlot(name), thread: true })]);

/** The module's text. */
export function routinesModule(){
    const routines = openglRoutines();
    const text = toBase64(new Uint8Array(Buffer.concat(routines.map(([, code])=>code))));
    const lines = text.match(new RegExp(`.{1,${LINE}}`, 'g')) ?? [];
    return `/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// Written by \`npm run build\` (scripts/build-opengl-routines.mjs), not by hand: the i386 of the
// calls routines/command.js makes for opengl/commands.js. A unit test fails when it is stale.

/** Each call and its routine's bytes, in the order they lie in \`CODE\`. */
export const LENGTHS = /** @type {const} */ ({
${routines.map(([name, code])=>`    ${name}: ${code.length},`).join('\n')}
});

/** The routines, one after another, as base64. */
export const CODE = [
${lines.map(line=>`    '${line}',`).join('\n')}
].join('');
`;
}

/** @returns {Promise<boolean>} whether it was stale */
export async function buildOpenglRoutines(){
    const text = routinesModule();
    const stale = (await readFile(TARGET, 'utf8').catch(()=>'')).replaceAll('\r\n', '\n') !== text;
    if (stale)
    {
        await writeFile(TARGET, text);
    }
    return stale;
}

if (isMain(import.meta.url))
{
    console.log(`opengl routines: ${await buildOpenglRoutines() ? 'written' : 'up to date'}`
        + ` (${fileURLToPath(TARGET)})`);
}
