/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An image laid out from its file a range at a time, on any thread: the layout is
 * plain data (the loader makes it from the headers, `imageLayout`), so a thread that
 * cannot parse an image - an executor - fills a frame of it as the one that mapped it
 * does, reading the file where it lies in the run's cache (`bodiesFile`).
 */

/** A page of the image: a relocation block covers one. */
const PAGE = 0x1000;

/**
 * A file read by offset: `read` fills `into` with its bytes at `offset`, zeros past its
 * end, false where they are not here yet (a bundle's block on its way); `wait` and
 * `arrival` wait for those bytes as the cpu layer's `RangeSource` says.
 *
 * @typedef {{ length: number, read: (offset: number, into: Uint8Array) => boolean,
 *     wait?: () => boolean | string,
 *     arrival?: () => true | string | Promise<boolean> | null }} FileReader
 */

/**
 * An image laid out at `base`: `runs` of the file ([rva, file offset, length]), zeros
 * elsewhere; moved by `delta`, fixed up from `relocations` and its ImageBase (`width`
 * bytes at `imageBaseAt`) made `base`; `writable` the rvas the program may write.
 *
 * @typedef {{ base: number, size: number, runs: [number, number, number][],
 *     delta: number, relocations: { address: number, size: number } | null,
 *     imageBaseAt: number, width: 4 | 8, writable: [number, number][] }} LaidLayout
 */

/**
 * Any range of a laid-out image, read from its file by offset, its fixups applied as
 * Windows applies them when a page is read in (one cut by the range's edge completed
 * from the file). False where the file's bytes are not here yet, the relocations' among
 * them: those are read and checked at once where they are here, else at the first range
 * that finds them, and throw where they are of a kind no loader knows.
 *
 * @param {FileReader} file @param {LaidLayout} layout
 * @returns {(rva: number, out: Uint8Array) => boolean}
 */
export function laidRanges(file, layout){
    const { size, runs, delta } = layout;
    /** @param {number} rva @param {Uint8Array} out */
    const unrelocated = (rva, out)=>{
        out.fill(0);
        let here = true;
        for (const [at, offset, length] of runs)
        {
            const from = Math.max(rva, at);
            const to = Math.min(rva + out.length, at + length, size);
            if (from < to)
            {
                here = file.read(offset + from - at, out.subarray(from - rva, to - rva)) && here;
            }
        }
        return here;
    };
    if (!delta)
    {
        return unrelocated;
    }

    // One bounded window for a moved image's relocation table. Revisit
    // entries by offset rather than retaining them for every executor.
    const directory = layout.relocations;
    const table = directory && new Uint8Array(Math.min(PAGE, Math.max(8, directory.size)));
    const readBlocks = ()=>directory && table
        ? relocationBlocks(directory, unrelocated, table) : [];
    let blocks = readBlocks();
    const step = BigInt(delta);
    const base = BigInt(layout.base);
    /** @type {Uint8Array | undefined} */
    let edge;

    /**
     * @param {DataView} view @param {number} at @param {number} width
     * @param {boolean} header
     */
    const change = (view, at, width, header)=>{
        if (width === 4)
        {
            view.setUint32(at, header ? layout.base : view.getUint32(at, true) + delta, true);
        }
        else
        {
            view.setBigUint64(at, header ? base : view.getBigUint64(at, true) + step, true);
        }
    };
    return (rva, out)=>{
        blocks ??= readBlocks();
        if (blocks === null || !unrelocated(rva, out))
        {
            return false;
        }
        const end = rva + out.length;
        const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
        /** @param {number} at @param {number} width @param {boolean} [header] */
        const fix = (at, width, header = false)=>{
            if (at >= end || at + width <= rva)
            {
                return true;
            }
            if (at >= rva && at + width <= end)
            {
                change(view, at - rva, width, header);
                return true;
            }
            // Only a field split at an edge needs anything from the file.
            const value = edge ??= new Uint8Array(8);
            if (!header && !unrelocated(at, value.subarray(0, width)))
            {
                return false;
            }
            const from = Math.max(at, rva);
            const to = Math.min(at + width, end);
            for (let k = from; k < to; k++)
            {
                value[k - at] = out[k - rva];
            }
            change(new DataView(value.buffer), 0, width, header);
            for (let k = from; k < to; k++)
            {
                out[k - rva] = value[k - at];
            }
            return true;
        };
        if (table)
        {
            for (const [pageRva, entries] of blocks)
            {
                if (pageRva >= end || pageRva + PAGE + 8 <= rva)
                {
                    continue;
                }
                for (let start = 0; start < entries[1]; start += table.length)
                {
                    const read = table.subarray(0, Math.min(table.length, entries[1] - start));
                    if (!unrelocated(entries[0] + start, read))
                    {
                        return false;
                    }
                    for (let k = 0; k + 1 < read.length; k += 2)
                    {
                        const entry = read[k] | read[k + 1] << 8;
                        const type = entry >> 12;
                        const at = pageRva + (entry & 0x0fff);
                        if ((type === 3 || type === 10) && !fix(at, type === 3 ? 4 : 8))
                        {
                            return false;
                        }
                    }
                }
            }
        }
        return layout.imageBaseAt < 0 || fix(layout.imageBaseAt, layout.width, true);
    };
}

