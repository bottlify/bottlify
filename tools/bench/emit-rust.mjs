/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The trial emitter in Rust against the JavaScript one: what each takes to form, emit and
 * encode the same regions, a module each, cold and once warm, and what garbage it makes a
 * region. The regions are those of the emit corpus's images the Rust takes, all different; each
 * arm is a process of its own, by turns, its code minified. Every process answers the SHA-256
 * of its modules, and arms that differ are an error: they did not do one work.
 *
 *     node tools/bench/emit-rust.mjs [--runs 5] [--engines node,bun] [--other TREE] [--json]
 *         `--other`: the JavaScript of another checkout, its packages in place, as a third arm
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { REPO_ROOT, isMain, number, option } from '../lib/common.mjs';

/** Entries walked from an image, and the turns over them all once the first is made. */
const ENTRIES = 400;
const TURNS = 10;
const RAM = 16 << 20;
/** Where the images lie in the Rust arm's memory, and the emitter past them. */
const CODE_AT = 65536, ROOM = 2 << 20;
/** V8 told to collect nothing while a turn is weighed. */
const WEIGHED = ['--expose-gc', '--min-semi-space-size=256', '--max-semi-space-size=256'];
const ENGINES = /** @type {Record<string, string>} */ ({ node: process.execPath, bun: 'bun' });

/** @typedef {{ code: string, entries: number[] }} Image */
/** @typedef {{ emit: (image: number, entry: number) => void, wasm: () => Uint8Array,
 *     compile?: number }} Arm */
/** @typedef {{ cold: number, warm: number, compile?: number, digest: string,
 *     garbage?: number }} Ramp  ms and bytes a region */

/** The images with the entries the Rust takes, found before anything is timed. */
async function regionsOf(){
    const { images, IMAGE_BASE } = await import('../lib/emit-corpus.mjs');
    const { placeTestWorkspace } = await import(
        '../../modules/cork/src/testing/workspace.fixture.js');
    await placeTestWorkspace();
    const list = [...images(32, ENTRIES)].map(({ code, entries })=>({ entries,
        code: Buffer.from(code).toString('base64') }));
    const arm = await rustArm(list, IMAGE_BASE, {
        ...await import('../../modules/cork/src/emit-rust.js'),
        ...await import('../../modules/cork/src/emit-rust-file.js') });
    return { at: IMAGE_BASE, images: list.map(({ code, entries }, image)=>({ code,
        entries: entries.filter(entry=>arm.takes(image, entry)) })) };
}

/** @param {Image[]} images @param {number} at @param {any} path  its bundle */
async function rustArm(images, at, path){
    const pages = Math.ceil((CODE_AT + ROOM + path.PLACE_BYTES) / 65536);
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    const began = performance.now();
    const rust = path.createRustEmitter(memory, CODE_AT + ROOM, await path.loadRustEmitter());
    const compile = performance.now() - began;
    let end = CODE_AT;
    const placed = images.map(({ code })=>{
        const bytes = Buffer.from(code, 'base64');
        const from = end;
        rust.bytes.set(bytes, from);
        // The Rust is told a place by its word.
        end += Math.ceil(bytes.length / 4) * 4;
        return { from, length: bytes.length };
    });
    if (end > CODE_AT + ROOM)
    {
        throw new Error('emit-rust: the images are past their room');
    }
    const { emit } = rust;
    /** @param {number} image @param {number} entry */
    const takes = (image, entry)=>emit(placed[image].from, placed[image].length, at, entry,
        RAM) === 0;
    return { compile, takes, wasm: rust.wasm,
        /** @param {number} image @param {number} entry */
        emit: (image, entry)=>{
            if (!takes(image, entry))
            {
                throw new Error(`emit-rust: ${entry.toString(16)}: ${rust.refusal()}`);
            }
        } };
}

