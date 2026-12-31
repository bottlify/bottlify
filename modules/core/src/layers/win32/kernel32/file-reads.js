/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How a program reads its files, for a report: ReadFile's calls by size and time, those a window
 * of the file in the guest's memory would have answered, and of each read the first thing that
 * would have sent it to the host. A window begins where a read missed it, one for each open, and
 * a WriteFile of the file ends it. Two figures are bounds: a writer is seen of this process alone,
 * and a buffer counts as looked at for its 64 KB till a VirtualProtect or a VirtualFree is asked.
 */

const SIZES = Object.freeze([4, 16, 64, 256, 1024, 4096, 16384, 65536, Infinity]);
const NAMES = Object.freeze(['to 4 B', 'to 16 B', 'to 64 B', 'to 256 B', 'to 1 KB', 'to 4 KB',
    'to 16 KB', 'to 64 KB', 'over 64 KB']);
const WINDOWS = Object.freeze([4096, 16384, 65536]);
/** Files told of one by one: those past it are told together. */
const FILES = 512;
const FILES_SAID = 6;
/** The window the kinds of opens are told by. */
const TOLD_BY = WINDOWS.indexOf(16384);
/** How a file is open, by who may write it meanwhile. */
const KINDS = Object.freeze(['read alone', 'read, writers let in', 'written too', 'overlapped']);
/** The files read last, and how many of them back a read's own was. */
const TURNS = 32;
const BACK = Object.freeze([0, 3, 7, 15, TURNS - 1, Infinity]);
const BACK_NAMES = Object.freeze(['the same', 'one of 4', 'one of 8', 'one of 16',
    `one of ${TURNS}`, 'further back']);
/** Why a read would be the host's with the guest's window of `TOLD_BY`, the first that holds. */
const WHY = Object.freeze(['how it is open', 'a writer', 'past the end', 'outside the window']);
/** FILE_NO_INTERMEDIATE_BUFFERING, of a handle's mode. */
const UNBUFFERED = 0x8;
/** Bytes from one place to the next that count as the same. */
const PLACE_SHIFT = 16;

/** @typedef {{ path: string, reads: number, bytes: number }} Told */
/** @typedef {{ path: string, node: Node, write?: boolean, overlapped?: boolean,
 *     mode?: number, terms?: { shareWrite?: boolean } }} File */

/** @param {File} file */
const kindOf = file=>(file.overlapped ? 3 : file.write ? 2
    : file.terms?.shareWrite === false ? 0 : 1);

/** A volume's record of an open file. @typedef {{ key?: string, path?: string }} Node */
/** What every open of a file has the same: its one spelling. @param {Node} node */
const keyOf = node=>node.key ?? node.path ?? '';

