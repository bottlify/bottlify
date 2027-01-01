/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { rustModule } from '../../../../system/rust-module.js';
import { RESOURCES_32, RESOURCES_64 } from './resources.bytes.js';

/** @typedef {(word: number, id: number, index: number, boxLo: number, boxHi: number,
 *     boxBytes: number, lo: number, hi: number, bytes: number, pitch: number,
 *     slice: number) => number} Update */
/** @typedef {{
 *     room_bytes: (slots: number) => number,
 *     guest_abi: (word: number, size: number, alias: number) => number,
 *     pointer_bytes: (word: number) => number,
 *     guest_mapped_bytes: (word: number, api: number, dim: number) => number,
 *     layout_bytes: () => number, range_bytes: () => number,
 *     desc_bytes: (kind: number, api: number) => number,
 *     mapped_bytes: (api: number, dim: number) => number, span_bytes: () => number
 * }} LayoutExports */
/** @typedef {{
 *     family: (format: number) => number, unit_bytes: (format: number) => number,
 *     storage: (format: number, bind: number, options: number) => number,
 *     renderable: (code: number, tierOne: number, rg11b10: number) => number,
 *     resolvable: (code: number) => number, copy_compatible: (a: number, b: number) => number,
 *     quality_levels: (format: number, samples: number) => number
 * }} StorageExports */
/** @typedef {{
 *     check_quality: (word: number, format: number, samples: number, lo: number,
 *         hi: number, len: number) => number,
 *     check_format: (word: number, format: number, tier: number, rg11: number, lo: number,
 *         hi: number, len: number) => number,
 *     vertex_bytes: (format: number) => number, index_bytes: (format: number) => number,
 *     view_format: (format: number, requested: number, swap: number) => number,
 *     gpu_filter: (code: number) => number, texel_bytes: (code: number) => number
 * }} FormatExports */
/** @typedef {{
 *     attach_share: (word: number, id: number, key: number) => number,
 *     share_key: (word: number, id: number, nt: number, lo: number, hi: number,
 *         len: number) => number,
 *     sync_key: (word: number, id: number, device: number, op: number, lo: number,
 *         hi: number, milliseconds: number) => number
 * }} ShareExports */
/** @typedef {{
 *     revision: (word: number, id: number) => number,
 *     priority: (word: number, id: number) => number,
 *     set_priority: (word: number, id: number, priority: number) => number,
 *     set_min_lod: (word: number, id: number, value: number) => number,
 *     min_lod: (word: number, id: number) => number
 * }} PropertyExports */
/** @typedef {{
 *     map: (word: number, id: number, index: number, mode: number, flags: number,
 *         lo: number, hi: number, len: number, base: number, capacity: number,
 *         face: number) => number,
 *     mapped: (word: number, id: number, index: number) => number,
 *     unmap: (word: number, id: number, index: number, lo: number, hi: number,
 *         len: number, lend: number) => number
 * }} MapExports */
/** @typedef {{
 *     hold: (word: number, id: number, index: number, lo: number, hi: number,
 *         len: number) => number,
 *     done: (word: number, ticket: number) => number,
 *     open_dc: (word: number, id: number, discard: number, lo: number, hi: number,
 *         len: number) => number,
 *     close_dc: (word: number, id: number, lo: number, hi: number,
 *         len: number, lend: number) => number
 * }} AccessExports */
/** @typedef {{
 *     map_deferred: (word: number, context: number, id: number, mode: number, lo: number,
 *         hi: number, len: number, base: number, capacity: number) => number,
 *     unmap_deferred: (word: number, context: number, id: number, lo: number, hi: number,
 *         len: number, release: number) => number,
 *     write_mapped: (word: number, id: number, lo: number, hi: number, len: number) => number
 * }} DeferredExports */
/** @typedef {{
 *     begin_readback: (word: number, id: number, index: number) => number,
 *     pending: (word: number, id: number) => number,
 *     cancel_readback: (word: number, id: number, ticket: number) => number,
 *     readback: (word: number, id: number, index: number, boxLo: number, boxHi: number,
 *         boxBytes: number, lo: number, hi: number, len: number, pitch: number,
 *         slice: number, ticket: number) => number
 * }} ReadbackExports */
/** @typedef {{
 *     read_rows: Update, upload_rows: Update,
 *     write_spans: (word: number, id: number, index: number, lo: number, hi: number,
 *         len: number, count: number, outLo: number, outHi: number, bytes: number) => number,
 *     copy_from_gpu: (word: number, dst: number, to: number, x: number, y: number, z: number,
 *         src: number, from: number, lo: number, hi: number, len: number, ticket: number,
 *         version: number, srcLo: number, srcHi: number, bytes: number, pitch: number,
 *         slice: number) => number
 * }} RowExports */
