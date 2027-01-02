/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The runtime's file descriptors: `_open` and the calls that take the small
 * number it hands out, and the stat family.
 *
 * A descriptor is what a FILE stands on. fopen opens one and writes its number
 * into the record's `_file`, so `_fileno(f)` is a number `_read`, `_lseek` and
 * `_fstat` accept, and the position is one position whichever of the two
 * moves it. 0, 1 and 2 are the console, open from the start and never closed.
 *
 * A descriptor's open file is the same record a kernel32 file handle holds,
 * which is how `_get_osfhandle` hands one out as the other and
 * `_open_osfhandle` takes a handle in: the two share one position, and the
 * descriptor, which owns the handle, closes it.
 *
 * Text mode belongs to the descriptor: a read folds CR LF into LF and stops at
 * a ^Z, a write puts CR before every LF. Which mode a file opens in is the
 * caller's `_O_TEXT` or `_O_BINARY`, and when it names neither, the runtime's
 * `_fmode`, which starts out text. A Unicode translation is text mode over
 * UTF-16, which the file keeps as UTF-16 or UTF-8 (see widetext.js).
 */

import { diskFull, roomAgain, truncateTo, writeAt } from '../kernel32/vfs.js';
import { HANDLE_STDERR, HANDLE_STDIN, HANDLE_STDOUT } from '../kernel32/console.js';
import { decodeAnsi } from '../kernel32/locale.js';
import {
    EACCES, EBADF, EEXIST, EINVAL, EMFILE, ENOENT, ENOSPC, EPIPE,
} from './globals.js';
import { deviceOpenedBy } from '../kernel32/device-names.js';
import { HandlePipe, NullDevice, OwnNode, Pipe } from './own-nodes.js';
import {
    O_U16TEXT, O_U8TEXT, O_UNICODE, O_WTEXT, TextOutput, decodeUnits, encodingOf,
    foldUnits, markIn, markOf, textOfUnits, unitsOf, unmarkedEncodingOf,
} from './widetext.js';
import { CRITICAL_SECTION } from '../kernel32/lock-code.js';
import { lowDword, wholeAddress } from '../common/pointers.js';
import { bytesOfUnits } from '../common/utf16.js';
import { fieldOf, struct, widthOf, write } from '../../../system/layout.js';
import { bufferPort } from '../../../system/port.js';
import { cdecl, variadic } from './cdecl.js';

/** `_open` flags, at msvcrt's values (fcntl.h). */
/** The system error a read or write without the access answers. */
const ERROR_ACCESS_DENIED = 5;
/** A frame of the program's memory: bytes of two need not lie next to each other. */
const FRAME = 0x10000;
/** How much text is turned at a time: what it makes fits the output's block. */
const TURNED = 1024;

const O_WRONLY = 0x0001;
const O_RDWR = 0x0002;
const O_ACCMODE = 0x0003;
const O_APPEND = 0x0008;
const O_SEQUENTIAL = 0x0020;
const O_TEMPORARY = 0x0040;
export const O_CREAT = 0x0100;
const O_TRUNC = 0x0200;
const O_EXCL = 0x0400;
const O_NOINHERIT = 0x0080;
const O_TEXT = 0x4000;
export const O_BINARY = 0x8000;

/**
 * The Unicode translation a set of flags names, or 0.
 *
 * @param {number} flags
 */
const unicodeOf = flags=>O_UNICODE.find(mode=>(flags & mode) !== 0) ?? 0;

/** How a file is shared, at the values of share.h. */
const SH_DENYRW = 0x10;
const SH_DENYWR = 0x20;
const SH_DENYRD = 0x30;
const SH_DENYNO = 0x40;
/** fopen_s': read by others where it is only read itself. */
export const SH_SECURE = 0x80;
const SHARES = [SH_DENYRW, SH_DENYWR, SH_DENYRD, SH_DENYNO, SH_SECURE];


/** msvcrt's own ceiling on open descriptors. */
const MAX_DESCRIPTORS = 2048;

/** 0, 1 and 2: stdin, stdout and stderr. */
const STANDARD_DESCRIPTORS = 3;
const STANDARD_HANDLES = [HANDLE_STDIN, HANDLE_STDOUT, HANDLE_STDERR];

/** What `_get_osfhandle` answers for a number not open. */
const INVALID_HANDLE_VALUE = -1;

/**
 * `__pioinfo`, a runtime's table of descriptors as a program reads it in
 * place: a pointer per block of 32, then the first block.
 */
const IOINFO = Object.freeze({ BLOCK: 32, BLOCKS: MAX_DESCRIPTORS / 32 });

/**
 * An entry starts with the handle (an intptr_t), `wxflag`, three bytes of
 * lookahead, a flag word and a critical section - msvcrt.dll's ends there,
 * its flag word the Unicode translation (`exflag`).
 *
 * @type {import('../../../system/layout.js').Declared[]}
 */
const IOINFO_ENTRY = [['osfhnd', 'handle'], ['wxflag', 'u8'], [null, 'u8', 3],
    ['exflag', 'i32'], ['crit', CRITICAL_SECTION]];

/**
 * The two layouts of an entry, each at both widths: 36 and 64 bytes in a
 * 32-bit process, 56 and 88 in a 64-bit one. MSVCR80.dll's goes on past the
 * lock, its flag word only whether the lock was made, the translation in the
 * byte after the lock: `textmode` in its low seven bits (0 ANSI, 1 UTF-8,
 * 2 UTF-16) and `unicode`, opened with `_O_WTEXT`, in its top one; then
 * `pipech2`, `startpos`, `utf8translations`, `dbcsBuffer` and
 * `dbcsBufferUsed` (Wine's msvcr80 test_ioinfo_flags).
 */
export const IOINFO_LAYOUTS = Object.freeze({
    msvcrt: struct(IOINFO_ENTRY),
    msvcr80: struct([...IOINFO_ENTRY, ['textmode', 'u8'], [null, 'u8', 2], [null, 'i64'],
        [null, 'i32'], [null, 'u8'], [null, 'i32']]),
});

/**
 * An entry's layout at the process's width: one of `IOINFO_LAYOUTS` laid
 * out, the table a runtime's export carries.
 *
 * @typedef {import('../../../system/layout.js').Table} IoinfoLayout
 */

/** Where a runtime over msvcrt's table finds `__pioinfo` made in its own layout. */
export const IOINFO_EXPORT = Symbol('ioinfo export');
/** Where it finds the universal runtime's stats, which take a directory named with a separator. */
export const UNIVERSAL_STATS = Symbol('universal stats');
const TEXTMODE_UTF8 = 1;
const TEXTMODE_UTF16 = 2;
const TM_UNICODE = 0x80;
/** `wxflag`'s bits: open, a pipe, not inherited, appending, a character device, text mode. */
const WX_OPEN = 0x01;
const WX_PIPE = 0x08;
const WX_DONTINHERIT = 0x10;
const WX_APPEND = 0x20;
const WX_TTY = 0x40;
const WX_TEXT = 0x80;
/**
 * `exflag`'s bits: the Unicode translation a descriptor was opened in --
 * UTF-8, UTF-16, and with `_O_WTEXT` the mark of one still to be told from
 * the file -- and that its lock was made, which every open does. They stay
 * when the descriptor closes.
 */
const EF_UTF8 = 0x01;
const EF_UTF16 = 0x02;
const EF_CRIT_INIT = 0x04;
const EF_UNK_UNICODE = 0x08;

const SEEK_SET = 0;
const SEEK_CUR = 1;
const SEEK_END = 2;

const CR = 0x0d;
export const LF = 0x0a;
const CTRL_Z = 0x1a;

/**
 * How much a stream read takes from the volume at a time, the size of the
 * runtime's own stream buffer: a program reading a line or a byte per call
 * is served from what the last call read rather than asking the volume again.
 */
const READ_AHEAD = 4096;
/** And at most, where each read goes on from where the last one ended: what is past the runtime's
 * own four kilobytes holds only while nothing writes the file (`heldAhead`). */
const READ_FAR_AHEAD = 262144;
/** Each time so many times what it was. */
const FURTHER = 4;

/** What a report says of a read past what its stream holds, by how much was asked for. */
const ASKED = Object.freeze([4096, 16384, 65536, 262144, Infinity]);
const ASKED_NAMES = Object.freeze(['to 4 KB', 'to 16 KB', 'to 64 KB', 'to 256 KB', 'more']);
const READ_ON = ASKED_NAMES.map(size=>`past the window, on, ${size}`);
const READ_ELSEWHERE = ASKED_NAMES.map(size=>`past the window, elsewhere, ${size}`);

/** How many windows a stream gives up for larger ones, or while a thread reads one yet: past it
 * that thread has ended within its call, and the guest has the stream no more. */
const MOST_OUTGROWN = 16;

/** The most of a file a text read takes in an array of its own to fold, however much was asked. */
const TEXT_PIECE = 0x10000;

/**
 * The `struct _stat` family as sys/stat.h declares it, each field on its
 * natural alignment (a 64-bit size or time on eight). None holds a pointer:
 * each is the same at either width.
 *
 * @param {'i32' | 'i64'} size  `_off_t` or `__int64`
 * @param {'i32' | 'i64'} time  `__time32_t` or `__time64_t`
 */
const statOf = (size, time)=>struct([['st_dev', 'u32'], ['st_ino', 'u16'], ['st_mode', 'u16'],
    ['st_nlink', 'i16'], ['st_uid', 'i16'], ['st_gid', 'i16'], ['st_rdev', 'u32'],
    ['st_size', size], ['st_atime', time], ['st_mtime', time], ['st_ctime', time]]);

/** The records, by the bits of their times and, after an i, of their size.
 * @type {Record<string, import('../../../system/layout.js').Table>} */
const STAT = { 32: statOf('i32', 'i32').at(), '32i64': statOf('i64', 'i32').at(),
    '64i32': statOf('i32', 'i64').at(), 64: statOf('i64', 'i64').at() };

/** What follows `_stat` in a name, and the record it fills in a 32- and a 64-bit process. */
const STATS = [['', '32', '64i32'], ['i64', '32i64', '64'], ['32', '32', '32'],
    ['32i64', '32i64', '32i64'], ['64', '64', '64'], ['64i32', '64i32', '64i32']];

/** @typedef {import('../../../system/layout.js').Table} StatLayout */

/** `st_mode` bits, as sys/stat.h numbers them. */
const S_IFDIR = 0x4000;
const S_IFIFO = 0x1000;
const S_IFCHR = 0x2000;
const S_IFREG = 0x8000;
/** `_S_IREAD | _S_IWRITE`, all that `_umask` takes. */
export const S_PERMISSIONS = 0x180;
const ALL_READ = 0o444;
const ALL_WRITE = 0o222;
const ALL_EXEC = 0o111;

/** The extensions `_stat` reports as executable. */
const EXECUTABLE = /\.(exe|com|bat|cmd)$/i;

const MAX_STRING = 1 << 20;

/**
 * An answer that may still be on its way: a volume read hands back bytes, or
 * a promise of them when the blocks are not resident yet.
 *
 * @template T, U
 * @param {T | Promise<T>} value
 * @param {(value: T) => U | Promise<U>} then
 * @returns {U | Promise<U>}
 */
export function settle(value, then){
    return typeof (/** @type {any} */ (value))?.then === 'function'
        ? /** @type {Promise<T>} */ (value).then(then)
        : then(/** @type {T} */ (value));
}

