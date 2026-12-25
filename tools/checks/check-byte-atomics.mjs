/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails where a module makes `Atomics.or`, `and`, `xor` or `sub` on an array of bytes.
 * JavaScriptCore's last compiler (FTL; Bun 1.4.5 and WebKitGTK 2.52.6 on x64, 2026-12-25) leaves
 * the operation out where nobody reads its answer: a page the host closed stood open on Safari, a
 * null pointer read zeros. Words of 16 and 32 bits, `add`, `store`, `exchange` and
 * `compareExchange` were lost in no round, nor wasm's own atomics. So a byte is changed by its
 * word, as `changeFlags` in cork's `pages.js` does. An answer that is read saves it only until
 * the call is inlined where it is not: all are refused.
 *
 * By the array's type, as the type checker has it; one it cannot tell is refused too.
 *
 *     node tools/checks/check-byte-atomics.mjs [src...]
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isMain } from '../lib/common.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const LOST = /\bAtomics\s*\.\s*(?:or|and|xor|sub)\s*\(/;
const WORDS = /^(?:Big)?(?:Int|Uint)(?:16|32|64)Array\b/;

/** @type {ts.CompilerOptions} */
const OPTIONS = { allowJs: true, checkJs: true, noEmit: true, strict: true, skipLibCheck: true,
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext, types: [] };

/**
 * The places of `files` that change a byte so, or an array of no known type.
 *
 * @param {string[]} files @param {ts.CompilerHost} [host]
 * @returns {{ file: string, line: number, type: string }[]}
 */
export function byteAtomics(files, host){
    const program = ts.createProgram(files, OPTIONS, host);
    const checker = program.getTypeChecker();
    /** @type {{ file: string, line: number, type: string }[]} */
    const found = [];
    for (const file of files)
    {
        const source = /** @type {ts.SourceFile} */ (program.getSourceFile(file));
        const visit = (/** @type {ts.Node} */ node)=>{
            if (ts.isCallExpression(node) && LOST.test(`${node.expression.getText()}(`))
            {
                const type = checker.getTypeAtLocation(node.arguments[0]);
                const each = type.isUnion() ? type.types : [type];
                if (!each.every(one=>WORDS.test(checker.typeToString(one))))
                {
                    found.push({ file, type: checker.typeToString(type),
                        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
                }
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    return found;
}

/** @param {string[]} argv */
export function main(argv){
    const roots = argv.length > 0 ? argv.map(one=>resolve(one))
        : ['modules/core/src', 'modules/cork/src'].map(one=>join(ROOT, one));
    const files = roots.flatMap(root=>readdirSync(root, { recursive: true, encoding: 'utf8' })
        .filter(name=>name.endsWith('.js') && !/\.(?:test|itest|fixture)\.js$/.test(name))
        .map(name=>join(root, name)));
    const read = files.filter(file=>LOST.test(readFileSync(file, 'utf8')));
    if (read.length === 0)
    {
        console.error(`check-byte-atomics: no atomic change in ${files.length} modules`);
        return 1;
    }
    const found = byteAtomics(read);
    for (const { file, line, type } of found)
    {
        console.error(`${relative(ROOT, file)}:${line}: an atomic change of ${type}: Safari may`
            + ' leave it out; change its 32-bit word');
    }
    console.log(`check-byte-atomics: ${files.length} modules, ${read.length} with an atomic or,`
        + ` and, xor or sub, ${found.length} not known to be on words`);
    return found.length === 0 ? 0 : 1;
}

if (isMain(import.meta.url))
{
    process.exitCode = main(process.argv.slice(2));
}
