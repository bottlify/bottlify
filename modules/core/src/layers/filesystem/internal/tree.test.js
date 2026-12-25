/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PIECE_SIZE } from './memory-store.js';
import { createMemoryStore } from './memory-store.fixture.js';
import { createPageFile, createPageFileStore } from './page-file.js';
import { pieceSpace } from './page-space.fixture.js';
import { createOverlay } from './tree.js';
import { ErrorCode } from './errors.js';
import { cacheSpace } from '../../cache/module.js';

/** @param {string} text */
const bytes = text=>Uint8Array.from([...text].map(character=>character.charCodeAt(0)));

/** @param {Uint8Array} data */
const text = data=>[...data].map(byte=>String.fromCharCode(byte)).join('');

/**
 * A source holding an installation, and an empty writable layer over it -- the
 * shape every mounted drive has before the program has written anything.
 */
function mounted(){
    const source = createMemoryStore({
        'Game': null,
        'Game\\Data': null,
        'Game\\Data\\Config.WTF': 'source',
        'Game\\Setup.EXE': 'binary',
        'Readme.TXT': 'read me',
    });
    const writable = createMemoryStore();
    return { source, writable, tree: createOverlay({ source, writable }) };
}

/** The reparse tags the tests set: a junction's and a symbolic link's. */
const MOUNT_POINT = 0xa0000003;
const SYMLINK = 0xa000000c;

test('a name past 255 UTF-16 units is made by no create, and 255 is a name', ()=>{
    // NTFS holds a component of at most 255 units (MS-FSCC 2.1.5.2): a file,
    // a directory, a move's or a link's target longer is INVALID_PATH, with
    // nothing in either layer.
    const { tree, writable } = mounted();
    const long = 'n'.repeat(256);
    const longest = 'n'.repeat(255);
    const refused = (/** @type {() => unknown} */ make, /** @type {string} */ what)=>
        assert.throws(make, { code: 'INVALID_PATH' }, what);
    tree.createFile(['Game', 'Saved.DAT']);
    refused(()=>tree.createFile(['Game', long]), 'a file');
    refused(()=>tree.createDirectory(['Game', long]), 'a directory');
    refused(()=>tree.createDirectory([long, 'Inner']), 'one under it');
    refused(()=>tree.moveFile(['Game', 'Saved.DAT'], ['Game', long]), 'a move');
    refused(()=>tree.link(['Game', 'Saved.DAT'], ['Game', long]), 'a link');
    assert.ok(tree.stat(['Game', 'Saved.DAT']), 'the file where it was');
    assert.ok(writable.list().every(({ path })=>path.split('\\').every(name=>name.length < 256)),
        'nothing made');

    tree.createFile(['Game', longest]);
    assert.equal(tree.createDirectory(['Game', `d${longest.slice(1)}`]), true);
    assert.equal(tree.moveFile(['Game', 'Saved.DAT'], ['Game', `m${longest.slice(1)}`]), true);
    assert.equal(tree.link(['Game', longest], ['Game', `l${longest.slice(1)}`]).links, 2);
});

test('both layers are one volume, and case is no obstacle to finding a file', ()=>{
    const { tree } = mounted();

    assert.equal(tree.stat(['Game', 'Data', 'Config.WTF'])?.size, 6);
    // The lookup a program actually makes: it wrote Config.WTF and now asks
    // for config.wtf.
    assert.equal(tree.stat(['game', 'data', 'config.wtf'])?.size, 6);
    assert.equal(tree.stat(['GAME', 'DATA'])?.directory, true);
    assert.equal(tree.stat(['Game', 'Missing']), null);
});

test('a name is one name as Windows\' case table folds it, and no other', ()=>{
    // NTFS compares through the upcase table: ÿ and Ÿ are one name, but the
    // Kelvin sign is not k (JavaScript's lower case makes them one), nor the
    // dotless i i, nor final sigma sigma.
    const { tree } = mounted();
    for (const name of ['ÿ.txt', 'k.txt', 'i.txt', 'σ.txt'])
    {
        tree.createFile(['Game', name]);
    }
    assert.ok(tree.stat(['Game', 'Ÿ.TXT']));
    for (const name of ['\u212a.txt', 'ı.txt', 'ς.txt'])
    {
        assert.equal(tree.stat(['Game', name]), null, name);
        tree.createFile(['Game', name]);
    }
    assert.equal(tree.list(['Game']).length, 9, 'seven names of the session, two of the source');
});

test('enumeration reports the case a name was created with', ()=>{
    const { tree } = mounted();

    const names = tree.list(['game', 'data']).map(entry=>entry.name);
    assert.deepEqual(names, ['Config.WTF'],
        'asking in lower case does not make the listing lower case');
    assert.deepEqual(tree.list([]).map(entry=>entry.name).sort(), ['Game', 'Readme.TXT']);
});

test('enumeration lists a directory in NTFS\'s order, whichever layer a name is in', ()=>{
    const { tree } = mounted();
    for (const name of ['b.txt', '_x', 'a_b', 'ab', 'Zeta', 'straße'])
    {
        tree.createFile(['Game', name]);
    }

    // Upper-cased, '.' (0x2e) before letters, letters before '_' (0x5f); the
    // source's Data and Setup.EXE among the session's names, not before them.
    assert.deepEqual(tree.list(['Game']).map(entry=>entry.name),
        ['ab', 'a_b', 'b.txt', 'Data', 'Setup.EXE', 'straße', 'Zeta', '_x']);
});

test('enumeration filters by the wildcard pattern it was given', ()=>{
    const { tree } = mounted();

    assert.deepEqual(tree.list(['Game'], '*.exe').map(entry=>entry.name), ['Setup.EXE']);
    assert.deepEqual(tree.list(['Game'], '*.').map(entry=>entry.name), ['Data']);
    assert.deepEqual(tree.list(['Game'], '*.*').map(entry=>entry.name).sort(),
        ['Data', 'Setup.EXE'], 'a directory with no dot in its name is still matched by *.*');
});

