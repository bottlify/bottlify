/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { enginePackageIssue, entriesOf, findBoundaryIssues } from './boundaries.mjs';

test('an import of an engine package from the core is a boundary issue', ()=>{
    assert.equal(enginePackageIssue('@bottlify/cork'),
        'imports @bottlify/cork: core must not depend on an engine package');
    assert.equal(enginePackageIssue('@bottlify/cork/runtime'),
        'imports @bottlify/cork: core must not depend on an engine package');
});

test('anything else passes, including a name that merely starts alike', ()=>{
    assert.equal(enginePackageIssue('./internal/cork-host.js'), null);
    assert.equal(enginePackageIssue('node:fs'), null);
    assert.equal(enginePackageIssue('@bottlify/corkscrew'), null);
});

/**
 * A tree of two layers, a and cpu, where a requires nothing, with `extra`
 * written into it; the issues the checker finds there.
 *
 * @param {Record<string, string>} extra  path under src → contents
 * @param {string[]} [dependencies]  the package's dependencies
 */
function issuesWith(extra, dependencies = []){
    const root = mkdtempSync(join(tmpdir(), 'boundaries-'));
    const src = join(root, 'src');
    const vendor = join(root, 'vendor');
    /** @type {Record<string, string>} */
    const files = {
        'layers/a/module.js': 'export const aModule = { requires: [] };\n',
        'layers/b/module.js': 'export const bModule = { requires: [] };\n',
        'layers/cpu/module.js': 'export const cpuModule = { requires: [] };\n',
        'system/contract.js': 'export {};\n',
        ...extra,
    };
    for (const [path, contents] of Object.entries(files))
    {
        mkdirSync(dirname(join(src, path)), { recursive: true });
        writeFileSync(join(src, path), contents);
    }
    mkdirSync(join(vendor, 'prebuilt'), { recursive: true });
    const requires = new Map([['a', new Set()], ['b', new Set()], ['cpu', new Set()]]);
    try
    {
        return findBoundaryIssues({ src, vendor, requires,
            dependencies: new Set(dependencies) }).issues;
    }
    finally
    {
        rmSync(root, { recursive: true, force: true });
    }
}

test('a clean tree has no issues', ()=>{
    assert.deepEqual(issuesWith({}), []);
});

test('the rules that were always checked still catch what they name', ()=>{
    assert.equal(issuesWith({ 'layers/a/x.js': 'import { bModule } from \'../b/module.js\';' })
        .length, 1, 'an undeclared layer');
    assert.equal(issuesWith({ 'system/x.js': 'import { bModule } from \'../layers/b/module.js\';' })
        .length, 1, 'system importing a layer');
    assert.equal(issuesWith({ 'layers/a/x.js': 'import v from \'../../../vendor/prebuilt/x.js\';' })
        .length, 1, 'vendor from a layer');
    assert.equal(issuesWith({ 'layers/cpu/x.js': 'import v from \'../../../vendor/prebuilt/x.js\';' })
        .length, 1, 'vendor from the cpu layer too');
});

test('every form of import is seen, not only a string after `from`', ()=>{
    // Each of these reached a layer, a package or vendor past the rules.
    const forms = {
        'a template import()': 'export const m = await import(`../b/module.js`);',
        'a computed import()': 'const p = \'../b/module.js\'; export const m = await import(p);',
        'a workspace package': 'import x from \'@bottlify/networking\'; export default x;',
        'an npm package': 'import x from \'left-pad\'; export default x;',
        'vendor by URL': 'export const u = new URL(\'../../../vendor/prebuilt/x.wasm\', import.meta.url);',
    };
    for (const [form, code] of Object.entries(forms))
    {
        assert.equal(issuesWith({ 'layers/a/x.js': code }).length, 1, form);
    }
    assert.equal(issuesWith({ 'layers/cpu/x.js': forms['vendor by URL'] }).length, 1,
        'vendor by URL from the cpu layer');
    assert.equal(issuesWith({ 'layers/a/x.mjs': 'import { bModule } from \'../b/module.js\';' })
        .length, 1, 'an .mjs file');
});

