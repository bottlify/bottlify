/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shlwapiMachine } from './memory.fixture.js';
import { charClass, compactPath } from './path.js';
import { argBytesOf } from '../../../system/signature.js';

const E_POINTER = 0x80004003;
const E_INVALIDARG = 0x80070057;
const ERROR_INVALID_PARAMETER = 87;

/** Both spellings of a call. */
const WIDTHS = /** @type {const} */ ([['A', false], ['W', true]]);

test('PathCreateFromUrl reads a file URL by its slashes, as Windows does', ()=>{
    // Wine's shlwapi test_PathCreateFromUrl, TEST_PATHFROMURL.
    const cases = [
        ['file:c:/foo/bar', 'c:\\foo\\bar'],
        ['file:c|/foo/bar', 'c:\\foo\\bar'],
        ['file:cx|/foo/bar', 'cx|\\foo\\bar'],
        ['file:c:foo/bar', 'c:foo\\bar'],
        ['file:c:/foo%20ba%2fr', 'c:\\foo ba/r'],
        ['file:foo%20ba%2fr', 'foo ba/r'],
        ['file:foo/bar/', 'foo\\bar\\'],
        ['file:/c:/foo/bar', 'c:\\foo\\bar'],
        ['file:\\c:/foo/bar', 'c:\\foo\\bar'],
        ['file:/cx|/foo/bar', '\\cx|\\foo\\bar'],
        ['file:/foo%20ba%2fr', '\\foo ba/r'],
        ['file://c:/foo/bar', 'c:\\foo\\bar'],
        ['file://c:/d:/foo/bar', 'c:\\d:\\foo\\bar'],
        ['file://c|/d|/foo/bar', 'c:\\d|\\foo\\bar'],
        ['file://cx|/foo/bar', '\\\\cx|\\foo\\bar'],
        ['file://c:/foo%20ba%2fr', 'c:\\foo%20ba%2fr'],
        ['file://c%3a/foo/../bar', '\\\\c:\\foo\\..\\bar'],
        ['file://foo%20ba%2fr', '\\\\foo ba/r'],
        ['file://localhost/c:/foo/bar', 'c:\\foo\\bar'],
        ['file://localhost/c:/foo%20ba%5Cr', 'c:\\foo ba\\r'],
        ['file://LocalHost/c:/foo/bar', 'c:\\foo\\bar'],
        ['file:\\\\localhost\\c:\\foo\\bar', 'c:\\foo\\bar'],
        ['file://incomplete', '\\\\incomplete'],
        ['file:///c:/foo/bar', 'c:\\foo\\bar'],
        ['File:///c:/foo/bar', 'c:\\foo\\bar'],
        ['file:///foo%20ba%2fr', '\\foo ba/r'],
        ['file:///localhost/c:/foo/bar', '\\localhost\\c:\\foo\\bar'],
        ['file:////c:/foo/bar', 'c:\\foo\\bar'],
        ['file:////c:/foo%20ba%2fr', 'c:\\foo%20ba%2fr'],
        ['file:////foo%20ba%2fr', '\\\\foo%20ba%2fr'],
        ['file://///c:/foo/bar', '\\\\c:\\foo\\bar'],
        ['file://///c:/foo%20ba%2fr', '\\\\c:\\foo ba/r'],
        ['file://////c:/foo/bar', '\\\\c:\\foo\\bar'],
        ['file:%2f%2flocalhost%2fc:/foo/bar', '//localhost/c:\\foo\\bar'],
        ['file:%5C%5Clocalhost%5Cc:/foo/bar', '\\\\localhost\\c:\\foo\\bar'],
        ['file://l%6fcalhost/c:/foo/bar', '\\\\localhostc:\\foo\\bar'],
        ['file://localhost:80/c:/foo/bar', '\\\\localhost:80c:\\foo\\bar'],
        ['file://host//c:/foo/bar', '\\\\host\\\\c:\\foo\\bar'],
        ['file://host/foo/bar', '\\\\host\\foo\\bar'],
        ['file:\\\\host\\c|\\foo\\bar', '\\\\hostc|\\foo\\bar'],
        ['file:\\%5Chost\\c:\\foo\\bar', '\\\\host\\c:\\foo\\bar'],
        ['file:\\\\host\\cx:\\foo\\bar', '\\\\host\\cx:\\foo\\bar'],
    ];
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        const call = m.fns[`PathCreateFromUrl${suffix}`];
        for (const [url, path] of cases)
        {
            const out = m.put('', wide, 0x800);
            const room = m.count(0x400);
            assert.equal(call.handler([m.put(url, wide), out, room, 0]), 0, url);
            assert.equal(m.read(out, wide).toLowerCase(), path.toLowerCase(), url);
            assert.equal(m.dwordAt(room), path.length, `${url}: the length written`);
            const small = m.count(2);
            assert.equal(call.handler([m.put(url, wide), out, small, 0]) >>> 0, E_POINTER);
            assert.equal(m.dwordAt(small), path.length + 1, 'the room it needs');
        }
        for (const url of ['c:\\foo\\bar', 'foo/bar', 'http://foo/bar'])
        {
            assert.equal(call.handler([m.put(url, wide), m.put('', wide), m.count(0x400), 0])
                >>> 0, E_INVALIDARG, url);
        }
        const kept = m.count(0xdeca);
        assert.equal(call.handler([m.put('file://foo', wide), 0, kept, 0]) >>> 0, E_INVALIDARG,
            'no buffer');
        assert.equal(m.dwordAt(kept), 0xdeca, 'and the count is not touched');
        assert.equal(argBytesOf(call), 16);
    }
});