/**
 * The relocation blocks of an image to be moved, each [page RVA, [entries' RVA,
 * their length]], checked whole as `applyRelocations` checks them.
 *
 * @param {{ address: number, size: number }} directory
 * @param {(rva: number, out: Uint8Array) => boolean} read  the image unrelocated
 * @param {Uint8Array} table
 * @returns {[number, [number, number]][] | null}
 */
function relocationBlocks(directory, read, table){
    /** @type {[number, [number, number]][]} */
    const blocks = [];
    const head = table.subarray(0, 8);
    const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const end = directory.address + directory.size;
    for (let block = directory.address; block < end;)
    {
        if (!read(block, head))
        {
            return null;
        }
        const pageRva = view.getUint32(0, true);
        const blockSize = view.getUint32(4, true);
        if (blockSize === 0)
        {
            break;
        }
        if (blockSize < 8 || blockSize > end - block)
        {
            throw new Error('relocation block outside its directory');
        }
        for (let at = block + 8; at < block + blockSize; at += table.length)
        {
            const entries = table.subarray(0, Math.min(table.length, block + blockSize - at));
            if (!read(at, entries))
            {
                return null;
            }
            for (let k = 0; k + 1 < entries.length; k += 2)
            {
                const type = entries[k + 1] >> 4;
                if (type !== 0 && type !== 3 && type !== 10)
                {
                    throw new Error(`unsupported relocation type ${type}`);
                }
            }
        }
        blocks.push([pageRva, [block + 8, blockSize - 8]]);
        block += blockSize;
    }
    return blocks;
}

/**
 * A laid-out image as frames backed by its file (the cpu layer's `RangeSource`): each
 * 64 KiB frame filled by `laidRanges`, 'later' where the file's bytes are not here yet.
 * A frame with a page the program may write, or one shared with what follows the image,
 * is its own from its first fill; the rest are clean, filled again when they come back.
 *
 * @param {FileReader} file @param {LaidLayout} layout
 */
export function laidSource(file, layout){
    const range = laidRanges(file, layout);
    const { base } = layout;
    const end = base + layout.size;
    /** @type {Set<number>} */
    const writable = new Set();
    /** @param {number} from @param {number} to */
    const mark = (from, to)=>{
        for (let frame = Math.floor(from / 0x10000); frame < Math.ceil(to / 0x10000); frame++)
        {
            writable.add(frame);
        }
    };
    if (end % 0x10000 !== 0)
    {
        mark(end - 1, end);
    }
    for (const [from, to] of layout.writable)
    {
        mark(base + from, base + to);
    }
    return {
        /** @param {number} frame @param {Uint8Array} bytes */
        fill: (frame, bytes)=>(range(frame * 0x10000 - base, bytes) ? true
            : /** @type {const} */ ('later')),
        /** @param {number} frame */
        writable: frame=>writable.has(frame),
        owned: writable,
        wait: ()=>file.wait?.() ?? false,
        arrival: ()=>file.arrival?.() ?? null,
    };
}

