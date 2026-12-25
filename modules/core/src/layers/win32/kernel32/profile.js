/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The private-profile family: `.ini` files read and written a key at a time.
 *
 * An installer keeps its state this way -- which files it unpacked, where its
 * engine is, what to delete when it is done -- and the protocol between the
 * process that writes such a file and the one that reads it back is the whole
 * of what these calls have to get right. The file is text on the volume, so
 * nothing is cached: a program that writes a key and then starts another
 * program to read it must find it there.
 *
 * The answers that are not obvious from the signatures, and are what a caller
 * switches on:
 *
 * - A section name of NULL lists the sections, and a key name of NULL lists a
 *   section's keys -- each name NUL-terminated and the list ended by a second
 *   NUL. A buffer too small for a list is cut two short and the count is the
 *   size less two; too small for a value, one short and the size less one.
 * - A value is stripped of the blanks around it, and of one pair of quotes --
 *   single or double -- enclosing it. Trailing blanks of the default come off
 *   the same way.
 * - Writing with a NULL key removes the section; writing a NULL string
 *   removes the key. The file is created for a write and never for a read.
 * - A name with no directory in it lives in the Windows directory. That is
 *   where the system's own profile files are, and where an installer that
 *   names its file bare expects to find it again.
 * - The file is text in the ANSI page, the page a program's own strings are
 *   read in, so a name it asks for is found by the bytes it was written with --
 *   unless it begins with a byte order mark: then it is UTF-16 (either order)
 *   or UTF-8, and a write keeps it so.
 */

import { decodeAnsi, encodeAnsi } from './locale.js';
import { createIniMapping } from './ini-mapping.js';
import { wholeAddress } from '../common/pointers.js';
import { decoderFor, utf8 } from '../../../system/text.js';
import { ERROR_DISK_FULL, NO_ROOM, withBytes } from './vfs.js';
import { saveFile } from '../common/save-file.js';
import { afterWait } from '../after-wait.js';

/** Where a profile file with no directory of its own is. */
const WINDOWS_DIRECTORY = 'C:\\WINDOWS';

/** A section or key name longer than this is a pointer that is not one. */
const MAX_NAME = 0x1000;
/** And a value or file name, likewise. */
const MAX_VALUE = 0x10000;

/**
 * @typedef {Object} ProfileHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {import('../common/guest.js').Guest} guest
 * @property {import('./files.js').FileSystem} files
 * @property {import('./vfs.js').ProgramMemory['heap']} heap  Where a file in pieces is
 *     read to be parsed, as Windows reads a profile into the process heap.
 * @property {(code: number) => void} [setLastError]
 * @property {import('./ini-mapping.js').MappingRegistry} [registry]  Where IniFileMapping
 *     sends a section; without it every section is in its file.
 */

/** Why a structure was not read back. */
const ERROR_INVALID_DATA = 13;
const ERROR_BAD_LENGTH = 24;
const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_ACCESS_DENIED = 5;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const ERROR_SHARING_VIOLATION = 32;
const ERROR_INVALID_PARAMETER = 87;

/**
 * How the file is opened: to read, by anyone who lets it be read, and
 * sharing it with whoever reads or writes it; to write, read and written,
 * sharing the same. A program that holds its own profile open with
 * FILE_SHARE_READ | FILE_SHARE_WRITE can therefore still have it read and
 * written, and one that shares less sees the call refused with
 * ERROR_SHARING_VIOLATION, as Windows answers it.
 */
const SHARED = Object.freeze({ read: true, shareRead: true, shareWrite: true });

/** @param {string} left @param {string} right */
const sameName = (left, right)=>left.toLowerCase() === right.toLowerCase();

/**
 * A profile file as lines, and where its sections and keys are among them.
 *
 * Kept as lines rather than as a map so that a write puts one line back and
 * leaves the rest -- comments, blank lines, the order -- as the program that
 * made the file wrote them.
 *
 * @typedef {Object} ProfileLine
 * @property {string} text
 * @property {string | null} section  The section this line opens, or null.
 * @property {string | null} key      The key this line sets, or null.
 * @property {string} value           The value, already stripped.
 */

/** @param {string} raw @returns {string} the value a program reads */
const stripValue = raw=>{
    const trimmed = raw.trim();
    const first = trimmed[0];
    if (trimmed.length >= 2 && (first === '"' || first === '\'') && trimmed.endsWith(first))
    {
        return trimmed.slice(1, -1);
    }
    return trimmed;
};

/** @param {string} text @returns {ProfileLine} */
const parseLine = text=>{
    const trimmed = text.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']'))
    {
        return { text, section: trimmed.slice(1, -1).trim(), key: null, value: '' };
    }
    const equals = trimmed.indexOf('=');
    if (trimmed.startsWith(';') || equals < 0)
    {
        return { text, section: null, key: null, value: '' };
    }
    return {
        text,
        section: null,
        key: trimmed.slice(0, equals).trim(),
        value: stripValue(trimmed.slice(equals + 1)),
    };
};