test('a read comes from the source until a write moves the file up', ()=>{
    const { source, writable, tree } = mounted();
    const at = ['Game', 'Data', 'Config.WTF'];

    assert.equal(text(tree.read(at, 0, 6)), 'source');
    assert.equal(writable.stat('Game\\Data\\Config.WTF'), null, 'nothing is copied up early');

    // The copy-on-write moment: one byte written, and the whole file is now
    // the writable layer's, with the bytes it had before still in place.
    tree.write(at, 6, bytes('+more'));

    assert.equal(text(tree.read(at, 0, 32)), 'source+more');
    assert.equal(writable.stat('Game\\Data\\Config.WTF')?.size, 11);
    assert.equal(text(source.read('Game\\Data\\Config.WTF', 0, 32)), 'source',
        'the source is never written to');
    // The directories above it had to be created in the writable layer first.
    assert.equal(writable.stat('Game\\Data')?.directory, true);
});

test('a source\'s file is as long as it was listed, the source not asked again', ()=>{
    const { source, writable } = mounted();
    const tree = createOverlay({ writable, source: { ...source,
        stat: ()=>assert.fail('asked again') } });
    const config = ['Game', 'Data', 'Config.WTF'];
    assert.equal(tree.stat(config)?.size, 6);
    assert.equal(tree.stat(['game', 'data'])?.size, 0);
    tree.truncate(config, 4);
    assert.equal(text(tree.read(config, 0, 9)), 'sour');
    assert.equal(tree.stat(config)?.size, 4, 'and one written over, as long as it is now');
    tree.moveFile(['Readme.TXT'], ['Game', 'Moved.TXT']);
    assert.equal(tree.stat(['Game', 'Moved.TXT'])?.size, 7);
});

test('a write past the end extends the file and zero-fills the gap', ()=>{
    const { tree } = mounted();
    const at = ['Readme.TXT'];

    tree.write(at, 10, bytes('X'));

    assert.equal(tree.size(at), 11);
    assert.deepEqual([...tree.read(at, 6, 5)], [0x65, 0, 0, 0, 0x58],
        'the bytes between the old end and the new data are zero');
});

test('truncating a source file to nothing does not copy it up first', ()=>{
    const { writable, tree } = mounted();
    const at = ['Game', 'Setup.EXE'];

    tree.truncate(at, 0);

    assert.equal(tree.size(at), 0);
    assert.equal(writable.stat('Game\\Setup.EXE')?.size, 0);
    assert.equal(text(tree.read(at, 0, 32)), '');
});

test('a deleted source file stays deleted', ()=>{
    const { tree } = mounted();
    const at = ['Game', 'Setup.EXE'];

    tree.removeFile(at);

    assert.equal(tree.stat(at), null);
    assert.deepEqual(tree.list(['Game']).map(entry=>entry.name), ['Data'],
        'the source cannot forget the file, so enumeration has to');
    assert.throws(()=>tree.read(at, 0, 1), { code: 'NOT_FOUND' });
    assert.equal(tree.diagnostics().tombstones, 1);
});

test('a file copied up and then deleted does not fall back to the source', ()=>{
    const { tree } = mounted();
    const at = ['Game', 'Data', 'Config.WTF'];

    tree.write(at, 0, bytes('mine'));
    tree.removeFile(at);

    assert.equal(tree.stat(at), null);
    assert.deepEqual(tree.list(['Game', 'Data']), []);
});

test('recreating a deleted name does not resurrect what was under it', ()=>{
    const { tree } = mounted();

    tree.removeFile(['Game', 'Setup.EXE']);
    tree.createFile(['Game', 'setup.exe']);

    assert.equal(tree.stat(['Game', 'Setup.EXE'])?.size, 0);
    assert.equal(tree.stat(['Game', 'Setup.EXE'])?.name, 'setup.exe',
        'a recreated file carries the spelling it was recreated with');

    tree.removeFile(['Game', 'Data', 'Config.WTF']);
    tree.removeDirectory(['Game', 'Data']);
    assert.throws(()=>tree.removeDirectory(['Game', 'Data']), { code: 'NOT_FOUND' });
    tree.createDirectory(['Game', 'Data']);
    assert.deepEqual(tree.list(['Game', 'Data']), [],
        'the source file that used to be in here is gone with the directory');
});

test('a directory is refused while anything is still in it', ()=>{
    const { tree } = mounted();

    assert.throws(()=>tree.removeDirectory(['Game']), { code: 'DIRECTORY_NOT_EMPTY' });
    assert.throws(()=>tree.removeDirectory(['Game', 'Setup.EXE']), { code: 'NOT_A_DIRECTORY' });
    assert.throws(()=>tree.removeFile(['Game']), { code: 'IS_A_DIRECTORY' });
});

test('creating a directory over a source directory merges rather than hides', ()=>{
    const { writable, tree } = mounted();

    assert.equal(tree.createDirectory(['Game', 'Data']), false, 'it was already there');
    assert.equal(writable.stat('Game\\Data')?.directory, true, 'but it exists in both layers now');
    assert.deepEqual(tree.list(['Game', 'Data']).map(entry=>entry.name), ['Config.WTF'],
        'and what the source put in it is still visible');

    tree.createFile(['Game', 'Data', 'Save.DAT']);
    tree.write(['Game', 'Data', 'Save.DAT'], 0, bytes('save'));
    assert.deepEqual(tree.list(['Game', 'Data']).map(entry=>entry.name).sort(),
        ['Config.WTF', 'Save.DAT']);
});

test('a name in both layers is enumerated once', ()=>{
    const source = createMemoryStore({ 'Game\\Config.WTF': 'source' });
    const writable = createMemoryStore({ 'Game\\Config.WTF': 'mine' });
    const tree = createOverlay({ source, writable });

    assert.deepEqual(tree.list(['Game']).map(entry=>entry.name), ['Config.WTF']);
    assert.equal(text(tree.read(['Game', 'Config.WTF'], 0, 32)), 'mine',
        'and the writable layer is the one that answers');
});

