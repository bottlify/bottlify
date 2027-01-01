/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
    asServed, exitBytes, exitsOf, functionsOf, partOf, placerOf, readerOf, report, summed,
} from './webkit-functions.mjs';

const PAGE = 4096;
const HEAP = 0x7f1000000000;
const HANDLE = 0x7f1800000000;
const MACHINE = 0x7f2000000000;
const RECORDS = 0x7f3000000000;
const TABLES = { FTL: 0x7f4000000010, DFG: 0x7f4000000110, Baseline: 0x7f4000000210 };
/** Structures' ids by class, as a cell's first word names them. */
const [CODE, MADE, SOURCE] = [0x1010, 0x1020, 0x1030];
const classes = new Map([[CODE, 'FunctionCodeBlock'], [MADE, 'FunctionExecutable'],
    [SOURCE, 'UnlinkedFunctionExecutable']]);

/** A process's memory to write into, a page there once it is written. */
function memory(){
    /** @type {Map<number, Uint32Array>} */
    const pages = new Map();
    const word = (/** @type {number} */ at, /** @type {number} */ value)=>{
        const page = Math.floor(at / PAGE) * PAGE;
        const words = pages.get(page) ?? new Uint32Array(PAGE / 4);
        pages.set(page, words);
        words[at % PAGE / 4] = value;
    };
    const quad = (/** @type {number} */ at, /** @type {number} */ value)=>{
        word(at, value % 2 ** 32);
        word(at + 4, Math.floor(value / 2 ** 32));
    };
    /** An allocation as the system's malloc heads it. */
    const chunk = (/** @type {number} */ at, /** @type {number} */ size)=>quad(at - 8, size + 1);
    return { pages, word, quad, chunk };
}

/** FTL's record at `at`: ten exits of twelve variables each, in two segments. */
function layFtl(/** @type {ReturnType<typeof memory>} */ to, /** @type {number} */ at){
    to.quad(at, TABLES.FTL);
    to.quad(at + 200, 10);
    to.quad(at + 208, at + 1024);
    to.word(at + 216, 16);
    to.word(at + 220, 2);
    [at + 2048, at + 3072].forEach((segment, i)=>to.quad(at + 1024 + i * 8, segment));
    for (let i = 0; i < 10; i++)
    {
        const values = at + 4096 + i * 128;
        to.quad(at + (i < 8 ? 2048 : 3072) + i % 8 * 48 + 24, values);
        to.word(values, 12);
    }
}

/**
 * A heap of one function whose code block at atom 20 has its record at `record`; `newer`: the
 * function runs another by now.
 *
 * @param {ReturnType<typeof memory>} to @param {number} record @param {boolean} [newer]
 */
function layHeap(to, record, newer = false){
    const name = 'drawAll';
    [0, 1, 2, 3].forEach(page=>to.word(HEAP + page * PAGE, 0));
    to.quad(HEAP, HANDLE);
    to.quad(HEAP + 8, MACHINE);
    to.word(HEAP + 28, 0xffc10008);
    to.word(HEAP + 32, 2);
    to.quad(HANDLE + 24, HEAP);
    const [block, made, source, letters] = [HEAP + 20 * 16, HEAP + 60 * 16, HEAP + 100 * 16,
        RECORDS + 0x20000];
    to.word(block, CODE);
    to.quad(block + 48, made);
    to.quad(block + 80, record);
    to.word(made, MADE);
    to.quad(made + 16, source);
    to.quad(made + 32, newer ? HEAP + 30 * 16 : block);
    to.word(source, SOURCE);
    to.word(source + 36, 500);
    to.quad(source + 64, letters);
    to.word(letters, 2);
    to.word(letters + 4, name.length);
    to.quad(letters + 8, letters + 64);
    for (let i = 0; i < name.length; i += 4)
    {
        to.word(letters + 64 + i, [...name.slice(i, i + 4)].reduce((all, letter, at)=>
            all | letter.charCodeAt(0) << at * 8, 0));
    }
}

