/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a process was started with: its command line, its environment, the
 * startup record its parent filled in, and the directories it expects Windows
 * to be installed in.
 *
 * The command line is the one thing here that has to be the *same pointer* on
 * every call. A C runtime takes it once, keeps it, and parses it later into
 * argv -- so handing out a fresh copy each time works right up until something
 * compares the pointer or frees the one it kept. Windows returns a pointer into
 * the process parameters, which never moves, and so does this.
 *
 * The environment block is the shape that is easy to get wrong: NAME=VALUE
 * entries, each NUL-terminated, and a second NUL closing the block. A reader
 * walks it until it meets an empty entry, so a block missing its final NUL is
 * read past its end.
 */

import { paired } from '../common/text.js';
import { encodeAnsi } from './locale.js';
import { STARTF_USESTDHANDLES, startupInfoLayout, writeStartupInfo } from './startup-info.js';
import {
    PROCESSOR, PROCESSOR_IDENTIFIER, PROCESSOR_LEVEL, PROCESSOR_REVISION,
} from './processor.js';
import { COMPUTER_NAME } from './drives.js';
import { wholeAddress } from '../common/pointers.js';
import { foldName } from '../../../system/text.js';

/** Error codes this file can produce. */
const ERROR_ENVVAR_NOT_FOUND = 203;
const ERROR_INVALID_PARAMETER = 87;

/**
 * The key under which the table answers the variables as they are now, for
 * the CreateProcess of this process: a child given no environment block of
 * its own inherits its parent's, changes included.
 */
export const ENVIRONMENT_NOW = Symbol('environmentNow');
/** The key what sets one of them is carried under, for the C runtime's `_putenv`. */
export const SET_ENVIRONMENT = Symbol('setEnvironment');
/**
 * The key for the block a program reads with no call, `ProcessParameters->Environment`: given
 * where its address is to be written, it is written now and at each change, as Windows has it.
 */
export const TELL_ENVIRONMENT = Symbol('tellEnvironment');

/**
 * The key under which the table expands `%NAME%` in a string as
 * ExpandEnvironmentStrings does, for a library that answers a REG_EXPAND_SZ
 * expanded (advapi32's RegGetValue, shlwapi's SHRegGetValue).
 */
export const EXPAND_ENVIRONMENT = Symbol('expandEnvironment');

/** Where Windows lives, as a program of this era expects to find it. */
const WINDOWS_DIRECTORY = 'C:\\WINDOWS';
const SYSTEM_DIRECTORY = 'C:\\WINDOWS\\system32';

/**
 * @typedef {Object} EnvironmentHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate   Guest bytes that stay put.
 * @property {(address: number) => unknown} [free]  Lets go of one of them.
 * @property {(code: number) => void} setLastError
 * @property {() => string} commandLine
 * @property {() => Record<string, string>} environment
 * @property {() => import('./startup-info.js').StartupRecord | null} [startup]
 *           What the parent's CreateProcess was handed, null for a process
 *           no parent described.
 */

/**
 * The variables a process starts with: where Windows is, the scratch
 * directory GetTempPath answers -- as TEMP and as TMP, which Windows defines
 * beside it and a C runtime's `_tempnam` reads first -- and the profile
 * folders of the machine's
 * layout -- ALLUSERSPROFILE, APPDATA and USERPROFILE everywhere, and from
 * Vista's layout on LOCALAPPDATA, ProgramData and PUBLIC too. The folders are
 * the ones the registry and the shell name, so a program that joins %APPDATA%
 * and one that asks SHGetFolderPath arrive at the same directory. And the
 * processor, as every Windows defines it: how many, the architecture, and the
 * identifier, level and revision the registry and GetSystemInfo give, in the
 * forms Windows writes them -- the identifier with the vendor after it, the
 * revision four hex digits. And what a logon adds: the machine's name and the
 * user's, the system's drive and the home's (Wine's userenv test has a program
 * find each of the machine's); ComSpec is where Windows keeps its interpreter,
 * which this volume has none of. In the order Windows keeps the block, sorted
 * without regard to case.
 *
 * @param {import('./versions.js').WindowsVersion} windows
 * @param {Readonly<Record<string, string>>} folders  That Windows's shell folders.
 * @param {number} [processors]  How many the machine has; absent, one.
 * @param {{ long?: boolean, wow64?: boolean }} [process]  A 64-bit process sees
 *        its own architecture; a 32-bit one on a 64-bit machine sees x86, and
 *        the machine's in PROCESSOR_ARCHITEW6432, as WOW64 sets them.
 * @returns {Record<string, string>}
 */
