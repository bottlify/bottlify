/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * msi.dll: the Windows Installer's API over the engine in this folder.
 *
 * Everything a program holds is an MSIHANDLE, a small number of the
 * installer's own -- a database, a view, a record, a summary, a session --
 * closed with MsiCloseHandle and never confused with a kernel handle. A
 * string comes back the installer's way: the buffer's room in characters
 * going in, the length coming back, ERROR_MORE_DATA and the length needed
 * when it does not fit, and the length alone when there is no buffer.
 *
 * An installation reports to the user interface the program chose: an
 * external handler it registered gets every message it filtered for, as
 * text; without one an error is shown in a message box unless the
 * interface is off. The package's own dialogs are not drawn.
 */

import { SERVE_CUSTOM_ACTIONS } from './serve.js';
import { openCompound } from './compound.js';
import { createHeldFiles } from './held-files.js';
import { createEmptyDatabase, decoderFor, isKey, openDatabase } from './database.js';
import {
    ERROR_BAD_QUERY_SYNTAX, ERROR_FUNCTION_FAILED, ERROR_NO_MORE_ITEMS, columnInfo,
    databaseStream, openView,
} from './query.js';
import {
    MAX_FIELDS, MSI_NULL_INTEGER, clearRecord, createRecord, dataSize, getInteger,
    fieldText, isNull, releaseStreams, setInteger, setStream, setString,
} from './record.js';
import { MSICONDITION } from './condition.js';
import { formatRecord } from './format.js';
import { INSTALLSTATE, createSession, parseCommandLine } from './session.js';
import { PID_TYPES, VT, readSummary } from './summary.js';
import { INSTALLMESSAGE, doAction, readFile, runSequence, writeFile } from './actions.js';
import { copyFile, copyStream, fileMd5 } from './steps.js';
import {
    ERROR_INSTALL_TRANSFORM_FAILURE, applyTransform, applyTransformList, createTransformSummary,
    generateTransform, writeSummaryStream,
} from './transform.js';
import { embeddedCabinets, writeDatabase } from './database-writer.js';
import {
    ERROR_PATCH_PACKAGE_OPEN_FAILED, applyPatch, effectivePatches, openPatch,
} from './patch.js';
import { finishAsync } from './custom.js';
import { roomDenied } from '../../../system/byte-range.js';
import { fieldsOf, fillStream, recordFrom, runCustomAction, serveCustomAction } from './remote.js';
import { SYSNATIVE_DIRECTORY, WOW64_DIRECTORY } from '../programs/table.js';
import { parsePe } from '../../loader/internal/pe.js';
import { NO_ROOM, readIntoHeap, withFile, writeAndClose, writeAt } from '../kernel32/vfs.js';
import { createRegistration, squashGuid, valueText } from './registration.js';
import { installerVersion } from './version.js';
import { both } from './spellings.js';
import { encodeAnsi } from '../kernel32/locale.js';
import { createProductFunctions } from './products.js';
import { installerObject, sessionObject } from './automation.js';
import { createJScriptEngine } from '../jscript/engine.js';
import { createVBScriptEngine } from '../vbscript/engine.js';
import { ExternalError } from '../script/external.js';
import { applyPatch as applyDeltaPatch } from '../mspatcha/pa19.js';
import {
    ERROR_BAD_PATHNAME, exportTable, importTable, mergeDatabases, streamFolder,
} from './archive.js';
import { parseGuid } from '../../../system/guid.js';
import { utf16, utf16z } from '../common/utf16.js';

const ERROR_SUCCESS = 0;
/** MsiEnableLog: the bit that lists the properties at the end, and appending to the file. */
const INSTALLLOGMODE_PROPERTYDUMP = 0x400;
const INSTALLLOGATTRIBUTES_APPEND = 0x1;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_OPEN_FAILED = 110;
const ERROR_INVALID_HANDLE = 6;
const ERROR_INVALID_DATA = 13;
const ERROR_OUTOFMEMORY = 14;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_MORE_DATA = 234;
const ERROR_DIRECTORY = 267;
const ERROR_FILE_INVALID = 1006;
const ERROR_INVALID_DATATYPE = 1804;
const ERROR_INSTALL_PACKAGE_OPEN_FAILED = 1619;
const ERROR_INSTALL_PACKAGE_INVALID = 1620;
const ERROR_UNKNOWN_FEATURE = 1606;
const ERROR_UNKNOWN_COMPONENT = 1607;
const ERROR_UNKNOWN_PROPERTY = 1608;
const ERROR_INVALID_TABLE = 1628;
const ERROR_DATATYPE_MISMATCH = 1629;
const ERROR_ACCESS_DENIED = 5;
const ERROR_UNKNOWN_PRODUCT = 1605;
const ERROR_INSTALL_SOURCE_ABSENT = 1612;
const ERROR_SUCCESS_REBOOT_REQUIRED = 3010;
const ERROR_INSTALL_FAILURE = 1603;

/** The script engines a script custom action runs in, by its language. */
const SCRIPT_ENGINES = /** @type {Record<string, ((options: any) => any) | undefined>} */ ({
    jscript: createJScriptEngine,
    vbscript: createVBScriptEngine,
});

/**
 * What a script action's function answers, as the sequence reads it: IDOK
 * (or nothing) success, IDCANCEL the user's exit, IDABORT failure, IDRETRY a
 * suspension, IDIGNORE the rest of the sequence skipped.
 */
const SCRIPT_ANSWERS = new Map([[1, 0], [2, 1602], [3, 1603], [4, 1604], [5, 259]]);

/** "ActiveX component can't create object", as a script reports it (error 429). */
const CTL_E_CANTCREATEOBJECT = 0x800a01ad | 0;
const ERROR_CREATE_FAILED = 1631;

/** LoadTypeLibEx: load without registering; UnRegisterTypeLib: a 32-bit library. */
const REGKIND_NONE = 2;
const SYS_WIN32 = 1;

/** MsiConfigureProduct's install levels with a meaning of their own. */
const INSTALLLEVEL_DEFAULT = 0;
const INSTALLLEVEL_MAXIMUM = 0xffff;

/**
 * What MsiConfigureProduct's state asks the installation for: the whole
 * product removed, every feature local or from source, or as it stands.
 *
 * @type {Map<number, string>}
 */
const PRODUCT_REQUESTS = new Map([
    [2, 'REMOVE=ALL'], [3, 'ADDLOCAL=ALL'], [4, 'ADDSOURCE=ALL'], [5, ''],
]);

/** And MsiConfigureFeature's, for one feature. @type {Map<number, string>} */
const FEATURE_REQUESTS = new Map([
    [2, 'REMOVE'], [3, 'ADDLOCAL'], [4, 'ADDSOURCE'], [5, 'ADDDEFAULT'],
]);

/**
 * REINSTALLMODE's letters for MsiReinstallProduct's flags, lowest bit first:
 * repair, missing, older, equal, exact, checksum, all, machine data, user
 * data, shortcuts, package.
 */
const REINSTALL_LETTERS = 'rpoedcamusv';

/** @param {number} flags @returns {string} the REINSTALLMODE the flags spell */
const reinstallMode = flags=>[...REINSTALL_LETTERS]
    .filter((_, bit)=>((flags >>> 0) & (1 << bit)) !== 0).join('');

/** @param {string} value a property value quoted for a command line */
const quoted = value=>`"${value.replace(/"/g, '""')}"`;

/** INSTALLUILEVEL values. */
const INSTALLUILEVEL = Object.freeze({
    NOCHANGE: 0, DEFAULT: 1, NONE: 2, BASIC: 3, REDUCED: 4, FULL: 5, ENDDIALOG: 0x80,
    PROGRESSONLY: 0x40, HIDECANCEL: 0x20, SOURCERESONLY: 0x100,
});

/** MsiOpenDatabase's persistence modes; a larger value is an output path. */
const MSIDBOPEN_READONLY = 0;
const MSIDBOPEN_TRANSACT = 1;
const MSIDBOPEN_CREATE = 3;
const MSIDBOPEN_CREATEDIRECT = 4;
const MSIDBOPEN_PATCHFILE = 32;

/** MsiGetMode's run modes, as the session's mode flags. */
const RUN_MODES = Object.freeze({
    0: 'admin', 1: 'advertise', 2: 'maintenance', 3: 'rollbackEnabled', 4: 'logEnabled',
    5: 'operations', 6: 'rebootAtEnd', 7: 'rebootNow', 8: 'cabinet', 9: 'sourceShortNames',
    10: 'targetShortNames', 12: 'windows9x', 13: 'zawEnabled', 16: 'scheduled',
    17: 'rollback', 18: 'commit',
});

/**
 * A string argument is read up to this many characters: Windows bounds no
 * record's or property's text, and a script hands over all of a session's
 * properties in one; this only stops a read that ran off its string.
 */
const MAX_TEXT = 0x1000000;

/** MB_OK | MB_ICONERROR, and the answer a box that is not shown gives. */
const MB_ICONERROR = 0x10;
const IDOK = 1;

/**
 * @typedef {Object} MsiHost
 * @property {import('../common/guest.js').Guest} guest  the process's memory, at its width
 * @property {(bytes: number) => number} allocate
 * @property {(address: number) => void} free
 * @property {any} files
 * @property {(path: string) => string} fullPath
 * @property {import('./registration.js').Hive} hive
 * @property {(entry: number, args: number[], thread?: unknown) => Promise<number> | number} call
 * @property {() => unknown} callerThread
 * @property {<T>(thread: unknown, fn: () => T) => T} [answering]
 *           Runs `fn` as the call of `thread`: what it loads, frees and calls
 *           back into the guest is that thread's.
 * @property {{ loadAnsi: (name: number) => number | Promise<number>,
 *     procAddress: (module: number, name: number) => number | Promise<number>,
 *     free: (module: number) => number | Promise<number> }} libraries
 * @property {{ start: (entry: number, argument: number) => number | Promise<number>,
 *     ended: (thread: number) => Promise<void> | null,
 *     exitCode: (thread: number) => number | Promise<number>,
 *     terminate: (thread: number) => unknown,
 *     close: (thread: number) => unknown }} [threads]
 *     Threads of the process, for a library action that runs beside the installation: one
 *     started at an export with its argument, and its handle; its end waited for, its exit
 *     code read, ended, and given up.
 * @property {() => import('./session.js').Machine} machine
 * @property {(text: string, caption: string, flags: number) => number | Promise<number>}
 *     [messageBox]
 * @property {(commandLine: string, directory: string | null, wait: boolean,
 *     thread: unknown) => Promise<number | null>} [runExe]
 *     A program a custom action runs, started and waited for as the thread's call.
 * @property {(commandLine: string, directory: string | null, thread: unknown)
 *     => Promise<{ settle: () => Promise<number> } | null>} [startExe]
 *     One that runs beside the installation; `settle` waits for it and answers its exit code.
 * @property {32 | 64} [bits]  This process's width: a library of the other runs in a
 *     custom action server (`remote.js`).
 * @property {import('@bottlify/cellar').MemoryHandle} [run]
 * @property {(commandLine: string, at: number) => { settle: () => Promise<number> } | null}
 *     [startServer]  Start a custom action server with a link in the run.
 * @property {(path: string) => Uint8Array | null | Promise<Uint8Array | null>} [versionInfo]
 * @property {(api: string, detail: string, severity?: 'loss') => void} [divergence]
 * @property {(text: string) => void} [log]
 */

/**
 * @param {MsiHost} host
 * @returns {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => any }>
 *     & { [SERVE_CUSTOM_ACTIONS]: (at: number, thread: unknown)
 *     => Promise<number> }}
 */
