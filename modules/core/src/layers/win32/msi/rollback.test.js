/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An installation that does not come to its end leaves the machine as it was: every file,
 * folder, attribute and registry value compared before and after, with the installation
 * stopped after each of its script's actions in turn.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HKEY_LOCAL_MACHINE } from '../advapi32/registry.js';
import { INSTALLSTATE } from './session.js';
import { encodeAnsi } from '../kernel32/locale.js';
import { guestOver } from '../common/guest.fixture.js';
import { databaseBytes } from './database-writer.js';
import { createMsiFunctions } from './functions.js';
import { beginRollback } from './rollback.js';
import {
    EXECUTE_SEQUENCE, MACHINE, machine, openPaths, packageDatabase, registryText, run, text, typed,
} from './install.fixture.js';

const PRODUCT = '{9C2D8E10-1111-4222-8333-944455556677}';
const ERROR_INSTALL_USEREXIT = 1602;
const ERROR_INSTALL_FAILURE = 1603;
/** A library action in the script, and its rollback and commit kinds. */
const DEFERRED = 0x401;
const ROLLBACK = 0x501;
const COMMIT = 0x601;
const GAME = 'C:\\Program Files\\Game';

/**
 * A package that puts down, replaces and removes files and writes every kind of record,
 * with a custom action `Stop` at the place given.
 *
 * @param {number} [stopAt] @param {[string, number, number][]} [actions]
 *     Custom actions: the name, the type, the place in the sequence.
 */
const tables = (stopAt, actions = [])=>/** @type {import('./install.fixture.js').Tables} */ ({
    Property: [['Property', 'Value'], [['ProductCode', PRODUCT], ['ProductName', 'Game'],
        ['ProductVersion', '2.0'], ['Manufacturer', 'Maker'], ['ProductLanguage', '1033']]],
    Directory: [['Directory', 'Directory_Parent', 'DefaultDir'], [
        ['TARGETDIR', null, 'SourceDir'], ['ProgramFilesFolder', 'TARGETDIR', '.'],
        ['INSTALLDIR', 'ProgramFilesFolder', 'Game'], ['DATADIR', 'INSTALLDIR', 'Data'],
        ['OLDDIR', 'INSTALLDIR', 'Old'], ['SAVES', 'INSTALLDIR', 'Saves'],
        ['ProgramMenuFolder', 'TARGETDIR', '.']]],
    Feature: [['Feature', 'Feature_Parent', 'Title', 'Description', 'Display', 'Level',
        'Directory_', 'Attributes'], [['Main', null, 'Main', null, 1, 1, 'INSTALLDIR', 0]]],
    Component: [['Component', 'ComponentId', 'Directory_', 'Attributes', 'Condition', 'KeyPath'], [
        ['Core', '{11111111-1111-1111-1111-111111111111}', 'INSTALLDIR', 0, null, 'exe'],
        ['Data', '{22222222-2222-2222-2222-222222222222}', 'DATADIR', 0, null, 'dat']]],
    FeatureComponents: [['Feature_', 'Component_'], [['Main', 'Core'], ['Main', 'Data']]],
    File: [['File', 'Component_', 'FileName', 'FileSize', 'Version', 'Language', 'Attributes',
        'Sequence'], [['exe', 'Core', 'game.exe', 4, '2.0', null, 1, 1],
        ['dat', 'Data', 'game.dat', 4, null, null, 0, 2]]],
    Media: [['DiskId', 'LastSequence', 'DiskPrompt', 'Cabinet', 'VolumeLabel', 'Source'],
        [[1, 2, null, null, null, null]]],
    Registry: [['Registry', 'Root', 'Key', 'Name', 'Value', 'Component_'], [
        ['new', 2, 'SOFTWARE\\Maker\\Game\\Setup', 'Path', '[INSTALLDIR]', 'Core'],
        ['old', 2, 'SOFTWARE\\Maker', 'Kept', 'changed', 'Core'],
        ['class', 0, 'Game.File', null, 'A game file', 'Core']]],
    RemoveRegistry: [['RemoveRegistry', 'Root', 'Key', 'Name', 'Component_'], [
        ['gone', 2, 'SOFTWARE\\Maker\\Old', '-', 'Core']]],
    IniFile: [['IniFile', 'FileName', 'DirProperty', 'Section', 'Key', 'Value', 'Action',
        'Component_'], [['ini', 'game.ini', 'INSTALLDIR', 'Main', 'Level', '2', 0, 'Core']]],
    Environment: [['Environment', 'Name', 'Value', 'Component_'],
        [['home', 'GAME_HOME', '[INSTALLDIR]', 'Core']]],
    CreateFolder: [['Directory_', 'Component_'], [['SAVES', 'Core']]],
    RemoveFile: [['FileKey', 'Component_', 'FileName', 'DirProperty', 'InstallMode'], [
        ['old', 'Core', '*.old', 'OLDDIR', 1], ['folder', 'Core', null, 'OLDDIR', 1]]],
    CustomAction: [['Action', 'Type', 'Source', 'Target'], [
        ['Stop', DEFERRED, 'Library', 'Stop'],
        ...actions.map(([name, type])=>[name, type, 'Library', name])]],
    InstallExecuteSequence: [['Action', 'Condition', 'Sequence'], [...EXECUTE_SEQUENCE,
        ...stopAt === undefined ? [] : [['Stop', null, stopAt]],
        ...actions.map(([name, , at])=>[name, null, at])]],
});

