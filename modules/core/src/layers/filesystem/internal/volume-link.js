/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's volume for a process in another thread.
 *
 * A process reaches a drive through its overlay's operations, and each of
 * them is already in values: a path's components in, an entry or bytes out
 * -- every one looks its name up again, so nothing it answers points into the
 * tree. That makes the overlay the cut. The system's side answers the
 * operations of the drives it holds (`volumeHandlers`); a process in another
 * thread is handed drives that ask them across a link (`remoteVolume`), and
 * its filesystem layer stands on those as on its own. The sharing every open
 * is settled against goes the same way, settled and recorded on the system's
 * side in one call.
 *
 * What only the host asks of a drive -- a session's export and apply, the
 * writable layer's own pieces -- is not offered: it is the system's to do.
 */

import { LinkRecordRefused } from '@bottlify/cellar';
import { decodeValue, encodeValue } from '@bottlify/cellar/advanced';
import { ROOM_TRIES } from '../../../system/byte-range.js';
import { putPart } from '../../../system/put.js';
import { ErrorCode, fsError } from './errors.js';
import { createSharing } from './handles.js';
import { PIECE_SIZE } from './memory-store.js';
import { openSharedSharing } from './shared-sharing.js';
import { Walked } from '../../../system/walked.js';
import { wordsAt } from '../../../system/placed-words.js';
import { CHANGE_WORDS } from '../../../system/change-kinds.js';

/** What a process may ask of a drive. */
const OPERATIONS = new Set(['stat', 'list', 'size', 'read', 'write', 'truncate', 'createFile',
    'createDirectory', 'moveFile', 'removeFile', 'removeDirectory', 'setModified', 'link',
    'setReparse', 'reparseOf', 'setAttributes', 'namesOf', 'fileId', 'pathOfId',
    'finalPath', 'placeOf', 'makeRoom', 'sayFull', 'copyWithin']);

/**
 * What the system answers about the run's volume, as a link's handlers.
 *
 * @param {{ drives: Map<string, any>, volumes: Map<string, any>,
 *     sharing?: import('./handles.js').Sharing,
 *     changes?: import('./change-words.js').ChangeWords,
 *     memory?: WebAssembly.Memory }} volume
 * @param {Set<number>} [lent]  where the processes that lent change words across this link are
 *     kept: one that ends without a word has them raised no more before its memory goes
 */
export function volumeHandlers(volume, lent){
    if (!volume.sharing)
    {
        volume.sharing = createSharing();
    }
    const sharing = volume.sharing;
    return {
        volume: {
            /** The drives a process stands on, as it starts. */
            drives: ()=>[...volume.drives.keys()].map(letter=>({
                letter, readOnly: volume.drives.get(letter).readOnly === true,
                volume: volume.volumes.get(letter) ?? null,
            })),
            /**
             * @param {string} letter @param {string} operation @param {any[]} args
             */
            call(letter, operation, args){
                if (!OPERATIONS.has(operation))
                {
                    throw new Error(`volume: ${operation} is not asked of a drive from afar`);
                }
                const drive = volume.drives.get(letter);
                if (!drive)
                {
                    throw Object.assign(new Error(`No drive ${letter}: is mounted`),
                        { code: 'NO_SUCH_DRIVE' });
                }
                return drive[operation](...args);
            },
            /** @param {import('./handles.js').OpenTerms} terms */
            admit: terms=>sharing.admit(terms),
            /** @param {number} token */
            release: token=>sharing.release(token),
            /** @param {string} key */
            isOpen: key=>sharing.isOpen(key),
            // The words lie in the run's memory, which both sides see: their place crosses.
            /** @param {number} process @param {number} at */
            lend(process, at){
                lent?.add(process);
                volume.changes?.lend(process, wordsAt({
                    memory: /** @type {WebAssembly.Memory} */ (volume.memory), at,
                    count: CHANGE_WORDS }));
            },
            /** @param {number} process */
            leave(process){
                lent?.delete(process); // cold: once, as a process goes
                volume.changes?.leave(process);
            },
        },
    };
}

