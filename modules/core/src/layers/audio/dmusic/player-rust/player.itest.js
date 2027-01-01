/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { createPlayer, volumeToGain } from '../player.js';
import { PLAYER_32, PLAYER_64, SOURCE_SHA256 } from './player.bytes.js';
import { createPlayerKernel } from './player.js';

const HIGH = 2 ** 32;
const ROOM = 8192;
const LIST = ROOM + 13;
const OUT = LIST + 512;
const PCM = OUT + 129;
const SIZE = PCM + 8448;
const OBSERVER = 0xff012345;

/** @typedef {Awaited<ReturnType<typeof createMemory>>} Run */
/** @typedef {[number, number, number]} Span */
/** @typedef {ReturnType<typeof createPlayerKernel>['layout']} Layout */
/** @typedef {import('../player.js').WaveProgramItem} WaveItem */
/**
 * @typedef {WaveItem & { resource: number, address: number }} Entry
 * @typedef {{ sampleRate: number, channels: number, bitsPerSample: number, whole: boolean }} Format
 * @typedef {{ samples: Uint8Array, stride: number, at: number }} Feed
 * @typedef {{ id: number, device: number, format: Format, gain: number, dmusicFeed: Feed,
 *     entry: Entry, owner: Voice }} Track
 */
/**
 * @typedef {{ state: number, segment: number, cycle: number, startedAt: number, delayMs: number,
 *     prepareMs: number, volume: number, plays: number, notifiedStart: boolean,
 *     almostEnded: boolean, started: boolean[], tracks: Track[], onEvent: unknown,
 *     program: { items: Entry[], lengthMs: number } }} Voice
 * @typedef {{ length: number, times: number[], delay?: number, plays?: number, prepare?: number,
 *     volume?: number, late?: number, retain?: boolean, silent?: boolean, sizes?: number[],
 *     segment?: number, crossing?: boolean }} Spec
 */

/** @param {number} a @param {number} n @returns {Span} */
function span(a, n){
    return [a >>> 0, Math.floor(a / HIGH), n];
}

/** @param {number} state */
const identity = state=>(state + 0x80000000) >>> 0;

/** @param {DataView} data @param {number} at @param {Entry} entry @param {Layout} f */
function descriptor(data, at, entry, f){
    const [lo, hi, bytes] = span(entry.address, entry.samples.length);
    data.setFloat64(at + f.TIME, entry.timeMs, true);
    data.setFloat64(at + f.GAIN, entry.gain, true);
    data.setUint32(at + f.RATE, entry.sampleRate, true);
    data.setUint32(at + f.CHANNELS, entry.channels, true);
    data.setUint32(at + f.WAVE, entry.resource, true);
    data.setUint32(at + f.SAMPLES, lo, true);
    data.setUint32(at + f.SAMPLES + 4, hi, true);
    data.setUint32(at + f.BYTES, bytes, true);
    data.setUint32(at + f.GRANT, bytes, true);
}

/** The reference owns its own sample bytes and tracks. Only its callbacks consume commands. */
class Pair {
    time = 0;
    device = 41;
    capacity = 1;
    pending = 0;
    stateId = 0;
    trackId = 0xf0000000;
    serial = 0;
    status = 0;
    stopping = false;
    paused = false;
    late = 0;
    opening = false;
    retain = false;
    failOpen = -1;
    /** @type {Voice[]} */
    turns = [];
    /** @type {Voice | undefined} */
    current;
    /** @type {Track | undefined} */
    latest;
    /** @type {Set<number>} */
    seen = new Set();

    /** @param {Run} run @param {number} base */
    constructor(run, base){
        const { layout, kernel } = createPlayerKernel(run);
        this.f = layout;
        this.k = kernel;
        this.base = base;
        this.state = span(base, ROOM);
        this.out = span(base + OUT, layout.COMMAND);
        this.short = span(base + OUT, layout.COMMAND - 1);
        this.all = new Uint8Array(run.memory.buffer, base, SIZE).fill(0xbd);
        this.data = new DataView(this.all.buffer, base, SIZE);
        this.cross = base >= HIGH
            ? new Uint8Array(this.all.buffer, HIGH - 32, 192).fill(0x71)
            : this.all.subarray(0, 0);
        for (let i = 0; i < 128; i++)
        {
            this.all[PCM + i] = (i * 43 + 17) & 255;
        }
        this.all.fill(0, PCM + 128);
        this.original = this.all.slice(PCM);
        this.player = createPlayer({
            now: ()=>this.time,
            output: ()=>this.output(),
            onVoice: (voice, item)=>this.observe(voice, item),
        });
        assert.equal(kernel.init(...this.state, OBSERVER), 0);
    }

    /** @param {number} offset */
    word(offset){
        return this.data.getUint32(offset, true);
    }

    /** @returns {Voice[]} */
    voices(){
        return this.player.voices();
    }

    /** @param {number} status @param {() => number} call */
    refused(status, call){
        const before = this.all.slice();
        const edge = this.cross.slice();
        for (let attempt = 0; attempt < 2; attempt++)
        {
            assert.equal(call(), status);
            assert.deepEqual(this.all, before);
            assert.deepEqual(this.cross, edge);
        }
    }

