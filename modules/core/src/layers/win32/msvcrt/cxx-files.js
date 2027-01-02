/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What `<filesystem>` of Visual C++ 2012 and 2013 (`std::tr2::sys`) and a file
 * stream's opening call in the C++ library, over kernel32's files, each in a
 * narrow and a wide form. What kernel32 may take a while over runs in the guest
 * (`inguest-files.js`).
 */

import { wholeAddress } from '../common/pointers.js';
import { borrowingFrom } from './borrowing.js';
import { answeringQuad, cdecl } from './cdecl.js';
import { codeWith, guestExport } from './guest-code.js';
import { COMPILED } from './inguest-files.calls.js';
import { APP, ATE, IN, NOCREATE, NOREPLACE, OUT, fopenModeOf } from './openmode.js';
import { asCaller } from '../after-wait.js';

/** file_type's. A link is told as what it says it is, never as a link. */
const STATUS_UNKNOWN = 0;
const FILE_NOT_FOUND = 1;
const REGULAR_FILE = 2;
const DIRECTORY_FILE = 3;

const FILE_ATTRIBUTE_DIRECTORY = 0x10;
const INVALID_FILE_ATTRIBUTES = 0xffffffff;
const INVALID_HANDLE = 0xffffffff;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_BAD_PATHNAME = 161;
/** The errors that say a name is nobody's: no file, no path, no such server, not a name. */
const NOT_FOUND_ERRORS = new Set([2, 3, 53, 123, ERROR_BAD_PATHNAME]);
const SHARE_ALL = 7;
const OPEN_EXISTING = 3;
/** Where a found file's name is, and the structure's size by the character's width. */
const FIND_NAME = 44;
const DOT = 0x2e;
const FIND_SIZE = { A: 320, W: 592 };
const FILE_ATTRIBUTE_DATA_SIZE = 36;
const FILE_INFORMATION_SIZE = 52;
const UNIX_EPOCH = 116444736000000000n;

const SEEK_END = 2;

/** The functions run in the guest: the code, kernel32's export, and the export's own name. */
const IN_GUEST = /** @type {const} */ ([
    ['_Copy_file', 'copyFile', 'CopyFile', 'YAHPB#0_N@Z'],
    ['_Rename', 'moveFile', 'MoveFile', 'YAHPB#0@Z'],
    ['_Link', 'linkFile', 'CreateHardLink', 'YAHPB#0@Z'],
    ['_Symlink', 'linkFile', 'CreateSymbolicLink', 'YAHPB#0@Z'],
    ['_Unlink', 'removeFile', 'DeleteFile', 'YAHPB#@Z'],
    ['_Make_dir', 'makeDirectory', 'CreateDirectory', 'YAHPB#@Z'],
    ['_Remove_dir', 'removeDirectory', 'RemoveDirectory', 'YA_NPB#@Z'],
]);

/**
 * @param {Record<string, any>} crt  The C runtime under the library.
 * @param {import('./cxx-threads.js').CxxThreadHost} host
 * @param {(name: string) => string} named  A 32-bit decorated name as the process's
 *     width has it.
 * @returns {Record<string, any>}
 */
