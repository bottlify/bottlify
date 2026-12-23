/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a file dialog makes of what a person types and picks, apart from its
 * window: which folder it opens in, what a folder shows under a filter, and
 * whether a name is a folder to enter, a pattern to list by or the answer.
 */

import { absolutePath } from '../user32/dlgdir.js';

/** Whether a file can have the name; its folder was cut off before. @param {string} name */
const nameable = name=>name !== '' && ![...name].some(unit=>'<>:"/\\|?*'.includes(unit)
    || unit < ' ');

/** @typedef {import('../kernel32/files.js').FileSystem} FileSystem */
/** @typedef {import('../kernel32/files.js').DirectoryEntry} DirectoryEntry */

/**
 * What a dialog is asked for, by whichever call: an extension without its dot; `createPrompt`
 * and `overwritePrompt` ask before a file is made or written over; `writable` refuses a
 * read-only file or disc; `anyName` leaves the name for the program to judge.
 *
 * @typedef {{ kind: 'open' | 'save' | 'folder', defaultExtension?: string, multiple?: boolean,
 *     pathMustExist?: boolean, fileMustExist?: boolean, createPrompt?: boolean,
 *     overwritePrompt?: boolean, writable?: boolean, anyName?: boolean }} FileRequest
 */

/**
 * @typedef {'bad-name' | 'missing-file' | 'missing-path' | 'read-only'
 *     | 'write-protected'} Refusal
 */

/**
 * One of: nothing (no name); a folder to enter, a pattern to list by, or both; a refusal and
 * the path it is about; the paths chosen, with a question to put first.
 *
 * @typedef {{ enter?: string, pattern?: string, refused?: Refusal, name?: string,
 *     paths?: string[], ask?: 'create' | 'overwrite' }} Understood
 */

/** @param {string} path  An absolute one. @returns {[string, string]} its folder and its name */
export const splitPath = path=>{
    const cut = path.lastIndexOf('\\');
    return [cut <= 2 ? path.slice(0, 3) : path.slice(0, cut), path.slice(cut + 1)];
};

/** @param {FileSystem} files @param {string} folder @param {string} path */
const within = (files, folder, path)=>absolutePath(
    Object.assign(Object.create(files), { currentDirectory: ()=>folder }), path);

/** @param {FileSystem} files @param {string} path */
const isFolder = (files, path)=>{
    const found = files.stat(path);
    return !!found?.exists && found.isDirectory;
};

/**
 * One name against the options: its path, or why it is refused.
 *
 * @param {FileSystem} files @param {FileRequest} request @param {string} folder
 * @param {string} typed @param {boolean} exact  Quoted: no extension is added.
 * @returns {{ path: string, refused?: Refusal }}
 */
const checked = (files, request, folder, typed, exact)=>{
    const bare = within(files, folder, typed);
    const [, given] = splitPath(bare);
    const extension = request.defaultExtension ?? '';
    // A dot at the end asks for no extension, and is no part of the name.
    const path = given.endsWith('.') && !request.anyName ? bare.replace(/\.+$/, '')
        : !exact && extension !== '' && !given.includes('.') && !files.stat(bare)?.exists
            ? `${bare}.${extension}` : bare;
    const [parent, name] = splitPath(path);
    if (!request.anyName && !nameable(name))
    {
        return { path, refused: 'bad-name' };
    }
    const found = files.stat(path);
    if ((request.pathMustExist || request.fileMustExist) && !isFolder(files, parent))
    {
        return { path, refused: 'missing-path' };
    }
    if (!found?.exists && request.fileMustExist && !request.createPrompt)
    {
        return { path, refused: 'missing-file' };
    }
    if ((request.kind === 'save' || request.writable) && files.writeProtected?.(path))
    {
        return { path, refused: 'write-protected' };
    }
    return found?.exists && found.readOnly && request.writable
        ? { path, refused: 'read-only' } : { path };
};

/**
 * What the text of the name field asks for, in the folder shown.
 *
 * @param {FileSystem} files @param {FileRequest} request
 * @param {string} folder @param {string} text
 * @returns {Understood}
 */