    /**
     * @param {number} kind @param {Voice} voice @param {Entry} [entry] @param {Track} [track]
     * @param {number} [amount] @param {number} [x] @param {number} [y] @param {number} [result]
     */
    expect(kind, voice, entry, track, amount = 0, x = 0, y = 0, result = 0){
        const { f, k, state, out, short } = this;
        assert.equal(this.status, f.WORK);
        assert.equal(this.word(OUT + f.KIND), kind, 'next synchronous operation');
        const stats = this.player.diagnostics();
        const alive = this.player.playing(v=>v === voice);
        assert.equal(k.voice(...state, f.BY_ID, identity(voice.state), 0) > 0, alive);
        assert.equal(this.word(f.PLAYING), stats.playing);
        assert.equal(this.data.getFloat64(f.ENDED, true), stats.ended);
        // The observer sees the reference open already counted. Wasm counts on its reply.
        if (kind !== f.OPEN)
        {
            assert.equal(this.data.getFloat64(f.OPENED, true), stats.opened);
            assert.equal(this.data.getFloat64(f.FED_BYTES, true), stats.fedBytes);
        }
        const row = this.word(f.CURRENT);
        assert.equal(this.word(row + f.TRACKS), voice.tracks.length);
        assert.equal(this.word(row + f.NOTIFIED), +voice.notifiedStart);
        assert.equal(this.word(row + f.ALMOST_ENDED), +voice.almostEnded);
        for (const [i, started] of voice.started.entries())
        {
            assert.equal(this.word(row + f.VOICE + f.ITEM * i + f.STARTED), +started);
        }
        const want = new Uint8Array(f.COMMAND);
        const view = new DataView(want.buffer);
        const token = ++this.serial;
        view.setUint32(f.KIND, kind, true);
        view.setUint32(f.TOKEN, token, true);
        view.setUint32(f.WHO, identity(voice.state), true);
        view.setUint32(f.OBJECT, voice.state, true);
        view.setUint32(f.SOURCE, voice.segment, true);
        const at = this.stopping || kind === f.CLOCK || kind === f.RETAIN ? 0 : this.time;
        view.setFloat64(f.CLOCK_MS, at, true);
        view.setFloat64(f.PASS, voice.cycle, true);
        if (kind === f.ON_VOICE)
        {
            view.setUint32(f.CALLBACK, OBSERVER, true);
        }
        if ([f.BEGIN, f.LOOP, f.ALMOST, f.END].includes(kind))
        {
            view.setUint32(f.CALLBACK, voice.state + 101, true);
        }
        if (entry)
        {
            view.setUint32(f.WHICH, voice.program.items.indexOf(entry), true);
            view.setUint32(f.RESOURCE, entry.resource, true);
            if (track)
            {
                const [lo, hi, size] = span(entry.address, entry.samples.length);
                view.setUint32(f.HANDLE, kind === f.OPEN ? 0 : track.id, true);
                view.setUint32(f.DEVICE, track.device, true);
                view.setUint32(f.HZ, track.format.sampleRate, true);
                view.setUint32(f.LANES, track.format.channels, true);
                view.setUint16(f.BITS, track.format.bitsPerSample, true);
                view.setUint16(f.WHOLE, Number(track.format.whole), true);
                view.setFloat64(f.LEVEL, track.gain, true);
                view.setUint32(f.PCM, lo, true);
                view.setUint32(f.PCM + 4, hi, true);
                view.setUint32(f.SIZE, size, true);
                view.setUint32(f.OFFSET, track.dmusicFeed.at, true);
                view.setUint32(f.AMOUNT, amount, true);
            }
        }
        assert.deepEqual(this.all.subarray(OUT, OUT + f.COMMAND), want);
        const now = kind === f.CLOCK ? this.time : 0;
        const first = !this.seen.has(kind);
        if (first)
        {
            this.seen.add(kind);
            this.refused(f.BAD_REPLY, ()=>k.reply(...state, token - 1, kind, 0, x, y, now,
                ...out));
            this.refused(f.BAD_REPLY, ()=>k.reply(...state, token, 0, 0, x, y, now, ...out));
            this.refused(f.BUSY, ()=>k.run(...state, f.TICK, 0, 0, 0, 0, ...out));
            this.refused(f.BUSY, ()=>k.reply(...state, token, kind, f.RETRY, 0, 0, 0, ...out));
            this.refused(f.BAD_RANGE, ()=>k.reply(...state, token, kind, result, x, y, now,
                ...state));
            if (kind === f.OPEN)
            {
                this.refused(f.BAD_REPLY, ()=>k.reply(...state, token, kind, 0, 0, 0, 0,
                    ...out));
            }
            if (kind === f.CLOCK)
            {
                this.refused(f.BAD_REPLY, ()=>k.reply(...state, token, kind, 0, 1, 0, NaN,
                    ...out));
            }
        }
        if (first || result !== f.OK || token % 29 === 0)
        {
            this.refused(f.NEED_OUTPUT, ()=>k.reply(...state, token, kind, result, x, y, now,
                ...short));
        }
        this.status = k.reply(...state, token, kind, result, x, y, now, ...out);
        assert.ok(this.status >= 0, `reply to ${kind} gave ${this.status}`);
        if (this.status !== f.WORK)
        {
            assert.deepEqual(this.all.subarray(OUT, OUT + f.COMMAND), want);
        }
        if (first)
        {
            this.refused(f.BAD_REPLY, ()=>k.reply(...state, token, kind, result, x, y, now,
                ...out));
        }
    }

