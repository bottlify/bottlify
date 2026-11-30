/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether two states of the code declare every export of the win32 layer the
 * same: which exports there are, and for each what the bridge reads of its
 * call - `argBytes`, `quadwords`, `floats`, `structs`, `addresses`, `sizes`,
 * `returns`, its convention.
 *
 * A refactor of how a function is declared (a signature written once, a table
 * of address arguments taken away) changes no behaviour exactly when the two
 * snapshots are equal. `snapshot` writes one of the tree it is run in, as the
 * 64-bit layer of `check-wide-addresses.mjs` builds it; `diff` compares two,
 * name by name. Run it in a copy of the old tree to take the old one:
 *
 *     node tools/checks/diff-declarations.mjs snapshot <file.json>
 *     node tools/checks/diff-declarations.mjs diff <old.json> <new.json> [--limit N]
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { isMain } from '../lib/common.mjs';
import { shapeOf } from '../../modules/core/src/system/signature.js';
import { layerAt } from './check-wide-addresses.mjs';

/** The fields of a call, in the order a difference is told. */
const FIELDS = ['argBytes', 'convention', 'quadwords', 'floats', 'structs', 'addresses', 'sizes',
    'returns'];

/**
 * What the bridge reads of each export, by `library!name`.
 *
 * @returns {Promise<Record<string, Record<string, unknown> | null>>}
 */
export async function snapshot(){
    const layer = await layerAt(0x00100000);
    /** @type {Record<string, Record<string, unknown> | null>} */
    const found = {};
    try
    {
        for (const [library, exports] of Object.entries(layer.libraries))
        {
            for (const [name, spec] of Object.entries(exports ?? {}))
            {
                const key = `${library}!${name}`;
                if (!spec || typeof spec !== 'object')
                {
                    found[key] = null;
                    continue;
                }
                const declared = /** @type {Record<string, unknown>} */ (shapeOf(
                    /** @type {any} */ (spec), { thiscall: spec.convention === 'thiscall', name }));
                /** @type {Record<string, unknown>} */
                const entry = {};
                for (const field of FIELDS)
                {
                    const value = field === 'convention' ? spec.convention : declared[field];
                    const empty = Array.isArray(value) ? value.length === 0
                        : value !== null && typeof value === 'object'
                            && Object.keys(value).length === 0;
                    if (value !== undefined && !empty)
                    {
                        entry[field] = value;
                    }
                }
                // What else a spec is, so that a kind of export changed is told too.
                entry.kind = ['handler', 'guest', 'long', 'code', 'data', 'invoke']
                    .filter(part=>spec[part] !== undefined).join('+') || 'other';
                found[key] = entry;
            }
        }
    }
    finally
    {
        await layer.dispose();
    }
    return found;
}

/**
 * Where two snapshots differ.
 *
 * @param {Record<string, any>} before @param {Record<string, any>} after
 * @returns {{ missing: string[], added: string[], changed: { name: string, field: string,
 *     before: unknown, after: unknown }[] }}
 */
export function differences(before, after){
    const missing = Object.keys(before).filter(name=>!(name in after));
    const added = Object.keys(after).filter(name=>!(name in before));
    /** @type {{ name: string, field: string, before: unknown, after: unknown }[]} */
    const changed = [];
    for (const [name, was] of Object.entries(before))
    {
        const now = after[name];
        if (!(name in after) || was === null || now === null)
        {
            continue;
        }
        for (const field of [...FIELDS, 'kind'])
        {
            if (JSON.stringify(was[field]) !== JSON.stringify(now[field]))
            {
                changed.push({ name, field, before: was[field], after: now[field] });
            }
        }
    }
    return { missing, added, changed };
}

if (isMain(import.meta.url))
{
    const [mode, first, second, ...rest] = process.argv.slice(2);
    if (mode === 'snapshot' && first)
    {
        const found = await snapshot();
        writeFileSync(first, JSON.stringify(found));
        console.log(`declarations: ${Object.keys(found).length} exports written`);
    }
    else if (mode === 'diff' && first && second)
    {
        const limit = Number(rest[rest.indexOf('--limit') + 1]) || 40;
        const { missing, added, changed } = differences(
            JSON.parse(readFileSync(first, 'utf8')), JSON.parse(readFileSync(second, 'utf8')));
        console.log(`declarations: ${missing.length} exports missing, ${added.length} added,`
            + ` ${changed.length} fields differ`);
        for (const name of missing.slice(0, limit))
        {
            console.log(`  missing ${name}`);
        }
        for (const name of added.slice(0, limit))
        {
            console.log(`  added ${name}`);
        }
        for (const one of changed.slice(0, limit))
        {
            console.log(`  ${one.name} ${one.field}: ${JSON.stringify(one.before)} -> `
                + `${JSON.stringify(one.after)}`);
        }
        process.exitCode = missing.length + added.length + changed.length > 0 ? 1 : 0;
    }
    else
    {
        console.log('usage: diff-declarations.mjs snapshot <file> | diff <old> <new> [--limit N]');
        process.exitCode = 2;
    }
}