test('a missing directory and a missing file are different failures', ()=>{
    const { tree } = mounted();

    assert.throws(()=>tree.size(['Game', 'Missing.DAT']), { code: 'NOT_FOUND' });
    assert.throws(()=>tree.size(['Nowhere', 'Missing.DAT']), { code: 'PATH_NOT_FOUND' });
    assert.throws(()=>tree.createFile(['Nowhere', 'New.DAT']), { code: 'PATH_NOT_FOUND' });
    assert.throws(()=>tree.createFile(['Readme.TXT']), { code: 'ALREADY_EXISTS' });
    assert.throws(()=>tree.list(['Readme.TXT']), { code: 'NOT_A_DIRECTORY' });
});

test('a drive with no source at all is just the writable layer', ()=>{
    const tree = createOverlay({ writable: createMemoryStore() });

    tree.createDirectory(['Save']);
    tree.createFile(['Save', 'slot1.sav']);
    tree.write(['Save', 'slot1.sav'], 0, bytes('data'));

    assert.deepEqual(tree.list(['Save']).map(entry=>entry.name), ['slot1.sav']);
    assert.equal(tree.diagnostics().layered, false);
    tree.removeFile(['Save', 'slot1.sav']);
    assert.equal(tree.diagnostics().tombstones, 0, 'nothing to tombstone without a source');
});

test('what was copied up is visible in diagnostics', ()=>{
    const { tree } = mounted();

    assert.deepEqual(tree.diagnostics(),
        { files: 3, directories: 2, tombstones: 0, copied: 0, layered: true, disagreements: 0 });

    tree.write(['Readme.TXT'], 0, bytes('x'));
    assert.equal(tree.diagnostics().copied, 1);
});

test('a hard link is one file under two names', ()=>{
    const { tree, writable } = mounted();
    tree.createDirectory(['Saves']);
    tree.createFile(['Saves', 'A.DAT']);
    tree.write(['Saves', 'A.DAT'], 0, bytes('first'));
    const made = tree.link(['Saves', 'A.DAT'], ['Game', 'B.DAT']);
    assert.equal(made.links, 2);

    // A write through either name is seen through the other; one store file.
    tree.write(['Game', 'B.DAT'], 0, bytes('FI'));
    assert.equal(text(tree.read(['Saves', 'A.DAT'], 0, 10)), 'FIrst');
    assert.equal(writable.stat('Game\\B.DAT'), null, 'the bytes are kept once');
    assert.deepEqual(tree.writableFiles().map(file=>file.path), ['Saves\\A.DAT']);
    assert.equal(tree.stat(['saves', 'a.dat'])?.identity, tree.stat(['game', 'b.dat'])?.identity);
    tree.setModified(['Game', 'B.DAT'], 1234);
    assert.equal(tree.stat(['Saves', 'A.DAT'])?.modified, 1234, 'the time is the file\'s');
    assert.deepEqual(tree.links(), [{ owner: 'Saves\\A.DAT', names: ['Game\\B.DAT'] }]);
    assert.deepEqual(tree.verify(), [], 'a further name holds nothing of its own');

    // Renaming one name leaves the other; deleting the owner name moves the bytes.
    assert.equal(tree.moveFile(['Game', 'B.DAT'], ['Game', 'C.DAT']), true);
    assert.equal(tree.stat(['Game', 'B.DAT']), null);
    assert.equal(tree.stat(['Saves', 'A.DAT'])?.links, 2);
    tree.removeFile(['Saves', 'A.DAT']);
    assert.equal(tree.stat(['Saves', 'A.DAT']), null);
    assert.deepEqual([tree.stat(['Game', 'C.DAT'])?.links,
        text(tree.read(['Game', 'C.DAT'], 0, 9))], [1, 'FIrst']);
    assert.equal(writable.stat('Saves\\A.DAT'), null);
    assert.equal(writable.stat('Game\\C.DAT')?.size, 5);
    assert.deepEqual(tree.links(), [], 'one name left: an ordinary file');

    // The last name takes the bytes.
    tree.removeFile(['Game', 'C.DAT']);
    assert.equal(writable.stat('Game\\C.DAT'), null);
});

test('a link to a source file copies it up; a directory or a taken name is refused', ()=>{
    const { tree, source } = mounted();
    tree.link(['Readme.TXT'], ['Game', 'Readme2.TXT']);
    tree.write(['Game', 'Readme2.TXT'], 0, bytes('R'));
    assert.equal(text(tree.read(['Readme.TXT'], 0, 7)), 'Read me');
    assert.equal(text(source.read('Readme.TXT', 0, 7)), 'read me', 'the source untouched');
    assert.throws(()=>tree.link(['Game'], ['G2']), { code: 'ACCESS_DENIED' });
    assert.throws(()=>tree.link(['Readme.TXT'], ['Game', 'Setup.EXE']),
        { code: 'ALREADY_EXISTS' });
    assert.throws(()=>tree.link(['Nothing.TXT'], ['N2.TXT']), { code: 'NOT_FOUND' });
    // Deleting the source name leaves a tombstone and the link its bytes.
    tree.removeFile(['Readme.TXT']);
    assert.equal(tree.stat(['Readme.TXT']), null);
    assert.equal(text(tree.read(['Game', 'Readme2.TXT'], 0, 7)), 'Read me');
});

