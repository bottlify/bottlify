/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the graphics worker was sent, written down to be played again in node
 * (`tools/read/graphics-replay.mjs`): every root as it was made and every batch of
 * calls in the order it came. A batch says only where the guest memory a call
 * reads lies; that memory is kept beside it where it is asked for (`memory`,
 * `capture-memory.js`), and a replay reads zeros without it.
 *
 * It begins with the worker, since a frame names objects made at any time
 * before it, and ends a number of presents after it is told to (`mark`):
 * the frames to measure and everything they need.
 *
 * A capture is records, each a kind (one byte), the root it belongs to and the
 * length of what follows (four bytes each, little-endian), then that many bytes.
 * JSON for `OPEN`, `ROOT` and `MARK`; for `CALLS`, the number of presents in the
 * batch (four bytes) and the batch; for `RANGE`, bytes the calls read, the first
 * range number 1 and so on; for `MEMORY`, after the root's batch it is of, how many
 * calls were played and what they read (`READ_NUMBERS`), eight bytes a number.
 *
 * It goes out as it is made (`out`), a piece at a time, so the worker holds one piece.
 */

import { OP, WAIT, createReader } from './wire.js';
import { READ_NUMBERS, createRanges, createReads, readsKept } from './capture-memory.js';
import { utf8 } from '../../../system/text.js';

export const CAPTURE = Object.freeze({ OPEN: 1, ROOT: 2, CALLS: 3, CLOSE: 4, MARK: 5, RANGE: 6,
    MEMORY: 7 });

/** The format an `OPEN` record names: 2 says the device and what is kept, 1 said neither. */
const FORMAT = 2;

/** The record header's size: kind, root and length. */
const HEAD = 9;

/** How much is written down before it goes out. */
const PIECE = 4 << 20;

/** How much a capture may be before compression, unless told otherwise: a replay in node
 * holds the ranges it keeps. */
const LIMIT = 4 * 2 ** 30;

/** @param {unknown} value @returns {Uint8Array} */
const jsonBytes = value=>utf8.encode(JSON.stringify(value ?? null,
    (_, one)=>(typeof one === 'function' || typeof one === 'bigint' ? undefined : one)));

/**
 * A root's options as a replay makes it: without its link to the run's cache, which is the
 * run's own while it lives, and which a replay has no other end of.
 * @param {any} made
 */
const withoutLink = made=>{
    if (made?.options?.cacheLink === undefined)
    {
        return made;
    }
    const options = { ...made.options };
    delete options.cacheLink;
    return { ...made, options };
};

/**
 * @typedef {Object} CapturedRoot
 * @property {ReturnType<typeof createReader>} reader  its own reading of its batches: a
 *     reader keeps the strings and shapes of every batch before, as the played root's does
 * @property {ReturnType<typeof createReads> | null} reads  what the calls of its last batch
 *     read of the program's memory, until the next batch comes
 * @property {number} calls  how many calls that batch holds; below zero, none is open
 */

/**
 * @param {Object} options
 * @param {(piece: Uint8Array) => void} options.out  takes the next piece of the capture and
 *     is done with it when it returns; what it throws ends the capture (`fail`)
 * @param {boolean} [options.memory]  the guest memory the calls read is kept too
 * @param {number} [options.limit]  the most bytes it may be, before compression: it stops
 *     there and says so
 * @param {string} [options.commit]  of the engine captured, for whoever opens it
 */