export function createMsiFunctions(host){
    /** @type {Map<number, { kind: string, object: any, source: object | null }>} */
    const handles = new Map();
    let nextHandle = 1;
    const heldFiles = createHeldFiles(node=>host.files.close(node));
    /**
     * A new handle; `source` is the database its object reads from, whose file
     * stays open for it.
     *
     * @param {string} kind @param {any} object @param {object | null} [source]
     */
    const open = (kind, object, source = null)=>{
        const handle = nextHandle++;
        if (source)
        {
            heldFiles.keep(source);
        }
        handles.set(handle, { kind, object, source });
        return handle;
    };
    /** Closes a handle; false when it is none. @param {number} handle */
    const close = handle=>{
        const entry = handles.get(handle >>> 0);
        if (entry?.source)
        {
            heldFiles.letGo(entry.source);
        }
        return handles.delete(handle >>> 0);
    };
    /** What another handle to the same database keeps. @param {number} handle */
    const sourceOf = handle=>handles.get(handle >>> 0)?.source ?? null;
    /** @param {number} handle @param {string} kind */
    const get = (handle, kind)=>{
        const entry = handles.get(handle >>> 0);
        return entry && entry.kind === kind ? entry.object : null;
    };

    const registration = createRegistration(host.hive);

    const { guest } = host;
    /** The process's heap and memory, where a file msi.dll reads to parse or keep is put. */
    const memory = { heap: { allocate: host.allocate, free: host.free }, guest };
    // A DWORD's, an MSIHANDLE's (unsigned long at either width) or a size's.
    const { u32: readU32, set32: writeU32 } = guest;
    /** @param {number} address @param {number} value */
    const writeSigned = (address, value)=>writeU32(address, value | 0);

    /** @param {boolean} wide @returns {(address: number) => string | null} */
    const reader = wide=>address=>(!address ? null : wide
        ? guest.wstr(address, MAX_TEXT * 2) : guest.cstr(address, MAX_TEXT));

    /**
     * A string out, the installer's way.
     *
     * @param {boolean} wide @param {string} text @param {number} buffer @param {number} size
     */
    const answerString = (wide, text, buffer, size)=>{
        if (buffer && !size)
        {
            return ERROR_INVALID_PARAMETER;
        }
        if (!size)
        {
            return ERROR_SUCCESS;
        }
        const room = readU32(size);
        const units = wide ? utf16(text) : encodeAnsi(text);
        const width = wide ? 2 : 1;
        const length = units.length / width;
        if (buffer && room > 0)
        {
            const fits = Math.min(length, room - 1);
            const out = new Uint8Array((fits + 1) * width);
            out.set(units.subarray(0, fits * width));
            guest.setBytes(buffer, out);
        }
        writeU32(size, length);
        return buffer && length >= room ? ERROR_MORE_DATA : ERROR_SUCCESS;
    };

    // ----- the user interface ---------------------------------------------

    /** @type {number} */
    let uiLevel = INSTALLUILEVEL.BASIC;
    /** @type {{ handler: number, filter: number, context: number, wide: boolean } | null} */
    let externalUi = null;
    /** @type {{ handler: number, filter: number, context: number } | null} */
    let recordUi = null;
    /**
     * Where MsiEnableLog asked the installations of this process to be
     * logged: which kinds of message, and whether the file is started afresh
     * at its first line or added to.
     *
     * @type {{ mode: number, path: string, fresh: boolean } | null}
     */
    let log = null;

    /**
     * What the installer notes as it goes: to the journal, and an
     * informational line of the log file when the file takes those -- an
     * action's end and what it returned are read there.
     *
     * @param {string} text
     */
    const note = text=>{
        host.log?.(text);
        if (log && (log.mode & (1 << (INSTALLMESSAGE.INFO >>> 24))) !== 0)
        {
            writeLog([text]);
        }
    };

    /**
     * Adds lines to the log. The file is ANSI, as the installer writes it
     * unless a policy asks for Unicode, and is opened for each line, so a
     * line is on the volume once it is written, whatever happens next --
     * which is what the flush-each-line attribute asks for and what any
     * reader of a failed installation's log needs.
     *
     * @param {string[]} lines
     */
    const writeLog = lines=>{
        if (!log)
        {
            return;
        }
        const files = host.files;
        const path = host.fullPath(log.path);
        try
        {
            const node = files.open(path, { write: true, create: true, truncate: log.fresh });
            if (!node)
            {
                return;
            }
            const at = log.fresh ? 0 : files.stat(path)?.size ?? 0;
            const bytes = encodeAnsi(lines.map(line=>`${line}\r\n`).join(''));
            if (writeAndClose(files, node, bytes, at))
            {
                log.fresh = false;
            }
            else
            {
                host.log?.(`The installer's log ${path} could not be written: disk full`);
            }
        }
        catch (e){
            host.log?.(`The installer's log ${path} could not be written: ${e}`);
        }
    };

    /** "10/8/2026  9:05:12", as the log's opening and closing lines give the time. */
    const logTime = ()=>{
        const now = new Date();
        const two = (/** @type {number} */ value)=>String(value).padStart(2, '0');
        return `${now.getMonth() + 1}/${now.getDate()}/${now.getFullYear()}  `
            + `${now.getHours()}:${two(now.getMinutes())}:${two(now.getSeconds())}`;
    };

    /**
     * A message's lines in the log, when the log takes its kind. A session's
     * start and end open and close it; a progress message is never a line,
     * since INSTALLLOGMODE_PROGRESS is the bit that asks for the properties
     * to be listed at the end instead.
     *
     * @param {number} type @param {string} text
     * @param {import('./session.js').Session | null} session
     */
    const logMessage = (type, text, session)=>{
        if (!log)
        {
            return;
        }
        const kind = type & 0xff000000;
        if (kind === INSTALLMESSAGE.INITIALIZE)
        {
            writeLog([`=== Logging started: ${logTime()} ===`]);
            return;
        }
        if (kind === INSTALLMESSAGE.TERMINATE)
        {
            const lines = (log.mode & INSTALLLOGMODE_PROPERTYDUMP) !== 0 && session
                ? [...session.properties].sort(([a], [b])=>(a < b ? -1 : a > b ? 1 : 0))
                    .map(([name, value])=>`Property(S): ${name} = ${value}`) : [];
            writeLog([...lines, `=== Logging stopped: ${logTime()} ===`]);
            return;
        }
        if (kind === INSTALLMESSAGE.PROGRESS || text === ''
            || (log.mode & (1 << ((type >>> 24) & 0xff))) === 0)
        {
            return;
        }
        writeLog(text.split(/\r?\n/));
    };

    /**
     * A message's text: an action's start as "Action time: name. description",
     * anything else its record formatted.
     *
     * @param {number} type @param {import('./record.js').Record} record
     * @param {import('./session.js').Session | null} session
     */
    const messageText = (type, record, session)=>{
        const kind = type & 0xff000000;
        if (kind === INSTALLMESSAGE.ACTIONSTART)
        {
            const now = new Date();
            const two = (/** @type {number} */ value)=>String(value).padStart(2, '0');
            const description = fieldText(record, 2);
            return `Action ${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}`
                + `: ${fieldText(record, 1)}. ${description}`;
        }
        if (kind === INSTALLMESSAGE.INITIALIZE || kind === INSTALLMESSAGE.TERMINATE)
        {
            return '';
        }
        return formatRecord({ count: record.fields.length - 1, field: index=>{
            const value = record.fields[index] ?? null;
            return value !== null && typeof value === 'object' ? null : value;
        } }, session ? { property: session.getProperty } : null);
    };

    /**
     * Delivers a message: to a record handler, then a text handler, as the
     * program registered them; an error with neither goes to a message box
     * unless the interface is off. Answers what the interface answered.
     *
     * @param {number} type @param {import('./record.js').Record} record
     * @param {import('./session.js').Session | null} session
     * @param {unknown} [thread]  Whose call the message is part of; the
     *     caller's own when a program's call delivers it.
     */
    const deliver = async(type, record, session, thread = host.callerThread())=>{
        const kind = (type >>> 24) & 0xff;
        const bit = 1 << kind;
        // The log takes every message, whoever answers it.
        const text = messageText(type, record, session);
        logMessage(type, text, session);
        if (recordUi && (recordUi.filter & bit) !== 0)
        {
            const handle = open('record', record);
            try
            {
                const answer = await host.call(recordUi.handler,
                    [recordUi.context, type >>> 0, handle], thread);
                if (answer !== 0)
                {
                    return answer;
                }
            }
            finally
            {
                close(handle);
            }
        }
        if (externalUi && (externalUi.filter & bit) !== 0)
        {
            const bytes = externalUi.wide ? utf16z(text) : encodeAnsi(`${text}\0`);
            const block = host.allocate(bytes.length);
            guest.setBytes(block, bytes);
            try
            {
                const answer = await host.call(externalUi.handler,
                    [externalUi.context, type >>> 0, block], thread);
                if (answer !== 0)
                {
                    return answer;
                }
            }
            finally
            {
                host.free(block);
            }
        }
        const level = uiLevel & 0x0f;
        if ((type & 0xff000000) === INSTALLMESSAGE.ERROR
            || (type & 0xff000000) === INSTALLMESSAGE.FATALEXIT)
        {
            host.log?.(`Error: ${text}`);
            if (level !== INSTALLUILEVEL.NONE && host.messageBox && text !== '')
            {
                const caption = session?.getProperty('ProductName') || 'Windows Installer';
                return host.messageBox(text, caption, MB_ICONERROR | (type & 0xff));
            }
            return IDOK;
        }
        return 0;
    };

    // ----- installing -----------------------------------------------------

    /** @type {Map<import('./session.js').Session, import('./engine.js').Engine>} */
    const engines = new Map();

    /**
     * The engine a session runs its actions in.
     *
     * @param {import('./session.js').Session} session
     * @param {unknown} thread  Whose call the installation answers, read once
     *     at the call: past an await the processor's thread is any other.
     * @param {import('./engine.js').EngineHost} [within]  The installation this one is
     *     part of, whose undoing undoes this one's changes too.
     */
    const engineFor = (session, thread, within)=>{
        let engine = engines.get(session);
        if (!engine)
        {
            /** @type {import('./engine.js').Engine} */
            const made = {
                session,
                thread,
                executing: false,
                ran: new Set(),
                commit: [],
                async: [],
                host: {
                    files: within?.files ?? host.files,
                    memory,
                    hive: within?.hive ?? host.hive,
                    registration: within?.registration ?? registration,
                    message: (type, record)=>deliver(type, record, session, made.thread),
                    openHandle: (owner, deferred)=>open('session', { session: owner, deferred },
                        owner.db),
                    closeHandle: close,
                    callDll: (path, entry, args)=>callDll(path, entry, args, made.thread),
                    startDll: (path, entry, args)=>startDll(path, entry, args, made.thread),
                    runExe: async(commandLine, directory, wait)=>
                        host.runExe?.(commandLine, directory, wait, made.thread) ?? null,
                    startExe: async(commandLine, directory)=>
                        host.startExe?.(commandLine, directory, made.thread) ?? null,
                    registerTypeLib: (path, helpDir)=>registerTypeLib(path, helpDir, made.thread),
                    unregisterTypeLib: (libId, major, minor, language)=>
                        unregisterTypeLib(libId, major, minor, language, made.thread),
                    removeProduct: (product, features)=>maintain(product,
                        `REMOVE=${quoted(features)}`, made.thread, made.host),
                    installNested: (kind, source, commandLine)=>installNested(session, kind,
                        source, commandLine, made),
                    cachePackage,
                    runScript: script=>runScript(made, script),
                    applyDelta: (old, delta, output)=>{
                        const result = applyDeltaPatch(old, delta, 0, { output });
                        return { code: result.code, bytes: result.bytes ?? null };
                    },
                    registerPatches: async(productCode, folder)=>{
                        for (const entry of sessionPatches.get(session) ?? [])
                        {
                            const kept = entry.fresh
                                ? await keepCopy(entry.path, folder, '.msp') : entry.path;
                            if (entry.fresh && kept)
                            {
                                made.rollback?.created(kept);
                            }
                            made.host.registration.registerPatch(productCode, entry.patch.code,
                                kept ?? entry.path, entry.transforms);
                        }
                        const removed = session.getProperty('MSIPATCHREMOVE').split(';')
                            .map(entry=>entry.trim()).filter(Boolean);
                        for (const code of removed)
                        {
                            const local = registration.patches(productCode)
                                .find(item=>item.code.toUpperCase() === code.toUpperCase());
                            made.host.registration.unregisterPatch(productCode, code);
                            if (local && local.localPackage.toLowerCase()
                                .startsWith(folder.toLowerCase()))
                            {
                                made.host.files.remove(local.localPackage);
                            }
                        }
                    },
                    fileVersion: async path=>{
                        const block = await host.versionInfo?.(path) ?? null;
                        const fixed = block ? fixedInfo(block) : null;
                        return fixed ? `${fixed.ms >>> 16}.${fixed.ms & 0xffff}.`
                            + `${fixed.ls >>> 16}.${fixed.ls & 0xffff}` : null;
                    },
                    sourcePackage: async()=>{
                        const product = session.getProperty('ProductCode');
                        const list = registration.sourceList(product);
                        const name = list ? valueText(host.hive.getValue(list, 'PackageName'))
                            : null;
                        const folder = session.getProperty('SourceDir');
                        const db = name && folder ? await loadDatabase(`${folder}${name}`) : null;
                        if (db)
                        {
                            heldFiles.carry(session.db, db);
                        }
                        return db;
                    },
                    divergence: host.divergence,
                    // What the engine notes is an informational line of the
                    // log file too, when the file takes those: an action's
                    // end and what it returned are read there.
                    log: note,
                },
            };
            engine = made;
            engines.set(session, engine);
        }
        return engine;
    };

    /**
     * A script custom action: the script run in the engine's own script
     * engine with the Session object named, then -- when the action names
     * one -- its function called, whose answer is read as a library action's
     * (IDOK success, IDCANCEL the user's exit, IDABORT failure). A script
     * that fails fails the action; one in a language no engine is offered
     * for says so.
     *
     * @param {import('./engine.js').Engine} engine
     * @param {{ language: 'jscript' | 'vbscript', text: string, entry: string | null,
     *     data: string | null, action: string }} script
     * @returns {Promise<number>}
     */
    const runScript = async(engine, script)=>{
        const make = SCRIPT_ENGINES[script.language];
        if (!make)
        {
            host.divergence?.(`custom action ${script.action}`,
                `no ${script.language} engine to run it`);
            return ERROR_INSTALL_FAILURE;
        }
        const { session } = engine;
        const owner = { session, deferred: script.data };
        const installer = installerObject({
            windows: host.machine().windows, registration,
            environment: name=>host.machine().environment(name),
            fileVersion: async path=>{
                const full = resolvePath(path);
                const block = full === null ? null : await host.versionInfo?.(full) ?? null;
                const fixed = block ? fixedInfo(block) : null;
                return fixed ? `${fixed.ms >>> 16}.${fixed.ms & 0xffff}.`
                    + `${fixed.ls >>> 16}.${fixed.ls & 0xffff}` : null;
            },
            fileSize: path=>{
                const stat = statPath(path);
                return stat && !stat.isDirectory ? stat.size : null;
            },
            format: record=>session.format(record),
        });
        const scripting = make({
            // The one class an installer's script asks for that this machine
            // has a server for: the installer's own object model.
            /** @param {string} progId */
            createObject: progId=>{
                if (/^WindowsInstaller\.Installer(\.\d+)?$/i.test(progId))
                {
                    return installer;
                }
                throw new ExternalError(CTL_E_CANTCREATEOBJECT,
                    `ActiveX component can't create object: ${progId}`);
            },
            // VBScript's MsgBox, which an installer's script shows as any
            // other box of the installation's.
            msgBox: host.messageBox ? (/** @type {string} */ prompt,
                /** @type {number} */ buttons, /** @type {string} */ title)=>
                /** @type {any} */ (host.messageBox)(prompt, title, buttons) : undefined,
            divergence: host.divergence,
        });
        scripting.addNamedItem('Session', sessionObject(engine, {
            property: name=>propertyOf(owner, name),
            // A deferred action's Session reads its data; it sets nothing.
            setProperty: (name, value)=>{
                if (script.data === null)
                {
                    session.setProperty(name, value);
                }
            },
            doAction: action=>doAction(engine, action),
            sequence: table=>runSequence(engine, table),
            message: (kind, record)=>deliver(kind, record, session, engine.thread),
            installer,
            deferred: script.data !== null,
        }));
        try
        {
            await scripting.run(script.text);
            const answer = script.entry ? await scripting.call(script.entry, []) : undefined;
            const status = typeof answer === 'number' ? answer : IDOK;
            return SCRIPT_ANSWERS.get(status) ?? ERROR_SUCCESS;
        }
        catch (e){
            const error = /** @type {any} */ (e);
            host.log?.(`Custom action ${script.action}: script error ${error?.number ?? ''} `
                + `${error?.description ?? error?.message ?? String(e)}`
                + `${error?.line ? ` at line ${error.line}` : ''}.`);
            return ERROR_INSTALL_FAILURE;
        }
    };

    /**
     * Runs part of an installation as the call of `thread`: an action a
     * custom action asks for runs on the custom action's thread.
     *
     * @template T
     * @param {import('./engine.js').Engine} engine @param {unknown} thread
     * @param {() => Promise<T>} run
     * @returns {Promise<T>}
     */
    const asCallOf = async(engine, thread, run)=>{
        const before = engine.thread;
        engine.thread = thread;
        try
        {
            return await run();
        }
        finally
        {
            engine.thread = before;
        }
    };

    /**
     * @template T
     * @param {unknown} thread @param {() => T} fn
     * @returns {T}
     */
    const on = (thread, fn)=>(host.answering ? host.answering(thread, fn) : fn());

    /**
     * Bytes as a NUL-terminated string in the guest for as long as `use` runs.
     *
     * @template T
     * @param {string} text @param {(address: number) => T | Promise<T>} use
     * @returns {Promise<T>}
     */
    const withString = async(text, use)=>{
        const bytes = encodeAnsi(`${text}\0`);
        const block = host.allocate(bytes.length);
        guest.setBytes(block, bytes);
        try
        {
            return await use(block);
        }
        finally
        {
            host.free(block);
        }
    };

    /**
     * Loads a library, calls one of its exports and frees it, as the
     * installer runs a library action.
     *
     * @param {string} path @param {string} entry @param {number[]} args
     * @param {unknown} thread  The installation's: its DllMain and its export run there.
     * @returns {Promise<number | null>}
     */
    async function callDll(path, entry, args, thread){
        const width = await libraryBits(path);
        if (width !== null && host.bits !== undefined && width !== host.bits)
        {
            return callInServer(path, entry, args[0] ?? 0, width, thread);
        }
        const module = await withString(path, name=>on(thread, ()=>host.libraries.loadAnsi(name)));
        if (!module)
        {
            note(`Library ${path} could not be loaded.`);
            return null;
        }
        try
        {
            const address = await withString(entry,
                name=>on(thread, ()=>host.libraries.procAddress(module >>> 0, name)));
            if (!address)
            {
                note(`Library ${path} has no export ${entry}.`);
                return null;
            }
            return (await host.call(address, args, thread)) >>> 0;
        }
        finally
        {
            await on(thread, ()=>host.libraries.free(module >>> 0));
        }
    }

    /**
     * A library's width from its headers, or null when it is not one.
     *
     * @param {string} path
     * @returns {Promise<32 | 64 | null>}
     */
    const libraryBits = async path=>{
        // Its headers alone, in the first page, as GetBinaryType reads them.
        const bits = await withPath(path, head=>{
            try
            {
                return parsePe(head, { wide: true }).bits === 64 ? 64 : 32;
            }
            catch {
                return null;
            }
        }, 0x1000);
        return bits === NO_ROOM ? null : bits;
    };

    /**
     * A library action of the other width, as Windows Installer runs one: in
     * a custom action server of the library's width, msiexec.exe from the
     * system folder that has it, handed the library and entry and answered
     * for each call the action makes on its session (`remote.js`).
     *
     * @param {string} path @param {string} entry @param {number} handle
     * @param {32 | 64} width @param {unknown} thread
     * @returns {Promise<number | null>}
     */
    async function callInServer(path, entry, handle, width, thread){
        const owner = sessionOf(handle);
        const launch = host.startServer;
        if (!owner || !host.run || !launch)
        {
            note('No custom action server available.');
            return null;
        }
        const directory = width === 64 ? SYSNATIVE_DIRECTORY : WOW64_DIRECTORY;
        let code;
        try
        {
            code = await serveCustomAction(host.run, { library: path, entry },
                read=>sessionCalls(owner, thread, read),
                at=>launch(`"${directory}\\msiexec.exe" -Embedding`, at),
                detail=>host.divergence?.('MSI', detail));
        }
        catch (e){
            if (!roomDenied(e))
            {
                throw e;
            }
            // The action failed, and the installation goes back as after any that did.
            note(`No memory for the custom action server of ${path}.`);
            return null;
        }
        if (code === null)
        {
            note('The custom action server for ' + path + ' ended without an answer.');
        }
        return code;
    }

    /**
     * What a custom action server asks of the session it acts for, answered
     * in values: the calls the action made on its session handle, and on the
     * views it opened on the active database, which are kept here by number.
     *
     * @param {{ session: import('./session.js').Session, deferred: string | null }} owner
     * @param {unknown} thread  The installation's, which an action, a
     *     message's handler and the installer's own calls run on.
     * @param {import('./remote.js').ReadField} read
     */
    const sessionCalls = (owner, thread, read)=>{
        const db = owner.session.active;
        /** @type {Map<number, any>} */
        const views = new Map();
        let nextView = 1;
        return {
            /** @param {string} name */
            getProperty: name=>propertyOf(owner, name),
            /** @param {string} name @param {number} offset @param {Uint8Array} into */
            readStream: (name, offset, into)=>fillStream(
                databaseStream(db, name, db.streamSize(name) ?? 0), offset, into),
            /** @param {string} name @param {string | null} value */
            setProperty: (name, value)=>{
                if (!name)
                {
                    return ERROR_FUNCTION_FAILED;
                }
                if (owner.deferred === null)
                {
                    owner.session.setProperty(name, value);
                }
                return ERROR_SUCCESS;
            },
            /** @param {string} text */
            evaluate: text=>owner.session.evaluate(text),
            /** @param {string} name */
            doAction: name=>{
                const engine = engineFor(owner.session, thread);
                return asCallOf(engine, thread, ()=>doAction(engine, name));
            },
            /** @param {number} mode */
            mode: mode=>modeOf(owner, mode),
            language: ()=>Number(owner.session.getProperty('ProductLanguage')) || 0,
            /** @param {string} folder */
            targetPath: folder=>owner.session.folders.get(folder)?.target ?? null,
            /** @param {string} name */
            componentState: name=>{
                const component = owner.session.components.get(name);
                return component ? [component.installed, component.action] : null;
            },
            /** @param {any[]} fields */
            format: fields=>owner.session.format(recordFrom(fields, read), owner.deferred !== null),
            /** @param {number} type @param {any[]} fields */
            message: (type, fields)=>deliver(type >>> 0, recordFrom(fields, read), owner.session,
                thread),
            /** @param {string} query */
            openView: query=>{
                const result = openView(db, query);
                if ('error' in result)
                {
                    return [result.error, 0];
                }
                views.set(nextView, result.view);
                return [ERROR_SUCCESS, nextView++];
            },
            /** @param {number} id @param {any[] | null} fields */
            execute: (id, fields)=>views.get(id)?.execute(fields === null ? null
                : recordFrom(fields, read)) ?? ERROR_INVALID_HANDLE,
            /** @param {number} id */
            fetch: id=>{
                const view = views.get(id);
                if (!view)
                {
                    return [ERROR_INVALID_HANDLE, null];
                }
                if (!view.executed)
                {
                    return [ERROR_FUNCTION_FAILED, null];
                }
                const record = view.fetch();
                return record ? [ERROR_SUCCESS, fieldsOf(record)]
                    : [view.kind === 'select' ? ERROR_NO_MORE_ITEMS : ERROR_FUNCTION_FAILED, null];
            },
            /** @param {number} id */
            closeView: id=>{
                const view = views.get(id);
                view?.close();
                return view ? ERROR_SUCCESS : ERROR_INVALID_HANDLE;
            },
            /** @param {number} id */
            release: id=>{
                views.delete(id);
                return ERROR_SUCCESS;
            },
            // As a commit of the active database through its own handle does.
            commit: ()=>(db.readOnly ? ERROR_SUCCESS
                : saveDatabase(db, owner.session.packagePath)),
            /** @param {string} table */
            primaryKeys: table=>{
                const found = db.table(table);
                return found ? [ERROR_SUCCESS, [table, ...found.columns.filter(isKey)
                    .map((/** @type {any} */ column)=>column.name)]] : [ERROR_INVALID_TABLE, null];
            },
        };
    };

    /**
     * The custom action server's side (msiexec.exe -Embedding): the library
     * and entry the installation hands it, loaded and called with a session
     * handle whose calls go back to the installation; its answer handed back.
     *
     * @param {number} at  The installation's link in the run.
     * @param {unknown} thread  the server's own, which the action runs on
     * @returns {Promise<number>}  the server's exit code
     */
    async function serveAsServer(at, thread){
        if (!host.run)
        {
            return 1;
        }
        return runCustomAction(host.run, at, async(start, client)=>{
            const handle = open('remote-session', { client });
            try
            {
                return await callDll(start.library, start.entry, [handle], thread)
                    ?? ERROR_INSTALL_FAILURE;
            }
            finally
            {
                close(handle);
            }
        }, detail=>host.divergence?.('MSI', detail));
    }

    /**
     * Loads a library and starts one of its exports on a thread of its own,
     * which goes on after this returns: a library action that runs beside the
     * installation. The library is freed when the installation asks, where
     * its own thread stands still: the action's thread ends whenever it does,
     * and a DllMain run then would be run on whatever thread was on the
     * processor, in the middle of its own code.
     *
     * @param {string} path @param {string} entry @param {number[]} args
     * @param {unknown} installing  The installation's thread.
     * @returns {Promise<{ done: Promise<number | null>, stop: () => void,
     *     free: () => Promise<unknown> } | null>}
     */
    async function startDll(path, entry, args, installing){
        const threads = host.threads;
        if (!threads)
        {
            host.divergence?.('MSI', 'a custom action that runs beside the installation has no'
                + ' thread to run on');
            return null;
        }
        const width = await libraryBits(path);
        if (width !== null && host.bits !== undefined && width !== host.bits)
        {
            host.divergence?.('MSI', `${path} is ${width}-bit and runs beside the installation:`
                + ' a custom action server runs a library of the other width only in sequence');
            return null;
        }
        const module = await withString(path,
            name=>on(installing, ()=>host.libraries.loadAnsi(name)));
        if (!module)
        {
            return null;
        }
        const free = async()=>on(installing, ()=>host.libraries.free(module >>> 0));
        const address = await withString(entry,
            name=>on(installing, ()=>host.libraries.procAddress(module >>> 0, name)));
        const thread = address
            ? await on(installing, ()=>threads.start(address >>> 0, args[0] ?? 0)) : 0;
        if (!thread)
        {
            await free();
            return null;
        }
        const done = (async()=>{
            const ended = threads.ended(thread);
            if (ended === null)
            {
                throw new Error('MSI: a library action\'s thread has no end to wait on');
            }
            await ended;
            const code = await threads.exitCode(thread);
            await threads.close(thread);
            return code >>> 0;
        })();
        return { done, free, stop: ()=>{
            threads.terminate(thread);
        } };
    }

    /**
     * Lends `use` a way to open files on the volume as byte sources, and
     * closes every one it opened once `use` is done with them.
     *
     * @template T
     * @param {(openFile: (path: string) => import('./compound.js').ByteSource | null)
     *     => Promise<T>} use
     * @returns {Promise<T>}
     */
    const withFiles = async use=>{
        /** @type {any[]} */
        const nodes = [];
        /** @param {string} path */
        const openFile = path=>{
            const full = resolvePath(path);
            const stat = full === null ? null : host.files.stat(full);
            const node = full !== null && stat && !stat.isDirectory
                ? host.files.open(full, { read: true, shareWrite: true }) : null;
            if (!node)
            {
                return null;
            }
            nodes.push(node);
            return { size: stat.size, read: (/** @type {number} */ offset,
                /** @type {number} */ length)=>host.files.read(node, offset, length) };
        };
        try
        {
            return await use(openFile);
        }
        finally
        {
            for (const node of nodes)
            {
                host.files.close(node);
            }
        }
    };

    /**
     * What a summary information handle belongs to: its database, the file
     * when it was opened by path, whether it was opened for changes and
     * whether any were made.
     *
     * @type {WeakMap<Map<number, any>, { db: import('./database.js').Database,
     *     path: string | null, changed: boolean, readOnly: boolean }>}
     */
    const summaries = new WeakMap();

    /**
     * Writes a database to a file: into a new file beside it first, then in
     * its place -- the database still reads its streams from the file it
     * replaces -- and the database then reads from the new one. Its tables,
     * which open views hold, and its string numbers stay as they were.
     *
     * @param {import('./database.js').Database} db @param {string} target
     * @param {Parameters<typeof writeDatabase>[2]} [options]
     * @returns {Promise<number>}
     */
    const saveDatabase = async(db, target, options)=>{
        const temporary = `${target}.tmp`;
        const node = host.files.open(temporary,
            { read: false, write: true, create: true, truncate: true });
        if (!node)
        {
            return ERROR_FUNCTION_FAILED;
        }
        try
        {
            await writeDatabase(db, {
                write: (offset, bytes)=>{
                    if (writeAt(host.files, node, offset, bytes) !== bytes.length)
                    {
                        throw new Error('incomplete database write');
                    }
                },
            }, options);
        }
        catch (e){
            host.files.close(node);
            host.files.remove(temporary);
            host.log?.(`${target}: ${/** @type {Error} */ (e).message}`);
            return ERROR_FUNCTION_FAILED;
        }
        host.files.close(node);
        heldFiles.put(db, null);
        if (host.files.stat(target))
        {
            host.files.remove(target);
        }
        if (!host.files.rename(temporary, target))
        {
            return ERROR_FUNCTION_FAILED;
        }
        const fresh = await loadDatabase(target);
        if (fresh)
        {
            for (const name of /** @type {const} */ (['hasStream', 'streamSize', 'readStream',
                'readStreamRange', 'writeStream', 'streamNames', 'compound', 'summaryStream',
                'setSummaryStream']))
            {
                /** @type {any} */ (db)[name] = /** @type {any} */ (fresh)[name];
            }
            heldFiles.move(fresh, db);
        }
        return ERROR_SUCCESS;
    };

    /**
     * A file copied whole into the machine's Installer folder under a name
     * of its own; its path, or null when it could not be copied.
     *
     * @param {string} path @param {string} folder @param {string} extension
     */
    const keepCopy = async(path, folder, extension)=>{
        const full = resolvePath(path);
        if (full === null || !host.files.stat(full))
        {
            return null;
        }
        if (!host.files.stat(folder.replace(/\\$/, ''))?.isDirectory)
        {
            host.files.mkdir(folder.replace(/\\$/, ''));
        }
        const name = `${folder.replace(/\\$/, '')}\\`
            + `${Math.floor(Math.random() * 0x100000000).toString(16)}${extension}`;
        return await copyFile(host.files, full, name) ? name : null;
    };

    /**
     * A copy of an installed package for the machine to keep, as Windows
     * keeps one in its Installer folder for a repair or a removal: the
     * package as it shipped, its embedded cabinets left out. Null when it
     * could not be written.
     *
     * @param {string} packagePath @param {string} folder  The machine's Installer folder.
     * @returns {Promise<string | null>}
     */
    const cachePackage = async(packagePath, folder)=>{
        const db = await loadDatabase(packagePath);
        if (!db)
        {
            return null;
        }
        if (!host.files.stat(folder)?.isDirectory)
        {
            host.files.mkdir(folder);
        }
        const name = `${folder.replace(/\\$/, '')}\\${Math.floor(Math.random() * 0x100000000).toString(16)}.msi`;
        const cabinets = embeddedCabinets(db);
        const code = await saveDatabase(db, name, { omitStreams: stream=>cabinets.has(stream) });
        heldFiles.letGo(db);
        return code === ERROR_SUCCESS ? name : null;
    };

    /**
     * The full path a program's text names, or null when it names none: an
     * empty string, or one no drive holds. A package path of that kind is a
     * package that is not there, not a failure of the layer.
     *
     * @param {string} path
     * @returns {string | null}
     */
    const resolvePath = path=>{
        try
        {
            return host.fullPath(path);
        }
        catch (e){
            const code = /** @type {{ code?: string }} */ (e)?.code;
            if (code === 'INVALID_PATH' || code === 'NO_SUCH_DRIVE')
            {
                return null;
            }
            throw e;
        }
    };

    /** The entry a program's path names, or null for none. @param {string} path */
    const statPath = path=>{
        const full = resolvePath(path);
        return full === null ? null : host.files.stat(full);
    };

    /**
     * `use` on the file a program's path names, or its first `length`
     * bytes, read into the process to parse (`vfs.js` withFile): its answer,
     * NO_ROOM, or null where there is no file.
     *
     * @template T
     * @param {string} path @param {(bytes: Uint8Array) => T} use @param {number} [length]
     * @returns {Promise<T | typeof NO_ROOM | null>}
     */
    const withPath = async(path, use, length)=>{
        const full = resolvePath(path);
        return full === null ? null : await withFile(host.files, memory, full, use, length);
    };

    /**
     * Writes the file a program's path names; false when it names none.
     *
     * @param {string} path @param {Uint8Array} bytes
     */
    const writePath = (path, bytes)=>{
        const full = resolvePath(path);
        return full !== null && writeFile(host.files, full, bytes);
    };

    /**
     * A database out of a file on the volume, read where it lies: the caller
     * keeps it (`heldFiles`) or lets it go.
     *
     * @param {string} path
     * @returns {Promise<import('./database.js').Database | null>}
     */
    const loadDatabase = async path=>{
        const full = resolvePath(path);
        const stat = full === null ? null : host.files.stat(full);
        if (!stat || stat.isDirectory)
        {
            return null;
        }
        const node = host.files.open(full, { read: true, shareWrite: true });
        if (!node)
        {
            return null;
        }
        try
        {
            const db = await openDatabase(await openCompound({
                size: stat.size,
                read: (offset, length)=>host.files.read(node, offset, length),
                readInto: (offset, length, put)=>host.files.readInto(node, offset, length, put),
            }));
            heldFiles.put(db, node);
            return db;
        }
        catch (e){
            host.files.close(node);
            host.log?.(`${full}: ${/** @type {Error} */ (e).message}`);
            return null;
        }
    };

    /**
     * A patch file opened, its cabinets read inside it for as long as it is
     * kept (`heldFiles`); the patch, or the error the patch calls answer.
     *
     * @param {string} path @returns {Promise<import('./patch.js').Patch | number>}
     */
    const loadPatch = async path=>{
        const full = resolvePath(path);
        const stat = full === null ? null : host.files.stat(full);
        const node = full !== null && stat && !stat.isDirectory
            ? host.files.open(full, { read: true, shareWrite: true }) : null;
        if (!node)
        {
            return ERROR_PATCH_PACKAGE_OPEN_FAILED;
        }
        const patch = await openPatch({ size: stat.size,
            read: (offset, length)=>host.files.read(node, offset, length),
            readInto: (offset, length, put)=>host.files.readInto(node, offset, length, put) });
        if (typeof patch === 'number')
        {
            host.files.close(node);
        }
        else
        {
            heldFiles.put(patch, node);
        }
        return patch;
    };

    /**
     * The patches an installation applies, with where each came from: those
     * its PATCH property names and those already applied to the product,
     * less the ones MSIPATCHREMOVE takes away.
     *
     * @type {WeakMap<import('./session.js').Session, { patch: import('./patch.js').Patch,
     *     path: string, fresh: boolean, transforms: string }[]>}
     */
    const sessionPatches = new WeakMap();

    /**
     * Applies an installation's patches to its package before the session
     * reads it. The database carries every patch file opened here.
     *
     * @param {import('./database.js').Database} db @param {string} commandLine
     */
    const patchesFor = async(db, commandLine)=>{
        const properties = parseCommandLine(commandLine);
        const productCode = String(db.table('Property')?.rows
            .find((/** @type {any[]} */ row)=>row[0] === 'ProductCode')?.[1] ?? '');
        const removing = new Set((properties.get('MSIPATCHREMOVE') ?? '').split(';')
            .map(entry=>entry.trim().toUpperCase()).filter(Boolean));
        /** @type {{ patch: import('./patch.js').Patch, path: string, fresh: boolean }[]} */
        const found = [];
        for (const path of (properties.get('PATCH') ?? '').split(';').map(entry=>entry.trim())
            .filter(Boolean))
        {
            const patch = await loadPatch(path);
            if (typeof patch === 'number')
            {
                return patch;
            }
            heldFiles.carry(db, patch);
            found.push({ patch, path: resolvePath(path) ?? path, fresh: true });
        }
        for (const installed of registration.patches(productCode))
        {
            if (removing.has(installed.code.toUpperCase()) || removing.has(installed.localPackage
                .toUpperCase()))
            {
                continue;
            }
            const patch = await loadPatch(installed.localPackage);
            if (typeof patch !== 'number')
            {
                heldFiles.carry(db, patch);
                found.push({ patch, path: installed.localPackage, fresh: false });
            }
        }
        const chosen = effectivePatches(found.map(entry=>entry.patch));
        const applied = [];
        for (const entry of found.filter(item=>chosen.includes(item.patch)))
        {
            const code = await applyPatch(db, entry.patch, { productCode, log: host.log });
            if (code !== ERROR_SUCCESS)
            {
                if (entry.fresh)
                {
                    return code;
                }
                continue;
            }
            applied.push({ ...entry, transforms: entry.patch.transforms
                .map(name=>`:${name}`).join(';') });
        }
        return applied;
    };

    /**
     * A package opened as a session: a path, or "#n" for a database handle
     * already open. The caller keeps the session's database or lets it go.
     *
     * @param {string} path @param {string} [commandLine]
     * @param {{ db: import('./database.js').Database, packagePath: string }} [given]
     *     A package already open -- one nested in another's storage.
     */
    const openSession = async(path, commandLine = '', given)=>{
        const byHandle = given ? null : /^#(\d+)$/.exec(path);
        const opened = byHandle ? get(Number(byHandle[1]), 'database') : null;
        const packagePath = given?.packagePath ?? (byHandle ? opened?.path ?? ''
            : resolvePath(path) ?? '');
        const db = given?.db ?? (byHandle ? opened?.db ?? null : await loadDatabase(packagePath));
        if (!db)
        {
            return ERROR_INSTALL_PACKAGE_OPEN_FAILED;
        }
        /** The refusal, the package opened here closed with it. @param {number} code */
        const refused = code=>{
            if (!byHandle)
            {
                heldFiles.letGo(db);
            }
            return code;
        };
        // The transforms the installation names, applied to the package before
        // anything is read from it. A database handed over by handle is the
        // caller's, transformed already if it wanted that.
        const transforms = byHandle ? '' : parseCommandLine(commandLine).get('TRANSFORMS')
            ?? String(db.table('Property')?.rows
                .find((/** @type {any[]} */ row)=>row[0] === 'TRANSFORMS')?.[1] ?? '');
        if (transforms !== '')
        {
            const applied = await withFiles(openFile=>applyTransformList(db, transforms,
                { packagePath, openFile, log: host.log }));
            if (applied.code !== ERROR_SUCCESS)
            {
                host.log?.(`${packagePath}: transforms ${transforms} answered ${applied.code}.`);
                return refused(ERROR_INSTALL_TRANSFORM_FAILURE);
            }
        }
        const patched = byHandle ? [] : await patchesFor(db, commandLine);
        if (typeof patched === 'number')
        {
            return refused(patched);
        }
        db.readOnly = true;
        const session = createSession({
            db, packagePath, machine: host.machine(), commandLine,
            isInstalled: code=>registration.productState(code) === INSTALLSTATE.DEFAULT,
            installed: {
                feature: registration.featureInstalled,
                component: (product, id)=>registration.componentPath(product, id) !== null,
                sharedWith: registration.sharedWith,
            },
        });
        session.setProperty('UILevel', String(uiLevel & 0x0f || INSTALLUILEVEL.BASIC));
        sessionPatches.set(session, patched);
        // Run from the machine's own copy, the package's source is where it
        // was installed from, as the product's records say.
        const product = session.getProperty('ProductCode');
        const kept = registration.productInfo(product, 'LocalPackage');
        const source = registration.productInfo(product, 'InstallSource');
        if ('value' in kept && kept.value.toLowerCase() === packagePath.toLowerCase()
            && 'value' in source && source.value !== '')
        {
            session.setProperty('SourceDir', source.value);
            session.setProperty('SOURCEDIR', source.value);
        }
        return session;
    };

    /**
     * MsiInstallProduct's work: the UI sequence, which starts the execute one
     * by ExecuteAction, when the interface is full or reduced; else that alone.
     *
     * @param {string} path @param {string} commandLine
     * @param {unknown} [thread]  Whose call the installation answers.
     * @param {{ db: import('./database.js').Database, packagePath: string }} [given]
     *     The package already open, for one nested in another's storage.
     * @param {import('./engine.js').EngineHost} [within]  As `engineFor` takes it.
     */
    const installPackage = async(path, commandLine, thread = host.callerThread(), given,
        within)=>
    {
        const session = await openSession(path, commandLine, given);
        if (typeof session === 'number')
        {
            return session;
        }
        heldFiles.keep(session.db);
        try
        {
            return await installSession(session, path, engineFor(session, thread, within));
        }
        finally
        {
            heldFiles.letGo(session.db);
        }
    };

    /**
     * The installation of an opened package.
     *
     * @param {import('./session.js').Session} session @param {string} path
     * @param {import('./engine.js').Engine} engine
     */
    const installSession = async(session, path, engine)=>{
        const { thread } = engine;
        session.setProperty('ACTION', session.getProperty('ACTION') || 'INSTALL');
        const advertising = session.getProperty('ACTION') === 'ADVERTISE';
        if (advertising && session.getProperty('ADVERTISE') === '')
        {
            session.setProperty('ADVERTISE', 'ALL');
        }
        session.setProperty('EXECUTEACTION', advertising ? 'ADVERTISE' : 'INSTALL');
        await deliver(INSTALLMESSAGE.INITIALIZE, createRecord(0), session, thread);
        const level = uiLevel & 0x0f;
        const ui = level === INSTALLUILEVEL.FULL || level === INSTALLUILEVEL.REDUCED;
        let code;
        try
        {
            code = advertising ? await runSequence(engine, 'AdvertiseExecuteSequence')
                : ui ? await runSequence(engine, 'InstallUISequence')
                    : await runSequence(engine, 'InstallExecuteSequence');
            if (!advertising && ui && code === ERROR_SUCCESS && !engine.ran.has('ExecuteAction')
                && session.script.length === 0 && session.getProperty('CostingComplete') !== '1')
            {
                code = await doAction(engine, 'ExecuteAction');
            }
        }
        finally
        {
            const late = await finishAsync(engine);
            if (code === ERROR_SUCCESS && late !== ERROR_SUCCESS)
            {
                code = late;
            }
            await deliver(INSTALLMESSAGE.TERMINATE, createRecord(0), session, thread);
            engines.delete(session);
        }
        if (code === ERROR_SUCCESS && session.mode.rebootAtEnd)
        {
            code = ERROR_SUCCESS_REBOOT_REQUIRED;
        }
        host.log?.(`Installation of ${path} answered ${code}.`);
        return code;
    };

    // ----- an installed product ---------------------------------------------

    /**
     * The copy of its package the machine kept for an installed product, or
     * the error a call on a product that is not installed answers.
     *
     * @param {string | null} productCode @returns {string | number}
     */
    const localPackage = productCode=>{
        if (productCode === null || squashGuid(productCode) === null)
        {
            return ERROR_INVALID_PARAMETER;
        }
        const state = registration.productState(productCode);
        if (state === INSTALLSTATE.ADVERTISED)
        {
            // Only advertised: its first use installs it from its source.
            const list = registration.sourceList(productCode);
            const net = list ? host.hive.open(list, 'Net') : null;
            const folder = net ? valueText(host.hive.getValue(net, '1')) : null;
            const name = list ? valueText(host.hive.getValue(list, 'PackageName')) : null;
            return folder && name ? `${folder}${name}` : ERROR_INSTALL_SOURCE_ABSENT;
        }
        if (state !== INSTALLSTATE.DEFAULT)
        {
            return ERROR_UNKNOWN_PRODUCT;
        }
        const info = registration.productInfo(productCode, 'LocalPackage');
        return 'value' in info && info.value !== '' ? info.value : ERROR_INSTALL_SOURCE_ABSENT;
    };

    /**
     * An installed product's package run again with the properties that ask
     * for a change: a removal, a repair, a feature added or taken away.
     *
     * @param {string | null} productCode @param {string} request
     * @param {unknown} [thread]  Whose call the installation answers.
     * @param {import('./engine.js').EngineHost} [within]  As `engineFor` takes it.
     */
    const maintain = async(productCode, request, thread = host.callerThread(), within)=>{
        const local = localPackage(productCode);
        return typeof local === 'number' ? local
            : installPackage(local, request, thread, undefined, within);
    };

    /**
     * A nested installation a custom action runs: a package stored in this
     * one's own file, a package beside this one's source, or an installed
     * product configured again -- each an installation of its own, answering
     * as MsiInstallProduct does.
     *
     * @param {import('./session.js').Session} parent
     * @param {'storage' | 'path' | 'product'} kind @param {string} source
     * @param {string} commandLine @param {import('./engine.js').Engine} engine  The parent's.
     */
    const installNested = async(parent, kind, source, commandLine, engine)=>{
        const { thread, host: within } = engine;
        if (kind === 'product')
        {
            return maintain(source, commandLine, thread, within);
        }
        if (kind === 'path')
        {
            const path = /^[A-Za-z]:\\|^\\\\/.test(source) ? source
                : `${parent.sourceDir}${source}`;
            return installPackage(path, commandLine, thread, undefined, within);
        }
        const compound = parent.db.compound;
        const storage = compound ? [...compound.root.children.values()]
            .find(node=>node.kind === 'storage' && node.name === source) : null;
        if (!compound || !storage)
        {
            return ERROR_INSTALL_PACKAGE_OPEN_FAILED;
        }
        const db = await openDatabase({ ...compound, root: storage }).catch(()=>null);
        return db ? installPackage(source, commandLine, thread,
            { db, packagePath: `${parent.packagePath.slice(0,
                parent.packagePath.lastIndexOf('\\') + 1)}${source}.msi` }, within)
            : ERROR_INSTALL_PACKAGE_INVALID;
    };

    /**
     * Calls one of oleaut32's exports from the installation, with the strings
     * and out-pointers it takes laid out in the guest for the call.
     *
     * @param {string} entry @param {(block: number) => number[]} args
     * @param {Uint8Array} data  Copied to the block first.
     * @param {unknown} thread
     * @returns {Promise<{ answer: number, block: Uint8Array } | null>}
     */
    const callOleaut = async(entry, args, data, thread)=>{
        const module = await withString('oleaut32.dll',
            name=>on(thread, ()=>host.libraries.loadAnsi(name)));
        if (!module)
        {
            return null;
        }
        const block = host.allocate(data.length);
        guest.setBytes(block, data);
        try
        {
            const address = await withString(entry,
                name=>on(thread, ()=>host.libraries.procAddress(module >>> 0, name)));
            if (!address)
            {
                return null;
            }
            const answer = (await host.call(address, args(block), thread)) >>> 0;
            return { answer, block: guest.snapshot(block, data.length) };
        }
        finally
        {
            host.free(block);
            await on(thread, ()=>host.libraries.free(module >>> 0));
        }
    };

    /**
     * RegisterTypeLibraries' registration of one file: loaded by oleaut32,
     * registered with the help folder the row names, released.
     *
     * @param {string} path @param {string | null} helpDir @param {unknown} thread
     */
    const registerTypeLib = async(path, helpDir, thread)=>{
        const name = utf16z(path);
        const help = helpDir === null ? new Uint8Array(0) : utf16z(helpDir);
        // The out-pointer first, then the path and the help folder.
        const data = new Uint8Array(4 + name.length + help.length);
        data.set(name, 4);
        data.set(help, 4 + name.length);
        const loaded = await callOleaut('LoadTypeLibEx',
            block=>[block + 4, REGKIND_NONE, block], data, thread);
        if (!loaded || loaded.answer !== 0)
        {
            return loaded?.answer ?? null;
        }
        const library = new DataView(loaded.block.buffer).getUint32(0, true);
        try
        {
            const registered = await callOleaut('RegisterTypeLib', block=>[library, block,
                helpDir === null ? 0 : block + name.length], data.subarray(4), thread);
            return registered?.answer ?? null;
        }
        finally
        {
            await host.call(guest.method(library, 2), [library], thread);
        }
    };

    /**
     * UnregisterTypeLibraries' undoing of one: UnRegisterTypeLib for the
     * library's GUID, version and language.
     *
     * @param {string} libId @param {number} major @param {number} minor
     * @param {number} language @param {unknown} thread
     */
    const unregisterTypeLib = async(libId, major, minor, language, thread)=>{
        const guid = parseGuid(libId);
        if (guid === null)
        {
            return null;
        }
        const done = await callOleaut('UnRegisterTypeLib',
            block=>[block, major, minor, language, SYS_WIN32], guid, thread);
        return done?.answer ?? null;
    };

    /**
     * MsiConfigureProduct(Ex): the whole product put in a state -- removed,
     * every feature local or run from source, or reconfigured as it is --
     * at an install level, the caller's own properties after.
     *
     * @param {string | null} productCode @param {number} level @param {number} state
     * @param {string} commandLine
     */
    const configureProduct = async(productCode, level, state, commandLine)=>{
        const request = PRODUCT_REQUESTS.get(state | 0);
        if (request === undefined)
        {
            return ERROR_INVALID_PARAMETER;
        }
        const levelText = (level | 0) === INSTALLLEVEL_DEFAULT ? ''
            : `INSTALLLEVEL=${(level | 0) === INSTALLLEVEL_MAXIMUM ? 32767 : level | 0}`;
        return maintain(productCode, [request, levelText, commandLine]
            .filter(part=>part !== '').join(' '));
    };

    // ----- sessions: what a custom action calls ---------------------------

    /**
     * The session a handle names, and whether it is a deferred action's.
     *
     * @param {number} handle
     * @returns {{ session: import('./session.js').Session, deferred: string | null } | null}
     */
    const sessionOf = handle=>get(handle, 'session');

    /** @param {{ session: any, deferred: string | null }} owner @param {string} name */
    const propertyOf = (owner, name)=>{
        if (owner.deferred === null)
        {
            return owner.session.getProperty(name);
        }
        // A deferred action sees its own data and a couple of facts, no more.
        if (name === 'CustomActionData')
        {
            return owner.deferred;
        }
        return name === 'ProductCode' || name === 'UserSID' ? owner.session.getProperty(name) : '';
    };

    /** @param {number} handle @returns {import('./record.js').Record | null} */
    const recordOf = handle=>get(handle, 'record');

    /**
     * A custom action server's handle: its session's, the active database's, or
     * a view the installation keeps for it by `id`.
     *
     * @param {number} handle @param {'remote-session' | 'remote-database' | 'remote-view'} kind
     * @returns {{ client: import('./remote.js').SessionClient, id: number } | null}
     */
    const remoteOf = (handle, kind)=>get(handle, kind);

    /**
     * MsiGetMode's answer for a session: 1 when it runs in that mode.
     *
     * @param {{ session: any, deferred: string | null }} owner @param {number} mode
     */
    const modeOf = (owner, mode)=>{
        const name = /** @type {Record<number, string>} */ (RUN_MODES)[mode];
        if (!name)
        {
            return 0;
        }
        // Only an action the script runs is scheduled; one run while the
        // script is written is immediate, and reads no CustomActionData.
        if (name === 'scheduled')
        {
            return owner.deferred !== null ? 1 : 0;
        }
        return /** @type {Record<string, boolean>} */ (owner.session.mode)[name] ? 1 : 0;
    };

    /**
     * A string into a buffer the caller sized for it, as the calls that hand
     * back a GUID or a feature's name take one: the text and its terminator.
     *
     * @param {boolean} wide @param {string} text @param {number} buffer
     */
    const putFixed = (wide, text, buffer)=>{
        guest.setBytes(buffer, wide ? utf16z(text) : encodeAnsi(`${text}\0`));
    };

    /** @type {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => any }>} */
    const exports = {
        ...createProductFunctions({
            registration, hive: host.hive, files: host.files, fullPath: host.fullPath, reader,
            statPath, withPath, answerString, putFixed, readU32, writeU32, get,
            guest,
            hashPath: async path=>{
                const full = resolvePath(path);
                return full === null ? null : fileMd5(host.files, full);
            },
            openPackage: async path=>{
                const db = await loadDatabase(path);
                if (db)
                {
                    heldFiles.letGo(db);
                }
                return db ? { compound: db.compound } : null;
            },
            maintain: (productCode, request)=>maintain(productCode, request),
            openProduct: async productCode=>{
                const local = localPackage(productCode);
                const session = typeof local === 'number' ? local : await openSession(local);
                if (typeof session !== 'number')
                {
                    heldFiles.letGo(session.db);
                }
                return session;
            },
            messageBox: host.messageBox
                ? (text, caption, type)=>/** @type {any} */ (host.messageBox)(text, caption, type)
                : undefined,
            openHandle: (kind, object)=>open(kind, object),
            advertise: (path, transforms)=>installPackage(path,
                `ACTION=ADVERTISE${transforms ? ` TRANSFORMS="${transforms}"` : ''}`),
            inspectPatch: async path=>{
                const patch = await loadPatch(path);
                if (typeof patch === 'number')
                {
                    return patch;
                }
                heldFiles.letGo(patch);
                return { code: patch.code, targets: patch.targets };
            },
            productCodeOf: async path=>{
                const db = await loadDatabase(path);
                if (db)
                {
                    heldFiles.letGo(db);
                }
                const row = db?.table('Property')?.rows
                    .find((/** @type {any[]} */ entry)=>entry[0] === 'ProductCode');
                return row ? String(row[1]) : null;
            },
            divergence: host.divergence,
        }),
        // ----- handles and records -----
        MsiCloseHandle: {
            sig: 'UINT MsiCloseHandle(MSIHANDLE hAny)',
            handler: ([handle])=>{
                if ((handle >>> 0) === 0)
                {
                    return ERROR_SUCCESS;
                }
                // A view the installation keeps for a custom action server goes there too.
                const remote = remoteOf(handle, 'remote-view');
                if (remote)
                {
                    void remote.client.ask('release', remote.id);
                }
                // A record's streams go with it: the heap blocks MsiRecordSetStream read into.
                const record = recordOf(handle);
                if (record)
                {
                    releaseStreams(record);
                }
                return close(handle) ? ERROR_SUCCESS : ERROR_INVALID_HANDLE;
            },
        },
        MsiCloseAllHandles: {
            sig: 'UINT MsiCloseAllHandles(void)',
            handler: ()=>{
                const count = handles.size;
                for (const [handle, { kind, object }] of [...handles])
                {
                    if (kind === 'record')
                    {
                        releaseStreams(object);
                    }
                    close(handle);
                }
                return count;
            },
        },
        MsiCreateRecord: {
            sig: 'MSIHANDLE MsiCreateRecord(UINT cParams)',
            handler: ([count])=>((count >>> 0) > MAX_FIELDS ? 0
                : open('record', createRecord(count >>> 0))),
        },
        MsiRecordGetFieldCount: {
            sig: 'UINT MsiRecordGetFieldCount(MSIHANDLE hRecord)',
            handler: ([handle])=>{
                const record = recordOf(handle);
                return record ? record.fields.length - 1 : -1;
            },
        },
        MsiRecordIsNull: {
            sig: 'BOOL MsiRecordIsNull(MSIHANDLE hRecord, UINT iField)',
            handler: ([handle, field])=>{
                const record = recordOf(handle);
                return record ? (isNull(record, field >>> 0) ? 1 : 0) : 0;
            },
        },
        MsiRecordDataSize: {
            sig: 'UINT MsiRecordDataSize(MSIHANDLE hRecord, UINT iField)',
            handler: ([handle, field])=>{
                const record = recordOf(handle);
                return record && (field >>> 0) < record.fields.length
                    ? dataSize(record, field >>> 0) : 0;
            },
        },
        MsiRecordGetInteger: {
            sig: 'int MsiRecordGetInteger(MSIHANDLE hRecord, UINT iField)',
            handler: ([handle, field])=>{
                const record = recordOf(handle);
                return record ? getInteger(record, field >>> 0) : MSI_NULL_INTEGER;
            },
        },
        MsiRecordSetInteger: {
            sig: 'UINT MsiRecordSetInteger(MSIHANDLE hRecord, UINT iField, int iValue)',
            handler: ([handle, field, value])=>{
                const record = recordOf(handle);
                if (!record)
                {
                    return ERROR_INVALID_HANDLE;
                }
                return setInteger(record, field >>> 0, value | 0) ? ERROR_SUCCESS
                    : ERROR_INVALID_PARAMETER;
            },
        },
        ...both('UINT MsiRecordGetString(MSIHANDLE hRecord, UINT iField, LPSTR szValueBuf, '
            + 'LPDWORD pcchValueBuf)', wide=>([handle, field, buffer, size])=>{
            const record = recordOf(handle);
            if (!record)
            {
                return ERROR_INVALID_HANDLE;
            }
            const value = record.fields[field >>> 0] ?? null;
            if (value !== null && typeof value === 'object')
            {
                return ERROR_INVALID_DATATYPE;
            }
            return answerString(wide, fieldText(record, field >>> 0), buffer, size);
        }),
        ...both('UINT MsiRecordSetString(MSIHANDLE hRecord, UINT iField, '
            + 'LPCSTR szValue)', wide=>([handle, field, text])=>{
            const record = recordOf(handle);
            if (!record)
            {
                return ERROR_INVALID_HANDLE;
            }
            return setString(record, field >>> 0, reader(wide)(text)) ? ERROR_SUCCESS
                : ERROR_INVALID_PARAMETER;
        }),
        ...both('UINT MsiRecordSetStream(MSIHANDLE hRecord, UINT iField, '
            + 'LPCSTR szFilePath)', wide=>async([handle, field, path])=>{
            const record = recordOf(handle);
            if (!record)
            {
                return ERROR_INVALID_HANDLE;
            }
            const name = reader(wide)(path);
            if (name === null)
            {
                const value = record.fields[field >>> 0] ?? null;
                if (value !== null && typeof value === 'object')
                {
                    value.position = 0;
                    return ERROR_SUCCESS;
                }
                return ERROR_INVALID_PARAMETER;
            }
            // The file read into a block of the process's heap the record holds,
            // as msi.dll keeps a stream on memory it read the file into.
            const full = resolvePath(name);
            const block = full === null ? null : await readIntoHeap(host.files, memory, full);
            if (block === NO_ROOM)
            {
                return ERROR_OUTOFMEMORY;
            }
            if (!block)
            {
                return ERROR_FILE_NOT_FOUND;
            }
            const { at, size } = block;
            /** @type {import('./record.js').StreamSource} */
            const stream = { size,
                read: (offset, length, use)=>guest.foldBytes(at + offset,
                    Math.max(0, Math.min(length, size - offset)),
                    (consume, start, part)=>use(part), /** @type {void} */ (undefined)),
                release: ()=>host.free(at) };
            if (!setStream(record, field >>> 0, stream))
            {
                stream.release?.();
                return ERROR_INVALID_PARAMETER;
            }
            return ERROR_SUCCESS;
        }),
        MsiRecordReadStream: {
            sig: 'UINT MsiRecordReadStream(MSIHANDLE hRecord, UINT iField, char *szDataBuf, '
                + 'LPDWORD pcbDataBuf)',
            handler: async([handle, field, buffer, size])=>{
                const record = recordOf(handle);
                if (!record)
                {
                    return ERROR_INVALID_HANDLE;
                }
                if ((size >>> 0) === 0 || (field >>> 0) >= record.fields.length)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                const value = record.fields[field >>> 0];
                if (value === null)
                {
                    writeU32(size, 0);
                    return ERROR_INVALID_DATA;
                }
                if (typeof value !== 'object')
                {
                    return ERROR_INVALID_DATATYPE;
                }
                if ((buffer >>> 0) === 0)
                {
                    value.position = 0;
                    writeU32(size, value.stream.size);
                    return ERROR_SUCCESS;
                }
                const want = Math.min(readU32(size), value.stream.size - value.position);
                let copied = 0;
                if (want > 0)
                {
                    await value.stream.read(value.position, want, bytes=>{
                        guest.setBytes(buffer + copied, bytes);
                        copied += bytes.length;
                    });
                }
                value.position += copied;
                writeU32(size, copied);
                return ERROR_SUCCESS;
            },
        },
        MsiRecordClearData: {
            sig: 'UINT MsiRecordClearData(MSIHANDLE hRecord)',
            handler: ([handle])=>{
                const record = recordOf(handle);
                if (!record)
                {
                    return ERROR_INVALID_HANDLE;
                }
                clearRecord(record);
                return ERROR_SUCCESS;
            },
        },
        ...both('UINT MsiFormatRecord(MSIHANDLE hInstall, MSIHANDLE hRecord, LPSTR szResultBuf, '
            + 'LPDWORD pcchResultBuf)', wide=>([install, handle, buffer, size])=>{
            const record = recordOf(handle);
            if (!record)
            {
                return ERROR_INVALID_HANDLE;
            }
            const remote = remoteOf(install, 'remote-session');
            if (remote)
            {
                return remote.client.askRecord('format', [], record)
                    .then(text=>answerString(wide, text ?? '', buffer, size));
            }
            const owner = sessionOf(install);
            const text = owner ? owner.session.format(record, owner.deferred !== null)
                : formatRecord({ count: record.fields.length - 1, field: index=>{
                    const value = record.fields[index] ?? null;
                    return value !== null && typeof value === 'object' ? null : value;
                } }, null);
            return answerString(wide, text, buffer, size);
        }),

        // ----- databases and views -----
        ...both('UINT MsiOpenDatabase(LPCSTR szDatabasePath, LPCSTR szPersist, '
            + 'MSIHANDLE *phDatabase)', wide=>async([path, persist, out])=>{
            const name = reader(wide)(path);
            if (name === null || (out >>> 0) === 0)
            {
                return ERROR_INVALID_PARAMETER;
            }
            // A persist value past the modes is a pointer: the file a commit
            // writes to, the database opened for changes.
            const outPath = (persist >>> 0) > 0xffff ? reader(wide)(persist) : null;
            const mode = outPath !== null ? MSIDBOPEN_TRANSACT
                : (persist >>> 0) & ~MSIDBOPEN_PATCHFILE;
            let db;
            if (mode === MSIDBOPEN_CREATE || mode === MSIDBOPEN_CREATEDIRECT)
            {
                db = createEmptyDatabase();
            }
            else
            {
                db = await loadDatabase(name);
                if (!db)
                {
                    const full = resolvePath(name);
                    return full !== null && host.files.stat(full) ? ERROR_INSTALL_PACKAGE_INVALID
                        : ERROR_OPEN_FAILED;
                }
                db.readOnly = mode === MSIDBOPEN_READONLY;
            }
            writeU32(out, open('database', { db, path: resolvePath(name) ?? name, mode,
                outPath: outPath === null ? null : resolvePath(outPath) ?? outPath }, db));
            return ERROR_SUCCESS;
        }),
        ...both('UINT MsiDatabaseOpenView(MSIHANDLE hDatabase, LPCSTR szQuery, '
            + 'MSIHANDLE *phView)', wide=>([database, query, out])=>{
            const remote = remoteOf(database, 'remote-database');
            const opened = get(database, 'database');
            if (!opened && !remote)
            {
                return ERROR_INVALID_HANDLE;
            }
            const text = reader(wide)(query);
            if (text === null || (out >>> 0) === 0)
            {
                return ERROR_BAD_QUERY_SYNTAX;
            }
            if (remote)
            {
                return remote.client.ask('openView', text).then(answer=>{
                    const [code, id] = answer ?? [ERROR_FUNCTION_FAILED, 0];
                    if (code === ERROR_SUCCESS)
                    {
                        writeU32(out, open('remote-view', { client: remote.client, id }));
                    }
                    return code;
                });
            }
            if (!opened)
            {
                return ERROR_INVALID_HANDLE;
            }
            const result = openView(opened.db, text);
            if ('error' in result)
            {
                return result.error;
            }
            writeU32(out, open('view', { view: result.view, db: opened.db },
                sourceOf(database)));
            return ERROR_SUCCESS;
        }),
        MsiViewExecute: {
            sig: 'UINT MsiViewExecute(MSIHANDLE hView, MSIHANDLE hRecord)',
            handler: ([view, params])=>{
                const remote = remoteOf(view, 'remote-view');
                if (remote)
                {
                    const record = (params >>> 0) === 0 ? null : recordOf(params);
                    return remote.client.askRecord('execute', [remote.id], record)
                        .then(code=>code ?? ERROR_FUNCTION_FAILED);
                }
                const opened = get(view, 'view');
                if (!opened)
                {
                    return ERROR_INVALID_HANDLE;
                }
                return opened.view.execute((params >>> 0) === 0 ? null : recordOf(params));
            },
        },
        MsiViewFetch: {
            sig: 'UINT MsiViewFetch(MSIHANDLE hView, MSIHANDLE *phRecord)',
            handler: ([view, out])=>{
                const remote = remoteOf(view, 'remote-view');
                if (remote)
                {
                    if ((out >>> 0) === 0)
                    {
                        return ERROR_INVALID_PARAMETER;
                    }
                    return remote.client.ask('fetch', remote.id).then(answer=>{
                        const [code, fields] = answer ?? [ERROR_FUNCTION_FAILED, null];
                        writeU32(out, fields ? open('record', remote.client.record(fields)) : 0);
                        return code;
                    });
                }
                const opened = get(view, 'view');
                if (!opened)
                {
                    return ERROR_INVALID_HANDLE;
                }
                if ((out >>> 0) === 0)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                if (!opened.view.executed)
                {
                    return ERROR_FUNCTION_FAILED;
                }
                const record = opened.view.fetch();
                if (!record)
                {
                    writeU32(out, 0);
                    return opened.view.kind === 'select' ? ERROR_NO_MORE_ITEMS
                        : ERROR_FUNCTION_FAILED;
                }
                // Its streams are read in the database's file.
                writeU32(out, open('record', record, sourceOf(view)));
                return ERROR_SUCCESS;
            },
        },
        MsiViewClose: {
            sig: 'UINT MsiViewClose(MSIHANDLE hView)',
            handler: ([view])=>{
                const remote = remoteOf(view, 'remote-view');
                if (remote)
                {
                    return remote.client.ask('closeView', remote.id)
                        .then(code=>code ?? ERROR_FUNCTION_FAILED);
                }
                const opened = get(view, 'view');
                if (!opened)
                {
                    return ERROR_INVALID_HANDLE;
                }
                opened.view.close();
                return ERROR_SUCCESS;
            },
        },
        MsiViewModify: {
            sig: 'UINT MsiViewModify(MSIHANDLE hView, MSIMODIFY eModifyMode, MSIHANDLE hRecord)',
            handler: ([view, mode, handle])=>{
                const opened = get(view, 'view');
                const record = recordOf(handle);
                if (!opened || !record)
                {
                    return ERROR_INVALID_HANDLE;
                }
                return opened.view.modify(mode | 0, record);
            },
        },
        MsiViewGetColumnInfo: {
            sig: 'UINT MsiViewGetColumnInfo(MSIHANDLE hView, MSICOLINFO eColumnInfo, '
                + 'MSIHANDLE *phRecord)',
            handler: ([view, kind, out])=>{
                const opened = get(view, 'view');
                if (!opened)
                {
                    return ERROR_INVALID_HANDLE;
                }
                if ((out >>> 0) === 0 || (kind >>> 0) > 1)
                {
                    return ERROR_INVALID_PARAMETER;
                }
                writeU32(out, open('record', columnInfo(opened.view.columns, null,
                    (kind >>> 0) === 0 ? 'names' : 'types')));
                return ERROR_SUCCESS;
            },
        },
        ...both('MSIDBERROR MsiViewGetError(MSIHANDLE hView, LPSTR szColumnNameBuffer, '
            + 'LPDWORD pcchBuf)', wide=>([view, buffer, size])=>{
            if (!get(view, 'view'))
            {
                return -3;
            }
            answerString(wide, '', buffer, size);
            return 0;
        }),
        MsiDatabaseCommit: {
            sig: 'UINT MsiDatabaseCommit(MSIHANDLE hDatabase)',
            /** @param {number[]} args */
            handler: async([database])=>{
                const remote = remoteOf(database, 'remote-database');
                if (remote)
                {
                    return (await remote.client.ask('commit')) ?? ERROR_FUNCTION_FAILED;
                }
                const opened = get(database, 'database');
                if (!opened)
                {
                    return ERROR_INVALID_HANDLE;
                }
                if (opened.mode === MSIDBOPEN_READONLY || opened.db.readOnly)
                {
                    return ERROR_SUCCESS;
                }
                return saveDatabase(opened.db, opened.outPath ?? opened.path);
            },
        },
        ...both('UINT MsiDatabaseGetPrimaryKeys(MSIHANDLE hDatabase, LPCSTR szTableName, '
            + 'MSIHANDLE *phRecord)', wide=>([database, table, out])=>{
            const remote = remoteOf(database, 'remote-database');
            const opened = get(database, 'database');
            if (!opened && !remote)
            {
                return ERROR_INVALID_HANDLE;
            }
            const name = reader(wide)(table) ?? '';
            if (remote)
            {
                return remote.client.ask('primaryKeys', name).then(answer=>{
                    const [code, fields] = answer ?? [ERROR_FUNCTION_FAILED, null];
                    if (fields)
                    {
                        writeU32(out, open('record', remote.client.record(fields)));
                    }
                    return code;
                });
            }
            if (!opened)
            {
                return ERROR_INVALID_HANDLE;
            }
            const found = opened.db.table(name);
            if (!found)
            {
                return ERROR_INVALID_TABLE;
            }
            const keys = found.columns.filter(isKey).map((/** @type {any} */ column)=>column.name);
            const record = createRecord(keys.length);
            record.fields[0] = name;
            keys.forEach((/** @type {string} */ key, /** @type {number} */ index)=>{
                record.fields[index + 1] = key;
            });
            writeU32(out, open('record', record));
            return ERROR_SUCCESS;
        }),
        ...both('MSICONDITION MsiDatabaseIsTablePersistent(MSIHANDLE hDatabase, '
            + 'LPCSTR szTableName)', wide=>([database, table])=>{
            const opened = get(database, 'database');
            if (!opened)
            {
                return MSICONDITION.ERROR;
            }
            const found = opened.db.table(reader(wide)(table) ?? '');
            return !found ? MSICONDITION.NONE : found.temporary ? MSICONDITION.FALSE
                : MSICONDITION.TRUE;
        }),
        MsiGetActiveDatabase: {
            sig: 'MSIHANDLE MsiGetActiveDatabase(MSIHANDLE hInstall)',
            handler: ([install])=>{
                const remote = remoteOf(install, 'remote-session');
                if (remote)
                {
                    return open('remote-database', remote);
                }
                const owner = sessionOf(install);
                return owner ? open('database', { db: owner.session.active,
                    path: owner.session.packagePath }, owner.session.db) : 0;
            },
        },
        MsiGetLastErrorRecord: { sig: 'MSIHANDLE MsiGetLastErrorRecord(void)', handler: ()=>0 },

        // ----- summary information -----
        ...both('UINT MsiGetSummaryInformation(MSIHANDLE hDatabase, LPCSTR szDatabasePath, '
            + 'UINT uiUpdateCount, MSIHANDLE *phSummaryInfo)',
        wide=>async([database, path, count, out])=>{
            if ((out >>> 0) === 0)
            {
                return ERROR_INVALID_PARAMETER;
            }
            const opened = get(database, 'database');
            let db = opened?.db ?? null;
            if (!db && (database >>> 0) !== 0)
            {
                return ERROR_INVALID_HANDLE;
            }
            if (!db)
            {
                const name = reader(wide)(path);
                db = name === null ? null : await loadDatabase(name);
                if (!db)
                {
                    return ERROR_INSTALL_PACKAGE_INVALID;
                }
            }
            const summary = readSummary(db.summaryStream());
            summaries.set(summary, { db, path: opened ? null : reader(wide)(path), changed: false,
                readOnly: Boolean(opened?.db.readOnly ?? (count | 0) === 0) });
            writeU32(out, open('summary', summary, opened ? sourceOf(database) : db));
            return ERROR_SUCCESS;
        }),
        MsiSummaryInfoGetPropertyCount: {
            sig: 'UINT MsiSummaryInfoGetPropertyCount(MSIHANDLE hSummaryInfo, '
                + 'UINT *puiPropertyCount)',
            handler: ([handle, out])=>{
                const summary = get(handle, 'summary');
                if (!summary)
                {
                    return ERROR_INVALID_HANDLE;
                }
                if ((out >>> 0) !== 0)
                {
                    writeU32(out, summary.size);
                }
                return ERROR_SUCCESS;
            },
        },
        ...both('UINT MsiSummaryInfoGetProperty(MSIHANDLE hSummaryInfo, UINT uiProperty, '
            + 'UINT *puiDataType, INT *piValue, FILETIME *pftValue, LPSTR szValueBuf, '
            + 'LPDWORD pcchValueBuf)',
        wide=>([handle, property, type, integer, filetime, buffer, size])=>{
            const summary = get(handle, 'summary');
            if (!summary)
            {
                return ERROR_INVALID_HANDLE;
            }
            if (!(property in PID_TYPES))
            {
                return ERROR_UNKNOWN_PROPERTY;
            }
            const entry = summary.get(property >>> 0) ?? null;
            if ((type >>> 0) !== 0)
            {
                writeU32(type, entry?.type ?? VT.EMPTY);
            }
            if (!entry)
            {
                return ERROR_SUCCESS;
            }
            if (entry.type === VT.LPSTR)
            {
                return answerString(wide, String(entry.value), buffer, size);
            }
            if (entry.type === VT.FILETIME)
            {
                if ((filetime >>> 0) !== 0)
                {
                    guest.setBytes(filetime, new Uint8Array(
                        BigUint64Array.of(BigInt(entry.value)).buffer));
                }
                return ERROR_SUCCESS;
            }
            if ((integer >>> 0) !== 0)
            {
                writeSigned(integer, Number(entry.value));
            }
            return ERROR_SUCCESS;
        }),
        ...both('UINT MsiSummaryInfoSetProperty(MSIHANDLE hSummaryInfo, UINT uiProperty, '
            + 'UINT uiDataType, INT iValue, FILETIME *pftValue, LPCSTR szValue)',
        wide=>([handle, property, type, integer, filetime,
            text])=>{
            const summary = get(handle, 'summary');
            if (!summary)
            {
                return ERROR_INVALID_HANDLE;
            }
            const wanted = /** @type {Record<number, number>} */ (PID_TYPES)[property >>> 0];
            if (wanted === undefined)
            {
                return ERROR_UNKNOWN_PROPERTY;
            }
            if ((type >>> 0) !== wanted)
            {
                return ERROR_DATATYPE_MISMATCH;
            }
            // A string or a time property set from no value at all.
            if ((wanted === VT.LPSTR && (text >>> 0) === 0)
                || (wanted === VT.FILETIME && (filetime >>> 0) === 0))
            {
                return ERROR_INVALID_PARAMETER;
            }
            const value = wanted === VT.LPSTR ? reader(wide)(text) ?? ''
                : wanted === VT.FILETIME ? guest.u64(filetime) : integer | 0;
            summary.set(property >>> 0, { type: wanted, value });
            const owner = summaries.get(summary);
            if (owner)
            {
                owner.changed = true;
            }
            return ERROR_SUCCESS;
        }),
        MsiSummaryInfoPersist: {
            sig: 'UINT MsiSummaryInfoPersist(MSIHANDLE hSummaryInfo)',
            /** @param {number[]} args */
            handler: async([handle])=>{
                const summary = get(handle, 'summary');
                const owner = summary ? summaries.get(summary) : null;
                if (!summary || !owner)
                {
                    return ERROR_INVALID_HANDLE;
                }
                if (owner.readOnly)
                {
                    return ERROR_FUNCTION_FAILED;
                }
                if (!owner.changed)
                {
                    return ERROR_SUCCESS;
                }
                owner.db.setSummaryStream(writeSummaryStream(summary));
                owner.changed = false;
                // Through a database handle, the file changes at its commit;
                // a summary opened by path is its file's alone, written now.
                return owner.path === null ? ERROR_SUCCESS
                    : saveDatabase(owner.db, host.fullPath(owner.path));
            },
        },

        // ----- sessions -----
        ...both('UINT MsiOpenPackage(LPCSTR szPackagePath, '
            + 'MSIHANDLE *hProduct)', wide=>async([path, out])=>{
            const name = reader(wide)(path);
            if (name === null || (out >>> 0) === 0)
            {
                return ERROR_INVALID_PARAMETER;
            }
            const session = await openSession(name);
            if (typeof session === 'number')
            {
                return session;
            }
            writeU32(out, open('session', { session, deferred: null }, session.db));
            return ERROR_SUCCESS;
        }),
        ...both('UINT MsiOpenPackageEx(LPCSTR szPackagePath, DWORD dwOptions, '
            + 'MSIHANDLE *hProduct)', wide=>async([path, options, out])=>{
            void options;
            const name = reader(wide)(path);
            if (name === null || (out >>> 0) === 0)
            {
                return ERROR_INVALID_PARAMETER;
            }
            const session = await openSession(name);
            if (typeof session === 'number')
            {
                return session;
            }
            writeU32(out, open('session', { session, deferred: null }, session.db));
            return ERROR_SUCCESS;
        }),
        ...both('UINT MsiGetProperty(MSIHANDLE hInstall, LPCSTR szName, LPSTR szValueBuf, '
            + 'LPDWORD pcchValueBuf)', wide=>([install, name, buffer, size])=>{
            const remote = remoteOf(install, 'remote-session');
            const owner = sessionOf(install);
            if (!owner && !remote)
            {
                return ERROR_INVALID_HANDLE;
            }
            const key = reader(wide)(name);
            if (key === null)
            {
                return ERROR_INVALID_PARAMETER;
            }
            return remote ? remote.client.ask('getProperty', key)
                .then(value=>answerString(wide, value ?? '', buffer, size))
                : answerString(wide, propertyOf(/** @type {any} */ (owner), key), buffer, size);
        }),
        ...both('UINT MsiSetProperty(MSIHANDLE hInstall, LPCSTR szName, '
            + 'LPCSTR szValue)', wide=>([install, name, value])=>{
            const remote = remoteOf(install, 'remote-session');
            const owner = sessionOf(install);
            if (!owner && !remote)
            {
                return ERROR_INVALID_HANDLE;
            }
            const key = reader(wide)(name);
            if (key === null || key === '')
            {
                return ERROR_FUNCTION_FAILED;
            }
            if (remote)
            {
                return remote.client.ask('setProperty', key, reader(wide)(value))
                    .then(answer=>answer ?? ERROR_FUNCTION_FAILED);
            }
            if (!owner)
            {
                return ERROR_INVALID_HANDLE;
            }
            if (owner.deferred !== null)
            {
                return ERROR_SUCCESS;
            }
            owner.session.setProperty(key, reader(wide)(value));
            return ERROR_SUCCESS;
        }),
        ...both('MSICONDITION MsiEvaluateCondition(MSIHANDLE hInstall, '
            + 'LPCSTR szCondition)', wide=>([install, text])=>{
            const remote = remoteOf(install, 'remote-session');
            const owner = sessionOf(install);
            if (!owner && !remote)
            {
                return MSICONDITION.ERROR;
            }
            const condition = reader(wide)(text);
            if (condition === null)
            {
                return MSICONDITION.NONE;
            }
            return remote ? remote.client.ask('evaluate', condition)
                .then(answer=>answer ?? MSICONDITION.ERROR)
                : /** @type {any} */ (owner).session.evaluate(condition);
        }),
        ...both('UINT MsiDoAction(MSIHANDLE hInstall, '
            + 'LPCSTR szAction)', wide=>async([install, action])=>{
            const remote = remoteOf(install, 'remote-session');
            const owner = sessionOf(install);
            if (!owner && !remote)
            {
                return ERROR_INVALID_HANDLE;
            }
            const name = reader(wide)(action);
            if (name === null)
            {
                return ERROR_INVALID_PARAMETER;
            }
            if (remote)
            {
                return (await remote.client.ask('doAction', name)) ?? ERROR_FUNCTION_FAILED;
            }
            if (!owner)
            {
                return ERROR_INVALID_HANDLE;
            }
            const thread = host.callerThread();
            const engine = engineFor(owner.session, thread);
            return asCallOf(engine, thread, ()=>doAction(engine, name));
        }),
        ...both('UINT MsiSequence(MSIHANDLE hInstall, LPCSTR szTable, '
            + 'INT iSequenceMode)', wide=>async([install, table])=>{
            const owner = sessionOf(install);
            if (!owner)
            {
                return ERROR_INVALID_HANDLE;
            }
            const thread = host.callerThread();
            const engine = engineFor(owner.session, thread);
            return asCallOf(engine, thread, ()=>runSequence(engine, reader(wide)(table) ?? ''));
        }),
        MsiGetMode: {
            sig: 'BOOL MsiGetMode(MSIHANDLE hInstall, MSIRUNMODE eRunMode)',
            handler: ([install, mode])=>{
                const remote = remoteOf(install, 'remote-session');
                if (remote)
                {
                    return remote.client.ask('mode', mode >>> 0).then(answer=>answer ?? 0);
                }
                const owner = sessionOf(install);
                return owner ? modeOf(owner, mode >>> 0) : 0;
            },
        },
        MsiSetMode: {
            sig: 'UINT MsiSetMode(MSIHANDLE hInstall, MSIRUNMODE eRunMode, BOOL fState)',
            handler: ([install, mode, state])=>{
                const owner = sessionOf(install);
                const name = /** @type {Record<number, string>} */ (RUN_MODES)[mode >>> 0];
                if (!owner)
                {
                    return ERROR_INVALID_HANDLE;
                }
                if (name === 'rebootAtEnd' || name === 'rebootNow')
                {
                    /** @type {Record<string, boolean>} */ (owner.session.mode)[name] = state !== 0;
                    return ERROR_SUCCESS;
                }
                return ERROR_ACCESS_DENIED;
            },
        },
        MsiGetLanguage: {
            sig: 'LANGID MsiGetLanguage(MSIHANDLE hInstall)',
            handler: ([install])=>{
                const remote = remoteOf(install, 'remote-session');
                if (remote)
                {
                    return remote.client.ask('language').then(answer=>answer ?? 0);
                }
                const owner = sessionOf(install);
                return owner ? Number(owner.session.getProperty('ProductLanguage')) || 0 : 0;
            },
        },
        ...both('UINT MsiGetTargetPath(MSIHANDLE hInstall, LPCSTR szFolder, LPSTR szPathBuf, '
            + 'LPDWORD pcchPathBuf)', wide=>([install, folder, buffer, size])=>{
            const remote = remoteOf(install, 'remote-session');
            const owner = sessionOf(install);
            if (!owner && !remote)
            {
                return ERROR_INVALID_HANDLE;
            }
            const key = reader(wide)(folder) ?? '';
            if (remote)
            {
                return remote.client.ask('targetPath', key).then(target=>(target === null
                    ? ERROR_DIRECTORY : answerString(wide, target, buffer, size)));
            }
            if (!owner)
            {
                return ERROR_INVALID_HANDLE;
            }
            const target = owner.session.folders.get(key)?.target;
            if (!target)
            {
                return ERROR_DIRECTORY;
            }
            return answerString(wide, target, buffer, size);
        }),
        ...both('UINT MsiSetTargetPath(MSIHANDLE hInstall, LPCSTR szFolder, '
            + 'LPCSTR szFolderPath)', wide=>([install, folder, path])=>{
            const owner = sessionOf(install);
            if (!owner)
            {
                return ERROR_INVALID_HANDLE;
            }
            const key = reader(wide)(folder) ?? '';
            const target = reader(wide)(path);
            if (target === null)
            {
                return ERROR_INVALID_PARAMETER;
            }
            return owner.session.folders.has(key) && owner.session.setTargetPath(key, target)
                ? ERROR_SUCCESS : ERROR_DIRECTORY;
        }),
        ...both('UINT MsiGetSourcePath(MSIHANDLE hInstall, LPCSTR szFolder, LPSTR szPathBuf, '
            + 'LPDWORD pcchPathBuf)', wide=>([install, folder, buffer, size])=>{
            const owner = sessionOf(install);
            if (!owner)
            {
                return ERROR_INVALID_HANDLE;
            }
            const key = reader(wide)(folder) ?? '';
            if (!owner.session.folders.has(key) && key !== 'SourceDir' && key !== 'SOURCEDIR')
            {
                return ERROR_DIRECTORY;
            }
            const source = owner.session.folders.has(key) ? owner.session.sourcePath(key)
                : owner.session.sourceDir;
            return answerString(wide, source, buffer, size);
        }),
        ...both('UINT MsiGetComponentState(MSIHANDLE hInstall, LPCSTR szComponent, '
            + 'INSTALLSTATE *piInstalled, INSTALLSTATE *piAction)',
        wide=>([install, name, installed, action])=>{
            const remote = remoteOf(install, 'remote-session');
            const owner = sessionOf(install);
            if (!owner && !remote)
            {
                return ERROR_INVALID_HANDLE;
            }
            /** @param {[number, number] | null} states */
            const put = states=>{
                if (!states)
                {
                    return ERROR_UNKNOWN_COMPONENT;
                }
                if ((installed >>> 0) !== 0)
                {
                    writeSigned(installed, states[0]);
                }
                if ((action >>> 0) !== 0)
                {
                    writeSigned(action, states[1]);
                }
                return ERROR_SUCCESS;
            };
            const key = reader(wide)(name) ?? '';
            if (remote)
            {
                return remote.client.ask('componentState', key).then(put);
            }
            const component = /** @type {any} */ (owner).session.components.get(key);
            return put(component ? [component.installed, component.action] : null);
        }),
        ...both('UINT MsiSetComponentState(MSIHANDLE hInstall, LPCSTR szComponent, '
            + 'INSTALLSTATE iState)', wide=>([install, name, state])=>{
            const owner = sessionOf(install);
            if (!owner)
            {
                return ERROR_INVALID_HANDLE;
            }
            const component = owner.session.components.get(reader(wide)(name) ?? '');
            if (!component)
            {
                return ERROR_UNKNOWN_COMPONENT;
            }
            component.action = state | 0;
            return ERROR_SUCCESS;
        }),
        ...both('UINT MsiGetFeatureState(MSIHANDLE hInstall, LPCSTR szFeature, '
            + 'INSTALLSTATE *piInstalled, INSTALLSTATE *piAction)',
        wide=>([install, name, installed, action])=>{
            const owner = sessionOf(install);
            if (!owner)
            {
                return ERROR_INVALID_HANDLE;
            }
            const feature = owner.session.features.get(reader(wide)(name) ?? '');
            if (!feature)
            {
                return ERROR_UNKNOWN_FEATURE;
            }
            if ((installed >>> 0) !== 0)
            {
                writeSigned(installed, feature.installed);
            }
            if ((action >>> 0) !== 0)
            {
                writeSigned(action, feature.action);
            }
            return ERROR_SUCCESS;
        }),
        ...both('UINT MsiSetFeatureState(MSIHANDLE hInstall, LPCSTR szFeature, '
            + 'INSTALLSTATE iState)', wide=>([install, name, state])=>{
            const owner = sessionOf(install);
            if (!owner)
            {
                return ERROR_INVALID_HANDLE;
            }
            const feature = owner.session.features.get(reader(wide)(name) ?? '');
            if (!feature)
            {
                return ERROR_UNKNOWN_FEATURE;
            }
            feature.request = state | 0;
            owner.session.settleStates();
            return ERROR_SUCCESS;
        }),
        ...both('UINT MsiSetFeatureAttributes(MSIHANDLE hInstall, LPCSTR szFeature, '
            + 'DWORD dwAttributes)', wide=>([install, name, attributes])=>{
            const owner = sessionOf(install);
            if (!owner)
            {
                return ERROR_INVALID_HANDLE;
            }
            const feature = owner.session.features.get(reader(wide)(name) ?? '');
            if (!feature)
            {
                return ERROR_UNKNOWN_FEATURE;
            }
            feature.attributes = attributes >>> 0;
            return ERROR_SUCCESS;
        }),
        ...both('UINT MsiGetFeatureCost(MSIHANDLE hInstall, LPCSTR szFeature, '
            + 'MSICOSTTREE iCostTree, INSTALLSTATE iState, LPINT piCost)',
        wide=>([install, name, tree, state, cost])=>{
            void tree;
            void state;
            const owner = sessionOf(install);
            if (!owner)
            {
                return ERROR_INVALID_HANDLE;
            }
            if (!owner.session.features.has(reader(wide)(name) ?? ''))
            {
                return ERROR_UNKNOWN_FEATURE;
            }
            if ((cost >>> 0) !== 0)
            {
                writeU32(cost, 0);
            }
            return ERROR_SUCCESS;
        }),
        ...both('UINT MsiGetFeatureValidStates(MSIHANDLE hInstall, LPCSTR szFeature, '
            + 'LPDWORD lpInstallStates)', wide=>([install, name, states])=>{
            const owner = sessionOf(install);
            if (!owner)
            {
                return ERROR_INVALID_HANDLE;
            }
            if (!owner.session.features.has(reader(wide)(name) ?? ''))
            {
                return ERROR_UNKNOWN_FEATURE;
            }
            if ((states >>> 0) !== 0)
            {
                writeU32(states, (1 << INSTALLSTATE.LOCAL) | (1 << INSTALLSTATE.SOURCE)
                    | (1 << INSTALLSTATE.ABSENT));
            }
            return ERROR_SUCCESS;
        }),
        MsiSetInstallLevel: {
            sig: 'UINT MsiSetInstallLevel(MSIHANDLE hInstall, int iInstallLevel)',
            handler: ([install, level])=>{
                const owner = sessionOf(install);
                if (!owner)
                {
                    return ERROR_INVALID_HANDLE;
                }
                owner.session.setProperty('INSTALLLEVEL', String(level | 0));
                owner.session.settleStates();
                return ERROR_SUCCESS;
            },
        },
        MsiVerifyDiskSpace: {
            sig: 'UINT MsiVerifyDiskSpace(MSIHANDLE hInstall)',
            handler: ([install])=>(sessionOf(install) ? ERROR_SUCCESS : ERROR_INVALID_HANDLE),
        },
        MsiProcessMessage: {
            sig: 'int MsiProcessMessage(MSIHANDLE hInstall, INSTALLMESSAGE eMessageType, '
                + 'MSIHANDLE hRecord)',
            handler: async([install, type, handle])=>{
                const remote = remoteOf(install, 'remote-session');
                const owner = sessionOf(install);
                const record = recordOf(handle);
                if ((!owner && !remote) || !record)
                {
                    return -1;
                }
                return remote
                    ? (await remote.client.askRecord('message', [type >>> 0], record)) ?? -1
                    : deliver(type >>> 0, record, /** @type {any} */ (owner).session);
            },
        },

        // ----- installing and what is installed -----
        MsiSetInternalUI: {
            sig: 'INSTALLUILEVEL MsiSetInternalUI(INSTALLUILEVEL dwUILevel, HWND *phWnd)',
            handler: ([level])=>{
                const previous = uiLevel;
                if ((level >>> 0) !== INSTALLUILEVEL.NOCHANGE)
                {
                    uiLevel = (level >>> 0) === INSTALLUILEVEL.DEFAULT ? INSTALLUILEVEL.BASIC
                        : level >>> 0;
                }
                return previous;
            },
        },
        ...both('INSTALLUI_HANDLERA MsiSetExternalUI(INSTALLUI_HANDLERA puiHandler, '
            + 'DWORD dwMessageFilter, LPVOID pvContext)', wide=>([handler, filter, context])=>{
            const previous = externalUi?.handler ?? 0;
            externalUi = !handler ? null : { handler, filter: filter >>> 0, context, wide };
            return previous;
        }),
        MsiSetExternalUIRecord: {
            sig: 'UINT MsiSetExternalUIRecord(INSTALLUI_HANDLER_RECORD puiHandler, '
                + 'DWORD dwMessageFilter, LPVOID pvContext, '
                + 'PINSTALLUI_HANDLER_RECORD ppuiPrevHandler)',
            handler: ([handler, filter, context, previous])=>{
                // PINSTALLUI_HANDLER_RECORD: the previous handler, a function's pointer.
                if (previous)
                {
                    guest.setPtr(previous, recordUi?.handler ?? 0);
                }
                recordUi = !handler ? null : { handler, filter: filter >>> 0, context };
                return ERROR_SUCCESS;
            },
        },
        // A log file and no kinds of message, or kinds and no file, is
        // logging turned off.
        ...both('UINT MsiEnableLog(DWORD dwLogMode, LPCSTR szLogFile, '
            + 'DWORD dwLogAttributes)', wide=>([mode, file, attributes])=>{
            const path = reader(wide)(file);
            log = path === null || path.trim() === '' || (mode >>> 0) === 0 ? null
                : { mode: mode >>> 0, path: path.trim(),
                    fresh: ((attributes >>> 0) & INSTALLLOGATTRIBUTES_APPEND) === 0 };
            return ERROR_SUCCESS;
        }),
        ...both('UINT MsiInstallProduct(LPCSTR szPackagePath, '
            + 'LPCSTR szCommandLine)', wide=>async([path, commandLine])=>{
            const name = reader(wide)(path);
            if (name === null)
            {
                return ERROR_INVALID_PARAMETER;
            }
            return installPackage(name, reader(wide)(commandLine) ?? '');
        }),
        ...both('UINT MsiConfigureProduct(LPCSTR szProduct, int iInstallLevel, '
            + 'INSTALLSTATE eInstallState)', wide=>async([product, level, state])=>
            configureProduct(reader(wide)(product), level, state, '')),
        ...both('UINT MsiConfigureProductEx(LPCSTR szProduct, int iInstallLevel, '
            + 'INSTALLSTATE eInstallState, LPCSTR szCommandLine)',
        wide=>async([product, level, state, commandLine])=>
            configureProduct(reader(wide)(product), level, state,
                reader(wide)(commandLine) ?? '')),
        ...both('UINT MsiConfigureFeature(LPCSTR szProduct, LPCSTR szFeature, '
            + 'INSTALLSTATE eInstallState)', wide=>async([product, feature, state])=>{
            const name = reader(wide)(feature);
            const request = name === null ? null : FEATURE_REQUESTS.get(state | 0);
            if (request === undefined || name === null)
            {
                return ERROR_INVALID_PARAMETER;
            }
            return maintain(reader(wide)(product), `${request}=${quoted(name)}`);
        }),
        ...both('UINT MsiReinstallProduct(LPCSTR szProduct, '
            + 'DWORD szReinstallMode)', wide=>async([product, mode])=>
            maintain(reader(wide)(product), `REINSTALL=ALL REINSTALLMODE=${reinstallMode(mode)}`)),
        ...both('UINT MsiReinstallFeature(LPCSTR szProduct, LPCSTR szFeature, '
            + 'DWORD dwReinstallMode)', wide=>async([product, feature, mode])=>{
            const name = reader(wide)(feature);
            if (name === null)
            {
                return ERROR_INVALID_PARAMETER;
            }
            return maintain(reader(wide)(product),
                `REINSTALL=${quoted(name)} REINSTALLMODE=${reinstallMode(mode)}`);
        }),
        ...both('UINT MsiOpenProduct(LPCSTR szProduct, '
            + 'MSIHANDLE *hProduct)', wide=>async([product, out])=>{
            const code = reader(wide)(product);
            if (code === null || (out >>> 0) === 0)
            {
                return ERROR_INVALID_PARAMETER;
            }
            const local = localPackage(code);
            if (typeof local === 'number')
            {
                return local;
            }
            const session = await openSession(local);
            if (typeof session === 'number')
            {
                return session;
            }
            writeU32(out, open('session', { session, deferred: null }, session.db));
            return ERROR_SUCCESS;
        }),
        ...both('UINT MsiDatabaseApplyTransform(MSIHANDLE hDatabase, LPCSTR szTransformFile, '
            + 'int iErrorConditions)', wide=>async([database, transform, conditions])=>{
            const opened = get(database, 'database');
            const name = reader(wide)(transform);
            if (!opened)
            {
                return ERROR_INVALID_HANDLE;
            }
            if (name === null)
            {
                return ERROR_INVALID_PARAMETER;
            }
            return withFiles(openFile=>applyTransform(opened.db, name, conditions | 0, openFile,
                host.log));
        }),
        ...both('UINT MsiDatabaseGenerateTransform(MSIHANDLE hDatabase, '
            + 'MSIHANDLE hDatabaseReference, LPCSTR szTransformFile, int iReserved1, '
            + 'int iReserved2)', wide=>async([database, reference, file])=>{
            const opened = get(database, 'database');
            const base = get(reference, 'database');
            if (!opened || !base)
            {
                return ERROR_INVALID_HANDLE;
            }
            const { code, bytes } = await generateTransform(opened.db, base.db);
            if (code !== ERROR_SUCCESS)
            {
                return code;
            }
            const name = reader(wide)(file);
            // With no file named, the call answers only whether the two differ.
            if (name === null || bytes === null)
            {
                return ERROR_SUCCESS;
            }
            return writePath(name, bytes) ? ERROR_SUCCESS : ERROR_CREATE_FAILED;
        }),
        ...both('UINT MsiDatabaseExport(MSIHANDLE hDatabase, LPCSTR szTableName, '
            + 'LPCSTR szFolderPath, LPCSTR szFileName)',
        wide=>async([database, table, folder, file])=>{
            const opened = get(database, 'database');
            if (!opened)
            {
                return ERROR_INVALID_HANDLE;
            }
            const read = reader(wide);
            const name = read(table);
            const directory = read(folder);
            const target = read(file);
            if (name === null || directory === null || target === null)
            {
                return ERROR_INVALID_PARAMETER;
            }
            if (!statPath(directory)?.isDirectory)
            {
                return ERROR_BAD_PATHNAME;
            }
            /** @param {string} path */
            const at = path=>host.fullPath(`${directory.replace(/[\\/]+$/, '')}\\${path}`);
            const made = await exportTable(opened.db, name);
            if (made.code !== ERROR_SUCCESS)
            {
                return made.code;
            }
            for (const stream of made.streams)
            {
                const folderOf = at(stream.path.slice(0, stream.path.lastIndexOf('\\')));
                if (!host.files.stat(folderOf)?.isDirectory)
                {
                    host.files.mkdir(folderOf);
                }
                if (!await copyStream(host.files, opened.db, stream.stream, at(stream.path)))
                {
                    return ERROR_FUNCTION_FAILED;
                }
            }
            return writeFile(host.files, at(target), made.bytes) ? ERROR_SUCCESS
                : ERROR_FUNCTION_FAILED;
        }),
        ...both('UINT MsiDatabaseImport(MSIHANDLE hDatabase, LPCSTR szFolderPath, '
            + 'LPCSTR szFileName)', wide=>async([database, folder, file])=>{
            const opened = get(database, 'database');
            if (!opened)
            {
                return ERROR_INVALID_HANDLE;
            }
            const directory = reader(wide)(folder);
            const name = reader(wide)(file);
            if (directory === null || name === null)
            {
                return ERROR_INVALID_PARAMETER;
            }
            if (!statPath(directory)?.isDirectory)
            {
                return ERROR_BAD_PATHNAME;
            }
            /** @param {string} path */
            const at = path=>host.fullPath(`${directory.replace(/[\\/]+$/, '')}\\${path}`);
            // The archive read into the process and decoded to its text; the
            // streams it names the database keeps on the host, as it keeps its own.
            const text = await withFile(host.files, memory, at(name),
                bytes=>decoderFor(opened.db.codepage)(bytes));
            if (text === NO_ROOM)
            {
                return ERROR_OUTOFMEMORY;
            }
            if (text === null)
            {
                return ERROR_FUNCTION_FAILED;
            }
            const streams = streamFolder(name);
            return importTable(opened.db, text, stream=>(streams === null ? null
                : readFile(host.files, at(`${streams}\\${stream}`))));
        }),
        ...both('UINT MsiDatabaseMerge(MSIHANDLE hDatabase, MSIHANDLE hDatabaseMerge, '
            + 'LPCSTR szTableName)', wide=>async([database, merge, table])=>{
            const opened = get(database, 'database');
            const other = get(merge, 'database');
            if (!opened || !other)
            {
                return ERROR_INVALID_HANDLE;
            }
            return mergeDatabases(opened.db, other.db, reader(wide)(table));
        }),
        ...both('UINT MsiCreateTransformSummaryInfo(MSIHANDLE hDatabase, '
            + 'MSIHANDLE hDatabaseReference, LPCSTR szTransformFile, int iErrorConditions, '
            + 'int iValidation)', wide=>async([database, reference, file,
            conditions, validation])=>{
            const opened = get(database, 'database');
            const base = get(reference, 'database');
            const name = reader(wide)(file);
            if (!opened || !base)
            {
                return ERROR_INVALID_HANDLE;
            }
            if (name === null)
            {
                return ERROR_INVALID_PARAMETER;
            }
            const made = await withPath(name, bytes=>createTransformSummary(bytes, opened.db,
                base.db, conditions | 0, validation | 0));
            if (made === NO_ROOM)
            {
                return ERROR_OUTOFMEMORY;
            }
            if (made === null)
            {
                return ERROR_OPEN_FAILED;
            }
            if (made.code !== ERROR_SUCCESS || !made.bytes)
            {
                return made.code;
            }
            return writePath(name, made.bytes) ? ERROR_SUCCESS : ERROR_CREATE_FAILED;
        }),
        ...both('INSTALLSTATE MsiQueryProductState(LPCSTR szProduct)', wide=>([product])=>
            registration.productState(reader(wide)(product) ?? '')),
        ...both('UINT MsiGetProductInfo(LPCSTR szProduct, LPCSTR szAttribute, LPSTR lpValueBuf, '
            + 'LPDWORD pcchValueBuf)', wide=>([product, property, buffer, size])=>{
            const code = reader(wide)(product);
            const name = reader(wide)(property);
            if (code === null || name === null)
            {
                return ERROR_INVALID_PARAMETER;
            }
            const answer = registration.productInfo(code, name);
            return 'error' in answer ? answer.error
                : answerString(wide, answer.value, buffer, size);
        }),
        ...both('UINT MsiEnumProducts(DWORD iProductIndex, '
            + 'LPSTR lpProductBuf)', wide=>([index, buffer])=>{
            const products = registration.products();
            if ((index >>> 0) >= products.length)
            {
                return ERROR_NO_MORE_ITEMS;
            }
            const text = `${products[index >>> 0]}\0`;
            guest.setBytes(buffer, wide ? utf16(text) : encodeAnsi(text));
            return ERROR_SUCCESS;
        }),
        ...both('INSTALLSTATE MsiGetComponentPath(LPCSTR szProduct, LPCSTR szComponent, '
            + 'LPSTR lpPathBuf, LPDWORD pcchBuf)', wide=>([product, component, buffer, size])=>{
            const path = registration.componentPath(reader(wide)(product) ?? '',
                reader(wide)(component) ?? '');
            if (path === null)
            {
                return INSTALLSTATE.UNKNOWN;
            }
            answerString(wide, path, buffer, size);
            return host.files.stat(path)?.exists || path === '' ? INSTALLSTATE.LOCAL
                : INSTALLSTATE.ABSENT;
        }),
        ...both('INSTALLSTATE MsiLocateComponent(LPCSTR szComponent, LPSTR lpPathBuf, '
            + 'LPDWORD pcchBuf)', wide=>([component, buffer, size])=>{
            const id = reader(wide)(component) ?? '';
            for (const product of registration.products())
            {
                const path = registration.componentPath(product, id);
                if (path !== null)
                {
                    answerString(wide, path, buffer, size);
                    return host.files.stat(path)?.exists ? INSTALLSTATE.LOCAL : INSTALLSTATE.ABSENT;
                }
            }
            return INSTALLSTATE.UNKNOWN;
        }),
        ...both('INSTALLSTATE MsiQueryFeatureState(LPCSTR szProduct, '
            + 'LPCSTR szFeature)', wide=>([product, feature])=>{
            const code = reader(wide)(product) ?? '';
            if (registration.productState(code) === INSTALLSTATE.UNKNOWN)
            {
                return INSTALLSTATE.UNKNOWN;
            }
            return registration.featureInstalled(code, reader(wide)(feature) ?? '')
                ? INSTALLSTATE.LOCAL : INSTALLSTATE.UNKNOWN;
        }),
        ...both('UINT MsiGetFileVersion(LPCSTR szFilePath, LPSTR lpVersionBuf, '
            + 'LPDWORD pcchVersionBuf, LPSTR lpLangBuf, LPDWORD pcchLangBuf)',
        wide=>async([path, version, versionSize, language,
            languageSize])=>{
            const name = reader(wide)(path);
            if (name === null)
            {
                return ERROR_INVALID_PARAMETER;
            }
            const full = resolvePath(name);
            if (full === null || !host.files.stat(full)?.exists)
            {
                return ERROR_FILE_NOT_FOUND;
            }
            const block = await host.versionInfo?.(full) ?? null;
            const fixed = block ? fixedInfo(block) : null;
            if (!fixed)
            {
                return ERROR_FILE_INVALID;
            }
            const text = `${fixed.ms >>> 16}.${fixed.ms & 0xffff}.${fixed.ls >>> 16}.`
                + `${fixed.ls & 0xffff}`;
            const first = answerString(wide, text, version, versionSize);
            const second = answerString(wide, String(fixed.language), language, languageSize);
            return first !== ERROR_SUCCESS ? first : second;
        }),
        DllGetVersion: {
            sig: 'HRESULT DllGetVersion(DLLVERSIONINFO *pdvi)',
            handler: ([info])=>{
                if (!info)
                {
                    return 0x80070057 | 0;
                }
                const [major, minor, build] = installerVersion(host.machine().windows);
                writeU32(info + 4, major);
                writeU32(info + 8, minor);
                writeU32(info + 12, build);
                writeU32(info + 16, 2);
                return 0;
            },
        },
    };
    // A custom action server's handles carry the calls `sessionCalls` answers; any
    // other a library makes on one finds no handle, and that is said, once each.
    /** @type {Set<string>} */
    const uncarried = new Set();
    for (const [name, entry] of Object.entries(exports))
    {
        const handler = entry.handler;
        entry.handler = args=>{
            const answer = handler(args);
            const kind = handles.get(args[0] >>> 0)?.kind ?? '';
            if (answer === ERROR_INVALID_HANDLE && kind.startsWith('remote-')
                && !uncarried.has(name))
            {
                uncarried.add(name);
                host.divergence?.('MSI', `${name} on a custom action server's handle is not`
                    + ' carried to the installation');
            }
            return answer;
        };
    }
    for (const [name, entry] of Object.entries(exports))
    {
        const refused = noRoomOf(name.replace(/[AW]$/, ''));
        if (refused !== undefined)
        {
            /** @type {{ noRoom?: number }} */ (entry).noRoom = refused;
        }
    }
    return Object.assign(exports, { [SERVE_CUSTOM_ACTIONS]: serveAsServer });
}