/** What a process only reads of a drive, and may keep while the drive stands still. */
const READS = new Set(['stat', 'list', 'size']);

/**
 * One argument of a read as a part of its key: a path's components counted,
 * a text marked as one, anything else by its type. No name or pattern holds
 * a NUL, so a NUL separates them.
 *
 * @param {unknown} value @returns {string}
 */
const keyPart = value=>(Array.isArray(value) ? `${value.length}\0${value.join('\0')}`
    : typeof value === 'string' ? `=${value}` : `${typeof value}:${value}`);

/**
 * The key a read's answer is kept under.
 *
 * @param {string} operation @param {any[]} args
 */
export const answerKey = (operation, args)=>`${operation}\0${args.map(keyPart).join('\0')}`;

/**
 * How much of a file one read across fetches: a program reads an archive a
 * few hundred bytes at a time, and each of those across a link costs a round
 * trip of the system's thread, many times the copy of the bytes.
 */
export const CHUNK = 64 << 10;

/** A read at least this long goes across as it is, and is not kept. */
const LONG_READ = 1 << 20;

/**
 * The most of a file one answer carries: longer than a link gathers a record in (1 MiB with
 * its head), it needs a run of pages, which a machine short of them refuses.
 */
const ANSWERED = 512 * 1024;

/**
 * A range read across threads, handed to `put` in the bytes the system's side answers it in;
 * how many.
 *
 * @param {(operation: string, args: any[]) => any} ask
 * @param {string[]} components @param {number} offset @param {number} length
 * @param {import('./memory-store.js').Put} put
 */
function readAcross(ask, components, offset, length, put){
    let count = 0;
    for (;;)
    {
        const wanted = Math.min(length - count, ANSWERED);
        const bytes = /** @type {Uint8Array} */ (ask('read',
            [components, offset + count, wanted]));
        put(bytes, count);
        count += bytes.length;
        if (bytes.length < wanted || count >= length)
        {
            return count;
        }
    }
}

/**
 * What a process keeps of one drive: answers to reads, valid while the
 * drive's word in `revisions` stands where it stood when they were asked.
 * The word is raised on the system's thread after every change, and every
 * operation of a drive runs there, one after another: an answer asked after
 * the word was read is no older than the word, so one kept under it is
 * current for as long as the word has not moved.
 *
 * What is kept - a file's chunks, the answers to `stat`, `list` and `size` - is
 * bodies of the run's cache named by the drive and its word: read in place by
 * every process on the drive at that word, let go of for room under the run's
 * one budget, and dropped, whoever put them, by the first process to see the
 * word move, since no process asks for them again.
 *
 * @param {(operation: string, args: any[]) => any} ask
 * @param {Int32Array} words @param {number} index
 * @param {import('./page-file.js').PieceSpace | null} space  where they are kept;
 *     none keeps nothing
 */
