/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

/**
 * Proves the published package is usable: pack it, install the tarball somewhere
 * that knows nothing about this repository, import it by its own name, and check
 * that the files its exports name are really there.
 *
 * A unit test cannot see this failure. Everything resolves inside the working
 * tree whether or not `files`, `exports` and the build agree with each other;
 * the only place they disagree is in an installed copy.
 */

const PACKAGE = resolve(fileURLToPath(new URL('..', import.meta.url)));
/** The translator core depends on, packed beside it: the version core names may not be published yet. */
// Pack the same Cellar as the source uses, including unreleased workspace APIs.
const CELLAR = fileURLToPath(new URL('../', import.meta.resolve('@bottlify/cellar')));
const CORK = resolve(PACKAGE, '..', 'cork');

/** Smallest a real wasm artifact can be; a stub or a truncated copy is not. */
const MIN_BYTES = 256 * 1024;

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string} stdout
 */
function npm(cwd, args){
    const run = spawnSync('npm', args, { cwd, encoding: 'utf8', shell: true });
    assert.equal(run.status, 0, `npm ${args.join(' ')} failed:\n${run.stdout}\n${run.stderr}`);
    return run.stdout;
}

/**
 * @typedef {Object} ProbeResult
 * @property {string} createApp        typeof the package's entry export.
 * @property {Record<string, string>} artifacts  subpath -> resolved file URL.
 */

const PROBE = `
import { createApp } from '@bottlify/core';

const subpaths = ['worklet.js', 'video-decoder.wasm'];
const artifacts = Object.fromEntries(
    subpaths.map(name=>[name, import.meta.resolve(\`@bottlify/core/\${name}\`)]));
console.log(JSON.stringify({ createApp: typeof createApp, artifacts }));
`;

/** The other packages published with core, each packed from its folder beside it. */
const NEIGHBOURS = ['cork', 'installer', 'networking'].map(name=>resolve(PACKAGE, '..', name));

/**
 * Imports every module entry each installed @bottlify package exports and says
 * which failed: a worker, the worklet and an artifact are a browser's to load,
 * not node's, and are left to the probe above.
 */
const IMPORT_ALL = `
import { readFile } from 'node:fs/promises';

const failed = [];
let imported = 0;
for (const name of ['core', 'cork', 'installer', 'networking'])
{
    const manifest = JSON.parse(await readFile(\`node_modules/@bottlify/\${name}/package.json\`, 'utf8'));
    for (const [subpath, target] of Object.entries(manifest.exports ?? {}))
    {
        const file = typeof target === 'string' ? target : target.default ?? target.import;
        if (!/\\.m?js$/.test(file) || /worker|worklet/.test(file))
        {
            continue;
        }
        const specifier = \`@bottlify/\${name}\${subpath.slice(1)}\`;
        try
        {
            await import(specifier);
            imported++;
        }
        catch (error)
        {
            failed.push(\`\${specifier}: \${error.message.split('\\n')[0]}\`);
        }
    }
}
console.log(JSON.stringify({ imported, failed }));
process.exit(0);
`;

test('every package installs beside the others and each module entry it exports imports',
    { timeout: 600000 }, async t=>{
        npm(PACKAGE, ['run', 'build']);
        const consumer = await mkdtemp(join(tmpdir(), 'bottlify-pack-all-'));
        t.after(()=>rm(consumer, { recursive: true, force: true }));
        const tarballs = [PACKAGE, ...NEIGHBOURS, CELLAR].map(dir=>{
            const lines = npm(dir, ['pack', ...dir === CELLAR ? ['--ignore-scripts'] : [],
                '--pack-destination', JSON.stringify(consumer)])
                .trim().split('\n');
            return JSON.stringify(join(consumer, lines[lines.length - 1].trim()));
        });
        await writeFile(join(consumer, 'package.json'),
            JSON.stringify({ name: 'consumer', private: true, type: 'module' }));
        await writeFile(join(consumer, 'import-all.mjs'), IMPORT_ALL);
        npm(consumer, ['install', ...tarballs, '--no-audit', '--no-fund', '--no-package-lock']);

        const run = spawnSync(process.execPath, ['import-all.mjs'],
            { cwd: consumer, encoding: 'utf8' });
        assert.equal(run.status, 0, run.stderr);
        const { imported, failed } = JSON.parse(run.stdout.trim().split('\n').pop() ?? '{}');
        assert.deepEqual(failed, [], 'every entry imports from the installed packages');
        assert.ok(imported >= 15, `only ${imported} entries imported`);
    });