/** @param {{ onStack: (address: number) => boolean }} host  the calling thread's */
export function createFileReads({ onStack }){
    const count = new Float64Array(SIZES.length);
    const time = new Float64Array(SIZES.length);
    const held = new Float64Array(WINDOWS.length);
    const saved = new Float64Array(WINDOWS.length);
    const filled = new Float64Array(WINDOWS.length);
    const sums = { follows: 0, placed: 0, waited: 0, stack: 0, place: 0 };
    const kinds = new Float64Array(KINDS.length);
    const kindsHeld = new Float64Array(KINDS.length);
    const back = new Float64Array(BACK.length);
    const why = new Float64Array(WHY.length);
    const answered = { all: 0, looked: 0 };
    const asks = { protect: 0, free: 0 };
    const began = performance.now();
    /** How many opens may write each file now. @type {Map<string, number>} */
    const writers = new Map();
    /** How often each was written. @type {Map<string, number>} */
    const writes = new Map();
    /** @type {Map<string, Told>} */
    const files = new Map();
    const others = { path: 'others', reads: 0, bytes: 0 };
    /** cold: once for each file. @param {string} path */
    const toldOf = path=>{
        let told = files.get(path);
        if (told === undefined && files.size < FILES)
        {
            told = { path, reads: 0, bytes: 0 }; // cold: once for each file
            files.set(path, told);
        }
        return told ?? others;
    };
    /** Where each record's windows begin. */
    const from = new Float64Array(TURNS * WINDOWS.length);
    /** The opens read last, the last first, in records made once: one further back is new. */
    const turns = Array.from({ length: TURNS }, (_, k)=>({ first: k * WINDOWS.length, // cold: once
        file: /** @type {File | null} */ (null), told: others, next: -1, writes: 0, kind: 0,
        place: -1, looked: -1, epoch: -1 }));
    /** @typedef {typeof turns[number]} Open */
    /** @param {Open} open @param {File} file */
    const begin = (open, file)=>{
        open.file = file;
        open.told = toldOf(file.path);
        open.next = open.place = open.looked = open.epoch = -1;
        open.writes = 0;
        open.kind = kindOf(file);
        from.fill(-1, open.first, open.first + WINDOWS.length);
    };
    /** An open's record, put first. @param {File} file */
    const openOf = file=>{
        let at = 0;
        while (at < TURNS && turns[at].file !== file)
        {
            at++;
        }
        let far = 0;
        while (far < BACK.length - 1 && at > BACK[far])
        {
            far++;
        }
        back[far]++;
        const isNew = at === TURNS;
        at = isNew ? TURNS - 1 : at;
        const open = turns[at];
        for (; at > 0; at--)
        {
            turns[at] = turns[at - 1];
        }
        turns[0] = open;
        isNew && begin(open, file);
        return open;
    };
    /** @param {File} file @param {Open} open @param {boolean} placed @param {boolean} short */
    const sentBy = (file, open, placed, short)=>(placed || open.kind > 1
        || ((file.mode ?? 0) & UNBUFFERED) !== 0 ? 0
        : (writers.get(keyOf(file.node)) ?? 0) > 0 ? 1 : short ? 2 : 3);
    /** cold: a report's. @param {number} reads  in all @returns {Record<string, string>} */
    const said = reads=>({
        sizes: NAMES.map((name, k)=>({ name, k })) // cold: a report's
            .filter(({ k })=>count[k] > 0) // cold: a report's
            // cold: a report's
            .map(({ name, k })=>`${name} ${count[k]} in ${time[k].toFixed(0)} ms`)
            .join('; '),
        // cold: a report's
        windows: WINDOWS.map((bytes, k)=>`${bytes / 1024} KB answers ${held[k]} of ${
            reads}, ${saved[k].toFixed(0)} ms, filled ${filled[k]} times`).join('; '),
        calls: `${sums.follows} go on where the last ended; ${sums.placed} by an`
            + ` OVERLAPPED; ${sums.waited} waited for their bytes`,
        opens: KINDS.map((name, k)=>({ name, k })) // cold: a report's
            .filter(({ k })=>kinds[k] > 0) // cold: a report's
            // cold: a report's
            .map(({ name, k })=>`${name} ${kinds[k]}, ${kindsHeld[k]} answered by ${
                WINDOWS[TOLD_BY] / 1024} KB`).join('; '),
        // cold: a report's
        guest: `with 16 KB the guest answers ${answered.all} of ${reads}, ${
            answered.looked} of them into a buffer looked at before; to the host: ${
            // cold: a report's
            WHY.map((name, k)=>`${name} ${why[k]}`).join(', ')}`,
        protection: `VirtualProtect ${asks.protect}, VirtualFree ${asks.free} in ${
            ((performance.now() - began) / 1000).toFixed(0)} s`,
        buffers: `${sums.stack} on the caller's stack; ${sums.place} within 64 KB of the`
            + ' last of the same open',
        // cold: a report's
        turns: BACK_NAMES.map((name, k)=>`${name} ${back[k]}`).join('; '),
        files: [...files.values(), others] // cold: a report's
            .filter(({ reads: own })=>own > 0) // cold: a report's
            .sort((a, b)=>b.reads - a.reads).slice(0, FILES_SAID) // cold: a report's
            // cold: a report's
            .map(({ path, reads: own, bytes })=>`${path} ${own} of ${
                (bytes / own).toFixed(0)} B`).join('; '),
    });
    return {
        /**
         * One ReadFile of a file. @param {File} file  what the handle is of @param {number} at
         * @param {number} asked @param {number} to  where @param {number} ms  on this thread
         * @param {boolean} placed  by an OVERLAPPED
         * @param {number} got  how many bytes, -1 while they are waited for
         */
        read(file, at, asked, to, ms, placed, got){
            let size = 0;
            while (asked > SIZES[size])
            {
                size++;
            }
            count[size]++;
            time[size] += ms;
            const open = openOf(file);
            open.told.reads++;
            open.told.bytes += asked;
            sums.waited += got < 0 ? 1 : 0;
            kinds[open.kind]++;
            const place = Math.floor(to / 2 ** PLACE_SHIFT);
            sums.stack += onStack(to) ? 1 : 0;
            sums.place += place === open.place ? 1 : 0;
            open.place = place;
            const sent = sentBy(file, open, placed, got >= 0 && got < asked);
            if (placed)
            {
                sums.placed++;
                why[sent]++;
                return;
            }
            let within = false;
            sums.follows += at === open.next ? 1 : 0;
            open.next = at + asked;
            const written = writes.get(keyOf(file.node)) ?? 0;
            if (written !== open.writes)
            {
                open.writes = written;
                from.fill(-1, open.first, open.first + WINDOWS.length);
            }
            for (let k = 0; k < WINDOWS.length; k++)
            {
                const begins = from[open.first + k];
                if (asked > WINDOWS[k])
                {
                    continue;
                }
                if (begins >= 0 && at >= begins && at + asked <= begins + WINDOWS[k])
                {
                    held[k]++;
                    saved[k] += ms;
                    kindsHeld[open.kind] += k === TOLD_BY ? 1 : 0;
                    within ||= k === TOLD_BY;
                }
                else
                {
                    from[open.first + k] = at;
                    filled[k]++;
                }
            }
            const epoch = asks.protect + asks.free;
            const looked = open.looked === place && open.epoch === epoch;
            open.looked = place;
            open.epoch = epoch;
            if (sent < WHY.length - 1 || !within)
            {
                why[sent]++;
                return;
            }
            answered.all++;
            answered.looked += looked ? 1 : 0;
        },
        /** An open that may write its file, or the end of one. @param {Node} node
         * @param {1 | -1} by */
        writer(node, by){
            const key = keyOf(node);
            writers.set(key, Math.max(0, (writers.get(key) ?? 0) + by));
        },
        /** An open's end: nothing of it is held. @param {object} file */
        closed(file){
            for (const open of turns)
            {
                open.file = open.file === file ? null : open.file;
            }
        },
        /** A call that may take a page's writing away. @param {'protect' | 'free'} what */
        reprotected(what){
            asks[what]++;
        },
        /** A write of a file. @param {Node} node */
        wrote(node){
            const key = keyOf(node);
            writes.set(key, (writes.get(key) ?? 0) + 1);
        },
        /** Lines, as a report keeps few fields of a record. @returns {Record<string, string>} */
        diagnostics(){
            const reads = count.reduce(added, 0);
            return reads === 0 ? {} : said(reads);
        },
    };
}

/** @param {number} sum @param {number} one */
const added = (sum, one)=>sum + one;
