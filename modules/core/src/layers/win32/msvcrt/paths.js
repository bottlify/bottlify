/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Paths and the directory operations that go with them.
 *
 * The splitting half is pure text and has no filesystem behind it at all:
 * `_splitpath` never asks whether anything exists, which is why it is safe to
 * call on a name that is about to be created. Its rules are entirely
 * positional -- the drive is what precedes a colon, the directory is everything
 * through the last separator, the extension is the last dot in what remains --
 * and every one of its four outputs may be null, meaning the caller did not
 * want that piece.
 *
 * The operating half returns zero for success and -1 for failure, the C
 * convention and the opposite of the Win32 one sitting beside it in this
 * runtime. Getting that backwards makes every operation appear to fail. A
 * failure says why in errno, with the codes each function documents.
 */

import { EACCES, EBADF, EEXIST, EINVAL, ENOENT, ENOTEMPTY, ERANGE } from './globals.js';
import { encodeAnsi } from '../kernel32/locale.js';
import { lowDword, wholeAddress } from '../common/pointers.js';
import { fieldOf, struct, write as writeField } from '../../../system/layout.js';
import { bufferPort } from '../../../system/port.js';
import { cdecl, twins } from './cdecl.js';
import { ownedByAll } from './thread-own.js';

/** The last errors DeleteFile and RemoveDirectory leave. */
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_ACCESS_DENIED = 5;
const ERROR_DIR_NOT_EMPTY = 145;

const MAX_STRING = 1 << 20;

/** A record's name: MAX_PATH characters, the terminator among them. */
const MAX_PATH = 260;

/**
 * The `_finddata_t` family as io.h declares it: the attributes, the three
 * times, the size and 260 characters of name, each on its natural alignment
 * (a 64-bit time or size on eight, so `__finddata64_t`'s attributes are
 * followed by four bytes of padding). None holds a pointer: each is the same
 * at either width.
 *
 * @param {'i32' | 'i64'} time  `__time32_t` or `__time64_t`
 * @param {'u32' | 'i64'} size  `_fsize_t` or `__int64`
 * @param {'u8' | 'u16'} unit  the name's characters
 */
const findData = (time, size, unit)=>struct([['attrib', 'u32'], ['time_create', time],
    ['time_access', time], ['time_write', time], ['size', size], ['name', unit, MAX_PATH]]);

/** The records, by the bits of their times and, after an i, of their size; `w` has wide names.
 * @type {Record<string, import('../../../system/layout.js').Table>} */
const FINDDATA = Object.fromEntries([['', 'u8'], ['w', 'u16']].flatMap(([prefix, unit])=>[
    ['32', 'i32', 'u32'], ['32i64', 'i32', 'i64'], ['64i32', 'i64', 'u32'], ['64', 'i64', 'i64'],
].map(([name, time, size])=>[`${prefix}${name}`, findData(/** @type {any} */ (time),
    /** @type {any} */ (size), /** @type {any} */ (unit)).at()])));

/** What follows `_findfirst` in a name, and the record it fills in a 32- and a 64-bit process. */
const FOUND = [['', '32', '64i32'], ['i64', '32i64', '64'], ['32', '32', '32'],
    ['32i64', '32i64', '32i64'], ['64', '64', '64'], ['64i32', '64i32', '64i32']];

/** @typedef {import('../../../system/layout.js').Table} FindLayout */

/** Whether a record's name is wide characters. @param {FindLayout} layout */
const isWide = layout=>fieldOf(layout, 'name')?.size === 2;
const MAX_NAME = 259;

/** The attributes FindFirstFile reports, which `_findfirst` passes on. */
const A_SUBDIR = 0x10;
const A_ARCH = 0x20;

/** The fixed part of a tmpnam name, as the runtime spells it from its process. */
const TMPNAM_STEM = '1c';
/** What `_mktemp`'s template ends in, and the number its digits come from. */
const MKTEMP_X = 'XXXXXX';
const MKTEMP_PROCESS = 0x1c;

const TMPNAM_BUFFER = 260;

/**
 * Splits a path into drive, directory, filename and extension.
 *
 * Under a double-byte code page a byte that trails a lead byte is part of its
 * character, whatever byte it is: the second byte of a Shift-JIS character
 * may be a backslash's, and is no separator.
 *
 * @param {string} path  Read in the ANSI page, a character a byte -- or, `wide`,
 *     in UTF-16, where every unit is a character and none is a lead byte.
 * @param {(byte: number) => boolean} [isLead]  The multibyte page's lead bytes.
 * @param {boolean} [wide]
 * @returns {{ drive: string, directory: string, name: string, extension: string }}
 */
