/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails where a word of ours could lie in a doorbell's place. All `doorbellBytes()` of it are
 * Cellar's, whichever it uses today: an executors' bell kept its leave to go on in the third word,
 * a later Cellar wrote there, and a slice of 100 instructions ran 30 001.
 *
 * A doorbell is opened over what `createDoorbell` answered in the same call. A file that opens one
 * over a place it was told lays every view of that place past `doorbellBytes()`; one whose words
 * have names (`NAMED`) has them all past it. Not seen: a word another file writes into the place.
 *
 *     node tools/checks/check-doorbell-places.mjs
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { doorbellBytes } from '@bottlify/cellar';
import { isMain } from '../lib/common.mjs';

const MODULES = fileURLToPath(new URL('../../modules/', import.meta.url));

/** The words of the executors' bell, which the process and each executor's worker open. */
async function executorsBell(){
    const { Bell } = await import(
        '../../modules/core/src/layers/cpu/internal/executor-channel.js');
    return Object.fromEntries(Object.entries(Bell).filter(([name])=>name !== 'RUNG'));
}

/** The words of ours beside a doorbell, by the file that opens it: their indices in its place,
 * the bell's own left out. @type {Record<string, () => Promise<Record<string, number>>>} */
const NAMED = {
    'core/src/layers/cpu/internal/executor.js': executorsBell,
    'core/src/layers/cpu/internal/executor.worker.js': executorsBell,
};
/** Who opens another's doorbell and lays nothing beside it. @type {Record<string, string>} */
const OTHERS = {
    'cork/src/runtime/translator.worker.js': 'the bell of the process\'s own link',
};

/** A module's text without its comments. @param {string} text */
const bare = text=>text.replace(/\/\*[^]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');

/**
 * What is wrong with how a file opens doorbells.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function wrongPlaces(text){
    const code = bare(text);
    const told = [...code.matchAll(/\bopenDoorbell\(([^]{0,80})/g)]
        .filter(([, given])=>!/^\s*createDoorbell\(/.test(given));
    if (told.length === 0)
    {
        return [];
    }
    const views = [...code.matchAll(/new \w+Array\(\s*\w*[bB]uffer\w*\s*,([^;]*)/g)];
    return views.length === 0 ? ['opens a doorbell over a place it was told, its words not seen']
        : views.filter(([, at])=>!/^[^,]*\bdoorbellBytes\(\)/.test(at))
            .map(([view])=>`${view.split('\n')[0]}: a word in the doorbell's own place`);
}

/** @param {Record<string, number>} own  indices of words @returns {string[]} */
export const wrongWords = own=>Object.entries(own)
    .filter(([, word])=>word * 4 < doorbellBytes())
    .map(([name, word])=>`${name} is word ${word} of a doorbell's place`);

/** @returns {Promise<number>} the exit code */
export async function main(){
    const problems = [];
    /** @type {string[]} */
    const opening = [];
    for (const module of ['core/src', 'cork/src'])
    {
        const names = readdirSync(join(MODULES, module), { recursive: true, encoding: 'utf8' });
        for (const name of names)
        {
            const file = `${module}/${name.replaceAll('\\', '/')}`;
            if (!file.endsWith('.js') || /\.(test|itest|fixture)\.js$/.test(file))
            {
                continue;
            }
            const text = readFileSync(join(MODULES, file), 'utf8');
            if (!/\bopenDoorbell\(/.test(bare(text)))
            {
                continue;
            }
            opening.push(file);
            const wrong = file in OTHERS ? []
                : file in NAMED ? wrongWords(await NAMED[file]()) : wrongPlaces(text);
            problems.push(...wrong.map(one=>`${file}: ${one}`));
        }
    }
    problems.push(...[...Object.keys(NAMED), ...Object.keys(OTHERS)]
        .filter(file=>!opening.includes(file)).map(file=>`${file}: listed, and opens none`));
    for (const problem of problems)
    {
        console.error(`check-doorbell-places: ${problem}`);
    }
    if (problems.length === 0)
    {
        console.log(`check-doorbell-places: ${opening.length} files open a doorbell, no word of`
            + ' ours in its place');
    }
    return problems.length === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    process.exitCode = await main();
}
