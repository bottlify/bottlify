#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails on a place in core that puts machine code into guest memory and does not say for
 * which width: i386 code in a 64-bit process is a fault at its first call, which no test of
 * a 32-bit program sees.
 *
 * A place is a call of a guest writer (`setBytes`, `writeBytes`) handed code: the bytes a
 * function or a constant spells out, a compiled routine's `code`, or a value named as code
 * is (`...Code`, `code`, `stub`). It says its width where a function around it, short of the
 * module's or the library's maker, reads one (`pointerSize`, `width`, `long`, `bits`). One
 * that does not is in the list below with the reason it cannot be reached at the other
 * width; code written byte by byte or under another name is not seen.
 *
 *     node tools/checks/check-code-width.mjs [--list]
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isMain } from '../lib/common.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../modules/core/src', import.meta.url)));
/** The guest's writers of bytes. */
const WRITERS = new Set(['setBytes', 'writeBytes', 'setMade', 'writeMemory']);
/** What a function that says its width reads. */
const WIDTHS = new Set(['pointerSize', 'width', 'long', 'bits', 'plus']);
const NAMED_AS_CODE = /^(?:code|stub)$|(?:Code|Stub|_CODE)$/;
/** x86 opcodes hand-written code nearly always has two of; a table of data seldom does. */
const OPCODES = new Set([0xe8, 0xe9, 0xff, 0xc2, 0xc3, 0x8b, 0x89, 0x50, 0x55, 0x6a, 0xb8, 0xeb,
    0x74, 0x75]);
/** Fewer bytes than this are no routine. */
const LEAST_BYTES = 5;

/** An export's `guest`, which system-modules.js calls in a 32-bit process alone. */
const EXPORT = 'an export\'s i386, bound in a 32-bit process alone (system-modules.js)';
/** A COM slot's `guest`, which vtable.js calls in a 64-bit process only where it is `wide`. */
const SLOT = 'a COM slot\'s i386, with no `wide`: a 32-bit process\'s alone (vtable.js)';
const CALLER = 'renders what its caller hands it, which is made for the width';

/**
 * The places that do not say a width, by file and function, and why each is right.
 *
 * @type {Record<string, Record<string, string>>}
 */
const KNOWN = {
    'layers/graphics/seam/d3d7.js': { placeCode: SLOT },
    'layers/graphics/seam/d3d8.js': { placeCode: SLOT },
    'layers/graphics/seam/d3d9.js': { placeCode: CALLER },
    'layers/graphics/seam/d3d10.js': { placeCode: CALLER },
    'layers/win32/d3dx9/effect.js': { placeResolve: 'codeOf picks the compiled code by width',
        placeWalk: 'codeOf picks the compiled code by width' },
    'layers/win32/d3dx9/line.js': { guest: SLOT },
    'layers/win32/kernel32/heap.js': { place: EXPORT },
    'layers/win32/kernel32/process.js': { place: EXPORT, placedSleep: EXPORT },
    'layers/win32/kernel32/slimsync.js': { srwPlaced: EXPORT, place: EXPORT,
        executeOnceAt: EXPORT },
    'layers/win32/kernel32/slist.js': { guest: EXPORT },
    'layers/win32/kernel32/sync.js': { place: EXPORT, interlockedAt: EXPORT },
    'layers/win32/kernel32/thread-calls.js': { place: 'its `code` is picked by width as it is made' },
    'layers/win32/kernel32/threading.js': { placedRoutine: EXPORT },
    'layers/win32/msvcrt/heap.js': { place: EXPORT },
};

/** @param {ts.Node} node */
const nameOf = node=>{
    const named = /** @type {any} */ (node).name;
    return named && ts.isIdentifier(named) ? named.text : null;
};

/** The hexadecimal bytes written out in a node. @param {ts.Node} node */
const bytesIn = node=>{
    /** @type {number[]} */
    const bytes = [];
    /** @param {ts.Node} at */
    const visit = at=>{
        if (ts.isNumericLiteral(at) && /^0x[0-9a-f]{2}$/i.test(at.getText()))
        {
            bytes.push(Number(at.getText()));
        }
        ts.forEachChild(at, visit);
    };
    visit(node);
    return bytes;
};

