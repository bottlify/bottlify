/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../system/rust-module.js';
import { D3D_DEVICE_32, D3D_DEVICE_64 } from './device.bytes.js';

/** @typedef {(...words: number[]) => number} Entry */
/** @typedef {[lo: number, hi: number, ready: number]} Span */
/** @typedef {[head: number, id: number]} Owner */
/** @typedef {[...Owner, number: number]} Owned */
/** @typedef {{ state9: (...args: [...Owner, slot: number, a: number, b: number, c: number,
 *     d: number, e: number, ...Span, ...Span]) => number,
 *     adapter9: (...args: [...Owner, slot: number, adapter: number, a: number, b: number,
 *     c: number, d: number, ...Span]) => number,
 *     create9: (...args: [head: number, slot: number, ex: number, adapter: number,
 *     type: number, focus: number, flags: number, width: number, height: number,
 *     refused: number, ...Span, ...Span, ...Span]) => number }} Calls9 */
/** @typedef {{ chain9: (...args: [...Owned, slot: number, index: number, ...Span,
 *     ...Span]) => number, raster9: (...args: [...Owner, chain: number, ms: number,
 *     ...Span]) => number, query9: (...args: [...Owned, slot: number, a: number,
 *     flags: number, ...Span]) => number,
 *     counted9: (...args: [...Owned, sequence: number, low: number, high: number]) => number,
 *     inspect9: (...args: [...Owned, ...Span]) => number,
 *     backing9: (...args: [...Owned, lo: number, hi: number, capacity: number,
 *     resident: number]) => number }} Objects9 */
/** @typedef {{ profile9: (...args: [...Owner, width: number, height: number, rate: number,
 *     features: number, budget: number]) => number,
 *     occlude9: (head: number, id: number, covered: number) => number,
 *     modes9: (head: number, lo: number, hi: number, count: number, ready: number) => number,
 *     limits9: (head: number, formats: number, vs: number, ps: number, planes: number,
 *     point: number, volume: number, budget: number) => number,
 *     card9: (head: number, low: number, high: number, vendor: number, device: number,
 *     subsystem: number, revision: number) => number } & Calls9 & Objects9} State9 */
/** @typedef {{ adapter8: Calls9['adapter9'],
 *     create8: (...args: [head: number, adapter: number, type: number, focus: number,
 *     flags: number, width: number, height: number, ...Span, ...Span]) => number,
 *     state8: (...args: [...Owner, slot: number, a: number, b: number, c: number, d: number,
 *     e: number, f: number, ...Span, ...Span]) => number,
 *     program8: (...args: [...Owner, slot: number, words: number, ...Span, tokens: number,
 *     ...Span, ...Span]) => number,
 *     elements8: (...args: [...Owned, ...Span]) => number }} State8 */
/** @typedef {{ chain8: (...args: [...Owned, slot: number, index: number, ...Span]) => number,
 *     dirty8: (...args: [...Owned, face: number, level: number, action: number,
 *     ...Span]) => number,
 *     copy_rects8: (...args: [...Owned, sf: number, sl: number, dst: number, df: number,
 *     dl: number, count: number, ...Span, ...Span, read: number, write: number]) => number,
 *     prepare8: (...args: [...Owner, slot: number, type: number, count: number, start: number,
 *     min: number, vertices: number, stride: number, format: number, current: number,
 *     ...Span, ...Span, ...Span]) => number }} Draw8 */
/** @typedef {{ surface7: (...args: [...Owner, slot: number, width: number, height: number,
 *     caps: number, format: number, flags: number, ...Span]) => number,
 *     create7: (...args: [head: number, version: number, target: number, ...Span,
 *     ...Span]) => number,
 *     state7: (...args: [...Owner, slot: number, a: number, b: number, c: number,
 *     ...Span]) => number,
 *     legacy7: (...args: [...Owner, op: number, key: number, value: number, ...Span]) => number,
 *     spheres7: (...args: [...Owner, count: number, visibility: number, ...Span, ...Span,
 *     ...Span]) => number }} State7 */
