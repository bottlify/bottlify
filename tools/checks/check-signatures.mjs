#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Counts what is left of the calls declared by a count of bytes, and of the patches that stand
 * in for a declared type, and lets each number only fall:
 *
 *   - `unsigned`: exports a program calls whose spec has no `sig`, nor a C++ name that states one,
 *     by library. The bridge knows
 *     nothing of their arguments but the bytes, so a 64-bit caller's pointer past 4 GiB arrives
 *     cut to a dword. An export several libraries publish is counted in each.
 *   - `untyped`: exports whose `sig` names a type `system/signature.js` has no kind for.
 *   - `variadics`: exports whose signature ends in `...` that `msvcrt/cdecl.js`'s `variadic` did
 *     not make: one that slices its arguments by hand has half of a 64-bit caller's double.
 *     Those left take none of what is passed there.
 *   - `patches`: places where a handler makes an address or a dword of its own parameter again
 *     (`wholeAddress(p)`, `p >>> 0`, `p | 0`, `p === -1`, ...), which its type decides once at
 *     the boundary.
 *   - `traps`: traps that hand on to an export's handler and do not say its declaration
 *     (`bareTrapsOf`), by file: an argument that crosses there is not made by its type. None is
 *     allowed.
 *
 * The exports are read of win32 and the layers above it as the bridge is handed them, so one
 * made by a helper or an alias counts as any other. COM methods are check-method-signatures.mjs's.
 *
 *     node tools/checks/check-signatures.mjs [--write] [--list [library]]
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT, isMain } from '../lib/common.mjs';
import { bareTrapsOf, handlersOf, sourceOf } from './handler-parameters.mjs';
import { parametersOf, partsOf, resultKindOf, signatureIn } from '../../modules/core/src/system/signature.js';
import { VARIADIC } from '../../modules/core/src/layers/win32/msvcrt/cdecl.js';
import { layerAt } from './check-wide-addresses.mjs';

const LAYERS = join(REPO_ROOT, 'modules/core/src/layers');
const BASELINE = new URL('./signatures-baseline.json', import.meta.url);

/**
 * The types of a signature that have no kind, each as it is written.
 *
 * @param {string} sig @returns {string[]}
 */
export function untypedOf(sig){
    const { result, params } = partsOf(sig);
    return [...resultKindOf(result) === null ? [result] : [],
        ...parametersOf(params).filter(one=>one.kind === null).map(one=>one.written)];
}

/**
 * The exports a program calls that say too little, by the library that publishes each.
 *
 * @param {Record<string, Record<string, any> | undefined>} libraries
 * @returns {{ unsigned: Record<string, string[]>, untyped: Record<string, string[]>,
 *     variadics: Record<string, string[]> }}
 */
export function exportsOf(libraries){
    /** @type {{ unsigned: Record<string, string[]>, untyped: Record<string, string[]>,
     *     variadics: Record<string, string[]> }} */
    const found = { unsigned: {}, untyped: {}, variadics: {} };
    for (const [library, specs] of Object.entries(libraries))
    {
        for (const [name, spec] of Object.entries(specs ?? {}))
        {
            if (!spec || spec.data !== undefined)
            {
                continue;
            }
            const sig = signatureIn(spec, { name, thiscall: spec.convention === 'thiscall' });
            if (sig === undefined)
            {
                (found.unsigned[library] ??= []).push(name);
            }
            else if (untypedOf(sig).length > 0)
            {
                (found.untyped[library] ??= []).push(`${name} (${untypedOf(sig).join('; ')})`);
            }
            if (/\.\.\.\s*\)\s*$/.test(sig ?? '') && !spec[VARIADIC])
            {
                (found.variadics[library] ??= []).push(name);
            }
        }
    }
    return found;
}

/**
 * The patches of every handler of the layers, by patch, and the bare traps, by file.
 *
 * @returns {{ patches: Record<string, string[]>, traps: Record<string, string[]> }}
 */