/**
 * The encodings a profile can be in: the ANSI page, unless the file begins
 * with a byte order mark, which Windows reads it by and keeps it in.
 *
 * @typedef {'ansi' | 'utf-16le' | 'utf-16be' | 'utf-8'} ProfileEncoding
 */

/** Each marked encoding's mark. */
const BOMS = Object.freeze({
    'utf-16le': Uint8Array.of(0xff, 0xfe),
    'utf-16be': Uint8Array.of(0xfe, 0xff),
    'utf-8': Uint8Array.of(0xef, 0xbb, 0xbf),
});

/** @param {Uint8Array} bytes @returns {ProfileEncoding} */
const encodingOf = bytes=>/** @type {ProfileEncoding | undefined} */ (Object.keys(BOMS)
    .find(name=>BOMS[/** @type {keyof typeof BOMS} */ (name)]
        .every((byte, at)=>bytes[at] === byte))) ?? 'ansi';

/**
 * Text as a file in this encoding holds it, its mark first.
 *
 * @param {ProfileEncoding} encoding @param {string} text
 * @returns {Uint8Array}
 */
const encodeIn = (encoding, text)=>{
    if (encoding === 'ansi')
    {
        return encodeAnsi(text);
    }
    const mark = BOMS[encoding];
    if (encoding === 'utf-8')
    {
        const body = utf8.encode(text);
        const out = new Uint8Array(mark.length + body.length);
        out.set(mark);
        out.set(body, mark.length);
        return out;
    }
    const out = new Uint8Array(mark.length + text.length * 2);
    out.set(mark);
    const view = new DataView(out.buffer);
    for (let at = 0; at < text.length; at++)
    {
        view.setUint16(mark.length + at * 2, text.charCodeAt(at), encoding === 'utf-16le');
    }
    return out;
};

/**
 * @param {ProfileHost} host
 */