test('PathIsURL wants a scheme of two characters or more', ()=>{
    // Wine's TEST_PATH_IS_URL.
    const cases = /** @type {[string, number][]} */ ([
        ['http://foo/bar', 1], ['c:\\foo\\bar', 0], ['c:/foo/bar', 0], ['foo://foo/bar', 1],
        ['foo\\bar', 0], ['foo.bar', 0], ['bogusscheme:', 1], ['http:partial', 1],
        ['www.winehq.org', 0], ['winehq.org', 0], ['https://winehq.org', 1],
        ['file://does_not_exist.txt', 1], ['about:blank', 1], ['HTTP://www.winehq.org', 1],
        [' http://www.winehq.org', 0], ['', 0],
    ]);
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        for (const [path, expected] of cases)
        {
            assert.equal(m.fns[`PathIsURL${suffix}`].handler([m.put(path, wide)]), expected, path);
        }
        assert.equal(m.fns[`PathIsURL${suffix}`].handler([0]), 0);
    }
});

test('PathCanonicalize resolves dots between backslashes only', ()=>{
    // Wine's test_PathCanonicalizeA.
    const cases = [
        ['', '\\'],
        ['C:\\', 'C:\\'],
        [' ', ' '],
        ['one\\two', 'one\\two'],
        ['C:\\one\\.\\..\\two\\three\\..', 'C:\\two'],
        ['C:\\one/two/three\\four/five\\six', 'C:\\one/two/three\\four/five\\six'],
        ['C:\\one/.\\two', 'C:\\one/.\\two'],
        ['C:\\one/.\\two\\..', 'C:\\one/.'],
        ['../../one/two/', '../../one/two/'],
        ['../../one/two/\\*', '../../one/two/\\*'],
        ['C:\\one/.\\..\\two/three\\..\\four/.five', 'C:\\four/.five'],
    ];
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        const call = m.fns[`PathCanonicalize${suffix}`];
        for (const [source, expected] of cases)
        {
            const out = m.put('test', wide);
            assert.equal(call.handler([out, m.put(source, wide)]), 1, source);
            assert.equal(m.read(out, wide), expected, source);
        }
        const out = m.put('test', wide);
        assert.equal(call.handler([out, 0]), 0, 'no source');
        assert.equal(m.read(out, wide), 'test');
        assert.equal(call.handler([0, m.put('C:\\', wide)]), 0, 'no destination');
        assert.deepEqual(m.errors, [ERROR_INVALID_PARAMETER, ERROR_INVALID_PARAMETER]);
        assert.equal(call.handler([out, m.put('a'.repeat(300), wide, 0x800)]), 0, 'too long');
    }
});

test('PathAddBackslash, PathRemoveExtension, PathStripToRoot and PathIsUNC in UTF-16', ()=>{
    // Wine's test_PathAddBackslash, in the wide spelling the ANSI tests mirror.
    const m = shlwapiMachine();
    let path = m.put('one\\two', true);
    assert.equal(m.fns.PathAddBackslashW.handler([path]), path + 8 * 2);
    assert.equal(m.read(path, true), 'one\\two\\');
    path = m.put('C:\\one\\', true);
    assert.equal(m.fns.PathAddBackslashW.handler([path]), path + 7 * 2, 'already there');
    path = m.put('', true);
    assert.equal(m.fns.PathAddBackslashW.handler([path]), path);
    assert.equal(m.read(path, true), '');
    assert.equal(m.fns.PathAddBackslashW.handler([m.put('a'.repeat(300), true, 0x800)]), 0);

    path = m.put('C:\\dir.d\\file.tar.gz', true);
    m.fns.PathRemoveExtensionW.handler([path]);
    assert.equal(m.read(path, true), 'C:\\dir.d\\file.tar');

    path = m.put('\\\\server\\share\\dir\\file', true);
    assert.equal(m.fns.PathStripToRootW.handler([path]), 1);
    assert.equal(m.read(path, true), '\\\\server\\share');
    path = m.put('dir\\file', true);
    assert.equal(m.fns.PathStripToRootW.handler([path]), 0);
    assert.equal(m.read(path, true), '');

    assert.equal(m.fns.PathIsUNCW.handler([m.put('\\\\server\\share', true)]), 1);
    assert.equal(m.fns.PathIsUNCW.handler([m.put('C:\\dir', true)]), 0);
    assert.equal(m.fns.PathIsUNCW.handler([0]), 0);
});

test('PathIsRoot is a lone backslash, a bare drive root, or a server and share', ()=>{
    const cases = /** @type {[string, number][]} */ ([
        ['\\', 1], ['C:\\', 1], ['C:', 0], ['C:\\dir', 0], ['\\\\server', 1],
        ['\\\\server\\', 1], ['\\\\server\\share', 1], ['\\\\server\\share\\', 0],
        ['\\\\server\\share\\dir', 0], ['dir', 0], ['', 0], ['\\dir', 0],
    ]);
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        for (const [path, expected] of cases)
        {
            assert.equal(m.fns[`PathIsRoot${suffix}`].handler([m.put(path, wide)]), expected,
                path);
        }
    }
});

test('PathRemoveBackslash drops a trailing backslash but that of a root, answering where it stood',
    ()=>{
        // Wine's shlwapi tests: the answer is the terminator that replaced it,
        // or the last character when it was kept.
        const cases = /** @type {[string, string, number][]} */ ([
            ['C:\\dir\\', 'C:\\dir', 6], ['C:\\dir', 'C:\\dir', 5],
            ['C:\\', 'C:\\', 2], ['\\', '\\', 0], ['', '', 0],
        ]);
        for (const [suffix, wide] of WIDTHS)
        {
            const m = shlwapiMachine();
            for (const [path, left, at] of cases)
            {
                const where = m.put(path, wide);
                assert.equal(m.fns[`PathRemoveBackslash${suffix}`].handler([where]),
                    where + at * (wide ? 2 : 1), path);
                assert.equal(m.read(where, wide), left, path);
            }
            assert.equal(m.fns[`PathRemoveBackslash${suffix}`].handler([0]), 0);
        }
    });

test('PathSkipRoot answers a pointer just past the root, or NULL', ()=>{
    const cases = /** @type {[string, number | null][]} */ ([
        ['C:\\dir\\file', 3], ['C:\\', 3], ['C:', null], ['C:dir', null], ['\\dir', null],
        ['\\\\server\\share\\dir', 15], ['\\\\server\\share', null], ['\\\\server', null],
        ['dir\\file', null],
    ]);
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        for (const [path, index] of cases)
        {
            const at = m.put(path, wide);
            assert.equal(m.fns[`PathSkipRoot${suffix}`].handler([at]),
                index === null ? 0 : at + index * (wide ? 2 : 1), path);
        }
    }
});

