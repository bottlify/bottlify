/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Compiles every `@guestCode` function under src/ into the module beside its
 * source: `inguest.js` into `inguest.x86.js`, and, for the modules `LONG`
 * names, into the x86-64 of `inguest.x64.js` too. `inguest.calls.js` declares
 * them for the engine, which loads the one width a process runs
 * (`src/system/guest-code.js`).
 *
 *   node scripts/build-guest-code.mjs           writes each module
 *   node scripts/build-guest-code.mjs --check   fails when one is not what
 *                                               its source compiles to
 *
 * The compiled modules are committed: the source tree runs as it is, with no
 * build, and the compiler's parser is a development dependency the running
 * product never loads. `npm run build` writes them again, and a unit test
 * beside each fails when one is stale.
 */

import { readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMain } from '../../../tools/lib/common.mjs';
import { compileModule } from './guest-code/compile.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SRC = join(ROOT, 'src');

/** @typedef {import('./guest-code/compile.mjs').CompiledFunction} CompiledFunction */
/** @typedef {{ source: string, target: string, text: string,
 *     functions: CompiledFunction[],
 *     refused?: Record<string, string> }} GuestModule */

/** A `@guestCode` tag at the start of a line of a comment. */
const TAG = /^\s*\*?\s*@guestCode\b/m;

/**
 * The modules a 64-bit process takes x86-64 code from, by their path under
 * src/, and the functions of each it does not with why: a function whose
 * memory holds a pointer is laid out for 32 bits in its source, and is its
 * handler's trap at 64 bits, as everything the compiler refuses there is.
 * A module not named here -- a structure of 32-bit pointers, a `va_list` of
 * 4-byte slots, a double passed as two words -- has no x86-64 at all.
 *
 * @type {ReadonlyMap<string, Readonly<Record<string, string>>>}
 */
export const LONG = new Map([
    ['layers/win32/msvcrt/inguest.js', {}],
    ['layers/win32/msvcrt/inguest-math.js', {}],
    ['layers/win32/msvcrt/inguest-print.js', {}],
    ['layers/graphics/seam/inguest.js', {}],
    ['layers/graphics/seam/d3d10-inguest.js', {}],
    ['layers/graphics/seam/gl-inguest.js', {}],
    ['layers/graphics/glu/inguest.js', {}],
    ['layers/win32/msvcrt/inguest-string.js', {}],
    ['layers/win32/msvcrt/inguest-rtti.js', {}],
    ['layers/win32/msvcrt/inguest-int64.js', {}],
    ['layers/win32/msvcrt/inguest-scan.js', {}],
    ['layers/win32/msvcrt/inguest-threads.js', {}],
    ['layers/win32/msvcrt/inguest-files.js', {}],
    ['layers/win32/msvcrt/inguest-bits.js', {}],
    ['layers/win32/msvcrt/inguest-words.js', {}],
    ['layers/win32/msvcrt/inguest-streams.js', {}],
    ['layers/win32/kernel32/inguest.js', {}],
    ['layers/win32/kernel32/sync-guest.js', {}],
    ['layers/win32/kernel32/file-guest.js', {}],
    ['layers/win32/kernel32/port-guest.js', {}],
    ['layers/win32/kernel32/long-blocks-guest.js', {}],
    ['layers/win32/user32/inguest.js', {}],
    ['layers/win32/user32/inguest-rects.js', {}],
    ['layers/audio/dsound/inguest.js', {}],
    ['layers/input/dinput/inguest.js', {}],
    ['layers/win32/d3dx9/constants-setters.js', {}],
    ['layers/win32/d3dx9/effect-setters.js', {}],
    ['layers/win32/d3dx9/effect-commit.js', {}],
    ['layers/win32/d3dx9/inguest.js', {}],
    ['layers/win32/d3dx9/inguest-matrix.js', {}],
    ['layers/win32/d3dx9/inguest-vector.js', {}],
    ['layers/win32/d3dx9/inguest-quaternion.js', {}],
    ['layers/win32/msvcrt/inguest-float.js', {}],
]);