test('a junction shows the directory it stands for; removing it leaves that directory', ()=>{
    // The .NET Framework's assembly cache: fusion moves an assembly into
    // WinSxS and makes its GAC folder a mount point standing for it, then
    // reads the files back through the GAC path.
    const { tree } = mounted();
    tree.createDirectory(['Store']);
    tree.createDirectory(['Store', 'Lib']);
    tree.createFile(['Store', 'Lib', 'A.DLL']);
    tree.write(['Store', 'Lib', 'A.DLL'], 0, bytes('lib'));
    tree.createDirectory(['Cache']);
    tree.setReparse(['Cache'], { tag: MOUNT_POINT, data: null, target: ['Store', 'Lib'] });

    assert.equal(tree.stat(['Cache'])?.junction, 'Store\\Lib');
    assert.equal(tree.stat(['Cache'])?.reparseTag, MOUNT_POINT);
    assert.equal(tree.stat(['Cache'])?.directory, true);
    assert.equal(text(tree.read(['cache', 'a.dll'], 0, 3)), 'lib', 'a path goes through it');
    assert.deepEqual(tree.list(['Cache']).map(entry=>entry.name), ['A.DLL'],
        'its listing is the target\'s');
    tree.createFile(['Cache', 'B.DLL']);
    assert.ok(tree.stat(['Store', 'Lib', 'B.DLL']), 'what is made through it is the target\'s');

    const records = tree.links();
    assert.deepEqual(records, [{ owner: 'Store\\Lib', names: ['Cache'], junction: true,
        reparse: { tag: MOUNT_POINT } }]);
    tree.removeDirectory(['Cache']);
    assert.equal(tree.stat(['Cache']), null);
    assert.ok(tree.stat(['Store', 'Lib', 'A.DLL']), 'the target stays');

    tree.createDirectory(['Cache']);
    tree.restoreLinks(records);
    assert.equal(text(tree.read(['Cache', 'A.DLL'], 0, 3)), 'lib', 'a session gives it back');
    tree.setReparse(['Cache'], null);
    assert.deepEqual(tree.list(['Cache']), [], 'undone, an empty directory again');
    assert.equal(tree.stat(['Cache'])?.reparseTag, 0);
});

test('a path\'s final name takes the junctions on its way but the last, in the volume\'s spelling',
    ()=>{
        const { tree } = mounted();
        tree.createDirectory(['Store']);
        tree.createFile(['Store', 'A.DLL']);
        tree.createDirectory(['Cache']);
        tree.setReparse(['Cache'], { tag: MOUNT_POINT, data: null, target: ['Store'] });
        assert.deepEqual(tree.finalPath(['cache', 'a.dll']), ['Store', 'A.DLL']);
        assert.deepEqual(tree.finalPath(['CACHE']), ['Cache'], 'the point itself');
        assert.deepEqual(tree.finalPath(['game', 'setup.exe']), ['Game', 'Setup.EXE']);
    });

test('a reparse point is set on an empty directory or a file, and taken off only of one', ()=>{
    const { tree } = mounted();
    const point = (/** @type {string[]} */ target)=>({ tag: MOUNT_POINT, data: null, target });
    tree.createDirectory(['Full']);
    tree.createFile(['Full', 'X.TXT']);
    assert.throws(()=>tree.setReparse(['Full'], point(['Game'])), { code: 'DIRECTORY_NOT_EMPTY' });
    assert.throws(()=>tree.setReparse(['Full'], null), { code: 'NOT_A_REPARSE_POINT' });
    tree.createDirectory(['Loop']);
    tree.setReparse(['Loop'], point(['Loop']));
    assert.equal(tree.stat(['Loop', 'X']), null, 'a junction to itself stands for nothing');

    // A tag of a program's own on a file: kept as set, its bytes untouched.
    const data = Uint8Array.from([0xef, 0xbe, 0, 0, 5, 0, 0, 0, 1, 2, 3, 4, 5]);
    tree.setReparse(['Readme.TXT'], { tag: 0xbeef, data, target: null });
    data[8] = 9;
    assert.deepEqual(tree.reparseOf(['Readme.TXT']),
        { tag: 0xbeef, data: Uint8Array.from([0xef, 0xbe, 0, 0, 5, 0, 0, 0, 1, 2, 3, 4, 5]) });
    assert.equal(text(tree.read(['Readme.TXT'], 0, 7)), 'read me', 'the file\'s bytes stay');
    assert.equal(tree.reparseOf(['Game']), null);
});

test('a reparse point is the file\'s: every name of it is one, set before or after the link', ()=>{
    const { tree } = mounted();
    tree.createFile(['Link.TXT']);
    tree.setReparse(['Link.TXT'], { tag: SYMLINK, data: null, target: ['Readme.TXT'] });
    tree.link(['Link.TXT'], ['Link2.TXT']);
    assert.equal(tree.stat(['Link2.TXT'])?.reparseTag, SYMLINK, 'a name made after');
    assert.equal(tree.stat(['Link2.TXT'])?.junction, 'Readme.TXT');

    tree.link(['Readme.TXT'], ['Readme2.TXT']);
    tree.setReparse(['Readme2.TXT'], { tag: 0xbeef, data: null, target: null });
    assert.equal(tree.stat(['Readme.TXT'])?.reparseTag, 0xbeef, 'a name made before');
    tree.setReparse(['Readme.TXT'], null);
    assert.equal(tree.stat(['Readme2.TXT'])?.reparseTag, 0, 'and taken off all of them');

    const again = mounted().tree;
    again.createFile(['Link.TXT']);
    again.restoreLinks(JSON.parse(JSON.stringify(tree.links())));
    assert.equal(again.stat(['Link2.TXT'])?.reparseTag, SYMLINK, 'a session keeps both');
});

