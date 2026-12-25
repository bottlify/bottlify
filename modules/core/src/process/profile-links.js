/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A user's folders under both of their names. Vista moved them from `Documents and Settings` to
 * `Users`; a bottle that went from one Windows to the other keeps its files where they lie, and
 * the folder's name of the Windows it runs on is a junction there. Nothing is read or moved, so
 * nothing can be lost half way, and the older Windows still finds its own.
 */

import { shellFolders } from '../layers/win32/common/known-folders.js';
import { windowsVersion } from '../layers/win32/kernel32/versions.js';

const IO_REPARSE_TAG_MOUNT_POINT = 0xa0000003;

/** @param {string} path @param {string} folder */
const within = (path, folder)=>path.toLowerCase().startsWith(`${folder.toLowerCase()}\\`);

/**
 * The folders of a user, and those all users share, that lie elsewhere under the other layout:
 * where this Windows has each, and where the other one has it.
 *
 * @param {import('../layers/win32/kernel32/versions.js').WindowsVersion} windows
 * @returns {{ here: string, there: string }[]}
 */
export function movedFolders(windows){
    const other = windowsVersion(windows.major < 6 ? 'win7' : 'winxp');
    const [ours, theirs] = [shellFolders(windows), shellFolders(other)];
    const all = Object.keys(ours).filter(name=>theirs[name] && theirs[name] !== ours[name]
        && (within(theirs[name], theirs.UserProfiles)
            || within(theirs[name], theirs['Common AppData'])))
        .map(name=>({ here: ours[name], there: theirs[name] }));
    const roots = new Set([other.profiles.user, other.profiles.allUsers, other.profiles.public]);
    return all.filter(({ there })=>!roots.has(there));
}

/**
 * Those that get a link, and those left out, which lie inside another there and not here: the
 * pictures of `My Documents`, a folder apart since Vista. `by` is where the files are found here.
 *
 * @param {import('../layers/win32/kernel32/versions.js').WindowsVersion} windows
 */
export function linkedFolders(windows){
    const folders = movedFolders(windows);
    const linked = folders.filter(one=>!folders.some(({ here, there })=>
        within(one.there, there) || within(one.here, here)));
    const inside = folders.flatMap(one=>{
        const around = linked.find(({ there })=>within(one.there, there));
        return !around || linked.some(({ here })=>within(one.here, here)) ? []
            : [{ ...one, by: `${around.here}${one.there.slice(around.there.length)}` }];
    });
    return { linked, inside };
}

/**
 * Links the folders a volume has under the other layout alone, one inside another of them left
 * out: that one's link reaches its files, and a walk would count them twice. A folder with
 * files of its own under this one's name stays as it is: both have files then, which is said.
 *
 * @param {any} filesystem  its volumes laid
 * @param {import('../layers/win32/kernel32/versions.js').WindowsVersion} windows
 * @param {(detail: string) => void} said
 * @returns {string[]}  the folders linked
 */
export function linkProfiles(filesystem, windows, said){
    /** Whether a directory holds a file, or a link, at any depth. @param {string} path */
    const holds = path=>filesystem.list(path).some((/** @type {any} */ child)=>
        !child.directory || child.reparseTag || holds(`${path}\\${child.name}`));
    /** @param {string} path  Of directories alone. */
    const clear = path=>{
        for (const { name } of filesystem.list(path))
        {
            clear(`${path}\\${name}`);
        }
        filesystem.removeDirectory(path);
    };
    const linked = [];
    const { linked: folders, inside } = linkedFolders(windows);
    for (const { here, there } of folders)
    {
        // Where the path leads, a link on the way taken: a folder that is one is no place of files.
        const theirs = filesystem.stat(there);
        const ours = filesystem.stat(here);
        if (!theirs?.directory || theirs.reparseTag || !holds(there) || ours?.reparseTag)
        {
            continue;
        }
        if (ours && holds(here))
        {
            said(`${here} and ${there} both have files: a program sees the first alone`);
            continue;
        }
        const directories = ours ? directoriesIn(filesystem, here) : [];
        if (ours)
        {
            clear(here);
        }
        filesystem.createDirectory(here);
        filesystem.setReparse(here, { tag: IO_REPARSE_TAG_MOUNT_POINT, data: null, target: there });
        for (const directory of directories.filter(path=>!filesystem.stat(path)))
        {
            filesystem.createDirectory(directory);
        }
        linked.push(here);
    }
    for (const { here, there, by } of inside)
    {
        const found = filesystem.stat(there);
        if (found?.directory && !found.reparseTag && holds(there))
        {
            said(`${here} does not show the files of ${there}, which are in ${by}`);
        }
    }
    return linked;
}

/** @param {any} filesystem @param {string} path @returns {string[]}  a parent before its own */
const directoriesIn = (filesystem, path)=>filesystem.list(path).flatMap(
    (/** @type {any} */ { name })=>[`${path}\\${name}`,
        ...directoriesIn(filesystem, `${path}\\${name}`)]);