/**
 * Where a file lies in the run's cache: bodies of its space `space` named `prefix` and
 * their block number from `firstBlock`, each `blockSize` bytes of the file but its last.
 *
 * @typedef {{ space: string, prefix: string, firstBlock: number, blockSize: number,
 *     size: number }} BodiesPlace
 */

/**
 * An image mapped from a file, as plain data every thread of its process reads: how it
 * is laid out and where its file lies in the run's cache.
 *
 * @typedef {{ layout: LaidLayout, place: BodiesPlace }} MappedFile
 */

/** @param {number} value  a whole number below 2^53, written as two words */
const low = value=>value % 2 ** 32 | 0;
/** @param {number} value */
const high = value=>Math.floor(value / 2 ** 32) | 0;
/** @param {Int32Array} words @param {number} at */
const whole = (words, at)=>(words[at] >>> 0) + (words[at + 1] >>> 0) * 2 ** 32;

/**
 * Writes `image` into `words` from `at`, as words any thread reads back (`readMapped`):
 * how many it took, or -1 where it does not fit in `room` and nothing is written.
 *
 * @param {Int32Array} words @param {number} at @param {number} room @param {MappedFile} image
 */
export function writeMapped(words, at, room, image){
    const { layout, place } = image;
    const text = place.space + place.prefix;
    /** @type {number[]} */
    const numbers = [low(layout.base), high(layout.base), layout.size,
        low(layout.base - layout.delta), high(layout.base - layout.delta),
        layout.relocations?.address ?? -1, layout.relocations?.size ?? 0, layout.imageBaseAt,
        layout.width, layout.runs.length, ...layout.runs.flat(), layout.writable.length,
        ...layout.writable.flat(), place.firstBlock, place.blockSize, low(place.size),
        high(place.size), place.space.length, text.length];
    const length = numbers.length + Math.ceil(text.length / 2);
    if (length > room)
    {
        return -1;
    }
    words.set(numbers, at);
    for (let k = 0; k < text.length; k += 2)
    {
        words[at + numbers.length + (k >>> 1)] = text.charCodeAt(k)
            | (k + 1 < text.length ? text.charCodeAt(k + 1) << 16 : 0);
    }
    return length;
}

/**
 * The image `writeMapped` wrote into `words` from `at`.
 *
 * @param {Int32Array} words @param {number} at @returns {MappedFile}
 */
export function readMapped(words, at){
    let k = at;
    const base = whole(words, k);
    const size = words[k + 2] >>> 0;
    const imageBase = whole(words, k + 3);
    const address = words[k + 5];
    const relocations = address < 0 ? null : { address, size: words[k + 6] };
    const imageBaseAt = words[k + 7];
    const width = /** @type {4 | 8} */ (words[k + 8]);
    k += 9;
    /** @type {[number, number, number][]} */
    const runs = [];
    for (let count = words[k++]; count > 0; count--, k += 3)
    {
        runs.push([words[k] >>> 0, words[k + 1] >>> 0, words[k + 2] >>> 0]);
    }
    /** @type {[number, number][]} */
    const writable = [];
    for (let count = words[k++]; count > 0; count--, k += 2)
    {
        writable.push([words[k] >>> 0, words[k + 1] >>> 0]);
    }
    const [firstBlock, blockSize] = [words[k], words[k + 1]];
    const fileSize = whole(words, k + 2);
    const spaceLength = words[k + 4];
    const textLength = words[k + 5];
    k += 6;
    let text = '';
    for (let c = 0; c < textLength; c++)
    {
        text += String.fromCharCode((words[k + (c >>> 1)] >>> ((c & 1) * 16)) & 0xffff);
    }
    return {
        layout: { base, size, runs, delta: base - imageBase, relocations, imageBaseAt, width,
            writable },
        place: { space: text.slice(0, spaceLength), prefix: text.slice(spaceLength), firstBlock,
            blockSize, size: fileSize },
    };
}

/** How long a thread waits for a body fetched again before it looks again. */
const BODY_WAIT_MS = 5000;