/** @typedef {{ make_buffer7: (...args: [...Owner, execute: number, caps: number, fvf: number,
 *     count: number, ...Span, ...Span]) => number,
 *     buffer7: (...args: [...Owned, slot: number, flags: number, ...Span, ...Span]) => number,
 *     process7: (...args: [...Owned, op: number, index: number, count: number, src: number,
 *     start: number, flags: number, ...Span, writable: number]) => number,
 *     execute7: (...args: [...Owned, viewport: number, resident: number, measure: number,
 *     lo: number, hi: number, readyLo: number, readyHi: number]) => number,
 *     immediate7: (...args: [...Owner, op: number, arg: number, fvf: number, flags: number,
 *     count: number, ...Span, ...Span]) => number }} Buffers7 */
/** @typedef {{ prepare7: (...args: [...Owner, slot: number, type: number, source: number,
 *     start: number, vertices: number, indices: number, flags: number, ...Span, ...Span,
 *     ...Span]) => number,
 *     clear7: (...args: [...Owner, count: number, flags: number, colour: number, z: number,
 *     stencil: number, ...Span, ...Span]) => number,
 *     depth7: (...args: [head: number, pack: number, width: number, height: number,
 *     pitch: number, unit: number, bits: number, green: number, blue: number,
 *     ...Span, ...Span, ...Span]) => number }} Draw7 */
/** @typedef {{ enumerate7: (...args: [...Owner, slot: number, index: number, ...Span]) => number,
 *     format7: (...args: [head: number, ...Span, ...Span]) => number,
 *     pixels7: (...args: [...Owner, pitch: number, unit: number, next: number,
 *     entries: number, ...Span]) => number,
 *     colour_key7: (...args: [...Owner, set: number, enabled: number, low: number,
 *     high: number, ...Span]) => number,
 *     load7: (...args: [...Owner, dst: number, src: number, keep: number, ...Span,
 *     ...Span]) => number }} Images7 */
/** @typedef {{ record7: (...args: [...Owner, slot: number, a: number, b: number, c: number,
 *     x: number, y: number, z: number, ...Span, ...Span, ...Span, ...Span]) => number,
 *     load_granted7: (...args: [...Owner, dst: number, src: number, keep: number,
 *     ...Span, ...Span, ...Span, ...Span]) => number,
 *     join7: (head: number, draw: number) => number,
 *     make_root_buffer7: (...args: [...Owner, caps: number, fvf: number, count: number,
 *     ...Span, ...Span]) => number,
 *     image_record7: (...args: [...Owned, epoch: number, ...Span, ...Span]) => number,
 * }} JoinedCalls */
/** @typedef {{ share9: (...args: [...Owned, root: number, ...Span]) => number,
 *     open_share9: (...args: [...Owner, key: number, width: number, height: number,
 *     levels: number, usage: number, format: number, target: number,
 *     ...Span, ...Span]) => number }} Shares9 */
/** @typedef {{ root89: (head: number, number: number, op: number, value: number) => number,
 *     copy_blocks8: Draw8['copy_rects8'],
 *     upload89: (...args: [...Owned, op: number, revision: number, resident: number,
 *     ...Span]) => number,
 *     dc9: (...args: [...Owned, face: number, level: number, slot: number, handle: number,
 *     resident: number, ...Span]) => number }} StorageCalls */
/** @typedef {{ private89: (...args: [...Owned, view: number, face: number, level: number,
 *     slot: number, flags: number, length: number, ...Span, ...Span, ...Span]) => number,
 *     stretch9: (...args: [...Owned, sf: number, sl: number, dst: number, df: number,
 *     dl: number, filter: number, ...Span, ...Span, read: number, write: number,
 *     ...Span]) => number,
 *     process_vertices: (...args: [...Owner, start: number, index: number, count: number,
 *     dst: number, declaration: number, flags: number, read: number, write: number,
 *     ...Span]) => number }} ResourceCalls */
