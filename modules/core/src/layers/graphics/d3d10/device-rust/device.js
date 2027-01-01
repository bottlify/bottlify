/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferReaching } from '@bottlify/cellar';
import { rustModule } from '../../../../system/rust-module.js';
import { RESOURCES_32, RESOURCES_64 } from '../resources-rust/resources.bytes.js';
import { DEVICE10_32, DEVICE10_64 } from './device.bytes.js';

/** @typedef {[lo: number, hi: number, bytes: number]} Span */
/** @typedef {[...Span, ...Span]} Pair */
/** @typedef {(word: number) => number} Owner */
/** @typedef {Pick<import('@bottlify/cellar').MemoryHandle, 'place' | 'memory' | 'give'>} Run */
/** @typedef {ReturnType<typeof import('../resources-rust/resources.js').createResources>} Pool */
/** @typedef {Pick<Pool, 'word'>} Resources */
/** @typedef {{ slots?: number, places?: number, journal?: number, flags?: number,
 *     tier?: number, rg11?: number }} Setup */
/** @typedef {{
 *     family: (format: number) => number,
 *     unit_bytes: (format: number) => number,
 *     quality_levels: (format: number, samples: number) => number,
 *     check_format: (w: number, f: number, tier: number, rg: number, ...out: Span) => number
 * }} Formats */
/** @typedef {{
 *     room_bytes: (slots: number, places: number, journal: number) => number,
 *     open: (w: number, n: number, resources: number, slots: number, places: number,
 *         journal: number, flags: number, ...caps: Span) => number,
 *     close: Owner, last_id: Owner, pipeline_words: () => number, formats: () => number,
 *     object_ref: (w: number, id: number, op: number) => number,
 *     describe: (w: number, id: number, face: number, ...out: Span) => number,
 *     property: (w: number, ctx: number, op: number, x: number, y: number) => number
 * }} Device */
/** @typedef {{
 *     create_state: (w: number, kind: number, ...input: Span) => number,
 *     create_layout: (w: number, count: number, inputs: number, ...input: Span) => number,
 *     create_shader: (w: number, stage: number, so: number, ...ranges: Pair) => number,
 *     create_linkage: Owner, create_context: (w: number, flags: number) => number,
 *     create_saved: (w: number, face: number, want: number, ...args: [...Span, number]) => number,
 *     swap_saved: (w: number, next: number, want: number) => number
 * }} Objects */
/** @typedef {{
 *     create_query: (w: number, k: number, flags: number, pred: number, want: number) => number,
 *     query_reply: (w: number, id: number, measurement: number, ...input: Span) => number,
 *     get_data: (w: number, id: number, asked: number, flags: number, ...out: Span) => number,
 *     mask_bytes: () => number, create_block: (w: number, ...input: Span) => number,
 *     block: (w: number, id: number, op: number) => number,
 *     combine: (w: number, op: number, ...args: [...Span, ...Pair]) => number,
 *     mask: (w: number, op: number, t: number, i: number, n: number, ...dst: Span) => number
 * }} Queries */
/** @typedef {{
 *     set_slots: (w: number, ctx: number, k: number, start: number, count: number,
 *         extra: number, ...ranges: Pair) => number,
 *     read_slots: (w: number, ctx: number, k: number, start: number, count: number,
 *         extra: number, ...out: Span) => number,
 *     command: (w: number, ctx: number, op: number, ...args: [...Pair, number, number]) => number,
 *     required: (w: number, ctx: number, op: number, count: number, extra: number) => number
 * }} Pipeline */
/** @typedef {{
 *     finish: (w: number, ctx: number, restore: number, ...out: Span) => number,
 *     execute: (w: number, ctx: number, list: number, restore: number,
 *         ...args: [...Span, number, number]) => number,
 *     held: (w: number, id: number, revision: number) => number,
 *     ack: (w: number, id: number, count: number) => number,
 *     pass_request: (w: number, id: number, index: number, ...out: Span) => number
 * }} Records */
/** @typedef {{
 *     validate_ten: (driver: number, soft: number, flags: number, sdk: number,
 *         level: number) => number,
 *     validate_eleven: (w: number, adapter: number, driver: number, soft: number,
 *         flags: number, want: number, count: number, ...ranges: Pair) => number,
 *     swap_chain: (effect: number, count: number, samples: number, window: number) => number,
 *     back_buffer: (e: number, n: number, i: number, usage: number, what: number) => number
 * }} Validation */
/** @typedef {{
 *     check_feature: (w: number, f: number, format: number, asked: number,
 *         ...out: Span) => number,
 *     capability: (w: number, f: number, format: number, samples: number, asked: number,
 *         ...out: Span) => number }} Capabilities */