test('PathRemoveBlanks takes the spaces off both ends', ()=>{
    // Wine's test_PathRemoveBlanks.
    const cases = [['', ''], [' ', ''], ['test', 'test'], [' test', 'test'],
        ['  test', 'test'], ['test ', 'test'], ['test  ', 'test'], [' test  ', 'test'],
        ['  test ', 'test'], ['\ttest\t', '\ttest\t']];
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        for (const [path, expected] of cases)
        {
            const at = m.put(path, wide);
            m.fns[`PathRemoveBlanks${suffix}`].handler([at]);
            assert.equal(m.read(at, wide), expected, JSON.stringify(path));
        }
        m.fns[`PathRemoveBlanks${suffix}`].handler([0]);
    }
});

test('PathRemoveFileSpec cuts the last component, a root\'s backslash kept', ()=>{
    const cases = /** @type {[string, string, number][]} */ ([
        ['C:\\dir\\file', 'C:\\dir', 1], ['C:\\file', 'C:\\', 1], ['C:\\', 'C:\\', 0],
        ['C:\\dir\\', 'C:\\dir', 1], ['C:file', 'C:', 1], ['file', '', 1], ['\\file', '\\', 1],
        ['\\', '\\', 0], ['\\\\server\\share', '\\\\server', 1], ['\\\\server', '\\\\', 1],
        ['', '', 0], ['dir/file', '', 1],
    ]);
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        for (const [path, expected, answer] of cases)
        {
            const at = m.put(path, wide);
            assert.equal(m.fns[`PathRemoveFileSpec${suffix}`].handler([at]), answer, path);
            assert.equal(m.read(at, wide), expected, path);
        }
        assert.equal(m.fns[`PathRemoveFileSpec${suffix}`].handler([0]), 0);
    }
});

test('PathRenameExtension replaces or adds the extension, within MAX_PATH', ()=>{
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        const call = m.fns[`PathRenameExtension${suffix}`];
        let at = m.put('C:\\dir.d\\file.txt', wide);
        assert.equal(call.handler([at, m.put('.bak', wide)]), 1);
        assert.equal(m.read(at, wide), 'C:\\dir.d\\file.bak');
        at = m.put('C:\\dir.d\\file', wide);
        assert.equal(call.handler([at, m.put('.ini', wide)]), 1);
        assert.equal(m.read(at, wide), 'C:\\dir.d\\file.ini');
        at = m.put(`C:\\${'a'.repeat(254)}.x`, wide, 0x800);
        assert.equal(call.handler([at, m.put('.long', wide)]), 0, 'past MAX_PATH');
        assert.equal(m.read(at, wide), `C:\\${'a'.repeat(254)}.x`, 'untouched');
        assert.equal(call.handler([0, m.put('.x', wide)]), 0);
        assert.equal(argBytesOf(call), 8);
    }
});

test('PathFileExists asks the volume against the current directory', ()=>{
    /** @type {Record<string, boolean>} */
    const volume = { 'C:\\App': true, 'C:\\App\\game.exe': false };
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine({
            files: { stat: path=>(path in volume
                ? { exists: true, isDirectory: volume[path] } : null) },
            fullPath: path=>(/^[A-Za-z]:/.test(path) ? path : `C:\\App\\${path}`),
        });
        const call = m.fns[`PathFileExists${suffix}`];
        assert.equal(call.handler([m.put('C:\\App', wide)]), 1);
        assert.equal(call.handler([m.put('game.exe', wide)]), 1);
        assert.equal(call.handler([m.put('C:\\Missing', wide)]), 0);
        assert.equal(call.handler([0]), 0);
    }
    assert.equal(shlwapiMachine().fns.PathFileExistsW.handler([0x10000]), 0, 'no volume');
});

test('PathFileExists and PathIsDirectory answer FALSE for a path the volume refuses', ()=>{
    const refuse = ()=>{
        throw Object.assign(new Error('a tab is not a path'), { code: 'INVALID_PATH' });
    };
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine({ files: { stat: refuse }, fullPath: path=>path });
        for (const name of ['PathFileExists', 'PathIsDirectory'])
        {
            assert.equal(m.fns[`${name}${suffix}`].handler([m.put('\t', wide)]), 0, name);
        }
    }
    const broken = shlwapiMachine({ files: { stat: ()=>{ throw new TypeError('a bug'); } },
        fullPath: path=>path });
    assert.throws(()=>broken.fns.PathFileExistsA.handler([broken.put('x', false)]), TypeError,
        'a host bug still surfaces');
});

test('PathSearchAndQualify is kernel32\'s search, then its full path', ()=>{
    /** @type {string[]} */
    const calls = [];
    /** @type {any} */
    let m = null;
    /** @param {string} name @param {(args: number[]) => string | null} answer */
    const fake = (name, answer)=>({
        handler: (/** @type {number[]} */ args)=>{
            calls.push(name);
            const found = answer(args);
            const [buffer, room] = name.startsWith('Search') ? [args[4], args[3]]
                : [args[2], args[1]];
            if (found === null)
            {
                return 0;
            }
            if (found.length >= room)
            {
                return found.length + 1;
            }
            m.memory.set(name.endsWith('W') ? new Uint8Array(new Uint16Array(
                [...found, '\0'].map(c=>c.charCodeAt(0))).buffer) : new TextEncoder().encode(
                `${found}\0`), buffer);
            return found.length;
        },
    });
    const kernel32 = {
        SearchPathW: fake('SearchPathW', args=>(m.read(args[1], true) === 'win.ini'
            ? 'C:\\WINDOWS\\win.ini' : null)),
        GetFullPathNameW: fake('GetFullPathNameW', args=>`C:\\App\\${m.read(args[0], true)}`),
        SearchPathA: fake('SearchPathA', ()=>null),
        GetFullPathNameA: fake('GetFullPathNameA', args=>`C:\\App\\${m.read(args[0])}`),
    };
    m = shlwapiMachine({ library: name=>(name === 'KERNEL32.dll' ? kernel32 : undefined) });
    const out = m.put('', true, 0x400);
    assert.equal(m.fns.PathSearchAndQualifyW.handler([m.put('win.ini', true), out, 260]), 1);
    assert.equal(m.read(out, true), 'C:\\WINDOWS\\win.ini', 'found by the search');
    assert.deepEqual(calls, ['SearchPathW']);
    assert.equal(m.fns.PathSearchAndQualifyW.handler([m.put('foo', true), out, 260]), 1);
    assert.equal(m.read(out, true), 'C:\\App\\foo', 'not found: made full');
    assert.equal(m.fns.PathSearchAndQualifyW.handler([m.put('foo', true), out, 5]), 0,
        'a buffer too small');
    const narrow = m.put('', false, 0x400);
    assert.equal(m.fns.PathSearchAndQualifyA.handler([m.put('bar'), narrow, 260]), 1);
    assert.equal(m.read(narrow), 'C:\\App\\bar');
    assert.equal(shlwapiMachine().fns.PathSearchAndQualifyW.handler([0x10000, out, 260]), 0,
        'no kernel32 behind it');
});