    output(){
        const voice = this.opening ? this.voices().at(-1) : this.turns.shift();
        assert.ok(voice);
        this.current = voice;
        if (this.opening && this.retain)
        {
            for (const entry of voice.program.items)
            {
                if (entry.resource)
                {
                    this.expect(this.f.RETAIN, voice, entry);
                }
            }
        }
        this.time += this.late;
        this.expect(this.f.CLOCK, voice, undefined, undefined, 0, this.device);
        return this.device ? this : null;
    }

    /** @param {Format} format */
    open(format){
        const owner = this.current;
        assert.ok(owner);
        const { f } = this;
        if (this.failOpen === owner.tracks.length)
        {
            const entry = owner.program.items[this.failOpen];
            const failed = { id: 0, owner, entry, format, device: this.device,
                gain: entry.gain * owner.volume,
                dmusicFeed: { samples: entry.samples, stride: entry.channels * 2, at: 0 } };
            this.expect(f.OPEN, owner, entry, failed, 0, 0, 0, f.THROW);
            throw new Error('synthetic open failure');
        }
        const pair = this;
        const track = {
            owner, format, id: ++this.trackId, device: this.device, gain: 1,
            entry: /** @type {Entry} */ (owner.program.items[0]),
            dmusicFeed: /** @type {Feed} */ ({ at: 0, stride: 0, samples: new Uint8Array(0) }),
            get capacityFrames(){ return pair.capacity; },
            pending(){
                pair.expect(f.PENDING, owner, track.entry, track, 0, pair.capacity, pair.pending);
                return pair.pending;
            },
            /** @param {Uint8Array} data */
            write(data){
                const address = pair.word(OUT + f.PCM) + HIGH * pair.word(OUT + f.PCM + 4);
                const n = pair.word(OUT + f.AMOUNT);
                const offset = pair.word(OUT + f.OFFSET);
                assert.deepEqual(new Uint8Array(pair.all.buffer, address + offset, n), data);
                const frames = Math.floor(data.length / track.dmusicFeed.stride);
                const written = track.id % 3 === 0 ? frames : track.id % 3 === 1 ? 0 : undefined;
                pair.expect(f.FEED, owner, track.entry, track, data.length, written ?? 0);
                return written;
            },
            close(){
                const cancel = pair.stopping || pair.voices().includes(owner)
                    || pair.failOpen >= 0;
                pair.expect(cancel ? f.CANCEL : f.FINISH, owner, track.entry, track);
            },
        };
        this.latest = track;
        return track;
    }

    /** @param {unknown} voice @param {WaveItem} item */
    observe(voice, item){
        assert.equal(voice, null);
        const track = this.latest;
        assert.ok(track);
        track.entry = /** @type {Entry} */ (item);
        assert.equal(track.dmusicFeed.samples, item.samples);
        assert.equal(track.dmusicFeed.stride, item.channels * 2);
        this.expect(this.f.OPEN, track.owner, track.entry, track, 0, track.id);
        this.expect(this.f.ON_VOICE, track.owner, track.entry, track);
    }

    /** @param {Spec} spec */
    start(spec){
        const { f, k, state } = this;
        const id = ++this.stateId;
        const segment = spec.segment ?? 900 + id % 3;
        const listener = spec.silent ? 0 : id + 101;
        const list = span(this.base + LIST, spec.times.length * f.DESCRIPTOR);
        /** @type {Voice | undefined} */
        let owner;
        const items = spec.times.map((timeMs, i)=>{
            const size = spec.sizes?.[i] ?? (7 * i + id) % 23;
            const resource = i % 4 === 3 ? 0 : 800 + i % 2;
            const address = spec.crossing ? HIGH - 1 + i : this.base + PCM + 25 * i;
            const samples = new Uint8Array(this.all.buffer, address, size).slice();
            /** @type {Entry} */
            const entry = {
                timeMs, resource, samples, address, channels: 1 + i % 3,
                sampleRate: 8000 + i * 777, gain: [0.125, 0, 0.63, 1][i % 4],
            };
            if (resource)
            {
                const release = ()=>{
                    const voice = owner ?? this.current;
                    assert.ok(voice);
                    this.expect(f.RELEASE, voice, entry);
                };
                entry.wave = /** @type {import('../waves.js').Wave} */ ({ release });
            }
            descriptor(this.data, LIST + f.DESCRIPTOR * i, entry, f);
            return entry;
        });
        this.opening = true;
        this.retain = !!spec.retain;
        this.late = spec.late ?? 0;
        const { delay = 0, plays = 1, volume = 1, prepare = 0, length } = spec;
        /** @param {Span} dest */
        const start = dest=>k.start(...state, identity(id), id, segment, listener, this.time,
            delay, plays, volume, prepare, length, ...list, items.length, +this.retain, ...dest);
        this.refused(f.NEED_OUTPUT, ()=>start(this.short));
        this.status = start(this.out);
        /** @param {string} kind @param {Voice} voice */
        const notify = (kind, voice)=>{
            const index = ['start', 'loop', 'almostEnd', 'end'].indexOf(kind);
            assert.ok(index >= 0);
            this.expect([f.BEGIN, f.LOOP, f.ALMOST, f.END][index], voice);
        };
        const play = ()=>this.player.start({ items, lengthMs: length }, {
            delayMs: delay, plays, volume, state: id, segment, prepareMs: prepare,
            onEvent: listener ? notify : null,
        });
        const failure = this.failOpen >= 0;
        if (failure)
        {
            assert.throws(play, /synthetic open failure/);
            this.failOpen = -1;
        }
        else
        {
            owner = play();
            assert.ok(owner);
            assert.equal(owner.state, id);
        }
        this.opening = false;
        this.late = 0;
        this.check(failure ? f.THREW : f.DONE);
        return id;
    }

