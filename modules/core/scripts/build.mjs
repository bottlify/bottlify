/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { build } from 'esbuild';
import { bareGlobals } from './lib/bare-globals.mjs';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { binaryGuestCode, buildGuestCode, compileGuestCode } from './build-guest-code.mjs';
import { buildCompilerVersion } from './build-compiler-version.mjs';
import { buildLibrarySizes } from './build-library-sizes.mjs';
import { buildFamily } from './families.mjs';
import { carried } from './package-code.mjs';
import { listsOfBundle } from './lists-by-number.mjs';
import { importsAhead } from './import-ahead.mjs';
import { roomInRust } from './room-in-rust.mjs';
import { cellarStanding, refuseWrongCellar } from '../../../tools/lib/cellar-commit.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const REPO = resolve(ROOT, '..', '..');
const SRC = join(ROOT, 'src');
const DIST = join(ROOT, 'dist');
const PREBUILT = join(ROOT, 'vendor', 'prebuilt');
// The translator the package depends on, as installed: in this workspace the
// sibling module, elsewhere the version package.json pins. Its build lands in
// dist/cork, beside core.js, where a page loads it by URL.
const CORK_SRC = dirname(fileURLToPath(import.meta.resolve('@bottlify/cork')));
const VENDOR_OUT = join(DIST, 'vendor');

/**
 * @typedef {Object} VendorArtifact
 * @property {string} name       File under vendor/prebuilt/, and under dist/vendor/.
 * @property {string} lock       The lock file that pins its checksum.
 * @property {string} fetch      The command that puts it in vendor/prebuilt/.
 */

/**
 * The binaries the published package carries when the build has them. It is
 * optional: the media layer says it decodes nothing without the decoder.
 * @type {readonly VendorArtifact[]}
 */
const VENDOR_ARTIFACTS = [
    {
        name: 'video-decoder.wasm',
        lock: 'video-decoder-lock.json',
        fetch: 'npm run fetch:video-decoder',
    },
];

/** Files that must travel with the package, copied from the repository root. */
const LEGAL = ['LICENSE', 'THIRD-PARTY-NOTICES.md'];

/**
 * Walks a directory and returns every file path.
 * @param {string} dir
 * @param {string[]} [acc]
 * @returns {Promise<string[]>}
 */
async function walk(dir, acc = []){
    for (const entry of await readdir(dir, { withFileTypes: true }))
    {
        const path = join(dir, entry.name);
        if (entry.isDirectory())
        {
            await walk(path, acc);
        }
        else acc.push(path);
    }
    return acc;
}

/**
 * @param {string} path
 * @returns {Promise<string>} "sha256:<hex>"
 */
async function sha256File(path){
    const data = await readFile(path);
    return `sha256:${createHash('sha256').update(data).digest('hex')}`;
}

/** Rewrites dist/checksums.json for every file currently under dist/. */
async function writeChecksums(){
    const files = (await walk(DIST)).sort();
    /** @type {Record<string, string>} */
    const entries = {};
    for (const file of files)
    {
        const rel = relative(DIST, file).replaceAll('\\', '/');
        entries[`./${rel}`] = await sha256File(file);
    }
    await writeFile(
        join(DIST, 'checksums.json'),
        JSON.stringify({ generated: new Date().toISOString(), files: entries }, null, 2),
    );
}

/**
 * Copies the prebuilt binaries into dist/vendor/ and records what they are.
 */
async function copyVendor(){
    await mkdir(VENDOR_OUT, { recursive: true });
    /** @type {VendorArtifact[]} */
    const missing = [];
    /** @type {Record<string, string>} */
    const artifacts = {};
    /** @type {Record<string, string>} */
    const sources = {};

    for (const artifact of VENDOR_ARTIFACTS)
    {
        const from = join(PREBUILT, artifact.name);
        try {
            await copyFile(from, join(VENDOR_OUT, artifact.name));
        } catch (e){
            if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT')
            {
                throw e;
            }
            missing.push(artifact);
            continue;
        }
        const lock = JSON.parse(await readFile(join(ROOT, artifact.lock), 'utf8'));
        artifacts[`./${artifact.name}`] = await sha256File(join(VENDOR_OUT, artifact.name));
        sources[`./${artifact.name}`] = `${lock.repo}@${lock.tag}`;
    }

    // Each absent artifact is named, so a build log says what the package
    // does not carry.
    for (const artifact of missing)
    {
        console.log(`dist: ${artifact.name} absent (${artifact.fetch}); the package will `
            + 'not carry it');
    }

    await writeFile(
        join(VENDOR_OUT, 'manifest.json'),
        JSON.stringify({ artifacts, sources }, null, 2),
    );
    return Object.keys(artifacts).length;
}

