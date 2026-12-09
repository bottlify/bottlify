/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a FinalizationRegistry made at a module's top level in core or cork.
 *
 * A module lives as long as the process, and a registry holds what it is given
 * until its object is collected: a thread's held registers and a texture's held
 * bytes, each a release over the run's cache, kept every run's memory alive past
 * its dispose (31.8 GB of 28.5 committed in memory64.itest.js). A registry
 * belongs to what it serves - a run's holder (`Held.until`), a process.
 *
 *     node tools/checks/check-module-registries.mjs [dir...]
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DIRS = process.argv.length > 2 ? process.argv.slice(2).map(dir=>resolve(dir))
    : ['core', 'cork'].map(name=>join(ROOT, 'modules', name, 'src'));
/** Registries made inside a function today: fewer seen means the scan read nothing. */
const FLOOR = 4;

/** @param {string} directory @returns {string[]} */
const sources = directory=>readdirSync(directory).flatMap(name=>{
    const path = join(directory, name);
    return statSync(path).isDirectory() ? sources(path)
        : name.endsWith('.js') && !name.endsWith('.test.js') && !name.endsWith('.itest.js')
            ? [path] : [];
});

/** @type {string[]} */
const top = [];
let inside = 0;
for (const path of DIRS.flatMap(sources))
{
    readFileSync(path, 'utf8').split('\n').forEach((line, index)=>{
        if (line.includes('new FinalizationRegistry('))
        {
            if (/^\S/.test(line))
            {
                top.push(`${relative(ROOT, path)}:${index + 1}`);
            }
            else
            {
                inside++;
            }
        }
    });
}
if (top.length > 0)
{
    console.error('a FinalizationRegistry at a module\'s top level holds what it is given for the'
        + ' process\'s life; make it where what it serves is made:');
    top.forEach(site=>console.error(`  ${site}`));
    process.exit(1);
}
if (inside < FLOOR)
{
    console.error(`check-module-registries: ${inside} registries seen, fewer than ${FLOOR}:`
        + ' the scan read nothing');
    process.exit(1);
}
console.log(`check-module-registries: ${inside} registries, none at a module's top level`);
