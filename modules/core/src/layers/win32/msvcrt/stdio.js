/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { formatToString, guestAccess } from './format.js';
import { cdecl, twins, variadic } from './cdecl.js';
import { createScanStore, runScan } from './scan.js';
import { EBADF, EILSEQ, EINVAL, ERANGE } from './globals.js';
import { createDescriptors, LF, settle, SH_SECURE } from './io.js';
import {
    O_U16TEXT, O_U8TEXT, O_WTEXT, textOfUnits, unitsOf, unitsOfText,
} from './widetext.js';
import { decodeAnsi, encodeAnsi } from '../kernel32/locale.js';
import { sizeOf, wholeAddress } from '../common/pointers.js';
import { bytesOfUnits } from '../common/utf16.js';
import * as inGuestStreams from './inguest-streams.js';
import { COMPILED as STREAM_CODE } from './inguest-streams.calls.js';
import { guestEntry } from './guest-code.js';

/**
 * Buffered file streams: fopen and the calls that take what it hands out.
 *
 * A FILE is a real record in guest memory, laid out as msvcrt's `_iobuf`, so
 * that what a program compiled against still holds: `_fileno` is a macro that
 * reads `_file`, `feof` and `ferror` are macros that read `_flag`, and the
 * inline `getc` and `putc` count `_cnt` down before calling `_filbuf` and
 * `_flsbuf`. The record says it holds no buffered bytes, which sends every
 * such macro to the function it falls back to; those two set `_cnt` back to
 * zero past the macro's decrement, and every change to the flags is written
 * to `_flag` as it happens, so the macros see the end of the file too.
 *
 * A stream stands on a descriptor -- the number in `_file` -- whose position
 * is the stream's, so `ftell(f)` and `_lseek(_fileno(f), 0, SEEK_CUR)` agree.
 * Text mode is the descriptor's: CR LF reads as LF and a ^Z ends the data,
 * LF writes as CR LF. Writes go straight through to the volume, which is why
 * nothing here is ever left to flush.
 */

/**
 * msvcrt's `_iobuf` for a pointer of `size` bytes: `_ptr`, `_cnt`, `_base`,
 * `_flag`, `_file`, `_charbuf`, `_bufsiz`, `_tmpfname` -- eight dwords in a
 * 32-bit process, 48 bytes in a 64-bit one, where the three pointers widen
 * and `_cnt` is padded to the next. `_bufsiz` is the buffer a stream would
 * have, msvcrt's 4096 unless setvbuf named another: nothing is held in it
 * here, but a program sizes its own writes by it.
 *
 * @param {number} [size]  4 or 8
 */
export const fileLayout = (size = 4)=>({
    size: 3 * size + 16 + size,
    cnt: size,
    flag: 3 * size,
    file: 3 * size + 4,
    bufsiz: 3 * size + 12,
});
const DEFAULT_BUFFER = 4096;
/** An unbuffered stream's `_bufsiz`: the two bytes of its own `_charbuf`. */
const UNBUFFERED = 2;

/**
 * `_iob`: the runtime's own streams, stdin, stdout and stderr first, twenty
 * records in all. A program reaches the first three as `&_iob[n]`, the
 * address it imported plus a record's size per stream.
 */
const IOB_ENTRIES = 20;
const STANDARD_STREAMS = 3;

/** `_flag` bits, as the runtime sets them from the mode string. */
const IOREAD = 0x0001;
const IOWRT = 0x0002;
const IORW = 0x0080;
const IOEOF = 0x0010;
const IOERR = 0x0020;

const SEEK_SET = 0;
const SEEK_CUR = 1;
const SEEK_END = 2;
const EOF = -1;

/** A `wint_t` is sixteen bits, and this is the one no character read is. */
const WEOF = 0xffff;

const MAX_STRING = 1 << 20;
/** The most `gets` reads of a line, which it is told no size for. */
const MAX_LINE = 1 << 30;

/** `setvbuf`'s mode argument, at the values msvcrt gives them. */
const IOFBF = 0x0000;
const IOLBF = 0x0040;
const IONBF = 0x0004;

/**
 * The records of stdin, stdout and stderr, where `_iob` keeps them: nothing
 * before the runtime's image has placed `_iob`.
 *
 * @param {number} iob @param {number} [pointerSize]
 */
export const standardRecords = (iob, pointerSize = 4)=>(iob === 0 ? []
    : Array.from({ length: STANDARD_STREAMS },
        (_, index)=>iob + index * fileLayout(pointerSize).size));

/**
 * @typedef {Object} StdioHost
 * @property {import('../common/guest.js').Guest} guest  The process's memory: in a
 *           64-bit one a FILE is 48 bytes and a FILE * eight.
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => boolean} free
 * @property {any} files  The volume: open, read, write, close, stat.
 * @property {(handle: number, text: string) => void} [write]
 *           The console, for the standard streams.
 * @property {() => number} [iob]  Where `_iob` was placed, once it has been.
 * @property {(code: number) => void} [errno]  Where a failure says why.
 * @property {() => number} [errnoValue]  What errno holds, for fopen_s to answer.
 * @property {() => import('./format.js').PrintStyle} [printStyle]  How the
 *           floating-point conversions are written; msvcrt's, absent.
 * @property {import('./io.js').Descriptors} [descriptors]
 *           The runtime's descriptor table, shared with `_open` and the rest;
 *           absent, the streams keep one of their own.
 * @property {() => number} [fmode]  The runtime's `_fmode`, for that table.
 * @property {(list: number) => number[]} [varargs]
 *           The argument slots a `va_list` points at, for vprintf.
 * @property {import('./stream-rows.js').StreamRows} [rows]  The streams the guest reads by
 *           itself, the descriptors' own. Absent, each is the host's.
 * @property {(name: string, why: string) => void} [handed]  Told of each call of a stream's that
 *           the guest's code did not answer.
 * @property {(values: Record<string, number>) => void} [setRegisters]
 *           EDX, for an __int64 answer; without it `_ftelli64` is not exported.
 */

/**
 * @typedef {Object} Stream
 * @property {number} record   The FILE in guest memory.
 * @property {number} fd       The descriptor it stands on.
 * @property {number[]} pushback  What ungetc gave back, the next to read last.
 * @property {number} busy     How many calls of it are under way, one waiting for its bytes.
 * @property {string} why      Why the guest does not read it by itself, '' where it does.
 */

/** The fixed part of a tmpfile name, as the runtime spells it from its process. */
const TEMPORARY_STEM = '1c';

/** fopen's `ccs=` names, case aside, and the Unicode translation each opens in. */
const CCS = new Map([['unicode', O_WTEXT], ['utf-8', O_U8TEXT], ['utf-16le', O_U16TEXT]]);

/**
 * The mode string, read as the runtime reads it: the first letter says what,
 * `+` widens it, and `b` or `t` names the translation; neither leaves it to
 * the runtime's `_fmode`. `D` makes the file temporary, removed when the
 * stream closes. `x` after a `w` is C11's: the file must not be there; elsewhere it
 * is no mode. After a comma, `ccs=` names a Unicode translation --
 * UNICODE, UTF-8 or UTF-16LE -- which `b` overrides (Wine's msvcrt
 * test_fopen_s); anything else there makes it no mode at all.
 *
 * @param {string} mode
 * @returns {{ read: boolean, write: boolean, create: boolean, truncate: boolean,
 *            append: boolean, exclusive?: boolean, flags: number, text: boolean | null,
 *            temporary: boolean, sequential: boolean, unicode: number, share?: number } | null}
 */
function parseMode(mode){
    const comma = mode.indexOf(',');
    const named = comma < 0 ? null : /^ *ccs=([\w-]+) *$/i.exec(mode.slice(comma + 1));
    const ccs = named ? CCS.get(named[1].toLowerCase()) ?? 0 : 0;
    if (comma >= 0 && ccs === 0)
    {
        return null;
    }
    const rest = mode.slice(1, comma < 0 ? mode.length : comma);
    const plus = rest.includes('+');
    const text = /[bt]/.test(rest) ? rest.lastIndexOf('t') > rest.lastIndexOf('b') : null;
    const temporary = rest.includes('D');
    // 'S' asks for sequential access and 'R' for random; the first said wins.
    const sequential = /[SR]/.exec(rest)?.[0] === 'S';
    const unicode = text === false ? 0 : ccs;
    const exclusive = rest.includes('x');
    if (exclusive && mode[0] !== 'w')
    {
        return null;
    }
    switch (mode[0]){
        case 'r':
            return { read: true, write: plus, create: false, truncate: false, append: false,
                flags: plus ? IORW : IOREAD, text, temporary, sequential, unicode };
        case 'w':
            return { read: plus, write: true, create: true, truncate: true, append: false,
                exclusive, flags: plus ? IORW : IOWRT, text, temporary, sequential, unicode };
        case 'a':
            return { read: plus, write: true, create: true, truncate: false, append: true,
                flags: plus ? IORW : IOWRT, text, temporary, sequential, unicode };
        default:
            return null;
    }
}

