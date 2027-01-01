/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the voices' watch in Rust (`looks.js`) against a pump that looks at every buffer: a
 * seeded program drives DirectSound on two machines, its calls answered in the guest where a row
 * says enough, and what it is answered, told and heard is the same on both.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../scripts/build-rust-bytes.mjs';

import { withPointers } from '../../memory/pointers.fixture.js';
import { TEB } from '../../win32/kernel32/teb.js';
import { createAudioModule } from '../module.js';
import { mixBlock, playedIn, roomIn } from '../output/sound.fixture.js';
import { testWin32 } from '../win32.fixture.js';
import * as sources from './inguest.js';
import { SOURCE_SHA256 } from './looks.bytes.js';
import { DSBUFFERDESC, DS_OK, IID_IDirectSoundNotify, WAVEFORMATEX } from './seam.js';

const PROGRAMS = 24;
const TURNS = 500;
/** Ticks a millisecond of the counter the guest reads. */
const TICKS = 3_000_000;
const RATE = 48000;
/** DSBCAPS_CTRLFREQUENCY, CTRLPAN, CTRLVOLUME and CTRLPOSITIONNOTIFY. */
const CAPS = 0x1e0;
const [THREAD, FORMAT, DESC, OUT, NOTIFY] = [0x80, 0x100, 0x140, 0x200, 0x280];

/** @param {number} seed @returns {(below: number) => number} */
const numbers = seed=>below=>{
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    return Math.floor((seed >>> 8) / 2 ** 24 * below);
};

/** A machine with DirectSound and a device. @param {any} run @param {boolean} looks */
async function machine(run, looks){
    const bytes = roomIn(0x200000, run);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const words = new Int32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
    let ms = 1000;
    let next = 0x10000;
    /** @type {number[]} */
    const told = [];
    /** @type {Map<number, { object: any, methods: any[] }>} */
    const owners = new Map();
    const memory = withPointers({
        readBytes: (/** @type {number} */ at, /** @type {number} */ length)=>
            bytes.slice(at, at + length),
        window: (/** @type {number} */ at, /** @type {number} */ length)=>
            bytes.subarray(at, at + length),
        windowStands: ()=>true,
        writeBytes: (/** @type {number} */ at, /** @type {Uint8Array} */ data)=>bytes.set(data, at),
    });
    const heap = { allocateCode: ()=>0, free: ()=>{},
        allocate(/** @type {number} */ size, { alignment = 16 } = {}){
            const at = Math.ceil(next / alignment) * alignment;
            next = at + size;
            return at;
        } };
    const api = await createAudioModule().create(/** @type {any} */ ({
        now: ()=>ms, sampleRate: RATE, drained: true, run, looks, timeStampMhz: TICKS / 1000,
        readTimeStamp: (/** @type {Float64Array} */ into, /** @type {number} */ at)=>{
            into[at] = ms;
        },
        signal: (/** @type {number} */ event)=>told.push(event),
        publishInterface(/** @type {any} */ object, /** @type {string} */ iid){
            const at = heap.allocate(16);
            owners.set(at, { object, methods: object.interfaceFor(iid).methods });
            // An interface is its table and then its state, as the guest's code takes it.
            view.setUint32(at + 4, object.api?.guestState?.() ?? 0, true);
            return at;
        },
    }), /** @type {any} */ ({
        requireApi: (/** @type {string} */ name)=>(name === 'bridge' ? { callGuest: async()=>0 }
            : name === 'win32' ? testWin32({ heap: ()=>heap }) : memory),
        provide: ()=>{},
    }));
    const mixer = api.openOutput();
    const played = playedIn(mixer.table, run);
    words[(THREAD + TEB.STACK_BASE) / 4] = OUT + 0x40;
    words[(THREAD + TEB.STACK_LIMIT) / 4] = OUT;
    /** The guest's helpers, `later` ms after the clock was last moved. */
    const helpers = (/** @type {() => number} */ host, later = 0)=>/** @type {any} */ ({
        u32: (/** @type {number} */ at)=>words[at / 4] >>> 0,
        setU32: (/** @type {number} */ at, /** @type {number} */ value)=>{
            words[at / 4] = value;
        },
        setPtr: (/** @type {number} */ at, /** @type {number} */ value)=>{
            words[at / 4] = value;
        },
        ptr: (/** @type {number} */ at)=>words[at / 4] >>> 0, pointerBytes: 4, teb: ()=>THREAD,
        compareExchange: (/** @type {number} */ at, /** @type {number} */ expected,
            /** @type {number} */ value)=>
            Atomics.compareExchange(words, at / 4, expected, value) >>> 0,
        tscLow: ()=>Math.floor((ms + later) * TICKS) >>> 0, host,
    });
    let crossed = 0;
    /** @param {number} at @param {string} name @param {number[]} args @param {number} [later] */
    const call = (at, name, args, later)=>{
        const { object, methods } = /** @type {any} */ (owners.get(at));
        const inHost = ()=>{
            crossed++;
            ms += later ?? 0;
            const answer = methods.find((/** @type {any} */ one)=>one.name === name)
                .invoke(object, args) | 0;
            ms -= later ?? 0;
            return answer;
        };
        const inGuest = /** @type {any} */ (sources)[name];
        return inGuest ? inGuest(helpers(inHost, later), at, ...args) | 0 : inHost();
    };
    assert.equal(api.libraries()['DSOUND.dll'].DirectSoundCreate.handler([0, OUT, 0]), DS_OK);
    const root = view.getUint32(OUT, true);
    return {
        api, view, bytes, call, told, mixer, crossed: ()=>crossed,
        objectOf: (/** @type {number} */ at)=>owners.get(at)?.object,
        /** The words Lock and the cursors are answered in. */
        answers: ()=>[...words.subarray(OUT / 4, OUT / 4 + 4)],
        create(/** @type {{ rate: number, channels: number, size: number }} */ one){
            const { rate, channels, size } = one;
            view.setUint16(FORMAT + WAVEFORMATEX.wFormatTag, 1, true);
            view.setUint16(FORMAT + WAVEFORMATEX.nChannels, channels, true);
            view.setUint32(FORMAT + WAVEFORMATEX.nSamplesPerSec, rate, true);
            view.setUint32(FORMAT + WAVEFORMATEX.nAvgBytesPerSec, rate * channels * 2, true);
            view.setUint16(FORMAT + WAVEFORMATEX.nBlockAlign, channels * 2, true);
            view.setUint16(FORMAT + WAVEFORMATEX.wBitsPerSample, 16, true);
            view.setUint32(DESC + DSBUFFERDESC.dwSize, DSBUFFERDESC.SIZE, true);
            view.setUint32(DESC + DSBUFFERDESC.dwFlags, CAPS, true);
            view.setUint32(DESC + DSBUFFERDESC.dwBufferBytes, size, true);
            view.setUint32(DESC + DSBUFFERDESC.lpwfxFormat, FORMAT, true);
            assert.equal(call(root, 'CreateSoundBuffer', [DESC, OUT, 0]), DS_OK);
            return view.getUint32(OUT, true);
        },
        notify(/** @type {number} */ at, /** @type {number[]} */ places){
            const { object } = /** @type {any} */ (owners.get(at));
            places.forEach((place, n)=>{
                view.setUint32(NOTIFY + n * 8, place, true);
                view.setUint32(NOTIFY + n * 8 + 4, 100 + n, true);
            });
            const method = object.interfaceFor(IID_IDirectSoundNotify).methods
                .find((/** @type {any} */ one)=>one.name === 'SetNotificationPositions');
            return method.invoke(object, [places.length, NOTIFY]);
        },
        /** The device plays `blocks` and the clock goes on: what was heard. */
        pass(/** @type {number} */ blocks, /** @type {number} */ by){
            const heard = new Float32Array(blocks * 256);
            for (let block = 0; block < blocks; block++)
            {
                mixBlock(played, heard.subarray(block * 256, (block + 1) * 256), 128);
            }
            ms += by;
            return heard;
        },
    };
}