export function splitPath(path, isLead = ()=>false, wide = false){
    let rest = path;
    let drive = '';
    if (/^[A-Za-z]:/.test(rest))
    {
        drive = rest.slice(0, 2);
        rest = rest.slice(2);
    }

    // Both separators count: a path assembled from a configuration file and a
    // constant usually contains one of each.
    const bytes = wide ? Array.from(rest, unit=>unit.charCodeAt(0)) : encodeAnsi(rest);
    let lastSeparator = -1;
    for (let at = 0; at < bytes.length; at++)
    {
        if (!wide && isLead(bytes[at]) && at + 1 < bytes.length)
        {
            at++;
        }
        else if (bytes[at] === 0x5c || bytes[at] === 0x2f)
        {
            lastSeparator = at;
        }
    }
    const directory = lastSeparator === -1 ? '' : rest.slice(0, lastSeparator + 1);
    const file = rest.slice(lastSeparator + 1);

    const dot = file.lastIndexOf('.');
    // A leading dot is part of the name, not an empty extension.
    return dot <= 0
        ? { drive, directory, name: file, extension: '' }
        : { drive, directory, name: file.slice(0, dot), extension: file.slice(dot) };
}

/**
 * Resolves a path against a working directory, flattening `.` and `..`.
 *
 * @param {string} path
 * @param {string} current
 */
export function fullPath(path, current){
    const rooted = /^[A-Za-z]:[\\/]/.test(path)
        ? path
        : (/^[\\/]/.test(path)
            ? `${current.slice(0, 2)}${path}`
            : `${current.replace(/[\\/]+$/, '')}\\${path}`);

    const drive = rooted.slice(0, 2);
    /** @type {string[]} */
    const parts = [];
    for (const part of rooted.slice(2).split(/[\\/]+/))
    {
        if (part === '' || part === '.')
        {
            continue;
        }
        if (part === '..')
        {
            // Above the root is the root: this is what the filesystem does,
            // and letting it go higher would produce a path with no drive.
            parts.pop();
            continue;
        }
        parts.push(part);
    }
    return `${drive}\\${parts.join('\\')}`;
}

/**
 * A search specification as the directory to look in and the pattern its
 * last component is. A root keeps its separator, so "C:\*.*" looks in
 * "C:\" and not in wherever "C:" alone would mean.
 *
 * @param {string} spec
 */
export const splitSearch = spec=>{
    const cut = Math.max(spec.lastIndexOf('\\'), spec.lastIndexOf('/'));
    if (cut < 0)
    {
        const drive = /^[A-Za-z]:/.test(spec) ? spec.slice(0, 2) : '.';
        return { directory: drive, pattern: drive === '.' ? spec : spec.slice(2) };
    }
    const parent = spec.slice(0, cut);
    const rooted = parent === '' || parent.endsWith(':');
    return {
        directory: rooted ? spec.slice(0, cut + 1) : parent,
        pattern: spec.slice(cut + 1),
    };
};


/**
 * @typedef {Object} PathHost
 * @property {import('../common/guest.js').Guest} guest  The process's memory, read
 *           and written in place at its pointer width (`host.guest`).
 * @property {import('./thread-own.js').ThreadOwned} [ofThread]  each thread's own
 * @property {(bytes: number) => number} allocate
 * @property {() => string[]} [drives]  Letters the filesystem has mounted.
 * @property {any} files  The volume: stat, list, remove, rename, mkdir and the
 *           current directory.
 * @property {(code: number) => void} [errno]  Where a failure says why.
 * @property {(code: number) => void} [setLastError]
 *           kernel32's last error, which a removal leaves as DeleteFile and
 *           RemoveDirectory, which the runtime calls, leave it: a C++ library
 *           over the runtime reads its error code there.
 * @property {(name: string) => string | null} [getenv]
 *           The runtime's own environment, where `_tempnam` finds TMP and
 *           `_searchenv` the list of directories it is named.
 * @property {(byte: number) => boolean} [isLead]
 *           The multibyte code page's lead bytes, which `_splitpath` reads by.
 */

/**
 * @param {PathHost} host
 */
