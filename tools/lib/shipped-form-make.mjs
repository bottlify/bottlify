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
import { KEPT, isShipped, keptAt } from './shipped-form.mjs';
import { shippedScript } from './shipped-script.mjs';

mkdirSync(KEPT, { recursive: true });
const roots = new Set(process.argv.slice(2).map(path=>path.replace(/^(.*?\/src)\/.*$/, '$1')));
for (const root of roots)
{
    for (const name of globSync('**/*.js', { cwd: root }))
    {
        const path = join(root, name);
        if (!isShipped(pathToFileURL(path).href))
        {
            continue;
        }
        const code = readFileSync(path, 'utf8');
        const file = keptAt(code, path);
        if (!existsSync(file))
        {
            // Whole at once: several processes may write the same.
            const partial = `${file}.${process.pid}`;
            writeFileSync(partial, shippedScript(path, code));
            renameSync(partial, file);
        }
    }
}