export function defaultEnvironment(windows, folders, processors = 1, process = {}){
    const { allUsers, public: shared } = windows.profiles;
    // A profile's folder is its user's name.
    const user = folders.Profile.slice(folders.Profile.lastIndexOf('\\') + 1);
    return sortedBlock({
        ALLUSERSPROFILE: allUsers,
        APPDATA: folders.AppData,
        ComSpec: `${SYSTEM_DIRECTORY}\\cmd.exe`,
        COMPUTERNAME: COMPUTER_NAME,
        HOMEDRIVE: folders.Profile.slice(0, 2),
        HOMEPATH: folders.Profile.slice(2),
        ...shared === null ? {} : { LOCALAPPDATA: folders['Local AppData'] },
        LOGONSERVER: `\\\\${COMPUTER_NAME}`,
        OS: 'Windows_NT',
        PATHEXT: `.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH${
            shared === null ? '' : ';.MSC'}`,
        SESSIONNAME: 'Console',
        SystemDrive: WINDOWS_DIRECTORY.slice(0, 2),
        USERDOMAIN: COMPUTER_NAME,
        USERNAME: user,
        NUMBER_OF_PROCESSORS: String(processors),
        // The system directories, the Windows directory and its Wbem, as a
        // fresh install sets it; a program puts its own in front.
        Path: [`${WINDOWS_DIRECTORY}\\system32`, WINDOWS_DIRECTORY,
            `${WINDOWS_DIRECTORY}\\System32\\Wbem`].join(';'),
        PROCESSOR_ARCHITECTURE: process.long ? 'AMD64' : 'x86',
        ...process.wow64 ? { PROCESSOR_ARCHITEW6432: 'AMD64' } : {},
        PROCESSOR_IDENTIFIER: `${PROCESSOR_IDENTIFIER}, ${PROCESSOR.vendor}`,
        PROCESSOR_LEVEL: String(PROCESSOR_LEVEL),
        PROCESSOR_REVISION: PROCESSOR_REVISION.toString(16).padStart(4, '0'),
        ...shared === null ? {} : {
            ProgramData: folders['Common AppData'],
            PUBLIC: shared,
        },
        // The program folders, the process's own: on a 64-bit Windows a
        // 32-bit process's are Program Files (x86), and both widths are named
        // too, as WOW64 sets them.
        ProgramFiles: folders.ProgramFiles,
        CommonProgramFiles: folders.ProgramFilesCommon,
        ...process.long || process.wow64 ? {
            'ProgramFiles(x86)': folders.ProgramFilesX86,
            'CommonProgramFiles(x86)': folders.ProgramFilesCommonX86,
            ProgramW6432: folders.ProgramFilesX64,
            CommonProgramW6432: folders.ProgramFilesCommonX64,
        } : {},
        SystemRoot: WINDOWS_DIRECTORY,
        TEMP: `${WINDOWS_DIRECTORY}\\TEMP`,
        TMP: `${WINDOWS_DIRECTORY}\\TEMP`,
        USERPROFILE: folders.Profile,
        windir: WINDOWS_DIRECTORY,
    });
}

/**
 * Variables in the order Windows keeps the block: sorted by name, without
 * regard to case.
 *
 * @param {Record<string, string>} variables
 * @returns {Record<string, string>}
 */
const sortedBlock = variables=>Object.fromEntries(Object.entries(variables)
    .sort(([left], [right])=>(foldName(left) < foldName(right) ? -1 : 1)));

/**
 * A registry value an environment block is built from: its name, its text,
 * and whether it is REG_EXPAND_SZ.
 *
 * @typedef {{ name: string, value: string, expand: boolean }} EnvironmentValue
 */

/**
 * The variables a session's first program starts with, as Windows builds
 * the block (CreateEnvironmentBlock): the machine's own, then the machine's
 * `Session Manager\Environment` values over them, then the user's
 * `Environment` values over those, each REG_EXPAND_SZ expanded against what
 * is set by then. Path is the one joined rather than replaced: the machine's,
 * then the user's. What an installer added to either is in every program
 * started after it.
 *
 * @param {Readonly<Record<string, string>>} base
 * @param {readonly EnvironmentValue[]} machine
 * @param {readonly EnvironmentValue[]} user
 * @returns {Record<string, string>}
 */