test('a session carries every reparse point, and a junction recorded alone still loads', ()=>{
    const { tree } = mounted();
    const data = Uint8Array.from([0xef, 0xbe, 0, 0, 1, 0, 0, 0, 7]);
    tree.setReparse(['Readme.TXT'], { tag: 0xbeef, data, target: null });
    tree.createFile(['Link.TXT']);
    tree.setReparse(['Link.TXT'], { tag: SYMLINK, data: null, target: ['Readme.TXT'] });
    const records = JSON.parse(JSON.stringify(tree.links()));

    const again = mounted().tree;
    again.createFile(['Link.TXT']);
    again.createDirectory(['Old']);
    again.restoreLinks([...records,
        // A session saved before reparse buffers were kept.
        { owner: 'Game', names: ['Old'], junction: true }]);
    assert.deepEqual(again.reparseOf(['Readme.TXT']), { tag: 0xbeef, data });
    assert.equal(again.stat(['Link.TXT'])?.junction, 'Readme.TXT');
    assert.equal(again.stat(['Link.TXT'])?.reparseTag, SYMLINK);
    assert.deepEqual(again.reparseOf(['Old']), { tag: MOUNT_POINT, data: null },
        'read back as the mount point it was');
    assert.equal(again.stat(['Old', 'Data'])?.directory, true, 'and gone through');
});

test('a drive remounted from its files and links has the same names', ()=>{
    const { tree, writable } = mounted();
    tree.createFile(['A.DAT']);
    tree.write(['A.DAT'], 0, bytes('abc'));
    tree.link(['A.DAT'], ['Game', 'Data', 'B.DAT']);
    tree.link(['A.DAT'], ['New', 'C.DAT'].slice(1));
    const records = tree.links();
    const again = createOverlay({ source: null, writable });
    again.restoreLinks(records);
    for (const name of [['A.DAT'], ['Game', 'Data', 'B.DAT'], ['C.DAT']])
    {
        assert.deepEqual([again.stat(name)?.links, text(again.read(name, 0, 3))], [3, 'abc']);
    }
    again.write(['C.DAT'], 0, bytes('X'));
    assert.equal(text(again.read(['A.DAT'], 0, 3)), 'Xbc');
    assert.deepEqual(again.verify(), []);
});

test('a link under a directory the source spells otherwise keeps its bytes where the writable'
    + ' layer has the directory', ()=>{
    const source = createMemoryStore({ 'Windows\\system32\\x.dll': 'library' });
    const writable = createMemoryStore({ 'WINDOWS\\TEMP\\old.tmp': 'old' });
    const tree = createOverlay({ source, writable });
    tree.link(['Windows', 'system32', 'x.dll'], ['windows', 'temp', 'y.dll']);
    assert.equal(text(writable.read('WINDOWS\\system32\\x.dll', 0, 8)), 'library');
    tree.write(['Windows', 'TEMP', 'Y.DLL'], 0, bytes('L'));
    assert.equal(text(tree.read(['WINDOWS', 'SYSTEM32', 'X.DLL'], 0, 8)), 'Library');
    assert.deepEqual(tree.verify(), []);
    assert.equal(tree.moveFile(['Windows', 'system32', 'x.dll'], ['Windows', 'TEMP', 'z.dll']),
        true, 'the owning name moved: the bytes go with it');
    assert.equal(text(writable.read('WINDOWS\\TEMP\\z.dll', 0, 8)), 'Library');
    assert.deepEqual(tree.verify(), []);
});

test('a source that spells a directory otherwise than the writable layer does is one directory'
    + ' that both layers keep under their own spelling', ()=>{
    // The machine makes WINDOWS\TEMP before the bundle is mounted, and the
    // bundle spells the directory Windows; neither store folds case.
    const source = createMemoryStore({ 'Windows\\system32\\x.dll': 'library' });
    const writable = createMemoryStore({ 'WINDOWS\\TEMP\\old.tmp': 'old' });
    const tree = createOverlay({ source, writable });

    assert.deepEqual(tree.list([]).map(entry=>entry.name), ['Windows']);
    assert.equal(text(tree.read(['Windows', 'TEMP', 'old.tmp'], 0, 8)), 'old',
        'what the writable layer held before the mount is read where it is');

    tree.createFile(['Windows', 'TEMP', 'cpuz.sys']);
    tree.write(['Windows', 'TEMP', 'cpuz.sys'], 0, bytes('driver'));
    assert.equal(text(writable.read('WINDOWS\\TEMP\\cpuz.sys', 0, 8)), 'driver',
        'a file made under the bundle\'s spelling goes where the writable layer has the directory');

    assert.equal(text(tree.read(['WINDOWS', 'System32', 'X.DLL'], 0, 16)), 'library');
    tree.write(['Windows', 'system32', 'x.dll'], 7, bytes('!'));
    assert.equal(text(writable.read('WINDOWS\\system32\\x.dll', 0, 16)), 'library!',
        'a copy-up reads the source under its spelling and writes the store under its own');
    tree.createDirectory(['Windows', 'Fonts']);
    assert.equal(writable.stat('WINDOWS\\Fonts')?.directory, true);

    for (const entry of tree.writableFiles())
    {
        assert.ok(writable.stat(entry.path), `"${entry.path}" is in the writable store`);
    }
    assert.deepEqual(tree.verify(), []);

    tree.removeFile(['windows', 'temp', 'CPUZ.SYS']);
    tree.removeFile(['Windows', 'TEMP', 'old.tmp']);
    tree.removeDirectory(['Windows', 'TEMP']);
    assert.equal(writable.stat('WINDOWS\\TEMP'), null);
    assert.deepEqual(tree.verify(), []);
});