// Before anything is written: a dist of another Cellar's looks like any other.
refuseWrongCellar(cellarStanding({ root: REPO }), console.warn);
// The runtime functions written as @guestCode are compiled to x86 again before
// anything is bundled: the committed modules are what the source tree runs,
// and the bundle carries what their source says.
const compiled = await compileGuestCode();
const rewritten = await buildGuestCode({ modules: compiled });
if (rewritten.length > 0)
{
    console.log(`guest code: wrote ${rewritten.join(', ')}`);
}
// Shader compiles kept on the disk are the compiler's that made them.
if (await buildCompilerVersion())
{
    console.log('shader compiler version: written');
}
// The room each of the engine's libraries takes is measured again too: a
// library that outgrew its place is refused where a program loads it.
if (await buildLibrarySizes())
{
    console.log('library sizes: written');
}
// A production bundle leaves its diagnostic instruments out of itself: every
// guard reads `import.meta.BOTTLIFY_DIAGNOSTICS !== false`, which this folds to
// `false`, and the minifier drops what it guards -- the clock reads, the
// profilers, the records only a report reads. The source, which the tests and
// the harness run, has no such define and keeps them; so does a bundle built
// with `--diagnostics` (or BOTTLIFY_DIAGNOSTICS=1), for a launcher whose runs
// are to be measured.
const keepDiagnostics = process.argv.includes('--diagnostics')
    || process.env.BOTTLIFY_DIAGNOSTICS === '1';
const DIAGNOSTICS_OFF = keepDiagnostics ? {} : { 'import.meta.BOTTLIFY_DIAGNOSTICS': 'false' };
// The renderer of Direct3D 7 to 9 in JavaScript is the gates' reference, in no package
// (`layers/graphics/remote/apis.js`).
const NO_SCRIPT = { 'import.meta.BOTTLIFY_D3D_SCRIPT': 'false' };
// `--readable` (or BOTTLIFY_READABLE=1) leaves the names as written: a CPU
// profile of a run then names the engine's own functions rather than the
// minifier's letters. Only for measuring; what ships is minified.
const readable = process.argv.includes('--readable') || process.env.BOTTLIFY_READABLE === '1';
// BOTTLIFY_SOURCE_MAPS=1 puts each file's map into it, for a tool that names the functions of
// the same tree's shipped build (`tools/lib/source-names.mjs`); never to be served or packed.
const maps = process.env.BOTTLIFY_SOURCE_MAPS === '1'
    ? { sourcemap: /** @type {const} */ ('inline'), sourcesContent: false } : { sourcemap: false };
if (keepDiagnostics)
{
    console.log('diagnostics: kept in the bundle');
}
// The translator's emitter in JavaScript ships in no package: its reference and what some
// instruments ask for (`cork-emitter.js`), it is built in with `--javascript-emitter`.
const withJavaScript = process.argv.includes('--javascript-emitter');
/** What a bundle takes from the host's global object once, in place of every use: here and not
 * in the sources, as it is one engine's fault and every reading of the clock would have to know. */