function keptDrive(ask, words, index, space){
    let revision = Atomics.load(words, index) - 1;
    /** `dropped`: the moves of the word this process saw, what was kept under each let go. */
    const counts = { hits: 0, misses: 0, dropped: 0 };
    let looked = false;
    /** The word now; what was kept under another is dropped. */
    const current = ()=>{
        const now = Atomics.load(words, index);
        if (now !== revision)
        {
            counts.dropped += looked ? 1 : 0;
            looked = true;
            space?.dropPrefix(`${index}.${revision}\0`);
            revision = now;
        }
        return now;
    };
    /**
     * The answer to `stat`, `list` or `size` kept under `key`, read where it lies in
     * the values the link carried it in (Cellar's codec), the caller's own to change;
     * undefined where none is kept.
     *
     * @param {string} key
     */
    const keptAnswer = key=>(space ? space.with(key, decodeValue) : undefined);
    /**
     * A range read across as it is, handed to `put`; how many bytes.
     *
     * @param {string[]} components @param {number} offset @param {number} length
     * @param {import('./memory-store.js').Put} put
     */
    const across = (components, offset, length, put)=>{
        counts.misses++;
        return readAcross(ask, components, offset, length, put);
    };
    const kept = {
        /** @param {string} operation @param {any[]} args */
        answer(operation, args){
            const asked = current();
            // Beside the chunks: a chunk's name goes on with a path, which never begins '?'.
            const key = `${index}.${asked}\0?${answerKey(operation, args)}`;
            const found = keptAnswer(key);
            if (found !== undefined)
            {
                counts.hits++;
                return found;
            }
            counts.misses++;
            const answer = ask(operation, args);
            if (space && Atomics.load(words, index) === asked)
            {
                space.put(key, encodeValue(answer));
            }
            return answer;
        },
        /**
         * A read handed to `put` from the chunks the run's cache keeps, each
         * part where it lies, or as the system's side answers a long one; how
         * many bytes.
         *
         * @param {string[]} components @param {number} offset @param {number} length
         * @param {import('./memory-store.js').Put} put
         * @returns {number}
         */
        readInto(components, offset, length, put){
            const asked = current();
            if (!space || length >= LONG_READ || length <= 0 || offset < 0)
            {
                return across(components, offset, length, put);
            }
            const path = components.join('\\');
            const end = offset + length;
            let count = 0;
            for (let chunk = Math.floor(offset / CHUNK); chunk * CHUNK < end; chunk++)
            {
                const key = `${index}.${asked}\0${path}\0${chunk}`;
                /** @param {Uint8Array} bytes  the chunk; short of whole at the file's end */
                const hand = bytes=>{
                    const from = Math.max(0, offset - chunk * CHUNK);
                    const to = Math.min(bytes.length, end - chunk * CHUNK);
                    if (to > from)
                    {
                        putPart(put, bytes, from, to - from, chunk * CHUNK + from - offset);
                        count += to - from;
                    }
                    return bytes.length;
                };
                let got = space.with(key, hand);
                if (got === undefined)
                {
                    counts.misses++;
                    const bytes = /** @type {Uint8Array} */ (
                        ask('read', [components, chunk * CHUNK, CHUNK]));
                    if (Atomics.load(words, index) === asked)
                    {
                        space.put(key, bytes);
                    }
                    got = hand(bytes);
                }
                else
                {
                    counts.hits++;
                }
                if (got < CHUNK)
                {
                    break;
                }
            }
            return count;
        },
        /**
         * readInto, copied out: the bytes are this read's own.
         *
         * @param {string[]} components @param {number} offset @param {number} length
         */
        read(components, offset, length){
            if (length <= 0 || offset < 0)
            {
                counts.misses++;
                return ask('read', [components, offset, length]);
            }
            const out = new Uint8Array(length);
            return out.subarray(0, kept.readInto(components, offset, length,
                (bytes, at)=>out.set(bytes, at)));
        },
        diagnostics: ()=>({ ...counts }),
    };
    return kept;
}

/**
 * What of the run's volume every thread holds: a word per drive letter, raised
 * after every change (`tree.js`), and the sharing every open is settled against
 * (`shared-sharing.js`); and, the thread's own, its identity (the sharing's lock
 * holder) and the cache space its chunks are kept in.
 *
 * @typedef {{ revisions?: Int32Array | null, sharing?: Int32Array | null,
 *     identity?: import('@bottlify/cellar').Identity,
 *     chunks?: import('./page-file.js').PieceSpace | null }} VolumeMemory
 */

/**
 * The memory layer's `makeRuns`: `count` runs of pages, each for a hold of `length` bytes.
 *
 * @typedef {(length: number, count: number) => boolean} MakeRuns
 */

/**
 * The run's volume as a process in another thread stands on it: the shape
 * the filesystem layer takes as `config.volume`, its drives and its sharing
 * asking the system's side through `ask`.
 *
 * @param {(method: string, args: any[]) => any} ask  a blocking call to `volumeHandlers`
 * @param {VolumeMemory | null} [memory]
 *     the run's memory of its volume, where it has any: with it, what a
 *     process reads of a drive is kept here until the drive changes, and an
 *     open is settled against every other here rather than asked
 * @param {((method: string, args: any[]) => void) | null} [tell]
 *     a call to `volumeHandlers` that does not wait for its answer, for what
 *     has none to wait for
 */