export function createCapture({ out, memory = false, limit = LIMIT, commit = 'not recorded' }){
    const piece = new Uint8Array(PIECE);
    let filled = 0;
    /** @type {Map<number, CapturedRoot>} */
    const roots = new Map();
    let made = 0;
    /** Presents still to be kept once marked; below zero, not marked yet. */
    let left = -1;
    let stopped = false;
    /** Why it stopped before its end, when something could not be written down. */
    let failed = '';
    let finished = false;
    const counts = { batches: 0, presents: 0, sent: 0, kept: 0, ranges: 0, rangeBytes: 0 };

    const send = ()=>{
        if (filled > 0)
        {
            const length = filled;
            filled = 0;
            out(piece.subarray(0, length));
        }
    };
    /** @param {Uint8Array} bytes */
    const write = bytes=>{
        for (let at = 0; at < bytes.length;)
        {
            const take = Math.min(PIECE - filled, bytes.length - at);
            piece.set(bytes.subarray(at, at + take), filled);
            filled += take;
            at += take;
            if (filled === PIECE)
            {
                send();
            }
        }
    };
    /**
     * A record, whole or not at all: at the limit the capture ends before it.
     *
     * @param {number} kind @param {number} root @param {Uint8Array[]} parts
     */
    const put = (kind, root, parts)=>{
        const length = parts.reduce((sum, part)=>sum + part.byteLength, 0);
        if (counts.kept + HEAD + length > limit)
        {
            throw new Error(`the limit of ${limit} bytes is reached`);
        }
        const head = new Uint8Array(HEAD);
        const view = new DataView(head.buffer);
        view.setUint8(0, kind);
        view.setUint32(1, root, true);
        view.setUint32(5, length, true);
        write(head);
        parts.forEach(write);
        counts.kept += HEAD + length;
    };
    /** @param {unknown} error */
    const fail = error=>{
        stopped = true;
        failed ||= String(/** @type {any} */ (error)?.message ?? error);
    };
    /**
     * Written down, or the capture ends and says why (`failed`): what is written down never
     * stands in the way of what is played.
     *
     * @param {() => void} what
     */
    const attempt = what=>{
        try
        {
            what();
        }
        catch (e){
            fail(e);
        }
    };
    const ranges = createRanges(bytes=>{
        put(CAPTURE.RANGE, 0, [bytes]);
        counts.ranges++;
        counts.rangeBytes += bytes.length;
    });
    /**
     * What the root's last batch read, written once the batch is played: by the next one, or
     * by the end. One not played whole goes without, and a replay ends before it.
     *
     * @param {number} id @param {CapturedRoot} root
     */
    const settle = (id, root)=>{
        const { reads, calls } = root;
        if (reads && !failed && calls >= 0 && reads.played() >= calls)
        {
            attempt(()=>put(CAPTURE.MEMORY, id, reads.record()));
        }
        root.calls = -1;
    };

    return {
        /**
         * @param {string} frames  what the worker was opened to do with frames
         * @param {{ features?: Iterable<string>, limits?: Record<string, number> }} [device]
         */
        open(frames, device = {}){
            /** @type {Record<string, number>} */
            const limits = {};
            // Getters of the interface, which JSON does not list.
            for (const name in device.limits)
            {
                limits[name] = device.limits[name];
            }
            attempt(()=>put(CAPTURE.OPEN, 0, [jsonBytes({ format: FORMAT, frames, commit, memory,
                features: [...device.features ?? []], limits })]));
        },

        /**
         * A root as it was made: with `lending`, that it reads the program's memory where
         * it lies (`lending.js`), of which there were `memory` bytes.
         *
         * @param {{ api: string, options: any, source?: number, lending: boolean,
         *     memory: number }} as
         * @returns {number}  the root's number in the capture
         */
        root(as){
            const id = ++made;
            roots.set(id, { reader: createReader({ ref: number=>number, service: ()=>null }),
                reads: memory ? createReads(ranges, fail) : null, calls: -1 });
            if (!stopped)
            {
                attempt(()=>put(CAPTURE.ROOT, id, [jsonBytes(withoutLink(as))]));
            }
            return id;
        },

        /**
         * The program's memory as root `id`'s device is to read it: `inPlace` (`in-place.js`)
         * with what it reads written down on the way, or itself where it is not kept.
         *
         * @template {import('./capture-memory.js').ReadMemory} M
         * @param {() => number} id  the root's number, known once it is made
         * @param {M} inPlace @returns {M}
         */
        reading(id, inPlace){
            return memory ? readsKept(inPlace, ()=>{
                const root = roots.get(id());
                return root && !failed && root.calls >= 0 ? root.reads : null;
            }) : inPlace;
        },

        /**
         * A batch as it came, before it is played: copied, since where it lies
         * is written again once the played side has read it.
         *
         * @param {number} id @param {ArrayBufferLike} buffer
         * @param {number} [length]  how much of the buffer the batch is, all of it by default
         * @param {number} [start]  where in the buffer it begins
         */
        calls(id, buffer, length = undefined, start = 0){
            const root = roots.get(id);
            if (!root)
            {
                return;
            }
            settle(id, root);
            if (stopped)
            {
                return;
            }
            attempt(()=>{
                const copy = new Uint8Array(buffer, start, length ?? buffer.byteLength - start)
                    .slice();
                let presents = 0;
                let calls = 0;
                root.reader.read(copy.buffer, call=>{
                    calls += call.op === OP.CALL ? 1 : 0;
                    presents += call.wait === WAIT.PACED ? 1 : 0;
                });
                const count = new Uint8Array(4);
                new DataView(count.buffer).setUint32(0, presents, true);
                put(CAPTURE.CALLS, id, [count, copy]);
                root.calls = calls;
                root.reads?.begin();
                counts.batches++;
                counts.presents += presents;
                counts.sent += copy.length;
                if (left >= 0)
                {
                    left -= presents;
                    stopped = left <= 0;
                }
            });
        },

        /** @param {number} id */
        close(id){
            const root = roots.get(id);
            if (root)
            {
                settle(id, root);
                roots.delete(id);
            }
            if (!stopped)
            {
                attempt(()=>put(CAPTURE.CLOSE, id, []));
            }
        },

        /**
         * The frames to measure begin here; the capture ends `frames` presents
         * later.
         *
         * @param {number} frames
         */
        mark(frames){
            if (stopped || left >= 0)
            {
                return;
            }
            attempt(()=>put(CAPTURE.MARK, 0, [jsonBytes({ frames, presents: counts.presents })]));
            left = Math.max(1, Math.floor(frames));
        },

        /** Whether it has ended: marked, and that many presents written since. */
        done: ()=>stopped,

        /** Why it stopped before its end; empty while it has not. */
        failed: ()=>failed,

        /** What it has seen and kept, in batches, presents and bytes before compression. */
        counts: ()=>({ ...counts, stopped, left, failed }),

        /** Ends it, if not ended: all of it is out. Asked again, there is nothing more. */
        finish(){
            if (finished)
            {
                return;
            }
            finished = true;
            roots.forEach((root, id)=>settle(id, root));
            stopped = true;
            attempt(send);
        },
    };
}