// `npm run build`, `npm pack` and `npm install` are three real subprocesses,
// and their wall time is npm's and the disk's, not the engine's: measured on
// this one machine, back to back, from under a minute to over three. The
// bound below is a backstop against a genuinely stuck process, not an SLA.
test('the packed tarball installs and hands a consumer its artifacts',
    { timeout: 600000 }, async t=>{
        npm(PACKAGE, ['run', 'build']);

        const consumer = await mkdtemp(join(tmpdir(), 'bottlify-pack-'));
        t.after(()=>rm(consumer, { recursive: true, force: true }));

        /** @param {string} dir */
        const pack = dir=>{
            const lines = npm(dir, ['pack', ...dir === CELLAR ? ['--ignore-scripts'] : [],
                '--pack-destination', JSON.stringify(consumer)])
                .trim().split('\n');
            return join(consumer, lines[lines.length - 1].trim());
        };
        const tarball = pack(PACKAGE);
        const corkTarball = pack(CORK);

        await writeFile(join(consumer, 'package.json'),
            JSON.stringify({ name: 'consumer', private: true, type: 'module' }));
        await writeFile(join(consumer, 'probe.mjs'), PROBE);
        npm(consumer, ['install', JSON.stringify(tarball), JSON.stringify(corkTarball),
            JSON.stringify(pack(CELLAR)),
            '--no-audit', '--no-fund', '--no-package-lock']);

        const probe = spawnSync(process.execPath, ['probe.mjs'], {
            cwd: consumer, encoding: 'utf8',
        });
        assert.equal(probe.status, 0, `importing the installed package failed:\n${probe.stderr}`);

        /** @type {ProbeResult} */
        const result = JSON.parse(probe.stdout);
        assert.equal(result.createApp, 'function', 'createApp must be the package entry export');

        const manifest = JSON.parse(await readFile(
            join(consumer, 'node_modules', '@bottlify', 'core', 'dist', 'vendor', 'manifest.json'),
            'utf8'));

        const checksums = JSON.parse(await readFile(
            join(consumer, 'node_modules', '@bottlify', 'core', 'dist', 'checksums.json'), 'utf8'));
        // The video decoder is an optional artifact: absent, its export still
        // resolves, and there is nothing to check; present, it is held to the
        // floor.
        const optional = new Set(['video-decoder.wasm']);
        for (const [name, url] of Object.entries(result.artifacts))
        {
            const path = fileURLToPath(url);
            if (optional.has(name))
            {
                try
                {
                    await stat(path);
                }
                catch {
                    continue;
                }
            }
            const { size } = await stat(path);
            // The worklet is a page of code; the decoder is not.
            const floor = name === 'worklet.js' ? 1000 : MIN_BYTES;
            assert.ok(size >= floor, `${name}: ${size} bytes is not a real artifact`);
            const hash = createHash('sha256').update(await readFile(path)).digest('hex');
            // The manifest is the prebuilt binaries' account of themselves; the
            // worklet is ours and is checked by the build's own checksums.
            const recorded = name === 'worklet.js'
                ? checksums.files[`./${name}`]
                : manifest.artifacts[`./${name}`];
            assert.equal(`sha256:${hash}`, recorded, `${name} did not survive packing intact`);
        }
    });

/** Words only the code a production bundle leaves out has, by where they come from. */
const LEFT_OUT = [
    'longestGuestInstructions',   // the phase profiler's frame table
    'stagedTextureUploads',       // the GPU backend's profiler
    'topBlocks',                  // the translator's block profile
    'storeTrace:',                // its store trace, which an executor's account only drops by name
    'slice i',                    // a slow slice's account of itself
    'low lanes owed at',          // the translator's emitter in JavaScript, which no package has
];