/** @param {string} dir @param {string[]} [found] @returns {Promise<string[]>} */
async function sources(dir, found = []){
    for (const entry of await readdir(dir, { withFileTypes: true }))
    {
        const path = join(dir, entry.name);
        if (entry.isDirectory())
        {
            await sources(path, found);
        }
        else if (/\.m?js$/.test(entry.name)
            && !/\.(test|itest|x86|x64|calls)\.m?js$/.test(entry.name))
        {
            found.push(path);
        }
    }
    return found;
}

/**
 * Each source with `@guestCode` functions, and the module its x86 goes in --
 * and, for one `LONG` names, the module its x86-64 goes in -- and the one that
 * declares them.
 *
 * @param {string} [root]  Where to look; src/ by default.
 * @returns {Promise<GuestModule[]>}
 */
export async function compileGuestCode(root = SRC){
    /** @type {GuestModule[]} */
    const out = [];
    for (const source of (await sources(root)).sort())
    {
        const text = await readFile(source, 'utf8');
        if (!TAG.test(text))
        {
            continue;
        }
        const values = await import(pathToFileURL(source).href);
        const file = relative(ROOT, source);
        const functions = compileModule(text, { file, values });
        if (functions.length === 0)
        {
            continue;
        }
        out.push({
            source,
            target: source.replace(/\.m?js$/, '.x86.js'),
            functions, text: render(basename(source), functions),
        });
        const leftOut = LONG.get(relative(SRC, source).split(sep).join('/'));
        /** @param {CompiledFunction[]} long */
        const declared = long=>out.push({ source, functions: [],
            target: source.replace(/\.m?js$/, '.calls.js'), text: declare(source, functions, long) });
        if (leftOut === undefined)
        {
            declared([]);
            continue;
        }
        /** @type {Record<string, string>} */
        const refused = {};
        const long = compileModule(text, { file, values, bits: 64, refuse: leftOut,
            // The reason without its place, which moves as the source does.
            onRefused: (name, reason)=>{
                refused[name] = reason.replace(/^[^:]*:\d+:\d+: /, '')
                    .replace(new RegExp(`^${name}: `), '');
            } });
        out.push({
            source,
            target: source.replace(/\.m?js$/, '.x64.js'),
            functions: long, refused, text: render(basename(source), long, refused),
        });
        declared(long);
    }
    return out;
}

/** @param {readonly string[]} list */
const quote = list=>`[${list.map(item=>`'${item}'`).join(', ')}]`;
/**
 * A field of names, on its line or wrapped within a hundred columns, as
 * the lint holds the file to.
 *
 * @param {string} label @param {readonly string[]} list
 */
const field = (label, list)=>{
    const one = `        ${label}: ${quote(list)},`;
    if (one.length <= 100)
    {
        return [one];
    }
    const wrapped = [`        ${label}: [`];
    let line = '           ';
    for (const item of list)
    {
        const next = `${line} '${item}',`;
        if (next.length > 100)
        {
            wrapped.push(line);
            line = `            '${item}',`;
        }
        else
        {
            line = next;
        }
    }
    return [...wrapped, line, '        ],'];
};

/** How every module written here opens. */
const LICENSE = ['/*', ' * Copyright © 2026 Bottlify Project',
    ' * Licensed under the Mozilla Public License, version 2.0', ' * See LICENSE for details',
    ' */', ''];

/** A C prototype, broken after a comma where it is wider than a line. @param {string} sig */
const prototype = sig=>{
    /** @type {string[]} */
    const lines = [];
    let line = '        sig: \'';
    for (const word of sig.split(/(?<=, )/))
    {
        if (line.length + word.length > 98)
        {
            lines.push(`${line}'`);
            line = '            + \'';
        }
        line += word;
    }
    return [...lines, `${line}',`];
};

/** What a function takes and answers, the same at both widths. @param {CompiledFunction} fn */
const signature = fn=>[
    `        convention: '${fn.convention}',`,
    ...fn.sig === undefined ? [] : prototype(fn.sig),
    ...field('params', fn.params),
    `        returns: '${fn.returns}',`,
    ...field('uses', fn.uses),
];

