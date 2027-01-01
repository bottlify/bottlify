/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails where a place the Rust answers is taken as it comes. An export that answers a `Place` of
 * the run's memory gives a memory32's as a signed number, below zero past 2 GiB: a run of 4 GiB
 * gave back -16515072 as it ended, and no range was placed there. Such an answer goes through
 * `placeFrom` (`cork/src/runtime/entries-rust.js`), which reads it unsigned.
 *
 *     node tools/checks/check-unsigned-places.mjs
 *
 * What it cannot see: a place a module writes into words, which a `Uint32Array` reads.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, isMain } from '../lib/common.mjs';

const NOT_SHIPPED = /\.(?:i?test|fixture|bytes)\.js$/;

/** The exports of a Rust source that answer a place. @param {string} text @returns {string[]} */
export const placesAnswered = text=>[...text.matchAll(
    /extern "C" fn (\w+)\s*\([^{;]*?\)\s*->\s*Place\b/gs)].map(([, name])=>name);

/**
 * The lines of a source that take one of `names` as it comes.
 *
 * @param {string} text @param {string[]} names
 * @returns {{ line: number, name: string }[]}
 */
export const takenSigned = (text, names)=>(names.length === 0 ? []
    : [...text.matchAll(new RegExp(`(placeFrom\\(\\s*)?\\b[\\w$]+\\??\\.(${
        names.join('|')})\\s*\\(`, 'g'))].filter(([, read])=>read === undefined)
        .map(({ index, 2: name })=>({ line: text.slice(0, index).split('\n').length, name })));

if (isMain(import.meta.url))
{
    const files = (/** @type {string} */ pattern)=>execFileSync('git', ['ls-files', pattern],
        { cwd: REPO_ROOT, maxBuffer: 2 ** 26 }).toString().trim().split('\n');
    const read = (/** @type {string} */ name)=>readFileSync(join(REPO_ROOT, name), 'utf8');
    const names = [...new Set(files('modules/*.rs').flatMap(name=>placesAnswered(read(name))))];
    if (names.length === 0)
    {
        throw new Error('check-unsigned-places: not measured, no export answers a place');
    }
    const found = files('modules/*.js').filter(name=>!NOT_SHIPPED.test(name)).flatMap(name=>
        takenSigned(read(name), names).map(one=>`  ${name}:${one.line}: ${one.name}`));
    if (found.length > 0)
    {
        console.error(`check-unsigned-places: a place past 2 GiB comes below zero, read it by`
            + ` placeFrom:\n${found.join('\n')}`);
        process.exit(1);
    }
    console.log(`check-unsigned-places: ${names.length} exports answer a place, read unsigned`);
}