/**
 * A program run to its end under `cork`, through the entry `module` names: its
 * exit code, what it wrote, how many regions the translator formed and the
 * widths of guest code it loaded.
 */
const RUN = `
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
const widths = new Set();
registerHooks({ load(url, context, next){
    const width = /\\.(x86|x64)(-[A-Z0-9]{8})?\\.js$/.exec(url)?.[1];
    if (width && !url.endsWith('/system/x86.js')) widths.add(width);
    return next(url, context);
} });
const [module, exe, config] = process.argv.slice(2);
const { createApp } = await import(module);
const app = await createApp({ executable: new Uint8Array(await readFile(exe)),
    cork: { config: { hotThreshold: 2, ...JSON.parse(config ?? '{}') } } });
const output = [];
app.attachLog((_, text)=>output.push(text));
const code = await app.run({ timeoutMs: 150_000 });
const cpu = (await app.debug.tables()).find(one=>one.name === 'cpu');
console.log(JSON.stringify({ code, output: output.join(''), regions: cpu.metrics.cork.regions,
    byRust: cpu.metrics.cork.emitters?.taken.regions, refused: cpu.metrics.cork.refused,
    widths: [...widths] }));
await app.dispose();
process.exit(0);
`;

test('a production bundle carries no diagnostic instrument and runs a program as the source does',
    { timeout: 600000 }, async t=>{
        npm(PACKAGE, ['run', 'build']);
        const dist = join(PACKAGE, 'dist');
        // The entries and every chunk they are split into.
        const names = (await readdir(dist, { recursive: true })).filter(name=>name.endsWith('.js')
            && !name.endsWith('worklet.js'));
        for (const name of ['core.js', 'engine.worker.js', 'log.worker.js',
            'cork/index-rust.js', 'cork/translator-rust.worker.js'])
        {
            assert.ok(names.includes(name), `the build has no ${name}`);
        }
        for (const name of names)
        {
            const text = await readFile(join(dist, name), 'utf8');
            assert.ok(!text.includes('BOTTLIFY_DIAGNOSTICS'),
                `${name}: a guard the build did not fold`);
            for (const word of LEFT_OUT)
            {
                assert.ok(!text.includes(word), `${name} carries "${word}"`);
            }
        }

        // The same program through the built package and through the source:
        // what the bundle left out is a measurement, never behaviour, and the
        // frame's samplers that feed the translator are not among it.
        const scratch = await mkdtemp(join(tmpdir(), 'bottlify-prod-'));
        t.after(()=>rm(scratch, { recursive: true, force: true }));
        await writeFile(join(scratch, 'run.mjs'), RUN);
        // One that runs longer than a translator takes to load.
        const exe = join(PACKAGE, 'test', 'fixtures', 'cxxeh.exe');
        /** @param {string} module @param {object} [config] */
        const child = (module, config = {})=>spawnSync(process.execPath, [join(scratch, 'run.mjs'),
            module, exe, JSON.stringify(config)], { encoding: 'utf8' });
        // The package is told nothing; the sources, in Node, that they may have a worker.
        const [built, source] = /** @type {[string, object][]} */ ([[join(dist, 'core.js'), {}],
            [join(PACKAGE, 'src', 'app.js'), { worker: true }]]).map(([path, config])=>{
            const { status, stdout, stderr } = child(pathToFileURL(path).href, config);
            assert.equal(status, 0, `${path}:\n${stderr}`);
            return JSON.parse(stdout.trim().split('\n').at(-1) ?? '{}');
        });
        assert.equal(built.code, source.code);
        assert.equal(built.output, source.output);
        // Split in the bundle as in the source: a 32-bit program brings no x86-64.
        assert.deepEqual(built.widths, ['x86']);
        assert.deepEqual(source.widths, ['x86']);
        for (const { byRust, refused } of [built, source])
        {
            assert.ok(byRust > 0, 'nothing emitted by the Rust');
            assert.deepEqual(refused, {});
        }
        // What only the emitter in JavaScript does is refused, and said.
        const asked = child(pathToFileURL(join(dist, 'core.js')).href, { worker: false });
        assert.notEqual(asked.status, 0);
        assert.match(asked.stderr, /emitter in JavaScript, which this package does not have/);
    });