export function createPathFunctions(host){
    const { guest } = host;
    /** A 64-bit process, whose time_t is an __int64. */
    const time64 = guest.pointerSize === 8;

    /**
     * A path as each width reads and writes it where it lies: ANSI in the page
     * a path is read in, or UTF-16, at most MAX_STRING characters. A write to
     * no buffer writes nothing, as `_splitpath` leaves a part it is given no
     * room for.
     *
     * @typedef {{ unit: 1 | 2, read: (pointer: number) => string,
     *     write: (pointer: number, text: string) => void }} Form
     * @type {Record<'ansi' | 'utf16', Form>}
     */
    const widths = {
        ansi: {
            unit: 1,
            read: pointer=>guest.cstr(wholeAddress(pointer), MAX_STRING),
            write: (pointer, text)=>void (wholeAddress(pointer) !== 0
                && guest.writeAnsi(wholeAddress(pointer), text)),
        },
        utf16: {
            unit: 2,
            read: pointer=>guest.wstr(wholeAddress(pointer), MAX_STRING * 2),
            write: (pointer, text)=>void (wholeAddress(pointer) !== 0
                && guest.writeWide(wholeAddress(pointer), text)),
        },
    };
    const { ansi, utf16 } = widths;

    /** @param {number} code */
    const fail = code=>{
        host.errno?.(code);
    };

    /** @param {string} path */
    const exists = path=>host.files.stat(path)?.exists === true;

    /**
     * @param {string} sig
     * @param {(args: number[]) => number} act  Zero, or the errno it failed with.
     * @param {number} [paths]  How many of the first arguments are paths, which
     *     msvcrt refuses when null with -1 and EINVAL rather than reading.
     */
    const operation = (sig, act, paths = 1)=>cdecl(sig,
        args=>outcome(args.slice(0, paths), ()=>act(args)), -1);

    /**
     * What a function that acts on `paths` answers: 0, or -1 with errno saying why.
     *
     * @param {number[]} paths @param {() => number} act
     */
    const outcome = (paths, act)=>{
        const code = paths.some(path=>wholeAddress(path) === 0) ? EINVAL : act();
        if (code === 0)
        {
            return 0;
        }
        fail(code);
        return -1;
    };

    /**
     * A name into a buffer of `size` characters, errno's code the answer: EINVAL for no buffer
     * and ERANGE for one the name does not fit.
     *
     * @param {Form} form @param {number} buffer @param {number} size @param {() => string} name
     */
    const nameInto = (form, buffer, size, name)=>{
        const text = wholeAddress(buffer) === 0 ? '' : name();
        const code = text === '' ? EINVAL : text.length + 1 > wholeAddress(size) ? ERANGE : 0;
        if (code === 0)
        {
            form.write(buffer, text);
            return 0;
        }
        fail(code);
        return code;
    };

    /**
     * A folder into the caller's buffer, or one allocated of at least `size` characters, larger
     * only if the path needs it: a caller appends a file's name to it in place.
     *
     * @param {Form} form @param {string} text @param {number} buffer @param {number} size
     */
    const folderInto = (form, text, buffer, size)=>{
        const made = wholeAddress(buffer) === 0;
        const needed = text.length + 1;
        if (!made && needed > (size | 0))
        {
            fail(ERANGE);
            return 0;
        }
        const at = made ? host.allocate(Math.max(needed, size | 0) * form.unit) : buffer;
        form.write(at, text);
        return at;
    };

    /**
     * tmpnam's next name: in the root of the current drive, a backslash, 's', the stem, a dot
     * and a count - nothing after the dot the first time.
     */
    const nextTmpnam = ()=>{
        for (;;)
        {
            const name = `\\s${TMPNAM_STEM}.${tmpnamCount === 0 ? '' : tmpnamCount.toString(32)}`;
            tmpnamCount++;
            if (!exists(name))
            {
                return name;
            }
        }
    };

    const mounted = ()=>(host.drives?.() ?? ['C']).map(one=>one[0].toUpperCase());
    /** Whether a drive is there; 0 is the current one, A is 1. @param {number} drive */
    const letterOf = drive=>{
        const letter = (drive === 0 ? host.files.currentDirectory()[0]
            : drive >= 1 && drive <= 26 ? String.fromCharCode(0x40 + drive) : '').toUpperCase();
        return letter !== '' && mounted().includes(letter) ? letter : null;
    };

    /** `_access`'s modes: whether it is there, may be written, read, or both. */
    const ACCESS_MODES = [0, 2, 4, 6];
    /** 0 or the errno. Nothing marks a file unreadable, so it is whether the path is there.
     * @param {string} path */
    const accessOf = path=>(exists(path) ? 0 : ENOENT);

    /**
     * A directory and a name in it, one separator between.
     *
     * @param {string} directory @param {string} name
     */
    const within = (directory, name)=>(/[\\/]$/.test(directory) ? `${directory}${name}`
        : `${directory}\\${name}`);

    /**
     * _makepath's joining: the drive's first character and a colon, the
     * directory with a separator after it, the name, and the extension after
     * a dot -- each only where it is given.
     *
     * @param {string} drive @param {string} directory @param {string} name
     * @param {string} extension
     */
    const makePath = (drive, directory, name, extension)=>{
        const folder = directory === '' ? '' : within(directory, '');
        const suffix = extension === '' || extension.startsWith('.') ? extension
            : `.${extension}`;
        return (drive === '' ? '' : `${drive[0]}:`) + folder + name + suffix;
    };

    /**
     * _searchenv's search: the current directory, then each directory of the
     * variable's list in turn -- separated by semicolons outside quotes, the
     * quotes themselves dropped, an empty one skipped.
     *
     * @param {string} file @param {string} variable
     * @returns {string | null}
     */
    const searchEnvironment = (file, variable)=>{
        const here = within(host.files.currentDirectory(), file);
        if (exists(here))
        {
            return here;
        }
        /** @type {string[]} */
        const directories = [''];
        let quoted = false;
        for (const character of host.getenv?.(variable) ?? '')
        {
            if (character === '"')
            {
                quoted = !quoted;
            }
            else if (character === ';' && !quoted)
            {
                directories.push('');
            }
            else
            {
                directories[directories.length - 1] += character;
            }
        }
        return directories.filter(entry=>entry !== '').map(entry=>within(entry, file))
            .find(exists) ?? null;
    };

    /**
     * The secure forms' writing of a path: EINVAL for no buffer or no room at
     * all; of a path that does not fit with its terminator, as many characters
     * as leave room for one are written, as msvcrt writes them before it finds
     * it is short, and the first then cleared -- ERANGE.
     *
     * @param {number} pointer @param {number} size  In characters.
     * @param {string | null} text  Null to refuse the arguments.
     * @param {boolean} wide
     */
    const writeSecure = (pointer, size, text, wide)=>{
        if (wholeAddress(pointer) === 0 || (size >>> 0) === 0 || text === null)
        {
            fail(EINVAL);
            return EINVAL;
        }
        const units = wide ? Array.from(text, character=>character.charCodeAt(0))
            : Array.from(encodeAnsi(text));
        const fits = units.length < (size >>> 0);
        const written = fits ? [...units, 0] : [0, ...units.slice(1, (size >>> 0) - 1)];
        const bytes = new Uint8Array(written.length * (wide ? 2 : 1));
        const view = new DataView(bytes.buffer);
        written.forEach((unit, at)=>{
            if (wide)
            {
                view.setUint16(at * 2, unit, true);
            }
            else
            {
                bytes[at] = unit;
            }
        });
        guest.setBytes(wholeAddress(pointer), bytes);
        if (fits)
        {
            return 0;
        }
        fail(ERANGE);
        return ERANGE;
    };

    /**
     * _searchenv_s and _wsearchenv_s: ENOENT, the result empty, for a file
     * none of the directories has; ERANGE for a path that does not fit.
     *
     * @param {string} sig @param {(pointer: number) => string} read
     * @param {(pointer: number, text: string) => void} write
     * @param {number} unit  Bytes a character.
     */
    const searchSecure = (sig, read, write, unit)=>({
        sig,
        convention: /** @type {'cdecl'} */ ('cdecl'),
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [file, variable, result, size])=>{
            if (wholeAddress(file) === 0 || wholeAddress(result) === 0 || (size >>> 0) === 0)
            {
                fail(EINVAL);
                return EINVAL;
            }
            const found = searchEnvironment(read(file),
                wholeAddress(variable) === 0 ? '' : read(variable));
            const length = found === null ? 0
                : unit === 1 ? encodeAnsi(found).length : found.length;
            if (found === null || length + 1 > (size >>> 0))
            {
                write(result, '');
                const code = found === null ? ENOENT : ERANGE;
                fail(code);
                return code;
            }
            write(result, found);
            return 0;
        },
    });

    /** Where a name comes from next: each one given differs from the last. */
    let nextTemporary = 1;

    /** How many names tmpnam has handed out, and each thread's buffers once made, by a
     * character's bytes. */
    let tmpnamCount = 0;
    // cold: once a thread.
    const tmpnamBuffers = (host.ofThread ?? ownedByAll)(()=>[0, 0, 0]);

    /**
     * _tempnam's name: the first directory of TMP's, `dir` and the current
     * one that is a directory, and in it the prefix and a number no file has.
     *
     * @param {string | null} dir @param {string} prefix
     */
    const temporaryName = (dir, prefix)=>{
        /** @param {string | null | undefined} path */
        const isDirectory = path=>!!path && host.files.stat(path)?.isDirectory === true;
        const tmp = host.getenv?.('TMP');
        const directory = [tmp, dir].find(isDirectory) ?? host.files.currentDirectory();
        const joined = /[\\/]$/.test(directory) ? directory : `${directory}\\`;
        for (;; nextTemporary++)
        {
            const name = `${joined}${prefix}${nextTemporary.toString(32)}`;
            if (!exists(name))
            {
                nextTemporary++;
                return name;
            }
        }
    };

    /**
     * The searches `_findfirst` opened, by the handle it answered with: what
     * matched, and how far `_findnext` has walked.
     *
     * @type {Map<number, { entries: any[], next: number }>}
     */
    const searches = new Map();
    let nextSearch = 1;

    /**
     * Fills a whole record of the `_finddata_t` family, each field as wide
     * as its layout declares it. The volume keeps one time per file, the
     * last write, and it stands for all three.
     *
     * @param {number} address @param {any} entry @param {FindLayout} layout
     */
    const writeFound = (address, entry, layout)=>{
        const bytes = new Uint8Array(layout.SIZE);
        const view = bufferPort(bytes);
        writeField(view, 0, layout, 'attrib', entry.isDirectory ? A_SUBDIR : A_ARCH);
        const time = Math.floor((entry.modified ?? 0) / 1000);
        for (const field of ['time_create', 'time_access', 'time_write'])
        {
            writeField(view, 0, layout, field, time);
        }
        writeField(view, 0, layout, 'size', entry.size ?? 0);
        const name = String(entry.name).slice(0, MAX_NAME);
        if (isWide(layout))
        {
            for (let at = 0; at < name.length; at++)
            {
                view.set16(layout.name + at * 2, name.charCodeAt(at));
            }
        }
        else
        {
            bytes.set(encodeAnsi(name), layout.name);
        }
        guest.setBytes(wholeAddress(address), bytes);
    };

    /**
     * `_findfirst` for one layout of the record: a handle for `_findnext`
     * with the first match written out, or -1 with ENOENT when nothing
     * matches or the directory is not there -- the same answers
     * FindFirstFile gives, over the same listing. A wide record's pattern is
     * wide too.
     *
     * @param {string} sig @param {FindLayout} layout
     */
    const findFirst = (sig, layout)=>({
        sig,
        convention: 'cdecl',
        noRoom: -1,
        /** @param {number[]} args */
        handler: ([spec, data])=>{
            if (wholeAddress(spec) === 0 || wholeAddress(data) === 0)
            {
                fail(EINVAL);
                return -1;
            }
            const { directory, pattern } = splitSearch(
                isWide(layout) ? utf16.read(spec) : ansi.read(spec));
            const holder = host.files.stat(directory);
            // "." and ".." first in every folder but a drive's root, as the
            // FindFirstFile this wraps on Windows lists them (kernel32/files.js).
            const dots = pattern === '' || !holder?.isDirectory
                || /^[A-Za-z]:\\?$/.test(directory) || !/^[*?.]+$/.test(pattern) ? []
                : ['.', '..'].map(dot=>({ ...holder, name: dot, isDirectory: true, size: 0 }));
            const entries = pattern !== '' && holder?.isDirectory
                ? [...dots, ...host.files.list(directory, pattern) ?? []]
                : [];
            if (entries.length === 0)
            {
                fail(ENOENT);
                return -1;
            }
            writeFound(data, entries[0], layout);
            const handle = nextSearch++;
            searches.set(handle, { entries, next: 1 });
            return handle;
        },
    });

    /**
     * `_findnext` for one layout -- ENOENT at the end. The searches are one
     * table, whichever record a program asked for them in.
     *
     * @param {string} sig @param {FindLayout} layout
     */
    const findNext = (sig, layout)=>({
        sig,
        convention: 'cdecl',
        noRoom: -1,
        /** @param {number[]} args */
        handler: ([handle, data])=>{
            const search = searches.get(lowDword(handle) | 0);
            if (!search || search.next >= search.entries.length)
            {
                fail(ENOENT);
                return -1;
            }
            writeFound(data, search.entries[search.next++], layout);
            return 0;
        },
    });

    /**
     * Why a removal the volume refused failed: the name is not there, or it
     * is and is not the volume's to remove. The last error is the one
     * DeleteFile or RemoveDirectory leaves: no file, no folder on the way to
     * it, a file the call may not remove (a folder, to DeleteFile) or a folder
     * not empty.
     *
     * @param {string} path @param {number} refused
     */
    const removal = (path, refused)=>{
        if (host.files.remove(path) === true)
        {
            return 0;
        }
        if (exists(path))
        {
            host.setLastError?.(refused === ENOTEMPTY ? ERROR_DIR_NOT_EMPTY : ERROR_ACCESS_DENIED);
            return refused;
        }
        const parent = path.replace(/[\\/][^\\/]*$/, '');
        host.setLastError?.(parent !== path && parent !== '' && !/^[A-Za-z]:$/.test(parent)
            && !exists(parent) ? ERROR_PATH_NOT_FOUND : ERROR_FILE_NOT_FOUND);
        return ENOENT;
    };

    /** @param {Form} form @param {number[]} args */
    const removes = (form, [path])=>outcome([path], ()=>removal(form.read(path), EACCES));

    /**
     * `_mktemp`'s name of a template: null for one without six closing X's,
     * or with every letter taken.
     *
     * @param {string} template
     * @returns {string | null}
     */
    const uniqueName = template=>{
        if (!template.endsWith(MKTEMP_X))
        {
            fail(EINVAL);
            return null;
        }
        const stem = template.slice(0, -MKTEMP_X.length);
        const digits = String(MKTEMP_PROCESS % 100000).padStart(5, '0');
        for (let letter = 0x61; letter <= 0x7a; letter++)
        {
            const name = `${stem}${String.fromCharCode(letter)}${digits}`;
            if (!exists(name))
            {
                return name;
            }
        }
        return null;
    };

    /**
     * `_splitpath_s` and its wide twin: each part into its buffer, a buffer
     * and its size both given or both not. A path that is none, a buffer of
     * no size, or a size with no buffer is EINVAL; a part longer than its
     * buffer is ERANGE, and every buffer is then left empty.
     *
     * @param {string} sig @param {(pointer: number) => string} read
     * @param {(pointer: number, text: string) => void} write
     * @param {boolean} wide
     */
    const splitSecure = (sig, read, write, wide)=>({
        sig,
        convention: 'cdecl',
        /** @param {number[]} args */
        handler: ([path, ...buffers])=>{
            const pairs = [0, 2, 4, 6].map(at=>[wholeAddress(buffers[at]), buffers[at + 1] >>> 0]);
            if (wholeAddress(path) === 0 || pairs.some(([at, size])=>(at === 0) !== (size === 0)))
            {
                fail(EINVAL);
                return EINVAL;
            }
            const parts = wide ? splitPath(read(path), undefined, true)
                : splitPath(read(path), host.isLead);
            const texts = [parts.drive, parts.directory, parts.name, parts.extension];
            const length = (/** @type {string} */ text)=>(wide ? text.length
                : encodeAnsi(text).length);
            if (pairs.some(([at, size], index)=>at !== 0 && length(texts[index]) >= size))
            {
                pairs.forEach(([at])=>write(at, ''));
                fail(ERANGE);
                return ERANGE;
            }
            pairs.forEach(([at], index)=>write(at, texts[index]));
            return 0;
        },
    });

    return {
        _splitpath: {
            sig: 'void _splitpath(const char *path, char *drive, char *dir, char *fname, '
                + 'char *ext)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([path, drive, directory, name, extension])=>{
                const parts = splitPath(ansi.read(path), host.isLead);
                ansi.write(drive, parts.drive);
                ansi.write(directory, parts.directory);
                ansi.write(name, parts.name);
                ansi.write(extension, parts.extension);
                return 0;
            },
        },

        _splitpath_s: splitSecure(
            'errno_t _splitpath_s(const char *path, char *drive, size_t driveSize, char *dir, '
                + 'size_t dirSize, char *fname, size_t nameSize, char *ext, size_t extSize)',
            ansi.read, ansi.write, false),

        _makepath: {
            sig: 'void _makepath(char *path, const char *drive, const char *dir, '
                + 'const char *fname, const char *ext)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([path, drive, directory, name, extension])=>{
                const read = (/** @type {number} */ pointer)=>(
                    wholeAddress(pointer) === 0 ? '' : ansi.read(pointer));
                ansi.write(path, makePath(read(drive), read(directory), read(name),
                    read(extension)));
                return 0;
            },
        },

        _makepath_s: {
            sig: 'errno_t _makepath_s(char *path, size_t size, const char *drive, '
                + 'const char *dir, const char *fname, const char *ext)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([path, size, drive, directory, name, extension])=>{
                const read = (/** @type {number} */ pointer)=>(
                    wholeAddress(pointer) === 0 ? '' : ansi.read(pointer));
                const text = wholeAddress(path) === 0 || (size >>> 0) === 0 ? null
                    : makePath(read(drive), read(directory), read(name), read(extension));
                return writeSecure(path, size, text, false);
            },
        },

        _wmakepath: {
            sig: 'void _wmakepath(wchar_t *path, const wchar_t *drive, const wchar_t *dir, '
                + 'const wchar_t *fname, const wchar_t *ext)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([path, drive, directory, name, extension])=>{
                const read = (/** @type {number} */ pointer)=>(
                    wholeAddress(pointer) === 0 ? '' : utf16.read(pointer));
                utf16.write(path, makePath(read(drive), read(directory), read(name),
                    read(extension)));
                return 0;
            },
        },

        /** _splitpath's parts in UTF-16; a null part is not written. */
        _wsplitpath: {
            sig: 'void _wsplitpath(const wchar_t *path, wchar_t *drive, wchar_t *dir, '
                + 'wchar_t *fname, wchar_t *ext)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([path, drive, directory, name, extension])=>{
                const parts = splitPath(utf16.read(path), undefined, true);
                utf16.write(drive, parts.drive);
                utf16.write(directory, parts.directory);
                utf16.write(name, parts.name);
                utf16.write(extension, parts.extension);
                return 0;
            },
        },

        /** `_splitpath_s` in UTF-16. */
        _wsplitpath_s: splitSecure(
            'errno_t _wsplitpath_s(const wchar_t *path, wchar_t *drive, '
                + 'size_t driveNumberOfElements, wchar_t *dir, size_t dirNumberOfElements, '
                + 'wchar_t *fname, size_t nameNumberOfElements, wchar_t *ext, '
                + 'size_t extNumberOfElements)',
            utf16.read, utf16.write, true),

        /**
         * _fullpath in UTF-16, `max` counted in characters; a null
         * destination is one allocated for the caller to free.
         */
        _wfullpath: {
            sig: 'wchar_t *_wfullpath(wchar_t *absolute, const wchar_t *relative, size_t max)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([destination, relative, max])=>{
                const text = fullPath(utf16.read(relative), host.files.currentDirectory());
                if (wholeAddress(destination) === 0)
                {
                    const allocated = host.allocate((text.length + 1) * 2);
                    utf16.write(allocated, text);
                    return allocated;
                }
                if (text.length + 1 > (max >>> 0))
                {
                    return 0;
                }
                utf16.write(destination, text);
                return destination;
            },
        },

        _wsearchenv: {
            sig: 'void _wsearchenv(const wchar_t *file, const wchar_t *variable, wchar_t *result)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([file, variable, result])=>{
                utf16.write(result,
                    searchEnvironment(utf16.read(file), utf16.read(variable)) ?? '');
                return 0;
            },
        },

        _wmakepath_s: {
            sig: 'errno_t _wmakepath_s(wchar_t *path, size_t size, const wchar_t *drive, '
                + 'const wchar_t *dir, const wchar_t *fname, const wchar_t *ext)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([path, size, drive, directory, name, extension])=>{
                const read = (/** @type {number} */ pointer)=>(
                    wholeAddress(pointer) === 0 ? '' : utf16.read(pointer));
                const text = wholeAddress(path) === 0 || (size >>> 0) === 0 ? null
                    : makePath(read(drive), read(directory), read(name), read(extension));
                return writeSecure(path, size, text, true);
            },
        },

        _wsearchenv_s: searchSecure(
            'errno_t _wsearchenv_s(const wchar_t *file, const wchar_t *variable, wchar_t *result, '
                + 'size_t size)',
            utf16.read, utf16.write, 2),

        /**
         * The file in the current directory, or else in the first of the
         * directories the variable lists that has it: the directory as the
         * list spells it and the name, or an empty string for none.
         */
        _searchenv: {
            sig: 'void _searchenv(const char *file, const char *variable, char *result)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([file, variable, result])=>{
                ansi.write(result, searchEnvironment(ansi.read(file), ansi.read(variable))
                    ?? '');
                return 0;
            },
        },

        _searchenv_s: searchSecure(
            'errno_t _searchenv_s(const char *file, const char *variable, char *result, '
                + 'size_t size)',
            ansi.read, ansi.write, 1),

        /** A null destination means "allocate one", and the caller frees it. */
        _fullpath: {
            sig: 'char *_fullpath(char *absolute, const char *relative, size_t max)',
            convention: 'cdecl',
            /** @param {number[]} args */
            handler: ([destination, relative, max])=>{
                const text = fullPath(ansi.read(relative), host.files.currentDirectory());
                if (wholeAddress(destination) === 0)
                {
                    const allocated = host.allocate(text.length + 1);
                    ansi.write(allocated, text);
                    return allocated;
                }
                if (text.length + 1 > (max >>> 0))
                {
                    return 0;
                }
                ansi.write(destination, text);
                return destination;
            },
        },

        ...twins(widths, {
            '_getcwd _wgetcwd': { sig: 'TCHAR *NAME(TCHAR *buffer, int size)',
                handler: (form, [buffer, size])=>
                    folderInto(form, host.files.currentDirectory(), buffer, size) },
            /** The folder a drive is in, each having its own; EACCES for no such drive. */
            '_getdcwd _wgetdcwd': { sig: 'TCHAR *NAME(int drive, TCHAR *buffer, int size)',
                handler: (form, [drive, buffer, size])=>{
                    const letter = letterOf(drive | 0);
                    if (letter === null)
                    {
                        fail(EACCES);
                        return 0;
                    }
                    return folderInto(form, host.files.directoryOf(letter), buffer, size);
                } },
            '_chdir _wchdir': { sig: 'int NAME(const TCHAR *path)',
                handler: (form, [path])=>outcome([path], ()=>{
                    const text = form.read(path);
                    if (!exists(text))
                    {
                        return ENOENT;
                    }
                    host.files.setCurrentDirectory(text);
                    return 0;
                }) },
            /** EEXIST for any name already taken. */
            '_mkdir _wmkdir': { sig: 'int NAME(const TCHAR *path)',
                handler: (form, [path])=>outcome([path], ()=>{
                    const text = form.read(path);
                    return host.files.mkdir(text) === true ? 0 : exists(text) ? EEXIST : ENOENT;
                }) },
            /** ENOTEMPTY covers every refusal of a name that is there. */
            '_rmdir _wrmdir': { sig: 'int NAME(const TCHAR *path)',
                handler: (form, [path])=>
                    outcome([path], ()=>removal(form.read(path), ENOTEMPTY)) },
            /** EACCES for a directory or a read-only file. */
            '_unlink _wunlink': { sig: 'int NAME(const TCHAR *path)', handler: removes },
            'remove _wremove': { sig: 'int NAME(const TCHAR *path)', handler: removes },
            /** ENOENT for no old name; any other refusal is EACCES, as the new one's being there. */
            'rename _wrename': { sig: 'int NAME(const TCHAR *from, const TCHAR *to)',
                handler: (form, [from, to])=>outcome([from, to], ()=>{
                    const source = form.read(from);
                    return host.files.rename(source, form.read(to)) === true ? 0
                        : exists(source) ? EACCES : ENOENT;
                }) },
            '_access _waccess': { sig: 'int NAME(const TCHAR *path, int mode)',
                handler: (form, [path])=>outcome([path], ()=>accessOf(form.read(path))) },
            /** The code itself, and EINVAL for a mode there is none of. */
            '_access_s _waccess_s': { sig: 'errno_t NAME(const TCHAR *path, int mode)',
                handler: (form, [path, mode])=>{
                    const code = wholeAddress(path) === 0 || !ACCESS_MODES.includes(mode) ? EINVAL
                        : accessOf(form.read(path));
                    if (code !== 0)
                    {
                        fail(code);
                    }
                    return code;
                } },
            /** The read-only bit asked for has nowhere to go: a path that is there takes it. */
            '_chmod _wchmod': { sig: 'int NAME(const TCHAR *path, int mode)',
                handler: (form, [path])=>outcome([path], ()=>accessOf(form.read(path))) },
            /**
             * A name no file has: in the directory TMP names, if it is one, else in `dir` if that
             * is one, else in the current one - on the heap for the caller to free.
             */
            '_tempnam _wtempnam': { sig: 'TCHAR *NAME(const TCHAR *dir, const TCHAR *prefix)',
                handler: (form, [dir, prefix])=>{
                    const text = temporaryName(wholeAddress(dir) === 0 ? null : form.read(dir),
                        wholeAddress(prefix) === 0 ? '' : form.read(prefix));
                    const address = host.allocate((text.length + 1) * form.unit);
                    form.write(address, text);
                    return address;
                } },
            /**
             * The template's six closing X's made a name no file has, in place: a letter, 'a'
             * first, then five digits of the process. Null for a template without them, or with
             * all 26 letters taken; it is then left as it was.
             */
            '_mktemp _wmktemp': { sig: 'TCHAR *NAME(TCHAR *template)',
                handler: (form, [template])=>{
                    if (wholeAddress(template) === 0)
                    {
                        fail(EINVAL);
                        return 0;
                    }
                    const name = uniqueName(form.read(template));
                    if (name === null)
                    {
                        return 0;
                    }
                    form.write(template, name);
                    return template;
                } },
            /** Refused, the template is emptied: EINVAL for none, EEXIST for no name left. */
            '_mktemp_s _wmktemp_s': { sig: 'errno_t NAME(TCHAR *template, size_t size)',
                handler: (form, [template, size])=>{
                    const room = wholeAddress(size);
                    const text = wholeAddress(template) === 0 || room === 0 ? ''
                        : form.read(template);
                    const fits = text.length < room && text.endsWith(MKTEMP_X);
                    const name = fits ? uniqueName(text) : null;
                    if (name !== null)
                    {
                        form.write(template, name);
                        return 0;
                    }
                    if (room !== 0)
                    {
                        form.write(template, '');
                    }
                    const code = fits ? EEXIST : EINVAL;
                    fail(code);
                    return code;
                } },
            /** Into the caller's buffer, or the runtime's own, which the next call writes over. */
            'tmpnam _wtmpnam': { sig: 'TCHAR *NAME(TCHAR *str)',
                handler: (form, [buffer])=>{
                    const at = wholeAddress(buffer)
                        || (tmpnamBuffers()[form.unit]
                            ||= host.allocate(TMPNAM_BUFFER * form.unit));
                    form.write(at, nextTmpnam());
                    return at;
                } },
            'tmpnam_s _wtmpnam_s': { sig: 'errno_t NAME(TCHAR *str, size_t sizeInChars)',
                handler: (form, [buffer, size])=>nameInto(form, buffer, size, nextTmpnam) },
        }),

        /** A as 1. */
        _getdrive: cdecl('int _getdrive(void)',
            ()=>host.files.currentDirectory().toUpperCase().charCodeAt(0) - 0x40, 0),

        /** To the folder that drive was left in; EACCES for no such drive. */
        _chdrive: operation('int _chdrive(int drive)', ([drive])=>{
            const letter = (drive | 0) === 0 ? null : letterOf(drive | 0);
            if (letter === null)
            {
                return EACCES;
            }
            host.files.setCurrentDirectory(`${letter}:`);
            return 0;
        }, 0),

        /**
         * A bit per letter, A first, and the same set GetLogicalDrives reports.
         * A program populates a drive list from whichever of the two it happens
         * to call, so the two disagreeing means a drive that exists through one
         * name and not through the other.
         */
        _getdrives: {
            sig: 'unsigned long _getdrives(void)',
            convention: 'cdecl',
            handler: ()=>(host.drives?.() ?? ['C'])
                .reduce((mask, letter)=>
                    mask | 1 << (letter[0].toUpperCase().charCodeAt(0) - 0x41), 0) >>> 0,
        },

        // Each of the family, narrow and wide, by the times and the size its record has. The bare
        // names are the process's time_t: a 64-bit msvcrt.dll's is an __int64.
        ...Object.fromEntries(FOUND.flatMap(([suffix, record, record64])=>
            [['', 'char'], ['w', 'wchar_t']].flatMap(([prefix, unit])=>{
                const layout = FINDDATA[`${prefix}${time64 ? record64 : record}`];
                const info = `struct _${prefix}finddata${suffix}_t *fileinfo)`;
                const first = `_${prefix}findfirst${suffix}`;
                const next = `_${prefix}findnext${suffix}`;
                return [[first, findFirst(`intptr_t ${first}(const ${unit} `
                    + `*filespec, ${info}`, layout)],
                [next, findNext(`int ${next}(intptr_t handle, ${info}`, layout)]];
            }))),

        /** EBADF for a handle not open. */
        _findclose: operation(
            'int _findclose(intptr_t handle)',
            ([handle])=>(searches.delete(lowDword(handle) | 0) ? 0 : EBADF), 0),
    };
}