test('PathIsRelative is false only for a path rooted at a backslash or a drive', ()=>{
    const cases = /** @type {[string, number][]} */ ([
        ['C:\\dir', 0], ['C:', 0], ['c:file', 0], ['\\dir', 0], ['\\\\server\\share', 0],
        ['dir\file', 1], ['.\file', 1], ['..', 1], ['', 1], ['file:x', 1],
    ]);
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        for (const [path, expected] of cases)
        {
            assert.equal(m.fns[`PathIsRelative${suffix}`].handler([m.put(path, wide)]), expected,
                path);
        }
        assert.equal(m.fns[`PathIsRelative${suffix}`].handler([0]), 1, 'NULL is relative');
    }
});

test('each path function declares the arguments it pops, in both spellings', ()=>{
    const { fns } = shlwapiMachine();
    const expected = /** @type {Record<string, number>} */ ({
        PathIsUNC: 4, PathRemoveExtension: 4, PathStripToRoot: 4, PathAddBackslash: 4,
        PathCanonicalize: 8, PathCreateFromUrl: 16, PathFileExists: 4, PathIsRoot: 4,
        PathIsURL: 4, PathRemoveBlanks: 4, PathRemoveFileSpec: 4, PathRenameExtension: 8,
        PathSearchAndQualify: 12, PathSkipRoot: 4, PathIsRelative: 4, PathCommonPrefix: 12,
        PathRelativePathTo: 20, PathRemoveBackslash: 4,
    });
    for (const [name, bytes] of Object.entries(expected))
    {
        assert.equal(argBytesOf(fns[`${name}A`]), bytes, `${name}A`);
        assert.equal(argBytesOf(fns[`${name}W`]), bytes, `${name}W`);
    }
});

test('PathCompactPath cuts the directories, then the name, behind an ellipsis', ()=>{
    // Six pixels a character, as a fixed-pitch font measures.
    const width = (/** @type {string} */ text)=>text.length * 6;
    const path = 'C:\\Program Files\\Infogrames\\Desperados\\setup.exe';
    assert.equal(compactPath(path, path.length * 6, width), path, 'it fits as it is');
    assert.equal(compactPath(path, 30 * 6, width), 'C:\\Program Files\\...\\setup.exe');
    assert.equal(compactPath(path, 12 * 6, width), '...setup.exe',
        'the name is kept whole while it fits behind the ellipsis');
    assert.equal(compactPath(path, 8 * 6, width), '...setup');
    assert.equal(compactPath(path, 2 * 6, width), '..', 'not even the ellipsis fits');
});

test('PathCommonPrefix shares whole components, a drive root keeping its backslash', ()=>{
    const cases = /** @type {[string, string, string][]} */ ([
        ['C:\\a\\b', 'c:\\A\\c', 'C:\\a'], ['C:\\a', 'C:\\b', 'C:\\'], ['C:\\ab', 'C:\\a', 'C:\\'],
        ['C:\\a\\', 'C:\\a', 'C:\\a'], ['C:\\a', 'D:\\a', ''], ['\\\\s\\x', 'C:\\x', ''],
        ['\\\\s\\x\\y', '\\\\s\\x\\z', '\\\\s\\x'], ['', 'C:\\', ''],
    ]);
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        for (const [one, two, expected] of cases)
        {
            const out = m.put(' '.repeat(16), wide);
            const answer = m.fns[`PathCommonPrefix${suffix}`]
                .handler([m.put(one, wide), m.put(two, wide), out]);
            assert.equal(answer, expected.length, `${one} ${two}`);
            assert.equal(m.read(out, wide), expected, `${one} ${two}`);
        }
    }
});

test('PathRelativePathTo steps out of the rest of the source, then into the target', ()=>{
    const DIRECTORY = 0x10;
    const cases = /** @type {[string, number, string, number, string, number][]} */ ([
        ['C:\\A\\B\\C', DIRECTORY, 'C:\\A\\D\\E', DIRECTORY, '..\\..\\D\\E', 1],
        ['C:\\A\\B\\file.txt', 0, 'C:\\A\\D\\x.dat', 0, '..\\D\\x.dat', 1],
        ['C:\\A', DIRECTORY, 'c:\\a\\B\\x', 0, '.\\B\\x', 1],
        ['C:\\A\\B', DIRECTORY, 'C:\\A', DIRECTORY, '..', 1],
        ['C:\\A', DIRECTORY, 'D:\\A', DIRECTORY, '', 0],
    ]);
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        for (const [from, fromAttributes, to, toAttributes, expected, answer] of cases)
        {
            const out = m.put('stale', wide);
            assert.equal(m.fns[`PathRelativePathTo${suffix}`].handler(
                [out, m.put(from, wide), fromAttributes, m.put(to, wide), toAttributes]),
            answer, `${from} ${to}`);
            assert.equal(m.read(out, wide), expected, `${from} ${to}`);
        }
    }
});