/** Whether a declaration spells machine code out. @param {ts.Node} node */
const isCode = node=>{
    const bytes = bytesIn(node);
    return bytes.length >= LEAST_BYTES && new Set(bytes.filter(byte=>OPCODES.has(byte))).size >= 2;
};

/** @param {ts.Node} node */
const isFunction = node=>ts.isArrowFunction(node) || ts.isFunctionExpression(node)
    || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node);

/** What a function is called: its own name, or what it is assigned to. @param {ts.Node} node */
const functionName = node=>nameOf(node) ?? (node.parent && (ts.isVariableDeclaration(node.parent)
    || ts.isPropertyAssignment(node.parent)) ? nameOf(node.parent) : null);

/**
 * The functions around a node, innermost first, short of the outermost: a module's or a
 * library's maker holds everything, and reads a width for something.
 *
 * @param {ts.Node} node
 */
const around = node=>{
    /** @type {ts.Node[]} */
    const found = [];
    for (let at = node.parent; at; at = at.parent)
    {
        if (isFunction(at))
        {
            found.push(at);
        }
    }
    return found.length > 1 ? found.slice(0, -1) : found;
};

/** Whether a function reads a width. @param {ts.Node} node */
const saysWidth = node=>{
    let said = false;
    /** @param {ts.Node} at */
    const visit = at=>{
        said ||= ts.isIdentifier(at) && WIDTHS.has(at.text);
        if (!said)
        {
            ts.forEachChild(at, visit);
        }
    };
    visit(node);
    return said;
};

/**
 * The places of one file that write code: the function each is in, its line, and whether its
 * width is said.
 *
 * @param {string} text @param {string} [file]
 * @returns {{ where: string, line: number, said: boolean }[]}
 */
export function placesIn(text, file = 'file.js'){
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    /** @type {Set<string>} */
    const codes = new Set();
    /** @param {ts.Node} node */
    const collect = node=>{
        const name = ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)
            ? nameOf(node) : null;
        if (name !== null && isCode(node))
        {
            codes.add(name);
        }
        ts.forEachChild(node, collect);
    };
    collect(source);
    /** @param {ts.Node} node @returns {boolean} */
    const handsCode = node=>(ts.isIdentifier(node)
        && (codes.has(node.text) || NAMED_AS_CODE.test(node.text)))
        || ((ts.isArrayLiteralExpression(node) || ts.isCallExpression(node)) && isCode(node))
        || ts.forEachChild(node, handsCode) === true;
    /** @type {{ where: string, line: number, said: boolean }[]} */
    const places = [];
    /** @param {ts.Node} node */
    const visit = node=>{
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
            && WRITERS.has(node.expression.name.text)
            && node.arguments.slice(1).some(handsCode))
        {
            const functions = around(node);
            places.push({
                where: functions.map(functionName).find(name=>name !== null) ?? '(top)',
                line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
                said: functions.some(saysWidth),
            });
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return places;
}

/** @param {string} dir @returns {string[]} */
const filesUnder = dir=>readdirSync(dir).flatMap(name=>{
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path)
        : name.endsWith('.js') && !/\.(?:i?test|fixture|x86|x64|calls)\.js$/.test(name)
            ? [path] : [];
});

if (isMain(import.meta.url))
{
    /** @type {Set<string>} */
    const met = new Set();
    let count = 0;
    let failed = false;
    for (const path of filesUnder(ROOT))
    {
        const file = relative(ROOT, path);
        for (const { where, line, said } of placesIn(readFileSync(path, 'utf8'), file))
        {
            count++;
            if (process.argv.includes('--list'))
            {
                console.log(`${file}:${line} ${where} ${said ? 'says its width' : 'does not'}`);
            }
            if (said)
            {
                continue;
            }
            met.add(`${file} ${where}`);
            if (KNOWN[file]?.[where] === undefined)
            {
                failed = true;
                console.log(`check-code-width: ${file}:${line} (${where}) puts code into the`
                    + ' guest and does not say for which width');
            }
        }
    }
    for (const [file, places] of Object.entries(KNOWN))
    {
        for (const where of Object.keys(places).filter(name=>!met.has(`${file} ${name}`)))
        {
            failed = true;
            console.log(`check-code-width: ${file} (${where}) is listed and is no such place`);
        }
    }
    console.log(`check-code-width: ${count} places put code into the guest, ${met.size}`
        + ' in the list of those that do not say a width');
    process.exitCode = failed ? 1 : 0;
}