/** The machine before: an older game with a file of each kind the package touches. */
const before = async()=>{
    const host = await machine(['C:\\src', 'C:\\src\\Game', 'C:\\src\\Game\\Data',
        'C:\\WINDOWS', 'C:\\WINDOWS\\TEMP', 'C:\\Program Files', GAME, `${GAME}\\Old`], {
        'C:\\src\\Game\\game.exe': 'MZ.2', 'C:\\src\\Game\\Data\\game.dat': 'new.',
        [`${GAME}\\game.exe`]: 'MZ.1', [`${GAME}\\game.ini`]: '[Main]\r\nLevel=1\r\n',
        [`${GAME}\\Old\\one.old`]: 'old',
    });
    host.files.setAttributes(`${GAME}\\game.ini`, 0x22);
    const local = host.hive.root(HKEY_LOCAL_MACHINE);
    const utf16 = (/** @type {string} */ value)=>
        new Uint8Array(Uint16Array.from([...`${value}\0`], one=>one.charCodeAt(0)).buffer);
    host.hive.setValue(host.hive.create(local, 'SOFTWARE\\Maker').key, 'Kept', 1, utf16('first'));
    host.hive.setValue(host.hive.create(local, 'SOFTWARE\\Maker\\Old\\Deep').key, 'V', 1,
        utf16('deep'));
    return host;
};

/** Everything a program could see of the machine. @param {Awaited<ReturnType<typeof machine>>} host */
const stateOf = async host=>{
    /** @type {Record<string, unknown>} */
    const tree = {};
    /** @param {string} folder */
    const walk = async folder=>{
        for (const entry of host.files.list(folder, '*'))
        {
            const path = `${folder}\\${entry.name}`;
            const { isDirectory, attributes } = host.files.stat(path);
            tree[path] = isDirectory ? 'folder' : [await text(host.files, path), attributes];
            if (isDirectory)
            {
                await walk(path);
            }
        }
    };
    await walk('C:');
    /** @param {any} key @returns {any} */
    const sorted = key=>({
        values: key.values.map((/** @type {any} */ { name, type, data })=>
            JSON.stringify([name, type, data])).sort(),
        keys: Object.fromEntries(key.keys.map((/** @type {any} */ child)=>
            [child.name, sorted(child)]).sort((/** @type {any} */ [left], /** @type {any} */ [right])=>
            (left < right ? -1 : 1))),
    });
    /** @type {number[]} */
    const roots = [0x80000001, 0x80000002, 0x80000003];
    return { tree, registry: roots.map(root=>sorted(keyOf(host.hive, host.hive.root(root)))) };
};