/**
 * A piece of the capture handed to the driver's server, which answers once it has written it
 * down: this thread waits, so what it is ahead of the disk by is one piece.
 *
 * @param {string} to @param {Uint8Array} piece
 */
export const postPiece = (to, piece)=>{
    const ask = new XMLHttpRequest();
    ask.open('POST', to, false);
    ask.send(/** @type {any} */ (piece));
    if (ask.status !== 200)
    {
        throw new Error(`${ask.status} from where the capture goes: ${ask.responseText}`);
    }
};

/**
 * The records of a capture, read as its bytes come: only a record at a time
 * is held. A record is yielded once all of it has come.
 *
 * @param {AsyncIterable<Uint8Array> | Iterable<Uint8Array>} chunks
 *     the capture after gunzip, in pieces of any size
 * @returns {AsyncGenerator<{ kind: number, root: number, json?: any, presents?: number,
 *     buffer?: ArrayBuffer }>}
 */
export async function* captureRecords(chunks){
    const decoder = new TextDecoder();
    /** @type {Uint8Array[]} */
    const queue = [];
    /** Bytes queued, and how far into the first piece they begin. */
    let queued = 0;
    let head = 0;
    const source = /** @type {any} */ (chunks)[Symbol.asyncIterator]?.()
        ?? /** @type {any} */ (chunks)[Symbol.iterator]();
    /** @param {number} need @returns {Promise<boolean>} whether that many came */
    const fill = async need=>{
        while (queued < need)
        {
            const { done, value } = await source.next();
            if (done)
            {
                return false;
            }
            if (value.length > 0)
            {
                queue.push(value);
                queued += value.length;
            }
        }
        return true;
    };
    /**
     * The next `count` bytes, in an ArrayBuffer of their own: a batch is
     * read from its first byte.
     *
     * @param {number} count
     */
    const take = count=>{
        const out = new Uint8Array(count);
        let at = 0;
        while (at < count)
        {
            const first = queue[0];
            const length = Math.min(first.length - head, count - at);
            out.set(first.subarray(head, head + length), at);
            at += length;
            head += length;
            if (head === first.length)
            {
                queue.shift();
                head = 0;
            }
        }
        queued -= count;
        return out;
    };
    while (await fill(HEAD))
    {
        const view = new DataView(take(HEAD).buffer);
        const kind = view.getUint8(0);
        const root = view.getUint32(1, true);
        const length = view.getUint32(5, true);
        if (!await fill(length))
        {
            throw new Error(`capture: a record of ${length} bytes runs past the end`);
        }
        if (kind === CAPTURE.CALLS)
        {
            const presents = new DataView(take(4).buffer).getUint32(0, true);
            yield { kind, root, presents, buffer: take(length - 4).buffer };
        }
        else if (kind === CAPTURE.RANGE || kind === CAPTURE.MEMORY)
        {
            yield { kind, root, buffer: take(length).buffer };
        }
        else if (kind === CAPTURE.CLOSE)
        {
            take(length);
            yield { kind, root };
        }
        else
        {
            // One written before `withoutLink` was has the link of a run that is over.
            const json = JSON.parse(decoder.decode(take(length)));
            yield { kind, root, json: kind === CAPTURE.ROOT ? withoutLink(json) : json };
        }
    }
}