/** @typedef {{ reset_storage89: (...args: [...Owner, width: number, height: number,
 *     refused: number, ...Span, ...Span]) => number,
 *     lock89: (...args: [...Owned, a: number, b: number, flags: number, view: number,
 *     rename: number, revision: number, ...Span, ...Span, ...Span]) => number,
 *     record89: (...args: [...Owner, slot: number, type: number, count: number,
 *     start: number, min: number, vertices: number, base: number, stride: number,
 *     format: number, current: number, ...Span, ...Span, resident: number,
 *     ...Span]) => number }} RecordCalls */
/** @typedef {{ old_root7: (...args: [...Owner, version: number, slot: number,
 *     outer: number, ...Span]) => number,
 *     old_object7: (...args: [...Owner, version: number, slot: number, a: number,
 *     b: number, ...Span]) => number,
 *     via7: (...args: [...Owner, version: number, slot: number, a: number, b: number,
 *     c: number, ...Span]) => number,
 *     old_device7: State7['state7'], old_texture7: (...args: [...Owner, version: number,
 *     slot: number, source: number, ...Span]) => number,
 *     descriptions7: (...args: [...Owner, version: number, slot: number, index: number,
 *     ...Span, ...Span]) => number }} OldCalls */
/** @typedef {{ transform7: (...args: [...Owned, count: number, flags: number, ...Span,
 *     source: number, dest: number, homogeneous: number, ...Span]) => number,
 *     complete7: (...args: [...Owner, slot: number, a: number, b: number, c: number,
 *     x: number, y: number, z: number, ...Span, ...Span, resident: number,
 *     ...Span]) => number,
 *     viewport_clear7: (...args: [...Owned, slot: number, count: number, flags: number,
 *     colour: number, depth: number, stencil: number, ...Span, resident: number,
 *     ...Span]) => number }} OldDraw */
/** @typedef {{ complete_as7: (...args: [...Owner, via: number, slot: number,
 *     a: number, b: number, c: number, x: number, y: number, z: number,
 *     ...Span, ...Span, resident: number, ...Span]) => number }} OldDrawAs */
/** @typedef {[head: number, epoch: number, sequence: number, id: number]} Sequence */
/** @typedef {{ receipt_bytes: (count: number, payload: number) => number,
 *     receipts: (...args: [head: number, epoch: number, count: number, payload: number,
 *     ...Span]) => number, receipt: (...args: [...Sequence, ...Span]) => number,
 *     retained: (...args: [...Sequence, ...Span]) => number,
 *     confirm_pixels: (...args: [...Sequence, width: number, height: number,
 *     ...Span, resident: number]) => number,
 *     confirm: (...args: [...Sequence, result: number, low: number, high: number]) => number,
 *     submit: (...args: [...Sequence, kind: number, slot: number, a: number, b: number,
 *     c: number, x: number, y: number, z: number, stride: number, format: number,
 *     current: number, ...Span, ...Span, resident: number, ...Span]) => number }} Receipts */
/** @typedef {{ larger: Entry, grow: Entry, working_bytes: Entry, cancel_block: Entry,
 *     reset_values: Entry, whole_view: Entry }} Later */
/** @typedef {{ bytes: Entry, open: Entry, open_guest: Entry, count_at: Entry, play: Entry,
 *     create_configured: Entry, device_args: Entry, block_span: Entry, recording: Entry,
 *     count_result: Entry, need_bytes: Entry, resource: Entry, object: Entry, counts: Entry, get_stream: Entry,
 *     loss: Entry, make_resource: Entry, payload: Entry, payload_result: Entry,
 *     resource_info: Entry, update_surface: Entry, target_data: Entry, format_conversion: Entry,
 *     update_texture: Entry, color_fill: Entry, write_pixels: Entry,
 *     front_pixels: Entry } & Later & State9 & State8 & Draw8 & State7
 *     & Buffers7 & Draw7 & Images7 & JoinedCalls & StorageCalls & ResourceCalls
 *     & RecordCalls & Shares9 & OldCalls & OldDraw & OldDrawAs & Receipts} Kernel */