    /** @param {number} action @param {number} [select] @param {number} [target] */
    call(action, select = 0, target = 0){
        const { f, k, state } = this;
        const one = action === f.ADVANCE;
        /** @param {Span} dest */
        const run = dest=>k.run(...state, action, select, target, one ? this.device : 0,
            one ? this.time : 0, ...dest);
        this.refused(f.NEED_OUTPUT, ()=>run(this.short));
        this.status = run(this.out);
        if (one)
        {
            const voice = this.voices().find(v=>identity(v.state) === target);
            assert.ok(voice);
            this.current = voice;
            this.player.advance(voice, this.device ? this : null);
        }
        else if (action === f.TICK && !this.paused)
        {
            this.turns = this.voices();
            if (this.failOpen >= 0)
            {
                assert.throws(()=>this.player.tick(), /synthetic open failure/);
                this.failOpen = -1;
                this.check(f.THREW);
                return;
            }
            this.player.tick();
            assert.equal(this.turns.length, 0);
        }
        else if (action === f.STOP)
        {
            this.stopping = true;
            if (select === f.ALL)
            {
                this.player.stopAll();
            }
            else if (select === f.BY_ID)
            {
                this.player.stop(this.voices().find(v=>identity(v.state) === target));
            }
            else
            {
                this.player.stopWhere(v=>select === f.BY_STATE ? v.state === target
                    : select === f.BY_SEGMENT ? v.segment === target
                        : v.segment === target || v.state === target);
            }
            this.stopping = false;
        }
        else if (action === f.DISCARD)
        {
            this.player.discard();
        }
        else if (action === f.PAUSE || action === f.RESUME)
        {
            this.paused = action === f.PAUSE;
        }
        this.check();
    }

    /** @param {number} time @param {number} [device] */
    tick(time, device = 41){
        this.time = time;
        this.device = device;
        this.call(this.f.TICK);
    }

