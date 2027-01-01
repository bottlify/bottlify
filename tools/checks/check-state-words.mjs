/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One word of the Rust OpenGL context's state has one owner. Its modules take words by name
 * (`const ATTACHED: usize = ONLY + 1;`), each from the end of another's, and nothing in Rust says
 * that two took the same: the attachments of a pass once lay over the scissor boxes, and each box
 * a program set ended the pass. Here each name's words are its first and those it is indexed by
 * with a number (`s[ATTACHED + 4]`, `s[ATTACHED..ATTACHED + 4]`), and two names of one word fail,
 * but where one is written as the other's word (`INDEX = EDGE + 3`): a part of it, and a place
 * counted from a name's first word is not held against the words that name goes on to.
 *
 *     node tools/checks/check-state-words.mjs
 *
 * A word reached by a variable alone (`s[BOXES + 4 * i]`) is not seen past the name's first.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';
import { FAR } from '../../modules/core/src/layers/graphics/opengl-core/live/far.mjs';

const LIVE = fileURLToPath(new URL(
    '../../modules/core/src/layers/graphics/opengl-core/live/', import.meta.url));
/** A place, or the same in a type of its own (`const LABELS: Store = Store(LOG.0 + 3);`). */
const CONST = /\bconst ([A-Z][A-Z_0-9]*): (?:usize\s*=\s*|([A-Z]\w*) = \2)([^;]+);/g;
/** A table of so many, whose count a place may be made by (`UNBOUND.len()`). */
const COUNTED = /\b(?:const|static) ([A-Z][A-Z_0-9]*): \[[^;\]]+; ([^\]]+)\]/g;
/** A place written as another's word. */
const STEP = /^((?:[a-z_]+::)*[A-Z][A-Z_0-9]*)(?: \+ .*)?$/;
const NAME = /(?:[a-z_]+::)*[A-Z][A-Z_0-9]*\b(?:\.len(?=\(\)))?/g;

/** @typedef {{ name: string, from: number, to: number, within: string[] }} Owned  the names it is
 * a step from */

/** A module written within another's file (`mod eval { ... }`). */
const WITHIN = /^(?:pub(?:\([a-z]+\))? )?mod ([a-z_]+) \{\n([\s\S]*?)^\}/gm;

/** Each module's name and its code, its comments out. @param {Record<string, string>} files */
const modulesOf = files=>Object.entries(files).flatMap(([name, text])=>{
    const code = text.replace(/\/\/[^\n]*/g, '');
    return [[name, code.replace(WITHIN, '')],
        ...[...code.matchAll(WITHIN)].map(([, inner, body])=>[inner, body])];
});

/**
 * The words each name of the state is seen to own, and how many names there were to see.
 *
 * @param {Record<string, string>} files  each module's text by its name
 * @returns {Owned[]}
 */