/** @typedef {{
 *     resolve: (word: number, dst: number, to: number, src: number, from: number,
 *         format: number, dstVersion: number, srcVersion: number, lo: number, hi: number,
 *         len: number, pitch: number) => number,
 *     gpu_mips: (word: number, view: number, version: number, lo: number,
 *         hi: number, len: number) => number
 * }} FilterExports */
/** @typedef {{
 *     clear_value: (word: number, format: number, float: number, texel: number,
 *         lo: number, hi: number, len: number, outLo: number, outHi: number,
 *         bytes: number) => number,
 *     clear_uav: (word: number, view: number, float: number, lo: number,
 *         hi: number, len: number) => number
 * }} ClearExports */
/** @typedef {{
 *     counter: (word: number, view: number, op: number, value: number) => number,
 *     hidden_count: (word: number, view: number) => number,
 *     copy_count: (word: number, dst: number, offset: number, view: number, version: number,
 *         lo: number, hi: number, len: number) => number
 * }} CounterExports */
/** @typedef {{
 *     open: (word: number, bytes: number, slots: number, api: number, level: number,
 *         options: number, lo: number, hi: number, size: number) => number,
 *     required: (word: number, dim: number, lo: number, hi: number, len: number,
 *         index: number, pitch: number, slice: number) => number,
 *     create: (word: number, dim: number, lo: number, hi: number, len: number,
 *         base: number, capacity: number, initLo: number, initHi: number,
 *         initBytes: number, count: number) => number
 * }} CreationExports */
/** @typedef {{
 *     last_id: (word: number) => number, children: (word: number) => number,
 *     held: (word: number, kind: number, field: number) => number,
 *     view: (word: number, id: number, kind: number, lo: number, hi: number,
 *         bytes: number) => number,
 *     describe: (word: number, id: number, what: number, index: number, lo: number,
 *         hi: number, len: number) => number,
 *     reference: (word: number, id: number, op: number) => number
 * }} ObjectExports */
/** @typedef {{
 *     update: Update,
 *     update_bytes: (word: number, id: number, index: number, boxLo: number, boxHi: number,
 *         boxBytes: number, pitch: number, slice: number) => number,
 *     copy_resource: (word: number, dst: number, src: number) => number,
 *     copy_region: (word: number, dst: number, to: number, x: number, y: number, z: number,
 *         src: number, from: number, lo: number, hi: number, bytes: number) => number,
 *     generate_mips: (word: number, view: number) => number
 * }} TransferExports */
/** @typedef {{
 *     initial_bytes: (word: number) => number,
 *     initial_requests: (word: number, dim: number, lo: number, hi: number, bytes: number,
 *         tableLo: number, tableHi: number, size: number, count: number, outLo: number,
 *         outHi: number, room: number) => number,
 *     guest_desc: (word: number, id: number, face: number, lo: number, hi: number,
 *         room: number) => number,
 *     view_access: (word: number, id: number, index: number, plane: number) => number
 * }} GuestExports */
/** @typedef {{
 *     request_bytes: () => number,
 *     next_upload: (word: number, id: number) => number,
 *     uploaded: (word: number, id: number, index: number, version: number) => number,
 *     gpu_written: (word: number, id: number, index: number, version: number) => number
 * }} StreamExports */
/** @typedef {LayoutExports & StorageExports & FormatExports & ShareExports & PropertyExports
 *     & MapExports & AccessExports & DeferredExports & ReadbackExports & RowExports
 *     & FilterExports & ClearExports & CounterExports & CreationExports & ObjectExports
 *     & TransferExports & StreamExports & GuestExports} Kernel */

/**
 * One engine thread's owner. The caller lends a dedicated pool for the owner's lifetime.
 * Only the table is placed here. Calls take i32 words and the min LOD is an f32.
 *
 * @param {Pick<import('@bottlify/cellar').MemoryHandle, 'place' | 'memory' | 'give'>} run
 * @param {{ slots: number, api: number, level: number, options?: number,
 *     pool: number, size: number, pointerSize?: number, guestPool?: number,
 *     onUnsupported?: (view: number) => void }} setup
 */
