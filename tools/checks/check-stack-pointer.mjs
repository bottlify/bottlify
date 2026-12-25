/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fails when a layer over the cpu reads or moves a thread's stack pointer by its low half.
 *
 * `readReg32('esp')` and a saved context's `reg32[4]` are RSP's low dword: a 64-bit program
 * that puts a stack past 4 GiB had its parked call's return address read and written 4 GiB
 * below. `cpu.stackPointer()`, `setStackPointer()` and `stackOf(context)` are whole at both
 * widths; the cpu layer, which is made of the halves, has them.
 *
 *     node tools/checks/check-stack-pointer.mjs [src]
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../lib/common.mjs';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const HALF = /(?:readReg32|writeReg32)\(\s*['"]esp['"]|\breg32\[(?:4|ESP)\]/;

/** @param {string} directory @returns {string[]} */
const sources = directory=>readdirSync(directory).flatMap(name=>{
    const path = join(directory, name);
    return statSync(path).isDirectory() ? sources(path)
        : name.endsWith('.js') && !/\.(?:i?test|fixture)\.js$/.test(name) ? [path] : [];
});

/** The lines of `src` that take a half, outside its cpu layer. @param {string} src */
export function halvesIn(src){
    const cpu = join(src, 'layers', 'cpu');
    const files = sources(src).filter(path=>!path.startsWith(cpu));
    return { files: files.length, found: files.flatMap(path=>
        readFileSync(path, 'utf8').split('\n').flatMap((line, index)=>
            (HALF.test(line) ? [`${relative(src, path)}:${index + 1}: ${line.trim()}`] : []))) };
}

if (isMain(import.meta.url))
{
    const src = process.argv[2] ? resolve(process.argv[2]) : join(ROOT, 'modules', 'core', 'src');
    const { files, found } = halvesIn(src);
    if (found.length > 0)
    {
        console.error('check-stack-pointer: the low half of a stack pointer:');
        found.forEach(line=>console.error(`  ${line}`));
        process.exit(1);
    }
    console.log(`check-stack-pointer: ${files} files, each reads a stack pointer whole`);
}