test('a store that refuses a change leaves the tree as it was', ()=>{
    const { source, writable } = mounted();
    const full = Object.assign(Object.create(null), writable, {
        truncate: ()=>{
            throw Object.assign(new Error('full'), { code: 'DISK_FULL' });
        },
        adopt: ()=>{
            throw Object.assign(new Error('full'), { code: 'DISK_FULL' });
        },
        mkdir: ()=>{
            throw Object.assign(new Error('full'), { code: 'DISK_FULL' });
        },
    });
    const tree = createOverlay({ source, writable: full });

    assert.throws(()=>tree.createFile(['New.DAT']), { code: 'DISK_FULL' });
    assert.equal(tree.stat(['New.DAT']), null, 'no name is left behind that holds nothing');
    assert.doesNotThrow(()=>tree.removeFile(['Readme.TXT']));
    assert.throws(()=>tree.createFile(['Readme.TXT']), { code: 'DISK_FULL' });
    assert.equal(tree.stat(['Readme.TXT']), null, 'the deleted name stays deleted');

    assert.throws(()=>tree.truncate(['Game', 'Setup.EXE'], 0), { code: 'DISK_FULL' });
    assert.throws(()=>tree.replace(['Game', 'Data', 'Config.WTF'], bytes('x')),
        { code: 'DISK_FULL' });
    assert.equal(text(tree.read(['Game', 'Data', 'Config.WTF'], 0, 8)), 'source',
        'a file the store would not take is still the source\'s');
    assert.equal(text(tree.read(['Game', 'Setup.EXE'], 0, 8)), 'binary');
    assert.throws(()=>tree.createDirectory(['Saves']), { code: 'DISK_FULL' });
    assert.equal(tree.stat(['Saves']), null);
    assert.deepEqual(tree.verify(), []);
    assert.deepEqual(tree.writableFiles(), []);
});

test('verify names every place the tree and its stores disagree', ()=>{
    const { writable, tree } = mounted();
    tree.write(['Readme.TXT'], 0, bytes('x'));
    assert.deepEqual(tree.verify(), []);

    // Behind the tree's back, as a second overlay on the same store would.
    writable.remove('Readme.TXT');
    writable.write('Stray.DAT', 0, bytes('?'));
    assert.deepEqual(tree.verify(), [
        'the writable layer has no file "Readme.TXT"',
        'the writable layer holds "Stray.DAT", which the tree does not hold there',
    ]);
    assert.equal(tree.diagnostics().disagreements, 2);
});

/**
 * A drive whose writable layer is a page file, over one file of `bytes` that is not here: a
 * read throws a miss until `here`. `own`: the source keeps it as its own, as a session does.
 *
 * @param {Uint8Array} whole @param {boolean} [own]
 */
async function overAbsent(whole, own = false){
    const held = createMemoryStore({ 'Archive.pak': whole });
    const { space } = await pieceSpace(cacheSpace);
    const pageFile = createPageFile(space);
    const state = { here: false, read: 0 };
    /** @type {any} */
    const source = {
        ...held,
        /** @param {string} path @param {number} at @param {number} length @param {any} put */
        readInto(path, at, length, put){
            if (!state.here && at >= PIECE_SIZE)
            {
                throw Object.assign(new Error('absent'), { code: 'BLOCK_MISS' });
            }
            state.read += length;
            return held.readInto?.(path, at, length, put);
        },
        ...own ? { kept: ()=>({}) } : {},
    };
    const writable = createPageFileStore(pageFile);
    const tree = createOverlay({ source, writable });
    return { state, writable, tree, pageFile, at: ['Archive.pak'] };
}

test('a write into a source\'s file reads the piece it changes; one a miss stops leaves it the'
    + ' source\'s', async()=>{
    const whole = new Uint8Array(3 * PIECE_SIZE + 77).map((_, at)=>at % 253);
    const { state, writable, tree, at } = await overAbsent(whole);

    assert.throws(()=>tree.write(at, PIECE_SIZE + 5, Uint8Array.of(255)), { code: 'BLOCK_MISS' });
    assert.deepEqual(tree.writableFiles(), [], 'no part of the session');
    assert.equal(writable.stat('Archive.pak'), null);
    state.here = true;
    tree.write(at, PIECE_SIZE + 5, Uint8Array.of(255));
    assert.equal(state.read, PIECE_SIZE, 'one piece read, of four');
    const expected = whole.slice();
    expected[PIECE_SIZE + 5] = 255;
    assert.ok(Buffer.from(tree.read(at, 0, whole.length + 1)).equals(expected));
    assert.deepEqual(tree.verify(), []);
});

test('a rename, a second name and a cut of a source\'s file read none of it', async()=>{
    const whole = new Uint8Array(2 * PIECE_SIZE + 77).fill(7);
    const { state, tree, at } = await overAbsent(whole);

    assert.equal(tree.moveFile(at, ['Other.pak']), true);
    tree.link(['Other.pak'], ['Second.pak']);
    tree.truncate(['Second.pak'], PIECE_SIZE + 9);
    assert.equal(state.read, 0);
    assert.equal(tree.stat(at), null, 'the old name is gone');
    state.here = true;
    assert.ok(Buffer.from(tree.read(['Other.pak'], 0, whole.length))
        .equals(whole.subarray(0, PIECE_SIZE + 9)));
    assert.deepEqual(tree.verify(), []);
});

test('a session\'s file is brought in whole before a write, going on from the piece a miss'
    + ' stopped at', async()=>{
    const whole = new Uint8Array(PIECE_SIZE + 77).fill(7);
    const { state, writable, tree, at } = await overAbsent(whole, true);

    assert.throws(()=>tree.write(at, 3, Uint8Array.of(1)), { code: 'BLOCK_MISS' });
    assert.equal(state.read, PIECE_SIZE);
    state.here = true;
    tree.write(at, 3, Uint8Array.of(1));
    assert.equal(state.read, whole.length, 'the first piece read once');
    assert.equal(writable.contents?.('Archive.pak').paged?.sourced, false);
    whole[3] = 1;
    assert.ok(Buffer.from(tree.read(at, 0, whole.length + 1)).equals(whole));
    // One left half brought in and deleted leaves nothing behind.
    const left = await overAbsent(whole, true);
    assert.throws(()=>left.tree.write(at, 3, Uint8Array.of(1)), { code: 'BLOCK_MISS' });
    left.tree.removeFile(at);
    assert.deepEqual(left.tree.verify(), []);
    assert.equal(left.pageFile.diagnostics().keptPieces, 0);
});

