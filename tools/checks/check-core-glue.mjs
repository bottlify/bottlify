#!/usr/bin/env node
/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How much JavaScript is left about each drawing core in Rust? It decides at every draw what the
 * core is to decide (`roadmap/gpu-calls.md`), so it may only shrink: one line more than the number
 * kept is an error. Counted are the lines with code on them, no comment and no blank one, of the
 * core's own folder that its player reaches by static imports.
 *
 *     node tools/checks/check-core-glue.mjs [--write]
 *
 * `--write` takes the numbers down to what there is, and never up.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tokenizer } from 'acorn';
import { REPO_ROOT, isMain } from '../lib/common.mjs';
import { closure } from './loaded-source.mjs';

const GRAPHICS = resolve(REPO_ROOT, 'modules/core/src/layers/graphics');
const BASELINE = fileURLToPath(new URL('./core-glue-baseline.json', import.meta.url));
/** Each core's folder, by the modules that play with it. */
const CORES = Object.freeze({ 'd3d9-core': ['remote/plays-d3d9-rust.js'],
    // No player reaches its drawing yet.
    'd3d10-core': ['remote/plays-d3d10-rust.js', 'd3d10-core/drawing.mjs'],
    // The table under them: until a player reaches it, its own file does.
    'gpu-core': ['gpu-core/player.mjs'],
    'opengl-core': ['remote/plays-opengl-rust.js'] });

/** The lines of a module that have code on them. @param {string} source */
export function codeLines(source){
    const lines = new Set();
    for (const { loc } of tokenizer(source, { ecmaVersion: 'latest', sourceType: 'module',
        locations: true, allowHashBang: true }))
    {
        for (let line = loc?.start.line ?? 0; line <= (loc?.end.line ?? -1); line++)
        {
            lines.add(line);
        }
    }
    return lines.size;
}

/**
 * Each core's number as it may be written, no higher than it was, and the cores past theirs.
 *
 * @param {Record<string, number>} now @param {Record<string, number>} allowed
 */
export function compare(now, allowed){
    /** @type {string[]} */
    const said = [];
    /** @type {Record<string, number>} */
    const kept = {};
    for (const [core, lines] of Object.entries(now))
    {
        const most = allowed[core] ?? 0;
        kept[core] = Math.min(lines, most);
        if (lines === 0)
        {
            said.push(`${core}: no line reached, so nothing is held`);
        }
        else if (lines > most)
        {
            said.push(`${core}: ${lines} lines, ${most} allowed`);
        }
    }
    return { said, kept };
}

if (isMain(import.meta.url))
{
    /** @type {Record<string, number>} */
    const allowed = JSON.parse(readFileSync(BASELINE, 'utf8'));
    const now = Object.fromEntries(Object.entries(CORES).map(([core, players])=>[core,
        closure(players.map(player=>resolve(GRAPHICS, player)))
            .filter(({ path })=>relative(GRAPHICS, path).replaceAll('\\', '/').startsWith(`${core}/`))
            .reduce((sum, { path })=>sum + codeLines(readFileSync(path, 'utf8')), 0)]));
    const { said, kept } = compare(now, allowed);
    if (said.length > 0)
    {
        console.error('check-core-glue: JavaScript about a core in Rust may only shrink; decide it'
            + ` in the core:\n  ${said.join('\n  ')}`);
        process.exit(1);
    }
    const write = process.argv.includes('--write');
    if (write)
    {
        writeFileSync(BASELINE, `${JSON.stringify(kept, null, 1)}\n`);
    }
    const fewer = Object.entries(kept).some(([core, lines])=>lines < allowed[core]);
    console.log(`check-core-glue: lines of code in JavaScript: ${Object.entries(now)
        .map(([core, lines])=>`${core} ${lines}`).join(', ')}${
        write ? ', written' : fewer ? '; fewer than kept, take it down with --write' : ''}`);
}