export function understood(files, request, folder, text){
    const typed = text.trim();
    if (request.kind === 'folder')
    {
        // The folder shown is the answer where none is named.
        const path = typed === '' ? folder : within(files, folder, typed.replace(/"/g, ''));
        return isFolder(files, path) ? { paths: [path] } : { refused: 'missing-path', name: path };
    }
    if (typed === '')
    {
        return {};
    }
    const quoted = [...typed.matchAll(/"([^"]*)"?/g)].map(([, name])=>name)
        .filter(name=>name !== '');
    const names = quoted.length > 0 ? quoted : [typed];
    if (names.length === 1)
    {
        const path = within(files, folder, names[0]);
        const [parent, name] = splitPath(path);
        if (/[*?]/.test(name))
        {
            return { ...parent.toLowerCase() === folder.toLowerCase() ? {} : { enter: parent },
                pattern: name };
        }
        if (isFolder(files, path))
        {
            return { enter: path };
        }
    }
    /** @type {string[]} */
    const paths = [];
    for (const name of names)
    {
        const { path, refused } = checked(files, request, folder, name, quoted.length > 0);
        // Several names are answered as one folder and the names in it.
        const several = names.length > 1 && (!request.multiple || splitPath(path)[0]
            !== splitPath(paths[0] ?? path)[0]);
        if (refused || several)
        {
            return { refused: refused ?? 'bad-name', name: path };
        }
        paths.push(path);
    }
    const there = files.stat(paths[0])?.exists === true;
    const ask = request.kind === 'save'
        ? (there && request.overwritePrompt ? 'overwrite' : undefined)
        : (!there && request.createPrompt ? 'create' : undefined);
    return { paths, ...ask ? { ask } : {} };
}

/**
 * The filters a program lists as names and pattern lists by turns.
 *
 * @param {string[]} strings
 * @returns {{ name: string, patterns: string[] }[]}
 */
export function filtersOf(strings){
    const filters = [];
    for (let at = 0; at < strings.length; at += 2)
    {
        const patterns = (strings[at + 1] ?? '').split(';').map(pattern=>pattern.trim())
            .filter(pattern=>pattern !== '');
        filters.push({ name: strings[at], patterns: patterns.length > 0 ? patterns : ['*.*'] });
    }
    return filters;
}

/**
 * The extension a name is given: the one the filter chosen names, else the program's.
 *
 * @param {string} given  The program's, without a dot; empty adds none. @param {string[]} patterns
 */
export const extensionFor = (given, patterns)=>(given === '' ? ''
    : /^\*\.([^*?.]+)$/.exec(patterns[0] ?? '')?.[1] ?? given);

/** @param {string} pattern  `*.*` is every name, one without a dot too. */
const expressionOf = pattern=>(pattern === '*.*' ? /^/ : new RegExp(`^${pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i'));

/**
 * What a folder shows: its folders, then the files one of the patterns matches, by name.
 *
 * @template {DirectoryEntry} Entry
 * @param {Entry[]} entries @param {string[]} patterns @param {boolean} [hidden]  Those too.
 * @returns {Entry[]}
 */
export function matching(entries, patterns, hidden = false){
    const expressions = patterns.map(expressionOf);
    return entries.filter(entry=>(hidden || !entry.hidden)
        && (entry.isDirectory ? entry.name !== '.' && entry.name !== '..'
            : expressions.some(expression=>expression.test(entry.name))))
        .sort((one, other)=>Number(other.isDirectory) - Number(one.isDirectory)
            || one.name.localeCompare(other.name, undefined, { sensitivity: 'base' }));
}

/**
 * Where a dialog opens and the name it shows: the folder of a name given with one, the folder
 * asked for, the one a file was last chosen in, the current directory - the first that is there.
 *
 * @param {FileSystem} files
 * @param {{ name?: string, directory?: string, last?: string }} request
 * @returns {{ folder: string, name: string }}
 */
export function startOf(files, { name = '', directory = '', last = '' }){
    const [parent, file] = /[\\/:]/.test(name) ? splitPath(absolutePath(files, name)) : ['', name];
    const folder = [parent, directory && absolutePath(files, directory), last]
        .find(path=>path !== '' && isFolder(files, path)) ?? files.currentDirectory();
    return { folder, name: file };
}