test('a file\'s number is its own: kept across renames, shared by its names, never reused', ()=>{
    const { tree } = mounted();
    const readme = tree.fileId(['Readme.TXT']);
    const setup = tree.fileId(['Game', 'Setup.EXE']);
    assert.notEqual(readme, setup, 'two files, two numbers');
    assert.equal(tree.fileId(['README.txt']), readme, 'asked again in another spelling');
    assert.equal(tree.fileId([]), 5, 'the root, as NTFS numbers it');

    tree.moveFile(['Readme.TXT'], ['Game', 'Moved.TXT']);
    assert.equal(tree.fileId(['Game', 'Moved.TXT']), readme, 'renamed, the same file');
    assert.deepEqual(tree.pathOfId(readme), ['Game', 'Moved.TXT']);

    tree.link(['Game', 'Moved.TXT'], ['Other.TXT']);
    assert.equal(tree.fileId(['Other.TXT']), readme, 'a further name, the same number');
    tree.moveFile(['Other.TXT'], ['Third.TXT']);
    tree.removeFile(['Game', 'Moved.TXT']);
    assert.equal(tree.fileId(['Third.TXT']), readme, 'the name left keeps it');
    assert.deepEqual(tree.pathOfId(readme), ['Third.TXT']);

    tree.removeFile(['Third.TXT']);
    assert.equal(tree.pathOfId(readme), null, 'a deleted file\'s number names nothing');
    tree.createFile(['Third.TXT']);
    assert.notEqual(tree.fileId(['Third.TXT']), readme, 'and is no new file\'s');

    tree.createDirectory(['Dir']);
    const dir = tree.fileId(['Dir']);
    tree.createDirectory(['Dir2']);
    tree.carryFile(['Dir'], ['Dir2']);
    tree.removeDirectory(['Dir']);
    assert.equal(tree.fileId(['Dir2']), dir, 'a directory moved by remaking it');
});

test('a file\'s number goes with the session, and a session without numbers still loads', ()=>{
    const { tree, writable } = mounted();
    tree.createFile(['A.DAT']);
    tree.link(['A.DAT'], ['B.DAT']);
    const a = tree.fileId(['B.DAT']);
    const readme = tree.fileId(['Readme.TXT']);
    const records = JSON.parse(JSON.stringify(tree.links()));
    assert.deepEqual(records.filter((/** @type {any} */ record)=>record.id !== undefined)
        .map((/** @type {any} */ record)=>record.id).sort(), [a, readme].sort());

    const again = createOverlay({ source: mounted().source, writable });
    again.restoreLinks(records);
    assert.equal(again.fileId(['A.DAT']), a, 'a written file');
    assert.equal(again.fileId(['B.DAT']), a, 'under its other name too');
    assert.equal(again.fileId(['Readme.TXT']), readme, 'and one from the source');
    assert.ok(again.fileId(['Game', 'Setup.EXE']) > Math.max(a, readme),
        'a new number past the restored ones');

    const old = createOverlay({ source: mounted().source, writable });
    old.restoreLinks(records.filter((/** @type {any} */ record)=>record.id === undefined));
    assert.equal(old.stat(['B.DAT'])?.links, 2, 'a session saved before numbers');
    assert.equal(old.fileId(['A.DAT']), old.fileId(['B.DAT']), 'numbered when asked');
});

test('a file\'s attributes are the file\'s: every name shows them, a rename keeps them', ()=>{
    const { tree } = mounted();
    tree.createFile(['A.DAT']);
    assert.equal(tree.stat(['A.DAT'])?.attributes, null, 'none set: as the volume reports it');
    tree.setAttributes(['A.DAT'], 0x21);
    tree.link(['A.DAT'], ['B.DAT']);
    assert.equal(tree.stat(['B.DAT'])?.attributes, 0x21, 'a name given later shows them');
    tree.setAttributes(['B.DAT'], 0x23);
    assert.equal(tree.stat(['A.DAT'])?.attributes, 0x23, 'set through one name, seen through all');
    assert.equal(tree.list([]).find(entry=>entry.name === 'A.DAT')?.attributes, 0x23,
        'and listed');
    tree.moveFile(['A.DAT'], ['C.DAT']);
    assert.equal(tree.stat(['C.DAT'])?.attributes, 0x23, 'a name renamed keeps them');
    tree.removeFile(['C.DAT']);
    tree.removeFile(['B.DAT']);
    tree.createFile(['B.DAT']);
    assert.equal(tree.stat(['B.DAT'])?.attributes, null, 'a file made anew has none');

    tree.setAttributes(['Readme.TXT'], 0x01);
    tree.moveFile(['Readme.TXT'], ['Read.TXT']);
    assert.equal(tree.stat(['Read.TXT'])?.attributes, 0x01, 'a source file renamed keeps them');
    tree.createFile(['Readme.TXT']);
    assert.equal(tree.stat(['Readme.TXT'])?.attributes, null,
        'and the name it left, made again, has none');
});

test('a file\'s attributes go with the session, and a session without them still loads', ()=>{
    const { tree, writable } = mounted();
    tree.createFile(['A.DAT']);
    tree.link(['A.DAT'], ['B.DAT']);
    tree.setAttributes(['B.DAT'], 0x22);
    tree.setAttributes(['Readme.TXT'], 0x01);
    const id = tree.fileId(['Readme.TXT']);
    const records = JSON.parse(JSON.stringify(tree.links()));
    const files = records.filter((/** @type {any} */ record)=>record.names.length === 0);
    assert.equal(files.length, 2, 'one record a file, a number and attributes in one');

    const again = createOverlay({ source: mounted().source, writable });
    again.restoreLinks(records);
    assert.equal(again.stat(['A.DAT'])?.attributes, 0x22);
    assert.equal(again.stat(['B.DAT'])?.attributes, 0x22, 'under its other name too');
    assert.equal(again.stat(['Readme.TXT'])?.attributes, 0x01, 'and a file from the source');
    assert.equal(again.fileId(['Readme.TXT']), id, 'its number beside them');

    const old = createOverlay({ source: mounted().source, writable });
    old.restoreLinks(records.map((/** @type {any} */ record)=>
        Object.fromEntries(Object.entries(record).filter(([key])=>key !== 'attributes'))));
    assert.equal(old.stat(['A.DAT'])?.attributes, null, 'a session saved before attributes');
    assert.equal(old.stat(['B.DAT'])?.links, 2);
});