/**
 * The module the engine takes the functions from: their signatures, and the
 * `import()` of each width's code.
 *
 * @param {string} source
 * @param {CompiledFunction[]} functions
 * @param {CompiledFunction[]} long
 */
export function declare(source, functions, long){
    const from = basename(source);
    const wide = new Set(long.map(fn=>fn.name));
    const system = relative(dirname(source), join(SRC, 'system', 'guest-code.js'));
    const name = from.replace(/\.m?js$/, '');
    return [
        ...LICENSE,
        `// ${from}'s @guestCode functions as the engine reaches them, each width's code`,
        '// loaded when a process of that width is made. Written by `npm run build`',
        '// (scripts/build-guest-code.mjs), not edited by hand: a unit test compares.',
        '',
        `import { declareGuestCode } from '${system.split(sep).join('/')}';`,
        '',
        'const FUNCTIONS = /** @type {const} */ ({',
        ...functions.flatMap(fn=>[`    ${fn.name}: {`, ...signature(fn),
            `        wide: ${wide.has(fn.name)},`, '    },']),
        '});',
        '',
        `export const COMPILED = declareGuestCode('${relative(SRC, source).split(sep).join('/')}',`
            + ' FUNCTIONS, {',
        `    32: ()=>import('./${name}.x86.js'),`,
        `    64: ${long.length > 0 ? `()=>import('./${name}.x64.js')`
            : 'async()=>({ COMPILED: {} })'},`,
        '});',
        '',
    ].join('\n');
}

/**
 * The table a width's code is published in, including the reasons for any
 * missing x86-64 functions: what is the width's own, the signatures being the
 * declaring module's. In source the code is inline and inspectable.
 * The bundle imports the same bytes from the compiler through esbuild.
 *
 * @param {string} from
 * @param {CompiledFunction[]} functions
 * @param {Record<string, string>} [refused]  Given for x86-64 code.
 * @param {boolean} [binary]  Emit imports handled by binaryGuestCode.
 */
export function render(from, functions, refused, binary = false){
    const lines = [
        ...LICENSE,
        ...refused === undefined ? [
            `// The i386 of ${from}'s @guestCode functions, as \`npm run build\``,
            '// (scripts/build-guest-code.mjs) compiles them. Not edited by hand: a unit',
            '// test compiles the source again and fails when this differs.',
        ] : [
            `// The x86-64 of ${from}'s @guestCode functions, for a 64-bit process, as`,
            '// `npm run build` (scripts/build-guest-code.mjs) compiles them under the x64',
            '// convention. Not edited by hand: a unit test compiles the source again and',
            '// fails when this differs.',
        ],
        '',
        ...binary ? functions.map((_, i)=>`import code${i} from 'guest-code:${i}';`) : [],
        'export const COMPILED = /** @type {const} */ ({',
    ];
    for (const [index, fn] of functions.entries())
    {
        lines.push(`    ${fn.name}: {`);
        if (fn.host !== undefined)
        {
            lines.push(`        host: ${fn.host},`);
        }
        if (fn.faults !== undefined)
        {
            lines.push(`        faults: [${fn.faults.map(({ from: first, to, at, args, heard })=>
                `{ from: ${first}, to: ${to}, at: ${at}, args: ${args}, heard: '${heard}' }`)
                .join(', ')}],`);
        }
        if (fn.leaf !== undefined)
        {
            lines.push(`        leaf: ${fn.leaf},`);
        }
        if (fn.tables !== undefined)
        {
            const entries = Object.entries(fn.tables).map(([name, at])=>
                `${name}: ${Array.isArray(at) ? `[${at.join(', ')}]` : at}`);
            const one = `        tables: { ${entries.join(', ')} },`;
            const wrapped = entries.map(entry=>`            ${entry},`);
            lines.push(...one.length <= 100 ? [one]
                : ['        tables: {', ...wrapped, '        },']);
        }
        if (binary)
        {
            lines.push(`        code: code${index},`, '    },');
            continue;
        }
        lines.push('        code: Uint8Array.of(');
        for (let at = 0; at < fn.code.length; at += 12)
        {
            const row = [...fn.code.subarray(at, at + 12)]
                .map(byte=>`0x${byte.toString(16).padStart(2, '0')}`);
            lines.push(`            ${row.join(', ')},`);
        }
        lines.push('        ),');
        lines.push('    },');
    }
    lines.push('});', '');
    if (refused !== undefined)
    {
        lines.push('/** The functions with no x86-64 code, their handlers\' traps at 64 bits, and why. */',
            'export const REFUSED = /** @type {const} */ ({');
        for (const [name, reason] of Object.entries(refused))
        {
            // Within a hundred columns: the words in pieces of up to eighty,
            // each after the first carrying the space before it.
            /** @type {string[]} */
            const pieces = [];
            let piece = '';
            for (const word of reason.split(' '))
            {
                const longer = piece === '' ? word : `${piece} ${word}`;
                if (longer.length > 80 && piece.trim() !== '')
                {
                    pieces.push(piece);
                    piece = ` ${word}`;
                }
                else
                {
                    piece = longer;
                }
            }
            pieces.push(piece);
            const quoted = (/** @type {string} */ text)=>
                `'${text.replace(/\\/g, '\\\\').replace(/'/g, '\\\'')}'`;
            lines.push(`    ${name}:`);
            pieces.forEach((text, i)=>lines.push(`        ${i === 0 ? '' : '+ '}${quoted(text)}`
                + `${i === pieces.length - 1 ? ',' : ''}`));
        }
        lines.push('});', '');
    }
    return lines.join('\n');
}