/** What answers something else than a UINT error code, and its answer for a failure. */
const OTHER_FAILURES = new Map(Object.entries({
    // INSTALLSTATE_UNKNOWN, and -1 where the answer is a count or a button.
    MsiQueryProductState: -1, MsiQueryFeatureState: -1, MsiQueryFeatureStateFromDescriptor: -1,
    MsiGetComponentPath: -1, MsiGetComponentPathEx: -1, MsiLocateComponent: -1, MsiUseFeature: -1,
    MsiUseFeatureEx: -1, MsiGetDatabaseState: -1, MsiProcessMessage: -1,
    MsiRecordGetFieldCount: -1,
    // MSICONDITION_ERROR
    MsiEvaluateCondition: 3, MsiDatabaseIsTablePersistent: 3,
    // No handle.
    MsiCreateRecord: 0, MsiGetActiveDatabase: 0, MsiGetLastErrorRecord: 0,
}));
/** Functions with no failure to answer, whose answer for want of memory is not told. */
const NEVER_FAILS = new Set(['Migrate10CachedPackages', 'QueryInstanceCount', 'MsiCloseAllHandles',
    'MsiRecordIsNull', 'MsiRecordDataSize', 'MsiRecordGetInteger', 'MsiGetMode', 'MsiGetLanguage',
    'MsiSetInternalUI', 'MsiSetExternalUI', 'MsiSetExternalUIRecord', 'MsiLoadString',
    'MsiMessageBox', 'MsiMessageBoxEx', 'MsiViewGetError']);