test('PathAddExtension adds only where there is none, ".exe" for an empty one', ()=>{
    const cases = /** @type {[string, string, string, number][]} */ ([
        ['C:\\dir\\file', '.txt', 'C:\\dir\\file.txt', 1], ['file.dat', '.txt', 'file.dat', 0],
        ['dir.d\\file', '.txt', 'dir.d\\file.txt', 1], ['file', '', 'file.exe', 1],
        ['', '.txt', '.txt', 1],
    ]);
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        for (const [path, extension, expected, answer] of cases)
        {
            const at = m.put(path, wide);
            const added = m.put(extension, wide);
            assert.equal(m.fns[`PathAddExtension${suffix}`].handler([at, added]), answer, path);
            assert.equal(m.read(at, wide), expected, path);
        }
        const bare = m.put('name', wide);
        assert.equal(m.fns[`PathAddExtension${suffix}`].handler([bare, 0]), 1);
        assert.equal(m.read(bare, wide), 'name.exe');
        const long = m.put('a'.repeat(256), wide);
        assert.equal(m.fns[`PathAddExtension${suffix}`].handler([long, m.put('.txt', wide)]), 0);
        assert.equal(m.fns[`PathAddExtension${suffix}`].handler([0, bare]), 0);
        assert.equal(argBytesOf(m.fns[`PathAddExtension${suffix}`]), 8);
    }
});

test('PathMakePretty, PathUnquoteSpaces, PathUndecorate, PathGetDriveNumber, PathBuildRoot', ()=>{
    // Wine's test_PathMakePretty, test_PathUnquoteSpaces, test_PathUndecorate,
    // test_PathGetDriveNumber and test_PathBuildRootA.
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        /** @param {string} name @param {string} text */
        const apply = (name, text)=>{
            const at = m.put(text, wide);
            const answer = m.fns[`${name}${suffix}`].handler([at]);
            return [answer, m.read(at, wide)];
        };
        assert.deepEqual(apply('PathMakePretty', 'C:\\A LONG NAME.TXT'),
            [1, 'C:\\a long name.txt']);
        assert.deepEqual(apply('PathMakePretty', 'TEST'), [1, 'Test']);
        assert.deepEqual(apply('PathMakePretty', 'C:\\Mixed'), [0, 'C:\\Mixed']);
        for (const [text, expected] of [['"abcdef"', 'abcdef'], ['"abcdef', '"abcdef'],
            ['""abcdef""', '"abcdef"'], ['"abc"def"', 'abc"def'], ['"', ''], ['""', '']])
        {
            assert.equal(apply('PathUnquoteSpaces', text)[1], expected, text);
        }
        for (const [text, expected] of [['c:\\test\\a[123].txt', 'c:\\test\\a.txt'],
            ['c:\\test\\a[123]', 'c:\\test\\a'], ['c:\\test\\a.txt[123]', 'c:\\test\\a.txt[123]'],
            ['c:\\test\\a[12a].txt', 'c:\\test\\a[12a].txt'],
            ['c:\\test\\[123]', 'c:\\test\\[123]'],
            ['a[]', 'a'], ['[123]', '[123]']])
        {
            assert.equal(apply('PathUndecorate', text)[1], expected, text);
        }
        assert.equal(apply('PathGetDriveNumber', 'a:\\test.file')[0], 0);
        assert.equal(apply('PathGetDriveNumber', 'file:///c:\\x')[0], -1);
        assert.equal(apply('PathGetDriveNumber', '\\\\?\\C:\\dir')[0], wide ? 2 : -1,
            'the prefix is the wide spelling\'s');
        assert.equal(m.fns[`PathGetDriveNumber${suffix}`].handler([0]), -1);
        const root = m.put('aaaaaaaaa', wide);
        assert.equal(m.fns[`PathBuildRoot${suffix}`].handler([root, 25]), root);
        assert.equal(m.read(root, wide), 'Z:\\');
        const left = m.put('aaaaaaaaa', wide);
        assert.equal(m.fns[`PathBuildRoot${suffix}`].handler([left, 26]), left);
        assert.equal(m.read(left, wide), 'aaaaaaaaa');
    }
});

test('PathIsValidChar answers a character\'s classes, past ASCII other valid', ()=>{
    const m = shlwapiMachine();
    // Wine's SHELL_charclass, against Windows.
    for (const [c, classes] of /** @type {[string, number][]} */ ([[' ', 0x80], ['"', 0x200],
        ['*', 0x2], [',', 0x40], ['.', 0x4], ['/', 0], [':', 0x10], [';', 0x20], ['<', 0],
        ['?', 0x1], ['\\', 0x8], ['|', 0], ['a', 0xffffffff], ['0', 0x100], ['~', 0x100]]))
    {
        assert.equal(charClass(c.charCodeAt(0)), classes, c);
    }
    assert.equal(charClass(0x1f), 0);
    assert.equal(charClass(0x7f), 0x100);
    assert.equal(m.fns.PathIsValidCharA.handler([0x2a, 0x2]), 1);
    assert.equal(m.fns.PathIsValidCharA.handler([0x2a, 0x4]), 0);
    assert.equal(m.fns.PathIsValidCharW.handler([0x3042, 0x100]), 1);
});