/**
 * Shipping each byte as a JS number makes a process parse half a million
 * arguments before it starts. The binary loader decodes each function into
 * its original Uint8Array once at module load. Functions keep separate buffers
 * and zero byte offsets. Both builds read the same immutable compiler output.
 *
 * @param {GuestModule[]} modules @returns {import('esbuild').Plugin}
 */
export function binaryGuestCode(modules){
    const generated = new Map(modules.map(entry=>[entry.target, entry]));
    return {
        name: 'guest-code',
        setup(build){
            build.onLoad({ filter: /\.x(64|86)\.js$/, namespace: 'file' }, ({ path })=>{
                const entry = generated.get(path);
                if (entry)
                {
                    return { contents: render(basename(entry.source), entry.functions,
                        entry.refused, true) };
                }
            });
            build.onResolve({ filter: /^guest-code:[0-9]+$/ }, ({ importer, path })=>{
                const index = Number(path.slice('guest-code:'.length));
                const fn = generated.get(importer)?.functions[index];
                if (!fn)
                {
                    throw new Error(`${importer} has no compiled function ${index}`);
                }
                const id = relative(ROOT, importer).split(sep).join('/');
                return { namespace: 'guest-code', path: `${id}#${index}`, pluginData: fn.code };
            });
            build.onLoad({ filter: /.*/, namespace: 'guest-code' },
                ({ pluginData })=>({ loader: 'binary', contents: pluginData }));
        },
    };
}

/**
 * Writes each module, or with `check` answers which are stale.
 *
 * @param {{ check?: boolean, modules?: GuestModule[] }} [options]
 * @returns {Promise<string[]>}  The stale ones, relative to the package.
 */
export async function buildGuestCode({ check = false, modules = undefined } = {}){
    /** @type {string[]} */
    const stale = [];
    for (const { target, text } of modules ?? await compileGuestCode())
    {
        const current = await readFile(target, 'utf8').catch(()=>null);
        if (current === text)
        {
            continue;
        }
        stale.push(relative(ROOT, target));
        if (!check)
        {
            await writeFile(target, text);
        }
    }
    return stale;
}

if (isMain(import.meta.url))
{
    const check = process.argv.includes('--check');
    const stale = await buildGuestCode({ check });
    if (check && stale.length > 0)
    {
        console.error(`guest code out of date: ${stale.join(', ')} (npm run build:guest-code)`);
        process.exit(1);
    }
    console.log(stale.length === 0 ? 'guest code: up to date'
        : `guest code: wrote ${stale.join(', ')}`);
}