export function sitesOfLayers(){
    /** @type {Record<string, string[]>} */
    const found = {};
    /** @type {Record<string, string[]>} */
    const traps = {};
    for (const entry of readdirSync(LAYERS, { recursive: true, withFileTypes: true }))
    {
        if (!entry.isFile() || !/\.js$/.test(entry.name)
            || /\.(?:test|itest|fixture|x86|x64|calls)\.js$/.test(entry.name))
        {
            continue;
        }
        const path = join(entry.parentPath, entry.name);
        const source = sourceOf(path, readFileSync(path, 'utf8'));
        for (const { sites } of handlersOf(source))
        {
            for (const { patch, node } of sites)
            {
                const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
                (found[patch] ??= []).push(`${path.slice(REPO_ROOT.length + 1)}:${line + 1} ${
                    node.getText(source).slice(0, 60)}`);
            }
        }
        for (const trap of bareTrapsOf(source))
        {
            const file = path.slice(REPO_ROOT.length + 1);
            const { line } = source.getLineAndCharacterOfPosition(trap.getStart(source));
            (traps[file] ??= []).push(`${file}:${line + 1}`);
        }
    }
    return { patches: found, traps };
}

/** @typedef {Record<string, Record<string, number>>} Counts */

/** @param {Record<string, Record<string, string[]>>} found @returns {Counts} */
const countsOf = found=>Object.fromEntries(Object.entries(found).map(([kind, by])=>[kind,
    Object.fromEntries(Object.keys(by).sort().map(key=>[key, by[key].length]))]));

/** How many names there are, one several libraries publish once. @param {Record<string, string[]>} by */
const total = by=>new Set(Object.values(by).flat()).size;

/**
 * A line for each count that is not its baseline's: one that rose, and one that fell and is
 * not written down yet.
 *
 * @param {Counts} counts @param {Counts} baseline
 */
export function compare(counts, baseline){
    return ['unsigned', 'untyped', 'variadics', 'patches', 'traps'].flatMap(kind=>{
        const [now, was] = [counts[kind] ?? {}, baseline[kind] ?? {}];
        return [...new Set([...Object.keys(now), ...Object.keys(was)])].sort().flatMap(key=>{
            const [count, allowed] = [now[key] ?? 0, was[key] ?? 0];
            return count > allowed ? [`${kind} ${key}: ${count}, ${allowed} allowed`]
                : count < allowed ? [`${kind} ${key}: ${count}, the baseline says ${allowed}`
                    + ' - lower it (--write)'] : [];
        });
    });
}

if (isMain(import.meta.url))
{
    const layer = await layerAt(0x00100000);
    const libraries = { ...layer.libraries,
        ...await layer.above('graphics/module.js', 'graphicsModule'),
        ...await layer.above('audio/module.js', 'audioModule'),
        ...await layer.above('input/module.js', 'inputModule') };
    /** @type {Record<string, Record<string, string[]>>} */
    let found;
    try
    {
        found = { ...exportsOf(libraries), ...sitesOfLayers() };
    }
    finally
    {
        await layer.dispose();
    }
    const counts = countsOf(found);
    const listed = process.argv.indexOf('--list');
    if (listed > 0)
    {
        const only = process.argv[listed + 1];
        for (const [kind, by] of Object.entries(found))
        {
            Object.entries(by).filter(([key])=>!only || only.startsWith('--') || key === only)
                .forEach(([key, names])=>console.log(`${kind} ${key} (${names.length}):\n  ${
                    names.join('\n  ')}`));
        }
    }
    /** @type {Counts} */
    const baseline = JSON.parse(readFileSync(BASELINE, 'utf8'));
    if (process.argv.includes('--write'))
    {
        for (const [kind, by] of Object.entries(baseline))
        {
            baseline[kind] = Object.fromEntries(Object.entries(by)
                .map(([key, was])=>/** @type {[string, number]} */ (
                    [key, Math.min(was, counts[kind]?.[key] ?? 0)]))
                .filter(([, count])=>count !== 0));
        }
        writeFileSync(BASELINE, `${JSON.stringify(baseline, null, 4)}\n`);
    }
    const summary = `${total(found.unsigned)} exports without a signature, ${
        total(found.untyped)} with a type of no kind, ${
        total(found.variadics)} variadic by hand, ${total(found.patches)
    } patches of width on a parameter, ${total(found.traps)
    } traps without their export's declaration`;
    const wrong = compare(counts, baseline);
    if (wrong.length > 0)
    {
        console.error(`check-signatures: ${summary}; these are not the baseline's:\n  ${
            wrong.join('\n  ')}`);
        process.exit(1);
    }
    console.log(`check-signatures: ${summary}, as the baseline; none more`);
}
