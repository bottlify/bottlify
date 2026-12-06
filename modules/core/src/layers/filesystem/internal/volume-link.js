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

import { createSharing } from './handles.js';
import { openSharedSharing } from './shared-sharing.js';

/** What a process may ask of a drive. */
const OPERATIONS = new Set(['stat', 'list', 'size', 'read', 'write', 'truncate', 'createFile',
    'createDirectory', 'moveFile', 'removeFile', 'removeDirectory', 'setModified', 'link',
    'setReparse', 'reparseOf', 'setAttributes', 'namesOf', 'fileId', 'pathOfId',
    'finalPath']);

/**
 * What the system answers about the run's volume, as a link's handlers.
 *
 * @param {{ drives: Map<string, any>, volumes: Map<string, any>,
 *     sharing?: import('./handles.js').Sharing }} volume
 */
export function volumeHandlers(volume){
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
        },
    };
}

/**
 * An answer to `stat`, `list` or `size` as the caller may change it: an
 * entry, a listing of entries, a number.
 *
 * @param {any} answer
 */
const copyOf = answer=>(Array.isArray(answer) ? answer.map(entry=>({ ...entry }))
    : answer !== null && typeof answer === 'object' ? { ...answer } : answer);

/** What a process only reads of a drive, and may keep while the drive stands still. */
const READS = new Set(['stat', 'list', 'size']);

/**
 * How much of a file one read across fetches: a program reads an archive a
 * few hundred bytes at a time, and each of those across a link costs a round
 * trip of the system's thread, many times the copy of the bytes.
 */
export const CHUNK = 64 << 10;

/** A read at least this long goes across as it is, and is not kept. */
const LONG_READ = 1 << 20;

/**
 * What a process keeps of one drive: answers to reads, valid while the
 * drive's word in `revisions` stands where it stood when they were asked.
 * The word is raised on the system's thread after every change, and every
 * operation of a drive runs there, one after another: an answer asked after
 * the word was read is no older than the word, so one kept under it is
 * current for as long as the word has not moved.
 *
 * A file's chunks are bodies of the run's cache, named by the drive and its
 * word: read in place, by every process standing on the drive at that word,
 * and let go of for room under the run's one budget. A chunk lives no longer
 * than its word or the process that put it (`close`): no other process knows
 * its name once that word has moved, so one left would only take room.
 *
 * @param {(operation: string, args: any[]) => any} ask
 * @param {Int32Array} words @param {number} index
 * @param {import('../../cache/module.js').CacheSpace | null} space  where the chunks are
 *     kept; none keeps no chunk
 */
function keptDrive(ask, words, index, space){
    let revision = Atomics.load(words, index) - 1;
    /** Answers to `stat`, `list` and `size`, by what was asked. @type {Map<string, any>} */
    const answers = new Map();
    /** The chunks this process put under the word, let go of when it moves. @type {Set<string>} */
    const placed = new Set();
    const counts = { hits: 0, misses: 0, dropped: 0 };
    const letGo = ()=>{
        for (const key of placed)
        {
            space?.drop(key);
        }
        placed.clear();
    };
    /** The word now; what was kept under another is dropped. */
    const current = ()=>{
        const now = Atomics.load(words, index);
        if (now !== revision)
        {
            if (answers.size > 0 || placed.size > 0)
            {
                counts.dropped++;
            }
            answers.clear();
            letGo();
            revision = now;
        }
        return now;
    };
    /**
     * A range read across as it is, handed to `put`; how many bytes.
     *
     * @param {string[]} components @param {number} offset @param {number} length
     * @param {import('./memory-store.js').Put} put
     */
    const across = (components, offset, length, put)=>{
        counts.misses++;
        const bytes = /** @type {Uint8Array} */ (ask('read', [components, offset, length]));
        put(bytes, 0);
        return bytes.length;
    };
    const kept = {
        /** @param {string} operation @param {any[]} args */
        answer(operation, args){
            const asked = current();
            const key = `${operation}\0${JSON.stringify(args)}`;
            if (answers.has(key))
            {
                counts.hits++;
                return copyOf(answers.get(key));
            }
            counts.misses++;
            const answer = ask(operation, args);
            if (Atomics.load(words, index) === asked)
            {
                answers.set(key, copyOf(answer));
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
                        put(bytes.subarray(from, to), chunk * CHUNK + from - offset);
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
                    if (Atomics.load(words, index) === asked && space.put(key, bytes))
                    {
                        placed.add(key);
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
            if (!space || length >= LONG_READ || length <= 0 || offset < 0)
            {
                counts.misses++;
                return ask('read', [components, offset, length]);
            }
            const out = new Uint8Array(length);
            return out.subarray(0, kept.readInto(components, offset, length,
                (bytes, at)=>out.set(bytes, at)));
        },
        diagnostics: ()=>({ ...counts, keptChunks: placed.size }),
        /** The process goes: the chunks it put go with it. */
        close: letGo,
    };
    return kept;
}

/**
 * What of the run's volume is in memory every thread holds: a word per drive
 * letter, raised after every change to the drive (`tree.js`), and the
 * sharing every open is settled against (`shared-sharing.js`); and, the
 * thread's own, the space of the run's cache the chunks it reads are kept in.
 *
 * @typedef {{ revisions?: Int32Array | null, sharing?: SharedArrayBuffer | null,
 *     chunks?: import('../../cache/module.js').CacheSpace | null }} VolumeMemory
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
    /** What each drive keeps, let go of when the process goes. @type {(() => void)[]} */
    const closes = [];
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
            closes.push(kept.close);
            for (const operation of READS)
            {
                drive[operation] = (/** @type {any[]} */ ...args)=>kept.answer(operation, args);
            }
            drive.read = (/** @type {string[]} */ components, /** @type {number} */ offset,
                /** @type {number} */ length)=>kept.read(components, offset, length);
        }
        // The system's side answers a read across threads in bytes of its
        // own, handed on as they came.
        /**
         * @param {string[]} components @param {number} offset @param {number} length
         * @param {import('./memory-store.js').Put} put
         */
        const readAcross = (components, offset, length, put)=>{
            const bytes = /** @type {Uint8Array} */ (drive.read(components, offset, length));
            put(bytes, 0);
            return bytes.length;
        };
        drive.readInto = kept ? kept.readInto : readAcross;
        drives.set(letter, drive);
        if (volume)
        {
            volumes.set(letter, volume);
        }
    }
    return {
        drives,
        volumes,
        writables: new Map(),
        watchers: new Set(),
        /** @type {import('./handles.js').Sharing} */
        sharing: memory?.sharing ? openSharedSharing(memory.sharing) : {
            admit: terms=>ask('admit', [terms]),
            // A close is never refused, and nothing waits on it: what the
            // process does next that another could see -- a child started,
            // an event set -- is asked of the system behind it, in order.
            release: token=>(tell ? tell('release', [token]) : ask('release', [token])),
            isOpen: key=>ask('isOpen', [key]),
        },
        /** The process goes: what it kept of the drives goes with it, while the link stands. */
        close: ()=>{
            for (const close of closes)
            {
                close();
            }
        },
    };
}
