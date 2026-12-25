/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkProfiles, linkedFolders } from './profile-links.js';
import { testPageFile } from './page-file.fixture.js';
import { filesystemModule } from '../layers/filesystem/module.js';
import { logHost } from '../layers/log/testing.fixture.js';
import { shellFolderDirectories } from '../layers/win32/common/known-folders.js';
import { windowsVersion } from '../layers/win32/kernel32/versions.js';

const [XP, SEVEN, TEN] = ['winxp', 'win7', 'win10'].map(windowsVersion);
const OLD = 'C:\\Documents and Settings\\User';
const NEW = 'C:\\Users\\User';

/** A volume with files, its Windows' own folders made. @param {any} windows @param {string[]} files */
async function volume(windows, files){
    const fs = await filesystemModule.create({ pageFile: await testPageFile() }, await logHost());
    const made = (/** @type {string} */ path)=>{
        if (!fs.stat(path))
        {
            fs.createDirectory(path);
        }
    };
    shellFolderDirectories(windows).forEach(made);
    for (const path of files)
    {
        const parts = path.split('\\');
        parts.slice(1, -1).forEach((_, i)=>made(parts.slice(0, i + 2).join('\\')));
        fs.apply([{ path, bytes: Uint8Array.of(1) }]);
    }
    /** @type {string[]} */
    const said = [];
    return { fs, said, link: ()=>linkProfiles(fs, windows, detail=>said.push(detail)) };
}

/** Every file under a folder, links followed as by a program that knows of none.
 * @param {any} fs @param {string} path @returns {string[]} */
const walk = (fs, path, depth = 0)=>{
    assert.ok(depth < 20, `${path} goes round`);
    return fs.list(path).flatMap((/** @type {any} */ { name, directory })=>(directory
        ? walk(fs, `${path}\\${name}`, depth + 1) : [`${path}\\${name}`]));
};

test('no folder is linked inside another, on any Windows, here or there', ()=>{
    for (const windows of [XP, SEVEN, TEN])
    {
        const { linked: folders } = linkedFolders(windows);
        assert.ok(folders.length >= 5, `${windows.name} has ${folders.length}`);
        for (const side of /** @type {const} */ (['here', 'there']))
        {
            const paths = folders.map(one=>one[side]);
            assert.deepEqual(paths.filter(path=>paths.some(other=>
                path.startsWith(`${other}\\`))), []);
        }
    }
});

test('files stay where they lie and are under the new names too, each once in a walk', async()=>{
    const saves = ['Application Data\\Game\\a.sav', 'Local Settings\\Application Data\\Game\\b.sav',
        'My Documents\\My Games\\c.sav', 'My Documents\\My Pictures\\d.png'];
    const { fs, link, said } = await volume(SEVEN, saves.map(path=>`${OLD}\\${path}`));
    assert.deepEqual(link(), [`${NEW}\\Documents`, `${NEW}\\AppData\\Local`,
        `${NEW}\\AppData\\Roaming`]);
    assert.deepEqual(walk(fs, 'C:\\Users').sort(), ['AppData\\Local\\Game\\b.sav',
        'AppData\\Roaming\\Game\\a.sav', 'Documents\\My Games\\c.sav',
        'Documents\\My Pictures\\d.png'].map(path=>`${NEW}\\${path}`));
    assert.deepEqual(walk(fs, OLD).sort(), saves.map(path=>`${OLD}\\${path}`).sort());
    // The folders Windows promises are there through the links as well.
    assert.deepEqual(shellFolderDirectories(SEVEN).filter(path=>!fs.stat(path)), []);
    const pictures = `${NEW}\\Pictures does not show the files of `
        + `${OLD}\\My Documents\\My Pictures, which are in ${NEW}\\Documents\\My Pictures`;
    assert.deepEqual(said, [pictures]);
    assert.deepEqual([link(), said], [[], [pictures, pictures]],
        'a second start changes nothing, and says it again');

    fs.removeDirectory(`${NEW}\\AppData\\Roaming`);
    assert.equal(walk(fs, OLD).length, saves.length, 'a link removed leaves the files');
});

test('a bottle made on 7 has its files under XP\'s names on XP', async()=>{
    const { fs, link } = await volume(XP, [`${NEW}\\AppData\\Roaming\\Game\\a.sav`]);
    assert.deepEqual(link(), [`${OLD}\\Application Data`]);
    assert.ok(fs.stat(`${OLD}\\Application Data\\Game\\a.sav`));
});

test('a folder with files under both names keeps its own, and it is said; none is linked for none',
    async()=>{
        const both = await volume(SEVEN, [`${OLD}\\Application Data\\a.sav`,
            `${NEW}\\AppData\\Roaming\\b.sav`]);
        assert.deepEqual(both.link(), []);
        assert.equal(both.said.length, 1);
        assert.deepEqual(walk(both.fs, 'C:\\Users'), [`${NEW}\\AppData\\Roaming\\b.sav`]);
        const fresh = await volume(SEVEN, []);
        assert.deepEqual([fresh.link(), fresh.said], [[], []]);
    });