/**
 * @typedef {Object} CapturedRead  what a call read of the program's memory
 * @property {number} call   how many calls of the batch were played before it was read
 * @property {number} lend   the lend that brought it, or -1 where it was read in place
 * @property {number} address
 * @property {number} length
 * @property {Uint8Array} bytes
 * @property {boolean} ahead  only the lend told, made ahead of the calls that read it: its
 *     bytes are those of the reads that reach it
 */

/**
 * The records with each batch's memory at the batch (`reads`), which the capture wrote after
 * it, and no `RANGE` or `MEMORY` among them; of a capture that keeps none, as they are. A batch
 * whose memory never came ends it: `cut` in the last record says how many records were left.
 *
 * @param {ReturnType<typeof captureRecords>} records
 * @returns {AsyncGenerator<{ kind: number, root: number, json?: any, presents?: number,
 *     buffer?: ArrayBuffer, reads?: CapturedRead[], cut?: number }>}
 */
export async function* capturedBatches(records){
    /** @type {Uint8Array[]} */
    const ranges = [];
    /** What waits for the memory of a batch in it, in order. @type {any[]} */
    const waiting = [];
    /** The last batch of each root, which its next `MEMORY` is of. @type {Map<number, any>} */
    const last = new Map();
    let keeps = false;
    /** @param {any} one */
    const ready = one=>!keeps || one.kind !== CAPTURE.CALLS || one.reads !== undefined;
    for await (const record of records)
    {
        if (record.kind === CAPTURE.RANGE)
        {
            ranges.push(new Uint8Array(/** @type {ArrayBuffer} */ (record.buffer)));
            continue;
        }
        if (record.kind === CAPTURE.MEMORY)
        {
            last.get(record.root).reads = readsIn(/** @type {ArrayBuffer} */ (record.buffer), ranges);
        }
        else
        {
            keeps ||= record.kind === CAPTURE.OPEN && record.json.memory === true;
            waiting.push(record);
            if (record.kind === CAPTURE.CALLS)
            {
                last.set(record.root, record);
            }
        }
        while (waiting.length > 0 && ready(waiting[0]))
        {
            yield waiting.shift();
        }
    }
    if (waiting.length > 0)
    {
        yield { kind: 0, root: 0, cut: waiting.length };
    }
}

const NO_BYTES = new Uint8Array(0);

/** @param {ArrayBuffer} buffer @param {Uint8Array[]} ranges @returns {CapturedRead[]} */
const readsIn = (buffer, ranges)=>{
    const numbers = new Float64Array(buffer);
    const reads = [];
    for (let at = 1; at < numbers.length; at += READ_NUMBERS)
    {
        const [call, lend, address, length, range] = numbers.subarray(at, at + READ_NUMBERS);
        reads.push({ call, lend, address, length, ahead: range === 0,
            bytes: range === 0 ? NO_BYTES : ranges[range - 1] });
    }
    return reads;
};
