/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { binaryGuestCode, buildGuestCode, compileGuestCode } from './build-guest-code.mjs';
import { buildCompilerVersion } from './build-compiler-version.mjs';
import { buildLibrarySizes } from './build-library-sizes.mjs';
import { importsAhead, writeChunksBehind } from './import-ahead.mjs';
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

/** The chunks the entries are split into (`chunkNames` below). */
const CHUNK = /^(?:core|cork)-.+-[A-Z0-9]{8}\.js$/;

/**
 * Removes the last build's chunks, whose names carry their contents' hash.
 *
 * @param {string} dir
 */
async function removeChunks(dir){
    for (const file of await readdir(dir))
    {
        if (CHUNK.test(file))
        {
            await rm(join(dir, file));
        }
    }
}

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
await mkdir(DIST, { recursive: true });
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
/** What every bundle of the engine is built with. */
const ENGINE_BUILD = {
    bundle: true,
    plugins: [importsAhead(), binaryGuestCode(compiled)],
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
    define: {
        ...DIAGNOSTICS_OFF,
        'import.meta.env.BOTTLIFY_CORK': '"./cork/index.js"',
    },
    outdir: DIST,
    entryNames: '[name]',
    logLevel: /** @type {const} */ ('info'),
};
// The module a page imports and the workers, one build split where it imports
// lazily: a thread loads the entry it starts from and the chunks its program
// uses (one width of guest code; for a page whose program runs in a worker, the
// side that talks to it), and what two threads share is one file. The workers
// are the ones the page starts -- the engine and the log keeper -- and the ones
// the engine starts: the one Direct3D draws in, a child process's own, a
// process's further executors, and the one a bundle's blocks are unpacked on.
// The chunks sit in dist/ beside them, because the
// engine finds its workers, the translator and the vendor directory beside the
// module it runs from.
await removeChunks(DIST);
const { metafile } = await build({
    ...ENGINE_BUILD,
    entryPoints: [
        join(SRC, 'index.js'),
        join(SRC, 'host', 'engine.worker.js'),
        join(SRC, 'host', 'program.engine.worker.js'),
        join(SRC, 'host', 'log.worker.js'),
        join(SRC, 'host', 'graphics.worker.js'),
        join(SRC, 'host', 'process.worker.js'),
        join(SRC, 'layers', 'cpu', 'internal', 'executor.worker.js'),
        join(SRC, 'process', 'unpacker.worker.js'),
    ],
    splitting: true,
    chunkNames: 'core-[name]-[hash]',
    metafile: true,
});
await writeChunksBehind(DIST, metafile);
// `index.js` is the package's entry and `core.js` is the file the exports map
// names; esbuild names an output after its entry, and puts what entries share
// into a chunk, so none imports the entry by name.
await rename(join(DIST, 'index.js'), join(DIST, 'core.js'));
// The translator, which the cpu layer loads by URL rather than imports: its
// engine module and the translation worker it opens from beside itself, under
// the same define. Node's worker and zlib are for a test process, never a page.
await mkdir(join(DIST, 'cork'), { recursive: true });
await removeChunks(join(DIST, 'cork'));
await build({
    entryPoints: [
        join(CORK_SRC, 'index.js'),
        join(CORK_SRC, 'runtime', 'translator.worker.js'),
    ],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    external: ['node:worker_threads', 'node:zlib'],
    minify: !readable,
    ...maps,
    define: DIAGNOSTICS_OFF,
    outdir: join(DIST, 'cork'),
    entryNames: '[name]',
    splitting: true,
    chunkNames: 'cork-[name]-[hash]',
    logLevel: 'info',
});
const vendored = await copyVendor();
// The audio worklet runs on the browser's audio thread, loaded by URL rather
// than imported, so it ships as a file of its own beside the module: bundled
// with the mixer's table reader it imports from `mix.js`, in one script with
// no import left (an iife, as `addModule` takes it in any browser).
await build({
    entryPoints: [join(SRC, 'layers', 'audio', 'output', 'worklet.js')],
    outfile: join(DIST, 'worklet.js'),
    bundle: true,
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
console.log('dist: core.js + engine.worker.js + program.engine.worker.js'
    + ' + log.worker.js + graphics.worker.js'
    + ' + process.worker.js + executor.worker.js + unpacker.worker.js + cork/ + '
    + `${vendored} vendor artifacts + checksums.json`);