export function sessionEnvironment(base, machine, user){
    /** @type {Record<string, string>} */
    const block = { ...base };
    /** @param {string} name */
    const spelling = name=>Object.keys(block).find(key=>foldName(key) === foldName(name));
    /** @param {string} text */
    const expand = text=>text.replace(/%([^%]+)%/g, (whole, name)=>{
        const key = spelling(name);
        return key === undefined ? whole : block[key];
    });
    for (const [values, joined] of /** @type {const} */ ([[machine, false], [user, true]]))
    {
        for (const { name, value, expand: expanding } of values)
        {
            const text = expanding ? expand(value) : value;
            const key = spelling(name) ?? name;
            block[key] = joined && foldName(name) === 'PATH' && block[key]
                ? `${block[key]};${text}` : text;
        }
    }
    return block;
}

/** The program folders' variables: the process's own, the 32-bit and the 64-bit one. */
const PROGRAM_FOLDERS = Object.freeze([
    ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432'],
    ['CommonProgramFiles', 'CommonProgramFiles(x86)', 'CommonProgramW6432'],
]);

/**
 * A process's variables on a 64-bit machine as WOW64 hands it its parent's: a
 * 32-bit process's architecture is x86 with the machine's in
 * PROCESSOR_ARCHITEW6432, a 64-bit one names its own with no
 * PROCESSOR_ARCHITEW6432, and a child of the other width has its own width's
 * program folders, by what the parent's block says they are ("WOW64
 * Implementation Details", Microsoft's). Names compare without regard to
 * case; each keeps its spelling.
 *
 * @param {Readonly<Record<string, string>>} variables
 * @param {{ long: boolean, wow64: boolean }} process
 * @returns {Record<string, string>}
 */
export function variablesOfWidth(variables, { long, wow64 }){
    const seen = { ...variables };
    /** @param {string} name */
    const spelling = name=>Object.keys(variables).find(key=>foldName(key) === foldName(name))
        ?? name;
    const architecture = spelling('PROCESSOR_ARCHITECTURE');
    const beneath = spelling('PROCESSOR_ARCHITEW6432');
    const parentLong = seen[architecture] === 'AMD64';
    const parentNarrow = seen[beneath] !== undefined;
    if (long ? parentNarrow : parentLong)
    {
        for (const [own, narrow, native] of PROGRAM_FOLDERS.map(names=>names.map(spelling)))
        {
            // Windows before 7 names no 64-bit folder: a 64-bit parent's own is it.
            const folder = seen[native] ?? (parentLong ? seen[own] : undefined);
            const mine = long ? folder : seen[narrow];
            Object.assign(seen, folder === undefined ? {} : { [native]: folder },
                mine === undefined ? {} : { [own]: mine });
        }
    }
    delete seen[beneath];
    seen[architecture] = long ? 'AMD64' : 'x86';
    if (wow64)
    {
        seen[beneath] = 'AMD64';
    }
    return seen;
}

/**
 * @param {EnvironmentHost} host
 */