/** A key with everything under it, as plain lists. @param {any} hive @param {any} key @returns {any} */
const keyOf = (hive, key)=>({ name: key?.name, values: key ? hive.values(key) : [],
    keys: key ? hive.subkeys(key).map((/** @type {string} */ name)=>
        ({ ...keyOf(hive, hive.open(key, name)), name })) : [] });

/** The package run with a library whose answer is `callDll`'s. */
const attempt = (/** @type {any} */ host, /** @type {any} */ packaged, commandLine = '',
    /** @type {any} */ callDll = async()=>0)=>run(host, packaged, commandLine,
    { callDll, openHandle: ()=>1, closeHandle: ()=>true },
    { 'Binary.Library': new Uint8Array(4) });

/** The sequence's places after the script opens, one past each action. */
const PLACES = EXECUTE_SEQUENCE.map(([, , at])=>at).filter(at=>at >= 1500 && at < 6600)
    .map(at=>at + 1);

test('an installation stopped after any of its actions leaves the machine as it was', async()=>{
    for (const answer of [ERROR_INSTALL_FAILURE, ERROR_INSTALL_USEREXIT])
    {
        for (const place of answer === ERROR_INSTALL_FAILURE ? PLACES : PLACES.slice(-1))
        {
            const host = await before();
            const was = await stateOf(host);
            const standing = openPaths(host.files);
            const { code } = await attempt(host, tables(place), '', async()=>answer);
            assert.equal(code, answer, `stopped at ${place}`);
            assert.deepEqual(await stateOf(host), was, `stopped at ${place}`);
            assert.deepEqual(standing(), []);
        }
    }
});

test('one that ends keeps what it did, and nothing of what it kept to undo it', async()=>{
    const host = await before();
    const { code } = await attempt(host, tables());
    assert.equal(code, 0);
    assert.equal(await text(host.files, `${GAME}\\game.exe`), 'MZ.2');
    assert.equal(await text(host.files, `${GAME}\\Data\\game.dat`), 'new.');
    assert.equal(host.files.stat(`${GAME}\\Old`)?.isDirectory ?? false, false);
    assert.equal(registryText(host.hive, HKEY_LOCAL_MACHINE, 'SOFTWARE\\Maker', 'Kept'), 'changed');
    assert.equal(host.registration.productState(PRODUCT), INSTALLSTATE.DEFAULT);
    assert.equal(host.files.stat('C:\\Config.Msi')?.isDirectory ?? false, false);
});

test('a removal that fails leaves the product installed', async()=>{
    const host = await before();
    await attempt(host, tables());
    const was = await stateOf(host);
    const { code } = await attempt(host, tables(6500), 'REMOVE=ALL',
        async()=>ERROR_INSTALL_FAILURE);
    assert.equal(code, ERROR_INSTALL_FAILURE);
    assert.deepEqual(await stateOf(host), was);
});

test('rollback actions reached run last first, over what stands before them; commits do not',
    async()=>{
        /** @type {[string, string | null][]} */
        const ran = [];
        const host = await before();
        const callDll = async(/** @type {string} */ path, /** @type {string} */ entry)=>{
            ran.push([entry, await text(host.files, `${GAME}\\game.exe`)]);
            return entry === 'Stop' ? ERROR_INSTALL_FAILURE : 0;
        };
        const actions = /** @type {[string, number, number][]} */ ([['UndoFirst', ROLLBACK, 1550],
            ['UndoSecond', ROLLBACK, 4001], ['UndoLate', ROLLBACK, 6500], ['Done', COMMIT, 4002]]);
        await attempt(host, tables(4003, actions), '', callDll);
        assert.deepEqual(ran, [['Stop', 'MZ.2'], ['UndoSecond', 'MZ.2'], ['UndoFirst', 'MZ.1']]);

        ran.length = 0;
        const ended = await before();
        await attempt(ended, tables(undefined, actions), '', callDll);
        assert.deepEqual(ran.map(([entry])=>entry), ['Done'], 'one that ends commits');
    });

