/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Writes what the public headers say of each COM interface the engine names: its methods in
 * vtable order, and how each argument is passed. These are facts of the ABI, which a table of ours
 * either has or crashes its caller; `win32/common/com-declared.fixture.js` holds every table the
 * sweeps publish to them. Read from a directory of Wine's `include` files (`.idl` and `.h`), kept
 * locally:
 *
 *     node tools/generators/com-interfaces.mjs <include directory> [--check]
 *
 * `--check` writes nothing and fails where the file is not what the headers give.
 */

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';
import { passing } from '../../modules/core/src/layers/win32/common/com-declared.fixture.js';

const OUT = new URL('../../modules/core/src/layers/win32/common/com-interfaces.fixture.json',
    import.meta.url);

/** @typedef {{ name: string, base: string | null, iid: string | null, methods: string[] }} Found */

/** @param {string} text  comments, quoted C and preprocessor lines out of it */
const bare = text=>text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '')
    .replace(/cpp_quote\("(?:[^"\\]|\\.)*"\)/g, '').replace(/^\s*#.*(?:\\\n.*)*$/gm, '');

/** An interface of an .idl with its GUID, its base where it has one, up to its brace. */
const IDL_INTERFACE = new RegExp([/\[[^\]]*uuid\s*\(\s*"?([0-9A-Fa-f-]{36})"?\s*\)[^\]]*\]/,
    /\s*interface\s+(\w+)\s*(?::\s*(\w+)\s*)?\{/].map(part=>part.source).join(''), 'g');
/** An interface of a .h: its base, its GUID where the macro has it, its methods. */
const HEADER_INTERFACE = new RegExp([/DECLARE_INTERFACE(?:_IID)?_\(\s*(\w+)\s*,\s*(\w+)\s*/,
    /(?:,\s*"([0-9A-Fa-f-]{36})"\s*)?\)\s*\{([\s\S]*?)\n\};/].map(part=>part.source).join(''), 'g');
/** An attribute list in its brackets, where a statement or a parameter starts: `x[]` is none. */
const ATTRIBUTES = /(^|[(,])\s*(?:\[(?:[^\][]|\[[^\]]*\])*\]\s*)+/g;
/** @param {string} text @returns {string} the attributes out of it */
const plain = text=>text.replace(ATTRIBUTES, '$1 ');

/**
 * The interfaces of an .idl.
 *
 * @param {string} text @returns {Found[]}
 */
export function fromIdl(text){
    const code = bare(text);
    /** @type {Found[]} */
    const found = [];
    for (const match of code.matchAll(IDL_INTERFACE))
    {
        const from = match.index + match[0].length;
        let to = from;
        for (let depth = 1; depth > 0; to++)
        {
            depth += code[to] === '{' ? 1 : code[to] === '}' ? -1 : 0;
        }
        // What is declared among the methods: types, constants, imports.
        const body = code.slice(from, to - 1)
            .replace(/\btypedef\b[^;{]*(?:\{[^}]*\})?[^;]*;/g, '')
            .replace(/\b(?:enum|struct|union)\s+\w*\s*\{[^}]*\}[^;]*;/g, '')
            .replace(/\bconst\s+[^;(]*=[^;]*;/g, '');
        const methods = [];
        for (const statement of body.split(';'))
        {
            const head = /^\s*((?:\[(?:[^\][]|\[[^\]]*\])*\]\s*)*)/.exec(statement);
            const attributes = head?.[1] ?? '';
            const rest = plain(statement).trim();
            const method = /([\w*\s]+?[\s*])(\w+)\s*\(([\s\S]*)\)\s*$/.exec(rest);
            if (!method || /\bcall_as\b/.test(attributes))
            {
                continue;
            }
            const prefix = /\bpropget\b/.test(attributes) ? 'get_'
                : /\bpropputref\b/.test(attributes) ? 'putref_'
                    : /\bpropput\b/.test(attributes) ? 'put_' : '';
            methods.push(`${prefix}${method[2]}:${passing(method[3])}`);
        }
        found.push({ name: match[2], base: match[3] ?? null, iid: match[1].toUpperCase(),
            methods });
    }
    return found;
}

/**
 * The interfaces of a .h written with DECLARE_INTERFACE_, and the GUIDs it defines.
 *
 * @param {string} text @returns {{ found: Found[], guids: Map<string, string> }}
 */