/** A read's only piece given to `put`: its length. @param {Uint8Array} bytes @param {(bytes: Uint8Array, at: number) => void} put */
function handed(bytes, put){
    if (bytes.length > 0)
    {
        put(bytes, 0);
    }
    return bytes.length;
}

/**
 * How many bytes run to the end of the first line: through its LF, a byte or
 * the two of a UTF-16 unit, or all of them when there is none.
 *
 * @param {Uint8Array} raw @param {1 | 2} width
 */
function lineEnd(raw, width){
    for (let at = 0; at < raw.length; at += width)
    {
        if (raw[at] === LF && (width === 1 || raw[at + 1] === 0))
        {
            return Math.min(raw.length, at + width);
        }
    }
    return raw.length;
}

/** Whether the bytes before `end` are a line's last. @param {Uint8Array} raw @param {number} end
 * @param {number} width */
const endsLine = (raw, end, width)=>end >= width && raw[end - width] === LF
    && (width === 1 || raw[end - 1] === 0);

/** @param {Uint8Array[]} parts @param {number} length */
function joined(parts, length){
    const whole = new Uint8Array(length);
    let at = 0;
    for (const part of parts)
    {
        whole.set(part, at);
        at += part.length;
    }
    return whole;
}

/**
 * An open file as a kernel32 file handle holds it, and as a descriptor reads
 * and writes through it: a handle and a descriptor on one file share this,
 * and so share its position.
 *
 * @typedef {Object} OpenFile
 * @property {any} node          The volume's open file; null for the console.
 * @property {string} path
 * @property {number} position   The file offset the next read or write starts at.
 * @property {boolean} read
 * @property {boolean} write
 * @property {number} [others]  How many more descriptors stand on it, and move its position.
 */

/**
 * @typedef {Object} Descriptor
 * @property {OpenFile} file
 * @property {any} node          The file's, as are the four below: see `over`.
 * @property {string} path
 * @property {number} position
 * @property {boolean} read
 * @property {boolean} write
 * @property {number} handle     The kernel32 handle that stands for the file,
 *           once one has been asked for or the descriptor was made from one;
 *           0 before. Closing the descriptor closes it.
 * @property {boolean} append    Every write goes to the end of the file first.
 * @property {boolean} text
 * @property {number} unicode    The Unicode translation the descriptor is in,
 *           `_O_WTEXT`, `_O_U16TEXT` or `_O_U8TEXT`; 0 for none.
 * @property {import('./widetext.js').Encoding} encoding
 *           How the file keeps the UTF-16 of a Unicode translation.
 * @property {boolean} ended     A ^Z was read: reads answer nothing until a seek.
 * @property {boolean} temporary The file is removed when the descriptor closes.
 * @property {number} [console]  The standard handle a console descriptor stands for.
 * @property {boolean} [inherit] False for a pipe's end made not to be inherited.
 * @property {{ offset: number, count: number, whole: boolean } | null} ahead
 *           What a stream read last took from the volume into its window;
 *           `whole` when that read reached the end of the file.
 * @property {{ at: number, size: number } | null} window
 *           The stream's buffer in the program's heap, as the runtime's
 *           `_base` is: held from the first read to the close.
 * @property {number[]} outgrown  the windows before it, which a thread in the
 *           guest may be reading yet: given back at the close
 * @property {number} next       Where the last read of the volume for it ended.
 * @property {number} reach      How much that one took.
 * @property {number} row        Its row, once the guest has read the stream by itself; 0 before.
 * @property {number} kind       The file's change word, -1 before it is looked up, as
 *           the names stood at `named`, and what it said as the window was read, `was`.
 * @property {number} named
 * @property {number} was
 */

/**
 * kernel32's handle table, as far as files go.
 *
 * @typedef {Object} FileHandles
 * @property {(file: OpenFile) => number} open  Files an open file under a new handle.
 * @property {(handle: number) => OpenFile | null} file
 *           The open file a handle names; null for one that names none.
 * @property {(handle: number) => boolean} close  CloseHandle, the file's node with it.
 */

/**
 * A descriptor over an open file. The node, the access and the position are
 * the file's, read through rather than copied: a kernel32 handle on the same
 * file moves the one position both of them stand at.
 *
 * @param {OpenFile} file
 * @param {{ text: boolean, append?: boolean, temporary?: boolean, handle?: number,
 *           console?: number, unicode?: number }} settings
 * @returns {Descriptor}
 */
const over = (file, settings)=>({
    file,
    get node(){
        return file.node;
    },
    get path(){
        return file.path;
    },
    get read(){
        return file.read;
    },
    get write(){
        return file.write;
    },
    get position(){
        return file.position;
    },
    set position(value){
        file.position = value;
    },
    handle: settings.handle ?? 0,
    append: Boolean(settings.append),
    text: settings.text || Boolean(settings.unicode),
    unicode: settings.unicode ?? 0,
    encoding: encodingOf(settings.unicode ?? 0),
    ended: false,
    temporary: Boolean(settings.temporary),
    console: settings.console,
    ahead: null,
    window: null,
    outgrown: [],
    next: -1,
    reach: 0,
    row: 0,
    kind: -1,
    named: 0,
    was: 0,
});

/**
 * A descriptor on the console, for the standard handle it stands for.
 *
 * @param {number} handle
 * @param {{ text: boolean, append?: boolean, unicode?: number }} settings
 */
const onConsole = (handle, settings)=>{
    const read = handle === HANDLE_STDIN;
    return over({ node: null, path: '', position: 0, read, write: !read },
        { ...settings, handle, console: handle });
};

/** The console or the null device. @param {Descriptor} descriptor */
const isCharacterDevice = descriptor=>descriptor.node === null
    || descriptor.node instanceof NullDevice;

/**
 * @typedef {Object} OpenRequest
 * @property {boolean} read
 * @property {boolean} write
 * @property {boolean} [create]
 * @property {boolean} [truncate]
 * @property {boolean} [exclusive]  Refuse a file that is already there.
 * @property {boolean} [append]
 * @property {boolean | null} [text]  Null: whatever `_fmode` says.
 * @property {boolean} [temporary]  Remove the file when the descriptor closes.
 * @property {boolean} [sequential]  Read front to back: the cache hint
 *           FILE_FLAG_SEQUENTIAL_SCAN gives, which the file's handle reports.
 * @property {number} [unicode]  A Unicode translation to open it in.
 * @property {number} [share]  What other opens may do meanwhile (`_SH_DENYNO`, all of it).
 */

/**
 * @typedef {Object} DescriptorHost
 * @property {any} files  The volume: open, read, readInto, write, close, stat, remove.
 * @property {(handle: number, text: string) => void} [write]  The console.
 * @property {(code: number) => void} [errno]
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {() => number} [fmode]  The runtime's `_fmode`.
 * @property {FileHandles} [handles]
 *           Where a descriptor's file becomes a handle and a handle a
 *           descriptor. Absent, neither is asked for.
 * @property {() => { at: number, layout: IoinfoLayout }[]} [ioinfo]
 *           Where each runtime's `__pioinfo` is that has been placed, and its
 *           layout; each change to a descriptor of the first block is
 *           written there.
 * @property {import('../common/guest.js').Guest} [guest]  Where the entries are
 *           written in place and a stream's window lies. Absent, none is.
 * @property {import('./stream-rows.js').StreamRows} [rows]  The streams the guest reads by itself.
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} [heap]
 *           Where a stream's window is held. Absent or full, a stream reads
 *           unbuffered, as the runtime's does when its buffer cannot be had.
 */

/**
 * @typedef {ReturnType<typeof createDescriptors>} Descriptors
 */

/**
 * ioinfo *__pioinfo[]
 *
 * Data: the runtime's descriptors as a program reads them in place, its
 * first pointer to the block that follows it, in the runtime's layout - which
 * the export carries, so the descriptors are written into each runtime's
 * table the way that runtime's program reads it.
 *
 * @param {Descriptors} descriptors @param {IoinfoLayout} layout
 */
export const ioinfoExport = (descriptors, layout)=>({
    data: ()=>descriptors.ioinfoBytes(layout),
    pointers: [{ at: 0, to: '__pioinfo', offset: IOINFO.BLOCKS * widthOf(layout) }],
    layout,
});

/**
 * The descriptor table, shared by the low-level calls and the streams.
 *
 * @param {DescriptorHost} host
 */