test('the bytes are of the source: node modules/core/scripts/build-rust-bytes.mjs', ()=>{
    assert.equal(SOURCE_SHA256, sourceDigest(PARTS.looks));
});

for (const address of ['i32', 'i64'])
{
    test('a program hears, is told and is answered alike where its voices are watched and where'
        + ` each is looked at by every pump, over a memory of ${address} addresses`,
    ()=>playBoth(address));
}

/** @param {string} address */
async function playBoth(address){
    const done = { loops: 0, once: 0, events: 0, heard: 0, cursors: 0, inGuest: 0, ranges: 0,
        watched: 0 };
    for (let seed = 1; seed <= PROGRAMS; seed++)
    {
        const run = await createMemory({ memory: { hot: 128 << 20,
            reserve: address === 'i64' ? 2 ** 32 : 0 }, threads: 4 });
        assert.equal(run.address, address);
        const pick = numbers(seed * 104729);
        const both = [await machine(run, false), await machine(run, true)];
        /** Both machines' answer to one thing, which is the same. */
        const alike = (/** @type {(one: typeof both[0]) => any} */ what, /** @type {string} */ said)=>{
            const [every, watched] = both.map(what);
            assert.deepEqual(watched, every, `program ${seed}: ${said}`);
            return every;
        };
        /** @type {{ at: number, size: number, frame: number, rate: number, next: number }[]} */
        const sounds = [];
        for (let turn = 0; turn < TURNS; turn++)
        {
            const where = `turn ${turn}`;
            const what = pick(24);
            if (sounds.length < 2 || what === 0 && sounds.length < 12)
            {
                const channels = 1 + pick(2);
                const rate = [8000, 22050, 44100, 48000][pick(4)];
                const size = channels * 2 * (20 + pick(pick(3) ? 9000 : 400));
                const at = alike(one=>one.create({ rate, channels, size }), `${where}: created`);
                sounds.push({ at, size, frame: channels * 2, rate, next: 0 });
            }
            const which = pick(sounds.length);
            const sound = sounds[which];
            const { at, size } = sound;
            if (what < 4)
            {
                const looping = pick(2);
                done[looping ? 'loops' : 'once']++;
                alike(one=>one.call(at, 'Play', [0, 0, looping]), `${where}: Play`);
            }
            else if (what === 4)
            {
                alike(one=>one.call(at, 'Stop', []), `${where}: Stop`);
            }
            else if (what === 5)
            {
                const to = pick(size);
                alike(one=>one.call(at, 'SetCurrentPosition', [to]), `${where}: placed`);
            }
            else if (what === 6)
            {
                const rate = [0, 11025, 44100, 90000][pick(4)];
                alike(one=>one.call(at, 'SetFrequency', [rate]), `${where}: retuned`);
            }
            else if (what === 7)
            {
                const [volume, pan] = [-pick(3000), pick(4000) - 2000];
                alike(one=>[one.call(at, 'SetVolume', [volume]), one.call(at, 'SetPan', [pan])],
                    `${where}: levels`);
            }
            else if (what === 8 && pick(3) === 0)
            {
                alike(one=>one.call(at, 'Stop', []), `${where}: Stop`);
                const places = pick(3) ? [pick(size), 0xffffffff] : [];
                alike(one=>one.notify(at, places), `${where}: places to tell`);
            }
            else if (what === 9 && sounds.length > 4)
            {
                sounds.splice(which, 1);
                alike(one=>one.objectOf(at).api.release(), `${where}: released`);
                // As the bridge tells a buffer its last interface went.
                alike(one=>one.api.pump() === undefined, where);
            }
            else if (what < 15)
            {
                const from = pick(2) ? sound.next : pick(size);
                const length = 1 + pick(Math.ceil(size / 3));
                const sample = pick(1 << 24);
                sound.next = (from + length) % size;
                done.ranges++;
                alike(one=>{
                    const locked = one.call(at, 'Lock',
                        [from, length, OUT, OUT + 4, OUT + 8, OUT + 12, 0]);
                    const [first, firstBytes, second, secondBytes] = one.answers();
                    if (locked !== DS_OK)
                    {
                        return locked;
                    }
                    const noise = numbers(sample);
                    for (const [to, count] of [[first, firstBytes], [second, secondBytes]])
                    {
                        for (let byte = 0; byte < count; byte++)
                        {
                            one.bytes[to + byte] = noise(256);
                        }
                    }
                    return [first, firstBytes, second, secondBytes,
                        one.call(at, 'Unlock', [first, firstBytes, second, secondBytes])];
                }, `${where}: written`);
            }
            const by = pick(70) / 10;
            const blocks = pick(3) ? pick(3) : pick(20);
            const heard = alike(one=>one.pass(blocks, by), `${where}: heard`);
            done.heard += heard.some((/** @type {number} */ sample)=>sample !== 0) ? 1 : 0;
            both.forEach(one=>one.api.pump());
            done.watched += both[1].api.feeding().watched;
            assert.equal(both[0].api.feeding().watched, 0);
            done.events += alike(one=>one.told.splice(0), `${where}: what it was told`).length;
            for (const { at: asked, size: lap, frame } of pick(3) ? sounds.slice(0, 2) : sounds)
            {
                alike(one=>[one.call(asked, 'GetStatus', [OUT]), one.answers()[0]],
                    `${where}: the status of ${asked}`);
                const later = pick(40) / 10;
                const before = both[1].crossed();
                const [every, watched] = both.map(one=>[one.call(asked, 'GetCurrentPosition',
                    [OUT, OUT + 4], later), ...one.answers()]);
                done.cursors++;
                done.inGuest += both[1].crossed() === before ? 1 : 0;
                assert.deepEqual(watched.slice(0, 2), every.slice(0, 2),
                    `${where}: the play cursor`);
                // Carried on by the clock from two moments, each floored to a frame. And where the
                // row is let be, from when the host last looked at the report: each pump's own
                // history of what was played stale looks, in a build with diagnostics.
                const unseen = both[1].crossed() > before ? Math.ceil((by + later) * 360) : 0;
                const room = 2 * frame + unseen;
                const apart = (watched[2] - every[2] + lap) % lap;
                assert.ok(apart <= room || apart >= lap - room,
                    `program ${seed}, ${where}: the write cursor ${watched[2]} for ${every[2]}`);
            }
        }
        // And what each voice says of itself at the end: its device saw the same of both.
        alike(one=>one.api.buffers().map((/** @type {any} */ each)=>[each.status(),
            each.playCursor(), each.held, each.skipped]), 'at the end');
        both.forEach(one=>one.mixer.close());
    }
    for (const [what, count] of Object.entries(done))
    {
        assert.ok(count > 300, `${what}: ${count}`);
    }
}