export function wordsOwned(files){
    const modules = modulesOf(files);
    /** @type {Map<string, { module: string, said: string }>} */
    const consts = new Map();
    /** @type {Map<string, string[]>} */
    const places = new Map();
    for (const [module, text] of modules)
    {
        for (const [, name, , said] of text.matchAll(CONST))
        {
            consts.set(`${module}::${name}`, { module, said: said.trim().replace(/\.0\b/g, '')
                .replace(/^\((.*)\)$/, '$1') });
            places.set(name, [...places.get(name) ?? [], module]);
        }
        for (const [, name, said] of text.matchAll(COUNTED))
        {
            consts.set(`${module}::${name}.len`, { module, said });
            places.set(`${name}.len`, [...places.get(`${name}.len`) ?? [], module]);
        }
    }
    /** The constant a name is in a module: its own, the one it says, or the one there is.
     * @param {string} name @param {string} module */
    const meant = (name, module)=>{
        const parts = name.split('::');
        const short = /** @type {string} */ (parts.pop());
        const of = parts.at(-1);
        const own = `${of && !/^(super|crate|self)$/.test(of) ? of : module}::${short}`;
        const all = places.get(short) ?? [];
        return consts.has(own) ? own : consts.has(`renderer::${short}`) ? `renderer::${short}`
            : all.length === 1 ? `${all[0]}::${short}` : null;
    };
    /** @type {Map<string, number>} */
    const known = new Map();
    /** @param {string} key @returns {number} NaN where it is not a sum of what is known */
    const value = key=>{
        if (!known.has(key))
        {
            known.set(key, NaN);
            const { module, said } = /** @type {{ module: string, said: string }} */ (
                consts.get(key));
            const sum = said.replace(NAME, name=>{
                const other = meant(name, module);
                return other ? String(value(other)) : 'NaN';
            }).replace(/(\d)_(?=\d)/g, '$1').replace(/\bas usize\b/g, '').replace(/\(\)/g, '');
            known.set(key, /^[\d\s()+*/<-]*$/.test(sum) ? Math.floor(Function(
                `return ${sum.replace(/(\d+)\s*\/\s*(\d+)/g, 'Math.floor($1/$2)')}`)()) : NaN);
        }
        return /** @type {number} */ (known.get(key));
    };
    /** The names a name's place is counted from, the nearest first. @param {string} key @returns {string[]} */
    const within = key=>{
        const { module, said } = /** @type {{ module: string, said: string }} */ (consts.get(key));
        const base = STEP.exec(said)?.[1];
        const from = base ? meant(base, module) : null;
        return from && from !== key ? [from, ...within(from)] : [];
    };
    /** @type {Map<string, Owned>} */
    const owned = new Map();
    for (const [module, text] of modules)
    {
        for (const [, name, more, end] of text.matchAll(
            /\bs\[((?:[a-z_]+::)*[A-Z][A-Z_0-9]*)(?: ?\+ ?(\d+)(?= ?\]))?(?: ?\.\. ?\1 ?\+ ?(\d+) ?\])?/g))
        {
            const key = meant(name, module);
            const from = key ? value(key) : NaN;
            if (!key)
            {
                continue; // Of a function's own, or of a table that is not the state.
            }
            if (Number.isNaN(from))
            {
                throw new Error(`check-state-words: the place of ${key} is not read`);
            }
            const one = owned.get(key) ?? { name: key, from, to: from + 1, within: within(key) };
            one.to = Math.max(one.to, from + Number(more ?? 0) + 1, from + Number(end ?? 1));
            owned.set(key, one);
        }
    }
    // A word handed to a function by its name alone: one a step from a word is a word too.
    for (let before = -1; before !== owned.size;)
    {
        before = owned.size;
        for (const key of consts.keys())
        {
            const from = value(key);
            if (!owned.has(key) && within(key).some(name=>owned.has(name))
                && !/(::|_)(END|WORDS)$/.test(key) && !Number.isNaN(from))
            {
                owned.set(key, { name: key, from, to: from + 1, within: within(key) });
            }
        }
    }
    return [...owned.values()].sort((a, b)=>a.from - b.from || a.to - b.to);
}

/** Two owners of a word, each pair said. @param {Owned[]} owned @returns {string[]} */
export function shared(owned){
    const wrong = [];
    for (const [k, one] of owned.entries())
    {
        for (const other of owned.slice(k + 1))
        {
            if (other.from >= one.to)
            {
                break;
            }
            if (other.within.includes(one.name) || one.within.includes(other.name))
            {
                continue;
            }
            wrong.push(`${one.name} (${one.from} to ${one.to - 1}) and ${other.name} (${
                other.from} to ${other.to - 1})`);
        }
    }
    return wrong;
}

if (isMain(import.meta.url))
{
    const files = Object.fromEntries(readdirSync(LIVE).filter(name=>name.endsWith('.rs'))
        .map(name=>[name.slice(0, -3), readFileSync(join(LIVE, name), 'utf8')]));
    // As the build gives it (`build-opengl-live.mjs`).
    files.renderer += `\nconst FAR: usize = ${FAR};\n`;
    const owned = wordsOwned(files);
    const wrong = shared(owned);
    console.log(`check-state-words: ${owned.length} names of the OpenGL context's state`);
    wrong.forEach(line=>console.log(`  ${line}`));
    if (owned.length < 100)
    {
        throw new Error('check-state-words: the names of the state were not found');
    }
    process.exitCode = wrong.length > 0 ? 1 : 0;
}