    /** @param {number} [answer] */
    check(answer = 0){
        const { k, f, all, state, data } = this;
        assert.equal(this.status, answer);
        const stats = this.player.diagnostics();
        assert.equal(data.getFloat64(f.OPENED, true), stats.opened);
        assert.equal(data.getFloat64(f.FED_BYTES, true), stats.fedBytes);
        assert.equal(data.getFloat64(f.ENDED, true), stats.ended);
        assert.equal(this.word(f.PLAYING), stats.playing);
        assert.equal(this.word(f.PAUSED), +this.paused);
        assert.equal(this.word(f.SERIAL), this.serial);
        assert.equal(this.word(f.WAIT), 0);
        const rows = new Uint8Array(ROOM - f.HEADER);
        const view = new DataView(rows.buffer);
        let cursor = 0;
        const voices = this.voices();
        for (const [ordinal, voice] of voices.entries())
        {
            const { items, lengthMs } = voice.program;
            const id = identity(voice.state);
            const offset = f.HEADER + cursor;
            assert.equal(k.voice(...state, f.ALL, 0, ordinal), offset);
            assert.equal(k.voice(...state, f.BY_ID, id, 0), offset);
            assert.equal(k.voice(...state, f.BY_STATE, voice.state, 0), offset);
            const earlier = voices.slice(0, ordinal).filter(v=>v.segment === voice.segment);
            assert.equal(k.voice(...state, f.BY_SEGMENT, voice.segment, earlier.length), offset);
            assert.equal(k.voice(...state, f.BY_OBJECT, voice.state, 0), offset);
            assert.equal(this.player.playing(v=>v === voice), true);
            view.setUint32(cursor + f.ID, id, true);
            view.setUint32(cursor + f.STATE, voice.state, true);
            view.setUint32(cursor + f.SEGMENT, voice.segment, true);
            view.setUint32(cursor + f.LISTENER, voice.onEvent ? voice.state + 101 : 0, true);
            view.setUint32(cursor + f.COUNT, items.length, true);
            view.setUint32(cursor + f.HELD, items.length, true);
            view.setUint32(cursor + f.TRACKS, voice.tracks.length, true);
            view.setUint32(cursor + f.NOTIFIED, +voice.notifiedStart, true);
            view.setUint32(cursor + f.ALMOST_ENDED, +voice.almostEnded, true);
            view.setFloat64(cursor + f.STARTED_AT, voice.startedAt, true);
            view.setFloat64(cursor + f.DELAY, voice.delayMs, true);
            view.setFloat64(cursor + f.PREPARE, voice.prepareMs, true);
            view.setFloat64(cursor + f.VOLUME, voice.volume, true);
            view.setFloat64(cursor + f.PLAYS, voice.plays, true);
            view.setFloat64(cursor + f.LENGTH, lengthMs, true);
            view.setFloat64(cursor + f.CYCLE, voice.cycle, true);
            cursor += f.VOICE;
            for (const [i, entry] of items.entries())
            {
                const at = cursor + i * f.ITEM;
                descriptor(view, at, entry, f);
                view.setUint32(at + f.STARTED, +voice.started[i], true);
                const pcm = new Uint8Array(all.buffer, entry.address, entry.samples.length);
                assert.deepEqual(pcm, entry.samples);
            }
            for (const [i, track] of voice.tracks.entries())
            {
                const index = items.indexOf(track.entry);
                const at = cursor + index * f.ITEM;
                view.setUint32(cursor + i * f.ITEM + f.ORDER, index, true);
                view.setUint32(at + f.POSITION, i + 1, true);
                view.setUint32(at + f.TRACK, track.id, true);
                view.setUint32(at + f.MIXER, track.device, true);
                view.setUint32(at + f.AT, track.dmusicFeed.at, true);
            }
            cursor += items.length * f.ITEM;
        }
        assert.equal(k.voice(...state, f.ALL, 0, voices.length), 0);
        assert.equal(k.voice(...state, f.BY_ID, 1, 0), 0);
        assert.equal(this.player.playing(v=>identity(v.state) === 1), false);
        assert.equal(this.word(f.USED), f.HEADER + cursor);
        assert.deepEqual(all.subarray(f.HEADER, ROOM), rows);
        assert.deepEqual(all.subarray(PCM), this.original);
        assert.equal(all[OUT - 1], 0xbd);
        assert.equal(all[OUT + f.COMMAND], 0xbd);
    }
}

/** @param {Pair} s */
function sequence(s){
    const { f } = s;
    s.tick(2 ** 34 + 0.125);
    const origin = s.time;
    s.start({ times: [], length: 0 });
    s.start({ times: [0, -1], length: -1, plays: Infinity, retain: true });
    s.start({ times: [0], length: 0.125, delay: -2, prepare: -1, late: 0.25 });
    s.start({ times: [0], length: 0.125, plays: 0, prepare: 1 });
    s.tick(origin + 0.375);
    s.capacity = 2;
    s.pending = 2;
    const id = s.start({ times: [3, 0, 0, 1, 10], sizes: [13, 9, 0, 3, 8],
        length: 10, delay: 2, plays: 3, volume: 0.23, prepare: 4, retain: true });
    const base = s.time + 2;
    s.tick(base - 0.125);
    s.tick(base);
    s.pending = 1;
    s.tick(base + 1, 19);
    s.tick(base + 3);
    s.pending = 0;
    s.tick(base + 3, 0);
    s.tick(base + 3);
    s.tick(base + 20);
    s.tick(base + 26);
    s.tick(base + 27);
    s.tick(base + 10);
    s.tick(base + 15);
    s.tick(base + 29);
    s.tick(base + 30);
    s.call(f.STOP, f.BY_ID, identity(id));
    s.device = 0;
    s.start({ length: 1, times: [0, 0.5], plays: Infinity });
    s.tick(base + 30.5);
    s.call(f.PAUSE);
    s.tick(base + 31.25);
    s.call(f.RESUME);
    s.tick(base + 31.25);
    s.time = base + 2 ** 33;
    s.call(f.ADVANCE, f.BY_ID, identity(s.voices()[0].state));
    s.call(f.STOP);
    s.capacity = 0;
    s.pending = 300;
    s.start({ times: [0], length: 8, sizes: [8195], plays: -1 });
    assert.equal(s.voices()[0].tracks[0].dmusicFeed.at, 8192);
    s.tick(s.time);
    s.tick(s.time + 8);
    s.start({ times: [0, 1], length: 2, delay: 0.125, plays: Infinity, prepare: 100 });
    s.tick(s.time + 2 ** 34);
    s.call(f.STOP);
    s.capacity = 1;
    s.pending = 0;
    s.start({ times: [0, 4], length: 50, segment: 707 });
    s.failOpen = 1;
    s.start({ times: [0, 0, 0], length: 4, retain: true });
    s.start({ times: [0, 0.5], length: 3, segment: 708, silent: true });
    s.start({ times: [0], length: 50, segment: 707, delay: 10 });
    s.call(f.STOP, f.BY_OBJECT, 707);
    s.tick(s.time + 3);
    assert.equal(s.voices().length, 0);
    s.start({ times: [0, 1, 1], length: 10, plays: NaN });
    s.start({ times: [1], length: 4 });
    s.failOpen = 1;
    s.tick(s.time + 1);
    s.tick(s.time);
    s.call(f.STOP);
    s.start({ times: [0, 3], length: 6 });
    s.call(f.DISCARD);
    assert.deepEqual([...s.seen].sort((a, b)=>a - b),
        [f.CLOCK, f.BEGIN, f.LOOP, f.ALMOST, f.END, f.OPEN, f.ON_VOICE, f.PENDING,
            f.FEED, f.FINISH, f.CANCEL, f.RELEASE, f.RETAIN]);
}