const HOST_GLOBALS = join(ROOT, 'scripts', 'lib', 'host-globals.js');
/** What every bundle of the engine is built with. */
const ENGINE_BUILD = {
    bundle: true,
    // The one form a bundle has otherwise than the sources: a list taken apart.
    plugins: [importsAhead(), binaryGuestCode(compiled), listsOfBundle(), roomInRust()],
    format: /** @type {const} */ ('esm'),
    platform: /** @type {const} */ ('browser'),
    target: ['es2022'],
    // A Node fallback for compression that a browser never reaches: every
    // engine with WebGPU has CompressionStream, so the dynamic import stays
    // unresolved rather than dragging a polyfill into the bundle.
    external: ['node:zlib', 'node:fs/promises', 'node:url', 'node:worker_threads'],
    // Shipped small and with its names mangled, and without a map that would
    // hand the source back: the source is in the repository for whoever has
    // it, and the package is the built thing.
    minify: !readable,
    ...maps,
    // The built module's own directory holds the translator (below), so the
    // engine finds it without being told.
    inject: [HOST_GLOBALS],
    define: {
        ...DIAGNOSTICS_OFF, ...NO_SCRIPT,
        'import.meta.env.BOTTLIFY_RUST_ONLY': String(!withJavaScript),
        'import.meta.env.BOTTLIFY_CORK': '"./cork/"',
    },
};
// The module a page imports and the workers, by family (`families.mjs`): what each loads from
// its start in one file, and beside it what its program may ask for later - a library's code,
// one width of guest code, a drawing API. No browser shares a script's text between threads,
// so what two families both have is in the file of each. The files sit in dist/ beside the
// entries, because the engine finds its workers, the translator and the vendor directory
// beside the module it runs from.
// The folder is made anew: what an older build left there would go into the package and its
// checksums, a worker the source has no more among it.
await rm(DIST, { recursive: true, force: true });
await mkdir(join(DIST, 'cork'), { recursive: true });
/**
 * A module compiled as it is fetched: named as a chunk is, so that no cache answers one build
 * with another's.
 *
 * @param {string} from @param {string} name @param {string} dir @returns {Promise<string>}
 */
const wasmFile = async(from, name, dir)=>{
    const bytes = await readFile(from);
    const file = `${name}-${createHash('sha256').update(bytes).digest('hex')
        .slice(0, 8).toUpperCase()}.wasm`;
    await writeFile(join(dir, file), bytes);
    return JSON.stringify(`./${file}`);
};
// The renderers in Rust, which no run fetches but one that asks for them.
const GRAPHICS = join(SRC, 'layers', 'graphics');
const [d3d7Cpu, openglRust, d3d9Rust, d3d10Drawing] = [
    await wasmFile(join(GRAPHICS, 'd3d9-core', 'processor.wasm'), 'core-d3d7-cpu', DIST),
    await wasmFile(join(GRAPHICS, 'opengl-core', 'live', 'renderer.wasm'), 'core-opengl-rust',
        DIST),
    await wasmFile(join(GRAPHICS, 'd3d9-core', 'd3d9.wasm'), 'core-d3d9-rust', DIST),
    await wasmFile(join(GRAPHICS, 'd3d10-core', 'drawing.wasm'), 'core-d3d10-drawing', DIST)];
/** The bytes written of each module, in all the families. @type {Map<string, number>} */
const written = new Map();
/**
 * Builds families into a folder.
 *
 * @param {string} dir @param {string} from  the entries' folder
 * @param {import('esbuild').BuildOptions} options
 * @param {Record<string, Record<string, string[]>>} families  by name, each its layers' entries
 */