test('PathUnExpandEnvStrings puts the longest variable back, or leaves the buffer', ()=>{
    /** @type {any} */
    let kernel32 = null;
    const m = shlwapiMachine({ library: name=>(name === 'KERNEL32.dll' ? kernel32 : undefined) });
    const block = m.put(['SystemRoot=C:\\WINDOWS', 'SystemDrive=C:', 'COMPUTERNAME=C:\\WINDOWS\\X',
        ''].join('\u0000'), true);
    kernel32 = { GetEnvironmentStringsW: { handler: ()=>block },
        FreeEnvironmentStringsW: { handler: ()=>1 } };
    const out = m.put('xx', false, 0x80);
    assert.equal(m.fns.PathUnExpandEnvStringsA.handler(
        [m.put('C:\\WINDOWS\\system32', false), out, 0x80]), 1);
    assert.equal(m.read(out, false), '%SystemRoot%\\system32');
    assert.equal(m.fns.PathUnExpandEnvStringsA.handler([m.put('C:C:', false), out, 0x80]), 1);
    assert.equal(m.read(out, false), '%SystemDrive%C:');
    const kept = m.put('xx', false, 0x80);
    assert.equal(m.fns.PathUnExpandEnvStringsA.handler(
        [m.put('C:\\WINDOWS\\system32', false), kept, 13]), 0, 'no room');
    assert.equal(m.read(kept, false), 'xx', 'and the buffer as it was');
    assert.equal(m.fns.PathUnExpandEnvStringsW.handler([m.put('path', true), out, 0x40]), 0);
    assert.equal(m.fns.PathUnExpandEnvStringsA.handler(
        [m.put('C:\\WINDOWSX', false), out, 0x80]), 1, 'not at a separator: the drive');
    assert.equal(m.read(out, false), '%SystemDrive%\\WINDOWSX');
});

test('PathQuoteSpaces quotes a path with a space; PathCompactPathEx cuts one to a length', ()=>{
    for (const [suffix, wide] of WIDTHS)
    {
        const m = shlwapiMachine();
        const quoted = m.put('C:\\Program Files\\a.exe', wide);
        assert.equal(m.fns[`PathQuoteSpaces${suffix}`].handler([quoted]), 1);
        assert.equal(m.read(quoted, wide), '"C:\\Program Files\\a.exe"');
        const plain = m.put('C:\\dir\\a.exe', wide);
        assert.equal(m.fns[`PathQuoteSpaces${suffix}`].handler([plain]), 0, 'no space');
        assert.equal(m.read(plain, wide), 'C:\\dir\\a.exe');

        const source = m.put('C:\\Program Files\\Futuremark\\setup.exe', wide);
        const out = m.put(' '.repeat(64), wide);
        assert.equal(m.fns[`PathCompactPathEx${suffix}`].handler([out, source, 20, 0]), 1);
        const cut = m.read(out, wide);
        assert.equal(cut.length, 19, 'in the characters given, its terminator among them');
        assert.ok(cut.endsWith('...\\setup.exe'), cut);
        assert.equal(m.fns[`PathCompactPathEx${suffix}`].handler([out, source, 64, 0]), 1);
        assert.equal(m.read(out, wide), 'C:\\Program Files\\Futuremark\\setup.exe',
            'it fits whole');
        assert.equal(m.fns[`PathCompactPathEx${suffix}`].handler([out, source, 20, 1]), 0,
            'no flags are defined');
    }
});

test('PathGetArgs and PathRemoveArgs split a command line at its first space outside quotes',
    ()=>{
        // Wine's test_PathGetArgs and the .NET Framework 4.5 setups' engine,
        // which takes its own command line apart so.
        const m = shlwapiMachine();
        for (const wide of [false, true])
        {
            const unit = wide ? 2 : 1;
            const spell = wide ? 'W' : 'A';
            const line = m.put('"C:\\Program Files\\a.exe" /q /norestart', wide);
            assert.equal(m.fns[`PathGetArgs${spell}`].handler([line]), line + 25 * unit);
            const bare = m.put('C:\\a.exe', wide);
            assert.equal(m.fns[`PathGetArgs${spell}`].handler([bare]), bare + 8 * unit);
            m.fns[`PathRemoveArgs${spell}`].handler([line]);
            assert.equal(m.read(line, wide), '"C:\\Program Files\\a.exe"');
            const trailing = m.put('C:\\a.exe ', wide);
            m.fns[`PathRemoveArgs${spell}`].handler([trailing]);
            assert.equal(m.read(trailing, wide), 'C:\\a.exe');
            m.fns[`PathRemoveArgs${spell}`].handler([bare]);
            assert.equal(m.read(bare, wide), 'C:\\a.exe');
        }
    });

test('PathIsSameRoot is whether the second path begins with the first one\'s root', ()=>{
    const m = shlwapiMachine();
    for (const wide of [false, true])
    {
        const call = (/** @type {string} */ one, /** @type {string} */ other)=>
            m.fns[`PathIsSameRoot${wide ? 'W' : 'A'}`]
                .handler([m.put(one, wide), m.put(other, wide)]);
        assert.equal(call('C:\\Windows\\a', 'c:\\temp'), 1);
        assert.equal(call('C:\\', 'C:'), 1);
        assert.equal(call('C:\\a', 'D:\\a'), 0);
        assert.equal(call('\\\\server\\share\\a', '\\\\server\\share\\b'), 1);
        assert.equal(call('\\\\server\\share\\a', '\\\\server\\other'), 0);
        assert.equal(call('relative', 'relative'), 0);
    }
});

/** A machine over a small volume; kernel32's attributes and directories faked from it. */
function onVolume(/** @type {Record<string, number>} */ volume){
    /** @type {any} */
    let m = null;
    const kernel32 = {
        GetFileAttributesA: { sig: 'DWORD GetFileAttributesA(LPCSTR)',
            handler: (/** @type {number[]} */ [at])=>
                volume[m.read(at)] ?? 0xffffffff },
        GetFileAttributesW: { sig: 'DWORD GetFileAttributesW(LPCWSTR)',
            handler: (/** @type {number[]} */ [at])=>
                volume[m.read(at, true)] ?? 0xffffffff },
        SetFileAttributesW: { handler: (/** @type {number[]} */ [at, value])=>{
            volume[m.read(at, true)] = value;
            return 1;
        } },
        GetSystemDirectoryW: { handler: (/** @type {number[]} */ [at])=>{
            m.memory.set(new Uint8Array([...'C:\\Windows\\system32\0']
                .flatMap(unit=>[unit.charCodeAt(0), 0])), at);
            return 19;
        } },
        GetWindowsDirectoryW: { handler: (/** @type {number[]} */ [at])=>{
            m.memory.set(new Uint8Array([...'C:\\Windows\0'].flatMap(unit=>[unit.charCodeAt(0),
                0])), at);
            return 10;
        } },
    };
    m = shlwapiMachine({
        files: { stat: (/** @type {string} */ path)=>(path in volume
            ? { exists: true, isDirectory: (volume[path] & 0x10) !== 0 } : null) },
        fullPath: (/** @type {string} */ path)=>(/^[A-Za-z]:/.test(path) ? path
            : `C:\\App\\${path}`),
        library: (/** @type {string} */ name)=>(name === 'KERNEL32.dll' ? kernel32 : undefined),
    });
    return m;
}

