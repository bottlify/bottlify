/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extensionFor, filtersOf, matching, startOf, understood } from './file-choice.js';

/**
 * A volume of the names given, a folder's ending in a separator.
 *
 * @param {string[]} names @param {{ current?: string, readOnly?: string[] }} [how]
 */
function volumeOf(names, { current = 'C:\\', readOnly = [] } = {}){
    const paths = new Map(names.map(name=>[name.replace(/(.)\\$/, '$1').toLowerCase(), name]));
    return /** @type {any} */ ({
        currentDirectory: ()=>current,
        writeProtected: (/** @type {string} */ path)=>path.startsWith('D:'),
        stat: (/** @type {string} */ path)=>{
            const root = /^[CD]:\\?$/i.test(path);
            const name = paths.get(path.replace(/\\$/, '').toLowerCase());
            return { exists: root || name !== undefined,
                isDirectory: root || !!name?.endsWith('\\'), size: 0,
                readOnly: readOnly.includes(path) };
        },
    });
}

const FILES = volumeOf(['C:\\Docs\\', 'C:\\Docs\\Old\\', 'C:\\Docs\\a.txt', 'C:\\Docs\\b.txt',
    'C:\\Docs\\bare', 'C:\\Docs\\two words.txt', 'C:\\Docs\\fixed.txt', 'D:\\disc.txt'],
{ readOnly: ['C:\\Docs\\fixed.txt'] });

/** @param {string} typed @param {any} [request] @param {any} [files] */
const say = (typed, request = {}, files = FILES)=>understood(files,
    { kind: 'open', ...request }, 'C:\\Docs', typed);

test('a name typed is a file, a folder to enter or a pattern to list by', ()=>{
    /** @type {[string, any, any][]} */
    const cases = [
        ['a.txt', {}, { paths: ['C:\\Docs\\a.txt'] }],
        ['  a.txt ', {}, { paths: ['C:\\Docs\\a.txt'] }],
        ['C:\\Docs\\b.txt', {}, { paths: ['C:\\Docs\\b.txt'] }],
        ['\\Docs\\b.txt', {}, { paths: ['C:\\Docs\\b.txt'] }],
        ['D:disc.txt', {}, { paths: ['D:\\disc.txt'] }],
        ['Old', {}, { enter: 'C:\\Docs\\Old' }],
        ['..', {}, { enter: 'C:\\' }],
        ['D:', {}, { enter: 'D:\\' }],
        ['Old\\', { kind: 'save' }, { enter: 'C:\\Docs\\Old' }],
        ['*.log', {}, { pattern: '*.log' }],
        ['Old\\*.l?g', {}, { enter: 'C:\\Docs\\Old', pattern: '*.l?g' }],
        ['', {}, {}],
        ['"a.txt"', {}, { paths: ['C:\\Docs\\a.txt'] }],
        ['two words.txt', {}, { paths: ['C:\\Docs\\two words.txt'] }],
    ];
    for (const [typed, request, expected] of cases)
    {
        assert.deepEqual(say(typed, request), expected, JSON.stringify(typed));
    }
});

test('a name without an extension gets the default one, unless it is quoted or is there', ()=>{
    const save = { kind: 'save', defaultExtension: 'txt' };
    /** @type {[string, any, string][]} */
    const cases = [
        ['new', save, 'new.txt'],
        ['new.', save, 'new'],
        ['"new"', save, 'new'],
        ['new.log', save, 'new.log'],
        ['new', { kind: 'save' }, 'new'],
        ['a', { defaultExtension: 'txt' }, 'a.txt'],
        // A file of the very name typed is the one meant.
        ['bare', { defaultExtension: 'txt' }, 'bare'],
    ];
    for (const [typed, request, name] of cases)
    {
        assert.deepEqual(say(typed, request), { paths: [`C:\\Docs\\${name}`] },
            `${typed} ${JSON.stringify(request)}`);
    }
});

test('the extension added is the filter\'s where it names one, else the program\'s own', ()=>{
    // Wine's filedlg.c, test_extension.
    for (const [patterns, expected] of /** @type {[string[], string][]} */ ([[['*.abc'], 'abc'],
        [['*.abc', '*.def'], 'abc'], [['*.ab?'], 'xyz'], [['*.*'], 'xyz'], [['*'], 'xyz'],
        [['*.ab*'], 'xyz']]))
    {
        assert.equal(extensionFor('xyz', patterns), expected, patterns.join(';'));
        assert.equal(extensionFor('', patterns), '', 'none is added unasked');
    }
});