/** @param {Pair} s @param {number} seed */
function differential(s, seed){
    const { f } = s;
    /** @param {number} n */
    const pick = n=>{
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return Math.floor(seed / HIGH * n);
    };
    for (let turn = 0; turn < 220; turn++)
    {
        const voices = s.voices();
        const roll = pick(20);
        s.time += (pick(27) - 7) / 4;
        s.device = [0, 3, 9, 9][pick(4)];
        s.capacity = [0, 1, 2, 4, 0xffffffff][pick(5)];
        s.pending = pick(6);
        if (!voices.length || (roll < 6 && voices.length < 9))
        {
            s.start({
                length: [0, 0.125, 3, 8.75, 12, 100][pick(6)],
                times: Array.from({ length: pick(6) }, ()=>pick(3) ? (pick(31) - 5) / 4 : 0),
                delay: pick(7) - 2, prepare: pick(9) - 1,
                plays: [1, 2, 3, 1.5, Infinity][pick(5)],
                volume: pick(301) / 200, late: pick(5) / 8,
                retain: !!pick(2), silent: !pick(3),
            });
            continue;
        }
        const v = voices[pick(voices.length)];
        if (roll < 13)
        {
            s.late = pick(4) / 8;
            s.call(f.TICK);
            s.late = 0;
        }
        else if (roll < 15)
        {
            s.call(f.ADVANCE, f.BY_ID, identity(v.state));
        }
        else if (roll === 15)
        {
            s.call(f.STOP, f.BY_ID, identity(v.state));
        }
        else if (roll === 16)
        {
            s.call(f.STOP, f.BY_STATE, v.state);
        }
        else if (roll === 17)
        {
            s.call(f.STOP, f.BY_SEGMENT, v.segment);
        }
        else if (roll === 18)
        {
            s.call(f.STOP, f.BY_OBJECT, pick(2) ? v.segment : v.state);
        }
        else
        {
            s.call(pick(2) ? f.DISCARD : f.STOP);
        }
    }
    s.call(f.STOP);
}