export function createResources(run, setup){
    const { slots, api, level, options = 0, pool, size, onUnsupported } = setup;
    const { pointerSize, guestPool = 0 } = setup;
    const kernel = /** @type {Kernel} */ (/** @type {unknown} */ (
        rustModule(run.memory, RESOURCES_32, RESOURCES_64)));
    const tableBytes = kernel.room_bytes(slots);
    if (!tableBytes || slots !== (slots >>> 0) || size !== (size >>> 0) || !size
        || api !== (api >>> 0) || level !== (level >>> 0) || options !== (options >>> 0)
        || !Number.isSafeInteger(pool) || pool <= 0
        || (pointerSize !== undefined && pointerSize !== 4 && pointerSize !== 8)
        || guestPool !== (guestPool >>> 0) || (guestPool !== 0 && pointerSize !== 4))
    {
        throw new RangeError('Invalid Direct3D resource setup');
    }
    const at = run.place(tableBytes, { name: 'dxres' });
    let word = at / 4;
    if (!word || word !== (word >>> 0) || kernel.open(word, tableBytes, slots, api, level,
        options, pool >>> 0, Math.floor(pool / 2 ** 32), size) !== 0
        || (pointerSize !== undefined && kernel.guest_abi(word, pointerSize, guestPool) !== 0))
    {
        if (at)
        {
            run.give(at);
        }
        throw new Error('Direct3D resource placement refused');
    }
    // cold: one interface per owner at setup. Saved entries pass word zero after disposal.
    return {
        get word(){
            return word;
        },
        bytes: tableBytes,
        layoutBytes: kernel.layout_bytes(),
        rangeBytes: kernel.range_bytes(),
        family: kernel.family,
        unitBytes: kernel.unit_bytes,
        storage: kernel.storage,
        renderable: kernel.renderable,
        resolvable: kernel.resolvable,
        copyCompatible: kernel.copy_compatible,
        qualityLevels: kernel.quality_levels,
        vertexBytes: kernel.vertex_bytes,
        indexBytes: kernel.index_bytes,
        viewFormat: kernel.view_format,
        gpuFilter: kernel.gpu_filter,
        texelBytes: kernel.texel_bytes,
        pointerBytes: kernel.pointer_bytes(word),
        /** @param {number} face @param {number} dim */
        mappedBytes: (face, dim)=>kernel.guest_mapped_bytes(word, face, dim),
        api: kernel,
        spanBytes: kernel.span_bytes(),
        /** @param {number} format @param {number} samples @param {number} lo
         * @param {number} hi @param {number} len */
        checkQuality: (format, samples, lo, hi, len)=>
            kernel.check_quality(word, format, samples, lo, hi, len),
        /** @param {number} format @param {number} tier @param {number} rg11
         * @param {number} lo @param {number} hi @param {number} len */
        checkFormat: (format, tier, rg11, lo, hi, len)=>
            kernel.check_format(word, format, tier, rg11, lo, hi, len),
        /** @param {number} kind */
        descBytes: kind=>kernel.desc_bytes(kind, api),
        /** @param {number} dim @param {number} lo @param {number} hi @param {number} len */
        required: (dim, lo, hi, len, index = -1, pitch = 0, slice = 0)=>
            kernel.required(word, dim, lo, hi, len, index, pitch, slice) >>> 0,
        /** @param {number} dim @param {number} lo @param {number} hi @param {number} len
         * @param {number} base @param {number} capacity */
        create: (dim, lo, hi, len, base, capacity, initLo = 0, initHi = 0, initBytes = 0,
            count = 0)=>
            kernel.create(word, dim, lo, hi, len, base, capacity, initLo, initHi, initBytes, count),
        lastId: ()=>kernel.last_id(word),
        children: ()=>kernel.children(word),
        /** @param {number} kind @param {number} field */
        held: (kind, field)=>kernel.held(word, kind, field) >>> 0,
        /** @param {number} id @param {number} kind */
        view: (id, kind, lo = 0, hi = 0, len = 0)=>kernel.view(word, id, kind, lo, hi, len),
        /** @param {number} id @param {number} what @param {number} index
         * @param {number} lo @param {number} hi @param {number} len */
        describe: (id, what, index, lo, hi, len)=>
            kernel.describe(word, id, what, index, lo, hi, len),
        /** @param {number} id @param {number} op */
        reference: (id, op)=>kernel.reference(word, id, op),
        /** @param {number} id @param {number} priority */
        setPriority: (id, priority)=>kernel.set_priority(word, id, priority),
        /** @param {number} id */
        priority: id=>kernel.priority(word, id) >>> 0,
        /** @param {number} id @param {number} key */
        attachShare: (id, key)=>kernel.attach_share(word, id, key),
        /** @param {number} id @param {number} nt @param {number} lo
         * @param {number} hi @param {number} len */
        shareKey: (id, nt, lo, hi, len)=>kernel.share_key(word, id, nt, lo, hi, len),
        /** @param {number} id @param {number} device @param {number} op
         * @param {number} lo @param {number} hi */
        syncKey: (id, device, op, lo, hi, milliseconds = 0)=>
            kernel.sync_key(word, id, device, op, lo, hi, milliseconds),
        /** @param {number} id */
        revision: id=>kernel.revision(word, id) >>> 0,
        /** @param {number} id @param {number} value */
        setMinLod: (id, value)=>kernel.set_min_lod(word, id, value),
        /** @param {number} id */
        minLod: id=>kernel.min_lod(word, id),
        /** @param {number} id @param {number} index @param {number} mode @param {number} flags
         * @param {number} lo @param {number} hi @param {number} len */
        map: (id, index, mode, flags, lo, hi, len, base = 0, capacity = 0, face = 0)=>
            kernel.map(word, id, index, mode, flags, lo, hi, len, base, capacity, face),
        /** @param {number} id @param {number} index */
        mapped: (id, index)=>kernel.mapped(word, id, index),
        /** @param {number} id @param {number} index */
        unmap: (id, index, lo = 0, hi = 0, len = 0, lend = 0)=>
            kernel.unmap(word, id, index, lo, hi, len, lend),
        /** @param {number} id @param {number} index @param {number} lo
         * @param {number} hi @param {number} len */
        hold: (id, index, lo, hi, len)=>kernel.hold(word, id, index, lo, hi, len),
        /** @param {number} ticket */
        done: ticket=>kernel.done(word, ticket),
        /** @param {number} id @param {number} discard @param {number} lo
         * @param {number} hi @param {number} len */
        openDC: (id, discard, lo, hi, len)=>kernel.open_dc(word, id, discard, lo, hi, len),
        /** @param {number} id */
        closeDC: (id, lo = 0, hi = 0, len = 0, lend = 0)=>
            kernel.close_dc(word, id, lo, hi, len, lend),
        /** @param {number} context @param {number} id @param {number} mode @param {number} lo
         * @param {number} hi @param {number} len */
        mapDeferred: (context, id, mode, lo, hi, len, base = 0, capacity = 0)=>
            kernel.map_deferred(word, context, id, mode, lo, hi, len, base, capacity),
        /** @param {number} context @param {number} id @param {number} lo
         * @param {number} hi @param {number} len */
        unmapDeferred: (context, id, lo, hi, len, release = 0)=>
            kernel.unmap_deferred(word, context, id, lo, hi, len, release),
        /** @param {number} id @param {number} index */
        beginReadback: (id, index)=>kernel.begin_readback(word, id, index),
        /** @param {number} id */
        pending: id=>kernel.pending(word, id),
        /** @param {number} id @param {number} ticket */
        cancelReadback: (id, ticket)=>kernel.cancel_readback(word, id, ticket),
        /** @param {number} id @param {number} index @param {number} boxLo
         * @param {number} boxHi @param {number} boxBytes @param {number} lo
         * @param {number} hi @param {number} len @param {number} pitch @param {number} slice
         * @param {number} ticket */
        readback: (id, index, boxLo, boxHi, boxBytes, lo, hi, len, pitch, slice, ticket)=>
            kernel.readback(word, id, index, boxLo, boxHi, boxBytes, lo, hi, len,
                pitch, slice, ticket),
        /** @param {number} id @param {number} index @param {number} boxLo
         * @param {number} boxHi @param {number} boxBytes @param {number} lo
         * @param {number} hi @param {number} len @param {number} pitch @param {number} slice */
        readRows: (id, index, boxLo, boxHi, boxBytes, lo, hi, len, pitch, slice)=>
            kernel.read_rows(word, id, index, boxLo, boxHi, boxBytes, lo, hi, len, pitch, slice),
        /** @param {number} id @param {number} index @param {number} boxLo
         * @param {number} boxHi @param {number} boxBytes @param {number} lo
         * @param {number} hi @param {number} len @param {number} pitch @param {number} slice */
        uploadRows: (id, index, boxLo, boxHi, boxBytes, lo, hi, len, pitch, slice)=>
            kernel.upload_rows(word, id, index, boxLo, boxHi, boxBytes, lo, hi, len, pitch, slice),
        /** @param {number} id @param {number} index @param {number} lo @param {number} hi
         * @param {number} len @param {number} count @param {number} outLo
         * @param {number} outHi @param {number} bytes */
        writeSpans: (id, index, lo, hi, len, count, outLo, outHi, bytes)=>
            kernel.write_spans(word, id, index, lo, hi, len, count, outLo, outHi, bytes),
        /** @param {number} dst @param {number} to @param {number} x @param {number} y
         * @param {number} z @param {number} src @param {number} from @param {number} lo
         * @param {number} hi @param {number} len @param {number} ticket @param {number} version */
        copyFromGpu: (dst, to, x, y, z, src, from, lo, hi, len, ticket, version,
            srcLo = 0, srcHi = 0, bytes = 0, pitch = 0, slice = 0)=>
            kernel.copy_from_gpu(word, dst, to, x, y, z, src, from, lo, hi, len, ticket, version,
                srcLo, srcHi, bytes, pitch, slice),
        /** @param {number} id @param {number} lo @param {number} hi @param {number} len */
        writeMapped: (id, lo, hi, len)=>kernel.write_mapped(word, id, lo, hi, len),
        /** @param {number} dst @param {number} to @param {number} src @param {number} from
         * @param {number} format @param {number} dstVersion @param {number} srcVersion */
        resolve: (dst, to, src, from, format, dstVersion, srcVersion,
            lo = 0, hi = 0, len = 0, pitch = 0)=>
            kernel.resolve(word, dst, to, src, from, format, dstVersion, srcVersion,
                lo, hi, len, pitch),
        /** @param {number} view @param {number} version */
        gpuMips: (view, version, lo = 0, hi = 0, len = 0)=>
            kernel.gpu_mips(word, view, version, lo, hi, len),
        /** @param {number} format @param {number} float @param {number} texel
         * @param {number} lo @param {number} hi @param {number} len
         * @param {number} outLo @param {number} outHi @param {number} bytes */
        clearValue: (format, float, texel, lo, hi, len, outLo, outHi, bytes)=>
            kernel.clear_value(word, format, float, texel, lo, hi, len, outLo, outHi, bytes),
        /** @param {number} view @param {number} float @param {number} lo
         * @param {number} hi @param {number} len */
        clearUav: (view, float, lo, hi, len)=>kernel.clear_uav(word, view, float, lo, hi, len),
        /** @param {number} view */
        counter: (view, op = 0, value = 0)=>kernel.counter(word, view, op, value),
        /** @param {number} view */
        hiddenCount: view=>kernel.hidden_count(word, view) >>> 0,
        /** @param {number} dst @param {number} offset @param {number} view
         * @param {number} version */
        copyCount: (dst, offset, view, version, lo = 0, hi = 0, len = 0)=>
            kernel.copy_count(word, dst, offset, view, version, lo, hi, len),
        /** @param {number} id @param {number} index @param {number} boxLo
         * @param {number} boxHi @param {number} boxBytes @param {number} lo
         * @param {number} hi @param {number} len @param {number} pitch @param {number} slice */
        update: (id, index, boxLo, boxHi, boxBytes, lo, hi, len, pitch, slice)=>
            kernel.update(word, id, index, boxLo, boxHi, boxBytes, lo, hi, len, pitch, slice),
        /** @param {number} id @param {number} index @param {number} boxLo
         * @param {number} boxHi @param {number} boxBytes @param {number} pitch
         * @param {number} slice */
        updateBytes: (id, index, boxLo, boxHi, boxBytes, pitch, slice)=>
            kernel.update_bytes(word, id, index, boxLo, boxHi, boxBytes, pitch, slice) >>> 0,
        /** @param {number} dst @param {number} src */
        copyResource: (dst, src)=>kernel.copy_resource(word, dst, src),
        /** @param {number} dst @param {number} to @param {number} x @param {number} y
         * @param {number} z @param {number} src @param {number} from */
        copyRegion: (dst, to, x, y, z, src, from, lo = 0, hi = 0, len = 0)=>
            kernel.copy_region(word, dst, to, x, y, z, src, from, lo, hi, len),
        /** @param {number} view */
        generateMips(view){
            const result = kernel.generate_mips(word, view);
            if (result === -1)
            {
                if (!onUnsupported)
                {
                    throw new Error(`Unsupported Direct3D mip generation for view ${view}`);
                }
                onUnsupported(view);
            }
            return result;
        },
        dispose(){
            if (word)
            {
                word = 0;
                run.give(at);
            }
        },
    };
}
