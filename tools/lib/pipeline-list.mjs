/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The list of pipelines beside a bottle (`graphics.pipelines`), to a page and back in base64.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const NAME = 'pipelines';

/** The bottle's list, undefined where it has none. @param {string} directory */
export function readList(directory){
    const path = join(directory, NAME);
    return existsSync(path) ? readFileSync(path).toString('base64') : undefined;
}

/**
 * Puts a run's list beside its bottle. A list that is not written is a line to read, and never
 * the end of the report it comes with.
 *
 * @param {string} directory @param {string | null | undefined} list
 * @returns {string}  what became of it
 */
export function writeList(directory, list){
    const path = join(directory, NAME);
    if (!list)
    {
        return 'pipelines: none to list, the run had no graphics worker or device';
    }
    try
    {
        // Whole or not at all: the one there is made of more runs than this.
        writeFileSync(`${path}.new`, Buffer.from(list, 'base64'));
        renameSync(`${path}.new`, path);
        return `pipelines: ${path}`;
    }
    catch (e){
        return `pipelines: NOT WRITTEN to ${path}: ${/** @type {Error} */ (e).message}`;
    }
}