/** @param {Pair} s */
function refusals(s){
    const { k, f, base, data, state, out } = s;
    const [lo, hi] = state;
    assert.equal(k.state_bytes(0, 0), f.HEADER);
    assert.equal(k.state_bytes(4, 7), f.HEADER + 4 * f.VOICE + 7 * f.ITEM);
    assert.equal(k.state_bytes(0xffffffff, 0xffffffff), f.BAD_RANGE);
    s.refused(f.NEED_STATE, ()=>k.init(lo, hi, f.HEADER - 1, 0));
    s.refused(f.BAD_RANGE, ()=>k.init(0, 0, ROOM, 0));
    s.refused(f.BAD_RANGE, ()=>k.init(0xfffffff0, 0xffffffff, ROOM, 0));
    s.refused(f.BAD_RANGE, ()=>k.init(lo, 0xffffffff, ROOM, 0));
    s.refused(f.NEED_STATE, ()=>k.voice(lo, hi, ROOM - 1, 0, 0, 0));
    s.refused(f.BAD_REPLY, ()=>k.reply(...state, s.serial, f.FEED, 0, 0, 0, 0, ...out));
    s.refused(f.INVALID, ()=>k.voice(...state, 999, 0, 0));
    s.refused(f.INVALID, ()=>k.run(...state, f.START, 0, 0, 0, 0, ...out));
    s.refused(f.INVALID, ()=>k.run(...state, f.ADVANCE, f.BY_ID, 1, 0, 0, ...out));
    const list = span(base + LIST, 2 * f.DESCRIPTOR);
    /** @param {Span} [src] @param {Span} [dst] @param {number} [id] @param {number} [n] */
    const play = (src = list, dst = out, id = 777, n = 2)=>k.start(...state,
        id, 1, 1, 0, 0, 0, 1, 1, 0, 10, ...src, n, 0, ...dst);
    s.refused(f.FULL, ()=>play(list, out, 777, 0xffffffff));
    s.refused(f.INVALID, ()=>play(list, out, 0));
    s.refused(f.BAD_RANGE, ()=>play(state));
    s.refused(f.BAD_RANGE, ()=>play(list, span(base + ROOM - 1, 128)));
    s.refused(f.BAD_RANGE, ()=>play(list, span(base + LIST + list[2] - 1, 128)));
    s.refused(f.BAD_RANGE, ()=>play([0xffffffff, 0xffffffff, 100]));
    s.refused(f.NEED_ITEMS, ()=>play(span(base + LIST, list[2] - 1)));
    s.refused(f.NEED_ITEMS, ()=>play([0, 0, 0]));
    s.device = 41;
    s.capacity = 1;
    s.pending = 0;
    const id = s.start({ times: [0, 0], length: 10, sizes: [9, 17] });
    s.refused(f.DUPLICATE, ()=>play(list, out, identity(id)));
    const second = LIST + f.DESCRIPTOR;
    const field = second + f.GRANT;
    data.setUint32(field, 16, true);
    s.refused(f.NEED_PCM, ()=>play());
    data.setUint32(field, 17, true);
    data.setUint32(second + f.CHANNELS, 0, true);
    s.refused(f.INVALID, ()=>play());
    data.setUint32(second + f.CHANNELS, 2, true);
    const saved = s.all.slice(second, second + f.DESCRIPTOR);
    const bad = [state, out, span(base - 16, 17), span(HIGH * 0xffffffff, 17)];
    if (!hi)
    {
        bad.push([base + PCM, 1, 17]);
    }
    for (const [low, high] of bad)
    {
        data.setUint32(second + f.SAMPLES, low, true);
        data.setUint32(second + f.SAMPLES + 4, high, true);
        s.refused(f.BAD_RANGE, ()=>play());
    }
    s.all.set(saved, second);
    const alias = span(base + OUT, PCM - OUT + 1);
    s.refused(f.BAD_RANGE, ()=>k.run(...state, f.TICK, 0, 0, 0, 0, ...alias));
    const v = f.HEADER;
    const d = v + f.VOICE;
    for (const offset of [0, f.WAIT, f.CURRENT, f.USED, f.PLAYING, v + f.COUNT, v + f.TRACKS,
        v + f.ID, d + f.TRACK, d + f.WAVE,
        v + f.NOTIFIED, d + f.STARTED, d + f.AT, d + f.ORDER, d + f.POSITION,
        d + f.SAMPLES + 4, d + f.ITEM + f.BYTES])
    {
        const old = s.word(offset);
        data.setUint32(offset, 0xffffffff, true);
        s.refused(f.BAD_STATE, ()=>k.run(...state, f.TICK, 0, 0, 0, 0, ...out));
        data.setUint32(offset, old, true);
    }
    s.tick(s.time);
    s.call(f.STOP);
    assert.equal(play(), f.WORK);
    let token = s.word(OUT + f.TOKEN);
    assert.equal(k.reply(...state, token, f.CLOCK, 0, 5, 0, 0, ...out), f.WORK);
    token = s.word(OUT + f.TOKEN);
    assert.equal(k.reply(...state, token, f.OPEN, 0, 99, 0, 0, ...out), f.WORK);
    token = s.word(OUT + f.TOKEN);
    assert.equal(k.reply(...state, token, f.ON_VOICE, 0, 0, 0, 0, ...out), f.WORK);
    token = s.word(OUT + f.TOKEN);
    s.refused(f.BAD_REPLY, ()=>k.reply(...state, token, f.OPEN, 0, 99, 0, 0, ...out));
    s.refused(f.BAD_RANGE, ()=>k.reply(...state, token, f.OPEN, 0, 100, 0, 0, ...alias));
    assert.equal(k.reply(...state, token, f.OPEN, 0, 100, 0, 0, ...out), f.WORK);
    token = s.word(OUT + f.TOKEN);
    assert.equal(k.reply(...state, token, f.ON_VOICE, 0, 0, 0, 0, ...out), f.WORK);
    for (const handle of [99, 100])
    {
        token = s.word(OUT + f.TOKEN);
        assert.equal(s.word(OUT + f.HANDLE), handle);
        const answer = k.reply(...state, token, f.PENDING, 0, 1, 1, 0, ...out);
        assert.equal(answer, handle === 99 ? f.WORK : f.DONE);
    }
    assert.equal(k.run(...state, f.DISCARD, 0, 0, 0, 0, ...out), f.DONE);
}

/** @param {Pair} s */
function rollback(s){
    const { k, f, base, state, out } = s;
    const list = span(base + LIST, 2 * f.DESCRIPTOR);
    assert.equal(k.init(...state, 0), 0);
    /** @param {number} retain */
    const play = retain=>k.start(...state, 5, 6, 7, 0, 0, 0, 1, 1, 0, 12,
        ...list, 2, retain, ...out);
    /** @param {number} kind @param {number} [result] @param {number} [x] */
    const reply = (kind, result = 0, x = 0)=>{
        assert.equal(s.word(OUT + f.KIND), kind);
        const token = s.word(OUT + f.TOKEN);
        s.refused(f.NEED_OUTPUT, ()=>k.reply(...state, token, kind, result, x, 0, 0,
            ...s.short));
        return k.reply(...state, token, kind, result, x, 0, 0, ...out);
    };
    assert.equal(play(1), f.WORK);
    assert.equal(s.word(OUT + f.RESOURCE), 800);
    assert.equal(reply(f.RETAIN), f.WORK);
    assert.equal(s.word(OUT + f.RESOURCE), 801);
    assert.equal(reply(f.RETAIN, f.THROW), f.WORK);
    assert.equal(s.word(OUT + f.RESOURCE), 800);
    assert.equal(reply(f.RELEASE), f.THREW);
    assert.equal(s.word(f.PLAYING), 0);
    assert.equal(s.data.getFloat64(f.ENDED, true), 0);
    assert.equal(play(0), f.WORK);
    assert.equal(reply(f.CLOCK, 0, 1), f.WORK);
    assert.equal(reply(f.OPEN, 0, 123), f.WORK);
    assert.equal(reply(f.OPEN, 0, 124), f.WORK);
    assert.equal(reply(f.PENDING, 0, 1), f.WORK);
    assert.equal(reply(f.FEED, f.THROW), f.WORK);
    assert.equal(s.word(OUT + f.HANDLE), 123);
    assert.equal(reply(f.CANCEL), f.WORK);
    assert.equal(s.word(OUT + f.HANDLE), 124);
    assert.equal(reply(f.CANCEL), f.WORK);
    assert.equal(reply(f.RELEASE), f.WORK);
    assert.equal(reply(f.RELEASE), f.THREW);
    assert.equal(s.word(f.PLAYING), 0);
    assert.equal(s.data.getFloat64(f.ENDED, true), 1);
    assert.ok(s.all.subarray(f.HEADER, ROOM).every(byte=>byte === 0));
}

