/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Rust compiled for the run's memory, of 32-bit addresses and of 64-bit ones: the one compiler
 * and the one set of flags of every module of ours in Rust (`build-emit-rust.mjs`,
 * `build-rust-bytes.mjs`), whose bytes are committed.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { asksAtomics, atomicsOf, sourcesOfRoot } from './wasm-atomics.mjs';

/** The compiler the committed bytes come from: another one's are other bytes for the same code. */
export const RUSTC = '1.100.1';

/** `rustc --version`'s answer, null where there is none. */
export function compilerHere(){
    try
    {
        return execFileSync('rustc', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] })
            .toString().trim();
    }
    catch {
        return null;
    }
}

/** The same, refused where it is another. @param {string} who  asks */
export function rustCompiler(who){
    const compiler = compilerHere();
    if (compiler?.split(' ')[1] !== RUSTC)
    {
        throw new Error(`${who}: the bytes are rustc ${RUSTC}'s, not ${compiler}'s`
            + ` (RUSTUP_TOOLCHAIN=${RUSTC})`);
    }
    return compiler;
}

/** The compiler's own library where its sources lie on this machine (`rust-src`), and what has it
 * told as the compiler tells it with no sources there: a panic in it names its file, by that place,
 * and the bytes were another's wherever the compiler is installed otherwise. */
export const ownLibrary = ()=>{
    const sysroot = execFileSync('rustc', ['--print', 'sysroot']).toString().trim();
    const commit = /commit-hash: (\w+)/.exec(execFileSync('rustc', ['-vV']).toString())?.[1];
    const library = join(sysroot, 'lib', 'rustlib', 'src', 'rust', 'library');
    return { library, named: `--remap-path-prefix=${library}=/rustc/${commit}/library` };
};

/** What either build is compiled with, past what its target is. @param {string} root */
const flagsOf = root=>['-C', 'target-feature=+bulk-memory,+mutable-globals',
    // Position-independent, in a memory it is given: as the interpreter's tier is.
    '-C', 'relocation-model=pic', '-C', 'link-arg=--experimental-pic', '-C', 'link-arg=-shared',
    '-C', 'link-arg=--import-memory',
    // The same bytes wherever the tree lies.
    `--remap-path-prefix=${dirname(root)}${sep}=`, ownLibrary().named];

/** A module as it was built, refused where its atomic operations came out as plain ones, which the
 * compiler does not say. @param {Uint8Array<ArrayBuffer>} bytes @param {string} root */
const withItsAtomics = (bytes, root)=>{
    const read = (/** @type {string} */ path)=>(existsSync(path) ? readFileSync(path, 'utf8') : null);
    const source = sourcesOfRoot(root.replaceAll(sep, '/'), read)
        .find(path=>asksAtomics(read(path) ?? ''));
    if (source !== undefined && atomicsOf(bytes) === 0)
    {
        throw new Error(`${source} has atomic operations and the module has none: build it with`
            + ' -C target-feature=+atomics');
    }
    return bytes;
};

/** For a memory of 32-bit addresses. A source may ask for what is the nightly's alone, as the wide
 * build does for its library: waking a wait on a word is. @param {string} dir  to work in
 * @param {string} root  the file of the sources' root
 * @param {string[]} [own]  what this root asks beside
 * @param {boolean} [quiet]  what the compiler says is not shown
 * @returns {Uint8Array<ArrayBuffer>} */
export function narrowModule(dir, root, own = [], quiet = false){
    const out = join(dir, 'emit.wasm');
    execFileSync('rustc', ['--edition', '2021', '--crate-type', 'cdylib', '--target',
        'wasm32-unknown-unknown', '-C', 'opt-level=3', '-C', 'panic=abort', '-C', 'lto=fat',
        '-C', 'codegen-units=1', '-C', 'strip=symbols', '-C', 'overflow-checks=off',
        ...flagsOf(root), ...own, '-D', 'warnings', '-o', out, root], {
        stdio: ['inherit', 'inherit', quiet ? 'ignore' : 'inherit'],
        env: { ...process.env, RUSTC_BOOTSTRAP: '1' } });
    return withItsAtomics(readFileSync(out), root);
}

/**
 * The same sources for a memory of 64-bit addresses. No library of its own comes with the compiler
 * for that target: `core` is built from its sources (`rustup component add rust-src`), which the
 * compiler does under a switch of its nightly's. The switch is this script's alone.
 * @param {string} dir @param {string} root @param {string[]} [own]
 */
export function wideModule(dir, root, own = []){
    const { library } = ownLibrary();
    if (!existsSync(library))
    {
        throw new Error('rustc has no sources of its library:'
            + ' run `rustup component add rust-src`');
    }
    writeFileSync(join(dir, 'Cargo.toml'), `[package]
name = "emit"
version = "0.0.0"
edition = "2021"
[lib]
path = ${JSON.stringify(root)}
crate-type = ["cdylib"]
[profile.release]
opt-level = 3
panic = "abort"
lto = "fat"
codegen-units = 1
strip = "symbols"
overflow-checks = false
`);
    const target = 'wasm64-unknown-unknown';
    execFileSync('cargo', ['rustc', '--quiet', '--release', '-Zbuild-std=core', '--target', target,
        '--', '-D', 'warnings'], { cwd: dir, stdio: 'inherit', env: { ...process.env,
        RUSTC_BOOTSTRAP: '1', CARGO_TARGET_DIR: join(dir, 'target'),
        CARGO_ENCODED_RUSTFLAGS: [...flagsOf(root), ...own].join('\x1f') } });
    return withItsAtomics(readFileSync(join(dir, 'target', target, 'release', 'emit.wasm')), root);
}
