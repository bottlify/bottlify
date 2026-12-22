/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails where a buffer's whole length goes through a shift or `| 0`: a memory of 4 GiB, a
 * process's in one run (`flatSpace`), has a length of 2 ** 32, which is 0 at 32 bits, and
 * the words made by it are none. A view's length, a part of one, is not looked at.
 *
 *     node tools/checks/check-buffer-words.mjs
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

/** A buffer, a batch in one or a memory by its name, its length then cut to 32 bits. */
const CUT = /\b(?:\w*[bB]uffer|batch|memory)\.byteLength\s*(?:>>>?|\|)\s*\d/;

/** The lines of `code` that cut a buffer's length, from 1. @param {string} code */
export const cutsIn = code=>code.split('\n').flatMap((line, i)=>(CUT.test(line) ? [i + 1] : []));

/** @returns {string[]}  each place, `file:line` */
export function bufferCuts(){
    return ['core', 'cork'].flatMap(name=>{
        const from = join(ROOT, 'modules', name, 'src');
        return readdirSync(from, { recursive: true, encoding: 'utf8' })
            .filter(file=>/\.js$/.test(file) && !/\.(?:i?test|fixture)\.js$/.test(file))
            .flatMap(file=>cutsIn(readFileSync(join(from, file), 'utf8'))
                .map(line=>`modules/${name}/src/${file}:${line}`));
    });
}

if (isMain(import.meta.url))
{
    const found = bufferCuts();
    if (found.length > 0)
    {
        console.error(`A buffer's length cut to 32 bits, 0 for a memory of 4 GiB: divide it.\n  ${
            found.join('\n  ')}`);
        process.exitCode = 1;
    }
    else
    {
        console.log('check-buffer-words: no buffer\'s length is cut to 32 bits');
    }
}