export function createProfileFunctions(host){
    const andThen = afterWait(host);
    const { guest } = host;
    const { files } = host;
    const mapping = host.registry ? createIniMapping(host.registry) : null;

    /**
     * Where a section of the file at `path` lives in the registry, or null
     * when it is in the file.
     *
     * @param {string | null} path @param {string | null} section
     */
    const mappedSection = (path, section)=>(mapping && path !== null && section !== null
        ? mapping.section(path, section)
        : null);

    /**
     * A mapped section's entries, the registry's and, for names no mapping
     * claims, the file's.
     *
     * @param {import('./ini-mapping.js').SectionMapping} mapped
     * @param {ProfileLine[]} lines @param {string} section
     * @returns {{ name: string, value: string }[]}
     */
    const mappedEntries = (mapped, lines, section)=>{
        const listed = /** @type {NonNullable<typeof mapping>} */ (mapping).list(mapped);
        if (!listed.file)
        {
            return listed.entries;
        }
        const span = sectionSpan(lines, section);
        const fromFile = span === null ? [] : lines.slice(span.start + 1, span.end)
            .flatMap(line=>(line.key === null || listed.claimed(line.key)
                ? [] : [{ name: line.key, value: line.value }]));
        return [...listed.entries, ...fromFile];
    };

    /** @param {number} pointer @param {number} limit @returns {string | null} */
    const text = (pointer, limit)=>((pointer >>> 0) === 0
        ? null
        : guest.cstr(wholeAddress(pointer), limit));

    /** text for the wide entry points. @param {number} pointer @param {number} limit */
    const wideText = (pointer, limit)=>((pointer >>> 0) === 0
        ? null
        : guest.wstr(pointer >>> 0, limit) ?? null);

    /**
     * Where the file named is. A bare name is in the Windows directory, a
     * relative one under the current directory, and an absolute one where it
     * says.
     *
     * @param {string} name
     */
    const resolve = name=>{
        const written = name.replace(/\//g, '\\');
        if (/^[A-Za-z]:\\/.test(written) || written.startsWith('\\\\'))
        {
            return written;
        }
        if (!written.includes('\\'))
        {
            return `${WINDOWS_DIRECTORY}\\${written}`;
        }
        const current = files.currentDirectory();
        return written.startsWith('\\')
            ? current.slice(0, 2) + written
            : `${current.endsWith('\\') ? current : current + '\\'}${written}`;
    };

    /**
     * The encoding each file was in when it was last read, which a write that
     * follows the read keeps it in.
     *
     * @type {Map<string, ProfileEncoding>}
     */
    const encodings = new Map();

    /**
     * The Win32 error a profile open that answered null stands for.
     *
     * @param {string} path
     */
    const openError = path=>(files.refusal?.() === 'SHARING_VIOLATION'
        ? ERROR_SHARING_VIOLATION
        : files.stat(path)?.isDirectory ? ERROR_ACCESS_DENIED : ERROR_FILE_NOT_FOUND);

    /**
     * The file's lines, none when it is not there, or null when it is there
     * and could not be opened, the last error saying why. A file whose bytes
     * are not resident is answered late, which the bridge turns into a wait.
     *
     * @param {string} path
     * @returns {ProfileLine[] | null | Promise<ProfileLine[] | null>}
     */
    const load = path=>{
        const entry = files.stat(path);
        if (!entry || !entry.exists || entry.isDirectory)
        {
            return [];
        }
        const node = files.open(path, SHARED);
        if (!node)
        {
            host.setLastError?.(openError(path));
            return null;
        }
        // Read where the volume holds it, or into the heap, decoded and let go
        // of: nothing of the bytes is kept.
        /** @param {Uint8Array} bytes */
        const parse = bytes=>{
            const encoding = encodingOf(bytes);
            encodings.set(path.toLowerCase(), encoding);
            const body = encoding === 'ansi' ? bytes : bytes.subarray(BOMS[encoding].length);
            // The text ends at a NUL: a file written with its C string's
            // terminator holds one, and a rewrite leaves it behind
            // (Wine's shlwapi ordinal.c write_inifile).
            const decoded = encoding === 'ansi' ? null
                : decoderFor(encoding).decode(body);
            const end = decoded === null ? body.indexOf(0) : decoded.indexOf('\0');
            const whole = decoded === null ? decodeAnsi(end < 0 ? body : body.subarray(0, end))
                : end < 0 ? decoded : decoded.slice(0, end);
            // A line ends at CR, LF or the pair: a file written with bare
            // CRs reads as one written with CRLF.
            const lines = whole.split(/\r\n|\r|\n/);
            // A trailing newline is the end of the last line, not an empty one.
            if (lines.length > 0 && lines[lines.length - 1] === '')
            {
                lines.pop();
            }
            return lines.map(parseLine);
        };
        /** @param {ProfileLine[] | typeof NO_ROOM} lines */
        const done = lines=>{
            files.close(node);
            if (lines !== NO_ROOM)
            {
                return lines;
            }
            host.setLastError?.(ERROR_NOT_ENOUGH_MEMORY);
            return null;
        };
        const parsed = withBytes(files, host, node, 0, entry.size, parse);
        return andThen(parsed, done, e=>{
            files.close(node);
            throw e;
        });
    };

    /** @param {string} path @param {ProfileLine[]} lines */
    const store = (path, lines)=>{
        const body = lines.map(line=>`${line.text}\r\n`).join('');
        const saved = saveFile(files, path,
            encodeIn(encodings.get(path.toLowerCase()) ?? 'ansi', body), SHARED);
        if (!saved)
        {
            host.setLastError?.(saved === null ? openError(path) : ERROR_DISK_FULL);
            return false;
        }
        return true;
    };

    /**
     * The answer a call gives from the file's lines: `answer` on them (none
     * for no file or no name), `refused` when the file is there and could
     * not be opened. A read answers as if the file were empty; a write fails.
     *
     * @template T
     * @param {string | null} path @param {(lines: ProfileLine[]) => T}
     * answer @param {() => T} [refused]
     * @returns {T | Promise<T>}
     */
    const withLines = (path, answer, refused = ()=>answer([]))=>{
        const loaded = path === null ? [] : load(path);
        if (loaded === null)
        {
            return refused();
        }
        return andThen(loaded, lines=>(lines === null ? refused() : answer(lines)));
    };

    /**
     * The index of the line opening a section, and of the line past its end.
     *
     * @param {ProfileLine[]} lines @param {string} section
     * @returns {{ start: number, end: number } | null}
     */
    const sectionSpan = (lines, section)=>{
        const start = lines.findIndex(
            line=>line.section !== null && sameName(line.section, section));
        if (start < 0)
        {
            return null;
        }
        let end = start + 1;
        while (end < lines.length && lines[end].section === null)
        {
            end++;
        }
        return { start, end };
    };

    /**
     * Writes a list of names, NUL-separated and NUL-ended, into a buffer that
     * may be too small for it. Sizes and counts are in characters of the form
     * asked for.
     *
     * @param {number} buffer @param {number} size @param {string[]} names
     * @param {boolean} [wide]
     * @param {number} [spare]  Room past the list's last NUL that it needs to
     *        count as fitting: GetPrivateProfileSectionNames wants one more,
     *        and a list that fits it exactly is answered as cut.
     * @returns {number} what the call answers
     */
    const writeList = (buffer, size, names, wide = false, spare = 0)=>{
        const room = size >>> 0;
        if (room === 0)
        {
            return 0;
        }
        const whole = names.map(name=>`${name}\0`).join('');
        if (whole.length + 1 + spare <= room)
        {
            guest.setText(wholeAddress(buffer), whole, wide);
            return whole.length;
        }
        // Cut two short: one NUL to end the name it cut, one to end the list.
        const kept = room >= 2 ? whole.slice(0, room - 2) : '';
        guest.setText(wholeAddress(buffer), room >= 2 ? `${kept}\0` : '', wide);
        return Math.max(room - 2, 0);
    };

    /**
     * @param {number} buffer @param {number} size @param {string} value
     * @param {boolean} [wide]
     * @returns {number} what the call answers
     */
    const writeValue = (buffer, size, value, wide = false)=>{
        const room = size >>> 0;
        if (room === 0)
        {
            return 0;
        }
        const kept = value.slice(0, room - 1);
        guest.setText(wholeAddress(buffer), kept, wide);
        return kept.length;
    };

    /**
     * What GetPrivateProfileString finds, before it is written anywhere.
     *
     * @param {ProfileLine[]} lines
     * @param {string | null} section @param {string | null} key
     * @param {string} fallback
     * @returns {{ names: string[] } | { value: string }}
     */
    const lookUp = (lines, section, key, fallback)=>{
        if (section === null)
        {
            return { names: lines.flatMap(line=>(line.section === null ? [] : [line.section])) };
        }
        const span = sectionSpan(lines, section);
        if (key === null)
        {
            return { names: span === null
                ? []
                : lines.slice(span.start + 1, span.end)
                    .flatMap(line=>(line.key === null ? [] : [line.key])) };
        }
        const found = span === null
            ? undefined
            : lines.slice(span.start + 1, span.end)
                .find(line=>line.key !== null && sameName(line.key, key));
        return { value: found ? found.value : fallback };
    };

    /**
     * @param {number} buffer @param {number} size
     * @param {{ names: string[] } | { value: string }} answer
     * @param {boolean} [wide]
     */
    const deliver = (buffer, size, answer, wide = false)=>('names' in answer
        ? writeList(buffer, size, answer.names, wide)
        : writeValue(buffer, size, answer.value, wide));

    /**
     * lookUp with the registry's sections over the file's: a mapped section
     * answers from where it is mapped, and the section list names the
     * mapped sections before the file's.
     *
     * @param {string | null} path @param {ProfileLine[]} lines
     * @param {string | null} section @param {string | null} key
     * @param {string} fallback
     * @returns {{ names: string[] } | { value: string }}
     */
    const mappedLookUp = (path, lines, section, key, fallback)=>{
        if (section === null)
        {
            const mappedNames = mapping && path !== null ? mapping.sectionNames(path) : [];
            const fromFile = /** @type {{ names: string[] }} */ (lookUp(lines, null, null, ''))
                .names.filter(name=>!mappedNames.some(mapped=>sameName(mapped, name)));
            return { names: [...mappedNames, ...fromFile] };
        }
        const mapped = mappedSection(path, section);
        if (!mapped)
        {
            return lookUp(lines, section, key, fallback);
        }
        if (key === null)
        {
            return { names: mappedEntries(mapped, lines, section).map(entry=>entry.name) };
        }
        const value = /** @type {NonNullable<typeof mapping>} */ (mapping).get(mapped, key);
        return value === undefined ? lookUp(lines, section, key, fallback)
            : { value: value ?? fallback };
    };

    /**
     * The integer at the front of a value, the way the C runtime reads one:
     * blanks, a sign, digits, and nothing after the digits matters. No digits
     * is zero, whatever the default was, because the key was there.
     *
     * @param {string} value
     */
    const integerOf = value=>{
        const match = /^\s*([+-]?)(\d+)/.exec(value);
        if (!match)
        {
            return 0;
        }
        const magnitude = Number(match[2]) % 0x100000000;
        return (match[1] === '-' ? -magnitude : magnitude) >>> 0;
    };

    /**
     * The lines after a write, or null when the write changes nothing.
     *
     * @param {ProfileLine[]} lines
     * @param {string} section @param {string | null} key @param {string | null} value
     * @returns {ProfileLine[] | null}
     */
    const edit = (lines, section, key, value)=>{
        const span = sectionSpan(lines, section);
        if (key === null)
        {
            return span === null ? null : [...lines.slice(0, span.start), ...lines.slice(span.end)];
        }
        if (span === null)
        {
            if (value === null)
            {
                return null;
            }
            return [...lines, parseLine(`[${section}]`), parseLine(`${key}=${value}`)];
        }
        const at = lines.findIndex((line, index)=>index > span.start && index < span.end
            && line.key !== null && sameName(line.key, key));
        if (value === null)
        {
            return at < 0 ? null : [...lines.slice(0, at), ...lines.slice(at + 1)];
        }
        const line = parseLine(`${key}=${value}`);
        return at < 0
            ? [...lines.slice(0, span.end), line, ...lines.slice(span.end)]
            : [...lines.slice(0, at), line, ...lines.slice(at + 1)];
    };

    /**
     * The three questions, each asked of a private profile by path and of
     * win.ini with its path fixed: the same body, so the two cannot differ.
     */

    /**
     * The names and default as read, in whichever form the caller passed
     * them; the file is the same either way.
     *
     * @param {string | null} path @param {string | null} section @param {string | null} key
     * @param {string | null} fallback @param {number} buffer @param {number} size
     * @param {boolean} [wide]
     */
    const profileString = (path, section, key, fallback, buffer, size, wide = false)=>{
        const wanted = { section, key, fallback: (fallback ?? '').replace(/\s+$/, '') };
        /** @param {ProfileLine[]} lines */
        const answer = lines=>deliver(buffer, size,
            mappedLookUp(path, lines, wanted.section, wanted.key, wanted.fallback), wide);
        return withLines(path, answer);
    };

    /**
     * @param {string | null} path @param {string | null} section @param {string | null} key
     * @param {number} fallback
     */
    const profileInt = (path, section, key, fallback)=>{
        const wanted = { section, key };
        /** @param {ProfileLine[]} lines */
        const answer = lines=>{
            // Neither name may be NULL here: there is no list to
            // read a number out of, and the default is the answer.
            if (wanted.section === null || wanted.key === null)
            {
                return wholeAddress(fallback);
            }
            const found = mappedLookUp(path, lines, wanted.section, wanted.key, '');
            const value = 'value' in found ? found.value : '';
            return value === '' ? fallback >>> 0 : integerOf(value);
        };
        return withLines(path, answer);
    };

    /**
     * @param {string | null} path @param {number} section @param {number} key
     * @param {number} value
     */
    const put = (path, section, key, value)=>putText(path, text(section, MAX_NAME),
        text(key, MAX_NAME), text(value, MAX_VALUE));

    /**
     * @param {string | null} path @param {string | null} section @param {string | null} key
     * @param {string | null} value
     */
    const putText = (path, section, key, value)=>{
        const wanted = { section, key, value };
        // All three NULL flushes the cache, which reads the mapping again:
        // nothing is cached here, and the flush succeeds.
        if (path !== null && section === null && key === null && value === null)
        {
            return 1;
        }
        // Any other NULL section writes nothing, and answers that no file
        // was named.
        if (path === null || wanted.section === null)
        {
            host.setLastError?.(ERROR_FILE_NOT_FOUND);
            return 0;
        }
        const mapped = mappedSection(path, wanted.section);
        if (mapped)
        {
            const registry = /** @type {NonNullable<typeof mapping>} */ (mapping);
            if (wanted.key !== null)
            {
                if (registry.put(mapped, wanted.key, wanted.value))
                {
                    return 1;
                }
            }
            else
            {
                registry.clear(mapped);
                if (!registry.list(mapped).file)
                {
                    return 1;
                }
            }
        }
        /** @param {ProfileLine[]} lines */
        const answer = lines=>{
            const changed = edit(lines, /** @type {string} */ (wanted.section),
                wanted.key, wanted.value);
            // Even a write that changes nothing leaves the file there.
            if (changed === null && files.stat(path)?.exists)
            {
                return 1;
            }
            return store(path, changed ?? lines) ? 1 : 0;
        };
        return withLines(path, answer, ()=>0);
    };

    /**
     * A structure's bytes as its profile value: each byte in two hex digits,
     * then the low byte of their sum, which is what reading it back checks.
     *
     * @param {number} address @param {number} length
     */
    const structText = (address, length)=>{
        const digits = '0123456789ABCDEF';
        let encoded = '';
        const sum = guest.foldBytes(address, length, (total, offset, part)=>{
            for (const byte of part)
            {
                total += byte;
                encoded += digits[byte >> 4] + digits[byte & 15];
            }
            return total;
        }, 0);
        return encoded + digits[sum >> 4 & 15] + digits[sum & 15];
    };

    /** @param {number} file @returns {string | null} */
    const pathOf = file=>{
        const name = text(file, MAX_VALUE);
        return name === null ? null : resolve(name);
    };

    /** @param {number} file @returns {string | null} */
    const widePathOf = file=>{
        const name = wideText(file, MAX_VALUE);
        return name === null ? null : resolve(name);
    };

    /**
     * Every section's name, NUL-separated: the list a NULL section name gives
     * GetPrivateProfileString, for whichever file and width.
     * @param {string | null} path @param {number} buffer @param {number} size
     * @param {boolean} [wide]
     */
    const sectionNames = (path, buffer, size, wide = false)=>{
        /** @param {ProfileLine[]} lines */
        const answer = lines=>{
            const found = mappedLookUp(path, lines, null, null, '');
            return writeList(buffer, size, 'names' in found ? found.names : [], wide, 1);
        };
        return withLines(path, answer);
    };

    /**
     * A section's lines into the caller's buffer, NUL-separated: GetPrivate-
     * ProfileSection's body, for whichever file and width.
     *
     * @param {string | null} path @param {string | null} name
     * @param {number} buffer @param {number} size @param {boolean} [wide]
     */
    const readSection = (path, name, buffer, size, wide = false)=>{
        if (name === null || (buffer >>> 0) === 0 || (size >>> 0) === 0)
        {
            host.setLastError?.(ERROR_INVALID_PARAMETER);
            return 0;
        }
        if (path === null)
        {
            host.setLastError?.(ERROR_FILE_NOT_FOUND);
            return 0;
        }
        const mapped = mappedSection(path, name);
        /** @param {ProfileLine[]} lines */
        const answer = lines=>{
            const span = sectionSpan(lines, name);
            const entries = mapped
                ? mappedEntries(mapped, lines, name).map(entry=>`${entry.name}=${entry.value}`)
                : span === null
                    ? []
                    : lines.slice(span.start + 1, span.end)
                        .map(line=>line.text.trim())
                        .filter(line=>line !== '' && !line.startsWith(';'));
            const written = writeList(buffer, size, entries, wide);
            host.setLastError?.(ERROR_SUCCESS);
            return written;
        };
        return withLines(path, answer, ()=>0);
    };

    /**
     * The NUL-separated list a section write is given, ended by an empty
     * string, or null for a NULL pointer.
     *
     * @param {number} list @param {boolean} wide
     * @returns {string[] | null}
     */
    const entriesOf = (list, wide)=>{
        if ((list >>> 0) === 0)
        {
            return null;
        }
        /** @type {string[]} */
        const entries = [];
        for (let at = wholeAddress(list); ;)
        {
            const entry = wide
                ? guest.wstr(at, MAX_VALUE * 2) ?? ''
                : guest.cstr(at, MAX_VALUE);
            if (entry === '')
            {
                return entries;
            }
            entries.push(entry);
            at += wide ? (entry.length + 1) * 2 : encodeAnsi(entry).length + 1;
        }
    };

    /**
     * WritePrivateProfileSection's body: the section's lines replaced by the
     * list, a section not there added at the end, a NULL list removing it.
     *
     * @param {string | null} path @param {string | null} name
     * @param {string[] | null} entries
     */
    const writeSection = (path, name, entries)=>{
        if (path === null || name === null)
        {
            return 0;
        }
        const mapped = mappedSection(path, name);
        if (mapped)
        {
            // The registry's keys are written one by one and none taken away;
            // a NULL list removes the section, as a NULL key does.
            if (entries === null)
            {
                return putText(path, name, null, null);
            }
            for (const entry of entries)
            {
                const { key, value } = parseLine(entry);
                if (key !== null)
                {
                    /** @type {NonNullable<typeof mapping>} */ (mapping).put(mapped, key, value);
                }
            }
            return 1;
        }
        /** @param {ProfileLine[]} lines */
        const answer = lines=>{
            const span = sectionSpan(lines, name);
            const body = entries === null
                ? []
                : [parseLine(`[${name}]`), ...entries.map(parseLine)];
            if (span === null && entries === null)
            {
                return 1;
            }
            const next = span === null
                ? [...lines, ...body]
                : [...lines.slice(0, span.start), ...body, ...lines.slice(span.end)];
            return store(path, next) ? 1 : 0;
        };
        return withLines(path, answer, ()=>0);
    };

    const WIN_INI = `${WINDOWS_DIRECTORY}\\win.ini`;

    return {
        GetPrivateProfileStringA: {
            sig: 'DWORD GetPrivateProfileStringA(LPCSTR lpAppName, LPCSTR lpKeyName, '
                + 'LPCSTR lpDefault, LPSTR lpReturnedString, DWORD nSize, LPCSTR lpFileName)',
            /** @param {number[]} args */
            handler: ([section, key, fallback, buffer, size, file])=>
                profileString(pathOf(file), text(section, MAX_NAME), text(key, MAX_NAME),
                    text(fallback, MAX_VALUE), buffer, size),
        },

        /** The A form in UTF-16, nSize and the answer counted in characters. */
        GetPrivateProfileStringW: {
            sig: 'DWORD GetPrivateProfileStringW(LPCWSTR lpAppName, LPCWSTR lpKeyName, '
                + 'LPCWSTR lpDefault, LPWSTR lpReturnedString, DWORD nSize, LPCWSTR lpFileName)',
            /** @param {number[]} args */
            handler: ([section, key, fallback, buffer, size, file])=>
                profileString(widePathOf(file), wideText(section, MAX_NAME),
                    wideText(key, MAX_NAME), wideText(fallback, MAX_VALUE), buffer, size, true),
        },

        GetPrivateProfileIntA: {
            sig: 'UINT GetPrivateProfileIntA(LPCSTR lpAppName, LPCSTR lpKeyName, INT nDefault, '
                + 'LPCSTR lpFileName)',
            /** @param {number[]} args */
            handler: ([section, key, fallback, file])=>
                profileInt(pathOf(file), text(section, MAX_NAME), text(key, MAX_NAME), fallback),
        },

        GetPrivateProfileIntW: {
            sig: 'UINT GetPrivateProfileIntW(LPCWSTR lpAppName, LPCWSTR lpKeyName, INT nDefault, '
                + 'LPCWSTR lpFileName)',
            /** @param {number[]} args */
            handler: ([section, key, fallback, file])=>profileInt(widePathOf(file),
                wideText(section, MAX_NAME), wideText(key, MAX_NAME), fallback),
        },

        /**
         * Every line of the section as it stands in the file, in one
         * NUL-separated list -- the shape a caller walks with the same loop
         * it walks the key list with. A line with no `=` is one of them: an
         * installer keeps plain lists in sections and reads them this way.
         * Blank lines and comments are not.
         */
        GetPrivateProfileSectionA: {
            sig: 'DWORD GetPrivateProfileSectionA(LPCSTR lpAppName, LPSTR lpReturnedString, '
                + 'DWORD nSize, LPCSTR lpFileName)',
            /** @param {number[]} args */
            handler: ([section, buffer, size, file])=>
                readSection(pathOf(file), text(section, MAX_NAME), buffer, size),
        },

        /** GetPrivateProfileSectionA in UTF-16 */
        GetPrivateProfileSectionW: {
            sig: 'DWORD GetPrivateProfileSectionW(LPCSTR lpAppName, LPSTR lpReturnedString, '
                + 'DWORD nSize, LPCSTR lpFileName)',
            /** @param {number[]} args */
            handler: ([section, buffer, size, file])=>
                readSection(widePathOf(file), wideText(section, MAX_NAME), buffer, size, true),
        },

        /**
         * The list a NULL section name gives GetPrivateProfileString, under
         * its own name.
         */
        GetPrivateProfileSectionNamesA: {
            sig: 'DWORD GetPrivateProfileSectionNamesA(LPSTR lpszReturnBuffer, DWORD nSize, '
                + 'LPCSTR lpFileName)',
            /** @param {number[]} args */
            handler: ([buffer, size, file])=>sectionNames(pathOf(file), buffer, size),
        },

        /** GetPrivateProfileSectionNamesA in UTF-16 */
        GetPrivateProfileSectionNamesW: {
            sig: 'DWORD GetPrivateProfileSectionNamesW(LPSTR lpszReturnBuffer, DWORD nSize, '
                + 'LPCSTR lpFileName)',
            /** @param {number[]} args */
            handler: ([buffer, size, file])=>sectionNames(widePathOf(file), buffer, size, true),
        },

        WritePrivateProfileStringA: {
            sig: 'BOOL WritePrivateProfileStringA(LPCSTR lpAppName, LPCSTR lpKeyName, '
                + 'LPCSTR lpString, LPCSTR lpFileName)',
            /** @param {number[]} args */
            handler: ([section, key, value, file])=>put(pathOf(file), section, key, value),
        },

        /** WritePrivateProfileStringA in UTF-16 */
        WritePrivateProfileStringW: {
            sig: 'BOOL WritePrivateProfileStringW(LPCSTR lpAppName, LPCSTR lpKeyName, '
                + 'LPCSTR lpString, LPCSTR lpFileName)',
            /** @param {number[]} args */
            handler: ([section, key, value, file])=>putText(widePathOf(file),
                wideText(section, MAX_NAME), wideText(key, MAX_NAME), wideText(value, MAX_VALUE)),
        },

        /**
         * The section's lines replaced by the list given, NUL-separated and
         * ended by an empty string, in the order given; a section not there is
         * added at the end, and a NULL list removes it.
         */
        WritePrivateProfileSectionA: {
            sig: 'BOOL WritePrivateProfileSectionA(LPCSTR lpAppName, LPCSTR lpString, '
                + 'LPCSTR lpFileName)',
            /** @param {number[]} args */
            handler: ([section, list, file])=>
                writeSection(pathOf(file), text(section, MAX_NAME), entriesOf(list, false)),
        },

        /** WritePrivateProfileSectionA in UTF-16 */
        WritePrivateProfileSectionW: {
            sig: 'BOOL WritePrivateProfileSectionW(LPCSTR lpAppName, LPCSTR lpString, '
                + 'LPCSTR lpFileName)',
            /** @param {number[]} args */
            handler: ([section, list, file])=>
                writeSection(widePathOf(file), wideText(section, MAX_NAME), entriesOf(list, true)),
        },

        /**
         * Only a value of exactly the size asked, with its checksum right,
         * is read back: anything else is a different structure or a damaged
         * one, and a caller given part of it would take it for the whole.
         */
        GetPrivateProfileStructA: {
            sig: 'BOOL GetPrivateProfileStructA(LPCSTR lpszSection, LPCSTR lpszKey, '
                + 'LPVOID lpStruct, UINT uSizeStruct, LPCSTR szFile)',
            /** @param {number[]} args */
            handler: ([section, key, buffer, size, file])=>{
                const wanted = { section: text(section, MAX_NAME), key: text(key, MAX_NAME) };
                const path = pathOf(file);
                /** @param {ProfileLine[]} lines */
                const answer = lines=>{
                    const found = wanted.section === null || wanted.key === null
                        ? { value: '' }
                        : lookUp(lines, wanted.section, wanted.key, '');
                    const value = 'value' in found ? found.value : '';
                    const length = size >>> 0;
                    if (value.length !== (length + 1) * 2)
                    {
                        host.setLastError?.(ERROR_BAD_LENGTH);
                        return 0;
                    }
                    if (!/^[0-9a-f]*$/i.test(value))
                    {
                        host.setLastError?.(ERROR_INVALID_DATA);
                        return 0;
                    }
                    const bytes = Uint8Array.from({ length: length + 1 },
                        (_, at)=>parseInt(value.slice(at * 2, at * 2 + 2), 16));
                    const data = bytes.subarray(0, length);
                    if ((data.reduce((total, byte)=>total + byte, 0) & 0xff) !== bytes[length])
                    {
                        host.setLastError?.(ERROR_INVALID_DATA);
                        return 0;
                    }
                    guest.setBytes(wholeAddress(buffer), data);
                    return 1;
                };
                return withLines(path, answer);
            },
        },

        /** A NULL structure removes the key, as a NULL string does. */
        WritePrivateProfileStructA: {
            sig: 'BOOL WritePrivateProfileStructA(LPCSTR lpszSection, LPCSTR lpszKey, '
                + 'LPVOID lpStruct, UINT uSizeStruct, LPCSTR szFile)',
            /** @param {number[]} args */
            handler: ([section, key, structure, size, file])=>{
                if (wholeAddress(structure) === 0)
                {
                    return put(pathOf(file), section, key, 0);
                }
                const value = structText(wholeAddress(structure), size >>> 0);
                return putText(pathOf(file), text(section, MAX_NAME), text(key, MAX_NAME), value);
            },
        },

        /** win.ini: a private profile whose name is fixed. */
        GetProfileStringA: {
            sig: 'DWORD GetProfileStringA(LPCSTR lpAppName, LPCSTR lpKeyName, LPCSTR lpDefault, '
                + 'LPSTR lpReturnedString, DWORD nSize)',
            /** @param {number[]} args */
            handler: ([section, key, fallback, buffer, size])=>profileString(WIN_INI,
                text(section, MAX_NAME), text(key, MAX_NAME), text(fallback, MAX_VALUE),
                buffer, size),
        },
        /** The A form in UTF-16, nSize and the answer counted in characters. */
        GetProfileStringW: {
            sig: 'DWORD GetProfileStringW(LPCWSTR lpAppName, LPCWSTR lpKeyName, '
                + 'LPCWSTR lpDefault, LPWSTR lpReturnedString, DWORD nSize)',
            /** @param {number[]} args */
            handler: ([section, key, fallback, buffer, size])=>profileString(WIN_INI,
                wideText(section, MAX_NAME), wideText(key, MAX_NAME),
                wideText(fallback, MAX_VALUE), buffer, size, true),
        },
        GetProfileIntA: {
            sig: 'UINT GetProfileIntA(LPCSTR lpAppName, LPCSTR lpKeyName, INT nDefault)',
            /** @param {number[]} args */
            handler: ([section, key, fallback])=>
                profileInt(WIN_INI, text(section, MAX_NAME), text(key, MAX_NAME), fallback),
        },
        GetProfileIntW: {
            sig: 'UINT GetProfileIntW(LPCWSTR lpAppName, LPCWSTR lpKeyName, INT nDefault)',
            /** @param {number[]} args */
            handler: ([section, key, fallback])=>
                profileInt(WIN_INI, wideText(section, MAX_NAME), wideText(key, MAX_NAME), fallback),
        },
        WriteProfileStringA: {
            sig: 'BOOL WriteProfileStringA(LPCSTR lpAppName, LPCSTR lpKeyName, LPCSTR lpString)',
            /** @param {number[]} args */
            handler: ([section, key, value])=>put(WIN_INI, section, key, value),
        },
        /**
         * DWORD GetProfileSectionA/W(LPCSTR lpAppName, LPSTR lpReturnedString,
         *     DWORD nSize) and BOOL WriteProfileSectionA/W(LPCSTR lpAppName,
         *     LPCSTR lpString): the private-profile section calls on win.ini,
         * the wide forms counting characters.
         */
        GetProfileSectionA: {
            sig: 'DWORD GetProfileSectionA(LPCSTR lpAppName, LPSTR lpReturnedString, DWORD nSize)',
            /** @param {number[]} args */
            handler: ([section, buffer, size])=>
                readSection(WIN_INI, text(section, MAX_NAME), buffer, size),
        },
        GetProfileSectionW: {
            sig: 'DWORD GetProfileSectionW(LPCSTR lpAppName, LPSTR lpReturnedString, DWORD nSize)',
            /** @param {number[]} args */
            handler: ([section, buffer, size])=>
                readSection(WIN_INI, wideText(section, MAX_NAME), buffer, size, true),
        },
        WriteProfileSectionA: {
            sig: 'BOOL WriteProfileSectionA(LPCSTR lpAppName, LPCSTR lpString)',
            /** @param {number[]} args */
            handler: ([section, list])=>
                writeSection(WIN_INI, text(section, MAX_NAME), entriesOf(list, false)),
        },
        WriteProfileSectionW: {
            sig: 'BOOL WriteProfileSectionW(LPCWSTR lpAppName, LPCWSTR lpString)',
            /** @param {number[]} args */
            handler: ([section, list])=>
                writeSection(WIN_INI, wideText(section, MAX_NAME), entriesOf(list, true)),
        },
        WriteProfileStringW: {
            sig: 'BOOL WriteProfileStringW(LPCWSTR lpAppName, LPCWSTR lpKeyName, LPCWSTR lpString)',
            /** @param {number[]} args */
            handler: ([section, key, value])=>putText(WIN_INI, wideText(section, MAX_NAME),
                wideText(key, MAX_NAME), wideText(value, MAX_VALUE)),
        },
    };
}
