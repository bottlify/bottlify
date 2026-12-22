/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The event log: the logs a service or an installer's helper reports to, and
 * reads back.
 *
 * The logs are the ones the registry names under
 * `HKLM\SYSTEM\CurrentControlSet\Services\Eventlog` -- Application, System and
 * Security on every machine, and any a program adds -- and a source is a key
 * under its log. Opening a name that is neither a log nor a source opens
 * Application, as the event log service does. The records are kept for the
 * session: the service started with it, and its first record in the System
 * log says so.
 *
 * A record is an EVENTLOGRECORD, laid out as Windows lays one out: the fixed
 * part, the source and computer names, the user's SID on a DWORD boundary,
 * the strings, the data, and the length again at its end; the A calls read
 * the same record with its texts in the ANSI page. A backup is a file of the
 * same records behind an ELF_LOGFILE_HEADER, which OpenBackupEventLog reads.
 *
 * Event tracing (StartTrace and the provider calls) keeps its sessions and
 * registrations by name and handle; nothing here consumes what is traced.
 */

import { ThreadValues } from '../common/thread-values.js';
import { encodeAnsi } from '../kernel32/locale.js';
import { HKEY_LOCAL_MACHINE } from './registry.js';
import { wholeAddress } from '../common/pointers.js';
import { utf16z } from '../common/utf16.js';
import { signed } from '../../../system/signature.js';
import { ERROR_DISK_FULL, readInOrder, writeAt } from '../kernel32/vfs.js';

const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_HANDLE = 6;
const ERROR_NOT_ENOUGH_MEMORY = 8;
const ERROR_BAD_LENGTH = 24;
const ERROR_HANDLE_EOF = 38;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_INSUFFICIENT_BUFFER = 122;
const ERROR_INVALID_LEVEL = 124;
const ERROR_BAD_PATHNAME = 161;
const ERROR_ALREADY_EXISTS = 183;
const ERROR_EVENTLOG_FILE_CORRUPT = 1500;
const RPC_S_SERVER_UNAVAILABLE = 1722;
const RPC_X_NULL_REF_POINTER = 1780;

/** ReadEventLog's flags: how to move, and which way. */
const EVENTLOG_SEQUENTIAL_READ = 0x1;
const EVENTLOG_SEEK_READ = 0x2;
const EVENTLOG_FORWARDS_READ = 0x4;
const EVENTLOG_BACKWARDS_READ = 0x8;
/** ReportEvent's wType of an error. */
const EVENTLOG_ERROR_TYPE = 0x1;
const EVENTLOG_INFORMATION_TYPE = 0x4;
/** GetEventLogInformation's one level, and the record it answers. */
const EVENTLOG_FULL_INFO = 0;

/** EVENTLOGRECORD's fixed part, and the signature in its second DWORD. */
const RECORD_HEADER = 56;
const RECORD_SIGNATURE = 0x654c664c;
/** ELF_LOGFILE_HEADER and the end-of-file record after the last event. */
const FILE_HEADER = 48;
const EOF_RECORD = 40;
/** The event the service writes to the System log as it starts. */
const EVENT_EVENTLOG_STARTED = 0x80001775;

/** EVENT_TRACE_PROPERTIES on a 32-bit machine. */
const TRACE_PROPERTIES = 120;
const TRACE = Object.freeze({ BUFFER_SIZE: 0, GUID: 24, LOG_FILE_MODE: 64,
    LOG_FILE_NAME: 108, LOGGER_NAME: 112 });
const EVENT_TRACE_FILE_MODE_SEQUENTIAL = 0x1;
const EVENT_TRACE_FILE_MODE_CIRCULAR = 0x2;
const EVENT_TRACE_REAL_TIME_MODE = 0x100;
const EVENT_TRACE_CONTROL_QUERY = 0;
const EVENT_TRACE_CONTROL_STOP = 1;
const EVENT_TRACE_CONTROL_UPDATE = 2;
const EVENT_TRACE_CONTROL_FLUSH = 3;
/** ControlTrace's answer for a session that is not running. */
const ERROR_WMI_INSTANCE_NOT_FOUND = 4201;
/** The kernel logger's GUID and the one name a session of it may have. */
const SYSTEM_TRACE_CONTROL_GUID = '{9E814AAD-3204-11D2-9A82-006008A86939}';
const KERNEL_LOGGER_NAME = 'NT KERNEL LOGGER';

/** Where the logs and their sources are kept. */
const EVENTLOG_PATH = 'SYSTEM\\CurrentControlSet\\Services\\Eventlog';
/** The logs every machine has. */
const STANDARD_LOGS = ['Application', 'System', 'Security'];

/** The longest log, source or file name read out of the guest. */
const MAX_NAME = 0x8000;

/** @typedef {(address: number, maxLength: number) => string} Reader */

/**
 * @typedef {Object} EventRecord
 * @property {number} number
 * @property {number} time       Seconds since 1970, generated and written alike.
 * @property {number} id
 * @property {number} type
 * @property {number} category
 * @property {string} source
 * @property {string} computer
 * @property {Uint8Array | null} sid
 * @property {string[]} strings
 * @property {Uint8Array} data
 */

/**
 * @typedef {Object} EventLogHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(code: number) => void} setLastError
 * @property {{ open: (type: string, object: any) => number,
 *              resolve: (handle: number, type?: string) => any,
 *              close: (handle: number) => any }} handles
 * @property {(source: string, id: number, strings: string[]) => void} [reportError]
 *           An error a program reported, told to whoever looks at the run as
 *           Event Viewer shows it: a runtime's account of why it is stopping.
 * @property {ReturnType<typeof import('./registry-service.js').createRegistryService>} [hive]
 *           Where the logs and their sources are named. Without it there
 *           are the standard three, and every source writes to Application.
 * @property {import('../ole32/storage.js').StorageFiles} [files]
 *           Where a backup is written and read. Without it a backup is refused.
 * @property {() => number} [now]  The wall clock, in seconds since 1970.
 * @property {string} [computerName]
 * @property {(listener: (thread: any) => void) => void} [onThreadEnd]
 * @property {() => any} [currentThread]  The calling thread, whose activity id
 *           EventActivityIdControl keeps.
 * @property {(values: { edx: number }) => void} [setRegisters]  The high half of a
 *           64-bit answer (OpenTrace's TRACEHANDLE).
 */

/** @param {string} text @param {boolean} wide @returns {Uint8Array} with its terminator */
const textBytes = (text, wide)=>(wide
    ? utf16z(text)
    : encodeAnsi(`${text}\0`));