test('what the options forbid is refused, and what they ask about is asked', ()=>{
    /** @type {[string, any, string | undefined, string | undefined][]} typed, options, refusal, question */
    const cases = [
        ['none.txt', {}, undefined, undefined],
        ['none.txt', { fileMustExist: true }, 'missing-file', undefined],
        ['No\\none.txt', { fileMustExist: true }, 'missing-path', undefined],
        ['No\\none.txt', { pathMustExist: true }, 'missing-path', undefined],
        ['none.txt', { createPrompt: true, fileMustExist: true }, undefined, 'create'],
        ['a.txt', { createPrompt: true }, undefined, undefined],
        ['a.txt', { kind: 'save', overwritePrompt: true }, undefined, 'overwrite'],
        ['c.txt', { kind: 'save', overwritePrompt: true }, undefined, undefined],
        ['fixed.txt', { writable: true }, 'read-only', undefined],
        ['fixed.txt', {}, undefined, undefined],
        ['D:\\new.txt', { kind: 'save' }, 'write-protected', undefined],
        ['a|b.txt', {}, 'bad-name', undefined],
        ['a|b.txt', { anyName: true }, undefined, undefined],
        ['a.txt\\b.txt', { pathMustExist: true }, 'missing-path', undefined],
    ];
    for (const [typed, request, refused, ask] of cases)
    {
        const answer = say(typed, request);
        assert.equal(answer.refused, refused, `${typed} ${JSON.stringify(request)}`);
        assert.equal(answer.ask, ask, `${typed} ${JSON.stringify(request)}`);
        assert.equal(answer.paths === undefined, refused !== undefined);
    }
});

test('a folder is chosen by its name, or the one shown by none', ()=>{
    /** @param {string} typed */
    const folder = typed=>say(typed, { kind: 'folder' });
    assert.deepEqual(folder(''), { paths: ['C:\\Docs'] });
    assert.deepEqual(folder('"Old"'), { paths: ['C:\\Docs\\Old'] });
    assert.deepEqual(folder('..'), { paths: ['C:\\'] });
    for (const name of ['a.txt', 'None'])
    {
        assert.deepEqual(folder(name), { refused: 'missing-path', name: `C:\\Docs\\${name}` });
    }
});

test('several quoted names are several files, all of one folder', ()=>{
    const many = { multiple: true, fileMustExist: true };
    assert.deepEqual(say('"a.txt" "two words.txt"', many),
        { paths: ['C:\\Docs\\a.txt', 'C:\\Docs\\two words.txt'] });
    assert.deepEqual(say('"a.txt" "gone.txt"', many), { refused: 'missing-file',
        name: 'C:\\Docs\\gone.txt' });
    assert.equal(say('"a.txt" "b.txt"', { fileMustExist: true }).refused, 'bad-name',
        'one file is asked for');
    assert.equal(say('"a.txt" "D:\\disc.txt"', many).refused, 'bad-name');
});

test('the filters are pairs of strings, a pattern list between semicolons', ()=>{
    assert.deepEqual(filtersOf(['Text (*.txt)', '*.txt; *.log', 'All', '*.*']), [
        { name: 'Text (*.txt)', patterns: ['*.txt', '*.log'] }, { name: 'All', patterns: ['*.*'] },
    ]);
    assert.deepEqual(filtersOf(['Odd']), [{ name: 'Odd', patterns: ['*.*'] }]);
    assert.deepEqual(filtersOf([]), []);
});

test('a folder shows its folders and the files a pattern matches, hidden ones left out', ()=>{
    /** @param {string} name @param {any} [more] */
    const entry = (name, more = {})=>({ name, isDirectory: false, size: 1, ...more });
    const entries = [entry('b.TXT'), entry('a.log'), entry('sub', { isDirectory: true }),
        entry('.', { isDirectory: true }), entry('..', { isDirectory: true }),
        entry('plain'), entry('c.txt', { hidden: true }), entry('A2', { isDirectory: true })];
    /** @param {string[]} patterns @param {boolean} [hidden] */
    const names = (patterns, hidden)=>matching(entries, patterns, hidden).map(found=>found.name);
    assert.deepEqual(names(['*.txt']), ['A2', 'sub', 'b.TXT']);
    assert.deepEqual(names(['*.txt', '*.LOG'], true), ['A2', 'sub', 'a.log', 'b.TXT', 'c.txt']);
    assert.deepEqual(names(['*.*']), ['A2', 'sub', 'a.log', 'b.TXT', 'plain']);
    assert.deepEqual(names(['pl?in']), ['A2', 'sub', 'plain']);
});

test('a dialog opens in the folder of the name it is given, else where it is told to', ()=>{
    const files = volumeOf(['C:\\Docs\\', 'C:\\Docs\\Old\\', 'C:\\Work\\'],
        { current: 'C:\\Work' });
    /** @param {any} request */
    const from = request=>startOf(files, request);
    assert.deepEqual(from({ name: 'C:\\Docs\\x.txt', directory: 'C:\\Docs\\Old' }),
        { folder: 'C:\\Docs', name: 'x.txt' });
    assert.deepEqual(from({ name: 'x.txt', directory: 'C:\\Docs\\Old' }),
        { folder: 'C:\\Docs\\Old', name: 'x.txt' });
    assert.deepEqual(from({ name: '', directory: 'C:\\Gone', last: 'C:\\Docs' }),
        { folder: 'C:\\Docs', name: '' });
    assert.deepEqual(from({ name: 'C:\\Gone\\x.txt' }), { folder: 'C:\\Work', name: 'x.txt' });
    assert.deepEqual(from({ name: 'C:\\Docs' }), { folder: 'C:\\', name: 'Docs' });
});