export function createEnvironmentFunctions(host){
    const { guest } = host;
    /** Handed out once and kept, because callers keep it. @type {number | null} */
    let commandLineAddress = null;
    /** The same text in the other encoding, kept for the same reason. */
    /** @type {number | null} */
    let commandLineWideAddress = null;
    /** @type {Map<string, number>} */
    const blocks = new Map();
    /**
     * Names compare without regard to case, as Windows compares them, and
     * keep the spelling they were first set with: the block lists `Path` as
     * it was given, and `PATH` finds it. Read when the process first asks:
     * a session's block comes from the registry, which holds what the bottle
     * installed only once its volume is mounted.
     *
     * @type {Map<string, { name: string, value: string }> | null}
     */
    let folded = null;
    const byFolded = ()=>(folded ??= new Map(Object.entries(host.environment())
        .map(([name, value])=>[foldName(name), { name, value }])));
    const variables = {
        /** @param {string} name */
        get: name=>byFolded().get(foldName(name))?.value,
        /** @param {string} name @param {string} value */
        set: (name, value)=>{
            const key = foldName(name);
            byFolded().set(key, { name: byFolded().get(key)?.name ?? name, value });
        },
        /** @param {string} name */
        delete: name=>byFolded().delete(foldName(name)),
        /** @returns {[string, string][]} */
        entries: ()=>[...byFolded().values()].map(({ name, value })=>[name, value]),
    };

    /**
     * Text in memory of its own: in the ANSI page, which is how the memory
     * layer reads what a program sets (a value goes back in the bytes it was
     * read from), or in UTF-16.
     *
     * @param {string} text @param {boolean} wide
     */
    const place = (text, wide)=>{
        const address = host.allocate(wide ? (text.length + 1) * 2 : encodeAnsi(text).length + 1);
        guest.setText(address, text, wide);
        return address;
    };

    /**
     * The environment as one block: NAME=VALUE, each terminated, and a second
     * terminator closing the whole. Cached, so the pointer a caller was given
     * stays meaningful for as long as it holds it.
     *
     * @param {boolean} wide
     */
    const environmentBlock = wide=>{
        const key = wide ? 'wide' : 'ansi';
        const held = blocks.get(key);
        if (held !== undefined)
        {
            return held;
        }

        const entries = variables.entries().map(([name, value])=>`${name}=${value}`);
        const text = `${entries.map(entry=>`${entry}\0`).join('')}\0`;
        // The ANSI page is a byte a character.
        const address = host.allocate(text.length * (wide ? 2 : 1));
        guest.setText(address, text.slice(0, -1), wide);
        blocks.set(key, address);
        return address;
    };

    /** The block the process's parameters name, and who writes its address there. */
    const told = { at: 0, tell: /** @type {((address: number) => void) | null} */ (null) };
    /** The process's parameters given the variables as they are now, the block before let go. */
    const tellBlock = ()=>{
        if (told.tell === null)
        {
            return;
        }
        // cold: as the process begins and as it changes a variable
        const text = variables.entries().map(([name, value])=>`${name}=${value}\0`).join('');
        const before = told.at;
        told.at = host.allocate((text.length + 1) * 2);
        guest.writeWide(told.at, text);
        told.tell(told.at);
        if (before !== 0)
        {
            host.free?.(before);
        }
    };

    /**
     * Sets a variable, null taking it off. The cached blocks describe an
     * environment that no longer exists: the next reader builds a fresh one,
     * and the pointers already handed out keep their old contents, which is
     * exactly what Windows does with a block a caller holds.
     *
     * @param {string} name @param {string | null} value
     */
    const setVariable = (name, value)=>{
        if (value === null)
        {
            variables.delete(name);
        }
        else
        {
            variables.set(name, value);
        }
        blocks.clear();
        tellBlock();
    };

    /**
     * The answer both directory queries give.
     *
     * The count means two different things either side of "it fits", and that
     * is the whole protocol: what was written, excluding the terminator, or
     * what is needed, including it.
     *
     * @param {string} path @param {number} buffer @param {number} size
     */
    const reportPath = (path, buffer, size)=>{
        if ((size >>> 0) < path.length + 1)
        {
            return path.length + 1;
        }
        guest.setText(wholeAddress(buffer), path, false);
        return path.length;
    };

    /**
     * `%NAME%` replaced by the variable's value where there is one; the
     * expansion both forms of ExpandEnvironmentStrings answer with.
     *
     * @param {string} text
     */
    const expand = text=>expandPieces(text).map(piece=>piece.text).join('');

    /**
     * The expansion in the pieces ExpandEnvironmentStrings writes it in:
     * runs of text (an unset `%NAME%` among them, percent signs and all) and
     * the values of the variables that are set.
     *
     * @param {string} text
     * @returns {{ text: string, value: boolean }[]}
     */
    const expandPieces = text=>{
        /** @type {{ text: string, value: boolean }[]} */
        const pieces = [];
        /** @param {string} piece @param {boolean} value */
        const add = (piece, value)=>{
            const last = pieces[pieces.length - 1];
            if (!value && last && !last.value)
            {
                last.text += piece;
            }
            else if (piece.length > 0 || value)
            {
                pieces.push({ text: piece, value });
            }
        };
        let at = 0;
        for (const found of text.matchAll(/%([^%]*)%/g))
        {
            add(text.slice(at, found.index), false);
            const value = variables.get(found[1]);
            add(value ?? found[0], value !== undefined);
            at = (found.index ?? 0) + found[0].length;
        }
        add(text.slice(at), false);
        return pieces;
    };

    /**
     * What ExpandEnvironmentStringsW leaves in a buffer of `size` characters,
     * as the units it writes and where: text is copied while a character of
     * room stays for the terminator, and a run that does not fit is cut there
     * and ends the copy, unterminated; a variable's value goes in whole with
     * its terminator when it fits and leaves only a terminator when it does
     * not, which ends the copy too. All of it fitted, it is terminated (Wine's
     * environ test, test_ExpandEnvironmentStringsW, as Windows answers).
     *
     * @param {{ text: string, value: boolean }[]} pieces @param {number} size
     * @returns {{ at: number, units: string }[]}
     */
    const placeExpansion = (pieces, size)=>{
        /** @type {{ at: number, units: string }[]} */
        const writes = [];
        let at = 0;
        let room = size;
        for (const piece of pieces)
        {
            if (piece.value)
            {
                if (piece.text.length >= room)
                {
                    if (room > 0)
                    {
                        writes.push({ at, units: '\0' });
                    }
                    return writes;
                }
                writes.push({ at, units: `${piece.text}\0` });
            }
            else
            {
                const copied = Math.max(0, Math.min(piece.text.length, room - 1));
                writes.push({ at, units: piece.text.slice(0, copied) });
                if (copied < piece.text.length)
                {
                    return writes;
                }
            }
            at += piece.text.length;
            room -= piece.text.length;
        }
        if (room > 0)
        {
            writes.push({ at, units: '\0' });
        }
        return writes;
    };

    /**
     * The wide twin of reportPath. Counted in characters in both forms, so only
     * the writing differs.
     *
     * @param {string} path @param {number} buffer @param {number} size
     */
    const reportWidePath = (path, buffer, size)=>{
        if ((size >>> 0) < path.length + 1)
        {
            return path.length + 1;
        }
        guest.setText(wholeAddress(buffer), path, true);
        return path.length;
    };

    /**
     * What the parent handed CreateProcess, its strings in the call's width
     * and written once, since a caller keeps the pointers. A process no
     * parent started has every field but the size zero, and that is a real
     * answer: nothing handed it a desktop, a title, a window position or
     * standard handles, and dwFlags of zero says not to read the rest.
     *
     * @param {boolean} wide
     */
    const startupInfo = wide=>{
        /** @type {{ desktop: number, title: number } | null} */
        let strings = null;
        return {
            sig: 'VOID GetStartupInfo(LPSTARTUPINFO lpStartupInfo)',
            /** @param {number[]} args */
            handler: (/** @type {number[]} */ [info])=>{
                const record = host.startup?.() ?? null;
                strings ??= {
                    desktop: record?.desktop == null ? 0 : place(record.desktop, wide),
                    title: record?.title == null ? 0 : place(record.title, wide),
                };
                const at = wholeAddress(info);
                const S = startupInfoLayout.at(guest.pointerSize);
                writeStartupInfo(guest, at, record, strings);
                // No standard handles were handed: the ANSI form answers
                // INVALID_HANDLE_VALUE for each, the wide form leaves the
                // caller's fields as they were (Wine's process.c
                // test_StdHandleInheritance, as Windows answers).
                const handed = record !== null && (record.flags & STARTF_USESTDHANDLES) !== 0;
                if (!handed && wide)
                {
                    return 0;
                }
                guest.setIptr(at + S.STD_INPUT, handed ? record.stdInput | 0 : -1);
                guest.setIptr(at + S.STD_OUTPUT, handed ? record.stdOutput | 0 : -1);
                guest.setIptr(at + S.STD_ERROR, handed ? record.stdError | 0 : -1);
                return 0;
            },
        };
    };

    return {
        /** @returns {Record<string, string>} */
        [ENVIRONMENT_NOW]: ()=>Object.fromEntries(variables.entries()),
        [SET_ENVIRONMENT]: setVariable,
        /** @param {(address: number) => void} tell */
        [TELL_ENVIRONMENT]: tell=>{
            told.tell = tell;
            tellBlock();
        },
        /** @param {string} text */
        [EXPAND_ENVIRONMENT]: text=>expand(text),

        GetCommandLineA: {
            sig: 'LPSTR GetCommandLineA(VOID)',
            handler: ()=>{
                commandLineAddress ??= place(host.commandLine(), false);
                return commandLineAddress;
            },
        },

        /**
         * The same text as the ANSI form, in the other encoding, and cached
         * separately -- a caller keeps whichever pointer it was given, so the
         * two must each stay put once handed out.
         */
        GetCommandLineW: {
            sig: 'LPWSTR GetCommandLineW(VOID)',
            handler: ()=>{
                commandLineWideAddress ??= place(host.commandLine(), true);
                return commandLineWideAddress;
            },
        },

        /**
         * LPCH GetEnvironmentStrings(VOID), exported under both of its
         * names, as kernel32 exports it.
         */
        GetEnvironmentStrings: { sig: 'LPCH GetEnvironmentStrings(VOID)',
            handler: ()=>environmentBlock(false) },
        GetEnvironmentStringsA: { sig: 'LPCH GetEnvironmentStringsA(void)',
            handler: ()=>environmentBlock(false) },

        GetEnvironmentStringsW: { sig: 'LPWCH GetEnvironmentStringsW(VOID)',
            handler: ()=>environmentBlock(true) },

        /**
         * The block is cached rather than copied per call, so there is nothing
         * to release -- but the pointer is still checked, because answering TRUE
         * to a pointer we never handed out would hide a caller's mistake.
         */
        FreeEnvironmentStringsA: {
            sig: 'BOOL FreeEnvironmentStringsA(LPCH penv)',
            /** @param {number[]} args */
            handler: ([block])=>blocks.get('ansi') === wholeAddress(block) ? 1 : 0,
        },

        FreeEnvironmentStringsW: {
            sig: 'BOOL FreeEnvironmentStringsW(LPWCH penv)',
            /** @param {number[]} args */
            handler: ([block])=>blocks.get('wide') === wholeAddress(block) ? 1 : 0,
        },

        GetEnvironmentVariableA: {
            sig: 'DWORD GetEnvironmentVariableA(LPCSTR lpName, LPSTR lpBuffer, DWORD nSize)',
            /** @param {number[]} args */
            handler: ([name, buffer, size])=>{
                // A NULL name names no variable.
                const value = wholeAddress(name) === 0 ? undefined
                    : variables.get(guest.cstr(wholeAddress(name), 0x400));
                if (value === undefined)
                {
                    host.setLastError(ERROR_ENVVAR_NOT_FOUND);
                    return 0;
                }
                return reportPath(value, buffer, size);
            },
        },

        GetEnvironmentVariableW: {
            sig: 'DWORD GetEnvironmentVariableW(LPCWSTR lpName, LPWSTR lpBuffer, DWORD nSize)',
            /** @param {number[]} args */
            handler: ([name, buffer, size])=>{
                const value = wholeAddress(name) === 0 ? undefined
                    : variables.get(guest.wstr(wholeAddress(name), 0x400 * 2));
                if (value === undefined)
                {
                    host.setLastError(ERROR_ENVVAR_NOT_FOUND);
                    return 0;
                }
                return reportWidePath(value, buffer, size);
            },
        },

        SetEnvironmentVariableA: {
            sig: 'BOOL SetEnvironmentVariableA(LPCSTR lpName, LPCSTR lpValue)',
            /** @param {number[]} args */
            handler: ([name, value])=>{
                if (wholeAddress(name) === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                setVariable(guest.cstr(wholeAddress(name), 0x400), wholeAddress(value) === 0 ? null
                    : guest.cstr(wholeAddress(value), 0x2000));
                return 1;
            },
        },

        /**
         * A `%NAME%` whose variable does not exist is left as it was, percent
         * signs included; an unpaired `%` is ordinary text. The expansion fits
         * only with a byte to spare beyond its terminator: then it is written
         * and the count is its bytes with the terminator; otherwise the buffer
         * is left empty - its first byte a terminator, even at a size of 0 -
         * and the count is one more (Wine's environ test, as Windows answers).
         * The last error is left as it was.
         */
        ExpandEnvironmentStringsA: {
            sig: 'DWORD ExpandEnvironmentStringsA(LPCSTR lpSrc, LPSTR lpDst, DWORD nSize)',
            /** @param {number[]} args */
            handler: ([source, destination, size])=>{
                const expanded = encodeAnsi(wholeAddress(source) === 0 ? ''
                    : expand(guest.cstr(wholeAddress(source), 0x8000)));
                if ((size >>> 0) >= expanded.length + 2 && wholeAddress(destination) !== 0)
                {
                    guest.setBytes(wholeAddress(destination), expanded);
                    guest.set8(wholeAddress(destination) + expanded.length, 0);
                    return expanded.length + 1;
                }
                if (wholeAddress(destination) !== 0)
                {
                    guest.set8(wholeAddress(destination), 0);
                }
                return expanded.length + 2;
            },
        },

        /**
         * The A form's expansion, from the same variables, in UTF-16; nSize and
         * the count are in characters. The count is the whole expansion with
         * its terminator, fitted or not; a buffer too small holds as much as
         * Windows copies into it (`placeExpansion`). The last error is left
         * as it was.
         */
        ExpandEnvironmentStringsW: {
            sig: 'DWORD ExpandEnvironmentStringsW(LPCWSTR lpSrc, LPWSTR lpDst, DWORD nSize)',
            /** @param {number[]} args */
            handler: ([source, destination, size])=>{
                const pieces = wholeAddress(source) === 0 ? []
                    : expandPieces(guest.wstr(wholeAddress(source), 0x8000));
                const length = pieces.reduce((sum, piece)=>sum + piece.text.length, 0);
                if (wholeAddress(destination) !== 0)
                {
                    for (const { at, units } of placeExpansion(pieces, size >>> 0))
                    {
                        for (let unit = 0; unit < units.length; unit++)
                        {
                            guest.set16(wholeAddress(destination) + (at + unit) * 2,
                                units.charCodeAt(unit));
                        }
                    }
                }
                return length + 1;
            },
        },

        GetStartupInfoA: startupInfo(false),

        /**
         * The same answer,
         * STARTUPINFOW being STARTUPINFOA's size with its strings wide.
         */
        GetStartupInfoW: startupInfo(true),

        /**
         * The same store as the ANSI form. Two stores would let a program set a
         * variable one way and fail to read it back the other.
         */
        SetEnvironmentVariableW: {
            sig: 'BOOL SetEnvironmentVariableW(LPCWSTR lpName, LPCWSTR lpValue)',
            /** @param {number[]} args */
            handler: ([name, value])=>{
                if (wholeAddress(name) === 0)
                {
                    host.setLastError(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                setVariable(guest.wstr(wholeAddress(name), 0x400 * 2),
                    wholeAddress(value) === 0 ? null : guest.wstr(wholeAddress(value), 0x2000));
                return 1;
            },
        },

        GetSystemDirectoryW: {
            sig: 'UINT GetSystemDirectoryW(LPWSTR lpBuffer, UINT uSize)',
            /** @param {number[]} args */
            handler: ([buffer, size])=>reportWidePath(SYSTEM_DIRECTORY, buffer, size),
        },

        GetSystemDirectoryA: {
            sig: 'UINT GetSystemDirectoryA(LPSTR lpBuffer, UINT uSize)',
            /** @param {number[]} args */
            handler: ([buffer, size])=>reportPath(SYSTEM_DIRECTORY, buffer, size),
        },

        GetWindowsDirectoryA: {
            sig: 'UINT GetWindowsDirectoryA(LPSTR lpBuffer, UINT uSize)',
            /** @param {number[]} args */
            handler: ([buffer, size])=>reportPath(WINDOWS_DIRECTORY, buffer, size),
        },

        GetWindowsDirectoryW: {
            sig: 'UINT GetWindowsDirectoryW(LPWSTR lpBuffer, UINT uSize)',
            /** @param {number[]} args */
            handler: ([buffer, size])=>reportWidePath(WINDOWS_DIRECTORY, buffer, size),
        },

        /**
         * The shared Windows directory, which differs from the one above only
         * for a user of a terminal server, which this is not.
         */
        GetSystemWindowsDirectoryA: {
            sig: 'UINT GetSystemWindowsDirectoryA/W(LPSTR/LPWSTR lpBuffer, UINT uSize)',
            /** @param {number[]} args */
            handler: ([buffer, size])=>reportPath(WINDOWS_DIRECTORY, buffer, size),
        },
        GetSystemWindowsDirectoryW: {
            sig: 'UINT GetSystemWindowsDirectoryA/W(LPSTR/LPWSTR lpBuffer, UINT uSize)',
            /** @param {number[]} args */
            handler: ([buffer, size])=>reportWidePath(WINDOWS_DIRECTORY, buffer, size),
        },
    };
}

/**
 * userenv's environment blocks: the variables a process started for the user
 * gets, which on this machine of one user are the process's own.
 * ponytail: bInherit FALSE still answers the process's own variables; read
 * the user's from the registry if a program tells the two apart.
 *
 * @param {{ block: () => number, free: (block: number) => number,
 *     expand?: (source: number, target: number, size: number) => number,
 *     guest: import('../common/guest.js').Guest, profile?: string,
 *     setLastError: (code: number) => void }} host  `profile` is the user's folder,
 *     `block` is GetEnvironmentStringsW, `free` FreeEnvironmentStringsW,
 *     `expand` ExpandEnvironmentStringsW.
 */
export function createUserenvFunctions(host){
    const { guest } = host;
    const { profile = 'C:\\' } = host;
    const above = profile.slice(0, Math.max(profile.lastIndexOf('\\'), 0));
    /**
     * A folder into a buffer, the length in the text's units and the end among them. With no
     * buffer the wide calls tell the length, which the narrow ones do not.
     *
     * @param {string} folder @param {number} out @param {number} size
     * @param {import('../common/text.js').Text} text
     */
    const folderInto = (folder, out, size, text)=>{
        if (wholeAddress(size) === 0 || wholeAddress(out) === 0 && !text.wide)
        {
            host.setLastError(87);
            return 0;
        }
        const room = guest.u32(wholeAddress(size));
        const needed = text.length(folder) + 1;
        guest.set32(wholeAddress(size), needed);
        if (wholeAddress(out) === 0 || room < needed)
        {
            host.setLastError(122);
            return 0;
        }
        text.write(wholeAddress(out), folder);
        return needed;
    };
    return {
        ...paired(guest, {
            GetUserProfileDirectory: {
                text: true,
                sig: 'BOOL GetUserProfileDirectory(HANDLE hToken, LPTSTR lpProfileDir, '
                    + 'LPDWORD lpcchSize)',
                handler: ([, out, size], text)=>(folderInto(profile, out, size, text) ? 1 : 0),
            },
            /** Answers the characters it wrote, its end among them, where it says a BOOL. */
            GetProfilesDirectory: {
                text: true,
                sig: 'BOOL GetProfilesDirectory(LPTSTR lpProfileDir, LPDWORD lpcchSize)',
                handler: ([out, size], text)=>folderInto(above, out, size, text),
            },
        }),
        /**
         * A Unicode block, each variable NAME=value and terminated, the whole
         * ending in an empty one, for DestroyEnvironmentBlock to free.
         */
        CreateEnvironmentBlock: {
            sig: 'BOOL CreateEnvironmentBlock(LPVOID *lpEnvironment, HANDLE hToken, BOOL bInherit)',
            /** @param {number[]} args */
            handler: ([out])=>{
                if (wholeAddress(out) === 0)
                {
                    host.setLastError(87);
                    return 0;
                }
                const block = host.block() >>> 0;
                guest.setPtr(wholeAddress(out), block);
                return block === 0 ? 0 : 1;
            },
        },

        DestroyEnvironmentBlock: {
            sig: 'BOOL DestroyEnvironmentBlock(LPVOID lpEnvironment)',
            /** @param {number[]} args */
            handler: ([block])=>host.free(block),
        },

        /**
         * As ExpandEnvironmentStringsW, the user's variables being the
         * process's here; a buffer too small is ERROR_INSUFFICIENT_BUFFER.
         */
        ExpandEnvironmentStringsForUserW: {
            sig: 'BOOL ExpandEnvironmentStringsForUserW(HANDLE hToken, LPCWSTR lpSrc, '
                + 'LPWSTR lpDest, DWORD dwSize)',
            /** @param {number[]} args */
            handler: ([, source, target, size])=>{
                if (wholeAddress(source) === 0 || wholeAddress(target) === 0 || !host.expand)
                {
                    host.setLastError(87);
                    return 0;
                }
                const needed = host.expand(source, target, size) >>> 0;
                if (needed === 0 || needed > (size >>> 0))
                {
                    host.setLastError(122);
                    return 0;
                }
                return 1;
            },
        },

        /** Nothing was loaded for another user: the one user's profile stays. */
        UnloadUserProfile: {
            sig: 'BOOL UnloadUserProfile(HANDLE hToken, HANDLE hProfile)',
            handler: ()=>1,
        },
    };
}