test('a number given out and attributes set are changes the session hears', ()=>{
    /** @type {{ path: string, kind: string }[]} */
    const heard = [];
    const { source } = mounted();
    const tree = createOverlay({ source, writable: createMemoryStore(),
        onChanged: (path, kind)=>heard.push({ path, kind }) });
    tree.fileId(['Readme.TXT']);
    tree.fileId(['Readme.TXT']);
    assert.deepEqual(heard, [{ path: 'Readme.TXT', kind: 'named' }], 'once, when it is given');
    heard.length = 0;
    tree.setAttributes(['Readme.TXT'], 0x01);
    tree.setAttributes(['Readme.TXT'], 0x01);
    assert.deepEqual(heard, [{ path: 'Readme.TXT', kind: 'named' }], 'once, when they change');
});

test('a junction that leads into itself stands for nothing, by itself or by another', ()=>{
    const tree = createOverlay({ writable: createMemoryStore() });
    const point = (/** @type {string[]} */ target)=>({ tag: MOUNT_POINT, data: null, target });
    for (const name of ['a', 'b', 'c'])
    {
        tree.createDirectory([name]);
    }
    tree.setReparse(['a'], point(['a', 'inside']));
    tree.setReparse(['b'], point(['c', 'x']));
    tree.setReparse(['c'], point(['b', 'y']));
    for (const name of ['a', 'b', 'c'])
    {
        assert.equal(tree.stat([name, 'file']), null, name);
        assert.throws(()=>tree.createFile([name, 'file']), { code: ErrorCode.PATH_NOT_FOUND });
        assert.ok(tree.stat([name]), 'the junction itself is there');
    }
});

test('junctions that lead through each other at every step are counted for the whole path', ()=>{
    const tree = createOverlay({ writable: createMemoryStore() });
    tree.createDirectory(['d']);
    tree.createDirectory(['d', 'j0']);
    tree.setReparse(['d', 'j0'], { tag: MOUNT_POINT, data: null, target: ['d'] });
    // j(n) is d, by way of j(n - 1) twice: 2 ^ n of them on the way.
    for (let n = 1; n < 30; n++)
    {
        tree.createDirectory(['d', `j${n}`]);
        tree.setReparse(['d', `j${n}`], { tag: MOUNT_POINT, data: null,
            target: ['d', `j${n - 1}`, `j${n - 1}`] });
    }
    assert.ok(tree.stat(['d', 'j3', 'j0']), 'few enough');
    assert.equal(tree.stat(['d', 'j29', 'j0']), null, 'past what a path may pass through');
});

test('a path an open file goes by leads where the path itself does, whatever is made, moved,'
    + ' removed or pointed elsewhere', ()=>{
    const names = ['A', 'b', 'C', 'd'];
    let changed = 0;
    for (let seed = 1; seed <= 60; seed++)
    {
        let state = Math.imul(seed, 0x9e3779b1) >>> 0;
        const next = (/** @type {number} */ below)=>{
            state ^= state << 13;
            state ^= state >>> 17;
            state ^= state << 5;
            return (state >>> 0) % below;
        };
        const path = ()=>Array.from({ length: 1 + next(3) }, ()=>{
            const name = names[next(names.length)];
            return next(2) ? name.toLowerCase() : name.toUpperCase();
        });
        const tree = createOverlay({ writable: createMemoryStore(), source: createMemoryStore({
            'A': null, 'A\\b': null, 'A\\b\\c': 'one', 'C': null, 'C\\a': 'three', 'd': 'two' }) });
        /** @type {string[][]} */
        const remembered = Array.from({ length: 24 }, path);
        remembered.forEach(one=>tree.remember(one));
        /** @param {string[]} components */
        const led = components=>{
            const entry = tree.stat(components);
            return entry && { ...entry, bytes: entry.directory ? null
                : text(tree.read(components, 0, 99)) };
        };
        /** @type {(() => unknown)[]} */
        const steps = [
            ()=>tree.createFile(path()),
            ()=>tree.createDirectory(path()),
            ()=>tree.moveFile(path(), path()),
            ()=>tree.link(path(), path()),
            ()=>tree.removeFile(path()),
            ()=>tree.removeDirectory(path()),
            ()=>tree.setReparse(path(), next(3) === 0 ? null
                : { tag: MOUNT_POINT, data: null, target: path() }),
            ()=>tree.write(remembered[next(remembered.length)], next(4), bytes(`${seed}`)),
            ()=>tree.truncate(path(), next(5)),
            ()=>{
                const [owner, target] = [path().join('\\'), path().join('\\')];
                tree.restoreLinks([next(2) ? { owner, names: [target], junction: true }
                    : { owner, names: [], target,
                        reparse: { tag: MOUNT_POINT } }]);
            },
        ];
        for (let step = 0; step < 80; step++)
        {
            const before = JSON.stringify(remembered.map(one=>led([...one])));
            try
            {
                steps[next(steps.length)]();
            }
            catch (e){
                assert.ok(/** @type {any} */ (e).code, `${/** @type {any} */ (e).stack}`);
            }
            const now = remembered.map(one=>led([...one]));
            changed += JSON.stringify(now) === before ? 0 : 1;
            assert.deepEqual(remembered.map(led), now, `seed ${seed}, step ${step}`);
        }
    }
    assert.ok(changed > 300, `only ${changed} steps changed anything`);
});