/**
 * A space of the run's cache as a file's bodies are read from it (the cache layer's
 * `CacheSpace`).
 *
 * @typedef {{ with: <T>(key: string, read: (body: Uint8Array) => T,
 *     options?: { wait?: boolean }) => T | undefined,
 *     waitFor?: (key: string, timeoutMs: number) => boolean,
 *     waitForAsync?: (key: string, timeoutMs: number) => Promise<boolean> }} BodiesReader
 */

/**
 * A file read where it lies in the run's cache (`BodiesPlace`), on any thread: a body
 * missing is asked back (`warm`), and waited for by name where another thread fetches it
 * (`waits`), or fetched and waited for here (`bring`: here now; null, it cannot be).
 * @param {BodiesReader} reader  the place's space @param {BodiesPlace} place
 * @param {(name: string) => boolean | string | Promise<void>} [warm]  asked back: true here now,
 *     why where it cannot be had, a promise settled once it is here or refused
 * @param {boolean} [waits]
 * @param {(name: string) => boolean | null} [bring] @returns {FileReader}
 */
export function bodiesFile(reader, place, warm, waits = false, bring = undefined){
    const { prefix, firstBlock, blockSize, size } = place;
    /** The bodies reads missed since they were last asked back: a range's reads miss many, and
     * asked back one at a time each had every frame still empty read again. @type {Set<string>} */
    const missing = new Set();
    /**
     * A body cold or gone asked back of the thread that can (`warm`): a cold one
     * brought back now, a gone one fetched again and, where that is another thread,
     * waited for here by name. Where only this thread's event loop fetches it, the
     * access that waits holds that loop: why it cannot come is answered instead.
     *
     * @param {string} name @param {number} until  how long, on `performance.now()`'s clock
     */
    const broughtBack = (name, until)=>{
        const brought = bring?.(name) ?? null;
        if (brought !== null)
        {
            return brought || `block ${name} was not fetched again`;
        }
        const warmed = warm?.(name) ?? false;
        if (warmed === true || typeof warmed === 'string')
        {
            return warmed;
        }
        if (waits)
        {
            return reader.waitFor?.(name, Math.max(0, until - performance.now())) === true;
        }
        return warm === undefined ? `block ${name} is gone and nothing here fetches it again`
            : `block ${name} is fetched again through this thread's event loop, which the`
                + ' access holds';
    };
    return {
        length: size,
        read(offset, into){
            into.fill(0);
            const end = Math.min(size, offset + into.length);
            let here = true;
            for (let at = Math.max(0, offset); at < end;)
            {
                const block = Math.floor(at / blockSize);
                const to = Math.min(end, (block + 1) * blockSize);
                const name = `${prefix}${firstBlock + block}`;
                const read = reader.with(name, body=>{
                    into.set(body.subarray(at - block * blockSize, to - block * blockSize),
                        at - offset);
                    return true;
                }, { wait: true });
                if (read !== true)
                {
                    missing.add(name);
                    here = false;
                }
                at = to;
            }
            return here;
        },
        // The bodies missed, brought back within one bound for them all: true where each is
        // here, false where none was missing, else what the first that is not says: false, it
        // did not come in time, or why it cannot (`broughtBack`). The next read misses the rest.
        wait(){
            const names = [...missing];
            missing.clear();
            const until = performance.now() + BODY_WAIT_MS;
            for (const name of names)
            {
                const came = broughtBack(name, until);
                if (came !== true)
                {
                    return came;
                }
            }
            return names.length > 0;
        },
        // Where the body comes through this thread's own event loop: true where it is
        // here now, why it cannot be had, else a promise of its commit to park on; null where
        // it is waited for here (`wait`) or nothing is missing.
        arrival(){
            const [name = null] = missing;
            if (waits || name === null || warm === undefined || reader.waitForAsync === undefined)
            {
                return null;
            }
            missing.delete(name);
            const warmed = warm(name);
            if (warmed === true || typeof warmed === 'string')
            {
                return warmed;
            }
            const commit = reader.waitForAsync(name, BODY_WAIT_MS);
            return warmed === false ? commit : Promise.race([commit, warmed.then(()=>false)]);
        },
    };
}