/** @param {Pair} s */
function crossing(s){
    const { k, f, cross, base } = s;
    const before = cross.slice();
    s.start({ times: [0, 0], sizes: [5, 7], length: 1, crossing: true });
    s.tick(s.time + 1);
    assert.deepEqual(cross, before);
    const list = span(base + LIST, 2 * f.DESCRIPTOR);
    const dest = span(HIGH - 3, f.COMMAND);
    /** @param {Span} where */
    const play = where=>k.start(...s.state, 1, 1, 1, 0, 0, 0, 1, 1, 0, 1,
        ...list, 2, 0, ...where);
    s.refused(f.BAD_RANGE, ()=>play(dest));
    s.start({ times: [0, 0], length: 0 });
    s.refused(f.NEED_OUTPUT, ()=>play(span(HIGH - 3, f.COMMAND - 1)));
    assert.equal(play(dest), f.WORK);
    const bytes = new DataView(cross.buffer, HIGH - 3, f.COMMAND);
    assert.equal(bytes.getUint32(f.KIND, true), f.CLOCK);
    const token = bytes.getUint32(f.TOKEN, true);
    assert.equal(k.reply(...s.state, token, f.CLOCK, 0, 0, 0, 0, ...dest), f.DONE);
    assert.deepEqual(cross.subarray(0, 29), before.subarray(0, 29));
    assert.deepEqual(cross.subarray(29 + f.COMMAND), before.subarray(29 + f.COMMAND));
    assert.equal(k.init(0, 1, f.HEADER, 0), f.DONE);
    assert.equal(k.voice(0, 1, f.HEADER, 0, 0, 0), 0);
}

for (const wide of [false, true])
{
    test(`DirectMusic player against player.js on Cellar memory${wide ? 64 : 32}`, async()=>{
        assert.equal(SOURCE_SHA256, sourceDigest(PARTS.player));
        const build = /** @type {BufferSource} */ (wide ? PLAYER_64 : PLAYER_32);
        const module = new WebAssembly.Module(build);
        assert.deepEqual(WebAssembly.Module.imports(module).map(i=>i.name),
            ['memory', '__memory_base', '__table_base']);
        const run = await createMemory({ memory: { hot: 128 << 20, reserve: wide ? HIGH : 0 },
            threads: 2, small: 1 << 16 });
        const low = run.place(SIZE + 65536, { name: 'player' });
        const high = wide ? run.place(HIGH, { name: 'player', reaching: true }) : 0;
        try
        {
            assert.equal(run.address, wide ? 'i64' : 'i32');
            const base = (wide ? HIGH : 0) + low;
            if (wide)
            {
                assert.ok(high > 0 && high <= HIGH - 32 && base + SIZE <= high + HIGH);
                run.reach(high, HIGH - high - 32, HIGH - high + 160);
                run.reach(high, base - high, base - high + SIZE);
            }
            const guard = new Uint8Array(run.memory.buffer, low, SIZE).fill(0x71);
            const s = new Pair(run, base);
            assert.equal(s.f.ADDRESS_BYTES, wide ? 8 : 4);
            assert.equal(s.f.VERSION, 1);
            for (const db of [-Infinity, -10000, -9600, -9599, -600, -0.5, 0, 1000, Infinity])
            {
                const expected = volumeToGain(db);
                const actual = s.k.volume_to_gain(db);
                if (expected === 0 || expected === 1 || !Number.isFinite(expected))
                {
                    assert.equal(actual, expected);
                }
                else
                {
                    assert.ok(Math.abs(actual / expected - 1) < 5e-15);
                }
            }
            sequence(s);
            differential(s, 0xd4280acf);
            differential(s, 0xebda00d9);
            refusals(s);
            rollback(s);
            if (wide)
            {
                crossing(new Pair(run, base));
                assert.ok(guard.every(value=>value === 0x71));
            }
        }
        finally
        {
            run.give(low);
            if (wide)
            {
                run.give(high);
            }
            run.close();
        }
    });
}
