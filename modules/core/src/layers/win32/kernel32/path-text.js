/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the text of a path says, read by its characters: a loading program names thousands of
 * files, each asked about several times on the way to its handle, and a regular expression or a
 * list of pieces is garbage at every one. `path-text.test.js` holds it to the expressions.
 */

const BACKSLASH = 0x5c;
const SLASH = 0x2f;
const COLON = 0x3a;
const DOT = 0x2e;
const SPACE = 0x20;

/** @param {number} unit */
const isSeparator = unit=>unit === BACKSLASH || unit === SLASH;

/** Whether a path begins with a drive, `C:`. @param {string} path */
export const hasDrive = path=>{
    const letter = path.charCodeAt(0) | 0x20;
    return letter >= 0x61 && letter <= 0x7a && path.charCodeAt(1) === COLON
        && path.charCodeAt(0) < 0x80;
};

/** Whether it is a drive's root and no more, by either slash. @param {string} path */
export const isDriveRoot = path=>
    path.length === 3 && hasDrive(path) && isSeparator(path.charCodeAt(2));

/** Whether it needs no directory to start from: a drive's root on, or a UNC name. @param {string} path */
export const isAbsolute = path=>(hasDrive(path) && path.charCodeAt(2) === BACKSLASH)
    || path.startsWith('\\\\');

/** A list for the characters of a path being written, by its length. @type {number[][]} */
const lists = [];
/** MAX_PATH: one longer is rare, and turned as any text. */
const LISTED = 260;

/**
 * The path by backslashes alone. Written from its characters: pieces put together are a string
 * for each slash, and one more as they are first read.
 *
 * @param {string} path
 */
export function byBackslashes(path){
    if (!path.includes('/'))
    {
        return path;
    }
    if (path.length > LISTED)
    {
        return path.replaceAll('/', '\\');
    }
    const written = lists[path.length] ??= new Array(path.length).fill(0);
    for (let i = 0; i < path.length; i++)
    {
        const unit = path.charCodeAt(i);
        written[i] = unit === SLASH ? BACKSLASH : unit;
    }
    return String.fromCharCode.apply(null, written);
}

/** Whether its last character is a separator. @param {string} path */
export const endsInSeparator = path=>isSeparator(path.charCodeAt(path.length - 1));

/** Whether a wildcard stands in it, from a character on. @param {string} path @param {number} [from] */
export const hasWildcard = (path, from = 0)=>path.includes('*', from) || path.includes('?', from);

/**
 * Whether it is an absolute path with nothing to turn: a drive's, by backslashes alone, no name
 * empty or ending in a dot or a space.
 *
 * @param {string} path
 */
export function isPlainPath(path){
    if (!hasDrive(path) || path.charCodeAt(2) !== BACKSLASH)
    {
        return false;
    }
    let before = BACKSLASH;
    for (let i = 3; i < path.length; i++)
    {
        const unit = path.charCodeAt(i);
        if (unit === SLASH || (unit === BACKSLASH && endsNoName(before)))
        {
            return false;
        }
        before = unit;
    }
    return !endsNoName(before);
}

/** Whether a name cannot end in it, an empty one's separator among them. @param {number} unit */
const endsNoName = unit=>unit === BACKSLASH || unit === DOT || unit === SPACE;

/**
 * Where an absolute path by backslashes leads: its empty names and steps taken, and each name as
 * the volume keeps it.
 *
 * @param {string} path
 */
export function settledPath(path){
    if (isPlainPath(path))
    {
        return path;
    }
    // A UNC path's root is its leading pair of separators; anything else
    // rooted here is a drive letter, colon, separator.
    const root = path.startsWith('\\\\') ? '\\\\' : path.slice(0, 3);
    /** @type {string[]} */
    const parts = [];
    const pieces = path.slice(root.length).split('\\');
    for (let i = 0; i < pieces.length; i++)
    {
        const part = pieces[i];
        if (part === '..')
        {
            parts.pop();
        }
        else if (part !== '' && part !== '.')
        {
            const kept = keptName(part, i === pieces.length - 1);
            if (kept !== '')
            {
                parts.push(kept);
            }
        }
    }
    return root + parts.join('\\');
}

/**
 * A name cannot end in a dot or a space: the last one's are dropped (`file.txt. ` is `file.txt`,
 * and a name of nothing else names nothing), and a folder's single dot before a separator. A
 * pattern's dots are its own (`*.` is a name with no extension): FindFirstFile reads them.
 *
 * @param {string} name @param {boolean} last
 */
function keptName(name, last){
    if (hasWildcard(name))
    {
        return name;
    }
    let end = name.length;
    if (last)
    {
        while (end > 0 && endsNoName(name.charCodeAt(end - 1)))
        {
            end--;
        }
    }
    else if (end > 1 && name.charCodeAt(end - 1) === DOT && name.charCodeAt(end - 2) !== DOT)
    {
        end--;
    }
    return name.slice(0, end);
}