const writeFamilies = async(dir, from, options, families)=>{
    for (const [name, layers] of Object.entries(families))
    {
        for (const [file, text] of await buildFamily({ name, options, layers: Object.fromEntries(
            Object.entries(layers).map(([layer, entries])=>
                [layer, entries.map(at=>join(from, at))])) }, written))
        {
            await writeFile(join(dir, file), text);
        }
    }
};
await writeFamilies(DIST, SRC, { ...ENGINE_BUILD, define: { ...ENGINE_BUILD.define,
    'import.meta.BOTTLIFY_OPENGL_RUST': openglRust,
    'import.meta.BOTTLIFY_D3D7_CPU': d3d7Cpu,
    'import.meta.BOTTLIFY_D3D9_RUST': d3d9Rust,
    'import.meta.BOTTLIFY_D3D10_DRAWING': d3d10Drawing } }, {
    core: {
        page: ['index.js'],
        // A process's thread, the run's first or a child's: a machine's layers and libraries.
        engine: ['host/engine.worker.js', 'host/process.worker.js'],
    },
    'core-graphics': { worker: ['host/graphics.worker.js'] },
    'core-executor': { worker: ['layers/cpu/internal/executor.worker.js'] },
    'core-log': { worker: ['host/log.worker.js'] },
    'core-unpacker': { worker: ['process/unpacker.worker.js'] },
});
// The package's entry by the name its exports map gives it.
await rename(join(DIST, 'index.js'), join(DIST, 'core.js'));
// The translator, which the cpu layer loads by URL rather than imports: its
// engine module and the translation worker it opens from beside itself, under
// the same define. Node's worker and zlib are for a test process, never a page.
await mkdir(join(DIST, 'cork'), { recursive: true });
/** The emitter in Rust. @param {string} name  a file of cork's */
const rustFile = name=>wasmFile(join(CORK_SRC, `${name}.wasm`), `cork-${name}`, join(DIST, 'cork'));
// One for a memory64, which no other run fetches.
const [rust, rust64] = [await rustFile('emit-rust'), await rustFile('emit-rust64')];
await writeFamilies(join(DIST, 'cork'), CORK_SRC, {
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    external: ['node:worker_threads', 'node:zlib', 'node:fs', 'node:fs/promises'],
    plugins: [listsOfBundle(), roomInRust()],
    minify: !readable,
    ...maps,
    inject: [HOST_GLOBALS],
    define: { ...DIAGNOSTICS_OFF, ...NO_SCRIPT,
        'import.meta.BOTTLIFY_EMIT_RUST': rust, 'import.meta.BOTTLIFY_EMIT_RUST64': rust64 },
}, { 'cork-engine-rust': { page: ['index-rust.js'] },
    'cork-translator-rust': { worker: ['runtime/translator-rust.worker.js'] },
    'cork-ahead': { worker: ['runtime/ahead.worker.js'] },
    ...withJavaScript ? { 'cork-engine': { page: ['index.js'] },
        'cork-translator': { worker: ['runtime/translator.worker.js'] },
        'cork-translator-checked': { worker: ['runtime/translator-checked.worker.js'] } } : {} });
if (!withJavaScript)
{
    const { problems, owes } = carried(written);
    owes.forEach(one=>console.warn(`owed: ${one}`));
    if (problems.length > 0)
    {
        throw new Error(`build: ${problems.join('; ')}`);
    }
}
// The worklet, built below, is a script of its own on the browser's audio thread.
if (!readable)
{
    const built = new Map();
    for (const dir of [DIST, join(DIST, 'cork')])
    {
        for (const name of (await readdir(dir)).filter(file=>file.endsWith('.js')
            && file !== 'worklet.js'))
        {
            built.set(name, await readFile(join(dir, name), 'utf8'));
        }
    }
    const bare = bareGlobals(built);
    if (built.size === 0 || bare.length > 0)
    {
        throw new Error(`build: ${built.size} bundles; ${bare.join('; ')}`);
    }
}
const vendored = await copyVendor();
// The audio worklet runs on the browser's audio thread, loaded by URL rather
// than imported, so it ships as a file of its own beside the module: bundled
// with the mixer's table reader it imports from `mix.js`, in one script with
// no import left (an iife, as `addModule` takes it in any browser).
await build({
    entryPoints: [join(SRC, 'layers', 'audio', 'output', 'worklet.js')],
    outfile: join(DIST, 'worklet.js'),
    bundle: true,
    plugins: [listsOfBundle()],
    format: 'iife',
    target: 'es2022',
    minify: !readable,
    logLevel: 'info',
});
// The licence and the notices live once, at the repository root; a published
// package still has to carry its own, so they are copied rather than duplicated.
for (const name of LEGAL)
{
    await copyFile(join(REPO, name), join(ROOT, name));
}
await writeChecksums();
console.log('dist: core.js + engine.worker.js'
    + ' + log.worker.js + graphics.worker.js'
    + ' + process.worker.js + executor.worker.js + unpacker.worker.js + cork/ + '
    + `${vendored} vendor artifacts + checksums.json`);