test('what cannot be put back is a loss of its own, and everything else is put back', async()=>{
    /** @param {any} on @param {string} name @param {(...args: any[]) => boolean} which @param {any} [answer] */
    const refuse = (on, name, which, answer)=>{
        const real = on[name];
        on[name] = (/** @type {any[]} */ ...args)=>{
            if (!which(...args))
            {
                return real.apply(on, args);
            }
            if (answer === undefined)
            {
                throw Object.assign(new Error('refused'), { code: 'BLOCK_MISS' });
            }
            return answer;
        };
    };
    const exe = `${GAME}\\game.exe`;
    const dat = `${GAME}\\Data\\game.dat`;
    const saves = `${GAME}\\Saves`;
    /** @type {[string, (host: any) => void, string[]][]} */
    const refusals = [
        ['a file moved back, throwing', ({ files })=>
            refuse(files, 'rename', (_, to)=>to === exe), [exe]],
        ['a file moved back, answering false', ({ files })=>
            refuse(files, 'rename', (_, to)=>to === exe, false), [exe]],
        ['the new file in its place held', ({ files })=>
            refuse(files, 'remove', path=>path === exe, false), [exe]],
        ['a new file held', ({ files })=>refuse(files, 'remove', path=>path === dat, false),
            [dat, `${GAME}\\Data`]],
        ['a new folder', ({ files })=>refuse(files, 'remove', path=>/Saves/.test(path)), [saves]],
        ['a removed folder', ({ files })=>refuse(files, 'mkdir', path=>/Old/.test(path)),
            [`${GAME}\\Old`, `${GAME}\\Old\\one.old`]],
        ['attributes', ({ files })=>{
            let once = true;
            refuse(files, 'setAttributes', path=>path === exe && once && !(once = false));
        }, []],
        ['a value', ({ hive })=>refuse(hive, 'setValue', (_, name)=>name === 'Kept'), []],
        ['a removed key', ({ hive })=>refuse(hive, 'create', (_, path)=>/Deep/.test(path)), []],
    ];
    for (const [what, sabotage, lost] of refusals)
    {
        const host = await before();
        const was = await stateOf(host);
        /** @type {[string, string | undefined][]} */
        const said = [];
        const { code } = await run(host, tables(6500), '', { openHandle: ()=>1,
            closeHandle: ()=>true, callDll: async()=>{
                sabotage(host);
                return ERROR_INSTALL_FAILURE;
            }, divergence: (/** @type {string} */ _, /** @type {string} */ detail,
                /** @type {string} */ severity)=>said.push([detail, severity]) },
        { 'Binary.Library': new Uint8Array(4) });
        assert.equal(code, ERROR_INSTALL_FAILURE, what);
        assert.ok(said.some(([, severity])=>severity === 'loss'), `${what}: said`);
        const now = await stateOf(host);
        const aside = Object.keys(now.tree).filter(path=>/Config\.Msi/.test(path));
        const moved = lost.includes(exe) ? 'MZ.1' : lost.length > 1 && /Old/.test(lost[0]) ? 'old'
            : null;
        assert.deepEqual(aside.slice(1).map(path=>/** @type {any} */ (now.tree[path])[0]),
            moved === null ? [] : [moved], `${what}: the only copy is kept, and no other`);
        for (const path of [...aside, ...lost])
        {
            delete now.tree[path];
            delete was.tree[path];
        }
        assert.deepEqual(now.tree, was.tree, what);
        if (!/value|key/.test(what))
        {
            assert.deepEqual(now.registry, was.registry, what);
        }
        else
        {
            assert.equal(host.registration.productState(PRODUCT), INSTALLSTATE.UNKNOWN, what);
        }
    }
});

test('a file whose replacing was refused stands, after the undoing too', async()=>{
    const host = await before();
    const was = await stateOf(host);
    const { open } = host.files;
    const engine = /** @type {any} */ ({ ...host });
    const rollback = beginRollback(engine);
    host.files.open = ()=>null;
    assert.equal(engine.files.open(`${GAME}\\game.exe`, { write: true, create: true }), null);
    host.files.open = open;
    assert.equal(await text(host.files, `${GAME}\\game.exe`), 'MZ.1', 'put back at once');
    await rollback.undo();
    assert.deepEqual(await stateOf(host), was);
});