/** @param {number} value */
const align4 = value=>value + 3 & ~3;

/**
 * A record laid out, its texts in UTF-16 or the ANSI page.
 *
 * @param {EventRecord} record @param {boolean} wide
 */
const recordBytes = (record, wide)=>{
    const source = textBytes(record.source, wide);
    const computer = textBytes(record.computer, wide);
    // The SID, or the strings where there is none, start on an eight-byte boundary.
    const sidAt = RECORD_HEADER + source.length + computer.length + 7 & ~7;
    const sidLength = record.sid?.length ?? 0;
    const strings = record.strings.map(text=>textBytes(text, wide));
    const stringAt = sidAt + sidLength;
    const dataAt = stringAt + strings.reduce((sum, bytes)=>sum + bytes.length, 0);
    const length = align4(dataAt + record.data.length) + 4;
    const bytes = new Uint8Array(length);
    const view = new DataView(bytes.buffer);
    view.setUint32(0, length, true);
    view.setUint32(4, RECORD_SIGNATURE, true);
    view.setUint32(8, record.number, true);
    view.setUint32(12, record.time, true);
    view.setUint32(16, record.time, true);
    view.setUint32(20, record.id, true);
    view.setUint16(24, record.type, true);
    view.setUint16(26, record.strings.length, true);
    view.setUint16(28, record.category, true);
    view.setUint32(36, stringAt, true);
    view.setUint32(40, sidLength, true);
    view.setUint32(44, sidAt, true);
    view.setUint32(48, record.data.length, true);
    view.setUint32(52, dataAt, true);
    bytes.set(source, RECORD_HEADER);
    bytes.set(computer, RECORD_HEADER + source.length);
    if (record.sid)
    {
        bytes.set(record.sid, sidAt);
    }
    let at = stringAt;
    for (const text of strings)
    {
        bytes.set(text, at);
        at += text.length;
    }
    bytes.set(record.data, dataAt);
    view.setUint32(length - 4, length, true);
    return bytes;
};

/**
 * A wide record read back: what a backup file holds.
 *
 * @param {Uint8Array} bytes @returns {EventRecord | null}
 */
