/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The shader compiler's version: a digest of its files, which the compiles kept on the disk are
 * keyed by, so that nobody has to remember to raise one. Its files are all that
 * `compile-cache.js` imports, itself among them.
 *
 *   node scripts/build-compiler-version.mjs   writes src/layers/win32/d3dx9/compiler-version.js
 *
 * The module is committed, as the guest's compiled code is; `npm run build` writes it again, and
 * `compiler-version.test.js` fails when it is stale.
 */

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const FOLDER = join(ROOT, 'src/layers/win32/d3dx9');
export const TARGET = join(FOLDER, 'compiler-version.js');

/** @returns {Promise<string[]>} the compiler's files, by their path under the module */
export async function compilerFiles(){
    const { metafile } = await build({ entryPoints: [join(FOLDER, 'compile-cache.js')],
        absWorkingDir: ROOT, bundle: true, write: false, metafile: true, format: 'esm',
        platform: 'browser', external: ['node:*'], logLevel: 'error' });
    const target = relative(ROOT, TARGET).replaceAll('\\', '/');
    return Object.keys(metafile.inputs).filter(file=>file !== target).sort();
}

/**
 * @param {string[]} files
 * @param {(file: string) => Promise<string>} [read]
 * @returns {Promise<string>} the module's text
 */
export async function versionModule(files, read = file=>readFile(join(ROOT, file), 'utf8')){
    const hash = createHash('sha256');
    for (const file of files)
    {
        // A checkout may end its lines either way.
        hash.update(`${file}\0${(await read(file)).replaceAll('\r\n', '\n')}\0`);
    }
    return `/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// Written by \`npm run build\` (scripts/build-compiler-version.mjs), not by hand: a digest of
// the shader compiler's files. A unit test fails when it is stale.

export const COMPILER = '${hash.digest('hex').slice(0, 32)}';
`;
}

/** @returns {Promise<boolean>} whether it was stale, and is written */
export async function buildCompilerVersion(){
    const text = await versionModule(await compilerFiles());
    if (await readFile(TARGET, 'utf8').catch(()=>'') === text)
    {
        return false;
    }
    await writeFile(TARGET, text);
    return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
{
    console.log(`${relative(process.cwd(), TARGET)}: ${
        await buildCompilerVersion() ? 'written' : 'as it was'}`);
}