/**
 * What an entry answers when there is no memory for the call: a UINT's ERROR_OUTOFMEMORY
 * but for the types above. The bridge's 0 is ERROR_SUCCESS here: a product not installed
 * was told as installed.
 *
 * @param {string} name  without its A or W @returns {number | undefined}
 */
const noRoomOf = name=>OTHER_FAILURES.get(name)
    ?? (NEVER_FAILS.has(name) ? undefined : ERROR_OUTOFMEMORY);

/**
 * VS_FIXEDFILEINFO's version and the first translation's language, out of
 * a version block.
 *
 * @param {Uint8Array} block
 * @returns {{ ms: number, ls: number, language: number } | null}
 */
function fixedInfo(block){
    const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
    for (let at = 0; at + 52 <= block.length; at += 4)
    {
        if (view.getUint32(at, true) === 0xfeef04bd)
        {
            const translation = findTranslation(block);
            return { ms: view.getUint32(at + 8, true), ls: view.getUint32(at + 12, true),
                language: translation };
        }
    }
    return null;
}

/** @param {Uint8Array} block */
function findTranslation(block){
    const key = 'Translation';
    for (let at = 0; at + key.length * 2 + 8 < block.length; at += 2)
    {
        let match = true;
        for (let index = 0; index < key.length && match; index++)
        {
            match = block[at + index * 2] === key.charCodeAt(index)
                && block[at + index * 2 + 1] === 0;
        }
        if (match)
        {
            const value = (at + key.length * 2 + 2 + 3) & ~3;
            return block[value] | block[value + 1] << 8;
        }
    }
    return 0;
}