test('a rollback action that throws is said, and the rest is undone', async()=>{
    const host = await before();
    const was = await stateOf(host);
    const { code, divergences } = await attempt(host, tables(6500, [['Undo', ROLLBACK, 4001]]), '',
        async(/** @type {string} */ _, /** @type {string} */ entry)=>{
            if (entry === 'Undo')
            {
                throw new Error('no such export');
            }
            return ERROR_INSTALL_FAILURE;
        });
    assert.equal(code, ERROR_INSTALL_FAILURE);
    assert.deepEqual(await stateOf(host), was);
    assert.ok(divergences.some(({ detail })=>/the action Undo undoes.*no such export/.test(detail)));
});

test('DISABLEROLLBACK leaves what a failed installation had done', async()=>{
    const host = await before();
    const { code } = await attempt(host, tables(6500), 'DISABLEROLLBACK=1',
        async()=>ERROR_INSTALL_FAILURE);
    assert.equal(code, ERROR_INSTALL_FAILURE);
    assert.equal(await text(host.files, `${GAME}\\game.exe`), 'MZ.2');
});

test('an upgrade that fails puts back the product it had removed', async()=>{
    // The old product goes in an installation of its own, which ends well inside this one.
    const NEWER = '{9C2D8E10-1111-4222-8333-944455556688}';
    const UPGRADE_CODE = '{7E1C0B22-1111-4222-8333-944455556699}';
    const older = tables();
    older.Property[1].push(['UpgradeCode', UPGRADE_CODE]);
    const newer = tables();
    newer.Property[1].splice(0, 3, ['ProductCode', NEWER], ['ProductName', 'Game'],
        ['ProductVersion', '3.0'], ['UpgradeCode', UPGRADE_CODE]);
    newer.Upgrade = [['UpgradeCode', 'VersionMin', 'VersionMax', 'Language', 'Attributes',
        'Remove', 'ActionProperty'], [[UPGRADE_CODE, '1.0', '3.0', null, 0x100, null, 'OLDER']]];
    newer.CustomAction = [['Action', 'Type', 'Source', 'Target'], [['Stop', 19, null, 'No.']]];
    newer.InstallExecuteSequence[1].push(['InstallExecute', null, 6490], ['Stop', null, 6500]);
    const host = await before();
    const { files } = host;
    for (const [name, each] of /** @type {const} */ ([['one', older], ['two', newer]]))
    {
        const node = files.open(`C:\\src\\${name}.msi`, { write: true, create: true });
        files.write(node, 0, await databaseBytes(typed(packageDatabase(each))));
        files.close(node);
    }
    const memory = new Uint8Array(0x100000);
    let next = 0x20000;
    /** @type {string[]} */
    const said = [];
    const fns = /** @type {any} */ (createMsiFunctions(/** @type {any} */ ({
        guest: guestOver(memory), allocate: (/** @type {number} */ size)=>{
            next += size + 16;
            return next - size - 16;
        },
        free: ()=>{}, hive: host.hive, files, fullPath: (/** @type {string} */ path)=>path,
        callerThread: ()=>null, machine: ()=>MACHINE,
        log: (/** @type {string} */ line)=>said.push(line),
    })));
    const install = (/** @type {string} */ name)=>{
        memory.set(encodeAnsi(`C:\\src\\${name}.msi\0`), 0x100);
        return fns.MsiInstallProductA.handler([0x100, 0]);
    };
    assert.equal(await install('one'), 0);
    const was = await stateOf(host);
    assert.equal(await install('two'), ERROR_INSTALL_FAILURE);
    assert.ok(said.some(line=>/Installation of C:\\WINDOWS\\Installer\\.* answered 0/.test(line)),
        'the old product\'s removal ended well');
    assert.equal(host.registration.productState(PRODUCT), INSTALLSTATE.DEFAULT);
    const now = await stateOf(host);
    assert.deepEqual(now.registry, was.registry);
    assert.deepEqual(now.tree, was.tree);
});