test('the root reads config.json beside the package; a layer does not, nor the root another file',
    ()=>{
        const read = 'import SETTINGS from "../config.json" with { type: "json" };';
        assert.deepEqual(issuesWith({ 'settings.js': read }), []);
        assert.equal(issuesWith({ 'layers/a/x.js':
            'import SETTINGS from "../../../config.json" with { type: "json" };' }).length, 1);
        assert.equal(issuesWith({ 'settings.js':
            'import P from "../package.json" with { type: "json" };' }).length, 1);
    });

test('what the design allows stays allowed', ()=>{
    assert.deepEqual(issuesWith({
        // The cpu layer and the root load an engine by a URL chosen at launch.
        'layers/cpu/load.js': 'export const load = url=>import(url);',
        'app.js': 'export const load = url=>import(/* webpackIgnore: true */ url);',
        // The root reaches the package's binaries by URL.
        'zstd.js': 'export const u = new URL(\'../vendor/prebuilt/x.wasm\', import.meta.url);',
        // The platform's own modules are not a dependency.
        'layers/a/fs.js': 'import { readFileSync } from \'node:fs\'; export { readFileSync };',
        // Prose is not an import.
        'layers/a/prose.js': '// a value from \'somewhere\', and an import() in passing\n'
            + 'export const text = `read from \'there\'`;\n',
        // A JSDoc type import is a dependency, of a layer this one may reach.
        'layers/a/types.js': '/** @type {import(\'./module.js\').aModule} */\nexport let t;\n',
    }), []);
});

test('a library the package depends on is imported by its name; no other package, no engine, '
    + 'and nothing of vendor', ()=>{
    const cellar = { 'layers/a/x.js': 'import { openRing } from \'@bottlify/cellar\'; export { openRing };' };
    assert.deepEqual(issuesWith(cellar, ['@bottlify/cellar']), [], 'a dependency');
    assert.equal(issuesWith(cellar).length, 1, 'the same name, not a dependency');
    assert.equal(issuesWith({ 'layers/a/x.js': 'import x from \'@bottlify/cellar/src/ring.js\'; export default x;' },
        ['@bottlify/cellar']).length, 1, 'a file inside it, past what it exports');
    assert.deepEqual(issuesWith({ 'layers/a/x.js': 'import { textOf } from \'@bottlify/cellar/advanced\';' },
        ['@bottlify/cellar', '@bottlify/cellar/advanced']), [], 'an entry it declares');
    assert.equal(issuesWith({ 'layers/a/x.js': 'import * as c from \'@bottlify/cork\'; export { c };' },
        ['@bottlify/cork']).length, 1, 'an engine, though the package depends on it');
    assert.equal(issuesWith({ 'layers/a/x.js': 'import v from \'../../../vendor/cellar/cellar.js\';' },
        ['@bottlify/cellar']).length, 1, 'vendor/cellar is vendor like the rest');
});

test('a package\'s entries are its name and the subpaths its exports declare', ()=>{
    assert.deepEqual(entriesOf('@bottlify/cellar', { exports: { '.': { default: './src/index.js' },
        './advanced': { default: './src/advanced.js' } } }),
    ['@bottlify/cellar', '@bottlify/cellar/advanced']);
    assert.deepEqual(entriesOf('a', {}), ['a'], 'no exports: its name');
    assert.deepEqual(entriesOf('a', { exports: './index.js' }), ['a']);
    assert.deepEqual(entriesOf('a', { exports: { import: './x.js', default: './y.js' } }), ['a'],
        'conditions alone are the root\'s');
    assert.deepEqual(entriesOf('a', { exports: { '.': './x.js', './*': './src/*.js' } }), ['a'],
        'a pattern names no entry this check can hold');
});