export function createDescriptors(host){
    /** @type {Map<number, Descriptor>} */
    const table = new Map();

    table.set(0, onConsole(HANDLE_STDIN, { text: true }));
    table.set(1, onConsole(HANDLE_STDOUT, { text: true }));
    table.set(2, onConsole(HANDLE_STDERR, { text: true }));

    /**
     * Each number's `exflag` and MSVCR80's `textmode` byte, kept past its
     * descriptor's close: a number in the map has been opened.
     *
     * @type {Map<number, { exflag: number, textmode: number }>}
     */
    const kept = new Map();

    /**
     * A descriptor's `__pioinfo` entry written at `entry` through `view` -
     * its handle, `wxflag` and flag word, and in MSVCR80's layout its
     * `textmode` byte - the lock and the rest left as they are: a number not
     * open has no handle. A file's handle is made only when one is asked
     * for, so until then the entry holds none, though `wxflag` says it is
     * open.
     *
     * @param {number} fd @param {IoinfoLayout} layout
     * @param {import('../../../system/port.js').Port} view @param {number} entry
     */
    const writeEntry = (fd, layout, view, entry)=>{
        const descriptor = table.get(fd);
        write(view, entry, layout, 'osfhnd', descriptor?.handle || INVALID_HANDLE_VALUE);
        if (descriptor)
        {
            const unicode = descriptor.unicode ?? 0;
            kept.set(fd, {
                exflag: EF_CRIT_INIT | (unicode === O_U8TEXT ? EF_UTF8 : 0)
                    | (unicode === O_U16TEXT || unicode === O_WTEXT ? EF_UTF16 : 0)
                    | (unicode === O_WTEXT ? EF_UNK_UNICODE : 0),
                textmode: (unicode === O_U8TEXT ? TEXTMODE_UTF8 : 0)
                    | (unicode === O_U16TEXT || unicode === O_WTEXT ? TEXTMODE_UTF16 : 0)
                    | (unicode === O_WTEXT ? TM_UNICODE : 0),
            });
        }
        const flags = kept.get(fd);
        const textmode = fieldOf(layout, 'textmode') !== undefined;
        write(view, entry, layout, 'exflag',
            !textmode ? flags?.exflag ?? 0 : flags === undefined ? 0 : 1);
        write(view, entry, layout, 'wxflag', !descriptor ? 0
            : WX_OPEN | (descriptor.append ? WX_APPEND : 0)
            | (isCharacterDevice(descriptor) ? WX_TTY : 0) | (descriptor.text ? WX_TEXT : 0)
            | (descriptor.node instanceof Pipe ? WX_PIPE : 0)
            | (descriptor.inherit === false ? WX_DONTINHERIT : 0));
        if (textmode)
        {
            write(view, entry, layout, 'textmode', flags?.textmode ?? 0);
        }
    };

    /**
     * Writes a descriptor's entry where each runtime's program reads it,
     * the lock between left as the runtime's.
     * ponytail: the first block only, the one a runtime starts with; the
     * next are made as descriptors past 31 are opened, when one is read.
     *
     * @param {number} fd
     */
    const mirror = fd=>{
        if (fd < 0 || fd >= IOINFO.BLOCK)
        {
            return;
        }
        const { guest } = host;
        if (!guest)
        {
            return;
        }
        for (const { at, layout } of host.ioinfo?.() ?? [])
        {
            writeEntry(fd, layout, guest,
                at + IOINFO.BLOCKS * widthOf(layout) + fd * layout.SIZE);
        }
    };

    /** @param {number} code */
    const fail = code=>{
        host.errno?.(code);
    };

    /** The lowest number free, or -1 with EMFILE past the runtime's ceiling. */
    const lowestFree = ()=>{
        let fd = 0;
        while (table.has(fd))
        {
            fd++;
        }
        if (fd >= MAX_DESCRIPTORS)
        {
            fail(EMFILE);
            return -1;
        }
        return fd;
    };

    /**
     * Whether a descriptor's file is still open. The handle is the file's
     * for a descriptor that has one, and a program that closed the handle
     * itself -- which the documentation tells it not to -- has closed the
     * file under the descriptor, as it would on Windows.
     *
     * @param {Descriptor} descriptor
     */
    const alive = descriptor=>descriptor.handle === 0 || descriptor.console !== undefined
        || host.handles?.file(descriptor.handle) === descriptor.file;

    /** @param {Descriptor} descriptor */
    const sizeOf = descriptor=>host.files.stat(descriptor.path)?.size ?? 0;

    /**
     * A file opened in a Unicode translation: an empty one open for writing
     * starts with the mark of the translation's encoding, and one with
     * something in it is read and written the way its own mark says -- the
     * mark skipped, so the first read is of the text -- or, with no mark, the
     * way the translation reads such a file (Wine's msvcrt
     * test_file_write_read and test_fgetwc_unicode). A file opened only to
     * append to is looked at through a read of its own, as `_open` and fopen
     * are documented to, so what is added matches what is there; when that
     * cannot be opened the translation's own encoding stands. The answer
     * waits for the file's first bytes when the volume has not got them yet.
     *
     * @param {Descriptor} descriptor
     * @returns {boolean | Promise<boolean>} whether any required mark was written
     */
    const markFile = descriptor=>{
        const size = sizeOf(descriptor);
        if (size === 0 && descriptor.write)
        {
            const mark = markOf(descriptor.encoding);
            descriptor.position = writeAt(host.files, descriptor.node, 0, mark);
            return descriptor.position === mark.length;
        }
        const own = descriptor.read;
        const look = size === 0 ? null : own ? descriptor.node
            : host.files.open(descriptor.path, { read: true, write: false });
        if (!look)
        {
            return true;
        }
        return settle(host.files.read(look, 0, 3), head=>{
            if (!own)
            {
                host.files.close(look);
            }
            const mark = markIn(head);
            descriptor.encoding = mark?.encoding ?? unmarkedEncodingOf(descriptor.unicode);
            if (mark && descriptor.position === 0)
            {
                descriptor.position = mark.length;
            }
            return true;
        });
    };

    /** The most of a file `limit` bytes of UTF-16 are read from. @param {Descriptor} descriptor @param {number} limit */
    const unicodeSpan = (descriptor, limit)=>(Math.floor(limit / 2) + 2)
        * (descriptor.encoding === 'utf16' ? 2 : descriptor.encoding === 'utf8' ? 3 : 1) + 2;

    /**
     * Up to `limit` bytes of the program's UTF-16 from a descriptor in a
     * Unicode translation: the file's units, CR LF folded to LF, stopping
     * after an LF when `line` says so, and the position moved past the bytes
     * of the file they came from, none of them at `end` or past it. As many
     * bytes are asked for as the units could take, and a unit more, which
     * says whether a CR is the first half of a CR LF.
     *
     * @param {Descriptor} descriptor @param {number} limit @param {boolean} line
     * @param {number} [end]
     * @returns {Uint8Array | Promise<Uint8Array>}
     */
    const pullUnicode = (descriptor, limit, line, end = Infinity)=>{
        const start = descriptor.position;
        const asked = Math.min(unicodeSpan(descriptor, limit), end - start);
        return settle(host.files.read(descriptor.node, start, asked), raw=>{
            const decoded = decodeUnits(raw, descriptor.encoding);
            // A CR the range ends on is the next read's to fold with its LF.
            if (raw.length === asked && start + asked < end && decoded.units.length > 1
                && decoded.units.at(-1) === CR)
            {
                decoded.units.pop();
            }
            const folded = foldUnits(decoded, Math.floor(limit / 2), line);
            descriptor.position = start + folded.consumed;
            return bytesOfUnits(folded.units);
        });
    };

    /**
     * Up to `limit` bytes in text mode: a CR LF is one LF that consumed two
     * bytes, a CR not before an LF is itself, and a ^Z ends the data, the
     * position going to the end of the file since nothing after it is data.
     *
     * @param {Descriptor} descriptor @param {number} limit @param {boolean} line
     * @returns {Uint8Array | Promise<Uint8Array>}
     */
    const pullText = (descriptor, limit, line)=>{
        const out = new Uint8Array(limit);
        let filled = 0;
        /** @returns {Uint8Array | Promise<Uint8Array>} */
        const round = ()=>{
            // One byte more than is wanted, so a CR at the end of the
            // stretch knows whether an LF follows it.
            const wanted = limit - filled + 1;
            return settle(readAhead(descriptor, descriptor.position, wanted), raw=>{
                let at = 0;
                while (filled < limit && at < raw.length)
                {
                    const byte = raw[at];
                    if (byte === CTRL_Z)
                    {
                        descriptor.ended = true;
                        descriptor.position = sizeOf(descriptor);
                        return out.subarray(0, filled);
                    }
                    if (byte === CR && at + 1 === raw.length && raw.length === wanted)
                    {
                        break;
                    }
                    const folded = byte === CR && raw[at + 1] === LF;
                    out[filled++] = folded ? LF : byte;
                    at += folded ? 2 : 1;
                    if (line && out[filled - 1] === LF)
                    {
                        descriptor.position += at;
                        return out.subarray(0, filled);
                    }
                }
                descriptor.position += at;
                return filled === limit || raw.length < wanted
                    ? out.subarray(0, filled) : round();
            });
        };
        return round();
    };

    /**
     * What a text or Unicode descriptor reads, handed to `put` a bounded
     * piece at a time: up to `limit` bytes, a line's when `line` says so, of
     * the file before `end`. Answers how many bytes there were.
     *
     * @param {Descriptor} descriptor @param {number} limit @param {boolean} line
     * @param {(bytes: Uint8Array, at: number) => void} put @param {number} [end]
     * @returns {number | Promise<number>}
     */
    const pullPieces = (descriptor, limit, line, put, end)=>{
        const most = line ? READ_AHEAD : TEXT_PIECE;
        if (limit <= most && descriptor.unicode === 0)
        {
            return settle(pullText(descriptor, limit, line), bytes=>handed(bytes, put));
        }
        let done = 0;
        /** Whether another piece follows this one. @param {Uint8Array} bytes @param {number} asked */
        const took = (bytes, asked)=>{
            const { length } = bytes;
            if (length === 0)
            {
                return false;
            }
            put(bytes, done);
            done += length;
            const wide = descriptor.unicode !== 0;
            // A Unicode piece is short for the CRs folded in it as well as at the end.
            return done < limit && (wide || length === asked)
                && !(line && bytes[length - (wide ? 2 : 1)] === LF
                    && (!wide || bytes[length - 1] === 0));
        };
        /** @returns {number | Promise<number>} */
        const next = ()=>{
            for (;;)
            {
                const asked = Math.min(most, limit - done);
                const piece = descriptor.unicode !== 0 ? pullUnicode(descriptor, asked, line, end)
                    : pullText(descriptor, asked, line);
                if (piece instanceof Promise)
                {
                    return piece.then(bytes=>(took(bytes, asked) ? next() : done));
                }
                if (!took(piece, asked))
                {
                    return done;
                }
            }
        };
        return next();
    };

    /**
     * A stream's read of a pipe whose bytes come as they are written: up to `limit` of them, a
     * line's when `line` says so, waiting for what is asked and for nothing past it. Answers how
     * many there were; fewer are the end.
     *
     * @param {Descriptor} descriptor @param {number} limit @param {boolean} line
     * @param {1 | 2} width  a character's bytes, in a binary read by lines
     * @param {(bytes: Uint8Array, at: number) => void} put
     * @returns {number | Promise<number>}
     */
    const pullArriving = (descriptor, limit, line, width, put)=>{
        const node = /** @type {HandlePipe} */ (descriptor.node);
        let done = 0;
        // Two where a CR has to know whether an LF follows it, or a character is two.
        let least = width;
        /** Whether another read follows this one. @param {Uint8Array} raw */
        const took = raw=>{
            const left = limit - done;
            const isEnd = raw.length < least;
            let at = 0;
            let filled = 0;
            let isDone = isEnd;
            if (!descriptor.text)
            {
                const even = isEnd ? raw.length : raw.length - raw.length % width;
                // cold: a pipe's reads are few.
                filled = at = Math.min(left, line ? lineEnd(raw.subarray(0, even), width) : even);
                isDone ||= line && endsLine(raw, filled, width);
            }
            while (descriptor.text && filled < left && at < raw.length)
            {
                const byte = raw[at];
                if (byte === CTRL_Z)
                {
                    descriptor.ended = isDone = true;
                    at = raw.length;
                    break;
                }
                if (byte === CR && at + 1 === raw.length && !isEnd)
                {
                    break;
                }
                const folded = byte === CR && raw[at + 1] === LF;
                raw[filled++] = folded ? LF : byte;
                at += folded ? 2 : 1;
                if (line && raw[filled - 1] === LF)
                {
                    isDone = true;
                    break;
                }
            }
            least = descriptor.text && at === 0 ? 2 : width;
            descriptor.position += at;
            filled > 0 && put(raw.subarray(0, filled), done); // cold: the same
            done += filled;
            return !isDone && done < limit;
        };
        /** @returns {number | Promise<number>} */
        const next = ()=>{
            for (;;)
            {
                const raw = node.read(descriptor.position, Math.max(least, limit - done), least);
                if (raw instanceof Promise)
                {
                    // cold: a wait for the writer.
                    return raw.then(bytes=>(took(bytes) ? next() : done));
                }
                if (!took(raw))
                {
                    return done;
                }
            }
        };
        return next();
    };

    /** cold: `pullArriving`, its bytes answered together: a pipe's reads are few.
     * @param {Descriptor} descriptor @param {number} limit @param {boolean} line
     * @param {1 | 2} width */
    const pullParts = (descriptor, limit, line, width)=>{
        /** @type {Uint8Array[]} */
        const parts = [];
        return settle(pullArriving(descriptor, limit, line, width,
            bytes=>void parts.push(bytes)), // cold: as it says
        count=>joined(parts, count)); // cold: the same
    };

    /**
     * A stretch of the file for a stream, from what the last one read when it
     * holds the stretch -- or holds the end of the file, when that read found
     * it and some of what it read is still unconsumed. Past that, the volume
     * is asked again, which is when a file that grew is seen to have.
     *
     * @param {Descriptor} descriptor @param {number} offset @param {number} length
     * @returns {Uint8Array | Promise<Uint8Array>}
     */
    const readAhead = (descriptor, offset, length)=>{
        const held = heldAhead(descriptor, offset, length);
        if (held)
        {
            return held;
        }
        // No room past the file's end but the byte that says it is the end.
        const rest = (host.files.sizeOf?.(descriptor.node) ?? Infinity) - offset + 1;
        const size = Math.max(length, Math.min(reachOf(descriptor, offset),
            Math.max(READ_AHEAD, rest)));
        const range = windowOf(descriptor, size);
        if (!range)
        {
            return host.files.read(descriptor.node, offset, length);
        }
        const guest = /** @type {import('../common/guest.js').Guest} */ (host.guest);
        descriptor.ahead = null;
        // Before the bytes: a change made since is told by it.
        host.rows?.looked(descriptor);
        return settle(host.files.readInto(descriptor.node, offset, size,
            (/** @type {Uint8Array} */ bytes, /** @type {number} */ from)=>{
                // A close or a larger request can retire the range during a fetch.
                if (descriptor.window === range)
                {
                    guest.setBytes(range.at + from, bytes);
                }
            }), (/** @type {number} */ count)=>{
            if (descriptor.window !== range)
            {
                return new Uint8Array(0);
            }
            descriptor.ahead = { offset, count, whole: count < size };
            descriptor.next = offset + count;
            return bytesAt(range.at, Math.min(length, count));
        });
    };

    /** A window's bytes where they lie, not to be kept. @param {number} at @param {number} length */
    const bytesAt = (at, length)=>
        /** @type {import('../common/guest.js').Guest} */ (host.guest).view(at, length);

    /** Whether a read goes on from those before: from where they ended, or from within what the
     * window has yet, as one whose size divides no window does at its end.
     * @param {Descriptor} descriptor @param {number} offset */
    const isOn = ({ ahead, next }, offset)=>offset === next
        || ahead !== null && offset > ahead.offset && offset < ahead.offset + ahead.count;

    /** How much is taken of the volume at a place: more than it was where the reads go on.
     * @param {Descriptor} descriptor @param {number} offset */
    const reachOf = (descriptor, offset)=>{
        descriptor.reach = isOn(descriptor, offset)
            ? Math.min(READ_FAR_AHEAD, Math.max(READ_AHEAD, descriptor.reach * FURTHER))
            : READ_AHEAD;
        return descriptor.reach;
    };

    /**
     * What the window holds of a stretch, where it holds it (or the end of
     * the file and some of it still unconsumed); null otherwise.
     *
     * @param {Descriptor} descriptor @param {number} offset @param {number} length
     */
    const heldAhead = (descriptor, offset, length)=>{
        const ahead = descriptor.ahead;
        if (ahead && ahead.count > READ_AHEAD && offset >= ahead.offset
            && (host.rows?.changed(descriptor) ?? true))
        {
            // As the runtime's own buffer, filled four kilobytes at a time, would have it.
            const had = Math.ceil((offset - ahead.offset) / READ_AHEAD) * READ_AHEAD;
            ahead.whole &&= had >= ahead.count;
            ahead.count = Math.min(had, ahead.count);
        }
        const end = ahead ? ahead.offset + ahead.count : 0;
        if (!ahead || !descriptor.window || !host.guest || offset < ahead.offset
            || !(offset + length <= end || (ahead.whole && offset < end)))
        {
            return null;
        }
        const first = offset - ahead.offset;
        return bytesAt(descriptor.window.at + first, Math.min(length, end - offset));
    };

    /**
     * The stream's buffer, a larger one where it has to be: null without room for it.
     * @param {Descriptor} descriptor @param {number} size
     */
    const windowOf = (descriptor, size)=>{
        if (descriptor.window && descriptor.window.size >= size && !host.rows?.isRead(descriptor))
        {
            return descriptor.window;
        }
        descriptor.window && descriptor.outgrown.push(descriptor.window.at);
        descriptor.ahead = null;
        const at = host.guest && host.heap ? host.heap.allocate(size) : 0;
        descriptor.window = at === 0 ? null : { at, size }; // cold: a few times a stream
        return descriptor.window;
    };

    /** @param {Descriptor} descriptor */
    const letGoOfWindow = descriptor=>{
        descriptor.window && descriptor.outgrown.push(descriptor.window.at);
        while (descriptor.outgrown.length > 0)
        {
            host.heap?.free(/** @type {number} */ (descriptor.outgrown.pop()));
        }
        descriptor.window = null;
        descriptor.ahead = null;
    };

    /**
     * readAhead, the bytes handed to `put` where they lie rather than
     * answered: what the stream read last, when it holds the start, and the
     * rest from the volume into `put` itself (`files.readInto`), a read of a
     * stretch the window would not hold whole taking no window of its own.
     * Answers how many bytes there were.
     *
     * @param {Descriptor} descriptor @param {number} offset @param {number} length
     * @param {(bytes: Uint8Array, at: number) => void} put
     * @returns {number | Promise<number>}
     */
    const readAheadInto = (descriptor, offset, length, put)=>{
        const held = heldAhead(descriptor, offset, length);
        if (held)
        {
            put(held, 0);
            return held.length;
        }
        // One half of what would be read ahead and more goes where it is wanted at once.
        if (length < READ_AHEAD || isOn(descriptor, offset)
            && length * 2 <= Math.min(READ_FAR_AHEAD, descriptor.reach * FURTHER))
        {
            return settle(readAhead(descriptor, offset, length), bytes=>{
                put(bytes, 0);
                return bytes.length;
            });
        }
        reachOf(descriptor, offset);
        descriptor.next = offset + length;
        return host.files.readInto(descriptor.node, offset, length, put);
    };

    /** Why not all was written: no room, or nobody at a pipe's other end.
     * @param {Descriptor} descriptor */
    const whyShort = ({ node })=>(node instanceof Pipe ? EPIPE : ENOSPC);

    /** @param {Descriptor} descriptor @param {Uint8Array} bytes */
    const store = (descriptor, bytes)=>{
        const written = writeAt(host.files, descriptor.node, descriptor.position, bytes);
        descriptor.position += written;
        descriptor.ahead = null;
        written < bytes.length && host.errno?.(whyShort(descriptor));
        return written;
    };

    /** The converter no write is in, kept for the next: calls are answered one at a time, and one
     * answered inside another's wait for room finds none here and makes its own.
     * @type {TextOutput | null} */
    let available = null;
    /** @type {Descriptor | null} */
    let translating = null;

    /**
     * @typedef {{ file: Descriptor, done: number, output: TextOutput | null,
     *     turns: boolean, from: number, taken: number, full: boolean, short: boolean }} Transfer
     *     `turns`: whether its text is turned; of the part lent now, `from`, where it is of all,
     *     and `taken`, how much is done with; `full`, `short`: how the last write ended
     * @param {Transfer} state @param {number} offset @param {Uint8Array} bytes
     */
    const transfer = (state, offset, bytes)=>{
        const file = state.file;
        if (!state.output && state.done !== offset)
        {
            return state;
        }
        // Not a part lent to be turned (`turns`): nothing is written while it is.
        if (!state.output && !state.turns && (!file.text || !bytes.includes(LF)))
        {
            state.done += store(file, bytes);
            return state;
        }
        if (!state.output)
        {
            state.output = available ?? new TextOutput(writeBlock);
            available = null;
            translating = file;
            state.output.begin(file.unicode ? file.encoding : 'ansi', !!file.unicode);
        }
        if (!state.output.short)
        {
            state.output.take(bytes);
        }
        return state;
    };
    /**
     * A part of a frame of the program's bytes, lent for this call alone: written from where it
     * lies, or its line ends turned into the output's block, which has room for it (`ready`).
     *
     * @param {Transfer} state @param {number} offset @param {Uint8Array} bytes
     */
    const takeLent = (state, offset, bytes)=>{
        const { file } = state;
        if (state.taken !== offset)
        {
            return state;
        }
        if (state.turns)
        {
            transfer(state, state.from + offset, bytes);
            state.taken += bytes.length;
        }
        else if (file.text && bytes.includes(LF))
        {
            state.turns = true;
        }
        else
        {
            try
            {
                const wrote = host.files.write(file.node, file.position + offset, bytes, true);
                state.taken += wrote;
                state.short = wrote < bytes.length;
            }
            catch (e){
                if (!diskFull(e))
                {
                    throw e;
                }
                state.full = true;
            }
        }
        return state;
    };
    /**
     * The program's bytes put a frame at a time, as WriteFile does: a write refused for room is
     * made again once it lets go of them, as the room is made of the program's own pages.
     *
     * @param {Transfer} state @param {import('../common/guest.js').Guest} guest
     * @param {number} address @param {number} length
     */
    const putGuest = (state, guest, address, length)=>{
        const { file } = state;
        const { files } = host;
        for (let done = 0, asked = 0; done < length;)
        {
            const piece = Math.min(length - done, FRAME - (address + done) % FRAME,
                state.turns ? TURNED : FRAME);
            // Written here, where nothing is lent.
            state.output?.ready(piece);
            state.taken = 0;
            state.from = done;
            state.full = state.short = false;
            const { turns } = state;
            guest.foldBytes(address + done, piece, takeLent, state);
            if (!turns)
            {
                file.position += state.taken;
                file.ahead = null;
                state.done += state.taken;
                files.putOwed?.(file.node);
            }
            done += state.taken;
            if (state.short || state.output?.short)
            {
                state.short && host.errno?.(whyShort(file));
                break;
            }
            asked = state.full && state.taken === 0 ? asked + 1 : 0;
            if (state.full && !roomAgain(files, file.node, asked))
            {
                host.errno?.(ENOSPC);
                break;
            }
        }
    };
    /** @param {Uint8Array} bytes */
    const writeBlock = bytes=>store(/** @type {Descriptor} */ (translating), bytes);

    /**
     * Binary data and text with no LF pass straight through. A conversion
     * keeps only its partial unit and a bounded block, even for an odd address.
     * @param {Descriptor} file @param {number} length
     * @param {Uint8Array | import('../common/guest.js').Guest} source @param {number} [address]
     */
    const putFile = (file, length, source, address = 0)=>{
        /** @type {Transfer} */
        const state = { file, done: 0, output: null, turns: !!file.unicode, from: 0,
            taken: 0, full: false, short: false };
        const before = translating;
        try
        {
            if (file.append)
            {
                file.position = sizeOf(file);
            }
            if (source instanceof Uint8Array)
            {
                transfer(state, 0, source);
            }
            else
            {
                putGuest(state, source, address, length);
            }
            return state.done + (state.output?.finish() ?? 0);
        }
        finally
        {
            translating = before;
            if (state.output)
            {
                available = state.output;
            }
        }
    };

    return {
        /**
         * The descriptor a number is, or null for one not open -- or whose
         * file closed under it.
         *
         * @param {number} fd @returns {Descriptor | null}
         */
        get: fd=>{
            host.rows?.take(fd | 0);
            const descriptor = table.get(fd | 0) ?? null;
            return descriptor && alive(descriptor) ? descriptor : null;
        },

        /** A stream's place is the host's again. @param {number} fd */
        take: fd=>host.rows?.take(fd),

        /**
         * The guest reads a stream by itself from here on, until `take`: why it does not, or ''.
         *
         * @param {{ fd: number, record: number, pushback: number[] }} stream
         * @returns {string}
         */
        lend(stream){
            const descriptor = table.get(stream.fd);
            if (!host.rows || !descriptor || descriptor.node === null
                || descriptor.node instanceof OwnNode)
            {
                return 'no file';
            }
            if (descriptor.outgrown.length > MOST_OUTGROWN)
            {
                return 'a thread ended within its call';
            }
            // Whoever else holds its file moves the one position with no word to the row.
            return descriptor.handle !== 0 || (descriptor.file.others ?? 0) > 0
                ? 'the file has another holder'
                : descriptor.unicode !== 0 || !descriptor.read ? 'how it is open'
                    : descriptor.ended ? 'the end of a text'
                        : host.rows.lend(stream.fd, stream, descriptor);
        },

        /** Why a stream's read of `bytes` is the host's where the guest had the stream.
         * @param {{ fd: number }} stream @param {number} bytes */
        whyPast(stream, bytes){
            const descriptor = table.get(stream.fd);
            const names = descriptor && isOn(descriptor, descriptor.position) ? READ_ON
                : READ_ELSEWHERE;
            let size = 0;
            while (bytes > ASKED[size])
            {
                size++;
            }
            return names[size];
        },

        /** Whether descriptors and kernel32 handles can be made of each other. */
        handles: host.handles !== undefined,

        /**
         * Opens a file and answers with the lowest number free, or -1 with
         * errno saying why: the name is not there, it is and was to be made
         * new, or it is and cannot be opened this way. In a Unicode
         * translation the answer waits for the file's mark, when that is
         * still on its way.
         *
         * @param {string} path @param {OpenRequest} request
         * @returns {number | Promise<number>}
         */
        open(path, request){
            const { share = SH_DENYNO } = request;
            if (!SHARES.includes(share))
            {
                fail(EINVAL);
                return -1;
            }
            const fd = lowestFree();
            if (fd < 0)
            {
                return -1;
            }
            const text = request.text ?? ((host.fmode?.() ?? 0) & O_BINARY) === 0;
            const device = deviceOpenedBy(path, host.files.deviceOf, request.write);
            if (device !== null)
            {
                // No mark is written to a device, and none is there to be read.
                const settings = { append: request.append, text, unicode: request.unicode };
                table.set(fd, device === 'nul' ? over({ node: new NullDevice(), path: '',
                    position: 0, read: request.read, write: request.write }, settings)
                    : onConsole(device, settings));
                mirror(fd);
                return fd;
            }
            const node = path === '' ? null : host.files.open(path, {
                read: request.read, write: request.write, create: request.create,
                truncate: request.truncate, failIfExists: request.exclusive,
                shareRead: share === SH_DENYWR || share === SH_DENYNO
                    || share === SH_SECURE && !request.write,
                shareWrite: share === SH_DENYRD || share === SH_DENYNO,
            });
            if (!node)
            {
                const there = path !== '' && host.files.stat(path);
                fail(!there ? ENOENT : (request.exclusive ? EEXIST : EACCES));
                return -1;
            }
            const file = { node, path, position: 0, read: request.read, write: request.write,
                ...request.sequential ? { sequential: true } : {} };
            const descriptor = over(file, {
                append: request.append,
                text,
                temporary: request.temporary,
                unicode: request.unicode,
            });
            table.set(fd, descriptor);
            mirror(fd);
            return descriptor.unicode === 0 ? fd : settle(markFile(descriptor), ok=>{
                if (ok)
                {
                    return fd;
                }
                this.close(fd);
                fail(ENOSPC);
                return -1;
            });
        },

        /**
         * The kernel32 handle a descriptor's file is: the standard handle for
         * the console, and for a file the one it was made from or first
         * asked for, filed then. From then on the handle is what holds the
         * file open, so the descriptor closes through it.
         *
         * @param {Descriptor} descriptor
         */
        handleOf(descriptor){
            if (descriptor.handle === 0 && host.handles)
            {
                // cold: once a descriptor, and so is the next.
                for (const [fd, held] of table)
                {
                    held === descriptor && host.rows?.take(fd);
                }
                descriptor.handle = host.handles.open(descriptor.file);
                // cold: once a descriptor.
                for (const [fd, held] of table)
                {
                    if (held === descriptor)
                    {
                        mirror(fd);
                    }
                }
            }
            return descriptor.handle;
        },

        /**
         * A descriptor on a kernel32 handle, which the descriptor owns from
         * then on: the lowest number free, or -1 with EBADF for a handle
         * that is not an open file. A standard handle is the console.
         *
         * @param {number} handle
         * @param {{ text: boolean, append: boolean, unicode: number }} settings
         */
        adopt(handle, settings){
            const standard = handle === HANDLE_STDIN || handle === HANDLE_STDOUT
                || handle === HANDLE_STDERR;
            const file = standard ? null : host.handles?.file(handle) ?? null;
            if (!standard && !file)
            {
                fail(EBADF);
                return -1;
            }
            if (file?.node instanceof HandlePipe && settings.unicode !== 0)
            {
                host.divergence?.('_open_osfhandle', 'a pipe\'s bytes are not turned into UTF-16');
                fail(EINVAL);
                return -1;
            }
            const fd = lowestFree();
            if (fd >= 0)
            {
                table.set(fd, file
                    ? over(file, { ...settings, handle })
                    : onConsole(handle, settings));
                mirror(fd);
            }
            return fd;
        },

        /**
         * A pipe's two ends, the reading one first, at the lowest numbers
         * free; null with EMFILE when there are not two.
         *
         * @param {number} flags  `_O_TEXT`, `_O_BINARY` or neither, `_O_NOINHERIT`.
         * @returns {[number, number] | null}
         */
        pipe(flags){
            const settings = {
                text: (flags & O_TEXT) !== 0
                    || ((flags & O_BINARY) === 0 && ((host.fmode?.() ?? 0) & O_BINARY) === 0),
                inherit: (flags & O_NOINHERIT) === 0,
            };
            const pipe = new Pipe();
            const ends = [true, false].map(reading=>{
                const fd = lowestFree();
                if (fd < 0)
                {
                    return -1;
                }
                const end = over({ node: pipe, path: '', position: 0, read: reading,
                    write: !reading }, { text: settings.text });
                end.inherit = settings.inherit;
                table.set(fd, end);
                return fd;
            });
            if (ends.includes(-1))
            {
                ends.filter(fd=>fd >= 0).forEach(fd=>this.close(fd));
                fail(EMFILE);
                return null;
            }
            ends.forEach(mirror);
            return /** @type {[number, number]} */ (ends);
        },

        /**
         * Gives a descriptor back, closing its file: through its handle when
         * it has one, which answers false when the program closed that handle
         * itself. The console's three stay: they are the runtime's, and a
         * program that closes one to silence it still has its standard
         * streams. A temporary file is removed when the descriptor that asked
         * for that closes, which with one descriptor on the file, the usual
         * case, is the last.
         *
         * @param {number} fd @returns {boolean} false for a number not open
         */
        close(fd){
            const number = fd | 0;
            host.rows?.take(number);
            const descriptor = table.get(number);
            if (!descriptor)
            {
                return false;
            }
            if (number < STANDARD_DESCRIPTORS && descriptor.console !== undefined)
            {
                return true;
            }
            // A file `_dup2` or freopen put on a standard number closes, and the
            // number is the console's again.
            if (number < STANDARD_DESCRIPTORS)
            {
                table.set(number, onConsole(STANDARD_HANDLES[number], { text: true }));
            }
            else
            {
                table.delete(number);
            }
            mirror(number);
            if (descriptor.console !== undefined)
            {
                return true;
            }
            if (descriptor.file.others)
            {
                descriptor.file.others--;
            }
            const live = alive(descriptor);
            if (live && descriptor.handle !== 0)
            {
                host.handles?.close(descriptor.handle);
            }
            else if (live)
            {
                host.files.close(descriptor.node);
            }
            if (descriptor.temporary)
            {
                host.files.remove(descriptor.path);
            }
            letGoOfWindow(descriptor);
            return live;
        },

        /**
         * A second descriptor on what `fd` has open, sharing its position, as
         * `_dup` and `_dup2` make one: the lowest number free, or `onto`,
         * closing what was there first -- a standard number included, which
         * is how a program sends its output to a file. -1 with EBADF for a
         * number not open or a target out of range.
         *
         * @param {number} fd @param {number} [onto]
         */
        duplicate(fd, onto){
            host.rows?.take(fd | 0);
            const source = table.get(fd | 0);
            const outOfReach = onto !== undefined
                && ((onto | 0) < 0 || (onto | 0) >= MAX_DESCRIPTORS);
            if (!source || outOfReach)
            {
                fail(EBADF);
                return -1;
            }
            if (onto !== undefined && (onto | 0) === (fd | 0))
            {
                return fd | 0;
            }
            const target = onto === undefined ? lowestFree() : onto | 0;
            if (target < 0)
            {
                return -1;
            }
            if (table.has(target))
            {
                this.close(target);
            }
            // Each descriptor holds the file once: a copy takes a hold of its
            // own, which its close gives back.
            if (source.console === undefined)
            {
                host.files.retain?.(source.node);
            }
            source.file.others = (source.file.others ?? 0) + 1;
            const copy = over(source.file, {
                append: source.append, text: source.text, unicode: source.unicode,
                console: source.console, handle: source.console === undefined ? 0 : source.handle,
            });
            copy.encoding = source.encoding;
            table.set(target, copy);
            mirror(target);
            return target;
        },

        /**
         * Closes every descriptor but the console's three, as the end of the
         * process closes every handle it held, however it ended: a temporary
         * file goes then if it has not gone before.
         */
        closeAll(){
            for (const fd of [...table.keys()].filter(number=>number >= STANDARD_DESCRIPTORS))
            {
                this.close(fd);
            }
        },

        /**
         * `__pioinfo` as the image starts with it: the first block's pointer,
         * filled by the loader, and the block with every descriptor open now.
         */
        /** @param {IoinfoLayout} layout */
        ioinfoBytes(layout){
            const blocks = IOINFO.BLOCKS * widthOf(layout);
            const bytes = new Uint8Array(blocks + IOINFO.BLOCK * layout.SIZE);
            const view = bufferPort(bytes);
            for (let fd = 0; fd < IOINFO.BLOCK; fd++)
            {
                writeEntry(fd, layout, view, blocks + fd * layout.SIZE);
            }
            return bytes;
        },

        size: sizeOf,

        /**
         * Moves the position. A seek ends a ^Z's end of data and lets go of
         * what a stream read ahead, so a stream that seeks back reads the
         * file as it is now.
         *
         * @param {Descriptor} descriptor @param {number} position
         */
        seek(descriptor, position){
            descriptor.position = position;
            descriptor.ended = false;
            descriptor.ahead = null;
        },

        /**
         * pull of all `limit` bytes or a whole line, handed to `put` rather
         * than answered: a binary descriptor's where they lie (a stream's
         * window or the volume's own), so a caller that copies them on (into
         * guest memory) copies them once, folded text a bounded piece at a
         * time. `once` takes no more of a Unicode file than one read of
         * `limit` would. Answers how many bytes there were.
         *
         * @param {Descriptor} descriptor @param {number} limit
         * @param {(bytes: Uint8Array, at: number) => void} put
         * @param {{ line?: boolean, units?: boolean, once?: boolean }} [how]
         * @returns {number | Promise<number>}
         */
        pullInto(descriptor, limit, put, { line = false, units = false, once = false } = {}){
            if (descriptor.node === null || descriptor.ended || limit <= 0)
            {
                return 0;
            }
            if (descriptor.node instanceof HandlePipe)
            {
                return pullArriving(descriptor, limit, line, units ? 2 : 1, put);
            }
            if (descriptor.text || descriptor.unicode !== 0)
            {
                return pullPieces(descriptor, limit, line, put,
                    once ? descriptor.position + unicodeSpan(descriptor, limit) : undefined);
            }
            if (line)
            {
                return settle(this.pull(descriptor, limit, true, units),
                    bytes=>handed(bytes, put));
            }
            return settle(readAheadInto(descriptor, descriptor.position, limit, put), count=>{
                descriptor.position += count;
                return count;
            });
        },

        /**
         * Up to `limit` bytes as a stream reads them, stopping after a line
         * feed when `line` says so. Only what comes back is consumed, so the
         * position stays the offset of the next byte the program has not
         * seen; in text mode the bytes are folded (`pullText`), and in a
         * Unicode translation they are the program's UTF-16. `units` says
         * the caller reads a binary file as UTF-16, so a line ends after an
         * LF unit rather than after an LF byte.
         *
         * The answer may be the stream's read-ahead itself: read, never
         * written, and done with before the descriptor is read again.
         *
         * @param {Descriptor} descriptor @param {number} limit @param {boolean} line
         * @param {boolean} [units]
         * @returns {Uint8Array | Promise<Uint8Array>}
         */
        pull(descriptor, limit, line, units = false){
            if (descriptor.node === null || descriptor.ended || limit <= 0)
            {
                return new Uint8Array(0);
            }
            if (descriptor.node instanceof HandlePipe)
            {
                return pullParts(descriptor, limit, line, units ? 2 : 1);
            }
            if (!descriptor.text && descriptor.unicode === 0)
            {
                return settle(readAhead(descriptor, descriptor.position, limit), raw=>{
                    const taken = line ? raw.subarray(0, lineEnd(raw, units ? 2 : 1)) : raw;
                    descriptor.position += taken.length;
                    return taken;
                });
            }
            return descriptor.unicode !== 0 ? pullUnicode(descriptor, limit, line)
                : pullText(descriptor, limit, line);
        },

        /**
         * Writes at the position -- at the end first when the descriptor
         * appends -- and answers with how many of the caller's bytes were
         * stored whole; in text mode each LF goes out as CR LF. In a Unicode
         * translation the caller's bytes are UTF-16, kept in the file's
         * encoding, and on the console they are the characters they spell.
         *
         * @param {Descriptor} descriptor @param {Uint8Array} bytes
         */
        put(descriptor, bytes){
            if (descriptor.node === null)
            {
                host.write?.(/** @type {number} */ (descriptor.console), descriptor.unicode === 0
                    ? decodeAnsi(bytes)
                    : textOfUnits(unitsOf(bytes)));
                return bytes.length;
            }
            return putFile(descriptor, bytes.length, bytes);
        },

        /**
         * @param {Descriptor} descriptor @param {import('../common/guest.js').Guest} guest
         * @param {number} address @param {number} length
         */
        putGuest(descriptor, guest, address, length){
            if (descriptor.node === null)
            {
                const text = guest.text(address, descriptor.unicode !== 0, length, true);
                host.write?.(/** @type {number} */ (descriptor.console), text);
                return length;
            }
            return putFile(descriptor, length, guest, address);
        },
    };
}

