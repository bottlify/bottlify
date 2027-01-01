/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where a translator keeps its regions between runs: bodies of the run's
 * cache (`process/run-cache.js`), one a record, `records/<bundle>/<record>`,
 * kept for later runs (`disk: 'kept'`) in the origin's store and read where
 * they lie. Cellar keeps them: their places on the disk, the index naming
 * them for the next run, the packs' compaction, the room made by the least
 * recently used when memory or the disk runs short. A record goes cold as
 * every body does, idle a few seconds: kept hot however long idle, every record
 * a run read stayed in memory (450 MB of Doom 3's menu); a relink that reads
 * one later raises it from the disk. A lookup is one read in place (`with`), a cold record
 * brought back from the disk in it - synchronous on the keeper's thread, which
 * is where the engine runs, so a hit costs no turn of the event loop.
 *
 * A record's name is a hash of its key, two ways so a collision needs both
 * to agree; the key's own characters would be a name of any length.
 */

import { reserveFlags } from '@bottlify/cellar';
import { readsImmediately } from './store-writes.js';
import { fnv1aString } from '../../../system/hash.js';
import { utf8 } from '../../../system/text.js';
import { cacheWrites } from '../../cache/writes.js';
import { forgetLater } from '../../cache/store.js';
import { readWaited } from '../../../system/waited.js';

/** @typedef {import('../engine.js').TranslationStore} TranslationStore */

/**
 * What a store holds and what it counted this run (`stats`): the records it
 * knows the names of, the bytes and the memory they take in the run's cache,
 * lookups answered and missed, puts kept, refused for room and left to another writer
 * of the same record (`keptElsewhere`), records whose
 * frame did not read (each dropped, a miss), and why it stopped answering,
 * where a call failed (`brokenBy`); `persistent`, whether what it keeps is the
 * next run's.
 *
 * `sharing` says whether the run's translators share what they put: keys put again
 * (a region translated twice), misses of a key whose put was on its way (asked
 * before it was kept), and keys missed then put (translated by the one that missed,
 * or by another after it) against those missed and never put; of the run's first
 * `keys`, what of the others came to counted in `untraced`; null in a build without
 * diagnostics.
 *
 * @typedef {{ records: number, bytes: number, hotBytes: number, hits: number,
 *     misses: number, puts: number, refused: number, keptElsewhere: number,
 *     unreadable: number, persistent: boolean, broken: boolean, brokenBy: string | null,
 *     opened: { records: number },
 *     sharing: { putAgain: number, missedInFlight: number, missedThenPut: number,
 *         missedNeverPut: number, keys: number, untraced: number } | null }} StoreStats
 */
/**
 * @typedef {TranslationStore & {
 *     records: string, recorded: (key: string, written: boolean) => void,
 *     flush: () => Promise<void>, close: () => Promise<void>, prepare: () => Promise<void>,
 *     getNow: (key: string) => Uint8Array | null | undefined,
 *     readCurrent: NonNullable<TranslationStore['readCurrent']>,
 *     withRecord: NonNullable<TranslationStore['withRecord']>,
 *     layRecord: NonNullable<TranslationStore['layRecord']>,
 *     append: (key: string, bytes: Uint8Array) => Promise<void>,
 *     touch: (key: string) => void, forget: (key: string) => void, stats: () => StoreStats,
 *     seed: (source: Uint8Array | null | Promise<Uint8Array | null>, identity?: string)
 *         => Promise<{ taken: boolean, added: number, present: number }>,
 *     seededWith: () => Promise<string | null>,
 *     exportSeed: (options?: { select?: (records: [string, Uint8Array][])
 *         => [string, Uint8Array][] }) => Promise<Uint8Array> }} SeedableStore
 */

/**
 * The records' naming version, which a seed carries (`packSeed`): a seed of
 * another version is not read, so a change to the record naming does not mix
 * old bytes into the new set. (The records' own version is the emitter's.)
 */
export const STORE_VERSION = 4;

/** The first part of every store's names in the run's cache. */
export const RECORDS = 'records';

/** A store's body under its bundle's: the last seed it took in. */
const SEEDED = '.seeded';
/** How a record's name ends (`fileNameOf`): what tells it among the bodies under the prefix. */
const RECORD_END = '.cork';
/** How long additions refused for room wait to be made again, how often one is, and how many wait
 * at once: each a few hundred bytes. */
const OWED_MS = 1000;
const OWED_TRIES = 8;
const OWED_MOST = 256;
const URGENT = Object.freeze({ urgent: true });

/** What a body that does not read as a record answers (`lookup`). */
const UNREAD = Symbol('unread');
/** A temporary miss must leave the compressed body intact. */
const NO_ROOM = Symbol('no room');

/** A record: kept for later runs, cold once idle like any body. */
const KEPT = reserveFlags({ disk: 'kept' });

/** The keys whose sharing is followed: enough to tell, where a run puts tens of thousands
 * and each followed is some 400 bytes. */
export const TRACED_KEYS = 4096;

/**
 * How often, at most, the run's cache is asked to save after a record is kept: a run
 * killed loses what it kept since.
 */
const NAMES_MS = 2000;

/**
 * The run's cache as a store keeps its records in it: its reader, whether what
 * it keeps is the next run's, what saves it every few seconds at most
 * (`persist`) and now (`save`), and what is held under a prefix.
 *
 * @typedef {{ reader: import('@bottlify/cellar').Reader, persistent: boolean,
 *     join?: import('../../cache/module.js').Join,
 *     persist: () => void, save?: () => boolean,
 *     under: (prefix: string) => { bodies: number, bytes: number, hotBytes: number } }} RecordsHome
 */

/** The names of a bundle's records in the run's cache. @param {string} name */
export const recordsPrefixOf = name=>`${RECORDS}/${name.replace(/[^A-Za-z0-9._-]/g, '_')
    || 'bundle'}/`;

/** The names `namesUnder` keeps, a power of two. */
const NAMES_KEPT = 1024;
/** The characters a key is placed by: its end, where the keys of a store differ. */
const PLACED_BY = 14;

/**
 * The names of records under a prefix, by their keys. The last asked for are kept: a region's
 * record is looked for before it is formed, looked up, and stored, and a module's by each of its
 * regions.
 * @param {string} prefix
 */
export function namesUnder(prefix){
    const keys = new Array(NAMES_KEPT).fill('');
    const names = new Array(NAMES_KEPT).fill('');
    /** @param {string} key @returns {string} */
    return key=>{
        let place = key.length;
        for (let i = Math.max(0, key.length - PLACED_BY); i < key.length; i++)
        {
            place = Math.imul(place ^ key.charCodeAt(i), 0x9e3779b1);
        }
        place = place >>> 8 & NAMES_KEPT - 1;
        if (keys[place] !== key || names[place] === '')
        {
            keys[place] = key;
            names[place] = `${prefix}${fileNameOf(key)}`;
        }
        return names[place];
    };
}

/** A caller keeping the bytes needs its own copy of a plain body.
 * @param {import('../engine.js').RecordFrames} frames
 * @returns {(body: Uint8Array) => Uint8Array | typeof UNREAD} */
const own = frames=>body=>{
    const record = frames.unframe(body);
    return record === null ? UNREAD : body[0] === 0 ? record.slice() : record;
};

/**
 * What `read` makes of a body's record, unframed into a reservation of its own where it is
 * compressed. A read may nest or keep the room until compilation settles. No two live
 * reads, even of the same key on different threads, can share a reservation.
 *
 * @template T @param {import('../engine.js').RecordFrames} frames
 * @param {ReturnType<typeof cacheWrites>} writes
 * @param {(record: Uint8Array, lent: boolean) => T} read @param {Uint8Array} body
 * @returns {T | typeof NO_ROOM | typeof UNREAD}
 */
const unframed = (frames, writes, read, body)=>{
    const length = frames.compressedLength(body);
    if (length < 0)
    {
        const record = frames.unframe(body);
        return record === null ? UNREAD : read(record, body[0] === 0);
    }
    const name = `inflate/${crypto.randomUUID()}`;
    const room = writes.hold(name, length);
    if (!room)
    {
        return NO_ROOM;
    }
    let pending = false;
    try
    {
        const record = frames.unframe(body, room.bytes);
        if (record === null)
        {
            return UNREAD;
        }
        const result = read(record, true);
        if (result instanceof Promise)
        {
            pending = true;
            return /** @type {T} */ (result.finally(room.release));
        }
        return result;
    }
    finally
    {
        if (!pending)
        {
            room.release();
        }
    }
};

/**
 * `lookup` with the record read by a caller's `read`. One function goes to the cache whatever
 * the read, which is held here meanwhile: one made for each was two objects at every lookup.
 *
 * @param {import('../engine.js').RecordFrames} frames
 * @param {ReturnType<typeof cacheWrites>} writes
 * @param {<T>(key: string, take: (body: Uint8Array) => T | typeof UNREAD | typeof NO_ROOM) =>
 *     T | null} lookup
 */
function recordReader(frames, writes, lookup){
    /** @type {(record: Uint8Array, lent: boolean) => any} */
    let reading = ()=>null;
    const take = (/** @type {Uint8Array} */ body)=>unframed(frames, writes, reading, body);
    /** @template T @param {string} key @param {(record: Uint8Array, lent: boolean) => T} read
     * @returns {T | null} */
    return (key, read)=>{
        // One that looks another record up has its own back after. None is held past its lookup:
        // the store is the run's, and a read has the whole machine of its process.
        const before = reading;
        reading = read;
        try
        {
            return lookup(key, take);
        }
        finally
        {
            reading = before;
        }
    };
}

const THERE = ()=>true;
/** `TranslationStore.hot` of the records `reader` reads under the names `nameOf` gives.
 * @param {import('@bottlify/cellar').Reader} reader @param {(key: string) => string} nameOf
 * @returns {(key: string) => boolean} */
export const hotIn = (reader, nameOf)=>key=>reader.with(nameOf(key), THERE) === true;

/** A record framed already, laid as it is. @param {Uint8Array} framed
 * @returns {import('../engine.js').Framed} */
export const asFramed = framed=>({ length: framed.length, write: plainWriter(framed) });

/** A plain record written into its final reservation.
 * @param {Uint8Array} record @returns {(into: Uint8Array) => void} */
export const plainWriter = record=>into=>into.set(record);

/**
 * A body's record laid where `fill` gives room for it, inflated straight there
 * where it is compressed; `fill`'s answer.
 *
 * @param {import('../engine.js').RecordFrames} frames
 * @param {(length: number, write: (into: Uint8Array) => void) => boolean} fill
 * @returns {(body: Uint8Array) => boolean | typeof UNREAD}
 */
const laidBy = (frames, fill)=>body=>{
    const length = frames.compressedLength(body);
    if (length < 0)
    {
        // Stored as it is (or compressed with no length): copied from the body.
        const record = frames.unframe(body);
        return record === null ? UNREAD : fill(record.length, plainWriter(record));
    }
    let unread = false;
    try
    {
        return fill(length, into=>{
            try
            {
                frames.inflateInto(body, into);
            }
            catch (e){
                unread = true;
                throw e;
            }
        });
    }
    catch (e){
        if (!unread)
        {
            throw e;
        }
        return UNREAD;
    }
};

/**
 * A prefix is local to one keeper. A directory store can have its own
 * keeper even when an executor joins a cache with identically named keys.
 * @param {TranslationStore | null | undefined} store
 * @param {import('../../cache/module.js').Joined | null} joined
 */
export function sharedRecords(store, joined){
    const index = store?.recordIndex;
    return index && joined && store?.warm && index.memory === joined.shared.memory
        && index.root === joined.shared.root ? store.records : undefined;
}

/**
 * A store's records read in place from another thread's reader of the run's cache (a
 * process in a worker of its own): a lookup asks the store's thread nothing, a cold
 * record raised by the reader's keeper. A body that does not read as a
 * record is a miss here, let go of by the store's own lookup.
 *
 * @param {import('@bottlify/cellar').Reader} reader
 * @param {string} prefix  the store's (`records`)
 * @param {import('../engine.js').RecordFrames} frames
 */
export function recordsIn(reader, prefix, frames){
    const writes = cacheWrites(reader, KEPT);
    const nameOf = namesUnder(prefix);
    /** @template T @param {string} key @param {(body: Uint8Array) => T | typeof UNREAD | typeof NO_ROOM} take */
    const lookup = (key, take)=>{
        const got = readWaited(reader, nameOf(key), take);
        return got === undefined || got === UNREAD || got === NO_ROOM ? null
            : /** @type {T} */ (got);
    };
    const owned = own(frames);
    const readRecord = recordReader(frames, writes, lookup);
    return {
        records: prefix,
        nameOf,
        /** @param {string} key @param {Uint8Array} bytes @param {Uint8Array} [framed] */
        publish(key, bytes, framed){
            const { length, write } = framed ? asFramed(framed) : frames.framing(bytes);
            return writes.write(nameOf(key), length, write);
        },
        /** @param {string} key @param {number} length */
        roomFor: (key, length)=>writes.room(nameOf(key), length),
        /** @param {string} key */
        warm: key=>lookup(key, THERE) === true,
        hot: hotIn(reader, nameOf),
        /** @param {string} key */
        getNow: key=>lookup(key, owned),
        /** @template T @param {string} key @param {(record: Uint8Array, lent: boolean) => T} read */
        readCurrent: readRecord,
        /** @template T @param {string} key @param {(record: Uint8Array) => T} read */
        withRecord: readRecord,
        /** @param {string} key @param {(length: number, write: (into: Uint8Array) => void) => boolean} fill */
        layRecord: (key, fill)=>lookup(key, laidBy(frames, fill)),
    };
}

/**
 * A translation store whose records are bodies of the run's cache.
 *
 * @param {RecordsHome} home @param {string} name  the bundle's
 * @param {import('../engine.js').RecordFrames} frames  the engine's
 * @param {(detail: string) => void} [said]  told the first record the cache had no room for;
 *     the rest are counted (`refused`)
 * @returns {SeedableStore}
 */
export function createCacheTranslationStore(home, name, frames, said = console.error){
    const { reader } = home;
    const writes = cacheWrites(reader, KEPT);
    const prefix = recordsPrefixOf(name);
    /** @param {string} recordName */
    const bodyOf = recordName=>`${prefix}${recordName}`;
    const nameOf = namesUnder(prefix);
    const counts = { hits: 0, misses: 0, puts: 0, refused: 0, keptElsewhere: 0, unreadable: 0 };
    /** The first `TRACED_KEYS` put or missed: how often put, whether kept yet,
     * whether missed (`sharing`).
     * @type {Map<string, { puts: number, kept: boolean, missed: boolean }> | null} */
    const traced = import.meta.BOTTLIFY_DIAGNOSTICS !== false ? new Map() : null;
    const sharing = { putAgain: 0, missedInFlight: 0, missedThenPut: 0, missedNeverPut: 0,
        untraced: 0 };
    /** @param {string} key */
    const traceOf = key=>{
        let one = traced?.get(key);
        if (traced && one === undefined)
        {
            if (traced.size >= TRACED_KEYS)
            {
                sharing.untraced++;
                return undefined;
            }
            one = { puts: 0, kept: false, missed: false };
            traced.set(key, one);
        }
        return one;
    };
    let brokenBy = /** @type {string | null} */ (null);
    let closing = false;
    let lossSaid = false;
    const opened = { records: reader.countNames(prefix, RECORD_END) };
    /** The save put off for the last record's sake. @type {any} */
    let later = null;
    const persistSoon = ()=>{
        if (later === null && !closing)
        {
            later = setTimeout(()=>{
                later = null;
                home.persist();
            }, NAMES_MS);
            later.unref?.();
        }
    };
    /** A call that failed: the store answers nothing from here, and says why. @param {string} what @param {any} e */
    const breakOn = (what, e)=>{
        brokenBy ??= `${what}: ${e?.message ?? e}`;
    };
    /**
     * @param {boolean | null} written  as `cacheWrites` answers: null for no room, false where
     *     another writer has the name, whose record is as good
     * @param {ReturnType<typeof traceOf>} [one]
     */
    const kept = (written, one)=>{
        if (one)
        {
            one.kept = written === true;
        }
        if (!written)
        {
            counts[written === null ? 'refused' : 'keptElsewhere']++;
            return false;
        }
        counts.puts++;
        persistSoon();
        return true;
    };
    /** Whether additions refused for room are being made again (`addOwed`), outside any call. */
    let addsAgain = false;
    /** @param {string} recordName @param {Uint8Array} framed */
    const keep = (recordName, framed)=>keepWith(recordName, framed.length,
        view=>view.set(framed));
    /** @param {string} recordName @param {number} length @param {(view: Uint8Array) => void} write */
    const keepWith = (recordName, length, write)=>kept(
        writes.write(bodyOf(recordName), length, write, addsAgain ? URGENT : undefined));

    /**
     * Takes a seed's records in, after the seeds before it.
     *
     * @param {Promise<unknown>} after
     * @param {Uint8Array | null | Promise<Uint8Array | null>} source
     * @param {string | undefined} identity
     */
    const takeIn = async(after, source, identity)=>{
        await after;
        const bytes = await source;
        const entries = bytes ? unpackSeed(bytes) : null;
        if (entries === null || brokenBy !== null)
        {
            return { taken: false, added: 0, present: 0 };
        }
        let added = 0;
        let present = 0;
        for (const [recordName, record] of entries)
        {
            if (reader.look(bodyOf(recordName)) !== null)
            {
                present++;
            }
            else if (keep(recordName, record))
            {
                added++;
            }
        }
        if (identity !== undefined)
        {
            writes.put(`${prefix}${SEEDED}`, utf8.encode(identity));
        }
        return { taken: true, added, present };
    };

    /**
     * A record made longer, laid in a new body straight from the old, inflated there if needed;
     * made of the rest alone where there was none, or none that reads.
     *
     * @param {string} recordName @param {number} more  by how many bytes
     * @param {(into: Uint8Array) => void} write  the rest of it
     */
    const grow = (recordName, more, write)=>{
        const longer = laidBy(frames, (length, old)=>keepWith(recordName, 1 + length + more, view=>{
            view[0] = 0;
            old(view.subarray(1, 1 + length));
            write(view.subarray(1 + length));
        }));
        const answer = reader.with(bodyOf(recordName), longer, { wait: true });
        return answer === undefined || answer === UNREAD
            ? keepWith(recordName, 1 + more, view=>{
                view[0] = 0;
                write(view.subarray(1));
            }) : answer;
    };

    /** A record's length as it reads, 0 where it is none. @param {string} recordName */
    const lengthOf = recordName=>{
        let length = 0;
        reader.with(bodyOf(recordName), laidBy(frames, now=>{
            length = now;
            return true;
        }), { wait: true });
        return length;
    };

    /** The records that grew: their pieces' names, and how many are there.
     * @type {Map<string, { names: string[], count: number }>} */
    const grown = new Map();
    /** @param {string} key */
    const piecesOf = key=>{
        let pieces = grown.get(key);
        if (pieces === undefined)
        {
            const names = frames.pieceKeys(key).map(fileNameOf);
            // Past the last there is, as one before it may have been let go for room.
            let count = names.length;
            while (count > 0 && reader.look(bodyOf(names[count - 1])) === null)
            {
                count--;
            }
            pieces = { names, count };
            grown.set(key, pieces);
        }
        return pieces;
    };

    /**
     * The pieces laid together, into the first of them, or into the record once they are as long
     * as it: an addition is written a few times over in all, however long the record. Those laid
     * go last: a run cut off between reads them twice, which says the same.
     *
     * @param {string} recordName @param {{ names: string[], count: number }} pieces
     */
    const join = (recordName, pieces)=>{
        const lengths = pieces.names.slice(0, pieces.count).map(lengthOf);
        const all = lengths.reduce((sum, length)=>sum + length, 0);
        const whole = all >= lengthOf(recordName);
        const from = whole ? 0 : 1;
        const joined = grow(whole ? recordName : pieces.names[0], all - (whole ? 0 : lengths[0]),
            into=>{
                for (let i = from, at = 0; i < lengths.length; at += lengths[i++])
                {
                    const room = into.subarray(at, at + lengths[i]);
                    lengths[i] > 0 && reader.with(bodyOf(pieces.names[i]),
                        laidBy(frames, (_, write)=>{
                            write(room);
                            return true;
                        }), { wait: true });
                }
            });
        if (joined)
        {
            pieces.names.slice(from, pieces.count).forEach(piece=>
                reader.drop(bodyOf(piece)));
            pieces.count = from;
        }
        return joined;
    };

    /**
     * An addition is a piece of its own beside the record (`pieceKeys`): laid behind it, 240
     * bytes had the disk given the map of a large store's blocks whole, some 2.4 MB every three
     * seconds. Read before the link can reuse the incoming bytes.
     *
     * @param {string} key @param {Uint8Array} bytes
     */
    const appendNow = (key, bytes)=>{
        const recordName = fileNameOf(key);
        const lay = (/** @type {Uint8Array} */ into)=>into.set(bytes);
        const there = reader.look(bodyOf(recordName)) !== null;
        if (bytes.length === 0 && there)
        {
            return;
        }
        const pieces = piecesOf(key);
        if (!there && pieces.count === 0)
        {
            grow(recordName, bytes.length, lay);
            return;
        }
        if (pieces.count < pieces.names.length || join(recordName, pieces))
        {
            pieces.count += grow(pieces.names[pieces.count], bytes.length, lay) ? 1 : 0;
        }
    };

    /** Additions refused for want of room, in order. @type {{ key: string, bytes: Uint8Array }[]} */
    const owed = [];
    /** How often in a row the first of them was refused since. */
    let owedTries = 0;
    /** @type {any} */
    let owedLater = null;
    /**
     * Whether an addition is made; not for want of room, which is no fault of the store's: a
     * record made longer is laid anew whole, and in a call of the program none of its pages can go.
     *
     * @param {string} key @param {Uint8Array} bytes
     */
    const isAdded = (key, bytes)=>{
        const refused = counts.refused;
        try
        {
            appendNow(key, bytes);
        }
        catch (e){
            if (/** @type {any} */ (e)?.name !== 'NoRoom')
            {
                throw e;
            }
            return false;
        }
        return counts.refused === refused;
    };
    /** The additions owed made, waiting for room; what is still refused waits a while more. */
    const addOwed = ()=>{
        owedLater = null;
        if (brokenBy !== null)
        {
            return;
        }
        addsAgain = true;
        try
        {
            while (owed.length > 0)
            {
                const [{ key, bytes }] = owed;
                if (!isAdded(key, bytes))
                {
                    if (++owedTries < OWED_TRIES)
                    {
                        addLater();
                        return;
                    }
                    lose(key, bytes.length);
                }
                owedTries = 0;
                owed.shift();
            }
        }
        catch (e){
            breakOn('an addition', e);
        }
        finally
        {
            addsAgain = false;
        }
    };
    const addLater = ()=>{
        if (owedLater === null && !closing)
        {
            owedLater = setTimeout(addOwed, OWED_MS);
            owedLater.unref?.();
        }
    };
    /** A record or an addition there was no room for, said once. @param {string} key
     * @param {number} length */
    const lose = (key, length)=>{
        if (!lossSaid)
        {
            lossSaid = true;
            said(`the translation store did not write ${key}: no room for its ${length} bytes in`
                + ' the run\'s cache');
        }
    };

    /** Seeds being taken in: a lookup waits for them (`get`), `getNow` answers later. */
    let seedsTaking = 0;
    /** @type {Promise<unknown>} */
    let seeding = Promise.resolve();

    /**
     * What `take` makes of a record's body, read where it lies; null where there is
     * none, and where the body does not read as a record (`UNREAD`), which goes.
     *
     * @template T
     * @param {string} key @param {(body: Uint8Array) => T | typeof UNREAD | typeof NO_ROOM} take
     * @returns {T | null}
     */
    const lookup = (key, take)=>{
        if (brokenBy !== null)
        {
            return null;
        }
        const recordAt = nameOf(key);
        try
        {
            const got = readWaited(reader, recordAt, take);
            if (got === undefined)
            {
                counts.misses++;
                const one = traceOf(key);
                if (one)
                {
                    sharing.missedInFlight += one.puts > 0 && !one.kept ? 1 : 0;
                    if (!one.missed)
                    {
                        one.missed = true;
                        sharing.missedThenPut += one.puts > 0 ? 1 : 0;
                        sharing.missedNeverPut += one.puts === 0 ? 1 : 0;
                    }
                }
                return null;
            }
            if (got === NO_ROOM)
            {
                counts.misses++;
                return null;
            }
            if (got === UNREAD)
            {
                // A frame that does not read is no record: gone, and made again.
                counts.unreadable++;
                counts.misses++;
                said(`the stored translation ${key} does not read, it is made again`);
                reader.drop(recordAt);
                return null;
            }
            counts.hits++;
            return /** @type {T} */ (got);
        }
        catch (e){
            breakOn('a read', e);
            return null;
        }
    };
    const owned = own(frames);
    const readRecord = recordReader(frames, writes, lookup);
    /** `withRecord` while a seed is on its way in, apart as its closure is.
     * @template T @param {string} key @param {(record: Uint8Array) => T} read */
    const readSeeded = (key, read)=>seeding.then(()=>readRecord(key, read));
    /** @param {string} key */
    const putting = key=>{
        const one = traceOf(key);
        if (one)
        {
            sharing.putAgain += one.puts > 0 ? 1 : 0;
            if (one.missed && one.puts === 0)
            {
                sharing.missedNeverPut--;
                sharing.missedThenPut++;
            }
            one.puts++;
            one.kept = false;
        }
        return one;
    };
    /** @param {string} key @param {ReturnType<typeof traceOf>} one
     * @param {import('../engine.js').Framed} framed */
    const save = (key, one, framed)=>{
        const written = writes.write(nameOf(key), framed.length, framed.write);
        kept(written, one);
        if (written === null)
        {
            lose(key, framed.length);
        }
    };
    /** @type {SeedableStore} */
    const store = {
        lent: true,
        /** The names its records lie under in the run's cache (`recordsIn`). */
        records: prefix,
        recordIndex: home.join?.()?.shared,
        nameOf,
        recorded(key, written){
            kept(written || null, putting(key));
        },
        async warm(key){
            if (seedsTaking > 0)
            {
                await seeding;
            }
            return lookup(key, THERE) === true;
        },
        hot: hotIn(reader, nameOf),
        async get(key){
            await seeding;
            return lookup(key, owned);
        },
        /**
         * The record at once, without a turn of the event loop, or undefined
         * while a seed is on its way in: the translator then asks `get`.
         *
         * @param {string} key
         */
        getNow(key){
            return seedsTaking > 0 ? undefined : lookup(key, owned);
        },
        readCurrent(key, read){
            return seedsTaking > 0 ? undefined : readRecord(key, read);
        },
        /**
         * The record read where it lies, at once, or once a seed on its way in is.
         *
         * @template T @param {string} key @param {(record: Uint8Array) => T} read
         */
        withRecord(key, read){
            return seedsTaking > 0 ? readSeeded(key, read) : readRecord(key, read);
        },
        /**
         * The record laid where `fill` gives room for its length, inflated straight
         * there: `fill`'s answer, null where there is none. At once, or once a seed
         * on its way in is.
         *
         * @param {string} key
         * @param {(length: number, write: (into: Uint8Array) => void) => boolean} fill
         */
        layRecord(key, fill){
            const take = laidBy(frames, fill);
            return seedsTaking > 0 ? seeding.then(()=>lookup(key, take)) : lookup(key, take);
        },
        prepare: async()=>{},
        roomFor(key, length){
            if (closing || brokenBy !== null)
            {
                return null;
            }
            const one = putting(key);
            const room = writes.room(nameOf(key), length);
            if (room === null)
            {
                kept(null, one);
                return null;
            }
            if (room === false)
            {
                // Another writer's put of it is under way: counted (`putAgain`), not refused.
                return false;
            }
            // Given up by its writer, it is no other's either: not kept, as one with no room.
            return { view: room.view, done: written=>kept(room.done(written) || (written ? false
                : null), one) };
        },
        /**
         * @param {string} key @param {Uint8Array} bytes
         * @param {{ needs?: string, framed?: Uint8Array }} [options]  `framed`: the record
         *     framed already, laid as it is. `needs`: the record this one's code is in.
         *     A record is kept as the least recently used are let go, and a region's module
         *     is read whenever the region is: a region whose module went is a miss.
         */
        put(key, bytes, options){
            if (closing || brokenBy !== null)
            {
                return;
            }
            const one = putting(key);
            try
            {
                save(key, one, options?.framed ? asFramed(options.framed)
                    : frames.framing(bytes));
            }
            catch (e){
                breakOn('a put', e);
            }
        },
        /**
         * Adds bytes to a record, as a piece beside it, or makes one of them.
         *
         * @param {string} key @param {Uint8Array} bytes
         */
        append(key, bytes){
            if (closing || brokenBy !== null)
            {
                return Promise.resolve();
            }
            try
            {
                if (owed.length > 0 || !isAdded(key, bytes))
                {
                    if (owed.length < OWED_MOST)
                    {
                        // The link takes the bytes back as this returns.
                        owed.push({ key, bytes: bytes.slice() });
                        addLater();
                    }
                    else
                    {
                        lose(key, bytes.length);
                    }
                }
            }
            catch (e){
                breakOn('an addition', e);
            }
            return Promise.resolve();
        },
        /** Counts a record as used without reading it. @param {string} key */
        touch(key){
            if (brokenBy === null && !closing)
            {
                reader.with(nameOf(key), ()=>0);
            }
        },
        /** @param {string} key */
        dropModule(key){
            store.forget(key);
        },
        /** Lets a record go: one this run wrote for nothing it ran. @param {string} key */
        forget(key){
            if (brokenBy === null && !closing)
            {
                reader.drop(nameOf(key));
            }
        },
        /** What it holds and counted. @returns {StoreStats} */
        stats(){
            const held = home.under(prefix);
            return { records: reader.countNames(prefix, RECORD_END),
                bytes: held.bytes, hotBytes: held.hotBytes,
                ...counts,
                persistent: home.persistent, broken: brokenBy !== null, brokenBy,
                opened: { ...opened },
                sharing: traced ? { ...sharing, keys: traced.size } : null };
        },
        /**
         * Takes in a seed's records this store does not hold, before any lookup
         * waiting for it is answered. A name held already is left as it is, so
         * taking a seed twice adds nothing; a seed of another format or naming
         * version adds nothing either. `identity` (the seed's digest) is kept
         * for `seededWith`.
         *
         * @param {Uint8Array | null | Promise<Uint8Array | null>} source
         * @param {string} [identity]
         */
        seed(source, identity){
            const after = seeding;
            seedsTaking++;
            // Done as the seed's answer is: a lookup made the moment it is
            // answered reads the records it took in at once.
            const taking = (async()=>{
                try
                {
                    return await takeIn(after, source, identity);
                }
                finally
                {
                    seedsTaking--;
                }
            })();
            seeding = taking.catch(()=>{});
            return taking;
        },
        /** The identity of the last seed taken in, or null. */
        seededWith: async()=>reader.with(`${prefix}${SEEDED}`, body=>utf8.decode(body),
            { wait: true }) ?? null,
        /**
         * The records it knows, as a seed: those `select` keeps where it is given.
         *
         * @param {{ select?: (records: [string, Uint8Array][])
         *     => [string, Uint8Array][] }} [options]
         */
        async exportSeed({ select } = {}){
            /** @type {[string, Uint8Array][]} */
            const out = [];
            // The reader returns each name once. Sorting the full names also
            // orders their suffixes. Keep the frames across later awaits.
            for (const full of reader.names(prefix).sort())
            {
                if (!full.endsWith(RECORD_END))
                {
                    continue;
                }
                const framed = reader.with(full, body=>body.slice(), { wait: true });
                if (framed !== undefined)
                {
                    out.push([full.slice(prefix.length), framed]);
                }
            }
            if (!select)
            {
                return packOrdered(out);
            }
            // The choice is made by what the records say, the seed keeps them as stored.
            /** @type {[string, Uint8Array][]} */
            const read = [];
            for (const [recordName, framed] of out)
            {
                const record = await frames.unframeLater(framed);
                if (record !== null)
                {
                    read.push([recordName, record]);
                }
            }
            /** @type {Set<string>} */
            const chosen = new Set();
            for (const [recordName] of select(read))
            {
                chosen.add(recordName);
            }
            return packOrdered(out, chosen);
        },
        /** The run's cache saved now. */
        async flush(){
            if (home.save)
            {
                home.save();
            }
            else
            {
                home.persist();
            }
        },
        /** Its work settled: the run's cache saves its records as it closes. */
        async close(){
            if (closing)
            {
                return;
            }
            clearTimeout(owedLater);
            addOwed();
            closing = true;
            clearTimeout(later);
            clearTimeout(owedLater);
            await seeding;
        },
    };
    return readsImmediately(store);
}

/**
 * A seed: a store's records in one blob, which a bundle carries so the first
 * run of it on a machine starts with the translations a run made elsewhere.
 *
 *     0x00  magic "CORKSEED"                  8
 *     0x08  seed format                       4
 *     0x0c  STORE_VERSION of the names        4
 *     0x10  record count                      4
 *     0x14  reserved                          4
 *     0x18  per record: its name's 16 hex digits as 8 bytes, its length   12 each
 *           ... the records, back to back in the same order ...
 *
 * A record is under the name of its key, and the key carries everything its
 * code was made from -- the code bytes' hash, the entry, the emitter's
 * version, the host's features, the emitting settings, the layout, the
 * bundle -- so a record another engine made is one no lookup of this one
 * names, and it simply never hits.
 */
const SEED_MAGIC = 'CORKSEED';
export const SEED_FORMAT = 1;
const SEED_HEADER = 0x18;
const SEED_ENTRY = 12;
const RECORD_NAME = /^([0-9a-f]{8})([0-9a-f]{8})\.cork$/;

/**
 * Packs records into a seed, in the order of their names, so the same records
 * make the same bytes whatever order the store held them in.
 *
 * @param {Iterable<[string, Uint8Array]>} records  name and bytes
 * @returns {Uint8Array}
 */
export function packSeed(records){
    return packOrdered([...new Map(records)]
        .sort((a, b)=>(a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
}

/**
 * Compact the private, sorted list of unique frames before laying them out.
 * @param {[string, Uint8Array][]} sorted
 * @param {Set<string>} [chosen]
 */
function packOrdered(sorted, chosen){
    let body = 0;
    let count = 0;
    for (const entry of sorted)
    {
        if (RECORD_NAME.test(entry[0]) && (!chosen || chosen.has(entry[0])))
        {
            sorted[count++] = entry;
            body += entry[1].length;
        }
    }
    sorted.length = count;
    const out = new Uint8Array(SEED_HEADER + sorted.length * SEED_ENTRY + body);
    const view = new DataView(out.buffer);
    for (let i = 0; i < SEED_MAGIC.length; i++)
    {
        out[i] = SEED_MAGIC.charCodeAt(i);
    }
    view.setUint32(8, SEED_FORMAT, true);
    view.setUint32(12, STORE_VERSION, true);
    view.setUint32(16, sorted.length, true);
    let at = SEED_HEADER + sorted.length * SEED_ENTRY;
    sorted.forEach(([name, bytes], i)=>{
        const [, high, low] = /** @type {RegExpExecArray} */ (RECORD_NAME.exec(name));
        const entry = SEED_HEADER + i * SEED_ENTRY;
        view.setUint32(entry, parseInt(high, 16));
        view.setUint32(entry + 4, parseInt(low, 16));
        view.setUint32(entry + 8, bytes.length, true);
        out.set(bytes, at);
        at += bytes.length;
    });
    return out;
}

/**
 * The records of a seed, as views into it; null for bytes that are not a seed
 * of this format and this store's layout version, or that end before their
 * records do.
 *
 * @param {Uint8Array} seed
 * @returns {[string, Uint8Array][] | null}
 */
export function unpackSeed(seed){
    if (seed.length < SEED_HEADER
        || String.fromCharCode(...seed.subarray(0, SEED_MAGIC.length)) !== SEED_MAGIC)
    {
        return null;
    }
    const view = new DataView(seed.buffer, seed.byteOffset, seed.byteLength);
    const count = view.getUint32(16, true);
    if (view.getUint32(8, true) !== SEED_FORMAT || view.getUint32(12, true) !== STORE_VERSION
        || SEED_HEADER + count * SEED_ENTRY > seed.length)
    {
        return null;
    }
    /** @type {[string, Uint8Array][]} */
    const records = [];
    let at = SEED_HEADER + count * SEED_ENTRY;
    for (let i = 0; i < count; i++)
    {
        const entry = SEED_HEADER + i * SEED_ENTRY;
        const length = view.getUint32(entry + 8, true);
        if (length === 0 || at + length > seed.length)
        {
            return null;
        }
        const name = view.getUint32(entry).toString(16).padStart(8, '0')
            + view.getUint32(entry + 4).toString(16).padStart(8, '0') + '.cork';
        records.push([name, seed.subarray(at, at + length)]);
        at += length;
    }
    return records;
}

/**
 * A record name for a key: FNV-1a beside a second lane of its own (an add
 * and a golden-ratio multiply), the pair kept as it is because the names are
 * on OPFS from earlier runs.
 *
 * @param {string} key
 */
export function fileNameOf(key){
    const a = fnv1aString(key);
    let b = 0x1000193;
    for (let i = 0; i < key.length; i++)
    {
        b = Math.imul(b + key.charCodeAt(i), 0x9e3779b1);
    }
    // At once: made of padded halves it was six strings for one.
    return String.fromCharCode(digitOf(a, 28), digitOf(a, 24), digitOf(a, 20), digitOf(a, 16),
        digitOf(a, 12), digitOf(a, 8), digitOf(a, 4), digitOf(a, 0),
        digitOf(b, 28), digitOf(b, 24), digitOf(b, 20), digitOf(b, 16),
        digitOf(b, 12), digitOf(b, 8), digitOf(b, 4), digitOf(b, 0)) + RECORD_END;
}

/** A hex digit of a word, as its character's code. @param {number} word @param {number} shift */
function digitOf(word, shift){
    const digit = word >>> shift & 15;
    return digit + (digit < 10 ? 48 : 87);
}

/**
 * A directory in memory, with the shape the store uses inside a worker (a
 * synchronous access handle on every file): for a host with no origin file
 * system, such as Node, where a run is captured into a seed or started from
 * one.
 *
 * @returns {{ getDirectoryHandle: Function, getFileHandle: Function,
 *     entries: () => AsyncGenerator<[string, any]>, removeEntry: Function }}
 */
export function createMemoryDirectory(){
    /** @type {Map<string, any>} */
    const children = new Map();
    const fileHandle = ()=>{
        let bytes = new Uint8Array(0);
        let size = 0;
        /** A synchronous handle holds the file alone, as the origin's does, until closed. */
        let locked = false;
        /** @param {number} wanted */
        const reserve = wanted=>{
            if (wanted > bytes.length)
            {
                // Doubled, as a run appends its records a few at a time.
                const grown = new Uint8Array(Math.max(wanted, bytes.length * 2));
                grown.set(bytes.subarray(0, size));
                bytes = grown;
            }
        };
        return {
            async getFile(){
                const copy = bytes.slice(0, size);
                return { size, arrayBuffer: async()=>copy.buffer };
            },
            async createSyncAccessHandle(){
                if (locked)
                {
                    throw new DOMException('the file is in use', 'NoModificationAllowedError');
                }
                locked = true;
                return {
                    getSize: ()=>size,
                    /** @param {Uint8Array} into @param {{ at: number }} where */
                    read(into, { at }){
                        const length = Math.max(0, Math.min(into.length, size - at));
                        into.set(bytes.subarray(at, at + length));
                        return length;
                    },
                    /** @param {Uint8Array} from @param {{ at: number }} where */
                    write(from, { at }){
                        reserve(at + from.length);
                        bytes.set(from, at);
                        size = Math.max(size, at + from.length);
                        return from.length;
                    },
                    /** @param {number} length */
                    truncate(length){
                        reserve(length);
                        bytes.fill(0, Math.min(length, size), bytes.length);
                        size = length;
                    },
                    flush(){},
                    close(){
                        locked = false;
                    },
                };
            },
        };
    };
    /**
     * @param {string} name @param {{ create?: boolean }} options
     * @param {() => any} make
     */
    const child = (name, options, make)=>{
        let found = children.get(name);
        if (found === undefined)
        {
            if (!options.create)
            {
                throw new DOMException(`${name} not found`, 'NotFoundError');
            }
            found = make();
            children.set(name, found);
        }
        return found;
    };
    return {
        /** @param {string} name @param {{ create?: boolean }} [options] */
        getDirectoryHandle: async(name, options = {})=>child(name, options, createMemoryDirectory),
        /** @param {string} name @param {{ create?: boolean }} [options] */
        getFileHandle: async(name, options = {})=>child(name, options, fileHandle),
        async* entries(){
            yield* children;
        },
        /** @param {string} name */
        removeEntry: async name=>{
            children.delete(name);
        },
    };
}

/**
 * Where a run keeps its translations: as its configuration says, and unsaid `'local'` - or
 * nowhere where the Rust alone translates, to which a region made again costs less than its record.
 *
 * @param {{ store?: any, emitRust?: unknown } | undefined} config  the translator's
 */
export const storeSpecOf = config=>(config?.store !== undefined ? config.store
    : config?.emitRust === 'alone' ? null : 'local');

/**
 * The run's translation store as asked for: `'local'`, the run's cache's
 * (`home`, none without one), holding the bundle's lock while it is open so a
 * page asking says the bundle is busy and does not clear it from under the run
 * (`storage-budget.js`); a store of the caller's as it is; none for anything
 * falsy.
 *
 * @param {any} spec @param {string} name  the bundle's
 * @param {RecordsHome | null | undefined} home  the run's cache
 * @param {() => Promise<import('../engine.js').RecordFrames | null>} framesOf  the engine's
 *     (`recordFramesOf`), asked for a store made here; none is made without them
 * @param {(detail: string) => void} [said]  told a record it had no room for
 * @returns {Promise<TranslationStore | null>}
 */
export async function resolveTranslationStore(spec, name, home, framesOf, said){
    if (!spec)
    {
        return null;
    }
    if (spec !== 'local')
    {
        return spec;
    }
    const frames = home ? await framesOf() : null;
    if (!home || !frames)
    {
        return null;
    }
    const store = createCacheTranslationStore(home, name, frames, said);
    const locks = /** @type {any} */ (globalThis).navigator?.locks;
    if (typeof locks?.request !== 'function')
    {
        return store;
    }
    /** Lets the lock go: the store's close. */
    let release = ()=>{};
    await new Promise((held, refused)=>{
        locks.request(`bottlify-cork:${name}`, { ifAvailable: true }, (/** @type {any} */ lock)=>{
            // Another tab running the bundle holds it: that one says it busy.
            if (!lock)
            {
                held(undefined);
                return undefined;
            }
            return new Promise(done=>{
                release = ()=>done(undefined);
                held(undefined);
            });
        }).catch((/** @type {any} */ e)=>refused(new Error(
            `translation store: the bundle's lock was refused (${e?.message ?? e})`)));
    });
    return { ...store, close: ()=>Promise.resolve(store.close()).finally(release) };
}

/**
 * Lets go of a bundle's translations in the origin's store: named for the
 * next keeper to let go of as it opens the store (`forgetLater`), as only a
 * keeper writes its index. Answers how many stores were named (1).
 *
 * @param {string} name  the bundle's
 * @param {any} [root]  the origin's file system by default
 */
export async function clearTranslations(name, root){
    const base = root ?? await /** @type {any} */ (globalThis).navigator?.storage?.getDirectory?.();
    if (!base)
    {
        throw new Error('no origin file system here');
    }
    await forgetLater(base, [recordsPrefixOf(name)]);
    return 1;
}