const parseRecord = bytes=>{
    if (bytes.length < RECORD_HEADER + 4)
    {
        return null;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    if (view.getUint32(4, true) !== RECORD_SIGNATURE)
    {
        return null;
    }
    /** @param {number} at @returns {[string, number]} the text and where it ends */
    const wideText = at=>{
        let text = '';
        while (at + 1 < bytes.length)
        {
            const code = view.getUint16(at, true);
            at += 2;
            if (code === 0)
            {
                break;
            }
            text += String.fromCharCode(code);
        }
        return [text, at];
    };
    const [source, afterSource] = wideText(RECORD_HEADER);
    const [computer] = wideText(afterSource);
    const strings = [];
    let at = view.getUint32(36, true);
    for (let index = 0; index < view.getUint16(26, true); index++)
    {
        const [text, end] = wideText(at);
        strings.push(text);
        at = end;
    }
    const sidLength = view.getUint32(40, true);
    const sidAt = view.getUint32(44, true);
    const dataAt = view.getUint32(52, true);
    return {
        number: view.getUint32(8, true), time: view.getUint32(12, true),
        id: view.getUint32(20, true), type: view.getUint16(24, true),
        category: view.getUint16(28, true), source, computer,
        sid: sidLength === 0 ? null : bytes.slice(sidAt, sidAt + sidLength),
        strings, data: bytes.slice(dataAt, dataAt + view.getUint32(48, true)),
    };
};

/**
 * @param {EventLogHost} host
 */
export function createEventLogFunctions(host){
    const { guest } = host;
    /** @type {Map<string, { name: string, records: EventRecord[], next: number }>} */
    const logs = new Map();
    const computer = host.computerName ?? 'COMPUTER';
    const now = ()=>host.now?.() ?? Math.floor(Date.now() / 1000);

    /** @param {string} name */
    const logNamed = name=>{
        const key = name.toUpperCase();
        let log = logs.get(key);
        if (!log)
        {
            log = { name, records: [], next: 1 };
            logs.set(key, log);
            if (key === 'SYSTEM')
            {
                // The service's own first record: it started with the session.
                append(log, { id: EVENT_EVENTLOG_STARTED, type: EVENTLOG_INFORMATION_TYPE,
                    category: 0, source: 'EventLog', sid: null, strings: [],
                    data: new Uint8Array(24) });
            }
        }
        return log;
    };

    /**
     * @param {{ records: EventRecord[], next: number }} log
     * @param {Omit<EventRecord, 'number' | 'time' | 'computer'>} event
     */
    const append = (log, event)=>{
        log.records.push({ ...event, number: log.next++, time: now(), computer });
    };

    /** The logs the registry names, and the standard three. */
    const logNames = ()=>{
        const root = host.hive?.root(HKEY_LOCAL_MACHINE);
        const key = root ? host.hive?.open(root, EVENTLOG_PATH) : null;
        const named = key ? /** @type {string[]} */ (host.hive?.subkeys(key) ?? []) : [];
        return [...STANDARD_LOGS, ...named.filter(name=>!STANDARD_LOGS
            .some(standard=>standard.toUpperCase() === name.toUpperCase()))];
    };

    /**
     * The log a name opens: a log by its name, the log a source is under, or
     * Application.
     *
     * @param {string} name
     */
    const logFor = name=>{
        const names = logNames();
        const log = names.find(entry=>entry.toUpperCase() === name.toUpperCase());
        if (log)
        {
            return logNamed(log);
        }
        const root = host.hive?.root(HKEY_LOCAL_MACHINE);
        const base = root ? host.hive?.open(root, EVENTLOG_PATH) : null;
        const owner = base ? names.find(entry=>{
            const key = host.hive?.open(base, entry);
            return key ? host.hive?.open(key, name) !== null : false;
        }) : undefined;
        return logNamed(owner ?? 'Application');
    };

    /** @param {number} handle @param {string} [kind] @returns {any} */
    const handleOf = (handle, kind)=>{
        try
        {
            const object = host.handles.resolve(handle >>> 0, 'eventlog');
            return object && (kind === undefined || object.kind === kind) ? object : null;
        }
        catch (e){
            void e;
            return null;
        }
    };

    /** @param {number} code @param {number} [result] */
    const fail = (code, result = 0)=>{
        host.setLastError(code);
        return result;
    };


    /** @param {boolean} wide @returns {Reader} */
    const readerOf = wide=>(address, length)=>guest.text(address, wide, wide ? length * 2 : length);

    /** @param {string | null} server */
    const isLocal = server=>server === null || server === ''
        || server.replace(/^\\\\/, '').toUpperCase() === computer.toUpperCase();

    /** @param {boolean} wide @param {boolean} register */
    const open = (wide, register)=>({
        argBytes: 8,
        /** @param {number[]} args */
        handler: ([serverName, sourceName])=>{
            const read = readerOf(wide);
            if ((sourceName >>> 0) === 0)
            {
                return fail(ERROR_INVALID_PARAMETER);
            }
            if (!isLocal((serverName >>> 0) === 0 ? null : read(wholeAddress(serverName),
                MAX_NAME)))
            {
                return fail(RPC_S_SERVER_UNAVAILABLE);
            }
            const source = read(wholeAddress(sourceName), MAX_NAME);
            const log = logFor(source);
            return host.handles.open('eventlog', { kind: 'log', log, source, cursor: null,
                register });
        },
    });

    /** @param {boolean} wide */
    const report = wide=>({
        argBytes: 36,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [handle, type, category, id, sid, count, dataSize,
            strings, data])=>{
            const object = handleOf(handle, 'log');
            if (!object)
            {
                return fail(ERROR_INVALID_HANDLE);
            }
            const read = readerOf(wide);
            const texts = [];
            for (let at = 0; at < (count & 0xffff); at++)
            {
                const pointer = guest.u32(strings + at * 4);
                texts.push(pointer === 0 ? '' : read(pointer, MAX_NAME));
            }
            // Copies: the record keeps its SID and data past the call, as the log does.
            const sidBytes = (sid >>> 0) === 0 ? null
                : guest.snapshot(sid, 8 + 4 * guest.u8(sid + 1));
            if ((type & 0xffff) === EVENTLOG_ERROR_TYPE)
            {
                host.reportError?.(object.source, id >>> 0, texts);
            }
            append(object.log, {
                id: id >>> 0, type: type & 0xffff, category: category & 0xffff,
                source: object.source, sid: sidBytes, strings: texts,
                data: (data >>> 0) === 0 || (dataSize >>> 0) === 0
                    ? new Uint8Array(0) : guest.snapshot(data,
                        dataSize >>> 0),
            });
            return 1;
        },
    });

    /** @param {number} handle @returns {EventRecord[] | null} the records a handle reads */
    const recordsOf = handle=>{
        const object = handleOf(handle);
        return object ? (object.kind === 'log' ? object.log.records : object.records) : null;
    };

    /**
     * ReadEventLog: from where the handle left off, or the record a seek
     * names, as many whole records as fit; none fitting asks for the size of
     * the first, and reading past the last is the end of the file.
     *
     * @param {boolean} wide
     */
    const readLog = wide=>({
        argBytes: 28,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [handle, flags, offset, buffer, size, read, needed])=>{
            const how = flags & (EVENTLOG_SEQUENTIAL_READ | EVENTLOG_SEEK_READ);
            const way = flags & (EVENTLOG_FORWARDS_READ | EVENTLOG_BACKWARDS_READ);
            if ((read >>> 0) === 0 || (needed >>> 0) === 0
                || (how !== EVENTLOG_SEQUENTIAL_READ && how !== EVENTLOG_SEEK_READ)
                || (way !== EVENTLOG_FORWARDS_READ && way !== EVENTLOG_BACKWARDS_READ)
                || (buffer >>> 0) === 0)
            {
                return fail(ERROR_INVALID_PARAMETER);
            }
            const object = handleOf(handle);
            const records = recordsOf(handle);
            if (!object || !records)
            {
                return fail(ERROR_INVALID_HANDLE);
            }
            const forwards = way === EVENTLOG_FORWARDS_READ;
            let index;
            if (how === EVENTLOG_SEEK_READ)
            {
                index = records.findIndex(record=>record.number === (offset >>> 0));
                if (index < 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
            }
            else
            {
                const last = object.cursor;
                index = last === null ? (forwards ? 0 : records.length - 1)
                    : records.findIndex(record=>record.number === last) + (forwards ? 1 : -1);
            }
            if (index < 0 || index >= records.length)
            {
                guest.set32(read, 0);
                guest.set32(needed, 0);
                return fail(ERROR_HANDLE_EOF);
            }
            const out = [];
            let used = 0;
            for (let at = index; at >= 0 && at < records.length; at += forwards ? 1 : -1)
            {
                const bytes = recordBytes(records[at], wide);
                if (used + bytes.length > (size >>> 0))
                {
                    if (out.length === 0)
                    {
                        guest.set32(read, 0);
                        guest.set32(needed, bytes.length);
                        return fail(ERROR_INSUFFICIENT_BUFFER);
                    }
                    break;
                }
                out.push(bytes);
                used += bytes.length;
                object.cursor = records[at].number;
            }
            let at = wholeAddress(buffer);
            for (const bytes of out)
            {
                guest.setBytes(at, bytes);
                at += bytes.length;
            }
            guest.set32(read, used);
            guest.set32(needed, 0);
            return 1;
        },
    });

    /**
     * A log's records written to an empty file a record at a time: wide ones,
     * the end-of-file record after them and last the header, which says where
     * they end. False where the volume has no room for them all.
     *
     * @param {import('../kernel32/vfs.js').Writer} files @param {any} node
     * @param {EventRecord[]} records
     */
    const writeRecords = (files, node, records)=>{
        let at = FILE_HEADER;
        /** @param {Uint8Array} bytes @param {number} offset */
        const put = (bytes, offset)=>writeAt(files, node, offset, bytes) === bytes.length;
        for (const record of records)
        {
            const bytes = recordBytes(record, true);
            if (!put(bytes, at))
            {
                return false;
            }
            at += bytes.length;
        }
        const oldest = records[0]?.number ?? 1;
        const current = (records.at(-1)?.number ?? 0) + 1;
        /** @param {number[]} values */
        const words = values=>{
            const bytes = new Uint8Array(values.length * 4);
            const view = new DataView(bytes.buffer);
            values.forEach((value, index)=>view.setUint32(index * 4, value, true));
            return bytes;
        };
        return put(words([EOF_RECORD, 0x11111111, 0x22222222, 0x33333333, 0x44444444,
            FILE_HEADER, at, current, oldest, EOF_RECORD]), at)
            && put(words([FILE_HEADER, RECORD_SIGNATURE, 1, 1, FILE_HEADER, at, current, oldest,
                0x80000, 0, 0, FILE_HEADER]), 0);
    };

    /**
     * A backup file of `size` bytes parsed as it is read, in order, as the
     * event log service reads a backup into its own memory, not the
     * program's: each record's bytes gathered alone and parsed (a record
     * copies what it keeps). `end` answers the records, or why the file is
     * not a backup.
     *
     * @param {number} size
     */
    const fileParser = size=>{
        const head = new Uint8Array(FILE_HEADER);
        /** The file's offset of the next byte taken. */
        let at = 0;
        let start = 0;
        let end = 0;
        let error = 0;
        /** @type {EventRecord[]} */
        const records = [];
        /** The record being gathered, its length word first; how much of it is here. */
        let record = new Uint8Array(4);
        let filled = 0;
        /** @param {Uint8Array} bytes */
        const take = bytes=>{
            let from = 0;
            while (from < bytes.length && error === 0)
            {
                const left = bytes.length - from;
                if (at < FILE_HEADER)
                {
                    const count = Math.min(FILE_HEADER - at, left);
                    head.set(bytes.subarray(from, from + count), at);
                    at += count;
                    from += count;
                    if (at === FILE_HEADER)
                    {
                        const view = new DataView(head.buffer);
                        error = view.getUint32(0, true) !== FILE_HEADER
                            || view.getUint32(4, true) !== RECORD_SIGNATURE
                            ? ERROR_EVENTLOG_FILE_CORRUPT : 0;
                        start = view.getUint32(16, true);
                        end = Math.min(view.getUint32(20, true), size);
                    }
                    continue;
                }
                // Before the first record, or where a record could not start: passed over.
                if (at < start || (filled === 0 && at + 8 > end))
                {
                    const count = at < start ? Math.min(start - at, left) : left;
                    at += count;
                    from += count;
                    continue;
                }
                const count = Math.min(record.length - filled, left);
                record.set(bytes.subarray(from, from + count), filled);
                filled += count;
                at += count;
                from += count;
                if (filled < record.length)
                {
                    continue;
                }
                if (record.length === 4)
                {
                    const length = new DataView(record.buffer).getUint32(0, true);
                    if (length < RECORD_HEADER || at - 4 + length > end)
                    {
                        error = ERROR_EVENTLOG_FILE_CORRUPT;
                        continue;
                    }
                    const word = record;
                    record = new Uint8Array(length);
                    record.set(word);
                    continue;
                }
                const parsed = parseRecord(record);
                error = parsed ? 0 : ERROR_EVENTLOG_FILE_CORRUPT;
                if (parsed)
                {
                    records.push(parsed);
                }
                record = new Uint8Array(4);
                filled = 0;
            }
        };
        /** @returns {EventRecord[] | number} */
        const done = ()=>(at < FILE_HEADER
            ? at === 0 ? ERROR_NOT_ENOUGH_MEMORY : ERROR_EVENTLOG_FILE_CORRUPT
            : error !== 0 ? error : filled > 0 ? ERROR_EVENTLOG_FILE_CORRUPT : records);
        return { take, end: done };
    };

    /**
     * Writes a backup: refused where a file is already, or when there is no
     * volume to write to.
     *
     * @param {EventRecord[]} records @param {string} path @returns {number} an error
     */
    const backup = (records, path)=>{
        const files = host.files;
        if (!files)
        {
            return ERROR_ACCESS_DENIED;
        }
        if (files.stat(path)?.exists)
        {
            return ERROR_ALREADY_EXISTS;
        }
        const node = files.open(path, { write: true, create: true, truncate: true });
        if (!node)
        {
            return ERROR_ACCESS_DENIED;
        }
        try
        {
            if (writeRecords(files, node, records))
            {
                return ERROR_SUCCESS;
            }
        }
        finally
        {
            files.close(node);
        }
        files.remove(path);
        return ERROR_DISK_FULL;
    };

    /** @param {boolean} wide */
    const backupLog = wide=>({
        argBytes: 8,
        /** @param {number[]} args */
        handler: ([handle, fileName])=>{
            if ((fileName >>> 0) === 0)
            {
                return fail(ERROR_INVALID_PARAMETER);
            }
            const records = recordsOf(handle);
            if (!records)
            {
                return fail(ERROR_INVALID_HANDLE);
            }
            const error = backup(records, readerOf(wide)(wholeAddress(fileName), MAX_NAME));
            return error === ERROR_SUCCESS ? 1 : fail(error);
        },
    });

    /** @param {boolean} wide */
    const openBackup = wide=>({
        argBytes: 8,
        /** @param {number[]} args */
        handler: ([serverName, fileName])=>{
            const read = readerOf(wide);
            if ((fileName >>> 0) === 0)
            {
                return fail(ERROR_INVALID_PARAMETER);
            }
            if (!isLocal((serverName >>> 0) === 0 ? null : read(wholeAddress(serverName),
                MAX_NAME)))
            {
                return fail(RPC_S_SERVER_UNAVAILABLE);
            }
            const path = read(wholeAddress(fileName), MAX_NAME);
            const { files } = host;
            const found = files?.stat(path);
            if (!files || !found?.exists || found.isDirectory)
            {
                return fail(ERROR_FILE_NOT_FOUND);
            }
            const node = files.open(path, { read: true });
            if (!node)
            {
                return fail(ERROR_ACCESS_DENIED);
            }
            const parser = fileParser(found.size);
            const opened = ()=>{
                files.close(node);
                const records = parser.end();
                return typeof records === 'number' ? fail(records)
                    : host.handles.open('eventlog', { kind: 'backup', records, cursor: null });
            };
            let streamed;
            try
            {
                streamed = readInOrder(files, node, 0, found.size, parser.take);
            }
            catch (e){
                files.close(node);
                throw e;
            }
            return typeof streamed === 'number' ? opened() : streamed.then(opened, e=>{
                files.close(node);
                throw e;
            });
        },
    });

    /** @param {boolean} wide */
    const clearLog = wide=>({
        argBytes: 8,
        /** @param {number[]} args */
        handler: ([handle, fileName])=>{
            const object = handleOf(handle, 'log');
            if (!object)
            {
                return fail(ERROR_INVALID_HANDLE);
            }
            if ((fileName >>> 0) !== 0)
            {
                const error = backup(object.log.records, readerOf(wide)(wholeAddress(fileName),
                    MAX_NAME));
                if (error !== ERROR_SUCCESS)
                {
                    return fail(error);
                }
            }
            object.log.records = [];
            object.log.next = 1;
            object.cursor = null;
            return 1;
        },
    });

    /** @param {number} handle */
    const close = handle=>{
        if (!handleOf(handle))
        {
            return fail(ERROR_INVALID_HANDLE);
        }
        host.handles.close(handle >>> 0);
        return 1;
    };

    /** The trace sessions started, by name folded. */
    const sessions = new Map();
    let nextSession = 1;
    /** The providers registered, by their handle's low half. */
    const providers = new Set();
    let nextProvider = 1;

    /** @param {boolean} wide */
    const startTrace = wide=>({
        argBytes: 12,
        /** @param {number[]} args */
        handler: ([out, nameAddress, properties])=>{
            if ((out >>> 0) === 0 || (properties >>> 0) === 0 || (nameAddress >>> 0) === 0)
            {
                return ERROR_INVALID_PARAMETER;
            }
            const size = guest.u32(properties);
            if (size < TRACE_PROPERTIES)
            {
                return ERROR_BAD_LENGTH;
            }
            const name = readerOf(wide)(wholeAddress(nameAddress), MAX_NAME);
            const nameAt = guest.u32(properties + TRACE.LOGGER_NAME);
            const fileAt = guest.u32(properties + TRACE.LOG_FILE_NAME);
            if (nameAt + (name.length + 1) * (wide ? 2 : 1) > size)
            {
                return ERROR_BAD_LENGTH;
            }
            const mode = guest.u32(properties + TRACE.LOG_FILE_MODE);
            if (nameAt < TRACE_PROPERTIES || (fileAt !== 0 && fileAt < TRACE_PROPERTIES)
                || (mode & EVENT_TRACE_FILE_MODE_SEQUENTIAL) !== 0
                    && (mode & EVENT_TRACE_FILE_MODE_CIRCULAR) !== 0)
            {
                return ERROR_INVALID_PARAMETER;
            }
            const guid = guest.guid(properties + TRACE.GUID);
            if (guid === SYSTEM_TRACE_CONTROL_GUID
                && name.toUpperCase() !== KERNEL_LOGGER_NAME)
            {
                return ERROR_INVALID_PARAMETER;
            }
            if (fileAt === 0 && (mode & EVENT_TRACE_REAL_TIME_MODE) === 0)
            {
                return ERROR_BAD_PATHNAME;
            }
            if (sessions.has(name.toUpperCase()))
            {
                return ERROR_ALREADY_EXISTS;
            }
            const handle = nextSession++;
            sessions.set(name.toUpperCase(), handle);
            guest.set32(out, handle);
            guest.set32(out + 4, 0);
            return ERROR_SUCCESS;
        },
    });

    /** @param {boolean} wide */
    const controlTrace = wide=>({
        argBytes: 20,
        quadwords: [0],
        /** @param {number[]} args */
        handler: ([low, , nameAddress, properties, control])=>{
            if ((properties >>> 0) === 0)
            {
                return ERROR_INVALID_PARAMETER;
            }
            const named = (nameAddress >>> 0) === 0 ? null
                : readerOf(wide)(wholeAddress(nameAddress), MAX_NAME).toUpperCase();
            const key = named ?? [...sessions].find(([, handle])=>handle === (low >>> 0))?.[0];
            if (key === undefined || !sessions.has(key))
            {
                return named === null && (low >>> 0) === 0 ? ERROR_INVALID_PARAMETER
                    : ERROR_WMI_INSTANCE_NOT_FOUND;
            }
            if ((control >>> 0) === EVENT_TRACE_CONTROL_STOP)
            {
                sessions.delete(key);
            }
            return ERROR_SUCCESS;
        },
    });

    /**
     * StopTrace, QueryTrace, FlushTrace and UpdateTrace: ControlTrace with
     * the control code each stands for.
     *
     * @param {boolean} wide @param {number} control
     */
    const controlAs = (wide, control)=>({
        argBytes: 16,
        quadwords: [0],
        /** @param {number[]} args */
        handler: ([low, high, nameAddress, properties])=>
            controlTrace(wide).handler([low, high, nameAddress, properties, control]),
    });

    /**
     * EnableTrace and EnableTraceEx2: a provider enabled for a running
     * session. Nothing is delivered (no consumer reads a session here), so
     * enabling succeeds wherever the session stands.
     *
     * @param {number} handleArg Where the TRACEHANDLE's low half is.
     * @param {number} argBytes
     * @param {{ quadwords: number[] }} marshal  The TRACEHANDLE and any ULONGLONG: one
     *     slot each to an x86-64 caller.
     */
    const enableTrace = (handleArg, argBytes, marshal)=>({
        argBytes,
        ...marshal,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ args)=>{
            const low = args[handleArg] >>> 0;
            if (low === 0)
            {
                return ERROR_INVALID_PARAMETER;
            }
            return [...sessions.values()].includes(low) ? ERROR_SUCCESS
                : ERROR_WMI_INSTANCE_NOT_FOUND;
        },
    });

    /**
     * OpenTrace: no session here has a consumer, real-time or from a file,
     * so the answer is INVALID_PROCESSTRACE_HANDLE and the reason in the
     * last error -- a logger that is not running, or a file not there.
     */
    const openTrace = {
        argBytes: 4,
        handler: ()=>{
            host.setRegisters?.({ edx: 0xffffffff });
            host.setLastError(ERROR_WMI_INSTANCE_NOT_FOUND);
            return -1;
        },
    };

    /**
     * The classic (MOF) providers RegisterTraceGuids registered, by their
     * handle's low half. No session enables one -- nothing here consumes a
     * trace -- so a provider's control callback is never called and it is
     * never given a logger handle to write through.
     */
    const traceRegistrations = new Set();
    let nextRegistration = 1;

    /** A REGHANDLE of EventRegister's, by its two halves. @param {number} low @param {number} high */
    const registered = (low, high)=>(high >>> 0) === 0 && providers.has(low >>> 0);

    /** Each thread's activity id, 16 bytes; a thread with none has GUID_NULL. */
    /** @type {ThreadValues<Uint8Array>} */
    const activities = new ThreadValues(host.onThreadEnd);
    const noActivity = new Uint8Array(16);

    /** The MOF names are not read: no consumer would read the events they describe. */
    const registerTraceGuids = {
        argBytes: 32,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [request, , control, count, guids, , , out])=>{
            if ((request >>> 0) === 0 || (control >>> 0) === 0 || (out >>> 0) === 0
                || ((count >>> 0) !== 0 && (guids >>> 0) === 0))
            {
                return ERROR_INVALID_PARAMETER;
            }
            const handle = nextRegistration++;
            traceRegistrations.add(handle);
            // TRACE_GUID_REGISTRATION: the GUID's pointer, then the handle Windows
            // fills in, each a pointer wide.
            const word = host.guest.pointerSize;
            for (let at = 0; at < (count >>> 0); at++)
            {
                const slot = wholeAddress(guids) + at * 2 * word + word;
                guest.set32(slot, handle);
                if (word === 8)
                {
                    guest.set32(slot + 4, 0);
                }
            }
            guest.set32(out, handle);
            guest.set32(out + 4, 0);
            return ERROR_SUCCESS;
        },
    };

    return {
        StopTraceA: signed(
            'ULONG StopTrace(TRACEHANDLE, LPCTSTR InstanceName, '
                + 'PEVENT_TRACE_PROPERTIES)',
            controlAs(false, EVENT_TRACE_CONTROL_STOP)),
        StopTraceW: signed(
            'ULONG StopTraceW(TRACEHANDLE, LPCTSTR InstanceName, '
                + 'PEVENT_TRACE_PROPERTIES)',
            controlAs(true, EVENT_TRACE_CONTROL_STOP)),
        QueryTraceA: signed(
            'ULONG QueryTrace(TRACEHANDLE, LPCTSTR InstanceName, '
                + 'PEVENT_TRACE_PROPERTIES)',
            controlAs(false, EVENT_TRACE_CONTROL_QUERY)),
        QueryTraceW: signed(
            'ULONG QueryTraceW(TRACEHANDLE, LPCTSTR InstanceName, '
                + 'PEVENT_TRACE_PROPERTIES)',
            controlAs(true, EVENT_TRACE_CONTROL_QUERY)),
        FlushTraceA: signed(
            'ULONG FlushTrace(TRACEHANDLE, LPCTSTR InstanceName, '
                + 'PEVENT_TRACE_PROPERTIES)',
            controlAs(false, EVENT_TRACE_CONTROL_FLUSH)),
        FlushTraceW: signed(
            'ULONG FlushTraceW(TRACEHANDLE, LPCTSTR InstanceName, '
                + 'PEVENT_TRACE_PROPERTIES)',
            controlAs(true, EVENT_TRACE_CONTROL_FLUSH)),
        UpdateTraceA: signed(
            'ULONG UpdateTrace(TRACEHANDLE, LPCTSTR InstanceName, '
                + 'PEVENT_TRACE_PROPERTIES)',
            controlAs(false, EVENT_TRACE_CONTROL_UPDATE)),
        UpdateTraceW: signed(
            'ULONG UpdateTraceW(TRACEHANDLE, LPCTSTR InstanceName, '
                + 'PEVENT_TRACE_PROPERTIES)',
            controlAs(true, EVENT_TRACE_CONTROL_UPDATE)),
        EnableTrace: signed(
            'ULONG EnableTrace(ULONG Enable, ULONG EnableFlag, '
                + 'ULONG EnableLevel, LPCGUID, TRACEHANDLE)',
            enableTrace(4, 24, { quadwords: [4] })),
        EnableTraceEx2: signed(
            'ULONG EnableTraceEx2(TRACEHANDLE, LPCGUID, '
                + 'ULONG ControlCode, UCHAR Level, ULONGLONG MatchAnyKeyword, '
                + 'ULONGLONG MatchAllKeyword, ULONG Timeout, PENABLE_TRACE_PARAMETERS)',
            enableTrace(0, 44, { quadwords: [0, 5, 7] })),
        OpenTraceA: signed('TRACEHANDLE OpenTrace(PEVENT_TRACE_LOGFILE Logfile)', openTrace),
        OpenTraceW: signed('TRACEHANDLE OpenTraceW(PEVENT_TRACE_LOGFILE Logfile)', openTrace),
        ProcessTrace: {
            sig: 'ULONG ProcessTrace(PTRACEHANDLE, ULONG HandleCount, LPFILETIME, '
                + 'LPFILETIME)',
            handler: ()=>ERROR_INVALID_HANDLE,
        },
        CloseTrace: { sig: 'ULONG CloseTrace(TRACEHANDLE)', handler: ()=>ERROR_INVALID_HANDLE },

        RegisterTraceGuidsA: signed(
            'ULONG RegisterTraceGuids(WMIDPREQUEST RequestAddress, '
                + 'PVOID RequestContext, LPCGUID ControlGuid, ULONG GuidCount, '
                + 'PTRACE_GUID_REGISTRATION TraceGuidReg, LPCTSTR MofImagePath, '
                + 'LPCTSTR MofResourceName, PTRACEHANDLE RegistrationHandle)',
            registerTraceGuids),
        RegisterTraceGuidsW: signed(
            'ULONG RegisterTraceGuidsW(WMIDPREQUEST RequestAddress, '
                + 'PVOID RequestContext, LPCGUID ControlGuid, ULONG GuidCount, '
                + 'PTRACE_GUID_REGISTRATION TraceGuidReg, LPCTSTR MofImagePath, '
                + 'LPCTSTR MofResourceName, PTRACEHANDLE RegistrationHandle)',
            registerTraceGuids),
        UnregisterTraceGuids: {
            sig: 'ULONG UnregisterTraceGuids(TRACEHANDLE RegistrationHandle)',
            /** @param {number[]} args */
            handler: ([low, high])=>((high >>> 0) === 0 && traceRegistrations.delete(low >>> 0)
                ? ERROR_SUCCESS : ERROR_INVALID_PARAMETER),
        },
        /**
         * Read out of the WNODE_HEADER an enable callback is handed, which no
         * provider here is ever handed: INVALID_HANDLE_VALUE, ERROR_INVALID_HANDLE.
         */
        GetTraceLoggerHandle: {
            sig: 'TRACEHANDLE GetTraceLoggerHandle(PVOID Buffer)',
            handler: ()=>{
                host.setRegisters?.({ edx: 0xffffffff });
                host.setLastError(ERROR_INVALID_HANDLE);
                return -1;
            },
        },
        GetTraceEnableLevel: {
            sig: 'UCHAR GetTraceEnableLevel(TRACEHANDLE)',
            handler: ()=>{
                host.setLastError(ERROR_INVALID_HANDLE);
                return 0;
            },
        },
        GetTraceEnableFlags: {
            argBytes: 8,
            quadwords: [0],
            handler: ()=>{
                host.setLastError(ERROR_INVALID_HANDLE);
                return 0;
            },
        },
        /**
         * A logger handle is only ever handed to an enabled provider, and none
         * is: whatever handle comes is no session's.
         */
        TraceEvent: {
            sig: 'ULONG TraceEvent(TRACEHANDLE SessionHandle, PEVENT_TRACE_HEADER EventTrace)',
            /** @param {number[]} args */
            handler: ([, , header])=>(wholeAddress(header) === 0
                ? ERROR_INVALID_PARAMETER : ERROR_INVALID_HANDLE),
        },
        /** Cdecl */
        TraceMessage: {
            argBytes: 0, handler: ()=>ERROR_INVALID_HANDLE,
        },

        /**
         * Nothing listens, so an event of a registered provider goes nowhere
         * and is a success; an unregistered handle and a missing descriptor
         * are refused.
         */
        EventWrite: {
            sig: 'ULONG EventWrite(REGHANDLE RegHandle, PCEVENT_DESCRIPTOR EventDescriptor, '
                + 'ULONG UserDataCount, PEVENT_DATA_DESCRIPTOR UserData)',
            /** @param {number[]} args */
            handler: ([low, high, descriptor, count, data])=>{
                if (!registered(low, high))
                {
                    return ERROR_INVALID_HANDLE;
                }
                return wholeAddress(descriptor) === 0 || ((count >>> 0) !== 0
                    && wholeAddress(data) === 0)
                    ? ERROR_INVALID_PARAMETER : ERROR_SUCCESS;
            },
        },
        EventWriteTransfer: {
            sig: 'ULONG EventWriteTransfer(REGHANDLE, PCEVENT_DESCRIPTOR, LPCGUID ActivityId, '
                + 'LPCGUID RelatedActivityId, ULONG UserDataCount, PEVENT_DATA_DESCRIPTOR)',
            /** @param {number[]} args */
            handler: ([low, high, descriptor, , , count, data])=>{
                if (!registered(low, high))
                {
                    return ERROR_INVALID_HANDLE;
                }
                return wholeAddress(descriptor) === 0 || ((count >>> 0) !== 0
                    && wholeAddress(data) === 0)
                    ? ERROR_INVALID_PARAMETER : ERROR_SUCCESS;
            },
        },
        /** A provider's traits or the binary tracking it asks for: kept nowhere. */
        EventSetInformation: {
            sig: 'ULONG EventSetInformation(REGHANDLE, EVENT_INFO_CLASS InformationClass, '
                + 'PVOID EventInformation, ULONG InformationLength)',
            /** @param {number[]} args */
            handler: ([low, high])=>(registered(low, high)
                ? ERROR_SUCCESS : ERROR_INVALID_HANDLE),
        },
        /**
         * The calling thread's activity id: GET (1), SET (2), CREATE (3, a new
         * one written, the thread's left), GET_SET (4, swapped) and
         * CREATE_SET (5, a new one set, the old one written).
         */
        EventActivityIdControl: {
            sig: 'ULONG EventActivityIdControl(ULONG ControlCode, LPGUID ActivityId)',
            /** @param {number[]} args */
            handler: ([code, pointer])=>{
                if (wholeAddress(pointer) === 0 || (code >>> 0) < 1 || (code >>> 0) > 5)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const thread = host.currentThread?.() ?? null;
                const current = activities.get(thread) ?? noActivity;
                const fresh = ()=>{
                    const id = new Uint8Array(16);
                    crypto.getRandomValues(id);
                    // A version 4 GUID, as the system makes one.
                    id[7] = (id[7] & 0x0f) | 0x40;
                    id[8] = (id[8] & 0x3f) | 0x80;
                    return id;
                };
                // A copy: the thread keeps its activity id past the call.
                const given = ()=>guest.snapshot(pointer, 16);
                switch (code >>> 0)
                {
                    case 1:
                        guest.setBytes(pointer, current);
                        break;
                    case 2:
                        activities.set(thread, given());
                        break;
                    case 3:
                        guest.setBytes(pointer, fresh());
                        break;
                    case 4: {
                        const incoming = given();
                        guest.setBytes(pointer, current);
                        activities.set(thread, incoming);
                        break;
                    }
                    default:
                        guest.setBytes(pointer, current);
                        activities.set(thread, fresh());
                }
                return ERROR_SUCCESS;
            },
        },

        RegisterEventSourceA: signed(
            'HANDLE RegisterEventSource(LPCTSTR lpUNCServerName, '
                + 'LPCTSTR lpSourceName)',
            open(false, true)),
        RegisterEventSourceW: signed(
            'HANDLE RegisterEventSourceW(LPCTSTR lpUNCServerName, '
                + 'LPCTSTR lpSourceName)',
            open(true, true)),
        OpenEventLogA: signed(
            'HANDLE OpenEventLog(LPCTSTR lpUNCServerName, '
                + 'LPCTSTR lpSourceName)',
            open(false, false)),
        OpenEventLogW: signed(
            'HANDLE OpenEventLogW(LPCTSTR lpUNCServerName, '
                + 'LPCTSTR lpSourceName)',
            open(true, false)),
        OpenBackupEventLogA: signed(
            'HANDLE OpenBackupEventLog(LPCTSTR lpUNCServerName, '
                + 'LPCTSTR lpFileName)',
            openBackup(false)),
        OpenBackupEventLogW: signed(
            'HANDLE OpenBackupEventLogW(LPCTSTR lpUNCServerName, '
                + 'LPCTSTR lpFileName)',
            openBackup(true)),

        DeregisterEventSource: {
            sig: 'BOOL DeregisterEventSource(HANDLE hEventLog)',
            /** @param {number[]} args */
            handler: ([handle])=>close(handle),
        },
        CloseEventLog: {
            sig: 'BOOL CloseEventLog(HANDLE hEventLog)',
            /** @param {number[]} args */
            handler: ([handle])=>close(handle),
        },

        ReportEventA: signed(
            'BOOL ReportEvent(HANDLE hEventLog, WORD wType, '
                + 'WORD wCategory, DWORD dwEventID, PSID lpUserSid, WORD wNumStrings, '
                + 'DWORD dwDataSize, LPCTSTR *lpStrings, LPVOID lpRawData)',
            report(false)),
        ReportEventW: signed(
            'BOOL ReportEventW(HANDLE hEventLog, WORD wType, '
                + 'WORD wCategory, DWORD dwEventID, PSID lpUserSid, WORD wNumStrings, '
                + 'DWORD dwDataSize, LPCTSTR *lpStrings, LPVOID lpRawData)',
            report(true)),

        ReadEventLogA: signed(
            'BOOL ReadEventLog(HANDLE hEventLog, DWORD dwReadFlags, '
                + 'DWORD dwRecordOffset, LPVOID lpBuffer, DWORD nNumberOfBytesToRead, '
                + 'DWORD *pnBytesRead, DWORD *pnMinNumberOfBytesNeeded)',
            readLog(false)),
        ReadEventLogW: signed(
            'BOOL ReadEventLogW(HANDLE hEventLog, DWORD dwReadFlags, '
                + 'DWORD dwRecordOffset, LPVOID lpBuffer, DWORD nNumberOfBytesToRead, '
                + 'DWORD *pnBytesRead, DWORD *pnMinNumberOfBytesNeeded)',
            readLog(true)),

        BackupEventLogA: signed(
            'BOOL BackupEventLog(HANDLE hEventLog, '
                + 'LPCTSTR lpBackupFileName)',
            backupLog(false)),
        BackupEventLogW: signed(
            'BOOL BackupEventLogW(HANDLE hEventLog, '
                + 'LPCTSTR lpBackupFileName)',
            backupLog(true)),
        ClearEventLogA: signed(
            'BOOL ClearEventLog(HANDLE hEventLog, '
                + 'LPCTSTR lpBackupFileName)',
            clearLog(false)),
        ClearEventLogW: signed(
            'BOOL ClearEventLogW(HANDLE hEventLog, '
                + 'LPCTSTR lpBackupFileName)',
            clearLog(true)),

        GetNumberOfEventLogRecords: {
            sig: 'BOOL GetNumberOfEventLogRecords(HANDLE hEventLog, PDWORD NumberOfRecords)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const records = recordsOf(handle);
                if (!records)
                {
                    return fail(ERROR_INVALID_HANDLE);
                }
                guest.set32(out, records.length);
                return 1;
            },
        },

        GetOldestEventLogRecord: {
            sig: 'BOOL GetOldestEventLogRecord(HANDLE hEventLog, PDWORD OldestRecord)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                if (wholeAddress(out) === 0)
                {
                    return fail(ERROR_INVALID_PARAMETER);
                }
                const records = recordsOf(handle);
                if (!records)
                {
                    return fail(ERROR_INVALID_HANDLE);
                }
                guest.set32(out, records[0]?.number ?? 0);
                return 1;
            },
        },

        /** EVENTLOG_FULL_INFORMATION: no log here is ever full. */
        GetEventLogInformation: {
            sig: 'BOOL GetEventLogInformation(HANDLE hEventLog, DWORD dwInfoLevel, '
                + 'LPVOID lpBuffer, DWORD cbBufSize, LPDWORD pcbBytesNeeded)',
            /** @param {number[]} args */
            handler: ([handle, level, buffer, size, needed])=>{
                if ((level >>> 0) !== EVENTLOG_FULL_INFO)
                {
                    return fail(ERROR_INVALID_LEVEL);
                }
                if (!handleOf(handle))
                {
                    return fail(ERROR_INVALID_HANDLE);
                }
                if (wholeAddress(buffer) === 0 || wholeAddress(needed) === 0)
                {
                    return fail(RPC_X_NULL_REF_POINTER);
                }
                guest.set32(needed, 4);
                if ((size >>> 0) < 4)
                {
                    return fail(ERROR_INSUFFICIENT_BUFFER);
                }
                guest.set32(buffer, 0);
                return 1;
            },
        },

        /**
         * A session by its name: the properties have to be as large as they
         * say and hold the name, offsets past their fixed part, one file
         * mode, a file unless the session is real-time, and the kernel
         * logger's GUID only under its own name.
         */
        StartTraceA: signed(
            'ULONG StartTrace(PTRACEHANDLE TraceHandle, '
                + 'LPCTSTR InstanceName, PEVENT_TRACE_PROPERTIES Properties)',
            startTrace(false)),
        StartTraceW: signed(
            'ULONG StartTraceW(PTRACEHANDLE TraceHandle, '
                + 'LPCTSTR InstanceName, PEVENT_TRACE_PROPERTIES Properties)',
            startTrace(true)),
        ControlTraceA: signed(
            'ULONG ControlTrace(TRACEHANDLE TraceHandle, '
                + 'LPCTSTR InstanceName, PEVENT_TRACE_PROPERTIES Properties, ULONG ControlCode)',
            controlTrace(false)),
        ControlTraceW: signed(
            'ULONG ControlTraceW(TRACEHANDLE TraceHandle, '
                + 'LPCTSTR InstanceName, PEVENT_TRACE_PROPERTIES Properties, ULONG ControlCode)',
            controlTrace(true)),

        /**
         * The providers registered on the machine: none outside the process
         * names one to a session here, so the count is zero.
         */
        EnumerateTraceGuids: {
            sig: 'ULONG EnumerateTraceGuids(PTRACE_GUID_PROPERTIES *GuidPropertiesArray, '
                + 'ULONG PropertyArrayCount, PULONG GuidCount)',
            /** @param {number[]} args */
            handler: ([, , count])=>{
                if (wholeAddress(count) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                guest.set32(count, 0);
                return 0;
            },
        },

        EventRegister: {
            sig: 'ULONG EventRegister(LPCGUID ProviderId, PENABLECALLBACK, '
                + 'PVOID CallbackContext, PREGHANDLE RegHandle)',
            /** @param {number[]} args */
            handler: ([guid, , , out])=>{
                if (wholeAddress(guid) === 0 || wholeAddress(out) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const handle = nextProvider++;
                providers.add(handle);
                guest.set32(out, handle);
                guest.set32(out + 4, 0);
                return ERROR_SUCCESS;
            },
        },
        EventUnregister: {
            sig: 'ULONG EventUnregister(REGHANDLE RegHandle)',
            /** @param {number[]} args */
            handler: ([low, high])=>((high >>> 0) === 0 && providers.delete(low >>> 0)
                ? ERROR_SUCCESS : ERROR_INVALID_HANDLE),
        },
        /**
         * Nothing here traces it, but a handle that was never registered and
         * a missing string are refused.
         */
        EventWriteString: {
            sig: 'ULONG EventWriteString(REGHANDLE RegHandle, UCHAR Level, ULONGLONG Keyword, '
                + 'PCWSTR String)',
            /** @param {number[]} args */
            handler: (/** @type {number[]} */ [low, high, , , , text])=>{
                if ((high >>> 0) !== 0 || !providers.has(low >>> 0))
                {
                    return ERROR_INVALID_HANDLE;
                }
                return wholeAddress(text) === 0 ? ERROR_INVALID_PARAMETER : ERROR_SUCCESS;
            },
        },
    };
}