export function remoteVolume(ask, memory = null, tell = null){
    const revisions = memory?.revisions ?? null;
    /** @type {Map<string, any>} */
    const drives = new Map();
    /** @type {Map<string, any>} */
    const volumes = new Map();
    for (const { letter, readOnly, volume } of ask('drives', []))
    {
        /** @param {string} operation @param {any[]} args */
        const call = (operation, args)=>ask('call', [letter, operation, args]);
        const kept = revisions
            ? keptDrive(call, revisions, letter.charCodeAt(0) - 0x41, memory?.chunks ?? null)
            : null;
        /** @type {Record<string, any>} */
        const drive = { readOnly,
            // The run's report counts what is on its volume; a process
            // standing on it from afar says only that it does, and how much
            // of what it read it had kept.
            diagnostics: ()=>({ across: true, ...kept?.diagnostics() }) };
        for (const operation of OPERATIONS)
        {
            drive[operation] = (/** @type {any[]} */ ...args)=>call(operation, args);
        }
        if (kept)
        {
            for (const operation of READS)
            {
                drive[operation] = (/** @type {any[]} */ ...args)=>kept.answer(operation, args);
            }
            drive.read = (/** @type {string[]} */ components, /** @type {number} */ offset,
                /** @type {number} */ length)=>kept.read(components, offset, length);
        }
        // The node itself is the system's side's: its spelled answer, which is kept here.
        drive.peek = drive.stat;
        // The run's thread fetches a block meanwhile, so a wait here always ends.
        drive.placeOf = (/** @type {any[]} */ ...args)=>{
            const place = call('placeOf', args);
            return place && { ...place, atOnce: true };
        };
        drive.readInto = kept ? kept.readInto : (/** @type {string[]} */ components,
            /** @type {number} */ offset, /** @type {number} */ length,
            /** @type {import('./memory-store.js').Put} */ put)=>
            readAcross(call, components, offset, length, put);
        drive.write = (/** @type {any[]} */ ...args)=>{
            try
            {
                return call('write', args);
            }
            catch (e){
                // No room for what carries the bytes: nothing was sent, so none was written.
                throw e instanceof LinkRecordRefused ? fsError(ErrorCode.DISK_FULL, e.message) : e;
            }
        };
        // The run's thread has no frame of this process to put out, and this one stands in
        // its call meanwhile: the room is made here, by whose the frames are.
        drive.roomAhead = (/** @type {MakeRuns} */ runs, /** @type {number} */ length)=>
            runs(PIECE_SIZE, Math.ceil(length / PIECE_SIZE) + 1);
        // Freed, a page of it is anybody's: the volume holds the room before this process touches
        // its memory again, and is asked anew where another was first.
        drive.makeRoom = (/** @type {MakeRuns} */ runs)=>{
            for (let tries = 0; tries < ROOM_TRIES && drive.roomAhead(runs, PIECE_SIZE); tries++)
            {
                if (call('makeRoom', [false]))
                {
                    return true;
                }
            }
            return false;
        };
        drives.set(letter, drive);
        if (volume)
        {
            volumes.set(letter, volume);
        }
    }
    /** @type {import('./handles.js').Sharing} */
    const askedSharing = {
        admit: terms=>ask('admit', [terms]),
        // A close is never refused, and nothing waits on it: what the
        // process does next that another could see -- a child started,
        // an event set -- is asked of the system behind it, in order.
        release: token=>(tell ? tell('release', [token]) : ask('release', [token])),
        isOpen: key=>ask('isOpen', [key]),
    };
    return {
        drives,
        volumes,
        writables: new Map(),
        watchers: new Walked(),
        // Raised on the system's side, where the changes are made.
        changes: {
            lend: (/** @type {number} */ process, /** @type {Int32Array} */ words)=>
                void ask('lend', [process, words.byteOffset]),
            leave: (/** @type {number} */ process)=>void ask('leave', [process]),
        },
        sharing: memory?.sharing && memory.identity
            ? openSharedSharing(memory.sharing, memory.identity) : askedSharing,
    };
}