/** @param {Image[]} images @param {number} at @param {any} path @returns {Promise<Arm>} */
async function jsArm(images, at, path){
    await path.placeTestWorkspace();
    const layout = path.ownLayout({ ramSize: RAM });
    const features = { simd: true, tailCalls: true, sharedMemory: true, defaultNaNNegative: true,
        armHost: false };
    const reads = images.map(({ code })=>{
        const bytes = new Uint8Array(Buffer.from(code, 'base64'));
        return (/** @type {number} */ address)=>{
            const offset = address - at;
            return offset >= 0 && offset < bytes.length ? bytes[offset] : 0xf4;
        };
    });
    const form = { once: true }, how = { entryTop: 0, checked: true };
    /** @type {Uint8Array} */
    let last;
    return { wasm: ()=>last, emit: (image, entry)=>{
        const region = path.formRegion(reads[image], entry, form);
        const m = new path.ModuleBuilder();
        const context = path.prepareModule(m, layout, features, {}, {});
        const { functionIndex } = path.emitRegion(context, region, how);
        path.finishModule(context, [functionIndex]);
        m.exportFunction('region', functionIndex);
        last = m.toBytes();
    } };
}

/** The arms' code, minified as the product's is. @param {string} dir @param {string[]} trees */
function build(dir, trees){
    const emitter = [['testing/workspace.fixture.js', 'placeTestWorkspace'],
        ['region.js', 'formRegion'], ['wasm/encoder.js', 'ModuleBuilder'],
        ['emit/region.js', 'emitRegion'], ['emit/module.js', 'finishModule, prepareModule'],
        ['runtime/layout.js', 'ownLayout']];
    const own = [['emit-rust.js', 'createRustEmitter, PLACE_BYTES'],
        ['emit-rust-file.js', 'loadRustEmitter']];
    copyFileSync(join(REPO_ROOT, 'modules/cork/src/emit-rust.wasm'), join(dir, 'emit-rust.wasm'));
    [...trees.map((tree, k)=>({ name: k === 0 ? 'js' : 'other', tree, files: emitter })),
        { name: 'rust', tree: REPO_ROOT, files: own }].forEach(({ name, tree, files })=>{
        const entry = join(dir, `${name}.entry.mjs`);
        writeFileSync(entry, files.map(([file, names])=>`export { ${names} } from ${
            JSON.stringify(join(resolve(tree), 'modules/cork/src', file))};`).join('\n'));
        const { status, stderr } = spawnSync(join(REPO_ROOT, 'node_modules/.bin/esbuild'), [entry,
            '--bundle', '--minify', '--format=esm', '--platform=node', '--log-level=error',
            '--define:import.meta.BOTTLIFY_DIAGNOSTICS=false', `--outfile=${join(dir, name)}.mjs`],
        { encoding: 'utf8' });
        if (status !== 0)
        {
            throw new Error(`esbuild: ${stderr}`);
        }
    });
}

/** One process's arm. @param {string} dir @param {string} name @returns {Promise<Ramp>} */
async function rampHere(dir, name){
    const path = await import(pathToFileURL(join(dir, `${name}.mjs`)).href);
    /** @type {{ at: number, images: Image[] }} */
    const { at, images } = JSON.parse(readFileSync(join(dir, 'regions.json'), 'utf8'));
    /** @type {Arm} */
    const arm = await (name === 'rust' ? rustArm(images, at, path)
        : jsArm(images, at, path));
    // By turns from every image, as a program's threads ask for code of all its libraries.
    /** @type {number[]} */
    const order = [];
    for (let k = 0; images.some(({ entries })=>k < entries.length); k++)
    {
        images.forEach(({ entries }, image)=>k < entries.length && order.push(image, entries[k]));
    }
    const turn = ()=>{
        const began = performance.now();
        for (let k = 0; k < order.length; k += 2)
        {
            arm.emit(order[k], order[k + 1]);
        }
        return (performance.now() - began) / (order.length / 2);
    };
    const cold = turn();
    const warm = median(Array.from({ length: TURNS }, turn).slice(-3));
    const hash = createHash('sha256');
    for (let k = 0; k < order.length; k += 2)
    {
        arm.emit(order[k], order[k + 1]);
        hash.update(Uint8Array.from(arm.wasm()));
    }
    const gc = /** @type {any} */ (globalThis).gc;
    let garbage;
    if (process.execArgv.includes(WEIGHED[0]) && typeof gc === 'function')
    {
        gc();
        const before = process.memoryUsage().heapUsed;
        turn();
        garbage = Math.max(0, process.memoryUsage().heapUsed - before) / (order.length / 2);
    }
    return { cold, warm, compile: arm.compile, digest: hash.digest('hex'), garbage };
}