// An implicit ToInt32 can turn an oversized address or object number into a valid one.
/** @param {number} value */
function unsigned(value){
    if (value !== (value >>> 0))
    {
        throw new RangeError('Expected an unsigned Direct3D word');
    }
    return value;
}

/** E_OUTOFMEMORY, which a creation answers where its rows or pages are full. */
const FULL = 0x8007000e;
/** What the crate answers of a placement it does not take. */
const WRONG_LAYOUT = 0xffffffff;

/** @param {number} value */
function scalar(value){
    return value === (value | 0) ? value : unsigned(value);
}

/**
 * One engine thread's devices. The caller passes the interface slot and numeric arguments.
 * Byte addresses are low word first. Pass the resident prefix for incomplete arguments.
 *
 * @param {import('../../../system/slot-rows.js').Run} run
 * @param {{ devices: number, blocks: number, pointerSize?: 4 | 8,
 *     receipts?: { epoch: number, count: number, payload: number },
 *     guestRange?: { backing: number, address: number, bytes: number },
 *     divergence?: (api: string, detail: string, severity: 'loss') => void }} settings
 */
export function createD3DDevices(run, settings){
    const { devices, blocks, pointerSize, guestRange, divergence, receipts } = settings;
    const high = 2 ** 32;
    const { backing = 0, address = 0, bytes: mapped = 0 } = guestRange ?? {};
    if ((pointerSize !== undefined && pointerSize !== 4 && pointerSize !== 8)
        || (guestRange !== undefined && (pointerSize === undefined || backing <= 0
            || address <= 0 || mapped <= 0 || !Number.isSafeInteger(backing)
            || !Number.isSafeInteger(address) || !Number.isSafeInteger(mapped)
            || !Number.isSafeInteger(backing + mapped - 1)
            || !Number.isSafeInteger(address + mapped - 1))))
    {
        throw new RangeError('Invalid Direct3D guest layout');
    }
    const kernel = /** @type {Kernel} */ (/** @type {unknown} */ (
        rustModule(run.memory, D3D_DEVICE_32, D3D_DEVICE_64)));
    const bytes = kernel.bytes(unsigned(devices), unsigned(blocks));
    if (!bytes)
    {
        throw new RangeError('Direct3D device or state block capacity out of range');
    }
    const room = receipts && kernel.receipt_bytes(unsigned(receipts.count),
        unsigned(receipts.payload));
    if (receipts && (!room || !unsigned(receipts.epoch)))
    {
        throw new RangeError('Invalid Direct3D receipt capacity or generation');
    }
    const at = run.place(bytes, { name: 'device' });
    let head = at / 4;
    if (head !== (head >>> 0) || (pointerSize === undefined
        ? kernel.open(head, bytes, devices, blocks)
        : kernel.open_guest(head, bytes, devices, blocks, pointerSize, backing >>> 0,
            Math.floor(backing / high), address >>> 0, Math.floor(address / high),
            mapped >>> 0, Math.floor(mapped / high))) !== 0)
    {
        run.give(at);
        throw new Error('Direct3D device placement refused');
    }

    let records = 0;
    if (receipts && room)
    {
        try
        {
            records = run.place(room, { name: 'dqueue' });
            if (kernel.receipts(head, receipts.epoch, receipts.count, receipts.payload,
                records >>> 0, Math.floor(records / high), room) !== 0)
            {
                throw new Error('Direct3D receipt placement refused');
            }
        }
        catch (e){
            if (records)
            {
                run.give(records);
            }
            run.give(at);
            throw e;
        }
    }

    /** Where the tables that grow lie once they left the arena (`grow`), 0 till then. */
    let tables = 0;
    /** Gives the crate room for twice the rows or pages it is short of; false where it is not
     * short, has as many as there may be, or the run has no room. */
    function grow(){
        const more = kernel.larger(head);
        if (more === 0)
        {
            return false;
        }
        let to;
        try
        {
            to = run.place(more, { name: 'device' });
        }
        catch (e){
            divergence?.('Direct3D', `no room for more objects: ${
                e instanceof Error ? e.message : String(e)}`, 'loss');
            return false;
        }
        const old = kernel.grow(head, to / 4, more) >>> 0;
        if (old === WRONG_LAYOUT)
        {
            run.give(to);
            throw new Error('Direct3D device: its tables would not grow');
        }
        tables = to;
        if (old !== 0)
        {
            run.give(old * 4);
        }
        return true;
    }

    /** @param {number} result @param {number} object @param {number} slot */
    function checked(result, object, slot, canCount = false){
        const bits = result >>> 0;
        if (bits !== 0x80004001 && result !== -1)
        {
            return bits;
        }
        if (canCount && object && kernel.count_result(head, slot))
        {
            return bits;
        }
        if (result === -1)
        {
            throw new Error('Direct3D device arena closed or wrong layout');
        }
        const detail = object === 0 ? `Unsupported Direct3D version ${slot}`
            : `Unsupported Direct3D call (object ${object}, slot ${slot})`;
        divergence?.('Direct3D', detail, 'loss');
        throw new Error(detail);
    }

    // cold: one set of bound entries for the lifetime of the engine thread's placement.
    return {
        // cold: the original wasm exports, ready for direct imports by another module.
        native: kernel,
        get head(){
            return head;
        },
        bytes,
        needBytes: kernel.need_bytes(),
        /** @param {number} version @param {number} depth @param {number} maxPoint
         * @param {number} lo @param {number} [hi] */
        create: (version, depth, maxPoint, lo, hi = 0, width = 640, height = 480,
            planes = 6, ready = 4, flags = 0, ex = 0, extended = 0, vs = 0x300, ps = 0x300)=>
            checked(kernel.create_configured(head, unsigned(version), scalar(depth), maxPoint,
                unsigned(lo), unsigned(hi), unsigned(width), unsigned(height), unsigned(planes),
                unsigned(ready), unsigned(flags), unsigned(ex), unsigned(extended),
                unsigned(vs), unsigned(ps)), 0, version),
        /** @param {number} id @param {number} slot */
        device(id, slot, a = 0, b = 0, c = 0, lo = 0, hi = 0, ready = 0xffffffff, outReady = 4){
            for (;;)
            {
                const answer = checked(kernel.device_args(head, unsigned(id), unsigned(slot),
                    scalar(a), scalar(b), scalar(c), unsigned(lo), unsigned(hi), unsigned(ready),
                    unsigned(outReady)), id, slot, true);
                if (answer !== FULL || !grow())
                {
                    return answer;
                }
            }
        },
        /** @param {number} id @param {number} kind @param {number} pool @param {number} lo */
        resource(id, kind, pool, lo, hi = 0, ready = 4){
            for (;;)
            {
                const answer = checked(kernel.resource(head, unsigned(id), unsigned(kind),
                    unsigned(pool), unsigned(lo), unsigned(hi), unsigned(ready)), id, 0);
                if (answer !== FULL || !grow())
                {
                    return answer;
                }
            }
        },
        /** @param {number} id @param {number} slot @param {number} width
         * @param {number} height @param {number} depth @param {number} levels
         * @param {number} usage @param {number} format @param {number} pool
         * @param {number} options @param {number} baseLo @param {number} baseHi
         * @param {number} capacity @param {number} lo */
        makeResource(id, slot, width, height, depth, levels, usage, format, pool, options, baseLo,
            baseHi, capacity, lo, hi = 0, ready = 4, resident = 0xffffffff)
        {
            for (;;)
            {
                const answer = checked(kernel.make_resource(head, unsigned(id), unsigned(slot),
                    unsigned(width), unsigned(height), unsigned(depth), unsigned(levels),
                    scalar(usage), scalar(format), unsigned(pool), unsigned(options),
                    unsigned(baseLo), unsigned(baseHi), unsigned(capacity), unsigned(lo),
                    unsigned(hi), unsigned(ready), unsigned(resident)), id, slot);
                if (answer !== FULL || !grow())
                {
                    return answer;
                }
            }
        },
        /** @param {number} id @param {number} number @param {number} slot */
        payload: (id, number, slot, a = 0, b = 0, c = 0, lo = 0, hi = 0, ready = 0xffffffff,
            areaLo = 0, areaHi = 0, available = 0xffffffff, resident = 0xffffffff,
            view = 0, rename = 0)=>
        {
            const result = kernel.payload(head, unsigned(id), unsigned(number), unsigned(slot),
                scalar(a), unsigned(b), scalar(c), unsigned(lo), unsigned(hi), unsigned(ready),
                unsigned(areaLo), unsigned(areaHi), unsigned(available), unsigned(resident),
                unsigned(view), unsigned(rename));
            // A priority or filter can have the same bits as either diagnostic.
            if ((result === -1 || (result >>> 0) === 0x80004001)
                && kernel.payload_result(head, id, number, slot, view))
            {
                return result >>> 0;
            }
            return checked(result, number, slot);
        },
        /** @param {number} id @param {number} number @param {number} face
         * @param {number} level @param {number} what @param {number} lo */
        resourceInfo: (id, number, face, level, what, lo, hi = 0, ready = 0xffffffff)=>
            checked(kernel.resource_info(head, unsigned(id), unsigned(number), unsigned(face),
                unsigned(level), unsigned(what), unsigned(lo), unsigned(hi),
                unsigned(ready)), number, 0),
        /** @param {number} id @param {number} src @param {number} sf @param {number} sl
         * @param {number} dst @param {number} df @param {number} dl */
        updateSurface: (id, src, sf, sl, dst, df, dl, rectLo = 0, rectHi = 0,
            pointLo = 0, pointHi = 0, ready = 24, read = 0xffffffff, write = 0xffffffff)=>
            checked(kernel.update_surface(head, unsigned(id), unsigned(src), unsigned(sf),
                unsigned(sl), unsigned(dst), unsigned(df), unsigned(dl), unsigned(rectLo),
                unsigned(rectHi), unsigned(pointLo), unsigned(pointHi), unsigned(ready),
                unsigned(read), unsigned(write)), id, 30),
        /** @param {number} id @param {number} src @param {number} dst */
        updateTexture: (id, src, dst, read = 0xffffffff, write = 0xffffffff)=>
            checked(kernel.update_texture(head, unsigned(id), unsigned(src), unsigned(dst),
                unsigned(read), unsigned(write)), id, 31),
        /** @param {number} id @param {number} src @param {number} sf @param {number} sl
         * @param {number} dst @param {number} df @param {number} dl */
        targetData: (id, src, sf, sl, dst, df, dl, read = 0xffffffff, write = 0xffffffff)=>
            checked(kernel.target_data(head, unsigned(id), unsigned(src), unsigned(sf),
                unsigned(sl), unsigned(dst), unsigned(df), unsigned(dl), unsigned(read),
                unsigned(write)), id, 32),
        /** @param {number} from @param {number} to */
        formatConversion: (from, to)=>checked(kernel.format_conversion(head, scalar(from),
            scalar(to)), 0, 13),
        /** @param {number} id @param {number} number @param {number} face
         * @param {number} level @param {number} colour */
        colorFill: (id, number, face, level, colour, lo = 0, hi = 0, ready = 16,
            resident = 0xffffffff)=>
            checked(kernel.color_fill(head, unsigned(id), unsigned(number), unsigned(face),
                unsigned(level), scalar(colour), unsigned(lo), unsigned(hi), unsigned(ready),
                unsigned(resident)), id, 35),
        /** @param {number} id @param {number} number @param {number} face
         * @param {number} level @param {number} lo @param {number} hi @param {number} length */
        writePixels: (id, number, face, level, lo, hi, length, ready = 0xffffffff,
            resident = 0xffffffff)=>
            checked(kernel.write_pixels(head, unsigned(id), unsigned(number), unsigned(face),
                unsigned(level), unsigned(lo), unsigned(hi), unsigned(length), unsigned(ready),
                unsigned(resident)), number, 0),
        /** @param {number} id @param {number} number @param {number} face
         * @param {number} level */
        frontPixels: (id, number, face, level, lo = 0, hi = 0, width = 0, height = 0,
            ready = 0xffffffff, resident = 0xffffffff)=>
            checked(kernel.front_pixels(head, unsigned(id), unsigned(number), unsigned(face),
                unsigned(level), unsigned(lo), unsigned(hi), unsigned(width), unsigned(height),
                unsigned(ready), unsigned(resident)), id, 33),
        /** @param {number} id @param {number} number @param {number} slot */
        object: (id, number, slot, lo = 0, hi = 0, ready = 4,
            dataLo = 0, dataHi = 0, dataReady = 0xffffffff)=>
            checked(kernel.object(head, unsigned(id), unsigned(number), unsigned(slot),
                unsigned(lo), unsigned(hi), unsigned(ready), unsigned(dataLo), unsigned(dataHi),
                unsigned(dataReady)), number, slot, true),
        /** Plays `words` of a Direct3D 9 device's ring from `from`, every place the number of a
         * word: `pointers`, the table of them and their numbers (`seam/ring-names.js`); `told`,
         * four words that take the draws passed over and the calls refused. Answers where it
         * stopped, at a record that is the host's or the end.
         * @param {number} id @param {number} pointers @param {number} from @param {number} words
         * @param {number} told */
        play: (id, pointers, from, words, told)=>checked(kernel.play(head, unsigned(id),
            unsigned(pointers), unsigned(from), unsigned(words), unsigned(told)), id, 0),
        /** Where a count is kept from now on, an object's or the device's for 0: a word of the
         * program's, or the row again for no address.
         * @param {number} id @param {number} number @param {number} lo @param {number} [hi] */
        countAt: (id, number, lo, hi = 0)=>checked(kernel.count_at(head, unsigned(id),
            unsigned(number), unsigned(lo), unsigned(hi)), id, 0),
        /** @param {number} id @param {number} number @param {number} lo */
        counts: (id, number, lo, hi = 0, ready = 8)=>
            checked(kernel.counts(head, unsigned(id), unsigned(number), unsigned(lo),
                unsigned(hi), unsigned(ready)), number, 0),
        /** @param {number} id @param {number} index @param {number} lo */
        getStream: (id, index, lo, hi = 0, offLo = 0, offHi = 0,
            strideLo = 0, strideHi = 0, ready = 12)=>
            checked(kernel.get_stream(head, unsigned(id), unsigned(index), unsigned(lo),
                unsigned(hi), unsigned(offLo), unsigned(offHi), unsigned(strideLo),
                unsigned(strideHi), unsigned(ready)), id, 101),
        /** @param {number} id */
        loss: (id, restorable = 0)=>checked(kernel.loss(head, unsigned(id),
            unsigned(restorable)), id, 3),
        /** @param {number} id @param {number} block @param {number} slot */
        block: (id, block, slot, lo = 0, hi = 0, ready = 4)=>
            checked(kernel.block_span(head, unsigned(id), unsigned(block), unsigned(slot),
                unsigned(lo), unsigned(hi), unsigned(ready)), block, slot, true),
        /** @param {number} id */
        recording: id=>checked(kernel.recording(head, unsigned(id)), id, 0),
        dispose(){
            if (head)
            {
                head = 0;
                if (records)
                {
                    run.give(records);
                }
                if (tables)
                {
                    run.give(tables);
                }
                run.give(at);
            }
        },
    };
}