test('PathFileExistsDefExt adds the first extension asked for that is there', ()=>{
    // Wine's path test: .pif .com .exe .bat .lnk .cmd, by the bits of dwWhich.
    const m = onVolume({ 'C:\\App\\tool.exe': 0x20, 'C:\\App\\tool.bat': 0x20,
        'C:\\App\\plain': 0x20 });
    for (const [suffix, wide] of WIDTHS)
    {
        const call = (/** @type {string} */ path, /** @type {number} */ which)=>{
            const at = m.put(path, wide, 0x400);
            return [m.fns[`PathFileExistsDefExt${suffix}`].handler([at, which]), m.read(at, wide)];
        };
        assert.deepEqual(call('C:\\App\\tool', 0xc), [1, 'C:\\App\\tool.exe'], '.exe before .bat');
        assert.deepEqual(call('C:\\App\\tool', 0x8), [1, 'C:\\App\\tool.bat']);
        assert.deepEqual(call('C:\\App\\tool', 0x1), [0, 'C:\\App\\tool']);
        assert.deepEqual(call('C:\\App\\plain', 0), [1, 'C:\\App\\plain'], 'no bits: as it is');
        assert.deepEqual(call('C:\\App\\tool.txt', 0x4), [0, 'C:\\App\\tool.txt'],
            'an extension of its own is not added to');
    }
});

test('PathFindOnPath looks in the caller\'s directories, then the system\'s', ()=>{
    const m = onVolume({ 'C:\\Extra\\one.exe': 0x20, 'C:\\Windows\\system32\\two.exe': 0x20,
        'C:\\Windows\\three.exe': 0x20, 'C:\\Windows\\system32\\four.exe': 0x20 });
    const list = m.put('', false, 16);
    m.view.setUint32(list, m.put('C:\\Extra', true), true);
    m.view.setUint32(list + 4, 0, true);
    for (const [name, found] of [['one.exe', 'C:\\Extra\\one.exe'],
        ['two.exe', 'C:\\Windows\\system32\\two.exe'], ['three.exe', 'C:\\Windows\\three.exe']])
    {
        const at = m.put(name, true, 0x400);
        assert.equal(m.fns.PathFindOnPathW.handler([at, list]), 1, name);
        assert.equal(m.read(at, true), found);
    }
    const bare = m.put('four', true, 0x400);
    assert.equal(m.fns.PathFindOnPathExW.handler([bare, 0, 0x4]), 1, 'with .exe added');
    assert.equal(m.read(bare, true), 'C:\\Windows\\system32\\four.exe');
    assert.equal(m.fns.PathFindOnPathW.handler([m.put('none.exe', true, 0x400), list]), 0);
});

test('the path predicates answer as Wine\'s path test has Windows answer them', ()=>{
    const m = shlwapiMachine();
    for (const [suffix, wide] of WIDTHS)
    {
        /** @param {string} name @param {string[]} texts */
        const call = (name, ...texts)=>m.fns[`${name}${suffix}`].handler(texts.map(text=>
            m.put(text, wide)));
        assert.equal(call('PathIsFileSpec', 'file.txt'), 1);
        assert.equal(call('PathIsFileSpec', 'dir\\file.txt'), 0);
        assert.equal(call('PathIsFileSpec', 'c:file'), 0);
        assert.equal(call('PathIsLFNFileSpec', 'FILE.TXT'), 0);
        assert.equal(call('PathIsLFNFileSpec', 'longername.txt'), 1);
        assert.equal(call('PathIsLFNFileSpec', 'a.b.c'), 1);
        assert.equal(call('PathIsLFNFileSpec', 'a b'), 1);
        assert.equal(call('PathIsLFNFileSpec', 'name.html'), 1);
        assert.equal(call('PathIsNetworkPath', '\\\\server\\share'), 1);
        assert.equal(call('PathIsNetworkPath', 'C:\\local'), 0);
        assert.equal(call('PathIsPrefix', 'C:\\dir', 'C:\\dir\\file'), 1);
        assert.equal(call('PathIsPrefix', 'C:\\di', 'C:\\dir\\file'), 0);
        assert.equal(call('PathIsUNCServer', '\\\\server'), 1);
        assert.equal(call('PathIsUNCServer', '\\\\server\\share'), 0);
        assert.equal(call('PathIsUNCServerShare', '\\\\server\\share'), 1);
        assert.equal(call('PathIsUNCServerShare', '\\\\server\\share\\dir'), 0);
        const next = m.put('c:\\foo\\bar', wide);
        assert.equal(m.fns[`PathFindNextComponent${suffix}`].handler([next]),
            next + 3 * (wide ? 2 : 1));
        const single = m.put('foo', wide);
        assert.equal(m.fns[`PathFindNextComponent${suffix}`].handler([single]),
            single + 3 * (wide ? 2 : 1), 'the terminator');
        assert.equal(m.fns[`PathFindNextComponent${suffix}`].handler([m.put('', wide)]), 0);
    }
});

test('PathGetCharType classes each character; PathParseIconLocation splits off the index', ()=>{
    const m = shlwapiMachine();
    const type = (/** @type {string} */ char)=>m.fns.PathGetCharTypeW.handler([
        char.charCodeAt(0)]);
    assert.equal(type('a'), 3, 'long and short');
    assert.equal(type(' '), 1, 'long only');
    assert.equal(type(';'), 1);
    assert.equal(type('*'), 4);
    assert.equal(type('\\'), 8);
    assert.equal(type('|'), 0);
    assert.equal(m.fns.PathGetCharTypeA.handler([0x3a]), 8);
    for (const [suffix, wide] of WIDTHS)
    {
        const at = m.put(' "C:\\a b\\x.dll" ,3', wide);
        assert.equal(m.fns[`PathParseIconLocation${suffix}`].handler([at]), 3);
        assert.equal(m.read(at, wide), 'C:\\a b\\x.dll');
        const plain = m.put('icon.ico', wide);
        assert.equal(m.fns[`PathParseIconLocation${suffix}`].handler([plain]), 0);
        assert.equal(m.read(plain, wide), 'icon.ico');
    }
});

