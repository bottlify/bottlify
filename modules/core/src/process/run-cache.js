/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The run's cache: one Cellar keeper (`@bottlify/cellar`) on the thread that
 * holds the run's stores, and what each process reads it through.
 *
 * A process on this thread reads through the reader made here, its calls to
 * the keeper plain calls. A process in a worker of its own is handed the
 * keeper's one memory and its index's root (`join`) and makes a reader there;
 * its calls come across its link (`across`). Every thread reads a body where
 * the keeper put it: nothing is copied from one thread to another.
 *
 * Every owner of names - a graphics root, a process's scratches, the run's
 * own - is numbered here, wherever it runs: on this thread (`own`), in a
 * worker of this thread's (`serve`, a channel), in a process's worker or a
 * worker of that process's (`across`). Its going lets go of all it held; one
 * that goes without saying so goes with its process, or with the run.
 *
 * Its segments are one kind of the machine's account (`createRunAccount`),
 * the guest's memory every process of the run takes its own from, its own
 * records beside them another (`keeper`): a take there that does not fit has
 * the keeper let cold bodies go for it (`room`).
 *
 * Its disk is the origin's store (`bottlify-cache.v<n>` in the origin's
 * private file system, `store`), one for every run: a body each run may read
 * again (a bundle's blocks, a translation, `disk: 'kept'`) goes cold there and
 * is named in the index the keeper saves for the next run; one that is the
 * only copy for this run (texels the GPU was given, `disk: 'run'`) goes there
 * for room and is let go of by the next run's open; one that can be made
 * again is never written (`disk: 'never'`, the cache layer's default). Cellar
 * keeps the packs, the index and their compaction.
 *
 * One keeper manages the store at a time: another run holding it (a second
 * tab), the cache's disk is a folder in the run's own (`run-folder.js`),
 * gone with the run, and the run says that nothing it keeps is there for the
 * next.
 */

import { bufferNow } from '../system/buffer-now.js';
import { ChannelClosed, SPIN_MS, answerKeeper, bufferReaching, channelBytes, createChannel,
    createReader, keeperWords,
    linkCarrier, mayWait, openKeeper, openKeeperClient, openServer, serveWhileWaiting }
    from '@bottlify/cellar';
import { RUN_CACHE_BYTES } from '../layers/cache/account.js';
import { ownedSpace } from '../layers/cache/module.js';
import { createScratches } from '../layers/cache/scratch.js';
import { STORE_FOLDER, forgotten, isOtherStore } from '../layers/cache/store.js';
import { BLOCK_DIRECTORY } from '../layers/filesystem/internal/bundle/saved.js';
import { opfsDisk } from '../layers/filesystem/internal/opfs-disk.js';
import { heldBuffers, markGuest } from '../system/buffers.js';
import { givenPages } from './given-pages.js';

const MIB = 1024 * 1024;
/** A page of the run's memory, what a space's commit is counted in. */
const PAGE_BYTES = 65536;

/**
 * The shared memory the keeper adds and lets go of at a time, bodies shared
 * in it; a body over a quarter of it has a segment of its own.
 */
const SEGMENT_BYTES = 16 * MIB;

/**
 * The calls in place of a process's link, which are the run's cache's: a
 * request of the longest name a path makes, 1004 bytes of UTF-8 past its
 * words, and as many out at once as a process nests or sends unwaited.
 */
export const CACHE_CALLS = Object.freeze({ words: 256, slots: 8 });

/**
 * How often, at most, what the run kept is written out with an index naming
 * it (`persist`): a run killed loses what it kept since, which the next run
 * makes again.
 */
const SAVE_MS = 2000;

/**
 * Between two parts of a save or a sweep: the keeper's thread makes the program's frames too,
 * and a save whole held it for 31 to 63 ms with a level just loaded, a part for a tenth.
 */
const PART_GAP_MS = 4;

/**
 * Work done a part at a time, each at a turn of the host's loop of its own.
 *
 * @param {() => boolean} part  true while more is left
 */
function inParts(part){
    /** @type {any} */
    let next = null;
    const go = ()=>{
        next = null;
        if (part())
        {
            next = setTimeout(go, PART_GAP_MS);
            // A run's timer is not what keeps a host's process alive.
            next.unref?.();
        }
    };
    return {
        /** Begins, unless it is under way. */
        begin(){
            if (next === null)
            {
                go();
            }
        },
        underWay: ()=>next !== null,
        stop: ()=>clearTimeout(next),
    };
}

/** A body idle so long goes: hot is what was used in the last seconds, not the last minute (owner, 30.11). */
const IDLE_MS = 10_000;

/** The spaces counted as their bodies come and go: the keeper counts 30 prefixes at the most. */
const COUNTED_SPACES = 24;

/**
 * What the bundles' blocks hold in memory at most, those read last. A level's loading reads
 * faster than idle bodies go, and the memory it filled meanwhile (194 MiB of Doom 3's demo)
 * stays the tab's: a wasm memory's page touched is never given back.
 */
const BLOCKS_HOT = 32 * MIB;

/**
 * And what a process in another thread keeps of the files it read (`volume-link.js`), read again
 * across the link where it is wanted: copies of what the blocks hold, and bounded by nothing
 * they were 289 MiB of a level's loading.
 */
const VOLUME_HOT = 8 * MIB;

/** The spaces a run may bound: those that can be read again. */
const BOUNDED = [BLOCK_DIRECTORY, 'volume', 'texels', 'translations'];

/**
 * Cellar's bounds by prefix. A name none has would bound nothing, silently: an error.
 *
 * @param {Record<string, number>} [most]  bytes by the space's name
 */
function hotBounds(most = {}){
    for (const [space, bytes] of Object.entries(most))
    {
        if (!BOUNDED.includes(space) || !(bytes > 0))
        {
            throw new RangeError(`cache.hotMost: ${space}: ${bytes} - bytes past 0 of one of`
                + ` ${BOUNDED.join(', ')}`);
        }
    }
    return Object.fromEntries(Object.entries({ [BLOCK_DIRECTORY]: BLOCKS_HOT,
        volume: VOLUME_HOT, ...most }).map(([space, bytes])=>[`${space}/`, bytes]));
}

/**
 * How far past the placed bytes its spaces were last weighed at the peak grows before a sweep
 * weighs them again: weighing walks every record for each space, a millisecond each with
 * 20 000 bodies, and a cache that fills is at a new peak at every sweep. An eighth is some
 * 70 weighings from the first segment to a budget of 256 MiB, however slowly it fills, and
 * the spaces reported are never of less than eight ninths of the peak.
 */
const PEAK_SHARE = 1 / 8;

/** How often the keeper looks for idle bodies and empty segments. */
const SWEEP_MS = 1000;

/**
 * Free pages zeroed ahead at a time, a quarter of a millisecond, and after each sweep at the most:
 * 64 MiB, the 11 ms a VirtualAlloc of as many held a program.
 */
const ZEROED_PART = 32;
const ZEROED_MOST = 1024;

/**
 * The scratches of a process joined to the run's cache (`options.cache`: the
 * reader it reads through and the `own` that names its owners) rather than
 * opening one: held under names of its own, as the run's are (`scratch` of
 * `openRunCache`), so a presenter or a GL context there has real rooms.
 *
 * @param {{ reader: any, own: any }} joined
 */
export function joinedScratches(joined){
    if (!joined?.reader || typeof joined.own !== 'function')
    {
        throw new TypeError('joinedScratches: a joined cache carries its reader and its own');
    }
    const owned = ownedSpace(joined.reader, joined.own('scratch'));
    const rooms = createScratches(owned.space.hold);
    return {
        scratch: (/** @type {string} */ name)=>rooms.scratch(name),
        hold: (/** @type {string} */ name, /** @type {number} */ length,
            /** @type {boolean} */ whole = false, /** @type {number} */ least = length)=>
            rooms.hold(name, length, whole, least),
        /** Lets go of every room still held, then the names. */
        close(){
            rooms.releaseAll();
            return owned.close();
        },
    };
}

/**
 * @typedef {Object} PlacedPeak  the most placed in the keeper's segments at once
 * @property {number} placedBytes
 * @property {number} roundingBytes  what rounding to blocks cost then
 * @property {Record<string, { bodies: number, bytes: number, hotBytes: number,
 *     placedBytes: number }>} spaces  each space as it stood there or a little before
 * @property {number} weighedAt  the bytes placed as the spaces were weighed
 */

/**
 * The most placed in `keeper`'s segments at once, read at each sweep and each look (the
 * most its segments held, the keeper counts itself): what the budget is weighed against,
 * which the keeper's figures, as they stand at the end, do not say. A run's bodies go cold
 * as it goes on, so at its end the blocks it held are gone and their rounding with them.
 *
 * @param {Pick<import('@bottlify/cellar').Keeper, 'placedBytes' | 'roundingBytes'>} keeper
 * @param {() => PlacedPeak['spaces']} weigh  each space as it stands
 */
export function placedPeak(keeper, weigh){
    /** @type {PlacedPeak} */
    const peak = { placedBytes: 0, roundingBytes: 0, spaces: {}, weighedAt: 0 };
    /** @param {number} share  how far past where they were weighed the spaces are again */
    const keep = share=>{
        const placed = keeper.placedBytes();
        if (placed > peak.placedBytes)
        {
            peak.placedBytes = placed;
            peak.roundingBytes = keeper.roundingBytes();
        }
        // At the peak only: short of it, the spaces are not as they stood there.
        if (placed === peak.placedBytes && placed > peak.weighedAt * (1 + share))
        {
            peak.spaces = weigh();
            peak.weighedAt = placed;
        }
    };
    return {
        /** On the timer: two numbers of the keeper's, nothing made, the spaces weighed seldom. */
        sweep: ()=>keep(PEAK_SHARE),
        /** Asked for: at the peak now, the spaces are weighed at it exactly. */
        look: ()=>{
            keep(0);
            return peak;
        },
    };
}

/** @type {string[]} */
const NO_NAMES = [];

/**
 * @param {{ account?: import('@bottlify/cellar').AccountMemory, budget?: number,
 *     store?: any, forget?: string[],
 *     runFolder?: import('../layers/filesystem/internal/run-folder.js').RunFolder | null
 *         | (() => Promise<import('../layers/filesystem/internal/run-folder.js').RunFolder | null>),
 *     onTail?: (tail: import('../layers/cache/module.js').OwnerTail) => void,
 *     onLoss?: (detail: string) => void, onFull?: (reason: string) => void,
 *     sweepMs?: number, hotMost?: Record<string, number>, now?: () => number,
 *     watchLeft?: import('@bottlify/cellar').KeeperOptions['watchLeft'],
 *     memory?: import('@bottlify/cellar').KeeperOptions['memory'],
 *     pages?: import('@bottlify/cellar').Pages }} [opened]
 *     `account`: the machine's (`createRunAccount`), by default the keeper's own of
 *     the cache's segments at most `budget`;
 *     `store`: the directory the origin's store is made in (`originRoot`, a
 *     test's), the cache's disk where it opens;
 *     `forget`: the prefixes of the names it is to let go of as it opens;
 *     `runFolder`: where the cache's disk is made where the store is none or
 *     does not open, or what opens it then; neither, a cache in memory alone;
 *     `onTail`: an owner that went left bodies under its names past what it held;
 *     `onFull`: the store refused a body for room, said once: Cellar lets its
 *     least recently used packs go for what comes next;
 *     `onLoss`: the store did not open, or the disk in the run's folder did
 *     not, each said once;
 *     `sweepMs`: how often the keeper sweeps, `SWEEP_MS` by default; Infinity,
 *     never on a timer - what a run holds then follows its calls alone, as two
 *     runs compared call by call need: a sweep between two calls changes which
 *     body leaves for room next, both answers a cache may give;
 *     `hotMost`: a space's bytes in memory at most, by its name, the bundles' blocks'
 *     `BLOCKS_HOT` where it names none; where there is a disk to go to;
 *     `now`: the keeper's clock, for a test;
 *     `memory`: where everything the keeper holds lies - the guest's memory, its pages
 *     taken from the account the guest's frames are (Cellar's `pageArena`); a memory of
 *     the keeper's own where none is given;
 *     `pages`: that memory's account of pages, whose spaces of frames room that must be
 *     had (Cellar's urgent room) asks for the pages the memory refused the keeper - their
 *     coldest frames put out to this cache's disk
 */
export async function openRunCache(opened = {}){
    const { budget, store = null, forget = NO_NAMES, runFolder = null, onTail = ()=>{},
        onLoss = ()=>{}, onFull = ()=>{},
        sweepMs = SWEEP_MS, hotMost, now, memory, pages } = opened;
    const bounds = hotBounds(hotMost);
    /** Why the store last refused a body for room, once it has. @type {string | null} */
    let full = null;
    const onQuota = (/** @type {string} */ reason)=>{
        if (full === null)
        {
            full = reason;
            onFull(reason);
        }
    };
    const account = opened.account;
    /** @param {import('@bottlify/cellar').Disk | null} disk */
    const open = disk=>openKeeper({
        // A cache alone (a tool's, a test's) counts in an account of the keeper's own.
        ...account ? { account, controlKind: 'keeper' } : { budget: budget ?? RUN_CACHE_BYTES },
        segmentBytes: SEGMENT_BYTES, coldAfterMs: IDLE_MS, disk,
        // With no disk one gone for it would be fetched again.
        ...disk ? { hotMost: bounds } : {},
        ...now ? { now } : {},
        ...opened.watchLeft ? { watchLeft: opened.watchLeft } : {},
        ...memory ? { memory } : {},
        // The frames' commit comes first of the disk, the cache's bodies keep to the rest.
        ...pages ? { diskCharged: ()=>pages.committedNow() * PAGE_BYTES } : {},
    });
    let letGo = ()=>{};
    /** Why a folder was given and the cache has no disk in it; null where it has one, or none was given. */
    let diskLost = /** @type {string | null} */ (null);
    /** Why a store was given and the cache's disk is not in it; null where it is, or none was given. */
    let storeLost = /** @type {string | null} */ (null);
    /** @type {import('@bottlify/cellar').Keeper | null} */
    let keeper = null;
    if (store !== null)
    {
        keeper = await openStore(store, open, onQuota, onLoss, forget).catch((/** @type {any} */ error)=>{
            storeLost = String(error?.message ?? error);
            onLoss(`the origin's store did not open (${storeLost}): nothing this run keeps is`
                + ' there for the next, and it reads nothing an earlier run kept');
            return null;
        });
    }
    // The run's own folder is opened only where the store is not the disk.
    const folder = keeper !== null ? null
        : typeof runFolder === 'function' ? await runFolder() : runFolder;
    if (keeper !== null)
    {
        // A run that puts and saves at once has its first pack open.
        await keeper.ready();
    }
    else if (folder === null)
    {
        keeper = await open(null);
    }
    else
    {
        letGo = folder.use();
        const disk = await folder.folder.getDirectoryHandle('cache', { create: true })
            .then((/** @type {any} */ cache)=>opfsDisk(cache), (/** @type {any} */ error)=>{
                // The bodies that are the only copy for the run have nowhere
                // to go: those the budget has no room for are refused.
                diskLost = String(error?.message ?? error);
                onLoss(`the run's folder has no cache in it (${diskLost}): the bodies that are`
                    + ' the only copy for the run stay in memory, and those past its budget are'
                    + ' refused');
                letGo();
                letGo = ()=>{};
                return null;
            });
        keeper = await open(disk);
    }
    /**
     * The spaces names were reserved under, by what comes before a name's
     * first '/': a cache module's space, an owner's kind (`texels`). Each is
     * weighed on its own when the figures are asked for: which owner's
     * bodies the rounding to blocks costs.
     */
    const spaces = new Set();
    /** Each space with its '/', looked for first: a reserve under a known one makes nothing. @type {string[]} */
    const spaceHeads = [];
    /** Whether `name` lies under a space already known. @param {string} name */
    const knownSpace = name=>{
        for (let i = 0; i < spaceHeads.length; i++)
        {
            if (name.startsWith(spaceHeads[i]))
            {
                return true;
            }
        }
        return false;
    };
    /** @type {import('@bottlify/cellar').KeeperCalls['reserve']} */
    const reserve = (name, length, flags, place, owner = 0, writer = 0)=>{
        const slash = name.indexOf('/');
        if (slash > 0 && !knownSpace(name))
        {
            const head = name.slice(0, slash + 1);
            spaces.add(name.slice(0, slash));
            // Counted as its bodies come and go: the figures of a run look at no record for it.
            // Past the prefixes the keeper counts at once, a space is walked.
            spaceHeads.push(head) <= COUNTED_SPACES && keeper.countUnder(head);
        }
        return keeper.reserve(name, length, flags, place, owner, writer);
    };
    // Its one memory, which every segment is a range of, listed with the caches
    // whose bodies it holds, as named when the list is read; a memory it was given
    // (the guest's) is its maker's to list, under the one name it has.
    markGuest(keeper.shared.memory);
    const unlist = memory ? ()=>{} : heldBuffers({ layer: 'cellar', kind: 'cache',
        get purpose(){
            return `run cache (${[...spaces].sort().join(', ') || 'nothing reserved yet'})`;
        } }, ()=>[bufferNow(keeper.shared.memory)]);
    const reader = createReader({
        shared: keeper.shared,
        keeper: {
            // The keeper is this thread's: an urgent reserve does not wait for a pack it opens.
            ownThread: true,
            reserve,
            raise: (name, place)=>keeper.raise(name, place),
            raiseLater: name=>{
                keeper.raise(name);
            },
            drop: name=>{
                keeper.drop(name);
            },
            coolNow: name=>keeper.coolNow(name),
            release: prefix=>keeper.release(prefix),
        },
        pages,
    });
    /** @param {ReturnType<typeof serveChannel>} one */
    const answerOne = one=>{
        one.now();
    };
    /**
     * The channels a worker that writes calls the keeper through, served here.
     *
     * @type {Set<ReturnType<typeof serveChannel>>}
     */
    const served = new Set();
    /** What serving them costs this thread, for the figures. */
    const asked = createAsked();
    /** Whatever the channels have asked, answered now, none waited for. */
    const answerAsked = ()=>{
        served.forEach(answerOne);
    };
    // A wait of this thread's on another, which its event loop cannot reach,
    // answers them too: the thread waited for may be waiting on the keeper.
    const stop = serveWhileWaiting(answerAsked);
    /** Owners given names of their own, a number each, over every channel. */
    let owners = 0;
    /**
     * The owners whose names are out and whose release is not a channel's:
     * one on this thread (`own`), one in a process's worker, one whose
     * channel has not come yet. Each is let go of by its own release, else
     * with its process, else with the run.
     *
     * @type {Set<string>}
     */
    const ownersOut = new Set();
    /** Whether the run is going: an owner let go of with it leaves no tail. */
    let closing = false;
    /** @type {Promise<void> | undefined} */
    let draining;
    /** @param {string} name */
    const numbered = name=>`${name}/${++owners}/`;
    /** What owners that went left behind them, summed. */
    const tails = { owners: 0, bodies: 0, bytes: 0 };
    /** The keeper as a remote keeper's readers call it: each reserve weighed by space. */
    /**
     * Room in the machine's account for `bytes` more: the keeper's cold bodies.
     * One room for every take, here or across a link, so nothing the run could
     * let go is held while a take is refused.
     *
     * @param {number} bytes
     */
    const makeRoom = bytes=>keeper.makeRoom(bytes);
    // What another thread asks: `release` drops a prefix's bodies, whoever put them.
    const remote = { reserve, raise: keeper.raise, drop: keeper.drop, makeRoom,
        coolNow: keeper.coolNow,
        release: (/** @type {string} */ prefix)=>keeper.release(prefix) };
    /**
     * Where a space's cold frames go and come back from: the run's page file, on the keeper's
     * disk and within one bound with its bodies. None where the keeper's memory is not the
     * guest's, or it has no disk.
     *
     * @type {import('@bottlify/cellar').PageFile | null}
     */
    const pageFile = memory ? await keeper.openPageFile({ diskRoom: await originRoom() }) : null;
    /** @param {import('../layers/cache/module.js').OwnerTail} tail */
    const tailed = tail=>{
        tails.owners++;
        tails.bodies += tail.bodies;
        tails.bytes += tail.bytes;
        onTail(tail);
    };
    /**
     * An owner out goes: its names let go of, past the `held` it said, a
     * tail; null once it went before (a second release, its process gone).
     *
     * @param {string} prefix @param {number | null} held  null where it never said
     */
    const releaseOut = (prefix, held)=>(ownersOut.delete(prefix)
        ? releaseOwner(keeper, prefix, held, { onTail: tailed, quiet: closing }) : null);
    /**
     * Serves the channel of an owner numbered already, as `serve` does: its
     * names let go of by its release, or, where it never said so, when the
     * channel closes - a tail unless the run closed it, going.
     *
     * @param {Uint8Array} channel @param {string} prefix @param {string} slot
     */
    const serveOn = (channel, prefix, slot)=>{
        let out = true;
        /** @param {number | null} held */
        const release = held=>{
            if (!out)
            {
                return null;
            }
            out = false;
            return releaseOwner(keeper, prefix, held, { onTail: tailed, quiet: closing });
        };
        // What the thread on the channel reserves is its own, taken back once
        // the channel ends: nothing writes through a closed one.
        const server = openServer(channel);
        const writer = keeper.newWriter();
        const one = serveChannel(server, answerKeeper({ keeper: remote, writer,
            // A graphics worker brings back the program's frames it reads in place.
            // cold: once a channel
            ...memory ? { pages: keeper.shared.memory, pageFile } : {}, owners: {
            // One channel is one owner's, given no names past its own.
                own: ()=>null,
                release: (owned, held)=>(owned === prefix ? release(held) : null),
            } }), asked);
        served.add(one);
        // A channel whose owner closed it is not held to the run's end.
        one.ended.finally(()=>{
            served.delete(one);
            keeper.writerGone(writer);
            release(null);
            dropChannel(slot);
        });
    };
    /** @param {string} slot */
    const dropChannel = slot=>{
        reader.abandon(slot);
        keeper.release(slot);
    };
    /** @param {string} name */
    const serve = name=>{
        if (closing)
        {
            throw new Error('run cache: closed');
        }
        const prefix = numbered(name);
        // An owner releases its names through the channel itself. Its slots
        // stay pinned separately through the last answer and the client close.
        const slot = `channels/${owners}/`;
        const room = reader.hold(slot, channelBytes(), { urgent: true });
        if (!room)
        {
            throw new Error('run cache: no room for a channel');
        }
        try
        {
            const channel = createChannel({ memory: keeper.shared.memory, at: room.byteOffset });
            serveOn(channel, prefix, slot);
            return { channel, prefix };
        }
        catch (e){
            dropChannel(slot);
            throw e;
        }
    };
    /**
     * The run's own scratches (its presenter's), under names of its own,
     * made when first asked for and let go of with the run.
     *
     * @type {{ rooms: ReturnType<typeof createScratches>,
     *     owner: ReturnType<typeof ownedSpace> } | null}
     */
    let runRooms = null;
    /**
     * Names of the run's cache an owner on this thread holds alone, `name/<n>/`,
     * the number the run's over every owner (`ownedSpace`): let go of by its
     * release, its keeper calls this thread's.
     *
     * @param {string} name @returns {import('../layers/cache/module.js').Owned}
     */
    const own = name=>{
        const prefix = numbered(name);
        ownersOut.add(prefix);
        return { prefix, release: held=>releaseOut(prefix, held) };
    };
    const weighSpaces = ()=>Object.fromEntries([...spaces].sort()
        .map(space=>[space, keeper.under(`${space}/`)]));
    const peak = placedPeak(keeper, weighSpaces);
    const everGiven = pages ? givenPages(pages) : null;
    const look = ()=>{
        // Asked for: at the peak now, the spaces are weighed at it exactly.
        const most = peak.look();
        const figures = keeper.figures();
        return { ...figures, budget: figures.account.kinds.cache.ceiling,
            placedBytesPeak: most.placedBytes, roundingBytesPeak: most.roundingBytes,
            spacesPeak: most.spaces, spacesPeakAt: most.weighedAt, owners, ownerTails: { ...tails },
            // Owners' channels open, and what serving them took.
            served: served.size, asked: { lingered: { ...asked.lingered },
                byKind: Object.fromEntries(Object.entries(asked.byKind)
                    .map(([kind, one])=>[kind, { ...one }])) }, diskLost, storeLost,
            persistent, saves: { ...saves }, zeroedAhead,
            // Whose bodies lie where the program's frames belong, by its address, and what keeps
            // them there. cold: a report asks
            onHomes: keeper.onHomes().map(one=>({ ...one,
                at: one.at - (pages?.homesAt ?? 0) * 65536 })) };
    };
    /** Whether what the run keeps (`disk: 'kept'`) is the next run's: the store is the disk. */
    const persistent = storeLost === null && store !== null;
    /** The saves asked for and those the keeper said were not whole. */
    const saves = { made: 0, partial: 0 };
    /** Whether anything was kept since the save under way began: the next one's. */
    let keptSince = false;
    let savedAt = -Infinity;
    /** @param {boolean} whole  what the keeper answered */
    const saved = whole=>{
        saves.made++;
        saves.partial += whole ? 0 : 1;
        savedAt = performance.now();
        return whole;
    };
    /** Writes every hot body with no copy on the disk, and the index naming the kept ones. */
    const saving = inParts(()=>{
        const whole = keeper.savePart();
        if (whole === null)
        {
            return true;
        }
        saved(whole);
        if (keptSince)
        {
            keptSince = false;
            persist();
        }
        return false;
    });
    /** A save put off for the last one's sake, to come at its time. @type {any} */
    let later = null;
    let closed = false;
    /**
     * What was kept since the last save is written out with an index naming
     * it, every `SAVE_MS` at most: one kept sooner is saved when they are up,
     * so the last of a run is on the disk however the run ends.
     */
    const persist = ()=>{
        if (!persistent || closed || later !== null)
        {
            return;
        }
        if (saving.underWay())
        {
            keptSince = true;
            return;
        }
        const wait = savedAt + SAVE_MS - performance.now();
        if (wait > 0)
        {
            later = setTimeout(()=>{
                later = null;
                persist();
            }, wait);
            later.unref?.();
            return;
        }
        saving.begin();
    };
    const sweep = inParts(()=>keeper.sweepPart());
    let toZero = 0;
    let zeroedAhead = 0;
    /** The pages a program gave back zeroed here, so it waits for no zeros where it asks again. */
    // cold: made once a run.
    const zeroing = inParts(()=>{
        const done = pages?.zeroAhead(ZEROED_PART) ?? 0;
        toZero -= done;
        zeroedAhead += done;
        return done === ZEROED_PART && toZero > 0;
    });
    const sweeping = sweepMs === Infinity ? undefined : setInterval(()=>{
        // Read before the sweep lets idle bodies and empty segments go.
        peak.sweep();
        everGiven?.sweep();
        sweep.begin();
        toZero = ZEROED_MOST;
        pages && zeroing.begin();
    }, sweepMs);
    // A run's timer is not what keeps a host's process alive.
    /** @type {any} */ (sweeping)?.unref?.();

    return {
        reader,
        pageFile,

        /**
         * A process calls the keeper through its link. The run numbers
         * its owners and places each graphics channel in the shared cache.
         * A channel lives until its root goes, even past the process.
         */
        across(){
            /** Its owners out, by prefix. @type {Set<string>} */
            const mine = new Set();
            let ended = false;
            // What the process reserves and does not commit, taken back as it ends.
            const writer = keeper.newWriter();
            return {
                words: keeperWords(answerKeeper({ keeper: remote, writer,
                    // Its frames go out and come back by where they lie in the guest memory.
                    ...memory ? { pages: keeper.shared.memory, pageFile } : {}, owners: {
                        own: kind=>{
                            const { prefix } = own(kind);
                            mine.add(prefix);
                            return prefix;
                        },
                        release: (prefix, held)=>(mine.delete(prefix)
                            ? releaseOut(prefix, held) : null),
                    } })),
                handlers: {
                    cache: {
                        /** @param {string} name */
                        serve(name){
                            if (ended)
                            {
                                throw new Error('run cache: process ended');
                            }
                            const { prefix, channel } = serve(name);
                            return { prefix, at: channel.byteOffset, length: channel.byteLength };
                        },
                    },
                },
                end(){
                    ended = true;
                    keeper.writerGone(writer);
                    for (const prefix of mine)
                    {
                        releaseOut(prefix, null);
                    }
                    mine.clear();
                },
            };
        },

        own,

        /**
         * Whether a body kept (`disk: 'kept'`) is the next run's: the cache's
         * disk is the origin's store.
         */
        persistent,

        /** Whether a body has a disk to go cold to, the store or the run's folder. */
        disk: persistent || (folder !== null && diskLost === null),

        /**
         * Writes every hot body with no copy on the disk and saves the index
         * of the kept ones now: false where some stayed in memory alone.
         */
        save: ()=>saved(keeper.save()),

        persist,

        /**
         * Room in the machine's account for `bytes` more of another kind, cold
         * bodies let go for it (`Keeper.makeRoom`): an account's `room` on this
         * thread.
         *
         * @param {number} bytes
         */
        room: makeRoom,

        /** Why the store refused a body for room, once it has: the store is full. */
        full: ()=>full,

        /**
         * What the channels asked the keeper, answered now: a run's turns call it, so a
         * graphics worker that holds memory waits a turn of this thread, not its event loop.
         */
        answerAsked,

        /**
         * A scratch of the run's own (its presenter's), held under names of
         * the run's, made when first asked for and let go of with the run.
         *
         * @param {string} name @returns {import('../layers/cache/scratch.js').Scratch}
         */
        scratch(name){
            if (runRooms === null)
            {
                const owner = ownedSpace(reader, own('scratch'));
                runRooms = { owner, rooms: createScratches(owner.space.hold) };
            }
            return runRooms.rooms.scratch(name);
        },

        /** A thread joining: the memory and root it makes its reader over, all it needs. */
        join(){
            return { shared: keeper.shared, pageFile: pageFile !== null };
        },

        /**
         * A graphics worker's channel and the names it writes through it.
         * Its memory is part of the keeper's budget until the channel closes.
         */
        serve,

        /**
         * What is held under names that begin with `prefix`: an owner's, by
         * the prefix its space was given.
         *
         * @param {string} prefix
         */
        under: (/** @type {string} */ prefix)=>keeper.under(prefix),

        /** A body that must not leave for nowhere until it is needed no more, by its name. */
        need: (/** @type {string} */ name)=>keeper.need(name),
        needNoMore: (/** @type {string} */ name)=>keeper.needNoMore(name),

        /**
         * What the memory of each space's bodies is held for (Cellar's `inMemoryFor`): kept by
         * a reader, or last read within 10, 30, 60 s and longer. A walk of every body.
         */
        heldFor: ()=>keeper.inMemoryFor(),

        /**
         * The keeper's figures, with its budget and the most it held at once,
         * and by space (`spaces`): each one's bodies, their bytes, those in
         * memory and the blocks they take; and as the cache stood when it had
         * the most placed (`roundingBytesPeak`), its spaces weighed there or a little before
         * (`spacesPeak`, with `spacesPeakAt` bytes placed).
         */
        figures: ()=>({ ...look(), spaces: weighSpaces(),
            // What came back from the disk, each space's by how long before it was read: null
            // for a space past those counted.
            spacesBack: Object.fromEntries([...spaces].sort()
                .map(space=>[space, keeper.broughtBackUnder(`${space}/`)])),
            // What went to the disk, each space's, and of it what left it never read.
            spacesWritten: Object.fromEntries([...spaces].sort()
                .map(space=>[space, keeper.diskWritesUnder(`${space}/`)])),
            // Why the segments hold more than is placed in them, and the memory they lie in: it
            // never shrinks.
            freeInsideBytes: keeper.freeInsideBytes(), freeEndBytes: keeper.freeEndBytes(),
            holeBytes: keeper.holeBytes(), memoryBytes: keeper.shared.memory.buffer.byteLength,
            given: everGiven?.look() ?? null,
            // Who waits for pages at this moment, whose they are, what is pinned: in words.
            pagesStand: pages?.stands() ?? null,
            // What each owner whose names are out but not a channel's holds:
            // a process's in a worker of its own, by its prefix.
            ownersOut: Object.fromEntries([...ownersOut].sort()
                .map(prefix=>[prefix, keeper.under(prefix)])) }),

        close(){
            if (closing)
            {
                return draining;
            }
            closing = true;
            closed = true;
            clearTimeout(later);
            saving.stop();
            sweep.stop();
            zeroing.stop();
            runRooms?.rooms.releaseAll();
            runRooms?.owner.close();
            runRooms = null;
            for (const prefix of [...ownersOut])
            {
                releaseOut(prefix, null);
            }
            stop();
            clearInterval(sweeping);
            const finish = ()=>{
                unlist();
                if (!keeper.close() && persistent)
                {
                    const lost = keeper.figures().lostAtClose;
                    onLoss(`the run's cache did not save whole as it closed: `
                        + `${lost} bodies lost, the next run makes them again`);
                }
                letGo();
            };
            if (served.size === 0)
            {
                return finish();
            }
            // Let the serving waits leave the shared words before the keeper
            // returns their memory to the run.
            const ends = [];
            for (const one of served)
            {
                one.close();
                ends.push(one.ended);
            }
            draining = Promise.all(ends).then(finish);
            return draining;
        },
    };
}

/** @typedef {Awaited<ReturnType<typeof openRunCache>>} RunCache */

/**
 * Requests this close together are a burst, as a level loads: looked for one after another. A
 * worker's in play come alone, 243 a second of Doom 3's, and a look after each, asleep for some
 * of it, held the program 4 ms a second and 5.6 at once.
 */
const BURST_MS = 2;

/** What a worker asks the keeper, by the first word of its request (Cellar's `remote.js`). */
const ASKS = ['', 'reserve', 'raise', 'drop', 'own', 'release', 'room', 'evict', 'restore', 'cool',
    'dropUnder', 'claim', 'pageOut', 'pageIn', 'pageDrop'];

/** @typedef {{ count: number, ms: number, msPeak: number }} Timed */
/** @returns {Timed} */
const timed = ()=>({ count: 0, ms: 0, msPeak: 0 });
/** @param {Timed} one @param {number} since */
const took = (one, since)=>{
    const ms = performance.now() - since;
    one.count++;
    one.ms += ms;
    one.msPeak = Math.max(one.msPeak, ms);
};

/**
 * What serving the workers costs this thread: each kind of request, its answers' number, sum
 * and longest; and the looks for a next request after an answer: those that found none
 * (`lingered`), and how many found one (`paid`).
 */
const createAsked = ()=>({ byKind: /** @type {Record<string, Timed>} */ ({}),
    lingered: { ...timed(), paid: 0 } });

/**
 * Serves a worker's channel to the keeper on this thread: on its event loop,
 * as Cellar's `serveKeeperChannel` does, and in place, every request waiting
 * answered at once (`now`), inside a wait of this thread's that the event
 * loop cannot reach. `ended` once either side closed it, every request sent
 * before the close answered.
 *
 * @param {ReturnType<typeof openServer>} server
 * @param {Parameters<typeof keeperWords>[0]} answer
 * @param {ReturnType<typeof createAsked>} asked  counted into
 * @returns {{ close: () => void, ended: Promise<void>, now: () => void }}
 */
function serveChannel(server, answer, asked){
    const canBlock = mayWait();
    const words = keeperWords(answer);
    /** Where the answer is written: room as Cellar's own serving has. */
    const out = new Int32Array(1024);
    /** The answers' views, by length. @type {Uint8Array[]} */
    const answers = [];
    /** Each request slot's words, made once. @type {WeakMap<Uint8Array, Int32Array>} */
    const slots = new WeakMap();
    /** @param {Uint8Array} request */
    const handle = request=>{
        let lying = slots.get(request);
        if (lying === undefined)
        {
            // Whole words, the last one's padding read with it: a request off
            // a word's boundary is a copy that is.
            const count = Math.ceil(request.byteLength / 4);
            if (request.byteOffset % 4 === 0
                && request.byteOffset + count * 4 <= request.buffer.byteLength)
            {
                lying = new Int32Array(request.buffer, request.byteOffset, count);
                slots.set(request, lying);
            }
            else
            {
                lying = new Int32Array(count);
                new Uint8Array(lying.buffer).set(request);
            }
        }
        const since = performance.now();
        burst = since - answeredAt < BURST_MS;
        answeredAt = since;
        const kind = ASKS[lying[0]] ?? 'unknown';
        const length = /** @type {number} */ (words(lying, out, request.byteLength));
        took(asked.byKind[kind] ??= timed(), since);
        return answers[length] ??= new Uint8Array(out.buffer, 0, length);
    };
    /** When the last request came, and whether it came within `BURST_MS` of the one before. */
    let answeredAt = -Infinity;
    let burst = false;
    /** Whether a next request of a burst came within `SPIN_MS`: looked for, never slept for. */
    const nextAsked = ()=>{
        if (!canBlock || !burst)
        {
            return false;
        }
        const since = performance.now();
        for (let looks = 1; server.waiting() === 0; looks++)
        {
            // The clock seldom: each reading of it is a number made.
            if (looks % 256 === 0 && (performance.now() - since >= SPIN_MS || server.closed()))
            {
                took(asked.lingered, since);
                return false;
            }
        }
        asked.lingered.paid++;
        return true;
    };
    const ended = (async()=>{
        while (!server.closed())
        {
            try
            {
                await server.serveAsync(handle);
                // One that asks again and again, as a level loads, is looked for: a turn of
                // this thread's for each of them is a hundred times the look. Not after one
                // that came alone: this is the program's thread, and it never sleeps here.
                while (nextAsked())
                {
                    server.serve(handle);
                }
            }
            catch (e){
                if (!(e instanceof ChannelClosed))
                {
                    throw e;
                }
            }
        }
        if (server.waiting() > 0)
        {
            server.serve(handle);
        }
        await server.clientFinished();
        // Its memory is let go of next: closed by the client alone, this end writes there no more.
        server.close();
    })();
    return {
        close: server.close,
        ended,
        now(){
            try
            {
                // Asked at every turn, and seldom with anything to serve.
                if (!server.closed() && server.waiting() > 0)
                {
                    server.serve(handle);
                }
            }
            catch (e){
                if (!(e instanceof ChannelClosed))
                {
                    throw e;
                }
            }
        },
    };
}

/** What the origin's disk has room for now; Infinity where the browser does not say. */
async function originRoom(){
    const { quota = Infinity, usage = 0 } = await Promise.resolve(
        globalThis.navigator?.storage?.estimate?.()).catch(()=>null) ?? {};
    return Math.max(0, quota - usage);
}

/**
 * Opens the keeper on the origin's store, `STORE_FOLDER` under `root`, the
 * folders of the store's other versions taken away first, but for one another run holds.
 *
 * @param {any} root
 * @param {(disk: import('@bottlify/cellar').Disk | null) => Promise<import('@bottlify/cellar').Keeper>} open
 * @param {(reason: string) => void} onQuota  a write the origin refused for room
 * @param {(detail: string) => void} onLoss
 * @param {string[]} forget  prefixes the run opening it lets go of
 */
async function openStore(root, open, onQuota, onLoss, forget){
    if (typeof root?.getDirectoryHandle !== 'function')
    {
        throw new TypeError('the store is not a directory');
    }
    if (typeof root.entries === 'function')
    {
        /** @type {string[]} */
        const others = [];
        for await (const [name] of root.entries())
        {
            if (isOtherStore(name))
            {
                others.push(name);
            }
        }
        for (const name of others)
        {
            // Files another run of that version holds open refuse the removal:
            // the folder stays until a later open, and its bytes are said.
            await root.removeEntry(name, { recursive: true }).catch((/** @type {any} */ error)=>
                onLoss(`the store's folder ${name}, of another version, stays on the origin's`
                    + ` disk: its removal was refused (${error?.message ?? error})`));
        }
    }
    const folder = await root.getDirectoryHandle(STORE_FOLDER, { create: true });
    const keeper = await open(opfsDisk(folder, { onQuota }));
    // What a page cleared while no run held the store (`forgetLater`) goes
    // now, and the file naming it once an index without it is saved.
    const left = await forgotten(folder);
    const going = [...left.prefixes, ...forget.filter(prefix=>keeper.under(prefix).bodies > 0)];
    if (going.length > 0)
    {
        for (const prefix of going)
        {
            keeper.release(prefix);
        }
        await keeper.ready();
        if (!keeper.save())
        {
            throw new Error(`the store's index did not save once ${going.join(', ')}`
                + ' were let go of');
        }
        if (left.prefixes.length > 0)
        {
            await left.taken();
        }
    }
    return keeper;
}

/**
 * Lets go of every name of one owner's in the keeper (Cellar's `release`,
 * which takes back the memory it held as well): past the `held` it said it
 * had, a tail (`onTail`); `held` null where it went without saying, a tail
 * unless `quiet` - the run going, every owner with it.
 *
 * @param {{ release: (prefix: string)
 *     => { bodies: number, bytes: number, waiting: number } }} keeper
 * @param {string} prefix @param {number | null} held
 * @param {{ onTail: (tail: import('../layers/cache/module.js').OwnerTail) => void, quiet: boolean }} options
 */
function releaseOwner(keeper, prefix, held, { onTail, quiet }){
    const left = keeper.release(prefix);
    const owed = held ?? 0;
    if (left.bodies > owed && !(held === null && quiet))
    {
        onTail({ prefix, bodies: left.bodies - owed, bytes: left.bytes, held: owed,
            why: held === null ? 'unreleased' : 'unknown' });
    }
    return left;
}

/**
 * The run's cache as a process in a worker of its own reads it: a reader over
 * what `join` handed it, and the names of its owners, numbered by the keeper,
 * its calls to the keeper Cellar's remote keeper across its link
 * (`RunCache.across`), answered by the run's thread inside any wait of its
 * own on the process. `own` names an owner that reads and writes through the
 * process's reader (`ownedSpace`: an in-thread root, the process's
 * scratches), let go of by a call it waits on, so its going is counted
 * before its process is; `serve` one in a worker of the process's (a
 * graphics root, `channelSpace`). Only the channel's place crosses the link.
 *
 * @param {{ shared: import('@bottlify/cellar').SharedIndex, pageFile?: boolean }} joined
 * @param {import('@bottlify/cellar').Link} link
 * @param {import('@bottlify/cellar').Pages} [pages]  the run's account, whose programs' frames are
 *     asked for room that must be had
 */
export function remoteCache(joined, link, pages){
    const client = openKeeperClient(linkCarrier(link));
    /** @param {string} name */
    const prefixOf = name=>{
        const prefix = client.own(name);
        if (prefix === null)
        {
            throw new Error(`run cache: the run gave no names for ${name}`);
        }
        return prefix;
    };
    return {
        reader: createReader({ shared: joined.shared, keeper: client.keeper, pages }),
        /** Room in the run's account, made by its keeper across the link. */
        room: client.room,
        /**
         * The run's page file across the link, the one its own thread puts frames out to. None
         * where the run has none: frames think a file that takes nothing is a full one.
         */
        pageFile: joined.pageFile ? client.pageFile : null,
        /** @type {import('../layers/cache/module.js').Own} */
        own: name=>{
            const prefix = prefixOf(name);
            return { prefix, release: held=>client.release(prefix, held) };
        },
        /** @type {import('../layers/cache/module.js').Serve} */
        serve: name=>{
            const { prefix, at, length } = link.ask('cache', 'serve', [name]);
            const buffer = bufferReaching(joined.shared.memory, at + length);
            const channel = new Uint8Array(buffer, at, length);
            return { channel, prefix };
        },
    };
}
