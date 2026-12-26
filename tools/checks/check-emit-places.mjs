#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a place in the tables or the state page that an emitter writes as a number. A place is
 * named once, in cork's `runtime/layout.js` or what it names: from there it is in the layout's key
 * (`PLACES`), and `build-emit-rust.mjs` makes `places.rs` of it. A number written in an emitter is
 * in neither: the place moves, and code made before reads the old one.
 *
 * Found are an access's address with a number added or for an offset, in both emitters, and a
 * constant of the Rust's with the name and the value of one in `places.rs`. An x87 value's bytes in
 * memory (`IMAGES`) are the processor's own layout, not ours.
 *
 *     node tools/checks/check-emit-places.mjs
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';

const CORK = resolve(fileURLToPath(new URL('../../modules/cork/src', import.meta.url)));

/** An x87 value's or a quadword's halves: what a pattern of an access meets that is no place. */
const IMAGES = [
    // The ten bytes of an f80 at an address handed over, and of a packed BCD.
    /b\.localGet\([01]\)(?:\.\w+\([^)]*\))*\.(?:load|store)At\('\w+', [789]\)/,
    // A register's integer, in the eight bytes past its double.
    /layout\.x87 \+ k \* 16 \+ 8\)/,
];

/** An address's number: `loadAt('i32', 4)`, `storeAt('i32', at + 4)`. */
const SCRIPT = /(?:loadAt|storeAt|loadV128At|storeV128At)\((?:\(\)|[^()])*?(?:, *|\+ *)([1-9]\d*)\)/g;
/** The same in the Rust: `.at(LOAD, 4)`, `.at(LOAD, at + 4)`, `load_state(LOAD, x + 4)`. */
const RUST = new RegExp('(?:\\.at|load_state|store_state|load_ranged|at_state|record_word|count_up)'
    + '\\((?:\\(\\)|[^()])*?(?:, *|\\+ *)([1-9]\\d*)[,)]', 'g');
const CONSTANT = /\bconst ([A-Z][A-Z0-9_]*): \w+ = (0x[0-9a-f_]+|\d[\d_]*)(?:u32 as i32)?;/g;

/** @param {string} text */
const numberOf = text=>Number(text.replaceAll('_', '')) | 0;

/**
 * What a source writes by hand.
 *
 * @param {string} name @param {string} source
 * @param {Map<string, Set<number>>} [places]  the Rust's names and the values each has
 * @returns {string[]}
 */
export function written(name, source, places = undefined){
    /** @type {string[]} */
    const found = [];
    source.split('\n').forEach((line, at)=>{
        if (/^\s*(?:\/\/|\*|\/\*)/.test(line))
        {
            return;
        }
        const code = line.trim();
        if (!IMAGES.some(image=>image.test(code)) && code.match(places ? RUST : SCRIPT) !== null)
        {
            found.push(`${name}:${at + 1}: a place by its number: ${code}`);
        }
        for (const [, one, value] of places ? code.matchAll(CONSTANT) : [])
        {
            if (places?.get(one)?.has(numberOf(value)))
            {
                found.push(`${name}:${at + 1}: ${one} is in places.rs: ${code}`);
            }
        }
    });
    return found;
}

/** The names of `places.rs`, each with the values it has. @param {string} source */
export function placesIn(source){
    /** @type {Map<string, Set<number>>} */
    const out = new Map();
    for (const [, name, value] of source.matchAll(/pub const (\w+): \w+ = (-?\d+);/g))
    {
        out.set(name, (out.get(name) ?? new Set()).add(Number(value) | 0));
    }
    return out;
}

if (isMain(import.meta.url))
{
    const rust = join(CORK, 'emit-rust'), script = join(CORK, 'emit');
    const places = placesIn(readFileSync(join(rust, 'places.rs'), 'utf8'));
    const sources = readdirSync(script).filter(name=>/\.js$/.test(name)
        && !/\.i?test\.js$/.test(name));
    const files = readdirSync(rust).filter(name=>/\.rs$/.test(name)
        && !['places.rs', 'tables.rs'].includes(name));
    const found = [...sources.flatMap(name=>
        written(`emit/${name}`, readFileSync(join(script, name), 'utf8'))),
    ...files.flatMap(name=>
        written(`emit-rust/${name}`, readFileSync(join(rust, name), 'utf8'), places))];
    if (places.size < 80 || sources.length < 20 || files.length < 30)
    {
        throw new Error(`check-emit-places: ${places.size} places, ${sources.length} and ${
            files.length} sources: not read`);
    }
    if (found.length > 0)
    {
        console.error('check-emit-places: a place is named in runtime/layout.js or state-places.js'
            + ' and generated for the Rust (build-emit-rust.mjs):');
        found.forEach(one=>console.error(`  ${one}`));
        process.exitCode = 1;
    }
    else
    {
        console.log(`check-emit-places: ${places.size} names, none written by hand in ${
            sources.length + files.length} sources`);
    }
}