export function fromHeader(text){
    const code = bare(text);
    /** @type {Map<string, string>} */
    const guids = new Map();
    for (const [, name, list] of code.matchAll(/DEFINE_GUID\(\s*IID_(\w+)\s*,([^)]*)\)/g))
    {
        const parts = list.split(',').map(part=>parseInt(part, 16));
        const hex = (/** @type {number} */ value, /** @type {number} */ width)=>
            value.toString(16).toUpperCase().padStart(width, '0');
        guids.set(name, `${hex(parts[0], 8)}-${hex(parts[1], 4)}-${hex(parts[2], 4)}-${
            parts.slice(3, 5).map(part=>hex(part, 2)).join('')}-${
            parts.slice(5).map(part=>hex(part, 2)).join('')}`);
    }
    const found = [...code.matchAll(HEADER_INTERFACE)].map(([, name, base, iid, body])=>({
        name, base, iid: iid?.toUpperCase() ?? null,
        methods: [...body.matchAll(
            /STDMETHOD_?\((?:([^,()]+),\s*)?(\w+)\)\s*\(\s*THIS(?:_\s*([\s\S]*?))?\)\s*PURE/g)]
            .map(([, , method, params])=>`${method}:${passing(params ?? '')}`),
    }));
    return { found, guids };
}

/**
 * Every interface of a directory by its IID: its name, and its methods with its bases' first.
 *
 * @param {string} directory
 * @returns {Record<string, { name: string, methods: string[] }>}  as each header has it
 */
export function interfacesOf(directory){
    /** @type {Map<string, Found>} */
    const byName = new Map();
    /** @type {Found[]} */
    const all = [];
    /** @type {Map<string, string>} */
    const guids = new Map();
    for (const file of readdirSync(directory).sort())
    {
        const text = readFileSync(join(directory, file), 'utf8');
        const read = file.endsWith('.idl') ? { found: fromIdl(text), guids: new Map() }
            : fromHeader(text);
        read.guids.forEach((iid, name)=>guids.set(name, iid));
        all.push(...read.found);
        read.found.filter(one=>!byName.has(one.name)).forEach(one=>byName.set(one.name, one));
    }
    /** @param {Found} one @returns {string[] | null} null where a base is not in the directory */
    const whole = one=>{
        if (one.base === null)
        {
            return one.name === 'IUnknown' ? [] : null;
        }
        const base = one.base === 'IUnknown' ? [] : byName.get(one.base);
        const first = Array.isArray(base) ? base : base ? whole(base) : null;
        // A C header lists its bases' methods again, IUnknown's among them.
        const own = one.methods.filter(method=>!/^(QueryInterface|AddRef|Release):/.test(method));
        return first && first.every((method, at)=>own[at]?.split(':')[0] === method.split(':')[0])
            && own.length > 0 && first.length > 0 ? own : first && [...first, ...own];
    };
    /** @type {Record<string, { name: string, methods: string[] }>} */
    const interfaces = {};
    for (const one of all)
    {
        const iid = one.iid ?? guids.get(one.name);
        const methods = whole(one);
        if (iid && methods)
        {
            // Two headers may part: IKsPropertySet has Get first in dsound.h, Set in strmif's.
            const known = interfaces[`{${iid}}`] ??= { name: one.name, methods: [] };
            known.methods = [...new Set([...known.methods, methods.join(' ')])];
        }
    }
    return Object.fromEntries(Object.entries(interfaces).sort(([a], [b])=>(a < b ? -1 : 1)));
}

/** Every GUID written in the engine's source. */
function namedHere(){
    const root = fileURLToPath(new URL('../../modules/core/src/', import.meta.url));
    const files = readdirSync(root, { recursive: true, encoding: 'utf8' })
        .filter(name=>/\.js$/.test(name) && !/\.(?:x86|x64|calls)\.js$/.test(name));
    return new Set(files.flatMap(name=>readFileSync(join(root, name), 'utf8')
        .match(/\{[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}\}/g) ?? [])
        .map(guid=>guid.toUpperCase()));
}

if (isMain(import.meta.url))
{
    const directory = process.argv[2];
    if (!directory)
    {
        console.error('usage: node tools/generators/com-interfaces.mjs <include directory>'
            + ' [--check]');
        process.exit(2);
    }
    const named = namedHere();
    const interfaces = Object.fromEntries(Object.entries(interfacesOf(directory))
        .filter(([iid])=>named.has(iid)));
    const text = `{\n${Object.entries(interfaces).map(([iid, one])=>
        `"${iid}": ${JSON.stringify(one)}`).join(',\n')}\n}\n`;
    if (process.argv.includes('--check'))
    {
        const same = readFileSync(OUT, 'utf8') === text;
        console.log(same ? 'com-interfaces.fixture.json is what the headers give'
            : 'com-interfaces.fixture.json is not what the headers give');
        process.exit(same ? 0 : 1);
    }
    writeFileSync(OUT, text);
    console.log(`${Object.keys(interfaces).length} interfaces written`);
}
