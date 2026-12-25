/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// Core lists its source files individually. An unlisted import breaks the installed package.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkBundles } from './check-bundle-characters.mjs';

const CORE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'modules', 'core');
const manifest = JSON.parse(readFileSync(join(CORE, 'package.json'), 'utf8'));
const listed = new Set(manifest.files.filter((/** @type {string} */ file)=>file.endsWith('.js')));
/** @type {Map<string, string>} */
const missing = new Map();
const seen = new Set();
/** A static import or re-export of a relative path, at the start of a line. */
const IMPORT = /^\s*(?:import|export)\s[^;]*?from\s*['"](\.[^'"]+)['"]/gm;

/** @param {string} file */
const walk = file=>{
    if (seen.has(file) || !existsSync(join(CORE, file)))
    {
        return;
    }
    seen.add(file);
    for (const [, target] of readFileSync(join(CORE, file), 'utf8').matchAll(IMPORT))
    {
        const resolved = posix.normalize(posix.join(posix.dirname(file), target));
        if (!listed.has(resolved) && !missing.has(resolved))
        {
            missing.set(resolved, file);
        }
        walk(resolved);
    }
};
// What a consumer imports by name is where it starts, listed or not.
for (const target of Object.values(manifest.exports))
{
    const file = String(target).replace(/^\.\//, '');
    if (file.startsWith('src/') && !listed.has(file))
    {
        missing.set(file, 'the package\'s "exports"');
    }
    walk(file);
}
for (const file of listed)
{
    walk(file);
}
if (missing.size > 0)
{
    for (const [file, by] of missing)
    {
        console.error(`check-package-files: ${file} is named by ${by} and not in`
            + ' modules/core/package.json "files"');
    }
    process.exit(1);
}
console.log(`check-package-files: the ${listed.size} files the package lists`
    + ' import only each other');

// CI checks the source before building. The tools test checks a fresh build too.
const dist = join(CORE, 'dist');
if (existsSync(dist))
{
    console.log(`check-package-files: ${checkBundles(dist)} JavaScript bundles fit in Latin-1`);
}