test('in a 64-bit process PathFindSuffixArray reads its array of pointers at eight', ()=>{
    const m = shlwapiMachine({ pointerSize: 8 });
    const list = m.put('', false, 16);
    const suffix = m.put('.TXT');
    m.base.guest.setPtr(list, m.put('.doc'));
    m.base.guest.setPtr(list + 8, suffix);
    assert.equal(m.fns.PathFindSuffixArrayA.handler([m.put('notes.txt'), list, 2]), suffix);
});

test('PathFindSuffixArray, PathMatchSpecEx and the URL slash helpers', ()=>{
    const m = shlwapiMachine();
    const list = m.put('', false, 16);
    const suffix = m.put('.TXT');
    m.view.setUint32(list, m.put('.doc'), true);
    m.view.setUint32(list + 4, suffix, true);
    assert.equal(m.fns.PathFindSuffixArrayA.handler([m.put('notes.txt'), list, 2]), suffix);
    assert.equal(m.fns.PathFindSuffixArrayA.handler([m.put('notes.bin'), list, 2]), 0);
    assert.equal(m.fns.PathMatchSpecExA.handler([m.put('a.txt'), m.put('*.doc; *.txt'), 1]), 0,
        'S_OK in a list');
    assert.equal(m.fns.PathMatchSpecExA.handler([m.put('a.txt'), m.put('*.doc; *.txt'), 0]), 1,
        'S_FALSE: one mask, the semicolon its own');
    assert.equal(m.fns.PathMatchSpecExW.handler([m.put('a.txt', true), m.put('*.doc; *.txt', true),
        0x10001]), 1, 'the space kept');
    const url = m.put('//server/x');
    assert.equal(m.fns.PathSkipLeadingSlashesA.handler([url]), url + 2);
    const fixed = m.put('c:/dir/file', true);
    m.fns.FixSlashesAndColonW.handler([fixed]);
    assert.equal(m.read(fixed, true), 'c|\\dir\\file');
});

test('PathIsContentType reads the extension\'s type; PathSetDlgItemPath sets the item', ()=>{
    /** @type {any} */
    let m = null;
    /** @type {any[]} */
    const asked = [];
    /** @type {string[]} */
    const set = [];
    const advapi32 = {
        RegGetValueW: { handler: (/** @type {number[]} */ [root, key, value, , , data])=>{
            asked.push([root >>> 0, m.read(key, true), m.read(value, true)]);
            if (m.read(key, true) !== '.txt')
            {
                return 2;
            }
            m.memory.set(new Uint8Array([...'text/plain\0'].flatMap(unit=>[unit.charCodeAt(0),
                0])), data);
            return 0;
        } },
    };
    const user32 = {
        GetDlgItem: { handler: ()=>0x5000 },
        GetClientRect: { handler: (/** @type {number[]} */ [, rect])=>{
            m.view.setUint32(rect + 8, 40, true);
            return 1;
        } },
        SetWindowTextW: { handler: (/** @type {number[]} */ [, text])=>{
            set.push(m.read(text, true));
            return 1;
        } },
    };
    m = shlwapiMachine({
        library: (/** @type {string} */ name)=>(name === 'ADVAPI32.dll' ? advapi32
            : name === 'USER32.dll' ? user32 : undefined),
        textWidth: (/** @type {number} */ hdc, /** @type {string} */ text)=>text.length * 4,
    });
    assert.equal(m.fns.PathIsContentTypeW.handler([m.put('a.txt', true),
        m.put('TEXT/PLAIN', true)]), 1);
    assert.deepEqual(asked[0], [0x80000000, '.txt', 'Content Type']);
    assert.equal(m.fns.PathIsContentTypeA.handler([m.put('a.bin'), m.put('text/plain')]), 0);
    m.fns.PathSetDlgItemPathW.handler([0x4000, 7, m.put('C:\\Program Files\\Game\\setup.exe',
        true)]);
    assert.equal(set.length, 1);
    assert.ok(set[0].length * 4 <= 40 && set[0].includes('...'), `shortened: ${set[0]}`);
});

test('PathFileExistsAndAttributes and the system folder calls go by the attributes', ()=>{
    const m = onVolume({ 'C:\\Dir': 0x10, 'C:\\File': 0x20 });
    const out = m.count(0);
    assert.equal(m.fns.PathFileExistsAndAttributesW.handler([m.put('C:\\Dir', true), out]), 1);
    assert.equal(m.dwordAt(out), 0x10);
    assert.equal(m.fns.PathFileExistsAndAttributesA.handler([m.put('C:\\None'), out]), 0);
    assert.equal(m.dwordAt(out), 0xffffffff);
    assert.equal(m.fns.PathIsSystemFolderW.handler([m.put('C:\\Dir', true), 0]), 0);
    assert.equal(m.fns.PathMakeSystemFolderW.handler([m.put('C:\\Dir', true)]), 1);
    assert.equal(m.fns.PathIsSystemFolderW.handler([m.put('C:\\Dir', true), 0]), 1);
    assert.equal(m.fns.PathUnmakeSystemFolderW.handler([m.put('C:\\Dir', true)]), 1);
    assert.equal(m.fns.PathIsSystemFolderW.handler([m.put('C:\\Dir', true), 0]), 0);
    assert.equal(m.fns.PathMakeSystemFolderW.handler([m.put('C:\\File', true)]), 0,
        'a file is no folder');
    assert.equal(m.fns.PathIsSystemFolderA.handler([0, 0x14]), 1, 'the attributes given');
});