/** @typedef {{
 *     apply_block: (w: number, id: number, ...out: Span) => number,
 *     checked_command: Pipeline['command'],
 *     swap_context: (w: number, ctx: number, next: number, want: number) => number,
 *     create_so_shader: (w: number, passes: number, serial: number, ...ranges: Pair) => number,
 *     linked_request: (w: number, batch: number, index: number, ...ranges: Pair) => number,
 *     resource_call: (w: number, batch: number, index: number, step: number,
 *         ...out: Span) => number
 * }} Playback */
/** @typedef {{
 *     effect_bytes: (w: number, ...input: Span) => number,
 *     apply_effect: (w: number, ctx: number, ...ranges: Pair) => number,
 *     effect_refs: (w: number, ...input: Span) => number
 * }} Effects */
/** @typedef {{
 *     own_recording: Owner, pending_batch: Owner,
 *     replay_cursor: (w: number, batch: number, ...out: Span) => number,
 *     replay: (w: number, batch: number, index: number, step: number, phase: number,
 *         ...args: [...Span, number]) => number,
 *     shader_request: (w: number, batch: number, index: number, stage: number,
 *         ...out: Span) => number,
 *     draw_record: (w: number, batch: number, index: number, ...ranges: Pair) => number
 * }} Recording */
/** @typedef {Device & Objects & Queries & Pipeline & Records & Validation & Capabilities
 *     & Playback & Effects & Recording} Kernel */

/** @type {Setup} */
const DEFAULTS = Object.freeze({});

/**
 * @param {Run} run @param {Pool} resources @param {Setup} [options]
 */
export function createRecorder10(run, resources, options = DEFAULTS){
    if (resources.api.request_bytes() !== 64)
    {
        throw new Error('d3d10: incompatible resource request size');
    }
    const device = createDevice10(run, resources, options);
    if (device.api.own_recording(device.word) !== 0)
    {
        device.release();
        throw new Error('d3d10: cannot address the resource request');
    }
    // cold: return the original setup object with its direct Wasm exports.
    return device;
}

/**
 * Cold setup only. The stateless resource instance addresses the existing owner's words.
 * @param {Run} run @param {Resources} resources @param {Setup} [options]
 */
export function createDevice10(run, resources, options = DEFAULTS){
    const { slots = 256, places = 5, journal = 65536, flags = 0, tier = 2, rg11 = 1 } = options;
    const raw = rustModule(run.memory, RESOURCES_32, RESOURCES_64);
    const formats = /** @type {Formats} */ (/** @type {unknown} */ (raw));
    // cold: only the raw Wasm function is linked. The JS owner method binds its own word.
    const module = rustModule(run.memory, DEVICE10_32, DEVICE10_64, {
        reference: /** @type {() => void} */ (raw.reference),
    });
    const api = /** @type {Kernel} */ (/** @type {unknown} */ (module));
    const bytes = api.room_bytes(slots, places, journal);
    const owner = resources.word;
    if (!bytes || !owner || tier > 2 || rg11 > 1
        || [slots, places, journal, flags, tier, rg11, owner].some(v=>v !== (v >>> 0)))
    {
        throw new RangeError('d3d10: invalid device limits or resource owner');
    }
    const at = run.place(bytes, { name: 'dxdev' });
    const word = at / 4;
    try
    {
        if (!word || word !== (word >>> 0))
        {
            throw new RangeError('d3d10: invalid device placement');
        }
        const count = api.formats();
        const caps = run.place(count * 16, { name: 'dxcaps' });
        try
        {
            // cold: freeze adapter capabilities once using the existing format rules.
            const memory = bufferReaching(run.memory, caps + count * 16);
            const table = new Uint32Array(memory, caps, count * 4);
            for (let f = 0; f < count; f++)
            {
                const dst = caps + f * 16;
                const hr = formats.check_format(owner, f, tier, rg11,
                    dst >>> 0, Math.floor(dst / 2 ** 32), 4);
                if (hr !== 0 && hr !== (0x80004005 | 0))
                {
                    throw new Error('d3d10: cannot read resource capabilities');
                }
                table[4 * f + 1] = formats.quality_levels(f, 4);
                table[4 * f + 2] = formats.family(f);
                table[4 * f + 3] = formats.unit_bytes(f);
            }
            if (api.open(word, bytes, owner, slots, places, journal, flags, caps >>> 0,
                Math.floor(caps / 2 ** 32), count * 16) !== 0)
            {
                throw new Error('d3d10: cannot open device');
            }
        }
        finally
        {
            run.give(caps);
        }
    }
    catch (e){
        if (at)
        {
            run.give(at);
        }
        throw e;
    }
    let released = false;
    // cold: one setup result per device, with direct Wasm exports on the live path.
    return {
        word, bytes, api,
        release(){
            if (!released)
            {
                if (api.close(word) !== 0)
                {
                    throw new Error('d3d10: live children, outstanding work or damaged device');
                }
                released = true;
                run.give(at);
            }
        },
    };
}