/** Under which the streams' table carries what writes and scans text on one. */
export const STREAM_TEXT = Symbol('stream text');

/**
 * @param {StdioHost} host
 */
export function createStdioFunctions(host){
    const { guest } = host;
    const layout = fileLayout(guest.pointerSize);
    /** @type {Map<number, Stream>} */
    const streams = new Map();

    /** How many names tmpfile has tried. */
    let temporaryCount = 0;

    const descriptors = host.descriptors ?? createDescriptors({
        files: host.files, write: host.write, errno: host.errno, fmode: host.fmode,
        guest, heap: { allocate: host.allocate, free: host.free },
    });

    /** @param {number} pointer */
    const narrowAt = pointer=>guest.cstr(pointer, MAX_STRING);

    /** @param {number} pointer */
    const unitsAt = pointer=>guest.wstr(pointer, MAX_STRING);

    /**
     * What a narrow function and its wide twin part in: a character's bytes, a string's reader,
     * a character's, and the terminator written.
     *
     * @typedef {{ unit: 1 | 2, read: (pointer: number) => string, at: (address: number) => number,
     *     end: (address: number) => void }} Form
     * @type {{ ansi: Form, utf16: Form }}
     */
    const WIDTHS = {
        ansi: { unit: 1, read: narrowAt, at: guest.u8, end: at=>guest.set8(at, 0) },
        utf16: { unit: 2, read: unitsAt, at: guest.u16, end: at=>guest.set16(at, 0) },
    };

    /** @param {number} code */
    const fail = code=>{
        host.errno?.(code);
    };

    /**
     * Which of `_iob`'s standard three a record is, or -1.
     *
     * @param {number} pointer
     */
    const standardIndex = pointer=>{
        const base = host.iob?.() ?? 0;
        const offset = wholeAddress(pointer) - base;
        return base === 0 || offset < 0 || offset % layout.size !== 0
            || offset / layout.size >= STANDARD_STREAMS ? -1 : offset / layout.size;
    };

    /**
     * The stream a record is. One of `_iob`'s first three is a standard
     * stream the first time it is used: nothing opens them, and the program's
     * `stdout` is only ever the address of a record in the runtime's image.
     *
     * @param {number} pointer
     * @returns {Stream | null}
     */
    const streamOf = pointer=>{
        const known = streams.get(wholeAddress(pointer));
        if (known)
        {
            descriptors.take(known.fd);
            return known;
        }
        const index = standardIndex(pointer);
        if (index < 0)
        {
            return null;
        }
        /** @type {Stream} */
        const stream = { record: wholeAddress(pointer), fd: index, pushback: [], busy: 0, why: '' };
        setFlags(stream, index === 0 ? IOREAD : IOWRT);
        streams.set(stream.record, stream);
        return stream;
    };

    /**
     * stdin, stdout or stderr by its index in `_iob`, or null before the
     * runtime's image has placed it.
     *
     * @param {number} index
     */
    const standardStream = index=>{
        const base = host.iob?.() ?? 0;
        return base === 0 ? null : streamOf(base + index * layout.size);
    };

    /**
     * The stream, or null -- a null pointer being the one case a call is
     * documented to report, as EINVAL.
     *
     * @param {number} pointer
     */
    const argument = pointer=>{
        const stream = streamOf(pointer);
        if (!stream && wholeAddress(pointer) === 0)
        {
            fail(EINVAL);
        }
        return stream;
    };

    /** What `_flag` holds, which the guest's own code clears the end of the file in.
     * @param {Stream} stream */
    const flagsOf = stream=>guest.u32(stream.record + layout.flag);
    /** @param {Stream} stream @param {number} flags */
    const setFlags = (stream, flags)=>guest.set32(stream.record + layout.flag, flags);

    /** @param {Stream} stream @param {number} bit */
    const raise = (stream, bit)=>setFlags(stream, flagsOf(stream) | bit);

    /** @param {Stream} stream */
    const readable = stream=>(flagsOf(stream) & (IOREAD | IORW)) !== 0;

    /** @param {Stream} stream */
    const writable = stream=>(flagsOf(stream) & (IOWRT | IORW)) !== 0;

    /** @param {Stream} stream */
    const descriptorOf = stream=>descriptors.get(stream.fd);

    /**
     * Points a stream at a descriptor: what `_fileno` and the macros read
     * from the record, and no bytes held, so the macros call back in.
     *
     * @param {Stream} stream @param {number} fd @param {number} flags
     */
    const standOn = (stream, fd, flags)=>{
        stream.fd = fd;
        stream.pushback.length = 0;
        guest.set32(stream.record + layout.file, fd);
        guest.set32(stream.record + layout.cnt, 0);
        setFlags(stream, flags);
    };

    /**
     * A new record for a stream on a descriptor, the program's to pass back
     * until fclose frees it; 0 when the heap has no room.
     *
     * @param {number} fd @param {number} flags
     */
    const attach = (fd, flags)=>{
        const record = host.allocate(layout.size);
        if (record === 0)
        {
            return 0;
        }
        guest.fill(record, 0, layout.size);
        const stream = { record, fd, pushback: [], busy: 0, why: '' };
        standOn(stream, fd, flags);
        guest.set32(record + layout.bufsiz, DEFAULT_BUFFER);
        streams.set(record, stream);
        return record;
    };

    /**
     * Ends a stream whose descriptor is already closed. Its record is freed,
     * unless it is one of the standard three, which are the runtime's: one
     * that freopen moved to a file goes back on the console it started on.
     *
     * @param {Stream} stream
     */
    const forget = stream=>{
        const index = standardIndex(stream.record);
        if (index < 0)
        {
            streams.delete(stream.record);
            // What feof and ferror read of a stream that is closed.
            setFlags(stream, 0);
            host.free(stream.record);
        }
        else if (stream.fd !== index)
        {
            standOn(stream, index, index === 0 ? IOREAD : IOWRT);
        }
    };

    /**
     * fclose's body: the descriptor closes -- the console's stays open, as it
     * always does -- and the stream ends.
     *
     * @param {Stream} stream @returns {boolean} whether the descriptor closed
     */
    const release = stream=>{
        const closed = descriptors.close(stream.fd);
        forget(stream);
        return closed;
    };

    /**
     * Where the program is in the stream: the descriptor's position, less
     * what ungetc gave back and the program has not read again.
     *
     * @param {Stream} stream
     */
    const tellOf = stream=>
        Math.max(0, (descriptorOf(stream)?.position ?? 0) - stream.pushback.length);

    /**
     * Moves a stream to a place in its file. The end-of-file condition
     * clears, which a program that rewinds to read again depends on, and
     * what ungetc gave back is forgotten. False for the console, which does
     * not seek, and with EINVAL for a place before the start.
     *
     * @param {Stream} stream @param {number} position
     */
    const reposition = (stream, position)=>{
        const descriptor = descriptorOf(stream);
        if (!descriptor || descriptor.node === null)
        {
            return false;
        }
        if (position < 0)
        {
            fail(EINVAL);
            return false;
        }
        descriptors.seek(descriptor, position);
        stream.pushback.length = 0;
        setFlags(stream, flagsOf(stream) & ~IOEOF);
        return true;
    };

    /**
     * Whether a stream's descriptor is in a Unicode translation, which the
     * narrow character calls do not read or write -- "fputc doesn't
     * currently support output into a UNICODE stream", and the runtime
     * asserts on a narrow print into one; here it is an error on the stream
     * and EINVAL. Such a stream is for the wide calls, and for fread and
     * fwrite, whose bytes in a Unicode translation are UTF-16.
     *
     * @param {Stream} stream
     */
    const narrowRefused = stream=>{
        if ((descriptorOf(stream)?.unicode ?? 0) === 0)
        {
            return false;
        }
        raise(stream, IOERR);
        fail(EINVAL);
        return true;
    };

    /** Whether bytes end in a line feed, of one byte or UTF-16's two. @param {number[]} bytes @param {1 | 2} width */
    const endsLine = (bytes, width)=>bytes.length > 0 && bytes.length % width === 0
        && bytes[bytes.length - width] === LF && bytes[bytes.length - 1] === (width === 1 ? LF : 0);

    /**
     * What ungetc gave back, taken again: up to `limit` bytes, or to a line feed.
     *
     * @param {Stream} stream @param {number} limit @param {boolean} line @param {1 | 2} width
     */
    const pushedBack = (stream, limit, line, width)=>{
        /** @type {number[]} */
        const head = [];
        while (stream.pushback.length > 0 && head.length < limit)
        {
            head.push(/** @type {number} */ (stream.pushback.pop()));
            if (line && endsLine(head, width))
            {
                break;
            }
        }
        return head;
    };

    /**
     * Up to `limit` bytes as the program reads them: what ungetc gave back
     * first, then the file, stopping after a line feed when `line` says so --
     * with `width` 2, after the two bytes of an LF in UTF-16.
     *
     * @param {Stream} stream @param {number} limit @param {boolean} line
     * @param {1 | 2} [width]
     * @returns {Uint8Array | Promise<Uint8Array>}
     */
    const take = (stream, limit, line, width = 1)=>{
        const head = pushedBack(stream, limit, line, width);
        const descriptor = descriptorOf(stream);
        if (head.length === limit || !descriptor || (line && endsLine(head, width)))
        {
            return Uint8Array.from(head);
        }
        return settle(descriptors.pull(descriptor, limit - head.length, line, width === 2), rest=>{
            if (head.length === 0)
            {
                return rest;
            }
            const joined = new Uint8Array(head.length + rest.length);
            joined.set(head);
            joined.set(rest, head.length);
            return joined;
        });
    };

    /**
     * take handed to `put` where it is read rather than answered, for a call
     * whose limit is the program's to choose: how many bytes there were.
     *
     * @param {Stream} stream @param {number} limit @param {boolean} line @param {1 | 2} width
     * @param {(bytes: Uint8Array, at: number) => void} put
     * @returns {number | Promise<number>}
     */
    const takeInto = (stream, limit, line, width, put)=>{
        const descriptor = descriptorOf(stream);
        const how = { line, units: width === 2 };
        if (stream.pushback.length === 0)
        {
            return descriptor ? descriptors.pullInto(descriptor, limit, put, how) : 0;
        }
        const head = pushedBack(stream, limit, line, width);
        const given = head.length;
        if (given > 0)
        {
            put(Uint8Array.from(head), 0);
        }
        return given === limit || !descriptor || (line && endsLine(head, width)) ? given
            : settle(descriptors.pullInto(descriptor, limit - given,
                (bytes, at)=>put(bytes, given + at), how), count=>given + count);
    };

    /**
     * fscanf's body: the stream read a line at a time until the scan has what
     * it needs -- it stopped short of the end of what was read, or the file
     * ended -- the stores made from the scan of all of it, and what the scan
     * did not consume given back, as ungetc gives bytes back, for the next
     * read. A scan that needed more is run again over more, and only the last
     * run's stores are made.
     *
     * @param {Stream} stream @param {string} format @param {(index: number) => number} pointerAt
     * @param {{ wide?: boolean, secure?: boolean, tooLong?: () => void }} [how]
     * @returns {number | Promise<number>}
     */
    const scanStream = (stream, format, pointerAt, how = {})=>{
        const store = createScanStore(host);
        const width = how.wide ? widthOf(stream) : 1;
        const decode = (/** @type {Uint8Array} */ bytes)=>(width === 2 ? textOfUnits(unitsOf(bytes))
            : decodeAnsi(bytes));
        let text = '';
        let ended = false;
        /** @returns {number | Promise<number>} */
        const attempt = ()=>{
            for (;;)
            {
                /** @type {(() => void)[]} */
                const stores = [];
                const deferred = {
                    /** @param {[number, bigint, number]} args */
                    integer: (...args)=>void stores.push(()=>store.integer(...args)),
                    /** @param {[number, number, number]} args */
                    real: (...args)=>void stores.push(()=>store.real(...args)),
                    /** @param {[number, string, boolean, boolean]} args */
                    text: (...args)=>void stores.push(()=>store.text(...args)),
                };
                const progress = { consumed: 0, starved: false };
                let taken = 0;
                const assigned = runScan(text, format, ()=>pointerAt(taken++), deferred,
                    { ...how, progress, pointerBytes: guest.pointerSize });
                if (!progress.starved || ended)
                {
                    // The scan read up to the end of the file -- a trailing
                    // space in the format looks past the last line feed --
                    // and the read that came back empty marks the stream, as
                    // fgetc's does, so a loop on the feof macro ends.
                    if (ended)
                    {
                        raise(stream, IOEOF);
                    }
                    stores.forEach(apply=>apply());
                    const unread = text.slice(progress.consumed);
                    const left = width === 2 ? bytesOfUnits(unitsOfText(unread))
                        : encodeAnsi(unread);
                    for (let i = left.length - 1; i >= 0; i--)
                    {
                        stream.pushback.push(left[i]);
                    }
                    return assigned;
                }
                const more = take(stream, 4096, true, width);
                if (typeof (/** @type {any} */ (more)).then === 'function')
                {
                    return /** @type {Promise<Uint8Array>} */ (more).then(bytes=>{
                        ended = bytes.length === 0;
                        text += decode(bytes);
                        return attempt();
                    });
                }
                const bytes = /** @type {Uint8Array} */ (more);
                ended = bytes.length === 0;
                text += decode(bytes);
            }
        };
        return attempt();
    };

    /** What a stream whose descriptor was closed under it stores: none, EBADF. */
    const closedUnder = ()=>{
        fail(EBADF);
        return 0;
    };

    /**
     * Writes the caller's bytes and answers with how many were stored; a
     * short write is an error the stream keeps.
     *
     * @param {Stream} stream @param {Uint8Array} bytes
     */
    const emit = (stream, bytes)=>{
        const descriptor = descriptorOf(stream);
        const stored = descriptor ? descriptors.put(descriptor, bytes) : closedUnder();
        if (stored < bytes.length)
        {
            raise(stream, IOERR);
        }
        return stored;
    };

    /**
     * A write to a stream not open for writing: an error on the stream, and
     * EBADF, the descriptor refusing it.
     *
     * @param {Stream} stream
     */
    const refuseWrite = stream=>{
        raise(stream, IOERR);
        fail(EBADF);
    };

    /**
     * The byte `fgetc` answers with, or EOF, the end of the file marking the
     * stream so `feof` sees it.
     *
     * @param {Stream} stream
     * @returns {number | Promise<number>}
     */
    const nextByte = stream=>{
        if (narrowRefused(stream))
        {
            return EOF;
        }
        if (!readable(stream))
        {
            raise(stream, IOERR);
            return EOF;
        }
        return settle(take(stream, 1, false), bytes=>{
            if (bytes.length === 0)
            {
                raise(stream, IOEOF);
                return EOF;
            }
            return bytes[0];
        });
    };

    /**
     * fprintf's body: the count of characters formatted; a negative one on a
     * stream not open for writing, or when not all of them were stored.
     *
     * @param {Stream} stream @param {() => string} textOf
     */
    const printText = (stream, textOf)=>{
        if (narrowRefused(stream))
        {
            return EOF;
        }
        if (!writable(stream))
        {
            refuseWrite(stream);
            return EOF;
        }
        const text = textOf();
        return emit(stream, encodeAnsi(text)) === text.length ? text.length : EOF;
    };

    /** A format's text, made when it is asked for. @param {number} format @param {number[]} values */
    const formatted = (format, values)=>()=>formatToString(narrowAt(format), values, narrowAt,
        { readWideString: unitsAt, cLocale: true, decodeBytes: decodeAnsi,
            style: host.printStyle?.(),
            ...guestAccess(guest) });

    /** @param {Stream} stream @param {number} format @param {number[]} values */
    const printTo = (stream, format, values)=>{
        if (wholeAddress(format) === 0)
        {
            fail(EINVAL);
            return -1;
        }
        return printText(stream, formatted(format, values));
    };

    /**
     * fopen's body, for a name and a mode already read: the new record, or
     * NULL -- with EINVAL for an empty name or a mode that is not one, and the
     * descriptor saying why a name could not be opened.
     *
     * @param {string} name @param {string | null} mode
     * @param {number} [share]  What others may do with the file meanwhile, all where not said.
     * @returns {number | Promise<number>}
     */
    const openStream = (name, mode, share)=>{
        const parsed = mode === null ? null : parseMode(mode);
        if (!parsed || name === '')
        {
            fail(EINVAL);
            return 0;
        }
        // The mode's own record, made for this open.
        parsed.share = share;
        return settle(descriptors.open(name, parsed), fd=>{
            // What is asked for and not there is most of a game's, and another's to answer.
            host.handed?.('fopen', fd < 0 ? 'not opened' : 'opened');
            if (fd < 0)
            {
                return 0;
            }
            const record = attach(fd, parsed.flags);
            if (record === 0)
            {
                descriptors.close(fd);
            }
            lend(/** @type {Stream} */ (streams.get(record)));
            return record;
        });
    };

    const getcharOf = cdecl('int getchar(void)', ()=>{
        const stream = standardStream(0);
        return stream ? nextByte(stream) : EOF;
    });

    const putcharOf = cdecl('int putchar(int c)', ([c])=>{
        const stream = standardStream(1);
        return stream ? putChar(stream, c) : EOF;
    });

    const getwcharOf = cdecl('wint_t getwchar(void)', ()=>{
        const stream = standardStream(0);
        return stream ? nextUnit(stream) : WEOF;
    });

    const putwcharOf = cdecl('wint_t putwchar(wchar_t c)', ([c])=>{
        const stream = standardStream(1);
        return stream && putUnits(stream, [c & 0xffff]) === 1 ? c & 0xffff : WEOF;
    });

    /** Whether a stream was there to clear. @param {number} pointer */
    const clearMarks = pointer=>{
        const stream = argument(pointer);
        if (!stream)
        {
            return false;
        }
        setFlags(stream, flagsOf(stream) & ~(IOEOF | IOERR));
        const descriptor = descriptorOf(stream);
        if (descriptor)
        {
            descriptor.ended = false;
        }
        return true;
    };

    /** The streams tmpfile made. @type {Set<Stream>} */
    const temporaries = new Set();
    const temporaryStream = ()=>{
        const next = ()=>`\\t${TEMPORARY_STEM}.${(temporaryCount++).toString(32)}`;
        let name = next();
        while (host.files.stat(name)?.exists === true)
        {
            name = next();
        }
        return settle(openStream(name, 'w+bD'), record=>{
            const stream = streams.get(record);
            if (stream)
            {
                temporaries.add(stream);
            }
            return record;
        });
    };

    /**
     * fopen_s's body: the stream written through `out`, and 0 or the code
     * errno was given.
     *
     * @param {number} out @param {number} path @param {number} mode
     * @param {(address: number) => string} read
     */
    const openInto = (out, path, mode, read)=>{
        if (wholeAddress(out) === 0 || wholeAddress(path) === 0 || wholeAddress(mode) === 0)
        {
            fail(EINVAL);
            return EINVAL;
        }
        return streamInto(out, openStream(read(path), read(mode), SH_SECURE));
    };

    /** A stream written through `out`, 0 or the code. @param {number} out @param {any} opened */
    const streamInto = (out, opened)=>settle(opened, record=>{
        guest.setPtr(out, record);
        return record === 0 ? host.errnoValue?.() || EINVAL : 0;
    });

    /**
     * @param {Form} form @param {number} path @param {number} mode @param {number} pointer
     * @returns {number | Promise<number>}
     */
    const reopen = (form, path, mode, pointer)=>{
        const stream = argument(pointer);
        const parsed = wholeAddress(mode) === 0 ? null : parseMode(form.read(mode));
        const text = wholeAddress(path) === 0 ? '' : form.read(path);
        if (stream && (!parsed || text === ''))
        {
            fail(EINVAL);
        }
        if (!stream || !parsed || text === '')
        {
            return 0;
        }
        descriptors.close(stream.fd);
        return openInPlace(stream, text, parsed);
    };

    /**
     * @param {Stream} stream  Its file closed.
     * @param {string} text @param {NonNullable<ReturnType<typeof parseMode>>} parsed
     */
    const openInPlace = (stream, text, parsed)=>settle(descriptors.open(text, parsed),
        /** @param {number} fd */ fd=>{
            if (fd < 0)
            {
                forget(stream);
                return 0;
            }
            // A standard stream keeps its number, as on Windows, where
            // the close freed it and the open took the lowest free.
            const index = standardIndex(stream.record);
            const kept = index < 0 ? fd : descriptors.duplicate(fd, index);
            if (kept !== fd)
            {
                descriptors.close(fd);
            }
            standOn(stream, kept, parsed.flags);
            return stream.record;
        });

    /**
     * How many bytes of the stream a wide call takes to a character: the
     * two of a UTF-16 unit in a Unicode translation, where the descriptor
     * deals in them, and in binary mode, where they are what the file holds;
     * one in text mode, where a character is a multibyte one and the C
     * locale, this runtime's only locale, makes it a byte to U+00FF.
     *
     * @param {Stream} stream @returns {1 | 2}
     */
    const widthOf = stream=>{
        const descriptor = descriptorOf(stream);
        return descriptor && (descriptor.unicode !== 0 || !descriptor.text) ? 2 : 1;
    };

    /**
     * Characters read from a stream to a line feed, it with them, or to `limit`: how many. A
     * Unicode stream's bytes are UTF-16 already, an ANSI one's widen for a wide call.
     *
     * @param {Stream} stream @param {number} to @param {number} limit @param {Form} form
     */
    const lineInto = (stream, to, limit, { unit, at: unitAt })=>{
        const width = unit === 1 ? 1 : widthOf(stream);
        return settle(takeInto(stream, limit * width, true, width, unit === width
            ? (bytes, at)=>guest.setBytes(to + at, bytes)
            : (bytes, at)=>guest.setBytes(to + at * 2, bytesOfUnits(bytes))), took=>{
            const read = width === 2 ? took >> 1 : took;
            if (read < limit && (read === 0 || unitAt(to + (read - 1) * unit) !== LF))
            {
                raise(stream, IOEOF);
            }
            return read;
        });
    };

    /** fgets' line and its terminator, 0 at the end of the file.
     * @param {Stream} stream @param {number} to @param {number} limit @param {Form} form */
    const lineEnded = (stream, to, limit, form)=>settle(lineInto(stream, to, limit, form),
        /** @param {number} read */ read=>{
            if (read === 0 && limit > 0)
            {
                return 0;
            }
            form.end(to + read * form.unit);
            return to;
        });

    /**
     * A line of stdin without its line feed into `room` characters.
     *
     * @param {Form} form @param {number} buffer @param {number} room
     * @returns {number | Promise<number>}
     */
    const inputLine = (form, buffer, room)=>{
        const stream = standardStream(0);
        const to = wholeAddress(buffer);
        if (!stream || to === 0 || room === 0)
        {
            fail(EINVAL);
            return 0;
        }
        return lineTaken(stream, to, room, form);
    };

    /** @param {Stream} stream @param {number} to @param {number} room @param {Form} form */
    const lineTaken = (stream, to, room, form)=>settle(lineInto(stream, to, room, form),
        /** @param {number} read */ read=>{
            const ended = read > 0 && form.at(to + (read - 1) * form.unit) === LF;
            const fits = ended || read < room;
            form.end(fits ? to + (ended ? read - 1 : read) * form.unit : to);
            if (!fits)
            {
                fail(ERANGE);
            }
            return fits && read > 0 ? to : 0;
        });

    /**
     * The character `fgetwc` answers with, or WEOF, the end of the file
     * marking the stream so `feof` sees it.
     *
     * @param {Stream} stream
     * @returns {number | Promise<number>}
     */
    const nextUnit = stream=>{
        if (!readable(stream))
        {
            raise(stream, IOERR);
            return WEOF;
        }
        const width = widthOf(stream);
        return settle(take(stream, width, false, width), bytes=>{
            if (bytes.length < width)
            {
                raise(stream, IOEOF);
                return WEOF;
            }
            return width === 2 ? bytes[0] | bytes[1] << 8 : bytes[0];
        });
    };

    /**
     * Writes UTF-16 units as the stream takes them (see `widthOf`) and
     * answers with how many went, or -1: for a stream not open for writing,
     * a short write, and a character text mode has no byte for, which is
     * EILSEQ with what came before it written.
     *
     * @param {Stream} stream @param {number[]} units
     */
    const putUnits = (stream, units)=>{
        if (!writable(stream))
        {
            refuseWrite(stream);
            return -1;
        }
        if (widthOf(stream) === 2)
        {
            return emit(stream, bytesOfUnits(units)) === units.length * 2 ? units.length : -1;
        }
        const unfit = units.findIndex(unit=>unit > 0xff);
        const bytes = Uint8Array.from(unfit < 0 ? units : units.slice(0, unfit));
        if (bytes.length > 0 && emit(stream, bytes) !== bytes.length)
        {
            return -1;
        }
        if (unfit >= 0)
        {
            fail(EILSEQ);
            return -1;
        }
        return units.length;
    };

    /** @param {Stream} stream @param {string} text */
    const printUnits = (stream, text)=>(putUnits(stream, unitsOfText(text)) < 0 ? -1
        : text.length);

    /**
     * fwprintf's body: the count of wide characters written, or -1.
     *
     * @param {Stream} stream @param {number} format @param {number[]} values
     */
    const printWide = (stream, format, values)=>{
        if (wholeAddress(format) === 0)
        {
            fail(EINVAL);
            return -1;
        }
        return printUnits(stream, formatToString(unitsAt(format), values, narrowAt,
            { readWideString: unitsAt, wide: true, style: host.printStyle?.(),
                ...guestAccess(guest) }));
    };

    /** @param {Stream} stream @param {number} c */
    const putChar = (stream, c)=>{
        if (narrowRefused(stream))
        {
            return EOF;
        }
        if (!writable(stream))
        {
            refuseWrite(stream);
            return EOF;
        }
        return emit(stream, Uint8Array.of(c & 0xff)) === 1 ? c & 0xff : EOF;
    };

    /** The guest may read a stream by itself from here on. @param {Stream} stream */
    const lend = stream=>{
        stream.why = stream.busy > 0 ? 'a call is under way' : descriptors.lend(stream);
    };
    /** @param {Stream} stream */
    const ended = stream=>{
        stream.busy--;
        // One closed meanwhile is nobody's.
        streams.get(stream.record) === stream && lend(stream);
    };
    /** cold: a read that waits for its bytes. @param {Stream} stream @param {Promise<any>} answer */
    const waited = (stream, answer)=>answer.finally(()=>ended(stream));
    /** cold: a scan makes a list of stores as it is. @param {Stream} stream
     * @param {number | Promise<number>} scanned */
    const lentAfter = (stream, scanned)=>settle(scanned, assigned=>{ // cold: as it says
        lend(stream);
        return assigned;
    });
    /**
     * A function of a stream that reads it or moves it, the stream the guest's after it.
     *
     * @template {{ handler: (args: number[]) => any }} S
     * @param {string} name @param {S} spec @param {number} [index]  the stream's place among the
     *     arguments @returns {S}
     */
    // cold: once a process.
    const lending = (name, spec, index = 0)=>({ ...spec,
        handler: (/** @type {number[]} */ args)=>{
            const stream = streams.get(wholeAddress(args[index]));
            if (!stream)
            {
                return spec.handler(args);
            }
            host.handed?.(name, stream.why || (name === 'fread'
                ? descriptors.whyPast(stream, sizeOf(args[1]) * sizeOf(args[2]))
                : 'past the window'));
            stream.busy++;
            let answer;
            try
            {
                answer = spec.handler(args);
            }
            catch (e){
                // A fault of the program's, in its buffer.
                ended(stream);
                throw e;
            }
            if (typeof answer?.then !== 'function')
            {
                ended(stream);
                return answer;
            }
            return waited(stream, answer);
        } });
    /**
     * A function with code in the guest (`inguest-streams.js`), which hands the rest over to it.
     *
     * @template {{ sig?: string, handler: (args: number[]) => any }} S
     * @param {keyof typeof STREAM_CODE & keyof typeof inGuestStreams} name @param {S} spec
     * @param {() => Record<string, number>} [tables]  where it goes by the rows
     * @returns {any}
     */
    // cold: once a process.
    const inGuest = (name, spec, tables)=>guestEntry(/** @type {any} */ (inGuestStreams[name]),
        STREAM_CODE[name], host, { sig: spec.sig, handler: spec.handler, tables });
    const rowsFor = ()=>({ STREAM_ROWS: host.rows?.table() ?? 0 }); // cold: as a library is placed
    /** @param {Parameters<typeof inGuest>[0]} name @param {any} spec @param {number} [index] */
    const readInGuest = (name, spec, index = 0)=>inGuest(name,
        lending(name, spec, index), rowsFor);

    /** fgetc and getc. */
    const fgetc = readInGuest('fgetc', cdecl('int fgetc(FILE *stream)', ([pointer])=>{
        const stream = argument(pointer);
        return stream ? nextByte(stream) : EOF;
    }));

    /** fputc and putc. */
    const fputc = cdecl('int fputc(int c, FILE *stream)', ([c, pointer])=>{
        const stream = argument(pointer);
        return stream ? putChar(stream, c) : EOF;
    });

    /** fgetwc and getwc. */
    const fgetwc = cdecl('wint_t fgetwc(FILE *stream)', ([pointer])=>{
        const stream = argument(pointer);
        return stream ? nextUnit(stream) : WEOF;
    });

    /** fputwc and putwc. */
    const fputwc = cdecl('wint_t fputwc(wchar_t c, FILE *stream)', ([c, pointer])=>{
        const stream = argument(pointer);
        return stream && putUnits(stream, [c & 0xffff]) === 1 ? c & 0xffff : WEOF;
    });

    /**
     * fseek's body, its offset whole: zero on success.
     *
     * @param {number} pointer @param {number} offset @param {number} origin
     */
    const seek = (pointer, offset, origin)=>{
        const stream = argument(pointer);
        const descriptor = stream ? descriptorOf(stream) : null;
        if (!stream || !descriptor || descriptor.node === null)
        {
            return -1;
        }
        const base = origin === SEEK_SET ? 0
            : origin === SEEK_CUR ? tellOf(stream)
                : origin === SEEK_END ? descriptors.size(descriptor) : -1;
        if (base < 0)
        {
            fail(EINVAL);
            return -1;
        }
        return reposition(stream, base + offset) ? 0 : -1;
    };

    /**
     * A line, its line feed kept, of at most `count - 1` characters, and the terminator;
     * NULL when the stream was already at its end. In binary mode a wide CR LF is two
     * characters, in the others one LF (Wine's msvcrt test_fgetwc).
     */
    const lines = twins(WIDTHS, {
        'fgets fgetws': { sig: 'TCHAR *NAME(TCHAR *buffer, int count, FILE *stream)',
            handler: (form, [buffer, count, pointer])=>{
                const stream = argument(pointer);
                if (stream && (wholeAddress(buffer) === 0 || (count | 0) <= 0))
                {
                    fail(EINVAL);
                }
                if (!stream || wholeAddress(buffer) === 0 || (count | 0) <= 0
                || form.unit === 1 && narrowRefused(stream))
                {
                    return 0;
                }
                if (!readable(stream))
                {
                    raise(stream, IOERR);
                    return 0;
                }
                return lineEnded(stream, wholeAddress(buffer), (count | 0) - 1, form);
            } },
    });

    /**
     * `_fdopen`'s stream on a descriptor already open, reading and writing
     * from where it stands; fclose closes the two together. The mode says
     * what the stream may do, and the translation stays the descriptor's. A
     * mode that is not one is EINVAL, checked before the number, which is
     * EBADF when it is not open.
     *
     * @param {number} fd @param {string | null} mode
     */
    const openOn = (fd, mode)=>{
        const parsed = mode === null ? null : parseMode(mode);
        if (!parsed)
        {
            fail(EINVAL);
            return 0;
        }
        if (!descriptors.get(fd | 0))
        {
            fail(EBADF);
            return 0;
        }
        return attach(fd | 0, parsed.flags);
    };

    return {
        // What the other forms of printf and scanf (`text-forms.js`) reach a stream by.
        [STREAM_TEXT]: {
            /**
             * @param {number | null} file @param {import('../common/text.js').Text} characters
             * @param {() => string} text
             */
            write: (file, { wide }, text)=>{
                const stream = file === null ? standardStream(1) : argument(file);
                return !stream ? EOF : wide ? printUnits(stream, text()) : printText(stream, text);
            },
            /**
             * @param {number | null} file @param {string} format
             * @param {(index: number) => number} pointerAt
             * @param {{ wide: boolean, secure: boolean, tooLong: () => void }} how
             */
            scan: (file, format, pointerAt, how)=>{
                const stream = file === null ? standardStream(0) : argument(file);
                return !stream || (!how.wide && narrowRefused(stream)) ? EOF
                    : lentAfter(stream, scanStream(stream, format, pointerAt, how));
            },
        },

        /**
         * FILE _iob[20]
         *
         * Data, not code: the records themselves, at the address a program
         * imported. The first three are the standard streams, each saying
         * which it is in `_file` as `_fileno` reads it.
         */
        _iob: {
            data: ()=>{
                const bytes = new Uint8Array(IOB_ENTRIES * layout.size);
                const view = new DataView(bytes.buffer);
                for (let index = 0; index < STANDARD_STREAMS; index++)
                {
                    view.setUint32(index * layout.size + layout.flag,
                        index === 0 ? IOREAD : IOWRT, true);
                    view.setUint32(index * layout.size + layout.file, index, true);
                }
                return bytes;
            },
        },

        /** The same array, for a runtime that asks by call. */
        __iob_func: cdecl('FILE *__iob_func(void)', ()=>host.iob?.() ?? 0),

        __p__iob: cdecl('FILE *__p__iob(void)', ()=>host.iob?.() ?? 0),

        /**
         * NULL when the volume has no such file, or the mode is not one; the
         * record is the program's to pass back until fclose frees it. A null
         * or empty name and a mode that is not one are EINVAL; the descriptor
         * says why a name could not be opened.
         */
        fopen: cdecl(
            'FILE *fopen(const char *filename, const char *mode)',
            ([path, mode])=>openStream(
                wholeAddress(path) === 0 ? '' : narrowAt(path),
                wholeAddress(mode) === 0 ? null : narrowAt(mode))),

        /**
         * fopen answering why: 0 and the stream in `*file`, or errno's code
         * and null there. No `file`, name or mode is EINVAL.
         */
        fopen_s: cdecl(
            'errno_t fopen_s(FILE **file, const char *filename, const char *mode)',
            ([out, path, mode])=>openInto(out, path, mode, narrowAt)),

        _wfopen_s: cdecl(
            'errno_t _wfopen_s(FILE **file, const wchar_t *filename, const wchar_t *mode)',
            ([out, path, mode])=>openInto(out, path, mode,
                unitsAt)),

        /** Fopen, wide. */
        _wfopen: cdecl(
            'FILE *_wfopen(const wchar_t *filename, const wchar_t *mode)',
            ([path, mode])=>openStream(
                wholeAddress(path) === 0 ? '' : unitsAt(path),
                wholeAddress(mode) === 0 ? null : unitsAt(mode))),

        /** fopen with what others may do with the file meanwhile. */
        _fsopen: cdecl(
            'FILE *_fsopen(const char *filename, const char *mode, int shflag)',
            ([path, mode, share])=>openStream(
                wholeAddress(path) === 0 ? '' : narrowAt(path),
                wholeAddress(mode) === 0 ? null : narrowAt(mode), share)),

        /**
         * A file no other has the name of, in the root of the current drive
         * as msvcrt.dll puts it, opened for update in binary ("w+b") and
         * removed when the stream closes or the process ends. NULL when it
         * cannot be made.
         */
        tmpfile: cdecl('FILE *tmpfile(void)', temporaryStream),
        tmpfile_s: cdecl('errno_t tmpfile_s(FILE **file)', ([out])=>{
            if (wholeAddress(out) === 0)
            {
                fail(EINVAL);
                return EINVAL;
            }
            return streamInto(out, temporaryStream());
        }),
        /** Closes the streams tmpfile made and the program did not, their files removed: how many. */
        _rmtmp: cdecl('int _rmtmp(void)', ()=>{
            const open = [...temporaries].filter(stream=>streams.get(stream.record) === stream);
            open.forEach(release);
            temporaries.clear();
            return open.length;
        }, -1),

        _wfsopen: cdecl(
            'FILE *_wfsopen(const wchar_t *filename, const wchar_t *mode, int shflag)',
            ([path, mode, share])=>openStream(
                wholeAddress(path) === 0 ? '' : unitsAt(path),
                wholeAddress(mode) === 0 ? null : unitsAt(mode), share)),

        ...twins(WIDTHS, {
            /**
             * Closes the stream's file and opens the one named in the same record. When the new
             * one cannot be opened the old one is closed all the same, the stream with it: NULL
             * (Wine's msvcrt test_freopen). No name, stream or mode is EINVAL, and closes nothing.
             */
            'freopen _wfreopen': { sig: 'FILE *NAME(const TCHAR *path, const TCHAR *mode, '
                + 'FILE *stream)',
            handler: (form, [path, mode, pointer])=>reopen(form, path, mode, pointer) },
            'freopen_s _wfreopen_s': { sig: 'errno_t NAME(FILE **file, const TCHAR *path, '
                + 'const TCHAR *mode, FILE *stream)',
            handler: (form, [out, path, mode, pointer])=>{
                if (wholeAddress(out) === 0)
                {
                    fail(EINVAL);
                    return EINVAL;
                }
                return streamInto(out, reopen(form, path, mode, pointer));
            } },
        }),

        _fdopen: cdecl(
            'FILE *_fdopen(int fd, const char *mode)',
            ([fd, mode])=>openOn(fd, wholeAddress(mode) === 0 ? null : narrowAt(mode))),

        /** _fdopen, the mode wide. */
        _wfdopen: cdecl('FILE *_wfdopen(int fd, const wchar_t *mode)', ([fd, mode])=>openOn(fd,
            wholeAddress(mode) === 0 ? null : unitsAt(mode))),

        /**
         * EOF for a stream that is not one; a null one is also EINVAL, where
         * one closed already leaves errno as it was.
         */
        fclose: cdecl('int fclose(FILE *stream)', ([pointer])=>{
            const stream = argument(pointer);
            if (!stream)
            {
                return EOF;
            }
            return release(stream) ? 0 : EOF;
        }),

        /**
         * fclose on every stream but stdin, stdout and stderr, and the count
         * of them (Wine's msvcrt test_fopen_fclose_fcloseall).
         */
        _fcloseall: cdecl('int _fcloseall(void)', ()=>{
            const opened = [...streams.values()]
                .filter(stream=>standardIndex(stream.record) < 0);
            opened.forEach(release);
            return opened.length;
        }),

        /**
         * fflush on every stream: nothing waits to be written, and what
         * ungetc gave back is forgotten, so the next read comes from where
         * the descriptor is (Wine's msvcrt test_fflush). The answer is the
         * count of streams open, the standard three always among them.
         */
        _flushall: cdecl('int _flushall(void)', ()=>{
            let opened = (host.iob?.() ?? 0) === 0 ? 0 : STANDARD_STREAMS;
            for (const stream of streams.values())
            {
                descriptors.take(stream.fd);
                stream.pushback.length = 0;
                opened += standardIndex(stream.record) < 0 ? 1 : 0;
            }
            return opened;
        }),

        /**
         * The count of whole elements read; every byte read is delivered and
         * consumed, a partial last element included, as the position is
         * documented to advance by what was read. The bytes may be on their
         * way, in which case the caller parks on them.
         */
        fread: readInGuest('fread', cdecl(
            'size_t fread(void *buffer, size_t size, size_t count, FILE *stream)',
            ([buffer, size, count, pointer])=>{
                const stream = argument(pointer);
                const wanted = (size >>> 0) * (count >>> 0);
                if (!stream || wanted === 0)
                {
                    return 0;
                }
                if (!readable(stream))
                {
                    raise(stream, IOERR);
                    return 0;
                }
                /** @param {number} read */
                const done = read=>{
                    if (read < wanted)
                    {
                        raise(stream, IOEOF);
                    }
                    return Math.floor(read / (size >>> 0));
                };
                const at = wholeAddress(buffer);
                return settle(takeInto(stream, wanted, false, 1,
                    (bytes, offset)=>guest.setBytes(at + offset, bytes)), done);
            }), 3),

        /**
         * In a Unicode translation the bytes are UTF-16, and an odd count of
         * them is EINVAL with nothing written.
         */
        fwrite: cdecl(
            'size_t fwrite(const void *buffer, size_t size, size_t count, FILE *stream)',
            ([buffer, size, count, pointer])=>{
                const stream = argument(pointer);
                const wanted = (size >>> 0) * (count >>> 0);
                if (!stream || wanted === 0)
                {
                    return 0;
                }
                if (!writable(stream))
                {
                    refuseWrite(stream);
                    return 0;
                }
                if ((descriptorOf(stream)?.unicode ?? 0) !== 0 && wanted % 2 !== 0)
                {
                    fail(EINVAL);
                    return 0;
                }
                const descriptor = descriptorOf(stream);
                const stored = descriptor
                    ? descriptors.putGuest(descriptor, guest, wholeAddress(buffer), wanted)
                    : closedUnder();
                if (stored < wanted)
                {
                    raise(stream, IOERR);
                }
                return Math.floor(stored / (size >>> 0));
            }),

        /** Zero on success. */
        fseek: readInGuest('fseek', cdecl(
            'int fseek(FILE *stream, long offset, int origin)',
            ([pointer, offset, origin])=>seek(pointer, offset | 0, origin))),

        /** Fseek past 4 GiB. */
        _fseeki64: readInGuest('_fseeki64', cdecl(
            'int _fseeki64(FILE *stream, __int64 offset, int origin)',
            ([pointer, low, high, origin])=>
                seek(pointer, (high | 0) * 0x100000000 + (low >>> 0), origin))),

        ...(host.setRegisters
            ? {
                /** -1 for a stream that is not one. */
                _ftelli64: readInGuest('_ftelli64', cdecl('__int64 _ftelli64(FILE *stream)', ([
                    pointer])=>{
                    const stream = argument(pointer);
                    const bits = BigInt.asUintN(64, BigInt(stream ? tellOf(stream) : -1));
                    host.setRegisters?.({ edx: Number(bits >> 32n) });
                    return Number(bits & 0xffffffffn);
                })),
            }
            : {}),

        /** -1 for a stream that is not one. */
        ftell: readInGuest('ftell', cdecl('long ftell(FILE *stream)', ([pointer])=>{
            const stream = argument(pointer);
            return stream ? tellOf(stream) : -1;
        })),

        /**
         * The position ftell answers, stored as the eight bytes of an fpos_t;
         * nonzero with EINVAL for a null argument.
         */
        fgetpos: lending('fgetpos', cdecl('int fgetpos(FILE *stream, fpos_t *pos)', ([pointer,
            pos])=>{
            const stream = argument(pointer);
            if (stream && wholeAddress(pos) === 0)
            {
                fail(EINVAL);
            }
            if (!stream || wholeAddress(pos) === 0)
            {
                return -1;
            }
            guest.set64(pos, BigInt(tellOf(stream)));
            return 0;
        })),

        /**
         * fseek to what fgetpos stored: the end of the file clears and what
         * ungetc gave back is gone. Nonzero with EINVAL for a null argument or
         * a position before the start, EBADF for the console.
         */
        fsetpos: lending('fsetpos', cdecl('int fsetpos(FILE *stream, const fpos_t *pos)', ([pointer,
            pos])=>{
            const stream = argument(pointer);
            if (stream && wholeAddress(pos) === 0)
            {
                fail(EINVAL);
            }
            if (!stream || wholeAddress(pos) === 0)
            {
                return -1;
            }
            if (descriptorOf(stream)?.node === null)
            {
                fail(EBADF);
                return -1;
            }
            return reposition(stream, Number(guest.i64(pos))) ? 0 : -1;
        })),

        /** The start, with both conditions cleared. */
        rewind: readInGuest('rewind', cdecl('void rewind(FILE *stream)', ([pointer])=>{
            const stream = argument(pointer);
            const descriptor = stream ? descriptorOf(stream) : null;
            if (stream && descriptor && descriptor.node !== null)
            {
                descriptors.seek(descriptor, 0);
                stream.pushback.length = 0;
                setFlags(stream, flagsOf(stream) & ~(IOEOF | IOERR));
            }
            return 0;
        })),

        /**
         * The functions behind the macros, reading the same flags the macros
         * read from `_flag`.
         */
        feof: inGuest('feof', cdecl('int feof(FILE *stream)', ([pointer])=>{
            const stream = argument(pointer);
            return stream ? flagsOf(stream) & IOEOF : 0;
        })),
        ferror: inGuest('ferror', cdecl('int ferror(FILE *stream)', ([pointer])=>{
            const stream = argument(pointer);
            return stream ? flagsOf(stream) & IOERR : 0;
        })),

        /** The descriptor's ^Z end of data too. */
        clearerr: lending('clearerr', cdecl('void clearerr(FILE *stream)', ([pointer])=>
            (clearMarks(pointer), 0))),
        clearerr_s: cdecl('errno_t clearerr_s(FILE *stream)', ([pointer])=>
            (clearMarks(pointer) ? 0 : EINVAL)),

        /**
         * Every write has already reached the volume, so there is nothing to
         * flush and the answer is 0 -- for NULL, which means every stream,
         * too. What it still does is documented: what ungetc gave back is gone.
         */
        fflush: lending('fflush', cdecl('int fflush(FILE *stream)', ([pointer])=>{
            if (wholeAddress(pointer) === 0)
            {
                return 0;
            }
            const stream = streamOf(pointer);
            if (!stream)
            {
                return EOF;
            }
            stream.pushback.length = 0;
            return 0;
        })),

        fgetc,
        getc: fgetc,

        /**
         * The next four bytes as a little-endian int, read as fread reads
         * them -- a CR LF a text stream crosses is one LF. EOF, with the
         * stream at its end, when fewer are left; a word that is -1 reads as
         * EOF too, which the caller tells apart with feof.
         */
        _getw: lending('_getw', cdecl('int _getw(FILE *stream)', ([pointer])=>{
            const stream = argument(pointer);
            if (!stream || narrowRefused(stream))
            {
                return EOF;
            }
            if (!readable(stream))
            {
                raise(stream, IOERR);
                return EOF;
            }
            return settle(take(stream, 4, false), bytes=>{
                if (bytes.length < 4)
                {
                    raise(stream, IOEOF);
                    return EOF;
                }
                return new DataView(bytes.buffer, bytes.byteOffset).getInt32(0, true);
            });
        })),

        /** Its four bytes: the word, or EOF. */
        _putw: cdecl('int _putw(int word, FILE *stream)', ([word, pointer])=>{
            const stream = argument(pointer);
            if (!stream || narrowRefused(stream))
            {
                return EOF;
            }
            if (!writable(stream))
            {
                refuseWrite(stream);
                return EOF;
            }
            const bytes = new Uint8Array(4);
            new DataView(bytes.buffer).setInt32(0, word | 0, true);
            return emit(stream, bytes) === 4 ? word | 0 : EOF;
        }),

        /**
         * What the `getc` macro calls once it has counted `_cnt` below zero:
         * the next byte, or EOF, with `_cnt` back at zero so the next macro
         * comes here again.
         */
        _filbuf: readInGuest('_filbuf', cdecl('int _filbuf(FILE *stream)', ([pointer])=>{
            const stream = streamOf(pointer);
            if (!stream)
            {
                return EOF;
            }
            guest.set32(stream.record + layout.cnt, 0);
            return nextByte(stream);
        })),

        ...lines,
        fgets: readInGuest('fgets', lines.fgets, 2),
        fgetws: lending('fgetws', lines.fgetws, 2),

        ...twins(WIDTHS, {
            /** stdin's line without its line feed, wherever it ends; NULL at the end of the file. */
            'gets _getws': { sig: 'TCHAR *NAME(TCHAR *buffer)',
                handler: (form, [buffer])=>inputLine(form, buffer, MAX_LINE) },
            /** As gets into a buffer of a size: ERANGE and an empty string for a line it cannot hold. */
            'gets_s _getws_s': { sig: 'TCHAR *NAME(TCHAR *buffer, size_t size)',
                handler: (form, [buffer, size])=>inputLine(form, buffer, wholeAddress(size)) },
        }),

        fputc,
        putc: fputc,

        /**
         * getc on stdin and putc on stdout: the same streams, and so the same
         * records, the program's own macros read.
         */
        getchar: getcharOf,
        _fgetchar: getcharOf,
        putchar: putcharOf,
        _fputchar: putcharOf,

        /**
         * What the `putc` macro calls once it has counted `_cnt` below zero:
         * the byte written, `_cnt` back at zero, and the byte as an unsigned
         * char -- or EOF for a stream not open for writing (Wine's msvcrt
         * test_flsbuf).
         */
        _flsbuf: cdecl('int _flsbuf(int c, FILE *stream)', ([c, pointer])=>{
            const stream = streamOf(pointer);
            if (!stream)
            {
                return EOF;
            }
            guest.set32(stream.record + layout.cnt, 0);
            return putChar(stream, c);
        }),

        /** 0, or EOF on an error. */
        fputs: cdecl('int fputs(const char *str, FILE *stream)', ([string, pointer])=>{
            const stream = argument(pointer);
            if (stream && wholeAddress(string) === 0)
            {
                fail(EINVAL);
            }
            if (!stream || wholeAddress(string) === 0 || narrowRefused(stream))
            {
                return EOF;
            }
            if (!writable(stream))
            {
                refuseWrite(stream);
                return EOF;
            }
            const bytes = encodeAnsi(narrowAt(string));
            return emit(stream, bytes) === bytes.length ? 0 : EOF;
        }),

        /**
         * Gives a byte back to be read next, clearing the end of the file;
         * EOF itself cannot be given back and changes nothing.
         */
        ungetc: readInGuest('ungetc', cdecl('int ungetc(int c, FILE *stream)', ([c, pointer])=>{
            const stream = argument(pointer);
            if (!stream || (c | 0) === EOF || !readable(stream) || narrowRefused(stream))
            {
                return EOF;
            }
            stream.pushback.push(c & 0xff);
            setFlags(stream, flagsOf(stream) & ~IOEOF);
            return c & 0xff;
        }), 1),

        fgetwc,
        getwc: fgetwc,
        fputwc,
        putwc: fputwc,

        /** On stdin and stdout. */
        getwchar: getwcharOf,
        _fgetwchar: getwcharOf,
        putwchar: putwcharOf,
        _fputwchar: putwcharOf,

        /** 0, or EOF on an error. */
        fputws: cdecl('int fputws(const wchar_t *str, FILE *stream)', ([string, pointer])=>{
            const stream = argument(pointer);
            if (stream && wholeAddress(string) === 0)
            {
                fail(EINVAL);
            }
            if (!stream || wholeAddress(string) === 0)
            {
                return EOF;
            }
            return putUnits(stream, unitsOfText(unitsAt(string))) < 0 ? EOF : 0;
        }),

        /**
         * ungetc for a character, given back as the bytes the stream reads it
         * from; WEOF, and one text mode has no byte for, change nothing.
         */
        ungetwc: cdecl('wint_t ungetwc(wint_t c, FILE *stream)', ([c, pointer])=>{
            const stream = argument(pointer);
            const unit = c & 0xffff;
            if (!stream || unit === WEOF || !readable(stream))
            {
                return WEOF;
            }
            const width = widthOf(stream);
            if (width === 1 && unit > 0xff)
            {
                return WEOF;
            }
            stream.pushback.push(...(width === 2 ? [unit >>> 8, unit & 0xff] : [unit]));
            setFlags(stream, flagsOf(stream) & ~IOEOF);
            return unit;
        }),

        /** The string and an LF on stdout: 0, or WEOF. */
        _putws: cdecl('int _putws(const wchar_t *str)', ([string])=>{
            const stream = standardStream(1);
            if (wholeAddress(string) === 0)
            {
                fail(EINVAL);
                return WEOF;
            }
            return stream && putUnits(stream, [...unitsOfText(unitsAt(string)), LF]) >= 0
                ? 0 : WEOF;
        }),

        /**
         * The count of wide characters written, or -1. In this family %s is a
         * wide string and %S a narrow one.
         */
        fwprintf: variadic('int fwprintf(FILE *stream, const wchar_t *format, ...)',
            ([file, format], rest)=>{
                const stream = argument(file);
                return stream ? printWide(stream, format, rest.slots()) : -1;
            }),

        /** Fwprintf on stdout. */
        wprintf: variadic('int wprintf(const wchar_t *format, ...)', ([format], rest)=>{
            const stream = standardStream(1);
            return stream ? printWide(stream, format, rest.slots()) : -1;
        }),

        /** The descriptor, as the macro reads `_file`. */
        _fileno: cdecl('int _fileno(FILE *stream)', ([pointer])=>argument(pointer)?.fd ?? -1),

        /**
         * The count of characters formatted; a negative one on a stream not
         * open for writing, or when not all of them were stored.
         */
        /**
         * scanf over what the stream reads, consuming no more of it than the
         * scan did.
         */
        fscanf: variadic('int fscanf(FILE *stream, const char *format, ...)',
            ([file, format], rest)=>{
                const stream = argument(file);
                if (!stream || wholeAddress(format) === 0)
                {
                    fail(EINVAL);
                    return EOF;
                }
                return narrowRefused(stream) ? EOF
                    : scanStream(stream, narrowAt(format), rest.pointer);
            }),

        fprintf: variadic('int fprintf(FILE *stream, const char *format, ...)',
            ([file, format], rest)=>{
                const stream = argument(file);
                return stream ? printTo(stream, format, rest.slots()) : EOF;
            }),

        /**
         * fprintf on stdout, so a program that moved stdout with freopen
         * finds the text where it moved it.
         */
        printf: variadic('int printf(const char *format, ...)', ([format], rest)=>{
            const stream = standardStream(1);
            return stream ? printTo(stream, format, rest.slots()) : EOF;
        }),

        /** The string and a newline on stdout: 0, or EOF. */
        puts: cdecl('int puts(const char *str)', ([string])=>{
            const stream = standardStream(1);
            if (!stream || narrowRefused(stream) || !writable(stream))
            {
                if (stream && !writable(stream))
                {
                    refuseWrite(stream);
                }
                return EOF;
            }
            const line = encodeAnsi(`${narrowAt(string)}\n`);
            return emit(stream, line) === line.length ? 0 : EOF;
        }),

        // A `va_list` carries no count, so it is read through whoever knows
        // how far the caller's stack reaches; without that, the four below
        // stay unexported.
        ...(host.varargs
            ? {
                /** printf from a list. */
                vprintf: cdecl('int vprintf(const char *format, va_list args)', ([format, list])=>{
                    const stream = standardStream(1);
                    const values = /** @type {(list: number) => number[]} */ (host.varargs);
                    return stream ? printTo(stream, format, values(list)) : EOF;
                }),

                vfprintf: cdecl(
                    'int vfprintf(FILE *stream, const char *format, va_list args)',
                    ([pointer, format, list])=>{
                        const stream = argument(pointer);
                        const values = /** @type {(list: number) => number[]} */ (host.varargs);
                        return stream ? printTo(stream, format, values(list)) : EOF;
                    }),

                vfwprintf: cdecl(
                    'int vfwprintf(FILE *stream, const wchar_t *format, va_list args)',
                    ([pointer, format, list])=>{
                        const stream = argument(pointer);
                        const values = /** @type {(list: number) => number[]} */ (host.varargs);
                        return stream ? printWide(stream, format, values(list)) : -1;
                    }),

                vwprintf: cdecl(
                    'int vwprintf(const wchar_t *format, va_list args)',
                    ([format, list])=>{
                        const stream = standardStream(1);
                        const values = /** @type {(list: number) => number[]} */ (host.varargs);
                        return stream ? printWide(stream, format, values(list)) : -1;
                    }),
            }
            : {}),

        /** setvbuf with the buffer's own size, BUFSIZ, or none for no buffer. */
        setbuf: cdecl('void setbuf(FILE *stream, char *buffer)', ([pointer, buffer])=>{
            const stream = streamOf(pointer);
            if (stream)
            {
                guest.set32(stream.record + layout.bufsiz,
                    wholeAddress(buffer) === 0 ? UNBUFFERED : DEFAULT_BUFFER);
            }
            return 0;
        }),

        /**
         * Every stream here writes straight through to the volume, so a
         * valid request is accepted and does nothing -- which is the
         * buffering this call already promised.
         */
        setvbuf: cdecl(
            'int setvbuf(FILE *stream, char *buffer, int mode, size_t size)',
            ([pointer, , mode, size])=>{
                const stream = streamOf(pointer);
                if (!stream || (mode !== IOFBF && mode !== IOLBF && mode !== IONBF))
                {
                    return -1;
                }
                guest.set32(stream.record + layout.bufsiz,
                    mode === IONBF ? UNBUFFERED : size >>> 0);
                return 0;
            }),
    };
}
