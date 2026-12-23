/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { isMain } from '../lib/common.mjs';
import { wideCharacter } from './check-source-characters.mjs';

// One character outside Latin-1 can double the storage for a whole script in WebKit.
// esbuild leaves such characters in regular expressions.
/** @param {string} dist */
export function checkBundles(dist){
    const files = readdirSync(dist, { recursive: true, withFileTypes: true })
        .filter(file=>file.isFile() && file.name.endsWith('.js'));
    if (files.length === 0)
    {
        throw new Error('No JavaScript bundles found. Run npm run build first.');
    }
    const faults = [];
    for (const file of files)
    {
        const path = join(file.parentPath, file.name);
        const wide = wideCharacter(readFileSync(path, 'utf8'));
        if (wide)
        {
            faults.push(`${relative(dist, path)} at offset ${wide.index} contains ${wide.code}`);
        }
    }
    if (faults.length > 0)
    {
        throw new Error(faults.join('\n'));
    }
    return files.length;
}

if (isMain(import.meta.url))
{
    const count = checkBundles(join(import.meta.dirname, '../../modules/core/dist'));
    console.log(`check-bundle-characters: all ${count} JavaScript bundles fit in Latin-1`);
}