/**
 * @typedef {Object} IoHost
 * @property {import('../common/guest.js').Guest} guest  The process's memory, read
 *           and written in place at its pointer width (`host.guest`).
 * @property {any} files  The volume: stat and currentDirectory, besides what
 *           the descriptors use.
 * @property {(code: number) => void} [errno]
 * @property {(code: number) => void} [doserrno]  Where the system's reason goes.
 * @property {(api: string, detail: string) => void} [divergence]
 *           Where a call refuses what real Windows would have done.
 * @property {(values: Record<string, number>) => void} [setRegisters]
 *           Where the high half of an __int64 answer goes: EDX.
 * @property {() => number} [systemTimeMs]  The guest's wall clock, for a
 *           time stamp the caller leaves to "now".
 */

/**
 * @param {IoHost} host
 * @param {Descriptors} descriptors
 */
export function createIoFunctions(host, descriptors){
    const { guest } = host;
    /**
     * A 64-bit process, whose time_t is an __int64: there `_stat` is
     * `_stat64i32`, `_stati64` `_stat64`, `_utime` `_utime64`, as its
     * msvcrt.dll exports them and the headers name them (Wine's win64 spec
     * entries).
     */
    const time64 = guest.pointerSize === 8;
    /** Bytes of a time in `_utime`'s and `_futime`'s structure. */
    const timeBytes = time64 ? 8 : 4;
    /**
     * A path argument, ANSI or UTF-16, as far as MAX_STRING reaches.
     *
     * @param {number} path @param {boolean} wide
     */
    const pathText = (path, wide)=>guest.text(wholeAddress(path), wide, MAX_STRING);
    /** @param {number} code */
    const fail = code=>{
        host.errno?.(code);
    };

    /**
     * A read or a write the descriptor refuses: EBADF, and for one open the
     * other way the system's own reason in `_doserrno`, ERROR_ACCESS_DENIED,
     * as ReadFile on a handle without the access answers.
     *
     * @param {Descriptor | undefined | null} descriptor
     */
    const refuse = descriptor=>{
        fail(EBADF);
        if (descriptor)
        {
            host.doserrno?.(ERROR_ACCESS_DENIED);
        }
    };

    /** @param {number} milliseconds */
    const seconds = milliseconds=>Math.floor((milliseconds ?? 0) / 1000) >>> 0;

    /**
     * The descriptor of a file, which has a position and a size; null with
     * EBADF for a number not open and for the console, which has neither.
     *
     * @param {number} fd
     */
    const fileAt = fd=>{
        const descriptor = descriptors.get(fd | 0);
        if (!descriptor || descriptor.node === null)
        {
            fail(EBADF);
            return null;
        }
        return descriptor;
    };

    /**
     * What `_open` and its relatives do with a name and the flags.
     *
     * @param {number} path @param {number} oflag  Both as the guest passed them.
     * @param {boolean} wide  Whether the name is UTF-16.
     * @param {number} [share]
     */
    const openNamed = (path, oflag, wide, share)=>{
        const flags = wholeAddress(oflag);
        const access = flags & O_ACCMODE;
        if (wholeAddress(path) === 0 || access === O_ACCMODE)
        {
            fail(EINVAL);
            return -1;
        }
        return descriptors.open(pathText(path, wide), {
            read: access !== O_WRONLY,
            write: access === O_WRONLY || access === O_RDWR,
            create: (flags & O_CREAT) !== 0,
            truncate: (flags & O_TRUNC) !== 0,
            exclusive: (flags & (O_CREAT | O_EXCL)) === (O_CREAT | O_EXCL),
            append: (flags & O_APPEND) !== 0,
            text: (flags & O_BINARY) !== 0 ? false : ((flags & O_TEXT) !== 0 ? true : null),
            temporary: (flags & O_TEMPORARY) !== 0,
            // _O_SEQUENTIAL wins over _O_RANDOM, said together.
            sequential: (flags & O_SEQUENTIAL) !== 0,
            unicode: (flags & O_BINARY) !== 0 ? 0 : unicodeOf(flags),
            share,
        });
    };

    let umask = 0;

    /**
     * Cuts an open file or grows it with zeroes; its position stays. 0, or the errno.
     *
     * @param {number} fd @param {number} size
     */
    const resize = (fd, size)=>{
        const descriptor = fileAt(fd);
        if (!descriptor)
        {
            return EBADF;
        }
        const code = !descriptor.write ? EBADF : size < 0 ? EINVAL
            : truncateTo(host.files, descriptor.node, size) ? 0 : ENOSPC;
        if (code !== 0)
        {
            fail(code);
            return code;
        }
        descriptor.ahead = null;
        return 0;
    };

    /**
     * Fills a whole record of the `struct _stat` family, so no field keeps
     * what the caller's buffer held, each as wide as its layout declares it.
     * The volume keeps one time per file, the last write, and it stands for
     * all three.
     *
     * @param {number} address
     * @param {{ device: number, mode: number, size: number, modified: number }} entry
     * @param {StatLayout} layout
     */
    const writeStat = (address, entry, layout)=>{
        const bytes = new Uint8Array(layout.SIZE);
        const view = bufferPort(bytes);
        write(view, 0, layout, 'st_dev', entry.device);
        write(view, 0, layout, 'st_mode', entry.mode);
        write(view, 0, layout, 'st_nlink', 1);
        write(view, 0, layout, 'st_rdev', entry.device);
        write(view, 0, layout, 'st_size', entry.size);
        const time = seconds(entry.modified);
        for (const field of ['st_atime', 'st_mtime', 'st_ctime'])
        {
            write(view, 0, layout, field, time);
        }
        guest.setBytes(wholeAddress(address), bytes);
    };

    /**
     * The body `_lseek` and `_lseeki64` share: the new position; -1 with
     * EINVAL for an origin that is not one or a position before the start,
     * EBADF for a number that is not a file.
     *
     * @param {number} fd @param {number} offset @param {number} origin
     */
    const seekTo = (fd, offset, origin)=>{
        const descriptor = fileAt(fd);
        if (!descriptor)
        {
            return -1;
        }
        const base = origin === SEEK_SET ? 0
            : origin === SEEK_CUR ? descriptor.position
                : origin === SEEK_END ? descriptors.size(descriptor) : -1;
        const position = base + offset;
        if (base < 0 || position < 0)
        {
            fail(EINVAL);
            return -1;
        }
        descriptors.seek(descriptor, position);
        return position;
    };

    /**
     * An __int64 answer: the high half to EDX, the low half returned for EAX.
     *
     * @param {number} value
     */
    const int64Answer = value=>{
        const bits = BigInt.asUintN(64, BigInt(value));
        host.setRegisters?.({ edx: Number(bits >> 32n) });
        return Number(bits & 0xffffffffn);
    };

    /**
     * The body `_fstat` and `_fstati64` share. A file is a regular file
     * anyone may read and write, on device 0; a console descriptor is a
     * character device whose device is its number.
     *
     * @param {number} fd @param {number} buffer
     * @param {StatLayout} layout
     */
    const statDescriptor = (fd, buffer, layout)=>{
        const descriptor = descriptors.get(fd | 0);
        if (!descriptor)
        {
            fail(EBADF);
            return -1;
        }
        if (wholeAddress(buffer) === 0)
        {
            fail(EINVAL);
            return -1;
        }
        if (isCharacterDevice(descriptor))
        {
            writeStat(buffer, { device: fd | 0, mode: S_IFCHR, size: 0, modified: 0 }, layout);
            return 0;
        }
        if (descriptor.node instanceof Pipe)
        {
            writeStat(buffer, { device: fd | 0, mode: S_IFIFO,
                size: descriptor.node.available(descriptor.position), modified: 0 }, layout);
            return 0;
        }
        const entry = host.files.stat(descriptor.path);
        writeStat(buffer, {
            device: 0, mode: S_IFREG | ALL_READ | ALL_WRITE,
            size: entry?.size ?? 0, modified: entry?.modified ?? 0,
        }, layout);
        return 0;
    };

    /**
     * The file a path names, as `_stat` reads the name, or null for none.
     *
     * @param {number} path @param {boolean} wideName
     */
    const namedFile = (path, wideName)=>{
        if (wholeAddress(path) === 0)
        {
            return null;
        }
        const name = pathText(path, wideName).replace(/ +$/, '');
        return name !== '' && host.files.stat(name) ? name : null;
    };

    /**
     * A file's modification time set, from the times given or the clock:
     * the volume keeps one time per file, the modification time, and the
     * access time is accepted as the volume has none to keep it in.
     *
     * @param {string | null} name @param {number} times
     * @param {4 | 8} width  bytes of a time in the structure
     * @param {number} [missing]  errno when there is no such file
     */
    const stamp = (name, times, width, missing = ENOENT)=>{
        if (name === null)
        {
            fail(missing);
            return -1;
        }
        let stampSeconds = Math.floor((host.systemTimeMs?.() ?? Date.now()) / 1000);
        if (wholeAddress(times) !== 0)
        {
            // The modification time, after the access time.
            const at = wholeAddress(times) + width;
            stampSeconds = width === 8 ? Number(guest.i64(at)) : guest.i32(at);
            if (stampSeconds < 0)
            {
                fail(EINVAL);
                return -1;
            }
        }
        if (!host.files.setModified)
        {
            host.divergence?.('_utime', 'the volume keeps no time stamps');
            return 0;
        }
        host.files.setModified(name, stampSeconds * 1000);
        return 0;
    };

    /**
     * A name's record: -1 and ENOENT for one not there, a bare "C:", or one with a separator
     * after it but a drive's root - and, `separated`, a directory, to the universal runtime
     * (Wine's ucrtbase:misc). Trailing spaces are no part of it. The device is the drive's number.
     *
     * @param {number} path @param {number} buffer @param {StatLayout} layout
     * @param {boolean} [wideName]  The path a wide string. @param {boolean} [separated]
     */
    const statPath = (path, buffer, layout, wideName = false, separated = false)=>{
        if (wholeAddress(path) === 0 || wholeAddress(buffer) === 0)
        {
            fail(EINVAL);
            return -1;
        }
        const name = pathText(path, wideName).replace(/ +$/, '');
        const bare = /^[A-Za-z]:$/.test(name);
        const trailing = /[\\/]$/.test(name) && !/^[A-Za-z]:[\\/]$/.test(name);
        const entry = bare || trailing && !separated || name === '' ? null
            : host.files.stat(trailing ? name.replace(/[\\/]+$/, '') : name);
        if (!entry || trailing && !entry.isDirectory)
        {
            fail(ENOENT);
            return -1;
        }
        const drive = /^[A-Za-z]:/.test(name) ? name : host.files.currentDirectory();
        const mode = entry.isDirectory
            ? S_IFDIR | ALL_READ | ALL_WRITE | ALL_EXEC
            : S_IFREG | ALL_READ | ALL_WRITE | (EXECUTABLE.test(name) ? ALL_EXEC : 0);
        writeStat(buffer, {
            device: drive.toUpperCase().charCodeAt(0) - 0x41,
            mode, size: entry.size ?? 0, modified: entry.modified ?? 0,
        }, layout);
        return 0;
    };

    /**
     * `_stat`, its wide twin and `_fstat`, by the size and the times the record has. The bare
     * names are the process's time_t: a 64-bit msvcrt.dll's is an __int64.
     *
     * @param {boolean} separated  as `statPath` has it
     */
    const stats = separated=>Object.fromEntries(STATS.flatMap(([suffix, record, record64])=>{
        const layout = STAT[time64 ? record64 : record];
        const tail = `struct _stat${suffix} *buffer)`;
        const [narrow, wide, open] = ['_stat', '_wstat', '_fstat'].map(name=>name + suffix);
        return [
            [narrow, cdecl(`int ${narrow}(const char *path, ${tail}`,
                ([path, buffer])=>statPath(path, buffer, layout, false, separated), -1)],
            [wide, cdecl(`int ${wide}(const wchar_t *path, ${tail}`,
                ([path, buffer])=>statPath(path, buffer, layout, true, separated), -1)],
            [open, cdecl(`int ${open}(int fd, ${tail}`,
                ([fd, buffer])=>statDescriptor(fd, buffer, layout), -1)],
        ];
    }));

    /**
     * What `_read` delivers in text mode from `raw`, the bytes it read: CR LF
     * folds to LF and a ^Z ends the data. A CR that is the last byte read is
     * decided by the byte after it -- see `_read`.
     *
     * @param {Uint8Array} raw  The volume's answer, the caller's own: folded
     *        in place, each byte written no further on than it was read.
     */
    const fold = raw=>{
        let filled = 0;
        for (let at = 0; at < raw.length; at++)
        {
            const byte = raw[at];
            if (byte === CTRL_Z)
            {
                return { filled, ended: true, trailingCr: false };
            }
            if (byte === CR && at + 1 === raw.length)
            {
                return { filled, ended: false, trailingCr: true };
            }
            if (byte !== CR || raw[at + 1] !== LF)
            {
                raw[filled++] = byte;
            }
        }
        return { filled, ended: false, trailingCr: false };
    };

    /**
     * `_read` in text mode: `wanted` bytes of the file folded and handed to
     * `put`, the program's count answered. A file is read a piece at a time,
     * so what is held does not grow with the count; a pipe is asked once.
     *
     * @param {Descriptor} descriptor @param {number} wanted
     * @param {(bytes: Uint8Array, at: number) => void} put
     * @returns {number | Promise<number>}
     */
    const readText = (descriptor, wanted, put)=>{
        const { node, position: start } = descriptor;
        const most = node instanceof Pipe ? wanted : TEXT_PIECE;
        let taken = 0;
        let stored = 0;
        /** @param {Uint8Array} bytes @param {number} consumed */
        const deliver = (bytes, consumed)=>{
            if (bytes.length > 0)
            {
                put(bytes, stored);
            }
            stored += bytes.length;
            taken += consumed;
        };
        const finish = ()=>{
            descriptor.position = start + taken;
            return stored;
        };
        /**
         * The count answered, or null where another piece follows.
         *
         * @param {Uint8Array} raw @param {number} asked
         * @returns {number | Promise<number> | null}
         */
        const take = (raw, asked)=>{
            const { filled, ended, trailingCr } = fold(raw);
            const whole = raw.subarray(0, filled);
            const last = raw.length < asked || taken + raw.length === wanted;
            if (ended)
            {
                // What was asked for is read all the same, though nothing past the ^Z is data.
                deliver(whole, raw.length);
                taken = Math.max(taken, Math.min(wanted, descriptors.size(descriptor) - start));
                descriptor.ended = true;
                return finish();
            }
            if (!trailingCr || !last)
            {
                // A CR a piece ends on starts the next one.
                deliver(whole, raw.length - (trailingCr ? 1 : 0));
                return last ? finish() : null;
            }
            // A CR the read ended on is looked past: before an LF the two are
            // the LF. A file's read takes it only when the CR was all it
            // read, Windows' own answer; a pipe's always, the runtime having
            // kept the byte it looked at aside.
            return settle(host.files.read(node, start + taken + raw.length, 1), next=>{
                const folds = next.length === 1 && next[0] === LF;
                const takes = !folds || stored + filled === 0 || node instanceof Pipe;
                raw[filled] = folds ? LF : CR;
                deliver(raw.subarray(0, filled + (takes ? 1 : 0)),
                    raw.length + (folds && takes ? 1 : 0));
                return finish();
            });
        };
        /** @returns {number | Promise<number>} */
        const next = ()=>{
            for (;;)
            {
                const asked = Math.min(most, wanted - taken);
                const raw = host.files.read(node, start + taken, asked);
                if (raw instanceof Promise)
                {
                    return raw.then(bytes=>take(bytes, asked) ?? next());
                }
                const answer = take(raw, asked);
                if (answer !== null)
                {
                    return answer;
                }
            }
        };
        return next();
    };

    /**
     * The two calls that cross between descriptors and kernel32's handles,
     * exported only where the handle table is reachable: without it a handle
     * handed out would be one no kernel32 call knows.
     */
    const osHandles = descriptors.handles
        ? {
            /**
             * The handle a descriptor's file is -- one ReadFile, SetEndOfFile
             * or CreateFileMapping take, at the descriptor's own position --
             * which stays the descriptor's to close. INVALID_HANDLE_VALUE with
             * EBADF for a number not open (Wine's msvcrt test_get_osfhandle).
             */
            _get_osfhandle: cdecl('intptr_t _get_osfhandle(int fd)', ([fd])=>{
                const descriptor = descriptors.get(fd | 0);
                if (!descriptor)
                {
                    fail(EBADF);
                    return INVALID_HANDLE_VALUE;
                }
                return descriptors.handleOf(descriptor);
            }),

            /**
             * A descriptor on a handle, which it owns from then on: `_close`
             * closes the handle, and a second descriptor on it finds it closed
             * (Wine's msvcrt test__open_osfhandle and test_close). Binary
             * unless `_O_TEXT` or a Unicode translation is named, which
             * writes no mark into a file the handle already has; the access
             * is the handle's. -1 with EBADF for a handle that is not an
             * open file.
             */
            _open_osfhandle: cdecl(
                'int _open_osfhandle(intptr_t osfhandle, int flags)',
                ([handle, flags])=>descriptors.adopt(lowDword(handle) >>> 0, {
                    text: ((flags >>> 0) & O_TEXT) !== 0,
                    append: ((flags >>> 0) & O_APPEND) !== 0,
                    unicode: unicodeOf(flags >>> 0),
                })),
        }
        : {};

    const duplicates = {
        /**
         * A pipe, its reading end in `pfds[0]` and its writing end in
         * `pfds[1]`, in the mode asked or `_fmode`'s; the size is a hint
         * about buffering and bounds nothing. -1 with EINVAL for no array,
         * EMFILE when two numbers are not free.
         */
        _pipe: cdecl('int _pipe(int *pfds, unsigned int psize, int textmode)', ([fds, , mode])=>{
            if (wholeAddress(fds) === 0)
            {
                fail(EINVAL);
                return -1;
            }
            const ends = descriptors.pipe(mode >>> 0);
            if (!ends)
            {
                return -1;
            }
            guest.set32s(wholeAddress(fds), ends);
            return 0;
        }),

        /** A second descriptor on the same file, its position shared. */
        _dup: cdecl('int _dup(int fd)', ([fd])=>descriptors.duplicate(fd)),

        /**
         * `fd2` made a second descriptor on `fd1`'s file, closing what it
         * had: 0, or -1 with EBADF for either number out of reach.
         */
        _dup2: cdecl(
            'int _dup2(int fd1, int fd2)',
            ([fd, onto])=>(descriptors.duplicate(fd, onto) < 0 ? -1 : 0)),
    };

    const ioinfoEntry = IOINFO_LAYOUTS.msvcrt.at(guest.pointerSize);
    const ioinfo = {
        __pioinfo: ioinfoExport(descriptors, ioinfoEntry),
        /**
         * ioinfo __badioinfo
         *
         * Data: the entry the runtime's own macros read for a descriptor out
         * of range -- no handle, text mode, not open.
         */
        __badioinfo: {
            data: ()=>{
                const bytes = new Uint8Array(ioinfoEntry.SIZE);
                write(bufferPort(bytes), 0, ioinfoEntry, 'osfhnd', INVALID_HANDLE_VALUE);
                bytes[ioinfoEntry.wxflag] = WX_TEXT;
                return bytes;
            },
        },
    };

    return {
        ...osHandles,
        ...ioinfo,
        ...duplicates,

        /**
         * The permission argument only marks a new file read-only on Windows,
         * and the volume keeps no such bit, so it is read and not used.
         */
        _open: variadic(
            'int _open(const char *filename, int oflag, ...)',
            ([path, oflag])=>openNamed(path, oflag, false), 1),

        /**
         * `_open` creating or truncating the file, for reading and writing, in
         * `_fmode`'s translation. `pmode` would mark a new file read-only, a
         * bit the volume does not keep.
         */
        _creat: cdecl(
            'int _creat(const char *filename, int pmode)',
            ([path])=>openNamed(path, O_CREAT | O_TRUNC | O_RDWR, false)),

        /** `_creat`, wide. */
        _wcreat: cdecl(
            'int _wcreat(const wchar_t *filename, int pmode)',
            ([path])=>openNamed(path, O_CREAT | O_TRUNC | O_RDWR, true)),

        /** `_open`, wide. */
        _wopen: variadic(
            'int _wopen(const wchar_t *filename, int oflag, ...)',
            ([path, oflag])=>openNamed(path, oflag, true), 1),

        /** `_open` with what others may do with the file meanwhile. */
        _sopen: variadic(
            'int _sopen(const char *filename, int oflag, int shflag, ...)',
            ([path, oflag, share])=>openNamed(path, oflag, false, share), 1),

        _wsopen: variadic(
            'int _wsopen(const wchar_t *filename, int oflag, int shflag, ...)',
            ([path, oflag, share])=>openNamed(path, oflag, true, share), 1),

        /**
         * Cuts the file to `size` bytes or grows it with zeroes; the position
         * stays where it was. 0, or -1 with EBADF for a number not open or
         * not open for writing, and EINVAL for a negative size.
         */
        _chsize: cdecl('int _chsize(int fd, long size)',
            ([fd, size])=>(resize(fd, size | 0) === 0 ? 0 : -1)),

        /** `_chsize` past 2 GiB, the code its answer. */
        _chsize_s: cdecl('errno_t _chsize_s(int fd, __int64 size)',
            ([fd, low, high])=>resize(fd, (high | 0) * 2 ** 32 + (low >>> 0))),

        /** Nothing written waits to go to the volume. -1 and EBADF for a number not open. */
        _commit: cdecl('int _commit(int fd)', ([fd])=>(fileAt(fd) ? 0 : -1), -1),

        /** The mask of permissions, which the volume keeps none of; the one before it answers. */
        _umask: cdecl('int _umask(int pmode)', ([mode])=>{
            const before = umask;
            umask = mode & S_PERMISSIONS;
            return before;
        }, 0),
        _umask_s: cdecl('errno_t _umask_s(int mode, int *pOldMode)', ([mode, before])=>{
            if (wholeAddress(before) === 0 || (mode & ~S_PERMISSIONS) !== 0)
            {
                fail(EINVAL);
                return EINVAL;
            }
            guest.set32(before, umask);
            umask = mode;
            return 0;
        }),

        /** -1 and EBADF for a number not open. */
        _close: cdecl('int _close(int fd)', ([fd])=>{
            if (!descriptors.close(fd | 0))
            {
                fail(EBADF);
                return -1;
            }
            return 0;
        }),

        /**
         * Reads `count` bytes of the file and answers with what they come to.
         * In text mode that is fewer: each CR LF is one LF, and a ^Z ends the
         * data until a seek. A CR that is the last byte read looks one byte
         * further: before an LF it is dropped, the LF left for the next read,
         * unless it is the only byte read, when the LF is read with it; any
         * other CR is kept (Wine's msvcrt test_file_write_read pins each case).
         */
        _read: cdecl('int _read(int fd, void *buffer, unsigned int count)', ([fd, buffer, count])=>{
            const descriptor = descriptors.get(fd | 0);
            if (!descriptor || !descriptor.read)
            {
                refuse(descriptor);
                return -1;
            }
            const wanted = count >>> 0;
            if (wanted === 0)
            {
                return 0;
            }
            if (descriptor.unicode !== 0 && wanted % 2 !== 0)
            {
                fail(EINVAL);
                return -1;
            }
            if (descriptor.node === null || descriptor.ended)
            {
                return 0;
            }
            const to = wholeAddress(buffer);
            /** @param {Uint8Array} bytes @param {number} at */
            const put = (bytes, at)=>guest.setBytes(to + at, bytes);
            if (descriptor.unicode !== 0)
            {
                return descriptors.pullInto(descriptor, wanted, put, { once: true });
            }
            if (descriptor.text)
            {
                return readText(descriptor, wanted, put);
            }
            // Binary: what the volume holds goes to the program's buffer
            // where it lies, one copy.
            const start = descriptor.position;
            return settle(host.files.readInto(descriptor.node, start, wanted, put), read=>{
                descriptor.position = start + read;
                return read;
            });
        }),

        /**
         * The count of the caller's bytes, whatever text mode made of them on
         * the way out; -1 with ENOSPC when they did not all fit.
         */
        _write: cdecl(
            'int _write(int fd, const void *buffer, unsigned int count)',
            ([fd, buffer, count])=>{
                const descriptor = descriptors.get(fd | 0);
                if (!descriptor || !descriptor.write)
                {
                    refuse(descriptor);
                    return -1;
                }
                const wanted = count >>> 0;
                if (wanted === 0)
                {
                    return 0;
                }
                if (descriptor.unicode !== 0 && wanted % 2 !== 0)
                {
                    fail(EINVAL);
                    return -1;
                }
                const from = wholeAddress(buffer);
                const stored = descriptors.putGuest(descriptor, guest, from, wanted);
                if (stored < wanted)
                {
                    return -1;
                }
                return wanted;
            }),

        /**
         * The new position; -1 with EINVAL for an origin that is not one or a
         * position before the start, EBADF for a number that is not a file.
         */
        _lseek: cdecl(
            'long _lseek(int fd, long offset, int origin)',
            ([fd, offset, origin])=>seekTo(fd, offset | 0, origin)),

        /** The position, as `_lseek(fd, 0, SEEK_CUR)` answers it. */
        _tell: cdecl('long _tell(int handle)', ([fd])=>fileAt(fd)?.position ?? -1),

        /**
         * The descriptor's character-device bit, as `__pioinfo` holds it:
         * nonzero (FDEV, 0x40) for one on the console, zero for a file. A
         * number not open is zero, with EBADF.
         */
        _isatty: cdecl('int _isatty(int fd)', ([fd])=>{
            const descriptor = descriptors.get(fd | 0);
            if (!descriptor)
            {
                fail(EBADF);
                return 0;
            }
            return isCharacterDevice(descriptor) ? WX_TTY : 0;
        }),

        /**
         * 1 at or past the end of the file, and after a text-mode ^Z, which
         * ends the data a read will see until a seek; 0 before it.
         */
        _eof: cdecl('int _eof(int fd)', ([fd])=>{
            const descriptor = fileAt(fd);
            if (!descriptor)
            {
                return -1;
            }
            return descriptor.ended || descriptor.position >= descriptors.size(descriptor) ? 1 : 0;
        }),

        /** The size, the position left where it was. */
        _filelength: cdecl('long _filelength(int fd)', ([fd])=>{
            const descriptor = fileAt(fd);
            return descriptor ? descriptors.size(descriptor) : -1;
        }),

        /**
         * The translation the descriptor had: `_O_TEXT`, `_O_BINARY`, or
         * `_O_WTEXT` for any of the three Unicode ones. The mode is checked
         * before the number and must be exactly one mode (Wine's msvcrt
         * test_setmode). A Unicode translation keeps its text in the
         * encoding it names, with no mark written.
         */
        _setmode: cdecl('int _setmode(int fd, int mode)', ([fd, mode])=>{
            const wanted = mode >>> 0;
            if (wanted !== O_TEXT && wanted !== O_BINARY && !O_UNICODE.includes(wanted))
            {
                fail(EINVAL);
                return -1;
            }
            const descriptor = descriptors.get(fd | 0);
            if (!descriptor)
            {
                fail(EBADF);
                return -1;
            }
            const previous = descriptor.unicode !== 0 ? O_WTEXT
                : (descriptor.text ? O_TEXT : O_BINARY);
            descriptor.text = wanted !== O_BINARY;
            descriptor.unicode = O_UNICODE.includes(wanted) ? wanted : 0;
            descriptor.encoding = encodingOf(descriptor.unicode);
            return previous;
        }),

        ...stats(false),
        [UNIVERSAL_STATS]: stats(true),

        // The time stamps: __utimbuf64 is two __time64_t, __utimbuf32 two
        // longs, and msvcrt's own _utimbuf two of the process's time_t; a
        // null one is now.
        _utime64: cdecl(
            'int _utime64(const char *filename, struct __utimbuf64 *times)',
            ([path, times])=>stamp(namedFile(path, false), times, 8)),
        _utime32: cdecl(
            'int _utime32(const char *filename, struct __utimbuf32 *times)',
            ([path, times])=>stamp(namedFile(path, false), times, 4)),
        _utime: cdecl(
            'int _utime(const char *filename, struct _utimbuf *times)',
            ([path, times])=>stamp(namedFile(path, false), times, timeBytes)),
        /** int _wutime64/_wutime32/_wutime(const wchar_t *filename, struct _utimbuf *times) */
        _wutime64: cdecl(
            'int _wutime64(const wchar_t *filename, struct _utimbuf *times)',
            ([path, times])=>stamp(namedFile(path, true), times, 8)),
        _wutime32: cdecl(
            'int _wutime32(const wchar_t *filename, struct _utimbuf *times)',
            ([path, times])=>stamp(namedFile(path, true), times, 4)),
        _wutime: cdecl(
            'int _wutime(const wchar_t *filename, struct _utimbuf *times)',
            ([path, times])=>stamp(namedFile(path, true), times, timeBytes)),
        _futime64: cdecl(
            'int _futime64(int fd, struct __utimbuf64 *times)',
            ([fd, times])=>stamp(descriptors.get(fd | 0)?.path ?? null, times, 8,
                EBADF)),
        _futime32: cdecl(
            'int _futime32(int fd, struct __utimbuf32 *filetime)',
            ([fd, times])=>stamp(descriptors.get(fd | 0)?.path ?? null, times, 4,
                EBADF)),
        _futime: cdecl(
            'int _futime(int fd, struct _utimbuf *filetime)',
            ([fd, times])=>stamp(descriptors.get(fd | 0)?.path ?? null, times,
                timeBytes, EBADF)),

        // An __int64 answer is EDX:EAX, and only a seam onto the registers
        // reaches EDX: without one these would answer a high half that is
        // whatever the register held, so they stay unexported.
        ...(host.setRegisters
            ? {
                /**
                 * `_lseek` with an offset and an answer past 4 GiB: -1 as an
                 * __int64, with the same errno, when it fails.
                 */
                _lseeki64: cdecl(
                    '__int64 _lseeki64(int fd, __int64 offset, int origin)',
                    ([fd, low, high, origin])=>
                        int64Answer(seekTo(fd, (high | 0) * 0x100000000 + (low >>> 0), origin))),

                _telli64: cdecl(
                    '__int64 _telli64(int fd)',
                    ([fd])=>int64Answer(fileAt(fd)?.position ?? -1)),

                _filelengthi64: cdecl('__int64 _filelengthi64(int fd)', ([fd])=>{
                    const descriptor = fileAt(fd);
                    return int64Answer(descriptor ? descriptors.size(descriptor) : -1);
                }),
            }
            : {}),
    };
}
