/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The numbers of Cellar's layouts a module of ours in Rust has written down - a word of a space, a
 * bit of a frame's state - held to Cellar's own. Each names the file of Cellar's and the constant
 * it is, on its line:
 *
 *     const TABLE: u32 = 1; // Cellar: rust/src/space.rs TABLE
 *
 * A source that speaks of Cellar and names none of its numbers is refused: a number nobody holds
 * to anything went stale with a version and read another word.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from './common.mjs';

/** A file of the Cellar installed, or null. @param {string} file */
export const cellarFile = file=>{
    const path = join(REPO_ROOT, 'node_modules/@bottlify/cellar', file);
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
};

const MARK = /^\s*(?:pub )?const (\w+): \w+ = (.+?);\s*\/\/ Cellar: (\S+) (\w+)$/gm;
/** What an expression may be made of once its names are numbers. */
const SUM = /^[\d\s()|&^<>*+/~x-]+$/;

/**
 * What the constant `name` of a source in Rust or JavaScript comes to, null where there is none or
 * it is no sum of numbers.
 *
 * @param {string} text @param {string} name @returns {number | null}
 */
export function constantOf(text, name){
    const said = new RegExp(`^\\s*(?:pub |export )?const ${name}(?:: \\w+)? = ([^;]+);`, 'm')
        .exec(text);
    return said === null ? null : sumOf(said[1], text);
}

/** @param {string} sum @param {string} text  where its names are @returns {number | null} */
function sumOf(sum, text){
    const plain = sum.replace(/0x[\da-f_]+|\d[\d_]*(?:\.0)?|[A-Za-z]\w*/gi, one=>(/^\d/.test(one)
        ? String(Number(one.replaceAll('_', ''))) : String(constantOf(text, one))));
    return SUM.test(plain) ? Number(new Function(`return ${plain};`)()) : null;
}

/**
 * What is wrong with the numbers of Cellar's in `source`; `counted` is how many it holds.
 *
 * @param {string} source @param {(file: string) => string | null} cellar  a file of Cellar's
 * @returns {{ problems: string[], counted: number }}
 */
export function cellarNumbers(source, cellar){
    const problems = [];
    let counted = 0;
    for (const [, name, sum, file, theirs] of source.matchAll(MARK))
    {
        counted++;
        const ours = sumOf(sum, source);
        const its = constantOf(cellar(file) ?? '', theirs);
        if (ours === null || its === null)
        {
            problems.push(`${name}: ${its === null ? `Cellar's ${file} has no number ${theirs}`
                : `${sum} is no number`}`);
        }
        else if (ours !== its)
        {
            problems.push(`${name} is ${ours}, and ${theirs} of Cellar's ${file} is ${its}`);
        }
    }
    const unread = source.split('\n').filter(line=>/\/\/ Cellar: /.test(line)).length - counted;
    if (unread > 0)
    {
        problems.push(`${unread} marks of Cellar's numbers are not on a line of their constant`);
    }
    if (counted === 0 && /\bCellar\b/.test(source))
    {
        problems.push('speaks of Cellar and names no number of its: mark each,'
            + ' `// Cellar: FILE NAME`');
    }
    return { problems, counted };
}