export function createCxxFileFunctions(crt, host, named){
    const { guest, kernel32 } = host;
    const quad = answeringQuad(host);

    const borrowing = borrowingFrom(crt);
    const lastError = ()=>kernel32().GetLastError.handler([]) >>> 0;
    const typeOf = (/** @type {number} */ attributes)=>(attributes & FILE_ATTRIBUTE_DIRECTORY
        ? DIRECTORY_FILE : REGULAR_FILE);

    /** @type {Record<string, any>} */
    const table = {};
    for (const wide of [false, true])
    {
        const form = wide ? 'W' : 'A';
        const letter = wide ? '_W' : 'D';
        const text = wide ? 'const wchar_t *' : 'const char *';
        const characters = wide ? guest.W : guest.A;
        const { unit } = characters;
        const [copy, length] = (wide ? ['wcscpy', 'wcslen'] : ['strcpy', 'strlen'])
            .map(name=>crt[name].handler);
        /** kernel32's of this width. @param {string} name @param {number[]} args */
        const ask = (name, ...args)=>kernel32()[`${name}${form}`].handler(args);
        /** The export's name, a `#` in its types the character. */
        const path = (/** @type {string} */ name, /** @type {string} */ types)=>
            named(`?${name}@sys@tr2@std@@${types.replaceAll('#', letter)}`);

        for (const [name, code, target, types] of IN_GUEST)
        {
            const place = ()=>codeWith(COMPILED[code], guest.pointerSize, {
                EXPORT: host.kernel32Address(`${target}${form}`),
                LAST_ERROR: host.kernel32Address('GetLastError'),
                NO_NAME: wide ? 0 : ERROR_INVALID_PARAMETER });
            table[path(name, types)] = { ...guestExport(COMPILED[code]), code: place, long: place,
                noRoom: name === '_Make_dir' ? -1 : name === '_Remove_dir' ? 0 : 8 };
        }

        /** What a path followed by `rest` names, handed to `use` while it lasts. */
        const joined = (/** @type {number} */ name, /** @type {string} */ rest,
            /** @type {(at: number) => number} */ use, /** @type {number} */ noRoom)=>
            borrowing((length([name]) + rest.length + 1) * unit, at=>{
                copy([at, name]);
                characters.write(at + length([at]) * unit, rest);
                return use(at);
            }, noRoom);
        /** A file's attributes structure read, or `none`. */
        const attributes = (/** @type {number} */ name,
            /** @type {(at: number) => bigint} */ read)=>borrowing(FILE_ATTRIBUTE_DATA_SIZE,
            at=>(ask('GetFileAttributesEx', name, 0, at) ? read(at) : 0n), 0n);

        table[path('_File_size', 'YA_KPB#@Z')] = { ...cdecl(
            `unsigned __int64 _File_size(${text}name)`, ([name])=>quad(attributes(name, at=>
                BigInt(guest.u32(at + 28)) << 32n | BigInt(guest.u32(at + 32))))), noRoom: 0 };
        /** Seconds since 1970. */
        table[path('_Last_write_time', 'YA_JPB#@Z')] = { ...cdecl(
            `__int64 _Last_write_time(${text}name)`, ([name])=>quad(attributes(name, at=>
                (guest.u64(at + 20) - UNIX_EPOCH) / 10000000n))), noRoom: 0 };
        /**
         * The library's own does not change the time either. It opens the file, then asks and
         * sets through its runtime, which looks for both in kernel32 under names no Windows
         * exports (`SetFileInformationByHandleW`).
         */
        table[path('_Last_write_time', 'YAXPB#_J@Z')] = { ...cdecl(
            `void _Last_write_time(${text}name, __int64 time)`, ()=>0), noRoom: 0 };

        const status = (/** @type {string} */ name)=>({ ...cdecl(
            `int ${name}(${text}name, int *error)`, ([at, error])=>{
                const found = at === 0 && !wide ? INVALID_FILE_ATTRIBUTES
                    : ask('GetFileAttributes', at) >>> 0;
                const why = found !== INVALID_FILE_ATTRIBUTES ? 0
                    : at === 0 && !wide ? ERROR_INVALID_PARAMETER : lastError();
                const nobodys = NOT_FOUND_ERRORS.has(why);
                guest.set32(wholeAddress(error), nobodys ? 0 : why);
                return why === 0 ? typeOf(found) : nobodys ? FILE_NOT_FOUND : STATUS_UNKNOWN;
            }), noRoom: STATUS_UNKNOWN });
        table[path('_Stat', 'YA?AW4file_type@123@PB#AAH@Z')] = status('_Stat');
        table[path('_Lstat', 'YA?AW4file_type@123@PB#AAH@Z')] = status('_Lstat');

        /** The volume and the number of a file, of its information. @param {number} at */
        const identity = at=>[28, 44, 48].map(field=>guest.u32(at + field)).join();
        /** 1 for one file under both names, 0 for two or where one is not there, else -1. */
        table[path('_Equivalent', 'YAHPB#0@Z')] = { ...cdecl(
            `int _Equivalent(${text}one, ${text}other)`, async names=>{
                /** @type {(string | null)[]} */
                const found = [];
                const as = asCaller(host);
                for (const name of names)
                {
                    // cold: after a wait
                    const handle = await as(()=>ask('CreateFile', name, 0, SHARE_ALL, 0,
                        OPEN_EXISTING, 0, 0)) >>> 0;
                    found.push(handle === INVALID_HANDLE ? null
                        // cold: after a wait
                        : as(()=>borrowing(FILE_INFORMATION_SIZE, at=>{
                            const told = kernel32().GetFileInformationByHandle.handler(
                                [handle, at]);
                            kernel32().CloseHandle.handler([handle]);
                            return told ? identity(at) : null;
                        }, null)));
                }
                return found[0] === found[1] ? found[0] === null ? -1 : 1 : 0;
            }), noRoom: -1 };

        /** @param {number} name @param {number} out */
        const spaceOf = (name, out)=>
            joined(name, '\\', at=>ask('GetDiskFreeSpaceEx', at, out + 16, out, out + 8), 0);
        /** The volume's bytes: all of it, what is free, and what of that the caller may take. */
        table[path('_Statvfs', 'YA?AUspace_info@123@PB#@Z')] = { ...cdecl(
            `void *_Statvfs(void *space, ${text}name)`, ([space, name])=>{
                const out = wholeAddress(space);
                guest.fill(out, 0, 24);
                if (name !== 0)
                {
                    spaceOf(name, out);
                }
                return out;
            }), noRoom: 0 };

        /**
         * The next name of a search that is not `.` or `..`, written to the caller's
         * 260 characters with its type; none leaves them empty.
         */
        const list = (/** @type {number} */ out, /** @type {number} */ type,
            /** @type {number} */ found, /** @type {() => boolean} */ next)=>
        {
            const letterAt = (/** @type {number} */ index)=>(wide ? guest.u16 : guest.u8)(
                found + FIND_NAME + index * unit);
            const isDot = ()=>letterAt(0) === DOT
                && (letterAt(1) === 0 || letterAt(1) === DOT && letterAt(2) === 0);
            let more = true;
            while (more && isDot())
            {
                more = next();
            }
            characters.write(out, '');
            guest.set32(type, more ? typeOf(guest.u32(found)) : STATUS_UNKNOWN);
            if (more)
            {
                copy([out, found + FIND_NAME]);
            }
            return more;
        };
        /** @param {number} name @param {number} found */
        const firstOf = (name, found)=>
            joined(name, '\\*', at=>ask('FindFirstFile', at, found) >>> 0, INVALID_HANDLE);
        /** @param {number} search @param {number} found */
        const nextOf = (search, found)=>()=>ask('FindNextFile', search, found) !== 0;
        /** A search of the folder begun, its first name written; null for none or an empty one. */
        table[path('_Open_dir', 'YAPAXAAY0BAE@#PB#AAHAAW4file_type@123@@Z')] = { ...cdecl(
            `void *_Open_dir(void *out, ${text}name, int *error, int *type)`,
            ([out, name, error, type])=>borrowing(FIND_SIZE[form], found=>{
                const search = name === 0 || length([name]) === 0 ? INVALID_HANDLE
                    : firstOf(name, found);
                if (search === INVALID_HANDLE)
                {
                    characters.write(wholeAddress(out), '');
                    guest.set32(wholeAddress(error), ERROR_BAD_PATHNAME);
                    return 0;
                }
                guest.set32(wholeAddress(error), 0);
                if (list(wholeAddress(out), wholeAddress(type), found, nextOf(search, found)))
                {
                    return search;
                }
                kernel32().FindClose.handler([search]);
                return 0;
            }, 0)), noRoom: 0 };
        table[path('_Read_dir', 'YAPA#AAY0BAE@#PAXAAW4file_type@123@@Z')] = { ...cdecl(
            'void *_Read_dir(void *out, void *search, int *type)', ([out, search, type])=>
                borrowing(FIND_SIZE[form], found=>{
                    const next = nextOf(search, found);
                    if (next())
                    {
                        list(wholeAddress(out), wholeAddress(type), found, next);
                    }
                    else
                    {
                        characters.write(wholeAddress(out), '');
                        guest.set32(wholeAddress(type), STATUS_UNKNOWN);
                    }
                    return wholeAddress(out);
                }, 0)), noRoom: 0 };

        /** The current folder in the caller's 260 characters. */
        table[path('_Current_get', 'YAPA#AAY0BAE@#@Z')] = { ...cdecl(
            'void *_Current_get(void *out)', ([out])=>{
                ask('GetCurrentDirectory', 260, wholeAddress(out));
                return wholeAddress(out);
            }), noRoom: 0 };
        table[path('_Current_set', 'YA_NPB#@Z')] = { ...cdecl(
            `BOOL _Current_set(${text}name)`, ([name])=>
                Number(crt[wide ? '_wchdir' : '_chdir'].handler([name]) === 0)), noRoom: 0 };

        /** @param {number} name @param {string} as @param {number} sharing */
        const open = (name, as, sharing)=>borrowing(8, at=>{
            characters.write(at, as);
            return crt[wide ? '_wfsopen' : '_fsopen'].handler([name, at, sharing]);
        }, 0);
        /**
         * A file stream's file, null where the mode is none of fopen's: a file to be there
         * already is one to read too, and one not to be replaced must not be there.
         */
        const openStream = { ...cdecl(`FILE *_Fiopen(${text}name, int mode, int sharing)`,
            ([name, asked, sharing])=>{
                const mode = asked & ~(NOCREATE | NOREPLACE) | (asked & NOCREATE ? IN : 0)
                    | (asked & APP ? OUT : 0);
                const how = fopenModeOf(mode);
                if (how === undefined)
                {
                    return 0;
                }
                if (asked & NOREPLACE && mode & OUT)
                {
                    const there = open(name, 'r', sharing);
                    if (there !== 0)
                    {
                        crt.fclose.handler([there]);
                        return 0;
                    }
                }
                const stream = open(name, how, sharing);
                if (stream !== 0 && mode & ATE
                    && crt.fseek.handler([stream, 0, SEEK_END]) !== 0)
                {
                    crt.fclose.handler([stream]);
                    return 0;
                }
                return stream;
            }), noRoom: 0 };
        for (const character of wide ? ['_W', 'G'] : ['D'])
        {
            table[named(`?_Fiopen@std@@YAPAU_iobuf@@PB${character}HH@Z`)] = openStream;
        }
    }
    table[named('?_Close_dir@sys@tr2@std@@YAXPAX@Z')] = { ...cdecl(
        'void _Close_dir(void *search)', ([search])=>{
            if (search !== 0)
            {
                kernel32().FindClose.handler([search]);
            }
            return 0;
        }), noRoom: 0 };
    return table;
}