/** @param {number[]} list */
const median = list=>[...list].sort((a, b)=>a - b)[list.length >> 1];

/** @param {string[]} argv */
async function main(argv){
    const one = option(argv, '--one', undefined);
    if (one !== undefined)
    {
        console.log(JSON.stringify(await rampHere(one, option(argv, '--arm', 'rust') ?? 'rust')));
        return 0;
    }
    const other = option(argv, '--other', undefined);
    const dir = mkdtempSync(join(tmpdir(), 'bottlify-emit-rust-'));
    try
    {
        build(dir, [REPO_ROOT, ...other === undefined ? [] : [other]]);
        const regions = await regionsOf();
        writeFileSync(join(dir, 'regions.json'), JSON.stringify(regions));
        const arms = ['js', ...other === undefined ? [] : ['other'], 'rust'];
        /** @type {Record<string, Ramp[]>} */
        const runs = {};
        /** @param {string} engine @param {string} arm @param {string[]} flags */
        const run = (engine, arm, flags = [])=>{
            const { status, stdout, stderr } = spawnSync(ENGINES[engine] ?? engine,
                [...flags, fileURLToPath(import.meta.url), '--one', dir, '--arm', arm],
                { encoding: 'utf8' });
            if (status !== 0)
            {
                throw new Error(`not measured, ${engine} ${arm}: ${stderr}`);
            }
            return /** @type {Ramp} */ (JSON.parse(stdout));
        };
        for (let turn = number(argv, '--runs', 5); turn > 0; turn--)
        {
            for (const engine of (option(argv, '--engines', 'node,bun') ?? '').split(','))
            {
                arms.forEach(arm=>(runs[`${engine} ${arm}`] ??= []).push(run(engine, arm)));
            }
        }
        const digests = new Set(Object.values(runs).flat().map(({ digest })=>digest));
        if (digests.size !== 1)
        {
            throw new Error('the arms made different modules: this is not one work');
        }
        const garbage = Object.fromEntries(arms.map(arm=>[arm,
            run('node', arm, WEIGHED).garbage]));
        if (argv.includes('--json'))
        {
            console.log(JSON.stringify({ runs, garbage }));
            return 0;
        }
        const count = regions.images.reduce((sum, { entries })=>sum + entries.length, 0);
        console.log(`${count} regions, modules ${[...digests][0].slice(0, 16)}`);
        const told = (/** @type {number[]} */ list)=>`${median(list).toFixed(3)} [${
            list.map(ms=>ms.toFixed(3)).join(' ')}]`;
        for (const [name, ramps] of Object.entries(runs))
        {
            const compile = ramps[0].compile === undefined ? '' : `; its wasm made in ${
                median(ramps.map(ramp=>Number(ramp.compile))).toFixed(0)} ms`;
            console.log(`${name}: ms a region, cold ${told(ramps.map(({ cold })=>cold))}, warm ${
                told(ramps.map(({ warm })=>warm))}${compile}`);
        }
        console.log(`garbage a region, V8: ${arms.map(arm=>`${arm} ${
            garbage[arm] === undefined ? 'not measured' : `${Math.round(garbage[arm])} B`}`)
            .join(', ')}`);
        return 0;
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

if (isMain(import.meta.url))
{
    process.exitCode = await main(process.argv.slice(2));
}