test('FTL\'s record tells its exits and the variables of all of them', ()=>{
    const to = memory();
    layFtl(to, RECORDS);
    assert.deepEqual(exitsOf(readerOf(to.pages), RECORDS), { exits: 10, variables: 120 });
    to.word(RECORDS + 220, 3);
    assert.deepEqual(exitsOf(readerOf(to.pages), RECORDS), { exits: 0, variables: 0 },
        'a vector whose size does not go with the count is another\'s');
    assert.equal(exitBytes(0, 0), 0);
    assert.equal(exitBytes(10, 120), 10 * (48 + 107 + 112));
});

test('a function has its name, its place, its exits, and whether its code is the newest', ()=>{
    for (const newer of [false, true])
    {
        const to = memory();
        layFtl(to, RECORDS);
        layHeap(to, RECORDS, newer);
        assert.deepEqual(functionsOf(to.pages, classes, TABLES), [{ heap: MACHINE.toString(16),
            tier: 'FTL', name: 'drawAll', used: !newer, at: 500, exits: 10, variables: 120,
            bytes: exitBytes(10, 120), code: 0, beside: 0 }]);
    }
});

test('DFG\'s record is weighed with what it alone points at, and no step further', ()=>{
    const to = memory();
    to.chunk(RECORDS + 256, 512);
    to.quad(RECORDS + 256, TABLES.DFG);
    to.quad(RECORDS + 256 + 64, RECORDS + 1024);
    // The same again: told once.
    to.quad(RECORDS + 256 + 72, RECORDS + 1024);
    to.chunk(RECORDS + 1024, 96);
    to.quad(RECORDS + 1024 + 8, RECORDS + 2048);
    to.chunk(RECORDS + 2048, 4096);
    // A cell of the heap is the heap's.
    to.quad(RECORDS + 256 + 80, HEAP + 40 * 16);
    layHeap(to, RECORDS + 256);
    const [row] = functionsOf(to.pages, classes, TABLES);
    assert.deepEqual([row.tier, row.bytes], ['DFG', 512 + 96]);
    to.quad(RECORDS + 256 - 8, 0);
    assert.equal(functionsOf(to.pages, classes, TABLES)[0].bytes, 0,
        'another allocator heads nothing: no weight is made up');
});

test('Baseline\'s function is told with its machine code and what the function points at', ()=>{
    const to = memory();
    const record = RECORDS + 256;
    to.chunk(record, 128);
    to.quad(record, TABLES.Baseline);
    // Where it is entered, and the handle that holds from where to where it lies.
    const code = 0x7f6000001000;
    to.quad(record + 16, code + 64);
    to.quad(record + 24, RECORDS + 1024);
    to.chunk(RECORDS + 1024, 64);
    to.quad(RECORDS + 1024 + 32, code);
    to.quad(RECORDS + 1024 + 40, code + 3000);
    layHeap(to, record);
    to.quad(HEAP + 20 * 16 + 96, RECORDS + 4096);
    to.chunk(RECORDS + 4096, 256);
    to.quad(RECORDS + 4096, 1);
    const [row] = functionsOf(to.pages, classes, TABLES);
    assert.deepEqual([row.tier, row.bytes, row.code, row.beside],
        ['Baseline', 128 + 64, 3000, 256]);
});

test('a function is named by what its own record says, never by the record after it', ()=>{
    const to = memory();
    layFtl(to, RECORDS);
    layHeap(to, RECORDS);
    const source = HEAP + 100 * 16, letters = RECORDS + 0x21000;
    // The next record, 96 bytes on, has its name where this one's would be.
    to.word(source + 96, SOURCE);
    to.quad(source + 96 + 80, letters);
    to.word(letters, 2);
    to.word(letters + 4, 4);
    to.quad(letters + 8, letters + 64);
    to.word(letters + 64, 0x74786574);
    assert.equal(functionsOf(to.pages, classes, TABLES)[0].name, 'drawAll');
});

