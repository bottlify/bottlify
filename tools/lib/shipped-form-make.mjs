/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Writes the shipped form (`shipped-form.mjs`) of the module named and of every other of its
 * package that has none yet: a run needs hundreds, and each start of this costs a second.
 *
 *     node tools/lib/shipped-form-make.mjs FILE.js...
 */

import { existsSync, globSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { transform } from 'esbuild';
import { handlersByNumber } from '../../modules/core/scripts/handler-arguments.mjs';
import { KEPT, isShipped, keptAt } from './shipped-form.mjs';

mkdirSync(KEPT, { recursive: true });
const roots = new Set(process.argv.slice(2).map(path=>path.replace(/^(.*?\/src)\/.*$/, '$1')));
await Promise.all([...roots].flatMap(root=>globSync('**/*.js', { cwd: root })
    .map(async name=>{
        const path = join(root, name);
        if (!isShipped(pathToFileURL(path).href))
        {
            return;
        }
        const code = readFileSync(path, 'utf8');
        const file = keptAt(code, path);
        if (existsSync(file))
        {
            return;
        }
        // As `build.mjs` has it, but for the names, and one file each.
        const { code: made, map } = await transform(handlersByNumber(code, path), {
            format: 'esm', target: 'es2022', supported: { 'import-attributes': true },
            minifySyntax: true, sourcemap: 'external', sourcefile: path,
            define: { 'import.meta.BOTTLIFY_DIAGNOSTICS': 'false',
                'import.meta.env.BOTTLIFY_CORK': 'undefined' } });
        // Whole at once: several processes may write the same.
        const partial = `${file}.${process.pid}`;
        writeFileSync(partial, JSON.stringify({ code: made, map }));
        renameSync(partial, file);
    })));
