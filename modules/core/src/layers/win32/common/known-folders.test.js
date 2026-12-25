/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
    KNOWN_FOLDERS, folderByCsidl, folderByGuid, folderValues, shellFolderDirectories, shellFolders,
} from './known-folders.js';
import { WINDOWS_VERSIONS } from '../kernel32/versions.js';

const { winxp, win2000, win7, win10 } = WINDOWS_VERSIONS;

test('each folder has one row: no GUID, CSIDL or name twice, and its parent there', ()=>{
    const keys = KNOWN_FOLDERS.flatMap(({ id, guid, name, csidl = [] })=>[`id ${id}`,
        `guid ${guid}`, `name ${name}`, ...csidl.map(one=>`csidl ${one}`)]);
    assert.deepEqual(keys.filter((key, index)=>keys.indexOf(key) !== index), []);
    const ids = new Set([...KNOWN_FOLDERS.map(row=>row.id), 'AllUsers']);
    for (const row of KNOWN_FOLDERS)
    {
        assert.match(row.guid, /^[0-9A-F]{8}(-[0-9A-F]{4}){3}-[0-9A-F]{12}$/, row.id);
        assert.equal(folderByGuid(`{${row.guid}}`), row);
        row.csidl?.forEach(csidl=>assert.equal(folderByCsidl(csidl), row));
        for (const place of [row.under, row.older, row.ten])
        {
            assert.ok(!place || ids.has(place[0]), `${row.id} under ${place?.[0]}`);
        }
        assert.equal(row.category === 'virtual', row.parsing !== undefined, row.id);
    }
});

test('a folder is where its Windows has it', ()=>{
    const seven = shellFolders(win7);
    const home = 'C:\\Users\\User';
    const table = /** @type {[string, string][]} */ ([
        ['LocalAppDataLow', `${home}\\AppData\\LocalLow`], ['SavedGames', `${home}\\Saved Games`],
        ['Downloads', `${home}\\Downloads`], ['Links', `${home}\\Links`],
        ['Contacts', `${home}\\Contacts`], ['Searches', `${home}\\Searches`],
        ['My Pictures', `${home}\\Pictures`], ['Public', 'C:\\Users\\Public'],
        ['CommonDownloads', 'C:\\Users\\Public\\Downloads'], ['UserProfiles', 'C:\\Users'],
        ['SendTo', `${home}\\AppData\\Roaming\\Microsoft\\Windows\\SendTo`],
        ['User Pinned', `${home}\\AppData\\Roaming\\Microsoft\\Internet Explorer\\Quick Launch`
            + '\\User Pinned'],
        ['Cookies', `${home}\\AppData\\Roaming\\Microsoft\\Windows\\Cookies`]]);
    for (const [name, path] of table)
    {
        assert.equal(seven[name], path, name);
    }
    assert.equal(seven.Screenshots, undefined, 'Windows 8\'s');
    assert.equal(shellFolders(win10).Screenshots, `${home}\\Pictures\\Screenshots`);
    assert.equal(shellFolders(win10).Cookies,
        `${home}\\AppData\\Local\\Microsoft\\Windows\\INetCookies`);

    const xp = shellFolders(winxp);
    const documents = 'C:\\Documents and Settings\\User\\My Documents';
    assert.equal(xp['My Music'], `${documents}\\My Music`);
    assert.equal(xp['CommonMusic'],
        'C:\\Documents and Settings\\All Users\\Documents\\My Music');
    assert.equal(xp.SendTo, 'C:\\Documents and Settings\\User\\SendTo');
    assert.equal(xp.LocalAppDataLow, undefined);
    assert.equal(xp.Public, undefined);
    assert.deepEqual(shellFolders(win2000), xp);
});

test('a 64-bit Windows has both program folders, and a process its own', ()=>{
    /** @param {object} process */
    const programs = process=>{
        const at = shellFolders(win7, process);
        return [at.ProgramFiles, at.ProgramFilesX86, at.ProgramFilesX64, at.ProgramFilesCommon,
            at.SystemX86].map(path=>path.slice(3));
    };
    const [wide, narrow] = ['Program Files', 'Program Files (x86)'];
    assert.deepEqual(programs({}), [wide, wide, wide, `${wide}\\Common Files`,
        'WINDOWS\\system32']);
    assert.deepEqual(programs({ machine64: true }), [narrow, narrow, wide,
        `${narrow}\\Common Files`, 'WINDOWS\\SysWOW64']);
    assert.deepEqual(programs({ machine64: true, long: true }), [wide, narrow, wide,
        `${wide}\\Common Files`, 'WINDOWS\\SysWOW64']);
});

test('a new profile has the folders Windows makes with it, and not those a program does', ()=>{
    const there = shellFolderDirectories(win7);
    const seven = shellFolders(win7);
    for (const name of ['LocalAppDataLow', 'SavedGames', 'Downloads', 'Links', 'Contacts',
        'My Video', 'SendTo', 'Common Templates', 'CommonPictures'])
    {
        assert.ok(there.includes(seven[name]), name);
    }
    for (const name of ['UserProgramFiles', 'OEM Links', 'DocumentsLibrary', 'CD Burning'])
    {
        assert.ok(seven[name] && !there.includes(seven[name]), name);
    }
    assert.ok(!shellFolderDirectories(winxp).some(path=>/LocalLow|\\Users/.test(path)));
});

test('Shell Folders lists a folder by its name, and one without a CSIDL by its GUID', ()=>{
    const seven = shellFolders(win7);
    const user = folderValues('user', seven);
    assert.equal(user.values['{A520A1A4-1780-4FF6-BD18-167343C5AF16}'], seven.LocalAppDataLow);
    assert.equal(user.values['My Pictures'], seven['My Pictures']);
    assert.equal(user.values.Fonts, seven.Fonts);
    assert.equal(user.values['Common Desktop'], undefined);
    const common = folderValues('common', seven).values;
    assert.equal(common['Common AppData'], 'C:\\ProgramData');
    assert.equal(common.CommonMusic, 'C:\\Users\\Public\\Music');

    const older = folderValues('user', shellFolders(winxp));
    assert.ok(!('{A520A1A4-1780-4FF6-BD18-167343C5AF16}' in older.values));
    assert.deepEqual(older.owned, user.owned, 'what this Windows lacks is taken away');
});