test('a name is taken where the build declares it at the place, and the file above it', ()=>{
    const first = '// src/layers/graphics/opengl/gpu.js\nconst drawAll = async (a) => {};\n';
    const text = `${first}const drop = (b) => {};\n// ../cork/src/runtime/runtime.js\n`
        + 'function b$1(c) {}\nclass One {\n  drawAll(d) {}\n}\n';
    const placed = placerOf([text]);
    const at = (/** @type {string} */ parameters)=>text.indexOf(parameters);
    const file = 'src/layers/graphics/opengl/gpu.js';
    assert.deepEqual(placed({ name: 'drawAll', at: at('(a)') }), { name: 'drawAll', file });
    assert.deepEqual(placed({ name: 'drop', at: at('(b)') }), { name: 'drop', file });
    assert.deepEqual(placed({ name: 'b$1', at: at('(c)') }),
        { name: 'b$1', file: '../cork/src/runtime/runtime.js' });
    assert.deepEqual(placed({ name: 'drawAll', at: at('(d)') }),
        { name: 'drawAll', file: '../cork/src/runtime/runtime.js' });
    // Its neighbour's name, or a place a few letters off: none rather than another's.
    assert.deepEqual(placed({ name: 'drop', at: at('(a)') }), { name: '(name not found)' });
    assert.deepEqual(placed({ name: 'drawAll', at: at('(a)') + 23 }),
        { name: '(name not found)' });
    assert.deepEqual(placed({ name: '(no name)', at: at('(a)') }), { name: '(no name)' });
    assert.equal(partOf('src/layers/graphics/opengl/gpu.js'), 'src/layers/graphics/opengl');
    assert.equal(partOf('../cork/src/runtime/runtime.js'), '../cork/src');
    assert.equal(partOf(undefined), '(no file)');
});

test('a place is found in the text the tab was given, libraries\' names replaced and all', ()=>{
    const text = '"use strict";\n// src/a.js\n/** @type {import(\'@bottlify/cellar\').Table} */\n'
        + 'const draw = (a) => {};\n';
    const given = asServed('core-engine.worker.js', text);
    assert.equal(given.length, 3, 'as it is, as it is served, and after a worker\'s first import');
    for (const one of given)
    {
        assert.deepEqual(placerOf(given)({ name: 'draw', at: one.indexOf('(a)') }),
            { name: 'draw', file: 'src/a.js' });
    }
    assert.deepEqual(asServed('core.js', 'const a = 1;'), ['const a = 1;']);
});

test('the report sums functions, and says where nothing was weighed', ()=>{
    const row = { heap: '7f20', name: 'drawAll', at: 500, used: true, exits: 10, variables: 120,
        code: 0, beside: 0 };
    const rows = [{ ...row, tier: /** @type {const} */ ('FTL'), bytes: 2 << 20, code: 1 << 20 },
        { ...row, tier: /** @type {const} */ ('FTL'), bytes: 1 << 20, used: false },
        { ...row, tier: /** @type {const} */ ('DFG'), exits: 0, variables: 0, bytes: 0 }];
    assert.deepEqual(summed(rows, ({ tier })=>tier).map(([tier, sum])=>[tier, sum.count]),
        [['FTL', 2], ['DFG', 1]]);
    const said = report(rows, 5, false);
    assert.match(said, /^FTL: 2 functions, 4\.00 MB, of it machine code 1\.00 and beside.*0\.00; of replaced code 1\.00 in 1; 20 exits$/m);
    assert.match(said, / 4\.00 MB +2 {2}7f20 drawAll {2}20 exits x 12 variables$/m);
    assert.match(said, /^DFG: 1 functions, bytes not measured \(Malloc=1\)$/m);
});

test('without a tab it says so and fails, and gives no figure', ()=>{
    const { stdout, stderr, status } = spawnSync(process.execPath,
        [fileURLToPath(new URL('./webkit-functions.mjs', import.meta.url))], { encoding: 'utf8' });
    assert.equal(status, 1);
    assert.match(stderr, /^not measured: /);
    assert.equal(stdout, '');
});
